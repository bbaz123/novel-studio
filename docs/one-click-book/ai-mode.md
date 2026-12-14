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
`est_calls`、`needs_confirm`、可选 `fill` 与 `jump`。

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
  → CONTINUITY_CHECK（复用 continuity-guard 与作者阈值/豁免）
  → QUALITY_CHECK（篇幅/段落/红线/连续性硬冲突/蓝图误当正文）
  → BOUNDED_REPAIR（≤ 每章上限；修完必须重新过门禁）
  → STATE_PROPOSALS（事件/记忆先落 pending 提案；自动提交需授权）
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

### 每章情节（`plan.chapters[].goal`）

- 章条可带 `goal`（≤240 字）/ `must_include`（≤600）/ `hook`（≤200）/ `plotline_id`。**没有值就不建键**，
  所以旧 plan 的形状、提示词与大纲层输出都不受影响。
- 来源两条：向导 `plot` 步手填；或 `POST /api/one-click-book/wizard/:id/plan-chapters` 按剧情线分块生成。
  分块规则（纯函数 `allocateChapterPlan`）：章上真有 `plotline_id` 就用真值，否则按章序把 `kind='sub'`
  的剧情线连续分块（240 章 / 12 支线 = 每线 20 章），余数给主线（没有主线给最后一条），无支线时按全部线分；
  再按每块 ≤12 章打包。生成结果只写**向导草稿**，不写正典；`force=false` 只补缺，续跑不重复付费。
- `buildRunPlan` 把 `goal / must_include / hook / plotline_id` 原样透传进 `run.plan.chapters`——
  引擎读情节只认这一处，不额外写 `chapters` 表。
- **没有本章目标不许静默开跑**：可运行章里存在无 `goal` 的章、且请求没带 `accept_placeholder_chapters:true`
  → `409 PLACEHOLDER_CHAPTERS_NOT_ACKED`（`detail` 带缺失数与示例章号）。该确认位进 `consent`
  但**不进 `consent_hash`**——它和 `accepted_unpriced` 同类：确认页追加的风险接受，不是范围扩张。
  估算警告里会写「N 章没有本章目标，会按占位章节浓缩」。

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

### 失败与阻塞口径

`BLOCKED` 的 `failure_code` 至少覆盖：

`CONTEXT_EMPTY`、`BLUEPRINT_INVALID`/`BLUEPRINT_EMPTY`、`BLUEPRINT_AS_PROSE`、`BLUEPRINT_OUT_OF_SCOPE`、`EMPTY_PROSE`、
`QUALITY_GATE_FAILED`、`MODEL_CALL_FAILED`、`API_CALL_LIMIT_REACHED`、`BUDGET_REACHED`、
`BUDGET_EXCEEDED`、`COST_UNVERIFIABLE`、`PROPOSAL_COMMIT_FAILED`、`FINAL_REVIEW_FAILED`、
`EXPORT_FAILED`、`CROSS_WORK_CHAPTER`。

**硬阻塞必须停住**：跨作品污染、预算/次数上限、质量门禁达上限、提案提交失败、导出 hash 不一致。
不会"继续写下一章假装成功"。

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
- 向导阶段的 AI 候选生成也是付费调用：记在 `ocb_usage(run_id='wizard:<id>')`，
  估算响应与界面会单独显示"预运行调用/费用"，**不混进**运行预算的估算里。
- 确定性本地扫描（红线/连续性/质检/结构检查）**不计** API 调用。

---

## 八、状态机与恢复

`WIZARD_DRAFT / WORK_SELECTED / PREFLIGHT_SCANNING / NEEDS_INPUT / PLAN_READY /
RUNNING / CHAPTER_CONTEXT / BLUEPRINT / PROSE_GENERATION / REDLINE_SCAN /
CONTINUITY_CHECK / QUALITY_CHECK / REPAIRING / STATE_PROPOSAL / CHAPTER_COMMIT /
FINAL_REVIEW / EXPORT_READY / EXPORTING / COMPLETED / PAUSED / BLOCKED / FAILED / CANCELLED`

- 迁移在 `store.transition()` 里校验；终态不可复活。
- 恢复：
  - 刷新/关闭浏览器：向导与 run 都在 SQLite；界面按 localStorage 里的 id 重新拉取；
  - 服务重启：启动时扫描活动状态 run，`INTERRUPTED` 掉在途步骤，然后从断点继续；
  - 已完成的步骤（含已生成的蓝图/正文草稿/提案）不会重复调用模型；
  - 暂停在安全断点生效（在途调用完成后停）；取消不删除已提交章节；重试从断点继续。
  - 质检达上限导致的 `BLOCKED`：重试会给**该章**重置一次修复预算（草稿、上下文与已付费调用都保留），
    否则"重试"会立刻撞回同一个上限；重置会写进运行事件的 `repair_budget_reset`。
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
| GET | `/api/one-click-book/runs/:id` | 运行详情（进度/步骤/事件/决策/can） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/events` | SSE（`Last-Event-ID`、心跳、终态收尾） | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/usage` | 调用账本 + 汇总 + 价格表 | 否 | 否 |
| GET | `/api/one-click-book/runs/:id/preview` | 预览（只含已提交章节） | 否 | 否 |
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
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai.mjs       # 单元 + 引擎（23 条）
TEMP="$PWD/.dsh/tmp" TMP="$TEMP" node scripts/test-one-click-book-ai-http.mjs  # 隔离实例 E2E（17 条）
NOVELSTUDIO_DISABLE_PDF=1 node scripts/test-one-click-book.mjs                  # 旧离线流水线（34 条）
```

- HTTP E2E 会真启动一个隔离工坊实例（独立 `NOVELSTUDIO_DATA_DIR` / 端口 / OCB 根），模型端点指向
  本机 fake OpenAI 兼容 provider（固定 usage），因此覆盖真实 `callAIStream` + `buildNovelContext` +
  章节落库 + SSE + 导出链路，但**零计费**。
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
  - **PDF 真实渲染**：本机受限 shell 里 Edge 无头打印会挂起，测试用
    `NOVELSTUDIO_DISABLE_PDF=1` 覆盖"不支持"分支；能渲染的环境需要单独 opt-in 验证。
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
