#!/usr/bin/env node
/**
 * 一键成书 · AI 逐章执行引擎。
 *
 * 它**不**自己拼一份"简化上下文"，也不自己发 HTTP：所有外部能力都通过依赖注入拿：
 *   · buildContext  —— 宿主复用 `buildNovelContext()` 产出的 assembled / manifest / integrity
 *   · callModel     —— 宿主复用 `callAIStream()`（直连）或 `runHarnessTaskWithProgress()`（Harness）
 *   · commitChapter —— 宿主复用现有章节落库 + 版本 + 时态修订原语
 * 因此引擎可以在**零计费**的 fake provider / fake 依赖下被完整测通。
 *
 * 每章固定流程（与方案 §9 一致）：
 *   CONTEXT → PREFLIGHT → BLUEPRINT → PROSE → REDLINE → CONTINUITY → QUALITY
 *   → (BOUNDED REPAIR → 重跑门禁)* → STATE_PROPOSALS → COMMIT
 *
 * 三条不允许妥协的判定：
 *   ① 质量门禁失败未修复 → BLOCKED，不写正文；
 *   ② 预算/调用次数上限 → BLOCKED/PAUSED，不发起新的付费调用；
 *   ③ 提案未获授权自动提交 → 只落 pending 提案，不进正典。
 */
import { createHash } from 'node:crypto'
import { normalizeUsage, computeCostMicros, formatCny, estimateNextCallMicros } from './pricing.mjs'
import { progressPercent, runnableChapters, sha256, stableStringify } from './wizard.mjs'
import { ACTIVE_RUN_STATUSES } from './store.mjs'
import { buildMandatoryBlock, preflightMandatory, mandatoryDeliveryProblems } from '../../context/mandatory.mjs'
import { normalizeLegacyGate } from '../../quality/strict-report.mjs'

export const CHAPTER_STEPS = Object.freeze([
  'CONTEXT', 'PREFLIGHT', 'BLUEPRINT', 'PROSE_GENERATION', 'REDLINE_SCAN',
  'CONTINUITY_CHECK', 'QUALITY_CHECK', 'STATE_PROPOSALS', 'COMMIT',
])

/** 章节内阶段 → run.status（与方案 §11 的状态表对齐）。 */
const STAGE_STATUS = Object.freeze({
  CONTEXT: 'CHAPTER_CONTEXT',
  PREFLIGHT: 'CHAPTER_CONTEXT',
  BLUEPRINT: 'BLUEPRINT',
  PROSE_GENERATION: 'PROSE_GENERATION',
  REDLINE_SCAN: 'REDLINE_SCAN',
  CONTINUITY_CHECK: 'CONTINUITY_CHECK',
  QUALITY_CHECK: 'QUALITY_CHECK',
  REPAIRING: 'REPAIRING',
  STATE_PROPOSALS: 'STATE_PROPOSAL',
  COMMIT: 'CHAPTER_COMMIT',
})

const PROMPT_VERSION = 'ocb-prompts-v1'

/** 状态提案 item 级 schema：容器形状合法 ≠ 每一条都能入账（见 parseProposalOutput）。 */
const PROPOSAL_KINDS = new Set(['event', 'foreshadow', 'relationship', 'state'])
const PROPOSAL_FORESHADOW_STATUS = new Set(['', 'open', 'resolved'])

export class AutopilotBlock extends Error {
  constructor(code, message, detail = null) {
    super(message || code)
    this.name = 'AutopilotBlock'
    this.code = code
    this.detail = detail
  }
}

function stripFences(text) {
  return String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
}

/** 从模型输出里稳健地取出第一个 JSON 对象/数组（允许前后有解释文字）。 */
export function extractJson(text) {
  const body = stripFences(text)
  const direct = (() => { try { return JSON.parse(body) } catch { return null } })()
  if (direct !== null) return direct
  const start = body.search(/[[{]/)
  if (start < 0) return null
  const open = body[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === open) depth += 1
    if (ch === close) {
      depth -= 1
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

function charCount(text) {
  return String(text || '').replace(/\s+/g, '').length
}

/**
 * 状态提案的**严格解析**：非法输出 ≠ 合法的空结果。
 *
 * 旧写法 `extractJson(text) || {}` 把下面三种完全不同的情况折叠成同一个"没有提案"：
 *   · 模型返回非法 JSON / 被 max_tokens 截断 / 返回数组或字符串；
 *   · 模型返回 `{}`（字段缺失，说明它没按契约输出）；
 *   · 模型合法地表示"本章没有产生新状态"（`{"events":[],"memory":""}`）。
 * 前两种必须停下并保留原因，第三种才是正常终态。
 *
 * 为什么"未声明字段"也算非法而不是忽略：模型换了协议（例如回 `{proposals:[...]}`）时，
 * 忽略未知字段会得到"0 条提案"——一个**看起来成功、实际什么都没入账**的终态。
 * 宁可停下来让人看见协议变了，也不要让它在账本上消失。
 *
 * @param {string} raw 模型原始输出
 * @returns {{events:Array, memory:string, empty:boolean}} `empty=true` 仅表示"合法的空结果"
 */
export function parseProposalOutput(raw) {
  const text = String(raw || '')
  if (!text.trim()) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', '状态提案输出为空：不能当成"没有新状态"')
    err.detail = { reason: 'EMPTY_OUTPUT' }
    throw err
  }
  const parsed = extractJson(text)
  if (parsed === null || parsed === undefined) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', '状态提案不是合法 JSON（可能被截断）：不能退化成空提案')
    err.detail = { reason: 'MALFORMED_JSON', chars: text.length }
    throw err
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', '状态提案必须是 JSON 对象')
    err.detail = { reason: 'INVALID_SHAPE', type: Array.isArray(parsed) ? 'array' : typeof parsed }
    throw err
  }
  const allowed = new Set(['events', 'memory'])
  const extra = Object.keys(parsed).filter((k) => !allowed.has(k))
  if (extra.length) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案包含未声明字段：${extra.join('、')}`)
    err.detail = { reason: 'UNDECLARED_FIELDS', fields: extra.slice(0, 8) }
    throw err
  }
  if (parsed.events !== undefined && !Array.isArray(parsed.events)) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', 'status.events 必须是数组')
    err.detail = { reason: 'INVALID_EVENTS' }
    throw err
  }
  if (parsed.memory !== undefined && typeof parsed.memory !== 'string') {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', 'status.memory 必须是字符串')
    err.detail = { reason: 'INVALID_MEMORY' }
    throw err
  }
  const events = Array.isArray(parsed.events) ? parsed.events : []
  const memory = String(parsed.memory || '')
  // item 级校验：旧写法只校验 events 是数组，于是 `{events:[{}]}` / 空 summary / 错误 kind
  // 都能通过，随后 proposeEvents 用 `continue` 把它们静默丢掉——"模型说了 API 返回 500"
  // 最后在账本上变成"没有新状态"，正是 P0-2 要消除的静默漂移。
  for (const [index, e] of events.entries()) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案第 ${index + 1} 条不是对象`)
      err.detail = { reason: 'ITEM_NOT_OBJECT', index }
      throw err
    }
    if (typeof e.summary !== 'string' || !e.summary.trim()) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案第 ${index + 1} 条缺少非空 summary`)
      err.detail = { reason: 'ITEM_SUMMARY_INVALID', index }
      throw err
    }
    if (e.kind !== undefined && e.kind !== null && !PROPOSAL_KINDS.has(String(e.kind))) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案第 ${index + 1} 条的 kind 非法：${String(e.kind)}`)
      err.detail = { reason: 'ITEM_KIND_INVALID', index, kind: String(e.kind).slice(0, 40) }
      throw err
    }
    if (e.foreshadow_status !== undefined && e.foreshadow_status !== null
      && !PROPOSAL_FORESHADOW_STATUS.has(String(e.foreshadow_status))) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案第 ${index + 1} 条的 foreshadow_status 非法：${String(e.foreshadow_status)}`)
      err.detail = { reason: 'ITEM_FORESHADOW_STATUS_INVALID', index }
      throw err
    }
  }
  // 超过协议上限**不静默裁剪**：`slice(0,8)` 会让多出来的状态无声消失，正是"状态入账不完整"
  // 的漂移入口。提示词已写明 0–8 条，超出就是模型没守契约 → 停下（作者可重试或改切分方案）。
  if (events.length > STATE_PROPOSAL_MAX_EVENTS) {
    const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案 ${events.length} 条，超过上限 ${STATE_PROPOSAL_MAX_EVENTS}：不做静默裁剪`)
    err.detail = { reason: 'TOO_MANY_EVENTS', count: events.length, max: STATE_PROPOSAL_MAX_EVENTS }
    throw err
  }
  if (memory.length > STATE_PROPOSAL_MAX_MEMORY_CHARS) {
    const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案 memory 段 ${memory.length} 字，超过上限 ${STATE_PROPOSAL_MAX_MEMORY_CHARS}：不做静默裁剪`)
    err.detail = { reason: 'MEMORY_TOO_LONG', chars: memory.length, max: STATE_PROPOSAL_MAX_MEMORY_CHARS }
    throw err
  }
  // 提示词**永远**要求两个字段（未授权的那个要求返回空数组/空串），所以"两个字段都没有"
  // 只可能是模型没按契约输出——那不是合法的空结果。
  if (parsed.events === undefined && parsed.memory === undefined) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', '状态提案缺少 events/memory 字段（不是合法的空结果）')
    err.detail = { reason: 'MISSING_FIELDS' }
    throw err
  }
  return { events, memory: memory.trim(), empty: events.length === 0 && !memory.trim() }
}

/**
 * 连续性门禁的三态归一。**未知不能变成通过**：
 * 兼容层（宿主 ocbAutopilotContinuityCheck）在计算不可用/抛异常时给 skipped_reason，
 * 绝不是 `ok:true`。旧 `{ok:true}` 只有在适配器明确给出 `status:'pass'` 时才算通过——
 * 否则一律 unknown，让本章停在"未完成核验"，而不是一路提交进正典。
 * @param {object} result
 * @returns {{status:'pass'|'fail'|'unknown', reason:string|null, ok:boolean, findings:Array, checked:Array}}
 */
export function normalizeContinuityGate(result) {
  const base = {
    findings: Array.isArray(result?.findings) ? result.findings : [],
    checked: Array.isArray(result?.checked) ? result.checked : [],
  }
  const normalized = normalizeLegacyGate(result)
  if (normalized.status === 'pass') return { ...base, status: 'pass', reason: null, ok: true }
  if (normalized.status === 'fail') return { ...base, status: 'fail', reason: null, ok: false }
  return {
    ...base, status: 'unknown', ok: false,
    reason: String(normalized.reason || result?.skipped_reason || 'GATE_NOT_CHECKED'),
  }
}

/**
 * 每章目标字数：**章节自身的 target_words 才是权威**（已有作品允许逐章设定）。
 * 向导里的 words_hint 只用于费用估算，不能覆盖章节设定——否则作者改一个估算值
 * 就会把整本书的篇幅口径改掉。50 章实测超长来自 work.default_chapter_words=4000，
 * 属于作品配置，不是执行器缺陷。
 */
export function resolveTargetWords(run, meta, planned) {
  return Number(meta?.target_words) || Number(planned?.target_words) || 2000
}

/**
 * 模型偶尔把章节标题抄成正文第一行（2026-11-23 第 13 章实测：正文以「第十三章 战斗社邀请」开头）。
 * 标题由章节记录承载，正文里出现就是重复与排版瑕疵，入稿前剥掉。
 */
export function stripLeadingChapterTitle(text, title = '') {
  const src = String(text || '')
  const lines = src.split('\n')
  const head = String(lines[0] || '').trim()
  if (!head) return src
  const t = String(title || '').trim()
  const titleLike = /^第[0-9一二三四五六七八九十百零两]{1,4}章/.test(head)
  const sameAsTitle = t && (head === t || (head.startsWith(t) && head.length <= t.length + 12))
  if (!titleLike && !sameAsTitle) return src
  const rest = lines.slice(1).join('\n').replace(/^[\s\u3000]+/, '')
  // 剥掉后若没有正文了，宁可保留原文，交给质检判空/过短，而不是在这里制造空章。
  return rest.trim() ? rest : src
}

/**
 * 相邻两章重复度：把上一章按 8 字段建集合，统计本章开头/结尾 240 字里的命中数。
 * 第 33/34 章实测整段同场景复述（同一张纸条、同一句台词），确定性检出后走定向修复。
 */
export function duplicationOverlap(text, prevText) {
  const norm = (s) => String(s || '').replace(/[^\u4e00-\u9fa5]/g, '')
  const a = norm(text)
  const b = norm(prevText)
  // 太短的文本重叠统计没有意义（夹具/片段会误判），真实章节 2000+ 字，压测实测命中有效。
  if (a.length < 800 || b.length < 800) return { opening: 0, ending: 0 }
  const grams = new Set()
  for (let i = 0; i + 8 <= b.length; i += 2) grams.add(b.slice(i, i + 8))
  const count = (s) => {
    let n = 0
    for (let i = 0; i + 8 <= s.length; i += 2) if (grams.has(s.slice(i, i + 8))) n += 1
    return n
  }
  return { opening: count(a.slice(0, 240)), ending: count(a.slice(-240)) }
}

/**
 * 模板化节拍判据（网页版免费 AI 诊断 + 50 章实测计数得出）：用高频惯性动作/类比词
 * 与"微小动作收束"识别"每章同一模板"。这些是 minor（可修可不修），但必须留痕供复审。
 *
 * ⚠ 共享代码里**不能**写某部作品的人名/题材词：执行器是通用的，其他作品运行时模型会看到
 * 一个上下文里根本不存在的人名（P2-07）。作品特有的惯性词走 `run.plan.style.tic_words`
 * （向导 style 步骤的 additive 字段），默认词表只保留跨作品通用的动作/比喻。
 */
const DEFAULT_TIC_WORDS = ['看了一眼', '停了一下', '张了张嘴', '像是']
export const TIC_WORD_MAX = 20
export const TIC_WORD_MAX_CHARS = 20

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 本次作品实际使用的惯性词：默认通用词 + 配置词（去重、截长、限量）。
 * 为什么是"追加"而不是"替换"：默认词是跨作品都成立的模板信号；替换会让写了 tic_words 的
 * 作品反而丢掉通用判据。要退出某条默认词，可在配置里写空串/等价的忽略方式（暂不提供删除语义）。
 */
export function ticWordsOf(style) {
  const raw = style && style.tic_words
  const extra = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，、;；\s]+/) : [])
  const out = []
  const seen = new Set()
  for (const word of [...DEFAULT_TIC_WORDS, ...extra]) {
    const s = String(word || '').trim().slice(0, TIC_WORD_MAX_CHARS)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= TIC_WORD_MAX) break
  }
  return out
}

export function evaluateTemplateTics({ text, ticWords = null }) {
  const plain = String(text || '')
  const issues = []
  const words = [...new Set((Array.isArray(ticWords) && ticWords.length ? ticWords : DEFAULT_TIC_WORDS)
    .map((w) => String(w || '').trim()).filter(Boolean))]
  for (const key of words) {
    const re = new RegExp(escapeRegExp(key), 'g')
    const n = (plain.match(re) || []).length
    // 6 次以上是"同一个动作被当标点用"（R0/R1 实测 43/38 章超限），进 style 类阻断触发定向修复；
    // 3–5 次只记 minor：避免为了一个词把整轮卡死。
    if (n >= 6) issues.push({ code: 'TIC_OVERUSE', severity: 'major', tier: 'style', message: `惯性词「${key}」本章 ${n} 次（上限建议 2 次）：换动作/换句式，别把它当标点` })
    else if (n >= 3) issues.push({ code: 'TIC_OVERUSE', severity: 'minor', tier: 'style', message: `惯性词「${key}」本章 ${n} 次（上限建议 1 次）` })
  }
  // 章末微小动作收束 / 固定声音收束：拉力弱，但不知道作品道具名，只留通用动作与"某一声响"。
  const tail = plain.trim().slice(-40)
  if (/(了一下|了一点|按下去|然后过|转身走|铃响|提示音)/.test(tail)) {
    issues.push({ code: 'TIC_TAIL_TEMPLATE', severity: 'minor', message: `章末像模板收束：「…${tail.slice(-18)}」应改为引入新问题/代价` })
  }
  return issues
}

/**
 * 确定性章节质量判据（不调用模型）。
 * 返回 `{ok, issues:[{code,severity,message}]}`；只有 severity 为 major/critical 会阻断提交。
 */
export function evaluateChapterQuality({ text, targetWords = 2000, redlines = null, continuity = null, looksLikeBlueprint = null, duplication = null }) {
  const issues = []
  const plain = String(text || '')
  const chars = charCount(plain)
  const target = Math.max(300, Number(targetWords) || 2000)
  if (chars < 300) issues.push({ code: 'TOO_SHORT_TO_COMMIT', severity: 'critical', message: `正文只有 ${chars} 字，低于可提交下限 300 字` })
  else {
    const ratio = chars / target
    if (ratio < 0.6) issues.push({ code: 'SHORT_OF_TARGET', severity: 'major', message: `正文 ${chars} 字，只有目标 ${target} 字的 ${Math.round(ratio * 100)}%（下限 60%）` })
    if (ratio > 1.8) issues.push({ code: 'OVERSHOOTS_TARGET', severity: 'minor', message: `正文 ${chars} 字，超过目标 ${target} 字的 ${Math.round(ratio * 100)}%（上限 180%）` })
  }
  // 段落边界：模型原始输出用空行；从章节 HTML 恢复时是单个换行（htmlToPlain 口径），
  // 所以两种都算段落边界——否则"恢复后重新过门禁"会把正常正文误判成单段。
  const paragraphs = plain.split(/\n+/).filter((p) => p.trim()).length
  if (chars >= 300 && paragraphs < 3) issues.push({ code: 'TOO_FEW_PARAGRAPHS', severity: 'major', message: `正文只有 ${paragraphs} 段，无法确认场景/段落结构` })
  // 对话过载：50 章实测均值 56%、中段 76–78%，叙述退化成舞台提示，信息密度塌陷。
  // 2026-11-23 R1 第 11 章反例：实测 65.1% 被判 major、两次定向修复仍停在 65% 附近 → 整轮 BLOCKED。
  // 对话密集首先是风格问题，不是"写错了"，用 0.65 的硬线卡死会把可发布的章节挡在门外；
  // 因此硬线放到 72%（真的塌成剧本才拦），58% 以上只提示。
  if (chars >= 600 && paragraphs >= 3) {
    const dialogParas = plain.split(/\n+/).filter((p) => /[「“"]/.test(p)).length
    const dialogRatio = dialogParas / paragraphs
    const pct = (dialogRatio * 100).toFixed(1)
    if (dialogRatio > 0.72) issues.push({ code: 'DIALOGUE_OVERLOAD', severity: 'major', tier: 'style', message: `对话段落占比 ${pct}%（上限 72%）：叙述退化成舞台提示，需要补动作结果/环境变化/设定信息等非对话推进` })
    else if (dialogRatio > 0.58) issues.push({ code: 'DIALOGUE_HEAVY', severity: 'minor', tier: 'style', message: `对话段落占比 ${pct}%（建议 ≤58%）` })
  }
  if (typeof looksLikeBlueprint === 'function' && looksLikeBlueprint(plain)) {
    issues.push({ code: 'BLUEPRINT_AS_PROSE', severity: 'critical', message: '生成结果是写作规划（蓝图 JSON），不是章节正文' })
  }
  const redlineTotal = Number(redlines?.total) || 0
  if (redlineTotal > 0) {
    issues.push({
      code: 'REDLINE_HITS', severity: redlineTotal >= 3 ? 'major' : 'minor',
      message: `红线命中 ${redlineTotal} 处：${(redlines?.hits || []).slice(0, 5).map((h) => h.pattern).join('、')}`,
    })
  }
  if (continuity && continuity.ok === false) {
    const critical = (continuity.findings || []).filter((f) => f.severity === 'critical')
    if (critical.length) {
      issues.push({ code: 'CONTINUITY_CRITICAL', severity: 'critical', message: `连续性硬冲突 ${critical.length} 条：${critical.slice(0, 3).map((f) => f.message || f.code).join('；')}` })
    } else {
      const warn = (continuity.findings || []).filter((f) => f.severity === 'warning')
      if (warn.length) issues.push({ code: 'CONTINUITY_WARNING', severity: 'minor', message: `连续性告警 ${warn.length} 条` })
    }
  }
  // 与上一章高度重合：整段复述（第 33/34 章）属于硬伤，不能当"风格一致"放过。
  if (duplication && (Number(duplication.opening) >= 30 || Number(duplication.ending) >= 30)) {
    issues.push({
      code: 'REPEATED_SCENE', severity: 'major',
      message: `与上一章高度重复（开头命中 ${Number(duplication.opening) || 0} / 结尾命中 ${Number(duplication.ending) || 0} 个八字段）：疑似复述上一章场景，需要换切入方式重写`,
    })
  }
  const blocking = issues.filter((i) => i.severity === 'major' || i.severity === 'critical')
  return { ok: blocking.length === 0, issues, chars, paragraphs, target_words: target, blocking_count: blocking.length }
}

/**
 * 风格类硬伤（对话过载等）与"内容写错了"必须分开处理。
 * 实据：2026-11-23 R1 第 11/37 章因对话占比 65–78% 判 major，两次定向修复后仍不改 → 整轮 BLOCKED。
 * 修复达上限时，只有 style 类问题允许"带标记提交"，correctness 类一律继续阻塞。
 */
export function styleOnlyBlocking(issues) {
  const blocking = (issues || []).filter((i) => i.severity === 'major' || i.severity === 'critical')
  return blocking.length > 0 && blocking.every((i) => i.tier === 'style')
}

/**
 * 单章蓝图的节拍上限（P4 校验与 P3.1 提示词读的**同一个数字**）。
 *
 * 为什么只在「本章有目标」时收紧到 4：没有目标的老计划（以及非 OCB 路径）必须继续走 3–6 条，
 * 且提示词输出要与 P3.1 之前逐字节一致（用 sha256 对照守住，见 .git/scratch 的临时脚本）；
 * 而有目标时一章只该实现一个目标，超过 4 条基本就是把后面几章的事提前写了。
 * 两处各写一个数字必然漂移——所以提示词里也插值这个常量，不另抄字面量。
 */
export const BLUEPRINT_BEATS_MAX = 4

/** P4 越界判定：后续章目标的 token 下限与覆盖率上限（方案 §P4 的 4 / 0.6）。 */
export const BLUEPRINT_SCOPE_MIN_TOKENS = 4
export const BLUEPRINT_SCOPE_COVERAGE = 0.6
/** 只看后面 3 章：再往后的目标与本章的重合已经可以用"巧合"解释，判它没有判别力。 */
export const BLUEPRINT_SCOPE_LOOKAHEAD = 3

/**
 * 越界判定用的 token：CJK 二元组 + ASCII 词。
 *
 * 为什么不上分词器：本项目零依赖，而且跨作品不能带词表（同 DEFAULT_TIC_WORDS 的教训——
 * 共享代码里写死某部作品的人名，别的作品运行时会看到上下文里不存在的东西）。
 * 二元组只回答一个问题：这份后续章目标里的**具体说法**有没有被本章蓝图用上；
 * 它对同义改写不敏感，这是可接受的：越界判定是"宁可漏一点，不要误杀正常章节"的软约束。
 */
function scopeTokens(text) {
  const tokens = new Set()
  const src = String(text || '')
  for (const m of src.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) tokens.add(m[0].toLowerCase())
  for (const m of src.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const seg = m[0]
    for (let i = 0; i + 2 <= seg.length; i += 1) tokens.add(seg.slice(i, i + 2))
  }
  return tokens
}

/** 计划里的章条。允许直接传数组，方便离线断言与 T5b 之外的调用方。 */
function planChaptersOf(plan) {
  if (Array.isArray(plan)) return plan
  return Array.isArray(plan?.chapters) ? plan.chapters : []
}

/** 本章在计划里的下标：优先 chapter_id，其次章号；找不到返回 -1。 */
function planEntryIndexOf(list, planned) {
  const chapterId = Number(planned?.chapter_id) || 0
  if (chapterId) {
    const byId = list.findIndex((c) => Number(c?.chapter_id) === chapterId)
    if (byId >= 0) return byId
  }
  const index = Number(planned?.index) || 0
  if (index) return list.findIndex((c) => Number(c?.index) === index)
  return -1
}

/**
 * 本章目标：优先执行队列里带过来的 `goal`（wizard → buildRunPlan → runnableChapters 一路透传），
 * 其次去计划里找对应章条。两处都没有 → 空串 = 「旧计划/占位章节」，P4 整段跳过。
 */
function scopeGoalOf(list, planned) {
  const own = String(planned?.goal ?? '').trim()
  if (own) return own
  const at = planEntryIndexOf(list, planned)
  return at >= 0 ? String(list[at]?.goal ?? '').trim() : ''
}

/** 后续 ≤N 章里带目标的那几条（跳过 skip 章：不写的章没有"提前实现"可言）。 */
function subsequentGoalsOf(list, planned, limit = BLUEPRINT_SCOPE_LOOKAHEAD) {
  const at = planEntryIndexOf(list, planned)
  const index = Number(planned?.index) || 0
  // 计划里找不到本章（旧计划常缺 chapter_id）时按章号兜底；两者都没有就只能放弃判定。
  const after = at >= 0
    ? list.slice(at + 1)
    : (index > 0 ? list.filter((c) => (Number(c?.index) || 0) > index) : [])
  const out = []
  for (const c of after) {
    if (!c || c.skip === true) continue
    const goal = String(c?.goal ?? '').trim()
    if (!goal) continue
    out.push({ index: Number(c.index) || 0, goal })
    if (out.length >= limit) break
  }
  return out
}

/** 蓝图里所有"会被读成情节"的字段拼成一段，统一做覆盖统计（漏一个字段就等于给了绕过的缝）。 */
function blueprintScopeText(blueprint) {
  const bp = blueprint || {}
  return [
    bp.goal, bp.hook,
    ...(Array.isArray(bp.beats) ? bp.beats : []),
    ...(Array.isArray(bp.must_include) ? bp.must_include : []),
  ].map((x) => String(x ?? '')).join('\n')
}

/**
 * P4：蓝图越界校验（纯函数，可离线断言；不调用模型、不读库）。
 *
 * 三条判据：
 *   ① 本章没有目标 → `{ok:true, skipped:true}`，什么都不判（旧计划/占位章节走这条，零额外调用）；
 *   ② 节拍数 > `BLUEPRINT_BEATS_MAX` → `BEATS_OVER_BUDGET`；
 *   ③ 后续 ≤3 章里有目标的章，其目标被本章蓝图覆盖率 ≥0.6（token 至少 4 个才判）
 *      → `OUT_OF_SCOPE`，结果里附命中章号与目标片段，作者能直接看出"哪一章被提前写了"。
 *
 * 为什么用"覆盖率"而不是关键词命中：一章目标是一句话，模型换个连接词就绕开单个关键词；
 * 而"这句话里的具体说法有多少已经出现在蓝图里"是能一条阈值稳定衡量的量。
 *
 * @param {{blueprint?:object, plan?:object|Array, planned?:object}} o
 *   plan = `run.plan`（`{chapters:[...]}`）或章条数组；planned = 本章执行队列里的那一条。
 * @returns {{ok:boolean, skipped:boolean, codes:string[], violations:Array, hits:Array, reason?:string}}
 */
export function validateBlueprintScope({ blueprint = null, plan = null, planned = null } = {}) {
  const list = planChaptersOf(plan)
  const goal = scopeGoalOf(list, planned)
  if (!goal) {
    return {
      ok: true, skipped: true, codes: [], violations: [], hits: [],
      reason: '本章没有目标（旧计划/占位章节）：不做越界判定，也不额外调用模型',
    }
  }
  const violations = []
  const beats = Array.isArray(blueprint?.beats)
    ? blueprint.beats.map((b) => String(b ?? '').trim()).filter(Boolean)
    : []
  if (beats.length > BLUEPRINT_BEATS_MAX) {
    violations.push({
      code: 'BEATS_OVER_BUDGET',
      message: `蓝图规划了 ${beats.length} 个节拍，超过单章上限 ${BLUEPRINT_BEATS_MAX}`,
      beats: beats.length, max: BLUEPRINT_BEATS_MAX,
    })
  }
  const blueprintTokens = scopeTokens(blueprintScopeText(blueprint))
  const hits = []
  for (const later of subsequentGoalsOf(list, planned)) {
    const goalTokens = scopeTokens(later.goal)
    // 太短的目标不可度量：两三个字的目标随便一句正文都能"覆盖"，会把正常章节判成越界。
    if (goalTokens.size < BLUEPRINT_SCOPE_MIN_TOKENS) continue
    let matched = 0
    for (const token of goalTokens) if (blueprintTokens.has(token)) matched += 1
    const coverage = matched / goalTokens.size
    if (coverage >= BLUEPRINT_SCOPE_COVERAGE) {
      hits.push({
        index: later.index,
        coverage: Math.round(coverage * 1000) / 1000,
        goal: later.goal.slice(0, 60),
      })
    }
  }
  if (hits.length) {
    violations.push({
      code: 'OUT_OF_SCOPE',
      message: `蓝图覆盖了后续章节的目标：第 ${hits.map((h) => h.index).join('、')} 章`,
      hits,
    })
  }
  return { ok: violations.length === 0, skipped: false, codes: violations.map((v) => v.code), violations, hits }
}

/**
 * 越界重生用的附加块（只拼在**第二次**蓝图提示词后面）。
 * 为什么要把命中的后续章目标原文贴回去：只说"你越界了"模型会再猜一遍同一个错误；
 * 把"这几句属于第 N 章"摊开，它才有可执行的具体约束（与反重演块的写法同源）。
 */
function blueprintScopeCorrectionBlock(scope) {
  const beats = (scope.violations || []).find((v) => v.code === 'BEATS_OVER_BUDGET')
  const hits = Array.isArray(scope.hits) ? scope.hits : []
  return [
    '',
    '【越界纠正（上一版蓝图没有通过越界校验）】',
    `- beats 最多 ${BLUEPRINT_BEATS_MAX} 条${beats ? `（上一版写了 ${beats.beats} 条）` : ''}：只留本章必须发生的节拍。`,
    ...(hits.length ? [
      '- 下面这些情节属于**后续章节**的目标，本章一个字都不要写：',
      ...hits.map((h) => `  · 第 ${h.index} 章目标：${h.goal}`),
    ] : []),
    '- 只实现本章目标，写完停在章末钩子上；后续章的目标留给后续章。',
  ].join('\n')
}

export function buildBlueprintPrompt({ contextText, chapter, run, prev = null, mandatoryBlock = '' }) {
  // P3.1：本章有目标时才收紧蓝图（节拍 3–4、并插入「本章边界」段）。
  // 没有目标的老计划/非 OCB 调用继续走原来的 3–6 条分支——那条路径的输出必须与收紧前
  // **逐字节相同**（sha256 断言守着），所以这里只做插值，不动任何既有字面量。
  const chapterGoal = String(chapter?.goal || '').trim()
  const beatsHint = chapterGoal ? '3-4' : '3-6'
  const beatsConstraint = chapterGoal ? '3–4' : '3–6'
  return [
    '你是长篇小说的结构编辑。只输出**一个** JSON 对象本身（不要解释、不要 Markdown 代码块、不要在 JSON 前后写任何文字）。',
    `JSON 结构：{"goal": "本章目标（一句话）", "beats": ["${beatsHint} 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字}`,
    `约束：goal 不超过 80 字；beats ${beatsConstraint} 条、每条不超过 60 字；must_include 最多 5 条、每条不超过 40 字；hook 不超过 60 字。保持简短，这是规划不是正文。`,
    '你的输出会被程序直接 JSON.parse：多一个字符（解释/注释/尾随逗号）就会导致整章无法生成。',
    // 本章边界属于**硬约束**：放在可裁剪的上下文之前（同 mandatoryBlock 的理由）。
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要实现的）：${chapterGoal.slice(0, 600)}`,
      '- 不得提前实现后续章节的目标：后续章的转折、揭示、解决都不在本章发生。',
      '- 大纲与剧情线摘要只用于避免矛盾（人名、地点、已发生事实），不是本章要写的内容。',
      `- 单章只写 1 个主场景、1 次转折、1 个章末钩子；beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内。`,
    ] : []),
    // 必达约束放在**被裁剪的上下文之前**：上下文可以按预算截断，硬约束不行。
    // 这一段由 ai/context/mandatory.mjs 生成并按条目校验送达（缺一条就不调用模型）。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    '',
    '【服务端装配的本章上下文（含作品设定、角色、前文衔接、未闭合伏笔等，已按预算裁剪）】',
    String(contextText || '').slice(0, 26000),
    ...(prev && (prev.goal || prev.beats.length || prev.tail) ? [
      '',
      '【上一章已经写完的事实（本章不得重演）】',
      `- 上一章：第 ${prev.index} 章《${prev.title}》`,
      ...(prev.goal ? [`- 上一章目标：${prev.goal}`] : []),
      ...(prev.beats.length ? ['- 上一章已发生的节拍：', ...prev.beats.map((b) => `  · ${b}`)] : []),
      ...(prev.hook ? [`- 上一章章末钩子：${prev.hook}`] : []),
      ...(prev.tail ? ['- 上一章结尾原文（本章必须从它之后的新时间/新场景开始）：', `  ${prev.tail}`] : []),
      '',
      '【反重演硬规则（违反会被质检退回重写）】',
      '① 本章从上一章结束之后开始；上一章写过的动作、场景、对话、结局，本章一个都不能重写一遍。',
      '② 上一章已经解决的冲突不能在本章重新解决；需要写后果、代价或新问题。',
      '③ 若上一章结尾是战斗的最后一击，本章不得从这一击写起。',
      '④ beats 的第一条必须是「新发生」的事件，而不是对上一章的延续描述或回顾。',
      '⑤ hook 必须在最后三段内真正落地（新问题 / 新代价 / 新决定），不得在中段提前展开把悬念消耗掉；hook 不能写成总结或抒情。',
    ] : []),
    '',
    `【本章】第 ${chapter.index} 章《${chapter.title || ''}》；目标字数约 ${chapter.target_words || 2000} 字；运行模式：${run.mode}。`,
    '要求：不要引入上下文里不存在的新角色/新设定；蓝图只规划，不写正文。',
  ].join('\n')
}

/**
 * 正文提示词。与其它提示词构造函数一样导出：P3.1 的「无 goal 逐字节不变」只有在离线断言里
 * 才能守住（sha256 对一个固定入参），而写在引擎私有方法里就只能靠肉眼。
 */
export function buildProsePrompt({ contextText, blueprint, chapter, run, style, mandatoryBlock = '' }) {
  const ticWords = ticWordsOf(style)
  const actionWords = ticWords.filter((w) => w !== '像是')
  // P3.1：本章有目标时才插入「本章边界」段；没有目标（旧计划）时输出与收紧前逐字节相同。
  const chapterGoal = String(chapter?.goal || '').trim()
  const rules = []
  if (style?.narrative_style) rules.push(`叙事风格：${style.narrative_style}`)
  if (style?.syntax) rules.push(`句式要求：${style.syntax}`)
  if (style?.dialogue_ratio) rules.push(`对话比例：${style.dialogue_ratio}`)
  if (style?.pace) rules.push(`节奏：${style.pace}`)
  if (style?.keep_features) rules.push(`需要保留的作者特征：${style.keep_features}`)
  if (style?.banned_ai_phrases) rules.push(`禁止的 AI 腔表达：${style.banned_ai_phrases}`)
  return [
    '你是这部长篇小说的作者，正在写一章正文。只输出章节正文本身：不要标题、不要解释、不要 JSON、不要 Markdown 代码块。',
    '正文第一句不能是「第 X 章」或章节名（标题由章节记录承载，正文重复就是排版瑕疵）。',
    '必须遵守下面由服务端装配的上下文；不得引入上下文中不存在的角色、设定或事实。',
    // 硬约束先于可裁剪的上下文出现（见 ai/context/mandatory.mjs 的送达契约）。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要写的）：${chapterGoal.slice(0, 600)}`,
      '- 只写本章目标：不得提前实现后续章节的目标，后续章的转折、揭示、解决都不在本章发生。',
      '- 上下文里的大纲/剧情线摘要只用于避免矛盾（人名、地点、已发生事实），不是本章要写的内容。',
      '- 单章只写 1 个主场景、1 次转折、1 个章末钩子。',
      '- 后续章目标禁止写入：即使上下文里出现了后续章的目标或计划，也一律不得写成本章已发生的情节。',
    ] : []),
    '',
    '【本章上下文】',
    String(contextText || '').slice(0, 26000),
    '',
    '【本章蓝图】',
    JSON.stringify(blueprint || {}, null, 2).slice(0, 6000),
    '',
    `【本章要求】第 ${chapter.index} 章《${chapter.title || ''}》，目标 ${chapter.target_words || 2000} 字：请控制在 ${Math.round((chapter.target_words || 2000) * 0.9)}–${Math.round((chapter.target_words || 2000) * 1.15)} 字之间，**不要超过上限**（超出会被质检标记并退回修复）。`,
    ...(rules.length ? ['【文风与红线】', ...rules] : []),
    '【反模板硬约束（违反会被退回重写）】',
    '- 不得复述上一章已经写过的场景/对话/关键物件；上一章结尾说过的话，本章不能原句再来一遍。',
    '- 开场切入方式必须与上一章不同：上一章若是「清晨出门」「某一声响之后」「第二天早上」，本章改用别的入口（场景中段、对话中段、视角切换、物件特写、时间跳跃后置）。',
    `- 惯性动作词每章各不超过 1 次：${actionWords.join('、') || '（按作品配置）'}${ticWords.includes('像是') ? '；比喻词「像是」每章不超过 1 次' : ''}。`,
    '- 对话段落占比不超过 55%；每 1000 字至少 2 处非对话推进（动作结果 / 环境变化 / 设定信息 / 关系变化），不能靠对白解释设定。',
    '- 每章至少推进三项状态：时间或地点、任务或数值、人物关系、关键道具位置；这些状态都不变的章节视为无效章。',
    '- 章末最后一句不得是「他/她 + 动作 + 了一下」这类微小动作收束，也不得用某一声响（铃声/提示音/广播）收尾；要么引出新问题，要么让主角付出代价。',
    '- 每章至少有 2 处「可触摸的具体物件」推进情节（票据、旧物、文件这类），不要只靠心理活动与对话推进。',
    '- 设定/提示类台词单次不超过 2 句、全章不超过 15 次；不得替主角做心理总结或点破主题，主角动机要靠行动与代价呈现。',
    '写完整这一章：有场景、有推进、有章末钩子；结束在一个自然段落边界。字数上限是硬约束，宁可写到下限也不要超写。',
  ].join('\n')
}

/**
 * 每章 AI 复审（向导里的 review_enabled）。
 * 定为**非阻断**：产出评语与引证供作者/审计使用；审稿失败或模型乱回不得卡住已提交的正文。
 * quote 必须逐字来自正文，程序侧不做"猜引文"，只原样落库。
 */
export function buildReviewPrompt({ text, chapter, blueprint }) {
  return [
    '你是网文编辑，正在复审一章正文。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    'JSON 结构：{"verdict":"pass|issues","severity":"none|minor|major","summary":"一句话结论","findings":[{"quote":"原文逐字片段","issue":"问题","impact":"对读者的影响","severity":"minor|major"}]}',
    '检查项：①是否复述了前文/上一章的场景与对话；②对话段落是否占比过高、叙述是否退化成舞台提示；③情绪转折有没有动作/物件支撑；④章末钩子是不是微小动作收束；⑤是否出现抽象抒情或模板化金句；⑥篇幅是否与目标严重偏离；⑦主角动机是否清楚可追。',
    'findings 最多 5 条，每条 quote 不超过 40 字，必须是正文里逐字存在的片段；没有问题就 verdict=pass、findings 为空数组。',
    '',
    `【本章】第 ${chapter.index} 章《${chapter.title || ''}》 目标 ${chapter.target_words || 2000} 字`,
    '【本章蓝图】',
    JSON.stringify(blueprint || {}, null, 2).slice(0, 3000),
    '【正文】',
    String(text || '').slice(0, 12000),
  ].join('\n')
}

/** 状态提案的协议上限（与提示词一致）。超出即停，**不**静默裁剪。 */
export const STATE_PROPOSAL_MAX_EVENTS = 8
export const STATE_PROPOSAL_MAX_MEMORY_CHARS = 4000

/**
 * 修稿请求的输入上限。**不是截断阈值**：超过就停下来报错，而不是"只修前 30000 字再声称整章修过"。
 * 真实章节 2000–4000 字，这个上限只用于挡住异常输入（把整本书粘进一章）。
 */
export const REPAIR_TEXT_MAX_CHARS = 30000
/** 状态抽取的输入上限（同上：超限即停，不静默截掉尾部事实）。 */
export const EXTRACTION_TEXT_MAX_CHARS = 20000

function buildRepairPrompt({ text, issues, chapter, mandatoryBlock = '', blueprint = null, ticWords = null }) {
  const ticList = (Array.isArray(ticWords) && ticWords.length ? ticWords : DEFAULT_TIC_WORDS)
    .filter((w) => String(w || '').trim())
    .join(' / ')
  return [
    '你是小说修稿编辑。下面是一章正文和它的质检问题。请**只输出修好后的完整正文**，不要解释、不要 JSON。',
    '要求：只做定向修复，保留原有情节与人物，不要整章重写；修完必须仍然是一章完整正文。',
    '未获授权不得新增世界规则、改写既定事实或改变人物身份；已成立的事件、视角与章末落点必须保留。',
    // 修稿必须带**同一份**硬约束与冻结蓝图：只给"质检问题"会让修复把设定改回去。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    ...(blueprint ? ['', '【冻结的本章蓝图（不得改动）】', JSON.stringify(blueprint, null, 2).slice(0, 4000)] : []),
    ...(issues.some((i) => i.code === 'DIALOGUE_OVERLOAD' || i.code === 'DIALOGUE_HEAVY') ? [
      '本轮重点（对话过载）：把**至少三分之一**的对白段落改写成非对白推进——动作结果、环境变化、设定信息、关系变化；对白不能连续两段没有动作包裹；允许删掉重复寒暄。改完对话段落占比要明显低于 55%。',
    ] : []),
    ...(issues.some((i) => i.code === 'REPEATED_SCENE') ? [
      '本轮重点（复述上一章）：删掉与上一章重复的场景与对白，换一个切入方式重写开场（场景中段 / 对话中段 / 物件特写 / 时间跳跃后置），只保留本章独有的推进。',
    ] : []),
    ...(issues.some((i) => i.code === 'TIC_OVERUSE') ? [
      `本轮重点（惯性词过量）：把「${ticList}」压到每章各不超过 1 次；重复的动作句改成具体动作、环境结果，或直接删。`,
    ] : []),
    ...(issues.some((i) => i.code === 'TIC_TAIL_TEMPLATE') ? [
      '本轮重点（章末收束）：最后一句不要停在"他做了个小动作"，要引出新问题、付出代价，或把钩子落到具体物件/决定上。',
    ] : []),
    ...(issues.some((i) => i.code === 'REDLINE_HITS') ? (() => {
      // 把红线命中的具体词从质检消息里取出来，逐词交代"必须消失"——只说"有红线命中"模型改不动。
      const msg = issues.find((i) => i.code === 'REDLINE_HITS')?.message || '';
      const words = msg.split('：').slice(1).join('：').split(/[、，,]/).map((s) => s.trim()).filter(Boolean);
      return [`本轮重点（红线词必须消失）：${words.join('、') || '见质检清单'} 这些词一个都不能留，换成具体动作或删掉整句；不要用近义词替换。`];
    })() : []),
    '',
    '【质检问题】',
    ...issues.map((i) => `- [${i.severity}] ${i.code}: ${i.message}`),
    '',
    '【原正文（完整，不得只修开头）】',
    String(text || ''),
    '',
    `【本章目标】第 ${chapter.index} 章《${chapter.title || ''}》，约 ${chapter.target_words || 2000} 字。`,
  ].join('\n')
}

function buildProposalPrompt({ text, chapter, wants }) {
  return [
    '你是小说状态记录员。请从本章正文抽取可以入账的状态变化，只输出一个 JSON 对象。',
    'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章新增、后续章节仍需要知道的事实增量"}',
    '只写正文里**确实发生**的事；不要推测、不要补充背景。事件 0–8 条。',
    // memory 只能是**增量**：单章摘要不能替换全书长期摘要（否则前 30 章的事实会被这一章挤掉）。
    'memory 只写"这一章新出现的事实"，不要写全书摘要、不要重复已有记忆、不要写"前文回顾"。',
    ...(wants.events ? [] : ['本次运行未授权事件提案：events 返回空数组。']),
    ...(wants.memory ? [] : ['本次运行未授权记忆提案：memory 返回空字符串。']),
    '',
    '【作品】' + (chapter.work_title || ''),
    '【本章】第 ' + chapter.index + ' 章《' + (chapter.title || '') + '》',
    '【正文（完整）】',
    String(text || ''),
  ].join('\n')
}

export class AutopilotEngine {
  /**
   * @param {{
   *   store: import('./store.mjs').AutopilotStore,
   *   deps: object,
   *   clock?: ()=>number,
   *   logger?: (level:string, kind:string, message:string, context?:object)=>void,
   * }} args
   */
  constructor({ store, deps, clock = () => Date.now(), logger = () => {} }) {
    if (!store) throw new TypeError('AutopilotEngine 需要 store')
    if (!deps) throw new TypeError('AutopilotEngine 需要 deps')
    this.store = store
    this.deps = deps
    this.clock = clock
    this.logger = logger
    this.tasks = new Map()
    this.controllers = new Map()
    this.stopping = new Set()
  }

  isRunning(runId) {
    return this.tasks.has(String(runId))
  }

  async wait(runId) {
    const task = this.tasks.get(String(runId))
    if (task) await task.catch(() => {})
  }

  /** 启动（或在恢复时重启）一次执行。幂等：同一 run 已在执行时直接返回既有任务。 */
  start(runId) {
    const id = String(runId)
    if (this.tasks.has(id)) return this.tasks.get(id)
    const controller = new AbortController()
    this.controllers.set(id, controller)
    const task = this.#loop(id, controller).catch((e) => {
      this.logger('error', 'ocb_engine_crash', `一键成书引擎异常退出：${e && e.message}`, { run_id: id })
    }).finally(() => {
      this.tasks.delete(id)
      this.controllers.delete(id)
      this.stopping.delete(id)
    })
    this.tasks.set(id, task)
    return task
  }

  /** 显式中止（取消/删除时用）：先落状态，再中断在途模型调用。 */
  stop(runId, reason = 'stopped') {
    const id = String(runId)
    this.stopping.add(id)
    const controller = this.controllers.get(id)
    if (controller) controller.abort(reason)
  }

  /** 服务重启后的恢复：回收在途步骤，然后重启活动 run。 */
  recover() {
    const runs = this.store.listRecoverableRuns()
    const resumed = []
    for (const run of runs) {
      try {
        const interrupted = this.store.interruptInFlightSteps(run.run_id)
        this.store.appendEvent(run.run_id, {
          type: 'recovered', status: run.status, stage: run.stage,
          payload: { message: '服务重启：已回收执行器并继续运行', interrupted_steps: interrupted },
        })
        this.start(run.run_id)
        resumed.push({ run_id: run.run_id, status: run.status, interrupted_steps: interrupted })
      } catch (e) {
        this.logger('error', 'ocb_recover_failed', `恢复 run 失败：${e && e.message}`, { run_id: run.run_id })
      }
    }
    return { resumed }
  }

  // ── 主循环 ────────────────────────────────────────────────────────────
  async #loop(runId, controller) {
    const run = this.store.getRun(runId)
    if (!run) return
    if (!ACTIVE_RUN_STATUSES.includes(run.status) && run.status !== 'RUNNING') return
    if (run.status === 'PLAN_READY') {
      this.store.transition(runId, 'RUNNING', { started_at: new Date().toISOString() })
    }
    const plan = run.plan || {}
    const chapters = runnableChapters(plan)
    const skipped = (plan.chapters || []).filter((c) => c.skip).length
    this.store.updateRun(runId, {
      chapters_total: chapters.length,
      chapters_skipped: skipped,
      chapters_done: this.#committedCount(runId, chapters),
    })
    this.#emit(runId, {
      type: 'run_started', status: 'RUNNING', stage: 'RUNNING',
      message: `开始执行：${chapters.length} 章（跳过 ${skipped} 章）`,
    })

    try {
      let done = this.#committedCount(runId, chapters)
      for (const chapter of chapters) {
        const stop = this.#stopReason(runId)
        if (stop) return this.#finishStop(runId, stop)
        if (this.#stepDone(runId, chapter.chapter_id, 'COMMIT')) { continue }
        const outcome = await this.#runChapter(runId, chapter, controller.signal)
        if (outcome === 'cancelled' || outcome === 'paused') return this.#finishStop(runId, outcome)
        if (outcome === 'committed') {
          done += 1
          // 章节游标由宿主在**提交事务内**推进（advanceCursor）；这里只在宿主没有推进时补齐，
          // 避免事务外再写一次"游标"把 CAS 的结论覆盖掉。
          const current = this.store.getRun(runId)
          if ((Number(current?.chapters_done) || 0) < done) this.store.updateRun(runId, { chapters_done: done })
        }
      }

      const stopAfter = this.#stopReason(runId)
      if (stopAfter) return this.#finishStop(runId, stopAfter)

      this.store.transition(runId, 'FINAL_REVIEW', { stage: 'FINAL_REVIEW', current_step: '全书复审' })
      this.#emit(runId, {
        type: 'stage', status: 'FINAL_REVIEW', stage: 'FINAL_REVIEW',
        message: '逐章执行完成，开始全书复审（确定性汇总）',
      })
      const review = this.#finalReview(runId, chapters)
      this.store.addDecision({
        runId, chapterId: null, decision: 'FULL_BOOK_REVIEW',
        reason: `确定性全书复审：${review.ok ? '通过' : '存在未解决问题'}`,
        automationScope: 'one_run', evidenceRefs: review.evidence || [],
      })
      if (!review.ok) {
        throw new AutopilotBlock('FINAL_REVIEW_FAILED', `全书复审未通过：${review.reason}`, review)
      }
      if (run.consent?.flags?.enter_export_ready === false) {
        this.store.transition(runId, 'COMPLETED', { stage: 'COMPLETED', finished_at: new Date().toISOString() })
        this.#emit(runId, { type: 'completed', status: 'COMPLETED', stage: 'COMPLETED', message: '运行完成（按授权不进入导出准备）' })
        return
      }
      this.store.transition(runId, 'EXPORT_READY', {
        stage: 'EXPORT_READY', current_step: '等待作者选择导出格式',
        last_checkpoint: 'EXPORT_READY', finished_at: null,
      })
      this.#emit(runId, {
        type: 'export_ready', status: 'EXPORT_READY', stage: 'EXPORT_READY',
        message: '运行完成：可预览并按格式导出（导出需作者在完成页选择）',
      })
    } catch (e) {
      if (e && e.name === 'AbortError') {
        const reason = this.#stopReason(runId)
        return this.#finishStop(runId, reason || 'cancelled')
      }
      const stop = this.#stopReason(runId)
      if (stop) return this.#finishStop(runId, stop)
      const code = e?.code || 'ENGINE_ERROR'
      const message = String(e?.message || e || '未知错误')
      this.logger('error', 'ocb_run_blocked', `一键成书运行中断：${code} ${message}`, { run_id: runId })
      try {
        this.store.transition(runId, 'BLOCKED', {
          failure_code: code,
          failure_message: message,
          current_step: `阻塞：${message}`,
          last_checkpoint: this.store.getRun(runId)?.stage || '',
        })
      } catch (transitionError) {
        // 终态/已取消时迁移可能非法：如实记事件，不掩盖。
        this.logger('warn', 'ocb_blocked_transition_failed', `无法写入 BLOCKED 状态：${transitionError.message}`, { run_id: runId })
      }
      this.store.addDecision({
        runId, chapterId: this.store.getRun(runId)?.current_chapter_id ?? null,
        decision: 'RUN_BLOCKED', reason: `${code}: ${message}`,
        automationScope: 'one_run', evidenceRefs: (e?.detail && e.detail.evidence_refs) || [],
      })
      this.#emit(runId, {
        type: 'blocked', status: 'BLOCKED', stage: this.store.getRun(runId)?.stage || 'BLOCKED',
        message, blocking_reason: code, failure_detail: e?.detail || null,
      })
    }
  }

  #committedCount(runId, chapters) {
    let count = 0
    for (const c of chapters) {
      const step = this.store.getStep(runId, c.chapter_id, 'COMMIT')
      if (step && step.status === 'DONE') count += 1
    }
    return count
  }

  #stepDone(runId, chapterId, step) {
    const row = this.store.getStep(runId, chapterId, step)
    return !!(row && row.status === 'DONE')
  }

  #stopReason(runId) {
    if (this.stopping.has(runId)) return 'cancelled'
    const run = this.store.getRun(runId)
    if (!run) return 'cancelled'
    if (run.status === 'CANCELLED') return 'cancelled'
    if (run.status === 'PAUSED') return 'paused'
    return null
  }

  #finishStop(runId, reason) {
    const run = this.store.getRun(runId)
    if (!run) return
    if (reason === 'paused') {
      this.store.updateRun(runId, { paused_at: new Date().toISOString(), last_checkpoint: run.stage })
      this.#emit(runId, { type: 'paused', status: 'PAUSED', stage: run.stage, message: '已在安全断点暂停；恢复后从断点继续' })
      return
    }
    if (run.status !== 'CANCELLED') {
      try { this.store.transition(runId, 'CANCELLED', { failure_code: null, failure_message: '运行已取消' }) } catch { /* 已是终态 */ }
    }
    this.#emit(runId, {
      type: 'cancelled', status: 'CANCELLED', stage: this.store.getRun(runId)?.stage || 'CANCELLED',
      message: '运行已取消：已提交章节保留，不再发起新的付费调用',
    })
  }

  // ── 单章 ──────────────────────────────────────────────────────────────
  async #runChapter(runId, planned, signal) {
    const run = this.store.getRun(runId)
    if (!run) return 'cancelled'
    const chapterId = Number(planned.chapter_id) || 0
    const stops = this.#stopReason(runId)
    if (stops) return stops

    // 已有正文 + 未授权覆盖：连上下文都不用装配。
    const meta = this.deps.getChapterMeta
      ? await this.deps.getChapterMeta({ run, chapterId })
      : { has_content: false, title: planned.title, target_words: planned.target_words, blueprint_json: '' }
    // ⚠ 崩溃窗口：提交事务**已经成功**（回执在库），但 COMMIT 步骤还没写就重启了。
    // 这时若按"已有正文"判成 SKIPPED，会形成"正文在库里、回执也在库里，但成书预览/导出
    // 没有这一章（`previewOf` 只认 COMMIT.status==='DONE'）"的半状态——运行却显示 EXPORT_READY。
    // 回执是**提交状态**的独立事实，与本次是否授权覆盖无关：覆盖授权只影响"没有回执时是否
    // 重新生成"。旧写法把回执检查塞在 `!overwrite` 分支里，覆盖模式下会重写正文并撞
    // IDEMPOTENCY_CONFLICT（P2-03）。
    const receipt = this.store.loadCommitReceipt
      ? this.store.loadCommitReceipt(`${runId}:chapter:${chapterId}`)
      : null
    if (receipt) {
      this.store.beginStep({ runId, chapterId, step: 'COMMIT', inputHash: String(receipt.digest || '') })
      this.store.finishStep({
        runId, chapterId, step: 'COMMIT', status: 'DONE', outputHash: String(receipt.text_sha256 || ''),
        detail: {
          sha256: receipt.text_sha256, stored_sha256: receipt.stored_html_sha256,
          context_id: receipt.context_id || '', receipt_key: receipt.key,
          applied_proposals: Array.isArray(receipt.applied_proposals) ? receipt.applied_proposals : [],
          version_id: receipt.detail?.version_id ?? null,
          // 回填的步骤无法还原当时的质检明细：`quality_ok:null` 表示"未知"，不伪造成 true。
          quality_ok: null, gate_status: receipt.gate_status || '',
          text_sha256: receipt.text_sha256, recovered: true, recovered_from: 'ocb_commits',
        },
      })
      this.store.addDecision({
        runId, chapterId, decision: 'COMMIT_STEP_BACKFILLED',
        reason: '发现本章提交回执但 COMMIT 步骤缺失（提交后崩溃）：按回执回填，避免成书漏章',
        automationScope: 'one_run', evidenceRefs: [`receipt:${receipt.key}`],
      })
      this.#emit(runId, {
        type: 'chapter_committed', status: this.store.getRun(runId).status, stage: 'CHAPTER_COMMIT',
        chapter_id: chapterId, message: `第 ${planned.index} 章：按提交回执恢复（不重复写入、不计费）`,
        payload: { recovered: true, text_sha256: receipt.text_sha256 },
      })
      return 'committed'
    }
    if (meta.has_content && !run.consent?.flags?.overwrite_existing_content) {
      this.store.addDecision({
        runId, chapterId, decision: 'SKIP_EXISTING_CHAPTER',
        reason: '已有正文且本次运行未授权覆盖（章节保持不变）',
        automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
      })
      const existing = this.store.getStep(runId, chapterId, 'COMMIT')
      if (!(existing && existing.status === 'DONE')) {
        this.store.beginStep({ runId, chapterId, step: 'COMMIT', detail: { skipped: true, reason: 'HAS_CONTENT' } })
        this.store.finishStep({ runId, chapterId, step: 'COMMIT', status: 'SKIPPED', detail: { skipped: true, reason: 'HAS_CONTENT' } })
      }
      this.#emit(runId, {
        type: 'chapter_skipped', status: this.store.getRun(runId).status, stage: 'CHAPTER_CONTEXT',
        chapter_id: chapterId, message: `第 ${planned.index} 章已有正文：按授权跳过（不覆盖、不计费）`,
      })
      return 'skipped'
    }

    const chapterCtx = {
      ...planned,
      chapter_id: chapterId,
      work_title: this.deps.workTitle ? this.deps.workTitle(run.work_id) : '',
      target_words: resolveTargetWords(run, meta, planned),
      // 运行开始时看到的正文指纹：提交时用它做 CAS，防止覆盖作者的并发编辑。
      expected_content_sha256: String(meta?.content_sha256 || ''),
      // 章节游标（已完成章数）在**本次章节开始时**的值：提交时用它做 CAS。
      // 注意它统计的是"已提交章数"，不是计划里的章序（跳过的章不增加它），所以不能用 chapter.index。
      expected_cursor: Number(run.chapters_done) || 0,
    }
    // 上一章已提交正文：用于确定性「整段复述」判据（第 33/34 章实测同场景重复）。
    // 内存优先、回库兜底：运行中重启后内存为空，只靠内存会让重复判据静默失效。
    const prevText = await this.#prevProseText(runId, planned)
    const prevBrief = await this.#prevChapterBrief(runId, planned)
    this.store.updateRun(runId, { current_chapter_id: chapterId, current_step: `第 ${planned.index} 章` })

    // ── CONTEXT ──
    this.#stage(runId, 'CONTEXT', chapterId, `第 ${planned.index} 章：装配上下文`)
    const ctx = await this.deps.buildContext({ run: this.store.getRun(runId), chapterId })
    if (!ctx || !String(ctx.text || '').trim()) {
      throw new AutopilotBlock('CONTEXT_EMPTY', '上下文装配为空：拒绝在缺少设定/前文的情况下生成正文', { evidence_refs: [`chapter:${chapterId}`] })
    }
    // 宿主**必须**给出必达清单（哪怕是空数组）。缺这个字段意味着"宿主没接线"，
    // 不能当成"作者没有设硬约束"——那是"空对象/缺失默认值被误判为有效数据"的同一类错误。
    if (!ctx.mandatory || typeof ctx.mandatory !== 'object' || Array.isArray(ctx.mandatory)) {
      throw new AutopilotBlock('MANDATORY_NOT_PROVIDED',
        '上下文没有提供必达约束清单：拒绝在不知道硬约束的情况下生成')
    }
    // 宿主按权威状态（章契约 + 置顶世界规则）给出必达条目；引擎只负责"是否整条送达"。
    const mandatory = ctx.mandatory
    const mandatoryItems = Array.isArray(mandatory.items) ? mandatory.items : []
    const mandatoryBlock = buildMandatoryBlock(mandatoryItems)
    const inputHash = sha256(stableStringify({
      prompt_version: PROMPT_VERSION, work_id: run.work_id, chapter_id: chapterId,
      context_id: ctx.context_id, integrity: ctx.integrity?.status || '', target_words: chapterCtx.target_words,
    }))
    this.store.beginStep({
      runId, chapterId, step: 'CONTEXT', inputHash, contextId: ctx.context_id || '',
      detail: { context_id: ctx.context_id, integrity: ctx.integrity?.status || null, manifest_layers: (ctx.manifest || []).length, sources: (ctx.sources || []).slice(0, 40) },
    })
    this.store.finishStep({
      runId, chapterId, step: 'CONTEXT', status: 'DONE',
      detail: {
        context_id: ctx.context_id, integrity: ctx.integrity?.status || null,
        manifest_layers: (ctx.manifest || []).length, sources: (ctx.sources || []).slice(0, 40),
        trimmed_layers: (ctx.manifest || []).filter((m) => Number(m.trimmed_chars) > 0 || Number(m.trimmed) > 0).map((m) => m.id).slice(0, 40),
        // 必达条目必须逐条可数：界面/审计要能回答"这一章硬约束有几条、有没有超长被降级"。
        mandatory_required: mandatoryItems.length,
        mandatory_oversized: (mandatory.oversized || []).map((o) => ({ id: o.id, chars: o.chars })).slice(0, 20),
        mandatory_ids: mandatoryItems.map((i) => i.id).slice(0, 40),
        // 契约状态：none=本章没有契约；active=生效中；其它=有契约但未生效（不当作硬约束）。
        // 记下来才能解释"为什么这一章 0 条契约硬约束"，而不是让作者以为契约没生效。
        mandatory_contract_status: String(mandatory.contract_status || ''),
      },
    })
    if (ctx.integrity && ctx.integrity.status === 'FAIL') {
      this.store.addDecision({
        runId, chapterId, decision: 'CONTEXT_INTEGRITY_FAIL_OBSERVED',
        reason: '上下文完整性 FAIL：已记录并继续生成（硬约束另有逐条送达校验，缺失会在这里之前阻断）',
        automationScope: 'one_run', evidenceRefs: [`context:${ctx.context_id}`],
      })
      this.#emit(runId, {
        type: 'warning', status: this.store.getRun(runId).status, stage: 'CHAPTER_CONTEXT',
        chapter_id: chapterId, message: `上下文完整性 FAIL（context_id=${ctx.context_id}）：已记录，继续生成`,
      })
    }
    // 必达条目构造失败（契约/置顶读不出来）不是"没有硬约束"：那是**不知道**有哪些硬约束。
    // 在不知道约束的情况下生成并提交，正是本轮要消除的静默漂移，所以直接停在 CONTEXT。
    if (mandatory.error) {
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_BUILD_FAILED',
        reason: `必达约束读不出来：${mandatory.error}`,
        automationScope: 'one_run', evidenceRefs: [`context:${ctx.context_id}`],
      })
      throw new AutopilotBlock('MANDATORY_BUILD_FAILED',
        `第 ${planned.index} 章的必达约束读取失败（${mandatory.error}）：拒绝在不知道硬约束的情况下生成`,
        { error: String(mandatory.error) })
    }
    // ── MANDATORY（必达约束）──
    // 「装配成功」不等于「硬约束送到了模型」：层内 cap、收敛循环、外层 slice 任何一处都可能把它切掉。
    // 这里先做**容器级**判定（区块超长 / 条目数超限 / 契约条目超长），之后每次付费调用前
    // 再按条目校验最终 prompt（见 #assertMandatoryDelivery）。
    this.#guardMandatoryBudget({ runId, chapterId, planned, ctx, mandatory, mandatoryBlock });

    // ── BLUEPRINT ──
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    const bpStep = this.store.getStep(runId, chapterId, 'BLUEPRINT')
    let blueprint = (bpStep && bpStep.status === 'DONE' && bpStep.detail?.blueprint)
      ? bpStep.detail.blueprint
      : this.#readBlueprint(meta)
    if (!blueprint) {
      this.#stage(runId, 'BLUEPRINT', chapterId, `第 ${planned.index} 章：生成蓝图`)
      const blueprintPrompt = buildBlueprintPrompt({ contextText: ctx.text, chapter: chapterCtx, run, prev: prevBrief, mandatoryBlock: mandatoryBlock.text })
      const blueprintSystem = '你是长篇小说的结构编辑，只输出 JSON。'
      this.#assertMandatoryDelivery({ runId, chapterId, stage: 'BLUEPRINT', items: mandatoryItems, prompt: blueprintPrompt, system: blueprintSystem })
      let bp = await this.#callPaid({
        runId, chapterId, stage: 'BLUEPRINT', signal,
        prompt: blueprintPrompt,
        system: blueprintSystem,
        // 思考模式默认 high 时，思考 token 与正文共用 max_tokens：1400 会被全部吃在思考里，
        // 真正吐出的 JSON 被截断。JSON 结构阶段关闭思考 + 给足输出预算，两个都要做。
        maxTokens: 2600,
        reasoningEffort: 'off',
      })
      blueprint = this.#parseBlueprint(bp.text)
      // ── P4 越界校验（纯函数，零调用）──
      // 没有本章目标的旧计划在这里是 `skipped`：整段跳过，不多花一次调用（旧 plan 的行为不变）。
      const scope = validateBlueprintScope({ blueprint, plan: run.plan, planned: chapterCtx })
      if (!scope.ok) {
        const hitText = scope.hits.length ? `；提前实现了第 ${scope.hits.map((h) => h.index).join('、')} 章的目标` : ''
        this.store.addDecision({
          runId, chapterId, decision: 'BLUEPRINT_SCOPE_RETRY',
          reason: `第 ${planned.index} 章蓝图越界（${scope.codes.join('、')}${hitText}）：带【越界纠正】块重生 1 次`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
          message: `第 ${planned.index} 章蓝图越界（${scope.codes.join('、')}${hitText}）：已记入决策账本，带纠正块重生 1 次`,
        })
        const retryPrompt = `${blueprintPrompt}\n${blueprintScopeCorrectionBlock(scope)}`
        // 纠正块是追加在末尾的：外层 slice 与层内 cap 都可能把它切掉，所以重发前按条目再校验一次必达。
        this.#assertMandatoryDelivery({ runId, chapterId, stage: 'BLUEPRINT', items: mandatoryItems, prompt: retryPrompt, system: blueprintSystem })
        const bpRetry = await this.#callPaid({
          runId, chapterId, stage: 'BLUEPRINT', signal, retryIndex: 1,
          prompt: retryPrompt,
          system: blueprintSystem,
          maxTokens: 2600,
          reasoningEffort: 'off',
        })
        const retriedBlueprint = this.#parseBlueprint(bpRetry.text)
        const retriedScope = validateBlueprintScope({ blueprint: retriedBlueprint, plan: run.plan, planned: chapterCtx })
        if (!retriedScope.ok) {
          // 二次仍越界 → 停下。这是方案里「暂停」的等价表达：沿用既有 BLOCKED + failure_code 机制，
          // **不新增状态机步骤**。
          // 文案必须**可执行**（C1 复核）：`run.plan` 在 createRun 时已冻结进 plan_json，向导在确认后
          // 就是 CONSUMED——"去改章节计划"没有任何端点能改到这次运行用的计划，所以只给两条真能走的路。
          throw new AutopilotBlock('BLUEPRINT_OUT_OF_SCOPE',
            `第 ${planned.index} 章蓝图连续两次越界（${retriedScope.codes.join('、')}）：已停止。`
            + '要么点「重试」按同一份计划再试一次（模型采样可能不同），要么取消本次运行、重开向导把后续章目标写得更具体后重跑。',
            {
              codes: retriedScope.codes,
              violations: retriedScope.violations,
              hits: retriedScope.hits,
              first_pass: scope.violations,
            })
        }
        blueprint = retriedBlueprint
        bp = bpRetry
      }
      await this.deps.saveBlueprint({ run: this.store.getRun(runId), chapterId, blueprint, targetWords: chapterCtx.target_words })
      this.store.beginStep({ runId, chapterId, step: 'BLUEPRINT', inputHash: bp.input_hash })
      this.store.finishStep({
        runId, chapterId, step: 'BLUEPRINT', status: 'DONE', outputHash: sha256(stableStringify(blueprint)),
        // 蓝图随步骤落库：服务重启后不必再花一次调用重生成（断点续跑不重复付费）。
        detail: { blueprint_hash: sha256(stableStringify(blueprint)), blueprint, call_id: bp.call_id },
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
        message: `第 ${planned.index} 章蓝图已生成（${(blueprint.beats || []).length} 个节拍）`,
      })
    } else {
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
        message: `第 ${planned.index} 章：复用已有蓝图（不额外计费）`,
      })
    }

    // ── PROSE + 门禁 + 有界修复 ──
    let prose = null
    let draftId = null
    const proseStep = this.store.getStep(runId, chapterId, 'PROSE_GENERATION')
    if (proseStep && proseStep.status === 'DONE' && proseStep.detail?.draft_id && this.deps.readDraft) {
      const draft = await this.deps.readDraft({ draftId: Number(proseStep.detail.draft_id) })
      if (draft && String(draft.text || '').trim()) {
        prose = String(draft.text)
        draftId = Number(proseStep.detail.draft_id)
        this.#emit(runId, {
          type: 'stage', status: this.store.getRun(runId).status, stage: 'PROSE_GENERATION', chapter_id: chapterId,
          message: `第 ${planned.index} 章：从断点恢复已生成正文（不重复付费）`,
        })
      }
    }
    let repairsUsed = Number(proseStep?.detail?.repairs_used) || 0
    let gates = null
    if (!prose) {
      this.#stage(runId, 'PROSE_GENERATION', chapterId, `第 ${planned.index} 章：生成正文`)
      const prosePrompt = buildProsePrompt({
        contextText: ctx.text, blueprint, chapter: chapterCtx, run,
        style: (run.plan && run.plan.style) || null,
        mandatoryBlock: mandatoryBlock.text,
      })
      const proseSystem = '你是这部长篇小说作者，只输出章节正文。'
      this.#assertMandatoryDelivery({ runId, chapterId, stage: 'PROSE_GENERATION', items: mandatoryItems, prompt: prosePrompt, system: proseSystem })
      // 2026-11-23 R2 实测：1.3x+1200 的预算让 44/88 次正文调用以 finish_reason=length 收尾，
      // 正文是被切断的（最短 1400 字）。思考 token 与正文共用预算，所以预算必须留足；
      // 篇幅靠提示词区间 + 质检上界控制，不靠把 token 掐死。
      const proseBudget = Math.max(2600, Math.min(20000, Math.round(chapterCtx.target_words * 1.6) + 1600))
      const callProse = (reasoningEffort, retryIndex, budget = proseBudget) => this.#callPaid({
        runId, chapterId, stage: 'PROSE_GENERATION', signal, retryIndex, reasoningEffort,
        prompt: prosePrompt,
        system: proseSystem,
        maxTokens: budget,
        onDelta: (delta, acc) => {
          this.#emit(runId, {
            type: 'delta', status: this.store.getRun(runId).status, stage: 'PROSE_GENERATION',
            chapter_id: chapterId, message: `第 ${planned.index} 章正文生成中`,
            payload: { chars_generated: charCount(acc || '') },
          })
        },
        throttleDelta: true,
      })
      let proseResult = await callProse('low', 0)
      prose = String(proseResult.text || '').trim()
      // 截断兜底：finish_reason=length 且明显短于目标 → 关思考、放大预算重发一次。
      // 不这么做，"写一半"的稿子会一路过检并被提交（R2 有 44 次 length，最短 1400 字）。
      if (String(proseResult.finish_reason || '') === 'length' && charCount(prose) < chapterCtx.target_words) {
        const retry = await callProse('off', 2, Math.round(proseBudget * 1.5))
        const again = String(retry.text || '').trim()
        if (charCount(again) > charCount(prose)) {
          prose = again
          proseResult = retry
        }
        this.store.addDecision({
          runId, chapterId, decision: 'TRUNCATION_RETRY',
          reason: `第 ${planned.index} 章正文被 max_tokens 截断（${charCount(prose)} 字），已关思考放大预算重发一次`,
          automationScope: 'one_run', evidenceRefs: [`call:${retry.call_id}`],
        })
      }
      if (!prose) {
        // "空正文"常见根因不是模型没写，而是思考 token 把 max_tokens 吃满、正文一个字没吐出来
        // （2026-11-17 实测：completion 3600 = reasoning 3600、finish=length、text 为空）。
        // 一次有界兜底：关闭思考重发同一 prompt；仍受调用次数/预算闸门约束。
        proseResult = await callProse('off', 1)
        prose = String(proseResult.text || '').trim()
        if (!prose) throw new AutopilotBlock('EMPTY_PROSE', '模型返回的正文为空（关闭思考重试后仍为空）', { evidence_refs: [`call:${proseResult.call_id}`] })
      }
      if (this.deps.looksLikeBlueprint && this.deps.looksLikeBlueprint(prose)) {
        throw new AutopilotBlock('BLUEPRINT_AS_PROSE', '模型返回的是写作规划（蓝图），拒绝写入正文')
      }
      prose = stripLeadingChapterTitle(prose, chapterCtx.title)
      const saved = await this.deps.saveDraft({ run: this.store.getRun(runId), chapterId, text: prose })
      draftId = Number(saved?.draft_id) || null
      this.store.beginStep({ runId, chapterId, step: 'PROSE_GENERATION', inputHash: proseResult.input_hash })
      this.store.finishStep({
        runId, chapterId, step: 'PROSE_GENERATION', status: 'DONE', outputHash: sha256(prose),
        detail: { draft_id: draftId, chars: charCount(prose), call_id: proseResult.call_id, repairs_used: 0 },
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'PROSE_GENERATION', chapter_id: chapterId,
        message: `第 ${planned.index} 章正文已生成（${charCount(prose)} 字），已存为草稿（未提交）`,
        payload: { draft_id: draftId, chars_generated: charCount(prose) },
      })
    }

    const maxRepairs = run.consent?.flags?.auto_repair === false ? 0
      : Math.max(0, Math.min(5, Number(run.consent?.max_repairs_per_chapter) || 0))
    // 带风格例外提交时留下的问题码：进入提交命令的 gate bundle，供服务端复核"例外是否只含风格类"。
    let styleExceptionCodes = []
    for (;;) {
      if (this.#stopReason(runId)) return this.#stopReason(runId)
      const scans = await this.#runGates(runId, chapterId, prose, chapterCtx, signal, prevText)
      gates = scans
      // 关键检查"没做成"不能当"通过"：红线扫描/连续性 unknown（未接线、守卫不可用、异常、被跳过）
      // 时停下，保留草稿、不提交、不开始下一章。改写正文无法修复一个没跑起来的检查器。
      if (scans.redlines && scans.redlines.status === 'unknown') {
        this.store.addDecision({
          runId, chapterId, decision: 'REDLINE_SCAN_UNKNOWN',
          reason: `红线扫描未完成（${scans.redlines.skipped_reason || 'REDLINE_SCAN_NOT_WIRED'}）：本章停在安全检查点`,
          automationScope: 'one_run',
          evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
        })
        throw new AutopilotBlock('REDLINE_SCAN_UNKNOWN',
          `第 ${planned.index} 章红线扫描未完成（${scans.redlines.skipped_reason || 'REDLINE_SCAN_NOT_WIRED'}）：已保留草稿，本章不提交`,
          { reason: scans.redlines.skipped_reason || 'REDLINE_SCAN_NOT_WIRED' })
      }
      if (scans.continuity && scans.continuity.status === 'unknown') {
        this.store.addDecision({
          runId, chapterId, decision: 'CONTINUITY_GATE_UNKNOWN',
          reason: `连续性检查未完成（${scans.continuity.reason || 'GATE_NOT_CHECKED'}）：本章停在安全检查点`,
          automationScope: 'one_run',
          evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
        })
        throw new AutopilotBlock('CONTINUITY_CHECK_UNKNOWN',
          `第 ${planned.index} 章连续性检查未完成（${scans.continuity.reason || 'GATE_NOT_CHECKED'}）：已保留草稿，本章不提交`,
          { reason: scans.continuity.reason || 'GATE_NOT_CHECKED', findings: (scans.continuity.findings || []).slice(0, 12) })
      }
      if (scans.quality.ok) break
      if (repairsUsed >= maxRepairs) {
        // 风格类硬伤不卡死整轮：带标记提交 + 审计留痕，correctness 类仍然阻塞。
        if (styleOnlyBlocking(scans.quality.issues)) {
          const codes = scans.quality.issues.filter((i) => i.severity !== 'minor').map((i) => i.code)
          styleExceptionCodes = codes
          this.store.addDecision({
            runId, chapterId, decision: 'COMMIT_WITH_STYLE_EXCEPTION',
            reason: `第 ${planned.index} 章修复 ${repairsUsed} 次达上限，仅剩风格类问题（${codes.join('、')}）：带标记提交，进审计`,
            automationScope: 'one_run',
            evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
          })
          this.#emit(runId, {
            type: 'warning', status: this.store.getRun(runId).status, stage: 'QUALITY_EXCEPTION', chapter_id: chapterId,
            message: `第 ${planned.index} 章带风格例外提交：${codes.join('、')}`,
            payload: { codes },
          })
          break
        }
        throw new AutopilotBlock('QUALITY_GATE_FAILED', `第 ${planned.index} 章质检未通过（已修复 ${repairsUsed} 次，达上限）`, {
          issues: scans.quality.issues,
          evidence_refs: [`draft:${draftId}`, `context:${ctx.context_id}`],
        })
      }
      repairsUsed += 1
      this.#stage(runId, 'REPAIRING', chapterId, `第 ${planned.index} 章：定向修复（第 ${repairsUsed}/${maxRepairs} 次）`)
      // 门禁失败本身必须留痕：单条 step 行只保留"最后一次"状态，历史失败只在这里能查到。
      this.store.addDecision({
        runId, chapterId, decision: 'QUALITY_REPAIR_REQUESTED',
        reason: `第 ${planned.index} 章质检未通过（第 ${repairsUsed} 次修复）：${scans.quality.issues.map((i) => i.code).join('、')}`,
        automationScope: 'one_run',
        evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
      })
      // 修稿必须带**同一份**硬约束与冻结蓝图（否则模型会把已成立的设定改回去）；
      // 超过单章上限就停下，不做"只修前 N 字"的静默截断。
      if (prose.length > REPAIR_TEXT_MAX_CHARS) {
        throw new AutopilotBlock('REPAIR_INPUT_TOO_LONG',
          `第 ${planned.index} 章正文 ${prose.length} 字，超过单次修稿上限 ${REPAIR_TEXT_MAX_CHARS}：拒绝只修开头就声称整章已修`,
          { chars: prose.length, max: REPAIR_TEXT_MAX_CHARS })
      }
      const repairPrompt = buildRepairPrompt({
        text: prose, issues: scans.quality.issues, chapter: chapterCtx,
        mandatoryBlock: mandatoryBlock.text, blueprint,
        ticWords: ticWordsOf(run.plan?.style),
      })
      const repairSystem = '你是小说修稿编辑，只输出修好后的完整正文。'
      this.#assertMandatoryDelivery({ runId, chapterId, stage: 'REPAIRING', items: mandatoryItems, prompt: repairPrompt, system: repairSystem })
      const repairBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
      const callRepair = (reasoningEffort, retryIndex) => this.#callPaid({
        runId, chapterId, stage: 'REPAIRING', signal, retryIndex, reasoningEffort,
        prompt: repairPrompt,
        system: repairSystem,
        maxTokens: repairBudget,
      })
      let repaired = await callRepair('low', repairsUsed)
      let next = String(repaired.text || '').trim()
      if (!next) {
        // 与正文同理：思考吃满预算 → 一次关闭思考的兜底，避免把"思考没留正文"当成质检失败。
        repaired = await callRepair('off', repairsUsed + 1)
        next = String(repaired.text || '').trim()
        if (!next) throw new AutopilotBlock('EMPTY_REPAIR', '修复调用返回空正文（关闭思考重试后仍为空）', { evidence_refs: [`call:${repaired.call_id}`] })
      }
      prose = next
      prose = stripLeadingChapterTitle(prose, chapterCtx.title)
      const saved = await this.deps.saveDraft({ run: this.store.getRun(runId), chapterId, text: prose, reason: 'repair' })
      if (saved?.draft_id) draftId = Number(saved.draft_id)
      this.store.beginStep({ runId, chapterId, step: 'PROSE_GENERATION', inputHash: repaired.input_hash })
      this.store.finishStep({
        runId, chapterId, step: 'PROSE_GENERATION', status: 'DONE', outputHash: sha256(prose),
        detail: { draft_id: draftId, chars: charCount(prose), call_id: repaired.call_id, repairs_used: repairsUsed },
      })
      // 修复后必须重新过门禁：循环回到 #runGates，绝不在旧结论上提交。
      if (this.#stopReason(runId)) return this.#stopReason(runId)
    }

    // ── STATE_PROPOSALS ──
    // 这里**只产生提案**，不在这里入账：正文与获授权状态必须在同一个事务里落地（见下方 COMMIT）。
    // 旧顺序是「先 settle（事务 A）→ 再 commit 正文（事务 B）」：两个事务之间崩溃会留下
    // "正典说发生了、正文里却没有"的半状态，下一章会把它当既有事实继续写。
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    const wants = {
      events: run.consent?.flags?.auto_propose_events !== false,
      memory: run.consent?.flags?.auto_propose_memory !== false,
    }
    let authorizedRefs = []
    let pendingRefs = []
    const proposalStep = this.store.getStep(runId, chapterId, 'STATE_PROPOSALS')
    if (proposalStep && proposalStep.status === 'DONE') {
      // 断点续跑：提案步骤已完成、但 COMMIT 失败（护栏拒绝 / 回执写入抛错后回滚）。
      // **必须**从步骤明细恢复已授权的引用，否则重试时 `commitCommand.proposals=[]`：
      // 正文会先落库成功，而已经获授权的状态提案永远留在 pending —— 正是本轮要消除的
      // "正文与状态分开提交"。step.detail.authorized 存的形如 `event:12` / `memory:3`。
      const refsOf = (list) => (Array.isArray(list) ? list : [])
        .map((raw) => {
          const m = /^(event|memory):(\d+)$/.exec(String(raw || ''))
          return m ? { type: m[1], id: Number(m[2]) } : null
        })
        .filter(Boolean)
      authorizedRefs = refsOf(proposalStep.detail?.authorized)
      pendingRefs = refsOf(proposalStep.detail?.pending)
      if (authorizedRefs.length) {
        this.#emit(runId, {
          type: 'stage', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章：从断点恢复 ${authorizedRefs.length} 条已授权提案（将随正文提交）`,
        })
      }
    } else if (wants.events || wants.memory) {
      this.#stage(runId, 'STATE_PROPOSALS', chapterId, `第 ${planned.index} 章：抽取状态提案`)
      if (prose.length > EXTRACTION_TEXT_MAX_CHARS) {
        throw new AutopilotBlock('EXTRACTION_INPUT_TOO_LONG',
          `第 ${planned.index} 章正文 ${prose.length} 字，超过状态抽取上限 ${EXTRACTION_TEXT_MAX_CHARS}：拒绝只抽取前半章就当作整章已入账`,
          { chars: prose.length, max: EXTRACTION_TEXT_MAX_CHARS })
      }
      const extraction = await this.#callPaid({
        runId, chapterId, stage: 'STATE_PROPOSALS', signal,
        prompt: buildProposalPrompt({ text: prose, chapter: chapterCtx, wants }),
        system: '你是小说状态记录员，只输出 JSON。',
        maxTokens: 2200,
        // 与蓝图同理：JSON 结构阶段关闭思考，避免思考 token 吃掉输出预算导致被截断。
        reasoningEffort: 'off',
      })
      // 严格解析：非法 JSON / 截断 / 换协议 一律停下；只有合法的空结果才算"没有新状态"。
      const parsed = parseProposalOutput(extraction.text)
      const refs = []
      if (wants.events && parsed.events.length && this.deps.proposeEvents) {
        const created = await this.deps.proposeEvents({ run: this.store.getRun(runId), chapterId, events: parsed.events })
        for (const item of created || []) refs.push(item)
      }
      if (wants.memory && parsed.memory.trim() && this.deps.proposeMemory) {
        // 单章记忆是**增量**（delta）：宿主把它合并进既有长期摘要，而不是替换整份摘要。
        const created = await this.deps.proposeMemory({ run: this.store.getRun(runId), chapterId, delta: parsed.memory })
        if (created) refs.push(created)
      }
      const allowEvents = run.consent?.flags?.auto_commit_events === true
      const allowMemory = run.consent?.flags?.auto_commit_memory === true
      authorizedRefs = refs.filter((r) => (r.type === 'event' && allowEvents) || (r.type === 'memory' && allowMemory))
      pendingRefs = refs.filter((r) => !authorizedRefs.includes(r))
      this.store.beginStep({ runId, chapterId, step: 'STATE_PROPOSALS', inputHash: extraction.input_hash })
      this.store.finishStep({
        runId, chapterId, step: 'STATE_PROPOSALS', status: 'DONE',
        detail: {
          proposals: refs.length, empty: parsed.empty,
          // auto_committed 指的是"已进入正典"：它发生在 COMMIT 事务里，这里只能如实写 false。
          auto_committed: false,
          authorized: authorizedRefs.map((r) => `${r.type}:${r.id}`).slice(0, 20),
          pending: pendingRefs.map((r) => `${r.type}:${r.id}`).slice(0, 20),
          refs: refs.map((r) => `${r.type}:${r.id}`).slice(0, 20), call_id: extraction.call_id,
        },
      })
      if (authorizedRefs.length) {
        this.store.addDecision({
          runId, chapterId, decision: 'PROPOSAL_AUTHORIZED_FOR_COMMIT',
          reason: `按本次授权，${authorizedRefs.length} 条提案将与正文在同一事务入账`,
          automationScope: 'one_run',
          evidenceRefs: authorizedRefs.map((r) => `proposal:${r.type}:${r.id}`), inputHash: extraction.input_hash,
        })
      }
      if (pendingRefs.length) {
        this.store.addDecision({
          runId, chapterId, decision: 'PROPOSAL_PENDING_AUTHOR',
          reason: `本次授权不自动提交：${pendingRefs.length} 条提案留在待确认区（不进正典、不阻塞正文）`,
          automationScope: 'one_run', evidenceRefs: pendingRefs.map((r) => `proposal:${r.type}:${r.id}`),
        })
      }
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
        message: refs.length
          ? `第 ${planned.index} 章：${refs.length} 条状态提案（${authorizedRefs.length} 条将随正文入账，${pendingRefs.length} 条待确认）`
          : `第 ${planned.index} 章：没有需要入账的新状态`,
      })
    }

    // ── COMMIT ──
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    this.#stage(runId, 'COMMIT', chapterId, `第 ${planned.index} 章：通过门禁，提交正文`)
    const textSha = sha256(prose)
    const gateBundle = {
      // 服务端凭这份 bundle 复核"检查的是不是这份稿、检查是否真的跑完"，不采信客户端结论。
      //
      // `status:'pass'` 的准确含义是：**门禁结论里没有未获准的阻断**。
      // 唯一例外是"只剩风格类问题且修复已尽力"——那时 `quality.ok=false`，由
      // `quality_exception:'style_only'` + `style_exception_codes` 显式声明，服务端会再核
      // 一遍"阻断项是否全带 tier:'style'、例外码是否与当前问题逐项对应"，
      // 任一处不符就整次提交失败。把例外塞进 status（例如自造 'pass_with_exception'）
      // 会让结构判据无法识别，所以这里坚持用三态词表 + 独立例外字段。
      status: 'pass',
      text_sha256: textSha,
      required_checks: ['redlines', 'continuity', 'quality', 'context'],
      // 红线：只给"扫描确实跑过"的证据（总数 + 前若干命中），不是通过/失败结论。
      redlines: { total: Number(gates.redlines?.total) || 0, hits: (gates.redlines?.hits || []).slice(0, 20) },
      // 上下文：服务端要能核对"这次提交用的上下文就是本次装配的那个"。
      // 只传 id 与必达条数，不传正文（正文哈希已单独给 context_sha256）。
      context: { context_id: String(ctx.context_id || ''), mandatory_required: mandatoryItems.length },
      continuity: {
        status: gates.continuity?.status || 'unknown',
        ok: gates.continuity?.ok === true,
        reason: gates.continuity?.reason || null,
        findings: (gates.continuity?.findings || []).slice(0, 12),
        checked: gates.continuity?.checked || [],
      },
      quality: { ok: gates.quality.ok, issues: gates.quality.issues },
      quality_exception: styleExceptionCodes.length ? 'style_only' : '',
      style_exception_codes: styleExceptionCodes,
      context_id: ctx.context_id, draft_id: draftId,
      context_hash: sha256(stableStringify({ context_id: ctx.context_id, text: ctx.text })),
    }
    const commitCommand = {
      run: this.store.getRun(runId),
      chapterId,
      chapterNumber: Number(planned.index) || 0,
      text: prose,
      gates: gateBundle,
      expected_content_sha256: chapterCtx.expected_content_sha256,
      consent_hash: String(run.consent_hash || ''),
      context_id: String(ctx.context_id || ''),
      context_sha256: gateBundle.context_hash,
      // 回执要能回答"按哪一版契约提交"：宿主在 mandatory 里给了 contract_hash，
      // 之前 chapterCtx 没有这个字段，于是回执里的 contract_revision 恒为空（P3-02）。
      contract_revision: String(mandatory.contract_hash || chapterCtx.contract_revision || ''),
      proposals: authorizedRefs,
      // 要应用的是**这一份**草稿（含修复中间稿的最新一份），而不是"该章最新未应用草稿"：
      // 后者在"作者同时手动保存过草稿"时会把别人的稿标成已应用。
      draft_id: Number(draftId) || 0,
      // 章节游标 CAS 的期望旧值（本开始时的已提交章数）。
      expected_cursor: Number(chapterCtx.expected_cursor) || 0,
      allow_events: run.consent?.flags?.auto_commit_events === true,
      allow_memory: run.consent?.flags?.auto_commit_memory === true,
    }
    const committed = await this.deps.commitChapter(commitCommand)
    const outputHash = committed?.sha256 || committed?.receipt?.text_sha256 || textSha
    if (committed?.receipt?.text_sha256 && committed.receipt.text_sha256 !== textSha) {
      throw new AutopilotBlock('COMMIT_RECEIPT_MISMATCH', '提交回执绑定的是另一份正文：不能当作本章已提交', {
        receipt_sha256: committed.receipt.text_sha256, text_sha256: textSha,
      })
    }
    const storedSha = committed?.stored_sha256 || committed?.receipt?.stored_html_sha256 || ''
    this.store.beginStep({ runId, chapterId, step: 'COMMIT', inputHash, outputHash })
    this.store.finishStep({
      runId, chapterId, step: 'COMMIT', status: 'DONE', outputHash,
      detail: {
        sha256: outputHash, stored_sha256: storedSha, chars: charCount(prose), version_id: committed?.version_id ?? null,
        context_id: ctx.context_id, draft_id: draftId, repairs_used: repairsUsed,
        // 审计要能回答"这一章按哪一版契约提交"（P3-02：此前恒为空串）。
        contract_revision: String(mandatory.contract_hash || ''),
        quality_ok: gates.quality.ok,
        // 回执字段与既有 ocb_steps 的映射：导出链依赖 detail.stored_sha256，不能只增新名字。
        receipt_key: committed?.receipt?.key || '',
        applied_proposals: committed?.receipt?.applied_proposals || [],
        replayed: !!committed?.replayed,
        notification: committed?.notification?.status || '',
        gate_status: gateBundle.status,
        required_checks: gateBundle.required_checks,
        text_sha256: textSha,
      },
    })
    this.store.addDecision({
      runId, chapterId, decision: 'CHAPTER_COMMIT_AUTO',
      reason: `质量门禁通过（红线 ${gates.redlines?.total || 0} 处、连续性 ${gates.continuity?.status || 'unknown'}），正文与 ${authorizedRefs.length} 条授权状态同事务入账`,
      automationScope: 'one_run',
      evidenceRefs: [
        `context:${ctx.context_id}`, `draft:${draftId}`, `sha256:${outputHash}`,
        ...(committed?.receipt?.key ? [`receipt:${committed.receipt.key}`] : []),
      ],
      inputHash, outputHash,
    })
    this.#emit(runId, {
      type: 'chapter_committed', status: this.store.getRun(runId).status, stage: 'CHAPTER_COMMIT',
      chapter_id: chapterId, message: `第 ${planned.index} 章已提交（${charCount(prose)} 字，sha256 ${outputHash.slice(0, 12)}）`,
      payload: {
        sha256: outputHash, chars: charCount(prose),
        applied_proposals: (committed?.receipt?.applied_proposals || []).length,
        replayed: !!committed?.replayed,
      },
    })
    // 记住本章正文：下一章用它做「整段复述」判据（内存优先，回库兜底见 #prevProseText）。
    if (!(this._ocbLastProse instanceof Map)) this._ocbLastProse = new Map()
    this._ocbLastProse.set(runId, prose)

    // ── AI_REVIEW（非阻断）──
    // 向导里的「每章审稿」此前只进费用估算、在引擎里零消费点（2026-11-23 审计实据：
    // consent.flags.review_enabled 有值，engine 全文没有任何读取）。这里把它接上：
    // 提交后复审，结论落 step + 事件。失败只记录不阻断，避免审稿把已写好的正文卡死。
    if (run.consent?.flags?.review_enabled === true && !this.#stepDone(runId, chapterId, 'AI_REVIEW')) {
      await this.#runAiReview(runId, chapterId, prose, chapterCtx, blueprint, signal)
    }
    return 'committed'
  }

  /** 上一章正文：内存里的已提交正文优先，否则回库读（重启续跑也成立）。 */
  async #prevProseText(runId, planned) {
    const cached = this._ocbLastProse instanceof Map ? (this._ocbLastProse.get(runId) || '') : ''
    if (cached) return cached
    const prev = this.#prevPlannedOf(runId, planned)
    return prev ? this.#chapterPlainText(prev.chapter_id) : ''
  }

  /** 按章序找到上一章的 plan 条目；第一章没有上一章。 */
  #prevPlannedOf(runId, planned) {
    const run = this.store.getRun(runId)
    const list = Array.isArray(run?.plan?.chapters) ? run.plan.chapters : []
    const index = Number(planned.index)
    return list.find((c) => Number(c.index) === index - 1) || null
  }

  /** 章节正文转纯文本；读不到就返回空串（判据据此跳过，而不是抛错中断整轮）。 */
  #chapterPlainText(chapterId) {
    try {
      const raw = this.deps.rawContent ? this.deps.rawContent(chapterId) : ''
      if (!raw) return ''
      return String(this.deps.plainText ? this.deps.plainText(raw) : raw)
    } catch { return '' }
  }

  /** 上一章的规划 + 结尾原文：蓝图阶段用它挡住"整章重演上一章"。 */
  async #prevChapterBrief(runId, planned) {
    const prev = this.#prevPlannedOf(runId, planned)
    if (!prev) return null
    let bp = null
    const step = this.store.getStep(runId, prev.chapter_id, 'BLUEPRINT')
    if (step?.detail?.blueprint) bp = step.detail.blueprint
    if (!bp && this.deps.getChapterMeta) {
      try {
        const meta = await this.deps.getChapterMeta({ run: this.store.getRun(runId), chapterId: prev.chapter_id })
        bp = this.#readBlueprint(meta)
      } catch { /* 缺蓝图不影响生成，只是少了上一章节拍这一层约束 */ }
    }
    const text = this.#chapterPlainText(prev.chapter_id)
    return {
      index: Number(prev.index),
      title: String(prev.title || ''),
      goal: String(bp?.goal || ''),
      beats: Array.isArray(bp?.beats) ? bp.beats.slice(0, 8).map((b) => String(b).slice(0, 120)) : [],
      hook: String(bp?.hook || ''),
      tail: text.trim().slice(-600),
    }
  }

  async #runAiReview(runId, chapterId, text, chapterCtx, blueprint, signal) {
    this.#stage(runId, 'AI_REVIEW', chapterId, `第 ${chapterCtx.index} 章：AI 复审`)
    this.store.beginStep({ runId, chapterId, step: 'AI_REVIEW', inputHash: sha256(text) })
    try {
      const res = await this.#callPaid({
        runId, chapterId, stage: 'AI_REVIEW', signal,
        prompt: buildReviewPrompt({ text, chapter: chapterCtx, blueprint }),
        system: '你是网文编辑，只输出 JSON。',
        maxTokens: 1800,
        reasoningEffort: 'off',
      })
      const parsed = extractJson(res.text) || null
      const findings = Array.isArray(parsed?.findings) ? parsed.findings.slice(0, 5).map((f) => ({
        quote: String(f?.quote || '').slice(0, 60),
        issue: String(f?.issue || '').slice(0, 160),
        impact: String(f?.impact || '').slice(0, 160),
        severity: ['minor', 'major'].includes(f?.severity) ? f.severity : 'minor',
      })) : []
      const verdict = parsed ? (parsed.verdict === 'pass' ? 'pass' : 'issues') : 'unparsed'
      // 落工坊审稿表（chapter_reviews）：不落库的复审只活在运行步骤里，
      // 作者在「审稿工作区」看不到，等于功能没被调用。saveReview 缺失时降级为只写步骤。
      let reviewId = null
      if (typeof this.deps.saveReview === 'function') {
        try {
          const saved = await this.deps.saveReview({
            run: this.store.getRun(runId), chapterId, chapterIndex: chapterCtx.index,
            verdict, severity: String(parsed?.severity || ''), summary: String(parsed?.summary || ''),
            findings,
          })
          reviewId = Number(saved?.review_id) || null
        } catch (e) {
          this.#emit(runId, {
            type: 'warning', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
            message: `第 ${chapterCtx.index} 章复审落库失败（不阻断）：${String(e?.message || e).slice(0, 120)}`,
          })
        }
      }
      this.store.finishStep({
        runId, chapterId, step: 'AI_REVIEW', status: 'DONE', outputHash: sha256(String(res.text || '')),
        detail: {
          verdict, severity: String(parsed?.severity || ''),
          summary: String(parsed?.summary || '').slice(0, 300),
          findings, call_id: res.call_id, review_id: reviewId,
        },
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
        message: `第 ${chapterCtx.index} 章 AI 复审：${verdict === 'pass' ? '通过' : `${findings.length} 条意见`}`,
        payload: { verdict, findings: findings.length },
      })
    } catch (e) {
      this.store.finishStep({
        runId, chapterId, step: 'AI_REVIEW', status: 'FAILED',
        detail: { error: String(e?.message || e).slice(0, 300), code: String(e?.code || '') },
      })
      this.#emit(runId, {
        type: 'warning', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
        message: `第 ${chapterCtx.index} 章 AI 复审失败（不阻断）：${String(e?.message || e).slice(0, 120)}`,
      })
    }
  }

  #readBlueprint(meta) {
    const raw = meta?.blueprint_json
    if (!raw) return null
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (!parsed || typeof parsed !== 'object') return null
      if (Array.isArray(parsed)) return null
      return parsed
    } catch {
      return null
    }
  }

  #parseBlueprint(text) {
    let parsed = extractJson(text)
    // 有的模型会把单个蓝图包成 [{...}]。这不是"非法 JSON"，取第一个对象即可；
    // 但数组里没有对象（或返回纯文本）才算真的失败。
    if (Array.isArray(parsed)) parsed = parsed.find((x) => x && typeof x === 'object' && !Array.isArray(x)) || null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // 失败时必须带上模型原文的一段：没有这段证据就只能猜"是不是截断了/是不是数组"，
      // 而蓝图解析失败是付费运行最容易踩的一脚（2026-11-17 实测 deepseek-flash 首跑即中）。
      const head = String(text || '').replace(/\s+/g, ' ').slice(0, 1200)
      const kind = parsed === null ? 'UNPARSABLE' : Array.isArray(parsed) ? 'ARRAY' : typeof parsed
      throw new AutopilotBlock('BLUEPRINT_INVALID', `蓝图不是合法 JSON 对象（${kind}）：已停止，未写正文`, {
        kind, chars: String(text || '').length, head,
      })
    }
    const beats = Array.isArray(parsed.beats) ? parsed.beats.map((b) => String(b).slice(0, 300)).filter(Boolean).slice(0, 12) : []
    if (!beats.length && !parsed.goal) {
      throw new AutopilotBlock('BLUEPRINT_EMPTY', '蓝图既没有 goal 也没有 beats：拒绝把空规划写进章节')
    }
    return {
      goal: String(parsed.goal || '').slice(0, 600),
      beats,
      must_include: Array.isArray(parsed.must_include) ? parsed.must_include.map((x) => String(x).slice(0, 300)).filter(Boolean).slice(0, 12) : [],
      hook: String(parsed.hook || '').slice(0, 400),
      target_words: Math.max(0, Math.min(20000, Number(parsed.target_words) || 0)),
      generated_by: 'one-click-book',
      prompt_version: PROMPT_VERSION,
    }
  }

  /**
   * 必达约束的**容器级**准入：三种"装不下"必须在**发起任何付费调用之前**停下。
   *
   * 为什么不在排版阶段"尽量装"：一旦允许截断/丢弃，就会回到本轮要修的那个故障——
   * 硬约束静默缺席，而运行看起来一切正常。三种情况各自的处置边界不同：
   *
   *   ① `mandatoryBlock.overflow`（区块 > 12000 字）：总量超限。只能由作者拆规则；
   *   ② `mandatory.overflow`（条目 > 40 条）：**数量**超限。注意这条以前只记进 `dropped_by_count`
   *      就没了下文——那等于"后 N 条硬约束静默丢弃"，和截断是同一类错误，必须一起拦；
   *   ③ `oversized` 里 `blocking: true` 的条目（本章契约单条 > 600 字）：单条超长。
   *      置顶世界观超长**不**阻断：它已降级为"标题+首句"并要求逐字送达，正文其余部分是
   *      摘要性重复，不是本章契约；把它当阻断会让几乎所有长篇作品无法开跑。
   *
   * 三者都会先把条目 ID 写进决策账本（`ocb_decisions`）再抛错，保证"为什么没跑"可追溯；
   * 抛的是 `AutopilotBlock`，运行会进 BLOCKED 并保留已生成的草稿。
   */
  #guardMandatoryBudget({ runId, chapterId, planned, ctx, mandatory, mandatoryBlock }) {
    if (mandatoryBlock.overflow) {
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_CONTEXT_OVERFLOW',
        reason: `必达约束 ${mandatoryBlock.chars} 字，超过单章上限：需要在作者侧拆分规则，不能截半条生成`,
        automationScope: 'one_run', evidenceRefs: [`context:${ctx.context_id}`],
      })
      throw new AutopilotBlock('MANDATORY_CONTEXT_OVERFLOW',
        `第 ${planned.index} 章必达约束共 ${mandatoryBlock.chars} 字，超过单章上限：拒绝截断后生成`,
        { ids: mandatoryBlock.ids, chars: mandatoryBlock.chars })
    }
    // ② 条目数超限：`buildMandatoryItems` 只保留前 N 条，把余下的 id 放进 dropped_by_count。
    //    若这里不拦，"前 40 条送达、后面全部消失"就会被当成正常完成。
    if (mandatory.overflow === true) {
      const dropped = Array.isArray(mandatory.dropped_by_count) ? mandatory.dropped_by_count : []
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_TOO_MANY_ITEMS',
        reason: `必达条目超过单章上限，后 ${dropped.length} 条无法整条送达：${dropped.slice(0, 12).join('、')}`,
        automationScope: 'one_run', evidenceRefs: dropped.slice(0, 40).map((id) => `mandatory:${id}`),
      })
      throw new AutopilotBlock('MANDATORY_TOO_MANY_ITEMS',
        `第 ${planned.index} 章必达条目超出单章上限：后 ${dropped.length} 条会被丢弃，拒绝继续`,
        { ids: dropped })
    }
    // ③ 契约单条超长（blocking）。置顶世界观超长已降级，不在此列。
    const oversizedBlocking = (mandatory.oversized || []).filter((o) => o.blocking === true)
    if (oversizedBlocking.length) {
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_ITEM_TOO_LONG',
        reason: `契约条目超长，无法整条送达：${oversizedBlocking.map((o) => o.id).join('、')}`,
        automationScope: 'one_run', evidenceRefs: oversizedBlocking.map((o) => `mandatory:${o.id}`),
      })
      throw new AutopilotBlock('MANDATORY_ITEM_TOO_LONG',
        `第 ${planned.index} 章的契约条目超过单条上限：${oversizedBlocking.map((o) => `${o.id}(${o.chars}字)`).join('、')}`,
        { ids: oversizedBlocking.map((o) => o.id) })
    }
    // ④ 契约条目没有文字（只给了 entity_id/event_id 之类）：无法送达、无法核对。
    //    这不是"可以忽略的空条目"，而是作者需要补一句话的缺口——静默跳过等于该条约束不存在。
    const emptyBlocking = (mandatory.empty_items || []).filter((o) => o.blocking === true)
    if (emptyBlocking.length) {
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_ITEM_EMPTY',
        reason: `契约条目缺少可核对文字：${emptyBlocking.map((o) => o.id).join('、')}`,
        automationScope: 'one_run', evidenceRefs: emptyBlocking.map((o) => `mandatory:${o.id}`),
      })
      throw new AutopilotBlock('MANDATORY_ITEM_EMPTY',
        `第 ${planned.index} 章有 ${emptyBlocking.length} 条契约条目没有文字（无法送达）：请在契约里补上具体要求`,
        { ids: emptyBlocking.map((o) => o.id) })
    }
    // 兜底：上面四条覆盖了当前全部已知条件；若共享判据新增了"装不下"的类别而这里还没来得及
    // 给出专用错误码，也必须停下，不能落回"没命中就当通过"。
    const problems = mandatoryDeliveryProblems(mandatory, mandatoryBlock)
    if (problems.blocked) {
      this.store.addDecision({
        runId, chapterId, decision: 'MANDATORY_CONTEXT_INCOMPLETE',
        reason: `必达约束无法完整送达（${problems.reasons.join('/')}）：${problems.ids.slice(0, 12).join('、')}`,
        automationScope: 'one_run', evidenceRefs: problems.ids.slice(0, 40).map((id) => `mandatory:${id}`),
      })
      throw new AutopilotBlock('MANDATORY_CONTEXT_INCOMPLETE',
        `第 ${planned.index} 章必达约束无法完整送达：拒绝截断或丢弃后生成`,
        { reasons: problems.reasons, ids: problems.ids })
    }
  }

  /**
   * 付费调用前的必达约束校验：在**最终 prompt + system** 上逐条核对。
   * 这里失败必须停在"还没花钱"的位置（装配、裁剪都在调用之前完成）。
   */
  #assertMandatoryDelivery({ runId, chapterId, stage, items, prompt, system }) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return
    const check = preflightMandatory({ items: list, messages: [String(system || ''), String(prompt || '')] })
    if (check.ok) return
    this.store.addDecision({
      runId, chapterId, decision: 'MANDATORY_NOT_DELIVERED',
      reason: `${stage}：${check.reason}（${(check.ids || []).join('、')}）——未发起付费调用`,
      automationScope: 'one_run', evidenceRefs: (check.ids || []).map((id) => `mandatory:${id}`),
    })
    throw new AutopilotBlock(
      check.reason === 'MANDATORY_OVERFLOW' ? 'MANDATORY_CONTEXT_OVERFLOW' : 'MANDATORY_CONTEXT_MISSING',
      `${stage} 的必达约束未完整送达（${check.reason}）：${(check.ids || []).join('、')}。已停止，未发起付费调用。`,
      { stage, ids: check.ids, reason: check.reason },
    )
  }

  async #runGates(runId, chapterId, text, chapterCtx, signal, prevText = '') {
    const run = this.store.getRun(runId)
    this.#stage(runId, 'REDLINE_SCAN', chapterId, `第 ${chapterCtx.index} 章：红线扫描`)
    // 未接线 ≠ 零命中：旧写法在 `deps.scanRedlines` 缺失时伪造 `{total:0,hits:[]}` 并记 DONE，
    // 界面于是显示"红线扫描 · 已核验通过"。没扫过就是没扫过，必须如实 UNKNOWN 并由循环停下。
    const rawRedlines = this.deps.scanRedlines
      ? await this.deps.scanRedlines({ run, chapterId, text })
      : null
    const redlines = rawRedlines && typeof rawRedlines === 'object'
      ? { total: Number(rawRedlines.total) || 0, hits: Array.isArray(rawRedlines.hits) ? rawRedlines.hits : [], status: 'pass' }
      : { total: 0, hits: [], status: 'unknown', skipped_reason: 'REDLINE_SCAN_NOT_WIRED' }
    this.store.beginStep({ runId, chapterId, step: 'REDLINE_SCAN', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'REDLINE_SCAN',
      status: redlines.status === 'unknown' ? 'UNKNOWN' : 'DONE',
      detail: {
        total: redlines.total, hits: redlines.hits.slice(0, 10),
        status: redlines.status, reason: redlines.skipped_reason || '',
      },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'REDLINE_SCAN', chapter_id: chapterId,
      message: redlines.status === 'unknown'
        ? `第 ${chapterCtx.index} 章：红线扫描未接线（不算通过）`
        : `第 ${chapterCtx.index} 章：红线命中 ${redlines.total} 处`,
    })

    if (this.#stopReason(runId)) throw new AutopilotBlock('RUN_STOPPED', '运行已停止')

    this.#stage(runId, 'CONTINUITY_CHECK', chapterId, `第 ${chapterCtx.index} 章：连续性检查`)
    // 未接线时默认 **unknown**（不是 ok:true）：一个没跑过的检查不能变成"通过"。
    const rawContinuity = this.deps.continuityCheck
      ? await this.deps.continuityCheck({ run, chapterId, text, signal })
      : { status: 'unknown', skipped_reason: 'CONTINUITY_CHECK_NOT_WIRED', findings: [], checked: [] }
    const continuity = normalizeContinuityGate(rawContinuity)
    this.store.beginStep({ runId, chapterId, step: 'CONTINUITY_CHECK', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'CONTINUITY_CHECK',
      // 三态如实落库：UNKNOWN 是"没核验完"，不是"通过"。
      status: continuity.status === 'pass' ? 'DONE' : (continuity.status === 'fail' ? 'FAILED' : 'UNKNOWN'),
      detail: {
        status: continuity.status, ok: continuity.status === 'pass',
        reason: continuity.reason, skipped_reason: continuity.status === 'unknown' ? continuity.reason : '',
        findings: (continuity.findings || []).slice(0, 12), checked: (continuity.checked || []).slice(0, 12),
      },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'CONTINUITY_CHECK', chapter_id: chapterId,
      message: continuity.status === 'pass'
        ? `第 ${chapterCtx.index} 章：连续性通过`
        : (continuity.status === 'fail'
          ? `第 ${chapterCtx.index} 章：连续性有冲突（${(continuity.findings || []).length} 条）`
          : `第 ${chapterCtx.index} 章：连续性未完成核验（${continuity.reason || 'unknown'}）`),
      payload: { status: continuity.status, reason: continuity.reason },
    })

    this.#stage(runId, 'QUALITY_CHECK', chapterId, `第 ${chapterCtx.index} 章：质量检查`)
    const duplication = prevText ? duplicationOverlap(text, prevText) : null
    const quality = evaluateChapterQuality({
      text, targetWords: chapterCtx.target_words, redlines, continuity, duplication,
      looksLikeBlueprint: this.deps.looksLikeBlueprint,
    })
    // 模板化节拍：3–5 次记 minor（只提示），≥6 次记 **major + tier:'style'**（触发一次定向修复）。
    // 作品特有的惯性词来自 run.plan.style.tic_words；共享代码不写死某部作品的人名。
    for (const tic of evaluateTemplateTics({ text, ticWords: ticWordsOf(run.plan?.style) })) quality.issues.push(tic)
    // 一致性：连续性门禁**自己**判 fail，但确定性质检没把它算成阻断时，不能"以质检为准"放行。
    // 原因有两类：① 宿主给的 severity 是 warning/major 而质检只拦 critical；② 门禁结论与
    // 质检的判据映射不一致。无论哪一种，提交端都会因 `continuity !== 'pass'` 拒绝整次事务，
    // 结果是作者白花一次提案调用、运行停在 COMMIT。这里把它提升为 critical，走**同一条**
    // 有界修复路径：修得动就修，修不动就 QUALITY_GATE_FAILED（而不是带例外提交）。
    if (continuity.status === 'fail' && !quality.issues.some((i) => i.code === 'CONTINUITY_CRITICAL')) {
      const first = (continuity.findings || [])[0]
      quality.issues.push({
        code: 'CONTINUITY_CRITICAL', severity: 'critical',
        message: `连续性门禁判为冲突（${(continuity.findings || []).length} 条）${first ? `：${String(first.message || first.code || '')}` : ''}`,
      })
    }
    // ⚠ `ok` 必须由**最终** issues 决定。历史 bug：`evaluateChapterQuality` 先算好 ok，
    // 之后才把上面两类问题 push 进去，于是"明细里有 major、ok 却是 true"——循环据此 break，
    // 服务端又信任 ok，提交门禁里"major 阻断"的契约被静默绕过（明细与结论自相矛盾）。
    // 这里统一重算一次，让 issues 成为唯一事实来源。
    const blockingIssues = quality.issues.filter((i) => i.severity === 'major' || i.severity === 'critical')
    quality.ok = blockingIssues.length === 0
    quality.blocking_count = blockingIssues.length
    this.store.beginStep({ runId, chapterId, step: 'QUALITY_CHECK', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'QUALITY_CHECK',
      status: quality.ok ? 'DONE' : 'FAILED',
      outputHash: quality.ok ? sha256(text) : '',
      detail: { ok: quality.ok, chars: quality.chars, issues: quality.issues },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'QUALITY_CHECK', chapter_id: chapterId,
      message: quality.ok
        ? `第 ${chapterCtx.index} 章：质量检查通过（${quality.chars} 字）`
        : `第 ${chapterCtx.index} 章：质量检查未通过（${quality.issues.map((i) => i.code).join('、')}）`,
      payload: { issues: quality.issues },
    })
    return { redlines, continuity, quality }
  }

  /**
   * 所有付费调用的唯一出口：预算/次数/定价前置校验 → 调用 → 记账 → 事件。
   * 任何失败也记一行（success=0），因为“失败重试”同样消耗调用次数。
   */
  async #callPaid({ runId, chapterId, stage, prompt, system, maxTokens = 4096, signal, retryIndex = 0, onDelta = null, reasoningEffort = '' }) {
    const run = this.store.getRun(runId)
    if (!run) throw new AutopilotBlock('RUN_NOT_FOUND', 'run 不存在')
    const summary = this.store.usageSummary(runId)
    if (summary.calls >= run.api_call_limit) {
      throw new AutopilotBlock('API_CALL_LIMIT_REACHED', `已达到 API 调用次数上限（${run.api_call_limit} 次）：已暂停，未发起新的付费调用`)
    }
    const priced = this.deps.priceTable ? this.deps.priceTable() : null
    const model = run.model || ''
    const reserve = estimateNextCallMicros({
      model, priceTable: priced, chars: String(prompt || '').length + String(system || '').length,
      // 输出预占按 max_tokens 上界：只按输入字符外推会系统性低估长文成本。
      maxTokens,
    })
    const allowUnpriced = run.consent?.allow_unpriced_model === true || (run.plan?.estimate?.status === 'unknown' && run.consent?.accepted_unpriced === true)
    if (reserve === null) {
      if (!allowUnpriced) {
        throw new AutopilotBlock('COST_UNVERIFIABLE', `模型「${model}」在价格表 ${priced?.version || 'unknown'} 里没有价格：无法证明预算内，已阻止新的付费调用`)
      }
    } else if (run.budget_limit_micros > 0) {
      const projected = summary.spent_micros + Number(reserve)
      if (projected > run.budget_limit_micros) {
        if (run.consent?.flags?.pause_near_budget !== false) {
          throw new AutopilotBlock('BUDGET_REACHED', `预算不足：已占用 ${formatCny(summary.spent_micros)} / 上限 ${formatCny(run.budget_limit_micros)}，下一次调用预计 ${formatCny(reserve)}（已暂停）`)
        }
        throw new AutopilotBlock('BUDGET_EXCEEDED', `预算已超限：${formatCny(summary.spent_micros)} / ${formatCny(run.budget_limit_micros)}`)
      }
    }

    const callId = `call-${sha256(`${runId}:${chapterId}:${stage}:${Date.now()}:${Math.random()}`).slice(0, 16)}`
    const startedAt = new Date().toISOString()
    const t0 = this.clock()
    try {
      const result = await this.deps.callModel({
        run: this.store.getRun(runId),
        chapterId, stage, prompt, system, maxTokens, signal, onDelta,
        // 只有 JSON 结构类阶段才显式降思考：默认 high 会把思考 token 也计入 max_tokens，
        // 导致"输出 1400 = max_tokens"被截断（2026-11-17 实测蓝图首跑即中）。
        reasoningEffort: reasoningEffort || undefined,
        meta: { call_id: callId, retry_index: retryIndex },
      })
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(result?.usage)
      const priceTable = this.deps.priceTable ? this.deps.priceTable() : null
      const pricedCost = computeCostMicros(result?.model || model, usage, priceTable)
      const estimated = reserve === null ? null : Number(reserve)
      this.store.recordUsage({
        call_id: callId, run_id: runId, work_id: run.work_id, chapter_id: chapterId, stage,
        channel: result?.channel || run.channel, provider: result?.provider || '', model: result?.model || model,
        reasoning_effort: run.reasoning_effort, started_at: startedAt, finished_at: new Date().toISOString(),
        duration_ms: duration, success: true, retry_index: retryIndex,
        ...usage,
        finish_reason: String(result?.finish_reason || ''),
        price_table_version: priceTable?.version || '',
        estimated_cost_micros: pricedCost.status === 'known' ? null : estimated,
        actual_cost_micros: pricedCost.status === 'known' ? Number(pricedCost.cost_micros) : null,
        error_code: pricedCost.status === 'known' ? '' : pricedCost.reason,
      })
      this.#emitUsage(runId)
      return {
        text: String(result?.text || ''), usage, call_id: callId,
        // finish_reason 必须回传：它只落库不进返回值时，"被 max_tokens 截断"在引擎里根本看不见
        // （2026-11-23 R2：44 次 length 但引擎毫无感知，半截稿直接送检）。
        finish_reason: String(result?.finish_reason || ''),
        input_hash: sha256(stableStringify({ prompt_version: PROMPT_VERSION, stage, system: !!system, chars: String(prompt || '').length })),
        model: result?.model || model,
      }
    } catch (e) {
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(null)
      this.store.recordUsage({
        call_id: callId, run_id: runId, work_id: run.work_id, chapter_id: chapterId, stage,
        channel: run.channel, provider: '', model, reasoning_effort: run.reasoning_effort,
        started_at: startedAt, finished_at: new Date().toISOString(), duration_ms: duration,
        success: false, retry_index: retryIndex, ...usage,
        finish_reason: '', usage_unknown_reason: 'CALL_FAILED',
        price_table_version: this.deps.priceTable ? this.deps.priceTable().version : '',
        estimated_cost_micros: reserve === null ? null : Number(reserve), actual_cost_micros: null,
        error_code: String(e?.code || 'MODEL_CALL_FAILED'),
      })
      this.#emitUsage(runId)
      if (e && e.name === 'AbortError') throw e
      throw new AutopilotBlock('MODEL_CALL_FAILED', `模型调用失败（${stage}）：${e?.message || e}`, { call_id: callId })
    }
  }

  #finalReview(runId, chapters) {
    const steps = this.store.listSteps(runId)
    const commitSteps = steps.filter((s) => s.step === 'COMMIT' && s.status === 'DONE')
    const skippedSteps = steps.filter((s) => s.step === 'COMMIT' && s.status === 'SKIPPED')
    const qualityFailures = steps.filter((s) => s.step === 'QUALITY_CHECK' && s.status === 'FAILED')
    // 有 FAILED 但后来重跑成功是正常的；只有"最后一次不是 DONE"才算未解决。
    const unresolved = []
    for (const chapter of chapters) {
      const latest = steps.filter((s) => s.step === 'COMMIT' && s.chapter_id === chapter.chapter_id)
      const committed = latest.some((s) => s.status === 'DONE')
      const skipped = latest.some((s) => s.status === 'SKIPPED')
      if (!committed && !skipped) unresolved.push(chapter.chapter_id)
    }
    const totalChars = commitSteps.reduce((n, s) => n + (Number(s.detail?.chars) || 0), 0)
    // 提交回执是"正文/状态/游标同事务落地"的唯一证据（`ocb_commits`）。
    // 这里**只报告不阻断**：历史运行（本轮改造之前提交的章节）本来就没有回执，
    // 把它们判成失败等于让所有旧作品无法续跑。有回执却对不上（receipts < committed）
    // 才是值得追的信号，所以单独给一个 `receipts_missing` 计数供审计查看。
    let receipts = 0
    try { receipts = this.store.countCommitReceipts ? this.store.countCommitReceipts(runId) : 0 } catch { receipts = 0 }
    const receiptsMissing = Math.max(0, commitSteps.length - receipts)
    return {
      ok: unresolved.length === 0,
      reason: unresolved.length === 0 ? '全部目标章节已提交或按授权跳过' : `${unresolved.length} 章没有提交记录`,
      committed: commitSteps.length,
      skipped: skippedSteps.length,
      chars: totalChars,
      quality_retries: qualityFailures.length,
      // 回执数 < 已提交章节数 = 这些章节不是走原子提交落的（旧数据，或有人绕过了提交命令）。
      commit_receipts: receipts,
      receipts_missing: receiptsMissing,
      evidence: [
        `steps:${steps.length}`, `committed:${commitSteps.length}`, `skipped:${skippedSteps.length}`,
        `receipts:${receipts}`,
      ],
    }
  }

  #stage(runId, stage, chapterId, message) {
    const status = STAGE_STATUS[stage] || 'RUNNING'
    try {
      this.store.transition(runId, status, { stage, current_step: message })
    } catch {
      // 同一状态重复写入是合法的；非法迁移（例如已被取消）交给循环开头的 stop 判定。
    }
    this.#emit(runId, { type: 'stage', status, stage, chapter_id: chapterId, message })
  }

  #emitUsage(runId) {
    this.#emit(runId, { type: 'usage', status: '', stage: '', message: '' })
  }

  /** 构建并落一条完整事件（结构见方案 §10）。 */
  #emit(runId, { type = 'progress', status = '', stage = '', chapter_id = null, message = '', blocking_reason = null, payload = {} } = {}) {
    const run = this.store.getRun(runId)
    if (!run) return
    const summary = this.store.usageSummary(runId)
    const plan = run.plan || {}
    const chaptersTotal = Number(run.chapters_total) || runnableChapters(plan).length
    const chaptersDone = Number(run.chapters_done) || 0
    const stageIndex = CHAPTER_STEPS.indexOf(String(stage).replace('CHAPTER_', '').replace('STATE_PROPOSAL', 'STATE_PROPOSALS').replace('CHAPTER_COMMIT', 'COMMIT').replace('REPAIRING', 'QUALITY_CHECK'))
    const percent = progressPercent({
      chaptersDone, chaptersTotal,
      stageIndex: stageIndex >= 0 ? stageIndex : (stage === 'FINAL_REVIEW' ? 9 : stage === 'EXPORT_READY' ? 10 : 0),
      stageCount: CHAPTER_STEPS.length,
      finalStage: stage,
    })
    const startedAt = run.started_at ? Date.parse(run.started_at) : Date.now()
    const elapsed = Math.max(0, Date.now() - (Number.isFinite(startedAt) ? startedAt : Date.now()))
    const eta = chaptersDone > 0 && chaptersTotal > chaptersDone
      ? Math.round((elapsed / chaptersDone) * (chaptersTotal - chaptersDone))
      : null
    const actual = summary.actual_cost_micros
    const unknownReason = summary.unknown_cost_calls > 0
      ? (summary.usage_missing_calls > 0 ? '部分调用 provider 未返回 usage' : '部分调用没有价格表价格')
      : null
    const cost = {
      estimated_cny: plan?.estimate?.cost_cny?.p50 ?? null,
      actual_cny: summary.unknown_cost_calls > 0 ? null : formatCny(actual),
      currency: 'CNY',
      status: summary.unknown_cost_calls > 0 ? 'unknown' : 'known',
      unknown_reason: unknownReason,
      spent_cny: formatCny(summary.spent_micros),
      budget_cny: run.budget_limit_micros ? formatCny(run.budget_limit_micros) : null,
    }
    const charsGenerated = this.#charsGenerated(runId, chaptersDone)
    this.store.appendEvent(runId, {
      type, status: status || run.status, stage: stage || run.stage,
      payload: {
        event_id: '', run_id: runId, status: status || run.status, stage: stage || run.stage,
        step: run.current_step || '', percent,
        work_id: run.work_id, volume_id: run.current_volume_id, chapter_id: chapter_id ?? run.current_chapter_id,
        chapters_done: chaptersDone, chapters_total: chaptersTotal,
        chars_generated: charsGenerated,
        api_calls: summary.calls,
        usage: {
          prompt_tokens: summary.prompt_tokens, completion_tokens: summary.completion_tokens,
          reasoning_tokens: summary.reasoning_tokens, prompt_cache_hit_tokens: summary.prompt_cache_hit_tokens,
          prompt_cache_miss_tokens: summary.prompt_cache_miss_tokens, total_tokens: summary.total_tokens,
        },
        cost,
        elapsed_ms: elapsed, eta_ms: eta,
        message: message || '',
        blocking_reason,
        ...payload,
      },
    })
    return null
  }

  #charsGenerated(runId, chaptersDone) {
    if (!chaptersDone) return 0
    if (!this._charsCache) this._charsCache = new Map()
    const key = `${runId}:${chaptersDone}`
    if (this._charsCache.has(key)) return this._charsCache.get(key)
    const steps = this.store.listSteps(runId).filter((s) => s.step === 'COMMIT' && s.status === 'DONE')
    const total = steps.reduce((n, s) => n + (Number(s.detail?.chars) || 0), 0)
    this._charsCache.set(key, total)
    return total
  }
}

export { STAGE_STATUS, PROMPT_VERSION }
