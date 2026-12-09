/**
 * scripts/quality-auditor/harness.mjs —— 审计套件的公共装置（隔离实例 + 真实 HTTP + 临时数据目录）。
 *
 * 纪律（与 scripts/ci-isolated-run.mjs、tests/narrative-repair/harness.mjs 一致）：
 *   · 每个用例都打**真实 HTTP**、查**真实 SQLite**，不接受"读源码看有没有写"；
 *   · 零计费：所有审计都用 start:false（外部 runner 模式），不拉起模型；
 *   · 退出码是唯一判据；零用例 = 失败。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureAuditPluginInstalled, PLUGIN_NAME } from '../../ai/quality-auditor/provision.mjs';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function tempDir(prefix = 'novel-qa-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch (_) { /* Windows 偶发占用：忽略 */ }
}

/**
 * 干净环境（CI / 干净 checkout）没有作者的 `~/.dsh` novel profile，而"创建审计"的产品前置
 * 就是审计插件已装。这里在**临时 HOME** 里物化一个最小 novel profile，并调用产品自己的
 * 安装器把插件装进去；`startServer` 继承 process.env，因此被测实例也看到这份 profile。
 *
 * 为什么不 SKIP：这些套件测的是契约/端到端裁决，不是"作者的机器装没装"。用临时 profile
 * 让同一份断言在干净 CI 上照跑，才不会把真实回归藏进 SKIP。
 */
export function provisionIsolatedDshHome() {
  const home = tempDir('novel-qa-home-');
  const dispose = () => {
    // 先摘链接再删目录：junction 指向仓库源码，删目录不能顺着链接走。
    // ⚠ 2026-12-09（审查 P2-22）：Windows 上 junction 是**目录重解析点**——`unlinkSync` 对它
    // 恒定抛 EPERM（`lstatSync().isSymbolicLink()` 也是 false），所以旧写法其实是死代码，
    // 注释里"用 unlinkSync 摘链接"的说法也是错的。`rmSync` 才是对的：它只删链接本身，
    // 不跟随目标（实测仓库源码目录完好）。
    const link = join(home, '.dsh', 'profiles', 'node_modules', PLUGIN_NAME);
    try {
      rmSync(link, { force: true });
    } catch (e) {
      if (e && e.code !== 'ENOENT') process.stderr.write(`[harness] 摘除临时 profile 链接失败（可忽略，稍后由 cleanup 处理）：${e.code || e.message}\n`);
    }
    cleanup(home);
  };
  process.on('exit', dispose); // 先注册再安装：安装失败也不会把临时 HOME 留在磁盘上
  const profileDir = join(home, '.dsh', 'profiles', 'novel');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'novel', private: true, dependencies: {}, dsh: { profile: { bundles: [] } },
  }, null, 4) + '\n', 'utf8');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const out = ensureAuditPluginInstalled();
  if (!out.ok || out.status?.ready !== true) {
    dispose();
    throw new Error(`临时 dsh profile 安装失败：${out.error || JSON.stringify(out.status)}`);
  }
  return { home, dispose };
}

export function freePort() {
  return new Promise((res) => {
    const probe = net.createServer();
    probe.once('error', () => res(5600 + (process.pid % 400)));
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => res(p));
    });
  });
}

export function startServer({ port, dataDir, env = {} } = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(port),
      NOVELSTUDIO_DATA_DIR: dataDir,
      NOVELSTUDIO_OV_DISABLED: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = { text: '' };
  child.stdout.on('data', (c) => { log.text += c; });
  child.stderr.on('data', (c) => { log.text += c; });
  return { child, log, port, dataDir, base: `http://127.0.0.1:${port}` };
}

export async function waitReady(base, tries = 240) { // 80→240：高负载下 12s 不够（超时是环境问题，不是断言失败）
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) {
        const ready = await fetch(`${base}/api/readiness`, { signal: AbortSignal.timeout(1500) });
        if (ready.status === 200) return true;
      }
    } catch (_) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

export async function stopServer(handle) {
  if (!handle || !handle.child) return;
  try { handle.child.kill(); } catch (_) { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 200));
}

/** JSON 请求。 */
export async function jfetch(base, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, data, text };
}

/**
 * 固定样本：正文、蓝图、带逐字引用的初审报告。
 * 引用必须真的出现在正文里 —— 这不是"测试数据随便写"，而是契约本身（quote 必须逐字存在）。
 */
export const ARTICLE = [
  '第一章 雨夜',
  '',
  '陈默推开门，雨声一下子涌进来。他把伞靠在门边，屋里只有一盏灯。',
  '',
  '“你迟到了。”林清雪说。她没有抬头，指尖停在纸页上。',
  '',
  '陈默在桌边坐下。雨点砸在窗上，像有人在数数。他第三次想起那封信，',
  '信上说三天后见，可今天已经是第四天。',
  '',
  '“线索断了。”他说。',
  '',
  '林清雪终于抬眼。她把纸推过来，纸角被水洇开一片。',
].join('\n');

export const BLUEPRINT = '本章应完成：陈默与林清雪碰头、确认线索断裂、引出三天之约的疑点。';

export const INITIAL_REPORT = {
  schema_version: 'review.v3',
  summary: '本章完成度中等：氛围足，但时间线与重复解释有明显问题。',
  strengths: ['雨夜氛围具体'],
  deferred: [],
  issues: [
    { id: 'R-0001', text: '时间线自相矛盾（三天后见 / 已经是第四天）', source: 'initial_review', link_mode: 'explicit', finding_id: 'R-0001' },
    { id: 'R-0002', text: '“数数”的比喻后文没有承接，像模板句', source: 'initial_review', link_mode: 'explicit', finding_id: 'R-0002' },
  ],
  findings: [
    {
      id: 'R-0001', title: '时间线自相矛盾', type: 'temporal', severity: 'high', confidence: 0.9,
      explanation: '三天后见与第四天冲突',
      evidence: [{ quote: '信上说三天后见，可今天已经是第四天。', role: 'candidate_edit' }],
      acceptance: { rule: '时间线必须自洽（要么改成三天内，要么说明已经过了三天）', preserve: ['林清雪'] },
    },
    {
      id: 'R-0002', title: '模板化比喻', type: 'style', severity: 'medium', confidence: 0.8,
      explanation: '雨点像有人在数数，没有承接',
      evidence: [{ quote: '像有人在数数', role: 'candidate_edit' }],
      acceptance: { rule: '不得再用“像有人在数数”这类模板比喻', preserve: [] },
    },
  ],
};

/** 写一份可复核的初审（走真实 PUT /novel/review）。 */
export async function seedReview(base, chapterId) {
  return jfetch(base, '/api/novel/review', {
    method: 'PUT',
    body: {
      chapter_id: chapterId,
      base_text: ARTICLE,
      base_hash: 'sha256:fixture-base',
      report: INITIAL_REPORT,
    },
  });
}
