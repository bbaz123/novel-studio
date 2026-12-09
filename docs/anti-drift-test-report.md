# Anti-drift 测试报告（2026-12-07 复审修复轮）

> 基线：`Experimental-Version-v1.0` / HEAD `cac8f068` / `package.json` 1.2.7 / Node v24.19.0。
> 全部为**零计费**：假 provider、`:memory:` / 隔离临时库、隔离实例；未调用真实模型、未写作者真实库。
> 纪律：只看退出码；`skipped` 不等于 `passed`；不删测试、不弱化断言、不动基线数据。

## 一、两类测试分开报

| 类别 | 是什么 | 结果 |
|---|---|---|
| **参考代码测试** | 从提示词 Markdown 提取的 10 个可执行规格模块（`.anti-drift-reference/examples/`），不参与生产运行 | **46/46 通过，退出码 0**；五章演示成书；源码探针退出码 0（本轮未改动参考规格，沿用 2026-11-26 证据） |
| **真实项目集成测试** | 本仓库真实调用链：`AutopilotEngine` + `server.js` 宿主适配 + 真 SQLite + 浏览器端判据 | **45/45（引擎）+ 20/20（HTTP 端到端）全通过；最后一次全量 79/81（2 条 unrelated 抖动，单跑均通过）** |

## 二、命令、退出码与证据

### 2.1 参考规格（`.anti-drift-reference/examples/`，沿用 2026-11-26 证据）

```powershell
node extract_examples.mjs .\DSH_AGENT_Novel_Studio_Anti_Drift.md .\.anti-drift-reference\examples
node --test .anti-drift-reference/examples/integrity.test.mjs .anti-drift-reference/examples/request-budget.test.mjs .anti-drift-reference/examples/strict-report.test.mjs .anti-drift-reference/examples/atomic-commit.test.mjs
node .anti-drift-reference/examples/demo.mjs
node .anti-drift-reference/examples/source-probe.mjs .
```

| 命令 | 退出码 | 结果 |
|---|---:|---|
| 提取 | 0 | 10 个模块（名称集合与文档声明完全一致，重复/缺失即失败） |
| `node --test`（4 个测试文件） | 0 | **tests 46 / pass 46 / fail 0 / skipped 0** |
| 五章演示 | 0 | 5 章全部 committed，`factsRetained` 依次 1/2/3/4/5，`nextChapter=6` |
| 源码探针 | 0 | 复现 4 个机制：fixed 层按 cap 只留 10 字、story_state 尾契约 `contract_included=false`、否定句「完成检测」被判命中、judge 接受 `pass+issues`/缺 coverage |

> 这 46 项证明的是**规格本身可执行且与文档一致**；它们**不是**生产已改好的证据。
> 生产改造由下面 2.2 的真实用例证明。注意：参考探针里 `story_state` 尾契约的负例仍是"改造前"的形态，
> 生产路径已在 2026-12-07 修复为层头优先（见 2.3 的 C1c）。

### 2.2 真实项目集成（最终实测）

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node scripts/test-one-click-book-ai.mjs` | **0** | **通过 45 / 未通过 0**（含 D1–D11；本轮新增 D11） |
| `node scripts/test-one-click-book-ai-http.mjs` | **0** | **通过 20 / 未通过 0**（隔离实例 + 伪 provider；本轮新增 E19/E20，E13 加断言） |
| `NOVELSTUDIO_CI_RETRY=0 node scripts/ci-offline-checks.mjs` | **1** | **最后一次：通过 79 / 未通过 2**（OV 召回来源边界、导入安全隔离各失败 1 次；0 条重跑）。这两条**单跑均通过**，干净树全量中这两条也通过——是套件顺序/端口抖动，不是本轮产品回归；更早一次工作树全量 81/81 |
| `node .p1-baseline/test-openviking-sync.mjs`（本轮新增） | **0** | **通过 26 / 失败 0**：首次同步、二次 0 写、加章只写该章、删除不复活、**非章节删除不被在途全量写复活**、同 id 重建重写、tombstone 撤销、flush 不等 15s、在途 sync 先 drain 再删 |
| `node .p1-baseline/test-sync-gate.mjs` | **0** | **通过 21 / 失败 0**（含新增 `drain` 3 条 + 接线 1 条） |
| `node .p1-baseline/test-assembler.mjs` | **0** | **通过 102 / 失败 0**（含必达判据 5 条 + 非时态契约优先 3 条） |
| `node .p1-baseline/test-host-contract.mjs` | **0** | **通过 32 / 失败 0 / 跳过 0**；契约版本 1.23.0（冻结于 2026-12-06） |
| `node scripts/test-temporal-refactor.mjs` | **0** | **15/15 子套件通过**（12-context-temporal 73/73，含新增 C1c） |
| `node frontend-test.mjs` | **0** | `=== ALL PASS ===`（含 MG-01…MG-10 修稿合并链 + 新增 P2-06a/b 自证边界） |
| **干净索引树**（`git checkout-index` 物化） | **1（部分）** | 启动 READY 200（42 迁移）；完整离线套件 **78/81**，仅 3 个 quality-auditor 插件安装依赖测试失败（N7，见 §五） |
| `node .p1-baseline/verify-phase-map.mjs` | **0** | 阶段映射核对通过；`docs/phase-map.md` 与数据一致（119,288 字节） |
| `node .p1-baseline/check-utf8.mjs` | **0** | 扫描 **1,895** 个文本文件：非法 UTF-8 **0**，缺 BOM 的 `.ps1` **0** |
| `git diff --check` | **0** | 无行尾空白 / 冲突标记 |
| `node .p1-baseline/test-1018-hardening.mjs`（直接） | **0** | 9/9 通过；全量 CI 的上一次观察中 P04/P05 曾 1 次首轮失败、重跑通过（见 §5 残余风险） |

### 2.3 本轮新增 / 加强的用例

| 编号 | 覆盖 | 断言要点 |
|---|---|---|
| D2（扩展） | 状态提案 item 级非法 | 空对象 / 空 summary / summary 非字符串 / 未知 kind / 非法 foreshadow_status 全部 `STATE_PROPOSAL_INVALID` + BLOCKED + 0 提交（原有 5 种容器级非法保留） |
| D4（扩展） | 契约版本进提交命令 | `commitChapter` 收到的 `contract_revision` = `mandatory.contract_hash` |
| D8（扩展） | 风格例外双向集合 | 完整例外码放行；只声明子集、多出旧码、非 style 阻断全部拒绝 |
| D9（扩展） | 覆盖模式恢复 | `overwrite_existing_content:true` + 已有回执 → 回填 COMMIT、0 次生成、0 次提交 |
| D11（新增） | 惯性词配置化 | 默认提示词不含「岳宸炎把」；`tic_words` 配置后进入提示词；默认词表仍能命中通用"看了一眼" |
| E13（加强） | OCB 必达去重 | 置顶世界条目后，真实 provider 请求里必达区块头**恰好 1 次**（旧实现 2 次） |
| E19（新增） | 修稿复验回执闸 | 无回执 adopt → 409 `REVISION_NOT_VERIFIED`；上报回执后同一候选 → 200 且正文落库 |
| E20（新增） | 手工路径必达闸 | 2 条短契约 → 200 且两条都在 assembled；40×600 → 409；单条 601 → 409 `MANDATORY_CONTEXT_INCOMPLETE` |
| C1c（新增） | story_state 层头优先 | 12 条长剧情线把层推过 cap 2400（manifest `truncated:true`）后，契约与人物弧仍在 assembled，且契约在后续状态段之前 |
| OV 同步（新增） | 删除/差量/冲刷/哈希 | 二次同步 0 写；加章只写该章；删章远端消失且不复活；删除后重建（同 id）会重写；同 id 重建撤销 tombstone；**非章节删除不被在途全量写复活**；在途同步被 drain 后才应用删除 |
| sync-gate（新增） | `drain` 语义 | 等任务结束、不举旗、在途登记不泄漏 |

### 2.4 独立复审补充（2026-12-07 第二轮）

| 编号 | 原级别 | 问题 | 修复/证据 |
|---|---|---|---|
| N1 | P1 | 前端遇 409 后无条件补发 `VERIFIED_CANDIDATE` 回执，未复验候选可自证绕过服务端闸门 | 只有 `verifiedContentHash === candidateHash` 才补发；`frontend-test` P2-06a（无回执/1 次 adopt）与 P2-06b（有回执/2 次 adopt） |
| N2 | P2 | 非时态 `storyStateLayerOf` 的契约仍排在正典之后，超 cap 会被截掉 | 超 cap 时契约摘到层头（正常长度保持原序）；`test-assembler` 3 条（超 cap 保留 / 不超 cap 原序） |
| N3 | P2 | 手工路径对损坏的 active 契约 JSON 按 0 条必达继续（readContract safeParse 成 `{}`） | 新增顶层 `contractJsonCorruptOf`，手工路径 409 `MANDATORY_CONTEXT_INCOMPLETE`；HTTP E20 直接改库损坏契约后 409 |
| N4 | P2 | 非章节删除（settings/characters/world）会被在途全量写的旧快照复活 | `syncChange` 开头 `await gate.drain(workId)`；OV 同步测试 §6 词条在途写 + 删除 |
| N5 | P3 | OV 测试 §4 用 `MAX(id)+1` 得到新 URI，哈希失效断言恒真 | 复用被删 id；新增同 id 重建 + tombstone 撤销 §7 |
| N6 | P3 | 文档仍写“未改索引/5 个未跟踪模块”，与全量暂存不符 | 文档更新为“223 项已 stage、未提交”；干净索引树启动 READY 200 |
| N7 | P2 | 干净环境 3 个 quality-auditor 测试假设 `~/.dsh` novel profile 已安装插件，干净 CI 会失败 | **已在 R2 轮修复**（R2-01）：测试自带临时 profile + 产品安装器自证；空 HOME 下 6/6、22/22、6/6 全绿。详见 §2.5 |

### 2.5 R2 复核修复轮（2026-12-07 第二轮）

> 独立复审提出 6 项 R2 发现；本轮逐项独立验证后全部修复（R2-02/R2-06 的根因与建议不同，见各行）。
> 仍然**未提交、未推送**，本轮改动以**未暂存**形式留在工作树。

| 编号 | 问题 | 本轮处理 | 关键证据 |
|---|---|---|---|
| R2-01 | 干净环境 CI 固定红：3 个 quality-auditor 测试假设本机 `~/.dsh` novel profile 已装插件 | 测试自带临时 HOME + 调用产品安装器自证；PV-04 改用合成状态；CT-13 改为"dry-run 前后 profile 文件逐字节不变、ready 不变"；新增 PV-06（干净 profile 安装后 ready=true） | 空 HOME：provision **6/6**、contracts **22/22**、e2e **6/6**，全部 exit 0 |
| R2-01b | （修复过程中新发现）Windows 普通账户只能建 **junction**，而 `fs.realpathSync` 不解析 junction → 安装后 `link_ok:false`、`ready` 恒 false | `ai/quality-auditor/provision.mjs` 改用 `realpathSync.native` 解析链接（失败回退） | 修复前临时 profile `ready:false`；修复后 `ready:true`（PV-06 钉住） |
| R2-02 | retry=0 全量套件 B14b 间歇连接重置 | 根因：丢弃请求体是**固定 5s 总时限**，客户端仍在上传时提前 413+关连接 → 挂起写与连接拆除相撞。改为"空闲 5s（收到数据即重置）+ 绝对 60s"；已完整 drain 到 `end` 时不再强制 `Connection: close` | 慢速上传复现：旧实现 4 次里 1 次 `ECONNRESET`；新实现 4/4 明确 413。新增 B14c（判据：响应不得早于客户端发完最后一块）：旧代码单跑 **31/32**，新代码 **32/32** |
| R2-03 | 退出冲刷漏两条路径：`/api/shutdown` 绕过 onExit；flush 不等已启动的合并同步 | 抽出 `flushBeforeExit` 供 SIGTERM/SIGINT 与关闭路由共用（15s 上限）；`runningWorkSyncs` 登记在跑任务并在 flush 中等待 | OV 同步新增 §9（flush 等待在途）与 §10（关闭路由端到端：15s 防抖窗口内的章节在退出前写入本地 OV stub）：旧代码 §8–§10 共 **4 条红**，新代码 **43/43** |
| R2-04 | 文档口径不一致 | 统一 22/2/2（P1-06 计为部分：代码完成、提交流程未闭合）；phase-map 数字改为 **119,288**；修正 `mandatory.mjs` / `context-contract.md` 里"server.js slice(0, 26000)"的过期说法（手工路径已移除；OCB 仍保留，但必达区块在其外） | `verify-phase-map` exit 0；仅文档/注释 |
| R2-05 | 章节"立即删除"可被在途旧同步写回（窗口内仍可召回） | `syncWorkFull` 逐条写前跳过已进 tombstone 的 URI，并回报 `tombstoned` | OV 同步 §8（窗口断言）：旧代码"远端存在=true / 删除后仍写 1 次"；新代码 0 次 |
| R2-06 | 复验回执未校验 verdict | 写入只接受 `VERIFIED_CANDIDATE`（400 + `REVISION_RECEIPT_VERDICT_INVALID`）；消费侧同样要求 | HTTP E19：坏 verdict **400** → adopt 仍 **409** → 合法回执 **200**；旧代码坏 verdict 直接 200 并让 adopt 通过 |

**本轮全量结果**：空 HOME + `NOVELSTUDIO_CI_RETRY=0` 下 **81/81，exit 0**（脚本见 §2.2）。

**负向对照（证明新断言不是恒真）**：把**本轮新增测试**拷到"本轮修复前的索引树"（`git checkout-index` 物化）上跑：
OV 同步 43 条里红 4 条（恰好是 R2-03/R2-05 的 4 条窗口/等待断言）；导入安全 32 条里红 1 条（B14c）；
HTTP E19 的坏 verdict 断言红。新测试能抓住旧行为。

**顺带修掉的测试装置抖动**：`nsdsh/isolation` 的 `rawHttp` 用 HTTP/1.0 + `Connection: close`，
在 Windows/Node 24 上有约 10–15% 概率先收到 RST（裸 Node server + 裸 socket 即可复现，与产品无关）。
改为 HTTP/1.1 keep-alive、按 `Content-Length` 读完再由客户端关闭；单独压测 10/10 通过，
NSDSH 全量 321 条连跑 2 次 321/0。

## 三、行为变化（与 2026-11-26 版对照）

1. **手工写作必达装不下 → 409**：`MANDATORY_CONTEXT_INCOMPLETE`，不再截前 12,000 字继续生成；
   active 契约 JSON 损坏同样 409。
2. **OCB 必达只发一份**：宿主 `omitMandatoryLayer`，引擎三份 prompt 各一份区块。
3. **story_state 契约/人物弧固定层头**：时态分支契约前置；非时态分支超 cap 时契约摘到层头
   （正常长度保持原带序）；人物弧 prepend。层 cap 截断时不再整块丢失。
4. **OpenViking 删除真删**：章节立即删 + 同步后 tombstone；所有单文件变更先 `drain` 在途全量写；
   全量同步按内容哈希差量写。
5. **退出冲刷覆盖合并队列**：`flushDebouncedSync` + onExit await（15s 上限，超时如实 warn）。
6. **覆盖模式先认提交回执**：有回执不重新生成、不撞幂等冲突。
7. **状态提案 item 级 fail-closed**：非法条目不再被 `continue` 静默吞掉。
8. **风格例外码双向相等**：子集/旧码不再能换放行。
9. **复验回执 await + 409 补发重试**：且只对“确实复验过这一版”的候选补发；
   未复验候选继续 409，不再由前端自证。
10. **共享提示词去作品人名**：惯性词从 `run.plan.style.tic_words` 配置。

## 四、未执行 / 未验证

| 项 | 状态 | 原因 |
|---|---|---|
| `node .p1-baseline/verify-all.mjs` | **未跑** | 需要活实例与外部 dsh checkout；未跑 ≠ 通过 |
| 真实 LLM 的长篇质量 / 成本 / 耗时 | **未评测** | 零计费原则；只用假 provider 与离线夹具 |
| 真实 DeepSeek Harness `channel:'harness'` 端到端 | **未跑** | 需要真实 dsh 子进程与插件环境；直连假 provider 覆盖同一编排 |
| 真实 OpenViking 服务上的删除 / 差量 / 失败重试 | **未跑** | 本轮用 fake `ovClient` 验证顺序与次数；真实服务行为列入残余风险 |
| 真实作者库迁移演练 | **未跑** | 只用 `:memory:` / 隔离临时库；本轮无 schema 变化 |
| 性能基准 | **未跑** | 差量写的收益由 fake client 的写入次数证明，未做真实服务耗时基准 |
| 旧客户端 / 第三方 merge API 兼容 | **未做端到端** | 服务端复验闸保留（安全门禁）；旧客户端会收到 409，迁移路径见响应文案与文档 |
| 崩溃在 COMMIT 之后、AI_REVIEW 之前 | **已知缺口（P3-07）** | 恢复时不自动补跑复审（避免恢复路径产生未预期付费）；本轮只记录 |
| `story_events.prerequisite_event_ids` 读写 | **暂缓（P3-03）** | 只有列、没有产品语义（谁写/如何校验）；本轮不接线 |
| 干净环境（无本机 DSH profile）的 quality-auditor 三件套 | **已修复（R2-01）** | 测试自带临时 profile 自证（不依赖本机、不 SKIP）；空 HOME 下 6/6、22/22、6/6 全绿 |

## 五、残余风险

1. **全量套件抖动**：2026-12-07 工作树全量 CI（retry=0）最后一次为 **79/81**：OV 召回来源边界、
   导入安全隔离各失败 1 次，二者单跑均通过，干净树全量中这两条也通过；更早一次工作树全量为 81/81。
   历史上 P04/P05 也有 1 次首轮失败、重跑通过。现在 CI 不再重试，若再次抖动会直接红——这是**有意的**：
   红是信号，下一步应隔离该套件的端口/子进程/临时目录竞态，而不是恢复静默重试。
2. **真实 OpenViking 行为**：删除 tombstone、差量写、`drain` 的顺序只在 fake client 上验证；
   真实服务的 `remove` 语义、限流与失败重试未在本轮实测。
3. **手工路径 409 的行为变化**：长契约/损坏契约/超量作品会先被挡住；错误消息点名原因与上限，
   需要作者修契约。
4. **提交边界（P1-06）**：全部意图文件已 stage（223 项），**未提交**；干净索引树启动验证 READY 200
   （42 迁移）。上一轮干净树完整离线套件为 78/81，仅 N7 的 3 个 quality-auditor 测试失败；
   R2 轮修复后空 HOME 全量为 81/81（见 §2.5）。
5. **N7 已在 R2 轮修复**：三个测试改为自带临时 profile（产品安装器自证，不依赖本机、不 SKIP）；
   同时修掉"junction 不被 `fs.realpathSync` 解析 → 安装后 ready 恒 false"的 Windows 默认环境缺陷。
   R2 轮还修掉 `nsdsh/isolation` 的裸 HTTP 客户端在 Windows 上的关闭竞态（35 行判据未动）。
