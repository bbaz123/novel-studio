/**
 * 一键成书（OCB）· 共享文本 lint（P0-2，2026-12-22）。
 *
 * 定位：把"机械可检出、但横跨多个使用点"的窄判据集中成一份纯函数，避免漂移：
 *   · `META_NARRATION`     —— 正文叙述里的章节自指/元叙述（如「上一章」「本章」「读者」）；
 *   · `SELF_CONTRADICTION` —— 同一短句里数量与状态自相矛盾（如「半枚完整」）。
 *
 * 使用方：
 *   · engine.mjs `evaluateChapterQuality`（正文质检，minor 可自动修建议项）；
 *   · engine.mjs `validateBlueprintScope`（蓝图数量/状态措辞回看校验，防止蓝图写错被正文照抄）；
 *   · engine.mjs `buildReviewPrompt` / `buildRepairPrompt` 的同义规则文案（只引用概念，不另写判据）。
 *
 * 纪律：
 *   · 纯函数、零依赖、可离线断言；同一文本 → 同一结果；
 *   · **只做高精度窄判据**：宁可不报，也不要把对白/书名语境中的词误报成元叙述；
 *   · 不写任何作品专有名词（共享代码不得出现某部作品的人名/道具名）。
 */

export const OCB_TEXT_LINT_VERSION = '1.0.0'

/** 本模块产出的质量码（与 engine 的 ADVISORY_FIXABLE_CODES 对齐）。 */
export const OCB_LINT_CODES = Object.freeze(['META_NARRATION', 'SELF_CONTRADICTION'])

/**
 * 引号对：引号内是对白/引用/书名，不算"正文叙述"。
 * 书名号单独列出是因为真实作品里会出现《读者》这类刊物名（不是元叙述）。
 */
const QUOTE_PAIRS = Object.freeze({
  '「': '」',
  '『': '』',
  '“': '”',
  '‘': '’',
  '《': '》',
})

/**
 * 把引号内文本替换为等长占位符（保留原始下标，报错时可回查原句）。
 *
 * 为什么不直接 `text.replace(/「.*?」/g, '')`：
 *   · 替换后下标会漂移，issue 引文定位不准；
 *   · 对白可能跨段（未闭合引号），整段删掉会把后面的叙述也一起遮住。
 * 这里逐行维护引号栈：换行时清空栈，未闭合引号只遮到行尾，宁可少遮也不多遮。
 */
export function maskQuotedSpans(text) {
  const src = String(text == null ? '' : text)
  const out = Array.from(src)
  let stack = []
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '\n') {
      stack = []
      continue
    }
    if (ch === '"') {
      if (stack.length === 0) {
        stack.push('"')
        out[i] = '□'
        continue
      }
      if (stack[stack.length - 1] === '"') {
        stack.pop()
        out[i] = '□'
        continue
      }
      // 落在其它引号内部：交给下面的统一遮罩处理。
    }
    if (Object.prototype.hasOwnProperty.call(QUOTE_PAIRS, ch)) {
      stack.push(QUOTE_PAIRS[ch])
      out[i] = '□'
      continue
    }
    if (stack.length > 0) {
      out[i] = '□'
      if (ch === stack[stack.length - 1]) stack.pop()
    }
  }
  return out.join('')
}

/**
 * 章节自指 / 元叙述词表（窄词表、高精度）。
 *
 * 为什么只收这些词：
 *   · 「上一章/下一章/前一章/后一章/本章/上一节/下一节/上一回/下一回/这一章/这一节」
 *     是正文叙述里最典型的章节自指，故事内没有自然用法；
 *   · 「读者/作者」只保留为提示词软约束（observationOnly），不做确定性命中：
 *     故事内语境（书店畅销书作者、读者们排队、杂志作者）正常用法太多，窄排除表无法穷举，
 *     误报还会触发自动付费建议修复；真正元叙述由 AI_REVIEW 语义复核发现。
 *   · `(?<!基)本章` 防止把「基本章法」这类词里的「本章」误当章节自指。
 */
const META_NARRATION_RULES = Object.freeze([
  { term: '上一章', re: /上一章/g, prompt: true },
  { term: '下一章', re: /下一章/g, prompt: true },
  { term: '前一章', re: /前一章/g },
  { term: '后一章', re: /后一章/g },
  { term: '本章', re: /(?<!基)本章/g, prompt: true },
  { term: '上一节', re: /上一节/g, prompt: true },
  { term: '下一节', re: /下一节/g },
  { term: '上一回', re: /上一回/g },
  { term: '下一回', re: /下一回/g },
  { term: '这一章', re: /这一章/g },
  { term: '这一节', re: /这一节/g },
  // 「读者/作者」在故事内语境（书店、杂志、作家、身份等）有大量正常用法，零上下文词表
  // 无法穷举排除；因此只保留在生成/复核提示词的软约束里，不做确定性命中（不进
  // META_NARRATION，也就不会自动触发建议级付费修复）。真正的元叙述由 AI_REVIEW 语义复核发现。
  { term: '读者', re: /读者/g, prompt: true, observationOnly: true },
  { term: '作者', re: /作者/g, prompt: true, observationOnly: true },
])
const META_NARRATION_SPECS = META_NARRATION_RULES

/**
 * 提示词/复核清单里列举的元叙述词（单一来源，P2-1）：生成端硬约束、修复提示词、
 * AI_REVIEW 复核清单都从这两个常量取词，不在各处另抄一份词表。
 * 顺序即展示顺序：上一章/下一章/本章/上一节/读者/作者。
 */
export const META_NARRATION_PROMPT_TERMS = Object.freeze(
  META_NARRATION_RULES.filter((r) => r.prompt === true).map((r) => r.term),
)
export const META_NARRATION_PROMPT_LIST = META_NARRATION_PROMPT_TERMS.join('/')

/** 「半枚完整」类自相矛盾修饰的示例词（lint 判据、修复提示词与复核清单共用同一来源）。 */
export const SELF_CONTRADICTION_EXAMPLE = '半枚完整'

/**
 * 章界承接/反重演的单一来源文案（P2-1）：生成端硬约束（prose/blueprint 提示词）与
 * AI_REVIEW 复核清单都从这三个常量拼句，避免「提示词一套、复核清单另一套」漂移。
 */
export const CHAPTER_BOUNDARY_STATE_DIMENSIONS = '人物位置、动作方向、灯/门开闭、手中物件'
export const CHAPTER_BOUNDARY_ENTRY_RULE = '从上一章结束之后的新时刻/新动作切入'
export const CHAPTER_BOUNDARY_NO_REPLAY = '不得重演上一章已完成的动作'

/**
 * OCB 语义复核清单的「机械/文本类」判据（P2-1 单源化）。
 *
 * 为什么放这里：META_NARRATION / SELF_CONTRADICTION 的判据本来就住在本模块；
 * 校对与章界承接是同一批「正文复核要找什么」的窄口径描述。engine.mjs 的
 * reviewPolicyChecklist() 直接引用本对象，不再在 buildReviewPrompt 里写第二份同义文本。
 * 物件方位/清点自洽来自 ai/editing/rules.mjs 的 scene-logic；状态回归来自
 * ai/writing/policy.mjs 的 diag_state_regression——这两类由引擎从原判据源引用。
 */
export const OCB_REVIEW_CRITERIA = Object.freeze({
  meta_narration: Object.freeze({
    id: 'meta_narration', source: 'ocb-text-lint', code: 'META_NARRATION',
    text: `叙述（对白之外）是否出现「${META_NARRATION_PROMPT_LIST}」等章节自指或元叙述词`,
  }),
  self_contradiction: Object.freeze({
    id: 'self_contradiction', source: 'ocb-text-lint', code: 'SELF_CONTRADICTION',
    text: `是否出现同一短句内自相矛盾的修饰（如「${SELF_CONTRADICTION_EXAMPLE}」），数量与状态必须一致`,
  }),
  proofreading: Object.freeze({
    id: 'proofreading', source: 'ocb-text-lint',
    text: '逐句校对：病句、残字、衍字、错别字、明显搭配不当（引用原文指出，不要重写整段）',
  }),
  chapter_boundary: Object.freeze({
    id: 'chapter_boundary', source: 'ocb-text-lint',
    text: `章界承接：开头与上一章末尾的状态是否一致（${CHAPTER_BOUNDARY_STATE_DIMENSIONS}）`,
  }),
  replay_previous_action: Object.freeze({
    id: 'replay_previous_action', source: 'ocb-text-lint',
    text: '是否重写了上一章已完成的动作或场景（不得重演已完成动作）',
  }),
})

/** 复核清单里 lint 判据的稳定渲染顺序。 */
export const OCB_REVIEW_CRITERIA_ORDER = Object.freeze([
  'meta_narration', 'self_contradiction', 'proofreading', 'chapter_boundary', 'replay_previous_action',
])

/**
 * 数量/状态自相矛盾的窄模式：「半枚完整」「半块完整」。
 *
 * 为什么只认「半 + 量词 + (也/都/仍/还/依然)? + 完整」：
 *   · 只匹配同一短句里直接相连的说法，不跨逗号/句号；
 *   · 「半枚印章是完整的」这类正常表达（完整修饰的是印章整体）不得误报；
 *   · 「另一半完整」不会命中（半前面是「一」，不是量词组合）。
 */
const SELF_CONTRADICTION_SPECS = Object.freeze([
  { label: '半X完整', re: /半(?:枚|块|张|截|个|只|份|片)(?:也|都|仍|还|依然)?完整/g },
])

/** 取命中点周围的短引文（去空白，保留标点；不截断成空串）。 */
function snippetAt(text, index, length, radius = 14) {
  const src = String(text || '')
  const start = Math.max(0, index - radius)
  const end = Math.min(src.length, index + length + radius)
  const head = src.slice(start, index).replace(/\s+/g, ' ')
  const hit = src.slice(index, index + length)
  const tail = src.slice(index + length, end).replace(/\s+/g, ' ')
  return `${head}${hit}${tail}`.trim()
}

/**
 * 找出正文叙述里的元叙述/章节自指命中（引号内对白与书名语境已排除）。
 * @returns {Array<{code:'META_NARRATION', term:string, index:number, quote:string}>}
 */
export function findMetaNarration(text) {
  const src = String(text == null ? '' : text)
  if (!src.trim()) return []
  const masked = maskQuotedSpans(src)
  const hits = []
  for (const spec of META_NARRATION_SPECS) {
    // 观察级词（如 读者/作者）只进提示词，不产生确定性命中：避免误报与自动付费修复。
    if (spec.observationOnly === true) continue
    const re = new RegExp(spec.re.source, 'g')
    for (const m of masked.matchAll(re)) {
      hits.push({
        code: 'META_NARRATION',
        term: spec.term,
        index: m.index,
        quote: snippetAt(src, m.index, m[0].length),
      })
    }
  }
  hits.sort((a, b) => a.index - b.index || b.term.length - a.term.length)
  // 同一区间只留一条（例如极少数命中有重叠时）。
  const out = []
  for (const hit of hits) {
    const prev = out[out.length - 1]
    if (prev && hit.index < prev.index + prev.term.length) continue
    out.push(hit)
  }
  return out
}

/**
 * 找出数量/状态自相矛盾的窄模式命中（引号内对白/引文已排除）。
 * @returns {Array<{code:'SELF_CONTRADICTION', term:string, label:string, index:number, quote:string}>}
 */
export function findSelfContradiction(text) {
  const src = String(text == null ? '' : text)
  if (!src.trim()) return []
  const masked = maskQuotedSpans(src)
  const hits = []
  for (const spec of SELF_CONTRADICTION_SPECS) {
    const re = new RegExp(spec.re.source, 'g')
    for (const m of masked.matchAll(re)) {
      hits.push({
        code: 'SELF_CONTRADICTION',
        term: m[0],
        label: spec.label,
        index: m.index,
        quote: snippetAt(src, m.index, m[0].length),
      })
    }
  }
  hits.sort((a, b) => a.index - b.index)
  return hits
}

/**
 * 一键成书正文质检用的 lint 入口：返回可并入 `evaluateChapterQuality().issues` 的 minor 项。
 * 只产出 minor（建议级、可进建议修复），绝不在这里判阻断。
 */
export function evaluateOcbTextLint(text) {
  const issues = []
  for (const hit of findMetaNarration(text)) {
    issues.push({
      code: 'META_NARRATION',
      severity: 'minor',
      message: `元叙述/章节自指：「${hit.term}」出现在正文叙述中（「${hit.quote}」）：删掉章节自指词，改为故事内表述`,
      quote: hit.quote,
      term: hit.term,
      index: hit.index,
    })
  }
  for (const hit of findSelfContradiction(text)) {
    issues.push({
      code: 'SELF_CONTRADICTION',
      severity: 'minor',
      message: `自相矛盾的修饰：「${hit.term}」在同一短句里数量与状态冲突（「${hit.quote}」）：改成通顺一致的说法`,
      quote: hit.quote,
      term: hit.term,
      index: hit.index,
    })
  }
  issues.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  return issues
}
