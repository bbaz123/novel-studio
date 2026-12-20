# T8 统一验收报告：一键成书自动修复与 DSH 运行时修复

方案：`修改方案.md`（plan-d8280250db33，冻结 8 步 PS-01..PS-08，任务 T1..T8）
时间：2026-12-17（Asia/Shanghai）；基线 HEAD 8ad7318（v1.3.2）；未 commit / 未改 data / 未做真实付费或真实 dsh 调用。
备份：`C:\Users\a1941\Desktop\DeepSeek\novel-studio-backup-ocb-autofix-20261217-143229`（18 文件 + SHA256 清单）。
证据目录：`.dsh/evidence/ocb-autofix-20261217-143229/`。

## 一、交付物与改动文件

新增：
- `ai/one-click-book/autopilot/runtime-fix.mjs`：纯函数模块（DSH_REPAIR_STAGE、DSH_REPAIR_TEXT_MAX_CHARS=30000、dshRepairFingerprint、buildDshProseRepairPrompt、buildDshProposalCorrectionPrompt、parseDshRepairResult、parseProposalCorrectionOutput 等；不 import engine）。
- `scripts/test-one-click-book-runtime-fix.mjs`：23 条离线零计费断言。
- `public/one-click-book-view.js` 无新文件（本轮仅改）。

修改（本轮轮次范围）：
- `ai/one-click-book/autopilot/engine.mjs`：状态提案额度（max(目标, 实际正文)、0–20 封顶、memory/summary/note 限额同源）、一轮有界纠正（DSH 优先/模型回退、covers 1..originalCount 不重不漏、失败落 FAILED step、仍超限不裁剪）、依赖缺失 PROPOSAL_DEP_NOT_WIRED、refs 数量校验；门禁修复闭环（三分诊、连续性 warning→minor、长度上限取严、阻断 DSH 优先/模型回退共享 repairs_used、修复后重跑全部门禁、建议修复一次+五项变差回滚原稿与旧 draft_id、COMMIT auto_fix/quality_exception/style_exception_codes/remaining_codes）；#callPaid executor 分支与 usage/token 记账。
- `ai/one-click-book/autopilot/service.mjs`：retryRun 重置计数与文案；previewOf 透出 auto_fix/quality_exception/style_exception_codes；runDetail.auto_fix_log 四字段白名单（最多 100 条）。
- `ai/one-click-book/autopilot/wizard.mjs`：estimateRun propose 开启 max +1（调用与费用）、uncertainty 增 DSH 费用未知提示。
- `harness.js`：options.profile / options.cwd / options.taskPatch 校验与单一 --patch 合并、物化失败 fail-closed；导出 validateTaskProfile/validateTaskCwd/combineTaskPatches/buildIsolatedRepairPatch。
- `server.js`：ocbAutopilotCallDshRepair（env 关闭/不可用/槽满拒绝、withHarnessSlot、临时 cwd 清理、隔离只读 patch、env 注入、返回 dsh 结果不写库）；deps.callDshRepair；ProposeEvents 去 slice(0,8)/(500)/(300)、按 maxEvents 抛 STATE_PROPOSAL_TOO_LARGE/INVALID；ProposeMemory 去 slice(0,4000)；continuity findings 保留 evidence。
- `public/one-click-book-view.js`：质量门禁行四态+阻塞态+旧兼容、状态提案行 DONE/FAILED/旧运行、失败提示按失败码分流、自动修复记录卡片、确认页/自动化说明 DSH 费用未知、完成页 auto_fix/例外/残留展示。
- 测试与门禁：`scripts/test-one-click-book-ai.mjs`（+G1–G15、H1–H14，共 96）、`scripts/test-one-click-book-ai-http.mjs`（+T5-E1/P1–P6/A1/C1/L1，共 41，env NOVELSTUDIO_OCB_DSH_REPAIR=0）、`frontend-test.mjs`（+T6-UI-01..18，共 740 PASS）、`scripts/ci-offline-checks.mjs`（登记 runtime-fix 测试）、`.p1-baseline/verify-phase-map.mjs`（阶段 OCB2）、`.p1-baseline/test-task-settings.mjs` 与 `.p1-baseline/test-model-switch-gate.mjs`（静态接线断言对齐 modelOverrideByPatch，语义等价）、`docs/one-click-book/ai-mode.md`、`docs/one-click-book/anti-drift.md`、`docs/CHANGELOG.md`、`docs/phase-map.md`（--write 生成）。

## 二、验证矩阵与实跑退出码（lead 独立复跑，输出见同目录文件）

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `node scripts/test-one-click-book-ai.mjs` | 0 | 通过 96 / 未通过 0（既有 67 + G1–G15 + H1–H14） |
| `node scripts/test-one-click-book-ai-http.mjs` | 0 | 通过 41 / 未通过 0（既有 31 + T5 10 条；隔离实例 + fake provider，零计费） |
| `node scripts/test-one-click-book-runtime-fix.mjs` | 0 | 通过 23 / 未通过 0 |
| `node frontend-test.mjs` | 1 | 740 PASS / 1 FAIL（唯一失败为基线既有 QC-36 版本断言 1.3.1 vs 1.3.2，本轮未改） |
| `node scripts/ci-offline-checks.mjs` | 1 | 83/84 通过；唯一失败为上述既有 QC-36 |
| `node .p1-baseline/test-task-settings.mjs` | 0 | 通过 50 / 失败 0 |
| `node .p1-baseline/test-model-switch-gate.mjs` | 0 | 通过 36 / 失败 0 |
| `node .p1-baseline/check-utf8.mjs` | 0 | 非法 UTF-8 0 |
| `node .p1-baseline/verify-phase-map.mjs` | 0 | OCB2 已登记、文档与阶段数据一致（--write 后复核） |

验证矩阵逐条对应（方案「验证与回滚」）：
- 事故章 5112/2000/15 条直过且提示词 0–20 → G2（cap=20、15 条直过、0 纠正、提示词含 0–20 与限额）
- 600 字 11 条一次合并纠正成功（covers 不重不漏）→ G3 / T5-P2
- 两次仍超限 BLOCKED 且无裁剪 → G4 / T5-P5（0 落库、FAILED 明细、message 含首次 N 条上限 M 纠正 1 次后仍超限）
- memory 超限同策略 → G5；summary/note 超长纠正与仍超长 → G7 / T5-P3 / T5-P4
- 宿主 10 条提案全部落库不截断、summary/note 超长抛错 → T5-P1 + runtime-fix 单测（宿主端抛错分支由代码审阅 + 单测覆盖）
- 门禁 4 条 minor 自动修复后清零 → H7；变差回滚原稿与 draft_id → H8；风格例外与 correctness 阻断既有语义 → H9 + 既有 B 系列
- DSH 成功/非法 JSON/超时/取消/预算不足/跨作品/未授权/幂等/槽位忙回退 → G10–G12、H3–H6、T5-A1、runtime-fix 23 条
- 预算与调用次数闸门 → G14、H5、既有 B5/B6
- UI 四态与旧运行兼容 → frontend T6-UI-01..18
- 隔离 DSH 修复前后仓库工作树哈希一致 → 未运行真实 DSH 任务；已做零计费 `--dump-config` 组合树核查（dsh-isolation-check.txt，临时克隆 profile home、未写真实默认 home），全程所有离线套件均未修改仓库跟踪文件（git status 仅本轮预期改动）。隔离补丁真实 boot 挂载/ persona 生效未验证（需显式授权与预算，方案已注明）。

## 三、独立审查（reviewer，只读）结论
PASS_WITH_NOTES：未发现弱化测试/快照、未授权付费、静默裁剪、越权写库、授权绕过。reviewer 指出的两处收尾项（ai-mode/CHANGELOG 过期说明、phase-map 过期）已由 lead 修正并重新生成；其余风险均属已披露的边界/未验证项（见第四节）。

## 四、未验证项 / 已知限制（如实列出）
1. 真实 dsh 运行时修复未联调：真实 boot 时隔离补丁是否生效、persona 是否进入真实请求、模型对 covers 合并与定向修复提示的服从率未验证（需显式授权与预算；离线 CI 固定 NOVELSTUDIO_OCB_DSH_REPAIR=0）。
2. DSH 不回传 usage：usage_available=0、estimated 按 run.model||deepseek-flash 预占、actual=null，实际费用未知。
3. memory 超限只验收 ≤4000 字 + 提示词约束，无法机械证明事实不丢。
4. 隔离边界：DSH 修复子进程仍启用 novel-writing bundle（novel_* 工具在组合树中），只读约束依赖只读 persona + 禁用 tool-fs/tool-fs-search/tool-bash + 宿主严格校验/不写库；服务端未按 NOVELSTUDIO_MODE=repair 强制拒写 novel_* 工具。
5. 单轮修复 DSH 失败回退模型（模型空返回还会关思考再试一次）最坏可产生多于 1 次实际调用，而 repairs_used 每轮只 +1；estimateRun 的 max 按轮数计；调用次数/预算硬闸门仍在。
6. 风格例外提交后因预算已用尽，建议修复实际不执行（只记 SKIPPED）——符合"预算用尽不调用"。
7. 宿主 proposeEvents/ProposeMemory 的超限抛错分支在 HTTP E2E 中不可直接触达（引擎先按同常量拦截），由代码审阅 + runtime-fix 单测覆盖。
8. frontend-test / ci-offline-checks 的唯一失败为基线既有 QC-36（版本断言 1.3.1 vs package.json 1.3.2），本轮未修改该既有断言。

## 五、回滚
未 commit；按 T1 备份恢复对应文件并重跑测试；`docs/phase-map.md` 用 `node .p1-baseline/verify-phase-map.mjs --write` 重生成；无数据库 schema 变更、无不可逆迁移。
