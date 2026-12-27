/**
 * tests/nsdsh/module-boundaries.test.mjs —— 模块边界的**结构断言**（S03，零依赖、零计费）。
 *
 * S03 的验收项之一是：**单元测试 import 领域模块不会启动服务、也不会调用模型。**
 * 这条不能靠"我们小心"来保证，必须是结构事实，所以这里用三组断言把它钉住：
 *
 *   ① 【静态】`server/services/temporal-services.mjs` 的 import 图里**不得**出现
 *     `server.js` / `db.js` / 任何 HTTP 或网络模块；它只允许 import node 内置或什么都不 import。
 *   ② 【动态】在一个**干净的子进程**里 import 该模块，然后断言：
 *     · 进程没有因为 import 而挂住（有计时上限）；
 *     · 没有监听任何端口（检查 `process._getActiveHandles()` 里没有 Server）；
 *     · 没有打开过数据库文件（`NOVELSTUDIO_DATA_DIR` 指向的目录在 import 后仍为空）。
 *   ③ 【动态】用假 deps 调四个用例函数，断言它们**不发网络请求**、只与注入的 deps 交互
 *     （假 deps 记录调用次数；同时断言全局 fetch 未被调用）。
 *
 * 为什么坚持"子进程 + 真计时"而不是同进程断言：同进程里 `server.js` 早就被别的测试
 * import 过了，副作用已经被吃掉，再断言"没有副作用"就是假绿。子进程才是干净的观测点。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../../scripts/nsdsh/lib/gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SVC_REL = 'server/services/temporal-services.mjs';

function suite(name, cases) {
  let pass = 0;
  const failed = [];
  for (const [label, fn] of cases) {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') throw new Error('异步用例必须放进 suiteAsync()');
      pass += 1;
      console.log(`  ok   ${label}`);
    } catch (e) {
      failed.push([label, e]);
      console.log(`  FAIL ${label}: ${(e && e.message) || e}`);
    }
  }
  console.log(`[${name}] PASS ${pass} / FAIL ${failed.length}`);
  for (const [label, e] of failed) console.log(`---- ${label}\n${(e && e.stack) || e}`);
  if (failed.length) process.exitCode = 1;
  return { pass, failed: failed.length };
}

const readSvc = () => fs.readFileSync(path.join(REPO, SVC_REL), 'utf8');

/** 只统计导入后**新增**且不属于 stdio 的句柄（NS-047：stderr 句柄在导入前就存在，不得误判成新连接）。 */
function classifyAddedHandles(before, after, stdio = []) {
  const baseline = new Set(before || []);
  const stdioSet = new Set((stdio || []).filter(Boolean));
  const nameOf = (h) => (h && h.constructor && h.constructor.name) || '';
  const names = (after || [])
    .filter((h) => h && !baseline.has(h) && !stdioSet.has(h))
    .map(nameOf).filter(Boolean);
  return {
    servers: names.filter((n) => /Server/.test(n)),
    sockets: names.filter((n) => /Socket/.test(n)),
  };
}

await suiteAsync('nsdsh/module-boundaries', [
  // ── ① 静态：import 图里不得有服务/数据库/网络 ────────────────────────────────
  ['[静态] 服务模块不 import server.js / db.js / HTTP / 网络模块', () => {
    const src = readSvc();
    const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    const forbidden = imports.filter((s) => /(^|\/)(server\.js|db\.js)$/.test(s)
      || /node:(http|https|net|dgram|tls)$/.test(s)
      || /^(http|https|net|dgram|tls)$/.test(s));
    assert.deepEqual(forbidden, [], `服务模块不得 import 这些：${forbidden.join(', ')}`);
    // 允许的只有 node 内置（当前实现一个都不需要，但不断言"必须为空"以免过度约束）。
    for (const s of imports) {
      assert.ok(s.startsWith('node:') || s.startsWith('./') || s.startsWith('../'),
        `意外依赖：${s}`);
    }
  }],

  ['[静态] 服务模块不 import 时执行副作用（顶层不得有 new Server / listen / open / connect）', () => {
    const src = readSvc();
    assert.ok(!/createServer\s*\(/.test(src), '服务模块不得建 HTTP server');
    assert.ok(!/\.listen\s*\(/.test(src), '服务模块不得 listen');
    assert.ok(!/new\s+DatabaseSync\s*\(/.test(src), '服务模块不得自己打开数据库');
    assert.ok(!/from\s+['"]\.\.\/\.\.\/db\.js['"]/.test(src), '服务模块不得直接 import db.js');
    // 也不得在顶层 await 网络（顶层 await 会给"import 即产生副作用"留口子）。
    assert.ok(!/^\s*await\s/m.test(src), '服务模块不得有顶层 await');
  }],

  ['[静态] 接触数据库的唯一入口是 makeTemporalDeps（依赖注入）', () => {
    const src = readSvc();
    assert.match(src, /export function makeTemporalDeps\(\{ prepare, temporal \}\)/);
    // `prepare(` 只应出现在注入的 deps 构造里，不应存在模块级自己创建的语句。
    const prepareCalls = (src.match(/prepare\(/g) || []).length;
    assert.ok(prepareCalls >= 1, 'makeTemporalDeps 必须用注入的 prepare');
    assert.ok(!/const\s+prepare\s*=/.test(src), '不得在模块里自建 prepare');
  }],

  // ── ② 动态：干净子进程里 import，观察是否启动服务 / 打开数据库 ────────────────
  ['[动态] 干净子进程 import 服务模块：不监听端口、不打开数据库、不挂住', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nsdsh-boundary-'));
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // 子进程脚本：import 服务模块 → 比较导入前后的活动句柄差异（排除预先存在的 stdio 句柄）→
    // 检查有没有新增 Server/Socket → 检查数据目录是否仍为空。
    const probe = `
import fs from 'node:fs';
const stdio = new Set([process.stdin, process.stdout, process.stderr]
  .flatMap((s) => [s, s && s._handle]).filter(Boolean));
const active = () => (process._getActiveHandles ? process._getActiveHandles() : []).slice();
const before = active();
const t0 = Date.now();
const mod = await import(${JSON.stringify('file:///' + path.join(REPO, SVC_REL).replace(/\\/g, '/'))});
const ms = Date.now() - t0;
const nameOf = (h) => (h && h.constructor && h.constructor.name) || '';
const added = active().filter((h) => h && !before.includes(h) && !stdio.has(h))
  .map(nameOf).filter(Boolean);
const servers = added.filter((n) => /Server/.test(n));
const sockets = added.filter((n) => /Socket/.test(n));
const files = fs.readdirSync(${JSON.stringify(dataDir)});
console.log(JSON.stringify({ ms, servers, sockets, files, exports: Object.keys(mod).sort() }));
process.exit(0);
`;
    const r = runCommand([process.execPath, '--input-type=module', '-e', probe], {
      cwd: REPO,
      timeoutMs: 60000,
      env: { NOVELSTUDIO_DATA_DIR: dataDir, NOVELSTUDIO_OV_DISABLED: '1' },
    });
    try {
      assert.equal(r.status, 0, `探针子进程必须正常退出：exit=${r.status} ${(r.stderr || '').slice(0, 300)}`);
      const out = JSON.parse(String(r.stdout || '').trim().split('\n').pop());
      assert.deepEqual(out.servers, [], `import 服务模块不得让进程开始监听端口，实际 ${out.servers.join(',')}`);
      assert.deepEqual(out.sockets, [], `import 服务模块不得建立 socket，实际 ${out.sockets.join(',')}`);
      assert.deepEqual(out.files, [], `import 服务模块不得打开/写入数据目录，实际 ${out.files.join(',')}`);
      assert.ok(out.ms < 30000, `import 必须当场返回（不挂住），实际 ${out.ms}ms`);
      for (const name of ['confirmEvents', 'confirmProposalGroup', 'analyzeChapterUseCase', 'queryStoryState', 'makeTemporalDeps']) {
        assert.ok(out.exports.includes(name), `必须导出 ${name}，实际导出 ${out.exports.join(',')}`);
      }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 清理失败不掩盖断言 */ }
    }
  }],
]);

/** 异步用例版（`import()` 是异步的）；语义与 `suite` 相同。 */
async function suiteAsync(name, cases) {
  let pass = 0;
  const failed = [];
  for (const [label, fn] of cases) {
    try {
      await fn();
      pass += 1;
      console.log(`  ok   ${label}`);
    } catch (e) {
      failed.push([label, e]);
      console.log(`  FAIL ${label}: ${(e && e.message) || e}`);
    }
  }
  console.log(`[${name}] PASS ${pass} / FAIL ${failed.length}`);
  for (const [label, e] of failed) console.log(`---- ${label}\n${(e && e.stack) || e}`);
  if (failed.length) process.exitCode = 1;
  return { pass, failed: failed.length };
}

await suiteAsync('nsdsh/module-boundaries（异步：动态 import）', [
  // ── ③ 动态：用例函数只与注入的 deps 交互，不发网络 ────────────────────────────
  ['[动态] 四个用例只通过注入的 deps 工作；全程不调用 fetch', async () => {
    const { confirmEvents, confirmProposalGroup, analyzeChapterUseCase, queryStoryState } = await import('../../server/services/temporal-services.mjs');
    const calls = { workExists: 0, getChapter: 0, apply: 0, confirm: 0 };
    const deps = {
      prepare: () => ({ get: () => null }),
      workExists: () => { calls.workExists += 1; return true; },
      getChapter: (id) => { calls.getChapter += 1; return { id, work_id: 1, title: 't', summary: '', content: 'x' }; },
      temporal: {
        applyChapterEvents: (a) => { calls.apply += 1; return { ok: true, decision: 'valid', echo: a.workId }; },
        confirmBinding: (a) => { calls.confirm += 1; return { ok: true, decision: 'valid', echo: a.bindingId }; },
      },
    };
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (...a) => { fetchCalls += 1; return origFetch(...a); };
    try {
      const c1 = confirmEvents(deps, { workId: 1, chapterId: 7, events: [{ ops: [] }] });
      assert.equal(c1.ok, true);
      assert.equal(c1.result.echo, 1);
      const c2 = confirmProposalGroup(deps, { workId: 1, chapterId: 7, bindingId: 'b1' });
      assert.equal(c2.ok, true);
      assert.equal(c2.result.echo, 'b1');
      const c3 = analyzeChapterUseCase(deps, { workId: 1, chapterId: 7 });
      assert.equal(c3.ok, true);
      const c4 = queryStoryState(deps, { workId: 1, chapterId: 7 });
      assert.equal(c4.ok, true);
      assert.equal(calls.apply, 1, 'confirmEvents 必须恰好调一次内核');
      assert.equal(calls.confirm, 1, 'confirmProposalGroup 必须恰好调一次内核');
      assert.equal(fetchCalls, 0, '用例层不得发任何网络请求');
    } finally {
      globalThis.fetch = origFetch;
    }
  }],

  ['[动态] 用例层把"缺参/越权"裁决为结构化失败，且**不**触碰内核', async () => {
    const { confirmEvents, queryStoryState, resolveChapterScope } = await import('../../server/services/temporal-services.mjs');
    let kernelCalls = 0;
    const deps = {
      prepare: () => ({ get: () => null }),
      workExists: () => true,
      getChapter: () => ({ id: 7, work_id: 1 }),
      temporal: { applyChapterEvents: () => { kernelCalls += 1; return { ok: true }; }, confirmBinding: () => { kernelCalls += 1; return { ok: true }; } },
    };
    // 模型通道：403，且不得触发内核
    const model = confirmEvents(deps, { workId: 1, chapterId: 7, events: [{ ops: [] }], modelRequest: true });
    assert.equal(model.ok, false);
    assert.equal(model.status, 403);
    // 缺 work_id：400
    const noWork = queryStoryState(deps, {});
    assert.equal(noWork.status, 400);
    // 缺 events：400
    const noEvents = confirmEvents(deps, { workId: 1, chapterId: 7, events: [] });
    assert.equal(noEvents.status, 400);
    assert.match(noEvents.message, /events 不能为空/);
    // 章节不属于该作品：404
    const crossWork = resolveChapterScope({ workExists: () => true, getChapter: () => ({ id: 7, work_id: 2 }), prepare: () => ({ get: () => null }) }, { workId: 1, chapterId: 7 });
    assert.equal(crossWork.status, 404);
    assert.equal(kernelCalls, 0, '被裁决为失败的请求一律不得触碰内核');
  }],

  ['[动态] NS-047 导入前已有的 stderr 句柄不误报；受控回环新增连接仍被识别；清理后无残留', async () => {
    const server = net.createServer((socket) => socket.on('error', () => { /* 客户端销毁时忽略 RST */ }));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const connect = () => new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.on('error', () => { /* 关闭阶段忽略 RST */ }); resolve(s); });
      s.once('error', reject);
    });
    const sockets = [];
    try {
      const preExisting = await connect();
      const addedConn = await connect();
      sockets.push(preExisting, addedConn);
      const stdio = [process.stdin, process.stdout, process.stderr];
      // 预先存在的 stderr（可能是 Socket 句柄）与旧连接都在基线里 → 不算新增。
      const clean = classifyAddedHandles([process.stderr, preExisting], [process.stderr, preExisting, process.stdout], stdio);
      assert.deepEqual(clean.sockets, [], '导入前已有的 stderr/stdio 句柄不得判作新增网络连接');
      assert.deepEqual(clean.servers, []);
      // 受控回环连接是在基线之后新建的真实 Socket → 必须被识别为新增连接（反例能失败）。
      const detected = classifyAddedHandles([process.stderr, preExisting], [process.stderr, preExisting, addedConn], stdio);
      assert.equal(detected.sockets.length, 1, `基线之后新建的真实 Socket 必须被识别：${JSON.stringify(detected)}`);
      assert.equal(detected.sockets[0], 'Socket');
      // 清理：关闭受控连接与服务后不留下活动句柄。
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      sockets.length = 0;
      assert.equal(server.listening, false, '受控服务已关闭');
    } finally {
      for (const s of sockets) { try { s.destroy(); } catch (_) { /* 已关闭 */ } }
      try { if (server.listening) await new Promise((resolve) => server.close(resolve)); } catch (_) { /* 已关闭 */ }
    }
  }],
]);
