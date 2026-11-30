// 轻治理模式的可信直写：只接受高信任客户端明确指定的普通 Markdown 页 create/append/patch/replace。
// patch = 正文内唯一命中的原文替换；replace = 保留 frontmatter 的整页正文替换。二者只在 append 也被允许的
// 普通内容页上生效（唯一例外：核心摘要 memory/about-owner/_core.md 可 patch/replace，额外过注入扫描与体积上限）。
// 不做语义路由，也不触碰 Skill / governance / typed zones / 其它结构页；
// 确定性校验、doctor、Git 单写者与失败回滚仍与 keeper 正式写路径同级。
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseZones, SERVICE_ZONE_IDS, zoneFor } from './acl.js';
import { readContentId } from './content-id.js';
import { containsCredential } from './secrets.js';
import {
  applyDecisionPlan, assertCleanWorktree, rollbackUncommitted, validateDecisionPlan,
} from './executor.js';
import { createDoctorGate, describeDoctorFailure } from './doctor-gate.js';
import { CORE_MAX_CHARS, CORE_REL, scanCoreThreats } from './core-calibration.js';

const MAX_CONTENT_BYTES = 1024 * 1024;
const DENIED_ZONE_IDS = new Set([...SERVICE_ZONE_IDS, 'skills', 'todo', 'collections']);
const DENIED_PATH_ROOTS = ['governance/', 'skills/', 'inbox/', 'keeper-feedback/'];
export const DIRECT_MODES = ['create', 'append', 'patch', 'replace'];
const EDIT_MODES = new Set(['patch', 'replace']);
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function directError(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  return error;
}

function assertSafeParents(instanceDir, rel) {
  const root = path.resolve(instanceDir);
  const parts = rel.split('/');
  let cursor = root;
  for (const part of parts.slice(0, -1)) {
    cursor = path.join(cursor, part);
    if (!existsSync(cursor)) continue;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) throw directError('DIRECT_PATH_SYMLINK', `目标父路径含符号链接：${rel}`);
    if (!st.isDirectory()) throw directError('DIRECT_PATH_TYPE', `目标父路径不是目录：${rel}`);
  }
}

export function validateDirectPageTarget({ instanceDir, page, mode, expectedContentId = null }) {
  const rel = String(page ?? '').trim();
  if (!rel || rel.length > 500 || path.posix.isAbsolute(rel) || rel.includes('\\')
      || /[\u0000-\u001f\u007f]/.test(rel) || path.posix.normalize(rel) !== rel
      || rel.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw directError('DIRECT_PATH_INVALID', `直写路径不合法：${rel || '（空）'}`);
  }
  if (!rel.endsWith('.md')) throw directError('DIRECT_PATH_INVALID', '可信直写只接受 .md 页面');
  if (DENIED_PATH_ROOTS.some((prefix) => rel.startsWith(prefix))) {
    throw directError('DIRECT_ZONE_DENIED', `可信直写不允许触碰治理/Skill/流水区：${rel}`);
  }
  const isCore = rel === CORE_REL;
  if (isCore && !EDIT_MODES.has(mode)) {
    throw directError('DIRECT_STRUCTURE_DENIED', `核心摘要只接受 patch/replace 原位修改：${rel}`);
  }
  const structural = !isCore
    && rel.split('/').some((part) => part === 'README.md' || part.startsWith('_') || part.startsWith('.'));
  if (structural) throw directError('DIRECT_STRUCTURE_DENIED', `可信直写不允许触碰结构页：${rel}`);
  if (!DIRECT_MODES.includes(mode)) {
    throw directError('DIRECT_MODE_INVALID', 'mode 只接受 create、append、patch 或 replace');
  }

  const zones = parseZones(instanceDir);
  const zone = zoneFor(zones, rel);
  if (!zone || DENIED_ZONE_IDS.has(zone.id)) {
    throw directError('DIRECT_ZONE_DENIED', `目标不在允许直写的普通内容 zone：${rel}`);
  }
  if (zone.id === 'raw' && mode !== 'create') {
    throw directError('DIRECT_ZONE_DENIED', 'raw 区只允许可信直写新建，不允许追加既有原始素材');
  }

  assertSafeParents(instanceDir, rel);
  const abs = path.join(instanceDir, rel);
  const exists = existsSync(abs);
  if (exists) {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw directError('DIRECT_PATH_TYPE', `直写目标不是普通文件：${rel}`);
    }
  }
  if (mode === 'create' && exists) throw directError('DIRECT_CREATE_CONFLICT', `目标页已存在：${rel}`);
  if (mode === 'append' && !exists) throw directError('DIRECT_APPEND_MISSING', `追加目标不存在：${rel}`);
  if (EDIT_MODES.has(mode) && !exists) throw directError('DIRECT_EDIT_MISSING', `修改目标不存在：${rel}`);
  if (mode === 'create' && expectedContentId) {
    throw directError('DIRECT_CONTENT_ID_INVALID', 'create 不接受 expected_content_id');
  }
  if (mode !== 'create') {
    const actual = readContentId(readFileSync(abs, 'utf8'));
    if (expectedContentId && (!actual || actual.toLowerCase() !== String(expectedContentId).toLowerCase())) {
      throw directError('DIRECT_CONTENT_ID_MISMATCH', `expected_content_id 与目标页不一致：${rel}`);
    }
    // 整页替换是破坏性最大的动作：目标有稳定 id 时必须先 read_page 取回并回传，防止写错对象。
    if (mode === 'replace' && actual && !expectedContentId) {
      throw directError('DIRECT_CONTENT_ID_REQUIRED', `replace 整页替换须传 expected_content_id（先 read_page 取回）：${rel}`);
    }
  }
  return { rel, abs, zone, isCore };
}

// 原位修改只动 frontmatter 之后的正文：content_id / tier / title 等元数据由服务保留，
// 只把 updated 刷成今天。patch 的 old_text 必须在正文里恰好出现一次；replace 只收正文、不收 frontmatter。
function applyDirectEdit({ target, mode, oldText, body }) {
  const raw = readFileSync(target.abs, 'utf8');
  const fm = raw.match(FRONTMATTER_RE)?.[0] ?? '';
  const oldBody = raw.slice(fm.length);
  let nextBody;
  if (mode === 'patch') {
    const needle = String(oldText ?? '');
    if (!needle) {
      throw directError('DIRECT_PATCH_INVALID', 'patch 须提供 old_text（要替换的原文，须在正文中恰好出现一次）');
    }
    const at = oldBody.indexOf(needle);
    if (at < 0) {
      throw directError('DIRECT_PATCH_NO_MATCH', `old_text 不在 ${target.rel} 的正文里（frontmatter 不可改；先 read_page 取最新原文）`);
    }
    if (oldBody.indexOf(needle, at + 1) >= 0) {
      throw directError('DIRECT_PATCH_AMBIGUOUS', `old_text 在 ${target.rel} 正文中出现多次；请带上更多上下文使其唯一`);
    }
    nextBody = oldBody.slice(0, at) + body + oldBody.slice(at + needle.length);
    // 新旧片段拼接后才成形的凭据（如把 ghX_… 改成 ghp_…）也要拦：扫描修改点前后窗口。
    // 窗口内原本就有凭据时同样拒绝（fail closed）；把凭据本身 patch 掉不受影响。
    const windowStart = Math.max(0, at - 512);
    if (containsCredential(nextBody.slice(windowStart, at + body.length + 512))) {
      throw directError('DIRECT_CREDENTIAL', `拒收：修改后 ${target.rel} 含疑似密钥/凭据（红线：密钥原文绝不进库）。请脱敏后重试。`);
    }
  } else {
    if (FRONTMATTER_RE.test(body)) {
      throw directError('DIRECT_REPLACE_FRONTMATTER', 'replace 只传正文，不含 frontmatter（frontmatter 由服务保留）');
    }
    const lead = fm && !body.startsWith('\n') && /^\r?\n/.test(oldBody) ? '\n' : '';
    nextBody = `${lead}${body}${body.endsWith('\n') ? '' : '\n'}`;
  }
  if (!nextBody.trim()) {
    throw directError('DIRECT_EDIT_EMPTY', `修改后 ${target.rel} 正文为空；删除整页请用 remove`);
  }
  // 无 frontmatter 的页不能借 patch 在文件头凭空造出一段 frontmatter（元数据只由服务生成）。
  if (!fm && FRONTMATTER_RE.test(nextBody)) {
    throw directError('DIRECT_PATCH_INVALID', `修改不能在 ${target.rel} 文件头生成 frontmatter`);
  }
  if (target.isCore) {
    const coreBody = nextBody.trim();
    if (coreBody.length > CORE_MAX_CHARS) {
      throw directError('DIRECT_CORE_TOO_LARGE', `核心摘要正文超过 ${CORE_MAX_CHARS} 字符上限（细节请放分类页）`);
    }
    const threats = scanCoreThreats(coreBody);
    if (threats.length) {
      throw directError('DIRECT_CORE_THREAT', `核心摘要内容命中注入/凭据特征，拒绝写入：${threats.join(', ')}`);
    }
  }
  if (nextBody === oldBody) return { changedPaths: [] };
  const nextFm = fm.replace(/^updated: .*$/m, `updated: ${today()}`);
  writeFileSync(target.abs, nextFm + nextBody);
  return { changedPaths: [target.rel] };
}

// 一批页面一次事务：全部校验、依次写入、跑一次 doctor、一次提交；任何一步失败整批回滚。
// 一组互相链接的新页逐页直写时，前面的页会链到还不存在的后面的页，单页永远过不了 doctor
// （2026-10-18 的 18 页航旅记录即此），整批写入后链接全部可解析。单页直写是 pages.length === 1 的特例。
export const MAX_BATCH_PAGES = 50;
export const MAX_BATCH_BYTES = 4 * 1024 * 1024;

function checkedBody(content, label, { allowEmpty = false } = {}) {
  const body = String(content ?? '');
  if (!allowEmpty && !body.trim()) throw directError('DIRECT_CONTENT_EMPTY', `直写内容不能为空${label}`);
  if (Buffer.byteLength(body, 'utf8') > MAX_CONTENT_BYTES) {
    throw directError('DIRECT_CONTENT_TOO_LARGE', `直写内容超过 ${MAX_CONTENT_BYTES} bytes${label}`);
  }
  if (body.includes('\0')) throw directError('DIRECT_CONTENT_INVALID', `直写内容含 NUL${label}`);
  if (containsCredential(body)) {
    throw directError('DIRECT_CREDENTIAL', `拒收：内容含疑似密钥/凭据（红线：密钥原文绝不进库）。请脱敏后重试。${label}`);
  }
  return body;
}

export async function directPagesWrite({
  instanceDir, writer, indexStore = null, client, pages, doctor = true, doctorGate = null, onCoreEdited = null,
}) {
  const sourceClient = String(client ?? '');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(sourceClient)) {
    throw directError('DIRECT_IDENTITY_INVALID', '可信直写 client 标识不合法，须为 1-64 位 A-Za-z0-9._-');
  }
  if (!Array.isArray(pages) || !pages.length) throw directError('DIRECT_BATCH_EMPTY', '批量直写至少要有一页');
  if (pages.length > MAX_BATCH_PAGES) {
    throw directError('DIRECT_BATCH_TOO_LARGE', `批量直写一次最多 ${MAX_BATCH_PAGES} 页（本次 ${pages.length} 页）`);
  }
  const batch = pages.length > 1;
  const items = pages.map((p, i) => {
    const label = batch ? `（第 ${i + 1} 页 ${String(p?.path ?? '')}）` : '';
    if (p?.old_text !== undefined && p?.mode !== 'patch') {
      throw directError('DIRECT_ARGUMENTS_INVALID', `old_text 只用于 mode=patch${label}`);
    }
    if (p?.old_text !== undefined) checkedBody(p.old_text, label);
    return {
      page: p?.path, mode: p?.mode, expectedContentId: p?.expected_content_id ?? null, oldText: p?.old_text,
      // patch 允许空替换（删掉一句话）；其余模式内容不能为空。
      body: checkedBody(p?.content, label, { allowEmpty: p?.mode === 'patch' }),
    };
  });
  const totalBytes = items.reduce((n, it) => n + Buffer.byteLength(it.body, 'utf8'), 0);
  if (totalBytes > MAX_BATCH_BYTES) {
    throw directError('DIRECT_BATCH_TOO_LARGE', `批量直写总内容超过 ${MAX_BATCH_BYTES} bytes`);
  }

  const gate = doctorGate ?? createDoctorGate({ instanceDir, enabled: doctor });
  let result;
  let coreEdited = false;
  await writer.transact(async (commit) => {
    await assertCleanWorktree(instanceDir);
    const requestId = `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    // 基线在任何写入之前取。批量的后续页要看到前面页写入后的状态（如同批先 create 再 append），
    // 所以路径/策略校验只能边写边做，失败即整批回滚。
    const doctorBase = await gate.baseline();
    let writeStarted = false;
    try {
      const changed = [];
      const written = [];
      for (const [i, it] of items.entries()) {
        const label = batch ? `（第 ${i + 1} 页）` : '';
        let target;
        try { target = validateDirectPageTarget({ instanceDir, page: it.page, mode: it.mode, expectedContentId: it.expectedContentId }); }
        catch (error) { if (batch) error.message += label; throw error; }
        const entry = {
          id: batch ? `${requestId}-${i + 1}` : requestId,
          body: it.body,
          client: sourceClient,
          kind: 'save',
          __direct: true,
          __native: true,
          __admission_enforced: true,
          __capabilities: ['page:create', 'page:append', 'target:explicit', 'zone:sensitive-write'],
        };
        const editing = EDIT_MODES.has(it.mode);
        const decision = {
          disposition: 'canonical',
          tier: 'canonical',
          // patch/replace 以 merge_into 作 effect policy 代理：只有允许追加的普通内容页才允许原位修改。
          action: it.mode === 'create' ? 'new_page' : 'merge_into',
          zone: target.zone.id,
          target: target.rel,
          title: path.posix.basename(target.rel, '.md'),
          page_type: target.zone.id,
          summary: `可信客户端明确${{ create: '新建', append: '追加', patch: '修改', replace: '整页替换' }[it.mode]} ${target.rel}`,
          confidence: 1,
          links: [],
        };
        // 核心摘要不是普通内容页（普通 keeper 动作一律拒碰 _core），它的边界由 applyDirectEdit 的
        // 注入扫描 + 体积上限承担；其余页面统一过 effect policy。
        if (!target.isCore) {
          const validation = validateDecisionPlan({ instanceDir, decision, entry });
          if (!validation.ok || validation.verdict !== 'file') {
            throw directError('DIRECT_POLICY_DENIED', `${validation.reason || '可信直写未通过 effect policy'}${label}`);
          }
          if (!editing) {
            writeStarted = true;
            const applied = await applyDecisionPlan({ instanceDir, entry, decision, validation });
            changed.push(...(applied.changedPaths ?? []));
            written.push({ path: target.rel, mode: it.mode, changed: (applied.changedPaths ?? []).length > 0 });
            continue;
          }
        }
        writeStarted = true;
        let applied;
        try { applied = applyDirectEdit({ target, mode: it.mode, oldText: it.oldText, body: it.body }); }
        catch (error) { if (batch) error.message += label; throw error; }
        if (target.isCore && applied.changedPaths.length) coreEdited = true;
        changed.push(...(applied.changedPaths ?? []));
        written.push({ path: target.rel, mode: it.mode, changed: (applied.changedPaths ?? []).length > 0 });
      }
      const gateResult = await gate.check(doctorBase);
      if (gateResult.unavailable) throw directError('DIRECT_DOCTOR_UNAVAILABLE', 'doctor 未返回可解析结果');
      if (!gateResult.ok) {
        const error = directError('DIRECT_DOCTOR_FAILED', describeDoctorFailure(gateResult));
        error.doctor = { new_errors: gateResult.newErrors, blocking_existing: gateResult.blockingExisting };
        throw error;
      }
      const changedPaths = [...new Set(changed)];
      const sync = await commit({
        paths: changedPaths.length ? changedPaths : written.map((w) => w.path),
        message: batch
          ? `direct: batch ${written.length} pages via ${sourceClient}`
          : `direct: ${written[0].mode} ${written[0].path} via ${sourceClient}`,
      });
      result = {
        route: 'direct', request_id: requestId, pages: written,
        changed: changedPaths.length > 0, changed_paths: changedPaths,
        ...(sync?.sync_pending ? { sync_pending: true } : {}),
      };
    } catch (error) {
      if (writeStarted) {
        try { await rollbackUncommitted(instanceDir); }
        catch (rollbackError) {
          throw directError('DIRECT_ROLLBACK_FAILED', `${error.message}；直写回滚失败：${rollbackError.message}`);
        }
      }
      throw error;
    }
  });

  if (indexStore && result?.changed_paths) {
    try {
      for (const rel of result.changed_paths) indexStore.updatePage(rel);
    } catch { /* 派生索引可重建；不回滚已经 durable 的正典写入 */ }
  }
  // 主人经可信直写改了核心摘要：通知校准器作废旧提案、以当前版本为基线（须在写事务之外调用，
  // 校准器关闭提案自己要进单写者队列）。失败不回滚已提交的修改，只在回执里提示。
  if (coreEdited && onCoreEdited) {
    try { result.core_calibration = await onCoreEdited(); }
    catch (error) { result.core_calibration = { error: String(error?.message ?? error).slice(0, 300) }; }
  }
  return result;
}

export async function directPageWrite({
  instanceDir, writer, indexStore = null, client, page, content, mode, oldText,
  expectedContentId = null, doctor = true, doctorGate = null, onCoreEdited = null,
}) {
  const r = await directPagesWrite({
    instanceDir, writer, indexStore, client, doctor, doctorGate, onCoreEdited,
    pages: [{
      path: page, content, mode, expected_content_id: expectedContentId,
      ...(oldText !== undefined ? { old_text: oldText } : {}),
    }],
  });
  const { pages: [only], ...rest } = r;
  return { ...rest, mode: only.mode, path: only.path };
}
