/**
 * ai/canon/changes.mjs —— 设定变更项 JSON 协议的纯函数校验/归一化（契约 §2，G1）
 *
 * 纪律：
 *   · 未识别的 target/op、缺少定位信息、缺少必填字段 → 校验失败（errors 里带中文原因），
 *     **绝不静默丢弃**：调用方（store / HTTP / OCB stage）据此拒绝整批变更；
 *   · 本模块不碰数据库、不调模型、不读环境：只做纯函数变换，可离线断言。
 */

export const CANON_TARGETS = [
  'character', 'character_relation', 'character_knowledge', 'world_entry', 'term',
  'plotline', 'foreshadow', 'story_event', 'story_memory',
];
export const CANON_OPS = ['add', 'update', 'remove', 'resolve'];
export const KNOWLEDGE_STATES = ['known', 'unknown', 'suspected', 'false_belief'];
export const TARGET_LABELS = {
  character: '角色',
  character_relation: '角色关系',
  character_knowledge: '角色知识边界',
  world_entry: '世界观词条',
  term: '设定词条',
  plotline: '剧情线',
  foreshadow: '伏笔',
  story_event: '故事事件',
  story_memory: '长期记忆',
};
export const OP_LABELS = { add: '新增', update: '修改', remove: '删除', resolve: '回收' };

export const MAX_CHANGES = 200;
export const MAX_TEXT_CHARS = 4000;
/** 主键文本字段（角色名 / 标题 / 伏笔摘要 / 事实键）的字符上限（与 raw.name 与作者 edit 上限对齐，NR-28）。 */
export const MAX_KEY_TEXT_CHARS = 200;
/** 其余可写文本字段（背景 / 内容 / 备注 / 记忆摘要 / payload 等）的字符上限（NR-28）。 */
export const MAX_FIELD_TEXT_CHARS = 20000;

/** 各 target 可写字段（校验 update 是否真的有字段可改；store 也按这份白名单写库）。 */
export const WRITABLE_FIELDS = Object.freeze({
  character: ['name', 'aliases', 'identity', 'appearance', 'personality', 'background', 'status', 'tags', 'mes_example', 'system_prompt'],
  character_relation: ['relation', 'description'],
  character_knowledge: ['fact_key', 'state', 'note', 'learned_chapter_index'],
  world_entry: ['title', 'content', 'keywords', 'priority', 'is_pinned', 'position'],
  term: ['title', 'content', 'tags', 'category_id'],
  plotline: ['title', 'kind', 'summary', 'position'],
  foreshadow: ['summary', 'payload', 'foreshadow_status', 'chapter_id', 'resolves_event_id'],
  story_event: ['kind', 'summary', 'payload', 'resolves_event_id', 'chapter_id'],
  story_memory: ['summary', 'delta'],
});

/** 主键文本字段：允许为空会导致实体"失名"（角色名/标题/摘要/事实键被清空），任何写入路径都拒绝空白。 */
const KEY_TEXT_FIELDS = Object.freeze({
  character: ['name'],
  world_entry: ['title'],
  term: ['title'],
  plotline: ['title'],
  foreshadow: ['summary'],
  story_event: ['summary'],
  character_knowledge: ['fact_key'],
  story_memory: ['summary'],
});
const FORESHADOW_STATUSES = ['open', 'resolved', 'dropped'];

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (obj, key) => !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
const textOf = (v) => (v === undefined || v === null ? '' : String(v).trim());
const hasAnyField = (data, fields) => fields.some((f) => hasOwn(data, f) && data[f] !== undefined && data[f] !== null && data[f] !== '');
/**
 * 正整数解析（NR-27）：只接受 number 安全正整数或纯数字字符串（可带首尾空白）。
 * 旧实现 `Number(v)` 会把 true/[1]/'1e2' 强转成 1/1/100 并落库，畸形 AI 输出可能误改实体；
 * 这里拒绝 boolean / 数组 / 对象 / 空串 / 科学计数法。
 */
export function strictPositiveIntOrNull(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : null;
  if (typeof v === 'string') {
    const text = v.trim();
    if (!/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}
const positiveIntOrNull = strictPositiveIntOrNull;

// 数据键必须白名单化：__proto__ 赋值会改对象原型（任何深度都拒绝，fail-closed）。
// constructor / prototype 作为**顶层** data/lookup/decision 键拒绝（不是合法可写字段/定位键），
// 但允许出现在自由 JSON（如 payload: { prototype: '机甲原型' }）里——那里只是普通数据（NR-26）。
const UNSAFE_KEYS = new Set(['__proto__']);
const TOP_LEVEL_UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** JSON 可序列化检查 + 深拷贝（拒绝函数/undefined/NaN/循环引用/危险键；深度上限 8）。 */
function sanitizeJsonValue(value, depth = 0, seen = new Set()) {
  if (value === null) return { ok: true, value: null };
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return { ok: true, value };
  if (t === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  if (t !== 'object') return { ok: false };
  if (depth > 8) return { ok: false };
  if (seen.has(value)) return { ok: false };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        if (item === undefined) return { ok: false };
        const r = sanitizeJsonValue(item, depth + 1, seen);
        if (!r.ok) return r;
        out.push(r.value);
      }
      return { ok: true, value: out };
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k) || (depth === 0 && TOP_LEVEL_UNSAFE_KEYS.has(k))) return { ok: false };
      if (v === undefined) return { ok: false };
      const r = sanitizeJsonValue(v, depth + 1, seen);
      if (!r.ok) return r;
      out[k] = r.value;
    }
    return { ok: true, value: out };
  } finally {
    seen.delete(value);
  }
}

/**
 * 角色定位器（名字或数字 id；也接受 {id?, name?} / {id?, title?} 对象）。
 * 为什么先判 isPlainObject：对象直接走 String(raw) 会变成 "[object Object]"，被当成一个"名字"
 * 通过校验，最后在 store 里解引用 null 抛 TypeError（P3-02）。空对象必须视为"没有定位信息"。
 */
function endpointOf(raw) {
  if (raw === undefined || raw === null || raw === '') return { id: null, name: '' };
  if (isPlainObject(raw)) {
    const id = positiveIntOrNull(raw.id);
    const nm = textOf(raw.name) || textOf(raw.title);
    return { id, name: nm };
  }
  if (typeof raw === 'number') {
    const n = positiveIntOrNull(raw);
    return n !== null ? { id: n, name: '' } : { id: null, name: '' };
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { id: null, name: '' };
    if (/^\d+$/.test(text)) {
      const n = positiveIntOrNull(text);
      return n !== null ? { id: n, name: '' } : { id: null, name: '' };
    }
    return { id: null, name: text };
  }
  return { id: null, name: '' };
}

function relationEndpoint(lookup, data, side) {
  const lk = isPlainObject(lookup) ? lookup : {};
  const idKeys = side === 'from' ? ['from_id', 'fromId'] : ['to_id', 'toId'];
  for (const k of idKeys) {
    const n = positiveIntOrNull(lk[k]);
    if (n !== null) return { id: n, name: '' };
  }
  return endpointOf(lk[side]);
}

function knowledgeCharacter(lookup, data) {
  const lk = isPlainObject(lookup) ? lookup : {};
  const d = isPlainObject(data) ? data : {};
  for (const src of [lk, d]) {
    for (const k of ['character_id', 'characterId']) {
      const n = positiveIntOrNull(src[k]);
      if (n !== null) return { id: n, name: '' };
    }
  }
  for (const src of [lk, d]) {
    const ep = endpointOf(src.character);
    if (ep.id !== null || ep.name) return ep;
  }
  return { id: null, name: '' };
}

function pushError(errors, index, code, message) {
  errors.push({ index, code, message });
}

function normalizeOneChange(raw, index, errors) {
  const at = `第 ${index + 1} 条变更`;
  if (!isPlainObject(raw)) {
    pushError(errors, index, 'CHANGE_NOT_OBJECT', `${at}不是对象`);
    return null;
  }
  const op = textOf(raw.op).toLowerCase();
  if (!CANON_OPS.includes(op)) {
    pushError(errors, index, 'UNKNOWN_OP', `${at}：op 无法识别「${textOf(raw.op) || '(空)'}」，只允许 ${CANON_OPS.join(' / ')}`);
    return null;
  }
  const target = textOf(raw.target).toLowerCase();
  if (!CANON_TARGETS.includes(target)) {
    pushError(errors, index, 'UNKNOWN_TARGET', `${at}：target 无法识别「${textOf(raw.target) || '(空)'}」，只允许 ${CANON_TARGETS.join(' / ')}`);
    return null;
  }
  if (op === 'resolve' && target !== 'foreshadow') {
    pushError(errors, index, 'RESOLVE_TARGET_INVALID', `${at}：op=resolve 仅用于 foreshadow（收到 target=${target}）`);
    return null;
  }
  if (target === 'story_memory' && !['add', 'update'].includes(op)) {
    pushError(errors, index, 'OP_NOT_SUPPORTED', `${at}：story_memory 只支持 add / update（收到 op=${op}）`);
    return null;
  }

  let id = null;
  if (raw.id !== undefined && raw.id !== null && raw.id !== '') {
    const n = positiveIntOrNull(raw.id);
    if (n === null) {
      pushError(errors, index, 'INVALID_ID', `${at}：id 必须是正整数（收到 ${JSON.stringify(raw.id)}）`);
      return null;
    }
    id = n;
  }

  let data = {};
  if (raw.data !== undefined && raw.data !== null) {
    if (!isPlainObject(raw.data)) {
      pushError(errors, index, 'INVALID_DATA', `${at}：data 必须是对象`);
      return null;
    }
    const san = sanitizeJsonValue(raw.data);
    if (!san.ok) {
      pushError(errors, index, 'INVALID_DATA', `${at}：data 含无法序列化的值或嵌套过深`);
      return null;
    }
    data = san.value;
  }

  const lookup = {};
  if (raw.lookup !== undefined && raw.lookup !== null) {
    if (!isPlainObject(raw.lookup)) {
      pushError(errors, index, 'INVALID_LOOKUP', `${at}：lookup 必须是对象`);
      return null;
    }
    const san = sanitizeJsonValue(raw.lookup);
    if (!san.ok) {
      pushError(errors, index, 'INVALID_LOOKUP', `${at}：lookup 含无法序列化的值`);
      return null;
    }
    for (const [k, v] of Object.entries(san.value)) {
      if (v === undefined || v === null || v === '') continue;
      lookup[k] = typeof v === 'string' ? v.trim() : v;
      if (lookup[k] === '') delete lookup[k];
    }
  }

  // 主键文本字段显式给空白 → 拒绝（否则 pickXFields 会把 name/title/summary 写成空串，实体失名）。
  for (const field of KEY_TEXT_FIELDS[target] || []) {
    if (hasOwn(data, field) && data[field] !== undefined && textOf(data[field]) === '') {
      pushError(errors, index, 'EMPTY_FIELD', `${at}（${TARGET_LABELS[target]}）：data.${field} 不能为空`);
    }
  }
  // 文本长度上限（NR-28）：主键字段 ≤200（与 raw.name / 作者 edit 上限一致），其余可写文本 ≤20k。
  // 旧实现只限 raw.name，data.name/background 可以写 5000 / 200000 字进库。
  const keyFieldSet = new Set(target === 'story_memory' ? [] : (KEY_TEXT_FIELDS[target] || []));
  for (const field of WRITABLE_FIELDS[target] || []) {
    if (!hasOwn(data, field) || data[field] === undefined || data[field] === null) continue;
    const max = keyFieldSet.has(field) ? MAX_KEY_TEXT_CHARS : MAX_FIELD_TEXT_CHARS;
    const value = data[field];
    let textLen = 0;
    if (typeof value === 'string') textLen = value.length;
    else if (Array.isArray(value) && (field === 'aliases' || field === 'tags' || field === 'keywords')) {
      textLen = value.map((x) => textOf(x)).filter(Boolean).join(',').length;
    } else if (field === 'payload') {
      try { textLen = typeof value === 'string' ? value.length : JSON.stringify(value).length; } catch (_) { textLen = 0; }
    } else {
      continue;
    }
    if (textLen > max) {
      pushError(errors, index, 'FIELD_TOO_LONG', `${at}（${TARGET_LABELS[target]}）：data.${field} 过长（${textLen} 字，上限 ${max} 字）`);
    }
  }
  // 引用型 id 字段的类型/正整数校验（存在性与同作品校验在 store 里用数据库做，见 CR-11）。
  if (hasOwn(data, 'chapter_id') && data.chapter_id !== undefined && data.chapter_id !== null && data.chapter_id !== ''
    && (target === 'foreshadow' || target === 'story_event') && positiveIntOrNull(data.chapter_id) === null) {
    pushError(errors, index, 'INVALID_ID', `${at}（${TARGET_LABELS[target]}）：data.chapter_id 必须是正整数`);
  }
  if (hasOwn(data, 'category_id') && data.category_id !== undefined && data.category_id !== null && data.category_id !== ''
    && target === 'term' && positiveIntOrNull(data.category_id) === null) {
    pushError(errors, index, 'INVALID_ID', `${at}（设定词条）：data.category_id 必须是正整数`);
  }
  if (target === 'foreshadow'
    && data.foreshadow_status !== undefined && data.foreshadow_status !== null && data.foreshadow_status !== ''
    && !FORESHADOW_STATUSES.includes(textOf(data.foreshadow_status))) {
    pushError(errors, index, 'INVALID_FORESHADOW_STATUS', `${at}（伏笔 ${op}）：foreshadow_status 只能是 open / resolved / dropped`);
  }
  if ((target === 'foreshadow' || target === 'story_event')
    && data.resolves_event_id !== undefined && data.resolves_event_id !== null && data.resolves_event_id !== ''
    && positiveIntOrNull(data.resolves_event_id) === null) {
    pushError(errors, index, 'INVALID_ID', `${at}（${TARGET_LABELS[target]}）：data.resolves_event_id 必须是正整数`);
  }

  const rawName = textOf(raw.name);
  if (rawName.length > 200) {
    pushError(errors, index, 'NAME_TOO_LONG', `${at}：name 过长（${rawName.length} 字，上限 200 字）`);
    return null;
  }
  const reason = textOf(raw.reason);
  if (reason.length > MAX_TEXT_CHARS) {
    pushError(errors, index, 'REASON_TOO_LONG', `${at}：reason 过长（${reason.length} 字，上限 ${MAX_TEXT_CHARS} 字）`);
    return null;
  }
  const evidence = textOf(raw.evidence);
  if (evidence.length > MAX_TEXT_CHARS) {
    pushError(errors, index, 'EVIDENCE_TOO_LONG', `${at}：evidence 过长（${evidence.length} 字，上限 ${MAX_TEXT_CHARS} 字）`);
    return null;
  }

  let name = rawName || textOf(data.name) || textOf(data.title) || textOf(data.summary) || '';
  const before = errors.length;

  if (op === 'add') {
    if (target === 'character') {
      const n = textOf(data.name) || rawName;
      if (!n) pushError(errors, index, 'MISSING_NAME', `${at}（角色 add）：缺少 data.name（角色名）`);
      name = n || name;
    } else if (target === 'character_relation') {
      const from = relationEndpoint(lookup, data, 'from');
      const to = relationEndpoint(lookup, data, 'to');
      if (!from.id && !from.name) pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色关系 add）：缺少 lookup.from（角色名或 from_id）`);
      if (!to.id && !to.name) pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色关系 add）：缺少 lookup.to（角色名或 to_id）`);
      if (!textOf(data.relation) && !textOf(data.description)) {
        pushError(errors, index, 'MISSING_FIELDS', `${at}（角色关系 add）：需要 data.relation 或 data.description`);
      }
      name = name || textOf(data.relation) || '';
    } else if (target === 'character_knowledge') {
      const ch = knowledgeCharacter(lookup, data);
      const factKey = textOf(data.fact_key) || textOf(lookup.fact_key);
      if (!ch.id && !ch.name) pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色知识边界 add）：缺少 lookup.character 或 data.character`);
      if (!factKey) pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色知识边界 add）：缺少 data.fact_key`);
      if (data.state !== undefined && data.state !== null && data.state !== '' && !KNOWLEDGE_STATES.includes(textOf(data.state))) {
        pushError(errors, index, 'INVALID_STATE', `${at}（角色知识边界 add）：state 必须是 ${KNOWLEDGE_STATES.join(' / ')}（收到 ${JSON.stringify(data.state)}）`);
      }
      name = name || factKey || '';
    } else if (target === 'world_entry' || target === 'term' || target === 'plotline') {
      const title = textOf(data.title) || rawName;
      if (!title) pushError(errors, index, 'MISSING_FIELDS', `${at}（${TARGET_LABELS[target]} add）：缺少 data.title`);
      name = title || name;
      if (target === 'plotline' && data.kind !== undefined && data.kind !== null && data.kind !== '' && !['main', 'side'].includes(textOf(data.kind))) {
        pushError(errors, index, 'INVALID_PLOTLINE_KIND', `${at}（剧情线 add）：kind 只能是 main / side（收到 ${JSON.stringify(data.kind)}）`);
      }
    } else if (target === 'foreshadow') {
      const summary = textOf(data.summary) || rawName || textOf(lookup.summary) || textOf(lookup.name);
      if (!summary) pushError(errors, index, 'MISSING_FIELDS', `${at}（伏笔 add）：缺少 data.summary（或 name）`);
      name = summary || name;
    } else if (target === 'story_event') {
      const summary = textOf(data.summary) || rawName;
      if (!summary) pushError(errors, index, 'MISSING_FIELDS', `${at}（故事事件 add）：缺少 data.summary`);
      name = summary || name;
    } else if (target === 'story_memory') {
      if (!textOf(data.summary) && !textOf(data.delta)) {
        pushError(errors, index, 'MISSING_FIELDS', `${at}（长期记忆 add）：需要 data.summary 或 data.delta`);
      }
      name = name || '长期记忆';
    }
  } else {
    // update / remove / resolve：必须能定位目标
    if (target === 'character') {
      const locName = rawName || textOf(data.name) || textOf(lookup.name);
      if (!id && !locName) pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色 ${op}）：缺少定位信息（id 或 name）`);
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS.character)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（角色 update）：data 里没有任何可修改字段`);
      }
      name = name || locName;
    } else if (target === 'character_relation') {
      const from = relationEndpoint(lookup, data, 'from');
      const to = relationEndpoint(lookup, data, 'to');
      if (!id && (!(from.id || from.name) || !(to.id || to.name))) {
        pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色关系 ${op}）：缺少定位信息（id 或 lookup.from + lookup.to）`);
      }
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS.character_relation)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（角色关系 update）：data 里没有任何可修改字段（relation / description）`);
      }
      name = name || textOf(data.relation) || textOf(lookup.relation) || '';
    } else if (target === 'character_knowledge') {
      const ch = knowledgeCharacter(lookup, data);
      const factKey = textOf(data.fact_key) || textOf(lookup.fact_key);
      if (!id && (!(ch.id || ch.name) || !factKey)) {
        pushError(errors, index, 'MISSING_LOCATOR', `${at}（角色知识边界 ${op}）：缺少定位信息（id 或 character + fact_key）`);
      }
      if (data.state !== undefined && data.state !== null && data.state !== '' && !KNOWLEDGE_STATES.includes(textOf(data.state))) {
        pushError(errors, index, 'INVALID_STATE', `${at}（角色知识边界 ${op}）：state 必须是 ${KNOWLEDGE_STATES.join(' / ')}（收到 ${JSON.stringify(data.state)}）`);
      }
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS.character_knowledge)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（角色知识边界 update）：data 里没有任何可修改字段`);
      }
      name = name || factKey || '';
    } else if (target === 'world_entry' || target === 'term' || target === 'plotline') {
      const locName = rawName || textOf(data.title) || textOf(lookup.name) || textOf(lookup.title);
      if (!id && !locName) pushError(errors, index, 'MISSING_LOCATOR', `${at}（${TARGET_LABELS[target]} ${op}）：缺少定位信息（id 或 name/title）`);
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS[target])) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（${TARGET_LABELS[target]} update）：data 里没有任何可修改字段`);
      }
      if (target === 'plotline' && data.kind !== undefined && data.kind !== null && data.kind !== '' && !['main', 'side'].includes(textOf(data.kind))) {
        pushError(errors, index, 'INVALID_PLOTLINE_KIND', `${at}（剧情线 ${op}）：kind 只能是 main / side（收到 ${JSON.stringify(data.kind)}）`);
      }
      name = name || locName;
    } else if (target === 'foreshadow') {
      const locName = rawName || textOf(data.summary) || textOf(lookup.summary) || textOf(lookup.name);
      if (!id && !locName) pushError(errors, index, 'MISSING_LOCATOR', `${at}（伏笔 ${op}）：缺少定位信息（id 或 name/summary）`);
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS.foreshadow)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（伏笔 update）：data 里没有任何可修改字段`);
      }
      name = name || locName;
    } else if (target === 'story_event') {
      if (!id) pushError(errors, index, 'MISSING_LOCATOR', `${at}（故事事件 ${op}）：缺少定位信息（必须提供 id）`);
      if (op === 'update' && !hasAnyField(data, WRITABLE_FIELDS.story_event)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（故事事件 update）：data 里没有任何可修改字段`);
      }
      name = name || textOf(data.summary) || '';
    } else if (target === 'story_memory') {
      if (!textOf(data.summary) && !textOf(data.delta)) {
        pushError(errors, index, 'EMPTY_UPDATE', `${at}（长期记忆 update）：需要 data.summary 或 data.delta`);
      }
      name = name || '长期记忆';
    }
  }

  if (errors.length > before) return null;
  return { op, target, id, name, lookup, data, reason, evidence };
}

/**
 * 归一化一批变更。接受数组，或 `{summary, changes}`。
 * @returns {{ok:boolean, errors:Array<{index:number,code:string,message:string}>, changes:Array, summary:string}}
 *   任一错误 → ok=false、changes=[]（整批拒绝，不做部分接受，避免"静默丢一半"）。
 */
export function normalizeChanges(raw) {
  const errors = [];
  let summary = '';
  let list = [];
  if (raw === undefined || raw === null) {
    list = [];
  } else if (Array.isArray(raw)) {
    list = raw;
  } else if (isPlainObject(raw)) {
    if (raw.summary !== undefined && raw.summary !== null) {
      if (typeof raw.summary !== 'string') pushError(errors, -1, 'SUMMARY_NOT_STRING', 'summary 必须是字符串');
      else summary = raw.summary.trim().slice(0, 2000);
    }
    const changesRaw = raw.changes === undefined || raw.changes === null ? [] : raw.changes;
    if (!Array.isArray(changesRaw)) {
      pushError(errors, -1, 'CHANGES_NOT_ARRAY', 'changes 必须是数组');
    } else {
      list = changesRaw;
    }
  } else {
    pushError(errors, -1, 'CHANGES_NOT_ARRAY', '变更内容必须是数组或 {summary, changes} 对象');
  }
  if (list.length > MAX_CHANGES) {
    pushError(errors, -1, 'TOO_MANY_CHANGES', `变更 ${list.length} 条，超过上限 ${MAX_CHANGES} 条`);
    list = [];
  }
  const changes = [];
  list.forEach((item, index) => {
    const normalized = normalizeOneChange(item, index, errors);
    if (normalized) changes.push(normalized);
  });
  if (errors.length) return { ok: false, errors, changes: [], summary };
  return { ok: true, errors: [], changes, summary };
}

/**
 * 归一化单条作者决策：`{item_id, action:'accept'|'reject'|'edit'|'note', value?, note?}`。
 * 缺 action 但有 note → 视为 'note'（只留反馈、不拒不改）。
 */
export function normalizeDecision(raw, index = 0) {
  const errors = [];
  const at = `第 ${index + 1} 条决策`;
  if (!isPlainObject(raw)) {
    pushError(errors, index, 'DECISION_NOT_OBJECT', `${at}不是对象`);
    return { ok: false, errors, decision: null };
  }
  const itemIdRaw = raw.item_id !== undefined ? raw.item_id : raw.id;
  const itemId = positiveIntOrNull(itemIdRaw);
  if (itemId === null) {
    pushError(errors, index, 'INVALID_ITEM_ID', `${at}：item_id 必须是正整数（收到 ${JSON.stringify(itemIdRaw)}）`);
  }
  let action = textOf(raw.action).toLowerCase();
  const note = textOf(raw.note);
  if (note.length > 2000) {
    pushError(errors, index, 'NOTE_TOO_LONG', `${at}：note 过长（${note.length} 字，上限 2000 字）`);
  }
  if (!action) action = note ? 'note' : '';
  if (!['accept', 'reject', 'edit', 'note'].includes(action)) {
    pushError(errors, index, 'UNKNOWN_DECISION_ACTION', `${at}：action 无法识别「${textOf(raw.action) || '(空)'}」，只允许 accept / reject / edit / note`);
  }
  let value;
  let hasValue = false;
  if (raw.value !== undefined && raw.value !== null) {
    if (typeof raw.value === 'string') {
      value = raw.value;
      hasValue = true;
    } else if (isPlainObject(raw.value)) {
      const san = sanitizeJsonValue(raw.value);
      if (!san.ok) pushError(errors, index, 'INVALID_DECISION_VALUE', `${at}：value 含无法序列化的值或嵌套过深`);
      else { value = san.value; hasValue = true; }
    } else {
      pushError(errors, index, 'INVALID_DECISION_VALUE', `${at}：value 必须是对象或字符串`);
    }
  }
  if (action === 'edit' && !hasValue) {
    pushError(errors, index, 'EDIT_VALUE_REQUIRED', `${at}：action=edit 必须提供 value`);
  }
  if (action === 'note' && !note && !hasValue) {
    pushError(errors, index, 'NOTE_REQUIRED', `${at}：action=note 需要 note（或 value）`);
  }
  if (errors.length) return { ok: false, errors, decision: null };
  return {
    ok: true,
    errors: [],
    decision: { item_id: itemId, action, value: hasValue ? value : undefined, note },
  };
}

/** 归一化一组决策；item_id 重复直接报错（避免"同一项两个相反结论"被悄悄后写覆盖前写）。 */
export function normalizeDecisions(raw) {
  const errors = [];
  const decisions = [];
  if (raw === undefined || raw === null) return { ok: true, errors: [], decisions: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, errors: [{ index: -1, code: 'DECISIONS_NOT_ARRAY', message: 'decisions 必须是数组' }], decisions: [] };
  }
  const seen = new Set();
  raw.forEach((item, index) => {
    const normalized = normalizeDecision(item, index);
    if (!normalized.ok) { errors.push(...normalized.errors); return; }
    const d = normalized.decision;
    if (seen.has(d.item_id)) {
      pushError(errors, index, 'DUPLICATE_ITEM_DECISION', `第 ${index + 1} 条决策：item_id=${d.item_id} 重复出现`);
      return;
    }
    seen.add(d.item_id);
    decisions.push(d);
  });
  if (errors.length) return { ok: false, errors, decisions: [] };
  return { ok: true, errors: [], decisions };
}

// ── 作者编辑覆盖 ─────────────────────────────────────────────────────────────

/** 字符串编辑 → 各 target 的主文本字段（对象编辑则按键合并，不经过这里）。 */
const TEXT_FIELD_BY_TARGET = {
  character: 'background',
  character_relation: 'description',
  character_knowledge: 'note',
  world_entry: 'content',
  term: 'content',
  plotline: 'summary',
  foreshadow: 'summary',
  story_event: 'summary',
  story_memory: 'summary',
};

/** 作者决策（edit）→ 覆盖/合并 after_json 后的有效 after 对象。 */
export function effectiveAfter(afterJson, decision, target) {
  const base = isPlainObject(afterJson) ? { ...afterJson } : {};
  if (!decision || decision.action !== 'edit' || decision.value === undefined) return base;
  const value = decision.value;
  if (typeof value === 'string') {
    base[TEXT_FIELD_BY_TARGET[target] || 'summary'] = value;
    return base;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (k === 'data' && isPlainObject(v) && isPlainObject(base.data)) base.data = { ...base.data, ...v };
      else base[k] = v;
    }
  }
  return base;
}

/**
 * 作者 edit 字段级校验（CR-10）：按 target 的字段白名单 + 枚举/类型规则校验"相对 after 真正改动了的键"。
 * 为什么只看改动的键：界面的编辑框默认回填整行 after JSON，未改动的系统列（id/work_id/created_at…）
 * 不应被判为非法；只有作者真正改到的字段才需要白名单与规范化校验。
 * @returns {{ok:boolean, errors:Array, effective:object, changed:object}}
 */
export function applyDecisionEdit(target, op, afterJson, decision) {
  const errors = [];
  const after = isPlainObject(afterJson) ? afterJson : {};
  const effective = effectiveAfter(after, decision, target);
  if (!decision || decision.action !== 'edit') return { ok: true, errors, effective, changed: {} };
  if (op === 'remove') {
    errors.push({ code: 'EDIT_NOT_SUPPORTED', message: `${TARGET_LABELS[target] || target} remove 项不支持作者编辑（如要保留请选择拒绝 reject）` });
    return { ok: false, errors, effective: {}, changed: {} };
  }
  const changedKeys = [];
  for (const k of Object.keys(effective)) {
    if (!hasOwn(after, k) || JSON.stringify(effective[k]) !== JSON.stringify(after[k])) changedKeys.push(k);
  }
  const changed = {};
  if (op === 'resolve') {
    for (const k of changedKeys) {
      if (k !== 'resolves_event_id') {
        errors.push({ code: 'FIELD_NOT_EDITABLE', field: k, message: `伏笔回收项只允许编辑 resolves_event_id，不能编辑「${k}」` });
        continue;
      }
      validateEditField(target, k, effective[k], errors);
      changed[k] = effective[k];
    }
    if (errors.length) return { ok: false, errors, effective: {}, changed: {} };
    return { ok: true, errors, effective, changed };
  }
  const whitelist = WRITABLE_FIELDS[target] || [];
  for (const k of changedKeys) {
    if (!whitelist.includes(k)) {
      errors.push({ code: 'FIELD_NOT_EDITABLE', field: k, message: `${TARGET_LABELS[target] || target} 的字段「${k}」不允许作者编辑（可编辑字段：${whitelist.join(' / ')}）` });
      continue;
    }
    validateEditField(target, k, effective[k], errors);
    changed[k] = effective[k];
  }
  if (errors.length) return { ok: false, errors, effective: {}, changed: {} };
  return { ok: true, errors, effective, changed };
}

function validateEditField(target, field, value, errors) {
  const push = (code, message) => errors.push({ code, field, message });
  const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';
  const textOrNull = (v) => v === null || typeof v === 'string';
  const listOrNull = (v) => v === null || typeof v === 'string'
    || (Array.isArray(v) && v.every((x) => x === null || typeof x === 'string' || typeof x === 'number'));
  const posIntOrNull = (v) => {
    if (v === null || v === '') return true;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0;
  };
  const nonNegInt = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0;
  };
  const numLike = (v) => (typeof v === 'number' ? Number.isFinite(v) : (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())));
  const boolLike = (v) => v === true || v === false || v === 0 || v === 1 || v === '0' || v === '1' || v === 'true' || v === 'false';
  const payloadLike = (v) => v === null || typeof v === 'string' || isPlainObject(v);
  // NR-28：作者编辑同样设长度上限（主键 ≤200、其余文本 ≤20k），与创建/追加口径对齐。
  const checkLength = (field, value) => {
    const keyFields = KEY_TEXT_FIELDS[target] || [];
    const isKey = target !== 'story_memory' && keyFields.includes(field);
    const max = isKey ? MAX_KEY_TEXT_CHARS : MAX_FIELD_TEXT_CHARS;
    let len = 0;
    if (typeof value === 'string') len = value.length;
    else if (Array.isArray(value) && value.every((x) => x === null || typeof x === 'string' || typeof x === 'number')) {
      len = value.map((x) => String(x ?? '')).join(',').length;
    } else if (field === 'payload' && isPlainObject(value)) {
      try { len = JSON.stringify(value).length; } catch (_) { len = 0; }
    } else {
      return;
    }
    if (len > max) push('FIELD_TOO_LONG', `${field} 不能超过 ${max} 字（当前 ${len} 字）`);
  };
  checkLength(field, value);

  if (target === 'character') {
    if (field === 'name') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '角色名（name）不能为空');
      else if (value.trim().length > 200) push('FIELD_TOO_LONG', '角色名（name）不能超过 200 字');
    } else if (field === 'aliases' || field === 'tags') {
      if (!listOrNull(value)) push('INVALID_FIELD_VALUE', `${field} 必须是字符串或字符串数组`);
    } else if (!textOrNull(value)) push('INVALID_FIELD_VALUE', `${field} 必须是字符串或 null`);
    return;
  }
  if (target === 'character_relation') {
    if (field === 'relation') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '关系名（relation）不能为空');
    } else if (!textOrNull(value)) push('INVALID_FIELD_VALUE', `${field} 必须是字符串或 null`);
    return;
  }
  if (target === 'character_knowledge') {
    if (field === 'fact_key') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', 'fact_key 不能为空');
    } else if (field === 'state') {
      if (typeof value !== 'string' || !KNOWLEDGE_STATES.includes(value.trim())) {
        push('INVALID_STATE', `state 必须是 ${KNOWLEDGE_STATES.join(' / ')}`);
      }
    } else if (field === 'learned_chapter_index') {
      if (!nonNegInt(value)) push('INVALID_FIELD_VALUE', 'learned_chapter_index 必须是非负整数');
    } else if (!textOrNull(value)) push('INVALID_FIELD_VALUE', `${field} 必须是字符串或 null`);
    return;
  }
  if (target === 'world_entry') {
    if (field === 'title') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '词条标题（title）不能为空');
    } else if (field === 'content') {
      if (!textOrNull(value)) push('INVALID_FIELD_VALUE', 'content 必须是字符串或 null');
    } else if (field === 'keywords') {
      if (!listOrNull(value)) push('INVALID_FIELD_VALUE', 'keywords 必须是字符串或字符串数组');
    } else if (field === 'priority' || field === 'position') {
      if (!numLike(value)) push('INVALID_FIELD_VALUE', `${field} 必须是数字`);
    } else if (field === 'is_pinned') {
      if (!boolLike(value)) push('INVALID_FIELD_VALUE', 'is_pinned 必须是布尔值或 0/1');
    }
    return;
  }
  if (target === 'term') {
    if (field === 'title') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '词条标题（title）不能为空');
    } else if (field === 'content') {
      if (!textOrNull(value)) push('INVALID_FIELD_VALUE', 'content 必须是字符串或 null');
    } else if (field === 'tags') {
      if (!listOrNull(value)) push('INVALID_FIELD_VALUE', 'tags 必须是字符串或字符串数组');
    } else if (field === 'category_id') {
      if (!posIntOrNull(value)) push('INVALID_ID', 'category_id 必须是正整数或 null');
    }
    return;
  }
  if (target === 'plotline') {
    if (field === 'title') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '剧情线标题（title）不能为空');
    } else if (field === 'kind') {
      if (typeof value !== 'string' || !['main', 'side'].includes(value.trim())) push('INVALID_PLOTLINE_KIND', 'kind 只能是 main / side');
    } else if (field === 'summary') {
      if (!textOrNull(value)) push('INVALID_FIELD_VALUE', 'summary 必须是字符串或 null');
    } else if (field === 'position') {
      if (!numLike(value)) push('INVALID_FIELD_VALUE', 'position 必须是数字');
    }
    return;
  }
  if (target === 'foreshadow') {
    if (field === 'summary') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '伏笔摘要（summary）不能为空');
    } else if (field === 'payload') {
      if (!payloadLike(value)) push('INVALID_FIELD_VALUE', 'payload 必须是字符串、对象或 null');
    } else if (field === 'foreshadow_status') {
      if (typeof value !== 'string' || !FORESHADOW_STATUSES.includes(value.trim())) {
        push('INVALID_FORESHADOW_STATUS', 'foreshadow_status 只能是 open / resolved / dropped');
      }
    } else if (field === 'chapter_id' || field === 'resolves_event_id') {
      if (!posIntOrNull(value)) push('INVALID_ID', `${field} 必须是正整数或 null`);
    }
    return;
  }
  if (target === 'story_event') {
    if (field === 'summary') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '事件摘要（summary）不能为空');
    } else if (field === 'kind') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', 'kind 不能为空');
    } else if (field === 'payload') {
      if (!payloadLike(value)) push('INVALID_FIELD_VALUE', 'payload 必须是字符串、对象或 null');
    } else if (field === 'chapter_id' || field === 'resolves_event_id') {
      if (!posIntOrNull(value)) push('INVALID_ID', `${field} 必须是正整数或 null`);
    }
    return;
  }
  if (target === 'story_memory') {
    if (field === 'summary') {
      if (typeof value !== 'string' || !value.trim()) push('EMPTY_FIELD', '长期记忆 summary 不能为空');
    } else if (field === 'delta') {
      if (typeof value !== 'string') push('INVALID_FIELD_VALUE', 'delta 必须是字符串');
    }
  }
}

// ── 题材边界扫描文本 / 描述 / 草稿正典块 ─────────────────────────────────────

/** 用于题材越界检测的文本：name + lookup + data（author_value 等）。不含 reason/evidence。 */
export function changeTextForBoundary(changeLike) {
  if (!changeLike || typeof changeLike !== 'object') return '';
  const parts = [];
  const walk = (v, depth) => {
    if (depth > 6 || v === null || v === undefined) return;
    if (typeof v === 'string') { if (v.trim()) parts.push(v); return; }
    if (typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    for (const [k, x] of Object.entries(v)) {
      if (UNSAFE_KEYS.has(k)) continue;
      walk(x, depth + 1);
    }
  };
  walk(changeLike.name, 0);
  walk(changeLike.lookup, 0);
  walk(changeLike.data, 0);
  return parts.join('\n');
}

export function describeChange(change) {
  if (!change || typeof change !== 'object') return '变更';
  const opLabel = OP_LABELS[change.op] || change.op || '';
  const targetLabel = TARGET_LABELS[change.target] || change.target || '';
  const data = isPlainObject(change.data) ? change.data : {};
  const label = change.name || textOf(data.title) || textOf(data.summary) || textOf(data.name)
    || textOf(data.relation) || textOf(data.fact_key) || (change.target === 'story_memory' ? '长期记忆' : '');
  return `${opLabel}${targetLabel}${label ? `「${label}」` : ''}`;
}

function summarizeData(data, maxChars = 360) {
  if (!isPlainObject(data)) return '';
  const keys = ['title', 'name', 'summary', 'content', 'relation', 'description', 'state', 'fact_key', 'note', 'kind', 'status', 'personality', 'background', 'identity', 'aliases', 'tags', 'keywords', 'delta'];
  const parts = [];
  for (const key of keys) {
    if (data[key] === undefined || data[key] === null || data[key] === '') continue;
    let text = Array.isArray(data[key]) ? data[key].join('、') : String(data[key]);
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    parts.push(`${key}：${text.length > 120 ? `${text.slice(0, 120)}…` : text}`);
  }
  let out = parts.join('；');
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
  return out;
}

/**
 * 草稿正典变更块（供提示词「本次设定变更（草稿正典，按此写）」）。
 * @param {Array} changes 归一化后的 changes（或任何带 op/target/name/data 的对象）
 */
export function buildChangesBlock(changes, { title = '本次设定变更（草稿正典，按此写）', maxChars = 8000 } = {}) {
  const list = Array.isArray(changes) ? changes : [];
  if (!list.length) return '';
  const lines = [
    `【${title}】`,
    '以下设定变更已按题材边界生成，属于本轮草稿正典：成文时按此写；成文后随正文原子入账（留 before/after，可回滚）。',
  ];
  list.forEach((change, i) => {
    const desc = describeChange(change);
    const reason = textOf(change.reason);
    const fields = summarizeData(isPlainObject(change.data) ? change.data : {});
    lines.push(`${i + 1}. ${desc}${fields ? `：${fields}` : ''}${reason ? `（原因：${reason.slice(0, 160)}）` : ''}`);
  });
  let block = lines.join('\n');
  if (block.length > maxChars) block = `${block.slice(0, maxChars - 1)}…`;
  return block;
}

/** 一行摘要（日志/审计用）：`[add character] 张三`。 */
export function changeBrief(change) {
  if (!change || typeof change !== 'object') return '';
  const namePart = change.name ? ` ${change.name}` : '';
  return `[${change.op || '?'} ${change.target || '?'}]${namePart}`;
}
