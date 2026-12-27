#!/usr/bin/env node
/**
 * 离线回归：NS-033（红线查回门禁有效集合核验）、NS-035（隔离启动器无 DEP0190/参数/清理）、
 * NS-045（Linux 凭据路径提示）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  effectiveRedlinesFromDb, compareRedlineSets, runVerifyRetrieval,
} from '../.p1-baseline/verify-retrieval.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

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

console.log('\n== NS-033 红线查回门禁：有效规则键集合与内容核验 ==');
function makeRedlineDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE writing_redlines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER,
    kind TEXT NOT NULL DEFAULT 'phrase',
    pattern TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    exceptions TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    catalog_key TEXT NOT NULL DEFAULT '',
    catalog_version TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT ''
  )`);
  return db;
}
function seedRedlines(db) {
  const ins = db.prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled, catalog_key) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // 1) 目录里同一 kind+pattern 的 sourced 行先插、legacy 行后插：legacy 必须胜出（与生产 listRedlines 一致）
  ins.run(null, 'word', '仿佛', 'sourced note', '[]', 1, 'zh_word_fangfu');
  ins.run(null, 'word', '仿佛', 'legacy note', '["例外甲"]', 1, 'legacy:word:仿佛');
  // 2) 自定义全局行（重复两次：同级后行覆盖，只保留一条有效）
  ins.run(null, 'phrase', '自定义一', '旧说明', '[]', 1, '');
  ins.run(null, 'phrase', '自定义一', '新说明', '["例外乙"," "]', 1, '');
  ins.run(null, 'phrase', '自定义二', '说明二', '[]', 1, '');
  // 3) 全局禁用行（不算有效，但计入原始行数诊断）
  ins.run(null, 'word', '全局禁用词', '不应出现', '[]', 0, '');
  // 4) 作品覆盖：覆盖一条全局、禁用一条全局
  ins.run(1, 'phrase', '自定义二', '作品覆盖说明', '["作品例外"]', 1, '');
  ins.run(1, 'phrase', '自定义一', '禁用说明', '[]', 0, '');
  // 5) 作品新增一条
  ins.run(1, 'regex', '作品新规则', '作品新增', '[]', 1, '');
  // 6) 作品禁用但全局没有的键：不产生有效项
  ins.run(1, 'word', '只存在于作品的禁用词', 'x', '[]', 0, '');
}
async function serveMock(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => srv.close(resolve)) };
}
async function captureRunVerify(argv) {
  const origLog = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const code = await runVerifyRetrieval(argv);
    return { code, out: lines.join('\n') };
  } finally {
    console.log = origLog;
  }
}

const rlDb = makeRedlineDb();
seedRedlines(rlDb);
const eff = effectiveRedlinesFromDb(rlDb, 1);

await check('NS-033 独立有效集合：原始行数作诊断保留；legacy 优先/作品覆盖/禁用语义正确', async () => {
  assert.equal(eff.rawRows, 10, `原始行数诊断应为 10，实际 ${eff.rawRows}`);
  assert.equal(eff.rawGlobal, 6, '全局原始行（含禁用/重复）');
  assert.equal(eff.rawWork, 4, '作品原始行');
  // 有效键：word:仿佛（legacy 胜出）、phrase:自定义二（作品覆盖）、regex:作品新规则（作品新增）= 3 个；
  // phrase:自定义一 被作品禁用行删除；全局禁用词/仅作品禁用词 不生效。
  assert.equal(eff.expected.size, 3, `有效键应为 3 个：${[...eff.expected.keys()].join('、')}`);
  assert.deepEqual([...eff.expected.keys()].sort(), ['phrase:自定义二', 'regex:作品新规则', 'word:仿佛'].sort());
  const fangfu = eff.expected.get('word:仿佛');
  assert.equal(fangfu.note, 'legacy note', 'legacy 行必须赢过 sourced 行');
  assert.equal(fangfu.catalog_key, 'legacy:word:仿佛');
  assert.deepEqual(fangfu.exceptions, ['例外甲']);
  const custom2 = eff.expected.get('phrase:自定义二');
  assert.equal(custom2.note, '作品覆盖说明', '作品级覆盖必须生效');
  assert.deepEqual(custom2.exceptions, ['作品例外']);
  assert.equal(eff.expected.has('phrase:自定义一'), false, '作品禁用行删除同名全局项');
  assert.equal(eff.expected.has('word:全局禁用词'), false, '全局禁用行不进入有效集合');
});

function responseFromExpected(effInfo) {
  let id = 1;
  return [...effInfo.expected.values()].map((e) => ({
    id: id++, work_id: null, kind: e.kind, pattern: e.pattern, note: e.note,
    exceptions: e.exceptions, enabled: e.enabled, catalog_key: e.catalog_key,
  }));
}

await check('NS-033 有效集合与内容一致时通过；少一条/换一条/错一条内容/重复替代均失败', async () => {
  const good = responseFromExpected(eff);
  assert.equal(compareRedlineSets(eff, good).ok, true, '键集合与内容逐条一致应通过');

  const less = good.slice(1);
  const cLess = compareRedlineSets(eff, less);
  assert.equal(cLess.ok, false, '少一条必须失败');
  assert.equal(cLess.missing.length, 1);

  const swapped = good.map((r) => ({ ...r }));
  swapped[0] = { ...swapped[0], kind: 'phrase', pattern: '被换掉的规则' };
  const cSwap = compareRedlineSets(eff, swapped);
  assert.equal(cSwap.ok, false, '换一条（键变了）必须失败');
  assert.equal(cSwap.missing.length + cSwap.extra.length, 2);

  const wrongNote = good.map((r, i) => (i === 0 ? { ...r, note: `${r.note}-错` } : r));
  const cNote = compareRedlineSets(eff, wrongNote);
  assert.equal(cNote.ok, false, '错 note 必须失败');
  assert.ok(cNote.mismatched.some((m) => m.fields.includes('note')));

  const wrongExc = good.map((r, i) => (i === 0 ? { ...r, exceptions: ['错例外'] } : r));
  const cExc = compareRedlineSets(eff, wrongExc);
  assert.equal(cExc.ok, false, '错 exceptions 必须失败');
  assert.ok(cExc.mismatched.some((m) => m.fields.includes('exceptions')));

  const wrongCat = good.map((r, i) => (i === 0 ? { ...r, catalog_key: 'wrong-key' } : r));
  const cCat = compareRedlineSets(eff, wrongCat);
  assert.equal(cCat.ok, false, '错 catalog_key 必须失败');
  assert.ok(cCat.mismatched.some((m) => m.fields.includes('catalog_key')));

  const wrongEnabled = good.map((r, i) => (i === 0 ? { ...r, enabled: 0 } : r));
  assert.equal(compareRedlineSets(eff, wrongEnabled).ok, false, '错 enabled 必须失败');

  // 重复替代反例：条数不变、键数少一个——把 missing 项替换成另一条重复项
  const dupReplace = good.slice(0, -1).concat([{ ...good[0] }]);
  const cDup = compareRedlineSets(eff, dupReplace);
  assert.equal(cDup.ok, false, '重复替代（等量替换）必须失败');
  assert.equal(cDup.duplicates.length, 1, '必须检出重复键');
  assert.equal(cDup.missing.length, 1, '必须检出缺失键');

  // 覆盖错误反例：响应把作品覆盖忽略（用全局旧值）
  const ignoredOverride = good.map((r) => (r.pattern === '自定义二' ? { ...r, note: '旧说明' } : r));
  assert.equal(compareRedlineSets(eff, ignoredOverride).ok, false, '错误覆盖（忽略作品覆盖）必须失败');
});

await check('NS-033 端到端 runVerifyRetrieval：正常 0；漏项/错值/重复替代返回 1，并报告原始行与有效键', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-redline-gate-'));
  const dbPath = path.join(dir, 'novel.db');
  const disk = new DatabaseSync(dbPath);
  disk.exec(`CREATE TABLE writing_redlines (
    id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, kind TEXT NOT NULL DEFAULT 'phrase',
    pattern TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', exceptions TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1, catalog_key TEXT NOT NULL DEFAULT '',
    catalog_version TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT ''
  )`);
  const ins = disk.prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled, catalog_key) VALUES (?, ?, ?, ?, ?, ?, ?)');
  ins.run(null, 'word', '仿佛', 'legacy note', '["例外甲"]', 1, 'legacy:word:仿佛');
  ins.run(null, 'word', '仿佛', 'sourced note', '[]', 1, 'zh_word_fangfu'); // legacy 胜出
  ins.run(null, 'phrase', '自定义一', '说明一', '[]', 1, '');
  ins.run(null, 'phrase', '自定义一', '说明一', '[]', 1, ''); // 重复行 → 去重
  ins.run(1, 'phrase', '自定义二', '作品覆盖', '[]', 1, '');
  ins.run(null, 'phrase', '被作品禁用', '全局', '[]', 1, '');
  ins.run(1, 'phrase', '被作品禁用', '禁用', '[]', 0, '');
  const expectedInfo = effectiveRedlinesFromDb(disk, 1);
  disk.close();
  assert.equal(expectedInfo.rawRows, 7);
  assert.equal(expectedInfo.expected.size, 3, '有效键：word:仿佛 / phrase:自定义一 / phrase:自定义二');

  let mode = 'good';
  const goodRows = responseFromExpected(expectedInfo);
  let tampered = goodRows;
  if (mode === 'good') tampered = goodRows;
  const mock = await serveMock((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/novel/context') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        assembled: '', context_stats: { budget: 100 },
        context_manifest: [{ id: 'redlines', label: '写作红线', kind: 'list', dropped: 50, emitted: 10 }],
      }));
      return;
    }
    if (url.pathname === '/api/novel/redlines') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ work_id: 1, redlines: tampered }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  try {
    const okRun = await captureRunVerify([mock.base, dbPath, '1', '1']);
    assert.equal(okRun.code, 0, `正常样本必须通过：\n${okRun.out}`);
    assert.match(okRun.out, /原始行 7（全局 5 \+ 作品 2）/, '必须报告原始行数诊断');
    assert.match(okRun.out, /有效键 3/, '必须报告有效键数量');
    assert.ok(okRun.out.includes('可取回'), '结果应标记可取回');

    // 漏项
    tampered = goodRows.slice(1);
    const missingRun = await captureRunVerify([mock.base, dbPath, '1', '1']);
    assert.equal(missingRun.code, 1, '漏一条有效键必须失败');
    assert.match(missingRun.out, /缺失 1/);

    // 错值
    tampered = goodRows.map((r) => (r.kind === 'word' ? { ...r, note: '被篡改的说明' } : r));
    const wrongRun = await captureRunVerify([mock.base, dbPath, '1', '1']);
    assert.equal(wrongRun.code, 1, '有效规则内容错误必须失败');
    assert.match(wrongRun.out, /错值 1/);

    // 重复替代（条数不变）
    tampered = goodRows.slice(0, -1).concat([{ ...goodRows[0] }]);
    const dupRun = await captureRunVerify([mock.base, dbPath, '1', '1']);
    assert.equal(dupRun.code, 1, '重复替代必须失败');
    assert.match(dupRun.out, /重复 1/);
    assert.match(dupRun.out, /缺失 1/);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log('\n== NS-035 Windows 隔离启动器：原生 node 参数数组无 DEP0190 ==');
await check('NS-035 node 直接参数数组：无 DEP0190、参数逐个不变、退出码准确、env/出口/清理保持', async () => {
  const port = await freePort();
  const dataDir = path.join(os.tmpdir(), `ns-ci-run-${process.pid}-${Date.now()}`);
  const childCode = "console.log(JSON.stringify({argv: process.argv.slice(1), data: process.env.NOVELSTUDIO_DATA_DIR, port: process.env.PORT, smoke: process.env.SMOKE_TARGET_BASE, ov: process.env.NOVELSTUDIO_OV_DISABLED, nodeOptions: process.env.NODE_OPTIONS || ''})); process.exit(7);";
  const args = [
    path.join(REPO, 'scripts/ci-isolated-run.mjs'),
    '--port', String(port), '--data', dataDir, '--egress-guard', '--',
    process.execPath, '-e', childCode, '含 空格 的参数', '--flag', '中文参数',
  ];
  const r = spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', timeout: 90000, windowsHide: true });
  try {
    assert.equal(r.status, 7, `退出码应原样透传 7，实际 ${r.status}\nstderr=${String(r.stderr || '').slice(-1500)}`);
    assert.ok(!/DEP0190/.test(String(r.stderr || '')), `stderr 不得出现 DEP0190：${String(r.stderr || '').slice(0, 500)}`);
    const jsonLine = String(r.stdout || '').split('\n').map((s) => s.trim()).filter((s) => s.startsWith('{')).pop();
    assert.ok(jsonLine, `未找到子进程输出：${String(r.stdout || '').slice(-500)}`);
    const info = JSON.parse(jsonLine);
    assert.deepEqual(info.argv, ['含 空格 的参数', '--flag', '中文参数'], '参数必须逐个原样传递（不能被空格拆分/改写）');
    assert.equal(path.resolve(String(info.data)), path.resolve(dataDir), '隔离数据目录必须传给子进程');
    assert.equal(String(info.port), String(port), '端口必须传给子进程');
    assert.equal(info.smoke, `http://127.0.0.1:${port}`, 'SMOKE_TARGET_BASE 指向本次隔离实例');
    assert.equal(info.ov, '1', 'NOVELSTUDIO_OV_DISABLED=1 必须传给子进程');
    assert.ok(/sandbox[\\/]install\.mjs/.test(info.nodeOptions) || /sandbox\/install\.mjs/.test(info.nodeOptions),
      `出口沙箱 --import 预加载必须传给子进程：${info.nodeOptions}`);
    assert.ok(String(info.nodeOptions).includes('--import='), 'NODE_OPTIONS 含 --import=');

    // 退出后释放测试端口（实例已关闭）：短轮询直到连接失败 / 端口可再次绑定
    const base = `http://127.0.0.1:${port}`;
    let freed = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 4000 && !freed) {
      try {
        const resp = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
        if (!resp.ok) freed = true;
      } catch { freed = true; }
      if (!freed) await new Promise((res) => setTimeout(res, 200));
    }
    assert.ok(freed, `隔离启动器退出后测试端口 ${port} 仍可访问，实例未清理`);
  } finally {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录清理尽力 */ }
  }
});

console.log('\n== NS-045 harness.js 凭据路径提示 ==');
await check('NS-045 认证错误提示使用 dshCredentialFilePath(home)，与查找路径一致且不泄露凭据值', async () => {
  const { dshCredentialFilePath, harnessFailureMessage } = await import('../harness.js');
  const home = path.join(os.tmpdir(), 'dsh home 空格', '.dsh-novel');
  const expectedPath = dshCredentialFilePath(home);
  assert.equal(expectedPath, path.join(home, '.credentials.yaml'));
  const authStderr = 'dsh: AUTH: Authentication Fails, Your api key: ****3bce is invalid (request_id: abc)\n';
  const msg = harnessFailureMessage(authStderr, 1, REPO, home);
  assert.ok(msg.includes(expectedPath), `提示路径必须与实际查找路径一致（${expectedPath}）：${msg}`);
  assert.ok(msg.includes('DEEPSEEK_API_KEY'));
  assert.ok(!/sk-[A-Za-z0-9]/.test(msg), '不得显示原始凭据值');
  const noAuth = harnessFailureMessage('Rate limit reached for model\n', 1, REPO, home);
  assert.ok(!noAuth.includes('.credentials.yaml'), '非认证错误不得套用凭据路径指引');

  const src = fs.readFileSync(path.join(REPO, 'harness.js'), 'utf8');
  assert.ok(!src.includes('${home}\\\\.credentials.yaml'),
    '认证提示分支不得硬编码 Windows 反斜杠拼接（Linux 会给出错误路径）');
  assert.ok(src.includes('${dshCredentialFilePath(home)} 里的 DEEPSEEK_API_KEY'),
    '认证提示分支必须调用 dshCredentialFilePath(home)');
});

try { rlDb.close(); } catch { /* 已关闭 */ }
const failed = results.filter((r) => !r.ok);
console.log(`\n[test-review-format-gates] PASS ${results.length - failed.length} / FAIL ${failed.length} / TOTAL ${results.length}`);
for (const f of failed) console.log(`---- ${f.name}\n${(f.error && f.error.stack) || f.error}`);
process.exitCode = failed.length ? 1 : 0;
