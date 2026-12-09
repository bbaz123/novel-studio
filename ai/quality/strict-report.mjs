/**
 * 严格质检报告判据（服务端与前端共用的**纯结构**契约）。
 *
 * 为什么需要它：一键成书/直连写作的"质检通过"原先只看 `verdict==='pass'` 与 issues 非空，
 * 于是下面几种输入都能拿到绿色结论 —— 而这正是"未检查却显示通过"的入口：
 *   · `{verdict:'pass', issues:['角色状态矛盾']}`  （结论与问题自相矛盾）
 *   · `{verdict:'pass'}` 或 coverage 缺项         （根本没逐项核验）
 *   · `{verdict:'issues', issues:[]}`             （说有错但给不出错）
 *   · 超时/异常/JSON 截断后被当成"没问题"
 *
 * 本模块只做**结构判据**：schema、覆盖完整性、引文归属、结论自洽。
 * 它**不**声称能证明模型的语义判断正确——引文匹配只证明"报告确实指向这段正文"。
 *
 * 三条纪律（照 docs/context-contract.md 的同一套说法）：
 *   ① UNKNOWN 是一等结论：判断不了就 unknown，绝不默认 pass；
 *   ② 服务端自己算 hash/偏移，不采信模型或浏览器传来的 hash；
 *   ③ 缺字段/多字段都要判 unknown——多出来常常是模型把别的东西混进了报告。
 */

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 键集合**完全相等**（缺一个、多一个都不接受）。 */
const exactKeys = (value, keys) => record(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key))

/** 三态词表：pass / fail / unknown。fail 表示"有证据的阻断冲突"。 */
export const GATE_STATUS = Object.freeze(['pass', 'fail', 'unknown'])

/**
 * 解析模型返回的 JSON：允许 ```json 围栏，拒绝"前后夹带解释"（那说明模型没守契约）。
 * @param {string} raw
 */
export function parseStrictJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('EMPTY_MODEL_JSON')
  const source = raw.trim()
  const fenced = source.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)
  return JSON.parse(fenced ? fenced[1] : source)
}

/**
 * 引文归属：哈希必须由**服务端**按实际正文算出，偏移与引文必须逐字对上。
 * 只在 `text`（最终待提交正文）上成立，不在草稿、不在上一版上成立。
 */
export function evidenceMatches(text, textHash, evidence) {
  return exactKeys(evidence, ['start', 'end', 'quote', 'text_hash'])
    && evidence.text_hash === textHash
    && Number.isSafeInteger(evidence.start) && Number.isSafeInteger(evidence.end)
    && evidence.start >= 0 && evidence.end > evidence.start && evidence.end <= String(text).length
    && typeof evidence.quote === 'string'
    && String(text).slice(evidence.start, evidence.end) === evidence.quote
}

/**
 * 严格报告校验（`{schema_version, verdict, coverage[], issues[]}` 协议）。
 * 生产的一键成书走的是下面的 `judgeLegacyQualityReport`（既有字段兼容映射），
 * 这个函数用于新协议与参考规格的对照测试。
 *
 * @param {string} raw 模型原始输出
 * @param {{text:string,textHash:string,requiredChecks:string[],allowNotApplicable?:string[]}} options
 * @returns {{status:'pass'|'fail'|'unknown', reason:string|null, report:object|null}}
 */
export function validateModelReport(raw, {
  text, textHash, requiredChecks, allowNotApplicable = [],
}) {
  const unknown = (reason) => ({ status: 'unknown', reason, report: null })
  if (typeof text !== 'string' || !/^[a-f0-9]{64}$/.test(String(textHash || ''))
    || !Array.isArray(requiredChecks) || !requiredChecks.length
    || requiredChecks.some((id) => typeof id !== 'string' || !id)
    || new Set(requiredChecks).size !== requiredChecks.length) {
    return unknown('INVALID_VALIDATION_INPUT')
  }
  let value
  try { value = parseStrictJson(raw) } catch { return unknown('MALFORMED_JSON') }
  if (!exactKeys(value, ['schema_version', 'verdict', 'coverage', 'issues'])
    || value.schema_version !== 1
    || !['pass', 'issues', 'unknown'].includes(value.verdict)
    || !Array.isArray(value.coverage) || !Array.isArray(value.issues)) {
    return unknown('INVALID_REPORT_SCHEMA')
  }
  const ids = value.coverage.map((item) => item?.id)
  if (ids.length !== requiredChecks.length || new Set(ids).size !== ids.length
    || !requiredChecks.every((id) => ids.includes(id))) return unknown('INCOMPLETE_COVERAGE')
  const allowedNA = new Set(allowNotApplicable)
  for (const item of value.coverage) {
    if (!exactKeys(item, ['id', 'status', 'evidence', 'reason'])
      || !['pass', 'issues', 'unknown', 'not_applicable'].includes(item.status)
      || typeof item.reason !== 'string' || !item.reason.trim()
      || !Array.isArray(item.evidence)
      || item.evidence.some((e) => !evidenceMatches(text, textHash, e))) {
      return unknown('INVALID_COVERAGE_EVIDENCE')
    }
    if (item.status === 'unknown') return unknown('CHECK_UNRESOLVED')
    if (item.status === 'not_applicable' && !allowedNA.has(item.id)) {
      return unknown('UNAUTHORIZED_NOT_APPLICABLE')
    }
    // 与"发生性"有关的检查必须有定位引文；缺失即未核验。
    if (String(item.id).startsWith('occurred:') && item.status !== 'not_applicable'
      && item.evidence.length === 0) return unknown('EVENT_EVIDENCE_MISSING')
  }
  const issueIds = new Set()
  for (const issue of value.issues) {
    if (!exactKeys(issue, ['id', 'rule_id', 'message', 'evidence'])
      || typeof issue.id !== 'string' || !issue.id || issueIds.has(issue.id)
      || !requiredChecks.includes(issue.rule_id)
      || typeof issue.message !== 'string' || !issue.message.trim()
      || !Array.isArray(issue.evidence) || !issue.evidence.length
      || issue.evidence.some((e) => !evidenceMatches(text, textHash, e))) {
      return unknown('INVALID_ISSUE_EVIDENCE')
    }
    issueIds.add(issue.id)
  }
  const failedChecks = value.coverage.filter((item) => item.status === 'issues')
  if (failedChecks.some((item) => !value.issues.some((issue) => issue.rule_id === item.id))
    || value.issues.some((issue) => !failedChecks.some((item) => item.id === issue.rule_id))) {
    return unknown('INCONSISTENT_ISSUE_COVERAGE')
  }
  if (value.verdict === 'unknown') return unknown('MODEL_UNCERTAIN')
  if (value.verdict === 'pass' && (value.issues.length || failedChecks.length)) {
    return unknown('CONTRADICTORY_VERDICT')
  }
  if (value.verdict === 'issues' && !value.issues.length) return unknown('EMPTY_ISSUES')
  return { status: value.verdict === 'pass' ? 'pass' : 'fail', reason: null, report: value }
}

/**
 * 旧门禁结果的适配器。**`ok:true` 不足以证明通过**：它没有说明检查是否真的跑过。
 * 只有明确给出 `status:'pass'` 且没有跳过/异常/互相矛盾的阻断发现，才算 pass。
 * @param {object} result
 */
export function normalizeLegacyGate(result) {
  if (!record(result)) return { status: 'unknown', reason: 'MISSING_GATE_RESULT' }
  if (result.skipped_reason || result.skipped === true || result.error || result.parse_error
    || result.checked === false || result.status === 'skipped') {
    return { status: 'unknown', reason: String(result.skipped_reason || 'GATE_NOT_CHECKED') }
  }
  if (GATE_STATUS.includes(result.status)) {
    if (result.status === 'pass' && Array.isArray(result.findings)
      && result.findings.some((f) => f.blocking === true
        || ['major', 'critical', 'error', 'blocking'].includes(f.severity))) {
      return { status: 'unknown', reason: 'CONTRADICTORY_GATE_RESULT' }
    }
    return { ...result }
  }
  return { status: result.ok === false ? 'fail' : 'unknown', reason: 'LEGACY_RESULT_NEEDS_ADAPTER' }
}

/** 界面文案：状态由服务端给，客户端只负责如实呈现（不能把 unknown 说成"通过"）。 */
export function gatePresentation(status, reason = '') {
  const labels = {
    pass: '已核验通过', fail: '发现冲突，等待处理', unknown: '尚未完成核验',
    stale: '正文或设定已变化，需重新核验', pending: '等待作者确认状态',
  }
  return {
    label: labels[status] || labels.unknown, reason,
    canAutoCommit: status === 'pass', className: status === 'pass' ? 'gate-pass' : 'gate-pending',
  }
}

// ── 既有协议的兼容映射（生产路径真正在用的入口）────────────────────────────
//
// 一键成书的质检报告沿用既有字段：`{verdict, issues[], coverage{check:bool}, deferred[], beats[]}`。
// 不改既有字段（会破坏历史报告与前端消费方），而是在它之上补一层严格校验：
// 把"看起来通过"收紧成"逐项核验且结论自洽才通过"，其余一律 unknown。
// 前端 `public/app.js` 的 `judge` 与本函数是同一套判据（无构建步骤，不能 ESM import），
// 两边由离线测试 `test-one-click-book-ai.mjs` 的同一组 fixture 对拍，防止漂移。

/**
 * @param {object} parsed 模型 JSON（已解析）
 * @param {{requiredChecks:string[], text?:string, issueTextOf?:(x:any)=>string}} options
 * @returns {{status:'pass'|'fail'|'unknown', reason:string|null, issues:string[], deferred:object[], beats:object[]}}
 */
export function judgeLegacyQualityReport(parsed, options = {}) {
  const requiredChecks = Array.isArray(options.requiredChecks) ? options.requiredChecks : []
  const text = String(options.text || '')
  const unknown = (reason, extra = {}) => ({
    status: 'unknown', reason, issues: [], deferred: [], beats: [], ...extra,
  })
  if (!record(parsed)) return unknown('INVALID_REPORT_SHAPE')
  // 字段**存在但类型不对**必须拒绝，不能"当成空列表"：模型回 `{"verdict":"pass","issues":"角色矛盾"}`
  // 时把 issues 读成 []，就会得到一个"没有问题"的 pass——这正是静默放行的入口。
  if (parsed.issues !== undefined && !Array.isArray(parsed.issues)) return unknown('INVALID_REPORT_SHAPE')
  if (parsed.deferred !== undefined && !Array.isArray(parsed.deferred)) return unknown('INVALID_REPORT_SHAPE')
  if (parsed.beats !== undefined && !Array.isArray(parsed.beats)) return unknown('INVALID_REPORT_SHAPE')
  const raw = String(parsed.verdict || '').trim().toLowerCase()
  let verdict = ['pass', 'issues', 'unknown'].includes(raw) ? raw : 'unknown'
  const textOf = typeof options.issueTextOf === 'function'
    ? options.issueTextOf
    : (x) => (typeof x === 'string' ? x : String(x?.text || ''))
  const issues = (Array.isArray(parsed.issues) ? parsed.issues : []).map(textOf).filter(Boolean)
  const deferred = Array.isArray(parsed.deferred)
    ? parsed.deferred.map((x) => (record(x)
      ? { text: String(x.text || ''), type: String(x.type || ''), recheck_within_chapters: Number(x.recheck_within_chapters) || 0 }
      : { text: String(x || ''), type: '', recheck_within_chapters: 0 })).filter((d) => d.text)
    : []
  const beats = Array.isArray(parsed.beats)
    ? parsed.beats.map((b) => ({
      id: String(b && b.id || ''), status: String(b && b.status || ''), evidence: String(b && b.evidence || ''),
    })).filter((b) => b.id)
    : []
  if (!requiredChecks.length) return unknown('MISSING_REQUIRED_CHECKS')
  // 覆盖完整性：**每个必需项都要明确声明被检查过**（false/缺失/非布尔都算没核验完）。
  const cov = parsed.coverage
  if (!record(cov)) return unknown('INCOMPLETE_COVERAGE')
  const notCovered = requiredChecks.filter((k) => cov[k] !== true)
  if (notCovered.length) return unknown('INCOMPLETE_COVERAGE', { not_covered: notCovered })
  // 引文归属：beats 里的 evidence 若给成"正文片段"，必须能在最终正文里逐字找到。
  if (text) {
    for (const beat of beats) {
      const quote = String(beat.evidence || '').trim()
      if (quote && !text.includes(quote)) return unknown('QUOTE_NOT_FOUND', { beat_id: beat.id })
    }
  }
  if (verdict === 'issues' && issues.length === 0) return unknown('EMPTY_ISSUES')
  if (verdict === 'pass' && issues.length > 0) return unknown('CONTRADICTORY_VERDICT')
  if (verdict === 'unknown') return unknown('MODEL_UNCERTAIN', { issues, deferred, beats })
  return { status: verdict === 'pass' ? 'pass' : 'fail', reason: null, issues, deferred, beats }
}

/**
 * 提交前对"最后一道门"的复核：服务端拿到的是**将要提交的正文**与门禁报告。
 * 旧 `ok:true` 只有在明确带 `status:'pass'`、同一正文哈希、且必需检查齐备时才放行。
 * @param {{text:string, textSha256:string, gate:object, requiredChecks?:string[]}} input
 */
export function assertCommitGate({ text, textSha256, gate, requiredChecks = [] }) {
  const g = record(gate) ? gate : {}
  if (g.text_sha256 !== textSha256) return { ok: false, reason: 'GATE_TEXT_MISMATCH' }
  if (Array.isArray(requiredChecks) && requiredChecks.length) {
    const ran = Array.isArray(g.required_checks) ? g.required_checks : []
    const missing = requiredChecks.filter((c) => !ran.includes(c))
    if (missing.length) return { ok: false, reason: 'GATE_CHECKS_INCOMPLETE', missing }
  }
  const normalized = normalizeLegacyGate(g)
  if (normalized.status !== 'pass') return { ok: false, reason: normalized.reason || 'GATE_NOT_PASS', status: normalized.status }
  return { ok: true, reason: null, status: 'pass' }
}

/**
 * 「仅风格例外」是否可以放行：**双向集合相等**，不是单向包含。
 *
 * 旧写法只校验 declared ⊆ 当前问题码，于是声明一个**子集**（甚至空数组）也能混过去：
 * 质量门明明有两类风格阻断，作者/调用方只声明其中一类，服务端仍会放行——例外码就不再是
 * "这一轮到底宽恕了哪几条"的完整记录。反过来，声明里多出当前不存在的码也要拒绝，否则
 * 旧例外码可以被复用成"通行证"（问题已经变了，码却还是上一轮那个）。
 *
 * @param {{issues?:Array, declaredCodes?:Array}} input
 * @returns {boolean}
 */
export function styleExceptionCovers({ issues = [], declaredCodes = [] } = {}) {
  const blocking = (Array.isArray(issues) ? issues : [])
    .filter((i) => i && (i.severity === 'major' || i.severity === 'critical'))
  if (!blocking.length || !blocking.every((i) => i.tier === 'style')) return false
  const codes = new Set(blocking.map((i) => String(i.code || '')).filter(Boolean))
  const declared = new Set((Array.isArray(declaredCodes) ? declaredCodes : []).map(String))
  if (declared.size !== codes.size) return false
  for (const code of codes) if (!declared.has(code)) return false
  return true
}
