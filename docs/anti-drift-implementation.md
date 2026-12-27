# Anti-drift 实施说明（2026-11-26）

> 对象：Novel Studio `Experimental-Version-v1.0`，本地 HEAD `cac8f068`，`package.json` 1.2.7，Node v24.19.0。
> 入口提示词：`DSH_AGENT_Novel_Studio_Anti_Drift.md`（本轮按当前工作树复核后执行，未改分支、未升级依赖）。
> 本文写的是**真实接线**：说明每一处改在哪个函数、为什么必须改在那儿、兼容边界在哪。
> 参考规格（可执行、不参与生产）在 `.anti-drift-reference/examples/`，测试与退出码见
> [anti-drift-test-report.md](anti-drift-test-report.md)。

## 一、目标与非目标

**目标**：让「约束遗漏、核验缺失、记忆错误覆盖、版本错配、状态半提交」不能**静默**发生。
**非目标**：不承诺"消除模型幻觉"，不承诺"百章无矛盾"，不改 DSH 内核，不改既有默认开关，
不新增 npm 依赖，不引入构建步骤，不碰作者私有 `data/`。

## 二、问题与证据（改造前）

| # | 现象 | 真实入口 | 为什么危险 |
|---|---|---|---|
| P0-1 | 连续性守卫不可用/抛异常时返回 `ok:true` + `skipped_reason` | `server.js: ocbAutopilotContinuityCheck`；`engine.mjs: #runGates` | 关键检查没做成，章节照样过门禁进正典；步骤记录还把 `skipped_reason` 丢掉 |
| P0-2 | `extractJson(...) \|\| {}` 把非法/截断的状态提案当成"没有新状态" | `engine.mjs: #runChapter` 的 `STATE_PROPOSALS` | 模型换了协议或输出被截断，事实就不入账，且没有任何痕迹 |
| P0-3 | 单章记忆用 `summary` 采纳，`saveStoryMemory` 直接覆盖全书摘要 | `server.js: ocbAutopilotProposeMemory` → `settleProposalsInTx` | 第 N 章入账会把前 N-1 章的事实从长期记忆里挤掉 |
| P0-4 | 提案先 settle（事务 A）、正文后 commit（事务 B） | `engine.mjs` 的 `STATE_PROPOSALS` → `COMMIT` | 中间崩溃 → 正典说发生了、正文里却没有；下一章按正典继续写 |
| P0-5 | 质检 `judge` 接受 `pass + 非空 issues`；缺 `coverage` 也能通过 | `public/app.js: verifyAIDraft` 的内联 `judge` | 质量门看起来在跑，实际可以静默放行 |
| P1-1 | 上下文完整性 FAIL 只记录后继续；外层 `slice(0,26000)` | `engine.mjs` + 三个 prompt builder | 硬约束可能在三处（层 cap / 收敛 / slice）任何一处被切掉 |
| P1-2 | `story_state` 的契约块挂在层尾，被 cap 2400 从头截断 | `ai/story-state/temporal/context-provider.mjs` | 打开时态引擎后，本章契约可能整块不在上下文里 |
| P1-3 | 修稿提示不含完整约束与蓝图；正文被 `slice(0,30000)` | `engine.mjs: buildRepairPrompt` / `buildProposalPrompt` | "只修前 3 万字"却声称整章已修；模型会把已成立的设定改回去 |
| P1-4 | `checkContract` 的 required beat 用子串匹配 | `ai/story-state/contract.mjs` | 「还没有完成检测」含「完成检测」→ 被算成已发生 |
| P2 | 界面/日志/恢复没有统一解释 unknown/stale/pending | `public/one-click-book-view.js` | 作者看不出"这一章的连续性检查到底做了没有" |

## 三、实际改动

### 3.1 新增模块（纯函数，零依赖）

| 文件 | 作用 | 关键导出 |
|---|---|---|
| `ai/context/mandatory.mjs` | 从权威状态构造必达条目，并校验"逐条完整送达" | `buildMandatoryItems` / `buildMandatoryBlock` / `verifyMandatoryDelivery` / `preflightMandatory` |
| `ai/quality/strict-report.mjs` | 三态严格判据（服务端） | `judgeLegacyQualityReport` / `normalizeLegacyGate` / `gatePresentation` / `assertCommitGate` / `validateModelReport` |
| `public/quality-strict.js` | 同一套判据的浏览器版（UMD，无构建） | `NovelQualityStrict.judgeLegacyQualityReport` 等 |
| `ai/one-click-book/autopilot/commit.mjs` | 正文/状态/游标/回执同事务编排（不碰 SQL） | `commitChapterAtomically` / `commitDigest` |
| `ai/one-click-book/autopilot/schema.mjs` | 追加 `ocb_commits`（提交回执） | `AUTOPILOT_TABLE_NAMES` |

### 3.2 真实接线点

| 位置 | 改了什么 |
|---|---|
| `server.js: ocbAutopilotContinuityCheck` | 返回 `status: pass/fail/unknown` + 完整 `skipped_reason`；不可用/异常一律 unknown |
| `server.js: ocbAutopilotChapterMeta` | 增加 `content_sha256`（提交时 CAS 的依据） |
| `server.js: ocbAutopilotBuildContext` | 装配后附 `mandatory = {items, oversized, overflow, contract_hash, contract_status}`；**只用 `status='active'` 的契约**（旧契约置 superseded 后不再当硬约束，但状态会记进步骤） |
| `server.js: ocbAutopilotProposeMemory` | 只写 `delta`（增量），不再写 `summary` |
| `server.js: ocbAutopilotCommitChapter` | 改为 `commitChapterAtomically` + 同步适配器：`withTx / loadReceipt / saveReceipt / readChapterHead / validateGates / authorizeProposals / writeChapter / applyProposals / advanceCursor / afterCommit`；门禁在服务端复核（正文哈希 + 必需检查齐备 + 连续性 pass + 质量 pass 或仅风格例外）；授权从**持久化 consent** 重读，不采信调用方布尔值 |
| `engine.mjs: parseProposalOutput` | 非法 JSON / 类型错 / 未声明字段 / 字段缺失 → `STATE_PROPOSAL_INVALID`；只有 `{"events":[],"memory":""}` 是合法空结果 |
| `engine.mjs: normalizeContinuityGate` | `ok:true` 不再等于 pass；只有显式 `status:'pass'` 才通过 |
| `engine.mjs: #runChapter` | 连续性 unknown → `CONTINUITY_CHECK_UNKNOWN`（BLOCKED，保留草稿）；连续性 fail 而质检漏判 → 在 `#runGates` 里提升为 `CONTINUITY_CRITICAL` 走同一条有界修复（避免走到提交端才被拒）；必达条目在**每次付费调用前**逐条校验；容器级超限（区块/条数/单条）在调用前停；提案只产生不进账，授权子集随提交命令一起入账 |
| `engine.mjs: buildBlueprintPrompt / buildProsePrompt / buildRepairPrompt` | 必达区块放在被裁剪上下文**之前**；修稿带冻结蓝图与完整原正文（超 30000 字即 `REPAIR_INPUT_TOO_LONG`，不静默截断） |
| `engine.mjs: buildProposalPrompt` | `memory` 明确要求"增量"，不写全书摘要 |
| `ai/story-state/contract.mjs` | `occurrenceOf` 区分 occurred / negated / planned / recalled；required_beats / required_events / acceptance_checks 使用它 |
| `public/app.js: verifyAIDraft` | `judge` 委托给 `NovelQualityStrict`；模块缺失时显式 `STRICT_JUDGE_MODULE_MISSING`（unknown），不再内联放行 |
| `public/index.html` | 在 `app.js` 之前加载 `/quality-strict.js` |
| `public/one-click-book-view.js` | 新增「门禁与提交证据」卡：连续性/质量/红线/必达/提案/回执六行，状态来自服务端步骤记录 |

### 3.3 状态与证据契约

- 门禁三态：`pass`（真实执行且齐备）/ `fail`（有证据的冲突）/ `unknown`（超时、异常、缺覆盖、判断不了）。
  只有 `pass` 允许自动提交；`unknown` 保留草稿、本章停下、不启动下一章。
- 提交回执 `ocb_commits`：`key`（`run:chapter`）唯一；同 key 同 digest → 回放；同 key 不同 digest → 冲突。
  同时保存 `text_sha256`（审核正文）与 `stored_html_sha256`（实际入库 HTML），并映射回既有
  `ocb_steps.COMMIT` 的 `output_hash` / `detail.stored_sha256`（导出链依赖它，不能只加新名字）。

## 四、兼容边界

1. **既有字段不改名**：`STATE_PROPOSALS` 步骤仍写 `proposals/refs/auto_committed`（`auto_committed`
   现在如实为 `false`，真正的入账记录在 `COMMIT` 回执里）；`COMMIT` 步骤保留 `sha256/stored_sha256/quality_ok`。
2. **旧报告不会被改写**：`docs/` 下的历史报告描述的是当时代码，本轮不改写。
3. **默认开关不变**：`auto_commit_*` 仍默认关闭；未授权时提案留在 pending，正文照旧提交（既有语义）。
4. **不新增依赖、不加构建步骤**：`public/quality-strict.js` 是经典脚本（UMD），与其它 `public/*.js` 同序加载。
5. **记账口径不变**：调用次数/预算/未知费用仍按 `ocb_usage`；本轮不改变计费逻辑。
6. **字符预算口径不变**：仍是 UTF-16 码元，不引入"字符÷常数=token"的伪精确换算。

## 五、迁移

- 唯一 schema 变更：新增表 `ocb_commits`（`CREATE TABLE IF NOT EXISTS`，纯追加，幂等）。
  入口仍是 `ai/one-click-book/autopilot/schema.mjs` 的 `ensureAutopilotSchema`（`db.js` 与离线测试共用同一份 DDL）。
- 旧作品/旧运行：没有回执的历史运行不受影响；重跑同一章会新建回执（key 为 `run:chapter`）。
  旧作品里"未核验"的章节**不会**被批量改成已验证——它们没有 `ocb_commits` 行，界面显示"尚未完成核验"。
- 回执与既有 `ocb_steps` 是**追加关系**，不替换步骤断点；恢复仍按 `ocb_steps` 跳过已完成阶段。

## 六、回退

1. 代码：删除本组新增文件（见 `.p1-baseline/verify-phase-map.mjs` 的 `AD` 阶段清单），
   撤掉 `server.js` 的四个 ocb 适配改动、`engine.mjs` 的必达/三态/提交命令、`public/app.js` 的 judge 接线
   与 `index.html` 的那一行 script。
2. 数据库：`ocb_commits` 可以保留（只是没人再写）；要清掉就 `DROP TABLE ocb_commits`（只有这一张新表，
   不会影响作品正文、版本历史、提案与步骤）。
3. 演练：迁移与回退先在**临时复制库**上跑（本轮在 `:memory:` 与隔离临时库上验证，未碰作者真实库）。

## 七、已知限制

- 语义核验仍依赖模型：结构判据只能证明"报告指向这段正文且结论自洽"，不能证明模型判断为真。
- `occurrenceOf` 是确定性启发式：极端句式（"不得不"、"沉没"里的"没"）可能误判；
  纪律是"宁可判不成立"，并且条目可写 `allow_any_modality: true` 退出收紧。
- 必达条目上限（单条 600 / 区块 12000 / 40 条）是工程保护，不是产品承诺；超限会停，需要作者拆条目。
  "置顶世界观条目超长"不阻断（降级为标题+首句并记录），"本章契约条目超长"阻断——两者严格度不同，
  因为前者是资料，后者是本章承诺。
- 回执里的 `detail.cas = not_provided` 表示调用方没给期望正文指纹（离线夹具/旧调用方）。
  生产路径由 `ocbAutopilotChapterMeta.content_sha256` 提供，正常应为 `checked`。
- 章节游标按**已提交章数** `+1` 并做 CAS（`expected_cursor`），不是"计划章序"：
  前面几章按授权跳过时，章序会大于已提交章数，用章序会把进度顶高。
- 恢复有两条专门路径（D9/D10 覆盖）：提交成功但 `COMMIT` 步骤缺失 → 按回执回填；
  提案步骤已完成但提交失败 → 从步骤明细恢复已授权引用，仍与正文同事务入账。

## 八、与历史经验库的对照（2026-11-26 复查 OpenViking）

动手前后各检索了一次 `viking://~/memories/experiences/`，把可能命中本子系统的历史教训逐条对到代码上。
**结论：其中 2 条在本轮改造后仍会 fail-open，已当场修掉**；其余要么已在更早的轮次修过，要么不适用。

| 历史经验 | 与本项目的关系 | 复查结论（证据） |
|---|---|---|
| `安全状态读取失败被当成空导致fail-open` | 读不出 ≠ 里面没有 | **修掉 2 处**：① 契约 JSON 损坏时 `readContract` 的 safeParse 会退化成 `{}`（status 仍 active）→ 现按原始文本自判，损坏即 `CONTRACT_JSON_CORRUPT`，引擎 `MANDATORY_BUILD_FAILED` 停下；② `ctx.mandatory` 缺失被当成"零约束"→ 现 `MANDATORY_NOT_PROVIDED` 停下 |
| `空对象默认值被误判为有效数据` | `{}` 恒为真 | 同上第 ② 条：缺失与"空清单"必须区分（宿主必须显式给 `{items:[],…}`） |
| `关键词回退把否定句当成正例` | 子串命中 ≠ 语义成立 | 已在 `contract.mjs: occurrenceOf` 落地：否定/计划/转述不算"已发生"（D6）；结构化 `match`/`keywords` 仍优先于切分启发式 |
| `重启恢复漏掉预算记录导致上限失效` | 恢复后配额回满 | **不适用**：预算读 `ocb_usage`（DB），`#callPaid` 每次现算 `usageSummary`，没有进程内配额对象 |
| `成书服务重启恢复` / `阻塞运行重试续跑` | 重启后状态机/单循环 | 服务启动 `autopilot.recover()` 只恢复活动态，`PAUSED`/`BLOCKED` 等人重试（`server.js` 启动段）；D9/D10 补了"提交后崩溃"与"提案已抽取但提交失败"两条恢复路径 |
| `旧运行锁释放` / `新一轮启动与作品锁释放` | 同作品互斥 | 锁是 `ocb_runs.active_work_id` + 部分唯一索引；`BLOCKED` 仍占锁是**设计如此**（历史经验也是走 cancel 接口释放），未改 |
| `测试替身比真实实现更宽松导致假绿` | 假依赖掩盖契约 | 引擎的假 `commitChapter` 确实比真实宿主宽松，所以**提交契约另由** D7（真 SQLite）与 HTTP 端到端（真 server.js）覆盖；本轮的假依赖只用于"引擎编排"层 |
| `一键成书长跑稳定性测试` | 以 DB/接口为证据 | 本轮所有结论都以退出码 + 步骤/回执表为准；那次瞬时 79/1 已在测试报告里如实标注为未复现的环境性失败 |
| `并发跑共享全局审计的套件导致假红` | 跨进程共享资源改变判定输入 | 与本轮观察到的那次瞬时失败同族（该套件会起子进程/占端口）；处置一致：**分开跑 + 稳定树复跑**，不改断言 |
| `推理token吃满max_tokens导致JSON截断与空正文` / `生成截断检出与重发` | 结构阶段被思考吃光 | 更早轮次已修（结构阶段 `reasoningEffort:'off'` + 预算留足 + `finish_reason=length` 重发），本轮未回退 |
| `解析失败把结构化产物降级成正文交付` | 降级成"看似成功" | 蓝图 `BLUEPRINT_INVALID/EMPTY`、状态提案 `STATE_PROPOSAL_INVALID/TOO_LARGE` 均 fail-closed；仅"每章复审"按设计非阻断（它不改变正文） |
| `作者明确口径已写进文档却未当硬约束` | 文档里的裁决要当验收项 | 本轮"关键检查缺失必须 UNKNOWN、不得自动提交"直接来自提示词文档，已全部落成阻断（D1/D1b/D2/D4），没有为了跑通而放宽 |

- 真实模型的长篇质量、成本与耗时**本轮未评测**（零计费原则，仅用假 provider 与离线夹具）。

## 九、2026-12-07 独立复审修复轮

> 对象：同一工作树（HEAD `cac8f06` / v1.2.7）。只修复审确认的问题，不提交、不改 schema、不加依赖。
> 逐项结论与证据见 `docs/anti-drift-test-report.md` 的最终版；本节只写**行为变了什么**。

### 9.1 上下文 / 必达

- **手工路径 fail-closed**：`buildNovelContext` 构造 `mandatory` 层前调用
  `mandatoryDeliveryProblems(built, block)`；区块超限 / 条目超量 / blocking 单条超长 / blocking 空条目
  任一命中 → **409 `MANDATORY_CONTEXT_INCOMPLETE`**，不再"截前 12,000 字继续生成"。
- **损坏契约不再 fail-open**：active 契约的原始 JSON 损坏时，`readContract` 的 safeParse 会折成 `{}`；
  新增顶层 `contractJsonCorruptOf`（OCB 与手工路径共用），手工路径直接 409，OCB 继续
  `MANDATORY_BUILD_FAILED`——"读不出来"不再等于"0 条必达"。
- **OCB 去重**：`ocbAutopilotBuildContext` 传 `omitMandatoryLayer: true`；宿主不再造 mandatory 层，
  引擎的三份 prompt 各只有一份必达区块（旧实现同一份约束最多发两遍）。
- **story_state 头部优先**：时态 provider 把 `【本章契约】` 放到状态头部之后、其它状态段之前；
  非时态 `storyStateLayerOf` 在超过 maxChars 时把契约摘到层头（正常长度保持原带序）；
  手工路径把人物弧块 prepend 到层文本最前。层 cap 从头部截断时，关键块不再整块消失。
- **视角如实降级**：时态引擎未启用时，`perspective=character` 降级为 `author`（写 warn + envelope
  如实标 author），不再"声称按角色知识过滤、实际没有"。

### 9.2 OpenViking 同步

- **删除不再丢失**：章节删除立即 `safeRemove` 一次，并登记 tombstone；合并同步结束、且在途写
  被 `gate.drain` 排空之后，再删一次。`syncWorkFull` 只遍历现存行，因此必须有这一步。
- **非章节删除同样不被复活**：`syncChange`（terms / characters / world_entries / relations 等
  单文件防抖路径）开头也 `await gate.drain(workId)`，旧快照的全量写结束后再按当前 DB 写/删；
  否则已删的设定/角色/世界观会被在途全量写重新写回。
- **差量写**：`syncWorkFull` 全部走 `writeIfChanged`（含 meta）；未变更文件不写、不触发语义抽取；
  返回 `wrote/skipped/failed`，`failed === 0` 才算成功。
- **退出冲刷**：`flushDebouncedSync` 清 `chapterTimer` 并排空 `dirtyWorkIds`；`onExit` await 它
  （15s 上限），最后 15 秒的章节同步不再丢。
- **哈希失效**：`safeRemove` 清对应 URI 指纹（递归按前缀清）；删除后同内容重建会真的重写。

### 9.3 一键成书 / 修稿闸

- **状态提案 item 级校验**：`parseProposalOutput` 拒绝空对象 / 空 summary / 非字符串 summary /
  非法 foreshadow_status，不再由 `proposeEvents` 的 `continue` 静默吞掉；未知 kind（如 `foreach`）
  归一为 `event` 并通过 `kind_fixes` 落账本/warning 留痕（非静默，summary 原样入账）。
- **覆盖模式恢复**：提交回执检查移到 `overwrite_existing_content` 判断之前；有回执即回填 COMMIT，
  覆盖授权只影响"没有回执时是否重新生成"。
- **回执契约版本**：`contract_revision` 取 `mandatory.contract_hash`，同时写进 COMMIT step detail。
- **复验回执竞态 + 自证边界**：前端 `await` 回执上报（10s 超时）；合并遇 409
  `REVISION_NOT_VERIFIED` 时，**只有** `pending.verifiedContentHash === gate.candidateHash`
  （这一版候选确实复验过）才按本次正文补发回执并重试一次；旧审稿/补丁路径没有复验结论，
  继续 409，不能由前端自己发合格证。不新增绕过服务端闸门的开关。
- **风格例外双向集合**：`styleExceptionCovers` 要求 declared 与当前阻断码**完全相等**
  （子集、旧码、非 style 阻断都拒绝）。
- **惯性词配置化**：共享默认词表删除作品专有人名；作品特有词从 `run.plan.style.tic_words` 读取，
  三个 prompt 与判据使用同一份词表。

### 9.4 门禁 / 仓库

- `verify-phase-map` 的 R 阶段不再把 `.verify-enh/` 本机证据写进 evidence；新测试
  `.p1-baseline/test-openviking-sync.mjs` 由 D8 阶段认领。
- CI 离线步骤设 `NOVELSTUDIO_CI_RETRY=0`：首轮失败就是红；重跑只留给本地开发，且打印首轮失败 tail。
- 真实库哨兵同时检查 `novel.db` / `-wal` / `-shm`。
- `start-novel-studio.cmd` 不再强制 `NOVELSTUDIO_OV_DISABLED=1`（与 `npm start` 一致；要禁用就取消注释）。
- `docs/host-contract.v1.json` 的 `frozen_at` 更新为 1.23.0 的实际冻结日 `2026-12-06`。
- **提交边界（P1-06）**：全部意图文件已 stage（223 项），未提交；用 `git checkout-index` 物化
  干净索引树，启动 READY 200（42 迁移）。干净树完整套件 78/81，3 条为 quality-auditor 插件
  安装前提（N7），产品路径与新增测试全部通过。
