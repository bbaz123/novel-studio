# T8 独立只读审查结论摘要（reviewer 子代理）

结论：**PASS_WITH_NOTES**（无业务代码级必须修问题；两处收尾项已由 lead 处理）

## 逐项检查（reviewer 证据要点）
1. 无弱化既有测试/快照：通过。与 T1 备份对比 test-one-click-book-ai.mjs 仅 import 行删除（+1316/-1）；test-one-click-book-ai-http.mjs 仅 provider 状态记录员分支抽成 fakeProposalOutput（default 输出逐字一致，+419/-3）；frontend-test.mjs +467/-0；基线标题 67/67、31/31、frontend 722 PASS/1 FAIL → 740 PASS/1 FAIL（仍仅 QC-36）。两处静态接线断言仅 `!taskSettings`→`!modelOverrideByPatch` 与 materializeTaskSettings 增 `profile/taskPatch`（语义等价，50/50、36/36）。
2. 无未授权付费/无真实 dsh 调用：通过。全部 fake/零计费；HTTP 子进程注入 `NOVELSTUDIO_OCB_DSH_REPAIR=0`；callDshRepair 在 env=0 / 不可用 / 槽满三个条件都在 withHarnessSlot 之前抛错；DSH 只返回文本，不写库。
3. 不静默裁剪 / fail-closed：通过。parseProposalOutput 对 summary>500、note>300、events>cap、memory>4000 全抛错无 slice；server 去掉 slice(0,8)/(500)/(300)/(4000) 抛错；runtime-fix 严格字段白名单/回显/covers 1..originalCount 不重不漏、拒绝解释文字；修复后重跑全部门禁；建议修复变差回滚原稿与旧 draft_id 且保留新草稿；auto_repair=false 零调用。
4. 授权与费用闸门：通过。#callPaid 统一预占/记账/取消；DSH usage 缺失记 usage_available=0、estimated=reserve、actual=null、error_code=USAGE_UNAVAILABLE；billingModel=run.model||deepseek-flash；失败路径也记 usage。
5. 隔离与安全：通过（有未验证项）。profile/cwd/taskPatch 校验与单一 --patch 合并；env 保留 AGENT_TOKEN、注入 BASE_URL/WORK_ID/CHAPTER_ID/MODE=repair、不设 PROPOSE_MODE；临时 cwd 与临时 patch 均清理；withHarnessSlot+槽满 HARNESS_BUSY；隔离 patch 禁用 5 项并覆盖只读 persona；dsh-isolation-check.txt 如实区分 --dump-config 已证与真实 boot 未验证。
6. 方案对照：通过。一/二/三/四各条款与决策码、preview/auto_fix_log/COMMIT detail、估算 max +1、重试重置、UI 四态与旧兼容均核对一致。
7. 文档与实现一致性：关键数字一致；reviewer 指出两处过期说明（ai-mode.md:520-522、CHANGELOG.md:53-56 说两静态测试仍判红/ci 81/84）与 phase-map 过期 → **已由 lead 修正并重新生成**。
8. 风险（非缺陷，已披露）：隔离依赖只读 persona+禁用 fs 工具（novel-writing 工具仍在组合树，MODE=repair 在服务端未强制禁写）；单轮 DSH 失败回退模型（含空返回再试）最坏 3 次付费调用而 repairs_used 只 +1（预算/次数硬闸门仍在）；宿主 proposeEvents/ProposeMemory 抛错分支在 HTTP E2E 不可直接触达；提案纠正 DSH 调用未用引擎传入的 reasoningEffort；风格例外后建议修复分支因预算已用尽实际不执行（只记 SKIPPED）。

## reviewer 实际运行过的命令结果
- test-one-click-book-runtime-fix 23/23、test-one-click-book-ai 96/96、test-one-click-book-ai-http 41/41、frontend-test 740 PASS/1 FAIL（QC-36）、test-task-settings 50/50、test-model-switch-gate 36/36、check-utf8 0
- verify-phase-map 当时 exit 1（phase-map 过期，因 T8 证据文件新增）→ lead 已 `--write` 重生成并复跑通过
- reviewer 未运行全量 ci-offline-checks（避免重复；lead 已跑：83/84，唯一失败 QC-36）
