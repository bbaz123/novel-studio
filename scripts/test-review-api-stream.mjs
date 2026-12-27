#!/usr/bin/env node
/**
 * 离线回归（NS-019 流式错误/损坏帧/异常 EOF，NS-026 流式响应上限，NS-027 流式共享错误分类）。
 * 临时库 + 本地回环假提供商；不触碰 data/，不访问外网。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-api-stream-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail ?? '') });
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function section(title) { console.log(`\n== ${title} ==`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const hits = new Map();
const bump = (scenario) => hits.set(scenario, (hits.get(scenario) || 0) + 1);
const sseFrame = (o) => `data: ${JSON.stringify(o)}\n\n`;
const sseOk = (res, text = '正常正文', usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write(sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '思考' }, finish_reason: null }] }));
  res.write(sseFrame({ choices: [{ index: 0, delta: { content: text.slice(0, Math.ceil(text.length / 2)) }, finish_reason: null }] }));
  res.write(sseFrame({ choices: [{ index: 0, delta: { content: text.slice(Math.ceil(text.length / 2)) }, finish_reason: null }] }));
  res.write(sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  res.write(sseFrame({ choices: [], usage }));
  res.write('data: [DONE]\n\n');
  res.end();
};

const provider = http.createServer(async (req, res) => {
  res.on('error', () => { /* 对端中止读取时忽略 EPIPE */ });
  let bodyText = '';
  req.setEncoding('utf8');
  req.on('data', (d) => { bodyText += d; });
  await new Promise((resolve) => req.on('end', resolve));
  let streamRequested = false;
  try { streamRequested = JSON.parse(bodyText || '{}').stream === true; } catch { /* ignore */ }
  const seg = String(req.url || '').split('/').filter(Boolean);
  const scenario = seg[0] || 's_ok';
  bump(scenario);
  const isAltPath = String(req.url || '').includes('/v1/chat/completions');
  const text = (status, textBody, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(textBody);
  };

  if (scenario === 's_ok') return sseOk(res, '你好世界');
  if (scenario === 's_error') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { content: '第一段' }, finish_reason: null }] }));
    res.write(sseFrame({ choices: [], usage: { prompt_tokens: 21, completion_tokens: 3, total_tokens: 24 } }));
    res.write(sseFrame({ error: { message: '上游生成失败' } }));
    // 后续 stop / [DONE] 不得洗白已发生的错误
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (scenario === 's_event_error') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { content: '片段' }, finish_reason: null }] }));
    res.write('event: error\n');
    res.write(sseFrame({ message: '自定义错误事件' }));
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (scenario === 's_smallok') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    for (let i = 0; i < 200; i++) {
      res.write(sseFrame({ choices: [{ delta: { content: 'c'.repeat(1000) }, finish_reason: null }] }));
    }
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write(sseFrame({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 200000, total_tokens: 200001 } }));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (scenario === 's_badjson') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { content: '前段' }, finish_reason: null }] }));
    res.write('data: {broken json!!\n\n');
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (scenario === 's_truncated') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { content: '残稿' }, finish_reason: null }] }));
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end(); // 没有 [DONE] → 异常 EOF
    return;
  }
  if (scenario === 's_abrupt') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { content: '半截' }, finish_reason: null }] }));
    setTimeout(() => { try { res.destroy(); } catch { /* ignore */ } }, 40);
    return;
  }
  if (scenario === 's_bigok') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const chunk = 'a'.repeat(1000);
    let closed = false;
    res.on('close', () => { closed = true; });
    for (let i = 0; i < 320; i++) {
      if (closed || res.destroyed) break;
      res.write(sseFrame({ choices: [{ delta: { content: chunk }, finish_reason: null }] }));
      if (i % 8 === 0) await sleep(1);
    }
    if (!closed && !res.destroyed) {
      res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
      res.write(sseFrame({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 320000, total_tokens: 320001 } }));
      res.write('data: [DONE]\n\n');
      res.end();
    }
    return;
  }
  if (scenario === 'bigjson') {
    return text(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'a'.repeat(320000) }, finish_reason: 'stop' }] }));
  }
  if (scenario === 'smalljson') {
    return text(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'b'.repeat(200000) }, finish_reason: 'stop' }] }));
  }
  if (scenario === 'bigerr') {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    const chunk = 'E'.repeat(4096);
    let closed = false;
    res.on('close', () => { closed = true; });
    for (let i = 0; i < 80; i++) {
      if (closed || res.destroyed) break;
      res.write(chunk);
      if (i % 8 === 0) await sleep(1);
    }
    if (!closed && !res.destroyed) res.end();
    return;
  }
  if (scenario === 'model404' || scenario === 'model400') {
    const status = scenario === 'model404' ? 404 : 400;
    return text(status, JSON.stringify({ error: { message: 'Model not found' } }));
  }
  if (scenario === 'autherr') return text(401, JSON.stringify({ error: { message: 'invalid api key' } }));
  if (scenario === 'rate') return text(429, JSON.stringify({ error: { message: 'rate limit exceeded' } }));
  if (scenario === 'path404' || scenario === 'path404sse') {
    if (!isAltPath) return text(404, JSON.stringify({ error: { message: 'Unknown endpoint: /chat/completions' } }));
    if (scenario === 'path404sse') return sseOk(res, '备用路径成功');
    return text(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: '备用路径成功' }, finish_reason: 'stop' }] }));
  }
  if (scenario === 'okjson') {
    return text(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: '正常回答' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
  }
  return text(404, JSON.stringify({ error: { message: `unknown scenario ${scenario}` } }));
});
const providerPort = await freePort();
await new Promise((resolve) => provider.listen(providerPort, '127.0.0.1', resolve));

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
  cwd: REPO,
  env: {
    ...process.env,
    PORT: String(PORT),
    NOVELSTUDIO_DATA_DIR: DATA,
    NOVELSTUDIO_OV_DISABLED: '1',
    NOVELSTUDIO_MAX_AI_RESPONSE_BYTES: '262144',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

async function waitReady() {
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    if (child.exitCode !== null) throw new Error(`服务提前退出：${serverLog.slice(-1500)}`);
    try {
      const r = await fetch(`${BASE}/api/works`, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) return;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error(`服务未就绪：${serverLog.slice(-1500)}`);
}
async function api(method, p, body, headers = {}) {
  const opts = { method, headers: { ...headers }, signal: AbortSignal.timeout(30000) };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(BASE + p, opts);
  const textBody = await r.text();
  let json = null;
  try { json = JSON.parse(textBody); } catch { /* non-json */ }
  return { status: r.status, json, text: textBody };
}
function parseFrames(textBody) {
  return String(textBody || '').split('\n').filter((l) => l.startsWith('data:'))
    .map((l) => { try { return JSON.parse(l.slice(5).trim()); } catch { return null; } })
    .filter(Boolean);
}
async function writeStream(configId, extra = {}) {
  const r = await api('POST', '/api/ai/write_stream', { config_id: configId, messages: [{ role: 'user', content: '写一句' }], max_tokens: 256, ...extra });
  const frames = parseFrames(r.text);
  return {
    status: r.status,
    frames,
    deltas: frames.filter((f) => typeof f.delta === 'string').map((f) => f.delta).join(''),
    done: frames.find((f) => f.done === true) || null,
    error: frames.find((f) => typeof f.error === 'string') || null,
    textLen: r.text.length,
  };
}
async function configFor(name, scenario) {
  const c = await api('POST', '/api/api_configs', { name, base_url: `http://127.0.0.1:${providerPort}/${scenario}`, api_key: 'sk-test-only', model: 'deepseek-chat' });
  return c.json?.id;
}

try {
  await waitReady();

  section('NS-019 流式健康流对照');
  {
    const cfg = await configFor('s-ok', 's_ok');
    hits.delete('s_ok');
    const out = await writeStream(cfg);
    check('正常分块拼回原文', out.status === 200 && out.deltas === '你好世界' && out.done?.text === '你好世界', `status=${out.status} deltas=${JSON.stringify(out.deltas)}`);
    check('正常 done 帧有 stop/结束标志/usage', out.done && out.done.generation_status === 'PROVIDER_STOP'
      && out.done.finish_reason === 'stop' && out.done.stream_terminated_normally === true
      && out.done.usage?.total_tokens === 14 && !out.error, JSON.stringify(out.done && { gs: out.done.generation_status, u: out.done.usage }));
    check('正常流未产生协议错误', !out.error);
  }

  section('NS-019 提供商 error 帧不可被后续 stop/[DONE] 洗白');
  {
    const cfg = await configFor('s-error', 's_error');
    const out = await writeStream(cfg);
    check('错误帧：不产生 done 正常终态', !out.done, out.done ? JSON.stringify(out.done) : 'no done');
    check('错误帧：唯一终态是 error 且标记不完整', out.error && out.error.incomplete === true && out.error.generation_status === 'STREAM_ERROR', JSON.stringify(out.error && { code: out.error.code, incomplete: out.error.incomplete }));
    check('错误帧：保留已收到的片段与已知 usage', out.deltas === '第一段' && out.error?.partial_text === '第一段' && out.error?.usage?.prompt_tokens === 21, `deltas=${JSON.stringify(out.deltas)} usage=${JSON.stringify(out.error?.usage)}`);
    check('错误帧：code 明确为流式提供商错误', out.error?.code === 'AI_STREAM_PROVIDER_ERROR', `code=${out.error?.code}`);
  }

  section('NS-019 显式 event: error 事件');
  {
    const cfg = await configFor('s-event-error', 's_event_error');
    const out = await writeStream(cfg);
    check('event: error：不产生 done 且为明确提供商错误', !out.done && out.error?.code === 'AI_STREAM_PROVIDER_ERROR' && out.error?.incomplete === true, JSON.stringify(out.error && { code: out.error.code }));
    check('event: error：保留已收到的片段', out.deltas === '片段' && out.error?.partial_text === '片段', JSON.stringify(out.deltas));
  }

  section('NS-019 损坏数据帧');
  {
    const cfg = await configFor('s-bad', 's_badjson');
    const out = await writeStream(cfg);
    check('损坏帧：不产生 done', !out.done);
    check('损坏帧：明确错误码且保留可恢复片段', out.error?.code === 'AI_STREAM_MALFORMED_FRAME' && out.error?.incomplete === true && out.deltas === '前段' && out.error?.partial_text === '前段', JSON.stringify(out.error && { code: out.error.code, partial: out.error.partial_text }));
  }

  section('NS-019 非正常 EOF（stop 后无 [DONE]）');
  {
    const cfg = await configFor('s-trunc', 's_truncated');
    const out = await writeStream(cfg);
    check('截断：不得报 PROVIDER_STOP/done', !out.done || out.done.generation_status !== 'PROVIDER_STOP', JSON.stringify(out.done && { gs: out.done.generation_status }));
    check('截断：明确失败终态且保留片段', out.error?.code === 'AI_STREAM_TRUNCATED' && out.error?.incomplete === true && out.deltas === '残稿' && out.error?.partial_text === '残稿', JSON.stringify(out.error && { code: out.error.code, partial: out.error.partial_text }));
    check('截断：错误帧记录已观察到的 finish_reason', out.error?.finish_reason === 'stop', `fr=${out.error?.finish_reason}`);
  }

  section('NS-019 连接中断 EOF');
  {
    const cfg = await configFor('s-abrupt', 's_abrupt');
    const out = await writeStream(cfg);
    check('中断：不产生 done', !out.done);
    check('中断：明确错误码并保留半截片段', out.error && ['AI_STREAM_INTERRUPTED', 'AI_STREAM_TRUNCATED'].includes(out.error.code) && out.error.incomplete === true && out.deltas === '半截' && out.error.partial_text === '半截', JSON.stringify(out.error && { code: out.error.code, partial: out.error.partial_text }));
    const h = await api('GET', '/api/health');
    check('中断后服务仍健康', h.status === 200 && h.json?.ok === true, `status=${h.status}`);
  }

  section('NS-026 流式/错误页响应大小上限（上限 262144 字节）');
  {
    const cfgBig = await configFor('s-big', 's_bigok');
    hits.delete('s_bigok');
    const out = await writeStream(cfgBig);
    check('超限流：明确错误终态且无 done', out.error?.code === 'AI_RESPONSE_TOO_LARGE' && !out.done && out.error?.incomplete === true, JSON.stringify(out.error && { code: out.error.code }));
    const deltaBytes = Buffer.byteLength(out.deltas, 'utf8');
    check('超限流：已下发正文不超过上限且及时中止', deltaBytes <= 262144, `deltaBytes=${deltaBytes}`);
    check('超限流：不自动重试（提供商仅 1 次命中）', hits.get('s_bigok') === 1, `hits=${hits.get('s_bigok')}`);
    check('超限流：客户端总接收保持有界（< 700KB）', out.textLen < 700000, `textLen=${out.textLen}`);
    const h = await api('GET', '/api/health');
    check('超限后服务仍健康', h.status === 200 && h.json?.ok === true, `status=${h.status}`);

    const cfgSmallSse = await configFor('s-small', 's_smallok');
    const smallSse = await writeStream(cfgSmallSse);
    check('阈值以下流式响应完整通过', smallSse.done?.text?.length === 200000 && smallSse.done?.generation_status === 'PROVIDER_STOP' && !smallSse.error, `status=${smallSse.status} doneLen=${smallSse.done?.text?.length} err=${smallSse.error?.code}`);

    const cfgSmall = await configFor('small', 'smalljson');
    const small = await api('POST', '/api/ai/chat', { config_id: cfgSmall, messages: [{ role: 'user', content: 'hi' }] });
    check('阈值以下非流响应正常通过', small.status === 200 && small.json?.ok === true && small.json?.reply?.length === 200000, `status=${small.status} len=${small.json?.reply?.length}`);

    const cfgBigJson = await configFor('bigjson', 'bigjson');
    const bigJson = await api('POST', '/api/ai/chat', { config_id: cfgBigJson, messages: [{ role: 'user', content: 'hi' }] });
    check('超限非流响应被拒（502/AI_RESPONSE_TOO_LARGE）', bigJson.status === 502 && bigJson.json?.code === 'AI_RESPONSE_TOO_LARGE', `status=${bigJson.status} code=${bigJson.json?.code}`);

    const cfgBigErr = await configFor('bigerr', 'bigerr');
    const bigErr = await api('POST', '/api/ai/chat', { config_id: cfgBigErr, messages: [{ role: 'user', content: 'hi' }] });
    check('超限错误页非流路径有界拒绝', bigErr.status === 502 && bigErr.json?.code === 'AI_RESPONSE_TOO_LARGE', `status=${bigErr.status} code=${bigErr.json?.code}`);
    const bigErrStream = await writeStream(cfgBigErr);
    check('超限错误页流式路径有界拒绝且无 done', bigErrStream.error?.code === 'AI_RESPONSE_TOO_LARGE' && !bigErrStream.done, JSON.stringify(bigErrStream.error && { code: bigErrStream.error.code }));
    check('超限错误页无备用 URL 重发', hits.get('bigerr') === 2, `hits=${hits.get('bigerr')}`); // 两次请求各 1 次
  }

  section('NS-027 流式/普通共享错误分类（不向备用 URL 重发）');
  {
    const cfgModel = await configFor('model404', 'model404');
    hits.delete('model404');
    const chat = await api('POST', '/api/ai/chat', { config_id: cfgModel, messages: [{ role: 'user', content: 'hi' }] });
    check('普通 Model not found (404) 只发 1 次', hits.get('model404') === 1 && chat.status >= 400 && chat.json?.code === 'AI_MODEL_NOT_FOUND', `hits=${hits.get('model404')} status=${chat.status} code=${chat.json?.code}`);
    hits.delete('model404');
    const stream = await writeStream(cfgModel);
    check('流式 Model not found 只发 1 次', hits.get('model404') === 1, `hits=${hits.get('model404')}`);
    check('流式 Model not found 明确错误码', stream.error?.code === 'AI_MODEL_NOT_FOUND' && !stream.done, JSON.stringify(stream.error && { code: stream.error.code }));

    for (const [scenario, code] of [['autherr', 'AI_AUTH_ERROR'], ['rate', 'AI_RATE_LIMITED']]) {
      const cfg = await configFor(scenario, scenario);
      hits.delete(scenario);
      const c = await api('POST', '/api/ai/chat', { config_id: cfg, messages: [{ role: 'user', content: 'hi' }] });
      check(`${scenario} 普通只发 1 次且分类正确`, hits.get(scenario) === 1 && c.status >= 400 && c.json?.code === code, `hits=${hits.get(scenario)} status=${c.status} code=${c.json?.code}`);
      hits.delete(scenario);
      const s = await writeStream(cfg);
      check(`${scenario} 流式只发 1 次且分类正确`, hits.get(scenario) === 1 && s.error?.code === code && !s.done, `hits=${hits.get(scenario)} code=${s.error?.code}`);
    }

    const cfgPath = await configFor('path404', 'path404');
    hits.delete('path404');
    const alt = await api('POST', '/api/ai/chat', { config_id: cfgPath, messages: [{ role: 'user', content: 'hi' }] });
    check('明确路径 404：普通接口最多回退一次并成功', alt.status === 200 && alt.json?.reply === '备用路径成功' && hits.get('path404') === 2, `status=${alt.status} hits=${hits.get('path404')}`);

    const cfgPathSse = await configFor('path404sse', 'path404sse');
    hits.delete('path404sse');
    const altStream = await writeStream(cfgPathSse);
    check('明确路径 404：流式最多回退一次并成功', altStream.done?.text === '备用路径成功' && altStream.done?.generation_status === 'PROVIDER_STOP' && !altStream.error && hits.get('path404sse') === 2, `hits=${hits.get('path404sse')} done=${!!altStream.done} err=${altStream.error?.code}`);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) { for (const f of failed) console.log(`  ✗ ${f.name} ${f.detail}`); process.exitCode = 1; }
} catch (e) {
  console.error('FATAL:', e?.stack || e);
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch { /* exited */ }
  try { provider.close(); } catch { /* closed */ }
  await sleep(200);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
}
