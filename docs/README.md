# 文档索引

本目录只放**描述当前代码与流程**的文档：内核与契约、写作流程与质检、集成与环境、工程与决策。
各轮验收/修复报告、作者任务书与审计底稿已在 2026-12 文档收口中移出仓库；需要追溯时用 `git log` / `git show`，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 从这里开始

- **[新手入门.md](新手入门.md)** —— 装 Node.js → 下载 → 启动 → 写出第一章 → 出错怎么查，面向不熟命令行的读者。
- 项目总览：[README.md](../README.md)（英文）· [README.zh-CN.md](../README.zh-CN.md)（中文）。

## 当前文档

### 内核与契约

- [ai-core.md](ai-core.md) —— AI 内核现状：一次成文请求的数据流、组成部分、验证方式与已知缺口。
- [context-contract.md](context-contract.md) —— 上下文契约与不变量 I1–I7、层规格、预算与裁剪规则。
- [host-contract.md](host-contract.md) + [host-contract.v1.json](host-contract.v1.json) —— 宿主/插件/服务端边界、接口白名单与契约版本互锁。
- [temporal-state-contract.md](temporal-state-contract.md) —— 时态故事状态契约：逐章时点、历史隔离、原子归约。
- [continuity-guard.md](continuity-guard.md) —— 确定性连续性预检：角色时点、系统出场、篇幅、剧情线。

### 写作流程与质检

- [chapter-acceptance-checklist.md](chapter-acceptance-checklist.md) —— 一章一审固定验收清单（判据与诊断层）。
- [one-click-book/ai-mode.md](one-click-book/ai-mode.md) —— 一键成书 AI 托管：向导、逐章流水线、预算、SSE、导出闸门与已知限制。
- [one-click-book/anti-drift.md](one-click-book/anti-drift.md) —— 一键成书的门禁三态、必达约束与原子提交契约。
- [one-click-book/export-publish-multibook.md](one-click-book/export-publish-multibook.md) —— 多作品导出与发布相关约束。
- [one-click-book/egress-host-layer.md](one-click-book/egress-host-layer.md) —— 出口隔离（宿主编排层：插件 + sandbox）。
- [quality-auditor-architecture.md](quality-auditor-architecture.md) —— 质量审计子系统架构（两层分工与数据流）。
- [quality-auditor-id-chain.md](quality-auditor-id-chain.md) —— 审稿身份链 review.v3。
- [quality-auditor-plugin.md](quality-auditor-plugin.md) —— dsh-novel-quality-auditor 插件与四工具。
- [quality-auditor-embedding-plan.md](quality-auditor-embedding-plan.md) —— 审计插件内置化方案（**待批准**）。
- [quality-auditor-dsh-version-alignment-plan.md](quality-auditor-dsh-version-alignment-plan.md) —— DSH 版本对齐方案（**待决策**）。

### 集成与环境

- [plugin-runtime-map.md](plugin-runtime-map.md) —— 宿主 / DSH bundle / 服务端的边界与实际加载路径。
- [openviking-call-map.md](openviking-call-map.md) —— OpenViking 三条调用链：配置、scope、重试与证据。
- [openviking-embedding-setup.md](openviking-embedding-setup.md) —— 记忆库与向量模型的下载、配置与本地内置说明。
- [nsdsh/PLAN.md](nsdsh/PLAN.md) —— NSDSH 架构优化实施计划（阶段划分与纪律）。
- [nsdsh/baseline.md](nsdsh/baseline.md) —— S00 基线冻结（版本、来源清单、行为表征）。
- [nsdsh/STATUS.md](nsdsh/STATUS.md) —— 阶段状态与执行环境事实。
- [nsdsh/known-issues.json](nsdsh/known-issues.json) —— 已知缺陷登记（每条绑定行为表征测试与到期条件）。
- [nsdsh/support-matrix.md](nsdsh/support-matrix.md) —— 平台与运行时支持矩阵。
- [nsdsh/adr-001-boundaries.md](nsdsh/adr-001-boundaries.md) —— 改造边界与授权范围。

### 工程与决策

- [phase-map.md](phase-map.md) —— 阶段 → 改动面 → 回滚（**工具生成，勿手改**；`node .p1-baseline/verify-phase-map.mjs --write`）。
- [pending-decisions.md](pending-decisions.md) —— 仍未拍板的决策与待办。
- [CHANGELOG.md](CHANGELOG.md) —— 版本与改造轮记录。
- [ai-write-latency-plan.md](ai-write-latency-plan.md) —— 成文时间优化方案（P0 已落地，P1/P2 未排期）。
- [anti-drift-implementation.md](anti-drift-implementation.md) —— anti-drift 契约的真实接线说明。
- [anti-drift-test-report.md](anti-drift-test-report.md) —— anti-drift 零计费测试报告。

## 轮次证据目录（代码引用路径，勿移动）

- [narrative-repair/](narrative-repair/) —— E07 叙事修稿闭环的实现/验收/回滚记录；`scripts/run-narrative-acceptance.mjs` 向 `e07-run-manifest.json` 写结果。
- [review-closure-118/](review-closure-118/) —— v1.1.8 专项的差异审计、实施与回滚单位；`scripts/rollback-v118.mjs` 按该目录回滚。

## 历史材料

各轮验收与修复报告、作者任务书、审计底稿**不再随仓库分发**（2026-12 文档收口删除，git 历史保留）。
需要追溯某一轮的结论或证据时：

```bash
git log --oneline -- docs
git show <commit>:docs/<旧文件名>
```

版本层面的变化看 [CHANGELOG.md](CHANGELOG.md)；长期未决事项看 [pending-decisions.md](pending-decisions.md)。

## 文档约定

- `docs/` 只放当前文档；新增历史报告/任务书不入库（git 历史即可追溯）。
- `docs/phase-map.md` 由 `.p1-baseline/verify-phase-map.mjs` 生成，不要手改。
- 文档里的数字（层数、表数、端点数、测试条数）以代码为唯一真源；改行为要同步改文档。
- 中文为主；英文入口只列最关键的几份。

## English readers

- [ai-core.md](ai-core.md) — the AI kernel: architecture, one drafting request's data flow, verification, known gaps.
- [context-contract.md](context-contract.md) — the context contract and invariants I1–I7.
- [host-contract.md](host-contract.md) — host / plugin / server boundary and load paths.
- [phase-map.md](phase-map.md) — which phase changed which files, and how to roll back (generated).
- [one-click-book/ai-mode.md](one-click-book/ai-mode.md) — one-click book AI autopilot: pipeline, cost ledger, export gates (Chinese).
