# 一键成书 · AI 模式（autopilot）

> 本文描述 **AI 模式**的实现与边界。旧的**离线确定性成书**（`ai/one-click-book/` + `book-project/`）
> 继续保留、继续可跑，两者的模式、证据链与费用口径**明确区分**。
>
> 关键词：run-scoped 授权、逐章执行、复用唯一上下文装配器、真实 usage、预算/次数上限、断点恢复、
> 只导出已提交章节。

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
  → QUALITY_CHECK（篇幅/段落/红线/连续性硬冲突/蓝图误当正文）
  → DSH_REPAIR / REPAIRING（阻断项有界修复：DSH 运行时修复优先、模型回退共享一轮 repairs_used；修完重跑全部检查）
  → 建议修复（建议项仅一次：DSH 优先/模型回退，变差回滚原稿；不阻断）
  → STATE_PROPOSALS（事件/记忆先落 pending 提案；超限一轮有界纠正，仍超限阻塞不裁剪；自动提交需授权）
  → COMMIT（通过门禁后才写正式正文；历史版本 + 时态修订 + 草稿标记）
```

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
- **不纠正的情形**：`STATE_PROPOSAL_INVALID`（非法 JSON、类型错、条目级非法、缺 events/memory 的未声明输出等
  协议漂移）不自动重试改写，直接 BLOCKED；`auto_repair=false` 不纠正直接阻塞；每章只纠正一次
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
- **阻断修复（有界循环）**：每轮共享一次 `repairs_used`（≤ `max_repairs_per_chapter`，实现钳制在 0–5）：
  先 `deps.callDshRepair`（stage `DSH_REPAIR`，同一指纹本章未试过时），DSH 不可用/调用失败/输出被拒时
  同一轮回退模型修复（stage `REPAIRING`）；`auto_repair=false` 时 `maxRepairs=0`，不发起任何修复/DSH/
  建议修复调用。修复稿保存草稿后**重新跑全部红线/连续性/质量门禁**，绝不复用旧结论。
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
  `style_exception_codes`（数组）与 `auto_fix: { attempts, dsh_attempts, resolved_codes, remaining_codes,
  exception_codes }`。`resolved_codes` = 首次失败门禁（或触发建议修复时）出现、最终不再出现的 codes；
  `remaining_codes` = 最终非阻断 minor codes；`attempts` = `repairs_used`；`dsh_attempts` = DSH 调用次数。
  带风格例外语义不变：仅剩 `tier:'style'` 阻断项且修复预算用尽 → `COMMIT_WITH_STYLE_EXCEPTION`；
  correctness 类阻断一律 BLOCKED，不例外提交。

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

---

## 九、HTTP API（新增/扩展）

所有写操作继续受**作者通道**（拒绝 `X-Novel-Agent`）与**本机 Origin/Host** 检查保护。

| 方法 | 路径 | 说明 | 模型调用 | 写库 |
| --- | --- | --- | --- | --- |
| GET | `/api/one-click-book/work-options` | 作品列表 + 统计 + 路由状态 + 通道/配置/价格表 | 否 | 否 |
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
| GET | `/api/one-click-book/runs/:id` | 运行详情（进度/步骤/事件/决策/can/`auto_fix_log`；无 `since_seq` 时返回最近 200 条事件 + `latest_seq`） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/events` | SSE（`Last-Event-ID`、心跳、终态收尾） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/usage` | 调用账本 + 汇总 + 价格表 | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/preview` | 预览（只含已提交章节；章节项带 `auto_fix` / `quality_exception` / `style_exception_codes`） | 否 | 否 |
| POST | `/api/one-click-book/runs/:id/pause|resume|cancel|retry` | 生命周期 | 否 | 是 |
| POST | `/api/one-click-book/runs/:id/export` | 作者选择格式导出 | 否 | 是 |
| GET/POST | `/api/one-click-book/pricing` | 读/写价格表（写需 `confirmed=true`） | 否 | 是 |
| GET/PUT | `/api/novel/ocb-budget` | 读/写单次费用上限（写需作者通道；`{clear:true}` 回默认） | 否 | 是（`app_settings`） |

旧端点 `status/artifacts/jobs/start/approve/pause/resume/cancel/retry/publish` 保持兼容。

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

- 预览只把 `status=COMMITTED` 的章节作为正式内容；`DRAFT_ONLY`（候选草稿）单独标注，不计入交付。
  章节项带 `auto_fix`（`attempts / resolved_codes / remaining_codes / exception_codes`）、
  `quality_exception`、`style_exception_codes`；旧运行/非提交章节为 `null / '' / []`。
  有残留轻微项或风格例外时完成页与结论卡不得显示「全部通过」（详见 §五「运行页与完成页的自动修复展示」）。
- 导出必须由作者在完成页选择格式（`confirmed=true`），先过门禁：
  1. 只导出已提交章节；
  2. 逐章 `stored_sha256` 与当前正文一致（提交后被改 → `409 EXPORT_HASH_MISMATCH`）；
  3. 密钥扫描（命中 → `409 EXPORT_SECRET_FOUND`）；
  4. 连续性硬冲突（`critical` → `409 EXPORT_CONTINUITY_BLOCKED`）；
  5. 格式结构校验（DOCX/EPUB 的 zip 魔数、PDF 的 `%PDF`、非空文件）。
- 产物写入 `book-project/ai-runs/<run_id>/export/`，每个格式记录
  `format/path/sha256/producer/tool_version/bytes`；`manifest/export-manifest.json` 记录
  `candidate_sha256 / deliverable_hash / unsupported`。
- **不支持就如实说**：PDF 依赖本机 Edge 无头打印；不可用（或 `NOVELSTUDIO_DISABLE_PDF=1`）时
  返回 `unsupported` 项并说明缺什么，**不生成空文件**、不把导出标成成功。
- 不自动上传 GitHub、不自动发布远端。

---

## 十一、验证（零计费）

```bash
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai.mjs       # 单元 + 引擎（97 条）
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai-http.mjs  # 隔离实例 E2E（42 条）
node scripts/test-one-click-book-runtime-fix.mjs                                # 运行时 DSH 修复纯函数 + harness 隔离选项（23 条）
NOVELSTUDIO_DISABLE_PDF=1 node scripts/test-one-click-book.mjs                  # 旧离线流水线（34 条）
```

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
  - **PDF 真实渲染**：本机受限 shell 里 Edge 无头打印会起不来，测试用
    `NOVELSTUDIO_DISABLE_PDF=1` 覆盖"不支持"分支；能渲染的环境需要单独 opt-in 验证。
    打印等待上限默认 45 秒（`NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS`，钳制 5 秒–5 分钟）：
    超时与"进程提前退出"都快速返回真实错误，不再同步等满 120 秒。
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
  1 次 `repairs_used`，因此极端情况下实际调用数可能高于估算 max。`api_call_limit` 与预算闸门始终硬生效。
