# 轻治理可信直写（个人双 Agent 试用档）

这个模式面向“一个 owner + 少数明确可信 agent”的实例。它不把知识库退回多份本地 clone，也不关闭 Substrate 的确定性安全边界；它只把 Keeper 从**每条普通知识写入的必经语义门**，调整为**目标不明确时的路由器 + 高风险治理门 + 后台养护者**。

默认行为不变。没有显式授权的客户端仍全部按原 `save → inbox → Keeper` 流程工作。

## 如何授权

只对 `trust: high` 生效，二选一：

1. 静态 `TOKENS_JSON` 项增加 `"write_mode":"direct"`：

   ```json
   {
     "<codex-token>": { "client": "codex-main", "trust": "high", "channel": "primary", "write_mode": "direct" },
     "<hermes-token>": { "client": "hermes-main", "trust": "high", "write_mode": "direct" }
   }
   ```

2. 环境变量 `TRUSTED_DIRECT_CLIENTS=codex-main,hermes-main`。这也适用于通过 enrollment 接入、无法在静态 token 元数据里加字段的客户端。

两者都只按服务端已经认证的 `client` 生效；low/capture 即使误配也不能直写。撤销试用只需删掉 `write_mode` 或从 `TRUSTED_DIRECT_CLIENTS` 移除客户端并重启服务，数据格式不需要迁移。

## `save` 的双路径

原参数保持兼容：

- `save{content, hint?}`：仍进 inbox，由 Keeper 判断目标。
- `save{content, path, mode, old_text?, expected_content_id?}`：授权客户端请求可信直写。

`mode` 只接受：

- `create`：目标必须不存在；服务生成标准 frontmatter 和 `content_id`。
- `append`：目标必须已经是普通文件；只追加一个带来源和日期的块。目标有 `content_id` 时建议传 `expected_content_id`，不一致则安全失败。
- `patch`（2026-11-30 起）：把正文中**恰好出现一次**的 `old_text` 换成 `content`（`content` 可为空，即删掉该段）。零命中或多处命中都安全失败；只搜 frontmatter 之后的正文，`content_id`、`tier` 等元数据不可经 patch 改动。用于“事实变了”——把旧句改掉，而不是追加更正让新旧并存。
- `replace`（2026-11-30 起）：用 `content` 整页替换正文，frontmatter 由服务保留（只刷新 `updated`）。`content` 不得自带 frontmatter；目标有 `content_id` 时**必须**传 `expected_content_id`。

`patch`/`replace` 只在 `append` 也被允许的页面上生效（同一套 effect policy；raw 区仍只能新建）。唯一例外是核心摘要 `memory/about-owner/_core.md`：只接受 `patch`/`replace`，写入前额外经过与校准器相同的注入特征扫描和 3000 字符上限；成功后服务会作废所有待裁的核心摘要提案，并把当前版本记为校准器基线，避免下一轮立刻蒸馏一份去覆盖主人的修改。Agent 只应在主人明确要求修改核心摘要时使用它，并同步修正对应的 `memory/about-owner/*.md` 分类页。

示例：

```json
{
  "name": "save",
  "arguments": {
    "content": "决定：先试用两周轻治理，再看 Keeper 实际拦住了什么。",
    "path": "knowledge/substrate-decisions.md",
    "mode": "append",
    "expected_content_id": "1234abcd"
  }
}
```

只有响应明确写出“已可信直写”才表示已正式入库。没有明确路径、目标可能重复或需要语义判断时，agent 必须省略 `path/mode`，回退 inbox。

## 仍然保留的硬边界

可信直写并不等于任意文件写入：

- 只允许已注册普通内容 zone 中的 Markdown 页面；
- 只允许 create/append/patch/replace，不允许 delete/move；
- 拒绝 `skills/`、`governance/`、`inbox/`、`keeper-feedback/`；
- 拒绝 `README.md`、`_*`（核心摘要 `memory/about-owner/_core.md` 的 patch/replace 除外）、隐藏路径和符号链接父路径；
- `todo`、`collections` 等 typed zone 仍走专用工具与原治理链；
- Skill staging/晋升、schema、删除、合并等仍走专用审核流程；
- 凭据扫描、单文件 1 MiB 上限、effect policy、单写者 Git 事务、doctor 和失败回滚全部保留；
- 所有直写调用记 `direct_write` 审计事件，正文与 `old_text` 继续脱敏不入审计。

## Keeper 在轻治理档的角色

Keeper 仍处理：

- 没有明确安全目标的自由文本；
- `remember`、typed 写入和既有兼容入口；
- owner-held 冲突与高风险提案；
- Skill / schema / core 等治理闭环；
- nightly 去重、薄页、断链与陈旧内容养护。

当前版本没有把每次可信直写再异步交给 LLM 复判，避免“前门绕过了 Keeper、后台又逐条收税”。夜班仍可从全库层面发现维护问题。

## 诚实限制与试用建议

- 直写要求 agent 能明确选择路径；不确定时仍需要 Keeper。它消除的是“目标已知却还要等待 LLM”的成本，不是免费解决语义分类。
- 轻治理主动缩小了 inbox 隔离面：如果一个获授权 high agent 自己被提示注入、并违反“只有主人授权才保存”的房规调用了 `save{path,mode}`，攻击最多可直接污染或改写普通内容页（2026-11-30 起含 patch/replace 原位修改，以及核心摘要的 patch/replace），而不再先停在 inbox。Skill、治理、删页和结构动作仍被代码拦住，核心摘要另有注入扫描，所有改动都在 Git 历史里可逐条回滚，但这并非与严格模式等价；只应授权实际主用、行为可靠且可单独吊销的 Hermes/Codex token，外部 capture 永不授权。
- `append` 是追加，不是结构化合并；长期可能形成较长的时间块，交给夜班或人工后续整理。
- 无 `DEEPSEEK_API_KEY` 时，可信直写（含 `save_batch`）仍可用；keeper 照常执行确定性任务（新增/完成待办、删除、整组落库），需要模型判断去向的 inbox 件留着等待，`recall` 不注册。
- 想让 keeper 不再用模型判断 inbox 去向、但保留 `recall` 与核心摘要校准：设 `KEEPER_MODEL_FILING=0`。效果同上一条的“无模型 keeper”，只是模型仍供读侧和校准器使用。
- 核心摘要自动校准（2026-12-03 起）：`CORE_CALIBRATION_AUTO_APPLY_MAX=N`（N>0）时，校准器蒸馏出的更新若只是改写或新增、条目数不减少，且新增与移除各不超过 N 条，就在单写者事务内直接整页落盘（同一模板、注入扫描、3000 字上限、doctor，失败恢复原文件），不发待裁卡片、不通知；会让条目变少或超过 N 条的大改仍走主人点选。代价：always-load 内容少了一道人工确认，防线改为模板约束 + 注入扫描 + 条数阈值 + Git 可回滚；分类页若与主人直改过的 `_core` 不一致，自动校准可能按分类页改回，所以直改 `_core` 时必须同步改分类页。默认 0（全部点选）。
- 通知降噪：`KEEPER_NOTIFY_LEVEL=quiet` 不再逐条推“已存”，拒收、搁置、待裁提案照常通知。核心摘要校准器在作废过期提案后，也要等来源安静 `CORE_CALIBRATION_QUIET_MS`（默认 30 分钟）再重提，不再因连续几次保存连发多张卡片。
- 一组需要一起出现、尤其互相 `[[链接]]` 的页面用 `save_batch`：整批校验、一次 doctor、一次提交，任一页失败整批不写。
- 建议先只授权 Hermes 与 Codex 两周，观察 `direct_write` 数、inbox 回退数、owner-held 数、doctor 拒绝和实际写错次数，再决定是否进一步缩减 Keeper。
