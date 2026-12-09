# .p1-baseline —— P1 上下文契约：冻结、基线与压力数据

本目录是 **P1 阶段（冻结上下文契约 + 建基线 + 建压力数据）** 的证据与工具目录。
配套文档是 `docs/context-contract.md`（契约本体）。P1 收尾时应把可复用的工具固化进
测试套件，并清理本目录中的临时实例数据。

## 一、交付物

| 文件 | 作用 |
|---|---|
| `context-floor.mjs` | 契约的**机读规格** + 各模式可执行下限自动核算（零依赖、无需服务） |
| `capture-baseline.mjs` | 对隔离实例抓取各路径装配结果，落 JSON 基线 + 逐层剖面 |
| `compare-baseline.mjs` | **P2** 基线对照器：逐字节比较两套基线的 `assembled`，定位首个差异；`--ignore-notice` 可把「只差截断提示语」与「正文真的变了」区分开（提示语前缀从层规格派生，不手写正则） |
| `verify-invariants.mjs` | **P2** 契约不变量校验器：I1/I2/I3/I7 + 输出 I4 工作清单 |
| `verify-p3-unified.mjs` | **P2** 主成文路径统一验证：`ai_context` 与 `novel/context` 必须逐字节相同 |
| `verify-retrieval.mjs` | **P3** I4 端到端实测：逐个被裁层实际调用查回端点，不看声明 |
| `verify-retrieval-map.mjs` | **I4 的静态保证**（零成本、不碰网络与数据库）：每层都有查回声明、可截断层真有查回路径、工具名真的存在、无陈旧声明——补上「端到端那条是数据相关」的洞 |
| `verify-layer-constants.mjs` | **层规格常量的单点来源**（零成本）：拦住在别处重写 `entityCap` / continuation 上限的字面量（它们曾有三份拷贝），并核对规格自洽 |
| `verify-plugin-tools.mjs` | **P3** 工具面验证：mock ctx 真正加载插件，列出注册的工具并与 plugin.json 对照 |
| `verify-ai-branches.mjs` | **P4** AI 全分支核对表：清点所有模型/强度取值，报出绕过 `ai/policy.mjs` 的字面量 |
| `verify-all.mjs` | **一键验收**：把上面这些验证跑一遍并输出汇总表。区分「未通过」与「跳过」——缺活实例/外部仓库的检查标 SKIP，不伪装成通过。**默认不跑任何会花钱的检查**（见 §六）。语法检查的文件清单**从实际源码派生**（不是手写枚举），并带「代表性文件必须在内」的护栏 |
| `test-assembler.mjs` | **装配器单元测试**：覆盖基线跑不到的边界——溢出分支、无查回路径的提示、收敛只动弹性层、预算核算自洽；门控层（M1）开满 4 层时 full/settings 下限 ≤ 预算、单开 `story_state` 不越顶、未启用门控时输出与改动前逐字节相同、在场时先压门控层且不压穿 floor（76 项） |
| `verify-harness-gate.mjs` | **并发闸门验证**（会真的建 harness 任务，默认拒绝运行）：四道闸——授权 / 429 响应体文案 / 跑后审计真实调用 / 黑洞连接证明；含 `--preflight` 零成本预检 |
| `test-gate-assert.mjs` | **闸门断言的离线阴性对照**（零成本）：给每条断言喂「应该失败」的输入，含上游 429 与闸门 429 的区分、环境错配、预检穿透 |
| `gate-env.mjs` | **隔离环境一键搭建**：黑洞 LLM 端点 + 隔离实例（六项隔离变量）+ marker 登记；`--stop` 收工 |
| `blackhole.mjs` | 「黑洞」LLM 端点：接受连接、记录首字节、**永不响应**。既让作业占得住槽，又让隔离可自证 |
| `fake-llm.mjs` | 「假 LLM」端点：**会真的应答**的零成本替身，本地两条线路——OpenAI 形状 `POST /v1/chat/completions`（本仓直连通道）与 **Messages 形状 `POST /v1/messages`**（dsh 0.1.7 的 `llm-deepseek` 走它，官方根 `https://api.deepseek.com/anthropic`）。默认只记元信息不落 prompt 原文（要原文须显式 `--dump`）；`hits[]` 给**每条**请求留痕（ts/method/path/handled/reason，含 404/405），用来分开「走错端点」与「没连上」——只记认得的聊天请求时这两件事在日志里长得一样。默认只回正文；显式 `--tool-call '{"name":…,"arguments":{…}}'` 后可回**一轮**工具调用（两条线路都支持），判据只有一条：**请求里已经带了工具结果 → 回正文，否则 → 回工具调用**——于是「模型 → 工具 → 模型」的最小循环可以零成本复现（见 `probe-harness-tool-loop.mjs`）。它不做多步工具链规划，也不校验工具参数的业务语义 |
| `probe-harness-tool-loop.mjs` | 「模型 → 工具 → 模型」循环的零计费证据（需 `NOVELSTUDIO_ALLOW_HARNESS_SPAWN=1`）：自设假端点让"模型"第一轮调用 `glob`，然后断言 ① 端点收到 ≥2 条请求 ② 第一条是工具轮 ③ 第二条**带回了工具结果** ④ 任务用罐头正文收尾 ⑤ 工具结果里确实出现被请求的文件（识破"被策略拒绝也照常回灌一条 tool_result"这种假通过）。实测 7/7、约 11s |
| `probe-cold-start.mjs` | 把「每任务冷启动」拆成**进程启动 → 首个模型请求到达**（端点侧时间戳）与其余部分，对照 tsx 现场转译 / 预构建产物 / harness.js 实际选择的生产路径三条。测不到时用 `hits` 说清原因（2026-09-25 实测：生产路径冷启动均值 4.4s、样本 4.29–4.55s；预构建产物比 tsx 现场转译省 ≈2.2s） |
| `test-harness-env.mjs` | **dsh 子进程环境契约**单测（零成本）：钉住「任务必须回连发起它的实例，不得回落写死的 3737」 |
| `test-edit-distance.mjs` | **编辑距离**离线单测（零成本，30 项）：精确/近似/空串/单字符/对称性/三角不等式/归一 |
| `test-model-switch-gate.mjs` | **模型切换互斥语义**离线单测（零成本，30 项）：闸门真值表、互斥真的不交错、失败不卡队列、**排队计数不泄漏**（D4）——它决定实际吞吐是 1 还是 2 |
| `verify-model-slot.mjs` | **「等待模型槽位」可观测性的端到端验收**（会真的建 2 个 harness 任务，默认拒绝运行）：先做三方接线检查（后端回字段 ≠ 作者看得见），再在黑洞端点实例上断言"第二个作业必须显示 waiting"，跑完由 `audit-llm-calls` 复核零计费 |
| `verify-main-instance.mjs` | **主实例重启后的对照检查**（只读、零计费、不建任何 AI 任务）：对着活实例核 D4 字段、下发的 `app.js` 是否含排队提示、真实库作品清单是否仍可读——**"代码提交了" ≠ "实例生效了"** |
| `verify-phase-map.mjs` | **阶段 → 改动面 → 回滚**映射的核对器（零成本）：拿真实改动集对账，出现「没归属的改动」即失败；`docs/phase-map.md` 由它生成，防止清单腐烂 |
| `verify-memory-hint.mjs` | **长期记忆压缩提示是否真进上下文**（离线读基线 / 活实例自发现两模式）：层按 cap 从头部截断，提示挂在末尾会被自己截掉——这条把它钉住 |
| `compare-memory-hint.mjs` | **刻画式基线对照**：要求两套基线的差异**恰好**是「压缩提示从末尾挪到开头」（含代价量化），比"看起来一样"更强 |
| `verify-eval-metric.mjs` | **编辑距离测量点端到端**（需活实例；不触发 harness，零费用）：采纳→保存→回填、幂等、无采纳不测量 |
| `audit-llm-calls.mjs` | **真实调用审计**（只读）：从 dsh 会话转录数出「何时、用哪个模型、真的发了多少请求」，兼作套件总闸。2026-09-25 起有**归属第二层**：凡「拿到模型文本」的会话必须被一条本地假端点自证解释掉（回环端点 / 实收请求数 ≥ 转录请求数 / 转录正文等于罐头正文 / 时段重叠），归属不了仍判红；`--self-test` 8 条（含 5 条阴性对照） |
| `read-dsh-session.mjs` | 解析单条 dsh 会话转录（多帧 zstd）；用于「这次任务到底有没有真的调模型」的取证 |
| `census.mjs` | 现场普查：进程 ↔ 端口 ↔ 数据目录 ↔ 日志 一次对齐，避免打错实例 |
| `probe-live.mjs` | 只读探测活实例身份（作品清单判定数据目录、策略快照） |
| `diff-log-noise.mjs` | 证明真实库「一行未失」：app_logs 差集方向归因（副本多 ≠ 真实库少） |
| `survey.mjs` | 数据库体检：作品/章节规模、OpenViking 索引状态 |
| `schema-dump.mjs` | 打印关键表列定义（构造压测数据用） |
| `make-stress.mjs` | 压力数据生成器（可复现、确定性伪随机） |
| `probe-*.mjs` | 语义召回缺陷的定位工具（见 §三） |
| `baselines/` `baselines-stress/` | P1 基线（真实 / 压力） |
| `baselines-p2*` | P2 重抓结果，用于与 P1 逐字节对照 |
| `baselines-pre-hint` / `baselines-post-hint` / `baselines-real-post-hint` | 自审 F6（压缩提示挪位）的**前后对照证据**：修复前/后各一套，用于刻画差异与做阴性对照 |
| `baselines-pre-const` / `baselines-post-const`（及 `-real-` 两份） | 自审 F8（层规格常量单点化）的**惰性证据**：重构前后各一套，逐字节一致证明改动没有改变任何输出 |
| `data/` | 真实库的**副本**（三件套 + checkpoint），供隔离实例使用 |
| `stress-data/` | 副本 + 压力作品的独立库 |

### 一之二、D8 及之后新增的工具（2026-09-16 起）

上表是 P1–P6 的常驻工具；D8（不足清单修复）与之后的几轮又加了一批。**它们都默认零成本**，
其中"会 spawn dsh"的几条带自设授权闸（见 §六）。

| 文件 | 作用 |
|---|---|
| `test-recall-gap.mjs` | **D8-#5** 召回层不可用时**不得静默消失**：缺口判据真值表 + 变异体阴性对照（"永远静默"必须被抓）+ 三处接线同源 |
| `test-sync-gate.mjs` | **D8-#6** 建/删作品的**同步竞态**：阴性对照是摘掉闸门后**真的复现**"删除之后继续写满" |
| `test-context-cache.mjs` | **D8-#7** 缓存按**外部可观测状态**失效，而不是靠 120s TTL 猜；阴性对照命中陈旧的"召回为空" |
| `test-task-settings.mjs` / `exp-per-task-settings.mjs` | **D8-#2** 每任务独立 settings（吞吐 1→2）：补丁内容/参数顺序/回退接线 + 并发端到端实验 |
| `test-memory-compress-guard.mjs` | **D8-#3** 记忆压缩零损失护栏（别名变体 + 覆盖率下限；夹具坑有注释告诫） |
| `verify-auto-compress.mjs` | **D8-#3** 自动压缩开关：含「**不打开就不花钱**」的阴性对照（保存章节后作业数不变） |
| `verify-guard-on-real-output.mjs` | 用**已付费的真实产出**回归护栏改版（零成本二次利用，不重复花钱） |
| `quality-sentinel.mjs` | **D8-#8** 质量信号哨兵（客观指标；**只调端点不自己写 SQL**；带样本量闸：新增 <10 条拒绝下结论） |
| `blind-ab.mjs` | **D8-#8 后半** 人工盲测 A/B（三道闸；花钱需显式确认） |
| `verify-named-jobs.mjs` | **D8-#4** 命名任务并入作业设施：静态接线 + 活体三段（有进度/可取消/可落库） |
| `revert-matrix.mjs` | **D8-#1** 回滚矩阵（临时 worktree 里逐个 `git revert`，自带阴性对照）；默认只跑 `--self-test` |
| `d7-purge-orphans.mjs` / `probe-d7-and-cast.mjs` | **D7** 孤儿记忆目录清理（默认干跑、令牌确认、删前后对活目录逐文件哈希） |
| `install-novel-home.mjs` | **决策 B** 写作任务专用 `DSH_HOME` 的迁移器（默认干跑；源 home 逐文件哈希核对未变） |
| `probe-ov-indexed-at.mjs` | D8-#7 的补证探针：确认外部信号 `ov_indexed_at` 在真实库里确实有值 |
| `probe-entity-variants.mjs` | 实体别名变体拆分的探针（真实库数据，零成本） |
| `check-utf8.mjs` | **编码类缺陷**定点检查：① 非法 UTF-8（git 按字节存，不会报错）；② **含非 ASCII 的 `.ps1` 必须带 UTF-8 BOM**——PS 5.1 把无 BOM 文件按 ANSI 读，中文会吞掉后续 ASCII 字节，脚本静默变成语法错误。`--self-test` 跑判据自身的阴性对照 |
| `test-agent-memory-guard.mjs` | **D8-#3 续（2026-09-18）**：**模型自压缩**也走同一零损失护栏——判据真值表（作者手改/delta/提案路径都不设闸）、变异体对照、跨模块字面量契约 |
| `compare-runtime-trees.mjs` / `extract-session-lines.mjs` / `scan-session-keywords.mjs` | 判定他人改法时用的会话导出分析工具（只读） |
| `diff-real-db.mjs` | 真实库"一行未失"的差集方向归因 |
| `probe-ov-find.mjs` / `probe-recall.mjs` / `probe-retrieval.mjs` | 检索链路的分步探针（`probe-*` 一族） |

### 一之三、主体 V2 新增的工具（2026-09-24/25）

| 文件 | 作用 |
|---|---|
| `test-context-manifest.mjs` | 上下文**清单 / 完整性 / 溯源 / 信封**的离线断言（44 条）：C1–C8 判据真值表 + 阴性对照（把判据改回旧行为必须被判红）+ 溯源与信封的形状约束 |
| `test-memory-compress-prompt.mjs` | 记忆压缩提示词的离线单测（20 条）：**最近几章的正文确实进了提示词**（含变异测试：缺正文时必须判失败）、预算上限、覆盖优先（108 章每章都还有自己那行）、模板外置后不得各写一份 |
| `verify-memory-compress-input.mjs` | 压缩输入的**前后对照**（只读数据库，零成本）：修前「最近章节尾部」恒为空 vs 修后带上的正文，逐作品报数 |
| `bench-context-build.mjs` | 上下文构建的**耗时基线**（热路径 vs 冷路径；冷路径用幂等写作废缓存）。只报数不下结论，判定看 p50/p95 |

### 一之四、创作内核增强各轮新增的工具（2026-09-27/28）

下面这批是 R01–R12 增强轮、落地后独立重审轮与共享资料库轮新增的（**全部零计费**；
需要活实例或真实 OV 的几条会在文件头写明前置）。括号里的记录值取自本轮验收证据，
改动后请以实际运行输出为准。

| 文件 | 作用 |
|---|---|
| `test-context-contributions.mjs` | **运行时上下文贡献记录**（R05）：来源 / 版本 hash / 长度 / 去重标识 / 使用或省略原因的结构可审计、来源感知去重、**默认行为不变**的对照（27/27） |
| `test-agent-write-boundary.mjs` | **模型侧写入边界**（R02）：非法 action / 组合 / 未知字段一律拒绝且零写入，含阴性对照（24/24） |
| `test-approval-boundary.mjs` | **作者审批执行边界**（R02）：未授权 / 过期 / 已消费 / 跨书 / 基线不符 / 事务失败一律拒写，含伪造审批的负向用例（50/50） |
| `test-adopt-atomic.mjs` | **整次采纳的原子性**（R03）：正文 + 提案 + 投影 outbox 同一事务；幂等键、冲突、回滚、重启后 outbox 恢复（36/36） |
| `test-ov-recall-boundary.mjs` | **召回来源边界**（R04 + L）：跨书 / 未来章 / 候选 / 布局不明 / 资料根形状一律拦下并可归因，含 rebuild 范围证明与资料根拒绝（54/54） |
| `test-editing-rules.mjs` | **编辑保护规则**（R07）：规则真的进请求、关闭即不进、题材门控、模型侧只读、确定性扫描不调用模型（45/45） |
| `test-author-style.mjs` | **作者样文 / 文风档案 / 三级意图**（R09）：上限、过期、证据预算、冲突呈现、模型侧只读、**样文不进事实**（52/52） |
| `test-disclosure.mjs` | **披露派生视图**（R10）：作者真相 / 读者披露 / 角色掌握分层、角色知识边界、时点重算、回滚与指纹（31/31） |
| `test-branch-sandbox.mjs` | **剧情分支沙盘**（R11）：候选形状与九维比较、知识边界、采纳只写蓝图、stale 强制复核、取消恢复（66/66） |
| `test-long-text.mjs` | **完整长篇处理**（R08）：分段计划 / 覆盖清单 / 断点续跑 / 越界拒绝 / 部分失败可恢复（58/58） |
| `test-import-guard.mjs` | **导入安全隔离**（R12）：TXT / MD / EPUB 基线不倒退 + 路径穿越 / symlink / 压缩炸弹 / 编码 / 上限安全失败 + 零半导入（30/30） |
| `test-import-rebuild.mjs` | **导入后重建**（R12）：分批规划 / 批次基线 / 断点续跑或重试 / 候选不落正式状态 / 确认按批原子（28/28） |
| `test-library-import.mjs` | **共享资料导入链**（L）：隔离实例 + OV stub 的扫描 / 计划 / 开关 / dry-run→confirm / 幂等 / 查回 / 删除 / 总闸关闭（34/34） |
| `test-migration-idempotent.mjs` | **迁移幂等与损坏库**：空库建表 / 重复启动不漂移不丢行 / 旧库只读指纹 / 损坏库响亮失败且不篡改原文件（13/13） |
| `verify-library-identity.mjs` | **未开启资料层的作品逐字节不变**（L）：`library_enabled=0` 时 assembled + manifest 与接入前一致（4/4）；对照基线 `library-identity-before.json` |
| `verify-library-realmachine.mjs` | **共享资料链真机验证**（L，需本机 OV 在线、不进 CI）：写前 fail-closed → 只写共享资料根 → 命中预览 → 装配出现资料层 → readContent 按行 → 删后根零残留（18/18）；结果留档 `verify-library-realmachine.result.json` |
| `probe-library-p0.mjs` | **P0 格式探针**（一次性，真实 OV + 临时文件）：write `wait:true` 阻塞时长、find 粒度、readContent 行语义、删除即时性；结果留档 `probe-library-p0.result.json` |
| `probe-live-capabilities.mjs` | **真实模型能力探针**（**会计费**，需显式授权与预算）：编辑 / 审稿 / 样文 / 推演 / 契约 / 抽取六类各做实质断言（记录值 7/7，≈¥0.0137） |

配套（在 `scripts/`，**不在本目录**）：

- `scripts/ci-offline-checks.mjs` —— CI 离线检查清单的**唯一来源**（53 条）；
  `node scripts/ci-offline-checks.mjs` 本地跑的就是 CI 跑的那一批，零计费；
- `scripts/ci-isolated-run.mjs` —— 起隔离实例 → 跑命令 → 关掉（跨平台 Node 代码，不用各平台各写一份 shell）。
  ⚠️ 2026-09-25 修：它此前**只把隔离变量给服务端、没给被跑的命令**，于是 `api-test-suite.mjs` 的封卷三条
  （I3ac/I3ad/I3ae）读的是另一个空目录、恒红。现在 `PORT` 与 `NOVELSTUDIO_DATA_DIR` 一并传给命令。

> 另：`audit-llm-calls.mjs`（「到底有没有花钱」的总闸）2026-09-25 起在缺 `zlib.zstdDecompressSync` 时
> **响亮失败**而不是静默报 0 —— 实测 Node 22.13 没有这个 API（22.15 才有），而静默报 0 会让总闸形同虚设。

> `verify-phase-map.mjs` 有两处 2026-09-18 的修复值得记一笔（都是"工具自身在说谎"）：
> ① 基线改为**候选 ref**（`main` → `origin/main`）——本地 `main` 被刻意删除后它会退回 HEAD，
> 而那个基线**系统性偏乐观**（把 shared 报成可独立回滚）；
> ② git 调用加 `-c core.quotePath=false`——否则**非 ASCII 路径**被八进制转义，
> 任何中文名文件都会被判成"没有归属"。

> 目录名的历史包袱：P2 起这里实际是「**上下文契约与验收工具**」的常驻目录，
> 不只是 P1 的基线。P2 的阶段报告在 `docs/p2-assembler-verification.md`。

### 一之五、反 AI 味各轮新增的工具（2026-10-02 / 10-08 第四、五批）

判据与探针的对应纪律：**每条判据都必须先在作者真实文本上跑过正例、负例与静默姿态**，
三类缺一不可 —— 只跑负例（"不报"）证明不了规则是活的，只跑正例会把漏报藏起来
（第五批正是靠"正例自己写错了"这条暴露了判据的漏洞）。下面四个探针**全部零计费**。

| 文件 | 作用 |
|---|---|
| `probe-story-shape-20261008.mjs` | **叙事结构判据**（第五批）：时间轴过密 / 同形流程复现 / 匿名群众反应 / 非转播镜头词。含**负例**（假设句、梦境、转播片段、具名群众反应必须不命中）与**静默姿态**（作者这一章够不到参考线时必须不报）；本次实测 **44 / 0** |
| `calibrate-story-shape-20261008.mjs` | **阈值校准探针**（第五批，**只打印不断言**）：每个阈值都必须有实测来源，不能先写一个数再声称它是"参考线"。**手动工具，不进 CI 批次** |
| `probe-fact-lock-20261008.mjs` | **修稿安全门禁的事实锁**（第四批）：同一实体两个编号 / 同一编号两个主人 / 有主人的编号被单点改名一律硬拦；含"底稿自带矛盾不拦"与"没有人物卡时判据静默"两类门禁姿态负例；实测 **25 / 0** |
| `probe-scan-round4-20261008.mjs` | **第四批确定性判据**：跨 ≥3 段整句重复 / 编号冲突 / 百分比合计偏离 / 转场桥；语料是作者复核稿里贴出的审稿前、审稿后片段，差异只在真正改动的那几处，因此能同时证明"正例会响"与"负例不响"；实测 **20 / 0** |
| `fixtures/ch1-juexingri-v{1,2}.txt` | 上面几个探针的共享语料：作者《第一章 觉醒日，我获得了D级天赋》**审稿前 / 审稿后两版正文**落盘 |

> ⚠️ `test-editing-rules.mjs` 的 HTTP 段**自起服务**，在本机受限文件策略下会 `spawn EPERM` ——
> 这与本轮改动无关（改动前同样跑不了）；受影响的"规则真的进请求"类断言需要在放宽策略后补跑，
> 或由 `scripts/ci-isolated-run.mjs` 在 CI 的隔离实例上跑。纯模块段（能力逐项 fixture、C0/C0b/C0c）不受影响。

## 二、隔离实例

真实库与主实例**全程未被触碰**。基线在副本上进行：

```powershell
# 真实数据基线（端口 3738）
$env:NOVELSTUDIO_DATA_DIR='.p1-baseline/data'; $env:PORT='3738'; node server.js
# 压力数据基线（端口 3739）
$env:NOVELSTUDIO_DATA_DIR='.p1-baseline/stress-data'; $env:PORT='3739'; node server.js
# 抓取
node .p1-baseline/capture-baseline.mjs --base http://127.0.0.1:3738 --db .p1-baseline/data/novel.db
```

**复制真实库必须带 WAL**：`data/` 当时有一个 3.2MB 未合并的 `novel.db-wal`，
只复制 `novel.db` 会丢掉里面的数据。三件套一起复制后再 `PRAGMA wal_checkpoint(TRUNCATE)`。

> ⚠️ **临时跑的隔离实例（`gate-env.mjs --data-dir` 或手动 `NOVELSTUDIO_DATA_DIR`）请沿用
> 已被忽略的目录名**（`gate-data/`、`stress-data/`、`data/`… 清单在 `.p1-baseline/.gitignore`）。
> 2026-09-22 复盘踩到：随手新造的名字（`api-isolated/`、`probe-data/`）没进忽略清单，
> `git status -uall` 把它们记成**未归属改动** → 阶段映射判红；`git add -A` 还有把隔离库
> （含 1.9MB WAL）提交进去的历史先例（见 `.gitignore` 里那条 gate-data 的教训）。
> **教训**：新工具/新跑法引入新目录时，先看它在不在忽略清单里，再决定目录名。

### ⚠️ 数据库隔离 ≠ 记忆库隔离（P3 发现）

OpenViking 记忆库按 `works.ov_uri` 寻址，而 **`ov_uri` 随数据库一起被复制**：

```
真实库 data/novel.db        → work#2 的 ov_uri = "2"
副本   .p1-baseline/data/   → work#2 的 ov_uri = "2"   ← 指向同一个记忆库目录
```

**从隔离实例触发任何全量同步，写的都是生产的记忆库**（`<工作区>/data/viking/...`）。
做隔离验证时务必避免调用 `syncWorkFull` / 让 `autoIndexExistingWorks` 跑起来；
需要真正的记忆库隔离时，得把副本里的 `works.ov_uri` 全部改写为独立前缀。

## 三、P1 发现（全部有实测证据）

### F1 · 每一层都超出自己的 cap（违反契约 I2）

压力数据下 **9 层同时超 cap**：大纲 2866>2800、长期记忆 2265>2200、语义召回 1463>1400、
最近事件 1861>1800、未闭合伏笔 1265>1200、本章蓝图 1563>1500、人物关系 855>800、
世界观 3067>3000、红线 4055>4000。

超出量恰好是那段「…（本层共 N 字，已按预算截断…）」提示语的长度——`server.js:1705`
把提示语拼在 `body.slice(0, cap)` **之后**，不计入 cap。**cap 不是硬上界。**

### F2 · 主成文路径的输入规模是受预算路径的 3 倍（违反契约 I6）

同一章（w16/c227）：

| 路径 | 角色卡 | 世界观 | 长期记忆 | 前文 | 合计 |
|---|---|---|---|---|---|
| P1 `/api/novel/context`（有预算） | 3558 | 3067 | 2265 | 809 | **24,738** |
| P3 `/api/ai_context`（**无预算**） | **37,088** | **27,270** | 9,000 | 800 | **≈74,000+** |

P3 是**实际写正文**的那条路径。26,000 的预算常量对它完全无效。

### F3 · 语义召回层对真实作品完全失效

`work#2`（用户在写的作品）的 `getSemanticRecall` 返回 `status=no-hits, hits=0`。
直接打 OpenViking 的 `find` 能看到原因——**前 5 条原始命中全部是记忆库自己的元数据文件**：

```
0.4446  world/.abstract.md
0.4438  chapters/.overview.md
0.4378  settings/.overview.md
0.4339  .overview.md
0.4315  characters/.overview.md
```

它们全部以 `.` 开头，被 `isRecallNoise`（`openviking-sync.js:486-492`）正确丢弃，
于是 `items` 为空 → 整层不存在。**真正的内容文件从未排进前 8。**
→ 这 1400 字的召回预算对该作品是**永久性空转**。

对照：压力作品 `work#16` 的命中是真实内容文件（`meta.md`、`chapters/*.md`，相关度 95-96%），
召回层正常工作。所以这是**数据相关**的失效，不是全局失效。

### F4 · 上下文缓存无 TTL，陈旧结果会被无限期复用

`CONTEXT_CACHE`（`server.js:174-194`）只按 `CONTEXT_DATA_VERSION` 失效，而该版本
**只在写操作时递增**（`touchWork`）——**没有时间维度**。

实证：抓基线时压力作品还在建索引，`getSemanticRecall` 返回 `no-hits`，整个 ctx 被缓存；
之后同一个请求持续返回 `no-hits`。**重启实例后**同一请求变成：

```
status=ok  hits=8  assembled=23275 → 24738   （召回层出现）
```

同一进程生命周期内，一次早于索引完成的装配结果会一直粘住。

### F5 · 收敛循环确实会被触发（弹性收缩路径已被覆盖）

- `w16/c227` continuation：前文衔接从 4009 被压到 **2455**（cap 4000）
- `w16` settings：大纲从 2866 被压到 **466**（一路压到最小档 400）
- `w16/c108` fragment：前文衔接 1655（cap 1600）

即：`FLEX_CAPS = [2400,1600,800,400]` 的逐档压缩真实生效。

### F6 · 真实数据下**从不**触发任何截断或收敛

真实库两部作品合计 5,196–9,210 字，全部层都远低于各自 cap，合计远低于 26,000。
**这就是「规模断言必须压测」的实证**：只看真实数据，F1/F2/F5 一个都发现不了。

### F7 · `ov_indexed_at` 与实际记忆库目录不一致

`work#9` 有 `ov_indexed_at:9 = 2026-09-13T11:50:47Z`，但 OpenViking 的
`novel-studio/` 下**没有名为 `9` 的目录**（work#2 的 `2` 存在）。
索引时间戳不能作为「数据真的在库里」的凭据。

## 四、复现

```powershell
node .p1-baseline/context-floor.mjs                                  # 可执行下限
node .p1-baseline/survey.mjs .p1-baseline/stress-data/novel.db       # 库体检 + 索引状态
node .p1-baseline/probe-recall-direct.mjs .p1-baseline/data 2 107    # 直接跑生产召回代码
node .p1-baseline/probe-recall-query.mjs .p1-baseline/data 2 107     # 看真实查询词与前 5 条命中
node .p1-baseline/probe-ov-recall-chain.mjs                          # find→读取→过滤 全链路
```

## 五、归属：这些发现由后续哪个阶段处理

| 发现 | 归属 | 处理方向 |
|---|---|---|
| F1 提示语溢出 cap | P2 | 提示语计入 cap；cap 成为硬上界（契约 I2） |
| F2 主成文路径无预算 | P2 | `aiContextBlock` 改走唯一装配器（契约 I6） |
| F3 召回层对真实作品失效 | P3 | 检索侧排除元数据文件（而不是检索后过滤），并复核 top-k 是否够用 |
| F4 上下文缓存无 TTL | P2 | 加时间维度或召回态失效（契约 I7 可观测） |
| F5 收敛可触发 | P2 | 保留行为，补「压到下限仍超限」的显式溢出标记（契约 I1） |
| F6 真实数据无截断 | — | 结论：**规模相关断言一律在 `stress-data` 上跑** |
| F7 索引状态不一致 | P3 | 索引状态与实际目录对账 |

## 六、成本纪律：会花钱的检查默认不跑（2026-09-15 事故后新增）

### 事故

作者曾把「`DEEPSEEK_BASE_URL` 指向死端口 = 零成本」当作既定事实，据此跑了多轮
「零成本」闸门验证。**审计发现这些运行真的产生了 LLM 调用**：
`~/.dsh/sessions/--C-Users-a1941-Desktop-DeepSeek-deepseek-harness--/` 下 19 个会话
同时含 `request/header` 与流式产出，提示词可直接归属到闸门测试
（`作业一`/`作业二`/`第三个作业`/长期记忆压缩）。其中一次跑了 15 次工具调用，
含 `mcp__openviking__write`，**写进了生产记忆库**。

三个根因：

1. **测试指向了不受控的实例**（唯一真因）。套件 `--base` 指向的 3739 实例由旧后台作业启动，
   其命令行没有 `DEEPSEEK_BASE_URL`（用 `job_list` 才看清）。而且它是旧代码，
   那轮「14/15」本身也无效。事后核对：那一轮产生的 **5 次真实调用全部来自闸门项**
   （2 个作业 + compress + generate_novel + 第三个作业），与转录逐条对得上。
2. ~~套件自身会调起 dsh 而未设隔离变量~~ —— **此条已订正为不成立**：
   `.p0-recon/verify-harness-profile.mjs` **自己**就把 `DEEPSEEK_BASE_URL` 指向死端口
   （源码第 20 行），因而本来就是零计费的。教训：写根因前先读那条检查的源码，
   别把自己的猜测写成结论。
3. **`DEEPSEEK_BASE_URL` 是否被 dsh 采纳**——已实测证实**生效**（见下节补测结论）。
   所以隔离手法可用，问题出在"没配上"，而不是"配了没用"。

### 现在的硬约束

- `verify-all.mjs` 默认**不跑**任何会创建 harness 任务或调起 dsh 的检查：
  并发闸门要 `--gate-base` **且** `NOVELSTUDIO_GATE_CONFIRMED_ISOLATED=1`；
  spawn 路径要 `NOVELSTUDIO_ALLOW_HARNESS_SPAWN=1`。缺授权一律 SKIP 并写明原因。
  （spawn 检查其实自设死端口、零计费；要求授权是因为它会真的 spawn dsh，
  而"零计费"依赖环境变量被 honored 这个外部假设。）
- `verify-harness-gate.mjs` 自身也拒绝未授权运行（exit 2），并设**四道闸**：
  授权 → 429 必须带闸门文案 → 跑后审计是否真花钱 → 黑洞端点是否真收到连接（失败关闭）。
- `verify-model-slot.mjs`（D4 的可观测性验收）同样自设授权闸，但**它依赖调用方先把实例起对**：
  它不校验黑洞，只负责断言排队可见。所以必须配合 `gate-env.mjs` 使用
  （黑洞日志里"没有连接"是**正常**的——作业常在 dsh 启动完成前就被取消，
  不要据此判定隔离失败；真正的保证是跑后审计 + 哨兵 Key）。
- 套件最后一条是**总闸**：本次窗口内检出任何真实调用即判未通过；零计费探针必须自证归属
  （`SYNTHETIC_MODEL_SESSION` 行），否则按"未归属"判红——只严不松。
- **429 断言必须校验响应体**。`server.js` 会把上游错误也映射成 429
  （`e.status === 429 ? 429 : …`），只看状态码会把「被限流」误判成「被闸门拦住」。
- **「槽位已满」是有寿命的前置条件**：作业结束后放行是合法的，不是缺陷。
  断言前必须重新占满，占不住就失败关闭。
- 隔离环境一律用 `gate-env.mjs` 一次配齐（六项变量），不要手工分步搭。

### 补测结论：`DEEPSEEK_BASE_URL` 是生效的

事故后补测：把隔离实例的 `DEEPSEEK_BASE_URL` 指向黑洞端口后，黑洞日志收到 dsh 子进程发来的
真实请求（`POST /chat/completions` + `host: 127.0.0.1:<黑洞端口>` + `authorization` 头），
同时跑后审计确认**零计费调用**。

→ **变量生效；事故真因是「测试打到了没设该变量的实例或进程」**，不是变量被忽略。
教训：根因要靠证据定，不要靠推断定罪。

### 预检「穿透」：一个自己踩出来的坑

给闸门检查加 `--preflight`（不建作业、先验环境）时，第一版在预检后**忘了结束进程**，
于是穿透进正式流程：既建了作业，又因为走 `if` 分支而**绕过了授权闸**。
是「跑后审计 + 黑洞证明闸」如实报出来的（两条都通过，故未计费）。两条可复用教训：

1. **模式分支必须显式结束进程**——"只检查不执行"最容易的失败方式就是检查完继续往下走。
2. **纯语法检查看不见运行时引用错误**（第一版预检还漏了 `net` 导入，`node --check` 全过）。
   每个新分支都要有一条**子进程级**的冒烟断言。

### 复现审计

```powershell
node .p1-baseline/audit-llm-calls.mjs --since 2026-09-15T00:00Z        # 当天真实调用清单
node .p1-baseline/audit-llm-calls.mjs --since 2026-09-15T13:12:40Z --json
node .p1-baseline/test-gate-assert.mjs                                # 断言逻辑的离线阴性对照（零成本）
node .p1-baseline/test-harness-env.mjs                                # 子进程环境契约（零成本）
```

### 一键复现：把 8 个 SKIP 跑成 PASS（2026-09-20 实测路径）

`verify-all.mjs` 默认**不跑**需要活实例或授权 spawn 的检查（它们标 SKIP，不是通过）。
要真正跑通它们，按下面两步做。**实测结果：通过 45 / 未通过 0 / 跳过 1**（剩下的那条是闸门，见第 2 步单独跑）。

```powershell
# ── 第 1 步：起一个隔离实例（端口 3739 + 压力库副本，六项隔离变量由你自己给）──
#    ⚠️ 数据目录必须用**副本**，别指向真实库；带 WAL 一起复制（见本文件 §二）
$data = "$env:TEMP\ns-suite-3739"; mkdir $data -Force | Out-Null
Copy-Item .p1-baseline\stress-data\novel.db* $data -Force
$env:PORT='3739'; $env:NOVELSTUDIO_DATA_DIR=$data; $env:NOVELSTUDIO_OV_DISABLED='1'
node server.js            # 另开一个窗口跑；跑完关掉
```

```powershell
# ── 第 2 步：带活实例 + spawn 授权跑套件 ──
$env:NOVELSTUDIO_ALLOW_HARNESS_SPAWN='1'      # 放行两条"会真的 spawn dsh"的检查（脚本自设黑洞端点，零计费）
node .p1-baseline/verify-all.mjs --base http://127.0.0.1:3739 --db .p1-baseline/stress-data/novel.db --work 16 --chapter 108
# → 这一步会把 6 条原本 SKIP 的跑成 PASS：
#   I4 端到端可查回 / 质量信号哨兵 / 主成文路径与创作内核同源（逐字节）/
#   编辑距离测量点端到端 / 压缩提示在层内（活实例自发现）/ dsh profile 参数在真实 spawn 路径生效 /
#   线路层：专用 profile 是否挂进请求
```

```powershell
# ── 第 3 步：并发闸门（唯一需要 --gate-base 的那条，单独跑）──
node .p1-baseline/gate-env.mjs                 # 前台起黑洞 + 隔离实例，屏幕会打印两个端口；记下它们
#   另开窗口（端口按上一步打印的填）：
$env:NOVELSTUDIO_GATE_CONFIRMED_ISOLATED='1'
node .p1-baseline/verify-harness-gate.mjs http://127.0.0.1:<实例端口> --require-blackhole <黑洞端口>
#   → 实测 12 通过 / 0 失败，含两道独立证明："黑洞端点确实收到本次连接" + "跑后审计零真实调用"
node .p1-baseline/gate-env.mjs --stop          # 收工（清实例、黑洞与 marker）
```

跑完**必须**用总闸独立复核零计费（不要只信脚本自报）：

```powershell
node .p1-baseline/audit-llm-calls.mjs --since <本次开始时刻>
# 判据：requests>0 且 assistantChars>0 才算计费。2026-09-20 实测：会话 3 个，计费 0 个。
# 2026-09-25 起：有文本的会话还要能**归属**（本地假端点自证）；归属不了的照样判红。
node .p1-baseline/audit-llm-calls.mjs --self-test   # 归属判据自检（8 条，含 5 条阴性对照）
```

> 2026-09-20 实测补记：三条"基线 JSON 被 .gitignore 排除"的跳过项在**本地**其实是能跑的
> （`.p1-baseline/baselines-p5` / `-p5-real` / `-p3-real` / `-pre-hint` 各有 51/21/21/51 个用例 JSON），
> 无需活实例即通过。只有**新克隆的仓库**里这些目录才是空的。
