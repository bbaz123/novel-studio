# 八部分报告（plan-ad9f75c12fbb）

## scope

- 做了什么：按 plan-ad9f75c12fbb 的 P0–P11 执行/复核：能力探测、输入、worktree 基线、契约冻结、来源与目录、范例章、逐章、全书复审、UI/Job API、质量安全门禁、导出 finalize、恢复测试。
- 为什么：方案要求把“功能做出来”与“功能被证明做对了”分开；本轮以真实命令与文件 hash 复核已提交实现。
- 验证了什么：G0 六项附加能力 + 24 条 acceptance + 34/34 验收套件 + 10/10 出口隔离 + 12/12 变异门禁。
- 未验证：未重跑真实模型生成（本轮为离线确定性流程，预算 0）；未做跨机器性能基准。
- 剩余风险：工作区与方案契约存在历史槽位差异（见 risks_and_handoff）。
- 回滚入口：worktree 删除即可；主工作区产品文件未改动。
- 证据：.dsh/evidence/T-P0/probe.json ; .dsh/evidence/T-P1/p1.json ; .dsh/baseline.json

## design

- 做了什么：复核状态机 RECEIVED→…→COMPLETED、G0–G4 门禁、增强层（契约/来源回指/账本/独立 Oracle/风格追踪/影响图/证据链）与两段式 EXPORT 审批。
- 为什么：“一键”只表示一次触发，不表示跳门禁；阶段迁移必须由账本驱动。
- 验证了什么：阶段历史无跳步；未批准范例章停在 EXEMPLAR_REVIEW；未过全书 review 不导出。
- 未验证：未对 5 个以上书籍类型做形态回归。
- 剩余风险：新增书籍类型可能需要新的账本维度。
- 回滚入口：删除 worktree 内 book-project 的对应版本；旧版本在 versions/ 保留。
- 证据：.dsh/evidence/T-P5/p5.json ; .dsh/evidence/T-P7/p7.json ; .dsh/worktrees/ocb-plan-ad9f75c12fbb/.dsh/frozen-plan.json

## changes

- 做了什么：本轮实际代码改动两处：scripts/one-click-book-mutation.mjs（修复 Windows 探针假绿）与 scripts/one-click-book-finalize.mjs（plan_id/snapshot 支持环境变量传入）。产品功能代码未改（HEAD 已实现）。
- 为什么：原变异门禁把探针崩溃记成 KILLED（12/12 假绿）；finalize 写死旧 plan id 会让重跑产物归属错误。
- 验证了什么：修复后变异门禁 12/12 killed、probe_errors=0；finalize 产物 plan_id=plan-ad9f75c12fbb。
- 未验证：未对 mutation 定义做覆盖率导向的扩展（仍是 12 个定点变异）。
- 剩余风险：测试基础设施变更需人工复核（未弱化：探针更严格，崩溃不再算杀死）。
- 回滚入口：git checkout -- scripts/one-click-book-mutation.mjs scripts/one-click-book-finalize.mjs（worktree 内）。
- 证据：.dsh/evidence/T-P9/mutation.log ; .dsh/evidence/T-P10/finalize.log

## tests

- 做了什么：运行一键成书验收套件、出口隔离套件、变异门禁、仓库离线清单与导入安全重跑。
- 为什么：只信退出码与真实计数；skipped 不等于 passed。
- 验证了什么：34/34、10/10、12/12；ci-offline 与干净 HEAD 基线同为 73/78（5 项为环境/前置缺失）；import-guard 重跑 30/30。
- 未验证：5 项仓库基线失败未修（与一键成书无关，属前置缺失/环境）。
- 剩余风险：若补齐审计插件与 NSDSH 前置，基线可再升；当前不阻塞本方案验收。
- 回滚入口：无（只读运行）。
- 证据：.dsh/evidence/T-P9/test-ocb.log ; .dsh/evidence/T-P9/egress.log ; .dsh/evidence/T-P9/ci-offline-baseline.log ; .dsh/evidence/T-P9/import-guard-rerun.log

## security

- 做了什么：复核出口默认拒绝、凭据读取阻断、越权路径拒绝、秘密扫描、Ed25519 证据链与审批 hash 绑定。
- 为什么：方案要求 egress deny-by-default、secrets 阻断、防篡改证据与审批 hash 一致。
- 验证了什么：egress 10/10；.env/AKIA 来源 BLOCKED；PATH_ESCAPE 拒绝；secret_scan hits=0；篡改证据链被 verifyAnchor 拒绝。
- 未验证：TSA 时间戳 UNSUPPORTED（本机无 TSA，已有 git 锚替代）。
- 剩余风险：证据链为本地签名 + git 锚，非第三方时间戳。
- 回滚入口：删除 worktree 内导出与证据即可。
- 证据：.dsh/evidence/T-P0/probe.json ; .dsh/evidence/T-P9/egress.log ; .dsh/evidence/T-P10/p10.json

## performance

- 做了什么：离线确定性流水线（4 章），未引入外部模型调用；导出 docx/epub 为零依赖实现，pdf 走本机 Edge。
- 为什么：本地优先与零计费优先。
- 验证了什么：流水线在测试中超时阈值内完成（套件 34/34）；PDF 头部 %PDF-。
- 未验证：未采集逐阶段 wall-clock 基准；未做 100 章规模压测。
- 剩余风险：大书规模下 Edge 打印与账本 IO 可能成为瓶颈。
- 回滚入口：删除 worktree 内 book-project 即可。
- 证据：.dsh/evidence/T-P9/test-ocb.log ; .dsh/worktrees/ocb-plan-ad9f75c12fbb/reports/quality-gates.json

## cost

- 做了什么：本轮零模型调用、零付费接口；书稿预算 budget_cny=0。
- 为什么：方案预算上限 2 元；本机确定性模式无需计费。
- 验证了什么：book brief budget_cny=0；测试命令均不调用 LLM。
- 未验证：若改为真实模型生成，成本未在本轮估算。
- 剩余风险：真实生成模式需要另行核价与授权。
- 回滚入口：不涉及费用回滚。
- 证据：.dsh/input-snapshot.json ; .dsh/worktrees/ocb-plan-ad9f75c12fbb/book-project/reports/eight-part-report.json

## risks_and_handoff

- 做了什么：记录未合并、历史 plan_id、turn-chime 未挂载、仓库基线失败与人工复核点。
- 为什么：避免把“产物在 worktree”说成“已交付主线”。
- 验证了什么：主工作区产品文件零改动（P2 基线）；worktree HEAD=fda67b0。
- 未验证：未合并回主线（方案要求 main_branch_merge 需人工批准）。
- 剩余风险：book-project/contract/task-contract.json 内 plan_id 仍为上一次激活 plan-52d26b8b5f43（历史产物，未重生成）；turn-chime 未挂载；mutation 脚本修复需人工复核。
- 回滚入口：worktree 路径 .dsh/worktrees/ocb-plan-ad9f75c12fbb；删除即回滚。
- 证据：.dsh/baseline.json ; .dsh/plugin-inventory.json ; .dsh/evidence/T-P10/p10.json
