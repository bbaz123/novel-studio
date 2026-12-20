#!/usr/bin/env node
/**
 * scripts/test-redline-scan.mjs —— T15 红线目录接入与扫描迁移离线验收（零模型、零计费）。
 *
 * 覆盖：
 *   A. 目录（ai/editing/redline-catalog.mjs）：legacy 28 + G6 sourced 130 = 158；key/来源/格式解析；
 *      legacy 文案原样；同 kind+pattern 冲突时 legacy 优先；format 校验与短标签；
 *   B. 新库隔离实例：seed 全部目录规则（158 行带 catalog_key/catalog_version）；
 *      GET /api/novel/redlines 来源字段（catalog_key/sourced/source_refs/sources）；
 *      /api/novel/scan：legacy / sourced / format 命中与 sourced 标志、旧字段兼容、exceptions（含 format sample）；
 *      /api/novel/ai_flavor 兼容；format 保存校验（合法接受 / 未知拒绝）；
 *      renderStyleContract（/api/ai_context.style_contract）：legacy 逐行+note 不变、sourced 分组紧凑、
 *      长度 ≤ 3900（正常与长正向风格两种）、全部 sourced pattern/label 不丢；
 *      重启不重复 seed；作者清空全局默认后重启不复活；
 *   C. 旧库升级：模拟 pre-T15 旧库（无 catalog 列、seeded=1、无 catalog_version；作者已删一个旧默认、
 *      关掉一个旧默认、新增自定义全局行、有作品级覆盖行、有作品级禁用）→ 启动后只追加 sourced 新条目，
 *      不恢复已删旧默认、不重新启用已关闭项、不覆盖自定义/作品级覆盖、不重复插入；
 *      再次重启数量不变。
 *
 * 用法：node scripts/test-redline-scan.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-redline-scan-'));
const MAIN_DIR = path.join(ROOT, 'main');
const UPGRADE_DIR = path.join(ROOT, 'upgrade');
const TMPDIR = path.join(ROOT, 'tmp');
for (const d of [MAIN_DIR, UPGRADE_DIR, TMPDIR]) fs.mkdirSync(d, { recursive: true });

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const catalogMod = await import('../ai/editing/redline-catalog.mjs');
const g6 = await import('../ai/editing/ai-flavor-redlines.mjs');
const regexSafety = await import('../ai/editing/regex-safety.mjs');
const {
  REDLINE_CATALOG_VERSION, LEGACY_DEFAULT_REDLINES, REDLINE_CATALOG,
  catalogEntryFor, sourceDetailsOf, provenanceOf, isValidFormatPattern, KNOWN_FORMAT_IDS,
  formatDisplayLabel, corpusStats, legacyEntryFor, provenanceOf: provenance,
} = catalogMod;
const V = REDLINE_CATALOG_VERSION;
const sourcedAll = REDLINE_CATALOG.filter((e) => e.sourced);
const legacyAll = LEGACY_DEFAULT_REDLINES;
const overlapKeys = new Set(legacyAll.map((e) => `${e.kind}:${e.pattern}`));
const sourcedNonOverlap = sourcedAll.filter((e) => !overlapKeys.has(`${e.kind}:${e.pattern}`));

// ════════════════════════════════════════════════════════════════════════════
// A. 目录纯函数
// ════════════════════════════════════════════════════════════════════════════
console.log('【A. 版本化红线目录】');
try {
  const stats = corpusStats();
  ok('A1 目录版本与 G6 对齐、总数 28 + 130 = 158',
    V === g6.AI_FLAVOR_REDLINE_VERSION && V.length > 0 && stats.legacy_total === 28 && stats.sourced_total === 130 && stats.catalog_total === 158,
    JSON.stringify(stats));
  ok('A2 每条目录项字段齐全（key/kind/pattern/note/exceptions/source_refs/sourced/introduced_in）',
    REDLINE_CATALOG.every((e) => typeof e.key === 'string' && e.key && ['word', 'phrase', 'regex', 'format'].includes(e.kind)
      && typeof e.pattern === 'string' && e.pattern.length > 0 && typeof e.note === 'string'
      && Array.isArray(e.exceptions) && Array.isArray(e.source_refs)
      && typeof e.sourced === 'boolean' && typeof e.introduced_in === 'string' && e.introduced_in.length > 0));
  ok('A3 legacy key 稳定为 legacy:<kind>:<pattern>，sourced=false，无 source_refs',
    legacyAll.every((e) => e.key === `legacy:${e.kind}:${e.pattern}` && e.sourced === false && e.source_refs.length === 0 && e.introduced_in === 'legacy'));
  ok('A4 legacy 文案原样保留（抽查 仿佛/嘴角勾起一抹/regex 豁免说明）',
    legacyAll.find((e) => e.pattern === '仿佛')?.note === '比喻万能引子，一个段落内至多一次'
    && legacyAll.find((e) => e.pattern === '嘴角勾起一抹')?.note === '笑容模板句'
    && legacyAll.find((e) => e.kind === 'regex' && e.pattern === '浑身一震')?.note === '“X 浑身一震”型反应模板');
  ok('A5 sourced 条目 key/来源与 G6 一致、sourced=true',
    sourcedAll.length === g6.SOURCED_AI_FLAVOR_REDLINES.length
    && sourcedAll.every((e, i) => e.key === g6.SOURCED_AI_FLAVOR_REDLINES[i].key && e.sourced === true
      && JSON.stringify(e.source_refs) === JSON.stringify(g6.SOURCED_AI_FLAVOR_REDLINES[i].source_refs)
      && e.introduced_in === (g6.SOURCED_AI_FLAVOR_REDLINES[i].introduced_in || V)));
  ok('A6 format 规则 8 条，pattern 均形如 format:<id> 且可被校验', sourcedAll.filter((e) => e.kind === 'format').length === 8
    && sourcedAll.filter((e) => e.kind === 'format').every((e) => /^format:[a-z0-9-]+$/.test(e.pattern) && isValidFormatPattern(e.pattern)));
  ok('A7 同 kind+pattern 冲突时 catalogEntryFor 默认 legacy 优先；显式 sourced key 可取 sourced',
    catalogEntryFor('word', '仿佛')?.key === 'legacy:word:仿佛' && catalogEntryFor('word', '仿佛')?.sourced === false
    && catalogEntryFor('word', '仿佛', 'zh_word_fangfu')?.sourced === true
    && legacyEntryFor('word', '仿佛')?.key === 'legacy:word:仿佛');
  ok('A8 非目录的自定义规则 catalogEntryFor 返回 null', catalogEntryFor('word', '某作者自造词') === null && catalogEntryFor('format', 'nonsense', '') === null);
  const sampleSourced = catalogEntryFor('word', '轻轻', 'zh_word_qingqing');
  const details = sourceDetailsOf(sampleSourced);
  ok('A9 sourceDetailsOf 解析来源为 {id,url,title,quote,status} 且有条数限制',
    details.length >= 1 && details.length <= 4
    && details.every((s) => Object.keys(s).sort().join(',') === 'id,quote,status,title,url' && s.id && s.url && s.title && s.quote && s.status),
    JSON.stringify(details[0] || null).slice(0, 160));
  ok('A10 sourceDetailsOf 对无来源 legacy 返回 []', sourceDetailsOf(legacyAll[0]).length === 0);
  const provLegacy = provenanceOf('word', '仿佛', '');
  const provSourced = provenanceOf('word', '轻轻', '');
  ok('A11 provenanceOf：legacy 行 sourced=false；sourced 行带 catalog_key/source_refs/sources',
    provLegacy.sourced === false && provLegacy.catalog_key === 'legacy:word:仿佛' && provLegacy.sources.length === 0
    && provSourced.sourced === true && provSourced.catalog_key === 'zh_word_qingqing' && provSourced.source_refs.includes('S13')
    && provSourced.sources.length >= 1 && provSourced.sources[0].id);
  ok('A12 format 校验：合法 id 通过、未知 id / 无前缀拒绝；短标签可用',
    isValidFormatPattern('format:em-dash-overuse') === true && isValidFormatPattern('format:not-real') === false
    && isValidFormatPattern('em-dash-overuse') === false && isValidFormatPattern('format:') === false
    && KNOWN_FORMAT_IDS.includes('markdown-bold') && formatDisplayLabel('format:em-dash-overuse') === '长破折号滥用'
    && formatDisplayLabel('format:markdown-bold') === 'Markdown 加粗');
  // CR-23：catalog_key 必须与 kind/pattern 一致，作者改过 pattern 后不能沿用旧来源/sourced 标记。
  const staleKeyEntry = catalogEntryFor('word', '作者自定义新词', 'zh_word_qingqing');
  const staleProv = provenanceOf('word', '作者自定义新词', 'zh_word_qingqing');
  const fallbackEntry = catalogEntryFor('word', '轻轻', 'legacy:word:仿佛');
  ok('A13 CR-23：旧 catalog_key 改 pattern 后来源清空；key 不一致时回落 kind+pattern；正常 key 仍取 sourced',
    staleKeyEntry === null && staleProv.sourced === false && staleProv.catalog_key === '' && staleProv.sources.length === 0
    && fallbackEntry && fallbackEntry.key === 'zh_word_qingqing' && fallbackEntry.sourced === true
    && catalogEntryFor('word', '轻轻', 'zh_word_qingqing')?.key === 'zh_word_qingqing');
  // CR-30：灾难性回溯结构检查——拦截绕过直线启发式的形态，但不误伤目录里已审计的 regex。
  const unsafePatterns = ['(a|a?)+$', '(a|aa)+$', '(a+)+$', '(\\w+)*', '(?:x+x+)+y'];
  const safeRegexes = REDLINE_CATALOG.filter((e) => e.kind === 'regex');
  ok('A14 CR-30：静态检查拦截嵌套量词/重复选择分支，且全部目录 regex 仍通过',
    unsafePatterns.every((p) => regexSafety.checkRedlineRegexSafety(p).ok === false)
    && safeRegexes.every((e) => regexSafety.checkRedlineRegexSafety(e.pattern).ok === true)
    && regexSafety.checkRedlineRegexSafety('(?:眼中|眼底|眸中).{0,8}(?:闪过|掠过|闪过一丝)').ok === true
    && regexSafety.checkRedlineRegexSafety('(?:a|b)?').ok === true,
    unsafePatterns.filter((p) => regexSafety.checkRedlineRegexSafety(p).ok).join(',') || 'catalog 误伤');
  ok('A15 CR-30 自定义正则短文本上限为 20000 字符，且合法普通正则仍可编译',
    regexSafety.CUSTOM_REGEX_TEXT_MAX_CHARS === 20000
    && regexSafety.checkRedlineRegexSafety('^第[一二三四五六七八九十]+[章回节]').ok === true);
} catch (e) {
  ok('A 红线目录', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// 隔离服务器辅助
// ════════════════════════════════════════════════════════════════════════════
async function startServer(dataDir) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(port),
      NOVELSTUDIO_DATA_DIR: dataDir,
      NOVELSTUDIO_OCB_ROOT: path.join(ROOT, 'book-project'),
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      TEMP: TMPDIR,
      TMP: TMPDIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (c) => { log = (log + String(c)).slice(-40000); });
  proc.stderr.on('data', (c) => { log = (log + String(c)).slice(-40000); });
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > 40000) throw new Error(`隔离实例未就绪\n${log.slice(-3000)}`);
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) });
      const json = await res.json();
      if (res.status === 200 && json.ready === true) break;
    } catch { /* 未监听 */ }
    await sleep(200);
  }
  return { proc, base, log: () => log };
}
async function stopServer(proc) {
  if (!proc) return;
  const exited = new Promise((resolve) => { proc.once('exit', () => resolve(true)); });
  try { proc.kill('SIGTERM'); } catch { /* 已退出 */ }
  const timedOut = await Promise.race([exited.then(() => false), sleep(5000).then(() => true)]);
  if (timedOut) { try { proc.kill('SIGKILL'); } catch { /* 忽略 */ } await sleep(200); }
}
async function api(base, method, pathname, body = null, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}
function readDbRows(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'novel.db'), { readOnly: true });
  try {
    const globals = db.prepare('SELECT * FROM writing_redlines WHERE work_id IS NULL ORDER BY id ASC').all();
    const all = db.prepare('SELECT * FROM writing_redlines ORDER BY id ASC').all();
    const setting = (k) => {
      const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(k);
      return row ? String(row.value) : '';
    };
    return {
      globals, all,
      seeded: setting('redlines_seeded'),
      catalogVersion: setting('redlines_catalog_version'),
    };
  } finally {
    db.close();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// B. 新库隔离实例
// ════════════════════════════════════════════════════════════════════════════
console.log('【B. 新库：seed / 来源字段 / 扫描 / format / 样式契约 / 重启与清空】');
let mainSrv = null;
try {
  mainSrv = await startServer(MAIN_DIR);
  const { base } = mainSrv;

  // B1 列表来源字段
  const rl = await api(base, 'GET', '/api/novel/redlines');
  const rows = Array.isArray(rl.json?.redlines) ? rl.json.redlines : [];
  ok('B1 GET /api/novel/redlines 200 且返回去重后的 151 条（legacy 28 + sourced 非重叠 123）',
    rl.status === 200 && rows.length === 151, `status=${rl.status} rows=${rows.length}`);
  ok('B2 每行附带 catalog_key / sourced / source_refs / sources',
    rows.every((r) => typeof r.catalog_key === 'string' && typeof r.sourced === 'boolean'
      && Array.isArray(r.source_refs) && Array.isArray(r.sources)));
  ok('B3 有效行里 legacy 28 / sourced 123；无重复 kind+pattern',
    rows.filter((r) => r.sourced === false).length === 28 && rows.filter((r) => r.sourced === true).length === 123
    && new Set(rows.map((r) => `${r.kind}:${r.pattern}`)).size === rows.length);
  const rowFang = rows.find((r) => r.kind === 'word' && r.pattern === '仿佛');
  const rowQing = rows.find((r) => r.kind === 'word' && r.pattern === '轻轻');
  ok('B4 legacy 重叠项保持 legacy（sourced=false、无来源）；sourced 项带来源明细',
    rowFang && rowFang.sourced === false && rowFang.catalog_key === 'legacy:word:仿佛' && rowFang.source_refs.length === 0 && rowFang.sources.length === 0
    && rowQing && rowQing.sourced === true && rowQing.catalog_key === 'zh_word_qingqing'
    && rowQing.source_refs.includes('S13') && rowQing.sources.length >= 1
    && rowQing.sources[0].id && rowQing.sources[0].url && rowQing.sources[0].title && rowQing.sources[0].quote && rowQing.sources[0].status);
  const rowFormat = rows.find((r) => r.kind === 'format' && r.pattern === 'format:markdown-bold');
  ok('B5 format 规则在列表中（sourced=true、来源可解析）', rowFormat && rowFormat.sourced === true && rowFormat.sources.length >= 1);

  // B6 扫描：legacy 命中保留旧结构 + sourced=false
  const scanLegacy = await api(base, 'POST', '/api/novel/scan', { text: '他仿佛听见了什么，嘴角微微上扬。' });
  const legHits = scanLegacy.json?.hits || [];
  const hFang = legHits.find((h) => h.pattern === '仿佛');
  const hZui = legHits.find((h) => h.pattern === '嘴角');
  const hWei = legHits.find((h) => h.pattern === '微微');
  ok('B6 legacy 命中：旧字段齐全 + sourced=false（仿佛/嘴角/微微）',
    scanLegacy.status === 200 && hFang && hZui && hWei
    && ['kind', 'pattern', 'note', 'count', 'sample', 'sourced'].every((k) => k in hFang)
    && hFang.kind === 'word' && hFang.count >= 1 && hFang.sample.includes('仿佛')
    && hFang.note === '比喻万能引子，一个段落内至多一次'
    && hFang.sourced === false && hZui.sourced === false && hWei.sourced === false,
    JSON.stringify(legHits.slice(0, 4)));

  // B7 扫描：sourced 命中带 sourced=true
  const scanSrc = await api(base, 'POST', '/api/novel/scan', { text: '他心里升起一丝不安，轻轻叹了口气。' });
  const srcHits = scanSrc.json?.hits || [];
  const hQing = srcHits.find((h) => h.pattern === '轻轻');
  const hYisi = srcHits.find((h) => h.pattern === '一丝');
  ok('B7 sourced 命中：sourced=true、带 sourced note、sample 正确',
    scanSrc.status === 200 && hQing && hYisi && hQing.sourced === true && hYisi.sourced === true
    && hQing.count === 1 && hQing.sample.includes('轻轻')
    && hQing.note === catalogEntryFor('word', '轻轻', 'zh_word_qingqing').note,
    JSON.stringify(srcHits.slice(0, 4)));

  // B8 sourced 规则 exceptions（一丝 → 一丝不苟 豁免）
  const exText = '他一字一句，一丝不苟地整理文件。';
  const scanEx = await api(base, 'POST', '/api/novel/scan', { text: exText });
  ok('B8 sourced 规则自带 exceptions 生效（一丝不苟不命中「一丝」）',
    scanEx.status === 200 && !(scanEx.json.hits || []).some((h) => h.pattern === '一丝'), JSON.stringify((scanEx.json?.hits || []).map((h) => h.pattern)));

  // B9 format 命中
  const scanFmt = await api(base, 'POST', '/api/novel/scan', { text: '**加粗标题**\n\n正文第一段。' });
  const fmtHits = scanFmt.json?.hits || [];
  const hBold = fmtHits.find((h) => h.kind === 'format' && h.pattern === 'format:markdown-bold');
  ok('B9 format 命中：kind=format、pattern=format:markdown-bold、count=1、sample 含 **加粗标题**、sourced=true',
    scanFmt.status === 200 && hBold && hBold.count === 1 && hBold.sample.includes('**加粗标题**') && hBold.sourced === true,
    JSON.stringify(fmtHits.slice(0, 4)));
  const scanDash = await api(base, 'POST', '/api/novel/scan', { text: '他停了一下——又走了两步——终于回头——什么也没有。' });
  const hDash = (scanDash.json?.hits || []).find((h) => h.pattern === 'format:em-dash-overuse');
  ok('B10 format 阈值规则（破折号 ≥3 次）命中 count=3、sourced=true', hDash && hDash.count === 3 && hDash.sourced === true, JSON.stringify(hDash));

  // B11 建作品/章节，读 style_contract（正常长度）
  const w1 = await api(base, 'POST', '/api/works', { title: '红线契约测试（常规）', description: '测试作品' });
  const w1Id = Number(w1.json.id);
  const c1 = await api(base, 'POST', '/api/chapters', { work_id: w1Id, title: '第一章', content: '' });
  const c1Id = Number(c1.json.id);
  const aiCtx1 = await api(base, 'GET', `/api/ai_context?chapter_id=${c1Id}`);
  const contract1 = aiCtx1.json?.style_contract || '';
  ok('B11 style_contract 正常长度 ≤ 3800（实测 ' + contract1.length + '）', aiCtx1.status === 200 && contract1.length > 500 && contract1.length <= 3800, `len=${contract1.length}`);
  ok('B12 legacy 行保持旧格式：逐行 + note（微微 / 嘴角勾起一抹）',
    contract1.includes('- [慎用词] 微微（AI 高频微动作词，尤其“微微一愣/微微一笑”连击，慎用）')
    && contract1.includes('- [慎用句式] 嘴角勾起一抹（笑容模板句）')
    && contract1.includes('- [句式模式] (?:眼中|眼底|眸中).{0,8}(?:闪过|掠过|闪过一丝)（“眼中闪过 X”家族）'));
  const missingSourcedPatterns = sourcedAll.filter((e) => e.kind !== 'format').filter((e) => !contract1.includes(e.pattern));
  ok('B13 全部 sourced 非 format pattern（word/phrase/regex）都出现在契约里（不丢关键类）',
    missingSourcedPatterns.length === 0, missingSourcedPatterns.slice(0, 6).map((e) => e.pattern).join(' | '));
  const formatLabels = sourcedAll.filter((e) => e.kind === 'format').map((e) => formatDisplayLabel(e.pattern));
  ok('B14 sourced format 以短标签分组呈现（AI 味格式 + 8 个格式标签）',
    contract1.includes('- [AI 味格式]') && formatLabels.every((l) => contract1.includes(l))
    && contract1.includes('长破折号滥用') && contract1.includes('Markdown 加粗'));
  ok('B15 sourced 规则不把长 note 塞进契约（抽一条 sourced note 确认不在文本里）',
    !contract1.includes(catalogEntryFor('word', '轻轻', 'zh_word_qingqing').note));
  ok('B16 每个 sourced kind 分组都在（慎用词 / 慎用句式 / 句式模式 / AI 味格式）',
    ['- [慎用词]', '- [慎用句式]', '- [句式模式]', '- [AI 味格式]'].every((tag) => contract1.includes(tag)));

  // B17 长正向风格 → 压缩 sourced 组，整体仍 ≤ 3900
  const longPositive = '本作品追求克制而有画面感的风格。'.repeat(80); // ~1440 字
  const w3 = await api(base, 'POST', '/api/works', { title: '红线契约测试（长正向）', description: '测试作品', style_positive: longPositive });
  const w3Id = Number(w3.json.id);
  const c3 = await api(base, 'POST', '/api/chapters', { work_id: w3Id, title: '第一章', content: '' });
  const aiCtx3 = await api(base, 'GET', `/api/ai_context?chapter_id=${Number(c3.json.id)}`);
  const contract3 = aiCtx3.json?.style_contract || '';
  ok('B17 长正向风格：保留正向要求、压缩 sourced 组后总长 ≤ 3900（实测 ' + contract3.length + '）',
    aiCtx3.status === 200 && contract3.length <= 3900 && contract3.includes('【正向风格要求】')
    && contract3.includes('本作品追求克制而有画面感的风格。') && contract3.includes('- [AI 味格式]')
    && ['- [慎用词]', '- [慎用句式]', '- [句式模式]'].every((tag) => contract3.includes(tag)),
    `len=${contract3.length}`);
  ok('B18 长正向风格下发生 sourced 压缩（出现「共 N 条」截断标记或短于常规契约）',
    contract3.length < contract1.length + longPositive.length);

  // B19 format 保存校验：合法接受、未知 id / 缺前缀拒绝
  const putBad1 = await api(base, 'PUT', '/api/novel/redlines', { work_id: w1Id, entries: [{ kind: 'format', pattern: 'format:not-a-real-format' }] });
  const putBad2 = await api(base, 'PUT', '/api/novel/redlines', { work_id: w1Id, entries: [{ kind: 'format', pattern: 'markdown-bold' }] });
  ok('B19 PUT 未知 format id / 缺 format: 前缀 → 400（中文原因，不静默落库）',
    putBad1.status === 400 && /未知 AI 味格式/.test(putBad1.json?.error || '')
    && putBad2.status === 400 && /未知 AI 味格式/.test(putBad2.json?.error || ''),
    `${putBad1.status} ${putBad1.text.slice(0, 120)} / ${putBad2.status}`);
  const putW1 = await api(base, 'PUT', '/api/novel/redlines', {
    work_id: w1Id,
    entries: [
      { kind: 'format', pattern: 'format:markdown-bold', exceptions: ['**标题**'], enabled: true },
      { kind: 'format', pattern: 'format:list-of-three-en', note: '作者加的格式规则', enabled: true },
    ],
  });
  const w1Rows = putW1.json?.redlines || [];
  const w1Bold = w1Rows.find((r) => r.pattern === 'format:markdown-bold');
  const w1Three = w1Rows.find((r) => r.pattern === 'format:list-of-three-en');
  ok('B20 PUT 合法 format 可保存；作品级覆盖行按 kind+pattern 识别 sourced/catalog_key/sources',
    putW1.status === 200 && w1Bold && w1Bold.sourced === true && w1Bold.catalog_key === 'fmt_markdown_bold'
    && JSON.stringify(w1Bold.exceptions) === JSON.stringify(['**标题**']) && w1Bold.sources.length >= 1
    && w1Three && w1Three.sourced === true && w1Three.note === '作者加的格式规则'
    && w1Three.catalog_key === 'fmt_list_of_three_en',
    `${putW1.status} ${putW1.text.slice(0, 160)}`);

  // B21 format exceptions 生效（作品级覆盖的 **标题** 豁免）
  const scanFmtGlobal = await api(base, 'POST', '/api/novel/scan', { text: '**标题** 与 **正文**' });
  const gBold = (scanFmtGlobal.json?.hits || []).find((h) => h.pattern === 'format:markdown-bold');
  const scanFmtWork = await api(base, 'POST', '/api/novel/scan', { work_id: w1Id, text: '**标题** 与 **正文**' });
  const wBold = (scanFmtWork.json?.hits || []).find((h) => h.pattern === 'format:markdown-bold');
  ok('B21 format exceptions 对 sample 生效：全局 count=2 → 作品级豁免后 count=1 且 sample=**正文**',
    gBold && gBold.count === 2 && wBold && wBold.count === 1 && wBold.sample === '**正文**' && wBold.sourced === true,
    JSON.stringify({ g: gBold, w: wBold }));
  const scanThree = await api(base, 'POST', '/api/novel/scan', { work_id: w1Id, text: 'He bought apples, bananas, and cherries.' });
  const hThree = (scanThree.json?.hits || []).find((h) => h.pattern === 'format:list-of-three-en');
  ok('B22 新保存的 format 规则可命中（list-of-three-en）', hThree && hThree.count === 1 && hThree.sourced === true, JSON.stringify(hThree));

  // B22a CR-23/P3-10：作者改 pattern 后旧 catalog_key 的来源必须清空；自定义 source 持久化并可回读。
  const putMeta = await api(base, 'PUT', '/api/novel/redlines', {
    work_id: w1Id,
    entries: [
      { kind: 'word', pattern: '作者自定义新词', catalog_key: 'zh_word_qingqing', source: 'https://example.com/custom-source', enabled: true },
    ],
  });
  const metaRow = (putMeta.json?.redlines || []).find((r) => r.pattern === '作者自定义新词');
  const getMeta = await api(base, 'GET', `/api/novel/redlines?work_id=${w1Id}`);
  const getMetaRow = (getMeta.json?.redlines || []).find((r) => r.pattern === '作者自定义新词');
  ok('B22a CR-23/P3-10：改 pattern 后旧 catalog_key 来源清空；作者 source 持久化且 GET 回读一致',
    putMeta.status === 200 && metaRow && metaRow.sourced === false && metaRow.catalog_key === ''
    && metaRow.source === 'https://example.com/custom-source'
    && getMetaRow && getMetaRow.source === 'https://example.com/custom-source' && getMetaRow.sourced === false
    && (getMetaRow.sources || []).length === 0,
    `${putMeta.status} ${JSON.stringify(metaRow || null).slice(0, 240)}`);

  // B22b CR-30：通过 HTTP 保存病态作者正则必须 400（拒绝落库，且不影响已有规则）。
  const putUnsafeRe = await api(base, 'PUT', '/api/novel/redlines', {
    work_id: w1Id,
    entries: [{ kind: 'regex', pattern: '(a|a?)+$', enabled: true }],
  });
  const afterUnsafe = await api(base, 'GET', `/api/novel/redlines?work_id=${w1Id}`);
  ok('B22b CR-30：病态作者正则 (a|a?)+$ 保存被 400 拒绝，已有作品红线未被清空',
    putUnsafeRe.status === 400 && /灾难性回溯|量词/.test(putUnsafeRe.json?.error || '')
    && (afterUnsafe.json?.redlines || []).some((r) => r.pattern === '作者自定义新词'),
    `${putUnsafeRe.status} ${putUnsafeRe.text.slice(0, 160)}`);
  const putSafeRe = await api(base, 'PUT', '/api/novel/redlines', {
    work_id: w1Id,
    entries: [{ kind: 'regex', pattern: '^第[一二三四五六七八九十]+[章回节]', note: '作者自定义章标题正则', enabled: true }],
  });
  ok('B22c CR-30：合法作者正则仍可保存', putSafeRe.status === 200 && (putSafeRe.json?.redlines || []).some((r) => r.pattern === '^第[一二三四五六七八九十]+[章回节]'));

  // B23 /api/novel/ai_flavor 仍兼容（hits 带 sourced）
  const w2 = await api(base, 'POST', '/api/works', { title: 'AI 味兼容测试', description: '测试作品' });
  const w2Id = Number(w2.json.id);
  const flavor = await api(base, 'POST', '/api/novel/ai_flavor', { work_id: w2Id, text: '他仿佛轻轻叹了口气。\n\n**加粗**' });
  const fHits = flavor.json?.detection?.redlines?.hits || [];
  ok('B23 POST /api/novel/ai_flavor 仍兼容：hits 含 sourced 标志（legacy+sourced+format）',
    flavor.status === 200 && flavor.json.detection.redlines.total > 0
    && fHits.some((h) => h.pattern === '仿佛' && h.sourced === false)
    && fHits.some((h) => h.pattern === '轻轻' && h.sourced === true)
    && fHits.some((h) => h.pattern === 'format:markdown-bold' && h.sourced === true),
    `${flavor.status} hits=${fHits.slice(0, 5).map((h) => `${h.pattern}:${h.sourced}`).join(',')}`);

  // B24 停止后检查新库 DB：158 行 seed、catalog_key/catalog_version、settings
  await stopServer(mainSrv.proc);
  mainSrv = null;
  const mainDb1 = readDbRows(MAIN_DIR);
  ok('B24 新库 DB seed 全部目录规则：158 行全局行、每行带 catalog_key/catalog_version',
    mainDb1.globals.length === 158
    && mainDb1.globals.every((r) => String(r.catalog_key || '') && String(r.catalog_version || '') === V),
    `globals=${mainDb1.globals.length}`);
  ok('B25 app_settings 记录 redlines_seeded=1 与 redlines_catalog_version',
    mainDb1.seeded === '1' && mainDb1.catalogVersion === V, `${mainDb1.seeded}/${mainDb1.catalogVersion}`);
  const pairCounts = new Map();
  for (const r of mainDb1.globals) {
    const k = `${r.kind}:${r.pattern}`;
    pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
  }
  const dupPairs = [...pairCounts.values()].filter((n) => n > 1).length;
  const overlapCount = sourcedAll.filter((e) => overlapKeys.has(`${e.kind}:${e.pattern}`)).length;
  ok('B26 新库 seed 为 legacy+sourced 全目录（7 组同名冲突各 2 行，共 158 行；有效去重 151）',
    mainDb1.globals.length === 158 && overlapCount === 7 && dupPairs === overlapCount && pairCounts.size === 151,
    `dupPairs=${dupPairs} overlap=${overlapCount} distinct=${pairCounts.size}`);

  // B27 重启不重复 seed
  mainSrv = await startServer(MAIN_DIR);
  const rlRestart = await api(mainSrv.base, 'GET', '/api/novel/redlines');
  await stopServer(mainSrv.proc);
  mainSrv = null;
  const mainDb2 = readDbRows(MAIN_DIR);
  ok('B27 重启不重复 seed（全局行仍 158、有效列表仍 151）',
    mainDb2.globals.length === 158 && (rlRestart.json?.redlines || []).length === 151,
    `db=${mainDb2.globals.length} list=${(rlRestart.json?.redlines || []).length}`);

  // B28 作者清空全局默认 → 重启不复活
  mainSrv = await startServer(MAIN_DIR);
  const clearRes = await api(mainSrv.base, 'PUT', '/api/novel/redlines', { entries: [] });
  const afterClear = await api(mainSrv.base, 'GET', '/api/novel/redlines');
  await stopServer(mainSrv.proc);
  mainSrv = null;
  const mainDb3 = readDbRows(MAIN_DIR);
  ok('B28 作者 PUT 清空全局默认成功（全局行删光、不因 PUT 复活）',
    clearRes.status === 200 && mainDb3.globals.length === 0 && (clearRes.json?.redlines || []).length === 0,
    `globals=${mainDb3.globals.length}`);
  mainSrv = await startServer(MAIN_DIR);
  const afterRestartClear = await api(mainSrv.base, 'GET', '/api/novel/redlines');
  await stopServer(mainSrv.proc);
  mainSrv = null;
  const mainDb4 = readDbRows(MAIN_DIR);
  ok('B29 清空全局默认后重启不复活（全局行仍 0、版本记录保留）',
    mainDb4.globals.length === 0 && (afterRestartClear.json?.redlines || []).length === 0 && mainDb4.catalogVersion === V,
    `globals=${mainDb4.globals.length} list=${(afterRestartClear.json?.redlines || []).length}`);
} catch (e) {
  ok('B 新库隔离实例', false, e.stack || e.message);
} finally {
  if (mainSrv) { try { await stopServer(mainSrv.proc); } catch { /* 忽略 */ } mainSrv = null; }
}

// ════════════════════════════════════════════════════════════════════════════
// C. 旧库升级：只追加 sourced 新条目
// ════════════════════════════════════════════════════════════════════════════
console.log('【C. 旧库升级：只追加 sourced，不覆盖/不恢复/不重复】');
let upSrv = null;
let upgradeWorkId = 0;
try {
  const prep = [
    "import { DatabaseSync } from 'node:sqlite';",
    "const { db } = await import('./db.js');",
    "db.exec('ALTER TABLE writing_redlines DROP COLUMN catalog_key');",
    "db.exec('ALTER TABLE writing_redlines DROP COLUMN catalog_version');",
    "db.exec(\"DELETE FROM schema_migrations WHERE sql LIKE '%catalog_key%' OR sql LIKE '%catalog_version%'\");",
    "const { LEGACY_DEFAULT_REDLINES } = await import('./ai/editing/redline-catalog.mjs');",
    "const ins = db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (NULL, ?, ?, ?, '[]', ?)\");",
    "for (const e of LEGACY_DEFAULT_REDLINES) {",
    "  if (e.pattern === '微微') continue; // 作者已删除的旧默认：升级不得恢复",
    "  ins.run(e.kind, e.pattern, e.note, e.pattern === '缓缓' ? 0 : 1); // 作者关闭的旧默认：不得重新启用",
    '}',
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (NULL, 'word', '作者自定义词', '作者自定义说明', '[]', 1)\").run();",
    "db.prepare(\"INSERT INTO works (title) VALUES ('旧库升级测试')\").run();",
    "const wid = db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id;",
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, 'word', '仿佛', '作品级禁用', '[]', 0)\").run(wid);",
    // 作品级覆盖行不带 catalog_key，按 kind+pattern 识别 sourced（升级后应覆盖全局的 sourced「轻轻」）
    "db.prepare(\"INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, 'word', '轻轻', '作品级关闭 sourced', '[]', 0)\").run(wid);",
    "db.prepare(\"INSERT INTO app_settings (key, value) VALUES ('redlines_seeded', '1')\").run();",
    'console.log(JSON.stringify({ workId: wid }));',
    'db.close(); process.exit(0);',
  ].join('\n');
  const prepOut = spawnSync(process.execPath, ['--input-type=module', '-e', prep], {
    cwd: REPO,
    env: { ...process.env, NOVELSTUDIO_DATA_DIR: UPGRADE_DIR, NOVELSTUDIO_OV_DISABLED: '1' },
    encoding: 'utf8',
  });
  if (prepOut.status !== 0) throw new Error(`旧库夹具制备失败：${prepOut.stderr || prepOut.stdout}`);
  upgradeWorkId = Number(JSON.parse(prepOut.stdout.trim().split('\n').pop()).workId) || 0;

  const preDb = readDbRows(UPGRADE_DIR);
  ok('C1 旧库夹具：无 catalog 列/迁移账本（模拟 pre-T15）且 seeded=1 无版本',
    !('catalog_key' in (preDb.globals[0] || {})) && preDb.seeded === '1' && preDb.catalogVersion === ''
    && preDb.globals.length === 28, `globals=${preDb.globals.length}`);

  upSrv = await startServer(UPGRADE_DIR);
  const listNoWork = await api(upSrv.base, 'GET', '/api/novel/redlines');
  const listWork = await api(upSrv.base, 'GET', `/api/novel/redlines?work_id=${upgradeWorkId}`);
  const rowsNoWork = listNoWork.json?.redlines || [];
  const rowsWork = listWork.json?.redlines || [];
  ok('C2 升级后全局有效列表 = 旧启用 legacy 26 + 自定义 1 + sourced 123 = 150（关闭项不返回、已删项不复活）',
    listNoWork.status === 200 && rowsNoWork.length === 150, `rows=${rowsNoWork.length}`);
  ok('C3 作者自定义全局行保留（sourced=false、catalog_key 空、note 不变）',
    rowsNoWork.some((r) => r.pattern === '作者自定义词' && r.note === '作者自定义说明' && r.sourced === false && r.catalog_key === ''));
  ok('C4 历史已删除的旧默认「微微」未被恢复（含 sourced 冲突项也不补回）',
    !rowsNoWork.some((r) => r.pattern === '微微') && !rowsWork.some((r) => r.pattern === '微微'));
  ok('C5 已关闭项「缓缓」未重新启用（列表无此项）', !rowsNoWork.some((r) => r.pattern === '缓缓'));
  ok('C6 sourced 新条目已追加且来源可解析（轻轻 / format 已带 sourced=true）',
    rowsNoWork.some((r) => r.pattern === '轻轻' && r.sourced === true && r.catalog_key === 'zh_word_qingqing' && r.sources.length >= 1)
    && rowsNoWork.some((r) => r.pattern === 'format:em-dash-overuse' && r.sourced === true)
    && rowsNoWork.filter((r) => r.sourced === true).length === 123,
    `sourced=${rowsNoWork.filter((r) => r.sourced === true).length}`);
  ok('C7 与 legacy 重叠的 sourced 条目不重复插入：仿佛全局仅 1 条且保持 legacy',
    rowsNoWork.filter((r) => r.kind === 'word' && r.pattern === '仿佛').length === 1
    && rowsNoWork.find((r) => r.kind === 'word' && r.pattern === '仿佛')?.sourced === false);
  ok('C8 作品级覆盖保留：work 视角下 legacy「仿佛」与 sourced「轻轻」都被作品级禁用（覆盖行无 catalog_key 也能按 kind+pattern 识别 sourced）',
    !rowsWork.some((r) => r.pattern === '仿佛') && !rowsWork.some((r) => r.pattern === '轻轻')
    && rowsWork.length === rowsNoWork.length - 2,
    `work=${rowsWork.length} global=${rowsNoWork.length}`);
  const upScanNoWork = await api(upSrv.base, 'POST', '/api/novel/scan', { text: '他仿佛听见了，轻轻叹了口气。' });
  const upScanWork = await api(upSrv.base, 'POST', '/api/novel/scan', { work_id: upgradeWorkId, text: '他仿佛听见了，轻轻叹了口气。' });
  const gFang = (upScanNoWork.json?.hits || []).find((h) => h.pattern === '仿佛');
  const gQing = (upScanNoWork.json?.hits || []).find((h) => h.pattern === '轻轻');
  const wFang = (upScanWork.json?.hits || []).find((h) => h.pattern === '仿佛');
  const wQing = (upScanWork.json?.hits || []).find((h) => h.pattern === '轻轻');
  ok('C9 扫描口径：全局「仿佛」仍是 legacy 命中、sourced「轻轻」照常命中；作品级禁用后两者均不命中',
    gFang && gFang.sourced === false && gQing && gQing.sourced === true && !wFang && !wQing,
    JSON.stringify({ g: gFang && gFang.sourced, gq: gQing && gQing.sourced, w: wFang, wq: wQing }));

  await stopServer(upSrv.proc);
  upSrv = null;
  const upDb1 = readDbRows(UPGRADE_DIR);
  const globalsUp = upDb1.globals;
  const pairUp = new Set(globalsUp.map((r) => `${r.kind}:${r.pattern}`));
  const sourcedRowsUp = globalsUp.filter((r) => String(r.catalog_key || '').startsWith('zh_') || String(r.catalog_key || '').startsWith('fmt_') || (String(r.catalog_key || '') && !String(r.catalog_key || '').startsWith('legacy:')));
  ok('C10 旧库升级后 DB：全局 151 行（27 legacy + 自定义 1 + 123 sourced），无重复 kind+pattern',
    globalsUp.length === 151 && pairUp.size === 151 && sourcedRowsUp.length === 123,
    `globals=${globalsUp.length} distinct=${pairUp.size} sourced=${sourcedRowsUp.length}`);
  ok('C11 旧行未被回填/改写（catalog_key 仍空）、sourced 新行带 catalog_key/catalog_version',
    globalsUp.filter((r) => !String(r.catalog_key || '')).length === 28
    && sourcedRowsUp.every((r) => String(r.catalog_version || '') === V));
  ok('C12 「缓缓」保持 enabled=0、「作者自定义词」保持 enabled=1 且 note 不变',
    globalsUp.find((r) => r.pattern === '缓缓')?.enabled === 0
    && globalsUp.find((r) => r.pattern === '作者自定义词')?.note === '作者自定义说明'
    && globalsUp.find((r) => r.pattern === '作者自定义词')?.enabled === 1);
  ok('C13 作品级覆盖行原样保留（仿佛/轻轻 enabled=0、无 catalog 列值）',
    upDb1.all.some((r) => Number(r.work_id) === upgradeWorkId && r.pattern === '仿佛' && Number(r.enabled) === 0 && r.note === '作品级禁用' && String(r.catalog_key || '') === '')
    && upDb1.all.some((r) => Number(r.work_id) === upgradeWorkId && r.pattern === '轻轻' && Number(r.enabled) === 0 && r.note === '作品级关闭 sourced' && String(r.catalog_key || '') === ''));
  ok('C14 app_settings 升级后记录 redlines_catalog_version 与 seeded=1',
    upDb1.seeded === '1' && upDb1.catalogVersion === V, `${upDb1.seeded}/${upDb1.catalogVersion}`);

  // C15 再次重启不重复追加
  upSrv = await startServer(UPGRADE_DIR);
  await stopServer(upSrv.proc);
  upSrv = null;
  const upDb2 = readDbRows(UPGRADE_DIR);
  ok('C15 旧库再次重启不重复追加（全局仍 151 行）', upDb2.globals.length === 151, `globals=${upDb2.globals.length}`);
} catch (e) {
  ok('C 旧库升级', false, e.stack || e.message);
} finally {
  if (upSrv) { try { await stopServer(upSrv.proc); } catch { /* 忽略 */ } upSrv = null; }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 清理尽力而为 */ }
}

console.log('');
if (fails.length) {
  console.log(`红线目录接入与扫描迁移测试：通过 ${pass} / 失败 ${fails.length}`);
  for (const f of fails) console.log(`  ✗ ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  process.exit(1);
}
console.log(`红线目录接入与扫描迁移测试：通过 ${pass} / 失败 0`);
