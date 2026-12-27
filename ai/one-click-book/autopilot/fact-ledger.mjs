#!/usr/bin/env node
/**
 * 一键成书 · 结构化事实账本（P0-1，continuity-state）。
 *
 * 定位：把跨章硬事实（物件数量/位置/持有、规则因果、称法、关键承诺）从自由文本里
 * 抽成**可机检的条目**，给三处消费：
 *   1) 生成前：formatFactBlock 产出 ≤800–1200 字的压缩事实块（M2 硬注入 blueprint/prose/repair/proposal prompt）；
 *   2) 提交前：checkFactsAgainstLedger 做确定性核对（数量/名称字数/位置/方向/规则效果/称法），
 *      冲突带逐字引文与账本证据；语义部分显式标记需 LLM 复核；
 *   3) 提交时：mergeLedger / diffLedger 只做线索与待确认标记，**不替作者选正典**。
 *
 * 纪律（每条都对应一个真实失效模式）：
 *   · **证据必须唯一命中正文**（参照 editor-helper 的 uniqueOccurrence）：不唯一/缺失 → pending_author，
 *     不当作已生效事实，也绝不清掉原条目；
 *   · **不静默覆盖**：与既有不可变事实（数量/字数/方向/规则效果/称法）冲突的新值一律 pending_author，
 *     由作者/决策通道确认；只有显式标记为可变状态的属性（位置、持有者、状态、承诺状态、空间拓扑）
 *     才允许新章取代旧章，并把旧值保留为 superseded 历史；
 *   · **相反新规则不进 effective**：checkFactsAgainstLedger 遇到与账本效果相反的规则叙述时，
 *     只产出 status='pending_author' 的候选条目；
 *   · 纯函数：零网络、零文件/数据库 I/O、不修改入参；唯一外部引用是 ai/editing/ai-flavor.mjs 的
 *     compareNumbers（修后数字核对，与全局同一套口径，不另写一份）。
 *
 * 接口冻结文档：.dsh/tmp/ocb-opt-plan/handoff/fact-ledger-interface.md
 */
import { compareNumbers } from '../../editing/ai-flavor.mjs'

export const FACT_LEDGER_VERSION = '1.0.0'
export const FACT_LEDGER_KINDS = Object.freeze(['item', 'rule', 'naming', 'space', 'promise'])
export const FACT_LEDGER_STATUSES = Object.freeze(['effective', 'superseded', 'pending_author'])
export const FACT_LEDGER_MAX_BLOCK_CHARS = 1200
export const FACT_LEDGER_CONFLICT_CODE = 'FACT_LEDGER_CONFLICT'

export class FactLedgerError extends Error {
  constructor(code, message = code, detail = null) {
    super(message)
    this.name = 'FactLedgerError'
    this.code = code
    this.detail = detail
  }
}

const text = (v) => String(v == null ? '' : v)
const trimStr = (v) => text(v).trim()
const nowOr = (now) => (typeof now === 'string' && now ? now : new Date().toISOString())
const isPlainObject = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 条目的 value 只接受纯 JSON 值（null/undefined 明确拒绝：缺值不是"没有值"）。 */
function isJsonValue(value, topLevel = true) {
  if (value === null) return !topLevel
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => item !== undefined && isJsonValue(item, false))
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) return false
      if (!isJsonValue(value[key], false)) return false
    }
    return true
  }
  return false
}

function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(cloneJson)
  const out = {}
  for (const key of Object.keys(value)) out[key] = cloneJson(value[key])
  return out
}

/** 稳定序列化：对象键排序，用于比较"同一实体属性是否同一值"。 */
function canonicalValue(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalValue(value[k])}`).join(',')}}`
}

const sameValue = (a, b) => canonicalValue(a) === canonicalValue(b)

function toChapterId(v) {
  if (v === null || v === undefined || v === '') return NaN
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : NaN
}

function countOccurrences(haystack, needle) {
  const body = text(haystack)
  const quote = text(needle)
  if (!quote) return 0
  let n = 0
  for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + 1)) n += 1
  return n
}

/**
 * 中文数字/阿拉伯数字解析：三→3、十二→12、二十三→23、半→0.5、两→2。
 * 返回 null 表示不是数字（调用方跳过，不猜）。
 */
function parseNumber(raw) {
  const s = trimStr(raw)
  if (!s) return null
  if (s === '半') return 0.5
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s)
  if (!/^[零〇一二两三四五六七八九十百]+$/.test(s)) return null
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  let total = 0
  let current = 0
  let seen = false
  for (const ch of s) {
    if (ch === '百') {
      total += (current || 1) * 100
      current = 0
      seen = true
    } else if (ch === '十') {
      total += (current || 1) * 10
      current = 0
      seen = true
    } else if (Object.prototype.hasOwnProperty.call(digits, ch)) {
      current = digits[ch]
      seen = true
    } else {
      return null
    }
  }
  if (current) total += current
  return seen ? total : null
}

// ── 文本切句与证据定位 ────────────────────────────────────────────────────────
const SENTENCE_RE = /[^。！？!?；;\n]+[。！？!?；;]?/g

/** 把正文切成句子区间（含原下标），返回 { start, end, text }（text 已 trim、下标指向 trim 后）。 */
function sentenceSpans(src) {
  const body = text(src)
  const spans = []
  SENTENCE_RE.lastIndex = 0
  let m
  while ((m = SENTENCE_RE.exec(body))) {
    const raw = m[0]
    const lead = raw.length - raw.trimStart().length
    const trimmed = raw.trim()
    if (!trimmed) continue
    const start = m.index + lead
    spans.push({ start, end: start + trimmed.length, text: trimmed })
  }
  return spans
}

/**
 * 取能**唯一命中**整章的引文：先整句；若整句重复出现，则向相邻句扩展（先左后右）直到唯一。
 * 为什么不用模型给的 offset 当依据：模型/抽取给的位置可能错，唯一命中才是可复核的事实。
 */
function uniqueQuoteAt(src, spans, index) {
  const body = text(src)
  const idx = Math.max(0, Math.min(spans.length - 1, index))
  if (!spans.length) return { quote: '', offset: 0 }
  let from = idx
  let to = idx
  let quote = spans[idx].text
  let guard = 0
  while (countOccurrences(body, quote) > 1 && guard < spans.length + 2) {
    guard += 1
    if (from > 0) {
      from -= 1
      quote = body.slice(spans[from].start, spans[to].end).trim()
      continue
    }
    if (to < spans.length - 1) {
      to += 1
      quote = body.slice(spans[from].start, spans[to].end).trim()
      continue
    }
    break
  }
  const offset = body.indexOf(quote)
  return { quote, offset: offset < 0 ? spans[idx].start : offset }
}

// ── 名词/别名/方向等确定性词表 ────────────────────────────────────────────────
/** 物件名词后缀（长词在前：先匹配"铜印"再匹配"印"）。 */
const OBJECT_SUFFIX = '铜印|铁楔|纸签|印章|令牌|木牌|铜牌|玉牌|纸符|符纸|印|签|楔|牌|符|碑'
const OBJECT_LEADING_RE = new RegExp(`^([\\u4e00-\\u9fa5]{1,6}?(?:${OBJECT_SUFFIX}))`)
const OBJECT_ANY_RE = new RegExp(`[\\u4e00-\\u9fa5]{1,8}?(?:${OBJECT_SUFFIX})`, 'g')
const OBJECT_TYPES = Object.freeze(['纸签', '铜印', '铁楔', '印章', '令牌', '木牌', '铜牌', '玉牌', '纸符', '符纸', '印', '签', '楔', '牌', '符', '碑'])
// 通用物件名词（长词在前）：给「名词+数量词」「时间/状态/持有者/位置」抽取用，避免把所有物件都塞进
// OBJECT_SUFFIX（那会改变既有数量/枚举/称法模式的匹配面）。只收通用名词，不写任何作品专有名词。
// 只收两字及以上的通用名词：单字（表/钟/票…）会误命中「分钟/代表/车票」里的片段与常用词。
const ITEM_NOUNS = Object.freeze([
  '怀表', '手表', '座钟', '挂钟', '闹钟', '时钟', '登记簿', '复写页', '金属片', '收据', '票据', '店号', '编号',
  '钥匙', '戒指', '镜子', '信封', '纸条', '铜印', '铁楔', '纸签', '印章', '令牌', '木牌', '铜牌', '玉牌', '纸符', '符纸', '笔记本', '车票', '票根',
])
const ITEM_NOUN_RE = new RegExp(ITEM_NOUNS.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
const itemNounEndingAt = (sentence, endIndex) => {
  const head = sentence.slice(0, Math.max(0, Math.min(sentence.length, endIndex)))
  for (const noun of ITEM_NOUNS) {
    if (head.endsWith(noun)) return noun
  }
  return ''
}
const CN_NUM_CHARS = '零〇一二两三四五六七八九十百'
const TIME_ASSERT_RE = new RegExp(`(?:停在|停摆(?:在|于)?|指(?:向|着|在)|显示(?:着)?|写着?|标(?:着|明|为)?|是|为)[^，。；\\n]{0,4}?[「“"'‘]?((?:[${CN_NUM_CHARS}\\d]{1,3})点(?:[${CN_NUM_CHARS}\\d]{1,3}分?|整)?|\\d{1,2}[:：]\\d{2})[」”"'’]?`, 'g')
const TIME_WATCH_RE = /(?:怀表|手表|表盖|表壳|表盘|指针|秒针|摆轮)/
const TIME_HALF_RE = /(?:那只|这只|这个|那个)?([零〇一二两三四五六七八九十\d]{1,3})点([零〇一二两三四五六七八九十\d]{1,3})?分?/
function parseClockTime(raw) {
  const s = trimStr(raw)
  const arabic = /^(\d{1,2})[:：](\d{2})$/.exec(s)
  if (arabic) {
    const h = Number(arabic[1]); const m = Number(arabic[2])
    if (h <= 23 && m <= 59) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    return ''
  }
  const m = TIME_HALF_RE.exec(s)
  if (!m) return ''
  const hours = parseNumber(m[1]); const minutes = m[2] ? parseNumber(m[2]) : 0
  if (hours === null || minutes === null || hours > 23 || minutes > 59) return ''
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}
function timeSubjectOf(sentence) {
  if (TIME_WATCH_RE.test(sentence)) return sentence.includes('手表') ? '手表' : '怀表'
  for (const noun of ['座钟', '挂钟', '闹钟', '时钟']) {
    if (sentence.includes(noun)) return noun
  }
  if (sentence.includes('暗号')) return '暗号'
  return ''
}
const SUBJECT_STOP_PREFIX = /^(?:这个|那个|这枚|那枚|这根|那根|这张|那张|这块|那块|这|那|把|将|从|在|向|往|朝|跟|和|与|对|给|被|让|用|拿|摸|看见|看到|发现|盯着|看着|见|他|她|它|我|你|的|了|着|又|也|都|还|就|只|共|剩|有|是)/

/** 从被截断的片段里剥掉前置虚词/动词，得到物件名。 */
function cleanSubject(raw) {
  let s = trimStr(raw)
  if (!s) return ''
  let guard = 0
  while (guard < 6 && SUBJECT_STOP_PREFIX.test(s)) {
    const next = s.replace(SUBJECT_STOP_PREFIX, '')
    if (!next || next === s) break
    s = next
    guard += 1
  }
  return s
}

/** 从一段文本开头取"名词短语"作主语（先整体物件词，再前置修饰 + 后缀）。 */
function leadingSubject(chunk) {
  const s = trimStr(chunk)
  if (!s) return ''
  const direct = new RegExp(`^(?:${OBJECT_SUFFIX})`).exec(s)
  const guarded = OBJECT_LEADING_RE.exec(s)
  // 修饰词+后缀可能比纯后缀更长；优先更长者（如"丑时铜印"优于"铜印"）。
  let best = direct ? direct[0] : ''
  if (guarded && guarded[1].length > best.length) best = guarded[1]
  // 通用物件名词（怀表/店号/票据…）：「一只怀表」「半枚店号」里的「怀表」「店号」。
  for (const noun of ITEM_NOUNS) {
    if (s.startsWith(noun) && noun.length > best.length) { best = noun; break }
  }
  return cleanSubject(best)
}

/** 找一句话里离 index 最近的物件名（用于给属性归属找主语）。 */
function objectMentionIn(sentence, beforeIndex = null) {
  const s = text(sentence)
  const limit = beforeIndex === null || beforeIndex === undefined ? s.length : Math.max(0, Math.min(s.length, beforeIndex))
  const re = new RegExp(OBJECT_ANY_RE.source, 'g')
  let best = null
  let m
  while ((m = re.exec(s))) {
    if (m.index + m[0].length > limit) break
    best = m[0]
  }
  if (!best && limit < s.length) {
    // 匹配点在 beforeIndex 之后也允许（如"叫它‘X’"前文没有物件名时退回整句扫描）
    re.lastIndex = 0
    if ((m = re.exec(s))) best = m[0]
  }
  return best ? cleanSubject(best) : ''
}

// ── 方向与效果词表 ────────────────────────────────────────────────────────────
function normalizeDirectionToken(token) {
  const t = trimStr(token)
  if (!t) return ''
  if (t.includes('左下')) return '左下'
  if (t.includes('右下')) return '右下'
  if (t.includes('左上')) return '左上'
  if (t.includes('右上')) return '右上'
  if (/[朝向往]右/.test(t) || t === '右') return '右'
  if (/[朝向往]左/.test(t) || t === '左') return '左'
  return ''
}

function directionsIn(sentence) {
  const found = new Set()
  const re = /(左下方|右下方|左上方|右上方|左下|右下|左上|右上|朝右|朝左|向右|向左|往右|往左)/g
  for (const m of text(sentence).matchAll(re)) {
    const d = normalizeDirectionToken(m[1])
    if (d) found.add(d)
  }
  return [...found]
}

function normalizeDirectionValue(value) {
  const s = trimStr(value)
  if (!s) return ''
  const dirs = directionsIn(s)
  if (dirs.length === 1) return dirs[0]
  if (/左下/.test(s)) return '左下'
  if (/右下/.test(s)) return '右下'
  if (/左上/.test(s)) return '左上'
  if (/右上/.test(s)) return '右上'
  return ''
}

/**
 * 规则效果方向词表：确定性核对只比较"方向相反"的两组词与显式否定，不做语义理解。
 * 去掉"开/进/收/散"这类高频日常字（走进/收起/开口），避免正常叙述被误报。
 */
const EFFECT_SINGLE_GROUPS = Object.freeze([
  // “让”常作使役动词（让我/让他先走），单字太宽会误伤正常叙述；退让仍由“退”命中。
  Object.freeze(['退', '宽', '松', '扩']),
  Object.freeze(['挤', '压', '窄', '缩', '紧', '合']),
])
const EFFECT_ALL_TERMS = Object.freeze([
  ...EFFECT_SINGLE_GROUPS[0],
  ...EFFECT_SINGLE_GROUPS[1],
  '后退', '退后', '退让', '宽大', '放松', '松开', '扩大',
  '挤压', '压紧', '缩小', '收紧', '合拢', '闭合',
])
/** 抽取规则候选时判定"后半句是不是效果"的宽词表（不含高频字，宁缺勿滥）。 */
const EFFECT_LEXICON = '退让缩窄挤压合开宽松紧亮灭响动停正变破裂塌落醒冷热暖凉痛疼进'
const CAUSAL_MARKER_RE = /[就便会使让令得能可]/

const TRANSITION_COMPLETED_RE = /(?:拔了出来|拔出来|拔掉了|被拔掉|被拔出|脱了出来|脱出来|脱出|取了出来|取出来|取走了|被取走|拿走|收走了|被收走|撬走了|抽走了|离开了)/
const TRANSITION_NEGATED_RE = /(?:没|未|没有|不曾|并未|不)(?:有)?(?:被)?(?:拔|脱|取|抽|撬|收|拿)/
const PRESENCE_RE = /[在嵌钉留插卡藏挂]/
const PRESENCE_NEGATED_RE = /(?:不在|没有|没了|不见|空了|拔空|不再|并非)/
const NAME_CHARS_CONTEXT_RE = /(?:背面|正面|刻|錾|铭|印文|字迹|笔划|笔画|名字|楔帽|题字)/
const BRUSH_CONTEXT_RE = /(?:笔锋|收锋|挑锋|起笔|收笔|运笔)/

// ── Entry 构造 ────────────────────────────────────────────────────────────────
export function factEntryId(kind, subject, attribute) {
  return `fl:${trimStr(kind)}:${trimStr(subject)}:${trimStr(attribute)}`
}

function makeEntry({ kind, subject, attribute, value, chapterId, quoteInfo, now, status = 'effective' }) {
  const cleanSubject = trimStr(subject)
  const cleanAttribute = trimStr(attribute)
  return {
    id: factEntryId(kind, cleanSubject, cleanAttribute),
    kind,
    subject: cleanSubject,
    attribute: cleanAttribute,
    value: cloneJson(value),
    chapter_id: Number(chapterId) || 0,
    evidence: { quote: trimStr(quoteInfo?.quote), offset: Math.max(0, Number(quoteInfo?.offset) || 0) },
    status,
    updated_at: nowOr(now),
  }
}

// ── 候选抽取 ──────────────────────────────────────────────────────────────────
const QTY_RE = /([零〇一二两三四五六七八九十百\d]+|半)\s*(根|枚|块|张|个|把|件|颗|只|条|道|扇|间)/g
const ENUM_RE = /([\u4e00-\u9fa5]{1,4})、([\u4e00-\u9fa5]{1,4})、([\u4e00-\u9fa5]{1,4})各([零〇一二两三四五六七八九十百\d]+|半)(根|枚|块|张|个|把|件|颗|只|条)/g
const NAME_CHARS_RE = /([零〇一二两三四五六七八九十百\d]+)\s*个?\s*字/g
const ALIAS_RE = /(?:叫做|叫作|称为|称作|名唤|又称|也叫|又叫|都叫|管它叫|叫它|叫他|叫她|别名[是叫]?|名字[是叫])\s*(?:它|他|她|作|做)?\s*[「“"'‘]?([\u4e00-\u9fa5A-Za-z0-9]{1,12}?)(?=[，。！？；、\s」”"'’]|$)/g
const TRIGGER_RE = /(敲|击|碰|拍|扣|念|按)(了)?([^，。！？；\s]{0,6}?)([零〇一二两三四五六七八九十百\d]+下|一次|一遍|一声|一下)/g
const LOC_MEASURE_RE = /([\u4e00-\u9fa5]{1,4})那(根|枚|块|张|个)([\u4e00-\u9fa5]{0,8})/g
const DIRECTION_TOKEN_RE = /(左下方|右下方|左上方|右上方|左下|右下|左上|右上|朝右|朝左|向右|向左|往右|往左)/g
const TRANSITION_VALUE_RE = /(?:拔了出来|拔出来|拔掉了|被拔掉|被拔出|脱了出来|脱出来|脱出)/
const REMOVAL_VALUE_RE = /(?:取了出来|取出来|取走了|被取走|拿走|收走了|被收走|撬走了|抽走了)/
const GONE_VALUE_RE = /(?:离开了|消失了|不见了)/

function cleanLoc(raw) {
  let s = trimStr(raw)
  const stop = /^(?:他|她|它|我|你|看见|看到|发现|盯着|看着|摸着|摸|拿|把|将|在|向|朝|往|的|了|着|又|也|就|还|已|已经|只剩|还剩|剩下|还有|只有|剩|有|那|这|一|根|枚|块|张|个)/
  let guard = 0
  while (guard < 4 && stop.test(s)) {
    const next = s.replace(stop, '')
    if (!next || next === s) break
    s = next
    guard += 1
  }
  return s
}

/**
 * 确定性抽取事实**候选**（不写库、不判定正典；调用方必须再走 normalizeLedgerEntries 核验证据）。
 * 支持：数量+量词、名词+数量词（「怀表一只」）、位置枚举（A、B、C各一根）、名称字数、称法别名、规则触发→效果、
 * 位置状态转移（"X那根Y从土里脱了出来"）、笔锋方向、钟点状态（「停在十一点四十七分」→state:time）、
 * 完整度减半（「半枚店号」→completeness 0.5）、持有者（holder）、位置（location）。
 * @param {Array<{chapter_id?:number,id?:number,text?:string}>} chapters
 * @param {{ now?: string }} [opts]
 * @returns {{ candidates: object[], stats: object }}
 */
export function extractLedgerCandidates(chapters, { now } = {}) {
  if (!Array.isArray(chapters)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'chapters 必须是数组', { reason: 'CHAPTERS_NOT_ARRAY' })
  }
  const at = nowOr(now)
  const candidates = []
  const seen = new Set()
  const patterns = {
    quantity: 0, name_chars: 0, naming_alias: 0, rule_effect: 0, position_transition: 0, position_enum: 0, direction: 0,
    noun_quantity: 0, time_state: 0, completeness: 0, holder: 0, location: 0,
  }

  const emit = (pattern, chapterId, spans, spanIndex, fields) => {
    const quoteInfo = uniqueQuoteAt(spans.src, spans.list, spanIndex)
    const entry = makeEntry({ ...fields, chapterId, quoteInfo, now: at })
    if (!entry.subject || !entry.attribute || !isJsonValue(entry.value)) return
    const key = `${entry.id}|${entry.chapter_id}|${entry.evidence.quote}|${canonicalValue(entry.value)}`
    if (seen.has(key)) return
    seen.add(key)
    patterns[pattern] += 1
    candidates.push(entry)
  }

  let chapterCount = 0
  for (const ch of chapters) {
    if (!ch || typeof ch !== 'object') continue
    const chapterId = toChapterId(ch.chapter_id !== undefined ? ch.chapter_id : ch.id)
    const src = typeof ch.text === 'string' ? ch.text : ''
    if (!Number.isSafeInteger(chapterId) || chapterId < 0 || !src) continue
    chapterCount += 1
    const list = sentenceSpans(src)
    const spans = { src, list }
    let lastSubject = ''
    let lastItemMention = ''
    let lastTimeSubject = ''

    for (let i = 0; i < list.length; i += 1) {
      const sentence = list[i].text
      // 本句提到的第一个通用物件名词：给持有者/位置模式做主语归属（不污染既有 lastSubject）。
      {
        ITEM_NOUN_RE.lastIndex = 0
        const mention = ITEM_NOUN_RE.exec(sentence)
        if (mention) lastItemMention = mention[0]
      }
      // 钟点主语只认「表/钟/指针/暗号」等明确时间载体，不拿任意物件名词兜底（否则「写下时间」会被误抽）。
      const explicitTimeSubject = timeSubjectOf(sentence)
      if (explicitTimeSubject) lastTimeSubject = explicitTimeSubject

      // ① 数量 + 量词（序数「第三根」不是数量断言；「三个字」交给名称字数）
      {
        const re = new RegExp(QTY_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const idx = m.index
          if (idx > 0 && sentence[idx - 1] === '第') continue
          const rest = sentence.slice(idx + m[0].length)
          const subject = leadingSubject(rest)
          if (!subject || subject.length < 2) continue
          const value = parseNumber(m[1])
          if (value === null) continue
          lastSubject = subject
          // 「半枚店号」「半块玉牌」是“完整度”断言（0.5），不是数量 0.5：与「只剩一半」同键才能对上。
          if (m[1] === '半') emit('quantity', chapterId, spans, i, { kind: 'item', subject, attribute: 'completeness', value })
          else emit('quantity', chapterId, spans, i, { kind: 'item', subject, attribute: 'count', value })
        }
      }

      // ② 位置枚举：A、B、C 各一根
      {
        const re = new RegExp(ENUM_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const subject = lastSubject || leadingSubject(sentence.slice(m.index + m[0].length))
          if (!subject) continue
          const locs = [cleanLoc(m[1]), cleanLoc(m[2]), cleanLoc(m[3])].filter(Boolean)
          const each = parseNumber(m[4])
          if (locs.length < 2) continue
          lastSubject = subject
          emit('position_enum', chapterId, spans, i, { kind: 'item', subject, attribute: 'positions', value: locs })
          if (each === 1) {
            for (const loc of locs) {
              emit('position_enum', chapterId, spans, i, { kind: 'item', subject, attribute: `position:${loc}`, value: '原位' })
            }
          }
        }
      }

      // ③ 名称字数："丑时铜印背面錾着三个字"（排除「第四个字」序数）
      {
        const re = new RegExp(NAME_CHARS_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const idx = m.index
          if (!NAME_CHARS_CONTEXT_RE.test(sentence)) continue
          if (idx > 0 && (sentence[idx - 1] === '第' || /第\s*$/.test(sentence.slice(Math.max(0, idx - 2), idx)))) continue
          const value = parseNumber(m[1])
          if (value === null) continue
          const subject = objectMentionIn(sentence, idx) || lastSubject
          if (!subject) continue
          lastSubject = subject
          emit('name_chars', chapterId, spans, i, { kind: 'item', subject, attribute: 'name_char_count', value })
        }
      }

      // ④ 称法别名："这枚丑时铜印，他们都叫它‘丑时印’"
      {
        const re = new RegExp(ALIAS_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const alias = trimStr(m[1]).replace(/[」”"'’]$/g, '')
          if (!alias || alias.length > 12) continue
          const before = sentence.slice(0, m.index)
          const subject = objectMentionIn(before) || lastSubject
          if (!subject || alias === subject) continue
          emit('naming_alias', chapterId, spans, i, { kind: 'naming', subject, attribute: 'alias', value: alias })
        }
      }

      // ⑤ 规则触发 → 效果："我敲三下，规矩正一正，冻土退半尺"
      {
        const re = new RegExp(TRIGGER_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const verb = m[1]
          const middle = trimStr(m[3] || '')
          const token = m[4]
          const subject = `${verb}${middle}${token}`
          if (!subject) continue
          let rest = sentence.slice(m.index + m[0].length)
          rest = rest.replace(/^[，,：:；;\s]+/, '').replace(/[。！？!?；;，,\s]+$/, '').trim()
          // 「按了一次表冠，没响」里“表冠”是动作对象、不是效果；取首个逗号后的效果分句，
          // 否则它与「按了一次，没响」会被记成两条不同 effect 并被误判成规则冲突。
          const firstComma = rest.search(/[，,]/)
          if (firstComma > 0 && firstComma <= 8) {
            const after = rest.slice(firstComma + 1).trim()
            if (after) rest = after
          }
          if (!rest) continue
          // “敲了两下，压着声”里的“压着声”是动作方式，不是敲击造成的效果；避免抽成规则后误判。
          if (/^[压放低轻沉小大]着?声$/.test(rest)) continue
          const hasEffectWord = [...rest].some((c) => EFFECT_LEXICON.includes(c))
          const hasCausal = CAUSAL_MARKER_RE.test(rest)
          if (!hasEffectWord && !hasCausal) continue
          // 排除"敲门三下，屋里没人应"这类没有效果陈述的句子：效果词必须出现在后半句。
          emit('rule_effect', chapterId, spans, i, { kind: 'rule', subject, attribute: 'effect', value: rest.slice(0, 120) })
        }
      }

      // ⑥ 位置状态转移："顶梁那根铁楔从土里脱了出来，底部那根也被拔掉了"
      if (TRANSITION_COMPLETED_RE.test(sentence) && !TRANSITION_NEGATED_RE.test(sentence)) {
        const re = new RegExp(LOC_MEASURE_RE.source, 'g')
        let m
        let matched = false
        while ((m = re.exec(sentence))) {
          const loc = cleanLoc(m[1])
          if (!loc || loc.length > 4) continue
          // 转移动词必须落在这一个"位置+指示量词"所在的逗号分句里，且分句不是"还钉在原处"这类静态断言：
          // 否则同一句前半段写了"拔掉"、后半段写"只剩侧面那根还钉在原处"会被错记成侧面也被拔掉。
          const clause = sentence.slice(m.index).split(/[，。！？；,;!?]/)[0]
          if (!TRANSITION_COMPLETED_RE.test(clause)) continue
          if (/还|仍|钉在|嵌在|留在|在原处|原位/.test(clause)) continue
          const subject = leadingSubject(m[3] || '') || lastSubject
          if (!subject) continue
          const value = TRANSITION_VALUE_RE.test(clause) ? '已拔除'
            : REMOVAL_VALUE_RE.test(clause) ? '已取走'
              : GONE_VALUE_RE.test(clause) ? '不在' : '已拔除'
          lastSubject = subject
          matched = true
          emit('position_transition', chapterId, spans, i, { kind: 'item', subject, attribute: `position:${loc}`, value })
        }
        if (!matched) { /* 句中有转移动词但没有"位置+指示量词+物件"结构：交给语义复核 */ }
      }

      // ⑦ 笔锋方向（同一句只认唯一方向；多方向并存不猜）
      if (BRUSH_CONTEXT_RE.test(sentence)) {
        const dirs = directionsIn(sentence)
        if (dirs.length === 1) {
          const subject = objectMentionIn(sentence) || lastSubject
          if (subject) {
            emit('direction', chapterId, spans, i, { kind: 'item', subject, attribute: 'brush_direction', value: dirs[0] })
          }
        }
      }

      // ⑧ 名词 + 数量词：「怀表一只」「票据一张」，序数/「三个字」不算
      {
        const re = new RegExp(QTY_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const idx = m.index
          if (idx > 0 && sentence[idx - 1] === '第') continue
          const noun = itemNounEndingAt(sentence, idx)
          if (!noun) continue
          // 「印三个字」是名称字数，不是数量；「一个接一个 / 一个又一个」是递进说法，不是数量
          if (m[2] === '个' && /^[字接又]/.test(sentence.slice(idx + m[0].length, idx + m[0].length + 1))) continue
          const value = parseNumber(m[1])
          if (value === null) continue
          lastSubject = noun
          lastItemMention = noun
          if (m[1] === '半') emit('noun_quantity', chapterId, spans, i, { kind: 'item', subject: noun, attribute: 'completeness', value })
          else emit('noun_quantity', chapterId, spans, i, { kind: 'item', subject: noun, attribute: 'count', value })
        }
      }

      // ⑨ 钟点状态：「指针停在十一点四十七分」「暗号一栏写着“十一点四十七分”」
      {
        const re = new RegExp(TIME_ASSERT_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const value = parseClockTime(m[1])
          if (!value) continue
          const subject = explicitTimeSubject || lastTimeSubject
          if (!subject) continue
          lastTimeSubject = subject
          // state:time 属可变状态（表可以被重新上弦/校准），跨章改值只 supersede，不报误冲突。
          emit('time_state', chapterId, spans, i, { kind: 'item', subject, attribute: 'state:time', value })
        }
      }

      // ⑩ 完整度减半：「店号只剩了一半」「磨掉了店号的一半」「内盖半枚店号」
      {
        ITEM_NOUN_RE.lastIndex = 0
        let m
        while ((m = ITEM_NOUN_RE.exec(sentence))) {
          const noun = m[0]
          const after = sentence.slice(m.index + noun.length, m.index + noun.length + 12)
          const halfAfter = /^(?:只|仅|也)?(?:剩|留)(?:下|了|着)*(?:一半|半)/.test(after) || /^的?(?:一半|半)/.test(after)
          if (!halfAfter) continue
          lastItemMention = noun
          emit('completeness', chapterId, spans, i, { kind: 'item', subject: noun, attribute: 'completeness', value: 0.5 })
        }
      }

      // ⑪ 持有者：「怀表后来流到了那个男人手上」「信在师父手里」
      {
        ITEM_NOUN_RE.lastIndex = 0
        let m
        while ((m = ITEM_NOUN_RE.exec(sentence))) {
          const noun = m[0]
          const after = sentence.slice(m.index + noun.length, m.index + noun.length + 24)
          const hm = /^(?:(?:后来|又|已经|早已|最终|都|也|就|还)\s*)*(?:在|落(?:在|到)|流(?:在|到)|交(?:到|给)|转(?:到|给)|给|归)([\u4e00-\u9fa5]{1,6}?)(?:手里|手上|手中)/.exec(after)
          if (!hm) continue
          const holder = cleanSubject(hm[1]).replace(/^(?:那个|这个|那位|这位|今晚|现在|了|的|给)+/, '')
          if (!holder || holder.length > 4) continue
          lastItemMention = noun
          emit('holder', chapterId, spans, i, { kind: 'item', subject: noun, attribute: 'holder', value: holder })
        }
      }

      // ⑫ 位置状态：「怀表放在柜台玻璃板底下」
      {
        ITEM_NOUN_RE.lastIndex = 0
        let m
        while ((m = ITEM_NOUN_RE.exec(sentence))) {
          const noun = m[0]
          const after = sentence.slice(m.index + noun.length, m.index + noun.length + 24)
          const lm = /^(?:(?:被|正|就|还|又|也)?)(?:放在|压在|藏在|收在|搁在|留在|挂在)([\u4e00-\u9fa5]{1,8}?)(?:底下|下面|里面|里|中|上|下|内|外|旁)/.exec(after)
          if (!lm) continue
          lastItemMention = noun
          emit('location', chapterId, spans, i, { kind: 'item', subject: noun, attribute: 'location', value: lm[1] })
        }
      }
    }
  }

  return {
    candidates,
    stats: {
      chapters: chapterCount,
      candidates: candidates.length,
      patterns,
    },
  }
}

// ── 证据核验/规范化 ───────────────────────────────────────────────────────────
/**
 * 证据必须唯一命中正文：不唯一（>1 次）/缺失（0 次）/无正文 → 保留条目但置 pending_author，
 * 由作者确认；形状非法才进 dropped（不静默吞掉：诊断对象里带原因与原始条目）。
 * @param {object[]} entries
 * @param {{ chapters?: Array<{chapter_id?:number,id?:number,text?:string}>, now?: string }} [opts]
 * @returns {{ entries: object[], dropped: object[], pending: object[], stats: object }}
 */
export function normalizeLedgerEntries(entries, { chapters = [], now } = {}) {
  if (!Array.isArray(entries)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'entries 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  if (!Array.isArray(chapters)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'chapters 必须是数组', { reason: 'CHAPTERS_NOT_ARRAY' })
  }
  const at = nowOr(now)
  const chapterText = new Map()
  for (const ch of chapters) {
    if (!ch || typeof ch !== 'object') continue
    const id = toChapterId(ch.chapter_id !== undefined ? ch.chapter_id : ch.id)
    if (!Number.isSafeInteger(id) || id < 0) continue
    if (typeof ch.text === 'string' && !chapterText.has(id)) chapterText.set(id, ch.text)
  }

  const out = []
  const dropped = []
  const pending = []

  entries.forEach((raw, index) => {
    const drop = (code, reason) => dropped.push({ index, code, reason, entry: raw })
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return drop('INVALID_ENTRY', '条目必须是对象')
    const kind = trimStr(raw.kind)
    if (!FACT_LEDGER_KINDS.includes(kind)) return drop('UNKNOWN_KIND', `未知 kind：${kind || '(空)'}`)
    const subject = trimStr(raw.subject)
    const attribute = trimStr(raw.attribute)
    if (!subject || !attribute) return drop('MISSING_FIELD', 'subject 与 attribute 必填')
    const statusRaw = raw.status === undefined || raw.status === null || raw.status === '' ? 'effective' : trimStr(raw.status)
    if (!FACT_LEDGER_STATUSES.includes(statusRaw)) return drop('INVALID_STATUS', `未知 status：${statusRaw}`)
    if (!isJsonValue(raw.value)) return drop('INVALID_VALUE', 'value 必须是纯 JSON 值（不能是 null/undefined）')
    const chapterId = toChapterId(raw.chapter_id)
    if (!Number.isSafeInteger(chapterId) || chapterId < 0) return drop('INVALID_CHAPTER', 'chapter_id 必须是非负整数')
    const ev = raw.evidence && typeof raw.evidence === 'object' && !Array.isArray(raw.evidence) ? raw.evidence : null
    const quote = trimStr(ev?.quote)
    if (!quote) return drop('EVIDENCE_REQUIRED', 'evidence.quote 必填')
    const entryId = trimStr(raw.id) || factEntryId(kind, subject, attribute)
    const updatedAt = trimStr(raw.updated_at) || at
    const offsetIn = Number.isFinite(Number(ev?.offset)) ? Math.max(0, Math.trunc(Number(ev.offset))) : 0

    let finalStatus = statusRaw
    let finalOffset = offsetIn
    const body = chapterText.get(chapterId)

    // superseded 是历史行（不参与生效/注入）；只要形状合规就保留原状态与 offset，不因正文缺失改写历史。
    if (statusRaw !== 'superseded') {
      if (typeof body !== 'string') {
        if (statusRaw === 'effective') {
          finalStatus = 'pending_author'
          pending.push({ index, code: 'CHAPTER_TEXT_MISSING', reason: `第 ${chapterId} 章正文缺失：无法核验证据` })
        }
      } else {
        const occurrences = countOccurrences(body, quote)
        if (occurrences === 0) {
          if (statusRaw === 'effective') {
            finalStatus = 'pending_author'
            pending.push({ index, code: 'EVIDENCE_NOT_FOUND', reason: `证据「${quote.slice(0, 24)}」不在第 ${chapterId} 章正文里` })
          }
        } else if (occurrences > 1) {
          finalOffset = body.indexOf(quote)
          if (statusRaw === 'effective') {
            finalStatus = 'pending_author'
            pending.push({ index, code: 'EVIDENCE_AMBIGUOUS', reason: `证据「${quote.slice(0, 24)}」在第 ${chapterId} 章出现 ${occurrences} 处：无法唯一定位` })
          }
        } else {
          finalOffset = body.indexOf(quote)
        }
      }
    }

    out.push({
      id: entryId,
      kind,
      subject,
      attribute,
      value: cloneJson(raw.value),
      chapter_id: chapterId,
      evidence: { quote, offset: finalOffset },
      status: finalStatus,
      updated_at: updatedAt,
    })
  })

  const stats = {
    input: entries.length,
    effective: out.filter((e) => e.status === 'effective').length,
    pending_author: out.filter((e) => e.status === 'pending_author').length,
    superseded: out.filter((e) => e.status === 'superseded').length,
    dropped: dropped.length,
  }
  return { entries: out, dropped, pending, stats }
}

// ── 别名/规范化辅助 ───────────────────────────────────────────────────────────
function buildAliasMap(entries) {
  const map = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.kind !== 'naming' || entry.status !== 'effective') continue
    if (entry.attribute === 'alias') {
      const alias = trimStr(entry.value)
      const canonical = trimStr(entry.subject)
      if (alias && canonical && alias !== canonical && !map.has(alias) && isPlausibleAliasName(alias)) map.set(alias, canonical)
    }
  }
  return map
}

const canonicalSubjectOf = (kind, subject, aliasMap) => (kind === 'naming' ? subject : (aliasMap.get(subject) || subject))

function canonicalizeEntry(entry, aliasMap) {
  const kind = trimStr(entry.kind)
  const subject = canonicalSubjectOf(kind, trimStr(entry.subject), aliasMap)
  return {
    id: factEntryId(kind, subject, trimStr(entry.attribute)),
    kind,
    subject,
    attribute: trimStr(entry.attribute),
    value: cloneJson(entry.value),
    chapter_id: Number(entry.chapter_id) || 0,
    evidence: {
      quote: trimStr(entry.evidence?.quote),
      offset: Math.max(0, Number(entry.evidence?.offset) || 0),
    },
    status: entry.status,
    updated_at: trimStr(entry.updated_at),
  }
}

function entryForKey(entry) {
  return `${entry.kind}\u0000${entry.subject}\u0000${entry.attribute}`
}

function snapshotEntry(entry) {
  return {
    id: entry.id,
    value: cloneJson(entry.value),
    chapter_id: Number(entry.chapter_id) || 0,
    evidence: { quote: trimStr(entry.evidence?.quote), offset: Number(entry.evidence?.offset) || 0 },
    status: entry.status,
  }
}

/** 可变属性（新章取代旧章，旧值保留为 superseded）；其余一律不可变（冲突→pending_author，不静默覆盖）。 */
function isMutableAttribute(kind, attribute) {
  if (kind === 'item') {
    return attribute === 'holder' || attribute === 'position' || attribute === 'location' || attribute === 'state'
      || attribute.startsWith('position:') || attribute.startsWith('state:') || attribute.startsWith('location:')
  }
  if (kind === 'space') return attribute === 'topology' || attribute === 'connection' || attribute === 'location'
  if (kind === 'promise') return attribute === 'status'
  return false
}

function conflictTypeFor(kind) {
  if (kind === 'rule') return 'rule_conflict'
  if (kind === 'naming') return 'naming_conflict'
  return 'value_changed'
}

// ── 差异（只作线索，不选正典）────────────────────────────────────────────────
/**
 * 对比前后两份账本：同实体不同值/位置/数量/归属/称法 → 冲突列表。
 * 不替作者选正典：每条冲突同时给出 previous 与 next（含双方证据），调用方只把它当线索/修复依据。
 */
export function diffLedger(prev = [], next = []) {
  if (!Array.isArray(prev) || !Array.isArray(next)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'prev/next 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  const aliasMap = buildAliasMap([...prev, ...next])
  const indexEffective = (list) => {
    const map = new Map()
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const entry = canonicalizeEntry(raw, aliasMap)
      if (entry.status !== 'effective') continue
      map.set(entryForKey(entry), entry)
    }
    return map
  }
  const indexPending = (list) => {
    const map = new Map()
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const entry = canonicalizeEntry(raw, aliasMap)
      if (entry.status !== 'pending_author') continue
      const key = entryForKey(entry)
      if (!map.has(key)) map.set(key, entry)
    }
    return map
  }
  const prevMap = indexEffective(prev)
  const nextMap = indexEffective(next)
  const nextPending = indexPending(next)
  const conflicts = []
  const added = []
  let unchanged = 0

  for (const [key, nextEntry] of nextMap) {
    const prevEntry = prevMap.get(key)
    if (!prevEntry) {
      added.push({ key, kind: nextEntry.kind, subject: nextEntry.subject, attribute: nextEntry.attribute, value: cloneJson(nextEntry.value), chapter_id: nextEntry.chapter_id })
      continue
    }
    if (sameValue(prevEntry.value, nextEntry.value)) {
      unchanged += 1
      continue
    }
    conflicts.push({
      code: FACT_LEDGER_CONFLICT_CODE,
      type: conflictTypeFor(nextEntry.kind),
      kind: nextEntry.kind,
      subject: nextEntry.subject,
      attribute: nextEntry.attribute,
      previous: snapshotEntry(prevEntry),
      next: snapshotEntry(nextEntry),
      requires_author: true,
      message: `「${nextEntry.subject}·${nextEntry.attribute}」前后不一致：${JSON.stringify(prevEntry.value)} → ${JSON.stringify(nextEntry.value)}（只作线索，不替作者选正典）`,
    })
  }
  for (const [key, pendingEntry] of nextPending) {
    const prevEntry = prevMap.get(key)
    if (!prevEntry) continue
    if (sameValue(prevEntry.value, pendingEntry.value)) continue
    if (conflicts.some((c) => c.subject === pendingEntry.subject && c.attribute === pendingEntry.attribute && c.type === conflictTypeFor(pendingEntry.kind))) continue
    conflicts.push({
      code: FACT_LEDGER_CONFLICT_CODE,
      type: 'pending_change',
      kind: pendingEntry.kind,
      subject: pendingEntry.subject,
      attribute: pendingEntry.attribute,
      previous: snapshotEntry(prevEntry),
      next: snapshotEntry(pendingEntry),
      requires_author: true,
      message: `「${pendingEntry.subject}·${pendingEntry.attribute}」的新值仍在待作者确认（pending_author）：${JSON.stringify(prevEntry.value)} → ${JSON.stringify(pendingEntry.value)}`,
    })
  }
  // 同一别名在前后账本里指向不同正名 → 称法冲突
  const aliasPairs = (list) => {
    const map = new Map()
    for (const raw of list) {
      if (!raw || raw.kind !== 'naming' || raw.status !== 'effective' || raw.attribute !== 'alias') continue
      const alias = trimStr(raw.value)
      const canonical = trimStr(raw.subject)
      if (alias && canonical) map.set(alias, canonical)
    }
    return map
  }
  const prevAlias = aliasPairs(prev)
  const nextAlias = aliasPairs(next)
  for (const [alias, canonical] of nextAlias) {
    if (prevAlias.has(alias) && prevAlias.get(alias) !== canonical) {
      conflicts.push({
        code: FACT_LEDGER_CONFLICT_CODE,
        type: 'naming_conflict',
        kind: 'naming',
        subject: alias,
        attribute: 'alias',
        previous: { value: prevAlias.get(alias), chapter_id: 0, evidence: { quote: '', offset: 0 }, status: 'effective' },
        next: { value: canonical, chapter_id: 0, evidence: { quote: '', offset: 0 }, status: 'effective' },
        requires_author: true,
        message: `别名「${alias}」前后指向不同正名：${prevAlias.get(alias)} → ${canonical}`,
      })
    }
  }
  const removed = []
  for (const [key, prevEntry] of prevMap) {
    if (!nextMap.has(key)) {
      removed.push({ key, kind: prevEntry.kind, subject: prevEntry.subject, attribute: prevEntry.attribute, value: cloneJson(prevEntry.value), chapter_id: prevEntry.chapter_id })
    }
  }
  return {
    ok: conflicts.length === 0,
    conflicts,
    added,
    removed,
    unchanged,
    stats: { prev: prevMap.size, next: nextMap.size, conflicts: conflicts.length, added: added.length, removed: removed.length, unchanged },
  }
}

// ── 合并（状态迁移 vs 冲突，不静默覆盖）─────────────────────────────────────
/**
 * 合并两份账本（prev 为基础、next 为本章新事实）：
 *   · 同键同值去重（effective 与 pending_author 都按「实体键 + canonicalValue」去重，
 *     重复合并同一候选不会多出一条 pending，重试 digest 稳定）；
 *   · 可变状态（位置/持有者/状态/承诺状态/空间拓扑）：跨章新值取代旧值，旧值改 status='superseded' 保留；
 *   · 不可变事实（数量/字数/方向/规则效果/称法/未知属性）或同章互斥值：旧 effective 保持，
 *     新条目强制 status='pending_author' 并记冲突（规则冲突 type='rule_conflict'），绝不静默覆盖。
 * 不改入参；别名（effective naming.alias）归一后合并为同一实体。
 */
export function mergeLedger(prev = [], next = [], { now } = {}) {
  if (!Array.isArray(prev) || !Array.isArray(next)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'prev/next 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  const aliasMap = buildAliasMap([...prev, ...next])
  const result = []
  const byKey = new Map()
  const pendingSeen = new Map() // 账本存储身份（id+章+引文+值）→ result 下标：pending_author 同键同值只保留一条
  const supersededSeen = new Set() // superseded 是同值历史行：同身份重复合并只保留一条
  const conflicts = []
  const supersededList = []
  const forcedPending = []
  let duplicates = 0

  // 与 fact-ledger-store 的唯一键同口径（status 在存储层也参与唯一键，但 pending/effective
  // 同值同引文仍按这里先归并：不产生同一语义的重复行，也不让后写覆盖前写）。
  const storageIdentity = (entry, status) => `${entry.id}\u0000${Number(entry.chapter_id) || 0}\u0000${trimStr(entry.evidence?.quote)}\u0000${canonicalValue(entry.value)}\u0000${status}`

  const consume = (raw) => {
    if (!raw || typeof raw !== 'object') return
    const entry = canonicalizeEntry(raw, aliasMap)
    if (!isJsonValue(entry.value)) return
    if (!entry.updated_at) entry.updated_at = nowOr(now)
    if (entry.status === 'superseded') {
      const sid = storageIdentity(entry, 'superseded')
      if (supersededSeen.has(sid)) { duplicates += 1; return }
      supersededSeen.add(sid)
      result.push(entry)
      return
    }
    const key = entryForKey(entry)
    const activeIdx = byKey.get(key)
    if (activeIdx === undefined) {
      if (entry.status === 'pending_author') {
        const pid = storageIdentity(entry, 'pending_author')
        if (pendingSeen.has(pid)) { duplicates += 1; return }
        pendingSeen.set(pid, result.length)
        result.push(entry)
        return
      }
      // 已有同键同值的 pending_author 时，新的 effective（证据重新唯一命中）把它升级为
      // effective，而不是再插入一条同身份行（否则唯一键冲突或同一事实两行并存）。
      const pid = storageIdentity(entry, 'pending_author')
      if (pendingSeen.has(pid)) {
        const idx = pendingSeen.get(pid)
        pendingSeen.delete(pid)
        result[idx] = { ...result[idx], status: 'effective' }
        byKey.set(key, idx)
        return
      }
      result.push(entry)
      byKey.set(key, result.length - 1)
      return
    }
    const active = result[activeIdx]
    if (sameValue(active.value, entry.value)) {
      duplicates += 1
      return
    }
    if (entry.status === 'pending_author') {
      const pid = storageIdentity(entry, 'pending_author')
      if (pendingSeen.has(pid)) { duplicates += 1; return }
      pendingSeen.set(pid, result.length)
      result.push(entry)
      conflicts.push({
        code: FACT_LEDGER_CONFLICT_CODE,
        type: 'pending_change',
        kind: entry.kind,
        subject: entry.subject,
        attribute: entry.attribute,
        previous: snapshotEntry(active),
        next: snapshotEntry(entry),
        requires_author: true,
        message: `「${entry.subject}·${entry.attribute}」保留待作者确认的新值，不覆盖当前生效值`,
      })
      return
    }
    const mutable = isMutableAttribute(entry.kind, entry.attribute)
    const sameChapter = Number(active.chapter_id) === Number(entry.chapter_id)
    if (mutable && !sameChapter) {
      result[activeIdx] = { ...active, status: 'superseded' }
      supersededSeen.add(storageIdentity(active, 'superseded'))
      result.push(entry)
      byKey.set(key, result.length - 1)
      supersededList.push({
        entry_id: entry.id,
        kind: entry.kind,
        subject: entry.subject,
        attribute: entry.attribute,
        previous: snapshotEntry(active),
        next: snapshotEntry(entry),
      })
      return
    }
    // 不可变事实冲突，或同章出现互斥值：新条目强制 pending_author（同键同值已存在则不重复加）
    entry.status = 'pending_author'
    const pid = storageIdentity(entry, 'pending_author')
    if (pendingSeen.has(pid)) { duplicates += 1; return }
    pendingSeen.set(pid, result.length)
    result.push(entry)
    forcedPending.push(entry)
    conflicts.push({
      code: FACT_LEDGER_CONFLICT_CODE,
      type: sameChapter ? 'value_changed' : conflictTypeFor(entry.kind),
      kind: entry.kind,
      subject: entry.subject,
      attribute: entry.attribute,
      previous: snapshotEntry(active),
      next: snapshotEntry(entry),
      requires_author: true,
      message: `「${entry.subject}·${entry.attribute}」与已生效事实不一致（${JSON.stringify(active.value)} → ${JSON.stringify(entry.value)}）：新值标 pending_author，不静默覆盖；由作者决定正典`,
    })
  }

  for (const raw of prev) consume(raw)
  for (const raw of next) consume(raw)

  const effective = result.filter((e) => e.status === 'effective')
  return {
    entries: result,
    effective,
    conflicts,
    superseded: supersededList,
    pending: forcedPending,
    stats: {
      input: prev.length + next.length,
      merged: result.length,
      effective: effective.length,
      superseded: supersededList.length,
      pending: forcedPending.length,
      conflicts: conflicts.length,
      duplicates,
    },
  }
}

// ── 事实块（硬注入用；≤800–1200 字，绝不超 maxChars）───────────────────────────
const ATTR_LABELS = Object.freeze({
  count: '数量',
  positions: '位置分布',
  position: '位置',
  holder: '持有者',
  state: '状态',
  name_char_count: '字数',
  brush_direction: '笔锋',
  object_type: '类型',
  effect: '效果',
})

function attrLabel(attribute) {
  if (Object.prototype.hasOwnProperty.call(ATTR_LABELS, attribute)) return ATTR_LABELS[attribute]
  if (attribute.startsWith('position:')) return attribute.slice('position:'.length)
  if (attribute.startsWith('state:')) return `状态(${attribute.slice('state:'.length)})`
  return attribute
}

function renderValue(value, limit = 28) {
  let out
  if (value === null || value === undefined) out = ''
  else if (typeof value === 'string') out = value
  else if (typeof value === 'number' || typeof value === 'boolean') out = String(value)
  else if (Array.isArray(value)) out = value.map((v) => (typeof v === 'string' ? v : canonicalValue(v))).join('、')
  else out = canonicalValue(value)
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > limit ? `${out.slice(0, limit - 1)}…` : out
}

function clipLine(line, limit = 140) {
  const s = String(line)
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s
}

function clampMaxChars(maxChars) {
  const n = Number(maxChars)
  if (!Number.isFinite(n) || n <= 0) return FACT_LEDGER_MAX_BLOCK_CHARS
  return Math.min(FACT_LEDGER_MAX_BLOCK_CHARS, Math.max(40, Math.floor(n)))
}

/**
 * 把 effective 条目压成事实块（≤ maxChars；默认/上限 1200，可传 800 等更小预算）。
 * 只含 effective（pending_author/superseded 不注入）；同键取章号最大的当前状态。
 * 无 effective 条目返回 ''。
 */
export function formatFactBlock(entries, { maxChars = FACT_LEDGER_MAX_BLOCK_CHARS, chapterId = null } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const limit = clampMaxChars(maxChars)
  const aliasMap = buildAliasMap(list)
  const hasChapterFilter = chapterId !== null && chapterId !== undefined && Number.isFinite(Number(chapterId))
  const chapterLimit = hasChapterFilter ? Number(chapterId) : null

  const latest = new Map()
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.status !== 'effective') continue
    if (!FACT_LEDGER_KINDS.includes(trimStr(raw.kind))) continue
    if (!trimStr(raw.subject) || !trimStr(raw.attribute)) continue
    const entry = canonicalizeEntry(raw, aliasMap)
    if (chapterLimit !== null && Number(entry.chapter_id) > chapterLimit) continue
    const key = entryForKey(entry)
    const prev = latest.get(key)
    if (!prev || Number(entry.chapter_id) >= Number(prev.chapter_id)) latest.set(key, entry)
  }
  const current = [...latest.values()]
  if (!current.length) return ''

  const byKind = (kind) => current.filter((e) => e.kind === kind)
  const itemLines = []
  {
    const groups = new Map()
    for (const e of byKind('item')) {
      if (!groups.has(e.subject)) groups.set(e.subject, [])
      groups.get(e.subject).push(e)
    }
    const attrOrder = (attr) => {
      if (attr === 'count') return 0
      if (attr === 'positions') return 1
      if (attr === 'position') return 2
      if (attr.startsWith('position:')) return 3
      if (attr === 'holder') return 4
      if (attr === 'state') return 5
      if (attr === 'name_char_count') return 6
      if (attr === 'brush_direction') return 7
      return 8
    }
    for (const subject of [...groups.keys()].sort()) {
      const rows = groups.get(subject).slice().sort((a, b) => (attrOrder(a.attribute) - attrOrder(b.attribute)) || (a.attribute < b.attribute ? -1 : a.attribute > b.attribute ? 1 : 0))
      const pairs = rows.map((e) => `${attrLabel(e.attribute)}=${renderValue(e.value, 24)}`)
      itemLines.push(clipLine(`- ${subject}：${pairs.join('；')}`))
    }
  }

  const ruleLines = byKind('rule')
    .slice()
    .sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0))
    .map((e) => clipLine(`- ${e.subject} → ${renderValue(e.value, 64)}`))

  const namingLines = []
  {
    const map = new Map()
    for (const e of byKind('naming')) {
      let canonical = trimStr(e.subject)
      if (e.attribute === 'canonical') {
        const value = trimStr(e.value)
        if (value) canonical = value
        if (!map.has(canonical)) map.set(canonical, new Set())
      } else if (e.attribute === 'alias') {
        const alias = trimStr(e.value)
        if (!map.has(canonical)) map.set(canonical, new Set())
        if (alias && alias !== canonical) map.get(canonical).add(alias)
      } else if (!map.has(canonical)) {
        map.set(canonical, new Set())
      }
    }
    for (const canonical of [...map.keys()].sort()) {
      const aliases = [...map.get(canonical)].sort()
      namingLines.push(clipLine(`- 正名「${canonical}」；可用别名：${aliases.length ? aliases.join('、') : '无'}`))
    }
  }

  const promiseLines = []
  {
    const map = new Map()
    for (const e of byKind('promise')) {
      if (!map.has(e.subject)) map.set(e.subject, {})
      map.get(e.subject)[e.attribute] = e.value
    }
    for (const subject of [...map.keys()].sort()) {
      const row = map.get(subject)
      const status = trimStr(row.status) || 'open'
      const content = row.content !== undefined ? renderValue(row.content, 56) : ''
      promiseLines.push(clipLine(`- ${subject}：[${status}]${content ? ` ${content}` : ''}`))
    }
  }

  const spaceLines = []
  {
    const groups = new Map()
    for (const e of byKind('space')) {
      if (!groups.has(e.subject)) groups.set(e.subject, [])
      groups.get(e.subject).push(e)
    }
    for (const subject of [...groups.keys()].sort()) {
      const rows = groups.get(subject).slice().sort((a, b) => (a.attribute < b.attribute ? -1 : a.attribute > b.attribute ? 1 : 0))
      const pairs = rows.map((e) => `${attrLabel(e.attribute)}=${renderValue(e.value, 32)}`)
      spaceLines.push(clipLine(`- ${subject}：${pairs.join('；')}`))
    }
  }

  const lines = ['【事实账本（硬约束：不得违背以下已入账事实；与上下文/大纲/记忆冲突时以本账为准）】']
  // 不在这里静默截条数：所有行交给下面的预算裁剪，裁掉多少必须用"另有 N 条已省略"显式说明。
  if (itemLines.length) lines.push(...['■ 物件', ...itemLines])
  if (ruleLines.length) lines.push(...['■ 规则', ...ruleLines])
  if (namingLines.length) lines.push(...['■ 称法', ...namingLines])
  if (promiseLines.length) lines.push(...['■ 承诺', ...promiseLines])
  if (spaceLines.length) lines.push(...['■ 空间', ...spaceLines])

  if (lines.join('\n').length <= limit) return lines.join('\n')

  // 预算不够时：先按"保留省略提示所需空间"回退重算，直到行数与省略数稳定，
  // 保证最终结果 ≤ limit 且一定带「另有 N 条已省略」（极小预算才退化为「…」）。
  let budget = limit
  let prev = null
  let out = ''
  for (let pass = 0; pass < 8; pass += 1) {
    out = ''
    let count = 0
    for (const line of lines) {
      const candidate = out ? `${out}\n${line}` : line
      if (candidate.length <= budget) {
        out = candidate
        count += 1
      } else break
    }
    const omitted = lines.length - count
    const footer = `\n…（另有 ${omitted} 条已省略）`
    if (count === 0 || footer.length > limit) {
      const short = omitted > 0 ? '\n…' : ''
      const fallbackBudget = Math.max(0, limit - short.length)
      let shortOut = ''
      for (const line of lines) {
        const candidate = shortOut ? `${shortOut}\n${line}` : line
        if (candidate.length <= fallbackBudget) shortOut = candidate
        else break
      }
      return shortOut ? shortOut + short : ''
    }
    if (prev && prev.count === count && prev.footer === footer) return out + footer
    prev = { count, footer }
    budget = limit - footer.length
  }
  return out.length <= limit ? out : out.slice(0, limit)
}

// ── 提交前事实核对（确定性部分；语义部分标记需 LLM 复核）──────────────────────
function subjectTokens(subject, aliasMap) {
  const base = trimStr(subject)
  const tokens = new Set()
  if (!base) return tokens
  const canonical = aliasMap.get(base) || base
  tokens.add(canonical)
  tokens.add(base)
  for (const [alias, canon] of aliasMap) {
    if (canon === canonical) tokens.add(alias)
  }
  // 名称后缀启发："丑时铜印" 在正文里常被简称为 "铜印"；仅用于定位同一句的主体。
  if (canonical.length > 2 && /^[\u4e00-\u9fa5]+$/.test(canonical)) tokens.add(canonical.slice(-2))
  if (base.length > 2 && /^[\u4e00-\u9fa5]+$/.test(base)) tokens.add(base.slice(-2))
  return tokens
}

const containsAnyToken = (sentence, tokens) => {
  for (const t of tokens) if (t && sentence.includes(t)) return true
  return false
}

/** 历史别名抽取（裸“叫”句式）会产出“人发毛/住他/埋了一指”这类谓词短语；它们不是名字，不能用于称法冲突。 */
function isPlausibleAliasName(alias) {
  const a = trimStr(alias)
  if (!a || a.length > 10) return false
  if (/^(?:什么|哪|谁|这|那|怎么|哪里|这样|那样)$/.test(a)) return false
  return !/[了得着过把被叫在是有就不没要会能可让给到起下上来的去走压磨摸收堵埋打刮捡束紧遮发毛住他她它]/.test(a)
}

function buildTriggerRegex(subject) {
  const s = trimStr(subject)
  if (!s) return null
  const verbMatch = /^([敲击碰拍扣念按])/.exec(s)
  if (verbMatch) {
    const verb = escapeRegExp(verbMatch[1])
    const rest = escapeRegExp(s.slice(verbMatch[1].length))
    return new RegExp(`${verb}了?${rest}`)
  }
  return new RegExp(escapeRegExp(s))
}

function effectWindowConflict(ledgerValue, windowText) {
  const ledger = trimStr(ledgerValue)
  // 草稿逐字重述账本效果本身不算冲突：先移除账本原文再检测否定/反向词，
  // 否则账本原文里的“没压实”会被当成对“压”的否定，产生确定性误报。
  let window = trimStr(windowText).split(ledger).join('')
  if (!ledger || !window) return null
  const ledgerChars = []
  const ledgerGroups = new Set()
  for (let g = 0; g < EFFECT_SINGLE_GROUPS.length; g += 1) {
    for (const ch of EFFECT_SINGLE_GROUPS[g]) {
      if (ledger.includes(ch) && !ledgerChars.includes(ch)) {
        ledgerChars.push(ch)
        ledgerGroups.add(g)
      }
    }
  }
  if (!ledgerChars.length) return null
  // ① 明确否定账本效果词：不退 / 没有退 / 退不了
  for (const ch of ledgerChars) {
    const negated = new RegExp(`(?:不|没|未|别|并未|没有|不会|不能|不再)[^。！？]{0,3}${escapeRegExp(ch)}|${escapeRegExp(ch)}(?:不了|不动|不开)`).test(window)
    if (negated) return { reason: 'negated', ledgerChars, oppositeHits: [] }
  }
  // ② 出现相反方向的词：只在与账本效果词同句的片段里判断，避免后文动作（如“退后半步”）被误当成效果反转。
  const oppositeHits = []
  for (const part of window.split(/[。！？!?；;\n]+/)) {
    if (!part || !ledgerChars.some((ch) => part.includes(ch))) continue
    for (let g = 0; g < EFFECT_SINGLE_GROUPS.length; g += 1) {
      if (ledgerGroups.has(g)) continue
      for (const ch of EFFECT_SINGLE_GROUPS[g]) {
        if (part.includes(ch) && !oppositeHits.includes(ch)) oppositeHits.push(ch)
      }
    }
  }
  if (oppositeHits.length) return { reason: 'opposite', ledgerChars, oppositeHits }
  return null
}

/**
 * 提交前事实核对（确定性部分）。不修改入参；不调用模型。
 * 冲突统一 code='FACT_LEDGER_CONFLICT'，带草稿逐字 quote/offset + 账本证据；
 * 语义一致性（物件清点/持有/空间拓扑/规则因果的深层推断）由 semantic_review 标记需 LLM 复核。
 * @param {{ text: string, entries?: object[], chapterId?: number, chapterIndex?: number, beforeText?: string|null, now?: string }} input
 */
export function checkFactsAgainstLedger({ text: proseText, entries = [], chapterId = 0, chapterIndex = 0, beforeText = null, now } = {}) {
  if (typeof proseText !== 'string') {
    throw new FactLedgerError('FL_INPUT_INVALID', 'text 必须是字符串', { reason: 'TEXT_REQUIRED' })
  }
  if (!Array.isArray(entries)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'entries 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  const at = nowOr(now)
  const chapterIdNum = Number.isSafeInteger(Number(chapterId)) ? Number(chapterId) : 0
  const src = proseText
  const spans = sentenceSpans(src)
  const aliasEntries = entries.filter((e) => e && typeof e === 'object')
  const aliasMap = buildAliasMap(aliasEntries)
  const effective = aliasEntries
    .filter((e) => e.status === 'effective' && FACT_LEDGER_KINDS.includes(trimStr(e.kind)) && trimStr(e.subject) && trimStr(e.attribute))
    .map((e) => canonicalizeEntry(e, aliasMap))

  const conflicts = []
  const warnings = []
  const hints = []
  const pendingEntries = []
  const pendingSeen = new Set()
  const conflictSeen = new Set()

  const pushConflict = ({ subtype, entry, expected, found, quote, offset, attribute, subject, message }) => {
    const key = `${subtype}|${subject}|${attribute}|${quote}|${JSON.stringify(found)}`
    if (conflictSeen.has(key)) return
    conflictSeen.add(key)
    conflicts.push({
      code: FACT_LEDGER_CONFLICT_CODE,
      subtype,
      severity: 'blocking',
      kind: entry?.kind || '',
      subject,
      attribute,
      expected,
      found,
      quote,
      offset,
      chapter_id: chapterIdNum,
      ledger: entry ? {
        entry_id: entry.id,
        chapter_id: Number(entry.chapter_id) || 0,
        evidence: { quote: trimStr(entry.evidence?.quote), offset: Number(entry.evidence?.offset) || 0 },
        value: cloneJson(entry.value),
      } : null,
      message,
    })
  }

  const pushPending = (entryFields) => {
    const quoteInfo = entryFields.quoteInfo
    const entry = makeEntry({ ...entryFields, chapterId: chapterIdNum, quoteInfo, now: at, status: 'pending_author' })
    const key = `${entry.id}|${canonicalValue(entry.value)}`
    if (pendingSeen.has(key)) return
    pendingSeen.add(key)
    pendingEntries.push(entry)
  }

  for (const entry of effective) {
    const tokens = subjectTokens(entry.subject, aliasMap)
    const attribute = entry.attribute

    // ① 名称字数：name_char_count
    if (entry.kind === 'item' && (attribute === 'name_char_count' || attribute === 'inscription_char_count')) {
      const expectedNum = parseNumber(entry.value)
      if (expectedNum === null) {
        hints.push({ type: 'name_chars_unparsed', subject: entry.subject, value: renderValue(entry.value, 24) })
        continue
      }
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        if (!containsAnyToken(sentence, tokens)) continue
        if (!NAME_CHARS_CONTEXT_RE.test(sentence)) continue
        const re = new RegExp(NAME_CHARS_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const idx = m.index
          if (idx > 0 && (sentence[idx - 1] === '第' || /第\s*$/.test(sentence.slice(Math.max(0, idx - 2), idx)))) continue
          const foundNum = parseNumber(m[1])
          if (foundNum === null || foundNum === expectedNum) continue
          const q = uniqueQuoteAt(src, spans, i)
          pushConflict({
            subtype: 'name_chars',
            entry,
            expected: expectedNum,
            found: foundNum,
            quote: q.quote,
            offset: q.offset,
            attribute,
            subject: entry.subject,
            message: `账本记「${entry.subject}」字数=${expectedNum}，草稿写「${m[0]}」（${foundNum} 字）`,
          })
        }
      }
      continue
    }

    // ② 笔锋/收锋方向：brush_direction
    if (entry.kind === 'item' && attribute === 'brush_direction') {
      const expectedDir = normalizeDirectionValue(entry.value)
      if (!expectedDir) {
        hints.push({ type: 'direction_unparsed', subject: entry.subject, value: renderValue(entry.value, 24) })
        continue
      }
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        if (!containsAnyToken(sentence, tokens)) continue
        if (!BRUSH_CONTEXT_RE.test(sentence)) continue
        const dirs = directionsIn(sentence)
        if (!dirs.length) {
          hints.push({ type: 'brush_direction_missing', subject: entry.subject, quote: sentence })
          continue
        }
        if (dirs.length > 1) {
          hints.push({ type: 'brush_direction_ambiguous', subject: entry.subject, quote: sentence, directions: dirs })
          continue
        }
        const foundDir = dirs[0]
        if (foundDir === expectedDir || (foundDir.length === 1 && expectedDir.startsWith(foundDir))) continue
        if (expectedDir.length === 1 && foundDir.startsWith(expectedDir)) continue
        const q = uniqueQuoteAt(src, spans, i)
        pushConflict({
          subtype: 'direction',
          entry,
          expected: expectedDir,
          found: foundDir,
          quote: q.quote,
          offset: q.offset,
          attribute,
          subject: entry.subject,
          message: `账本记「${entry.subject}」笔锋方向=${expectedDir}，草稿写=${foundDir}`,
        })
      }
      continue
    }

    // ③ 位置状态：position:<loc> 为已拔除/已取走等负状态，草稿仍断言物件在该位置
    if (entry.kind === 'item' && attribute.startsWith('position:')) {
      const state = trimStr(entry.value)
      const negativeStates = ['已拔除', '已拔出', '已取走', '已移除', '拔除', '不在', '空', '已离开', '没有']
      if (!negativeStates.includes(state)) continue
      const loc = attribute.slice('position:'.length)
      if (!loc) continue
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        if (!containsAnyToken(sentence, tokens)) continue
        if (!sentence.includes(loc)) continue
        if (TRANSITION_COMPLETED_RE.test(sentence)) continue // 草稿正在写新的拔出动作：不是矛盾
        if (PRESENCE_NEGATED_RE.test(sentence)) continue
        if (!PRESENCE_RE.test(sentence)) continue
        const q = uniqueQuoteAt(src, spans, i)
        pushConflict({
          subtype: 'position',
          entry,
          expected: state,
          found: `仍在${loc}`,
          quote: q.quote,
          offset: q.offset,
          attribute,
          subject: entry.subject,
          message: `账本记「${entry.subject}」在${loc}=${state}，草稿仍写它在${loc}`,
        })
      }
      continue
    }

    // ④ 数量：count 与草稿「N+量词+物件名」比对（排除序数「第三根」）
    if (entry.kind === 'item' && attribute === 'count') {
      const expectedNum = Number(entry.value)
      if (!Number.isFinite(expectedNum)) continue
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        if (!containsAnyToken(sentence, tokens)) continue
        const re = new RegExp(QTY_RE.source, 'g')
        let m
        while ((m = re.exec(sentence))) {
          const idx = m.index
          if (idx > 0 && sentence[idx - 1] === '第') continue
          const rest = sentence.slice(idx + m[0].length)
          const subject = leadingSubject(rest)
          if (!subject) continue
          if (!containsAnyToken(subject, tokens) && ![...tokens].some((t) => subject.includes(t))) continue
          const foundNum = parseNumber(m[1])
          if (foundNum === null || !Number.isInteger(foundNum) || foundNum === expectedNum) continue
          // 账本 count 是总量口径：只对“总数陈述”比对；局部/持有/单件提及与半枚等分数不作冲突。
          const prefix = sentence.slice(0, idx)
          const atClauseStart = /(^|[。！？；;，,：:\s"“'‘（(【\[])$/.test(prefix)
          const hasTotalMarker = /(?:一共|总共|共计|合计|总数|共有|只剩|仅剩|还剩|剩余|只有|仅有|全都|全部)/.test(prefix.slice(-12))
          if (!atClauseStart && !hasTotalMarker) continue
          const afterSubject = rest.slice(subject.length)
          if (/^\s*(?:嵌|插|卡|钉|压|落|躺|摆|放|立|横|掉|留|藏|挂|别|握|攥|拿|带)/.test(afterSubject)) continue
          const q = uniqueQuoteAt(src, spans, i)
          pushConflict({
            subtype: 'count',
            entry,
            expected: expectedNum,
            found: foundNum,
            quote: q.quote,
            offset: q.offset,
            attribute,
            subject: entry.subject,
            message: `账本记「${entry.subject}」数量=${expectedNum}，草稿写「${m[0]}${subject}」（${foundNum}）`,
          })
        }
      }
      continue
    }

    // ⑤ 规则效果：触发命中后看本句+后两句是否否定/逆转账本效果
    if (entry.kind === 'rule' && attribute === 'effect') {
      const triggerRe = buildTriggerRegex(entry.subject)
      if (!triggerRe) continue
      const ledgerValue = trimStr(entry.value)
      // 历史脏规则（如“压着声”方式状语）不参与方向冲突判定；长度≥4 且非方式短语的真实效果保持原逻辑。
      if (ledgerValue.length <= 3 || /^[压放低轻沉小大]着?声$/.test(ledgerValue)) continue
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        const trigger = triggerRe.exec(sentence)
        if (!trigger) continue
        // 效果窗口从触发词之后开始：触发词之前同句的“说让辰舟……”是叙述，不是规则效果的反向词。
        const afterTrigger = sentence.slice(trigger.index + trigger[0].length)
        const windowText = afterTrigger + spans.slice(i + 1, Math.min(spans.length, i + 3)).map((s) => s.text).join('')
        const hit = effectWindowConflict(ledgerValue, windowText)
        if (!hit) {
          const hasLedgerTerm = EFFECT_ALL_TERMS.some((t) => windowText.includes(t))
          if (!hasLedgerTerm) hints.push({ type: 'rule_effect_unverified', subject: entry.subject, quote: sentence })
          continue
        }
        const q = uniqueQuoteAt(src, spans, i)
        const foundClause = windowText.replace(/\s+/g, ' ').trim().slice(0, 80)
        pushConflict({
          subtype: 'rule_effect',
          entry,
          expected: ledgerValue,
          found: foundClause,
          quote: q.quote,
          offset: q.offset,
          attribute,
          subject: entry.subject,
          message: `账本规则「${entry.subject} → ${renderValue(ledgerValue, 32)}」，草稿出现相反/否定的效果叙述`,
        })
        // 相反新规则只进 pending_author，不直接生效
        pushPending({
          kind: 'rule',
          subject: entry.subject,
          attribute: 'effect',
          value: foundClause,
          quoteInfo: q,
        })
      }
      continue
    }
  }

  // ⑥ 称法：正名 X<类型>，草稿写 X<另一类型>（且非已确认别名）
  {
    const namingMap = new Map()
    for (const entry of effective) {
      if (entry.kind !== 'naming') continue
      if (entry.attribute === 'canonical') {
        const canonical = trimStr(entry.value) || entry.subject
        if (!canonical) continue
        if (!namingMap.has(canonical)) namingMap.set(canonical, new Set())
        if (entry.subject && entry.subject !== canonical) namingMap.get(canonical).add(entry.subject)
      } else if (entry.attribute === 'alias') {
        const canonical = entry.subject
        const alias = trimStr(entry.value)
        if (!canonical || !alias) continue
        if (!isPlausibleAliasName(alias)) continue
        if (!namingMap.has(canonical)) namingMap.set(canonical, new Set())
        if (alias !== canonical) namingMap.get(canonical).add(alias)
      } else if (!namingMap.has(entry.subject)) {
        namingMap.set(entry.subject, new Set())
      }
    }
    const types = [...OBJECT_TYPES].sort((a, b) => b.length - a.length)
    for (const [canonical, aliasSet] of namingMap) {
      const allowed = new Set([canonical, ...aliasSet])
      const type = types.find((t) => canonical.endsWith(t) && canonical.length > t.length)
      if (!type) continue
      const stem = canonical.slice(0, -type.length)
      if (!stem) continue
      for (let i = 0; i < spans.length; i += 1) {
        const sentence = spans[i].text
        for (const other of types) {
          const candidate = `${stem}${other}`
          if (allowed.has(candidate)) continue
          if (candidate === canonical) continue
          if (!sentence.includes(candidate)) continue
          // 候选串若是某个允许名称的一部分（如允许「子时印章」时「子时印」是前缀），不误报
          if ([...allowed].some((name) => name.includes(candidate) && name !== candidate)) continue
          const q = uniqueQuoteAt(src, spans, i)
          const findingEntry = effective.find((e) => e.kind === 'naming' && (e.attribute === 'canonical' || e.attribute === 'alias') && (trimStr(e.value) === canonical || e.subject === canonical))
          pushConflict({
            subtype: 'naming',
            entry: findingEntry || null,
            expected: canonical,
            found: candidate,
            quote: q.quote,
            offset: q.offset,
            attribute: 'canonical',
            subject: canonical,
            message: `账本正名为「${canonical}」，草稿用了「${candidate}」：纸签/印等称法混用（需作者确认或修改）`,
          })
        }
      }
    }
  }

  const numberCheck = typeof beforeText === 'string' ? compareNumbers(beforeText, src) : null

  const semanticKinds = [...new Set(effective.filter((e) => e.kind === 'space' || e.kind === 'promise').map((e) => e.kind))]
  if (semanticKinds.length) {
    hints.push({ type: 'semantic_entries_present', kinds: semanticKinds, note: '空间拓扑/关键承诺需语义复核' })
  }

  const semanticReview = {
    required: true,
    checks: [
      '物件清点/持有状态/位置是否前后一致',
      '空间拓扑（门/走廊/粮道等）与在场人物',
      '规则因果的深层语义（确定性关键词只覆盖显式相反/否定）',
      '称法/别名是否符合作者口径',
    ],
    hints,
  }

  return {
    ok: conflicts.length === 0,
    blocking: conflicts.length > 0,
    code: conflicts.length ? FACT_LEDGER_CONFLICT_CODE : 'OK',
    conflicts,
    warnings,
    pending_entries: pendingEntries,
    semantic_review: semanticReview,
    number_check: numberCheck,
  }
}

export function isEffectiveEntry(entry) {
  return !!entry && entry.status === 'effective'
}

export function effectiveEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter(isEffectiveEntry)
}
