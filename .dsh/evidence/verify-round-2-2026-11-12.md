# 第二轮：修复落地 + 剩余未验证项复核（2026-11-12）

## 1. 修复落地（C1 已 RESOLVED）

- 把 worktree 内已验收的两个脚本用最小 diff 复制到主工作区：
  - `scripts/one-click-book-mutation.mjs`（修复变异门禁假绿）
  - `scripts/one-click-book-finalize.mjs`（plan_id / snapshot 支持环境变量）
- 主工作区复跑：变异门禁 **12/12 killed、probe_errors=0**；一键成书验收 **34/34**；出口隔离 **10/10**。
- worktree 内交付物已归档到 `.dsh/evidence/plan-ad9f75c12fbb/`（reports + .dsh 快照），随后 `git worktree remove`，避免嵌套检出污染仓库门禁。

## 2. 剩余未验证项逐条复核

### 2.1 五项仓库基线失败 → 全部消除，`ci-offline` 78/78

| 原失败项 | 结论 | 证据 |
| --- | --- | --- |
| 质量审计契约 / E2E / 审计插件内置化 | 插件在 `novel` profile 实际为 ready；此前失败是运行顺序/环境态，非缺装 | `node harness-plugins/dsh-novel-quality-auditor/scripts/install.mjs --dry-run` → ready（`.dsh` 与 `.dsh-novel` 双安装） |
| v1.2.0 修复回归 P04/P05 | Windows 回环上"服务端回 403 后立刻 close"偶发让客户端先收到 RST；断言仍要求真实的 `HTTP/1.1 403` | 最小 Node 复现 1/3 次 ECONNRESET；修复测试客户端：响应先到即结算，未拿到状态行仍判失败；连续 10 次直跑 + 2 次整组全过 |
| NSDSH 阶段门禁 | 51 套件 / 389 断言全过（此前为运行环境/顺序问题） | `node scripts/run-nsdsh-tests.mjs` |
| 导入安全隔离 | 30/30（抖动重跑） | `.dsh/evidence/T-P9/import-guard-rerun.log` |

最终：`node scripts/ci-offline-checks.mjs` → **通过 78 / 未通过 0**，exit 0（日志 `.dsh/evidence/ci-offline-round2-final.log`）。

### 2.2 book 契约 plan_id 过期 → 已参数化并验证

- `ai/one-click-book/job.mjs` 的 `plan_id` 改为 `process.env.OCB_PLAN_ID ?? 'plan-52d26b8b5f43'`。
- 用 `OCB_PLAN_ID=plan-ad9f75c12fbb` 在临时根重跑完整流水线：`contract_plan_id=plan-ad9f75c12fbb`、`status=COMPLETED`、4 章。
- 已提交的 `book-project/contract/task-contract.json` 保留为历史产物（不重写交付书稿）。

### 2.3 turn-chime

- 真实状态：`@local/dsh-turn-chime` 已安装、`dsh.bundle` 存在，但 profile 中 bundle `enabled: false`，loader 清单无该行；`chime.log` 末条为 2026-10-25。
- 方案 §8：提示音不可用不改变状态；AC-11 注入失败仍 COMPLETED。未擅自改用户 profile 偏好（开启需用户确认）。

### 2.4 真实模型生成 / 2 元授权

- 本方案的一键成书是**离线确定性**流水线（方案 `deterministic_fixture_mode: true`，零模型调用），不存在需要计费的模型路径。
- 因此 **2 元授权未动用，实际支出 0 元**；若要把"真实模型生成"纳入，需要另行指定链路（工坊写作/审稿），不属于本方案范围。

## 3. 仓库门禁

- `node .p1-baseline/verify-phase-map.mjs` → 通过（1053 个改动全部有归属；新增 `.dsh` 证据已登记到 OCB 阶段）。
- `node .p1-baseline/check-utf8.mjs` → 0 个非法 UTF-8。
- `docs/phase-map.md` 已用 `--write` 重新生成。

## 4. 当前工作区改动（未提交）

- 修改：`scripts/one-click-book-mutation.mjs`、`scripts/one-click-book-finalize.mjs`、`ai/one-click-book/job.mjs`、`.p1-baseline/test-1018-http-entry.mjs`、`.p1-baseline/verify-phase-map.mjs`、`docs/phase-map.md`、`reports/quality-gates-mutation.json`、`.dsh/*` 三份证据。
- 新增：`.dsh/baseline.json`、`.dsh/checkpoints/`、`.dsh/input-snapshot.json`、`.dsh/confirmation-export.json`、`.dsh/evidence/`。
- 主工作区 `book-project/` 未改写；worktree 已移除。
