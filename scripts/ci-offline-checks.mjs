#!/usr/bin/env node
/**
 * ci-offline-checks.mjs —— CI 用的**离线**检查清单（唯一来源）。
 *
 * 为什么要有这个文件：这些命令本来散在 `.p1-baseline/verify-all.mjs` 的调用点里，
 * 而 verify-all 里**大部分检查需要活实例或作者私有数据**（真实库、压力数据、基线 JSON），
 * 那些东西在 CI 里不存在，也不该存在。如果把这些命令直接抄进 workflow 的 YAML，
 * 两个清单会各改各的、必然腐烂。所以这里只列**确实不需要私有数据**的那一批，
 * 由 workflow 与本地 `node scripts/ci-offline-checks.mjs` 共用。
 *
 * 纪律（与 verify-all 一致）：
 *   - 只信退出码，不信输出文案；
 *   - 逐条打印耗时，失败继续跑完（一次看清全部红灯，而不是改一条跑一次）；
 *   - 需要活实例的检查**不在这里**（它们是 `scripts/ci-isolated-run.mjs` 的活）；
 *   - 本清单**不含任何会调用真实 LLM 的检查**（零计费）。
 *
 * 用法:
 *   node scripts/ci-offline-checks.mjs
 *   node scripts/ci-offline-checks.mjs --only 上下文   # 只跑名字含该子串的检查
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * ── 真实库只读哨兵（CI 隔离总闸，M8）────────────────────────────────────
 *
 * 为什么要有这一层（2026-12-06 实测）：`runCheck` 用 `spawnSync(..., { cwd: REPO })`
 * **继承环境**，并没有强制 `NOVELSTUDIO_DATA_DIR`；而 `db.js` 在 `NOVELSTUDIO_DATA_DIR`
 * 缺省时把库指向 `data/novel.db`，并且在**模块加载时**就跑迁移。于是全量跑一遍离线清单，
 * 作者的真实库（近 500MB）的 mtime 会被改掉——"离线、零计费"是真的，"不碰私有数据"是假的。
 *
 * 处置：启动时用系统临时目录做哨兵，把 `NOVELSTUDIO_DATA_DIR` 强制指过去（子进程按环境继承），
 * 并在**开跑前**记下真实库的 mtime/size，跑完再 stat 一次做前后比对。
 * 判据只看真实库文件本身：哨兵目录里被写什么都不影响结论，因为那正是它该被写的地方。
 *
 * 逃生口：作者显式 `NOVELSTUDIO_ALLOW_REAL_DB=1` 时跳过强制（调试真实库的场合），
 * 此时前后比对**只告警不判失败**——否则这个逃生口等于不存在。
 *
 * 第三种模式（2026-12-06 补裁定）：本机 3737 有活实例在听时，活实例自己的 WAL checkpoint
 * 也会把真实库 mtime 写脏，这与"本套件污染了库"**无法归因**。硬判红会让"开着服务跑 CI"
 * 变成误报，误报多了就没人看闸门了；所以检测到活实例时同样只告警不判红，
 * 没有活实例才保持硬判定。
 */
const REAL_DB = path.join(REPO, 'data', 'novel.db');
// SQLite 在 WAL 模式下，写入先落 `-wal` / `-shm`，主库 mtime/size 可能保持不动；只盯主库
// 会把"被写"判成"未触碰"（P2-05）。三件套一起记签名：任一出现/消失/mtime/size 变化都算触碰。
const REAL_DB_FILES = [REAL_DB, `${REAL_DB}-wal`, `${REAL_DB}-shm`];
const ALLOW_REAL_DB = process.env.NOVELSTUDIO_ALLOW_REAL_DB === '1';
const APP_PORT = 3737;
const SENTINEL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-ci-sentinel-'));

function statRealDb() {
  return REAL_DB_FILES.map((file) => {
    try {
      const st = fs.statSync(file);
      // P2-16（2026-12-09）：光比 mtime/size 会漏掉"size 不变的原地改写"（同一段字节被覆盖）。
      // 加一枚内容指纹：sha256 前 16 位。实测 500MB 主库约 0.4s，一次套件跑两遍 <1s，可接受。
      return { file, exists: true, mtimeMs: st.mtimeMs, size: st.size, hash: contentHashOf(file), error: null };
    } catch (e) {
      // P2-16：stat 失败**不能一律折算成"不存在"**——EACCES / EBUSY 两次都失败会被判成
      // "前后一致 → 未被触碰"，那是假绿。只有 ENOENT 才是"本来就不存在"；其它错误记为 unknown，
      // 由下面的判定按"无法核实"处理（不判绿）。
      const notFound = e && e.code === 'ENOENT';
      return { file, exists: false, mtimeMs: null, size: null, hash: null, error: notFound ? null : String((e && e.code) || e) };
    }
  });
}

/** 内容指纹（前 16 位 sha256）。读不到时返回 null——判据退化为 mtime/size，由调用方标出"未核实"。 */
function contentHashOf(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
      return hash.digest('hex').slice(0, 16);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return null;
  }
}

function dbSignatureChanged(before, after) {
  return before.some((b, i) => {
    const a = after[i] || {};
    // 任一侧"读不到且不是 ENOENT" → 无法核实 → 按改动处理（宁可红，不假绿）。
    if (b.error || a.error) return true;
    if (!!b.exists !== !!a.exists || b.mtimeMs !== a.mtimeMs || b.size !== a.size) return true;
    // 内容指纹只有两侧都拿到时才比；拿不到就退化为 mtime/size（formatDbSignature 会标出 hash=未核实）。
    return Boolean(b.hash) && Boolean(a.hash) && b.hash !== a.hash;
  });
}

function formatDbSignature(sig) {
  return sig.map((s) => (s.exists
    ? `${path.basename(s.file)}=${s.mtimeMs}/${s.size}/${s.hash || 'hash-未核实'}`
    : `${path.basename(s.file)}=${s.error ? `读不到(${s.error})` : 'missing'}`)).join('，');
}

/**
 * 检测本机 3737 是否在监听。纯读：只列 socket / 只发起一次本机 TCP 探测，不改任何状态。
 *
 * 两级探测的原因：netstat 在 Windows 自带、但精简的 Linux CI 镜像未必装了；
 * 退化探测（node 直连）跨平台、零依赖，且用 `stdio:'ignore'` 绕开"受限沙箱禁止管道"的已知边界
 * （本文件 runCheck 里有同一个 EPERM 记录），只靠退出码判断。
 */
function detectLiveInstance() {
  try {
    const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    if (r.status === 0 && typeof r.stdout === 'string' && r.stdout) {
      const line = r.stdout.split(/\r?\n/).find((l) => /LISTEN(ING)?\b/i.test(l) && /:3737\s/.test(l));
      if (!line) return { live: false, pid: '', via: 'netstat' };
      const pid = (line.trim().split(/\s+/).pop() || '').trim();
      return { live: true, pid: /^\d+$/.test(pid) ? pid : '', via: 'netstat' };
    }
  } catch (_) { /* netstat 不可用 → 退化探测 */ }

  const probe = [
    "import net from 'node:net';",
    'const s = net.connect({ port: 3737, host: "127.0.0.1" });',
    "s.once('connect', () => { s.destroy(); process.exit(0); });",
    "s.once('error', () => process.exit(1));",
    'setTimeout(() => process.exit(1), 800);',
  ].join('\n');
  try {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { stdio: 'ignore', timeout: 6000 });
    if (r.status === 0) return { live: true, pid: '', via: 'probe' };
  } catch (_) { /* 探测不可用按"未检测到"处理：干净 CI 上硬判定本来就该生效 */ }
  return { live: false, pid: '', via: 'probe' };
}

const liveInstance = detectLiveInstance();
// 三档判定：显式逃生口优先，其次活实例，最后才是硬判定。ALLOW 是人的明确决定，故排第一。
const JUDGE_MODE = ALLOW_REAL_DB ? 'allow' : liveInstance.live ? 'live' : 'hard';
const JUDGE_MODE_LABEL = JUDGE_MODE === 'hard'
  ? '硬判定（真实库变化 → exit≠0）'
  : JUDGE_MODE === 'live' ? '活实例告警（不判红）' : 'ALLOW_REAL_DB 告警（不判红）';

const realDbBefore = statRealDb();

if (ALLOW_REAL_DB) {
  console.log(`⚠️ 已设置 NOVELSTUDIO_ALLOW_REAL_DB=1：跳过数据目录隔离，子检查会看到真实 data/ 目录（真实库可能被改动）`);
} else {
  // 必须在这里、且在派发任何子进程之前设置：`spawnSync` 不显式传 env 时按父进程环境继承。
  process.env.NOVELSTUDIO_DATA_DIR = SENTINEL_DIR;
  console.log(`数据目录已隔离：NOVELSTUDIO_DATA_DIR=${SENTINEL_DIR}`);
  console.log(`真实库哨兵：${REAL_DB}（开跑前：${formatDbSignature(realDbBefore)}）`);
}
if (liveInstance.live) {
  console.log(`⚠️ 检测到本机 3737 在运行，真实库可能被活实例写入；本次只告警不判红（无法归因）`);
  if (liveInstance.pid) console.log(`    监听进程 PID=${liveInstance.pid}；它的 WAL checkpoint 会改 mtime，与本套件无关`);
}
console.log(`判定模式：${JUDGE_MODE_LABEL}（探测方式=${liveInstance.via}）`);

/** 收尾复核：真实库三件套在本次运行前后是否变化（只 stat；不打开库文件）。 */
function checkRealDbAfterRun() {
  const after = statRealDb();
  return { after, changed: dbSignatureChanged(realDbBefore, after) };
}

/** finally 里清理哨兵目录；清不掉只告警，不能掩盖上面已经算出的检查结果。 */
function cleanupSentinel() {
  try {
    fs.rmSync(SENTINEL_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.log(`⚠️ 哨兵目录未能清理（可手动删除）：${SENTINEL_DIR}（${e.code || e.message}）`);
  }
}

/**
 * 清掉上一轮**被中断**时留下的回退目录（2026-10-12 自查发现的真实残骸）。
 *
 * 为什么 `runCheck` 里的 `finally` 不够：`finally` 只在进程正常走到收尾时执行。
 * 跑测试期间被 Ctrl-C / 超时 / 工具调用取消杀掉时，`finally` 不执行，`.ci-out-*` 就留在仓库里；
 * 它不被 gitignore 覆盖，于是变成 `git status --short` 里的 `?? .ci-out-xxxxxx/`，
 * 并让 `verify-phase-map.mjs` 报"改动没有归属"（实测：`.ci-out-7bTRoL/` 就是这么来的）。
 * 在这里扫一遍是幂等的：正常结束时目录已被 `finally` 删掉，扫到 0 个。
 */
function sweepOrphanOutputDirs() {
  let names = [];
  try { names = fs.readdirSync(REPO); } catch (_) { return; }
  for (const name of names) {
    if (!name.startsWith('.ci-out-')) continue;
    try { fs.rmSync(path.join(REPO, name), { recursive: true, force: true }); } catch (_) { /* 删不掉不影响检查结果 */ }
  }
}
sweepOrphanOutputDirs();

/**
 * 跑一条子检查，返回 `{ status, stdout, stderr }`（`status` 与 `spawnSync` 同义：0/非0/null）。
 *
 * ⚠️ 为什么不能只有一行 `spawnSync(..., stdio:'pipe')`（2026-10-12，0731 增补方案在受限环境下暴露）：
 *   在 DSH 的文件沙箱（Windows）里，`child_process.spawn` **打开管道**会被拒（EPERM，errno -4048），
 *   而 `spawnSync` 遇到 spawn 失败时返回 **`status: null`、`error.code = 'EPERM'`**。本文件的判定是
 *   `r.status === 0`，于是 `null` 被记成"失败"——**54 条子检查会在 0–1ms 内全部变红**，
 *   报告里 `└` 后还没有任何输出（因为根本没跑起来）。那不是被测代码的回归，是"测试没跑"。
 *   同一现象已被记录过一次（验证门侧同样的 0ms 全红 + 多一个 `pnpm` 前缀）。
 *
 * 处置原则（与 `scripts/test-narrative-repair.mjs` 对同一 EPERM 边界的既有做法一致）：
 *   **只换传输方式，绝不改断言**。管道被拒时退到"stdout/stderr 重定向到临时文件"，
 *   子进程照常真实执行、退出码照常参与判定；断言、清单、通过标准一个字都没动。
 *   换句话说：这一层保证的只是"检查真的跑了"，不是"检查一定通过"。
 */
function runCheck(cmd) {
  const piped = spawnSync(process.execPath, cmd, {
    cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  // 正常路径（管道可用）逐字节不变。
  if (!(piped.status === null && piped.error && piped.error.code === 'EPERM')) {
    return { status: piped.status, stdout: piped.stdout || '', stderr: piped.stderr || '' };
  }
  // 回退路径：继承 stdio + 文件重定向。临时文件建在仓库内（沙箱允许写工作区）。
  const dir = fs.mkdtempSync(path.join(REPO, '.ci-out-'));
  const outPath = path.join(dir, 'stdout.txt');
  const errPath = path.join(dir, 'stderr.txt');
  try {
    const out = fs.openSync(outPath, 'w');
    const err = fs.openSync(errPath, 'w');
    const r = spawnSync(process.execPath, cmd, {
      cwd: REPO, stdio: ['ignore', out, err], encoding: 'utf8',
    });
    fs.closeSync(out);
    fs.closeSync(err);
    const readOr = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; } };
    return {
      status: r.status,
      stdout: readOr(outPath),
      stderr: readOr(errPath) || (r.error ? `spawn ${r.error.code || r.error.message}` : ''),
    };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 清理失败不掩盖检查结果 */ }
  }
}

/** @type {{name: string, cmd: string[], why: string}[]} */
export const CHECKS = [
  { name: '装配器单元测试（边界与溢出分支）', cmd: ['.p1-baseline/test-assembler.mjs'], why: '上下文装配的唯一入口' },
  { name: '上下文清单/完整性/溯源（含阴性对照）', cmd: ['.p1-baseline/test-context-manifest.mjs'], why: '清单必须与真实发送的上下文一致' },
  { name: '长期记忆主本与阶段窗口', cmd: ['.p1-baseline/test-memory-store.mjs'], why: '离线写入和异步恢复不可相互覆盖，未来记忆不得提前进入上下文' },
  { name: '已有作品阶段编排与离线提交', cmd: ['.p1-baseline/test-outline-integration.mjs'], why: '240 章分配、重试、阶段切换与自动提交需要通过隔离 HTTP 验证' },
  { name: '记忆压缩提示词输入（含阴性对照）', cmd: ['.p1-baseline/test-memory-compress-prompt.mjs'], why: '压缩输入不得只剩标题' },
  { name: '记忆压缩零损失护栏', cmd: ['.p1-baseline/test-memory-compress-guard.mjs'], why: '实体覆盖率下限' },
  { name: '模型自压缩的零损失护栏', cmd: ['.p1-baseline/test-agent-memory-guard.mjs'], why: '人设/工具描述同源' },
  { name: '确定性连续性预检（真值表 + 阴性对照）', cmd: ['.p1-baseline/test-continuity-guard.mjs'], why: '机器能判的部分先算掉' },
  { name: '每任务独立默认模型（吞吐回到 2 的前提）', cmd: ['.p1-baseline/test-task-settings.mjs'], why: 'dsh 0.1.7 的补丁层语义' },
  { name: '常驻热备池（协议 + 池策略，注入假 dsh）', cmd: ['.p1-baseline/test-harness-pool.mjs'], why: '冷启动重叠' },
  { name: 'dsh 启动路径（预构建优先 + 防陈旧）', cmd: ['.p1-baseline/test-dsh-launch.mjs'], why: '启动耗时与正确性' },
  { name: '编辑距离离线测试', cmd: ['.p1-baseline/test-edit-distance.mjs'], why: '记忆采纳效果度量' },
  { name: '召回缺口不得静默', cmd: ['.p1-baseline/test-recall-gap.mjs'], why: '缺口要显式占位' },
  { name: '同步闸门（在途同步 vs 移除的竞态）', cmd: ['.p1-baseline/test-sync-gate.mjs'], why: '孤儿记忆目录' },
  { name: 'OpenViking 同步（删除/差量/退出冲刷，零计费）', cmd: ['.p1-baseline/test-openviking-sync.mjs'], why: '章节删除必须删远端文件、未变更不重写、退出前冲刷合并队列（P1-02/P1-03/P2-08/P3-08）' },
  { name: '上下文缓存按外部状态失效', cmd: ['.p1-baseline/test-context-cache.mjs'], why: '缓存不得给出陈旧上下文' },
  { name: '模型档位·强度补偿·长任务超时', cmd: ['.p1-baseline/test-policy-tiers.mjs'], why: '策略单点' },
  { name: '模型切换互斥语义', cmd: ['.p1-baseline/test-model-switch-gate.mjs'], why: '决定实际吞吐 1 还是 2' },
  { name: '闸门断言离线阴性对照', cmd: ['.p1-baseline/test-gate-assert.mjs'], why: '隔离断言本身要能被验证' },
  { name: 'harness 子进程环境契约（隔离实例不得回落 3737）', cmd: ['.p1-baseline/test-harness-env.mjs'], why: '测试不得打到作者实例' },
  { name: '查回路径静态核对（每层声明 + 工具真实存在）', cmd: ['.p1-baseline/verify-retrieval-map.mjs'], why: '凡裁剪必可查回' },
  { name: '层规格常量单点核对', cmd: ['.p1-baseline/verify-layer-constants.mjs'], why: '常量不得各写一份' },
  { name: 'AI 全分支核对（0 处绕过策略）', cmd: ['.p1-baseline/verify-ai-branches.mjs'], why: '路由必须走策略表' },
  { name: '命名任务的作业接线（静态）', cmd: ['.p1-baseline/verify-named-jobs.mjs'], why: '进度/取消/落库' },
  { name: '自动压缩开关（默认关闭，"不打开不花钱"）', cmd: ['.p1-baseline/verify-auto-compress.mjs'], why: '默认行为不得悄悄改' },
  { name: '插件工具面与版本一致', cmd: ['.p1-baseline/verify-plugin-tools.mjs'], why: '插件契约' },
  { name: '模型侧写入边界（非法 action / 组合 / 未知字段，含阴性对照）', cmd: ['.p1-baseline/test-agent-write-boundary.mjs'], why: '未知动作不得落入写入；审批边界的前置' },
  { name: '作者审批执行边界（HTTP 隔离实例：单次消费/过期/撤销/基线/跨书/事务原子）', cmd: ['.p1-baseline/test-approval-boundary.mjs'], why: '模型侧写入必须有可校验的授权边界' },
  { name: '整次采纳原子边界（HTTP 隔离实例：单事务/幂等键/回滚/outbox 恢复）', cmd: ['.p1-baseline/test-adopt-atomic.mjs'], why: '正文+提案+投影必须同生共死' },
  { name: 'OV 召回来源边界（HTTP 隔离实例 + 本地 OV stub：跨书/未来章/候选/rebuild 范围证明）', cmd: ['.p1-baseline/test-ov-recall-boundary.mjs'], why: '召回内容进上下文前必须证明来源，破坏性操作必须证明范围' },
  { name: '运行时上下文贡献记录（隔离实例 + OV stub：结构可审计/来源感知去重/默认行为不变）', cmd: ['.p1-baseline/test-context-contributions.mjs'], why: '最终请求里有什么、为什么有、占多少必须可核对' },
  { name: '编辑规则（隔离实例：规则进请求/关闭不进/题材门控/模型侧只读/确定性扫描）', cmd: ['.p1-baseline/test-editing-rules.mjs'], why: '三档编辑与七项能力必须有真实请求证据，不能只看开关' },
  { name: 'AI 味检测与改写复核（离线纯函数 + 隔离实例 + 插件桩，零计费）', cmd: ['.p1-baseline/test-ai-flavor.mjs'], why: 'novel_ai_flavor 只读不改正文：检测汇总既有判据、作者能力开关不可被请求体覆盖、改写复核报减少/新增/残留与数字锁' },
  { name: '叙事结构判据（真实两版正文：正例 / 负例 / 静默姿态）', cmd: ['.p1-baseline/probe-story-shape-20261008.mjs'], why: '叙事结构判据必须在作者真实语料上取证：正例要响、负例与静默姿态要不响，三类缺一不可（只跑负例证明不了规则是活的）' },
  { name: '修稿安全门禁事实锁（正例 / 负例 / 门禁姿态）', cmd: ['.p1-baseline/probe-fact-lock-20261008.mjs'], why: '编号撞号与单点改名必须硬拦，同时不得误拦合法补丁（底稿自带矛盾不拦、无人物卡时判据静默）' },
  { name: '第四批确定性判据（作者真实两版正文）', cmd: ['.p1-baseline/probe-scan-round4-20261008.mjs'], why: '跨 ≥3 段重复 / 编号冲突 / 百分比合计 / 转场桥不得在真实文本上误报或漏报' },
  { name: '长正文分段（计划/覆盖清单/断点续跑/越界拒绝，零计费）', cmd: ['.p1-baseline/test-long-text.mjs'], why: '整章目标正文不得被 slice，且必须能证明处理完整' },
  { name: '作者样文/文风档案/三级意图（隔离实例：上限/过期/证据预算/冲突呈现/模型侧只读/不进事实）', cmd: ['.p1-baseline/test-author-style.mjs'], why: '样文是风格证据，绝不能变成本书事实' },
  { name: '披露派生视图（隔离实例：分层/角色知识边界/时点/回滚/指纹，零计费）', cmd: ['.p1-baseline/test-disclosure.mjs'], why: '读者知道什么必须按角色与时点重算，不能笼统外推' },
  { name: '剧情分支沙盘（隔离实例：候选形状/差异判据/知识边界/采纳只写蓝图/stale 复核/取消恢复，零计费）', cmd: ['.p1-baseline/test-branch-sandbox.mjs'], why: '候选不是本书事实：未采纳不得进正典，重新采纳必须先复核' },
  { name: '导入安全隔离（隔离实例：TXT/MD/EPUB 基线不倒退 + 路径穿越/symlink/压缩炸弹/编码/上限安全失败 + 零半导入 + 传输层 413 可见，零计费）', cmd: ['.p1-baseline/test-import-guard.mjs'], why: '导入文件是不可信输入：先校验后写入，失败不得留下半导入状态' },
  { name: '导入后重建（隔离实例：分批规划/批次基线/断点续跑或重试/候选不落正式状态/确认按批原子/只读 SQLite 阴性对照，零计费）', cmd: ['.p1-baseline/test-import-rebuild.mjs'], why: '重建结果先是候选；确认必须是作者动作且按批原子，不留半套状态' },
  { name: '共享资料库导入链（隔离实例 + OV stub：扫描/计划/开关/dry-run→confirm/幂等/查回/删除/总闸关闭，零计费）', cmd: ['.p1-baseline/test-library-import.mjs'], why: '资料是共享资料而非本书事实：导入必须先计划后确认，模型侧不可写' },
  { name: '检索计划（离线单测：确定性/有界/白名单拒绝/分批先汇总后装配/失败隔离/缓存键含索引 schema 版本/两类计数分开，零计费）', cmd: ['.p1-baseline/test-retrieval-plan.mjs'], why: '计划只准备 buildNovelContext 的输入：先汇总后装配，不得并行直塞；索引查询次数与资料召回次数不得混算' },
  { name: '方向驱动检索集成（隔离实例 + OV stub：A–F 全链路：默认零召回 / defer 不查 / 方向单次召回 / 索引版本驱动缓存失效 / 计划不改装配 / 两组计数分离，零计费）', cmd: ['.p1-baseline/test-direction-retrieval.mjs'], why: '缓存键必须含方向 hash 与索引版本；E 不得绕过唯一装配；C 与 D/E 的计数分开计' },
  { name: '资料索引单测（离线：候选最相关优先 / 截断在排序之后 / 上限有界 / 词法分数方向 / sha 增量与跳过 / 重建幂等 / 空查询状态码，零计费）', cmd: ['.p1-baseline/test-library-index.mjs'], why: '「先廉价缩小候选」的排序方向与截断顺序必须可离线复现：LIMIT 先于排序、分数方向写反这类缺陷不会让集成测试变红' },
  { name: '迁移幂等与损坏库（空库建表 73 张 / 重复启动不漂移不丢行 / 旧库只读指纹 / 损坏库响亮失败不篡改原文件，零计费）', cmd: ['.p1-baseline/test-migration-idempotent.mjs'], why: '新 migration 必须在空库、重复启动与失败场景下都正确' },
  { name: 'Host Contract 契约测试（代码↔契约 / 文档↔契约 / 边界 / 旧库兼容）', cmd: ['.p1-baseline/test-host-contract.mjs'], why: '冻结的宿主契约不得漂移' },
  { name: '时态故事状态重构总入口（离线：reducer/原子归约/章序/历史隔离/完整性/保存接线（自托管隔离实例 + 本机假模型）/未启用零写入，零计费）', cmd: ['scripts/test-temporal-refactor.mjs'], why: 'T1–T8 的统一状态底座：清单为空或任一子套件失败必须非零退出；保存入口接线证据不许用 mock 冒充（06 走真实 HTTP + 真实后台调度，模型端点指向本机假模型）' },
  { name: '叙事性专项修复总入口（离线：补丁协议 v2 的 P/E02/R 类 + 冻结样本 + 2026-10-09 审查回归，零计费）', cmd: ['scripts/test-narrative-repair.mjs'], why: '《叙事性专项修复》E01/E02 与审查修复的判定面：显式删除、精确跨度、按段落级门禁、schema 严格性、组合门禁、越权与 stale、阶段化规则、协议模块缺失姿态，都必须在离线可复现；清单为空必须非零退出' },
  // 单独一条，便于失败归因到具体方案（N01–N36）；它同时也在总入口的清单里，重复执行是刻意的。
  { name: '六项审稿漏修与语义闭环（N01–N36：半修/漏修/改错位置/跨资料未核验 + 分母/复修/终验，零计费）', cmd: ['tests/narrative-repair/18-six-issue-closure.test.mjs'], why: 'Q01 只删「四行」必须 PARTIAL；Q03 原文未动必须 FAIL（模型谎报 pass 也不行）；Q04 只删动作词必须 UNRELATED_CHANGE；Q05 待外部核验不得改正文凑数字；Q06 旁人提普通大学不算主角决定；已 PASS 项不被后续复修冲掉' },
  // 《逐项验收卡死》2026-10-22：判"只解决局部"之后必须还有可执行的下一步。
  { name: '逐项验收卡死出口（V00–V39：复修入口/轮次预算守卫/剩余证据扩范围/已知遗留/复验额度按候选版本，零计费）', cmd: ['tests/narrative-repair/19-partial-repair-entry.test.mjs'], why: 'PARTIAL_CANDIDATE 不得只有合并/导出/返回三条路：复修按钮必须存在并写明条数与付费口径；轮次用尽/超预算/全是人处理项时必须置灰且写清原因；复验额度必须按候选 hash 给（改过候选就能验、同一份不重复付费）；「接受遗留」只记账不得判通过' },
  // 2026-10-23 本轮审稿回放：9 条问题的终态 / 改错位置 / 多子条件只做一半 / 无关反例。
  { name: '本轮审稿—修稿—终验回放（A01–A37：9 条逐项终态/改错位置/半修/底稿 hash/无关反例，零计费）', cmd: ['tests/narrative-repair/20-review-round-20261023.test.mjs'], why: 'R-0001 原句未动不得 PASS；R-0002 只删一处太阳 ⇒ PARTIAL；R-0003 只删「羡慕」⇒ WRONG_TARGET + UNRELATED_CHANGE；R-0005 只删短信 ⇒ FAIL、只压评定单 ⇒ PASS；R-0009 模型谎称 PASS 也必须 FAIL；「一直在打电话/一直拖到」不得被当作解释或心理反例；审稿底本指纹与前端快照同算法、老报告读时派生不重写' },
  { name: '编码检查判据自检（含阴性对照）', cmd: ['.p1-baseline/check-utf8.mjs', '--self-test'], why: '中文仓库的编码纪律' },
  // dsh-novel-quality-auditor 阶段 1（2026-10-21）：审稿 issue 身份链 ID-01…ID-13。
  // 单独成条的原因：它是后续所有"精确修复/逐项终验"的前提，失败必须能一眼归因，
  // 而不是混在几千行的前端回归里。DOM 形态的 ID-08/09/12 在 frontend-test.mjs 里。
  { name: '审稿身份链 ID-01…ID-13（review.v3：显式/同序/断链/重复/legacy/选择映射，零计费）', cmd: ['scripts/quality-auditor/verify-id-chain.mjs'], why: 'issue.id 与 finding.id 必须全程一致：选中 id 找不到 finding 时必须 fail-closed（禁止静默退回空证据 legacy）；旧报告只生成 LEGACY 稳定 id 且 evidence_status=legacy_missing' },
  // dsh-novel-quality-auditor 阶段 2：审计契约/数据库/API（CT-01…CT-12）。
  { name: '质量审计契约 CT-01…CT-12（隔离实例：三张表/状态机/token/幂等/体积/取消/重启恢复，零计费）', cmd: ['scripts/quality-auditor/test-contracts.mjs'], why: 'run 状态机只能由服务端事务推进：插件不能跳态；token 只存 hash 且绑定范围；跨作品/过期 token 必须 401；重复 final 相同摘要幂等、不同摘要冲突；契约不合法时不留半条账本' },
  // 独立复核误报修复（2026-10-22）：反例相关性 + 缺字段可定位 + RESULT_RECEIVED≠可合并。
  { name: '复核反例相关性与缺字段诊断 AUD-01…AUD-08（不相干证据不得冒充反例，零计费）', cmd: ['scripts/quality-auditor/test-relevance.mjs'], why: '拿"平头男生一直说话"否掉"系统播报克制"必须判 INVALID_RELEVANCE；DISPUTED 无逐字反例必须阻断并逐字段说明；收到结果不得直接合并' },
  // 逐项验收子条件（方案 §5）：一项问题拆成多条独立判据，再按固定规则合成。
  { name: '逐项验收子条件合成 REV-03…REV-11（硬失败优先/缺资料不上调/全过才 PASS，零计费）', cmd: ['scripts/quality-auditor/test-acceptance-checks.mjs'], why: 'R-0004 只删了重复叹息、主角状态仍不可见时必须 PARTIAL；硬条件 FAIL 不得被模型 PASS 覆盖；context 未确认不得自动上调；子条件形状非法必须逐字段拒绝' },
  // dsh-novel-quality-auditor 阶段 5/8：六项/八项样本端到端（固定裁决、外部 runner、零计费）。
  { name: '质量审计端到端 E2E（六项/八项样本：逐项终态/定向复修/全部完成判定/候选 hash→STALE，零计费）', cmd: ['scripts/quality-auditor/test-e2e.mjs'], why: '每个已选项必须有唯一终态；只有 PARTIAL/FAIL 进入定向复修；任一非 PASS 不得显示全部完成；候选 hash 变化旧审计立即 STALE' },
  { name: '审计插件内置化（只读状态/dry-run 不落盘/缺依赖三分支，零计费）', cmd: ['scripts/quality-auditor/test-provision.mjs'], why: '插件没装时必须能说清缺什么、给可执行命令；安装必须幂等且先备份 profile；dry-run 不得写盘' },
  { name: '日志差集归因判据自检', cmd: ['.p1-baseline/diff-log-noise.mjs', '--self-test'], why: '正常增长不得判红' },
  { name: '花钱总闸归属判据自检（本地假端点自证 / 未归属判红）', cmd: ['.p1-baseline/audit-llm-calls.mjs', '--self-test'], why: '零计费探针不得被误判成花钱，未归属的调用不得放过' },
  { name: '回滚矩阵工具自检', cmd: ['.p1-baseline/revert-matrix.mjs', '--self-test'], why: '认得出冲突才算可用' },
  { name: 'P6 切换器离线测试', cmd: ['.p6-cutover/test-cutover.mjs'], why: '锚点对账 + 幂等' },
  { name: '全量快照工具离线测试', cmd: ['.p6-cutover/test-snapshot.mjs'], why: '快照自洽' },
  // ⚠️ 阶段映射核对**故意不在这里**（实测证据，2026-09-24）：它的判据是「相对基线的改动集」，
  // 而 CI 的检出要么是合并后的树（改动集为空）、要么没有 origin/main 可比（退回 HEAD），
  // 于是全仓改动集=0 → 推导出的回滚档全变 independent，与声明的 shared 冲突 → 恒红 7 条。
  // 它是**提交前**的核对工具（需要「未提交的工作区」这个前提），跑在 verify-all 与本地流程里。
  { name: '前端执行验证（vm + DOM 桩）', cmd: ['frontend-test.mjs'], why: '界面契约' },
  // 一键成书 · AI 模式（v1.3.x）：
  //   · 单元/引擎层：价格与 usage 口径、SQLite 账本、逐章链路、质量修复、预算/次数上限、断点恢复；
  //   · HTTP 端到端：真启动隔离实例 + 本机假 provider（固定 usage），覆盖向导/预检/逐章/SSE/导出/安全。
  // 两条都是零计费、无外部依赖。
  { name: '一键成书 AI 模式（离线：价格/账本/引擎/预算/断点恢复，零计费）', cmd: ['scripts/test-one-click-book-ai.mjs'], why: '"AI 模式"不能拿离线 compose 冒充：必须证明逐章调用、质量门禁、预算与断点都不重复付费' },
  { name: '一键成书 AI 模式 HTTP 端到端（隔离实例 + 伪 provider：向导/逐章/SSE/用量/导出/安全，零计费）', cmd: ['scripts/test-one-click-book-ai-http.mjs'], why: '复用现有 callAIStream/buildNovelContext 的真实接线只有走 HTTP 才能证明；同时验证作者通道/跨源拒绝与导出 hash 门禁' },
  // 2026-12-21《时光秘境》源码完善：T1 章题完整性（F016）与 T2 整书审读纯模块。
  // 两条都只测纯函数/导出写出器 + 临时目录，不调模型、零计费。
  { name: '一键成书章题完整性（F016：唯一章题规则 / 开头重复章题去一行 / 五格式同题，零计费）', cmd: ['scripts/test-one-click-book-export-headings.mjs'], why: 'TXT 叠成“第 N 章 第 N 章”、MD 正文无独立章题：五种导出格式必须共用同一章题规则且恰好输出一次' },
  { name: '一键成书整书审读纯模块（60000 字符上限 / 提示词全章 / 逐字证据核验 / 稳定哈希 / 阻断判定，零计费）', cmd: ['scripts/test-one-click-book-book-audit.mjs'], why: '审读是模型辅助发现：超限不得调用或截断、伪造/跨范围/单章证据必须剔除、只有 confirmed+blocker/major 阻断、非法输出不得退化成通过' },
  // 2026-12-22《时光秘境》一键成书优化 P0-1：事实账本纯函数 + 持久化（离线夹具 + 临时 SQLite，零计费）。
  { name: '一键成书事实账本（P0-1：F001/F003/F004/F006/F008 夹具冲突 / 证据唯一命中 / pending_author 不覆盖 / 事实块预算 / 存储事务，零计费）', cmd: ['scripts/test-one-click-book-fact-ledger.mjs'], why: '跨章一致性不能靠模型记忆：物件/规则/称法/空间/承诺必须落成带逐字证据的结构化账本，冲突进修复/阻断、相反新规则不静默覆盖' },
  // 2026-12-22 一键成书优化 P1-1：上下文/canon/状态接线（隔离实例 + 本机 fake provider，零计费）。
  { name: '一键成书上下文/状态接线（P1-1：canon 关键词注入 / 角色去重与状态保留 / 事件伏笔窗口 / CONTEXT 审计字段 / story_state 告警 / 无 goal 收窄，零计费）', cmd: ['scripts/test-one-click-book-wiring.mjs'], why: '写进 canon 的规则必须真的进后文上下文、角色不能重复、story_state 空/待确认不得静默、无 goal 章不得注入 240 章全量大纲' },
  // 2026-12-22 一键成书优化 P1-2：作者确认后的局部修订闭环（纯模块，零计费）。
  { name: '一键成书整书审读局部修订（P1-2：hash 不符/重复与整章 target/must_keep 重叠/original 不匹配/CAS 冲突/数字对比/失败不改库，零计费）', cmd: ['scripts/test-one-click-book-book-audit-repair.mjs'], why: '审读确认后的局部修订必须逐条可回滚：补丁只改授权目标、失败绝不整章重写、修后数字与保护项不得漂移' },
  // 运行时 DSH 修复的纯函数层与 harness 隔离选项（2026-12-17）：不 spawn 真实 dsh、零计费。
  { name: '一键成书运行时 DSH 修复通道（离线 fake：runtime-fix 解析/提示词/指纹 + harness 隔离选项，零计费）', cmd: ['scripts/test-one-click-book-runtime-fix.mjs'], why: 'DSH 修复提示词/字段白名单与信封回显/covers 不重不漏/指纹幂等与只读隔离补丁必须是可离线复现的判据；真实 dsh 子进程不在离线 CI 发起' },
  // 2026-12-19 题材内自由发挥 + 设定/伏笔自动入典 + 网文手感 + 检索来源红线：
  // 五条都是零模型、临时数据目录；ci-offline-checks 自身也负责隔离真实 data/。
  { name: '题材边界 / 统一设定变更集 / 手动与一键成书自动入典 / 回滚（离线 + 隔离 HTTP，零计费）', cmd: ['scripts/test-canon-core.mjs'], why: '题材是唯一内容硬门禁；题材内 AI 全权修改设定、角色、伏笔必须经统一变更集原子生效、可回滚；旧请求与旧实验兼容' },
  { name: '独立验收：题材内全权 + 手动审阅重生成 + 一键成书 + 叙事手感 + 来源红线（隔离实例 + 假模型，零计费）', cmd: ['scripts/test-canon-boundary.mjs'], why: 'G5 独立端到端验收：协议/事务/断点恢复/来源审计/旧库升级不能只靠实现组自证' },
  { name: '叙事手感 / 多线织入 / 自埋伏笔核心（离线纯函数，零计费）', cmd: ['scripts/test-narrative-core.mjs'], why: '有功能的闲笔/玩梗/腹黑/支线触点不设配额、不强制每章；支线不泄露后续章目标；自埋伏笔 0–2 条去重' },
  { name: 'AI 味红线来源目录（全网取证：每条规则可回查来源摘录 + 正负例，零计费）', cmd: ['scripts/test-ai-flavor-redlines.mjs'], why: '新增红线只认检索结果；无来源/摘录不命中/格式函数错误必须红' },
  { name: '红线目录扫描接入与旧库迁移（新库 seed/旧库只追加/format 扫描/来源字段/紧凑契约，零计费）', cmd: ['scripts/test-redline-scan.mjs'], why: '红线扫描与写作契约同源；旧库升级不得覆盖作者自定义/作品级覆盖/关闭项' },
  // v1.2.0（2026-10-18）P01–P16 修复的回归总入口：每项修复一个分套件，任一失败即非零退出。
  { name: 'v1.2.0 修复回归（P01–P16：权限边界/原子性/入口安全/启动就绪/outbox/fencing/AI 隐私/输入校验，零计费）', cmd: ['.p1-baseline/test-1018-hardening.mjs'], why: '方案 §P01–P16 的验收断言必须可离线复现：失败请求零副作用、未授权模型操作 0 次成功、旧 attempt 不覆盖新结果、追踪不落正文' },
  // v1.2.1（2026-10-18）审稿质量闭环：finding.v2 / 多热点授权 / 逐条语义验收 / 闭环状态 / 回执与插件只读工具。
  // R-01…R-30 的覆盖表在总入口里：26 条有断言归属 + 4 条显式 SKIP（理由写进输出；skipped 不算 passed）。
  { name: 'v1.2.1 审稿质量闭环回归（R-01–R-30：finding.v2/多热点/语义验收/闭环/回执，零计费）', cmd: ['.p1-baseline/test-1019-revision-closure.mjs'], why: '补丁数 ≠ 修复数、候选稿 ≠ 已入库：每条 R 项必须有断言归属或显式 SKIP；"语义未运行"不得判 resolved' },
  // v1.2.2（2026-10-18）：自动二次复修 + P1 增强 + 外部插件真实联调。
  // R-24/25/26 依赖兄弟仓库（CI 干净检出没有）→ 套件内**显式 SKIP** 并打印原因，不把"没跑"记成通过。
  { name: 'v1.2.2 P1-1 词条版本化（追加式版本 + 回滚 + 版本验收，零计费）', cmd: ['.p1-baseline/test-1021-entry-versioning.mjs'], why: '词条引用必须能说清"按哪一版判定"；回滚不删历史；模型通道不得回滚' },
  { name: 'v1.2.2 P1-2 道具状态链（章级迁移 + 逐字证据 + 验收，零计费）', cmd: ['.p1-baseline/test-1022-prop-chain.mjs'], why: '状态迁移必须有正文证据；状态不符/证据丢失不得判通过' },
  { name: 'v1.2.2 P1-3 伏笔自动登记（deferred → 待确认候选，零计费）', cmd: ['.p1-baseline/test-1023-foreshadow-autoregister.mjs'], why: '只登记 pending 候选，不写事件账本；幂等去重与上限' },
  { name: 'v1.2.2 R-24/25/26 外部插件真实联调（拉起工坊 + 双插件 + C 账本隔离，零计费）', cmd: ['.p1-baseline/test-1020-dsh-real-integration.mjs'], why: '外部插件行为不在本仓库，缺前置时显式 SKIP；有前置时必须真跑（真实 Cordis 上下文）' },
  // v1.2.4（2026-10-18）：两轮真实章稿夹具 + 统一终验出口 / 语义覆盖 / 审稿工作区 / 时态设置页。
  // 顺序刻意是"先有失败样本，再有新判据"：夹具先证明旧缺陷能被识别，终验器再证明能被拦住。
  { name: 'v1.2.4 两轮真实章稿夹具（A01–A08 / B01–B08：旧缺陷必须能被识别，零计费）', cmd: ['.p1-baseline/test-1024-chapter-fixtures.mjs'], why: '"修了一个句子就说这一项修好了"必须被测试抓住：证据未消除/该出现的字面缺失/必须保留被删 → 模型说 pass 也不通过' },
  { name: 'v1.2.4 统一终验出口（单段↔分段等价 / 语义覆盖完备 / 审稿工作区 / 时态设置，零计费）', cmd: ['.p1-baseline/test-1025-finalize.mjs'], why: '两条修稿路径必须同一套判据；未跑语义不得计入通过；分段合并无证明不得 VERIFIED_CANDIDATE' },
  // v1.2.4 补全轮：P1 三项（时间线/词条强弱/运行记录）+ P2 四项（趋势/档案/效果统计/模板）+ 跨边界证据。
  { name: 'v1.2.4 P1 时间线 / 词条强弱 / 运行记录可恢复（零计费）', cmd: ['.p1-baseline/test-1026-timeline-canon-store.mjs'], why: '时序矛盾必须结构化判定；词条 hard/soft 分开；刷新不复活失效授权、也不赠送复验额度' },
  { name: 'v1.2.4 P2 质量趋势 / 规则档案 / 效果统计 / 跨边界证据（零计费）', cmd: ['.p1-baseline/test-1027-quality-insights.mjs'], why: '样本不足不给趋势；档案只补缺省且不削弱门禁；统计不把未跑语义计入分母' },
  // v1.2.5（2026-10-18）：用作者这次的 I01–I08 样本钉住"审稿发现问题但修稿未完成"的判定口径。
  // 与 test-1024 的分工：A/B 夹具证明旧缺陷能被识别；本套件证明**这一次的 6/1/1** 与
  // I03（完全漏修）/ I04（跨段部分修复）必须分别落到 FAIL 与 PARTIAL，且分母恒为已选数。
  { name: 'v1.2.5 I01–I08 修稿闭环（RT 矩阵：漏修/部分修复/全量重验/追踪脱敏，零计费）', cmd: ['.p1-baseline/test-1029-i03-i04-closure.mjs'], why: 'I03 原文未改必须 FAIL、I04 只改一句不得 PASS；复修不得冲掉先前 PASS；勾选 8 条分母不得变 7' },
  // v1.3.0 UI 方案：单行入口四态 / 四阶段 / 三维状态 / 摘要恒等式 / 未复验≠PASS。
  // 真实浏览器多宽度验收另由 .p1-baseline/browser-acceptance-v130.mjs 承担（需要活实例，不在离线清单）。
  { name: 'v1.3.0 UI 闭环纯函数（入口四态/四阶段/三维/摘要恒等式，零计费）', cmd: ['.p1-baseline/test-1030-ui-closure.mjs'], why: '补丁已应用≠问题解决；未语义复验不得显示完成；N=P+F+U+B 必须闭合' },
  { name: 'v1.3.1 写作截断/质检诊断（finish_reason 贯通/跳过原因/短稿不误判，零计费）', cmd: ['.p1-baseline/test-1031-writing-quality.mjs'], why: 'done≠写完；质检解析失败≠无 issues；输出上限的短稿不得判 ok' },
  { name: 'v1.2.4 DSH 联调 / 真实写回 / 备份恢复演练（隔离实例，零计费）', cmd: ['.p1-baseline/test-1028-integration-drills.mjs'], why: '外层只读消费 v3 回执；作者合并不变量守恒；备份能直接当数据目录启动' },
  { name: '工具与环境配置链（OpenViking 凭证 / dsh 仓库 / 全局写入）', cmd: ['env-tools-test.mjs'], why: '环境自检卡' },
  // NSDSH S01：隔离夹具 / 阶段运行器 / 备份演练的专项套件。
  // ⚠️ 在 DSH 受限文件沙箱里，本套件内部再起子进程时会撞上"禁止管道 stdio"，
  // 现象是子进程输出里的 `spawn EPERM`（errno -4048）—— 处置是记 **BLOCKED**（环境阻断），
  // 不是回归、也不是 PASS。运行器 `scripts/run-nsdsh-tests.mjs` 自带同进程回退，
  // 所以只有在"回退也不可用"时才会红。见 docs/nsdsh/baseline.md §7/§8。
  { name: '剧情线/人物弧路由离线断言（隔离实例：403/归属/幂等/回填/人物弧，零计费）', cmd: ['.p1-baseline/test-plotline-routes.mjs'], why: 'P2-11：451 行新分层此前只有"表存在性"被覆盖，6 个端点行为零断言' },
  { name: 'NSDSH 阶段门禁（隔离夹具/阶段运行器/备份演练，零计费）', cmd: ['scripts/run-nsdsh-tests.mjs'], why: 'NSDSH 各阶段的隔离与验收底座：清单为空或任一套件失败必须非零退出' },
];

const only = (() => { const i = process.argv.indexOf('--only'); return i >= 0 ? process.argv[i + 1] : ''; })();
const list = only ? CHECKS.filter((c) => c.name.includes(only)) : CHECKS;
// `--only` 拼错/写成空串时过滤结果是空数组，循环一条都不跑 → 合计「通过 0 / 未通过 0」+ exit 0。
// 那是**空清单判绿**：与项目其它套件（run-nsdsh-tests.mjs「清单为空必须非零退出」）的纪律冲突，
// 也让"我只跑了一条而且它通过了吗"这种提问得到一个假的肯定。空清单按未通过处理。
if (only && list.length === 0) {
  console.log(`✗ --only "${only}" 没有匹配到任何检查（本清单共 ${CHECKS.length} 条）：空清单不能判绿`);
}

const results = [];
// 整个执行段包在 try/finally 里：无论中途抛错还是正常跑完，哨兵目录都会在 finally 被清掉。
try {
  // 重跑（默认**关**：NOVELSTUDIO_CI_RETRY=1 显式开启）：
  // 存在它的理由——隔离实例检查在高负载下会偶发「实例未就绪 / VirtualAlloc」；
  // 但 AGENTS.md §6 的纪律是「skipped 不等于 passed」「不得用重试掩盖抖动」，而 CI YAML
  // 早已显式设 0。默认开着会让本地"全绿"与提交后的真实状态不是同一件事：
  // 2026-12-08 审查（P2-12）指出本文件的默认值与这条纪律相反，故默认改为 0。
  // 纪律不变：**只重跑，不改断言**；重跑通过必须在结论里如实标出（不掩盖抖动）。
  const retryLimit = Math.max(0, Number(process.env.NOVELSTUDIO_CI_RETRY ?? 0) || 0);
  for (const c of list) {
    const t0 = Date.now();
    // 走到 runCheck：管道可用时与旧写法逐字节等价；管道被沙箱拒时改用文件重定向重跑，
    // 从而把"检查没跑起来"（status=null）与"检查真的失败"区分开。
    let r = runCheck(c.cmd);
    const firstResult = r;
    let retried = false;
    let firstStatus = r.status;
    // n 默认 1（重跑留痕只要最后一句）；失败归因用 3：见下面 if (!ok) 的说明。
    const tailOf = (result, n = 1) => (result.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(' ｜ ');
    const errOf = (result) => (result.stderr || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 3).join(' | ');
    if (r.status !== 0 && retryLimit > 0) {
      retried = true;
      // 首轮失败必须留痕：只写"重跑后通过"会让间歇性回归无法归因（P2-04）。
      console.log(`    ↻ 首次未通过，重跑一次（只重跑，不改断言）；首轮尾部：${tailOf(firstResult).slice(0, 200) || '（无输出）'}`);
      r = runCheck(c.cmd);
    }
    const ms = Date.now() - t0;
    const ok = r.status === 0;
    results.push({ ...c, ok, ms, retried, firstStatus, firstTail: retried ? tailOf(firstResult) : '' });
    console.log(`${ok ? '✓' : '✗'} ${c.name}（${ms}ms）${retried && ok ? ' ⚠ 重跑后通过（首次失败）' : ''}`);
    if (!ok) {
      // 只取最后一行会把真因顶掉：run-nsdsh-tests.mjs 先打「未通过套件」、后打「跳过套件」，
      // 于是失败+有 skip 时结尾恒显示「跳过套件」——历史上已因此把一次真实竞态误归因为
      // 「套件顺序/端口抖动」。这里取最后 3 行，让"到底哪条红、为什么红"不被挤掉。
      console.log(`    └ ${tailOf(r, 3).slice(0, 600)}`);
      const err = errOf(r);
      if (err) console.log(`    └ stderr: ${err.slice(0, 300)}`);
    }
  }

  const bad = results.filter((r) => !r.ok);
  const retriedOk = results.filter((r) => r.ok && r.retried);
  console.log(`\n合计：通过 ${results.length - bad.length} / 未通过 ${bad.length}${retriedOk.length ? ` / 重跑后通过 ${retriedOk.length}` : ''}（共 ${results.length} 条，零计费）`);
  if (retriedOk.length) console.log(`其中 ${retriedOk.length} 条是重跑后通过（首次失败，属时序抖动）：` + retriedOk.map((b) => `${b.name}（首轮尾部：${String(b.firstTail || '').slice(0, 120) || '无输出'}）`).join('; '));
  if (bad.length) console.log('未通过：' + bad.map((b) => b.name).join('; '));
  // 清单为空（只有 --only 全不匹配这一种可能）同样判红：见上面的空清单说明。
  process.exitCode = (bad.length || results.length === 0) ? 1 : 0;

  // 真实库哨兵复核放在汇总之后：检查本身失败时也要先看到失败清单，再看隔离判定。
  const dbCheck = checkRealDbAfterRun();
  if (!dbCheck.changed) {
    console.log(`真实库三件套未被触碰：${formatDbSignature(dbCheck.after)}（哨兵目录=${SENTINEL_DIR}）[判定模式：${JUDGE_MODE_LABEL}]`);
  } else {
    console.log(`✗ 真实库被改动：${REAL_DB}`);
    for (let i = 0; i < REAL_DB_FILES.length; i += 1) {
      const b = realDbBefore[i] || {};
      const a = dbCheck.after[i] || {};
      if (!!b.exists === !!a.exists && b.mtimeMs === a.mtimeMs && b.size === a.size
        && (b.hash || a.hash) === (a.hash || b.hash) && b.error === a.error) continue;
      const fmt = (s) => (s.exists ? `${s.mtimeMs}/${s.size}/${s.hash || 'hash-未核实'}` : (s.error ? `读不到(${s.error})` : 'missing'));
      console.log(`    ${path.basename(REAL_DB_FILES[i])}：${fmt(b)} → ${fmt(a)}`);
    }
    if (JUDGE_MODE === 'hard') {
      console.log(`    [判定模式：${JUDGE_MODE_LABEL}] → 变化按 CI 污染判红`);
      process.exitCode = 1;
    } else {
      console.log(`    [判定模式：${JUDGE_MODE_LABEL}] → 无法归因到本套件，本次不判红`);
    }
  }
} finally {
  cleanupSentinel();
}
