#!/usr/bin/env node
/**
 * 离线回归：NS-020 / NS-021 / NS-022 / NS-028 / NS-024（导入导出格式与顺序）。
 *
 * 起一个隔离实例（os.tmpdir() 临时数据目录 + 空闲端口）走真实 HTTP；
 * 不触碰 data/ 真实作者库，不调用模型/外部网络。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildEpub } from '../ai/one-click-book/export/epub.mjs';
import { readZip } from '../zip-reader.mjs';
import { createZip } from '../ai/one-click-book/export/zip.mjs';
import { listWorkChapters } from '../ai/one-click-book/autopilot/chapter-order.mjs';
import { htmlToPlain } from '../text-utils.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log(`  FAIL ${name}: ${(e && e.message) || e}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-review-format-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: REPO,
  env: {
    ...process.env,
    PORT: String(port),
    NOVELSTUDIO_DATA_DIR: dataDir,
    NOVELSTUDIO_OV_DISABLED: '1',
    NOVELSTUDIO_OPENVIKING_PEER_ID: 'review-format-test',
    NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

async function waitReady(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`服务提前退出（${child.exitCode}）：${serverLog.slice(-1500)}`);
    try {
      const r = await fetch(`${base}/api/readiness`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待服务就绪超时：${serverLog.slice(-1500)}`);
}

async function jfetch(p, { method = 'GET', body } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, text, json, headers: r.headers };
}

const dbPath = path.join(dataDir, 'novel.db');
let db = null;
const worksCount = () => Number(db.prepare('SELECT COUNT(*) AS c FROM works').get().c);
const chaptersCountAll = () => Number(db.prepare('SELECT COUNT(*) AS c FROM chapters').get().c);
async function getChapters(workId) {
  const r = await jfetch(`/api/chapters?work_id=${workId}`);
  assert.equal(r.status, 200, `GET chapters 失败：${r.status}`);
  const list = Array.isArray(r.json) ? r.json : (r.json?.chapters || r.json?.data || []);
  // 统一按 position,id 排序读取（导入作品 position 顺序即章序）
  return list.slice().sort((a, b) => Number(a.position) - Number(b.position) || Number(a.id) - Number(b.id));
}
const plainOf = (ch) => htmlToPlain(ch.content || '');

const createdWorkIds = [];
try {
  await waitReady();
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');

  console.log('\n== NS-020 整书导出统一阅读顺序 ==');
  await check('NS-020 TXT/MD 跨卷导出为甲一甲二乙一乙二，每卷一个卷头，正文各一次', async () => {
    const now = new Date().toISOString();
    const wid = Number(db.prepare('INSERT INTO works (title, description, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('跨卷测试书', '测试简介', now, now).lastInsertRowid);
    const volA = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(wid, '甲卷', 0, now, now).lastInsertRowid);
    const volB = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(wid, '乙卷', 1, now, now).lastInsertRowid);
    const ins = db.prepare('INSERT INTO chapters (work_id, volume_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    // 故意交错插入 id：全局按 position,id 排序会得到 甲一、乙一、甲二、乙二（旧缺陷）
    const ids = {
      a1: Number(ins.run(wid, volA, '甲一', '<p>甲一正文。</p>', 0, now, now).lastInsertRowid),
      b1: Number(ins.run(wid, volB, '乙一', '<p>乙一正文。</p>', 0, now, now).lastInsertRowid),
      a2: Number(ins.run(wid, volA, '甲二', '<p>甲二正文。</p>', 1, now, now).lastInsertRowid),
      b2: Number(ins.run(wid, volB, '乙二', '<p>乙二正文。</p>', 1, now, now).lastInsertRowid),
    };
    const order = ['甲一', '甲二', '乙一', '乙二'];
    const bodies = { 甲一: '甲一正文。', 甲二: '甲二正文。', 乙一: '乙一正文。', 乙二: '乙二正文。' };

    const txt = await jfetch(`/api/export/txt?work_id=${wid}`);
    assert.equal(txt.status, 200);
    const txtHeads = [...txt.text.matchAll(/^【([^】]+)】$/gm)].map((m) => m[1]).filter((t) => t !== '卷');
    assert.deepEqual(txtHeads, order, `TXT 章序：${txtHeads.join('、')}`);
    assert.equal((txt.text.match(/^【卷】甲卷$/gm) || []).length, 1, '甲卷卷头只能出现一次');
    assert.equal((txt.text.match(/^【卷】乙卷$/gm) || []).length, 1, '乙卷卷头只能出现一次');
    assert.ok(txt.text.indexOf('【卷】甲卷') < txt.text.indexOf('【卷】乙卷'), '卷头顺序甲乙');
    for (const t of order) {
      assert.equal(txt.text.split(bodies[t]).length - 1, 1, `TXT 正文「${bodies[t]}」只能出现一次`);
    }
    const positions = order.map((t) => txt.text.indexOf(`【${t}】`));
    assert.deepEqual(positions.slice().sort((a, b) => a - b), positions, 'TXT 章头顺序递增');

    const md = await jfetch(`/api/export/md?work_id=${wid}`);
    assert.equal(md.status, 200);
    const mdHeads = [...md.text.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(mdHeads, order, `MD 章序：${mdHeads.join('、')}`);
    assert.equal((md.text.match(/^## 甲卷$/gm) || []).length, 1, 'MD 甲卷卷头只能出现一次');
    assert.equal((md.text.match(/^## 乙卷$/gm) || []).length, 1, 'MD 乙卷卷头只能出现一次');
    assert.ok(md.text.indexOf('## 甲卷') < md.text.indexOf('## 乙卷'));
    for (const t of order) assert.equal(md.text.split(bodies[t]).length - 1, 1, `MD 正文「${bodies[t]}」只能出现一次`);
    const mdPositions = order.map((t) => md.text.indexOf(`### ${t}`));
    assert.deepEqual(mdPositions.slice().sort((a, b) => a - b), mdPositions, 'MD 章头顺序递增');

    // 单章导出不变
    const single = await jfetch(`/api/export/txt?chapter_id=${ids.a1}`);
    assert.equal(single.status, 200);
    assert.equal(single.text, '跨卷测试书 · 甲一\n\n甲一正文。\n', '单章 TXT 导出格式不变');
    assert.ok(!single.text.includes('乙一') && !single.text.includes('甲二'), '单章导出不含其他章');
    assert.ok(!single.text.includes('【卷】'), '单章导出不含卷头');
  });

  await check('NS-020 同名不同卷按卷 ID 各输出一个卷头', async () => {
    const now = new Date().toISOString();
    const wid = Number(db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('同名卷书', now, now).lastInsertRowid);
    const v1 = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(wid, '同名卷', 0, now, now).lastInsertRowid);
    const v2 = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(wid, '同名卷', 1, now, now).lastInsertRowid);
    const ins = db.prepare('INSERT INTO chapters (work_id, volume_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(wid, v2, '丁一', '<p>丁一正文。</p>', 0, now, now);
    ins.run(wid, v1, '丙一', '<p>丙一正文。</p>', 0, now, now);
    const txt = await jfetch(`/api/export/txt?work_id=${wid}`);
    assert.equal(txt.status, 200);
    assert.equal((txt.text.match(/^【卷】同名卷$/gm) || []).length, 2, '两个同名卷 ID 各输出一次卷头');
    assert.ok(txt.text.indexOf('丙一正文') < txt.text.indexOf('丁一正文'), '先 v1(丙) 后 v2(丁)');
    const md = await jfetch(`/api/export/md?work_id=${wid}`);
    assert.equal((md.text.match(/^## 同名卷$/gm) || []).length, 2, 'MD 同名卷按 ID 各一次');
  });

  await check('NS-020 选章投影（向导/预览同源）与导出阅读顺序一致，场景跟随父章', async () => {
    const now = new Date().toISOString();
    const wid = Number(db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('场景顺序书', now, now).lastInsertRowid);
    const vA = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(wid, '甲卷', 0, now, now).lastInsertRowid);
    const vB = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(wid, '乙卷', 1, now, now).lastInsertRowid);
    const ins = db.prepare('INSERT INTO chapters (work_id, volume_id, parent_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const b1 = Number(ins.run(wid, vB, null, '乙一', '<p>乙一正文。</p>', 0, now, now).lastInsertRowid);
    const a1 = Number(ins.run(wid, vA, null, '甲一', '<p>甲一正文。</p>', 0, now, now).lastInsertRowid);
    ins.run(wid, null, a1, '甲一场景', '<p>场景正文。</p>', 0, now, now);
    ins.run(wid, vA, null, '甲二', '<p>甲二正文。</p>', 1, now, now);
    // 向导/选章预览共用的阅读顺序投影
    const projected = listWorkChapters(db, wid).map((c) => c.title);
    assert.deepEqual(projected, ['甲一', '甲一场景', '甲二', '乙一'], `选章投影顺序：${projected.join('、')}`);
    const txt = await jfetch(`/api/export/txt?work_id=${wid}`);
    const heads = [...txt.text.matchAll(/^【([^】]+)】$/gm)].map((m) => m[1]).filter((t) => t !== '卷');
    assert.deepEqual(heads, ['甲一', '甲一场景', '甲二', '乙一'], `导出章序应与选章投影一致：${heads.join('、')}`);
    assert.equal((txt.text.match(/^【卷】甲卷$/gm) || []).length, 1, '场景继承父章卷归属，不重复卷头');
    assert.equal((txt.text.match(/^【卷】乙卷$/gm) || []).length, 1, '乙卷卷头一次');
    assert.ok(txt.text.indexOf('【卷】甲卷') < txt.text.indexOf('【甲一场景】') && txt.text.indexOf('【甲一场景】') < txt.text.indexOf('【卷】乙卷'));
    assert.ok(b1 > 0);
  });

  console.log('\n== NS-021 自产 TXT/MD 回导与普通 Markdown ==');
  const threeTitles = ['第一章 归航', '第二章 灯塔', '第三章 消失'];
  const threeBodies = { '第一章 归航': '归航第一段。\n归航第二段。', '第二章 灯塔': '灯塔第一段。', '第三章 消失': '消失第一段。' };
  let threeWorkId = null;
  await check('NS-021 原始三章 TXT 导入恢复 3 章', async () => {
    const text = `第一章 归航\n\n归航第一段。\n归航第二段。\n\n第二章 灯塔\n\n灯塔第一段。\n\n第三章 消失\n\n消失第一段。`;
    const r = await jfetch('/api/import', { method: 'POST', body: { title: '归航之书', text } });
    assert.equal(r.status, 201, `导入失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.chapters, 3);
    threeWorkId = r.json.work_id;
    const chs = await getChapters(threeWorkId);
    assert.deepEqual(chs.map((c) => c.title), threeTitles);
    for (const c of chs) assert.equal(plainOf(c), threeBodies[c.title], `正文不符：${c.title}`);
    // 给前两章挂甲卷、第三章挂乙卷，用于验证卷头不混正文
    const now = new Date().toISOString();
    const v1 = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(threeWorkId, '甲卷', 0, now, now).lastInsertRowid);
    const v2 = Number(db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(threeWorkId, '乙卷', 1, now, now).lastInsertRowid);
    db.prepare('UPDATE chapters SET volume_id = ? WHERE id IN (?, ?)').run(v1, chs[0].id, chs[1].id);
    db.prepare('UPDATE chapters SET volume_id = ? WHERE id = ?').run(v2, chs[2].id);
  });

  await check('NS-021 自产整书 TXT 原样回导：3 章、顺序/正文还原、书名与卷头不混正文', async () => {
    assert.ok(threeWorkId, '前置：三章作品未创建');
    const exp = await jfetch(`/api/export/txt?work_id=${threeWorkId}`);
    assert.equal(exp.status, 200);
    assert.ok(exp.text.includes('【卷】甲卷') && exp.text.includes('【卷】乙卷'), '前置：导出含卷头');
    const r = await jfetch('/api/import', { method: 'POST', body: { text: exp.text } });
    assert.equal(r.status, 201, `TXT 回导失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.chapters, 3, `TXT 回导章数：${r.json.chapters}`);
    assert.equal(r.json.title, '归航之书', '书名从自产 TXT 还原');
    const chs = await getChapters(r.json.work_id);
    assert.deepEqual(chs.map((c) => c.title), threeTitles);
    for (const c of chs) {
      const p = plainOf(c);
      assert.equal(p, threeBodies[c.title], `TXT 回导正文不符：${c.title} → ${JSON.stringify(p)}`);
      assert.ok(!p.includes('归航之书'), '书名不得混入正文');
      assert.ok(!p.includes('【卷】') && !p.includes('甲卷') && !p.includes('乙卷'), '卷头不得混入正文');
    }
  });

  await check('NS-021 自产整书 Markdown 原样回导：3 章、顺序/正文还原、书名与卷头不混正文', async () => {
    assert.ok(threeWorkId, '前置：三章作品未创建');
    const exp = await jfetch(`/api/export/md?work_id=${threeWorkId}`);
    assert.equal(exp.status, 200);
    assert.ok(exp.text.includes('# 归航之书') && exp.text.includes('### 第一章 归航'), '前置：导出为自产 MD 结构');
    const r = await jfetch('/api/import', { method: 'POST', body: { text: exp.text } });
    assert.equal(r.status, 201, `MD 回导失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.chapters, 3, `MD 回导章数：${r.json.chapters}`);
    assert.equal(r.json.title, '归航之书', '书名从自产 MD 还原');
    const chs = await getChapters(r.json.work_id);
    assert.deepEqual(chs.map((c) => c.title), threeTitles);
    for (const c of chs) {
      const p = plainOf(c);
      assert.equal(p, threeBodies[c.title], `MD 回导正文不符：${c.title} → ${JSON.stringify(p)}`);
      assert.ok(!p.includes('归航之书'), '书名不得混入正文');
      assert.ok(!p.includes('甲卷') && !p.includes('乙卷') && !p.includes('## '), '卷头/markdown 标题不得混入正文');
    }
  });

  await check('NS-021 普通 Markdown #/## 两章与代码块内标记', async () => {
    const md1 = '# 第一章 归航\n\n正文甲。\n\n## 第二章 灯塔\n\n正文乙。';
    const r1 = await jfetch('/api/import', { method: 'POST', body: { text: md1 } });
    assert.equal(r1.status, 201);
    assert.equal(r1.json.chapters, 2, `# + ## 两章应得 2 章，实际 ${r1.json.chapters}`);
    const c1 = await getChapters(r1.json.work_id);
    assert.deepEqual(c1.map((c) => c.title), ['第一章 归航', '第二章 灯塔']);
    assert.equal(plainOf(c1[0]), '正文甲。');
    assert.equal(plainOf(c1[1]), '正文乙。');

    const md2 = '# 我的书\n\n## 第一章 起风\n\n正文一。\n\n## 第二章 落雨\n\n正文二。';
    const r2 = await jfetch('/api/import', { method: 'POST', body: { text: md2 } });
    assert.equal(r2.status, 201);
    assert.equal(r2.json.chapters, 2);
    assert.equal(r2.json.title, '我的书', '单个开头 # 识别为书名');
    const c2 = await getChapters(r2.json.work_id);
    assert.deepEqual(c2.map((c) => c.title), ['第一章 起风', '第二章 落雨']);
    assert.ok(!plainOf(c2[0]).includes('我的书'), '书名不得进入正文');

    const md3 = '# 第一章 归航\n\n正文前。\n\n```text\n# 不是标题\n## 也不是标题\n```\n\n正文后。\n\n## 第二章 灯塔\n\n正文乙。';
    const r3 = await jfetch('/api/import', { method: 'POST', body: { text: md3 } });
    assert.equal(r3.status, 201);
    assert.equal(r3.json.chapters, 2, '代码块内 #/## 不得拆章');
    const c3 = await getChapters(r3.json.work_id);
    assert.deepEqual(c3.map((c) => c.title), ['第一章 归航', '第二章 灯塔']);
    assert.ok(plainOf(c3[0]).includes('# 不是标题') && plainOf(c3[0]).includes('## 也不是标题'), '代码块内容应保留在正文');
    assert.ok(plainOf(c3[0]).includes('正文前') && plainOf(c3[0]).includes('正文后'));

    const md4 = '# 书名\n\n## 第一章 归航\n\n正文一。\n\n### 小节标题\n\n小节正文。\n\n## 第二章 灯塔\n\n正文二。';
    const r4 = await jfetch('/api/import', { method: 'POST', body: { text: md4 } });
    assert.equal(r4.status, 201);
    assert.equal(r4.json.chapters, 2, '### 是章内小节，不得当章题');
    const c4 = await getChapters(r4.json.work_id);
    assert.deepEqual(c4.map((c) => c.title), ['第一章 归航', '第二章 灯塔']);
    assert.ok(plainOf(c4[0]).includes('### 小节标题'), '### 小节标题保留在正文');
  });

  await check('NS-021 无标题纯文本仍可导入，旧式章头照常拆章', async () => {
    const r = await jfetch('/api/import', { method: 'POST', body: { title: '纯文本', text: '这是一段没有标题的纯文本。\n第二行也在同一章。' } });
    assert.equal(r.status, 201);
    assert.equal(r.json.chapters, 1);
    const chs = await getChapters(r.json.work_id);
    assert.equal(plainOf(chs[0]), '这是一段没有标题的纯文本。\n第二行也在同一章。');
    assert.ok([...plainOf(chs[0])].length > 0);
  });

  console.log('\n== NS-022 EPUB spine 完整校验与 NS-028 标题/实体/head ==');
  const epubChapters = [
    { title: '归航', text: '第一段归航。\n第二段归航。' },
    { title: '灯塔', text: '第一段灯塔。' },
    { title: '消失', text: '第一段消失。' },
  ];
  const goodEpub = buildEpub({ title: '观潮 & 灯塔', chapters: epubChapters });

  await check('NS-028 合法 EPUB 回导：书名解码一次、3 章、正文无重复章题且不含 head', async () => {
    const r = await jfetch('/api/import', { method: 'POST', body: { base64: goodEpub.toString('base64') } });
    assert.equal(r.status, 201, `合法 EPUB 导入失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.title, '观潮 & 灯塔', '书名 & 实体应解码为真实 &');
    assert.equal(r.json.chapters, 3);
    const chs = await getChapters(r.json.work_id);
    assert.deepEqual(chs.map((c) => c.title), ['第 1 章 归航', '第 2 章 灯塔', '第 3 章 消失']);
    for (let i = 0; i < chs.length; i += 1) {
      const p = plainOf(chs[i]);
      assert.equal(p, epubChapters[i].text, `EPUB 正文与输入段落对齐：${JSON.stringify(p)}`);
      assert.ok(!p.startsWith(chs[i].title), '章题不得重复写入正文');
      assert.ok(!p.includes('观潮 & 灯塔'), 'head/title 不得进入正文');
      assert.equal(p.split(chs[i].title).length - 1, 0, '正文不得包含章题');
    }
    // 再导出再导入：书名不增加转义层、正文不增加题名
    const exp2 = await jfetch(`/api/export/md?work_id=${r.json.work_id}`);
    assert.equal(exp2.status, 200);
    const r2 = await jfetch('/api/import', { method: 'POST', body: { text: exp2.text } });
    assert.equal(r2.status, 201);
    assert.equal(r2.json.title, '观潮 & 灯塔');
    const chs2 = await getChapters(r2.json.work_id);
    assert.deepEqual(chs2.map((c) => c.title), ['第 1 章 归航', '第 2 章 灯塔', '第 3 章 消失']);
    for (let i = 0; i < chs2.length; i += 1) assert.equal(plainOf(chs2[i]), epubChapters[i].text);
  });

  await check('NS-028 实体只解码一次：A &lt; B &amp; C 往返不增转义层', async () => {
    const title = 'A &lt; B &amp; C';
    const epub = buildEpub({ title, chapters: [{ title: '甲', text: '正文甲。' }] });
    const r = await jfetch('/api/import', { method: 'POST', body: { base64: epub.toString('base64') } });
    assert.equal(r.status, 201, `导入失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.title, title, '书名应单遍解码（&amp;lt; 不得二次解成 <）');
  });

  await check('NS-022 EPUB 缺中间正文 → 4xx 且不写库', async () => {
    const entries = readZip(goodEpub);
    const rebuilt = createZip([...entries.entries()]
      .filter(([name]) => name !== 'OEBPS/chapter-002.xhtml')
      .map(([name, data]) => ({ path: name, data, compress: name !== 'mimetype' })));
    const w0 = worksCount();
    const c0 = chaptersCountAll();
    const r = await jfetch('/api/import', { method: 'POST', body: { base64: rebuilt.toString('base64') } });
    assert.ok(r.status >= 400 && r.status < 500, `缺中章必须 4xx，实际 ${r.status} ${r.text.slice(0, 120)}`);
    assert.equal(worksCount(), w0, '失败导入不得新增作品');
    assert.equal(chaptersCountAll(), c0, '失败导入不得新增章节');
  });

  await check('NS-022 EPUB spine idref 不可解析 → 4xx 且不写库', async () => {
    const entries = readZip(goodEpub);
    const opfName = 'OEBPS/content.opf';
    const opf = entries.get(opfName).toString('utf8');
    assert.ok(opf.includes('</spine>'));
    const broken = opf.replace('</spine>', '<itemref idref="missing-idref"/></spine>');
    const rebuilt = createZip([...entries.entries()].map(([name, data]) => ({
      path: name,
      data: name === opfName ? Buffer.from(broken, 'utf8') : data,
      compress: name !== 'mimetype',
    })));
    const w0 = worksCount();
    const c0 = chaptersCountAll();
    const r = await jfetch('/api/import', { method: 'POST', body: { base64: rebuilt.toString('base64') } });
    assert.ok(r.status >= 400 && r.status < 500, `idref 不可解析必须 4xx，实际 ${r.status} ${r.text.slice(0, 120)}`);
    assert.equal(worksCount(), w0);
    assert.equal(chaptersCountAll(), c0);
  });

  await check('NS-022 合法包：非正文资源（NCX/nav/图片）不当作正文，线性正文顺序与首尾标记正确', async () => {
    const files = [
      { path: 'mimetype', data: 'application/epub+zip', compress: false },
      {
        path: 'META-INF/container.xml',
        data: '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      },
      {
        path: 'OEBPS/content.opf',
        data: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>合法包 &amp; 测试</dc:title></metadata><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="cover" href="cover.png" media-type="image/png"/>
          <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
          <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
          <item id="c3" href="c3.xhtml" media-type="application/xhtml+xml"/>
          <item id="note" href="note.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine toc="ncx"><itemref idref="nav"/><itemref idref="cover"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/><itemref idref="note" linear="no"/></spine></package>`,
      },
      { path: 'OEBPS/nav.xhtml', data: '<html><head><title>目录</title></head><body><nav>导航不是正文</nav></body></html>' },
      { path: 'OEBPS/toc.ncx', data: '<ncx><navMap/></ncx>' },
      { path: 'OEBPS/cover.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { path: 'OEBPS/c1.xhtml', data: '<html><head><title>不该出现</title></head><body><h1>第一章</h1><p>首章标记 ALPHA。</p></body></html>' },
      { path: 'OEBPS/c2.xhtml', data: '<html><head><title>也不该出现</title></head><body><p>中章标记 BETA。</p></body></html>' },
      { path: 'OEBPS/c3.xhtml', data: '<html><head><title>还不该出现</title></head><body><h2>第三章</h2><p>末章标记 GAMMA。</p></body></html>' },
      { path: 'OEBPS/note.xhtml', data: '<html><body><p>非线性的注释资源。</p></body></html>' },
    ];
    const epub = createZip(files);
    const r = await jfetch('/api/import', { method: 'POST', body: { base64: epub.toString('base64') } });
    assert.equal(r.status, 201, `合法包导入失败：${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.json.title, '合法包 & 测试');
    assert.equal(r.json.chapters, 3, `非正文/非线性资源不计入正文，实际 ${r.json.chapters} 章`);
    const chs = await getChapters(r.json.work_id);
    assert.deepEqual(chs.map((c) => c.title), ['第一章', '第 2 节', '第三章']);
    const all = chs.map(plainOf);
    assert.ok(all[0].includes('首章标记 ALPHA') && !all[0].includes('不该出现') && !all[0].includes('导航'));
    assert.ok(all[1].includes('中章标记 BETA') && !all[1].includes('也不该出现'));
    assert.ok(all[2].includes('末章标记 GAMMA') && !all[2].includes('还不该出现'));
    assert.ok(!all.join('\n').includes('非线性的注释资源'), 'linear=no 资源不进入线性章序');
    assert.ok(!all.join('\n').includes('导航不是正文'), 'nav 导航文档不进入正文');
  });

  console.log('\n== NS-024 导入字段类型校验 ==');
  await check('NS-024 text=null/对象/数字、base64 非字符串与空文本 → 400 且不写库', async () => {
    const w0 = worksCount();
    const c0 = chaptersCountAll();
    for (const body of [{ text: null }, { text: {} }, { text: 123 }, { text: ['a'] }]) {
      const r = await jfetch('/api/import', { method: 'POST', body });
      assert.equal(r.status, 400, `text=${JSON.stringify(body.text)} 应 400，实际 ${r.status}`);
    }
    for (const body of [{ base64: null }, { base64: {} }, { base64: 123 }, { base64: ['x'] }]) {
      const r = await jfetch('/api/import', { method: 'POST', body });
      assert.equal(r.status, 400, `base64=${JSON.stringify(body.base64)} 应 400，实际 ${r.status}`);
    }
    const empty = await jfetch('/api/import', { method: 'POST', body: { text: '   \n  ' } });
    assert.equal(empty.status, 400, '空白文本应 400');
    assert.equal(worksCount(), w0, '非法导入不得新增作品');
    assert.equal(chaptersCountAll(), c0, '非法导入不得新增章节');
  });
} catch (e) {
  results.push({ name: '测试运行器', ok: false, error: e });
  console.log(`  FAIL 测试运行器: ${(e && e.stack) || e}`);
} finally {
  try { db?.close(); } catch { /* 已关闭 */ }
  try { child.kill(); } catch { /* 已退出 */ }
  await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 上句柄延迟释放时留给系统临时目录 */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n[test-review-format-import-export] PASS ${results.length - failed.length} / FAIL ${failed.length} / TOTAL ${results.length}`);
for (const f of failed) console.log(`---- ${f.name}\n${(f.error && f.error.stack) || f.error}`);
process.exitCode = failed.length ? 1 : 0;
