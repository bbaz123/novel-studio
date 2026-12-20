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
import { genreViolationOf } from '../../genre/contract.mjs'
// 运行时 DSH 修复的纯函数层（提示词 / 严格信封解析 / covers 覆盖校验 / 修复指纹）：
// 判据独立成模块、不反向依赖 engine（避免成环），真正 spawn dsh 子进程只发生在宿主 server.js；
// 引擎只消费它的纯函数，才能在零计费的 fake 依赖下完整测通。
import {
  DSH_REPAIR_STAGE, buildDshProseRepairPrompt, buildDshProposalCorrectionPrompt, parseDshRepairResult,
  parseProposalCorrectionOutput, dshRepairFingerprint, buildGenreBoundaryRepairInstruction,
} from './runtime-fix.mjs'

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

/**
 * R4-07：appendCanonChanges 的「确定性业务拒绝」错误码——在写入任何变更行之前/事务回滚后抛出
 *（参数校验、题材边界复验、集合归属不符）。重试时重放同一批 changes 只会撞回同一个错误，
 * 因此这类失败要把 canon_append 标记成 failed（清空重放用的 changes），让重试**重新抽取**。
 * 不在此列表的错误（超时/崩溃/未知异常）可能副作用已发生，仍按 NR-06 用同一幂等键重放，不能重复追加。
 */
export const DETERMINISTIC_CANON_APPEND_CODES = Object.freeze([
  'CANON_WORK_REQUIRED', 'CANON_CHANGES_INVALID', 'CANON_CHANGE_SET_WORK_MISMATCH',
  'CHANGES_INVALID', 'GENRE_BOUNDARY_VIOLATION', 'WORK_ID_REQUIRED', 'WORK_NOT_FOUND',
  'CHAPTER_NOT_FOUND', 'CROSS_WORK_CHAPTER', 'INVALID_CHAPTER_ID', 'INVALID_MODE',
  'CHANGE_SET_NOT_FOUND', 'CHANGE_SET_NOT_EDITABLE',
  // R5-01：宿主 append 在写库前（事务内、回滚后抛出）会由 canon store 抛出的确定性校验码——
  // 例如 AI 给出不存在的角色定位（ENTITY_NOT_FOUND）或非法字段（MISSING_FIELDS / INVALID_STATE）；
  // 漏掉这些码会让重试永久重放同一批无效 changes（R4-07 只覆盖了题材/格式拒绝）。
  'ENTITY_NOT_FOUND', 'AMBIGUOUS_ENTITY', 'MISSING_FIELDS', 'MISSING_LOCATOR', 'MISSING_NAME',
  'EMPTY_FIELD', 'EMPTY_MEMORY', 'INVALID_STATE', 'INVALID_FORESHADOW_STATUS',
  'INVALID_RESOLVE_TARGET', 'INVALID_RESOLVES_REF', 'INVALID_CATEGORY_ID', 'INVALID_ID',
  'TARGET_KIND_MISMATCH', 'UNKNOWN_TARGET', 'UNSUPPORTED_OP', 'CHANGE_SET_WORK_MISMATCH',
])

/**
 * 把 step detail / 宿主返回的提案引用统一成 `{ type, id }` 列表（去重；只接受 event/memory 正整数 id）。
 * 同时兼容对象形态（proposal_refs）与旧字符串形态（authorized/pending 里的 `event:12`）。
 */
function normalizeProposalRefList(list) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    let type = ''
    let id = 0
    if (typeof raw === 'string') {
      const m = /^(event|memory):(\d+)$/.exec(raw.trim())
      if (m) { type = m[1]; id = Number(m[2]) }
    } else if (raw && typeof raw === 'object') {
      type = String(raw.type || '')
      id = Number(raw.id)
    }
    if ((type === 'event' || type === 'memory') && Number.isSafeInteger(id) && id > 0
      && !out.some((r) => r.type === type && r.id === id)) {
      out.push({ type, id })
    }
  }
  return out
}

/** 状态提案 item 级 schema：容器形状合法 ≠ 每一条都能入账（见 parseProposalOutput）。 */
const PROPOSAL_KINDS = new Set(['event', 'foreshadow', 'relationship', 'state'])
const PROPOSAL_FORESHADOW_STATUS = new Set(['', 'open', 'resolved'])

/**
 * `#callPaid` 的「前置门禁」错误码：在真正发起调用之前就抛错，不产生 usage 行。
 * 为什么要把它们单独列出来：预算/次数/定价是硬闸门，回退到另一个执行器只会绕过它；
 * 而且这类错误没有花掉调用，本步 `calls` 统计不能把它们算进去。
 */
const PAID_PREFLIGHT_CODES = new Set([
  'API_CALL_LIMIT_REACHED', 'BUDGET_REACHED', 'BUDGET_EXCEEDED', 'COST_UNVERIFIABLE',
  'RUN_NOT_FOUND', 'DSH_REPAIR_UNAVAILABLE',
])
/**
 * NR-08：DSH 通道「根本没发起调用」的三种前置不可用错误（未安装/未构建 dsh、并发槽满、开关关闭）。
 * 它们没有花掉任何调用：不写失败 usage、不预占预算、不占 api_call_limit 次数、
 * 不增加 dsh_repair_attempts、不记 DSH_REPAIR_FAILED —— 引擎同轮直接回退模型修复
 * （与 CR-18「关闭开关时不白耗额度」同一口径）。
 */
const DSH_UNAVAILABLE_CODES = new Set(['HARNESS_UNAVAILABLE', 'HARNESS_BUSY', 'DSH_REPAIR_DISABLED'])
const isDshUnavailableError = (e) => !!e && (
  DSH_UNAVAILABLE_CODES.has(String(e.code || ''))
  || DSH_UNAVAILABLE_CODES.has(String(e?.detail?.cause_code || ''))
)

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
 * 为什么"缺字段的未声明输出"也算非法而不是忽略：模型换了协议（例如回 `{proposals:[...]}`）时，
 * 忽略未知字段会得到"0 条提案"——一个**看起来成功、实际什么都没入账**的终态。
 * 宁可停下来让人看见协议变了，也不要让它在账本上消失。
 *
 * 2026-12-18 实测修订（作品 57 第 521/533/539/546/550 章反复阻塞）：deepseek-flash 会稳定返回合法的
 * `events` + `memory`，却在顶层**多带一个无害元数据字段**（实测 `note`、`notes`、`unused`、
 * `foreshadow_status`、`foreshadow_status_note`），旧写法一律 `UNDECLARED_FIELDS` 阻塞整本书，
 * 作者重试重新抽取，模型又换一个名字继续撞（约每 5–10 章一次）。所以两种情形必须分开：
 *   · events 或 memory **缺任一**（或其它类型错误）→ 仍是协议漂移，照旧 `STATE_PROPOSAL_INVALID` 停下；
 *   · events 与 memory **都在**、类型正确 → 只剥离顶层多余键，events/memory 原样按严格规则校验；
 *     被剥离的字段名经 `extra_fields` 返回，由引擎写进 step detail、决策账本与警告事件（**非静默**）。
 *
 * @param {string} raw 模型原始输出
 * @param {{maxEvents?:number, maxMemoryChars?:number}} [opts] 本次事件的协议上限；引擎按本章篇幅传
 *   `stateProposalEventCap(max(target_words, 实际正文字数))`，不传则用最小额度
 *   （`STATE_PROPOSAL_MAX_EVENTS`）。提示词与校验必须用**同一个数字**。
 * @returns {{events:Array, memory:string, canon_changes:Array, empty:boolean, extra_fields:string[]}} `empty=true` 仅表示"合法的空结果"；
 *   `extra_fields` 是被剥离的顶层未声明键（正常为 `[]`），调用方必须落账本，不得静默丢弃。
 *   `canon_changes` 是可选顶层字段（契约 §2 设定变更数组），缺省 `[]`；只做基本对象校验，
 *   详细 target/op/定位校验交给宿主 canon store（非法项不得在本层静默丢弃）。
 */
export function parseProposalOutput(raw, { maxEvents = STATE_PROPOSAL_MAX_EVENTS, maxMemoryChars = STATE_PROPOSAL_MAX_MEMORY_CHARS } = {}) {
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
  const allowed = new Set(['events', 'memory', 'canon_changes'])
  const extra = Object.keys(parsed).filter((k) => !allowed.has(k))
  // 顶层多出未声明字段：只有 events 与 memory **都在** 时才按"无害元数据"剥离并留痕（见函数注释）；
  // 缺任一字段说明协议换了（如 {proposals:[...]}），照旧停下暴露漂移。
  if (extra.length && (parsed.events === undefined || parsed.memory === undefined)) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `状态提案包含未声明字段：${extra.join('、')}（且缺少 events/memory）`)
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
  // 设定变更数组（可选）：必须是数组，元素必须是非空对象且带 op/target 基础字段。
  // 不在解析层静默丢弃非法项：非法即停并暴露具体下标；详细定位/取值校验由宿主 canon store 兜底。
  if (parsed.canon_changes !== undefined && !Array.isArray(parsed.canon_changes)) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', 'status.canon_changes 必须是数组')
    err.detail = { reason: 'INVALID_CANON_CHANGES', type: typeof parsed.canon_changes }
    throw err
  }
  const canonChanges = Array.isArray(parsed.canon_changes) ? parsed.canon_changes : []
  for (const [index, item] of canonChanges.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `设定变更第 ${index + 1} 条不是对象`)
      err.detail = { reason: 'CANON_ITEM_NOT_OBJECT', index }
      throw err
    }
    if (typeof item.op !== 'string' || !item.op.trim() || typeof item.target !== 'string' || !item.target.trim()) {
      const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', `设定变更第 ${index + 1} 条缺少 op/target`)
      err.detail = { reason: 'CANON_ITEM_FIELDS_INVALID', index }
      throw err
    }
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
    // summary/note 超长与事件超限同属"协议放不下"：旧宿主会静默 slice(0, 500)/(0, 300)，
    // 事实被截半却看起来入账成功。解析阶段就抛 STATE_PROPOSAL_TOO_LARGE，交给有界纠正合并。
    if (e.summary.length > STATE_PROPOSAL_MAX_SUMMARY_CHARS) {
      const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案第 ${index + 1} 条 summary ${e.summary.length} 字，超过上限 ${STATE_PROPOSAL_MAX_SUMMARY_CHARS}：不做静默裁剪`)
      err.detail = { reason: 'SUMMARY_TOO_LONG', index, chars: e.summary.length, max: STATE_PROPOSAL_MAX_SUMMARY_CHARS }
      throw err
    }
    if (typeof e.note === 'string' && e.note.length > STATE_PROPOSAL_MAX_NOTE_CHARS) {
      const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案第 ${index + 1} 条 note ${e.note.length} 字，超过上限 ${STATE_PROPOSAL_MAX_NOTE_CHARS}：不做静默裁剪`)
      err.detail = { reason: 'NOTE_TOO_LONG', index, chars: e.note.length, max: STATE_PROPOSAL_MAX_NOTE_CHARS }
      throw err
    }
  }
  // 超过协议上限**不静默裁剪**：`slice(0,...)` 会让多出来的状态无声消失，正是"状态入账不完整"
  // 的漂移入口。上限按本章篇幅缩放（`stateProposalEventCap`），且提示词与这里用**同一个数字**；
  // 超出就是模型没守契约 → 停下（作者可重试或改切分方案）。
  if (events.length > maxEvents) {
    const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案 ${events.length} 条，超过上限 ${maxEvents}：不做静默裁剪`)
    err.detail = { reason: 'TOO_MANY_EVENTS', count: events.length, max: maxEvents }
    throw err
  }
  if (memory.length > maxMemoryChars) {
    const err = new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', `状态提案 memory 段 ${memory.length} 字，超过上限 ${maxMemoryChars}：不做静默裁剪`)
    err.detail = { reason: 'MEMORY_TOO_LONG', chars: memory.length, max: maxMemoryChars }
    throw err
  }
  // 提示词**永远**要求两个字段（未授权的那个要求返回空数组/空串），所以"两个字段都没有"
  // 只可能是模型没按契约输出——那不是合法的空结果。
  if (parsed.events === undefined && parsed.memory === undefined) {
    const err = new AutopilotBlock('STATE_PROPOSAL_INVALID', '状态提案缺少 events/memory 字段（不是合法的空结果）')
    err.detail = { reason: 'MISSING_FIELDS' }
    throw err
  }
  return { events, memory: memory.trim(), canon_changes: canonChanges, empty: events.length === 0 && !memory.trim() && canonChanges.length === 0, extra_fields: extra }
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
    // 红线分级：只有 legacy 规则（命中项带 sourced !== true）才计入阻断阈值。
    // G6 新增的 sourced 红线（常见词/格式，如 仿佛/微微/一丝）命中再多也只进建议级，
    // 否则真实一键成书几乎每章都会被 major 阻断修复/失败；redlineTotal 仍用于 issue/message。
    const redlineHits = Array.isArray(redlines?.hits) ? redlines.hits : []
    const legacyRedlineCount = redlineHits
      .filter((h) => h && h.sourced !== true)
      .reduce((sum, h) => sum + (Number(h.count) || 0), 0)
    const sourcedRedlineCount = redlineHits
      .filter((h) => h && h.sourced === true)
      .reduce((sum, h) => sum + (Number(h.count) || 0), 0)
    issues.push({
      code: 'REDLINE_HITS', severity: legacyRedlineCount >= 3 ? 'major' : 'minor',
      message: `红线命中 ${redlineTotal} 处：${redlineHits.slice(0, 5).map((h) => h.pattern).join('、')}`,
      // 观测字段只在存在 sourced 命中时追加：旧 legacy-only issue 形状保持完全不变。
      ...(sourcedRedlineCount > 0 ? { legacy_count: legacyRedlineCount, sourced_count: sourcedRedlineCount } : {}),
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
 * 建议修复（minor）可自动修的问题码：只收能靠"改写正文"消除的项。
 * 为什么单独一份而不复用阻断集合：建议项修复失败不阻断，误收一个改不动的码只会白花一次修复调用，
 * 还会把作者的修复预算消耗在一个注定修不好的提示上。
 * 注意 REDLINE_HITS / TIC_OVERUSE 只有在 minor 档才进建议修复（major 档走阻断修复）。
 */
export const ADVISORY_FIXABLE_CODES = Object.freeze([
  'OVERSHOOTS_TARGET', 'DIALOGUE_HEAVY', 'REDLINE_HITS', 'TIC_OVERUSE', 'TIC_TAIL_TEMPLATE', 'CONTINUITY_WARNING',
])

/**
 * 阻断项（major/critical）里"改写正文能修"的码。不在集合里的阻断项属**不可改写**：
 * 例如 BLUEPRINT_AS_PROSE（模型交回的是规划不是正文）或将来新增却没在这里登记的问题码——
 * 继续修只会越修越偏，直接停并保留现场更诚实。
 * TOO_SHORT_TO_COMMIT 保留在可修集合里：既有 B3/B4 断言要求"太短"走同一条有界修复路径
 * （模型重写整章是最直接的修法），若把它归入不可改写会让既有行为回归。
 */
export const FIXABLE_BLOCKING_CODES = Object.freeze([
  'DIALOGUE_OVERLOAD', 'TIC_OVERUSE', 'SHORT_OF_TARGET', 'TOO_FEW_PARAGRAPHS', 'REPEATED_SCENE',
  'CONTINUITY_CRITICAL', 'REDLINE_HITS', 'OVERSHOOTS_TARGET', 'DIALOGUE_HEAVY', 'TIC_TAIL_TEMPLATE',
  'CONTINUITY_WARNING', 'TOO_SHORT_TO_COMMIT',
  // 题材越界可以通过“删掉/改写超题材元素”的定向修复消除（修复后重新过门禁）；
  // 不登记会让它掉进 unfixable 分支直接停，等于把可修的越界当成系统错误。
  'GENRE_BOUNDARY_VIOLATION',
])

/**
 * 门禁问题三分（阻断修复循环与建议修复共用同一套判定）：
 *   · blocking  —— major/critical，必须修；
 *   · advisory  —— minor 且属于可自动修的建议码，阻断清零后做一次建议修复；
 *   · unfixable —— blocking 中不属于可修集合的项，改写正文修不了，直接停。
 */
export function classifyGateIssues(issues) {
  const list = Array.isArray(issues) ? issues.filter((i) => i && typeof i === 'object') : []
  const blocking = list.filter((i) => i.severity === 'major' || i.severity === 'critical')
  const advisory = list.filter((i) => i.severity === 'minor' && ADVISORY_FIXABLE_CODES.includes(String(i.code || '')))
  const unfixable = blocking.filter((i) => !FIXABLE_BLOCKING_CODES.includes(String(i.code || '')))
  return { blocking, advisory, unfixable }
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

// ── 题材/叙事/设定变更上下文块（G1 context 提供；未提供时保持旧提示词逐字节不变）──

/** G1 genre_contract → 提示词文本（字符串/对象都兼容；block 是 buildGenreBlock 的成品）。 */
function genreContractText(contract) {
  if (!contract) return ''
  if (typeof contract === 'string') return contract.trim()
  if (typeof contract !== 'object') return ''
  const block = String(contract.block || '').trim()
  if (block) return block
  const lines = []
  if (contract.genre) lines.push(`题材：${String(contract.genre)}`)
  if (contract.world_mode) lines.push(`世界模式：${String(contract.world_mode)}`)
  const allowed = Array.isArray(contract.allowed) ? contract.allowed.map((x) => String(x)).filter(Boolean) : []
  const forbidden = Array.isArray(contract.forbidden) ? contract.forbidden.map((x) => String(x)).filter(Boolean) : []
  if (allowed.length) lines.push(`允许（题材内）：${allowed.join('、')}`)
  if (forbidden.length) lines.push(`禁止（越界）：${forbidden.join('、')}`)
  return lines.join('\n')
}

/**
 * G1 ctx.narrative_blocks（G4 生成的 {genre, rhythm, threads, foreshadow}）→ 提示词文本。
 * `includeGenre=false`：宿主已经单独提供 genre_contract 块时跳过 narrative.genre
 * （两者是同一份题材契约块；同时拼会把同一块契约重复注入提示词，CR-20）。
 */
function narrativeBlocksText(narrative, { includeGenre = true } = {}) {
  if (!narrative) return ''
  if (typeof narrative === 'string') return narrative.trim()
  if (typeof narrative !== 'object') return ''
  const parts = []
  for (const key of ['genre', 'rhythm', 'threads', 'foreshadow']) {
    if (key === 'genre' && !includeGenre) continue
    const text = String(narrative[key] || '').trim()
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/** canon_feedback（最近反馈文本数组，也兼容对象数组）→ 提示词文本。 */
function canonFeedbackText(feedback) {
  const list = Array.isArray(feedback) ? feedback : (feedback ? [feedback] : [])
  const lines = []
  for (const item of list) {
    if (typeof item === 'string') { if (item.trim()) lines.push(item.trim()); continue }
    if (!item || typeof item !== 'object') continue
    const head = [item.target, item.action].filter(Boolean).join('/')
    const ai = typeof item.ai_value === 'string' ? item.ai_value : (item.ai_value ? JSON.stringify(item.ai_value) : '')
    const author = typeof item.author_value === 'string' ? item.author_value : (item.author_value ? JSON.stringify(item.author_value) : '')
    const note = String(item.author_note || '')
    const text = [head ? `[${head}]` : '', note || author || ai].filter(Boolean).join(' ').trim()
    if (text) lines.push(text)
  }
  return lines.slice(-20).join('\n')
}

function hasCanonContext({ narrative = null, genreContract = null, canonFeedback = null } = {}) {
  return Boolean(genreContractText(genreContract) || narrativeBlocksText(narrative) || canonFeedbackText(canonFeedback))
}

/** 题材契约 + 叙事块 + 作者反馈：直接拼进提示词（空则返回 []，保持旧提示词字节不变）。 */
function canonContextBlocks({ narrative = null, genreContract = null, canonFeedback = null } = {}) {
  const blocks = []
  const genre = genreContractText(genreContract)
  if (genre) blocks.push('【题材契约（题材边界是唯一硬门槛，不得越过；不得修改题材边界本身）】', genre)
  // 题材契约块已单独给出时，narrative.genre 是同一份文本（G1 写进 narrative_blocks.genre）：
  // 只保留上面那一份，避免蓝图/正文提示词把整段契约重复注入（CR-20）。
  const nar = narrativeBlocksText(narrative, { includeGenre: !genre })
  if (nar) blocks.push('【叙事约束（题材/节奏/线程/伏笔）】', nar)
  const fb = canonFeedbackText(canonFeedback)
  if (fb) blocks.push('【作者反馈（对设定修改的意见：优先遵循，不要重复已被拒绝的改法）】', fb)
  return blocks.length ? ['', ...blocks] : []
}

/** 从 stage/append 依赖返回值里取 change_set id（兼容几种常见包装；取不到返回 0）。 */
function canonChangeSetIdOf(result) {
  if (result === null || result === undefined) return 0
  if (typeof result === 'number' || typeof result === 'string') {
    const n = Number(result)
    return Number.isSafeInteger(n) && n > 0 ? n : 0
  }
  if (typeof result !== 'object') return 0
  for (const key of ['change_set_id', 'changeSetId', 'id']) {
    const n = Number(result[key])
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  const nested = result.change_set && typeof result.change_set === 'object' ? Number(result.change_set.id) : 0
  return Number.isSafeInteger(nested) && nested > 0 ? nested : 0
}

/**
 * 一批 canon_changes 的稳定哈希（键排序后的 JSON → sha256）。
 * 用途：stage/append 的幂等键由它派生——同一批变更（同一 run/章/phase）重复调用得到同一把键，
 * 宿主据此复用已登记的草稿集/跳过重复追加（CR-16 断点恢复幂等；旧宿主忽略这些附加字段也能工作）。
 */
function canonChangesHash(changes) {
  return sha256(stableStringify(Array.isArray(changes) ? changes : []))
}

/** stage/append 的稳定幂等键（与 changes 的键顺序无关；phase 区分 pre/post）。 */
function canonIdempotencyKey({ runId, chapterId, phase, changesHash }) {
  return `ocb:canon:${String(phase || 'pre')}:${String(runId ?? '')}:${Number(chapterId) || 0}:${String(changesHash || '')}`
}

export function buildBlueprintPrompt({
  contextText, chapter, run, prev = null, mandatoryBlock = '',
  narrative = null, genreContract = null, canonFeedback = null, canonEnabled = false,
}) {
  // 新题材/叙事/设定变更模式只在显式启用或提供了新上下文块时生效：
  // 旧调用（无新参数）必须与旧输出**逐字节相同**（sha256 冻结断言守着）。
  const canonActive = canonEnabled === true || hasCanonContext({ narrative, genreContract, canonFeedback })
  // P3.1：本章有目标时才收紧蓝图（节拍 3–4、并插入「本章边界」段）。
  // 没有目标的老计划/非 OCB 调用继续走原来的 3–6 条分支——那条路径的输出必须与收紧前
  // **逐字节相同**（sha256 断言守着），所以这里只做插值，不动任何既有字面量。
  const chapterGoal = String(chapter?.goal || '').trim()
  const beatsHint = chapterGoal ? '3-4' : '3-6'
  const beatsConstraint = chapterGoal ? '3–4' : '3–6'
  return [
    '你是长篇小说的结构编辑。只输出**一个** JSON 对象本身（不要解释、不要 Markdown 代码块、不要在 JSON 前后写任何文字）。',
    canonActive
      ? `JSON 结构：{"goal": "本章目标（一句话）", "beats": ["${beatsHint} 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字, "canon_changes": [{"op": "add|update|remove|resolve", "target": "character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory", "id": 数字, "name": "名称（按名称查找时填）", "lookup": {}, "data": {}, "reason": "为什么改", "evidence": "正文依据"}]}`
      : `JSON 结构：{"goal": "本章目标（一句话）", "beats": ["${beatsHint} 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字}`,
    `约束：goal 不超过 80 字；beats ${beatsConstraint} 条、每条不超过 60 字；must_include 最多 5 条、每条不超过 40 字；hook 不超过 60 字。保持简短，这是规划不是正文。`,
    '你的输出会被程序直接 JSON.parse：多一个字符（解释/注释/尾随逗号）就会导致整章无法生成。',
    ...(canonActive ? [
      '',
      '【题材内创作权限（自动生效，无需逐项确认）】',
      '- 题材边界是唯一硬门槛：不得越过题材边界，也不得修改作品的题材边界本身。',
      '- 题材内 AI 全权：可以新增/修改/删除角色设定与状态、增减角色（删除为归档）、改关系/知识边界/世界规则/词条/剧情线/伏笔（埋下/推进/回收）/事件/长期记忆；需要改设定时写入输出 JSON 的可选 canon_changes 数组（没有就写 []），每项给 reason 与 evidence。',
      '- 不得提前写后续章：后续章的转折、揭示、解决都不在本章规划或发生；canon_changes 只记录本章会发生的变更，不得为后续章提前埋设定或改状态。',
      `- 节拍上限不变：beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内；单章结构为 1 个主线推进 + 可选 0–1 个支线触点或日常闲笔、1 次转折、1 个章末钩子。`,
    ] : []),
    // 本章边界属于**硬约束**：放在可裁剪的上下文之前（同 mandatoryBlock 的理由）。
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要实现的）：${chapterGoal.slice(0, 600)}`,
      '- 不得提前实现后续章节的目标：后续章的转折、揭示、解决都不在本章发生。',
      '- 大纲与剧情线摘要只用于避免矛盾（人名、地点、已发生事实），不是本章要写的内容。',
      canonActive
        ? `- 单章结构：1 个主线推进 + 可选 0–1 个支线触点或日常闲笔、1 次转折、1 个章末钩子；beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内。`
        : `- 单章只写 1 个主场景、1 次转折、1 个章末钩子；beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内。`,
    ] : []),
    // 必达约束放在**被裁剪的上下文之前**：上下文可以按预算截断，硬约束不行。
    // 这一段由 ai/context/mandatory.mjs 生成并按条目校验送达（缺一条就不调用模型）。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    ...(canonActive ? canonContextBlocks({ narrative, genreContract, canonFeedback }) : []),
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
    canonActive
      ? '要求：题材边界是唯一硬门槛；题材内可以自由新增/修改/删除设定、角色、关系、知识、世界规则、词条、剧情线、伏笔、事件与记忆（用 canon_changes 表示并给 reason/evidence），不得越过题材边界；蓝图只规划，不写正文。'
      : '要求：不要引入上下文里不存在的新角色/新设定；蓝图只规划，不写正文。',
  ].join('\n')
}

/**
 * 正文提示词。与其它提示词构造函数一样导出：P3.1 的「无 goal 逐字节不变」只有在离线断言里
 * 才能守住（sha256 对一个固定入参），而写在引擎私有方法里就只能靠肉眼。
 */
export function buildProsePrompt({
  contextText, blueprint, chapter, run, style, mandatoryBlock = '',
  narrative = null, genreContract = null, canonFeedback = null, canonBlock = '', canonEnabled = false,
}) {
  const ticWords = ticWordsOf(style)
  const actionWords = ticWords.filter((w) => w !== '像是')
  // 新题材/叙事/设定变更模式只在显式启用或提供了新上下文块/canonBlock 时生效；
  // 旧调用（无新参数）必须与旧输出**逐字节相同**（sha256 冻结断言守着）。
  const canonActive = canonEnabled === true
    || Boolean(String(canonBlock || '').trim())
    || hasCanonContext({ narrative, genreContract, canonFeedback })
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
    canonActive
      ? '题材边界是唯一硬门槛：题材内可自由补全、修改或新增角色、设定、关系、知识、伏笔、事件与记忆，并自动入设定库；不得越过题材边界；不得违背本次草稿设定变更块；下面由服务端装配的上下文仍须遵守（与本次草稿设定变更块冲突时，以本次草稿设定变更块为准）。'
      : '必须遵守下面由服务端装配的上下文；不得引入上下文中不存在的角色、设定或事实。',
    // 硬约束先于可裁剪的上下文出现（见 ai/context/mandatory.mjs 的送达契约）。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    ...(canonActive ? canonContextBlocks({ narrative, genreContract, canonFeedback }) : []),
    ...(canonActive && String(canonBlock || '').trim() ? [
      '',
      '【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】',
      String(canonBlock).trim().slice(0, 8000),
    ] : []),
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要写的）：${chapterGoal.slice(0, 600)}`,
      '- 只写本章目标：不得提前实现后续章节的目标，后续章的转折、揭示、解决都不在本章发生。',
      '- 上下文里的大纲/剧情线摘要只用于避免矛盾（人名、地点、已发生事实），不是本章要写的内容。',
      canonActive
        ? '- 单章结构：1 个主线推进 + 可选 0–1 个支线触点或日常闲笔；1 次转折、1 个章末钩子。'
        : '- 单章只写 1 个主场景、1 次转折、1 个章末钩子。',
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
    ...(canonActive ? [
      '【网文手感与创作自由（自动生效，不设配额）】',
      '- 角色口吻优先：可以写日常过场、闲笔、斗嘴、生活细节、情绪缓冲、支线小事件；有功能的“水”允许，不设字数/次数配额；反对的是无功能的复述与注水。',
      '- 玩梗/搞笑/腹黑：以角色口吻与情境自然带出，不解释笑话、不 OOC、符合时代与题材（古代/正剧不乱塞现代网络梗，穿越/现代设定除外）；腹黑靠对话与后果。',
      '- 每章仍要有主推进、变化与章末钩子；主线可交织 0–1 个支线触点或日常闲笔，不强制每章碰支线。',
      '- 自埋伏笔：自然埋 0–2 条、有正文证据、可回收；不强制每章埋，未闭合伏笔不是错误。',
    ] : []),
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
export function buildReviewPrompt({ text, chapter, blueprint, narrative = null, genreContract = null, canonEnabled = false }) {
  const canonActive = canonEnabled === true || hasCanonContext({ narrative, genreContract })
  return [
    '你是网文编辑，正在复审一章正文。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    'JSON 结构：{"verdict":"pass|issues","severity":"none|minor|major","summary":"一句话结论","findings":[{"quote":"原文逐字片段","issue":"问题","impact":"对读者的影响","severity":"minor|major"}]}',
    '检查项：①是否复述了前文/上一章的场景与对话；②对话段落是否占比过高、叙述是否退化成舞台提示；③情绪转折有没有动作/物件支撑；④章末钩子是不是微小动作收束；⑤是否出现抽象抒情或模板化金句；⑥篇幅是否与目标严重偏离；⑦主角动机是否清楚可追。',
    ...(canonActive ? [
      '审稿口径（题材内创作自由）：有功能的闲笔、日常过场、玩梗/斗嘴、支线触点、尚未闭合的伏笔是正文的组成部分，不得当作低价值冗余或硬伤；不要因“出现未登记角色/设定”判违规（题材内新增/修改设定会自动入设定库）；只指出复述、无功能注水、与本次草稿设定冲突、越过题材边界、提前写后续章等真实问题。',
    ] : []),
    'findings 最多 5 条，每条 quote 不超过 40 字，必须是正文里逐字存在的片段；没有问题就 verdict=pass、findings 为空数组。',
    ...(canonActive ? canonContextBlocks({ narrative, genreContract }) : []),
    '',
    `【本章】第 ${chapter.index} 章《${chapter.title || ''}》 目标 ${chapter.target_words || 2000} 字`,
    '【本章蓝图】',
    JSON.stringify(blueprint || {}, null, 2).slice(0, 3000),
    '【正文】',
    String(text || '').slice(0, 12000),
  ].join('\n')
}

/** 状态提案的最小协议额度（≤1000 字章节用这个数）。超出即停，**不**静默裁剪。 */
export const STATE_PROPOSAL_MAX_EVENTS = 10
/** 状态提案额度的硬封顶：再长的章节也不会放宽到这个数以上。 */
export const STATE_PROPOSAL_MAX_EVENTS_CAP = 20
export const STATE_PROPOSAL_MAX_MEMORY_CHARS = 4000
/** 单条事件的 summary 字数额度：提示词、解析、宿主三处共用同一个数字；超长抛出、不裁剪。 */
export const STATE_PROPOSAL_MAX_SUMMARY_CHARS = 500
/** 单条事件的 note 字数额度（同上）。 */
export const STATE_PROPOSAL_MAX_NOTE_CHARS = 300

/**
 * 状态提案的事件额度按**本章目标字数**缩放。
 *
 * 为什么不再固定 8 条：2026-12-13 的真实成书实测里，一章约 1000 字的正文被抽出 9 条
 * 真实发生的状态（人物知道了什么、伏笔开了什么），固定上限把"模型正常抽出的事实"
 * 当成了违约，整本书停在 STATE_PROPOSALS，只能靠作者点重试赌一次采样。
 * 按篇幅给额度后，短章仍拿小额度，长章不至于因为多两条事实就整本停摆；
 * 越限**仍然不静默裁剪**（多出来的状态必须让作者看见）。
 *
 * 口径：1,000 字 → 10；每多 500 字 +2；3,500 字及以上封顶 20。
 * 提示词与校验都读这一个函数，避免"提示词写 8、校验按 10"的漂移。
 */
export function stateProposalEventCap(targetWords) {
  const words = Math.max(0, Math.min(20000, Number(targetWords) || 0))
  const extra = Math.max(0, Math.floor((words - 1000) / 500))
  return Math.min(STATE_PROPOSAL_MAX_EVENTS_CAP, STATE_PROPOSAL_MAX_EVENTS + extra * 2)
}

/**
 * 修稿请求的输入上限。**不是截断阈值**：超过就停下来报错，而不是"只修前 30000 字再声称整章修过"。
 * 真实章节 2000–4000 字，这个上限只用于挡住异常输入（把整本书粘进一章）。
 */
export const REPAIR_TEXT_MAX_CHARS = 30000
/** 状态抽取的输入上限（同上：超限即停，不静默截掉尾部事实）。 */
export const EXTRACTION_TEXT_MAX_CHARS = 20000

/**
 * 修复后的篇幅验收区间：下限 = ceil(目标 × 0.6)（防止越修越短）；
 * 上限 = min(floor(目标 × 1.8), 连续性告警上限) —— 连续性告警上限（如 600 字目标 → 750 字）
 * 常常比质量上限（1080 字）更严格；只按 1.8 倍修，修完仍会踩连续性告警，
 * 所以必须把更严格的那个写进提示词，交给模型一次改到位。
 */
function repairLengthLimit({ targetWords, issues = [], continuity = null } = {}) {
  const target = Math.max(300, Number(targetWords) || 2000)
  const minChars = Math.ceil(target * 0.6)
  let maxChars = Math.floor(target * 1.8)
  const consider = (raw) => {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) maxChars = Math.min(maxChars, Math.floor(n))
  }
  for (const i of (Array.isArray(issues) ? issues : [])) {
    if (i && i.code === 'CONTINUITY_WARNING') consider(i.upper)
  }
  for (const f of ((continuity && continuity.findings) || [])) {
    if (f) consider(f?.evidence?.upper ?? f?.upper)
  }
  // 目标很小而连续性上限更低时，至少保证区间合法（min ≤ max），否则提示词会自相矛盾。
  if (maxChars < minChars) maxChars = minChars
  return { minChars, maxChars }
}

export function buildRepairPrompt({
  text, issues, chapter, mandatoryBlock = '', blueprint = null, ticWords = null, lengthLimit = null,
  canonEnabled = false, canonBlock = '', narrative = null, genreContract = null,
}) {
  const canonActive = canonEnabled === true
    || Boolean(String(canonBlock || '').trim())
    || hasCanonContext({ narrative, genreContract })
  const ticList = (Array.isArray(ticWords) && ticWords.length ? ticWords : DEFAULT_TIC_WORDS)
    .filter((w) => String(w || '').trim())
    .join(' / ')
  const list = Array.isArray(issues) ? issues.filter((i) => i && typeof i === 'object') : []
  const hasCode = (code) => list.some((i) => i.code === code)
  // "长度类"的连续性告警：带 upper 上限，或 finding_code 含 length（如 chapter_length_over）；
  // 非长度告警（剧情线停滞之类）不该让模型去压缩正文。
  const lengthWarned = list.some((i) => i.code === 'CONTINUITY_WARNING'
    && (Number(i.upper) > 0 || /length/i.test(String(i.finding_code || ''))))
  const limit = lengthLimit && Number(lengthLimit.minChars) > 0
    && Number(lengthLimit.maxChars) >= Number(lengthLimit.minChars)
    ? { minChars: Math.ceil(Number(lengthLimit.minChars)), maxChars: Math.floor(Number(lengthLimit.maxChars)) }
    : null
  const rangeText = limit ? `${limit.minChars}–${limit.maxChars} 字` : ''
  const targetRange = limit ? `${rangeText}以内` : '目标区间内'
  return [
    '你是小说修稿编辑。下面是一章正文和它的质检问题。请**只输出修好后的完整正文**，不要解释、不要 JSON。',
    '要求：只做定向修复，保留原有情节与人物，不要整章重写；修完必须仍然是一章完整正文。',
    '未获授权不得新增世界规则、改写既定事实或改变人物身份；已成立的事件、视角与章末落点必须保留。',
    // 新口径：修稿仍不新增设定，但不得把有功能的闲笔/玩梗/支线触点/未闭合伏笔当错误删掉。
    ...(canonActive ? [
      '注意：有功能的闲笔、日常过场、玩梗/斗嘴、支线触点、尚未闭合的伏笔是正文的一部分，修复时保留它们；不得把未闭合伏笔当错误，也不得为了压缩篇幅删掉有功能的闲笔或玩梗。',
      ...(String(canonBlock || '').trim() ? [
        '【本次草稿设定变更（修稿不得推翻；与旧上下文冲突时以此为准）】',
        String(canonBlock).trim().slice(0, 4000),
      ] : []),
    ] : []),
    // 修稿必须带**同一份**硬约束与冻结蓝图：只给"质检问题"会让修复把设定改回去。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    ...(blueprint ? ['', '【冻结的本章蓝图（不得改动）】', JSON.stringify(blueprint, null, 2).slice(0, 4000)] : []),
    // 篇幅区间必须写进提示词：只列问题码，模型不知道"修到多少字算合格"。
    ...(limit ? [`【篇幅要求】篇幅必须控制在 ${rangeText}之间（硬上限 ${limit.maxChars} 字）。超过硬上限或明显不足都会被重新判为不合格。`] : []),
    ...(hasCode('OVERSHOOTS_TARGET') || lengthWarned ? [
      `本轮重点（篇幅超长）：把正文压缩到 ${targetRange}——删掉重复的盘算、重复的内心独白、重复的对话与寒暄，保留关键情节、人物动机与章末钩子，不要整章重写、不要丢弃核心事件。`,
    ] : []),
    ...(hasCode('SHORT_OF_TARGET') ? [
      `本轮重点（篇幅不足）：把正文扩写到 ${targetRange}——补动作的结果、环境的可见变化、人物关系的推进，不灌水、不重复前文、不用总结句凑字数。`,
    ] : []),
    ...(hasCode('TOO_FEW_PARAGRAPHS') ? [
      '本轮重点（段落过少）：把正文拆成至少 3 个自然段（场景切换、动作与对白交替处自然分段），保持段落边界清晰。',
    ] : []),
    ...(hasCode('DIALOGUE_OVERLOAD') || hasCode('DIALOGUE_HEAVY') ? [
      '本轮重点（对话过载）：把**至少三分之一**的对白段落改写成非对白推进——动作结果、环境变化、设定信息、关系变化；对白不能连续两段没有动作包裹；允许删掉重复寒暄。改完对话段落占比要明显低于 55%。',
    ] : []),
    ...(hasCode('GENRE_BOUNDARY_VIOLATION') ? [
      // 与 DSH 提示词共用同一份 buildGenreBoundaryRepairInstruction 文案，并按 world_mode 生成：
      // low_fantasy 允许系统/异能、high_fantasy 允许修仙/魔法，不能再写死"换成现实日常细节"。
      buildGenreBoundaryRepairInstruction({
        hit: list.find((i) => i.code === 'GENRE_BOUNDARY_VIOLATION'),
        genreContract,
      }),
    ] : []),
    ...(hasCode('REPEATED_SCENE') ? [
      '本轮重点（复述上一章）：删掉与上一章重复的场景与对白，换一个切入方式重写开场（场景中段 / 对话中段 / 物件特写 / 时间跳跃后置），只保留本章独有的推进。',
    ] : []),
    ...(hasCode('TIC_OVERUSE') ? [
      `本轮重点（惯性词过量）：把「${ticList}」压到每章各不超过 1 次；重复的动作句改成具体动作、环境结果，或直接删。`,
    ] : []),
    ...(hasCode('TIC_TAIL_TEMPLATE') ? [
      '本轮重点（章末收束）：最后一句不要停在"他做了个小动作"，要引出新问题、付出代价，或把钩子落到具体物件/决定上。',
    ] : []),
    ...(hasCode('REDLINE_HITS') ? (() => {
      // 把红线命中的具体词从质检消息里取出来，逐词交代"必须消失"——只说"有红线命中"模型改不动。
      const msg = list.find((i) => i.code === 'REDLINE_HITS')?.message || '';
      const words = msg.split('：').slice(1).join('：').split(/[、，,]/).map((s) => s.trim()).filter(Boolean);
      return [`本轮重点（红线词必须消失）：${words.join('、') || '见质检清单'} 这些词一个都不能留，换成具体动作或删掉整句；不要用近义词替换。`];
    })() : []),
    '',
    '【质检问题】',
    ...list.map((i) => `- [${i.severity}] ${i.code}: ${i.message}`),
    '',
    '【原正文（完整，不得只修开头）】',
    String(text || ''),
    '',
    `【本章目标】第 ${chapter.index} 章《${chapter.title || ''}》，约 ${chapter.target_words || 2000} 字。`,
  ].join('\n')
}

export function buildProposalPrompt({ text, chapter, wants, maxEvents = null, canonEnabled = false }) {
  // 提示词里的数字必须与 parseProposalOutput 收到的 maxEvents 完全一致：
  // 两处各算一次，会把「按上限写满 → 校验却按更小的数拦」变成必然踩的坑。
  const cap = maxEvents === null || maxEvents === undefined
    ? stateProposalEventCap(chapter?.target_words)
    : Number(maxEvents)
  return [
    '你是小说状态记录员。请从本章正文抽取可以入账的状态变化，只输出一个 JSON 对象。',
    canonEnabled
      ? 'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章新增、后续章节仍需要知道的事实增量", "canon_changes": [{"op": "add|update|remove|resolve", "target": "character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory", "id": 12, "name": "名称（按名称查找时填）", "lookup": {}, "data": {}, "reason": "为什么改", "evidence": "正文依据"}]}'
      : 'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章新增、后续章节仍需要知道的事实增量"}',
    // 2026-12-18 实测：模型会在合法 events/memory 旁多带顶层元数据字段（note/notes/unused 等），
    // 旧解析一律阻塞整本书。这里先把顶层约束写死；解析端仍会剥离并记录（不静默）作为兜底。
    canonEnabled
      ? '顶层只允许 events、memory 与 canon_changes 三个字段：不要输出 note、notes、unused、foreshadow_status 等任何其它顶层字段（note 只能写在每条 event 里面）。'
      : '顶层只允许 events 与 memory 两个字段：不要输出 note、notes、unused、foreshadow_status 等任何额外顶层字段（note 只能写在每条 event 里面）。',
    `只写正文里**确实发生**的事；不要推测、不要补充背景。事件 0–${cap} 条。`,
    // 限额行与 parseProposalOutput 的校验共用同一组常量：提示词不写限额，模型就会写超长再被拦。
    `memory 不超过 ${STATE_PROPOSAL_MAX_MEMORY_CHARS} 字；每条 event 的 summary 不超过 ${STATE_PROPOSAL_MAX_SUMMARY_CHARS} 字、note 不超过 ${STATE_PROPOSAL_MAX_NOTE_CHARS} 字。`,
    // memory 只能是**增量**：单章摘要不能替换全书长期摘要（否则前 30 章的事实会被这一章挤掉）。
    'memory 只写"这一章新出现的事实"，不要写全书摘要、不要重复已有记忆、不要写"前文回顾"。',
    ...(wants.events ? [] : ['本次运行未授权事件提案：events 返回空数组。']),
    ...(wants.memory ? [] : ['本次运行未授权记忆提案：memory 返回空字符串。']),
    // 题材内设定变更（一键成书自动入账）：不受 events/memory 授权开关限制，但只记录正文确实发生的。
    ...(canonEnabled ? [
      'canon_changes 是可选字段（可为空数组 []）：记录正文里**确实发生**的设定变更——角色新增/修改/删除归档与状态、角色关系、角色知识边界、世界规则/词条、剧情线、伏笔埋下与回收（op=resolve）、事件、长期记忆；op=add|update|remove|resolve，target=character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory；用 id 或 name/lookup 定位，data 写变更后内容，每项必须给 reason 与 evidence（正文依据）。',
      'canon_changes 在题材边界内自动入账，不受 events/memory 授权开关影响；不得越过题材边界，不得提前写后续章；没有变更就返回 []。',
    ] : []),
    '',
    '【作品】' + (chapter.work_title || ''),
    '【本章】第 ' + chapter.index + ' 章《' + (chapter.title || '') + '》',
    '【正文（完整）】',
    String(text || ''),
  ].join('\n')
}

/** 状态提案首次输出的"松散"统计：解析失败时仍要如实回答"模型实际输出了几条 / 几个字"。 */
function looseProposalStats(raw) {
  const loose = extractJson(raw) || {}
  const events = Array.isArray(loose?.events) ? loose.events : []
  const memory = typeof loose?.memory === 'string' ? loose.memory : ''
  return { loose, events, memory, eventsCount: events.length, memoryChars: memory.length }
}

/**
 * 超限的「首次 X，上限 Y」口径：决策理由与失败文案共用同一份措辞。
 * 为什么集中在一处：两处各自拼数字迟早漂移，而作者/审计正是拿这句话核对"到底几条、上限多少"。
 */
function proposalOverflowHead(detail, fallbackMax) {
  const d = detail && typeof detail === 'object' ? detail : {}
  const reason = String(d.reason || 'TOO_MANY_EVENTS')
  if (reason === 'MEMORY_TOO_LONG') {
    return `状态提案 memory 首次 ${Number(d.chars) || 0} 字，上限 ${Number(d.max) || STATE_PROPOSAL_MAX_MEMORY_CHARS}`
  }
  if (reason === 'SUMMARY_TOO_LONG') {
    return `状态提案第 ${(Number(d.index) || 0) + 1} 条 summary 首次 ${Number(d.chars) || 0} 字，上限 ${Number(d.max) || STATE_PROPOSAL_MAX_SUMMARY_CHARS}`
  }
  if (reason === 'NOTE_TOO_LONG') {
    return `状态提案第 ${(Number(d.index) || 0) + 1} 条 note 首次 ${Number(d.chars) || 0} 字，上限 ${Number(d.max) || STATE_PROPOSAL_MAX_NOTE_CHARS}`
  }
  return `状态提案首次 ${Number(d.count) || 0} 条，上限 ${Number(d.max) || fallbackMax}`
}

function proposalOverflowFailureMessage(detail, fallbackMax) {
  return `${proposalOverflowHead(detail, fallbackMax)}，纠正 1 次后仍超限（不作静默裁剪）`
}

function proposalOverflowRetryReason(detail, fallbackMax, dshAvailable) {
  const strategy = dshAvailable
    ? '先请求 DSH 运行时修复合并，失败/未通过校验时至多回退一次普通模型纠正'
    : 'DSH 通道未接线，直接调用一次普通模型纠正'
  return `${proposalOverflowHead(detail, fallbackMax)}：${strategy}（只合并同类事实、不删事实、不改事实；仍超限则停下，绝不裁剪）`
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
    const committedBefore = this.#committedCount(runId, chapters)
    this.store.updateRun(runId, {
      chapters_total: chapters.length,
      chapters_skipped: skipped,
      chapters_done: committedBefore,
    })
    this.#emit(runId, {
      type: 'run_started', status: 'RUNNING', stage: 'RUNNING',
      // 重试/恢复时别说成"开始执行"却不提已完成章数：已提交的章节不会重跑（下面的循环按 COMMIT 跳过），
      // 消息里如实写出"已完成 N 章不重跑"，免得作者从日志误以为从第 1 章重新开始。
      message: committedBefore > 0
        ? `继续执行：${chapters.length} 章（已完成 ${committedBefore} 章不重跑，跳过 ${skipped} 章）`
        : `开始执行：${chapters.length} 章（跳过 ${skipped} 章）`,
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
          // 回执若带设定变更组 id：回填时如实带出（非空才写，旧回执字段不变）。
          ...((Number(receipt.canon_change_set_id) || Number(receipt.detail?.canon_change_set_id) || 0) > 0
            ? { canon_change_set_id: Number(receipt.canon_change_set_id) || Number(receipt.detail?.canon_change_set_id) }
            : {}),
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

    // 题材内创作权限模式：宿主给了题材/叙事/设定变更上下文，或接了 canon 新依赖时启用；
    // 旧宿主/旧离线测试（两者都没有）保持旧提示词、旧步骤与旧调用次数，逐字节兼容。
    const canonActive = Boolean(
      typeof this.deps.stageCanonChanges === 'function'
      || typeof this.deps.appendCanonChanges === 'function'
      || hasCanonContext({ narrative: ctx.narrative_blocks, genreContract: ctx.genre_contract, canonFeedback: ctx.canon_feedback }),
    )

    // ── BLUEPRINT ──
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    const bpStep = this.store.getStep(runId, chapterId, 'BLUEPRINT')
    const bpDetail = bpStep && bpStep.detail && typeof bpStep.detail === 'object' ? bpStep.detail : {}
    const stepBlueprint = bpDetail.blueprint && typeof bpDetail.blueprint === 'object' && !Array.isArray(bpDetail.blueprint)
      ? bpDetail.blueprint : null
    const reusedFromStep = Boolean(bpStep && bpStep.status === 'DONE' && stepBlueprint)
    // 崩溃窗口（CR-16）：stage 调用前我们会把蓝图与 canon_stage 标记写进步骤明细；若副作用已发生
    // 但进程在 finishStep 前崩溃，步骤停在 RUNNING/INTERRUPTED/FAILED。恢复时照样取回已保存蓝图与
    // 已登记的 change_set_id，避免重新生成蓝图或重复建集。
    const recoveredPendingBp = Boolean(!reusedFromStep && stepBlueprint
      && ['RUNNING', 'INTERRUPTED', 'FAILED'].includes(String(bpStep?.status || '')))
    let blueprint = (reusedFromStep || recoveredPendingBp ? stepBlueprint : null) || this.#readBlueprint(meta)
    let freshBlueprint = false
    let bpCall = null
    // 断点恢复：从 BLUEPRINT step detail 取回 change_set_id 与草稿设定块，不重复建变更组、不重复计费。
    // 不只认 DONE：崩溃前 patchStepDetail 落下的 staged 标记同样可信（只有 stage 成功后才写）。
    let changeSetId = Number(bpDetail.change_set_id) || 0
    let canonBlock = String(bpDetail.canon_block || '')
    let canonStagedCount = Number(bpDetail.canon_changes_count) || 0
    let canonStageMarker = bpDetail.canon_stage && typeof bpDetail.canon_stage === 'object' ? bpDetail.canon_stage : null
    if (!blueprint) {
      this.#stage(runId, 'BLUEPRINT', chapterId, `第 ${planned.index} 章：生成蓝图`)
      const blueprintPrompt = buildBlueprintPrompt({
        contextText: ctx.text, chapter: chapterCtx, run, prev: prevBrief, mandatoryBlock: mandatoryBlock.text,
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
        canonFeedback: ctx.canon_feedback || null,
        canonEnabled: canonActive,
      })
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
      bpCall = bp
      freshBlueprint = true
    }
    // 蓝图阶段草稿设定变更：解析保留的 canon_changes（可为空）交给宿主登记成 draft change set，
    // 返回的 block 写进正文提示词（与旧上下文冲突时以该块为准）。登记发生在正文之前：
    // 失败即阻断本章（不能带着没登记的草稿设定成文）；step detail 记下 change_set_id 供断点复用。
    const blueprintCanonChanges = Array.isArray(blueprint?.canon_changes) ? blueprint.canon_changes : []
    let canonStagedNow = false
    if (!changeSetId && blueprintCanonChanges.length > 0) {
      if (typeof this.deps.stageCanonChanges === 'function') {
        const stageChangesHash = canonChangesHash(blueprintCanonChanges)
        const stageIdempotencyKey = canonIdempotencyKey({
          runId, chapterId, phase: 'pre', changesHash: stageChangesHash,
        })
        const pendingStageMarker = {
          phase: 'pre', changes_hash: stageChangesHash, idempotency_key: stageIdempotencyKey,
          changes_count: blueprintCanonChanges.length, status: 'pending',
        }
        // 调用前先把 phase/changes_hash/幂等键与蓝图落进步骤明细（CR-16）：若 stage 的副作用
        // 已发生而进程在 finishStep 前崩溃，恢复时凭同一幂等键/哈希让宿主复用同一草稿集，
        // 而不是再建一组孤儿 draft（蓝图本身也要留给恢复路径，避免重新调用模型）。
        this.store.beginStep({
          runId, chapterId, step: 'BLUEPRINT',
          inputHash: String(bpCall?.input_hash || bpStep?.input_hash || ''),
          detail: {
            ...bpDetail,
            blueprint_hash: sha256(stableStringify(blueprint)),
            blueprint,
            call_id: String(bpCall?.call_id || bpDetail.call_id || ''),
            canon_stage: pendingStageMarker,
          },
        })
        let staged = null
        try {
          staged = await this.deps.stageCanonChanges({
            run: this.store.getRun(runId), chapterId, changes: blueprintCanonChanges, phase: 'pre',
            changesHash: stageChangesHash, idempotencyKey: stageIdempotencyKey,
          })
        } catch (e) {
          // 阻断在正文之前：设定没登记就不能继续写，避免正文与设定脱节（错误码原样上抛给运行阻塞）。
          throw e
        }
        const stagedId = canonChangeSetIdOf(staged)
        if (!stagedId) {
          throw new AutopilotBlock('CANON_STAGE_INVALID',
            `第 ${planned.index} 章草稿设定变更登记失败：stageCanonChanges 未返回有效的 change_set_id`,
            { phase: 'pre', changes: blueprintCanonChanges.length })
        }
        changeSetId = stagedId
        canonBlock = String(staged?.block || staged?.change_set?.block || '')
        const stagedItems = Array.isArray(staged?.items)
          ? staged.items
          : (Array.isArray(staged?.change_set?.items) ? staged.change_set.items : null)
        canonStagedCount = stagedItems ? stagedItems.length : blueprintCanonChanges.length
        canonStagedNow = true
        canonStageMarker = {
          phase: 'pre', changes_hash: stageChangesHash, idempotency_key: stageIdempotencyKey,
          changes_count: blueprintCanonChanges.length, status: 'staged', change_set_id: changeSetId,
        }
        // 立刻把 change_set_id / canon_block 写进步骤明细（在 finishStep 之前）：此后即使崩溃，
        // 恢复可直接复用已登记变更集，不再重复调用 stage。
        try {
          this.store.patchStepDetail({
            runId, chapterId, step: 'BLUEPRINT',
            patch: {
              change_set_id: changeSetId,
              canon_block: canonBlock,
              canon_changes_count: canonStagedCount,
              canon_stage: canonStageMarker,
            },
          })
        } catch { /* 明细补写失败不阻断：finishStep 还会写一次，重复由宿主幂等键兜底 */ }
        this.store.addDecision({
          runId, chapterId, decision: 'CANON_CHANGES_STAGED',
          reason: `第 ${planned.index} 章蓝图草稿设定变更 ${blueprintCanonChanges.length} 条已登记（change_set#${changeSetId}，将随正文原子提交）`,
          automationScope: 'one_run', evidenceRefs: [`canon_change_set:${changeSetId}`, `chapter:${chapterId}`],
        })
        this.#emit(runId, {
          type: 'stage', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
          message: `第 ${planned.index} 章草稿设定变更已登记（${blueprintCanonChanges.length} 条，change_set#${changeSetId}）`,
        })
      } else {
        // 旧宿主/旧测试没有新 dep：不阻断旧路径，但不得静默（决策 + 警告事件留痕）。
        this.store.addDecision({
          runId, chapterId, decision: 'CANON_STAGE_DEP_MISSING',
          reason: `第 ${planned.index} 章蓝图带 ${blueprintCanonChanges.length} 条设定变更，但宿主未接线 stageCanonChanges：按旧路径跳过登记`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
          message: `第 ${planned.index} 章蓝图带 ${blueprintCanonChanges.length} 条设定变更，但设置变更通道未接线：已跳过登记`,
        })
      }
    }
    if (freshBlueprint || canonStagedNow || recoveredPendingBp) {
      const callId = bpCall ? String(bpCall.call_id || '') : String(bpDetail.call_id || '')
      const finishDetail = {
        blueprint_hash: sha256(stableStringify(blueprint)), blueprint, call_id: callId,
        ...(changeSetId ? { change_set_id: changeSetId, canon_block: canonBlock } : {}),
        ...(blueprintCanonChanges.length || changeSetId
          ? { canon_changes_count: changeSetId ? canonStagedCount : blueprintCanonChanges.length }
          : {}),
        ...(canonStageMarker ? { canon_stage: canonStageMarker } : {}),
      }
      // beginStep 会清空 detail：这里必须把完整明细一起写进去，否则在 beginStep 与 finishStep
      // 之间崩溃会把刚登记的 change_set_id / canon_stage 标记抹掉（CR-16 的恢复依据没了）。
      this.store.beginStep({
        runId, chapterId, step: 'BLUEPRINT',
        inputHash: bpCall?.input_hash || String(bpStep?.input_hash || ''),
        detail: finishDetail,
      })
      this.store.finishStep({
        runId, chapterId, step: 'BLUEPRINT', status: 'DONE', outputHash: sha256(stableStringify(blueprint)),
        // 蓝图随步骤落库：服务重启后不必再花一次调用重生成（断点续跑不重复付费）。
        // change_set_id / canon_block 一并落库：重启续跑时直接复用，不重复建变更组、不重复计费。
        detail: finishDetail,
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
        message: freshBlueprint
          ? `第 ${planned.index} 章蓝图已生成（${(blueprint.beats || []).length} 个节拍）`
          : (canonStagedNow
            ? `第 ${planned.index} 章：复用已保存蓝图并补记草稿设定变更（不额外计费）`
            : `第 ${planned.index} 章：从断点恢复已保存蓝图与设定变更（不重复建集、不重复计费）`),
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
    // 修复计数与 DSH 指纹从步骤明细恢复：断点恢复/重试时不能把已经花过的修复预算当没花过。
    let dshRepairAttempts = Number(proseStep?.detail?.dsh_repair_attempts) || 0
    let advisoryRepairUsed = proseStep?.detail?.advisory_repair_used === true
    const dshAttemptedFingerprints = Array.isArray(proseStep?.detail?.dsh_attempted_fingerprints)
      ? proseStep.detail.dsh_attempted_fingerprints.slice() : []
    const dshAppliedFingerprints = Array.isArray(proseStep?.detail?.dsh_applied_fingerprints)
      ? proseStep.detail.dsh_applied_fingerprints.slice() : []
    // 恢复判定（P3-08：该字段不再只写不读）：applied 指纹必是 attempted 的子集；若旧/半写明细
    // 只留下 applied 而 attempted 缺失，也按"已尝试"处理，避免对同一稿重复发起 DSH 修复。
    for (const fp of dshAppliedFingerprints) {
      if (typeof fp === 'string' && fp && !dshAttemptedFingerprints.includes(fp)) dshAttemptedFingerprints.push(fp)
    }
    let proseCallId = String(proseStep?.detail?.call_id || '')
    let proseInputHash = String(proseStep?.input_hash || '')
    // 修复 / 建议修复 / 回滚后统一落 PROSE_GENERATION 明细：草稿 id、字数、计数与指纹一次写全，
    // 否则断点恢复会按"没修过 / 没试过 DSH"重来，重复花修复预算。
    const persistProseStep = ({ callId = '', inputHash = '', begin = true, patchDetail = null } = {}) => {
      if (!begin && patchDetail) {
        this.store.patchStepDetail({ runId, chapterId, step: 'PROSE_GENERATION', patch: patchDetail })
        return
      }
      this.store.beginStep({ runId, chapterId, step: 'PROSE_GENERATION', inputHash: inputHash || proseInputHash || sha256(prose) })
      this.store.finishStep({
        runId, chapterId, step: 'PROSE_GENERATION', status: 'DONE', outputHash: sha256(prose),
        detail: {
          draft_id: draftId, chars: charCount(prose), call_id: callId || proseCallId,
          repairs_used: repairsUsed,
          dsh_repair_attempts: dshRepairAttempts,
          dsh_attempted_fingerprints: dshAttemptedFingerprints.slice(),
          dsh_applied_fingerprints: dshAppliedFingerprints.slice(),
          advisory_repair_used: advisoryRepairUsed,
        },
      })
    }
    let gates = null
    if (!prose) {
      this.#stage(runId, 'PROSE_GENERATION', chapterId, `第 ${planned.index} 章：生成正文`)
      const prosePrompt = buildProsePrompt({
        contextText: ctx.text, blueprint, chapter: chapterCtx, run,
        style: (run.plan && run.plan.style) || null,
        mandatoryBlock: mandatoryBlock.text,
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
        canonFeedback: ctx.canon_feedback || null,
        canonBlock,
        canonEnabled: canonActive,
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
      proseCallId = String(proseResult.call_id || '')
      proseInputHash = String(proseResult.input_hash || '')
      this.store.beginStep({ runId, chapterId, step: 'PROSE_GENERATION', inputHash: proseInputHash })
      this.store.finishStep({
        runId, chapterId, step: 'PROSE_GENERATION', status: 'DONE', outputHash: sha256(prose),
        detail: {
          draft_id: draftId, chars: charCount(prose), call_id: proseCallId, repairs_used: repairsUsed,
          dsh_repair_attempts: dshRepairAttempts,
          // 从既有明细恢复的计数/指纹必须原样写回：初稿分支之前写死 []，会把恢复出来的
          // DSH 指纹（含 P3-08 的 applied→attempted 归并结果）在初稿落库时抹掉。
          dsh_attempted_fingerprints: dshAttemptedFingerprints.slice(),
          dsh_applied_fingerprints: dshAppliedFingerprints.slice(),
          advisory_repair_used: advisoryRepairUsed,
        },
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
    // 第一次门禁的 issues codes：COMMIT detail 的 auto_fix.resolved_codes 以它为基线（修掉了哪些）。
    let initialIssueCodes = []
    let firstGateCaptured = false
    for (;;) {
      if (this.#stopReason(runId)) return this.#stopReason(runId)
      const scans = await this.#runGates(runId, chapterId, prose, chapterCtx, signal, prevText, ctx.genre_contract)
      gates = scans
      if (!firstGateCaptured) {
        firstGateCaptured = true
        const firstCodes = [...new Set((scans.quality.issues || []).map((i) => String(i?.code || '')).filter(Boolean))]
        if (!scans.quality.ok) {
          initialIssueCodes = firstCodes
        } else {
          // 首次门禁就通过：只有建议修复真的会被触发时才把首次建议项计入；
          // 否则 auto_fix 不该把"本来就通过、什么都没修"的章节写成"已修复"。
          // sourced 红线（来自检索目录的新增词句/格式）只做建议级提示：
          // 它们命中面宽且多为常见表达，不能因为一次普通用词就触发整章付费“建议修复”。
          // legacy 红线命中（issue 没有 legacy_count 或 legacy_count>0）仍按旧逻辑处理，
          // 保住既有“红线命中 ≥3 → 定向修复”的行为与测试。
          const firstAdvisory = classifyGateIssues(scans.quality.issues).advisory
            .filter((i) => !(String(i.code) === 'REDLINE_HITS' && Number(i.legacy_count) === 0 && i.legacy_count !== undefined))
          const willAttemptAdvisory = firstAdvisory.length > 0
            && maxRepairs > 0 && repairsUsed < maxRepairs && !advisoryRepairUsed
          initialIssueCodes = willAttemptAdvisory ? firstCodes : []
        }
      }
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
      const classified = classifyGateIssues(scans.quality.issues)
      // 不可改写的阻断项（如 BLUEPRINT_AS_PROSE / 未登记的新阻断码）：改写正文修不了，
      // 继续修只会越修越偏、白花修复预算，直接停在调用前并保留现场。
      if (!scans.quality.ok && classified.unfixable.length > 0) {
        const codes = [...new Set(classified.unfixable.map((i) => String(i?.code || '')))]
        throw new AutopilotBlock('QUALITY_GATE_FAILED',
          `第 ${planned.index} 章质检未通过（存在不可自动修复的阻断项：${codes.join('、')}）：已停止，不发起修复`,
          { issues: scans.quality.issues, unfixable_codes: codes, evidence_refs: [`draft:${draftId}`, `context:${ctx.context_id}`] })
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
      const lengthLimit = repairLengthLimit({
        targetWords: chapterCtx.target_words, issues: scans.quality.issues, continuity: scans.continuity,
      })
      const repairPrompt = buildRepairPrompt({
        text: prose, issues: scans.quality.issues, chapter: chapterCtx,
        mandatoryBlock: mandatoryBlock.text, blueprint,
        ticWords: ticWordsOf(run.plan?.style),
        lengthLimit,
        canonEnabled: canonActive,
        canonBlock,
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
      })
      const repairSystem = '你是小说修稿编辑，只输出修好后的完整正文。'
      this.#assertMandatoryDelivery({ runId, chapterId, stage: 'REPAIRING', items: mandatoryItems, prompt: repairPrompt, system: repairSystem })
      const repairBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
      const issueCodes = [...new Set(scans.quality.issues.map((i) => String(i?.code || '')).filter(Boolean))]
      // 指纹 = sha256(run_id, chapter_id, failure_code, 输入正文哈希, 提案哈希)：同指纹每章最多一次 DSH，
      // 防止"同一稿、同一问题"反复把 DSH 预算花在同一个必败的请求上。
      const fingerprint = dshRepairFingerprint({
        runId, chapterId, failureCode: issueCodes.join(','), inputHash: sha256(prose), proposalHash: '',
      })
      let next = ''
      let usedCall = null
      let appliedViaDsh = false
      // 1) DSH 运行时修复优先（仅当宿主接了通道，且指纹未在本章尝试过）
      if (typeof this.deps.callDshRepair === 'function' && !dshAttemptedFingerprints.includes(fingerprint)) {
        const dshPrompt = buildDshProseRepairPrompt({
          runId, chapterId,
          workTitle: chapterCtx.work_title || '',
          chapterIndex: Number(chapterCtx.index) || 0,
          chapterTitle: String(chapterCtx.title || ''),
          chapterText: prose,
          targetWords: chapterCtx.target_words,
          issues: scans.quality.issues,
          mandatoryBlock: mandatoryBlock.text,
          blueprint,
          constraints: '',
          minChars: lengthLimit.minChars,
          maxChars: lengthLimit.maxChars,
          canonEnabled: canonActive,
          genreContract: ctx.genre_contract || null,
        })
        const dshSystem = '你是小说修稿编辑，只输出 JSON。'
        this.#assertMandatoryDelivery({ runId, chapterId, stage: DSH_REPAIR_STAGE, items: mandatoryItems, prompt: dshPrompt, system: dshSystem })
        this.store.addDecision({
          runId, chapterId, decision: 'DSH_REPAIR_REQUESTED',
          reason: `第 ${planned.index} 章 DSH 运行时修复请求（第 ${repairsUsed} 次修复）：issues=${issueCodes.join('、')}`,
          automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`, `fingerprint:${fingerprint}`],
        })
        dshAttemptedFingerprints.push(fingerprint)
        let dshRes = null
        try {
          dshRes = await this.#callPaid({
            runId, chapterId, stage: DSH_REPAIR_STAGE, executor: 'dsh',
            prompt: dshPrompt, system: dshSystem, maxTokens: repairBudget, signal,
            repairKind: 'prose_repair',
            repairContext: {
              scope: 'blocking', failure_code: issueCodes.join(','), issue_codes: issueCodes,
              fingerprint, repairs_used: repairsUsed, length_limit: lengthLimit,
              target_words: chapterCtx.target_words, chapter_index: Number(chapterCtx.index) || 0,
            },
          })
          dshRepairAttempts += 1
          usedCall = dshRes
        } catch (e) {
          const preflightGate = PAID_PREFLIGHT_CODES.has(String(e?.code || ''))
          // NR-08：DSH 通道不可用/槽满 → 根本没发起调用：不记尝试次数、不写失败 usage（#callPaid 已跳过记账）、
          // 不记 DSH_REPAIR_FAILED，同轮静默回退模型修复；连 attempted 指纹也撤回（下次仍可尝试真实 DSH）。
          const dshUnavailable = !preflightGate && isDshUnavailableError(e)
          if (dshUnavailable) {
            const fpIdx = dshAttemptedFingerprints.indexOf(fingerprint)
            if (fpIdx >= 0) dshAttemptedFingerprints.splice(fpIdx, 1)
          } else if (!preflightGate) {
            dshRepairAttempts += 1
          }
          // 门禁类错误（预算/次数/定价/run 不存在/取消）原样上抛，不回落模型——回退等于绕过硬闸门。
          if (preflightGate || e?.name === 'AbortError' || this.#stopReason(runId)) throw e
          if (!dshUnavailable) {
            this.store.addDecision({
              runId, chapterId, decision: 'DSH_REPAIR_FAILED',
              reason: `第 ${planned.index} 章 DSH 运行时修复调用失败（${String(e?.detail?.cause_code || e?.code || '')}: ${String(e?.message || e).slice(0, 160)}）：回退模型修复`,
              automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${String(e?.detail?.call_id || '')}`],
            })
          }
        }
        if (dshRes) {
          try {
            // 严格信封校验：字段白名单 + kind/run_id/chapter_id 回显 + 正文非空且 ≤ 上限；
            // 错 run/错章的返回绝不能套到本章上。
            const parsedDsh = parseDshRepairResult(dshRes.text, { runId, chapterId, repairKind: 'prose_repair' })
            next = String(parsedDsh.text || '').trim()
            if (next) {
              appliedViaDsh = true
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_APPLIED',
                reason: `第 ${planned.index} 章 DSH 运行时修复结果通过校验（${charCount(next)} 字）：作为本轮候选正文送复验`,
                automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${dshRes.call_id}`, `fingerprint:${fingerprint}`],
              })
            }
          } catch (ve) {
            next = ''
            this.store.addDecision({
              runId, chapterId, decision: 'DSH_REPAIR_REJECTED',
              reason: `第 ${planned.index} 章 DSH 运行时修复输出未通过校验（${String(ve?.code || '')}: ${String(ve?.message || ve).slice(0, 160)}）：回退模型修复`,
              automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${dshRes.call_id}`],
            })
          }
        }
      }
      // 2) 模型修复回退（同一轮，不额外消耗 repairs_used）：DSH 不可用/失败/被拒时走既有 REPAIRING 调用
      if (!next) {
        const callRepair = (reasoningEffort, retryIndex) => this.#callPaid({
          runId, chapterId, stage: 'REPAIRING', signal, retryIndex, reasoningEffort,
          prompt: repairPrompt,
          system: repairSystem,
          maxTokens: repairBudget,
        })
        let repaired = await callRepair('low', repairsUsed)
        next = String(repaired.text || '').trim()
        if (!next) {
          // 与正文同理：思考吃满预算 → 一次关闭思考的兜底，避免把"思考没留正文"当成质检失败。
          repaired = await callRepair('off', repairsUsed + 1)
          next = String(repaired.text || '').trim()
          if (!next) throw new AutopilotBlock('EMPTY_REPAIR', '修复调用返回空正文（关闭思考重试后仍为空）', { evidence_refs: [`call:${repaired.call_id}`] })
        }
        usedCall = repaired
        appliedViaDsh = false
      }
      prose = stripLeadingChapterTitle(next, chapterCtx.title)
      proseCallId = String(usedCall?.call_id || proseCallId)
      // 仅成功且真正被应用为候选正文的 DSH 结果才记 applied 指纹（供断点恢复复用）。
      if (appliedViaDsh) dshAppliedFingerprints.push(fingerprint)
      const saved = await this.deps.saveDraft({ run: this.store.getRun(runId), chapterId, text: prose, reason: 'repair' })
      if (saved?.draft_id) draftId = Number(saved.draft_id)
      proseInputHash = String(usedCall?.input_hash || proseInputHash)
      persistProseStep({ callId: proseCallId, inputHash: usedCall?.input_hash || proseInputHash })
      // 修复后必须重新过全部门禁（红线/连续性/质量）：循环回到 #runGates，绝不在旧结论上提交。
      if (this.#stopReason(runId)) return this.#stopReason(runId)
    }

    // ── 建议项修复（阻断清零或带风格例外后最多一次，共享 repairs_used）──
    // 阻断项修完后，仍有可自动修的建议项且预算允许 → 换一次修复；候选稿必须先存新草稿再复验，
    // 变差就回滚原稿与旧 draft_id（新草稿保留为未应用历史，不删除）。
    const targetForDeviation = Math.max(300, Number(chapterCtx.target_words) || 2000)
    const advisoryBefore = classifyGateIssues(gates.quality.issues).advisory
      .filter((i) => !(String(i.code) === 'REDLINE_HITS' && Number(i.legacy_count) === 0 && i.legacy_count !== undefined))
    if (advisoryBefore.length > 0) {
      const canAdvisory = maxRepairs > 0 && repairsUsed < maxRepairs && !advisoryRepairUsed
      const advisoryCodesText = advisoryBefore.map((i) => i.code).join('、')
      // 建议修复入口与阻断修复共用同一个 30k 上限（CR-19）：超长时不得把整章塞给 DSH 提示词
      // 让它同步抛 DSH_REPAIR_INPUT_TOO_LARGE 把运行打停；建议项本就不阻断，保留原稿并如实留痕即可。
      const advisoryTooLong = prose.length > REPAIR_TEXT_MAX_CHARS
      if (!canAdvisory || advisoryTooLong) {
        const why = advisoryTooLong
          ? `正文 ${prose.length} 字超过单次建议修复上限 ${REPAIR_TEXT_MAX_CHARS}（不截断，保留原稿，不发起建议修复）`
          : (maxRepairs <= 0
            ? '本次运行未授权自动修复（auto_repair=false 或修复次数上限为 0）'
            : (advisoryRepairUsed ? '本章已完成过一次建议修复（每章只做一次）' : `修复预算已用尽（${repairsUsed}/${maxRepairs}）`))
        this.store.addDecision({
          runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_SKIPPED',
          reason: `第 ${planned.index} 章仍有可自动修复的建议项（${advisoryCodesText}），未自动修复：${why}；保留原稿`,
          automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
        })
      } else {
        advisoryRepairUsed = true
        repairsUsed += 1
        const advisoryClass = classifyGateIssues(gates.quality.issues)
        const snapshot = {
          prose, draftId, callId: proseCallId,
          advisoryCount: advisoryBefore.length,
          blockingCount: advisoryClass.blocking.length,
          redlineTotal: Number(gates.redlines?.total) || 0,
          deviation: Math.abs(charCount(prose) / targetForDeviation - 1),
        }
        this.store.addDecision({
          runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_REQUESTED',
          reason: `第 ${planned.index} 章阻断清零后仍有可自动修复的建议项（${advisoryCodesText}）：执行一次建议修复（第 ${repairsUsed}/${maxRepairs} 次）`,
          automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
        })
        const advisoryLength = repairLengthLimit({
          targetWords: chapterCtx.target_words, issues: gates.quality.issues, continuity: gates.continuity,
        })
        const advisoryPrompt = buildRepairPrompt({
          text: prose, issues: gates.quality.issues, chapter: chapterCtx,
          mandatoryBlock: mandatoryBlock.text, blueprint,
          ticWords: ticWordsOf(run.plan?.style),
          lengthLimit: advisoryLength,
          canonEnabled: canonActive,
          canonBlock,
          narrative: ctx.narrative_blocks || null,
          genreContract: ctx.genre_contract || null,
        })
        const advisorySystem = '你是小说修稿编辑，只输出修好后的完整正文。'
        this.#assertMandatoryDelivery({ runId, chapterId, stage: 'REPAIRING', items: mandatoryItems, prompt: advisoryPrompt, system: advisorySystem })
        const advisoryBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
        const advisoryAllCodes = [...new Set(gates.quality.issues.map((i) => String(i?.code || '')).filter(Boolean))]
        const advisoryFingerprint = dshRepairFingerprint({
          runId, chapterId, failureCode: advisoryAllCodes.join(','), inputHash: sha256(prose), proposalHash: '',
        })
        let candidate = ''
        let advisoryCall = null
        let advisoryViaDsh = false
        let hardStop = null
        // 建议修复同样 DSH 优先（同一指纹策略）
        if (typeof this.deps.callDshRepair === 'function' && !dshAttemptedFingerprints.includes(advisoryFingerprint)) {
          const dshPrompt = buildDshProseRepairPrompt({
            runId, chapterId,
            workTitle: chapterCtx.work_title || '',
            chapterIndex: Number(chapterCtx.index) || 0,
            chapterTitle: String(chapterCtx.title || ''),
            chapterText: prose,
            targetWords: chapterCtx.target_words,
            issues: gates.quality.issues,
            mandatoryBlock: mandatoryBlock.text,
            blueprint,
            constraints: '',
            minChars: advisoryLength.minChars,
            maxChars: advisoryLength.maxChars,
            canonEnabled: canonActive,
            genreContract: ctx.genre_contract || null,
          })
          const dshSystem = '你是小说修稿编辑，只输出 JSON。'
          this.#assertMandatoryDelivery({ runId, chapterId, stage: DSH_REPAIR_STAGE, items: mandatoryItems, prompt: dshPrompt, system: dshSystem })
          this.store.addDecision({
            runId, chapterId, decision: 'DSH_REPAIR_REQUESTED',
            reason: `第 ${planned.index} 章 DSH 运行时修复请求（建议修复，第 ${repairsUsed}/${maxRepairs} 次）：issues=${advisoryCodesText}`,
            automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`, `fingerprint:${advisoryFingerprint}`],
          })
          dshAttemptedFingerprints.push(advisoryFingerprint)
          let dshRes = null
          try {
            dshRes = await this.#callPaid({
              runId, chapterId, stage: DSH_REPAIR_STAGE, executor: 'dsh',
              prompt: dshPrompt, system: dshSystem, maxTokens: advisoryBudget, signal,
              repairKind: 'prose_repair',
              repairContext: {
                scope: 'advisory', failure_code: advisoryAllCodes.join(','), issue_codes: advisoryAllCodes,
                fingerprint: advisoryFingerprint, repairs_used: repairsUsed, length_limit: advisoryLength,
                target_words: chapterCtx.target_words, chapter_index: Number(chapterCtx.index) || 0,
              },
            })
            dshRepairAttempts += 1
            advisoryCall = dshRes
          } catch (e) {
            const preflightGate = PAID_PREFLIGHT_CODES.has(String(e?.code || ''))
            // NR-08：DSH 通道不可用/槽满 = 没发起调用：不记尝试、不写 usage、不记 FAILED，直接回退模型修复。
            const dshUnavailable = !preflightGate && isDshUnavailableError(e)
            if (dshUnavailable) {
              const fpIdx = dshAttemptedFingerprints.indexOf(advisoryFingerprint)
              if (fpIdx >= 0) dshAttemptedFingerprints.splice(fpIdx, 1)
            } else if (!preflightGate) {
              dshRepairAttempts += 1
            }
            if (preflightGate || e?.name === 'AbortError' || this.#stopReason(runId)) hardStop = e
            else if (!dshUnavailable) {
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_FAILED',
                reason: `第 ${planned.index} 章 DSH 运行时修复调用失败（建议修复，${String(e?.detail?.cause_code || e?.code || '')}: ${String(e?.message || e).slice(0, 160)}）：回退模型修复`,
                automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${String(e?.detail?.call_id || '')}`],
              })
            }
          }
          if (dshRes) {
            try {
              const parsedDsh = parseDshRepairResult(dshRes.text, { runId, chapterId, repairKind: 'prose_repair' })
              candidate = stripLeadingChapterTitle(String(parsedDsh.text || '').trim(), chapterCtx.title)
              if (candidate) {
                advisoryViaDsh = true
                this.store.addDecision({
                  runId, chapterId, decision: 'DSH_REPAIR_APPLIED',
                  reason: `第 ${planned.index} 章 DSH 运行时修复结果通过校验（建议修复，${charCount(candidate)} 字）：作为建议修复候选送复验`,
                  automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${dshRes.call_id}`, `fingerprint:${advisoryFingerprint}`],
                })
              } else {
                this.store.addDecision({
                  runId, chapterId, decision: 'DSH_REPAIR_REJECTED',
                  reason: `第 ${planned.index} 章 DSH 运行时修复输出为空（建议修复）：回退模型修复`,
                  automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${dshRes.call_id}`],
                })
              }
            } catch (ve) {
              candidate = ''
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_REJECTED',
                reason: `第 ${planned.index} 章 DSH 运行时修复输出未通过校验（${String(ve?.code || '')}: ${String(ve?.message || ve).slice(0, 160)}）：回退模型修复`,
                automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `call:${dshRes.call_id}`],
              })
            }
          }
        }
        // 模型回退（同一轮）：DSH 不可用/失败/被拒/不可用时走既有修复调用
        if (!hardStop && !candidate) {
          const callAdvisoryModel = (reasoningEffort, retryIndex) => this.#callPaid({
            runId, chapterId, stage: 'REPAIRING', signal, retryIndex, reasoningEffort,
            prompt: advisoryPrompt,
            system: advisorySystem,
            maxTokens: advisoryBudget,
          })
          try {
            let res = await callAdvisoryModel('low', repairsUsed)
            let txt = String(res.text || '').trim()
            if (!txt) {
              res = await callAdvisoryModel('off', repairsUsed + 1)
              txt = String(res.text || '').trim()
            }
            if (txt) {
              candidate = stripLeadingChapterTitle(txt, chapterCtx.title)
              advisoryCall = res
            }
          } catch (e) {
            const preflightGate = PAID_PREFLIGHT_CODES.has(String(e?.code || ''))
            // 门禁类/取消原样上抛；普通模型失败视作"没产出合法文本"（走 SKIPPED，不阻断）。
            if (preflightGate || e?.name === 'AbortError' || this.#stopReason(runId)) hardStop = e
          }
        }
        if (hardStop) {
          // 硬停（预算/次数/取消）不能吞成"跳过"：保留原稿并把已消耗的计数落库，再原样上抛。
          persistProseStep({ callId: proseCallId })
          throw hardStop
        }
        if (!candidate) {
          this.store.addDecision({
            runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_SKIPPED',
            reason: `第 ${planned.index} 章建议修复未产出合法正文（DSH 与模型均无可用结果）：保留原稿，建议项 ${advisoryCodesText} 仍残留`,
            automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
          })
          persistProseStep({ callId: proseCallId })
        } else {
          // 候选正文先存新草稿（变差时它保留为未应用历史，不删除）
          const saved = await this.deps.saveDraft({ run: this.store.getRun(runId), chapterId, text: candidate, reason: 'advisory_repair' })
          const newDraftId = Number(saved?.draft_id) || draftId
          let rescan = null
          let rescanError = null
          try {
            rescan = await this.#runGates(runId, chapterId, candidate, chapterCtx, signal, prevText, ctx.genre_contract)
          } catch (e) {
            rescanError = e
          }
          const worsenReasons = []
          if (rescanError) {
            worsenReasons.push(`复验异常（${String(rescanError?.code || rescanError?.name || 'ERROR')}）`)
          } else {
            const rescanClass = classifyGateIssues(rescan.quality.issues)
            const nextDeviation = Math.abs(charCount(candidate) / targetForDeviation - 1)
            if (rescanClass.advisory.length > snapshot.advisoryCount) worsenReasons.push(`建议项增加（${snapshot.advisoryCount} → ${rescanClass.advisory.length}）`)
            if (rescanClass.blocking.length > 0) worsenReasons.push(`出现阻断项（${[...new Set(rescanClass.blocking.map((i) => i.code))].join('、')}）`)
            if (rescan.redlines?.status === 'unknown' || rescan.continuity?.status === 'unknown') worsenReasons.push('红线/连续性检查未知')
            const rescanRedlines = Number(rescan.redlines?.total) || 0
            if (rescanRedlines > snapshot.redlineTotal) worsenReasons.push(`红线命中增加（${snapshot.redlineTotal} → ${rescanRedlines}）`)
            if (nextDeviation > snapshot.deviation) worsenReasons.push(`目标字数偏离度变大（${snapshot.deviation.toFixed(2)} → ${nextDeviation.toFixed(2)}）`)
          }
          if (worsenReasons.length > 0) {
            // 回滚：恢复原稿与旧 draft_id；新草稿保留为未应用历史（不删除）
            prose = snapshot.prose
            draftId = snapshot.draftId
            proseCallId = snapshot.callId || proseCallId
            proseInputHash = ''
            persistProseStep({ callId: proseCallId, inputHash: '' })
            this.store.addDecision({
              runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_REVERTED',
              reason: `第 ${planned.index} 章建议修复后变差（${worsenReasons.join('；')}）：丢弃修复稿（新草稿 draft#${newDraftId} 保留为未应用历史）、恢复原稿与 draft#${snapshot.draftId}`,
              automationScope: 'one_run', evidenceRefs: [`draft:${snapshot.draftId}`, `draft:${newDraftId}`, `context:${ctx.context_id}`],
            })
            // 以原稿重新跑门禁：最终结论必须来自原稿，绝不复用修复稿的结论。
            gates = await this.#runGates(runId, chapterId, prose, chapterCtx, signal, prevText, ctx.genre_contract)
          } else {
            // 接受：更新正文、草稿 id 与复验结论
            prose = candidate
            draftId = newDraftId
            proseCallId = String(advisoryCall?.call_id || proseCallId)
            proseInputHash = String(advisoryCall?.input_hash || '')
            if (advisoryViaDsh) dshAppliedFingerprints.push(advisoryFingerprint)
            persistProseStep({ callId: proseCallId, inputHash: proseInputHash })
            gates = rescan
            this.store.addDecision({
              runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_APPLIED',
              reason: `第 ${planned.index} 章建议修复生效：待修建议项 ${snapshot.advisoryCount} → ${classifyGateIssues(rescan.quality.issues).advisory.length}，${charCount(candidate)} 字，draft#${newDraftId}`,
              automationScope: 'one_run', evidenceRefs: [`draft:${newDraftId}`, `context:${ctx.context_id}`],
            })
          }
        }
      }
    }
    // 最终残留的可自动修建议项 → 如实留痕（不阻断提交，但不得装作没有残留）
    const residualAdvisory = classifyGateIssues(gates.quality.issues).advisory
    if (residualAdvisory.length > 0) {
      this.store.addDecision({
        runId, chapterId, decision: 'QUALITY_ADVISORY_REPAIR_REMAINING',
        reason: `第 ${planned.index} 章仍有未消除的可自动修复建议项：${[...new Set(residualAdvisory.map((i) => i.code))].join('、')}（已写入 auto_fix.remaining_codes）`,
        automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
      })
    }
    // COMMIT 明细的 auto_fix 汇总：首次失败（或触发建议修复）的 codes 减去最终仍在的 codes = 修好的；
    // 最终 minor 非例外码 = 残留；风格例外另列 exception_codes。
    const finalIssueCodeSet = new Set((gates.quality.issues || []).map((i) => String(i?.code || '')).filter(Boolean))
    const resolvedCodes = [...new Set(initialIssueCodes)].filter((c) => !finalIssueCodeSet.has(c)).sort()
    const exceptionCodeSet = new Set(styleExceptionCodes.map((c) => String(c)))
    const remainingCodes = [...new Set((gates.quality.issues || [])
      .filter((i) => i && i.severity === 'minor')
      .map((i) => String(i?.code || ''))
      .filter((c) => c && !exceptionCodeSet.has(c)))].sort()
    const autoFixSummary = {
      attempts: repairsUsed,
      dsh_attempts: dshRepairAttempts,
      resolved_codes: resolvedCodes,
      remaining_codes: remainingCodes,
      exception_codes: styleExceptionCodes.slice(),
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
    // 题材内设定变更通道：只要宿主接了 appendCanonChanges（或上下文已启用 canon），
    // 即使 events/memory 都未授权也要运行抽取，否则成文后的设定变化不会被登记。
    const canonChannel = canonActive && typeof this.deps.appendCanonChanges === 'function'
    let authorizedRefs = []
    let pendingRefs = []
    let canonAppended = 0
    let canonAppendMarker = null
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
      // 断点恢复：change_set_id / 追加计数从 STATE_PROPOSALS detail 取回（不重复追加、不重复建）。
      const restoredSetId = Number(proposalStep.detail?.change_set_id) || 0
      if (restoredSetId) changeSetId = restoredSetId
      canonAppended = Number(proposalStep.detail?.canon_changes_count) || 0
      if (authorizedRefs.length) {
        this.#emit(runId, {
          type: 'stage', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章：从断点恢复 ${authorizedRefs.length} 条已授权提案（将随正文提交）`,
        })
      }
    } else if (wants.events || wants.memory || canonChannel) {
      this.#stage(runId, 'STATE_PROPOSALS', chapterId, `第 ${planned.index} 章：抽取状态提案`)
      // 依赖缺失不能静默跳过：wants 为真说明本次授权要写提案，旧写法 `&& this.deps.proposeEvents`
      // 会把整段入账跳过，只留下一次已付费调用和"没有新状态"的假象。
      const missingDeps = []
      if (wants.events && typeof this.deps.proposeEvents !== 'function') missingDeps.push('proposeEvents')
      if (wants.memory && typeof this.deps.proposeMemory !== 'function') missingDeps.push('proposeMemory')
      if (canonActive && typeof this.deps.appendCanonChanges !== 'function') missingDeps.push('appendCanonChanges')
      if (missingDeps.length) {
        throw new AutopilotBlock('PROPOSAL_DEP_NOT_WIRED',
          `状态提案依赖未接线：${missingDeps.join('、')} 缺失，拒绝在无法入账的情况下发起状态抽取`,
          { missing: missingDeps })
      }
      if (prose.length > EXTRACTION_TEXT_MAX_CHARS) {
        throw new AutopilotBlock('EXTRACTION_INPUT_TOO_LONG',
          `第 ${planned.index} 章正文 ${prose.length} 字，超过状态抽取上限 ${EXTRACTION_TEXT_MAX_CHARS}：拒绝只抽取前半章就当作整章已入账`,
          { chars: prose.length, max: EXTRACTION_TEXT_MAX_CHARS })
      }
      // 事件额度按 **max(章节目标字数, 实际正文字数)** 计算：事故章目标 2000 字、实际正文 5112 字，
      // 旧口径按目标算只有 14 条，模型抽出的 15 条真实事实就撞上限停摆；按实际正文算给到 20 条。
      // 提示词、解析、宿主三处共用这一个数字（见 stateProposalEventCap）。
      const proposalCap = stateProposalEventCap(Math.max(Number(chapterCtx.target_words) || 0, charCount(prose)))
      const priorDetail = proposalStep?.detail || {}
      const correctionAlreadyUsed = priorDetail.proposal_correction_used === true
      let dshAttempts = Number(priorDetail.dsh_repair_attempts) || 0
      // NR-06：上次 STATE_PROPOSALS 已把 post 批次 append 落库（status=pending/appended）却没能走到 DONE。
      // 重试时不得重新付费抽取（重抽结果若不同会生成新 changesHash/幂等键 → 服务端内容去重不命中 →
      // 同一草稿被追加两批设定变更）：直接复用步骤明细里持久化的同一批 changes 重放 append。
      const priorAppend = (
        canonActive
        && priorDetail.canon_append && typeof priorDetail.canon_append === 'object'
        && ['pending', 'appended'].includes(String(priorDetail.canon_append.status || ''))
        && Array.isArray(priorDetail.canon_append.changes) && priorDetail.canon_append.changes.length > 0
      ) ? priorDetail.canon_append : null
      const replayedCanonAppend = Boolean(priorAppend)
      if (!replayedCanonAppend) {
        // R5-05：上次失败若已创建过 pending 提案（确定性 append 拒绝 / proposeMemory 失败等），
        // 重抽前先按 refs 拒绝它们。否则同章重试会留下新旧两批待确认提案；
        // 记忆提案还按 run+chapter 的 note 去重，不先拒绝旧行时重抽只能拿回旧文本的 ref，新记忆根本不会创建。
        const staleRefs = normalizeProposalRefList([
          ...(Array.isArray(priorDetail.orphaned_proposal_refs) ? priorDetail.orphaned_proposal_refs : []),
          ...(priorDetail.canon_append && typeof priorDetail.canon_append === 'object'
            && !['pending', 'appended'].includes(String(priorDetail.canon_append.status || ''))
            ? (Array.isArray(priorDetail.canon_append.proposal_refs) ? priorDetail.canon_append.proposal_refs : [])
            : []),
        ])
        if (staleRefs.length) {
          const cleanup = await this.#rejectPendingProposals({
            runId, chapterId, refs: staleRefs, reason: 'RETRY_AFTER_FAILED_PROPOSALS',
          })
          if (!cleanup.ok) {
            throw new AutopilotBlock('PROPOSAL_CLEANUP_FAILED',
              `上次失败留下的待确认提案未能清理（${cleanup.error || '清理失败'}）：为避免新旧提案并存，本次不重新抽取`,
              { refs: staleRefs, error: cleanup.error || '' })
          }
        }
      }
      // 调用前先把步骤落成 RUNNING：失败/取消时界面与审计才能看到"这一步开始过、花了几次调用"。
      this.store.beginStep({
        runId, chapterId, step: 'STATE_PROPOSALS',
        inputHash: sha256(stableStringify({
          stage: 'STATE_PROPOSALS', text_sha256: sha256(prose), max_events: proposalCap,
          ...(canonActive ? { canon: true } : {}),
        })),
        detail: {
          max_events: proposalCap, events_count: 0, proposal_correction_used: correctionAlreadyUsed,
          // 重试/恢复时保留上一次 append 的幂等标记，崩溃现场不因 beginStep 覆盖而丢失。
          ...(priorDetail.canon_append && typeof priorDetail.canon_append === 'object'
            ? { canon_append: priorDetail.canon_append } : {}),
        },
      })
      let calls = 0
      let extraction = null
      if (replayedCanonAppend) {
        // NR-06：重放上次已持久化的抽取结果（不再发起付费抽取，也不重复 proposeEvents/proposeMemory）。
        // N-04：events/memory 原始输出也随标记持久化——重放时还原，successDetail 的 events_count /
        // memory_chars 与首次一致（提案引用从 priorAppend.proposal_refs 恢复，见下）。
        const replayEvents = Array.isArray(priorAppend.events) ? priorAppend.events : []
        const replayMemory = typeof priorAppend.memory === 'string' ? priorAppend.memory : ''
        extraction = {
          text: JSON.stringify({ events: replayEvents, memory: replayMemory, canon_changes: priorAppend.changes }),
          call_id: String(priorAppend.call_id || ''),
          input_hash: String(priorAppend.input_hash || ''),
        }
      } else {
        try {
          extraction = await this.#callPaid({
            runId, chapterId, stage: 'STATE_PROPOSALS', signal,
            prompt: buildProposalPrompt({
              text: prose, chapter: chapterCtx, wants, maxEvents: proposalCap,
              canonEnabled: canonActive,
            }),
            system: '你是小说状态记录员，只输出 JSON。',
            // 带 canon_changes 的输出更长：给足预算（旧路径保持 2200，不改变旧调用参数）。
            maxTokens: canonActive ? 3600 : 2200,
            // 与蓝图同理：JSON 结构阶段关闭思考，避免思考 token 吃掉输出预算导致被截断。
            reasoningEffort: 'off',
          })
          calls += 1
        } catch (e) {
          // 前置门禁（次数/预算/定价/run 不存在）在真正发起调用前就抛错，没有花掉调用；
          // 其余错误（模型失败/取消）已记一行失败 usage，本步调用数要算上；原样 rethrow（AbortError 也不吞）。
          if (!PAID_PREFLIGHT_CODES.has(String(e?.code || ''))) calls += 1
          this.#finishProposalFailed(runId, chapterId, {
            error_code: String(e?.code || e?.name || 'STATE_PROPOSAL_FAILED'),
            error: String(e?.message || e).slice(0, 300),
            reason: 'EXTRACTION_CALL_FAILED',
            max_events: proposalCap, events_count: 0, memory_chars: 0,
            before_events: 0, after_events: 0, before_memory_chars: 0, after_memory_chars: 0,
            corrections: 0, proposal_correction_used: correctionAlreadyUsed, proposal_correction_calls: 0,
            dsh_repair_attempts: dshAttempts, calls,
          })
          throw e
        }
      }
      const original = looseProposalStats(extraction.text)
      const originalCanonChanges = Array.isArray(original.loose?.canon_changes) ? original.loose.canon_changes : []
      const beforeEvents = original.eventsCount
      const beforeMemoryChars = original.memoryChars
      let parsed = null
      let correctionError = null
      try {
        // 严格解析：非法 JSON / 截断 / 换协议 一律停下；只有合法的空结果才算"没有新状态"。
        parsed = parseProposalOutput(extraction.text, {
          maxEvents: proposalCap, maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS,
        })
      } catch (e) {
        correctionError = e
      }
      let corrections = 0
      let correctionUsed = correctionAlreadyUsed
      let correctionCalls = 0
      let afterEvents = beforeEvents
      let afterMemoryChars = beforeMemoryChars
      let lastCorrectionError = null
      if (correctionError) {
        const errCode = String(correctionError.code || 'STATE_PROPOSAL_FAILED')
        const errDetail = correctionError.detail && typeof correctionError.detail === 'object' ? correctionError.detail : {}
        // 失败明细的通用字段：首次实际条数/字数（before）与最后一次纠正输出（after）。
        const failDetail = (extra = {}) => ({
          error_code: errCode,
          error: String(correctionError.message || correctionError).slice(0, 300),
          reason: String(errDetail.reason || ''),
          events_count: beforeEvents,
          memory_chars: beforeMemoryChars,
          max_events: proposalCap,
          before_events: beforeEvents,
          after_events: afterEvents,
          before_memory_chars: beforeMemoryChars,
          after_memory_chars: afterMemoryChars,
          corrections,
          proposal_correction_used: correctionUsed,
          proposal_correction_calls: correctionCalls,
          dsh_repair_attempts: dshAttempts,
          calls,
          ...extra,
        })
        // STATE_PROPOSAL_INVALID：协议漂移不自动改写（重写一份"看起来合法"的提案等于替模型编事实），
        // 直接落 FAILED 并原样抛出。
        if (errCode !== 'STATE_PROPOSAL_TOO_LARGE') {
          this.#finishProposalFailed(runId, chapterId, failDetail())
          throw correctionError
        }
        // 超限（事件条数 / memory / summary / note）：一轮有界纠正。auto_repair=false 或本章已纠正过 → 不纠正。
        if (run.consent?.flags?.auto_repair === false || correctionAlreadyUsed) {
          this.#finishProposalFailed(runId, chapterId, failDetail())
          throw correctionError
        }
        corrections = 1
        // 进入纠正轮次即记为"已用"：失败后恢复/重跑不再自动纠正第二次（作者重试由 service 的 retryRun 重置）。
        correctionUsed = true
        const dshAvailable = typeof this.deps.callDshRepair === 'function'
        const correctionSystem = '你是小说状态记录员，只输出 JSON。'
        const correctionPrompt = buildDshProposalCorrectionPrompt({
          runId, chapterId,
          workTitle: chapterCtx.work_title || '',
          chapterIndex: Number(chapterCtx.index) || 0,
          chapterTitle: String(chapterCtx.title || ''),
          rawOutput: extraction.text,
          events: original.events,
          memory: original.memory,
          maxEvents: proposalCap,
          maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS,
          maxSummaryChars: STATE_PROPOSAL_MAX_SUMMARY_CHARS,
          maxNoteChars: STATE_PROPOSAL_MAX_NOTE_CHARS,
          reason: String(errDetail.reason || 'TOO_MANY_EVENTS'),
          detail: errDetail,
        })
        // 覆盖证明的原始事件数：首次输出里能读出 events 数组就按它算，读不出才退回错误 detail 的 count。
        const originalCount = Array.isArray(original.loose?.events)
          ? original.loose.events.length
          : (Number(errDetail.count) || 0)
        // 纠正结果必须过三道校验：covers 不重不漏覆盖原始事件（parseProposalCorrectionOutput）→
        // 剥离 covers 后仍是合法提案（parseProposalOutput）。任何一道不过都不算"修好了"。
        const validateCorrection = (rawText, fromDsh) => {
          let payload = rawText
          if (fromDsh) {
            // DSH 输出带信封（kind/run_id/chapter_id）：先严格校验信封与字段白名单，
            // 错 run_id/chapter_id 的返回绝不能当成本章修复应用。
            const envelope = parseDshRepairResult(rawText, { runId, chapterId, repairKind: 'proposal_correction' })
            payload = JSON.stringify({ events: envelope.events, memory: typeof envelope.memory === 'string' ? envelope.memory : '' })
          }
          const stripped = parseProposalCorrectionOutput(payload, {
            maxEvents: proposalCap,
            maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS,
            originalCount,
            maxSummaryChars: STATE_PROPOSAL_MAX_SUMMARY_CHARS,
            maxNoteChars: STATE_PROPOSAL_MAX_NOTE_CHARS,
          })
          const body = { events: stripped.events, memory: typeof stripped.memory === 'string' ? stripped.memory : '' }
          return parseProposalOutput(JSON.stringify(body), {
            maxEvents: proposalCap, maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS,
          })
        }
        // 硬停错误（预算/次数/定价/run 不存在/取消）：原样上抛，绝不能吞成"普通纠正失败"再回退花钱。
        const finishAndRethrow = (e) => {
          this.#finishProposalFailed(runId, chapterId, failDetail({
            error_code: String(e?.code || e?.name || 'STATE_PROPOSAL_FAILED'),
            error: String(e?.message || e).slice(0, 300),
            reason: String(errDetail.reason || ''),
          }))
          throw e
        }
        this.store.addDecision({
          runId, chapterId, decision: 'STATE_PROPOSAL_CORRECTION_RETRY',
          reason: proposalOverflowRetryReason(errDetail, proposalCap, dshAvailable),
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        // 1) DSH 运行时修复优先（仅当宿主接了 callDshRepair 函数）
        if (dshAvailable) {
          this.store.addDecision({
            runId, chapterId, decision: 'DSH_REPAIR_REQUESTED',
            reason: '状态提案超限：请求 DSH 运行时修复做合并纠正（只合并同类事实、不删事实、不改事实）',
            automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
          })
          let dshRes = null
          try {
            dshRes = await this.#callPaid({
              runId, chapterId, stage: DSH_REPAIR_STAGE, executor: 'dsh',
              prompt: correctionPrompt, system: correctionSystem,
              maxTokens: 4000, signal, repairKind: 'proposal_correction', reasoningEffort: 'off',
            })
            calls += 1
            correctionCalls += 1
            dshAttempts += 1
          } catch (e) {
            const preflightGate = PAID_PREFLIGHT_CODES.has(String(e?.code || ''))
            // NR-08：DSH 通道不可用/槽满 = 没发起调用：不占调用次数/纠正次数/DSH 尝试、不写 usage、不记 FAILED。
            const dshUnavailable = !preflightGate && isDshUnavailableError(e)
            if (!preflightGate && !dshUnavailable) { calls += 1; correctionCalls += 1; dshAttempts += 1 }
            if (preflightGate || e?.name === 'AbortError' || this.#stopReason(runId)) finishAndRethrow(e)
            // 调用本身失败（超时/退出等，已包成 MODEL_CALL_FAILED）：记失败后转模型回退。
            if (!dshUnavailable) {
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_FAILED',
                reason: `DSH 运行时修复调用失败（${String(e?.detail?.cause_code || e?.code || '')}: ${String(e?.message || e).slice(0, 160)}）：回退一次普通模型纠正`,
                automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
              })
            }
          }
          if (dshRes) {
            const stats = looseProposalStats(dshRes.text)
            afterEvents = stats.eventsCount
            afterMemoryChars = stats.memoryChars
            try {
              const next = validateCorrection(dshRes.text, true)
              parsed = next
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_APPLIED',
                reason: `DSH 运行时修复的合并结果通过校验：events ${beforeEvents} → ${next.events.length} 条，memory ${beforeMemoryChars} → ${next.memory.length} 字`,
                automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`, `call:${dshRes.call_id}`],
              })
            } catch (ve) {
              lastCorrectionError = ve
              this.store.addDecision({
                runId, chapterId, decision: 'DSH_REPAIR_REJECTED',
                reason: `DSH 运行时修复输出未通过校验（${String(ve?.code || 'PROPOSAL_CORRECTION_INVALID')}: ${String(ve?.message || ve).slice(0, 160)}）：回退一次普通模型纠正`,
                automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`, `call:${dshRes.call_id}`],
              })
            }
          }
        }
        // 2) 模型回退（至多一次）：DSH 不可用、调用失败或输出未通过校验时才走这里。
        if (!parsed) {
          if (this.#stopReason(runId)) finishAndRethrow(new AutopilotBlock('RUN_STOPPED', '运行已停止'))
          let modelRes = null
          try {
            modelRes = await this.#callPaid({
              runId, chapterId, stage: 'STATE_PROPOSALS', executor: 'model',
              prompt: correctionPrompt, system: correctionSystem,
              maxTokens: 4000, signal, reasoningEffort: 'off', retryIndex: 1,
            })
            calls += 1
            correctionCalls += 1
          } catch (e) {
            const preflightGate = PAID_PREFLIGHT_CODES.has(String(e?.code || ''))
            if (!preflightGate) { calls += 1; correctionCalls += 1 }
            if (preflightGate || e?.name === 'AbortError' || this.#stopReason(runId)) finishAndRethrow(e)
            // 普通模型纠正调用本身失败：没有可用输出，按"纠正 1 次后仍超限"落库（保留原始错误）。
            lastCorrectionError = e
          }
          if (modelRes) {
            const stats = looseProposalStats(modelRes.text)
            afterEvents = stats.eventsCount
            afterMemoryChars = stats.memoryChars
            try {
              parsed = validateCorrection(modelRes.text, false)
            } catch (ve) {
              lastCorrectionError = ve
            }
          }
        }
        if (!parsed) {
          // 纠正 1 次后仍失败/仍超限：保留原 STATE_PROPOSAL_TOO_LARGE 阻塞，绝不裁剪。
          const message = proposalOverflowFailureMessage(errDetail, proposalCap)
          const detail = {
            ...errDetail,
            ...failDetail({
              error_code: 'STATE_PROPOSAL_TOO_LARGE',
              error: message,
              correction_error: lastCorrectionError
                ? `${String(lastCorrectionError.code || '')}: ${String(lastCorrectionError.message || lastCorrectionError).slice(0, 200)}`
                : '',
            }),
          }
          this.#finishProposalFailed(runId, chapterId, detail)
          throw new AutopilotBlock('STATE_PROPOSAL_TOO_LARGE', message, detail)
        }
      }
      // 到这里 parsed 一定有值（首次即合法，或纠正后通过校验）。
      // 纠正轮次只重写 events/memory：首次输出里的 canon_changes 若已通过解析校验，
      // 不能因为纠正输出没带该字段而被静默丢掉（首次非法 canon 本应在首次解析就抛 INVALID）。
      if (!parsed.canon_changes.length && originalCanonChanges.length) {
        try {
          const checkedCanon = parseProposalOutput(
            JSON.stringify({ events: [], memory: '', canon_changes: originalCanonChanges }),
            { maxEvents: proposalCap, maxMemoryChars: STATE_PROPOSAL_MAX_MEMORY_CHARS },
          )
          parsed.canon_changes = checkedCanon.canon_changes
        } catch { /* 保留原有错误路径：首次非法 canon 不在纠正分支里掩盖 */ }
      }
      const canonChanges = Array.isArray(parsed.canon_changes) ? parsed.canon_changes : []
      const refs = []
      // 顶层多余元数据字段（如 note/notes/unused）：解析端已剥离，这里必须留痕（非静默），
      // 否则"模型输出漂移"在账本上会变成从没发生过；events/memory 本身原样按严格规则校验。
      const undeclaredFields = (Array.isArray(parsed.extra_fields) ? parsed.extra_fields : [])
        .map((x) => String(x)).filter(Boolean).slice(0, 8)
      if (undeclaredFields.length) {
        this.store.addDecision({
          runId, chapterId, decision: 'STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED',
          reason: `状态提案顶层多出未声明字段（${undeclaredFields.join('、')}）：只剥离这些顶层元数据，events/memory 原样按严格规则校验入账（非静默：字段名已入账本）`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`, `call:${extraction.call_id}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章：状态提案顶层多出未声明字段（${undeclaredFields.join('、')}），已剥离并记录（events/memory 未裁剪）`,
          payload: { undeclared_fields: undeclaredFields },
        })
      }
      const successDetail = {
        max_events: proposalCap,
        events_count: parsed.events.length,
        memory_chars: parsed.memory.length,
        corrections,
        before_events: beforeEvents,
        after_events: parsed.events.length,
        before_memory_chars: beforeMemoryChars,
        after_memory_chars: parsed.memory.length,
        proposal_correction_used: correctionUsed,
        proposal_correction_calls: correctionCalls,
        dsh_repair_attempts: dshAttempts,
        calls,
        undeclared_fields: undeclaredFields,
      }
      if (replayedCanonAppend) {
        // N-04：重放路径恢复首轮已创建的 events/memory 提案引用（随 pending 标记一起持久化）。
        // 旧实现把 events/memory 置空后 refs 恒为空 → COMMIT 丢提案、step detail 丢 pending/authorized；
        // 这里不再重复调用 proposeEvents/proposeMemory（副作用首轮已发生）。
        const savedRefs = Array.isArray(priorAppend.proposal_refs) ? priorAppend.proposal_refs : []
        for (const r of savedRefs) {
          const type = String(r?.type || '')
          const id = Number(r?.id)
          if ((type === 'event' || type === 'memory') && Number.isSafeInteger(id) && id > 0) {
            refs.push({ type, id })
          }
        }
      } else if (wants.events && parsed.events.length) {
        let created = null
        try {
          // 宿主按 maxEvents 校验并落库；旧宿主静默 slice(0,8) 会被下面的 refs 数量校验抓出来。
          created = await this.deps.proposeEvents({
            run: this.store.getRun(runId), chapterId, events: parsed.events, maxEvents: proposalCap,
          })
        } catch (e) {
          this.#finishProposalFailed(runId, chapterId, {
            ...successDetail,
            error_code: String(e?.code || 'PROPOSAL_EVENTS_FAILED'),
            error: String(e?.message || e).slice(0, 300),
            reason: 'PROPOSE_EVENTS_FAILED',
          })
          throw e
        }
        if (!Array.isArray(created) || created.length !== parsed.events.length) {
          const message = `状态提案入账引用数不符：解析出 ${parsed.events.length} 条事件，宿主只返回 ${Array.isArray(created) ? created.length : '非数组'} 个引用：拒绝把丢失/多出的提案当成功`
          // R5-05：宿主可能已经落了部分/多余提案；重抽前拒绝本次返回的全部有效 refs，避免残留待确认项。
          const createdRefs = normalizeProposalRefList(Array.isArray(created) ? created : [])
          const cleanup = createdRefs.length
            ? await this.#rejectPendingProposals({ runId, chapterId, refs: createdRefs, reason: 'PROPOSAL_REFS_MISMATCH' })
            : null
          this.#finishProposalFailed(runId, chapterId, {
            ...successDetail,
            ...(createdRefs.length ? { orphaned_proposal_refs: createdRefs, proposal_cleanup: cleanup } : {}),
            error_code: 'PROPOSAL_REFS_MISMATCH',
            error: message,
            reason: 'REFS_MISMATCH',
          })
          throw new AutopilotBlock('PROPOSAL_REFS_MISMATCH', message, {
            parsed: parsed.events.length, returned: Array.isArray(created) ? created.length : null,
          })
        }
        for (const item of created) refs.push(item)
      }
      if (!replayedCanonAppend && wants.memory && parsed.memory.trim()) {
        let created = null
        try {
          // 单章记忆是**增量**（delta）：宿主把它合并进既有长期摘要，而不是替换整份摘要。
          created = await this.deps.proposeMemory({ run: this.store.getRun(runId), chapterId, delta: parsed.memory })
        } catch (e) {
          // R5-05：events 已落 pending、memory 失败 → 本步重试会重抽；先拒绝本轮已创建的 refs（失败时留 refs 给重试前再清）。
          const orphanRefs = normalizeProposalRefList(refs)
          const cleanup = orphanRefs.length
            ? await this.#rejectPendingProposals({ runId, chapterId, refs: orphanRefs, reason: 'PROPOSE_MEMORY_FAILED' })
            : null
          this.#finishProposalFailed(runId, chapterId, {
            ...successDetail,
            ...(orphanRefs.length ? { orphaned_proposal_refs: orphanRefs, proposal_cleanup: cleanup } : {}),
            error_code: String(e?.code || 'PROPOSAL_MEMORY_FAILED'),
            error: String(e?.message || e).slice(0, 300),
            reason: 'PROPOSE_MEMORY_FAILED',
          })
          throw e
        }
        if (created) refs.push(created)
      }
      // 成文后设定/伏笔提取结果：追加到同一 change set（pre 阶段没建则由宿主创建）。
      // append 失败必须阻断本章——不能正文入账而设定没入账（正文与设定同一事务提交）。
      if (canonActive && canonChanges.length) {
        // NR-06：重放路径沿用持久化的 changesHash / 幂等键 / 目标 change_set_id（与首次完全一致）。
        const appendChangesHash = (replayedCanonAppend && String(priorAppend.changes_hash || ''))
          || canonChangesHash(canonChanges)
        const appendIdempotencyKey = (replayedCanonAppend && String(priorAppend.idempotency_key || ''))
          || canonIdempotencyKey({ runId, chapterId, phase: 'post', changesHash: appendChangesHash })
        if (replayedCanonAppend && Number(priorAppend.change_set_id) > 0) changeSetId = Number(priorAppend.change_set_id)
        const pendingAppendMarker = {
          phase: 'post', changes_hash: appendChangesHash, idempotency_key: appendIdempotencyKey,
          changes_count: canonChanges.length, change_set_id: changeSetId || 0, status: 'pending',
          // NR-06：把本次抽取出的 changes 一起落进步骤明细（append 副作用后崩溃/抛错时，
          // 重试直接复用同一批 changes 与同一把幂等键重放 append，而不是付费重抽导致追加第二批）。
          changes: canonChanges,
          // N-04：events/memory 原始输出与首轮已返回的提案引用一并持久化，重放时恢复
          // （否则重试后 COMMIT 拿不到提案引用、step detail 丢失 pending/authorized）。
          events: parsed.events,
          memory: parsed.memory,
          proposal_refs: refs.map((r) => ({ type: String(r?.type || ''), id: Number(r?.id) || 0 }))
            .filter((r) => (r.type === 'event' || r.type === 'memory') && r.id > 0),
          call_id: String(extraction.call_id || ''),
          input_hash: String(extraction.input_hash || ''),
        }
        // 调用前先落 pending 标记（含 phase/changes_hash/幂等键/目标 change_set_id，CR-16）：
        // 若 append 的副作用成功而 finishStep 前崩溃/抛错，重试时用同一幂等键/哈希让宿主去重，
        // 不把同一批变更追加两次（重复应用会造出重复事件/记忆/关系）。旧宿主忽略附加字段也能工作。
        try {
          this.store.patchStepDetail({
            runId, chapterId, step: 'STATE_PROPOSALS',
            patch: { canon_append: pendingAppendMarker },
          })
        } catch { /* 明细补写失败不阻断：调用参数里仍带同一幂等键 */ }
        canonAppendMarker = pendingAppendMarker
        let appended = null
        try {
          appended = await this.deps.appendCanonChanges({
            run: this.store.getRun(runId), chapterId, changeSetId: changeSetId || 0, changes: canonChanges,
            phase: 'post', changesHash: appendChangesHash, idempotencyKey: appendIdempotencyKey,
          })
        } catch (e) {
          const appendErrorCode = String(e?.code || 'CANON_APPEND_FAILED')
          // R4-07：确定性业务拒绝 = 没写入任何变更（校验/题材边界/归属），重放同一批 changes 只会撞回同一错误。
          // 把标记置为 failed 并清空重放载荷，下一次重试重新走抽取（events/memory 提案按 dedup/note 幂等去重）；
          // 其余错误保留 pending 标记 + changes，按 NR-06 用同一幂等键重放（可能副作用已发生，不能重抽导致追加两批）。
          // 宿主直接调用 canonStore（withTx 包裹）：CanonError 一定来自事务内校验失败、事务已回滚，
          // 没有任何变更行落库——按确定性拒绝处理（即使它带的是列表之外的新错误码）。
          const deterministic = e?.name === 'CanonError'
            || DETERMINISTIC_CANON_APPEND_CODES.includes(appendErrorCode)
          const failedAppendMarker = deterministic
            ? {
              ...pendingAppendMarker,
              status: 'failed',
              changes: [],
              failed_code: appendErrorCode,
            }
            : pendingAppendMarker
          if (deterministic && refs.length) {
            // R5-05：确定性拒绝不会提交本章，本次已创建的 pending 提案都已过时；
            // 立即按 refs 拒绝（失败时 proposal_refs 仍在 failed 标记里，重试前会再清一次）。
            const cleanup = await this.#rejectPendingProposals({
              runId, chapterId, refs, reason: `CANON_APPEND_DETERMINISTIC:${appendErrorCode}`,
            })
            failedAppendMarker.proposal_cleanup = cleanup
          }
          this.#finishProposalFailed(runId, chapterId, {
            ...successDetail,
            canon_changes_count: canonChanges.length,
            change_set_id: changeSetId || 0,
            canon_append: failedAppendMarker,
            error_code: appendErrorCode,
            error: String(e?.message || e).slice(0, 300),
            reason: 'APPEND_CANON_CHANGES_FAILED',
          })
          throw e
        }
        const appendedId = canonChangeSetIdOf(appended) || changeSetId
        if (!appendedId) {
          const message = `第 ${planned.index} 章成文后设定变更 ${canonChanges.length} 条追加失败：appendCanonChanges 未返回有效的 change_set_id`
          this.#finishProposalFailed(runId, chapterId, {
            ...successDetail,
            canon_changes_count: canonChanges.length,
            change_set_id: 0,
            canon_append: pendingAppendMarker,
            error_code: 'CANON_APPEND_INVALID',
            error: message,
            reason: 'CANON_APPEND_INVALID',
          })
          throw new AutopilotBlock('CANON_APPEND_INVALID', message, { changes: canonChanges.length })
        }
        changeSetId = appendedId
        const appendedItems = Array.isArray(appended?.items)
          ? appended.items
          : (Array.isArray(appended?.change_set?.items) ? appended.change_set.items : null)
        // append 返回的 items 是整组（含 pre 阶段）时，成文后新增条数仍以本次 changes 为准。
        canonAppended = canonChanges.length || (appendedItems ? appendedItems.length : 0)
        canonAppendMarker = {
          ...pendingAppendMarker,
          change_set_id: changeSetId, status: 'appended',
          appended_count: canonAppended,
        }
        // append 成功后立刻把标记与 change_set_id 写进步骤明细（finishStep 之前）：即使随后崩溃，
        // 重试也能看到这批变更已登记到哪个 change_set，而不是当成"没追加过"。
        try {
          this.store.patchStepDetail({
            runId, chapterId, step: 'STATE_PROPOSALS',
            patch: {
              change_set_id: changeSetId,
              canon_changes_count: canonAppended,
              canon_append: canonAppendMarker,
            },
          })
        } catch { /* 明细补写失败不阻断：下方 finishStep 还会写一次 */ }
        this.store.addDecision({
          runId, chapterId, decision: 'CANON_CHANGES_APPENDED',
          reason: `第 ${planned.index} 章成文后设定变更 ${canonChanges.length} 条已追加到 change_set#${changeSetId}（随正文原子提交）`,
          automationScope: 'one_run', evidenceRefs: [`canon_change_set:${changeSetId}`, `chapter:${chapterId}`],
        })
        this.#emit(runId, {
          type: 'stage', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章成文后设定变更 ${canonChanges.length} 条已登记（change_set#${changeSetId}）`,
        })
      } else if (canonChanges.length && !canonActive) {
        // 旧宿主（无 canon 通道）：模型偶然多带的 canon_changes 不得静默消失——记决策与警告，按旧路径提交。
        const canonCount = canonChanges.length
        this.store.addDecision({
          runId, chapterId, decision: 'CANON_CHANGES_IGNORED_NO_DEP',
          reason: `状态提案输出了 ${canonCount} 条设定变更，但宿主未启用 canon 通道（旧路径）：未入账，需在宿主接线 appendCanonChanges 后重新抽取`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`, `call:${extraction.call_id}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章：模型输出 ${canonCount} 条设定变更，但 canon 通道未接线，已按旧路径忽略并记录`,
          payload: { canon_changes_count: canonCount },
        })
      }
      const allowEvents = run.consent?.flags?.auto_commit_events === true
      const allowMemory = run.consent?.flags?.auto_commit_memory === true
      authorizedRefs = refs.filter((r) => (r.type === 'event' && allowEvents) || (r.type === 'memory' && allowMemory))
      pendingRefs = refs.filter((r) => !authorizedRefs.includes(r))
      this.store.finishStep({
        runId, chapterId, step: 'STATE_PROPOSALS', status: 'DONE',
        detail: {
          proposals: refs.length, empty: parsed.empty,
          // auto_committed 指的是"已进入正典"：它发生在 COMMIT 事务里，这里只能如实写 false。
          auto_committed: false,
          // 不得截断（CR-15）：事件额度封顶 20 + 1 条记忆 = 21 个引用；旧 slice(0, 20)
          // 会让 COMMIT 失败后的恢复丢掉第 21 条已授权提案。全量落库，总数另记。
          authorized: authorizedRefs.map((r) => `${r.type}:${r.id}`),
          pending: pendingRefs.map((r) => `${r.type}:${r.id}`),
          refs: refs.map((r) => `${r.type}:${r.id}`), call_id: extraction.call_id,
          authorized_count: authorizedRefs.length,
          pending_count: pendingRefs.length,
          refs_count: refs.length,
          // 断点恢复依据：change_set_id 必须进 step detail（旧路径不写，保持旧 detail 形状兼容）。
          ...(canonActive ? { change_set_id: changeSetId || 0, canon_changes_count: canonAppended } : {}),
          ...(canonAppendMarker ? { canon_append: canonAppendMarker } : {}),
          ...(replayedCanonAppend ? { replayed_canon_append: true } : {}),
          ...successDetail,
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
          ? `第 ${planned.index} 章：${refs.length} 条状态提案（${authorizedRefs.length} 条将随正文入账，${pendingRefs.length} 条待确认）${canonAppended > 0 ? `，设定变更 ${canonAppended} 条` : ''}`
          : (canonAppended > 0
            ? `第 ${planned.index} 章：${canonAppended} 条设定变更已登记（随正文原子入账）`
            : `第 ${planned.index} 章：没有需要入账的新状态`),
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
      // 只有在已登记设定变更组时才带该字段：旧路径命令保持逐字节/字段兼容。
      ...(changeSetId > 0 ? { canon_change_set_id: changeSetId } : {}),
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
        // 自动修复结果必须随提交明细落库：预览/完成页据此显示"已自动修复/残留/带风格例外"，
        // 旧运行没有这些字段时前端按旧文案兼容（不得把含问题的旧运行写成已自动修复）。
        quality_exception: styleExceptionCodes.length ? 'style_only' : '',
        style_exception_codes: styleExceptionCodes,
        auto_fix: autoFixSummary,
        // 回执字段与既有 ocb_steps 的映射：导出链依赖 detail.stored_sha256，不能只增新名字。
        receipt_key: committed?.receipt?.key || '',
        applied_proposals: committed?.receipt?.applied_proposals || [],
        replayed: !!committed?.replayed,
        notification: committed?.notification?.status || '',
        gate_status: gateBundle.status,
        required_checks: gateBundle.required_checks,
        text_sha256: textSha,
        // 设定变更组 id 只在非空时写入（旧运行/旧路径的 COMMIT detail 字段集合保持兼容）。
        // 回执/回执 detail 里的 id 与命令里的 changeSetId 至少有一个必须可读（P3-08：回放回执只在 detail 带 id）。
        ...(changeSetId > 0
          ? {
            canon_change_set_id: Number(
              committed?.canon_change_set_id
              ?? committed?.receipt?.canon_change_set_id
              ?? committed?.receipt?.detail?.canon_change_set_id
              ?? changeSetId,
            ) || changeSetId,
          }
          : {}),
      },
    })
    this.store.addDecision({
      runId, chapterId, decision: 'CHAPTER_COMMIT_AUTO',
      reason: `质量门禁通过（红线 ${gates.redlines?.total || 0} 处、连续性 ${gates.continuity?.status || 'unknown'}），正文与 ${authorizedRefs.length} 条授权状态同事务入账${changeSetId > 0 ? `，设定变更 change_set#${changeSetId} 一并应用` : ''}`,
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
        ...(changeSetId > 0 ? { canon_change_set_id: changeSetId } : {}),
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
      await this.#runAiReview(runId, chapterId, prose, chapterCtx, blueprint, signal, {
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
        canonEnabled: canonActive,
      })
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

  async #runAiReview(runId, chapterId, text, chapterCtx, blueprint, signal, canonContext = null) {
    this.#stage(runId, 'AI_REVIEW', chapterId, `第 ${chapterCtx.index} 章：AI 复审`)
    this.store.beginStep({ runId, chapterId, step: 'AI_REVIEW', inputHash: sha256(text) })
    try {
      const reviewOpts = canonContext && typeof canonContext === 'object'
        ? {
          narrative: canonContext.narrative || null,
          genreContract: canonContext.genreContract || null,
          canonEnabled: canonContext.canonEnabled === true,
        }
        : {}
      const res = await this.#callPaid({
        runId, chapterId, stage: 'AI_REVIEW', signal,
        prompt: buildReviewPrompt({ text, chapter: chapterCtx, blueprint, ...reviewOpts }),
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
    // canon_changes（契约 §2）非数组时**显式失败**，不得静默丢弃（CR-14；与 parseProposalOutput
    // 的 INVALID_CANON_CHANGES 语义一致）：模型常把单条对象或字符串塞进该字段，静默 [] 会让
    // 设定变更无声消失。缺省 undefined 才是合法的 []。
    if (parsed.canon_changes !== undefined && !Array.isArray(parsed.canon_changes)) {
      const err = new AutopilotBlock('BLUEPRINT_INVALID',
        '蓝图的 canon_changes 必须是数组：不能静默丢弃设定变更（没有变更请写 [] 或缺省）',
        {
          reason: 'INVALID_CANON_CHANGES',
          type: parsed.canon_changes === null ? 'null' : typeof parsed.canon_changes,
        })
      throw err
    }
    return {
      goal: String(parsed.goal || '').slice(0, 600),
      beats,
      must_include: Array.isArray(parsed.must_include) ? parsed.must_include.map((x) => String(x).slice(0, 300)).filter(Boolean).slice(0, 12) : [],
      hook: String(parsed.hook || '').slice(0, 400),
      target_words: Math.max(0, Math.min(20000, Number(parsed.target_words) || 0)),
      // 题材内设定变更（契约 §2）：缺省 []；详细 op/target/定位校验由宿主 stageCanonChanges 负责，
      // 这里只保留数组，不静默丢项、也不改变既有字段。
      canon_changes: Array.isArray(parsed.canon_changes) ? parsed.canon_changes : [],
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

  async #runGates(runId, chapterId, text, chapterCtx, signal, prevText = '', genreContract = null) {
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
    // 题材边界是唯一内容硬门禁：提示词里已经有边界块，但“已经告诉模型”不等于“生成结果没越界”。
    // 这里用同一份 genreViolationOf 词表做确定性复核：现实/低幻想下出现超自然/赛博元素 → 阻断，
    // 走有界定向修复（把超题材元素改掉）；修复后仍越界则 QUALITY_GATE_FAILED，绝不提交。
    // 未提供题材契约（旧 run / 旧测试）时跳过，保持既有逐字节行为。
    if (genreContract && typeof genreContract === 'object') {
      const violation = genreViolationOf(genreContract, text)
      if (violation) {
        quality.issues.push({
          code: violation.code, severity: 'major',
          message: violation.message,
          terms: Array.isArray(violation.terms) ? violation.terms : [],
          word: violation.word || '',
        })
      }
    }
    // 连续性 warning（如 chapter_length_over）映射成可自动修的 minor 项：
    // 门禁把 warning 判为"通过但有提醒"，evaluateChapterQuality 只在 ok:false 时加一条笼统告警，
    // 正常通过的章节永远看不到告警内容与 upper 上限。这里逐条映射（带 finding_code 与 upper），
    // 若已有等价项（同 finding_code，或 evaluateChapterQuality 那条没写 finding_code 的笼统项）
    // 就补全字段、不重复加条目——否则一条告警会变成两条，建议修复预算也被重复消耗。
    for (const f of (continuity.findings || [])) {
      if (!f || String(f.severity || '') !== 'warning') continue
      const findingCode = String(f.code || f.category || '')
      const upper = Number(f?.evidence?.upper ?? f?.upper) || null
      const existing = quality.issues.find((i) => i && i.code === 'CONTINUITY_WARNING'
        && (String(i.finding_code || '') === findingCode || !i.finding_code))
      if (existing) {
        if (!existing.finding_code) existing.finding_code = findingCode
        if (existing.upper === undefined || existing.upper === null) existing.upper = upper
        continue
      }
      quality.issues.push({
        code: 'CONTINUITY_WARNING', severity: 'minor',
        message: `连续性告警：${String(f.message || findingCode)}`,
        finding_code: findingCode,
        upper,
      })
    }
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

  /** STATE_PROPOSALS 失败落库：落库本身失败不能盖住原始错误（只记日志），由调用方继续 rethrow。 */
  #finishProposalFailed(runId, chapterId, detail) {
    try {
      this.store.finishStep({ runId, chapterId, step: 'STATE_PROPOSALS', status: 'FAILED', detail: detail || {} })
    } catch (e) {
      this.logger('warn', 'ocb_proposal_step_finish_failed', `STATE_PROPOSALS 失败步骤落库失败：${e?.message || e}`, { run_id: runId })
    }
  }

  /**
   * R5-05：拒绝本轮/上次失败残留的 pending 提案（只动仍为 pending 的行，幂等）。
   * 旧宿主未接线 rejectPendingProposals 时返回 unsupported 而不阻断（保持向后兼容）；
   * 已接线但执行失败时返回 ok=false，由调用方决定是记录后继续（首次失败仍抛原始错误）还是阻断重抽（重试前清理失败）。
   */
  async #rejectPendingProposals({ runId, chapterId, refs, reason }) {
    const list = normalizeProposalRefList(refs)
    if (!list.length) return { attempted: 0, rejected: 0, ok: true }
    if (typeof this.deps.rejectPendingProposals !== 'function') {
      return { attempted: list.length, rejected: 0, ok: true, unsupported: true }
    }
    try {
      const res = await this.deps.rejectPendingProposals({
        run: this.store.getRun(runId), chapterId, refs: list, reason: String(reason || ''),
      })
      const rejected = Number(res?.rejected) || 0
      if (rejected > 0) {
        try {
          this.store.addDecision({
            runId, chapterId, decision: 'PROPOSAL_PENDING_REJECTED',
            reason: `清理 ${rejected} 条过期待确认提案（${String(reason || 'PROPOSAL_STEP_FAILED')}）：避免重试后旧提案与新提案并存`,
            automationScope: 'one_run', evidenceRefs: list.map((r) => `proposal:${r.type}:${r.id}`),
          })
        } catch { /* 决策留痕失败不影响清理结果与原始流程 */ }
      }
      return { attempted: list.length, rejected, ok: true }
    } catch (e) {
      const message = String(e?.message || e).slice(0, 200)
      this.logger('warn', 'ocb_proposal_cleanup_failed',
        `清理过期待确认提案失败（${reason}）：${message}`, { run_id: runId, chapter_id: chapterId })
      try {
        this.store.addDecision({
          runId, chapterId, decision: 'PROPOSAL_PENDING_REJECT_FAILED',
          reason: `清理过期待确认提案失败（${reason}）：${message}`,
          automationScope: 'one_run', evidenceRefs: list.map((r) => `proposal:${r.type}:${r.id}`),
        })
      } catch { /* 决策留痕失败不掩盖清理失败结果 */ }
      return { attempted: list.length, rejected: 0, ok: false, error: message }
    }
  }

  /**
   * 所有付费调用的唯一出口：预算/次数/定价前置校验 → 调用 → 记账 → 事件。
   * 任何失败也记一行（success=0），因为“失败重试”同样消耗调用次数。
   *
   * `executor` 决定实际执行器：'dsh' 走宿主注入的 `deps.callDshRepair`（运行时 DSH 修复），
   * 'model' 走 `deps.callModel`。两者共用同一套预算预占、次数闸门、usage 记账与取消检查——
   * 修复调用绝不能绕开记账，否则"花了多少钱、还剩多少预算"就没人能回答。
   */
  async #callPaid({
    runId, chapterId, stage, prompt, system, maxTokens = 4096, signal, retryIndex = 0, onDelta = null,
    reasoningEffort = '', executor = 'model', repairKind = '', repairContext = null,
  }) {
    const run = this.store.getRun(runId)
    if (!run) throw new AutopilotBlock('RUN_NOT_FOUND', 'run 不存在')
    const summary = this.store.usageSummary(runId)
    if (summary.calls >= run.api_call_limit) {
      throw new AutopilotBlock('API_CALL_LIMIT_REACHED', `已达到 API 调用次数上限（${run.api_call_limit} 次）：已暂停，未发起新的付费调用`)
    }
    // 计费口径按执行器区分：DSH 运行时修复不回传 usage，但实际会消耗模型调用，
    // 所以按基准模型 `run.model || 'deepseek-flash'` 保守预占并估算，实际费用保持未知（见下方 usage 分支）。
    const billingModel = executor === 'dsh' ? (run.model || 'deepseek-flash') : (run.model || '')
    const priced = this.deps.priceTable ? this.deps.priceTable() : null
    const reserve = estimateNextCallMicros({
      model: billingModel, priceTable: priced, chars: String(prompt || '').length + String(system || '').length,
      // 输出预占按 max_tokens 上界：只按输入字符外推会系统性低估长文成本。
      maxTokens,
    })
    const allowUnpriced = run.consent?.allow_unpriced_model === true || (run.plan?.estimate?.status === 'unknown' && run.consent?.accepted_unpriced === true)
    if (reserve === null) {
      if (!allowUnpriced) {
        throw new AutopilotBlock('COST_UNVERIFIABLE', `模型「${billingModel}」在价格表 ${priced?.version || 'unknown'} 里没有价格：无法证明预算内，已阻止新的付费调用`)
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
    // DSH 通道未接线时不能悄悄退回 callModel：那会把"本该走 DSH 的修复"花到直连模型上。
    // 它在任何记账之前拒绝（属于前置门禁，不产生 usage 行）。
    if (executor === 'dsh' && typeof this.deps.callDshRepair !== 'function') {
      throw new AutopilotBlock('DSH_REPAIR_UNAVAILABLE', `DSH 运行时修复通道未接线（${stage}）：拒绝发起修复调用`)
    }

    const callId = `call-${sha256(`${runId}:${chapterId}:${stage}:${Date.now()}:${Math.random()}`).slice(0, 16)}`
    const startedAt = new Date().toISOString()
    const t0 = this.clock()
    try {
      const args = {
        run: this.store.getRun(runId),
        chapterId, stage, prompt, system, maxTokens, signal, onDelta,
        // 只有 JSON 结构类阶段才显式降思考：默认 high 会把思考 token 也计入 max_tokens，
        // 导致"输出 1400 = max_tokens"被截断（2026-11-17 实测蓝图首跑即中）。
        reasoningEffort: reasoningEffort || undefined,
        meta: { call_id: callId, retry_index: retryIndex },
        repairKind, repairContext,
      }
      const result = executor === 'dsh'
        ? await this.deps.callDshRepair(args)
        : await this.deps.callModel(args)
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(result?.usage)
      const priceTable = this.deps.priceTable ? this.deps.priceTable() : null
      const pricedCost = computeCostMicros(result?.model || billingModel, usage, priceTable)
      const estimated = reserve === null ? null : Number(reserve)
      const channel = result?.channel || (executor === 'dsh' ? 'dsh' : run.channel)
      const provider = result?.provider || (executor === 'dsh' ? 'dsh' : '')
      this.store.recordUsage({
        call_id: callId, run_id: runId, work_id: run.work_id, chapter_id: chapterId, stage,
        channel, provider, model: result?.model || billingModel,
        // NR-24：账本记实际调用参数（本次显式 reasoningEffort 优先，其次 run 级默认），不是只记 run 级默认。
        reasoning_effort: reasoningEffort || run.reasoning_effort || '', started_at: startedAt, finished_at: new Date().toISOString(),
        duration_ms: duration, success: true, retry_index: retryIndex,
        ...usage,
        finish_reason: String(result?.finish_reason || ''),
        price_table_version: priceTable?.version || '',
        // DSH 的 usage 为 null 时 normalizeUsage 给 usage_available=0 / PROVIDER_NO_USAGE，
        // computeCostMicros 返回 USAGE_UNAVAILABLE → 按预占估算记账（estimated），actual 保持 null。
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
        model: result?.model || billingModel,
        executor, channel,
      }
    } catch (e) {
      // NR-08：DSH 通道不可用/槽满/关闭 = 根本没发起付费调用 → 不写失败 usage、不预占预算、不占调用次数；
      // 原样回抛给调用方（按「DSH 未尝试」处理：不计 attempts、不记 FAILED，直接回退模型修复）。
      if (executor === 'dsh' && DSH_UNAVAILABLE_CODES.has(String(e?.code || ''))) throw e
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(null)
      const failureChannel = executor === 'dsh' ? 'dsh' : run.channel
      const failureProvider = executor === 'dsh' ? 'dsh' : ''
      this.store.recordUsage({
        call_id: callId, run_id: runId, work_id: run.work_id, chapter_id: chapterId, stage,
        channel: failureChannel, provider: failureProvider, model: billingModel,
        reasoning_effort: reasoningEffort || run.reasoning_effort || '',
        started_at: startedAt, finished_at: new Date().toISOString(), duration_ms: duration,
        success: false, retry_index: retryIndex, ...usage,
        finish_reason: '', usage_unknown_reason: 'CALL_FAILED',
        price_table_version: this.deps.priceTable ? (this.deps.priceTable()?.version || '') : '',
        estimated_cost_micros: reserve === null ? null : Number(reserve), actual_cost_micros: null,
        error_code: String(e?.code || 'MODEL_CALL_FAILED'),
      })
      this.#emitUsage(runId)
      if (e && e.name === 'AbortError') throw e
      throw new AutopilotBlock('MODEL_CALL_FAILED', `模型调用失败（${stage}）：${e?.message || e}`, {
        call_id: callId, executor, cause_code: String(e?.code || ''),
      })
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
  #emit(runId, { type = 'progress', status = '', stage = '', chapter_id = null, message = '', blocking_reason = null, failure_detail = null, payload = {} } = {}) {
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
        // #loop 的 blocked 事件带 failure_detail（例如 INVALID_CANON_CHANGES reason）：
        // 之前没解构导致整段 detail 被丢弃，运行阻塞时只剩一句 message，审计无法机器判因。
        ...(failure_detail ? { failure_detail } : {}),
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
