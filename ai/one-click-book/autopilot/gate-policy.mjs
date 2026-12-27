/**
 * 一键成书 · 导出门禁判据（纯函数，零依赖、零 I/O、零模型调用）。
 *
 * 口径（2026-12-22 C1 拍板，与 P0-3 方案对齐）：
 *   · 红线分级与章节提交门（engine.evaluateChapterQuality）一致：只有 **legacy** 红线
 *     （`sourced !== true`）命中数 ≥ 3 才阻断；**sourced** 红线（有来源的 AI 味词句/格式）
 *     只作提示，不阻断导出。
 *   · 导出红线扫描按章进行、逐章汇总（逐章 `scanRedlines({ run, chapterId, text })` 后合计），
 *     不把整本书拼成一段再扫：`format:em-dash-overuse` 这类「全文 ≥3 才返回全部位置」的规则
 *     在整书拼接文本上会把逐章 1–2 次的命中放大成整书命中（《时光秘境》逐章 4+5 记 9、
 *     整书 16），从而让导出阻断与提交门结论不一致。
 *   · 被拒时保留 `EXPORT_REDLINE_BLOCKED` 与 detail 分项（total / legacy_total / sourced_total /
 *     限量 hits 摘要 pattern/kind/count/sourced；不带命中示例正文或密钥）。
 *   · 显式可审计 override：只认请求体里的 `redline_override: { confirmed: true, reason }`
 *     （二次确认 + 2–500 字理由，理由按 trim 后的 Unicode 码点计数）。请求体里 `force` /
 *     `override` / `skip_redline` 等任何其他字段一律**不读**，不得改变门禁结果。
 *     本模块只负责判定与形状；真正的扫描、写事件/决策与写 manifest 由 service.mjs exportRun 完成。
 */

/** legacy 红线阻断阈值：与 engine.evaluateChapterQuality 的 legacy≥3 一致。 */
export const REDLINE_BLOCK_THRESHOLD = 3

/** 响应/事件/manifest 中 hits 摘要的最大条数（只保留规则级摘要，不含命中示例正文）。 */
export const REDLINE_HITS_SUMMARY_LIMIT = 10

/** 显式 override 理由长度限制（trim 后，按 Unicode 码点计）。 */
export const OVERRIDE_REASON_MIN = 2
export const OVERRIDE_REASON_MAX = 500

/** 唯一被识别的 override 字段名。其余 force/override/skip_redline 等一律忽略。 */
export const REDLINE_OVERRIDE_FIELD = 'redline_override'

/** 授权 override 导出成功后写入 ocb_decisions 的决策码。 */
export const REDLINE_OVERRIDDEN_DECISION = 'EXPORT_REDLINE_OVERRIDDEN'

function safeInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function charLength(text) {
  return [...String(text || '')].length
}

function hitSummaryOf(hit) {
  return {
    pattern: String(hit?.pattern ?? ''),
    kind: String(hit?.kind ?? ''),
    count: safeInt(hit?.count),
    sourced: hit?.sourced === true,
  }
}

/**
 * 汇总一批红线命中（可来自多章）并拆分 legacy / sourced。
 *
 * @param {Array<{kind?:string, pattern?:string, count?:number, sourced?:boolean}>} hits
 * @param {{limit?:number}} [opts] 摘要条数上限（默认 REDLINE_HITS_SUMMARY_LIMIT；0 = 不保留摘要）
 * @returns {{total:number, legacyTotal:number, sourcedTotal:number,
 *   hits:Array<{pattern:string, kind:string, count:number, sourced:boolean}>,
 *   hitsTotal:number, hitsTruncated:boolean}}
 */
export function summarizeRedlineHits(hits, { limit = REDLINE_HITS_SUMMARY_LIMIT } = {}) {
  const rows = Array.isArray(hits) ? hits : []
  let legacyTotal = 0
  let sourcedTotal = 0
  const byRule = new Map()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const count = safeInt(raw.count)
    if (count <= 0) continue
    const sourced = raw.sourced === true
    if (sourced) sourcedTotal += count
    else legacyTotal += count
    const entry = hitSummaryOf(raw)
    const key = `${entry.kind}\u0000${entry.pattern}\u0000${entry.sourced ? '1' : '0'}`
    const prev = byRule.get(key)
    if (prev) prev.count += count
    else byRule.set(key, entry)
  }
  const merged = [...byRule.values()].sort((a, b) => (
    b.count - a.count
    || (a.sourced === b.sourced ? 0 : (a.sourced ? 1 : -1))
    || a.kind.localeCompare(b.kind)
    || a.pattern.localeCompare(b.pattern)
  ))
  const cap = Number.isFinite(Number(limit))
    ? Math.max(0, Math.trunc(Number(limit)))
    : REDLINE_HITS_SUMMARY_LIMIT
  const summaryHits = merged.slice(0, cap).map((entry) => ({ ...entry }))
  return {
    total: legacyTotal + sourcedTotal,
    legacyTotal,
    sourcedTotal,
    hits: summaryHits,
    hitsTotal: merged.length,
    hitsTruncated: merged.length > summaryHits.length,
  }
}

/**
 * 导出红线判定（与提交门一致）：仅 legacy 命中 ≥ 3 阻断。
 *
 * `detail` 保留旧字段 `total` 并补充分项与限量 hits 摘要；sourced 只进提示，不参与阻断。
 * @param {ReturnType<typeof summarizeRedlineHits>} summary
 * @param {{threshold?:number}} [opts]
 */
export function evaluateExportRedlineGate(summary, { threshold = REDLINE_BLOCK_THRESHOLD } = {}) {
  const limit = safeInt(threshold) || REDLINE_BLOCK_THRESHOLD
  const legacyTotal = safeInt(summary?.legacyTotal)
  const sourcedTotal = safeInt(summary?.sourcedTotal)
  const rawTotal = Number(summary?.total)
  const total = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : legacyTotal + sourcedTotal
  const hits = Array.isArray(summary?.hits)
    ? summary.hits.map((hit) => hitSummaryOf(hit)).filter((hit) => hit.count > 0)
    : []
  const hitsTotal = Number.isFinite(Number(summary?.hitsTotal)) ? safeInt(summary?.hitsTotal) : hits.length
  const detail = {
    total,
    legacy_total: legacyTotal,
    sourced_total: sourcedTotal,
    threshold: limit,
    hits,
    hits_total: Math.max(hitsTotal, hits.length),
    hits_truncated: summary?.hitsTruncated === true,
  }
  if (sourcedTotal > 0) {
    detail.sourced_notice = `另有 sourced 红线 ${sourcedTotal} 处（仅提示，不阻断导出）`
  }
  const blocked = legacyTotal >= limit
  return {
    blocked,
    code: blocked ? 'EXPORT_REDLINE_BLOCKED' : '',
    threshold: limit,
    legacyTotal,
    sourcedTotal,
    total,
    detail,
  }
}

/**
 * 解析显式 override 请求。只认 `body.redline_override === { confirmed: true, reason: string }`。
 *
 * 刻意不读取 body 上的 force / override / skip_redline / bypass 等字段：未授权字段不得改变门禁结果。
 * 返回值 `present=false` 表示请求没有走 override 通道；`present=true && valid=false` 表示走了通道
 * 但形状/理由不合法（由 exportRun 以 400 EXPORT_OVERRIDE_INVALID 拒绝，绝不降级为放行）。
 *
 * @param {unknown} body
 * @returns {{present:boolean, valid:boolean, code:string, message:string, reason:string, reasonLength:number}}
 */
export function parseRedlineOverride(body) {
  const none = { present: false, valid: false, code: '', message: '', reason: '', reasonLength: 0 }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !Object.prototype.hasOwnProperty.call(body, REDLINE_OVERRIDE_FIELD)) return none
  const raw = body[REDLINE_OVERRIDE_FIELD]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      present: true, valid: false, code: 'OVERRIDE_INVALID', reason: '', reasonLength: 0,
      message: 'redline_override 必须是对象：{ "confirmed": true, "reason": "2–500 字理由" }',
    }
  }
  if (raw.confirmed !== true) {
    return {
      present: true, valid: false, code: 'OVERRIDE_CONFIRM_REQUIRED', reason: '', reasonLength: 0,
      message: '强制导出红线需要作者显式二次确认（redline_override.confirmed=true）',
    }
  }
  if (typeof raw.reason !== 'string') {
    return {
      present: true, valid: false, code: 'OVERRIDE_REASON_REQUIRED', reason: '', reasonLength: 0,
      message: '强制导出红线必须填写 2–500 字理由（redline_override.reason）',
    }
  }
  const reason = raw.reason.trim()
  const reasonLength = charLength(reason)
  if (!reason) {
    return {
      present: true, valid: false, code: 'OVERRIDE_REASON_REQUIRED', reason: '', reasonLength: 0,
      message: '强制导出红线必须填写 2–500 字理由（redline_override.reason）',
    }
  }
  if (reasonLength < OVERRIDE_REASON_MIN) {
    return {
      present: true, valid: false, code: 'OVERRIDE_REASON_TOO_SHORT', reason: '', reasonLength,
      message: `强制导出红线的理由太短（trim 后 ${reasonLength} 字，至少 ${OVERRIDE_REASON_MIN} 字）`,
    }
  }
  if (reasonLength > OVERRIDE_REASON_MAX) {
    return {
      present: true, valid: false, code: 'OVERRIDE_REASON_TOO_LONG', reason: '', reasonLength,
      message: `强制导出红线的理由过长（trim 后 ${reasonLength} 字，最多 ${OVERRIDE_REASON_MAX} 字）`,
    }
  }
  return { present: true, valid: true, code: '', message: '', reason, reasonLength }
}

/**
 * 把失败门禁的 detail 收敛成可落事件/决策的安全摘要（只保留 code、计数与必要 id，不含密钥/正文/引文）。
 *
 * @param {{code?:string, detail?:unknown}} input
 */
export function buildExportBlockedSummary({ code, detail } = {}) {
  const gateCode = String(code || 'EXPORT_BLOCKED')
  const d = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {}
  switch (gateCode) {
    case 'EXPORT_REDLINE_BLOCKED':
      return {
        code: gateCode,
        threshold: safeInt(d.threshold) || REDLINE_BLOCK_THRESHOLD,
        total: safeInt(d.total),
        legacy_total: safeInt(d.legacy_total),
        sourced_total: safeInt(d.sourced_total),
        hits_total: safeInt(d.hits_total),
        hits_truncated: d.hits_truncated === true,
      }
    case 'EXPORT_OVERRIDE_INVALID':
      return { code: gateCode, override_denied: true, reason_code: String(d.reason_code || '') }
    case 'EXPORT_SECRET_FOUND':
      return {
        code: gateCode,
        secrets_found: Array.isArray(d.hits) ? d.hits.length : safeInt(d.secrets_found),
      }
    case 'EXPORT_HASH_MISMATCH': {
      const tampered = Array.isArray(d.tampered) ? d.tampered : []
      return {
        code: gateCode,
        tampered_count: tampered.length,
        tampered_chapters: tampered.slice(0, 50).map((item) => ({
          chapter_id: safeInt(item?.chapter_id),
          reason: String(item?.reason || ''),
        })),
      }
    }
    case 'EXPORT_CONTINUITY_BLOCKED': {
      const chapters = Array.isArray(d.chapters) ? d.chapters : []
      const criticalTotal = chapters.reduce((sum, item) => (
        sum + (Array.isArray(item?.critical) ? item.critical.length : 0)
      ), 0)
      return {
        code: gateCode,
        blocked_chapters: chapters.length,
        critical_total: criticalTotal,
        chapter_ids: chapters.slice(0, 50).map((item) => safeInt(item?.chapter_id)).filter((n) => n > 0),
      }
    }
    case 'EXPORT_BOOK_AUDIT_STALE': {
      const counts = d.counts && typeof d.counts === 'object' ? d.counts : {}
      return {
        code: gateCode,
        audit_status: String(d.status || ''),
        counts_total: safeInt(counts.total),
        counts_blocking: safeInt(counts.blocking),
      }
    }
    case 'EXPORT_AUTHOR_DECISION_REQUIRED': {
      const counts = d.counts && typeof d.counts === 'object' ? d.counts : {}
      const findings = Array.isArray(d.findings) ? d.findings : []
      return {
        code: gateCode,
        counts_total: safeInt(counts.total),
        counts_blocking: safeInt(counts.blocking),
        unacknowledged_blockers: Number.isFinite(Number(counts.unacknowledged_blockers))
          ? safeInt(counts.unacknowledged_blockers)
          : findings.length,
        blocking_ids: findings.map((item) => String(item?.id || '')).filter(Boolean).slice(0, 50),
      }
    }
    case 'NO_COMMITTED_CHAPTERS':
      return { code: gateCode, committed_chapters: 0 }
    default:
      return { code: gateCode }
  }
}

/**
 * 构建 manifest.gates 里的红线留痕字段（与 book_audit 等并列）。
 *
 * @param {ReturnType<typeof summarizeRedlineHits>} summary
 * @param {{chapters?:number, overrideGate?:object|null}} [opts]
 */
export function buildExportRedlineGates(summary, { chapters = 0, overrideGate = null } = {}) {
  const s = summary || summarizeRedlineHits([])
  const hits = Array.isArray(s.hits) ? s.hits.map((hit) => hitSummaryOf(hit)) : []
  return {
    legacy_total: safeInt(s.legacyTotal),
    sourced_total: safeInt(s.sourcedTotal),
    redline_total: safeInt(s.total),
    redline_hits: hits,
    redline_hits_total: Math.max(safeInt(s.hitsTotal), hits.length),
    redline_hits_truncated: s.hitsTruncated === true,
    redline_scan_mode: 'per_chapter',
    redline_chapters_scanned: safeInt(chapters),
    ...(overrideGate ? { redline_override: overrideGate } : {}),
  }
}
