#!/usr/bin/env node
/**
 * scripts/test-review-core-data.mjs —— 审查整改（core-data）离线回归：
 *   NS-001 空值清空正文保护     NS-002 局部更新跨书挂接     NS-003 通用路由严格分派/ID
 *   NS-006 还原外键/结构校验    NS-007 还原后缓存/预算/全文索引   NS-008 withTransaction txDepth
 *   NS-009 章节父子环写侧       NS-024 通用 PUT 空更新 400     NS-030 GET /api/works/meta
 *   NS-037 批量写回版本校验（服务端）                         NS-039 v1.3.2 旧备份兼容还原
 *
 * 全部在 os.tmpdir() 下的全新临时目录/临时 SQLite + 随机回环端口运行：
 *   · 不触碰 data/ 真实作者库；
 *   · 不调用任何模型/外部 API；
 *   · 还原类用例用合成备份（含由 git 标签 v1.3.2 的 db.js 现场生成的旧版合成库）。
 *
 * 用法：node scripts/test-review-core-data.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? '  — ' + detail : ''}`); }
};
const section = (t) => console.log(`\n【${t}】`);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-review-core-'));
const servers = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startServer(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(port),
      NOVELSTUDIO_DATA_DIR: dataDir,
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      NOVELSTUDIO_OPENVIKING_PEER_ID: 'ci-review-core',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 40000) {
    if (child.exitCode !== null) throw new Error('隔离实例提前退出：' + log.slice(-1200));
    try {
      const r = await fetch(`${base}/api/works`, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) {
        const stop = async () => {
          try { child.kill(); } catch { /* 已退出 */ }
          const t = Date.now();
          while (child.exitCode === null && Date.now() - t < 5000) await sleep(50);
        };
        const srv = { base, child, dataDir, stop, getLog: () => log };
        servers.push(srv);
        return srv;
      }
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  try { child.kill(); } catch { /* 已退出 */ }
  throw new Error('隔离实例未在超时内就绪：' + log.slice(-1200));
}

async function api(base, method, pathname, body, headers = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 直接以测试侧连接读/改临时库（仅在服务端空闲时用；绝不触碰 data/）。 */
function withTempDb(dataDir, fn) {
  const dbPath = path.join(dataDir, 'novel.db');
  const conn = new DatabaseSync(dbPath);
  try {
    conn.exec('PRAGMA busy_timeout = 5000;');
    return fn(conn);
  } finally {
    try { conn.close(); } catch { /* 已关闭 */ }
  }
}
const countManualHistory = (dataDir, chapterId) => withTempDb(dataDir, (c) => Number(c.prepare("SELECT COUNT(*) AS n FROM chapter_save_versions WHERE chapter_id = ? AND kind = 'manual'").get(chapterId).n));
const countRevisions = (dataDir, chapterId) => withTempDb(dataDir, (c) => Number(c.prepare('SELECT COUNT(*) AS n FROM story_chapter_revisions WHERE chapter_id = ?').get(chapterId).n));

/* ───────────────────────────── NS-008 txDepth ───────────────────────────── */
function testTxDepth() {
  section('NS-008 withTransaction：提交失败不破坏 txDepth / 嵌套仅回滚规定范围');
  const dir = path.join(tmpRoot, 'tx');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'tx-child.mjs');
  fs.writeFileSync(script, `
import { db, withTransaction, inTransaction } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'db.js')).href)};
db.exec('PRAGMA foreign_keys = ON');
db.exec('CREATE TABLE tx_parent (id INTEGER PRIMARY KEY)');
db.exec('CREATE TABLE tx_child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES tx_parent(id) DEFERRABLE INITIALLY DEFERRED)');
const out = { firstError: '', afterFailedCount: -1, nextWrites: [], nested: {}, flags: {} };
try {
  withTransaction(() => { db.prepare('INSERT INTO tx_child (id, pid) VALUES (1, 999)').run(); });
} catch (e) { out.firstError = String(e && e.message); }
out.afterFailedCount = db.prepare('SELECT COUNT(*) AS n FROM tx_child').get().n;
try {
  withTransaction(() => { db.prepare('INSERT INTO tx_parent (id) VALUES (1)').run(); });
  withTransaction(() => { db.prepare('INSERT INTO tx_child (id, pid) VALUES (2, 1)').run(); });
  withTransaction(() => { db.prepare('INSERT INTO tx_parent (id) VALUES (2)').run(); });
  out.nextWrites = ['ok', 'ok', 'ok'];
} catch (e) { out.nextWrites = ['FAIL', String(e && e.message)]; }
withTransaction(() => {
  db.prepare('INSERT INTO tx_parent (id) VALUES (3)').run();
  try {
    withTransaction(() => {
      db.prepare('INSERT INTO tx_parent (id) VALUES (4)').run();
      throw new Error('inner boom');
    });
  } catch (e) { out.nested.innerError = String(e && e.message); }
  db.prepare('INSERT INTO tx_parent (id) VALUES (5)').run();
});
out.nested.parents = db.prepare('SELECT id FROM tx_parent ORDER BY id').all().map((r) => Number(r.id));
out.nested.children = db.prepare('SELECT id FROM tx_child ORDER BY id').all().map((r) => Number(r.id));
out.flags.inTransactionAfter = inTransaction();
out.flags.rawTxOpenAfter = db.isTransaction === true;
console.log('TX_RESULT ' + JSON.stringify(out));
db.close();
`);
  const env = { ...process.env, NOVELSTUDIO_DATA_DIR: path.join(dir, 'data'), NOVELSTUDIO_OV_DISABLED: '1', NOVELSTUDIO_OPENVIKING_PEER_ID: 'ci-review-core' };
  let out = '';
  try {
    out = execFileSync(process.execPath, [script], { cwd: REPO, env, encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    ok('tx 子进程正常退出', false, `${e.message} ${String(e.stdout || '').slice(-300)} ${String(e.stderr || '').slice(-500)}`);
    return;
  }
  const line = out.split(/\r?\n/).find((l) => l.startsWith('TX_RESULT '));
  if (!line) { ok('tx 子进程输出 TX_RESULT', false, out.slice(-400)); return; }
  const r = JSON.parse(line.slice('TX_RESULT '.length));
  ok('COMMIT 因延迟外键失败时抛出原始外键错误', /FOREIGN KEY/i.test(r.firstError), r.firstError);
  ok('失败事务已回滚（子表 0 行）', r.afterFailedCount === 0, `count=${r.afterFailedCount}`);
  ok('同一封装后续连续合法写入均成功（不再出现 sp_-1 语法错误）', JSON.stringify(r.nextWrites) === JSON.stringify(['ok', 'ok', 'ok']), JSON.stringify(r.nextWrites));
  ok('嵌套失败只回滚内层 SAVEPOINT，外层写入保留', JSON.stringify(r.nested.parents) === JSON.stringify([1, 2, 3, 5]) && JSON.stringify(r.nested.children) === JSON.stringify([2]) && r.nested.innerError === 'inner boom', JSON.stringify(r.nested));
  ok('退出后 JS 深度为 0 且 SQLite 无未结事务', r.flags.inTransactionAfter === false && r.flags.rawTxOpenAfter === false, JSON.stringify(r.flags));
}

/* ───────────────────── HTTP CRUD：NS-001/002/003/009/024/030/037 ───────────────────── */
async function testCrudAndBatch() {
  section('HTTP：通用 CRUD / 批量写回 / meta（隔离临时库）');
  const srv = await startServer(path.join(tmpRoot, 'crud-data'));
  const { base, dataDir } = srv;
  const A = (await api(base, 'POST', '/api/works', { title: '甲书' })).json.id;
  const B = (await api(base, 'POST', '/api/works', { title: '乙书' })).json.id;
  ok('创建工作甲/乙', Number.isInteger(A) && Number.isInteger(B) && A !== B, `${A},${B}`);

  /* NS-003 */
  section('NS-003 通用路由严格分派 / 规范 ID / 非法过滤');
  {
    const volA = (await api(base, 'POST', '/api/volumes', { work_id: A, title: '甲卷一' })).json.id;
    const chA = (await api(base, 'POST', '/api/chapters', { work_id: A, volume_id: volA, title: '甲章一', content: '<p>甲书正文</p>' })).json.id;
    const rTailGet = await api(base, 'GET', `/api/works/${A}/unrelated`);
    ok('多余尾段 GET 404', rTailGet.status === 404, `status=${rTailGet.status}`);
    const rTailDel = await api(base, 'DELETE', `/api/works/${A}/unrelated`);
    const still = await api(base, 'GET', `/api/works/${A}`);
    const chStill = await api(base, 'GET', `/api/chapters/${chA}`);
    ok('多余尾段 DELETE 404 且作品/章节未被删除', rTailDel.status === 404 && still.status === 200 && chStill.status === 200, `del=${rTailDel.status} work=${still.status} chapter=${chStill.status}`);
    const rItemPost = await api(base, 'POST', `/api/works/${A}`, { title: '不该被插入' });
    const worksAfter = (await api(base, 'GET', '/api/works')).json.length;
    ok('单项路径 POST 405 且未插入新作品', rItemPost.status === 405 && worksAfter === 2, `status=${rItemPost.status} works=${worksAfter}`);
    const rCollPut = await api(base, 'PUT', '/api/works', { title: 'x' });
    ok('集合路径 PUT 405', rCollPut.status === 405, `status=${rCollPut.status}`);
    const badIds = ['02', `${B}e0`, `0x${B.toString(16)}`, `${B}.0`, '9007199254740993', '12abc'];
    let allBad404 = true; const detail = [];
    for (const bad of badIds) {
      const r = await api(base, 'GET', `/api/works/${bad}`);
      if (r.status !== 404) { allBad404 = false; detail.push(`${bad}→${r.status}`); }
    }
    ok('非规范/超安全范围 ID 一律 404', allBad404, detail.join(','));
    const okId = await api(base, 'GET', `/api/works/${B}`);
    ok('合法规范 ID 详情仍 200', okId.status === 200 && okId.json.id === B, `status=${okId.status}`);
    const badFilters = ['1e0', '0x1', 'abc', '0', '02', '-1'];
    let allFilter400 = true; const fd = [];
    for (const f of badFilters) {
      const r = await api(base, 'GET', `/api/chapters?work_id=${encodeURIComponent(f)}`);
      if (r.status !== 400) { allFilter400 = false; fd.push(`${f}→${r.status}`); }
    }
    ok('非法过滤参数（非规范/非正整数/文本）一律 400', allFilter400, fd.join(','));
    const okFilter = await api(base, 'GET', `/api/chapters?work_id=${A}`);
    ok('合法过滤参数仍 200 且只返回该作品章节', okFilter.status === 200 && Array.isArray(okFilter.json) && okFilter.json.length >= 1 && okFilter.json.every((c) => c.work_id === A), `status=${okFilter.status} n=${(okFilter.json || []).length}`);
    const badColumn = await api(base, 'GET', '/api/works?work_id=5');
    ok('不支持的过滤列仍 400', badColumn.status === 400, `status=${badColumn.status}`);
  }

  /* NS-024 空更新 */
  section('NS-024 通用 PUT 空有效更新字段 → 400 EMPTY_UPDATE；不存在 → 404');
  {
    const ch = (await api(base, 'POST', '/api/chapters', { work_id: A, title: '空更新章' })).json.id;
    const rEmpty = await api(base, 'PUT', `/api/chapters/${ch}`, {});
    ok('PUT 章节 {} → 400 EMPTY_UPDATE', rEmpty.status === 400 && rEmpty.json?.code === 'EMPTY_UPDATE', `status=${rEmpty.status} ${rEmpty.text.slice(0, 120)}`);
    const cur = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    const rLockOnly = await api(base, 'PUT', `/api/chapters/${ch}`, { _if_updated_at: cur.updated_at });
    ok('只带 _if_updated_at（无更新字段）同样 400 EMPTY_UPDATE', rLockOnly.status === 400 && rLockOnly.json?.code === 'EMPTY_UPDATE', `status=${rLockOnly.status}`);
    const rWEmpty = await api(base, 'PUT', `/api/works/${A}`, {});
    ok('PUT 作品 {} → 400 EMPTY_UPDATE', rWEmpty.status === 400 && rWEmpty.json?.code === 'EMPTY_UPDATE', `status=${rWEmpty.status}`);
    const rMissing = await api(base, 'PUT', '/api/works/999999', {});
    const rMissingTitle = await api(base, 'PUT', '/api/works/999999', { title: 'x' });
    ok('不存在的资源仍 404（空体/有字段都是）', rMissing.status === 404 && rMissingTitle.status === 404, `${rMissing.status}/${rMissingTitle.status}`);
    const cfg = await api(base, 'POST', '/api/api_configs', { name: '掩码测试', api_key: 'sk-test-core-1234567890' });
    const cfgId = cfg.json.id;
    const before = await api(base, 'GET', `/api/api_configs/${cfgId}`);
    const rKeyNullOnly = await api(base, 'PUT', `/api/api_configs/${cfgId}`, { api_key: null });
    ok('api_configs 仅 api_key:null → 视为无更新字段 400 EMPTY_UPDATE', rKeyNullOnly.status === 400 && rKeyNullOnly.json?.code === 'EMPTY_UPDATE', `status=${rKeyNullOnly.status}`);
    const rKeep = await api(base, 'PUT', `/api/api_configs/${cfgId}`, { api_key: null, name: '掩码测试改名' });
    const after = await api(base, 'GET', `/api/api_configs/${cfgId}`);
    ok('api_key:null + 有效字段可更新且 key 保留（仅掩码回显）', rKeep.status === 200 && after.json.name === '掩码测试改名' && after.json.api_key === before.json.api_key && !after.text.includes('sk-test-core-1234567890'), `status=${rKeep.status}`);
  }

  /* NS-002 跨书挂接 */
  section('NS-002 局部更新禁止跨书挂接（含已有异常只报不改）');
  {
    const volA = (await api(base, 'POST', '/api/volumes', { work_id: A, title: '甲卷' })).json.id;
    const parentA = (await api(base, 'POST', '/api/chapters', { work_id: A, volume_id: volA, title: '甲父章' })).json.id;
    const childA = (await api(base, 'POST', '/api/chapters', { work_id: A, volume_id: volA, parent_id: parentA, title: '甲子章', content: '<p>甲子章正文</p>' })).json.id;
    const volB = (await api(base, 'POST', '/api/volumes', { work_id: B, title: '乙卷' })).json.id;
    const chB = (await api(base, 'POST', '/api/chapters', { work_id: B, volume_id: volB, title: '乙章', content: '<p>乙书正文内容</p>' })).json.id;
    const cB1 = (await api(base, 'POST', '/api/characters', { work_id: B, name: '乙角色甲' })).json.id;
    const cB2 = (await api(base, 'POST', '/api/characters', { work_id: B, name: '乙角色乙' })).json.id;
    const relB = (await api(base, 'POST', '/api/relations', { work_id: B, from_character_id: cB1, to_character_id: cB2, relation: '朋友' })).json.id;
    const histB = (await api(base, 'POST', '/api/chapter_versions', { chapter_id: chB, title: '乙章旧稿', summary: '', content: '<p>乙书历史</p>' })).json.id;

    const rChild = await api(base, 'PUT', `/api/chapters/${childA}`, { work_id: B });
    const gChild = (await api(base, 'GET', `/api/chapters/${childA}`)).json;
    ok('只改子章 work_id → 400 且旧值完整', rChild.status === 400 && rChild.json?.code === 'CROSS_WORK_REASSIGN' && gChild.work_id === A && gChild.volume_id === volA && gChild.parent_id === parentA, `status=${rChild.status} ${rChild.text.slice(0, 100)}`);
    const rParent = await api(base, 'PUT', `/api/chapters/${parentA}`, { work_id: B });
    const gParent = (await api(base, 'GET', `/api/chapters/${parentA}`)).json;
    ok('只改父章 work_id → 400 且旧值完整', rParent.status === 400 && gParent.work_id === A && gParent.volume_id === volA, `status=${rParent.status}`);
    const rVol = await api(base, 'PUT', `/api/volumes/${volA}`, { work_id: B });
    const gVol = (await api(base, 'GET', `/api/volumes/${volA}`)).json;
    ok('只改卷 work_id → 400 且旧值完整', rVol.status === 400 && gVol.work_id === A, `status=${rVol.status}`);
    const rCrossVol = await api(base, 'PUT', `/api/chapters/${childA}`, { volume_id: volB });
    ok('把甲章挂到乙卷 → 400（同作品校验）', rCrossVol.status === 400, `status=${rCrossVol.status}`);
    const rSame = await api(base, 'PUT', `/api/chapters/${childA}`, { work_id: A, title: '甲子章改名' });
    const gSame = (await api(base, 'GET', `/api/chapters/${childA}`)).json;
    ok('work_id 原值（同书）照常可更新', rSame.status === 200 && gSame.work_id === A && gSame.title === '甲子章改名', `status=${rSame.status}`);

    // 已有异常行：直接改库制造「子章挂乙、卷/父仍在甲」，再走通用更新只能被拒、不得自动改写
    withTempDb(dataDir, (c) => { c.exec('PRAGMA busy_timeout = 5000;'); c.prepare('UPDATE chapters SET work_id = ? WHERE id = ?').run(B, childA); });
    const rAnomaly = await api(base, 'PUT', `/api/chapters/${childA}`, { title: '异常行改名尝试' });
    const anomalyRow = withTempDb(dataDir, (c) => c.prepare('SELECT work_id, volume_id, parent_id, title FROM chapters WHERE id = ?').get(childA));
    ok('已有跨书异常行：通用更新被拒且零自动改写', rAnomaly.status === 400 && anomalyRow.work_id === B && anomalyRow.volume_id === volA && anomalyRow.parent_id === parentA && anomalyRow.title === '甲子章改名', `status=${rAnomaly.status} row=${JSON.stringify(anomalyRow)}`);
    withTempDb(dataDir, (c) => { c.prepare('UPDATE chapters SET work_id = ? WHERE id = ?').run(A, childA); });

    const delA = await api(base, 'DELETE', `/api/works/${A}`);
    const gChB = await api(base, 'GET', `/api/chapters/${chB}`);
    const gVolB = await api(base, 'GET', `/api/volumes/${volB}`);
    const gRelB = await api(base, 'GET', `/api/relations/${relB}`);
    const gHistB = await api(base, 'GET', `/api/chapter_versions?chapter_id=${chB}`);
    const fk = withTempDb(dataDir, (c) => c.prepare('PRAGMA foreign_key_check').all());
    ok('删除甲书不改变乙书章节/卷/关系/历史', delA.status === 200 && gChB.status === 200 && gChB.json.content === '<p>乙书正文内容</p>' && gVolB.status === 200 && gRelB.status === 200 && Array.isArray(gHistB.json) && gHistB.json.some((v) => v.id === histB && v.content === '<p>乙书历史</p>'), `ch=${gChB.status} vol=${gVolB.status} rel=${gRelB.status} hist=${(gHistB.json || []).length}`);
    ok('删除后 foreign_key_check 无异常行', fk.length === 0, JSON.stringify(fk.slice(0, 3)));
    ok('甲书章节随删除不可读', (await api(base, 'GET', `/api/chapters/${childA}`)).status === 404);
  }

  /* NS-009 写侧环校验 */
  section('NS-009 章节父子环写侧校验（自环 / 两节点 / 多节点 / 旧环 / 合法深树）');
  {
    const H = (await api(base, 'POST', '/api/works', { title: '环书' })).json.id;
    const mk = async (title) => (await api(base, 'POST', '/api/chapters', { work_id: H, title })).json.id;
    const h1 = await mk('h1'); const h2 = await mk('h2'); const h3 = await mk('h3');
    const rSelf = await api(base, 'PUT', `/api/chapters/${h1}`, { parent_id: h1 });
    ok('自引用 parent_id=自己 → 400 且不改原图', rSelf.status === 400 && (await api(base, 'GET', `/api/chapters/${h1}`)).json.parent_id === null, `status=${rSelf.status}`);
    const set12 = await api(base, 'PUT', `/api/chapters/${h1}`, { parent_id: h2 });
    const rCycle2 = await api(base, 'PUT', `/api/chapters/${h2}`, { parent_id: h1 });
    const g2 = (await api(base, 'GET', `/api/chapters/${h2}`)).json;
    ok('两节点环（h2→h1→h2）→ 400 且 h2 仍无父', set12.status === 200 && rCycle2.status === 400 && g2.parent_id === null, `set=${set12.status} cyc=${rCycle2.status}`);
    // 三节点环：x→y→z→x
    const x = await mk('x3'); const y = await mk('y3'); const z = await mk('z3');
    const s1 = await api(base, 'PUT', `/api/chapters/${x}`, { parent_id: y });
    const s2 = await api(base, 'PUT', `/api/chapters/${y}`, { parent_id: z });
    const rCycle3 = await api(base, 'PUT', `/api/chapters/${z}`, { parent_id: x });
    const gz = (await api(base, 'GET', `/api/chapters/${z}`)).json;
    ok('多节点环（x→y→z→x）→ 400 且原图不变', s1.status === 200 && s2.status === 200 && rCycle3.status === 400 && gz.parent_id === null, `s=${s1.status}/${s2.status} cyc=${rCycle3.status} parent=${gz.parent_id}`);
    const d1 = await mk('d1'); const d2 = await mk('d2'); const d3 = await mk('d3'); const d4 = await mk('d4'); const d5 = await mk('d5');
    const links = [[d2, d1], [d3, d2], [d4, d3], [d5, d4]];
    let chainOk = true;
    for (const [c, p] of links) { const r = await api(base, 'PUT', `/api/chapters/${c}`, { parent_id: p }); if (r.status !== 200) chainOk = false; }
    // d3 的子树是 d4→d5；把 d3 移到 d1 下（不经过 d2，不成环）是合法同书移动。
    const move = await api(base, 'PUT', `/api/chapters/${d3}`, { parent_id: d1 });
    ok('合法深树 + 同书移动（d3 连同子树移到 d1 下）照常 200', chainOk && move.status === 200 && (await api(base, 'GET', `/api/chapters/${d3}`)).json.parent_id === d1, `chain=${chainOk} move=${move.status}`);
    const moveBad = await api(base, 'PUT', `/api/chapters/${d1}`, { parent_id: d5 });
    ok('把 d1 挂到其后代 d5 下（成环）→ 400 且不改图', moveBad.status === 400 && (await api(base, 'GET', `/api/chapters/${d1}`)).json.parent_id === null, `status=${moveBad.status}`);
    // 旧环：直接写库制造 oldx↔oldy，再把新章挂到旧环上 → 必须识别并拒绝
    const oldx = await mk('oldx'); const oldy = await mk('oldy'); const h4 = await mk('h4');
    withTempDb(dataDir, (c) => { c.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(oldy, oldx); c.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(oldx, oldy); });
    const rOldLoop = await api(base, 'PUT', `/api/chapters/${h4}`, { parent_id: oldx });
    ok('候选父链命中已存在的旧环 → 400 且不挂接', rOldLoop.status === 400 && (await api(base, 'GET', `/api/chapters/${h4}`)).json.parent_id === null, `status=${rOldLoop.status}`);
  }

  /* NS-001 空值绕过正文清空保护 */
  section('NS-001 空值绕过清空保护 / 节流窗口显式清空留最新旧稿');
  {
    const T = (await api(base, 'POST', '/api/works', { title: '丙书' })).json.id;
    const tState = await api(base, 'PUT', '/api/novel/state/temporal', { work_id: T, temporal_enabled: true, auto_analysis_enabled: false });
    ok('丙书开启时态（关闭自动分析）', tState.status === 200, `status=${tState.status} ${tState.text.slice(0, 120)}`);
    const v1 = '甲'.repeat(90);
    const v2 = '乙'.repeat(90);
    const ch = (await api(base, 'POST', '/api/chapters', { work_id: T, title: '清空测试', content: `<p>${v1}</p>` })).json.id;
    const r0 = countRevisions(dataDir, ch);
    const h0 = countManualHistory(dataDir, ch);
    const beforeGet = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    const contents = [null, 123, { a: 1 }, ['x']];
    let all4xx = true; const codes = [];
    for (const bad of contents) {
      const r = await api(base, 'PUT', `/api/chapters/${ch}`, { content: bad });
      if (!(r.status >= 400 && r.status < 500) || r.json?.code !== 'INVALID_CONTENT_TYPE') { all4xx = false; codes.push(`${JSON.stringify(bad)}→${r.status}/${r.json?.code}`); }
    }
    const afterBadGet = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    ok('非字符串 content（null/数字/对象/数组）全部 4xx INVALID_CONTENT_TYPE 且正文/时间戳未动',
      all4xx && afterBadGet.content === beforeGet.content && afterBadGet.updated_at === beforeGet.updated_at, codes.join(','));
    ok('拒绝非字符串后历史与修订数未动', countRevisions(dataDir, ch) === r0 && countManualHistory(dataDir, ch) === h0, `rev=${countRevisions(dataDir, ch)}/${r0} hist=${countManualHistory(dataDir, ch)}/${h0}`);
    const rEmpty = await api(base, 'PUT', `/api/chapters/${ch}`, { content: '' });
    ok('未确认空串仍 409 EMPTY_OVERWRITE_BLOCKED', rEmpty.status === 409 && rEmpty.json?.code === 'EMPTY_OVERWRITE_BLOCKED', `status=${rEmpty.status}`);
    const rHtml = await api(base, 'PUT', `/api/chapters/${ch}`, { content: '<p><br></p>' });
    ok('未确认空 HTML 仍 409 EMPTY_OVERWRITE_BLOCKED', rHtml.status === 409 && rHtml.json?.code === 'EMPTY_OVERWRITE_BLOCKED', `status=${rHtml.status}`);
    ok('未确认清空被拒后正文/修订未动', (await api(base, 'GET', `/api/chapters/${ch}`)).json.content === `<p>${v1}</p>` && countRevisions(dataDir, ch) === r0);
    const rTitle = await api(base, 'PUT', `/api/chapters/${ch}`, { title: '清空测试改名' });
    const gTitle = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    ok('省略正文只改标题成功且正文保持', rTitle.status === 200 && gTitle.title === '清空测试改名' && gTitle.content === `<p>${v1}</p>`, `status=${rTitle.status}`);
    ok('只改标题不推进修订', countRevisions(dataDir, ch) === r0, `rev=${countRevisions(dataDir, ch)}/${r0}`);

    const rV2 = await api(base, 'PUT', `/api/chapters/${ch}`, { content: `<p>${v2}</p>` });
    const revAfterV2 = countRevisions(dataDir, ch);
    const histAfterV2 = (await api(base, 'GET', `/api/chapter_versions?chapter_id=${ch}`)).json || [];
    ok('保存第二版成功并留下第一版快照（进入 90 秒节流窗口）', rV2.status === 200 && revAfterV2 === r0 + 1 && histAfterV2.length === h0 + 1 && histAfterV2[0].content === `<p>${v1}</p>`, `rev=${revAfterV2}/${r0 + 1} hist=${histAfterV2.length}`);
    const rV2Empty = await api(base, 'PUT', `/api/chapters/${ch}`, { content: '' });
    ok('节流窗口内未确认清空仍 409', rV2Empty.status === 409 && rV2Empty.json?.code === 'EMPTY_OVERWRITE_BLOCKED', `status=${rV2Empty.status}`);
    const curBeforeClear = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    const revBeforeClear = countRevisions(dataDir, ch);
    const rClear = await api(base, 'PUT', `/api/chapters/${ch}`, { content: '', confirm_empty: true });
    const gClear = (await api(base, 'GET', `/api/chapters/${ch}`)).json;
    const histAfterClear = (await api(base, 'GET', `/api/chapter_versions?chapter_id=${ch}`)).json || [];
    const revAfterClear = countRevisions(dataDir, ch);
    ok('节流窗口内显式确认清空成功且正文已清空', rClear.status === 200 && gClear.content === '' && gClear.updated_at !== curBeforeClear.updated_at, `status=${rClear.status} len=${String(gClear.content).length}`);
    ok('显式清空从历史可读回清空前的“最新正文”（第二版，而非第一版）', histAfterClear.length === histAfterV2.length + 1 && histAfterClear.some((v) => v.content === `<p>${v2}</p>`) && !histAfterClear.some((v) => v.content === '<p></p>'), `n=${histAfterClear.length} latest=${String(histAfterClear[0] && histAfterClear[0].content).slice(0, 20)}`);
    ok('启用时态时清空只推进一次修订', revAfterClear === revBeforeClear + 1 && revAfterClear === revAfterV2 + 1, `rev=${revAfterClear} prev=${revBeforeClear} v2=${revAfterV2}`);
  }

  /* NS-037 批量写回版本保护 */
  section('NS-037 批量生成写回：版本/空章约束、冲突保留人工稿与候选、未改空章照常写回');
  {
    const W = (await api(base, 'POST', '/api/works', { title: '丁书' })).json.id;
    const e1 = (await api(base, 'POST', '/api/chapters', { work_id: W, title: '空章一' })).json.id;
    const e2 = (await api(base, 'POST', '/api/chapters', { work_id: W, title: '空章二' })).json.id;
    const emptyList = await api(base, 'GET', `/api/novel/empty_chapters?work_id=${W}`);
    const row1 = (emptyList.json?.chapters || []).find((c) => c.id === e1);
    ok('empty_chapters 每行带 updated_at 基线', emptyList.status === 200 && !!row1 && typeof row1.updated_at === 'string' && row1.updated_at.length > 0, JSON.stringify(row1 || {}));
    const base1 = row1.updated_at;
    const base2 = (emptyList.json.chapters.find((c) => c.id === e2)).updated_at;

    // 排队后作者手动保存人工稿
    const manual = '<p>' + '人工稿件内容'.repeat(20) + '</p>';
    const rManual = await api(base, 'PUT', `/api/chapters/${e1}`, { content: manual });
    const gManual = (await api(base, 'GET', `/api/chapters/${e1}`)).json;
    ok('排队后手动保存人工稿成功（updated_at 前进）', rManual.status === 200 && gManual.content === manual && gManual.updated_at !== base1, `status=${rManual.status}`);
    const manualHistBefore = countManualHistory(dataDir, e1);
    const manualRevBefore = countRevisions(dataDir, e1);
    const candidate = '<p>' + 'AI候选正文'.repeat(20) + '</p>';
    const rConflict = await api(base, 'POST', '/api/novel/chapter_save', { chapter_id: e1, content: candidate, expected_updated_at: base1, require_empty: true });
    const gAfterConflict = (await api(base, 'GET', `/api/chapters/${e1}`)).json;
    const cj = rConflict.json || {};
    ok('版本冲突返回 409 CHAPTER_WRITE_CONFLICT 且带冲突上下文', rConflict.status === 409 && cj.code === 'CHAPTER_WRITE_CONFLICT' && cj.conflict === true && cj.chapter_id === e1 && cj.current && cj.current.content === manual && cj.current.updated_at === gManual.updated_at && typeof cj.current.content_hash === 'string' && Number(cj.candidate_draft_id) > 0, `status=${rConflict.status} body=${rConflict.text.slice(0, 200)}`);
    ok('冲突后人工正文/updated_at/历史/修订保持不变',
      gAfterConflict.content === manual && gAfterConflict.updated_at === gManual.updated_at && countManualHistory(dataDir, e1) === manualHistBefore && countRevisions(dataDir, e1) === manualRevBefore,
      `content_ok=${gAfterConflict.content === manual} hist=${countManualHistory(dataDir, e1)}/${manualHistBefore} rev=${countRevisions(dataDir, e1)}/${manualRevBefore}`);
    const draftRes = await api(base, 'GET', `/api/novel/draft?chapter_id=${e1}`);
    ok('AI 候选已另存为草稿可找回（draft 内容与候选一致）', draftRes.status === 200 && draftRes.json?.draft && Number(draftRes.json.draft.id) === Number(cj.candidate_draft_id) && draftRes.json.draft.content === candidate, `draft=${JSON.stringify(draftRes.json?.draft || null).slice(0, 120)}`);
    const rRetry = await api(base, 'POST', '/api/novel/chapter_save', { chapter_id: e1, content: candidate, expected_updated_at: base1, require_empty: true });
    ok('提交重试（同一过期基线）仍 409 且不覆盖人工稿', rRetry.status === 409 && rRetry.json?.code === 'CHAPTER_WRITE_CONFLICT' && (await api(base, 'GET', `/api/chapters/${e1}`)).json.content === manual, `status=${rRetry.status}`);
    // 仅 require_empty 约束（基线是当前 updated_at，但章已有正文）
    const rFilled = await api(base, 'POST', '/api/novel/chapter_save', { chapter_id: e1, content: candidate, expected_updated_at: gManual.updated_at, require_empty: true });
    ok('版本一致但章已有正文（require_empty）→ 409 冲突', rFilled.status === 409 && rFilled.json?.code === 'CHAPTER_WRITE_CONFLICT', `status=${rFilled.status}`);
    // 未修改的空章照常写回
    const ai2 = '<p>' + '第二章AI正文'.repeat(20) + '</p>';
    const rOk2 = await api(base, 'POST', '/api/novel/chapter_save', { chapter_id: e2, content: ai2, expected_updated_at: base2, require_empty: true });
    const g2 = (await api(base, 'GET', `/api/chapters/${e2}`)).json;
    ok('未修改空章带基线写回成功', rOk2.status === 200 && rOk2.json?.ok === true && g2.content === ai2, `status=${rOk2.status} ${rOk2.text.slice(0, 120)}`);
    ok('写回成功留下旧稿历史版本', countManualHistory(dataDir, e2) === 1, `hist=${countManualHistory(dataDir, e2)}`);
    // 不传新字段的老调用方语义不变
    const legacy = '<p>' + '旧调用方内容'.repeat(20) + '</p>';
    const rLegacy = await api(base, 'POST', '/api/novel/chapter_save', { chapter_id: e1, content: legacy });
    ok('未传 expected_updated_at/require_empty 的老调用方语义不变（200）', rLegacy.status === 200 && (await api(base, 'GET', `/api/chapters/${e1}`)).json.content === legacy, `status=${rLegacy.status}`);
  }

  /* NS-030 meta */
  section('NS-030 GET /api/works/meta：轻量统计、不返回正文、revision 随变更更新、非法 ids 400');
  {
    const M = (await api(base, 'POST', '/api/works', { title: '书架书' })).json.id;
    const c1 = (await api(base, 'POST', '/api/chapters', { work_id: M, title: '第一章', content: '<p>你好 世界</p>' })).json.id;
    const c2 = (await api(base, 'POST', '/api/chapters', { work_id: M, title: '第二章', content: '<p>abc def</p>' })).json.id;
    const r1 = await api(base, 'GET', `/api/works/meta?ids=${M}`);
    const item = (r1.json?.items || [])[0] || {};
    ok('meta 返回统计项形状正确', r1.status === 200 && r1.json.ok === true && item.work_id === M && item.chapters === 2 && item.words === 10 && typeof item.revision === 'string' && item.revision.length > 0, JSON.stringify(item));
    ok('meta 响应不含正文 content 字段或正文片段', !JSON.stringify(r1.json).includes('你好') && !JSON.stringify(r1.json).includes('abc def') && !Object.prototype.hasOwnProperty.call(item, 'content'), JSON.stringify(item).slice(0, 160));
    const upd = await api(base, 'PUT', `/api/chapters/${c1}`, { title: '第一章改名' });
    const r2 = await api(base, 'GET', `/api/works/meta?ids=${M}`);
    const item2 = (r2.json?.items || [])[0] || {};
    const ch1 = (await api(base, 'GET', `/api/chapters/${c1}`)).json;
    ok('recent_* 指向最近更新的一章且字段一致', upd.status === 200 && item2.recent_id === c1 && item2.recent_title === '第一章改名' && item2.recent_updated_at === ch1.updated_at, JSON.stringify({ recent: item2.recent_id, id: c1, ru: item2.recent_updated_at, cu: ch1.updated_at }));
    ok('只改标题也改变 revision（内容/时间戳进指纹）', item2.revision !== item.revision, `${item.revision} -> ${item2.revision}`);
    const r3 = await api(base, 'GET', `/api/works/meta?ids=${M}`);
    const updContent = await api(base, 'PUT', `/api/chapters/${c2}`, { content: '<p>abcd</p>' });
    const r4 = await api(base, 'GET', `/api/works/meta?ids=${M}`);
    const item4 = (r4.json?.items || [])[0] || {};
    ok('正文变化后 words 与 revision 同步变化', updContent.status === 200 && item4.words === 8 && item4.revision !== (r3.json.items[0] || {}).revision, `words=${item4.words}`);
    const del = await api(base, 'DELETE', `/api/chapters/${c2}`);
    const r5 = await api(base, 'GET', `/api/works/meta?ids=${M}`);
    const item5 = (r5.json?.items || [])[0] || {};
    ok('删章后 chapters/revision 更新', del.status === 200 && item5.chapters === 1 && item5.revision !== item4.revision, `chapters=${item5.chapters}`);
    const rAll = await api(base, 'GET', '/api/works/meta');
    ok('省略 ids 返回全部作品统计', rAll.status === 200 && Array.isArray(rAll.json?.items) && rAll.json.items.some((x) => x.work_id === M) && rAll.json.items.every((x) => typeof x.revision === 'string' && !Object.prototype.hasOwnProperty.call(x, 'content')), `n=${(rAll.json?.items || []).length}`);
    const bads = ['abc', '0', '1,,2', '', '02', `${M},abc`, '-1'];
    let badOk = true; const bd = [];
    for (const b of bads) {
      const r = await api(base, 'GET', `/api/works/meta?ids=${encodeURIComponent(b)}`);
      if (r.status !== 400) { badOk = false; bd.push(`${b}→${r.status}`); }
    }
    ok('非法 ids 列表一律 400', badOk, bd.join(','));
    const miss = await api(base, 'GET', `/api/works/meta?ids=${M},99999`);
    ok('请求不存在作品 id 时仅返回存在的作品', miss.status === 200 && miss.json.items.length === 1 && miss.json.items[0].work_id === M, `n=${(miss.json?.items || []).length}`);
    ok('meta 子路径 POST/额外尾段被拒', (await api(base, 'POST', '/api/works/meta', {})).status === 405 && (await api(base, 'GET', '/api/works/meta/extra')).status === 404);
  }

  await srv.stop();
}

/* ───────────────────────────── 还原：NS-006 / NS-007 / NS-039 ───────────────────────────── */
function copyFileTo(tmpDir, src, name) {
  const dest = path.join(tmpDir, name);
  fs.copyFileSync(src, dest);
  return dest;
}
function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 用 git 标签 v1.3.2 的 db.js 现场生成一份合成旧版备份（不碰真实 data/）。 */
function buildV132Backup(workDir, backupPath) {
  const src = path.join(workDir, 'v132src');
  fs.mkdirSync(src, { recursive: true });
  const files = ['db.js', 'ai/policy.mjs', 'ai/db-migration-failfast.mjs', 'ai/one-click-book/autopilot/schema.mjs', 'package.json'];
  for (const p of files) {
    const buf = execFileSync('git', ['show', `v1.3.2:${p}`], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
    const dest = path.join(src, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
  const make = path.join(src, 'make-v132.mjs');
  fs.writeFileSync(make, `
import { db } from './db.js';
const iso = '2026-12-01T00:00:00.000Z';
db.exec('BEGIN');
const insWork = db.prepare('INSERT INTO works (title, description, created_at, updated_at) VALUES (?, ?, ?, ?)');
insWork.run('旧版书', '旧版简介', iso, iso);
const wid = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
db.prepare('INSERT INTO volumes (work_id, title, summary, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').run(wid, '旧版卷', '', iso, iso);
const vid = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
const content = '<p>' + '旧版正文内容'.repeat(14) + '</p>';
db.prepare('INSERT INTO chapters (work_id, volume_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(wid, vid, '旧版章一', content, iso, iso);
const cParent = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
db.prepare('INSERT INTO chapters (work_id, volume_id, parent_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(wid, vid, cParent, '旧版子章', '<p>旧版场景正文</p>', iso, iso);
const cChild = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
db.prepare('INSERT INTO chapter_save_versions (chapter_id, title, summary, content, created_at) VALUES (?, ?, ?, ?, ?)').run(cParent, '旧版章一', '', '<p>旧版历史稿</p>', iso);
const histId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
db.exec('COMMIT');
const out = process.argv[2];
const esc = String(out).replace(/'/g, "''");
db.exec("VACUUM INTO '" + esc + "'");
console.log('V132_RESULT ' + JSON.stringify({ wid, vid, cParent, cChild, histId, content }));
db.close();
`);
  const v132Data = path.join(workDir, 'v132data');
  fs.mkdirSync(v132Data, { recursive: true });
  const out = execFileSync(process.execPath, [make, backupPath], {
    cwd: REPO,
    env: { ...process.env, NOVELSTUDIO_DATA_DIR: v132Data, NOVELSTUDIO_OV_DISABLED: '1', NOVELSTUDIO_OPENVIKING_PEER_ID: 'ci-review-core' },
    encoding: 'utf8',
    timeout: 60000,
  });
  const line = out.split(/\r?\n/).find((l) => l.startsWith('V132_RESULT '));
  if (!line) throw new Error('v1.3.2 备份生成失败：' + out.slice(-500));
  return JSON.parse(line.slice('V132_RESULT '.length));
}

async function testRestore() {
  section('HTTP：备份还原（NS-006 外键/结构/同书、NS-007 缓存/预算/全文索引、NS-039 v1.3.2 兼容）');
  const srv = await startServer(path.join(tmpRoot, 'restore-data'));
  const { base, dataDir } = srv;
  const root = path.join(tmpRoot, 'restore-files');
  fs.mkdirSync(root, { recursive: true });

  // ── 构造备份前的当前库 ──
  const w1 = (await api(base, 'POST', '/api/works', { title: '备份书', description: '紫标简介' })).json.id;
  const v1 = (await api(base, 'POST', '/api/volumes', { work_id: w1, title: '备份卷' })).json.id;
  const backupContent = '<p>' + '备份正文'.repeat(30) + '</p>';
  const c1 = (await api(base, 'POST', '/api/chapters', { work_id: w1, volume_id: v1, title: '备份章', content: backupContent })).json.id;
  const hist1 = await api(base, 'POST', '/api/chapter_versions', { chapter_id: c1, title: '备份章', summary: '', content: '<p>备份历史老稿</p>' });
  const wOther = (await api(base, 'POST', '/api/works', { title: '另一书' })).json.id;
  const vOther = (await api(base, 'POST', '/api/volumes', { work_id: wOther, title: '另一卷' })).json.id;
  const cOther = (await api(base, 'POST', '/api/chapters', { work_id: wOther, volume_id: vOther, title: '另一章', content: '<p>另一书正文</p>' })).json.id;
  const bud0 = await api(base, 'PUT', '/api/novel/ocb-budget', { cap_cny: 0.1 });
  ok('备份前：设预算 0.1 元成功', bud0.status === 200 && bud0.json?.budget_cap_cny === 0.1, `status=${bud0.status} ${bud0.text.slice(0, 120)}`);
  const wiz = await api(base, 'POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: w1 });
  const wizardId = wiz.json?.wizard?.wizard_id;
  ok('备份前：建立向导会话（用于验证预算注入的还原后重建）', wiz.status === 201 && !!wizardId && wiz.json.wizard.budget_cap_cny === 0.1, `status=${wiz.status}`);

  // 资料库/全文索引（直接写临时库，合成内容）
  const ids = withTempDb(dataDir, (c) => {
    const insDoc = c.prepare("INSERT INTO library_docs (scope, work_id, uri, title, status, created_at, updated_at) VALUES ('shared', NULL, ?, ?, 'active', ?, ?)");
    const insIdx = c.prepare('INSERT INTO library_index (doc_id, uri, title, summary, keywords, head_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insFts = c.prepare('INSERT INTO library_index_fts (tokens, doc_id) VALUES (?, ?)');
    const ts = new Date().toISOString();
    insDoc.run('test://quartz', 'Quartz Manual', ts, ts);
    const qid = Number(c.prepare('SELECT last_insert_rowid() AS id').get().id);
    insIdx.run(qid, 'test://quartz', 'Quartz Manual', 'quartz summary', 'quartz', 'quartz stone notes', ts);
    insFts.run('quartz manual stone notes', qid);
    return { qid };
  });
  const backupResp = await api(base, 'POST', '/api/backup', { label: 'good' });
  const backupPath = backupResp.json?.backup?.path;
  ok('POST /api/backup 生成备份', backupResp.status === 201 && !!backupPath && fs.existsSync(backupPath), `status=${backupResp.status} ${backupResp.text.slice(0, 140)}`);
  const backupSha = sha256File(backupPath);

  // ── 备份后改动当前库（制造还原前的「新状态」） ──
  const blueText = '<p>' + '蓝标新正文'.repeat(30) + '</p>';
  const mutDesc = await api(base, 'PUT', `/api/works/${w1}`, { description: '蓝标简介' });
  const mutChapter = await api(base, 'PUT', `/api/chapters/${c1}`, { content: blueText });
  const bud1 = await api(base, 'PUT', '/api/novel/ocb-budget', { cap_cny: 8 });
  const w3 = (await api(base, 'POST', '/api/works', { title: '后加作品' })).json.id;
  withTempDb(dataDir, (c) => {
    const ts = new Date().toISOString();
    c.prepare("INSERT INTO library_docs (scope, work_id, uri, title, status, created_at, updated_at) VALUES ('shared', NULL, ?, ?, 'active', ?, ?)").run('test://copper', 'Copper Manual', ts, ts);
    const cid = Number(c.prepare('SELECT last_insert_rowid() AS id').get().id);
    c.prepare('INSERT INTO library_index (doc_id, uri, title, summary, keywords, head_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(cid, 'test://copper', 'Copper Manual', 'copper summary', 'copper', 'copper notes', ts);
    c.prepare('INSERT INTO library_index_fts (tokens, doc_id) VALUES (?, ?)').run('copper manual notes', cid);
  });
  ok('备份后改动（简介/章节/预算/新作品）均成功', mutDesc.status === 200 && mutChapter.status === 200 && bud1.status === 200 && Number.isInteger(w3), `${mutDesc.status}/${mutChapter.status}/${bud1.status}`);

  // ── 预热缓存（镜像上下文 / ai_context / 向导预算 / 全文索引）──
  const ctxUrl = `/api/novel/context?work_id=${w1}&chapter_id=${c1}&mode=full`;
  const preCtx = await api(base, 'GET', ctxUrl);
  const preAi = await api(base, 'GET', `/api/ai_context?chapter_id=${c1}`);
  ok('缓存预热：full 上下文已含“蓝标简介”', preCtx.status === 200 && String(preCtx.json?.assembled || '').includes('蓝标简介'), `status=${preCtx.status} len=${String(preCtx.json?.assembled || '').length}`);
  ok('缓存预热：ai_context 已含“蓝标简介”', preAi.status === 200 && String(preAi.json?.assembled || '').includes('蓝标简介'), `status=${preAi.status} len=${String(preAi.json?.assembled || '').length}`);
  const preWiz = await api(base, 'GET', `/api/one-click-book/wizard/${encodeURIComponent(wizardId)}`);
  ok('缓存预热：向导视图显示 8 元', preWiz.status === 200 && preWiz.json?.wizard?.budget_cap_cny === 8, `status=${preWiz.status} cap=${preWiz.json?.wizard?.budget_cap_cny}`);
  ok('还原前全文索引命中 quartz 与 copper', withTempDb(dataDir, (c) => c.prepare("SELECT COUNT(*) AS n FROM library_index_fts WHERE library_index_fts MATCH 'quartz'").get().n === 1 && c.prepare("SELECT COUNT(*) AS n FROM library_index_fts WHERE library_index_fts MATCH 'copper'").get().n === 1));

  // ── 合法备份还原 ──
  const restored = await api(base, 'POST', '/api/backup/restore', { path: backupPath });
  ok('合法备份还原 200（integrity ok）', restored.status === 200 && restored.json?.ok === true && restored.json?.integrity === 'ok', `status=${restored.status} ${restored.text.slice(0, 160)}`);
  const gW1 = await api(base, 'GET', `/api/works/${w1}`);
  const gW3 = await api(base, 'GET', `/api/works/${w3}`);
  ok('还原后库内简介恢复为“紫标简介”、备份后作品消失', gW1.status === 200 && gW1.json.description === '紫标简介' && gW3.status === 404, `desc=${gW1.json?.description} w3=${gW3.status}`);
  const postCtx = await api(base, 'GET', ctxUrl);
  ok('还原后首次 full 上下文即为还原库内容（旧缓存已失效）', postCtx.status === 200 && String(postCtx.json?.assembled || '').includes('紫标简介') && !String(postCtx.json?.assembled || '').includes('蓝标简介'), `len=${String(postCtx.json?.assembled || '').length}`);
  const postAi = await api(base, 'GET', `/api/ai_context?chapter_id=${c1}`);
  ok('还原后首次 ai_context 即为还原库内容', postAi.status === 200 && String(postAi.json?.assembled || '').includes('紫标简介') && !String(postAi.json?.assembled || '').includes('蓝标简介'), `len=${String(postAi.json?.assembled || '').length}`);
  const postBudget = await api(base, 'GET', '/api/novel/ocb-budget');
  const postWiz = await api(base, 'GET', `/api/one-click-book/wizard/${encodeURIComponent(wizardId)}`);
  ok('还原后预算校验与向导读取均为备份值 0.1 元', postBudget.status === 200 && postBudget.json?.budget_cap_cny === 0.1 && postWiz.status === 200 && postWiz.json?.wizard?.budget_cap_cny === 0.1, `budget=${postBudget.json?.budget_cap_cny} wiz=${postWiz.json?.wizard?.budget_cap_cny}`);
  const gC1 = await api(base, 'GET', `/api/chapters/${c1}`);
  const gHist1 = await api(base, 'GET', `/api/chapter_versions?chapter_id=${c1}`);
  ok('还原后章节正文与历史版本恢复', gC1.status === 200 && gC1.json.content === backupContent && Array.isArray(gHist1.json) && gHist1.json.some((v) => v.id === hist1.json.id && v.content === '<p>备份历史老稿</p>'), `content_ok=${gC1.json?.content === backupContent}`);
  const ftsAfter = withTempDb(dataDir, (c) => ({
    quartz: Number(c.prepare("SELECT COUNT(*) AS n FROM library_index_fts WHERE library_index_fts MATCH 'quartz'").get().n),
    quartzDoc: c.prepare("SELECT doc_id FROM library_index_fts WHERE library_index_fts MATCH 'quartz'").all().map((r) => Number(r.doc_id)),
    copper: Number(c.prepare("SELECT COUNT(*) AS n FROM library_index_fts WHERE library_index_fts MATCH 'copper'").get().n),
    docs: c.prepare('SELECT uri, title FROM library_docs ORDER BY id').all(),
    fk: c.prepare('PRAGMA foreign_key_check').all(),
    integrity: c.prepare('PRAGMA integrity_check').get(),
  }));
  ok('还原后全文索引首次命中备份术语 quartz，备份后才加的 copper 无命中', ftsAfter.quartz === 1 && ftsAfter.quartzDoc.includes(ids.qid) && ftsAfter.copper === 0 && ftsAfter.docs.length === 1 && ftsAfter.docs[0].uri === 'test://quartz', JSON.stringify({ quartz: ftsAfter.quartz, quartzDoc: ftsAfter.quartzDoc, copper: ftsAfter.copper, docs: ftsAfter.docs }));
  ok('还原后 foreign_key_check 无行、integrity_check ok', ftsAfter.fk.length === 0 && String(ftsAfter.integrity?.integrity_check || '').toLowerCase() === 'ok', JSON.stringify(ftsAfter.fk.slice(0, 2)));
  const badRef = await api(base, 'PUT', `/api/chapters/${c1}`, { volume_id: 999999 });
  ok('还原后非法引用仍被拒绝（400）', badRef.status === 400, `status=${badRef.status}`);
  ok('原备份文件未被改动（sha256 一致）', sha256File(backupPath) === backupSha);

  // ── 破坏性备份必须被拒绝，当前库/缓存保持原样 ──
  const marker = (await api(base, 'POST', '/api/works', { title: '标记书' })).json.id;
  const markDesc = await api(base, 'PUT', `/api/works/${w1}`, { description: '当前标记简介' });
  const preRejectCtx = await api(base, 'GET', ctxUrl);
  ok('失败对照前：当前库与缓存均为“当前标记简介”', marker > 0 && markDesc.status === 200 && String(preRejectCtx.json?.assembled || '').includes('当前标记简介'), `status=${preRejectCtx.status}`);

  const orphanPath = copyFileTo(root, backupPath, 'broken-orphan.db');
  { const c = new DatabaseSync(orphanPath); c.exec('PRAGMA foreign_keys = OFF;'); c.prepare('DELETE FROM volumes WHERE id = ?').run(v1); c.close(); }
  const crossPath = copyFileTo(root, backupPath, 'broken-cross.db');
  { const c = new DatabaseSync(crossPath); c.prepare('UPDATE chapters SET volume_id = ? WHERE id = ?').run(vOther, c1); c.close(); }
  const missColPath = copyFileTo(root, backupPath, 'broken-missing-col.db');
  { const c = new DatabaseSync(missColPath); c.exec('ALTER TABLE works DROP COLUMN description'); c.close(); }
  const unkPath = copyFileTo(root, backupPath, 'broken-unknown-version.db');
  { const c = new DatabaseSync(unkPath); c.prepare("INSERT INTO schema_migrations (id, sql) VALUES ('m999', 'future migration')").run(); c.close(); }
  const gapPath = copyFileTo(root, backupPath, 'broken-gap-ledger.db');
  { const c = new DatabaseSync(gapPath); c.prepare("DELETE FROM schema_migrations WHERE id = 'm010'").run(); c.close(); }
  const noLedgerPath = copyFileTo(root, backupPath, 'broken-no-ledger.db');
  { const c = new DatabaseSync(noLedgerPath); c.exec('DROP TABLE schema_migrations'); c.close(); }
  // 不是模块补列的缺列（ocb_runs.status）不得被 ensureAutopilotSchema 的补丁“修好”而误放行
  const missOcbColPath = copyFileTo(root, backupPath, 'broken-missing-ocb-col.db');
  { const c = new DatabaseSync(missOcbColPath); c.exec('ALTER TABLE ocb_runs DROP COLUMN status'); c.close(); }
  const garbagePath = path.join(root, 'broken-garbage.txt');
  fs.writeFileSync(garbagePath, 'this is not a sqlite database '.repeat(20));

  const cases = [
    ['孤儿备份（删除被引用卷）', orphanPath, /外键/],
    ['跨作品边备份（子章挂到另一书的卷）', crossPath, /跨作品|归属/],
    ['缺列损坏副本（works.description 缺失）', missColPath, /缺少列/],
    ['缺列损坏副本（ocb_runs.status 缺失，非模块补列）', missOcbColPath, /缺少列/],
    ['未知版本（账本含 m999）', unkPath, /不受支持|版本/],
    ['迁移账本不连续（缺 m010）', gapPath, /不连续|版本/],
    ['缺少迁移账本', noLedgerPath, /迁移账本|版本/],
    ['非 SQLite 垃圾文件', garbagePath, /SQLite|备份/],
  ];
  let stateIntact = true;
  for (const [label, file, expectRe] of cases) {
    const r = await api(base, 'POST', '/api/backup/restore', { path: file });
    const w = await api(base, 'GET', `/api/works/${w1}`);
    const mk = await api(base, 'GET', `/api/works/${marker}`);
    const good = r.status === 400 && expectRe.test(String(r.json?.error || '')) && w.status === 200 && w.json.description === '当前标记简介' && mk.status === 200;
    if (!good) stateIntact = false;
    ok(`拒绝${label}（400，当前数据不变）`, good, `status=${r.status} err=${String(r.json?.error || '').slice(0, 110)} desc=${w.json?.description}`);
  }
  const afterRejectCtx = await api(base, 'GET', ctxUrl);
  ok('全部失败还原后：当前数据与上下文缓存仍一致（无脏缓存）', stateIntact && String(afterRejectCtx.json?.assembled || '').includes('当前标记简介'), `ctx=${String(afterRejectCtx.json?.assembled || '').includes('当前标记简介')}`);
  ok('合法备份文件在多次失败还原后仍未被改动', sha256File(backupPath) === backupSha);

  // ── NS-039：v1.3.2 旧备份兼容还原（复用正式迁移）──
  const v132Path = path.join(root, 'v132-good.db');
  let v132;
  try {
    v132 = buildV132Backup(path.join(root, 'v132-build'), v132Path);
  } catch (e) {
    ok('生成 v1.3.2 合成备份', false, e.message);
    await srv.stop();
    return;
  }
  ok('已用 v1.3.2 的 db.js 现场生成旧版合成备份', fs.existsSync(v132Path) && v132.wid > 0 && v132.cChild > 0);
  const v132Sha = sha256File(v132Path);
  const r132 = await api(base, 'POST', '/api/backup/restore', { path: v132Path });
  ok('v1.3.2 旧备份还原 200 且报告迁移条数', r132.status === 200 && r132.json?.ok === true && r132.json?.migrations_applied >= 8, `status=${r132.status} applied=${r132.json?.migrations_applied} ${r132.text.slice(0, 160)}`);
  const list132 = await api(base, 'GET', '/api/works');
  const w132 = await api(base, 'GET', `/api/works/${v132.wid}`);
  const ch132 = await api(base, 'GET', `/api/chapters?work_id=${v132.wid}`);
  const hist132 = await api(base, 'GET', `/api/chapter_versions?chapter_id=${v132.cParent}`);
  const chParent = await api(base, 'GET', `/api/chapters/${v132.cParent}`);
  const chChild = await api(base, 'GET', `/api/chapters/${v132.cChild}`);
  ok('v1.3.2 备份的作品/简介读回', list132.status === 200 && list132.json.length === 1 && list132.json[0].id === v132.wid && list132.json[0].title === '旧版书' && w132.status === 200 && w132.json.description === '旧版简介', `works=${(list132.json || []).length} desc=${w132.json?.description}`);
  ok('v1.3.2 备份的卷/父章/子章与正文读回', ch132.status === 200 && ch132.json.length === 2 && chParent.json?.content === v132.content && chParent.json?.volume_id === v132.vid && chChild.json?.parent_id === v132.cParent && chChild.json?.content === '<p>旧版场景正文</p>', `n=${(ch132.json || []).length}`);
  ok('v1.3.2 备份的章节历史读回', Array.isArray(hist132.json) && hist132.json.some((v) => v.id === v132.histId && v.content === '<p>旧版历史稿</p>'), `n=${(hist132.json || []).length}`);
  const postMig = withTempDb(dataDir, (c) => ({
    genre: c.prepare('PRAGMA table_info(works)').all().map((x) => x.name).includes('genre'),
    redSrc: c.prepare('PRAGMA table_info(writing_redlines)').all().map((x) => x.name).includes('source'),
    archived: c.prepare('PRAGMA table_info(characters)').all().map((x) => x.name).includes('archived'),
    tables: c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('setting_change_sets','setting_change_items','setting_feedback','ocb_fact_ledger') ORDER BY name").all().map((x) => x.name),
    ledger: Number(c.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n),
    ocbRunCols: c.prepare('PRAGMA table_info(ocb_runs)').all().map((x) => x.name),
    ocbUsageCols: c.prepare('PRAGMA table_info(ocb_usage)').all().map((x) => x.name),
    fk: c.prepare('PRAGMA foreign_key_check').all(),
    integrity: c.prepare('PRAGMA integrity_check').get(),
  }));
  ok('v1.3.2 还原后结构已迁移到当前版本（新列/新表/账本）', postMig.genre && postMig.redSrc && postMig.archived && postMig.tables.length === 4 && postMig.ledger >= 52, JSON.stringify({ genre: postMig.genre, redSrc: postMig.redSrc, archived: postMig.archived, tables: postMig.tables, ledger: postMig.ledger }));
  const ocbRunNeeded = ['idempotency_fingerprint'];
  const ocbUsageNeeded = ['state', 'reserved_cost_micros', 'request_hash', 'settled_at', 'price_period', 'cost_raw_units'];
  ok('v1.3.2 还原后 ocb 模块补列已由 ensureAutopilotSchema 动态补齐',
    ocbRunNeeded.every((x) => postMig.ocbRunCols.includes(x)) && ocbUsageNeeded.every((x) => postMig.ocbUsageCols.includes(x)),
    JSON.stringify({ run: postMig.ocbRunCols, usage: postMig.ocbUsageCols }).slice(0, 260));
  // 还原后 ocb store 使用新列可正常写入/读回
  const ocbWrite = withTempDb(dataDir, (c) => {
    const iso = new Date().toISOString();
    c.prepare("INSERT INTO ocb_runs (run_id, work_id, idempotency_key, idempotency_fingerprint, updated_at, created_at) VALUES ('r-restore-test', ?, 'k-restore-test', 'fp-restore-test', ?, ?)").run(v132.wid, iso, iso);
    c.prepare("INSERT INTO ocb_usage (call_id, run_id, started_at, finished_at, state, reserved_cost_micros, request_hash, price_period, cost_raw_units) VALUES ('c-restore-test', 'r-restore-test', ?, ?, 'RESERVED', 12345, 'reqhash', 'p1', 'raw')").run(iso, iso);
    return {
      run: c.prepare("SELECT idempotency_fingerprint FROM ocb_runs WHERE run_id = 'r-restore-test'").get(),
      usage: c.prepare("SELECT state, reserved_cost_micros, request_hash, price_period, cost_raw_units FROM ocb_usage WHERE call_id = 'c-restore-test'").get(),
    };
  });
  ok('还原后 ocb 新列可正常写入/读回（store 可用）',
    ocbWrite.run?.idempotency_fingerprint === 'fp-restore-test' && ocbWrite.usage?.state === 'RESERVED' && ocbWrite.usage?.reserved_cost_micros === 12345 && ocbWrite.usage?.request_hash === 'reqhash' && ocbWrite.usage?.price_period === 'p1' && ocbWrite.usage?.cost_raw_units === 'raw',
    JSON.stringify(ocbWrite));
  ok('v1.3.2 还原后外键与完整性正常', postMig.fk.length === 0 && String(postMig.integrity?.integrity_check || '').toLowerCase() === 'ok', JSON.stringify(postMig.fk.slice(0, 2)));
  ok('v1.3.2 原备份文件未被改动', sha256File(v132Path) === v132Sha);

  // 受控迁移失败对照：v1.3.2 副本缺 writing_redlines → 待执行迁移失败 → 拒绝且当前库不变
  const marker2 = (await api(base, 'POST', '/api/works', { title: '标记书二' })).json.id;
  const migFailPath = copyFileTo(root, v132Path, 'v132-migration-fail.db');
  { const c = new DatabaseSync(migFailPath); c.exec('DROP TABLE writing_redlines'); c.close(); }
  const migFailSha = sha256File(migFailPath);
  const rMigFail = await api(base, 'POST', '/api/backup/restore', { path: migFailPath });
  const m2 = await api(base, 'GET', `/api/works/${marker2}`);
  const wAfterMigFail = await api(base, 'GET', `/api/works/${v132.wid}`);
  ok('受控迁移失败：400 明确错误、当前库不变、原备份保留', rMigFail.status === 400 && /迁移失败/.test(String(rMigFail.json?.error || '')) && m2.status === 200 && wAfterMigFail.status === 200 && sha256File(migFailPath) === migFailSha, `status=${rMigFail.status} err=${String(rMigFail.json?.error || '').slice(0, 140)}`);

  await srv.stop();
}

async function main() {
  testTxDepth();
  await testCrudAndBatch();
  await testRestore();
  console.log('\n' + '─'.repeat(52));
  console.log(`core-data 离线回归：通过 ${pass} / 失败 ${fails.length}`);
  if (fails.length) {
    for (const f of fails) console.log(`  ✗ ${f.name}${f.detail ? '  — ' + f.detail : ''}`);
  }
}

try {
  await main();
} catch (e) {
  console.error('测试异常：', e && e.stack || e);
  fails.push({ name: '未捕获异常', detail: String(e && e.message || e) });
} finally {
  for (const s of servers) { try { await s.stop(); } catch { /* 已退出 */ } }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 清理失败不掩盖结果 */ }
}
process.exit(fails.length ? 1 : 0);
