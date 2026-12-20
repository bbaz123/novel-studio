/**
 * ai/genre/contract.mjs —— 题材契约（契约 §4，G1）
 *
 * 题材边界是**唯一内容硬门禁**：
 *   · 题材内 AI 全权（改设定/角色/关系/知识/词条/剧情线/伏笔/事件/长期记忆由变更集通道落账）；
 *   · AI 不得越过题材边界，也不得修改题材边界本身（只能由作者通过 PUT /api/novel/genre_contract 设置）。
 *
 * 本模块只做**确定性**的事：规范化、推断、生成提示词块、按词表检测越界。
 * 不读库、不写库、不调模型——调用方（server.js / canon store）传入 works 行或已解析的 contract。
 *
 * 导出（契约 §4 约定名字）：
 *   normalizeGenreInput(input)        规范化作者/向导输入 {genre?, world_mode?, tone?}
 *   normalizeTone(raw)                始终返回四键对象（非法值回 light；空对象回默认）
 *   resolveGenreKey(genre)            题材文本 → canonical genre key（唯一共享实现，R5-03；rhythm.mjs 复用）
 *   presetOfGenre(genre)              题材文本 → 题材预设（先精确别名，再 resolveGenreKey，最后 general）
 *   inferWorkContract(work)           仅按作品文本推断（忽略库里已有值）
 *   resolveWorkContract(work)         库里已有值优先、缺字段才推断；产出完整 contract（含 allowed/forbidden/block）
 *   buildGenreBlock(contractOrWork)   contract（或 works 行）→ 中文提示词块
 *   genreViolationOf(contract, text)  确定性越界检测：null 或 {ok:false, code, word, terms, message}
 */

import {
  SUPERNATURAL_TERMS, CYBER_TERMS, toSimplifiedText, findViolationTerms, worldModeFromClues,
} from './clues.mjs';

// 词表/归一/越界判定住在 clues.mjs（与 G4 rhythm.mjs 的世界模式线索共用唯一事实源，R4-01/R4-02/R4-03）。
// 这里保持原有导出名不变（向后兼容）。
export { SUPERNATURAL_TERMS, CYBER_TERMS, toSimplifiedText, findViolationTerms };

/** 叙事手感四键（与 G4 ai/narrative/rhythm.mjs 的 TONE_KEYS 同一口径）。 */
export const TONE_KEYS = ['humor', 'meme', 'teasing', 'slack'];
/**
 * 手感档位：DB 契约声明 off|light|medium；§5（G4 rhythm）允许 high，两边必须同一词表，
 * 否则 G1 拒收 G4 认可的 high 会让同一份 tone 在两个模块里得到不同结论。
 */
export const TONE_LEVELS = ['off', 'light', 'medium', 'high'];
export const DEFAULT_TONE = Object.freeze({ humor: 'light', meme: 'light', teasing: 'light', slack: 'light' });

export const WORLD_MODES = ['realistic', 'low_fantasy', 'high_fantasy'];
export const WORLD_MODE_LABELS = Object.freeze({
  realistic: '现实',
  low_fantasy: '低幻想',
  high_fantasy: '高幻想',
});
export const GENRE_SOURCES = ['manual', 'inferred', 'wizard'];
export const GENRE_IDS = ['romance', 'urban', 'xuanhuan', 'mystery', 'history', 'comedy', 'general'];

/**
 * 题材预设。aliases 只做**精确匹配**（去空白、小写后）：
 * 自定义题材文本（如「都市异能」「末世异能」）在 normalizeGenreToken 里必须原样保留——它本身携带
 * 世界模式线索（异能→低幻想），不能把「都市异能」改写成 urban 而丢掉「异能」这条线索；
 * 但**分类 key**统一由 resolveGenreKey 从原文解析（「都市异能」→ urban、「古代异能」→ history、
 * 「近未来悬疑」→ mystery、自定义「魔法」→ xuanhuan），契约块与节奏块共用这一份，不再各维护一张表（R5-03）。
 * 科幻/星际/未来/太空/末世/废土/赛博朋克等与 rhythm.mjs（NR-16）同口径归入 xuanhuan/high_fantasy：
 * 否则同一提示词里题材契约块说"现实、禁止机甲/赛博/魔法"，叙事节奏块说"高幻想"，合法科幻内容会被硬门禁阻断（N-02）。
 */
export const GENRE_PRESETS = Object.freeze({
  romance: {
    id: 'romance', label: '言情', defaultWorldMode: 'realistic',
    aliases: ['言情', '爱情', '恋爱', '甜宠', '婚恋', '现言', '古言', 'romance'],
    allowed: ['感情推进、误会与和解、暧昧拉扯与日常撒糖', '情绪缓冲与生活化细节（有功能的闲笔）'],
    forbidden: ['不得渲染低俗色情内容', '不得用强迫/伤害作为恋爱的美化手段'],
  },
  urban: {
    id: 'urban', label: '都市', defaultWorldMode: 'realistic',
    aliases: ['都市', '现代', '职场', '校园', 'urban'],
    allowed: ['职场/校园/家庭等都市生活场景', '现实向矛盾、人物成长与生活细节'],
    forbidden: [],
  },
  xuanhuan: {
    id: 'xuanhuan', label: '玄幻', defaultWorldMode: 'high_fantasy',
    aliases: ['玄幻', '修仙', '仙侠', '奇幻', '高武', '玄幻奇幻', '科幻', '星际', '未来', '太空', '末世', '废土', '赛博朋克', 'xuanhuan', 'fantasy', 'sci-fi', 'science fiction', 'cyberpunk', 'futuristic'],
    allowed: ['修炼体系、宗门势力、妖兽秘境、法宝丹药等玄幻常见元素', '高幻想设定（法术、灵气、神兽、赛博/机甲等）'],
    forbidden: [],
  },
  mystery: {
    id: 'mystery', label: '悬疑', defaultWorldMode: 'realistic',
    aliases: ['悬疑', '推理', '侦探', '惊悚', '犯罪', 'mystery'],
    allowed: ['案件、线索、嫌疑人、动机与推理链条', '悬疑氛围、误导与反转'],
    forbidden: ['不得用超自然力量作为破案解答（除非世界模式明确允许超自然）'],
  },
  history: {
    id: 'history', label: '历史', defaultWorldMode: 'realistic',
    aliases: ['历史', '古代', '宫廷', '架空历史', 'history'],
    allowed: ['古代/历史背景下的礼制、官制与生活细节', '符合时代的语言、称谓与风物'],
    forbidden: ['古代/正剧背景不得乱塞现代网络梗（穿越/现代设定除外）'],
  },
  comedy: {
    id: 'comedy', label: '喜剧', defaultWorldMode: 'realistic',
    aliases: ['喜剧', '搞笑', '轻喜剧', '沙雕', 'comedy'],
    allowed: ['喜剧冲突、误会、吐槽与反差萌', '轻松幽默的叙事节奏与玩梗（不 OOC、不解释笑话）'],
    forbidden: [],
  },
  general: {
    id: 'general', label: '通用', defaultWorldMode: 'realistic',
    aliases: ['通用', '其他', '综合', 'general'],
    allowed: ['按作品既有设定自由发挥'],
    forbidden: [],
  },
});

const GENRE_ALIAS_INDEX = (() => {
  const map = new Map();
  for (const preset of Object.values(GENRE_PRESETS)) {
    map.set(preset.id, preset.id);
    for (const alias of preset.aliases || []) {
      const key = String(alias).trim().toLowerCase().replace(/\s+/g, '');
      if (key) map.set(key, preset.id);
    }
  }
  return map;
})();

/**
 * 题材组合文本的分类正则（R5-03：从 ai/narrative/rhythm.mjs 收敛到这里的唯一共享实现）。
 * 为什么是这个顺序：越「具体/强设定」的越靠前；「古代言情」先命中 romance（言情手感），
 * 时代由 rhythm.detectEra 单独判断（古代）。裸「未来」「异能」不进正则——「近未来悬疑 / 未来悬疑 /
 * 近未来都市」不得被翻成 xuanhuan/high_fantasy，「都市异能 / 古代异能」按 urban / history 归类、
 * 世界模式由 clues.mjs 的 worldModeFromClues 统一推断为 low_fantasy。
 * 「未来」作为精确题材别名仍归 xuanhuan（GENRE_PRESETS.xuanhuan.aliases，经 GENRE_ALIAS_INDEX 精确命中）。
 */
const GENRE_KEY_PATTERNS = [
  ['xuanhuan', /玄幻|仙侠|修仙|修真|奇幻|高武|魔法|异世界|宗门|科幻|星际|太空|末世|废土|赛博朋克|xuanhuan|high[_ -]?fantasy|fantasy|sci[_-]?fi|science[ -]?fiction|cyberpunk|futuristic/i],
  ['mystery', /悬疑|推理|侦探|惊悚|刑侦|罪案|探案|犯罪|mystery|thriller/i],
  ['comedy', /喜剧|搞笑|沙雕|爆笑|comedy|comedic/i],
  ['romance', /言情|爱情|恋爱|甜宠|婚恋|现言|古言|romance|romantic/i],
  ['history', /历史|古代|古装|宫廷|朝堂|权谋|武侠|江湖|宫斗|history|historical/i],
  ['urban', /都市|现实|现代|校园|职场|商战|娱乐圈|生活|日常|urban/i],
];

/**
 * 题材文本 → canonical genre key（romance / urban / xuanhuan / mystery / history / comedy / general）。
 * 契约块（presetOfGenre → genre_id / tone / world_mode）与节奏块（rhythm.resolveGenreKey）
 * 共用这一个函数，避免两处各维护一份别名表而再次出现 key/默认 tone 矛盾（R5-03）。
 * 原型安全：先查 Map 索引（不查原型链），未命中走正则；constructor / __proto__ / toString 等
 * 危险键不会被误收，统一落 general。非字符串/空值也落 general，不抛错。
 */
export function resolveGenreKey(genre) {
  const text = String(genre === undefined || genre === null ? '' : genre).trim();
  if (!text) return 'general';
  const lower = text.toLowerCase();
  // 1) 精确 canonical id / 预设别名（去空白、大小写；与 normalizeGenreToken 同一张 Map 索引）
  const exact = GENRE_ALIAS_INDEX.get(lower.replace(/\s+/g, ''));
  if (exact) return exact;
  // 2) 组合题材文本按 GENRE_KEY_PATTERNS 顺序归类
  for (const [key, re] of GENRE_KEY_PATTERNS) {
    if (re.test(text)) return key;
  }
  return 'general';
}

// ── 推断词表 ────────────────────────────────────────────────────────────────
const GENRE_HINTS = [
  // N-02：科幻/星际/未来/太空/末世/废土/赛博朋克等按 rhythm.mjs（NR-16）同口径归 xuanhuan/high_fantasy。
  ['xuanhuan', /修仙|修真|玄幻|仙侠|灵气|丹药|宗门|秘境|飞升|灵根|妖兽|法术|魔法|斗气|武魂|元婴|神兽|高武|法宝|科幻|星际|太空|末世|废土|赛博朋克|cyberpunk|sci[-\s]?fi|science\s*fiction|futuristic/i],
  ['mystery', /悬疑|推理|侦探|凶案|案件|凶手|密室|谋杀|失踪|线索|罪案/],
  ['history', /历史|古代|王朝|皇帝|宫廷|朝堂|将军|后宫|江湖|架空历史/],
  ['romance', /言情|恋爱|暗恋|甜宠|婚约|总裁|前任|心动|契约婚|先婚后爱|青梅竹马/],
  ['comedy', /喜剧|搞笑|沙雕|爆笑|乌龙|吐槽|轻喜剧/],
  ['urban', /都市|职场|校园|高中|大学|公司|城市|打工|创业|娱乐圈|现实/],
];

// ── 规范化 ──────────────────────────────────────────────────────────────────

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 去空白后按精确别名映射到 canonical id；非预设的自定义题材文本原样保留（≤60 字）。非字符串一律视为空。 */
export function normalizeGenreToken(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  const key = text.toLowerCase().replace(/\s+/g, '');
  const hit = GENRE_ALIAS_INDEX.get(key);
  if (hit) return hit;
  return text.slice(0, 60);
}

export function presetOfGenre(genre) {
  const token = normalizeGenreToken(genre);
  if (!token) return GENRE_PRESETS.general;
  // 必须用 hasOwn：普通对象查键会撞原型（'constructor'/'toString' 会返回 Object 构造器，P3-03）。
  if (Object.prototype.hasOwnProperty.call(GENRE_PRESETS, token)) return GENRE_PRESETS[token];
  const hit = GENRE_ALIAS_INDEX.get(token.toLowerCase().replace(/\s+/g, ''));
  if (hit && Object.prototype.hasOwnProperty.call(GENRE_PRESETS, hit)) return GENRE_PRESETS[hit];
  // R5-03：自定义组合题材（「近未来悬疑」「古代异能」「都市异能」「魔法」…）原本落 general，
  // 与节奏块的 resolveGenreKey 结论打架；这里改走同一共享分类，契约块与节奏块同一 genre_id/tone。
  const key = resolveGenreKey(token);
  return key && Object.prototype.hasOwnProperty.call(GENRE_PRESETS, key) ? GENRE_PRESETS[key] : GENRE_PRESETS.general;
}

export function normalizeWorldMode(raw) {
  const text = raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
  if (!text) return '';
  if (WORLD_MODES.includes(text)) return text;
  if (['现实', '写实', '现实世界', 'realistic', 'real'].includes(text)) return 'realistic';
  if (['低幻想', 'low_fantasy', 'lowfantasy', 'low'].includes(text)) return 'low_fantasy';
  if (['高幻想', 'high_fantasy', 'highfantasy', 'high', '玄幻', '修仙', '奇幻'].includes(text)) return 'high_fantasy';
  return '';
}

/**
 * 叙事手感规范化：**始终**返回四键对象。
 * 空/缺省 → 默认（各 light）；非法值 → 回 light；字符串可传 JSON（tone_json 列）。
 */
export function normalizeTone(raw) {
  let source = raw;
  if (typeof source === 'string') {
    const text = source.trim();
    if (!text) source = {};
    else {
      try { source = JSON.parse(text); } catch { source = {}; }
    }
  }
  if (!isPlainObject(source)) source = {};
  const out = {};
  for (const key of TONE_KEYS) {
    // NR-29：只读自有属性——Object.create({ humor: 'high' }) 这类继承值不得被采信（与 Object.keys 口径一致）。
    const own = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
    const value = String(own ?? '').trim().toLowerCase();
    out[key] = TONE_LEVELS.includes(value) ? value : 'light';
  }
  return out;
}

/**
 * 规范化作者/向导的题材输入。
 * 只规范化**传入了的**字段（没传的键不出现在 value 里，便于 PUT 做部分更新）。
 * @returns {{ok:boolean, errors:Array<{code:string,message:string}>, value:{genre?:string,world_mode?:string,tone?:object}}}
 */
export function normalizeGenreInput(input) {
  const src = typeof input === 'string' ? { genre: input } : (isPlainObject(input) ? input : {});
  const errors = [];
  const value = {};
  if (src.genre !== undefined) {
    if (src.genre === null) {
      value.genre = '';
    } else if (typeof src.genre !== 'string') {
      // 对象/数组/数字会被 String() 变成 "[object Object]" 存进库（P3-03）：只接受字符串。
      errors.push({ code: 'GENRE_NOT_STRING', message: 'genre 必须是字符串（题材文本或预设别名）' });
    } else {
      const rawGenre = src.genre.trim();
      if (rawGenre.length > 60) {
        errors.push({ code: 'GENRE_TOO_LONG', message: `genre 过长（${rawGenre.length} 字，上限 60 字）` });
      } else {
        value.genre = normalizeGenreToken(rawGenre);
      }
    }
  }
  if (src.world_mode !== undefined) {
    const rawMode = src.world_mode === null ? '' : String(src.world_mode).trim();
    if (rawMode === '') {
      value.world_mode = '';
    } else {
      const mode = normalizeWorldMode(rawMode);
      if (!mode) {
        errors.push({ code: 'INVALID_WORLD_MODE', message: `world_mode 只能是 realistic / low_fantasy / high_fantasy（收到：${rawMode}）` });
      } else {
        value.world_mode = mode;
      }
    }
  }
  if (src.tone !== undefined) {
    let toneRaw = src.tone;
    let bad = false;
    if (typeof toneRaw === 'string') {
      const text = toneRaw.trim();
      if (text) {
        try { toneRaw = JSON.parse(text); } catch { bad = true; }
      } else {
        toneRaw = {};
      }
    }
    if (!bad && !isPlainObject(toneRaw)) bad = true;
    if (bad) {
      errors.push({ code: 'INVALID_TONE', message: 'tone 必须是对象（如 {"humor":"light","meme":"light","teasing":"light","slack":"light"}）' });
    } else {
      for (const key of Object.keys(toneRaw)) {
        if (!TONE_KEYS.includes(key)) continue;
        const v = String(toneRaw[key] ?? '').trim().toLowerCase();
        if (!TONE_LEVELS.includes(v)) {
          errors.push({ code: 'INVALID_TONE', message: `tone.${key} 只能是 off / light / medium / high（收到：${toneRaw[key]}）` });
          bad = true;
        }
      }
      if (!bad) value.tone = normalizeTone(toneRaw);
    }
  }
  return { ok: errors.length === 0, errors, value };
}

// ── 推断 ────────────────────────────────────────────────────────────────────

function workTextOf(work = {}) {
  // genre 文本本身也是线索：自定义题材（如「末世异能」）保留原文，世界模式要靠它推断。
  const parts = [work.title, work.description, work.author_note, work.outline_json, work.story_structure, work.genre];
  if (typeof work.outline_json === 'string' && work.outline_json) {
    // outline_json 往往是 JSON：把里面的字符串值一起当作文本线索（不解析失败就退回原文）。
    try {
      const walk = (v, out) => {
        if (typeof v === 'string') { out.push(v); return; }
        if (Array.isArray(v)) { for (const x of v) walk(x, out); return; }
        if (isPlainObject(v)) { for (const x of Object.values(v)) walk(x, out); }
      };
      walk(JSON.parse(work.outline_json), parts);
    } catch (_) { /* 原文已在 parts 里 */ }
  }
  return parts.filter((x) => typeof x === 'string' && x.trim()).join('\n');
}

function inferGenreFromText(text) {
  const s = toSimplifiedText(text || '');
  for (const [genre, re] of GENRE_HINTS) {
    if (re.test(s)) return genre;
  }
  return '';
}

function inferWorldModeFromText(text, genreId, genreField = '') {
  // R4-01/R4-02/R4-03：推断与越界检测共用 clues.mjs 的同一套线索与语境排除；
  // 高置信幻想词（妖怪/妖魔/魔王/恶魔…）进低幻想线索，普通现实词（妖魔化/系统管理员/恶魔蛋糕…）不翻转推断。
  // R6-02：genre 字段（genreField）是作品自述题材，单独传入世界模式推断，不做作品指称掩码。
  // 都没命中按现实处理（契约的保守默认，保持现实题材硬门禁开启）。
  return worldModeFromClues(text, { genreId, genreField }) || 'realistic';
}

export function inferToneForGenre(genreId) {
  // 契约 §5 的默认口径：mystery/history 更克制（meme off），其余 light。
  if (genreId === 'mystery' || genreId === 'history') {
    return { humor: 'light', meme: 'off', teasing: 'light', slack: 'light' };
  }
  return normalizeTone({});
}

/**
 * 推断作品契约（不写库）：显式给出的 genre/world_mode/tone 优先，缺失的才按作品文本推断。
 * 与 resolveWorkContract 的区别：这里只产出推断/规范化后的字段，不生成 allowed/forbidden/block，
 * 供向导、测试或"作品缺字段时推断"直接使用。
 */
export function inferWorkContract(work = {}) {
  const w = isPlainObject(work) ? work : {};
  const text = workTextOf(w);
  const inferredFields = { genre: false, world_mode: false, tone: false };
  let genre = normalizeGenreToken(w.genre);
  if (!genre) {
    genre = inferGenreFromText(text) || 'general';
    inferredFields.genre = true;
  }
  const preset = presetOfGenre(genre);
  const genreId = preset.id;
  const genreField = typeof w.genre === 'string' ? w.genre.trim() : '';
  let worldMode = normalizeWorldMode(w.world_mode);
  if (!worldMode) {
    worldMode = inferWorldModeFromText(text, genreId, genreField);
    inferredFields.world_mode = true;
  }
  let tone;
  const rawTone = w.tone !== undefined ? w.tone : w.tone_json;
  const toneHasValues = typeof rawTone === 'string'
    ? /[a-z]/i.test(rawTone)
    : (isPlainObject(rawTone) && Object.keys(rawTone).length > 0);
  if (toneHasValues) {
    tone = normalizeTone(rawTone);
  } else {
    tone = inferToneForGenre(genreId);
    inferredFields.tone = true;
  }
  return {
    genre,
    genre_id: genreId,
    genre_label: preset.label,
    world_mode: worldMode,
    world_mode_label: WORLD_MODE_LABELS[worldMode],
    tone,
    source: inferredFields.genre || inferredFields.world_mode ? 'inferred' : 'manual',
    inferred: inferredFields.genre || inferredFields.world_mode,
    inferred_fields: inferredFields,
  };
}

// ── 边界词表 / 说明 ─────────────────────────────────────────────────────────

export function forbiddenTermsOf(worldMode, genreId = 'general') {
  if (worldMode === 'realistic') return [...SUPERNATURAL_TERMS, ...CYBER_TERMS];
  if (worldMode === 'low_fantasy') return [...CYBER_TERMS];
  return [];
}

function worldModeRules(worldMode) {
  if (worldMode === 'realistic') {
    return {
      allowed: ['现实世界模式：只写现实逻辑可解释的人物、事件与生活细节'],
      forbidden: [
        '现实世界模式禁止出现超自然/系统/修仙/异能等元素',
        `现实世界模式禁止出现赛博/机甲等科幻元素；越界检测词：${[...SUPERNATURAL_TERMS, ...CYBER_TERMS].join('、')}`,
      ],
    };
  }
  if (worldMode === 'low_fantasy') {
    return {
      allowed: ['低幻想模式：允许有限的超自然/异常设定（如系统、异能、妖怪），仍保持现实生活质感'],
      forbidden: [`低幻想模式禁止赛博/机甲等高科技元素；越界检测词：${CYBER_TERMS.join('、')}`],
    };
  }
  return {
    allowed: ['高幻想模式：允许超自然、修仙、魔法、系统、赛博/机甲等高幻想设定'],
    forbidden: [],
  };
}

const COMMON_ALLOWED = [
  '题材内 AI 全权：新增/修改/删除设定、角色、角色关系、知识边界、剧情线、伏笔埋设与回收、事件、长期记忆与章节状态，均可由 AI 决定并自动入账（留 before/after、可回滚）',
  '可写有功能的日常过场、闲笔、斗嘴、生活细节与支线触点；不设字数/次数配额',
  '可自然埋伏笔（每章 0–2 条）并在后续回收',
];
const COMMON_FORBIDDEN = [
  '不得修改作品的题材边界本身（题材/世界模式只能由作者设置）',
  '不得越过题材边界引入题材外元素',
  '不得 OOC、不得让角色知道其不应知道的信息',
];

function renderBlock(c) {
  const lines = [];
  lines.push('【题材边界（唯一内容硬门禁）】');
  lines.push(`题材：${c.genre_label || c.genre || '通用'}（${c.genre || 'general'}）｜世界模式：${c.world_mode_label || c.world_mode || '现实'}（${c.world_mode || 'realistic'}）｜来源：${c.source || 'manual'}${c.inferred ? '（含推断字段，尚未写库）' : ''}`);
  lines.push(`允许：${(c.allowed || []).join('；')}`);
  lines.push(`禁止：${(c.forbidden || []).join('；')}`);
  const terms = Array.isArray(c.forbidden_terms) ? c.forbidden_terms : [];
  if (terms.length) {
    lines.push(`越界检测词（出现即视为越过题材边界，必须拒绝并在结果里说明）：${terms.join('、')}`);
  }
  const t = normalizeTone(c.tone);
  lines.push(`叙事手感（tone）：幽默=${t.humor}｜玩梗=${t.meme}｜吐槽=${t.teasing}｜松弛=${t.slack}（玩梗/腹黑靠角色口吻与后果，不解释笑话、不 OOC、符合时代与题材）`);
  return lines.join('\n');
}

function isResolvedContract(c) {
  return isPlainObject(c) && Array.isArray(c.allowed) && Array.isArray(c.forbidden) && typeof c.block === 'string' && Array.isArray(c.forbidden_terms);
}

/**
 * 解析作品契约：库里已有值优先，缺字段/空值才推断；**不写库**。
 * @param {object} work works 表行（title/description/author_note/outline_json/genre/world_mode/tone_json/genre_source）
 */
export function resolveWorkContract(work = {}) {
  const w = isPlainObject(work) ? work : {};
  const text = workTextOf(w);
  const savedGenreRaw = typeof w.genre === 'string' ? w.genre.trim() : '';
  const savedGenre = normalizeGenreToken(savedGenreRaw);
  const savedWorld = normalizeWorldMode(w.world_mode);
  const savedToneRaw = (() => {
    if (w.tone === undefined && w.tone_json === undefined) return undefined;
    const raw = w.tone !== undefined ? w.tone : w.tone_json;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s || s === '{}') return {};
      try { return JSON.parse(s); } catch { return null; }
    }
    return isPlainObject(raw) ? raw : null;
  })();
  const savedSource = GENRE_SOURCES.includes(String(w.genre_source || '').trim()) ? String(w.genre_source).trim() : '';

  const inferredFields = { genre: false, world_mode: false, tone: false };
  let genre = savedGenre;
  if (!genre) {
    genre = inferGenreFromText(text) || 'general';
    inferredFields.genre = true;
  }
  const preset = presetOfGenre(genre);
  const genreId = preset.id;

  let worldMode = savedWorld;
  if (!worldMode) {
    worldMode = inferWorldModeFromText(text, genreId, savedGenreRaw);
    inferredFields.world_mode = true;
  }

  let tone;
  // NR-29：tone 是否有效只看自有键（继承属性不计入，与 normalizeTone 口径一致）。
  const toneValid = isPlainObject(savedToneRaw) && Object.keys(savedToneRaw).length > 0
    && TONE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(savedToneRaw, k) && savedToneRaw[k] !== undefined);
  if (toneValid) {
    tone = normalizeTone(savedToneRaw);
  } else {
    tone = inferToneForGenre(genreId);
    inferredFields.tone = true;
  }

  let source = savedSource;
  if (!source) source = inferredFields.genre ? 'inferred' : (savedGenre ? 'manual' : 'inferred');
  const inferred = inferredFields.genre || inferredFields.world_mode;

  const modeRules = worldModeRules(worldMode);
  const allowed = [...COMMON_ALLOWED, ...(preset.allowed || []), ...modeRules.allowed];
  const forbidden = [...COMMON_FORBIDDEN, ...(preset.forbidden || []), ...modeRules.forbidden];
  const forbiddenTerms = forbiddenTermsOf(worldMode, genreId);

  const resolved = {
    genre,
    genre_id: genreId,
    genre_label: preset.label,
    world_mode: worldMode,
    world_mode_label: WORLD_MODE_LABELS[worldMode],
    tone,
    source,
    inferred,
    inferred_fields: inferredFields,
    allowed,
    forbidden,
    forbidden_terms: forbiddenTerms,
  };
  resolved.block = renderBlock(resolved);
  return resolved;
}

/**
 * contract（或 works 行）→ 中文提示词块。空对象也返回一份默认通用契约块（不返回空串：
 * "没有题材设置"不等于"没有题材边界"，模型仍要被告知不得修改题材边界）。
 */
export function buildGenreBlock(contractOrWork = {}) {
  const c = isResolvedContract(contractOrWork) ? contractOrWork : resolveWorkContract(contractOrWork || {});
  return typeof c.block === 'string' && c.block ? c.block : renderBlock(c);
}

/**
 * 确定性越界检测：按题材契约的世界模式禁用词表扫描文本。
 * @returns {null | {ok:false, code:'GENRE_BOUNDARY_VIOLATION', genre, world_mode, terms:string[], word:string, message:string}}
 */
export function genreViolationOf(contractOrWork, text) {
  const s = text === undefined || text === null ? '' : String(text);
  if (!s.trim()) return null;
  const c = isResolvedContract(contractOrWork) ? contractOrWork : resolveWorkContract(contractOrWork || {});
  const terms = Array.isArray(c.forbidden_terms) ? c.forbidden_terms : forbiddenTermsOf(c.world_mode, c.genre_id);
  // 繁简归一 + 普通词语境排除（见 SAFE_TERM_CONTEXTS）：避免"系统管理员/地铁系统/魔术师/魔都/妖娆"误杀，
  // 同时"系統/靈力/超能力/金手指/绑定系统"等仍命中。
  const hits = findViolationTerms(terms, s);
  if (!hits.length) return null;
  return {
    ok: false,
    code: 'GENRE_BOUNDARY_VIOLATION',
    genre: c.genre,
    world_mode: c.world_mode,
    terms: hits,
    word: hits[0],
    message: `越过题材边界（${c.genre_label || c.genre || '通用'} · ${WORLD_MODE_LABELS[c.world_mode] || c.world_mode || '现实'}）：出现不允许的元素「${hits.join('、')}」`,
  };
}
