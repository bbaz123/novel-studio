# T1 基线冻结与备份
时间：2026-12-17
HEAD：8ad7318（分支 Experimental-Version-v1.0，package.json version 1.3.2）
未提交工作树：33 项（31 M + 2 ??，见 baseline-git-status.txt / baseline-diff-stat.txt）；未做 git restore/checkout/stash。
备份目录：C:\Users\a1941\Desktop\DeepSeek\novel-studio-backup-ocb-autofix-20261217-143229（18 个文件，SHA256 见 baseline-file-hashes.txt）
基线门禁：
- node .p1-baseline/check-utf8.mjs → exit 0（扫描 1960 文本文件，非法 UTF-8 0）
- node .p1-baseline/verify-phase-map.mjs → exit 0（990 个改动全部有归属）
- node scripts/test-one-click-book-ai.mjs → exit 0（通过 67 / 未通过 0）
- node scripts/test-one-click-book-ai-http.mjs → exit 0（通过 31 / 未通过 0）
- node frontend-test.mjs → exit 1（既有失败 1 条：QC-36「版本声明是 1.3.1」实际 package.json=1.3.2；与本轮无关，不改测试，如实记录）
