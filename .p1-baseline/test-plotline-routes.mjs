#!/usr/bin/env node
/**
 * test-plotline-routes.mjs —— 剧情线 / 人物弧路由的**离线行为断言**（审查 P2-11）。
 *
 * 为什么需要：`server/routes/plotline-routes.mjs` 是从 server.js 抽出来的 451 行新分层，
 * 此前全仓只有「表存在性」被覆盖，6 个端点的行为**零断言**——"与原内联实现等价"只能口头承诺。
 *
 * 纪律（与本目录其它套件一致）：
 *   · 真实 HTTP + 真实 SQLite（隔离实例、临时数据目录），不接受"读源码判断行为"；
 *   · 零计费：不触碰任何 LLM / `/api/ai/*`；
 *   · `NOVELSTUDIO_OV_DISABLED=1`：绝不写作者真实 OpenViking 记忆库；
 *   · 通过 / 失败 / 跳过 三分开，跳过不算通过；退出码是唯一判据。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-plotline-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const fails = [];
const skips = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? `  — ${detail}` : ''}`); }
};
const skip = (name, why) => { skips.push({ name, why }); console.log(`  ⊘ SKIP ${name} — ${why}`); };

const freePort = () => new Promise((res) => {
  const probe = net.createServer();
  probe.once('error', () => res(5700 + (process.pid % 300)));
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => res(p)); });
});

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let childLog = '';
const child = spawn(process.execPath, ['server.js'], {
  cwd: REPO,
  env: {
    ...process.env,
    PORT: String(PORT),
    NOVELSTUDIO_DATA_DIR: DATA_DIR,
    // 零计费 + 零污染：不调模型、不写真实记忆库
    NOVELSTUDIO_OV_DISABLED: '1',
    NOVELSTUDIO_OV_AUTOINDEX: '0',
    NOVELSTUDIO_DISABLE_PDF: '1',
    // 模型通道身份：正式路径是随机 capability token（每进程生成、测试拿不到），
    // 固定 `X-Novel-Agent: 1` 默认**不再**构成模型身份（见 server.js 的 isAgentRequest）。
    // 这里显式打开旧头兼容开关，才能离线断言"模型通道 → 403"这条判据。
    NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
    TEMP: DATA_DIR,
    TMP: DATA_DIR,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (c) => { childLog = (childLog + String(c)).slice(-20000); });
child.stderr.on('data', (c) => { childLog = (childLog + String(c)).slice(-20000); });

const api = async (method, p, body, headers = {}) => {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: r.status, data };
};
const AGENT = { 'X-Novel-Agent': '1' };

let db = null;
const dbAll = (sql, ...args) => {
  if (!db) db = new DatabaseSync(path.join(DATA_DIR, 'novel.db'), { readOnly: true });
  return db.prepare(sql).all(...args);
};
const countOf = (sql, ...args) => Number((dbAll(sql, ...args)[0] || { n: 0 }).n || 0);

try {
  console.log('【0. 隔离实例】');
  let ready = false;
  for (let i = 0; i < 200 && !ready; i += 1) {
    try { if ((await api('GET', '/api/novel/ping')).status === 200) ready = true; } catch { /* 未就绪 */ }
    if (!ready) await sleep(150);
  }
  ok('隔离实例就绪（临时数据目录 + OV 关闭）', ready, childLog.slice(-300));

  console.log('\n【1. 前置夹具】');
  const w1 = await api('POST', '/api/works', { title: '剧情线断言·甲', description: 'P2-11', default_chapter_words: 600 });
  const work1 = Number(w1.data.id);
  ok('建作品甲 201', w1.status === 201 && work1 > 0, `${w1.status} ${JSON.stringify(w1.data).slice(0, 120)}`);
  const w2 = await api('POST', '/api/works', { title: '剧情线断言·乙', description: 'P2-11 另一本', default_chapter_words: 600 });
  const work2 = Number(w2.data.id);
  ok('建作品乙 201', w2.status === 201 && work2 > 0);

  const ch1 = await api('POST', '/api/chapters', { work_id: work1, title: '第1章', content: '<p>甲的第一章正文，用于已达成判定。</p>', position: 0 });
  const chapter1 = Number(ch1.data.id);
  ok('建章甲1 201', ch1.status === 201 && chapter1 > 0, JSON.stringify(ch1.data).slice(0, 100));
  const ch2 = await api('POST', '/api/chapters', { work_id: work2, title: '乙1章', content: '<p>乙的正文。</p>', position: 0 });
  const chapter2 = Number(ch2.data.id);

  const pl = await api('POST', '/api/plotlines', { work_id: work1, title: '主线·甲', kind: 'main' });
  const plotline1 = Number(pl.data.id);
  ok('建剧情线 201（generic CRUD）', pl.status === 201 && plotline1 > 0, `${pl.status} ${JSON.stringify(pl.data).slice(0, 120)}`);

  const ev1 = await api('POST', '/api/novel/events', { work_id: work1, chapter_id: chapter1, summary: '甲的事件：拿到钥匙' });
  const event1 = Number(ev1.data.id || (ev1.data.event && ev1.data.event.id));
  ok('建事件甲 201', ev1.status === 201 && event1 > 0, `${ev1.status} ${JSON.stringify(ev1.data).slice(0, 120)}`);
  const ev2 = await api('POST', '/api/novel/events', { work_id: work2, chapter_id: chapter2, summary: '乙的事件：不属于甲' });
  const event2 = Number(ev2.data.id || (ev2.data.event && ev2.data.event.id));
  ok('建事件乙 201', ev2.status === 201 && event2 > 0);

  const char1 = await api('POST', '/api/characters', { work_id: work1, name: '林晚', role: '主角' });
  const character1 = Number(char1.data.id);
  ok('建角色甲 201', char1.status === 201 && character1 > 0, JSON.stringify(char1.data).slice(0, 120));

  console.log('\n【2. 模型通道一律 403（且不落库）】');
  const beforeAgent = countOf('SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ?', work1);
  const agentPost = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1, role: 'beat' }, AGENT);
  ok('PL-01 模型通道 POST plotline_event → 403', agentPost.status === 403, `${agentPost.status} ${JSON.stringify(agentPost.data).slice(0, 120)}`);
  const agentGet = await api('GET', `/api/novel/plotline_events?work_id=${work1}`, undefined, AGENT);
  ok('PL-02 模型通道 GET plotline_events → 403（读也不放开）', agentGet.status === 403, String(agentGet.status));
  const agentArc = await api('POST', '/api/novel/character_arc', { work_id: work1, character_id: character1, milestone: '模型不该写' }, AGENT);
  ok('PL-03 模型通道 POST character_arc → 403', agentArc.status === 403, String(agentArc.status));
  const agentBackfill = await api('POST', '/api/novel/plotline_events/backfill', { work_id: work1 }, AGENT);
  ok('PL-04 模型通道 backfill → 403', agentBackfill.status === 403, String(agentBackfill.status));
  ok('PL-05 403 之后一行都没写', countOf('SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ?', work1) === beforeAgent);

  console.log('\n【3. 入参与归属】');
  const noWork = await api('POST', '/api/novel/plotline_event', { plotline_id: plotline1, event_id: event1, role: 'beat' });
  ok('PL-06 缺 work_id → 400', noWork.status === 400, `${noWork.status} ${JSON.stringify(noWork.data).slice(0, 100)}`);
  const badWork = await api('POST', '/api/novel/plotline_event', { work_id: 999999, plotline_id: plotline1, event_id: event1, role: 'beat' });
  ok('PL-07 作品不存在 → 404', badWork.status === 404, String(badWork.status));
  const crossWork = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event2, role: 'beat' });
  ok('PL-08 事件属于别的作品 → 400（不当成 404，也不写）', crossWork.status === 400, `${crossWork.status} ${JSON.stringify(crossWork.data).slice(0, 120)}`);
  const badRole = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1, role: 'nope' });
  ok('PL-09 非法 role → 400', badRole.status === 400, String(badRole.status));
  const badPos = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1, role: 'beat', position: -1 });
  ok('PL-10 负数 position → 400', badPos.status === 400, String(badPos.status));
  // P3-10 回归：JSON `null` 请求体必须 4xx，不能冒泡成 500
  const nullBody = await fetch(`${BASE}/api/novel/plotline_event`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null', signal: AbortSignal.timeout(10000),
  });
  ok('PL-11 JSON null 请求体 → 400（不是 500）', nullBody.status === 400, String(nullBody.status));

  console.log('\n【4. 正常路径与幂等】');
  const created = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1, role: 'beat', position: 3 });
  const rows1 = countOf('SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ?', work1, plotline1, event1);
  ok('PL-12 建关联 200 且落库 1 行', created.status === 200 && rows1 === 1, `${created.status} rows=${rows1}`);
  ok('PL-13 返回体带 association.event（可直接渲染，不需要前端再查）',
    !!(created.data.association && created.data.association.event && Number(created.data.association.event.id) === event1),
    JSON.stringify(created.data).slice(0, 160));
  const replay = await api('POST', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1, role: 'beat', position: 7 });
  const rows2 = countOf('SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ?', work1, plotline1, event1);
  const posRow = dbAll('SELECT position FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ? AND role = ?', work1, plotline1, event1, 'beat')[0] || {};
  ok('PL-14 同一 (线,事件,角色位) 重复提交是**幂等 upsert**：行数不变、位置被更新',
    replay.status === 200 && rows2 === 1 && Number(posRow.position) === 7, `rows=${rows2} pos=${posRow.position}`);
  const listed = await api('GET', `/api/novel/plotline_events?work_id=${work1}&plotline_id=${plotline1}`);
  const listedIds = JSON.stringify(listed.data);
  ok('PL-15 GET 读回该关联', listed.status === 200 && listedIds.includes(String(event1)), `${listed.status} ${listedIds.slice(0, 120)}`);
  const del = await api('DELETE', '/api/novel/plotline_event', { work_id: work1, plotline_id: plotline1, event_id: event1 });
  ok('PL-16 删关联 200 且 deleted=1、库里归零',
    del.status === 200 && Number(del.data.deleted) === 1
    && countOf('SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND event_id = ?', work1, event1) === 0,
    `${del.status} ${JSON.stringify(del.data).slice(0, 120)}`);

  console.log('\n【5. 回填（幂等 + dry-run）】');
  await api('PUT', `/api/chapters/${chapter1}`, { plotline_id: plotline1 });
  const chRow = dbAll('SELECT plotline_id FROM chapters WHERE id = ?', chapter1)[0] || {};
  ok('PL-17 前置：章节挂到剧情线上（回填候选判据）', Number(chRow.plotline_id) === plotline1, JSON.stringify(chRow));
  const dry = await api('POST', '/api/novel/plotline_events/backfill', { work_id: work1, dry_run: true });
  const afterDry = countOf("SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND role = 'beat'", work1);
  ok('PL-18 dry_run 只报候选、不写库', dry.status === 200 && Number(dry.data.candidates) >= 1
    && Number(dry.data.inserted) === 0 && afterDry === 0, `${dry.status} ${JSON.stringify(dry.data).slice(0, 140)}`);
  const real = await api('POST', '/api/novel/plotline_events/backfill', { work_id: work1 });
  const afterReal = countOf("SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND role = 'beat'", work1);
  ok('PL-19 真跑：inserted 与实际落库行数一致', real.status === 200 && Number(real.data.inserted) === afterReal && afterReal >= 1,
    JSON.stringify({ inserted: real.data.inserted, afterReal }));
  const again = await api('POST', '/api/novel/plotline_events/backfill', { work_id: work1 });
  ok('PL-20 重复回填幂等：inserted=0 且行数不变',
    again.status === 200 && Number(again.data.inserted) === 0
    && countOf("SELECT COUNT(*) AS n FROM plotline_events WHERE work_id = ? AND role = 'beat'", work1) === afterReal,
    JSON.stringify(again.data).slice(0, 140));

  console.log('\n【6. 人物弧】');
  const arcMissing = await api('POST', '/api/novel/character_arc', { work_id: work1, character_id: character1 });
  ok('PL-21 缺 milestone → 400', arcMissing.status === 400, String(arcMissing.status));
  const arcBadPhase = await api('POST', '/api/novel/character_arc', { work_id: work1, character_id: character1, milestone: '学会说谎', phase: 'done' });
  ok('PL-22 非法 phase → 400（只接受 planned / achieved）', arcBadPhase.status === 400, String(arcBadPhase.status));
  const arcCrossChar = await api('POST', '/api/novel/character_arc', { work_id: work2, character_id: character1, milestone: '跨书角色' });
  ok('PL-23 角色不属于该作品 → 400', arcCrossChar.status === 400, String(arcCrossChar.status));
  const arcAchievedNoChapter = await api('POST', '/api/novel/character_arc', { work_id: work1, character_id: character1, milestone: '已达成但没章', phase: 'achieved' });
  ok('PL-24 achieved 不带 chapter_id → 400（已达成必须落在具体一章）', arcAchievedNoChapter.status === 400, String(arcAchievedNoChapter.status));
  const arcOk = await api('POST', '/api/novel/character_arc', { work_id: work1, character_id: character1, milestone: '第一次撒谎', phase: 'achieved', chapter_id: chapter1, evidence_event_id: event1 });
  const arcRow = dbAll("SELECT * FROM character_arcs WHERE work_id = ? AND character_id = ? AND milestone = '第一次撒谎'", work1, character1)[0] || {};
  ok('PL-25 正常建弧 201 且章号由服务端派生（chapter_index = 章节 position）',
    arcOk.status === 201 && Number(arcRow.chapter_index) === 0, `${arcOk.status} ${JSON.stringify(arcRow).slice(0, 140)}`);
  const arcs = await api('GET', `/api/novel/character_arcs?work_id=${work1}`);
  ok('PL-26 GET character_arcs 读回', arcs.status === 200 && JSON.stringify(arcs.data).includes('第一次撒谎'), String(arcs.status));
  const arcDel = await api('DELETE', '/api/novel/character_arc', { work_id: work1, id: Number(arcRow.id) });
  ok('PL-27 删弧 200 且库里归零',
    arcDel.status === 200 && countOf('SELECT COUNT(*) AS n FROM character_arcs WHERE work_id = ?', work1) === 0,
    `${arcDel.status} ${JSON.stringify(arcDel.data).slice(0, 120)}`);

  console.log('\n【7. 未覆盖项（如实登记）】');
  skip('plotline_health 的判据数值', '本模块只负责委派（computePlotlineHealth 由宿主注入）；数值口径属连续性预检的套件，不在本文件重复断言');
} catch (e) {
  fails.push({ name: '测试执行异常', detail: String((e && e.stack) || e) });
  console.log(`  ✗ 测试执行异常：${(e && e.stack) || e}`);
} finally {
  try { if (db) db.close(); } catch { /* 忽略 */ }
  try { child.kill(); } catch { /* 已退出 */ }
  await sleep(200);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

console.log('\n══════════════════════════════');
console.log(`剧情线/人物弧路由离线断言：通过 ${pass} / 失败 ${fails.length} / 跳过 ${skips.length}`);
for (const f of fails) console.log(`  · ${f.name}${f.detail ? `  — ${f.detail}` : ''}`);
for (const s of skips) console.log(`  ⊘ ${s.name} — ${s.why}`);
if (pass + fails.length < 18) {
  console.log(`✗ 断言数不足（${pass + fails.length} < 18）：本套件不接受"什么都没测"的绿灯`);
  process.exitCode = 1;
} else {
  process.exitCode = fails.length ? 1 : 0;
}
