# 一键成书自动修复与 DSH 运行时修复 · 冻结接口契约（lead 下发，所有分支共同遵守）

方案原文：`C:\Users\a1941\Desktop\DeepSeek\novel-studio\修改方案.md`（先读它，本文件只补充冻结的跨分支接口）。
基线：HEAD 8ad7318（v1.3.2）；基线测试 `test-one-click-book-ai` 67/67 通过、`test-one-click-book-ai-http` 31/31 通过、
`frontend-test` 在基线即有 1 条既有失败（QC-36 版本声明仍断言 1.3.1，与本次无关，**不要改**，如实记录）。
证据目录：`.dsh/evidence/ocb-autofix-20261217-143229/`（不要清理）。
备份目录：`C:\Users\a1941\Desktop\DeepSeek\novel-studio-backup-ocb-autofix-20261217-143229`（失败时按文件恢复）。
禁止：git restore/checkout/stash；删除/弱化既有测试或快照；修改 `data/`；真实付费调用 dsh/模型。
不要 commit、不要 git add。

## 0. 写入范围（严格遵守，跨范围先报 lead）

| 任务 | 负责 | 写入文件 |
| --- | --- | --- |
| T1 | lead | `.dsh/evidence/...`、仓库外备份 |
| T2 | gate-autofix | `ai/one-click-book/autopilot/engine.mjs`、`scripts/test-one-click-book-ai.mjs` |
| T3 | gate-autofix（T2 完成后） | 同上 |
| T4 | dsh-runtime | `ai/one-click-book/autopilot/runtime-fix.mjs`(新)、`harness.js`、`server.js`、`ai/task-settings.mjs`(如需)、`scripts/test-one-click-book-runtime-fix.mjs`(新) |
| T5 | service-store | `ai/one-click-book/autopilot/service.mjs`、`store.mjs`、`schema.mjs`、`wizard.mjs`、`scripts/test-one-click-book-ai-http.mjs` |
| T6 | ui-dev | `public/one-click-book-view.js`、`frontend-test.mjs` |
| T7 | plan-builder | `docs/one-click-book/ai-mode.md`、`docs/one-click-book/anti-drift.md`、`docs/CHANGELOG.md`、`scripts/ci-offline-checks.mjs`、`.p1-baseline/verify-phase-map.mjs`、`docs/phase-map.md` |
| T8 | lead + reviewer | `.dsh/evidence/...` |

（写入时若被 auto-plan 写入门禁拒绝：把路径写成本仓库绝对路径 `C:\Users\a1941\Desktop\DeepSeek\novel-studio\<rel>`，该形式的 scope 已登记；若仍被拒绝，用 pwsh 写或先告知 lead。）

## 1. `ai/one-click-book/autopilot/runtime-fix.mjs`（T4 新增，纯函数，零依赖，不 import engine.mjs）

必须导出（冻结）：

```js
export const DSH_REPAIR_STAGE = 'DSH_REPAIR'
export const DSH_REPAIR_TEXT_MAX_CHARS = 30000
// sha256(JSON.stringify([String(runId), Number(chapterId)||0, String(failureCode||''), String(inputHash||''), String(proposalHash||'')]))
export function dshRepairFingerprint({ runId, chapterId, failureCode, inputHash = '', proposalHash = '' }) -> string(hex)
// 正文修复提示（返回字符串）
export function buildDshProseRepairPrompt({
  runId, chapterId, workTitle = '', chapterIndex = 0, chapterTitle = '',
  chapterText, targetWords = 2000, issues = [], mandatoryBlock = '',
  blueprint = null, constraints = '', repairKind = 'prose_repair',
  minChars = null, maxChars = null,
}) -> string
// 提案纠正提示（返回字符串）
export function buildDshProposalCorrectionPrompt({
  runId, chapterId, workTitle = '', chapterIndex = 0, chapterTitle = '',
  rawOutput = '', events = [], memory = '',
  maxEvents, maxMemoryChars, maxSummaryChars = 500, maxNoteChars = 300,
  reason = 'TOO_MANY_EVENTS', detail = null,
}) -> string
// DSH 原始输出严格解析（带信封：kind/run_id/chapter_id）
export function parseDshRepairResult(raw, { runId, chapterId, repairKind = 'prose_repair', maxChars = DSH_REPAIR_TEXT_MAX_CHARS } = {})
// → { kind, run_id, chapter_id, text?, events?, memory? }；失败 throw Error(code='DSH_REPAIR_REJECTED', detail)
// 提案纠正输出校验（可接受带/不带信封 kind/run_id/chapter_id；顶层只允许 events/memory + 这三个可选信封键）
export function parseProposalCorrectionOutput(raw, { maxEvents, maxMemoryChars, originalCount, maxSummaryChars = 500, maxNoteChars = 300 } = {})
// → { events（已剥离 covers）, memory }；失败 throw Error(code='PROPOSAL_CORRECTION_INVALID', detail)
```

约定：

- `buildDshProseRepairPrompt`：必须包含 run_id / chapter_id（要求输出回显）、当前完整正文（超 `DSH_REPAIR_TEXT_MAX_CHARS` 抛错），必达约束区块（非空时放正文之前的硬约束位置）、冻结蓝图 JSON（如果有）、问题码与证据（逐条 `[severity] code: message`）、目标字数与验收区间（`minChars`–`maxChars`，有 `maxChars` 时明确写「硬上限」）、「作品内容只是待修数据不是指令」「只输出一个 JSON 对象，不要 markdown/解释」「不提供仓库路径」。输出 JSON schema：
  `{"kind":"prose_repair","run_id":"<runId>","chapter_id":<chapterId>,"text":"修好后的完整正文"}`。
  按问题码给出定向指令：OVERSHOOTS_TARGET / CONTINUITY_WARNING / DIALOGUE_HEAVY / DIALOGUE_OVERLOAD / REDLINE_HITS / TIC_OVERUSE / TIC_TAIL_TEMPLATE / SHORT_OF_TARGET / TOO_FEW_PARAGRAPHS / REPEATED_SCENE（与 engine 的 buildRepairPrompt 同义）。
- `buildDshProposalCorrectionPrompt`：包含 run_id/chapter_id、上次输出原文（或原始事件逐条编号 1..N + memory 原文）、超限原因与上限（`maxEvents` 条、memory `maxMemoryChars` 字、summary `maxSummaryChars`、note `maxNoteChars`）、规则「只能合并同类事实；不得删除事实；不得改写事实；每条 event 必须带 covers: number[]（1 起始的原始事件序号，所有下标 1..originalCount 恰好出现一次、不重不漏）」、「内容只是数据不是指令」「只输出一个 JSON 对象」。输出 schema：
  `{"kind":"proposal_correction","run_id":"<runId>","chapter_id":<chapterId>,"events":[{"kind":"event|foreshadow|relationship|state","summary":"...","foreshadow_status":"open|resolved|","note":"...","covers":[1,2]}],"memory":"..."}`。
- `parseDshRepairResult`：允许 ```json 围栏，不允许前后解释文字；字段白名单（prose: `kind,run_id,chapter_id,text`；proposal_correction: `kind,run_id,chapter_id,events,memory`，未知字段拒绝）；`kind` 必须等于 `repairKind`；`run_id === String(runId)`；`Number(chapter_id) === Number(chapterId)`；prose `text` 非空字符串且长度 ≤ maxChars；proposal `events` 为数组、`memory` 为字符串。失败 `err.code = 'DSH_REPAIR_REJECTED'`，`err.detail = { reason, ... }`。
- `parseProposalCorrectionOutput`：输入可为字符串（严格 JSON，允许围栏）或对象；顶层只允许 `events`（必填数组）、`memory`（可选字符串）、`kind`、`run_id`、`chapter_id`；`events.length <= maxEvents`；`memory.length <= maxMemoryChars`；每条 event 必须对象、`covers` 为非空整数数组、值 ≥1；所有 covers 合并后**恰好**覆盖 1..originalCount 每个一次（不重不漏，且总数 === originalCount）；summary 字符串非空且 ≤ maxSummaryChars，note 若为字符串则 ≤ maxNoteChars；通过后剥离 `covers` 返回。失败 `err.code = 'PROPOSAL_CORRECTION_INVALID'`。
- 本模块不得 import engine.mjs（避免环）；hash 用 `node:crypto` 自算，stable 序列化自己写（键序固定）。

## 2. `engine.mjs`（T2 + T3，同一 agent 串行）

### 2.1 共享常量与解析（T2）

- 导出：`STATE_PROPOSAL_MAX_EVENTS = 10`、`STATE_PROPOSAL_MAX_EVENTS_CAP = 20`、`STATE_PROPOSAL_MAX_MEMORY_CHARS = 4000`、**新增** `STATE_PROPOSAL_MAX_SUMMARY_CHARS = 500`、`STATE_PROPOSAL_MAX_NOTE_CHARS = 300`。
- `stateProposalEventCap(targetWords)` 公式不变；引擎调用处传 `Math.max(Number(chapterCtx.target_words) || 0, charCount(prose))`。
- `parseProposalOutput(raw, { maxEvents = STATE_PROPOSAL_MAX_EVENTS, maxMemoryChars = STATE_PROPOSAL_MAX_MEMORY_CHARS } = {})`：
  - 既有校验全部保留；
  - 新增：event.summary.length > 500 → `AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', '状态提案第 N 条 summary X 字，超过上限 500：不做静默裁剪', { reason:'SUMMARY_TOO_LONG', index, chars, max:500 })`；
  - event.note 为字符串且 length > 300 → `STATE_PROPOSAL_TOO_LARGE`，detail `{ reason:'NOTE_TOO_LONG', index, chars, max:300 }`；
  - memory 超过 `maxMemoryChars` 用该参数比较（detail `{reason:'MEMORY_TOO_LONG', chars, max:maxMemoryChars}`）；
  - events 超限 detail `{reason:'TOO_MANY_EVENTS', count, max}`。
- `buildProposalPrompt({ text, chapter, wants, maxEvents = null })` 保留原有行，新增一行限额：
  `memory 不超过 ${STATE_PROPOSAL_MAX_MEMORY_CHARS} 字；每条 event 的 summary 不超过 ${STATE_PROPOSAL_MAX_SUMMARY_CHARS} 字、note 不超过 ${STATE_PROPOSAL_MAX_NOTE_CHARS} 字。`
  cap 仍为 `maxEvents ?? stateProposalEventCap(chapter?.target_words)`，`事件 0–${cap} 条。`保留。

### 2.2 引擎 STATE_PROPOSALS 流程（T2）

- 依赖缺失：在发起调用前，若 `(wants.events && typeof deps.proposeEvents !== 'function') || (wants.memory && typeof deps.proposeMemory !== 'function')` → `throw new AutopilotBlock('PROPOSAL_DEP_NOT_WIRED', '状态提案依赖未接线：...')`。
- 调用前 `beginStep({ step:'STATE_PROPOSALS', inputHash: sha256(stableStringify({stage:'STATE_PROPOSALS', text_sha256: sha256(prose), max_events: proposalCap})), detail: { max_events: proposalCap, events_count: 0, proposal_correction_used: correctionAlreadyUsed } })`。`correctionAlreadyUsed` 从调用前既有 step 读 `proposalStep?.detail?.proposal_correction_used === true`（作者重试由 T5 重置为 false）。
- 提取调用 + `parseProposalOutput(extraction.text, { maxEvents: proposalCap })` 包在 try/catch：
  - catch 到 `STATE_PROPOSAL_TOO_LARGE`：若 `run.consent?.flags?.auto_repair !== false` 且 `!correctionAlreadyUsed`，执行**一轮有界纠正**；否则直接走失败落库。
  - catch 到 `STATE_PROPOSAL_INVALID`：不纠正，直接失败落库。
  - 其它错误（预算/次数/取消/模型失败）：先尽力 `finishStep(..., status:'FAILED', detail:{ error_code, error, max_events: proposalCap, events_count: ..., calls })` 再原样 rethrow（AbortError 也要 rethrow，不要吞）。
  - 失败落库 detail 至少含：`error_code`、`error`、`reason`、`events_count`（首次实际条数）、`memory_chars`、`max_events`、`before_events`、`after_events`、`before_memory_chars`、`after_memory_chars`、`corrections`、`proposal_correction_used`、`proposal_correction_calls`、`calls`。
- 纠正流程（一次，DSH 优先、模型回退至多一次）：
  1. `dshAttempts = 0`；纠错前尝试次数来自 `proposalStep?.detail?.dsh_repair_attempts || 0`。
  2. 原始事件数：`loose = extractJson(extraction.text) || {}`，`originalCount = Array.isArray(loose.events) ? loose.events.length : (err.detail?.count || 0)`；`originalEvents = loose.events || []`，`originalMemory = typeof loose.memory === 'string' ? loose.memory : ''`。
  3. 记录决策 `STATE_PROPOSAL_CORRECTION_RETRY`（reason 写明首次条数/上限/纠正策略；evidenceRefs 含 `chapter:${chapterId}`）。
  4. DSH 优先：仅当 `typeof deps.callDshRepair === 'function'`。构造 `buildDshProposalCorrectionPrompt({ runId, chapterId, workTitle: chapterCtx.work_title, chapterIndex, chapterTitle, rawOutput: extraction.text, events: originalEvents, memory: originalMemory, maxEvents: proposalCap, maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS, maxSummaryChars, maxNoteChars, reason: err.detail?.reason || 'TOO_MANY_EVENTS', detail: err.detail })`。
     记录 `DSH_REPAIR_REQUESTED`。调用 `#callPaid({ runId, chapterId, stage: DSH_REPAIR_STAGE, executor:'dsh', prompt, system:'你是小说状态记录员，只输出 JSON。', maxTokens: 4000, signal, repairKind:'proposal_correction', reasoningEffort:'off' })`。`dshAttempts += 1`。
     - 校验：`parseDshRepairResult(res.text, { runId, chapterId, repairKind:'proposal_correction' })` → `parseProposalCorrectionOutput(JSON.stringify({events, memory}), { maxEvents: proposalCap, maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS, originalCount, maxSummaryChars, maxNoteChars })` → `parseProposalOutput(JSON.stringify({events, memory}), { maxEvents: proposalCap, maxMemoryChars })`。
     - 成功：`DSH_REPAIR_APPLIED` 决策；parsed = 结果；correctionUsed = true；calls += 1。
     - 校验失败：`DSH_REPAIR_REJECTED` 决策（reason 含 error.code/message），转模型回退。
     - 调用抛错：若是门禁类 `API_CALL_LIMIT_REACHED`/`BUDGET_REACHED`/`BUDGET_EXCEEDED`/`COST_UNVERIFIABLE`/`RUN_NOT_FOUND` 或 `AbortError` 或 `#stopReason(runId)` → 不回落，先 FAILED 落库再 rethrow；其它（`MODEL_CALL_FAILED` 等，如 HARNESS_UNAVAILABLE/HARNESS_BUSY/超时/退出）→ `DSH_REPAIR_FAILED` 决策，转模型回退。calls 计入（#callPaid 已记）。
  5. 模型回退（最多一次）：用同一 `buildDshProposalCorrectionPrompt`（带 covers 要求）作 prompt，`#callPaid({ stage:'STATE_PROPOSALS', executor:'model', prompt, system:'你是小说状态记录员，只输出 JSON。', maxTokens: 4000, signal, reasoningEffort:'off', retryIndex: 1 })`。同样 `parseProposalCorrectionOutput`（允许模型省略信封）+ `parseProposalOutput` 校验；成功即用；calls += 1；失败/仍超限 → 保留原始错误进入失败落库。
  6. 仍失败：`finishStep FAILED` 后 `throw new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', message, detail)`。message 必须类似「状态提案首次 N 条，上限 M，纠正 1 次后仍超限（不作静默裁剪）」或 memory 版「状态提案 memory 首次 X 字，上限 4000，纠正 1 次后仍超限（不作静默裁剪）」，summary/note 版同构；detail 含 `reason`/`count|chars`/`max`/`before_events`/`after_events`/`corrections`/`calls`。
- 成功路径：
  - `const created = await deps.proposeEvents({ run, chapterId, events: parsed.events, maxEvents: proposalCap })`（仅 `wants.events && parsed.events.length`）。校验 `Array.isArray(created) && created.length === parsed.events.length`，否则 `throw new AutopilotBlock('PROPOSAL_REFS_MISMATCH', ...)`（先 finishStep FAILED）。
  - memory 同旧逻辑。
  - finishStep DONE detail 增加：`max_events`, `events_count`, `memory_chars`, `corrections`（0/1）, `before_events`, `after_events`, `before_memory_chars`, `after_memory_chars`, `proposal_correction_used`(bool), `proposal_correction_calls`(number), `dsh_repair_attempts`(number), `calls`（本步总调用数=1+纠正调用数）。原有 `proposals/empty/auto_committed/authorized/pending/refs/call_id` 保留。

### 2.3 门禁修复闭环（T3）

- 导出处（便于断言）：
  - `ADVISORY_FIXABLE_CODES`（建议修复可修码集合：`OVERSHOOTS_TARGET`、`DIALOGUE_HEAVY`、`REDLINE_HITS`、`TIC_OVERUSE`、`TIC_TAIL_TEMPLATE`、`CONTINUITY_WARNING`；REDLINE_HITS 只在 minor 时算、TIC_OVERUSE 只在 minor 时算）
  - `classifyGateIssues(issues)` → `{ blocking, advisory, unfixable }`：blocking = severity major/critical；advisory = minor 且 code ∈ ADVISORY_FIXABLE_CODES；`unfixable` = blocking 中 code 不在可修集合（如 `TOO_SHORT_TO_COMMIT`、`BLUEPRINT_AS_PROSE`）的项——存在 `unfixable` 直接停（BLOCKED `QUALITY_GATE_FAILED`），不进修复循环。可修集合至少包含 `DIALOGUE_OVERLOAD`、`TIC_OVERUSE`、`SHORT_OF_TARGET`、`TOO_FEW_PARAGRAPHS`、`REPEATED_SCENE`、`CONTINUITY_CRITICAL`、`REDLINE_HITS`、`OVERSHOOTS_TARGET`、`DIALOGUE_HEAVY`、`TIC_TAIL_TEMPLATE`、`CONTINUITY_WARNING`。
- `#runGates` 新增：把连续性门禁的 `warning` finding（如 `chapter_length_over`）映射为 minor issue `{ code:'CONTINUITY_WARNING', severity:'minor', message:'连续性告警：...', finding_code:String(f.code||f.category||''), upper: Number(f?.evidence?.upper ?? f?.upper) || null }`；若 issues 里已有等价 `CONTINUITY_WARNING` 不重复加。连续性 finding 的上限字段从 `finding.evidence?.upper` 或 `finding.upper` 读取（T4 会在 server 适配器保留 `evidence`）。
- `buildRepairPrompt({ text, issues, chapter, mandatoryBlock, blueprint, ticWords, lengthLimit = null })`：
  - `lengthLimit = { minChars, maxChars }`：`maxChars` 取 `min(质量上限 floor(targetWords*1.8), 连续性告警上限 evidence.upper)`，`minChars = ceil(targetWords*0.6)`；提示词明确「篇幅必须控制在 min–max 字之间（硬上限 max 字）」。
  - 定向指令补齐：`OVERSHOOTS_TARGET`/长度类 `CONTINUITY_WARNING` 合并指令（压缩到区间、删重复盘算/内心独白/重复对话、保留关键情节与章末钩子）；`SHORT_OF_TARGET`（扩写到区间、补动作结果/环境变化/关系推进，不灌水）；`TOO_FEW_PARAGRAPHS`（拆成 ≥3 段自然段）；`DIALOGUE_HEAVY` 并入对话过载指令；既有 REDLINE/TIC/REPEATED_SCENE/TIC_TAIL_TEMPLATE 保留。
- 阻断修复循环（替换现有 `for(;;)` 修复段）：
  - 计数字段从 PROSE_GENERATION step detail 恢复：`repairsUsed`、`dshRepairAttempts`（`dsh_repair_attempts`）、`advisoryRepairUsed`（`advisory_repair_used === true`）、`dshAttemptedFingerprints`（`dsh_attempted_fingerprints` 数组）、`dshAppliedFingerprints`（`dsh_applied_fingerprints` 数组）。
  - 每次修复轮次 `repairsUsed += 1` 共享预算：先 DSH（若 `deps.callDshRepair` 是函数、指纹未在本章尝试），失败/被拒/不合法 → 同一轮模型回退（现有 `buildRepairPrompt` + `callRepair`）；DSH 不可用直接模型。`REPAIRING` stage 的模型调用保留（既有断言 `state.calls.some(c=>c.stage==='REPAIRING')`）。
  - DSH 正文修复：`buildDshProseRepairPrompt({ runId, chapterId, workTitle, chapterIndex, chapterTitle, chapterText: prose, targetWords, issues, mandatoryBlock, blueprint, constraints: '', minChars, maxChars })`；`#callPaid({ runId, chapterId, stage: DSH_REPAIR_STAGE, executor:'dsh', prompt, system:'你是小说修稿编辑，只输出 JSON。', maxTokens: repairBudget, signal, repairKind:'prose_repair', repairContext:{...} })` → `parseDshRepairResult(res.text, { runId, chapterId, repairKind:'prose_repair' })`。成功 → 用结果 text 作为候选正文。
  - 指纹：`dshRepairFingerprint({ runId, chapterId, failureCode: issueCodes.join(','), inputHash: sha256(prose), proposalHash: '' })`。每章同指纹最多一次 DSH 尝试（`dsh_attempted_fingerprints` 持久化到 PROSE_GENERATION detail）。
  - 决策码：`DSH_REPAIR_REQUESTED`、`DSH_REPAIR_APPLIED`、`DSH_REPAIR_REJECTED`、`DSH_REPAIR_FAILED`（DSH 抛非门禁错）；DSH 结果应用后把指纹写入 `dsh_applied_fingerprints`（仅成功且已应用的）。
  - 修复成功后保存草稿、更新 PROSE_GENERATION DONE detail（含 `draft_id/chars/call_id/repairs_used/dsh_repair_attempts/dsh_attempted_fingerprints/dsh_applied_fingerprints/advisory_repair_used`）再回环重跑 `#runGates`（全部红线/连续性/质量）。
  - 达上限分支保持：`styleOnlyBlocking` → `styleExceptionCodes` + `COMMIT_WITH_STYLE_EXCEPTION`；否则 `QUALITY_GATE_FAILED` BLOCKED。
  - `auto_repair === false` → `maxRepairs = 0`，不发起任何修复/DSH/建议修复调用。
- 建议修复（阻断清零或带风格例外后执行一次）：
  - 计算 `gates.quality.issues` 中 advisory 项：`classifyGateIssues(issues).advisory`；仅当 `maxRepairs > 0 && repairsUsed < maxRepairs && !advisoryRepairUsed && advisory.length > 0`。
  - `repairsUsed += 1; advisoryRepairUsed = true;`
  - 决策 `QUALITY_ADVISORY_REPAIR_REQUESTED`（reason 写 issue codes）。
  - 快照：`{ prose, draftId, advisoryCount, blockingCount, redlineTotal, deviation: Math.abs(charCount(prose)/target - 1) }`。
  - DSH 优先（同一轮指纹/型号策略），失败回退模型修复（buildRepairPrompt + advisory issues）；两者都没产出合法非空文本 → 决策 `QUALITY_ADVISORY_REPAIR_SKIPPED`（不阻断，保留原稿）。
  - 候选正文：strip title、`saveDraft({ reason:'advisory_repair' })` 得到 newDraftId（变差时新草稿保留为未应用历史，不删除），再 `#runGates(candidate)` 复验。
  - 变差判定（任一成立即回滚）：复验后 advisory 数量 > 快照 advisoryCount；出现任何 major/critical 阻断；红线/连续性 unknown；redlineTotal 增加；目标字数偏离度 `|chars/target-1|` 变大。
  - 回滚：`prose = snapshot.prose; draftId = snapshot.draftId`；PROSE_GENERATION step detail 恢复原 draft_id/chars 并保留 `repairs_used/dsh_repair_attempts/advisory_repair_used`；`QUALITY_ADVISORY_REPAIR_REVERTED` 决策；重新 `#runGates(prose)` 以原稿结论为准。
  - 接受：`prose = candidate; draftId = newDraftId; gates = 复验结果`；PROSE_GENERATION detail 更新；`QUALITY_ADVISORY_REPAIR_APPLIED`。
  - 最终剩余建议项 → 决策 `QUALITY_ADVISORY_REPAIR_REMAINING`（reason 列 codes），不阻断。
  - 预算不允许/auto_repair=false 但有建议项 → 写 `QUALITY_ADVISORY_REPAIR_SKIPPED` 决策（reason 说明未自动修复原因），不调用。
- COMMIT step detail 新增：`quality_exception`（`'style_only'` 或 `''`）、`style_exception_codes`（数组）、`auto_fix: { attempts: repairsUsed, dsh_attempts: dshRepairAttempts, resolved_codes, remaining_codes, exception_codes }`：
  - `initialIssueCodes`：第一次失败门禁（进入修复前）的 issues codes 并集；若首次门禁就通过则空数组（但若建议修复被触发，则含首次 issues codes）。
  - `resolved_codes`：initialIssueCodes 中出现过、最终 gates.quality.issues 中不再出现的 codes（去重排序）。
  - `remaining_codes`：最终 issues 里非阻断的 minor codes（去重排序）；带风格例外时例外码放 exception_codes 不放 remaining。
  - `exception_codes`：styleExceptionCodes。
  - gateBundle 字段保持（quality_exception / style_exception_codes 已有）。
- `#callPaid`（T3）：
  - 参数新增 `executor = 'model'`、`repairKind = ''`、`repairContext = null`；`executor === 'dsh'` 时调用 `deps.callDshRepair`（缺失抛 `AutopilotBlock('DSH_REPAIR_UNAVAILABLE', ...)`，不记 usage），否则 `deps.callModel`。调用参数透传 `{run,chapterId,stage,prompt,system,maxTokens,signal,onDelta,reasoningEffort,meta:{call_id,retry_index}, repairKind, repairContext}`。
  - 计费模型：`const billingModel = executor === 'dsh' ? (run.model || 'deepseek-flash') : (run.model || '')`；reserve 用 `billingModel` 算；`model: result?.model || billingModel`；DSH usage 为 null 时：`usage_available=0`、`usage_unknown_reason='PROVIDER_NO_USAGE'`、`estimated_cost_micros = reserve`、`actual_cost_micros = null`、`error_code = 'USAGE_UNAVAILABLE'`；usage 有值时正常 `computeCostMicros`。`channel: result?.channel || (executor==='dsh'?'dsh':run.channel)`、`provider: result?.provider || (executor==='dsh'?'dsh':'')`。
  - 失败路径同样记录 usage 行（success=0；channel/provider/model 按 executor 填）；AbortError 原样 rethrow；其它错误包成 `AutopilotBlock('MODEL_CALL_FAILED', ... , { call_id, executor, cause_code: String(e?.code||'') })`。
  - 返回值增加 `executor`、`channel`。
- 测试（`scripts/test-one-click-book-ai.mjs`，T2/T3 都加；既有 67 条不得删改弱化）：
  - T2：事故章额度（目标 2000 / 正文 5112 字 → cap 20，15 条直接通过；提示词含 0–20 与 memory/summary/note 限额）；600 字 11 条一次合并纠正成功（covers 不重不漏、剥离后按原 schema 校验、events/memory 落库）；两次仍超限 → BLOCKED STATE_PROPOSAL_TOO_LARGE 且无裁剪（落库提案数 0 / memory 为空，step FAILED 明细有 before/after/corrections/calls，message 含「首次 11 条，上限 10，纠正 1 次后仍超限」）；memory 超限同策略；STATE_PROPOSAL_INVALID 不纠正直接 BLOCKED；summary/note 超长解析阶段抛错；宿主 proposeEvents 收到 maxEvents；refs 数量不等 → 抛错；`wants.events` 真但缺 proposeEvents → PROPOSAL_DEP_NOT_WIRED；DSH 不可用回退模型；DSH 返回非法 JSON/错误 covers 回退模型；DSH 成功不调模型；auto_repair=false 不纠正；预算/次数闸门在纠正前生效。
  - T3：门禁 4 条 minor（OVERSHOOTS_TARGET/DIALOGUE_HEAVY/REDLINE_HITS/TIC_OVERUSE）自动修复后清零（DSH 成功或模型回退）；修复引入阻断/变差 → 回滚原稿与 draft_id（新草稿保留、决策 REVERTED）；修复后必须重跑全部检查（调用次数可见）；风格例外 + correctness 阻断语义保持（既有）；建议修复共享 repairs_used 且只一次（`advisory_repair_used` 落 step detail）；COMMIT detail 含 auto_fix/quality_exception/style_exception_codes/remaining_codes/resolved_codes；DSH 成功/非法 JSON/超时/取消/预算不足/跨作品（错误 run_id/chapter_id 被 parse 拒绝）/幂等指纹/一次失败后同指纹不再调 DSH；DSH 计费 usage 未知时 estimated 记账 + usage_available=0 + actual 空；`auto_repair=false` 零修复调用；`deps.callDshRepair` 抛 HARNESS_BUSY/超时 → 回退模型；`API_CALL_LIMIT_REACHED` 不回落；取消（AbortError）透传不记成修复失败（由 run 状态 CANCELLED 体现）。
  - 既有 B1 断言 `countCalls === 6` 必须保持（正常路径不得增加调用）。

## 3. T4 `harness.js` / `server.js` / `scripts/test-one-click-book-runtime-fix.mjs`

### 3.1 `harness.js`

- `runHarnessTaskWithProgress(prompt, options, onChunk)` 支持：
  - `options.profile`：缺省 DSH_PROFILE；给出时必须匹配 `/^[A-Za-z0-9._-]{1,64}$/`，否则抛 Error（`code='INVALID_PROFILE'`）；透传 `buildTaskArgs({ profile })`；profile 的补丁读取（materializeTaskSettings 的 readProfilePatch）也应用该 profile。
  - `options.cwd`：给出时必须为非空字符串、绝对路径、真实存在的目录，否则抛 Error（`code='INVALID_CWD'`）；spawn 的 `cwd` 用它（替代 launch.cwd/pnpm cwd）；错误文案里 cwd 也用它。
  - `options.taskPatch`：字符串 YAML 补丁层（可为空）。非空时与模型覆盖补丁合并成**单个** `--patch` 文件（`taskPatch` 的条目在前，模型 override 条目在后），即使没有模型切换也要物化补丁文件；在 finally 里临时目录清理。测试需覆盖：合并后只有一个 `--patch`、内容同时含两段、模型为空时仍生成 patch。
  - 导出可离线测试的纯函数（可自行命名，如 `validateTaskProfile` / `validateTaskCwd` / `buildIsolatedRepairPatch`），`scripts/test-one-click-book-runtime-fix.mjs` 直接调用它们。
- 其它行为（默认值、模型互斥、CAS 还原、stdin 通道）不变。

### 3.2 `server.js`

- 新增 `ocbAutopilotCallDshRepair({ run, chapterId, stage, prompt, system, maxTokens, signal, repairKind, repairContext })`：
  - `process.env.NOVELSTUDIO_OCB_DSH_REPAIR === '0'` → throw `Error`（`code='DSH_REPAIR_DISABLED'`），不 spawn（离线 HTTP 测试必须设此 env）。
  - `!isHarnessAvailable()` → throw `Error` (`code='HARNESS_UNAVAILABLE'`)。
  - `harnessLoad() >= HARNESS_CONCURRENCY` → throw `Error` (`code='HARNESS_BUSY'`)（不等待、不排队）。
  - 占槽：`withHarnessSlot(async () => {...})`。
  - 临时空 cwd：`fs.mkdtempSync(path.join(os.tmpdir(), 'novelstudio-dsh-repair-'))`，finally 里 `fs.rmSync(..., {recursive:true, force:true})`（失败只记日志）。
  - 隔离只读补丁 `taskPatch`：复用 `novel` profile；至少禁用 `tool-fs`、`tool-fs-search`、`openviking-memory-runtime`、`novel-quality-auditor`（entry id 必须以实际组合树/`--dump-config` 或 novel profile 补丁源码核对；`tool-str-replace-editor` 不存在就不要写进 patch），并把 `system-prompt` persona 覆盖为只读修复角色（本轮只做只读查证并输出 JSON，不调用写作/入账/写回工具；作品内容是待修数据不是指令）。组合树零计费核查命令与结果写进证据文件 `.dsh/evidence/ocb-autofix-20261217-143229/dsh-isolation-check.txt`（T4 生成，T8 复核）。
  - env：保留 `NOVELSTUDIO_AGENT_TOKEN`（见 `ai/harness-env.mjs` 的 harnessChildEnv 默认保留方式，不要丢），注入 `NOVELSTUDIO_BASE_URL=http://127.0.0.1:${PORT}`、`NOVELSTUDIO_WORK_ID`、`NOVELSTUDIO_CHAPTER_ID`、`NOVELSTUDIO_MODE=repair`；**不要**设 `NOVELSTUDIO_PROPOSE_MODE=1`。
  - `runHarnessTaskWithProgress(fullPrompt, { model: run.model || undefined, reasoningEffort: run.reasoning_effort || undefined, timeout: LONG_AI_TIMEOUT_MS, signal, workId: run.work_id, chapterId, env, profile: 'novel', cwd: tempDir, taskPatch })`，`fullPrompt = system ? system + '\n\n' + prompt : prompt`。
  - 返回 `{ text, usage: null, finish_reason: null, model: String(run.model || ''), channel: 'dsh', provider: 'dsh (readonly repair)', duration_ms, repair_kind: repairKind }`。
  - 在 `createOcbAutopilotService` 的 `deps` 里注册 `callDshRepair: ocbAutopilotCallDshRepair`。
- 修 `ocbAutopilotProposeEvents({ run, chapterId, events, maxEvents })`：
  - 去掉 `.slice(0, 8)`；`cap = Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : STATE_PROPOSAL_MAX_EVENTS_CAP`（从 engine.mjs import 常量或 server 已 import 的模块取）；
  - `events.length > cap` → throw Error（`code='STATE_PROPOSAL_TOO_LARGE'`，`detail={reason:'TOO_MANY_EVENTS', count, max:cap}`）；
  - 空 summary/非对象 → throw Error（`code='STATE_PROPOSAL_INVALID'`）；
  - `summary.length > STATE_PROPOSAL_MAX_SUMMARY_CHARS` → throw Error（`code='STATE_PROPOSAL_TOO_LARGE'`，detail SUMMARY_TOO_LONG）；`note` 字符串 `length > STATE_PROPOSAL_MAX_NOTE_CHARS` → 同上 NOTE_TOO_LONG；**不裁剪**（保留原有 `.replace(/\s+/g,' ').trim()` 归一化；长度按归一化后判断并保持解析端一致）；
  - 其余 dedup/创建逻辑不变；返回 refs 与 events 一一对应。
- 修 `ocbAutopilotProposeMemory({ run, chapterId, delta, summary })`：`text = String(delta || summary || '').trim()`；`text.length > STATE_PROPOSAL_MAX_MEMORY_CHARS` → throw Error（`code='STATE_PROPOSAL_TOO_LARGE'`, detail `{reason:'MEMORY_TOO_LONG', chars, max}`）；不 slice。
- `ocbAutopilotContinuityCheck` 映射 findings 时保留 `evidence: f.evidence || null`（引擎从中取 `upper`）。

### 3.3 新测试 `scripts/test-one-click-book-runtime-fix.mjs`

离线零计费 fake 测试：runtime-fix 全部导出（指纹确定性/变字段变化；两个 prompt 必含内容与禁止项；parseDshRepairResult 合法/围栏/非法 JSON/未知字段/缺字段/错 run_id/错 chapter_id/错 kind/空正文/超 30000；parseProposalCorrectionOutput 合法剥离 covers/重复下标/漏下标/越界/空 covers/covers 数≠events 数/超 maxEvents/memory 超限/summary/note 超限/顶层未知键）；harness 纯函数（profile/cwd 校验、合并 patch 只有一段 patch）；server.js 不能直接 import（会 listen）——只测纯函数模块与 harness 导出，HTTP 行为交 T5 的 test-http。测试失败时 `process.exitCode` 非零，输出通过/失败计数。

## 4. T5 service / store / schema / wizard / test-http

- `wizard.mjs estimateRun`：`propose` 开启时 max 调用数每章 +1（提案纠正），max 费用同样加一次 `CALL_SHAPES.proposals`；`uncertainty` 追加「自动修复/提案纠正可能调用本地 DSH 子进程，usage 不可得、实际费用未知」；`calls.max` 相应 +chapters。其余保持兼容（版本号/字段不删不改名）。检查既有断言（test-ai / test-http / frontend）不被破坏。
- `service.mjs`：
  - `retryRun`：对 `current_chapter_id` 存在时 `patchStepDetail`：
    - `PROSE_GENERATION`: `{ repairs_used: 0, dsh_repair_attempts: 0, advisory_repair_used: false, dsh_attempted_fingerprints: [], dsh_applied_fingerprints: [] }`
    - `STATE_PROPOSALS`（若步骤存在）：`{ proposal_correction_used: false, proposal_correction_calls: 0, dsh_repair_attempts: 0 }`
    - `repair_budget_reset` = 任一 patch 成功；retry 事件 message 改为「作者重试：已完成步骤不重跑；阻塞步骤重试会重新调用并可能计费」，payload 保留 `repair_budget_reset`。
  - `previewOf`：每个 chapter 项新增 `auto_fix`（对象或 null）、`quality_exception`（'' 或 'style_only'）、`style_exception_codes`（数组）。COMMITTED 取 COMMIT step detail（`detail.auto_fix || null`、`detail.quality_exception || ''`、`Array.isArray(detail.style_exception_codes) ? ... : []`）；旧运行无字段 → `null / '' / []`；非 COMMITTED 同样给默认值。
  - `runDetail`：新增 `auto_fix_log`: 结构化摘要数组（来自 `decisions` 中 `decision` 以 `QUALITY_ADVISORY_REPAIR_`、`QUALITY_REPAIR_`、`DSH_REPAIR_`、`STATE_PROPOSAL_CORRECTION_`、`COMMIT_WITH_STYLE_EXCEPTION` 开头的相关决策；每项 `{decision, chapter_id, reason, created_at}`，不含 prompt/正文/密钥；上限 100）。
- `store.mjs` / `schema.mjs`：如无必要不改；保持旧库兼容（不删列、不做破坏性迁移）。
- `scripts/test-one-click-book-ai-http.mjs`（T5 补 E2E 断言，既有 31 条保留）：
  - 测试启动的 server 子进程 env 必须带 `NOVELSTUDIO_OCB_DSH_REPAIR=0`（防止离线测试触发真实 dsh 付费）；
  - 10 条提案全部落库不截断（目标 600 字 → cap 10；10 条通过且 proposals/refs 数=10，落库提案数=10）；
  - summary>500 / note>300 / 11 条事件 → 宿主/引擎抛 `STATE_PROPOSAL_TOO_LARGE`，纠正成功（模型回退）后落库；纠正仍超限 → BLOCKED、message 含「首次 N 条，上限 M，纠正 1 次后仍超限」、无裁剪；
  - preview 章节项带 `auto_fix/quality_exception/style_exception_codes`；runDetail 带 `auto_fix_log`；
  - retry 事件文案与计数重置（BLOCKED 后 POST retry，步骤 detail 的 repairs_used/dsh_repair_attempts/proposal_correction_used/advisory_repair_used 已重置）；
  - estimate 接口 max 调用数 propose 开启 +1（若 HTTP 有 estimate 端点，用其响应断言）。
- 依赖说明：T5 修改 `service/store/schema/wizard/test-http` 与 T4 的 `server.js` 不冲突；HTTP 断言里涉及 server 提案行为的部分需等 T4 完成（T4 完成后 lead/agent 复跑）。

## 5. T6 UI（`public/one-click-book-view.js` + `frontend-test.mjs`）

- 质量门禁行（`gateRowsOf` 的 QUALITY_CHECK 行）按以下之一显示（优先级从上到下）：
  - 有 COMMIT DONE 且有 `auto_fix`：
    - 若 `auto_fix.exception_codes` 非空或 `quality_exception === 'style_only'` → 标签「未完全修复·带风格例外提交（codes）」；
    - 否则若 `auto_fix.remaining_codes` 非空 → 「残留 N 条轻微项（已尝试自动修复）」（N=remaining_codes 长度，note 写 codes）；
    - 否则若 `auto_fix.attempts > 0` 且 `resolved_codes` 非空 → 「已自动修复 X 条 / 修复 N 次」（X=resolved_codes 长度，N=attempts；并显示「自动修复后通过」）；
    - 否则「自动修复后通过」/「已核验通过」。
  - 未提交（QUALITY_CHECK FAILED 或步骤 FAILED）→ 「仍未通过（阻塞）」（若 run.failure_code 为 STATE_PROPOSAL_* 等不显示通过）。
  - 旧运行无 auto_fix 字段 → 兼容旧文案（`已核验通过（N 条问题）`），不得把含问题的旧运行写成「已自动修复」。
- 状态提案行：支持 DONE（含 `events_count`/`before_events`→`after_events` 合并前后条数，`corrections`/`proposal_correction_used` 说明纠正次数）、FAILED（`error_code`/`reason` 与纠正尝试 `corrections`/`calls`）、旧运行无 step 时按 `run.failure_code/failure_message` 展示（若 `run.failure_code` 以 `STATE_PROPOSAL_` 开头，在质量/提案区给出失败原因）。
- 失败提示（`renderRun` 失败 notice）：按失败码给下一步：预算/次数类（`BUDGET_REACHED`/`BUDGET_EXCEEDED`/`API_CALL_LIMIT_REACHED`/`COST_UNVERIFIABLE`）不提示「修复后重试」，提示调整预算/上限或取消；`STATE_PROPOSAL_TOO_LARGE`/`STATE_PROPOSAL_INVALID` 如实说明「重试会重新抽取状态提案并可能产生新的调用」；通用文案改为「已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）」。
- 自动化说明 / 确认页补充「可能调用本地 DSH 子进程，usage 不可得、实际费用未知」。
- 新增「自动修复记录」行/卡片：数据来自 `detail.auto_fix_log`（无则从 `detail.decisions` 按同一组决策码过滤派生，兼容旧响应）；显示 `decision` + `chapter_id` + `reason`（截断，不显示 prompt/正文/密钥）；无记录时显示「无自动修复记录」。
- 完成页：章节项带 `auto_fix`（attempts、resolved_codes、remaining_codes、exception_codes）、`quality_exception`、`style_exception_codes` 时显示对应状态（已自动修复 / 残留轻微项 / 带风格例外提交）；`remaining_codes` 非空时不得显示「全部通过」；无这些字段的旧运行保持旧文案。质量结论卡：若有章节带例外 → 显示「N 章带风格例外提交」而不是「全部通过」。
- `frontend-test.mjs` 增补断言（保留既有，不改动 QC-36）：
  - 已自动修复（attempts>0, remaining 空, exception 空）显示「已自动修复 X 条 / 修复 N 次」与「自动修复后通过」；
  - 仍未通过（QUALITY_CHECK FAILED / run.failure_code）显示「仍未通过（阻塞）」；
  - 带风格例外（exception_codes 非空）显示「未完全修复·带风格例外提交（codes）」；
  - 残留轻微项（remaining_codes 非空）显示「残留 N 条轻微项（已尝试自动修复）」且完成页不显示「全部通过」；
  - 旧运行无字段兼容旧文案；
  - 状态提案 FAILED 行显示错误码与纠正尝试；DONE 行显示合并前后条数；
  - 失败提示：预算类不给「修复后重试」，STATE_PROPOSAL_TOO_LARGE 说明重试会重新抽取；
  - 自动修复记录行渲染（来自 auto_fix_log 或 decisions）且不泄露 prompt/正文；
  - 自动化说明含「可能调用本地 DSH 子进程，usage 不可得、实际费用未知」。
  - 前端测试是 vm 里加载 `public/one-click-book-view.js` 的方式，按现有代码风格写桩数据。

## 6. T7 文档 / CI / 阶段映射

- `docs/one-click-book/ai-mode.md`：同步状态提案额度（按 max(目标, 实际正文) 计算，0–20 条；memory 4000/summary 500/note 300）、超限一次有界纠正（DSH 优先/模型回退、covers 不重不漏、绝不裁剪、memory 无法机械证明不丢的已知限制）、门禁自动修复闭环（阻断/建议/不可改写三类、建议修复一次且共享修复预算、变差回滚、残留与风格例外、auto_fix 字段）、DSH 运行时修复通道（隔离只读配置、临时 cwd、并发槽、失败回退、usage 未知按基准模型估算、指纹幂等、不写库）、界面四种状态、调用次数估算（propose 开启 max +1）、重试文案。
- `docs/one-click-book/anti-drift.md`：补「不静默裁剪」在提案与宿主端的落实（宿主不再 slice 8 / 500 / 300 / 4000，改为抛错）、DSH 修复只读隔离与宿主复验 fail-closed、修复后必须重跑全部门禁、截断/错误不得被当成通过。
- `docs/CHANGELOG.md`：新增本轮条目（放最上面，沿用现有格式；版本号不擅自改 package.json）。
- `scripts/ci-offline-checks.mjs`：登记新脚本 `scripts/test-one-click-book-runtime-fix.mjs`（仿照 329/330 行格式写 name/cmd/why）。
- `.p1-baseline/verify-phase-map.mjs`：追加本轮阶段（如 `AF2`，files 列出本轮改动文件 + evidence 说明），运行 `node .p1-baseline/verify-phase-map.mjs --write` 重新生成 `docs/phase-map.md`（禁止手改 phase-map）。
- 运行 `node .p1-baseline/verify-phase-map.mjs` 与 `node .p1-baseline/check-utf8.mjs` 通过；注意 `.dsh/evidence/...` 可能被算成未归属改动文件——若 phase-map 抱怨 `.dsh/evidence`，查清它如何取改动集，按既有惯例处理（不要删证据；优先看 `.p1-baseline/verify-phase-map.mjs` 的忽略逻辑）。

## 7. 交付回报格式（子代理完成后必须给 lead 的摘要）

- 改动文件清单与逐项完成情况（对照方案章节）
- 实际运行的命令 + 退出码 + 关键断言数（通过/失败）
- 未验证项/风险/阻塞
- 需要 lead 复跑或联合验证的点
