#!/usr/bin/env node
/**
 * 独立 P0 验收：不依赖各成员自写断言，直接对隔离实例复测报告 NS-001/002/003/006。
 * 只用 os.tmpdir() 下的临时库与随机回环端口；不触碰 data/，不访问外网。
 */
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-p0-independent-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
  cwd: REPO,
  env: { ...process.env, PORT: String(PORT), NOVELSTUDIO_DATA_DIR: DATA, NOVELSTUDIO_OV_DISABLED: '1' },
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
      const r = await fetch(`${BASE}/api/works`, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务未就绪：${serverLog.slice(-1500)}`);
}

async function api(method, p, body, headers = {}) {
  const opts = { method, headers: { ...headers }, signal: AbortSignal.timeout(15000) };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(BASE + p, opts);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: r.status, json, text };
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function withCleanup(fn) {
  try { await waitReady(); await fn(); }
  catch (e) { console.error('FATAL:', e?.stack || e); check('P0 独立脚本完成', false, String(e?.message || e)); }
  finally {
    try { child.kill(); } catch { /* exited */ }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

const ninety = '甲'.repeat(90);
await withCleanup(async () => {
  // NS-001 空值/确认清空/历史快照/省略字段
  let r = await api('POST', '/api/works', { title: 'P0空值测试' });
  check('NS-001 建书 201', r.status === 201 && r.json?.id, `status=${r.status}`);
  const work1 = r.json?.id;
  r = await api('POST', '/api/chapters', { work_id: work1, title: '第一章', content: `<p>${ninety}</p>` });
  check('NS-001 建章 201', r.status === 201 && r.json?.id, `status=${r.status}`);
  const ch1 = r.json?.id;
  r = await api('PUT', `/api/chapters/${ch1}`, { content: '' });
  check('NS-001 未确认空串 409', r.status === 409 && (r.json?.code === 'EMPTY_OVERWRITE_BLOCKED' || /空/.test(r.json?.error || r.json?.message || '')), `status=${r.status} body=${r.text.slice(0, 120)}`);
  r = await api('PUT', `/api/chapters/${ch1}`, { content: '<p><br></p>' });
  check('NS-001 未确认空 HTML 409', r.status === 409, `status=${r.status}`);
  const contentBefore = (await api('GET', `/api/chapters/${ch1}`)).json?.content;
  const histBefore = (await api('GET', `/api/chapter_versions?chapter_id=${ch1}`)).json;
  const histCountBefore = Array.isArray(histBefore) ? histBefore.length : (histBefore?.versions?.length ?? -1);
  r = await api('PUT', `/api/chapters/${ch1}`, { content: null });
  check('NS-001 content:null 必须 4xx 且不改正文', r.status >= 400 && r.status < 500, `status=${r.status} body=${r.text.slice(0, 120)}`);
  const afterNull = await api('GET', `/api/chapters/${ch1}`);
  check('NS-001 null 后正文未变', afterNull.json?.content === contentBefore, `len=${String(afterNull.json?.content || '').length}`);
  const histAfterNull = await api('GET', `/api/chapter_versions?chapter_id=${ch1}`);
  const histCountAfterNull = Array.isArray(histAfterNull.json) ? histAfterNull.json.length : (histAfterNull.json?.versions?.length ?? -1);
  check('NS-001 null 拒绝后历史未增', histCountAfterNull === histCountBefore, `before=${histCountBefore} after=${histCountAfterNull}`);

  // 先保存一版触发 90 秒快照窗口，再立即确认清空：历史里必须有清空前的“最新一版”
  const v2 = `<p>${ninety}第二版新增十五字内容用于快照验证。</p>`;
  r = await api('PUT', `/api/chapters/${ch1}`, { content: v2 });
  check('NS-001 正常更新 200', r.status === 200, `status=${r.status}`);
  r = await api('PUT', `/api/chapters/${ch1}`, { content: '', confirm_empty: true });
  check('NS-001 确认清空 200', r.status === 200, `status=${r.status}`);
  const hist = await api('GET', `/api/chapter_versions?chapter_id=${ch1}`);
  const versions = Array.isArray(hist.json) ? hist.json : (hist.json?.versions || []);
  const savedLatest = versions.some((v) => String(v.content || '').includes('第二版新增十五字内容'));
  check('NS-001 节流窗口内清空仍保存最新旧稿', savedLatest, `versions=${versions.length}`);
  r = await api('PUT', `/api/chapters/${ch1}`, { title: '只改标题' });
  const afterTitle = await api('GET', `/api/chapters/${ch1}`);
  check('NS-001 省略正文改标题成功且正文保持', r.status === 200 && afterTitle.json?.title === '只改标题', `status=${r.status}`);

  // NS-002 跨书挂接
  let a = await api('POST', '/api/works', { title: 'P0甲书' });
  let b = await api('POST', '/api/works', { title: 'P0乙书' });
  const wa = a.json?.id; const wb = b.json?.id;
  const va = await api('POST', '/api/volumes', { work_id: wa, title: '甲卷', position: 1 });
  const volA = va.json?.id;
  const parent = await api('POST', '/api/chapters', { work_id: wa, title: '甲父章', content: '<p>父章内容足够长用于测试。</p>' });
  const childCh = await api('POST', '/api/chapters', { work_id: wa, title: '甲子章', parent_id: parent.json?.id, volume_id: volA, content: '<p>子章内容足够长用于测试。</p>' });
  const bCh = await api('POST', '/api/chapters', { work_id: wb, title: '乙章', content: '<p>乙书合法章节内容足够长。</p>' });
  check('NS-002 夹具建立', wa && wb && volA && parent.json?.id && childCh.json?.id && bCh.json?.id, `wa=${wa} wb=${wb} vol=${volA}`);
  r = await api('PUT', `/api/chapters/${childCh.json?.id}`, { work_id: wb });
  check('NS-002 子章只改归属跨书被拒', r.status >= 400 && r.status < 500, `status=${r.status}`);
  const childAfter = await api('GET', `/api/chapters/${childCh.json?.id}`);
  check('NS-002 子章旧归属完整', childAfter.json?.work_id === wa && childAfter.json?.parent_id === parent.json?.id && childAfter.json?.volume_id === volA, JSON.stringify({ w: childAfter.json?.work_id, p: childAfter.json?.parent_id, v: childAfter.json?.volume_id }));
  r = await api('PUT', `/api/chapters/${parent.json?.id}`, { work_id: wb });
  check('NS-002 父章只改归属跨书被拒', r.status >= 400 && r.status < 500, `status=${r.status}`);
  r = await api('PUT', `/api/volumes/${volA}`, { work_id: wb });
  check('NS-002 卷只改归属跨书被拒', r.status >= 400 && r.status < 500, `status=${r.status}`);
  const delA = await api('DELETE', `/api/works/${wa}`);
  const bAfter = await api('GET', `/api/chapters?work_id=${wb}`);
  const bList = Array.isArray(bAfter.json) ? bAfter.json : (bAfter.json?.data || bAfter.json?.chapters || []);
  check('NS-002 删甲后乙章节仍存在', delA.status === 200 && bList.some((x) => x.id === bCh.json?.id), `del=${delA.status} count=${bList.length}`);

  // NS-003 子路径/ID/过滤
  const c = await api('POST', '/api/works', { title: 'P0路由删除测试' });
  const wc = c.json?.id;
  r = await api('GET', `/api/works/${wc}/unrelated`);
  check('NS-003 多余尾段 GET 拒绝', r.status === 404 || r.status === 405 || r.status === 400, `status=${r.status}`);
  r = await api('DELETE', `/api/works/${wc}/unrelated`);
  const still = await api('GET', `/api/works/${wc}`);
  check('NS-003 多余尾段 DELETE 不产生副作用', (r.status === 404 || r.status === 405 || r.status === 400) && still.status === 200, `status=${r.status} get=${still.status}`);
  for (const bad of ['02', '2e0', '0x1']) {
    const q = await api('GET', `/api/works/${bad}`);
    check(`NS-003 非规范 ID ${bad} 不命中资源`, q.status === 404 || q.status === 400, `status=${q.status}`);
  }
  const filter = await api('GET', '/api/chapters?work_id=abc');
  check('NS-003 非法过滤参数 400', filter.status === 400, `status=${filter.status}`);

  // NS-006 外键断裂备份拒绝还原
  const fkWork = await api('POST', '/api/works', { title: 'P0备份外键测试' });
  const fkVol = await api('POST', '/api/volumes', { work_id: fkWork.json?.id, title: '待删卷', position: 1 });
  const fkCh = await api('POST', '/api/chapters', { work_id: fkWork.json?.id, volume_id: fkVol.json?.id, title: '卷内章', content: '<p>用于制造外键孤儿测试的章节正文。</p>' });
  check('NS-006 备份前夹具含卷与章', fkWork.json?.id && fkVol.json?.id && fkCh.json?.id, `work=${fkWork.json?.id} vol=${fkVol.json?.id}`);
  const bk = await api('POST', '/api/backup', { label: 'p0-fk' });
  check('NS-006 建备份 201', bk.status === 201 && bk.json?.backup?.path, `status=${bk.status}`);
  const backupPath = bk.json?.backup?.path;
  const corruptPath = path.join(TMP, 'corrupt-backup.db');
  fs.copyFileSync(backupPath, corruptPath);
  const raw = new DatabaseSync(corruptPath);
  raw.exec('PRAGMA foreign_keys = OFF;');
  const volRow = raw.prepare('SELECT id FROM volumes LIMIT 1').get();
  if (volRow) raw.prepare('DELETE FROM volumes WHERE id = ?').run(volRow.id);
  raw.close();
  const probe = new DatabaseSync(corruptPath, { readOnly: true });
  const fkRows = probe.prepare('PRAGMA foreign_key_check').all();
  const qc = probe.prepare('PRAGMA quick_check').get();
  probe.close();
  check('NS-006 损坏夹具 quick_check=ok 且有外键孤儿', String(qc?.quick_check).toLowerCase() === 'ok' && fkRows.length > 0, `fk=${fkRows.length}`);
  r = await api('POST', '/api/backup/restore', { path: corruptPath });
  check('NS-006 外键断裂备份还原被拒 400', r.status === 400, `status=${r.status} body=${r.text.slice(0, 160)}`);
  const afterRestore = await api('GET', `/api/works/${wc}`);
  check('NS-006 拒绝后当前数据完整', afterRestore.status === 200, `get=${afterRestore.status}`);
  const cur = new DatabaseSync(path.join(DATA, 'novel.db'), { readOnly: true });
  const curFk = cur.prepare('PRAGMA foreign_key_check').all();
  const curFkOn = cur.prepare('PRAGMA foreign_keys').get();
  cur.close();
  check('NS-006 拒绝后当前库外键无异常且开关不变', curFk.length === 0 && Number(curFkOn?.foreign_keys) === 1, `fk=${curFk.length} switch=${curFkOn?.foreign_keys}`);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) { for (const f of failed) console.log(`  ✗ ${f.name} ${f.detail}`); process.exitCode = 1; }
});
