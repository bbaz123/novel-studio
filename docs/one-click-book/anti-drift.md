# 一键成书 · anti-drift 契约（门禁三态 / 必达约束 / 原子提交）

## 向导界面保存与嵌入视图

基础设定步骤在表单顶部提供“保存基础设定并进入下一步”，供窄屏或嵌入面板直接操作；底部“下一步”仍可用。两处按钮都读取当前输入值并向服务端保存 `basis`，成功后才进入“世界观与设定”。重新进入视图会移除旧点击监听器，避免一次点击并发提交多次。纯粘贴输入无需额外触发失焦或键盘事件。

> 面向维护者与审查者。总述见 [../anti-drift-implementation.md](../anti-drift-implementation.md)；
> 测试命令与退出码见 [../anti-drift-test-report.md](../anti-drift-test-report.md)。
> 本文只写**可核对的契约**，不承诺"模型不会写错"。

## 一、门禁三态（谁能自动提交）

| 状态 | 含义 | 自动提交 | 落库位置 |
|---|---|---|---|
| `pass` | 检查真实执行、必需项齐备、无阻断冲突、绑定当前正文 | 允许 | `CONTINUITY_CHECK.status=DONE` / `QUALITY_CHECK.status=DONE` |
| `fail` | 有证据的阻断冲突 | 不允许（在既有修复次数/预算内定向修复） | `FAILED` |
| `unknown` | 超时、检查器异常、JSON 无法解析、必需 coverage 缺失、判断不了 | **不允许**：保留草稿、本章停下、不启动下一章 | `UNKNOWN` + `detail.reason` |

纪律：

- 只有 `status:'pass'` 算通过。`ok:true`（旧形状）**不足以**证明检查跑过，一律 `unknown`。
  `ai/quality/strict-report.mjs: normalizeLegacyGate` 是唯一归一入口。
- **未接线的检查也算 unknown**：红线扫描没有 `scanRedlines`、连续性没有 `continuityCheck` 时，
  不再伪造 `{total:0}` 并记 DONE，而是记 `UNKNOWN` + 原因，随后 `REDLINE_SCAN_UNKNOWN` /
  `CONTINUITY_CHECK_UNKNOWN` 停下。
- `unknown` 不消耗修复次数：改写正文修不好一个没跑起来的检查器。
- 步骤记录必须保留 `reason`/`skipped_reason`：界面上"尚未完成核验（GUARD_UNAVAILABLE）"比"通过"有用。
- 质检的 `ok` 由**最终** issues 决定（含模板化节拍被提升为 major 的那一类），
  不允许出现"明细里有 major、`ok` 却是 true"的自相矛盾。

## 二、必达约束（mandatory）

来源（只取权威状态，不取召回/候选）：

1. 本章生效契约 `chapter_contracts`（version 最大且 `status='active'`）的 `required_beats` /
   `forbidden_beats` / `required_events` / `continuity_constraints`；
   非 active（`superseded` 等）的契约**不当作硬约束**，但会在 `CONTEXT` 步骤里记
   `mandatory_contract_status`，避免"契约看起来没生效"却查不到原因；
2. `world_entries.is_pinned = 1` 的条目（超长时降级为"标题+首句"，并记 `oversized`）。

送达判据：

- 每条必须**完整出现在同一个 message** 里（system 或 user 均可，不跨消息拼接）；
- 提示词里放在被裁剪上下文**之前**，因此层 cap / 收敛 / 外层 slice 都切不掉它；
- **只发一份**：OCB 宿主装配时传 `omitMandatoryLayer: true`，不再构造 `mandatory` 层；引擎在
  `buildBlueprintPrompt / buildProsePrompt / buildRepairPrompt` 顶部各放唯一一份（旧实现宿主层 +
  引擎块会把同一份约束发两遍，挤占最多 12,000 字预算）；
- 超限即停（未发起付费调用），四种情况各自可点名：
  `MANDATORY_CONTEXT_OVERFLOW`（区块 > 12000 字）、`MANDATORY_TOO_MANY_ITEMS`（条目 > 40 条，
  后 N 条会被丢弃）、`MANDATORY_ITEM_TOO_LONG`（**本章契约**单条 > 600 字）、
  `MANDATORY_ITEM_EMPTY`（契约条目只有 entity_id/event_id、没有可核对文字）；
  运行中若发现某条没进最终 prompt，则 `MANDATORY_CONTEXT_MISSING`；
  **宿主没给必达清单**（`ctx.mandatory` 缺失）→ `MANDATORY_NOT_PROVIDED`；
  读契约失败或契约 JSON 损坏 → `MANDATORY_BUILD_FAILED`。
  最后两条是"不知道有哪些约束"≠"没有约束"：宁可停，也不在盲区里生成。
  全部都会把条目 ID 写进 `ocb_decisions`。
- 手工写作路径（`buildNovelContext`）用同一判据 `mandatoryDeliveryProblems`：区块超限 / 条目超量 /
  blocking 超长 / blocking 空文本任一命中 → **409 `MANDATORY_CONTEXT_INCOMPLETE`**，
  不再"截前 12,000 字继续生成"。
- active 契约的原始 JSON 损坏（`readContract` safeParse 成 `{}`）→ 手工路径同样 409；
  OCB 走 `MANDATORY_BUILD_FAILED`。两条路径都不再把"读不出来"折成"0 条必达"。

## 三、状态提案与单章记忆

- 严格解析：`{"events":[...],"memory":"..."}`；非法 JSON / 类型错 / 未声明字段 / 字段缺失 →
  `STATE_PROPOSAL_INVALID`（BLOCKED）。只有 `{"events":[],"memory":""}` 是合法空结果。
  **条目级同样严格**：空对象 / 空 summary / summary 非字符串 / 未知 `kind` / 非法
  `foreshadow_status` → 同码停下；不再由 `proposeEvents` 的 `continue` 静默丢弃。
  **超过协议上限（>8 条事件 / memory >4000 字）→ `STATE_PROPOSAL_TOO_LARGE`**：
  不静默裁剪，因为少掉的那几条状态会无声消失，正是入账不完整的漂移入口。
- `issues` / `deferred` / `beats` 若**存在但类型不对**（例如 `issues` 是字符串），质检判据返回
  `INVALID_REPORT_SHAPE`（unknown）——不能把它读成空列表再判 pass。
- `memory` 是**增量**：宿主以 `delta` 落 `story_memory_proposals`，settle 时走
  `mergeMemoryDraft(现有摘要, delta)`（新事实置顶、旧进展保留）。全书压缩仍走既有通道。
- 授权：以**持久化的本次运行 consent** 为准（`auto_commit_events` / `auto_commit_memory`）。
  未授权的提案留在 pending，不进正典，不阻塞正文；获授权的提案随正文在同一事务入账。

## 四、原子提交与回执（`ocb_commits`）

一次成功的章节提交，在**同一个 `withTx`** 里完成：

1. 回执先查后写：同 key 同 digest → 回放（不二次写入）；同 key 不同 digest → `IDEMPOTENCY_CONFLICT`；
2. 重读章节正文做 CAS（`expected.content_sha256`）→ 不匹配 `STALE_CONTENT`（不覆盖作者改动）；
3. 服务端复核门禁：`gates.status === 'pass'` 且 `gates.text_sha256 === 正文哈希` 且
   `required_checks` 含 `redlines/continuity/quality/context`、`gates.redlines.total` 是数字
   （扫描真跑过）、`gates.context.context_id` 与命令一致，且连续性 `pass`；
   质量 `ok !== true` 时只接受 `quality_exception === 'style_only'`，且例外码与当前阻断码
   **双向相等**（阻断项必须全带 `tier:'style'`；子集/旧码/非 style 一律拒绝）；
4. 写正文（保留旧版本 + 时态修订 + 草稿标记，只标本次 `draft_id` 那一份）+ 应用获授权提案
   + **按旧值 CAS 推进章节游标（`chapters_done + 1`，0 行即冲突）** + 入 outbox + 写回执；
5. 任一环节数量不符（CAS=0 / 游标=0 / `guard_failed` 非空 / 应用数与授权数不等）→ 抛错回滚，
   **正文也不会写**；
6. `stored_html_sha256` 必须在事务内**回读数据库实际内容**再算（否则"实际保存的与审核时一致"
   只是自己跟自己比，`STORED_HASH_MISMATCH` 永远不会触发）；
7. **回执优先于覆盖授权**：重跑时先按 `run:chapter` 查回执；有回执即回填 COMMIT 并算已提交，
   不因 `overwrite_existing_content=true` 重新生成（否则会撞 `IDEMPOTENCY_CONFLICT` 并浪费一次调用）。

回执字段与既有步骤的映射：

| 回执字段 | 含义 | 映射到既有字段 |
|---|---|---|
| `text_sha256` | 审核用正文哈希 | `ocb_steps.COMMIT.output_hash` 同源 |
| `stored_html_sha256` | 实际入库 HTML 哈希 | `detail.stored_sha256`（导出链依赖，必须继续写） |
| `applied_proposals` | 本次真正入账的状态引用 | `detail.applied_proposals` |
| `gate_status` / `required_checks` | 提交时的门禁结论 | `detail.gate_status` / `detail.required_checks` |
| `contract_revision` | 本次提交依据的契约指纹（`mandatory.contract_hash`，无契约为空） | `detail.contract_revision` + 回执本字段 |
| `detail.version_id` | 本次写入的章节版本号 | `detail.version_id`（**回放时也从回执取回**，不会变成 null） |
| `detail.cas` | `checked`=做过并发版本比较；`not_provided`=调用方没给期望指纹 | 审计用 |

> `detail` 会随回执一起持久化（`ocb_commits.detail_json`）。它只能放**可重放的派生信息**
> （版本号、CAS 结论），不能放时间戳或一次性运行时句柄——否则重放会拿到对不上的值。

## 五、恢复语义

- 恢复时重新读权威状态；`ocb_steps` 只用于"这一步是否已完成"，**不**代替正文/状态版本比较。
- **提交后崩溃**（回执在库、`COMMIT` 步骤缺失）：重启时先按 `run:chapter` 查回执，
  有回执就回填 `COMMIT DONE`（`detail.recovered=true`、取回 `version_id`、`quality_ok:null`），
  把本章算作已提交——否则会按"已有正文"判成 `SKIPPED`，成书预览/导出让这一章凭空消失。
- **提案已完成、提交失败**：重试时从 `STATE_PROPOSALS.detail.authorized` 恢复已授权引用，
  仍与正文同事务入账；提案抽取步骤不会重复计费。
- 同一章重试：回执命中 → 回放；回执缺失但正文已变 → CAS 失败 → 停在安全检查点。
- 回执写入成功即"已提交"；通知/索引失败只记为 `notification: deferred`，不回滚正文。
