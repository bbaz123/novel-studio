#!/usr/bin/env node
/**
 * test-ai-flavor.mjs —— AI 味检测与改写复核（2026-12-16）隔离测试（零计费）。
 *
 * 覆盖：
 *   A. 纯模块：语义复核清单挂回 policy 单一策略源；数字/编号提取与锁检查；
 *      buildDetection 只整理事实；compareDetections 给出减少/新增/残留与结构差值。
 *   B. 孤立实例（临时 DATA_DIR + 本机端口）：
 *      · POST /api/novel/ai_flavor 只读、零模型调用；红线 + 已启用编辑诊断 + 结构测量 + 语义清单；
 *      · 作者能力开关只读（请求体不能覆盖 abilities；未启用能力不产生 finding）；
 *      · compare_text 的减少/新增/残留项、结构差值、数字/编号锁；
 *      · 章节正文回退（source=chapter）、跨作品章节 404、空正文 400、缺 work_id 400；
 *      · 不写正文：调用前后 GET 章节内容一致。
 *   C. 插件侧（mock ctx 真加载 novel-tools.mjs）：novel_ai_flavor 可注册、能力表 READ_ONLY、
 *      detect/revise 正常透传与渲染、未知 action / 缺 revised_text 在校验阶段拒绝。
 *
 * 用法: node .p1-baseline/test-ai-flavor.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AI_FLAVOR_VERSION, AI_FLAVOR_NOTES, SEMANTIC_CHECKS,
  numbersOf, compareNumbers, buildDetection, compareDetections,
} from '../ai/editing/ai-flavor.mjs';
import { WRITING_RULES, OCB_REVIEW_POLICY_ANCHORS } from '../ai/writing/policy.mjs';
import { ABILITIES } from '../ai/editing/rules.mjs';
import {
  OCB_REVIEW_CRITERIA, META_NARRATION_PROMPT_TERMS,
  CHAPTER_BOUNDARY_STATE_DIMENSIONS, CHAPTER_BOUNDARY_ENTRY_RULE, CHAPTER_BOUNDARY_NO_REPLAY,
} from '../ai/editing/ocb-text-lint.mjs';
import { TOOL_CAPABILITIES, CAPABILITY } from '../harness-plugins/novel-writing/capabilities.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push(name); console.log(`  ✗ ${name}${detail ? '  — ' + detail : ''}`); }
};

// ══════════════════ A. 纯模块 ══════════════════
console.log('【A. 纯模块（ai/editing/ai-flavor.mjs）】');
{
  const policyIds = new Set(WRITING_RULES.map((r) => r.id));
  ok('A1 语义复核清单非空、id 唯一、条目都挂回 ai/writing/policy.mjs 的 WRITING_RULES.id',
    SEMANTIC_CHECKS.length >= 5
      && new Set(SEMANTIC_CHECKS.map((c) => c.id)).size === SEMANTIC_CHECKS.length
      && SEMANTIC_CHECKS.every((c) => c.id && c.question && policyIds.has(c.policy_rule_id)),
    JSON.stringify(SEMANTIC_CHECKS.map((c) => c.policy_rule_id).filter((id) => !policyIds.has(id))));
  ok('A2 版本号与口径说明存在', /^\d+\.\d+\.\d+$/.test(AI_FLAVOR_VERSION) && AI_FLAVOR_NOTES.length > 0);

  // P2-1 判据单源化：policy ↔ rules ↔ ocb-text-lint 同义覆盖（关键词级），防止三处各自漂移。
  const diagState = WRITING_RULES.find((r) => r.id === (OCB_REVIEW_POLICY_ANCHORS.state_regression || 'diag_state_regression'));
  const sceneLogic = ABILITIES.find((a) => a.id === 'scene-logic');
  const narrativeDist = ABILITIES.find((a) => a.id === 'narrative-distance');
  ok('A1b P2-1 policy↔rules 单源：锚点均为 diagnostic，状态回归/物件清点自洽/叙述者越界三处同义覆盖',
    Object.values(OCB_REVIEW_POLICY_ANCHORS).every((id) => {
      const r = WRITING_RULES.find((x) => x.id === id);
      return !!r && r.type === 'diagnostic';
    })
      && /已完成的任务\/移动\/持有物/.test(diagState?.text || '') && /回退成/.test(diagState?.text || '')
      && /物件方位自洽/.test(sceneLogic?.rule || '') && /同一时刻只能有一个位置/.test(sceneLogic?.rule || '')
      && /清点/.test(sceneLogic?.rule || '') && /不得列成两件/.test(sceneLogic?.rule || '')
      && /持有状态/.test(sceneLogic?.rule || '') && /物件清点\/位置\/持有状态是否自洽/.test(sceneLogic?.rule || '')
      && /叙述者/.test(narrativeDist?.rule || '') && /视角/.test(narrativeDist?.rule || ''),
    JSON.stringify({ anchors: OCB_REVIEW_POLICY_ANCHORS, scene: sceneLogic?.id, narr: narrativeDist?.id }));
  ok('A1c P2-1 文本复核判据（ocb-text-lint）覆盖元叙述/自相矛盾/校对/章界承接/重演，词表/章界常量与生成端同源',
    ['meta_narration', 'self_contradiction', 'proofreading', 'chapter_boundary', 'replay_previous_action']
      .every((k) => OCB_REVIEW_CRITERIA[k] && OCB_REVIEW_CRITERIA[k].id === k && OCB_REVIEW_CRITERIA[k].text)
      && OCB_REVIEW_CRITERIA.meta_narration.text.includes(META_NARRATION_PROMPT_TERMS.join('/'))
      && META_NARRATION_PROMPT_TERMS.join('/') === '上一章/下一章/本章/上一节/读者/作者'
      && /章节自指或元叙述词/.test(OCB_REVIEW_CRITERIA.meta_narration.text)
      && /逐句校对：病句、残字、衍字、错别字/.test(OCB_REVIEW_CRITERIA.proofreading.text)
      && OCB_REVIEW_CRITERIA.chapter_boundary.text.includes(CHAPTER_BOUNDARY_STATE_DIMENSIONS)
      && OCB_REVIEW_CRITERIA.chapter_boundary.text.includes('章界承接：开头与上一章末尾的状态是否一致')
      && /重写了上一章已完成的动作/.test(OCB_REVIEW_CRITERIA.replay_previous_action.text)
      && !!(CHAPTER_BOUNDARY_ENTRY_RULE && CHAPTER_BOUNDARY_NO_REPLAY),
    JSON.stringify({ terms: META_NARRATION_PROMPT_TERMS, keys: Object.keys(OCB_REVIEW_CRITERIA) }));

  const nums = numbersOf('第1738号，命中率3.5%，1720、1738。');
  const cnt = (arr, token) => (arr.find((x) => x.token === token) || {}).count;
  ok('A3 数字/编号提取：保序计数（1738×2 / 3.5%×1 / 1720×1）',
    cnt(nums, '1738') === 2 && cnt(nums, '3.5%') === 1 && cnt(nums, '1720') === 1);

  const same = compareNumbers('1738号 50%', '1738号 50%');
  ok('A4 数字未变 → preserved=true', same.preserved === true, JSON.stringify(same));
  const changed = compareNumbers('1738号 50%', '1736号 50%');
  ok('A5 数字被改 → 缺 1738 / 增 1736 / preserved=false',
    changed.preserved === false
      && changed.missing.some((x) => x.token === '1738')
      && changed.added.some((x) => x.token === '1736')
      && !changed.missing.some((x) => x.token === '50%'));
  const recount = compareNumbers('1738 1738', '1738');
  ok('A6 数字出现次数变了 → changed 记录 before/after',
    recount.preserved === false && recount.changed.some((x) => x.token === '1738' && x.before === 2 && x.after === 1));

  const diagnosis = {
    measurements: {
      timeline_period_count: 2,
      process_shape_clusters: [{ shape: 'a', count: 2 }, { shape: 'b', count: 2 }],
      crowd_reaction_paragraphs: [1, 3],
      camera: { total: 1, outside_media: [3] },
      pov: { active_ratio: 0.4 },
    },
  };
  const editing = {
    findings: [
      { rule_id: 'deterministic:ai-tell', severity: 'high', paragraph: 1, excerpt: '仿佛', message: 'm1', suggestion: 's1' },
      { rule_id: 'deterministic:ai-tell', severity: 'medium', paragraph: 2, excerpt: '似乎', message: 'm2', suggestion: 's2' },
      { rule_id: 'deterministic:duplicate-sentence', severity: 'low', paragraph: 3, excerpt: 'x', message: 'm3', suggestion: 's3' },
    ],
    skipped: [{ id: 'chapter-hook', reason: 'disabled' }],
    scanned: { paragraphs: 4 },
  };
  const det = buildDetection({
    text: '第一段。\n第1738号第二段。',
    redlineHits: [{ pattern: '仿佛', kind: 'word', count: 2 }],
    editing, diagnosis, narrative: { semantic_status: 'not_run', candidates: [] },
  });
  ok('A7 buildDetection 只整理事实：计数/分类/结构/状态齐全，不增删 finding 内容',
    det.version === AI_FLAVOR_VERSION
      && det.redlines.total === 2
      && det.findings.total === 3
      && det.findings.severity_counts.high === 1 && det.findings.severity_counts.medium === 1 && det.findings.severity_counts.low === 1
      && det.findings.rule_counts['deterministic:ai-tell'] === 2
      && det.findings.items.length === 3
      && det.findings.skipped.length === 1
      && det.narrative_status === 'not_run'
      && det.structure === diagnosis
      && det.semantic_checks.length === SEMANTIC_CHECKS.length
      && det.notes.length > 0
      && det.stats.paragraphs === 4);
  const detNoNarr = buildDetection({ text: 'x', redlineHits: [], editing: {}, diagnosis });
  ok('A8 未传 narrative → narrative_status=not_requested，且空 finding 不报错',
    detNoNarr.narrative_status === 'not_requested' && detNoNarr.findings.total === 0 && detNoNarr.redlines.total === 0);

  const after = buildDetection({
    text: '改写后的第三段。1736号。',
    redlineHits: [],
    editing: { findings: [{ rule_id: 'deterministic:duplicate-sentence', severity: 'low', paragraph: 2, message: 'm3', suggestion: 's3' }], scanned: { paragraphs: 2 } },
    diagnosis: { measurements: { timeline_period_count: 0, process_shape_clusters: [], crowd_reaction_paragraphs: [], camera: { total: 0, outside_media: [] }, pov: { active_ratio: 0.8 } } },
    narrative: null,
  });
  const cmp = compareDetections(det, after);
  ok('A9 compareDetections：红线全部消除、ai-tell 减少、duplicate 残留、数字锁报缺/增',
    cmp.redlines.before === 2 && cmp.redlines.after === 0
      && cmp.redlines.resolved.some((x) => x.key === '仿佛')
      && cmp.findings.resolved.some((x) => x.key === 'deterministic:ai-tell')
      && cmp.findings.remaining.some((x) => x.key === 'deterministic:duplicate-sentence')
      && cmp.numbers.preserved === false
      && cmp.numbers.missing.some((x) => x.token === '1738')
      && cmp.numbers.added.some((x) => x.token === '1736'),
    JSON.stringify(cmp));
  ok('A10 结构差值：时间锚点 2→0、流程簇 2→0、群众段 2→0、镜头 1→0、比值 0.4→0.8',
    cmp.structure.before.timeline_period_count === 2 && cmp.structure.after.timeline_period_count === 0
      && cmp.structure.before.process_shape_clusters === 2 && cmp.structure.after.process_shape_clusters === 0
      && cmp.structure.before.crowd_reaction_paragraphs === 2 && cmp.structure.after.crowd_reaction_paragraphs === 0
      && cmp.structure.before.camera_outside_media === 1 && cmp.structure.after.camera_outside_media === 0
      && cmp.structure.before.pov_active_ratio === 0.4 && cmp.structure.after.pov_active_ratio === 0.8);
  const worse = buildDetection({
    text: '仿佛 仿佛 1739号',
    redlineHits: [{ pattern: '仿佛', kind: 'word', count: 3 }, { pattern: '微微', kind: 'word', count: 1 }],
    editing: { findings: [{ rule_id: 'deterministic:ai-tell', severity: 'high', paragraph: 0, message: 'x' }] },
    diagnosis,
  });
  const cmpWorse = compareDetections(det, worse);
  ok('A11 compareDetections：新增/加重项单独列出（不只看总数下降）',
    cmpWorse.redlines.introduced.some((x) => x.key === '微微')
      && cmpWorse.redlines.introduced.some((x) => x.key === '仿佛' && x.before === 2 && x.after === 3));
}

// ══════════════════ 隔离实例 ══════════════════
const PORT = await new Promise((resolvePort) => {
  import('node:net').then(({ default: net }) => {
    const probe = net.createServer();
    probe.once('error', () => resolvePort(6500 + (process.pid % 300)));
    probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolvePort(p)); });
  }).catch(() => resolvePort(6500 + (process.pid % 300)));
});
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), 'novel-aiflavor-'));
const server = spawn(process.execPath, ['server.js'], {
  cwd: REPO,
  env: {
    ...process.env,
    PORT: String(PORT),
    NOVELSTUDIO_DATA_DIR: DATA_DIR,
    NOVELSTUDIO_OV_DISABLED: '1',
    NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c; });
server.stderr.on('data', (c) => { serverLog += c; });
const cleanup = () => {
  try { server.kill(); } catch { /* 已退出 */ }
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
};

async function jfetch(path, { method = 'GET', body, agent = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (agent) headers['X-Novel-Agent'] = '1';
  const res = await fetch(BASE + path, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, data };
}

let ready = false;
for (let i = 0; i < 120 && !ready; i += 1) {
  try { const r = await jfetch('/api/novel/ping', {}); if (r.status === 200) ready = true; } catch { /* 未就绪 */ }
  if (!ready) await new Promise((r) => setTimeout(r, 300));
}
if (!ready) { console.error('✗ 隔离实例未就绪\n' + serverLog.slice(-2000)); cleanup(); process.exit(2); }

const badText = [
  '空气仿佛凝固了，时间似乎静止。',
  '他淡淡地笑了笑，嘴角勾起一抹冷笑。',
  '他不由得心中一动，眼神一凝。',
  '1738号选手走上台，屏幕显示命中率 50%。',
].join('\n');
const goodText = [
  '屋里安静下来。',
  '他把手从桌沿收回去。',
  '1736号选手走上台，屏幕显示命中率 50%。',
].join('\n');

let w = 0; let c1 = 0; let w2 = 0; let c2 = 0;
let chapterContentBefore = '';
try {
  console.log('【B. 隔离实例（临时 DATA_DIR + 本机端口）】');
  w = (await jfetch('/api/works', { method: 'POST', body: { title: 'AI 味检测·甲书' } })).data.id;
  c1 = (await jfetch('/api/chapters', { method: 'POST', body: { work_id: w, title: '第一章' } })).data.id;
  const chapterHtml = '<p>空气仿佛凝固了，他嘴角勾起一抹冷笑。</p>';
  const saved = await jfetch('/api/novel/chapter_save', { method: 'POST', body: { chapter_id: c1, content: chapterHtml } });
  chapterContentBefore = ((await jfetch(`/api/chapters/${c1}`)).data || {}).content || '';
  ok('B0 准备：作品 + 章节 + 正文写入成功', !!(w && c1 && saved.status === 200 && chapterContentBefore.includes('仿佛')));

  // 打开作者侧的编辑能力（这是作者动作；请求体不能覆盖它）
  const putOn = await jfetch('/api/novel/editing', { method: 'PUT', body: { enabled: true, tier: 'deai', abilities: ['fiction-humanizer', 'story-shape'], genre: 'general' } });
  ok('B1 准备：保存作者编辑选择（fiction-humanizer + story-shape）',
    putOn.status === 200 && putOn.data.selection.abilities.join(',') === 'fiction-humanizer,story-shape');

  // ── detect（给定 text）──
  const detRes = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: badText } });
  const det = detRes.data.detection || {};
  ok('B2 detect 返回 200（模型通道只读可用），source=text，版本/统计完整',
    detRes.status === 200 && detRes.data.ok === true && detRes.data.source === 'text'
      && det.version === AI_FLAVOR_VERSION && det.stats.chars === badText.length && det.stats.paragraphs >= 1,
    JSON.stringify({ status: detRes.status, source: detRes.data.source, stats: det.stats, error: detRes.data.error }));
  ok('B3 红线词句：命中并带模式/次数/示例（仿佛/嘴角等）',
    det.redlines && det.redlines.total > 0 && det.redlines.hits.some((h) => h.pattern === '仿佛' && h.count >= 1 && h.sample),
    JSON.stringify((det.redlines && det.redlines.hits || []).slice(0, 5)));
  ok('B4 已启用编辑能力产生确定性诊断（fiction-humanizer → deterministic:ai-tell，带位置/摘录/建议）',
    (det.findings.items || []).some((f) => f.rule_id === 'deterministic:ai-tell')
      && (det.findings.items || []).some((f) => f.rule_id === 'deterministic:ai-tell' && f.paragraph !== undefined && f.excerpt && f.suggestion),
    JSON.stringify((det.findings.items || []).slice(0, 3)));
  ok('B5 结构测量始终返回（与能力开关无关）：measurements 含时间锚点/同形流程/群众/镜头/主视角',
    det.structure && det.structure.measurements
      && Array.isArray(det.structure.measurements.timeline_anchors)
      && Array.isArray(det.structure.measurements.process_shape_clusters)
      && Array.isArray(det.structure.measurements.crowd_reaction_paragraphs)
      && det.structure.measurements.camera
      && 'pov' in det.structure.measurements);
  ok('B6 narrative（story-shape 启用时）随检测返回，口径不被写成"语义完成"',
    det.narrative !== null && det.narrative_status && det.narrative_status !== 'passed');
  ok('B7 语义复核清单随报告返回（7 项，含过度解释/否定式解释/声音同化/疑似伏笔）',
    Array.isArray(det.semantic_checks) && det.semantic_checks.length === SEMANTIC_CHECKS.length
      && det.semantic_checks.some((x) => x.policy_rule_id === 'diag_over_explanation')
      && det.semantic_checks.some((x) => x.policy_rule_id === 'diag_negative_explanation')
      && det.semantic_checks.some((x) => x.policy_rule_id === 'diag_voice_convergence')
      && det.semantic_checks.some((x) => x.policy_rule_id === 'diag_false_foreshadow'));
  ok('B8 selection 回传作者已启用 abilities（只读），不含请求体伪造字段',
    Array.isArray(detRes.data.selection.abilities)
      && detRes.data.selection.abilities.join(',') === 'fiction-humanizer,story-shape');

  // ── 能力门控：作者关闭能力 → 不产生 finding；请求体塞 abilities 也不能越权 ──
  await jfetch('/api/novel/editing', { method: 'PUT', body: { enabled: true, tier: 'deai', abilities: [], genre: 'general' } });
  const gated = await jfetch('/api/novel/ai_flavor', {
    method: 'POST', agent: true,
    body: { work_id: w, text: badText, abilities: ['fiction-humanizer', 'story-shape'], narrative: { fake: true } },
  });
  const gd = gated.data.detection || {};
  ok('B9 能力关闭后：不产生 ai-tell finding，skipped 明说 fiction-humanizer=disabled',
    gated.status === 200
      && !(gd.findings.items || []).some((f) => f.rule_id === 'deterministic:ai-tell')
      && (gd.findings.skipped || []).some((x) => x.id === 'fiction-humanizer' && x.reason === 'disabled'),
    JSON.stringify(gd.findings && gd.findings.skipped));
  ok('B10 请求体 abilities 不能覆盖作者选择：selection.abilities=[]，红线与结构测量仍在',
    Array.isArray(gated.data.selection.abilities) && gated.data.selection.abilities.length === 0
      && gd.redlines.total > 0 && !!gd.structure
      && gd.narrative === null && gd.narrative_status === 'not_requested');

  // 恢复能力，供后续 compare / 插件测试
  await jfetch('/api/novel/editing', { method: 'PUT', body: { enabled: true, tier: 'deai', abilities: ['fiction-humanizer', 'story-shape'], genre: 'general' } });

  // ── compare（revise 复核）──
  const cmpRes = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: badText, compare_text: goodText } });
  const cmp = cmpRes.data.comparison || {};
  ok('B11 compare_text：返回 revised 与 comparison（前后计数完整）',
    cmpRes.status === 200 && !!cmpRes.data.revised
      && cmp.redlines.before === det.redlines.total && cmp.redlines.after === cmpRes.data.revised.redlines.total
      && cmp.findings.before === det.findings.total && cmp.findings.after === cmpRes.data.revised.findings.total,
    JSON.stringify({ status: cmpRes.status, red: cmp.redlines && { b: cmp.redlines.before, a: cmp.redlines.after } }));
  ok('B12 减少项：红线与 ai-tell 诊断被列出（仿佛 / deterministic:ai-tell）',
    (cmp.redlines.resolved || []).some((x) => x.key === '仿佛')
      && (cmp.findings.resolved || []).some((x) => x.key === 'deterministic:ai-tell'));
  ok('B13 数字/编号锁：报缺 1738 / 增 1736，50% 保持未动',
    cmp.numbers && cmp.numbers.preserved === false
      && cmp.numbers.missing.some((x) => x.token === '1738')
      && cmp.numbers.added.some((x) => x.token === '1736')
      && !cmp.numbers.missing.some((x) => x.token === '50%')
      && !cmp.numbers.added.some((x) => x.token === '50%'),
    JSON.stringify(cmp.numbers));
  ok('B14 结构差值随 compare 返回（before/after 都有 5 项测量）',
    cmp.structure && cmp.structure.before && cmp.structure.after
      && 'timeline_period_count' in cmp.structure.before && 'pov_active_ratio' in cmp.structure.after);
  const sameRes = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: goodText, compare_text: goodText } });
  ok('B15 同文对照：数字锁 preserved=true，减少/新增项都为空',
    sameRes.data.comparison.numbers.preserved === true
      && sameRes.data.comparison.redlines.resolved.length === 0
      && sameRes.data.comparison.redlines.introduced.length === 0);

  // ── 章节正文回退 + 只读证明 ──
  const chRes = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, chapter_id: c1 } });
  ok('B16 不传 text + 传 chapter_id：使用章节正文（source=chapter），红线检出仿佛',
    chRes.status === 200 && chRes.data.source === 'chapter'
      && chRes.data.detection.redlines.hits.some((h) => h.pattern === '仿佛'));
  const chapterContentAfter = ((await jfetch(`/api/chapters/${c1}`)).data || {}).content || '';
  ok('B17 检测/复核全程不写正文：章节内容前后逐字节一致',
    chapterContentBefore === chapterContentAfter && chapterContentAfter.includes('仿佛'));

  // ── CR-13：归档角色不得再作为活跃角色参与编辑诊断/结构测量；未归档角色仍参与 ──
  const crowdText = '全场的人看着王五，忽然一起鼓掌欢呼起来。';
  const crowdRes = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: crowdText } });
  const crowdBefore = crowdRes.data?.detection?.structure?.measurements?.crowd_reaction_paragraphs || [];
  const archChar = await jfetch('/api/characters', { method: 'POST', body: { work_id: w, name: '王五', archived: 1 } });
  const crowdArchived = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: crowdText } });
  const archCrowd = crowdArchived.data?.detection?.structure?.measurements?.crowd_reaction_paragraphs || [];
  const activeChar = await jfetch('/api/characters', { method: 'POST', body: { work_id: w, name: '赵六', archived: 0 } });
  const crowdActiveText = '全场的人看着赵六，忽然一起鼓掌欢呼起来。';
  const crowdActive = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: crowdActiveText } });
  const activeCrowd = crowdActive.data?.detection?.structure?.measurements?.crowd_reaction_paragraphs || [];
  ok('B17a CR-13：归档角色不再进入活跃角色诊断（仍算匿名群众）；未归档角色仍被识别并排除',
    archChar.status === 201 && activeChar.status === 201
      && crowdBefore.length === 1 && archCrowd.length === 1 && activeCrowd.length === 0,
    JSON.stringify({ before: crowdBefore, archived: archCrowd, active: activeCrowd, status: [archChar.status, activeChar.status] }));

  // ── 边界：缺 work_id / 跨作品章节 / 空正文 / 非字符串 / 非 POST ──
  const w2Res = await jfetch('/api/works', { method: 'POST', body: { title: 'AI 味检测·乙书' } });
  w2 = w2Res.data.id;
  c2 = (await jfetch('/api/chapters', { method: 'POST', body: { work_id: w2, title: '乙书第一章' } })).data.id;
  const e1 = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { text: badText } });
  const e2 = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, chapter_id: c2 } });
  const e3 = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w } });
  const e4 = await jfetch('/api/novel/ai_flavor', { method: 'POST', agent: true, body: { work_id: w, text: 123 } });
  const e5 = await jfetch('/api/novel/ai_flavor', { method: 'GET' });
  ok('B18 边界：缺 work_id→400；跨作品章节→404；空正文→400；text 非字符串→400；GET→非 200',
    e1.status === 400 && e2.status === 404 && e3.status === 400 && e4.status === 400 && e5.status !== 200,
    JSON.stringify({ e1: e1.status, e2: e2.status, e3: e3.status, e4: e4.status, e5: e5.status }));

  // ══════════════════ C. 插件侧 ══════════════════
  console.log('【C. 插件侧（mock ctx 真加载 novel-tools.mjs）】');
  const pluginMod = await import(pathToFileURL(join(REPO, 'harness-plugins', 'novel-writing', 'novel-tools.mjs')).href);
  ok('C1 能力表把 novel_ai_flavor 标为 READ_ONLY（非 AUTHOR_CONFIRM，不需审批、不写状态）',
    TOOL_CAPABILITIES.novel_ai_flavor === CAPABILITY.READ_ONLY);
  const executors = new Map();
  pluginMod.apply({ tools: { register(tool) { executors.set(tool.name, tool.execute); } } }, { baseUrl: 'http://127.0.0.1:9' });
  const runTool = executors.get('novel_ai_flavor');
  ok('C2 插件真实注册 novel_ai_flavor 执行器', typeof runTool === 'function');

  const origBase = process.env.NOVELSTUDIO_BASE_URL;
  const origWork = process.env.NOVELSTUDIO_WORK_ID;
  const origChapter = process.env.NOVELSTUDIO_CHAPTER_ID;
  process.env.NOVELSTUDIO_BASE_URL = BASE;
  delete process.env.NOVELSTUDIO_WORK_ID;
  delete process.env.NOVELSTUDIO_CHAPTER_ID;
  try {
    let out = '';
    let err = null;
    try { out = (await runTool({ work_id: String(w), text: badText })).text; } catch (e) { err = e; }
    ok('C3 工具 detect：透传 /api/novel/ai_flavor 并渲染红线/诊断/语义复核',
      !err && /AI 味检测/.test(out) && /红线词句：命中/.test(out)
        && /语义复核/.test(out) && /过度解释|含义已经由动作/.test(out)
        && /改写纪律/.test(out) && /novel_chapter_save/.test(out),
      err ? err.message : out.slice(0, 200));

    let outRev = '';
    let errRev = null;
    try { outRev = (await runTool({ work_id: String(w), text: badText, action: 'revise', revised_text: goodText })).text; } catch (e) { errRev = e; }
    ok('C4 工具 revise：渲染对照、数字锁变化与"未写回"提醒',
      !errRev && /AI 味改写复核/.test(outRev) && /数字\/编号有变化/.test(outRev)
        && /1738/.test(outRev) && /1736/.test(outRev) && /未写回正文/.test(outRev),
      errRev ? errRev.message : outRev.slice(0, 300));

    let badAction = null;
    try { await runTool({ work_id: String(w), action: 'delete' }); } catch (e) { badAction = e; }
    let noRevised = null;
    try { await runTool({ work_id: String(w), action: 'revise', text: badText }); } catch (e) { noRevised = e; }
    ok('C5 未知 action / revise 缺 revised_text 在工具侧拒绝（不发出请求）',
      !!badAction && /非法 action/.test(badAction.message)
        && !!noRevised && /revised_text/.test(noRevised.message));
  } finally {
    if (origBase === undefined) delete process.env.NOVELSTUDIO_BASE_URL; else process.env.NOVELSTUDIO_BASE_URL = origBase;
    if (origWork === undefined) delete process.env.NOVELSTUDIO_WORK_ID; else process.env.NOVELSTUDIO_WORK_ID = origWork;
    if (origChapter === undefined) delete process.env.NOVELSTUDIO_CHAPTER_ID; else process.env.NOVELSTUDIO_CHAPTER_ID = origChapter;
  }
} finally {
  cleanup();
}

console.log('\n' + '─'.repeat(46));
console.log(`AI 味检测与改写复核测试：通过 ${pass} / 失败 ${fails.length}`);
if (fails.length) { for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
