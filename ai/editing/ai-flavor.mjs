/**
 * AI 味检测与改写复核（确定性层，2026-12-16）。
 *
 * 定位：把已经存在的三块确定性能力合成**一个只读报告**，供 DSH 插件
 * `novel_ai_flavor` 使用，不另造一套判据：
 *   1. 红线词句（server.js 的 scanAgainstRedlines 结果）；
 *   2. 作者已启用的确定性编辑诊断（ai/editing/scan.mjs 的 scanEditing 结果）；
 *   3. 与能力开关无关的结构测量（server.js 的 narrativeStyleDiagnosis 结果）。
 *
 * 纪律（与 scan.mjs 一致，不得越界）：
 *   · 这里只做**可复现的文本事实**整理（计数/差值/数字记号），不调用模型、不写库、不改正文；
 *   · 语义问题（过度解释、否定式解释、角色声音同化…）只列成待判断的问题清单，
 *     不替模型下结论；清单条目通过 policy_rule_id 挂回 ai/writing/policy.mjs 的单一策略源；
 *   · 不设配额、不设禁词；改写复核只报告前后差异与残留/新增项，不自动判定"改好了"。
 */

export const AI_FLAVOR_VERSION = '1.0.0';

/**
 * 机器判不了、必须由模型逐条回答的语义复核清单。
 * `policy_rule_id` 必须存在于 ai/writing/policy.mjs 的 WRITING_RULES.id（由离线测试核对），
 * 防止这里另写一份会漂移的判据。
 */
export const SEMANTIC_CHECKS = Object.freeze([
  Object.freeze({
    id: 'over_explanation',
    policy_rule_id: 'diag_over_explanation',
    question: '含义已经由动作/对白/结果表达之后，是否又补了一句总结或解释？',
  }),
  Object.freeze({
    id: 'negative_explanation',
    policy_rule_id: 'diag_negative_explanation',
    question: '“没说 / 没问 / 没解释 / 没有别的”这类否定式短句，是否连续替读者解释人物心理？只在明显重复时算问题。',
  }),
  Object.freeze({
    id: 'voice_convergence',
    policy_rule_id: 'diag_voice_convergence',
    question: '去掉姓名后，不同人物的对白还能区分吗？情绪是否总靠同一个小动作翻译？',
  }),
  Object.freeze({
    id: 'information_saturation',
    policy_rule_id: 'diag_information_saturation',
    question: '某项信息已被足够强的证据建立后，后面是否还在用功能相同的细节继续证明？只提示疑点，不设次数上限。',
  }),
  Object.freeze({
    id: 'functional_redundancy',
    policy_rule_id: 'diag_functional_redundancy',
    question: '句子不同但叙事功能完全相同的重复是否出现？（按功能判断，不只查重复句式）',
  }),
  Object.freeze({
    id: 'detail_function_density',
    policy_rule_id: 'diag_detail_function_density',
    question: '哪些细节功能单一且已由别处证明、可以合并或删去？哪些承担了第二功能（人物/关系/处境），必须保留？',
  }),
  Object.freeze({
    id: 'false_foreshadow',
    policy_rule_id: 'diag_false_foreshadow',
    question: '疑似伏笔、未知等级、暂未解释的异常，是有意留白还是硬伤？判不出来就标为 deferred 待后续核验，不要当冲突、不要删。',
  }),
]);

/** 报告尾部的口径说明（只提示，不构成改写许可）。 */
export const AI_FLAVOR_NOTES = Object.freeze([
  '确定性检出的是线索，不是对文本好坏的判决；是否修改由模型逐项判断。',
  '只报告不阻断：不设配额、不设禁词；功能性重复与高辨识度对白可能是有意手法。',
  '结构测量（时间锚点/同形流程簇/群众反应段/非转播镜头词）与能力开关无关，只描述不裁决。',
  '改写只动表达、不动事实：数字/编号/专名/时间地点/因果/角色已知信息/转场桥不得改动，不新增设定与剧情。',
]);

/** 提取阿拉伯数字记号（含小数与百分号）；顺序按首次出现，计数保留。 */
export function numbersOf(text) {
  const counts = new Map();
  const re = /[0-9]+(?:\.[0-9]+)?%?/g;
  for (const m of String(text == null ? '' : text).matchAll(re)) {
    counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  }
  return [...counts.entries()].map(([token, count]) => ({ token, count }));
}

function tokenMapOf(list) {
  const map = new Map();
  if (Array.isArray(list)) {
    for (const x of list) {
      if (!x || x.token === undefined) continue;
      map.set(String(x.token), Number(x.count) || 0);
    }
  } else if (typeof list === 'string') {
    for (const x of numbersOf(list)) map.set(x.token, x.count);
  }
  return map;
}

/**
 * 数字/编号锁检查：改写稿是否动了原稿里的数字记号。
 * 只给事实（缺了/多了/次数变了），不自动拒绝——是否改事实由作者决定。
 * 支持传两个文本，或传 numbersOf() 的结果数组。
 */
export function compareNumbers(before, after) {
  const b = tokenMapOf(before);
  const a = tokenMapOf(after);
  const missing = [];
  const added = [];
  const changed = [];
  for (const [token, count] of b) {
    if (!a.has(token)) missing.push({ token, before: count });
    else if (a.get(token) !== count) changed.push({ token, before: count, after: a.get(token) });
  }
  for (const [token, count] of a) {
    if (!b.has(token)) added.push({ token, after: count });
  }
  return { preserved: missing.length === 0 && added.length === 0 && changed.length === 0, missing, added, changed };
}

function severityCountsOf(findings) {
  const counts = {};
  for (const f of findings) {
    const key = String((f && f.severity) || 'unknown');
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function ruleCountsOf(findings) {
  const counts = {};
  for (const f of findings) {
    const key = String((f && f.rule_id) || 'unknown');
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/**
 * 把一次确定性检测的原始结果整理成报告。
 * 只做整理与计数，不修改传入对象。
 */
export function buildDetection({ text = '', redlineHits = [], editing = {}, diagnosis = null, narrative = null } = {}) {
  const hits = Array.isArray(redlineHits) ? redlineHits : [];
  const findings = Array.isArray(editing && editing.findings) ? editing.findings : [];
  const scanned = (editing && editing.scanned) || {};
  return {
    version: AI_FLAVOR_VERSION,
    stats: {
      chars: String(text == null ? '' : text).length,
      paragraphs: Number(scanned.paragraphs) || 0,
    },
    redlines: {
      total: hits.reduce((sum, h) => sum + (Number(h && h.count) || 0), 0),
      hits,
    },
    findings: {
      total: findings.length,
      severity_counts: severityCountsOf(findings),
      rule_counts: ruleCountsOf(findings),
      items: findings,
      skipped: Array.isArray(editing && editing.skipped) ? editing.skipped : [],
    },
    structure: diagnosis || null,
    narrative: narrative || null,
    narrative_status: narrative ? String(narrative.semantic_status || 'deterministic_candidates') : 'not_requested',
    semantic_checks: SEMANTIC_CHECKS,
    numbers: numbersOf(text),
    notes: AI_FLAVOR_NOTES,
  };
}

function hitCountsByPattern(det) {
  const out = {};
  for (const h of Array.isArray(det && det.redlines && det.redlines.hits) ? det.redlines.hits : []) {
    if (!h || h.pattern === undefined) continue;
    const key = String(h.pattern);
    out[key] = (out[key] || 0) + (Number(h.count) || 0);
  }
  return out;
}

function countsOf(det) {
  const src = det && det.findings && det.findings.rule_counts;
  return src && typeof src === 'object' ? { ...src } : {};
}

function compareCounts(beforeMap, afterMap) {
  const resolved = [];
  const introduced = [];
  const remaining = [];
  const keys = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])].sort();
  for (const key of keys) {
    const before = Number(beforeMap[key]) || 0;
    const after = Number(afterMap[key]) || 0;
    if (before > 0 && after < before) resolved.push({ key, before, after });
    if (after > before) introduced.push({ key, before, after });
    if (after > 0) remaining.push({ key, before, after });
  }
  return { resolved, introduced, remaining };
}

function structureSummary(det) {
  const m = det && det.structure && det.structure.measurements ? det.structure.measurements : {};
  return {
    timeline_period_count: Number(m.timeline_period_count) || 0,
    process_shape_clusters: Array.isArray(m.process_shape_clusters) ? m.process_shape_clusters.length : 0,
    crowd_reaction_paragraphs: Array.isArray(m.crowd_reaction_paragraphs) ? m.crowd_reaction_paragraphs.length : 0,
    camera_outside_media: Array.isArray(m.camera && m.camera.outside_media) ? m.camera.outside_media.length : 0,
    pov_active_ratio: m.pov && m.pov.active_ratio !== undefined ? m.pov.active_ratio : null,
  };
}

/**
 * 原稿 vs 改写稿：只给前后计数、减少/新增/残留项、数字锁与结构测量差值。
 * 不输出"通过/不通过"——reduce 数量不等于改好了，残留项仍需模型判读。
 */
export function compareDetections(before, after) {
  if (!before || !after) return null;
  const red = compareCounts(hitCountsByPattern(before), hitCountsByPattern(after));
  const rule = compareCounts(countsOf(before), countsOf(after));
  return {
    chars: {
      before: Number(before.stats && before.stats.chars) || 0,
      after: Number(after.stats && after.stats.chars) || 0,
    },
    redlines: {
      before: Number(before.redlines && before.redlines.total) || 0,
      after: Number(after.redlines && after.redlines.total) || 0,
      ...red,
    },
    findings: {
      before: Number(before.findings && before.findings.total) || 0,
      after: Number(after.findings && after.findings.total) || 0,
      ...rule,
    },
    numbers: compareNumbers(before.numbers || [], after.numbers || []),
    structure: { before: structureSummary(before), after: structureSummary(after) },
  };
}
