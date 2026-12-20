/**
 * ai/editing/redline-catalog.mjs —— 版本化写作红线目录（T15 / 2026-12-19，G1）
 *
 * 把两份来源合并成唯一目录：
 *   1) legacy 默认红线 28 条（原本硬编码在 server.js 的 DEFAULT_REDLINES；kind/pattern/note 原样保留，
 *      现有行为与文案不变）；
 *   2) G6 的有来源 AI 味红线 130 条（ai/editing/ai-flavor-redlines.mjs → SOURCED_AI_FLAVOR_REDLINES，
 *      每条带 key / source_refs / introduced_in）。
 *
 * 每条目录项字段：key、kind、pattern、note、exceptions、source_refs、sourced(bool)、introduced_in。
 *   · legacy：key = `legacy:<kind>:<pattern>`，sourced=false，source_refs=[]，introduced_in='legacy'；
 *   · sourced：key 用 G6 的稳定 key，sourced=true，source_refs 用 G6 的 source_refs，introduced_in 同 G6。
 *
 * 同 kind+pattern 被两份来源同时收录（如 仿佛/微微/缓缓/不禁/一抹/心中一动/眼中闪过）：目录里两条都保留
 * （各有自己的 key），但按 kind+pattern 查询时**legacy 优先**——保持既有红线文案与 OCB 门禁级别不变；
 * 需要取 sourced 那条时请显式传它的 catalog_key。
 *
 * 纯数据 + 纯函数模块：不读库、不写库、不调模型。server.js 的种子、扫描、样式契约都从这里取。
 */
import {
  AI_FLAVOR_CORPUS,
  AI_FLAVOR_REDLINE_VERSION,
  SOURCED_AI_FLAVOR_REDLINES,
  findAiFlavorSource,
} from './ai-flavor-redlines.mjs';
import { AI_FLAVOR_FORMATS } from './ai-flavor-formats.mjs';

/** 目录版本（跟 G6 红线数据版本对齐）。app_settings `redlines_catalog_version` 用它防重复灌入。 */
export const REDLINE_CATALOG_VERSION = String(AI_FLAVOR_REDLINE_VERSION || '2026-12-19.1');

/**
 * legacy 默认红线（与旧 server.js DEFAULT_REDLINES 逐条一致，不改 kind/pattern/note 文案）。
 * 顺序也保持原样：扫描命中排序/展示与历史一致。
 */
const LEGACY_SPECS = [
  { kind: 'word', pattern: '微微', note: 'AI 高频微动作词，尤其“微微一愣/微微一笑”连击，慎用' },
  { kind: 'word', pattern: '缓缓', note: '慢动作万能前缀，易显拖沓' },
  { kind: 'word', pattern: '不禁', note: '典型 AI 腔触发词，慎用' },
  { kind: 'word', pattern: '仿佛', note: '比喻万能引子，一个段落内至多一次' },
  { kind: 'word', pattern: '眸', note: '眸/眼眸/眼底堆砌是 AI 腔重灾区' },
  { kind: 'word', pattern: '嘴角', note: '嘴角微表情模板（勾起/上扬/弧度）' },
  { kind: 'word', pattern: '一抹', note: '“一抹 X”万能量词（神色/笑意/弧度）' },
  { kind: 'word', pattern: '不由得', note: 'AI 腔触发词，慎用' },
  { kind: 'word', pattern: '心中一动', note: '情绪套话' },
  { kind: 'word', pattern: '心念电转', note: '情绪套话' },
  { kind: 'word', pattern: '波澜不惊', note: '装逼套话' },
  { kind: 'word', pattern: '深不可测', note: '装逼套话' },
  { kind: 'word', pattern: '不怒自威', note: '装逼套话' },
  { kind: 'word', pattern: '眼神一凝', note: '反应套话' },
  { kind: 'word', pattern: '沉声道', note: '对话标签套话，改用动作/语气代替' },
  { kind: 'word', pattern: '冷冷道', note: '对话标签套话' },
  { kind: 'word', pattern: '冷哼一声', note: '高频反应模板' },
  { kind: 'word', pattern: '空气仿佛凝固', note: '场景停顿模板句' },
  { kind: 'word', pattern: '时间仿佛静止', note: '场景停顿模板句' },
  { kind: 'phrase', pattern: '眼中闪过', note: '“眼中闪过+神色”万能反应句' },
  { kind: 'phrase', pattern: '眼底掠过', note: '同上' },
  { kind: 'phrase', pattern: '脸上浮现', note: '表情万能句' },
  { kind: 'phrase', pattern: '嘴角勾起一抹', note: '笑容模板句' },
  { kind: 'phrase', pattern: '在这一刻', note: '时间放大模板，慎用' },
  { kind: 'phrase', pattern: '一股强大的气势', note: '气势万能句' },
  { kind: 'phrase', pattern: '一股恐怖的', note: '威压模板' },
  { kind: 'regex', pattern: '(?:眼中|眼底|眸中).{0,8}(?:闪过|掠过|闪过一丝)', note: '“眼中闪过 X”家族' },
  { kind: 'regex', pattern: '浑身一震', note: '“X 浑身一震”型反应模板' },
];

/** 稳定 key：legacy 条目用 `legacy:<kind>:<pattern>`（pattern 原样，不做转义/截断）。 */
export function legacyKeyOf(kind, pattern) {
  return `legacy:${kind}:${pattern}`;
}

export const LEGACY_DEFAULT_REDLINES = Object.freeze(LEGACY_SPECS.map((r) => Object.freeze({
  key: legacyKeyOf(r.kind, r.pattern),
  kind: r.kind,
  pattern: r.pattern,
  note: r.note,
  exceptions: Object.freeze([]),
  source_refs: Object.freeze([]),
  sourced: false,
  introduced_in: 'legacy',
})));

const SOURCED_ENTRIES = Object.freeze((Array.isArray(SOURCED_AI_FLAVOR_REDLINES) ? SOURCED_AI_FLAVOR_REDLINES : []).map((r) => Object.freeze({
  key: String(r.key || `sourced:${r.kind}:${r.pattern}`),
  kind: String(r.kind || 'word'),
  pattern: String(r.pattern || ''),
  note: String(r.note || ''),
  exceptions: Object.freeze(Array.isArray(r.exceptions) ? r.exceptions.map((x) => String(x)) : []),
  source_refs: Object.freeze(Array.isArray(r.source_refs) ? r.source_refs.map((x) => String(x)) : []),
  sourced: true,
  introduced_in: String(r.introduced_in || REDLINE_CATALOG_VERSION),
})));

/** 版本化目录：legacy 在前（保持旧顺序），sourced 在后（G6 顺序）。一共 28 + 130 条。 */
export const REDLINE_CATALOG = Object.freeze([...LEGACY_DEFAULT_REDLINES, ...SOURCED_ENTRIES]);

const BY_KEY = new Map(REDLINE_CATALOG.map((e) => [e.key, e]));
const LEGACY_BY_KIND_PATTERN = new Map(LEGACY_DEFAULT_REDLINES.map((e) => [`${e.kind}:${e.pattern}`, e]));
const SOURCED_BY_KIND_PATTERN = new Map(SOURCED_ENTRIES.map((e) => [`${e.kind}:${e.pattern}`, e]));

/**
 * 按 key 或 kind+pattern 查目录项。
 * · 给了 key 且命中，并且该目录项的 kind/pattern 与行内容一致 → 返回该条（允许显式取 sourced 那条）；
 * · 若行内容已被作者改过（kind/pattern 与 key 指向的目录项不一致）→ 丢弃旧 key，改用 kind+pattern 重查；
 *   重查不到即视为作者自定义（返回 null），不能沿用旧来源与 sourced 标记（CR-23）；
 * · 按 kind+pattern 查：legacy 优先（与 listRedlines 去重优先级一致），其次 sourced。
 */
export function catalogEntryFor(kind, pattern, key = '') {
  const k = String(key || '').trim();
  const kp = `${String(kind || '')}:${String(pattern || '')}`;
  const byKey = k ? BY_KEY.get(k) : null;
  if (byKey && byKey.kind === String(kind || '') && byKey.pattern === String(pattern || '')) return byKey;
  return LEGACY_BY_KIND_PATTERN.get(kp) || SOURCED_BY_KIND_PATTERN.get(kp) || null;
}

/** 目录里是否有这个 sourced 条目（按 kind+pattern，legacy 优先；用于升级时不与 legacy 撞车）。 */
export function legacyEntryFor(kind, pattern) {
  return LEGACY_BY_KIND_PATTERN.get(`${String(kind || '')}:${String(pattern || '')}`) || null;
}

/**
 * 把目录项的 source_refs 解析成来源明细（最多前几条，默认 4）。
 * @returns {{id:string,url:string,title:string,quote:string,status:string}[]}
 */
export function sourceDetailsOf(entry, limit = 4) {
  const refs = Array.isArray(entry?.source_refs) ? entry.source_refs : [];
  const out = [];
  if (!refs.length) return out;
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 4;
  for (const ref of refs) {
    if (out.length >= max) break;
    const s = findAiFlavorSource(String(ref));
    if (!s) continue;
    out.push({
      id: String(s.id || ref),
      url: String(s.url || ''),
      title: String(s.title || ''),
      quote: String(s.quote || ''),
      status: String(s.status || ''),
    });
  }
  return out;
}

/**
 * 解析一条红线行的目录来源信息（listRedlines / scanAgainstRedlines 共用）：
 * 行自带 catalog_key 时优先按 key 认（作品级覆盖行不要求带 key → 按 kind+pattern 关联）。
 * @returns {{catalog_key:string, sourced:boolean, source_refs:string[], sources:object[], entry:object|null}}
 */
export function provenanceOf(kind, pattern, catalogKey = '', { limit = 3 } = {}) {
  const rawKey = String(catalogKey || '').trim();
  // 必须走 catalogEntryFor 的 kind/pattern 一致性校验：作者改过 pattern 后，
  // 旧 catalog_key 不再能赋予它来源与 sourced 标记（CR-23）。
  const entry = catalogEntryFor(kind, pattern, rawKey);
  return {
    catalog_key: entry ? entry.key : '',
    sourced: Boolean(entry && entry.sourced === true),
    source_refs: entry && Array.isArray(entry.source_refs) ? [...entry.source_refs] : [],
    sources: entry && entry.sourced === true ? sourceDetailsOf(entry, limit) : [],
    entry: entry || null,
  };
}

// ── format 规则（AI 味格式）──────────────────────────────────────────────────

export const KNOWN_FORMAT_IDS = Object.freeze(Object.keys(AI_FLAVOR_FORMATS));

/** 给 format 规则一个短显示名（紧凑渲染用；不把 `format:markdown-bold` 这种 id 直接塞进提示词）。 */
export const FORMAT_SHORT_LABELS = Object.freeze({
  'markdown-bold': 'Markdown 加粗',
  'markdown-bullet-list': 'Markdown 列表',
  'inline-header-list': '行内标题列表',
  'title-case-heading': '英文标题 Title Case',
  'emoji-decorated-line': '装饰表情符号',
  'em-dash-overuse': '长破折号滥用',
  'ordinal-sequence-cn': '首先/其次/最后',
  'list-of-three-en': '英文三项并列',
});

/** `format:<id>` 是否属于已知格式（未知 id 的保存/扫描策略由调用方决定；这里只给判据）。 */
export function isValidFormatPattern(pattern) {
  const m = /^format:([a-z0-9-]+)$/.exec(String(pattern == null ? '' : pattern).trim());
  if (!m) return false;
  return Object.prototype.hasOwnProperty.call(AI_FLAVOR_FORMATS, m[1]);
}

export function formatDisplayLabel(pattern) {
  const raw = String(pattern == null ? '' : pattern).trim();
  const m = /^format:([a-z0-9-]+)$/.exec(raw);
  if (!m) return raw;
  if (FORMAT_SHORT_LABELS[m[1]]) return FORMAT_SHORT_LABELS[m[1]];
  const meta = AI_FLAVOR_FORMATS[m[1]];
  const desc = meta && meta.description ? String(meta.description).trim() : '';
  return desc ? desc.slice(0, 24) : m[1];
}

/** 来源台账统计（测试/审计用）：语料来源条数与规则条数。 */
export function corpusStats() {
  const redlines = Array.isArray(AI_FLAVOR_CORPUS?.redlines) ? AI_FLAVOR_CORPUS.redlines : [];
  const sources = Array.isArray(AI_FLAVOR_CORPUS?.sources) ? AI_FLAVOR_CORPUS.sources : [];
  return {
    version: REDLINE_CATALOG_VERSION,
    catalog_total: REDLINE_CATALOG.length,
    legacy_total: LEGACY_DEFAULT_REDLINES.length,
    sourced_total: SOURCED_ENTRIES.length,
    corpus_sources: sources.length,
    corpus_redlines: redlines.length,
  };
}
