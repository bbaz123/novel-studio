#!/usr/bin/env node
/**
 * 一键成书 · 整书一致性审读（book-audit）纯模块（任务书 §B）。
 *
 * 定位：只负责「生成提示词 → 解析模型输出 → 逐字证据核验 → 标准化结果」。
 * 它不调用模型、不读数据库、不写文件、不修改入参、不输出补丁/替换文本/改文指令；
 * 唯一依赖是 `node:crypto`（算 sha256），**不** import engine.mjs / store.mjs（避免环依赖），
 * 调用方（引擎 / service）负责计费、预算、取消、落库与门禁。
 *
 * ── 输入形状 ───────────────────────────────────────────────────────────────
 * chapters: Array<{ chapter_id: number, title: string, text: string }>，按章序排列。
 * 只审本次导出的已提交章节——模块只认传入的 chapters，不补设定、不引用外部章节。
 * 入参只读：内部一律复制成新对象/新字符串，不修改 chapters 及其元素（冻结对象也可调用）。
 * chapter_id 接受有限数字或数值字符串（归一化为数字）；title/text 按原样复制（null/undefined → ''）。
 * 非法 chapters（非数组 / chapter_id 非法 / chapter_id 重复）抛 BookAuditError，
 * code = 'BOOK_AUDIT_INPUT_INVALID'，detail.reason ∈ CHAPTERS_NOT_ARRAY | CHAPTER_ITEM_INVALID |
 * CHAPTER_ID_INVALID | DUPLICATE_CHAPTER_ID。
 *
 * ── 冻结导出 ───────────────────────────────────────────────────────────────
 * 常量：
 *   BOOK_AUDIT_MAX_CHARS = 60000        待审正文总字符上限（各章 text.length 之和，不含提示词固定说明/分隔标记）
 *   BOOK_AUDIT_MAX_FINDINGS = 12        最多 findings 条数（**先校验后截断**：存活数超上限才截前 12）
 *   BOOK_AUDIT_MIN_EVIDENCE = 2 / BOOK_AUDIT_MAX_EVIDENCE = 6   每条 finding 有效证据数区间
 *                                       （原始 evidence >6 时取前 6 条有效证据，不整条剔除；不足 2 条仍剔除）
 *   BOOK_AUDIT_MAX_QUOTE_CHARS = 1000   单条逐字引文（quote）的硬上限；超长证据直接剔除并计数，
 *                                       防止模型把整章原文当成一条“引文”塞进视图/409 详情
 *   BOOK_AUDIT_MIN_QUOTE_CHARS = 8      短于该长度的引文标 weak（保留但不得据此 confirmed 阻断）
 *   BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS = 2  cross_chapter 的 confirmed 至少覆盖的章节数
 *   BOOK_AUDIT_ACTIONS = ['auto_fix','author_decide']；BOOK_AUDIT_SCOPES = ['cross_chapter','intra_chapter']
 *   BOOK_AUDIT_OUTPUT_CHARS_HINT = 3000 提示词要求的整份 JSON 长度建议（与 engine BOOK_AUDIT_MAX_TOKENS=4096
 *                                       及 wizard CALL_SHAPES.book_audit.output=4096 自洽：3000 字≈3300 token）
 *   BOOK_AUDIT_PROMPT_VERSION='ocb-book-audit-v2' / BOOK_AUDIT_SYSTEM_PROMPT
 *   BOOK_AUDIT_SEVERITIES / BOOK_AUDIT_CONFIDENCES / BOOK_AUDIT_VERDICTS / BOOK_AUDIT_ERROR_CODES
 * 函数：
 *   bookAuditContentHash(chapters) → 64 位小写 hex
 *       content_hash = sha256( join('\n', chapters.map(ch => `${chapter_id}:${sha256(ch.text)}`)) )
 *       —— 有序 chapter_id + 各章正文 sha256；标题（title）不参与；改任一章正文 / 换序 / 换 id / 增删章即失效。
 *       sha256(text) 按 UTF-8 编码；chapter_id 先归一化为数字。
 *   prepareBookAudit({ chapters }) → { ok, code, content_hash, chars, max_chars, chapter_count,
 *                                      prompt_version, prompt, prompt_chars }
 *   buildBookAuditPrompt({ chapters }) → 与 prepareBookAudit 完全相同的返回对象（别名，**不**返回裸字符串）。
 *       ★ 超限策略（写死，二选一选定「返回不抛错」）：
 *         chars > BOOK_AUDIT_MAX_CHARS → **不抛错、不截断、不生成提示词**，返回
 *         { ok:false, code:'TOO_LARGE', prompt:'', prompt_chars:0, chars, content_hash, ... }。
 *         chapters 为空 → { ok:false, code:'NO_CHAPTERS', prompt:'', prompt_chars:0, chars:0, ... }。
 *         ok:true 时 code 为 null，prompt 含全部章节原文/题名/chapter_id（按输入章序，不截断）。
 *         调用方只有 ok===true 才可把 prompt 交给模型。
 *   parseBookAuditResponse(rawText, { chapters }) → {
 *       verdict: 'pass' | 'issues',
 *       model_verdict: 'pass' | 'issues', // 模型原始 verdict 归一值（诊断用，不入 audit_hash）
 *       issue_without_findings: boolean,  // 模型说 issues 但没有任何存活 finding（全被剔除/为空）的告警位
 *       summary: string,
 *       findings: Array<{ id, severity, confidence, action, scope, topic, summary, why,
 *                         suggested_action, author_question, options, acceptance, must_keep, do_not_add,
 *                         evidence: Array<{ chapter_id:number, quote:string }>,
 *                         confirmed:boolean, blocking:boolean, weak:boolean }>,
 *       dropped_count: number,            // 整条被剔除的候选 finding 数（全部原始候选校验后的失败数）
 *       dropped_evidence_count: number,   // 被剔除的不合格证据条目数（全部原始候选内）
 *       truncated: boolean,               // 校验后存活 findings 超过 12 条
 *       truncated_count: number,          // 被上限截掉的**有效**发现数（存活数 - 12）
 *       counts: { total, blocker, major, minor, confirmed, hypothesis, blocking },
 *       content_hash: string,             // 输入 chapters 的 bookAuditContentHash
 *       audit_hash: string                // 见 auditHashOf（新 finding 字段一并入哈希，诊断计数不入）
 *     }
 *       · 非法输出（空输出 / 找不到合法 JSON / JSON 非对象 / findings 非数组）**抛错**，
 *         抛 BookAuditError（name='BookAuditError', code='BOOK_AUDIT_RESPONSE_INVALID',
 *         detail.reason ∈ EMPTY_OUTPUT | MALFORMED_JSON | INVALID_SHAPE | INVALID_FINDINGS）。
 *         「非法输出 ≠ 合法的空结果」：调用方必须记为失败，不得当作通过。
 *       · 允许 Markdown 代码围栏与 JSON 前后解释文字；兼容 findings 缺省/null → []。
 *       · 模型给出的多余字段（含 patch/replacement/rewrite/suggested_fix/新 id/假哈希等）全部剥离，
 *         绝不进入返回值；返回对象只有上面列出的字段。
 *   auditHashOf(result) → 64 位小写 hex
 *       payload = { verdict: result.verdict==='issues' ? 'issues' : 'pass',
 *                   summary: string, findings: Array }
 *       audit_hash = sha256(stableStringify(payload))（键递归排序的 JSON，无时间戳、无模型原文本）
 *       —— 只基于标准化后的 verdict/summary/findings；同输入重复解析恒定；
 *          dropped_count / truncated 等诊断计数不参与哈希。
 *   isBlockingFinding(finding) → boolean
 *       === (finding.confidence === 'confirmed' || finding.action === 'author_decide')
 *           && (finding.severity === 'blocker' || finding.severity === 'major')
 *       即 confirmed 的 blocker/major，以及 action='author_decide' 的 blocker/major 都阻断
 *       （F005/F006 式 major+hypothesis 只要标 author_decide 就强制作者表态）；
 *       其余（minor、非 confirmed 且非 author_decide、非法形状）只提示/为 false。
 *
 * ── findings 标准化与剔除规则（全部确定性、写死） ─────────────────────────────
 * 1) 先校验后截断：对**全部** parsed.findings 逐条校验；存活数超过 12 条才截取前 12 条并标
 *    truncated=true、truncated_count=存活数-12；整条被剔除的计入 dropped_count（含第 12 条之后的候选）。
 * 2) 每条候选依次校验：对象形状 → severity → confidence → topic/summary/why → evidence；
 *    任一不通过 → 整条剔除，dropped_count += 1。
 *    · severity ∈ blocker|major|minor；confidence ∈ confirmed|hypothesis；
 *      action ∈ auto_fix|author_decide（**缺失/非法归一化为 author_decide**：不能假定可自动修，交作者判断）；
 *      scope ∈ cross_chapter|intra_chapter（缺失/非法时按有效证据覆盖的章节数推断：≥2 章→cross，否则 intra）。
 *      字符串去两端空白并转小写后比较（' MAJOR ' → 'major'），其它值（含缺失）非法。
 *    · topic/summary/why 必须是非空字符串（trim 后）；标准化时分别封顶 120 / 500 / 2000 字符；
 *      顶层 summary 封顶 2000 字符。超长只裁剪展示字段，不影响证据校验。
 *    · 可选作者决策字段（**不是 patch/replacement/改文文本**，白名单保留；多余字段仍全部剥离）：
 *      suggested_action（≤160 字文本）、author_question（≤400 字文本）、options（≤4 条字符串数组，
 *      每条 ≤200 字）、acceptance（≤400 字文本）、must_keep / do_not_add（各 ≤5 条字符串数组，每条 ≤160 字）。
 *      标准化后的 finding 恒含以上字段：缺省为 '' 或 []。
 *    · evidence 必须是数组且**原始条数** ≥ 2（不足 2 条整条剔除）；原始超过 6 条不剔除，
 *      按原顺序取前 6 条**有效**证据（BOOK_AUDIT_MIN_EVIDENCE–BOOK_AUDIT_MAX_EVIDENCE）。
 * 3) 证据逐条核验（不合格证据从该 finding 的 evidence 中剔除并计入 dropped_evidence_count）：
 *    · chapter_id 必须是输入 chapters 中存在的 id（数字；允许数值字符串，归一化为数字）；
 *      跨范围 / 缺省 / 非数字 → 剔除该证据。
 *    · quote 必须是字符串；只裁剪两端空白（trim），裁剪后长度必须在 1–BOOK_AUDIT_MAX_QUOTE_CHARS
 *      （1000）字符内（超长引文剔除并计数）；随后必须**逐字**出现在该 chapter_id
 *      对应章节的 text 中（`text.includes(trimmedQuote)`）。不做模糊匹配、不折叠内部空白、
 *      不替换标点、不拼接、不做任何归一化；找不到 / 空串 / 超长 → 剔除该证据。
 *    · 弱证据（weak）：引文短于 BOOK_AUDIT_MIN_QUOTE_CHARS（8 字）、在章节正文里出现多次
 *      （无法唯一定位）、或同一 (chapter_id, quote) 在本 finding 内重复出现。弱证据**保留**在
 *      evidence 里，但 finding 的 weak=true，且**不得**用于 confirmed。
 * 4) 证据剔除后：有效证据数 < 2 → 整条剔除。
 *    confirmed 的资格（任一不满足 → confidence 降为 hypothesis 并保留发现，不整条丢弃）：
 *    · 选中的有效证据里没有弱证据（weak=true 即降级）；
 *    · scope='cross_chapter'：有效证据覆盖至少 2 个不同 chapter_id；
 *    · scope='intra_chapter'：同一章内有至少 2 条起点不同的强引文（同章不同位置的逐字引文）。
 *    hypothesis 不要求跨章（但仍需 ≥2 条有效证据）。
 * 5) 存活 finding 按输出顺序重新编号 BA-1、BA-2……（忽略模型自带的 id）；
 *    confirmed = confidence==='confirmed'；blocking = isBlockingFinding({severity,confidence,action})；weak 见上。
 * 6) verdict：只要有存活 finding 或模型 verdict 为 'issues' → 'issues'，否则 'pass'
 *    （模型给 'pass' 但存在已核验 finding 时仍为 'issues'；模型给其它未知值时按 findings 判定）。
 *    model_verdict 记录模型原始归一值；issue_without_findings = model_verdict==='issues' && findings.length===0
 *    （模型说有、但候选全被剔除或为空：UI/manifest 不得据此写“未发现”）。
 *
 * ── 边界：不做的事 ─────────────────────────────────────────────────────────
 * 不补设定、不选正典、不解释谜团、不改正文、不输出 patch / replacement / 改文指令字段；
 * 没有 I/O、没有网络、没有随机数、没有时间戳；同一输入永远得到同一输出。
 */
import { createHash } from 'node:crypto'

// ── 逐章复审「事实矛盾」硬信号（纯词表）──────────────────────────────────────
// 升级判定（engine）与整书审读影子线索共用同一份词表，避免两处各抄一份正则后漂移。
export const REVIEW_QUOTE_MIN_CHARS = 4
// 事实冲突/动作重演等硬伤在提示词里明确要求标 major，但实测 deepseek-flash 会把「钟敲六下。
// 五点四十一分」这类自相矛盾降级成 minor，导致它绕过阻断修复直接提交。这里在宿主侧按语义信号
// 把逐字校验通过的这类 finding 升为 major；程序不能依赖模型自己填对 severity。
export const REVIEW_HARD_FACT_RE = /(?:自相矛盾|相矛盾|前后矛盾|事实矛盾|对不上|不一致|互斥|冲突|动作重演|重演了|重复(?:了)?(?:(?:上一章|前文|前几章|前文里))?的?(?:动作|场景|对话|情节)|衍字|明显病句|时间错乱|前后不合)/
// 2026-12-24 复测实证：模型把「十一点四十七分 = 离零点还差十三分钟」这种正确换算也写成
// 「自相矛盾」，但同一条里明确说这是「同一事实的两次表述 / 换算 / 赘述」。这类只是风格/冗余，
// 不能升级成阻断 major；否则 DSH 修不掉（本来就不是错），整章会卡在修复上限。
export const REVIEW_STYLE_ONLY_RE = /(?:赘述|复述|信息密度|换算|回算|同一事实的两次表述|重复(?:表述|确认|咀嚼))/
export function isFactualConflictText(blob) {
  const s = String(blob || '')
  return REVIEW_HARD_FACT_RE.test(s) && !REVIEW_STYLE_ONLY_RE.test(s)
}
export function isVerifiedFactualReviewFinding(text, finding) {
  if (!finding || typeof finding !== 'object') return false
  if (finding.verified === false) return false
  const quote = String(finding.quote || '').trim()
  if (quote.length < REVIEW_QUOTE_MIN_CHARS) return false
  if (!String(text || '').includes(quote)) return false
  return isFactualConflictText(`${finding.issue || ''} ${finding.impact || ''}`)
}

export const BOOK_AUDIT_PROMPT_VERSION = 'ocb-book-audit-v2'
/** 逐章复审遗留线索区块版本（可选追加区块；无线索时提示词与 v2 完全一致）。 */
export const BOOK_AUDIT_CLUES_VERSION = 'ocb-book-audit-clues-v1'
export const BOOK_AUDIT_MAX_CLUES = 6
export const BOOK_AUDIT_MAX_CHARS = 60000
export const BOOK_AUDIT_MAX_FINDINGS = 12
export const BOOK_AUDIT_MIN_EVIDENCE = 2
export const BOOK_AUDIT_MAX_EVIDENCE = 6
export const BOOK_AUDIT_MAX_QUOTE_CHARS = 1000
export const BOOK_AUDIT_MIN_QUOTE_CHARS = 8
export const BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS = 2
export const BOOK_AUDIT_ACTIONS = Object.freeze(['auto_fix', 'author_decide'])
export const BOOK_AUDIT_SCOPES = Object.freeze(['cross_chapter', 'intra_chapter'])
export const BOOK_AUDIT_SEVERITIES = Object.freeze(['blocker', 'major', 'minor'])
export const BOOK_AUDIT_CONFIDENCES = Object.freeze(['confirmed', 'hypothesis'])
export const BOOK_AUDIT_VERDICTS = Object.freeze(['pass', 'issues'])
// 输出长度约束（写进提示词）：与 engine.mjs BOOK_AUDIT_MAX_TOKENS=4096、
// wizard.mjs CALL_SHAPES.book_audit.output=4096 同口径；中文约 1 字≈1.1 token，3000 字≈3300 token，
// 留出 JSON 结构与 token 波动余量，避免输出被 max_tokens 截断后整次审读 FAILED。
export const BOOK_AUDIT_OUTPUT_CHARS_HINT = 3000
export const BOOK_AUDIT_SUMMARY_HINT_CHARS = 120
export const BOOK_AUDIT_WHY_HINT_CHARS = 300
export const BOOK_AUDIT_QUOTE_HINT_CHARS = 200
export const BOOK_AUDIT_SYSTEM_PROMPT = '你是整书一致性审读员，只输出一个 JSON 对象，不要输出解释或 Markdown 代码块。'
export const BOOK_AUDIT_ERROR_CODES = Object.freeze({
  RESPONSE_INVALID: 'BOOK_AUDIT_RESPONSE_INVALID',
  INPUT_INVALID: 'BOOK_AUDIT_INPUT_INVALID',
  TOO_LARGE: 'TOO_LARGE',
  NO_CHAPTERS: 'NO_CHAPTERS',
})

/** 展示字段的封顶长度：只裁剪文本字段，不影响证据逐字校验与阻断判定。 */
const TOPIC_MAX_CHARS = 120
const FINDING_SUMMARY_MAX_CHARS = 500
const WHY_MAX_CHARS = 2000
const AUDIT_SUMMARY_MAX_CHARS = 2000
/** 作者决策字段（白名单保留，不是 patch/replacement 文本）的封顶长度。 */
const SUGGESTED_ACTION_MAX_CHARS = 160
const AUTHOR_QUESTION_MAX_CHARS = 400
const ACCEPTANCE_MAX_CHARS = 400
const OPTION_MAX_CHARS = 200
const OPTIONS_MAX_ITEMS = 4
const PROTECTION_ITEM_MAX_CHARS = 160
const PROTECTIONS_MAX_ITEMS = 5

/** 带短错误码的模块错误（与引擎 AutopilotBlock 的约定一致：读 e.code / e.detail.reason）。 */
export class BookAuditError extends Error {
  constructor(code, message, detail = null) {
    super(message || code)
    this.name = 'BookAuditError'
    this.code = code
    this.detail = detail
  }
}

// ── 基础工具（无 I/O、无时间、无随机） ───────────────────────────────────────

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** 稳定序列化：对象键递归排序后输出，保证同一份结果永远同一 hash。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** chapter_id 归一化：数字或数值字符串 → 有限数字；其它 → null。 */
function toChapterId(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 复制并校验章节列表；绝不修改入参。
 * @param {unknown} chapters
 * @returns {Array<{chapter_id:number, title:string, text:string}>}
 */
function normalizeChapters(chapters) {
  if (!Array.isArray(chapters)) {
    throw new BookAuditError(
      BOOK_AUDIT_ERROR_CODES.INPUT_INVALID,
      'chapters 必须是按章序排列的数组',
      { reason: 'CHAPTERS_NOT_ARRAY' },
    )
  }
  const seen = new Set()
  const list = []
  for (let index = 0; index < chapters.length; index += 1) {
    const item = chapters[index]
    if (!isPlainObject(item)) {
      throw new BookAuditError(
        BOOK_AUDIT_ERROR_CODES.INPUT_INVALID,
        `chapters[${index}] 必须是对象`,
        { reason: 'CHAPTER_ITEM_INVALID', index },
      )
    }
    const chapterId = toChapterId(item.chapter_id)
    if (chapterId === null) {
      throw new BookAuditError(
        BOOK_AUDIT_ERROR_CODES.INPUT_INVALID,
        `chapters[${index}].chapter_id 必须是有限数字或数值字符串`,
        { reason: 'CHAPTER_ID_INVALID', index },
      )
    }
    if (seen.has(chapterId)) {
      throw new BookAuditError(
        BOOK_AUDIT_ERROR_CODES.INPUT_INVALID,
        `chapters 中 chapter_id 重复：${chapterId}`,
        { reason: 'DUPLICATE_CHAPTER_ID', index, chapter_id: chapterId },
      )
    }
    seen.add(chapterId)
    list.push({
      chapter_id: chapterId,
      // title / text 只做复制，不 trim、不改写：正文必须原样进入提示词并用于逐字比对。
      title: item.title === undefined || item.title === null ? '' : String(item.title),
      text: item.text === undefined || item.text === null ? '' : String(item.text),
    })
  }
  return list
}

function contentHashOfNormalized(list) {
  // 绑定有序 chapter_id + 正文 sha256（标题不参与）；分隔符用 '\n'，各行形状固定为
  // `<数字>:<64位hex>`，不存在歧义拼接。
  const fingerprint = list.map((chapter) => `${chapter.chapter_id}:${sha256Hex(chapter.text)}`).join('\n')
  return sha256Hex(fingerprint)
}

// ── content_hash / 提示词 / 准备 ────────────────────────────────────────────

/**
 * 正文内容哈希：有序 `chapter_id` + 各章正文 sha256（标题不参与）。改章即失效。
 * @param {Array<{chapter_id:number,title:string,text:string}>} chapters 按章序
 * @returns {string} 64 位小写 hex
 */
export function bookAuditContentHash(chapters) {
  return contentHashOfNormalized(normalizeChapters(chapters))
}

function composeBookAuditPrompt(list, clues = []) {
  const lines = [
    '你是整书一致性审读员。你的唯一任务：找出这本已提交书稿中**可逐字举证**的事实冲突（跨章冲突，以及同一章内部前后互斥的事实矛盾）。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    '',
    '【可报类别（每条都必须用各章原文逐字引文举证）】',
    '- 物件数量/归属/状态：同一物件的数量、在谁手里、所在位置、是否已拔出/损毁/交出等前后互斥；',
    '- 空间位置/移动：人物或物件所在位置、移动路径、门与通道的拓扑前后互斥；',
    '- 名称/字数/称谓：同一名称、刻字、称呼、数字、字数的写法前后互斥；',
    '- 规则/因果：同一规则、触发条件、代价、后果前后相反或互斥；',
    '- 单章内部事实自相矛盾：同一句或同一章内两处陈述互斥（例如同一句里“只剩半枚完整”这类自相矛盾）；须给出同一章内两条位置不同的逐字引文；',
    '- 称谓/规则未定义（需作者选口径）：同一物件/规则在文中出现两套称法或两套效果写法、又不构成明确硬错（例如同一件东西时而被叫“纸签”时而被叫“印”）；标 action="author_decide"，让作者选口径；',
    '- 重复场景/旧稿叠压：两章出现近似重复的场景、对话或旧稿叠压痕迹。',
    '',
    '【禁止事项】',
    '- 不补设定、不解释谜团、不选正典（不判定哪种写法才是对的）；',
    '- 不报单章内部的措辞、错别字、排版、文风或 AI 味（单章内的**事实互斥**可以报，见上面“单章内部事实自相矛盾”）；',
    '- 不输出补丁、不输出替换文本、不输出改写后的正文；suggested_action 只写一句处理方向，不是改文文本；',
    '- 证据不足时用 confidence="hypothesis"，仍然不足就不要报。',
    '',
    '【confidence 与 action 语义】',
    '- confidence="confirmed"：事实互斥、可逐字举证，且证据位置明确唯一；scope="cross_chapter" 需至少 2 条 evidence 且覆盖至少 2 个不同章节；scope="intra_chapter" 需同一章 2 条不同位置的逐字引文。',
    '- confidence="hypothesis"：设定空白、旧稿叠压、称谓/规则口径未定等编辑判断，或证据不足。',
    `- 短于 ${BOOK_AUDIT_MIN_QUOTE_CHARS} 字的引文、在章节正文里多次出现（无法唯一定位）的引文、同一章内完全重复的引文会被标 weak；weak 发现不能以 confirmed 阻断。`,
    '- action 只能取 "auto_fix"（无需选正典、改法机械可判定的局部问题：如删“上一章”元叙述、改掉自相矛盾的修饰、删衍字）或 "author_decide"（需要作者选口径/正典或补设定：如物件称法、规则效果、三楔账）；缺失按 author_decide 处理。',
    '',
    '【输出 JSON（只输出这一个对象）】',
    '{"verdict":"pass|issues","summary":"一句话总评","findings":[{"severity":"blocker|major|minor","confidence":"confirmed|hypothesis","action":"auto_fix|author_decide","scope":"cross_chapter|intra_chapter","topic":"冲突类别","summary":"短摘要","why":"引文为何互相冲突","suggested_action":"处理方向（不是改文文本）","author_question":"需作者定口径时的问题（不需要时留空）","options":["选项一","选项二"],"acceptance":"修后如何算解决","must_keep":["必须保留的事实或原句"],"do_not_add":["不得新增的设定或改写"],"evidence":[{"chapter_id":101,"quote":"该章原文里的逐字引文"}]}]}',
    '',
    '【硬规则】',
    `1. findings 最多 ${BOOK_AUDIT_MAX_FINDINGS} 条；没有任何可举证冲突时 verdict="pass"、findings=[]。整份 JSON 请控制在约 ${BOOK_AUDIT_OUTPUT_CHARS_HINT} 字以内（输出上限约 4096 token，超出会被截断）：优先只报最严重的 1–6 条，不要凑条数。`,
    `2. 每条 finding 必须有 ${BOOK_AUDIT_MIN_EVIDENCE}–${BOOK_AUDIT_MAX_EVIDENCE} 条 evidence；chapter_id 只能取下面列出的章节 id；quote 必须逐字复制自该 chapter_id 的章节原文（不得改字、不得拼接、不得模糊转写、不得加省略号），尽量不超过 ${BOOK_AUDIT_QUOTE_HINT_CHARS} 字（硬上限 ${BOOK_AUDIT_MAX_QUOTE_CHARS} 字符，超长会被剔除）；原始证据超过 ${BOOK_AUDIT_MAX_EVIDENCE} 条时只取前 ${BOOK_AUDIT_MAX_EVIDENCE} 条有效证据。`,
    `3. scope 只能取 cross_chapter 或 intra_chapter；confidence="confirmed" 必须至少 2 条 evidence 且覆盖至少 2 个不同章节（cross_chapter），或同一章 2 条不同位置的逐字引文（intra_chapter）；证据不足或只是怀疑时用 confidence="hypothesis"。`,
    '4. severity 只能取 blocker / major / minor；confidence 只能取 confirmed / hypothesis；action 只能取 auto_fix / author_decide。阻断规则：仅 (confidence="confirmed" 或 action="author_decide") 且 severity 为 blocker 或 major 的发现会成为阻断项，由作者逐条决定保留还是选方案；其余只提示。',
    `5. 长度约束：topic ≤20 字；summary ≤${BOOK_AUDIT_SUMMARY_HINT_CHARS} 字；why ≤${BOOK_AUDIT_WHY_HINT_CHARS} 字；suggested_action ≤80 字；author_question ≤200 字；options 2–3 条且每条 ≤80 字；acceptance ≤150 字；must_keep / do_not_add 各最多 3 条且每条 ≤80 字；只写必要内容，不要复述整段原文。`,
    '6. 只输出 JSON 对象；不要输出 patch、replacement、new_text、rewrite 或任何改写/替换文本字段。',
    '',
    `【待审读章节（共 ${list.length} 章，按章序；以下为本次导出的全部已提交正文原文，未做任何删节）】`,
  ]
  for (let index = 0; index < list.length; index += 1) {
    const chapter = list[index]
    lines.push(`=== 第 ${index + 1} 章｜chapter_id=${chapter.chapter_id}｜标题：${chapter.title} ===`)
    lines.push(chapter.text)
    lines.push('')
  }
  if (clues.length > 0) {
    lines.push(`【逐章复审遗留线索（${BOOK_AUDIT_CLUES_VERSION}，共 ${clues.length} 条；已由宿主逐字核验仍存在于已提交正文，且逐章复审曾指出为事实矛盾——必须逐条独立复核，不能因为模型前一次判过 issues 就不再检查）】`)
    for (let i = 0; i < clues.length; i += 1) {
      const clue = clues[i]
      lines.push(`线索 ${i + 1}｜chapter_id=${clue.chapter_id}｜逐字引文：「${clue.quote}」｜逐章复审问题：${clue.issue || '(无)'}｜影响：${clue.impact || '(无)'}`)
    }
    lines.push('要求：若线索成立，必须按上面的输出格式写进 findings（需要跨章/同章证据时请自己从正文中再找逐字引文补齐；同章只有一条引文时按 confidence="hypothesis" 报告，不得省略）；若复核后认为不成立，可以不报，但不得为凑数编造证据。')
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 准备整书审读：校验输入、算 content_hash 与正文字符数，未超限时生成含全部章节原文的提示词。
 *
 * ★ 超限策略（写死）：**不抛错**。chars > 60000 时返回 `{ ok:false, code:'TOO_LARGE', prompt:'' }`，
 *   不截断、不生成提示词；chapters 为空时返回 `{ ok:false, code:'NO_CHAPTERS', prompt:'' }`。
 *   `chars` = 各章 text.length 之和（待审正文总字符数，不含提示词固定说明与章节分隔标记）。
 *   调用方只应在 ok===true 时调用模型。
 *
 * @param {{chapters: Array<{chapter_id:number,title:string,text:string}>}} input
 * @returns {{ok:boolean, code:string|null, content_hash:string, chars:number, max_chars:number,
 *            chapter_count:number, prompt_version:string, prompt:string, prompt_chars:number}}
 */
export function prepareBookAudit({ chapters, clues = [] } = {}) {
  const list = normalizeChapters(chapters)
  const contentHash = contentHashOfNormalized(list)
  const chars = list.reduce((total, chapter) => total + chapter.text.length, 0)
  const base = {
    content_hash: contentHash,
    chars,
    max_chars: BOOK_AUDIT_MAX_CHARS,
    chapter_count: list.length,
    prompt_version: BOOK_AUDIT_PROMPT_VERSION,
  }
  if (list.length === 0) {
    return { ok: false, code: BOOK_AUDIT_ERROR_CODES.NO_CHAPTERS, ...base, prompt: '', prompt_chars: 0 }
  }
  if (chars > BOOK_AUDIT_MAX_CHARS) {
    // 不截断、不生成提示词：超限即停，交给调用方记 SKIPPED（code=TOO_LARGE）。
    return { ok: false, code: BOOK_AUDIT_ERROR_CODES.TOO_LARGE, ...base, prompt: '', prompt_chars: 0 }
  }
  const prompt = composeBookAuditPrompt(list, normalizeClues(list, clues))
  return { ok: true, code: null, ...base, prompt, prompt_chars: prompt.length }
}

/**
 * prepareBookAudit 的别名（冻结接口二选一；两者返回**完全相同**的结构化对象，不返回裸字符串）。
 * @param {{chapters: Array<{chapter_id:number,title:string,text:string}>, clues?: Array}} input
 */
export function buildBookAuditPrompt({ chapters, clues = [] } = {}) {
  return prepareBookAudit({ chapters, clues })
}

/** 线索只接受：chapter_id 在本次审读章节内、引文逐字存在且不超长；截断到上限。 */
function normalizeClues(list, clues) {
  const byId = new Map(list.map((chapter) => [chapter.chapter_id, chapter]))
  const seen = new Set()
  const out = []
  for (const raw of (Array.isArray(clues) ? clues : [])) {
    if (!isPlainObject(raw)) continue
    const chapterId = toChapterId(raw.chapter_id)
    const chapter = chapterId === null ? null : byId.get(chapterId)
    if (!chapter) continue
    const quote = typeof raw.quote === 'string' ? raw.quote.trim() : ''
    if (!quote || quote.length > BOOK_AUDIT_MAX_QUOTE_CHARS || !chapter.text.includes(quote)) continue
    const key = `${chapterId}\u0000${quote}\u0000${String(raw.issue || '')}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      chapter_id: chapterId,
      quote,
      issue: cleanText(raw.issue, 300),
      impact: cleanText(raw.impact, 300),
      severity: cleanText(raw.severity, 20),
      source: 'chapter_review',
    })
    if (out.length >= BOOK_AUDIT_MAX_CLUES) break
  }
  return out
}

/**
 * 从已提交章节的 AI_REVIEW 步骤挑出「逐字核验通过、语义上是事实矛盾、且引文仍留在最终正文」的遗留线索。
 * 引文已不在正文 = 可能已被修复/改写，不再算遗留；只读入参，不修改。
 * @param {{chapters: Array, reviews: Array<{chapter_id:number, findings:Array}>}} input
 */
export function collectBookAuditClues({ chapters, reviews = [] } = {}) {
  const list = normalizeChapters(chapters)
  const byId = new Map(list.map((chapter) => [chapter.chapter_id, chapter]))
  const out = []
  for (const review of (Array.isArray(reviews) ? reviews : [])) {
    if (!isPlainObject(review)) continue
    const chapterId = toChapterId(review.chapter_id)
    const chapter = chapterId === null ? null : byId.get(chapterId)
    if (!chapter) continue
    for (const finding of (Array.isArray(review.findings) ? review.findings : [])) {
      if (!isVerifiedFactualReviewFinding(chapter.text, finding)) continue
      out.push({
        chapter_id: chapterId,
        quote: String(finding.quote || '').trim(),
        issue: String(finding.issue || ''),
        impact: String(finding.impact || ''),
        severity: String(finding.severity || 'minor'),
        source: 'chapter_review',
      })
      if (out.length >= BOOK_AUDIT_MAX_CLUES * 3) return out
    }
  }
  return out
}

/**
 * 确定性影子核对（兜底）：整书审读模型给出 pass / 0 条存活发现，但逐章复审遗留的逐字事实矛盾仍存在时，
 * 不能写成「未发现冲突」。把遗留线索转成确定性 finding（major + hypothesis + author_decide → 阻断项，
 * 由作者逐条确认保留或先修订正文），重算 verdict/summary/counts/audit_hash，并返回 shadow_check 诊断。
 * 模型已给出存活 finding 时不覆盖（返回 triggered:false）。
 * @param {{parsed: object, clues?: Array, chapters: Array}} input
 */
export function applyBookAuditShadowCheck({ parsed, clues = [], chapters } = {}) {
  const list = normalizeChapters(chapters)
  const verified = normalizeClues(list, clues)
  const base = parsed && typeof parsed === 'object' ? parsed : {}
  if (verified.length === 0) return { parsed: base, shadow_check: null }
  const existing = Array.isArray(base.findings) ? base.findings : []
  if (existing.length > 0) {
    return {
      parsed: base,
      shadow_check: { triggered: false, clue_count: verified.length, reason: 'MODEL_REPORTED_FINDINGS' },
    }
  }
  const findings = verified.map((clue, index) => {
    const issue = clue.issue || '逐章复审指出的事实矛盾（逐字引文仍在正文中）'
    const why = `${issue}${clue.impact ? `；影响：${clue.impact}` : ''}`
    return {
      id: `BA-${index + 1}`,
      severity: 'major',
      confidence: 'hypothesis',
      action: 'author_decide',
      scope: 'intra_chapter',
      topic: '逐章复审遗留矛盾',
      summary: issue.slice(0, 500),
      why: why.slice(0, 2000),
      suggested_action: '核对本章正文：矛盾成立则修订后再审读；若作者确认保留，可逐条确认后导出',
      author_question: '该矛盾是否仍成立？保留请选择作者已知并保留；要修请先修订正文后重新审读。',
      options: [],
      acceptance: '正文不再出现该矛盾，或作者逐条确认保留并说明理由',
      must_keep: [],
      do_not_add: [],
      evidence: [{ chapter_id: clue.chapter_id, quote: clue.quote }],
      confirmed: false,
      blocking: true,
      weak: false,
      source: 'chapter_review_shadow',
    }
  })
  const summary = `模型判 pass 但逐章复审仍有 ${verified.length} 条逐字核验通过且未修复的事实矛盾：本次审读结果不可信（确定性影子核对兜底），需重审或由作者逐条确认`
  const verdict = 'issues'
  const counts = countFindings(findings)
  const adjusted = {
    ...base,
    verdict,
    summary,
    findings,
    counts,
    issue_without_findings: false,
    audit_hash: auditHashOf({ verdict, summary, findings }),
  }
  return {
    parsed: adjusted,
    shadow_check: {
      triggered: true,
      clue_count: verified.length,
      reported: findings.length,
      model_verdict: String(base.verdict || ''),
      reason: 'MODEL_PASS_BUT_UNRESOLVED_CHAPTER_CONFLICTS',
    },
  }
}

// ── 模型输出提取 ────────────────────────────────────────────────────────────

function stripCodeFences(text) {
  return text
    .replace(/^\s*```[a-zA-Z0-9_-]*\s*/, '')
    .replace(/\s*```\s*$/, '')
    .trim()
}

function balancedObjectAt(body, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < body.length; index += 1) {
    const ch = body[index]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return body.slice(start, index + 1)
    }
  }
  return null
}

function tryParseJson(text) {
  try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false } }
}

/**
 * 从模型输出里取出第一个可解析的 JSON 值（允许 Markdown 代码围栏与前后解释文字）。
 * 空输出 → EMPTY_OUTPUT；取不到合法 JSON → MALFORMED_JSON。
 */
function extractJson(rawText) {
  const text = typeof rawText === 'string' ? rawText : (rawText === undefined || rawText === null ? '' : String(rawText))
  if (!text.trim()) return { ok: false, reason: 'EMPTY_OUTPUT', message: '整书审读输出为空', chars: text.length }
  const body = stripCodeFences(text)
  if (!body) return { ok: false, reason: 'EMPTY_OUTPUT', message: '整书审读输出为空', chars: text.length }
  const direct = tryParseJson(body)
  if (direct.ok) return { ok: true, value: direct.value }
  // 正文前后有解释文字（甚至夹带无关花括号）：逐个 '{' 尝试平衡截取。
  for (let start = body.indexOf('{'); start >= 0; start = body.indexOf('{', start + 1)) {
    const candidate = balancedObjectAt(body, start)
    if (candidate === null) continue
    const parsed = tryParseJson(candidate)
    if (parsed.ok) return { ok: true, value: parsed.value }
  }
  return { ok: false, reason: 'MALFORMED_JSON', message: '整书审读输出不是合法 JSON', chars: text.length }
}

// ── findings 标准化与证据核验 ────────────────────────────────────────────────

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed
}

function pickEnum(value, allowed) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return allowed.includes(normalized) ? normalized : null
}

function cleanStringList(value, maxItems, maxChars) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = cleanText(item, maxChars)
    if (!text) continue
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

/** 引文在章节正文中是否只出现一次（>1 即无法唯一定位 → weak；只数到 2 即停，避免长文本重复扫描）。 */
function countOccurrencesUpToTwo(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) break
    count += 1
    if (count > 1) break
    from = index + 1
  }
  return count
}

/**
 * 阻断公式（v2）：(confirmed || action==='author_decide') && (blocker||major)。
 * confirmed 的 blocker/major 与 author_decide 的 blocker/major 都阻断（F005/F006 式 major+hypothesis
 * 标 author_decide 即强制作者表态）；confirmed+minor、非 confirmed 且非 author_decide、非法形状一律 false。
 * @param {{severity?:string, confidence?:string, action?:string}|null|undefined} finding
 * @returns {boolean}
 */
export function isBlockingFinding(finding) {
  return Boolean(finding)
    && (finding.confidence === 'confirmed' || finding.action === 'author_decide')
    && (finding.severity === 'blocker' || finding.severity === 'major')
}

function normalizeFinding(raw, chapterById) {
  if (!isPlainObject(raw)) return { finding: null, droppedEvidence: 0 }
  const severity = pickEnum(raw.severity, BOOK_AUDIT_SEVERITIES)
  const confidenceInput = pickEnum(raw.confidence, BOOK_AUDIT_CONFIDENCES)
  const topic = cleanText(raw.topic, TOPIC_MAX_CHARS)
  const summary = cleanText(raw.summary, FINDING_SUMMARY_MAX_CHARS)
  const why = cleanText(raw.why, WHY_MAX_CHARS)
  if (!severity || !confidenceInput || !topic || !summary || !why) {
    return { finding: null, droppedEvidence: 0 }
  }
  if (!Array.isArray(raw.evidence)) return { finding: null, droppedEvidence: 0 }
  // 原始证据至少 2 条；>6 条不再整条剔除，而是取前 6 条**有效**证据（见下）。
  if (raw.evidence.length < BOOK_AUDIT_MIN_EVIDENCE) {
    return { finding: null, droppedEvidence: 0 }
  }
  let droppedEvidence = 0
  const valid = []
  const seenKeys = new Set()
  for (const item of raw.evidence) {
    if (!isPlainObject(item)) { droppedEvidence += 1; continue }
    const chapterId = toChapterId(item.chapter_id)
    const chapter = chapterId === null ? null : chapterById.get(chapterId)
    if (!chapter) { droppedEvidence += 1; continue } // 跨范围 / 缺省 chapter_id
    const quote = typeof item.quote === 'string' ? item.quote.trim() : ''
    // 逐字核验：只允许裁剪两端空白，不做任何模糊匹配 / 空白折叠 / 标点替换 / 拼接。
    // 长度上限：一条引文不该是整章原文；超长直接剔除并计数（不截断，截断会破坏“逐字”语义）。
    if (!quote || quote.length > BOOK_AUDIT_MAX_QUOTE_CHARS || !chapter.text.includes(quote)) { droppedEvidence += 1; continue }
    // 弱证据：短引文 / 章节内多处出现（无法唯一定位）/ 同一 (chapter_id, quote) 在本 finding 重复出现。
    const key = `${chapterId}\u0000${quote}`
    const duplicate = seenKeys.has(key)
    seenKeys.add(key)
    const occurrences = countOccurrencesUpToTwo(chapter.text, quote)
    const weak = quote.length < BOOK_AUDIT_MIN_QUOTE_CHARS || occurrences > 1 || duplicate
    valid.push({ chapter_id: chapterId, quote, start: chapter.text.indexOf(quote), weak })
  }
  if (valid.length < BOOK_AUDIT_MIN_EVIDENCE) {
    return { finding: null, droppedEvidence }
  }
  const selected = valid.slice(0, BOOK_AUDIT_MAX_EVIDENCE)
  const evidence = selected.map((item) => ({ chapter_id: item.chapter_id, quote: item.quote }))
  const weakEvidence = selected.some((item) => item.weak)
  const strong = selected.filter((item) => !item.weak)

  // action 缺失/非法 → 保守归一化为 author_decide（不能假定可自动修；交作者判断）。
  const action = pickEnum(raw.action, BOOK_AUDIT_ACTIONS) || 'author_decide'
  // scope 缺失/非法 → 按有效证据覆盖章节数推断。
  let scope = pickEnum(raw.scope, BOOK_AUDIT_SCOPES)
  let confidence = confidenceInput
  if (!scope) {
    const citedChapterCount = new Set(selected.map((item) => item.chapter_id)).size
    scope = citedChapterCount >= BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS ? 'cross_chapter' : 'intra_chapter'
  }
  if (confidence === 'confirmed') {
    let qualifies = !weakEvidence
    if (qualifies && scope === 'cross_chapter') {
      qualifies = new Set(strong.map((item) => item.chapter_id)).size >= BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS
    } else if (qualifies) {
      // intra_chapter：同一章内至少 2 条起点不同的强引文（同章不同位置）。
      const startsByChapter = new Map()
      for (const item of strong) {
        const starts = startsByChapter.get(item.chapter_id) || new Set()
        starts.add(item.start)
        startsByChapter.set(item.chapter_id, starts)
      }
      qualifies = [...startsByChapter.values()].some((starts) => starts.size >= BOOK_AUDIT_MIN_EVIDENCE)
    }
    // 资格不满足：不整条丢弃，降为 hypothesis（保留线索；weak 发现不得 confirmed 阻断）。
    if (!qualifies) confidence = 'hypothesis'
  }
  const suggestedAction = cleanText(raw.suggested_action, SUGGESTED_ACTION_MAX_CHARS)
  const authorQuestion = cleanText(raw.author_question, AUTHOR_QUESTION_MAX_CHARS)
  const options = cleanStringList(raw.options, OPTIONS_MAX_ITEMS, OPTION_MAX_CHARS)
  const acceptance = cleanText(raw.acceptance, ACCEPTANCE_MAX_CHARS)
  const mustKeep = cleanStringList(raw.must_keep, PROTECTIONS_MAX_ITEMS, PROTECTION_ITEM_MAX_CHARS)
  const doNotAdd = cleanStringList(raw.do_not_add, PROTECTIONS_MAX_ITEMS, PROTECTION_ITEM_MAX_CHARS)
  return {
    finding: {
      severity,
      confidence,
      action,
      scope,
      topic,
      summary,
      why,
      suggested_action: suggestedAction,
      author_question: authorQuestion,
      options,
      acceptance,
      must_keep: mustKeep,
      do_not_add: doNotAdd,
      evidence,
      confirmed: confidence === 'confirmed',
      blocking: isBlockingFinding({ severity, confidence, action }),
      weak: weakEvidence,
    },
    droppedEvidence,
  }
}

function countFindings(findings) {
  const counts = { total: findings.length, blocker: 0, major: 0, minor: 0, confirmed: 0, hypothesis: 0, blocking: 0 }
  for (const finding of findings) {
    counts[finding.severity] += 1
    counts[finding.confidence] += 1
    if (finding.blocking) counts.blocking += 1
  }
  return counts
}

function normalizeVerdict(rawVerdict, findings) {
  // 只要有已核验的 finding 就是 issues；否则模型明确说 issues 也保留 issues（不谎称通过）。
  if (findings.length > 0) return 'issues'
  const raw = typeof rawVerdict === 'string' ? rawVerdict.trim().toLowerCase() : ''
  return raw === 'issues' ? 'issues' : 'pass'
}

/**
 * audit_hash：基于标准化后的 { verdict, summary, findings } 的稳定序列化（键递归排序的 JSON）做 sha256。
 * 不含时间戳、不含模型原始文本、不含 dropped_count / truncated 等诊断计数；同输入重复解析恒定。
 * 传入完整 parse 结果（含额外键）时只取这三个字段。
 * @param {{verdict?:string, summary?:string, findings?:Array}} result
 * @returns {string} 64 位小写 hex
 */
export function auditHashOf(result = {}) {
  const source = isPlainObject(result) ? result : {}
  const payload = {
    verdict: source.verdict === 'issues' ? 'issues' : 'pass',
    summary: typeof source.summary === 'string' ? source.summary : '',
    findings: Array.isArray(source.findings) ? source.findings : [],
  }
  return sha256Hex(stableStringify(payload))
}

/**
 * 解析并核验整书审读模型输出。
 *
 * 非法输出（空 / 非 JSON / 非对象 / findings 非数组）**抛 BookAuditError**，code='BOOK_AUDIT_RESPONSE_INVALID'，
 * detail.reason ∈ EMPTY_OUTPUT | MALFORMED_JSON | INVALID_SHAPE | INVALID_FINDINGS —— 非法输出不得退化成
 * 「通过」。单条 finding 不合格只整条剔除并计入 dropped_count，不抛错。
 *
 * @param {string} rawText 模型原始输出
 * @param {{chapters: Array<{chapter_id:number,title:string,text:string}>}} options
 * @returns {{verdict:'pass'|'issues', model_verdict:'pass'|'issues', issue_without_findings:boolean,
 *            summary:string, findings:Array<object>, dropped_count:number,
 *            dropped_evidence_count:number, truncated:boolean, truncated_count:number,
 *            counts:{total:number,blocker:number,major:number,minor:number,confirmed:number,
 *                    hypothesis:number,blocking:number}, content_hash:string, audit_hash:string}}
 */
export function parseBookAuditResponse(rawText, { chapters } = {}) {
  const list = normalizeChapters(chapters)
  const chapterById = new Map(list.map((chapter) => [chapter.chapter_id, chapter]))
  const contentHash = contentHashOfNormalized(list)

  const extracted = extractJson(rawText)
  if (!extracted.ok) {
    throw new BookAuditError(
      BOOK_AUDIT_ERROR_CODES.RESPONSE_INVALID,
      extracted.message,
      { reason: extracted.reason, chars: extracted.chars },
    )
  }
  const parsed = extracted.value
  if (!isPlainObject(parsed)) {
    throw new BookAuditError(
      BOOK_AUDIT_ERROR_CODES.RESPONSE_INVALID,
      '整书审读输出必须是 JSON 对象',
      { reason: 'INVALID_SHAPE', shape: parsed === null ? 'null' : (Array.isArray(parsed) ? 'array' : typeof parsed) },
    )
  }

  let rawFindings = []
  if (parsed.findings === undefined || parsed.findings === null) {
    rawFindings = []
  } else if (Array.isArray(parsed.findings)) {
    rawFindings = parsed.findings
  } else {
    throw new BookAuditError(
      BOOK_AUDIT_ERROR_CODES.RESPONSE_INVALID,
      '整书审读输出的 findings 必须是数组',
      { reason: 'INVALID_FINDINGS', type: typeof parsed.findings },
    )
  }

  // 先校验后截断：全部候选都校验，存活超过 12 条才截前 12（见文件头规则 1）。
  let droppedCount = 0
  let droppedEvidenceCount = 0
  const kept = []
  for (const rawFinding of rawFindings) {
    const normalized = normalizeFinding(rawFinding, chapterById)
    droppedEvidenceCount += normalized.droppedEvidence
    if (!normalized.finding) {
      droppedCount += 1
      continue
    }
    kept.push(normalized.finding)
  }
  const truncated = kept.length > BOOK_AUDIT_MAX_FINDINGS
  const truncatedCount = Math.max(0, kept.length - BOOK_AUDIT_MAX_FINDINGS)
  const survivors = kept.slice(0, BOOK_AUDIT_MAX_FINDINGS)

  // 稳定 ID：过滤后按输出顺序从 BA-1 起编号（模型自带的 id 一律忽略）。
  const findings = survivors.map((finding, index) => ({ id: `BA-${index + 1}`, ...finding }))
  const summary = cleanText(parsed.summary, AUDIT_SUMMARY_MAX_CHARS)
  const verdict = normalizeVerdict(parsed.verdict, findings)
  const rawModelVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : ''
  const modelVerdict = rawModelVerdict === 'issues' ? 'issues' : 'pass'
  // 模型说 issues 但没有任何存活 finding（候选全被剔除或为空）：告警位，UI/manifest 不得说“未发现”。
  const issueWithoutFindings = modelVerdict === 'issues' && findings.length === 0
  const counts = countFindings(findings)
  const auditHash = auditHashOf({ verdict, summary, findings })

  return {
    verdict,
    model_verdict: modelVerdict,
    issue_without_findings: issueWithoutFindings,
    summary,
    findings,
    dropped_count: droppedCount,
    dropped_evidence_count: droppedEvidenceCount,
    truncated,
    truncated_count: truncatedCount,
    counts,
    content_hash: contentHash,
    audit_hash: auditHash,
  }
}
