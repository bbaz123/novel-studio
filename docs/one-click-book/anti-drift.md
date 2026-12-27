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

- 严格解析：`{"events":[...],"memory":"..."}`；非法 JSON / 类型错 / 未声明字段且缺 events 或 memory /
  字段缺失 → `STATE_PROPOSAL_INVALID`（BLOCKED）。只有 `{"events":[],"memory":""}` 是合法空结果。
  **顶层多余元数据字段不等于换协议（2026-12-18 修订）**：当 `events` 与 `memory` 两者都在且类型正确时，
  顶层多出的未声明键（实测 `note`/`notes`/`unused`/`foreshadow_status`/`foreshadow_status_note`）只剥离、
  不阻塞——但**非静默**：字段名写入 step detail `undeclared_fields`、决策
  `STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED` 与 warning 事件（events/memory 本身仍按下面全部严格规则校验，
  不裁剪任何事实）；缺 events 或 memory 任一仍按协议漂移停下（`UNDECLARED_FIELDS`）。
  提示词写死「顶层只允许 events 与 memory 两个字段」。
  **条目级同样严格**：空对象 / 空 summary / summary 非字符串 / 非法
  `foreshadow_status` → 同码停下；不再由 `proposeEvents` 的 `continue` 静默丢弃。
  **未知 `kind` 归一（2026-12-23 修订）**：`kind` 只是分类标签，不在
  `event/foreshadow/relationship/state` 内的值（实测 `foreach`）归一为 `event`（与宿主兜底一致），
  该条 summary 等字段原样严格校验入账；原始条目与值经 `kind_fixes` 写入 step detail `normalized_kinds`、
  决策 `STATE_PROPOSAL_KIND_NORMALIZED` 与 warning 事件（非静默，不裁剪事实）。
  **超过本章额度（>N 条事件 / memory >4000 字 / summary >500 字 / note >300 字）→ `STATE_PROPOSAL_TOO_LARGE`**：
  N 按 **max(章节目标字数, 实际正文字数)** 缩放（1,000 字 → 10 条，每多 500 字 +2，封顶 20；见
  `stateProposalEventCap`），提示词里的 "事件 0–N 条"、引擎 `parseProposalOutput` 与宿主 `proposeEvents({ maxEvents })`
  用的是**同一个数字**（常量从 `engine.mjs` 导出，`server.js` 直接 import）。
  **不静默裁剪**：宿主 `ocbAutopilotProposeEvents` / `ocbAutopilotProposeMemory` 不再 `slice(0, 8)` /
  `slice(0, 500)` / `slice(0, 300)` / `slice(0, 4000)`，超限一律抛 `STATE_PROPOSAL_TOO_LARGE`
  （`TOO_MANY_EVENTS` / `MEMORY_TOO_LONG` / `SUMMARY_TOO_LONG` / `NOTE_TOO_LONG`），空 summary / 非对象抛
  `STATE_PROPOSAL_INVALID`；引擎校验宿主返回的 refs 数量必须等于解析出的事件数，否则 `PROPOSAL_REFS_MISMATCH`；
  `wants.events/memory` 为真但宿主依赖缺失时在调用前抛 `PROPOSAL_DEP_NOT_WIRED`。
  不静默裁剪，因为少掉的那几条状态会无声消失，正是入账不完整的漂移入口。
  **失败章节不留下过期待确认提案（R5-05）**：已创建事件/记忆 pending 提案后若随后确定性 append 拒绝、`proposeMemory`
  失败或 refs 不一致，引擎调用宿主 `rejectPendingProposals` 拒绝本轮仍 pending 的 refs（只改 pending 行、终态 `reject`、
  保留审计行），宿主 `ocbAutopilotProposeEvents` 整批校验与插入同事务避免半批落库；失败明细保留 refs 与清理结果，
  重试重新抽取前会再补清一次（补清仍失败则 `PROPOSAL_CLEANUP_FAILED` 阻断重抽，避免新旧两批 pending 或旧记忆被
  note 去重后回放）。
  （2026-12-13 真实成书实测：固定 8 条把一章 1000 字里正常抽出的 9 条真实状态判成违约，
  整本书停在 `STATE_PROPOSALS`，只能靠作者点重试赌一次采样。）
- **超限只纠正一轮，且必须可证明覆盖**：`STATE_PROPOSAL_TOO_LARGE` 在 `auto_repair !== false` 且本章未纠正过时，
  优先 DSH 运行时修复、失败/被拒/不可用时同一轮至多回退一次普通模型纠正。每条 event 必须带 `covers`
  （1 起始的原始事件序号）；`parseProposalCorrectionOutput` 要求所有 covers 合并后恰好覆盖
  `1..originalCount` 每个下标一次（不重不漏、总数 === originalCount）、events ≤ 上限、memory/summary/note 不超限、
  顶层无未知键；通过后**剥离 covers** 再按原 `parseProposalOutput` schema 校验（DSH 输出另过信封校验）。
  纠正 1 次后仍不合法/仍超限 → 保留 `STATE_PROPOSAL_TOO_LARGE` 阻塞，绝不裁剪，落库 0 条。
  `STATE_PROPOSAL_INVALID` 不自动改写（直接 BLOCKED）；`auto_repair=false` 不纠正；每章一次
  （`proposal_correction_used` 持久化到 step detail，作者重试才由 `service.retryRun` 重置）。
  **已知限制**：memory 超限只验收 ≤4000 字 + 提示词约束，无法机械证明合并后事实一条不丢；
  summary/note 同样只按长度校验。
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
- **作者重试只重置当前章的修复/纠正计数，不缓存失败尝试**：`service.retryRun` 重置
  `PROSE_GENERATION` 的 `repairs_used` / `dsh_repair_attempts` / `advisory_repair_used` /
  `exception_repair_used` / `dsh_attempted_fingerprints` / `dsh_applied_fingerprints` / `repair_problem_attempts`
  与 `STATE_PROPOSALS`（若存在）的
  `proposal_correction_used` / `proposal_correction_calls` / `dsh_repair_attempts`；已完成步骤、草稿与已付费
  调用保留。DSH 指纹 `dshRepairFingerprint = sha256(JSON.stringify([runId, chapterId, failureCode,
  inputHash, proposalHash]))` 每章同指纹最多一次 DSH 尝试；只有成功且真正被应用为候选正文的结果才写
  `dsh_applied_fingerprints`，失败/被拒的尝试不写入、不缓存。

## 六、自动修复闭环与运行时 DSH 修复（不静默、不复用旧结论）

- **问题三分，不可改写就停**：`classifyGateIssues` 分 `blocking`（major/critical）、`advisory`（minor 且属于
  `ADVISORY_FIXABLE_CODES`）与 `unfixable`（blocking 中不在 `FIXABLE_BLOCKING_CODES` 的项，如
  `BLUEPRINT_AS_PROSE` 或未登记的新阻断码）。存在 `unfixable` → 不发起修复直接 `QUALITY_GATE_FAILED`
  BLOCKED，不烧修复预算。建议修复只收能靠改写正文消除的 minor 码（`REDLINE_HITS` / `TIC_OVERUSE`
  仅在 minor 档进建议修复）。
- **修复后必须重跑全部检查**：阻断修复的每一轮（DSH 优先、模型回退共享同一轮 `repairs_used`）先保存新草稿，
  再重新执行 `#runGates`（红线 / 连续性 / 质量）；建议修复同样先存新草稿再复验。**绝不在旧结论上提交**。
- **unknown 不得变通过**：红线/连续性 `unknown` 直接停（`REDLINE_SCAN_UNKNOWN` / `CONTINUITY_CHECK_UNKNOWN`），
  修复或提交都不会把它变成 `pass`；建议修复复验出现 `unknown` 也判变差并回滚原稿重跑门禁。
  连续性 `warning` 映射为 minor `CONTINUITY_WARNING`（带 `upper` 上限），修复长度上限取
  `min(floor(目标×1.8), 连续性上限)`，避免修完仍踩更严格的告警线。
- **建议修复变差回滚**：五项判据任一成立即回滚——advisory 数量增加、出现任何 major/critical、红线或连续性
  unknown、红线命中数增加、目标字数偏离度变大。回滚恢复原稿与旧 `draft_id`（新草稿保留为未应用历史，不删除），
  记 `QUALITY_ADVISORY_REPAIR_REVERTED`，并以原稿重跑门禁取最终结论；接受则以复验结论为准，记
  `QUALITY_ADVISORY_REPAIR_APPLIED`。每章最多一次建议修复（`advisory_repair_used` 持久化）；
  `auto_repair=false` 或预算用尽 → `QUALITY_ADVISORY_REPAIR_SKIPPED`，不调用、不阻断。
- **DSH 只读隔离，不写库**：`runtime-fix.mjs` 纯函数负责提示词、严格解析、covers 校验与指纹；宿主
  `ocbAutopilotCallDshRepair` 复用 `runHarnessTaskWithProgress`，但每次调用隔离：临时空 cwd（用后清理）、
  `novel` profile + `buildIsolatedRepairPatch()`（禁用 `tool-fs`、`tool-fs-search`、`tool-bash`、
  `openviking-memory-runtime`、`novel-quality-auditor`、`novel-tools`，`system-prompt` 覆盖为只读修复角色）、
  `taskPatch` 与模型覆盖合并成单个 `--patch`（物化失败 fail-closed）、占 `HARNESS_CONCURRENCY` 槽位且槽满
  `HARNESS_BUSY` 不排队（同轮回退模型）。DSH 只返回文本：正文由引擎走 `saveDraft` + 提交事务，提案由宿主
  `proposeEvents` / `proposeMemory` 落 pending，均走既有 CAS、回执、门禁复核与作者授权口径；不写正式正文、
  不写状态正典、不发审批。
- **宿主严格校验 / 复验 fail-closed**：DSH 输出必须通过 `parseDshRepairResult`——只允许 ```json 围栏、字段
  白名单（prose：`kind/run_id/chapter_id/text`；proposal_correction：`kind/run_id/chapter_id/events/memory`）、
  `kind` 匹配、`run_id`/`chapter_id` 回显一致（错作品/错章拒绝）、正文非空且 ≤ 30000 字；
  提案纠正再过 `parseProposalCorrectionOutput`（covers 覆盖 + 限额）与 `parseProposalOutput`；正文修复结果与
  建议修复结果都必须经门禁复验，提交端仍按 `gates.text_sha256` 与 `style_only` 例外码双向相等复核；蓝图满足
  既有解析与越界校验（DSH 修复不改蓝图，蓝图越界仍走 `BLUEPRINT_OUT_OF_SCOPE`）。任何不符 →
  `DSH_REPAIR_REJECTED` / `DSH_REPAIR_FAILED` → 同轮回退模型；模型也修不好就保持原阻塞，绝不把「已请求修复」
  当「已修复」。门禁类错误（预算/次数/定价/run 不存在）与取消不回落模型，原样上抛。
- **有界循环与例外修复（2026-12-26）**：默认 `max_repairs_per_chapter = 1`（前端默认值同）；常规轮数用尽后仍有
  正确性阻断时，仅当 `maxRepairs > 0`、`exception_repair_used` 未用过、且上一次修复消除了至少一条原阻断
  （`repair_problem_attempts[].before_signatures` 对比当前阻断签名；缺 before_signatures 的旧明细视为可授予）才授予
  **唯一一次例外修复**（决策 `QUALITY_EXCEPTION_REPAIR_GRANTED`，状态 `exception_repair_used` 持久化，断点恢复不重复授予）；
  无进展 → `QUALITY_REPAIR_NO_PROGRESS_STOP` + `QUALITY_GATE_FAILED` 阻塞；例外已用 / 未授权 → 直接
  `QUALITY_GATE_FAILED`。例外修复与常规修复走完全相同的 DSH 优先 / 模型回退 / `#callPaid` 闸门 / 草稿 / 复验路径，
  `repair_history[].exception_repair = repairsUsed > maxRepairs`。复审次数上界：初检 1 + 每次修复后复核 1（默认最多 3 次
  `AI_REVIEW`、2 次修复，无无界循环）。
- **约束前置与送达校验（2026-12-26）**：引擎生成 / 模型修复 / DSH 修复提示词共用 `writingConstraintCatalog()` 的
  【写前约束对照】块（hard 5 + guard 3 + soft 3，hard+guard ≤8 行、soft ≤3 行、净字符数 ≤ 旧手写约束块 872 字；
  不传 `constraintList` 的旧调用逐字节不变）。传入时旧手写约束块被替换去重（对话占比 / 元叙述 / 逐句自查 / 章界承接 /
  字数等只出现一次），20 条统一清单其余项、`ability:*` 长问句、无检查器的数量类要求不进生成 prompt；字数阈值
  0.9–1.15 只作建议、>1.8 倍只记 minor，不再声称「超出即退回修复」。调用前 `#assertConstraintDelivery` 在最终
  prompt 上核对整块送达，缺块 → `CONSTRAINT_NOT_DELIVERED`、不调用、不花 token。内置自查只是提示词要求，不当作通过
  证据；独立 `AI_REVIEW` 与逐字引文校验等既有护栏全部保留。复审结构化 `ruleId` + 程序计算 `span`（仅已知清单 id，
  span 由正文 indexOf 计算，引文不命中为 null 且 major 仍不阻断），随 `AI_REVIEW` 步骤明细与三处投影保留。
- **残留与例外如实透出**：COMMIT step `detail` 写 `quality_exception`（仅 `'style_only'` 或 `''`）、
  `style_exception_codes` 与 `auto_fix: { attempts, dsh_attempts, exception_repairs, resolved_codes, remaining_codes,
  exception_codes }`；correctness 阻断一律 BLOCKED，只有仅剩 `tier:'style'` 阻断项且预算用尽才带风格例外提交。
  `remaining_codes` 不阻断但必须进入 preview、完成页与 `auto_fix_log`，不得显示成「全部通过」；
  `auto_fix_log` 只含 `{decision, chapter_id, reason, created_at}` 白名单（最多最近 100 条），**不含 prompt /
  正文 / 密钥**；旧运行无这些字段时 preview 给 `null / '' / []`，界面保持旧文案。
- **费用与闸门边界**：DSH、纠正、建议修复调用都经 `#callPaid`，共用预算预占、`api_call_limit`、usage 记账与
  取消检查；DSH usage 未知时按 `run.model || 'deepseek-flash'` 保守估算并记 `usage_available=0`
  （`actual_cost_micros=null`，实际费用未知，绝不当 0）；`auto_repair=false` 时 `maxRepairs=0`，不发起任何
  修复 / DSH / 纠正 / 建议修复调用。
