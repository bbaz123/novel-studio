/**
 * ai/canon/store.mjs —— 设定变更集（change set）存储与执行（契约 §2/§3/§4，G1）
 *
 * 职责：
 *   · create / append / revise / apply / discard / revert / feedback；
 *   · 题材边界是唯一内容硬门禁：创建、追加、作者编辑、应用时都用 `genreViolationOf` 复验，
 *     越界 → 抛 CanonError（中文原因），不写任何业务行；
 *   · apply 支持全部 target/op 与回滚：修改前把目标完整行写入 before_json，应用后写回 after_json；
 *     角色 remove 是归档（archived=1），伏笔 add/update/resolve/remove 按契约落 story_events；
 *   · 事务：`applyChangeSetTx` **不开事务**（由 adopt 的 withTx / OCB commit 的 withTx 复用）；
 *     其它写方法用注入的 `withTx`（db.js 的深度感知事务原语：嵌套走 SAVEPOINT，不会
 *     "cannot start a transaction within a transaction"）。
 *
 * 不 import server.js / db.js：所有依赖（db/prepare/now/withTx）由调用方注入，
 * 离线测试可用临时库直接构造 store。
 */
import {
  normalizeChanges, normalizeDecisions, effectiveAfter, applyDecisionEdit, changeTextForBoundary,
  describeChange, buildChangesBlock, WRITABLE_FIELDS, TARGET_LABELS, OP_LABELS, KNOWLEDGE_STATES,
  strictPositiveIntOrNull,
} from './changes.mjs';
import { resolveWorkContract, genreViolationOf } from '../genre/contract.mjs';

export class CanonError extends Error {
  constructor(code, message, { status = 400, errors = null, detail = null } = {}) {
    super(message);
    this.name = 'CanonError';
    this.code = code;
    this.status = status;
    if (errors) this.errors = errors;
    if (detail) this.detail = detail;
  }
}

const fail = (code, message, opts) => { throw new CanonError(code, message, opts); };
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
/** 读取自有属性（P3-01：不读继承属性，避免原型链上的字段绕过校验或混进写入）。 */
const hasField = (obj, key) => own(obj, key) && obj[key] !== undefined;
const textOf = (v) => (v === undefined || v === null ? '' : String(v).trim());
// NR-27：正整数 id 只认 number 安全整数或纯数字字符串（拒绝 true / [1] / '1e2' 被 Number 强转）。
const intOrNull = (v) => strictPositiveIntOrNull(v);
const parseJson = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(String(raw));
    return v === undefined ? fallback : v;
  } catch (_) {
    return fallback;
  }
};
const parseJsonLoose = (raw, fallback = '') => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  try { return JSON.parse(String(raw)); } catch (_) { return String(raw); }
};
const jsonStr = (v) => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch (_) { return ''; }
};

// 各表完整列清单：restoreRow 按这份清单还原整行（不信任 before_json 里的未知键）。
const COLUMNS = {
  characters: ['id', 'work_id', 'name', 'identity', 'appearance', 'personality', 'background', 'status', 'avatar_color', 'mes_example', 'tags', 'system_prompt', 'aliases', 'archived', 'created_at', 'updated_at'],
  character_relations: ['id', 'work_id', 'from_character_id', 'to_character_id', 'relation', 'description'],
  character_knowledge: ['id', 'work_id', 'character_id', 'fact_id', 'fact_key', 'state', 'learned_chapter_id', 'learned_chapter_index', 'learned_scene_index', 'story_time', 'source', 'note', 'created_at'],
  world_entries: ['id', 'work_id', 'title', 'content', 'keywords', 'is_pinned', 'priority', 'position', 'created_at', 'updated_at'],
  terms: ['id', 'work_id', 'category_id', 'title', 'content', 'tags', 'created_at', 'updated_at'],
  plotlines: ['id', 'work_id', 'title', 'kind', 'summary', 'position', 'created_at', 'updated_at'],
  story_events: ['id', 'work_id', 'chapter_id', 'kind', 'summary', 'payload', 'foreshadow_status', 'resolves_event_id', 'dedup_key', 'created_at'],
  story_memories: ['id', 'work_id', 'summary', 'updated_at'],
};

const TARGET_TABLE = {
  character: 'characters',
  character_relation: 'character_relations',
  character_knowledge: 'character_knowledge',
  world_entry: 'world_entries',
  term: 'terms',
  plotline: 'plotlines',
  foreshadow: 'story_events',
  story_event: 'story_events',
  story_memory: 'story_memories',
};

// 判定"目标是否已被后续变更修改"时比较的业务列（排除时间戳；updated_at 只看时间变化会误报）。
const COMPARE_FIELDS = {
  character: ['name', 'identity', 'appearance', 'personality', 'background', 'status', 'avatar_color', 'mes_example', 'tags', 'system_prompt', 'aliases', 'archived'],
  character_relation: ['from_character_id', 'to_character_id', 'relation', 'description'],
  character_knowledge: ['character_id', 'fact_id', 'fact_key', 'state', 'learned_chapter_id', 'learned_chapter_index', 'learned_scene_index', 'story_time', 'source', 'note'],
  world_entry: ['title', 'content', 'keywords', 'is_pinned', 'priority', 'position'],
  term: ['category_id', 'title', 'content', 'tags'],
  plotline: ['title', 'kind', 'summary', 'position'],
  foreshadow: ['chapter_id', 'kind', 'summary', 'payload', 'foreshadow_status', 'resolves_event_id'],
  story_event: ['chapter_id', 'kind', 'summary', 'payload', 'foreshadow_status', 'resolves_event_id'],
  story_memory: ['summary'],
};

function normalizeDeps(opts = {}) {
  const db = opts.db;
  if (!db) throw new TypeError('createCanonStore 需要 db（node:sqlite DatabaseSync）');
  const prepare = typeof opts.prepare === 'function' ? opts.prepare : (sql) => db.prepare(sql);
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  const withTx = typeof opts.withTx === 'function' ? opts.withTx : (fn) => fn();
  return { db, prepare, now, withTx };
}

// ── 行 ↔ 公共对象 ───────────────────────────────────────────────────────────

function publicItem(row) {
  if (!row) return null;
  const lookup = parseJson(row.lookup_json, {});
  const before = parseJson(row.before_json, {});
  const after = parseJson(row.after_json, {});
  const authorValue = row.author_value_json ? parseJsonLoose(row.author_value_json, '') : '';
  let effective = after;
  if (row.author_action === 'edit' && row.author_value_json) {
    effective = effectiveAfter(after, { action: 'edit', value: authorValue }, row.target);
  }
  return {
    id: Number(row.id),
    change_set_id: Number(row.change_set_id),
    work_id: Number(row.work_id),
    seq: Number(row.seq) || 0,
    op: row.op,
    target: row.target,
    name: row.name || '',
    target_id: row.target_id === null || row.target_id === undefined ? null : Number(row.target_id),
    lookup_json: row.lookup_json || '{}',
    lookup: isPlainObject(lookup) ? lookup : {},
    before_json: row.before_json || '{}',
    before: isPlainObject(before) ? before : {},
    after_json: row.after_json || '{}',
    after: isPlainObject(after) ? after : {},
    effective_after: isPlainObject(effective) ? effective : {},
    reason: row.reason || '',
    evidence: row.evidence || '',
    author_action: row.author_action || '',
    author_value_json: row.author_value_json || '',
    author_value: authorValue,
    author_note: row.author_note || '',
    applied_entity_id: row.applied_entity_id === null || row.applied_entity_id === undefined ? null : Number(row.applied_entity_id),
    created_at: row.created_at || '',
  };
}

function publicSet(row, items) {
  if (!row) return null;
  return {
    id: Number(row.id),
    work_id: Number(row.work_id),
    chapter_id: row.chapter_id === null || row.chapter_id === undefined ? null : Number(row.chapter_id),
    run_id: row.run_id || '',
    mode: row.mode || 'manual',
    status: row.status || 'draft',
    revision: Number(row.revision) || 1,
    summary: row.summary || '',
    source_text_sha: row.source_text_sha || '',
    created_at: row.created_at || '',
    updated_at: row.updated_at || '',
    applied_at: row.applied_at || '',
    items: (items || []).map(publicItem),
  };
}

function publicFeedback(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    work_id: Number(row.work_id),
    chapter_id: row.chapter_id === null || row.chapter_id === undefined ? null : Number(row.chapter_id),
    change_set_id: row.change_set_id === null || row.change_set_id === undefined ? null : Number(row.change_set_id),
    change_item_id: row.change_item_id === null || row.change_item_id === undefined ? null : Number(row.change_item_id),
    target: row.target || '',
    action: row.action || '',
    ai_value: row.ai_value_json ? parseJsonLoose(row.ai_value_json, '') : '',
    author_value: row.author_value_json ? parseJsonLoose(row.author_value_json, '') : '',
    author_note: row.author_note || '',
    ai_value_json: row.ai_value_json || '',
    author_value_json: row.author_value_json || '',
    created_at: row.created_at || '',
  };
}

// ── 基础读取 ─────────────────────────────────────────────────────────────────

function getSetRow(ctx, id) {
  return ctx.prepare('SELECT * FROM setting_change_sets WHERE id = ?').get(Number(id)) || null;
}
function listItemRows(ctx, setId) {
  return ctx.prepare('SELECT * FROM setting_change_items WHERE change_set_id = ? ORDER BY seq ASC, id ASC').all(Number(setId));
}
function getItemRow(ctx, itemId) {
  return ctx.prepare('SELECT * FROM setting_change_items WHERE id = ?').get(Number(itemId)) || null;
}
function readSetPublic(ctx, id) {
  const row = getSetRow(ctx, id);
  if (!row) return null;
  return publicSet(row, listItemRows(ctx, id));
}
function workRowOf(ctx, workId) {
  return ctx.prepare('SELECT * FROM works WHERE id = ?').get(Number(workId)) || null;
}
function requireWork(ctx, workId) {
  const w = workRowOf(ctx, workId);
  if (!w) fail('WORK_NOT_FOUND', `作品 #${workId} 不存在`, { status: 404 });
  return w;
}
function requireChapterOfWork(ctx, chapterId, workId) {
  if (chapterId === null || chapterId === undefined) return null;
  const ch = ctx.prepare('SELECT * FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!ch) fail('CHAPTER_NOT_FOUND', `章节 #${chapterId} 不存在`, { status: 404 });
  if (Number(ch.work_id) !== Number(workId)) fail('CROSS_WORK_CHAPTER', `章节 #${chapterId} 不属于作品 #${workId}`, { status: 400 });
  return ch;
}

// ── 引用型 id 的校验（CR-11）：data.chapter_id / data.category_id 必须同作品存在、类型合法 ──

function validateChapterIdRef(ctx, workId, raw, currentChapterId, label = 'data.chapter_id') {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = intOrNull(raw);
  if (n === null) {
    fail('INVALID_CHAPTER_ID', `${label} 必须是正整数（收到 ${JSON.stringify(raw)}）`, { status: 400 });
  }
  let ch;
  try {
    ch = requireChapterOfWork(ctx, n, workId);
  } catch (e) {
    if (e && e.code === 'CHAPTER_NOT_FOUND') fail('INVALID_CHAPTER_ID', `${label}=${n} 指向的章节不存在`, { status: 400 });
    throw e;
  }
  if (currentChapterId !== null && currentChapterId !== undefined) {
    const cur = ctx.prepare('SELECT id, position FROM chapters WHERE id = ?').get(Number(currentChapterId)) || null;
    if (cur) {
      const curPos = Number(cur.position) || 0;
      const pos = Number(ch.position) || 0;
      // 有有效 position 时按 position 判先后；测试/旧库里 position 常为 0，退回 id 顺序。
      const beyond = (curPos > 0 && pos > 0) ? pos > curPos : Number(ch.id) > Number(cur.id);
      if (beyond) {
        fail('INVALID_CHAPTER_ID', `${label}=${n} 越过当前章 #${cur.id}（不得把设定归到后续章节）`, { status: 400 });
      }
    }
  }
  return n;
}

function validateCategoryIdRef(ctx, workId, raw, label = 'data.category_id') {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = intOrNull(raw);
  if (n === null) {
    fail('INVALID_CATEGORY_ID', `${label} 必须是正整数（收到 ${JSON.stringify(raw)}）`, { status: 400 });
  }
  const cat = ctx.prepare('SELECT id, work_id FROM categories WHERE id = ?').get(n);
  if (!cat) fail('INVALID_CATEGORY_ID', `${label}=${n} 指向的分类不存在`, { status: 400 });
  if (Number(cat.work_id) !== Number(workId)) fail('INVALID_CATEGORY_ID', `分类 #${n} 不属于作品 #${workId}`, { status: 400 });
  return n;
}

/**
 * 校验 resolves_event_id 引用（NR-02）：必须同作品存在、不得自引用、类型匹配——
 *   · foreshadow 的 resolves_event_id 指向回收它的事件（kind≠foreshadow）；
 *   · story_event 的 resolves_event_id 指向被它回收的伏笔（kind=foreshadow）。
 * add / update / 作者 edit / resolve 全部走这一处（旧实现只有 resolve 的 apply 做了部分校验）。
 */
function validateResolvesEventRef(ctx, workId, target, raw, { selfId = null } = {}) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = intOrNull(raw);
  if (n === null) {
    fail('INVALID_ID', `resolves_event_id 必须是正整数（收到 ${JSON.stringify(raw)}）`, { status: 400 });
  }
  if (selfId !== null && selfId !== undefined && Number(selfId) === n) {
    fail('INVALID_RESOLVES_REF', `resolves_event_id=${n} 不能指向自身`, { status: 400 });
  }
  const ev = ctx.prepare('SELECT id, work_id, kind FROM story_events WHERE id = ?').get(n);
  if (!ev || Number(ev.work_id) !== Number(workId)) {
    fail('ENTITY_NOT_FOUND', `resolves_event_id=${n} 指向的事件不存在或不属于该作品`, { status: 404 });
  }
  if (target === 'foreshadow' && String(ev.kind) === 'foreshadow') {
    fail('INVALID_RESOLVES_REF', `resolves_event_id=${n} 是伏笔事件：伏笔的 resolves_event_id 必须指向回收它的事件（kind≠foreshadow）`, { status: 400 });
  }
  if (target === 'story_event' && String(ev.kind) !== 'foreshadow') {
    fail('INVALID_RESOLVES_REF', `resolves_event_id=${n} 不是伏笔事件（kind=${ev.kind}）：故事事件的 resolves_event_id 必须指向伏笔`, { status: 400 });
  }
  return n;
}

/** 在写入/预览前校验数据里的引用字段（存在性 + 同作品 + 不得越过当前章），非法值抛 CanonError 400/404。 */
function validateWriteRefs(ctx, workId, target, data, currentChapterId, { selfId = null } = {}) {
  if (!isPlainObject(data)) return;
  if (target === 'term' && hasField(data, 'category_id')) validateCategoryIdRef(ctx, workId, data.category_id);
  if ((target === 'foreshadow' || target === 'story_event') && hasField(data, 'chapter_id')) {
    validateChapterIdRef(ctx, workId, data.chapter_id, currentChapterId);
  }
  if ((target === 'foreshadow' || target === 'story_event') && hasField(data, 'resolves_event_id')) {
    validateResolvesEventRef(ctx, workId, target, data.resolves_event_id, { selfId });
  }
}

// ── 题材边界复验 ─────────────────────────────────────────────────────────────

function boundaryCheckText(ctx, workId, text, { label = '变更', index = -1 } = {}) {
  if (!text || !String(text).trim()) return;
  const contract = resolveWorkContract(workRowOf(ctx, workId) || {});
  const v = genreViolationOf(contract, text);
  if (v) {
    fail('GENRE_BOUNDARY_VIOLATION', `${label}越过题材边界：${v.message}`, {
      status: 400,
      errors: [{ index, code: v.code, message: v.message, terms: v.terms }],
      detail: { index, terms: v.terms, genre: v.genre, world_mode: v.world_mode },
    });
  }
}

/**
 * 创建/追加期题材边界扫描文本：只扫"本次真正会写入的内容"（与 apply 期口径统一，CR-02 / NR-05）。
 *   · 新建 add（before 无既有行）：写到实体上的新内容（data + 由 data/name/lookup 派生出的名称/关系端点/事实键）；
 *   · update / 命中既有行的 add（upsert）：只扫 after 相对 before 真正变化的字段——
 *     同名 add / update 原样回显既有含禁词字段（值未变化、apply 不会写）不再阻断建集；
 *   · remove / resolve：不写入新文本，只扫显式 data（通常为空或仅 id 类字段）。
 */
function boundaryTextForChange(ch) {
  if (!ch || typeof ch !== 'object') return '';
  const data = isPlainObject(ch.data) ? ch.data : {};
  const lk = isPlainObject(ch.lookup) ? ch.lookup : {};
  if (ch.op === 'add') {
    if (ch.target === 'character_relation') {
      const from = hasField(data, 'from') ? data.from : lk.from;
      const to = hasField(data, 'to') ? data.to : lk.to;
      const relation = hasField(data, 'relation') ? data.relation : lk.relation;
      return changeTextForBoundary({ data: { ...data, from, to, relation } });
    }
    if (ch.target === 'character_knowledge') {
      const character = hasField(data, 'character') ? data.character : lk.character;
      const factKey = textOf(data.fact_key) || textOf(lk.fact_key);
      return changeTextForBoundary({ data: { ...data, character, fact_key: factKey } });
    }
    return changeTextForBoundary({ name: ch.name, data });
  }
  return changeTextForBoundary({ data });
}

/** 创建期题材复验文本（NR-05）：用 preview 的 before/after 做差异收缩，口径与 apply 期一致。 */
function boundaryTextForPreview(ch, preview) {
  if (!ch || typeof ch !== 'object') return '';
  if (ch.op === 'remove' || ch.op === 'resolve') {
    return changeTextForBoundary({ data: isPlainObject(ch.data) ? ch.data : {} });
  }
  const before = preview && isPlainObject(preview.before) ? preview.before : {};
  const after = preview && isPlainObject(preview.after) ? preview.after : {};
  if (ch.op === 'add' && !(Number(before.id) > 0)) {
    // 新建 add：没有既有行可比，按原口径扫全量（data + 派生名称/关系端点/事实键）。
    return boundaryTextForChange(ch);
  }
  return effectiveBoundaryText(ch.target, ch.op, after, before);
}

function assertGenreBoundary(ctx, workId, changes, { label = '变更', previews = null } = {}) {
  for (let i = 0; i < changes.length; i += 1) {
    const ch = changes[i];
    const text = previews ? boundaryTextForPreview(ch, previews[i]) : boundaryTextForChange(ch);
    boundaryCheckText(ctx, workId, text, { label: `${label}第 ${i + 1} 条（${describeChange(ch)}）`, index: i });
  }
}

function assertChangedValueBoundary(ctx, workId, changed, { label = '作者编辑值', index = -1 } = {}) {
  const text = changeTextForBoundary({ data: changed });
  boundaryCheckText(ctx, workId, text, { label, index });
}

// ── 定位辅助 ─────────────────────────────────────────────────────────────────

function findCharacterByAny(ctx, workId, { id, name }) {
  if (id) {
    const row = ctx.prepare('SELECT * FROM characters WHERE id = ? AND work_id = ?').get(Number(id), Number(workId));
    if (!row) fail('ENTITY_NOT_FOUND', `角色 #${id} 不存在或不属于该作品`, { status: 404 });
    return row;
  }
  const n = textOf(name);
  if (!n) return null;
  let rows = ctx.prepare('SELECT * FROM characters WHERE work_id = ? AND name = ? ORDER BY archived ASC, id ASC').all(Number(workId), n);
  if (!rows.length) rows = ctx.prepare('SELECT * FROM characters WHERE work_id = ? AND lower(name) = lower(?) ORDER BY archived ASC, id ASC').all(Number(workId), n);
  return rows[0] || null;
}

function requireCharacterByAny(ctx, workId, locator, label = '角色') {
  const row = findCharacterByAny(ctx, workId, locator);
  if (!row) {
    const n = textOf(locator.name);
    const hint = !locator.id && !n ? '缺少定位信息（id 或 name）' : (locator.id ? `#${locator.id}` : `「${n}」`);
    fail('ENTITY_NOT_FOUND', `${label} ${hint} 不存在或不属于该作品`, { status: 404 });
  }
  return row;
}

/**
 * 同一批变更里的前置依赖：AI 常在同一个 change set 里先 add 角色、再 add 关系/知识，
 * 甚至 add 后再 update/resolve。预览时这些实体还没落库——允许按"批次内前面已出现的 add"解析，
 * 真正的写入仍按 seq 顺序执行（apply 时前面的 add 已经落库）。跨批次不会命中（pending 为空）。
 */
function pendingItemOf(pending, target, matcher = {}) {
  if (!Array.isArray(pending) || pending.length === 0) return null;
  const foreshadowCandidates = [];
  for (const p of pending) {
    if (p.target !== target || p.op !== 'add') continue;
    const d = isPlainObject(p.data) ? p.data : {};
    if (target === 'character' && matcher.name && textOf(d.name || p.name) === matcher.name) return p;
    if ((target === 'world_entry' || target === 'term' || target === 'plotline') && matcher.name && textOf(d.title || p.name) === matcher.name) return p;
    if (target === 'foreshadow' && matcher.summary) {
      const pendingSummary = textOf(d.summary || p.name);
      if (pendingSummary === matcher.summary) return p;
      if (normalizeSummaryText(pendingSummary) === normalizeSummaryText(matcher.summary)) return p;
      foreshadowCandidates.push(p);
    }
    if (target === 'character_relation' && matcher.from && matcher.to) {
      const lk = isPlainObject(p.lookup) ? p.lookup : {};
      if (textOf(lk.from) === matcher.from && textOf(lk.to) === matcher.to) return p;
    }
    if (target === 'character_knowledge' && matcher.factKey) {
      const lk = isPlainObject(p.lookup) ? p.lookup : {};
      const ch = textOf(lk.character || d.character);
      const fk = textOf(d.fact_key || lk.fact_key);
      if ((!matcher.character || ch === matcher.character) && fk === matcher.factKey) return p;
    }
    if (target === 'story_memory') return p;
  }
  if (target === 'foreshadow' && matcher.summary && foreshadowCandidates.length) {
    return pickUniqueCharMatch(foreshadowCandidates, (p) => textOf((isPlainObject(p.data) ? p.data.summary : '') || p.name), matcher.summary);
  }
  return null;
}

function pendingCharacterOf(pending, name) {
  const hit = pendingItemOf(pending, 'character', { name });
  if (!hit) return null;
  const d = isPlainObject(hit.data) ? hit.data : {};
  return { id: null, name: textOf(d.name || hit.name) };
}

/** 角色/关系端点定位器：对象必须先判 isPlainObject，空对象 {}/非法类型视为"未提供"（P3-02）。 */
function endpointLocatorOf(raw) {
  if (raw === undefined || raw === null || raw === '') return { id: null, name: '' };
  if (isPlainObject(raw)) {
    return { id: intOrNull(raw.id), name: textOf(raw.name) || textOf(raw.title) };
  }
  if (typeof raw === 'number') {
    const n = intOrNull(raw);
    return n !== null ? { id: n, name: '' } : { id: null, name: '' };
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { id: null, name: '' };
    if (/^\d+$/.test(text)) {
      const n = intOrNull(text);
      return n !== null ? { id: n, name: '' } : { id: null, name: '' };
    }
    return { id: null, name: text };
  }
  return { id: null, name: '' };
}

function relationEndpointsOf(lookup, data, ctx, workId, pending = null) {
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  const endpoint = (side) => {
    const ids = side === 'from' ? ['from_id', 'fromId'] : ['to_id', 'toId'];
    for (const k of ids) {
      const n = intOrNull(lk[k]);
      if (n !== null) return { id: n, name: '' };
    }
    let raw = lk[side];
    if (raw === undefined && d[side] !== undefined) raw = d[side];
    return endpointLocatorOf(raw);
  };
  const from = endpoint('from');
  const to = endpoint('to');
  const resolveEnd = (ep, label) => {
    if (!ep.id && !ep.name) return null;
    if (ep.id) return requireCharacterByAny(ctx, workId, { id: ep.id, name: '' }, label);
    const hit = findCharacterByAny(ctx, workId, { id: null, name: ep.name });
    if (hit) return hit;
    const pendingHit = pendingCharacterOf(pending, ep.name);
    if (pendingHit) return pendingHit;
    return requireCharacterByAny(ctx, workId, { id: null, name: ep.name }, label);
  };
  const fromRow = resolveEnd(from, '关系起点角色');
  const toRow = resolveEnd(to, '关系终点角色');
  return { fromRow, toRow, from, to };
}

function locateRelation(ctx, workId, { id, lookup, data }) {
  if (id) {
    const row = ctx.prepare('SELECT * FROM character_relations WHERE id = ? AND work_id = ?').get(Number(id), Number(workId));
    if (!row) fail('ENTITY_NOT_FOUND', `角色关系 #${id} 不存在或不属于该作品`, { status: 404 });
    return row;
  }
  const lk = isPlainObject(lookup) ? lookup : {};
  const { fromRow, toRow } = relationEndpointsOf(lk, data, ctx, workId);
  // 空对象/不支持的类型不再被 String(raw) 变成 "[object Object]" 混过校验：端点缺失直接 400。
  if (!fromRow || !toRow) fail('MISSING_LOCATOR', '缺少角色关系定位信息：需要 lookup.from + lookup.to（或 id）', { status: 400 });
  const relationFilter = textOf(lk.relation);
  let rows = ctx.prepare('SELECT * FROM character_relations WHERE work_id = ? AND from_character_id = ? AND to_character_id = ? ORDER BY id ASC')
    .all(Number(workId), Number(fromRow.id), Number(toRow.id));
  if (relationFilter) rows = rows.filter((r) => String(r.relation || '') === relationFilter);
  if (!rows.length) fail('ENTITY_NOT_FOUND', `角色关系（${fromRow.name} → ${toRow.name}${relationFilter ? ` · ${relationFilter}` : ''}）不存在`, { status: 404 });
  if (rows.length > 1) fail('AMBIGUOUS_ENTITY', `角色关系（${fromRow.name} → ${toRow.name}）匹配到 ${rows.length} 条，请用 id 指定`, { status: 400 });
  return rows[0];
}

function knowledgeCharacterOf(lookup, data, ctx, workId) {
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  for (const src of [lk, d]) {
    for (const k of ['character_id', 'characterId']) {
      const n = intOrNull(src[k]);
      if (n !== null) return requireCharacterByAny(ctx, workId, { id: n, name: '' }, '知识边界角色');
    }
  }
  for (const src of [lk, d]) {
    const loc = endpointLocatorOf(src.character);
    if (loc.id !== null || loc.name) return requireCharacterByAny(ctx, workId, { id: loc.id, name: loc.name }, '知识边界角色');
  }
  return null;
}

function locateKnowledge(ctx, workId, { id, lookup, data }) {
  if (id) {
    const row = ctx.prepare('SELECT * FROM character_knowledge WHERE id = ? AND work_id = ?').get(Number(id), Number(workId));
    if (!row) fail('ENTITY_NOT_FOUND', `角色知识边界 #${id} 不存在或不属于该作品`, { status: 404 });
    return row;
  }
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  const character = knowledgeCharacterOf(lk, d, ctx, workId);
  const factKey = textOf(d.fact_key) || textOf(lk.fact_key);
  if (!character || !factKey) fail('MISSING_LOCATOR', '缺少角色知识边界定位信息：需要 character（lookup.character 或 data.character）与 fact_key');
  const row = ctx.prepare('SELECT * FROM character_knowledge WHERE work_id = ? AND character_id = ? AND fact_key = ? ORDER BY id ASC LIMIT 1')
    .get(Number(workId), Number(character.id), factKey);
  if (!row) fail('ENTITY_NOT_FOUND', `角色「${character.name}」的知识边界「${factKey}」不存在`, { status: 404 });
  return row;
}

function locateByTitle(ctx, table, target, workId, { id, name, lookup, data }) {
  const label = TARGET_LABELS[target] || target;
  if (id) {
    const row = ctx.prepare(`SELECT * FROM ${table} WHERE id = ? AND work_id = ?`).get(Number(id), Number(workId));
    if (!row) fail('ENTITY_NOT_FOUND', `${label} #${id} 不存在或不属于该作品`, { status: 404 });
    return row;
  }
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  const title = textOf(name) || textOf(d.title) || textOf(lk.title) || textOf(lk.name);
  if (!title) fail('MISSING_LOCATOR', `缺少${label}定位信息（id 或 name/title）`);
  const row = ctx.prepare(`SELECT * FROM ${table} WHERE work_id = ? AND title = ? ORDER BY id ASC LIMIT 1`).get(Number(workId), title);
  if (!row) fail('ENTITY_NOT_FOUND', `${label}「${title}」不存在`, { status: 404 });
  return row;
}

function normalizeSummaryText(text) {
  return String(text || '').replace(/[\s\u3000，。、；：！？,.;:!?"'“”‘’（）()【】\[\]《》<>—\-…·~`]/g, '').toLowerCase();
}

function charContainmentScore(query, candidate) {
  const q = normalizeSummaryText(query);
  const c = normalizeSummaryText(candidate);
  if (q.length < 6 || !c) return 0;
  const chars = [...new Set(q)];
  if (!chars.length) return 0;
  let hit = 0;
  for (const ch of chars) if (c.includes(ch)) hit += 1;
  return hit / chars.length;
}

/** 模型常用简写定位刚新增的伏笔；字符包含度高且唯一最佳时才认，歧义/低分不猜。 */
function pickUniqueCharMatch(rows, textOfRow, query) {
  const scored = [];
  for (const row of rows) {
    const score = charContainmentScore(query, textOfRow(row));
    if (score >= 0.85) scored.push({ row, score });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.1) return null;
  return scored[0].row;
}

function searchForeshadowRows(ctx, workId) {
  return ctx.prepare(`
    SELECT * FROM story_events WHERE work_id = ? AND kind = 'foreshadow'
    ORDER BY CASE WHEN foreshadow_status IN ('', 'open') THEN 0 ELSE 1 END ASC, id ASC
  `).all(Number(workId));
}

function locateForeshadow(ctx, workId, { id, name, lookup, data }) {
  if (id) {
    const row = ctx.prepare("SELECT * FROM story_events WHERE id = ? AND work_id = ? AND kind = 'foreshadow'").get(Number(id), Number(workId));
    if (!row) fail('ENTITY_NOT_FOUND', `伏笔 #${id} 不存在或不属于该作品`, { status: 404 });
    return row;
  }
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  const summary = textOf(name) || textOf(d.summary) || textOf(lk.summary) || textOf(lk.name);
  if (!summary) fail('MISSING_LOCATOR', '缺少伏笔定位信息（id 或 name/summary）');
  const rows = searchForeshadowRows(ctx, workId);
  let hit = rows.find((r) => textOf(r.summary) === summary);
  if (!hit) {
    const want = normalizeSummaryText(summary);
    hit = rows.find((r) => normalizeSummaryText(r.summary) === want);
    if (!hit && want) {
      const fuzzy = rows.filter((r) => {
        const s = normalizeSummaryText(r.summary);
        return s && (s.includes(want) || want.includes(s));
      });
      if (fuzzy.length === 1) hit = fuzzy[0];
      else if (fuzzy.length > 1) {
        const open = fuzzy.filter((r) => ['', 'open'].includes(String(r.foreshadow_status || '')));
        if (open.length === 1) hit = open[0];
        else fail('AMBIGUOUS_ENTITY', `伏笔摘要「${summary.slice(0, 40)}」匹配到多条，请用 id 指定`, { status: 400 });
      }
      if (!hit) hit = pickUniqueCharMatch(rows, (r) => r.summary, summary);
    }
  }
  if (!hit) fail('ENTITY_NOT_FOUND', `伏笔「${summary.slice(0, 60)}」不存在`, { status: 404 });
  return hit;
}

function locateStoryEvent(ctx, workId, { id, name, lookup, data }) {
  if (!id) fail('MISSING_LOCATOR', '故事事件定位必须提供 id');
  const row = ctx.prepare('SELECT * FROM story_events WHERE id = ? AND work_id = ?').get(Number(id), Number(workId));
  if (!row) fail('ENTITY_NOT_FOUND', `故事事件 #${id} 不存在或不属于该作品`, { status: 404 });
  if (String(row.kind) === 'foreshadow') {
    fail('TARGET_KIND_MISMATCH', `事件 #${id} 是伏笔（kind=foreshadow），请用 target=foreshadow 操作`, { status: 400 });
  }
  return row;
}

function storyMemoryRow(ctx, workId) {
  return ctx.prepare('SELECT * FROM story_memories WHERE work_id = ? ORDER BY id ASC LIMIT 1').get(Number(workId)) || null;
}

// ── 字段规范化（写入前）──────────────────────────────────────────────────────

const asBoolean01 = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);
const asInt = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const asIntOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  // NR-27：严格正整数（拒绝 boolean / 数组 / 科学计数法被 Number 强转）。
  return strictPositiveIntOrNull(v);
};
const joinTagList = (v) => (Array.isArray(v) ? v.map((x) => textOf(x)).filter(Boolean).join(',') : (v === null || v === undefined ? '' : String(v)));

/**
 * 变更项持久化的定位名（CR-08）：`setting_change_items.name` 在新建/修订时写入；
 * 旧库行（列为空）退回 before/after 的主名，供 apply/revert 的按名兜底定位。
 */
function itemLocatorName(itemRow) {
  if (!itemRow) return '';
  const stored = textOf(itemRow.name);
  if (stored) return stored;
  const before = parseJson(itemRow.before_json, {});
  const after = parseJson(itemRow.after_json, {});
  if (itemRow.target === 'character') return textOf(before.name) || textOf(after.name);
  if (itemRow.target === 'world_entry' || itemRow.target === 'term' || itemRow.target === 'plotline') {
    return textOf(before.title) || textOf(after.title);
  }
  if (itemRow.target === 'foreshadow') return textOf(before.summary) || textOf(after.summary);
  if (itemRow.target === 'character_knowledge') return textOf(before.fact_key) || textOf(after.fact_key);
  return '';
}

function pickCharacterFields(data) {
  const out = {};
  for (const f of WRITABLE_FIELDS.character) {
    if (!hasField(data, f)) continue;
    if (f === 'aliases' || f === 'tags') out[f] = joinTagList(data[f]);
    else out[f] = data[f] === null ? '' : String(data[f]);
  }
  if (hasField(out, 'name')) {
    out.name = textOf(out.name);
    if (!out.name) fail('EMPTY_FIELD', '角色名（name）不能为空', { status: 400 });
  }
  return out;
}

function pickWorldEntryFields(data) {
  const out = {};
  if (hasField(data, 'title')) {
    out.title = textOf(data.title);
    if (!out.title) fail('EMPTY_FIELD', '世界观词条标题（title）不能为空', { status: 400 });
  }
  if (hasField(data, 'content')) out.content = data.content === null ? '' : String(data.content);
  if (hasField(data, 'keywords')) out.keywords = joinTagList(data.keywords);
  if (hasField(data, 'priority')) { const n = Number(data.priority); out.priority = Number.isFinite(n) ? Math.trunc(n) : 50; }
  if (hasField(data, 'is_pinned')) out.is_pinned = asBoolean01(data.is_pinned);
  if (hasField(data, 'position')) out.position = asInt(data.position, 0);
  return out;
}

function pickTermFields(data) {
  const out = {};
  if (hasField(data, 'title')) {
    out.title = textOf(data.title);
    if (!out.title) fail('EMPTY_FIELD', '设定词条标题（title）不能为空', { status: 400 });
  }
  if (hasField(data, 'content')) out.content = data.content === null ? '' : String(data.content);
  if (hasField(data, 'tags')) out.tags = joinTagList(data.tags);
  if (hasField(data, 'category_id')) out.category_id = asIntOrNull(data.category_id);
  return out;
}

function pickPlotlineFields(data) {
  const out = {};
  if (hasField(data, 'title')) {
    out.title = textOf(data.title);
    if (!out.title) fail('EMPTY_FIELD', '剧情线标题（title）不能为空', { status: 400 });
  }
  if (hasField(data, 'kind')) out.kind = textOf(data.kind) === 'side' ? 'side' : 'main';
  if (hasField(data, 'summary')) out.summary = data.summary === null ? '' : String(data.summary);
  if (hasField(data, 'position')) out.position = asInt(data.position, 0);
  return out;
}

function pickRelationFields(data) {
  const out = {};
  if (hasField(data, 'relation')) out.relation = data.relation === null ? '' : String(data.relation);
  if (hasField(data, 'description')) out.description = data.description === null ? '' : String(data.description);
  return out;
}

function normalizeKnowledgeState(v, fallback = 'known') {
  if (v === undefined || v === null || v === '') return fallback;
  const s = textOf(v);
  if (!KNOWLEDGE_STATES.includes(s)) fail('INVALID_STATE', `知识边界 state 必须是 ${KNOWLEDGE_STATES.join(' / ')}（收到 ${JSON.stringify(v)}）`);
  return s;
}

function pickKnowledgeFields(data) {
  const out = {};
  if (hasField(data, 'fact_key')) {
    out.fact_key = textOf(data.fact_key);
    if (!out.fact_key) fail('EMPTY_FIELD', '知识边界 fact_key 不能为空', { status: 400 });
  }
  if (hasField(data, 'state')) out.state = normalizeKnowledgeState(data.state);
  if (hasField(data, 'note')) out.note = data.note === null ? '' : String(data.note);
  if (hasField(data, 'learned_chapter_index')) out.learned_chapter_index = Math.max(0, asInt(data.learned_chapter_index, 0));
  if (hasField(data, 'fact_id')) out.fact_id = asIntOrNull(data.fact_id);
  if (hasField(data, 'story_time')) out.story_time = data.story_time === null ? '' : String(data.story_time);
  if (hasField(data, 'source')) out.source = textOf(data.source);
  return out;
}

function normalizePayloadValue(v) {
  if (v === undefined || v === null || v === '') return '{}';
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return JSON.stringify(parsed === undefined ? {} : parsed);
    } catch (_) {
      return JSON.stringify({ text: v });
    }
  }
  try { return JSON.stringify(v); } catch (_) { return '{}'; }
}

const FORESHADOW_STATUSES = ['open', 'resolved', 'dropped'];
function normalizeForeshadowStatusForWrite(v) {
  const s = textOf(v);
  if (!FORESHADOW_STATUSES.includes(s)) {
    fail('INVALID_FORESHADOW_STATUS', `伏笔 foreshadow_status 只能是 open / resolved / dropped（收到 ${JSON.stringify(v)}）`, { status: 400 });
  }
  return s;
}

function pickEventFields(data, { isForeshadow }) {
  const out = {};
  if (hasField(data, 'kind') && !isForeshadow) out.kind = textOf(data.kind) || 'event';
  if (hasField(data, 'summary')) {
    out.summary = data.summary === null ? '' : String(data.summary);
    if (!out.summary.trim()) fail('EMPTY_FIELD', '摘要（summary）不能为空', { status: 400 });
  }
  if (hasField(data, 'payload')) out.payload = normalizePayloadValue(data.payload);
  if (hasField(data, 'chapter_id')) out.chapter_id = asIntOrNull(data.chapter_id);
  if (hasField(data, 'dedup_key')) out.dedup_key = textOf(data.dedup_key);
  if (isForeshadow) {
    if (hasField(data, 'foreshadow_status') && data.foreshadow_status !== null && data.foreshadow_status !== '') {
      out.foreshadow_status = normalizeForeshadowStatusForWrite(data.foreshadow_status);
    }
    if (hasField(data, 'resolves_event_id')) out.resolves_event_id = asIntOrNull(data.resolves_event_id);
  } else if (hasField(data, 'resolves_event_id')) {
    out.resolves_event_id = asIntOrNull(data.resolves_event_id);
  }
  return out;
}

function mergeMemoryText(prev, data) {
  const base = textOf(hasField(data, 'summary') ? data.summary : '') || textOf(prev);
  const delta = textOf(hasField(data, 'delta') ? data.delta : '');
  if (!base && !delta) fail('EMPTY_MEMORY', '长期记忆内容为空（需要 data.summary 或 data.delta）');
  if (!delta) return base;
  return base ? `${delta}\n\n【此前进度】${base}` : delta;
}

/** (target, data) → 写入字段对象（已按允许字段过滤/规范化）。 */
function writeFieldsOf(target, data) {
  switch (target) {
    case 'character': return pickCharacterFields(data);
    case 'character_relation': return pickRelationFields(data);
    case 'character_knowledge': return pickKnowledgeFields(data);
    case 'world_entry': return pickWorldEntryFields(data);
    case 'term': return pickTermFields(data);
    case 'plotline': return pickPlotlineFields(data);
    case 'foreshadow': return pickEventFields(data, { isForeshadow: true });
    case 'story_event': return pickEventFields(data, { isForeshadow: false });
    default: return {};
  }
}

// ── 创建 / 追加时的「变更前后」预览 ─────────────────────────────────────────

function previewItemFor(ctx, workId, chapterId, change, pending = null) {
  const { op, target, data, lookup } = change;
  const lk = isPlainObject(lookup) ? lookup : {};
  // CR-11：data.chapter_id / data.category_id 在预览期就校验（同作品存在、不得越过当前章、类型合法）。
  validateWriteRefs(ctx, workId, target, data, chapterId);
  if (target === 'character') {
    if (op === 'add') {
      const name = textOf(data.name) || change.name;
      if (!name) fail('MISSING_NAME', '角色 add 需要 data.name');
      const existing = findCharacterByAny(ctx, workId, { id: null, name });
      const fields = pickCharacterFields(data);
      fields.name = name;
      if (existing) {
        return { target_id: Number(existing.id), before: existing, after: { ...existing, ...fields, archived: 0 } };
      }
      return { target_id: null, before: {}, after: { ...fields, archived: 0 } };
    }
    const loc = { id: change.id || null, name: change.name || textOf(data.name) || textOf(lk.name) };
    let row;
    try {
      row = requireCharacterByAny(ctx, workId, loc);
    } catch (e) {
      const pend = e && e.code === 'ENTITY_NOT_FOUND' ? pendingCharacterOf(pending, loc.name) : null;
      if (!pend) throw e;
      const fields = pickCharacterFields(data);
      if (op === 'remove') return { target_id: null, before: {}, after: { ...pend, archived: 1 } };
      return { target_id: null, before: {}, after: { ...pend, ...fields } };
    }
    if (op === 'remove') return { target_id: Number(row.id), before: row, after: { ...row, archived: 1 } };
    const fields = pickCharacterFields(data);
    return { target_id: Number(row.id), before: row, after: { ...row, ...fields } };
  }

  if (target === 'character_relation') {
    if (op === 'add') {
      const { fromRow, toRow } = relationEndpointsOf(lookup, data, ctx, workId, pending);
      // P3-02：lookup.from/to 为空对象（或非法类型）时端点解析返回 null，不在这里拦住会在
      // 下面 fromRow.id 解引用时抛 TypeError → HTTP 500；缺定位必须报 MISSING_LOCATOR 400。
      if (!fromRow || !toRow) fail('MISSING_LOCATOR', '角色关系 add 缺少定位信息：需要 lookup.from + lookup.to（角色名或 from_id/to_id）', { status: 400 });
      const relation = textOf(data.relation) || textOf(lk.relation);
      const description = data.description === undefined || data.description === null ? '' : String(data.description);
      let existing = null;
      if (relation && fromRow.id && toRow.id) {
        existing = ctx.prepare('SELECT * FROM character_relations WHERE work_id = ? AND from_character_id = ? AND to_character_id = ? AND relation = ? ORDER BY id ASC LIMIT 1')
          .get(Number(workId), Number(fromRow.id), Number(toRow.id), relation) || null;
      }
      if (existing) {
        return { target_id: Number(existing.id), before: existing, after: { ...existing, relation: relation || existing.relation, description: data.description !== undefined ? description : existing.description } };
      }
      return {
        target_id: null,
        before: {},
        after: {
          work_id: Number(workId),
          from_character_id: fromRow.id ?? null, to_character_id: toRow.id ?? null,
          from: fromRow.name, to: toRow.name, relation, description,
        },
      };
    }
    const pend = !change.id ? pendingItemOf(pending, 'character_relation', { from: textOf(lk.from), to: textOf(lk.to) }) : null;
    let row;
    if (pend) {
      const pd = isPlainObject(pend.data) ? pend.data : {};
      const plk = isPlainObject(pend.lookup) ? pend.lookup : {};
      const pseudo = {
        id: null, work_id: Number(workId), from_character_id: null, to_character_id: null,
        from: textOf(plk.from), to: textOf(plk.to), relation: textOf(pd.relation), description: textOf(pd.description),
      };
      if (op === 'remove') return { target_id: null, before: {}, after: { removed: true } };
      return { target_id: null, before: {}, after: { ...pseudo, ...pickRelationFields(data) } };
    }
    row = locateRelation(ctx, workId, { id: change.id || null, lookup, data });
    if (op === 'remove') return { target_id: Number(row.id), before: row, after: { removed: true } };
    return { target_id: Number(row.id), before: row, after: { ...row, ...pickRelationFields(data) } };
  }

  if (target === 'character_knowledge') {
    if (op === 'add') {
      let character = null;
      try {
        character = knowledgeCharacterOf(lookup, data, ctx, workId);
      } catch (e) {
        if (e && e.code === 'ENTITY_NOT_FOUND') {
          const raw = lk.character !== undefined ? lk.character : data.character;
          const name = typeof raw === 'string' ? textOf(raw) : '';
          character = name ? pendingCharacterOf(pending, name) : null;
          if (!character) throw e;
        } else throw e;
      }
      const factKey = textOf(data.fact_key) || textOf(lk.fact_key);
      if (!character) fail('MISSING_LOCATOR', '角色知识边界 add 需要 character（lookup.character 或 data.character）');
      if (!factKey) fail('MISSING_LOCATOR', '角色知识边界 add 需要 data.fact_key');
      const fields = pickKnowledgeFields({ ...data, fact_key: factKey });
      const existing = character.id
        ? (ctx.prepare('SELECT * FROM character_knowledge WHERE work_id = ? AND character_id = ? AND fact_key = ? ORDER BY id ASC LIMIT 1')
            .get(Number(workId), Number(character.id), factKey) || null)
        : null;
      if (existing) return { target_id: Number(existing.id), before: existing, after: { ...existing, ...fields } };
      return {
        target_id: null, before: {},
        after: {
          work_id: Number(workId), character_id: character.id ?? null, character: character.name,
          fact_key: factKey, state: fields.state || 'known', note: fields.note || '',
          learned_chapter_index: fields.learned_chapter_index ?? 0,
        },
      };
    }
    const fk = textOf(data.fact_key) || textOf(lk.fact_key);
    const chName = textOf(lk.character || data.character);
    const pend = !change.id ? pendingItemOf(pending, 'character_knowledge', { character: chName, factKey: fk }) : null;
    let row;
    if (pend) {
      const pd = isPlainObject(pend.data) ? pend.data : {};
      const plk = isPlainObject(pend.lookup) ? pend.lookup : {};
      const pseudo = {
        id: null, work_id: Number(workId), character_id: null, character: textOf(plk.character || pd.character),
        fact_key: textOf(pd.fact_key || plk.fact_key), state: textOf(pd.state) || 'known', note: textOf(pd.note),
        learned_chapter_index: Number(pd.learned_chapter_index) || 0,
      };
      if (op === 'remove') return { target_id: null, before: {}, after: { removed: true } };
      return { target_id: null, before: {}, after: { ...pseudo, ...pickKnowledgeFields(data) } };
    }
    row = locateKnowledge(ctx, workId, { id: change.id || null, lookup, data });
    if (op === 'remove') return { target_id: Number(row.id), before: row, after: { removed: true } };
    return { target_id: Number(row.id), before: row, after: { ...row, ...pickKnowledgeFields(data) } };
  }

  if (target === 'world_entry' || target === 'term' || target === 'plotline') {
    const table = TARGET_TABLE[target];
    const pick = target === 'world_entry' ? pickWorldEntryFields : (target === 'term' ? pickTermFields : pickPlotlineFields);
    if (op === 'add') {
      const title = textOf(data.title) || change.name;
      if (!title) fail('MISSING_FIELDS', `${TARGET_LABELS[target]} add 需要 data.title`);
      const fields = { ...pick(data), title };
      const existing = ctx.prepare(`SELECT * FROM ${table} WHERE work_id = ? AND title = ? ORDER BY id ASC LIMIT 1`).get(Number(workId), title) || null;
      if (existing) return { target_id: Number(existing.id), before: existing, after: { ...existing, ...fields } };
      return { target_id: null, before: {}, after: { work_id: Number(workId), ...fields } };
    }
    const locName = change.name || textOf(data.title) || textOf(lk.name) || textOf(lk.title);
    const pend = !change.id ? pendingItemOf(pending, target, { name: locName }) : null;
    if (pend) {
      const pd = isPlainObject(pend.data) ? pend.data : {};
      const pseudo = { id: null, work_id: Number(workId), title: textOf(pd.title || pend.name), ...pick(pd) };
      if (op === 'remove') return { target_id: null, before: {}, after: { removed: true } };
      return { target_id: null, before: {}, after: { ...pseudo, ...pick(data) } };
    }
    const row = locateByTitle(ctx, table, target, workId, { id: change.id || null, name: change.name, lookup, data });
    if (op === 'remove') return { target_id: Number(row.id), before: row, after: { removed: true } };
    return { target_id: Number(row.id), before: row, after: { ...row, ...pick(data) } };
  }

  if (target === 'foreshadow') {
    if (op === 'add') {
      const summary = textOf(data.summary) || change.name || textOf(lk.summary) || textOf(lk.name);
      if (!summary) fail('MISSING_FIELDS', '伏笔 add 需要 data.summary（或 name）');
      const fields = pickEventFields({ ...data, summary: data.summary || summary }, { isForeshadow: true });
      const existing = ctx.prepare("SELECT * FROM story_events WHERE work_id = ? AND kind = 'foreshadow' AND summary = ? ORDER BY id ASC LIMIT 1")
        .get(Number(workId), textOf(fields.summary)) || null;
      // NR-02：add 路径同样校验 resolves_event_id（同作品存在、非自身、指向事件）；命中既有伏笔时 selfId=既有行 id。
      if (hasField(fields, 'resolves_event_id')) {
        validateResolvesEventRef(ctx, workId, 'foreshadow', fields.resolves_event_id, { selfId: existing ? Number(existing.id) : null });
      }
      if (existing) {
        // CR-12：同名 add 命中既有伏笔时保留原 foreshadow_status（已 resolved 的不会被静默改回 open），
        // 只有 data 显式给了 foreshadow_status 才按显式值写。
        return {
          target_id: Number(existing.id), before: existing,
          after: { ...existing, ...fields, kind: 'foreshadow', foreshadow_status: fields.foreshadow_status || existing.foreshadow_status || 'open' },
        };
      }
      return {
        target_id: null, before: {},
        after: {
          work_id: Number(workId),
          chapter_id: chapterId || asIntOrNull(data.chapter_id) || null,
          kind: 'foreshadow', summary: textOf(fields.summary), payload: fields.payload || '{}',
          foreshadow_status: fields.foreshadow_status || 'open', resolves_event_id: fields.resolves_event_id ?? null, dedup_key: '',
        },
      };
    }
    const locSummary = change.name || textOf(data.summary) || textOf(lk.summary) || textOf(lk.name);
    let row;
    const pend = !change.id ? pendingItemOf(pending, 'foreshadow', { summary: locSummary }) : null;
    if (pend) {
      const pd = isPlainObject(pend.data) ? pend.data : {};
      row = {
        id: null, work_id: Number(workId), chapter_id: chapterId || asIntOrNull(pd.chapter_id) || null,
        kind: 'foreshadow', summary: textOf(pd.summary || pend.name), payload: '{}',
        foreshadow_status: 'open', resolves_event_id: null, dedup_key: '',
      };
    } else {
      row = locateForeshadow(ctx, workId, { id: change.id || null, name: change.name, lookup, data });
    }
    // NR-02：update / resolve 的 resolves_event_id 预校验（含自引用校验：selfId=当前伏笔 id）。
    if (hasField(data, 'resolves_event_id')) {
      validateResolvesEventRef(ctx, workId, 'foreshadow', data.resolves_event_id, { selfId: row.id ? Number(row.id) : null });
    }
    if (op === 'resolve') {
      const resolves = data.resolves_event_id !== undefined && data.resolves_event_id !== null && data.resolves_event_id !== ''
        ? asIntOrNull(data.resolves_event_id)
        : (row.resolves_event_id === null || row.resolves_event_id === undefined ? null : Number(row.resolves_event_id));
      return { target_id: row.id ? Number(row.id) : null, before: row.id ? row : {}, after: { ...row, foreshadow_status: 'resolved', resolves_event_id: resolves } };
    }
    if (op === 'remove') return { target_id: row.id ? Number(row.id) : null, before: row.id ? row : {}, after: { ...row, foreshadow_status: 'dropped' } };
    return { target_id: row.id ? Number(row.id) : null, before: row.id ? row : {}, after: { ...row, ...pickEventFields(data, { isForeshadow: true }) } };
  }

  if (target === 'story_event') {
    if (op === 'add') {
      const summary = textOf(data.summary) || change.name;
      if (!summary) fail('MISSING_FIELDS', '故事事件 add 需要 data.summary');
      const fields = pickEventFields({ ...data, summary: data.summary || summary }, { isForeshadow: false });
      return {
        target_id: null, before: {},
        after: {
          work_id: Number(workId), chapter_id: chapterId || asIntOrNull(data.chapter_id) || null,
          kind: fields.kind || 'event', summary: textOf(fields.summary), payload: fields.payload || '{}',
          foreshadow_status: fields.kind === 'foreshadow' ? 'open' : '', resolves_event_id: fields.resolves_event_id ?? null, dedup_key: fields.dedup_key || '',
        },
      };
    }
    const row = locateStoryEvent(ctx, workId, { id: change.id || null, name: change.name, lookup, data });
    // NR-02：update 的 resolves_event_id 预校验（含自引用校验：selfId=当前事件 id）。
    if (hasField(data, 'resolves_event_id')) {
      validateResolvesEventRef(ctx, workId, 'story_event', data.resolves_event_id, { selfId: Number(row.id) });
    }
    if (op === 'remove') return { target_id: Number(row.id), before: row, after: { removed: true } };
    const fields = pickEventFields(data, { isForeshadow: false });
    delete fields.dedup_key;
    return { target_id: Number(row.id), before: row, after: { ...row, ...fields } };
  }

  if (target === 'story_memory') {
    const existing = storyMemoryRow(ctx, workId);
    const pendingMem = pendingItemOf(pending, 'story_memory');
    const baseSummary = existing ? existing.summary : (pendingMem ? mergeMemoryText('', isPlainObject(pendingMem.data) ? pendingMem.data : {}) : '');
    if (op === 'add') {
      const summary = mergeMemoryText(baseSummary, data);
      if (existing) return { target_id: Number(existing.id), before: existing, after: { ...existing, summary } };
      return { target_id: null, before: {}, after: { work_id: Number(workId), summary } };
    }
    if (!existing && !pendingMem) fail('ENTITY_NOT_FOUND', '长期记忆尚不存在，无法 update（请用 add）', { status: 404 });
    if (existing) return { target_id: Number(existing.id), before: existing, after: { ...existing, summary: mergeMemoryText(existing.summary, data) } };
    return { target_id: null, before: {}, after: { work_id: Number(workId), summary: mergeMemoryText(baseSummary, data) } };
  }

  fail('UNKNOWN_TARGET', `无法处理的 target：${target}`);
  return null;
}

// ── 写入原语 ─────────────────────────────────────────────────────────────────

function insertReturningId(ctx, table, fields) {
  const columns = COLUMNS[table].filter((c) => c !== 'id' && c !== 'created_at' && c !== 'updated_at' && fields[c] !== undefined);
  // 允许显式 id（restoreRow 用）
  if (fields.id !== undefined && fields.id !== null) columns.unshift('id');
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
  const info = ctx.prepare(sql).run(...columns.map((c) => fields[c]));
  return Number(info.lastInsertRowid) || 0;
}

function updateFields(ctx, table, id, fields, { touchUpdatedAt = true, extraSet = null } = {}) {
  const columns = COLUMNS[table];
  const keys = Object.keys(fields).filter((k) => columns.includes(k) && k !== 'id' && k !== 'created_at');
  if (!keys.length && !extraSet) return 0;
  const sets = keys.map((k) => `${k} = ?`);
  const vals = keys.map((k) => fields[k]);
  if (touchUpdatedAt && columns.includes('updated_at')) { sets.push('updated_at = ?'); vals.push(ctx.now()); }
  if (extraSet) { sets.push(extraSet.sql); vals.push(...extraSet.vals); }
  const info = ctx.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...vals, Number(id));
  return Number(info.changes) || 0;
}

function restoreRow(ctx, table, before) {
  if (!isPlainObject(before) || !(Number(before.id) > 0)) return false;
  const columns = COLUMNS[table].filter((c) => before[c] !== undefined);
  if (!columns.includes('id')) return false;
  const wCols = columns.filter((c) => c !== 'id');
  let updated = 0;
  if (wCols.length) {
    const info = ctx.prepare(`UPDATE ${table} SET ${wCols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...wCols.map((c) => before[c]), Number(before.id));
    updated = Number(info.changes) || 0;
  } else {
    const exists = ctx.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(Number(before.id));
    updated = exists ? 1 : 0;
  }
  if (updated > 0) return true;
  // 行已被后续变更物理删除 → 按 before 快照整行插回（含 id）。
  try {
    ctx.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map((c) => before[c]));
    return true;
  } catch (_) {
    // id 被占：退化为不带 id 插入
    const wOut = columns.filter((c) => c !== 'id');
    ctx.prepare(`INSERT INTO ${table} (${wOut.join(', ')}) VALUES (${wOut.map(() => '?').join(', ')})`)
      .run(...wOut.map((c) => before[c]));
    return true;
  }
}

function readRowById(ctx, table, id) {
  if (!Number(id)) return null;
  return ctx.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number(id)) || null;
}

function sameFields(target, current, expected) {
  if (!current || !isPlainObject(expected)) return false;
  const fields = COMPARE_FIELDS[target] || [];
  for (const f of fields) {
    const a = current[f] === null || current[f] === undefined ? '' : String(current[f]);
    const b = expected[f] === null || expected[f] === undefined ? '' : String(expected[f]);
    if (a !== b) return false;
  }
  return true;
}

// ── 单条应用（事务内；不做业务校验以外的越界判断——边界由调用层传入 contract）────────

/** 从 eff 里按 target 可写字段挑出"与 before 快照不同"的字段（apply 期题材复验只扫真正改动的内容）。 */
function changedFieldsForBoundary(target, eff, before) {
  const fields = WRITABLE_FIELDS[target] || [];
  const picked = {};
  for (const f of fields) {
    if (hasField(eff, f)) picked[f] = eff[f];
  }
  if (target === 'character_relation') {
    if (hasField(eff, 'from')) picked.from = eff.from;
    if (hasField(eff, 'to')) picked.to = eff.to;
  }
  const changed = {};
  for (const [k, v] of Object.entries(picked)) {
    const oldVal = before ? before[k] : undefined;
    if (JSON.stringify(v) !== JSON.stringify(oldVal === undefined ? null : oldVal)) changed[k] = v;
  }
  return changed;
}

/**
 * apply 期题材边界复验文本（CR-02）：只扫"本次真正写入/新增的文本"。
 *   · 以前只有 update 做差异收缩，remove/resolve/同名 add(upsert) 会把整行旧快照全扫一遍，
 *     导致背景里本来就有"系统架构师"的角色连 remove 都失败；
 *   · 现在统一按 eff vs before 的差异收缩；remove/resolve 的差异自然只剩状态位（不含旧文本）；
 *   · story_memory 只扫本次新增的 summary/delta（旧摘要里已存在的内容不重复拦截）。
 */
function effectiveBoundaryText(target, op, eff, before) {
  if (target === 'story_memory') {
    const nextSummary = textOf(eff && eff.summary);
    const oldSummary = textOf(before && before.summary);
    if (!nextSummary) return '';
    if (oldSummary) {
      if (nextSummary === oldSummary) return '';
      const marker = '\n\n【此前进度】';
      const idx = nextSummary.indexOf(marker);
      if (idx >= 0) {
        const deltaPart = nextSummary.slice(0, idx);
        const basePart = nextSummary.slice(idx + marker.length);
        if (basePart === oldSummary || basePart === '') return deltaPart;
        return nextSummary; // data.summary 明确给了新基底：扫 delta + 新基底
      }
      if (nextSummary.endsWith(oldSummary)) {
        return nextSummary.slice(0, nextSummary.length - oldSummary.length);
      }
    }
    return nextSummary;
  }
  const changed = changedFieldsForBoundary(target, eff, before);
  return changeTextForBoundary({ data: changed });
}

/**
 * 长期记忆写入（CR-03）：preview 的 after.summary 是"草稿创建时快照 + 新 delta"的合并结果；
 * 直接写回会把草稿之后作者对记忆的修改盖回旧快照。这里按 after 的形态还原本次新增内容：
 *   · delta 追加（after 形如 `delta\n\n【此前进度】旧摘要`）→ 把 delta 拼到**当前**记忆上；
 *   · data.summary 明确给了新基底 → 按新基底写（delta + 新基底）；
 *   · 只改了摘要（无 delta）→ 写新摘要；若与快照相同则视为 no-op，保留当前并发修改。
 */
function nextMemorySummaryForExisting(existingSummary, eff, snapshotSummary, previewSummary = '') {
  const current = textOf(existingSummary);
  const afterSummary = textOf(hasField(eff, 'summary') ? eff.summary : '');
  const hasDeltaField = hasField(eff, 'delta');
  const delta = hasDeltaField ? textOf(eff.delta) : '';
  // N-09：作者把 delta 显式编辑为空串（清空 AI 增量）时，不能再落入下面的「非 delta 分支」
  // 从预览 after.summary 里把 AI delta 回放出来（作者表达的“不要这段增量”被忽略）。
  // 摘要没在本次编辑里改动（eff.summary 仍等于预览 after.summary）→ 保留当前记忆；
  // 同时明确给了新的 summary 基底（eff.summary ≠ 预览值）才写新基底。
  if (hasDeltaField && !delta) {
    if (!afterSummary || afterSummary === previewSummary) return current;
    const marker = '\n\n【此前进度】';
    const idx = afterSummary.indexOf(marker);
    if (idx >= 0) {
      const basePart = afterSummary.slice(idx + marker.length);
      if (basePart && basePart !== snapshotSummary) return basePart;
      return current;
    }
    return afterSummary;
  }
  if (delta) {
    // NR-25：afterSummary 常是 `AI delta\n\n【此前进度】snapshot`（草稿创建时的快照基底）。
    // 基底就是 before 快照时它只是预览快照，不是作者的新基底——不能整段当 base 再拼进记忆，
    // 否则作者 edit delta 会把未应用预览基底一起混入并重复嵌套。只有真正的新基底才作为 base。
    let base = '';
    if (afterSummary && afterSummary !== snapshotSummary) {
      const marker = '\n\n【此前进度】';
      const idx = afterSummary.indexOf(marker);
      if (idx >= 0) {
        const basePart = afterSummary.slice(idx + marker.length);
        base = basePart && basePart !== snapshotSummary ? basePart : '';
      } else {
        base = afterSummary;
      }
    }
    return mergeMemoryText(current, { summary: base, delta });
  }
  if (!afterSummary) return current;
  if (snapshotSummary && afterSummary === snapshotSummary && current !== snapshotSummary) return current;
  const marker = '\n\n【此前进度】';
  const idx = afterSummary.indexOf(marker);
  if (idx >= 0) {
    const deltaPart = afterSummary.slice(0, idx);
    const basePart = afterSummary.slice(idx + marker.length);
    if (basePart && basePart !== snapshotSummary) return afterSummary;
    return mergeMemoryText(current, { delta: deltaPart });
  }
  return afterSummary;
}

/**
 * N-03：同批新增角色被作者改名后，后续关系 / 知识项仍按旧定位名引用。
 * 只在 apply 期对引用字段做「旧定位名 → 已应用新名」重写（不改写持久化的原始变更项）；
 * 关系端点 / 知识角色 / 角色定位名都要经过这个映射，找不到对应项时原样返回。
 */
function aliasCharacterRefs(target, obj, resolveAlias) {
  if (!obj || typeof obj !== 'object' || typeof resolveAlias !== 'function') return obj;
  if (target === 'character_relation') {
    let out = null;
    for (const key of ['from', 'to']) {
      if (typeof obj[key] === 'string') {
        const next = resolveAlias(obj[key]);
        if (next !== obj[key]) { if (!out) out = { ...obj }; out[key] = next; }
      }
    }
    return out || obj;
  }
  if (target === 'character_knowledge') {
    if (typeof obj.character === 'string') {
      const next = resolveAlias(obj.character);
      if (next !== obj.character) return { ...obj, character: next };
    }
  }
  if (target === 'character') {
    // 同批前置项已改名后，后续 update/remove 的预览快照里仍可能带着旧 name（pending 预览的 pend.name）：
    // 不把旧名写回，否则按新名找到行之后又把角色改回旧名。
    if (typeof obj.name === 'string') {
      const next = resolveAlias(obj.name);
      if (next !== obj.name) return { ...obj, name: next };
    }
  }
  return obj;
}

/**
 * 应用单个变更项。返回 `{ entity_id, before, after }`；调用方负责把 before/after 写回 item 行。
 */
function applyOneItem(ctx, setRow, itemRow, eff, workId, chapterId, resolveCharacterAlias = null) {
  const target = itemRow.target;
  const op = itemRow.op;
  // R4-06：同批改名别名只作用于「引用既有实体」的项（关系端点 / 知识角色 / update·remove 定位名）。
  // `add character` 即使带了刚被改名释放的旧名，也应新建角色而不是覆写已改名实体
  //（预览阶段本来就命中同一 target_id 的 upsert 仍走 itemId 定位，不受影响）。
  const aliasResolver = (target === 'character' && op === 'add') ? null : resolveCharacterAlias;
  const rawLookup = parseJson(itemRow.lookup_json, {});
  // N-03：关系端点的 lookup 与知识角色同样按同批改名映射解析。
  const lookup = aliasCharacterRefs(target, rawLookup, aliasResolver);
  const itemName = itemLocatorName(itemRow);
  const itemId = Number(itemRow.target_id) || null;
  // NR-02：add/update 的引用校验带上 selfId（命中既有行的 add / update 不得把 resolves_event_id 指向自身）。
  if (op === 'add' || op === 'update') validateWriteRefs(ctx, workId, target, eff, chapterId, { selfId: itemId });

  const finish = (table, entityId, before, extraAfter = null) => {
    const row = readRowById(ctx, table, entityId);
    const after = extraAfter ? { ...(row || {}), ...extraAfter } : (row || {});
    return { entity_id: Number(entityId), before, after };
  };

  if (target === 'character') {
    const fields = pickCharacterFields(eff);
    const removeOp = op === 'remove';
    // 定位名优先用 item.name（创建期保存的"改名前定位名"）：同名 add 后再 update 改名时
    // eff.name 是"新名字"，按它找只会 ENTITY_NOT_FOUND（CR-08）。找不到再退回新名字。
    // N-03：同批前置项已把该角色改名时，旧定位名经别名映射解析到新名。
    const rawLocatorName = itemName || textOf(lookup.name);
    const locatorName = typeof aliasResolver === 'function'
      ? aliasResolver(rawLocatorName)
      : rawLocatorName;
    const targetName = textOf(fields.name);
    const name = locatorName || targetName;
    let row = itemId ? readRowById(ctx, 'characters', itemId) : null;
    if (row && Number(row.work_id) !== Number(workId)) row = null;
    if (row && op === 'add') {
      const addName = targetName || locatorName;
      // R4-06：预览阶段命中的既有行（target_id）若在本批前置项里刚刚被改名，这条 add 是
      // 「复用被释放旧名」的新角色——不能按 target_id 合并进已改名实体（否则静默覆盖其字段）。
      if (addName && textOf(row.name) !== addName && typeof resolveCharacterAlias === 'function'
        && resolveCharacterAlias(addName) === textOf(row.name)) {
        row = null;
      }
    }
    if (!row && locatorName) row = findCharacterByAny(ctx, workId, { id: null, name: locatorName });
    if (!row && targetName && targetName !== locatorName) row = findCharacterByAny(ctx, workId, { id: null, name: targetName });
    if (removeOp) {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的角色「${name || `#${itemId}`}」不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare('UPDATE characters SET archived = 1, updated_at = ? WHERE id = ?').run(ctx.now(), Number(row.id));
      return finish('characters', row.id, before);
    }
    if (row) {
      const before = { ...row };
      const merged = { ...fields };
      if (op === 'add') {
        if (!merged.name) merged.name = before.name;
        // 只有本次 add 真的把 archived 从 1 改回 0（差异收缩后 writeEff 仍带 archived:0）才复活；
        // 草稿后作者手动归档的角色不会被一次无关的 add upsert 悄悄解除归档（CR-03/CR-13）。
        if (hasField(eff, 'archived') && Number(eff.archived) === 0) merged.archived = 0;
      }
      updateFields(ctx, 'characters', row.id, merged);
      return finish('characters', row.id, before);
    }
    if (op !== 'add') fail('ENTITY_NOT_FOUND', `要修改的角色#${itemId || '?'}${name ? `「${name}」` : ''} 不存在`, { status: 404 });
    if (!name) fail('MISSING_NAME', '角色 add 缺少角色名');
    // NR-04：新建分支的名字优先用 after/作者编辑后的新名（fields.name → targetName）；
    // 旧实现用定位名 locatorName（创建期旧名）覆盖它，导致作者在结果面板把新增角色改名为「新乙」后，
    // 正文按新名写、设定库却仍插入旧名「原甲」。定位既有行时仍优先用 locatorName（见上方 find）。
    const insertName = targetName || locatorName || name;
    const insertFields = { work_id: Number(workId), ...fields, name: insertName, archived: 0 };
    const id = insertReturningId(ctx, 'characters', insertFields);
    return finish('characters', id, {});
  }

  if (target === 'character_relation') {
    const relation = textOf(eff.relation);
    const description = eff.description === undefined || eff.description === null ? '' : String(eff.description);
    let row = itemId ? readRowById(ctx, 'character_relations', itemId) : null;
    if (row && Number(row.work_id) !== Number(workId)) row = null;
    if (!row && op !== 'add') {
      try { row = locateRelation(ctx, workId, { id: null, lookup, data: eff }); } catch (_) { row = null; }
    }
    if (op === 'remove') {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的角色关系#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare('DELETE FROM character_relations WHERE id = ?').run(Number(row.id));
      return { entity_id: Number(row.id), before, after: { removed: true } };
    }
    if (row) {
      const before = { ...row };
      const merged = {};
      if (eff.relation !== undefined) merged.relation = relation;
      if (eff.description !== undefined) merged.description = description;
      updateFields(ctx, 'character_relations', row.id, merged, { touchUpdatedAt: false });
      return finish('character_relations', row.id, before);
    }
    if (op !== 'add') fail('ENTITY_NOT_FOUND', `要修改的角色关系#${itemId || '?'} 不存在`, { status: 404 });
    const fromId = asIntOrNull(eff.from_character_id);
    const toId = asIntOrNull(eff.to_character_id);
    let insertFields;
    if (fromId && toId) {
      insertFields = { work_id: Number(workId), from_character_id: fromId, to_character_id: toId, relation, description };
    } else {
      const a = requireCharacterByAny(ctx, workId, { id: null, name: eff.from }, '关系起点角色');
      const b = requireCharacterByAny(ctx, workId, { id: null, name: eff.to }, '关系终点角色');
      insertFields = { work_id: Number(workId), from_character_id: Number(a.id), to_character_id: Number(b.id), relation, description };
    }
    const id = insertReturningId(ctx, 'character_relations', insertFields);
    return finish('character_relations', id, {});
  }

  if (target === 'character_knowledge') {
    let row = itemId ? readRowById(ctx, 'character_knowledge', itemId) : null;
    if (row && Number(row.work_id) !== Number(workId)) row = null;
    if (!row && op !== 'add') {
      try {
        row = locateKnowledge(ctx, workId, { id: null, lookup, data: { ...eff, fact_key: eff.fact_key || itemName } });
      } catch (_) { row = null; }
    }
    if (op === 'remove') {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的角色知识边界#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare('DELETE FROM character_knowledge WHERE id = ?').run(Number(row.id));
      return { entity_id: Number(row.id), before, after: { removed: true } };
    }
    const fields = pickKnowledgeFields(eff);
    if (row) {
      const before = { ...row };
      delete fields.character_id;
      delete fields.work_id;
      delete fields.fact_id;
      updateFields(ctx, 'character_knowledge', row.id, fields, { touchUpdatedAt: false });
      return finish('character_knowledge', row.id, before);
    }
    if (op !== 'add') fail('ENTITY_NOT_FOUND', `要修改的角色知识边界#${itemId || '?'} 不存在`, { status: 404 });
    let characterId = asIntOrNull(eff.character_id);
    let characterRow = characterId ? readRowById(ctx, 'characters', characterId) : null;
    if (!characterRow && (eff.character || itemName)) {
      characterRow = requireCharacterByAny(ctx, workId, { id: null, name: eff.character || itemName }, '知识边界角色');
      characterId = Number(characterRow.id);
    }
    if (!characterId || !characterRow) fail('MISSING_LOCATOR', '角色知识边界缺少 character');
    const factKey = textOf(fields.fact_key);
    if (!factKey) fail('MISSING_LOCATOR', '角色知识边界缺少 fact_key');
    // 同章/同组多条 add 指向同一 (角色, fact_key) 时合并更新，而不是 INSERT 撞唯一约束。
    const existingKnowledge = ctx.prepare(
      'SELECT * FROM character_knowledge WHERE work_id = ? AND character_id = ? AND fact_key = ? ORDER BY id ASC LIMIT 1'
    ).get(Number(workId), Number(characterId), factKey);
    if (existingKnowledge) {
      const before = { ...existingKnowledge };
      const patch = { ...fields };
      delete patch.work_id; delete patch.character_id; delete patch.fact_id;
      updateFields(ctx, 'character_knowledge', existingKnowledge.id, patch, { touchUpdatedAt: false });
      return finish('character_knowledge', existingKnowledge.id, before);
    }
    const insertFields = {
      work_id: Number(workId), character_id: Number(characterId), fact_key: factKey,
      state: fields.state || 'known', note: fields.note || '',
      learned_chapter_index: fields.learned_chapter_index ?? 0,
      learned_chapter_id: fields.learned_chapter_id ?? null,
      learned_scene_index: fields.learned_scene_index ?? 0,
      story_time: fields.story_time || '', source: fields.source || 'canon',
      fact_id: fields.fact_id ?? null,
    };
    const id = insertReturningId(ctx, 'character_knowledge', insertFields);
    return finish('character_knowledge', id, {});
  }

  if (target === 'world_entry' || target === 'term' || target === 'plotline') {
    const table = TARGET_TABLE[target];
    const pick = target === 'world_entry' ? pickWorldEntryFields : (target === 'term' ? pickTermFields : pickPlotlineFields);
    const label = TARGET_LABELS[target];
    let row = itemId ? readRowById(ctx, table, itemId) : null;
    if (row && Number(row.work_id) !== Number(workId)) row = null;
    if (!row && op !== 'add') {
      try {
        row = locateByTitle(ctx, table, target, workId, {
          id: null, name: itemName || textOf(eff.title) || textOf(eff.name), lookup, data: eff,
        });
      } catch (_) { row = null; }
    }
    if (op === 'remove') {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的${label}#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(row.id));
      return { entity_id: Number(row.id), before, after: { removed: true } };
    }
    const fields = pick(eff);
    if (row) {
      const before = { ...row };
      updateFields(ctx, table, row.id, fields);
      return finish(table, row.id, before);
    }
    if (op !== 'add') fail('ENTITY_NOT_FOUND', `要修改的${label}#${itemId || '?'} 不存在`, { status: 404 });
    const title = textOf(fields.title) || itemName || textOf(lookup.name) || textOf(lookup.title);
    if (!title) fail('MISSING_FIELDS', `${label} add 缺少 title`);
    const insertFields = { work_id: Number(workId), ...fields, title };
    if (target === 'plotline') { insertFields.kind = insertFields.kind || 'main'; insertFields.summary = insertFields.summary || ''; }
    if (target === 'world_entry') { insertFields.priority = insertFields.priority ?? 50; insertFields.is_pinned = insertFields.is_pinned ?? 0; insertFields.position = insertFields.position ?? 0; }
    if (target === 'term') { insertFields.content = insertFields.content ?? ''; insertFields.tags = insertFields.tags ?? ''; }
    const id = insertReturningId(ctx, table, insertFields);
    return finish(table, id, {});
  }

  if (target === 'foreshadow') {
    let row = itemId ? readRowById(ctx, 'story_events', itemId) : null;
    if (row && (Number(row.work_id) !== Number(workId) || String(row.kind) !== 'foreshadow')) row = null;
    if (!row && op !== 'add') {
      try {
        row = locateForeshadow(ctx, workId, { id: null, name: itemName || textOf(eff.summary), lookup, data: eff });
      } catch (_) { row = null; }
    }
    if (op === 'resolve') {
      if (!row) fail('ENTITY_NOT_FOUND', `要回收的伏笔#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      const rawResolves = eff.resolves_event_id;
      const hasResolves = rawResolves !== undefined && rawResolves !== null && rawResolves !== '';
      // NR-02：统一校验（存在 / 同作品 / 非自身 / 指向事件而非伏笔）；旧实现只查存在与同作品。
      if (hasResolves) validateResolvesEventRef(ctx, workId, 'foreshadow', rawResolves, { selfId: Number(row.id) });
      const resolves = hasResolves ? asIntOrNull(rawResolves) : null;
      ctx.prepare("UPDATE story_events SET foreshadow_status = 'resolved', resolves_event_id = ? WHERE id = ?")
        .run(resolves !== null ? resolves : (row.resolves_event_id ?? null), Number(row.id));
      return finish('story_events', row.id, before);
    }
    if (op === 'remove') {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的伏笔#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare("UPDATE story_events SET foreshadow_status = 'dropped' WHERE id = ?").run(Number(row.id));
      return finish('story_events', row.id, before);
    }
    if (op === 'update') {
      if (!row) fail('ENTITY_NOT_FOUND', `要修改的伏笔#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      const fields = pickEventFields(eff, { isForeshadow: true });
      delete fields.kind;
      updateFields(ctx, 'story_events', row.id, fields, { touchUpdatedAt: false });
      return finish('story_events', row.id, before);
    }
    // add
    if (row) {
      const before = { ...row };
      const fields = pickEventFields(eff, { isForeshadow: true });
      fields.kind = 'foreshadow';
      // CR-12：命中既有伏笔只写本次实际改动的字段（writeEff 已收缩）；未显式改状态时保留当前状态，
      // 不会把已 resolved 的伏笔重新打开。
      fields.foreshadow_status = fields.foreshadow_status || row.foreshadow_status || 'open';
      updateFields(ctx, 'story_events', row.id, fields, { touchUpdatedAt: false });
      return finish('story_events', row.id, before);
    }
    const summary = textOf(hasField(eff, 'summary') ? eff.summary : '') || itemName || textOf(lookup.summary) || textOf(lookup.name);
    if (!summary) fail('MISSING_FIELDS', '伏笔 add 缺少 summary');
    const fields = pickEventFields(eff, { isForeshadow: true });
    const insertFields = {
      work_id: Number(workId),
      chapter_id: asIntOrNull(hasField(eff, 'chapter_id') ? eff.chapter_id : null) ?? (chapterId ? Number(chapterId) : null),
      kind: 'foreshadow', summary: textOf(fields.summary) || summary,
      payload: fields.payload || '{}', foreshadow_status: fields.foreshadow_status || 'open',
      resolves_event_id: fields.resolves_event_id ?? null, dedup_key: fields.dedup_key || '',
    };
    const id = insertReturningId(ctx, 'story_events', insertFields);
    return finish('story_events', id, {});
  }

  if (target === 'story_event') {
    let row = itemId ? readRowById(ctx, 'story_events', itemId) : null;
    if (row && Number(row.work_id) !== Number(workId)) row = null;
    if (row && String(row.kind) === 'foreshadow') fail('TARGET_KIND_MISMATCH', `事件 #${row.id} 是伏笔，请用 target=foreshadow 操作`);
    if (op === 'remove') {
      if (!row) fail('ENTITY_NOT_FOUND', `要删除的故事事件#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      ctx.prepare('DELETE FROM story_events WHERE id = ?').run(Number(row.id));
      return { entity_id: Number(row.id), before, after: { removed: true } };
    }
    const fields = pickEventFields(eff, { isForeshadow: false });
    if (op === 'update') {
      if (!row) fail('ENTITY_NOT_FOUND', `要修改的故事事件#${itemId || '?'} 不存在`, { status: 404 });
      const before = { ...row };
      delete fields.dedup_key;
      // resolves_event_id 指向伏笔时同步标记回收（与 addStoryEvent 同语义），并记录到 after._effects 供回滚。
      let effects = null;
      if (fields.resolves_event_id !== undefined && fields.resolves_event_id !== null && Number(fields.resolves_event_id) !== Number(row.resolves_event_id ?? 0)) {
        effects = resolveForeshadowSideEffect(ctx, workId, fields.resolves_event_id, row.id);
      }
      updateFields(ctx, 'story_events', row.id, fields, { touchUpdatedAt: false });
      if (effects && effects.resolved_foreshadow) {
        ctx.prepare('UPDATE story_events SET foreshadow_status = ?, resolves_event_id = ? WHERE id = ?')
          .run('resolved', Number(row.id), Number(effects.resolved_foreshadow.id));
      }
      const out = finish('story_events', row.id, before);
      if (effects) out.after = { ...out.after, _effects: effects };
      return out;
    }
    if (op !== 'add') fail('UNSUPPORTED_OP', `story_event 不支持 op=${op}`);
    const summary = textOf(fields.summary) || itemName;
    if (!summary) fail('MISSING_FIELDS', '故事事件 add 缺少 summary');
    const kind = fields.kind || 'event';
    let effects = null;
    if (fields.resolves_event_id !== undefined && fields.resolves_event_id !== null) {
      effects = resolveForeshadowSideEffect(ctx, workId, fields.resolves_event_id, null);
    }
    const insertFields = {
      work_id: Number(workId),
      chapter_id: asIntOrNull(eff.chapter_id) ?? (chapterId ? Number(chapterId) : null),
      kind, summary, payload: fields.payload || '{}',
      foreshadow_status: kind === 'foreshadow' ? 'open' : '',
      resolves_event_id: fields.resolves_event_id ?? null, dedup_key: fields.dedup_key || '',
    };
    const id = insertReturningId(ctx, 'story_events', insertFields);
    if (effects && effects.resolved_foreshadow) {
      ctx.prepare('UPDATE story_events SET foreshadow_status = ?, resolves_event_id = ? WHERE id = ?')
        .run('resolved', id, Number(effects.resolved_foreshadow.id));
      effects.resolved_foreshadow.event_id = id;
    }
    const out = finish('story_events', id, {});
    if (effects) out.after = { ...out.after, _effects: effects };
    return out;
  }

  if (target === 'story_memory') {
    const existing = storyMemoryRow(ctx, workId);
    const snapshotBefore = parseJson(itemRow.before_json, {});
    const snapshotSummary = textOf(snapshotBefore && snapshotBefore.summary);
    // N-09：预览 after_json.summary（AI delta + 快照基底）——用来区分作者是否真的改了 summary。
    const previewSummary = textOf((parseJson(itemRow.after_json, {}) || {}).summary);
    if (op === 'add') {
      if (existing) {
        const before = { ...existing };
        const summary = nextMemorySummaryForExisting(existing.summary, eff, snapshotSummary, previewSummary);
        updateFields(ctx, 'story_memories', existing.id, { summary });
        return finish('story_memories', existing.id, before);
      }
      const delta = textOf(hasField(eff, 'delta') ? eff.delta : '');
      let summary = textOf(hasField(eff, 'summary') ? eff.summary : '');
      if (delta) summary = mergeMemoryText('', { summary, delta });
      if (!summary || !summary.trim()) fail('EMPTY_MEMORY', '长期记忆内容为空（需要 data.summary 或 data.delta）');
      const id = insertReturningId(ctx, 'story_memories', { work_id: Number(workId), summary });
      return finish('story_memories', id, {});
    }
    if (op !== 'update') fail('UNSUPPORTED_OP', `story_memory 不支持 op=${op}`);
    if (!existing) fail('ENTITY_NOT_FOUND', '长期记忆尚不存在，无法 update（请用 add）', { status: 404 });
    const before = { ...existing };
    const summary = nextMemorySummaryForExisting(existing.summary, eff, snapshotSummary, previewSummary);
    updateFields(ctx, 'story_memories', existing.id, { summary });
    return finish('story_memories', existing.id, before);
  }

  fail('UNKNOWN_TARGET', `无法应用 target=${target}`);
  return null;
}

function resolveForeshadowSideEffect(ctx, workId, resolvesEventId, currentEventId) {
  const ev = ctx.prepare('SELECT * FROM story_events WHERE id = ?').get(Number(resolvesEventId));
  if (!ev || Number(ev.work_id) !== Number(workId)) fail('ENTITY_NOT_FOUND', `resolves_event_id=${resolvesEventId} 指向的事件不存在或不属于该作品`, { status: 404 });
  if (String(ev.kind) !== 'foreshadow') fail('INVALID_RESOLVE_TARGET', `resolves_event_id=${resolvesEventId} 不是伏笔事件（kind=${ev.kind}）`, { status: 400 });
  const before = { ...ev };
  const already = String(ev.foreshadow_status || '') === 'resolved'
    && (currentEventId === null || Number(ev.resolves_event_id || 0) === Number(currentEventId || 0));
  // 记录回滚快照：revert 时恢复伏笔的 foreshadow_status / resolves_event_id（不碰其它字段）。
  return { resolved_foreshadow: { id: Number(ev.id), before_status: before.foreshadow_status || '', before_resolves_event_id: before.resolves_event_id ?? null, already } };
}

// ── 反馈 ─────────────────────────────────────────────────────────────────────

function getFeedbackRow(ctx, id) {
  return ctx.prepare('SELECT * FROM setting_feedback WHERE id = ?').get(Number(id)) || null;
}

function insertFeedbackRow(ctx, { workId, chapterId, changeSetId, changeItemId, target, action, aiValueJson = '', authorValueJson = '', authorNote = '' }) {
  const info = ctx.prepare(`
    INSERT INTO setting_feedback
      (work_id, chapter_id, change_set_id, change_item_id, target, action, ai_value_json, author_value_json, author_note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(workId) || 0,
    chapterId ? Number(chapterId) : null,
    changeSetId ? Number(changeSetId) : null,
    changeItemId ? Number(changeItemId) : null,
    String(target || ''), String(action || ''), String(aiValueJson || ''), String(authorValueJson || ''), String(authorNote || ''),
    ctx.now(),
  );
  return getFeedbackRow(ctx, Number(info.lastInsertRowid));
}

function shortValue(v, max = 90) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}…` : v;
  if (isPlainObject(v)) {
    for (const k of ['name', 'title', 'summary', 'fact_key', 'relation', 'content', 'note', 'state', 'background']) {
      if (typeof v[k] === 'string' && v[k].trim()) {
        const s = v[k].trim();
        return `${s.length > max ? `${s.slice(0, max)}…` : s}`;
      }
    }
    try { const s = JSON.stringify(v); return s.length > max ? `${s.slice(0, max)}…` : s; } catch (_) { return ''; }
  }
  return String(v).slice(0, max);
}

function feedbackLine(row) {
  const actionLabel = { reject: '作者拒绝', edit: '作者修改', note: '作者意见' }[row.action] || row.action || '反馈';
  const targetLabel = TARGET_LABELS[row.target] || row.target || '设定';
  const ai = row.ai_value_json ? parseJsonLoose(row.ai_value_json, null) : null;
  const author = row.author_value_json ? parseJsonLoose(row.author_value_json, null) : null;
  const aiName = isPlainObject(ai) ? textOf(ai.name || ai.title || ai.summary || ai.fact_key || ai.relation || '') : '';
  const parts = [`[${actionLabel}] ${targetLabel}${aiName ? `「${aiName.slice(0, 40)}」` : ''}`];
  const aiShort = shortValue(ai);
  if (aiShort) parts.push(`AI 原方案：${aiShort}`);
  const authorShort = shortValue(author);
  if (authorShort) parts.push(`作者改为：${authorShort}`);
  if (textOf(row.author_note)) parts.push(`作者意见：${textOf(row.author_note).slice(0, 200)}`);
  return parts.join('｜');
}

// ── 核心操作 ─────────────────────────────────────────────────────────────────

function createChangeSetCore(ctx, input = {}) {
  const workId = Number(input.workId ?? input.work_id) || 0;
  if (!workId) fail('WORK_ID_REQUIRED', '缺少 work_id');
  requireWork(ctx, workId);
  const chapterId = intOrNull(input.chapterId ?? input.chapter_id);
  if (chapterId !== null) requireChapterOfWork(ctx, chapterId, workId);
  const mode = textOf(input.mode) || 'manual';
  if (!['manual', 'one_click_book'].includes(mode)) fail('INVALID_MODE', `mode 只能是 manual / one_click_book（收到 ${mode}）`);
  const runId = textOf(input.runId ?? input.run_id);
  // changes 可以是数组，也可以是 {summary, changes} 对象；两者都交给统一 normalize。
  // 没传 changes 时把整个 input 交给 normalize（空数组允许，生成空 set）。
  let norm = normalizeChanges(input.changes !== undefined ? input.changes : input);
  if (!norm.ok) {
    fail('CHANGES_INVALID', `变更校验失败：${norm.errors.map((e) => e.message).join('；')}`, { status: 400, errors: norm.errors });
  }
  const sourceText = input.sourceText ?? input.source_text ?? '';
  if (typeof sourceText === 'string' && sourceText.trim()) {
    boundaryCheckText(ctx, workId, sourceText, { label: '来源文本', index: -1 });
  }
  // 同批前置依赖：AI 常在同一个 set 里先 add 角色、再 add 关系/知识/伏笔回收；预览时前面 add 的
  // 实体尚未落库，pending 让它们按"批次内已出现的 add"解析（apply 按 seq 顺序执行时已落库）。
  // NR-05：先做全部预览（得到 before/after），题材复验只扫本次真正写入的差异（与 apply 期同口径）。
  const previews = [];
  const pending = [];
  for (const change of norm.changes) {
    previews.push(previewItemFor(ctx, workId, chapterId, change, pending));
    pending.push({ target: change.target, op: change.op, name: change.name, lookup: change.lookup, data: change.data });
  }
  assertGenreBoundary(ctx, workId, norm.changes, { previews });
  const summary = textOf(input.summary) || norm.summary || '';
  const sourceTextSha = textOf(input.sourceTextSha ?? input.source_text_sha);
  const now = ctx.now();
  const info = ctx.prepare(`
    INSERT INTO setting_change_sets
      (work_id, chapter_id, run_id, mode, status, revision, summary, source_text_sha, created_at, updated_at, applied_at)
    VALUES (?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, '')
  `).run(Number(workId), chapterId ?? null, runId, mode, summary.slice(0, 2000), sourceTextSha.slice(0, 200), now, now);
  const setId = Number(info.lastInsertRowid) || 0;
  let seq = 0;
  for (let i = 0; i < norm.changes.length; i += 1) {
    const change = norm.changes[i];
    const preview = previews[i];
    seq += 1;
    ctx.prepare(`
      INSERT INTO setting_change_items
        (change_set_id, work_id, seq, op, target, name, target_id, lookup_json, before_json, after_json, reason, evidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      setId, Number(workId), seq, change.op, change.target, change.name || '',
      preview.target_id ?? null,
      JSON.stringify(change.lookup || {}),
      JSON.stringify(preview.before && Object.keys(preview.before).length ? preview.before : {}),
      JSON.stringify(preview.after || {}),
      change.reason || '', change.evidence || '', now,
    );
  }
  return { ok: true, change_set: readSetPublic(ctx, setId) };
}

function appendChangesCore(ctx, id, input = {}) {
  const set = getSetRow(ctx, id);
  if (!set) fail('CHANGE_SET_NOT_FOUND', `设定变更集 #${id} 不存在`, { status: 404 });
  if (!['draft', 'superseded'].includes(String(set.status))) {
    fail('CHANGE_SET_NOT_EDITABLE', `设定变更集 #${id} 状态为 ${set.status}，只有 draft / superseded 可以追加`, { status: 409 });
  }
  const workId = Number(set.work_id);
  const raw = input.append_changes !== undefined ? input.append_changes : input.changes;
  const norm = normalizeChanges(raw === undefined ? [] : raw);
  if (!norm.ok) fail('CHANGES_INVALID', `变更校验失败：${norm.errors.map((e) => e.message).join('；')}`, { status: 400, errors: norm.errors });
  const sourceText = input.sourceText ?? input.source_text ?? '';
  if (typeof sourceText === 'string' && sourceText.trim()) boundaryCheckText(ctx, workId, sourceText, { label: '来源文本', index: -1 });
  const now = ctx.now();
  const existing = listItemRows(ctx, id);
  let seq = existing.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0);
  // 追加项可以引用本组已有（尚未应用的）add 项：把既有 items 作为 pending 种子。
  const pending = existing.map((r) => ({
    target: r.target, op: r.op, name: '', lookup: parseJson(r.lookup_json, {}), data: parseJson(r.after_json, {}),
  }));
  // NR-05：与创建期一致——先预览全部追加项，再按 before/after 差异做题材复验（口径与 apply 期统一）。
  const previews = [];
  for (const change of norm.changes) {
    previews.push(previewItemFor(ctx, workId, set.chapter_id, change, pending));
    pending.push({ target: change.target, op: change.op, name: change.name, lookup: change.lookup, data: change.data });
  }
  assertGenreBoundary(ctx, workId, norm.changes, { previews });
  for (let i = 0; i < norm.changes.length; i += 1) {
    const change = norm.changes[i];
    const preview = previews[i];
    seq += 1;
    ctx.prepare(`
      INSERT INTO setting_change_items
        (change_set_id, work_id, seq, op, target, name, target_id, lookup_json, before_json, after_json, reason, evidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(id), workId, seq, change.op, change.target, change.name || '', preview.target_id ?? null,
      JSON.stringify(change.lookup || {}),
      JSON.stringify(preview.before && Object.keys(preview.before).length ? preview.before : {}),
      JSON.stringify(preview.after || {}),
      change.reason || '', change.evidence || '', now,
    );
  }
  const nextSummary = input.summary !== undefined ? textOf(input.summary).slice(0, 2000) : String(set.summary || '');
  const nextSha = input.source_text_sha !== undefined ? textOf(input.source_text_sha).slice(0, 200) : String(set.source_text_sha || '');
  ctx.prepare('UPDATE setting_change_sets SET summary = ?, source_text_sha = ?, updated_at = ? WHERE id = ?')
    .run(nextSummary, nextSha, now, Number(id));
  return { ok: true, change_set: readSetPublic(ctx, id) };
}

function reviseCore(ctx, id, input = {}) {
  const set = getSetRow(ctx, id);
  if (!set) fail('CHANGE_SET_NOT_FOUND', `设定变更集 #${id} 不存在`, { status: 404 });
  // NR-23：superseded 已被新 revision 取代，不能再修订——旧实现对 superseded 也放行，
  // 响应丢失后重试会对旧集再次 revise，产生同 revision 的多个 draft 新集与重复 feedback。
  if (String(set.status) === 'superseded') {
    fail('CHANGE_SET_NOT_EDITABLE', `设定变更集 #${id} 已被新 revision 取代（superseded），不能再次修订；请先获取最新 revision 再操作`, { status: 409 });
  }
  if (String(set.status) !== 'draft') {
    fail('CHANGE_SET_NOT_EDITABLE', `设定变更集 #${id} 状态为 ${set.status}，不能修订`, { status: 409 });
  }
  const workId = Number(set.work_id);
  const dec = normalizeDecisions(input.decisions);
  if (!dec.ok) fail('DECISION_INVALID', `作者决策校验失败：${dec.errors.map((e) => e.message).join('；')}`, { status: 400, errors: dec.errors });
  // CR-09：修订的顶层 note（"重新成书备注"）也是一条作者反馈；长度沿用决策 note 的 2000 字上限。
  const reviseNote = textOf(input && input.note);
  if (reviseNote.length > 2000) fail('NOTE_TOO_LONG', `修订备注过长（${reviseNote.length} 字，上限 2000 字）`, { status: 400 });
  const items = listItemRows(ctx, id);
  const byId = new Map(items.map((r) => [Number(r.id), r]));
  for (const d of dec.decisions) {
    if (!byId.has(d.item_id)) fail('ITEM_NOT_FOUND', `变更项 #${d.item_id} 不属于设定变更集 #${id}`, { status: 400 });
  }
  // CR-10：先校验所有 edit 决策（字段白名单/枚举/空白/引用 + 题材边界），通过后才落任何行。
  const editResults = new Map();
  for (const d of dec.decisions) {
    if (d.action !== 'edit') continue;
    const item = byId.get(d.item_id);
    const res = applyDecisionEdit(item.target, item.op, parseJson(item.after_json, {}), d);
    if (!res.ok) {
      fail('DECISION_INVALID', `作者决策校验失败：${res.errors.map((e) => e.message).join('；')}`, {
        status: 400,
        errors: res.errors.map((e) => ({ ...e, item_id: Number(item.id) })),
      });
    }
    // 引用型字段（chapter_id/category_id/resolves_event_id）做同作品存在与"不得越过当前章"校验（CR-11/NR-02）；
    // selfId 用 item.target_id（update/resolve 指向的行 id），防止作者编辑把引用改成自身。
    validateWriteRefs(ctx, workId, item.target, res.changed, set.chapter_id, { selfId: Number(item.target_id) || null });
    assertChangedValueBoundary(ctx, workId, res.changed, { label: `变更项 #${item.id} 的作者编辑值` });
    editResults.set(Number(item.id), res);
  }
  const decMap = new Map(dec.decisions.map((d) => [d.item_id, d]));
  const now = ctx.now();
  const feedbackRows = [];
  for (const d of dec.decisions) {
    const item = byId.get(d.item_id);
    const authorValueJson = d.value !== undefined ? JSON.stringify(d.value) : '';
    ctx.prepare('UPDATE setting_change_items SET author_action = ?, author_value_json = ?, author_note = ? WHERE id = ?')
      .run(d.action, authorValueJson, d.note || '', Number(item.id));
    if (['reject', 'edit', 'note'].includes(d.action)) {
      const fb = insertFeedbackRow(ctx, {
        workId, chapterId: set.chapter_id, changeSetId: Number(set.id), changeItemId: Number(item.id),
        target: item.target, action: d.action, aiValueJson: item.after_json || '{}',
        authorValueJson, authorNote: d.note || '',
      });
      if (fb) feedbackRows.push(publicFeedback(fb));
    }
  }
  if (reviseNote) {
    // 顶层 note 没有具体 target/item：target 留空、change_item_id 为 null（feedbackLine 显示为「设定」）。
    const fb = insertFeedbackRow(ctx, {
      workId, chapterId: set.chapter_id, changeSetId: Number(set.id), changeItemId: null,
      target: '', action: 'note', aiValueJson: '', authorValueJson: '', authorNote: reviseNote,
    });
    if (fb) feedbackRows.push(publicFeedback(fb));
  }
  // 旧 set → superseded
  ctx.prepare("UPDATE setting_change_sets SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, Number(set.id));
  // 新 draft set（revision+1）
  const newRevision = (Number(set.revision) || 1) + 1;
  const info = ctx.prepare(`
    INSERT INTO setting_change_sets
      (work_id, chapter_id, run_id, mode, status, revision, summary, source_text_sha, created_at, updated_at, applied_at)
    VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, '')
  `).run(
    workId, set.chapter_id ?? null, set.run_id || '', set.mode || 'manual', newRevision,
    String(set.summary || '').slice(0, 2000), String(set.source_text_sha || '').slice(0, 200), now, now,
  );
  const newId = Number(info.lastInsertRowid) || 0;
  let seq = 0;
  for (const item of items) {
    const d = decMap.get(Number(item.id));
    if (d && d.action === 'reject') continue;
    seq += 1;
    let afterJson = item.after_json || '{}';
    let authorAction = '';
    let authorValueJson = '';
    let authorNote = '';
    if (d && d.action === 'edit') {
      const res = editResults.get(Number(item.id));
      afterJson = JSON.stringify(res ? res.effective : effectiveAfter(parseJson(item.after_json, {}), d, item.target));
      authorAction = 'edit';
      authorValueJson = JSON.stringify(d.value);
      authorNote = d.note || '';
    } else if (d && (d.action === 'accept' || d.action === 'note')) {
      authorAction = d.action;
      authorNote = d.note || '';
      if (d.action === 'note' && d.value !== undefined) authorValueJson = JSON.stringify(d.value);
    }
    ctx.prepare(`
      INSERT INTO setting_change_items
        (change_set_id, work_id, seq, op, target, name, target_id, lookup_json, before_json, after_json, reason, evidence, author_action, author_value_json, author_note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId, workId, seq, item.op, item.target, itemLocatorName(item), item.target_id ?? null,
      item.lookup_json || '{}', item.before_json || '{}', afterJson,
      item.reason || '', item.evidence || '', authorAction, authorValueJson, authorNote, now,
    );
  }
  return {
    ok: true,
    change_set: readSetPublic(ctx, newId),
    previous_change_set_id: Number(set.id),
    revision: newRevision,
    feedback: feedbackRows,
  };
}

/**
 * 事务内应用变更集（**不开事务**）：adopt 的 withTx、OCB commit 的 withTx 都直接调用它。
 * @param {object} opts {db, prepare?, now?, withTx?}
 */
export function applyChangeSetTx(opts, changeSetId, options = {}) {
  return applyChangeSetCore(normalizeDeps(opts), changeSetId, options);
}

function applyChangeSetCore(ctx, changeSetId, options = {}) {
  const id = Number(changeSetId) || 0;
  const set = getSetRow(ctx, id);
  if (!set) fail('CHANGE_SET_NOT_FOUND', `设定变更集 #${id} 不存在`, { status: 404 });
  const workId = Number(set.work_id);
  if (options.workId !== undefined && options.workId !== null && Number(options.workId) !== workId) {
    fail('CHANGE_SET_WORK_MISMATCH', `设定变更集 #${id} 不属于作品 #${options.workId}`, { status: 400 });
  }
  const items = listItemRows(ctx, id);
  if (String(set.status) === 'applied') {
    return {
      ok: true,
      change_set: publicSet(set, items),
      applied: items.filter((i) => i.applied_entity_id).map((i) => ({ item_id: Number(i.id), target: i.target, entity_id: Number(i.applied_entity_id) })),
      skipped: [], feedback: [], idempotent: true,
    };
  }
  if (String(set.status) === 'discarded') {
    fail('CHANGE_SET_DISCARDED', `设定变更集 #${id} 已丢弃，不能应用`, { status: 409 });
  }
  // CR-07：superseded 已被新 revision 取代，绝不能再应用（否则会用 AI 原值覆盖已应用的新版本）；
  // 只有 draft 或 reverted（撤销后重放）可以应用。
  if (!['draft', 'reverted'].includes(String(set.status))) {
    const msg = String(set.status) === 'superseded'
      ? `设定变更集 #${id} 已被新 revision 取代（superseded），不能应用旧版本；请应用最新 revision`
      : `设定变更集 #${id} 状态为 ${set.status}，不能应用`;
    fail('CHANGE_SET_NOT_APPLICABLE', msg, { status: 409 });
  }
  const dec = normalizeDecisions(options.decisions);
  if (!dec.ok) fail('DECISION_INVALID', `作者决策校验失败：${dec.errors.map((e) => e.message).join('；')}`, { status: 400, errors: dec.errors });
  const byId = new Map(items.map((r) => [Number(r.id), r]));
  for (const d of dec.decisions) {
    if (!byId.has(d.item_id)) fail('ITEM_NOT_FOUND', `变更项 #${d.item_id} 不属于设定变更集 #${id}`, { status: 400 });
  }
  // CR-11：应用章节 = options.chapterId ?? set.chapter_id；两者都要是"本作品真实存在的章节"。
  const requestedChapterRaw = options.chapterId !== undefined ? options.chapterId : options.chapter_id;
  let chapterId = set.chapter_id === null || set.chapter_id === undefined ? null : Number(set.chapter_id);
  if (requestedChapterRaw !== undefined && requestedChapterRaw !== null && requestedChapterRaw !== '') {
    const n = intOrNull(requestedChapterRaw);
    if (n === null) fail('INVALID_CHAPTER_ID', `options.chapterId 必须是正整数（收到 ${JSON.stringify(requestedChapterRaw)}）`, { status: 400 });
    chapterId = n;
  }
  if (chapterId !== null) requireChapterOfWork(ctx, chapterId, workId);
  // CR-10：edit 决策在写任何行之前统一做字段白名单/枚举/空白校验（事务内也保持"要么全做要么全不做"）。
  const editResults = new Map();
  for (const d of dec.decisions) {
    if (d.action !== 'edit') continue;
    const item = byId.get(d.item_id);
    const res = applyDecisionEdit(item.target, item.op, parseJson(item.after_json, {}), d);
    if (!res.ok) {
      fail('DECISION_INVALID', `作者决策校验失败：${res.errors.map((e) => e.message).join('；')}`, {
        status: 400,
        errors: res.errors.map((e) => ({ ...e, item_id: Number(item.id) })),
      });
    }
    editResults.set(d.item_id, res);
  }
  const decMap = new Map(dec.decisions.map((d) => [d.item_id, d]));
  const now = ctx.now();
  const contract = resolveWorkContract(workRowOf(ctx, workId) || {});
  // 重放（reverted → 再次应用）：先回到 draft 语义，逐项重读当前行刷新 before_json
  const reapplying = String(set.status) === 'reverted';
  const applied = [];
  const skipped = [];
  const feedback = [];
  // NR-03：同集内先 remove 再 add 同名的实体（角色归档 / 伏笔 dropped）→ 后一条 add 是"复活/重开"，
  // 强制写回 archived=0 / foreshadow_status='open'（旧实现按 after vs before 差异收缩，把 archived/status
  // 视为未变化而丢掉，结果预览显示复活、实际落库仍归档/丢弃）。
  // 只认「本集前面真的 remove 过的同一实体」，不会解除草稿后作者手动归档的保护（R14/CR-03）。
  const removedEntityKeys = new Set();
  // N-03：本批前置角色 add / 改名产生的「旧定位名 → 已应用新名」映射（支持链式改名）。
  // 同批后续关系 / 知识项仍按旧名引用时，靠它在 apply 期解析到实际落库的新名。
  const characterNameAliases = new Map();
  const resolveCharacterAlias = (name) => {
    let cur = textOf(name);
    if (!cur) return cur;
    const seen = new Set();
    while (characterNameAliases.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const next = characterNameAliases.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  };
  for (const item of items) {
    const itemId = Number(item.id);
    const d = decMap.get(itemId) || null;
    // 历史被作者拒绝（author_action='reject'）的项在再次应用（如 revert 后重放）时继续跳过；
    // 本次显式传了 decisions（例如改成 accept）才以新决策为准。
    if (!d && String(item.author_action || '') === 'reject') {
      skipped.push({ item_id: itemId, target: item.target, action: 'reject', stored: true });
      continue;
    }
    const beforeOriginal = parseJson(item.before_json, {});
    const afterOriginal = parseJson(item.after_json, {});
    // 1) 记录决策到 item
    if (d) {
      const authorValueJson = d.value !== undefined ? JSON.stringify(d.value) : '';
      ctx.prepare('UPDATE setting_change_items SET author_action = ?, author_value_json = ?, author_note = ? WHERE id = ?')
        .run(d.action, authorValueJson, d.note || '', itemId);
    }
    // 2) 拒绝：记录反馈后跳过（不应用、不产生实体变更）
    if (d && d.action === 'reject') {
      const fb = insertFeedbackRow(ctx, {
        workId, chapterId, changeSetId: id, changeItemId: itemId,
        target: item.target, action: 'reject', aiValueJson: item.after_json || '{}',
        authorValueJson: '', authorNote: d.note || '',
      });
      if (fb) feedback.push(publicFeedback(fb));
      skipped.push({ item_id: itemId, target: item.target, action: 'reject' });
      continue;
    }
    // 3) 有效 after（edit 覆盖；edit 已在上方预校验）
    // N-03：同批前置项把角色改名为「新名」后，后续引用项（关系端点 / 知识角色）仍可能写旧定位名——
    // 先把引用字段按本批映射解析到新名，再参与差异收缩 / 边界复验 / 落库。
    // R4-06：`add character` 是**新建项**（或按预览 target_id 的 upsert），不得因旧名别名被解析到
    // 已改名实体上——同批改名后旧名被新角色复用时，静默覆盖既有角色字段属于数据损坏。
    const rawEff = d && d.action === 'edit' ? editResults.get(itemId).effective : afterOriginal;
    const aliasResolverForItem = (item.target === 'character' && item.op === 'add') ? null : resolveCharacterAlias;
    const eff = aliasCharacterRefs(item.target, rawEff, aliasResolverForItem);
    // 只写"本次变更真正涉及的字段"（CR-03）：after_json 在 draft 阶段是对目标整行的预览，整行写回会把
    // 草稿创建之后作者/别处对其它字段的修改静默覆盖。范围：update 项 + 同名命中既有行的 add（upsert）。
    // 按 (after_json vs before_json 的差异) ∪ (作者 edit 相对 after_json 的差异) 收缩。
    let writeEff = eff;
    const shrinkWritable = item.op === 'update' || (item.op === 'add' && Number(beforeOriginal.id) > 0);
    if (shrinkWritable) {
      const changed = {};
      for (const k of Object.keys(eff)) {
        if (k === '_effects' || k === 'id' || k === 'work_id' || k === 'created_at' || k === 'updated_at' || k === 'removed') continue;
        const v = JSON.stringify(eff[k]);
        const intended = JSON.stringify(afterOriginal[k]) !== JSON.stringify(beforeOriginal[k]);
        const authorChanged = v !== JSON.stringify(afterOriginal[k]);
        if (intended || authorChanged) changed[k] = eff[k];
      }
      writeEff = changed;
    }
    // NR-03：同集 remove → add 同名 = 复活/重开，强制写回活跃状态（预览与落库一致）。
    if (item.op === 'add' && item.target_id) {
      const entityKey = `${TARGET_TABLE[item.target]}:${Number(item.target_id)}`;
      if (removedEntityKeys.has(entityKey)) {
        if (item.target === 'character') writeEff = { ...writeEff, archived: 0 };
        else if (item.target === 'foreshadow') writeEff = { ...writeEff, foreshadow_status: 'open' };
      }
    }
    // 4) 题材边界复验（用当前作品契约 + 实际写字段/编辑差异）
    if (item.op === 'add' || item.op === 'update') validateWriteRefs(ctx, workId, item.target, writeEff, chapterId, { selfId: Number(item.target_id) || null });
    const boundaryText = effectiveBoundaryText(item.target, item.op, writeEff, beforeOriginal);
    if (boundaryText) {
      const v = genreViolationOf(contract, boundaryText);
      if (v) {
        fail('GENRE_BOUNDARY_VIOLATION', `设定变更项 #${itemId}（${describeChange({ op: item.op, target: item.target, name: itemLocatorName(item), data: writeEff })}）越过题材边界：${v.message}`, {
          status: 400,
          errors: [{ index: items.indexOf(item), code: v.code, message: v.message, terms: v.terms }],
          detail: { item_id: itemId, terms: v.terms, genre: v.genre, world_mode: v.world_mode },
        });
      }
    }
    // 5) 应用（内部会重读目标当前行 → before 为"变更前完整行"）
    const result = applyOneItem(ctx, set, item, writeEff, workId, chapterId, resolveCharacterAlias);
    // N-03：记录本批角色改名映射（旧定位名 → 实际落库的新名），供同批后续引用项解析。
    if (item.target === 'character' && item.op !== 'remove' && result && result.entity_id) {
      const appliedName = textOf(result.after && result.after.name);
      if (appliedName) {
        // R4-06：同批 add 复用「刚被改名释放的旧名」时，它是一个新实体——不能再让旧名别名把它
        // 指回被改名的旧实体；后续按该名字的引用应落到这个新角色上。
        if (item.op === 'add') characterNameAliases.delete(appliedName);
        const oldNames = [
          itemLocatorName(item),
          textOf(parseJson(item.lookup_json, {}).name),
          textOf(beforeOriginal.name),
          textOf(afterOriginal.name),
        ];
        for (const oldName of oldNames) {
          if (oldName && oldName !== appliedName) characterNameAliases.set(oldName, appliedName);
        }
      }
    }
    // 6) 写回 item：before_json（变更前完整行）、after_json（应用后完整行 / 效果）、target_id、applied_entity_id
    const beforeJson = JSON.stringify(result.before && Object.keys(result.before).length ? result.before : {});
    const afterJson = JSON.stringify(result.after || {});
    const targetId = item.op === 'add' ? Number(result.entity_id) : Number(item.target_id || result.entity_id);
    const authorValueJson = d && d.value !== undefined ? JSON.stringify(d.value) : '';
    ctx.prepare(`
      UPDATE setting_change_items
      SET target_id = ?, before_json = ?, after_json = ?, applied_entity_id = ?,
          author_action = CASE WHEN ? <> '' THEN ? ELSE author_action END,
          author_value_json = CASE WHEN ? <> '' THEN ? ELSE author_value_json END,
          author_note = CASE WHEN ? <> '' THEN ? ELSE author_note END
      WHERE id = ?
    `).run(
      targetId ? Number(targetId) : null, beforeJson, afterJson, Number(result.entity_id),
      d ? d.action : '', d ? d.action : '',
      authorValueJson, authorValueJson,
      d ? (d.note || '') : '', d ? (d.note || '') : '',
      itemId,
    );
    applied.push({ item_id: itemId, target: item.target, entity_id: Number(result.entity_id) });
    if (item.op === 'remove') removedEntityKeys.add(`${TARGET_TABLE[item.target]}:${Number(result.entity_id)}`);
    // 7) edit / note 写反馈（reject 已在上方写）
    if (d && ['edit', 'note'].includes(d.action)) {
      const fb = insertFeedbackRow(ctx, {
        workId, chapterId, changeSetId: id, changeItemId: itemId,
        target: item.target, action: d.action, aiValueJson: item.after_json || '{}',
        authorValueJson, authorNote: d.note || '',
      });
      if (fb) feedback.push(publicFeedback(fb));
    }
  }
  ctx.prepare("UPDATE setting_change_sets SET status = 'applied', updated_at = ?, applied_at = ? WHERE id = ?").run(now, now, id);
  return {
    ok: true,
    change_set: readSetPublic(ctx, id),
    applied,
    skipped,
    feedback,
    idempotent: false,
    reapplied: reapplying,
  };
}

function discardChangeSetCore(ctx, id, options = {}) {
  const set = getSetRow(ctx, id);
  if (!set) fail('CHANGE_SET_NOT_FOUND', `设定变更集 #${id} 不存在`, { status: 404 });
  if (options.workId !== undefined && options.workId !== null && Number(options.workId) !== Number(set.work_id)) {
    fail('CHANGE_SET_WORK_MISMATCH', `设定变更集 #${id} 不属于作品 #${options.workId}`, { status: 400 });
  }
  if (!['draft', 'superseded'].includes(String(set.status))) {
    fail('CHANGE_SET_NOT_DISCARDABLE', `设定变更集 #${id} 状态为 ${set.status}，只有 draft / superseded 可以丢弃`, { status: 409 });
  }
  ctx.prepare("UPDATE setting_change_sets SET status = 'discarded', updated_at = ? WHERE id = ?").run(ctx.now(), Number(id));
  return { ok: true, change_set: readSetPublic(ctx, id) };
}

function revertOneItem(ctx, setRow, item) {
  const target = item.target; const op = item.op;
  const before = parseJson(item.before_json, {});
  const after = parseJson(item.after_json, {});
  const table = TARGET_TABLE[target];
  const appliedId = Number(item.applied_entity_id || item.target_id) || 0;
  let overwritten = false;
  let restored = false;
  const beforeHasId = isPlainObject(before) && Number(before.id) > 0;
  const effects = isPlainObject(after._effects) ? after._effects : null;

  const currentById = () => readRowById(ctx, table, appliedId);

  if (target === 'character') {
    let row = appliedId ? readRowById(ctx, 'characters', appliedId) : null;
    if (row && Number(row.work_id) !== Number(setRow.work_id)) row = null;
    const locatorName = itemLocatorName(item);
    if (!row && !appliedId && locatorName) row = findCharacterByAny(ctx, setRow.work_id, { id: null, name: locatorName });
    if (op === 'add' && !beforeHasId) {
      if (row) {
        overwritten = !sameFields('character', row, after);
        ctx.prepare('UPDATE characters SET archived = 1, updated_at = ? WHERE id = ?').run(ctx.now(), Number(row.id));
        restored = true;
      }
      return { overwritten, restored };
    }
    if (!row) overwritten = true;
    else overwritten = !sameFields('character', row, after);
    restored = restoreRow(ctx, 'characters', before);
    return { overwritten, restored };
  }

  if (target === 'foreshadow' || target === 'story_event') {
    const row = appliedId ? readRowById(ctx, 'story_events', appliedId) : null;
    if (op === 'add' && !beforeHasId) {
      // 撤销新增：删除事件；如带回收副作用，恢复伏笔状态
      if (row) {
        overwritten = !sameFields(target, row, after);
        ctx.prepare('DELETE FROM story_events WHERE id = ?').run(Number(row.id));
        restored = true;
      }
      if (effects && isPlainObject(effects.resolved_foreshadow)) {
        const ef = effects.resolved_foreshadow;
        const fRow = readRowById(ctx, 'story_events', Number(ef.id));
        if (fRow) {
          if (String(fRow.foreshadow_status || '') !== 'resolved') overwritten = true;
          ctx.prepare('UPDATE story_events SET foreshadow_status = ?, resolves_event_id = ? WHERE id = ?')
            .run(String(ef.before_status || ''), ef.before_resolves_event_id ?? null, Number(ef.id));
          restored = true;
        }
      }
      return { overwritten, restored };
    }
    if (op === 'remove' && target === 'story_event') {
      // 故事事件物理删除 → 插回 before
      if (row) overwritten = true;
      restored = restoreRow(ctx, 'story_events', before);
      return { overwritten, restored };
    }
    // update / resolve / remove（伏笔置 dropped）→ 恢复整行
    if (!row) overwritten = true;
    else overwritten = !sameFields(target, row, after);
    restored = restoreRow(ctx, 'story_events', before);
    if (effects && isPlainObject(effects.resolved_foreshadow)) {
      const ef = effects.resolved_foreshadow;
      const fRow = readRowById(ctx, 'story_events', Number(ef.id));
      if (fRow) {
        if (String(fRow.foreshadow_status || '') !== 'resolved') overwritten = true;
        ctx.prepare('UPDATE story_events SET foreshadow_status = ?, resolves_event_id = ? WHERE id = ?')
          .run(String(ef.before_status || ''), ef.before_resolves_event_id ?? null, Number(ef.id));
        restored = true;
      }
    }
    return { overwritten, restored };
  }

  if (target === 'story_memory') {
    const row = appliedId ? readRowById(ctx, 'story_memories', appliedId) : storyMemoryRow(ctx, setRow.work_id);
    if (beforeHasId) {
      if (!row) overwritten = true;
      else overwritten = !sameFields('story_memory', row, after);
      restored = restoreRow(ctx, 'story_memories', before);
      return { overwritten, restored };
    }
    // add 前没有记忆 → 撤销时删掉新增行
    if (op === 'add') {
      if (row) {
        overwritten = !sameFields('story_memory', row, after);
        ctx.prepare('DELETE FROM story_memories WHERE id = ?').run(Number(row.id));
        restored = true;
      }
      return { overwritten, restored };
    }
  }

  // 其余：可物理删除恢复的表（relation / knowledge / world_entry / term / plotline / story_event）
  const row = appliedId ? readRowById(ctx, table, appliedId) : null;
  if (op === 'add' && !beforeHasId) {
    if (row) {
      overwritten = !sameFields(target, row, after);
      ctx.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(row.id));
      restored = true;
    }
    if (effects && isPlainObject(effects.resolved_foreshadow)) {
      const ef = effects.resolved_foreshadow;
      const fRow = readRowById(ctx, 'story_events', Number(ef.id));
      if (fRow) {
        if (String(fRow.foreshadow_status || '') !== 'resolved') overwritten = true;
        ctx.prepare('UPDATE story_events SET foreshadow_status = ?, resolves_event_id = ? WHERE id = ?')
          .run(String(ef.before_status || ''), ef.before_resolves_event_id ?? null, Number(ef.id));
        restored = true;
      }
    }
    return { overwritten, restored };
  }
  if (op === 'remove' && !beforeHasId) return { overwritten, restored };
  // 物理删除类 remove：apply 后行本就不存在——行缺失是预期，不算 overwritten；只有行又出现了才标记。
  if (op === 'remove') {
    if (row) overwritten = true;
    restored = restoreRow(ctx, table, before);
    return { overwritten, restored };
  }
  if (!row) overwritten = true;
  else overwritten = !sameFields(target, row, after);
  restored = restoreRow(ctx, table, before);
  return { overwritten, restored };
}

function revertChangeSetCore(ctx, id, options = {}) {
  const set = getSetRow(ctx, id);
  if (!set) fail('CHANGE_SET_NOT_FOUND', `设定变更集 #${id} 不存在`, { status: 404 });
  if (options.workId !== undefined && options.workId !== null && Number(options.workId) !== Number(set.work_id)) {
    fail('CHANGE_SET_WORK_MISMATCH', `设定变更集 #${id} 不属于作品 #${options.workId}`, { status: 400 });
  }
  if (String(set.status) !== 'applied') {
    fail('CHANGE_SET_NOT_APPLIED', `设定变更集 #${id} 状态为 ${set.status}，只有 applied 可以撤销`, { status: 409 });
  }
  const items = listItemRows(ctx, id);
  let overwritten = false;
  const overwrittenItems = [];
  const revertedItems = [];
  // 逆序撤销：后应用的先撤（若同一目标在组内被多次修改，先还原较新的状态）。
  for (const item of [...items].reverse()) {
    // 被作者拒绝（从未应用）的项没有 applied_entity_id：不对它做任何恢复。
    if (!Number(item.applied_entity_id)) continue;
    const r = revertOneItem(ctx, set, item);
    if (r.overwritten) {
      overwritten = true;
      overwrittenItems.push(Number(item.id));
    }
    if (r.restored) revertedItems.push(Number(item.id));
  }
  ctx.prepare("UPDATE setting_change_sets SET status = 'reverted', updated_at = ? WHERE id = ?").run(ctx.now(), Number(id));
  return {
    ok: true,
    reverted: true,
    overwritten,
    overwritten_items: overwrittenItems,
    reverted_items: revertedItems,
    change_set: readSetPublic(ctx, id),
  };
}

// ── 工厂 ─────────────────────────────────────────────────────────────────────

export function createCanonStore(opts) {
  const ctx = normalizeDeps(opts);

  const listFeedbackCore = (filter = {}) => {
    const workId = Number(filter.workId ?? filter.work_id) || 0;
    if (!workId) return [];
    const limitRaw = Number(filter.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.trunc(limitRaw)) : 50;
    return ctx.prepare('SELECT * FROM setting_feedback WHERE work_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(workId, limit).map(publicFeedback);
  };

  return {
    // 读
    getChangeSet: (id) => readSetPublic(ctx, id),
    listChangeSets: (filter = {}) => {
      const workId = Number(filter.workId ?? filter.work_id) || 0;
      if (!workId) fail('WORK_ID_REQUIRED', '缺少 work_id');
      const where = ['work_id = ?'];
      const args = [workId];
      const chapterId = intOrNull(filter.chapterId ?? filter.chapter_id);
      if (chapterId !== null) { where.push('chapter_id = ?'); args.push(chapterId); }
      const status = textOf(filter.status);
      if (status) { where.push('status = ?'); args.push(status); }
      // CR-26：可选 limit（默认仍不截断，保持旧调用行为；HTTP 层给默认上限，避免长跑响应无限膨胀）。
      const limitRaw = Number(filter.limit);
      let limitSql = '';
      if (Number.isFinite(limitRaw) && limitRaw > 0) {
        limitSql = ' LIMIT ?';
        args.push(Math.min(1000, Math.trunc(limitRaw)));
      }
      const rows = ctx.prepare(`SELECT * FROM setting_change_sets WHERE ${where.join(' AND ')} ORDER BY id DESC${limitSql}`).all(...args);
      if (!rows.length) return [];
      // CR-26：批量取 items（按 change_set_id IN (...) 分块），不再每个 set 一次查询（N+1）；
      // 每个 set 内的 items 仍按 seq ASC, id ASC 排序，返回形状与逐组查询完全一致。
      const itemsBySet = new Map();
      const ids = rows.map((row) => Number(row.id));
      const CHUNK = 400;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const itemRows = ctx.prepare(`SELECT * FROM setting_change_items WHERE change_set_id IN (${placeholders}) ORDER BY seq ASC, id ASC`).all(...chunk);
        for (const it of itemRows) {
          const key = Number(it.change_set_id);
          if (!itemsBySet.has(key)) itemsBySet.set(key, []);
          itemsBySet.get(key).push(it);
        }
      }
      return rows.map((row) => publicSet(row, itemsBySet.get(Number(row.id)) || []));
    },
    listFeedback: listFeedbackCore,
    recentFeedbackText: (workId, limit = 20) => listFeedbackCore({ workId, limit }).map(feedbackLine),

    // 写（每个方法自带深度感知事务；applyChangeSetTx 例外——它给外层事务复用）
    createChangeSet: (input) => ctx.withTx(() => createChangeSetCore(ctx, input)),
    appendChanges: (id, input) => ctx.withTx(() => appendChangesCore(ctx, id, input)),
    revise: (id, input) => ctx.withTx(() => reviseCore(ctx, id, input)),
    applyChangeSet: (id, options) => ctx.withTx(() => applyChangeSetCore(ctx, id, options)),
    applyChangeSetTx: (id, options) => applyChangeSetCore(ctx, id, options),
    discardChangeSet: (id, options) => ctx.withTx(() => discardChangeSetCore(ctx, id, options)),
    revertChangeSet: (id, options) => ctx.withTx(() => revertChangeSetCore(ctx, id, options)),
    // 供 OCB stage/append 用：把归一化后的变更渲染成提示词块（纯函数直通）
    buildBlock: (changes) => buildChangesBlock(changes),
    buildChangesBlock,
  };
}

export { buildChangesBlock };
