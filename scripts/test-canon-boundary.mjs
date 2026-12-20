#!/usr/bin/env node
/**
 * scripts/test-canon-boundary.mjs —— G5 独立验收脚本（零模型、零计费、临时数据目录）。
 *
 * 覆盖（契约 .dsh/evidence/approved-20261219-contract.md §0/§2/§3/§5/§6/§7/§8/§9）：
 *   A. 题材边界：realistic 现实模式禁词（魔法/系统/异能/修仙…）；推断/保存；AI 不能改题材边界本身；
 *      玄幻允许宗门/功法；作者设定可被题材内 AI 修改/归档并可恢复；
 *   B. 统一变更集：9 个 target 的 add/update/remove/resolve、角色归档可恢复、before/after 记录、
 *      apply 幂等、revert 恢复、revise（edit/reject/note → feedback → 新 revision）、越界整批拒绝；
 *   C. 手动链路（隔离 HTTP 实例）：题材契约 GET/PUT、manual draft → PATCH → revise → feedback →
 *      新 revision 生效 → adopt 原子应用；不存在变更集/跨作品/非法决策/题材越界整次回滚；旧 adopt 兼容；
 *   D. 一键成书链路：真实 HTTP 实例 + fake OpenAI provider（零计费）跑 2 章：blueprint canon_changes
 *      → stage → prose 提示词含草稿正典块 → proposal canon_changes → append → commit 事务内应用；
 *      下一章上下文可见；越界变更在正文前阻断且不落库；commit.mjs 事务回滚/幂等/摘要兼容；
 *      sourced 红线只做建议级、legacy 红线命中 ≥3 仍阻断；
 *   E. 叙事模块：默认手感差异（mystery/history meme off）、闲笔/玩梗/腹黑/支线触点不设配额、
 *      不强制每章、支线停滞优先且不泄露后续章目标、自埋伏笔 0–2/过滤/去重；
 *   F. 红线取证与扫描：SOURCED 红线每条有来源且可在来源摘录中命中；来源数 ≥10；format 正例；
 *      /api/novel/scan 命中带 sourced 标志；旧库升级保留自定义/覆盖/关闭项且不重复追加；
 *      style_contract ≤4000（实际 ≤3900）且关键 sourced pattern 仍在；
 *   G. 文档/来源审计：docs/ai-flavor-redline-sources.md 记录检索日期/关键词/URL/摘录/映射。
 *
 * 只写临时目录（mkdtempSync），不碰真实 data/；不占 3737 端口（随机端口）；结束时清理子进程与临时目录。
 * 用法：node scripts/test-canon-boundary.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-canon-boundary-'));
const STORE_DIR = path.join(ROOT, 'store');
const MANUAL_DIR = path.join(ROOT, 'manual-http');
const OCB_DIR = path.join(ROOT, 'ocb-http');
const OLD_REDLINE_DIR = path.join(ROOT, 'old-redline');
const TMPDIR = path.join(ROOT, 'tmp');
for (const d of [STORE_DIR, MANUAL_DIR, OCB_DIR, OLD_REDLINE_DIR, TMPDIR]) fs.mkdirSync(d, { recursive: true });

const sha256 = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function assert(cond, message) { if (!cond) throw new Error(message || '断言失败'); }
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || '不相等'}：实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}
function captureError(fn) {
  try { fn(); return null; } catch (e) { return e; }
}
async function api(base, method, pathname, body = null, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}
async function startServer(dataDir, extraEnv = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(port),
      NOVELSTUDIO_DATA_DIR: dataDir,
      NOVELSTUDIO_OCB_ROOT: path.join(ROOT, 'book-project'),
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      TEMP: TMPDIR,
      TMP: TMPDIR,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (c) => { log = (log + String(c)).slice(-60000); });
  proc.stderr.on('data', (c) => { log = (log + String(c)).slice(-60000); });
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > 45000) throw new Error(`隔离实例未就绪\n${log.slice(-3000)}`);
    if (proc.exitCode !== null) throw new Error(`隔离实例提前退出（code=${proc.exitCode}）\n${log.slice(-3000)}`);
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) });
      const json = await res.json();
      if (res.status === 200 && json.ready === true) break;
    } catch { /* 未监听 */ }
    await sleep(200);
  }
  return { proc, base, log: () => log };
}
async function stopServer(proc) {
  if (!proc) return;
  const exited = new Promise((resolve) => { proc.once('exit', () => resolve(true)); });
  try { proc.kill('SIGTERM'); } catch { /* 已退出 */ }
  const timedOut = await Promise.race([exited.then(() => false), sleep(5000).then(() => true)]);
  if (timedOut) { try { proc.kill('SIGKILL'); } catch { /* 忽略 */ } await sleep(200); }
}
async function waitRun(base, runId, timeoutMs = 90000) {
  const started = Date.now();
  let last = null;
  for (;;) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`运行未在 ${timeoutMs}ms 内结束（最后状态 ${last && last.status}${last && last.failure_code ? ` / ${last.failure_code}` : ''}）`);
    }
    const r = await api(base, 'GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`);
    if (r.status !== 200 || !r.json) throw new Error(`读取运行失败：HTTP ${r.status} ${r.text.slice(0, 300)}`);
    last = r.json.run;
    if (['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(last.status)) return r.json;
    await sleep(200);
  }
}

// 被测模块（db.js 必须在设置 NOVELSTUDIO_DATA_DIR 之后动态 import）
process.env.NOVELSTUDIO_DATA_DIR = STORE_DIR;
process.env.NOVELSTUDIO_OV_DISABLED = '1';
const genre = await import('../ai/genre/contract.mjs');
const changesMod = await import('../ai/canon/changes.mjs');
const storeMod = await import('../ai/canon/store.mjs');
const dbMod = await import('../db.js');
const db = dbMod.db;
const withTx = dbMod.withTransaction;
const canonStore = storeMod.createCanonStore({ db, withTx });
const rhythm = await import('../ai/narrative/rhythm.mjs');
const threads = await import('../ai/narrative/threads.mjs');
const foreshadow = await import('../ai/narrative/foreshadow.mjs');
const narrative = await import('../ai/narrative/index.mjs');
const redlinesMod = await import('../ai/editing/ai-flavor-redlines.mjs');
const formatsMod = await import('../ai/editing/ai-flavor-formats.mjs');
const catalogMod = await import('../ai/editing/redline-catalog.mjs');
const engineMod = await import('../ai/one-click-book/autopilot/engine.mjs');
const commitMod = await import('../ai/one-click-book/autopilot/commit.mjs');

function insertWork(title, description, patch = {}) {
  db.prepare('INSERT INTO works (title, description) VALUES (?, ?)').run(title, description);
  const id = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
  const cols = Object.keys(patch);
  if (cols.length) {
    db.prepare(`UPDATE works SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => patch[c]), id);
  }
  return id;
}
function insertChapter(workId, title, content = '') {
  db.prepare('INSERT INTO chapters (work_id, title, content, position) VALUES (?, ?, ?, 0)').run(workId, title, content);
  return Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
}
const countSets = (workId) => Number(db.prepare('SELECT COUNT(*) AS n FROM setting_change_sets WHERE work_id = ?').get(workId).n);

// ════════════════════════════════════════════════════════════════════════════
// A. 题材边界
// ════════════════════════════════════════════════════════════════════════════
console.log('【A. 题材边界：现实禁词 / 推断 / AI 不得改边界 / 玄幻放行 / 作者设定可改】');
try {
  const realisticRomance = genre.resolveWorkContract({ genre: 'romance', world_mode: 'realistic' });
  ok('A1 现实言情契约：romance / realistic 且有禁词表',
    realisticRomance.genre_id === 'romance' && realisticRomance.world_mode === 'realistic'
    && Array.isArray(realisticRomance.forbidden_terms) && realisticRomance.forbidden_terms.length >= 15,
    `${realisticRomance.genre_id}/${realisticRomance.world_mode} terms=${(realisticRomance.forbidden_terms || []).length}`);

  const mustBan = ['魔法', '法术', '灵力', '修真', '修仙', '系统', '异能', '技能面板', '妖', '仙', '魔', '神兽', '灵气', '丹药', '法力', '元力', '斗气'];
  const missed = mustBan.filter((w) => !realisticRomance.forbidden_terms.includes(w));
  ok('A2 现实模式禁词覆盖契约列出的常见超自然词', missed.length === 0, missed.join('、'));
  // NR-01：单字 妖/仙/魔 与通用词 系统 只在强信号幻想/系统文形态下命中（现实普通词如 妖娆/妖魔化/神仙日子/
  // 司法系统/重装系统/系统提示 默认放行），因此这里用每个禁词的代表性强信号文本验证"每个契约词仍可命中"。
  const mustBanExample = {
    系统: '他绑定了系统。',
    妖: '他遇到了妖怪。',
    仙: '他要修仙。',
    魔: '他学会了魔法。',
  };
  const notRejected = mustBan.filter((w) => {
    const v = genre.genreViolationOf(realisticRomance, mustBanExample[w] || `这段文字里出现了${w}的痕迹。`);
    return !(v && v.ok === false && v.code === 'GENRE_BOUNDARY_VIOLATION' && Array.isArray(v.terms) && v.terms.length > 0);
  });
  ok('A3 现实言情里每个禁词都触发 GENRE_BOUNDARY_VIOLATION', notRejected.length === 0, notRejected.join('、'));
  ok('A4 现实题材正常生活文本不误报',
    genre.genreViolationOf(realisticRomance, '她把钥匙放在桌上，说明天再过来拿。') === null);

  const inferredRomance = genre.inferWorkContract({ title: '契约婚约：先婚后爱', description: '现代都市里的契约婚姻。' });
  ok('A5 作品文本推断：契约婚约 → romance / realistic（inferred）',
    inferredRomance.genre === 'romance' && inferredRomance.world_mode === 'realistic' && inferredRomance.inferred === true,
    `${inferredRomance.genre}/${inferredRomance.world_mode}`);
  const inferredXuan = genre.inferWorkContract({ title: '修仙问道', description: '少年踏入仙门，灵气充盈。' });
  ok('A6 作品文本推断：修仙问道 → xuanhuan / high_fantasy',
    inferredXuan.genre === 'xuanhuan' && inferredXuan.world_mode === 'high_fantasy' && inferredXuan.inferred === true,
    `${inferredXuan.genre}/${inferredXuan.world_mode}`);
  const savedWins = genre.resolveWorkContract({ title: '一纸修仙婚约', description: '宗门仙尊先婚后爱', genre: 'romance', world_mode: 'realistic' });
  ok('A7 resolveWorkContract：库里已存 genre/world_mode 优先于文本推断（不写库）',
    savedWins.genre_id === 'romance' && savedWins.world_mode === 'realistic' && savedWins.inferred === false,
    `${savedWins.genre_id}/${savedWins.world_mode}/${savedWins.source}`);
  ok('A8 手感 tone：始终四键，非法值回 light，high 合法',
    genre.TONE_KEYS.length === 4
    && genre.normalizeTone({ humor: 'high', meme: 'bogus' }).humor === 'high'
    && genre.normalizeTone({ humor: 'high', meme: 'bogus' }).meme === 'light'
    && genre.normalizeTone({}).slack === 'light');

  // AI 不能通过 change set 修改题材边界本身：没有 genre/work 类 target。
  const workA = insertWork('契约婚约：先婚后爱', '现代都市里的契约婚姻，先婚后爱。');
  const chapterA = insertChapter(workA, '第一章', '旧正文');
  ok('A9 统一变更协议没有 genre/work/genre_contract 目标（题材边界不在 AI 可写目标里）',
    !changesMod.CANON_TARGETS.some((t) => ['genre', 'work', 'world_mode', 'genre_contract', 'work_genre'].includes(t))
    && changesMod.CANON_TARGETS.length === 9,
    changesMod.CANON_TARGETS.join(','));
  const attemptGenre = captureError(() => canonStore.createChangeSet({
    workId: workA, chapterId: chapterA,
    changes: [{ op: 'update', target: 'genre', data: { genre: 'xuanhuan', world_mode: 'high_fantasy' } }],
  }));
  ok('A10 change set 尝试改 target=genre → 拒绝 UNKNOWN_TARGET（不静默忽略）',
    attemptGenre && attemptGenre.code === 'CHANGES_INVALID'
    && (attemptGenre.errors || []).some((e) => e.code === 'UNKNOWN_TARGET'),
    attemptGenre ? `${attemptGenre.code} ${JSON.stringify(attemptGenre.errors || [])}` : '未抛错');
  const attemptWork = captureError(() => canonStore.createChangeSet({
    workId: workA, chapterId: chapterA,
    changes: [{ op: 'update', target: 'work', id: workA, data: { genre: 'xuanhuan' } }],
  }));
  ok('A11 change set 尝试改 target=work → 拒绝 UNKNOWN_TARGET', attemptWork && attemptWork.code === 'CHANGES_INVALID');
  const workARow = db.prepare('SELECT * FROM works WHERE id = ?').get(workA);
  ok('A12 上述尝试后 works 的题材边界列未被改动（仍空=未设置）',
    String(workARow.genre || '') === '' && String(workARow.world_mode || '') === '' && countSets(workA) === 0,
    JSON.stringify({ genre: workARow.genre, world_mode: workARow.world_mode, sets: countSets(workA) }));

  // 建立题材边界：保存（模拟作者），再验证越界变更被整批拒绝。
  db.prepare("UPDATE works SET genre = 'romance', world_mode = 'realistic', genre_source = 'manual' WHERE id = ?").run(workA);
  const beforeCountA = countSets(workA);
  const mixed = captureError(() => canonStore.createChangeSet({
    workId: workA, chapterId: chapterA,
    changes: [
      { op: 'add', target: 'term', data: { title: '正常术语', content: '没有越界词' } },
      { op: 'add', target: 'world_entry', data: { title: '禁术', content: '她修炼魔法并觉醒了异能' } },
    ],
  }));
  ok('A13 现实言情变更里出现魔法/异能 → GENRE_BOUNDARY_VIOLATION（整批拒绝）',
    mixed && mixed.code === 'GENRE_BOUNDARY_VIOLATION' && mixed.status === 400 && String(mixed.message).includes('越过题材边界'),
    mixed ? `${mixed.code}/${mixed.status}/${mixed.message}` : '未抛错');
  ok('A14 越界整批拒绝后：无半条变更集、正常项也未落库、无禁术词条',
    countSets(workA) === beforeCountA
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '正常术语'").get(workA)
    && !db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '禁术'").get(workA),
    `sets=${countSets(workA)}`);
  const srcErr = captureError(() => canonStore.createChangeSet({
    workId: workA, chapterId: chapterA, sourceText: '她挥动法杖，灵气汇聚，系统提示音响起。', changes: [],
  }));
  ok('A15 来源文本命中越界词 → 拒绝', srcErr && srcErr.code === 'GENRE_BOUNDARY_VIOLATION');

  // 玄幻允许新宗门 / 功法类设定。
  const workX = insertWork('青云仙途', '少年踏入仙门，修炼宗门功法，灵气充盈。');
  const chapterX = insertChapter(workX, '第一章', '');
  const contractX = genre.resolveWorkContract(db.prepare('SELECT * FROM works WHERE id = ?').get(workX));
  const setX = canonStore.createChangeSet({
    workId: workX, chapterId: chapterX, summary: '玄幻宗门设定',
    changes: [
      { op: 'add', target: 'world_entry', data: { title: '青云宗', content: '修炼宗门功法，御剑飞行，吸纳灵气。' }, reason: '新宗门', evidence: '第一章' },
      { op: 'add', target: 'term', data: { title: '御剑术', content: '以灵力御剑的功法' }, reason: '功法', evidence: '第一章' },
    ],
  });
  const appliedX = canonStore.applyChangeSet(setX.change_set.id);
  ok('A16 玄幻作品（xuanhuan/high_fantasy）允许新增宗门/功法设定并应用',
    contractX.genre_id === 'xuanhuan' && contractX.world_mode === 'high_fantasy'
    && appliedX.ok === true && appliedX.applied.length === 2
    && Boolean(db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '青云宗'").get(workX))
    && Boolean(db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '御剑术'").get(workX)),
    `${contractX.genre_id}/${contractX.world_mode} applied=${appliedX.applied.length}`);

  // 作者设定可被题材内 AI 修改/删除（归档）并可恢复。
  db.prepare("INSERT INTO characters (work_id, name, identity, background, status) VALUES (?, '林川', '记者', '跑社会新闻', '在职')").run(workA);
  const authorChar = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '林川'").get(workA);
  db.prepare("INSERT INTO characters (work_id, name, identity, status) VALUES (?, '老周', '站长', '退休')").run(workA);
  const authorChar2 = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '老周'").get(workA);
  const setAuth = canonStore.createChangeSet({
    workId: workA, chapterId: chapterA, summary: '作者设定可改',
    changes: [
      { op: 'update', target: 'character', name: '林川', data: { identity: '调查记者', status: '受伤' }, reason: '剧情发展', evidence: '第二章' },
      { op: 'remove', target: 'character', name: '老周', reason: '退场', evidence: '第二章' },
    ],
  });
  const appliedAuth = canonStore.applyChangeSet(setAuth.change_set.id);
  const linAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(authorChar.id));
  const zhouAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(authorChar2.id));
  ok('A17 作者设定可被题材内 AI 修改/归档（老周 archived=1 且行仍保留）',
    appliedAuth.ok === true && linAfter.identity === '调查记者' && linAfter.status === '受伤'
    && Number(zhouAfter.archived) === 1 && zhouAfter.name === '老周',
    JSON.stringify({ lin: linAfter.identity, archived: zhouAfter.archived }));
  const revertedAuth = canonStore.revertChangeSet(setAuth.change_set.id);
  const linReverted = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(authorChar.id));
  const zhouReverted = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(authorChar2.id));
  ok('A18 归档可恢复（revert 后老周 archived=0，林川身份恢复）',
    revertedAuth.ok === true && revertedAuth.overwritten === false
    && Number(zhouReverted.archived) === 0 && linReverted.identity === '记者' && linReverted.status === '在职',
    JSON.stringify({ archived: zhouReverted.archived, identity: linReverted.identity }));
} catch (e) {
  ok('A 题材边界', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// B. 统一变更集：全 target / before-after / 幂等 / revert / revise / 整批拒绝
// ════════════════════════════════════════════════════════════════════════════
console.log('【B. 统一变更集：全 target、before/after、幂等、回滚、修订、反馈、越界整批拒绝】');
try {
  const workB = insertWork('旧站台', '都市悬疑：记者追查旧站台。');
  const chapterB = insertChapter(workB, '第一章', '旧正文');
  const contractB = genre.resolveWorkContract(db.prepare('SELECT * FROM works WHERE id = ?').get(workB));
  assert(contractB.world_mode === 'realistic', `workB 应为 realistic，实际 ${contractB.world_mode}`);

  const set1 = canonStore.createChangeSet({
    workId: workB, chapterId: chapterB, summary: '第一章初设',
    changes: [
      { op: 'add', target: 'character', data: { name: '张三', identity: '普通职员', background: '入职三年', status: '在职' }, reason: '登场', evidence: '正文第一段' },
      { op: 'add', target: 'character', data: { name: '李四', identity: '部门主管' }, reason: '登场', evidence: '正文第一段' },
      { op: 'add', target: 'character_relation', lookup: { from: '张三', to: '李四' }, data: { relation: '朋友', description: '亦师亦友' } },
      { op: 'add', target: 'character_knowledge', lookup: { character: '张三' }, data: { fact_key: '身世', state: 'known', note: '知道自己的出身' } },
      { op: 'add', target: 'world_entry', data: { title: '旧站台规则', content: '夜班车后开门', keywords: ['站台', '夜班车'], priority: 80, is_pinned: true } },
      { op: 'add', target: 'term', data: { title: '术语甲', content: '术语解释', tags: ['甲', '乙'] } },
      { op: 'add', target: 'plotline', data: { title: '主线甲', kind: 'main', summary: '追查旧站台' } },
      { op: 'add', target: 'foreshadow', data: { summary: '神秘车票' }, reason: '埋线', evidence: '第一章末尾' },
      { op: 'add', target: 'story_event', data: { kind: 'event', summary: '初遇' } },
      { op: 'add', target: 'story_memory', data: { summary: '故事开始于旧站台。' } },
    ],
  });
  const set1Id = set1.change_set.id;
  const items1 = set1.change_set.items;
  ok('B1 一次创建覆盖全部 9 个 target（10 条 add），draft/revision=1',
    set1.change_set.status === 'draft' && set1.change_set.revision === 1 && items1.length === 10
    && new Set(items1.map((i) => i.target)).size === 9,
    `items=${items1.length} targets=${new Set(items1.map((i) => i.target)).size}`);
  ok('B2 草稿项带 before/after 预览（add：before 空、after 含可读载荷；seq 递增）',
    items1[0].before && Object.keys(items1[0].before).length === 0
    && items1[0].after.name === '张三' && items1[0].seq === 1 && items1[9].seq === 10
    && items1.every((it) => it.before_json && it.after_json),
    JSON.stringify({ before: items1[0].before, after: items1[0].after, seq: items1[0].seq }));

  const applied1 = canonStore.applyChangeSet(set1Id);
  const charZ = Number(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '张三'").get(workB).id);
  const charL = Number(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '李四'").get(workB).id);
  const weId = Number(db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '旧站台规则'").get(workB).id);
  const termId = Number(db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '术语甲'").get(workB).id);
  const plotId = Number(db.prepare("SELECT id FROM plotlines WHERE work_id = ? AND title = '主线甲'").get(workB).id);
  const fsRow = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND kind = 'foreshadow'").get(workB);
  const evRow = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND kind = 'event'").get(workB);
  const memRow = db.prepare('SELECT * FROM story_memories WHERE work_id = ?').get(workB);
  const relRow = db.prepare('SELECT * FROM character_relations WHERE work_id = ?').get(workB);
  const knowRow = db.prepare('SELECT * FROM character_knowledge WHERE work_id = ?').get(workB);
  ok('B3 apply 成功：10 条 applied、status=applied',
    applied1.ok === true && applied1.applied.length === 10 && applied1.change_set.status === 'applied',
    `applied=${applied1.applied.length} status=${applied1.change_set.status}`);
  ok('B4 角色 / 关系 / 知识边界落库正确',
    db.prepare('SELECT identity, status, archived FROM characters WHERE id = ?').get(charZ).identity === '普通职员'
    && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(charL).archived) === 0
    && Number(relRow.from_character_id) === charZ && Number(relRow.to_character_id) === charL && relRow.relation === '朋友'
    && Number(knowRow.character_id) === charZ && knowRow.fact_key === '身世' && knowRow.state === 'known',
    JSON.stringify({ rel: [relRow.from_character_id, relRow.to_character_id], know: knowRow.fact_key }));
  const weRow = db.prepare('SELECT * FROM world_entries WHERE id = ?').get(weId);
  const termRow = db.prepare('SELECT * FROM terms WHERE id = ?').get(termId);
  const plotRow = db.prepare('SELECT * FROM plotlines WHERE id = ?').get(plotId);
  ok('B5 world_entry / term / plotline / foreshadow / story_event / story_memory 落库正确',
    weRow.content === '夜班车后开门' && weRow.keywords === '站台,夜班车' && Number(weRow.priority) === 80 && Number(weRow.is_pinned) === 1
    && termRow.tags === '甲,乙' && plotRow.kind === 'main' && plotRow.summary === '追查旧站台'
    && fsRow.kind === 'foreshadow' && fsRow.foreshadow_status === 'open' && Number(fsRow.chapter_id) === chapterB && fsRow.summary === '神秘车票'
    && evRow.kind === 'event' && evRow.summary === '初遇'
    && memRow.summary === '故事开始于旧站台。',
    JSON.stringify({ we: [weRow.keywords, weRow.priority], fs: fsRow.foreshadow_status }));

  const applied1Again = canonStore.applyChangeSet(set1Id);
  ok('B6 apply 幂等：已 applied 再 apply 返回 idempotent=true 且不重复建角色',
    applied1Again.idempotent === true && applied1Again.applied.length === 10
    && Number(db.prepare("SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND name = '张三'").get(workB).n) === 1,
    JSON.stringify({ idem: applied1Again.idempotent, zhang: db.prepare("SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND name = '张三'").get(workB).n }));

  // update / remove / resolve + 修改前完整行写入 before_json
  const set2 = canonStore.createChangeSet({
    workId: workB, chapterId: chapterB, summary: '第二章变动',
    changes: [
      { op: 'update', target: 'character', name: '张三', data: { status: '受伤' }, reason: '受伤', evidence: '第二章' },
      { op: 'remove', target: 'character', name: '李四', reason: '退场归档', evidence: '第二章' },
      { op: 'update', target: 'character_relation', lookup: { from: '张三', to: '李四' }, data: { description: '并肩作战' } },
      { op: 'update', target: 'character_knowledge', lookup: { character: '张三', fact_key: '身世' }, data: { state: 'suspected', note: '只知道一半' } },
      { op: 'update', target: 'world_entry', name: '旧站台规则', data: { content: '规则已更新', priority: 99 } },
      { op: 'remove', target: 'term', name: '术语甲' },
      { op: 'update', target: 'plotline', name: '主线甲', data: { summary: '主线推进' } },
      { op: 'resolve', target: 'foreshadow', name: '神秘车票', data: {} },
      { op: 'update', target: 'story_event', id: Number(evRow.id), data: { summary: '初遇（修订）' } },
      { op: 'update', target: 'story_memory', data: { delta: '第二章的新进展' } },
    ],
  });
  const set2Id = set2.change_set.id;
  const applied2 = canonStore.applyChangeSet(set2Id);
  const set2After = canonStore.getChangeSet(set2Id);
  const itemZ = set2After.items.find((i) => i.target === 'character' && i.op === 'update');
  const itemL = set2After.items.find((i) => i.target === 'character' && i.op === 'remove');
  const itemWe = set2After.items.find((i) => i.target === 'world_entry');
  const itemFs = set2After.items.find((i) => i.target === 'foreshadow');
  ok('B7 update/remove/resolve 10 条应用成功',
    applied2.ok === true && applied2.applied.length === 10 && set2After.status === 'applied',
    `applied=${applied2.applied.length}`);
  ok('B8 before/after 记录：update 项的 before 是变更前完整行、after 是应用后状态',
    itemZ && itemZ.before.status === '在职' && itemZ.before.name === '张三' && itemZ.after.status === '受伤'
    && itemWe && itemWe.before.content === '夜班车后开门' && itemWe.after.content === '规则已更新' && itemWe.after.priority === 99
    && itemFs && itemFs.before.foreshadow_status === 'open' && itemFs.after.foreshadow_status === 'resolved'
    && itemL && itemL.before.name === '李四' && Number(itemL.after.archived) === 1,
    JSON.stringify({ z: itemZ && [itemZ.before.status, itemZ.after.status], fs: itemFs && [itemFs.before.foreshadow_status, itemFs.after.foreshadow_status], l: itemL && itemL.after.archived }));
  ok('B9 角色 remove 是归档：李四行保留且 archived=1；其他 update/remove 生效',
    Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(charL).archived) === 1
    && Boolean(db.prepare('SELECT id FROM characters WHERE id = ?').get(charL))
    && db.prepare('SELECT status FROM characters WHERE id = ?').get(charZ).status === '受伤'
    && db.prepare('SELECT description FROM character_relations WHERE work_id = ?').get(workB).description === '并肩作战'
    && db.prepare('SELECT state, note FROM character_knowledge WHERE work_id = ?').get(workB).state === 'suspected'
    && !db.prepare('SELECT id FROM terms WHERE id = ?').get(termId)
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotId).summary === '主线推进'
    && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(Number(fsRow.id)).foreshadow_status === 'resolved'
    && db.prepare('SELECT summary FROM story_events WHERE id = ?').get(Number(evRow.id)).summary === '初遇（修订）'
    && db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(workB).summary.includes('第二章的新进展'),
    JSON.stringify({ archived: db.prepare('SELECT archived FROM characters WHERE id = ?').get(charL).archived }));

  const reverted2 = canonStore.revertChangeSet(set2Id);
  const memAfterRevert = db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(workB).summary;
  ok('B10 revert 恢复：角色状态/归档/关系/知识/world_entry/被删 term 整行/剧情线/伏笔/事件/记忆',
    reverted2.ok === true && reverted2.reverted === true && reverted2.overwritten === false
    && reverted2.change_set.status === 'reverted'
    && db.prepare('SELECT status, archived FROM characters WHERE id = ?').get(charZ).status === '在职'
    && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(charL).archived) === 0
    && db.prepare('SELECT description FROM character_relations WHERE work_id = ?').get(workB).description === '亦师亦友'
    && db.prepare('SELECT state, note FROM character_knowledge WHERE work_id = ?').get(workB).state === 'known'
    && db.prepare('SELECT content, priority FROM world_entries WHERE id = ?').get(weId).content === '夜班车后开门'
    && Number(db.prepare('SELECT priority FROM world_entries WHERE id = ?').get(weId).priority) === 80
    && Boolean(db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '术语甲'").get(workB))
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotId).summary === '追查旧站台'
    && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(Number(fsRow.id)).foreshadow_status === 'open'
    && db.prepare('SELECT summary FROM story_events WHERE id = ?').get(Number(evRow.id)).summary === '初遇'
    && memAfterRevert === '故事开始于旧站台。',
    JSON.stringify({ ow: reverted2.overwritten, mem: memAfterRevert.slice(0, 40) }));
  const revertAgainErr = captureError(() => canonStore.revertChangeSet(set2Id));
  ok('B11 仅 applied 可 revert；已 reverted 再 revert → CHANGE_SET_NOT_APPLIED / 409',
    revertAgainErr && revertAgainErr.code === 'CHANGE_SET_NOT_APPLIED' && revertAgainErr.status === 409);

  // revise：edit 进入新条目、reject 不保留、note 写反馈、新 revision +1、旧 set superseded
  const setC = canonStore.createChangeSet({
    workId: workB, chapterId: chapterB, summary: '待确认变更',
    changes: [
      { op: 'add', target: 'world_entry', data: { title: '待定规则', content: '暂定' } },
      { op: 'update', target: 'plotline', name: '主线甲', data: { summary: 'AI 草拟的摘要' } },
      { op: 'add', target: 'character', data: { name: '王五', identity: '同事' } },
    ],
  });
  const setCId = setC.change_set.id;
  const [c0, c1, c2] = setC.change_set.items;
  const revised = canonStore.revise(setCId, {
    decisions: [
      { item_id: c0.id, action: 'reject', note: '不需要这条规则' },
      { item_id: c1.id, action: 'edit', value: { summary: '作者改的摘要' }, note: '语气不对' },
      { item_id: c2.id, action: 'note', note: '这个人先留着' },
    ],
  });
  const newSetId = revised.change_set.id;
  ok('B12 revise：旧 set → superseded；新 set draft / revision=2 / reject 项被剔除（2 条）',
    revised.ok === true && revised.change_set.revision === 2 && revised.change_set.status === 'draft'
    && revised.change_set.items.length === 2 && canonStore.getChangeSet(setCId).status === 'superseded'
    && !revised.change_set.items.some((it) => it.target === 'world_entry'),
    `new=${revised.change_set.items.length} rev=${revised.change_set.revision}`);
  const newPlotItem = revised.change_set.items.find((it) => it.target === 'plotline');
  const newCharItem = revised.change_set.items.find((it) => it.target === 'character');
  ok('B13 revise edit：编辑值进入新条目（after/effective_after 都是作者值）',
    newPlotItem && newPlotItem.after.summary === '作者改的摘要' && newPlotItem.author_action === 'edit'
    && newPlotItem.effective_after.summary === '作者改的摘要'
    && newCharItem && newCharItem.after.name === '王五' && newCharItem.author_action === 'note',
    JSON.stringify({ p: newPlotItem && newPlotItem.after.summary, a: newPlotItem && newPlotItem.author_action }));
  const fbC = canonStore.listFeedback({ workId: workB, limit: 50 });
  const fbActions = revised.feedback.map((f) => f.action).sort();
  ok('B14 revise 写 setting_feedback：reject / edit / note 三条都落库且带作者意见',
    revised.feedback.length === 3 && fbActions.join(',') === 'edit,note,reject'
    && revised.feedback.some((f) => f.action === 'reject' && f.author_note === '不需要这条规则' && f.target === 'world_entry')
    && revised.feedback.some((f) => f.action === 'edit' && f.author_note === '语气不对' && f.author_value && f.author_value.summary === '作者改的摘要')
    && revised.feedback.some((f) => f.action === 'note' && f.author_note === '这个人先留着')
    && fbC.some((f) => f.action === 'reject' && f.author_note === '不需要这条规则')
    && fbC.every((f) => 'id' in f && 'target' in f && 'action' in f && 'ai_value' in f && 'author_value' in f && 'author_note' in f && 'chapter_id' in f),
    JSON.stringify(revised.feedback.map((f) => [f.action, f.author_note, f.target])));

  // 对 revise 新 set 的作者编辑值做题材边界复验：越界编辑值被拒绝且不产生新 revision/反馈。
  const fbCountBefore = canonStore.listFeedback({ workId: workB, limit: 200 }).length;
  const setsBeforeEdit = countSets(workB);
  const badEdit = captureError(() => canonStore.revise(newSetId, {
    decisions: [{ item_id: newPlotItem.id, action: 'edit', value: '她其实是魔法师', note: '越界' }],
  }));
  ok('B15 revise 的作者编辑值越过题材边界 → GENRE_BOUNDARY_VIOLATION，状态不变',
    badEdit && badEdit.code === 'GENRE_BOUNDARY_VIOLATION'
    && canonStore.getChangeSet(newSetId).status === 'draft'
    && canonStore.getChangeSet(newSetId).revision === 2
    && countSets(workB) === setsBeforeEdit
    && canonStore.listFeedback({ workId: workB, limit: 200 }).length === fbCountBefore,
    badEdit ? `${badEdit.code}/${badEdit.status}` : '未抛错');

  const appliedNew = canonStore.applyChangeSet(newSetId);
  ok('B16 新 revision 生效：edit 值写入剧情线、reject 的 world_entry 不建、note 的角色保留并建出',
    appliedNew.ok === true && appliedNew.change_set.status === 'applied'
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotId).summary === '作者改的摘要'
    && !db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '待定规则'").get(workB)
    && Boolean(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '王五'").get(workB)),
    `applied=${appliedNew.applied.length}`);

  // 未知 target/op 与越界混合批次：整批拒绝，不静默丢弃、不落半条。
  const setsBeforeBad = countSets(workB);
  const badBatch = captureError(() => canonStore.createChangeSet({
    workId: workB, chapterId: chapterB,
    changes: [
      { op: 'add', target: 'term', data: { title: '正常术语X', content: '无越界' } },
      { op: 'add', target: 'spaceship', data: { name: '飞船' } },
    ],
  }));
  ok('B17 未知 target 与合法项同批 → CHANGES_INVALID（UNKNOWN_TARGET），不静默丢弃',
    badBatch && badBatch.code === 'CHANGES_INVALID'
    && (badBatch.errors || []).some((e) => e.code === 'UNKNOWN_TARGET')
    && countSets(workB) === setsBeforeBad
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '正常术语X'").get(workB),
    badBatch ? `${badBatch.code} ${JSON.stringify(badBatch.errors || [])}` : '未抛错');
  const badOp = captureError(() => canonStore.createChangeSet({
    workId: workB, chapterId: chapterB, changes: [{ op: 'upsert', target: 'character', data: { name: 'x' } }],
  }));
  const missingLoc = captureError(() => canonStore.createChangeSet({
    workId: workB, chapterId: chapterB, changes: [{ op: 'update', target: 'character', data: { status: 'x' } }],
  }));
  ok('B18 未识别 op / 缺定位信息 → 校验失败（不静默跳过）',
    badOp && badOp.code === 'CHANGES_INVALID' && (badOp.errors || []).some((e) => e.code === 'UNKNOWN_OP')
    && missingLoc && missingLoc.code === 'CHANGES_INVALID' && (missingLoc.errors || []).some((e) => e.code === 'MISSING_LOCATOR'));
  const emptySet = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [] });
  ok('B19 空 changes 允许（生成空 draft set，不报错）',
    emptySet.change_set.status === 'draft' && emptySet.change_set.items.length === 0);
  canonStore.discardChangeSet(emptySet.change_set.id);

  // ── 2026-12-19 审查回归（CR-01/02/07/12）：在 G5 验收脚本里也固定住关键不变量 ──
  ok('B20 CR-01 现实题材普通词（系统管理员/地铁系统/魔术师/魔都/妖娆）不误报；繁體/同义词越界仍命中',
    genre.genreViolationOf(contractB, '系统管理员盯着地铁系统的调度屏，魔术师在魔都的舞台上表演，她笑得妖娆。') === null
    && genre.genreViolationOf(contractB, '他催動靈力，還綁定了系統。')?.code === 'GENRE_BOUNDARY_VIOLATION'
    && genre.genreViolationOf(contractB, '他拥有超能力，主角自带金手指。')?.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({
      safe: genre.genreViolationOf(contractB, '系统管理员盯着地铁系统的调度屏，魔术师在魔都的舞台上表演，她笑得妖娆。')?.terms || null,
      trad: genre.genreViolationOf(contractB, '他催動靈力，還綁定了系統。')?.terms || null,
    }));

  db.prepare("INSERT INTO characters (work_id, name, background, status) VALUES (?, '旧架构师', '资深系统架构师，退休前爱看修仙小说', '在职')").run(workB);
  const oldArch = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '旧架构师'").get(workB);
  const cr02Set = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [{ op: 'remove', target: 'character', name: '旧架构师' }] });
  let cr02Err = null;
  try { canonStore.applyChangeSet(cr02Set.change_set.id); } catch (e) { cr02Err = e; }
  ok('B21 CR-02 旧背景含超自然词的角色 remove 成功（apply 复验只扫本次写入差异，不再扫整行旧文本）',
    !cr02Err && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(Number(oldArch.id)).archived) === 1,
    cr02Err ? `${cr02Err.code} ${cr02Err.message}` : '');

  const cr07Set = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [{ op: 'update', target: 'plotline', name: '主线甲', data: { summary: 'AI 原值' } }] });
  const cr07New = canonStore.revise(cr07Set.change_set.id, { decisions: [{ item_id: cr07Set.change_set.items[0].id, action: 'edit', value: { summary: '作者改的值' } }] });
  canonStore.applyChangeSet(cr07New.change_set.id);
  const cr07Err = captureError(() => canonStore.applyChangeSet(cr07Set.change_set.id));
  ok('B22 CR-07 已 superseded 的旧变更集不可再 apply（409），已应用的新值不被旧 revision 覆盖',
    cr07Err && cr07Err.code === 'CHANGE_SET_NOT_APPLICABLE' && cr07Err.status === 409
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotId).summary === '作者改的值',
    cr07Err ? `${cr07Err.code}/${cr07Err.status}` : '未抛错');

  const cr12Add = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '旧怀表' } }] });
  canonStore.applyChangeSet(cr12Add.change_set.id);
  const cr12Resolve = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [{ op: 'resolve', target: 'foreshadow', name: '旧怀表' }] });
  canonStore.applyChangeSet(cr12Resolve.change_set.id);
  const cr12Again = canonStore.createChangeSet({ workId: workB, chapterId: chapterB, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '旧怀表' } }] });
  canonStore.applyChangeSet(cr12Again.change_set.id);
  ok('B23 CR-12 已 resolved 伏笔同名 add 不静默改回 open（保留 resolved）',
    db.prepare("SELECT foreshadow_status FROM story_events WHERE work_id = ? AND summary = '旧怀表'").get(workB).foreshadow_status === 'resolved'
    && cr12Again.change_set.items[0].after.foreshadow_status === 'resolved');
} catch (e) {
  ok('B 统一变更集', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// C. 手动链路（隔离 HTTP 实例）+ F 的部分扫描/契约检查共用该实例
// ════════════════════════════════════════════════════════════════════════════
console.log('【C. 手动链路（隔离 HTTP）：题材保存 / draft→PATCH→revise→feedback→adopt 原子 / 错误回滚】');
let manualSrv = null;
let manualBase = '';
let manualWorkId = 0;
let manualChapterId = 0;
let observedRomanceRhythm = '';
const AGENT = { 'X-Novel-Agent': '1' };
async function manualApi(method, pathname, body = null, headers = {}) {
  return api(manualBase, method, pathname, body, headers);
}
try {
  manualSrv = await startServer(MANUAL_DIR);
  manualBase = manualSrv.base;

  const w = await manualApi('POST', '/api/works', { title: '契约婚约：先婚后爱', description: '现代都市里的契约婚姻，先婚后爱。' });
  assertEqual(w.status, 201, `创建作品 HTTP ${w.status} ${w.text.slice(0, 200)}`);
  manualWorkId = Number(w.json.id);
  const ch = await manualApi('POST', '/api/chapters', { work_id: manualWorkId, title: '第一章', content: '旧正文' });
  assertEqual(ch.status, 201, `创建章节 HTTP ${ch.status}`);
  manualChapterId = Number(ch.json.id);

  // 题材 GET 推断但不自动写库
  const g0 = await manualApi('GET', `/api/novel/genre_contract?work_id=${manualWorkId}`);
  ok('C1 GET genre_contract：推断 romance/realistic（inferred=true，含 block/feedback）且不自动写库',
    g0.status === 200 && g0.json.contract.genre === 'romance' && g0.json.contract.world_mode === 'realistic'
    && g0.json.contract.inferred === true && typeof g0.json.contract.block === 'string' && g0.json.contract.block.includes('题材边界')
    && Array.isArray(g0.json.feedback)
    && String((await manualApi('GET', `/api/works/${manualWorkId}`)).json.genre || '') === '',
    `${g0.status} ${g0.json && g0.json.contract && `${g0.json.contract.genre}/${g0.json.contract.world_mode}`}`);
  // 模型侧不能改题材边界
  const agentPut = await manualApi('PUT', '/api/novel/genre_contract', { work_id: manualWorkId, genre: 'xuanhuan' }, AGENT);
  ok('C2 PUT genre_contract 模型侧（X-Novel-Agent）→ 403（题材边界只由作者设置）', agentPut.status === 403, `${agentPut.status}`);
  const badPut = await manualApi('PUT', '/api/novel/genre_contract', { work_id: manualWorkId, world_mode: 'god_mode' });
  ok('C3 PUT genre_contract 非法 world_mode → 400 GENRE_INPUT_INVALID', badPut.status === 400 && badPut.json?.code === 'GENRE_INPUT_INVALID');
  const put1 = await manualApi('PUT', '/api/novel/genre_contract', {
    work_id: manualWorkId, genre: 'romance', world_mode: 'realistic',
    tone: { humor: 'medium', meme: 'off', teasing: 'light', slack: 'light' },
  });
  const g1 = await manualApi('GET', `/api/novel/genre_contract?work_id=${manualWorkId}`);
  const wRow = await manualApi('GET', `/api/works/${manualWorkId}`);
  ok('C4 PUT genre_contract 保存并落库（genre/world_mode/tone/source=manual，GET 读回一致）',
    put1.status === 200 && put1.json.contract.genre === 'romance' && put1.json.contract.world_mode === 'realistic'
    && put1.json.contract.tone.humor === 'medium' && put1.json.contract.tone.meme === 'off' && put1.json.contract.source === 'manual'
    && g1.json.contract.genre === 'romance' && g1.json.contract.inferred === false
    && wRow.json.genre === 'romance' && wRow.json.world_mode === 'realistic' && wRow.json.genre_source === 'manual',
    JSON.stringify({ put: put1.status, work: [wRow.json.genre, wRow.json.world_mode, wRow.json.genre_source] }));

  // manual draft：创建 → PATCH 追加
  const cs1 = await manualApi('POST', '/api/novel/canon/change-sets', {
    work_id: manualWorkId, chapter_id: manualChapterId, mode: 'manual', summary: '第一章 AI 设定修改判断',
    changes: [
      { op: 'add', target: 'character', data: { name: '陈默', identity: '记者' }, reason: '新角色登场', evidence: '正文' },
      { op: 'add', target: 'world_entry', data: { title: '旧站台登记簿', content: '登记着夜班车后的访客名字' }, reason: '规则补充', evidence: '正文' },
      { op: 'add', target: 'foreshadow', data: { summary: '旧站台的车票' }, reason: '埋下伏笔', evidence: '正文末尾' },
    ],
  });
  const cs1Id = Number(cs1.json?.change_set?.id) || 0;
  ok('C5 POST change-sets 创建 manual draft（3 条 items，status=draft revision=1）',
    cs1.status === 200 && cs1.json.change_set.mode === 'manual' && cs1.json.change_set.status === 'draft'
    && cs1.json.change_set.revision === 1 && cs1.json.change_set.items.length === 3,
    `${cs1.status} ${cs1.text.slice(0, 200)}`);
  const patch1 = await manualApi('PATCH', `/api/novel/canon/change-sets/${cs1Id}`, {
    append_changes: [{ op: 'add', target: 'character', data: { name: '老周', identity: '站长' }, reason: '成文后补录', evidence: '正文第二段' }],
    summary: '成文后追加变更',
  });
  ok('C6 PATCH 追加成文后 changes（4 条 items、seq 递增、summary 更新）',
    patch1.status === 200 && patch1.json.change_set.items.length === 4
    && patch1.json.change_set.items[3].seq === 4 && patch1.json.change_set.summary === '成文后追加变更',
    `${patch1.status} ${patch1.text.slice(0, 160)}`);

  // revise：拒绝 / 编辑 / 备注 → feedback 落库 → 新 revision
  const items1 = patch1.json.change_set.items;
  const itemChar = items1.find((i) => i.target === 'character' && i.after?.name === '陈默');
  const itemWe = items1.find((i) => i.target === 'world_entry');
  const itemFs = items1.find((i) => i.target === 'foreshadow');
  const rb = await manualApi('POST', `/api/novel/canon/change-sets/${cs1Id}/revise`, {
    decisions: [
      { item_id: itemWe.id, action: 'reject', note: '登记簿这条我暂时不要' },
      { item_id: itemChar.id, action: 'edit', value: { identity: '调查记者' }, note: '身份要准确' },
      { item_id: itemFs.id, action: 'note', note: '车票这条保留，但别写太早' },
    ],
  });
  const cs2 = rb.json?.change_set;
  const cs2Id = Number(cs2?.id) || 0;
  ok('C7 revise：新 draft revision=2，reject 项不保留（3 条），旧 set 变 superseded',
    rb.status === 200 && cs2 && cs2.revision === 2 && cs2.status === 'draft' && cs2.items.length === 3
    && !cs2.items.some((i) => i.target === 'world_entry')
    && (await manualApi('GET', `/api/novel/canon/change-sets/${cs1Id}`)).json.change_set.status === 'superseded',
    `${rb.status} ${rb.text.slice(0, 220)}`);
  const cs2Char = cs2 ? cs2.items.find((i) => i.target === 'character' && i.after?.name === '陈默') : null;
  const cs2Zhou = cs2 ? cs2.items.find((i) => i.target === 'character' && i.after?.name === '老周') : null;
  const cs2Fs = cs2 ? cs2.items.find((i) => i.target === 'foreshadow') : null;
  ok('C8 revise edit 值进入新条目（陈默 identity=调查记者，author_action=edit；老周保留）',
    cs2Char && cs2Char.after.identity === '调查记者' && cs2Char.author_action === 'edit' && cs2Zhou && cs2Zhou.after.name === '老周',
    JSON.stringify({ c: cs2Char && [cs2Char.after.identity, cs2Char.author_action] }));
  const fbHttp = await manualApi('GET', `/api/novel/canon/feedback?work_id=${manualWorkId}&limit=20`);
  ok('C9 feedback 落库（reject/edit/note 三条，带作者意见，字段符合契约）',
    rb.json.feedback && rb.json.feedback.length === 3
    && fbHttp.status === 200 && fbHttp.json.feedback.length >= 3
    && fbHttp.json.feedback.some((f) => f.action === 'reject' && f.author_note === '登记簿这条我暂时不要' && f.target === 'world_entry')
    && fbHttp.json.feedback.some((f) => f.action === 'edit' && f.author_note === '身份要准确' && f.author_value?.identity === '调查记者')
    && fbHttp.json.feedback.some((f) => f.action === 'note' && f.author_note === '车票这条保留，但别写太早')
    && fbHttp.json.feedback.every((f) => ['id', 'target', 'action', 'ai_value', 'author_value', 'author_note', 'created_at', 'chapter_id'].every((k) => k in f)),
    `${fbHttp.status} fb=${fbHttp.json && fbHttp.json.feedback && fbHttp.json.feedback.length}`);

  // revise 的越界编辑值被拒（HTTP）
  const fbCountHttpBefore = fbHttp.json.feedback.length;
  const badRevise = await manualApi('POST', `/api/novel/canon/change-sets/${cs2Id}/revise`, {
    decisions: [{ item_id: cs2Char.id, action: 'edit', value: { background: '她其实是魔法师' }, note: '越界测试' }],
  });
  const cs2AfterBad = await manualApi('GET', `/api/novel/canon/change-sets/${cs2Id}`);
  const fbAfterBad = await manualApi('GET', `/api/novel/canon/feedback?work_id=${manualWorkId}&limit=20`);
  ok('C10 revise 越界作者编辑值 → 400 GENRE_BOUNDARY_VIOLATION，新 revision/反馈都不产生',
    badRevise.status === 400 && badRevise.json?.code === 'GENRE_BOUNDARY_VIOLATION'
    && cs2AfterBad.json.change_set.status === 'draft' && cs2AfterBad.json.change_set.revision === 2
    && fbAfterBad.json.feedback.length === fbCountHttpBefore,
    `${badRevise.status} ${badRevise.text.slice(0, 160)}`);

  // adopt 带 canon_change_set_id + canon_decisions：正文与设定同事务生效
  const NEW_CONTENT = '林川把车票压在掌心，旧站台的灯一闪一灭。陈默说，登记簿上那个名字，昨晚才添上去。';
  const adoptOk = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: NEW_CONTENT,
    operation_key: 'g5-manual-adopt-0001',
    canon_change_set_id: cs2Id,
    canon_decisions: [{ item_id: cs2Fs.id, action: 'accept' }],
  });
  const adoptJson = adoptOk.json || {};
  const chapterAfterAdopt = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  const charsAfterAdopt = await manualApi('GET', `/api/characters?work_id=${manualWorkId}`);
  const weAfterAdopt = await manualApi('GET', `/api/world_entries?work_id=${manualWorkId}`);
  const eventsAfterAdopt = await manualApi('GET', `/api/novel/events?work_id=${manualWorkId}`);
  const cs2AfterAdopt = await manualApi('GET', `/api/novel/canon/change-sets/${cs2Id}`);
  ok('C11 adopt 带 canon 成功：响应含 adopt.canon.applied=3，正文/设定原子生效',
    adoptOk.status === 200 && adoptJson.ok === true && adoptJson.adopt?.canon?.applied?.length === 3
    && adoptJson.adopt.canon.change_set_id === cs2Id
    && chapterAfterAdopt.json.content === NEW_CONTENT
    && Array.isArray(charsAfterAdopt.json)
    && charsAfterAdopt.json.some((c) => c.name === '陈默' && c.identity === '调查记者')
    && charsAfterAdopt.json.some((c) => c.name === '老周')
    && !(weAfterAdopt.json || []).some((we) => we.title === '旧站台登记簿')
    && (eventsAfterAdopt.json?.events || []).some((e) => e.summary === '旧站台的车票' && e.kind === 'foreshadow')
    && cs2AfterAdopt.json.change_set.status === 'applied'
    && cs2AfterAdopt.json.change_set.items.every((it) => Number(it.applied_entity_id) > 0),
    `${adoptOk.status} ${adoptOk.text.slice(0, 220)}`);

  // 错误情形 1：不存在的变更集
  const contentBeforeErr = chapterAfterAdopt.json.content;
  const errNoSet = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（不存在变更集）',
    operation_key: 'g5-manual-adopt-bad1', canon_change_set_id: 999999,
  });
  const afterNoSet = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  ok('C12 adopt 引用不存在的变更集 → 404，正文不落（整次未开始）',
    errNoSet.status === 404 && afterNoSet.json.content === contentBeforeErr, `${errNoSet.status} ${errNoSet.text.slice(0, 120)}`);

  // 错误情形 2：跨作品变更集
  const w2 = await manualApi('POST', '/api/works', { title: '另一个作品', description: '都市职场故事。' });
  const w2Id = Number(w2.json.id);
  const csW2 = await manualApi('POST', '/api/novel/canon/change-sets', {
    work_id: w2Id, changes: [{ op: 'add', target: 'term', data: { title: '跨作品术语', content: '不该生效' } }],
  });
  const csW2Id = Number(csW2.json.change_set.id);
  const errCross = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（跨作品）',
    operation_key: 'g5-manual-adopt-bad2', canon_change_set_id: csW2Id,
  });
  const afterCross = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  const csW2After = await manualApi('GET', `/api/novel/canon/change-sets/${csW2Id}`);
  const termsW1 = await manualApi('GET', `/api/terms?work_id=${manualWorkId}`);
  const termsW2 = await manualApi('GET', `/api/terms?work_id=${w2Id}`);
  const asTermRows = (r) => (Array.isArray(r.json) ? r.json : (Array.isArray(r.json?.terms) ? r.json.terms : []));
  ok('C13 adopt 跨作品变更集 → 400，正文不落、变更集仍 draft、术语未建',
    errCross.status === 400 && afterCross.json.content === contentBeforeErr
    && csW2After.json.change_set.status === 'draft'
    && !asTermRows(termsW1).some((t) => t.title === '跨作品术语')
    && !asTermRows(termsW2).some((t) => t.title === '跨作品术语'),
    `${errCross.status} ${errCross.text.slice(0, 160)}`);

  // 错误情形 3：不合法的决策（未知 item / 非法 action / edit 缺 value / decisions 无 set id）
  const csD = await manualApi('POST', '/api/novel/canon/change-sets', {
    work_id: manualWorkId, chapter_id: manualChapterId,
    changes: [{ op: 'add', target: 'character', data: { name: '周敏', identity: '编辑' }, reason: '新角色', evidence: '正文' }],
  });
  const csDId = Number(csD.json.change_set.id);
  const itemD = csD.json.change_set.items[0];
  const errItem = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（item 不属于该组）',
    operation_key: 'g5-manual-adopt-bad3', canon_change_set_id: csDId,
    canon_decisions: [{ item_id: 9999999, action: 'accept' }],
  });
  const errAct = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（非法 action）',
    operation_key: 'g5-manual-adopt-bad4', canon_change_set_id: csDId,
    canon_decisions: [{ item_id: itemD.id, action: 'bogus' }],
  });
  const errEdit = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（edit 缺 value）',
    operation_key: 'g5-manual-adopt-bad5', canon_change_set_id: csDId,
    canon_decisions: [{ item_id: itemD.id, action: 'edit' }],
  });
  const errOrphan = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: '这段正文不该落库（无 set id）',
    operation_key: 'g5-manual-adopt-bad6', canon_decisions: [{ item_id: itemD.id, action: 'accept' }],
  });
  const afterDecisions = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  const csDAfter = await manualApi('GET', `/api/novel/canon/change-sets/${csDId}`);
  const charsAfterDecisions = await manualApi('GET', `/api/characters?work_id=${manualWorkId}`);
  ok('C14 adopt 不合法决策（item 不属于/非法 action/edit 缺 value/缺 set id）→ 4xx，整次回滚',
    errItem.status === 400 && errAct.status === 400 && errEdit.status === 400 && errOrphan.status === 400
    && afterDecisions.json.content === contentBeforeErr
    && csDAfter.json.change_set.status === 'draft'
    && !charsAfterDecisions.json.some((c) => c.name === '周敏'),
    JSON.stringify({ item: errItem.status, act: errAct.status, edit: errEdit.status, orphan: errOrphan.status }));

  // 错误情形 4：adopt 事务内 canon 题材越界 → 正文也不落
  const w3 = await manualApi('POST', '/api/works', { title: '仙途', description: '少年踏入仙门，灵气充盈。' });
  const w3Id = Number(w3.json.id);
  const ch3 = await manualApi('POST', '/api/chapters', { work_id: w3Id, title: '第一章', content: '旧正文三' });
  const ch3Id = Number(ch3.json.id);
  await manualApi('PUT', '/api/novel/genre_contract', { work_id: w3Id, genre: 'xuanhuan', world_mode: 'high_fantasy' });
  const csBoundary = await manualApi('POST', '/api/novel/canon/change-sets', {
    work_id: w3Id, chapter_id: ch3Id,
    changes: [{ op: 'add', target: 'world_entry', data: { title: '青云功法', content: '修炼魔法可释放法术' }, reason: '玄幻设定', evidence: '正文' }],
  });
  const csBoundaryId = Number(csBoundary.json.change_set.id);
  ok('C15 玄幻作品允许草稿变更集含魔法/法术（create 200 draft）',
    csBoundary.status === 200 && csBoundary.json.change_set.status === 'draft', `${csBoundary.status} ${csBoundary.text.slice(0, 160)}`);
  await manualApi('PUT', '/api/novel/genre_contract', { work_id: w3Id, genre: 'xuanhuan', world_mode: 'realistic' });
  const errBoundary = await manualApi('POST', '/api/novel/adopt', {
    work_id: w3Id, chapter_id: ch3Id, content: '这段越界采纳的正文绝不应该落进章节。',
    operation_key: 'g5-manual-adopt-boundary', canon_change_set_id: csBoundaryId,
  });
  const ch3After = await manualApi('GET', `/api/chapters/${ch3Id}`);
  const csBoundaryAfter = await manualApi('GET', `/api/novel/canon/change-sets/${csBoundaryId}`);
  const weW3 = await manualApi('GET', `/api/world_entries?work_id=${w3Id}`);
  ok('C16 adopt 事务内 canon 越界失败 → 整次回滚（正文未变、变更集仍 draft、word_entry 未建）',
    errBoundary.status >= 400 && errBoundary.status < 500
    && ch3After.json.content === '旧正文三'
    && csBoundaryAfter.json.change_set.status === 'draft'
    && !(weW3.json || []).some((x) => x.title === '青云功法'),
    `${errBoundary.status} ${errBoundary.text.slice(0, 200)}`);

  // 旧请求不传 canon 字段：行为/响应形状不变
  const legacyContent = '这是旧采纳通道写入的新正文，不携带任何 canon 字段。';
  const legacyAdopt = await manualApi('POST', '/api/novel/adopt', {
    work_id: manualWorkId, chapter_id: manualChapterId, content: legacyContent,
    operation_key: 'g5-legacy-adopt-0001',
  });
  const chAfterLegacy = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  ok('C17 旧 adopt（不传 canon 字段）兼容：200、响应无 adopt.canon、正文生效',
    legacyAdopt.status === 200 && legacyAdopt.json.ok === true
    && !('canon' in (legacyAdopt.json.adopt || {}))
    && chAfterLegacy.json.content === legacyContent,
    `${legacyAdopt.status} ${legacyAdopt.text.slice(0, 160)}`);

  // 前端接线（静态证据）：app.js 必须真的调用这些端点/字段
  const appSrc = fs.readFileSync(path.join(REPO, 'public/app.js'), 'utf8');
  ok('C18 app.js 手动链路接线：change-sets 创建/PATCH/revise、canon 决策、genre_contract、反馈面板',
    appSrc.includes('/novel/canon/change-sets') && appSrc.includes('/revise')
    && appSrc.includes('canon_change_set_id') && appSrc.includes('canon_decisions')
    && appSrc.includes('/novel/genre_contract') && appSrc.includes('canon_feedback')
    && appSrc.includes('ai-writing-revise-canon') && appSrc.includes('AI 设定修改'),
    'app.js 关键调用/字段缺失');

  // ── F 部分（共用该新库实例）：红线列表 / 扫描 sourced / style_contract ──
  const rl = await manualApi('GET', '/api/novel/redlines');
  const rows = Array.isArray(rl.json?.redlines) ? rl.json.redlines : [];
  const rowQing = rows.find((r) => r.kind === 'word' && r.pattern === '轻轻');
  const rowFang = rows.find((r) => r.kind === 'word' && r.pattern === '仿佛');
  const rowFormat = rows.find((r) => r.kind === 'format' && r.pattern === 'format:markdown-bold');
  ok('F1 新库 seed 后有效红线：来源字段齐全（catalog_key/sourced/source_refs/sources）且 legacy 28 / sourced 123',
    rl.status === 200 && rows.length === 151
    && rows.filter((r) => r.sourced === false).length === 28
    && rows.filter((r) => r.sourced === true).length === 123
    && rows.every((r) => typeof r.sourced === 'boolean' && Array.isArray(r.source_refs) && Array.isArray(r.sources) && typeof r.catalog_key === 'string')
    && rowFang && rowFang.sourced === false && rowFang.catalog_key === 'legacy:word:仿佛'
    && rowQing && rowQing.sourced === true && rowQing.catalog_key === 'zh_word_qingqing'
    && rowQing.source_refs.includes('S13') && rowQing.sources.length >= 1
    && rowQing.sources[0].url && rowQing.sources[0].quote
    && rowFormat && rowFormat.sourced === true && rowFormat.sources.length >= 1,
    JSON.stringify({ rows: rows.length, legacy: rows.filter((r) => r.sourced === false).length, sourced: rows.filter((r) => r.sourced === true).length, qing: rowQing && rowQing.sourced }));

  const scan = await manualApi('POST', '/api/novel/scan', {
    text: '他仿佛听见了什么，嘴角微微上扬；她心里升起一丝不安，轻轻叹了口气。\n\n**加粗标题**',
  });
  const hits = scan.json?.hits || [];
  const hFang = hits.find((h) => h.pattern === '仿佛');
  const hWei = hits.find((h) => h.pattern === '微微');
  const hZui = hits.find((h) => h.pattern === '嘴角');
  const hQing = hits.find((h) => h.pattern === '轻轻');
  const hYisi = hits.find((h) => h.pattern === '一丝');
  const hBold = hits.find((h) => h.kind === 'format' && h.pattern === 'format:markdown-bold');
  ok('F2 /api/novel/scan 返回 hits 带 sourced：legacy=false / sourced=true / format=true 且 sample/count 正确',
    scan.status === 200 && hFang && hFang.sourced === false && hWei && hWei.sourced === false && hZui && hZui.sourced === false
    && hQing && hQing.sourced === true && hQing.count === 1 && hQing.sample.includes('轻轻')
    && hYisi && hYisi.sourced === true && hBold && hBold.sourced === true && hBold.sample.includes('**加粗标题**')
    && hits.every((h) => typeof h.sourced === 'boolean' && ['kind', 'pattern', 'note', 'count', 'sample'].every((k) => k in h)),
    JSON.stringify(hits.map((h) => [h.pattern, h.sourced, h.count])));
  const scanEx = await manualApi('POST', '/api/novel/scan', { text: '他一字一句，一丝不苟地整理文件。' });
  ok('F3 红线 exceptions 生效（一丝不苟不命中「一丝」）',
    scanEx.status === 200 && !(scanEx.json.hits || []).some((h) => h.pattern === '一丝'));
  const chBeforeScan = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  await manualApi('POST', '/api/novel/scan', { work_id: manualWorkId, text: '林川仿佛站在旧站台里，缓缓回头，微微一笑。' });
  const chAfterScan = await manualApi('GET', `/api/chapters/${manualChapterId}`);
  ok('F4 /api/novel/scan 只做建议级扫描：不改章节正文',
    chBeforeScan.json.content === chAfterScan.json.content);

  const ctx1 = await manualApi('GET', `/api/novel/context?work_id=${manualWorkId}&chapter_id=${manualChapterId}`);
  const styleContract = ctx1.json?.style_contract || '';
  const aiCtx = await manualApi('GET', `/api/ai_context?chapter_id=${manualChapterId}`);
  const styleContract2 = aiCtx.json?.style_contract || '';
  const keySourced = ['轻轻', '一丝', '映入眼帘', '值得注意的是', '综上所述'];
  ok('F5 style_contract 长度 ≤4000（实际 ≤3900）且关键 sourced pattern / format 短标签仍在',
    ctx1.status === 200 && styleContract.length > 500 && styleContract.length <= 3900 && styleContract.length <= 4000
    && styleContract2.length <= 3900
    && keySourced.every((p) => styleContract.includes(p))
    && styleContract.includes('长破折号滥用') && styleContract.includes('Markdown 加粗')
    && styleContract.includes('仿佛') && styleContract.includes('（比喻万能引子'),
    `len=${styleContract.length}/${styleContract2.length} missing=${keySourced.filter((p) => !styleContract.includes(p)).join(',')}`);
  observedRomanceRhythm = String(ctx1.json?.narrative_blocks?.rhythm || '');
  ok('F6 /api/novel/context 顶层追加 genre_contract / narrative_blocks / canon_feedback（不进 assembled）',
    ctx1.json?.genre_contract?.genre === 'romance'
    && ctx1.json.narrative_blocks && typeof ctx1.json.narrative_blocks.rhythm === 'string'
    && 'threads' in ctx1.json.narrative_blocks && 'foreshadow' in ctx1.json.narrative_blocks
    && Array.isArray(ctx1.json.canon_feedback) && ctx1.json.canon_feedback.length >= 3
    && typeof ctx1.json.assembled === 'string' && !ctx1.json.assembled.includes('"narrative_blocks"'),
    JSON.stringify({ g: ctx1.json?.genre_contract?.genre, fb: ctx1.json?.canon_feedback?.length }));
  // NR-07：真实生产装配下题材契约块只出现一次（narrative_blocks.genre 一份，rhythm 不重复追加）
  const genreBlockBody = String(ctx1.json?.genre_contract?.block || '');
  const rhythmBody = String(ctx1.json?.narrative_blocks?.rhythm || '');
  ok('F6b NR-07 真实上下文：题材契约块只在 narrative_blocks.genre 出现一份，不再重复附进 rhythm',
    genreBlockBody.length > 50 && String(ctx1.json?.narrative_blocks?.genre || '') === genreBlockBody
    && !rhythmBody.includes(genreBlockBody) && !rhythmBody.includes('【题材契约'));

  // NR-18：空 HTML 壳（<p></p>）不算正文：支线最近触达不得把它当已写章节
  const wShell = await manualApi('POST', '/api/works', { title: '空壳章测试', description: '现代都市生活故事。' });
  const wShellId = Number(wShell.json?.id) || 0;
  const plShellMain = await manualApi('POST', '/api/plotlines', { work_id: wShellId, title: '主线', kind: 'main', summary: '主线', position: 0 });
  const plShellMainId = Number(plShellMain.json?.id) || 0;
  const plShell = await manualApi('POST', '/api/plotlines', { work_id: wShellId, title: '支线空壳', kind: 'side', summary: '一条支线', position: 1 });
  const plShellId = Number(plShell.json?.id) || 0;
  const chShell1 = await manualApi('POST', '/api/chapters', { work_id: wShellId, title: '第一章', content: '<p></p>', plotline_id: plShellId });
  const chShell2 = await manualApi('POST', '/api/chapters', { work_id: wShellId, title: '第二章', content: '', plotline_id: plShellMainId });
  const shellCtx = await manualApi('GET', `/api/novel/context?work_id=${wShellId}&chapter_id=${Number(chShell2.json?.id) || 0}`);
  const shellThreads = String(shellCtx.json?.narrative_blocks?.threads || '');
  ok('NR-18 空 HTML 壳章（<p></p>）不算正文：支线最近触达按「从未触及」推断',
    plShellId > 0 && chShell1.status === 201 && chShell2.status === 201
    && shellCtx.status === 200 && shellThreads.includes('支线空壳') && shellThreads.includes('从未触及')
    && !/最近触达：第 1 章/.test(shellThreads),
    JSON.stringify({ status: shellCtx.status, threads: shellThreads.slice(0, 260) }));

  // OCB 构建上下文同源字段由 D 段 HTTP 实例覆盖（stageCanonChanges 需要完整宿主）。
} catch (e) {
  ok('C 手动链路', false, e.stack || e.message);
} finally {
  if (manualSrv) { try { await stopServer(manualSrv.proc); } catch { /* 忽略 */ } manualSrv = null; }
}

// ════════════════════════════════════════════════════════════════════════════
// D. 一键成书链路
// ════════════════════════════════════════════════════════════════════════════
console.log('【D. 一键成书：stage→prose canonBlock→append→commit 事务应用 / 越界阻断 / 回滚 / 幂等 / 红线分级】');
const SAFE_PROSE = [
  '林川把车票压在掌心，纸边被汗浸软。站台尽头的灯管一闪一灭，像有人在数拍子。他没有往前走，先听了一分钟，确认脚下没有回声。',
  '老周说过，旧站台只在夜班车过后开一次门。林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。他记下时间，翻开随身带的笔记本。',
  '门确实开了。检票口后面那道窄缝里透出风来，带着旧报纸和机油的味道。林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
  '他走进去时没有回头。身后那盏灯管终于灭了，站台安静得只剩他的脚步。笔记本上的时间还在，纸页却没有再翻动。',
  '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。他把这一页拍下来，又把本子按原样合上，退回到灯下。',
  '回程的台阶比来时多。他数到第三十级时停下，听见上面有人在咳嗽。咳嗽声很短，随后是一句听不清的问话。林川没有回答，把车票举到灯下。',
  '问话的人没有再说话。台阶上面的门开了一线，光落下来，正好照亮他手里的票根。林川把票收回口袋，抬脚往上走。',
].join('\n\n');

// D1/D2: fake OpenAI provider + 隔离 OCB 实例
let ocbSrv = null;
let ocbBase = '';
let provider = null;
const providerLog = [];
let providerMode = 'normal';
let bpCalls = 0;
let propCalls = 0;
let resumePropCalls = 0;

async function runOcbWizard({ title, chapters, genreText }) {
  const cfg = await api(ocbBase, 'POST', '/api/api_configs', {
    name: 'fake-local-g5', base_url: `http://127.0.0.1:${provider.address().port}`,
    api_key: 'sk-test-not-real', model: 'deepseek-flash', temperature: 0.3, max_tokens: 4096,
  });
  assertEqual(cfg.status, 201, `创建假模型配置失败：${cfg.status} ${cfg.text.slice(0, 200)}`);
  const configId = cfg.json.id;
  const created = await api(ocbBase, 'POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'direct', config_id: configId });
  assertEqual(created.status, 201, `创建向导失败：${created.status} ${created.text.slice(0, 200)}`);
  const wizardId = created.json.wizard.wizard_id;
  const total = chapters.length;
  const steps = [
    ['name', { title, subtitle: '测试', genre: genreText, language: 'zh-CN', audience: '成人', premise: '一个记者追查旧站台', goal: '查清登记簿上的名字' }],
    ['basis', { era: '近未来', geography: '沿海城市', society: '海岸线管制', rules: '旧站台只在夜班车后开门', taboos: '不能带电子设备进站台', pov: '第三人称限知', person: '第三人称', scale: '中篇', total_chapters: total, volumes: 1, words_min: 500, words_max: 600, allow_variance: true }],
    ['world', { entries: [{ title: '旧站台', content: '废弃的地铁站，夜班车后开门', keywords: '站台,夜班车', priority: 80 }] }],
    ['cast', { entries: [{ name: '林川', aliases: '小林', identity: '记者', personality: '克制', goal: '查清真相', background: '跑社会新闻', status: '在职', faction: '报社', knowledge: '知道旧站台的传说', must_not_know: '登记簿的真正主人', relations: '' }] }],
    ['plot', {
      lines: [{ title: '主线', kind: 'main', goal: '查清旧站台', start: '拿到车票', midpoint: '进入站台', end: '找到登记簿', conflict: '有人不想让他查', foreshadow: '登记簿上的新名字', payoff_chapter: String(total) }],
      chapters: chapters.map((c, i) => ({ index: i + 1, title: c.title, goal: c.goal, must_include: c.must_include, hook: c.hook, target_words: 600 })),
    }],
    ['style', { narrative_style: '冷峻克制', syntax: '短句为主', dialogue_ratio: '30%', pace: '中速', banned_ai_phrases: '空气仿佛凝固', banned_words: '简直', keep_features: '保留细节', style_positive: '克制、具体', samples: '样文一段。', auto_review: false, auto_repair: true, allow_partial_rewrite: true, author_intent: '不要煽情' }],
    ['automation', { generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false, auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false, auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true, enter_export_ready: true, budget_cny: 2, api_call_limit: 60, words_hint: 600 }],
  ];
  for (const [step, data] of steps) {
    const r = await api(ocbBase, 'POST', `/api/one-click-book/wizard/${wizardId}/step`, { step, data });
    if (r.status !== 200) throw new Error(`向导步骤 ${step} 失败：${r.status} ${r.text.slice(0, 300)}`);
  }
  const pre = await api(ocbBase, 'POST', `/api/one-click-book/wizard/${wizardId}/preflight`);
  if (pre.status !== 200) throw new Error(`预检失败：${pre.status} ${pre.text.slice(0, 300)}`);
  assertEqual(pre.json.preflight.verdict, 'PASS', `预检 verdict（${JSON.stringify(pre.json.preflight.summary)}）`);
  const est = await api(ocbBase, 'POST', `/api/one-click-book/wizard/${wizardId}/estimate`);
  assertEqual(est.status, 200, `估算 HTTP ${est.status}`);
  const consentHash = est.json.consent.hash;
  const confirm = await api(ocbBase, 'POST', `/api/one-click-book/wizard/${wizardId}/confirm`, { confirmed: true, consent_hash: consentHash });
  assertEqual(confirm.status, 201, `确认 HTTP ${confirm.status} ${confirm.text.slice(0, 300)}`);
  return { runId: confirm.json.run.run_id, workId: Number(confirm.json.run.work_id) };
}

try {
  // fake OpenAI 兼容 provider（SSE 流式、固定 usage；不访问外网、不花任何费用）
  provider = http.createServer((req, res) => {
    if (req.method !== 'POST' || !String(req.url).includes('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { parsed = {}; }
      const user = (parsed.messages || []).map((m) => String(m.content || '')).join('\n');
      const stream = parsed.stream === true;
      providerLog.push({ user, stream });
      let content;
      if (user.includes('结构编辑')) {
        bpCalls += 1;
        const bp = { goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 };
        if (providerMode === 'normal' && bpCalls === 1) {
          bp.canon_changes = [
            { op: 'add', target: 'character', data: { name: '陈默', identity: '记者' }, reason: '蓝图新增角色', evidence: '旧站台登记簿' },
            { op: 'add', target: 'world_entry', data: { title: '旧站台登记簿', content: '登记着夜班车后的访客名字', keywords: ['登记簿', '旧站台'], is_pinned: true }, reason: '蓝图补充设定', evidence: '第一章结尾' },
          ];
        }
        if (providerMode === 'oob') {
          bp.canon_changes = [{ op: 'add', target: 'world_entry', data: { title: '禁术', content: '他修炼魔法并觉醒了异能' }, reason: '越界测试', evidence: '蓝图' }];
        }
        if (providerMode === 'resume') {
          const name = bpCalls === 1 ? '陈默' : '周敏';
          bp.canon_changes = [{ op: 'add', target: 'character', data: { name, identity: '记者' }, reason: '蓝图新增角色', evidence: '旧站台登记簿' }];
        }
        content = JSON.stringify(bp);
      } else if (user.includes('状态记录员')) {
        propCalls += 1;
        if (providerMode === 'resume') resumePropCalls += 1;
        if (providerMode === 'resume' && resumePropCalls === 2) {
          // 第 2 章第一次成文后抽取：返回非法 canon_changes 形状 → STATE_PROPOSAL_INVALID 阻塞（未应用）
          content = JSON.stringify({ events: [], memory: '', canon_changes: 'oops-not-array' });
        } else {
          const out = {
            events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }],
            memory: '林川发现旧站台登记簿上有一个新名字。',
          };
          if (providerMode === 'normal' && propCalls === 1) {
            out.canon_changes = [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿上的铅笔字' }, reason: '正文埋下', evidence: '正文第五段' }];
          }
          if (providerMode === 'resume') {
            const summary = resumePropCalls === 1 ? '车票上的铅笔字' : '登记簿里的第二页';
            out.canon_changes = [{ op: 'add', target: 'foreshadow', data: { summary }, reason: '正文埋下', evidence: '正文第五段' }];
          }
          content = JSON.stringify(out);
        }
      } else if (user.includes('大纲编辑')) {
        const indexes = [...user.matchAll(/第\s*(\d+)\s*章/g)].map((m) => Number(m[1]));
        const uniq = [...new Set(indexes)].filter((n) => n > 0).sort((a, b) => a - b);
        content = JSON.stringify(uniq.map((n) => ({ index: n, goal: `第${n}章目标：查清旧站台的登记簿`, must_include: '车票', hook: `第${n}章钩子` })));
      } else if (user.includes('设定编辑')) {
        content = JSON.stringify([{ title: '灯塔', content: '海岸边的旧灯塔', keywords: '灯塔,海岸', priority: 60 }]);
      } else {
        content = SAFE_PROSE;
      }
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        const half = Math.ceil(content.length / 2);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, half) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(half) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 20 } } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 } }));
      }
    });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));

  ocbSrv = await startServer(OCB_DIR, { NOVELSTUDIO_OCB_ROOT: path.join(ROOT, 'ocb-book') });
  ocbBase = ocbSrv.base;

  // D1 全链路（2 章）：蓝图 stage → prose 含 canonBlock → 成文后 append → commit 带 id 并在事务内应用
  const logStart1 = providerLog.length;
  const run1 = await runOcbWizard({
    title: '旧站台', genreText: '悬疑',
    chapters: [
      { title: '夜班车', goal: '进入旧站台', must_include: '车票', hook: '门开了' },
      { title: '登记簿', goal: '看到名字', must_include: '登记簿', hook: '上面的名字' },
    ],
  });
  const detail1 = await waitRun(ocbBase, run1.runId);
  const log1 = providerLog.slice(logStart1);
  ok('D1 OCB 2 章运行完成（fake provider 零计费）：EXPORT_READY、2 章提交、6 次调用',
    detail1.run.status === 'EXPORT_READY' && detail1.progress.chapters_done === 2 && detail1.progress.chapters_total === 2
    && detail1.usage.calls === 6 && log1.length >= 6,
    `status=${detail1.run.status} done=${detail1.progress.chapters_done} calls=${detail1.usage.calls} log=${log1.length}`);

  const isBlueprint = (u) => u.includes('结构编辑');
  const isProposal = (u) => u.includes('状态记录员');
  const isProse = (u) => !isBlueprint(u) && !isProposal(u) && !u.includes('大纲编辑') && !u.includes('设定编辑') && !u.includes('网文编辑');
  const bpPrompts = log1.filter((e) => isBlueprint(e.user)).map((e) => e.user);
  const prosePrompts = log1.filter((e) => isProse(e.user)).map((e) => e.user);
  ok('D2 蓝图提示词启用题材全权与 canon_changes（含题材契约/叙事块）',
    bpPrompts.length === 2 && bpPrompts[0].includes('"canon_changes"') && bpPrompts[0].includes('题材内 AI 全权')
    && bpPrompts[0].includes('题材边界是唯一硬门槛'),
    `bp=${bpPrompts.length} has=${bpPrompts[0] ? bpPrompts[0].includes('"canon_changes"') : false}`);
  ok('D3 正文提示词注入草稿设定变更块（canonBlock 含 staged 角色/词条；并带题材/叙事块）',
    prosePrompts.length === 2
    && prosePrompts[0].includes('【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】')
    && prosePrompts[0].includes('陈默') && prosePrompts[0].includes('旧站台登记簿')
    && prosePrompts[0].includes('题材边界是唯一硬门槛'),
    `prose=${prosePrompts.length} canonBlock=${prosePrompts[0] ? prosePrompts[0].includes('【本次草稿设定变更') : false}`);
  ok('D4 状态抽取提示词要求 canon_changes（不受 events/memory 授权开关影响）',
    log1.some((e) => isProposal(e.user) && e.user.includes('"canon_changes"') && e.user.includes('不受 events/memory 授权开关影响')));

  const csList = await api(ocbBase, 'GET', `/api/novel/canon/change-sets?work_id=${run1.workId}`);
  const sets1 = csList.json?.change_sets || [];
  const appliedSet = sets1[0];
  const chapters1 = await api(ocbBase, 'GET', `/api/chapters?work_id=${run1.workId}`);
  const ch1Row = (chapters1.json || []).find((c) => c.title === '夜班车') || (chapters1.json || [])[0];
  ok('D5 蓝图 stage + 成文后 append 进同一 change set；提交时事务内应用：applied、3 条 items、mode=one_click_book',
    csList.status === 200 && sets1.length === 1 && appliedSet
    && appliedSet.mode === 'one_click_book' && appliedSet.status === 'applied' && appliedSet.revision === 1
    && appliedSet.run_id === run1.runId
    && appliedSet.items.length === 3
    && appliedSet.items.map((i) => i.target).join(',') === 'character,world_entry,foreshadow'
    && appliedSet.items.every((i) => Number(i.applied_entity_id) > 0 && i.applied_entity_id !== null)
    && appliedSet.items.every((i) => i.before_json && i.after_json && i.reason && i.evidence),
    JSON.stringify({ sets: sets1.length, status: appliedSet && appliedSet.status, items: appliedSet && appliedSet.items.map((i) => i.target) }));
  const chars1 = await api(ocbBase, 'GET', `/api/characters?work_id=${run1.workId}`);
  const wes1 = await api(ocbBase, 'GET', `/api/world_entries?work_id=${run1.workId}`);
  const evs1 = await api(ocbBase, 'GET', `/api/novel/events?work_id=${run1.workId}`);
  ok('D6 设定真正落库：陈默（蓝图 add）、旧站台登记簿（pinned）、登记簿上的铅笔字（成文后 add 伏笔）',
    (chars1.json || []).some((c) => c.name === '陈默' && c.identity === '记者')
    && (wes1.json || []).some((w) => w.title === '旧站台登记簿' && Number(w.is_pinned) === 1)
    && (evs1.json?.events || []).some((e) => e.kind === 'foreshadow' && e.summary === '登记簿上的铅笔字' && e.foreshadow_status === 'open'),
    JSON.stringify({ chars: (chars1.json || []).map((c) => c.name), wes: (wes1.json || []).map((w) => w.title) }));
  ok('D7 commit 步骤与决策留痕：COMMIT detail 记录 canon_change_set_id；STAGED/APPENDED 决策',
    (() => {
      const commitStep = (detail1.steps || []).find((s) => s.step === 'COMMIT' && s.status === 'DONE');
      const decisions = (detail1.decisions || []).map((d) => d.decision);
      return Boolean(commitStep) && commitStep.detail?.canon_change_set_id === appliedSet?.id
        && decisions.includes('CANON_CHANGES_STAGED') && decisions.includes('CANON_CHANGES_APPENDED');
    })(),
    JSON.stringify({ decisions: (detail1.decisions || []).map((d) => d.decision) }));
  ok('D8 正文已提交且非空（两章都写入了正文）',
    (chapters1.json || []).length === 2 && (chapters1.json || []).every((c) => String(c.content || '').length > 100));
  ok('D9 下一章可见：第 2 章蓝图提示词上下文已包含第 1 章自动入账的置顶设定「旧站台登记簿」',
    bpPrompts.length === 2 && bpPrompts[1].includes('旧站台登记簿'),
    `bp2 has=${bpPrompts[1] ? bpPrompts[1].includes('旧站台登记簿') : 'n/a'}`);

  // D10 越界：蓝图 canon_changes 越界 → 正文前阻断，不落库
  providerMode = 'oob'; bpCalls = 0; propCalls = 0;
  const logStart2 = providerLog.length;
  const run2 = await runOcbWizard({
    title: '越界测试', genreText: '悬疑',
    chapters: [{ title: '第一章', goal: '进入旧站台', must_include: '车票', hook: '门开了' }],
  });
  const detail2 = await waitRun(ocbBase, run2.runId);
  const log2 = providerLog.slice(logStart2);
  const chapters2 = await api(ocbBase, 'GET', `/api/chapters?work_id=${run2.workId}`);
  const cs2List = await api(ocbBase, 'GET', `/api/novel/canon/change-sets?work_id=${run2.workId}`);
  const proseCalls2 = log2.filter((e) => isProse(e.user));
  ok('D10 章蓝图 canon_changes 越界（现实题材里魔法/异能）→ 运行阻断、正文前停下、不生成正文、不建变更集',
    detail2.run.status !== 'EXPORT_READY' && ['BLOCKED', 'FAILED'].includes(detail2.run.status)
    && detail2.progress.chapters_done === 0
    && !(detail2.steps || []).some((s) => s.step === 'COMMIT' && s.status === 'DONE')
    && proseCalls2.length === 0
    && (chapters2.json || []).every((c) => String(c.content || '') === '')
    && (cs2List.json?.change_sets || []).length === 0,
    `status=${detail2.run.status} code=${detail2.run.failure_code || ''} done=${detail2.progress.chapters_done} proseCalls=${proseCalls2.length} sets=${(cs2List.json?.change_sets || []).length}`);

  // D10b–D10d 断点恢复：第 2 章蓝图已 stage 出 draft 变更集 → 成文后提案失败 → 重试后复用蓝图/变更集，不重复 stage/追加
  providerMode = 'resume'; bpCalls = 0; propCalls = 0; resumePropCalls = 0;
  const run3 = await runOcbWizard({
    title: '断点恢复', genreText: '悬疑',
    chapters: [
      { title: '夜班车', goal: '进入旧站台', must_include: '车票', hook: '门开了' },
      { title: '登记簿', goal: '看到名字', must_include: '登记簿', hook: '上面的名字' },
    ],
  });
  const detail3a = await waitRun(ocbBase, run3.runId);
  const cs3a = await api(ocbBase, 'GET', `/api/novel/canon/change-sets?work_id=${run3.workId}`);
  const sets3a = cs3a.json?.change_sets || [];
  const draftCh2 = sets3a.find((s) => s.status === 'draft');
  const appliedCh1 = sets3a.find((s) => s.status === 'applied');
  ok('D10b 第 2 章成文后提案失败 → BLOCKED：第 1 章已提交并应用变更集，第 2 章蓝图草稿变更集仍 draft（含 周敏 1 条）',
    ['BLOCKED', 'FAILED'].includes(detail3a.run.status) && detail3a.progress.chapters_done === 1
    && sets3a.length === 2 && Boolean(draftCh2) && draftCh2.items.length === 1 && draftCh2.items[0].after?.name === '周敏'
    && Boolean(appliedCh1) && appliedCh1.items.length === 2,
    `status=${detail3a.run.status} code=${detail3a.run.failure_code || ''} done=${detail3a.progress.chapters_done} sets=${sets3a.map((s) => `${s.status}:${s.items.length}`).join(',')}`);
  // R6-03：下面 CR-16 夹具直接读取 draftCh2.chapter_id；D10b 失败时如果继续读 undefined.chapter_id，
  // 只会抛 TypeError，掩盖真实失败详情（运行状态/失败码/进度/变更集/接口响应）。
  if (!draftCh2 || !appliedCh1) {
    const setsSummary = sets3a.map((s) => `${s.id}:${s.status}:${(s.items || []).length}:${s.chapter_id ?? ''}`).join(', ');
    throw new Error(
      `D10b 前置夹具缺失：draftCh2=${Boolean(draftCh2)} appliedCh1=${Boolean(appliedCh1)}`
      + ` run.status=${detail3a.run.status} failure_code=${detail3a.run.failure_code || ''}`
      + ` progress=${JSON.stringify(detail3a.progress || {})}`
      + ` sets=[${setsSummary}]`
      + ` cs3a.status=${cs3a.status} cs3a.text=${String(cs3a.text || '').slice(0, 300)}`,
    );
  }
  // CR-16 服务端幂等夹具：
  // ① 抹掉 BLUEPRINT 明细里的 change_set_id / canon_stage（模拟 stage 副作用已成功、步骤明细未落就崩溃）：
  //    重试时引擎会再次调用 stageCanonChanges；宿主必须按 run/chapter 复用既有 draft，而不是再建孤儿 draft。
  {
    const odb = new DatabaseSync(path.join(OCB_DIR, 'novel.db'));
    try {
      const row = odb.prepare("SELECT detail_json FROM ocb_steps WHERE run_id = ? AND chapter_id = ? AND step = 'BLUEPRINT'").get(run3.runId, draftCh2.chapter_id);
      const detail = JSON.parse(row?.detail_json || '{}');
      delete detail.change_set_id;
      delete detail.canon_block;
      delete detail.canon_changes_count;
      delete detail.canon_stage;
      odb.prepare("UPDATE ocb_steps SET detail_json = ? WHERE run_id = ? AND chapter_id = ? AND step = 'BLUEPRINT'").run(JSON.stringify(detail), run3.runId, draftCh2.chapter_id);
    } finally { odb.close(); }
  }
  // ② 预先把本轮成文后将要抽取的同一条变更写入 draft（模拟 append 副作用已成功、步骤明细未落就崩溃）：
  //    重试时引擎会再次 append 同一批变更；宿主必须按内容去重，不得把同一条伏笔追加两次。
  const preAppend = await api(ocbBase, 'PATCH', `/api/novel/canon/change-sets/${draftCh2.id}`, {
    append_changes: [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿里的第二页' }, reason: '正文埋下', evidence: '正文第五段' }],
  });
  ok('D10c-pre CR-16 夹具：预写入与重试抽取相同的伏笔变更到 draft（items=2：周敏 + 1 条伏笔）',
    preAppend.status === 200 && (preAppend.json?.change_set?.items || []).length === 2,
    `${preAppend.status} ${JSON.stringify((preAppend.json?.change_set?.items || []).map((i) => `${i.target}:${i.after?.name || i.after?.summary || ''}`))}`);

  const bpBeforeRetry = bpCalls;
  const propBeforeRetry = resumePropCalls;
  const retryRes = await api(ocbBase, 'POST', `/api/one-click-book/runs/${run3.runId}/retry`, {});
  ok('D10c POST /runs/:id/retry 接受 BLOCKED 运行', retryRes.status === 200 && retryRes.json?.ok === true, `${retryRes.status} ${retryRes.text.slice(0, 140)}`);
  const detail3b = await waitRun(ocbBase, run3.runId);
  const cs3b = await api(ocbBase, 'GET', `/api/novel/canon/change-sets?work_id=${run3.workId}`);
  const sets3b = cs3b.json?.change_sets || [];
  const ch2SetAfter = sets3b.find((s) => s.id === draftCh2.id);
  const chars3 = await api(ocbBase, 'GET', `/api/characters?work_id=${run3.workId}`);
  const chapters3 = await api(ocbBase, 'GET', `/api/chapters?work_id=${run3.workId}`);
  ok('D10d 断点恢复不重复（含 CR-16 崩溃窗口）：重试后 EXPORT_READY / 2 章；蓝图不再调用；第 2 章复用同一变更集（仍共 2 组，不另建孤儿 draft）；重复 append 被内容去重（不变成 3 条）',
    detail3b.run.status === 'EXPORT_READY' && detail3b.progress.chapters_done === 2
    && bpCalls === bpBeforeRetry
    && resumePropCalls === propBeforeRetry + 1
    && sets3b.length === 2
    && ch2SetAfter && ch2SetAfter.status === 'applied' && ch2SetAfter.revision === 1
    && ch2SetAfter.items.length === 2
    && ch2SetAfter.items.some((i) => i.target === 'character' && i.after?.name === '周敏')
    && ch2SetAfter.items.some((i) => i.target === 'foreshadow' && i.after?.summary === '登记簿里的第二页')
    && (chars3.json || []).filter((c) => c.name === '周敏').length === 1
    && (chars3.json || []).filter((c) => c.name === '陈默').length === 1
    && (chapters3.json || []).length === 2 && (chapters3.json || []).every((c) => String(c.content || '').length > 100),
    JSON.stringify({ status: detail3b.run.status, bp: [bpBeforeRetry, bpCalls], prop: [propBeforeRetry, resumePropCalls], sets: sets3b.map((s) => `${s.id}:${s.status}:${s.items.length}`) }));
} catch (e) {
  ok('D 一键成书 HTTP 链路', false, e.stack || e.message);
} finally {
  if (ocbSrv) { try { await stopServer(ocbSrv.proc); } catch { /* 忽略 */ } ocbSrv = null; }
  if (provider) { try { await new Promise((resolve) => provider.close(resolve)); } catch { /* 忽略 */ } provider = null; }
}

// D11–D15：commit.mjs + canon store 事务级验收（不依赖服务器）
try {
  const commitDeps = (state) => ({
    withTx: (fn) => withTx(fn),
    loadReceipt: (k) => state.receipts.get(k) || null,
    saveReceipt: (receipt) => { state.receipts.set(receipt.key, receipt); return 1; },
    readChapterHead: (c) => {
      const row = db.prepare('SELECT content FROM chapters WHERE id = ?').get(Number(c.chapter_id));
      return { exists: !!row, content_sha256: sha256(String(row?.content || '')) };
    },
    validateGates: (c) => c.gates && c.gates.status === 'pass' && c.canon_change_set_id === state.expectedSetId,
    authorizeProposals: () => ({ allowed: [], pending_required: 0 }),
    writeChapter: (c) => {
      const before = db.prepare('SELECT content FROM chapters WHERE id = ?').get(Number(c.chapter_id));
      db.prepare('UPDATE chapters SET content = ?, updated_at = ? WHERE id = ?').run(c.html, new Date().toISOString(), Number(c.chapter_id));
      state.versions = (state.versions || 0) + 1;
      state.lastBeforeContent = String(before?.content || '');
      const stored = db.prepare('SELECT content FROM chapters WHERE id = ?').get(Number(c.chapter_id));
      return { version_id: state.versions, stored_html_sha256: sha256(String(stored?.content || '')) };
    },
    applyProposals: () => ({ applied: 0, rejected: 0, selected: 0, guard_failed: [] }),
    applyCanonChangeSet: (c, canonIdArg) => {
      state.applyCalls = (state.applyCalls || 0) + 1;
      const applied = canonStore.applyChangeSetTx(Number(canonIdArg || c.canon_change_set_id), {
        workId: Number(c.work_id), chapterId: Number(c.chapter_id),
      });
      return {
        ok: true, change_set_id: Number(canonIdArg), change_set: applied.change_set,
        applied: applied.applied, skipped: applied.skipped, idempotent: applied.idempotent === true,
        status: applied.change_set?.status || 'applied',
      };
    },
    advanceCursor: (c) => {
      if (c.expected_cursor !== state.cursor) return 0;
      state.cursor += 1;
      return 1;
    },
  });
  const makeCommand = (workId, chapterId, text, setId) => {
    const html = `<p>${text}</p>`;
    const textSha = sha256(text);
    return {
      key: `g5-run-${workId}:chapter:${chapterId}`, run_id: `g5-run-${workId}`, work_id: workId, chapter_id: chapterId,
      chapter_number: 1, text, html, text_sha256: textSha, stored_html_sha256: sha256(html),
      context_id: 'ctx-g5', context_sha256: '', contract_revision: '', consent_hash: 'consent-g5',
      request_sha256: '', expected: { content_sha256: '' }, expected_cursor: 0, draft_id: 0,
      gates: { status: 'pass', required_checks: ['redlines', 'continuity', 'quality', 'context'], text_sha256: textSha },
      proposals: [],
      ...(setId ? { canon_change_set_id: setId } : {}),
    };
  };
  const commitDigest = commitMod.commitDigest;
  const commitChapterAtomically = commitMod.commitChapterAtomically;

  // 摘要兼容：旧命令（无/0/null）逐字节一致；带非空 id 才变化
  const baseCmd = makeCommand(1, 1, '正文', 0);
  delete baseCmd.canon_change_set_id;
  ok('D11 commitDigest：无 canon 字段 / 0 / null 摘要一致，positive id 进摘要',
    commitDigest(baseCmd) === commitDigest({ ...baseCmd, canon_change_set_id: 0 })
    && commitDigest(baseCmd) === commitDigest({ ...baseCmd, canon_change_set_id: null })
    && commitDigest(baseCmd) === commitDigest({ ...baseCmd, canon_change_set_id: '' })
    && commitDigest(baseCmd) !== commitDigest({ ...baseCmd, canon_change_set_id: 77 }));

  // 失败回滚：applyChangeSetTx 在事务内抛 GENRE_BOUNDARY_VIOLATION → 正文/回执/游标/变更集全部回滚
  const workF = insertWork('仙途回滚', '少年踏入仙门，灵气充盈。', { genre: 'xuanhuan', world_mode: 'high_fantasy', genre_source: 'manual' });
  const chF = insertChapter(workF, '第一章', '旧正文F');
  const setF = canonStore.createChangeSet({
    workId: workF, chapterId: chF, mode: 'one_click_book',
    changes: [{ op: 'add', target: 'world_entry', data: { title: '青云功法', content: '修炼魔法可释放法术' }, reason: '玄幻', evidence: '正文' }],
  });
  db.prepare("UPDATE works SET world_mode = 'realistic' WHERE id = ?").run(workF);
  const stateF = { receipts: new Map(), cursor: 0, expectedSetId: setF.change_set.id, applyCalls: 0 };
  const cmdF = makeCommand(workF, chF, '新正文F', setF.change_set.id);
  const errF = (() => { try { commitChapterAtomically(cmdF, commitDeps(stateF)); return null; } catch (e) { return e; } })();
  ok('D12 commit.mjs + canon store：变更集越界时整章提交回滚（错误码/正文/变更集/回执/游标/实体都不落）',
    errF && (errF.code === 'GENRE_BOUNDARY_VIOLATION' || errF.code === 'CANON_APPLY_FAILED')
    && db.prepare('SELECT content FROM chapters WHERE id = ?').get(chF).content === '旧正文F'
    && canonStore.getChangeSet(setF.change_set.id).status === 'draft'
    && stateF.receipts.size === 0 && stateF.cursor === 0
    && !db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '青云功法'").get(workF),
    errF ? `${errF.code} ${errF.message.slice(0, 80)}` : '未抛错');
  // 缺少 applyCanonChangeSet 适配器：fail-closed，不写正文
  const workM = insertWork('缺适配器', '都市职场故事。');
  const chM = insertChapter(workM, '第一章', '旧正文M');
  const setM = canonStore.createChangeSet({ workId: workM, chapterId: chM, changes: [{ op: 'add', target: 'term', data: { title: '术语M', content: '解释' } }] });
  const stateM = { receipts: new Map(), cursor: 0, expectedSetId: setM.change_set.id };
  const depsM = commitDeps(stateM);
  delete depsM.applyCanonChangeSet;
  const errM = (() => { try { commitChapterAtomically(makeCommand(workM, chM, '新正文M', setM.change_set.id), depsM); return null; } catch (e) { return e; } })();
  ok('D13 带 canon_change_set_id 但宿主未接线适配器 → CANON_ADAPTER_MISSING fail-closed（正文不写、回执不落）',
    errM && errM.code === 'CANON_ADAPTER_MISSING'
    && db.prepare('SELECT content FROM chapters WHERE id = ?').get(chM).content === '旧正文M'
    && stateM.receipts.size === 0 && stateM.cursor === 0
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '术语M'").get(workM));

  // 成功 + 回执幂等重放
  const workS = insertWork('旧站台二', '都市悬疑：记者追查旧站台。');
  const chS = insertChapter(workS, '第一章', '旧正文S');
  const setS = canonStore.createChangeSet({
    workId: workS, chapterId: chS, mode: 'one_click_book', summary: '提交时应用',
    changes: [
      { op: 'add', target: 'character', data: { name: '陈默', identity: '记者' }, reason: '新增', evidence: '正文' },
      { op: 'add', target: 'world_entry', data: { title: '旧站台登记簿', content: '登记着访客名字', is_pinned: true }, reason: '补充', evidence: '正文' },
    ],
  });
  const stateS = { receipts: new Map(), cursor: 0, expectedSetId: setS.change_set.id, applyCalls: 0 };
  const cmdS = makeCommand(workS, chS, '新正文S', setS.change_set.id);
  const resS = commitChapterAtomically(cmdS, commitDeps(stateS));
  ok('D14 commit 成功：正文与设定同事务应用（receipt 含 canon_change_set_id，2 条 applied，实体落库）',
    resS.committed === true && resS.replayed === false
    && resS.canon_change_set_id === setS.change_set.id
    && resS.canon && resS.canon.applied === 2
    && resS.receipt?.detail?.canon_change_set_id === setS.change_set.id
    && db.prepare('SELECT content FROM chapters WHERE id = ?').get(chS).content === '<p>新正文S</p>'
    && canonStore.getChangeSet(setS.change_set.id).status === 'applied'
    && Boolean(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '陈默'").get(workS))
    && Boolean(db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '旧站台登记簿'").get(workS))
    && stateS.receipts.size === 1 && stateS.cursor === 1 && stateS.applyCalls === 1,
    JSON.stringify({ canon: resS.canon, cursor: stateS.cursor, calls: stateS.applyCalls }));
  const resReplay = commitChapterAtomically(cmdS, commitDeps(stateS));
  ok('D15 同 key 同 digest 重放：replayed=true，不重复应用变更集（角色仍 1 个、apply 调用不增）',
    resReplay.replayed === true && resReplay.canon?.change_set_id === setS.change_set.id
    && stateS.applyCalls === 1 && stateS.cursor === 1
    && Number(db.prepare("SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND name = '陈默'").get(workS).n) === 1,
    JSON.stringify({ replayed: resReplay.replayed, calls: stateS.applyCalls }));
} catch (e) {
  ok('D commit.mjs 事务', false, e.stack || e.message);
}

// D16 红线分级：sourced 只建议级，legacy ≥3 仍阻断
try {
  const { evaluateChapterQuality, classifyGateIssues } = engineMod;
  const qSourced = evaluateChapterQuality({
    text: SAFE_PROSE, targetWords: 600,
    redlines: { total: 9, hits: [{ pattern: '仿佛', count: 4, sourced: true }, { pattern: '微微', count: 3, sourced: true }, { pattern: '轻轻', count: 2, sourced: true }] },
    continuity: { status: 'pass', ok: true, findings: [] },
  });
  const sIssue = qSourced.issues.find((i) => i.code === 'REDLINE_HITS');
  const sClass = classifyGateIssues(qSourced.issues);
  ok('D16 sourced 红线命中 9 处仅建议级：severity=minor、不阻断、进 advisory',
    qSourced.ok === true && sIssue && sIssue.severity === 'minor'
    && sIssue.sourced_count === 9 && sIssue.legacy_count === 0
    && sClass.blocking.length === 0 && sClass.advisory.some((i) => i.code === 'REDLINE_HITS'),
    JSON.stringify({ ok: qSourced.ok, issue: sIssue, blocking: sClass.blocking.length }));

  const qMixed = evaluateChapterQuality({
    text: SAFE_PROSE, targetWords: 600,
    redlines: { total: 9, hits: [{ pattern: '仿佛', count: 7, sourced: true }, { pattern: '微微', count: 2, sourced: false }] },
    continuity: { status: 'pass', ok: true, findings: [] },
  });
  ok('D17 混合命中：legacy 仅 2 处 <3 → 仍 minor 不阻断',
    qMixed.ok === true && qMixed.issues.find((i) => i.code === 'REDLINE_HITS')?.severity === 'minor');

  const qLegacy = evaluateChapterQuality({
    text: SAFE_PROSE, targetWords: 600,
    redlines: { total: 4, hits: [{ pattern: '微微', count: 3, sourced: false }] },
    continuity: { status: 'pass', ok: true, findings: [] },
  });
  const lClass = classifyGateIssues(qLegacy.issues);
  ok('D18 legacy 红线命中 ≥3 → major 阻断（进 blocking）',
    qLegacy.ok === false && qLegacy.issues.find((i) => i.code === 'REDLINE_HITS')?.severity === 'major'
    && lClass.blocking.some((i) => i.code === 'REDLINE_HITS'),
    JSON.stringify({ ok: qLegacy.ok, sev: qLegacy.issues.find((i) => i.code === 'REDLINE_HITS')?.severity }));
  // 旧 hits 无 sourced 字段：一律按 legacy 计数（兼容旧形状）
  const qOldShape = evaluateChapterQuality({
    text: SAFE_PROSE, targetWords: 600,
    redlines: { total: 3, hits: [{ pattern: '仿佛', count: 2 }, { pattern: '微微', count: 1 }] },
    continuity: { status: 'pass', ok: true, findings: [] },
  });
  ok('D19 旧 hits 无 sourced 字段按 legacy 计数（2+1=3）仍阻断；无 sourced 命中时不追加观测字段',
    qOldShape.ok === false && qOldShape.issues.find((i) => i.code === 'REDLINE_HITS')?.severity === 'major'
    && !('sourced_count' in (qOldShape.issues.find((i) => i.code === 'REDLINE_HITS') || {})));
} catch (e) {
  ok('D 红线分级', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// E. 叙事模块
// ════════════════════════════════════════════════════════════════════════════
console.log('【E. 叙事模块：默认手感 / 不设配额 / 不强制每章 / 支线停滞优先与不泄露 / 自埋伏笔 0–2】');
try {
  const toneMystery = rhythm.defaultToneFor({ genre: 'mystery' });
  const toneHistory = rhythm.defaultToneFor({ genre: 'history' });
  const toneRomance = rhythm.defaultToneFor({ genre: 'romance' });
  const toneUrban = rhythm.defaultToneFor({ genre: 'urban' });
  const toneComedy = rhythm.defaultToneFor({ genre: 'comedy' });
  const toneXuan = rhythm.defaultToneFor({ genre: 'xuanhuan' });
  ok('E1 默认手感：mystery/history meme=off，其余题材四项 light；TONE_KEYS 为四键',
    rhythm.TONE_KEYS.join(',') === 'humor,meme,teasing,slack'
    && toneMystery.meme === 'off' && toneMystery.humor === 'light' && toneMystery.teasing === 'light' && toneMystery.slack === 'light'
    && toneHistory.meme === 'off' && toneHistory.humor === 'light'
    && [toneRomance, toneUrban, toneComedy, toneXuan].every((t) => t.humor === 'light' && t.meme === 'light' && t.teasing === 'light' && t.slack === 'light'),
    JSON.stringify({ m: toneMystery, h: toneHistory, r: toneRomance }));
  ok('E2 normalizeTone：非法值回 light、空对象回默认、high 合法、字符串 JSON 可解析',
    rhythm.normalizeTone({ humor: 'high', meme: 'bogus', slack: 'medium' }).humor === 'high'
    && rhythm.normalizeTone({ humor: 'high', meme: 'bogus', slack: 'medium' }).meme === 'light'
    && rhythm.normalizeTone({}).humor === 'light' && rhythm.normalizeTone({}).meme === 'light'
    && rhythm.normalizeTone('{"teasing":"off"}').teasing === 'off'
    && Object.keys(rhythm.normalizeTone(null)).length === 4);

  const rbRomance = rhythm.buildRhythmBlock({ genre: 'romance', worldMode: 'realistic' });
  ok('E3 rhythm 块：允许闲笔/玩梗/腹黑/支线触点，不设字数次数配额、不强制每章、反对无功能注水',
    rbRomance.includes('【叙事节奏') && rbRomance.includes('闲笔') && rbRomance.includes('玩梗') && rbRomance.includes('腹黑')
    && rbRomance.includes('支线触点') && rbRomance.includes('不设字数/次数配额') && rbRomance.includes('不强制每章')
    && rbRomance.includes('反对无功能注水') && rbRomance.includes('修稿/审稿不得把有功能的闲笔'),
    `len=${rbRomance.length}`);
  const rbMystery = rhythm.buildRhythmBlock({ genre: 'mystery' });
  const rbHistory = rhythm.buildRhythmBlock({ genre: 'history' });
  const rbRomance2 = rhythm.buildRhythmBlock({ genre: 'romance' });
  ok('E4 rhythm 块：mystery/history 默认玩梗强度 off，romance 默认 light（手感差异真实进文本）',
    rbMystery.includes('玩梗强度 off') && rbHistory.includes('玩梗强度 off')
    && rbRomance2.includes('玩梗强度 light') && !rbMystery.includes('玩梗强度 light'),
    JSON.stringify({ m: /玩梗强度 (\w+)/.exec(rbMystery)?.[1], h: /玩梗强度 (\w+)/.exec(rbHistory)?.[1], r: /玩梗强度 (\w+)/.exec(rbRomance2)?.[1] }));
  // 纯题材文本口径：历史/古代 → ancient；都市/现代 → modern（不传 G1 契约块）
  const eraLine = (t) => (/时代\/题材口径：([^\n]*)/.exec(t) || [])[1] || '';
  ok('E5a rhythm 块：纯题材文本口径下，历史/古代不得乱塞现代网络梗，都市/现代允许适度当代网络梗',
    rbHistory.includes('不得硬塞现代网络梗')
    && rhythm.buildRhythmBlock({ genre: '历史', worldMode: 'realistic' }).includes('不得硬塞现代网络梗')
    && rhythm.buildRhythmBlock({ genre: '都市', worldMode: 'realistic' }).includes('允许适量使用当代网络梗')
    && rhythm.buildRhythmBlock({ genre: 'urban', worldMode: 'realistic', contractText: '题材：都市（urban）' }).includes('允许适量使用当代网络梗'),
    eraLine(rbHistory));
  // 真实生产路径（server.js buildNarrativeBlocksFor 会把 G1 的 contract.block 作为 contractText 传进来）：
  // 历史题材必须仍按古代口径；现实题材（romance/mystery）不能因为契约块里「越界检测词：…修仙…」被判成古代。
  // 说明：此处断言生产行为符合契约 §5「古代/正剧不乱塞现代网络梗」；若失败则是生产缺陷，按 G5 规则只报告不改代码。
  const contractHistory = genre.resolveWorkContract({ genre: 'history', world_mode: 'realistic' }).block;
  const contractRomance = genre.resolveWorkContract({ genre: 'romance', world_mode: 'realistic' }).block;
  const contractMystery = genre.resolveWorkContract({ genre: 'mystery', world_mode: 'realistic' }).block;
  const rhWithHistoryContract = rhythm.buildRhythmBlock({ genre: 'history', worldMode: 'realistic', contractText: contractHistory });
  const rhWithRomanceContract = rhythm.buildRhythmBlock({ genre: 'romance', worldMode: 'realistic', contractText: contractRomance });
  const rhWithMysteryContract = rhythm.buildRhythmBlock({ genre: 'mystery', worldMode: 'realistic', contractText: contractMystery });
  const e5bOk = rhWithHistoryContract.includes('不得硬塞现代网络梗')
    && !rhWithHistoryContract.includes('允许适量使用当代网络梗')
    && rhWithRomanceContract.includes('允许适量使用当代网络梗')
    && !rhWithRomanceContract.includes('不得硬塞现代网络梗')
    && !rhWithMysteryContract.includes('不得硬塞现代网络梗')
    && !/本作偏古代|不得硬塞现代网络梗/.test(observedRomanceRhythm);
  ok('E5b 生产路径（带 G1 题材契约块）：历史保持古代口径；现实言情/悬疑不被误判成古代；HTTP 上下文一致',
    e5bOk,
    JSON.stringify({
      historyWithContract: eraLine(rhWithHistoryContract).slice(0, 32),
      romanceWithContract: eraLine(rhWithRomanceContract).slice(0, 32),
      mysteryWithContract: eraLine(rhWithMysteryContract).slice(0, 32),
      httpRomance: eraLine(observedRomanceRhythm).slice(0, 32),
    }));
  ok('E6 rhythm 块明确写「手感是风格倾向，不是配额」',
    rbRomance.includes('不是配额') && rbRomance.includes('不按字数、次数或段落数考核'));

  // 支线调度
  const plotlines = [
    { id: 1, title: '主线', kind: 'main', summary: '追查旧站台', position: 0 },
    { id: 2, title: '旧站台支线', kind: 'side', summary: '旧站台支线摘要：老周与夜班车的旧事，留着以后慢慢揭开。', position: 1 },
    { id: 3, title: '妹妹支线', kind: 'side', summary: '妹妹支线摘要：她一直在找失踪的哥哥，线索指向旧站台。', position: 2 },
    { id: 4, title: '报社支线', kind: 'side', summary: '报社支线摘要：报社内部有人压着这篇稿子不发。', position: 3 },
  ];
  const chapters = [
    { id: 101, position: 1, plotline_id: 1, title: '第一章', content: '第一章已有正文。' },
    { id: 102, position: 2, plotline_id: 1, title: '第二章', content: '' },
    { id: 103, position: 3, plotline_id: 1, title: '第三章', content: '' },
  ];
  const planChapters = [
    { index: 2, chapter_id: 102, plotline_id: 1, goal: '当前章目标：进入旧站台' },
    { index: 3, chapter_id: 103, plotline_id: 2, goal: '后续章秘密目标XYZ不能提前写' },
  ];
  const due = threads.dueSubplots({
    plotlines, chapters, currentChapterId: 102, planChapters,
    lastTouchedByPlotline: { 2: 101, 4: 102 },
  });
  ok('E7 dueSubplots 默认最多 2 条，按停滞度降序（从未触达的妹妹支线最前）',
    threads.MAX_DUE_SUBPLOTS === 2 && due.length === 2
    && due[0].id === 3 && due[1].id === 2
    && due[0].staleness >= due[1].staleness
    && due[0].summary.length > 0 && due[0].summary.length <= 120,
    JSON.stringify(due.map((d) => ({ id: d.id, s: d.staleness }))));
  const dueAll = threads.dueSubplots({ plotlines, chapters, currentChapterId: 102, planChapters, lastTouchedByPlotline: { 2: 101, 4: 102 }, limit: Infinity });
  ok('E8 停滞度计算：从未触达=当前章号（2），第 1 章触达=1，当前章触达=0；limit=Infinity 返回全部',
    dueAll.length === 3 && dueAll.map((d) => d.id).join(',') === '3,2,4'
    && dueAll.find((d) => d.id === 3).lastTouchedChapterIndex === null
    && dueAll.find((d) => d.id === 2).lastTouchedChapterIndex === 1
    && dueAll.find((d) => d.id === 4).staleness === 0,
    JSON.stringify(dueAll.map((d) => ({ id: d.id, s: d.staleness, l: d.lastTouchedChapterIndex }))));
  ok('E9 不泄露后续章目标：未来计划章只露章号，plannedChapterGoal 为空；当前章目标允许出现',
    dueAll.find((d) => d.id === 2).plannedChapterIndex === 3
    && dueAll.find((d) => d.id === 2).plannedChapterGoal === ''
    && !JSON.stringify(dueAll).includes('后续章秘密目标XYZ'),
    JSON.stringify(dueAll.find((d) => d.id === 2)));
  const tb = threads.buildThreadBlock({ plotlines, chapters, currentChapterId: 102, planChapters, lastTouchedByPlotline: { 2: 101, 4: 102 } });
  ok('E10 支线块：列出 1–2 条候选支线；不含后续章秘密目标；含当前章目标；不强制每章碰支线/0–1 落点',
    tb.includes('可触达支线') && tb.includes('旧站台支线') && tb.includes('妹妹支线')
    && !tb.includes('报社支线') // 局限额 2 条
    && !tb.includes('后续章秘密目标XYZ')
    && tb.includes('当前章目标：进入旧站台')
    && tb.includes('不强制每章碰支线') && tb.includes('0–1') && tb.includes('不设字数/次数配额')
    && tb.includes('禁止提前写后续章目标')
    && (tb.match(/^\d+\. 《/gm) || []).length <= 2,
    `lines=${(tb.match(/^\d+\. 《/gm) || []).length} leak=${tb.includes('后续章秘密目标XYZ')}`);
  ok('E11 支线块在没有支线/数据时也返回字符串且不抛错（容错）',
    typeof threads.buildThreadBlock({}) === 'string' && threads.buildThreadBlock({}).includes('不强制每章碰支线')
    && Array.isArray(threads.dueSubplots({})) && threads.dueSubplots({}).length === 0);
  ok('E12 未传 lastTouchedByPlotline 时从「早于当前章且正文非空」的章节推断最近触达',
    (() => {
      const chapters2 = [
        { id: 201, position: 1, plotline_id: 2, title: '一', content: '支线一有正文' },
        { id: 202, position: 2, plotline_id: 3, title: '二', content: '' },
        { id: 203, position: 3, plotline_id: 2, title: '三', content: '' },
      ];
      const d = threads.dueSubplots({ plotlines, chapters: chapters2, currentChapterId: 203, limit: Infinity });
      const side2 = d.find((x) => x.id === 2);
      return side2 && side2.lastTouchedChapterIndex === 1 && side2.staleness === 2;
    })(),
    '推断最近触达失败');

  // 伏笔
  const candidates = foreshadow.selectForeshadowCandidates([
    { op: 'add', target: 'foreshadow', data: { summary: '神秘玉佩' } },
    { op: 'add', target: 'foreshadow', data: { summary: '' } },
    { op: 'update', target: 'foreshadow', name: '神秘玉佩', data: { summary: '改过了' } },
    { op: 'add', target: 'foreshadow', data: { summary: '神秘玉佩。' } },
    { op: 'add', target: 'foreshadow', data: { summary: '旧伤' } },
    { op: 'add', target: 'foreshadow', data: { summary: '第三件东西' } },
    { op: 'add', target: 'character', data: { name: '不是伏笔' } },
  ]);
  ok('E13 自埋伏笔 0–2 条：MAX_NEW_FORESHADOWS=2；过滤非 add/空摘要、按归一摘要去重、最多 2 条',
    foreshadow.MAX_NEW_FORESHADOWS === 2 && candidates.length === 2
    && candidates[0].data.summary === '神秘玉佩' && candidates[1].data.summary === '旧伤',
    JSON.stringify(candidates.map((c) => c.data.summary)));
  const candidates2 = foreshadow.selectForeshadowCandidates([
    { op: 'add', target: 'foreshadow', data: { summary: '玉佩。' } },
    { op: 'add', target: 'foreshadow', data: { summary: '旧伤' } },
    { op: 'add', target: 'foreshadow', data: { summary: '新线索' } },
  ], ['玉佩', { summary: '旧伤' }]);
  ok('E14 selectForeshadowCandidates 与 existing 去重（字符串/对象都支持）',
    candidates2.length === 1 && candidates2[0].data.summary === '新线索',
    JSON.stringify(candidates2.map((c) => c.data.summary)));
  const fg = foreshadow.buildForeshadowGuide({ genre: 'mystery' });
  ok('E15 伏笔指南：0–2 条、不强制每章埋、有证据/可回收/不声张；无未闭合时不硬回收',
    fg.includes('【伏笔指南】') && fg.includes('0–2 条') && fg.includes('不强制每章埋')
    && fg.includes('禁止为了凑数硬埋') && fg.includes('有证据') && fg.includes('可回收')
    && fg.includes('当前没有未闭合伏笔'),
    `len=${fg.length}`);
  const fgOpen = foreshadow.buildForeshadowGuide({ genre: 'romance', tone: { meme: 'off' }, openForeshadows: [{ id: 7, summary: '旧伤', chapter_index: 2 }] });
  ok('E16 伏笔指南带未闭合伏笔列表与章号；maxNew=0 时范围为 0 条；tone 影响提示',
    fgOpen.includes('- #7 旧伤（第 2 章埋下）') && fgOpen.includes('0–2 条') && fgOpen.includes('玩梗=off')
    && foreshadow.buildForeshadowGuide({ maxNew: 0 }).includes('0 条（本章不新增伏笔）'),
    '伏笔列表或 maxNew 不生效');

  // 统一入口
  const blocks = narrative.buildNarrativeBlocks({
    work: { genre: 'history', world_mode: 'realistic', tone_json: '{}' },
    plotlines, chapters, currentChapterId: 102, planChapters,
    openForeshadows: [{ id: 9, summary: '旧伤', chapter_id: 101 }],
  });
  ok('E17 buildNarrativeBlocks 返回 {rhythm,threads,foreshadow} 三块；history 默认 meme off；伏笔章号补齐',
    Object.keys(blocks).sort().join(',') === 'foreshadow,rhythm,threads'
    && typeof blocks.rhythm === 'string' && blocks.rhythm.includes('玩梗强度 off')
    && blocks.foreshadow.includes('第 1 章埋下') && blocks.threads.includes('不强制每章碰支线'),
    Object.keys(blocks).join(','));
  const blocksOverride = narrative.buildNarrativeBlocks({
    work: { genre: 'history', world_mode: 'realistic', tone_json: '{"meme":"medium"}' },
    chapters: [{ id: 1, position: 1, title: '一', content: '' }], currentChapterId: 1,
  });
  ok('E18 作品显式 tone 覆盖题材默认（history + meme=medium → 玩梗强度 medium）',
    blocksOverride.rhythm.includes('玩梗强度 medium'), /玩梗强度 (\w+)/.exec(blocksOverride.rhythm)?.[1] || '');
  ok('E19 三块均无「必须注水/必须每章/每章至少/每章必须写/埋/碰」类配额词',
    [rbRomance, rbMystery, rbHistory, tb, fg, fgOpen, blocks.rhythm, blocks.threads, blocks.foreshadow].every((t) =>
      !/必须注水/.test(t) && !/必须每章/.test(t) && !/每章至少/.test(t)
      && !/每章必须(?:写|埋|碰|安排)/.test(t) && !/至少[0-9一二三四五六七八九十]+(?:次|段|处|个)(?:闲笔|梗|支线|伏笔)/.test(t)),
    '发现配额词');
} catch (e) {
  ok('E 叙事模块', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// F. 红线取证与扫描（纯函数 + 旧库升级）
// ════════════════════════════════════════════════════════════════════════════
console.log('【F. 红线取证/扫描/迁移：来源可核对、format 正例、旧库升级保留、不重复追加】');
try {
  const corpus = redlinesMod.AI_FLAVOR_CORPUS;
  const sources = corpus.sources || [];
  const rules = redlinesMod.SOURCED_AI_FLAVOR_REDLINES || [];
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const allowedStatus = new Set(['page_fetched', 'snippet_only', 'blocked']);
  ok('F7 红线来源数 ≥10（按 corpus 实际统计）且来源字段齐全、URL 唯一、摘录非空',
    sources.length >= 10 && new Set(sources.map((s) => s.url)).size === sources.length
    && sources.every((s) => s.id && s.title && s.site && /^https?:\/\//.test(s.url || '')
      && allowedStatus.has(s.status) && /^\d{4}-\d{2}-\d{2}$/.test(s.retrieved_at || '')
      && typeof s.quote === 'string' && s.quote.trim().length > 0),
    `sources=${sources.length}`);
  ok('F8 检索关键词非空且中英文都有；检索日期记录在 corpus 与每条来源上',
    Array.isArray(corpus.search?.keywords) && corpus.search.keywords.length >= 10
    && corpus.search.keywords.some((k) => /[\u4e00-\u9fff]/.test(k)) && corpus.search.keywords.some((k) => /[A-Za-z]/.test(k))
    && /^\d{4}-\d{2}-\d{2}$/.test(corpus.retrieved_at || '')
    && sources.every((s) => s.retrieved_at === corpus.retrieved_at),
    `kw=${corpus.search?.keywords?.length}`);

  const badRefs = [];
  const badQuote = [];
  const provenanceMiss = [];
  const ruleKeys = new Set();
  const dupKeys = [];
  for (const r of rules) {
    if (ruleKeys.has(r.key)) dupKeys.push(r.key);
    ruleKeys.add(r.key);
    if (!Array.isArray(r.source_refs) || r.source_refs.length === 0) { badRefs.push(r.key); continue; }
    const refSources = [];
    for (const id of r.source_refs) {
      const s = sourceById.get(id);
      if (!s) badRefs.push(`${r.key}->${id}`);
      else {
        refSources.push(s);
        if (typeof s.quote !== 'string' || !s.quote.trim()) badQuote.push(`${r.key}->${id}`);
      }
    }
    const texts = refSources.flatMap((s) => [s.quote, ...(Array.isArray(s.extra_quotes) ? s.extra_quotes : [])]).filter((x) => typeof x === 'string');
    const hit = texts.some((t) => redlinesMod.matchAiFlavorRule(r, t).length > 0);
    if (!hit) provenanceMiss.push(r.key);
  }
  ok('F9 每条 sourced 红线都有非空 source_refs、引用来源存在、quote 非空',
    rules.length > 0 && badRefs.length === 0 && badQuote.length === 0 && dupKeys.length === 0,
    `rules=${rules.length} badRefs=${badRefs.slice(0, 3).join(',')} badQuote=${badQuote.slice(0, 3).join(',')}`);
  ok('F10 每条规则都能在被引用来源摘录（quote/extra_quotes）中命中（word/phrase 字面、regex 匹配、format 格式函数）',
    provenanceMiss.length === 0, provenanceMiss.slice(0, 6).join(','));
  ok('F11 word/phrase 规则的字面 pattern 至少出现在某个被引用来源的 quote/extra_quotes 中',
    (() => {
      const bad = [];
      for (const r of rules.filter((x) => x.kind === 'word' || x.kind === 'phrase')) {
        const texts = r.source_refs.flatMap((id) => {
          const s = sourceById.get(id);
          return s ? [s.quote, ...(Array.isArray(s.extra_quotes) ? s.extra_quotes : [])] : [];
        }).filter((x) => typeof x === 'string');
        if (!texts.some((t) => t.includes(r.pattern) || t.toLowerCase().includes(String(r.pattern).toLowerCase()))) bad.push(r.key);
      }
      return bad.length === 0;
    })(),
    '存在 word/phrase 无法在来源摘录中核对');
  ok('F12 规则类型分布：word/phrase/regex/format 都有，format 规则 pattern=format:<已实现 id>',
    ['word', 'phrase', 'regex', 'format'].every((k) => rules.some((r) => r.kind === k))
    && rules.filter((r) => r.kind === 'format').every((r) => /^format:[a-z0-9-]+$/.test(r.pattern) && formatsMod.runAiFlavorFormat(r.pattern, 'x') !== undefined)
    && rules.every((r) => typeof r.key === 'string' && r.key && typeof r.note === 'string' && r.note && r.introduced_in),
    JSON.stringify(Object.fromEntries(['word', 'phrase', 'regex', 'format'].map((k) => [k, rules.filter((r) => r.kind === k).length]))));

  // 匹配函数 + exceptions
  const ruleYisi = rules.find((r) => r.pattern === '一丝');
  const ruleQing = rules.find((r) => r.pattern === '轻轻');
  ok('F13 matchAiFlavorRule：word 命中/例外生效（一丝不苟不命中「一丝」）',
    ruleYisi && redlinesMod.matchAiFlavorRule(ruleYisi, '他心里升起一丝不安。').length === 1
    && redlinesMod.matchAiFlavorRule(ruleYisi, '他一字一句，一丝不苟地整理文件。').length === 0
    && ruleQing && redlinesMod.matchAiFlavorRule(ruleQing, '她轻轻叹了口气。').length === 1
    && redlinesMod.matchAiFlavorRule(ruleQing, '她没有说话。').length === 0,
    JSON.stringify({ yisi: ruleYisi && redlinesMod.matchAiFlavorRule(ruleYisi, '一丝不苟').length }));

  // format 正例/负例（8 个格式逐个核对）
  const formatCases = {
    'markdown-bold': ['她抬头**看了他一眼**，没说话。', '她抬头看了他一眼，没说话。'],
    'markdown-bullet-list': ['- 第一条\n- 第二条', '她写了两条：第一条和第二条。'],
    'inline-header-list': ['- **标题：** 内容在这里', '- 普通列表项'],
    'title-case-heading': ['## Strategic Negotiations And Global Partnerships', '## Strategic negotiations and global partnerships'],
    'emoji-decorated-line': ['😀 她推开门', '她推开门，笑了一下。'],
    'em-dash-overuse': ['他停了一下——又走了两步——终于回头——什么也没有。', '他停了一下——又走了两步。'],
    'ordinal-sequence-cn': ['首先看门，其次看窗，最后看人。', '首先看门，最后看人。'],
    'list-of-three-en': ['He bought apples, bananas, and cherries.', 'He bought apples and bananas.'],
  };
  const fmtFail = [];
  for (const [id, [pos, neg]] of Object.entries(formatCases)) {
    const posHits = formatsMod.runAiFlavorFormat(`format:${id}`, pos);
    const negHits = formatsMod.runAiFlavorFormat(`format:${id}`, neg);
    if (!formatsMod.AI_FLAVOR_FORMATS[id] || posHits.length === 0 || negHits.length !== 0) fmtFail.push(`${id}:${posHits.length}/${negHits.length}`);
  }
  ok('F14 8 个 format 规则正例命中、负例不命中；未知 format 返回空',
    Object.keys(formatCases).length === 8 && Object.keys(formatsMod.AI_FLAVOR_FORMATS).length >= 8
    && fmtFail.length === 0 && formatsMod.runAiFlavorFormat('format:not-real', '任意文本').length === 0
    && formatsMod.runAiFlavorFormat('format:markdown-bold', '**标题**').length === 1,
    fmtFail.join(' | '));

  // 目录：sourced 条目来源与 legacy 保持
  const catalog = catalogMod.REDLINE_CATALOG || [];
  const sourcedCat = catalog.filter((e) => e.sourced);
  const legacyCat = catalog.filter((e) => !e.sourced);
  ok('F15 红线目录：legacy 28 + sourced 与 G6 一致；legacy 优先去重；来源解析可用',
    legacyCat.length === 28 && sourcedCat.length === rules.length
    && sourcedCat.every((e) => e.source_refs.length > 0 && e.kind && e.pattern)
    && catalogMod.catalogEntryFor('word', '仿佛')?.sourced === false
    && catalogMod.catalogEntryFor('word', '轻轻')?.sourced === true
    && catalogMod.sourceDetailsOf(catalogMod.catalogEntryFor('word', '轻轻')).length >= 1
    && catalogMod.provenanceOf('word', '轻轻').sourced === true
    && catalogMod.provenanceOf('word', '仿佛').sourced === false,
    JSON.stringify({ legacy: legacyCat.length, sourced: sourcedCat.length }));
} catch (e) {
  ok('F 红线纯函数', false, e.stack || e.message);
}

// 旧库升级夹具（独立临时目录；模拟 pre-T15 旧库：无 catalog 列、seeded=1 无版本）
let oldSrv = null;
try {
  const prep = [
    "const { db } = await import('./db.js');",
    "db.exec('ALTER TABLE writing_redlines DROP COLUMN catalog_key');",
    "db.exec('ALTER TABLE writing_redlines DROP COLUMN catalog_version');",
    "db.exec(\"DELETE FROM schema_migrations WHERE sql LIKE '%catalog_key%' OR sql LIKE '%catalog_version%'\");",
    "const { LEGACY_DEFAULT_REDLINES } = await import('./ai/editing/redline-catalog.mjs');",
    "const ins = db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (NULL, ?, ?, ?, '[]', ?)\");",
    "for (const e of LEGACY_DEFAULT_REDLINES) {",
    "  if (e.pattern === '微微') continue;", // 作者已删除的旧默认
    "  ins.run(e.kind, e.pattern, e.note, e.pattern === '缓缓' ? 0 : 1);", // 作者关闭的旧默认
    "}",
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (NULL, 'word', '作者自定义词', '作者自定义说明', '[]', 1)\").run();",
    "db.prepare(\"INSERT INTO works (title) VALUES ('旧库升级测试')\").run();",
    "const wid = db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id;",
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, 'word', '仿佛', '作品级禁用', '[]', 0)\").run(wid);",
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, 'word', '轻轻', '作品级关闭 sourced', '[]', 0)\").run(wid);",
    "db.prepare(\"INSERT INTO app_settings (key, value) VALUES ('redlines_seeded', '1')\").run();",
    'console.log(JSON.stringify({ workId: wid }));',
    'db.close(); process.exit(0);',
  ].join('\n');
  const prepOut = spawnSync(process.execPath, ['--input-type=module', '-e', prep], {
    cwd: REPO,
    env: { ...process.env, NOVELSTUDIO_DATA_DIR: OLD_REDLINE_DIR, NOVELSTUDIO_OV_DISABLED: '1' },
    encoding: 'utf8',
  });
  if (prepOut.status !== 0) throw new Error(`旧库夹具制备失败：${prepOut.stderr || prepOut.stdout}`);
  const oldWorkId = Number(JSON.parse(prepOut.stdout.trim().split('\n').pop()).workId) || 0;
  const V = redlinesMod.AI_FLAVOR_REDLINE_VERSION;

  const readOldDb = () => {
    const d = new DatabaseSync(path.join(OLD_REDLINE_DIR, 'novel.db'), { readOnly: true });
    try {
      const globals = d.prepare('SELECT * FROM writing_redlines WHERE work_id IS NULL ORDER BY id ASC').all();
      const all = d.prepare('SELECT * FROM writing_redlines ORDER BY id ASC').all();
      const setting = (k) => {
        const row = d.prepare('SELECT value FROM app_settings WHERE key = ?').get(k);
        return row ? String(row.value) : '';
      };
      return { globals, all, seeded: setting('redlines_seeded'), catalogVersion: setting('redlines_catalog_version') };
    } finally { d.close(); }
  };

  oldSrv = await startServer(OLD_REDLINE_DIR);
  const listOld = await api(oldSrv.base, 'GET', '/api/novel/redlines');
  const listOldWork = await api(oldSrv.base, 'GET', `/api/novel/redlines?work_id=${oldWorkId}`);
  const oldRows = listOld.json?.redlines || [];
  const oldWorkRows = listOldWork.json?.redlines || [];
  ok('F16 旧库升级：只追加 sourced 新条目（作者自定义/关闭/已删/作品级覆盖全部保留）',
    listOld.status === 200
    && oldRows.some((r) => r.pattern === '作者自定义词' && r.note === '作者自定义说明' && r.sourced === false && r.catalog_key === '')
    && !oldRows.some((r) => r.pattern === '微微')
    && !oldRows.some((r) => r.pattern === '缓缓')
    && oldRows.some((r) => r.pattern === '轻轻' && r.sourced === true && r.sources.length >= 1)
    && oldRows.some((r) => r.pattern === 'format:em-dash-overuse' && r.sourced === true)
    && oldRows.find((r) => r.pattern === '仿佛')?.sourced === false
    && !oldWorkRows.some((r) => r.pattern === '仿佛')
    && !oldWorkRows.some((r) => r.pattern === '轻轻')
    && oldWorkRows.length === oldRows.length - 2
    && new Set(oldRows.map((r) => `${r.kind}:${r.pattern}`)).size === oldRows.length,
    `rows=${oldRows.length} work=${oldWorkRows.length}`);
  const oldScanG = await api(oldSrv.base, 'POST', '/api/novel/scan', { text: '他仿佛听见了，轻轻叹了口气。' });
  const oldScanW = await api(oldSrv.base, 'POST', '/api/novel/scan', { work_id: oldWorkId, text: '他仿佛听见了，轻轻叹了口气。' });
  ok('F17 旧库扫描口径：全局「仿佛」legacy=false /「轻轻」sourced=true；作品级禁用后两者不命中',
    (oldScanG.json?.hits || []).some((h) => h.pattern === '仿佛' && h.sourced === false)
    && (oldScanG.json?.hits || []).some((h) => h.pattern === '轻轻' && h.sourced === true)
    && !(oldScanW.json?.hits || []).some((h) => h.pattern === '仿佛')
    && !(oldScanW.json?.hits || []).some((h) => h.pattern === '轻轻'),
    JSON.stringify((oldScanG.json?.hits || []).map((h) => [h.pattern, h.sourced])));

  await stopServer(oldSrv.proc);
  oldSrv = null;
  const dbUp1 = readOldDb();
  const pairCounts = new Map();
  for (const r of dbUp1.globals) {
    const k = `${r.kind}:${r.pattern}`;
    pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
  }
  const dupPairs = [...pairCounts.values()].filter((n) => n > 1).length;
  const sourcedUp = dbUp1.globals.filter((r) => String(r.catalog_key || '') && !String(r.catalog_key || '').startsWith('legacy:'));
  ok('F18 旧库升级后 DB：全局行无重复 kind+pattern；旧行不改写、sourced 新行带 catalog_version；关闭项仍停用',
    dbUp1.globals.length === 151 && dupPairs === 0
    && dbUp1.globals.filter((r) => !String(r.catalog_key || '')).length === 28
    && sourcedUp.length === 123 && sourcedUp.every((r) => String(r.catalog_version || '') === V)
    && Number(dbUp1.globals.find((r) => r.pattern === '缓缓')?.enabled) === 0
    && dbUp1.globals.find((r) => r.pattern === '作者自定义词')?.note === '作者自定义说明'
    && dbUp1.all.some((r) => Number(r.work_id) === oldWorkId && r.pattern === '仿佛' && Number(r.enabled) === 0 && String(r.catalog_key || '') === '')
    && dbUp1.all.some((r) => Number(r.work_id) === oldWorkId && r.pattern === '轻轻' && Number(r.enabled) === 0 && String(r.catalog_key || '') === '')
    && dbUp1.seeded === '1' && dbUp1.catalogVersion === V,
    `globals=${dbUp1.globals.length} dup=${dupPairs} sourced=${sourcedUp.length} legacyNoKey=${dbUp1.globals.filter((r) => !String(r.catalog_key || '')).length}`);

  oldSrv = await startServer(OLD_REDLINE_DIR);
  await stopServer(oldSrv.proc);
  oldSrv = null;
  const dbUp2 = readOldDb();
  ok('F19 旧库再次重启不重复追加（全局仍 151 行）', dbUp2.globals.length === 151, `globals=${dbUp2.globals.length}`);
} catch (e) {
  ok('F 旧库升级', false, e.stack || e.message);
} finally {
  if (oldSrv) { try { await stopServer(oldSrv.proc); } catch { /* 忽略 */ } oldSrv = null; }
}

// ════════════════════════════════════════════════════════════════════════════
// G. 文档 / 来源审计
// ════════════════════════════════════════════════════════════════════════════
console.log('【G. 文档与来源审计：docs/ai-flavor-redline-sources.md 检索日期/关键词/URL/摘录/映射】');
try {
  const docPath = path.join(REPO, 'docs/ai-flavor-redline-sources.md');
  const exists = fs.existsSync(docPath);
  const raw = exists ? fs.readFileSync(docPath, 'utf8') : '';
  const doc = raw.replace(/\\\|/g, '|');
  const corpus = redlinesMod.AI_FLAVOR_CORPUS;
  const sources = corpus.sources || [];
  const rules = redlinesMod.SOURCED_AI_FLAVOR_REDLINES || [];
  ok('G1 文档存在且记录检索日期、关键词、检索方式',
    exists && raw.length > 3000
    && raw.includes('检索日期') && raw.includes(corpus.retrieved_at)
    && raw.includes('检索方式') && raw.includes('关键词')
    && (corpus.search?.keywords || []).every((k) => raw.includes(k)),
    `exists=${exists} len=${raw.length} kwMissing=${(corpus.search?.keywords || []).filter((k) => !raw.includes(k)).length}`);
  const missingSourceRows = sources.filter((s) => !doc.includes(`| ${s.id} |`) || !doc.includes(s.url) || !doc.includes(s.title) || !doc.includes(s.site));
  ok('G2 来源台账逐条列出：id / 标题 / 站点 / URL 均在文档中（含 page_fetched/snippet_only 状态）',
    missingSourceRows.length === 0 && sources.every((s) => doc.includes(s.status)),
    `missing=${missingSourceRows.map((s) => s.id).join(',')}`);
  const missingQuotes = sources.filter((s) => !doc.includes(s.quote.slice(0, Math.min(30, s.quote.length))));
  ok('G3 来源摘录在文档中可核对（每条来源 quote 前 30 字出现在台账表格里）',
    missingQuotes.length === 0, missingQuotes.map((s) => s.id).join(','));
  // 红线 → 来源映射表：解析 | key | kind | `pattern` | refs | count |
  const rows = new Map();
  for (const line of doc.split('\n')) {
    const m = /^\|\s*([A-Za-z0-9_]+)\s*\|\s*(word|phrase|regex|format)\s*\|\s*`([^`]*)`\s*\|\s*([^|]*)\|\s*(\d+)\s*\|/.exec(line);
    if (m) rows.set(m[1], { kind: m[2], pattern: m[3], refs: m[4].split(',').map((s) => s.trim()).filter(Boolean), count: Number(m[5]) });
  }
  const mapMismatch = [];
  for (const r of rules) {
    const row = rows.get(r.key);
    if (!row || row.kind !== r.kind || row.pattern !== r.pattern
      || JSON.stringify(row.refs) !== JSON.stringify(r.source_refs)
      || row.count !== r.source_refs.length) {
      mapMismatch.push(r.key);
    }
  }
  ok('G4 文档「红线 → 来源映射」覆盖全部规则 key，kind/pattern/source_refs 与 corpus 一一对应',
    rows.size === rules.length && mapMismatch.length === 0,
    `rows=${rows.size} rules=${rules.length} mismatch=${mapMismatch.slice(0, 5).join(',')}`);
  ok('G5 文档说明状态分布/未验证项/语义线索边界（不把语义线索伪装成确定性规则）',
    raw.includes('page_fetched') && raw.includes('snippet_only') && raw.includes('未验证')
    && raw.includes('语义线索') && raw.includes('语义线索清单'),
    '缺少口径说明');
} catch (e) {
  ok('G 文档审计', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// 收尾
// ════════════════════════════════════════════════════════════════════════════
try { db.close(); } catch { /* 忽略 */ }
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 清理尽力而为 */ }
console.log('');
if (fails.length) {
  console.log(`G5 独立验收（题材边界/变更集/手动链路/一键成书/叙事/红线/文档）：通过 ${pass} / 失败 ${fails.length}`);
  for (const f of fails) console.log(`  ✗ ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  process.exit(1);
}
console.log(`G5 独立验收（题材边界/变更集/手动链路/一键成书/叙事/红线/文档）：通过 ${pass} / 失败 0`);
