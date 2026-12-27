#!/usr/bin/env node
/**
 * 独立 API/安全验收：复测报告 NS-013、NS-023、NS-024、NS-025、NS-041。
 * 全部使用 os.tmpdir() 临时库 + 本地回环假提供商；不触碰 data/，不访问外网。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-api-independent-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// 假提供商：按路径首段决定响应
const provider = http.createServer((req, res) => {
  const scenario = String(req.url || '').split('/').filter(Boolean)[0] || 'ok';
  const send = (status, contentType, text) => { res.writeHead(status, { 'Content-Type': contentType }); res.end(text); };
  if (scenario === 'html') return send(200, 'text/html; charset=utf-8', '<html><body>login page</body></html>');
  if (scenario === 'jsonerr') return send(200, 'application/json', JSON.stringify({ error: { message: 'invalid api key' } }));
  if (scenario === 'empty') return send(200, 'application/json', JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }] }));
  if (scenario === 'ok') return send(200, 'application/json', JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: '连接成功' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  return send(404, 'application/json', JSON.stringify({ error: { message: 'unknown scenario' } }));
});
const providerPort = await freePort();
await new Promise((resolve) => provider.listen(providerPort, '127.0.0.1', resolve));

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

try {
  await waitReady();

  // NS-041 Host 校验
  let r = await rawRequest(PORT, { method: 'GET', path: '/api/works', headers: { Host: 'evil.example' } });
  check('NS-041 非法 Host 的 API 读请求被拒', r.status === 400 || r.status === 403 || r.status === 421, `status=${r.status}`);
  r = await rawRequest(PORT, { method: 'GET', path: '/', headers: { Host: 'evil.example' } });
  check('NS-041 非法 Host 的静态资源请求被拒', r.status === 400 || r.status === 403 || r.status === 421, `status=${r.status}`);
  r = await rawRequest(PORT, { method: 'GET', path: '/api/works', headers: { Host: `127.0.0.1:${PORT}` } });
  check('NS-041 合法 Host 正常 200', r.status === 200, `status=${r.status}`);
  r = await api('POST', '/api/works', { title: '异端口 Origin 应拒绝' }, { Origin: `http://127.0.0.1:${providerPort}` });
  check('NS-032/041 异端口 Origin 写请求被拒', r.status === 403 || r.status === 400, `status=${r.status}`);

  // NS-013 日志脱敏
  const mMsg = 'MARK_MSG_9f3a2c'; const mStack = 'MARK_STACK_8b1d4e'; const mCtx = 'MARK_CTX_7c2e5f'; const mPad = 'MARK_PAD_6d3f0a';
  r = await api('POST', '/api/logs', {
    level: 'error', layer: 'frontend', kind: 'review_probe',
    message: `失败 ${mMsg} api_key=sk-${mMsg}`,
    stack: `Error: boom ${mStack} Authorization: Bearer sk-${mStack}\n at x`,
    context: { api_key: `sk-${mCtx}`, token: mCtx, nested: { password: mCtx }, pad: `${mPad}${'x'.repeat(8600)}` },
  });
  check('NS-013 合成日志写入 201', r.status === 201, `status=${r.status}`);
  const logs = await api('GET', '/api/logs?limit=200');
  const logText = logs.text;
  for (const m of [mMsg, mStack, mCtx, mPad]) {
    check(`NS-013 日志查询不含 ${m}`, !logText.includes(m));
  }
  const leaks = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(fp);
      else {
        try {
          const buf = fs.readFileSync(fp);
          for (const m of [mMsg, mStack, mCtx, mPad]) if (buf.includes(Buffer.from(m))) leaks.push(`${ent.name}:${m}`);
        } catch { /* ignore */ }
      }
    }
  };
  walk(DATA);
  check('NS-013 临时库/日志文件中不含合成敏感标记', leaks.length === 0, leaks.join(','));

  // NS-023 短 API 凭证掩码
  const alphabet = 'αβγδεζηθικλμνξοπρστυφχψω';
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 24]) {
    const key = alphabet.slice(0, n);
    const create = await api('POST', '/api/api_configs', { name: `mask-${n}`, base_url: 'http://127.0.0.1:9', api_key: key, model: 'deepseek-chat' });
    const shown = String(create.json?.api_key ?? '');
    const leaked = shown !== '' && (shown === key || (n >= 2 && shown.includes(key)));
    check(`NS-023 长度 ${n} 回显不完全暴露凭证`, create.status === 201 && !leaked && shown !== key, `status=${create.status} shownLen=${shown.length}`);
    if (create.json?.id) {
      const list = await api('GET', '/api/api_configs');
      const row = (Array.isArray(list.json) ? list.json : []).find((x) => x.id === create.json.id);
      const listShown = String(row?.api_key ?? '');
      check(`NS-023 长度 ${n} 列表同样不外泄`, !(listShown === key || (n >= 2 && listShown.includes(key))), `listLen=${listShown.length}`);
    }
  }
  const created = await api('POST', '/api/api_configs', { name: 'mask-edit', base_url: 'http://127.0.0.1:9', api_key: 'KEY_ALPHA_1234567890', model: 'deepseek-chat' });
  const cfgId = created.json?.id;
  const maskBefore = created.json?.api_key;
  const renamed = await api('PUT', `/api/api_configs/${cfgId}`, { name: 'mask-edit-renamed', api_key: null });
  check('NS-023 只改名称(api_key=null)不覆盖原凭证', renamed.status === 200 && renamed.json?.name === 'mask-edit-renamed' && renamed.json?.api_key === maskBefore, `status=${renamed.status}`);
  const replaced = await api('PUT', `/api/api_configs/${cfgId}`, { api_key: 'KEY_OMEGA_0987654321' });
  check('NS-023 明确替换凭证更新掩码', replaced.status === 200 && replaced.json?.api_key !== maskBefore, `status=${replaced.status}`);
  const cleared = await api('PUT', `/api/api_configs/${cfgId}`, { api_key: '' });
  check('NS-023 明确清空凭证', cleared.status === 200 && (cleared.json?.api_key === '' || cleared.json?.api_key == null), `status=${cleared.status} key=${JSON.stringify(cleared.json?.api_key)}`);

  // NS-024 输入类型/错误分类
  const beforeWorks = await api('GET', '/api/works');
  const worksCount = Array.isArray(beforeWorks.json) ? beforeWorks.json.length : 0;
  r = await api('POST', '/api/import', { text: null, title: 'bad-null' });
  check('NS-024 导入 text:null 返回 400', r.status === 400, `status=${r.status}`);
  r = await api('POST', '/api/import', { text: { a: 1 }, title: 'bad-object' });
  check('NS-024 导入 text:{} 返回 400', r.status === 400, `status=${r.status}`);
  r = await api('POST', '/api/import', { base64: { a: 1 }, title: 'bad-base64' });
  check('NS-024 导入 base64 非字符串返回 400', r.status === 400, `status=${r.status}`);
  const afterWorks = await api('GET', '/api/works');
  const worksCount2 = Array.isArray(afterWorks.json) ? afterWorks.json.length : 0;
  check('NS-024 无效导入未写库', worksCount2 === worksCount, `before=${worksCount} after=${worksCount2}`);

  // 空 PUT 章节 {}
  const w = await api('POST', '/api/works', { title: '空更新测试' });
  const ch = await api('POST', '/api/chapters', { work_id: w.json?.id, title: '第一章', content: '<p>这是一段足够长的正文内容用于空更新测试并确认正文不会被改动。</p>' });
  const cBefore = (await api('GET', `/api/chapters/${ch.json?.id}`)).json?.content;
  r = await api('PUT', `/api/chapters/${ch.json?.id}`, {});
  check('NS-024 空 PUT 明确 400 或兼容无操作 200（不是 404）', r.status === 400 || r.status === 200, `status=${r.status}`);
  const cAfter = (await api('GET', `/api/chapters/${ch.json?.id}`)).json?.content;
  check('NS-024 空 PUT 不改正文', cAfter === cBefore);

  // chat 顶层 null
  r = await rawRequest(PORT, { method: 'POST', path: '/api/ai/chat', headers: { 'Content-Type': 'application/json' }, body: 'null' });
  check('NS-024 chat 顶层 null 返回 400 而非 502', r.status === 400, `status=${r.status}`);

  // NS-025 连接测试/chat 不把 HTML、业务错误、空回答当成功
  const cfgFor = async (scenario) => {
    const c = await api('POST', '/api/api_configs', { name: `prov-${scenario}`, base_url: `http://127.0.0.1:${providerPort}/${scenario}`, api_key: 'sk-test-only', model: 'deepseek-chat' });
    return c.json?.id;
  };
  for (const scenario of ['html', 'jsonerr', 'empty']) {
    const id = await cfgFor(scenario);
    const t = await api('POST', '/api/ai/test', { config_id: id, action: 'test' });
    const falseSuccess = t.status === 200 && t.json?.ok === true && (!t.json?.reply || t.json?.reply === '连接成功');
    check(`NS-025 test(${scenario}) 不报成功文案`, t.status >= 400 || t.json?.ok === false || falseSuccess === false, `status=${t.status} reply=${JSON.stringify(t.json?.reply)}`);
    const c = await api('POST', '/api/ai/chat', { config_id: id, messages: [{ role: 'user', content: 'hi' }] });
    const emptySuccess = c.status === 200 && c.json?.ok === true && (c.json?.reply === '' || c.json?.reply == null);
    check(`NS-025 chat(${scenario}) 不把错误/空回答当可采纳正文`, c.status >= 400 || c.json?.ok === false, `status=${c.status} reply=${JSON.stringify(c.json?.reply)}`);
  }
  const okId = await cfgFor('ok');
  const okTest = await api('POST', '/api/ai/test', { config_id: okId, action: 'test' });
  check('NS-025 test(ok) 正常回复仍成功且保留原文', okTest.status === 200 && okTest.json?.ok === true && okTest.json?.reply === '连接成功', `status=${okTest.status} reply=${JSON.stringify(okTest.json?.reply)}`);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) { for (const f of failed) console.log(`  ✗ ${f.name} ${f.detail}`); process.exitCode = 1; }
} catch (e) {
  console.error('FATAL:', e?.stack || e);
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch { /* exited */ }
  try { provider.close(); } catch { /* closed */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
}
