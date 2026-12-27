# 更新记录（历史存档）

> 版本与改造轮记录集中在本文件；README 只保留发布状态与入口。
> 最新记录见本文件顶部。

---

### 🚀 v1.3.3 更新（2026-12-27）

> 承接 2026-12-20 的 v1.3.3（`cf61bc4`）与其后的审查修复（`5814b87`）；本版把 2026-12-20 → 12-27 工作树的全部改动一次发布（各轮细节见下方同名 Unreleased 记录）：一键成书修复闭环与实测优化（约束前置 / 复审结构化 / 默认 1 轮修复 + 例外修复、事实账本、整书审读与作者决定门禁、导出门禁统一、局部修订闭环）、已有作品阶段编排与长期记忆（记忆主本 `memory-store.js` 分段与离线兜底、剧情线挂靠路由、240 章分配与失败续跑、阶段上下文隔离）、UI 集成 pass（一键成书预检分组、运行页摘要、响应式布局）。

- 新增文件：`memory-store.js`、`ai/one-click-book/autopilot/outline.mjs`（含 `bindPlan / detailChanges / foundation / generationBlocks / outlineOf / parseObject / stageRanges` 兼容导出）、`server/routes/outline-binding-routes.mjs`、`.p1-baseline/test-memory-store.mjs`、`.p1-baseline/test-outline-integration.mjs`。
- 版本号与双语 README 徽章仍为 v1.3.3；`docs/phase-map.md` 由 `node .p1-baseline/verify-phase-map.mjs --write` 重新生成。
- 验证（本轮实测，零计费）：5 个文件 `node --check` 通过；`frontend-test.mjs` ALL PASS（938 项，0 失败）；`.p1-baseline/test-outline-integration.mjs` 6 条全 PASS；`check-utf8.mjs` 通过（0 非法）。

---

### 🔧 一键成书修复闭环改造：约束前置 / 复审结构化 / 默认 1 轮 + 例外修复（未发布 / Unreleased · 2026-12-26）

> 按 `一键成书修复闭环改造方案.md` 落地，只改一键成书 autopilot 整章修复链路（不动交互式审稿修稿与 `revision_closure`）；全部离线零计费验证，不改版本号、不提交/不推送。

- **约束前置（P0）**：`ai/one-click-book/autopilot/engine.mjs` 导出阈值共享常量（`COMMIT_MIN_CHARS=300`、`SHORT_RATIO=0.6`、`OVERSHOOT_RATIO=1.8`、`TARGET_MIN_RATIO=0.9`、`TARGET_MAX_RATIO=1.15`、`DIALOGUE_TARGET_RATIO=0.55`、`DIALOGUE_ADVISORY_RATIO=0.58`、`DIALOGUE_BLOCK_RATIO=0.72`、`TIC_TARGET_COUNT=1`、`TIC_ADVISORY_COUNT=3`、`TIC_BLOCK_COUNT=6`），`evaluateChapterQuality` / `evaluateTemplateTics` / `repairLengthLimit` / `buildProsePrompt` / `buildRepairPrompt` 读同一组数字；字数 0.9–1.15 只作建议（>1.8 倍只记 minor，不再声称「超出即退回修复」）。新增 `writingConstraintCatalog()`（hard 5 + guard 3 + soft 3：hard 为 `gate:length` / `gate:redlines` / `gate:genre_boundary` / `gate:fact_ledger` / `gate:continuity`，guard 为 `meta_narration` / `self_contradiction` / `gate:dialogue_ratio`，soft 逐字引用 `reviewPolicyChecklist()` 的 `proofreading` / `chapter_boundary` / `diag_over_explanation` 问句）与 `writingConstraintBlock()` / `missingConstraintDeliveries()`；`buildProsePrompt` / `buildRepairPrompt` / `runtime-fix.mjs buildDshProseRepairPrompt` 各加可选 `constraintList`（不传时旧输出逐字节不变，保 `NO_GOAL_PROMPT_SHA` 冻结），块位于可裁剪上下文之前、硬+边界 ≤8 行、软 ≤3 行、净字符数 ≤ 旧手写约束块 872 字；传入时替换去重（旧手写块被目录覆盖的条目不再出现第二遍，20 条统一清单其余项 / `ability:*` 长问句 / 无检查器的数量类要求不进生成 prompt）。引擎生成 / 模型修复 / DSH 修复（含建议修复）调用前 `#assertConstraintDelivery` 校验整块送达，缺块 → `CONSTRAINT_NOT_DELIVERED`、不发起付费调用。
- **复审结构化（P1）**：`buildReviewPrompt` 的 JSON 结构新增 `findings[].ruleId`（只判 verdict/ruleId/span/evidence，不产出重写指令）；`parseReviewFindings` 只保留 `reviewPolicyChecklist()` 已知 id（未知/缺失置空，不阻断），`span` 由程序按未截断 `quote` 的 `indexOf` 计算（UTF-16、end 不含；引文不命中/为空 → null）；`verifiedSemanticMajorFindings` / `pendingReviewIssues` 透传 `rule_id` + `span`，`buildRepairPrompt` 语义清单行附 `规则：[id]` 与 `位置：第 start–end 字`。三处投影同步：`server.js` OCB `saveReview`（`ruleId`/`span`）、`service.mjs` `review_findings`（`rule_id`/`span`）、`public/review-contract.js normalizeFinding`（可选 `rule_id`/`span`）。既有护栏不变（引文不逐字命中 major 不阻断、minor 不阻断、复审失败/不可解析不阻断、同正文哈希复用）。
- **循环预算与例外修复（P2）**：默认 `max_repairs_per_chapter = 1`（`wizard.mjs normalizeAutomation`、`public/one-click-book-view.js` 默认值）；`PROSE_GENERATION` 明细持久化 `exception_repair_used`（断点恢复不重复授予；`service.retryRun` 重置修复预算时一并清零）；`repair_problem_attempts[]` 增 `before_signatures`（`runtime-fix.mjs blockingIssueSignatures`，与 `repairProblemFingerprint` 同口径，数字折叠、200 字/条）。预算用尽仍有正确性阻断时：`maxRepairs > 0` 且例外未用且上一次修复消除了至少一条原阻断 → 授予唯一一次例外修复（`QUALITY_EXCEPTION_REPAIR_GRANTED`）；无进展 → `QUALITY_REPAIR_NO_PROGRESS_STOP` + `QUALITY_GATE_FAILED`；例外已用/未授权 → `QUALITY_GATE_FAILED`。例外修复与常规修复走完全相同的 DSH 优先 / 模型回退 / `#callPaid` 闸门 / 草稿 / 复验路径（不绕过任何门禁）；`repair_history[].exception_repair = repairsUsed > maxRepairs`，`auto_fix.exception_repairs = exceptionRepairUsed ? 1 : 0`。style-only 仍带例外提交不变。
- **费用估算**：`wizard.mjs estimateRun` 新增 `exceptionRepairReserve = auto_repair && max_repairs_per_chapter > 0 ? 1 : 0`、`totalRepairsMax = repairsMax + exceptionRepairReserve`；`maxCallsPerChapter` 与 `maxRepairCost` 改用 `totalRepairsMax`，review 复检数 `min(2, totalRepairsMax)`；P50/P90 不变。口径变化（非弱化）：P3-07 `calls.max` 12 → **14**；T5-E1 `calls.max` 4 → **5**（propose 关）/ 6 → **7**（propose 开）。
- **测试**：`scripts/test-one-click-book-ai.mjs` 新增 F-A–F-M 12 条（约束目录/体量/去重/旧调用冻结、阈值同源、约束前置主路径一次通过、复审结构化纯函数 + 引擎级、默认值、例外修复有进展/无进展/用尽仍失败/未授权/断点恢复、style-only + 复审次数上界），H5 预算闸门微元随正文/修复提示词增长由 27,000 重标定为 29,000；`scripts/test-review-ocb-review-batch.mjs` 的 `semanticBlock` helper 截止到【写前约束对照】/【质检问题】（编号行不再算进语义清单，断言未弱化）；`test-one-click-book-ai-http.mjs` T5-E1 字面常量同步。全套离线结果见交付报告。
- **文档**：`docs/one-click-book/ai-mode.md`（约束前置 / 复审结构化 / 例外修复 / 提交明细 / 成本口径）、`docs/one-click-book/anti-drift.md`（作者重试重置字段 / 有界循环与例外修复 / 约束前置与送达校验 / 残留透出）。

---

### 🔧 一键成书实测优化：审读影子核对 / 账本抽取覆盖 / 修复早停与可解释 / canon 归一审计 / DSH 前置检查 / 部分重导出合并（未发布 / Unreleased · 2026-12-24）

> 按 `优化方案.md` 第六节剩余 9 项建议落地；全部离线零计费验证，不改版本号、不提交/不推送。

- **P0-1 整书审读影子核对**（`book-audit.mjs` / `engine.mjs` / `service.mjs`）：`prepareBookAudit` 新增可选 `clues`（逐章 AI_REVIEW 中逐字核验通过、语义为事实矛盾且引文仍留在已提交正文里的遗留意见），提示词追加 `ocb-book-audit-clues-v1` 线索区块（无线索时提示词与 v2 逐字一致）；`applyBookAuditShadowCheck` 在模型判 `pass`/0 findings 但仍有遗留矛盾时确定性兜底为 `issues` + major/author_decide 阻断 finding，重算 `audit_hash`，引擎写 `BOOK_AUDIT_SHADOW_CONFLICT`（不写 `BOOK_AUDIT_RECORDED`）并标记 `untrusted_model_pass`/`shadow_check`；`bookAuditView` 透传新字段。
- **P0-2 事实账本抽取覆盖**（`fact-ledger.mjs`）：新增钟点状态（`state:time`，如「指针停在十一点四十七分」→ `11:47`）、名词+数量词（「怀表一只」）、完整度减半（「半枚店号」「店号只剩了一半」「磨掉了店号的一半」→ `completeness=0.5`）、持有者（`holder`）、位置（`location`）模式；通用物件名词表避免单字误命中「分钟」等；三章夹具抽出「怀表 11:47」「店号 0.5」且跨章零误报冲突。
- **P1-3 严重度校准固定评估集 + 遗留 minor 展示**：`test-one-click-book-ai.mjs` 新增 B11g 固定评估集（漏升级/误升级/风格/未逐字命中/自判 major/旧升级回落）；`preview.chapters[].review_findings` 透出逐章复审意见，完成页与运行页新增「逐章复审遗留 minor」卡片。
- **P1-4 修复循环早停与可解释**：`runtime-fix.mjs` 新增 `repairProblemFingerprint`（只看阻断问题码+消息，数字折叠）；引擎在「上次修复确实改写了正文但同一问题指纹复现」时提前终止（`REPAIR_REPEAT_FINGERPRINT_STOP`，风格类仍按带例外提交），不再重复付费；`PROSE_GENERATION` 明细新增 `repair_history`（每轮修前/修后哈希与字数、是否改写、executor、问题码、剩余问题码）与 `repair_problem_attempts`，运行页新增「修复历史」卡片。
- **P1-5 canon 别名与形状归一**（`ai/canon/changes.mjs` / `server.js`）：`CANON_TARGET_ALIASES` 扩充 world/terms/glossary/knowledge/plot/plotlines/foreshadows 等；`adaptAiCanonChanges` 增 `CANON_TARGET_NORMALIZED` 与 `CANON_SHAPE_NORMALIZED`（lookup↔data 缺位补搬：关系 from/to、知识 character/fact_key、world/term/plotline 标题、foreshadow/event/memory 摘要），未知 target 仍拒绝；`recordOcbCanonRepairs` 额外写 `CANON_TARGET_NORMALIZED` 审计决策；`test-canon-core.mjs` 增 NORM-01..06。
- **P1-6 DSH 修复前置健康检查**（`harness.js` `probeDshRepairHealth` / `engine.mjs`）：付费运行开始前探测开关、harness、profile 目录、`cordis.patch.yml` 可写性与真实写探测、启动方式；不通过则整轮禁用 DSH 修复（`dshRepairGate`）并写 `DSH_REPAIR_PRECHECK` 决策 + warning，直接走模型回退，不再逐章尝试失败；失败回退模型与 `unknown_cost_calls` 记账口径不变。
- **P2-7 部分重导出 manifest 合并**（`server.js` / `service.mjs`）：同正文（`candidate_sha256` 一致）部分重导出保留磁盘仍在且哈希匹配的旧格式记录、更新目标格式、写 `batch_formats`/`produced_formats`/`merged_previous_formats`/`dropped_previous_formats`；`deliverable_hash` 按合并后格式计算；导出记录只追加本次实际产出的格式。
- **P2-8 PDF/Edge 健壮性**（`export/pdf.mjs`）：渲染前按 workDir 加互斥锁（`.pdf-render.lock`，活跃锁 → 可降级的 `PDF_RENDER_FAILED`；超 5 分钟陈旧锁回收），渲染结束 `finally` 释放；新增 `cleanupStaleEdgeProfiles` 清理 >30 分钟的遗留 `ocb-edge-profile-*` 临时目录；超时子进程树清理与降级保持不变。
- **P2-9 前端状态诊断**（`public/one-click-book-view.js`）：`boot()` 记录最近一次结果（stored id、result、screen、error），顶栏新增「复制状态诊断」按钮与可展开诊断块（screen / wizard_id / run_id / run_status / last_boot），不含正文/prompt/密钥。
- **测试**：`test-one-click-book-book-audit.mjs`（33 用例，SH-01..04）、`test-one-click-book-ai.mjs`（B11g/H14/H15/H16/J6b/E2c/L9）、`test-one-click-book-fact-ledger.mjs`（F009）、`test-canon-core.mjs`（NORM-01..06）、`.p1-baseline/test-harness-env.mjs`（第 9 节探测 8 条）、`test-one-click-book-ai-http.mjs`（E7 部分重导出合并）；`node scripts/ci-offline-checks.mjs` 全绿。

---

### 🩹 一键成书实测修复：事实矛盾漏检 / 事实账本误报 / canon 关系别名 / 错误定位（未发布 / Unreleased · 2026-12-24）

> 真实 `deepseek-flash` 成书实测（新建 3 章 × 约 900 字，预算 5 元）暴露并修复；不改版本号，不提交/不推送。

- **AI_REVIEW 事实矛盾升级**：实测第 1 章「座钟敲六下。五点四十一分」、第 2 章「送修人姓名空着 vs 洇去半边」被模型标成 minor，绕过阻断修复直接提交。新增 `promoteVerifiedFactualReviewFindings`：逐字命中且含硬事实信号的 minor 升 major（保留原始 severity/审计标记）；含「赘述/换算/同一事实的两次表述」的风格意见不升级；旧轮次已升级条目可按新规则回落（避免重试死循环）。接入新结果与断点复用两条路径。
- **事实账本规则效果取句**：`按了一次表冠，没响` 与 `按了一次，没响` 原被抽成不同 effect（`表冠，没响` vs `没响`）并误报待确认冲突；现取触发后首个逗号后的效果分句，同义规则合并。
- **canon target 别名**：模型输出 `target=relationship` 被 `UNKNOWN_TARGET` 卡停整章；`CANON_TARGET_ALIASES` 归一为 `character_relation`（event/memory 同步），lookup 缺失时从 data/raw 提升 from/to；未知 target 仍拒绝。
- **DSH 失败诊断**：子进程崩溃首行 `node:fs:2483` 不再盖住后面的 `Error: EPERM … cordis.yml`（`SOURCE_LOCATION_RE` 识别 `node:<builtin>:<line>`、`ERROR_SUMMARY_RE` 允许裸 `Error:`），`.p1-baseline/test-dsh-launch.mjs` 增 3j。
- **测试/文档**：`test-one-click-book-ai.mjs`（B11f 扩充+172/172）、`test-one-click-book-fact-ledger.mjs`（17/17）、`test-canon-core.mjs`（194/0）、`test-dsh-launch.mjs`（24 条 ALL PASS）；同步 `docs/one-click-book/ai-mode.md`。

---

### 🩹 状态提案未知 kind 不再阻塞整本书（未发布 / Unreleased · 2026-12-23）

> 只改一键成书状态提案的解析口径/提示词/留痕与测试文档；不改数据库结构、授权字段与费用口径，不提交/不推送。

- **现象与证据**：作品 57 的 `run-775472b91af8`（`channel=direct`、`deepseek-flash`）第 715 章（第 4 章）在
  `STATE_PROPOSALS` 被 `STATE_PROPOSAL_INVALID 状态提案第 4 条的 kind 非法：foreach` 阻塞；抽取调用成功
  （finish_reason=stop，7 条 events / 350 字 memory），只有第 4 条的 `kind` 是模型噪声 `foreach`。
  宿主 `ocbAutopilotProposeEvents` 原本就对未知 kind 兜底为 `event`，引擎层却把未知 kind 当成协议漂移整本停下。
- **修复**：`parseProposalOutput` 把不在 `event/foreshadow/relationship/state` 内的 kind 归一为 `event`
  （`summary`/`note`/`foreshadow_status` 等字段仍按原严格规则校验、不裁剪），经 `kind_fixes: [{index, kind}]`
  返回；引擎写 `STATE_PROPOSALS` step detail `normalized_kinds`、决策 `STATE_PROPOSAL_KIND_NORMALIZED`
  （纳入 `auto_fix_log`）与一条 warning 事件——非静默。`buildProposalPrompt` 与
  `buildDshProposalCorrectionPrompt` 写明 kind 枚举且拿不准写 `event`。仍以 `STATE_PROPOSAL_INVALID` 阻塞的：
  非法 JSON / 类型错 / 空对象 / 空 summary / 非法 `foreshadow_status` / 缺 events 或 memory。
- **测试与文档**：`scripts/test-one-click-book-ai.mjs` 新增 G6b（未知 kind 归一、step/决策/警告留痕、提示词枚举），
  D2 未知 kind 样例改为归一断言，G6 改用空 summary 继续覆盖「INVALID 不自动纠正、直接 BLOCKED」；
  `docs/one-click-book/ai-mode.md`、`anti-drift.md`、`anti-drift-implementation.md` 同步。

---

### 🧭 《时光秘境》一键成书优化：事实账本 + 语义复核前移 + 导出门禁统一 + 整书审读 v2 / 局部修订闭环（未发布 / Unreleased · 2026-12-22）

> 按《时光秘境-一键成书优化方案-20261222.md》与 5 份取证报告实施 P0–P2（C1/C2/C3 按作者拍板口径：导出门禁仅 legacy≥3 阻断 + 逐章汇总 + 显式可审计 override；book-audit 保持默认关闭 + author_decide 阻断 + 60k 提示；AI_REVIEW 前移 + major 阻断修复并显式更新 B11 契约）。不改版本号（仍 v1.3.3）、不提交/不推送；全部离线 mock/伪 provider，零真实 LLM 调用、零写入真实库。

- **P0-3 导出门禁口径统一与审计**（`ai/one-click-book/autopilot/gate-policy.mjs` 新建 + `service.mjs exportRun`）：红线判定与提交门一致——仅 legacy（`sourced !== true`）命中 ≥3 阻断，sourced 仅提示；扫描单位改为逐章 `scanRedlines({ run, chapterId, text })` 后汇总（不再整书拼接，避免 `format:em-dash-overuse` 把逐章 1–2 次放大成整书 16 处）；`EXPORT_REDLINE_BLOCKED` detail 分项（total/legacy_total/sourced_total/threshold/hits/hits_total/hits_truncated）；409/非法 override 经 `rejectExport` 写 `export_blocked` 事件 + 同错误码决策（只含 code/计数/安全 id，不含密钥/正文/样本）；`manifest.gates` 增记红线分项与限量 hits 摘要（`redline_scan_mode:'per_chapter'`）；**显式可审计 override**：仅 `redline_override:{confirmed:true, reason:2–500 字}` 且仅当 legacy≥3 本会阻断时放行红线门禁（其余 hash/密钥/连续性/审读门禁一律不跳），写 `EXPORT_REDLINE_OVERRIDDEN` 决策 + `manifest.gates.redline_override` + `export_started` 事件 + 200 响应；非法形状 400 `EXPORT_OVERRIDE_INVALID`；未授权字段 `force/override/skip_redline` 不读取；`export/index.mjs buildTxtBook` 去掉书名后多余空行；导出 HTTP 断言（MD `## heading`、TXT 无「第 N 章 第 N 章」、DOCX/EPUB 题名恰一次）。
- **P0-2 生成/质检语义闭环**（`engine.mjs` + `runtime-fix.mjs` + 新建 `ai/editing/ocb-text-lint.mjs` + `scan.mjs`）：`buildProsePrompt` 四条硬约束 + blueprint 反重演新条款（`NO_GOAL_PROMPT_SHA` 有意更新并写明理由：blueprint `624d5006…`→`f954247f…`、prose `2c62713f…`→`1fe52cfd…`）；`validateBlueprintScope` 新增 `BLUEPRINT_CONTRADICTION` / `REPLAYS_PREV_ACTION`，无 goal 不再整段 skipped；机械码 `META_NARRATION` / `SELF_CONTRADICTION`（排除对白与书名语境，共享 lint）；**AI_REVIEW 前移到 COMMIT 之前**，逐字校验通过的 major → `SEMANTIC_REVIEW_MAJOR`（correctness，`FIXABLE_BLOCKING_CODES`）进阻断修复循环（复检同哈希复用不重复调用；旧 run 已提交章跳过、断点复用）；`buildReviewPrompt` 扩 5 类检查 + `prevTail`/`chapterIndex`；`reviewPolicyChecklist()` 统一取 policy `WRITING_RULES` 诊断项 + ai-flavor `SEMANTIC_CHECKS`；观察级 `EDITING_SCAN_ADVISORY` / `NARRATIVE_SCAN_ADVISORY`（不触发付费修复，`scan.mjs` 物件握持来源扩展 `攥/握/拿/揣`）；修复提示词补传 `contextText`（`REPAIR_CONTEXT_MAX_CHARS=6000`）与 `factBlock`。P2-1 判据单源化：`OCB_REVIEW_CAPABILITY_MAP`（33 项能力→码/级别/阻断/可自动修/观察级）+ `ocbIssueDisposition` + `#runGates` 未登记 minor 码 fail-closed（`UNREGISTERED_QUALITY_CODE`）；`rules.mjs` scene-logic 1.5.1 补物件清点/持有状态（同步显式更新 `tests/narrative-repair/03-stage-rules.test.mjs` E02-b 的版本断言 1.5.0→1.5.1 并写明理由：规则文本有意变更、能力 ID 与旧设置兼容不变）；`policy.mjs` 增 `OCB_REVIEW_POLICY_ANCHORS`（不改 WRITING_RULES/版本）。
- **P0-1 事实账本**（新建 `fact-ledger.mjs` / `fact-ledger-store.mjs` + `db.js` 新表 `ocb_fact_ledger` + host-contract 1.25.0 + `commit.mjs`/`server.js` 接线）：Entry 10 键形状（item/rule/naming/space/promise；evidence 必须唯一命中正文）；`extractLedgerCandidates` 确定性抽取（数量+量词/位置枚举/名称字数/称法别名/规则→效果/位置转移/笔锋方向）、`normalizeLedgerEntries`（证据不唯一/缺失 → `pending_author` 不静默覆盖）、`diffLedger`/`mergeLedger`（可变状态跨章 supersede；不可变事实/同章互斥/相反新规则 → `pending_author`）、`formatFactBlock`（≤1200 字硬上限）作为独立参数硬注入 blueprint/prose/repair/proposal/DSH 修复提示词（位于 `contextText.slice(0,26000)` 之前、不被 slice 截断；空串时旧提示词逐字节不变）、`checkFactsAgainstLedger` → `FACT_LEDGER_CONFLICT` 进阻断修复（带 factBlock+冲突引文，修后 `compareNumbers` 复核；修不掉 `QUALITY_GATE_FAILED`）；提交命令可选 `fact_ledger:{entries, summary}`（缺省旧 digest/回执逐字节不变），`commit.mjs` 同事务 `applyFactLedger → replaceLedgerEntries`（失败整章回滚，回执 `detail.fact_ledger` 摘要；`FACT_LEDGER_PENDING_AUTHOR` 决策不阻断）；不自动确认 temporal binding、不写 story_prop_states/story_facts。
- **P0-4 / P1-2 整书审读 v2 + 作者决策 + 局部修订闭环**（`book-audit.mjs`、新建 `book-audit-repair.mjs`、`wizard.mjs`、`service.mjs`、`public/one-click-book-view.js`）：提示词/契约 `ocb-book-audit-v2`（新增单章自相矛盾、称谓/规则未定义类别；finding 新字段 `action/scope/suggested_action/author_question/options/acceptance/must_keep/do_not_add/weak`；`(confirmed || action==='author_decide') && (blocker||major)` 阻断公式；evidence >6 取前 6 条有效、弱证据不得 confirmed、intra 需同章 2 条不同位置强引文；先校验后截断；`model_verdict`/`issue_without_findings` 诚实告警；`BOOK_AUDIT_MAX_TOKENS` 保持 4096）；`estimateRun` 60k 长书提示 + `CHAPTER_GOAL_MISSING` 非拦截告警；engine 落库/事件/决策透传告警；新增 `POST /runs/:id/book-audit/decision|repair|reaudit`：`bookAuditView` 透传新字段 + decision 字段 + v2 blocking + `unacknowledged_blockers` decision-aware（defer 不解除阻断）；局部修订 = 提案（`buildRepairTargets`：唯一锚定/≤5000 字/非整章/不覆盖 must_keep）→ 预览（`plan:true`，不写库）→ 作者确认（`plan:false`，需 fix/author_decision 决定；`runRevisionPipeline` v2 严格模式 + compareNumbers + must_keep/do_not_add + 注入红线/连续性/质量门禁；CAS + 同事务 + `chapter_save_versions` 备份 + `BOOK_AUDIT_REPAIR` 步骤 + `BOOK_AUDIT_REPAIR_APPLIED/REJECTED` 决策；失败不改库、绝不整章重写）；`exportRun` hash 链按最新授权回执（`BOOK_AUDIT_REPAIR` 优先，否则 COMMIT）、审读门禁 decision-aware、`manifest.gates.book_audit` 带 decisions/告警字段；`reaudit` 需 `confirmed:true` + 预算/次数门禁 + `BOOK_AUDIT_REAUDIT_AUTHORIZED` 决策，engine `reaudit(runId)` 只消费未用授权（旧 `BOOK_AUDIT` 归档 `BOOK_AUDIT_R<n>`，支持 EXPORT_READY/COMPLETED，写 `BOOK_AUDIT_REAUDIT_COMPLETED/FAILED`，同一授权不可二次消费/并发互斥）；`server.js` 注入 `afterChapterContentSave`（局部修订后时序/缓存/通知/版本裁剪）；前端完成页作者决策（keep/选方案/局部修订三步预览与确认）/重新审读（二次确认+费用提示）/导出 409 后显式 override 入口/运行页与完成页 story_state+fact_ledger 展示/「每章 AI 审稿」文案更新（提交前语义复核；major 硬伤会阻断修复）。
- **P1-1 上下文 / canon / 状态接线**（`server.js`、`ai/canon/changes.mjs`、`ai/story-state/temporal/*`、`commit.mjs`）：canon 自动入典 `world_entry` 空 keywords 自动生成（`suggestWorldEntryKeywords`，失败则 `is_pinned:1` 兜底）；`pickWorldEntries` 空 keywords 旧行读取时派生；world/terms/角色命中 corpus 补入本章蓝图 + plan 目标；`add character` 按规范化名/别名/核心名合并（同名不同人不误合并、可 revert）；`selectSceneCharacters` 归档过滤 + 跨 run 同名卡去重；overlay 未登记不清空角色 status（标 `character_card_unconfirmed` 待确认）；事件 30 条 = 最近 12 + 未闭合承诺/规则句/本章相关补齐；伏笔 20 条 = 最近 10 + 最早 10 开篇承诺（全量未闭合池）；`story_events.created_at` ISO 归一 + `julianday` 排序；`CONTEXT` 审计字段修正（`sources` 读 `sourceId`、`layer_sources` 逐层审计、`manifest` 真实字段 + 旧别名）；无 goal 章 outline 收窄 ±1；`storyStateDiagnosis` + `STORY_STATE_UNAVAILABLE` 决策/warning 事件 + `ocb_commits.detail_json.story_state`（不自动确认 binding）；`analysisContext` 失败带 code/detail/diagnosis/advisory。
- **代码审查整改（`reports/code-review-2026-12-22.md` CR-01～CR-08，2026-12-22）**：CR-01 reaudit 改为写授权后异步启动 `engine.reaudit` 并立即返回（`async:true`），前端改为轮询新事件 `book_audit_reaudit_finished`（基线 seq + 1s/约 30 分钟），超时/断网提示不得声称未授权/未计费；并发 reaudit 在写授权前被 `BOOK_AUDIT_REAUDIT_IN_PROGRESS` 拒绝。CR-02 `mergeLedger` 对 pending_author 按实体键+canonicalValue 去重（重试 digest 稳定），`ux_ocb_fact_ledger_entry` 唯一键扩为 `(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status)`（同一同句 effective 与新值 pending 并存，绝不静默覆盖；entries 写入前去重、`inserted`=实际行数）。CR-03 局部修订改为在原始 HTML 上用 `htmlToPlain` 同口径字符→源码区间映射只替换授权片段（未授权 HTML 字节不变、换行写 `<br>`、baseRaw 与 baseText/expectedStoredSha256 不一致 fail-closed）。CR-04 `bookAuditView` 给每条 finding 加 `repair_applied`（BOOK_AUDIT_REPAIR DONE 回执按 finding/audit/content 绑定），fix 决定未应用修订不再解除计数与导出门禁（前端同口径并显示待应用）。CR-05 新增事实账本作者出口：`GET /runs/:id/fact-ledger`、`POST /runs/:id/fact-ledger/decide`（confirm→effective 且旧 effective 标 superseded；reject→superseded；幂等/状态冲突/审计决策+事件、不自动确认时态 binding）与完成页/运行页待确认明细+按钮；`runDetail` 增 `fact_ledger_live/fact_ledger_pending`。CR-06 CONTEXT 步骤 detail 落库 `layer_sources`/`story_state_status`/`warnings`（限量）。CR-07 「读者/作者」改为 observationOnly 提示词软约束，不再确定性命中 `META_NARRATION` 或触发建议级付费修复。CR-08 抽出 `bookAuditCallPreflight` 供 service 与 engine 共用投影预算/次数/定价门禁；service 在写授权前校验，失败返回原错误码且不写授权/失败消费标记。
- **第二轮代码审查整改（`reports/code-review-2026-12-23-round2.md` N-01～N-07，2026-12-23）**：N-01 局部修订跨标签/块边界新增 `isBalancedStoredHtml` 写前校验，失衡返回 `BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH`（`tag_imbalance`）且不写库，整段删除等安全折叠仍可用（CR-03 至此彻底关闭）；N-02 重审在途 `bookAuditView.status='reaudit_in_progress'`（不降级 failed/skipped），导出在逐章 hash 前 409 `EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS`；N-03 engine 为 reaudit 建独立 `reauditTasks/reauditControllers`，`stop(runId)` 通过 `AbortSignal` 中止在途模型调用，取消后新步骤 `FAILED(ABORTED)`、授权 `BOOK_AUDIT_REAUDIT_FAILED`/`code:CANCELLED`、run 保持 `CANCELLED`，不写 DONE/COMPLETED；N-04 事实账本 decide 仅允许 `EXPORT_READY|COMPLETED`（其余 409 `FACT_LEDGER_RUN_NOT_READY`），运行页只展示 pending 并禁用按钮+前端守卫；N-05 `fact_ledger_live` 增加 unresolved conflicts，`fact_ledger_summary` 与导出 `manifest.gates.fact_ledger` 优先使用实时表计数并标注 `summary_source/conflicts_basis`（CR-05 至此彻底关闭）；N-06 `#collectBookAuditChapters` 对已删除章节与服务层 `bookAuditChaptersOf` 同口径跳过，删章后重审哈希一致；N-07 同步本文档测试计数、reaudit 授权字段说明与 CHANGELOG。新增/更新回归：`test-one-click-book-book-audit-repair` 15/15（260 断言）、`test-one-click-book-ai` 170/170（R6）、`test-one-click-book-ai-http` 57/57（T3-10 运行中 409+摘要同步、T3-11 重审导出/取消、T3-12 删章重审）、`frontend-test` 897 PASS/0 FAIL（T4-UI-69/70/71）。
- **文档/契约/门禁**：`docs/host-contract.v1.json` + `docs/host-contract.md` + `server.js` 常量升 **host-contract 1.25.0**（只增 `ocb_fact_ledger` 表，86 张；`tables_added_in_v1_25` + contract_history）；`docs/one-click-book/ai-mode.md`（§五 链路图 + 5 个新小节、§九 新端点/视图、§十 导出口径/override/留痕/hash 链、§十二 已知限制）；`docs/context-contract.md` 新增 §十（events/foreshadows 选条、corpus、无 goal 收窄、factBlock 是 OCB 提示词级固定块不占装配预算）；`docs/CHANGELOG.md:27` 尾部空白表述漂移修正；`scripts/ci-offline-checks.mjs` 登记新测试；`.p1-baseline/verify-phase-map.mjs` 认领新文件/新脚本并重生成 `docs/phase-map.md`；`.gitignore` + `.p1-baseline/check-utf8.mjs` 豁免 `.tmp-ocb-test`（旧离线套件生成的临时作品目录，含故意非 UTF-8 夹具；不是文本资产）。
- **测试与验证（零计费，只信退出码）**：`test-one-click-book-ai.mjs` **169/169**（+B11新契约/B11b-e/M1-M7/N1-N6/O1-O3/R1-R5）、`test-one-click-book-ai-http.mjs` **55/55**（+E21/T3-8/T3-9/T3-10）、`test-one-click-book-runtime-fix.mjs` **27/27**、`test-one-click-book-export-headings.mjs` **35/0**（+G1-G11）、`test-one-click-book-book-audit.mjs` **29/610**、`test-one-click-book-fact-ledger.mjs` **16/341**（新）、`test-one-click-book-wiring.mjs` **54/0**（新）、`test-one-click-book-book-audit-repair.mjs` **14/237**（新）、`frontend-test.mjs` **ALL PASS**（+T4-UI-33..68）、`test-canon-core.mjs` **193/0**、`tests/temporal/01-pure.test.mjs` **9/0**、`test-host-contract.mjs` **32/0**、`test-migration-idempotent.mjs` **25/0**、`test-editing-rules.mjs` **79/79**、`test-ai-flavor.mjs` **38/38**、`test-ai-flavor-redlines.mjs` **40/40**、`check-utf8`（2054 文件 0 非法）、`verify-phase-map` 通过；`ci-offline-checks` 全量 **94/94 exit 0**（约 294s；真实库三件套哨兵“未被触碰”）；默认环境 `test-one-click-book.mjs`（单独运行）**34/0 exit 0**（约 505s）；`test-narrative-repair.mjs` **20/20**（含 E02-b 显式契约更新）；独立验收报告见 `.dsh\tmp\ocb-opt-plan\verify-final.md` 与 Lead 补记 `verify-final-addendum.md`。
- **未验证 / 限制**：全部为离线 mock / 伪 provider 测试（零真实 LLM/DSH 调用）；真实模型审读/语义复核召回率与服从率未验证；未对真实 `data/novel.db` 的《时光秘境》执行导出或修订（桌面旧成品保留为历史证据；按新口径该 run 逐章 legacy 1 < 3 可走正规导出）；跨 run 账本默认隔离；`铁楔女人`/`娄七娘` 不自动合并（保留作者裁决）；状态提案输出 ledger 的 schema 未冻结（`rawEntries=[]`）；既有观察：`enter_export_ready:false` 分支 `FINAL_REVIEW→COMPLETED` 迁移非法（非本轮引入、未改）。

---

### 🔧 源码侧优化：章题边界 / 正文逐字 / 引文上限 / 视图性能 / 步进失败 / PDF 降级（未发布 / Unreleased · 2026-12-21）

> 承接同日「章题完整性 + 整书一致性审读与作者决定门禁」；只做源码侧优化与文档/测试同步，不提交、不推送、不改版本号（仍 `v1.3.3`）。

- **章回标记边界（`ai/one-click-book/export/chapter-headings.mjs`）**：`第 + 数字 + 章` 原样；非「章」量词（回/节/卷/部/篇/集/幕/话）加复合词排除表——`第三节课`、`第一回合`、`第一幕落下` 等普通题名不再被误判为已有章回标记（会补 `第 N 章 题名`）；`第1回大战`、`第12回 大战` 等真实回目仍原样。
- **正文逐字保留**：`prepareChapter` 不再裁剪 `body` 末尾空白/换行（去掉开头重复章题行及其后的空行后，其余正文逐字返回）；DOCX/EPUB/PDF 的既有逐行 trim 不变。
- **审读引文长度上限**：`book-audit.mjs` 新增 `BOOK_AUDIT_MAX_QUOTE_CHARS = 1000`；`quote` trim 后须在对应章节逐字命中且长度 ≤1000，超长按不合格证据剔除并计入 `dropped_evidence_count`（不截断）；提示词同步写明。
- **`book_audit` 视图性能（`service.mjs`）**：只有 `BOOK_AUDIT` 步骤 `DONE` 时才重读当前已提交章节并重算 `content_hash`（判定 `done`/`stale` 与映射证据）；运行中「已开启但尚无步骤」/`SKIPPED`/`FAILED` 零重算（此前每次 GET 都 O(章) 读库 + 哈希）；`COMMIT DONE` 章节匹配由 O(章×步骤) 改为 Set 查找。无步骤时视图 `content_hash` 为 `''`。
- **`beginStep` 落库失败不调用模型（`engine.mjs`）**：审读前 `beginStep` 失败直接收口（决策 `BOOK_AUDIT_FAILED`，理由带 `BOOK_AUDIT_STEP_WRITE_FAILED`；0 次模型调用、运行继续），堵住「无步骤已调用 → 崩溃恢复再调一次」的重复计费理论缺口。
- **PDF 不可用降级（源码侧修复受限 shell 里 Edge 超时拖垮导出）**：`export/pdf.mjs` 新增 `isPdfUnavailableError`（`UNSUPPORTED_EXPORT / PDF_RENDER_TIMEOUT / PDF_RENDER_FAILED / PDF_INVALID`）；`export/index.mjs` 与 `server.js ocbAutopilotExportBook` 把这些错误记进 `unsupported`（带原因码 + 说明），不拖垮 md/txt/docx/epub，也不生成空 PDF；超时后用 `taskkill /PID /T /F` 清理 Edge 进程树。`node scripts/test-one-click-book.mjs` 无环境变量现在也通过（34/0；受限 shell 每次 PDF 尝试等 45s 超时后降级，整轮约 506s；`NOVELSTUDIO_DISABLE_PDF=1` 仍可加速）。
- **测试与文档**：`test-one-click-book-export-headings.mjs` 22→**23/0**（新增误判反例与末尾空白保留断言）；`test-one-click-book-book-audit.mjs` 24→**25/0（428 断言）**（新增 quote 1000/1001 边界）；`test-one-click-book-ai.mjs` 142→**144/0**（新增 L2b `beginStep` 失败、E2b PDF 四类降级、L13(d) 无步骤不重算断言）；`docs/one-click-book/ai-mode.md` 同步边界/限制与验证数字。其余回归：ai-http 51/0、frontend 857 PASS/0 FAIL、`ci-offline-checks` 91/91、`verify-phase-map`、`check-utf8` 均 exit 0。
- **未验证/限制**：真实 Edge 成功渲染路径仍未在本机受限 shell 验证（只验证降级与假浏览器路径）；审读为模型辅助发现、不保证召回、单次 60000 字符上限等既有边界不变。

---

### 🧭 章题完整性 + 整书一致性审读与作者决定门禁（未发布 / Unreleased · 2026-12-21）

> 本轮完成两项源码修补：F016 章题完整性（五种导出格式共用唯一章题规则）与整书一致性审读（可选、默认关闭、阻断项须作者逐条确认后才能导出）；不修改真实作品/数据库，不改版本号（仍 `v1.3.3`）、不提交/不推送。

- **F016 章题完整性**：新增 `ai/one-click-book/export/chapter-headings.mjs`——`chapterDisplayTitle({index,title})` 空题名回退 `第 N 章`、已有章回标记（`第 1 章`/`第一章`/`序章`/`楔子` 等）原样不重编号、否则 `第 N 章 题名`；`prepareChapter(chapter,index)` 仅移除正文开头第一行非空行（允许 BOM/空白/Markdown `#`）且去标记后等于 `title` 或 `heading` 的重复章题（只去一行；中间/后面的题名、开头无关标题与其余正文保留；`body` 其余部分逐字保留，含末尾空白与换行——见本文件顶部 2026-12-21 源码侧优化记录，实现与测试一致）。MD（`core.buildMarkdown`：正文 `## heading`、目录同题）、TXT（新增 `export/index.mjs buildTxtBook`：章题独占一行、不叠加）、DOCX（每章一个加粗标题段）、EPUB（`<h1>` 与 `toc.ncx` 同题）、PDF（`buildPrintHtml` 单个 `<h2>`）共用；`server.js ocbAutopilotExportBook` 的 TXT 改走 `buildTxtBook`，与 `exportAllFormats` 同路径；旧「每行删 `#` / 无条件拼章号」移除，空文件与魔数检查保留。新增 `scripts/test-one-click-book-export-headings.mjs`（22/0）。
- **整书一致性审读纯模块**：新增 `ai/one-click-book/autopilot/book-audit.mjs`（纯函数，仅依赖 `node:crypto`，无 I/O、不修改入参、不输出补丁/改文指令）。上限 60000 字符（各章 `text.length` 之和），超限返回 `{ok:false, code:'TOO_LARGE', prompt:''}` 不截断不调用；空章节 `NO_CHAPTERS`；提示词含全部章节原文/题名/`chapter_id`，只报跨章可举证冲突（物件数量/归属/状态、空间位置/移动、名称/字数、规则/因果、重复场景/旧稿叠压），不补设定/不选正典。输出 JSON `verdict/summary/findings≤12`；每条 `severity blocker|major|minor`、`confidence confirmed|hypothesis`、`topic/summary/why`、2–6 条 `{chapter_id, quote}`；`quote` 只裁剪两端空白后须在对应章节原文逐字命中；伪造/跨范围/单章/证据不足（或原始证据数不在 2–6）整条或证据剔除并计数（`dropped_count` / `dropped_evidence_count`）；`>12` 截断标 `truncated`/`truncated_count`；稳定 ID `BA-1…`；`content_hash` = 有序 `chapter_id:sha256(text)` 换行拼接后 sha256（标题不参与，改正文/换序/改 id/增删章失效）；`audit_hash` 基于标准化 `{verdict,summary,findings}` 稳定序列化；`isBlockingFinding = confirmed && (blocker|major)`；非法输出抛 `BookAuditError`（`BOOK_AUDIT_RESPONSE_INVALID`，reason `EMPTY_OUTPUT/MALFORMED_JSON/INVALID_SHAPE/INVALID_FINDINGS`）不冒充通过。新增 `scripts/test-one-click-book-book-audit.mjs`（24 条 / 417 断言）。
- **运行 / 接口 / 作者决定门禁**：`wizard.mjs` 的 `normalizeAutomation`/`validateStep`/`buildConsent` 只在开启时写 `book_audit_enabled: true` 并进 consent flags（显式 false 可清掉已存 true；旧 automation/consent 形状与 hash 逐字节不变）；`estimateRun` 开启时固定加 1 次调用（形态 input 67000 / output 4096，calls p50/p90/max 各 +1，tokens/cost 同步；0 章开启也按 +1 估，实际 `NO_CHAPTERS` SKIPPED 不调用；未定价仍 unknown；关闭时估算逐字节不变）。`engine.mjs` 在全部章节提交后、`FINAL_REVIEW` 前仅对本次已提交章节（plan 顺序、COMMIT DONE、`plainText(rawContent)`）执行一次：超限/空章 → 步骤 `SKIPPED`（`TOO_LARGE`/`NO_CHAPTERS`）+ 决策 `BOOK_AUDIT_SKIPPED`；成功 → `DONE` + `BOOK_AUDIT_RECORDED`；模型/解析/预算/次数上限等普通失败 → `FAILED` + 短 `error_code` + `BOOK_AUDIT_FAILED`，不重试、不阻断后续、不改章节/回执/运行状态；中止按 `ABORTED/PAUSED/CANCELLED` 落步骤并交回循环（已付费结果不丢）；已有 `BOOK_AUDIT` 步骤（任何状态）绝不再调用，`RUNNING/INTERRUPTED` 步骤落 `FAILED`（`error_code=INTERRUPTED`）且不重复计费；结果存 `ocb_steps(chapter_id=0, step='BOOK_AUDIT')`，不新增表。`service.mjs` 的 `GET /runs/:id` 新增 `book_audit` 视图（五态 `not_requested|done|failed|skipped|stale` 与冻结 DTO 字段；`requested` 或有步骤时每次 GET 现算 `content_hash`；`findings` 仅 done/stale 返回）；新增 `POST /runs/:id/book-audit/ack`（仅 `EXPORT_READY|COMPLETED`；note 去空白 2–500 字；非 done/finding 不存在 409/404 `BOOK_AUDIT_FINDING_NOT_FOUND`；stale 409 `BOOK_AUDIT_STALE`；写 `BOOK_AUDIT_ACKNOWLEDGED`，`reason=note`，`evidence_refs` 带 `finding:/audit:/content:`，重复确认追加新行、视图取最新、历史不删，不改正文/正典）。导出在既有检查（逐章 hash → 密钥 → 红线 → 连续性）之后新增审读门禁：`stale` → 409 `EXPORT_BOOK_AUDIT_STALE`（典型触发条件是已提交章节集合变化等；改正文先被既有 `EXPORT_HASH_MISMATCH` 拦）；`done` 且有未确认阻断项 → 409 `EXPORT_AUTHOR_DECISION_REQUIRED`（detail 只含 `counts` 与未确认阻断的 `{id,severity,summary,why,evidence}`，不含整章正文/密钥）；`failed/skipped/not_requested` 不阻断但如实透传；通过后 `manifest.gates.book_audit = {status, audit_hash, content_hash, counts, acknowledged:[{finding_id,note}]}`（未开启/旧 run 也写 `not_requested`）。
- **完成页与向导**：`public/one-click-book-view.js` 新增「整书一致性审读」卡片（五态未启用/完成/失败/跳过/过期；失败/跳过/未启用/过期绝不显示为通过；`done` 且 0 阻断只说「未发现需阻断的跨章冲突」+ 不保证召回；阻断项显示两侧章节引文/原因/理由输入（2–500 字）/「作者已知并保留」按钮，提交 ack 后刷新；提示级集中折叠显示不挡导出；剔除/截断如实提示；动态值全部 `esc()`；导出区提示未确认阻断项/过期且不禁用按钮；导出 409 两种 code 可读展示并指向审读区）；新增统一入口 `enterCompletePage()`，SSE 收到状态 `EXPORT_READY`/`COMPLETED`（如 `export_ready` 帧）、轮询完成、「进入完成页」都先刷新 `GET /runs/:id` 再拉 preview（运行实时完成时完成页不再停留在旧审读状态；详情刷新失败保留旧详情继续进入）；`refresh-preview` 同时刷新详情；向导新增复选框「整书一致性审读（完成后多一次调用，只报告不自动改文）」（默认关，始终显式提交布尔 `book_audit_enabled`，取消勾选可清旧 true），确认页开启时提示估算已含额外 1 次调用。
- **文档同步**：`docs/one-click-book/ai-mode.md` 同步唯一章题规则（F016）、整书审读纯模块/引擎/视图/ack/导出门禁/完成页五态与实时完成刷新、估算口径、HTTP API 错误码、验证命令与已知限制（字段名/错误码/函数名按最终实现核对）。
- **测试与验证（零计费，只信退出码）**：新增 `test-one-click-book-export-headings.mjs` **22/0**、`test-one-click-book-book-audit.mjs` **24/0（417 断言）**，并登记到 `scripts/ci-offline-checks.mjs`（**91/91**，基线 89 + 2）；`test-one-click-book-ai.mjs` **142/0**（新增 L1–L13）、`test-one-click-book-ai-http.mjs` **51/0**（新增 T3-1…T3-7）、`frontend-test.mjs` **857 PASS / 0 FAIL**（新增 T4-UI-01…32）、`NOVELSTUDIO_DISABLE_PDF=1 node scripts/test-one-click-book.mjs` **34/0**；`check-utf8` exit 0（2020 文件 0 非法）。无环境变量 `test-one-click-book.mjs` 为 23/11（本机 Edge 无头 PDF 打印 45s 超时的既有环境问题，改动前基线同为 23/11）。
- **未验证 / 限制**：审读为模型辅助发现，不保证召回全部跨章冲突；单次 60000 字符上限，超限不调用不截断；失败/跳过/未启用不阻断但显式标记；不替作者选正典、不改正文；视图把 `RUNNING/INTERRUPTED` 映射为 `failed`；章回标记前缀启发式（`第X章/回/节/卷…` 开头即原样，「第三节课」「第一回合」也原样）；`prepareChapter` 裁 `body` 末尾空白；审读证据 `quote` 无单独长度上限；`book_audit` 视图每次 GET 重算 `content_hash`；`beginStep` 落库失败仅记日志的极端边界。真实模型审读召回率未验证（只测提示词/证据核验/分级/门禁/界面）。
- **合并提醒**：新增 4 个文件（`ai/one-click-book/export/chapter-headings.mjs`、`ai/one-click-book/autopilot/book-audit.mjs`、`scripts/test-one-click-book-export-headings.mjs`、`scripts/test-one-click-book-book-audit.mjs`）仍是未跟踪新文件，提交/合并时须显式 `git add`；发布元数据（`package.json` / README 徽章）仍为 `v1.3.3`，待发布轮统一更新。

---

### 🛠 第七轮代码审查修复（未发布 / Unreleased · 2026-12-20）

> 只修第七轮审查指出的 R6-02 修复引入的两处世界模式推断回归；只改 `ai/genre/clues.mjs`、`ai/narrative/rhythm.mjs`、`scripts/test-canon-core.mjs` 与本记录，不改版本号、不提交/不推送。

- **R7-02 高幻想优先级**：`worldModeFromClues` 不再于 `genreField` 命中低幻想时提前返回——改为合并 genre 字段线索（不做指称掩码）与作品文本线索，任一来源为 `high_fantasy` 则取高幻想；`genre=系统文/重生文/穿越文/武侠小说` 搭配含修真/魔法/赛博/星际描述时判 `high_fantasy`，不再把赛博/机甲误列为越界词；纯 `genre=系统文` 仍为 `low_fantasy`。
- **R7-04 复合/带装饰题材标签一致**：`rhythm.inferWorldMode` 与契约同一路径，把 `genre` 参数作为 `genreField` 传入 `worldModeFromClues`；`都市系统文`、`都市重生文`、`穿越文言情`、`都市灵异小说`、`都市武侠小说`、`系统文+都市`、`【系统文】`、`系统文。` 在契约与节奏均判 `low_fantasy`。`scripts/test-canon-core.mjs` 新增复合标签与高幻想描述断言（184/0）。

---

### 🛠 第六轮代码审查修复（未发布 / Unreleased · 2026-12-20）

> 承接第五轮工作区（HEAD 仍为 `v1.3.3`）；按第六轮报告修复 R6-01 / R6-02 / R5-02 残留 / R6-03，只改代码与测试/文档，不改版本号、不提交/不推送。

- **R6-01 正则安全**：`ai/editing/regex-safety.mjs` 的边界描述（`mergeDescriptors` / `groupAtom.last`）保留精确字符类码元区间，`atomOverlap` 改用与分支互斥同一套精确片元（literal / 字符类区间），不再退化为样本字符；`(?:[a-z]|0)+m+(?:[a-z]|0)+Z` 等组间边界重叠形态被拒绝（保存入口 400），`(?:[a-z]|0)+Z`、`(?:[a-z]|0)+[!?]+Z` 等不重叠正例与目录 regex 仍放行。`scripts/test-redline-scan.mjs` 新增 A14f/A14g 与 B22b2 用例（76/0）。
- **R6-02 题材自述**：`ai/genre/clues.mjs` 的 `worldModeFromClues` 增加 `genreField`（作品自述题材不做作品指称掩码）；整段文本是题材标签或「这是一部系统文 / 类型：系统文」等自述框架也不再被 `GENRE_FICTION_REF` 掩码抹掉；`EXTRA_SUPERNATURAL_HINTS` 补 `穿越文`。`genre=系统文/重生文/穿越文/转生文/御兽文/武侠小说/灵异小说` 与简介 `这是一部系统文` 判 `low_fantasy`，契约块与节奏块一致；`她喜欢看系统文`、`她爱看修仙小说` 仍 0 命中不翻转（这些标签的 genre key 仍为 general/history，低幻想由世界模式定位）。`ai/genre/contract.mjs` 把 genre 字段单独传给世界模式推断。
- **R5-02 残留（共现判定）**：`混世小?/小/老 + 魔王/恶魔/妖怪…` 仅在无后续超自然动作时按昵称/成语放行（`混世魔王突然降临` / `小魔王突然出现` 仍命中）；`金手指` 改为强信号共现（自带/绑定/拥有/获得… + 金手指、主角金手指、金手指是系统/面板、金手指出现/觉醒…），`她买了一串金手指葡萄` 与标题《金手指葡萄种植笔记》不再误杀；英文 System 移除被动 `chosen/selected by the System` 与主语 `The System selected/chose`（`He was selected by the System for an interview.` 0 命中），`bound to the System` / `The System told` 仍命中。`scripts/test-canon-core.mjs` 新增 R6-02 与 R5-02 残留断言（181/0）。
- **R6-03 测试健壮性**：`scripts/test-canon-boundary.mjs` D10b 后在读取 `draftCh2.chapter_id` 前判空 `draftCh2`/`appliedCh1`，缺失时抛出含 `run.status/failure_code/progress`、`sets3a` 摘要与 `cs3a.status/text` 的诊断错误，不再以 `TypeError` 掩盖真实失败。
- **合并提醒（未变）**：`ai/genre/clues.mjs` 仍是未跟踪新文件，提交/合并时须显式 `git add ai/genre/clues.mjs`；发布元数据仍为 v1.3.3，待发布轮统一更新。

---

### 🛠 第五轮代码审查修复（未发布 / Unreleased · 2026-12-20）

> 承接 `v1.3.3`（HEAD `cf61bc4`）之后工作区的第五轮审查 `R5-01`–`R5-05`；只修代码与测试/文档，不改版本号、不提交/不推送。

- **R5-01 正则安全**：`ai/editing/regex-safety.mjs` 不再以“分支固定同长”作为稳定枚举依据；字符类按 UTF-16 码元区间精确判交，只有首字符两两可证明不相交才按稳定枚举（`(a|a)+`、`(?:ab|ab)+`、`(?:ab|a.)+`、`(?:[ab]|a)+`、`(?:[a-z]|[m])+`、`(?:a|a){2,}b` 等一律拒绝；`(?:……|——)+`、`(a|b)+`、`(?:ab|cd)+` 与目录 regex 仍放行）；嵌套组歧义不再受 `{1}` 包裹影响向父级传播；ES2025 内联修饰组 `(?ims-ims:...)` 被正确解析并携带 `ignoreCase` 作用域（`(?i:a|a)+`、`(?i:a|A)+`、`(?i:[a-z]|[m])+` 等拒绝，`(?i:deepseek)` 等无歧义写法放行，未知 `(?...` 拒绝）。测试 `scripts/test-redline-scan.mjs` 新增 A14a–e 与 B22b2 用例（74/0）。
- **R5-02 题材线索**：`ai/genre/clues.mjs` 用共享语境框架排除现实普通义（故事/传说/表演/装扮/图案/食品商品名/景区照片/作品类型/作品讨论/书名号/魔鬼比喻/游戏作弊金手指等，含审查全部例句与“这牌子的恶魔铁板烧很辣”等品牌/菜品变体）；英文 `System` 只认人物主语的 LitRPG/系统文句式并排除技术复合词；普通句零命中且不翻转 `world_mode`，高置信正例（含作品/表演框架下仍进入现实的句子、X妖、系统文句式）仍命中并翻转推断。
- **R5-03 题材分类/手感统一**：`contract.mjs` 导出 `GENRE_KEY_PATTERNS` / `resolveGenreKey`，契约与 `rhythm.mjs` 共用同一分类与 `inferToneForGenre`；`近未来悬疑`、`古代异能`、`都市异能`、`魔法` 等自定义题材在契约块与节奏块得到一致 `genre_id`/`world_mode`/四键 `tone`（`test-canon-core` 177/0、`test-narrative-core` 21/0、`test-canon-boundary` 128/0）。
- **R5-04 审稿工作区生命周期**：`public/app.js` 给差异预览弹窗明确 `kind='diff-preview'`，`closeModal` 仅真正关闭差异预览才放弃候选并 discard 设定草稿；关闭质量档案/历史版本等无关弹窗不再误清 `pendingReviewDiff`；新增 `clearRevisionCanonRefs`/`abandonPendingReviewDiff`，放弃/合并/新一轮覆盖/本地记录覆盖或清理时同步清掉旧 canon 引用，刷新可恢复时保留草稿；合并冲突框/明确覆盖框被关闭时 Promise 收口。`frontend-test.mjs` 新增/加强 R4-08、R5-04 C1–C5/D 断言（823 PASS / 0 FAIL）。
- **R5-05 状态提案清理**：引擎在确定性 `appendCanonChanges` 拒绝、`proposeMemory` 失败、refs 数量不符时调用宿主 `rejectPendingProposals` 拒绝本轮已创建的 pending 提案；失败明细保留 refs 与 `proposal_cleanup`，重试重抽前按 failed 标记补清（补清仍失败则 `PROPOSAL_CLEANUP_FAILED` 阻断）；服务端 `ocbAutopilotRejectPendingProposals` 只拒绝仍 pending 的行（终态 `reject`、保留审计），`ocbAutopilotProposeEvents` 整批校验与写入同事务且事件 dedup 只复用 `status='pending'` 行（同摘要重抽新建 pending 行，不复用已 reject 行）。`test-one-click-book-ai` 126/0、`test-one-click-book-ai-http` 44/0。
- **验证（零计费离线 + 真实生成冒烟，只信退出码）**：`node scripts/ci-offline-checks.mjs` **89/89**（真实库三件套哨兵未触碰）；`frontend-test.mjs` 823 PASS / 0 FAIL；`verify-phase-map`、`check-utf8`（2016 文件 0 非法）通过；各分套件全绿（见上）。另在隔离临时数据目录做两轮 1 章 600 字真实 DeepSeek 生成冒烟（作者授权 ≤5 元，向导预算上限 1.5 元、调用上限 6）：两轮均 `EXPORT_READY`、8 个步骤全部 DONE；首轮 4 次调用 / 17,927 tokens / ¥0.0398（750 字，3 事件+1 记忆 pending），收敛后终验轮 3 次调用 / 14,433 tokens / ¥0.0166（440 字，4 事件+1 记忆 pending），合计计费 ¥0.0564；真实 `data/novel.db` 尺寸/mtime 未变化，临时目录已清理。
- **合并提醒**：`ai/genre/clues.mjs` 仍是未跟踪新文件，提交/合并时须显式 `git add ai/genre/clues.mjs`；发布版本元数据（package.json / README 徽章）仍为 v1.3.3，待发布轮统一更新。

---

### 🚀 v1.3.3（2026-12-20）

> 承接 `v1.3.2`。本版是一轮累计改动（2026-12-14 → 12-19 的工作树，详见下方各条 Unreleased 记录）：题材内自由发挥 + 设定/伏笔自动入典 + 网文手感 + 来源红线、细纲生成读取本作大纲与设定、写作台常驻停止按钮、状态提案顶层多余字段容错、一键成书自动修复闭环与导出卡死修复，以及插件 0.18.0（`novel_ai_flavor`）。

- 版本号 1.3.2 → 1.3.3；双语 README 徽章与发布状态指向 v1.3.3；`frontend-test.mjs` 的 QC-36 版本断言同步为 1.3.3（此前自 1.3.2 起与该断言不一致而红）。
- 数据库：`db.js` 末尾追加迁移（新增 `setting_change_sets / setting_change_items / setting_feedback` 等表与若干列），旧库启动时自动迁移。
- 验证（零计费，只信退出码）：`ci-offline-checks` 89/89、`verify-phase-map` 通过、`check-utf8` 通过（2014 文件、0 非法）。
- 回滚：`git revert` 本版本提交；数据库新增表/列只增不删，旧版代码可继续运行。

---
### 🧭 题材内自由发挥 + 设定/伏笔自动入典 + 网文手感 + 来源红线（未发布 / Unreleased · 2026-12-19）

> 按作者批准方案实施：**题材边界是唯一内容硬门禁**；题材内 AI 拥有修改/新增/删除设定、角色卡状态、角色增减、关系、知识边界、剧情线、伏笔埋下/回收、事件与记忆的全部创作权。
> 手动 AI 写作：AI 先改（草稿态）并据此成文，成文后给作者审阅面板；作者可编辑/拒绝并写意见，AI 记录反馈后按作者设定重新成书，采纳时正文与设定同事务入账。
> 一键成书：题材内全权自动生效，无逐章确认，设定/伏笔随章节原子提交，下一章可见。
> 阶段映射：`.p1-baseline/verify-phase-map.mjs` 新增 `CANON` 阶段（shared 回滚）。

- **数据库（`db.js` 末尾追加迁移，旧编号不动）**：`works` 增 `genre/world_mode/tone_json/genre_source`；`characters` 增 `archived`（删除走归档，历史保留、可恢复）；新增 `setting_change_sets / setting_change_items / setting_feedback`；`writing_redlines` 增 `catalog_key/catalog_version`。`ai/canon/schema.mjs` 集中新表 DDL。
- **题材契约（`ai/genre/contract.mjs`）**：预设 romance/urban/xuanhuan/mystery/history/comedy/general + 现实/低幻想/高幻想世界模式；自动推断与作者覆盖；`genreViolationOf` 确定性越界检测；一键成书质量门禁新增 `GENRE_BOUNDARY_VIOLATION`（可定向修复；修复后仍越界则阻断，不提交）。
- **统一设定变更集（`ai/canon/changes.mjs` / `store.mjs`）**：`character / character_relation / character_knowledge / world_entry / term / plotline / foreshadow / story_event / story_memory` 的 add/update/remove/resolve；每项记录 before/after、原因、依据；支持幂等 apply、revert、revise（edit/reject/note → feedback → 新 revision）；越界/非法变更整批拒绝不静默丢弃；change set 的 target 不含 genre/work，AI 无法修改题材边界本身。
- **HTTP**：新增 `GET/PUT /api/novel/genre_contract`；`/api/novel/canon/change-sets`（建集/查询/追加/revise/apply/discard/revert）与 `/api/novel/canon/feedback`；`/api/novel/adopt` 支持可选 `canon_change_set_id + canon_decisions`（同一事务应用，失败整次回滚；旧请求兼容）；`/api/ai_context`、`/api/novel/context` 顶层追加 `genre_contract / narrative_blocks / canon_feedback`（不改 assembled 与层预算）。
- **手动链路（`public/app.js`）**：蓝图确认后新增“AI 设定修改判断”→ 成文前草稿正典块 → 成文后设定提取追加；`showAIWritingResult` 新增设定修改审阅面板（逐项接受/拒绝/编辑/备注），新增“按我的设定重新成书”（最多 6 轮，旧稿按草稿保留）；审稿/修稿口径改为“题材边界/草稿正典冲突”，不再把题材内新增角色/地点/设定判成硬伤，并保护有功能的闲笔/玩梗/腹黑/支线触点/未闭合伏笔；新增“题材与手感”设置入口；红线管理与命中展示支持 `format` 与来源字段。`ai/writing/policy.mjs` 与前端兜底同步（版本 2026-12-19.1；新增 `allow_subplot_touches / allow_meme_teasing / allow_optional_foreshadow`）。
- **一键成书（`ai/one-click-book/autopilot/`）**：向导题材写入作品；蓝图/成文/提案支持 `canon_changes`（未传新参数时旧提示词逐字节不变）；`stageCanonChanges` → prose 注入草稿设定块 → `appendCanonChanges` → `commitChapterAtomically` 事务内应用（可选 `canon_change_set_id` 仅在非空时进摘要/回执，旧 digest 不变；缺适配器 fail-closed）；断点恢复不重复 stage/append；新增 deps 缺失时旧路径兼容；`evaluateChapterQuality` 中 sourced 红线只做建议级（legacy 红线命中 ≥3 仍阻断），sourced-only 不触发自动建议修复；运行页显示设定变更数量与“题材内全权、可回滚”说明。
- **网文手感/多线/自埋伏笔（`ai/narrative/`）**：`rhythm.mjs`（题材/世界模式/时代感知；允许有功能的闲笔、玩梗、搞笑、腹黑、细节拖拉，**不设字数/次数配额**；审稿/修稿不得删除有功能闲笔）；`threads.mjs`（按停滞度递 1–2 条可触达支线，可选 0–1 支线触点 + 0–1 日常闲笔，不泄露后续章目标）；`foreshadow.mjs`（自然埋 0–2 条、去重、证据与回收指南）；`index.mjs` 统一出口 `buildNarrativeBlocks`。
- **来源红线（`ai/editing/ai-flavor-*` / `redline-catalog.mjs` / `docs/ai-flavor-redline-sources.md`）**：全网检索取证（32 组中英文查询、36 条来源、检索日期与抓取状态留档），新增 **130 条** sourced 规则（word 34 / phrase 34 / regex 54 / format 8），每条 `source_refs` 可回查来源摘录，不凭模型记忆新增；来源不足/打不开如实标 `snippet_only`。红线目录 = legacy 28 + sourced 130（同 kind+pattern 去重后有效 151）；新库 seed 158 行、旧库升级只追加 sourced 新条目（保留作者自定义、作品级覆盖、关闭项，不重复/不复活）；扫描支持 `format` 与 `sourced` 标志；`renderStyleContract` 紧凑渲染 sourced（≤3900 字，不挤占红线层 4000 预算）；红线命中仍为提示/建议，不自动改正文。
- **独立验收与验证**：新增 `scripts/test-canon-boundary.mjs`（121 断言）、`test-canon-core.mjs`（106）、`test-narrative-core.mjs`（19）、`test-ai-flavor-redlines.mjs`（38）、`test-redline-scan.mjs`（56），并接入 `scripts/ci-offline-checks.mjs`（**89/89 通过**，零计费，真实库未触碰）。另实跑：`test-one-click-book-ai.mjs` 109/0、`test-one-click-book-ai-http.mjs` 42/0、`frontend-test.mjs` 777/0、`test-narrative-repair.mjs` 20/20 套件、`verify-phase-map.mjs` 通过、`check-utf8.mjs` 通过（2013 文件、0 非法）。G5 独立验收发现并修复一处生产缺陷：`rhythm.mjs` 的 `detectEra` 曾把题材契约块（含禁用句/禁词表）当故事文本做时代判断，导致历史被误判现代、现代言情被误判古代；已改为只认作品题材文本与世界模式。
- **未验证 / 限制**：未调用真实付费模型（离线全部用 fake provider/纯函数）；真实浏览器点击级 UI 未做（`frontend-test.mjs` 为 vm + DOM 桩，另做隔离 HTTP 冒烟）；一键成书“AI 是否真的在真实模型上按全权提示词改设定/伏笔”仍依赖真实运行观察；语义型 AI 味线索只列在来源台账，不伪装成确定性红线；64 条 sourced 规则只有单一来源（已在台账标注）。

---

### 📋 细纲「AI 生成细纲」改为读取本作大纲与设定（未发布 / Unreleased · 2026-12-18）

> 只改写作台前端（`public/app.js`）；不改服务端接口、不改模型调用与计费口径。作者报障：
> 细纲页签点「AI 生成细纲」时，生成结果不看本小说的大纲和设定。

- **根因（两处）**：
  1. `aiFillChapterDetail` 虽然 `await loadAIContext({ stage: 'draft' })` 取了上下文，但**结果被直接丢掉**；
     实际发给模型的只有：系统一句"大纲策划助手" + 章节标题、`chapter.summary`、现有细纲 JSON（截 1200 字）。
     角色卡、世界观、设定词条、红线/文风、剧情线、卷章结构、前文/长期记忆/事件/伏笔、故事基石统统没进 prompt。
  2. `loadAIContext` 只按写作台当前章（`state.currentChapterId`）装配，而细纲页选的是
     `state.detailChapterId`——两者可能不是同一章，即使带上上下文也会拿错章的资料。
  3. 另：`works.outline_json`（故事设计 → 大纲里的核心概念/主题/三幕节拍/冲突）**不在**服务端装配器
     `assembled` 的层里（装配器只含卷/剧情线/章节标题摘要、角色、世界观、词条等），只靠 assembled 仍会缺故事基石。
- **修复**：
  - `loadAIContext(options)` 支持 `options.chapterId`：按指定章节取 `/ai_context`（缓存键含 chapter_id）；
    目标章与写作台当前章不同时**只返回结果、不写回 `state.aiContext`**（不污染写作台当前章的缓存）。
  - 新增 `buildStoryBibleBlock()`：把 `outline_json` 的核心概念、主题、三幕结构（含节拍）、外部/内部/交织冲突
    渲染成文本；`aiContextBlock(ctx)` 支持传入指定上下文（默认仍读 `state.aiContext`）。
  - `aiFillChapterDetail(chapterId)` 现在按细纲页选中章取装配上下文，并把以下内容一起发给模型：
    本作大纲·故事基石、服务端装配的设定与上下文（角色/世界观/词条/红线/剧情线/卷章/前文/记忆/事件/伏笔/文风）、
    目标章（章号/标题/所属卷/章节大纲摘要）、上一章与下一章摘要（含细纲核心事件/钩子）、现有细纲；
    系统提示补充"不得写入设定与大纲里不存在的角色、地点或事实；不得提前实现后续章节才发生的情节"。
    模型返回后仍只把 8 个细纲字段填回表单，由作者确认后保存。
  - 同步给另一条「AI 细纲」（`buildAIOutlineMessages` / `runAIOutline`）的 prompt 补上故事基石段，口径一致。
- **测试**：`frontend-test.mjs` 新增 `AI-DETAIL-1/2/3`（按选定章取 `/ai_context` 且不覆盖当前章缓存；发给
  `/ai/outline` 的消息含核心概念/主题/三幕/冲突/装配设定/邻章摘要/所属卷；返回字段填入草稿并成功提示）——
  实跑 750 PASS / 1 FAIL（唯一失败仍是既有 QC-36 版本断言）。`check-utf8`、`verify-phase-map` 通过。

---

### 🛑 写作台：写作进行中常驻「停止本次写作」按钮 + 蓝图确认框关闭不再卡死（未发布 / Unreleased · 2026-12-18）

> 只改写作台前端（`public/app.js` / `index.html` / `styles.css`）；不改服务端接口、不改模型调用与计费口径。

- **现象与根因**：`performToolbarAIWrite` 入口互斥 `state.aiWritePipelineRunning` 以前只由该函数的 `finally` 释放。
  蓝图确认弹窗 `showBlueprintConfirm` 返回的 Promise 存在 `state.pendingBlueprint` 里，但 `closeModal()` 收口了
  `pendingAIInstruction / pendingAIQuestion / pendingAIFinal / pendingGenResult / pendingToolbarAIWrite`，
  **漏了 `pendingBlueprint`**。作者点 ✕ / 「取消」关掉蓝图确认框后，Promise 永不 resolve → 管线永远挂在 `await` 上，
  互斥标志永不释放，进度卡也已经关闭；之后再点「AI 写作」只得到 toast「请点进度卡上的『停止』」——但页面上
  根本没有进度卡可点（作者截图报障：写作台卡住，找不到结束按钮）。
- **修复**：
  - `closeModal()` 补上 `pendingBlueprint` 收口：关闭蓝图确认框＝取消本次写作，`resolve(null)`，管线正常走 `finally` 释放互斥；
  - 写作期间在页面顶部常驻「**停止本次写作**」条（`#ai-write-stop-bar`，`data-action="ai-write-stop"`）：
    `performToolbarAIWrite` 开始时显示、`finally` 隐藏；点击时 `cancelActiveWritePipeline()` 把等待中的弹窗
    （蓝图确认/提问/结果选择）收口为取消、取消当前进度卡上的流式/慢通道任务，并设取消令牌；
    管线在每个阶段边界（入口装配后、蓝图轮循环、蓝图获取后、确认后、上下文装配后、成文后、质检修复后、
    结果弹窗/应用前）检查 `throwIfWriteCancelled()`，以 `cancelled` 错误结束并走已有的取消收尾（保留已生成草稿）；
  - 忙时 toast 文案改为指向页面顶部的「停止本次写作」；`index.html` 加常驻节点、`styles.css` 加样式
    （`.ai-write-stop-bar[hidden] { display:none }`，顶部居中、z-index 360）。
- **测试**：`frontend-test.mjs` 新增 `P-MODAL-3b`（关闭蓝图确认框后 `pendingBlueprint` 的 Promise 必须
  resolve 为 `null` 且状态清空）与 `P-MODAL-7`（index.html / styles.css / app.js 三处停止条接线齐全）——
  实跑 747 PASS / 1 FAIL（唯一失败仍是既有 QC-36 版本断言）。`check-utf8`、`verify-phase-map` 通过。

---

### 🩹 状态提案顶层多余元数据字段不再反复阻塞 + 自动修复记录默认收起（未发布 / Unreleased · 2026-12-18）

> 承接 2026-12-17 的自动修复轮。改一键成书状态提案的解析口径/提示词与运行页「自动修复记录」卡片的收起交互；
> 不改数据库结构、授权字段与费用口径。

- **现象与证据**：作品 57 的 `run-91ede7e28b45`（`channel=direct`、`deepseek-flash`）在长篇连跑中约每 5–10 章
  在 `STATE_PROPOSALS` 被 `STATE_PROPOSAL_INVALID：状态提案包含未声明字段：……` 阻塞，且每次都是不同名字：
  第 521 章 `foreshadow_status`、第 533 章 `unused`、第 539 章 `notes`、第 546 章 `foreshadow_status_note`、
  第 550 章 `note`。模型返回的 `events`/`memory` 本身合法（第 550 章实际抽出 9 条 events + 289 字 memory），
  只是在 JSON 顶层多带了一个元数据字段；旧解析见任何顶层未知键就抛 `STATE_PROPOSAL_INVALID`，
  `STATE_PROPOSAL_INVALID` 按设计不自动改写、直接 BLOCKED，作者点重试重新抽取后模型又换一个字段名继续撞。
- **解析口径修订**（`parseProposalOutput`）：`events` 与 `memory` **都在且类型正确**时，顶层多余未声明键只剥离，
  不阻塞；`events`/`memory` 原样按既有严格规则（条目校验、summary/note/memory/events 限额、不裁剪）校验入账。
  被剥离字段名经 `extra_fields` 返回，引擎写入 `STATE_PROPOSALS` step detail `undeclared_fields`、决策
  `STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED`（纳入 `auto_fix_log`，运行页「自动修复记录」可见）与一条 warning 事件
  ——**非静默**。**缺 `events` 或 `memory` 任一**（例如 `{proposals:[...]}`，真正的协议漂移）仍抛
  `STATE_PROPOSAL_INVALID`（`UNDECLARED_FIELDS`）直接 BLOCKED；顶层字段不能掩盖超限（超限仍走
  `STATE_PROPOSAL_TOO_LARGE` 一轮有界纠正/阻塞）。
- **提示词**：`buildProposalPrompt` 明确写死「顶层只允许 events 与 memory 两个字段：不要输出 note、notes、unused、
  foreshadow_status 等任何额外顶层字段（note 只能写在每条 event 里面）」。
- **自动修复记录默认收起**：运行页「自动修复记录」卡片在长篇连跑后会累积上百条决策摘要（DSH 修复/建议修复/提案纠正），
  全量铺开把页面拉得很长。现在默认收起：标题行右侧显示「展开自动修复记录（N 条）」按钮与一行收起提示，
  点开后展开全部记录，按钮变为「收起自动修复记录（N 条）」；展开态存视图状态 `autoFixOpen`（`renderAll` 整块替换
  innerHTML 也不丢），收起时记录仍保留在 DOM 中（`display:none`），不丢审计信息。
- **EXPORT_READY 卡死修复（2026-12-18 实测 `run-912745281f97`）**：该运行完成后（COMMIT 已落章节 #711、状态
  `EXPORT_READY`），章节 #711 在 1 分钟后被删除并重建 240 章（新 id #712–#951）；preview 找不到 #711 →
  已提交章节 0 → 导出 409 `NO_COMMITTED_CHAPTERS`，而 `EXPORT_READY` 不是终态（`active_work_id=57` 仍占着作品，
  新运行被 `WORK_RUN_ACTIVE` 拒绝）且旧 `runDetail.can.cancel` 为 `false`（取消按钮不可用、完成页也没有取消入口）
  → 运行既导不出也取消不了，整部作品锁死。修复：`runDetail.can.cancel` 改为 `!terminal(status)`（与 `cancelRun`
  的"非终态即可取消"同口径，`EXPORT_READY` 现在可取消，取消后 `CANCELLED` 释放 `active_work_id`）；
  完成页在 0 已提交章节时不显示「全部通过」，改为「无已提交章节」+「无法给出质检结论」提示，并给出
  「取消该运行并返回入口」按钮（POST `/runs/:id/cancel` → 清本地 run id → 回入口）。实测该卡死运行已通过
  cancel 接口取消并释放作品 57，可重新发起新运行。
- **测试与文档**：`test-one-click-book-ai.mjs` 新增 G16（97/97）、`test-one-click-book-ai-http.mjs` 新增 T5-P7
  并在 T5-P1 断言 `EXPORT_READY` 可取消（42/42）、`frontend-test.mjs` 新增 T6-UI-19a/b/c 与 T6-UI-20a/b
  （随后写作台再增 P-MODAL-3b / P-MODAL-7 与 AI-DETAIL-1/2/3，共 750 PASS / 1 FAIL，唯一失败仍是既有 QC-36）；
  D2 的非法样例改为真正的协议漂移（缺 events/memory 的未声明输出）；
  `docs/one-click-book/ai-mode.md`、`anti-drift.md` 同步修订。`check-utf8`、`verify-phase-map` 通过。

---

### 🛠️ 一键成书自动修复与 DSH 运行时修复（未发布 / Unreleased · 2026-12-17）

> 承接 `v1.3.2`（HEAD 仍是 1.3.2，未改 `package.json` 版本）。本轮只改一键成书 AI 模式（autopilot）的自动修复闭环与运行时 DSH 只读修复通道；
> 不改数据库结构、不新增/不修改授权字段（沿用 `consent.flags.auto_repair` 与 `max_repairs_per_chapter`），离线 CI 不发起真实 dsh 或付费调用。

- **状态提案额度与超限纠正（事故章回归）**：事件上限改按 **max(章节目标字数, 实际正文字数)** 计算（1,000 字 → 10 条，每多 500 字 +2，封顶 20）；
  事故章（目标 2000 / 正文 5112 字）额度 20，15 条事件直接通过。提示词、引擎 `parseProposalOutput` 与宿主 `proposeEvents` 共用同一组常量
  （`memory ≤4000` / `summary ≤500` / `note ≤300`，从 `engine.mjs` 导出）；宿主 `ocbAutopilotProposeEvents` / `ocbAutopilotProposeMemory`
  去掉 `.slice(0, 8)` / `(500)` / `(300)` / `(4000)`，**超限一律抛错、绝不静默裁剪**；引擎校验宿主返回 refs 数量（`PROPOSAL_REFS_MISMATCH`），
  wants 为真但依赖缺失在调用前抛 `PROPOSAL_DEP_NOT_WIRED`。
  `STATE_PROPOSAL_TOO_LARGE` 走**一轮有界纠正**：DSH 优先、失败/被拒/不可用时同一轮至多回退一次普通模型纠正；每条 event 带 `covers`
  原始事件序号，`parseProposalCorrectionOutput` 校验恰覆盖 `1..originalCount`（不重不漏），剥离 covers 后再过原 schema；
  仍超限保持 `STATE_PROPOSAL_TOO_LARGE` 阻塞不裁剪（message 写明「首次 N 条，上限 M，纠正 1 次后仍超限」）；`STATE_PROPOSAL_INVALID`
  不自动改写；`auto_repair=false` 不纠正；每章一次（`proposal_correction_used` 持久化）。调用前 `beginStep`，失败落 `STATE_PROPOSALS` FAILED 明细。
  **已知限制**：memory 超限只验收 ≤4000 字 + 提示词约束，无法机械证明事实不丢。
- **门禁自动修复闭环**：问题三分（阻断 major/critical、建议 minor 且属 `ADVISORY_FIXABLE_CODES`、不可改写如 `BLUEPRINT_AS_PROSE`）；
  不可改写直接 `QUALITY_GATE_FAILED`，不烧修复预算。阻断修复每轮先 DSH（stage `DSH_REPAIR`）、失败/被拒同轮回退模型（stage `REPAIRING`），
  共享同轮 `repairs_used`，修完**重跑全部红线/连续性/质量**；连续性 `warning` 映射为 minor `CONTINUITY_WARNING`（带 upper），
  长度验收取 `min(目标×1.8, 连续性上限)` 与 `ceil(目标×0.6)`。阻断清零/带风格例外后，若仍有可修建议项则执行**一次**建议修复
  （`advisory_repair_used` 持久化、共享修复预算）；五项变差判据（建议项增加/出现阻断/红线或连续性 unknown/红线命中增加/字数偏离度变大）
  任一命中即回滚原稿与旧 `draft_id`（新草稿保留为未应用历史），以原稿重跑门禁取结论。COMMIT detail 新增
  `quality_exception` / `style_exception_codes` / `auto_fix { attempts, dsh_attempts, resolved_codes, remaining_codes, exception_codes }`；
  `remaining_codes` 不阻断但如实透出；仅剩 `tier:'style'` 阻断项且预算用尽仍走 `style_only` 例外，correctness 阻断一律 BLOCKED；`auto_repair=false` 零修复调用。
- **运行时 DSH 只读修复通道**：新增纯函数模块 `ai/one-click-book/autopilot/runtime-fix.mjs`（提示词、`parseDshRepairResult` 字段白名单 +
  `run_id`/`chapter_id` 回显 + 正文 ≤30000、`parseProposalCorrectionOutput` covers 校验、sha256 幂等指纹）。
  `harness.js` 新增 `options.profile` / `options.cwd` / `options.taskPatch` 校验与合并（`taskPatch` 在前、合并为单个 `--patch`、物化失败 fail-closed）。
  `server.js` 新增 `ocbAutopilotCallDshRepair` 注入 `deps.callDshRepair`：`NOVELSTUDIO_OCB_DSH_REPAIR=0` 关闭；`novel` profile + 隔离只读 patch
  （禁用 tool-fs / tool-fs-search / tool-bash / openviking-memory-runtime / novel-quality-auditor + 只读 persona）；临时空 cwd 用后清理；
  `HARNESS_CONCURRENCY` 槽满直接 `HARNESS_BUSY` 不排队并同轮回退模型；注入 `NOVELSTUDIO_*`（不设 `PROPOSE_MODE`、保留 `AGENT_TOKEN`）；
  **不写库**（正文仍走草稿 + 原子提交，提案仍走宿主）；usage 未知按 `run.model || 'deepseek-flash'` 估算并记 `usage_available=0` / `actual=null`；
  每章同指纹最多一次 DSH 尝试，仅成功且已应用的结果写入 `dsh_applied_fingerprints`（失败尝试不缓存）；取消透传不记修复失败。
- **服务、估算与重试**：`retryRun` 重置当前章 `repairs_used` / `dsh_repair_attempts` / `advisory_repair_used` / 指纹数组与
  `proposal_correction_used` / `proposal_correction_calls`，事件文案改为「作者重试：已完成步骤不重跑；阻塞步骤重试会重新调用并可能计费」；
  `estimateRun` 在 propose 开启时 max 调用数每章 +1、max 费用加一次提案形态，`uncertainty` 追加「自动修复/提案纠正可能调用本地 DSH 子进程，
  usage 不可得、实际费用未知」；`preview` 章节项新增 `auto_fix` / `quality_exception` / `style_exception_codes`（旧运行默认 `null / '' / []`）；
  `runDetail.auto_fix_log` 只收 `QUALITY_ADVISORY_REPAIR_*` / `QUALITY_REPAIR_*` / `DSH_REPAIR_*` / `STATE_PROPOSAL_CORRECTION_*` /
  `COMMIT_WITH_STYLE_EXCEPTION` 的结构化摘要（四字段白名单、最多最近 100 条、不含 prompt/正文/密钥）。
- **界面**：质量门禁行按优先级显示「未完全修复·带风格例外提交（codes）」「残留 N 条轻微项（已尝试自动修复）」「已自动修复 X 条 / 修复 N 次」
  「自动修复后通过/已核验通过」，未提交且有失败码显示「仍未通过（阻塞）」；状态提案行支持 DONE（合并前后条数/纠正次数）、FAILED（错误码/原因/纠正尝试）
  与旧运行按 `failure_code/failure_message` 展示；失败提示按失败码给下一步（预算/次数类不提示修复后重试，状态提案类说明重试会重新抽取并计费）；
  新增「自动修复记录」卡片（`auto_fix_log` 或从 decisions 派生）；完成页章节项与结论卡如实显示自动修复/残留/例外且不再显示「全部通过」；旧运行保持旧文案。
- **文档 / CI / 阶段映射**：更新 `docs/one-click-book/ai-mode.md`、`docs/one-click-book/anti-drift.md`；`scripts/ci-offline-checks.mjs` 登记
  `scripts/test-one-click-book-runtime-fix.mjs`；`.p1-baseline/verify-phase-map.mjs` 追加阶段 `OCB2` 并用 `--write` 重生成 `docs/phase-map.md`。
- **验证（全部零计费，只信退出码）**：`test-one-click-book-ai` 96/96（新增 G1–G15 / H1–H14）、`test-one-click-book-ai-http` 41/41（新增 T5-E1/P1–P6/A1/C1/L1）、
  `test-one-click-book-runtime-fix` 23/23、`frontend-test` 通过 740 条 / 失败 1 条（既有 QC-36 版本声明仍断言 1.3.1，与 1.3.2 不一致；本轮未改）、
  `verify-phase-map` 通过、`check-utf8` 通过。`ci-offline-checks` 本次实跑 **83/84**、exit 1：唯一失败为既有 QC-36 前端失败
  （`frontend-test` 中版本声明仍断言 1.3.1，与 `package.json=1.3.2` 不一致；本轮未改该断言）。
  `.p1-baseline/test-task-settings.mjs` 与 `.p1-baseline/test-model-switch-gate.mjs` 的静态接线断言已与本轮 `harness.js` 的
  `options.taskPatch` 形状对齐（`!taskSettings` → `!modelOverrideByPatch`、`materializeTaskSettings` 增 `profile/taskPatch` 参数；
  语义等价，实跑 50/50 与 36/36 通过）。
- **未验证 / 风险**：真实 dsh 子进程加载隔离只读 patch 与 persona 覆盖是否生效、模型对 covers 合并/定向修复提示的服从率未做真实联调
  （离线 CI 固定 `NOVELSTUDIO_OCB_DSH_REPAIR=0`，不 spawn 真实 dsh）；DSH 无 usage 时实际费用未知（按基准模型估算）；memory 合并无法机械证明事实不丢；
  `estimateRun` 的 max 调用数按修复轮数计，DSH 失败同轮回退模型时单轮可能产生 2 次实际调用。
- **回滚**：本轮未提交、无 schema 变更；按 T1 备份逐文件恢复，`docs/phase-map.md` 用 `node .p1-baseline/verify-phase-map.mjs --write` 重生成（见阶段 `OCB2` 的 note）。

---

### 🧩 插件 0.18.0 / host-contract 1.24.0（2026-12-16）

> 只扩展 `novel-writing` 插件与一个只读宿主端点；不改数据库结构、不改默认生成路径、不新增模型调用。

- **新增工具 `novel_ai_flavor`**（只读、确定性、零计费）：
  - `action=detect`（默认）：对 `chapter_id` 对应正文或传入 `text` 做 AI 味检测，汇总三层**既有**确定性结果——
    红线词句（`POST /api/novel/scan` 同源）、作者已启用的确定性编辑诊断（`scanEditing`，带段落/摘录/建议）、
    与能力开关无关的叙事结构测量（`narrativeStyleDiagnosis`）；并附 7 项**语义复核清单**
    （过度解释/否定式解释/角色声音同化/信息饱和/功能重复/细节功能密度/疑似伏笔 deferred），
    清单条目通过 `policy_rule_id` 挂回 `ai/writing/policy.mjs` 的单一策略源。
  - `action=revise`：模型自己改写后传入原稿与 `revised_text`，服务端重新检测并对照：
    红线/诊断条数变化、减少/新增/残留项、结构测量差值、**数字/编号锁**（缺了/多了/次数变了）。
    只报告事实，不自动判"改好了"；**不写正文/状态、不建审批**，写回仍走作者审批 + `novel_chapter_save`。
- **新增宿主端点 `POST /api/novel/ai_flavor`**：`work_id`（必填）+ 可选 `chapter_id` / `text` /
  `compare_text` / `skip_dialogue`；只读作者现有编辑规则 selection（请求体不能覆盖 abilities）；
  跨作品章节 404；空正文 400。纯函数整理在 `ai/editing/ai-flavor.mjs`。
- **契约与清单同步**：插件 0.17.0→0.18.0（`novel-tools.mjs` / `plugin.json` / `package.json` 三处一致），
  工具 27→28、端点声明 76→77；`docs/host-contract.v1.json` 与 `docs/host-contract.md` 追加 1.24.0 记录；
  两处创作人设（`agent.cordis.yml` / `cordis.patch.yml`）追加「检测→只改确认的问题→复核」的引导。
- **验证**：新增离线套件 `.p1-baseline/test-ai-flavor.mjs`（纯函数 + 隔离实例 + 插件桩），
  并入 `scripts/ci-offline-checks.mjs`；另跑 `verify-plugin-tools`、`test-host-contract`、`verify-phase-map`、`check-utf8`。

---

### 🚀 v1.3.2（2026-12-14）

> 承接 `v1.3.1`。本版只做一件事：把「一次运行能花多少钱」「一章装多少内容」这两条边界的控制权交回作者，
> 并让越界全部有声、有据、可回滚。不改数据库结构、不改引擎已有的预算/次数硬保护。

- **P0 截断必须说出来**：作者把费用上限填成 10 元、服务端按上限存成 2 元时，此前界面没有任何提示（看起来像"改了没生效"）。
  现在把 requested / applied / cap 随保存响应回传（`validateStep('automation')` 的 `warnings`），向导与确认页都显示；
  输入框 `max` 改用服务端真值 `wizardView.budget_cap_cny`（旧版写死 10000）。截断行为本身保留：预算保护不可绕过。
- **P1 上限可配（AI 设置页成为唯一入口）**：新增 `GET/PUT /api/novel/ocb-budget`（写走作者通道 + `ocb_budget_cap_saved` 审计日志，带 old→new）。
  优先级：设置页 → `NOVELSTUDIO_OCB_BUDGET_CAP_CNY` → 默认 2 元；硬上限 100 元是代码常量。
  **保存即生效**（写库后立刻注入，下一次校验与 `wizardView` 读到的就是新值），不需要重启服务、不改系统环境变量；
  `wizardView` 回传 `budget_cap_source / budget_cap_source_label / hard_cap_cny`，界面不再猜。
- **P2 金额级确认（一次例外）**：安全线 C 之上、硬上限 100 以内的上限必须带**与金额完全一致**的 `budget_ack_cny=X`：
  无 ack → 400 `BUDGET_ACK_REQUIRED`；金额对不上 → 拒绝（避免"确认 10 元、改成 50 元沿用旧 ack"）；`X>100` → 400 `BUDGET_HARD_CAP`（**不截断**）。
  ack 进 `consent_hash`（`at` 由保存步骤生成，保证 estimate→confirm 的 hash 稳定），`buildConsent` 再判一次 fail-closed。
- **P3.1 每章情节 + 提示词边界**：plan 章条可带 `goal`（≤240 字）/ `must_include`（≤600）/ `hook`（≤200）/ `plotline_id`，
  **没有值就不建键**——旧 plan 的形状、提示词与大纲层输出**逐字节不变**（有 sha256 冻结基线守着）。
  该章有 goal 时提示词插入「【本章边界（必须遵守）】」，并把 beats 提示收紧到 3–4 条。
- **P3.2 按剧情线生成章节计划**：纯函数 `allocateChapterPlan` 先按章上真值，否则按章序把支线连续分块
  （240 章 / 12 支线 = 每线 20 章，余数给主线；无支线时按全部线），再按每块 ≤12 章打包。
  `POST /wizard/:id/plan-chapters` 逐块生成，只写**向导草稿**、不写正典；`force=false` 只补缺（**按章补，不覆盖作者手写目标**）；
  部分失败 200 + `missing[]`/`errors[]`（保留已成功块），全失败 502 且不落一个字节；单次 ≤24 块、单会话累计 ≤24 次。
  可运行章里存在没目标的章而未确认 → 409 `PLACEHOLDER_CHAPTERS_NOT_ACKED`（确认位进 consent 但**不进 hash**，同 `accepted_unpriced` 先例）。
- **P3.4 大纲层按章收窄（仅一键成书作用域）**：只有带章计划时才走 `renderPlanScopedOutline`——本章所属剧情线给完整摘要、
  其它线只给标题、章节只列前后各 1 章并带各自 goal、末尾注明「其余 N 章仅用于避免矛盾」；**未传章计划时输出逐字节不变**，非一键成书路径不受影响。
- **P4 越界蓝图拦截**：新增 `validateBlueprintScope`：beats>4 → `BEATS_OVER_BUDGET`；提前实现了后续（≤3 章内）某章的目标
  （CJK 二元组 + ASCII 词覆盖，覆盖率 ≥0.6）→ `OUT_OF_SCOPE`。违反时决策 `BLUEPRINT_SCOPE_RETRY` + 带「【越界纠正】」块重生 **1 次**（防叠加费用）；
  二次仍违反 → `BLOCKED` + `failure_code=BLUEPRINT_OUT_OF_SCOPE`，文案给出两条真出路（原地重试 / 取消重开后把后续章目标写具体）。
  复用已有蓝图（断点续跑）不重判，零额外调用。
- **门禁口径两处修正**：`check-utf8` 跳过被 gitignore 的外部 worktree（`.agents/worktrees/`，git 跟踪数 0、内含别的会话按字节留存的证据文件）；
  `book-project/ai-runs/` 运行产物纳入忽略——否则 `docs/phase-map.md`（生成文件）会把它们写进认领清单，导致**提交后在全新检出里门禁必红**。
- **修掉两条「看起来在测」的断言**：`Array.isArray(detail) ? … : true`（`detail` 实为对象，恒真）与
  `!out.includes('【卷】'.repeat(2))`（卷行用换行拼接，该串永不出现）；另补「改金额 → 旧勾选失效」等 4 条前端断言。
- **验证（全部零计费，只信退出码）**：`ci-offline-checks` **82/82**、`test-one-click-book-ai` **64/64**、`test-one-click-book-ai-http` **30/30**、
  `frontend-test` ALL PASS、`test-one-click-book` **34/0**、`verify-phase-map` / `check-utf8` 通过。
  另把改动覆盖到「从目标提交检出的干净 worktree」里复跑七条门禁，同样全绿；新增断言均做过反证（把实现改回错误版本 → 断言变红 → 还原）。
- **未验证**：真实付费成书未执行（10 章 ≈ ¥0.67、240 章 ≈ ¥16，需作者单独授权）；Windows 以外的平台未测。
- **回滚**：`git revert 34e57af 587d474 91c6268`；`docs/phase-map.md` 用 `node .p1-baseline/verify-phase-map.mjs --write` 重生成；
  数据库无 schema 变更；已提交章节不受影响（`goal` 是新增可选字段，缺省走旧行为）。

---

### 🛠 v1.3.1（2026-12-13）

> 承接 `v1.3.0`。本版只做一件事：把「AI 写作任务失败」从一句看不懂的源码定位，变成能照着做的指引，
> 并在界面里补上**写作任务专用 Key** 的填写入口。不改任何创作逻辑、判据阈值、数据库结构与计费路径。

- **报错可读性**：`readableErrorMessage()` 此前取的是 Node 崩溃报告的**首行（源码定位）**，于是 `Cannot find package '…'`
  这种真因被丢掉、界面只剩 `node:internal/modules/package_json_reader:301`。现在优先取 `XxxError [CODE]: 原因` 那一行，
  普通一句人话仍原样返回，仅在"首个非栈帧行"是源码定位时才改道。
- **两条可执行指引**（`harnessFailureMessage()`，纯函数）：子进程 stderr 出现 `Cannot find package` → 指出 dsh 仓库目录与
  `pnpm install`；出现 `AUTH: Authentication Fails` / `api key … is invalid` → 指出**真正存 key 的那份文件**
  （写作任务专用 home 的 `.credentials.yaml`，默认 `~/.dsh-novel/`）。其它失败原样回显，不硬套指引（有阴性对照断言）。
- **新增填写入口**：`⚙️ AI 设置 → 🛠 本地创作内核（dsh）` 卡新增「写作任务用的 DeepSeek Key」输入框与状态行。
  为什么要单独一把：写作任务跑在专用 home，模型凭据读该 home 的 `refs.DEEPSEEK_API_KEY`，与「API 配置」里那把是**两份**；
  两把不一致时的表现正是任务报 AUTH 而其它 AI 功能正常（本次实况）。
  - 端点：`GET /api/env/dsh_credential`（只回掩码 + 文件路径）、`PUT /api/env/dsh_credential`（写入）。
  - 写入语义：先校验字符集（含空格/冒号/引号/换行一律拒绝，避免破坏 YAML 让 dsh 整份拒绝文档）→ 备份成 `.credentials.yaml.bak`
    → 临时文件 + rename 原子替换；只改 `DEEPSEEK_API_KEY` 那一行，`records` 段与其它内容逐字保留。旧版无 `version: 1` 的文件拒绝并说明原因。
  - home 一律取自 `harnessRuntimeInfo().task_home`（与界面显示同一份），不另算一套。
- **文档**：`docs/新手入门.md` 补该输入框说明与两条排错行（`Cannot find package` / `AUTH … is invalid`）。
- **验证（全部零计费）**：`ci-offline-checks` **82/82 通过**；`frontend-test` ALL PASS；`test-dsh-launch` 23/23（新增 3a–3i）；
  `env-tools-test` ALL PASS（新增 D1–D14，含"非法 Key 不落盘""其它行一字不动""旧版布局拒绝"等阴性对照）；
  另用隔离实例对 `GET/PUT /api/env/dsh_credential` 做端到端核对（E1–E8：只回掩码、写后 records 段保留、备份含旧 Key、非法 Key 400 且文件未变）。
- **未验证**：真实付费出稿（需作者点击）；Windows 以外平台；`~/.dsh`（桌面版 home）里同一把失效 Key 的替换（本次未改）。
- **回滚**：删两个接口块与 `harness.js` 的凭据函数、撤 `public/app.js` 的输入框与动作、撤 `logger.js` 的取值判据；
  已写入的凭据文件可用同名 `.bak` 覆盖回去。数据库无 schema 变更。

---

### 🚀 v1.3.0 正式版（2026-12-09）

> 承接 `v1.2.7`。本版把 2026-11-26 起的一整批工作合并为正式版：界面重做、故事设计改版、门禁与提交契约硬化、文档收口。
> ⚠️ **一键成书（AI 托管）相对 1.2.7 已修改，但本版未实测**：改动落在连续性三态、必达条目校验、提案与正文的原子提交，
> 没有针对改动后的链路跑过真实付费成书。要连续成书请先小范围试跑，并自行确认费用与结果。

- **界面重做**：新增 `public/paper-theme.css` 纸白书房皮肤（纯覆盖层，删掉 `index.html` 里那行 `<link>` 即回到旧配色），外壳同步重排（侧栏收起为 64px 图标栏、顶栏不再折行、内联线性图标替换 emoji）；浅色 / 深色等价，主题可在界面内切换。
- **故事设计改版**：新增「大纲基石」（`works.outline_json`）与「章节细纲」（`chapters.detail_json`）；细纲可一键 AI 填充（`runHarnessFromMessages`，**真实付费调用**）。
- **门禁硬化（anti-drift）**：连续性检查区分 pass / fail / unknown；质量判据改为三态严格版（`ai/quality/strict-report.mjs` + `public/quality-strict.js`）；必达条目在每次付费调用前逐条校验，装不下即停（`MANDATORY_CONTEXT_INCOMPLETE`）；正文 / 状态 / 游标 / 回执同事务提交（`ocb_commits` 提交回执）。
- **修稿合并**：`review_merge` 一律要求服务端复验回执，旧审稿 / 补丁路径也一样，缺少即 409 `REVISION_NOT_VERIFIED`。
- **剧情线**：路由独立为 `server/routes/plotline-routes.mjs`，新增 `test-plotline-routes`（35 条断言 / 1 项如实跳过）。
- **同步与预算**：OpenViking 全量同步改差量写 + 逐条 tombstone；条件层可声明 `countsInBudget` 计入本次装配总预算。
- **CI 与启动**：`NOVELSTUDIO_CI_RETRY=0`（首轮失败即红，不再"重跑通过"）；`npm start` 前置 `node:sqlite` 版本检查（低于 22.13 直接给明确报错）。
- **文档收口**：各轮验收 / 修复报告与作者任务书移出仓库（`git log` / `git show` 可追溯），`docs/README.md` 重写为当前文档索引；README 中英双版按当前功能重写。
- **验证（全部零计费）**：`ci-offline-checks` **82/82 通过**；`frontend-test` ALL PASS；`verify-phase-map` 通过；`check-utf8` 清洁检出 0 个非法 UTF-8（工作区内的 `.agents/worktrees/` 隔离副本不计）。
- **未验证**：改动后的一键成书真实付费成书、真实 OpenViking 服务行为、Windows 以外平台、EPUB / DOCX 成品在主流阅读器中的逐项验收。

---

### 🛡️ 2026-12-09 审查报告（44 条）逐项收口 · 第二轮（作者授权批次）

> 基线：`Experimental-Version-v1.0` / HEAD `cac8f06` 工作树。本轮只处理上一轮明确标记为「暂缓 / 需作者拍板」的条目。
> **行为变更有三处，均为作者显式决定**：① 修稿合并的复验回执闸改为**服务端强制**（旧审稿/补丁路径也必须先复验）；
> ② 必达层 cap 计入本次装配总预算；③ 代码审查工具链的若干判据按真实实现修正（见下）。

- **P2-01 复验闸强制**（`server.js`）：触发条件不再依赖客户端带不带 `expected.candidate_hash`——只要 `adopt_kind === 'review_merge'` 就必须有服务端复验回执，否则 409 `REVISION_NOT_VERIFIED`。`explicit_force`（作者在冲突框二次确认的明确覆盖）仍不受影响。旧审稿/补丁路径的语义因此**变更**：先复验再合并，或走明确覆盖。测试侧同步给 `test-adopt-atomic`（M1/M2/M8/M9/M10 前置回执 + 新增 M10b 负向断言）与 `test-1028`（Q14-0 前置回执）补上复验步骤——**没有删除或放宽任何断言**。
- **P2-02 必达层预算核算**（`ai/context/assembler.mjs` + `server.js`）：条件层可声明 `countsInBudget: true`，装配器据此把该层 cap 计入本次总预算（默认不声明 → 既有作品逐字节不变）。必达层由此不再"从预算外塞 12,000 字"，C4 不再对正常装配报 warn。新增两条断言（未声明=26,000 / 声明=38,000）。
- **P2-04 置顶条目不再发两遍**（`server.js`）：已被必达层逐条送达的置顶世界观条目会从 `world` 层摘掉（只摘真送出去的；降级与空条目仍留在世界层），省一份预算、也让送达校验重新有鉴别力。
- **P2-11 剧情线路由补离线断言**：新增 `.p1-baseline/test-plotline-routes.mjs`（35 断言 / 1 项如实跳过），覆盖模型通道 403、归属 400/404、幂等 upsert、回填 dry-run 与重复回填、人物弧的 phase/chapter/evidence 判据；已登记进 `ci-offline-checks`（81 → 82 条）。顺带修掉 P3-10：JSON `null` 请求体不再打成 500（`readJson` 单点归一化）。
- **P2-06 删死代码**：`public/app.js` 的 `renderPlot`（56 行，零调用；评审称"约 200 行"为高估，其余相关辅助仍在用）已删除，`frontend-test` ALL PASS。
- **P2-15/P2-16 判据修正**：`verify-phase-map` 的"0 项证据恒过"改为必须声明 `noEvidenceReason`（T/U/PI 已补声明）；真实库哨兵加内容指纹（sha256 前 16 位），并把 EACCES/EBUSY 这类"读不到"从"折算成不存在"改为"无法核实 → 不判绿"。
- **P2-18/P2-19/P2-20/P2-21/P2-22**：`test-openviking-sync` 新增 §11 钉住"两个信号接到同一个 shutdown、冲刷先于 flushLogs/exit、两条退出路径同源"，并如实把实时信号用例记为 **SKIP（Windows 上 `process.kill` 是 TerminateProcess 语义）**；`http-respond` 新增"96MB / 60s = 1.6MB/s 最低吞吐"的不变式，给 5s→60s 的放宽补上可复核论证；OV 删除改为**逐条摘除** tombstone（不再"先整组 delete 再删文件"）；`syncChange` 的 `gate.drain` 失败改为留可归因 warn；quality-auditor 的 junction 清理改用 `rmSync` 并修正误导性注释（Windows 上 `unlinkSync` 对 junction 恒 EPERM）。
- **门禁脚本健壮性**：`--only` 空清单判红、失败归因取最后 3 行、重跑默认值改为 0（与 CI YAML 一致）、汇总显示"重跑后通过"数。
- **P1-02 真机闭环（375px）**：本机 Playwright Chromium 装不上（npm 缓存 EPERM）、Edge 默认 profile 下渲染进程崩溃；最终用 **Edge headless + CDP（profile 放工作区内）** 实测四态：375 收起 = `position:fixed / width:236 / margin-left:-236`（抽屉移出画面，正文 `left=0`、`scrollWidth=375` 无横向溢出）；375 展开 = 抽屉覆盖；1280 收起 = `static / 64px / 0`（桌面图标栏不变）；1280 展开 = 236/0。同时用 CDP Accessibility 域读到收起态导航按钮的可访问名是「我的作品 / 一键成书」——**实测发现原修复没生效**（`styles.css` 的 `> span{display:none}` 仍赢），补 `display:inline` 后才成立。
- **golden-novel 三条过期断言修正（非实现改动）**：`0e` 的端点判据原取最后一段，遇到 `:id` 恒判缺失（改为剔除参数段 + 校验紧邻上一段）；`8w` 的提示词副本与 `app.js` 现状对齐（篇幅要求新增"只作区间参考，不设配额"，自检②改写为"不设次数配额"）；`8G` 原要求"预算吃满直接降档"，与 `directAIWrite` 2026-09-25 起的策略（第一次重试保持原强度、仍空才降档）相反，改为钉住现行策略。`8q/8s` 因 P2-04 失去触发条件，改由**非置顶**长词条制造世界层截断。
- **验证**：`ci-offline-checks` 通过 82 条中的 82 条（含新增套件）；`golden-novel` **119/0/1**（未验证 1 条为"定向修复可执行实现"的既有诚实跳过）；`test-adopt-atomic` 75/0；`test-context-manifest` 49/0；`test-openviking-sync` 47/0/1；`frontend-test` ALL PASS；`verify-phase-map` / `check-utf8` 通过；真实库三件套哨兵（含内容指纹）未被触碰。

---

### 🎨 2026-12-08 UI 重做第一层：纸白书房皮肤 + 外壳

> 基线：`Experimental-Version-v1.0` / HEAD `cac8f06` / v1.2.7 工作树。
> **范围修正（2026-12-08 代码审查 P1-03）**：本条目原先写的是「只改视觉层：没有改动任何业务逻辑、接口、数据结构与计费路径」——**与事实不符，已重写**。同一天真正落地的有两类改动：
> **① 视觉层** —— `paper-theme.css` 覆盖层、`styles.css` 的逐屏结构样式、`index.html` 外壳与内联图标、`app.js` 里的渲染串与焦点环。
> **② 故事设计改版（非视觉层）** —— 新增两列 `works.outline_json` / `chapters.detail_json` 与对应迁移、新页面「细纲」、细纲的 **AI 填充走真实模型调用**（`runHarnessFromMessages`，见 `public/app.js` 的 `aiFillChapterDetail`）；结构性 CSS 写在 `styles.css` 而非皮肤层。
> 因此**计费面并非零改动**：细纲 AI 填充会发起付费调用（仍受既有策略表与预算约束）。
> 设计定稿与逐屏原型在本地 `design/`（已 gitignore，不入库）；规范见 `design/DESIGN.md`。

- **新增** `public/paper-theme.css`：**纯覆盖层**，只重定义 CSS 变量（配色 / 圆角 / 阴影）与少量结构选择器。不改 `styles.css` 本体，删掉 `index.html` 里那一行 `<link>` 即回到原配色。
- **配色**：暖纸底 `#f6f2e9` + 纸页 `#fffdf8` + 墨绿主色 `#274b41` + 朱红 `#a8402f`；暗色是等价主题（三档表面色分层，不用阴影）。
- **字体**：界面无衬线，页面标题与编辑器正文改宋体（正文 17px / 行高 1.95）。
- **外壳**：侧栏收起即 **64px 图标栏**（原来是把整栏推出画面）；顶栏按钮 `nowrap`，1440 下不再被挤成 2–4 行。
- **图标**：侧栏 11 个 emoji 换成内联线性图标（24 网格 / 1.75 线宽，同一套）。`#trace-toggle` 文案去掉 🐞，仍保留 `运行追踪` / `录制中` 两个测试断言依赖的文案。
- **验证**：`node frontend-test.mjs` → ALL PASS（exit 0）；`verify-phase-map.mjs` → 通过（新增阶段 `UI2`）；`check-utf8.mjs` → 0 个非法 UTF-8。
- **回滚**：分两件事，**不是删一行 `<link>` 就回到原状**。
  ① 配色 / 字体 / 图标 / 外壳：删 `index.html` 里 `paper-theme.css` 的 `<link>`；要连图标回退，用 `design/backup-2026-12-08/` 下的备份文件覆盖。
  ② 故事设计改版（细纲页 + `styles.css` 的 `.story-bible` / `.bible-nav*` / `.detail-*` + `app.js` 的 `renderDetail` / `aiFillChapterDetail` + `db.js` 两列）：只删 `<link>` 会留下「旧配色 + 新结构」的混合态，必须一并回退 `styles.css`、`app.js`、`db.js`。schema 是只增不改（两列为 `NOT NULL DEFAULT ''`），回退代码不会损坏既有数据。
- **逐屏落地**（同一天续做；除末尾「故事设计改版」一条外均为视觉层，业务逻辑与接口零改动）：
  我的作品（去书脊、卡片收紧、示例与致谢降权成行）· 写作台（工具条一行、三行提示条收成一行胶囊、正文 720px 居中纸页）·
  作品总览（四张居中大数字卡 → 一条摘要带 + 最近更新行列表）· 日志（一条一卡 → 单卡密排表，单条 69px → 35px）·
  故事设计（分类删除按钮改为悬停出现、计数右对齐、页签去 emoji）· 故事状态与工具（7 个页签 → 左侧二级导航）·
  共享资料（17 个分类标签 → 左侧分类栏；资料行常态只留「读原文」）· 借鉴与致谢（三列小卡 → 两栏卡 + 状态行）·
  一键成书（第 3 节「开始」并入常驻底栏；向导步骤改左侧竖排步骤栏）· AI 创作（描述框全宽）、运行追踪（空态成卡、历史行式）。
- **故事设计改版（同日，非视觉层）**：设置 → 故事设计改为「左侧二级导航 + 分类列表」；新增**大纲基石**（`works.outline_json`）与**章节细纲**页（`chapters.detail_json`，`renderDetail` / `select-detail-chapter` 派发），细纲可一键 **AI 填充**（`aiFillChapterDetail` → `runHarnessFromMessages`，fast 档模型，**真实付费调用**）。结构性 CSS 落在 `styles.css`（净增约 180 行：`.story-bible` / `.bible-nav*` / `.detail-*`），`paper-theme.css` 里只有令牌与少量外壳选择器。两列均为 `NOT NULL DEFAULT ''`，存量作品 / 章节按「尚未填写」处理，读路径用缺字段兜底，无需回填。
- **测试预期同步**：`LIB-1` 里两条写死旧文案的断言（`📎 资料库`、`设定（1）`）随设计更新为 `共享资料`、`>设定<` / `>风格<`，覆盖范围不变、无跳过的断言。
- **未做**：一键成书「运行中」屏（只在实际运行记录存在时渲染，未发起真实付费运行，因此无真机证据）；`app.js` 里仍有零散 emoji 位于低频位置本次清理。
- **表情符号清理（同日收尾）**：`public/*.js` 共 11 个文件、354 个 emoji/符号字符被移除；保留功能性符号（✕ 关闭、✓ ● ■ 录制态、← 返回、↗ 外链）。同一处 `⌘` 修饰键被误删后改成 `Ctrl K`（Windows 上的正确提示）。`frontend-test.mjs` 中 3 条把 emoji 写进预期串的断言（P-BP-2 / T6-4 / T7-11）同步为纯文本，**没有跳过或删除任何断言**。
- **键盘可达性**：全局补 `:focus-visible` 焦点环（主色 2px），编辑器正文用内侧环避免被容器裁掉；实测连按 Tab 走 14 个可聚焦元素，**14/14 都有可见焦点环**。
- **真机跑通一键成书（授权 2 元，实际 ¥0.0428）**：为验证「运行中」界面，在示例作品《雾都缝匠》(work 9) 上跑了一章（第五章 未寄出的信，原为空章）——范围 5–5、关闭覆盖 / 自动修复 / 审稿、调用上限 8、预算 2 元。结果：`run-b206b03ae15a` 状态 `EXPORT_READY`，提交 1 章 3,157 字，**3 次调用全部成功**，19,288 tokens（prompt 15,022 / completion 4,266 / reasoning 803），**实际费用 ¥0.0428**，`unknown_cost_calls=0`。质检结论「1 章有残留问题」、未解决问题 2 条如实显示。
  - 证据：`design/evidence/2026-12-08-run/run-3.png`（进度 33%、阶段时间线、门禁四行、用量与费用）、`run-final.png`（成书完成摘要）。
  - **副作用**：示例作品《雾都缝匠》第五章现在有正文了（原本为空）。演示数据可随时「重新导入」覆盖回初始状态。
- **「运行中」三栏改造并真机验证**：`renderRun` 由单列卡片堆改为三栏（左 300px 概览 + 竖排阶段时间线 / 中 事件日志 / 右 340px 门禁与用量），右栏六个指标改两列并给数字禁断行，事件日志默认展开。真机实测 `grid-template-columns = 300px 480px 340px`，六个指标全部单行（h=28），事件列表展开 260px。
  - 验证用了两个一次性作品（#53「UI 验证临时作品」、#54「UI 验证临时作品2」），各写 1 章；三次运行合计 **¥0.089177**（0.042842 + 0.041478 + 0.004857，授权 2 元内）。
  - 证据：`design/evidence/2026-12-08-run/run4-grid.png`（三栏 + 展开的事件日志）、`run2-grid-2.png`（改造前对比）。

---

### 🧭 2026-12-07 独立复审修复轮 · 26 项审查发现

> 基线：`Experimental-Version-v1.0` / HEAD `cac8f06` / v1.2.7 的当前工作树。
> 只修复审查确认的问题；**未提交、未推送、未改 schema、未加依赖**。
> 逐项结论与证据见 [anti-drift-test-report.md](anti-drift-test-report.md) 与最终交付报告。
> **索引状态**：全部意图文件已 stage（223 项：144 删除 + 59 修改 + 20 新增），未提交；
> 用 `git checkout-index` 物化的干净索引树启动验证 READY 200（42 迁移）。

#### 一、处理结果

- **已彻底修复 22 项**：P1-01…P1-05；P2-01…P2-05、P2-07…P2-10；P3-01、P3-02、P3-04、P3-05、P3-06、P3-08、P3-09、P3-10。
- **部分修复 2 项**：
  P1-06（代码修复完成；"223 项已 stage、未提交"这一流程项仍开放——本轮未获提交授权，暂存不等于已交付）；
  P2-06（竞态已修；旧客户端 409 是服务端复验闸的既定安全语义，不新增绕过开关）。
- **暂缓 2 项**：P3-03（`prerequisite_event_ids` 只有列、缺产品语义）；
  P3-07（崩溃后自动补跑 AI 复审会引入未预期付费）。
- **未发现误报**。
- **独立复审补充（N1–N6，均已修复）**：N1 前端 409 自证绕过复验闸；N2 非时态
  `story_state` 契约仍可能被 cap 截断；N3 手工路径对损坏契约 fail-open；N4 OpenViking
  非章节删除会被在途全量写复活；N5 OV 测试的哈希失效断言恒真；N6 文档未更新暂存状态。
  N7（干净环境 3 个 quality-auditor 测试依赖本机 DSH profile 已安装插件）在 R2 轮修复，见 §五。

#### 二、主要行为变化

1. 手工写作必达条目装不下（区块 >12,000 / 条目 >40 / 契约单条 >600 / 空条目）→
   **409 `MANDATORY_CONTEXT_INCOMPLETE`**，不再截断后继续生成；active 契约原始 JSON 损坏
   也走同一 409（不再被 safeParse 折成"0 条必达"）。
2. OCB 宿主不再构造 `mandatory` 层（`omitMandatoryLayer`）：必达区块只由引擎发一份。
3. **时态** `story_state` 的本章契约移到层头；**非时态** `story_state` 超 cap 时把契约摘到层头
   （正常长度保持原带序）；人物弧块 prepend。
4. OpenViking 章节删除会删远端文件（立即 + 同步后 tombstone）；所有单文件防抖变更先
   `gate.drain` 在途全量写，非章节删除/关系变更不会再被旧快照复活；全量同步按内容哈希差量写；
   退出冲刷覆盖章节合并队列。
5. 覆盖已有正文时先认提交回执，不再重新生成并撞 `IDEMPOTENCY_CONFLICT`。
6. 状态提案 item 级非法（空对象/空 summary/未知 kind 等）→ `STATE_PROPOSAL_INVALID`。
7. 风格例外码改为**双向集合相等**；复验回执 await；合并遇 409 仅在
   `verifiedContentHash === candidateHash`（这一版候选确实复验过）时补发回执并重试，
   未复验候选不得由前端自证通过。
8. 共享提示词/判据删除作品专有人名「岳宸炎把」；惯性词改由 `run.plan.style.tic_words` 配置。
9. `start-novel-studio.cmd` 不再强制关闭 OpenViking（与 `npm start` 一致）。
10. CI 离线门禁设 `NOVELSTUDIO_CI_RETRY=0`：首轮失败即红；真实库哨兵同时检查 WAL/SHM。

#### 三、最终验证（本轮实测）

| 命令 | 结果 |
|---|---|
| `node scripts/test-one-click-book-ai.mjs` | 45/45，exit 0 |
| `node scripts/test-one-click-book-ai-http.mjs` | 20/20，exit 0 |
| `NOVELSTUDIO_CI_RETRY=0 node scripts/ci-offline-checks.mjs` | **79/81**（本轮最后一次全量，exit 1）：OV 召回来源边界、导入安全隔离各失败 1 次；二者单跑均通过，干净树全量中这两条也通过（见 §四抖动） |
| `node scripts/test-temporal-refactor.mjs` | 15/15 子套件，exit 0 |
| `node frontend-test.mjs` | `=== ALL PASS ===`，exit 0（含 P2-06a/b 两条新断言） |
| `node .p1-baseline/test-assembler.mjs` | 102/102，exit 0（含非时态契约优先级 3 条） |
| `node .p1-baseline/test-openviking-sync.mjs` | 26/26，exit 0（含非章节资源与同 id 重建） |
| `node .p1-baseline/verify-phase-map.mjs` | exit 0 |
| `node .p1-baseline/check-utf8.mjs` | 1,895 个文本文件，非法 0，exit 0 |
| `git diff --check` / `git diff --cached --check` | exit 0 |
| **干净索引树**（`git checkout-index` 物化） | 启动 READY 200（42 迁移）；完整离线套件 **78/81**，3 个 quality-auditor 插件安装依赖失败（N7，环境前提；产品路径与新增测试均通过） |

未跑：`verify-all`（需活实例/外部 dsh）、真实 LLM、真实 OpenViking、真实作者库迁移——未跑 ≠ 通过。

#### 四、残余风险

- P04/P05 套件曾有 1 次首轮失败、重跑通过；关闭 CI 重试后若再抖动会直接红，应按端口/子进程竞态隔离，
  不得恢复静默重试。
- 2026-12-07 最后一次工作树全量 79/81：OV 召回来源边界、导入安全隔离各失败 1 次；二者单跑均通过，
  干净树全量中这两条也通过。属于套件顺序/端口/临时目录抖动，不是本轮产品回归；但再次证明
  “全量绿”不是稳定保证，CI 红时先看具体失败再判断。
- OpenViking 删除/差量/`drain` 顺序只在 fake client 上验证，真实服务行为未实测。
- **N7 已在 R2 轮修复**：3 个 quality-auditor 测试改为自带临时 profile（用产品自己的安装器
  自证，不依赖本机、不 SKIP）；同时修掉"Windows 普通账户只能建 junction，而 `fs.realpathSync`
  不解析 junction → 安装后 `ready` 恒 false"的判定缺陷。仍**未提交**。
- **N6 已修**：文档已更新为“全部意图文件已 stage、未提交”；干净索引树启动验证已完成。

#### 五、R2 复核修复（2026-12-07 第二轮）

> 独立复审提出 6 项 R2 发现；本轮逐项独立验证后全部修复。仍然**未提交、未推送**，
> 本轮改动以**未暂存**形式留在工作树（与已 stage 的 223 项分开）。

| 编号 | 问题 | 本轮修复 | 证据 |
|---|---|---|---|
| R2-01 | 干净环境 CI 固定红：3 个 quality-auditor 测试假设本机 `~/.dsh` profile 已装插件 | 测试自带临时 HOME + 产品安装器自证；PV-04 改用合成状态；CT-13 改判"dry-run 前后 profile 逐字节不变、ready 不变"；新增 PV-06（干净 profile 安装后 ready=true） | 空 HOME：provision **6/6**、contracts **22/22**、e2e **6/6**，均 exit 0 |
| R2-01b | 修复过程中新发现：Windows 默认账户只能建 junction，`fs.realpathSync` 不解析 junction → 安装后 `link_ok:false`、`ready` 恒 false（界面永远提示未安装） | `ai/quality-auditor/provision.mjs` 改用 `realpathSync.native` 解析链接（失败回退） | 修复前临时 profile `ready:false`；修复后 `ready:true`（PV-06 钉住） |
| R2-02 | retry=0 全量套件 B14b 间歇连接重置 | 根因是"丢弃请求体"用**固定 5s 总时限**：客户端仍在上传时提前 413+关连接，挂起写与连接拆除相撞。改为"空闲 5s（收到数据即重置）+ 绝对 60s"；已完整 drain 到 `end` 时不再强制 `Connection: close` | 慢速上传复现：旧实现 4 次里 1 次 `ECONNRESET`；新实现 4/4 明确 413。新增 B14c（响应不得早于客户端发完最后一块）：旧代码单跑 **31/32**，新代码 **32/32** |
| R2-03 | 退出冲刷漏两条路径：`/api/shutdown` 绕过 onExit；flush 不等已启动的合并同步 | 抽出 `flushBeforeExit` 供 SIGTERM/SIGINT 与关闭路由共用（15s 上限）；`runningWorkSyncs` 登记在跑任务并在 flush 中等待 | OV 同步新增 §9/§10：旧代码同一测试 **4 条红**，新代码 **43/43**（§10 是关闭路由端到端：15s 防抖窗口内的章节在退出前写入本地 OV stub） |
| R2-04 | 文档口径不一致 | 统一 22/2/2（P1-06 计为部分）；phase-map 数字改 **119,288**；修正"server.js slice(0,26000)"过期注释（手工路径已移除；OCB 仍保留，必达区块在其外） | 仅文档/注释；`verify-phase-map` exit 0 |
| R2-05 | 章节"立即删除"可被在途旧同步写回（窗口内仍可召回已删正文） | `syncWorkFull` 逐条写前跳过已进 tombstone 的 URI，并回报 `tombstoned` | OV 同步 §8：旧代码"远端存在=true / 删除后仍写 1 次"；新代码 0 次 |
| R2-06 | 复验回执未校验 verdict | 写入只接受 `VERIFIED_CANDIDATE`（400 + `REVISION_RECEIPT_VERDICT_INVALID`）；消费侧同样要求 | HTTP E19：坏 verdict **400** → adopt 仍 **409** → 合法回执 **200**；旧代码坏 verdict 直接 200 并让 adopt 通过 |

**全量结果（空 HOME、retry=0）**：**81/81，exit 0**。
**负向对照（证明新断言不是恒真）**：把本轮新增测试拷到"修复前的索引树"上跑，
OV 同步 43 条红 4 条（恰为 R2-03/R2-05 的窗口/等待断言）；导入安全 32 条红 1 条（B14c）；
HTTP E19 的坏 verdict 断言红。

---

### 🧭 2026-12-06 文档收口轮 · 删除清单与回滚

> 目的：公开仓库只保留当前文档与入口；各轮历史报告、作者任务书与审计底稿不再随仓库分发（git 历史保留）。

#### 一、删除了什么（148 个文件，约 3.64 MB）

- 根目录 35 个任务文件：29 份任务书/方案稿/提示词 md + 2 张流程图 PNG（其中已跟踪 31 个）+ 4 个未跟踪任务文件。
- `docs/` 顶层 84 个：81 份历史报告（pre-refactor / P0–P6 / v1.0 / v1.2.x 各轮）+ 3 份机器账本（`temporal-refactor-progress.json` / `enhancement-progress.json` / `post-implementation-results.json`）。
- 旧轮证据目录：`docs/narrative-repair-116/`（9）、`docs/review-closure-116/`（15）。
- 历史审计与修复记录：`.audit-2026/`（4）、`docs/one-click-book/audit-fixes-20261025.md`。
- 保留：23 份当前文档 + `docs/nsdsh/`、`docs/one-click-book/`、`docs/narrative-repair/`、`docs/review-closure-118/`（后两者被脚本按路径引用）。

#### 二、入口文档

- `README.md` / `README.zh-CN.md` 重写：结构对齐、事实校正（18 层 = 14 基础 + 4 门控；DOCX/EPUB 必出、PDF 依赖 Edge；零 npm 依赖；监听 `127.0.0.1:3737`）。
- `docs/README.md` 重写为列表式索引；本文件头部说明改为"版本与改造轮记录集中在本文件"。

#### 三、连带修复

- 指向已删文件的链接全部降级为纯文本；全仓已跟踪 Markdown 的相对链接断链 **17 → 0**。
- `.p1-baseline/verify-phase-map.mjs`：移除 44 条指向已删文件的 evidence；14 份基线内、原本无阶段认领的旧文档补进 SE9；空 evidence 阶段在生成文档里显示归档说明。
- `.gitignore` 清理三条已无对应文件的规则；`CONTRIBUTING.md` / `AGENTS.md` 补"历史报告与任务书不入库"约定。

#### 四、验证

- `node .p1-baseline/verify-phase-map.mjs`：exit 0（阶段映射核对通过）。
- `node .p1-baseline/check-utf8.mjs`：扫描 7041 个文本文件，非法 UTF-8 0 个、缺 BOM 的 .ps1 0 个，exit 0。
- `node scripts/ci-offline-checks.mjs`（`npm test`）：通过 **80 / 未通过 0**，exit 0，零计费。
- 链接检查：已跟踪 Markdown 89 份，断链 0。
- 未跑 `node .p1-baseline/verify-all.mjs`（需要活实例与外部 dsh checkout，跳过不等于通过）。

#### 五、怎么回滚

- 已跟踪文件（144 个）：本方案未提交；`git reset` 清掉暂存的删除后，用 `git checkout HEAD -- <路径>` 逐文件取回；若已提交则 `git revert` 本次提交。
- 未跟踪的 4 份任务文件（`DSH_AGENT_Novel_Studio_Anti_Drift.md`、`修复.md`、`修改方案.md`、`novel-studio-dsh-optimization-plan.md`）：从未入库，且按作者要求未保留备份——**不可恢复**。

---

### 🧭 2026-12-06 改造轮 · 变更清单与回滚手册

> 基线：分支 `Experimental-Version-v1.0`，HEAD `cac8f068c91070bb4d595d04cf428ef729c889e7`（v1.2.7）。
> 本轮改动**都在工作树**（未提交）。回滚快照：`C:\Users\a1941\Desktop\DeepSeek\_backup-novel-fix-20261206-142511\`
> （10 个文件原样 + 427 KB 工作树 patch）、迁移前整库快照 `novel-studio-pre-migration-155814.db`（490 MB，15:58）。

#### 一、改了什么

| 区域 | 文件 | 改动 |
|---|---|---|
| 外壳内嵌 | `Mywork/shell/scenarios/novel.json`、`scripts/start-novel.vbs`、`renderer/renderers.js` | `autoStart:false` + 就绪探测/自动重挂 + 日志落盘 + 防双启 + 按钮防抖 |
| 数据 | `db.js` | 新表 `plotline_events`、`character_arcs`；`story_events.prerequisite_event_ids`（m042） |
| 预算 | `ai/context/layers.mjs`、`assembler.mjs` | 门控层 `cond→flex`+floor、`FLEX_ORDER` 前置、`computeFloor(enabledGated)`、`totalBudgetOf()` 回落 19000/22000 |
| 预检 | `ai/continuity-guard.mjs` | 抽 `computePlotlineHealth`（断线/交汇/未登记收束） |
| 伏笔 | `ai/story-state/store.mjs`、`foreshadow.mjs` | `touch_count`/`reinforce_count` 生产者，`advanced`/`reinforced` 可达 |
| 端点 | `server.js` | `plotline_event(s)`、`plotline_events/backfill`、`plotline_health`、`character_arc(s)`、`chapter_contract/impact` + 保存作废下游、`revision/verified` 回执 + adopt 复验闸、必达条目接手工写作、`perspective_mode` 信封 |
| 界面 | `public/app.js`、`revision-closure.js` | 剧情线体检 + 回填、人物弧弹层、复验回执上报 |
| 隔离 | `scripts/ci-offline-checks.mjs` | 哨兵 `NOVELSTUDIO_DATA_DIR` + 真实库前后比对；活实例只告警 |
| 稳定性 | `.p1-baseline/test-1020..1023`、`test-1018-startup-readiness.mjs`、`scripts/quality-auditor/harness.mjs` | 只上调就绪等待/子进程超时，不改断言 |
| 启动 | `package.json` | `start` 先探测 `node:sqlite`，旧版 Node 给人话报错 |
| 契约/文档 | `docs/host-contract.*`、`context-contract.md`、`新手入门.md`、`.p1-baseline/README.md` | 契约 1.22.0→1.23.0；预算口径；4 处文档漂移；用例数 55→87 |

#### 二、已部署状态

- 服务 `127.0.0.1:3737`，`ready=true`；迁移 41→**42**，新表/列已建，旧表行数未变（`works 3 / chapters 59 / story_events 743`）。
- `plotline_events` 已回填 **743** 行（work 9=8、work 18=735，全 `beat`），重复执行幂等。
- 真实库现状：`chapter_contracts 0`、`story_chapter_bindings 221`（空 ref 未被误伤）、`story_validations 0`、`character_arcs 0`。

#### 三、验证

最终全量：CI **80/80**、叙事 20 套件、前端 ALL PASS、阶段映射 ✓、UTF-8 0 非法。迁移幂等 25/25、装配器 92/92、预检 83/83、伏笔 34/34、契约 32/32。离线测试期间真实库 `mtime/size` 未变。

#### 四、怎么回滚

1. **单文件**：从快照目录按原相对路径拷回（如 `Copy-Item "$bk\novel-studio\server.js" . -Force`）。
2. **整轮代码**：**不要**反向 apply `worktree.patch`（里面是改动前的历史改动，会重复）。正确做法是按第 1 条逐文件恢复；`git checkout` 会连本轮之前那 20 个未提交改动一起抹掉。
3. **回填数据**：`DELETE FROM plotline_events;`。
4. **整库**：停服务后用 `novel-studio-pre-migration-155814.db` 覆盖 `data/novel.db`（覆盖前先再备份当前库）。不建议 `DROP TABLE/COLUMN`——本项目纪律是只增不减。
5. **外壳**：从快照恢复 `renderers.js` / `start-novel.vbs`，面板点 ⟳ 即生效；服务被带走就双击 `start-novel.vbs`。

#### 五、已知边界

① `chapter_contracts=0` → M6 影响传播目前空转；② 回填只补 `beat`，交汇仍为 0，需手动多挂；③ `perspective` 默认 `author`，只加了可见性与硬规则，未强制过滤；④ 重套件偶发「实例未就绪」（不同轮次落在不同检查，单独重跑均通过），建议给 CI 加“失败项重跑一次”；⑤ 新 UI 未在真实浏览器点击过。

#### 六、第二轮补充（2026-12-06 晚）

- **CI 失败重跑**：`scripts/ci-offline-checks.mjs` 首次非零自动重跑一次；重跑通过会标 `⚠ 重跑后通过（首次失败）` 并在汇总单列，`NOVELSTUDIO_CI_RETRY=0` 可关。只重跑、不改断言。
- **M12 双源可见化**：`ai/context/assembler.mjs` 的 `renderOutlinePlotline` 在「时态状态摘要 ≠ 作者摘要」时行尾标注「作者摘要与已确认状态不一致，以状态为准」；相同或任一为空不加字（装配器断言 94/94）。
- **M13 试点**：新增 `server/routes/plotline-routes.mjs`，把本轮新增的 7 个剧情线/人物弧端点从 `server.js` 抽成 `createPlotlineRoutes(deps) → handle(ctx)` 依赖注入模块；旧端点一行未动。期间发现并修掉两处：① 模块内联了阈值归一（已改回 `resolvePlotlineStallThreshold` 单点）；② 预检测试的接线断言只看 `server.js`（已改为同时检查委派与模块，比原来更严）。
- **phase-map**：新增阶段 `R12` 认领 `server/routes/`，`--write` 重新生成 `docs/phase-map.md`。
- **剧情线多线关联界面**：体检弹层里每条剧情线行加「🔗 关联事件」——列出当前关联（摘要/role/删除），可把同一事件挂到第二条线（start/beat/turn/resolve 四档），并提示「同一事件挂第二条线 → 交汇 +1；resolve 用于登记收束」。隔离实例实测：挂第一条线 interwoven=0，挂第二条线 interwoven=1。
- **README 同步**：中英功能表补「剧情线体检」「人物弧里程碑」两行；上下文层数「14 层」更正为「18 层（14 基础 + 4 门控）」。
- **M12 界面补充**：`plotline_health` 追加 `divergence` / `divergence_note`（只在作者摘要与已确认状态摘要都非空且不相等时入列，各截 120 字）；体检弹层加第四组「⚖ 摘要与已确认状态不一致（N）」，注明「上下文以已确认为准」；时态未启用给 note。真实库对照：work 18（已开时态）`divergence=0` 且无 note（唯一 commit 无已确认剧情线摘要，属数据事实），work 9/50 返回「该作品未开启时态故事状态引擎」。
- 验证：全量 CI **80/80**、叙事 20 套件、前端 ALL PASS、映射 ✓、UTF-8 0 非法。
  本轮实测**重跑机制生效 1 次**：`共享资料库导入链` 首跑失败、重跑通过，汇总里如实标注。

---

### ⚡ 一键成书 · AI 托管（autopilot，随 1.2.7 正式版发布）

> 与 **v1.2.7 的离线确定性一键成书**并存，不替换、不改变旧状态机与旧端点。
> 本条目记录**已写入并跑过验证**的事实。真实 Harness 联调已按作者授权（≤2 元）执行一次；
> 真实直连计费已执行两轮（各 3 章全部完成，累计 ¥0.256802），结果见
> [v1.2.7 正式版实测证据](#-v127-正式版2026-10-25-起草--2026-11-23-转正)。

#### 复审修复（2026-11-15 第二轮）

- **新端点被旧路由器二次处理**：`sendJSON` 返回 undefined 导致同一请求写两次响应
  （日志 `Cannot write headers after they are sent`）。服务端改为按 `headersSent/writableEnded` 判定，
  E2E 增加"无 double-send"断言。
- **费用未知的接受位丢失**：`normalizeAutomation` 未保留 `accept_unpriced`，导致 Harness/未定价模型
  在付费调用前被 `COST_UNVERIFIABLE` 误拦。已保留该字段，并让 consent hash 不包含它
  （它是确认页追加的风险接受，不是范围扩张）。
- **已有作品可绕过预检**：`confirm` 现在强制要求 `preflight.scanned_at`，否则
  `409 PREFLIGHT_REQUIRED`（E2E 已覆盖）。
- **授权 hash 增加估算章节数**：防止估算后偷改"跳过/章节范围"。
- **提案幂等与护栏**：恢复重跑不再重复创建同 dedup_key 的事件提案/同 note 的记忆提案；
  `settleProposals` 返回 `guard_failed` 时运行 `BLOCKED`，不再当成功。
- **导出前重跑红线扫描**（阈值 ≥3 拒绝），导出门禁证据写入 manifest；
  一个格式都没产出时 `EXPORT_EMPTY`，不写 COMPLETED。
- **草稿收口**：章节提交时把本章本次运行的所有草稿（含修复中间稿）标记为已应用。
- **预算预占按 `max_tokens` 上界**，避免只按输入字符估算而低估长文成本。
- **Harness 无本地配置也可用**：显式选择 `harness` 且 dsh 可用时允许无 `api_configs`/路由；
  预检的 `ai.route`/`ai.configs` 对 Harness 改为 PASS/WARNING，不再误报 BLOCK。
- 导出 manifest 记录 `work_title`、门禁证据；既有作品的大纲候选只补大纲，不再清空已有章节标题。
- **旧离线流水线 `committed` 去重**：两段式导出/续跑重入 COMMIT 时原本会重复追加，
  导致进度显示 8/4；现在按章节 id 去重，并在 `scripts/test-one-click-book.mjs` 加断言。

新增能力：

- **独立全屏界面**（侧栏 `⚡ 一键成书`）：8 步向导、作品选择与统计、AI 通道选择、预检/补齐、
  费用估算与最终确认、真实进度与阶段时间线、事件日志、暂停/恢复/取消/重试、完成页预览与导出。
- **正式作品绑定**：`run_id ↔ work_id ↔ chapter_id ↔ config_id ↔ channel ↔ idempotency_key`；
  正文写入正式 `chapters` 并保留历史版本，不使用 `book-project/` 假成品。
- **复用现有 AI 写作链路**：`buildNovelContext` / `callAIStream` / `analyzeChapter` 同源的
  红线与连续性判据 / 提案 settle / 章节版本原语；前端不拼上下文或 prompt。
- **服务端 8 张附加表**：`ocb_wizard_sessions / ocb_runs / ocb_steps / ocb_events / ocb_usage /
  ocb_decisions / ocb_pricing / ocb_exports`（`ai/one-click-book/autopilot/schema.mjs` 单点 DDL）。
- **预算与用量**：整数微元计费、版本化价格表、真实 usage 优先；usage/价格缺失显示 unknown（不当 0）；
  预算与 API 次数上限硬生效；失败重试计入账本。
- **执行与恢复**：逐章 `CONTEXT → BLUEPRINT → PROSE → REDLINE → CONTINUITY → QUALITY →
  BOUNDED_REPAIR → STATE_PROPOSALS → COMMIT`；断点落 `ocb_steps`，服务重启自动恢复在途 run；
  `active_work_id` 部分唯一索引保证同作品互斥。
- **SSE**：`GET /api/one-click-book/runs/:id/events`（Last-Event-ID、心跳、终态收尾、轮询降级），
  事件不含 API Key / 完整 prompt / `reasoning_content`。
- **导出门禁**：只导出已提交章节；逐章 hash、密钥扫描、连续性硬冲突、格式魔数；PDF 不可用时
  如实登记 `unsupported`（新增环境开关 `NOVELSTUDIO_DISABLE_PDF=1`，语义等同"本机无 Edge"）。

验证（零计费）：

- `scripts/test-one-click-book-ai.mjs`：23 条（价格/账本/向导/引擎/预算/恢复）。
- `scripts/test-one-click-book-ai-http.mjs`：17 条（隔离实例 + 本机 fake provider：向导/逐章/SSE/用量/导出/安全）。
- `scripts/test-one-click-book.mjs`：34 条（旧离线流水线不回归；PDF 在受限 shell 下按不支持分支验证）。

---

### 🚀 v1.2.7 正式版（2026-10-25 起草 · 2026-11-23 转正）

> ✅ **状态声明**：本版是 **1.2.7 正式版**。10-25 的草稿标的是「只实现，未测试」；此后补齐了真实模型付费调用
> 与真实浏览器逐项点验——两轮「一键成书」真人点击跑通全流程并产出可读成书（证据见本节末尾），
> 期间修掉 3 处阻断错误。仍未做的验收在文末如实列出，不做隐性承诺。

从 **v1.2.6 增量升级**，不回退任何既有能力；数据与 API 兼容，无需迁移。

#### ✨ 一键成书（离线确定性流水线 + 增强层）

- **DOCX / EPUB 零依赖导出**：不引入任何 npm 包，自行生成容器与正文。
- **PDF 导出**：复用本机 Edge 打印，不额外安装排版引擎。
- **本地目录发布（hash 绑定）**：产物与内容哈希绑定，产物被改动或重新生成后可识别。
- **多书工作区**：同一工作区并行管理多部作品。
- **增强层与证据链**：离线确定性成书流水线 + 增强层 + 阶段门禁与证据链。
- **变异门禁**：`reports/quality-gates-mutation.json` 记 12 个变异体 **12/12 killed**（score 1.0，pass）。
  其中一轮修掉了「假绿」——早期报告把 `ERR_UNSUPPORTED_ESM_URL_SCHEME` 这类加载失败也算成 KILLED，
  现在探测错误单独计 `probe_errors`，加载失败不再冒充"断言杀死了变异"；变异目标也从 `core.mjs`
  扩大到 `{core,egress,attest,books,job}.mjs`。

#### 🛡️ 宿主层出口隔离

- **出口隔离（deny-by-default）**：插件守卫 + 进程 sandbox；一键成书补齐 egress 出口守卫 +
  Ed25519 证据锚与 git 仓库锚（AC-21…AC-24）。

#### 🧩 合并保护与审稿闭环

- **P0 合并保护**：`/novel/adopt` 带基线哈希时在事务内比对，冲突 409 `REVISION_BASE_STALE`；
  明确覆盖需 `force_ack + base_conflict` 且仍比对确认时刻基线；旧结论不给新候选背书。
- **清单去重**：同义改写的额外 issues 行按逐字前缀或 2-gram 覆盖率去重；无证据项置灰不勾选，闸门不放宽。
- **复审判据三改**：无关反例（主语/谓词/范围分层）、改错位置（`UNRELATED_CHANGE`）、多条件半修（逐条求值）。
- **部分修复入口**：`PARTIAL` 项可进入有界定向复修。

#### 🧪 打包时的零计费检查（2026-10-25，**不是**验收结论）

| 检查 | 本轮结果 |
| --- | --- |
| `node scripts/ci-offline-checks.mjs` | 通过 80 / 未通过 0 |
| `node scripts/test-narrative-repair.mjs` | 20 / 20 套件 |
| `node frontend-test.mjs` | ALL PASS（687 条） |
| `node .p1-baseline/verify-phase-map.mjs` | 通过（改动全部有归属） |
| `node .p1-baseline/check-utf8.mjs` | 非法 UTF-8 0 个 |

#### 🧾 正式版实测证据（2026-11-23）

零计费复跑：

- `node scripts/ci-offline-checks.mjs`：**通过 79 / 未通过 1**。唯一红项是 `P04 B 缺 Host 403`——
  本机回环上该请求得到 `ECONNRESET` 而不是 403；已在**未改动**的 HEAD 干净工作树复现，
  属本机 loopback 行为（同一台机器上既有「回环 RST 抖动」记录），不是本版代码回归。
- 一键成书两条套件：`test-one-click-book-ai.mjs` 24/24、`test-one-click-book-ai-http.mjs` 17/17。
- `verify-phase-map.mjs` 通过（新文件全部有阶段归属）；`check-utf8.mjs` 非法 0 个。

真实模型付费调用 + 真实浏览器点验（两轮，UI 逐项操作，预算上限 2 元/轮）：

| 轮次 | run | 章数 / 字数 | 实际费用 | 导出 |
| --- | --- | --- | --- | --- |
| 第一轮 | `run-36cfeda8ed60` | 3 章 / 5681 字（2080·1824·1777） | ¥0.131705 | md / txt / docx / epub |
| 终稿 | `run-16ec1b258e5f` | 3 章 / 8835 字（2804·3053·2978） | ¥0.125097 | md / txt / docx / epub + hash 绑定清单 |

- 两轮累计 ¥0.256802；产物在 `book-project/ai-runs/`，含 `export-manifest.json`。
- 每章均通过 `QUALITY_CHECK`（无 major / critical）；残留只有 minor（篇幅超出目标、2 处 AI 腔词命中）。
- 跑通期间修掉 3 处阻断错误：预检空对象被判成有效预检（新建作品点「最终确认」必崩）、
  蓝图 JSON 被思考 token 吃满 `max_tokens` 截断（`BLUEPRINT_INVALID`）、正文同理空返回（`EMPTY_PROSE`）。

**未做**：Windows 以外平台验证、长时间连写稳定性、EPUB/DOCX 成品在主流阅读器里的逐项验收、
无 Edge 环境下的 PDF 替代排版路径。

---

### 🧭 v1.2.7 追加（未发布 · 2026-10-23 · 本轮复审判据：无关反例 / 改错位置 / 多条件半修）

现场（活库 `chapter_reviews#32`）：9 条 finding 全缺 `kind/suggested_action/reading_cost` → 全部降级
`hypothesis`、`auto_eligible=0`；报告同时给出两条「优点需加限定」，反例却分别是
「他左前方一个中年男人一直在打电话…」与「…从正门一直拖到马路牙子。」——两处都只因一个字面「一直」成立。

- **无关反例不再当证据**（`ai/editing/narrative-review.mjs`）：解释性只认因果/说明连接词（去掉 `一直/从小就`）；
  心理句必须带心理动词，且剥掉引号里的台词；优点族改为「否定词 + 8 字内 + 那一类」；
  `only_once` 反例必须与优点共享话题。限定建议带 `support_relation=contradicts`，被筛掉的进
  `suppressed_qualifications`（`irrelevant|unknown` + 理由），界面单列「反例候选未确认关联（非结论）」。
  活库只读重算：2 条无关反例 → 0 条限定建议 + 2 条留痕；`他从小觉得…` 这类真反例仍命中。
- **改错位置成为独立维度**（`public/revision-semantic-verifier.js` / `revision-finalize.js` / `review-workspace.js`）：
  新增 `target_verdict = NO_EDIT | ON_TARGET | WRONG_TARGET | UNPROVEN`，随行落库并在工作区显示
  「改错位置（未通过）」。**不改** `final_status` 五值枚举：`WRONG_TARGET` 表达为
  `UNRESOLVED + reason_code=UNRELATED_CHANGE + target_verdict=WRONG_TARGET`，回执与既有套件不漂移。
- **多子条件只做一半 ⇒ PARTIAL**：硬失败**只来自声明的子条件**、至少一个子条件 PASS、且确有真实改动时落
  `PARTIAL`（未通过项进 `unresolved_conditions`）；锚点仍在 / 保留项丢失 / 越权 / 底稿变化仍是 `FAIL`。
- **审稿底本指纹落库**（作者选定 C 项）：新模块 `ai/editing/review-hash.mjs`（fnv1a32+len 与前端
  `snapshot.body_hash` 同算法 + `sha256` 强摘要）。`PUT /novel/review` 以 **被审底本** `quoteBase.text`
  计算（调用方给的值保留、不一致写 `base_hash_mismatch`）；201 回执带 `base_hash/base_sha256/来源`；
  `GET /novel/review` 对老报告**只派生不重写**（`stored/derived/missing` 三态）；
  `structureReviewReport` 的所有返回路径都透传 `base_hash/source`。现场 review#32 只读派生
  `fnv1a:a0cd1c56:4771` / `sha256:ea618411…`（与导出的 before.txt 一致）。
- **断言**：新增 `tests/narrative-repair/20-review-round-20261023.test.mjs`（A01–A37，零计费）与
  夹具 `tests/narrative-repair/fixtures/review-20261023/`；已接入 `scripts/test-narrative-repair.mjs`
  与 `scripts/ci-offline-checks.mjs`。结果：20/20 套件、`frontend-test` ALL PASS、
  `test-1019-semantic` 19/19（Y-01b 断言同步收紧）、`check-utf8` 0 非法；
  `ci-offline-checks` 51/78（27 条未通过与本轮改动前基线完全相同，为沙箱 `spawn EPERM` 等既有失败）。
- **边界**：未跑 HTTP/DB/浏览器端到端矩阵、DSH 审计真实联调与备份恢复演练（沙箱/需停写窗口）；
  `base_hash` 已实现到服务端保存/回读代码与纯函数断言，但 HTTP 真跑仍属 NOT_RUN（不声称接口已验证）；不写正式正文。详见
  [2026-10-23 核验记录](narrative-repair/2026-10-23-review-round-validation.md)。

### 🧩 v1.2.7 追加（未发布 · 2026-10-23 · 修稿选择映射断裂：清单重复项把整章精确修稿挡在门外）

现场：审稿报告有 9 条结构化 finding，但弹窗列出 18 条问题（后 9 条是同义改写的散文行），
默认全勾选 → 付费修稿前的 `assertSelectionMappable()` 直接 fail-closed
（`REVIEW_SELECTION_MISSING_FINDING`，缺失 `UNLINKED-10…18`），点一次报一次，整章无法精确修稿。

- **根因一（解析层）**：`structureReviewReport()` 给"额外 issues 行"去重时只比较"派生行是否包含这一行的
  前 20 字"。模型把同一条问题写两遍（issues 散文 + findings 结构化）时两处措辞几乎从不逐字相同，
  于是每条被接受的 finding 都多留一条 `id:''` 未链接项，清单条数翻倍。
  判据改为逐字前缀 **或 2-gram 覆盖率 ≥ 0.25**（同义改写实测 0.33–0.57、不同问题 ≤0.13；
  短行不做覆盖率判定，宁可保留也不吞掉真问题）。
- **根因二（展示层）**：未链接项也被默认勾选。现在**结构化报告里无逐字证据的问题置灰、不勾选**
  （仍显示，并说明"重新审稿生成证据或手动修改"）；没有 findings 的存量报告不置灰，
  继续走"可人工选择 + 结论上限 NEED_CONTEXT"的兼容路径。闸门本身没有放宽：
  旧选择/重试路径里若仍带无证据项，照样 fail-closed，并把 `UNLINKED-n` 翻译成作者能对上的序号。
- **断言**：`tests/narrative-repair/07-review-structure.test.mjs` E03-g/E03-g2（重复项去重、真额外问题保留）；
  `frontend-test.mjs` 34h/34h2（置灰不勾选、存量报告仍可勾选）。
- **现场复核**：用活库 review 32 的原始形状（9 条散文 issues + 9 条 findings）重跑
  `structureReviewReport` → `issues=9`、`unlinked=0`；存量报告靠展示层置灰恢复可用。

### 🛡️ v1.2.7 追加（未发布 · 2026-10-22 · P0 合并保护：普通合并不再静默覆盖）

方案与实施记录见 quality-audit-p0-merge-protection-plan-20261022.md。
现场形状（活库已复算）：修稿候选是几分钟前的整章重写，作者在差异预览之后又改过正文，点「合并到正文」时
旧实现只写一条 `review_merge_overwrite` 警告就照样整篇覆盖 —— 被覆盖的那版只在历史版本里。

- **服务端基线闸门**（`server.js` `/novel/adopt`）：带 `expected.content_hash` 的采纳在**事务内**比对实际基线，
  不一致 → `409 REVISION_BASE_STALE`，正文/历史版本/提案/投影 outbox 全都没动。
  不带基线的老客户端保持原语义（保护只在"声明了基线"时生效，不假装保护过）。
- **作者意图显式化**：`mode: normal | explicit_force`。明确覆盖要同时带 `force_ack` 与
  `base_conflict`（缺一个就 409），且仍然比对"确认那一刻"的基线（之后又变 → `REVISION_BASE_CHANGED_AGAIN`）。
  覆盖成功时回包 `forced_overwrite/base_hash_at_force/unresolved_issue_ids`，并在**同一事务内**
  写 `app_logs(kind='adopt_force_overwrite')` 审计。
- **旧结论不给新候选背书**：`candidate_hash !== verified_candidate_hash` → `409 REVISION_VERIFICATION_STALE`。
- **三个出口**（`public/app.js`）：冲突框给「查看差异 / 在当前正文上重算候选 / 明确覆盖 / 先不合并」；
  重算走新纯函数 `rebaseCandidate`（锚点逐条核对，对不上就整体失败并点名是哪条，不产出半成品），
  重算后的候选清掉验收标记并要求复验；明确覆盖是**两个框**（覆盖前那版进历史版本）。
- **判据住在可断言的地方**：`revision-closure.mergeGateOf` / `mergeAdoptPayloadOf`，前端与测试共用同一份。
- **一处新引入的坑当场修掉**：`closeModal()` 会顺手清 `pendingReviewDiff`（N6 收口），
  于是"点查看差异就再也合并不进去"——合并相关弹窗改用 `closeMergeDialog()` 显式保回候选。

证据（零计费）：`.p1-baseline/test-adopt-atomic.mjs` 68/68（新增 M0–M10）、
`frontend-test.mjs` 全 PASS（新增 MG-01–MG-10，含"普通合并被拒时一个 adopt 都不发"的真跑断言）、
`test-narrative-repair` 19/19、`ci-offline-checks` 全过、`verify-phase-map` 通过、`check-utf8` 0 非法。
阶段 0 现场冻结脚本：`.p1-baseline/p0-freeze-scene.mjs`（整库快照 + 正文/历史版本/采纳记录/审计日志导出）。
**注**：该脚本第一版用 `copyFileSync` 只复制主文件，而库是 WAL 模式 → 快照静默落后一天；
现已改为 `VACUUM INTO` 并加"导出后读回同一章自检"，另附回退演练 `.p1-baseline/p0-rollback-drill.mjs`（6/6）。

### 🔍 v1.2.7 追加（未发布 · 2026-10-22 · 独立复核误报：不相干的原文不再是"反例"）

方案 §3.1–§3.3 与 §5 的落地（见 quality-audit-p0-merge-protection-plan-20261022.md §12）。
现场形状：初审说"系统首次上线保持克制、没有急着解释自己"，复核对把它判成 DISPUTED，
理由是"前面的平头男生一直在说话"——主语不同、谓词不同、范围也不同，却被呈现成"作者判错了"。

- **反例相关性**（`ai/quality-auditor/relevance.mjs`，纯函数零计费）：共享词 ≥2 → 真反例；
  只共享 1 个 → 待人工判断；0 个 → 不相干。不相干/太弱的 DISPUTED 降级为 `ADVISORY_NEEDS_REVIEW`，
  原始结论仍保留，降级台账写入 `review_relevance_downgrade` 审计事件（主机校验与合并各记一条）。
  这一层**只降级不升级**：同义词会漏判，宁可少判一个反例，也不凭空多判一个。
- **DISPUTED 必须交反例**：契约要求 `counter_evidence`（逐字引用），缺了就是阻断级缺陷；提示词同步说明
  "反例必须与主张是同一件事"。
- **缺字段可定位**（`contracts.defectsOf`）：每条缺陷含 finding / 字段 / 期望与实际类型 / 来源 / 严重度 /
  `resolution_path`（免费补齐 / 需模型重生成 / 需作者确认）。校验摘要与台账同源（errors 逐字取自 defects），
  接口把 `defects` + `defect_summary` 一并回传，界面弹窗按行显示，并写明"结构问题不进逐项验收"。
- **逐项验收子条件**（`revision-integrity.effectiveVerdictOf`）：一条问题可带多条独立判据
  （hard/soft/context × PASS/FAIL/UNKNOWN），由固定规则合成：硬失败→FAIL、缺资料→NEED_CONTEXT、
  软条件失败→PARTIAL、状态缺失→PARTIAL、全过→PASS。模型单独给的那个词不再作数
  （`verdict_declared` 保留原判、`verdict_derived` 标明终态来自合成）；失败证据进入 `remaining_evidence`。
- **工作区**（`public/review-workspace.js` + 抽屉）：审计的 `acceptance_checks` 按 issue_id 并进问题行，
  抽屉里摘要与逐条清单都在；另新增"候选与正式正文的版本关系"三态（同一版 / 预览后更新过 / 已合并）。
- **费用口径修正 + 结清链路**：真实跑完的审计原先显示"实际 ¥0.00"（该字段从来没有写入方）→
  现在按证据分档（已知 / 未到付费阶段 / **未知**），并补上真正的写入方：提交时可带 `usage`，
  服务端按 `app_settings.audit_price_table`（`scripts/quality-auditor/set-price-table.mjs` 配置）
  折算落账；没有价目就记 `charge_unknown`、保持未知，绝不按字数猜价格。
- **界面**（`public/quality-audit-panel.js`）：终验表显示"子条件 1/2 通过（未达成：…）"与
  "模型原判 X，按子条件降为 Y"；新增缺字段台账表与相关性降级说明；`ADVISORY_NEEDS_REVIEW` 有中文标签。

证据（零计费）：新增 `scripts/quality-auditor/test-relevance.mjs`（12 条）与
`scripts/quality-auditor/test-acceptance-checks.mjs`（10 条），均已进 CI；
`test-contracts` 19/19（新增 CT-06c）、`frontend-test` 680 条全 PASS（含 QC-60…QC-63）、`test-e2e` 6/6、`verify-id-chain` 14/14。

### 🩹 v1.2.7（未发布 · 2026-10-22 · 逐项验收不再卡死）

作者报：审稿工作区停在「逐项验收」，两条判「只解决局部」之后**没有任何能继续修的路**——
AI 不再修，也没地方人工改。根因不是模型没修，而是这一档只有合并/导出/返回三条路，
而统一出口给出的下一步恰恰是 `TARGETED_REPAIR`（承诺了下一步却没有入口）。
方案与取证见 review-partial-deadlock-plan-20261022.md。

- **复修入口**（`public/review-workspace.js` + `public/app.js`）：`PARTIAL_CANDIDATE` 新增
  「只复修未通过项（N 条，一次付费调用）」；轮次用尽 / 超预算 / 费用不可核价 / 全是人处理项时
  **置灰并写清原因**。判据统一在 `revision-closure.targetedRepairOf`，按钮与执行体同一份计算。
- **剩余证据扩范围**（B1）：复验逐字指出"还在的文字"时，多给一个
  「按复验剩余证据扩到 N 处再修」——只由作者点按触发，只追加同一批 issue 的目标跨度
  （不新增问题编号、不自动放宽），旧格式（v1 计划）直接拒绝并说明。
- **接受遗留**（C1）：「接受 N 条为已知遗留」只记账（`ns_revision_accepted_leftovers:<workId>:<chapterId>`，
  绑定候选 hash），不改正文、不判通过；合并按钮仍如实写"仍有 N 条未通过"。
- **复验额度改为按候选版本计**（`verifyAllowanceOf`）：改过候选（含定向复修）自动重开一次，
  同一份候选不重复付费；合并后仍允许补跑一次（2026-10-18 的行为保留）。
- **跨段授权（B2，作者显式放开）**：详情抽屉里对未通过项可点「只本段 / 本段起 2 段 / 本段起 3 段」，
  批准后底栏出现「按已批准范围再修（N 段）」，也可撤销。硬上限：一次 ≤3 段、≤600 字，
  段落含保护区或必须保留内容一律拒绝（`wideningApprovalOf`）；授权由 Host 记录并重建计划，
  模型不能自行放宽。旧格式审稿（无结构化跨度）不支持跨段，执行时会说明要重新审稿。
- **轮次/花费跨轮累计**（`mergeRepairRounds`）：按钮可点多次时不会被"重新数轮次"绕过上限。
- **抽公共收尾**：`applyRevisionRepairAndRecheck` / `finalizeRevisionRun`，复验后的自动复修与
  手动复修共用同一份复修/复验/收尾逻辑（不再各写一套）；恢复的运行没有授权跨度时不给假入口。

证据（零计费）：新增 `tests/narrative-repair/19-partial-repair-entry.test.mjs`（V00–V26，27 条）；
`test-narrative-repair` 19/19 套件、`frontend-test` 全 PASS、`ci-offline-checks` 全 PASS、
`verify-phase-map` 通过、`check-utf8` 0 非法。

### 🚀 v1.2.6（2026-10-21 发布）

从 **v1.2.4 增量升级**（中间未单独发版的 v1.2.5 一并包含），不回退任何既有能力；数据与 API 兼容，无需迁移。
本版四组改动：**独立质量审计**（新的复核管线，不替代作者自己的审稿/修稿）、**六项审稿漏修修复**
（引文底本 + 契约字段漂移）、**审稿工作区与调度稳定性**、**AI 写作截断与质检闭环**。

### ✨ v1.2.6 新增（2026-10-21 · dsh-novel-quality-auditor：独立质量审计）

新增一条**独立复核**管线，与作者自己的审稿/修稿并存、不替代它：

- **P0 审稿身份链** `public/review-contract.js`（唯一实现）+ `ai/editing/review-contract.mjs`（ESM 转发）：
  `issue.id = finding.id = checkbox data-review-issue-id = selection/plan/patch/semantic/audit issue_id`。
  结构化报告映射不完整时 fail-closed（付费前拒绝）；旧报告惰性迁移为 `LEGACY-<id>-<n>` + `evidence_status=legacy_missing`。
- **审计账本** 三张旁路表（runs/items/events）+ `ai/quality-auditor/`：状态机白名单、一次性 token（只存 hash）、
  租约与重启恢复、预算门禁（未知费用不虚构）、盲审先冻结再开放初审、主机二次校验后合并。
- **独立插件** `harness-plugins/dsh-novel-quality-auditor/`：`novel_quality_open/read/submit/status`；
  无审计环境时返回 NOT_APPLICABLE；turn-stopping 只兜底一次；不写正文、不碰 confirmation 账本。
- **前端** `public/quality-audit-panel.js`：写作台一行状态、逐项终验表、`allDone`/`mergeAllowed` 判据。

证据（零计费）：`verify-id-chain` 13/13、`test-contracts` 14/14、插件 5 套件全过、`test-e2e` 六项/八项 6/6、
`verify-wiring` 全 PASS；真实 DSH 子进程联调需显式 opt-in（`NOVELSTUDIO_REAL_AUDIT=1`）。

### 🛠️ v1.2.6 修复（2026-10-21 · 六项审稿漏修：根因是"引文对错底本 + 契约字段漂移"）

本轮修的是**既有能力的实际接线**，不是新增一套修稿器。
作者报的"六条问题只修半个、完全漏修、改错位置、跨资料没核验"，本机数据能直接证明**上游就断了**。

- **引文核验拿错了底本** `server.js` + `ai/editing/narrative-review.mjs`：`PUT /novel/review`
  原来固定用 `htmlToPlain(chapter.content)`（**当前库里的正文**）核验引文，而审稿是对着
  `base_text`（**被审正文**）做的。两者一旦不是同一份（编辑器里有未保存改动、R08 草稿链、
  或修稿已合并回正文），每条引文都判"找不到"→ 六条 finding 全被拒收 → `findings=[]`。
  实测：`chapter_reviews#29` 的 `base_text`（3941 字）含全部引文，当前章节（3697 字）已不含
  「四行字」，于是 `counts={accepted:0,rejected:6}`。现在新增 `resolveReviewQuoteBase()`：
  **核验被审正文**，并如实回传 `quote_base.source / differs_from_chapter`。
- **契约字段漂移导致整条被丢** `ai/editing/narrative-review.mjs`：审稿提示词要的是
  `type/explanation/acceptance`，而结构层白名单要 `kind/suggested_action/rationale/reading_cost`，
  对不上就整条拒收（作者的真实报告里 6 条都吃了"缺少 kind/suggested_action/rationale/reading_cost"）。
  现在分两档：**只有引用层面的事实问题**（没有证据 / 引文对不上 / 定位歧义）才拒收；形状缺陷
  记为 `shape_defects` 并降级为待核验，**逐字证据保留**。同时把 `evidence[].role`、
  `acceptance.conditions/risk_terms/must_contain`、`problem_type`、`requires_external_context`
  透传到修稿与验收层（以前在结构层就被抹掉了）。
- **勾选编号与 finding id 对不上** `public/app.js`：勾选编号是 `issues` 的下标（1..N），finding id
  是模型给的（`R-0001`），旧实现只按 id 查表 → 有证据也当没证据。现在 id 命中优先、**位置命中**
  兜底，并过一遍 `revision-findings` 的证据契约（以前这个模块已加载但**全仓库无人调用**）。
- **"改了但没解决"识别不了** `public/revision-semantic-verifier.js`：新增
  ①按真实补丁跨度覆盖锚点的比例分档（整段改写 / 只改一部分 / 没动），只改半个问题落在
  **PARTIAL 级**而不是 PASS，也不是硬 FAIL；②补丁没落在本问题证据上 → `UNRELATED_CHANGE`；
  ③`acceptance.conditions` 逐条求值（`residual_terms_absent` / `required_action` /
  `must_contain` / `preserve_terms`），SKIP 不算 PASS；④每项返回
  `condition_results / unresolved_conditions`。
- **跨角色卡问题被当正文补丁处理**（Q05）`public/revision-findings.js` + verifier +
  `public/revision-closure.js`：`requires_external_context` 的条目不再因"没有可编辑目标"被判缺证据；
  没有只读核对结论时终态是 `EXTERNAL_CONTEXT_REQUIRED`（待核验，不是通过），有结论则是
  `NOT_APPLICABLE_WITH_EVIDENCE`（也**不是**通过）；两者都**不进** `repairTargets/planAutoRepair`，
  绝不派给正文修稿器、更不会为凑数字往正文塞对白。
- **终验/追踪/工作区**：`public/revision-finalize.js` 把子条件结果、外部资料状态落到每一行，
  并加分母完整性守卫；`public/revision-trace.js` 补 `external_context_*` 与
  `unresolved_condition_ids`（仍只放 ID/计数，不放正文）；`public/review-workspace.js` 透传
  子条件并新增 `conditionLineOf()`，详情抽屉直接显示"还差哪个条件/为什么这条不该由正文补丁处理"；
  `countsOf/summaryFormulaOf` 同时接受 `final_status` 与 `status`（只认一个会让统计**静默全 0**）。
- **审稿回执不再静默丢项**：`PUT /novel/review` 回传 `findings_accepted/rejected/shape_defects/
  quote_base`，界面在报告顶部与 toast 里说清"有几条被拒收、几条缺字段、底本是否换了"。
- **新增离线套件** `tests/narrative-repair/18-six-issue-closure.test.mjs`（N01–N36 + 4 条辅助，
  43 条）：夹具 `tests/narrative-repair/fixtures/chapter1-six-issues/` 是脱敏最小复现；
  `scripts/test-narrative-repair.mjs` 与 `scripts/ci-offline-checks.mjs` 均已登记。

**没有做的事（如实记录）**：没有新增 `AUTHOR_CONFIRMED` 状态枚举（会动 `N=P+F+U+B`、回执与
DSH 插件契约）；没有对真实模型跑一次六项修稿（那要付费，且本轮判据用离线夹具即可证明）；
真实浏览器点选六项仍需作者在页面上走一遍。

### 🛠️ v1.2.6 修复（2026-10-21 · 审稿工作区「切了没反应」+ 验收死锁 + 分析队列 UNIQUE 崩溃）

本轮只修**已经写进方案却没接通**的两处界面行为，以及作者日志里实测的调度崩溃。

- **「相关段落」和「差异」逐字相同** `public/review-workspace.js`：`visibleBlocks` 只单独处理了
  `full`，`context` 落到默认分支返回 `changedBlocks`——切标签只有按钮变亮、内容一字不差
  （方案 §8.2 要求"只显示差异 / 相关段落 / 全文"）。新增纯函数 `hitIndexesOf()`：用当前问题的
  逐字证据把段落映射出来，`context` 只给命中段；命中不到就**如实回落**成改过的段，并在对照区顶部
  写明"这条问题没有可定位的逐字证据"，不拿"改过的段"冒充"相关段落"。
- **点左侧问题中间没反应** `public/app.js`：`rw-block-N` 这个 id 自 v1.2.4 起就生成、全仓库无人
  消费。现在命中段带 `.hit`（方案 §8.2「右侧高亮全部相关证据」），选问题后滚到第一处命中；
  切筛选/切视图保留 `.rw-diff` 滚动位置（原来整页重画会把长章弹回顶部）。
- **AI 跑完既没有验收也没有合并按钮**（作者报的真实死锁）：旧格式审稿（findings 无逐字证据）下
  模型只能全给 `need_context`，这一轮复验**零结论**却照样 `semanticRuns + 1`；而 `actionsOf`
  要求 `semanticRuns < 1` 才给「跳过复验直接合并」——额度用尽 + 出口收起，界面只剩导出/返回。
  现在 ①零结论的复验**不消耗额度**并如实提示（"候选稿不变、额度未消耗"）；②「作者确认：跳过复验
  直接合并」在 `AWAITING_SEMANTIC` 下始终可用（合并档位仍写 `PERSISTED_UNVERIFIED`
  「已合并 · 未做语义复验」，不冒充通过）；③点复验前若 findings 全部没有逐字证据，先弹确认
  说清"这钱大概率换回零结论"；④`PERSISTED_UNVERIFIED` 的补验按钮改认 `reverifiedAfterMerge`
  （原来合并前验过一次就把补验也锁死，与 `runRevisionSemanticVerify` 的 postMergeRetry 口径相反）。
- **分析队列 UNIQUE 崩溃**（作者日志：`派发失败 / 分析任务失败：UNIQUE constraint failed:
  story_analysis_tasks.chapter_id, story_analysis_tasks.kind`，每 10 秒一次）
  `ai/jobs/queue-store.mjs`、`ai/jobs/dispatcher.mjs`：R1 的正确模型是"running 不可变 + 新修订
  另建 queued"，但把 running 退回 queued 的路径（`rearm` / `reconciliation requeue`）没检查
  "是否已有 queued"，于是"运行中 A + 新保存 B"之后 A 的 rearm 必撞
  `idx_story_analysis_tasks_one_queued`，整轮 `drain` 抛错、A/B 双双卡死；`claimNext` 同理会撞
  `one_running`。现在：已有更新的 queued 时本行按 `cancelled + SUPERSEDED` 收尾（**意图仍留在
  队列里**），恢复路径同样让位；`claimNext` 增加 `NOT EXISTS running` 前置条件。
- **回归**（零计费）：`.p1-baseline/test-1030-ui-closure.mjs` 加 UI-17…UI-23；`frontend-test.mjs`
  加 QC-53/54/55（**页面真的画出来**：context 模式只排 1 段且带 `hit`、差异模式 2 段里命中 1 段、
  轮次=1 时仍有作者确认合并按钮）；`tests/nsdsh/task-fencing.test.mjs` 加 R5-01…R5-04
  （rearm 让位不抛错、被取代后调度器仍能跑完、恢复也让位、claimNext 不撞 one_running）。

**边界**：没有新增"作者确认通过 = 已验证"的状态机（那会污染五类恒等式、服务端回执与 DSH 插件契约，
另立方案）；合并仍是作者动作，逐条仍保留"未验证"；语义复验仍是显式付费动作，本轮全部离线断言零计费。

### 🛠️ v1.2.6 修复（2026-10-21 · AI 写作截断与质检闭环首轮：「连接正常结束」≠「模型写完」）

「字数够」不等于「蓝图写完」，「收到 done」也不等于「正文完整」。本轮把上游终止证据一路带到前端判据：

- **终止原因贯通** `server.js`：`callAIStream()` 记录 `choices[0].finish_reason` 与 `[DONE]` 是否出现
  （缺字段保持 `null`，**不推断成 stop**）；`/api/ai/write_stream` 的 done 帧新增
  `finish_reason / finish_reason_observed / requested_max_tokens / stream_terminated_normally /
  generation_status`（`PROVIDER_STOP / OUTPUT_LIMIT_REACHED / EMPTY_OUTPUT / USER_CANCELLED /
  PROVIDER_BLOCKED / UNKNOWN_TERMINATION`）。
- **纯函数判据模块** `public/writing-quality.js`（新，UMD）：`generationStatusOf / classifyLength /
  qualitySkipText / blueprintStatusOf / freezeRequiredBeats / continuationDecision`，只判定、不调模型、不写文件。
- **篇幅诊断不再误判** `public/app.js`：`OUTPUT_LIMIT_REACHED` → `truncated`（即使字数已够也提示可能截断）；
  质检 `skipped / unknown` → `unverified`，两者都**不得**判「短但完整」。质检跳过按真实 `reason` 码
  说明原因（`unparsed / channel_unavailable / long_text_engine_unavailable / over_single_request_limit /
  cancelled`），日志附 `reason_code`。
- **蓝图门禁最小落点**：`length_status` 与 `blueprint_status` 分开；截断 / 质检跳过 / unknown →
  `UNVERIFIED`（`ready_for_normal_delivery=false`）；质检 issues → `MISSING_REQUIRED_BEATS`；
  只有 pass 才是 `VERIFIED`。必需情节点按 `blueprint.revision` + FNV-1a 哈希**冻结**后记录。
- **回归** `.p1-baseline/test-1031-writing-quality.mjs`（21 条，零计费）；`frontend-test.mjs` /
  `test-1020` 适配新 done 契约。
- **如实未完成**：定向续写只做到授权判定与缺口清单，**未接自动付费调用**；完整 `required_beats`
  逐条证据门禁只落了最小版。详见 `docs/v1.3.1-writing-truncation.md`。

---

### 🛠️ 最近更新（2026-10-18 · **v1.2.5**：审稿→修稿闭环硬化，I01–I08 固定回归）

对应用户随任务提供的《Novel Studio 审稿发现问题但修稿未完成：定向排障与质量闭环解决方案》。
**没有重写 v1.2.4 的闭环架构**，而是补齐会让"部分修复消失"的四处缺口，并把这一次的 8 条样本
固化成离线回归。

- **语义层 `partial` 成为一等结论** `public/revision-semantic-verifier.js`：旧实现只有
  pass/fail/need_context，模型判"部分修复"时会被归一成 `not_run` → 显示"待语义复验"。
  现在 `partial` → `PARTIAL` + 稳定原因码（如 `CROSS_SPAN_CONTRADICTION_REMAINS`），
  `unverified`/`blocked` 保留各自原因码且永不当作 PASS。
- **"完全未修改"与"改了但仍有问题"可机器区分**：终审行新增 `actual_change` / `patch_ids` /
  `evidence_ids` / `remaining_evidence`；补丁存在但 before=after 不再被读成"改过"。
- **PARTIAL 进入有界定向复修** `public/revision-closure.js`：`planAutoRepair` 与 `repairTargets`
  口径统一；硬阻塞（底稿/蓝图/保护区/授权）仍排除。
- **复修不再冲掉旧结论**（本轮发现的真实缺陷）：复修后用确定性重验结果替换语义结论，会把已 PASS
  的条目打回待验。新增纯函数 `mergeRepairSemantic`：未改条目保留结论，改过条目明确待复验；
  复修后复验按"未通过或待复验"触发，并受剩余预算门禁（无法核价/超预算则明确跳过并提示）。
- **结构化追踪** `public/revision-trace.js`（新）：`revision-trace.v1` 事件带
  run/issue/round/state/reason_code/evidence_ids/patch_ids/budget_status/timestamp，
  只写 ID/hash/原因码；运行记录可持久化并回读，刷新后仍能解释"这一项停在哪道关口"。
- **回归** `.p1-baseline/test-1029-i03-i04-closure.mjs`（28 条，零计费）：I03 原文未改必须
  `ANCHOR_NOT_EDITED` FAIL（模型谎称 pass 也 FAIL）；I03 只删"显然"不得 PASS；I04 只改
  "越高→越亮"不得 PASS、跨段矛盾 → `PARTIAL`；6/1/1 分母恒为 8；只收到 7 条时第 8 条
  `UNACCOUNTED`；复修后先前 6 条 PASS 不被冲掉；单段/分段同义判定；工作区不把局部修复画成通过。

**边界**：作者最终写入审批、保护区、蓝图/伏笔、预算门禁全部不变；语义复验仍是作者显式触发的
付费动作；本轮全部离线断言零计费。详见 `docs/v1.2.5-review-quality-loop.md`。

### 🛠️ 最近更新（2026-10-18 · **v1.2.4 补全轮**：P1 剩余 + P2 四项 + 三项真实环境验收）

同一版本内的补全（v1.2.4 尚未发布，故不另起版本号）。目标是把上一轮明确标注为
`NOT_RUN` / 未做的项全部做完，而不是把它们留在文档里。

**P1 剩余（全部落地）**
- **剧情时间线结构化** `public/revision-timeline.js`：把 `10:41 / 晚上十点 / 早上八点半` 抽成"当天分钟数"，
  检查 ① 先读后到（消息早于查看时间却没看到）② 班次间隔（"这个点刚交完班" vs 归家时刻）
  ③ 设定要求的字面缺失。明确冲突按**硬事实**处理（模型说 pass 也挡不住），
  "跨天关系未声明"只进 advisories、不污染软判断层。
- **分段跨边界联合证据**：`finalize` 记录每条问题的可编辑锚点分布在哪些片、哪片没被处理，
  写进运行记录（回执可复核），界面在详情里显示"证据跨片 / 未处理片"。
- **世界观词条强弱约束** `public/revision-canon-strength.js`：显式 `strength` > `is_pinned` >
  设定类关键词（等级/职业/纪年…）> 风格类关键词 > `unknown`。只有 **hard + canon_conflict**
  才进 `conflictIds`（交作者裁决）；soft 只作建议；匹配不到权威词条按 `unmatched` 交给 `NEED_CONTEXT`。
  同时把 v1.2.2 就写好但**从未接线**的 `entryVersionsByIssue` / `canonByIssue` 真正接进 `finalize`。
- **审稿运行记录可恢复** `public/revision-run-store.js`（Q-15）：候选 + 逐条语义结论 + 已用复验额度
  存本地，配轻量索引；恢复前核对 `base_hash`，**底稿变了就作废且不返回候选**（不复活失效授权），
  刷新也不赠送复验额度；写作台出现"上次修稿未提交 · 可恢复 [恢复] [✕]"。
- **修稿预算预检与已扣费分离** `Rw.costOf/costLine`：预计上界 / 已授权 / 已扣费三栏分开，
  **未知扣费显示"未知（不当作 0）"**，并在超授权时明示。
- **DSH 外层质量流程接入**（`dsh-auto-plan-executor`）：新增 `lib/writing/revision-run.js`
  （`normalizeRunReceipt` / `runReadiness`），`quality-state` 改为**优先读回执的 `stage`**，
  并把"覆盖不完备"判为待复验；协调器输出 `contract_version / coverage_complete / next_action / run`。
  Studio 侧 `GET /novel/revision/closure/status` 的 `contract_version` 改为**跟随回执**（v3 回执报 3）。

**P2 四项（全部落地）**
- `public/quality-trend.js`：指标序列 / 最小二乘趋势（**少于 5 个样本不给方向**）/ 章节级回归
  （相对历史中位数 + 阈值），措辞明确"这只是观测，不是好坏结论"。
- `public/quality-profile.js`：作品级质量规则档案（白名单 7 键），**真的影响验收**——
  `hard_min_chars` 补进 `target_length.min_chars`、`required_terms` 并入字面硬约束；
  非法值/未知键**回报而不静默**；导入是白名单合并，不能关语义复验、不能放宽授权、不能改复修上限。
- `public/quality-insights.js`：按问题类型与原因码聚合修复效果，**未跑语义不进分母**，
  运行 < 3 次不给成功率，输出"反复修不掉的问题类型"。
- 跨作品模板：`exportTemplate / importTemplate / diffProfiles`（迁移前先看差异），
  审稿工作区详情里可打开「🎛 作品级质量规则档案」并导出/导入。

**三项真实环境验收（原 NOT_RUN → 已通过）**
- **UI-08** 深色主题 + **200% 缩放**（真实 Chromium + CDP 模拟）：深色下字色 `rgb(232,230,225)`
  对底色 `rgb(23,25,24)`、字号 13px、按钮 23px；200% 下 dpr=2、视口 825 CSS px、差异区 603px、
  字号不缩、**无横向溢出**。
- **V-03** 备份恢复演练：把备份 `novel.db` 拷进临时数据目录直接启动真实实例，
  作品 2 本、章节 50 章可读，演练全程只读。
- **Q-14** 真实写回 + 回读：隔离实例上 `POST /novel/adopt` → 回读正文与写入一致、
  同一 `operation_key` 重复提交幂等、写回后状态接口仍为只读视图。

**新增回归**：`test-1026` 31 条、`test-1027` 23 条、`test-1028` 18 条（隔离实例）、
`frontend-test` QC-38…QC-44、真实浏览器 BA-13/BA-14；`dsh-auto-plan-executor` 单测 138 → **143**。

---

### 🛠️ 最近更新（2026-10-18 · **v1.2.4**：统一终验 + 独立审稿工作区 + 时态设置独立页）

**增量升级**（基线 v1.2.3，不回退任何既有能力）。对应用户随任务提供的 v1.2.4 实施方案
（作者本地任务书，不纳入版本库）。

- **P0C 统一终验出口**：新增 `public/revision-finalize.js`。单请求与分段修稿**都**经过
  `finalizeRevisionCandidate()`：候选归一 → 全章重建校验（分段用"逐片证明 + 合并拼接"）→ 逐条终审
  → 语义覆盖完备性 → 闭环状态。分段路径不再"聚合完补丁数就弹预览"。
- **P0D 语义覆盖完备**：新增 `semanticCoverageComplete()`；`not_run` **不是** verdict（既不算通过，
  也不送定向复修）。8 项全选 ⇒ 8 行结论；`PATCH_APPLIED ≠ ISSUE_VERIFIED ≠ PERSISTED_VERIFIED`。
- **验收器分级**：`revision-semantic-verifier.js` 把确定性检查拆成**硬事实**（锚点原句还在 / 只读证据
  丢失 / 必须保留被删 / 该出现的字面缺失 / 字数硬目标未达 / 声称改了却无 diff / 越权 / 底稿变了）与
  **软判断**。硬事实不因模型一句 `pass` 而变成"待复核"；软判断冲突仍交人复核。
  新增 `acceptance.must_contain` 与 `acceptance.min_chars` 两个可选硬约束（审稿提示词同步索取）。
- **P0E 独立审稿工作区**：新增 `public/review-workspace.js` 与一级视图 `state.view='review'`。
  顶部一行真实统计、左侧问题导航、中间大面积对照（差异/相关段落/全文）、右侧详情**覆盖式抽屉**（默认关闭）、
  底部只放当前状态能执行的按钮。写作台里只留**一行**「修稿验收 · 已验证 N/M [查看]」。
  旧差异弹窗保留为回滚路径（`localStorage['ns_review_workspace_v124']='0'`）。
- **P0F 时态引擎设置独立页**：新增 `public/temporal-settings.js` 与视图 `temporal-settings`。
  故事状态页只保留一行摘要 + 「⚙ 时态引擎设置」入口；引擎开关/影响分析/逐章重建/迁移回填/校验分组展示，
  默认只展开一组；角色列表改 `<details>` 紧凑行。后端接口、迁移、权限与预算门禁一个字没改。
- **P0B 两轮真实稿夹具**：`.p1-baseline/test-1024-chapter-fixtures.mjs`（A01–A08 / B01–B08）。
  钉住"修了一个句子就说这一项修好了"必须被抓住：B03/B06/B07 等即便模型自称已修好也不通过。
- **P0G 发布与验收**：`package.json`/README/CHANGELOG 统一 1.2.4；README 版本徽章从 1.2.1 更正为 1.2.4
  （公开页面读到的旧版本号来源之一）；新增真实 Chromium 布局验收脚本。
- **作者授权的例外：跳过复验直接合并**（2026-10-18，作者明确要求）：待复验档位新增次按钮
  「跳过复验直接合并」（`danger` 样式）。鼠标悬停 / Tab 聚焦即出后果说明（`data-help="review_merge_forced"`，
  文案唯一来源 `review-workspace.forcedMergeWarning()`）：不产生任何逐条结论、整章替换正文但旧稿进历史版本、
  合并后这份候选**不能再复验**。跳过并合并后档位是 `PERSISTED_UNVERIFIED`（warn，写"已合并 · 未做语义复验"），
  绝不冒充 `PERSISTED_VERIFIED`。
- **复验进行中可见**（作者报："点了复验只有按钮点不动，看不出在跑"）：工作区自己画出不确定进度条
  （`#rw-progress`，来回跑动、不编百分比）+ 已用时间 + 阶段推进，按钮全灰且主按钮改文案"正在复验…"；
  失败/成功都会撤掉进度条，不留"永远在跑"的界面。
- **修稿存档三份 + 合并不关门**（2026-10-18 作者要求"跳过也要能反悔"）：新增 `public/revision-archive.js`。
  合并时把 **审稿前原文 / 未复验候选 / 已复验候选** 分别以带标记标题写进服务端历史版本
  （`修稿存档 · …`），作者在「🕘 历史版本」里可逐条查看与恢复（恢复前自动再存一份，永远可反悔）；
  工作区底栏与写作台收口条都给出"修稿存档 N 份 · 查看/回退"入口。跳过复验合并后，
  **仍可补跑一次语义复验**（补验通过则把这份记入"已复验候选"槽），不再是一次性死路。
  槽位不混用：未复验候选绝不进"已复验"槽（那就等于给没验过的稿子盖章）。
- **补齐 `index.html` 缺失的 4 个 script 标签**（真实缺陷）：`revision-run-store.js`、`quality-trend.js`、
  `quality-profile.js`、`quality-insights.js` 此前**从未被页面加载**——于是"刷新后恢复上次修稿"与
  质量趋势/档案/效果统计在真页面里从不生效，而离线测试因为自己手动加载模块而是绿的。
  新增 QC-51 守卫：`app.js` 里 `globalThis.NovelXxx` 用到的每个模块都必须在 `index.html` 里有 script 标签。

**验证**：`ci-offline-checks` 66/66（新增 5 套：夹具 / 终验 / 时间线·词条·运行记录 / P2 / 联调演练）、
`test-1024` 26/26、`test-1025` 52/52、`frontend-test` ALL PASS（新增 QC-21…QC-52，含一条 8 项全选的端到端修稿链路）、
真实 Edge/Chromium 布局验收 13/13、阶段映射与 UTF-8 通过。详见 `docs/v1.2.4-review-workspace.md`。

---

### 🛠️ 最近更新（2026-10-18 · **v1.2.3** 补丁版：界面修复——对照叠加、底稿恢复、写作区高度）

- **对照视图叠加**：「模型/人工/结构对照」以 `stack:true` 打开；关闭后回到审稿报告，不再把报告顶掉
  （`openModal`/`closeModal` 支持叠加栈，`paintModal` 统一渲染）。
- **修稿底稿自动恢复**：审稿保存时把 AI 当时看到的正文快照存进 `report.base_text`（PUT 与长任务回填两条路径）；
  修稿底稿为空时按 `info.article → report.base_text → 当前章节正文` 恢复，三处都取不到才如实拒绝。
- **写作区高度**：`.editor-content` 增加 `min-height:46vh`；`.chapter-state-panel` 限高 `28vh` 并自身滚动，
  章末状态面板再长也不挤掉正文。

**验证**：`test-1020` 18/18（新增 A4：底稿快照持久化/读回）、`frontend-test` ALL PASS
（新增 QC-18 叠加/恢复、QC-19 底稿恢复顺序、QC-20 CSS 下限/限高）、`ci-offline-checks` 61/61。

---

### 🛠️ 最近更新（2026-10-18 · **v1.2.2** 补丁版：自动二次复修 + P1 质量增强 + DSH 协调器）

**补丁版本**，不绕过任何既有门禁。对应 v1.2.1 方案的追加裁决。

- **自动二次复修（源码内生效，默认开启）**：对逐条验收判失败的条目自动定向重写，最多 2 轮；
  只修作者原勾选集合内的条目；每轮先算成本上界，超预算/无法核价 → 不执行并写明原因；
  每轮重跑安全门禁与确定性验收；**最终候选仍停在差异预览，写回必须作者点「合并到正文」**。
  关闭：`localStorage['ns_revision_auto_repair']='0'`。
- **P1-1 词条版本化**：`world_entry_versions` 追加式不可变版本 + `world_entries.version` 当前指针；
  回滚 = 恢复内容并新增一版（不删历史）；只读版本端点 + 作者通道回滚端点；语义验收器新增 `ENTRY_VERSION_STALE`。
- **P1-2 道具状态链**：`story_prop_states` 章级迁移，必须带本章正文逐字证据（找不到/歧义都拒绝）；
  验收器新增 `PROP_STATE_MISMATCH` / `PROP_EVIDENCE_LOST`。
- **P1-3 伏笔自动登记**：审稿 `deferred` 中疑似伏笔自动落为 `story_event_proposals` 的 pending 候选
  （幂等去重 + 每章上限 10）；**不写事件账本**，作者确认后才成为正典；`NOVELSTUDIO_FORESHADOW_AUTOREGISTER=0` 可关。
- **DSH 协调器**：`dsh-auto-plan-executor/lib/writing/*` 7 个只读模块 + 8 条单测；
  只读 Studio 闭环状态、给出下一步，不注册写作工具、不代写正文。
- **R-24/25/26 真实验证**：拉起 Novel Studio 隔离实例 + 真实 Cordis 上下文双插件共载 +
  确认插件账本测试；全程零付费调用（实际 ¥0，上限 ¥2）；CI 缺兄弟仓库时显式 SKIP。

**验证**：`test-1020` 17/17、`test-1021` 11/11、`test-1022` 9/9、`test-1023` 9/9、
`test-1019-closure` 39/39、`frontend-test` ALL PASS、executor `npm test` 138/138；
`node scripts/ci-offline-checks.mjs` 见 CI 输出。详见 docs/v1.2.2-quality-closure.md。

---

### 🛠️ 最近更新（2026-10-18 · **v1.2.1** 补丁版：授权边界、原子性、入口安全、启动就绪与异步一致性）

**补丁版本**，不改变合法调用的业务契约。对应方案 P01–P16（P17 为 P3 非阻塞，未做）。

**修复要点**

- **授权与原子性**：P01 伏笔状态/回收事件/审批消费同一事务；P02 记忆回滚仅作者通道 + 版本归属校验；
  P03 作者决策路由权限矩阵（红线/豁免/蓝图/审稿 dismiss/checklist/提案 reject）。
- **入口安全**：P04 Origin 协议+主机+端口精确校验、Host 必须存在；P05 JSON 解析失败不再执行副作用。
- **启动与恢复**：P06 启动脚本按 PORT 与 /api/readiness；P07 端口校验、listen 错误分流、
  /api/health 与 /api/readiness、未就绪写 503；P12 投影 outbox 租约+token+崩溃恢复；P13 迁移失败 fail-fast。
- **异步一致性**：P08 分析 attempt fencing（旧 worker 结果不得回写）。
- **资源与隐私**：P09 非流式 AI 响应字节上限；P10 追踪不落 AI 原文、endpoint 脱敏。
- **输入与检索**：P11 严格 ID/归属校验；P15 LIKE 转义 + 候选先排序后截断。
- **provider 边界**：P16 协议/凭证位置校验、模型通道必须 config_id、不跟随重定向（含流式）。

**验证**：`node scripts/ci-offline-checks.mjs` → 56/56，退出码 0（零计费）；新增 `test-1018-*`
回归套件 9 个分套件全过；DSH 验证门 technicalAcceptance=verified。详见
docs/v1.2.0-1018-fix-report.md。

### 🧩 同版本追加（2026-10-18 · **v1.2.1 审稿质量闭环**：finding.v2 / 多热点授权 / 逐条语义验收）

**主题**：把"审稿发现问题却只改了一部分、界面却说已改好"这条链路补成可复核的事实链。

- **审稿契约**：`buildAIReviewPrompt` 新增 `findings[]`（稳定 id / 类型 / 严重度 / 逐字证据 /
  `acceptance.rule`+`preserve`），`issues` 保留给旧界面；`public/revision-findings.js` 做逐字校验与
  原因码（缺证据 / 引文歧义 / 跨位置证据不足）。
- **多热点局部授权**：`buildRevisionPlanV2` 让一条问题拥有多处**只读证据**与多处**逐一授权**的编辑目标，
  同一问题的目标原子应用；只读证据（开头原句/词条）永不进入授权表。
- **逐条验收**：`public/revision-semantic-verifier.js` 先跑确定性检查（证据按角色变化、必须保留项、
  授权外补丁、无 diff 的"已改"），再由作者显式触发的语义复验给逐条结论；`semantic:not_run` 永不判 resolved。
- **闭环状态**：`public/revision-closure.js` 把勾选/定位/补丁/门禁/语义通过/未解决分开计数，
  明确 `VERIFIED_CANDIDATE`（候选稿）与 `PERSISTED_VERIFIED`（作者批准入库）是两个终态；预算用整数分、
  未知费用不放行。
- **只读回执与工具**：`POST /api/novel/revision/closure-receipt`（只附加到最近一次选择记录，不改正文）
  + `GET /api/novel/revision/closure/status`（只读）；DSH 插件新增只读工具 `novel_revision_status`。
- **默认关闭自动复修**：`NOVELSTUDIO_REVISION_CLOSURE=off|diagnostics|full`，默认 `diagnostics`
  （允许回执/状态，不自动二次复修、不自动写回）。

**验证**：`node .p1-baseline/test-1019-revision-closure.mjs` → 5 套件全过，R-01…R-30 中 26 条有断言归属、
4 条显式 SKIP（DSH 双插件/分段路径，理由写进输出）；`frontend-test.mjs` 全过（新增 QC-0…QC-10 接线断言）；
`test-narrative-repair` 17 套件零回归。详见 docs/v1.2.1-revision-closure.md。

### 🛠️ 最近更新（2026-10-16 · **v1.2.0** 实验版：NSDSH 重构 S00–S03 落地——隔离底座、行为表征、四用例抽取与四个时态缺陷修复）

**这就是当前版本**。本版是《Novel Studio × DSH 架构优化》分阶段改造（S00–S18）的**前四个阶段**，
每阶段都有可执行的阶段门禁与证据，**不含破坏性业务行为变更**。

**已完成并验收的四个阶段**

- **S00 冻结真实基线**：`docs/nsdsh/baseline.md` 记录版本与来源、F01–F12 逐条核对、
  新确认的 D1–D6、既有能力清单与改动前门禁基线；`adr-001-boundaries.md` 明确**允许改什么、禁止改什么**
  （正在执行任务的 DSH 安装、用户全局 `~/.dsh`、同级上游 checkout、作者 `data/` 一律不动）。
- **S01 隔离测试底座**：新增 `scripts/nsdsh/*`（阶段门禁 `check-stage`、隔离夹具、备份-恢复演练、
  假模型端点、出网探针）与 `tests/nsdsh/*`，把"每个改动都要被某个阶段认领"变成可执行判据。
- **S02 行为表征**：`docs/nsdsh/known-issues.json` 登记 **18 条**已知缺陷，每条绑定
  `behaviorTest` + `fixStage` + **到期条件**；F01–F12 与 D1–D6 全部有表征测试钉住现状
  （**如实标注**哪些是动态表征、哪些只能是静态断言）。
- **S03 渐进拆分入口**：把「保存确认 / 提案确认 / 分析 / 状态查询」四类用例的**判据**抽到
  `server/services/temporal-services.mjs`（依赖注入，**不 import server.js / db.js**），
  HTTP 组装留在路由层；`tests/nsdsh/save-service-parity.test.mjs` 用**穷举输入空间**的
  基线对照证明"抽取前后判据逐字一致"。

**本版修复的四个时态缺陷（均带回归断言）**

| 编号 | 问题 | 修复 |
|---|---|---|
| **D1** | 推进世界线 HEAD 是「读→JS 比较→**无条件** UPDATE」，且 `expectedHead` 为 `null` 时整段校验被跳过 → 读后写竞态、后写者覆盖 HEAD | 新增唯一入口 `advanceHeadCas()`，把判据落到 SQL：`WHERE id = ? AND head_commit_id IS ?`，受影响行数=0 即抛 `HEAD_CAS_MISMATCH` |
| **D2** | 事件集校验失败时**返回对象而不抛异常** → 事务照常提交，留下无人引用的**孤儿事件行** | 改为抛出带结论的错误 → 整体回滚 → 由 `commitOrRollback` 把同一份结论**原样转回**（对外契约不变） |
| **D3** | `HEAD_CAS_MISMATCH` 没有 HTTP 处理点 → 冲突退化成 **500**，界面无法区分"输入过时"与"服务端炸了" | 新增 409 映射（带 `code` / `current_head` / `expected_head`），两个确认入口共用 |
| **D5** | 「重放复用」早退发生在任何输入复核之前 → 正文已改写后仍回 `reused:true` | 把"是否已被更新的正文取代"提到所有复用早退之前；**幂等未破坏**（无新保存时仍 `reused:true`） |

**验证（零计费）**：`tests/nsdsh/` **9 套件 / 111 断言**；`tests/temporal/` **15/15 套件**；
离线清单 `scripts/ci-offline-checks.mjs` **55/55**；Host Contract **28/0**；
阶段台账 `verify-phase-map.mjs` 全部改动有归属。

**进度与如实边界**：S00–S03 已完成；**S04（持久化任务/租约/恢复）进行中**——
队列载体与执行侧已写出并有独立断言，但**生产接线未完成**（接线后 `tests/temporal/06` 与 `16`
出现回归，根因尚未定位，已按纪律回退，**不把半成品接进正文保存路径**）。
另有 **15 条缺陷未修复**（F01–F12 余项、D4、D6，以及门禁偶发失败的 E1），
逐条位置、原因与到期阶段见 `docs/nsdsh/known-issues.json`。
**D1 的并发复现与 D3 的 409 仍未做运行时实测**——报告与台账均按"未验证"标注，不得读成已验证。

---

### 🛠️ 最近更新（2026-10-14 · **v1.1.9** 实验版：审稿事实归属与"旧引文消失 ≠ 问题解决"）

**这就是当前版本**（正文见 [README.zh-CN.md](../README.zh-CN.md) / [README.md](../README.md)）。要点：

- 新增 `new_workflow_rule`（未经批准的制度/流程事实）与 `temporal_causal_bridge`（底稿已收束、
  改后只靠"天色已暗"交代时间）两条 `story_fact` 窄候选，并带 `needs_fact_authorization`：
  **不再把"替检测中心发明一条叫号制度"当成纯表达自动应用**。
- 新增 `auditReviewQuotes`：审稿报告的 `summary/strengths/issues` 里**用引号表示的逐字原文**
  第一次进入归属核验，找不到即 `quote_not_found`；**只**核验引号内容，概括与文学分析不参与，也不删整条优点。
- 新增 `coverageVerdict` **修后结论闸**：**旧引文消失 ≠ 问题解决**。语义层未跑（`semantic_status:not_run`）
  时最多 `partially_resolved`/`needs_review`，**永不 `resolved`**；只有语义层明确通过且证据已消失才允许 `resolved`。
- `issueCoverageCandidates` 补 `unaccounted`：**未选中**的问题不再凭空消失——既不算"已改"也不算"失败"。
- 新增 `propStateCandidates`（同物件状态跨句重叠候选，带反证）、`anchorStatus`（伏笔编号锚可见性，
  未公开只标 `unknown_anchor`、不判硬冲突、不自动补数）、strengths 绝对局限措辞的**限定建议**
  （只提示加限定，不删句子）、`reaction_causality` 现场地点词与 `gradeRarity` 通道。
- **界面接线**：审稿弹窗渲染「引文归属」「优点需加限定」；覆盖表按 `coverageVerdict` 显示最终结论
  （语义未跑时永不显示"已解决"）。
- 验证（零计费）：`ci-offline-checks` **54/54**、叙事套件 **17 套件 / 0 未通过**、`frontend-test` **ALL PASS**、
  阶段映射核对通过（含新增 SE9 历史遗留物追认，使"每个改动都可回滚"覆盖全仓）。

---

### 🛠️ 最近更新（2026-10-13 · **v1.1.8** 实验版：补丁协议 v2 的三重授权与修后核验）

**这就是当前版本**（正文见 [README.zh-CN.md](../README.zh-CN.md) / [README.md](../README.md)）。要点：

- 协议 v2 的 patch 载荷新增可选 `reason`，并新增 `reason_unverified`：理由显式引用**不属于本条**的
  问题编号时标记为不可核验（R06 形态），不再渲染成可信理由；理由错配不阻断补丁本身。
- 新增 `op_not_authorized` **第三重授权**：补丁 op 必须落在该跨度的授权 `ops`/`allowed_ops` 内；
  缺该字段的历史授权条目仍放行（不追溯否决）。
- 新增零宽 `insert`（R07）：必须由显式含 `'insert'` 的授权条目给出位置，`original` 为空串。
- 前端保留结构化 findings（逐字引用 / 反证 / verdict），并据此实现 `issue_coverage` 修后核验（候选，不阻断）。
- 顺带修掉验证门的一个环境缺陷（漏传 `sandboxPolicy`/`session` 导致比被验证会话更严、17 条检查假失败）。
- 验证（零计费）：叙事套件 16 套件全过（含大量阴性对照）、`frontend-test` 566 PASS、`npm test` 54/54。

---

### 🛠️ 最近更新（2026-10-11 · **v1.1.7** 实验版：审稿—局部修稿闭环硬化）

**这就是当前版本。** 上一版解决"生成端为什么把结构写成机械的"；这一版解决**从审稿到落笔这条链路上，判断与授权是否真的守得住**。

两轮专项（`修复.md` 的 E00–E07、`修改方案.md` 的 E00–E06）都指向同一件事：审稿报告说对了话，
不代表修稿动作被正确约束。本轮把 S01–S09 九个风险点逐个复现，**其中多数已在 1.1.6 满足**
（S02/S03/S05/S07/S08/S09 判 `already_satisfied`），只对真实缺口做最小修复。

- **红线扫描改成候选信号**（`public/app.js` `buildAIReviewPrompt` ~10980-10990）：命中不再"必须进 issues"，
  改为逐条判断 + `not_applicable` 出口 + `counterevidence` 反例通道。`微微` 在合法语境下确定性层 0 候选，
  被判 `not_applicable` 的命中**仍保留在报告里**且 `auto_eligible=false`
- **报告自洽检查不再滥报**（`ai/editing/narrative-review.mjs` 新增 `checkReportConsistency` 257 + `withConsistency` 326）：
  判据原是"绝对措辞 + 同话题 → `needs_calibration`"，**实测在 12 份真实报告上误报 6 份**；
  已改为**只有可确证的"绝对措辞 × 正文反例"才置 `needs_calibration`**（并给出反例原句）；
  优点与问题的字面话题重叠降级为 `advisories`（建议核对，**不改 status、不断言矛盾**）；不同维度不报。
  **不新增模型轮**
- **授权 fail-closed 硬化**（`public/revision-patch.js` `ERROR_CODES` 61 + `runRevisionPipeline` 1414-1427）：
  期望补丁协议 v2 却缺授权表 → `authorization_required`，**正文一字不动**；
  未传计划时不再下发"整章跨度"目录（`S04-1a/1b/1c`），阴性对照 `allowCatalogueWithoutPlan:true` 恢复旧语义
- **两个候选诊断**（`ai/editing/narrative-scan.mjs` `DIAGNOSTICS`/`DIAGNOSTIC_META` 26/55 + 判据 186-244）：
  `reaction_causality`、`focalization_limit` —— 自带反证通道，**只报线索、不定罪、不带 delete**
- **差异预览给出净收益**（`public/app.js` `showReviewDiff` 形参 + 12442/12465）：
  显示 `before → after / net_delta / remaining_to_target`，达标与否分别措辞
- **审稿报告回带自洽结论**（`server.js` 9052-9054）：`consistency` / `consistency_conflicts`
  随 `report_json` 落库，**无需迁移**
- **验证**（零计费）：`tests/narrative-repair/` **11 套件 240 条断言 0 失败**（含 9 条阴性对照）
  + `frontend-test.mjs` ALL PASS；`scripts/test-narrative-repair.mjs` 增加沙箱禁管道时的同进程回退
  （断言与退出码判定不变）。证据见 docs/review-closure-116
  与 docs/narrative-repair-116
- **能力边界（如实说）**：**文学效果提升标 `not_run`** —— 未获付费评测授权，
  离线断言只证明工程行为，不构成"写得更好"的证据

### 🛠️ 之前更新（2026-10-08 · **v1.1.6** 实验版：叙事结构机械感）

**这就是当前版本。** 上一版解决"改字时别改坏事实"；这一版解决**生成端为什么把结构写成机械的**。
作者对第一章《觉醒日》的结构层审稿结论是一句话：**「AI 太认真地把所有事情都交代清楚了」**——
不是词汇层面的 AI 味，而是叙事结构层面：同类流程完整复现、时间轴过密、群众反应换着说法重复、
主角被写成摄像机。

- **P0 根因**：`buildAIWritingProsePrompt` 要求"每个场面**必须**有明确地点/人物/动作/冲突，再补环境、动作、心理、对话与节奏"，
  与策略源 `avoid_repeated_full_mechanism`（同一机制不要完整复现第二遍）**直接冲突**；模型只能选前者，
  这就是"觉醒检测流程完整演示 4 次"的来源。改为**功能驱动**（关键场面展开／过渡可略写／第二次只写结果差异与反应／**第一次要写足**）
- **`story-shape`（`ai/editing/rules.mjs` v1.4.0，默认关闭、只报告）**：同形流程簇（"机制动作＋结果呈现"同段才算，
  **假设句/梦境不算**）／时间锚点（**绑定钟点或相对日才算推进**，纯参照与时长不算）／匿名群众反应段
  （有具名主体或为对话段不算）／非转播上下文的镜头词（**真在直播视角时合法**）+ 常驻 `scanned.style_shape`（与开关无关）
- **`PROTECTION_RULES` 第 10 条 + 修稿提示词第 6 条**：同类机制只完整演示一次，**第一次必须保留**
- **`ai/writing/policy.mjs` → 2026-10-08.2**：补 `first_showing_stays_complete`、`prefer_progressive_revelation`、
  `prefer_result_over_repeated_process`、`diag_timeline_density`；方案原列其余诊断/偏好**已存在**故不新建（避免同一判据两份文本漂移）
- **`/api/novel/consistency` 追加 `checklist.style_diagnosis`**（只追加、不改契约；服务端显式打开 story-shape，
  不依赖作者开关）；`novel_consistency` 渲染为第 ⑨ 项自检＋结构诊断区块；`agent.cordis.yml` 只加**一条总原则**
  （"不要为了证明读者已经理解的事实，再换一种方式解释第二遍"）
- **能力边界（如实说）**：本章可复算的同形流程再现只有 **2 组**、时间锚点 4–5 个、匿名群众反应 1 段、镜头越界 0 段——
  S1/S3/S5 在本章是**倾向**而非硬性缺陷，判据据此**保持静默**（零误报纪律），是刻意取舍而非漏检
- **验证**（零计费）：`probe-story-shape-20261008.mjs` **41/41**（作者真实两版正文，含正例／负例／静默姿态），
  校准探针记录每个阈值的实测来源。本轮在真实语料上抓出并修掉**六处判据缺陷**，留痕见
  docs/deai-source-fix-round5-20261008.md

### 🛠️ 之前更新（2026-10-08 · **v1.1.5** 实验版：一致性判据 + 允许人味）

**当时是当前版本。** 起点是作者拿《第一章 觉醒日，我获得了D级天赋》「审稿前 / 审稿后」两版正文做的
一次对比复核。结论很清楚：**六类问题没有一类是"模型写坏了"，全部是源码里缺拦截或缺规则**。
更根本的一条是——`ai/editing/rules.mjs` 的保护规则（第 2 条明文保护"数字与专有名词"）
**只被 `task:'write'` 的上下文层使用**，而**润色与改稿这两条真正会改字的通道上，从来没有下发过保护规则**。

- **事实锁 `fact_lock_conflict`（硬拦，`public/patch-safety.js` v1.1.0）**：同一实体章内两个编号 /
  同一编号两个主人 / 这条补丁让**有主人的编号**从章内整体消失（单点改名）→ 该补丁不进差异稿，
  两处冲突位置并排列出。作者复核稿里 `1738 → 1736`（与 `1736号王磊` 撞号）现在拦得住。
  零误报口径：只认「编号+后缀」或「数字前连线词」；主人名取**离数字最近**的那个；
  没有人物卡名字时判据静默；底稿自带矛盾不拦（不把门禁变成不可用状态）
- **只报告三条**：`scene_bridge`、`cross_paragraph_duplicate`（跨 ≥3 段整句重复，**与能力开关无关**）、
  `percent_sum_mismatch`（容差 0.5 个百分点，含"万分之一"这类稀有度写法）
- **三项默认关闭的测量能力**（`ai/editing/rules.mjs` v1.3.0）：`number-lock`、`scene-bridge`、
  `promise-identity`；`scanned.promise` 另外无论开关都给出 `system_showcase_count` / `year` 测量值。
  全部只报线索，绝不报"应当改成什么"
- **保护规则第 8 条（数字锁）与第 9 条（转场桥）+ 真正的接线**：注入润色与两条修稿提示词，
  与 `edit_rules_enabled` 无关（保真底线不是创作偏好）
- **允许人味**（作者要求）：`allow_human_slack`（成文/扩写）+ `protect_human_slack`（修稿），
  刻意不给配额——配额化正是 AI 味的结构性来源
- **验证**：门禁探针 25/25、扫描器探针（作者真实两版正文）20/20、前端执行验证 ALL PASS
  （含 118a–118o）、编辑规则隔离实例 60/60、仓库声明的离线验收批次 50/50。
  本轮抓出并修掉**九个自身缺陷**，留痕见
  docs/deai-source-fix-round4-20261008.md

### 🛠️ 之前更新（2026-10-07 · **v1.1.4** 实验版：Safe Editing——修稿安全门禁）

**当时是当前版本。** 第一轮解决"流程模板"（机械补字 / 场景与系统配额 / 三态质检），第二轮把重点转到
"为什么这一句值得出现在这里"；第三轮补上**改稿落地这一端**：修稿补丁以前只问"这条改得动吗"（能不能
唯一定位），从不问"这条该不该自动应用"。于是同一章真实发生了四类误伤——删掉承担物件来历的句子
（后文凭空出现物件）、删掉后文回指所依赖的首次人物主体、删掉场景来源（读者不知道在看现场还是屏幕）、
为解释一句排队顺手新增一整套设定。那一轮加了一道**确定性安全门禁**：只拦命中的高风险补丁，其余照旧应用。

- **新增 `public/patch-safety.js`**（UMD 纯函数模块，浏览器与 Node 测试共用）：三条纪律——
  ① 判据只认能逐字指出来的证据；② 未命中不表态；③ **逐条粒度**（命中的那条不进差异稿，同批其余照旧应用）
- **五个硬拦结论码**：`protected_content`、`story_fact`、`object_provenance`、`reference_anchor`、`scene_anchor`；
  `causal_bridge_break` 只报告；门禁缺失或抛错时**放行并显示 `safety_unavailable`**（不静默降级）；
  整章重写兜底路径另有 Diff-aware 修后核验（只报告）

### 🛠️ 之前更新（2026-10-02 ~ 04 · **v1.1.1** 实验版：正文交付链收口）

**这就是当前版本。** 这一轮不铺新面，只把「AI 写出来的东西怎么安全地进到正文里」这条链从生成走到底
——事故根因逐条落到代码，且**每条修复都带一条能复现的回归**（前端 405 条全绿；离线套件与接口套件见下）。

- **空正文护栏不再有单行道**：「编辑器为空就暂停保存」那道护栏上一版就在，但按作者描述，它**暂停了却出不去**——修复条永远画不出来。根因是刷新条与取数据分成两件事，而调用点都以为「刷新数据」顺带画了界面；现在两者合成一件事，并补了「点了才能出现」的回归（先确认它红、再修）
- **草稿与已结束的任务结果终于可以「✕ 关闭」**：恢复条上每一行（生成稿 / 长任务结果）都有出口，且**只标记、不删内容**——正文一个字不碰、更早的版本不动（退回时那份往往正是要用的）；正在跑和排队的行不给关，避免把「还在跑」藏起来
- **「不是正文」的判据从界面下沉到服务端**：蓝图文案与提问轮的问句此前会被存成「生成稿」挂在恢复条上（点开却是一段蓝图 JSON）；现在两条落库通道都会拒收并回显原因，控制组实测正常正文照常入库
- **「重写本章」跳层重写**：重写时排除旧蓝图、本章摘要、长期记忆、事件账本、未闭合伏笔与本作章节召回六类，保留作品简介、大纲、剧情线、角色卡、世界观、词条与写作纪律；跳层只作用于那一次装配与工具调用，**库里的记录一个字没删**
- **保存事故的根治项**：自动保存的「空正文」判据扩到所有会写正文的通道，且失败时明确说清「暂停的是保存、不是丢稿」；事故那一章的恢复过程与逐字节校验见 docs/save-incident-20261002.md
- **结构型 AI 痕迹有了量尺**：新增「结构密度审视」（短句占比 / 同构句式 / 意象复现 / 微操作链），**默认关闭、只报告不约束生成**——它给的是判断依据，不是替你下判断，见 docs/deai-trace-baseline-20261002.md

### 🛠️ 最近更新（2026-10-02 · **v1.0.0** 实验版：修复轮 + 审计取证）

**这就是当前版本。** 分支 `Experimental-Version-v1.0` 承接 `refactor/p0-p6` 的全部代码，并在其上完成一轮
高杠杆修复（依据《缺点及修复报告.md》§40 Phase 0 / Phase 1）。本轮 50/50 离线用例通过（零计费）。

- **质量门不再在解析失败时静默放行**：AI 质检返回解析不出来时，旧实现直接当成「跳过并通过」——
  也就是**永久静默失效且不留痕**。现在：先如实记一条「质量门未解析」日志，再按"只输出 JSON"的契约
  修复重试一次，仍失败才返回 skipped（通道不可用是另一条分支，不再和解析失败合并）
- **编辑器自动保存开始留历史版本**：AI 路径一直有版本兜底，唯独作者自己手改没有——一次全选覆盖
  在防抖后不可逆。现在按 90 秒节流自动留档，并按 `kind` 分区保留（自动留 20 份，手动/草稿各 10 份不变）
- **9 条离线门禁从长期红灯恢复**：服务端收紧到"每进程随机能力令牌"后，这 9 条脚本仍发固定头却
  没打开兼容开关，于是被当成作者通道、断言反向失败。修的是脚本的 spawn 环境，**没有放宽任何期望值、没有跳过、没有吞错**
- **「本章契约」重新进得了提示词**：两个 bug 叠加——时态分支根本没渲染契约块，且路由守卫把整批
  `/api/novel/story_state/*` 子路径拦掉了（写契约实际改的是总开关）。已补渲染分支并把契约 GET/PUT 提到守卫之前
- **截断提示语不再指向直连通道不存在的工具**：直连请求体里没有 `tools` 字段，模型调不了任何工具，
  但被裁掉的层还写着"你可以用工具查回"。现在按通道如实降级提示语（`tools=0` 进缓存键，两条通道各取所需）
- **其余同轮修复**：分段长正文续写不再只跳当前片、导入重建的批次基线、披露视图与分支沙盘的边界断言等

审计取证与逐条对照：.audit-2026/（AI 流水线 / 状态与数据 / 前端与安全三份）、
缺陷修复报告-20261002.md、缺点及修复报告.md。

## 🛠️ 之前更新（2026-09-27 ~ 29 · 创作内核增强：七类新能力 + 共享资料库 + 方向驱动检索 / 索引层化）

这一轮把「AI 能替你做什么」从"生成正文"扩到**定风格、试分支、查资料、导入重建、核对上下文**，
全部按**门控**交付：没打开开关的作品，装配与生成路径逐字节不变（50/50 用例对照）。
期间抓到并修掉 3 个真实缺陷。交付与验收报告：
docs/enhancement-acceptance.md、
docs/post-implementation-acceptance.md。
（那一轮改的是内核与插件契约，当时没有发新版号；版号在随后的 **v1.0.0** 一并收口。）

- **上下文可核对到底**：新增运行时**贡献记录**（来源 / 内容 hash / 长度 / 去重 / 省略原因），
  可查「这一层为什么在、又为什么被裁」，只读端点，不新增表
- **编辑规则**（三档编辑 + 7 条保护规则 + 7 项能力 + 7 个题材档）：作者在「创作上下文 → 编辑规则」里显式打开后才成层，
  规则真的进请求（可逐字核对）；模型不能改自己的规则
- **作者样文与文风档案**：样文 → 结构化风格统计（句长变化 / 对白占比 / 叙述人称 / 标点 / 段落 / 修辞 / 情绪 / 章尾习惯，
  每项都写**计算口径**）；样文与三级作者意图都只作证据，**不进事实 / 事件 / 角色知识**
- **剧情分支沙盘**：一次给 2–5 个**互异**候选（核心行动 / 冲突 / 人物选择 / 节拍 / 可能后果 / 关系伏笔 / 风险 / 必要铺垫 / 与作者意图关系）并做九维比较；
  采纳**只写章节蓝图**，正文与正典一律不动；依赖基线变了即 `stale`，重新采纳必须复核。
  模型只能提候选——采纳 / 丢弃 / 取消 / 重开都是作者动作（模型侧一律 403）
- **披露派生视图**：作者真相 / 读者披露 / 角色掌握三视图，按章节时点重算（只读端点，不新增表）
- **不可信导入的边界 + 导入后 AI 状态重建**：文件大小 / 严格编码 / 路径穿越 / symlink / 压缩比 / 条目数与深度由纯函数**单点**校验，
  畸形与超限**安全失败且不留半导入**；重建流程分批（≤6 章且 ≤12000 字）、逐批基线、
  **证据必须能在原文定位**（任一项不过整批拒绝）、抽取先落候选，**确认是作者动作**并按批短事务原子应用
- **完整长篇正文处理**：不再在 6000 / 12000 字处截断——分段计划 + 覆盖清单 + 断点续跑 + 取消；
  单请求路径也不再重复调用模型（此前同一任务会真实调用两次，属隐性双倍计费）
- **共享资料库（跨作品参考资料）**：把作者指定目录 **dry-run 扫描后再导入**共享资料根，作品打开开关后新增门控层
  「参考资料（非本书事实）」，模型可用 `novel_library` 把被预算裁掉的原文查回；资料**永不 canon**。
  展开说明见上文「OpenViking 共享记忆」一节
- **落地后独立重审（不继承上一轮的 PASS）**：抓到并修掉 3 个真实缺陷——① 作品还没有文风档案时
  `GET /api/novel/style/profile` 必 500（`server.js` import 列表漏了一个符号，使该功能在"首次分析前"整卡不可用）；
  ② "先审稿再应用 → 按清单修稿"在**单请求路径**永远出不了差异预览（补丁解析写死了一个在单请求下为空的字段）；
  ③ 4 个测试直连隔离库未设 `busy_timeout` 的偶发假红。修复全是最小改动，未改 prompt 语义 / 模型路由 / 预算 / 注入字节
- **方向驱动检索 + 索引层化（2026-09-29）**：已确认的写作方向作为**检索输入**随装配请求传入（≤400 码点，仅影响
  资料召回与索引候选发现，不改正典查询 / 预算 / 阈值，**零新增规划模型调用**）；新增**资料索引**（`library_index`，
  按 sha256 增量维护）与**小说资产索引层**（12 张 `novel_index_*`：第一梯队角色 / 事件 / 伏笔可用，二 / 三梯队仅建结构
  与预留接口），两类索引**默认关闭**、可重建、作者侧维护（模型侧写 403）。**检索计划**并发查多个索引但**先汇总后装配**——
  只给唯一装配器准备输入，不新增编排层、不绕过它；`retrieval_stats` 把「资料召回次数」与「索引查询次数」**分开统计**，
  缓存键含方向 hash 与索引版本 / schema。保守落地：计划开启**不改变既有层内容**（assembled 逐字节一致，实测），
  「用索引替代全量读取」留待后续梯队；证据 `.p1-baseline/test-retrieval-plan.mjs` 65/65、`.p1-baseline/test-direction-retrieval.mjs` 47/47、`.p1-baseline/test-library-index.mjs` 19/19
- **发布面**：创作插件 **0.16.0**（26 个 `novel_*` 工具 / 75 条端点声明，三处版本一致）、
  Host Contract **1.12.0**（60 张表）；离线检查清单 **32 → 49 条**（依次新增隔离实例、负向对照、迁移幂等与方向 / 索引专项检查，全部零计费）
- **验证**：离线 **49/49**、前端执行验证 **307 PASS / 0 FAIL**、真实浏览器 E2E（Edge headless + CDP，2026-09-28 独立重审轮）**19/19**、
  隔离实例总回归 54 通过 / 1 未通过 / 0 跳过（唯一未通过是**先于本轮存在**的连续性预检真实数据对照，
  已如实记在 docs/post-implementation-issues.md）；付费实测在作者授权预算内（8 次调用 ≈¥0.035）
- **未完成 / 未预演（如实记录）**：真实 OpenViking 的**写型双闭环**仍需专用 namespace 授权（离线 stub 已覆盖边界 38/0；
  资料链已用**真实 OV** 在隔离实例上验证 18/18）；CI 的 `ubuntu-latest` 两格本机无 Linux 可预演，首次真跑若红要修脚本而非放行整格

## 🛠️ 之前更新（2026-09 · 主体 V2：上下文可追问 + 压缩输入修复 + CI）

这一轮把「模型到底看到了什么」从**只能翻日志**变成**可追问、可核对**，期间**没有改动生成行为**：
同一批 50 个装配用例（6 部作品 × 5 种模式）的提示词正文逐字节 **50/50 相同**，热/冷路径 p50 差异在噪声内。
完整报告：docs/main-v2-upgrade-2026-09-24.md。

- **上下文身份与完整性**：每次装配产出 `context_id`（内容哈希）与 `context_request_id`（本次装配的身份），
  并由 `/api/novel/context`、`/api/ai_context` 两条端点下发；清单与**真正发给模型的文字**必须逐字节对得上
  （C1–C8 逐条重算 + 内容哈希复核）。不合格时不拦截生成（那会改变你的可见行为），而是**响亮记录**：
  `error` 级日志 + 响应字段 + 验收断言
- **每层可溯源**：14 个上下文层逐层声明来源 / 时间视角 / 知识范围 / 选择方式 / 为什么需要它 / 已知缺口，
  与「这次到底用了哪几条 id、检索命中了什么分数」合并进清单；裁剪优先级从既有的收敛顺序**派生**，不另设表
- **修掉一个静默的质量缺陷**：记忆压缩提示词引用了已被删除的 SQL 别名，「最近章节尾部」**永远是空的**——
  压缩器只能靠摘要工作，而新章的摘要往往还没生成，于是最新剧情最可能被漏掉（且摘要读起来照样通顺）。
  实测（只读对照）：真实库《雾都缝匠》提示词里的章节正文 0 → **912 字**，压力作品 0 → 700/912/1429 字
- **记忆压缩提示词组装箱**：整段组装搬进 `ai/memory-compress-prompt.mjs`（纯函数、可离线断言），
  模板逐字未改；「从头截断」改成**保前缀 + 取尾部**（不再把最新正文丢掉）
- **首次接入 CI**（`.github/workflows/ci.yml`）：离线 **32** 条 + 活实例 2 条（该轮是 32 条；此后扩到 49 条，见上文「测试与验证」），Windows/Linux 双平台，**零计费**；
  每个 job 开头先打**平台事实**（platform/release/arch/node/路径分隔符），ubuntu 两格本机没有 Linux 可预演——
  首次真红要**修脚本**，不许整格 `continue-on-error`（确需临时放行只对该 step 并注明）；
  依赖下限定为 Node **22.15**（实测：22.13 有 `node:sqlite` 但没有 `zlib.zstdDecompressSync`，
  而后者是「到底有没有花钱」那台审计工具的必需品——缺能力时它现在会**响亮报错**，不再静默报 0）
- **隔离包装器修掉一个真实缺陷**：`scripts/ci-isolated-run.mjs` 此前只把隔离变量给了服务端、没给被跑的命令，
  于是测试读的是另一个目录（封卷三条恒红）。修后 API 套件 **183 通过 / 0 失败 / 4 跳过**、插件冒烟 **39/39**
- **慢通道（harness）冷启动重新可测**：dsh 0.1.7 把与模型的线路换成了 **Messages API**
  （适配器发 `{base}/v1/messages`，官方根 `https://api.deepseek.com/anthropic`），而本仓的零成本
  「假 LLM」端点只实现 OpenAI 形状——于是冷启动测量全部变成「端点没收到请求」（一个把「走错端点」
  读成「没连上」的测量盲区，**不是**产品缺陷：生产走 dsh 自带 provider，线路没问题）。本轮给假端点补上
  Messages 形状与逐请求留痕 `hits[]`，实测**生产路径冷启动均值 4.4s**（样本 4.29–4.55s）、
  预构建产物比源码现场转译省 **≈2.2s**（`node .p1-baseline/probe-cold-start.mjs --runs 2`，自设假端点，零计费）。
  假端点默认只回正文；显式 `--tool-call` 后可以回**一轮**工具调用（两条线路都支持，判据只有一条：
  请求里已带工具结果 → 回正文，否则 → 回工具调用），于是「模型 → 工具 → 模型」的最小循环也能零成本复现：
  `.p1-baseline/probe-harness-tool-loop.mjs` 实测 **7/7**（断言含「工具结果里真的出现被请求的文件」，
  用来识破"工具被策略拒绝、却照常回灌 tool_result"这种假通过）。
  ⚠️ 诚实边界：它不做多步工具链规划，也不校验工具参数的业务语义
- **花钱总闸加了第二层（归属）**：零计费探针用本地假端点充当模型时，转录形态与"真调用"一模一样，
  总闸一度把自己的探针判成"花钱"（假红，见报告 4.7）。现在每条「拿到模型文本」的会话都必须**自证归属**：
  回环端点 + 端点实收请求数 ≥ 转录请求数 + 转录正文等于罐头正文 + 时段重叠，四缺一即红灯；
  探针打 `SYNTHETIC_MODEL_SESSION` 行自证，判据自检 **8/8**（含 5 条阴性对照，`node .p1-baseline/audit-llm-calls.mjs --self-test`）
- **许可证定案 MIT**（`LICENSE`）：与 dsh 一致；第三方资产（`vendor/models/bge-small-zh-v1.5-f16.gguf`，
  上游 `BAAI/bge-small-zh-v1.5` 模型卡亦为 MIT）单列说明。该 GGUF（**47.9MB**）**随仓库提交**——
  `.gitattributes` 标 `binary` 免得行尾转换，校验方式与"不想要就删掉"的路径见 [vendor/README.md](../vendor/README.md)

一轮完整的「只读审查 → 修复 → 复核」闭环（5 步，报告见 docs/code-review-2026-09-19.md 与 docs/code-review-2026-09-19-summary.md）。全程**质量优先**：没有为了"跑通"而降低 AI 文本质量、上下文连贯性或生成速度。

- **Q1（高）长期记忆压缩的"出场判定"只读章节头部 → 改为头尾各 2000 字**：`compressStoryMemory` 与 `agentMemoryGuardOf` 原先把每章正文截成 `substr(content,1,1500)`、再取前 500 字判断"这个角色 / 词条出场没有"。长章节里出现在 1500 字符之后、且章节摘要没提到的实体被判成"未出场"，护栏的 `mustKeep` 名单就漏掉它——压缩摘要可以**静默丢掉**该实体，而这份摘要要喂给之后**每一章**，属最难发现的累积性质量损失。现在两条路径共用同一份语料（`content_head` + `content_tail`，各 2000 字）；该判定是本地 SQLite/CPU 操作，**不产生 AI 费用**
- **Q2（中）压缩提示词不再"从头部截断"**：原先 `chapterText.slice(0,6000)` / `characterText.slice(0,3000)` 会把后期剧情与名字排序靠后的角色整段切掉。新增 `compactLinesWithinBudget()`（**覆盖优先**：先保证每一条都进得去，再按均分额度逐条截断），章节部分改为「**全部章节摘要** + 最近 3 章尾部」，角色 / 世界观改为紧凑列表
- **Q4（低）删掉前端"无预算"旧拼装兜底**：`aiContextBlock()` 只采用服务端装配器产出的 `assembled`；`loadAIContext()` 在旧服务端没返回 `assembled` 时回退到**唯一装配器** `GET /api/novel/context`，而不是回退到那段历史上会喂进约 **7.4 万字**（受预算约束的路径只有 2.4 万字）的前端拼装
- **R1（中）畸形 URL 不再抛穿请求处理**：`getPath(req)` 原先在 `try` 之外，非法百分号编码（如 `%E0%A4%A`）会抛 `URIError` → 既没有响应、也没有统一错误日志。现在解析失败记一条 `layer:'server'` / `kind:'http_bad_url'` 的 warn，并返回 **400**
- **R2（低）EPUB/ZIP 解压补上大小上限**：只限制压缩包字节数挡不住 deflate 的高压缩比。现在按中央目录里的声明大小先拒绝（单条目 **128MB** / 整包 **256MB**），`inflateRawSync` 另加 `maxOutputLength`，解压后再核一次实际长度
- **O1 空回复重试改成"质量阶梯"**：长提示词下 flash 的思考 token 会把 `max_tokens` 吃光、`content` 返回空。原实现第一次重试就直接把思考强度降到 `low`；现在**先保持原思考强度、只放宽输出上限**（≤16384），仍为空才降 `low` 兜底一次。`directAIWrite` 与 `streamAIDirectWrite`（成文轮）共用同一套阶梯
- **O2 `loadAIContext` 并发去重**：同一个 `workId:chapterId` 的在途请求复用同一份 Promise；并用 `fresh()` 保证切章后**不写入陈旧上下文**
- **C1 / F1 `workId` 回退口径统一**：取值统一为 `state.workId || state.work?.id || 0`，`fresh()` 与之同源——此前 `fresh()` 只判断 `state.workId`，个别状态下会把请求成功的结果**误判成切章**而不写入
- **遗留（未修，已如实记录在报告里）**：Q5 `computeFloor` 对 fixed 层截断提示语的核算口径（该函数当前不参与运行，只影响文档 / 工具口径）；R3 静态文件路径的字符串前缀判断（低风险）
- **验证**（本轮实跑，全部零计费）：前端执行验证 **153/153**、记忆压缩零损失护栏 **54/54**、模型自压缩记忆护栏 **37/37**、插件冒烟 **36/36**、`node --check` 4 个改动文件通过、编码扫描 **873 个文本文件 0 处非法 UTF-8**

## 🛠️ 之前更新（2026-09 · 模型统一与修稿提速版 v0.9.5）

- **模型统一为 V4.1 Flash（`deepseek-flash`）**：质量档不再使用上一代 `deepseek-v4-pro`；「质量优先」改由**思考强度**表达（`EFFORT_BY_TIER.quality = 'high'`，随 `GET /api/ai/policy` 下发）。理由与回滚方式写在 `ai/policy.mjs` 文件头（**不要再"顺手恢复"成 v4-pro**：那等于把质量基线静默降成与快档相同）。存量配置里的 `deepseek-v4-pro` 在启动时自动改写为 `deepseek-flash`
- **修稿提速（①：只改被勾选的问题段）**：AI 修稿从"整章重写"改为**补丁式**——模型只输出 `{"patches":[{anchor, revised}]}`，前端逐段定位写回；输出量从「整章长度」降到「改动段落」，配合模型切换把一次修稿从**8–10 分钟**压到一分钟量级。三条底线：畸形 JSON 仍能抢救、**定位不到的改动必须可见**（差异预览里列出，绝不静默）、解析失败自动回退整章重写
- **长任务超时单点化（③）**：新增 `LONG_AI_TIMEOUT_MS = 30 分钟` 并随策略下发，取代散落在前端 11 处 + 服务端 3 处 + harness 默认值的 `600000`；服务端上限 60 分钟不变。此前 10 分钟对"通读整章"偏紧（实测一条修稿跑到 505 秒仍在生成，距超时只剩 95 秒）
- **顺手修掉的静默漂移**：`db.js` 不再抄模型名（改从策略表取，并把"旧名清理清单"收进 `LEGACY_MODEL_NAMES`），`verify-ai-branches.mjs` 的扫描清单补上 `db.js`（此前它漏扫，工具永远报"0 处绕过"）；为 `docs/context-memory-analysis-report.md` 等四份历史报告**加了文首注记**（凡与本页/代码冲突处，一律以当前代码为准——正文按原样保留，作为当时的记录）
- **写作路径提速（实测驱动）**：每条 AI 写作路径的"慢"被拆成可测量的两段——模型生成 + 通道固定开销。实测慢通道（dsh）每个任务多花 **≈17–18 秒**（冷启动 + 智能体循环：微型任务 直连 0.6s vs 慢通道 17.9s；同一条真实蓝图提示词 19.1s vs 47.3s）。据此：
  - **蓝图轮改走直连**（省掉那 17 秒），两道保险：上下文被预算截断时**自动回退慢通道**（只有它能用工具取回被截断的原文）；直连失败/空回复也回退。
  - **直连通道内联"写作纪律"**（反 AI 腔、截断时只依据现有信息、不编造与设定冲突的内容）——慢通道的这部分优势来自插件人设，内联后两条通道纪律对齐（约 250 字，成本可忽略）。
  - **审稿保持慢通道，但把确定性红线扫描预先进提示词**（`POST /api/novel/scan`）：实测慢通道审稿报告里会出现「红线扫描零命中」，那是它调用 `novel_scan` 工具得到的确定性结论；直连没有工具，所以预先算好喂进去，工具优势即被抵消。
  - **修掉直连通道的真实缺陷**：长提示词下 flash 的**思考 token 会把 `max_tokens` 吃光**返回空内容（实测 9k 输入 + 4096/8192 两次都空手而归，`finish_reason=length`）。当时空回复会**压低思考预算（low）+ 放宽输出上限**重试一次，仍为空才回退慢通道。（**v0.9.6 起该阶梯改为"先保持原思考强度、仍空才降 low"**，见本页最上一条更新记录。）
- **批次 D：静默漂移与死代码清理**：`flushSave()` 未 await（批量生成可能把正在写的新章判成空章并覆盖）；取回结果在非写作视图时**静默 no-op** → 改为落草稿 + 明确提示；`closeModal` 漏清 `pendingAIApply/pendingReviewDiff`；服务端 `plainText` 收敛到 `text-utils.htmlToPlain`（同一章在"检索片段/字数"与"导出/记忆库正文"里文本曾不同）；参考面板的老 AI 写作入口（自带一套上下文拼装、无蓝图/质检/埋点）并入工具栏管线；追踪的 `close` 分支不递减 `pendingRequests`（客户端中止的操作永久 running）；记忆自动压缩触发点收口到两条正文写路径；`PORT` 与 harness-env 语义归一；补齐 `.mt-4`；删除死代码（`describeManifest`/`retrievalOf`/OpenViking `batchWrite` 及其队列分支、`server.js` 5 个死导入、13 个仅内部使用的 `export`）
- **测试自身的两处假象（一并修掉）**：`test-harness-env.mjs` 的"设置文件跟着专用 home 走"是**源码形状断言**，`DSH_SETTINGS` 改名为 `dshSettingsPath()` 后就静默失效了 → 改为**语义断言**（真调函数看它跟随哪一层），并借此发现实现里 `DSH_SETTINGS` 是模块加载期快照、与"每次现算"不一致（已修）；`api-test-suite` 的 L13 隐含假设"作业 1.2 秒内失败"（只在沙箱拦下子进程时成立）→ 改为断言不变量本身并记录实际分支
- **批量生成对齐交互路径的通道策略（每章省 3 次慢通道任务）**：上面「写作路径提速」只改了**交互**写作路径，批量生成那条路一直没跟过来——它每章要跑 **2–4 个慢通道任务**（蓝图 1 + 成文 1 + 字数补足 ≤2），而每任务有 **≈17–18 秒**的冷启动固定开销，10 章就是 **6–12 分钟纯开销**。现在蓝图轮与"小缺口补足"轮改走直连（与交互路径同一套判据与保险）：
  - **蓝图轮直连优先**：上下文被预算截断时**不**走直连（只有慢通道能用 `novel_lookup` 取回被裁掉的原文），直连失败/空回复也回退慢通道。
  - **补足轮按缺口分档**：小缺口（<15%）直连秒级补齐，大缺口才劳驾精写内核。
  - **成文轮刻意不动**：它同时承担事件/记忆入账与一致性核对（`novel_*` 工具），批量时没有人在旁边盯着；改直连就必须另造入账链路，而那条链路会与下一章的作业抢服务端的 2 个并发槽（抢不到就是 429，**提案静默丢失**）。因此这里的取舍是「只把中间产物搬出慢通道，质量链路一个字节不动」。
  - 净效果：每章慢通道任务数 **4 → 1**（典型 1 轮补足时约省 **52 秒/章**，10 章约 **8–9 分钟**）；收尾 toast 现在如实报出**本批用时与平均每章耗时**，让"提速有没有生效"当场可核对（而不是只能事后翻日志猜——长任务此前根本不会被打成 `slow`）。
  - 断言 `110a–110f`（用**相对口径**：慢通道任务数比回退路径正好少一次，不写死绝对次数），并做**双向变异测试**：关掉蓝图直连 → 只有 `110a/110b` 变红；关掉补足直连 → 只有 `110e` 变红。改动前的整文件副本留在 `data/backup-batchspeed-20260918223802/`（含逐字节校验与还原步骤）
- **正文写作主链路的两处修复（质量 + 白等）**：
  - **成文轮补上内联写作纪律**：`WRITING_DISCIPLINE` 此前只内联进**蓝图轮**与**审稿轮**，**成文轮是唯一漏掉的一轮** —— 后果是不对称的：慢通道成文靠插件人设补齐纪律，而直连成文（交互路径的默认通道）既没有人设、也没有内联纪律，只有装配上下文里的【写作风格红线】**词表**。"用具体动作/感官细节/对话潜台词替代模板句"这条**行为**纪律根本没进提示词，README 原先说的"两条通道纪律对齐"其实只在蓝图轮/审稿轮成立。现在三处同源同一份常量。
  - **成文流式直连的空回复不再变成"整章白等 + 报错"**：长提示词下 flash 的思考 token 会把 `max_tokens` 吃光、`content` 返回空（`README` 上文已实测）。`directAIWrite`（蓝图/质检/补足用）早就有"压低思考预算 + 放宽上限"重试，但**成文轮走的是 `streamAIDirectWrite`，它没有重试**——而且服务端此时回的是 `done` + `text:''`，旧实现把空 text 包成一个**真值对象**返回，调用方的 `if (!proseData)` **判不出来**，于是既不重试也不回退精写内核，直接抛"AI 没有返回正文内容"。现在：空回复 → 低思考预算（`low`）+ 更大上限重试一次 → 仍为空才抛错（错误带 `emptyReply`），由既有回退分支接管。（**v0.9.6 起该阶梯改为"先保持原思考强度 + 更大上限"、仍空才降 `low`**，见本页最上一条更新记录。）**半截流（有正文但没等到 `done`）保持原语义：抛错，绝不把残缺正文当成品交付。**
- **慢通道冷启动砍掉 ≈10 秒/任务（本轮最大的单点提速，零架构改动）**：用假 LLM 端点做**零计费**对照实验时发现，上面那个"≈17–18 秒"里**绝大部分不是 dsh 本身的启动**，而是 `scripts.dsh` 写的 `node --import tsx/esm apps/cli/src/bin.ts` —— **每个任务现场把 TypeScript 转译一遍**。同一个仓库里其实**已经构建好了** `apps/cli/lib/bin.js`：
  - 实测冷启动（子进程启动 → 模型端点收到第一个请求）：**12.6 秒 → 1.9 秒**；端到端 12.1 秒 → 2.0 秒。
  - **不是取舍**：两条启动路径用同一 profile 组合出的配置 `--dump-config` **逐字相同**（各 398 行、0 差异），所以人设/工具集/提示词一个字节都没变。
  - 防陈旧：产物存在**且不比源码旧**时才用；源码比产物新（改了没重建）就回退源码并在日志里说明原因（"悄悄跑一份旧 dsh"比"慢"更贵）。`apps/cli/src` 只有 6 个文件，每次任务的 mtime 检查开销可忽略。
  - 出口：`NOVELSTUDIO_DSH_LAUNCH=source|built` 可强制任一条路径。断言 `test-dsh-launch.mjs`（11 条真值表）；三个对照组的零计费端到端由 `probe-cold-start.mjs` 给出（手动跑，它要起真 dsh）。
- **验证**（数字为改动后实测）：前端执行验证 **153/153**、接口回归 **180/180（0 失败 / 0 跳过）**、离线配置链 **36/36**、策略单测 **22/22**、插件冒烟 **36/36**、编码扫描 **862 个文件 0 处非法 UTF-8**、`.p1-baseline/verify-all.mjs` 离线跑批 **38 通过 / 0 未通过 / 8 跳过（跳过=缺活实例或外部仓库，不等于通过）**；其余离线单测（装配器/同步闸门/上下文缓存/记忆护栏/编辑距离/harness 环境/每任务 settings/模型槽位/召回缺口/常驻热备池/dsh 启动路径）全绿，AI 分支核对 0 处绕过；迁移用"两次独立进程重开库"实测（v4-pro/chat → flash）；端到端跑在隔离实例上，**黑洞端点收到了真实请求**（证明 `DEEPSEEK_BASE_URL` 生效、零出海计费）
- **批量生成的"红线自检"补上告知**：批量路径此前只取慢通道的 `output`、把服务端已经算好的 `scan` 丢掉了（而交互路径会把它显示在结果弹窗里），于是批量写出来的章节命中了多少反 AI 腔词句**作者永远不知道**（红线自检没有别的展示面）。现在每章写完前对**成文+补足合并后的全文**跑一次确定性扫描（本地正则、零 AI 成本；不复用任务自带的 `scan`——那只是单次调用产出的片段），收尾 toast 如实给出「命中 N 处（章名 …）/ 自检通过 / 自检不可用」三种口径，并把每章命中数写进客户端日志；提案去处指路保持不变。附带：结束后立即刷新「📥 待确认提案」角标
- **第四轮重审**：对本次会话全部改动做了一次独立复核（3 个只读审查切片 + 我自己的逐文件复查），又修掉 10 项问题——其中两处是本轮自己引入的真实缺陷：S2 内联红线扫描**读错了字段名**（`h.word`，服务端给的是 `h.pattern`，提示词里实际是 `undefined×N`）、质量档的 `reasoning_effort` 在 `/harness/job` 入口被**静默丢弃**（"AI 自动创建小说"因此拿不到 high 强度）。完整清单、根因、被推翻的旧结论与防复发规则见 docs/self-review-2026-09-18.md
- **随后修掉的 4 项遗留**（重审报告里如实记为"未修"，之后单独处理）：
  - **修稿的章号归属**：差异预览绑定"这份修稿属于哪一章"，合并写回那一章（此前用"当前打开的章"——修稿要跑几分钟，期间切章会把 A 章的稿整篇写进 B 章）；底稿也按章取（目标章 ≠ 当前章时取那一章**已保存的正文**，不再拿另一章的段落去匹配补丁）；
  - **测试不再动作者实例**：`api-test-suite` 的配置写入段改为 `try/finally` 无条件还原 `ov_endpoint` / `dsh_repo`（此前中途抛错会把实例留在测试值上）；
  - **"跳过"不再冒充"通过"**：新增 `SKIP` 计数，汇总改为「通过 / 失败 / 跳过」，并单独列出未执行的项；
  - **隔离环境补齐**：`gate-env.mjs` 把 `OPENVIKING_CLI_CONFIG_FILE` / `OPENVIKING_CONFIG_FILE` 也指进隔离目录——此前那 4 条"写全局配置"的断言**永远只能跳过**，现在真的执行（实测作者真实的 `~/.openviking/ovcli.conf` 未被触碰）

> 📚 更早的更新记录（共 11 条：v0.9.4 及以前）已存档到 [docs/CHANGELOG.md](CHANGELOG.md)。

> 🔧 **AI 内核重构（2026-09-15，未发版）**：上下文装配器与模型策略从 `server.js`/`public/app.js`
> 抽成独立模块（`ai/context/`、`ai/policy.mjs`），后台任务迁到专用 dsh profile。
> **现状说明见 [docs/ai-core.md](ai-core.md)；全部文档索引见 [docs/README.md](README.md)**——
> 注意 `docs/` 里的**历史报告描述的是重构前的代码**，行号已过时。
> 一键跑完**离线**验证：`node .p1-baseline/verify-all.mjs`（需要活实例或外部仓库的检查会明确标成「跳过」，
> 跳过不等于通过；数字与命令见上一条「验证」）。

---


## 🛠️ 之前更新（2026-09 · 界面内新手引导版 v0.9.4）

刚下载仓库的人不用再读文档、不用设环境变量：**AI 设置页现在能把「完全体」需要的三件事直接在界面里配好**。

- **🧠 OpenViking 记忆库卡**：填地址 / 访问令牌、点「测试连接」即可用，「保存并生效」当场重建客户端（不需要重启服务）；卡上如实显示**这份凭证是从哪来的**（环境变量 / 本页填写 / `ovcli.conf` / `ov.conf` / 默认值），并提供「写入全局配置」——写 `~/.openviking/ovcli.conf` 前自动备份、只改 `url` 与 `api_key`、其它字段原样保留，读不懂的旧文件直接拒绝写入
- **🛠 本地创作内核（dsh）卡**：界面里就能告诉工坊「dsh 装在哪」，并检测它**在不在、构建好没有、像不像 dsh 仓库**；报错会列出按顺序找过的每一个位置。路径解析链：`NOVELSTUDIO_DSH_REPO` → 本页填写 → `DSH_HOME` → 工坊隔壁的 `deepseek-harness`
- **📦 工具与环境清单**：一张表说清 Node.js / dsh / 创作插件 / OpenViking 各自**是干什么的、装没装（真去磁盘看）、不装会少什么、去哪儿装**，命令一键复制；"装没装"来自后端检测，不是写死的文案
- **界面内帮助**：标题旁的小问号（`?`）与字段小字，悬停或键盘聚焦即可看解释——先覆盖新手最容易卡住的术语：创作上下文（历史名 SillyTavern）、作品/章节作者注、**剧情线↔大纲的关系**、长期记忆↔事件账本、章节蓝图、红线、上下文、直连 vs 慢通道
- **修复：点「查看上次审稿」必报 `plainText is not defined`**（v0.9.3 提交引入的既有缺陷：三处调用了一个**前端从来没有过**的纯文本函数）。改为 `editorPlainText()` —— 基于浏览器原生 `DOMParser`、**保留段落边界**（修稿差异预览按 `/\n{2,}/` 分段，压平会让整章变成一个段落）；并新增**派生式护栏**：前端测试会把仓库所有服务端 `.js` 的函数名收集起来，凡 `public/app.js` 调用却自己没定义的（"幽灵调用"）一律判红——这条护栏经变异测试验证（把 `plainText` 放回去它确实会红，而它的第一版因为读错目录恒为空、假绿）
- **验证**：接口回归 **177/177**、前端执行验证 **76/76**、离线配置测试 **32/32**；本轮验证**零真实模型调用**（隔离实例 + 黑洞端点零连接 + harness 子进程被沙箱拦下）

---

## 🛠️ 之前更新（2026-09 · 运行追踪版 v0.9.3）

- **🐞 运行追踪（新功能）**：顶栏「🐞 运行追踪」一键开始 / 停止录制，把界面上的每一次操作记成一条记录，回答「这一步跑了哪些代码、在哪一行、花了多久、得到什么结果」——按业务语义归并操作、前后端同一条时间线（`X-Trace-Op` 头 + 后端 `AsyncLocalStorage`）、直连 AI 通道逐次采集 Token 用量、业务主干函数级埋点、高频工具函数只累计次数与耗时；明细写 `data/debug/trace-*.jsonl`（自描述会话文件，默认保留最近 20 个），支持边录边看、历史回看与导出 JSON
- **不记录正文**：所有参数与返回值只落「形状摘要」（类型 / 长度 / 字段名 / 关键 id），绝不写盘小说正文与提示词正文；单次操作节点超上限（默认 2000）自动截断并在界面标注；忘关保护由前端心跳 + 后端 20 秒兜底自动停止
- **长任务续接与结果取回**：AI 写作 / 审稿的成稿草稿与审稿报告一律落库，刷新页面或切换章节后编辑器顶部出现「取回」条——可续接仍在跑的任务，或取回已完成的结果并应用；「已完成未应用」标记统一走「服务端写标记 + 本地列表同步刷新」，不再常驻
- **harness 并发与互斥修复**：`runHarnessJob` / `resumeHarnessJob` 的「检查—置位」竞态窗口用 try/finally 收口（GET 失败等提前 return 也不再泄漏锁）；只有需要改写 `settings.yaml` 的任务才串行，其余并行
- **思考强度可调 + 模型分工校正**：新增 `reasoning_effort`（`off | low | high | max`，进入全局互斥前先校验非法值并给出明确报错）；三档创作工作台统一 `deepseek-flash`，差异体现在思考强度而不是换模型
- **上下文按用途瘦身**：`novel_context` 新增 `settings` 模式（设定类生成只去掉当前场景 / 蓝图 / 前文衔接层，质量层零丢失）；headless profile 关闭与写作无关的通用工具（pwsh / 子代理 / 计划模式 / skill 等），省下的上下文留给创作
- **验证**：接口回归 **147/147**、前端执行验证 **34/34**、插件冒烟 **32/32**；运行追踪另经三轮「追踪记录 × 运行日志」交叉对账复核（见 docs/run-trace-review-round3-2026-09-14.md）

---

## 🛠️ 之前更新（2026-09 · 新人体验优化版 v0.9.2）

依据《新人使用体验报告》（docs/novice-experience-report.md）修复 13 项问题：

- **AI 写作中文编码修复（P0）**：harness 任务不再经 pnpm→cmd.exe 启动（中文 prompt 会被 ANSI 损坏成「?」），改为按 dsh 仓库 `scripts.dsh` 定义直接 node spawn；headless 插件 baseUrl 改 `NOVELSTUDIO_BASE_URL` 环境变量优先，多实例不再串写主库
- **AI 失败可见**：AI 写作异常/空输出时弹错误框并回显 AI 原始输出尾部，不再静默失败
- **记忆库防串作品（P0）**：作品级 OpenViking 目录标识（works.ov_uri + 新作品自动分配随机目录名），旧作品保持原目录；同步全部改单文件 replace 写入（服务端 batch 对新建文件返回 404、upsert 不被支持），实测四类文件完整落库
- 相关度显示修正（不再出现「8800%」）、后台标签页不再被误报「主线程阻塞」、测试连接结果驻留显示、AI 通道慢请求阈值放宽至 10s、示例导入提示按「设定词条/世界观词条」双口径、ST 设置页词条体系说明、关闭服务确认文案口语化、侧栏折叠按钮加提示、语义召回过滤目录元数据与空占位
- 修复详情见 docs/fix-summary-2026-09-06-novice.md

## 🛠️ 之前更新（2026-09 · 统一日志系统版 v0.9.1）

- **统一日志系统**：双写（SQLite + 滚动文件）、全层覆盖（服务端/harness/AI/OpenViking/插件进程/浏览器前端/进程级）、错误+卡顿+慢操作主动监测、每条日志带时间/技术栈层级/代码位置/文件地址
- 侧栏新增「🧾 日志」页：按级别/层级筛选、搜索、统计、堆栈展开、清空
- 冒烟测试扩至 30 组（新增日志系统 7 组断言：lifecycle/远端上报/非法层拒绝/筛选统计/文件落盘/500 入账/清空）

## 🛠️ 最近更新（2026-09 · OpenViking 共享记忆版 v0.9.0）

- **共享记忆库语义化**：六类小说数据向量化入库（本地 bge Embedding），上下文装配与正文写作提示词新增「相关记忆检索（语义召回）」层（可预览、可开关），全局搜索与 novel_lookup 叠加语义结果
- **增量同步**：写操作防抖自动同步到 OpenViking（离线 pending 队列自动重放），全量建索引端点 + 启动自动补索引
- **dsh 双通道共享记忆**：headless profile 安装 `@openviking/dsh-memory-plugin`（与 GUI 同版本 0.2.1），写作任务会话自动采集进共享记忆库，peer 归属固定为工坊
- 冒烟测试扩至 23 组（新增 OpenViking 语义集成禁用模式断言）

## 🛠️ 最近更新（2026-09 · 上下文质量与性能优化版 v0.8.0）

- **评分制出场角色 + 别名命中**：出场角色改为评分制选择（剧情线关联/正文命中次数/蓝图·作者注·事件提及/最近出场/关系网），上限 16、兜底按最近出场优先；角色卡新增「别名/称呼」字段，单字 CJK 名称按词边界匹配，杜绝「云」命中「云彩/李云」式误报
- **角色卡核心保底**：出场角色卡层不再整层头部盲截（旧实现会把靠后的角色整卡切掉），改为逐卡截断、每卡名字/身份/性格/当前状态必保
- **上下文预览页签**：写作页参考面板新增「上下文」页签——预览 AI 实际收到的分层装配与出场角色名单，勾选即可强制带入某角色（章节级覆盖）
- **角色状态闭环**：一致性核对为每个出场角色附带相关最近事件；AI 用 `novel_event_add(kind="character")` 记录状态变化，角色面板「⏱ 状态事件」一键同步为当前状态
- **性能与稳定性**：上下文装配内存缓存（任何写操作自动失效）、长章节按需转换纯文本、补齐人物关系/剧情线角色索引、dsh 工具 GET 连接失败自动重试；冒烟测试扩至 22 组并新增 120 章+50 角色装配基线

## 🛠️ 之前更新（2026-09 · 插件体检补强版 v0.7.0）

- **全面体检对齐**：以 v0.6.0 为基准逐项核对插件与工坊代码，修复 4 处漂移（安装脚本工具清单、扩展指南示例版本、DSH_HOME 语义注释、旧版 preset 残留清理）
- **红线界面化管理 + 整词豁免**：写作页参考面板新增「红线」页签（查看生效清单 + 「⚙️ 管理红线」弹窗增删改）；每条红线可配豁免词（如「眸 → 豁免 眼眸/回眸/眸色」），扫描时整词放行不再误杀
- **正向风格契约**：作品设置新增「正向风格要求」，随红线一起进入 AI 写作上下文——不仅避免 AI 腔，还主动追求你要的风格
- **记忆版本管理界面**：长期记忆页「🕘 历史版本」——版本列表、一键回滚（自动备份当前）、与当前摘要的句子级差异预览（红=旧有/绿=新增）
- **dsh 伏笔状态工具**：新增 `novel_foreshadow_update`，GUI 会话里可直接标记伏笔已回收/废弃/恢复
- **串作品防护**：蓝图/审稿/正文写回端点校验 work_id 与章节归属；`novel_context` 去除盲截断（完全对齐服务端分层预算）
- 冒烟测试扩到 20 组断言，双仓文档同步

## 🛠️ 之前更新（2026-09 · backlog 完成版：审稿闭环/伏笔面板/批量生成/导入导出）

- **审稿→修稿闭环**：AI 写作结果弹窗新增「🔍 先审稿再应用」——自动生成审稿报告（总评/问题/优点）→ 逐条勾选确认或忽略 → 按确认清单修稿 → 段落级差异预览（新增绿/删改红）→ 合并到正文（旧稿自动存历史版本）
- **伏笔/叙事线索面板**：写作页右侧参考面板新增「伏笔」页签——未闭合/已回收/已废弃分组、点击跳转埋设章节、一键标记回收/废弃/恢复
- **批量章节生成**：总览页「⚡ 批量生成」从第一个空章节顺序生成 1-10 章（每章自动蓝图→成文→按目标字数补足→写回），可随时停止，失败即停且已完成章节保留
- **TXT/EPUB 导入**：「我的作品」页「📥 导入作品」支持 TXT/Markdown（按章节标题自动拆章）与 EPUB（零依赖 zip 解析、按目录拆章），自动新建作品
- **导出**：整书 TXT、整书 Markdown、单章 TXT（总览页与正文工具栏）
- dsh 侧新增 `novel_review` 工具与审稿纪律（v0.6.0）

## 🛠️ 之前更新（2026-09 · 借鉴 AI-Novel-Writer 的创作流程升级）

- **章节蓝图（写前规划）**：AI 写作流程升级为「澄清需求 → 自动生成章节蓝图（场景目标/情节点/冲突与转折/角色状态变化/钩子/参考设定）→ 弹窗确认可修改 → 按蓝图成文」一气呵成；蓝图落库后随上下文带入、作为一致性核对锚点，生成失败自动降级不阻塞
- **每章目标字数控制**：作品设置新增每章目标字数（默认 2000，可 3000/5000/自定义）、总章数、故事结构、叙事视角；章节可单独覆盖目标字数；成文不足目标时自动续写补足（≤2 轮拼稿），结果弹窗按目标对比提示
- **检索增强**：全局搜索支持多关键词 AND 匹配、名称/标题加权排序、片段定位与关键词高亮、按类型分组展示
- **dsh 侧同步升级**：新增 `novel_blueprint` 工具（GUI 会话保存蓝图），创作人设补入蓝图与目标字数纪律（v0.5.0）

## 🛠️ 之前更新（2026-09 · 内置创作插件升级版）

- **创作插件完全内置**：novel-writing 插件源码收进 `harness-plugins/novel-writing/`（工具/人设/安装脚本/清单/冒烟测试），与工坊同仓维护；`install.ps1` 改为区块合并安装（升级不再覆盖你 handless profile 里的其它 patch，旧版区块自动识别移除，支持 `-DryRun`/`-Uninstall`）
- **入账提案确认**：headless 生成任务里 AI 的事件/记忆入账先落提案，作者在「AI 写作结果」弹窗或「长期记忆 → 📥 待确认提案」确认后才会写入作品账本，杜绝 AI 自作主张污染账本
- **伏笔闭环**：事件账本支持伏笔状态与回收关联（`novel_foreshadows` / `novel_event_add(resolves_event_id)`），上下文自动携带【未闭合伏笔】层
- **一致性核对**：新增 `novel_consistency` 工具与 `/api/novel/consistency` 端点，成文后核对未闭合伏笔/出场角色状态/最近事件 vs 正文
- **正文写回**：新增 `novel_chapter_save` 工具与 `/api/novel/chapter_save` 端点，成稿写回章节（旧稿自动存历史版本，返回红线扫描）
- **上下文分层预算**：`buildNovelContext` 每层独立上限、红线/角色卡保底、总量收敛截断；超长记忆标注压缩提示；记忆版本每作品保留最近 200 个自动剪除
- **红线扫描升级**：支持跳过引号内对话（`skip_dialogue`）、红线模式长度/正则校验、事件按 `dedup_key` 幂等去重
- **模型切换竞态修复**：harness 模型切换改为互斥 + CAS 还原，并发任务不再互相覆盖全局 settings.yaml
- **本地安全加固**：服务端不再返回 `Access-Control-Allow-Origin: *`（跨源页面读不到本地 API Key 与作品数据）；浏览器跨源写请求一律 403；请求体上限 2MB
- **冒烟测试**：`node harness-plugins/novel-writing/test/smoke.mjs` 一键自检 10 组核心链路（不依赖 dsh/模型/API Key）

## 🛠️ 之前更新（2026-09 · 真人体验测试修复版）

基于真实浏览器逐页操作 + 一次真实付费 AI 生成的体验测试，本轮修复了以下问题：

- **字数统计口径统一**：带格式的正文不再把 HTML 标签算进字数（此前“保存说 298 字、加载变 431 字”的跳变已消除）
- **全局搜索片段去标签**：正文结果片段剥离 `<h2>` 等 HTML 标签，并按查询词位置截取
- **AI 角色入库字段清洗**：AI 输出 `姓名：：周屿` 这类双冒号格式只剥一层导致的脏前缀（名字变成“：周屿”）已修复，入库前逐字段清洗
- **作品卡片简介截断**：卡片简介最多 3 行；工作台 / 自动创建的作品简介自动摘要化，不再把整篇 Markdown 塞进简介
- **AI 写作先确认再扣费**：工具栏「✍️ AI 写作」新增需求确认框（含「直接开始」），与设定类 AI 生成的交互保持一致
- **AI 进度卡改进**：过滤内核内部提示词（反 AI 腔红线清单等协议文本），只显示人话进度；新增「停止」按钮，可取消运行中的 harness 任务（`POST /api/harness/cancel`，杀掉 dsh 进程树）
- **界面文案修复**：剧情线空状态两处互相矛盾的提示统一；首页作品列表不再与「🧪 示例小说」区块重复显示《雾都缝匠》
- **进度卡常驻 bug 修复**：`display:flex` 覆盖 `hidden` 属性导致右下角悬浮框无任务时也常驻的问题已修复
