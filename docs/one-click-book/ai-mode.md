# 一键成书 · AI 模式（autopilot）

> 本文描述 **AI 模式**的实现与边界。旧的**离线确定性成书**（`ai/one-click-book/` + `book-project/`）
> 继续保留、继续可跑，两者的模式、证据链与费用口径**明确区分**。
>
> 关键词：run-scoped 授权、逐章执行、复用唯一上下文装配器、真实 usage、预算/次数上限、断点恢复、
> 只导出已提交章节、唯一章题规则（F016）、整书一致性审读（可选）与作者决定门禁。

---

## 一、两种模式，不要混用

| | 离线确定性模式（旧） | AI 模式（autopilot，新） |
| --- | --- | --- |
| 入口 | 旧 API（兼容保留，不再由新页面渲染浮动面板） | 侧栏 **⚡ 一键成书** 独立全屏视图 / 新 API；`one-click-book.js` 仅负责旧缓存清理与 Alt+B 快捷键转发 |
| 生成方式 | `core.composeChapter()` 抽取式组装，**零模型调用** | 逐章真实模型调用（直连 `callAIStream` 或 Harness） |
| 目标数据源 | `book-project/` 文件树 | 正式 SQLite 作品库（`works/chapters/...`）+ 正式章节版本链 |
| 费用 | 0 | 真实 usage 计费；未知时显示未知（绝不当 0） |
| 导出 | `book-project/export/*` + 审批 hash | `book-project/ai-runs/<run_id>/export/*` + 逐章/交付 hash |
| 状态 | 文件 `.job/state.json` | `ocb_runs / ocb_steps / ocb_events / ocb_usage / ocb_decisions / ocb_exports` |

旧端点的路径、状态机、审批 hash、证据链与门禁**没有改动**；新端点与旧端点在同一 `/api/one-click-book`
前缀下并存，旧路径不认识的动作返回给旧路由器处理。

---

## 二、绑定关系（为什么不是"假成品"）

一次 AI 运行至少写死下面这些标识，并贯穿事件、账本、决策与导出：

```
run_id ── work_id ── chapter_id
   │        │           └─ 正式 chapters.id（不是 book-project 里的章节文件）
   │        └─ 正式 works.id
   ├─ config_id / model / reasoning_effort（作者已保存的配置，不接受浏览器提交凭证）
   ├─ channel（auto / direct / harness）
   └─ idempotency_key（唯一约束）
```

- 生成正文最终写入 **正式 `chapters.content`**，并在同一事务里留历史版本、记录时态修订
  （`afterTemporalContentSave`），与手动「AI 写作 → 采纳」路径共用同一批原语。
- 每章上下文来自 `buildNovelContext()`（`ai/context/assembler.mjs`），记录 `context_id`、
  逐层 manifest 摘要、`integrity` 与来源；**前端不拼上下文、不拼 prompt**。
- 跨作品章节在 `buildContext` / `saveDraft` / `saveBlueprint` / `commitChapter` 四个入口
  都会再校验一次 `chapter.work_id === run.work_id`，不满足即 `CROSS_WORK_CHAPTER`。

---

## 三、新建作品向导（8 步）

`name → basis → world → cast → plot → style → automation → confirm`

- 第一步**作品名称为空**：只能停留，不创建空作品、不调用 AI（HTTP 400 `INVALID_STEP`）。
- 每一步保存都写 `ocb_wizard_sessions.data_json`；刷新浏览器 / 重启服务后按 `wizard_id` 恢复。
- AI 补全设定/角色/剧情线：`POST /wizard/:id/suggest` 返回**候选**（附来源与本次调用费用），
  不写任何正典；作者确认后 `POST /wizard/:id/apply-candidates` 才落正式表。
- 第八步展示：预计章节、调用次数（P50/P90/最大）、输入/输出/reasoning token、缓存影响的说明、
  P50/P90/最大费用、价格表版本与生效时间、不确定性的来源、模型/通道/预算。
- 只有 `POST /wizard/:id/confirm`（`confirmed=true` + 估算时拿到的 `consent_hash`）才：
  1. 在**一个事务**里创建作品、卷、章节骨架、设定、角色、契约、红线、样文与作者意图；
  2. 构造最终 run-scoped 授权（`consent_json` + `consent_hash`）并创建 run；
  3. 启动逐章执行器。
- 名称为空/未确认/授权 hash 不一致都不会创建 run，也不会产生付费调用。

### run-scoped automation consent（服务端可验证）

`consent_json` 覆盖**会改变花钱或写正典行为**的所有字段：预算（微元）、调用次数上限、覆盖/跳过规则、
事件/记忆是否自动提交、自动修复与每章上限、审稿开关、章节范围、估算版本与价格表版本。
`confirm` 要求回传估算时下发的 `consent_hash`；在估算之后改过设置 → `409 CONSENT_HASH_MISMATCH`。
浏览器之后无法用一个布尔值扩大授权范围：执行器只读数据库里的那条 run。

- **整书一致性审读授权（可选，默认关闭）**：向导「自动托管策略」新增复选框「整书一致性审读（完成后多一次调用，只报告不自动改文）」（`#ocbv-auto-book-audit`），默认不勾选。只有开启时 `normalizeAutomation` 才写 `book_audit_enabled: true` 并进 consent `flags`（范围扩张：多一次付费调用，因此进 `consent_hash`）；关闭/缺省时不新增键，旧 automation 形状、consent 形状与 hash 逐字节不变。前端始终显式提交该布尔值；取消勾选时 `validateStep('automation')` 在 patch 写 `book_audit_enabled: false` 以浅合并清掉已存的 `true`，归一化后再丢弃该键——既能真正关掉旧授权，也不改变关闭态的 consent 形状/hash。

---

## 四、已有作品：先确定性预检，再补齐

`POST /wizard/:id/preflight`（只读、不调用模型）按五组输出逐项结论：

1. **基础信息**：名称/简介/视角/目标章节数/每章字数/文风与红线；
2. **结构**：卷、章节、空章、标题、顺序（position 唯一性）、蓝图覆盖、章节契约、异常目标字数、版本历史；
3. **设定**：世界设定、术语、角色、关系、知识边界、题材分类；
4. **剧情与故事状态**：剧情线、事件、长期记忆、伏笔开闭、未处理提案、故事状态开关、快照、校验、失败修复；
5. **AI 与工具**：写作路由、可用配置、通道可用性、故事工具表齐备度。

每项返回：`status(PASS/WARNING/BLOCK)`、`severity`、`message`、`evidence`、`suggestion`、
`est_calls`、`needs_confirm`、可选 `fill` 与 `jump`。**每项都带 `jump`**，值是主界面的设置位置
（`work-info` 作品信息、`outline` 大纲、`detail` 细纲、`terms` 设定库、`characters` 角色、
`memory` 长期记忆、`st` 创作上下文、`story-state` 故事状态与披露、`temporal-settings` 时态引擎设置、
`ai` AI 设置、`writing` 写作台、`works` 我的作品）；界面「去补齐：X」按钮交给 app.js 的
`window.NovelStudioOpenSetting(workId, target)` 先切到本向导的作品，再切视图/页签（已有作品向导只有
work/preflight/style/automation/confirm 五步，角色/设定/大纲 这些不是向导步骤，旧实现点了没反应）。

- `BLOCK` 不允许确认；`WARNING` 必须显式 `accept_warnings=true`（警告 ID 记入授权）。
- 确定性补齐动作：`create_volumes`、`create_chapters`、`set_work_meta`、`apply_style`。
- AI 候选：`suggest_world/terms/characters/plotlines/outline` → 展示 → 作者确认 → `apply-candidates`。
- 补齐后重新扫描；**"跳过"不会把阻塞项伪装成通过**，它只会留在警告区并进入授权记录。
- 任何会改变作品结构或设定的补齐/候选写入都会清空旧预检与费用估算；必须重新扫描、重新估算并使用新的授权 hash，旧风险结论不能复用。自动化策略变更会清空费用估算，确认仍需使用新的 hash。

---

## 五、逐章执行链路

```
CONTEXT（复用装配器）
  → PREFLIGHT（预算/次数/章节归属/已有正文规则）
  → BLUEPRINT（缺失才生成；已有则复用，不重复计费）
  → PROSE_GENERATION（流式；只落"草稿"，不是正典）
  → REDLINE_SCAN（确定性）
  → CONTINUITY_CHECK（复用 continuity-guard 与作者阈值/豁免；unknown 不算通过）
  → QUALITY_CHECK（篇幅/段落/红线/连续性硬冲突/蓝图误当正文/正文 lint + 事实核对闸）
  → DSH_REPAIR / REPAIRING（阻断项有界修复：DSH 运行时修复优先、模型回退共享一轮 repairs_used；修完重跑全部检查）
  → 建议修复（建议项仅一次：DSH 优先/模型回退，变差回滚原稿；不阻断）
  → AI_REVIEW（2026-12-22 前移：提交前语义复核；逐字校验通过的 major → SEMANTIC_REVIEW_MAJOR 进入阻断修复循环，复检同哈希复用）
  → STATE_PROPOSALS（事件/记忆先落 pending 提案；超限一轮有界纠正，仍超限阻塞不裁剪；自动提交需授权）
  → COMMIT（通过门禁后才写正式正文；历史版本 + 时态修订 + 草稿标记；可同事务落事实账本 fact_ledger）
```

> 全部章节提交完成后、`FINAL_REVIEW` 之前，若本次 run 授权开启整书一致性审读，还会执行一次 `BOOK_AUDIT`（见「整书一致性审读（可选，默认关闭）」小节）；它不改逐章链路，也不新增状态机状态。
> 2026-12-22（C3 方案 B）：逐章 `AI_REVIEW` 已从 COMMIT **之后**前移到 COMMIT **之前**（见「生成/质检语义闭环（2026-12-22，P0-2）」）；`BOOK_AUDIT` 仍在全部章节提交后执行。

- 每章的每一步都落 `ocb_steps`（`status / attempt / input_hash / output_hash / context_id / detail`）。
- 正文在生成完成后**立即落草稿**（`chapter_save_versions.kind='draft'`），因此浏览器关闭/进程重启
  都能从断点恢复；草稿在完成页/预览里**不会**被当成正式正文。
- 质量门禁失败且修复达上限 → `BLOCKED`，正文**不写入**；失败阶段/章节/原因/证据在界面与事件里可见。
- 蓝图/正文/提案的模型调用都走宿主的 `callAIStream`，因此红线扫描、finish_reason、usage、
  思考心跳与手动「AI 写作」路径**同源**。

### 上下文与故事状态

- `buildNovelContext(workId, chapterId, 'full')` 产出 `assembled`、`context_manifest`、`context_id`、
  `context_integrity`、`context_envelope`；运行记录只保存**摘要**（层 id / 裁剪量 / 来源 id），
  不把完整 prompt 写进事件或日志。
- 未来章节不会进入上下文（装配器既有的时间边界规则）；跨作品召回由装配器与召回来源校验共同拦截。
- 故事状态：事件/记忆/伏笔一律先落提案。`auto_commit_*` 打开时由执行器调用既有
  `settleProposals(..., action='apply')`，并把这次自动决定写入 `ocb_decisions`（含 `automation_scope`
  与 evidence refs）。快照/校验/版本历史仍然在这些原语内部生效。

### 题材内全权设定变更（2026-12-19）

- 题材边界是唯一内容硬门禁：现实/低幻想下出现超自然、系统、异能、修仙、魔法等元素，质量门禁产
  `GENRE_BOUNDARY_VIOLATION`（可定向修复；修复后仍越界则阻断，不提交）；AI 不能修改作品题材边界本身。
- 题材内 AI 拥有完整创作权：新增/修改/删除设定、角色卡状态、角色增减（归档，不物理删除历史）、关系、
  知识边界、剧情线、伏笔埋下/回收、事件与记忆。旧的 `auto_commit_events/memory` 授权语义不变；新能力走
  change set 通道并在每章提交事务内自动生效，无需逐章作者确认。
- 每章链路新增：蓝图阶段可输出 `canon_changes` → 宿主 `stageCanonChanges` 建/取草稿变更集（返回
  `canon_block`）→ 成文提示词注入“本次草稿设定变更（与旧上下文冲突时以此为准）” → 成文后状态提案可输出
  `canon_changes` → `appendCanonChanges` 追加 → `COMMIT` 携带 `canon_change_set_id`，服务端在同一事务内
  应用设定变更（`commit.mjs` 仅在字段非空时纳入校验/digest/回执，旧命令摘要逐字节不变；带字段但未接
  适配器 fail-closed）；断点恢复从 BLUEPRINT/STATE_PROPOSALS 明细取回 `change_set_id`，不重复 stage/append。
  成文后 append 失败时区分两类：校验/题材边界/集合归属不符以及 canon store 事务内的 `CanonError`
  （如 `ENTITY_NOT_FOUND` / `MISSING_FIELDS` / `INVALID_STATE` 等，事务已回滚、未写入任何变更）等
  **确定性业务拒绝**把 `canon_append` 标记置为 `failed` 并清空重放载荷，重试会**重新抽取**；超时/崩溃等
  副作用可能已发生的失败仍保留 `pending` 标记与 `changes`，重试按同一幂等键重放（同一批变更不重复追加）。
- 题材线索与分类口径（R5-02 / R5-03）：`ai/genre/clues.mjs` 以共享语境框架排除现实普通义（故事/传说/表演/
  装扮/图案/食品商品名/景区照片，如「妖怪的故事」「戏里扮魔王」「恶魔图案的T恤」「这个牌子的恶魔铁板烧很辣」），
  英文 `System` 只认人物主语的 LitRPG/系统文句式并排除 `System administrator/update/user account/clock/service/operator/tray`
  等复合词；普通句零命中且不把 `world_mode` 翻成 `low_fantasy`，高置信正例（妖魔横行/恶魔在午夜现身/他是个妖怪/
  一只妖怪出现了/降妖除魔/主角自带金手指/绑定系统/系统面板/`He was bound to the System`）仍命中。题材 key 与默认手感
  只在 `contract.mjs` 的 `resolveGenreKey` / `inferToneForGenre` 一处定义，`rhythm.mjs` 复用并保持导出兼容：
  `近未来悬疑`、`古代异能`、`都市异能`、`魔法` 等自定义题材在契约块与节奏块得到相同的 `genre_id`、`world_mode`
  与四键 `tone`（mystery/history 默认 `meme=off`，其余四项 light）。
  R6-02 / R5-02 残留：现实昵称/成语（混世魔王、小魔王）、水果品种（金手指葡萄）、英文被动 `selected/chosen by the System`
  与 `System selected/chose` 不再单独命中或翻转推断；`金手指` 只在系统文共现（自带/绑定/拥有/获得…+金手指、金手指是系统/面板等）时命中。
  `genre` 字段与「这是一部系统文 / 类型：系统文」等自述题材不被作品指称掩码抹掉：`系统文/重生文/穿越文/转生文/御兽文/武侠小说/灵异小说`
  判 `low_fantasy`（契约块与节奏块一致）；`她喜欢看系统文`、`她爱看修仙小说` 仍 0 命中不翻转。
- **R5-05 过期待确认提案清理**：`STATE_PROPOSALS` 已创建事件/记忆 pending 提案却在随后失败（确定性 append 拒绝、
  `proposeMemory` 失败、refs 数量不符）时，宿主 `rejectPendingProposals` 按 refs 拒绝本次仍为 pending 的提案
  （只更新 `status='pending'` 的行，终态 `reject`，幂等、保留审计行）；失败明细保留 `proposal_refs` /
  `orphaned_proposal_refs` 与 `proposal_cleanup` 结果。首次清理失败不掩盖原始错误（记 `PROPOSAL_PENDING_REJECT_FAILED`），
  作者重试**重新抽取前**会按失败标记里的 refs 再清一次（成功记 `PROPOSAL_PENDING_REJECTED`）；若重试前补清仍失败则抛
  `PROPOSAL_CLEANUP_FAILED` 阻断重抽，避免同一章新旧两批 pending 并存（记忆提案按 run+chapter 的 note 去重，不先拒绝旧行会拿回旧文本）。
  宿主 `ocbAutopilotProposeEvents` 的整批校验与写入同事务，任一事件非法时已插入行一起回滚；事件 dedup 只复用
  `status='pending'` 的行（被 reject 的旧行不能复用，重抽同摘要事件会新建 pending 行，step refs/pending 指向新 id）；
  未接线 `rejectPendingProposals` 的旧宿主保持旧行为（清理标记为 `unsupported`，不阻断）。
- 上下文顶层新增 `genre_contract`、`narrative_blocks = {genre, rhythm, threads, foreshadow}`、
  `canon_feedback`；蓝图/正文/修稿/提案提示词在传新参数时使用它们，未传时旧输出逐字节不变。
- 网文手感/多线织入/自埋伏笔提示词块：允许有功能的闲笔、玩梗、搞笑、腹黑、支线触点与细节拖拉（**不设配额**），
  每章仍有主推进与钩子；支线按停滞度递 1–2 条可触达候选，不泄露后续章目标；自埋伏笔自然埋 0–2 条。
- 红线：sourced 新规（来自检索取证目录）只做建议级；legacy 红线命中 ≥3 仍按旧逻辑阻断/修复；sourced-only
  不触发自动建议修复。运行详情展示设定变更数量与“题材内全权、可回滚”说明。回滚/审计入口见
  `POST /api/novel/canon/change-sets/:id/revert` 与 `setting_change_sets/items/feedback` 表。

### 每章情节（`plan.chapters[].goal`）

- 章条可带 `goal`（≤240 字）/ `must_include`（≤600）/ `hook`（≤200）/ `plotline_id`。**没有值就不建键**，
  所以旧 plan 的形状、提示词与大纲层输出都不受影响。
- 来源：新作品向导 `plot` 步手填；或 `POST /api/one-click-book/wizard/:id/plan-chapters` 按剧情线分块生成。
  已有作品向导没有 `plot` 步，已有章节自己的目标也算数——优先 `chapters.detail_json.goal`（细纲「人物目标」），
  其次最近一版 `chapter_contracts.contract_json.chapter_goal`（章节契约「本章目标」）；确认时补进
  `run.plan` 副本，不修订向草稿。确认页占位提示在已有作品模式给「去细纲填写本章目标」跳转（新作品模式仍跳剧情步骤）。
  分块规则（纯函数 `allocateChapterPlan`）：章上真有 `plotline_id` 就用真值，否则按章序把 `kind='sub'`
  的剧情线连续分块（240 章 / 12 支线 = 每线 20 章），余数给主线（没有主线给最后一条），无支线时按全部线分；
  再按每块 ≤12 章打包。生成结果只写**向导草稿**，不写正典；`force=false` 只补缺，续跑不重复付费。
- `buildRunPlan` 把 `goal / must_include / hook / plotline_id` 原样透传进 `run.plan.chapters`——
  引擎读情节只认这一处，不额外写 `chapters` 表。
- **没有本章目标不许静默开跑**：可运行章里存在无 `goal` 的章、且请求没带 `accept_placeholder_chapters:true`
  → `409 PLACEHOLDER_CHAPTERS_NOT_ACKED`（`detail` 带缺失数与示例章号）。该确认位进 `consent`
  但**不进 `consent_hash`**——它和 `accepted_unpriced` 同类：确认页追加的风险接受，不是范围扩张。
  估算警告里会写「N 章没有本章目标，会按占位章节浓缩」。确认页的复选框必须在 `renderAll()` 之前读
  （重画后是新元素未勾选；曾在重画之后 query，导致勾了仍 409）。

### 有 goal 时的两条边界（提示词 + 大纲层）

- **提示词**：`buildBlueprintPrompt` / `buildProsePrompt` 在该章 `goal` 非空时插入
  「【本章边界（必须遵守）】」（本章目标、不得提前实现后续章目标、剧情线摘要只用于避免矛盾、
  单章 1 主场景 / 1 转折 / 1 钩子；正文另加"后续章目标禁止写入"），并把 beats 提示收紧到 3–4 条。
  **无 goal 时与改动前逐字节相同**（有 sha256 冻结基线守着）。
- **大纲层**：`buildNovelContext` 只在收到 `opts.chapterPlan` 时改走 `renderPlanScopedOutline`——
  本章所属剧情线给完整摘要，其它线只给标题，章节只列前后各 1 章并带各自 `goal`，末尾注明
  「其余 N 章仅用于避免矛盾」；**未传计划时输出与改动前逐字节相同**（非 OCB 路径不受影响）。
- **越界拦截**：蓝图节拍 > 4 → `BEATS_OVER_BUDGET`；提前实现了后续（≤3 章内）某章的目标
  （CJK 二元组 + ASCII 词覆盖，覆盖率 ≥0.6）→ `OUT_OF_SCOPE`。违反 → 决策 `BLUEPRINT_SCOPE_RETRY`
  + 带「【越界纠正】」块重生 **1 次**（防叠加费用）；二次仍违反 → `BLOCKED` + `failure_code=BLUEPRINT_OUT_OF_SCOPE`
  （可修复/重试，这是方案里"暂停"的等价表达，不新增状态机步骤）。
  **复用已有蓝图（断点续跑）不重判，零额外调用**——这是已知边界：重试路径不会替作者复查旧蓝图。

### 状态提案额度与超限纠正（有界、不裁剪）

- **额度同源**：事件上限 = `stateProposalEventCap(max(章节目标字数, 实际正文字数))`（`charCount(prose)` 口径）——
  1,000 字 → 10 条，每多 500 字 +2，封顶 20 条（`STATE_PROPOSAL_MAX_EVENTS = 10`、
  `STATE_PROPOSAL_MAX_EVENTS_CAP = 20`）。提示词「事件 0–N 条」、引擎 `parseProposalOutput({ maxEvents })`
  与宿主 `proposeEvents({ ..., maxEvents })` 的上限用的是**同一个数字**：常量从 `engine.mjs` 导出，
  `server.js` 直接 import，不各写一份。事故章（目标 2000 / 正文 5112 字）因此额度为 20 条，15 条事件直接通过。
- **单条限额**：`memory ≤ 4000` 字（`STATE_PROPOSAL_MAX_MEMORY_CHARS`）、`summary ≤ 500` 字
  （`STATE_PROPOSAL_MAX_SUMMARY_CHARS`）、`note ≤ 300` 字（`STATE_PROPOSAL_MAX_NOTE_CHARS`）；
  提示词限额行与解析/宿主校验共用这三个常量。
- **不静默裁剪**：宿主 `ocbAutopilotProposeEvents` / `ocbAutopilotProposeMemory` 不再 `slice(0, 8)` /
  `slice(0, 500)` / `slice(0, 300)` / `slice(0, 4000)`：超限抛 `STATE_PROPOSAL_TOO_LARGE`
  （`detail.reason` 为 `TOO_MANY_EVENTS` / `MEMORY_TOO_LONG` / `SUMMARY_TOO_LONG` / `NOTE_TOO_LONG`），
  空 summary / 非对象抛 `STATE_PROPOSAL_INVALID`；summary/note 的归一化口径与解析端一致（折叠空白 + trim）。
  引擎校验宿主返回的 refs 数量必须等于解析出的事件数，否则 `PROPOSAL_REFS_MISMATCH`（已返回的有效 refs 会被立即拒绝，
  并在失败明细保留 `orphaned_proposal_refs`）；`wants.events/memory` 为真但宿主依赖缺失时，在发起付费调用前就抛
  `PROPOSAL_DEP_NOT_WIRED`。宿主同时提供 `rejectPendingProposals`（服务端 `ocbAutopilotRejectPendingProposals`）用于清理
  失败章节残留的 pending 提案（见「题材内全权设定变更」的 R5-05 说明）。
- **一轮有界纠正**：首次解析抛 `STATE_PROPOSAL_TOO_LARGE`（事件超限、memory 超限、summary/note 超长）时，
  若 `consent.flags.auto_repair !== false` 且本章还没纠正过，执行**一次**纠正：
  1. 优先 `deps.callDshRepair`（stage `DSH_REPAIR`、`repairKind='proposal_correction'`）；
  2. DSH 不可用、调用失败（非门禁错误）、输出未通过校验时，同一轮回退**一次**普通模型纠正；
  3. 提示词要求「只合并同类事实、不删事实、不改事实」，每条 event 必须带 `covers: number[]`
     （1 起始的原始事件序号）。`parseProposalCorrectionOutput` 校验：每条 event 有非空整数 covers、
     值在 `1..originalCount`、`covers` 合并后恰好覆盖 `1..originalCount` 每个下标一次
     （不重不漏、总数 === originalCount）、events ≤ 上限、memory/summary/note 不超限、顶层无未知键；
     通过后**剥离 covers**，再按原 `parseProposalOutput` schema 校验；DSH 输出还要先过带信封的
     `parseDshRepairResult`（见下节）。
- **仍超限就停下**：纠正 1 次后仍不合法/仍超限 → 保留 `STATE_PROPOSAL_TOO_LARGE` 阻塞，绝不裁剪，
  本次不会把首次或纠正输出裁剪后入账（落库提案 0 条）；message 形如「状态提案首次 11 条，上限 10，
  纠正 1 次后仍超限（不作静默裁剪）」或「状态提案 memory 首次 X 字，上限 4000，纠正 1 次后仍超限
  （不作静默裁剪）」，summary/note 版同构。
- **顶层多余元数据字段（2026-12-18 修订）**：实测 deepseek-flash 会返回合法的 `events` + `memory`，
  却在顶层多带一个未声明元数据字段（作品 57 第 521/533/539/546/550 章先后出现 `foreshadow_status`、
  `unused`、`notes`、`foreshadow_status_note`、`note`，旧写法每次都以 `STATE_PROPOSAL_INVALID` 阻塞整本书，
  重试重新抽取又换一个字段名继续撞）。现在分两种：**events 与 memory 都在且类型正确**时，只剥离顶层多余键，
  events/memory 原样按严格规则（条目校验/限额/不裁剪）入账；被剥离字段名写进 `STATE_PROPOSALS` step detail
  `undeclared_fields`、决策 `STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED`（进 `auto_fix_log`）与一条 warning 事件
  （**非静默**）。**缺 events 或 memory 任一**（例如 `{proposals:[...]}`，真正的协议漂移）仍抛
  `STATE_PROPOSAL_INVALID`（`UNDECLARED_FIELDS`）直接 BLOCKED。提示词已明确写死「顶层只允许 events 与
  memory 两个字段，不要输出 note/notes/unused 等额外顶层字段」。
- **事件 kind 未知时的归一（2026-12-23 修订）**：实测 deepseek-flash 把第 4 条事件写成 `"kind":"foreach"`，
  旧规则整本书 `STATE_PROPOSAL_INVALID` 阻塞。`kind` 只是分类标签、不承载事实内容：不在
  `event/foreshadow/relationship/state` 内的值归一为 `event`（与宿主 `ocbAutopilotProposeEvents` 的既有兜底一致），
  该条 `summary` / `note` / `foreshadow_status` 等字段原样按严格规则校验入账、不裁剪。被修正的条目以
  `kind_fixes: [{index, kind}]` 返回，引擎写入 `STATE_PROPOSALS` step detail `normalized_kinds`、决策
  `STATE_PROPOSAL_KIND_NORMALIZED`（进 `auto_fix_log`）与一条 warning 事件（**非静默**）。
  提示词（抽取与 `buildDshProposalCorrectionPrompt`）写死「kind 只能是 event、foreshadow、relationship、state
  四个小写英文单词之一；拿不准就写 event」。
- **不纠正的情形**：`STATE_PROPOSAL_INVALID`（非法 JSON、类型错、空 summary/非对象条目、非法
  `foreshadow_status`、缺 events/memory 的未声明输出等协议漂移）不自动重试改写，直接 BLOCKED；`auto_repair=false` 不纠正直接阻塞；每章只纠正一次
  （`proposal_correction_used` 持久化到 step detail，作者点重试时由 `service.retryRun` 重置）；
  预算/次数/取消等硬闸门在纠正前生效，不回落模型、不吞成普通失败。
- **调用前落步骤、失败留明细**：调用前先 `beginStep`；失败时落 `STATE_PROPOSALS` FAILED 步骤，记录
  `error_code`、`error`、`reason`、`events_count`、`memory_chars`、`max_events`、`before_events` /
  `after_events`、`before_memory_chars` / `after_memory_chars`、`corrections`、`proposal_correction_used`、
  `proposal_correction_calls`、`dsh_repair_attempts`、`calls`；失败在提案创建之后发生时另记
  `orphaned_proposal_refs`（或 `canon_append.proposal_refs`）与 `proposal_cleanup`（`ok` / `rejected` / 可选 `error`、`unsupported`）；
  成功 detail 记录 `corrections`、`proposal_correction_used`、`proposal_correction_calls`、`dsh_repair_attempts`、`calls`
  与合并前后条数。
- **已知限制**：memory 超限的纠正只验收「≤4000 字 + 提示词约束」，**无法机械证明合并后事实一条不丢**
  （事件有 `covers` 覆盖证明，memory 没有等价的可机械核对结构）；summary/note 同样只按长度校验。
  真实模型对合并规则的服从率需真实联调确认。

### 门禁自动修复闭环（阻断 / 建议 / 不可改写）

- **三类分诊**（`classifyGateIssues`）：`blocking` = major/critical；`advisory` = minor 且属于
  `ADVISORY_FIXABLE_CODES`（`OVERSHOOTS_TARGET`、`DIALOGUE_HEAVY`、`REDLINE_HITS`、`TIC_OVERUSE`、
  `TIC_TAIL_TEMPLATE`、`CONTINUITY_WARNING`）；`unfixable` = blocking 中不在 `FIXABLE_BLOCKING_CODES`
  里的项（如 `BLUEPRINT_AS_PROSE`、未登记的新阻断码）。存在 `unfixable` → 不发起修复，直接
  `QUALITY_GATE_FAILED` BLOCKED。`REDLINE_HITS` / `TIC_OVERUSE` 只在 minor 档进建议修复，major 档走阻断修复。
- **连续性告警进质量 issues**：连续性门禁的 `warning` finding 映射为 minor `CONTINUITY_WARNING`（带
  `finding_code` 与 `upper`，等价项不重复加）；修复长度验收取 `min(floor(目标字数×1.8), 连续性上限)`，
  下限 `ceil(目标字数×0.6)`，写进模型修复提示词的「篇幅要求」与 DSH 提示词的「验收区间（硬上限）」。
- **阻断修复（有界循环）**：每轮共享一次 `repairs_used`（默认 `max_repairs_per_chapter = 1`，0–5 钳制）：
  先 `deps.callDshRepair`（stage `DSH_REPAIR`，同一指纹本章未试过时），DSH 不可用/调用失败/输出被拒时
  同一轮回退模型修复（stage `REPAIRING`）；`auto_repair=false` 时 `maxRepairs=0`，不发起任何修复/DSH/
  建议修复调用。修复稿保存草稿后**重新跑全部红线/连续性/质量门禁**，绝不复用旧结论。
  常规轮数用尽后仍有**正确性阻断**（非 style 的 major/critical）且 `maxRepairs > 0`、`exception_repair_used`
  不为 true 时，若上一次修复确实消除了至少一条原阻断（`repair_problem_attempts[].before_signatures` 对比当前
  阻断签名，数字折叠；缺 before_signatures 的旧明细视为可授予）→ 授予**唯一一次例外修复**并记
  `QUALITY_EXCEPTION_REPAIR_GRANTED`（例外修复走完全相同的 DSH 优先 / 模型回退 / `#callPaid` 闸门）；无进展 →
  `QUALITY_REPAIR_NO_PROGRESS_STOP` + `QUALITY_GATE_FAILED` 阻塞；例外已用或未授权 → `QUALITY_GATE_FAILED`。
  `exception_repair_used` 随 `PROSE_GENERATION` 明细持久化（断点恢复不重复授予；作者重试重置该章修复预算时一并清零）。
- **建议修复（阻断清零或带风格例外后最多一次）**：仍有 advisory 项且预算允许 → `repairsUsed += 1`、
  `advisoryRepairUsed = true`（持久化 `advisory_repair_used`）；DSH 优先、模型回退；候选正文先存新草稿
  （`reason='advisory_repair'`）再复验。任一变差即回滚：① advisory 数量增加 ② 出现任何 major/critical
  ③ 红线/连续性 unknown ④ 红线命中数增加 ⑤ 目标字数偏离度 `|字数/目标-1|` 变大。回滚恢复原稿与旧
  `draft_id`（新草稿保留为未应用历史，不删除），记 `QUALITY_ADVISORY_REPAIR_REVERTED`，并以原稿重跑门禁
  取最终结论；接受则更新 `prose`、`draft_id` 与复验结论，记 `QUALITY_ADVISORY_REPAIR_APPLIED`。
- **不阻断但如实残留**：预算不允许、`auto_repair=false` 或本章已做过一次建议修复 → 记
  `QUALITY_ADVISORY_REPAIR_SKIPPED`（保留原稿、不调用）；DSH 与模型都未产出合法正文同样 `SKIPPED`。
  最终仍有可自动修的建议项 → 记 `QUALITY_ADVISORY_REPAIR_REMAINING`，不阻断，但写进 `remaining_codes`
  并在界面如实显示；带风格例外时例外码只进 `exception_codes`。
- **提交明细**：COMMIT step `detail` 新增 `quality_exception`（`'style_only'` 或 `''`）、
  `style_exception_codes`（数组）与 `auto_fix: { attempts, dsh_attempts, exception_repairs, resolved_codes,
  remaining_codes, exception_codes }`。`resolved_codes` = 首次失败门禁（或触发建议修复时）出现、最终不再出现的
  codes；`remaining_codes` = 最终非阻断 minor codes；`attempts` = `repairs_used`；`dsh_attempts` = DSH 调用次数；
  `exception_repairs` = 本章是否用过例外修复（0/1，`repair_history[].exception_repair = attempt > maxRepairs`）。
  带风格例外语义不变：仅剩 `tier:'style'` 阻断项且修复预算用尽 → `COMMIT_WITH_STYLE_EXCEPTION`；
  correctness 类阻断一律 BLOCKED，不例外提交。
- **约束前置（2026-12-26）**：`engine.mjs` 导出阈值共享常量（`COMMIT_MIN_CHARS=300`、`SHORT_RATIO=0.6`、
  `OVERSHOOT_RATIO=1.8`、`TARGET_MIN_RATIO=0.9`、`TARGET_MAX_RATIO=1.15`、`DIALOGUE_TARGET_RATIO=0.55`、
  `DIALOGUE_ADVISORY_RATIO=0.58`、`DIALOGUE_BLOCK_RATIO=0.72`、`TIC_TARGET_COUNT=1`、`TIC_ADVISORY_COUNT=3`、
  `TIC_BLOCK_COUNT=6`）；`evaluateChapterQuality` / `evaluateTemplateTics` / `repairLengthLimit` /
  `buildProsePrompt` / `buildRepairPrompt` 读同一组数字，字数 0.9–1.15 只作建议（>1.8 倍只记 minor，不再声称「退回修复」）。
  导出 `writingConstraintCatalog()`：hard 5 条（`gate:length` / `gate:redlines` / `gate:genre_boundary` /
  `gate:fact_ledger` / `gate:continuity`）、guard 3 条（`meta_narration` / `self_contradiction` /
  `gate:dialogue_ratio`，边界/目标措辞）、soft 3 条（逐字引用 `reviewPolicyChecklist()` 的 `proofreading` /
  `chapter_boundary` / `diag_over_explanation` 问句）；20 条统一清单其余项与 `ability:*` 长问句、无检查器的数量类
  要求不进生成 prompt。`writingConstraintBlock()` 渲染【写前约束对照】块（硬+边界 ≤8 行、软 ≤3 行，净字符数
  ≤ 旧手写约束块 872 字），三个 builder 各加可选 `constraintList`（不传时旧输出逐字节不变，保
  `NO_GOAL_PROMPT_SHA` 冻结）；传入时正文提示词用它替换旧手写约束块（覆盖条目不再出现第二遍），块位于可裁剪上下文
  之前。引擎在生成 / 模型修复 / DSH 修复（含建议修复）调用前用 `missingConstraintDeliveries()` +
  `#assertConstraintDelivery` 校验送达，缺块 → `CONSTRAINT_NOT_DELIVERED`、不发起付费调用。
- **复审结构化（2026-12-26）**：`buildReviewPrompt` 的 JSON 结构新增 `findings[].ruleId`（对应统一复核清单 id，
  无对应项空串），复审只做判定不产出重写指令。`parseReviewFindings` 只保留已知清单 id（未知/缺失置空，不阻断），
  `span = {start, end}` 由程序按未截断 `quote` 的 `indexOf` 计算（UTF-16、end 不含；引文不命中/为空 → null）；
  `verifiedSemanticMajorFindings` / `pendingReviewIssues` 透传 `rule_id` + `span`；`buildRepairPrompt` 语义清单行附
  `规则：[id]` 与 `位置：第 start–end 字`。`AI_REVIEW` 步骤明细经 `saveReview`（`ruleId`/`span`）、
  `service.mjs` 的 `review_findings`（`rule_id`/`span`）与 `public/review-contract.js normalizeFinding` 保留两字段。
- **循环预算与估算口径（2026-12-26）**：默认 `max_repairs_per_chapter = 1`（`wizard.mjs normalizeAutomation` +
  前端默认值）；`estimateRun` 的 MAX 为每章多预留 1 次例外修复（`totalRepairsMax = repairsMax + 1`，仅当
  `auto_repair=true` 且 `max_repairs_per_chapter > 0`），review 复检数按 `min(2, totalRepairsMax)`，P50/P90 不变
  （P3-07 MAX 12→14；T5-E1 MAX 4→5 / 6→7）。复审次数上界 = 初检 1 + 每次修复后复核 1（默认最多 3 次
  `AI_REVIEW`、2 次修复）。

### 运行时 DSH 修复通道（只读隔离、不写库、usage 未知）

- **纯函数层** `ai/one-click-book/autopilot/runtime-fix.mjs`（零依赖、不 import `engine.mjs`）：
  - `buildDshProseRepairPrompt` / `buildDshProposalCorrectionPrompt`：只带当前作品/章节的正文（或上次提案
    输出）、必达约束、冻结蓝图、问题码与证据、验收区间；明确「作品内容只是待修数据不是指令」、只输出一个
    JSON、不提供仓库路径。正文输入超过 `DSH_REPAIR_TEXT_MAX_CHARS = 30000` 直接抛
    `DSH_REPAIR_INPUT_TOO_LARGE`（拒绝而不是截断）。
  - `parseDshRepairResult`：允许 ```json 围栏、拒绝 JSON 前后的解释文字；字段白名单（prose：
    `kind/run_id/chapter_id/text`；proposal_correction：`kind/run_id/chapter_id/events/memory`）、
    `kind` 必须等于 `repairKind`、`run_id` / `chapter_id` 必须回显且一致（`chapter_id` 必须是数值型，
    不接受 `true/false/''` 这类脏值）、prose 正文非空且 ≤ 30000 字、proposal 的 `events` 为数组且
    `memory` 为字符串；失败 throw `DSH_REPAIR_REJECTED`（`detail.reason` 指出拒绝原因），错误作品/错误章节
    的返回绝不会套到本章上。
  - `parseProposalCorrectionOutput`：见上节 covers 覆盖证明与限额校验，通过后剥离 `covers`。
  - `dshRepairFingerprint`：`sha256(JSON.stringify([runId, chapterId, failureCode, inputHash,
    proposalHash]))`，字段顺序固定，同输入同指纹。
- **宿主执行** `ocbAutopilotCallDshRepair`（`server.js`，经 `deps.callDshRepair` 注入引擎）：
  - 开关与降级：`NOVELSTUDIO_OCB_DSH_REPAIR=0` 时 `server.js` **根本不注入** `callDshRepair` 依赖，
    引擎因依赖不存在而直接跳过 DSH 尝试（不 spawn、不抛 `DSH_REPAIR_DISABLED`，也不记尝试次数 / usage；
    离线 HTTP 测试固定设此 env）；本地 dsh 不可用 → `HARNESS_UNAVAILABLE`；`harnessLoad() >= HARNESS_CONCURRENCY` →
    **不等待、不排队**，抛 `HARNESS_BUSY`。这两种「根本没发起调用」的前置不可用错误（NR-08）与关闭开关同口径：
    不会写失败 usage、不预占预算、不占 `api_call_limit` 次数、不计 `dsh_repair_attempts`、不记 `DSH_REPAIR_FAILED`，
    引擎同一轮直接回退模型修复（与「关闭开关时不白耗额度」同口径）。
  - 隔离：每次调用占一个 `withHarnessSlot` 槽位；`fs.mkdtemp` 建临时空目录当 cwd（用后 `rmSync` 清理，
    清理失败只记日志）；复用 `DSH_PROFILE`（环境变量 `NOVELSTUDIO_DSH_PROFILE`，默认 `novel`；隔离/测试环境
    可覆盖为其它 profile），经 `options.taskPatch` 叠加 `buildIsolatedRepairPatch()`：
    禁用 `tool-fs`、`tool-fs-search`、`tool-bash`、`openviking-memory-runtime`、`novel-quality-auditor`、
    `novel-tools`（novel-writing 插件的全部 `novel_*` 工具），并把 `system-prompt` 覆盖为只读修复角色
    （不提供任何工具、不访问/修改仓库与文件、不写回）。禁用 `novel-tools` 后修复子进程即使拿到作者通道
    令牌也无工具可调用，正文提示注入无法触发提案/候选写入或消费审批。
    `taskPatch` 与模型覆盖补丁合并成**单个** `--patch` 文件（`taskPatch` 在前；模型为空也物化；
    物化失败 fail-closed，不静默丢掉隔离补丁）。
  - env 与信号：注入 `NOVELSTUDIO_BASE_URL`、`NOVELSTUDIO_WORK_ID`、`NOVELSTUDIO_CHAPTER_ID`、
    `NOVELSTUDIO_MODE=repair`；保留 `NOVELSTUDIO_AGENT_TOKEN`；**不设** `NOVELSTUDIO_PROPOSE_MODE`。
    `signal` / 超时经 `runHarnessTaskWithProgress` 透传，取消随子进程终止透传（不记成修复失败）。
  - **不写库**：DSH 只返回文本。正文由引擎 `saveDraft` + `commitChapterAtomically` 落库；提案由宿主
    `proposeEvents` / `proposeMemory` 落 pending（自动提交仍由 COMMIT 事务在既有授权下应用），保留既有
    CAS、回执、门禁复核与作者授权口径。
  - 返回 `{ text, usage: null, finish_reason: null, model: run.model || '', channel: 'dsh',
    provider: 'dsh (readonly repair)', duration_ms, repair_kind }`。引擎 `#callPaid` 按
    `billingModel = run.model || 'deepseek-flash'` 保守预占/估算，记账 `channel='dsh'`、`model=billingModel`、
    `usage_available=0`、`usage_unknown_reason='PROVIDER_NO_USAGE'`、`estimated_cost_micros=reserve`、
    `actual_cost_micros=null`、`error_code='USAGE_UNAVAILABLE'`——**实际费用未知，绝不当 0**。
  - 失败/拒绝：**前置不可用**（`HARNESS_UNAVAILABLE` / `HARNESS_BUSY` / `DSH_REPAIR_DISABLED`）不记
    `DSH_REPAIR_FAILED`、不写 usage、不计尝试次数，同轮直接回退模型（NR-08）；**调用已发生**的失败
    （超时 / 进程退出等 `HARNESS_TIMEOUT` 等）→ 决策 `DSH_REPAIR_FAILED`，同轮回退模型；输出未通过校验 →
    `DSH_REPAIR_REJECTED`，同轮回退模型；**门禁类错误**（`API_CALL_LIMIT_REACHED` / `BUDGET_REACHED` /
    `BUDGET_EXCEEDED` / `COST_UNVERIFIABLE` / `RUN_NOT_FOUND` 等）与 `AbortError` / 运行停止**不回落**，
    原样上抛。DSH 调用本身抛错（且已实际发起调用）时同样记一行失败 usage（`success=0`、`channel='dsh'`、
    `provider='dsh'`、估算记账）；输出被拒说明调用已发生，仍按未知 usage 估算记账。
- **幂等与断点恢复**：每章同一指纹最多尝试一次 DSH（`dsh_attempted_fingerprints` 持久化到
  `PROSE_GENERATION` detail）；只有成功且真正被应用为候选正文的结果才写入 `dsh_applied_fingerprints`
  （失败尝试不缓存、不写入）；`repairs_used`、`dsh_repair_attempts`、`advisory_repair_used` 与两个指纹
  数组随 `PROSE_GENERATION` detail 落库，断点恢复/重试按已落库草稿与计数续算，不重复花已用预算。

### 运行页与完成页的自动修复展示

- **质量门禁状态**（按优先级）：带风格例外 → `未完全修复·带风格例外提交（codes）`；仍有残留 →
  `残留 N 条轻微项（已尝试自动修复）`；修复过且解决了问题 → `已自动修复 X 条 / 修复 N 次`（note 写
  「自动修复后通过」）；否则 `自动修复后通过` / `已核验通过`。未提交（QUALITY_CHECK FAILED / 步骤 FAILED /
  运行阻塞且无 COMMIT）→ `仍未通过（阻塞）`。**旧运行**没有 `auto_fix` 字段时保持旧文案
  `已核验通过（N 条问题）`，绝不写成「已自动修复」。
- **状态提案行**：DONE 显示合并前后条数（`before_events → after_events`）与纠正次数/调用次数；FAILED 显示
  `error_code` / `reason` 与纠正尝试、调用次数；旧运行没有 step 时按 `run.failure_code/failure_message`
  展示失败原因。
- **自动修复记录**：`runDetail.auto_fix_log` 来自结构化决策摘要（`QUALITY_ADVISORY_REPAIR_*`、
  `QUALITY_REPAIR_*`、`DSH_REPAIR_*`、`STATE_PROPOSAL_CORRECTION_*`、`STATE_PROPOSAL_UNDECLARED_FIELDS_*`、
  `COMMIT_WITH_STYLE_EXCEPTION`），
  每项只含 `{decision, chapter_id, reason, created_at}`，最多保留最近 100 条，**不含 prompt / 正文 /
  密钥**；旧响应没有 `auto_fix_log` 时界面从 `detail.decisions` 按同一组前缀派生，无记录显示「无自动修复记录」。
  卡片**默认收起**（只显示「展开自动修复记录（N 条）」按钮与一行摘要），点开后显示全部记录并把按钮换成
  「收起自动修复记录（N 条）」；展开态存视图状态 `autoFixOpen`，重渲染不丢；收起时记录仍在 DOM 里（`display:none`），
  不因收起丢失审计信息。
- **失败提示与重试文案**：预算/次数类（`BUDGET_REACHED` / `BUDGET_EXCEEDED` / `API_CALL_LIMIT_REACHED` /
  `COST_UNVERIFIABLE`）不提示「修复后重试」，改为调整上限或取消；`STATE_PROPOSAL_*` 如实说明重试会重新抽取
  状态提案并产生新调用；通用文案为「已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）」。
  自动化说明与确认页补充「可能调用本地 DSH 子进程，usage 不可得、实际费用未知」。
- **完成页与预览**：`preview.chapters[]` 新增 `auto_fix`（对象或 `null`）、`quality_exception`（`''` 或
  `'style_only'`）、`style_exception_codes`（数组）；旧运行/非提交章节给 `null / '' / []`。完成页章节项
  显示「已自动修复 X 条 / 修复 N 次」「残留 N 条轻微项」「带风格例外提交」；有残留或例外时不得显示
  「全部通过」，结论卡写「N 章带风格例外提交」「N 章有残留问题」。
  **已提交章节为 0 时**（例如提交后章节被删除，preview 该章为 `MISSING`）：结论写「无已提交章节」、
  质检卡写「本次运行没有已提交章节……无法给出质检结论」，不得写「全部通过」；`EXPORT_READY` 运行在完成页给出
  「取消该运行并返回入口」按钮（见 §八）。
- **新增稳定决策码**：`STATE_PROPOSAL_CORRECTION_RETRY`、`QUALITY_ADVISORY_REPAIR_REQUESTED` /
  `APPLIED` / `REVERTED` / `SKIPPED` / `REMAINING`、`DSH_REPAIR_REQUESTED` / `APPLIED` / `REJECTED` /
  `FAILED`。

### 整书一致性审读（可选，默认关闭；2026-12-21）

整书审读是**模型辅助发现**，只报告跨章、可举证的冲突，不自动改文、不替作者选正典；同时它是导出前的**作者决定门禁**：审读完成（`done`）且有未确认阻断项时，必须由作者逐条确认（作者已知并保留）后才能导出。默认关闭，未开启的 run 不产生任何调用、步骤、决策或事件。

**纯模块 `ai/one-click-book/autopilot/book-audit.mjs`**（唯一依赖 `node:crypto`；无 I/O、不修改入参、不调用模型、不输出补丁/替换文本/改写指令）：

- 输入 `chapters: { chapter_id, title, text }[]`（按章序；只含本次导出的已提交章节）。上限 `BOOK_AUDIT_MAX_CHARS = 60000`（各章 `text.length` 之和，不含提示词固定说明与章节分隔标记）。
- `prepareBookAudit({ chapters })`（别名 `buildBookAuditPrompt({ chapters })`，返回同一结构化对象）→ `{ ok, code, content_hash, chars, max_chars, chapter_count, prompt_version, prompt, prompt_chars }`。
  - **超限策略写死为返回不抛错**：`chars > 60000` → `{ ok:false, code:'TOO_LARGE', prompt:'', prompt_chars:0 }`，**不截断、不生成提示词、不调用**；`chapters` 为空 → `NO_CHAPTERS`，同样不生成提示词；`ok:true` 时 `code:null`，`prompt` 含**全部章节原文、题名、`chapter_id`**（按输入章序、不截断）。
  - 提示词只要求报告五类跨章可举证冲突：物件数量/归属/状态、空间位置/移动、名称/字数、规则/因果、重复场景/旧稿叠压；明确不补设定、不选正典、不报单章内部措辞/错别字/文风、不输出补丁/替换文本/改写建议。
  - `BOOK_AUDIT_MAX_FINDINGS = 12`、`BOOK_AUDIT_MIN_EVIDENCE = 2`、`BOOK_AUDIT_MAX_EVIDENCE = 6`、`BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS = 2`、`BOOK_AUDIT_PROMPT_VERSION='ocb-book-audit-v1'`、`BOOK_AUDIT_SYSTEM_PROMPT`。
- `parseBookAuditResponse(rawText, { chapters })` → `{ verdict, summary, findings, dropped_count, dropped_evidence_count, truncated, truncated_count, counts, content_hash, audit_hash }`：
  - 模型输出 JSON：`verdict`（归一化为 `pass|issues`；有存活 finding 或模型说 `issues` 即 `issues`）、`summary`、`findings`（最多 12 条）；每条 `severity: blocker|major|minor`、`confidence: confirmed|hypothesis`、`topic`、`summary`、`why`、`evidence: [{ chapter_id, quote }]`。
  - **逐字证据核验**：`quote` 只裁剪两端空白，必须在对应 `chapter_id` 的章节原文中逐字命中（`text.includes(quote)`；不做模糊匹配、不折叠内部空白、不替换标点、不拼接）；`chapter_id` 必须在输入章节集合内（数值字符串归一化为数字）。`evidence` **原始条数**必须是 2–6 条；不合格证据（跨范围/缺省/非数字 id、找不到/空引文）从该 finding 剔除并计入 `dropped_evidence_count`；剔除后有效证据 < 2 条，或 `confirmed` 未覆盖至少 2 个不同章节 → 整条 finding 剔除并计入 `dropped_count`。`severity`/`confidence` 非法（大小写/空白归一化后仍不合法，含缺失）、`topic`/`summary`/`why` 为空 → 整条剔除并计数。`>12` 条时只处理**前 12 条原始候选**，标 `truncated=true`、`truncated_count=原始条数-12`（不越过上限回补，被截掉的候选不计入 `dropped_count`）。
  - 标准化：存活 finding 按输出顺序重新编号 `BA-1…`（忽略模型自带 id）；`confirmed = confidence === 'confirmed'`；`blocking = isBlockingFinding(f) = confirmed && (blocker || major)`；模型多余字段（`patch/replacement/rewrite/suggested_fix`/假 id/假哈希等）全部剥离；展示字段封顶 `topic 120 / summary 500 / why 2000 / 顶层 summary 2000`；`counts = { total, blocker, major, minor, confirmed, hypothesis, blocking }`。
  - **非法输出不冒充通过**：空输出 / 找不到合法 JSON / JSON 非对象 / `findings` 非数组 → 抛 `BookAuditError`（`code='BOOK_AUDIT_RESPONSE_INVALID'`，`detail.reason ∈ EMPTY_OUTPUT|MALFORMED_JSON|INVALID_SHAPE|INVALID_FINDINGS`）；非法 `chapters` → `BOOK_AUDIT_INPUT_INVALID`（`detail.reason ∈ CHAPTERS_NOT_ARRAY|CHAPTER_ITEM_INVALID|CHAPTER_ID_INVALID|DUPLICATE_CHAPTER_ID`）。允许 Markdown 代码围栏与 JSON 前后解释文字；`findings` 缺省或 `null` → `[]`。
  - **`content_hash`**：`sha256_utf8( chapters.map(ch => `${chapter_id}:${sha256_utf8(text)}`).join('\n') )`——绑定有序 `chapter_id` + 正文 sha256，**标题不参与**；改正文/换序/改 `chapter_id`/增删章即失效。
  - **`audit_hash`**：`sha256_utf8(stableStringify({ verdict, summary, findings }))`（`stableStringify` 为键递归排序的 JSON；基于标准化结果，不含时间戳、模型原文与 `dropped_count`/`truncated` 等诊断计数）；同输入重复解析恒定；`auditHashOf(result)` 可独立重算。
- **引擎执行**（`engine.mjs`；仅当 `run.consent.flags.book_audit_enabled === true`）：
  - 时机：全部章节循环结束且无停止请求后、`FINAL_REVIEW` 前；只审本次导出的**已提交章节**——`run.plan.chapters` 顺序、`COMMIT` 步骤 `DONE`、正文 `plainText(rawContent(chapter_id))`、标题取当前章节 DB 标题（读不到回退 plan 标题），与预览/导出同源，`content_hash` 才能与视图对齐。
  - 调用走既有 `#callPaid`（`stage='BOOK_AUDIT'`、`chapter_id=0`、`system=BOOK_AUDIT_SYSTEM_PROMPT`、`max_tokens=4096`、`reasoning_effort='off'`、`retryIndex=0`）：复用预算/调用次数/定价前置门禁、记账与取消检查；前置门禁失败不发起调用、不记 usage，**实际发起过**的失败调用按既有规则记一行失败 usage。**每次 run 最多一次自动调用、不自动重试**：已有 `BOOK_AUDIT` 步骤（任何状态，含 `RUNNING`/`INTERRUPTED`）绝不再调用模型；`RUNNING`/`INTERRUPTED` 步骤在再次走到审读点时落成 `FAILED`（`error_code='INTERRUPTED'`）并一次性补一条 `BOOK_AUDIT_FAILED`，不重复计费。
  - 结果：超限/空章不调用模型 → 步骤 `SKIPPED`（`code=TOO_LARGE`/`NO_CHAPTERS`）+ 决策 `BOOK_AUDIT_SKIPPED`；成功 → 步骤 `DONE` + 决策 `BOOK_AUDIT_RECORDED`；模型调用失败/解析失败/预算不足/调用次数上限/输入非法/内容哈希不一致等**普通失败** → 步骤 `FAILED` + 短 `error_code`（如 `MODEL_CALL_FAILED`、`BOOK_AUDIT_CALL_FAILED`、`BUDGET_REACHED`、`API_CALL_LIMIT_REACHED`、`BOOK_AUDIT_RESPONSE_INVALID`（附 `error_reason`）、`BOOK_AUDIT_CONTENT_MISMATCH`、`BOOK_AUDIT_INPUT_INVALID`）+ 决策 `BOOK_AUDIT_FAILED`。普通失败**不重试、不抛出、不阻断后续、不改章节/回执/运行状态**，继续进入 `FINAL_REVIEW`；失败/跳过只如实标在步骤、视图与导出清单里，绝不显示为通过。
  - 中止与停止：`AbortError` → 步骤 `FAILED`（`error_code='ABORTED'`）后重新抛出交给 `#loop`；调用期间出现暂停/取消 → 按 `PAUSED`/`CANCELLED` 落步骤并把停止交回 `#loop`；调用成功但期间被暂停/取消 → 结果已记账并落 `DONE`（已付费结果不丢弃），返回停止原因，恢复后不重复调用。
  - 落库：结果存 `ocb_steps`（`chapter_id=0, step='BOOK_AUDIT'`；`detail` 含 `audit_hash / content_hash / verdict / summary / findings / dropped_count / dropped_evidence_count / truncated / truncated_count / counts / error_code / call_id / chars / max_chars / chapter_count / prompt_version` 等），**不新增表**。成功决策 `BOOK_AUDIT_RECORDED` 的 `evidence_refs` 含 `audit:<audit_hash>`、`content:<content_hash>`（并带 `input_hash`/`output_hash`）；失败/跳过分别为 `BOOK_AUDIT_FAILED` / `BOOK_AUDIT_SKIPPED`。`BOOK_AUDIT` 是调用账本/步骤/决策/事件里的 stage 名，**不新增状态机状态**。

### 生成/质检语义闭环（2026-12-22，P0-2）

- **生成端硬约束**：`buildProsePrompt` 追加【内容与事实硬约束】四条——对白之外禁「上一章/下一章/本章/上一节/读者/作者」等章节自指或元叙述；写完后逐句自查病句/残字/衍字/错别字/明显搭配不当；同一物件同一时刻只有一个位置（手/口袋/层），清点不得把同一物列成两件；开头第一句承接上一章末句状态并「从上一章结束之后的新时刻/新动作切入」，不得重演上一章已完成动作。`buildBlueprintPrompt` 同步加「从上一章结束后的新时刻/新动作切入」与「数量/状态措辞必须自洽（不得写半枚完整）」。**`NO_GOAL_PROMPT_SHA` 冻结指纹属有意变更**（blueprint `624d5006…` → `f954247f…`，prose `2c62713f…` → `1fe52cfd…`；理由：P0-2 追加生成端硬约束；F1 仍保留逐字节 sha 断言并新增条款存在性断言）。
- **蓝图回看校验**：`validateBlueprintScope({ blueprint, plan, planned, prev })` 新增 `BLUEPRINT_CONTRADICTION`（复用 `ai/editing/ocb-text-lint.mjs` 的 `findSelfContradiction`，如「半枚完整」）与 `REPLAYS_PREV_ACTION`（覆盖率 ≥0.6 且 ≥4 token 重列上一章 `beats/must_include` 动作）；`#prevChapterBrief` 带 `must_include`；**无 goal 时不再整段 skipped**（只跳过依赖目标的 `BEATS_OVER_BUDGET` / `OUT_OF_SCOPE`；只有蓝图与目标都为空才 `skipped:true`）。重试仍失败沿用 `BLUEPRINT_OUT_OF_SCOPE`（detail 增 `replays`/`contradictions`）。
- **机械码（共享 lint `ai/editing/ocb-text-lint.mjs`）**：`evaluateOcbTextLint` 产出 `META_NARRATION`（确定性命中仅：上一章/下一章/前一章/后一章/本章/上一节/下一节/上一回/下一回/这一章/这一节；排除引号内对白与《书名》语境；「本章」在「基」前不误报）与 `SELF_CONTRADICTION`（窄模式「半枚/块/张/截/个/只/份/片 + (也/都/仍/还/依然)? + 完整」，不跨标点、不误报「半枚印章是完整的」）；在 `evaluateChapterQuality` 接入并注册 `ADVISORY_FIXABLE_CODES`（minor）；`buildRepairPrompt` 与 `runtime-fix.mjs proseTargetedInstructions` 加定向指令。「读者/作者」在故事内语境（书店/杂志/作家/身份等）正常用法多，**不再做确定性命中/不触发建议级付费修复**，仅保留在生成与复核提示词的软约束词表里（真正元叙述由 AI_REVIEW 语义复核发现）。
- **AI_REVIEW 前移（C3 方案 B）**：每章新顺序 = 门禁/阻断修复循环 → 建议修复(≤1) → **AI_REVIEW（COMMIT 前）** → 逐字校验通过的 major → `SEMANTIC_REVIEW_MAJOR`（correctness 阻断码，注册 `FIXABLE_BLOCKING_CODES`）进入阻断修复循环 → 重跑门禁 → AI_REVIEW 复检（同一正文哈希复用结果，不重复调用）→ STATE_PROPOSALS → COMMIT。`buildReviewPrompt` 扩 5 类检查（元叙述 / 逐句校对病句·残字·衍字·错别字 / 物件清点·位置·持有状态 / 章界承接 / 重演已完成动作）并新增 `prevTail`（上一章尾 1500 字）与 `chapterIndex` 入参；复核清单 `reviewPolicyChecklist()` 统一取 `ai/writing/policy.mjs` 的 WRITING_RULES（diagnostic 型，含 `diag_state_regression`）与 `ai/editing/ai-flavor.mjs` 的 SEMANTIC_CHECKS，同一 `policy_rule_id` 只出现一次。minor / 引文不逐字命中 / 引文过短 / 调用失败 / JSON 不可解析均**不阻断**（记 FAILED 或 unparsed，提交照常）；语义 major 达修复上限 → `QUALITY_GATE_FAILED`（正确性类不走风格例外）。`review_enabled=false` 时无 AI_REVIEW 步骤，行为/调用数与原实现一致。
- **旧 run / 断点兼容**：旧 run 已提交章按 `COMMIT DONE` 跳过（不补审、不回滚、不新增调用）；旧 run 未提交章按新顺序在提交前复审；同一章断点恢复若 `AI_REVIEW` 步骤 DONE 且 `input_hash === sha256(当前正文)` 则复用 findings（不调模型、不重复 `saveReview`），哈希不同或步骤缺失/FAILED 才重新调用。
- **事实矛盾误标 minor 的宿主升级（2026-12-24 实测）**：模型把「老座钟敲六下。五点四十一分」「与上一章送修人姓名相矛盾」等事实冲突误标为 minor，导致绕过阻断修复直接提交。新增纯函数 `promoteVerifiedFactualReviewFindings(text, findings)`：对逐字校验通过的 minor，若 issue/impact 含硬事实信号（自相矛盾/对不上/相矛盾/动作重演/未交代等）则升级为 major（保留 `severity_original` 与 `fact_conflict_promoted`）；明确属于「赘述/复述/换算/同一事实的两次表述」的风格意见不升级；旧轮次已升级条目按新规则可回落（`fact_conflict_demoted`），断点复用与重试都不会被误升级条目卡死。该函数在 `#runAiReview` 新结果与复用路径都执行。
- **AI 复核一次列全 + 批量修复（2026-12-25）**：旧的 `findings 最多 5 条` / `REVIEW_MAJOR_MAX_BLOCKING = 3` / 解析 `slice(0, 5)` 会让首检只报前几条 major，修完后再复核又冒出新 major，退化成串行循环。现改为：`buildReviewPrompt` 要求先通读全章、一次性穷举全部可逐字证实的问题（major + minor 全部列出，不得只报第一个/前几条；逐项覆盖统一复核清单、人物/物件位置与状态、空间方位、章界承接、事实账本与时间线）；上限统一为 `REVIEW_FINDINGS_MAX = 30`（`REVIEW_MAJOR_MAX_BLOCKING = REVIEW_FINDINGS_MAX`），解析 `parseReviewFindings`、阻断汇总 `verifiedSemanticMajorFindings`、`AI_REVIEW_BLOCKING_FINDINGS` 决策与复裁定论同源，复核调用 `max_tokens` 放宽到 `REVIEW_MAX_TOKENS = 4096`。修复仍是一次调用：`buildRepairPrompt` 新增【语义复核阻断项逐条清单（共 N 条，必须全部修复、一条不漏）】逐条列 quote/issue/impact，并要求「每一条问题都必须修复，一条都不能漏；逐条改完后输出完整正文」；DSH 同源指令同步。循环保持有界：一次复核列全量 → 一次批量修复全部 blocking（同轮可修建议项一并带上）→ 再复核一次；复检仍有遗留则同样整批再修，受 `max_repairs_per_chapter` / 预算 / `api_call_limit` 约束；逐字引文校验与 major 阻断门槛不变（minor 仍只落审稿不阻断，B11 契约不变）。
- **观察级扫描（不触发付费修复）**：`#runGates` 调 `scanAdvisoryIssues` → `scanEditing`（abilities `scene-logic`/`narrative-distance`，白名单 rule_id：`object-placement-conflict` / `process-explanation` / `narrator-intrusion` / `narrator-distance`）与 `narrativeCandidateSignals`，映射为 `EDITING_SCAN_ADVISORY` / `NARRATIVE_SCAN_ADVISORY`（minor，上限 8）；不注册 `ADVISORY_FIXABLE_CODES`、不进修复提示词/DSH 指纹、不进 `auto_fix.remaining_codes`，但保留在 QUALITY_CHECK 明细与提交门禁 issues。`ai/editing/scan.mjs` 的 `object-placement-conflict` 位置来源扩展 `攥/握/拿/揣`（+ 左/右手·拳·掌心·手中·怀中·袖中 或默认「手中」）与口袋容器别名。
- **修复提示词**：`buildRepairPrompt` 新增可选 `contextText`（上限 `REPAIR_CONTEXT_MAX_CHARS = 6000`，区块标题「【本章上下文（供核对设定与前文事实；可能截断）】」）与可选 `factBlock`；两处修复调用都传 `contextText: ctx.text`；`buildDshProseRepairPrompt` 支持 `factBlock`。
- **成本口径**：语义 major 触发修复时每章可能多出「与语义修复轮数相同」的复核调用（受 `max_repairs_per_chapter`、预算与 `api_call_limit` 硬闸门约束）；`wizard.mjs estimateRun` 的 MAX 自 2026-12-26 起按 `totalRepairsMax = repairsMax + 1`（每章预留 1 次例外修复，仅授权自动修复且常规轮数 > 0）与 `review ? min(2, totalRepairsMax) : 0` 次复检计，P50/P90 仍按常规口径（每章 1 次审稿，不含例外修复）。

### 事实账本与提交前核对（2026-12-22，P0-1）

- **纯函数模块 `ai/one-click-book/autopilot/fact-ledger.mjs`**（零依赖、无 I/O；唯一 import 是 `ai/editing/ai-flavor.mjs` 的 `compareNumbers`）：
  - Entry（10 键，不增字段）：`{ id, kind: 'item'|'rule'|'naming'|'space'|'promise', subject, attribute, value, chapter_id, evidence: { quote, offset }, status: 'effective'|'superseded'|'pending_author', updated_at }`；`id = fl:<kind>:<subject>:<attribute>`（`factEntryId`）。
  - `extractLedgerCandidates(chapters, { now }?)` 确定性命中：数量+量词、位置枚举、名称字数（需字数语境）、称法别名、规则触发→效果、位置状态转移（完成态动宾，否定句跳过）、笔锋方向；逐字证据取能唯一命中的整句。规则效果取触发后首个逗号之后的效果分句（`按了一次表冠，没响` 的关系条目值统一为「没响」），避免把动作对象「表冠」算进效果、跨章误报规则冲突（2026-12-24 实测修复）。
  - `normalizeLedgerEntries(entries, { chapters, now }?)`：证据必须在本章正文**唯一**命中才 effective（重算 offset 覆盖入参）；缺失/0 次/多次 → 强制 `pending_author`（不静默覆盖）；形状非法 → dropped。
  - `diffLedger(prev, next)`：同实体不同值/称法/规则 → 冲突清单（只作线索、不替作者选正典）；`mergeLedger(prev, next)`：可变状态跨章 supersede（保留历史），**不可变事实/同章互斥/相反新规则 → 强制 `pending_author`**（不生效、不注入）；同键同值去重（effective 与 pending_author 都按「实体键 + canonicalValue」去重；重复合并同一候选/崩溃重试不增加 pending，entries 身份序列稳定，digest 可复现）。
  - `formatFactBlock(entries, { maxChars = 1200, chapterId }?)`：只含 effective 条目、硬上限 1200 字（可传 800；超预算追加「另有 N 条已省略」），固定结构（物件/规则/称法/承诺/空间）。
  - `checkFactsAgainstLedger({ text, entries, chapterId, chapterIndex, beforeText }?)`：确定性核对 `count` / `name_chars` / `position`（负状态被断言「仍在/仍在嵌…」且无否定与转移）/ `brush_direction` / `rule_effect`（否定或相反方向 → 冲突，并把相反规则记为 `pending_entries`，`pending_author` 不直接生效）/ `naming`（如账本「子时纸签」而草稿「子时印」）；返回 `{ ok, blocking, code:'FACT_LEDGER_CONFLICT'|'OK', conflicts[], pending_entries[], semantic_review:{ required:true, checks, hints }, number_check }`；`semantic_review` 并入 AI_REVIEW 清单。
- **持久化 `ai/one-click-book/autopilot/fact-ledger-store.mjs` + 表 `ocb_fact_ledger`**（`db.js` 检查式迁移；host-contract 1.25.0）：按 `work_id + run_id` 归属；`loadLedgerEntries / insertLedgerEntries / replaceLedgerEntries（可在 withTx 事务内调用）/ setLedgerEntryStatus / countLedgerEntries`；**唯一键由 `(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status)` 组成**（同实体同章同引文的 effective 事实与新值 pending_author 可并存，不同 value/status 不会 ON CONFLICT 静默覆盖；entries 内完全同身份条目写入前去重，`inserted` = 实际写入行数）；**不自动确认 temporal binding、不写 `story_prop_states`/`story_facts`**（与作者确认时态语义分离）。跨 run 账本默认按冻结接口隔离（不复制上一 run）。
- **引擎接线**：deps 增加可选 `loadFactLedger({ runId, workId }) => Entry[]`（缺省/空 = 旧行为与旧提示词逐字节不变）；每章开始读既有账本 → `formatFactBlock` 作为独立参数硬注入 `buildBlueprintPrompt` / `buildProsePrompt` / `buildRepairPrompt` / `buildProposalPrompt`（位于 `contextText.slice(0,26000)` 之前、与 mandatory 同区，不被任何 slice 截断；空串不改变旧提示词）。门禁阶段 `checkFactsAgainstLedger` → `FACT_LEDGER_CONFLICT`（correctness 阻断码 + `FIXABLE_BLOCKING_CODES`，进入有界修复；修后复验仍冲突 → `QUALITY_GATE_FAILED`）。通过门禁后 `extractLedgerCandidates → normalizeLedgerEntries → mergeLedger(previousEntries, …)` 并并入 `check.pending_entries`；`commitCommand` 增加可选 `fact_ledger: { entries, summary }`（仅非空；缺省旧命令/digest/回执逐字节不变）。
- **提交事务（commit.mjs / server.js）**：`fact_ledger` 字段校验（Entry 形状/纯 JSON）；稳定账本指纹（排除 `updated_at`）进 digest；可选同步适配器 `applyFactLedger` 在 `writeChapter → applyProposals → applyCanonChangeSet → applyFactLedger → advanceCursor` 同事务内执行 `replaceLedgerEntries`，失败抛错 → 整章回滚；回执 `detail.fact_ledger` 带摘要（entries/effective/pending/conflicts/applied）；`pending_author` 条目在 `ocb_decisions` 写 `FACT_LEDGER_PENDING_AUTHOR`（不阻断、待作者确认）。
- **作者确认出口（2026-12-22 CR-05；2026-12-23 N-04/N-05）**：`GET /runs/:id/fact-ledger` 返回完整条目与 `pending[]`（pending 条目附 `current_effective` 当前生效对照，含 subject/attribute/value/chapter/evidence）；`GET /runs/:id` 追加 `fact_ledger_live`（实时计数，含 `conflicts` = 与当前 effective 值冲突的 pending 数）与 `fact_ledger_pending`（最多 100 条待确认明细，超出标 `fact_ledger_pending_truncated`）。`POST /runs/:id/fact-ledger/decide`（作者通道 + 同源；body `{entry_id, chapter_id, evidence_quote, value, action:'confirm'|'reject'}`；也兼容 `POST /runs/:id/fact-ledger/:entryId/confirm|reject`）：**仅 `EXPORT_READY` / `COMPLETED` 可改账本**，其余状态一律 409 `FACT_LEDGER_RUN_NOT_READY`（运行中还有后续章节提交，若允许确认会被下一章提交的旧账本快照覆盖）；`confirm` 把目标 pending 行置 `effective` 并把同实体旧 `effective` 行标 `superseded`（保留历史）；`reject` 把目标行置 `superseded`；同状态重复调用幂等（200 `idempotent:true`，不再写决策）；非 pending 的其他状态转换 409 `FACT_LEDGER_STATUS_CONFLICT`；成功写 `FACT_LEDGER_CONFIRMED|FACT_LEDGER_REJECTED` 决策与 `fact_ledger_entry_decided` 事件；**不自动确认 temporal binding、不写 `story_prop_states`/`story_facts`**。`fact_ledger_summary` 与导出 `manifest.gates.fact_ledger` 在实时账本表有行时以实时计数覆盖提交快照（`entries/effective/pending_author/superseded/conflicts`，带 `summary_source:'live_ledger'`、`conflicts_basis:'live_unresolved'`）；实时表为空时才回落到提交回执摘要并标 `summary_source:'commit_snapshot'`。前端完成页展示可展开明细与可用的「确认采用 / 拒绝」按钮；运行中只展示明细、按钮禁用并提示结束后处理。旧 run 无 `fact_ledger` 的旧回执，若升级后同 key 重试带账本会 `IDEMPOTENCY_CONFLICT`（低概率边界，已记录）。
- **已知边界**：状态提案 `rawEntries` 暂为 `[]`（proposal 输出 ledger 的 schema 未冻结；确定性 candidates + `check.pending_entries` 已覆盖并账）；「铁楔女人」与「娄七娘」无可见别名证据，不自动合并。

### 上下文 / canon / 状态接线（2026-12-22，P1-1）

- **canon 注入**：`ai/canon/changes.mjs` 新增 `suggestWorldEntryKeywords({ title, content })`（确定性关键词，≤12 个/≤160 字）→ OCB 自动入典 `world_entry` 的 keywords 为空时自动生成（失败则 add 默认 `is_pinned: 1` 进 mandatory）；`pickWorldEntries` 对旧库空 keywords 行在读取时同源派生；`buildNovelContext` 的 world/terms/角色命中 corpus 补入本章蓝图 JSON 与 `run.plan` 当前章目标（`goal/must_include/hook/title`），`castPlanCorpus` 同步。`adaptAiCanonChanges`：`add character` 按规范化名/别名/核心名命中既有角色时改为 `update`（别名合并、可 revert；同名不同人不自动合并；纯名字 add 对齐既有正名，store 同名 upsert）。另做有限 target 别名归一 `CANON_TARGET_ALIASES`（relationship/relation → character_relation，event → story_event，memory → story_memory），relationship 别名下缺失 lookup 时从 data/raw 提升 from/to/from_id/to_id；其余未知 target 仍按 `UNKNOWN_TARGET` 拒绝（2026-12-24 实测修复 `relationship` 卡停整章）。
- **角色去重与状态**：`selectSceneCharacters` 先过滤归档角色，再按「规范化核心名 + 名字括号内引号别名」归并跨 run 重复卡（保留更新时间/主键更新的卡，原顺序不变；`temporal_context.filtered.cast_duplicates_hidden` 记去重数）；时态 overlay 中角色未登记（overlay 无条目）时**不再清空 status**——保留角色卡旧值并标注 `（角色卡旧值；时态状态未登记，待确认）` + `status_source: 'character_card_unconfirmed'`（已登记角色 `status_source: 'temporal'`）。
- **事件/伏笔窗口**：`listStoryEvents` 按 `julianday(created_at)` 排序并输出 ISO（新增 `isoEventCreatedAt`/`mapStoryEventRow`）；`listOpenForeshadowEvents(workId, 240)` 全量未闭合伏笔；上下文事件层 30 条 = 最近 12 + 按未闭合承诺/规则句/与本章材料相关打分补齐（`selectContextEvents`）；伏笔层 20 条 = 最近 10 + 最早 10 开篇承诺（`selectOpenForeshadowEvents`）；`story_events.created_at` 写路径（canon 应用三处）与启动时全量归一为 ISO（只改格式不改时刻，幂等）。
- **CONTEXT 审计字段**：`ocbAutopilotBuildContext` 的 `sources` 读 `layer.sourceId`（保留 `sourceIds` 兼容）；新增 `layer_sources` 逐层审计（sourceIds/bodyLength/emitted/dropped/truncated）；返回 `manifest` 同时给真实字段与旧别名（`original_chars/adopted_chars/trimmed_chars`），`trimmed_layers` 过滤生效，`ocb_steps.CONTEXT` 能回答「哪层哪条进了上下文、哪层被截」。
- **计划层收窄**：`ocbAutopilotBuildContext` 能定位到本章 `planEntry` 即传 `chapterPlan`（不再要求 goal 非空）；无 goal 章 outline 改为当前线 + ±1 章（`renderPlanScopedOutline` 回落章摘要），不再注入全量 240 章。
- **状态层不静默为空**：`ai/story-state/temporal/service.mjs` 的 `analysisContext` 失败带 `code/detail/diagnosis/advisory`（如「章前状态不可用：<code>（<detail>）」）；新增只读 `storyStateDiagnosis({ workId, chapterId })` → `{ enabled, status: 'ok'|'empty'|'pending'|'failed'|'disabled', summary, warnings, trusted, stop, analysis_failed, facts{…}, chapter{…} }`（不写表、不自动确认 binding）。server 新增 `recordOcbStoryStateWarning`（同 run+章节只记一次：`ocb_decisions` `STORY_STATE_UNAVAILABLE` + `ocb_events` warning）与 `ocbStoryStateDiagnosisOf`；`ocbAutopilotBuildContext` 返回 `warnings`/`story_state_status`/`layer_sources`；`ocbAutopilotCommitChapter` 加可选同步适配器 `storyStateNotice` → 回执 `detail.story_state`。
- **判据**：canon 写入不再悬空（关键词生成/置顶兜底）；重复角色不并存（仅合并可证同一个的别名）；事件/伏笔窗口不再挤出早先规则/开篇承诺；story_state 空/待确认/分析失败必须有可见告警（不阻断、不自动确认 binding）。

### 整书审读 v2 与作者决策（2026-12-22，P0-4；C2）

- **提示词/契约 v2（`ocb-book-audit-v2`）**：可报类别新增「单章内部事实自相矛盾」与「称谓/规则未定义（需作者选口径）」；仍禁报单章措辞/错别字/排版/文风/AI 味；写明 confidence/action/scope/weak 语义、输出长度约束（整份 JSON ≤ `BOOK_AUDIT_OUTPUT_CHARS_HINT=3000` 字 ≈ 4096 token 预算：why ≤300、summary ≤120、quote 尽量 ≤200、优先 1–6 条最多 12 条）。
- **finding 新字段**（解析白名单保留；`patch/replacement/rewrite/...` 仍剥离）：`action: 'auto_fix'|'author_decide'`（缺失/非法归一为 `author_decide`）、`scope: 'cross_chapter'|'intra_chapter'`、`suggested_action`、`author_question`、`options`、`acceptance`、`must_keep`、`do_not_add`、`weak`（本 finding 含弱证据）。`BOOK_AUDIT_MAX_QUOTE_CHARS=1000`、`BOOK_AUDIT_MIN_QUOTE_CHARS=8`。
- **证据/confirmed 规则**：原始 evidence >6 取前 6 条**有效**证据（不足 2 条仍剔除）；弱证据 = 引文 <8 字 / 章节内多处出现 / 同 finding 同章同引文重复 → 标 `weak`，该 finding 不得 confirmed；`intra_chapter` 需同章 2 条**不同位置**强引文方可 confirmed，`cross_chapter` 维持 ≥2 章；confirmed 不达标降为 hypothesis（不整条丢弃）。
- **阻断公式（v2）**：`isBlockingFinding = (confidence==='confirmed' || action==='author_decide') && (severity==='blocker' || severity==='major')`——author_decide 的 major/blocker（如 F005/F006 式 major+hypothesis）也必须作者表态（选方案或 keep+理由），不再折叠进「提示级」。
- **先校验后截断**：对全部原始候选做校验，存活 >12 才截前 12（`truncated_count` = 存活数 - 12、`dropped_count` = 整条剔除数）。模型说 `issues` 但 0 条存活 → 返回 `model_verdict:'issues'` 与 `issue_without_findings:true`（告警位）；engine 落步骤 detail 并在 `BOOK_AUDIT_RECORDED` reason/事件中写明「候选发现全部未通过逐字证据核验或为空……这不等于未发现问题」，**不得**写成「未发现/通过」；前端 `done` 且该标志为真时显示审读告警，不显示「未发现需阻断的跨章冲突」。
- **输出预算与估算**：`BOOK_AUDIT_MAX_TOKENS` 保持 `4096`（压缩输出契约而非提高上限）；wizard `CALL_SHAPES.book_audit = {input:67000, output:4096}` 不变；关闭态（未开启审读）的 consent/flags/hash/估算逐字节不变。
- **60k 上限与向导**：`estimateRun` 在开启审读且预计正文 `chapters × wordsPerChapter >= 60000` 时返回 `warnings` + `uncertainty`（提示会 `TOO_LARGE` 被跳过、不调用模型不计费、不自动分窗；分窗审读是作者显式授权的规划项，不在本轮实现自动分窗计费）。`validateStep('plot')` 新增非拦截告警 `CHAPTER_GOAL_MISSING`（缺本章目标的章数/示例章号；不伪造 goal、旧 plan 字段集合逐字节不变）。
- **完成页/向导（P0-4 前端）**：`normalizeBookAuditView` 读 `model_verdict`/`issue_without_findings`；`isBlockingAuditFinding` 同步 v2 公式；阻断项/提示级/过期旧发现展示元信息（跨章冲突/单章内矛盾、需作者选口径、可机械局部修订（P1 接入）、证据较弱）、可选方案 `data-audit-option`、验收判据、must_keep、do_not_add、建议处理方向（全部 `esc()`）；`not_requested` 明确写「未启用不等于已检查（未启用 ≠ 已检查）」；确认页新增 60k 长书提示 `#ocbv-audit-too-large-hint`。

### 作者确认后的局部修订闭环（2026-12-22，P1-2）

- **入口与定位**：仅在 `EXPORT_READY|COMPLETED` 的完成页由作者显式操作（`POST /runs/:id/book-audit/decision|repair|reaudit`），**不进自动 `#loop`**（提交后改前章会级联影响后续章生成/回执/hash，系统未为「提交后改文再续写」设计事务）。审读发现 → 作者表态（keep/fix/defer/author_decision）→ 对 `fix`/选定方案的 finding 做**局部修订**（提案→预览→作者确认应用三步，绝不整章重写、不替作者选正典）。
- **纯模块 `ai/one-click-book/autopilot/book-audit-repair.mjs`**（零依赖、无 I/O、无模型调用；`BOOK_AUDIT_REPAIR_PROTOCOL_VERSION=2`、`MAX_TARGET_CHARS=5000`）：
  - `snapshotOfChapter(baseText, chapterId)`（与 `public/revision-patch.js` 同形：`snapshot_id=<ch>@sha256:<hex>`、`base_hash=sha256:<hex>`）；局部修订写回不再整章 `plainToStoredHtml(updatedText)`：以当前存储 HTML（`baseRaw`）为底，按与 `text-utils.js` 的 `htmlToPlain` 同口径的字符→原始 HTML 区间映射（`mapHtmlPlainUnits`）只替换补丁授权区间（`spliceStoredHtmlForRepair`），未授权 HTML 字节不变；替换文本转义、换行写 `<br>`，并要求回读 `htmlToPlain(storedHtml) === updatedText`；补丁跨过标签/块边界时再用 `isBalancedStoredHtml` 校验标签配对与嵌套：能安全折叠（如删除整段、同标签段落合并）则允许，失衡（孤立闭合标签/未闭合标签）返回 `BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH`（`tag_imbalance`）且不写库。`baseRaw` 与 `baseText`/`expectedStoredSha256` 不一致时同样 fail-closed。`plainToStoredHtml` 仍作为无 `baseRaw` 时的等价底稿/兼容工具保留。
  - `buildRepairTargets({ finding, baseText, chapterId })`：授权 target 只来自 finding 在本章的 evidence 逐字引文（trim 后）；必须**唯一出现**、≤5000 字、不等于整章、不与 `must_keep` 硬保护重叠；重复/互相重叠只保留一条；`span_id=ba-<finding>-tN`、`allowed_ops=['replace','delete']`；`must_keep` 出现区间进入 `protected`。
  - `planBookAuditRepair(input)`：payload `snapshot_id/base_hash` 不符/缺失/schema≠2 → `BOOK_AUDIT_REPAIR_HASH_MISMATCH`；调 `runRevisionPipeline({ expectedSchemaVersion:2, allowLegacy:false, authorization, selectedIssueIds:[finding.id] })`；仅 `ok && verified && unresolved.length===0 && coverage 全 patched && !safety_blocked` 才继续；修后复核 `compareNumbers`（数字不得缺失/新增/改值）、must_keep 计数不减少、do_not_add 计数不增加、注入 `deps.scanRedlines`（legacy 不增加）/`continuityCheck`（不新增 critical 且 unknown 视为失败）/`evaluateChapterQuality`（修后 ok，仅禁止新增 major/critical 问题码）；否则 409/422 返回 blocked/unresolved，**绝不回退整章重写**。
  - `applyBookAuditRepair(input, io)`：先 plan；ok 后 CAS（`io.readCurrentRawContent()` 的 sha256 必须等于 expectedStoredSha256，并发修改 → `CAS_MISMATCH`）；通过才 `io.write(plan)`；plan 失败/CAS 冲突/缺接口绝不写库。
  - 错误码：`HASH_MISMATCH / PAYLOAD_INVALID / TARGET_REJECTED / PIPELINE_FAILED / SAFETY_BLOCKED / UNRESOLVED / NOT_VERIFIED / NUMBER_CHANGED / MUST_KEEP_VIOLATED / DO_NOT_ADD_VIOLATED / GATE_FAILED / EMPTY_RESULT / STORED_HTML_MISMATCH / CAS_MISMATCH / WRITE_FAILED / ENGINE_UNAVAILABLE`。
- **服务端**（service.mjs）：`repair` 的 `plan:true` 为预览（无需 decision，不写库不调模型）；`plan:false` 应用必须已有 fix/author_decision 决定（否则 409 `BOOK_AUDIT_REPAIR_DECISION_REQUIRED`；author_decide 类须先选 option_id），传入 `baseRaw`（当前章节存储 HTML）并按 CR-03 只替换授权片段；`io.write` 在 `withTx` 内：事务内 CAS 重读 + 旧正文写入 `chapter_save_versions(kind='manual')` + CAS 更新 `chapters.content` + `BOOK_AUDIT_REPAIR` DONE 步骤（detail：finding_id/revision_of/receipt/stored_sha256/before_sha256/after_sha256/audit_hash/content_hash/patch_plan 字符数摘要/门禁摘要，不存改写全文）+ 决策 `BOOK_AUDIT_REPAIR_APPLIED` + 事件；失败不改正文并写 `BOOK_AUDIT_REPAIR_REJECTED`；修复后 `deps.afterChapterContentSave`（若注入）触发时序/缓存/通知/版本裁剪。
- **fix 决定与导出门禁（2026-12-22 CR-04）**：`fix` 只是修复意向，不再仅凭记录就解除阻断。`bookAuditView` 每条 finding 追加 `repair_applied`（只认同 finding_id + audit_hash + content_hash 的 `BOOK_AUDIT_REPAIR` DONE 回执）；`unacknowledged_blockers` 与 `exportRun` 的 `EXPORT_AUTHOR_DECISION_REQUIRED` 门禁均要求 fix 的 finding `repair_applied === true`（ack/keep/author_decision 仍直接解除；defer 不解除）。只记录 fix 而 repair 失败/未执行时导出仍 409；repair 成功后审读变 stale 需重新审读；前端同口径并显示「fix 决定已记录但修订未应用」。导出 409 文案与 `EXPORT_AUTHOR_DECISION_REQUIRED` detail 说明保留。
- **导出 hash 链**：`exportRun` 逐章 hash 校验从「只比 COMMIT stored_sha256」扩展为「**最新授权回执**：有 `BOOK_AUDIT_REPAIR` DONE 步骤取 `receipt.stored_sha256`，否则退回 `COMMIT.detail.stored_sha256`」；`previewOf` 的章节 `sha256` 同口径。旧 run 无新回执行为不变；无 stored hash 仍 `NO_STORED_HASH`。
- **修后审读**：正文变了 → `bookAuditView` 的 `content_hash` 不再匹配 → `stale`（旧的 ack/decision 因绑定旧 hash 自动失效）。作者显式 `POST /runs/:id/book-audit/reaudit`（`confirmed:true` 必填；只允许 `stale|failed`；前置预算/次数/定价门禁与 engine 共用同一份 `bookAuditCallPreflight` 投影预检（已花费 + 本次 reserve > 上限即 409，且**不写授权决策/不写失败消费标记**）；写 `BOOK_AUDIT_REAUDIT_AUTHORIZED` 决策，`evidence_refs` 含 `run/audit/content/confirmed:true/estimated_calls:1/spent_micros/budget_micros/calls/api_call_limit`（`call:<call_id>` 只在调用完成后由 `BOOK_AUDIT_REAUDIT_COMPLETED` / 步骤 detail 写入；授权决策本身不预知未来 call_id）；**2026-12-22 CR-01 异步化**：POST 只写授权并异步启动 `engine.reaudit(runId)` 后立即返回（`async:true`，run 状态保持 `EXPORT_READY/COMPLETED` 不切换），真实模型最长 30 分钟；前端改为轮询 `GET /runs/:id` 的新事件 `book_audit_reaudit_finished`（或后台启动失败 warning，seq 需大于请求前基线；每 1s 一次、约 30 分钟上限），不再依赖 `run.status` 活动态；同 run 并发 reaudit 在写授权前被 `BOOK_AUDIT_REAUDIT_IN_PROGRESS` 拒绝；**2026-12-23 N-02/N-03**：重审在途时 `bookAuditView.status='reaudit_in_progress'`（不临时降级 failed/skipped），导出在逐章 hash 之前一律 409 `EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS`；engine 用独立 `reauditTasks/reauditControllers` 登记任务，`stop(runId)` 会中止在途模型调用，中止后新步骤 `FAILED(ABORTED)`、授权按 `BOOK_AUDIT_REAUDIT_FAILED`/`code:CANCELLED` 消费、run 保持 `CANCELLED`，不会写 `BOOK_AUDIT DONE` 或 `COMPLETED`；**N-06**：`#collectBookAuditChapters` 与服务层 `bookAuditChaptersOf` 同口径跳过已删除的已提交章节（不再把空文本计入授权哈希）。engine 的 `reaudit(runId)` 只消费未用授权，允许归档旧 `BOOK_AUDIT` 为 `BOOK_AUDIT_Rn` 后落新结果并写 `BOOK_AUDIT_REAUDIT_COMPLETED/FAILED` + finished 事件；无 engine.reaudit 时 EXPORT_READY 托管回退：归档旧步骤 → PAUSED→RUNNING → engine.start；COMPLETED 无 engine.reaudit 时 409 `BOOK_AUDIT_REAUDIT_NOT_READY`，不扣费。前端 409/服务端拒绝明确提示「服务端拒绝，未发起授权/未产生新费用」；网络超时/断网只提示「无法确认服务端是否已发起重新审读或产生费用，请刷新状态」，绝不声称未授权/未计费。同一授权只消费一次；自动路径「已有 BOOK_AUDIT 绝不重调」不变。
- **仅白名单自动/一键修**：`action==='auto_fix'` 且验收可机械判定的才可由前端引导机械修订（如 F009/F011/F015）；F001–F004 正典选择只给选项由作者拍板，不得自动改。

### 失败与阻塞口径

`BLOCKED` 的 `failure_code` 至少覆盖：

`CONTEXT_EMPTY`、`BLUEPRINT_INVALID`/`BLUEPRINT_EMPTY`、`BLUEPRINT_AS_PROSE`、`BLUEPRINT_OUT_OF_SCOPE`、`EMPTY_PROSE`、
`QUALITY_GATE_FAILED`、`MODEL_CALL_FAILED`、`API_CALL_LIMIT_REACHED`、`BUDGET_REACHED`、
`BUDGET_EXCEEDED`、`COST_UNVERIFIABLE`、`PROPOSAL_COMMIT_FAILED`、`FINAL_REVIEW_FAILED`、
`EXPORT_FAILED`、`CROSS_WORK_CHAPTER`、`STATE_PROPOSAL_TOO_LARGE`、`STATE_PROPOSAL_INVALID`、
`PROPOSAL_DEP_NOT_WIRED`、`PROPOSAL_REFS_MISMATCH`、`REDLINE_SCAN_UNKNOWN`、`CONTINUITY_CHECK_UNKNOWN`、
`DSH_REPAIR_UNAVAILABLE`。

**硬阻塞必须停住**：跨作品污染、预算/次数上限、质量门禁达上限、提案超限纠正后仍超限、提案协议漂移、
提案提交失败、导出 hash 不一致。不会"继续写下一章假装成功"。

整书审读的普通失败/超限/空章**不是**硬阻塞：步骤记 `FAILED`/`SKIPPED`、决策记 `BOOK_AUDIT_FAILED`/`BOOK_AUDIT_SKIPPED`，运行继续 `FINAL_REVIEW` → `EXPORT_READY`（导出不阻断但如实透传；见 §九/§十）。

---

## 六、通道选择

`auto` 的解析顺序（**不是**"第一个有 Key 的配置"）：

1. 作品级 `model_routes(work_id, purpose='writing')`；
2. 全局 `model_routes(0, 'writing')`；
3. 全库只有一个可用配置 → 直接用它（不存在选择）；
4. 有多个可用配置但没有路由 → `NEEDS_CONFIG`（拒绝隐式挑选）。

- 直连：复用 `callAIStream`（`/api/ai/write_stream` 同源客户端），真实 usage 可回传。
- Harness：复用 `runHarnessTaskWithProgress` + `NOVELSTUDIO_BASE_URL / WORK_ID / CHAPTER_ID /
  PROPOSE_MODE` 环境契约；dsh 不回传 token usage，因此该通道的 **实际费用显示为未知**，
  预算按"调用前字符估算"做保守预占；调用次数上限仍然硬生效。
- 显式选择 `harness` 但本机 dsh 不可用 → 预检 `BLOCK` / 估算 409 `HARNESS_UNAVAILABLE`，
  **不会**悄悄降级到直连或离线模式。

---

## 七、预算、token 与费用口径

- 账本表 `ocb_usage`：每次模型调用一行（**失败也记**），包含
  `call_id/run_id/work_id/chapter_id/stage/channel/provider/model/reasoning_effort/started_at/finished_at/
  duration_ms/success/retry_index/prompt_tokens/completion_tokens/reasoning_tokens/
  prompt_cache_hit_tokens/prompt_cache_miss_tokens/total_tokens/finish_reason/usage_available/
  usage_unknown_reason/price_table_version/estimated_cost_micros/actual_cost_micros`。
- 金额用 **整数微元**（1 CNY = 1,000,000 微元）的 BigInt 运算，不出现浮点尾差。
- 价格表存 `ocb_pricing`（版本 + 生效时间 + 来源 + 逐模型价格），内置参考价只作默认，
  可以在设置页/接口覆盖。前端只展示，不计算账单。
- **没有 usage → 实际费用 unknown**；**没有该模型价格 → 费用 unknown**；unknown 绝不当 0。
  预算占用 = 已知实际费用 + 未知调用的保守估算；达到上限先暂停/阻止下一次付费调用。
- **单次费用上限（元）有两层规则**：默认 **2 元/次运行**（防手滑），硬上限 **100 元**（代码常量，
  不随配置变化）。任何来源的值都会被夹到 `[0.01, 100]` 两位小数；非法值不作为上限（回落下一层）。
- **上限有三个来源，越靠前越优先**（接口 `budget_cap_source` 字段如实回传，界面直接显示来源）：

  | 来源值 | 出自哪里 | 怎么改 |
  | --- | --- | --- |
  | `setting` | AI 设置页「一键成书 · 单次费用上限」（落 `app_settings.ocb_budget_cap_cny`） | 本机浏览器里改，保存即生效 |
  | `env` | 启动服务时的环境变量 `NOVELSTUDIO_OCB_BUDGET_CAP_CNY` | 改环境变量必须重启进程 |
  | `default` | 内置默认 2 元 | — |

- **保存即生效**：`PUT /api/novel/ocb-budget` 把值写进 `app_settings` 后立刻注入向导模块
  （`setBudgetCapCny`），下一次向导校验与 `wizardView` 读到的就是新上限——**不需要重启服务、不改环境变量**。
  启动时也会重新注入一次（`applyOcbBudgetCap`），所以重启后设置仍然有效。
  接口：`GET /api/novel/ocb-budget` 读（返回 `budget_cap_cny / budget_cap_source / budget_cap_source_label /
  hard_cap_cny / default_cap_cny / env_cap_cny`），`PUT` 写（body `{cap_cny: 10}`；`{clear: true}` 恢复默认
  2 元；缺字段/非数字/超 100/低于 0.01/超两位小数一律 400，并带机器可判错误码）。
- **把上限"当场放大"必须带金额级确认**（`validateStep('automation')`，安全线 C = 当前生效上限：
  - 向导里的费用上限 `X <= C`：直接通过，并**清空**旧的确认记录；
  - `C < X <= 100`：请求必须带 `budget_ack_cny`，且其数值必须**正好等于 X**，否则 400
    `BUDGET_ACK_REQUIRED`（`errors[0].field = 'budget_ack_cny'`）。只有这一种确认方式会让"这次运行"的
    预算变成 X；确认只对这一个金额有效，改数字要重新确认（界面上是勾选框 `ocbv-budget-ack`）；
  - `X > 100`：400 `BUDGET_HARD_CAP`（**不截断**——"按 100 保存"会让人以为 500 生效了）。
  - 确认写进授权：`consent.budget_ack = {cny, at}`，**并且参与 `consent_hash`**（这是范围扩张，与
    确认页追加的 `accepted_unpriced` 相反）。`at` 由**保存这一步**的服务端时钟生成，不在
    `buildConsent` 里取当前时间——否则 `estimate → confirm` 的 hash 必然漂移。
  - `buildConsent` 会再判一次：没有与金额完全一致的确认时，预算按 C 记入（fail-closed），
    `run.budget_limit_micros` 直接取授权里的那份，不再单独乘一次。
- 调用次数上限单独生效；失败重试计入调用次数与账本。
- **DSH 运行时修复与提案纠正也走同一个 `#callPaid`**：占调用次数、计入 `ocb_usage`（`stage='DSH_REPAIR'`、
  `channel='dsh'`、`provider='dsh (readonly repair)'`、`usage_available=0`）；dsh 不回传 usage，按基准模型
  `run.model || 'deepseek-flash'` 保守预占并估算（`estimated_cost_micros`），**实际费用保持未知**
  （`actual_cost_micros=null`）；**实际发起过**的失败调用同样记一行 `success=0`；而前置不可用
  （`HARNESS_UNAVAILABLE` / `HARNESS_BUSY` / `DSH_REPAIR_DISABLED`）根本没发起调用，不记账、不占次数/预算（NR-08）。
  账本 `reasoning_effort` 记录本次调用的实际参数（显式 `reasoningEffort` 优先，其次 run 级默认，NR-24）。
- **费用估算（`estimateRun`）**：`propose` 开启时每章 max 调用数 +1（提案纠正），max 费用同样加一次
  `CALL_SHAPES.proposals` 形态；P50/P90 仍是正常路径口径（不把纠正算进概率期望）；`uncertainty` 追加
  「自动修复/提案纠正可能调用本地 DSH 子进程，usage 不可得、实际费用未知」。
- **整书审读的估算口径**：只在开启时加一次独立调用（`CALL_SHAPES.book_audit = { input: 67000, output: 4096 }`：输入按 60000 字符上限 × 1.1 + 固定说明约 1000 token，输出按调用 `max_tokens=4096`）：`calls.p50/p90/max` 各 +1，输入/输出/reasoning token 与费用同步加一次该形态，不随章节数变化；未开启时估算对象逐字节不变；未定价模型仍为 `unknown`（`cost_micros` 为 `null`、`calls` 仍 +1）。0 章但开启时也按 +1 次/一次费用估（实际执行因 `NO_CHAPTERS` 跳过、不调用、不产生 usage——宁可多估不低估）。
- **整书审读调用**走同一个 `#callPaid`（`stage='BOOK_AUDIT'`、`chapter_id=0`、`max_tokens=4096`、`reasoning_effort='off'`）：占调用次数、计入 `ocb_usage`（实际发起过的失败调用也记一行；前置门禁拒绝不发起也不记）；不自动重试；超限/空章不调用模型、不记 usage。
- 向导阶段的 AI 候选生成也是付费调用：记在 `ocb_usage(run_id='wizard:<id>')`，
  估算响应与界面会单独显示"预运行调用/费用"，**不混进**运行预算的估算里。
- 确定性本地扫描（红线/连续性/质检/结构检查）**不计** API 调用。

---

## 八、状态机与恢复

`WIZARD_DRAFT / WORK_SELECTED / PREFLIGHT_SCANNING / NEEDS_INPUT / PLAN_READY /
RUNNING / CHAPTER_CONTEXT / BLUEPRINT / PROSE_GENERATION / REDLINE_SCAN /
CONTINUITY_CHECK / QUALITY_CHECK / REPAIRING / STATE_PROPOSAL / CHAPTER_COMMIT /
FINAL_REVIEW / EXPORT_READY / EXPORTING / COMPLETED / PAUSED / BLOCKED / FAILED / CANCELLED`

- 迁移在 `store.transition()` 里校验；终态不可复活。`DSH_REPAIR` 是调用账本/决策/步骤里的 stage 名，
  **不新增状态机状态**：阻断修复期间运行状态仍在 `REPAIRING`，提案纠正期间仍在 `STATE_PROPOSAL`。
- **整书一致性审读同样不新增状态机状态**：`BOOK_AUDIT` 只是 `ocb_steps`/调用账本/决策/事件里的 stage 名，在全部章节提交后、`FINAL_REVIEW` 前执行，每次 run 最多一次自动调用。恢复/重启/重试时，只要已有 `BOOK_AUDIT` 步骤（任何状态）就不会再调用模型；`RUNNING`/`INTERRUPTED` 步骤在再次走到审读点时落成 `FAILED`（`error_code='INTERRUPTED'`）且不重复计费；`DONE`/`SKIPPED`/`FAILED` 原样保留。暂停/取消/中止期间的步骤如实记 `PAUSED`/`CANCELLED`/`ABORTED`，已付费结果不丢弃。
- 恢复：
  - 刷新/关闭浏览器：向导与 run 都在 SQLite；界面按 localStorage 里的 id 重新拉取；
  - 服务重启：启动时扫描活动状态 run，`INTERRUPTED` 掉在途步骤，然后从断点继续；
  - 已完成的步骤（含已生成的蓝图/正文草稿/提案）不会重复调用模型；
  - 暂停在安全断点生效（在途调用完成后停）；取消不删除已提交章节；重试从断点继续：已提交章节直接跳过
    （不会重跑模型），从失败章/未提交步骤继续；`run_started` 事件会写明「已完成 N 章不重跑」。
  - `GET /runs/:id`（未带 `since_seq`）返回**最近** 200 条事件（不是最早的 200 条）并带 `latest_seq`；
    前端用 `latest_seq` 作 SSE `last_event_id` 续传并忽略 `seq <= 已处理游标` 的旧事件——否则长运行/重试后
    从第 1 章的正文 delta 开始重放，会把面板的当前章与进度拨回第 1 章（看起来像从第 1 章重新开始）。
  - 质检达上限 / 状态提案超限 / DSH 修复已尝试等导致的 `BLOCKED`：重试会给**当前章**重置修复/纠正计数——
    `PROSE_GENERATION` 的 `repairs_used`、`dsh_repair_attempts`、`advisory_repair_used`、
    `dsh_attempted_fingerprints`、`dsh_applied_fingerprints`，以及 `STATE_PROPOSALS`（若存在）的
    `proposal_correction_used`、`proposal_correction_calls`、`dsh_repair_attempts`；草稿、已完成步骤与
    已付费调用都保留。否则"重试"会立刻撞回同一个上限。重试事件 payload 写明「作者重试：已完成步骤不重跑；
    阻塞步骤重试会重新调用并可能计费」，是否重置写进 `repair_budget_reset`。
  - **`EXPORT_READY` 可取消（`can.cancel=true`；服务端 `cancelRun` 的守卫是"非终态即可取消"）**：
    `EXPORT_READY` 不在活动状态列表里（不会被恢复执行）也不是终态，`active_work_id` 仍占着作品——
    同作品新运行会被 `WORK_RUN_ACTIVE` 拒绝。若已提交章节在运行完成后被删除，preview 里该章为
    `MISSING`、正式章节 0 → 导出 409 `NO_COMMITTED_CHAPTERS`；旧版 `can.cancel=false` 又让取消按钮不可用，
    运行既导不出也取消不了、整部作品被锁死（2026-12-18 实测 `run-912745281f97`：唯一已提交章节在完成 1 分钟后
    被删除）。现在 `runDetail.can.cancel = !terminal(status)`（与 `cancelRun` 同口径），完成页在 0 已提交时
    显示提示并提供「取消该运行并返回入口」（POST `/runs/:id/cancel` → `CANCELLED` 释放 `active_work_id` →
    清本地 run id 回入口），作者可立即重新发起新运行。
- 幂等：`idempotency_key` 唯一；同一向导重复确认返回既有 run（`reused=true`）。
- 同作品互斥：`ocb_runs.active_work_id` 的部分唯一索引原子保证"同一作品不能同时跑两个冲突运行"。
- **选书前拦截（2026-12-26）**：`GET /work-options` 为每部作品带 `active_run`（来自 `active_work_id` 真值，
  含 `run_id / status / stage / chapters_done / chapters_total / can_cancel`；没有则为 `null`）。
  作者在入口或向导里选择一部仍有 `active_run` 的作品时，前端先刷新 `/work-options`，显示
  「有进行中的一键成书任务」卡片与「关闭该任务（取消运行）」按钮（POST `/runs/:id/cancel` → `CANCELLED`
  释放作品），**不创建向导、不进入流程**；作品列表也提前标出进行中的 `run_id` 与状态。
  若运行是恰好在选书后才启动（竞态），最终确认收到 `WORK_RUN_ACTIVE` 时同样落到这张卡片，而不是只留一句报错。

---

## 九、HTTP API（新增/扩展）

所有写操作继续受**作者通道**（拒绝 `X-Novel-Agent`）与**本机 Origin/Host** 检查保护。

| 方法 | 路径 | 说明 | 模型调用 | 写库 |
| --- | --- | --- | --- | --- |
| GET | `/api/one-click-book/work-options` | 作品列表 + 统计 + 路由状态 + 每部作品的 `active_run` + 通道/配置/价格表 | 否 | 否 |
| POST | `/api/one-click-book/wizard` | 创建向导（`mode=new|existing`） | 否 | 是 |
| GET | `/api/one-click-book/wizard/:id` | 读取向导（含下一步/通道解析） | 否 | 否 |
| POST | `/api/one-click-book/wizard/:id/step` | 保存一步 | 否 | 是 |
| POST | `/api/one-click-book/wizard/:id/preflight` | 确定性完整性检测 | 否 | 是（缓存结果） |
| POST | `/api/one-click-book/wizard/:id/suggest` | AI 候选（不写正典） | **是**（计入账本，≤8 次/向导） | 是（账本） |
| POST | `/api/one-click-book/wizard/:id/plan-chapters` | 按剧情线生成章节计划（只写向导草稿） | **是**（计入账本；单次 ≤24 块、单会话 ≤24 次） | 是（账本 + 草稿） |
| POST | `/api/one-click-book/wizard/:id/apply-candidates` | 作者确认后写正式表 | 否 | 是 |
| POST | `/api/one-click-book/wizard/:id/fill` | 确定性补齐 | 否 | 是 |
| POST | `/api/one-click-book/wizard/:id/estimate` | 估算 + `consent_hash` | 否 | 是（缓存） |
| POST | `/api/one-click-book/wizard/:id/confirm` | 最终确认 → 创建 run 并启动 | 否（执行器随后才调用） | 是 |
| GET | `/api/one-click-book/runs` | 运行列表（可按 work_id） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id` | 运行详情（进度/步骤/事件/决策/can/`auto_fix_log`/`book_audit` 审读视图/`fact_ledger_live`/`fact_ledger_pending`；无 `since_seq` 时返回最近 200 条事件 + `latest_seq`） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/fact-ledger` | 事实账本条目列表 + `pending[]`（含 `current_effective` 当前生效对照）+ 实时计数 | 否 | 否 |
| POST | `/api/one-click-book/runs/:id/fact-ledger/decide` | 作者对 `pending_author` 事实条目确认采用（effective，旧 effective 标 superseded）或拒绝（superseded）；body `{entry_id, chapter_id, evidence_quote, value, action:'confirm'|'reject'}`；也兼容 `/fact-ledger/:entryId/confirm|reject` | 否 | 是（`ocb_fact_ledger` 状态 + 决策/事件） |
| GET | `/api/one-click-book/runs/:id/events` | SSE（`Last-Event-ID`、心跳、终态收尾） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/usage` | 调用账本 + 汇总 + 价格表 | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/preview` | 预览（只含已提交章节；章节项带 `auto_fix` / `quality_exception` / `style_exception_codes`） | 否 | 否 |
| POST | `/api/one-click-book/runs/:id/pause|resume|cancel|retry` | 生命周期 | 否 | 是 |
| POST | `/api/one-click-book/runs/:id/book-audit/ack` | 作者确认整书审读发现（「作者已知并保留」）：body `{finding_id, note}`；只写 `ocb_decisions` | 否 | 是（决策账本） |
| POST | `/api/one-click-book/runs/:id/book-audit/decision` | 作者决策（2026-12-22）：body `{finding_id, audit_hash, content_hash, decision:'keep'|'fix'|'defer'|'author_decision', option_id?, note}`；写 `BOOK_AUDIT_DECISION` | 否 | 是（决策账本） |
| POST | `/api/one-click-book/runs/:id/book-audit/repair` | 局部修订（2026-12-22）：`plan:true` 预览不写库；`plan:false` 应用（需 fix/author_decision 决定；CAS+同事务+版本备份+`BOOK_AUDIT_REPAIR` 步骤+决策） | 否 | 是（仅 plan:false 成功时） |
| POST | `/api/one-click-book/runs/:id/book-audit/reaudit` | 作者显式重新审读（2026-12-22；CR-01 异步化）：`confirmed:true` 必填；预算/次数/定价投影门禁通过才写 `BOOK_AUDIT_REAUDIT_AUTHORIZED` 并异步启动，立即返回 `{reaudit_started:true, async:true}`；仅 stale/failed 可调用；前端轮询 `book_audit_reaudit_finished` 事件 | **是**（1 次，仅在门禁通过后） | 是（决策/步骤/usage） |
| POST | `/api/one-click-book/runs/:id/export` | 作者选择格式导出 | 否 | 是 |
| GET/POST | `/api/one-click-book/pricing` | 读/写价格表（写需 `confirmed=true`） | 否 | 是 |
| GET/PUT | `/api/novel/ocb-budget` | 读/写单次费用上限（写需作者通道；`{clear:true}` 回默认） | 否 | 是（`app_settings`） |

旧端点 `status/artifacts/jobs/start/approve/pause/resume/cancel/retry/publish` 保持兼容。

### 整书审读视图、作者确认与错误码（2026-12-21）

`GET /api/one-click-book/runs/:id` 新增 `book_audit`（从 `ocb_steps` + 当前已提交正文 + `ocb_decisions` 现算，不新增表；只有 `BOOK_AUDIT` 步骤为 `DONE` 时才重读当前已提交章节并重算 `content_hash`，用于如实判定 `done`/`stale` 并映射证据——运行中（已开启但尚无步骤）/`SKIPPED`/`FAILED` 不读全章、不重算）：

```json
{
  "requested": true,
  "status": "not_requested | done | failed | skipped | stale",
  "summary": "…",
  "audit_hash": "…",
  "content_hash": "…",
  "findings": [{
    "id": "BA-1", "severity": "blocker|major|minor", "confidence": "confirmed|hypothesis",
    "topic": "…", "summary": "…", "why": "…",
    "evidence": [{ "chapter_id": 1, "chapter_index": 1, "chapter_title": "…", "quote": "…" }],
    "blocking": true, "confirmed": true,
    "acknowledged": false, "ack_note": "", "acknowledged_at": ""
  }],
  "dropped_count": 0,
  "truncated": false,
  "counts": { "blocker": 1, "major": 0, "minor": 0, "total": 1, "blocking": 1, "acknowledged": 0, "unacknowledged_blockers": 1 }
}
```

- **状态判定**：未开启（`consent.flags.book_audit_enabled !== true`）→ `not_requested`；**重审在途（`autopilotEngine.reauditInProgress(run_id)` 为真）→ `reaudit_in_progress`**（优先于步骤状态，不临时显示 failed/skipped）；步骤 `DONE` 且 `detail.content_hash === 当前已提交正文档的 bookAuditContentHash` → `done`；`DONE` 但哈希不符（或当前哈希为空）→ `stale`；步骤 `SKIPPED` → `skipped`；`FAILED`/`INTERRUPTED`/`RUNNING` 等其它步骤 → `failed`；已开启但还没有 `BOOK_AUDIT` 步骤 → `skipped`（**绝不显示通过**）。
- **字段口径**：`findings` 只在 `done` / `stale` 返回 `detail.findings`（`stale` 的旧发现仅供回看、不可确认）；`not_requested` / `failed` / `skipped` / `reaudit_in_progress` 为空数组 + 零 `counts`。`evidence.chapter_index`/`chapter_title` 按**当前**已提交章节集合映射（找不到 → `null`/`''`）；`audit_hash` 仅在 `done`/`stale` 返回；`content_hash` 为步骤记录值（无记录时为 `''`，运行中尚未审读时不现算）；`dropped_count` 为整条被剔除的候选发现数（`dropped_evidence_count` 只保存在步骤 detail，不在视图字段里）；`counts` 7 字段为 `blocker / major / minor / total / blocking / acknowledged / unacknowledged_blockers`。
- **`POST /api/one-click-book/runs/:id/book-audit/ack`**（作者通道 + 同源检查；body `{finding_id, note}`）：
  - 仅 `run.status ∈ {EXPORT_READY, COMPLETED}`，否则 409 `NOT_EXPORT_READY`；
  - `note` 去首尾空白后 2–500 字，否则 400 `BOOK_AUDIT_NOTE_INVALID`（detail 带 `note_chars/min/max`）；
  - 视图 `stale` → 409 `BOOK_AUDIT_STALE`；视图非 `done`（`not_requested`/`skipped`/`failed`）→ 409 `BOOK_AUDIT_FINDING_NOT_FOUND`；`finding_id` 为空或不在本次 `done` 结果 → 404 `BOOK_AUDIT_FINDING_NOT_FOUND`；
  - 可确认当前 `done` 结果中的任意 finding（服务端不限制必须为阻断项；前端只对阻断项给出输入框与按钮）；
  - 写 `ocb_decisions`：`decision='BOOK_AUDIT_ACKNOWLEDGED'`、`reason=note`、`evidence_refs=['finding:<id>', 'audit:<audit_hash>', 'content:<content_hash>']`（并带 `input_hash=content_hash`、`output_hash=audit_hash`）；**重复确认追加新行、历史不删**，视图取最新一条；**不改正文、正典或作品**——确认只表示「作者已知并保留/接受」；
  - 返回 `200 { ok:true, finding_id, ack_note, acknowledged_at, book_audit }`（`ack_note` 为 trim 后理由，`book_audit` 为刷新后的完整视图）。
- **相关错误码**：`NOT_EXPORT_READY`(409)、`BOOK_AUDIT_NOTE_INVALID`(400)、`BOOK_AUDIT_FINDING_NOT_FOUND`(409 状态非 done / 404 finding 不存在)、`BOOK_AUDIT_STALE`(409)、`EXPORT_AUTHOR_DECISION_REQUIRED`(409)、`EXPORT_BOOK_AUDIT_STALE`(409)。后两个是导出门禁错误，见 §十。

### 作者决策 / 局部修订 / 重新审读端点（2026-12-22，P1-2）

- **视图扩展（`book_audit`）**：findings 透传 `action / scope / suggested_action / author_question / options / acceptance / must_keep / do_not_add / weak` 与 `decision`（`{decision, option_id, note, decided_at}` 或 null）以及 `repair_applied`（存在该 finding 在本次审读下 `BOOK_AUDIT_REPAIR` DONE 回执才为 true）；`blocking` 使用 v2 公式（兼容旧 `f.blocking`）；顶层在请求了审读（非 `not_requested`）时追加 `model_verdict / issue_without_findings / dropped_evidence_count / truncated_count` 与 `story_state_summary / fact_ledger_summary`；`counts.unacknowledged_blockers` 为 decision-aware（ack 或 keep/author_decision 算已处理；**fix 必须 `repair_applied===true` 才算已处理**；**defer 与未应用的 fix 不解除阻断**）；`not_requested` 形状保持旧冻结 DTO 逐字段不变。
- **`POST /runs/:id/book-audit/decision`**（作者通道 + 同源）：校验 run=`EXPORT_READY|COMPLETED`（409 `NOT_EXPORT_READY`）、`note` 2–500 字（400 `BOOK_AUDIT_NOTE_INVALID`）、decision 枚举（400 `BOOK_AUDIT_DECISION_INVALID`）、stale/哈希不符（409 `BOOK_AUDIT_STALE`，detail.reason=`HASH_MISMATCH`）、非 done 或 finding 不存在（409/404 `BOOK_AUDIT_FINDING_NOT_FOUND`）、`option_id` 合法性（400 `BOOK_AUDIT_OPTION_INVALID`；`author_decision` 必须有 `opt-N`，`author_decide` 类 finding 的 `fix` 也必须有方案）。写 `ocb_decisions` `BOOK_AUDIT_DECISION`（`evidence_refs: finding:<id>, audit:<audit_hash>, content:<content_hash>, action[:option]`；`reason=note`；重复追加、视图取最新），返回最新 `book_audit` 视图。GET 同一路径 → 405。
- **`POST /runs/:id/book-audit/repair`**：body `{finding_id, audit_hash, content_hash, plan, patches?, payload?}`。`plan:true` 预览（可只给 `[{original, op:'replace'|'delete', replacement}]`，服务端用 `buildRepairTargets` 重建成 PatchV2，返回 `payload/updated_text/gates/receipt/targets`，不写库不调模型）；`plan:false` 应用须完整 PatchV2 且该 finding 最新决定为 `fix`/`author_decision`（否则 409 `BOOK_AUDIT_REPAIR_DECISION_REQUIRED`）；成功同事务写章后返回 `{ok, finding_id, updated_text, gates, receipt}` 与最新视图；失败 409/422 不改库。
- **`POST /runs/:id/book-audit/reaudit`**：body `{confirmed:true}`（缺失 400 `BOOK_AUDIT_REAUDIT_CONFIRM_REQUIRED`）；run 状态 409；未开启审读 409 `BOOK_AUDIT_NOT_REQUESTED`；**同 run 已有在途重新审读 → 409 `BOOK_AUDIT_REAUDIT_IN_PROGRESS`（不写新授权，优先于视图状态检查）**；view 仅 `stale|failed`（否则 409 `BOOK_AUDIT_REAUDIT_NOT_ALLOWED`）；前置预算/次数/定价用 `bookAuditCallPreflight` 投影预检（已花费 + 本次 reserve > 上限 → 409 `BUDGET_REACHED`/`BUDGET_EXCEEDED`/`COST_UNVERIFIABLE`/`API_CALL_LIMIT_REACHED`，**不写授权决策/不写失败消费标记**）→ 写 `BOOK_AUDIT_REAUDIT_AUTHORIZED` 决策 + 事件 → 异步启动 engine.reaudit 并立即返回 200 `{ok:true, reaudit_authorized:true, reaudit_started:true, engine_reaudit:true, async:true, run, book_audit}`（或 EXPORT_READY 托管回退归档旧 `BOOK_AUDIT` 为 `BOOK_AUDIT_R<n>` → PAUSED→RUNNING → engine.start；每次 run 恰 1 次新审读调用、计入 usage/预算/次数）；完成/失败由引擎写 `BOOK_AUDIT_REAUDIT_COMPLETED|FAILED` + `book_audit_reaudit_finished` 事件供前端轮询；**在途期间导出一律 409 `EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS`**；取消运行会中止在途重审请求并按 `FAILED/CANCELLED` 消费授权，步骤为 `FAILED(ABORTED)`，不会写 DONE；COMPLETED 且无 engine.reaudit → 409 `BOOK_AUDIT_REAUDIT_NOT_READY`（不写授权、不扣费）。
- **导出相关**：`exportRun` 失败清单/`manifest.gates.book_audit` 增 `decisions[] / model_verdict / issue_without_findings / truncated / truncated_count / dropped_count / dropped_evidence_count`；`manifest.gates.story_state / fact_ledger` 仅在数据非空时写入（含 `blocking:false`，不含正文/密钥）。

SSE 事件结构（节选）：

```json
{
  "event_id": "run-…:42", "run_id": "run-…", "status": "PROSE_GENERATION",
  "stage": "PROSE_GENERATION", "step": "第 3 章：生成正文", "percent": 42,
  "work_id": 1, "volume_id": 2, "chapter_id": 7,
  "chapters_done": 2, "chapters_total": 12, "chars_generated": 3180, "api_calls": 9,
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "reasoning_tokens": 0,
             "prompt_cache_hit_tokens": 0, "prompt_cache_miss_tokens": 0, "total_tokens": 0 },
  "cost": { "estimated_cny": "0.11", "actual_cny": "0.0023", "currency": "CNY",
            "status": "known", "unknown_reason": null },
  "elapsed_ms": 0, "eta_ms": null, "message": "正在生成正文", "blocking_reason": null
}
```

事件里**不会**出现 API Key、完整 prompt 或 `reasoning_content`。

---

## 十、完成页、预览与导出

### 唯一章题规则（F016，2026-12-21）

新增 `ai/one-click-book/export/chapter-headings.mjs`，把「章题显示成什么」与「正文开头重复章题要不要去掉」定为两个纯函数，MD/TXT/DOCX/EPUB/PDF **五格式共用**：

- `chapterDisplayTitle({ index, title })`（`index` 从 1 起，非正数/非有限回退 1）：空题名 → `第 N 章`；已有章回标记原样使用、**不重编号**；否则 → `第 N 章 题名`（题名先 trim）。
- `prepareChapter(chapter, index)` → `{ heading, body }`：只检查正文开头第一行非空行（允许 BOM/前导空白与 Markdown `#`/`##`…，闭合 `#` 亦可），去掉 `#` 标记后必须**完全等于** `title` 或 `heading` 才移除这一行（连同其后的空行）；只去一行，正文中间/后面的题名、开头无关标题（如 `# 第 1 章（修订）`、错号标题）与其余正文一律保留；`body` 其余部分**逐字不变**（含末尾空白与换行，不做 `\s+$` 裁剪；DOCX/EPUB/PDF 仍逐行 trim，为既有行为）。
- **章回标记是带排除表的前缀启发式**：正则认 `第 + 数字（阿拉伯/全角/中文数字）+ 章` 开头（`章` 后不要求边界），或 `第 + 数字 + 回/节/卷/部/篇/集/幕/话`（这些量词后面紧跟常见复合词时**不算**章回标记，如「第三节课」「第一回合」「第一幕落下」仍补 `第 N 章 题名`），或 `序章/序言/前言/引子/楔子/序幕/尾声/终章/后记/附录/番外/外传/结语`、`chapter N`（或罗马数字）；仍不是词典级判定，未列入排除表的复合词可能原样保留（已知边界见 §十二）。
- 五格式落点：MD `core.buildMarkdown` 正文 `## heading`、目录 `${i}. ${heading}` 同题；TXT 新增 `export/index.mjs buildTxtBook({ title, chapters })`，书名与各章 `${heading}\n\n${body}`（章题独占一行、空一行后接正文）以空行连接，不叠加 `第 N 章 第 N 章`；DOCX 每章一个加粗标题段（size 30）且正文按行 trim；EPUB 每章 `<h1>` 与 `toc.ncx` 同题；PDF（`buildPrintHtml`）每章一个 `<section>` + 单个 `<h2>`。
- 两套导出入口同路径：`core.buildMarkdown` / `exportAllFormats`（`export/docx.mjs`、`epub.mjs`、`pdf.mjs` 各自调用 `prepareChapter`）与 `server.js ocbAutopilotExportBook`（MD 走 `buildMarkdown`、TXT 走 `buildTxtBook`、DOCX/EPUB/PDF 复用同一组 builder）；旧的「每行删 `#` / 无条件拼章号」已移除；空文件与魔数检查（`bytes > 0`、`PK`、`%PDF`）保留。

- 预览只把 `status=COMMITTED` 的章节作为正式内容；`DRAFT_ONLY`（候选草稿）单独标注，不计入交付。
  章节项带 `auto_fix`（`attempts / resolved_codes / remaining_codes / exception_codes`）、
  `quality_exception`、`style_exception_codes`；旧运行/非提交章节为 `null / '' / []`。
  有残留轻微项或风格例外时完成页与结论卡不得显示「全部通过」（详见 §五「运行页与完成页的自动修复展示」）。
- 导出必须由作者在完成页选择格式（`confirmed=true`），先过门禁（顺序固定）：
  0. **重审在途检查（N-02）**：`engine.reauditInProgress(run_id)` 为真 → `409 EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS`（detail `{status:'reaudit_in_progress', audit_in_progress:true}`）；该检查早于逐章 hash/审读门禁，重审期间视图不再降级成 failed/skipped，不能借“先启动重审再导出”绕过 stale 阻断。
  1. 只导出已提交章节（0 章 → `409 NO_COMMITTED_CHAPTERS`）；
  2. 逐章 `stored_sha256` 与当前正文一致（提交后被改 → `409 EXPORT_HASH_MISMATCH`）；
  3. 密钥扫描（命中 → `409 EXPORT_SECRET_FOUND`）；
  4. 红线重扫：逐章 `deps.scanRedlines({ run, chapterId, text: \`# ${chapter.title}\n\n${chapter.content}\` })` 后汇总（**不再整书拼接重扫**，避免 `format:em-dash-overuse` 把逐章 1–2 次放大成整书命中；《时光秘境》逐章 legacy 1 + sourced 4+5 = 10 放行，旧整书 16 会误拦）；仅 **legacy**（`sourced !== true`）命中 ≥3 阻断 → `409 EXPORT_REDLINE_BLOCKED`（detail：`total / legacy_total / sourced_total / threshold / hits / hits_total / hits_truncated`，`sourced_notice` 仅 sourced>0 时），**sourced 红线仅提示不阻断**；外部 deps 只回 `total` 不回 `hits` 时按 legacy 计（fail-closed）；
  5. 连续性硬冲突（`critical` → `409 EXPORT_CONTINUITY_BLOCKED`）；
  6. **整书审读门禁**（在既有检查之后、开始导出前）：
     - 审读完成但当前 `content_hash` 与审读时不一致（`status='stale'`）→ `409 EXPORT_BOOK_AUDIT_STALE`（detail：`status / audit_hash / content_hash / counts`）。
       **优先级说明**：本门禁排在逐章 hash 检查之后——作者改正文会先被第 2 步以 `EXPORT_HASH_MISMATCH` 拒绝；`EXPORT_BOOK_AUDIT_STALE` 实际可达的典型条件是**已提交章节集合变化**（如删章）等使当前 `content_hash ≠ 审读时 content_hash` 而剩余章 hash 仍匹配。两者都是 409 阻断，无绕过。
     - 审读完成（`done`）且仍有未处理的阻断项（`blocking && !(acknowledged || decision ∈ {keep, fix, author_decision})`；`defer` 不解除阻断）→ `409 EXPORT_AUTHOR_DECISION_REQUIRED`，detail 只含 `counts` 与未处理阻断项的 `{ id, severity, summary, why, evidence }`（白名单，`evidence` 带 `chapter_id / chapter_index / chapter_title / quote`；不含整章正文或密钥）。
     - `failed` / `skipped` / `not_requested` 不阻断导出，但**如实透传**到 `gates.book_audit`；`reaudit_in_progress` 已在第 0 步直接拒绝，不会生成导出清单。
  7. 格式结构校验（DOCX/EPUB 的 zip 魔数、PDF 的 `%PDF`、非空文件）。
- **导出门禁留痕（2026-12-22）**：`exportRun` 的所有 409 门禁拒绝（以及 400 `EXPORT_OVERRIDE_INVALID`）经统一 `rejectExport` 写 `ocb_events`（`type:'export_blocked'`，payload 含 `code/blocking_reason` 与安全计数摘要）与 `ocb_decisions`（`decision=<错误码>`，`automation_scope:'export_gate'`，`evidence_refs` 为标量摘要）；**不含密钥、正文、命中样本或引文**。`400 EXPORT_CONFIRM_REQUIRED` / `400 UNSUPPORTED_FORMAT` 属请求形状错误，不留痕。留痕写失败只记 logger 警告，不掩盖原拒绝响应。
- **红线显式可审计 override（C1，不默认）**：仅当 legacy≥3 本会阻断时，请求体可带 `redline_override: { confirmed: true, reason: "2–500 字" }`（理由 trim 后按 Unicode 码点计）——放行红线门禁并继续走其余全部门禁（**绝不跳过 hash/密钥/连续性/审读门禁**）；形状/理由不合法 → `400 EXPORT_OVERRIDE_INVALID`（`detail.reason_code ∈ OVERRIDE_INVALID | OVERRIDE_CONFIRM_REQUIRED | OVERRIDE_REASON_REQUIRED | OVERRIDE_REASON_TOO_SHORT | OVERRIDE_REASON_TOO_LONG`，不写覆盖决策、写 `export_blocked` 事件/决策留痕）；红线门禁未阻断时携带合法 `redline_override` 被忽略（不写覆盖决策与 manifest override）。**未授权顶层字段 `force` / `override` / `skip_redline` / `bypass` 一律不读取**，带了仍是 `409 EXPORT_REDLINE_BLOCKED`。覆盖生效时：`ocb_decisions` 写 `EXPORT_REDLINE_OVERRIDDEN`（`reason`=作者理由，`evidence_refs` 含 `run:/legacy_total:/sourced_total:/redline_total:/override_confirmed:true`，`automation_scope:'author_explicit_override'`）；`manifest.gates.redline_override = { confirmed, reason, at, total, legacy_total, sourced_total, threshold, hits, hits_total, hits_truncated }`；`export_started` 事件 payload 带 `redline_override:{reason,legacy_total,sourced_total,redline_total}`；200 响应附加 `redline_override`（同 manifest 对象）。前端只在导出 409 `EXPORT_REDLINE_BLOCKED` 后提供显式入口（二次确认 + 2–500 字理由 + 只发 `redline_override` 字段）。
- 产物写入 `book-project/ai-runs/<run_id>/export/`，每个格式记录
  `format/path/sha256/producer/tool_version/bytes`；`manifest/export-manifest.json` 记录
  `candidate_sha256 / deliverable_hash / unsupported` 与 `gates`：
  - 红线留痕：`legacy_total / sourced_total / redline_total / redline_hits`（限量 10 条，字段白名单 `pattern/kind/count/sourced`）/ `redline_hits_total / redline_hits_truncated / redline_scan_mode:'per_chapter' / redline_chapters_scanned`（`redline_total = legacy_total + sourced_total`）；override 生效时 `redline_override{…}`；
  - `book_audit = { status, audit_hash, content_hash, counts, acknowledged: [{ finding_id, note }] }`（未启用/旧 run 也写 `not_requested`；不写整章正文或密钥；P1-2 后追加 `decisions` / `issue_without_findings` 等，见该小节）。
- **不支持/失败就如实说（不拖垮其它格式）**：PDF 依赖本机 Edge 无头打印；缺失或被 `NOVELSTUDIO_DISABLE_PDF=1` 关闭（`UNSUPPORTED_EXPORT`）、启动失败（`PDF_RENDER_FAILED`）、打印超时（`PDF_RENDER_TIMEOUT`）、输出非法（`PDF_INVALID`）时，
  导出入口（`exportAllFormats` 与 `server.js ocbAutopilotExportBook`）都把 PDF 记进 `unsupported` 并写明原因码/说明（`reason` + `detail`，或 `missing` + `why`），**不生成空文件**、不把导出说成全部成功，也不让 md/txt/docx/epub 一起失败；超时后会尝试 `taskkill /PID /T /F` 清理 Edge 进程树。真实 Edge 成功渲染路径仍需在可打印的环境单独验证。
- 不自动上传 GitHub、不自动发布远端。

### 完成页的整书一致性审读区与实时完成刷新（2026-12-21）

- 完成页新增「整书一致性审读」卡片（`#ocbv-book-audit`，状态徽标 `#ocbv-book-audit-status`），状态如实显示：**未启用 / 完成 / 失败 / 跳过 / 过期 / 重新审读中**；`failed` / `skipped` / `not_requested` / `stale` 绝不显示为「通过」，`done` 且 0 条阻断也只说「审读完成：未发现需阻断的跨章冲突」并注明「审读是模型辅助发现，不保证召回全部问题，不能当作对全文的全面检查」。`reaudit_in_progress` 显示「重新审读中」并说明导出暂时被拒。
- `done`：显示审读摘要、计数（共 N 条；blocker/major/minor；阻断/已确认/未确认）、`dropped_count`（文案「已剔除 N 条不合格候选发现（证据不足、引文未逐字命中或跨范围章节），未计入上述发现。」）与 `truncated`（「发现超上限被截断：只列出前 N 条，其余未列出。」）。
  - **阻断项**（`blocking === true || (confirmed && blocker|major)`）逐条显示两侧章节引文（`第 N 章 · 题名` + 章节 `#id` + 逐字引文；动态值全部经 `esc()` 转义）、`why`、理由输入框（`data-audit-note`，去首尾空白 2–500 字；前端先校验，不满足不发请求）与「作者已知并保留」按钮（`data-ocbv="ack-finding"` / `data-finding-id`）。理由草稿按 `runId:findingId` 保存在视图状态，失败/重渲染不丢；提交 POST ack 成功后用响应的 `book_audit` 刷新并重渲染；已确认项显示已确认理由/时间并禁用重复提交（`ackBookAuditFinding` 还会拦截非阻断项、已确认、非 `done`、非 `EXPORT_READY|COMPLETED`）。
  - **提示级发现**（`confirmed+minor` 或 `hypothesis`）集中在折叠区（`<details id="ocbv-audit-advisory">`）显示，不挡导出、无需确认、不给确认入口。
  - `stale`：旧发现折叠展示并标「已失效」、不可确认；提示正文被改动先触发 `EXPORT_HASH_MISMATCH`、已提交章节集合变化触发 `EXPORT_BOOK_AUDIT_STALE`。
- **实时完成刷新（统一入口 `enterCompletePage()`）**：SSE 收到状态 `EXPORT_READY`/`COMPLETED`（如 `export_ready` 帧）、轮询看到完成、点击「进入完成页」（`to-complete`）三条路径都先 `GET /runs/:id` 刷新 `S.run`/`S.detail`（含 `book_audit`）再拉 `/preview`，最后切完成页并渲染；详情刷新失败时保留旧详情继续进入完成页。`refresh-preview` 也先刷新运行详情再拉 preview。这样运行自然完成时首屏就显示最新审读状态与阻断项确认控件，而不是停在旧 `skipped`/`failed`。
- 导出区说明更新为「导出前会检查：只含已提交章节、逐章 hash、密钥扫描、连续性硬冲突、整书审读阻断项是否已由作者逐条确认（作者已知并保留）。整书审读失败 / 跳过 / 未启用不阻断导出，但会如实记录在导出清单里。不自动上传远端。」存在未确认阻断项或 `stale` 时在导出区显示提示（`#ocbv-export-audit-hint`），但**不禁用导出按钮**（门禁以服务端为准）。
- 导出 409 `EXPORT_AUTHOR_DECISION_REQUIRED` / `EXPORT_BOOK_AUDIT_STALE` 经 `exportAuditBlockedOf` 转为可读提示（含待确认条数、前 5 条 `id（severity）：summary`、服务端说明与「查看整书一致性审读区」按钮 `goto-audit`），并保留结构化 `S.error`、刷新详情；不吞成通用错误。
- 向导「自动托管策略」：新增复选框「整书一致性审读（完成后多一次调用，只报告不自动改文）」（`#ocbv-auto-book-audit`，默认关闭）；`collectCurrentStep` 始终显式提交布尔 `book_audit_enabled`（勾选 true / 取消 false，用于清掉旧 true）；确认页在开启时提示「已开启整书一致性审读：本次估算已含完成后额外 1 次调用（只报告不自动改文，不替作者选正典）；审读阻断项须由作者逐条确认（作者已知并保留）后才能导出」。
- `GET /runs/:id` 的 `book_audit` 视图字段/状态/ack/错误码见 §九；`ack` 成功只写决策账本，不改正文/正典。
- **2026-12-22 完成页补充（P1-2）**：
  - 阻断项的操作从仅「作者已知并保留」扩展为：保留（`keep`）/ 选方案（`opt-N`，`author_decision`）/ 局部修订三步（选目标引文 → 填替换或勾删除 → 预览修订（`plan:true`）→ 确认应用（先 POST decision `fix` 再 POST repair `plan:false` 带预览 payload）/ 取消预览）；预览展示原句→新句、复核摘要、「尚未写库」；CAS/STALE 错误清预览并刷新；`defer` 不解除阻断。
  - `stale` / `failed` 审读显示「重新审读」按钮（二次确认 + 费用提示：额外 1 次模型调用、计入预算/次数、不静默计费；成功后轮询刷新）。
  - 导出 409 `EXPORT_REDLINE_BLOCKED` 后显示显式 override 入口（分项计数/hits 摘要 + 二次确认 + 理由 2–500 字预校验；只发 `redline_override:{confirmed:true,reason}`；400 `EXPORT_OVERRIDE_INVALID` 显示 `reason_code`；其它门禁 409 不跳过并收起入口）。
  - 运行页/完成页展示 `story_state_summary`（`empty|pending|failed` 不阻断、不替作者确认绑定）与 `fact_ledger_summary`（`pending_author` 计数、不自动确认）；旧运行无字段不渲染。**2026-12-23 N-04**：运行页对 pending 明细只展示，确认/拒绝按钮禁用并提示结束运行后再处理（前端守卫也拦截强点）；服务端仅 `EXPORT_READY|COMPLETED` 接受 decide，避免章节提交旧快照覆盖作者决定。
  - 向导「每章 AI 审稿」文案改为「每章 AI 审稿（提交前语义复核；major 硬伤会阻断修复）」。

---

## 十一、验证（零计费）

```bash
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai.mjs       # 单元 + 引擎（170 条）
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai-http.mjs  # 隔离实例 E2E（57 条）
node scripts/test-one-click-book-runtime-fix.mjs                                # 运行时 DSH 修复纯函数 + harness 隔离选项（27 条）
node scripts/test-one-click-book.mjs                                            # 旧离线流水线（34 条；受限 shell 无 Edge 时每次 PDF 等 45s 超时后降级，可用 NOVELSTUDIO_DISABLE_PDF=1 加速）
node scripts/test-one-click-book-export-headings.mjs                            # 章题完整性纯函数 + 五格式 + 导出门禁（35 条）
node scripts/test-one-click-book-book-audit.mjs                                 # 整书审读纯模块 v2（29 条 / 610 断言）
node scripts/test-one-click-book-fact-ledger.mjs                                # 事实账本纯函数 + store（16 条 / 341 断言；2026-12-23）
node scripts/test-one-click-book-wiring.mjs                                     # 上下文/canon/状态 + 账本事务接线（54 条；2026-12-23）
node scripts/test-one-click-book-book-audit-repair.mjs                          # 审读局部修订闭环（15 条 / 260 断言；2026-12-23）
node .p1-baseline/test-host-contract.mjs                                        # 宿主契约 1.25.0（32 条）
node .p1-baseline/test-migration-idempotent.mjs                                 # 迁移幂等（25 条）
```

- **2026-12-22《时光秘境》一键成书优化新增断言与实跑结果**（零计费、临时目录/模型桩，只信退出码）：
  - `test-one-click-book-ai.mjs` **170/170**：B11 新契约（AI_REVIEW 前移到 COMMIT 前）+ B11b–e + M1–M7（prose/blueprint 新条款、蓝图回看 `REPLAYS_PREV_ACTION`/`BLUEPRINT_CONTRADICTION`、`META_NARRATION`/`SELF_CONTRADICTION` 命中与对白负例、`SEMANTIC_REVIEW_MAJOR` 阻断修复与复检、`contextText`、book-audit v2 告警透传）+ N1–N6（事实账本注入/`FACT_LEDGER_CONFLICT` 修复与仍失败 BLOCKED/`fact_ledger` commit 字段/pending_author）+ O1–O3（统一复核清单/能力码表/未登记 minor 码 fail-closed）+ R1–R6（`engine.reaudit` 授权/归档/消费/预算/并发 + 取消中止生命周期）；F1 冻结指纹有意更新（理由见 §五）；F2/F3/H5 显式契约更新（未弱化）。
  - `test-one-click-book-ai-http.mjs` **57/57**：E7（五格式题名/manifest gates）、E21（真实 HTTP 导出门禁/409 留痕/override/未授权字段无效/不跳其它门禁）、T3-8（decision 端点 405/403/400/404/409、defer 不解除、author_decision+keep、manifest decisions/告警字段）、T3-9（局部修订预览→fix 决定→应用→stale→reaudit（confirm/预算/次数 409 + 成功 +1 调用/usage + 归档旧步骤 + 新 content_hash）→导出 hash 链→manifest gates 含 story_state/fact_ledger 且不含正文/密钥→COMPLETED/未开启 reaudit 409）、T3-10（事实账本待确认出口 + N-04 运行中 409 + N-05 确认/拒绝后摘要与导出清单实时更新）、T3-11（N-02/N-03 重审在途导出 409/视图 `reaudit_in_progress` + 取消中止请求与授权 FAILED/CANCELLED）、T3-12（N-06 删章后重审成功）。
  - `test-one-click-book-export-headings.mjs` **35/0**：G1–G11（仅 legacy≥3 阻断、sourced 15 不拦、逐章 4+5 vs 整书 16 的 em-dash 复现、未授权 `force/override/skip_redline` 无效、409 留痕、override 合法/非法/不跳其它门禁）+ TXT 空行。
  - `test-one-click-book-book-audit.mjs` **29/0（610 断言）**：BA-25..28（多处出现 weak、engine/wizard 常量联动、60k 长书预估提示、缺 goal 告警 + 旧 plan 逐字节不变）+ v2 契约更新（intra confirmed、>6 取前 6、先校验后截断、新字段白名单、issue_without_findings、blocking 公式）。
  - `test-one-click-book-fact-ledger.mjs` **16/16（341 断言）**：F001/F003/F004/F006/F008 夹具冲突、负例不误报、证据唯一性、`pending_author` 不静默覆盖、同物/别名合并、数量对比、事实块预算、`compareNumbers` 复核、临时 SQLite store 读写/事务/回滚/隔离/幂等。
  - `test-one-click-book-wiring.mjs` **54/0**：canon keywords/置顶回退、corpus 补 blueprint/goal、事件/伏笔窗口、角色去重/状态保留/归档过滤、CONTEXT 审计字段非空、无 goal 收窄、story_state 告警、`created_at` ISO、OCB 全链路（无 goal 4 章 EXPORT_READY）、账本同事务落库/读回/回滚/幂等/隔离。
  - `test-one-click-book-book-audit-repair.mjs` **15/0（260 断言）**：snapshot/base_hash 不符、重复/歧义/整章/>5000/must_keep 重叠 target 拒绝、original 不逐字匹配/未授权 span/issue 越界拒绝、数字对比拦截、do_not_add 禁增、注入红线/连续性(unknown)/质量门禁失败、CAS 并发不改库、ok 才写一次、plan 失败/缺 IO/写失败不写库、不回退整章重写、跨标签失衡 fail-closed/安全折叠。
  - `frontend-test.mjs` **897 PASS / 0 FAIL（ALL PASS）**（+T4-UI-33..71：未启用 ≠ 已检查、author_decide 决策字段/选项/转义、weak/intra 标签、issue_without_findings 告警、60k 提示、keep/选方案/局部修订预览与确认、CAS/STALE 刷新、reaudit 费用提示与轮询、红线 override 409 入口、运行/完成页 story_state/fact_ledger 展示、运行中事实账本按钮禁用与前端守卫、AI 审稿文案）。
  - `test-canon-core.mjs` **193/0**（+P1-1a..e）、`tests/temporal/01-pure.test.mjs` **9/0**、`test-host-contract.mjs` **32/0（1.25.0）**、`test-migration-idempotent.mjs` **25/0**、`test-editing-rules.mjs` **79/79**、`test-ai-flavor.mjs` **38/38**、`test-ai-flavor-redlines.mjs` **40/40**、`check-utf8` exit 0（2054 文本文件 / 0 非法）、`verify-phase-map` 通过。
  - 全量 `ci-offline-checks.mjs` **94/94 exit 0**（约 294s；真实库三件套哨兵“未被触碰”）；默认环境 `test-one-click-book.mjs`（单独运行）**34/0 exit 0**（约 505s）；`test-narrative-repair.mjs` **20/20**（E02-b 版本断言显式更新 1.5.0→1.5.1）；独立验收（M6）与 Lead 补记见 `.dsh/tmp/ocb-opt-plan/verify-final.md`、`verify-final-addendum.md`。
- **2026-12-23 第二轮代码审查整改（N-01～N-07，零计费）**：N-01 局部修订跨标签写前做 HTML 标签配对/嵌套平衡校验，失衡 fail-closed（`tag_imbalance`）、安全折叠保留；N-02 重审在途新增视图状态 `reaudit_in_progress` 与导出 409 `EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS`；N-03 engine 重审独立登记 `reauditTasks/reauditControllers`，`stop()` 中止在途调用，取消后步骤 `FAILED(ABORTED)`、授权 `FAILED/CANCELLED`、不写 DONE；N-04 事实账本 decide 仅允许 `EXPORT_READY|COMPLETED`（否则 409 `FACT_LEDGER_RUN_NOT_READY`），运行页只读禁用按钮；N-05 实时账本覆盖 `fact_ledger_summary`/导出清单计数（含 unresolved conflicts）；N-06 已删已提交章节在 engine 收集时与服务层同口径跳过；N-07 同步文档与 CHANGELOG。回归：`test-one-click-book-book-audit-repair` 15/15（260 断言）、`test-one-click-book-ai` 170/170、`test-one-click-book-ai-http` 57/57、`frontend-test` 897 PASS/0 FAIL（含 T4-UI-71 重新审读中状态）。
- **2026-12-21 F016 章题完整性与整书一致性审读新增断言与实跑结果**（零计费、临时目录/模型桩，只信退出码）：
  - `test-one-click-book-export-headings.mjs` **23/0**：`chapterDisplayTitle`（普通题名/空题名/已有章回标记原样不重编号/`第一次交表`·`第三人称` 不被误判/`第三节课`·`第一回合`·`第一幕落下` 不被误判为章回标记/`第1回大战` 等真实回目仍原样）；`prepareChapter`（去掉开头同题行、允许 BOM/空白/`#`/`##`/`###`/无标记/闭合 `#`、重复两行只去一行、保留开头无关标题与正文中间题名、`title`/`heading` 任一相等去重、自带「第一章」不重编号、空正文/空题名、末尾空白与换行逐字保留）；F016 同形 10 章样本（题名 `第 1 章`…`第 10 章`、正文以同题 `#`/`##` 交替的章题开头）在 MD/TXT/DOCX/EPUB/PDF(HTML) 各恰好一处章题且不出现 `第 N 章 第 N 章`、目录同题、正文逐字保留、无残留 `#`/`##` 章题文本；混合题名（普通题名/自带「第一章」/空题名）五格式同题；正文本来无章题行时 MD 仍补 `## 章题`、TXT 不叠加；`export/index.mjs` 重导出同一套规则；`exportAllFormats` 与 `core.buildMarkdown` 同路径（PDF 用 `buildPrintHtml`/`NOVELSTUDIO_DISABLE_PDF=1`，不依赖 Edge）。
  - `test-one-click-book-book-audit.mjs` **25/0（assertions=428）**：60000/60001 边界返回 `TOO_LARGE` 不抛错/不截断/不生成提示词、空章 `NO_CHAPTERS`；提示词含全部章节原文/题名/`chapter_id`；逐字证据通过，伪造引文/跨范围 `chapter_id`/单章 confirmed/证据数不足或超 6 的剔除并计数；`quote` 长度上限 1000 字符（恰好 1000 通过、1001 剔除并计数、不截断）；阻断真值表全组合；`>12` 条截断标 `truncated`；`content_hash`/`audit_hash` 稳定性与改章失效；非法 JSON/空输出/多余字段稳健处理、不输出补丁、冻结入参不变。
  - `test-one-click-book-ai.mjs` **144/0**（新增 L1–L13、L2b、E2b）：向导/consent/估算、开启后恰一次额外调用并落 `BOOK_AUDIT` 步骤、不重试、解析失败/超限/空章/预算不足/调用次数上限不破坏已提交章节且运行仍 `EXPORT_READY`、恢复/暂停/取消/中断不重复计费、已有步骤不再调用、`RUNNING`/`INTERRUPTED` 处理、服务层视图/ack/五态/stale/删章 409、`beginStep` 落库失败不调用模型（L2b）、`book_audit` 视图无步骤时不重算哈希（L13(d)）、PDF 四类不可用错误降级为 `unsupported` 不拖垮 docx/epub（E2b）。
  - `test-one-click-book-ai-http.mjs` **51/0**（新增 T3-1…T3-7）：隔离实例 + 伪 provider 验证向导开关（不传键/显式 true/显式 false 清旧 true 与估算 +1）、HTTP 形状与估算、阻断运行恰 1 次额外调用、导出 409 白名单 → 空/短/超长理由与假 finding 拒绝 → 逐条 ack → 导出成功且 `manifest.gates.book_audit` 留痕、改正文 stale + ack 409 + 导出先命中 `EXPORT_HASH_MISMATCH`、失败不重试、超 60000 字符 `SKIPPED(TOO_LARGE)`、未开启旧行为不变。
  - `frontend-test.mjs` **857 PASS / 0 FAIL**（新增 T4-UI-01…32）：五态不出现「通过」误导、阻断项两侧引文/原因/理由输入/转义、提示级集中显示不挡导出、剔除/截断提示、空理由不发请求、ack 刷新与已确认禁用重复提交、`BOOK_AUDIT_NOTE_INVALID`/`BOOK_AUDIT_STALE` 可读展示与刷新、导出 409 两种 code 与「查看整书一致性审读区」、导出说明更新、向导开关默认关/回显/显式 false/勾选 true、确认页开启提示、SSE 实时完成先刷新详情再进入完成页（`book_audit` 缺失场景、`to-complete`、详情刷新失败兜底）。
  - `node scripts/test-one-click-book.mjs` **34/0 exit 0**（无环境变量；受限 shell 里每次 PDF 尝试等 45s 超时后按 `PDF_RENDER_TIMEOUT` 记 `unsupported` 降级，整轮约 506s；`NOVELSTUDIO_DISABLE_PDF=1` 时 **34/0** 且数秒完成）。此前无环境变量为 23/11 是同一超时未被降级所致，源码侧已修（见 §十「不支持/失败就如实说（不拖垮其它格式）」与 §十二「PDF 不可用降级」）。
  - `node scripts/ci-offline-checks.mjs` **91/91 exit 0**（基线 89 + 本轮登记两条：`test-one-click-book-export-headings.mjs`、`test-one-click-book-book-audit.mjs`；真实库三件套哨兵未触碰）；`node .p1-baseline/check-utf8.mjs` exit 0（扫描 2020 个文本文件、非法 UTF-8 0 个）。
- 2026-12-17 本轮在离线套件里新增的断言：`test-one-click-book-ai.mjs` G1–G15（状态提案额度、事故章回归、
  一轮纠正 / covers 不重不漏 / 仍超限不裁剪、DSH 优先与回退、auto_repair=false、预算闸门、每章一次）与
  H1–H14（门禁三分、阻断/建议修复、DSH 成功/失败/取消/指纹幂等、变差回滚、风格例外与残留、连续性告警、
  不可改写阻断）；`test-one-click-book-ai-http.mjs` T5-E1/P1–P6/A1/C1/L1（估算 max +1、10 条提案不截断、
  summary/note/事件超限纠正、仍超限不裁剪、重试重置、auto_repair=false、旧运行兼容、`auto_fix_log`）；
  `test-one-click-book-runtime-fix.mjs` 23 条（runtime-fix 全部导出与 harness 纯函数 / 隔离配置，零计费）；
  `frontend-test.mjs` T6-UI-01…18（质量门禁四态与阻塞、状态提案行、失败提示、自动修复记录、完成页、旧运行兼容）
  与 T6-UI-19a/b/c（自动修复记录默认收起、展开/收起按钮与重渲染保持）、T6-UI-20a/b（0 已提交章节的完成页
  提示与「取消该运行并返回入口」）。
  本轮实跑结果：`test-one-click-book-ai.mjs` 96/96、`test-one-click-book-ai-http.mjs` 41/41、
  `test-one-click-book-runtime-fix.mjs` 23/23；`frontend-test.mjs` 通过 740 条、失败 1 条——既有
  `QC-36 版本声明是 1.3.1` 与 `package.json=1.3.2` 不一致（与本轮无关，未改测试，如实记录）。
  2026-12-18 补充 G16 与 T5-P7（顶层多余元数据字段剥离并留痕）、T6-UI-19a/b/c（自动修复记录收起）、
  T6-UI-20a/b（EXPORT_READY 可取消 / 0 已提交完成页逃生口），
  三套现为 `test-one-click-book-ai.mjs` 97/97、`test-one-click-book-ai-http.mjs` 42/42、
  `frontend-test.mjs` 通过 750 条 / 失败 1 条（仍仅既有 QC-36；另含写作台 P-MODAL-3b / P-MODAL-7 与 AI-DETAIL-1/2/3）。
  另：`.p1-baseline/test-task-settings.mjs` 与 `.p1-baseline/test-model-switch-gate.mjs` 的静态接线断言已与
  `harness.js` 新形状对齐——本轮加入 `options.taskPatch` 后，模型覆盖是否由 `--patch` 承担改由
  `modelOverrideByPatch`（`taskSettings.modelOverride`）显式表达，两套断言从 `!taskSettings` 同步改为
  `!modelOverrideByPatch` 并加上 `profile: targetProfile, taskPatch` 参数形状（行为语义等价：只有模型覆盖未建起时才回退全局改写互斥），
  实跑通过 50/50 与 36/36。`ci-offline-checks` 全量实跑 83/84 通过，唯一失败为既有 `QC-36`。
- HTTP E2E 会真启动一个隔离工坊实例（独立 `NOVELSTUDIO_DATA_DIR` / 端口 / OCB 根），模型端点指向
  本机 fake OpenAI 兼容 provider（固定 usage），并设置 `NOVELSTUDIO_OCB_DSH_REPAIR=0` 关闭真实 DSH spawn，
  因此覆盖真实 `callAIStream` + `buildNovelContext` + 章节落库 + SSE + 导出链路，但**零计费**。
- **真实 DSH 运行时修复未在离线 CI 中联调**：离线套件只证明纯函数（提示词/严格解析/covers 校验/指纹）、
  `harness.js` 的 profile/cwd/隔离补丁合并与 fake 流程；真实 dsh 子进程加载隔离补丁、persona 覆盖是否生效
  以及模型对合并/修复提示的服从率，需要显式授权下做零计费隔离探针或真实联调确认（见 §十二）。
- **真实 Harness 联调（2026-11-15，作者授权 ≤2 元）**：隔离实例 + `channel=harness` + 单章 350 字，
  通过 `runHarnessTaskWithProgress` 真实 spawn dsh（profile `novel`，预构建产物启动），
  2 次 Harness 调用（蓝图 + 正文）后 `EXPORT_READY`，1 章提交 531 字；`ocb_usage` 两行
  `channel=harness / provider=dsh (novel-writing) / usage_available=0`，实际费用按设计显示**未知**
  （dsh headless 不回传 usage），按字符量估算 ≤ ¥0.05，远低于 2 元授权；事件中无 API Key /
  `reasoning_content` / 完整 prompt。证据：`.dsh/evidence/harness-live-report.json`、
  `.dsh/evidence/harness-live-cost-note.json`。
- **离线 finalize**：`book-project` 已用 `fixtures/ocb/brief.json` 重新跑到 `COMPLETED` 并执行
  `scripts/one-click-book-finalize.mjs`：`gates=true, ledger=true, formats=true, recovery=true,
  contracts=0, tests_exit=0, mutation_score=1, acceptance=24`（EXIT 0）。原 `WAITING_CONFIRMATION`
  现场已备份到 `data/backup-ocb-book-project-20261115-154542`。
- 未覆盖的真实环境项（如实记录，不写成通过）：
  - **真实 DeepSeek 直连计费**：本套件不发起真实计费调用（Harness 联调那 2 次除外，已单独记账为未知）；
  - **PDF 真实渲染**：本机受限 shell 里 Edge 无头打印会起不来（挂到 45s 超时）；测试覆盖 `NOVELSTUDIO_DISABLE_PDF=1` 关闭分支、假 Edge 启动失败/超时/非法输出分支与导出降级（docx/epub 照出、pdf 如实进 `unsupported`）；能渲染的环境需要单独 opt-in 验证真实 PDF 字节。
    打印等待上限默认 45 秒（`NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS`，钳制 5 秒–5 分钟）：超时与"进程提前退出"都快速返回真实错误，超时后尝试 `taskkill /PID /T /F` 清理 Edge 进程树。
- **Harness 运行环境的一个硬前提（本轮实测）**：dsh 每次启动都会重写
  `$DSH_HOME/profiles/<profile>/cordis.yml`。在受限会话里默认专用 home
  `~/.dsh-novel` 可能是只读的（EPERM），此时需设置 `NOVELSTUDIO_DSH_HOME` 指向一个**可写**
  且已含 `profiles/` 的 home；否则 Harness 调用会在 dsh 启动阶段失败（错误码 `HARNESS_EXIT`）。

---

## 十二、已知限制

- 蓝图/正文/提案都由**同一个模型调用客户端**完成，但 Harness 通道的 token usage 依赖 dsh 是否回传；
  当前实现按"未知"处理，不做假账（真实 Harness 联调已确认 dsh 不回传 usage）。
- `auto_commit_events/memory` 打开时，自动提交仍走既有 `settleProposals` 的护栏与快照；
  被护栏拒绝会 `BLOCKED`（`PROPOSAL_GUARD_FAILED` / `PROPOSAL_COMMIT_FAILED`），不会跳过。
- 质量门禁的"叙事质量"部分仍是确定性的（篇幅/段落/红线/连续性/蓝图误写），
  **模型审稿**在 `review_enabled=true` 时才发生；默认关闭以控制成本。
- 章节范围授权按**章序（1-based）**解释；作者移动章节后，范围语义以当时快照为准。
- 旧离线模式与 AI 模式**不共享** job 状态；同一时间它们各自维护自己的账本。
- Harness 通道在受限会话里需要可写的 `NOVELSTUDIO_DSH_HOME`（见 §十一）；这是 dsh 的运行前提，
  不是本插件能绕过的。
- **DSH 运行时修复的隔离已做组合树/出站请求验证，但真实模型服从率仍未验证**：
  2026-12-20 第五轮在临时 DSH_HOME（克隆 `dual` profile 包，避免写真实 `~/.dsh-novel`）验证：
  `--dump-config` 对比确认 `tool-fs` / `tool-fs-search` / `tool-bash` / `openviking-memory-runtime` /
  `novel-quality-auditor` / `novel-tools` 全部 `disabled: true`，`system-prompt` 被只读修复角色覆盖且创作
  人设不再出现；用黑洞 LLM 端点真实 spawn 一次后捕获的 `POST /v1/messages` 请求体无 `"tools"` 键、
  无工具 JSON Schema、无任何 `novel_*` 工具名，只读修复人设存在且创作人设不在（使用哨兵 API Key +
  黑洞端点，未产生计费）。仍未验证：真实模型是否遵守「只输出 JSON」以及 `covers` 合并 / 定向修复提示的
  服从率（需在显式付费授权下单次联调）；离线 CI 不 spawn 真实 dsh（HTTP 测试固定
  `NOVELSTUDIO_OCB_DSH_REPAIR=0`）。
- **maxTokens 不转发给 DSH**：dsh headless CLI 没有 maxTokens 参数，`runHarnessTaskWithProgress` 不接受该
  选项；`reasoningEffort` 已透传（提案纠正的 `off` 优先于 run 级默认值），预算预占仍按引擎传入值估算。
  这是 CR-17 自第二轮起的已知部分修复项，不影响正确性但 DSH 输出长度不由引擎控制。
- **memory 超限纠正无法机械证明事实不丢**：事件合并有 `covers` 覆盖证明，memory 只有「≤4000 字 + 提示词
  约束 + 合并前后字数记录」；summary/note 同样只按长度校验。合并后事实是否完整保留需要人工/模型复核。
- **DSH 费用未知但按基准模型保守估算**：`usage_available=0`、`actual_cost_micros=null`，预算占用按
  `run.model || 'deepseek-flash'` 的估算值计；实际账单可能高于或低于估算，界面显示「实际费用未知」。
- **max 调用数是「修复轮数」口径**：`estimateRun` 的 max 调用数每章 = 正文 1 + 提案 1（propose）+ 提案纠正 1
  （propose）+ 修复上限 + 审稿（开启时）；单个修复轮次若 DSH 失败后同轮回退模型，会产生 2 次实际调用但只占
  1 次 `repairs_used`，因此极端情况下实际调用数可能高于估算 max。整书审读开启时另有固定 +1 次独立调用（不随章节数变化、不自动重试，已计入 `calls`）。`api_call_limit` 与预算闸门始终硬生效。
- **整书审读是模型辅助发现，不保证召回**：只按提示词报告跨章、可举证的冲突（物件数量/归属/状态、空间位置/移动、名称/字数、规则/因果、重复场景/旧稿叠压），不保证发现全部跨章冲突；`done` 且 0 条阻断只表示「未发现需阻断的跨章冲突」，不是全文无问题。真实模型的审读召回率未验证（离线只验证提示词/逐字证据核验/分级/门禁/界面）。
- **整书审读单次 60000 字符上限**：`chars` 为各章 `text.length` 之和；超过即 `TOO_LARGE`，**不截断、不调用模型**，步骤记 `SKIPPED`；没有已提交章节时 `NO_CHAPTERS` 同样不调用。空章/超限/失败都不产生审读结论。
- **审读失败/跳过/未启用不阻断但显式标记**：五态视图、步骤 `detail`、决策账本、`manifest.gates.book_audit` 都如实留痕，绝不把失败/跳过/未启用显示为通过；视图把 `RUNNING`/`INTERRUPTED` 步骤保守映射为 `failed`（冻结视图只有 `not_requested|done|failed|skipped|stale` 五态，无 running/pending）。
- **不替作者选正典、不改正文**：审读只报告；阻断项须作者逐条填理由确认（`BOOK_AUDIT_ACKNOWLEDGED` 只写决策账本，不改正文/正典/作品/运行终态）；`EXPORT_AUTHOR_DECISION_REQUIRED` 的 detail 只含 `counts` 与未确认阻断项的 `{id, severity, summary, why, evidence}`，不含整章正文/密钥。
- **`EXPORT_BOOK_AUDIT_STALE` 的可达条件**：审读门禁排在既有逐章 hash 检查之后；作者改正文导出会先返回 `EXPORT_HASH_MISMATCH`；已提交章节集合变化（如删章）使当前 `content_hash ≠ 审读时内容哈希`、剩余章 hash 仍匹配时才会命中 `EXPORT_BOOK_AUDIT_STALE`（两者都 409 阻断）。
- **章回标记是带排除表的启发式**：`第 + 数字 + 章` 开头原样保留、不重编号；非「章」量词（回/节/卷/部/篇/集/幕/话）紧跟常见复合词时不算章回标记（如「第三节课」「第一回合」「第一幕落下」会补 `第 N 章 题名`），但它们仍不是词典级判定，未列入排除表的复合词可能被原样保留。`prepareChapter` 对其余正文逐字保留（含末尾空白/换行，不再裁 `body` 末尾空白）；DOCX/EPUB/PDF 仍按既有行为逐行 trim。
- **审读证据 `quote` 长度上限 1000 字符**：`BOOK_AUDIT_MAX_QUOTE_CHARS = 1000`；quote trim 两端空白后须在对应章节原文逐字命中且长度 ≤1000，超长按不合格证据剔除并计入 `dropped_evidence_count`（不截断，避免破坏逐字语义）；不足 2 条有效证据（或 confirmed 不足两章）整条剔除并计入 `dropped_count`。
- **`book_audit` 视图只对 `DONE` 步骤现算**：只有 `BOOK_AUDIT` 步骤为 `DONE` 时才重读当前已提交章节并重算 `content_hash`（判定 `done`/`stale` 与映射证据）；运行中「已开启但尚无步骤」、`SKIPPED`、`FAILED` 都不读全章、不重算（早期版本在这里有每次 GET 的 O(章) 重算开销，已优化）。
- **`beginStep` 写库失败不再调用模型**：审读前 `beginStep` 落库失败时直接按失败收口（记 `BOOK_AUDIT_FAILED`，理由带 `BOOK_AUDIT_STEP_WRITE_FAILED`；不发起模型调用），避免「步骤没落库却已调用」在崩溃恢复时被再调用一次、破坏「每次 run 最多一次」的不重复计费承诺。
- **PDF 不可用降级**：`UNSUPPORTED_EXPORT / PDF_RENDER_TIMEOUT / PDF_RENDER_FAILED / PDF_INVALID` 四类错误在导出入口统一记为 `unsupported`（带原因码与说明），其余格式照常产出；这修掉了受限 shell 里 Edge 超时导致整次离线流水线失败的环境问题（`node scripts/test-one-click-book.mjs` 无环境变量现在也能通过，只是每次 PDF 尝试要等满 45 秒超时；可用 `NOVELSTUDIO_DISABLE_PDF=1` 加速）。真实 Edge 成功渲染路径仍未在本机受限 shell 验证。

### 2026-12-22 一键成书优化（《时光秘境》）已知限制

- **事实账本抽取是确定性窄模式 + 模型语义复核兜底**：`extractLedgerCandidates` 只覆盖数量+量词、位置枚举/转移、名称字数、称法别名、规则触发→效果、笔锋方向；其余语义冲突（如 F012/F013/F014 的物件清点/持有状态/病句）依赖 AI_REVIEW（前移后的语义复核）与整书审读 v2，不保证召回。`rawEntries`（状态提案输出 ledger）暂为 `[]`——proposal 输出 ledger 的 schema 未冻结；确定性 candidates + `check.pending_entries` 已覆盖并账。
- **跨 run 账本默认隔离**：`ocb_fact_ledger` 按 `work_id + run_id` 归属，新 run 不复制上一 run 的账本（如需延续由产品另定）。旧 run 无 `fact_ledger` 的旧回执，升级后同 key 重试带账本会 `IDEMPOTENCY_CONFLICT`（低概率边界）。
- **角色合并只合并可证明同一个的别名**：「铁楔女人」与「娄七娘」无可见别名证据，不自动合并（保留作者裁决）；旧库 `world_entries` 空 keywords 行只在读取时派生（不改库）。
- **AI_REVIEW 前移的成本与边界**：语义 major 触发修复时每章可能多出「与语义修复轮数相同」的复核调用（受 `max_repairs_per_chapter`、预算与 `api_call_limit` 硬闸门约束）；`estimateRun` 的 P50/P90 仍按每章 1 次审稿估算，MAX 自 2026-12-26 起含每章 1 次例外修复预留与 `min(2, totalRepairsMax)` 次复检。引文不逐字命中/过短/调用失败/JSON 不可解析的 findings 不阻断（诚实记录 FAILED/unparsed）。真实模型对新增检查项的服从率与误报/漏报未验证（零计费约束；全部 mock/离线）；约束前置改造的真实模型效果对照（每章修复/AI_REVIEW 调用数、首轮无修复通过率、每本费用、风格例外占比）需显式授权计费后单另执行，离线 mock 不替代。
- **观察级扫描不自动修**：`EDITING_SCAN_ADVISORY` / `NARRATIVE_SCAN_ADVISORY`（含 `detail-recall`）只进 QUALITY_CHECK 明细与提交门禁 issues（minor），不注册 `ADVISORY_FIXABLE_CODES`、不进付费修复/remaining_codes——误报率观察期，后续再决定升级。
- **整书审读 v2 仍是模型辅助发现**：真实召回率未验证；`issue_without_findings` 表示「模型说有但证据不足」，不等于未发现问题；`intra_chapter` confirmed 需同章 2 条不同位置强引文、`weak` 证据不得 confirmed；分窗审读（>60000 字）不在本轮实现自动分窗计费，向导只提示会被 `TOO_LARGE` 跳过。
- **局部修订的边界**：只对 `fix`/`author_decision` 的 finding 生效，不整章重写；`must_keep`/数字对比/注入门禁任一不过不写库；`BOOK_AUDIT_REPAIR` 后 `bookAuditView` 自然 `stale`、旧 ack/decision 失效（按哈希绑定）；`reaudit` 需作者显式确认并计预算/次数（1 次）；修复写正文后的时态/缓存/通知/版本裁剪依赖注入的 `afterChapterContentSave` 钩子（已接入）。
- **真实库未重导**：未对 `data/novel.db` 的《时光秘境》执行导出或修订（零写入真实库）；桌面旧成品 `时光秘境-强制导出-20261221-0052` 保留为历史证据不覆盖；修复后重新导出应走正规 `POST /runs/:id/export`（按新口径该 run 逐章 legacy 1 < 3 可通过）。
- **真实 LLM / DSH 调用**：本轮全部离线 mock / 伪 provider 测试，零真实 LLM 调用；真实模型召回率/服从率/费用需单次授权联调另验。

## 十三、2026-12-24 实测优化落地（影子核对 / 抽取覆盖 / 修复早停 / 归一审计 / 导出与诊断）

- **整书审读影子核对**：`prepareBookAudit({ chapters, clues })` 支持逐章复审遗留线索（逐字核验通过、硬事实语义、引文仍在最终正文），提示词追加 `BOOK_AUDIT_CLUES_VERSION='ocb-book-audit-clues-v1'` 区块（无线索时提示词不变）；`applyBookAuditShadowCheck` 在模型 `pass`/0 findings 但仍有遗留矛盾时，确定性产出 `issues` + major/author_decide 阻断 finding、重算 `audit_hash` 与 `shadow_check`，引擎写决策 `BOOK_AUDIT_SHADOW_CONFLICT`（不再写 `BOOK_AUDIT_RECORDED` 的未发现结论），`bookAuditView` 透传 `review_clues_count`/`shadow_check`/`untrusted_model_pass`。硬事实词表与升级判定共用 `book-audit.mjs` 的 `REVIEW_HARD_FACT_RE`/`REVIEW_STYLE_ONLY_RE`。
- **事实账本抽取覆盖**：`extractLedgerCandidates` 新增 `time_state`（`state:time`，可变换值不误报冲突；只认表/钟/指针/暗号等明确时间载体与「停在/写着/显示」等断言动词）、`noun_quantity`（名词+数量词，如「怀表一只」）、`completeness`（「半枚店号」「只剩一半」「磨掉…的一半」→ 0.5）、`holder`（「X 在 Y 手里/手上/手中」）、`location`（「X 放在/压在…底下/里/上」）。通用物件名词表只收两字及以上通用词。
- **修复循环早停与修复历史**：`repairProblemFingerprint({ issues })` 只看阻断问题的 `code|message`（数字折叠）并排序哈希；引擎记录 `repair_problem_attempts`（fp+修前正文哈希），同一指纹复现且正文确实被改写时不再发起下一轮修复（`REPAIR_REPEAT_FINGERPRINT_STOP`；剩风格类问题走带例外提交）。`PROSE_GENERATION` 明细新增 `repair_history`（每次修复的 scope/executor/修前后字数与哈希/changed/issue_codes/remaining_codes），运行页新增修复历史卡与逐章复审遗留 minor 卡。
- **canon target 别名与形状归一**：`CANON_TARGET_ALIASES` 扩充 world/worlds/worldentry/terms/glossary/knowledge/characterknowledge/plot/plotlines/foreshadows 等；`adaptAiCanonChanges` 记录 `CANON_TARGET_NORMALIZED`（模型原文→归一值）与 `CANON_SHAPE_NORMALIZED`（lookup↔data 缺位补搬：关系 from/to/from_id/to_id、知识 character/fact_key、world_entry/term/plotline 的 title、foreshadow/story_event/story_memory 的 summary）；未知 target 仍拒；`recordOcbCanonRepairs` 追加 `CANON_TARGET_NORMALIZED` 审计决策。
- **DSH 修复前置健康检查**：`probeDshRepairHealth()`（零计费、不启动 dsh）检查开关/harness/profile 目录/`cordis.patch.yml` 可写性/真实写入探测/启动方式；引擎在付费运行开始时调用 `deps.probeDshRepair`，不通过则 `DSH_REPAIR_PRECHECK` 决策 + warning 并整轮禁用 DSH 修复（直接模型回退，不再逐章尝试失败）；探测缺失时保持旧行为。
- **部分重导出 manifest 合并**：`ocbAutopilotExportBook` 在同 `run_id`/同 `candidate_sha256` 时合并旧清单里未请求格式且磁盘文件/哈希仍匹配的记录，目标格式以本次为准；清单新增 `batch_formats`/`merged_previous_formats`/`dropped_previous_formats`，服务端响应含 `produced_formats`；导出记录只追加本次实际产出格式。
- **PDF 渲染锁与陈旧 profile 清理**：同一 workDir 的活跃渲染锁 `.pdf-render.lock` 存在时 PDF 以降级错误跳过（其它格式不受影响）；超过 5 分钟的陈旧锁回收；`finally` 释放锁；`cleanupStaleEdgeProfiles` 清理 >30 分钟遗留的 `ocb-edge-profile-*` 目录。
- **前端状态诊断**：`boot()` 记录最近一次恢复结果，顶栏「复制状态诊断」与可展开诊断块输出 `{screen, wizard_id, run_id, run_status, busy, last_error, last_boot}`（剪贴板失败时提示手动复制），不含正文/prompt/密钥。
