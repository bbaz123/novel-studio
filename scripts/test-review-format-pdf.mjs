#!/usr/bin/env node
/**
 * 离线回归：NS-029 PDF 导出（等待 Edge 启动器退出后文件出现并稳定、诊断分类、资源清理、真机产物校验）。
 *
 * 使用本地合成书；真机分支只调用本机 Edge 无头打印，不联网、不调用模型。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportAllFormats } from '../ai/one-click-book/export/index.mjs';
import { buildPrintHtml, renderPdf, findEdge, isPdfUnavailableError } from '../ai/one-click-book/export/pdf.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-review-pdf-'));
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
function withEnv(patch, fn) {
  const prev = {};
  for (const k of Object.keys(patch)) prev[k] = process.env[k];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}
const profilesNow = () => new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('ocb-edge-profile-')));
const leftoverInputs = (dir) => fs.readdirSync(dir).filter((f) => /\.(html|pdf)$/.test(f));

assert.equal(typeof buildPrintHtml, 'function');
assert.equal(typeof renderPdf, 'function');
assert.equal(typeof isPdfUnavailableError, 'function');

try {
  await check('NS-029 启动器先退出、渲染进程稍后写出文件 → 等待并成功返回；资源清理', async () => {
    const dir = path.join(ROOT, 'late-file');
    fs.mkdirSync(dir, { recursive: true });
    const beforeProfiles = profilesNow();
    let createdProfile = '';
    const prevEdge = process.env.NOVELSTUDIO_EDGE_PATH;
    process.env.NOVELSTUDIO_EDGE_PATH = process.execPath; // findEdge 只要求文件存在
    try {
      const started = Date.now();
      let out = null;
      withEnv({ NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '8000' }, () => {
        out = renderPdf({
          html: buildPrintHtml({ title: '合成书', chapters: [{ title: '一章', text: '中文正文。' }] }),
          workDir: dir,
          title: '合成书',
          spawn: (edge, args) => {
            const pdfArg = args.find((a) => String(a).startsWith('--print-to-pdf='));
            const profArg = args.find((a) => String(a).startsWith('--user-data-dir='));
            createdProfile = String(profArg).slice('--user-data-dir='.length);
            const pdfPath = String(pdfArg).slice('--print-to-pdf='.length);
            // 模拟 Edge：启动器立刻退出，渲染子进程 ~450ms 后才把 PDF 写出。
            const script = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(pdfPath)}, Buffer.from('%PDF-1.4\\n% synthetic\\n')), 450)`;
            const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
            return { status: 0, signal: null, error: null };
          },
        });
      });
      const elapsed = Date.now() - started;
      assert.ok(out && Buffer.isBuffer(out.buffer), '必须返回 PDF Buffer');
      assert.equal(out.buffer.subarray(0, 5).toString('latin1'), '%PDF-', 'PDF 头正确');
      assert.ok(elapsed >= 400, `必须真的等待文件出现（实际 ${elapsed}ms）`);
      assert.ok(elapsed < 7000, `应在总超时内完成（实际 ${elapsed}ms）`);
      assert.ok(createdProfile, '假 Edge 收到 --user-data-dir');
      assert.equal(fs.existsSync(createdProfile), false, '本次 profile 目录必须清理');
      assert.deepEqual(leftoverInputs(dir), [], 'HTML/PDF 临时文件必须清理');
      const leaked = [...profilesNow()].filter((n) => !beforeProfiles.has(n));
      assert.deepEqual(leaked, [], `不得遗留 profile：${leaked.join(',')}`);
    } finally {
      if (prevEdge === undefined) delete process.env.NOVELSTUDIO_EDGE_PATH; else process.env.NOVELSTUDIO_EDGE_PATH = prevEdge;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('NS-029 启动器退出但不产出文件 → 等待窗口后 PDF_RENDER_FAILED，资源清理', async () => {
    const dir = path.join(ROOT, 'no-file');
    fs.mkdirSync(dir, { recursive: true });
    const beforeProfiles = profilesNow();
    let createdProfile = '';
    withEnv({ NOVELSTUDIO_EDGE_PATH: process.execPath, NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '5000' }, () => {
      const started = Date.now();
      let err = null;
      try {
        renderPdf({
          html: '<p>x</p>', workDir: dir, title: 't',
          spawn: (edge, args) => {
            const profArg = args.find((a) => String(a).startsWith('--user-data-dir='));
            createdProfile = String(profArg).slice('--user-data-dir='.length);
            fs.mkdirSync(createdProfile, { recursive: true });
            return { status: 3, signal: null, error: null };
          },
        });
      } catch (e) { err = e; }
      const elapsed = Date.now() - started;
      assert.ok(err, '无产物必须抛错');
      assert.equal(err.code, 'PDF_RENDER_FAILED', `错误码：${err.code}`);
      assert.match(err.message, /Edge 已退出/, '诊断应说明 Edge 已退出');
      assert.match(err.message, /没有产出 PDF/, '诊断应说明无产物');
      assert.ok(elapsed >= 4300 && elapsed <= 7500, `等待到总超时再判定（实际 ${elapsed}ms）`);
      assert.ok(isPdfUnavailableError(err), '应属于 PDF 可降级错误');
    });
    assert.equal(fs.existsSync(createdProfile), false, '本次 profile 目录必须清理');
    assert.deepEqual(leftoverInputs(dir), [], 'HTML/PDF 临时文件必须清理');
    const leaked = [...profilesNow()].filter((n) => !beforeProfiles.has(n));
    assert.deepEqual(leaked, [], `不得遗留 profile：${leaked.join(',')}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('NS-029 坏文件 → PDF_INVALID；超时 → PDF_RENDER_TIMEOUT；启动失败 → PDF_RENDER_FAILED', async () => {
    const dir = path.join(ROOT, 'bad-timeout');
    fs.mkdirSync(dir, { recursive: true });
    const beforeProfiles = profilesNow();
    withEnv({ NOVELSTUDIO_EDGE_PATH: process.execPath, NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '8000' }, () => {
      // 坏文件
      let badErr = null;
      try {
        renderPdf({
          html: '<p>x</p>', workDir: dir, title: 't',
          spawn: (edge, args) => {
            const pdfPath = String(args.find((a) => String(a).startsWith('--print-to-pdf='))).slice('--print-to-pdf='.length);
            fs.writeFileSync(pdfPath, 'NOT A PDF');
            return { status: 0, signal: null, error: null };
          },
        });
      } catch (e) { badErr = e; }
      assert.equal(badErr?.code, 'PDF_INVALID', `坏文件应 PDF_INVALID，实际 ${badErr?.code}`);

      // 进程超时（spawn ETIMEDOUT）
      let timeoutErr = null;
      try {
        renderPdf({
          html: '<p>x</p>', workDir: dir, title: 't',
          spawn: () => ({ status: null, signal: 'SIGKILL', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) }),
        });
      } catch (e) { timeoutErr = e; }
      assert.equal(timeoutErr?.code, 'PDF_RENDER_TIMEOUT', `超时应 PDF_RENDER_TIMEOUT，实际 ${timeoutErr?.code}`);
      assert.match(String(timeoutErr?.message), /超过 8000ms/, '超时诊断含上限');

      // 启动失败（spawn EACCES）
      let startErr = null;
      try {
        renderPdf({
          html: '<p>x</p>', workDir: dir, title: 't',
          spawn: () => ({ status: null, signal: null, error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }) }),
        });
      } catch (e) { startErr = e; }
      assert.equal(startErr?.code, 'PDF_RENDER_FAILED', `启动失败应 PDF_RENDER_FAILED，实际 ${startErr?.code}`);
      assert.match(String(startErr?.message), /Edge 启动失败/, '启动失败诊断');
      assert.ok(!/ETIMEDOUT/.test(String(startErr?.message)), '启动失败不得误标成超时');
    });
    assert.deepEqual(leftoverInputs(dir), [], 'HTML/PDF 临时文件必须清理');
    const leaked = [...profilesNow()].filter((n) => !beforeProfiles.has(n));
    assert.deepEqual(leaked, [], `不得遗留 profile：${leaked.join(',')}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('NS-029 无浏览器/被禁用 → 明确降级为 unsupported，docx/epub 仍完整产出', async () => {
    const dir = path.join(ROOT, 'no-edge');
    fs.mkdirSync(dir, { recursive: true });
    withEnv({ NOVELSTUDIO_DISABLE_PDF: '1' }, () => {
      const r = exportAllFormats({ bookDir: dir, title: '合成书', chapters: [{ title: '一章', text: '中文正文。' }] });
      const kinds = r.formats.map((f) => f.kind).sort();
      assert.deepEqual(kinds, ['docx', 'epub'], 'docx/epub 必出');
      const unsupported = r.unsupported.find((u) => u.kind === 'pdf');
      assert.ok(unsupported, 'pdf 必须进 unsupported');
      assert.equal(unsupported.reason, 'EDGE_NOT_FOUND', '无浏览器/禁用映射为 EDGE_NOT_FOUND');
      assert.ok(String(unsupported.detail || '').length > 0, '必须带 detail');
      assert.equal(fs.existsSync(path.join(dir, 'export/book.pdf')), false, '不得留下空 PDF');
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('NS-029 真机 Edge 产品入口：清单/哈希/页数与中文可读内容正确（本机无 Edge 时跳过）', async () => {
    if (!findEdge()) {
      console.log('       （本机未找到 Edge：真机分支跳过，降级行为已由上面的用例覆盖）');
      return;
    }
    const dir = path.join(ROOT, 'real-edge');
    fs.mkdirSync(dir, { recursive: true });
    const beforeProfiles = profilesNow();
    const chapters = [
      { title: '归航', text: '第一段归航中文。\n第二段归航中文。' },
      { title: '灯塔', text: '第一段灯塔中文。' },
      { title: '消失', text: '第一段消失中文。' },
    ];
    const started = Date.now();
    const r = withEnv({ NOVELSTUDIO_DISABLE_PDF: undefined, NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '45000' }, () =>
      exportAllFormats({ bookDir: dir, title: '观潮 & 灯塔', chapters }));
    const elapsed = Date.now() - started;
    const unsupported = r.unsupported.find((u) => u.kind === 'pdf');
    const pdfRec = r.formats.find((f) => f.kind === 'pdf');
    if (!pdfRec) {
      assert.ok(unsupported, '没有 PDF 时必须如实登记 unsupported');
      throw new Error(`真机 Edge 未产出 PDF：${unsupported.reason} ${unsupported.detail}（${elapsed}ms）`);
    }
    assert.equal(unsupported, undefined, 'PDF 成功时不应再进 unsupported');
    assert.deepEqual(r.formats.map((f) => f.kind).sort(), ['docx', 'epub', 'pdf']);
    // 清单、字节数与磁盘 SHA-256 一致
    for (const f of r.formats) {
      const abs = path.join(dir, f.path);
      assert.ok(fs.existsSync(abs), `产物存在：${f.path}`);
      const buf = fs.readFileSync(abs);
      assert.equal(buf.length, f.bytes, `${f.kind} bytes 与清单一致`);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(sha, f.sha256, `${f.kind} sha256 与清单一致`);
    }
    const pdfBuf = fs.readFileSync(path.join(dir, pdfRec.path));
    assert.equal(pdfBuf.subarray(0, 5).toString('latin1'), '%PDF-', 'PDF 文件头');
    assert.ok(pdfBuf.length > 2000, `PDF 体积应合理（实际 ${pdfBuf.length} B）`);
    assert.deepEqual(leftoverInputs(path.join(dir, '.job/pdf-work')), [], '渲染输入/输出临时文件必须清理');
    const leaked = [...profilesNow()].filter((n) => !beforeProfiles.has(n));
    assert.deepEqual(leaked, [], `不得遗留 Edge profile：${leaked.join(',')}`);

    // 页数与中文可读内容：优先用本机 PyMuPDF 读取（本机没有时只保留头部/哈希校验并标注）
    const py = spawnSync('python', ['-c',
      'import sys, json\n'
      + 'try:\n    import pymupdf\nexcept Exception as e:\n    print(json.dumps({"available": False, "error": str(e)})); sys.exit(0)\n'
      + 'doc = pymupdf.open(sys.argv[1])\n'
      + 'text = "".join(p.get_text() for p in doc)\n'
      + 'print(json.dumps({"available": True, "pages": doc.page_count, "text": text}, ensure_ascii=False))\n'
      + 'doc.close()\n', path.join(dir, pdfRec.path)], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    if (py.status === 0 && py.stdout) {
      let info = null;
      try { info = JSON.parse(py.stdout.trim().split('\n').pop()); } catch { info = null; }
      if (info && info.available) {
        assert.ok(info.pages >= chapters.length, `页数应覆盖每章（实际 ${info.pages} 页）`);
        const text = String(info.text || '');
        for (const marker of ['观潮', '灯塔', '归航', '第一段归航中文', '第二段归航中文', '第一段灯塔中文', '第一段消失中文']) {
          assert.ok(text.includes(marker), `PDF 可读内容应包含「${marker}」：${JSON.stringify(text.slice(0, 120))}`);
        }
      } else {
        console.log('       （本机无 PyMuPDF：跳过页数/文本提取，仅验证 PDF 头/哈希/字节数）');
      }
    } else {
      console.log('       （本机 python 不可用：跳过页数/文本提取，仅验证 PDF 头/哈希/字节数）');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows 句柄延迟时留给系统临时目录 */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n[test-review-format-pdf] PASS ${results.length - failed.length} / FAIL ${failed.length} / TOTAL ${results.length}`);
for (const f of failed) console.log(`---- ${f.name}\n${(f.error && f.error.stack) || f.error}`);
process.exitCode = failed.length ? 1 : 0;
