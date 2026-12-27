# Host Contract 1.25.0（宿主契约 · 冻结）

> **这份文档是 novel-writing 插件阶段的稳定地面。**
> 冻结的是**已经验收过的行为与接口**，不是"理论完美"；任何新增宿主行为都必须以后再走主体变更流程（质量门 → 行为门 → 兼容门），
> 不能在插件实现过程中随手改 Host。
>
> - 机读契约面（由真实代码导出，不是手抄）：`docs/host-contract.v1.json`
> - 契约测试（离线、零计费）：`node .p1-baseline/test-host-contract.mjs`
> - 版本：**host-contract 1.25.0**（`HOST_CONTRACT_VERSION` 在 `server.js`；`GET /api/novel/ping` 会回报它）
> - 1.0.0 冻结于 **2026-09-25**（依据：`docs/main-v2-acceptance-2026-09-25.md` 的 A PASS 验收结论）
> - 1.1.0 冻结于 **2026-09-26**（**附加式**扩展：确定性故事状态内核；预算常量、层顺序、默认生成路径均未变，逐字节基线 50/50 复验。见 §13）
> - 1.2.0 冻结于 **2026-09-26**（**附加式**：只读事实端点 `GET /api/novel/state/facts`；并修正派生视图的章序展示——内部 0 基下标，展示一律 +1。见 §13）
> - 1.3.0 冻结于 **2026-09-27**（**附加式**：作者审批记录把模型侧写入变成服务端可校验的执行边界；`author_approvals` / `adoption_operations` 两张新表；`GET/POST /api/novel/approvals`；`novel_approvals` 工具。旧端点/工具/字段语义与默认生成路径不变。见 §13）
> - 1.4.0 冻结于 **2026-09-27**（**附加式 + 原子边界**：整次采纳 `POST /api/novel/adopt` —— 正文 + 选中提案 + 历史版本 + 投影 outbox 同一 SQLite 事务；`adoption_operations` 幂等键；`projection_outbox` 新表与 `GET /api/novel/projections`、`POST /api/novel/projections/retry`。插件工具/端点面不变；adopt 为作者界面专用、模型侧 403。见 §13）
> - 1.5.0 冻结于 **2026-09-27**（**附加式 + 记忆来源边界**：OpenViking 召回的 fail-closed 来源校验——跨书 / 未来章节 / 候选内容 / 布局不明一律不进 assembled，召回生产方与宿主装配器共用同一实现并对被拦条目留审计原因；`ov_projection_audit` 新表记录 delete/rebuild 的待删除集合与范围证明；新增作者侧 `POST /api/novel/projections/replay|rebuild` 与 `GET /api/novel/projections/audit`（rebuild 默认 dry-run、删除前逐条证明归属、模型侧 403）。插件工具/端点面不变。见 §13）
> - 1.6.0 冻结于 **2026-09-27**（**附加式 + 门控编辑规则**：R07 新增门控上下文层 `edit_rules`（`kind=cond`、`cap=2400`，排在 `story_state` 之后、`redlines` 之前；**默认关闭**，关闭时该层不存在、不进 `excluded`、不计入下限）；新增只读 `GET /api/novel/editing`、`GET /api/novel/editing/rules?task=`、`POST /api/novel/editing/scan`（确定性扫描，不调用模型）与作者侧 `PUT /api/novel/editing`（模型不能改自己的规则，模型侧 403）。见 §13、§15）
> - 1.7.0 冻结于 **2026-09-27**（**附加式 + 作者侧风格证据**：R09 作者样文 / 文风档案 / 三级作者意图。新增门控上下文层 `author_intent`（默认关闭：作品没有任何作者意图与启用样文时该层**不存在**，`assembled`/`manifest` 与接入前逐字节一致）；新增 3 张作者侧表 `author_samples` / `style_profiles` / `author_intents` 与作者侧端点 `GET/POST/PUT/DELETE /api/novel/style/samples`、`GET/POST /api/novel/style/profile`（分析为确定性计数，不调用模型）、`GET/PUT/DELETE /api/novel/author_intent`（模型侧只能读，写一律 403）。样文只作风格证据，**不进入** `story_facts` / 事件 / 角色知识。见 §13、§16）
> - 1.8.0 冻结于 **2026-09-27**（**附加式 + 披露派生视图**：R10 只读端点 `GET /api/novel/state/disclosure` —— 按章时点重算「作者真相 / 作者计划 / 撤回 / 角色信念 / 窗口关闭 / 未来 / 尚未披露 / 角色私有 / 读者已披露」九档，并给出每个角色在该时点的已知 / 未知 / 疑似 / 错误信念 / 未定与可执行 fact id；无新表、无缓存（每次重算），不改上下文层、预算与默认生成路径；模型的 `novel_state` 可读 `status=disclosure`。见 §13、§17）
> - 1.9.0 冻结于 **2026-09-27**（**附加式 + 候选/事实隔离**：R11 剧情分支沙盘。新增 2 张表 `branch_sandboxes` / `branch_candidates` 与 9 条端点；新增模型工具 `novel_branch`（只提候选与读回；采纳 / 丢弃 / 取消 / 重开是作者动作，模型侧一律 403）。候选带依赖基线 hash 与来源；重复候选 409 且整批不写；基线变化即 `stale`，重新采纳须复核。候选未采纳前不进正文 / 正典事实 / 事件 / 角色知识 / 上下文层。见 §13、§18）
> - 1.10.0 冻结于 **2026-09-27**（**附加式 + 不可信输入边界**：R12 导入安全校验（`ai/import/guard.mjs`：大小 / 编码 / 路径穿越 / symlink / 压缩比 / 条目数与深度；零临时目录；畸形与超限安全失败、不留半导入状态）与可选的「分析并重建创作状态」流程（分批规划 / 逐批基线 / 只恢复基线一致的完成批次 / 证据必须能在原文定位 / 抽取先落候选 / **作者确认后按批短事务原子应用**）。新增 2 张表与 7 条端点（含 R05 只读的 `GET /api/novel/context/contributions?work_id=&chapter_id=`）；TXT / Markdown / EPUB 三种既有格式全部保留；宿主不做模型调用。见 §13、§19）
> - 1.11.0 冻结于 **2026-09-28**（**附加式 + 参考资料边界**：共享资料库（跨作品写作参考资料）。新增门控上下文层 `library`（`kind=cond`、`cap=1200`，标题「参考资料（非本书事实）」，排在 `recall` 之后、`story_state` 之前；**默认关闭**——`library_enabled=0` 的作品 assembled / manifest 与接入前逐字节一致）；新增登记表 `library_docs` 与 7 条端点（`GET /api/novel/library/status|search|doc`、`PUT /api/novel/library/enabled`、`POST /api/novel/library/import|import/confirm`、`DELETE /api/novel/library/doc/:id`）与模型工具 `novel_library`（检索 + 按 id 读回原文窗口）。资料不是本书事实：条目只证明「在共享资料根注册表内」、canon 记 `reference` 永不 canon，层标题与条目标注一律写明「参考资料」；普通召回层与资料层互不混层。导入链是新的本地读取面：只读显式传入的目录、白名单 `.md`/`.txt`、单文件上限、单批上限、不跟随符号链接、严格 UTF-8、默认 dry-run；导入 / 删除 / 开关为作者动作（模型侧 403）。见 §13、§20）
> - 1.12.0 冻结于 **2026-09-29**（**附加式 + 方向驱动检索与索引层化**：`GET /api/novel/context` 与 `GET /api/ai_context` 新增可选参数 `direction`（≤400 码点，规范化为纯检索数据，**不改变正典查询**）/ `direction_source`（仅审计）/ `library_recall_phase`（`default|defer|direction`；`defer` 不查资料库、不写缓存、不插占位）/ `request_id`；新增 additive 响应字段 `retrieval_stats`（**资料召回次数与索引查询次数分开统计**）与 `retrieval_plan`（确定性检索计划摘要，不是新上下文层）。新增 13 张**派生**索引表：`library_index`（D：知识库专用候选索引，含可选 FTS5 词法表 `library_index_fts`——缺 FTS5 只降级不阻断启动）与 12 张 `novel_index_*`（E：角色/事件/伏笔/世界/关系/地点/剧情线，第三梯队仅建结构）。新增作者侧 `GET/PUT /api/novel/library/index`、`POST /api/novel/library/index/rebuild`、`GET/PUT /api/novel/novel_index`、`POST /api/novel/novel_index/rebuild`（写为作者动作，模型侧 403）。D/E 索引**默认关闭**（`library_index_enabled=0` / `novel_index_enabled=0`），关闭时装配路径与 1.11.0 逐字节一致；缓存外部版本串新增资料索引与资产索引的 version/schema 判据。`novel_write_pipeline` 新增可选 `direction` / `direction_source` 参数（仅检索与审计）。见 §13、§21）

**三处互锁**：`server.js` 的常量 / `docs/host-contract.v1.json` / 本文档——任何一处被改动而另两处没跟上，契约测试会报红。
> - 1.13.0 冻结于 **2026-09-30**（**附加式 + 时态故事状态底座**：T1–T8 重构新增 11 张表（章序版本 `story_chapter_order_versions` / 世界线 `story_worldlines` / 提交 `story_commits` / 不可变正文修订 `story_chapter_revisions` / 类型化事件 `story_state_events` / 章节边界快照 `chapter_state_snapshots` / 绑定 `story_chapter_bindings` / 提交级信任覆盖 `story_binding_trust` / 依赖索引 `story_chapter_dependencies` / 分析-修复运行 `story_repair_runs` / 逐章断点 `story_repair_steps`）与 `story_state_config` 三个开关列（ALTER 迁移，默认 0）；新增作者侧 `GET/PUT /api/novel/state/temporal`、`GET /api/novel/state/at`、`GET /api/novel/state/panel`、`POST /api/novel/state/confirm`（不在插件白名单内；写为作者动作、模型侧 403）。唯一权威来源 = 不可变修订 + 已认可事件 + 提交清单 + 章序版本；旧字段降级为**兼容投影**。未开启 `temporal_enabled` 的作品端点立即返回 `enabled:false`、零写入、装配与默认生成路径不变。）
> - 1.14.0 冻结于 **2026-09-30**（**附加式 + 保存接线**：T2 把全部正文写入口接入统一修订后处理；新增作者侧 `GET /api/novel/state/proposal-groups`、`POST /api/novel/state/proposal-groups/:id/apply`（一次确认，原子组）、`POST /api/novel/state/analyze`、`POST /api/novel/state/correct`；提案≠事实，模型侧一律 403。插件工具/端点面不变，无新表。见 §13）
> - 1.15.0 冻结于 **2026-09-30**（**附加式 + 全下游复核**：T3 确认根事实后把根章之后的全部章节保守送入复核；正文仍成立→保留原 revision 并新增验证来源绑定，不成立→conflict，不能判断→needs_review，跨不过冲突→后文 blocked（仍初筛）；新增作者侧 `GET/POST /api/novel/state/impact`（只分析与标记；模型侧 403）；**本阶段不生成任何后文修订稿**。无新表；插件工具/端点面不变）
> - 1.16.0 冻结于 **2026-09-30**（**附加式 + 按钮驱动逐章重建**：T4 作者按钮发起（一次性审批 `repair_run_start`）→ 按叙事顺序逐章复核 / 最小修订（候选只入工作线，正式正文不变）→ 就绪后 `repair_run_apply` 原子切换正式正文（旧稿留 `chapter_save_versions`，可 `revert` 产生恢复提交）；根锁 / 未来状态隔离 / 断点恢复 / 幂等 / 取消与旧 worker fencing；新增作者侧 `GET /api/novel/state/repair` 与 `POST /api/novel/state/repair/{start,resume,cancel,apply,revert}`（模型侧 403）；无新表；插件工具/端点面不变）
> - 1.17.0 冻结于 **2026-09-30**（**附加式 + 时态上下文全链路**：T5 把唯一权威状态来源接进上下文装配与工具查询——`GET /api/novel/context` 与 `GET /api/ai_context` 新增可选参数 `boundary` / `commit_id` / `worldline_id` / `perspective` / `pov_character_id`（默认参数下缓存键与响应逐字节同 1.16.0），响应新增 additive 字段 `temporal_context`；`GET /api/novel/events`、`GET /api/novel/foreshadows`、`POST /api/novel/consistency`、`GET /api/search` 在显式给出 `chapter_id` 时按同一游标过滤并附 `temporal_filter`（未来章 / 未归属 / 本章未确认新稿分别拦为 `future_chapter` / `unattributed` / `unconfirmed_index`）；时态状态版本进入缓存外部版本串，状态推进立即失效缓存。无新表；未开启 `temporal_enabled` 的作品零变化）
> - 1.18.0 冻结于 **2026-09-30**（**附加式 + 独立导航与章末状态面板**：T6 前端把编辑规则 / 作者样文 / 故事状态 / 剧情分支 / 导入重建拆成五个独立页面（各自 route key、独立加载、错误态与空态；旧键 `st` 保留兼容别名，旧链接不失效），新增作者侧只读 `GET /api/novel/state/revision`（候选修订预览：归属校验 / 404 / 不写状态）；章末状态面板读真实时态状态（章前章后 / 世界线 / 提交 / 有效性 / 可信前缀 / 出场类型 / 变更前后 + 证据定位 / 待确认提案），位于正文编辑区之外，不进正文导出与字数统计；影响分析与逐章重建的界面动作全部走真实 API 与一次性作者审批。无新表；插件工具/端点面不变；未开启 `temporal_enabled` 的作品零变化）
> - 1.20.0 冻结于 **2026-10-02**（**附加式 · 审计修复轮**：通道能力 `tools` / 采纳并发基线 `expected.updated_at` / 模型通道账本写入强制提案 + `foreshadow_status` 审批 / chapters 单事务 + `auto` 自动快照 + 413 / 影响报告 truncated 字段 / `story_state/contract` 端点；详见 §14 与 `host-contract.v1.json` 的 `contract_history`）
> - 1.22.0 冻结于 **2026-10-09**（**附加式 · 修稿选择记录**：新增表 `revision_selections`（`work_id`/`chapter_id`/`review_id`/`snapshot_id`/`base_hash`/`selection_hash`/`plan_hash`/`selected_issue_ids_json`/`source`），记录**每一次发起修稿的输入快照**——与 `chapter_reviews.checklist_json`（当前勾选状态）不同，它是「这一次按哪几条问题、对着哪份稿子改」的可复核依据，也是「取消一个问题后不得把它包含在旧候选里」的判定输入。新增 `PUT /api/novel/revision/selection`（空勾选 400；每章保留最近 20 次）与 `GET /api/novel/revision/selection?chapter_id=`、`GET /api/novel/revision/comparison?chapter_id=`（模型诊断 / 人工复判 / 结构指标的**只读**对照：只给原始计数，比例是否可看由界面按样本量守卫决定；不存在章节 404）。`PUT /api/novel/review` 追加 additive 返回字段 `structure` / `findings_accepted` / `findings_rejected` / `rejected`，并把结构化 `findings` 过**引用核验**（逐字定位不到或出现多次的条目被拒收并给出理由）；只有行文本口径时逐字沿用旧行为。既有表结构、端点语义、预算、层序与插件工具面/端点白名单均未变。见 §13、§14）
> - 1.21.0 冻结于 **2026-10-06**（**附加式 · 章节蓝图生命周期**：蓝图从「一章一列、覆盖式写入」改为**每章最多两份**的可追溯历史——新表 `chapter_blueprints`，`chapters.blueprint_json` 语义收窄为「最新那一份」的镜像（既有上下文装配 / 检索索引 / 一致性核对读取路径逐字节不变）。`PUT /api/novel/chapter_blueprint` 请求体与返回字段不变（只追加 `blueprint_id` / `saved_count` / `limit`）；新增作者侧 `GET /api/novel/chapter_blueprints?chapter_id=`（列表）与 `DELETE /api/novel/chapter_blueprints`（带 `blueprint_id` 删一条，不带则整章；返回剩余列表真值，镜像同步收敛）。正文**由 AI 写回本章**时（`POST /api/novel/chapter_save` 与 `POST /api/novel/adopt`，与正文同一事务）整章蓝图记录与镜像一并清空；编辑器手动/自动保存（`PUT /api/chapters/:id`）不触发。`GET /api/harness/recoverable` 与 `/api/harness/recovered` 新增 additive 字段 `is_blueprint`，使历史遗留的蓝图轮产出不再被当成可应用的成文结果。插件工具面与插件端点白名单不变（仍 26 工具 / 75 条声明）；旧端点 / 字段 / 预算 / 层序 / 默认 route 未变。见 §13、§14）
> - 1.19.0 冻结于 **2026-09-30**（**附加式 + 存量重建与迁移门禁**：T7 新增作者侧 `GET /api/novel/state/backfill`（只读进度：迁移状态 / 逐章状态机 / 预算 / bootstrap 候选）与 `POST /api/novel/state/backfill/step`（冻结不可变修订 + 返回抽取请求或登记候选；本处理器不调用模型）、`POST /api/novel/state/backfill/confirm`（作者逐章按序确认，可信前缀只在按序确认后前进；重复确认幂等）、`POST /api/novel/state/backfill/bootstrap/plan`（旧字段最新值 → 待确认候选；幂等、不自动回填）、`POST /api/novel/state/backfill/bootstrap/decide`（作为开篇设定 / 指定章生效 / 拒绝；拒绝不写任何状态）；写入口模型侧一律 403，确认前不写任何正式状态，章节/作品归属校验失败 404。`PUT /api/novel/state/temporal` 启用改为迁移门禁（缺表/缺索引 → 503 且不改配置，不吞错误继续跑），启用即登记迁移版本（`app_settings.temporal_migration` 1.0.0），响应新增 `migration`（登记后状态）与首次启用时的 `enable_scope`（章数 / 预计模型调用 / 待重建范围 / bootstrap 待确认数；旧作品默认不启用自动模型分析）。无新表；插件工具/端点面不变；未开启 `temporal_enabled` 的作品零变化）


---

> - 1.23.0 冻结于 **2026-12-06**（**附加式 · 剧情线关联与人物弧里程碑**：新增表 `plotline_events`（事件↔剧情线多对多，role = start/beat/turn/resolve，`UNIQUE(work_id, plotline_id, event_id, role)`）与 `character_arcs`（人物弧里程碑：`phase` planned/achieved，挂 `chapter_index` + `evidence_event_id`）；`story_events` 追加 `prerequisite_event_ids`（默认 `[]`，事件的因果前置）。同一版本并入 M1 预算账校正：4 个门控层 `kind: cond → flex` 并声明 floor，`TOTAL_BUDGET.settings` 19000 → 22000。既有表结构、端点语义、默认生成路径不变；未开门控的作品 `assembled`/`manifest` 逐字节不变。同一版本还并入**必达条目层** `mandatory`（失败时 409 `MANDATORY_CONTEXT_INCOMPLETE`）、信封字段 `perspective_mode` 与状态码 409 的登记，详见 §1）
> - 1.24.0 冻结于 **2026-12-16**（**附加式 · AI 味检测与改写复核**：新增只读端点 `POST /api/novel/ai_flavor`（`work_id` + 可选 `chapter_id`/`text`/`compare_text`/`skip_dialogue`；确定性、零模型调用、不写库）与只读模型工具 `novel_ai_flavor`（`action=detect|revise`）。检测汇总红线词句、作者已启用的确定性编辑诊断与与能力开关无关的结构测量，并附挂回 `ai/writing/policy.mjs` 的语义复核清单；`compare_text` 给出前后减少/新增/残留项、结构测量差值与数字/编号锁检查。不改正文/状态、不建审批；不新增上下文层、表或字段，默认生成路径与既有端点/工具语义不变）
> - 1.25.0 冻结于 **2026-12-22**（**附加式 · 一键成书事实账本**：新增表 `ocb_fact_ledger`（一键成书 P0-1 事实账本：`work_id`/`run_id` 归属；`entry_id`/`kind`/`subject`/`attribute`/`value_json`/`chapter_id`/`evidence_quote`/`evidence_offset`/`status`/`updated_at`/`created_at`；三索引含 `UNIQUE(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status)`），由 `db.js` 的 `CREATE TABLE IF NOT EXISTS` 检查式迁移建立。只增新表：不改既有 85 张表/上下文层/插件工具面/端点白名单，默认生成路径与既有 CRUD 语义不变）

## 0. 冻结范围与变更流程

| | 内容 |
|---|---|
| **冻结** | 本文 §1–§10 的接口形状、字段名、状态词、错误码、边界与不变条件；`docs/host-contract.v1.json` 里所有机械项 |
| **允许（附加式）** | 新增字段、新增层（含**门控层**：只有作品显式打开开关时才存在的层）、新增表、新增工具、新增端点、新增日志 `kind`；**旧字段语义不得改变，不得删除** |
| **禁止** | 改名 / 删字段 / 改语义 / 减少上下文 / 降低模型或思考强度 / 改变默认生成路径 |
| **版本变化** | 必须走主体变更流程：改代码 → 改 fixture → 改本文档 → 跑契约测试 + `verify-all` + 质量回归（逐字节基线） |
| **重新打开契约** | 见 §12 |

**质量保护不变条件（Host 的硬承诺）**

1. 默认小说生成路径的语义不因本契约改变（相同输入 ⇒ 相同 assembled，逐字节）
2. 原有 novel_* 工具名与端点映射保持兼容（插件可以新增工具，不能悄悄改名/改语义）
3. 旧作品/旧章节/旧记忆继续可打开（schema 只增不减，零删除）
4. 上下文预算规则（TOTAL_BUDGET / 各层 cap / FLEX_ORDER）不得因"更规范"而无依据改变
5. 默认 AI route（直连 vs 慢通道的选择）不得因"统一"而无依据改变
6. Context Manifest 必须与真正发送的上下文一致（C1 逐字节 + 内容哈希 C6）
7. 新增能力一律**门控**：未打开开关的作品不出现新层、不新增 token 消耗、不进 `excluded`、不计入可执行下限（1.1.0 实测：`floor(settings)` 仍为 18173）

---

## 1. Context API / Context Manifest contract

| 项 | 内容 |
|---|---|
| **输入** | `GET /api/novel/context?work_id=&chapter_id=&mode=`（`mode ∈ {full, continuation, fragment, settings}`）；`GET /api/ai_context?chapter_id=`（主成文路径入口，与前者**同源同缓存**）。可选时态参数（1.17.0，仅启用 `temporal_enabled` 的作品生效）：`boundary=before|after`、`commit_id`、`worldline_id`、`perspective=author|character`、`pov_character_id`；默认参数下缓存键与响应逐字节同旧版 |
| **输出** | `assembled`（**唯一**进模型的提示词正文）、`context_manifest`（逐层）、`context_envelope`、`context_id`、`context_request_id`、`context_integrity`、`context_overflow`、`context_stats`；外加结构化字段（角色的卡、事件、伏笔、世界观…）供界面预览 |
| **状态** | 无长驻状态；进程内缓存（写操作 `touchWork` 与外部状态变化即失效） |
| **错误码** | `400` 缺 `work_id`（`chapter_id` 可空）；`404` 作品不存在；`409` 必达约束装不下（`MANDATORY_CONTEXT_INCOMPLETE`，含 `BLOCK_OVERFLOW` / `ITEM_TOO_LONG` / `ITEM_EMPTY` / `ITEM_COUNT_OVERFLOW` / `CONTRACT_JSON_CORRUPT`） |
| **retryable** | `400/404/409` 否（409 要作者先拆分/修复契约）；网络/5xx 由调用方决定（宿主无副作用） |
| **兼容策略** | 附加式：新增字段允许；**既有字段名与语义不得变**（`assembled` 永远是服务端装配结果） |
| **版本** | 1.23.0（附加式：信封字段 **14** 个 —— 1.1.0 时的 13 个 + 1.17.0 起的 `perspective_mode`；服务端两个装配端点恒传该值，直接调 `assemble()` 不传时该键不出现） |
| **不变条件** | ① 清单与真正发送的文本**逐字节自洽**（C1）+ 内容哈希（C6）；② 层裁剪必须留查回路径（I4，C5）；③ 不允许静默超预算（C4 必须带溢出标记）；④ 完整性**只记录不拦截**生成 |
| **可观测字段** | 清单逐层：`id/label/kind/bodyLength/emitted/dropped/declaredCap/truncated/empty/estimatedTokens/source/sourceId/temporalScope/knowledgeScope/selection/trimPriority/reason/knownGap/scores/note/recoveryPath/outcomeReason/shrunk`（24 个，见 fixture）。**另**：必达条目层额外带 `mandatory: {items, dropped, oversized}`（仅该层出现，属条件字段，不进上面那 24 个的基线） |
| **不可绕过** | `assembled` 是**唯一**上下文来源：插件不得自行拼接、追加或扩大上下文；`TOTAL_BUDGET`(settings 22000 / default 26000) 与各层 cap 不得被绕开；门控层只有作品显式打开开关时才存在，插件不得自行注入、伪造或强制开启 |

18 个层（`context.layers`）：`work / outline / memory / recall / library / events / foreshadows / scene / blueprint / story_tail / characters / relations / world / terms / story_state / edit_rules / author_intent / redlines`。

其中 `story_state` 是**门控层**（`gated: true`，`kind: flex`，cap 2400 / floor 800，排在 `redlines` 之前）：只有作品显式打开「确定性故事状态」开关时才会出现在清单里；未打开时**不出现、不进 `excluded`、不计入可执行下限**（它不是"被裁掉"，而是"不属于这套层"）。

`edit_rules`（1.6.0）是同款**门控层**（`gated: true`，`kind: flex`，cap 2400 / floor 800，排在 `story_state` 之后、`redlines` 之前）：作者在「创作上下文 → 编辑规则」里显式打开 `edit_rules_enabled` 后才进入清单；未打开时同样**不出现**，`assembled` / `manifest` 与接入前逐字节一致（逐字节基线 50/50 的保持方式与 `story_state` 相同）。规则块内容与版本/hash 由 `GET /api/novel/editing` 给出，并在 R05 贡献记录里以 `layer:edit_rules` + 内容 hash 留痕。

`author_intent`（1.7.0）也是**门控层**（`gated: true`，`kind: flex`，cap 2400 / floor 800，排在 `edit_rules` 之后、`redlines` 之前）：作品里**没有**任何作者意图、也没有**启用**的样文时，这一层根本不存在——`assembled` / `manifest` / `excluded` 与接入前逐字节一致（作者确实写了意图或启用了样文，才算显式打开这一层，不需要额外开关）。层内容 = 三级意图块（长期方向 / 当前阶段重点 / 本章意图，硬约束显式标注）+ 按预算选择的文风证据（统计口径与样文原文）；本章具体偏好可覆盖较泛偏好，但遇到带否定语义、可能静默取消长期硬约束的写法时**不做自动取舍**，冲突随层与 `author_intent.conflicts` 一起交给作者裁决。样文**只作风格证据**：不进正典事实、事件账本与角色知识（负向测试见 `.p1-baseline/test-author-style.mjs`）。
弹性层顺序 `FLEX_ORDER = [library, story_state, edit_rules, author_intent, story_tail, outline, world]`（门控层在前：预算不足时先压可选层），档位 cap `FLEX_CAPS = [2400, 1600, 800, 400]`；声明了 `floor` 的层不会被压穿 floor。`floor(settings) = 18173`、`floor(full) = 21364`（**未开门控**，逐值不变）；开满 4 个门控层时 `floor(settings) = 21508 ≤ 22000`、`floor(full) = 24699 ≤ 26000`。

> **2026-12-06 M1 校正（并入契约 1.23.0）**：4 个门控层由 `kind: cond` 改为 `kind: flex` 并声明 floor；`FLEX_ORDER` 扩为上述 7 层；`TOTAL_BUDGET.settings` 19000 → 22000（开满门控的下限 21,508 越过旧常量，按"先算下限再定值"处置）。未开门控的作品层数/顺序/`assembled`/`manifest` 与 1.22.0 逐字节一致（`.p1-baseline/test-assembler.mjs` 的冻结 sha256 断言）。

**必达条目层 `mandatory`（1.23.0；**不是** `LAYERS` 里的固定层）**：本章 active 契约（`required_beats` / `forbidden_beats` / `required_events` / `continuity_constraints`）与作者 `is_pinned` 的世界观条目，由 `ai/context/mandatory.mjs` 合成一层（`kind: fixed`，cap 12,000，正文逐条带 `[id] ` 前缀，排在 `redlines` 之前）。**既无 active 契约也无置顶条目时这一层不存在**——层数、顺序、预算与 1.22.0 逐字节一致。装不下时 fail-closed：`GET /api/novel/context` 与 `GET /api/ai_context` 返回 **409** `MANDATORY_CONTEXT_INCOMPLETE`（`BLOCK_OVERFLOW` / `ITEM_TOO_LONG` / `ITEM_EMPTY` / `ITEM_COUNT_OVERFLOW`），不允许"截半条"继续生成；一键成书引擎用同一判据（`mandatoryDeliveryProblems` + `preflightMandatory`）在**每次付费调用前**阻断。

> ⚠️ 预算核算（2026-12-09 · P2-02 已收口）：`mandatory` **不计入** `computeFloor` 的静态下限（它不在 `LAYERS` 里），
> 但它会以 `countsInBudget: true` 把自身 cap（12,000）加进**本次装配**的总预算，因此"已排满的其它层 + 必达层"
> 不会突破预算，C4 也不再对正常装配报 warn。代价与边界：带契约/置顶条目的作品，其总预算是 `TOTAL_BUDGET + 12,000`；
> 静态"下限 ≤ 预算"断言覆盖不到这一层，由 `test-context-manifest.mjs` 的两条预算断言单独钉住。
>
> ⚠️ 去重（2026-12-09 · P2-04）：已被必达层逐条送达的置顶世界观条目会从 `world` 层摘掉（只摘真送出去的），
> 同一段硬约束不再在请求里出现两遍、也不各占一份预算。

---

## 2. Task / Run contract

| 项 | 内容 |
|---|---|
| **输入** | `POST /api/harness/job`（异步，返回 `job_id`）、`POST /api/harness/run`（同步）、`GET /api/harness/job?id=`（轮询）、`GET /api/harness/status`、`POST /api/ai/<action>`（直连，见 §8） |
| **输出** | `{ok, id, status, kind, stage, model_slot, model_waiters, chapter_id, work_id, elapsed_ms, tail, output, result, scan, proposals, error}`（16 个字段，见 fixture `task_run.job_response_fields`） |
| **状态** | 作业状态机：`queued → running → done | failed | timeout | cancelled`；取消请求的**瞬时**响应状态是 `cancelling` |
| **错误码** | `404` 任务不存在或已过期（服务重启后内存作业会丢）；`429` 并发槽位已满（`model_waiters` 给出等待数） |
| **retryable** | `429` **是**（退避后重试）；`404` 否（改用恢复端点或重建任务） |
| **兼容策略** | 字段附加式；`status` 词表**只增不改**（新增状态必须同步 fixture 与文档） |
| **版本** | 1.0.0 |
| **不变条件** | ① 直连与慢通道**共用同一档位→强度口径**；② 命名任务（`generate_novel` / `compress_memory`）与匿名任务走同一作业表；③ `output` 只在 `status==='done'` 时非空，绝不用半截正文冒充成功 |
| **可观测字段** | `status / stage / model_slot / model_waiters / elapsed_ms / tail / error`（`tail` 是最后 600 字的进度尾巴，不含正文全文） |
| **不可绕过** | 插件不得自建第二套 task/run（必须用宿主作业端点）；不得把 `queued`/`running` 当成功 |

---

## 3. Trace / Audit contract

| 项 | 内容 |
|---|---|
| **输入** | `POST /api/logs`（远端上报，**layer 只能是 `frontend` 或 `plugin`**）、`GET /api/logs`（查询/统计）、`X-Trace-Op` / `X-Trace-Title` 请求头（把前后端节点归到同一次用户操作）、调试录制 `POST /api/debug/start|stop`、`GET /api/debug/state|ops|op` |
| **输出** | 统一日志记录（11 字段）：`ts / layer / level / kind / message / code_file / code_line / code_func / stack / context / dedup_key`；`context_id`（内容哈希）与 `context_request_id`（本次装配身份）随上下文端点下发 |
| **状态** | 日志落 SQLite `app_logs`（滚动文件 + 去重窗口）；录制态可开可关 |
| **错误码** | `400` 非法层级 / 非法 JSON；`404` 资源不存在（如事件的 `work_id` 不存在 → 404 而不是 500） |
| **retryable** | 上报失败**不要**重试到刷屏（宿主有去重窗口）；`400` 否 |
| **兼容策略** | `layer` / `level` 词表只增不改；日志字段附加式；旧日志继续可读 |
| **版本** | 1.0.0 |
| **不变条件** | ① 远端只能报 `frontend` / `plugin` 两个层级（`LAYERS` 共 9 个，其余是宿主内部层级）；② 审计必须能回答"这次有没有真的调用模型"（花钱总闸）；③ 每条日志必须能定位到代码位置（自动解析调用栈） |
| **可观测字段** | 见上 11 字段；作业侧另有 `elapsed_ms`、`tail` |
| **不可绕过** | 插件不得把 layer 报成 `server`/`db`/`harness`/`ai`；不得自建第二套 trace/recovery；不得依赖未列入本契约的内部文件路径或函数名 |

---

## 4. Settings isolation contract

| 项 | 内容 |
|---|---|
| **输入** | 环境变量 `NOVELSTUDIO_DATA_DIR`（数据目录重定向）、`PORT`、任务身份 `NOVELSTUDIO_WORK_ID` / `NOVELSTUDIO_CHAPTER_ID` / `NOVELSTUDIO_MODE`、`NOVELSTUDIO_PROPOSE_MODE`（headless 先落提案）、`NOVELSTUDIO_OV_DISABLED`；每任务默认模型覆盖层（`ai/task-settings.mjs`） |
| **输出** | `GET /api/ai/policy` 策略快照（`models / known_models / efforts / pipeline_effort_by_mode / effort_by_tier / long_ai_timeout_ms`）；每任务 dsh 配置补丁 |
| **状态** | 设置来源三级：`settings 文档 → profile 补丁层 → 出厂默认`；每任务视图互不污染 |
| **错误码** | 无专用错误码；隔离失败表现为"用了别的实例的配置"（正是要避免的形态） |
| **retryable** | 配置类错误不 retryable（改配置再重试） |
| **兼容策略** | 环境变量只增不改；`/api/ai/policy` 字段附加式 |
| **版本** | 1.0.0 |
| **不变条件** | ① 隔离实例**不得**回落到作者的 3737 实例（由 `test-harness-env.mjs` 断言）；② 插件不得直接写宿主全局 settings；③ 默认模型/强度只从策略表来 |
| **可观测字段** | 策略快照 6 个键；`ov_endpoint_source`、`dsh_repo` 启动日志 |
| **不可绕过** | 直接写 `app_settings` / `~/.dsh` 全局配置；把子进程指向作者的实例 |

---

## 5. Cancellation / Recovery contract

| 项 | 内容 |
|---|---|
| **输入** | `POST /api/harness/cancel {job_id}`、`GET /api/harness/recoverable?work_id=&chapter_id=`、`GET /api/harness/recovered?id=`、`POST /api/harness/mark_applied {job_id}` |
| **输出** | 取消：`{ok, id, status:'cancelling'}`；可恢复清单：`{ok, jobs:[...]}`；取回：`{ok, job}` |
| **状态** | 取消后作业终态 `cancelled`；被杀的子进程树属于本次任务，不影响其他作业；恢复清单**跨服务重启**仍可读（落库） |
| **错误码** | `404` 任务不存在或已结束（取消）/ 任务记录不存在（取回）；`400` `mark_applied` 缺 `job_id`。**均为 404/400，绝不为 500** |
| **retryable** | `404` 否（任务确实不在了）；网络失败可重试（幂等：取消/标记重复调用无副作用） |
| **兼容策略** | 端点与语义冻结；新增恢复类端点属附加式 |
| **版本** | 1.0.0 |
| **不变条件** | ① 取消语义 = 杀该任务的 dsh 子进程树（不是杀共享进程）；② `HARNESS_CANCELLED` 是取消的专用错误码；③ 半截流（有正文但没等到完成信号）必须报错，绝不交付 |
| **可观测字段** | 作业 `status`、`cancelRequested` 落库标记、`error='任务已取消'` |
| **不可绕过** | 插件不得自建第二套取消/恢复机制；不得把取消当失败重试（会重复计费） |

---

## 6. Database / Migration contract

| 项 | 内容 |
|---|---|
| **输入** | 无（宿主内部）；插件**不得**直接打开 `novel.db` |
| **输出** | 86 张表（见 fixture `db.tables`）。1.0.0 冻结的 25 张（见 fixture `db.frozen_tables`）：works / volumes / plotlines / chapters / categories / terms / characters / character_relations / world_entries / creation_tasks / story_memories / memory_versions / plotline_characters / api_configs / chapter_save_versions / harness_jobs / story_events / writing_redlines / story_event_proposals / story_memory_proposals / chapter_reviews / ai_eval_events / app_settings / app_logs / ai_error_logs；新增 `story_memory_segments` 用于十章窗口长期记忆分段，旧 `story_memories.summary` 继续保留兼容读取；
1.1.0 附加的 10 张（见 fixture `db.tables_added_in_v1_1`）：story_state_config（作品开关，**既有作品默认 0**）/ story_timeline_entries / story_facts / character_knowledge / story_entities / story_entity_aliases / chapter_contracts / story_state_proposals / story_snapshots / story_validations；
1.3.0 附加的 2 张（见 fixture `db.tables_added_in_v1_3`）：author_approvals（模型侧写入的一次性审批边界）/ adoption_operations（整次采纳的幂等账本）；1.4.0 附加的 1 张（见 fixture `db.tables_added_in_v1_4`）：projection_outbox（提交后失败的投影可见 / 可重试 / 重启可恢复）；1.5.0 附加的 1 张（见 fixture `db.tables_added_in_v1_5`）：ov_projection_audit（delete / rebuild 的待删除集合与范围证明，可审计）；1.7.0 附加的 3 张（见 fixture `db.tables_added_in_v1_7`）：author_samples / style_profiles / author_intents（作者样文 / 文风档案 / 三级作者意图）；1.9.0 附加的 2 张（见 fixture `db.tables_added_in_v1_9`）：branch_sandboxes（沙盘：章节时点 + 依赖基线 hash + 状态 + 来源）/ branch_candidates（候选：核心行动/冲突/人物选择/节拍/后果/风险/铺垫/意图关系 + 依赖基线 + 来源；采纳记录在 `adopted_json`）；1.10.0 附加的 2 张（见 fixture `db.tables_added_in_v1_10`）：import_rebuild_runs（导入后重建的运行：作品 / 章节源指纹 / 抽取器与 schema 版本 / 模型路由与思考档位 / 状态）/ import_rebuild_batches（批次：章节范围与索引、基线 hash、结果 hash、尝试次数、候选草稿与提案 id、状态）；1.11.0 附加的 1 张（见 fixture `db.tables_added_in_v1_11`）：library_docs（共享资料登记表：uri 唯一；删除默认只标 `marked_missing`，作者确认后才删登记行与记忆库文件）；1.12.0 附加的 13 张（见 fixture `db.tables_added_in_v1_12`）：library_index（D：每篇资料一条轻量索引：doc_id/uri/sha256/title/summary/keywords/category/tags/head_text/updated_at/index_version；词法用 FTS5 虚表 `library_index_fts`，单独 try/catch 建、缺 FTS5 只降级不阻断启动）+ novel_index_characters / novel_index_events / novel_index_foreshadows / novel_index_world / novel_index_relations / novel_index_locations / novel_index_threads（E1/E2：按作品的**派生**索引，信息单向来自既有正典表，可幂等重建、绝不反向写入正典）+ novel_index_items / novel_index_chapters / novel_index_style / novel_index_knowledge（E3：本次只建结构与预留接口，不接入装配）+ novel_index_meta（每作品索引版本/指纹；取版本只读一行） |
| **状态** | `PRAGMA journal_mode = WAL` / `foreign_keys = ON` / `busy_timeout = 5000` |
1.13.0 附加的 11 张（见 fixture `db.tables_added_in_v1_13`）：story_chapter_order_versions（章序版本：卷→根章节→场景的唯一顺序，创建后不可变）/ story_worldlines（世界线：main 为唯一权威线）/ story_commits（提交清单：章节→绑定 的选择依据，HEAD CAS）/ story_chapter_revisions（不可变正文修订：内容寻址，同文本复用）/ story_state_events（类型化事件：cell + 前置条件 + 证据）/ chapter_state_snapshots（章前/章后边界快照：状态 + 输入输出引用）/ story_chapter_bindings（正文修订↔事件集的验证绑定：valid / pending / stale / superseded）/ story_binding_trust（提交级信任覆盖：上游重验不改写历史提交的回放）/ story_chapter_dependencies（由 op.expected 提取的依赖索引）/ story_repair_runs（逐章重建运行：范围、顺序、预算、断点）/ story_repair_steps（逐章步骤：保留/修订/待复核与证据）
| **错误码** | 无（DB 层错误由 API 层转成 4xx/5xx） |
| **retryable** | 写冲突由 `busy_timeout` 吸收；业务层不重试 |
| **兼容策略** | **只增不减**：`CREATE TABLE IF NOT EXISTS` + `try ALTER TABLE ... ADD COLUMN`（列已存在即忽略）；**绝不** `DROP TABLE` / `DROP COLUMN` / `RENAME` / 删除用户数据 |
| **版本** | 1.25.0（累计 86 张表；1.0.0 冻结的 25 张旧表零结构改动，新增表全部是新表；1.25.0 附加 `ocb_fact_ledger`，一键成书事实账本 P0-1） |
| **不变条件** | ① 旧作品/旧章节/旧记忆继续可打开；② 对旧库零 schema 写入、零数据删除（验收实测：`sqlite_master` 指纹 `3cb7e5d9ac4f67b9` 前后一致）；③ 新增表全部是**新表**，不改旧表结构；`story_state_config.enabled` 对既有作品默认 `0`（未开启 = 行为与 1.0.0 完全一致） |
| **可观测字段** | `sqlite_master`（表/索引/视图/触发器）、关键表行数 |
| **不可绕过** | 插件不得直接读写 `novel.db`（含 `-wal` / `-shm`）；不得要求宿主"顺手"改字段 |

---

## 7. Plugin Adapter contract

| 项 | 内容 |
|---|---|
| **输入** | 插件清单 `harness-plugins/novel-writing/plugin.json`：`tools`（28 个）、`engineEndpoints`（77 条）、`dshPlugin.contract`（exports / registersToolsVia）、`identityEnv`、`proposeModeEnv` |
| **输出** | dsh 侧工具注册（`ctx.tools.register`）+ 对宿主的 HTTP 调用；插件日志经 `POST /api/logs`（layer=`plugin`） |
| **状态** | 插件进程是 dsh headless；无宿主侧长驻状态 |
| **错误码** | 与所调端点一致（见各契约）；插件自身的失败必须上报日志而不是静默 |
| **retryable** | 见 §9（按 HTTP 状态码分类） |
| **兼容策略** | 工具名与端点映射冻结；**新增**工具允许（必须同步 fixture 与文档） |
| **版本** | 1.24.0（插件面：工具 28、端点 77；1.24.0 新增只读端点 `POST /api/novel/ai_flavor` 与只读工具 `novel_ai_flavor`（AI 味检测 + 改写前后复核，确定性、零模型调用、不写正文）；1.12.0 给 `novel_write_pipeline` 增加可选 `direction` / `direction_source` 参数（仅用于检索与审计），并给两条 context 端点增加 `direction` / `direction_source` / `library_recall_phase` / `request_id` 可选参数与 `retrieval_stats` / `retrieval_plan` additive 响应字段；1.11.0 新增门控上下文层 `library`（默认关闭：关闭时该层不存在、不进 excluded、不计入下限）与资料库端点（`GET /api/novel/library/status|search|doc` 只读，模型侧可用；`PUT /api/novel/library/enabled`、`POST /api/novel/library/import|import/confirm`、`DELETE /api/novel/library/doc/:id` 为作者动作，模型侧一律 403）与模型工具 `novel_library`；资料不是本书事实，条目 canon 记 reference、层标题与条目标注一律写明「参考资料」。1.10.0 新增 `GET /api/import/guard` 与导入后重建的五条端点（`POST /api/import/rebuild/plan|record|confirm|cancel`、`GET /api/import/rebuild/status`），其中 **confirm 是作者动作**（模型侧 403）——模型可以规划批次、记录自己的抽取结果，不能把候选确认为正式状态；导入安全判据由 `ai/import/guard.mjs` 单点执行，TXT / Markdown / EPUB 三种既有格式全部保留；同一轮把请求体上限提到 36MB 并在超限时先排空请求体再回 413。1.9.0 新增 `novel_branch` 与沙盘/候选端点；1.4.0 起新增的 `POST /api/novel/adopt`、投影查看/重试/重放/重建/审计端点，1.6.0 的 `PUT /api/novel/editing`，以及 1.7.0 的 `POST/PUT/DELETE /api/novel/style/samples`、`POST /api/novel/style/profile`、`PUT/DELETE /api/novel/author_intent` 均为**作者界面专用**，模型侧调用返回 403；`GET /api/novel/editing*`、`POST /api/novel/editing/scan`、`POST /api/novel/ai_flavor`、`GET /api/novel/style/*`、`GET /api/novel/author_intent`、`GET /api/novel/state/disclosure`、`GET /api/novel/library/status|search|doc` 只读，模型侧可用；1.9.0 的沙盘开 / 候选提交 / 列表 / 单条 / 比较端点模型侧可用——**采纳、丢弃、取消、重开是作者动作，模型侧一律 403**） |
| **不变条件** | ① 1.0.0 的 15 个 `novel_*` 工具名与语义不变，1.1.0 新增 8 个（合计 23；1.3.0 新增 `novel_approvals`、1.9.0 新增 `novel_branch`、1.11.0 新增 `novel_library`、v1.2.1 新增只读 `novel_revision_status`、0.18.0 新增只读 `novel_ai_flavor` 后现为 28）；② 端点面 = fixture `plugin_adapter.endpoints`（77 条）；③ 每个端点在 `server.js` 里真的存在（契约测试逐条核对） |
| **可观测字段** | 插件请求可带 `X-Trace-Op` / `X-Trace-Title`，日志 `layer=plugin` |
| **不可绕过** | 绕过 context budget / 直写全局 settings / 自建 task-trace-recovery / 直写 DB / 绕开策略表调 `/api/ai/*` |

**插件可以使用的工具**（28 个 `novel_*`：1.0.0 冻结 15 个 + 1.1.0 新增 8 个 + 1.3.0 的 `novel_approvals` + 1.9.0 的 `novel_branch` + 1.11.0 的 `novel_library` + v1.2.1 的 `novel_revision_status` + 0.18.0 的 `novel_ai_flavor`；名字与语义冻结）

| 工具 | 用途 |
|---|---|
| `novel_context` | 取 ST 式分层上下文（唯一上下文来源） |
| `novel_works` | 列出作品，确认 work_id |
| `novel_lookup` | 关键词检索（被裁层的查回入口） |
| `novel_foreshadows` | 列出未闭合/全部伏笔 |
| `novel_events` | 读事件账本 |
| `novel_foreshadow_update` | 标记伏笔状态 |
| `novel_consistency` | 成文后一致性核对 |
| `novel_scan` | 确定性反 AI 腔红线扫描 |
| `novel_ai_flavor` | AI 味检测（红线 + 已启用编辑诊断 + 结构测量 + 语义复核清单）与改写前后复核（只读，不写正文；零模型调用） |
| `novel_style_contract` | 读写作红线清单 |
| `novel_event_add` | 事件/伏笔/状态变化入账 |
| `novel_memory_read` | 读完整长期记忆摘要 |
| `novel_memory_update` | 长期记忆压缩/增量提交（零损失护栏 + 版本快照） |
| `novel_blueprint` | 保存本章写作蓝图 |
| `novel_review` | 保存审稿报告 |
| `novel_chapter_save` | 成稿写回章节正文 |
| `novel_state` | 读/写作品级故事状态开关（门控总闸，**默认关闭**） |
| `novel_contract` | 读/写章节契约（11 个字段组，`unknown` 是一等公民） |
| `novel_preflight` | 写前预检：时间线/知识边界/正典冲突/注入检查 |
| `novel_validate` | 成文后校验：契约符合度 + 事实/知识/时间线违规 |
| `novel_state_propose` | 落状态提案（**不直接改状态**；带 base_state_hash 陈旧检查） |
| `novel_state_commit` | 审核/应用/驳回提案（应用走单事务，可回滚） |
| `novel_snapshot` | 打快照 / 回滚（回滚不删行：新增标 superseded、改过的改回取值） |
| `novel_approvals` | 列出作者创建的一次性审批（只读）：模型侧写入必须引用作者审批，不能自行创建 |
| `novel_revision_status` | 读取某章最近一次修稿的闭环状态（只读）：勾选/定位/补丁/门禁/语义通过/未解决计数与逐条原因码；不触发复修、不改正文，候选稿未入库时明确标注 |
| `novel_write_pipeline` | 编排层：预检 → 写作 → 校验 → 提案（**不自己生成正文**） |
| `novel_branch` | 剧情分支沙盘：提候选（open/submit）/ 列表 / 单条视图 / 九维比较；候选是提案、带依赖基线 hash 与来源；**采纳/丢弃/取消不在工具面内**（作者动作，模型侧 403） |
| `novel_library` | 查共享资料库（跨作品写作参考资料）：search 按关键词/分类检索、read 按 id 读回原文窗口；资料不是本书事实，引用须标注「参考资料」 |

（上表里的工具名同时出现在 fixture 的 `plugin_adapter.tools`；工具名与端点映射由 `verify-plugin-tools.mjs` 与契约测试双重核对。）
**插件可以使用的接口**（白名单，77 条端点逐条列出；第 26 条起是 1.1.0–1.11.0 新增的确定性故事状态、披露派生视图、审批、编辑规则、作者意图、剧情分支沙盘、导入重建与共享资料库端点；其中沙盘的采纳/丢弃/取消/重开、`POST /api/import/rebuild/confirm` 与资料库的导入/删除/开关仅作者界面可用；v1.2.1 追加一条只读修稿闭环端点：`GET /api/novel/revision/closure/status`（回执由作者界面写入，不在模型工具白名单里）；1.24.0 追加只读 AI 味检测端点：`POST /api/novel/ai_flavor`）

```
GET /api/novel/ping
GET /api/works
GET /api/search?q=&work_id=
GET /api/novel/context?work_id=&chapter_id=&mode=
GET/PUT /api/novel/redlines?work_id=
GET/PUT /api/novel/semantic
POST /api/novel/scan
POST /api/novel/ai_flavor
GET/POST /api/novel/events
GET /api/novel/foreshadows?work_id=&status=
POST /api/novel/foreshadows/:id/status
POST /api/novel/consistency
PUT /api/novel/chapter_blueprint
PUT /api/novel/review
GET /api/novel/review?chapter_id=
PUT /api/novel/review/checklist
GET /api/novel/revision/closure/status?chapter_id=
GET /api/novel/empty_chapters?work_id=
POST /api/novel/chapter_save
GET /api/novel/proposals?work_id=
POST /api/novel/proposals/apply|reject
PUT /api/story_memory
GET /api/story_memory?work_id=
GET /api/story_memory/versions?work_id=
POST /api/story_memory/rollback
POST /api/logs
POST /api/import
GET /api/import/guard
POST /api/import/rebuild/plan
GET /api/import/rebuild/status?work_id=&run_id=
POST /api/import/rebuild/record
POST /api/import/rebuild/confirm
POST /api/import/rebuild/cancel
GET /api/novel/context/contributions?work_id=&chapter_id=
GET /api/export/txt|md?work_id=|chapter_id=
GET /api/novel/story_state?work_id=
PUT /api/novel/story_state
GET /api/novel/state/timeline?work_id=&chapter_id=
GET /api/novel/state/entities?work_id=
GET /api/novel/state/knowledge?work_id=&character_id=&chapter_id=
GET /api/novel/state/foreshadows?work_id=&chapter_id=
GET /api/novel/state/contract?chapter_id=
PUT /api/novel/state/contract
POST /api/novel/state/preflight
POST /api/novel/state/validate
POST /api/novel/state/quality
GET /api/novel/state/proposals?work_id=&state=
POST /api/novel/state/proposals
POST /api/novel/state/proposals/review|apply|reject
GET /api/novel/state/snapshots?work_id=
POST /api/novel/state/snapshot
POST /api/novel/state/rollback
GET /api/novel/state/facts?work_id=&chapter_id=
GET /api/novel/state/disclosure?work_id=&chapter_id=&character_id=&scene=
GET/POST /api/novel/approvals
GET /api/novel/editing
GET /api/novel/editing/rules?task=
POST /api/novel/editing/scan
GET/POST/PUT/DELETE /api/novel/style/samples?work_id=&id=
GET/POST /api/novel/style/profile?work_id=
GET/PUT/DELETE /api/novel/author_intent?work_id=&chapter_id=&tier=
GET /api/novel/branch/sandboxes?work_id=&chapter_id=
POST /api/novel/branch/sandboxes
GET /api/novel/branch/sandboxes/:id
POST /api/novel/branch/sandboxes/:id/cancel|reopen
GET /api/novel/branch/candidates?work_id=&chapter_id=&sandbox_id=&status=
POST /api/novel/branch/candidates
GET /api/novel/branch/candidates/:id
POST /api/novel/branch/candidates/:id/adopt|discard
POST /api/novel/branch/compare
GET /api/novel/library/status?work_id=
GET /api/novel/library/search?work_id=&q=&category=&limit=
GET /api/novel/library/doc?id=&offset=&limit=
PUT /api/novel/library/enabled
POST /api/novel/library/import
POST /api/novel/library/import/confirm
DELETE /api/novel/library/doc/:id
```

白名单之外，插件还可以用：`GET /api/ai/policy`（读策略快照）、`GET /api/harness/job|status|recoverable|recovered`、`POST /api/harness/cancel|mark_applied`。

**作者界面专用（不在插件白名单，模型侧一律 403）**：`POST /api/novel/adopt`（整次采纳：正文 + 选中提案 + 历史版本 + 投影 outbox 同一事务；幂等键 `operation_key`）、`PUT /api/novel/editing`（写编辑规则开关 / 档位 / 能力 / 题材档；模型侧只能读，不能改自己的规则）、`GET /api/novel/projections`（投影状态：pending/running/done/failed + 最近错误）、`POST /api/novel/projections/retry`（把 failed 复位为 pending 并立即续跑）、`POST /api/novel/projections/replay`（按当前正式版本重新投递投影，不删既有记忆）、`POST /api/novel/projections/rebuild`（默认 dry-run 返回待删除集合与范围证明；`confirm=true` 才执行，证明不了归属即拒绝）、`GET /api/novel/projections/audit`（上述破坏性操作的审计记录）；`POST /api/import/rebuild/confirm`（导入后重建的确认：把某一批的候选确认为正式提案并按批原子应用；它列在上面的插件白名单里作为端点面声明，但**模型侧调用一律 403**——模型可以规划批次、记录自己的抽取结果，不能替作者确认）；资料库写操作 `PUT /api/novel/library/enabled` / `POST /api/novel/library/import|import/confirm` / `DELETE /api/novel/library/doc/:id`（开关是作者意图；导入会读取本机目录——模型不能读本机任意目录、不能自行打开资料层或从共享资料库里删东西；只读的 `GET /api/novel/library/status|search|doc` 模型侧可用）。

**插件不得绕过的边界**

- 绕过 context budget：不得自行拼接/追加超出 assembled 的上下文
- 直接写宿主全局 settings（app_settings / ~/.dsh 全局配置）
- 自建第二套 task/run/trace/recovery（必须用宿主 endpoint）
- 直接写数据库文件（novel.db / -wal）
- 调用 /api/ai/* 绕开策略表（模型/强度必须来自 /api/ai/policy）
- 把 layer 报成 server/db/harness/ai（远端只允许 frontend/plugin）
- 依赖未列入本契约的内部文件路径或函数名

---

## 8. AI Route contract

| 项 | 内容 |
|---|---|
| **输入** | 直连：`POST /api/ai/<action>`，`action ∈ {write, write_stream, personality, outline, chat, polish, expand, pipeline, generate_novel, test}`；慢通道：`POST /api/harness/job|run`。策略：`GET /api/ai/policy` |
| **输出** | 直连：`{ok, reply, raw}`；SSE（`write_stream`）：流式正文 + 结束时的确定性红线扫描；慢通道：作业对象（§2） |
| **状态** | 直连无状态；慢通道有作业状态机 |
| **错误码** | `405` 非 POST；`404` 未知 action；`400` 缺 API Key / 缺 `messages`；上游失败 `e.status || **502**` |
| **retryable** | `502` 是（上游/超时）；`400/404/405` 否 |
| **兼容策略** | action 词表只增不改；默认 route **不变**（"统一成一条路"属于无依据的行为变更，不做） |
| **版本** | 1.0.0 |
| **不变条件** | ① 模型/强度/超时全部来自 `ai/policy.mjs` 单点（`long_ai_timeout_ms = 1800000`）；② 前端不得自己写死模型名或强度；③ 慢通道用**预构建产物优先**启动（省掉现场转译） |
| **可观测字段** | `policy` 快照 6 键；`traceAI` 记录的 endpoint/stream/status；作业 `model_slot` |
| **不可绕过** | 插件不得自带模型配置或强度；不得绕过策略表直接调上游 |

---

## 9. Error / Retry contract

| 项 | 内容 |
|---|---|
| **输入** | 任意端点的失败响应 |
| **输出** | **统一错误体**：`{"error": "<人话>"}`（HTTP 状态码另行表达类别） |
| **状态** | 无 |
| **错误码** | `200/201` 成功；`400` 请求本身不合法（缺参/非法 JSON/非法层级）；`403` 静态路径越界；`404` 不存在；`405` 方法不对；`413` 请求体过大；`429` 并发槽位已满；`500` 宿主内部异常；`502` 上游 AI 失败/超时 |
| **retryable** | `429 → 是`（退避）；`502 → 是`；`500 → 谨慎是`（幂等才重试）；`400/403/404/405/413 → 否` |
| **兼容策略** | 状态码语义冻结；新增错误码须同时更新 fixture 与本文档 |
| **版本** | 1.0.0 |
| **不变条件** | ① 错误体永远是 `{error}` 而不是裸字符串/HTML；② 空回复重试是**质量阶梯**：保持原思考强度 + 放宽 `max_tokens` → 仍空才降 effort → 仍空才回退/报错；③ 半截流必须报错，绝不交付残缺正文 |
| **可观测字段** | HTTP 状态码、`{error}`、日志 `kind`、作业 `error` / `status` |
| **不可绕过** | 插件不得把 4xx 当"重试就好"；不得把 `cancelled` 当失败重试（会重复计费） |

---

## 10. Compatibility policy（兼容与版本策略）

| 项 | 内容 |
|---|---|
| **输入** | 旧库 / 旧作品 / 旧章节 / 旧插件 / 旧客户端 |
| **输出** | 继续可用；无法兼容时必须**响亮失败**（不能静默降级） |
| **状态** | — |
| **错误码** | 兼容性失败用 4xx/5xx 明确表达 |
| **retryable** | 兼容性问题不靠重试解决 |
| **兼容策略** | ① 接口**附加式**演进（加字段/加端点/加工具，不改语义、不删）；② DB **只增不减**；③ 旧作品可打开；④ 旧 `novel_*` 工具与端点不变；⑤ 契约版本号作为唯一硬信号 |
| **版本** | `host-contract 1.12.0`；运行时可从 `GET /api/novel/ping` 读到 `host_contract`（1.0.0 → 1.12.0 全为附加式，见 §13） |
| **不变条件** | 见 §0 的 6 条质量保护不变条件 |
| **可观测字段** | `ping.host_contract`；fixture 版本；文档版本（三处互锁） |
| **不可绕过** | 插件不得假设"宿主没变"而跳过版本检查；也不得因为版本不同就自行分叉实现 |

---

## 11. 契约验证方式（真的跑，不是写着好看）

| 层次 | 工具 | 覆盖 |
|---|---|---|
| **契约测试** | `node .p1-baseline/test-host-contract.mjs`（离线清单 49 条之一；也已接进一键验收） | 代码↔契约漂移、文档↔契约腐烂、边界是否真的在代码里成立、旧库兼容；含**负向对照**（改坏预算/工具名/信封字段必须报红） |
| **契约夹具** | `docs/host-contract.v1.json` | 由真实代码导出的可机读契约面（层/预算/清单字段/策略/工具面/端点面/日志层级/表清单） |
| **adapter 测试** | `.p1-baseline/verify-plugin-tools.mjs` + `harness-plugins/novel-writing/test/smoke.mjs` | 26 个工具 ↔ 75 条端点的对账；插件冒烟 39 组 |
| **迁移/旧库兼容** | `test-host-contract.mjs`（§D）+ `api-test-suite.mjs` | 旧库 schema 指纹与表清单；旧作品/章节/记忆可读可写 |
| **宿主整体** | `node scripts/ci-isolated-run.mjs --port 3739 -- node .p1-baseline/verify-all.mjs`（隔离实例；缺活实例/外部仓库的检查会标"跳过"） | **44 通过 / 1 未通过 / 10 跳过**（2026-09-28 实测）。唯一未通过 = **先于本轮存在**的连续性预检真实数据对照（`system_frequency`），见 `docs/post-implementation-issues.md` OBS-02。⚠️ **跳过 ≠ 通过**：三条会真的 `spawn dsh` 的检查需 `NOVELSTUDIO_ALLOW_HARNESS_SPAWN=1` 才转成运行；且**不要与其它会真 spawn dsh 的探针并发跑**（并发会让"套件总闸"把探针会话误判为无法归属的真实调用，即 OBS-01） |
| **质量回归** | `capture-baseline.mjs` + `compare-baseline.mjs` | 50 例上下文与 pre-V2 基线**逐字节**相同（冻结时实测） |

---

## 12. 什么时候允许重新打开 Host Contract

只有下面三类**真实**理由才允许改宿主；其余一律在插件侧 adapter 解决：

- 真实用户受影响（旧作品打不开、生成质量下降、数据丢失）
- 核心质量或安全阻塞（上下文丢失、越权写入、注入）
- 性能回归有实测证据且必须在宿主侧修
- 以上之外：优先在插件侧 adapter 解决，不改 Host

打开流程与 §0 一致：改代码 → 改 fixture → 改本文档 → 跑契约测试 + `verify-all` + 质量回归；**并重新走一遍质量门 / 行为门 / 兼容门**。

---

## 13. 变更记录（Change log）

| 版本 | 冻结日 | 变更 | 兼容性 |
|---|---|---|---|
| 1.0.0 | 2026-09-25 | 首版冻结（主体 V2 验收 A PASS 之后） | — |
| 1.1.0 | 2026-09-26 | **附加式**：新增门控上下文层 `story_state`（cap 2400，排在 `redlines` 之前）；新增 10 张故事状态表；新增 17 条状态端点；新增 8 个插件工具（工具 15→23、端点 26→43） | 旧字段/旧层/旧表/旧工具/旧端点**语义与顺序均未变**；预算常量、`FLEX_ORDER`、默认 AI route、默认生成路径未变；旧库 schema 指纹 `3cb7e5d9ac4f67b9` 未变；逐字节上下文基线 **50/50** |
| 1.2.0 | 2026-09-26 | **附加式**：新增只读端点 `GET /api/novel/state/facts`（事实清单 + 按章可见/计划/未来 id），补齐 supersede / merge / split 所需的 id 读回；修正派生视图的章序展示（内部 0 基下标 → 展示 +1） | 端点 43→44，工具仍 23；默认生成路径、预算、层序均未变；逐字节基线 **50/50** |
| 1.3.0 | 2026-09-27 | **附加式 + 安全边界**：新增 `author_approvals`（作者一次性审批：work/chapter/op/基线 hash/提案集合绑定、单次消费、有效期）与 `adoption_operations`（整次采纳幂等账本）；新增 `GET/POST /api/novel/approvals` 与只读工具 `novel_approvals`。模型侧（`X-Novel-Agent`）写正文/应用提案/回滚必须引用作者审批，审批不能由模型创建、不进模型 Prompt、消费与写入同事务 | 端点 44→45，工具 23→24；作者界面写入语义不变（不带该标记）；旧端点/字段/预算/层序/默认 route 均未变 |
| 1.4.0 | 2026-09-27 | **附加式 + 原子边界**：新增 `POST /api/novel/adopt`（正文 + 选中的状态/事件/记忆提案 + 历史版本 + 投影 outbox 在同一 SQLite 事务；`adoption_operations` 幂等键：同键同载荷重放返回原结果，同键不同载荷 409；选中项有任一应用不了则整次回滚）；新增 `projection_outbox` 表与 `GET /api/novel/projections`、`POST /api/novel/projections/retry`（投影失败可见、可重试、重启只凭持久化记录恢复）；同轮修复旧提案采纳路径的**嵌套事务报错**（`addStoryEvent`/`saveStoryMemory` 在宿主事务内再次 BEGIN）与带单 `id` 调用被静默当成"无提案"的 no-op | 插件工具 24 / 端点 45 **不变**；旧端点/字段/预算/层序/默认 route 均未变；`adopt` 与投影端点仅作者界面可用（模型侧 403） |
| 1.5.0 | 2026-09-27 | **附加式 + 记忆来源边界**：语义召回的来源 fail-closed 校验（`ai/openviking/recall-meta.mjs`：命名空间 / 已知布局 / 正典状态 / 未来章节四道判据；召回生产方与宿主装配器**共用同一实现**并对被拦条目留审计原因；全部被拦时改报 `filtered` 缺口而不是静默 no-hits）；新增 `ov_projection_audit` 表与作者侧 `POST /api/novel/projections/replay|rebuild`、`GET /api/novel/projections/audit`（rebuild 默认 dry-run，删除前逐条证明归属，证明不了拒绝执行；模型侧 403）；同轮修复带审批的旧提案采纳**必然判基线不符**的顺序缺陷（审批消费移到任何写入之前，仍在同一事务内） | 插件工具 24 / 端点 45 **不变**；旧端点/字段/预算/层序/默认 route 均未变 |
| 1.6.0 | 2026-09-27 | **附加式 + 门控编辑规则**：新增门控上下文层 `edit_rules`（`kind=cond`、`cap=2400`，排在 `story_state` 之后、`redlines` 之前；**默认关闭**，关闭时该层不存在、不进 `excluded`、不计入下限）；新增 `GET /api/novel/editing`（读回开关/目录/版本/hash）、`GET /api/novel/editing/rules?task=`（按任务取规则块）、`POST /api/novel/editing/scan`（只读确定性检查：规则/位置/摘录/严重性/建议，不调用模型）与作者侧 `PUT /api/novel/editing`（模型侧 `X-Novel-Agent` 403，模型不能改自己的规则） | 插件工具 24 **不变**、端点 45→48；旧层/旧端点/字段/预算/`FLEX_ORDER`/默认 route 均未变；未打开开关的作品 assembled 逐字节不变 |
| 1.7.0 | 2026-09-27 | **附加式 + 作者侧风格证据**：新增门控上下文层 `author_intent`（`kind=cond`、`cap=2400`，排在 `edit_rules` 之后、`redlines` 之前；作品没有作者意图且没有启用样文时**该层不存在**，不进 `excluded`、不计入下限）；新增 3 张作者侧表 `author_samples` / `style_profiles` / `author_intents`；新增作者侧 `GET/POST/PUT/DELETE /api/novel/style/samples`（单样文 ≤20000 字、作品 ≤20 篇 / 20 万字）、`GET/POST /api/novel/style/profile`（分析 = 确定性计数 + 计算口径，`semantic_status: not_run`，不调用模型；样文变更后旧档案标 `stale`）、`GET/PUT/DELETE /api/novel/author_intent`（三级意图，PUT 校验层级/长度/章节归属，模型侧写 403） | 插件工具 24 **不变**、端点 48→51；旧层/旧端点/字段/预算/`FLEX_ORDER`/默认 route 均未变；没有作者意图与启用样文的作品 assembled 逐字节不变；样文与意图**不进入** `story_facts` / `story_events` / `character_knowledge`（负向测试 `.p1-baseline/test-author-style.mjs`） |
| 1.8.0 | 2026-09-27 | **附加式 + 披露派生视图**：新增只读端点 `GET /api/novel/state/disclosure?work_id=&chapter_id=&character_id=&scene=`（按章时点重算作者真相 / 作者计划 / 撤回 / 角色信念 / 窗口关闭 / 未来 / 尚未披露 / 角色私有 / 读者已披露九档 + 每角色已知 / 未知 / 疑似 / 错误信念 / 未定与可执行 id；纯重算、不落库、无新表） | 插件工具 24 **不变**、端点 51→52；无新表；旧端点/字段/预算/层序/默认 route 均未变；`novel_state` 增加只读 `status=disclosure`；负向边界见 `.p1-baseline/test-disclosure.mjs`（未写完的章不得把计划说成「读者已知」、跨作品章节 404） |
| 1.9.0 | 2026-09-27 | **附加式 + 候选/事实隔离**：新增 2 张表 `branch_sandboxes` / `branch_candidates` 与 9 条端点（沙盘开 / 列表 / 单条 / 取消与重开；候选列表 / 提交 / 单条 / 采纳与丢弃；九维比较）；新增模型工具 `novel_branch`（只提候选与读回：open / submit / list / view / compare；采纳、丢弃、取消、重开不在工具面内，模型侧调用这些端点一律 403）。候选与沙盘都带依赖基线 hash（故事状态 / 正文 / 契约 / 作者意图 / 披露指纹）与来源（`created_by` = author / agent）；仅改写措辞、交换同义表达不算多候选（同批或与既有候选重复 → 409 且**整批不写**）；既有角色的行动理由受该角色**当前可行动**知识约束（`basis_ids` / `basis_keys` / `basis_note`，新角色需显式 `new_character`），未来计划不得写成已发生（422）；基线变化即 `stale`，重新采纳须复核或重新生成。采纳只写章节蓝图与可选契约建议，正文 / 正典事实 / 事件 / 角色知识 / 状态一律不动 | 插件工具 24→25、端点 52→61；旧工具 / 旧端点 / 字段 / 预算 / 层序 / 默认 route 均未变；未使用沙盘的作品装配与生成路径逐字节不变 |
| 1.10.0 | 2026-09-27 | **附加式 + 不可信输入边界**：R12 新增 2 张表 `import_rebuild_runs` / `import_rebuild_batches` 与 7 条端点（`GET /api/import/guard`；`GET /api/novel/context/contributions`（R05 只读贡献记录）；`POST /api/import/rebuild/plan|record|confirm|cancel`；`GET /api/import/rebuild/status`）。导入安全判据单点定义在 `ai/import/guard.mjs`（大小 / 严格 UTF-8 编码 / 绝对路径与 `..` 穿越 / symlink / 压缩比 / 条目数与深度；零临时目录；畸形与超限安全失败、不留半导入状态）；传输层把请求体上限提到 36MB 并在超限时先排空请求体再回 413。新增「分析并重建创作状态」：分批（≤6 章且 ≤12000 字符）、逐批基线、恢复只复用基线一致的完成批次（否则 stale，不重跑已完成章节）、证据必须能在原文定位（任一项不过整批拒绝，≤3 次重试）、抽取先落候选、**确认是作者动作**（模型侧 403）且按批短事务原子应用（拒绝/失败不留半套）；宿主不做模型调用，全链路离线可验证。TXT / Markdown / EPUB 三种既有格式全部保留 | 插件工具 25 **不变**、端点 61→68；新表 2 张（旧 44 张零结构改动）；旧端点/字段/预算/层序/默认 route 均未变；未使用重建流程的作品生成路径逐字节不变；导入安全与隔离测试见 `.p1-baseline/test-import-guard.mjs` / `.p1-baseline/test-import-rebuild.mjs` |
| 1.11.0 | 2026-09-28 | **附加式 + 参考资料边界**：共享资料库（跨作品写作参考资料）。新增门控上下文层 `library`（`kind=cond`、`cap=1200`，标题「参考资料（非本书事实）」，排在 `recall` 之后；**默认关闭**，关闭时该层不存在、不进 `excluded`、不计入下限，`library_enabled=0` 的作品 assembled / manifest 与接入前逐字节一致）；新增 1 张登记表 `library_docs`（uri 唯一；删除策略默认只标 `marked_missing`，作者确认后才删行并删记忆库文件）与 7 条端点（`GET /api/novel/library/status`（含索引时间 `ov_indexed_at:library`、分类计数、导入规则）/`search`（登记表 + 形状闸门过滤，未登记条目与 OV 伴随文件不返回）/`doc` 只读；`PUT /api/novel/library/enabled`、`POST /api/novel/library/import`（dry-run）/`import/confirm`、`DELETE /api/novel/library/doc/:id` 为作者动作）与模型工具 `novel_library`。资料不是本书事实：条目只证明「在共享资料根注册表内」、canon 记 `reference` 永不 canon；层标题「参考资料（非本书事实）」+ 条目标注「参考资料｜」；普通召回层与资料层互不混层（跨层条目一律拦下并留 `omitted` 归因）。导入链只读作者显式传入的目录（白名单 `.md`/`.txt`、单文件上限、单批上限、不跟随符号链接、严格 UTF-8、默认 dry-run、不写真实资料库的测试用 stub）。P1 真机实测（3 篇资料 + 真实 OpenViking）：命中预览 → 装配出现资料层；`readContent` 按行取回（前 30 行窗口外的内容不出现）；单条 ≤300 字；OV 生成的 `.abstract.md`/`.overview.md` 伴随文件按保留前缀规则拦下且不挤占 top-4 名额；未开开关的作品零影响；总闸 `NOVELSTUDIO_OV_DISABLED=1` 时整条链消失且不报错 | 插件工具 25→26、端点 68→75；新表 1 张（旧 46 张零结构改动）；旧工具 / 旧端点 / 字段 / 预算 / 层序 / 默认 route 均未变；未开启资料层的作品装配与生成路径逐字节不变；验证见 `.p1-baseline/test-ov-recall-boundary.mjs`（资料根用例）/ `verify-library-identity.mjs` / `verify-library-realmachine.mjs` |
| 1.12.0 | 2026-09-29 | **附加式 + 方向驱动检索与索引层化**：写作方向（`direction`）作为检索输入进入 `GET /api/novel/context` 与 `GET /api/ai_context`（可选参数 `direction`（≤400 码点）/ `direction_source`（仅审计）/ `library_recall_phase`（default/defer/direction）/ `request_id`；只影响资料召回与索引候选发现，**不改变正典查询、预算与阈值**）；`defer` 不查资料库、不写缓存、不插占位，`library_enabled=0` 时该选项被忽略。新增 additive 响应字段 `retrieval_stats`（**资料召回次数**与**索引查询次数**分开统计，任何消费方不得合并）与 `retrieval_plan`（确定性计划摘要：plan_id/status/匹配标志/资产计数；**不是**新上下文层，不改变 assembled）。新增 13 张派生索引表：`library_index`（+ 可选 FTS5 `library_index_fts`）与 12 张 `novel_index_*`（第一梯队角色/事件/伏笔；第二梯队世界/关系/地点/剧情线仅建结构与查询接口；第三梯队物品/章节/风格/知识仅预留）；新增作者侧 `GET/PUT /api/novel/library/index`、`POST /api/novel/library/index/rebuild`、`GET/PUT /api/novel/novel_index`、`POST /api/novel/novel_index/rebuild`（写为作者动作，模型侧 403，模型侧 GET 只读可用）；资料导入确认增量维护 `library_index`（sha256 未变不更新；索引写失败不阻断导入），删除资料同步删索引行。缓存外部版本串新增 `li/ls/ni/ns`（资料索引与资产索引的 version/schema）；`library_index_enabled=0` 且 `novel_index_enabled=0` 时装配路径与 1.11.0 逐字节一致 | 插件工具 26 **不变**（`novel_write_pipeline` 增加可选参数）、端点 75 **不变**（新增作者侧索引端点不进插件白名单）；新表 13 张（旧 47 张零结构改动）；旧层/旧端点/字段/预算/层序/默认 route 均未变；未开索引开关的作品 assembled / manifest / context_id 与 1.11.0 逐字节一致；验证见 `.p1-baseline/test-direction-retrieval.mjs` / `test-retrieval-plan.mjs` / `test-library-index.mjs` / `frontend-test.mjs`（C1/C3 用例） |
| 1.13.0 | 2026-09-30 | **附加式 + 时态故事状态底座**：T1–T8 重构新增 11 张时态表与 `story_state_config` 三个开关列（`temporal_enabled` / `auto_analysis_enabled` / `repair_enabled`，默认 0）；唯一权威来源 = 不可变正文修订 + 已认可事件 + 提交清单 + 章序版本，旧字段降级为兼容投影；新增作者侧端点 `GET/PUT /api/novel/state/temporal`、`GET /api/novel/state/at`、`GET /api/novel/state/panel`、`POST /api/novel/state/confirm`（不在插件白名单内；写为作者动作、模型侧 403）；插件工具/端点面不变 | 未开启作品端点返回 `enabled:false`、零写入、装配与默认生成路径不变 |
| 1.16.0 | 2026-09-30 | **附加式 + 按钮驱动逐章重建（T4）**：作者对根章节签发一次性审批 `repair_run_start`（服务端绑定根章 / 基线提交 / 范围哈希）后启动运行，在独立工作线按叙事顺序逐章串行——第 N 章先复核：原文仍成立→保留原 revision、重建依赖与状态（保留章证明 `revision_unchanged`）；不成立→生成最小修订候选（候选只入工作线，正式正文不变；根锁拒绝撤销已确认变更）；就绪后 `repair_run_apply`（绑定候选清单 manifest_hash）在单事务内原子切换正式正文 / 绑定 / HEAD / 兼容投影 / outbox，旧稿保留 `chapter_save_versions`；`revert` 产生恢复提交（应用后已有新编辑则 CAS 拒绝，绝不覆盖）。断点恢复（预算不重置）、幂等（重复点击 / 重复应用回同一回执）、取消与旧 worker fencing、未来状态隔离（第 N 章只见 ≤N 的状态）。新增作者侧 `GET /api/novel/state/repair`（运行 / 步骤 / 服务端重算 `ready_gate`）与 `POST /api/novel/state/repair/{start,resume,cancel,apply,revert}`（模型侧 403）；无新表 | 旧端点/字段/预算/层序/默认生成路径均未变；候选阶段正式正文逐字节不变（apply 前只写工作线）；未开启 `temporal_enabled` 的作品零写入；验证见 `tests/temporal/10-repair-runner.test.mjs`（模块级 + 注入）与 `tests/temporal/11-repair-http.test.mjs`（HTTP 生产接线） |
| 1.17.0 | 2026-09-30 | **附加式 + 时态上下文全链路（T5）**：`GET /api/novel/context` 与 `GET /api/ai_context` 新增可选参数 `boundary`（before/after）/ `commit_id` / `worldline_id` / `perspective`（author/character）/ `pov_character_id`；启用作品的所有上下文层（章节检索、语义召回、事件账本、伏笔、角色状态与关系、剧情线、世界词条、知识/披露）按**同一 cursor** 过滤或替换，`story_state` 层改由 temporal provider 提供；响应新增 additive 字段 `temporal_context`（未启用作品恒 `null`）。`GET /api/novel/events` / `GET /api/novel/foreshadows` 支持可选 `chapter_id` 时态过滤；`POST /api/novel/consistency` 与 `GET /api/search` 在显式给出 `chapter_id` 时同样按游标过滤（未来章 / 未归属 / 本章未确认新稿分别拦为 `future_chapter` / `unattributed` / `unconfirmed_index`），四者新增 additive 字段 `temporal_filter`。时态状态版本（`temporalVersionOf`）进入上下文缓存外部版本串（保存 / 更正 / 重建 / 开关立即失效缓存）。无新表 | 默认参数（无 boundary/commit/worldline/perspective）下缓存键与响应与 1.16.0 逐字节一致；未开启 `temporal_enabled` 的作品零行为变化（对照断言在测试内）；未给 `chapter_id` 的工具查询响应形状不变；验证见 `tests/temporal/12-context-temporal.test.mjs`（62 断言）与 `tests/temporal/13-context-cache.test.mjs`（17 断言） |
| 1.18.0 | 2026-09-30 | **附加式 + 独立导航与章末状态面板（T6）**：五组页面拆为独立视图 `rules` / `style` / `story-state` / `branch` / `rebuild`（各自独立 load / render / 空态 / 错误态；刷新与会话恢复回到原页；旧键 `st` 仍是「创作上下文」的兼容别名，旧链接与帮助锚点不失效；`renderST` 不再自动加载其余五组）；新增作者侧只读端点 `GET /api/novel/state/revision?work_id=&revision_id=`（候选修订预览：归属校验失败或找不到 → 404；纯读，不写任何状态，模型侧不可用）。章末状态面板位于正文编辑区之外（不进正文导出 / 复制正文 / 字数统计），读 `GET /api/novel/state/panel`（含 `worldline_id` 与变更项 `evidence` 证据锚点）与 `GET /api/novel/state/proposal-groups` 展示：章前/章后、世界线、提交、有效性、可信前缀、出场类型（行动/对话/提及/回忆）、截至本章角色与关系、剧情线与事件、变更前后 + 证据定位（找不到引文如实提示）、待确认提案一次确认。影响分析与逐章重建页面对接 `GET/POST /api/novel/state/impact` 与 `GET/POST /api/novel/state/repair/*`：运行态轮询真实进度，未就绪不显示应用按钮，应用需签发一次性审批；前言（前文）分析只标记不改写。无新表 | 旧端点 / 字段 / 预算 / 层序 / 默认生成路径均未变；未开启 `temporal_enabled` 的作品零写入、零行为变化；分页拆分后旧 `st` 入口继续可用（兼容断言在 `frontend-test.mjs`）；验证见 `frontend-test.mjs` T6-1–T6-18（真实点击 + 网络 mock） |
| 1.19.0 | 2026-09-30 | **附加式 + 存量重建、迁移门禁与 bootstrap（T7）**：迁移链登记与门禁（缺表/索引 → 503，不吞错误继续跑）；存量正文按真实叙事顺序逐章重建（冻结不可变修订 → 抽取请求 / 候选 → 作者按序确认 → 章边界快照 → 事后依赖；`generation_context=unknown` / `support=reconstructed`，不改写导入正文）；旧字段（角色 `status` / 人物关系 / 已确立事实）只生成**待确认** bootstrap 候选，最新角色状态不自动回填为开篇状态；`decision=opening` 写 `commit.manifest.initial_binding_id`，`chapter` 转该章普通待确认提案，拒绝不写状态；新增作者侧 `GET /api/novel/state/backfill`、`POST /api/novel/state/backfill/{step,confirm}`、`POST /api/novel/state/backfill/bootstrap/{plan,decide}`（写入口模型侧 403；章节/作品归属校验 404；确认前不写任何正式状态）；`PUT /api/novel/state/temporal` 启用响应新增 `migration`（登记后状态）与首次启用 `enable_scope`。无新表 | 插件工具 / 端点面不变；未开启 `temporal_enabled` 的作品零写入、零行为变化；验证见 `tests/temporal/14-backfill-migration.test.mjs`（8 断言）与 `tests/temporal/15-backfill-http.test.mjs`（30 断言） |
| 1.20.0 | 2026-10-02 | **附加式（审计修复轮）**：① 装配的**通道能力**——`GET /api/novel/context` 与 `GET /api/ai_context` 新增可选 `tools`（`tools=0` = 本通道无工具，如直连 `/api/ai/*`），被裁剪层的截断提示语改为如实写「当前没有查回路径」而不是指示模型调用它调不到的工具；该参数进装配缓存键（后缀 `|notools`），**不给参数时缓存键与响应逐字节同 1.19.0**。② 整次采纳的**并发基线**——`POST /api/novel/adopt` 的 `expected` 新增 `updated_at`（与既有 `expected.content_hash` 互补，二者取一即可表达「本次采纳基于哪一版正文」），不一致 → 409 整体回滚；响应 `adopt` 新增 `content_hash_before` / `content_hash_after`（附加字段）。③ **模型侧写入边界收紧**——`POST /api/novel/events` 与 `PUT /api/story_memory` 在模型通道（`X-Novel-Agent` 或 capability token）下**一律落提案**，不再接受插件自报 `proposed=false`（响应新增 `forced_proposal`）；`POST /api/novel/foreshadows/:id/status` 新增一次性作者审批 op **`foreshadow_status`**（精确绑定 `event_id` + `status`；作者通道行为不变，响应新增 `agent_approved`）。④ **写入一致性**——通用 CRUD 的 `chapters` 写入（POST/PUT）改为单事务（正文 + revision/pending 同生共死，与 `server.js` 既有注释的声称一致）；新增 `kind='auto'` 的编辑器自动快照（节流 90s、独立保留 20 份）；通用 CRUD 上请求体超限按 **413** 返回（此前被降级成 400）。⑤ **影响分析报告**新增 additive 字段 `coverage.in_scope` / `truncated` / `truncated_at_chapter` / `not_revalidated` 与 `totals.skipped_by_limit` / `in_scope` / `truncated`（`skipped_by_coverage` 语义修正为「被覆盖策略排除的章数」，不再恒为 0）。⑥ **新增端点** `POST|GET /api/novel/story_state/contract`（与既有 `/api/novel/state/contract` 同实现；此前该前缀下子路径被守卫吞掉、恒 404），`PUT /api/novel/story_state` 在未给 `enabled` 字段时不再把开关改成 `false`（局部更新语义）。无新表 | 插件工具面不变（仍 26 个）；未开启对应开关的作品零行为变化；`tools` 缺省、`expected.content_hash` 路径、作者通道写入的响应形状均与 1.19.0 一致；验证见 `scripts/ci-offline-checks.mjs`（50/50）、`api-test-suite.mjs`（191/195，4 项脚本主动 SKIP）、`frontend-test.mjs`（ALL PASS）与 `tests/temporal/12-context-temporal.test.mjs` 新增的 C1b 契约回归断言 |
| 1.21.0 | 2026-10-06 | **附加式（章节蓝图生命周期）**：蓝图从「一章一列 `chapters.blueprint_json`、覆盖式写入」改为**每章最多两份**的可追溯历史——新表 `chapter_blueprints`（`chapter_id` / `work_id` / `blueprint_json` / `target_words` / 时间戳；`BLUEPRINT_HISTORY_LIMIT=2`，第 3 次保存丢最旧），`chapters.blueprint_json` 语义收窄为「最新那一份」的**镜像**（上下文装配的 `blueprint` 层、`GET /api/search` 的章节索引、一致性核对读取路径逐字节不变；镜像更新**不推进** `updated_at`，避免编辑器乐观锁凭空 409）。`PUT /api/novel/chapter_blueprint` 请求体与返回字段不变（只追加 `blueprint_id` / `saved_count` / `limit`），保存改走同一条「插入 → 裁剪到两份 → 写镜像」的事务原语；剧情沙盘采纳（`POST /api/novel/branch/candidates/:id/adopt`）同样走它，不再直接改列（否则是绕过上限的旁路）。新增作者侧 `GET /api/novel/chapter_blueprints?chapter_id=`（列表，最新在前）与 `DELETE /api/novel/chapter_blueprints`（带 `blueprint_id` 删一条、不带则整章；返回删除后列表真值并收敛镜像）。**蓝图生命周期收紧**：正文**由 AI 写回本章**时（`POST /api/novel/chapter_save` / `POST /api/novel/adopt`，与正文同一事务）整章蓝图记录与镜像一并清空；编辑器手动 / 自动保存（`PUT /api/chapters/:id`）与历史版本恢复**不触发**。`GET /api/harness/recoverable` 与 `GET /api/harness/recovered` 新增 additive 字段 `is_blueprint`（按过程头或 ≥2 个蓝图专有字段名判定，历史遗留行也认），使蓝图轮产出不再被当成可应用的成文结果 | 插件工具面与插件端点白名单不变（仍 26 工具 / 75 条声明）；旧端点 / 字段 / 预算 / 层序 / 默认 route 未变；正文为空且蓝图仍在用的章节行为不变（启动时把存量 `blueprint_json` 幂等种入新表）；验证见 `.verify-post/probe-blueprints.mjs`（真实库副本 21 项 API 断言）、`harness-plugins/novel-writing/test/smoke.mjs`（39 组）、`frontend-test.mjs`（含新增 P-BP-1…P-BP-7） |
| 1.15.0 | 2026-09-30 | **附加式 + 全下游复核（T3）**：根事实确认后把根章之后的**全部**章节保守送入隐性因果复核（依赖图只用于解释与排序，不排除）；复核在新工作线状态下执行（章前=根章后+已复核候选累积），正文仍成立→保留原 revision、新增验证来源绑定（原生成来源不可变），不成立→conflict，不能判断→needs_review，跨不过冲突→后文 blocked（仍做初筛）；新增作者侧 `GET /api/novel/state/impact`（运行/报告只读）与 `POST /api/novel/state/impact`（作者显式复核/刷新；模型侧 403）；确认后自动触发 analyze 运行（跟随 auto_analysis 开关）。**不生成任何后文修订稿**（writer 调用为 0；修订只由 T4 作者按钮授权）；运行与逐章断点落 `story_repair_runs`/`story_repair_steps`；无新表 | 旧端点/字段/预算/层序/默认生成路径均未变；未开启 `temporal_enabled` 的作品零写入；未开启自动分析的作品不自动触发复核 |
| 1.14.0 | 2026-09-30 | **附加式 + 保存接线**：T2「保存后自动提取与作者批量确认」——所有正文写入口（编辑器自动/手动保存、AI 写回、整次采纳、历史版本恢复、导入、示例安装、AI 生成、带正文新建章节）统一接入不可变修订 + pending 提案；新增作者侧 `GET /api/novel/state/proposal-groups`、`POST /api/novel/state/proposal-groups/:id/apply`、`POST /api/novel/state/analyze`、`POST /api/novel/state/correct`（写为作者动作，模型侧 403）；自动分析（无模型记 not_run）只挂候选事件，正式状态仍须作者确认/更正；重复保存与仅格式变化不重复分析。插件工具/端点面不变，无新表 | 旧端点/字段/预算/层序/默认生成路径均未变；未开启 `temporal_enabled` 的作品零写入（保存语义与 1.13.0 一致） |

**1.1.0 的"不做"清单（对照质量红线）**

- 不把新层强加给既有作品：`story_state_config.enabled` 默认 `0`，未开启时层不存在、不进 `excluded`、不计入下限，`story_state` 字段恒为 `null`
- 不因"更规范"改预算：`TOTAL_BUDGET`、各层 cap、`FLEX_ORDER`、`floor(settings)=18173` 逐值不变
- 不因"统一"改路由：默认直连/慢通道选择不变（见 §8）
- 不改旧表结构、不动旧数据：10 张新表 + 14 个索引 + 3 个条件唯一索引，全部新增

## 14. 1.1.0 新增宿主能力：确定性故事状态（PHASE 1–14）

这一节是**能力地图**，不是对插件实现的承诺：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 作品开关（门控总闸） | `story_state_config`（默认 0） | `GET/PUT /api/novel/story_state`、`novel_state` |
| 时间线（相对日/可见性/未来泄漏/顺序倒置） | `ai/story-state/timeline.mjs` | `GET /api/novel/state/timeline` |
| 知识边界（三档 scope × 四态） | `knowledge.mjs` + `character_knowledge` | `GET /api/novel/state/knowledge`、`POST /api/novel/state/validate` |
| 实体与别名（合并/拆分/改名预案） | `entities.mjs` + `story_entities` / `story_entity_aliases` | `GET /api/novel/state/entities` |
| 正典事实与冲突分级（五级，白名单自动可修） | `canon.mjs` + `story_facts` | `POST /api/novel/state/validate` |
| 伏笔九态派生（不改宿主 `foreshadow_status`） | `foreshadow.mjs` | `GET /api/novel/state/foreshadows` |
| 章节契约（11 字段组，`unknown` 一等公民） | `contract.mjs` + `chapter_contracts` | `GET/PUT /api/novel/state/contract`、`novel_contract` |
| 写前预检 | `preflight.mjs` | `POST /api/novel/state/preflight`、`novel_preflight` |
| 成文后校验 | `store.mjs` + `story_validations` | `POST /api/novel/state/validate`、`novel_validate` |
| 提案-审核-应用-回滚（单事务、陈旧检查、不删行） | `proposal.mjs` + `story_state_proposals` / `story_snapshots` | `POST /api/novel/state/proposals*`、`snapshot`、`rollback` |
| 事实清单（含 id，供 supersede / merge / split 指认） | `store.mjs` + `story_facts` | `GET /api/novel/state/facts` |
| 章序口径（**内部 0 基下标**，展示一律 +1） | `timeline.mjs` 的 `ordinal()` | 各端点/上下文层的人读文字 |
| 18 相位流程状态机（映射回宿主作业状态） | `state-machine.mjs` | 提案/快照记录里的 `phase`；宿主作业状态词不变（§2） |
| 注入防护（DATA 围栏 + 11 条模式，**只记录不拦截**） | `injection.mjs` | 预检/校验结果里的 `injection` |
| 上下文分层（6 条优先级带 + `story_state` 子块） | `semantic-context.mjs` + `layers.mjs` | `context_manifest` 的 `story_state` 层 |
| 风格质量指标（描述性，**不驱动改写**） | `style-quality.mjs` | `POST /api/novel/state/quality` |
| 内核门面与版本 | `ai/story-state/index.mjs`（`STORY_STATE_VERSION`） | 提案/校验响应里的 `kernel_version` |

**回滚语义（可逆性承诺）**：回滚**不删任何行**——新增的行标 `superseded`，改过的行改回取值；回滚前自动留 `pre-rellback` 快照。

---

## 15. 1.6.0 新增宿主能力：门控编辑规则（R07）

这一节同样是**能力地图**，不是对插件实现的承诺：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 规则资产与版本（三档编辑 / 7 条保护规则 / 7 项能力 / 7 个题材档） | `ai/editing/rules.mjs`（`EDITING_RULE_VERSION`、`ruleHash`） | `GET /api/novel/editing`、`GET /api/novel/editing/rules?task=`、清单 `edit_rules` 层的 `version`/`hash` |
| 请求侧规则块（门控层，默认关闭） | `layers.mjs` 的 `edit_rules` 层 + `server.js` 的门控构建块 | `context_manifest.edit_rules`；关闭时 `manifest` / `excluded` 里都没有它 |
| 确定性编辑扫描（**不调用模型**） | `ai/editing/scan.mjs`（`scanEditing`） | `POST /api/novel/editing/scan` |
| 能力白名单解析（未知能力不静默生效） | `resolveEditingSelection()` → `invalid[]` | `GET/PUT /api/novel/editing` 响应 |
| 模型侧只读边界（模型不能改自己的规则） | `server.js` 的 `X-Novel-Agent` 判定 | `PUT /api/novel/editing` → `403` |

**门控与预算**：`edit_rules` 与 `story_state` 一样**默认关闭**（`app_settings.edit_rules_enabled` 缺省即关）。关闭时：层不存在、不进 `manifest`、不进 `excluded`、不计入 `floor()`；打开后规则块（≤ 2400 字）进入 `assembled`，并在运行时上下文贡献记录（R05）里留下 `version` / `block_id` / `hash`，用于回答"这次精修按的是哪一版规则"。

**规则来源**：规则文本是本项目**自写**的编辑规则资产（不是第三方作品的提示词），只以版本化常量保存；第三方引用与致谢见 `THIRD-PARTY-NOTICES.md` §2.1。

**界面侧（不改契约）**：同版把旧「SillyTavern 兼容」帮助页改名为「创作上下文」，并在首页新增「借鉴与致谢」页（来源 / 许可证 / 引用提交可点击核对）——纯前端视图，不新增端点、不改变上下文预算。

---

## 16. 1.7.0 新增宿主能力：作者样文 / 文风档案 / 三级作者意图（R09）

这一节同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 样文仓库（单篇 ≤20000 字 / ≤20 篇 / 总量 ≤200000 字；启用与停用独立） | `author_samples` 表 + `ai/style/store.mjs` | `GET/POST/PUT/DELETE /api/novel/style/samples` |
| 文风档案（句长变化/对白占比/叙述人称/标点/段落/修辞/情绪/章尾习惯 + 每项**计算口径**） | `ai/style/author-profile.mjs`（`analyzeStyle`、`STYLE_PROFILE_VERSION`） | `GET/POST /api/novel/style/profile`（响应里的 `notes` 即口径表） |
| 档案过期判据（样文增删改 / 版本变化 → `stale`，不沿用旧数字） | `isProfileStale` + 样文集合 hash | `GET /api/novel/style/profile` 的 `stale`；装配层元信息 `author_intent.profile_stale` |
| 语义分析如实标注（**当前未跑模型**：`semantic_status: not_run`，不冒充模型结论） | `style_profiles.semantic_json` / `semantic_status` | `GET /api/novel/style/profile` 的 `semantic_status` |
| 三级意图（长期方向 / 当前阶段重点 / 本章意图；可标硬约束） | `author_intents` 表（`UNIQUE(work_id, chapter_id, tier)`） | `GET/PUT/DELETE /api/novel/author_intent` |
| 冲突呈现（本章/阶段带否定语义、可能静默取消长期硬约束 → 报冲突，**不自动取舍**） | `mergeIntents().conflicts`，随请求进入意图块 | `GET /api/novel/author_intent` 的 `merged.conflicts`；装配层 `author_intent.conflicts`；界面「需要你裁决」 |
| 请求侧风格证据（门控层，默认关闭） | `layers.mjs` 的 `author_intent` 层 + `server.js` 门控构建块 | `context_manifest.author_intent`；没有数据时 `manifest` / `excluded` 里都没有它 |
| 数据边界（样文/意图**不进**正典事实、事件账本、角色知识、工具授权） | 写入路径只落 3 张作者侧表；装配只进 `author_intent` 层 | 隔离测试 `.p1-baseline/test-author-style.mjs` 的 D2/D3/D6 |
---

## 17. 1.8.0 新增宿主能力：披露派生视图（R10）

这一节同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 九档披露分层（作者真相 / 作者计划 / 撤回 / 角色信念 / 窗口关闭 / 未来 / 尚未披露 / 角色私有 / 读者已披露） | `ai/story-state/disclosure.mjs`（`deriveDisclosure`、`DISCLOSURE_RULES`） | `GET /api/novel/state/disclosure?work_id=&chapter_id=&character_id=&scene=` |
| 角色时点知识边界（已知 / 未知 / 疑似 / 错误信念 / 未定 + 可执行 id；「未定」不冒充结论） | 同上（复用 `knowledgeOf` / `learnedByCursor`） | 同一端点的 `characters[]`；`novel_state` 的 `status=disclosure` |
| 口径（时间窗口 / 场景 / 读者已披露 / 作者计划 / 角色私有 / 未定判据） | `DISCLOSURE_RULES`（机器可读常量） | 端点响应 `rules` |
| 视图指纹（章序 + 时点 + 每事实档位窗口 + 每角色可执行集合的确定性 hash） | `disclosureFingerprint()`（`disclosure-<16hex>`） | 端点响应 `fingerprint` |
| 无缓存、每次重算（正文 / 提案 / 快照 / 回滚 / 章序变化后旧指纹一律作废） | 端点内现算，不落库 | 改章正文后 `fingerprint` 变化（测试 B9 / B12 / B13） |
| 时点必填（不能笼统说「读者知道」） | 端点校验 | 缺 `chapter_id` → `400`；跨作品章节 → `404` |

---

## 18. 1.9.0 新增宿主能力：剧情分支沙盘（R11）

这一节同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 2—5 个候选方向（核心行动 / 冲突选择 / 人物选择 / 剧情节拍 / 可能后果 / 关系伏笔 / 风险 / 必要铺垫 / 与作者意图关系） | `ai/branch/sandbox.mjs`（`validateCandidateShape`、`SANDBOX_LIMITS`）+ `ai/branch/store.mjs` | `POST /api/novel/branch/sandboxes`、`POST /api/novel/branch/candidates`；界面「剧情分支沙盘」卡片 |
| 「不同」的机械判据（仅改措辞 / 同义表达不算多候选；核心行动规范化 + 相似度阈值 0.7） | `normalizeActionKey` / `actionSimilarity` / `checkDistinctness` / `checkDistinctAgainst` | 提交响应的 `distinctness` 报告；整批重复 → 409（一个都不写） |
| 角色知识边界（既有角色的行动理由只能引用该角色**当前可行动**的事实 id / 已知键 / 明确说明；新角色需显式 `new_character`） | `validateKnowledgeConstraints`（复用披露派生视图的 `actionable_ids` / `known`） | 提交响应 `knowledge[]`（`checked` / `has_unverified` / `has_violations`）；违规 422 |
| 未来计划不得冒充已发生（`consequences.certainty=established` 不得引用作者计划 / 未披露 / 已撤回 / 未定条目） | 同上 | 违规 422，原因逐条列出 |
| 候选依赖基线（故事状态 / 正文 / 契约 / 作者意图 / 披露指纹 → `sandbox-<16hex>`）与来源（沙盘与候选都记 `created_by` = author / agent） | `buildSandboxDeps` / `isSandboxStale` / `store.mjs` 的 `created_by` 列 | 沙盘与候选的 `deps.hash` 与 `created_by`；列表 / 单条视图的 `stale_now` + `stale_changed` |
| 列表 / 查看 / 九维比较（只列差异不打分）/ 取消 / 重启恢复（只补未完成槽位，不重跑） | `compareCandidates` / `COMPARE_DIMENSIONS` / `POST /api/novel/branch/sandboxes/:id/cancel 与 .../reopen` | `GET /api/novel/branch/sandboxes`、`GET /api/novel/branch/candidates`、`POST /api/novel/branch/compare` |
| 采纳 = 作者动作：只写章节蓝图（1.21.0 起走 `chapter_blueprints` 历史表「每章最多两份」，`chapters.blueprint_json` 为最新一份的镜像）+ 可选契约建议（`apply_contract:true`）；正文 / 正典事实 / 事件 / 角色知识 / 状态一律不动 | `buildAdoptionPlan` + `POST /api/novel/branch/candidates/:id/adopt`（模型侧 403） | `adopted_json` 记录来源；`boundary.never_touched` 清单 |
| stale 强制复核（基线变了：旧候选可读，重新采纳须 `recheck:true` 或重新生成；不能往旧基线的沙盘里混新候选） | 采纳 / 追加入口内现算（无缓存） | `stale_now` 为真时 `adopt` → 409；`recheck:true` → 200 并记录 |
| 候选不是本书事实（未采纳前不进正文 / `story_facts` / `story_events` / `character_knowledge` / 上下文层 / 记忆同步；进入 DSH 会话历史 ≠ 获准） | 只写 `branch_sandboxes` / `branch_candidates` 两张表 | 隔离测试 `.p1-baseline/test-branch-sandbox.mjs`（含只读 SQLite 直接核对与装配层阴性对照） |
| 模型侧工具面（只提候选与读回） | `novel_branch`（open / submit / list / view / compare） | `harness-plugins/novel-writing/novel-tools.mjs`；`verify-plugin-tools.mjs` 核对工具与端点声明一致 |

---

## 19. 1.10.0 新增宿主能力：导入安全边界与导入后重建（R12）

这一节同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 不可信导入的安全判据（纯函数、单点定义；zip 读取器与 server 共用同一实现，避免两处漂移） | `ai/import/guard.mjs`（`IMPORT_GUARD_VERSION`、`IMPORT_LIMITS`、`IMPORT_RULES`） | `GET /api/import/guard`；`POST /api/import` 响应的 `guard`（`guard_version` / `format` / `bytes|chars` / `chapters`） |
| 归档路径与压缩边界（绝对路径 / `..` 穿越 / symlink / 深度 ≤16 / 条目 ≤2000 / 单条目 ≤128MB / 整包 ≤256MB / 压缩比 ≤200 / 只接受 stored 与 deflate） | `normalizeArchiveName` / `resolveArchivePath` / `assertArchiveEntry` + `zip-reader.mjs` | `POST /api/import`：畸形归档 → 400，且不产生半导入状态 |
| 严格文本解码（非法编码安全失败：不猜编码、不把替换字符写进正文） | `decodeTextStrict` / `assertImportText` / `assertChapters` | 同上；`GET /api/import/guard` 的 `rules.encoding` |
| 传输层上限一致（请求体上限 36MB ≥ 24MiB 文件 base64 后的 32MiB；超限时先排空请求体再回 413） | `server.js` 的 `MAX_BODY_BYTES` / `drainRequestBody` / `MAX_DRAIN_BYTES` | 超限请求得到明确的 413（而不是连接被重置） |
| 分批规划（每批 ≤6 章且 ≤12000 字符；整本书绝不作一次请求；批数 ≤4000） | `ai/import/rebuild.mjs`（`planBatches`、`REBUILD_LIMITS`） | `POST /api/import/rebuild/plan`、`GET /api/import/rebuild/status` |
| 批次基线（章节源指纹 / 抽取器版本 / schema 版本 / 模型路由与思考档位 / 结果 hash） | `chapterSourceHash` / `sourceHashOf` / `normalizeRoute` / `batchBaselineHash` / `resultHashOf` | 状态响应里的 `baseline_hash` / `result_hash` / `counts`（复用 / 过期 / 待跑） |
| 恢复判据（只复用基线一致的完成批次；正文 / 抽取器 / schema / 路由变化即 `stale`，不无条件复用旧结果） | `compareBatches` | `GET /api/import/rebuild/status` 的 `state` 与 `reason` |
| 结果 schema 与证据要求（九类对象；quote 必须能在该章原文定位；任一项不过整批拒绝；≤3 次有限重试） | `validateExtraction` / `extractionToProposals`（`REBUILD_RULES`） | `POST /api/import/rebuild/record` 的 `errors` / `stats`；状态端点回传 `rules` / `limits` |
| 候选不覆盖作者状态（抽取先落候选草稿；未确认不进正文 / 正典事实 / 事件 / 角色知识 / 长期记忆） | `import_rebuild_batches` 的候选草稿 + 既有提案设施 | 只读 SQLite 核对与装配层阴性对照：`.p1-baseline/test-import-rebuild.mjs` |
| 作者确认 = 按批原子应用（一个批次一个短事务：登记提案 + 批量应用；避免逐条应用把后一条判 stale；拒绝/失败整批回滚，不留半套） | `ai/story-state/store.mjs` 的 `applyProposalsBatch` + `StoryState.transaction` | `POST /api/import/rebuild/confirm`（模型侧 403） |
| 进度 / 取消 / 断点续跑（不重跑已完成章节；空批只登记完成） | `import_rebuild_runs` / `import_rebuild_batches` + `RebuildStore.progressOf` | `GET /api/import/rebuild/status` 的 `progress`；`POST /api/import/rebuild/cancel` |
| 零计费可验证（宿主不调用任何模型，抽取由调用方按批执行） | `handleImportRebuildRoute` 内无模型调用 | 全链路离线测试；界面提供「复制提示词给 dsh」 |
| 运行时贡献记录（只读口径，R05） | `ai/context/contributions.mjs` + `server.js` | `GET /api/novel/context/contributions?work_id=&chapter_id=`（来源 id / 版本 hash / 长度 / 去重标识 / 使用或省略原因；不记完整正文与密钥） |

---

## 20. 1.11.0 新增宿主能力：共享写作资料库（library）

这一节同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 共享资料根注册表（唯一来源；跨作品共享，与作品记忆子树**物理隔离**） | `ai/library/library-roots.mjs`（`SHARED_LIBRARY_ROOT` = `viking://user/default/resources/novel-studio-library`、`LIBRARY_ROOTS`、`libraryRelOf`、`isLibraryUri`） | `GET /api/novel/library/status` 的 `root` |
| 资料形状闸门（恰两层 `<分类>/<slug>.md`；**任意层级** `.`/`_` 前缀拒绝；只收 `.md`） | `checkLibraryShape` | 省略归因 `library_root` / `library_bad_path` / `library_reserved` / `library_bad_shape` |
| 资料**永不 canon**（只证明「在注册根内」；canon 记 `reference`、kind 记 `参考资料`） | `ai/openviking/recall-meta.mjs` 的资料分支（`filterRecallItems` 的 `allowLibrary` 口径） | 资料层条目；跨层条目归因 `library_out_of_scope` / `not_library_item` |
| 门控上下文层 `library`（`kind=cond`、`cap=1200`、标题「参考资料（非本书事实）」，排在 `recall` 之后；**默认关闭**；零命中不插占位层） | `ai/context/layers.mjs` + `server.js` 装配点 + `openviking-sync.js` 的 `getLibraryRecall` | 上下文清单里 `library` 层的有无；`status.enabled` 与 `library_enabled:<workId>` |
| 检索窗口冻结（top-4、阈值 0.40、单条 300 字、`readContent` 前 30 行按行计、微缓存 30s/256） | `LIBRARY_RECALL`（`ai/library/library-recall.mjs`）；find 多取 `overscan=4` 条后**先过滤、再截断**（OV 给目录生成的 `.abstract.md`/`.overview.md` 分数常高于正文，必须先拦下且不挤占名额） | 层内条目文本与相关度；`novel_library` 读回 |
| 资料格式约定（不用 front matter；首行 `# 主题` + 一句话结论；`##` 分块；入库 `<分类>/<slug>.md`） | `ai/library/library-doc.mjs`（`normalizeLibraryText`、`libraryDocStats`、`slugifyLibraryName`） | `POST /api/novel/library/import` 的计划（字数 / 预估块数 / 告警，**不含正文**） |
| 导入链安全边界（白名单 `.md`/`.txt`、单文件 ≤2MB、单批 ≤500 篇、隐藏与忽略目录不深入、不跟随符号链接、严格 UTF-8 安全失败、**默认 dry-run**） | `ai/library/library-ingest.mjs`（`LIBRARY_INGEST`、`scanLibraryDir`、`planLibraryImport`） | `GET /api/novel/library/status` 的 `ingest`；`POST .../import`（计划）→ `POST .../import/confirm`（写入） |
| 登记表与删除策略（`library_docs` 表、uri 唯一 upsert；默认只标 `marked_missing`；作者 `?confirm=1` 才删记忆库文件与登记行；OV 不可用时 409 并保留登记行） | `db.js` + `ai/library/store.mjs` | `status.summary` / `status.docs`；`DELETE /api/novel/library/doc/:id` |
| 索引时间可见（异步索引不假装即时：写后约 30 秒内可召回） | `server.js` 导入确认链（`ov_indexed_at:library`） | `status.index.last_indexed_at`；confirm 响应的 `index` |
| 模型侧查回（被预算裁掉的原文按 id + 行窗口读回；只读） | `harness-plugins/novel-writing/novel-tools.mjs` 的 `novel_library`（`action=search|read`） | `GET /api/novel/library/search|doc`（模型侧可用） |
| 作者动作边界（开关 / 导入 / 导入确认 / 删除 = 作者界面专用，模型侧一律 403） | `server.js` 的 library 段（`isAgentRequest`） | 模型侧 403；`.p1-baseline/test-library-import.mjs` A2 / E1 / F2。作者界面入口（P4）：侧栏「📎 资料库」页（列表 / 检索 / 导入两段式 / 读原文 / 按作品开关 / 标记缺失与确认删除）；前端断言 `frontend-test.mjs` LIB-1…LIB-11b |
| 总闸语义（`NOVELSTUDIO_OV_DISABLED=1`：资料链整体消失、无报错；dry-run 仍可本地扫描；confirm 409 零写入；search 走关键词兜底；**即便开着资料开关，装配里也没有 `library` 层**） | `ovEffectiveEnabled()` + 端点分支 | `.p1-baseline/test-library-import.mjs` G 段（G4）；真机 `verify-library-realmachine` 的 `ov_disabled_smoke`（`library_recall.status=disabled`、`assembled_has_label=false`、HTTP 200） |

**真机证据（2026-09-28，真实 OpenViking v0.4.21 + 隔离实例；零计费）**

- `.p1-baseline/verify-library-realmachine.mjs` → **18/18**（机读证据 `.p1-baseline/verify-library-realmachine.result.json`）：写前 fail-closed（资料根必须为空）→ 只写共享资料根 3 篇 → 命中预览 → 装配出现资料层 → `readContent` 按行取回（前 30 行窗口外的内容不出现）→ 单条 ≤300 字 → 删除后回读失败、根零残留；全程不动作品子树（作品/章节用 SQL 直插，不触发 `syncWorkFull`）。
- `.p1-baseline/verify-library-identity.mjs` → **4/4**：`library_enabled=0` 的作品 assembled + manifest 与接入前**逐字节一致**（1091 / 1081 / 1014 / 1071 字；11/11/8/11 层）。
- `.p1-baseline/test-ov-recall-boundary.mjs` → **54/54**（含资料根用例：形状拒绝 / 伴随文件拦下 / 跨层互拒 / rebuild 拒绝资料根；HTTP 门控 F1–F6、F3b）。
- `.p1-baseline/test-library-import.mjs` → **34/34**（隔离实例 + OV stub，零计费：扫描 / 计划 / 开关 / dry-run→confirm / 幂等 / 查回 / 删除 / 总闸关闭）。

**边界与"不做"（对照质量红线）**

- 不给任何作品默认开开关：`library_enabled:<workId>` 缺省即关闭；未开启作品与接入前逐字节一致（有基线可证）。
- 不放宽既有 fail-closed：资料只认注册表 + 形状闸门；`recall` 层与 `library` 层互不混层。
- `rebuild` / `planRebuild` 对资料根**显式拒绝**（`library_scope`）：全量重建永远不会把共享资料当作品投影删除。
- 导入目录只读作者显式传入的路径；测试与真机验证都写隔离实例 / OV stub，绝不写作者真实记忆库与 `data/`。

---

## 21. 1.12.0 新增宿主能力：方向驱动检索与索引层化（A–E）

同样是**能力地图**：插件只能通过 §7 的工具/端点使用它们，不得依赖宿主内部文件路径。

| 能力 | 宿主实现 | 可观测入口 |
|---|---|---|
| 写作方向 `direction`（规范化/哈希/缓存键/外部版本串的**唯一口径**；≤400 码点；纯检索数据、不解析指令、不改变正典查询） | `ai/direction.mjs`（`normalizeDirection` / `directionHashOf` / `contextCacheKeyOf` / `contextExternalVersionStringOf`） | `GET /api/novel/context?...&direction=` 与 `GET /api/ai_context?...&direction=`；响应 `retrieval_stats.direction` |
| 资料召回阶段 `library_recall_phase`（`default`=原行为 / `defer`=不查资料库、不写缓存、不插占位 / `direction`=优先用方向构造查询，方向为空安全回退 default） | `openviking-sync.js` 的 `getLibraryRecall` | 响应 `library_recall.status=deferred`；`defer` 时 `retrieval_stats.library_recall.searches=0` |
| 资料召回专用查询构造（与正典语义召回分离、可分别测试；未传方向时与旧查询逐字节同源） | `openviking-sync.js` 的 `buildLibraryRecallQuery`（`buildRecallParts` 同源） | 资料层文本与 `library_recall.query`（审计，不进模型输入） |
| **D：知识库专用候选索引**（每篇一条轻量记录；词法候选只做发现与查询扩展，语义阈值 0.40 / top-4 / 300 字 / 1200 字一律不放宽；索引查询超时 ≤1s 降级；写失败不阻断导入） | `ai/library/library-index.mjs` + `db.js`（`library_index` + FTS5 `library_index_fts`，bigram 预分词 + `unicode61`） | `GET /api/novel/library/index`（enabled/version/schema/entries/fts）；`PUT .../index/enabled`、`POST .../index/rebuild`（作者动作，模型侧 403）；`library_recall.index_assist` 审计摘要 |
| **E：小说资产索引层**（结构化/精确查询先定位后读取；词法=名称/别名；语义仍只走 OpenViking） | `ai/novel-index/store.mjs` + `db.js`（12 张 `novel_index_*`） | `GET /api/novel/novel_index?work_id=`（enabled/version/schema/tiers）；`PUT /api/novel/novel_index`、`POST /api/novel/novel_index/rebuild`（作者动作） |
| **E4：确定性检索计划**（词典 + 别名表子串匹配，无模型参与；可序列化/可校验；并发 ≤4 且**全部汇总后**才交给装配；计划失败回退既有读取方式） | `ai/novel-index/plan.mjs`（`buildRetrievalPlan` / `validateRetrievalPlan` / `executeRetrievalPlan` / `planAndExecute`） | `buildNovelContext` 的 additive 字段 `retrieval_plan`（plan_id/status/匹配标志/资产计数/耗时；**不是**新上下文层） |
| 两份计数的结构分离（验收口径：**资料召回次数 ≠ 索引查询次数**，禁止合并成「调用次数」；**索引查询次数 = 本次装配实际发生的次数**：资料召回微缓存命中记 `searches=0`，计划缓存命中记 `cached=1` 且不重复计入 `by_index`） | `ai/retrieval-stats.mjs` + `buildNovelContext` 的累加器 | 响应 `retrieval_stats.library_recall.searches` 与 `retrieval_stats.index_queries.total`（两组独立字段） |
| 缓存失效判据扩展（集成点①）：外部版本串 = `ov:<索引时间>|li:<资料索引版本>|ls:<资料索引 schema>|ni:<作品索引版本>|ns:<作品索引 schema>`；方向进缓存键的是**哈希** | `server.js` 的 `contextCache.externalVersionOf` + `ai/direction.mjs` | 索引重建 / schema 升级 / 开关变化后同一请求得到新 `context_id`；`frontend-test.mjs` C1/C3 用例 |
| 装配纪律（集成点②）：计划查询先 `await` 全部汇总、结果只用于「取哪些资产 id」与审计；**不再并行直塞上下文**，也不作为新层进入模型输入 | `server.js` 装配点（`buildNovelContext`）+ `plan.mjs` 注释与结构 | 索引结果不在 `assembled` 中出现（阴性断言）；`retrieval_plan.note` 明示「不改变既有层内容」 |
| 默认关闭与回退 | `library_index_enabled=0` / `novel_index_enabled=0`（app_settings） | 两个 GET 状态端点；关闭时 `index_queries.total=0` 且 assembled/manifest/context_id 与 1.11.0 逐字节一致（`.p1-baseline/test-direction-retrieval.mjs` 离线基线用例） |

**边界与「不做」（对照质量红线）**

- 不新增方向规划模型、不新增 AI 候选裁决、不新增第二套向量库或付费服务；索引维护零 LLM、零付费请求。
- 索引只用于候选定位与查询优化：候选清单、`keywords`、`summary`、`tags`、分数解释默认不进入模型输入（`queryCandidates` 不返回正文与关键词）。
- 方向不改变角色/世界观/事件/伏笔/红线/正典语义召回/审批状态；资料与索引结果永远是 `reference`，不写正典。
- E1（角色/事件/伏笔）已接入检索计划执行与审计；E2（世界/关系/地点/剧情线）建结构与查询接口；E3（物品/章节/风格/知识）仅预留。**装配层本轮不改写既有层内容**（E5 优先保证「不增加 assembled、不遗漏正典」），「替代全量读取」按梯队后续推进——报告口径以此为准。
