/**
 * ai/narrative/rhythm.mjs —— 叙事节奏与手感提示词块（G4，2026-12-19 契约 §5）。
 *
 * 为什么单独成模块：
 *   1. 「允许有功能的水 / 玩梗与腹黑边界 / 每章骨架 / 修稿不得删闲笔」这些判据过去散落在
 *      写作纪律与 policy.mjs 的偏好里，prompt 里各写一份就各漂一份；收敛成一源后，
 *      生成（G2/G3）、审稿、修稿读到的都是同一段规则文本。
 *   2. 只产出「写给模型的规则文本」：纯函数、零依赖、无 DB / 无文件 / 无网络、导入无副作用。
 *      server.js（G1）在上下文装配时直接 import 调用，测试零模型即可覆盖。
 *   3. 手感强度（tone）是**风格倾向，不是配额**：文本里必须反复写明「不设字数/次数配额」，
 *      否则模型会把「允许闲笔」读成「每章必须凑几段闲笔/几个梗」，反而制造新的机械感。
 *      同理，强度只决定「往哪个方向拿捏」，任何强度下都不按次数考核。
 *
 * 契约要点（不要在这里改坏）：
 *   - TONE_KEYS = ['humor','meme','teasing','slack']，值 off|light|medium|high（允许 high）。
 *   - normalizeTone(raw) 始终返回四键对象；非法值回 light；空对象回默认。
 *   - defaultToneFor({genre, worldMode})：romance/urban/comedy 默认四项皆 light；
 *     mystery/history 默认 humor light / meme off / teasing light / slack light；
 *     xuanhuan 默认四项皆 light；realistic 下 meme 默认 light（仍受时代与题材约束）。
 */

/** 手感四键：搞笑、玩梗、打趣/腹黑、松弛闲笔。顺序固定，方便调用方按下标/键读写。 */
export const TONE_KEYS = ['humor', 'meme', 'teasing', 'slack']

/** 合法强度；`high` 也是合法值（写作端常需要强手感）。 */
export const TONE_LEVELS = ['off', 'light', 'medium', 'high']

/** 无题材偏好时的默认强度：四项都 light（轻手感：有笑点但不喧宾夺主）。 */
export const DEFAULT_TONE = Object.freeze({ humor: 'light', meme: 'light', teasing: 'light', slack: 'light' })

/** 契约定义的题材 canonical key（也接受中文题材文本，映射见 GENRE_ALIASES）。 */
export const GENRE_KEYS = ['romance', 'urban', 'xuanhuan', 'mystery', 'history', 'comedy', 'general']

/** 契约定义的世界模式。空字符串表示「未指定」，由 inferWorldMode 从题材文本推断。 */
export const WORLD_MODES = ['realistic', 'low_fantasy', 'high_fantasy']

/**
 * 题材文本 → canonical key 的别名表。
 * 为什么按这个顺序：越「具体/强设定」的越靠前——「都市异能」要落到 xuanhuan（力量体系题材），
 * 而不是 urban；「古代言情」先命中 romance（言情手感），时代由 detectEra 单独判断（古代）。
 */
const GENRE_ALIASES = [
  ['xuanhuan', /玄幻|仙侠|修仙|修真|奇幻|高武|魔法|异能|异世界|转生|宗门|御兽|系统文|xuanhuan|high[_ -]?fantasy/i],
  ['mystery', /悬疑|推理|侦探|惊悚|刑侦|罪案|探案|mystery|thriller/i],
  ['comedy', /喜剧|搞笑|沙雕|爆笑|comedy|comedic/i],
  ['romance', /言情|爱情|恋爱|甜宠|婚恋|现言|古言|romance|romantic/i],
  ['history', /历史|古代|古装|宫廷|朝堂|权谋|武侠|江湖|宫斗|history|historical/i],
  ['urban', /都市|现实|现代|校园|职场|商战|娱乐圈|生活|日常|urban/i],
]

const GENRE_LABELS = {
  romance: '言情',
  urban: '都市',
  xuanhuan: '玄幻/仙侠',
  mystery: '悬疑',
  history: '历史',
  comedy: '喜剧',
  general: '通用',
}

const WORLD_MODE_LABELS = {
  realistic: '现实（realistic）',
  low_fantasy: '低幻想（low_fantasy）',
  high_fantasy: '高幻想（high_fantasy）',
  '': '未指定',
}

/** 题材手感一句话：只影响「重点往哪写」，不是硬边界（边界归 G1 的题材契约）。 */
const GENRE_HINTS = {
  romance: '情感拉扯与关系推进是主线，心动、误会、试探与日常相处要写出层次和节奏。',
  urban: '写出生活质感、人情往来与现实压力，爽点与反转落在人物选择与处境变化上。',
  xuanhuan: '力量体系、资源与代价、成长与战斗要有规则感，冲突按已设定的体系来，不临场加设破局。',
  mystery: '线索、疑点与信息差要公平可推，靠悬念牵引节奏，避免用巧合或旁白直接揭底。',
  history: '时代质感、礼法身份与人物立场要立得住，冲突多从立场与利益里长出来。',
  comedy: '反差、错位误会与节奏包袱是看点，但人物动机和剧情逻辑不能为了笑点让路。',
  general: '人物与剧情优先，按题材与本章需要拿捏轻重。',
}

const HIGH_FANTASY_RE = /玄幻|仙侠|修仙|修真|奇幻|魔法|法术|异能|灵气|灵力|丹药|法力|元力|斗气|神兽|高武|宗门|异世界|系统面板|技能面板|赛博|机甲|xuanhuan|high[_ -]?fantasy/i
const LOW_FANTASY_RE = /低魔|低幻想|轻奇幻|武侠|江湖|灵异|怪谈|都市传说|low[_ -]?fantasy/i
const REALISTIC_GENRES = new Set(['romance', 'urban', 'mystery', 'history', 'comedy'])

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 把 tone 输入（对象或 JSON 字符串）解析成普通对象；解析不了返回 null，交给默认值。 */
export function parseToneInput(raw) {
  let obj = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    try {
      obj = JSON.parse(text)
    } catch {
      return null
    }
  }
  return isPlainObject(obj) ? obj : null
}

/** 单个强度值归一化：只认 off|light|medium|high（忽略大小写与首尾空白），其余一律回 light。 */
function normalizeToneLevel(value) {
  if (typeof value !== 'string') return 'light'
  const v = value.trim().toLowerCase()
  return TONE_LEVELS.includes(v) ? v : 'light'
}

/**
 * 把任意输入归一成四键对象（新对象，不共享引用，调用方随便改）。
 * 契约：非法值回 light；空对象/空值回默认（四项 light）；缺失的键也补 light。
 */
export function normalizeTone(raw) {
  const obj = parseToneInput(raw) || {}
  const out = { ...DEFAULT_TONE }
  for (const key of TONE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) out[key] = normalizeToneLevel(obj[key])
  }
  return out
}

/** 题材文本 → canonical genre key。未知题材落到 general（通用），不抛错。 */
export function resolveGenreKey(genre) {
  const text = String(genre ?? '').trim()
  if (!text) return 'general'
  const lower = text.toLowerCase()
  for (const key of GENRE_KEYS) {
    if (lower === key) return key
  }
  for (const [key, re] of GENRE_ALIASES) {
    if (re.test(text)) return key
  }
  return 'general'
}

/**
 * 世界模式归一化：接受契约值（realistic / low_fantasy / high_fantasy）以及常见中文写法；
 * 认不出来返回 ''（交给推断），不猜。
 */
export function normalizeWorldMode(worldMode) {
  const raw = String(worldMode ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  if (!raw) return ''
  if (raw === 'realistic' || raw === '现实' || raw === '现实世界' || raw === '现实题材') return 'realistic'
  if (raw === 'low_fantasy' || raw === '低魔' || raw === '低幻想' || raw === '轻奇幻') return 'low_fantasy'
  if (raw === 'high_fantasy' || raw === '高魔' || raw === '高幻想') return 'high_fantasy'
  return ''
}

/**
 * 推断世界模式（works.world_mode 为空时用）。
 * 为什么这么保守：realistic 是内容硬边界（G1 会按它禁止超自然词表），推断宁可偏向现实；
 * 只有题材文本里出现明确的高幻想/低幻想标记才放开，否则题材 key 能确定现实类就给 realistic。
 * 赛博/机甲按契约只在高幻想允许，因此归 high_fantasy。
 */
export function inferWorldMode(genre, worldMode) {
  const given = normalizeWorldMode(worldMode)
  if (given) return given
  const text = String(genre ?? '').trim()
  if (!text) return ''
  if (HIGH_FANTASY_RE.test(text)) return 'high_fantasy'
  if (LOW_FANTASY_RE.test(text)) return 'low_fantasy'
  const key = resolveGenreKey(text)
  return REALISTIC_GENRES.has(key) ? 'realistic' : ''
}

/**
 * 题材默认手感（契约 §5）。
 * mystery/history 默认 meme=off：这两类题材里硬塞网络梗最容易破坏氛围；
 * 其余题材（含 realistic、xuanhuan、general）默认四项 light——「允许轻手感」不等于「必须玩梗」，
 * 真正的时代边界由 buildRhythmBlock 的时代口径约束。
 */
export function defaultToneFor(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const key = resolveGenreKey(args.genre)
  if (key === 'mystery' || key === 'history') {
    return { humor: 'light', meme: 'off', teasing: 'light', slack: 'light' }
  }
  return { ...DEFAULT_TONE }
}

/**
 * 合并出实际生效手感：先取题材默认，再用显式 tone 里「写了的键」覆盖。
 * 为什么不用 normalizeTone 直接覆盖：tone_json 可能只存了作者改过的一两项（如 {"meme":"off"}），
 * 缺的键应当沿用题材默认（悬疑的 meme=off 不该被补成 light），而不是被补成通用默认。
 * 显式给出但非法的值仍按契约回 light。
 */
export function resolveTone(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const base = defaultToneFor({ genre: args.genre, worldMode: args.worldMode })
  const obj = parseToneInput(args.tone)
  if (!obj) return base
  const out = { ...base }
  for (const key of TONE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) out[key] = normalizeToneLevel(obj[key])
  }
  return out
}

/**
 * 裁剪展示文本：折叠空白、超长截断。
 * 为什么中文用字符数而不是字节：提示词预算按字符粗算，截断点必须稳定可测。
 */
export function clipText(text, max = 120) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const cap = Math.max(1, Math.floor(Number(max) || 120))
  if (flat.length <= cap) return flat
  return `${flat.slice(0, Math.max(0, cap - 1))}…`
}

/**
 * 时代/玩梗口径：决定「现代网络梗」能不能进正文。
 * 穿越/现代设定优先于古代标记（穿越到古代也允许现代人内心吐槽），
 * 都没有明确线索时取保守口径（不硬塞带当代网络标记的梗）。
 */
function detectEra({ genre }) {
  // ⚠ 不能把 G1 的 contractText（题材边界块）拼进来做时代判断：
  // 契约块里既有“禁止乱塞现代网络梗（穿越/现代设定除外）”这种禁用句，也有
  // “越界检测词：…修仙…”这种禁词清单——拿它当故事文本会让历史题材被误判成现代、
  // 让现代言情被误判成古代（实测 E5b）。时代只从作品自己的题材文本判断。
  const text = String(genre ?? '')
  // 明确的现代/科幻/未来线索优先（赛博、机甲、星际等 high_fantasy 不等于「古代」——CR-21）。
  if (/穿越|穿书|现代|赛博|机甲|星际|科幻|未来|太空|末世|废土|赛博朋克|星舰|外星|网红|电竞/.test(text)) return 'modern'
  // 明确古代/古典线索次之：像「古代异能」这类同时出现古今词的题材仍按古代处理。
  if (/古代|古言|古装|历史|宫廷|朝堂|武侠|江湖|权谋|宫斗|仙侠|修仙|修真|玄幻|奇幻|高武|异世|架空|宗门/.test(text)) return 'ancient'
  // 都市/异能等现当代语境（「都市异能」「系统文」）：不因 high_fantasy 被推回古代。
  if (/都市|校园|职场|娱乐圈|异能|系统|重生在现代/.test(text)) return 'modern'
  const key = resolveGenreKey(genre)
  // 英文 canonical id 也要认：history 的默认语境不接受现代网络梗；
  // xuanhuan/high_fantasy 不再无条件 ancient（赛博/机甲/异能已在上面的 modern 分支接住）。
  if (key === 'history') return 'ancient'
  if (key === 'xuanhuan') return 'neutral'
  // 现实/低幻想的言情、都市、悬疑、喜剧、通用题材默认按当代语境处理：
  // 它们允许角色使用当代口语与适量网络梗；若作品其实是古代背景，genre 文本里会带“古代/古言/…”，
  // 上面的 ancient 正则已经先接住，不会落进这里。
  // 没有任何题材线索（空 genre / general）时保持保守 neutral，不擅自当现代。
  if (key === 'romance' || key === 'urban' || key === 'mystery' || key === 'comedy') return 'modern'
  return 'neutral'
}

function humorGuidance(level) {
  switch (level) {
    case 'off':
      return '搞笑强度 off：不刻意制造笑点，最多保留人物性格与处境自然带出的轻微反差，不硬挠痒痒。'
    case 'medium':
      return '搞笑强度 medium：可以有较明显的搞笑桥段与吐槽，但仍服务人物、关系与节奏，不把严肃情节拆成段子。'
    case 'high':
      return '搞笑强度 high：允许密集的喜剧化处理、反差与吐槽，但仍守住人物底色与剧情逻辑，不 OOC、不硬掰。'
    default:
      return '搞笑强度 light：轻松处点到为止，少量自然的小幽默与反差，不抢主线情绪。'
  }
}

function memeGuidance(level) {
  switch (level) {
    case 'off':
      return '玩梗强度 off：不主动使用网络梗、流行语和梗图式表达；幽默靠情境、性格与对话本身，想到梗也要忍住不塞。'
    case 'medium':
      return '玩梗强度 medium：可以较明显地玩梗、接梗与吐槽，但必须从角色口吻与所处情境里自然长出来，不硬塞、不堆砌。'
    case 'high':
      return '玩梗强度 high：允许高频玩梗与接梗、反差笑点，但仍须符合时代与题材、贴合角色口吻，不 OOC、不解释笑话。'
    default:
      return '玩梗强度 light：偶尔一处点到为止，不连续玩梗、不堆砌；梗要跟人物与情境贴得上，不解释笑话。'
  }
}

function teasingGuidance(level) {
  switch (level) {
    case 'off':
      return '打趣/腹黑强度 off：不做刻意的调侃、损人式幽默或腹黑描写，人物对话保持直给。'
    case 'medium':
      return '打趣/腹黑强度 medium：可以有明显的互怼、打趣与小心机布局，腹黑靠对话与后果体现，让读者自己品出来。'
    case 'high':
      return '打趣/腹黑强度 high：可以让腹黑与互怼成为重要看点，但仍靠对话、行动与后果体现，不 OOC、不靠旁白贴标签。'
    default:
      return '打趣/腹黑强度 light：可有一点嘴上的打趣与小心机；腹黑靠对话与后果体现，不借旁白解释「他其实很腹黑」。'
  }
}

function slackGuidance(level) {
  switch (level) {
    case 'off':
      return '松弛闲笔强度 off：不主动加闲笔与日常过场，场面以推进为主；必要的生活细节与过场不算多余，仍可保留。'
    case 'medium':
      return '松弛闲笔强度 medium：可以有较明显的日常闲笔、斗嘴与情绪缓冲段，但要有功能、不拖垮主线节奏；不设字数/次数配额。'
    case 'high':
      return '松弛闲笔强度 high：允许较长的日常、闲笔、斗嘴与支线小事件，只要对人物、关系、氛围或伏笔有用；不设字数/次数配额，仍反对复述前文与重复盘算式注水。'
    default:
      return '松弛闲笔强度 light：可少量、点到为止地加入有功能的日常过场、闲笔、斗嘴与生活细节，用来调节节奏与塑造关系；不设字数/次数配额。'
  }
}

function eraGuidance(era) {
  if (era === 'modern') {
    return '时代/题材口径：本作是现代或穿越设定，允许适量使用当代网络梗与流行语，但要贴合角色年龄、身份、职业与场合，不堆砌、不解释笑话，不把玩梗写成作者自嗨。'
  }
  if (era === 'ancient') {
    return '时代/题材口径：本作偏古代、历史、正剧或异世语境，不得硬塞现代网络梗、流行语、游戏/饭圈/职场黑话；幽默与腹黑靠人物性格、处境反讽和对话里的机锋，符合时代与身份（穿越/现代设定除外：角色有现代人底色时可适度用当代梗，但仍要贴合人设与场合）。'
  }
  return '时代/题材口径：作品没有明确时代线索时，优先使用不受时代限制的幽默与人物口吻，不硬塞带明显当代网络标记的梗；只有角色设定明确是现代或穿越时，才适度放开。'
}

function worldModeGuidance(mode) {
  if (mode === 'realistic') {
    return '世界模式 realistic（现实）：禁止引入超自然、系统、异能、修仙、魔法、灵力、神兽、灵气、丹药、法力等设定，也不得用「隐藏力量/天降奇遇」解围；冲突与解决都按现实逻辑来，现实日常禁止超自然诱导。'
  }
  if (mode === 'low_fantasy') {
    return '世界模式 low_fantasy（低幻想）：允许少量克制的幻想元素，但必须沿用已设定的规则与代价，不扩大力量体系，不新增系统面板、高阶法术或神兽。'
  }
  if (mode === 'high_fantasy') {
    return '世界模式 high_fantasy（高幻想）：允许完整的力量体系（修炼/魔法/异能等）与体系内的战斗和成长，但须沿用已设定的等级、规则与代价，不靠临场加设定破局。'
  }
  return '世界模式未指定：不得凭空引入超自然、系统、异能、修仙等设定；若作品已有相关设定，则沿用既有设定边界，不临时扩张。'
}

/**
 * 生成「叙事节奏」提示词块（中文，可直接拼进写作/蓝图/修稿 prompt）。
 *
 * 参数：
 *   genre        题材文本或 canonical id（如 '都市' / 'mystery'），可空
 *   worldMode    世界模式（realistic|low_fantasy|high_fantasy，或中文写法），可空=推断
 *   tone         手感（对象或 JSON 字符串；缺省/空对象按题材默认）
 *   contractText 可选：G1 生成的题材契约块文本；有则附在末尾并声明其优先级
 */
export function buildRhythmBlock(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const genreRaw = String(args.genre ?? '').trim()
  const genreKey = resolveGenreKey(genreRaw)
  const mode = inferWorldMode(genreRaw, args.worldMode)
  const tone = resolveTone({ genre: genreRaw, worldMode: args.worldMode, tone: args.tone })
  const era = detectEra({ genre: genreRaw })
  const genreLabel = genreRaw ? clipText(genreRaw, 40) : GENRE_LABELS[genreKey]
  const contractText = String(args.contractText ?? '').trim()

  const lines = [
    '【叙事节奏 · 网文手感】',
    `题材：${genreLabel}｜世界模式：${WORLD_MODE_LABELS[mode] || WORLD_MODE_LABELS['']}｜手感强度（风格倾向，不是配额）：搞笑=${tone.humor}、玩梗=${tone.meme}、打趣/腹黑=${tone.teasing}、松弛闲笔=${tone.slack}`,
    '',
    '一、网文阅读节奏（剧情不生硬）',
    '- 剧情不生硬：人物的决定、情绪转折与真相揭示都要有来路和落点，不靠「突然/正好/因为剧情需要」硬拐；冲突来自人物想要什么、怕失去什么。',
    '- 按网文阅读节奏来：开篇尽快进入本章看点和期待，中段有推进、拉扯或小爆点，章末留钩子；张弛交替、有快有慢，情绪要有起伏，不从头绷到尾也不从头平到尾，更不要写成流水账或设定说明文。',
    '- 手感强度只是风格倾向，不是配额：下文所有「允许/鼓励」都不按字数、次数或段落数考核，按本章需要拿捏。',
    '',
    '二、允许有功能的水（不设字数/次数配额）',
    '- 允许且鼓励有功能的「水」：日常过场、闲笔、生活细节、斗嘴、轻梗、情绪缓冲、适度的细节拖拉、支线小事件都可以写；它们靠人物塑造、关系变化、节奏调节、情绪缓冲或后续触点发挥作用。',
    '- 不设字数/次数配额：不要求每章必须有多少闲笔、几个梗或几次斗嘴，也不按字数倒推注水；有需要就写，没需要就收。',
    '- 反对无功能注水：复述前文已经交代过的信息、同一件事反复盘算、说明书式讲解设定与心理、为凑字数拉长对白——这些不算有功能的水，任何强度下都应避免。',
    '- 判断标准：删掉它故事会不会少点什么（人物/关系/氛围/伏笔/节奏）；会少就有功能，不会少就是冗余。',
    `- ${slackGuidance(tone.slack)}`,
    '',
    '三、玩梗、搞笑与腹黑边界',
    `- ${humorGuidance(tone.humor)}`,
    `- ${memeGuidance(tone.meme)}`,
    `- ${teasingGuidance(tone.teasing)}`,
    '- 共同边界（任何强度都适用）：梗与玩笑必须从角色口吻、人物关系和当下情境里自然长出来，不 OOC；不解释笑话，不借旁白替读者拆包袱；玩梗不打断主线，不拿角色底线、受害者或敏感现实议题开玩笑；腹黑一律靠对话与后果体现，不靠旁白贴标签。',
    `- ${eraGuidance(era)}`,
    '',
    '四、每章的骨架不能丢',
    '- 每一章仍然要有：主推进（本章发生了什么不可逆的变化、决定或损失）、变化（人物状态、关系或局势至少一项与章初不同）、章末钩子（新的问题、反转、决定或悬念，让人想点开下一章）。',
    '- 主线和支线可以交织在同一章、同一场景里；可选 0–1 个支线触点 + 0–1 处日常闲笔落点（见支线调度块），没有合适的就不放，不强制每章碰支线。',
    '- 自埋伏笔：语境合适时可自然埋 0–2 条（0 到 2 条都可以），要有证据（正文里能指认的细节/台词/物件/异常作为依据）且可回收（后文接得上）；不强制每章埋，不要为了凑数硬埋（详见伏笔块）。',
    '',
    '五、修稿/审稿保护',
    '- 修稿/审稿不得把有功能的闲笔、玩梗、斗嘴、生活细节、支线触点当成「低价值冗余/注水」删掉；只清理复述前文、重复盘算、说明式注水这类真正无功能的内容。',
    '- 精简时优先保留人物辨识度高的对白、幽默节奏、关系细节和可回收的伏笔触点；拿不准一段闲笔或玩笑有没有功能时，优先保留。',
    '- 修稿只做最小改动：不新增设定与伏笔，不把轻松段落改写成严肃说明。',
    '',
    '六、题材与世界模式边界',
    `- ${worldModeGuidance(mode)}`,
    '- 不得越过题材边界；题材内新增/修改角色、设定、剧情线、伏笔属于正常创作，由设定变更通道记录，不必因此畏手畏脚。',
    `- 题材手感：${GENRE_HINTS[genreKey] || GENRE_HINTS.general}`,
  ]
  if (contractText) {
    lines.push('', '【题材契约（只读，优先于本块）】', contractText)
  }
  return lines.join('\n')
}
