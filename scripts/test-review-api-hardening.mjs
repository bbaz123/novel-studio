#!/usr/bin/env node
/**
 * 离线回归（NS-012 / NS-013 / NS-023 / NS-024 / NS-025 / NS-032 / NS-041）。
 * 全部使用 os.tmpdir() 临时库 + 本地回环假提供商；不触碰 data/，不访问外网。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-api-hard-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail ?? '') });
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function section(title) { console.log(`\n== ${title} ==`); }
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// ---------- 纯函数模块 ----------
const origin = await import(`file://${path.join(REPO, 'ai/http/origin.mjs').replace(/\\/g, '/')}`);
const transport = await import(`file://${path.join(REPO, 'ai/http/ai-transport.mjs').replace(/\\/g, '/')}`);
const respond = await import(`file://${path.join(REPO, 'ai/http/respond.mjs').replace(/\\/g, '/')}`);
const channel = await import(`file://${path.join(REPO, 'ai/http/agent-channel.mjs').replace(/\\/g, '/')}`);
const logger = await import(`file://${path.join(REPO, 'logger.js').replace(/\\/g, '/')}`);

section('纯函数：NS-041 目标 Host / NS-032 写 Origin');
{
  const P = 45678;
  const req = (method, headers) => ({ method, headers });
  check('目标 Host: 合法 localhost:PORT', origin.checkTargetHost(req('GET', { host: `localhost:${P}` }), { port: P }).ok);
  check('目标 Host: 合法 127.0.0.1:PORT', origin.checkTargetHost(req('GET', { host: `127.0.0.1:${P}` }), { port: P }).ok);
  check('目标 Host: 合法 [::1]:PORT', origin.checkTargetHost(req('HEAD', { host: `[::1]:${P}` }), { port: P }).ok);
  check('目标 Host: 缺失拒绝', origin.checkTargetHost(req('GET', {}), { port: P }).code === 'MISSING_HOST');
  check('目标 Host: 外部主机拒绝', origin.checkTargetHost(req('GET', { host: `evil.example:${P}` }), { port: P }).code === 'FOREIGN_HOST');
  check('目标 Host: 端口不一致拒绝', origin.checkTargetHost(req('GET', { host: `127.0.0.1:${P + 1}` }), { port: P }).code === 'HOST_PORT_MISMATCH');
  for (const bad of ['localhost:abc', 'localhost:0', 'localhost:70000', 'localhost:1:2', 'http://localhost:45678', 'localhost:45678/x', 'evil.com:45678']) {
    const r = origin.checkTargetHost(req('GET', { host: bad }), { port: P });
    check(`目标 Host: 畸形拒绝 (${bad})`, !r.ok, r.code);
  }
  const okWrite = origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}`, origin: `http://127.0.0.1:${P}` }), { port: P });
  check('写 Origin: 同源允许', okWrite.ok);
  check('写 Origin: 无 Origin 工具客户端允许', origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}` }), { port: P }).ok);
  check('写 Origin: 异端口拒绝', origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}`, origin: `http://127.0.0.1:${P + 1}` }), { port: P }).code === 'ORIGIN_PORT_MISMATCH');
  check('写 Origin: 外部来源拒绝', origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}`, origin: 'http://evil.example' }), { port: P }).code === 'FOREIGN_ORIGIN');
  check('写 Origin: null 拒绝', origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}`, origin: 'null' }), { port: P }).code === 'BAD_ORIGIN');
  check('写 Origin: 带路径拒绝', origin.checkWriteOrigin(req('POST', { host: `127.0.0.1:${P}`, origin: `http://127.0.0.1:${P}/x` }), { port: P }).code === 'BAD_ORIGIN');
  check('写 Origin: 非写方法不拦', origin.checkWriteOrigin(req('GET', { host: 'evil.example' }), { port: P }).ok);
}

section('纯函数：NS-027 共享错误分类 / NS-025 响应校验');
{
  const cls = (x) => transport.classifyProviderError(x);
  const model = cls({ status: 400, data: { error: { message: 'Model not found' } }, fallbackEligible: true });
  check('Model not found (400) 不触发回退', model.kind === 'model_not_found' && model.fallbackAllowed === false);
  const model404 = cls({ status: 404, data: { error: { message: 'Model not found' } }, fallbackEligible: true });
  check('Model not found (404) 优先按业务错误，不回退', model404.kind === 'model_not_found' && model404.fallbackAllowed === false);
  check('认证错误不回退', cls({ status: 401, data: { error: { message: 'invalid api key' } }, fallbackEligible: true }).fallbackAllowed === false);
  check('限流不回退', cls({ status: 429, data: { error: { message: 'rate limit' } }, fallbackEligible: true }).fallbackAllowed === false);
  check('5xx 不回退', cls({ status: 500, message: 'boom', fallbackEligible: true }).fallbackAllowed === false);
  check('明确路径 404 允许回退', cls({ status: 404, message: 'Not Found', fallbackEligible: true }).fallbackAllowed === true);
  check('路径 404 但已有输出时不允许回退', cls({ status: 404, message: 'Not Found', fallbackEligible: false }).fallbackAllowed === false);
  const ok = transport.extractCompletionContent({ choices: [{ message: { content: '连接成功' }, finish_reason: 'stop' }] });
  check('正常回答通过', ok.ok && ok.content === '连接成功' && ok.finishReason === 'stop');
  check('非 JSON/非对象被拒', !transport.extractCompletionContent({ raw: '<html>' }).ok && !transport.extractCompletionContent(null).ok);
  check('业务 error JSON 被拒', !transport.extractCompletionContent({ error: { message: 'Model not found' } }).ok);
  check('空 choices 被拒', !transport.extractCompletionContent({ choices: [] }).ok);
  const len = transport.extractCompletionContent({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });
  check('finish_reason=length 空消息被拒且可区分', !len.ok && len.kind === 'empty_output');
  check('空白回答被拒', !transport.extractCompletionContent({ choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] }).ok);
}

section('纯函数：NS-024 respond 请求体解析与错误码');
{
  const fakeReq = (text, headers = {}) => {
    const s = new PassThrough();
    s.headers = headers;
    process.nextTick(() => { if (text) s.write(text); s.end(); });
    return s;
  };
  const fakeRes = () => {
    const out = { status: null, headers: {}, body: '' };
    return {
      out,
      setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
      writeHead(status, headers) { out.status = status; Object.assign(out.headers, headers || {}); },
      end(b = '') { out.body = String(b); },
      get headersSent() { return out.status !== null; },
    };
  };
  const good = await respond.readBody(fakeReq('{"a":1}'));
  check('合法对象解析', good && good.a === 1);
  let badType = null;
  try { await respond.readBody(fakeReq('null')); } catch (e) { badType = e; }
  check('顶层 null → INVALID_BODY_TYPE', badType && badType.code === 'INVALID_BODY_TYPE');
  let badArr = null;
  try { await respond.readBody(fakeReq('[1,2]')); } catch (e) { badArr = e; }
  check('顶层数组 → INVALID_BODY_TYPE', badArr && badArr.code === 'INVALID_BODY_TYPE');
  let badJson = null;
  try { await respond.readBody(fakeReq('{"a":')); } catch (e) { badJson = e; }
  check('畸形 JSON → INVALID_JSON', badJson && badJson.code === 'INVALID_JSON');

  const r1 = fakeRes();
  const p1 = await respond.readBodyOrError(fakeReq('{'), r1);
  const b1 = JSON.parse(r1.out.body);
  check('readBodyOrError 畸形 JSON → 400 + code', p1.ok === false && r1.out.status === 400 && b1.code === 'INVALID_JSON');
  const r2 = fakeRes();
  const p2 = await respond.readBodyOrError(fakeReq('null'), r2);
  const b2 = JSON.parse(r2.out.body);
  check('readBodyOrError 顶层 null → 400 + code', p2.ok === false && r2.out.status === 400 && b2.code === 'INVALID_BODY_TYPE');
  const r3 = fakeRes();
  const p3 = await respond.readBodyOrError(fakeReq('', { 'content-length': '2000' }), r3, { maxBytes: 1000 });
  const b3 = JSON.parse(r3.out.body);
  check('readBodyOrError 真实超限 → 413 + code', p3.ok === false && r3.out.status === 413 && b3.code === 'PAYLOAD_TOO_LARGE', `status=${r3.out.status}`);
}

section('纯函数：NS-012 三态通道分类');
{
  const req = (headers) => ({ headers });
  const TOKEN = 'a'.repeat(64);
  const opts = { capabilityToken: TOKEN, allowLegacy: false };
  check('无身份头 → author', channel.classifyAgentChannel(req({}), opts).channel === 'author');
  check('有效能力 → agent', channel.classifyAgentChannel(req({ 'x-novel-agent-token': TOKEN }), opts).channel === 'agent');
  const bad = channel.classifyAgentChannel(req({ 'x-novel-agent-token': 'b'.repeat(64) }), opts);
  check('无效能力 → invalid（非 author）', bad.channel === 'invalid' && bad.code === 'AGENT_CAPABILITY_INVALID');
  const empty = channel.classifyAgentChannel(req({ 'x-novel-agent-token': '' }), opts);
  check('空能力声明 → invalid', empty.channel === 'invalid');
  const legacyOff = channel.classifyAgentChannel(req({ 'x-novel-agent': '1' }), opts);
  check('旧头在默认关闭时 → invalid', legacyOff.channel === 'invalid' && legacyOff.code === 'AGENT_CAPABILITY_REQUIRED');
  const legacyOn = channel.classifyAgentChannel(req({ 'x-novel-agent': '1' }), { ...opts, allowLegacy: true });
  check('旧夹具开关开启 → agent(legacy)', legacyOn.channel === 'agent' && legacyOn.legacy === true);
  const mixed = channel.classifyAgentChannel(req({ 'x-novel-agent': '1', 'x-novel-agent-token': 'wrong' }), { ...opts, allowLegacy: true });
  check('错误能力不与旧夹具开关混用', mixed.channel === 'invalid');
  const zero = channel.classifyAgentChannel(req({ 'x-novel-agent': '0' }), { ...opts, allowLegacy: true });
  check('非 1 的声明头也拒绝', zero.channel === 'invalid');
}

section('纯函数：NS-013 日志脱敏');
{
  const SEC = 'SYNTH_SECRET_ABC123';
  const text = `失败 ${SEC} api_key=sk-${SEC} Authorization: Bearer ${SEC}`;
  const red = logger.redactText(text);
  check('redactText 不残留配对标记/主体', !red.includes(SEC) && red.includes('[REDACTED]'));
  const j = logger.redactText(JSON.stringify({ api_key: SEC, nested: { token: `tok_${SEC}`, password: SEC }, safe: 'ok' }));
  check('redactText JSON 键值脱敏且保留安全字段', !j.includes(SEC) && j.includes('"safe":"ok"'));
  const err = new Error(`boom ${SEC} api_key=${SEC}`);
  err.stack = `Error: boom ${SEC} api_key=${SEC}\n    at fn (C:\\app\\x.js:1:2)`;
  const rv = logger.redactValue({ err, api_key: SEC, nested: { deeper: { password: SEC } }, safe: 'keep', big: 'P'.repeat(5000) });
  const rvText = JSON.stringify(rv);
  check('redactValue 隐藏敏感键/Error/超长字符串', !rvText.includes(SEC) && !rvText.includes('P'.repeat(100)) && rv.safe === 'keep');
  check('redactValue 保留错误类型/代码位置', rv.err.name === 'Error' && rv.err.stack.includes('C:\\app\\x.js'));
  const bigCtx = { api_key: SEC, pad: `${SEC}${'x'.repeat(9000)}`, many: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'z'.repeat(150)])) };
  const clean = logger.sanitizeLogContext(bigCtx);
  check('sanitizeLogContext 超长脱敏后限长', JSON.stringify(clean).length <= 8000 && !JSON.stringify(clean).includes(SEC), `len=${JSON.stringify(clean).length}`);
  const circ = { a: 1 }; circ.self = circ;
  const circClean = logger.sanitizeLogContext(circ);
  check('sanitizeLogContext 循环引用不抛异常', circClean.a === 1);
}

// ---------- 假提供商（本地回环） ----------
const providerHits = new Map();
const provider = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const seg = String(req.url || '').split('/').filter(Boolean);
    const scenario = seg[0] || 'ok';
    providerHits.set(scenario, (providerHits.get(scenario) || 0) + 1);
    const send = (status, contentType, text) => { res.writeHead(status, { 'Content-Type': contentType }); res.end(text); };
    if (scenario === 'html') return send(200, 'text/html; charset=utf-8', '<html><body>login page</body></html>');
    if (scenario === 'jsonerr') return send(200, 'application/json', JSON.stringify({ error: { message: 'invalid api key' } }));
    if (scenario === 'empty') return send(200, 'application/json', JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }] }));
    if (scenario === 'ok') return send(200, 'application/json', JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: '连接成功' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    if (scenario === 'model404') return send(404, 'application/json', JSON.stringify({ error: { message: 'Model not found' } }));
    return send(404, 'application/json', JSON.stringify({ error: { message: 'unknown scenario' } }));
  });
});
const providerPort = await freePort();
await new Promise((resolve) => provider.listen(providerPort, '127.0.0.1', resolve));

// ---------- 隔离服务 ----------
async function startServer({ port, dataDir, env = {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
    cwd: REPO,
    env: { ...process.env, PORT: String(port), NOVELSTUDIO_DATA_DIR: dataDir, NOVELSTUDIO_OV_DISABLED: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += d; });
  child.stderr.on('data', (d) => { logText += d; });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    if (child.exitCode !== null) throw new Error(`服务提前退出：${logText.slice(-1500)}`);
    try {
      const r = await fetch(`${base}/api/works`, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) return { child, base, getLog: () => logText };
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  try { child.kill(); } catch { /* exited */ }
  throw new Error(`服务未就绪：${logText.slice(-1500)}`);
}
function apiFactory(base) {
  return async (method, p, body, headers = {}) => {
    const opts = { method, headers: { ...headers }, signal: AbortSignal.timeout(20000) };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const r = await fetch(base + p, opts);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
}
// 复用 keep-alive agent：本机高频短连接在 Windows/透明代理环境下偶发 ECONNRESET（最小服务器同样复现）。
const rawAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers }, agent: rawAgent }, (res) => {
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
function rawNetRequest(port, payload) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(payload));
    let data = '';
    let settled = false;
    const finish = (ok, err) => {
      if (settled) return;
      settled = true;
      try { s.destroy(); } catch { /* ignore */ }
      if (ok || data) resolve(data);
      else reject(err || new Error('连接关闭且无响应'));
    };
    s.setEncoding('utf8');
    s.on('data', (d) => { data += d; });
    s.on('end', () => finish(true));
    s.on('close', () => finish(true));
    // HTTP/1.0 无 Host 的拒绝响应发出后，服务端按 HTTP/1.0 语义关连接；Windows 上可能在读完响应后
    // 再收到一次 RST。只要已经拿到响应字节，就以响应为准（不把尾部 RST 当作测试失败）。
    s.on('error', (e) => finish(false, e));
    setTimeout(() => { try { s.destroy(); } catch { /* ignore */ } if (!settled) finish(true); }, 5000).unref();
  });
}

const PORT = await freePort();
const server = await startServer({ port: PORT, dataDir: DATA });
const BASE = server.base;
const api = apiFactory(BASE);

try {
  section('HTTP：NS-041 最外层目标 Host 校验');
  {
    const created = await api('POST', '/api/works', { title: 'HOST_LEAK_MARK' });
    check('合法 Host 写请求正常创建', created.status === 201, `status=${created.status}`);
    const evilApi = await rawRequest(PORT, { method: 'GET', path: '/api/works', headers: { Host: 'evil.example' } });
    check('非法 Host 的 API 读请求被拒且不含资料', evilApi.status === 403 && !evilApi.text.includes('HOST_LEAK_MARK'), `status=${evilApi.status}`);
    const evilStatic = await rawRequest(PORT, { method: 'GET', path: '/', headers: { Host: `evil.example:${PORT}` } });
    check('非法 Host 的静态请求被拒', evilStatic.status === 403 && !evilStatic.text.includes('<!'), `status=${evilStatic.status}`);
    // HEAD 用原始 socket 校验状态行：本机环境可能对 HTML 响应做透明代理改写（加入 chunked 终止符），
    // Node http 客户端会把它误判成 HEAD 响应后的垃圾数据，这里只断言服务端状态行。
    const evilHead = await rawNetRequest(PORT, `HEAD /index.html HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
    check('非法 Host 的 HEAD 请求被拒', /^HTTP\/1\.[01] 403/.test(evilHead) && !evilHead.includes('HOST_LEAK_MARK'), evilHead.split('\r\n')[0]);
    const evilWrite = await rawRequest(PORT, { method: 'POST', path: '/api/works', headers: { Host: 'evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'EVIL_WRITE_MARK' }) });
    check('非法 Host 的写请求被拒', evilWrite.status === 403 && !evilWrite.text.includes('EVIL_WRITE_MARK'), `status=${evilWrite.status}`);
    const count = await api('GET', '/api/works');
    check('非法 Host 写请求无业务副作用', Array.isArray(count.json) && !count.json.some((w) => w.title === 'EVIL_WRITE_MARK'), `works=${count.json?.length}`);
    const wrongPort = await rawRequest(PORT, { method: 'GET', path: '/api/works', headers: { Host: `127.0.0.1:${PORT + 1}` } });
    check('Host 端口不一致被拒', wrongPort.status === 403 && !wrongPort.text.includes('HOST_LEAK_MARK'), `status=${wrongPort.status}`);
    const rawNoHost = await rawNetRequest(PORT, 'GET /api/works HTTP/1.0\r\n\r\n');
    check('缺失 Host 被拒', /^HTTP\/1\.[01] 403/.test(rawNoHost) && !rawNoHost.includes('HOST_LEAK_MARK'), rawNoHost.split('\r\n')[0]);
    const goodLocal = await rawRequest(PORT, { method: 'GET', path: '/api/works', headers: { Host: `localhost:${PORT}` } });
    check('合法 localhost:PORT 保留可用', goodLocal.status === 200 && goodLocal.text.includes('HOST_LEAK_MARK'), `status=${goodLocal.status}`);
    const goodStatic = await rawRequest(PORT, { method: 'GET', path: '/', headers: { Host: `127.0.0.1:${PORT}` } });
    check('合法 Host 静态页面正常 200', goodStatic.status === 200 && /text\/html/.test(goodStatic.headers['content-type'] || ''), `status=${goodStatic.status}`);
    const goodHead = await rawNetRequest(PORT, `HEAD /index.html HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: close\r\n\r\n`);
    check('合法 Host 的 HEAD 接受（200）', /^HTTP\/1\.[01] 200/.test(goodHead), goodHead.split('\r\n')[0]);
  }

  section('HTTP：NS-012 插件通道三态身份分类');
  {
    const normal = await api('GET', '/api/health');
    check('普通作者请求仍正常', normal.status === 200 && normal.json?.ok === true);
    const legacyOff = await api('GET', '/api/health', undefined, { 'X-Novel-Agent': '1' });
    check('默认关闭：仅声明旧头被拒，不落作者分支', legacyOff.status === 403 && legacyOff.json?.code === 'AGENT_CAPABILITY_REQUIRED', `status=${legacyOff.status} code=${legacyOff.json?.code}`);
    const badCap = await api('GET', '/api/health', undefined, { 'X-Novel-Agent-Token': 'wrong-token-value' });
    check('无效能力令牌被拒', badCap.status === 403 && badCap.json?.code === 'AGENT_CAPABILITY_INVALID', `status=${badCap.status} code=${badCap.json?.code}`);
    const badCapWrite = await api('POST', '/api/works', { title: 'AGENT_WRITE_MARK' }, { 'X-Novel-Agent-Token': 'not-the-token' });
    check('无效能力的写请求在作者分支前被拒且无写入', badCapWrite.status === 403 && badCapWrite.json?.code === 'AGENT_CAPABILITY_INVALID', `status=${badCapWrite.status}`);
    const works = await api('GET', '/api/works');
    check('无效能力写请求未产生作品', Array.isArray(works.json) && !works.json.some((w) => w.title === 'AGENT_WRITE_MARK'));

    const PORT2 = await freePort();
    const DATA2 = path.join(TMP, 'data-legacy');
    const legacy = await startServer({ port: PORT2, dataDir: DATA2, env: { NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1' } });
    try {
      const api2 = apiFactory(legacy.base);
      const okRead = await api2('GET', '/api/health', undefined, { 'X-Novel-Agent': '1' });
      check('旧夹具开关开启：旧头仍被识别为模型通道', okRead.status === 200, `status=${okRead.status}`);
      const blockedAuthorOnly = await api2('POST', '/api/backup', { label: 'legacy-agent' }, { 'X-Novel-Agent': '1' });
      check('旧夹具开关开启：作者专属操作仍被拒', blockedAuthorOnly.status === 403 && /只能由作者通道执行/.test(blockedAuthorOnly.json?.error || ''), `status=${blockedAuthorOnly.status} err=${blockedAuthorOnly.json?.error}`);
      const authorBackup = await api2('POST', '/api/backup', { label: 'author-ok' });
      check('旧夹具实例的作者通道仍正常', authorBackup.status === 201, `status=${authorBackup.status}`);
    } finally {
      try { legacy.child.kill(); } catch { /* exited */ }
    }

    // 有效能力令牌端到端：用临时 preload 捕获本进程随机生成的宿主令牌（只在本测试临时进程内）。
    const capFile = path.join(TMP, 'cap-token.txt');
    const preloadFile = path.join(TMP, 'cap-capture.mjs');
    fs.writeFileSync(preloadFile, `import fs from 'node:fs';\nconst out = process.env.NS_CAP_OUT;\nif (out) {\n  const timer = setInterval(() => {\n    const t = process.env.NOVELSTUDIO_AGENT_TOKEN;\n    if (t) { try { fs.writeFileSync(out, t, 'utf8'); } catch {} clearInterval(timer); }\n  }, 10);\n  if (timer.unref) timer.unref();\n}\n`, 'utf8');
    const PORT3 = await freePort();
    const DATA3 = path.join(TMP, 'data-cap');
    const { pathToFileURL } = await import('node:url');
    const capServer = await startServer({
      port: PORT3, dataDir: DATA3,
      env: { NODE_OPTIONS: `--import=${pathToFileURL(preloadFile).href}`, NS_CAP_OUT: capFile },
    });
    try {
      let capToken = '';
      for (let i = 0; i < 100 && !capToken; i++) {
        try { capToken = fs.readFileSync(capFile, 'utf8').trim(); } catch { /* wait */ }
        if (!capToken) await new Promise((r) => setTimeout(r, 20));
      }
      check('测试进程捕获到宿主能力令牌（仅临时实例）', /^[0-9a-f]{64}$/.test(capToken), `len=${capToken.length}`);
      const api3 = apiFactory(capServer.base);
      const okAgentRead = await api3('GET', '/api/health', undefined, { 'X-Novel-Agent-Token': capToken });
      check('有效能力令牌可进入模型通道（读接口）', okAgentRead.status === 200 && okAgentRead.json?.ok === true, `status=${okAgentRead.status}`);
      const blockedAgentWrite = await api3('POST', '/api/works', { title: 'VALID_AGENT_WRITE_MARK' }, { 'X-Novel-Agent-Token': capToken });
      check('有效模型仍受作者/审批边界约束（通用写 403）', blockedAgentWrite.status === 403 && /只能由作者通道执行/.test(blockedAgentWrite.json?.error || ''), `status=${blockedAgentWrite.status} err=${blockedAgentWrite.json?.error}`);
      const blockedAgentBackup = await api3('POST', '/api/backup', { label: 'agent-try' }, { 'X-Novel-Agent-Token': capToken });
      check('有效模型不能执行作者专属宿主操作', blockedAgentBackup.status === 403 && /只能由作者通道执行/.test(blockedAgentBackup.json?.error || ''), `status=${blockedAgentBackup.status}`);
      const works3 = await api3('GET', '/api/works');
      check('有效模型被拒的写没有落库', Array.isArray(works3.json) && !works3.json.some((w) => w.title === 'VALID_AGENT_WRITE_MARK'));
    } finally {
      try { capServer.child.kill(); } catch { /* exited */ }
    }
  }

  section('HTTP：NS-013 日志堆栈/超长 context 脱敏与查询回显');
  {
    const mMsg = 'MRK_MSG_A1B2C3'; const mStack = 'MRK_STACK_D4E5F6'; const mCtx = 'MRK_CTX_G7H8I9'; const mPad = 'MRK_PAD_J1K2L3'; const mMany = 'MRK_MANY_M4N5O6';
    const r = await api('POST', '/api/logs', {
      level: 'error', layer: 'frontend', kind: 'review_probe_hard',
      message: `失败 ${mMsg} api_key=sk-${mMsg}`,
      stack: `Error: boom ${mStack} Authorization: Bearer sk-${mStack}\n    at fn (C:\\app\\x.js:42:2)`,
      code_file: 'C:\\app\\x.js', code_line: 42, code_func: 'fn',
      context: {
        api_key: `sk-${mCtx}`, token: mCtx,
        nested: { deeper: { password: mCtx, safe: 'SAFE_FIELD_OK' } },
        arr: [{ secret: mCtx, label: 'keep-me' }],
        note: `Authorization: Bearer ${mCtx}`,
        safe_flag: true,
        pad: `${mPad}${'x'.repeat(9000)}`,
      },
    });
    check('合成日志写入 201', r.status === 201, `status=${r.status}`);
    const r2 = await api('POST', '/api/logs', {
      level: 'warn', layer: 'frontend', kind: 'review_probe_many',
      message: '大量上下文脱敏',
      context: {
        api_key: `sk-${mMany}`,
        many: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'z'.repeat(150)])),
        marker_note: `token=${mMany}`,
      },
    });
    check('超长 context 日志写入 201', r2.status === 201, `status=${r2.status}`);
    const logs = await api('GET', '/api/logs?limit=200');
    const logText = logs.text;
    for (const [label, m] of [['message', mMsg], ['stack', mStack], ['ctx', mCtx], ['long-ctx', mPad], ['many-ctx', mMany]]) {
      check(`日志查询不含 ${label} 合成标记`, !logText.includes(m), m);
    }
    const probe = (logs.json?.entries || []).find((e) => e.kind === 'review_probe_hard');
    check('错误类型/代码位置/安全字段仍可查', probe && probe.code_file === 'C:\\app\\x.js' && probe.code_line === 42 && probe.code_func === 'fn'
      && probe.message.includes('失败') && probe.context?.safe_flag === true
      && probe.context?.nested?.deeper?.safe === 'SAFE_FIELD_OK'
      && probe.context?.arr?.[0]?.label === 'keep-me', JSON.stringify(probe && { code_line: probe.code_line, ctx: probe.context }));
    const probeMany = (logs.json?.entries || []).find((e) => e.kind === 'review_probe_many');
    check('超长 context 以结构摘要截断且预览已脱敏', probeMany && probeMany.context?.truncated === true && typeof probeMany.context?.preview === 'string');

    const leaks = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(fp);
        else {
          try {
            const buf = fs.readFileSync(fp);
            for (const m of [mMsg, mStack, mCtx, mPad, mMany]) if (buf.includes(Buffer.from(m))) leaks.push(`${ent.name}:${m}`);
          } catch { /* ignore */ }
        }
      }
    };
    walk(DATA);
    check('临时库/日志文件不含合成敏感标记', leaks.length === 0, leaks.join(','));

    const badLog = await api('POST', '/api/logs', '{', { 'Content-Type': 'application/json' });
    check('日志上报畸形 JSON → 400/INVALID_JSON', badLog.status === 400 && badLog.json?.code === 'INVALID_JSON', `status=${badLog.status} code=${badLog.json?.code}`);
    const nullLog = await api('POST', '/api/logs', 'null', { 'Content-Type': 'application/json' });
    check('日志上报顶层 null → 400/INVALID_BODY_TYPE', nullLog.status === 400 && nullLog.json?.code === 'INVALID_BODY_TYPE', `status=${nullLog.status} code=${nullLog.json?.code}`);
  }

  section('HTTP：NS-023 短 API 凭证掩码与保留/替换/清空');
  {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const lens = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 24, 40];
    for (const n of lens) {
      const key = alphabet.slice(0, Math.min(n, 26)) + (n > 26 ? 'Q'.repeat(n - 26) : '');
      const create = await api('POST', '/api/api_configs', { name: `mask-${n}`, base_url: 'http://127.0.0.1:9', api_key: key, model: 'deepseek-chat' });
      const shown = String(create.json?.api_key ?? '');
      const leaksFull = shown.includes(key) || shown === key;
      // 长值（>16）允许保留末 4 位辨识，但不得暴露前缀/完整值；短值不得保留任何原字符。
      const leaksShort = n <= 16 && [...key].some((ch) => shown.includes(ch));
      check(`NS-023 长度 ${n} 创建回显不泄密`, create.status === 201 && !leaksFull && !leaksShort && shown.includes('…'), `status=${create.status} shown=${shown}`);
      if (create.json?.id) {
        const list = await api('GET', '/api/api_configs');
        const row = (Array.isArray(list.json) ? list.json : []).find((x) => x.id === create.json.id);
        const listShown = String(row?.api_key ?? '');
        check(`NS-023 长度 ${n} 列表同样不外泄`, !listShown.includes(key) && !(n <= 16 && [...key].some((ch) => listShown.includes(ch))), `list=${listShown}`);
      }
    }
    const K1 = 'KEY_ALPHA_1234567890';
    const K2 = 'KEY_OMEGA_0987654321';
    const created = await api('POST', '/api/api_configs', { name: 'mask-edit', base_url: 'http://127.0.0.1:9', api_key: K1, model: 'deepseek-chat' });
    const id = created.json?.id; const maskBefore = created.json?.api_key;
    // 直接读隔离临时库核对原始值语义（只读临时库，不碰 data/）
    const readRawKey = async () => {
      try {
        const { DatabaseSync } = await import('node:sqlite');
        const dbFile = path.join(DATA, 'novel.db');
        if (!fs.existsSync(dbFile)) return null;
        const ro = new DatabaseSync(dbFile, { readOnly: true });
        const row = ro.prepare('SELECT api_key FROM api_configs WHERE id = ?').get(id);
        ro.close();
        return row ? row.api_key : null;
      } catch { return null; }
    };
    const rawCreated = await readRawKey();
    check('创建时临时库内保存原始凭证', rawCreated === K1, `raw=${rawCreated === K1 ? 'match' : 'mismatch'}`);
    const modelOnly = await api('PUT', `/api/api_configs/${id}`, { model: 'deepseek-reasoner' });
    check('只改模型不覆盖原凭证', modelOnly.status === 200 && modelOnly.json?.api_key === maskBefore && (await readRawKey()) === K1, `status=${modelOnly.status}`);
    const renamed = await api('PUT', `/api/api_configs/${id}`, { name: 'mask-edit-2', api_key: null });
    check('只改名称(api_key=null)不覆盖原凭证', renamed.status === 200 && renamed.json?.name === 'mask-edit-2' && renamed.json?.api_key === maskBefore && (await readRawKey()) === K1, `status=${renamed.status}`);
    const replaced = await api('PUT', `/api/api_configs/${id}`, { api_key: K2 });
    check('明确替换凭证更新掩码与库内值', replaced.status === 200 && replaced.json?.api_key !== maskBefore && !JSON.stringify(replaced.json).includes(K2) && (await readRawKey()) === K2, `status=${replaced.status}`);
    const cleared = await api('PUT', `/api/api_configs/${id}`, { api_key: '' });
    check('明确清空凭证（库内为空）', cleared.status === 200 && (cleared.json?.api_key === '' || cleared.json?.api_key == null) && (await readRawKey()) === '', `status=${cleared.status}`);
  }

  section('HTTP：NS-024 输入类型与错误分类（chat/日志/空 PUT/导入）');
  {
    const nullChat = await api('POST', '/api/ai/chat', 'null', { 'Content-Type': 'application/json' });
    check('chat 顶层 null → 400 而非 502', nullChat.status === 400 && nullChat.json?.code === 'INVALID_BODY_TYPE', `status=${nullChat.status} code=${nullChat.json?.code}`);
    const arrayChat = await api('POST', '/api/ai/chat', '[1]', { 'Content-Type': 'application/json' });
    check('chat 顶层数组 → 400', arrayChat.status === 400, `status=${arrayChat.status}`);
    const malformedChat = await api('POST', '/api/ai/chat', '{bad', { 'Content-Type': 'application/json' });
    check('chat 畸形 JSON → 400/INVALID_JSON', malformedChat.status === 400 && malformedChat.json?.code === 'INVALID_JSON', `status=${malformedChat.status} code=${malformedChat.json?.code}`);
    const badConfigId = await api('POST', '/api/ai/chat', { config_id: { a: 1 }, messages: [{ role: 'user', content: 'hi' }] });
    check('chat 非法 config_id 类型 → 400，不暴露内部属性异常', badConfigId.status === 400 && !/Cannot read|undefined|TypeError/.test(badConfigId.text), `status=${badConfigId.status}`);
    const missingChat = await api('POST', '/api/ai/chat', { config_id: 999999, messages: [{ role: 'user', content: 'hi' }] });
    check('chat 不存在 config → 400（不 404/500）', missingChat.status === 400, `status=${missingChat.status}`);

    const w = await api('POST', '/api/works', { title: '空更新回归' });
    const ch = await api('POST', '/api/chapters', { work_id: w.json?.id, title: '第一章', content: '<p>这是一段足够长的正文内容用于空更新回归并确认正文不会被改动。</p>' });
    const before = (await api('GET', `/api/chapters/${ch.json?.id}`)).json?.content;
    const emptyPut = await api('PUT', `/api/chapters/${ch.json?.id}`, {});
    check('空 PUT 明确 400/无操作 200（不是 404）', emptyPut.status === 400 || emptyPut.status === 200, `status=${emptyPut.status}`);
    const after = (await api('GET', `/api/chapters/${ch.json?.id}`)).json?.content;
    check('空 PUT 不改正文', after === before);
    const noSuch = await api('PUT', '/api/chapters/999999', { title: 'x' });
    check('不存在资源 PUT → 404', noSuch.status === 404, `status=${noSuch.status}`);

    const beforeWorks = await api('GET', '/api/works');
    const n0 = Array.isArray(beforeWorks.json) ? beforeWorks.json.length : 0;
    for (const [label, payload] of [
      ['text:null', { text: null, title: 'bad-null' }],
      ['text:object', { text: { a: 1 }, title: 'bad-obj' }],
      ['base64:object', { base64: { a: 1 }, title: 'bad-b64' }],
    ]) {
      const r = await api('POST', '/api/import', payload);
      check(`导入 ${label} → 400`, r.status === 400, `status=${r.status}`);
    }
    const afterWorks = await api('GET', '/api/works');
    check('无效导入无写入', (Array.isArray(afterWorks.json) ? afterWorks.json.length : 0) === n0);
  }

  section('HTTP：NS-025 连接测试/chat 不把 HTML、业务错误、空回答当成功');
  {
    const cfgFor = async (scenario) => {
      const c = await api('POST', '/api/api_configs', { name: `prov-${scenario}`, base_url: `http://127.0.0.1:${providerPort}/${scenario}`, api_key: 'sk-test-only', model: 'deepseek-chat' });
      return c.json?.id;
    };
    for (const [scenario, expectCode] of [['html', 'AI_INVALID_RESPONSE'], ['jsonerr', 'AI_AUTH_ERROR'], ['empty', 'AI_EMPTY_OUTPUT']]) {
      const id = await cfgFor(scenario);
      const t = await api('POST', '/api/ai/test', { config_id: id });
      check(`test(${scenario}) 不报成功且可区分原因`, t.status >= 400 && t.json?.ok !== true && t.json?.code === expectCode && !JSON.stringify(t.json).includes('连接成功'), `status=${t.status} code=${t.json?.code}`);
      const c = await api('POST', '/api/ai/chat', { config_id: id, messages: [{ role: 'user', content: 'hi' }] });
      check(`chat(${scenario}) 不把异常当正文`, c.status >= 400 && c.json?.ok !== true && c.json?.code === expectCode, `status=${c.status} code=${c.json?.code}`);
    }
    const okId = await cfgFor('ok');
    const tOk = await api('POST', '/api/ai/test', { config_id: okId });
    check('test(ok) 成功并保留原文/原始字段', tOk.status === 200 && tOk.json?.ok === true && tOk.json?.reply === '连接成功'
      && tOk.json?.finish_reason === 'stop' && tOk.json?.raw?.choices?.[0]?.finish_reason === 'stop'
      && tOk.json?.raw?.usage?.total_tokens === 7, `status=${tOk.status}`);
    const cOk = await api('POST', '/api/ai/chat', { config_id: okId, messages: [{ role: 'user', content: 'hi' }] });
    check('chat(ok) 成功返回正文', cOk.status === 200 && cOk.json?.ok === true && cOk.json?.reply === '连接成功');
  }

  section('HTTP：NS-032 质量审计写入口走统一 Origin 判定（异端口/不透明/外部）');
  {
    const crossPort = `http://127.0.0.1:${providerPort}`;
    const cases = [
      ['create', '/api/novel/quality-audits', { kind: 'review', chapter_id: 1 }],
      ['start', '/api/novel/quality-audits/999/start', {}],
      ['cancel', '/api/novel/quality-audits/999/cancel', {}],
      ['verify', '/api/novel/quality-audits/999/verify', {}],
      ['merge', '/api/novel/quality-audits/999/merge', {}],
    ];
    for (const [label, p, body] of cases) {
      const r1 = await api('POST', p, body, { Origin: crossPort });
      check(`audit ${label} 异端口 Origin 被拒`, r1.status === 403 && r1.json?.code === 'ORIGIN_PORT_MISMATCH', `status=${r1.status} code=${r1.json?.code}`);
      const r2 = await api('POST', p, body, { Origin: 'null' });
      check(`audit ${label} 不透明 Origin 被拒`, r2.status === 403 && r2.json?.code === 'BAD_ORIGIN', `status=${r2.status} code=${r2.json?.code}`);
      const r3 = await api('POST', p, body, { Origin: 'http://evil.example' });
      check(`audit ${label} 外部 Origin 被拒`, r3.status === 403 && r3.json?.code === 'FOREIGN_ORIGIN', `status=${r3.status} code=${r3.json?.code}`);
    }
    const sameOrigin = await api('POST', '/api/novel/quality-audits', { kind: 'review', chapter_id: 999999 }, { Origin: BASE });
    check('audit create 同源 Origin 通过通用边界（进入业务校验）', sameOrigin.status !== 403 || !/ORIGIN|Origin|跨源/.test(sameOrigin.json?.error || ''), `status=${sameOrigin.status} err=${sameOrigin.json?.error}`);
  }

  section('HTTP：NS-027 模型不存在不重发备用 URL（普通接口）');
  {
    const cfg = await api('POST', '/api/api_configs', { name: 'model404', base_url: `http://127.0.0.1:${providerPort}/model404`, api_key: 'sk-test-only', model: 'nope' });
    providerHits.delete('model404');
    const r = await api('POST', '/api/ai/chat', { config_id: cfg.json?.id, messages: [{ role: 'user', content: 'hi' }] });
    check('Model not found 不成功', r.status >= 400 && r.json?.ok !== true, `status=${r.status}`);
    check('Model not found 只向提供商发送 1 次（无备用 URL 重发）', providerHits.get('model404') === 1, `hits=${providerHits.get('model404')}`);
    check('错误带可判 code', r.json?.code === 'AI_MODEL_NOT_FOUND', `code=${r.json?.code}`);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) { for (const f of failed) console.log(`  ✗ ${f.name} ${f.detail}`); process.exitCode = 1; }
} catch (e) {
  console.error('FATAL:', e?.stack || e);
  process.exitCode = 1;
} finally {
  try { rawAgent.destroy(); } catch { /* ignore */ }
  try { server.child.kill(); } catch { /* exited */ }
  try { provider.close(); } catch { /* closed */ }
  await new Promise((r) => setTimeout(r, 200));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
}
