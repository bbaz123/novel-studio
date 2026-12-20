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
 *   inferWorkContract(work)           仅按作品文本推断（忽略库里已有值）
 *   resolveWorkContract(work)         库里已有值优先、缺字段才推断；产出完整 contract（含 allowed/forbidden/block）
 *   buildGenreBlock(contractOrWork)   contract（或 works 行）→ 中文提示词块
 *   genreViolationOf(contract, text)  确定性越界检测：null 或 {ok:false, code, word, terms, message}
 */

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
 * 自定义题材文本（如「末世异能」）必须原样保留——它本身携带世界模式线索（异能→低幻想），
 * 用 includes 映射成 urban 会把这条线索丢掉，再按 urban 默认现实模式去判就越界了。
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
    aliases: ['玄幻', '修仙', '仙侠', '奇幻', '高武', '玄幻奇幻', 'xuanhuan', 'fantasy'],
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
 * 现实模式禁止的超自然/系统/修仙等常见词（契约 §4 指定至少覆盖这些）。
 * 词表口径（CR-01，契约 §4 原则的落地）：
 *   · 保留契约点名的全部词（含单字 妖/仙/魔 与 系统），用于提示词与契约 forbidden_terms；
 *   · 另补常见网文同义词（超能力/金手指/灵根/元婴/妖术/仙术/灵兽/觉醒者）；
 *   · 匹配时做繁简归一 + 语境排除（见 SAFE_TERM_CONTEXTS），现实普通词（系统管理员/地铁系统/
 *     魔术师/魔都/妖娆…）不误杀；不是简单删词削弱门禁。
 */
export const SUPERNATURAL_TERMS = Object.freeze([
  '魔法', '法术', '灵力', '修真', '修仙', '系统', '异能', '技能面板',
  '妖', '仙', '魔', '神兽', '灵气', '丹药', '法力', '元力', '斗气',
  '超能力', '金手指', '灵根', '元婴', '妖术', '仙术', '灵兽', '觉醒者',
]);
/** 赛博/机甲只在高幻想允许（现实、低幻想都禁用）。 */
export const CYBER_TERMS = Object.freeze(['赛博', '机甲']);

// ── 繁简归一（只覆盖检测词与常见题材线索会用到的字；零依赖手写映射）──────────
const TRAD_TO_SIMP = Object.freeze({
  靈: '灵', 氣: '气', 術: '术', 統: '统', 異: '异', 藥: '药', 獸: '兽', 鬥: '斗',
  機: '机', 賽: '赛', 綁: '绑', 覺: '觉', 嬰: '婴', 體: '体', 劍: '剑', 為: '为',
  懸: '悬', 偵: '侦', 戀: '恋', 愛: '爱', 宮: '宫', 劇: '剧', 娛: '娱', 樂: '乐',
  現: '现', 實: '实', 學: '学', 園: '园', 職: '职', 場: '场', 總: '总', 寵: '宠',
  險: '险', 驚: '惊', 俠: '侠', 門: '门', 飛: '飞', 殺: '杀',
});
const TRAD_CHARS_RE = new RegExp(`[${Object.keys(TRAD_TO_SIMP).join('')}]`, 'g');
/** 把文本里的繁体字归一到简体（只换映射表里的字，其余原样保留）。 */
export function toSimplifiedText(text) {
  return String(text === undefined || text === null ? '' : text).replace(TRAD_CHARS_RE, (ch) => TRAD_TO_SIMP[ch] || ch);
}

/**
 * 单字/高频词的"现实普通义"语境排除（匹配命中后落进这些语境不算越界）。
 * 为什么不是把 妖/仙/魔/系统 从词表删掉：契约 §4 要求这些词在列，且真实越界正例
 * （妖怪/修仙/仙界/魔法/绑定系统/系统提示音）必须仍被拦；这里是"匹配阶段排除普通词"，
 * 词表本身（forbidden_terms / 提示词）保持完整、不被削弱。
 */
const SYSTEM_SAFE_PREFIX = '地铁|公交|轨道交通|轻轨|铁路|高铁|列车|航班|航空|交通|警务|公安|户籍|政务|税务|社保|医保|医疗|医院|卫生|教育|教务|学籍|校园|财务|金融|银行|支付|结算|清算|风控|征信|订单|库存|仓储|物流|快递|供应链|生产|制造|质检|安防|安保|监控|报警|消防|通风|供暖|供电|供水|排水|空调|电梯|暖通|广播|通信|通讯|电信|电力|电网|能源|水利|气象|地震|导航|定位|卫星|雷达|遥感|天文|操作|管理|信息|数据|数据库|软件|硬件|业务|后台|中台|平台|会员|积分|考勤|审批|办公|自动化|控制|驱动|内核|文件|存储|备份|杀毒|防火墙|权限|认证|授权|计费|评分|推荐|搜索|索引|缓存|消息|通知|日志|审计|报表|统计|分析|预测|决策|指挥|调度|分配|注册|登录|账号|账户|用户|客服|工单|流程|工作流|规则|策略|引擎|模块|组件|接口|协议|标准|规范|体系|机制|制度|框架|方案|项目|工程|神经|免疫|消化|呼吸|循环|内分泌|骨骼|生殖|泌尿|感觉|运动|心血管|血液|淋巴|生态|环境|气候|水文|预警|监测|测绘|计算机|电脑|服务器|客户端|手机';
const SYSTEM_SAFE_SUFFIX = '管理员|管理|软件|硬件|集成|架构|工程师|工程|分析|分析师|设计|设计师|开发|开发者|维护|运维|升级|更新|安装|重装|恢复|备份|崩溃|故障|漏洞|安全|盘|文件|文件夹|目录|设置|配置|资源|内存|进程|服务|组件|模块|接口|版本|兼容|权限|日志|错误|提示[:：]|消息|通知|托盘|菜单|窗口|界面|语言|环境|变量|路径|时间|时钟|日期|音量|字体|主题|壁纸|锁屏|休眠|启动|重启|关机|登录|账号|账户|用户|密码|补丁|驱动|调用|函数|工具|库|命令|控制台|端口|注册表|引导|镜像|分区|地|化|性';
const SAFE_TERM_CONTEXTS = Object.freeze({
  妖: '妖娆|妖艳|妖媚|妖冶|作妖|人妖|妖股|妖风|妖蛾子|妖言惑众|妖魔鬼怪|妖里妖气',
  仙: '仙女|仙人掌|仙人球|仙人跳|仙贝|仙桃|仙居|仙逝|仙气|仙风道骨|仙鹤|仙草',
  魔: '魔术|魔都|魔方|魔芋|魔力|魔性|魔幻|魔怔|心魔|入魔|魔爪|魔掌|妖魔鬼怪|魔高一尺|道高一尺魔高一丈',
  系统: `(?:${SYSTEM_SAFE_PREFIX})系统|系统(?:${SYSTEM_SAFE_SUFFIX})`,
});

// 语境排除正则在模块加载时预编译一次（每次检测不重新拼几百条分支的正则）。
const SAFE_TERM_REGEXES = Object.freeze(Object.fromEntries(
  Object.entries(SAFE_TERM_CONTEXTS).map(([term, source]) => [term, new RegExp(source, 'g')]),
));

function safeSpansOf(term, normalized) {
  const re = SAFE_TERM_REGEXES[term];
  if (!re) return null;
  re.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = re.exec(normalized)) !== null) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/** 归一后文本里是否出现"未被正常语境排除"的某个词。 */
function hasUnmaskedTerm(normalized, term) {
  if (!term || !normalized.includes(term)) return false;
  const spans = safeSpansOf(term, normalized);
  if (!spans || !spans.length) return true;
  let from = 0;
  for (;;) {
    const at = normalized.indexOf(term, from);
    if (at < 0) return false;
    const end = at + term.length;
    if (!spans.some(([s, e]) => at >= s && end <= e)) return true;
    from = at + term.length;
  }
}

/**
 * 英文「System」的高信号语境（CR-01 的英文绕过）：只匹配 LitRPG/系统文里典型的
 * “绑定/激活 + System”或 “the System said/told/notified…” 句式；不匹配裸 system，
 * 避免误杀技术/现实文本里的 operating system / system administrator / system prompt。
 */
const ENGLISH_SYSTEM_PATTERNS = Object.freeze([
  /\b(?:bound|bind(?:ing)?|activated?|awaken(?:ed)?|host(?:ed)?|chosen|selected)\b[^.!?\n]{0,24}\b(?:the\s+)?System\b/i,
  /\bthe\s+System\s+(?:said|told|announced|notified|warned|prompted|assigned|rewarded|selected|summoned|spoke)\b/i,
]);

function findViolationTerms(terms, text) {
  const raw = text === undefined || text === null ? '' : String(text);
  const normalized = toSimplifiedText(raw);
  const hits = [];
  for (const term of terms) {
    const normTerm = toSimplifiedText(term);
    if (!normTerm) continue;
    if (hasUnmaskedTerm(normalized, normTerm) && !hits.includes(term)) hits.push(term);
  }
  if (terms.includes('系统') && ENGLISH_SYSTEM_PATTERNS.some((re) => re.test(raw)) && !hits.includes('System')) {
    hits.push('System');
  }
  return hits;
}

// ── 推断词表 ────────────────────────────────────────────────────────────────
const GENRE_HINTS = [
  ['xuanhuan', /修仙|修真|玄幻|仙侠|灵气|丹药|宗门|秘境|飞升|灵根|妖兽|法术|魔法|斗气|武魂|元婴|神兽|高武|法宝/],
  ['mystery', /悬疑|推理|侦探|凶案|案件|凶手|密室|谋杀|失踪|线索|罪案/],
  ['history', /历史|古代|王朝|皇帝|宫廷|朝堂|将军|后宫|江湖|架空历史/],
  ['romance', /言情|恋爱|暗恋|甜宠|婚约|总裁|前任|心动|契约婚|先婚后爱|青梅竹马/],
  ['comedy', /喜剧|搞笑|沙雕|爆笑|乌龙|吐槽|轻喜剧/],
  ['urban', /都市|职场|校园|高中|大学|公司|城市|打工|创业|娱乐圈|现实/],
];

const HIGH_FANTASY_HINTS = /修仙|修真|玄幻|仙侠|元婴|飞升|宗门|灵根|神兽|妖兽|魔法|法术|法力|灵力|斗气|武魂|灵气|丹药|法宝|秘境|异世界|魔法世界/;
// 低幻想线索：与越界检测共用词表 + 语境排除（避免"魔都/妖娆/系统管理员"把现实作品误推断成低幻想，
// 那等于悄悄关掉现实题材的超自然门禁）；另补明确的穿越/重生网文套路词。
// 注意：不把裸「觉醒」当硬线索（"思想觉醒/女性觉醒"是现实题材常用表达）。
const EXTRA_SUPERNATURAL_HINTS = /附身|重生|魂穿|穿书|快穿/;
const CYBER_HINTS = /赛博|机甲|义体|仿生人|神经接口/;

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
  return hit && Object.prototype.hasOwnProperty.call(GENRE_PRESETS, hit) ? GENRE_PRESETS[hit] : GENRE_PRESETS.general;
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
    const value = String(source[key] ?? '').trim().toLowerCase();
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

function inferWorldModeFromText(text, genreId) {
  const s = toSimplifiedText(text || '');
  if (genreId === 'xuanhuan') return 'high_fantasy';
  if (HIGH_FANTASY_HINTS.test(s) || CYBER_HINTS.test(s)) return 'high_fantasy';
  if (findViolationTerms(SUPERNATURAL_TERMS, s).length > 0 || EXTRA_SUPERNATURAL_HINTS.test(s)) return 'low_fantasy';
  return 'realistic';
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
  let worldMode = normalizeWorldMode(w.world_mode);
  if (!worldMode) {
    worldMode = inferWorldModeFromText(text, genreId);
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
    worldMode = inferWorldModeFromText(text, genreId);
    inferredFields.world_mode = true;
  }

  let tone;
  const toneValid = isPlainObject(savedToneRaw) && Object.keys(savedToneRaw).length > 0
    && TONE_KEYS.some((k) => savedToneRaw[k] !== undefined);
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
