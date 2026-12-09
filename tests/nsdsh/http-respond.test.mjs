/**
 * tests/nsdsh/http-respond.test.mjs —— R05（F12-A）：HTTP 响应/请求体读取的抽取等价性。
 *
 * 抽取类重构最容易的自欺是"新建了文件，但路由仍执行老逻辑"。
 * 所以本套件不只测新模块的功能，还测**旧定义真的消失了、调用方真的改了**：
 *   ① 全仓只有**一个** `sendJSON` 定义（重复所有者 = 重构没做完）；
 *   ② `server.js` 里不再有这些函数定义，且确实从新模块 import；
 *   ③ 新模块只依赖 `node:` 内建（不碰数据库、不碰创作内核、不起服务）。
 *
 * 行为等价用**假 res/req** 直接断言，不依赖活实例（离线可跑、零端口）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { suiteAsync } from '../temporal/harness.mjs';
import { REPO } from '../../scripts/nsdsh/lib/isolate.mjs';

const H = await import('../../ai/http/respond.mjs');

/** 假 ServerResponse：只记录 writeHead / end / setHeader。 */
function fakeRes() {
  return {
    status: null, headers: null, body: '', extraHeaders: {},
    writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
    setHeader(k, v) { this.extraHeaders[k] = v; },
    end(body) { this.body = body === undefined ? '' : String(body); },
  };
}

/** 假 IncomingMessage：可注入分块与事件。 */
function fakeReq({ chunks = [], declared = null } = {}) {
  const stream = new PassThrough();
  stream.headers = declared === null ? {} : { 'content-length': String(declared) };

  setImmediate(() => {
    for (const c of chunks) stream.write(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'));
    stream.end();
  });
  return stream;
}

/** 只声明、不结束的请求体（模拟"对端说很大却不再发"）。 */
function fakeOpenReq({ declared = null } = {}) {
  const stream = new PassThrough();
  stream.headers = declared === null ? {} : { 'content-length': String(declared) };
  return stream;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    // 跳过 node_modules/数据目录/以及**所有隐藏目录**：项目里有 .p6-cutover/.verify 这类
    // 历史快照（同一份 server.js 的多份备份），它们是证据而不是活代码 —— 算进"重复所有者"会误判。
    if (e.isDirectory() && (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'data')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out);
    else if (e.name.endsWith('.mjs') || e.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

await suiteAsync('nsdsh/http-respond', [
  ['R05-H1 抽取后全仓只有**一个** sendJSON/sendError/readBody 定义（没有重复所有者）', async () => {
    const files = walk(REPO).filter((f) => !f.includes(`${path.sep}tests${path.sep}`));
    const defs = { sendJSON: [], sendError: [], readBody: [], readBodyOrError: [], drainRequestBody: [] };
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      for (const name of Object.keys(defs)) {
        const re = new RegExp(`(^|\\n)\\s*(export\\s+)?(async\\s+)?function\\s+${name}\\s*\\(`);
        if (re.test(src)) defs[name].push(path.relative(REPO, f));
      }
    }
    for (const [name, where] of Object.entries(defs)) {
      assert.equal(where.length, 1, `${name} 必须只有一个定义，实际 ${where.length}：${where.join(', ')}`);
      assert.match(where[0], /ai[\\/]http[\\/]respond\.mjs$/, `${name} 应只在 ai/http/respond.mjs 里`);
    }
  }],

  ['R05-H2 server.js 不再定义这些函数，且确实从新模块 import（生产调用方真的迁移了）', async () => {
    const server = fs.readFileSync(path.join(REPO, 'server.js'), 'utf8');
    for (const name of ['sendJSON', 'sendError', 'readBody', 'readBodyOrError', 'drainRequestBody']) {
      const re = new RegExp(`(^|\\n)\\s*(async\\s+)?function\\s+${name}\\s*\\(`);
      assert.ok(!re.test(server), `server.js 不应再定义 ${name}`);
    }
    assert.match(server, /import \{ sendJSON, sendError, readBody, readBodyOrError, MAX_BODY_BYTES \} from '\.\/ai\/http\/respond\.mjs'/,
      '必须真实 import（否则等于新建了文件但老逻辑还在跑）');
    // 调用面仍在（证明是"迁移"而不是"删掉"）
    const calls = (server.match(/sendJSON\(/g) || []).length + (server.match(/sendError\(/g) || []).length;
    assert.ok(calls > 100, `调用点应仍在（实际 ${calls}）`);
  }],

  ['R05-H3 新模块只依赖 node: 内建（不碰数据库/创作内核/不启服务）', async () => {
    const src = fs.readFileSync(path.join(REPO, 'ai/http/respond.mjs'), 'utf8');
    const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    assert.deepEqual(imports, [], `不允许任何 import（只用全局 Buffer/setTimeout）；实际：${imports.join(',')}`);
    // 只检查**代码**：注释里提 "server.js 一万多行" 是在解释为什么抽这一域，
    // 把它当违规会让断言恒假（本会话第 5 次踩自指/注释陷阱）。
    const NL = String.fromCharCode(10);
    const code = src.split(NL).filter((l) => {
      const t = l.trim();
      return !(t.startsWith('*') || t.startsWith('/*') || t.startsWith('//'));
    }).join(NL);
    for (const bad of ['db.js', 'server.js', 'node:http', 'createServer', 'DatabaseSync', 'callAI']) {
      assert.ok(!code.includes(bad), `respond.mjs 的代码不应包含 ${bad}`);
    }
  }],

  ['R05-H4 sendJSON 契约不变：UTF-8 JSON + no-store，且**不带** CORS 通配', async () => {
    const res = fakeRes();
    H.sendJSON(res, 201, { a: 1, 中文: '值' });
    assert.equal(res.status, 201);
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined, '不得放开跨源读取');
    assert.deepEqual(JSON.parse(res.body), { a: 1, 中文: '值' });
  }],

  ['R05-H5 sendError：人话 + 机器可判 code 合并（附加字段不覆盖 error）', async () => {
    const res = fakeRes();
    H.sendError(res, 409, '该章已被改动', { code: 'EMPTY_OVERWRITE_BLOCKED', current: 7 });
    assert.equal(res.status, 409);
    const body = JSON.parse(res.body);
    assert.equal(body.error, '该章已被改动');
    assert.equal(body.code, 'EMPTY_OVERWRITE_BLOCKED');
    assert.equal(body.current, 7);
    // 没有 extra 时也要有 error
    const res2 = fakeRes();
    H.sendError(res2, 500);
    assert.equal(JSON.parse(res2.body).error, 'Internal error');
  }],

  ['R05-H6 readBody：正常 JSON / 空体 / 分块跨多字节字符都不坏', async () => {
    assert.deepEqual(await H.readBody(fakeReq({ chunks: ['{"a":1}'] })), { a: 1 });
    assert.deepEqual(await H.readBody(fakeReq({ chunks: [] })), {}, '空体解析成 {}');
    // 故意把「中文」拆到两个 chunk 的边界上
    const raw = Buffer.from(JSON.stringify({ t: '中文内容' }), 'utf8');
    const cut = raw.indexOf(Buffer.from('中', 'utf8')) + 1;
    const parts = [raw.subarray(0, cut), raw.subarray(cut)];
    assert.deepEqual(await H.readBody(fakeReq({ chunks: parts })), { t: '中文内容' });
  }],

  ['R05-H7 readBody：JSON 畸形 → INVALID_JSON；超限 → PAYLOAD_TOO_LARGE（两者必须可分）', async () => {
    await assert.rejects(H.readBody(fakeReq({ chunks: ['{不是 json'] })), (e) => e.code === 'INVALID_JSON');
    await assert.rejects(
      H.readBody(fakeReq({ chunks: ['x'.repeat(50)] }), { maxBytes: 10 }),
      (e) => e.code === 'PAYLOAD_TOO_LARGE',
    );
    // 声明超限（content-length）也必须先拒
    await assert.rejects(
      H.readBody(fakeReq({ declared: 999, chunks: [] }), { maxBytes: 10 }),
      (e) => e.code === 'PAYLOAD_TOO_LARGE',
    );
  }],

  ['R05-H8 readBodyOrError：413 与 400 分得清；只有"没读完请求体"的 413 才关闭连接', async () => {
    // drain 的空闲计时器是 unref 的（生产里由监听中的 socket 保活）；这里的假流没有别的
    // 活动句柄，所以**显式**保住事件循环，否则进程会在计时器触发前以 unsettled await 退出。
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      // ① 越限但请求体**已经读尽**（50 字节全到了）：连接是干净的，413 不应强制关闭。
      //    强制关闭会在客户端仍有挂起写时表现为连接重置（R2-02：B14b 的间歇失败）。
      const res1 = fakeRes();
      const r1 = await H.readBodyOrError(fakeReq({ chunks: ['y'.repeat(50)] }), res1, { maxBytes: 10 });
      assert.equal(r1.ok, false);
      assert.equal(res1.status, 413);
      assert.equal(res1.extraHeaders.Connection, undefined, '已读尽的 413 不应关闭连接');

      // ② 声明超限却不再发数据 → 空闲上限后放弃；请求体没读完，必须显式关闭（残留字节会让 413 发不回去）。
      const res2 = fakeRes();
      const r2 = await H.readBodyOrError(fakeOpenReq({ declared: 999 }), res2, { maxBytes: 10, drain: { idleMs: 20, maxMs: 200 } });
      assert.equal(r2.ok, false);
      assert.equal(res2.status, 413);
      assert.equal(res2.extraHeaders.Connection, 'close');

      // ③ 400 不需要关连接
      const res3 = fakeRes();
      const r3 = await H.readBodyOrError(fakeReq({ chunks: ['{坏'] }), res3);
      assert.equal(r3.ok, false);
      assert.equal(res3.status, 400);
      assert.equal(JSON.parse(res3.body).error, '请求体不是合法 JSON');
      assert.equal(res3.extraHeaders.Connection, undefined, '400 不需要关连接');
    } finally {
      clearTimeout(keepAlive);
    }
  }],

  ['R05-H9 常量是生产值（空闲 5s / 绝对 60s / 体上限 36MB / 丢弃预算 96MB）', async () => {
    assert.equal(H.MAX_BODY_BYTES, 36_000_000);
    assert.equal(H.MAX_DRAIN_BYTES, 96_000_000);
    // 这是"每收到数据就重置"的空闲阈值 + 绝对上限；不是固定总时限（旧 DRAIN_DEADLINE_MS 已移除，
    // 固定总时限会让仍在出数据的客户端提前收到 413 并被断连，见注释）。
    assert.equal(H.DRAIN_IDLE_MS, 5000);
    assert.equal(H.DRAIN_MAX_MS, 60_000);
  }],

  // P2-19（2026-12-09）：60s 这个"绝对上限"是本轮唯一被放宽的阈值（5s → 60s），原评审要求
  // 给出可复核的论证，而不是只留一个注释。论证落成不变式：丢弃预算 96MB 必须在绝对上限内
  // 跑完，等价于"至少 1.6MB/s 的吞吐"——本机/局域网上传远高于此，因此慢速客户端不会在上传
  // 途中被 413 打断（那正是 R2-02 要修的 ECONNRESET），同时对端也不会无限期占着连接。
  ['R05-H10 丢弃阈值自洽：96MB 丢弃预算 / 60s 绝对上限 = 1.6MB/s 最低吞吐（放宽有论证）', async () => {
    const throughput = H.MAX_DRAIN_BYTES / (H.DRAIN_MAX_MS / 1000);
    assert.ok(throughput >= 1.5 * 1024 * 1024,
      `绝对上限过紧：${(throughput / 1024 / 1024).toFixed(2)}MB/s < 1.5MB/s，大上传会在途中被打断`);
    assert.ok(H.DRAIN_MAX_MS > H.DRAIN_IDLE_MS,
      '绝对上限必须大于空闲阈值，否则空闲判定形同虚设');
    assert.ok(H.DRAIN_MAX_MS <= 120_000,
      '绝对上限不得超过 120s：本地工具没有理由占住一条连接两分钟');
  }],
]);
