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
import { normalizeUsage, computeCostMicros, formatCny, estimateNextCallMicros, estimateReserve } from './pricing.mjs'
import { progressPercent, runnableChapters, sha256, stableStringify } from './wizard.mjs'
import { ACTIVE_RUN_STATUSES } from './store.mjs'
import {
  activeTaskGeneration, assertRestoreGenerationCurrent, isRestoreFencedError, isRestoreGenerationCurrent, runInRestoreGeneration,
} from '../../story-state/temporal/restore-fence.mjs'
import { buildMandatoryBlock, preflightMandatory, mandatoryDeliveryProblems } from '../../context/mandatory.mjs'
import { normalizeLegacyGate } from '../../quality/strict-report.mjs'
import { genreViolationOf } from '../../genre/contract.mjs'
// 运行时 DSH 修复的纯函数层（提示词 / 严格信封解析 / covers 覆盖校验 / 修复指纹）：
// 判据独立成模块、不反向依赖 engine（避免成环），真正 spawn dsh 子进程只发生在宿主 server.js；
// 引擎只消费它的纯函数，才能在零计费的 fake 依赖下完整测通。
import {
  DSH_REPAIR_STAGE, buildDshProseRepairPrompt, buildDshProposalCorrectionPrompt, parseDshRepairResult,
  parseProposalCorrectionOutput, dshRepairFingerprint, repairProblemFingerprint, blockingIssueSignatures,
  buildGenreBoundaryRepairInstruction,
} from './runtime-fix.mjs'
// 整书一致性审读（任务书 §B/C）：纯函数层只做提示词/解析/逐字证据核验/哈希，不做 I/O、不调模型。
// 计费、预算、取消、步骤落库与决策账本由引擎接线；服务层（service.mjs）复用同一 content_hash。
import {
  BOOK_AUDIT_SYSTEM_PROMPT, prepareBookAudit, parseBookAuditResponse,
  applyBookAuditShadowCheck, collectBookAuditClues,
  // 逐章复审事实硬信号：升级判定与整书审读影子核对共用同一份词表（避免两处漂移）。
  REVIEW_QUOTE_MIN_CHARS, REVIEW_HARD_FACT_RE, REVIEW_STYLE_ONLY_RE,
} from './book-audit.mjs'
// 共享文本 lint（P0-2）：META_NARRATION / SELF_CONTRADICTION 的判据只写一份，
// 正文质检、蓝图回看校验、修复提示词共用，避免各写一套 regex 后漂移。
import {
  evaluateOcbTextLint, findSelfContradiction,
  OCB_REVIEW_CRITERIA, OCB_REVIEW_CRITERIA_ORDER,
  META_NARRATION_PROMPT_LIST, CHAPTER_BOUNDARY_STATE_DIMENSIONS, CHAPTER_BOUNDARY_ENTRY_RULE,
  CHAPTER_BOUNDARY_NO_REPLAY, SELF_CONTRADICTION_EXAMPLE,
} from '../../editing/ocb-text-lint.mjs'
// 既有确定性扫描器与叙事候选扫描器（P0-2 接入为 advisory；只消费产物，不复制判据）。
import { scanEditing } from '../../editing/scan.mjs'
import { narrativeCandidateSignals, DIAGNOSTICS as NARRATIVE_DIAGNOSTICS } from '../../editing/narrative-scan.mjs'
// 写作策略诊断项与语义复核清单是既有判据源（AGENTS.md 第七条）：统一复核清单从这里取，
// 不在 engine 里另写一份同义文本。规则文本（scene-logic/narrative-distance）同样直接引用。
import { WRITING_RULES } from '../../writing/policy.mjs'
import { ABILITIES } from '../../editing/rules.mjs'
import { SEMANTIC_CHECKS } from '../../editing/ai-flavor.mjs'
// 事实账本（P0-1 / Phase 2）：纯函数由 M3 提供（fact-ledger.mjs，零 I/O）；engine 只负责读取既有 entries、
// 硬注入提示词、提交前确定性核对、以及把本章新事实并入提交命令。接口以 handoff/fact-ledger-interface.md 为准。
import {
  FACT_LEDGER_CONFLICT_CODE, FACT_LEDGER_MAX_BLOCK_CHARS,
  checkFactsAgainstLedger, extractLedgerCandidates, formatFactBlock, mergeLedger, normalizeLedgerEntries,
} from './fact-ledger.mjs'

// ── 正文约束与门禁阈值（单一来源）─────────────────────────────────────────────
// 提示词与代码判据读同一组数字：此前生成提示写 0.9–1.15 倍/55%/≤1 次，门禁实际判 0.6/1.8、58%/72%、3/6 次，
// 模型照着提示写反而被门禁拦下。这里集中定义后，evaluateTemplateTics / evaluateChapterQuality /
// repairLengthLimit / buildProsePrompt / buildRepairPrompt 都引用同一常量，不再各写一个字面量。
export const COMMIT_MIN_CHARS = 300
export const MIN_PARAGRAPHS = 3
export const SHORT_RATIO = 0.6
export const OVERSHOOT_RATIO = 1.8
export const TARGET_MIN_RATIO = 0.9
export const TARGET_MAX_RATIO = 1.15
export const DIALOGUE_TARGET_RATIO = 0.55
export const DIALOGUE_ADVISORY_RATIO = 0.58
export const DIALOGUE_BLOCK_RATIO = 0.72
export const TIC_TARGET_COUNT = 1
export const TIC_ADVISORY_COUNT = 3
export const TIC_BLOCK_COUNT = 6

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
/** 正文流式 delta 事件的最小间隔（毫秒）：调用方传 throttleDelta=true 时生效（见 #callPaid）。 */
const DELTA_EVENT_MIN_INTERVAL_MS = 1000
/** 整书一致性审读单次调用的 max_tokens（输出为 findings JSON，最多 12 条）。与 wizard 估算形态同口径。 */
const BOOK_AUDIT_MAX_TOKENS = 4096

/**
 * 整书审读（含 reaudit）的预算/调用次数/定价前置门禁（单一来源）。
 *
 * 服务层在写 BOOK_AUDIT_REAUDIT_AUTHORIZED 之前调用本函数做与引擎完全同口径的投影预检
 * （已花费 + 本次 reserve > 预算上限即拒绝），引擎在 #runBookAudit 前再调用一次兜底；
 * 两处共用同一份实现，避免服务层只看"已花费 >= 上限"、引擎却按投影拒绝的两套阈值漂移。
 *
 * 不抛错：返回 `{ ok:true }` 或 `{ ok:false, code, message, detail }`；调用方决定抛错/响应。
 */
export function bookAuditCallPreflight({ run, prepared, summary, priceTable } = {}) {
  if (Number(summary?.calls) >= Number(run?.api_call_limit)) {
    return {
      ok: false,
      code: 'API_CALL_LIMIT_REACHED',
      message: `已达到 API 调用次数上限（${run.api_call_limit} 次）：已暂停，未发起新的付费调用`,
      detail: { calls: Number(summary?.calls) || 0, api_call_limit: run?.api_call_limit ?? null },
    }
  }
  const billingModel = run?.model || ''
  const priced = priceTable || null
  const reserve = estimateNextCallMicros({
    model: billingModel, priceTable: priced,
    chars: String(prepared?.prompt || '').length + String(BOOK_AUDIT_SYSTEM_PROMPT || '').length,
    maxTokens: BOOK_AUDIT_MAX_TOKENS,
  })
  const allowUnpriced = run?.consent?.allow_unpriced_model === true
    || (run?.plan?.estimate?.status === 'unknown' && run?.consent?.accepted_unpriced === true)
  if (reserve === null) {
    if (!allowUnpriced) {
      return {
        ok: false,
        code: 'COST_UNVERIFIABLE',
        message: `模型「${billingModel}」在价格表 ${priced?.version || 'unknown'} 里没有价格：无法证明预算内，已阻止新的付费调用`,
        detail: { model: billingModel, price_table_version: priced?.version || '' },
      }
    }
  } else if (Number(run?.budget_limit_micros) > 0) {
    const spent = Number(summary?.spent_micros) || 0
    const projected = spent + Number(reserve)
    if (projected > Number(run.budget_limit_micros)) {
      if (run?.consent?.flags?.pause_near_budget !== false) {
        return {
          ok: false,
          code: 'BUDGET_REACHED',
          message: `预算不足：已占用 ${formatCny(spent)} / 上限 ${formatCny(run.budget_limit_micros)}，下一次调用预计 ${formatCny(reserve)}（已暂停）`,
          detail: { spent_micros: spent, reserve_micros: Number(reserve), projected_micros: projected, budget_limit_micros: run.budget_limit_micros },
        }
      }
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        message: `预算已超限：${formatCny(spent)} / ${formatCny(run.budget_limit_micros)}`,
        detail: { spent_micros: spent, reserve_micros: Number(reserve), projected_micros: projected, budget_limit_micros: run.budget_limit_micros },
      }
    }
  }
  return { ok: true }
}

/**
 * P0-2：AI_REVIEW 前移到 COMMIT 之前（方案 B）后，逐字校验通过的 major 语义发现映射成的阻断码。
 * 必须成对登记在 FIXABLE_BLOCKING_CODES 与修复提示词定向指令里，否则会落进 unfixable 直接停。
 */
export const SEMANTIC_REVIEW_MAJOR = 'SEMANTIC_REVIEW_MAJOR'
/** 语义复核 major 的引文必须逐字命中正文且长度达标，否则不作为阻断依据（防止模型编造引文卡死正文）。 */
export { REVIEW_QUOTE_MIN_CHARS }
/**
 * AI_REVIEW 单次复核的问题上限（提示词、解析、逐字校验、阻断汇总、复裁定论共用这一个数字）。
 *
 * 为什么从 5/3 放宽到 30：旧上限把一次复核的 major 截到 3 条、findings 截到 5 条，
 * 模型首轮列全了也会被程序砍掉，修完前几条后下一次复核又冒出新 major——退化成
 * 「修一个→复核一次」的串行循环。一章的硬伤通常远少于 30 条，放宽后不再丢弃模型
 * 已经证实的问题；仍保留上界，避免异常输出撑爆修复提示词与调用预算。
 */
export const REVIEW_FINDINGS_MAX = 30
/** 语义复核 major 参与阻断修复的条数上限：与 findings 上限同源，不再单独截断。 */
export const REVIEW_MAJOR_MAX_BLOCKING = REVIEW_FINDINGS_MAX
/**
 * AI_REVIEW 单次调用的输出 token 预算：一次列全 30 条 findings 仍要留出余量，
 * 旧的 1800 会在问题较多时把 JSON 截断成 unparsed，等于整次复核作废。
 */
export const REVIEW_MAX_TOKENS = 4096
/** 修复提示词携带的上下文上限（字符）：为后续事实块注入留出接口，同时不让修稿提示词无界膨胀。 */
export const REPAIR_CONTEXT_MAX_CHARS = 6000
/**
 * 编辑扫描 / 叙事候选接入后的"观察级"码：先 minor 观察误报率，
 * 不注册进 ADVISORY_FIXABLE_CODES（不自动触发付费修复），也不进 auto_fix.remaining_codes
 * （那份字段表示"可自动修复建议项"的残留，不是全部 minor）。
 */
export const OBSERVATION_ADVISORY_CODES = Object.freeze(['EDITING_SCAN_ADVISORY', 'NARRATIVE_SCAN_ADVISORY'])
/** 观察级问题单章上限（防止长章刷出几十条 minor 把提交明细撑爆）。 */
const MAX_OBSERVATION_ISSUES = 8

/**
 * P2-1 判据单源化：OCB 复核能力 → 错误码总表（deterministic / semantic 两档）。
 *
 * 这张表是 engine 侧「能力 → 码 / 级别 / 是否阻断 / 是否可自动修 / 是否观察级」的唯一映射：
 *   · lint（ocb-text-lint）：META_NARRATION / SELF_CONTRADICTION → minor 建议级、可自动修；
 *   · scanEditing（场景逻辑/叙述距离，确定性规则）→ EDITING_SCAN_ADVISORY 观察级（不进付费修复）；
 *   · narrative-scan（叙事候选信号，需语义核对）→ NARRATIVE_SCAN_ADVISORY 观察级；
 *   · ai-flavor SEMANTIC_CHECKS + policy WRITING_RULES 诊断项（语义复核）→
 *     经 AI_REVIEW 逐字校验通过的 major 映射为 SEMANTIC_REVIEW_MAJOR（阻断、可自动修）。
 *
 * 消费方：`scanAdvisoryIssues` 用 scanEditing/narrative-scan 两段做映射（不再硬编码 allowlist）；
 * 测试断言每个码都登记在 FIXABLE_BLOCKING_CODES / ADVISORY_FIXABLE_CODES / OBSERVATION_ADVISORY_CODES
 * 之一，未知码（未登记映射 / 未登记码）不得被当成可修或可过。
 */
const SCAN_EDITING_CAPABILITIES = [
  // OCB 复核当前启用的确定性扫描能力（scene-logic / narrative-distance）。
  { id: 'scan:scene-logic:object-placement-conflict', ability: 'scene-logic', ruleId: 'deterministic:object-placement-conflict', abilityEnabled: true },
  { id: 'scan:scene-logic:detail-recall', ability: 'scene-logic', ruleId: 'deterministic:detail-recall', abilityEnabled: true },
  { id: 'scan:narrative-distance:narrator-distance', ability: 'narrative-distance', ruleId: 'deterministic:narrator-distance', abilityEnabled: true },
  // style-density 的叙述者痕迹（过程交代/叙述者越界）：能力→码登记在表里，但 OCB 扫描未启用该能力
  // （abilityEnabled:false），避免把整包 AI 味扫描结果都倒进 OCB 观察项。
  { id: 'scan:style-density:process-explanation', ability: 'style-density', ruleId: 'deterministic:process-explanation', abilityEnabled: false },
  { id: 'scan:style-density:narrator-intrusion', ability: 'style-density', ruleId: 'deterministic:narrator-intrusion', abilityEnabled: false },
].map((row) => Object.freeze({
  ...row, source: 'scanEditing', tier: 'deterministic',
  code: 'EDITING_SCAN_ADVISORY', severity: 'minor', blocking: false, autoFixable: false, observation: true,
}))

const NARRATIVE_SCAN_CAPABILITIES = NARRATIVE_DIAGNOSTICS.map((diagnostic) => Object.freeze({
  id: `narrative:${diagnostic}`, source: 'narrative-scan', tier: 'semantic', diagnostic,
  code: 'NARRATIVE_SCAN_ADVISORY', severity: 'minor', blocking: false, autoFixable: false, observation: true,
  requiresSemanticCheck: true,
}))

const SEMANTIC_CHECK_CAPABILITIES = SEMANTIC_CHECKS.map((check) => Object.freeze({
  id: `semantic_check:${check.id}`, source: 'ai-flavor:SEMANTIC_CHECKS', tier: 'semantic',
  checkId: check.id, policy_rule_id: check.policy_rule_id,
  code: SEMANTIC_REVIEW_MAJOR, severity: 'major', blocking: true, autoFixable: true, observation: false,
  requiresVerbatimQuote: true,
}))

const POLICY_DIAGNOSTIC_CAPABILITIES = WRITING_RULES
  .filter((rule) => rule && rule.type === 'diagnostic' && rule.id)
  .map((rule) => Object.freeze({
    id: `policy:${rule.id}`, source: 'policy.mjs:WRITING_RULES', tier: 'semantic',
    policy_rule_id: String(rule.id),
    code: SEMANTIC_REVIEW_MAJOR, severity: 'major', blocking: true, autoFixable: true, observation: false,
    requiresVerbatimQuote: true,
  }))

const TEXT_LINT_CAPABILITIES = [
  { id: 'lint:meta-narration', rule: 'META_NARRATION', code: 'META_NARRATION' },
  { id: 'lint:self-contradiction', rule: 'SELF_CONTRADICTION', code: 'SELF_CONTRADICTION' },
].map((row) => Object.freeze({
  ...row, source: 'ocb-text-lint', tier: 'deterministic',
  severity: 'minor', blocking: false, autoFixable: true, observation: false,
}))

export const OCB_REVIEW_CAPABILITY_MAP = Object.freeze([
  ...TEXT_LINT_CAPABILITIES,
  ...SCAN_EDITING_CAPABILITIES,
  ...NARRATIVE_SCAN_CAPABILITIES,
  ...SEMANTIC_CHECK_CAPABILITIES,
  ...POLICY_DIAGNOSTIC_CAPABILITIES,
])

/** OCB scanEditing 复核启用的能力（由映射表派生，不在调用点另写一份能力清单）。 */
export const OCB_SCAN_ABILITIES = Object.freeze([
  ...new Set(SCAN_EDITING_CAPABILITIES.filter((e) => e.abilityEnabled === true).map((e) => e.ability)),
])
const SCAN_CAPABILITY_BY_RULE = new Map(
  SCAN_EDITING_CAPABILITIES.filter((e) => e.abilityEnabled === true).map((e) => [e.ruleId, e]),
)
const NARRATIVE_CAPABILITY_BY_DIAG = new Map(NARRATIVE_SCAN_CAPABILITIES.map((e) => [e.diagnostic, e]))

/** 查询确定性扫描规则的能力映射；未登记/未启用的 rule_id 返回 null（调用方不得把它当作已知码）。 */
export function ocbCapabilityForScanRule(ruleId) {
  return SCAN_CAPABILITY_BY_RULE.get(String(ruleId || '')) || null
}

/** 查询叙事候选诊断的能力映射；未登记诊断返回 null（调用方不得静默丢弃或当作阻断）。 */
export function ocbCapabilityForNarrativeDiagnostic(diagnostic) {
  return NARRATIVE_CAPABILITY_BY_DIAG.get(String(diagnostic || '')) || null
}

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

/** 把账本值/提示片段压成一行短文本（用于修复提示词与冲突描述，避免长 JSON 撑爆提示词）。 */
function shortOutline(value, max = 80) {
  let text = ''
  if (typeof value === 'string') text = value
  else {
    try { text = JSON.stringify(value) } catch { text = String(value) }
  }
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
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
 * @returns {{events:Array, memory:string, canon_changes:Array, empty:boolean, extra_fields:string[], kind_fixes:Array<{index:number,kind:string}>}} `empty=true` 仅表示"合法的空结果"；
 *   `extra_fields` 是被剥离的顶层未声明键（正常为 `[]`），调用方必须落账本，不得静默丢弃。
 *   `kind_fixes` 是 kind 不在 PROPOSAL_KINDS 内、被归一为 `event` 的条目 `{index,kind}`（正常为 `[]`），
 *   调用方同样必须落账本，不得静默丢弃。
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
  // item 级校验：旧写法只校验 events 是数组，于是 `{events:[{}]}` / 空 summary
  // 都能通过，随后 proposeEvents 用 `continue` 把它们静默丢掉——"模型说了 API 返回 500"
  // 最后在账本上变成"没有新状态"，正是 P0-2 要消除的静默漂移。
  // kind 是分类标签而不是事实内容：2026-12-23 实测 deepseek-flash 把第 4 条写成
  // `"kind":"foreach"`，整本书因此 BLOCKED。宿主 ocbAutopilotProposeEvents 本来就对未知 kind
  // 兜底为 `event`，这里归一为 `event` 并返回 kind_fixes 由引擎非静默留痕（决策+警告事件）。
  const normalizedEvents = []
  const kindFixes = []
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
    let item = e
    if (e.kind !== undefined && e.kind !== null && !PROPOSAL_KINDS.has(String(e.kind))) {
      kindFixes.push({ index, kind: String(e.kind).slice(0, 40) })
      item = { ...e, kind: 'event' }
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
    normalizedEvents.push(item)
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
  return { events: normalizedEvents, memory: memory.trim(), canon_changes: canonChanges, empty: normalizedEvents.length === 0 && !memory.trim() && canonChanges.length === 0, extra_fields: extra, kind_fixes: kindFixes }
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
    if (n >= TIC_BLOCK_COUNT) issues.push({ code: 'TIC_OVERUSE', severity: 'major', tier: 'style', message: `惯性词「${key}」本章 ${n} 次（建议 ≤${TIC_TARGET_COUNT} 次）：换动作/换句式，别把它当标点` })
    else if (n >= TIC_ADVISORY_COUNT) issues.push({ code: 'TIC_OVERUSE', severity: 'minor', tier: 'style', message: `惯性词「${key}」本章 ${n} 次（建议 ≤${TIC_TARGET_COUNT} 次）` })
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
  const target = Math.max(COMMIT_MIN_CHARS, Number(targetWords) || 2000)
  if (chars < COMMIT_MIN_CHARS) issues.push({ code: 'TOO_SHORT_TO_COMMIT', severity: 'critical', message: `正文只有 ${chars} 字，低于可提交下限 ${COMMIT_MIN_CHARS} 字` })
  else {
    const ratio = chars / target
    if (ratio < SHORT_RATIO) issues.push({ code: 'SHORT_OF_TARGET', severity: 'major', message: `正文 ${chars} 字，只有目标 ${target} 字的 ${Math.round(ratio * 100)}%（下限 ${Math.round(SHORT_RATIO * 100)}%）` })
    if (ratio > OVERSHOOT_RATIO) issues.push({ code: 'OVERSHOOTS_TARGET', severity: 'minor', message: `正文 ${chars} 字，超过目标 ${target} 字的 ${Math.round(ratio * 100)}%（上限 ${Math.round(OVERSHOOT_RATIO * 100)}%）` })
  }
  // 段落边界：模型原始输出用空行；从章节 HTML 恢复时是单个换行（htmlToPlain 口径），
  // 所以两种都算段落边界——否则"恢复后重新过门禁"会把正常正文误判成单段。
  const paragraphs = plain.split(/\n+/).filter((p) => p.trim()).length
  if (chars >= COMMIT_MIN_CHARS && paragraphs < MIN_PARAGRAPHS) issues.push({ code: 'TOO_FEW_PARAGRAPHS', severity: 'major', message: `正文只有 ${paragraphs} 段，无法确认场景/段落结构` })
  // 对话过载：50 章实测均值 56%、中段 76–78%，叙述退化成舞台提示，信息密度塌陷。
  // 2026-11-23 R1 第 11 章反例：实测 65.1% 被判 major、两次定向修复仍停在 65% 附近 → 整轮 BLOCKED。
  // 对话密集首先是风格问题，不是"写错了"，用 0.65 的硬线卡死会把可发布的章节挡在门外；
  // 因此硬线放到 72%（真的塌成剧本才拦），58% 以上只提示。
  if (chars >= 600 && paragraphs >= 3) {
    const dialogParas = plain.split(/\n+/).filter((p) => /[「“"]/.test(p)).length
    const dialogRatio = dialogParas / paragraphs
    const pct = (dialogRatio * 100).toFixed(1)
    if (dialogRatio > DIALOGUE_BLOCK_RATIO) issues.push({ code: 'DIALOGUE_OVERLOAD', severity: 'major', tier: 'style', message: `对话段落占比 ${pct}%（上限 ${Math.round(DIALOGUE_BLOCK_RATIO * 100)}%）：叙述退化成舞台提示，需要补动作结果/环境变化/设定信息等非对话推进` })
    else if (dialogRatio > DIALOGUE_ADVISORY_RATIO) issues.push({ code: 'DIALOGUE_HEAVY', severity: 'minor', tier: 'style', message: `对话段落占比 ${pct}%（建议 ≤${Math.round(DIALOGUE_ADVISORY_RATIO * 100)}%）` })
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
  // P0-2 机械可检出的语义瑕疵（共享 lint 模块，排除引号内对白与书名语境）：
  // 只产出 minor，进建议修复；误报的代价由"建议级 + 可回滚"兜底，不直接阻断。
  for (const lintIssue of evaluateOcbTextLint(plain)) issues.push(lintIssue)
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
  // P0-2：元叙述与自相矛盾修饰可以靠定向改写消除（共享 lint 判据 + 修复提示词有对应指令），
  // 与其它 minor 一样只在阻断清零后走一次建议修复，误报也不会阻断提交。
  'META_NARRATION', 'SELF_CONTRADICTION',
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
  // P0-2（C3 方案 B）：AI_REVIEW 前移后，逐字引文校验通过的 major 语义发现走同一条阻断修复循环。
  // 不登记会掉进 unfixable 直接 QUALITY_GATE_FAILED，等于把"能定向改的语义硬伤"当系统错误。
  SEMANTIC_REVIEW_MAJOR,
  // P0-1（Phase 2）：事实账本确定性冲突是 correctness 类阻断（不带 tier:'style'，不能靠风格例外提交），
  // 但可以按"事实块 + 冲突引文"做定向修复；未登记会掉进 unfixable 直接停，白白阻断可修的误写。
  FACT_LEDGER_CONFLICT_CODE,
])

/**
 * 门禁问题三分（阻断修复循环与建议修复共用同一套判定）：
 *   · blocking  —— major/critical，必须修；
 *   · advisory  —— minor 且属于可自动修的建议码，阻断清零后做一次建议修复；
 *   · unfixable —— blocking 中不属于可修集合的项，改写正文修不了，直接停。
 */
/**
 * 码表处置查询（P2-1）：任何错误码只可能落在三类已登记集合之一（阻断可修 / 建议可修 / 观察级）。
 * 未知码返回 `{registered:false, scope:'unregistered', blocking:null, autoFixable:false, observation:false}`——
 * 调用方不得把未知码当作可自动修或直接放过（阻断门禁里未知 minor 会被 unregisteredMinorIssueCodes 拦下）。
 */
export function ocbIssueDisposition(code) {
  const c = String(code || '')
  if (FIXABLE_BLOCKING_CODES.includes(c)) {
    return { registered: true, scope: 'blocking-fixable', blocking: true, autoFixable: true, observation: false }
  }
  if (ADVISORY_FIXABLE_CODES.includes(c)) {
    return { registered: true, scope: 'advisory-fixable', blocking: false, autoFixable: true, observation: false }
  }
  if (OBSERVATION_ADVISORY_CODES.includes(c)) {
    return { registered: true, scope: 'observation', blocking: false, autoFixable: false, observation: true }
  }
  return { registered: false, scope: 'unregistered', blocking: null, autoFixable: false, observation: false }
}

/**
 * 找出"未登记"的 minor 码：既不在 ADVISORY_FIXABLE_CODES 也不在 OBSERVATION_ADVISORY_CODES。
 * 门禁据此 fail-closed 抛 UNREGISTERED_QUALITY_CODE——新加一个 minor 码却忘了登记时，
 * 不允许它被静默忽略成"通过"。阻断码（major/critical）不在此列：未知阻断码走 unfixable 直接停。
 */
export function unregisteredMinorIssueCodes(issues) {
  const list = Array.isArray(issues) ? issues.filter((i) => i && typeof i === 'object') : []
  const codes = list
    .filter((i) => i.severity === 'minor')
    .map((i) => String(i.code || ''))
    .filter((c) => c && !ADVISORY_FIXABLE_CODES.includes(c) && !OBSERVATION_ADVISORY_CODES.includes(c))
  return [...new Set(codes)]
}

export function classifyGateIssues(issues) {
  const list = Array.isArray(issues) ? issues.filter((i) => i && typeof i === 'object') : []
  const blocking = list.filter((i) => i.severity === 'major' || i.severity === 'critical')
  const advisory = list.filter((i) => i.severity === 'minor' && ADVISORY_FIXABLE_CODES.includes(String(i.code || '')))
  const unfixable = blocking.filter((i) => !FIXABLE_BLOCKING_CODES.includes(String(i.code || '')))
  // P2-1：观察级（已登记但只观察）与未登记 minor 单列，调用方不得把两者混成"可修"或"通过"。
  const observation = list.filter((i) => i.severity === 'minor' && OBSERVATION_ADVISORY_CODES.includes(String(i.code || '')))
  const unregistered = list.filter((i) => i.severity === 'minor'
    && !ADVISORY_FIXABLE_CODES.includes(String(i.code || ''))
    && !OBSERVATION_ADVISORY_CODES.includes(String(i.code || '')))
  return { blocking, advisory, unfixable, observation, unregistered }
}

/**
 * P0-2/P2-1：把既有确定性扫描器（scanEditing / narrative-scan）的产物映射为**观察级** minor。
 *
 * 映射来源是 `OCB_REVIEW_CAPABILITY_MAP`（单一码表）：
 *   · scanEditing：abilities 由映射表派生（OCB_SCAN_ABILITIES），rule_id → 码/级别查表；
 *     未登记/未启用的 rule_id 返回 null，不进入 OCB 观察项（也不冒充阻断或通过）。
 *   · narrative-scan：diagnostic → 码/级别查表；未登记诊断仍记录为观察级并标 unmapped:true
 *     （不是阻断、也不会被静默丢掉）。
 * 观察级码不注册进 ADVISORY_FIXABLE_CODES（不触发付费建议修复），也不进 auto_fix.remaining_codes。
 */
export function scanAdvisoryIssues(text, { genre = 'general' } = {}) {
  const src = String(text || '')
  if (!src.trim()) return []
  const issues = []
  const seen = new Set()
  const push = (issue) => {
    if (!issue) return
    const key = `${issue.code}|${issue.rule_id || issue.diagnostic || ''}|${issue.message || ''}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(issue)
  }
  try {
    const scan = scanEditing(src, {
      abilities: [...OCB_SCAN_ABILITIES], genre: String(genre || 'general'), task: 'review',
    })
    for (const f of (Array.isArray(scan?.findings) ? scan.findings : [])) {
      const cap = ocbCapabilityForScanRule(f?.rule_id)
      if (!cap) continue
      push({
        code: cap.code,
        severity: cap.severity,
        message: `编辑扫描（${String(f.rule_id || '')}）：${String(f.message || '').slice(0, 200)}`,
        rule_id: String(f.rule_id || ''),
        paragraph: Number.isFinite(f?.paragraph) ? f.paragraph : null,
        capability_id: cap.id,
        source: 'scanEditing',
      })
      if (issues.length >= MAX_OBSERVATION_ISSUES) break
    }
  } catch { /* 扫描器异常不得阻断门禁：本次没有观察项 */ }
  try {
    if (issues.length < MAX_OBSERVATION_ISSUES) {
      const narrative = narrativeCandidateSignals(src, { genre: String(genre || 'general') })
      for (const c of (Array.isArray(narrative?.candidates) ? narrative.candidates : [])) {
        const diagnostic = String(c?.diagnostic || '')
        const cap = ocbCapabilityForNarrativeDiagnostic(diagnostic)
        push({
          code: cap ? cap.code : 'NARRATIVE_SCAN_ADVISORY',
          severity: cap ? cap.severity : 'minor',
          message: `叙事候选（${diagnostic}${cap ? '' : '；未登记映射'}）：${String(c?.evidence || c?.quote || '').slice(0, 200)}`,
          diagnostic,
          quote: String(c?.quote || '').slice(0, 80),
          requires_semantic_check: true,
          ...(cap ? { capability_id: cap.id } : { unmapped: true }),
          source: 'narrative-scan',
        })
        if (issues.length >= MAX_OBSERVATION_ISSUES) break
      }
    }
  } catch { /* 同上 */ }
  return issues.slice(0, MAX_OBSERVATION_ISSUES)
}

/**
 * 送去修复提示词的 issues：剔除观察级码（扫描器/叙事候选）。
 * 为什么：观察项不属于本次修复目标；带进修复提示词会改变既有 DSH 指纹/预算估算，
 * 也会让修复模型对着未确认的观察线索改文。它们仍留在 QUALITY_CHECK 明细里供观察。
 */
function repairIssueList(issues) {
  return (Array.isArray(issues) ? issues : [])
    .filter((i) => i && typeof i === 'object' && !OBSERVATION_ADVISORY_CODES.includes(String(i.code || '')))
}

/**
 * P0-2：从 AI_REVIEW findings 里挑出「逐字校验通过、且 severity=major」的发现。
 *
 * 逐字校验是硬门槛：引文（trim 后）必须逐字存在于正文且长度 ≥ REVIEW_QUOTE_MIN_CHARS；
 * 编造引文/过短引文的 major 不参与阻断（避免模型幻觉卡死正文），minor 意见只落 review 不阻断。
 * 同一引文+问题只算一条；上限与 findings 解析同源（REVIEW_MAJOR_MAX_BLOCKING = REVIEW_FINDINGS_MAX）。
 */
export function promoteVerifiedFactualReviewFindings(text, findings) {
  const src = String(text || '')
  return (Array.isArray(findings) ? findings : []).map((f) => {
    if (!f || typeof f !== 'object') return f
    const wasPromoted = f.fact_conflict_promoted === true
    // 模型自己判的 major 原样尊重；只有本函数曾把 minor 升上来的条目需要按新规则重算。
    if (String(f.severity || '') === 'major' && !wasPromoted) return f
    const verified = f.verified !== false && String(f.quote || '').trim().length >= REVIEW_QUOTE_MIN_CHARS
      && src.includes(String(f.quote || '').trim())
    const blob = `${f.issue || ''} ${f.impact || ''}`
    const shouldPromote = verified && !REVIEW_STYLE_ONLY_RE.test(blob) && REVIEW_HARD_FACT_RE.test(blob)
    const original = String(f.severity_original || 'minor')
    if (shouldPromote) {
      return { ...f, severity: 'major', severity_original: original, fact_conflict_promoted: true }
    }
    if (wasPromoted) {
      const { fact_conflict_promoted: _drop, ...rest } = f
      return { ...rest, severity: ['minor', 'major'].includes(original) ? original : 'minor', severity_original: original, fact_conflict_demoted: true }
    }
    return f
  })
}

/**
 * AI_REVIEW 输出解析（findings 归一化 + 逐字校验），提示词、阻断汇总与复裁定论共用 REVIEW_FINDINGS_MAX。
 *
 * 逐字校验在**原始引文**上做（截短展示前）：引文不逐字命中的 major 不得成为阻断依据；
 * 旧实现在这里 slice(0, 5)，把模型已经列出的第 6 条起直接丢掉，是串行复核循环的来源之一。
 */
export function parseReviewFindings(text, parsed, { max = REVIEW_FINDINGS_MAX } = {}) {
  const src = String(text || '')
  const cap = Math.max(1, Number(max) || REVIEW_FINDINGS_MAX)
  const raw = Array.isArray(parsed?.findings) ? parsed.findings : []
  const knownRuleIds = new Set(reviewPolicyChecklist().map((c) => String(c.id)))
  return raw.slice(0, cap).map((f) => {
    const rawQuote = String(f?.quote || '').trim()
    const verified = rawQuote.length >= REVIEW_QUOTE_MIN_CHARS && src.includes(rawQuote)
    // 结构化判定：rule_id 只认统一复核清单里已知的 id（未知/缺失置空，不因此阻断）；
    // span 由程序按未截断的 quote 在正文里 indexOf 算出（UTF-16 偏移，end 不含），不采信模型自报。
    const rawRule = String(f?.ruleId ?? f?.rule_id ?? '').trim()
    const ruleId = knownRuleIds.has(rawRule) ? rawRule : ''
    const at = rawQuote ? src.indexOf(rawQuote) : -1
    const span = at >= 0 ? { start: at, end: at + rawQuote.length } : null
    return {
      quote: rawQuote.slice(0, 60),
      issue: String(f?.issue || '').slice(0, 160),
      impact: String(f?.impact || '').slice(0, 160),
      severity: ['minor', 'major'].includes(f?.severity) ? f.severity : 'minor',
      verified,
      rule_id: ruleId,
      span,
    }
  })
}

export function verifiedSemanticMajorFindings(text, findings, { max = REVIEW_MAJOR_MAX_BLOCKING } = {}) {
  const src = String(text || '')
  const out = []
  const seen = new Set()
  for (const f of (Array.isArray(findings) ? findings : [])) {
    if (!f || typeof f !== 'object') continue
    if (String(f.severity || '') !== 'major') continue
    // 调用方在截断前对原始引文做过逐字校验时，以该结论为准（verified:false 不得靠截断后的前缀"复活"）。
    if (f.verified === false) continue
    const quote = String(f.quote || '').trim()
    if (quote.length < REVIEW_QUOTE_MIN_CHARS) continue
    if (!src.includes(quote)) continue
    const key = `${quote}|${String(f.issue || '')}`
    if (seen.has(key)) continue
    seen.add(key)
    const ruleId = String(f.rule_id ?? f.ruleId ?? '').trim()
    const rawSpan = f.span && typeof f.span === 'object' ? f.span : null
    const span = rawSpan && Number.isFinite(Number(rawSpan.start)) && Number.isFinite(Number(rawSpan.end))
      && Number(rawSpan.start) >= 0 && Number(rawSpan.end) >= Number(rawSpan.start)
      ? { start: Number(rawSpan.start), end: Number(rawSpan.end) } : null
    out.push({
      quote, issue: String(f.issue || '').slice(0, 160), impact: String(f.impact || '').slice(0, 160),
      rule_id: ruleId, span,
    })
    if (out.length >= Math.max(1, Number(max) || REVIEW_MAJOR_MAX_BLOCKING)) break
  }
  return out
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
 * P0-2 蓝图回看校验阈值：上一章已完成动作与本章 beats/must_include 的 token 覆盖率。
 * 与越界判定同口径（0.6 / 至少 4 个 token），避免共享物件或短词（如「车票」）被误判成重演。
 */
export const BLUEPRINT_REPLAY_COVERAGE = 0.6
export const BLUEPRINT_REPLAY_MIN_TOKENS = 4
/** 单次最多回报几条重演线索（提示词纠正块够用即可，不堆砌）。 */
const BLUEPRINT_REPLAY_MAX_HITS = 3

/** 上一章"已完成动作"的来源：上一章蓝图的 beats 与 must_include（都是上一章规划/已发生的内容）。 */
function prevActionTextsOf(prev) {
  if (!prev || typeof prev !== 'object') return []
  const out = []
  for (const field of ['beats', 'must_include']) {
    const list = Array.isArray(prev[field]) ? prev[field] : []
    for (const raw of list) {
      const text = String(raw ?? '').trim()
      if (text) out.push(text)
    }
  }
  return out
}

/**
 * 回看上一章：本章 beats/must_include 是否把上一章已完成的动作又列了一遍。
 * 复用 scopeTokens（CJK 二元组 + ASCII 词）做覆盖率；太短的动作（<4 token）不可度量、跳过。
 */
function findPrevActionReplays({ prev, currentText }) {
  const actions = prevActionTextsOf(prev)
  const currentTokens = scopeTokens(currentText)
  if (!actions.length || !currentTokens.size) return []
  const seen = new Set()
  const replays = []
  for (const action of actions) {
    const tokens = scopeTokens(action)
    if (tokens.size < BLUEPRINT_REPLAY_MIN_TOKENS) continue
    let matched = 0
    for (const token of tokens) if (currentTokens.has(token)) matched += 1
    const coverage = matched / tokens.size
    if (coverage < BLUEPRINT_REPLAY_COVERAGE) continue
    const key = action.slice(0, 80)
    if (seen.has(key)) continue
    seen.add(key)
    replays.push({ action: key, coverage: Math.round(coverage * 1000) / 1000 })
    if (replays.length >= BLUEPRINT_REPLAY_MAX_HITS) break
  }
  return replays
}

/**
 * P4/P0-2：蓝图越界与回看校验（纯函数，可离线断言；不调用模型、不读库）。
 *
 * 判据：
 *   ① 蓝图数量/状态措辞自相矛盾（如「半枚完整」）→ `BLUEPRINT_CONTRADICTION`（**无 goal 也查**）；
 *   ② 本章 beats/must_include 重列上一章已完成动作 → `REPLAYS_PREV_ACTION`（**无 goal 也查**）；
 *   ③ 本章有目标时：节拍数 > `BLUEPRINT_BEATS_MAX` → `BEATS_OVER_BUDGET`；
 *   ④ 本章有目标时：后续 ≤3 章里有目标的章，其目标被本章蓝图覆盖率 ≥0.6
 *      → `OUT_OF_SCOPE`，结果里附命中章号与目标片段。
 *
 * 为什么 no-goal 不再整段 skipped：本 run 第 3–10 章 goal 全空，旧写法让越界/回看全部失效，
 * 第 4 章蓝图才会把第 3 章已完成动作重列成章首节拍。没有 goal 只跳过依赖目标的 ③④，
 * ①② 仍要判；只有蓝图与目标都为空时才 `skipped:true`（零内容可判）。
 *
 * @param {{blueprint?:object, plan?:object|Array, planned?:object, prev?:object}} o
 *   plan = `run.plan`（`{chapters:[...]}`）或章条数组；planned = 本章执行队列里的那一条；
 *   prev = 上一章事实块（`{beats, must_include, ...}`），缺省时跳过回看（旧调用兼容）。
 * @returns {{ok:boolean, skipped:boolean, codes:string[], violations:Array, hits:Array, replays?:Array, contradictions?:Array, reason?:string}}
 */
export function permittedPlotlineChanges(changes,stage) {
  return Array.isArray(changes) && changes.every(c=>String(c?.target || '').trim().toLowerCase()!=='plotline' ||
    (stage>0 && c.op==='update' && plotlineNumber(c.id)===Number(stage) && !c.name && !c.lookup &&
      typeof c.data?.summary==='string' && c.data.summary.trim() && Object.keys(c.data).length===1))
}

// 数组、布尔值、空串等不能通过 Number() 强转成剧情线主键，也不能被视为漏填。
function plotlineNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^[0-9]+$/.test(value.trim()))) return 0
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function stageFailureText(scope) {
  return scope.violations.find(v=>v.code==='OUTLINE_STAGE_MISMATCH')?.message || ''
}

export function validateBlueprintScope({ blueprint = null, plan = null, planned = null, prev = null } = {}) {
  const list = planChaptersOf(plan)
  const goal = scopeGoalOf(list, planned)
  const violations = []
  const beats = Array.isArray(blueprint?.beats)
    ? blueprint.beats.map((b) => String(b ?? '').trim()).filter(Boolean)
    : []
  const mustInclude = Array.isArray(blueprint?.must_include)
    ? blueprint.must_include.map((b) => String(b ?? '').trim()).filter(Boolean)
    : []
  const blueprintText = blueprintScopeText(blueprint)
  const hasBlueprintContent = Boolean(blueprintText.trim())
  if (plan?.outline_mode) {
    const expected = list.find(c=>Number(c.chapter_id)===Number(planned?.chapter_id)) || list.find(c=>c.index===planned?.index)
    const stage = plotlineNumber(expected?.plotline_id)
    const tokens = scopeTokens([blueprint?.goal,...beats].join(' '))
    const own = scopeTokens(goal)
    // 只比较其它阶段独有的目标片段，公共角色名和重用场景不能单独定罪。
    const foreign = list.find(c=>{
      if (!c.plotline_id || Number(c.plotline_id)===stage || !c.goal) return false
      const unique = [...scopeTokens(c.goal)].filter(t=>!own.has(t))
      return unique.length>=BLUEPRINT_SCOPE_MIN_TOKENS && unique.filter(t=>tokens.has(t)).length/unique.length>=0.8
    })
    // 保留统一阻断码，向作者和纠正轮分别说明实际原因。只记编号，不把未来目标原文回灌给模型。
    const issues = []
    const actual = plotlineNumber(blueprint?.plotline_id)
    if (!stage || Number(planned?.plotline_id)!==stage ||
        (planned?.chapter_id && expected?.chapter_id && Number(planned.chapter_id)!==Number(expected.chapter_id))) {
      issues.push('章节与确认计划的挂靠不一致，请重新检测章节编排')
    } else if (actual!==stage) {
      const received = actual ? '返回了 #'+actual : Object.hasOwn(blueprint || {},'plotline_id') ? '返回了无效编号' : '未返回编号'
      issues.push(`蓝图应使用剧情线 #${stage}，模型${received}`)
    }
    if (!String(blueprint?.goal || '').trim()) issues.push('模型没有返回本章目标（goal）')
    if (foreign) issues.push(`蓝图与其他阶段第 ${foreign.index} 章的目标高度重合，请核对两章各自要完成的动作`)
    if (!permittedPlotlineChanges(blueprint?.canon_changes ?? [],stage))
      issues.push(`模型试图越权修改剧情线，只允许更新 #${stage} 的摘要`)
    if (issues.length) violations.push({code:'OUTLINE_STAGE_MISMATCH',message:issues.join('。'),
      expected_plotline_id:stage || null, actual_plotline_id:actual || null,
      ...(foreign ? {overlap_chapter:foreign.index} : {})})
  }

  // ① 蓝图自身数量/状态措辞矛盾：蓝图写错会被正文原样照抄（第 4 章「只有半枚完整」）。
  const contradictions = findSelfContradiction(blueprintText).map((h) => ({ term: h.term, quote: h.quote }))
  if (contradictions.length) {
    violations.push({
      code: 'BLUEPRINT_CONTRADICTION',
      message: `蓝图数量/状态措辞自相矛盾：${contradictions.map((c) => `「${c.term}」`).join('、')}`,
      contradictions,
    })
  }

  // ② 回看上一章：beats/must_include 只该规划本章新发生的动作，不得重列上一章已完成的动作。
  const replayCurrent = [...beats, ...mustInclude].join('\n')
  const replays = replayCurrent.trim() ? findPrevActionReplays({ prev, currentText: replayCurrent }) : []
  if (replays.length) {
    violations.push({
      code: 'REPLAYS_PREV_ACTION',
      message: `蓝图重列了上一章已完成的动作/情节：${replays.map((r) => `「${r.action}」`).join('、')}`,
      replays,
    })
  }

  // ③④ 依赖本章目标的判据保持原行为（无 goal 旧计划不收紧 beats 3–6、不判后续章越界）。
  const hits = []
  if (goal) {
    if (beats.length > BLUEPRINT_BEATS_MAX) {
      violations.push({
        code: 'BEATS_OVER_BUDGET',
        message: `蓝图规划了 ${beats.length} 个节拍，超过单章上限 ${BLUEPRINT_BEATS_MAX}`,
        beats: beats.length, max: BLUEPRINT_BEATS_MAX,
      })
    }
    const blueprintTokens = scopeTokens(blueprintText)
    // 阶段内常共用任务和人物。只用后续章新增的细节判定提前实现，避免本章照写自己的目标就越界。
    const shared = plan?.outline_mode ? scopeTokens(goal) : null
    for (const later of subsequentGoalsOf(list, planned)) {
      const goalTokens = scopeTokens(later.goal)
      if (shared) for (const token of shared) goalTokens.delete(token)
      // 太短的目标不可度量：两三个字的目标随便一句正文都能"覆盖"，会把正常章节判成越界。
      if (goalTokens.size < BLUEPRINT_SCOPE_MIN_TOKENS) continue
      let matched = 0
      for (const token of goalTokens) if (blueprintTokens.has(token)) matched += 1
      const coverage = matched / goalTokens.size
      if (coverage >= BLUEPRINT_SCOPE_COVERAGE) {
        hits.push({
          index: later.index,
          coverage: Math.round(coverage * 1000) / 1000,
          goal: plan?.outline_mode ? '后续章节（禁止提前实现）' : later.goal.slice(0, 60),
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
  }
  const skipped = !goal && !hasBlueprintContent
  return {
    ok: violations.length === 0,
    skipped,
    codes: violations.map((v) => v.code),
    violations,
    hits,
    ...(replays.length ? { replays } : {}),
    ...(contradictions.length ? { contradictions } : {}),
    ...(skipped ? { reason: '蓝图与本章目标都为空：没有可校验的内容' } : {}),
  }
}

/**
 * 越界/回看重生用的附加块（只拼在**第二次**蓝图提示词后面）。
 * 为什么要把命中的后续章目标原文贴回去：只说"你越界了"模型会再猜一遍同一个错误；
 * 把"这几句属于第 N 章"摊开，它才有可执行的具体约束（与反重演块的写法同源）。
 */
function blueprintScopeCorrectionBlock(scope) {
  const beats = (scope.violations || []).find((v) => v.code === 'BEATS_OVER_BUDGET')
  const hits = Array.isArray(scope.hits) ? scope.hits : []
  const replays = Array.isArray(scope.replays) ? scope.replays : []
  const contradictions = Array.isArray(scope.contradictions) ? scope.contradictions : []
  return [
    '',
    '【越界纠正（上一版蓝图没有通过越界校验）】',
    ...scope.violations.filter(v=>v.code==='OUTLINE_STAGE_MISMATCH').map(v=>
      `${v.message}。请在顶层写 "plotline_id": ${v.expected_plotline_id}，goal 必须明确本章动作。只写当前阶段，移除违规的剧情线变更。`),
    `- beats 最多 ${BLUEPRINT_BEATS_MAX} 条${beats ? `（上一版写了 ${beats.beats} 条）` : ''}：只留本章必须发生的节拍。`,
    ...(hits.length ? [
      '- 下面这些情节属于**后续章节**的目标，本章一个字都不要写：',
      ...hits.map((h) => `  · 第 ${h.index} 章目标：${h.goal}`),
    ] : []),
    ...(replays.length ? [
      '- 下面这些动作**上一章已经完成**，本章不得在 beats/must_include 里重列一遍（要写后果、变化或新动作）：',
      ...replays.map((r) => `  · 上一章已完成：${r.action}`),
    ] : []),
    ...(contradictions.length ? [
      '- 蓝图里的数量/状态措辞必须自洽（上一版含自相矛盾说法）：改掉「半枚完整」这类自相矛盾的修饰后再输出。',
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

/**
 * canon_changes 的字段/定位规范（与 ai/canon/changes.mjs 的 normalizeOneChange 校验同源）。
 * 为什么要逐项写进提示词：原提示词只给 `"data": {}`，模型实测会写 description / known /
 * state(status) / note(status) 等不存在的字段名、对只认 id 的 story_event update 只写 name，
 * 结果整批被校验拒绝、或字段被 store 的 pick*Fields 静默忽略（新增的词条正文为空）。
 */
function canonChangesGuide(stage = 0) {
  return [
    '【canon_changes 字段与定位规则（data 只写下列字段名；未列出的字段会被忽略或导致校验失败）】',
    '- 定位：update/remove/resolve 的顶层 id 只填上下文里明确给出的 #编号（如未闭合伏笔 #2138），不要编造或按位置猜 id；其余用该 target 支持的 name/lookup/data.title 定位。op=add 不要写 id（写了也会被忽略，add 省略 id）。story_event 的 update/remove 只认 id（不能只写 name/lookup）。',
    '- chapter_id 不要写：foreshadow/story_event 入库时系统自动归属当前章；如确需写，必须是数据库章节主键 id（不是“第几章”的序号，模型曾写 chapter_id:6 指向不存在章节而被拒）。',
    '- character：add 用 data.name（或 name）；可写 name/aliases/identity/appearance/personality/background/status/tags/mes_example/system_prompt。',
    '- character_relation：add 需 lookup.from + lookup.to（角色名）和 data.relation（或 description）；可写 relation/description。',
    '- character_knowledge：一律用 op=add，按 lookup.character（角色名）+ data.fact_key 自动匹配已有知识并合并、或新建；可写 fact_key/state（known/unknown/suspected/false_belief）/note/learned_chapter_index。',
    '- world_entry：add 需 data.title（或 name）；正文写 data.content；可写 title/content/keywords/priority/is_pinned/position。',
    '- term：add 需 data.title（或 name）；正文写 data.content；可写 title/content/tags/category_id。',
    stage
      ? `- plotline 仅允许 op=update，id=${stage}，data 只能含非空 summary。不得传 name 或 lookup，不得增删或重排剧情线。无必要时省略该项。`
      : '- plotline：add 需 data.title（或 name）；内容写 data.summary；update/remove 用 name 或 data.title 定位（上下文只给剧情线标题，不写 id）；可写 title/kind（main/side）/summary/position。',
    '- foreshadow：add 需 data.summary（或 name）；update/remove/resolve 可用 id 或 name/summary；可写 summary/payload/foreshadow_status（open/resolved/dropped）/resolves_event_id（不要写 chapter_id）。',
    '- story_event：add 需 data.summary（或 name）；update/remove 必须顶层正整数 id；可写 kind/summary/payload/resolves_event_id（不要写 chapter_id）。',
    '- story_memory：只支持 add/update，用 data.summary 或 data.delta。',
  ].join('\n')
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
  contextText, chapter, run, prev = null, mandatoryBlock = '', factBlock = '',
  narrative = null, genreContract = null, canonFeedback = null, canonEnabled = false,
}) {
  // 新题材/叙事/设定变更模式只在显式启用或提供了新上下文块时生效：
  // 旧调用（无新参数）必须与旧输出**逐字节相同**（sha256 冻结断言守着）。
  const canonActive = canonEnabled === true || hasCanonContext({ narrative, genreContract, canonFeedback })
  // P3.1：本章有目标时才收紧蓝图（节拍 3–4、并插入「本章边界」段）。
  // 没有目标的老计划/非 OCB 调用继续走原来的 3–6 条分支——那条路径的输出必须与收紧前
  // **逐字节相同**（sha256 断言守着），所以这里只做插值，不动任何既有字面量。
  const chapterGoal = String(chapter?.goal || '').trim()
  const stage = run?.plan?.outline_mode ? plotlineNumber(chapter.plotline_id) : 0
  const beatsHint = chapterGoal ? '3-4' : '3-6'
  const beatsConstraint = chapterGoal ? '3–4' : '3–6'
  return [
    '你是长篇小说的结构编辑。只输出**一个** JSON 对象本身（不要解释、不要 Markdown 代码块、不要在 JSON 前后写任何文字）。',
    stage
      ? 'JSON 结构：'+JSON.stringify({plotline_id:stage,goal:'本章目标（一句话）',beats:['起因','推进','转折'],
          must_include:[],hook:'章末钩子',target_words:Number(chapter.target_words) || 2000,...(canonActive ? {canon_changes:[]} : {})})
      : canonActive
      ? `JSON 结构：{"goal": "本章目标（一句话）", "beats": ["${beatsHint} 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字, "canon_changes": [{"op": "add|update|remove|resolve", "target": "character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory", "id": 数字（仅 update/remove/resolve 定位已有实体；add 省略 id）, "name": "名称（按名称查找时填）", "lookup": {}, "data": {}, "reason": "为什么改", "evidence": "正文依据"}]}`
      : `JSON 结构：{"goal": "本章目标（一句话）", "beats": ["${beatsHint} 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字}`,
    `约束：goal 不超过 80 字；beats ${beatsConstraint} 条、每条不超过 60 字；must_include 最多 5 条、每条不超过 40 字；hook 不超过 60 字。保持简短，这是规划不是正文。`,
    '你的输出会被程序直接 JSON.parse：多一个字符（解释/注释/尾随逗号）就会导致整章无法生成。',
    ...(canonActive ? [
      '',
      '【题材内创作权限（自动生效，无需逐项确认）】',
      ...(stage ? [
        '- 遵守题材与当前阶段边界。可选 canon_changes 数组只记录本章必要变更，每项给 op、target、data、reason 和 evidence。没有变更时返回 []。',
      ] : [
        '- 题材边界是唯一硬门槛：不得越过题材边界，也不得修改作品的题材边界本身。',
        '- 题材内 AI 全权：可以新增/修改/删除角色设定与状态、增减角色（删除为归档）、改关系/知识边界/世界规则/词条/剧情线/伏笔（埋下/推进/回收）/事件/长期记忆；需要改设定时写入输出 JSON 的可选 canon_changes 数组（没有就写 []），每项给 reason 与 evidence。',
      ]),
      '- canon_changes 的 id 只用于定位已有实体（update/remove/resolve，必须正整数）；op=add 不要写 id（写了也会被忽略），用 name/lookup/data 描述新实体。',
      canonChangesGuide(stage),
      '- 不得提前写后续章：后续章的转折、揭示、解决都不在本章规划或发生；canon_changes 只记录本章会发生的变更，不得为后续章提前埋设定或改状态。',
      `- 节拍上限不变：beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内；单章结构为 1 个主线推进 + 可选 0–1 个支线触点或日常闲笔、1 次转折、1 个章末钩子。`,
    ] : []),
    // 本章边界属于**硬约束**：放在可裁剪的上下文之前（同 mandatoryBlock 的理由）。
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要实现的）：${chapterGoal.slice(0, 600)}`,
      '- 不得提前实现后续章节的目标：后续章的转折、揭示、解决都不在本章发生。',
      '- 当前阶段摘要界定可写范围，必须推进本章目标。上一章钩子与阶段目标冲突时服从当前阶段。未来阶段标题只用于避免矛盾，禁止提前展开。',
      ...(chapter.must_include ? ['- 必含：'+chapter.must_include] : []),
      ...(chapter.hook ? ['- 章末钩子：'+chapter.hook] : []),
      ...(run?.plan?.outline_mode ? [`- 本章剧情线 ID 为 ${chapter.plotline_id}，蓝图顶层必须返回 plotline_id 数字。禁止新增、删除、改名或重排剧情线，只可用当前 ID 更新 summary。`] : []),
      canonActive
        ? `- 单章结构：1 个主线推进 + 可选 0–1 个支线触点或日常闲笔、1 次转折、1 个章末钩子；beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内。`
        : `- 单章只写 1 个主场景、1 次转折、1 个章末钩子；beats 控制在 ${BLUEPRINT_BEATS_MAX} 条以内。`,
    ] : []),
    // 必达约束放在**被裁剪的上下文之前**：上下文可以按预算截断，硬约束不行。
    // 这一段由 ai/context/mandatory.mjs 生成并按条目校验送达（缺一条就不调用模型）。
    ...(mandatoryBlock ? ['', mandatoryBlock] : []),
    // 事实账本是硬约束（P0-1/Phase 2）：与 mandatoryBlock 同区、在 contextText.slice 之前，不被截断；
    // 空串不追加任何行（旧调用/无账本时提示词逐字节不变）。
    ...(String(factBlock || '').trim() ? ['', String(factBlock).trim()] : []),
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
      `⑥ 本章必须${CHAPTER_BOUNDARY_ENTRY_RULE}：beats/must_include 只写本章新发生的动作，不得重列上一章已完成的动作，也不得把上一章写过的清点原样再写一遍。`,
    ] : []),
    `数量/状态措辞必须自洽：不得写「${SELF_CONTRADICTION_EXAMPLE}」这类自相矛盾的说法；物件数量与状态要和上一章已写明的事实一致。`,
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
  contextText, blueprint, chapter, run, style, mandatoryBlock = '', factBlock = '',
  narrative = null, genreContract = null, canonFeedback = null, canonBlock = '', canonEnabled = false,
  // 约束前置（4.1）：传入统一条款目录子集时启用；不传（null/undefined）时旧提示词逐字节不变。
  constraintList = null,
}) {
  const ticWords = ticWordsOf(style)
  const actionWords = ticWords.filter((w) => w !== '像是')
  const constraintActive = Array.isArray(constraintList) && constraintList.length > 0
  const constraintBlock = constraintActive ? writingConstraintBlock(constraintList) : ''
  const targetWords = Number(chapter?.target_words) || 2000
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
    // 事实账本（P0-1/Phase 2）：与 mandatoryBlock 同区、在 contextText.slice(0,26000) 之前；
    // 空串不追加（旧提示词逐字节不变）。
    ...(String(factBlock || '').trim() ? ['', String(factBlock).trim()] : []),
    ...(canonActive ? canonContextBlocks({ narrative, genreContract, canonFeedback }) : []),
    ...(canonActive && String(canonBlock || '').trim() ? [
      '',
      '【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】',
      String(canonBlock).trim().slice(0, 8000),
    ] : []),
    // 约束前置：写前约束对照放在可裁剪上下文之前，确保不被 contextText 截断。
    ...(constraintBlock ? ['', constraintBlock] : []),
    ...(chapterGoal ? [
      '',
      '【本章边界（必须遵守）】',
      `- 本章目标（本章唯一要写的）：${chapterGoal.slice(0, 600)}`,
      '- 只写本章目标：不得提前实现后续章节的目标，后续章的转折、揭示、解决都不在本章发生。',
      '- 当前阶段摘要界定可写范围，必须推进本章目标。上一章钩子与阶段目标冲突时服从当前阶段。未来阶段标题只用于避免矛盾，禁止提前展开。',
      ...(chapter.must_include ? ['- 必含：'+chapter.must_include] : []),
      ...(chapter.hook ? ['- 章末钩子：'+chapter.hook] : []),
      ...(run?.plan?.outline_mode ? [`- 只写当前阶段的正文，不输出剧情线编号或蓝图字段。禁止改动剧情线结构。`] : []),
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
    // 字数是建议区间，不是"超出即退回"：门禁只在 <0.6 倍时阻断、>1.8 倍只记标记（见 SHORT_RATIO / OVERSHOOT_RATIO）。
    constraintActive
      ? `【本章要求】第 ${chapter.index} 章《${chapter.title || ''}》，目标 ${targetWords} 字：建议控制在 ${Math.round(targetWords * TARGET_MIN_RATIO)}–${Math.round(targetWords * TARGET_MAX_RATIO)} 字；低于 ${Math.round(targetWords * SHORT_RATIO)} 字（${Math.round(SHORT_RATIO * 100)}%）会被判为不合格，超过 ${Math.round(targetWords * OVERSHOOT_RATIO)} 字只记标记（不阻断）。`
      : `【本章要求】第 ${chapter.index} 章《${chapter.title || ''}》，目标 ${chapter.target_words || 2000} 字：请控制在 ${Math.round((chapter.target_words || 2000) * 0.9)}–${Math.round((chapter.target_words || 2000) * 1.15)} 字之间，**不要超过上限**（超出会被质检标记并退回修复）。`,
    ...(rules.length ? ['【文风与红线】', ...rules] : []),
    ...(canonActive ? [
      '【网文手感与创作自由（自动生效，不设配额）】',
      '- 角色口吻优先：可以写日常过场、闲笔、斗嘴、生活细节、情绪缓冲、支线小事件；有功能的“水”允许，不设字数/次数配额；反对的是无功能的复述与注水。',
      '- 玩梗/搞笑/腹黑：以角色口吻与情境自然带出，不解释笑话、不 OOC、符合时代与题材（古代/正剧不乱塞现代网络梗，穿越/现代设定除外）；腹黑靠对话与后果。',
      '- 每章仍要有主推进、变化与章末钩子；主线可交织 0–1 个支线触点或日常闲笔，不强制每章碰支线。',
      '- 自埋伏笔：自然埋 0–2 条、有正文证据、可回收；不强制每章埋，未闭合伏笔不是错误。',
    ] : []),
    // 约束前置：传入目录清单时，以下手写块只保留未被目录覆盖的条目（对话占比/元叙述/逐句自查/
    // 章界承接已由目录的 guard/soft 条款承接，不再写第二遍）；不传时保持旧手写块逐字节不变。
    ...(constraintActive ? [
      '【其余写作要求（有检查器的项按门禁判定；无检查器的项属建议级，不阻断）】',
      '- 不得复述上一章已经写过的场景/对话/关键物件；上一章结尾说过的话，本章不能原句再来一遍。',
      '- 开场切入方式必须与上一章不同：上一章若是「清晨出门」「某一声响之后」「第二天早上」，本章改用别的入口（场景中段、对话中段、视角切换、物件特写、时间跳跃后置）。',
      `- 惯性动作词每章尽量 ≤${TIC_TARGET_COUNT} 次：${actionWords.join('、') || '（按作品配置）'}${ticWords.includes('像是') ? `；比喻词「像是」每章尽量 ≤${TIC_TARGET_COUNT} 次` : ''}（达到 ${TIC_ADVISORY_COUNT} 次会被标记、${TIC_BLOCK_COUNT} 次会被阻断）。`,
      '- 章末最后一句避免「他/她 + 动作 + 了一下」这类微小动作收束，也不要用某一声响（铃声/提示音/广播）收尾；尽量引出新问题或让主角付出代价。',
      '- 同一物件在同一时刻只能有一个位置（哪只手、哪个口袋、哪一层），物件状态与前后句一致；清点物件时不得把同一件东西列成两件。',
      '写完整这一章：有场景、有推进、有章末钩子；结束在一个自然段落边界。篇幅目标见上（建议区间内即可，超出只记标记）。',
    ] : [
      '【反模板硬约束（违反会被退回重写）】',
      '- 不得复述上一章已经写过的场景/对话/关键物件；上一章结尾说过的话，本章不能原句再来一遍。',
      '- 开场切入方式必须与上一章不同：上一章若是「清晨出门」「某一声响之后」「第二天早上」，本章改用别的入口（场景中段、对话中段、视角切换、物件特写、时间跳跃后置）。',
      `- 惯性动作词每章各不超过 1 次：${actionWords.join('、') || '（按作品配置）'}${ticWords.includes('像是') ? '；比喻词「像是」每章不超过 1 次' : ''}。`,
      '- 对话段落占比不超过 55%；每 1000 字至少 2 处非对话推进（动作结果 / 环境变化 / 设定信息 / 关系变化），不能靠对白解释设定。',
      '- 每章至少推进三项状态：时间或地点、任务或数值、人物关系、关键道具位置；这些状态都不变的章节视为无效章。',
      '- 章末最后一句不得是「他/她 + 动作 + 了一下」这类微小动作收束，也不得用某一声响（铃声/提示音/广播）收尾；要么引出新问题，要么让主角付出代价。',
      '- 每章至少有 2 处「可触摸的具体物件」推进情节（票据、旧物、文件这类），不要只靠心理活动与对话推进。',
      '- 设定/提示类台词单次不超过 2 句、全章不超过 15 次；不得替主角做心理总结或点破主题，主角动机要靠行动与代价呈现。',
      // P0-2 生成端硬约束：把质检/复核会拦的语义硬伤前移到生成要求（对白之外禁元叙述、逐句自查、
      // 物件单一位置、章界承接）。F009/F011/F012/F013/F019 均出自这些条款缺失。
      '【内容与事实硬约束（违反会被退回重写）】',
      `- 正文叙述（引号内对白之外）不得出现「${META_NARRATION_PROMPT_LIST}」等章节自指或元叙述词；需要指代前文时改写为故事内表述（如「刚才」「此前」「方才」）。`,
      '- 写完逐句自查：不得出现病句、残字、衍字、错别字或明显搭配不当；每句话必须读得通，句子之间不重字、不漏字。',
      '- 同一物件在同一时刻只能有一个位置（哪只手、哪个口袋、哪一层），物件状态与前后句一致；清点物件时不得把同一件东西列成两件。',
      `- 开头第一句必须承接上一章末句的状态（${CHAPTER_BOUNDARY_STATE_DIMENSIONS}），${CHAPTER_BOUNDARY_ENTRY_RULE}，${CHAPTER_BOUNDARY_NO_REPLAY}。`,
      '写完整这一章：有场景、有推进、有章末钩子；结束在一个自然段落边界。字数上限是硬约束，宁可写到下限也不要超写。',
    ]),
  ].join('\n')
}

/**
 * 统一复核清单（P0-2 / P2-1 判据单源化）：把既有判据源接进 AI_REVIEW，而不是在审稿提示词里另写一份。
 *
 * 单源分层（每类只在一个文件里写正文，这里只引用）：
 *   ① ocb-text-lint.mjs `OCB_REVIEW_CRITERIA`：元叙述/章节自指、自相矛盾修饰、校对（病句/残字/衍字）、
 *      章界承接、重演上一章已完成动作；
 *   ② ai/editing/rules.mjs `ABILITIES`（scene-logic / narrative-distance）：物件方位/清点/持有状态自洽与
 *      叙述者越界——直接引用规则原文，不再复制第二份同义文本；
 *   ③ ai/writing/policy.mjs `WRITING_RULES`（type='diagnostic'，含 diag_state_regression）与
 *      ai/editing/ai-flavor.mjs `SEMANTIC_CHECKS`（按 policy_rule_id 挂回同一批规则，有问句用问句）。
 * 同一条 policy_rule_id 只出现一次；返回项带 id/source/question，便于防漂移测试逐项核对。
 *
 * @returns {Array<{id:string, source:string, code?:string, question:string}>}
 */
export function reviewPolicyChecklist() {
  const out = []
  const seen = new Set()
  const add = (item) => {
    if (!item || !item.id || !item.question || seen.has(item.id)) return
    seen.add(item.id)
    out.push(item)
  }
  // ① 机械/文本类判据（lint 单源）
  for (const key of OCB_REVIEW_CRITERIA_ORDER) {
    const c = OCB_REVIEW_CRITERIA[key]
    if (!c) continue
    add({ id: c.id, source: c.source, code: String(c.code || ''), question: c.text })
  }
  // ② 编辑能力判据（rules.mjs 单源，引用整段规则原文）
  for (const abilityId of ['scene-logic', 'narrative-distance']) {
    const ability = ABILITIES.find((a) => a && a.id === abilityId)
    if (ability && ability.rule) {
      add({ id: `ability:${ability.id}`, source: 'rules.mjs:ABILITIES', code: '', question: String(ability.rule) })
    }
  }
  // ③ policy 诊断项 + ai-flavor 语义问句（同一 policy_rule_id 只出现一次：有问句用问句）
  const questionByRuleId = new Map()
  for (const check of SEMANTIC_CHECKS) {
    if (check && check.policy_rule_id && check.question) {
      questionByRuleId.set(String(check.policy_rule_id), String(check.question))
    }
  }
  for (const rule of WRITING_RULES) {
    if (!rule || rule.type !== 'diagnostic' || !rule.id) continue
    const id = String(rule.id)
    const question = questionByRuleId.get(id) || String(rule.text || '').trim()
    if (!question) continue
    add({ id, source: 'policy.mjs:WRITING_RULES', code: '', question })
  }
  // 兜底：将来若 SEMANTIC_CHECKS 新增了未挂 diagnostic 的条目，也不得在 OCB 里静默缺席。
  for (const check of SEMANTIC_CHECKS) {
    const id = String(check?.policy_rule_id || check?.id || '')
    if (!check.question) continue
    add({ id, source: 'ai-flavor:SEMANTIC_CHECKS', code: '', question: String(check.question) })
  }
  return out
}

/**
 * 统一写作条款目录（约束前置：让生成/修复提示词与门禁、复审读同一份条款）。
 *
 * 三类：
 *   · hard  —— 代码门禁判定的正确性阻断项（字数/段数、红线、题材边界、事实账本、连续性）；
 *   · guard —— 代码 lint / 门禁可判、但当前是建议级或 style 例外级的边界（用"目标/边界"措辞）；
 *   · soft  —— 交给 LLM（独立复核）的语义 rubric，直接引用 reviewPolicyChecklist() 的既有 id 与问句。
 *
 * 为什么只收这些：20 条统一复核清单里多数不是代码可判硬约束；把整份清单塞进生成提示词会稀释注意力、
 * 让正文过度合规。无检查器的 3 条生成约束（物件数、三项状态、台词次数）不进 hard，只保留为建议级。
 * mandatoryBlock / factBlock 已有独立硬注入与送达校验，这里只引用不重复渲染。
 *
 * @returns {Array<{id:string, kind:'hard'|'guard'|'soft', enforcedBy:'code'|'llm', code?:string, text:string}>}
 */
export function writingConstraintCatalog() {
  const checklist = new Map(reviewPolicyChecklist().map((c) => [String(c.id), String(c.question || '')]))
  const soft = (id) => ({ id, kind: 'soft', enforcedBy: 'llm', text: checklist.get(id) || '' })
  return [
    {
      id: 'gate:length', kind: 'hard', enforcedBy: 'code',
      code: 'TOO_SHORT_TO_COMMIT / SHORT_OF_TARGET / OVERSHOOTS_TARGET / TOO_FEW_PARAGRAPHS',
      text: `正文至少 ${COMMIT_MIN_CHARS} 字、至少 ${MIN_PARAGRAPHS} 段；低于目标 ${Math.round(SHORT_RATIO * 100)}% 记 SHORT_OF_TARGET 阻断，超过 ${Math.round(OVERSHOOT_RATIO * 100)}% 只记标记。`,
    },
    {
      id: 'gate:redlines', kind: 'hard', enforcedBy: 'code', code: 'REDLINE_HITS',
      text: '不得出现【文风与红线】里列出的红线词/表达（命中记 REDLINE_HITS）。',
    },
    {
      id: 'gate:genre_boundary', kind: 'hard', enforcedBy: 'code', code: 'GENRE_BOUNDARY_VIOLATION',
      text: '不得越过题材边界；题材内可自由补全（越界记 GENRE_BOUNDARY_VIOLATION）。',
    },
    {
      id: 'gate:fact_ledger', kind: 'hard', enforcedBy: 'code', code: FACT_LEDGER_CONFLICT_CODE,
      text: `遵守注入的事实账本条目，不得与已入账事实冲突（冲突记 ${FACT_LEDGER_CONFLICT_CODE}）。`,
    },
    {
      id: 'gate:continuity', kind: 'hard', enforcedBy: 'code', code: 'CONTINUITY_CRITICAL / CONTINUITY_WARNING',
      text: '与上下文事实保持连续性：人物位置/状态、时间线、物件不得冲突（记 CONTINUITY_CRITICAL / CONTINUITY_WARNING）。',
    },
    {
      id: 'meta_narration', kind: 'guard', enforcedBy: 'code', code: 'META_NARRATION',
      text: `对白之外的叙述避免出现「${META_NARRATION_PROMPT_LIST}」等章节自指或元叙述词；需要指代前文时用故事内表述。`,
    },
    {
      id: 'self_contradiction', kind: 'guard', enforcedBy: 'code', code: 'SELF_CONTRADICTION',
      text: `避免同一短句内自相矛盾的修饰（如「${SELF_CONTRADICTION_EXAMPLE}」），数量与状态保持一致。`,
    },
    {
      id: 'gate:dialogue_ratio', kind: 'guard', enforcedBy: 'code', code: 'DIALOGUE_HEAVY / DIALOGUE_OVERLOAD',
      text: `对话段落占比目标 ≤${Math.round(DIALOGUE_TARGET_RATIO * 100)}%；超过 ${Math.round(DIALOGUE_ADVISORY_RATIO * 100)}% 会被标记、超过 ${Math.round(DIALOGUE_BLOCK_RATIO * 100)}% 会被阻断（属风格边界，不是硬伤）。`,
    },
    soft('proofreading'),
    soft('chapter_boundary'),
    soft('diag_over_explanation'),
  ].filter((c) => c.id && c.text)
}

const CONSTRAINT_KIND_LABEL = Object.freeze({ hard: '硬', guard: '边界', soft: '软' })

/**
 * 渲染「写前约束对照」块。prose / repair / DSH repair 共用同一份渲染，保证同 id、同措辞；
 * runtime-fix.mjs 不能反向 import engine（会成环），那边按同一格式自行渲染，测试逐行比对两处一致。
 */
export function writingConstraintBlock(constraintList) {
  const list = Array.isArray(constraintList) ? constraintList.filter((c) => c && c.id && c.text) : []
  if (!list.length) return ''
  return [
    '【写前约束对照（与门禁/审稿同一份条款：同 id、同措辞；逐条自查后再落笔，只输出正文，不要把清单写出来）】',
    ...list.map((c, i) => `${i + 1}. [${CONSTRAINT_KIND_LABEL[c.kind] || '硬'}|${c.id}] ${c.text}`),
  ].join('\n')
}

/**
 * 写前约束送达缺口（纯函数，供引擎送达校验与离线测试共用）：
 * prompt 完整包含渲染块 → []；否则返回缺失条款 id（整块结构不符时返回 ['(block)']）。
 */
export function missingConstraintDeliveries(prompt, constraintList) {
  const block = writingConstraintBlock(constraintList)
  if (!block) return []
  const text = String(prompt || '')
  if (text.includes(block)) return []
  const list = Array.isArray(constraintList) ? constraintList.filter((c) => c && c.id && c.text) : []
  const missing = list
    .filter((c) => !text.includes(`[${CONSTRAINT_KIND_LABEL[c.kind] || '硬'}|${c.id}] ${c.text}`))
    .map((c) => String(c.id))
  return missing.length ? missing : ['(block)']
}

/**
 * 每章 AI 复审（向导里的 review_enabled）。
 *
 * P0-2（C3 方案 B）：复审**前移到 COMMIT 之前**，与 QUALITY_CHECK 并列：
 *   · 逐字校验通过的 major 语义发现由引擎映射为 SEMANTIC_REVIEW_MAJOR 进阻断修复循环；
 *   · 逐字校验不通过的 major（模型编造引文）不得阻断；minor 意见只落 review 不阻断；
 *   · 复审调用失败/输出无法解析仍按非阻断处理（记录 FAILED/unparsed，不卡住正文）。
 * quote 必须逐字来自正文，程序侧不做"猜引文"。
 *
 * @param {{prevTail?:string, chapterIndex?:number|null}} 新增可选入参：
 *   prevTail = 上一章末尾 1500 字（与 context 的 story_tail 同源），用于章界承接/重演复核；
 *   chapterIndex = 本章序号（显式传，避免调用方 chapter 对象缺 index 时章号丢失）。
 *   不传这两个参数时，除新增检查项/统一清单外行为与旧调用兼容。
 */
export function buildReviewPrompt({
  text, chapter, blueprint, narrative = null, genreContract = null, canonEnabled = false,
  prevTail = '', chapterIndex = null, factBlock = '', factReview = null,
}) {
  const canonActive = canonEnabled === true || hasCanonContext({ narrative, genreContract })
  const explicitIndex = Number(chapterIndex)
  const chapterNo = Number.isFinite(explicitIndex) && explicitIndex > 0
    ? explicitIndex
    : (Number(chapter?.index) || 0)
  const prevTailText = String(prevTail || '').trim().slice(-1500)
  const policyChecks = reviewPolicyChecklist()
  // P0-1/Phase 2：事实账本（硬事实块 + 语义复核清单/hints）只在宿主接了账本时出现；
  // 不传/空时审稿提示词与旧输出一致。
  const factText = String(factBlock || '').trim()
  const factReviewActive = Boolean(factReview && typeof factReview === 'object')
  const factChecks = Array.isArray(factReview?.checks) ? factReview.checks.map((x) => String(x || '').trim()).filter(Boolean) : []
  const factHints = Array.isArray(factReview?.hints) ? factReview.hints : []
  return [
    '你是网文编辑，正在复审一章正文。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
    'JSON 结构：{"verdict":"pass|issues","severity":"none|minor|major","summary":"一句话结论","findings":[{"quote":"原文逐字片段","issue":"问题","impact":"对读者的影响","severity":"minor|major","ruleId":"命中的下方统一复核清单 id，无对应项写空字符串"}]}',
    '检查项（叙事/节奏/章末/动机方向；判据细则见下方统一复核清单）：①是否复述了前文/上一章的场景与对话；②对话段落是否占比过高、叙述是否退化成舞台提示；③情绪转折有没有动作/物件支撑；④章末钩子是不是微小动作收束；⑤是否出现抽象抒情或模板化金句；⑥篇幅是否与目标严重偏离；⑦主角动机是否清楚可追。',
    ...(canonActive ? [
      '审稿口径（题材内创作自由）：有功能的闲笔、日常过场、玩梗/斗嘴、支线触点、尚未闭合的伏笔是正文的组成部分，不得当作低价值冗余或硬伤；不要因“出现未登记角色/设定”判违规（题材内新增/修改设定会自动入设定库）；只指出复述、无功能注水、与本次草稿设定冲突、越过题材边界、提前写后续章等真实问题。',
    ] : []),
    '先通读全章（从第一句读到最后一句，通读完毕再下结论），然后一次性穷举本章所有可通过逐字引文证实的问题：major 与 minor 全部列出，不得只报第一个、前几条或只报最严重的一条；同一处有多个独立问题也要分开列。逐项覆盖统一复核清单、人物/物件的位置与状态、空间方位与移动、章界承接（与上一章末尾）、事实账本与时间线；不得漏报明显硬伤。本轮必须列全——修复后还会再复核一次，本轮漏报的问题只会在那时冒出来。',
    `findings 最多 ${REVIEW_FINDINGS_MAX} 条，每条 quote 不超过 40 字，必须是正文里逐字存在的片段；程序会逐字校验：引文不逐字命中的 major 意见不会阻断提交。没有问题就 verdict=pass、findings 为空数组。severity=major 只用于真正的硬伤（事实冲突、重演已完成动作、章界矛盾、物件状态冲突、元叙述、明显病句/衍字）；建议性润色只用 minor。`,
    '严重度必须克制且准确：major 仅限可由所给引文直接证明、与已给上下文/事实账本/蓝图明确矛盾的硬伤，或重演已完成动作、物件状态冲突、元叙述、明显病句/衍字、截断残句；"未交代/缺少过渡/略显突兀/细节顺序略糊/来源不明"等推测性、润色性意见一律只标 minor，不得标 major。每条 quote 必须是直接支撑该问题的那一句原文，issue 必须解释该引文如何构成问题，不得拿无关句子充当引文；不要为了"穷举"而拔高严重度或臆测未写出的情节。每条 finding 的 ruleId 必须写下方统一复核清单中对应项的方括号 id，无对应项写空字符串；只做判定，不要写重写指令。',
    ...(policyChecks.length ? [
      '',
      '【统一复核清单（判据单源：ocb-text-lint / rules.mjs / policy.mjs WRITING_RULES / ai-flavor SEMANTIC_CHECKS；只在有原文证据时报告）】',
      ...policyChecks.map((c, i) => `${i + 1}. [${c.id}] ${c.question}`),
    ] : []),
    ...(canonActive ? canonContextBlocks({ narrative, genreContract }) : []),
    ...(factText ? ['', factText] : []),
    ...(factReviewActive ? [
      '',
      '【事实账本语义复核清单（确定性核对已执行；以下仍需逐项判断，只在有原文证据时报告）】',
      ...factChecks.map((c, i) => `${i + 1}. ${c}`),
      ...factHints.slice(0, 8).map((h) => `- 线索：${shortOutline(h, 160)}`),
    ] : []),
    '',
    `【本章】第 ${chapterNo} 章《${chapter.title || ''}》 目标 ${chapter.target_words || 2000} 字`,
    ...(prevTailText ? [
      '【上一章结尾原文（供核对章界承接与重演；只作事实参照，不是本章正文）】',
      prevTailText,
    ] : []),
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
  const target = Math.max(COMMIT_MIN_CHARS, Number(targetWords) || 2000)
  const minChars = Math.ceil(target * SHORT_RATIO)
  let maxChars = Math.floor(target * OVERSHOOT_RATIO)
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
  // P0-2/P0-1：修复提示词补传章节上下文（为后续事实块注入留接口；不传时输出与旧调用兼容）。
  contextText = '',
  // P0-1/Phase 2：事实账本硬约束块（与 mandatoryBlock 同区；空串不追加，旧调用输出不变）。
  factBlock = '',
  // 约束前置（4.1）：传入统一条款目录子集时渲染写前约束对照块；不传时旧输出不变。
  constraintList = null,
}) {
  const constraintBlock = Array.isArray(constraintList) && constraintList.length > 0
    ? writingConstraintBlock(constraintList) : ''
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
  // 事实账本冲突的逐条引文（P0-1/Phase 2）：把冲突 issue 里带的 conflicts 摊开，避免模型只看到
  // 一句概述而改不动具体句子；没有冲突时整块不出现（旧提示词不变）。
  const factConflictRows = []
  for (const issue of list) {
    if (!issue || String(issue.code || '') !== FACT_LEDGER_CONFLICT_CODE) continue
    for (const c of (Array.isArray(issue.conflicts) ? issue.conflicts : [])) {
      if (c && typeof c === 'object') factConflictRows.push(c)
    }
  }
  // 语义复核阻断项逐条清单：一次修复调用要覆盖本轮复核列出的**每一条** major，
  // 每条都带逐字引文/问题/影响，避免模型只改【质检问题】里的第一条就把正文交回来。
  const semanticRows = list
    .filter((i) => String(i.code || '') === SEMANTIC_REVIEW_MAJOR)
    .map((i) => {
      const quote = String(i.quote || '').trim()
      const issueText = String(i.issue || '').trim()
      const impactText = String(i.impact || '').trim()
      const parts = []
      if (quote) parts.push(`引文：「${quote}」`)
      if (issueText) parts.push(`问题：${issueText}`)
      if (impactText) parts.push(`影响：${impactText}`)
      const ruleId = String(i.rule_id ?? i.ruleId ?? '').trim()
      if (ruleId) parts.push(`规则：[${ruleId}]`)
      if (i.span && Number.isFinite(Number(i.span.start)) && Number.isFinite(Number(i.span.end))) {
        parts.push(`位置：第 ${Number(i.span.start)}–${Number(i.span.end)} 字`)
      }
      if (!parts.length) parts.push(String(i.message || '').trim())
      return parts.join('｜')
    })
  return [
    '你是小说修稿编辑。下面是一章正文和它的质检问题。请**只输出修好后的完整正文**，不要解释、不要 JSON。',
    '要求：只做定向修复，保留原有情节与人物，不要整章重写；修完必须仍然是一章完整正文。',
    '未获授权不得新增世界规则、改写既定事实或改变人物身份；已成立的事件、视角与章末落点必须保留。',
    '下面列出的每一条问题都必须修复，一条都不能漏（含语义复核阻断项逐条清单）；逐条改完后输出完整正文，不得只修其中一部分。',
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
    ...(String(factBlock || '').trim() ? ['', String(factBlock).trim()] : []),
    ...(blueprint ? ['', '【冻结的本章蓝图（不得改动）】', JSON.stringify(blueprint, null, 2).slice(0, 4000)] : []),
    // 上下文块（供核对设定/前文事实；P0-1 的事实块后续将作为独立参数注入同一位置）。
    ...(String(contextText || '').trim() ? [
      '', '【本章上下文（供核对设定与前文事实；可能截断）】', String(contextText).trim().slice(0, REPAIR_CONTEXT_MAX_CHARS),
    ] : []),
    // 篇幅区间必须写进提示词：只列问题码，模型不知道"修到多少字算合格"。
    ...(limit ? [`【篇幅要求】篇幅必须控制在 ${rangeText}之间（硬上限 ${limit.maxChars} 字）。超过硬上限或明显不足都会被重新判为不合格。`] : []),
    ...(hasCode('OVERSHOOTS_TARGET') || lengthWarned ? [
      `本轮重点（篇幅超长）：把正文压缩到 ${targetRange}——删掉重复的盘算、重复的内心独白、重复的对话与寒暄，保留关键情节、人物动机与章末钩子，不要整章重写、不要丢弃核心事件。`,
    ] : []),
    ...(hasCode('SHORT_OF_TARGET') ? [
      `本轮重点（篇幅不足）：把正文扩写到 ${targetRange}——补动作的结果、环境的可见变化、人物关系的推进，不灌水、不重复前文、不用总结句凑字数。`,
    ] : []),
    ...(hasCode('TOO_FEW_PARAGRAPHS') ? [
      `本轮重点（段落过少）：把正文拆成至少 ${MIN_PARAGRAPHS} 个自然段（场景切换、动作与对白交替处自然分段），保持段落边界清晰。`,
    ] : []),
    ...(hasCode('DIALOGUE_OVERLOAD') || hasCode('DIALOGUE_HEAVY') ? [
      `本轮重点（对话过载）：把**至少三分之一**的对白段落改写成非对白推进——动作结果、环境变化、设定信息、关系变化；对白不能连续两段没有动作包裹；允许删掉重复寒暄。改完对话段落占比要明显低于 ${Math.round(DIALOGUE_TARGET_RATIO * 100)}%。`,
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
    ...(hasCode(SEMANTIC_REVIEW_MAJOR) ? [
      '本轮重点（语义复核阻断项）：本轮列出的全部语义复核阻断项必须一次性全部修复，一条都不能漏；按【质检问题】/【语义复核阻断项逐条清单】里逐字引文与问题说明逐条改；只改引文所在句及必要衔接，保留原有情节、人物与章末落点，不要整章重写，也不要改动未被指出的地方。',
    ] : []),
    ...(hasCode('META_NARRATION') ? [
      `本轮重点（元叙述/章节自指）：正文叙述（引号内对白不算）里删掉「${META_NARRATION_PROMPT_LIST}」等章节自指或元叙述词，改成故事内表述（如「刚才」「此前」「方才」），不要改变情节。`,
    ] : []),
    ...(hasCode('SELF_CONTRADICTION') ? [
      `本轮重点（自相矛盾的措辞）：改掉同一短句里互相矛盾的修饰（如「${SELF_CONTRADICTION_EXAMPLE}」），保留原意，改成通顺、前后一致的说法。`,
    ] : []),
    ...(hasCode(FACT_LEDGER_CONFLICT_CODE) ? [
      '本轮重点（事实账本冲突）：只改与【事实账本】冲突的句子，使其与已入账事实一致（逐条引文见【事实账本冲突引文】/质检问题）；不得改动账本事实本身，不得新增情节；改完保持篇幅在验收区间内。',
    ] : []),
    ...(hasCode('TIC_OVERUSE') ? [
      `本轮重点（惯性词过量）：把「${ticList}」压到每章各不超过 ${TIC_TARGET_COUNT} 次；重复的动作句改成具体动作、环境结果，或直接删。`,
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
    ...(factConflictRows.length ? [
      '',
      '【事实账本冲突引文（必须逐条消除）】',
      ...factConflictRows.slice(0, 8).map((c) => `- [${String(c.subtype || '')}] ${String(c.subject || '')}/${String(c.attribute || '')}：账本=${shortOutline(c.expected, 60)}，草稿=${shortOutline(c.found, 60)}；引文「${String(c.quote || '').slice(0, 120)}」`),
    ] : []),
    ...(semanticRows.length ? [
      '',
      `【语义复核阻断项逐条清单（共 ${semanticRows.length} 条，必须全部修复、一条不漏）】`,
      ...semanticRows.map((row, i) => `${i + 1}. ${row}`),
    ] : []),
    ...(constraintBlock ? ['', constraintBlock] : []),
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

export function buildProposalPrompt({ text, chapter, stage = 0, wants, maxEvents = null, canonEnabled = false, factBlock = '' }) {
  // 提示词里的数字必须与 parseProposalOutput 收到的 maxEvents 完全一致：
  // 两处各算一次，会把「按上限写满 → 校验却按更小的数拦」变成必然踩的坑。
  const cap = maxEvents === null || maxEvents === undefined
    ? stateProposalEventCap(chapter?.target_words)
    : Number(maxEvents)
  return [
    '你是小说状态记录员。请从本章正文抽取可以入账的状态变化，只输出一个 JSON 对象。',
    canonEnabled
      ? 'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章新增、后续章节仍需要知道的事实增量", "canon_changes": [{"op": "add|update|remove|resolve", "target": "character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory", "id": 12（仅 update/remove/resolve 定位已有实体；add 省略 id）, "name": "名称（按名称查找时填）", "lookup": {}, "data": {}, "reason": "为什么改", "evidence": "正文依据"}]}'
      : 'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章新增、后续章节仍需要知道的事实增量"}',
    // 2026-12-18 实测：模型会在合法 events/memory 旁多带顶层元数据字段（note/notes/unused 等），
    // 旧解析一律阻塞整本书。这里先把顶层约束写死；解析端仍会剥离并记录（不静默）作为兜底。
    canonEnabled
      ? '顶层只允许 events、memory 与 canon_changes 三个字段：不要输出 note、notes、unused、foreshadow_status 等任何其它顶层字段（note 只能写在每条 event 里面）。'
      : '顶层只允许 events 与 memory 两个字段：不要输出 note、notes、unused、foreshadow_status 等任何额外顶层字段（note 只能写在每条 event 里面）。',
    `只写正文里**确实发生**的事；不要推测、不要补充背景。事件 0–${cap} 条。`,
    '每条 event 的 kind 只能是 event、foreshadow、relationship、state 四个小写英文单词之一（原样照抄，不要写 foreach 或其它值）；拿不准就写 event。',
    // 限额行与 parseProposalOutput 的校验共用同一组常量：提示词不写限额，模型就会写超长再被拦。
    `memory 不超过 ${STATE_PROPOSAL_MAX_MEMORY_CHARS} 字；每条 event 的 summary 不超过 ${STATE_PROPOSAL_MAX_SUMMARY_CHARS} 字、note 不超过 ${STATE_PROPOSAL_MAX_NOTE_CHARS} 字。`,
    // memory 只能是**增量**：单章摘要不能替换全书长期摘要（否则前 30 章的事实会被这一章挤掉）。
    'memory 只写"这一章新出现的事实"，不要写全书摘要、不要重复已有记忆、不要写"前文回顾"。',
    ...(wants.events ? [] : ['本次运行未授权事件提案：events 返回空数组。']),
    ...(wants.memory ? [] : ['本次运行未授权记忆提案：memory 返回空字符串。']),
    // 题材内设定变更（一键成书自动入账）：不受 events/memory 授权开关限制，但只记录正文确实发生的。
    ...(canonEnabled ? [
      stage ? 'canon_changes 只记录正文已发生的变更。每项给 op、target、data、reason 和 evidence，剧情线遵守下面的专用规则。' :
      'canon_changes 是可选字段（可为空数组 []）：记录正文里**确实发生**的设定变更——角色新增/修改/删除归档与状态、角色关系、角色知识边界、世界规则/词条、剧情线、伏笔埋下与回收（op=resolve）、事件、长期记忆；op=add|update|remove|resolve，target=character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory；用 id 或 name/lookup 定位，data 写变更后内容（id 只用于 update/remove/resolve 定位已有实体且必须为正整数；op=add 不要写 id，用 name/lookup/data 描述新实体），每项必须给 reason 与 evidence（正文依据）。',
      canonChangesGuide(stage),
      'canon_changes 在题材边界内自动入账，不受 events/memory 授权开关影响；不得越过题材边界，不得提前写后续章；没有变更就返回 []。',
      stage ? '只引用已知实体，禁止猜测编号。不得新增剧情线。' :
      '重要：update/remove/resolve 只能引用上下文中明确列出的既有实体（使用其完整名称或 id）；没有看到该实体就不要猜、不要写 update/remove/resolve——本章新出现的东西一律用 add（例如新伏笔/事件/词条用 add，不要用 update）。不确定时宁可不写这条 canon_change，不要编造实体名。',
    ] : []),
    // 事实账本（P0-1/Phase 2）：让状态抽取看到既有已入账事实（不是只摘本章）；空串不追加（旧提示词不变）。
    ...(String(factBlock || '').trim() ? ['', String(factBlock).trim()] : []),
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

function fenceFacade(target, label) {
  if (!target || typeof target !== 'object') return target
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t)
      if (typeof value !== 'function') return value
      return (...args) => {
        assertRestoreGenerationCurrent(undefined, `ocb.${label}.${String(prop)}`)
        return value.apply(t, args)
      }
    },
  })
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
    // 所有引擎内对 store/deps 的调用都经过代次门面：旧代次任务在还原提交后被拒，不落库。
    this.store = fenceFacade(store, 'store')
    this.deps = fenceFacade(deps, 'deps')
    this.clock = clock
    this.logger = logger
    this.tasks = new Map()
    this.controllers = new Map()
    // 重新审读是脱离 #loop 的后台付费任务：独立登记控制器/任务，stop() 能中止在途模型调用，
    // wait()/isRunning() 也能看见它（不污染普通运行的 tasks/controllers）。
    this.reauditTasks = new Map()
    this.reauditControllers = new Map()
    // 付费运行开始前 DSH 修复前置检查未通过的 run：禁用 DSH 修复（不逐章尝试失败），直接走模型回退。
    this.dshRepairGate = new Map()
    this.stopping = new Set()
  }

  /** 备份还原成功后调用：中止并清空所有旧代次在途任务；新代次可重新 start/recover。 */
  abortAll(reason = 'restore') {
    for (const controller of this.controllers.values()) {
      try { controller.abort(reason) } catch { /* 已结束 */ }
    }
    for (const controller of this.reauditControllers.values()) {
      try { controller.abort(reason) } catch { /* 已结束 */ }
    }
    this.controllers.clear()
    this.reauditControllers.clear()
    this.tasks.clear()
    this.reauditTasks.clear()
    this.stopping.clear()
    this.dshRepairGate.clear()
    if (this._reauditInFlight) this._reauditInFlight.clear()
    if (this._ocbLastProse instanceof Map) this._ocbLastProse.clear()
    if (this._charsCache instanceof Map) this._charsCache.clear()
  }

  isRunning(runId) {
    const id = String(runId)
    return this.tasks.has(id) || this.reauditTasks.has(id)
  }

  async wait(runId) {
    const id = String(runId)
    const pending = []
    const task = this.tasks.get(id)
    if (task) pending.push(task.catch(() => {}))
    const reauditTask = this.reauditTasks.get(id)
    if (reauditTask) pending.push(reauditTask.catch(() => {}))
    if (pending.length) await Promise.all(pending)
  }

  /** 启动（或在恢复时重启）一次执行。幂等：同一 run 已在执行时直接返回既有任务。 */
  start(runId) {
    const id = String(runId)
    if (this.tasks.has(id)) return this.tasks.get(id)
    const controller = new AbortController()
    this.controllers.set(id, controller)
    const taskGeneration = activeTaskGeneration()
    let task = null
    task = runInRestoreGeneration(taskGeneration, () => this.#loop(id, controller, taskGeneration)).catch((e) => {
      if (isRestoreFencedError(e) || !isRestoreGenerationCurrent(taskGeneration)) return
      this.logger('error', 'ocb_engine_crash', `一键成书引擎异常退出：${e && e.message}`, { run_id: id })
    }).finally(() => {
      // 只清理"仍属于本任务"的登记：旧代次任务的 finally 不得删掉新代次同 run 的登记。
      if (this.tasks.get(id) === task) {
        this.tasks.delete(id)
        this.controllers.delete(id)
        this.stopping.delete(id)
      }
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
    const reauditController = this.reauditControllers.get(id)
    if (reauditController) reauditController.abort(reason)
  }

  /**
   * 服务重启后的恢复（NS-015）：先核对在途尝试，再决定是否重启活动 run。
   *   · 预占后未派发（RESERVED）→ 确定未发送 → 释放，可正常恢复；
   *   · 已派发但结果未知（DISPATCHED）→ 标为 UNRESOLVED（保留预占、次数与未知成本）并**暂停**该 run
   *     等作者核对，绝不自动重发；作者确认结算（settled / not_sent）后才能恢复（上限不会因此失效）。
   */
  recover() {
    const runs = this.store.listRecoverableRuns()
    const resumed = []
    const paused = []
    for (const run of runs) {
      try {
        const pending = typeof this.store.recoverPendingAttempts === 'function'
          ? this.store.recoverPendingAttempts(run.run_id)
          : { released: 0, unresolved: 0, unresolved_calls: [] }
        if (pending.unresolved > 0) {
          const callIds = pending.unresolved_calls.map((a) => a.call_id)
          try {
            this.store.transition(run.run_id, 'PAUSED', {
              paused_at: new Date().toISOString(),
              failure_code: 'PENDING_RECONCILE',
              failure_message: `重启前有 ${pending.unresolved} 次在途模型请求结果未知：请核对用量后再恢复（费用未知、预占与调用次数保留）`,
              current_step: '等待核对重启前的在途调用',
            })
          } catch (e) {
            this.logger('warn', 'ocb_pending_reconcile_pause_failed', `暂停未决 run 失败：${e?.message || e}`, { run_id: run.run_id })
          }
          this.store.appendEvent(run.run_id, {
            type: 'pending_reconcile', status: 'PAUSED', stage: run.stage,
            payload: {
              code: 'PENDING_RECONCILE', unresolved: pending.unresolved, call_ids: callIds,
              message: `重启发现 ${pending.unresolved} 次在途请求结果未知：已暂停运行等待作者核对（未决期间费用未知、预占与调用次数保留，不会自动重发）`,
            },
          })
          paused.push({ run_id: run.run_id, unresolved: pending.unresolved, call_ids: callIds })
          continue
        }
        const interrupted = this.store.interruptInFlightSteps(run.run_id)
        this.store.appendEvent(run.run_id, {
          type: 'recovered', status: run.status, stage: run.stage,
          payload: { message: '服务重启：已回收执行器并继续运行', interrupted_steps: interrupted, released_unsent: pending.released },
        })
        this.start(run.run_id)
        resumed.push({ run_id: run.run_id, status: run.status, interrupted_steps: interrupted })
      } catch (e) {
        this.logger('error', 'ocb_recover_failed', `恢复 run 失败：${e && e.message}`, { run_id: run.run_id })
      }
    }
    return { resumed, paused }
  }

  /**
   * 作者显式授权驱动的第二轮整书审读（P1-2 / M4 engine 请求）。
   *
   * 与自动路径的区别（自动路径"已有 BOOK_AUDIT 绝不重调"的契约保持不变）：
   *   · 一次 reaudit 必须消费一条**未消费**的 `BOOK_AUDIT_REAUDIT_AUTHORIZED` 决策
   *     （service 的 POST /runs/:id/book-audit/reaudit 端点写入：evidence_refs 必须含
   *     `confirmed:true` 与 `estimated_calls:1`；`authorized` 布尔参数**不作为授权依据**，防伪造）；
   *   · 支持 run 状态 EXPORT_READY / COMPLETED：直接复用 `#runBookAudit` + `#callPaid`，不做
   *     #loop/#runChapter/#finalReview、不重 COMMIT、不改正文、不动终态（#stage 在终态/EXPORT_READY
   *     上的非法迁移会被自身 catch 忽略，运行状态原样保留）；
   *   · 预算/调用次数/定价前置门禁与 `#callPaid` 同口径：不通过时**不归档旧步骤、不写新结果、不写 usage**，
   *     但仍消费该授权（失败标记），同一授权不会被反复尝试；
   *   · 新结果写入前先把旧 `BOOK_AUDIT` 步骤归档为 `BOOK_AUDIT_R<n>`（保留审计）；新步骤
   *     content_hash / audit_hash 绑定当前已提交正文（旧 ACK/DECISION 因哈希不同自动失效）；
   *   · 成功/失败/跳过/前置拒绝都写消费标记（决策 `BOOK_AUDIT_REAUDIT_COMPLETED|FAILED` + 事件
   *     `book_audit_reaudit_finished`），同一授权不可重复消费；并发 reaudit 由内存锁拒绝。
   *
   * @param {string} runId
   * @param {{ authorized?: boolean }} [options] authorized 仅作调用方提示位；授权唯一依据是决策账本
   * @returns {Promise<{ok:boolean, outcome:'done'|'failed'|'skipped'|'rejected', status:string, code:string,
   *   audit_hash:string, content_hash:string, archived_step:string, call_id:string, run:object|null}>}
   */
  /** 该 run 是否有正在进行的重新审读（服务层在写新授权前用它拒绝并发重复发起）。 */
  reauditInProgress(runId) {
    const id = String(runId || '')
    return !!((this._reauditInFlight && this._reauditInFlight.has(id)) || this.reauditTasks.has(id))
  }

  async reaudit(runId, { authorized = false } = {}) {
    const taskGeneration = activeTaskGeneration()
    return runInRestoreGeneration(taskGeneration, () => this.#reauditRun(runId, { authorized, taskGeneration }))
  }

  async #reauditRun(runId, { authorized = false, taskGeneration = activeTaskGeneration() } = {}) {
    const id = String(runId || '')
    if (!this._reauditInFlight) this._reauditInFlight = new Set()
    if (this._reauditInFlight.has(id)) {
      throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_IN_PROGRESS',
        '重新审读正在进行中：拒绝并发重复发起（不重复计费）', { run_id: id })
    }
    this._reauditInFlight.add(id)
    const controller = new AbortController()
    const signal = controller.signal
    let resolveTask = null
    const task = new Promise((resolve) => { resolveTask = resolve })
    this.reauditControllers.set(id, controller)
    this.reauditTasks.set(id, task)
    let auth = null
    let archived = ''
    let consumed = false
    const consume = (outcome) => {
      if (!auth || consumed) return
      consumed = true
      this.#consumeReauditAuthorization(id, auth, outcome)
    }
    try {
      const run = this.store.getRun(id)
      if (!run) throw new AutopilotBlock('RUN_NOT_FOUND', 'run 不存在')
      const status = String(run.status || '')
      if (status !== 'EXPORT_READY' && status !== 'COMPLETED') {
        throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_NOT_READY',
          `当前运行状态为 ${status}：仅 EXPORT_READY 或 COMPLETED 可重新审读`, { status })
      }
      if (run.consent?.flags?.book_audit_enabled !== true) {
        throw new AutopilotBlock('BOOK_AUDIT_NOT_REQUESTED',
          '本次运行未开启整书一致性审读：不能重新审读（不扩大费用授权范围）')
      }
      // 授权唯一依据：决策账本里未消费、带 confirmed:true + estimated_calls:1 的 AUTHORIZED 决策。
      auth = this.#findUnconsumedReauditAuthorization(id)
      if (!auth) {
        // `authorized` 参数（哪怕传 true）不能替代作者授权决策：防绕过确认多计费。
        throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_NOT_AUTHORIZED',
          `重新审读需要作者授权（authorized=${authorized === true ? 'true' : 'false'}）：未找到未消费的 BOOK_AUDIT_REAUDIT_AUTHORIZED 决策，拒绝发起新的付费调用`,
          { run_id: id, authorized: authorized === true })
      }
      const stopBefore = this.#stopReason(id)
      if (stopBefore) {
        consume({ status: 'failed', code: String(stopBefore === 'paused' ? 'PAUSED' : 'CANCELLED'), archived: '', audit_hash: '', content_hash: '', call_id: '' })
        throw new AutopilotBlock('RUN_STOPPED', `运行处于 ${stopBefore}：不能重新审读`, { reason: stopBefore })
      }

      // 先收集/校验输入（不写库）：为预算前置门禁与授权正文绑定校验提供同一份 content_hash。
      const auditChapters = await this.#collectBookAuditChapters(id, run)
      const input = this.#prepareBookAuditInput(auditChapters, this.#collectChapterReviewClues(id, auditChapters))
      const stopAfterScan = this.#stopReason(id)
      if (stopAfterScan) {
        consume({ status: 'failed', code: String(stopAfterScan === 'paused' ? 'PAUSED' : 'CANCELLED'), archived: '', audit_hash: '', content_hash: '', call_id: '' })
        throw new AutopilotBlock('RUN_STOPPED', `运行处于 ${stopAfterScan}：不能重新审读`, { reason: stopAfterScan })
      }
      // 授权绑定当前正文：service 写授权时带 content:<currentHash>；若正文在授权后又被改动则拒绝。
      const authContentHash = auth.contentRef ? auth.contentRef.slice('content:'.length) : ''
      if (input.prepared && input.prepared.ok && authContentHash && String(input.prepared.content_hash || '') !== authContentHash) {
        // 授权绑定的是另一份正文（授权后正文又被改动）：不发起模型调用；外层 catch 会写失败消费标记，
        // 避免同一过期授权被反复尝试（作者需重新确认重新审读取新授权）。
        throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_NOT_AUTHORIZED',
          '作者授权绑定的正文与当前正文不一致（授权后正文已变化）：拒绝发起模型调用，请重新确认重新审读',
          { expected_content_hash: authContentHash, actual_content_hash: String(input.prepared.content_hash || '') })
      }
      // 预算/调用次数/定价前置门禁（与 #callPaid 同口径）：不通过时旧 BOOK_AUDIT 原样保留、0 usage、不写新结果。
      if (input.prepared && input.prepared.ok) {
        try {
          this.#preflightBookAuditCallGate(run, input.prepared, this.store.usageSummary(id))
        } catch (e) {
          const code = String(e?.code || 'BOOK_AUDIT_CALL_FAILED')
          consume({ status: 'rejected', code, archived: '', audit_hash: '', content_hash: String(input.prepared.content_hash || ''), call_id: '' })
          throw e
        }
      }

      // 归档旧 BOOK_AUDIT 步骤（BOOK_AUDIT_Rn）后再跑新的一轮；失败时把归档改回去，保持旧视图。
      archived = this.#archiveBookAuditStep(id)
      const stop = await this.#runBookAudit(id, signal, { reaudit: true, precomputed: input })
      if (stop) {
        // 停止发生在调用完成前后：即使模型返回了结果，也不得在已取消/暂停的运行上记为 done。
        let stoppedStep = this.store.getStep(id, 0, 'BOOK_AUDIT')
        if (stoppedStep && stoppedStep.status === 'DONE') {
          const stoppedDetail = stoppedStep.detail && typeof stoppedStep.detail === 'object' ? stoppedStep.detail : {}
          this.#failBookAudit(id, {
            ...stoppedDetail,
            error_code: stop === 'paused' ? 'PAUSED' : 'CANCELLED',
            summary: '重新审读期间运行已停止：不采纳本次审读结果（不重复计费、不重复调用）',
          })
          stoppedStep = this.store.getStep(id, 0, 'BOOK_AUDIT')
        }
        if (!stoppedStep && archived) this.#restoreArchivedBookAuditStep(id, archived)
        const stopCode = stop === 'paused' ? 'PAUSED' : 'CANCELLED'
        consume({
          status: 'failed', code: stopCode, archived,
          audit_hash: '', content_hash: String(input.prepared?.content_hash || ''),
          call_id: String(stoppedStep?.detail?.call_id || ''),
        })
        return {
          ok: false, outcome: 'failed', status: 'failed', code: stopCode,
          audit_hash: '', content_hash: String(input.prepared?.content_hash || ''),
          archived_step: archived, call_id: String(stoppedStep?.detail?.call_id || ''),
          run: this.store.getRun(id),
        }
      }
      const step = this.store.getStep(id, 0, 'BOOK_AUDIT')
      if (!step) {
        // 未写出新步骤（例如期间被停止）：恢复旧步骤名，避免视图掉成 skipped。
        if (archived) this.#restoreArchivedBookAuditStep(id, archived)
        const code = stop === 'paused' ? 'PAUSED' : (stop === 'cancelled' ? 'CANCELLED' : 'BOOK_AUDIT_REAUDIT_NO_STEP')
        consume({ status: 'failed', code, archived, audit_hash: '', content_hash: String(input.prepared?.content_hash || ''), call_id: '' })
        return {
          ok: false, outcome: 'failed', status: 'failed', code, audit_hash: '', content_hash: String(input.prepared?.content_hash || ''),
          archived_step: archived, call_id: '', run: this.store.getRun(id),
        }
      }
      const detail = step.detail && typeof step.detail === 'object' ? step.detail : {}
      if (step.status === 'DONE') {
        const outcome = {
          status: 'done', code: '', archived,
          audit_hash: String(detail.audit_hash || ''),
          content_hash: String(detail.content_hash || ''),
          call_id: String(detail.call_id || ''),
        }
        consume(outcome)
        return {
          ok: true, outcome: 'done', status: 'done', code: '',
          audit_hash: outcome.audit_hash, content_hash: outcome.content_hash,
          archived_step: archived, call_id: outcome.call_id, run: this.store.getRun(id),
        }
      }
      const code = String(detail.error_code || detail.code || (step.status === 'SKIPPED' ? 'SKIPPED' : 'BOOK_AUDIT_FAILED'))
      const outcome = {
        status: step.status === 'SKIPPED' ? 'skipped' : 'failed', code, archived,
        audit_hash: '', content_hash: String(detail.content_hash || ''), call_id: String(detail.call_id || ''),
      }
      consume(outcome)
      return {
        ok: false, outcome: outcome.status, status: outcome.status, code,
        audit_hash: '', content_hash: outcome.content_hash,
        archived_step: archived, call_id: outcome.call_id, run: this.store.getRun(id),
      }
    } catch (e) {
      if (isRestoreFencedError(e) || !isRestoreGenerationCurrent(taskGeneration)) {
        return {
          ok: false, outcome: 'abandoned', status: 'failed', code: 'RESTORE_FENCED',
          audit_hash: '', content_hash: '', archived_step: archived || '', call_id: '', run: null,
        }
      }
      // 任何异常路径（含取消中止）只要授权已找到且尚未标记消费，都写失败消费标记，防止同一授权被重复使用。
      const stopReason = this.#stopReason(id)
      const aborted = e?.name === 'AbortError' || stopReason !== null
      if (auth && !consumed) {
        const code = aborted
          ? (stopReason === 'paused' ? 'PAUSED' : 'CANCELLED')
          : String(e?.code || e?.name || 'BOOK_AUDIT_REAUDIT_FAILED')
        consume({ status: 'failed', code, archived: archived || '', audit_hash: '', content_hash: '', call_id: '' })
        if (aborted) {
          // 用户/服务取消是正常停止，不是后台启动异常：返回失败结果而不是抛错，避免服务层把
          // 取消误记成 reaudit_background_error；授权仍已按 FAILED 消费，run 状态保持调用方所置的 CANCELLED。
          return {
            ok: false, outcome: 'failed', status: 'failed', code,
            audit_hash: '', content_hash: '', archived_step: archived || '', call_id: '',
            run: this.store.getRun(id),
          }
        }
      }
      throw e
    } finally {
      this._reauditInFlight.delete(id)
      if (this.reauditTasks.get(id) === task) this.reauditTasks.delete(id)
      if (this.reauditControllers.get(id) === controller) this.reauditControllers.delete(id)
      if (!this.tasks.has(id)) this.stopping.delete(id)
      if (resolveTask) resolveTask()
    }
  }

  // ── 主循环 ────────────────────────────────────────────────────────────
  async #loop(runId, controller, taskGeneration = activeTaskGeneration()) {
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
      // 付费运行开始前做一次 DSH 修复前置健康检查（仅当宿主提供 probeDshRepair）：
      // 不可写/不可启动时整轮禁用 DSH 修复并留痕，而不是每章尝试失败再回退模型。
      if (typeof this.deps.probeDshRepair === 'function') {
        let probe = null
        try {
          probe = await this.deps.probeDshRepair({ runId, run })
        } catch (e) {
          probe = { ok: false, code: 'DSH_REPAIR_PRECHECK_FAILED', reason: String(e?.message || e).slice(0, 200) }
        }
        const ok = !!(probe && probe.ok === true)
        if (ok) {
          this.dshRepairGate.delete(runId)
        } else {
          this.dshRepairGate.set(runId, {
            code: String(probe?.code || 'DSH_REPAIR_UNHEALTHY'),
            reason: String(probe?.reason || '').slice(0, 240),
          })
        }
        try {
          this.store.addDecision({
            runId, chapterId: null, decision: 'DSH_REPAIR_PRECHECK',
            reason: ok
              ? `DSH 修复前置健康检查通过：${String(probe?.reason || 'profile 可写、启动方式可用').slice(0, 200)}`
              : `DSH 修复前置健康检查未通过（${String(probe?.code || 'DSH_REPAIR_UNHEALTHY')}）：${String(probe?.reason || '').slice(0, 200)}——本次运行禁用 DSH 修复，直接走模型修复回退（不逐章尝试失败）`,
            automationScope: 'one_run',
            evidenceRefs: [ok ? 'dsh_preflight:ok' : `dsh_preflight:${String(probe?.code || 'DSH_REPAIR_UNHEALTHY')}`],
          });
        } catch { /* 留痕失败不阻断运行 */ }
        if (!ok) {
          this.#emit(runId, {
            type: 'warning', status: this.store.getRun(runId)?.status || 'RUNNING', stage: 'RUNNING',
            message: `DSH 修复已禁用（前置检查未通过：${String(probe?.code || 'DSH_REPAIR_UNHEALTHY')}）：${String(probe?.reason || '').slice(0, 160)}；修复将走模型回退`,
            payload: { code: String(probe?.code || 'DSH_REPAIR_UNHEALTHY'), reason: String(probe?.reason || '') },
          });
        }
      }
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

      // ── 整书一致性审读（任务书 §C）：全部章节提交后、#finalReview 前执行 ──
      // 只有本次 run 授权开启（consent.flags.book_audit_enabled === true）才执行；
      // 未开启时这里不产生任何调用/步骤/决策/事件（旧行为与旧断言逐字节不变）。
      if (run.consent?.flags?.book_audit_enabled === true) {
        const auditStop = await this.#runBookAudit(runId, controller.signal)
        if (auditStop === 'paused' || auditStop === 'cancelled') return this.#finishStop(runId, auditStop)
      }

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
        // NS-043：按授权把 FINAL_REVIEW 精确收尾为 COMPLETED（释放 active_work_id 活动锁）；
        // finished_at 与完成事件共用同一时间戳，事件里带 finished_at 便于核对一致性。
        const finishedAt = new Date().toISOString()
        const completedRun = this.store.transition(runId, 'COMPLETED', {
          stage: 'COMPLETED', current_step: '已完成（按授权不进入导出准备）', finished_at: finishedAt,
        })
        this.#emit(runId, {
          type: 'completed', status: 'COMPLETED', stage: 'COMPLETED',
          message: '运行完成（按授权不进入导出准备）',
          payload: { finished_at: completedRun?.finished_at || finishedAt, enter_export_ready: false },
        })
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
      if (isRestoreFencedError(e) || !isRestoreGenerationCurrent(taskGeneration)) {
        // 旧代次任务遇到还原：静默放弃，不把还原后的库写成 BLOCKED/CANCELLED。
        return
      }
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
    } finally {
      if (isRestoreGenerationCurrent(taskGeneration)) this.dshRepairGate.delete(runId)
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
    if (run.plan?.outline_mode && (!plotlineNumber(chapterCtx.plotline_id) ||
        (ctx.stage_info && plotlineNumber(ctx.stage_info.id)!==plotlineNumber(chapterCtx.plotline_id)))) {
      throw new AutopilotBlock('OUTLINE_STAGE_MISMATCH',`第 ${planned.index} 章的当前挂靠与确认计划不一致。请核对剧情线后重新预检，本章尚未调用蓝图模型。`)
    }
    if (ctx.stage_info?.goal && !chapterCtx.goal) chapterCtx.goal = ctx.stage_info.goal
    // 旧提示词构造器保持冻结；实际宿主在收到无目标的历史计划时仍给出章界。
    if (ctx.stage_info && !chapterCtx.goal) chapterCtx.goal = `围绕《${chapterCtx.title || '本章'}》承接已发生事实，推进一个动作，禁止提前展开后续阶段。`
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
        ...(ctx.memory_status ? {memory_status:ctx.memory_status} : {}),
        ...(ctx.stage_info ? {plotline_id:ctx.stage_info.id,stage_diagnostic:ctx.stage_info.diagnostic} : {}),
        mandatory_required: mandatoryItems.length,
        mandatory_oversized: (mandatory.oversized || []).map((o) => ({ id: o.id, chars: o.chars })).slice(0, 20),
        mandatory_ids: mandatoryItems.map((i) => i.id).slice(0, 40),
        // 契约状态：none=本章没有契约；active=生效中；其它=有契约但未生效（不当作硬约束）。
        // 记下来才能解释"为什么这一章 0 条契约硬约束"，而不是让作者以为契约没生效。
        mandatory_contract_status: String(mandatory.contract_status || ''),
        // P1-1 审计字段必须随 CONTEXT 步骤落库（否则服务端算出的 layer_sources /
        // story_state_status / warnings 只在本次返回值里，重启后无法审计哪层哪条被截）。
        // 控制体积：最多 40 层、每层 sourceIds 最多 40 条、warnings 最多 10 条。
        layer_sources: (Array.isArray(ctx.layer_sources) ? ctx.layer_sources : []).slice(0, 40).map((layer) => ({
          id: String(layer?.id || ''),
          sourceIds: (Array.isArray(layer?.sourceIds) ? layer.sourceIds : []).slice(0, 40),
          bodyLength: layer?.bodyLength ?? null,
          emitted: layer?.emitted ?? null,
          dropped: layer?.dropped ?? null,
          truncated: layer?.truncated === true,
        })),
        story_state_status: ctx.story_state_status && typeof ctx.story_state_status === 'object' ? ctx.story_state_status : null,
        ...(Array.isArray(ctx.warnings) && ctx.warnings.length ? { warnings: ctx.warnings.slice(0, 10) } : {}),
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

    // ── 事实账本读取（P0-1 / Phase 2）──
    // 每章开始（BLUEPRINT/PROSE 之前）读取一次既有 entries（当前章之前的入账事实）。
    // deps.loadFactLedger 缺省（旧宿主/旧测试）→ 整个账本流程关闭：旧提示词/旧提交命令逐字节不变。
    // 提供但读取失败/形状非法 → fail-closed：不能带着"未知账本"生成，更不能拿空账本覆盖历史。
    const ledgerEnabled = typeof this.deps.loadFactLedger === 'function'
    let previousEntries = []
    if (ledgerEnabled) {
      let loaded
      try {
        loaded = await this.deps.loadFactLedger({ runId, workId: run.work_id })
      } catch (e) {
        this.store.addDecision({
          runId, chapterId, decision: 'FACT_LEDGER_LOAD_FAILED',
          reason: `第 ${planned.index} 章事实账本读取失败：${String(e?.message || e).slice(0, 160)}（拒绝在未知账本状态下生成/覆盖）`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        throw new AutopilotBlock('FACT_LEDGER_LOAD_FAILED',
          `第 ${planned.index} 章事实账本读取失败：拒绝在未知账本状态下生成正文`,
          { error: String(e?.message || e).slice(0, 200) })
      }
      if (loaded !== undefined && loaded !== null && !Array.isArray(loaded)) {
        this.store.addDecision({
          runId, chapterId, decision: 'FACT_LEDGER_LOAD_FAILED',
          reason: `第 ${planned.index} 章事实账本读取返回非法形状（${typeof loaded}，应为 Entry[]）：拒绝在未知账本状态下生成/覆盖`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        throw new AutopilotBlock('FACT_LEDGER_LOAD_FAILED',
          `第 ${planned.index} 章事实账本读取返回非法形状（应为 Entry[]）`,
          { type: typeof loaded })
      }
      previousEntries = Array.isArray(loaded) ? loaded : []
    }
    // 事实块 = 硬约束（≤1200 字、只含 effective 且 chapter_id<=本章）：空账本返回 ''，不改变旧提示词。
    const factBlockText = ledgerEnabled
      ? formatFactBlock(previousEntries, { maxChars: FACT_LEDGER_MAX_BLOCK_CHARS, chapterId })
      : ''
    const ledgerContext = ledgerEnabled
      ? { entries: previousEntries, factBlock: factBlockText, chapterIndex: Number(chapterCtx.index) || 0 }
      : null
    if (ledgerEnabled) {
      try {
        this.store.patchStepDetail({
          runId, chapterId, step: 'CONTEXT',
          patch: { fact_ledger_entries: previousEntries.length, fact_block_chars: factBlockText.length },
        })
      } catch { /* 审计明细补写失败不阻断；CONTEXT 结论不受影响 */ }
    }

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
    if (blueprint && run.plan?.outline_mode) {
      const checked = validateBlueprintScope({blueprint,plan:run.plan,planned:chapterCtx,prev:prevBrief})
      if (!checked.ok) {
        if (reusedFromStep || recoveredPendingBp) throw new AutopilotBlock('OUTLINE_STAGE_MISMATCH','恢复的蓝图未通过校验：'+(stageFailureText(checked) || checked.codes.join('、')),checked)
        blueprint = null
      }
    }
    let freshBlueprint = false
    let bpCall = null
    // 断点恢复：从 BLUEPRINT step detail 取回 change_set_id 与草稿设定块，不重复建变更组、不重复计费。
    // 不只认 DONE：崩溃前 patchStepDetail 落下的 staged 标记同样可信（只有 stage 成功后才写）。
    let changeSetId = Number(bpDetail.change_set_id) || 0
    let canonBlock = String(bpDetail.canon_block || '')
    let canonStagedCount = Number(bpDetail.canon_changes_count) || 0
    let canonStageMarker = bpDetail.canon_stage && typeof bpDetail.canon_stage === 'object' ? bpDetail.canon_stage : null
    // 提示词在 stage 拒绝后还要复用（带校验错误重生蓝图一次），因此放在 if (!blueprint) 外构建。
    const blueprintPrompt = buildBlueprintPrompt({
      contextText: ctx.text, chapter: chapterCtx, run, prev: prevBrief, mandatoryBlock: mandatoryBlock.text,
      factBlock: factBlockText,
      narrative: ctx.narrative_blocks || null,
      genreContract: ctx.genre_contract || null,
      canonFeedback: ctx.canon_feedback || null,
      canonEnabled: canonActive,
    })
    const blueprintSystem = '你是长篇小说的结构编辑，只输出 JSON。'
    // 只对本轮模型的新输出补全。旧蓝图可能来自其他挂靠，恢复时仍逐项验证。
    const parseFresh = text => {
      const live = ctx.stage_info
      const trusted = run.plan?.outline_mode && live?.strict && live.diagnostic==='ok' &&
        live.id===chapterCtx.plotline_id && run.plan.chapters.some(c=>c.chapter_id===chapterId && !c.skip && c.plotline_id===live.id)
      const parsed = this.#parseBlueprint(text, trusted ? live.id : 0)
      if (parsed.plotline_id_source==='verified_plan') {
        this.#emit(runId,{type:'warning',status:this.store.getRun(runId).status,stage:'BLUEPRINT',chapter_id:chapterId,
          message:`第 ${planned.index} 章蓝图漏填剧情线编号，已按确认计划与当前挂靠补入 #${live.id}，继续校验目标和设定变更。`})
      }
      return parsed
    }
    if (!blueprint) {
      this.#stage(runId, 'BLUEPRINT', chapterId, `第 ${planned.index} 章：生成蓝图`)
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
      blueprint = parseFresh(bp.text)
      // ── P4/P0-2 蓝图校验（纯函数，零调用：越界 + 回看上一章 + 数量/状态矛盾措辞）──
      // 无 goal 时不再整段跳过：仍做蓝图/上章事实校验；只有蓝图与目标都为空才 skipped。
      const scope = validateBlueprintScope({ blueprint, plan: run.plan, planned: chapterCtx, prev: prevBrief })
      if (!scope.ok) {
        const hitText = stageFailureText(scope) ? '，'+stageFailureText(scope) : scope.hits.length ? `；提前实现了第 ${scope.hits.map((h) => h.index).join('、')} 章的目标` : ''
        this.store.addDecision({
          runId, chapterId, decision: 'BLUEPRINT_SCOPE_RETRY',
          reason: `第 ${planned.index} 章蓝图未通过校验（${scope.codes.join('、')}${hitText}）：带【越界纠正】块重生 1 次`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
          message: `第 ${planned.index} 章蓝图未通过校验（${scope.codes.join('、')}${hitText}）：已记入决策账本，带纠正块重生 1 次`,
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
        const retriedBlueprint = parseFresh(bpRetry.text)
        const retriedScope = validateBlueprintScope({ blueprint: retriedBlueprint, plan: run.plan, planned: chapterCtx, prev: prevBrief })
        if (!retriedScope.ok) {
          // 二次仍越界 → 停下。这是方案里「暂停」的等价表达：沿用既有 BLOCKED + failure_code 机制，
          // **不新增状态机步骤**。
          // 文案必须**可执行**（C1 复核）：`run.plan` 在 createRun 时已冻结进 plan_json，向导在确认后
          // 就是 CONSUMED——"去改章节计划"没有任何端点能改到这次运行用的计划，所以只给两条真能走的路。
          throw new AutopilotBlock(retriedScope.codes.includes('OUTLINE_STAGE_MISMATCH') ? 'OUTLINE_STAGE_MISMATCH' : 'BLUEPRINT_OUT_OF_SCOPE',
            `第 ${planned.index} 章蓝图连续两次未通过校验（${retriedScope.codes.join('、')}）：已停止。`
            + (stageFailureText(retriedScope)
              ? stageFailureText(retriedScope)+'。本章未调用正文模型。重试沿用原计划，可能计费。'
              : '要么点「重试」按同一份计划再试一次（模型采样可能不同），要么取消本次运行、重开向导把后续章目标写得更具体后重跑。'),
            {
              codes: retriedScope.codes,
              violations: retriedScope.violations,
              hits: retriedScope.hits,
              replays: retriedScope.replays || [],
              contradictions: retriedScope.contradictions || [],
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
    let blueprintCanonChanges = Array.isArray(blueprint?.canon_changes) ? blueprint.canon_changes : []
    let canonStagedNow = false
    if (!changeSetId && blueprintCanonChanges.length > 0) {
      if (typeof this.deps.stageCanonChanges === 'function') {
        let canonRegenerated = false
        // 一次正常登记 + 因确定性校验拒绝时的「带错误反馈重生蓝图」机会。
        for (;;) {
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
            const failCode = String(e?.code || '')
            // 确定性校验拒绝的是「这一份蓝图里的 canon_changes」：不改蓝图重试只会在同一处永远撞回
            // （已保存的蓝图在断点恢复时还会被复用）。与 append 确定性拒绝同口径：不重放无效 changes，
            // 而是带着具体校验错误让模型重生蓝图 1 次；重生仍失败（或错误非确定性）才上抛阻断，
            // 错误码保留，非法设定不会被静默丢弃后继续写正文。
            if (canonRegenerated || !DETERMINISTIC_CANON_APPEND_CODES.includes(failCode)) throw e
            canonRegenerated = true
            this.store.addDecision({
              runId, chapterId, decision: 'BLUEPRINT_CANON_RETRY',
              reason: `第 ${planned.index} 章蓝图 canon_changes 确定性校验失败（${failCode}）：带校验错误重生蓝图 1 次`,
              automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
            })
            this.#emit(runId, {
              type: 'warning', status: this.store.getRun(runId).status, stage: 'BLUEPRINT', chapter_id: chapterId,
              message: `第 ${planned.index} 章蓝图设定变更校验失败（${failCode}）：带纠正反馈重生蓝图 1 次`,
            })
            const canonRetryPrompt = `${blueprintPrompt}\n\n【上次蓝图的 canon_changes 校验失败，请按字段与定位规则修正后重新输出完整 JSON】\n${String(e?.message || e).slice(0, 1000)}`
            this.#assertMandatoryDelivery({ runId, chapterId, stage: 'BLUEPRINT', items: mandatoryItems, prompt: canonRetryPrompt, system: blueprintSystem })
            const bpCanonRetry = await this.#callPaid({
              runId, chapterId, stage: 'BLUEPRINT', signal, retryIndex: 1,
              prompt: canonRetryPrompt, system: blueprintSystem, maxTokens: 2600, reasoningEffort: 'off',
            })
            blueprint = parseFresh(bpCanonRetry.text)
            const canonScope = validateBlueprintScope({ blueprint, plan: run.plan, planned: chapterCtx, prev: prevBrief })
            if (!canonScope.ok) {
              throw new AutopilotBlock(canonScope.codes.includes('OUTLINE_STAGE_MISMATCH') ? 'OUTLINE_STAGE_MISMATCH' : 'BLUEPRINT_OUT_OF_SCOPE',
                `第 ${planned.index} 章蓝图的 canon_changes 校验失败后重生越界（${canonScope.codes.join('、')}）：已停止`+stageFailureText(canonScope),
                { codes: canonScope.codes, violations: canonScope.violations, hits: canonScope.hits })
            }
            await this.deps.saveBlueprint({ run: this.store.getRun(runId), chapterId, blueprint, targetWords: chapterCtx.target_words })
            bpCall = bpCanonRetry
            freshBlueprint = true
            canonStageMarker = null
            blueprintCanonChanges = Array.isArray(blueprint?.canon_changes) ? blueprint.canon_changes : []
            if (!blueprintCanonChanges.length) break
            continue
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
          break
        }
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
        // NS-038：草稿的源正文基线随 PROSE 步骤持久化。恢复旧草稿时提交 CAS 必须用**原基线**，
        // 不能用恢复时读到的当前正文指纹刷新基线（否则暂停期间的人工修改会被旧草稿覆盖）。
        const storedBaseline = proseStep.detail?.source_content_sha256
        const currentSha = String(meta?.content_sha256 || '')
        if (typeof storedBaseline !== 'string') {
          // 历史草稿缺基线：不得用当前指纹补出有效授权 → 明确阻塞，人工稿与 AI 草稿都保留，交作者裁决。
          this.store.addDecision({
            runId, chapterId, decision: 'DRAFT_BASELINE_UNKNOWN',
            reason: `第 ${planned.index} 章断点草稿缺少可信的源正文基线（历史格式）：不得用当前正文指纹补出有效授权，保留人工稿与 AI 草稿待作者裁决`,
            automationScope: 'one_run', evidenceRefs: [`draft:${Number(proseStep.detail.draft_id)}`, `chapter:${chapterId}`],
          })
          this.#emit(runId, {
            type: 'draft_conflict', status: this.store.getRun(runId).status, stage: 'PROSE_GENERATION', chapter_id: chapterId,
            message: `第 ${planned.index} 章：历史草稿缺少源正文基线，已停下等待作者裁决（未覆盖正文）`,
            payload: { code: 'DRAFT_BASELINE_UNKNOWN', draft_id: Number(proseStep.detail.draft_id), chapter_id: chapterId },
          })
          throw new AutopilotBlock('DRAFT_BASELINE_UNKNOWN',
            `第 ${planned.index} 章：历史草稿缺少源正文基线，拒绝用当前正文指纹补出覆盖授权（人工稿与 AI 草稿均已保留）`,
            { chapter_id: chapterId, draft_id: Number(proseStep.detail.draft_id) })
        }
        if (storedBaseline !== currentSha) {
          // 生成草稿后正文被人工修改（例如暂停期间）：旧草稿已过期 → 明确冲突。
          this.store.addDecision({
            runId, chapterId, decision: 'DRAFT_SOURCE_CHANGED',
            reason: `第 ${planned.index} 章旧草稿的源正文已变化（生成时 ${storedBaseline.slice(0, 12)}… → 现在 ${currentSha.slice(0, 12)}…）：草稿已过期，保留人工稿与 AI 草稿待作者裁决`,
            automationScope: 'one_run', evidenceRefs: [`draft:${Number(proseStep.detail.draft_id)}`, `chapter:${chapterId}`],
          })
          this.#emit(runId, {
            type: 'draft_conflict', status: this.store.getRun(runId).status, stage: 'PROSE_GENERATION', chapter_id: chapterId,
            message: `第 ${planned.index} 章：旧 AI 草稿与暂停期间修改的人工稿冲突，已停下（两边都保留）`,
            payload: {
              code: 'DRAFT_STALE_CONTENT', chapter_id: chapterId, draft_id: Number(proseStep.detail.draft_id),
              source_content_sha256: storedBaseline, current_content_sha256: currentSha,
            },
          })
          throw new AutopilotBlock('DRAFT_STALE_CONTENT',
            `第 ${planned.index} 章：生成草稿后正文已被修改，拒绝用旧 AI 草稿覆盖人工稿（人工稿与 AI 草稿均已保留）`,
            { chapter_id: chapterId, draft_id: Number(proseStep.detail.draft_id), source_content_sha256: storedBaseline, current_content_sha256: currentSha })
        }
        // 校验通过：提交 CAS 继续使用原基线（与当前正文一致）。
        chapterCtx.expected_content_sha256 = storedBaseline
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
    // 例外修复（默认 max_rounds=1 后允许的唯一一次额外修复）是否已授予：断点恢复后不得重复授予。
    let exceptionRepairUsed = proseStep?.detail?.exception_repair_used === true
    // 修复历史（每轮改了什么、剩余什么）与问题指纹记录：状态页可解释 + 断点恢复后仍能识别重复问题。
    const repairHistory = Array.isArray(proseStep?.detail?.repair_history)
      ? proseStep.detail.repair_history.slice(-20) : []
    const repairProblemAttempts = Array.isArray(proseStep?.detail?.repair_problem_attempts)
      ? proseStep.detail.repair_problem_attempts.slice(-20) : []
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
          // NS-038：草稿的源正文基线（生成时读到的正文指纹）随步骤持久化，恢复时提交 CAS 用它而不是当前指纹。
          source_content_sha256: String(chapterCtx.expected_content_sha256 || ''),
          repairs_used: repairsUsed,
          dsh_repair_attempts: dshRepairAttempts,
          dsh_attempted_fingerprints: dshAttemptedFingerprints.slice(),
          dsh_applied_fingerprints: dshAppliedFingerprints.slice(),
          advisory_repair_used: advisoryRepairUsed,
          exception_repair_used: exceptionRepairUsed,
          repair_history: repairHistory.slice(-20),
          repair_problem_attempts: repairProblemAttempts.slice(-20),
        },
      })
    }
    // 约束前置：生成 / 修复 / DSH 修复共用同一份条款目录（同 id、同措辞），并在调用前校验送达。
    const chapterConstraints = writingConstraintCatalog()
    const assertConstraintDelivery = (stage, prompt) => this.#assertConstraintDelivery({
      runId, chapterId, stage, constraintList: chapterConstraints, prompt,
    })
    let gates = null
    if (!prose) {
      this.#stage(runId, 'PROSE_GENERATION', chapterId, `第 ${planned.index} 章：生成正文`)
      const prosePrompt = buildProsePrompt({
        contextText: ctx.text, blueprint, chapter: chapterCtx, run,
        style: (run.plan && run.plan.style) || null,
        mandatoryBlock: mandatoryBlock.text,
        factBlock: factBlockText,
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
        canonFeedback: ctx.canon_feedback || null,
        canonBlock,
        canonEnabled: canonActive,
        constraintList: chapterConstraints,
      })
      const proseSystem = '你是这部长篇小说作者，只输出章节正文。'
      this.#assertMandatoryDelivery({ runId, chapterId, stage: 'PROSE_GENERATION', items: mandatoryItems, prompt: prosePrompt, system: proseSystem })
      assertConstraintDelivery('PROSE_GENERATION', prosePrompt)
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
          source_content_sha256: String(chapterCtx.expected_content_sha256 || ''),
          dsh_repair_attempts: dshRepairAttempts,
          // 从既有明细恢复的计数/指纹必须原样写回：初稿分支之前写死 []，会把恢复出来的
          // DSH 指纹（含 P3-08 的 applied→attempted 归并结果）在初稿落库时抹掉。
          dsh_attempted_fingerprints: dshAttemptedFingerprints.slice(),
          dsh_applied_fingerprints: dshAppliedFingerprints.slice(),
          advisory_repair_used: advisoryRepairUsed,
          exception_repair_used: exceptionRepairUsed,
          repair_history: repairHistory.slice(-20),
          repair_problem_attempts: repairProblemAttempts.slice(-20),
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
    // ── P0-2（C3 方案 B）：AI_REVIEW 前移到 COMMIT 之前（与 QUALITY_CHECK 并列）──
    // 外层次数：门禁/建议修复完成后做语义复核；逐字校验通过的 major 发现映射为
    // SEMANTIC_REVIEW_MAJOR 注入下一轮阻断修复循环（共享 repairs_used / 回滚 / 复验），
    // 修复后再复核。review 未开启时外层只跑一轮，行为与原实现逐调用一致。
    const reviewEnabled = run.consent?.flags?.review_enabled === true
    // 上一章末尾 1500 字：与 context 的 story_tail 同源，供复审判断章界承接与重演。
    const reviewPrevTail = String(prevText || '').trim().slice(-1500)
    let pendingReviewIssues = []
    // P0-1/Phase 2：修复前的正文（供 checkFactsAgainstLedger 的 number_check 比较数字变化）；
    // 只有账本启用时才传入 #runGates（无账本时调用参数与旧行为一致）。
    let factBeforeText = ''
    for (;;) {
      // ── 阻断修复循环（原逻辑；额外接收语义复核注入的阻断项）──
      for (;;) {
        if (this.#stopReason(runId)) return this.#stopReason(runId)
        const gateLedgerContext = ledgerContext
          ? { ...ledgerContext, ...(factBeforeText ? { beforeText: factBeforeText } : {}) }
          : null
        const scans = await this.#runGates(runId, chapterId, prose, chapterCtx, signal, prevText, ctx.genre_contract, gateLedgerContext)
        factBeforeText = ''
        gates = scans
        if (pendingReviewIssues.length) {
          // 把上一轮语义复核的 major 发现并入本轮门禁结论（必须重算 ok，避免"明细有 major、ok 却 true"）。
          const injected = pendingReviewIssues
          pendingReviewIssues = []
          scans.quality.issues.push(...injected)
          scans.quality.ok = false
          const blockingAfter = scans.quality.issues.filter((i) => i.severity === 'major' || i.severity === 'critical')
          scans.quality.blocking_count = blockingAfter.length
          gates = scans
          // 把注入后的结论同步回 QUALITY_CHECK 明细，避免"步骤说 DONE、结论里却有 major"的自相矛盾。
          this.store.beginStep({ runId, chapterId, step: 'QUALITY_CHECK', inputHash: sha256(prose) })
          this.store.finishStep({
            runId, chapterId, step: 'QUALITY_CHECK', status: 'FAILED', outputHash: '',
            detail: { ok: false, chars: scans.quality.chars, issues: scans.quality.issues, semantic_review_gate: true },
          })
          if (!initialIssueCodes.includes(SEMANTIC_REVIEW_MAJOR)) {
            initialIssueCodes = [...new Set([...initialIssueCodes, SEMANTIC_REVIEW_MAJOR])]
          }
        }
        if (!firstGateCaptured) {
          firstGateCaptured = true
          const firstCodes = [...new Set((scans.quality.issues || []).map((i) => String(i?.code || ''))
            .filter((code) => code && !OBSERVATION_ADVISORY_CODES.includes(code)))]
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
        // 修复历史补全「这轮修完后还剩什么」：最近一条历史若还没记录 remaining_codes，用本次门禁结论补上并落库。
        if (repairHistory.length) {
          const lastRepair = repairHistory[repairHistory.length - 1]
          if (lastRepair && lastRepair.remaining_codes === undefined) {
            lastRepair.remaining_codes = [...new Set((scans.quality.issues || [])
              .filter((i) => i && !OBSERVATION_ADVISORY_CODES.includes(String(i?.code || '')))
              .map((i) => String(i?.code || '')).filter(Boolean))].sort()
            lastRepair.remaining_blocking = (scans.quality.issues || [])
              .filter((i) => i && (i.severity === 'major' || i.severity === 'critical')).length
            try { persistProseStep({ begin: false, patchDetail: { repair_history: repairHistory.slice(-20) } }) } catch { /* 明细补写失败不阻断门禁 */ }
          }
        }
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
          // 仍有正确性阻断：默认 maxRounds=1 后允许**唯一一次**例外修复，但只在上一次修复确实消除了
          // 至少一条原阻断（有进展）时授予；无进展/已用过/未授权都直接阻塞，省一次付费调用。
          if (maxRepairs > 0 && !exceptionRepairUsed) {
            const blockingSigs = blockingIssueSignatures(scans.quality.issues)
            const lastAttempt = [...repairProblemAttempts].reverse().find((a) => a && Array.isArray(a.before_signatures))
            const priorSigs = lastAttempt ? lastAttempt.before_signatures.map(String) : null
            // before_signatures 缺失（旧数据 / 首次进入）视为可授予，避免恢复旧明细后永远拿不到例外。
            const progressed = priorSigs === null ? true : priorSigs.some((sig) => !blockingSigs.includes(sig))
            if (progressed) {
              exceptionRepairUsed = true
              this.store.addDecision({
                runId, chapterId, decision: 'QUALITY_EXCEPTION_REPAIR_GRANTED',
                reason: `第 ${planned.index} 章已修复 ${repairsUsed} 次仍有正确性阻断，但上一次修复消除了部分原阻断：授予 1 次例外修复`,
                automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
              })
              try { persistProseStep({ begin: false, patchDetail: { exception_repair_used: true } }) } catch { /* 明细补写失败不阻断 */ }
            } else {
              this.store.addDecision({
                runId, chapterId, decision: 'QUALITY_REPAIR_NO_PROGRESS_STOP',
                reason: `第 ${planned.index} 章已修复 ${repairsUsed} 次仍有正确性阻断，且最近一次修复未消除任何原阻断：不授予例外修复，直接停止`,
                automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
              })
              throw new AutopilotBlock('QUALITY_GATE_FAILED', `第 ${planned.index} 章质检未通过（已修复 ${repairsUsed} 次，无进展：不授予例外修复）`, {
                issues: scans.quality.issues,
                evidence_refs: [`draft:${draftId}`, `context:${ctx.context_id}`],
              })
            }
          } else {
            const why = exceptionRepairUsed ? '例外修复已用' : (maxRepairs > 0 ? '未授权例外修复' : '未授权自动修复或修复次数上限为 0')
            throw new AutopilotBlock('QUALITY_GATE_FAILED', `第 ${planned.index} 章质检未通过（已修复 ${repairsUsed} 次，达上限；${why}）`, {
              issues: scans.quality.issues,
              evidence_refs: [`draft:${draftId}`, `context:${ctx.context_id}`],
            })
          }
        }
        // 重复问题指纹快速终止：上一轮针对同一组阻断问题的修复确实改写了正文，但同样的问题又出现——
        // 再修一次大概率还是同一结果，不再重复付费（正文未变时不触发：既有「同稿不重复改」的循环由预算上限约束）。
        const blockingNow = (scans.quality.issues || []).filter((i) => i && (i.severity === 'major' || i.severity === 'critical'))
        const problemFp = repairProblemFingerprint({ issues: blockingNow })
        const proseHashBeforeRepair = sha256(prose)
        const priorProblem = problemFp ? repairProblemAttempts.find((a) => a && a.fp === problemFp) : null
        if (priorProblem && typeof priorProblem.textHash === 'string' && priorProblem.textHash !== proseHashBeforeRepair) {
          const repeatCodes = [...new Set(blockingNow.map((i) => String(i?.code || '')).filter(Boolean))]
          if (styleOnlyBlocking(scans.quality.issues)) {
            styleExceptionCodes = scans.quality.issues.filter((i) => i.severity !== 'minor').map((i) => i.code)
            this.store.addDecision({
              runId, chapterId, decision: 'COMMIT_WITH_STYLE_EXCEPTION',
              reason: `第 ${planned.index} 章同一问题指纹复现（已修 ${repairsUsed} 次），仅剩风格类问题（${repeatCodes.join('、')}）：带标记提交，进审计`,
              automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`, `problem_fingerprint:${problemFp}`],
            })
            this.#emit(runId, {
              type: 'warning', status: this.store.getRun(runId).status, stage: 'QUALITY_EXCEPTION', chapter_id: chapterId,
              message: `第 ${planned.index} 章带风格例外提交：${repeatCodes.join('、')}`,
              payload: { codes: repeatCodes, repeat_problem_fingerprint: problemFp },
            })
            break
          }
          this.store.addDecision({
            runId, chapterId, decision: 'REPAIR_REPEAT_FINGERPRINT_STOP',
            reason: `第 ${planned.index} 章同一问题指纹复现（已修 ${repairsUsed} 次）：上次修复改写了正文（${proseHashBeforeRepair.slice(0, 12)}…）但问题不变（${repeatCodes.join('、')}），提前终止修复，不再重复付费`,
            automationScope: 'one_run',
            evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`, `problem_fingerprint:${problemFp}`],
          })
          throw new AutopilotBlock('QUALITY_GATE_FAILED',
            `第 ${planned.index} 章质检未通过（同一问题指纹复现：上次修复改写了正文但问题未变，提前终止以免重复付费）`,
            {
              issues: scans.quality.issues,
              repeat_problem_fingerprint: problemFp,
              remaining_codes: repeatCodes,
              evidence_refs: [`draft:${draftId}`, `context:${ctx.context_id}`],
            })
        }
        repairsUsed += 1
        if (problemFp) {
          // before_signatures：本轮修复前的阻断签名（与 repairProblemFingerprint 同口径）。
          // 下一次预算用尽时用它判断"这轮修复是否消除了至少一条原阻断"（例外修复只授予有进展者）。
          repairProblemAttempts.push({
            fp: problemFp, textHash: proseHashBeforeRepair, attempt: repairsUsed,
            before_signatures: blockingIssueSignatures(blockingNow),
          })
          if (repairProblemAttempts.length > 20) repairProblemAttempts.splice(0, repairProblemAttempts.length - 20)
        }
        this.#stage(runId, 'REPAIRING', chapterId, repairsUsed > maxRepairs
          ? `第 ${planned.index} 章：定向修复（第 ${repairsUsed} 次，例外修复）`
          : `第 ${planned.index} 章：定向修复（第 ${repairsUsed}/${maxRepairs} 次）`)
        // 门禁失败本身必须留痕：单条 step 行只保留"最后一次"状态，历史失败只在这里能查到。
        // 观察级码（扫描器/叙事候选）不进修复请求与指纹（见 repairIssueList 注释）。
        const repairIssues = repairIssueList(scans.quality.issues)
        this.store.addDecision({
          runId, chapterId, decision: 'QUALITY_REPAIR_REQUESTED',
          reason: `第 ${planned.index} 章质检未通过（第 ${repairsUsed} 次修复）：${repairIssues.map((i) => i.code).join('、')}`,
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
          targetWords: chapterCtx.target_words, issues: repairIssues, continuity: scans.continuity,
        })
        const repairPrompt = buildRepairPrompt({
          text: prose, issues: repairIssues, chapter: chapterCtx,
          mandatoryBlock: mandatoryBlock.text, blueprint, factBlock: factBlockText,
          ticWords: ticWordsOf(run.plan?.style),
          lengthLimit,
          canonEnabled: canonActive,
          canonBlock,
          narrative: ctx.narrative_blocks || null,
          genreContract: ctx.genre_contract || null,
          // P0-2/P0-1：补传章节上下文（为后续事实块注入留接口）；无上下文时 builder 保持旧形状。
          contextText: ctx.text,
          constraintList: chapterConstraints,
        })
        const repairSystem = '你是小说修稿编辑，只输出修好后的完整正文。'
        this.#assertMandatoryDelivery({ runId, chapterId, stage: 'REPAIRING', items: mandatoryItems, prompt: repairPrompt, system: repairSystem })
        assertConstraintDelivery('REPAIRING', repairPrompt)
        const repairBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
        const issueCodes = [...new Set(repairIssues.map((i) => String(i?.code || '')).filter(Boolean))]
        // 指纹 = sha256(run_id, chapter_id, failure_code, 输入正文哈希, 提案哈希)：同指纹每章最多一次 DSH，
        // 防止"同一稿、同一问题"反复把 DSH 预算花在同一个必败的请求上。
        const fingerprint = dshRepairFingerprint({
          runId, chapterId, failureCode: issueCodes.join(','), inputHash: sha256(prose), proposalHash: '',
        })
        let next = ''
        let usedCall = null
        let appliedViaDsh = false
        // 1) DSH 运行时修复优先（仅当宿主接了通道，且指纹未在本章尝试过）
        if (typeof this.deps.callDshRepair === 'function' && !this.dshRepairGate.has(runId) && !dshAttemptedFingerprints.includes(fingerprint)) {
          const dshPrompt = buildDshProseRepairPrompt({
            runId, chapterId,
            workTitle: chapterCtx.work_title || '',
            chapterIndex: Number(chapterCtx.index) || 0,
            chapterTitle: String(chapterCtx.title || ''),
            chapterText: prose,
            targetWords: chapterCtx.target_words,
            issues: repairIssues,
            mandatoryBlock: mandatoryBlock.text,
            factBlock: factBlockText,
            blueprint,
            constraints: '',
            minChars: lengthLimit.minChars,
            maxChars: lengthLimit.maxChars,
            canonEnabled: canonActive,
            genreContract: ctx.genre_contract || null,
            constraintList: chapterConstraints,
          })
          const dshSystem = '你是小说修稿编辑，只输出 JSON。'
          this.#assertMandatoryDelivery({ runId, chapterId, stage: DSH_REPAIR_STAGE, items: mandatoryItems, prompt: dshPrompt, system: dshSystem })
          assertConstraintDelivery(DSH_REPAIR_STAGE, dshPrompt)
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
            temperature: 0.3,
          })
          let repaired = await callRepair('low', repairsUsed)
          next = String(repaired.text || '').trim()
          const truncatedRepair = String(repaired.finish_reason || '') === 'length'
          const repairChars = charCount(next)
          if (!next || truncatedRepair) {
            // 与正文同理：修复阶段 low 思考也会吃满 max_tokens（实测 5155/5400、finish=length，只剩 300 字残稿）；
            // 只在空文本时兜底会让残稿进入质检并反复 SHORT_OF_TARGET，所以截断稿同样关闭思考重发一次。
            const plain = await callRepair('off', repairsUsed + 1)
            const plainText = String(plain.text || '').trim()
            if (plainText && (truncatedRepair || !next || charCount(plainText) >= repairChars)) {
              repaired = plain
              next = plainText
            }
            if (!next || (truncatedRepair && !plainText)) {
              throw new AutopilotBlock('EMPTY_REPAIR', '修复调用返回空正文/截断残稿（关闭思考重试后仍不可用）', { evidence_refs: [`call:${plain.call_id}`] })
            }
          }
          usedCall = repaired
          appliedViaDsh = false
        }
        // P0-1：记下修复前正文，下一轮 #runGates 的事实核对用 beforeText 做数字保留比较（number_check）。
        if (ledgerEnabled) factBeforeText = prose
        const proseCharsBeforeRepair = charCount(prose)
        prose = stripLeadingChapterTitle(next, chapterCtx.title)
        proseCallId = String(usedCall?.call_id || proseCallId)
        // 仅成功且真正被应用为候选正文的 DSH 结果才记 applied 指纹（供断点恢复复用）。
        if (appliedViaDsh) dshAppliedFingerprints.push(fingerprint)
        // 可解释的修复历史：本轮改了什么（字数/哈希/是否变化）、修前问题码；剩余问题由下一轮门禁补齐。
        const proseHashAfterRepair = sha256(prose)
        repairHistory.push({
          attempt: repairsUsed, scope: 'blocking', executor: appliedViaDsh ? 'dsh' : 'model',
          exception_repair: repairsUsed > maxRepairs,
          issue_codes: issueCodes, problem_fingerprint: problemFp,
          before_chars: proseCharsBeforeRepair,
          after_chars: charCount(prose),
          before_sha256: proseHashBeforeRepair, after_sha256: proseHashAfterRepair,
          changed: proseHashBeforeRepair !== proseHashAfterRepair,
        })
        if (repairHistory.length > 20) repairHistory.splice(0, repairHistory.length - 20)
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
          const advisoryRepairIssues = repairIssueList(gates.quality.issues)
          const advisoryLength = repairLengthLimit({
            targetWords: chapterCtx.target_words, issues: advisoryRepairIssues, continuity: gates.continuity,
          })
          const advisoryPrompt = buildRepairPrompt({
            text: prose, issues: advisoryRepairIssues, chapter: chapterCtx,
            mandatoryBlock: mandatoryBlock.text, blueprint, factBlock: factBlockText,
            ticWords: ticWordsOf(run.plan?.style),
            lengthLimit: advisoryLength,
            canonEnabled: canonActive,
            canonBlock,
            narrative: ctx.narrative_blocks || null,
            genreContract: ctx.genre_contract || null,
            contextText: ctx.text,
            constraintList: chapterConstraints,
          })
          const advisorySystem = '你是小说修稿编辑，只输出修好后的完整正文。'
          this.#assertMandatoryDelivery({ runId, chapterId, stage: 'REPAIRING', items: mandatoryItems, prompt: advisoryPrompt, system: advisorySystem })
          assertConstraintDelivery('REPAIRING', advisoryPrompt)
          const advisoryBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
          const advisoryAllCodes = [...new Set(advisoryRepairIssues.map((i) => String(i?.code || '')).filter(Boolean))]
          const advisoryFingerprint = dshRepairFingerprint({
            runId, chapterId, failureCode: advisoryAllCodes.join(','), inputHash: sha256(prose), proposalHash: '',
          })
          let candidate = ''
          let advisoryCall = null
          let advisoryViaDsh = false
          let hardStop = null
          // 建议修复同样 DSH 优先（同一指纹策略）
          if (typeof this.deps.callDshRepair === 'function' && !this.dshRepairGate.has(runId) && !dshAttemptedFingerprints.includes(advisoryFingerprint)) {
            const dshPrompt = buildDshProseRepairPrompt({
              runId, chapterId,
              workTitle: chapterCtx.work_title || '',
              chapterIndex: Number(chapterCtx.index) || 0,
              chapterTitle: String(chapterCtx.title || ''),
              chapterText: prose,
              targetWords: chapterCtx.target_words,
              issues: advisoryRepairIssues,
              mandatoryBlock: mandatoryBlock.text,
              factBlock: factBlockText,
              blueprint,
              constraints: '',
              minChars: advisoryLength.minChars,
              maxChars: advisoryLength.maxChars,
              canonEnabled: canonActive,
              genreContract: ctx.genre_contract || null,
              constraintList: chapterConstraints,
            })
            const dshSystem = '你是小说修稿编辑，只输出 JSON。'
            this.#assertMandatoryDelivery({ runId, chapterId, stage: DSH_REPAIR_STAGE, items: mandatoryItems, prompt: dshPrompt, system: dshSystem })
            assertConstraintDelivery(DSH_REPAIR_STAGE, dshPrompt)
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
              temperature: 0.3,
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
              rescan = await this.#runGates(
                runId, chapterId, candidate, chapterCtx, signal, prevText, ctx.genre_contract,
                ledgerContext ? { ...ledgerContext, beforeText: prose } : null,
              )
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
              gates = await this.#runGates(
                runId, chapterId, prose, chapterCtx, signal, prevText, ctx.genre_contract,
                ledgerContext ? { ...ledgerContext, beforeText: candidate } : null,
              )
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
            const advisoryBeforeHash = sha256(snapshot.prose)
            const advisoryAfterHash = sha256(prose)
            repairHistory.push({
              attempt: repairsUsed, scope: 'advisory', executor: advisoryViaDsh ? 'dsh' : 'model',
              issue_codes: advisoryAllCodes, problem_fingerprint: '',
              before_chars: charCount(snapshot.prose), after_chars: charCount(prose),
              before_sha256: advisoryBeforeHash, after_sha256: advisoryAfterHash,
              changed: advisoryBeforeHash !== advisoryAfterHash,
              reverted: worsenReasons.length > 0,
              remaining_codes: [...new Set((gates.quality.issues || [])
                .filter((i) => i && !OBSERVATION_ADVISORY_CODES.includes(String(i?.code || '')))
                .map((i) => String(i?.code || '')).filter(Boolean))].sort(),
            })
            if (repairHistory.length > 20) repairHistory.splice(0, repairHistory.length - 20)
            try { persistProseStep({ begin: false, patchDetail: { repair_history: repairHistory.slice(-20) } }) } catch { /* 明细补写失败不阻断 */ }
          }
        }
      }
      // ── AI_REVIEW（P0-2/C3 方案 B：前移到 COMMIT 之前，与 QUALITY_CHECK 并列）──
      // 走到这里说明阻断门禁已清、建议项该修的已修过；语义复核看到的是**当前最终候选正文**。
      //   · 未开启 review：直接离开外层循环（原行为，零额外调用）；
      //   · 逐字校验通过的 major 发现 → SEMANTIC_REVIEW_MAJOR 注入下一轮阻断修复循环；
      //   · minor / 未通过逐字校验 / 调用失败 / 输出无法解析 → 只落 review 记录，不阻断提交。
      if (!reviewEnabled) break
      if (this.#stopReason(runId)) return this.#stopReason(runId)
      const aiReview = await this.#runAiReview(runId, chapterId, prose, chapterCtx, blueprint, signal, {
        narrative: ctx.narrative_blocks || null,
        genreContract: ctx.genre_contract || null,
        canonEnabled: canonActive,
      }, {
        chapterIndex: Number(chapterCtx.index) || 0,
        prevTail: reviewPrevTail,
        // P0-1/Phase 2：把账本事实块与语义复核清单/hints 一并带给 AI_REVIEW（无账本时为空/null，提示词不变）。
        factBlock: factBlockText,
        factReview: gates?.facts?.semantic_review || null,
      })
      if (!Array.isArray(aiReview?.major) || aiReview.major.length === 0) break
      pendingReviewIssues = aiReview.major.map((f) => ({
        code: SEMANTIC_REVIEW_MAJOR,
        severity: 'major',
        message: `语义复核 major：${String(f.issue || '复核发现硬伤').slice(0, 160)}（引文：「${String(f.quote || '').slice(0, 80)}」）`,
        quote: String(f.quote || ''),
        issue: String(f.issue || ''),
        impact: String(f.impact || ''),
        rule_id: String(f.rule_id || ''),
        span: f.span && Number.isFinite(Number(f.span.start)) && Number.isFinite(Number(f.span.end))
          ? { start: Number(f.span.start), end: Number(f.span.end) } : null,
        source: 'AI_REVIEW',
      }))
      this.store.addDecision({
        runId, chapterId, decision: 'AI_REVIEW_BLOCKING_FINDINGS',
        reason: `第 ${planned.index} 章语义复核发现 ${pendingReviewIssues.length} 条逐字校验通过的 major 问题：进入阻断修复循环`,
        automationScope: 'one_run', evidenceRefs: [`draft:${draftId}`, `context:${ctx.context_id}`],
      })
      this.#emit(runId, {
        type: 'warning', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
        message: `第 ${planned.index} 章语义复核发现 ${pendingReviewIssues.length} 条 major 硬伤：进入阻断修复循环`,
        payload: { major_count: pendingReviewIssues.length },
      })
    } // 外层 for(;;)：语义复核 major → 回到阻断修复循环；无 major 才真正离开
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
      // 观察级码（扫描器/叙事候选）不是"可自动修复建议项"，不进 auto_fix 的残留码集合；
      // 它们仍完整保留在 QUALITY_CHECK 明细与提交门禁 issues 里供观察误报率。
      .filter((c) => c && !exceptionCodeSet.has(c) && !OBSERVATION_ADVISORY_CODES.includes(c)))].sort()
    const autoFixSummary = {
      attempts: repairsUsed,
      dsh_attempts: dshRepairAttempts,
      exception_repairs: exceptionRepairUsed ? 1 : 0,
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
              text: prose, chapter: chapterCtx, stage:run.plan?.outline_mode ? chapterCtx.plotline_id : 0, wants, maxEvents: proposalCap,
              canonEnabled: canonActive, factBlock: factBlockText,
            }),
            system: '你是小说状态记录员，只输出 JSON。',
            // 带 canon_changes 的输出更长：给足预算（旧路径保持 2200，不改变旧调用参数）。
            maxTokens: canonActive ? 3600 : 2200,
            // 与蓝图同理：JSON 结构阶段关闭思考，避免思考 token 吃掉输出预算导致被截断。
            reasoningEffort: 'off',
            temperature: 0.2,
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
        const dshAvailable = typeof this.deps.callDshRepair === 'function' && !this.dshRepairGate.has(runId)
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
              temperature: 0.2,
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
      if (run.plan?.outline_mode && !permittedPlotlineChanges(canonChanges,chapterCtx.plotline_id))
        throw new AutopilotBlock('OUTLINE_STAGE_MISMATCH','自动设定变更不得改动结构剧情线')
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
      // 事件 kind 不在允许值内：解析端已归一为 event，这里必须留痕（非静默），
      // 否则模型输出漂移在账本上会变成从没发生过；该条 summary 与其它字段原样入账。
      const normalizedKinds = (Array.isArray(parsed.kind_fixes) ? parsed.kind_fixes : [])
        .map((x) => ({ index: Number(x?.index) || 0, kind: String(x?.kind ?? '').slice(0, 40) }))
        .slice(0, 8)
      if (normalizedKinds.length) {
        const desc = normalizedKinds.map((k) => `#${k.index + 1}「${k.kind}」`).join('、')
        this.store.addDecision({
          runId, chapterId, decision: 'STATE_PROPOSAL_KIND_NORMALIZED',
          reason: `状态提案事件 kind 不在允许值（event/foreshadow/relationship/state）内：${desc} 已归一为 event 并入账（summary 与其它字段原样保留，非静默）`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`, `call:${extraction.call_id}`],
        })
        this.#emit(runId, {
          type: 'warning', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
          message: `第 ${planned.index} 章：状态提案事件 kind 非法（${desc}），已归一为 event 并入账（事实未裁剪）`,
          payload: { normalized_kinds: normalizedKinds },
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
        normalized_kinds: normalizedKinds,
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
    // ── 事实账本并入（P0-1 / Phase 2，接口 §4）──
    // 最终正文通过门禁后：确定性抽取本章候选 + check.pending_entries（相反新规则，已是 pending_author），
    // 经 normalizeLedgerEntries 证据核验后 mergeLedger 并入既有账本；pending_author 保留但不生效不注入。
    // 只有宿主接了 loadFactLedger 才走账本流程（缺省时旧命令/digest 字段集合逐字节不变）；
    // 空账本且本章没有可入账事实（merged.entries 为空）时不带 fact_ledger 字段。
    let factLedgerCommand = null
    if (ledgerEnabled) {
      try {
        const extracted = extractLedgerCandidates([{ chapter_id: chapterId, text: prose }])
        const candidates = Array.isArray(extracted?.candidates) ? extracted.candidates : []
        const pendingFromCheck = Array.isArray(gates?.facts?.pending_entries) ? gates.facts.pending_entries : []
        // rawEntries：当前 proposal schema 未冻结 ledger 输出字段，暂空；check.pending_entries 一并经 normalize 核验。
        const rawEntries = []
        const normalized = normalizeLedgerEntries([...rawEntries, ...pendingFromCheck, ...candidates], {
          chapters: [{ chapter_id: chapterId, text: prose }],
        })
        const merged = mergeLedger(previousEntries, normalized.entries)
        const entries = Array.isArray(merged?.entries) ? merged.entries : []
        if (entries.length > 0) {
          factLedgerCommand = {
            entries,
            summary: {
              entries: entries.length,
              effective: entries.filter((e) => e && e.status === 'effective').length,
              pending: entries.filter((e) => e && e.status === 'pending_author').length,
              conflicts: Array.isArray(merged?.conflicts) ? merged.conflicts.length : 0,
            },
          }
        }
        if (factLedgerCommand && factLedgerCommand.summary.pending > 0) {
          this.store.addDecision({
            runId, chapterId, decision: 'FACT_LEDGER_PENDING_AUTHOR',
            reason: `第 ${planned.index} 章事实账本并入后有 ${factLedgerCommand.summary.pending} 条 pending_author（不生效、不注入；账本冲突 ${factLedgerCommand.summary.conflicts} 条）：待作者确认，不静默覆盖旧事实`,
            automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
          })
        }
      } catch (e) {
        this.store.addDecision({
          runId, chapterId, decision: 'FACT_LEDGER_MERGE_FAILED',
          reason: `第 ${planned.index} 章事实账本并账失败：${String(e?.message || e).slice(0, 160)}（拒绝提交：不能丢弃或覆盖既有账本）`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${chapterId}`],
        })
        throw new AutopilotBlock('FACT_LEDGER_MERGE_FAILED',
          `第 ${planned.index} 章事实账本并入失败：拒绝提交`,
          { code: String(e?.code || ''), error: String(e?.message || e).slice(0, 200) })
      }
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
      // P0-1/Phase 2：可选事实账本（仅非空时带；无 deps/无内容时旧命令字段集合不变）。
      ...(factLedgerCommand ? { fact_ledger: factLedgerCommand } : {}),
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
        // 事实账本摘要（仅账本启用且有并入内容时写入；旧运行/旧路径 COMMIT detail 字段不变）。
        ...(factLedgerCommand ? { fact_ledger: factLedgerCommand.summary } : {}),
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

    // P0-2（C3 方案 B）：AI_REVIEW 已前移到 COMMIT 之前（见 #runChapter 的外层门禁循环）。
    // 这里不再做提交后复审：已提交章节不重复调用模型；旧 run 已提交章按 COMMIT DONE 跳过。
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
      // P0-2 蓝图回看校验：上一章的 must_include 同样是"已完成动作/情节"的来源，一并带入；
      // 输出给提示词的 prev 仍只读 goal/beats/hook/tail，不改变蓝图提示词旧字段语义。
      must_include: Array.isArray(bp?.must_include) ? bp.must_include.slice(0, 8).map((m) => String(m).slice(0, 120)) : [],
      hook: String(bp?.hook || ''),
      tail: text.trim().slice(-600),
    }
  }

  /**
   * AI_REVIEW（P0-2 / C3 方案 B：COMMIT 之前的语义复核门禁；调用方见 #runChapter 外层循环）。
   *
   * 返回 `{reused, called, ok, verdict, findings, major}`：
   *   · `major` 只包含**逐字校验通过**的 major 发现（verifiedSemanticMajorFindings 判定），
   *     调用方把它映射为 SEMANTIC_REVIEW_MAJOR 注入阻断修复循环；
   *   · 逐字校验不通过/过短的 major、全部 minor、输出无法解析、调用失败都**不阻断**提交；
   *   · 断点恢复：已有 AI_REVIEW 步骤 DONE 且 input_hash === sha256(text) 时直接复用结果，
   *     不重复调用模型、不重复落审稿表（崩溃在复审后/提交前不会二次计费）。
   */
  async #runAiReview(runId, chapterId, text, chapterCtx, blueprint, signal, canonContext = null, reviewExtras = {}) {
    const textHash = sha256(text)
    const explicitIndex = Number(reviewExtras?.chapterIndex)
    const chapterIndex = Number.isFinite(explicitIndex) && explicitIndex > 0
      ? explicitIndex
      : (Number(chapterCtx?.index) || 0)
    const prevTail = String(reviewExtras?.prevTail || '').trim().slice(-1500)
    // 断点复用：同一份正文（sha256 相同）的复审结果已落库时不再调用模型。
    // 只认 DONE + 同哈希 + 合法 findings：文字被修复/建议修复改过（哈希变化）就必须重新复核。
    const stored = this.store.getStep(runId, chapterId, 'AI_REVIEW')
    if (stored && stored.status === 'DONE' && String(stored.input_hash || '') === textHash
      && stored.detail && typeof stored.detail === 'object' && Array.isArray(stored.detail.findings)) {
      const findings = promoteVerifiedFactualReviewFindings(text, stored.detail.findings)
      const major = verifiedSemanticMajorFindings(text, findings)
      return {
        reused: true, called: false, ok: String(stored.detail.verdict || '') !== 'unparsed',
        verdict: String(stored.detail.verdict || ''), findings, major,
      }
    }
    const reviewOpts = canonContext && typeof canonContext === 'object'
      ? {
        narrative: canonContext.narrative || null,
        genreContract: canonContext.genreContract || null,
        canonEnabled: canonContext.canonEnabled === true,
      }
      : {}
    this.#stage(runId, 'AI_REVIEW', chapterId, `第 ${chapterIndex} 章：AI 复审（提交前语义复核）`)
    this.store.beginStep({ runId, chapterId, step: 'AI_REVIEW', inputHash: textHash })
    try {
      const res = await this.#callPaid({
        runId, chapterId, stage: 'AI_REVIEW', signal,
        prompt: buildReviewPrompt({
          text, chapter: chapterCtx, blueprint, ...reviewOpts, prevTail, chapterIndex,
          factBlock: String(reviewExtras?.factBlock || ''),
          factReview: reviewExtras?.factReview || null,
        }),
        system: '你是网文编辑，只输出 JSON。',
        maxTokens: REVIEW_MAX_TOKENS,
        reasoningEffort: 'off',
        temperature: 0.1,
      })
      const parsed = extractJson(res.text) || null
      // 逐字校验在**原文引文**上做（截短展示前）：不逐字命中的 major 不得成为阻断依据。
      // 解析上限与提示词、阻断汇总共用 REVIEW_FINDINGS_MAX（30），不再按旧的 5 条截断。
      const findings = promoteVerifiedFactualReviewFindings(text, parseReviewFindings(text, parsed))
      const major = verifiedSemanticMajorFindings(text, findings)
      const verdict = parsed ? (parsed.verdict === 'pass' ? 'pass' : 'issues') : 'unparsed'
      // 落工坊审稿表（chapter_reviews）：不落库的复审只活在运行步骤里，
      // 作者在「审稿工作区」看不到，等于功能没被调用。saveReview 缺失时降级为只写步骤。
      let reviewId = null
      if (typeof this.deps.saveReview === 'function') {
        try {
          const saved = await this.deps.saveReview({
            run: this.store.getRun(runId), chapterId, chapterIndex,
            verdict, severity: String(parsed?.severity || ''), summary: String(parsed?.summary || ''),
            findings,
          })
          reviewId = Number(saved?.review_id) || null
        } catch (e) {
          this.#emit(runId, {
            type: 'warning', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
            message: `第 ${chapterIndex} 章复审落库失败（不阻断）：${String(e?.message || e).slice(0, 120)}`,
          })
        }
      }
      this.store.finishStep({
        runId, chapterId, step: 'AI_REVIEW', status: 'DONE', outputHash: sha256(String(res.text || '')),
        detail: {
          verdict, severity: String(parsed?.severity || ''),
          summary: String(parsed?.summary || '').slice(0, 300),
          findings, call_id: res.call_id, review_id: reviewId,
          chapter_index: chapterIndex, major_count: major.length, prev_tail_chars: prevTail.length,
        },
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
        message: `第 ${chapterIndex} 章 AI 复审：${verdict === 'pass' ? '通过' : `${findings.length} 条意见${major.length ? `（major 硬伤 ${major.length} 条）` : ''}`}`,
        payload: { verdict, findings: findings.length, major_count: major.length },
      })
      return { reused: false, called: true, ok: parsed !== null, verdict, findings, major }
    } catch (e) {
      // 复审失败/取消异常仍按**非阻断**记录（旧契约：审稿失败不得卡住正文）；
      // 真正的停止由外层循环的 #stopReason 判定与 #callPaid 的 AbortError 处理。
      this.store.finishStep({
        runId, chapterId, step: 'AI_REVIEW', status: 'FAILED',
        detail: { error: String(e?.message || e).slice(0, 300), code: String(e?.code || ''), chapter_index: chapterIndex },
      })
      this.#emit(runId, {
        type: 'warning', status: this.store.getRun(runId).status, stage: 'AI_REVIEW', chapter_id: chapterId,
        message: `第 ${chapterIndex} 章 AI 复审失败（不阻断）：${String(e?.message || e).slice(0, 120)}`,
      })
      return { reused: false, called: true, ok: false, verdict: 'failed', findings: [], major: [] }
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

  #parseBlueprint(text, verifiedStage = 0) {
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
    // 明示的 null、0、非法值或其他阶段字段均不得自动改写为正确 ID。
    const hasId = Object.hasOwn(parsed,'plotline_id')
    const canFill = verifiedStage && !hasId && !['stage_id','stageId','plotlineId','plotline','stage'].some(k=>Object.hasOwn(parsed,k))
      && typeof parsed.goal==='string' && parsed.goal.trim() && Array.isArray(parsed.beats)
      && parsed.beats.some(b=>typeof b==='string' && b.trim())
    return {
      ...(hasId ? {plotline_id:plotlineNumber(parsed.plotline_id)}
        : canFill ? {plotline_id:verifiedStage,plotline_id_source:'verified_plan'} : {}),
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

  /**
   * 约束前置的送达校验（与必达约束同形态）：调用生成/修复模型之前，在**最终 prompt** 上核对
   * 「写前约束对照」块逐条都在。缺块就停在这里（不调用、不花 token），不把失败拖到质检阶段才发现。
   */
  #assertConstraintDelivery({ runId, chapterId, stage, constraintList, prompt }) {
    const ids = missingConstraintDeliveries(prompt, constraintList)
    if (!ids.length) return
    this.store.addDecision({
      runId, chapterId, decision: 'CONSTRAINT_NOT_DELIVERED',
      reason: `${stage}：写前约束对照未完整送达（${ids.join('、')}）——未发起付费调用`,
      automationScope: 'one_run', evidenceRefs: ids.map((id) => `constraint:${id}`),
    })
    throw new AutopilotBlock(
      'CONSTRAINT_NOT_DELIVERED',
      `${stage} 的写前约束未完整送达（${ids.join('、')}）。已停止，未发起付费调用。`,
      { stage, ids },
    )
  }

  async #runGates(runId, chapterId, text, chapterCtx, signal, prevText = '', genreContract = null, ledgerContext = null) {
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
    // P0-2：既有扫描器（scanEditing / narrative-scan）产物映射为观察级 minor。
    // 先观察误报率：不阻断、不注册进 ADVISORY_FIXABLE_CODES（不触发付费建议修复）、
    // 也不进 auto_fix.remaining_codes（见下方 remainingCodes 过滤）。
    for (const scanIssue of scanAdvisoryIssues(text, { genre: String(genreContract?.genre || 'general') })) {
      quality.issues.push(scanIssue)
    }
    // P0-1/Phase 2：提交前事实核对闸（确定性部分）。只有宿主接了 loadFactLedger（ledgerContext 非 null）才跑；
    // 冲突 → FACT_LEDGER_CONFLICT（major，不带 tier:'style'：correctness 类）走有界定向修复；
    // 语义部分由 check.semantic_review 交给 AI_REVIEW 统一清单复核。
    let facts = null
    if (ledgerContext) {
      try {
        const check = checkFactsAgainstLedger({
          text,
          entries: Array.isArray(ledgerContext.entries) ? ledgerContext.entries : [],
          chapterId,
          chapterIndex: Number(ledgerContext.chapterIndex ?? chapterCtx?.index) || 0,
          ...(typeof ledgerContext.beforeText === 'string' && ledgerContext.beforeText
            ? { beforeText: ledgerContext.beforeText }
            : {}),
        })
        facts = check
        if (check.blocking && Array.isArray(check.conflicts) && check.conflicts.length) {
          const conflicts = check.conflicts.slice(0, 8)
          const describe = (c) => {
            const row = c && typeof c === 'object' ? c : {}
            return `${row.subject}/${row.attribute}（${row.subtype}）：账本=${shortOutline(row.expected, 40)}，草稿=${shortOutline(row.found, 40)}，引文「${String(row.quote || '').slice(0, 80)}」`
          }
          quality.issues.push({
            code: FACT_LEDGER_CONFLICT_CODE,
            severity: 'major',
            message: `事实账本冲突 ${check.conflicts.length} 条：${conflicts.map(describe).join('；').slice(0, 900)}`,
            conflicts,
            quote: String(conflicts[0]?.quote || ''),
          })
        }
      } catch (e) {
        if (e && e.name === 'AutopilotBlock') throw e
        // 事实核对本身没跑成不能当通过（fail-closed）：停在安全检查点并保留原因。
        throw new AutopilotBlock('FACT_LEDGER_CHECK_FAILED',
          `第 ${chapterCtx.index} 章事实账本核对失败：${String(e?.message || e).slice(0, 160)}`,
          { code: String(e?.code || '') })
      }
    }
    // ⚠ `ok` 必须由**最终** issues 决定。历史 bug：`evaluateChapterQuality` 先算好 ok，
    // 之后才把上面两类问题 push 进去，于是"明细里有 major、ok 却是 true"——循环据此 break，
    // 服务端又信任 ok，提交门禁里"major 阻断"的契约被静默绕过（明细与结论自相矛盾）。
    // 这里统一重算一次，让 issues 成为唯一事实来源。
    const blockingIssues = quality.issues.filter((i) => i.severity === 'major' || i.severity === 'critical')
    quality.ok = blockingIssues.length === 0
    quality.blocking_count = blockingIssues.length
    // P2-1：未登记的 minor 码不得静默当成"通过"。所有真实产出码都必须在
    // ADVISORY_FIXABLE_CODES（建议可修）或 OBSERVATION_ADVISORY_CODES（观察级）登记；
    // 新码忘登记时 fail-closed 停下，避免"不明码被无视后照常提交"。
    const unregisteredMinor = unregisteredMinorIssueCodes(quality.issues)
    if (unregisteredMinor.length > 0) {
      throw new AutopilotBlock('UNREGISTERED_QUALITY_CODE',
        `第 ${chapterCtx.index} 章质检出现未登记错误码（${unregisteredMinor.join('、')}）：拒绝把未知码当成可修或可过`,
        { codes: unregisteredMinor })
    }
    this.store.beginStep({ runId, chapterId, step: 'QUALITY_CHECK', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'QUALITY_CHECK',
      status: quality.ok ? 'DONE' : 'FAILED',
      outputHash: quality.ok ? sha256(text) : '',
      detail: {
        ok: quality.ok, chars: quality.chars, issues: quality.issues,
        // 事实核对结果随质检明细落库（仅账本启用时出现；旧形状不变）。
        ...(facts ? {
          fact_ledger: {
            ok: facts.ok === true, code: String(facts.code || ''),
            conflicts: Array.isArray(facts.conflicts) ? facts.conflicts.length : 0,
            pending: Array.isArray(facts.pending_entries) ? facts.pending_entries.length : 0,
            number_check: facts.number_check || null,
          },
        } : {}),
      },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'QUALITY_CHECK', chapter_id: chapterId,
      message: quality.ok
        ? `第 ${chapterCtx.index} 章：质量检查通过（${quality.chars} 字）`
        : `第 ${chapterCtx.index} 章：质量检查未通过（${quality.issues.map((i) => i.code).join('、')}）`,
      payload: { issues: quality.issues },
    })
    return { redlines, continuity, quality, facts }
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
    throttleDelta = false,
    reasoningEffort = '', executor = 'model', repairKind = '', repairContext = null,
    temperature = null,
  }) {
    const run = this.store.getRun(runId)
    if (!run) throw new AutopilotBlock('RUN_NOT_FOUND', 'run 不存在')
    // NS-042 暂停闸：预占与派发之前先看最新运行状态/终止信号；已暂停/取消的运行不得再发新请求。
    const stopBeforeReserve = this.#stopReason(runId)
    if (stopBeforeReserve) {
      throw new AutopilotBlock(stopBeforeReserve === 'paused' ? 'RUN_PAUSED' : 'RUN_CANCELLED',
        `运行已${stopBeforeReserve === 'paused' ? '暂停' : '取消'}：不再发起新的付费调用`, { reason: stopBeforeReserve })
    }
    if (signal && signal.aborted) {
      const err = new Error('aborted'); err.name = 'AbortError'; throw err
    }
    // 计费口径按执行器区分：DSH 运行时修复不回传 usage，但实际会消耗模型调用，
    // 所以按基准模型 `run.model || 'deepseek-flash'` 保守预占并估算，实际费用保持未知。
    const billingModel = executor === 'dsh' ? (run.model || 'deepseek-flash') : (run.model || '')
    const priced = this.deps.priceTable ? this.deps.priceTable() : null
    // NS-017：最高单价 × 请求上界（输入按 UTF-8 字节上界、输出按本次 max_tokens）预占，不再用最近 usage 外推。
    const reserveInfo = estimateReserve({
      model: billingModel, priceTable: priced, chars: String(prompt || '').length + String(system || '').length, maxTokens,
    })
    const allowUnpriced = run.consent?.allow_unpriced_model === true || (run.plan?.estimate?.status === 'unknown' && run.consent?.accepted_unpriced === true)
    if (!reserveInfo.ok && !allowUnpriced) {
      throw new AutopilotBlock('COST_UNVERIFIABLE', `模型「${billingModel}」在价格表 ${priced?.version || 'unknown'} 里没有价格（${reserveInfo.reason}）：无法证明预算内，已阻止新的付费调用`, { reason: reserveInfo.reason })
    }
    // DSH 通道未接线时不能悄悄退回 callModel：那会把"本该走 DSH 的修复"花到直连模型上。
    // 它在任何记账之前拒绝（属于前置门禁，不产生 usage 行）。
    if (executor === 'dsh' && typeof this.deps.callDshRepair !== 'function') {
      throw new AutopilotBlock('DSH_REPAIR_UNAVAILABLE', `DSH 运行时修复通道未接线（${stage}）：拒绝发起修复调用`)
    }

    const callId = `call-${sha256(`${runId}:${chapterId}:${stage}:${Date.now()}:${Math.random()}`).slice(0, 16)}`
    const startedAt = new Date().toISOString()
    const requestHash = sha256(stableStringify({
      stage, model: billingModel, max_tokens: Number(maxTokens) || 0, executor,
      system_chars: String(system || '').length, prompt_sha256: sha256(String(prompt || '')),
    }))
    const reserveMicros = reserveInfo.ok ? Number(reserveInfo.reserve_micros) : null
    // NS-014/015/042：出站前**同步**检查次数/预算并落库预占（RESERVED），之后才允许派发。
    try {
      this.store.reserveAttempt({
        callId, runId, workId: run.work_id, chapterId,
        stage, channel: executor === 'dsh' ? 'dsh' : run.channel, provider: '',
        model: billingModel, reasoningEffort: reasoningEffort || run.reasoning_effort || '',
        requestHash, priceTableVersion: priced?.version || '',
        reservedCostMicros: reserveMicros, startedAt, retryIndex,
        apiCallLimit: run.api_call_limit,
        budgetLimitMicros: allowUnpriced ? 0 : Math.max(0, Number(run.budget_limit_micros) || 0),
        pauseNearBudget: run.consent?.flags?.pause_near_budget !== false,
        allowUnknownReserve: allowUnpriced,
      })
    } catch (e) {
      const rawCode = String(e?.code || 'ATTEMPT_RESERVE_FAILED')
      const code = ['API_CALL_LIMIT_REACHED', 'BUDGET_REACHED', 'BUDGET_EXCEEDED', 'COST_UNVERIFIABLE'].includes(rawCode)
        ? rawCode : 'ATTEMPT_RESERVE_FAILED'
      throw new AutopilotBlock(code, String(e?.message || e), e?.detail || null)
    }
    // 预占之后、派发之前再次核对暂停闸（作者可能在前序等待期间暂停）：未派发 → 释放预占。
    const stopAfterReserve = this.#stopReason(runId)
    if (stopAfterReserve || (signal && signal.aborted)) {
      this.store.releaseAttempt(callId)
      if (signal && signal.aborted && !stopAfterReserve) {
        const err = new Error('aborted'); err.name = 'AbortError'; throw err
      }
      throw new AutopilotBlock(stopAfterReserve === 'paused' ? 'RUN_PAUSED' : 'RUN_CANCELLED',
        `运行已${stopAfterReserve === 'paused' ? '暂停' : '取消'}：已释放预占，未派发请求`, { reason: stopAfterReserve })
    }
    // 派发标记（出站前落库）：从这一刻起若进程中断，该尝试会被判为"可能已发送"（UNRESOLVED），不得自动重发。
    const dispatched = this.store.markAttemptDispatched(callId)
    if (!dispatched) {
      throw new AutopilotBlock('ATTEMPT_STATE_INVALID', `在途尝试预占状态异常（${callId}）：拒绝派发`)
    }
    const t0 = this.clock()
    // 正文流式 delta 节流：旧实现传了 throttleDelta:true 但 #callPaid 没接这个参数，模型每个 token
    // 都会触发一次 onDelta → #emit → INSERT ocb_events + 多次 COUNT/SUM（实测一次运行 7654 条
    // delta 事件；UI 事件日志被“第 N 章正文生成中”刷屏）。这里按最小间隔限流，并在调用成功后
    // 补一条收尾进度，保证最终字数准确。
    const rawOnDelta = typeof onDelta === 'function' ? onDelta : null
    let lastDeltaEmitAt = -Infinity
    const throttledOnDelta = rawOnDelta
      ? (delta, acc) => {
        if (!throttleDelta) { rawOnDelta(delta, acc); return }
        const at = this.clock()
        if (at - lastDeltaEmitAt < DELTA_EVENT_MIN_INTERVAL_MS) return
        lastDeltaEmitAt = at
        rawOnDelta(delta, acc)
      }
      : null
    try {
      const args = {
        run: this.store.getRun(runId),
        chapterId, stage, prompt, system, maxTokens, signal, onDelta: throttledOnDelta,
        // 只有 JSON 结构类阶段才显式降思考：默认 high 会把思考 token 也计入 max_tokens，
        // 导致"输出 1400 = max_tokens"被截断（2026-11-17 实测蓝图首跑即中）。
        reasoningEffort: reasoningEffort || undefined,
        ...(temperature !== null && Number.isFinite(Number(temperature)) ? { temperature: Number(temperature) } : {}),
        meta: { call_id: callId, retry_index: retryIndex },
        repairKind, repairContext,
      }
      const result = executor === 'dsh'
        ? await this.deps.callDshRepair(args)
        : await this.deps.callModel(args)
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(result?.usage)
      const priceTable = this.deps.priceTable ? this.deps.priceTable() : null
      // NS-017/018：按调用开始时刻解析时段价；不完整/矛盾 usage → unknown（actual null、保留预占估算）。
      const pricedCost = computeCostMicros(result?.model || billingModel, usage, priceTable, {
        provider: result?.provider || '', at: startedAt,
      })
      const channel = result?.channel || (executor === 'dsh' ? 'dsh' : run.channel)
      const provider = result?.provider || (executor === 'dsh' ? 'dsh' : '')
      // 在途调用只结算一次：settleAttempt 只接受 RESERVED/DISPATCHED，重复结算返回 alreadySettled。
      this.store.settleAttempt(callId, {
        channel, provider, model: result?.model || billingModel,
        // NR-24：账本记实际调用参数（本次显式 reasoningEffort 优先，其次 run 级默认），不是只记 run 级默认。
        reasoning_effort: reasoningEffort || run.reasoning_effort || '',
        finished_at: new Date().toISOString(), duration_ms: duration,
        success: true, finish_reason: String(result?.finish_reason || ''), ...usage,
        price_table_version: priceTable?.version || priced?.version || '',
        // DSH 的 usage 为 null 时 normalizeUsage 给 usage_available=0 / PROVIDER_NO_USAGE，
        // computeCostMicros 返回 USAGE_UNAVAILABLE → 按预占估算记账（estimated），actual 保持 null。
        estimated_cost_micros: pricedCost.status === 'known' ? null : reserveMicros,
        actual_cost_micros: pricedCost.status === 'known' ? Number(pricedCost.cost_micros) : null,
        error_code: pricedCost.status === 'known' ? '' : pricedCost.reason,
        price_period: pricedCost.price_period || '', cost_raw_units: pricedCost.cost_raw_units || '',
      })
      this.#emitUsage(runId)
      // 流式进度收尾：节流可能吞掉最后一次 delta，成功后按最终文本补一条，字数显示才不会停在中间值。
      if (rawOnDelta && throttleDelta) {
        try { rawOnDelta('', String(result?.text || '')) } catch { /* 收尾进度失败不影响调用结果 */ }
      }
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
      // NR-08：DSH 通道不可用/槽满/关闭 = 根本没发起付费调用 → 释放预占并删除该行
      // （不写失败 usage、不占调用次数与预算）；原样回抛给调用方（按「DSH 未尝试」处理）。
      if (executor === 'dsh' && DSH_UNAVAILABLE_CODES.has(String(e?.code || ''))) {
        this.store.releaseAttempt(callId, { fromDispatched: true })
        throw e
      }
      const duration = Math.max(0, this.clock() - t0)
      const usage = normalizeUsage(null)
      const failureChannel = executor === 'dsh' ? 'dsh' : run.channel
      const failureProvider = executor === 'dsh' ? 'dsh' : ''
      // NS-014/018：失败尝试也结算一次（占次数；用量未知 → actual 保持 null、保留预占估算）。
      this.store.settleAttempt(callId, {
        channel: failureChannel, provider: failureProvider, model: billingModel,
        reasoning_effort: reasoningEffort || run.reasoning_effort || '',
        finished_at: new Date().toISOString(), duration_ms: duration,
        success: false, ...usage, finish_reason: '', usage_unknown_reason: 'CALL_FAILED',
        price_table_version: priced?.version || '',
        estimated_cost_micros: reserveMicros, actual_cost_micros: null,
        error_code: String(e?.code || 'MODEL_CALL_FAILED'),
      })
      this.#emitUsage(runId)
      if (e && e.name === 'AbortError') throw e
      throw new AutopilotBlock('MODEL_CALL_FAILED', `模型调用失败（${stage}）：${e?.message || e}`, {
        call_id: callId, executor, cause_code: String(e?.code || ''),
      })
    }
  }

  /**
   * 整书一致性审读（任务书 §C；纯模块见 book-audit.mjs）。
   *
   * 契约（每条都对应一个真实失效模式）：
   *   · 只在本次 run 授权开启（consent.flags.book_audit_enabled === true）时由 #loop 调用；
   *   · 只审本次导出的已提交章节：plan 顺序、COMMIT DONE、当前章节标题、plainText(rawContent(id))——
   *     与 preview/导出的章节集合、顺序、文本来源同源（content_hash 才能与视图对齐）；
   *   · 每次 run 最多一次自动调用：已有 BOOK_AUDIT 步骤（任何状态，含 INTERRUPTED/RUNNING）绝不再调模型，
   *     恢复/重启/重试都不重复计费；
   *   · 超限（>60000 字符）或空章不调用模型，步骤 SKIPPED（code=TOO_LARGE/NO_CHAPTERS）；成功 DONE；
   *     模型失败/解析失败/预算不足/调用次数上限都是普通失败：步骤 FAILED + 短错误码，不重试、
   *     不阻断后续、不改章节/回执/运行状态，继续进入 #finalReview；
   *   · 中止（AbortError/暂停/取消）不当普通失败吞掉：交回 #loop 按现有暂停/取消语义收尾。
   *
   * @param {string} runId
   * @param {AbortSignal} signal
   * @returns {Promise<null|'paused'|'cancelled'>} 非 null 表示应停止并交给 #loop 的 #finishStop
   */
  /**
   * 第 1 步：收集本次导出的已提交章节（与 previewOf/exportRun 同源）：
   * plan 顺序、COMMIT DONE、当前章节标题（DB 标题，读不到时回退 plan 标题）、
   * 纯文本正文 plainText(rawContent(id))。自动审读与 reaudit 共用同一实现，保证 content_hash 对齐。
   */
  async #collectBookAuditChapters(runId, run) {
    const auditChapters = []
    for (const planned of run.plan?.chapters || []) {
      const chapterId = Number(planned?.chapter_id) || 0
      if (!(chapterId > 0)) continue
      const commit = this.store.getStep(runId, chapterId, 'COMMIT')
      if (!commit || commit.status !== 'DONE') continue
      let title = String(planned?.title || '')
      if (typeof this.deps.getChapterMeta === 'function') {
        try {
          const meta = await this.deps.getChapterMeta({ run, chapterId })
          if (meta === null || meta === undefined) continue
          if (meta.title !== undefined && meta.title !== null) title = String(meta.title)
        } catch (e) {
          const code = String(e?.code || '')
          // 已提交章节被作者删除：与服务层 bookAuditChaptersOf 同口径（章节行不存在则跳过），
          // 不能把“空文本 + plan 标题”算进 content_hash，否则重审授权哈希永远对不上。
          if (code === 'CROSS_WORK_CHAPTER' || code === 'CHAPTER_NOT_FOUND') continue
          /* 读不到当前标题时回退 plan 标题（不因标题读取失败放弃审读） */
        }
      }
      const raw = this.deps.rawContent ? this.deps.rawContent(chapterId) : ''
      const text = String(this.deps.plainText ? this.deps.plainText(raw) : raw)
      auditChapters.push({ chapter_id: chapterId, title, text })
    }
    return auditChapters
  }

  /**
   * 纯模块准备输入（reaudit 的预算前置门禁与 #runBookAudit 共用同一输入/哈希口径）。
   * 不抛错：inputError 描述 prepareBookAudit 抛出的非法输入。
   */
  #prepareBookAuditInput(auditChapters, clues = []) {
    try {
      return { auditChapters, clues, prepared: prepareBookAudit({ chapters: auditChapters, clues }), inputError: null }
    } catch (e) {
      return {
        auditChapters, clues,
        prepared: null,
        inputError: { code: String(e?.code || 'BOOK_AUDIT_INPUT_INVALID'), reason: String(e?.detail?.reason || '') },
      }
    }
  }

  /**
   * 整书审读影子线索：已提交章节的 AI_REVIEW 步骤里「逐字核验通过、语义上是事实矛盾、引文仍在最终正文」
   * 的遗留意见。只读步骤明细，不发起任何调用。
   */
  #collectChapterReviewClues(runId, auditChapters) {
    const reviews = []
    for (const chapter of (Array.isArray(auditChapters) ? auditChapters : [])) {
      const chapterId = Number(chapter?.chapter_id) || 0
      if (!(chapterId > 0)) continue
      let step = null
      try { step = this.store.getStep(runId, chapterId, 'AI_REVIEW') } catch { step = null }
      if (!step || step.status !== 'DONE') continue
      const findings = step.detail && Array.isArray(step.detail.findings) ? step.detail.findings : []
      if (findings.length) reviews.push({ chapter_id: chapterId, findings })
    }
    try {
      return collectBookAuditClues({ chapters: auditChapters, reviews })
    } catch {
      return []
    }
  }

  async #runBookAudit(runId, signal, options = {}) {
    const reauditMode = options?.reaudit === true
    const existing = this.store.getStep(runId, 0, 'BOOK_AUDIT')
    if (existing && !reauditMode) {
      // 已有 BOOK_AUDIT 步骤：绝不再调用模型（自动路径契约不变；reaudit 只有在
      // 授权路径先归档旧步骤后才以 reauditMode 进入本方法）。DONE/SKIPPED/FAILED 已是终态；
      // RUNNING/INTERRUPTED 是崩溃/暂停留下的中间态——落成 FAILED(INTERRUPTED)，绝不显示通过。
      if (existing.status === 'RUNNING' || existing.status === 'INTERRUPTED') {
        const detail = {
          ...(existing.detail && typeof existing.detail === 'object' ? existing.detail : {}),
          error_code: 'INTERRUPTED',
          summary: '整书审读被中断：按「每次 run 最多一次自动调用」不再调用模型（不重复计费）',
        }
        try {
          this.store.finishStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', status: 'FAILED', outputHash: '', detail })
        } catch (e) {
          this.logger('warn', 'ocb_book_audit_finish_failed', `整书审读中断步骤落库失败：${e?.message || e}`, { run_id: runId })
        }
        this.#bookAuditDecisionOnce(runId, {
          decision: 'BOOK_AUDIT_FAILED', reason: detail.summary, evidenceRefs: ['audit:failed:INTERRUPTED'],
        })
      }
      return null
    }
    const stopBefore = this.#stopReason(runId)
    if (stopBefore) return stopBefore
    const run = this.store.getRun(runId)
    if (!run) return 'cancelled'

    // 1) 本次导出的已提交章节 + 2) 纯模块准备：reaudit 传入预先收集/校验过的同一份输入，
    //    避免预先门禁用的正文与真正送给模型/参与 content_hash 的正文不一致。
    let auditChapters
    let prepared
    let inputError = null
    let clues = []
    if (options?.precomputed && typeof options.precomputed === 'object') {
      auditChapters = Array.isArray(options.precomputed.auditChapters) ? options.precomputed.auditChapters : []
      prepared = options.precomputed.prepared || null
      inputError = options.precomputed.inputError || null
      clues = Array.isArray(options.precomputed.clues)
        ? options.precomputed.clues
        : this.#collectChapterReviewClues(runId, auditChapters)
      const stopAfterScan = this.#stopReason(runId)
      if (stopAfterScan) return stopAfterScan
    } else {
      auditChapters = await this.#collectBookAuditChapters(runId, run)
      const stopAfterScan = this.#stopReason(runId)
      if (stopAfterScan) return stopAfterScan
      clues = this.#collectChapterReviewClues(runId, auditChapters)
      const preparedInput = this.#prepareBookAuditInput(auditChapters, clues)
      prepared = preparedInput.prepared
      inputError = preparedInput.inputError
    }
    if (inputError) {
      const code = String(inputError.code || 'BOOK_AUDIT_INPUT_INVALID')
      const reason = String(inputError.reason || '')
      this.#failBookAudit(runId, {
        error_code: code,
        ...(reason ? { error_reason: reason } : {}),
        summary: `整书审读输入无效（${reason ? `${code}:${reason}` : code}）：未调用模型、不阻断后续`,
        content_hash: '', chars: 0, chapter_count: auditChapters.length, call_id: '',
      })
      return null
    }

    // 2a) 超限 / 空章：不调用模型，步骤 SKIPPED（code=TOO_LARGE / NO_CHAPTERS），绝不显示为通过。
    if (!prepared.ok) {
      const code = String(prepared.code || 'SKIPPED')
      const summary = code === 'TOO_LARGE'
        ? `正文 ${prepared.chars} 字符超过上限 ${prepared.max_chars} 字符（TOO_LARGE）：未截断、未调用模型`
        : `没有可审读的已提交章节（${code}）：未调用模型`
      const detail = {
        code, error_code: '',
        audit_hash: '', content_hash: prepared.content_hash,
        verdict: '', summary, findings: [],
        // P0-4（M4 请求）：v2 告警字段在 SKIPPED/失败/baseDetail 里保持稳定默认值。
        model_verdict: '', issue_without_findings: false,
        dropped_count: 0, dropped_evidence_count: 0, truncated: false, truncated_count: 0,
        counts: { total: 0, blocker: 0, major: 0, minor: 0, confirmed: 0, hypothesis: 0, blocking: 0 },
        chars: prepared.chars, max_chars: prepared.max_chars, chapter_count: prepared.chapter_count,
        prompt_version: prepared.prompt_version, call_id: '',
      }
      try {
        this.store.beginStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', inputHash: prepared.content_hash, detail: { ...detail } })
        this.store.finishStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', status: 'SKIPPED', outputHash: '', detail })
      } catch (e) {
        this.logger('warn', 'ocb_book_audit_finish_failed', `整书审读跳过步骤落库失败：${e?.message || e}`, { run_id: runId })
      }
      this.store.addDecision({
        runId, chapterId: null, decision: 'BOOK_AUDIT_SKIPPED', reason: summary,
        automationScope: 'one_run', evidenceRefs: [`audit:skipped:${code}`, `content:${prepared.content_hash}`],
        inputHash: prepared.content_hash,
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId)?.status || '', stage: 'BOOK_AUDIT', chapter_id: 0,
        message: `整书一致性审读跳过（${code}）：${summary}`,
        payload: {
          book_audit_status: 'SKIPPED', code, chars: prepared.chars, max_chars: prepared.max_chars,
          content_hash: prepared.content_hash,
        },
      })
      return null
    }

    // 3) 发起唯一一次付费审读调用：走既有 #callPaid（预算/次数/定价前置门禁 + 记账 + 取消检查）。
    this.#stage(runId, 'BOOK_AUDIT', 0, `整书一致性审读：审读 ${prepared.chapter_count} 章已提交正文（额外 1 次调用，只报告不自动改文）`)
    const baseDetail = {
      content_hash: prepared.content_hash, chars: prepared.chars, max_chars: prepared.max_chars,
      chapter_count: prepared.chapter_count, prompt_version: prepared.prompt_version,
      audit_hash: '', verdict: '', summary: '', findings: [],
      model_verdict: '', issue_without_findings: false,
      dropped_count: 0, dropped_evidence_count: 0, truncated: false, truncated_count: 0,
      counts: { total: 0, blocker: 0, major: 0, minor: 0, confirmed: 0, hypothesis: 0, blocking: 0 },
      review_clues_count: clues.length, shadow_check: null, untrusted_model_pass: false,
      call_id: '', error_code: '',
    }
    try {
      this.store.beginStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', inputHash: prepared.content_hash, detail: { ...baseDetail } })
    } catch (e) {
      // 步骤起步都没落库时不能继续调用：调用若成功、随后崩溃，恢复时查不到 BOOK_AUDIT 步骤
      // 会再调用一次，破坏“每次 run 最多一次自动调用”的不重复计费承诺。这里直接按失败收口（不调用模型）。
      this.logger('warn', 'ocb_book_audit_begin_failed', `整书审读步骤起步落库失败：放弃本次审读调用（不冒重复计费风险）：${e?.message || e}`, { run_id: runId })
      this.#failBookAudit(runId, {
        ...baseDetail, error_code: 'BOOK_AUDIT_STEP_WRITE_FAILED',
        summary: '整书审读步骤未能落库：本次不发起模型调用（避免无步骤记录时重复计费）',
      })
      return null
    }
    let call
    try {
      call = await this.#callPaid({
        runId, chapterId: 0, stage: 'BOOK_AUDIT', signal,
        prompt: prepared.prompt, system: BOOK_AUDIT_SYSTEM_PROMPT,
        maxTokens: BOOK_AUDIT_MAX_TOKENS, reasoningEffort: 'off', retryIndex: 0,
      })
    } catch (e) {
      if (e && e.name === 'AbortError') {
        // 中止交回循环：先落步骤 FAILED(ABORTED) 留痕，再重新抛出，不当普通失败吞掉。
        this.#failBookAudit(runId, {
          ...baseDetail, error_code: 'ABORTED',
          summary: '整书审读被中止（作者取消/停止）：不重试、不重复计费',
        })
        throw e
      }
      const stopReason = this.#stopReason(runId)
      if (stopReason) {
        // 暂停/取消期间模型调用可能以普通错误结束：按中断落步骤，把停止交回 #loop（不继续 #finalReview）。
        this.#failBookAudit(runId, {
          ...baseDetail, error_code: stopReason === 'paused' ? 'PAUSED' : 'CANCELLED',
          summary: `整书审读被中断（${stopReason}）：${String(e?.message || e || '').slice(0, 160)}`,
        })
        return stopReason
      }
      const code = String(e?.code || 'BOOK_AUDIT_CALL_FAILED')
      const cause = e?.detail && typeof e.detail === 'object' && !Array.isArray(e.detail)
        ? { call_id: String(e.detail.call_id || ''), cause_code: String(e.detail.cause_code || '') }
        : null
      this.#failBookAudit(runId, {
        ...baseDetail, error_code: code,
        ...(cause ? { error_detail: cause } : {}),
        summary: `整书审读调用失败（${code}）：${String(e?.message || e || '').slice(0, 160)}`,
      })
      return null
    }

    // 4) 解析与逐字证据核验（纯模块）：非法输出 → FAILED，不当作通过、不重试。
    let parsed
    try {
      parsed = parseBookAuditResponse(call.text, { chapters: auditChapters })
    } catch (e) {
      const code = String(e?.code || 'BOOK_AUDIT_PARSE_FAILED')
      const reason = String(e?.detail?.reason || '')
      this.#failBookAudit(runId, {
        ...baseDetail, call_id: call.call_id, error_code: code,
        ...(reason ? { error_reason: reason } : {}),
        summary: `整书审读输出无法解析（${reason ? `${code}:${reason}` : code}）：不重试、不阻断后续；不当作通过`,
      })
      return null
    }
    if (String(parsed.content_hash || '') !== String(prepared.content_hash || '')) {
      this.#failBookAudit(runId, {
        ...baseDetail, call_id: call.call_id, error_code: 'BOOK_AUDIT_CONTENT_MISMATCH',
        summary: '整书审读内容哈希与审读输入不一致：拒绝落账（不当作通过）',
      })
      return null
    }
    // P0-4（M4 请求）：v2 解析的告警位必须透传且不得美化——模型说 issues 但候选全被剔除时
    // 不是"未发现问题"，而是"没有可确认的发现"；reason/事件/步骤都必须区分这两种结论。
    const issueWithoutFindings = parsed.issue_without_findings === true
    const modelVerdict = String(parsed.model_verdict || '')
    // 确定性影子核对：模型判 pass/0 但逐章复审仍有逐字核验通过且未修复的事实矛盾 → 判读不可信，
    // 由确定性 finding 兜底报告（不写成「未发现冲突」）。
    const shadow = applyBookAuditShadowCheck({ parsed, clues, chapters: auditChapters })
    parsed = shadow.parsed
    const shadowCheck = shadow.shadow_check
    const untrustedModelPass = !!(shadowCheck && shadowCheck.triggered === true)
    const detail = {
      ...baseDetail,
      audit_hash: parsed.audit_hash, content_hash: parsed.content_hash,
      verdict: parsed.verdict, summary: parsed.summary, findings: parsed.findings,
      model_verdict: modelVerdict, issue_without_findings: issueWithoutFindings,
      dropped_count: parsed.dropped_count, dropped_evidence_count: parsed.dropped_evidence_count,
      truncated: parsed.truncated, truncated_count: parsed.truncated_count,
      counts: parsed.counts, call_id: call.call_id,
      review_clues_count: clues.length, shadow_check: shadowCheck, untrusted_model_pass: untrustedModelPass,
    }
    try {
      this.store.finishStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', status: 'DONE', outputHash: parsed.audit_hash, detail })
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_finish_failed', `整书审读步骤落库失败：${e?.message || e}`, { run_id: runId })
    }
    const issueWithoutFindingsText = `模型判定 issues，但候选发现全部未通过逐字证据核验或为空（剔除 ${parsed.dropped_count} 条），没有可确认的发现——这不等于未发现问题`
    const shadowConflictText = `模型判 ${modelVerdict || 'pass'}，但逐章复审仍有 ${parsed.counts.total} 条逐字核验通过且未修复的事实矛盾（确定性影子核对兜底报告）：本次审读结果不可信，须重审或由作者逐条确认`
    this.store.addDecision({
      runId, chapterId: null, decision: untrustedModelPass ? 'BOOK_AUDIT_SHADOW_CONFLICT' : 'BOOK_AUDIT_RECORDED',
      reason: untrustedModelPass
        ? `整书审读完成但结果不可信：${shadowConflictText}（不自动改文）`
        : (issueWithoutFindings
          ? `整书审读完成：${issueWithoutFindingsText}（不自动改文）`
          : (parsed.verdict === 'issues'
            ? `整书审读完成：发现 ${parsed.counts.total} 条（blocker ${parsed.counts.blocker} / major ${parsed.counts.major} / minor ${parsed.counts.minor}；阻断 ${parsed.counts.blocking} 条；剔除不合格候选 ${parsed.dropped_count} 条）。不自动改文；阻断项须由作者逐条确认后才能导出`
            : '整书审读完成：未发现可举证的跨章冲突（模型辅助发现，不保证召回；不自动改文）')),
      automationScope: 'one_run',
      evidenceRefs: [`audit:${parsed.audit_hash}`, `content:${parsed.content_hash}`],
      inputHash: parsed.content_hash, outputHash: parsed.audit_hash,
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId)?.status || '', stage: 'BOOK_AUDIT', chapter_id: 0,
      message: untrustedModelPass
        ? `整书一致性审读完成但结果不可信：${shadowConflictText}`
        : (issueWithoutFindings
          ? `整书一致性审读完成：${issueWithoutFindingsText}`
          : (parsed.verdict === 'issues'
            ? `整书一致性审读完成：发现 ${parsed.counts.total} 条（阻断 ${parsed.counts.blocking} 条，须作者逐条确认后才能导出）`
            : '整书一致性审读完成：未发现可举证的跨章冲突（不保证召回）')),
      payload: {
        book_audit_status: 'DONE', verdict: parsed.verdict, audit_hash: parsed.audit_hash,
        content_hash: parsed.content_hash, counts: parsed.counts, dropped_count: parsed.dropped_count,
        truncated: parsed.truncated,
        model_verdict: modelVerdict, issue_without_findings: issueWithoutFindings,
        review_clues_count: clues.length, shadow_check: shadowCheck, untrusted_model_pass: untrustedModelPass,
      },
    })
    // 调用期间收到暂停/取消：调用与结论已记账（不重复计费），把停止交回 #loop；恢复后不会再次调用。
    return this.#stopReason(runId) || null
  }

  /** 把 BOOK_AUDIT 步骤落成 FAILED + 短错误码 + 决策 BOOK_AUDIT_FAILED；不重试、不抛出。 */
  #failBookAudit(runId, detail) {
    try {
      const step = this.store.getStep(runId, 0, 'BOOK_AUDIT')
      if (!step) {
        this.store.beginStep({
          runId, chapterId: 0, step: 'BOOK_AUDIT',
          inputHash: String(detail.content_hash || ''), detail: { ...detail },
        })
      }
      this.store.finishStep({ runId, chapterId: 0, step: 'BOOK_AUDIT', status: 'FAILED', outputHash: '', detail })
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_finish_failed', `整书审读失败步骤落库失败：${e?.message || e}`, { run_id: runId })
    }
    const code = String(detail.error_code || 'BOOK_AUDIT_FAILED')
    try {
      this.store.addDecision({
        runId, chapterId: null, decision: 'BOOK_AUDIT_FAILED',
        reason: `整书审读失败（${code}）：${String(detail.summary || '').slice(0, 240)}`,
        automationScope: 'one_run',
        evidenceRefs: [`audit:failed:${code}`, ...(detail.content_hash ? [`content:${detail.content_hash}`] : [])],
        inputHash: String(detail.content_hash || ''),
      })
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_decision_failed', `整书审读失败决策落库失败：${e?.message || e}`, { run_id: runId })
    }
    this.#emit(runId, {
      type: 'warning', status: this.store.getRun(runId)?.status || '', stage: 'BOOK_AUDIT', chapter_id: 0,
      message: `整书一致性审读失败（${code}）：不重试、不阻断后续`,
      payload: { book_audit_status: 'FAILED', error_code: code, content_hash: String(detail.content_hash || '') },
    })
    return null
  }

  /** 写入一条 BOOK_AUDIT 决策；同一 run 同一 decision 已存在则跳过（恢复/重放不重复留痕）。 */
  #bookAuditDecisionOnce(runId, { decision, reason, evidenceRefs = [] }) {
    try {
      const exists = this.store.listDecisions(runId).some((d) => d.decision === decision)
      if (exists) return false
      this.store.addDecision({
        runId, chapterId: null, decision, reason, automationScope: 'one_run', evidenceRefs,
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * 找一条未消费的 BOOK_AUDIT_REAUDIT_AUTHORIZED（最新一条）。
   * 「已消费」= 决策账本里 BOOK_AUDIT_REAUDIT_COMPLETED / BOOK_AUDIT_REAUDIT_FAILED / _CONSUMED
   * 的 evidence_refs 含 `authorization:<id>`，或事件 book_audit_reaudit_finished 记录同一 id。
   * 授权决策必须带 `confirmed:true` 与 `estimated_calls:1`（service 写入口径），否则不算有效授权。
   */
  #findUnconsumedReauditAuthorization(runId) {
    const decisions = this.store.listDecisions(runId)
    const consumed = new Set()
    for (const d of decisions) {
      const decision = String(d?.decision || '')
      if (!['BOOK_AUDIT_REAUDIT_COMPLETED', 'BOOK_AUDIT_REAUDIT_FAILED', 'BOOK_AUDIT_REAUDIT_CONSUMED'].includes(decision)) continue
      for (const ref of (Array.isArray(d.evidence_refs) ? d.evidence_refs : [])) {
        const m = /^authorization:(\d+)$/.exec(String(ref || ''))
        if (m) consumed.add(Number(m[1]))
      }
    }
    try {
      for (const ev of this.store.listEvents(runId, { limit: 2000 })) {
        if (!ev || ev.type !== 'book_audit_reaudit_finished') continue
        const aid = Number(ev?.payload?.authorization_decision_id)
        if (Number.isFinite(aid) && aid > 0) consumed.add(aid)
      }
    } catch { /* 事件读取失败不掩盖决策账本结论 */ }
    let found = null
    for (const d of decisions) {
      if (!d || String(d.decision || '') !== 'BOOK_AUDIT_REAUDIT_AUTHORIZED') continue
      const authId = Number(d.id) || 0
      if (!authId || consumed.has(authId)) continue
      const refs = (Array.isArray(d.evidence_refs) ? d.evidence_refs : []).map((r) => String(r || ''))
      if (!refs.includes('confirmed:true') || !refs.includes('estimated_calls:1')) continue
      found = {
        id: authId,
        refs,
        contentRef: refs.find((r) => r.startsWith('content:')) || '',
        auditRef: refs.find((r) => r.startsWith('audit:')) || '',
      }
    }
    return found
  }

  /** 写授权消费标记（成功/失败共用）：决策 BOOK_AUDIT_REAUDIT_COMPLETED|FAILED + 事件 book_audit_reaudit_finished。 */
  #consumeReauditAuthorization(runId, auth, outcome) {
    const ok = outcome.status === 'done'
    const decision = ok ? 'BOOK_AUDIT_REAUDIT_COMPLETED' : 'BOOK_AUDIT_REAUDIT_FAILED'
    const code = String(outcome.code || (ok ? '' : 'BOOK_AUDIT_REAUDIT_FAILED'))
    const refs = [`authorization:${auth.id}`, `outcome:${outcome.status}`, `archived:${outcome.archived || 'none'}`]
    if (outcome.audit_hash) refs.push(`audit:${outcome.audit_hash}`)
    if (outcome.content_hash) refs.push(`content:${outcome.content_hash}`)
    if (outcome.call_id) refs.push(`call:${outcome.call_id}`)
    if (code) refs.push(`code:${code}`)
    const reason = ok
      ? `重新审读完成（消费作者授权决策 #${auth.id}）：新审读 audit_hash=${outcome.audit_hash || ''}，旧步骤归档为 ${outcome.archived || '（无）'}`
      : `重新审读未成功（${code}，消费作者授权决策 #${auth.id}）：不重试；旧步骤归档为 ${outcome.archived || '（无）'}`
    try {
      this.store.addDecision({
        runId, chapterId: null, decision, reason,
        automationScope: 'author_decision', evidenceRefs: refs,
        inputHash: String(outcome.content_hash || ''),
        outputHash: ok ? String(outcome.audit_hash || '') : code,
      })
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_reaudit_marker_failed', `重新审读消费标记（决策）落库失败：${e?.message || e}`, { run_id: runId })
    }
    try {
      this.store.appendEvent(runId, {
        type: 'book_audit_reaudit_finished', status: this.store.getRun(runId)?.status || '', stage: 'BOOK_AUDIT',
        payload: {
          authorization_decision_id: auth.id,
          outcome: String(outcome.status || ''),
          code,
          audit_hash: String(outcome.audit_hash || ''),
          content_hash: String(outcome.content_hash || ''),
          archived_step: String(outcome.archived || ''),
          call_id: String(outcome.call_id || ''),
          message: ok ? '重新审读完成' : `重新审读未成功（${code}）`,
        },
      })
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_reaudit_event_failed', `重新审读消费标记（事件）落库失败：${e?.message || e}`, { run_id: runId })
    }
  }

  /**
   * 与 #callPaid 同口径的 reaudit 前置门禁（预算/调用次数/定价）。
   * 在任何归档/落库/调用之前执行；不通过时抛与 #callPaid 相同的错误码，不产生 usage。
   */
  #preflightBookAuditCallGate(run, prepared, summary) {
    const gate = bookAuditCallPreflight({
      run, prepared, summary,
      priceTable: this.deps.priceTable ? this.deps.priceTable() : null,
    })
    if (!gate.ok) throw new AutopilotBlock(gate.code, gate.message, gate.detail || {})
  }

  /** 把现有 BOOK_AUDIT 步骤改名为 BOOK_AUDIT_R<n>（保留旧审计记录；与 service 归档逻辑同形）。 */
  #archiveBookAuditStep(runId) {
    const steps = this.store.listSteps(runId)
    const existing = steps.find((s) => Number(s.chapter_id) === 0 && String(s.step) === 'BOOK_AUDIT')
    if (!existing) return ''
    const used = new Set(steps.map((s) => String(s.step)))
    let n = 1
    while (used.has(`BOOK_AUDIT_R${n}`)) n += 1
    const name = `BOOK_AUDIT_R${n}`
    const db = this.store.db
    if (!db || typeof db.prepare !== 'function') {
      throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_ARCHIVE_FAILED', '存储不支持归档旧 BOOK_AUDIT 步骤：拒绝覆盖旧审读结果')
    }
    const info = db.prepare("UPDATE ocb_steps SET step = ? WHERE run_id = ? AND chapter_id = 0 AND step = 'BOOK_AUDIT'")
      .run(name, String(runId))
    if (Number(info?.changes) < 1) {
      throw new AutopilotBlock('BOOK_AUDIT_REAUDIT_ARCHIVE_FAILED', '归档旧 BOOK_AUDIT 步骤失败：拒绝覆盖旧审读结果')
    }
    return name
  }

  /** 新步骤没能写出时把归档步骤改回 BOOK_AUDIT（仅在没有新 BOOK_AUDIT 行时，避免留下无步骤的空视图）。 */
  #restoreArchivedBookAuditStep(runId, archived) {
    if (!archived) return false
    try {
      if (this.store.getStep(runId, 0, 'BOOK_AUDIT')) return false
      const db = this.store.db
      if (!db || typeof db.prepare !== 'function') return false
      const info = db.prepare("UPDATE ocb_steps SET step = 'BOOK_AUDIT' WHERE run_id = ? AND chapter_id = 0 AND step = ?")
        .run(String(runId), String(archived))
      return Number(info?.changes) > 0
    } catch (e) {
      this.logger('warn', 'ocb_book_audit_reaudit_restore_failed', `恢复旧 BOOK_AUDIT 步骤失败：${e?.message || e}`, { run_id: runId })
      return false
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
