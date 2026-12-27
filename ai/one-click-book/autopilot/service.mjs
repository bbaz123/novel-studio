#!/usr/bin/env node
/**
 * 一键成书 · AI 模式 HTTP 服务（向导 / 运行 / SSE / 用量 / 预览 / 导出）。
 *
 * 与旧的离线 OCB 端点**并存**：旧端点在 `ai/one-click-book/http.mjs`，这里只接管
 * `work-options / wizard* / runs* / pricing` 这一组新路径。旧状态机、证据链、审批 hash
 * 与导出流程一行不动。
 *
 * 所有写操作仍由 `server.js` 的 `requireAuthorChannel` 前置拦截；本模块不重复实现鉴权，
 * 但会拒绝任何试图把 `config.api_key` 带出响应的字段（白名单构造，不 spread 配置行）。
 */
import { createHash } from 'node:crypto'
import { readBody, sendJSON, sendError } from '../../http/respond.mjs'
import { AutopilotStore, newId, nowIso, ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from './store.mjs'
import { AutopilotEngine, evaluateChapterQuality, bookAuditCallPreflight } from './engine.mjs'
import { activeTaskGeneration, isRestoreFencedError, isRestoreGenerationCurrent, runInRestoreGeneration } from '../../story-state/temporal/restore-fence.mjs'
import { outlineOf, generationBlocks, stageRanges } from './outline.mjs'
import { runPreflight, preflightDigest, checkOutline } from './preflight.mjs'
import {
  stepsForMode, STEP_META, normalizeMode, normalizeWizardData, validateStep, buildConsent,
  estimateRun, buildRunPlan, selectExistingChapters, runnableChapters, budgetCapCny,
  budgetCapSource, BUDGET_CAP_SOURCE_LABEL, HARD_CAP_CNY, setBudgetCapCny, budgetCapInfo,
  allocateChapterPlan, PLAN_BLOCK_SIZE, PLAN_MAX_BLOCKS_PER_REQUEST,
} from './wizard.mjs'
// 费用上限的注入接口由本模块**转发**给 server.js（而不是让 server.js 直接 import wizard.mjs）。
// 如实说明这条转发的意义：它**只为**让 docs/phase-map.md 从真实依赖推导出的回滚面不与实际脱钩
// （服务端确实只经由本模块拿到注入点）。而 `server.js → service.mjs → wizard.mjs` 这条实际耦合
// 并没有因此变轻：server.js 仍然间接依赖 wizard.mjs，撤掉 wizard.mjs 一样会打断线上路径。
export { setBudgetCapCny, budgetCapInfo, BUDGET_CAP_SOURCE_LABEL, HARD_CAP_CNY }
import { provisionNewWork, applyFillAction, applyCandidates, writeWizardGenre } from './provision.mjs'
import { bookAuditContentHash, prepareBookAudit } from './book-audit.mjs'
import { loadLedgerEntries, setLedgerEntryStatus } from './fact-ledger-store.mjs'
import {
  planBookAuditRepair, applyBookAuditRepair, buildRepairTargets, snapshotOfChapter,
  sha256Hex as repairSha256Hex, BOOK_AUDIT_REPAIR_ERROR_CODES,
} from './book-audit-repair.mjs'
import { formatCny, normalizeUsage, computeCostMicros, estimateReserve, resolvePrice } from './pricing.mjs'
import { listWorkChapters } from './chapter-order.mjs'
import { sha256, stableStringify } from './wizard.mjs'
import {
  summarizeRedlineHits, evaluateExportRedlineGate, parseRedlineOverride,
  buildExportBlockedSummary, buildExportRedlineGates, REDLINE_OVERRIDDEN_DECISION,
} from './gate-policy.mjs'

const SUGGEST_KINDS = new Set(['world', 'terms', 'characters', 'plotlines', 'outline'])
const MAX_SUGGESTS_PER_SESSION = 8
const SUGGEST_PROMPTS = {
  world: '生成 4–8 条世界观设定（地点/阵营/组织/规则/物品/术语），JSON 数组：[{"title":"", "content":"", "keywords":"", "priority":50}]',
  terms: '生成 6–12 条术语词条，JSON 数组：[{"title":"", "content":"", "keywords":""}]',
  characters: '生成 3–8 个角色，JSON 数组：[{"name":"", "aliases":"", "identity":"", "personality":"", "goal":"", "background":"", "status":"", "faction":"", "knowledge":"", "must_not_know":"", "relations":""}]',
  plotlines: '生成 2–5 条剧情线（1 主线 + 支线），JSON 数组：[{"title":"", "kind":"main|sub", "goal":"", "start":"", "midpoint":"", "end":"", "conflict":"", "foreshadow":"", "payoff_chapter":""}]',
  outline: '生成 6–12 章的大纲，JSON 数组：[{"index":1, "title":"", "goal":"", "must_include":"", "hook":"", "target_words":2000}]',
}

function jsonSize(value) {
  try { return JSON.stringify(value).length } catch { return Infinity }
}

/**
 * 「按剧情线生成章节计划」的提示词：一批（≤12 章）一次调用。
 *
 * 为什么把"不得提前写后续章"写进生成端：P4 的越界拦截是**事后**兜底（重生一次再 BLOCKED），
 * 在生成端就说清能少烧一次调用；两处口径必须一致，否则"提示词说可以、校验说不行"。
 */
function planBlockPrompt({ brief, block, lines }) {
  const lineText = (lines || [])
    .map((l) => `- 【${l.kind === 'sub' ? '支线' : '主线'}】${l.title}${l.goal ? `：${String(l.goal).slice(0, 200)}` : ''}`)
    .join('\n')
  const chapterText = (block.chapters || []).map((c) => {
    const head = `第 ${c.index} 章${c.title ? `《${c.title}》` : ''}（所属：${c.plotline_title || '未指定'}）`
    return c.goal ? `${head}\n  已有目标（不要重复写）：${String(c.goal).slice(0, 120)}` : head
  }).join('\n')
  return [
    '你是长篇小说的大纲编辑。请为下面这一批章节逐章写「本章情节」，只输出一个 JSON 数组，不要解释、不要 Markdown 代码块。',
    'JSON 结构：[{"index": 章号, "goal": "本章目标（一句话）", "must_include": "必须出现的情节点（可空）", "hook": "章末钩子（可空）"}]',
    '约束：每章 goal ≤120 字、must_include ≤200 字、hook ≤60 字；index 必须与下面给出的章号一一对应，不增不减、不改章号。',
    '每条只服务本章：不得把后续章的目标写进本章，也不要把前面章已经发生的事重演一遍。',
    '同一批章之间要有推进关系：前一章的钩子在下一章兑现，整批读起来是一条线。',
    brief ? `\n【作品简报】\n${brief}` : '',
    lineText ? `\n【剧情线】\n${lineText}` : '',
    `\n【本批章节】\n${chapterText}`,
  ].filter(Boolean).join('\n')
}

/** 解析章节计划调用结果：容忍代码块围栏与 `{chapters:[...]}` 包裹。 */
function parsePlanRows(raw) {
  const text = String(raw || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { parsed = null }
  if (parsed === null) {
    const start = text.search(/[[{]/)
    if (start >= 0) {
      try { parsed = JSON.parse(text.slice(start)) } catch { parsed = null }
    }
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.chapters) ? parsed.chapters : (Array.isArray(parsed?.items) ? parsed.items : []))
  return rows.filter((r) => r && typeof r === 'object' && Number(r.index) > 0)
}

/**
 * 章条还缺哪些「本章情节」字段。补缺判定的**唯一口径**（A1）：
 * goal / must_include / hook 三个字段，缺哪个都算"这一章要补"。
 */
function planGapsOf(chapter) {
  return ['goal', 'must_include', 'hook'].filter((key) => !String(chapter?.[key] || '').trim())
}

/**
 * 把一批生成的章条按 index 合并进向导的计划章条。
 *
 * 四条口径：
 *   · 只接受**本块章号**（模型多吐几章不改别的块，少吐的章留在 missing[] 里）；
 *   · `overwrite=false`（force=false 的补缺路径）时**按章补缺**：只填空字段，已有值一律不动——
 *     按块判会让"块里缺 1 章就整块重发"，把作者手写的 goal 用模型文本覆盖掉（2026-12-14 复核 A1）；
 *   · `source` 只在**真正写入**时置 'model'：作者手写的条目永远保持 'author'；
 *   · 顺手带上本块的 plotline_id / plotline_title（该块所属剧情线），供确认时解析成真 id。
 *
 * @param {{overwrite?:boolean}} [opts] force=true 时 overwrite=true（明确要求重写才动已有值）
 * @returns {{chapters:Array, updated:number, written:number}} written = 真正写入字段的章数
 */
function upsertPlanChapters(existing, rows, block, { overwrite = false } = {}) {
  const map = new Map()
  for (const c of (Array.isArray(existing) ? existing : [])) map.set(Number(c?.index) || 0, { ...c })
  const allowed = new Set((block?.indexes || []).map(Number))
  let updated = 0
  let written = 0
  for (const row of rows) {
    const index = Number(row?.index) || 0
    if (!index || (allowed.size && !allowed.has(index))) continue
    const prev = map.get(index) || { index, title: '', goal: '', must_include: '', hook: '', target_words: 0, source: 'model' }
    const gaps = planGapsOf(prev)
    const next = { ...prev }
    let wrote = false
    for (const [key, limit] of [['goal', 1200], ['must_include', 2000], ['hook', 400]]) {
      const value = String(row?.[key] || '').trim().slice(0, limit)
      if (!value) continue
      // 已有值不动（除非 force 明确要求重写）：这是"作者输入不被覆盖"的硬边界。
      if (!overwrite && !gaps.includes(key)) continue
      next[key] = value
      wrote = true
    }
    if (wrote) {
      next.source = 'model'
      written += 1
    }
    map.set(index, {
      ...next,
      ...(Number(block?.plotline_id) > 0 ? { plotline_id: Number(block.plotline_id) } : {}),
      ...(String(block?.plotline_title || '').trim() ? { plotline_title: String(block.plotline_title).trim() } : {}),
    })
    updated += 1
  }
  return { chapters: [...map.values()].sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0)), updated, written }
}

function workCounts(db, workId) {
  const one = (sql, params = []) => {
    try { return Number(db.prepare(sql).get(...params)?.n) || 0 } catch { return 0 }
  }
  const wid = Number(workId) || 0
  return {
    volumes: one('SELECT COUNT(*) AS n FROM volumes WHERE work_id = ?', [wid]),
    chapters: one('SELECT COUNT(*) AS n FROM chapters WHERE work_id = ?', [wid]),
    with_content: one("SELECT COUNT(*) AS n FROM chapters WHERE work_id = ? AND content <> ''", [wid]),
    // NR-12：工作台计数只统计活跃角色（归档角色不再是活跃实体）。
    characters: one('SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0', [wid]),
    world_entries: one('SELECT COUNT(*) AS n FROM world_entries WHERE work_id = ?', [wid]),
    terms: one('SELECT COUNT(*) AS n FROM terms WHERE work_id = ?', [wid]),
    plotlines: one('SELECT COUNT(*) AS n FROM plotlines WHERE work_id = ?', [wid]),
    open_foreshadows: one("SELECT COUNT(*) AS n FROM story_events WHERE work_id = ? AND kind = 'foreshadow' AND foreshadow_status <> 'resolved' AND foreshadow_status <> 'dropped'", [wid]),
    pending_proposals: one("SELECT COUNT(*) AS n FROM story_event_proposals WHERE work_id = ? AND status = 'pending'", [wid])
      + one("SELECT COUNT(*) AS n FROM story_memory_proposals WHERE work_id = ? AND status = 'pending'", [wid])
      + one("SELECT COUNT(*) AS n FROM story_state_proposals WHERE work_id = ? AND status = 'pending'", [wid]),
    story_state_enabled: one('SELECT COUNT(*) AS n FROM story_state_config WHERE work_id = ? AND enabled = 1', [wid]) > 0,
  }
}

function safeConfig(config) {
  if (!config) return null
  return {
    id: Number(config.id) || null,
    name: String(config.name || ''),
    model: String(config.model || ''),
    base_url_host: (() => {
      try { return new URL(String(config.base_url || '')).host } catch { return '' }
    })(),
    has_key: String(config.api_key || '').trim() !== '',
    usable: String(config.api_key || '').trim() !== '' || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(String(config.base_url || '')),
  }
}

function terminal(status) {
  return TERMINAL_RUN_STATUSES.includes(String(status))
}

function maskRun(run) {
  if (!run) return null
  return run
}

/**
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   withTx: (fn:Function)=>any,
 *   deps: object,
 *   logger?: Function,
 *   store?: AutopilotStore,
 *   engine?: AutopilotEngine,
 * }} args
 */
export function createAutopilotService({ db, withTx, deps, logger = () => {}, store = null, engine = null }) {
  if (!db) throw new TypeError('createAutopilotService 需要 db')
  if (typeof withTx !== 'function') throw new TypeError('createAutopilotService 需要 withTx')
  if (!deps) throw new TypeError('createAutopilotService 需要 deps')
  const autopilotStore = store || new AutopilotStore(db)
  const autopilotEngine = engine || new AutopilotEngine({ store: autopilotStore, deps, logger })

  function priceTable() {
    return deps.priceTable ? deps.priceTable() : autopilotStore.getPriceTable()
  }

  function resolveChannel({ workId, channel, configId }) {
    const harnessAvailable = !!(deps.harnessAvailable && deps.harnessAvailable())
    const requested = channel === 'harness' ? 'harness' : channel === 'direct' ? 'direct' : 'auto'
    let route = null
    let config = null
    if (configId !== null && configId !== undefined && configId !== '') {
      config = deps.getConfig ? deps.getConfig(Number(configId)) : null
      if (!config) return { ok: false, reason: 'CONFIG_NOT_FOUND', detail: `API 配置 #${configId} 不存在` }
      const usable = String(config.api_key || '').trim() !== '' || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(String(config.base_url || ''))
      if (!usable) return { ok: false, reason: 'CONFIG_NO_KEY', detail: `配置「${config.name}」没有 API Key（且不是本地回环地址）` }
      route = { source: 'explicit', config }
    } else if (deps.resolveRoute) {
      route = deps.resolveRoute({ workId: Number(workId) || 0, purpose: 'writing' })
      if (!route || route.ok !== true) {
        // Harness 通道可以用 dsh 自己的模型设置：没有本地 api_configs/路由时，
        // 显式选择 harness 仍然允许（后续费用按"未知"处理），不能在这里提前拒绝。
        if (!(requested === 'harness' && harnessAvailable)) {
          return {
            ok: false, reason: route?.reason || 'NO_ROUTE', detail: route?.detail || '',
            harness_available: harnessAvailable,
          }
        }
        config = null
      } else {
        config = route.config
      }
    }
    if (!config) {
      // Harness 通道使用 dsh 自己的模型设置：没有本地 api_configs 时仍然可以显式选择。
      if (requested === 'harness' && harnessAvailable) {
        return {
          ok: true, channel: 'harness', requested, config_id: null, model: '',
          reasoning_effort: '', provider: 'dsh (harness)', base_url_host: '',
          route_source: 'harness-default', harness_available: true,
          reason: 'harness 通道使用 dsh 的模型设置（未绑定 api_configs）',
        }
      }
      return { ok: false, reason: 'NO_CONFIG', detail: '没有可用的 API 配置' }
    }
    if (requested === 'harness' && !harnessAvailable) {
      return { ok: false, reason: 'HARNESS_UNAVAILABLE', detail: '选择了 Harness 通道，但本机 dsh 不可用', harness_available: false }
    }
    return {
      ok: true,
      channel: requested === 'harness' ? 'harness' : requested === 'direct' ? 'direct' : 'direct',
      requested,
      config_id: Number(config.id) || null,
      model: String((deps.modelForConfig ? deps.modelForConfig(config) : config.model) || ''),
      reasoning_effort: String((deps.reasoningEffortFor && deps.reasoningEffortFor(config)) || ''),
      provider: String(config.name || ''),
      base_url_host: (() => { try { return new URL(String(config.base_url || '')).host } catch { return '' } })(),
      route_source: route?.source || 'explicit',
      harness_available: harnessAvailable,
      reason: requested === 'auto' ? 'automatic: resolved from existing model route (purpose=writing)' : 'explicit',
    }
  }

  function wizardView(session) {
    if (!session) return null
    const steps = stepsForMode(session.mode)
    const channel = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
    const work = session.work_id ? db.prepare('SELECT id, title, updated_at FROM works WHERE id = ?').get(session.work_id) : null
    // 向导阶段也可能产生付费调用（AI 候选）。把它如实显示出来，避免"确认页只算运行账"。
    const preRun = autopilotStore.usageSummary(`wizard:${session.wizard_id}`)
    return {
      ...session,
      steps,
      step_meta: STEP_META,
      work: work ? { work_id: Number(work.id), title: work.title, updated_at: work.updated_at } : null,
      channel,
      pre_run_usage: {
        calls: preRun.calls,
        succeeded: preRun.succeeded,
        failed: preRun.failed,
        pending_calls: preRun.pending_calls,
        actual_cost_cny: preRun.unknown_cost_calls > 0 ? null : formatCny(preRun.actual_cost_micros),
        unknown_cost_calls: preRun.unknown_cost_calls,
        held_cost_cny: formatCny(preRun.held_cost_micros),
        status: preRun.unknown_cost_calls > 0 ? 'unknown' : 'known',
      },
      next_step: nextStepOf(session),
      // 界面用它把「费用上限」输入框的真实上限与文案对齐；不传的话前端只能猜（旧版写死 10000）。
      // 来源也必须回传：上限来自设置页/环境变量/默认值，决定了作者下一步该去哪改。
      budget_cap_cny: budgetCapCny(),
      budget_cap_source: budgetCapSource(),
      budget_cap_source_label: BUDGET_CAP_SOURCE_LABEL[budgetCapSource()] || budgetCapSource(),
      hard_cap_cny: HARD_CAP_CNY,
      can_confirm: session.mode === 'new'
        ? Boolean(session.data?.name?.title)
        : Boolean(session.work_id && session.preflight && session.preflight.verdict !== 'BLOCK'),
    }
  }

  function nextStepOf(session) {
    const steps = stepsForMode(session.mode)
    // 以服务端记录的当前步骤为准：向导数据在首次保存后已被补全默认值，
    // 不能再用"对象是否为空"推断进度（那会把默认值误当成用户已完成的步骤）。
    if (session.current_step && steps.includes(session.current_step)) return session.current_step
    if (session.mode === 'new') {
      return session.data?.name?.title ? 'confirm' : 'name'
    }
    if (!session.work_id) return 'work'
    if (!session.preflight || !session.preflight.scanned_at) return 'preflight'
    if (session.preflight.verdict === 'BLOCK') return 'preflight'
    return 'automation'
  }

  /** 合并一步数据。数组字段整体替换（UI 每次提交完整列表），对象字段浅合并。 */
  function mergeStepData(session, step, patch) {
    const data = { ...(session.data || {}) }
    if (step === 'name' || step === 'basis' || step === 'style' || step === 'automation') {
      data[step] = { ...(data[step] || {}), ...(patch || {}) }
    } else if (step === 'world') {
      data.world = Array.isArray(patch) ? patch : []
    } else if (step === 'cast') {
      data.cast = Array.isArray(patch) ? patch : []
    } else if (step === 'plot') {
      data.plot = { ...(data.plot || {}), ...(patch || {}) }
    } else if (step === 'work') {
      data.work_id = Number(patch?.work_id) || null
    } else if (step === 'preflight') {
      // preflight 步骤本身不带数据
    }
    return data
  }

  /**
   * NS-036 单一选章投影：估算 / 章节计划 / 确认三个视图共用这一份查询与选择规则，
   * 顺序按作品阅读顺序（与 listOrder / 导出同源，见 chapter-order.mjs），不再各自写一份
   * `ORDER BY position ASC, id ASC` 的 SQL。
   */
  function workSelectionOf(session) {
    const data = session.data || {}
    const rows = session.work_id ? listWorkChapters(db, session.work_id) : []
    const selected = selectExistingChapters({
      chapters: rows.map((r, i) => ({
        chapter_id: Number(r.id), title: r.title, index: i + 1,
        target_words: Number(r.target_words) || 0, content: r.content,
      })),
      automation: data.automation || {},
      contentOf: (c) => String(c.content || '').trim() !== '',
    })
    return { rows, selected }
  }

  function chaptersForEstimate(session) {
    const data = session.data || {}
    if (session.mode === 'new') {
      const count = Math.max(1, Math.min(500, Number(data.basis?.total_chapters) || Number(data.name?.total_chapters) || 12))
      const auto = data.automation || {}
      return { chapters: count, words: Number(auto.words_hint) || Math.round(((Number(data.basis?.words_min) || 1800) + (Number(data.basis?.words_max) || 2600)) / 2) || 2000 }
    }
    if (!session.work_id) return { chapters: 0, words: 2000 }
    const { selected } = workSelectionOf(session)
    const auto = data.automation || {}
    const runnable = selected.filter((c) => !c.skip)
    let work = null
    try { work = db.prepare('SELECT default_chapter_words FROM works WHERE id = ?').get(session.work_id) } catch { work = null }
    return { chapters: runnable.length, words: Number(auto.words_hint) || Number(work?.default_chapter_words) || 2000, selected }
  }

  /**
   * 已有作品章节自身的「本章目标」：细纲（detail_json.goal）与当前章节契约（chapter_goal）。
   *
   * 为什么需要：已有作品向导**没有 plot 步骤**，data.plot.chapters 永远为空——
   * 若只看向导数据，每章都会被判成「没有本章目标」，作者在细纲里写过的目标也不算数。
   * 索引口径与 chaptersForEstimate/selectExistingChapters 一致：position ASC, id ASC 的 1 基章序。
   */
  function existingDbChapterGoals(session) {
    if (session.mode !== 'existing' || !session.work_id) return new Map()
    return new Map(outlineOf(db,session.work_id).rows.filter(c=>c.goal).map(c=>[c.index,c.goal]))
  }

  /**
   * 本次运行里「没有本章目标」的章号。
   *
   * 为什么要在**建作品之前**算：新作品的章是确认那一步才建的，若先把章建出来再 409，
   * 作者每重试一次就多出一部空作品。这里用与后面完全相同的口径先算一遍
   * （chaptersForEstimate：新作品=总章数；已有作品=selectExistingChapters 的非跳过项）。
   */
  function placeholderChaptersOf(session, data) {
    const planByIndex = new Map()
    for (const c of (data?.plot?.chapters || [])) {
      const index = Number(c?.index) || 0
      if (index > 0) planByIndex.set(index, c)
    }
    const dbGoals = existingDbChapterGoals(session)
    const counts = chaptersForEstimate(session)
    const numbers = session.mode === 'new'
      ? Array.from({ length: Math.max(0, Number(counts.chapters) || 0) }, (_, i) => i + 1)
      : (counts.selected || []).filter((c) => !c.skip).map((c) => Number(c.index) || 0).filter((n) => n > 0)
    if (session.preflight?.outline?.mode === 'arc') return {total:numbers.length, missing:[]}
    const missing = numbers.filter((n) => !String(planByIndex.get(n)?.goal || '').trim() && !String(dbGoals.get(n) || '').trim())
    return { total: numbers.length, missing }
  }

  /** 本向导已经发生了多少次「章节计划」调用（按 stage 分别计数，不与 AI 候选的 8 次上限混算）。 */
  function wizardPlanCalls(wizardId) {
    try {
      return Number(db.prepare("SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ? AND stage = 'WIZARD_PLAN'").get(`wizard:${wizardId}`)?.n) || 0
    } catch {
      return 0
    }
  }

  function estimateForSession(session) {
    const data = normalizeWizardData({ ...(session.data || {}), automation: session.data?.automation })
    const counts = chaptersForEstimate(session)
    const ch = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
    if (!ch.ok) {
      return {
        ok: false, reason: ch.reason, detail: ch.detail,
        price_table: { version: priceTable().version, effective_at: priceTable().effective_at },
      }
    }
    const estimate = estimateRun({
      chapters: counts.chapters, wordsPerChapter: counts.words, model: ch.model,
      priceTable: priceTable(), automation: data.automation, channel: ch.channel, mode: session.mode,
    })
    const consent = buildConsent({
      data: { ...data, accepted_warning_ids: session.data?.accepted_warning_ids || [] },
      workId: session.work_id || 0, mode: session.mode, channel: ch.requested,
      configId: ch.config_id, model: ch.model, estimate,
    })
    const preRun = autopilotStore.usageSummary(`wizard:${session.wizard_id}`)
    const placeholders = placeholderChaptersOf(session, data)
    return {
      ok: true,
      estimate,
      consent: { hash: consent.hash, scope: consent.consent },
      channel: ch,
      chapters: counts.chapters,
      chapters_preview: counts.selected || null,
      // 界面要用它判断"要不要展开占位确认勾选"：没有缺口就不该出现这个勾选。
      placeholder_chapters: { missing: placeholders.missing.length, total: placeholders.total, sample: placeholders.missing.slice(0, 10) },
      pre_run_usage: {
        calls: preRun.calls,
        succeeded: preRun.succeeded,
        failed: preRun.failed,
        pending_calls: preRun.pending_calls,
        actual_cost_cny: preRun.unknown_cost_calls > 0 ? null : formatCny(preRun.actual_cost_micros),
        unknown_cost_calls: preRun.unknown_cost_calls,
        held_cost_cny: formatCny(preRun.held_cost_micros),
        status: preRun.unknown_cost_calls > 0 ? 'unknown' : 'known',
        note: '向导阶段的 AI 候选生成已经发生的调用；不计入下面的运行预估。',
      },
      price_table: {
        version: priceTable().version, effective_at: priceTable().effective_at,
        source: priceTable().source, note: priceTable().note,
      },
      warnings: [
        ...(estimate.status === 'unknown' ? ['当前价格表没有该模型价格：实际费用将显示为未知。若确认运行，需要显式接受"费用无法核实"。'] : []),
        ...(estimate.cost_micros.max !== null && Number(estimate.cost_micros.max) > Number(data.automation.budget_cny) * 1_000_000
          ? [`最大可能费用 ${formatCny(estimate.cost_micros.max)} 超过预算上限 ${data.automation.budget_cny} 元：达到预算时会自动暂停。`]
          : []),
        ...(counts.chapters === 0 ? ['没有可运行的章节：请检查"跳过已有正文/章节范围"授权。'] : []),
        // 「没有本章目标就开跑」不再静默：估算阶段就把缺口人数摆出来，
        // 确认页会据此要求勾选占位确认（服务端 409 PLACEHOLDER_CHAPTERS_NOT_ACKED）。
        ...(placeholders.missing.length > 0
          ? [`${placeholders.missing.length} 章没有本章目标（共 ${placeholders.total} 章），会按占位章节浓缩：${session.mode === 'existing' ? '建议先在「故事设计 → 细纲」填写本章目标。' : '建议先在剧情步骤生成章节计划。'}`]
          : []),
        ...(preRun.calls > 0 ? [`向导阶段已发生 ${preRun.calls} 次候选生成调用（${preRun.unknown_cost_calls > 0 ? '费用未知' : '¥' + (formatCny(preRun.actual_cost_micros) || '0')}），与运行预估分开计。`] : []),
      ],
    }
  }

  // ── 路由 ────────────────────────────────────────────────────────────────
  async function handle(req, res, segments, query, method) {
    const head = String(segments[0] || '')
    if (head === 'works' ? segments[2] !== 'chapter-plan' : !['work-options', 'wizard', 'runs', 'pricing'].includes(head)) return false
    try {
      if (head === 'works' && segments[2] === 'chapter-plan') {
        const id = Number(segments[1])
        if (!Number.isSafeInteger(id) || id<1) return sendError(res,400,'作品编号不正确')
        const outline = outlineOf(db,id)
        if (method==='GET' && segments.length===3) return sendJSON(res,200,{
          work_id:id,lines:outline.lines,ranges:outline.ranges,
          rows:outline.rows.map(({chapter_id,index,title,plotline_id,goal,must_include,hook,detail_json}) =>
            ({chapter_id,index,title,plotline_id,goal,must_include,hook,original:detail_json})),
        })
        if (method==='POST' && segments[3]==='generate') {
          const body = await readBody(req)
          if (body.work_id!=null && body.work_id!==id) return sendError(res,400,'作品编号不一致')
          const blocks = generationBlocks(outline,body)
          const session = {wizard_id:newId('outline'),mode:'existing',work_id:id,
            data:{channel:body.channel || 'auto',config_id:body.config_id,automation:{budget_cny:Math.min(budgetCapCny(),2)}}}
          return await planWizardChapters(req,res,session,{body,blocks})
        }
      }
      if (head === 'work-options' && method === 'GET') return await getWorkOptions(res, query)
      if (head === 'pricing' && method === 'GET') return await getPricing(res)
      if (head === 'pricing' && method === 'POST') return await setPricing(req, res)
      if (head === 'wizard') return await handleWizard(req, res, segments.slice(1), query, method)
      if (head === 'runs') return await handleRuns(req, res, segments.slice(1), query, method)
      return sendError(res, 404, `未知的一键成书端点：${segments.join('/')}`, { code: 'UNKNOWN_ENDPOINT' })
    } catch (error) {
      const code = error?.code || 'OCB_AI_ERROR'
      const known = {
        RUN_NOT_FOUND: 404, WIZARD_NOT_FOUND: 404, WORK_NOT_FOUND: 404,
        WORK_RUN_ACTIVE: 409, ALREADY_TERMINAL: 409, NOT_PAUSABLE: 409, NOT_RESUMABLE: 409,
        NOT_RETRYABLE: 409, NOT_EXPORT_READY: 409, EXPORT_HASH_MISMATCH: 409,
        EXPORT_SECRET_FOUND: 409, EXPORT_CONTINUITY_BLOCKED: 409, EXPORT_REDLINE_BLOCKED: 409, NO_COMMITTED_CHAPTERS: 409,
        EXPORT_AUTHOR_DECISION_REQUIRED: 409, EXPORT_BOOK_AUDIT_STALE: 409,
        BOOK_AUDIT_NOTE_INVALID: 400, BOOK_AUDIT_FINDING_NOT_FOUND: 404, BOOK_AUDIT_STALE: 409,
        NEEDS_CONFIG: 409, HARNESS_UNAVAILABLE: 409, PRICE_UNKNOWN_ACK_REQUIRED: 409,
        CONSENT_HASH_REQUIRED: 409, CONSENT_HASH_MISMATCH: 409, PREFLIGHT_BLOCKED: 409, PREFLIGHT_REQUIRED: 409, WARNINGS_NOT_ACCEPTED: 409,
        NO_RUNNABLE_CHAPTERS: 409, WIZARD_ALREADY_CONFIRMED: 409, WORK_NOT_CREATED: 409,
        IDEMPOTENCY_KEY_REQUIRED: 400, WORK_ID_REQUIRED: 400, INVALID_STEP: 400,
        UNKNOWN_STEP: 400, UNKNOWN_WIZARD_ACTION: 400, UNKNOWN_RUN_ACTION: 400,
        CONFIRM_REQUIRED: 400, TITLE_REQUIRED: 400, CANDIDATE_CONFIRM_REQUIRED: 400,
        NO_CANDIDATES: 400, UNSIGNED_BODY: 400,
        SUGGEST_LIMIT_REACHED: 429, CANDIDATES_TOO_LARGE: 413,
        SUGGEST_UNPARSABLE: 502, SUGGEST_CALL_FAILED: 502,
        IDEMPOTENCY_KEY_CONFLICT: 409, BUDGET_REACHED: 409, BUDGET_EXCEEDED: 409, COST_UNVERIFIABLE: 409,
        PRICE_TABLE_INVALID: 409, PLAN_CHAPTER_LIMIT_REACHED: 429,
        PENDING_ATTEMPTS_RECONCILE_REQUIRED: 409, ATTEMPT_NOT_FOUND: 404, ATTEMPT_STATE_INVALID: 409,
        RUN_PAUSED: 409, RUN_CANCELLED: 409, WIZARD_CALL_FAILED: 502,
      }
      const status = Number(error?.status) || known[code] || 500
      logger('error', 'ocb_ai_route_error', `一键成书 AI 端点失败：${code} ${error?.message || error}`, { path: segments.join('/') })
      return sendError(res, status, String(error?.message || error), { code, detail: error?.detail ?? null })
    }
  }

  async function getWorkOptions(res, query) {
    const rows = db.prepare('SELECT id, title, description, updated_at, total_chapters, default_chapter_words FROM works ORDER BY updated_at DESC, id DESC').all()
    const works = rows.map((row) => {
      const counts = workCounts(db, row.id)
      const ch = resolveChannel({ workId: Number(row.id), channel: 'auto', configId: null })
      // 选书前就要能提示"有进行中的一键成书任务"：active_work_id 的部分唯一索引是唯一真值，
      // 不能让前端按状态名自己猜（BLOCKED / PAUSED / EXPORT_READY 都仍占着作品锁）。
      const active = autopilotStore.findActiveRunOfWork(row.id)
      return {
        work_id: Number(row.id),
        title: row.title,
        updated_at: row.updated_at,
        total_chapters: Number(row.total_chapters) || 0,
        default_chapter_words: Number(row.default_chapter_words) || 2000,
        ...counts,
        ai_route: ch.ok
          ? { ok: true, config_id: ch.config_id, config_name: ch.provider, model: ch.model, source: ch.route_source }
          : { ok: false, reason: ch.reason, detail: ch.detail || '' },
        active_run: active
          ? {
            run_id: active.run_id,
            status: active.status,
            stage: active.stage || '',
            chapters_done: Number(active.chapters_done) || 0,
            chapters_total: Number(active.chapters_total) || 0,
            failure_code: active.failure_code || null,
            failure_message: active.failure_message || null,
            created_at: active.created_at || null,
            updated_at: active.updated_at || null,
            can_cancel: !terminal(active.status),
          }
          : null,
      }
    })
    let configs = []
    try {
      configs = db.prepare('SELECT * FROM api_configs ORDER BY id ASC').all().map(safeConfig)
    } catch { configs = [] }
    const pt = priceTable()
    const usableCount = configs.filter((c) => c.usable).length
    return sendJSON(res, 200, {
      ok: true,
      works,
      configs,
      channels: {
        // auto 只有在"作品有路由"或"全库仅一个可用配置"时才确定可用；
        // 多个配置且没有路由时 resolveRoute 会拒绝隐式挑选。
        auto: { available: works.some((w) => w.ai_route.ok) || usableCount === 1, label: '自动选择（按现有模型路由）' },
        direct: { available: usableCount > 0, label: '直连流式（/api/ai/write_stream 同源客户端）' },
        harness: { available: !!(deps.harnessAvailable && deps.harnessAvailable()), label: 'DeepSeek Harness（novel_* 工具通道）' },
      },
      pricing: { version: pt.version, effective_at: pt.effective_at, source: pt.source, note: pt.note },
      requested_work_id: Number(query?.work_id) || null,
    })
  }

  async function getPricing(res) {
    const pt = priceTable()
    return sendJSON(res, 200, { ok: true, pricing: pt, cny_per_million: Object.fromEntries(Object.entries(pt.models).map(([m, p]) => [m, {
      prompt_cache_hit: formatCny(p.prompt_cache_hit), prompt_cache_miss: formatCny(p.prompt_cache_miss), completion: formatCny(p.completion),
    }])) })
  }

  async function setPricing(req, res) {
    const body = await readBody(req)
    if (!body || typeof body !== 'object') return sendError(res, 400, '缺少价格表', { code: 'PRICING_REQUIRED' })
    if (body.confirmed !== true) return sendError(res, 400, '修改价格表需要作者显式确认（confirmed=true）', { code: 'PRICING_CONFIRM_REQUIRED' })
    const table = autopilotStore.savePriceTable({
      version: body.version, effective_at: body.effective_at, expires_at: body.expires_at ?? null,
      currency: body.currency || 'CNY',
      unit: 'micros_per_million_tokens', source: body.source || 'author', note: body.note || '',
      models: body.models || {},
      entries: Array.isArray(body.entries) ? body.entries : [],
    })
    return sendJSON(res, 200, { ok: true, pricing: table })
  }

  async function handleWizard(req, res, segments, query, method) {
    const id = segments[0] ? String(segments[0]) : ''
    const action = segments[1] ? String(segments[1]) : ''
    if (!id) {
      if (method === 'POST') return await createWizard(req, res)
      return sendError(res, 405, '请使用 POST /api/one-click-book/wizard 创建向导', { code: 'METHOD_NOT_ALLOWED' })
    }
    const session = autopilotStore.getWizard(id)
    if (!session) return sendError(res, 404, `向导不存在：${id}`, { code: 'WIZARD_NOT_FOUND' })
    if (method === 'GET' && !action) return sendJSON(res, 200, { ok: true, wizard: wizardView(session) })
    if (method !== 'POST') return sendError(res, 405, 'Method not allowed')

    if (action === 'step') return await saveWizardStep(req, res, session)
    if (action === 'preflight') return await runWizardPreflight(req, res, session)
    if (action === 'estimate') return await estimateWizard(req, res, session)
    if (action === 'confirm') return await confirmWizard(req, res, session)
    if (action === 'suggest') return await suggestCandidates(req, res, session)
    if (action === 'apply-candidates') return await applyWizardCandidates(req, res, session)
    if (action === 'plan-chapters') return await planWizardChapters(req, res, session)
    if (action === 'fill') return await fillWizard(req, res, session)
    return sendError(res, 404, `未知的向导动作：${action}`, { code: 'UNKNOWN_WIZARD_ACTION' })
  }

  async function createWizard(req, res) {
    const body = await readBody(req)
    const mode = normalizeMode(body?.mode)
    let workId = null
    if (mode === 'existing') {
      workId = Number(body?.work_id) || 0
      if (!workId) return sendError(res, 400, '选择已有作品必须提供 work_id', { code: 'WORK_ID_REQUIRED' })
      const work = db.prepare('SELECT id FROM works WHERE id = ?').get(workId)
      if (!work) return sendError(res, 404, '作品不存在', { code: 'WORK_NOT_FOUND' })
    }
    const session = autopilotStore.createWizard({ mode, workId, data: {} })
    const patch = {}
    if (body?.channel) patch.channel = ['auto', 'direct', 'harness'].includes(body.channel) ? body.channel : 'auto'
    if (body?.config_id !== undefined && body?.config_id !== null && body?.config_id !== '') patch.config_id = Number(body.config_id) || null
    if (Object.keys(patch).length) autopilotStore.updateWizard(session.wizard_id, { data: { ...session.data, ...patch } })
    return sendJSON(res, 201, { ok: true, wizard: wizardView(autopilotStore.getWizard(session.wizard_id)) })
  }

  async function saveWizardStep(req, res, session) {
    if (session.status === 'PLAN_READY' || session.status === 'CONSUMED') {
      return sendError(res, 409, '该向导已确认并启动运行：请新建一个向导再修改', { code: 'WIZARD_ALREADY_CONFIRMED' })
    }
    const body = await readBody(req)
    const step = String(body?.step || '')
    const steps = stepsForMode(session.mode)
    if (!steps.includes(step)) return sendError(res, 400, `未知向导步骤：${step}`, { code: 'UNKNOWN_STEP' })
    const ctx = { chapterCount: session.mode === 'new' ? Number(session.data?.basis?.total_chapters) || 12 : 0 }
    if (step === 'work') {
      const workId = Number(body?.work_id ?? body?.data?.work_id)
      if (!workId || !db.prepare('SELECT id FROM works WHERE id = ?').get(workId)) {
        return sendError(res, 400, '必须选择一个真实存在的作品', { code: 'WORK_NOT_FOUND' })
      }
      autopilotStore.updateWizard(session.wizard_id, { work_id: workId, status: 'WORK_SELECTED', current_step: 'preflight' })
      return sendJSON(res, 200, { ok: true, wizard: wizardView(autopilotStore.getWizard(session.wizard_id)) })
    }
    if (step === 'preflight') {
      return await runWizardPreflight(req, res, session, body)
    }
    const verdict = validateStep(step, body?.data ?? body, ctx)
    if (!verdict.ok) {
      // 用 verdict.code 当错误码（BUDGET_ACK_REQUIRED / BUDGET_HARD_CAP / 其它）：
      // 界面要按原因给出**不同的补救动作**（勾金额级确认 / 把金额调回硬上限内），
      // 笼统的 INVALID_STEP 只能显示一句"保存失败"，作者不知道下一步点哪里。
      return sendError(res, 400, verdict.errors.map((e) => e.message).join('；'), {
        code: verdict.code || 'INVALID_STEP',
        // `detail` 必须是**对象**（不给数组）：`verdict.detail || verdict.errors` 在只有 errors 时
        // 会把数组塞进 detail，前端/断言拿 `detail.required_ack_cny` 一律 undefined——A2 复核发现的
        // "恒真断言"正是这么来的。逐字段 errors 仍然保留（改名到 detail.errors）。
        detail: { ...(verdict.detail && typeof verdict.detail === 'object' && !Array.isArray(verdict.detail) ? verdict.detail : {}), errors: verdict.errors },
      })
    }
    // 金额级确认的时间戳必须在**保存这一步**生成：放进 buildConsent 会让
    // estimate → confirm 的 consent_hash 漂移（同一个 ack 每次 hash 都变）。
    // 用服务端时钟而不是浏览器传来的值：确认时间是可审计事实，不能由客户端指定。
    if (step === 'automation') {
      const patched = verdict.data?.automation
      // 放款时写时间戳；没有放款时 patch 里带着 `budget_ack_cny: null`，
      // 由归一化把旧确认清掉（**不能删掉这两个键**：浅合并会因此保留上一次的确认）。
      if (patched && Number(patched.budget_ack_cny) > 0) patched.budget_ack_at = nowIso()
    }
    let data = mergeStepData(session, step, verdict.data[step] ?? verdict.data)
    // 频道/配置更新（任一写操作都可以顺带改执行通道）
    if (body?.channel && ['auto', 'direct', 'harness'].includes(body.channel)) data = { ...data, channel: body.channel }
    if (body?.config_id !== undefined && body?.config_id !== null && body?.config_id !== '') data = { ...data, config_id: Number(body.config_id) }
    const normalized = normalizeWizardData(data)
    const nextStep = (() => {
      const idx = steps.indexOf(step)
      return idx >= 0 && idx < steps.length - 1 ? steps[idx + 1] : step
    })()
    // 任何普通步骤写入都可能改变预检事实或风险集合；接受记录也必须重新勾选。
    // 例外：已有作品模式下的 style / automation 只影响写作策略与预算，不改变被扫描的
    // 结构 / 设定 / 剧情事实。若也作废预检，流程必然变成「预检通过 → 填文风 → 填策略 →
    // 确认时永远 PREFLIGHT_REQUIRED」（向导里根本走不完）。
    const preservesPreflight = session.mode === 'existing' && (step === 'style' || step === 'automation')
    const nextData = preservesPreflight ? normalized : { ...normalized, accepted_warning_ids: [] }
    const updated = autopilotStore.updateWizard(session.wizard_id, {
      data: nextData,
      // 新建作品在"最终确认"之前并没有真正落库：不得把状态写成 WORK_CREATED。
      status: session.mode === 'existing' || session.work_id ? 'WORK_SELECTED' : 'WIZARD_DRAFT',
      current_step: String(body?.next_step || nextStep),
      // 预检结论绑定的是当时的向导数据；修改设定/策略后必须重新扫描，
      // 否则旧的 warning 集合可能把新风险误当成已接受。
      preflight: preservesPreflight ? (session.preflight || null) : null,
      estimate: null,
    })
    return sendJSON(res, 200, { ok: true, warnings: verdict.warnings || [], wizard: wizardView(updated) })
  }

  async function runWizardPreflight(req, res, session, initialBody = null) {
    // 预检请求可能同时携带作者对本次 warning 的接受结果。写回向导后，
    // estimate/consent hash 才能准确记录作者接受了哪些风险。
    const body = initialBody || await readBody(req).catch(() => ({}))
    const requestedAccepted = Array.isArray(body?.data?.accepted_warning_ids)
      ? body.data.accepted_warning_ids.map((id) => String(id)).slice(0, 200)
      : Array.isArray(body?.accepted_warning_ids)
        ? body.accepted_warning_ids.map((id) => String(id)).slice(0, 200)
        : null
    if (session.mode === 'new') {
      const data = normalizeWizardData(session.data || {})
      const items = []
      const push = (id, label, status, message, extra = {}) => items.push({
        id, group: 'plan', label, status, severity: status === 'BLOCK' ? 'critical' : status === 'WARNING' ? 'medium' : 'info',
        message, evidence: extra.evidence || null, suggestion: extra.suggestion || '', est_calls: extra.est_calls || 0,
        needs_confirm: extra.needs_confirm === true, fill: extra.fill || null, jump: extra.jump || null,
      })
      push('plan.title', '作品名称', data.name.title ? 'PASS' : 'BLOCK', data.name.title ? `名称：${data.name.title}` : '作品名称为空：不会创建空作品', { suggestion: '回到第一步填写作品名称', jump: 'name' })
      push('plan.basis', '基础设定', data.basis ? 'PASS' : 'WARNING', '基础设定会写入作品（世界观/尺度/视角）', { jump: 'basis' })
      push('plan.world', '世界观与设定', data.world.length ? 'PASS' : 'WARNING', data.world.length ? `${data.world.length} 条设定` : '没有世界观设定（生成质量会下降）', { jump: 'world', fill: { kind: 'suggest_world', label: 'AI 生成世界观候选' }, est_calls: data.world.length ? 0 : 1, needs_confirm: true })
      push('plan.cast', '角色', data.cast.length ? 'PASS' : 'WARNING', data.cast.length ? `${data.cast.length} 个角色` : '没有角色卡（模型无法稳定维持人物）', { jump: 'cast', fill: { kind: 'suggest_characters', label: 'AI 生成角色候选' }, est_calls: data.cast.length ? 0 : 1, needs_confirm: true })
      push('plan.plot', '剧情线与大纲', (data.plot.lines.length || data.plot.chapters.length) ? 'PASS' : 'WARNING', data.plot.lines.length ? `${data.plot.lines.length} 条剧情线 / ${data.plot.chapters.length} 章大纲` : '没有剧情线或章大纲（会按占位章节生成）', { jump: 'plot', fill: { kind: 'suggest_plotlines', label: 'AI 生成剧情线候选' }, est_calls: (data.plot.lines.length || data.plot.chapters.length) ? 0 : 1, needs_confirm: true })
      push('plan.style', '文风与红线', (data.style.style_positive || data.style.banned_words || data.style.banned_ai_phrases) ? 'PASS' : 'WARNING', '未填文风时使用作品现有设置；新建作品会使用默认红线', { jump: 'style' })
      const ch = resolveChannel({ workId: 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
      push('plan.channel', 'AI 执行通道', ch.ok ? 'PASS' : 'BLOCK', ch.ok ? `${ch.provider} / ${ch.model}（${ch.channel}）` : `无法解析执行通道：${ch.reason}`, { suggestion: ch.ok ? '' : '到 AI 设置里配置可用模型', jump: 'confirm' })
      const blocking = items.filter((i) => i.status === 'BLOCK')
      const warnings = items.filter((i) => i.status === 'WARNING')
      const preflight = {
        work_id: 0, scanned_at: nowIso(), items,
        verdict: blocking.length ? 'BLOCK' : warnings.length ? 'WARN' : 'PASS',
        summary: { total: items.length, passed: items.filter((i) => i.status === 'PASS').length, warnings: warnings.length, blocking: blocking.length },
        blocking_ids: blocking.map((i) => i.id), warning_ids: warnings.map((i) => i.id),
        needs_risk_accept: warnings.length > 0, estimate_calls_for_fills: items.reduce((n, i) => n + i.est_calls, 0),
      }
      const warningIds = warnings.map((i) => i.id)
      const accepted = requestedAccepted === null
        ? (session.data?.accepted_warning_ids || [])
        : requestedAccepted.filter((id) => warningIds.includes(id))
      const updated = autopilotStore.updateWizard(session.wizard_id, {
        data: normalizeWizardData({ ...(session.data || {}), accepted_warning_ids: accepted }),
        preflight, status: blocking.length ? 'NEEDS_INPUT' : 'PLAN_READY', current_step: blocking.length ? 'preflight' : 'style',
      })
      return sendJSON(res, 200, { ok: true, preflight, wizard: wizardView(updated) })
    }
    if (!session.work_id) return sendError(res, 400, '请先选择作品', { code: 'WORK_NOT_SELECTED' })
    const source = outlineOf(db,session.work_id)
    const requested = body?.outline_mode || session.preflight?.outline?.mode
    // 未使用阶段功能且没有任何剧情线的历史 API 客户端保留原占位授权协议。
    const outline = source.lines.length || requested
      ? checkOutline(source,workSelectionOf(session).selected,requested==='arc' ? 'arc' : requested==='detail' ? 'detail' : 'milestone') : null
    const preflight = runPreflight({
      db, workId: session.work_id, outline, memory:await deps.memoryStatus?.(session.work_id),
      resolveRoute: deps.resolveRoute ? (args) => deps.resolveRoute(args) : null,
      channel: session.data?.channel || 'auto',
      harnessAvailable: !!(deps.harnessAvailable && deps.harnessAvailable()),
    })
    const warningIds = Array.isArray(preflight.warning_ids) ? preflight.warning_ids.map(String) : []
    const accepted = requestedAccepted === null
      ? (session.data?.accepted_warning_ids || [])
      : requestedAccepted.filter((id) => warningIds.includes(id))
    const updated = autopilotStore.updateWizard(session.wizard_id, {
      data: normalizeWizardData({ ...(session.data || {}), accepted_warning_ids: accepted }),
      preflight, status: preflight.verdict === 'BLOCK' ? 'NEEDS_INPUT' : 'WORK_SELECTED',
      current_step: preflight.verdict === 'BLOCK' ? 'preflight' : 'automation',
    })
    return sendJSON(res, 200, { ok: true, preflight, wizard: wizardView(updated) })
  }

  async function estimateWizard(req, res, session) {
    const body = await readBody(req).catch(() => ({}))
    // 允许先落一步 automation（UI 的"下一步"就是先存后估算）。
    let current = session
    if (body?.data && typeof body.data === 'object') {
      const merged = normalizeWizardData({ ...(session.data || {}), ...body.data })
      // 估算只刷新授权口径；已有作品的完整性预检仍然有效，避免正常的
      // “预检 → 自动化 → 估算”流程被自己清掉预检结果。
      current = autopilotStore.updateWizard(session.wizard_id, { data: merged, estimate: null })
    }
    const result = estimateForSession(current)
    if (!result.ok) {
      if (result.reason === 'HARNESS_UNAVAILABLE') {
        return sendError(res, 409, `Harness 通道不可用：${result.detail || ''}`, { code: 'HARNESS_UNAVAILABLE' })
      }
      return sendError(res, 409, `无法估算：${result.reason} ${result.detail || ''}`.trim(), { code: 'NEEDS_CONFIG', detail: result })
    }
    autopilotStore.updateWizard(session.wizard_id, {
      // placeholder_chapters / warnings 一起存：刷新后恢复向导时确认页仍能画出占位勾选与跳转，
      // 只存 estimate 会让"勾选占位"整块消失（服务端却仍会按缺口 409）。
      estimate: { ...result.estimate, consent_hash: result.consent.hash, placeholder_chapters: result.placeholder_chapters, warnings: result.warnings },
    })
    return sendJSON(res, 200, result)
  }

  /** NS-016：确认幂等指纹 = 幂等键 + 向导 + 模式 + 目标作品 + 授权摘要（任一项不同都不得复用同键）。 */
  function confirmFingerprintOf({ key, wizardId, mode, workId, consentHash }) {
    return sha256(stableStringify({
      idempotency_key: String(key || ''),
      wizard_id: String(wizardId || ''),
      mode: String(mode || ''),
      work_id: Number(workId) || 0,
      consent_hash: String(consentHash || ''),
    }))
  }

  function idemError(message, code, detail = null) {
    const err = new Error(message)
    err.code = code
    if (detail) err.detail = detail
    return err
  }

  async function confirmWizard(req, res, session) {
    const body = await readBody(req)
    if (body?.confirmed !== true) {
      return sendError(res, 400, '最终确认需要作者显式点击确认（confirmed=true）', { code: 'CONFIRM_REQUIRED' })
    }
    // 即使是重复确认也要求带回估算时的授权 hash；不能用一个裸 confirmed
    // 请求读取/复用一次性运行授权，旧客户端应重新走估算拿到 hash。
    const providedHash = String(body?.consent_hash || '')
    if (!providedHash) {
      return sendError(res, 409, '最终确认必须带回估算时下发的 consent_hash', { code: 'CONSENT_HASH_REQUIRED' })
    }
    // 并发确认 / 已消费后的重放：任何结论都以**此刻库里**的向导状态为准，不用进入本函数前的旧快照。
    const freshSession = autopilotStore.getWizard(session.wizard_id) || session
    session = freshSession
    const existingForWizard = autopilotStore.listRuns({}).find((r) => r.wizard_id === session.wizard_id) || null
    if (existingForWizard && (session.status === 'CONSUMED' || session.status === 'PLAN_READY')) {
      const existing = existingForWizard
      // NS-016：已消费后的重放也必须校验授权摘要与绑定字段；错摘要 / 跨向导复用同键一律拒绝。
      // 新建作品在确认前后 work_id 由 0 变成真实 id：估算下发的是预览摘要（work_id=0），
      // 落库的是最终摘要（work_id=真实 id）——两者都对应同一份授权内容，均可通过校验；
      // 其它任何摘要（含错摘要、改过设置后的摘要）一律拒绝。
      const replayEstimate = estimateForSession(session)
      const replayChannel = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
      let issuedPreviewHash = null
      if (replayEstimate.ok && replayChannel.ok) {
        issuedPreviewHash = buildConsent({
          data: { ...normalizeWizardData(session.data || {}), accepted_warning_ids: session.data?.accepted_warning_ids || [] },
          workId: session.mode === 'new' ? 0 : (session.work_id || 0),
          mode: session.mode, channel: replayChannel.requested, configId: replayChannel.config_id,
          model: replayChannel.model, estimate: replayEstimate.estimate,
        }).hash
      }
      const storedHash = String(existing.consent_hash || '')
      if (providedHash !== storedHash && !(issuedPreviewHash && providedHash === issuedPreviewHash)) {
        return sendError(res, 409, '授权内容与已确认的估算不一致：请重新估算并再次确认', {
          code: 'CONSENT_HASH_MISMATCH', detail: { got: providedHash },
        })
      }
      const providedKey = body?.idempotency_key === undefined || body?.idempotency_key === null || body?.idempotency_key === ''
        ? '' : String(body.idempotency_key)
      if (providedKey && providedKey !== String(existing.idempotency_key || '')) {
        return sendError(res, 409, '同一向导已用另一幂等键确认：拒绝用新键重放', {
          code: 'IDEMPOTENCY_KEY_CONFLICT', detail: { existing_run_id: existing.run_id },
        })
      }
      if (session.mode !== existing.mode || Number(session.work_id || 0) !== Number(existing.work_id || 0)) {
        return sendError(res, 409, '向导的目标与已确认的运行不一致：拒绝复用', {
          code: 'CONSENT_HASH_MISMATCH', detail: { existing_run_id: existing.run_id },
        })
      }
      return sendJSON(res, 200, {
        ok: true, run: existing, reused: true, created: false, work_id: existing.work_id,
        consent_hash: existing.consent_hash, provisioned: null,
      })
    }
    if (session.status === 'CONSUMED' && !existingForWizard) {
      return sendError(res, 409, '该向导已确认消费但没有对应的运行：请新建向导重新确认', { code: 'WIZARD_ALREADY_CONFIRMED' })
    }
    const data = normalizeWizardData(session.data || {})
    if (session.mode === 'new' && !data.name.title) {
      return sendError(res, 400, '作品名称为空：不会创建作品、也不会调用 AI', { code: 'TITLE_REQUIRED' })
    }
    const preflight = session.preflight || {}
    if (session.mode === 'existing' && !session.work_id) {
      return sendError(res, 400, '请先选择作品', { code: 'WORK_NOT_SELECTED' })
    }
    // 已有作品必须先扫描；新作品若主动做过预检，也必须遵守同一套结论。
    // 这样不会出现“预检显示风险、确认却绕过风险授权”的两套语义。
    if (session.mode === 'existing' && !preflight.scanned_at) {
      return sendError(res, 409, '已有作品必须先执行完整性检测（POST /wizard/:id/preflight）', { code: 'PREFLIGHT_REQUIRED' })
    }
    if (preflight.outline && !preflight.outline.ok) return sendError(res,409,preflight.outline.problems?.join(' ') || '请先补齐阶段挂靠和目标',{code:'NEEDS_OUTLINE_PLAN',detail:preflight.outline})
    if (preflight.scanned_at && preflight.verdict === 'BLOCK') {
      return sendError(res, 409, `存在阻塞项，不能开始：${(preflight.blocking_ids || []).join(', ')}`, { code: 'PREFLIGHT_BLOCKED', detail: preflight })
    }
    if (preflight.scanned_at && preflight.verdict === 'WARN') {
      if (body?.accept_warnings !== true) {
        return sendError(res, 409, '存在警告项：请显式接受风险（accept_warnings=true）或先补齐', { code: 'WARNINGS_NOT_ACCEPTED', detail: { warning_ids: preflight.warning_ids } })
      }
      // 布尔确认必须和向导里实际保存的 warning id 对上；不能只传一个。
      const accepted = new Set((session.data?.accepted_warning_ids || []).map(String))
      const missing = (preflight.warning_ids || []).map(String).filter((id) => !accepted.has(id))
      if (missing.length) {
        return sendError(res, 409, '警告接受记录不完整：请回到预检页勾选并重新检测', {
          code: 'WARNINGS_NOT_ACCEPTED', detail: { warning_ids: preflight.warning_ids, missing_warning_ids: missing },
        })
      }
    }
    const ch = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
    if (!ch.ok) {
      const code = ch.reason === 'HARNESS_UNAVAILABLE' ? 'HARNESS_UNAVAILABLE' : 'NEEDS_CONFIG'
      return sendError(res, 409, `AI 通道不可用：${ch.reason} ${ch.detail || ''}`.trim(), { code, detail: ch })
    }
    const estimateResult = estimateForSession(session)
    if (!estimateResult.ok) return sendError(res, 409, `无法估算：${estimateResult.reason}`, { code: 'NEEDS_CONFIG', detail: estimateResult })
    const estimate = estimateResult.estimate
    // 价格未定：必须显式接受"费用无法核实"（不能默认放行）。
    if (estimate.status === 'unknown') {
      const automation = { ...(session.data?.automation || {}), accept_unpriced: body?.accept_unpriced === true }
      if (body?.accept_unpriced !== true) {
        return sendError(res, 409, '该模型没有价格表价格：实际费用将未知。确认运行需要显式接受（accept_unpriced=true）', { code: 'PRICE_UNKNOWN_ACK_REQUIRED', detail: { model: ch.model } })
      }
      // 把接受位写回会话数据，供 buildConsent 读取。
      Object.assign(session.data, { automation })
    }
    const consentPreview = buildConsent({
      data: { ...normalizeWizardData(session.data || {}), accepted_warning_ids: session.data?.accepted_warning_ids || [] },
      workId: session.work_id || 0, mode: session.mode, channel: ch.requested, configId: ch.config_id, model: ch.model, estimate,
    })
    if (providedHash !== consentPreview.hash) {
      return sendError(res, 409, '授权内容与估算时不一致（可能在估算后又改了设置）：请重新估算并再次确认', {
        code: 'CONSENT_HASH_MISMATCH', detail: { expected: consentPreview.hash, got: providedHash },
      })
    }

    // 没有「本章目标」的章会让 P3.1 本章边界与 P4 越界判定整段跳过（按占位章节浓缩）。
    // 以前这里是静默的：作者以为每章都有目标，实际整本按占位跑（2026-12-14 实测）。
    // 现在必须显式接受；确认位进 consent（不进 hash），审计能回答"这次是不是被授权带占位章跑"。
    const placeholders = placeholderChaptersOf(session, data)
    if (placeholders.missing.length > 0 && body?.accept_placeholder_chapters !== true) {
      return sendError(res, 409,
        `${placeholders.missing.length} 章没有「本章目标」（共 ${placeholders.total} 章）：${session.mode === 'existing' ? '请先在「故事设计 → 细纲」填写本章目标' : '请先在剧情步骤生成章节计划'}，或显式接受按占位章节浓缩`,
        {
          code: 'PLACEHOLDER_CHAPTERS_NOT_ACKED',
          detail: { missing_count: placeholders.missing.length, total: placeholders.total, sample: placeholders.missing.slice(0, 10) },
        })
    }

    // 幂等键先于任何副作用确定，并在建书前检查是否被别的请求占用（NS-016）。
    const idempotencyKey = String(body?.idempotency_key || `wizard:${session.wizard_id}:${consentPreview.hash.slice(0, 12)}`)
    const priorByKey = autopilotStore.findRunByIdempotencyKey(idempotencyKey)
    if (priorByKey) {
      // 同键但属于别的向导 / 模式 / 目标 / 授权摘要 → 拒绝（不建书、不消费第二个向导）。
      const sameWizard = String(priorByKey.wizard_id || '') === String(session.wizard_id)
      const sameHash = String(priorByKey.consent_hash || '') === consentPreview.hash
      const sameMode = priorByKey.mode === session.mode
      const sameTarget = session.mode === 'existing'
        ? Number(priorByKey.work_id || 0) === Number(session.work_id || 0)
        : true
      if (!(sameWizard && sameHash && sameMode && sameTarget)) {
        return sendError(res, 409, '该幂等键已被另一个确认请求占用（向导 / 模式 / 目标 / 授权摘要不一致）：拒绝复用', {
          code: 'IDEMPOTENCY_KEY_CONFLICT', detail: { existing_run_id: priorByKey.run_id, existing_wizard_id: priorByKey.wizard_id || null },
        })
      }
      // 同一向导同键同摘要：把向导补记为已消费（若之前遗留未消费），返回既有运行。
      if (session.status !== 'CONSUMED') {
        autopilotStore.updateWizard(session.wizard_id, {
          status: 'CONSUMED', work_id: priorByKey.work_id,
          estimate: { ...estimate, consent_hash: priorByKey.consent_hash },
        })
      }
      return sendJSON(res, 200, {
        ok: true, run: priorByKey, reused: true, created: false, work_id: priorByKey.work_id,
        consent_hash: priorByKey.consent_hash, provisioned: null,
      })
    }

    // 1) 建书 + 建运行 + 消费向导：**同一个事务**（NS-016）。
    //    中途任何一步失败整体回滚——不留下没有运行的已消费向导，也不留下没有运行的孤儿作品。
    //    afterWorkCreated（外部通知/索引）与 appendEvent/engine.start 在提交之后执行。
    let result
    try {
      result = withTx(() => {
        // 事务内重读向导：并发的第二个确认在这里看到 CONSUMED → 走复用分支，不再建第二本书。
        const current = autopilotStore.getWizard(session.wizard_id)
        if (!current) throw idemError('向导不存在', 'WIZARD_NOT_FOUND')
        // 注意：新作品向导通过预检后状态就是 PLAN_READY（尚未确认）；只有**存在对应运行**才算已消费。
        const reuse = autopilotStore.listRuns({}).find((r) => r.wizard_id === session.wizard_id) || null
        if (reuse) {
          // 新作品确认前后 work_id 由 0 变为真实 id：授权摘要对应两版（预览 / 最终）都属同一份授权。
          const finalReplay = buildConsent({
            data: { ...normalizeWizardData(current.data || session.data || {}), accepted_warning_ids: current.data?.accepted_warning_ids || session.data?.accepted_warning_ids || [] },
            workId: reuse.work_id, mode: current.mode || session.mode, channel: ch.requested, configId: ch.config_id, model: ch.model, estimate,
          }).hash
          const stored = String(reuse.consent_hash || '')
          if (stored !== consentPreview.hash && stored !== finalReplay) {
            throw idemError('授权内容与已确认的估算不一致：请重新估算并再次确认', 'CONSENT_HASH_MISMATCH')
          }
          return { replayed: true, existing: reuse }
        }
        if (current.status === 'CONSUMED') throw idemError('该向导已确认消费但没有对应的运行', 'WIZARD_ALREADY_CONFIRMED')
        let workId = current.work_id
        let chapters = []
        let created = null
        if (current.mode === 'new') {
          created = provisionNewWork({ db, data })
          workId = created.work_id
          chapters = created.chapter_ids.map((id, i) => ({ chapter_id: id, title: db.prepare('SELECT title FROM chapters WHERE id = ?').get(id)?.title || '', index: i + 1, target_words: 0, skip: false }))
          const wordsAvg = Math.round(((Number(data.basis.words_min) || 1800) + (Number(data.basis.words_max) || 2600)) / 2)
          chapters = chapters.map((c) => ({ ...c, target_words: wordsAvg }))
        } else {
          // 复用已有作品：向导里明确填了题材才回写 works.genre（genre_source=wizard）；没填不动，
          // 保留作者手填或 G1 推断的来源，避免把"复用作品"误记成新选题材。
          if (data.name?.genre) {
            try {
              const updatedGenre = writeWizardGenre(db, workId, data.name.genre)
              if (updatedGenre > 0) {
                logger('info', 'ocb_wizard_genre_written', `复用作品 #${workId}：向导题材已写入 works.genre（${data.name.genre}）`, { work_id: workId })
              }
            } catch (e) {
              // 题材元数据回写失败不阻断成书（引擎上下文由 genre_contract 推断兜底）。
              logger('warn', 'ocb_wizard_genre_write_failed', `复用作品 #${workId} 题材回写失败（不阻断）：${e?.message || e}`, { work_id: workId })
            }
          }
          // NS-036：确认前**重查**选章（与估算 / 计划同一份阅读顺序投影），不沿用估值时的快照；
          // 作品变化导致可运行章数为 0 时拒绝，不建运行。
          chapters = workSelectionOf({ ...current, work_id: workId }).selected
          if (chapters.filter((c) => !c.skip).length === 0) {
            throw idemError('按当前授权没有可运行的章节（全部被跳过）：请调整"跳过已有正文/章节范围"', 'NO_RUNNABLE_CHAPTERS')
          }
        }

        // 章 → 剧情线：计划章条里可能只有 plotline_title（向导里的剧情线没有 DB id），
        // 这里用**刚建好/已有的** plotlines 把标题解析成真 id —— P3.4 的大纲层按章收窄要的是真 id。
        const plotlineIdByTitle = new Map(
          (workId ? db.prepare('SELECT id, title FROM plotlines WHERE work_id = ?').all(workId) : [])
            .map((r) => [String(r.title || '').trim(), Number(r.id)])
        )
        const dbGoals = existingDbChapterGoals(current)
        let planChapters = (data.plot?.chapters || []).map((c) => {
          const next = { ...c }
          // 注意不能写 `Number(...) <= 0`：undefined 会变成 NaN，`NaN <= 0` 为 false，
          // 没有 plotline_id 的章条会整段跳过解析（H3/H4 实测）。沿用 `> 0` 的肯定判定。
          if (!(Number(next.plotline_id) > 0)) {
            const resolved = plotlineIdByTitle.get(String(next.plotline_title || '').trim())
            if (resolved) next.plotline_id = resolved
          }
          const index = Number(next.index) || 0
          // 已有作品没有 plot 步骤：把细纲/章节契约里的本章目标补进计划副本，
          // 这样 P3.1 本章边界与 P4 越界拦截对已有作品同样生效（不改向导草稿）。
          if (current.mode === 'existing' && index > 0 && !String(next.goal || '').trim()) {
            const dbGoal = dbGoals.get(index)
            if (dbGoal) next.goal = dbGoal
          }
          return next
        })
        let outlineMode = null
        if (current.mode === 'existing') {
          const source = outlineOf(db,workId)
          if (source.lines.length || current.preflight?.outline) {
            outlineMode = current.preflight?.outline?.mode || 'milestone'
            const checked = checkOutline(source,chapters,outlineMode)
            if (!checked.ok) throw idemError('阶段挂靠或目标已变化，请重新预检。'+checked.problems.join(' '),'NEEDS_OUTLINE_PLAN',checked)
          }
          planChapters = source.rows.map(({index,plotline_id,goal,must_include,hook}) => ({index,plotline_id,goal,must_include,hook}))
        }
        // 只喂给 buildRunPlan 的副本：向导会话数据保持作者看到的原样（解析出来的 id 是运行期事实）。
        const planData = { ...data, plot: { ...(data.plot || {}), chapters: planChapters } }

        // 2) 用真实 work_id 重建最终授权（预览 hash 已在上面校验过一致性）。
        const finalData = normalizeWizardData(current.data || session.data || {})
        // 确认页追加的「接受费用未知」只存在于本次请求/会话（不进 hash）；事务里重读的
        // current.data 没有它，不合并进授权对象就会让作者刚接受的未知价 harness 运行在
        // 首调用被 COST_UNVERIFIABLE 拦下。
        if (estimate.status === 'unknown' && body?.accept_unpriced === true) {
          finalData.automation = { ...(finalData.automation || {}), accept_unpriced: true }
        }
        const finalConsent = buildConsent({
          data: { ...finalData, accepted_warning_ids: current.data?.accepted_warning_ids || session.data?.accepted_warning_ids || [] },
          workId, mode: current.mode, channel: ch.requested, configId: ch.config_id, model: ch.model, estimate,
          acceptPlaceholderChapters: body?.accept_placeholder_chapters === true,
        })
        finalConsent.consent.accepted_at = nowIso()
        const plan = buildRunPlan({
          data: planData, mode: current.mode, workId, chapters, channel: ch.requested, configId: ch.config_id,
          model: ch.model, reasoningEffort: ch.reasoning_effort, estimate,
          preflightDigest: preflightDigest(current.preflight) || null,
        })
        if (outlineMode) plan.outline_mode = outlineMode
        // 运行预算取**授权对象里的那一份**，而不是再算一次 data.automation.budget_cny：
        // 两处各算一次就会分叉（buildConsent 会按金额级确认规则兜底），
        // 于是"授权写 2 元、run 却按 50 元花"这种最坏的形态就出现了。
        const budgetMicros = Number(finalConsent.consent.budget_micros) || 0
        const fingerprint = confirmFingerprintOf({
          key: idempotencyKey, wizardId: current.wizard_id, mode: current.mode, workId, consentHash: finalConsent.hash,
        })
        const runResult = autopilotStore.createRun({
          workId, wizardId: current.wizard_id, mode: current.mode, channel: ch.channel, configId: ch.config_id,
          model: ch.model, reasoningEffort: ch.reasoning_effort, status: 'PLAN_READY',
          chaptersTotal: chapters.filter((c) => !c.skip).length,
          automationScope: 'one_run', budgetMicros, apiCallLimit: data.automation.api_call_limit,
          idempotencyKey, idempotencyFingerprint: fingerprint,
          consent: finalConsent.consent, consentHash: finalConsent.hash, plan,
        })
        if (!runResult.created && runResult.run) {
          // 同键并发命中既有运行：只有完全同一请求才允许复用（createRun 已校验指纹）。
          const same = String(runResult.run.idempotency_fingerprint || '') === fingerprint
          if (!same) throw idemError('该幂等键已被另一个确认请求占用：拒绝复用', 'IDEMPOTENCY_KEY_CONFLICT', { existing_run_id: runResult.run.run_id })
        }
        autopilotStore.updateWizard(current.wizard_id, {
          status: 'CONSUMED', work_id: workId, estimate: { ...estimate, consent_hash: finalConsent.hash },
        })
        return { replayed: false, created: runResult, provisioned: created, workId, consentHash: finalConsent.hash, chaptersTotal: chapters.filter((c) => !c.skip).length }
      })
    } catch (e) {
      const code = e?.code
      if (code === 'WORK_RUN_ACTIVE' || code === 'IDEMPOTENCY_KEY_CONFLICT' || code === 'NO_RUNNABLE_CHAPTERS'
        || code === 'WIZARD_NOT_FOUND' || code === 'WIZARD_ALREADY_CONFIRMED' || code === 'CONSENT_HASH_MISMATCH') {
        return sendError(res, code === 'WIZARD_NOT_FOUND' ? 404 : 409, e.message, { code, detail: e.detail || null })
      }
      throw e
    }

    if (result.replayed) {
      return sendJSON(res, 200, {
        ok: true, run: result.existing, reused: true, created: false, work_id: result.existing.work_id,
        consent_hash: result.existing.consent_hash, provisioned: null,
      })
    }

    const created = result.provisioned
    const runResult = result.created
    // 外部通知/索引副作用放在事务提交之后：失败只记日志，不撤销已提交的建书 + 运行 + 消费。
    if (created && session.mode === 'new') {
      try {
        if (typeof deps.afterWorkCreated === 'function') await deps.afterWorkCreated(result.workId)
      } catch (e) {
        logger('warn', 'ocb_after_work_created_failed', `新作品后处理失败（不阻断）：${e?.message || e}`, { work_id: result.workId })
      }
    }
    if (runResult.created) {
      autopilotStore.appendEvent(runResult.run.run_id, {
        type: 'created', status: 'PLAN_READY', stage: 'PLAN_READY',
        payload: { message: '运行已创建（获得一次性授权）', consent_hash: result.consentHash, chapters_total: result.chaptersTotal },
      })
      autopilotEngine.start(runResult.run.run_id)
    }
    return sendJSON(res, runResult.created ? 201 : 200, {
      ok: true, created: runResult.created, run: maskRun(runResult.run), work_id: runResult.run.work_id,
      consent_hash: result.consentHash, provisioned: created,
    })
  }

  /** 向导阶段的预运行预算（与运行预算分开，但两阶段 suggest/plan-chapters 共用这一份金额）。 */
  function wizardBudgetMicros(session) {
    const data = normalizeWizardData(session.data || {})
    const cny = Number(data.automation?.budget_cny)
    return Number.isFinite(cny) && cny > 0 ? Math.round(cny * 1_000_000) : 2_000_000
  }

  function mapWizardReserveError(err, { limitCode, limitStatus } = {}) {
    const code = String(err?.code || '')
    if (code === 'API_CALL_LIMIT_REACHED') {
      return { status: limitStatus || 429, code: limitCode || 'API_CALL_LIMIT_REACHED', message: String(err?.message || err), detail: err?.detail || null }
    }
    if (code === 'STAGE_CALL_LIMIT_REACHED') {
      return { status: 429, code: limitCode || code, message: String(err?.message || err), detail: err?.detail || null }
    }
    if (code === 'BUDGET_REACHED' || code === 'BUDGET_EXCEEDED' || code === 'COST_UNVERIFIABLE') {
      return { status: 409, code, message: String(err?.message || err), detail: err?.detail || null }
    }
    return { status: 502, code: 'WIZARD_CALL_FAILED', message: String(err?.message || err), detail: null }
  }

  /** 请求体/配置在出站前就被拒绝的错误码：确定未发送 → 释放预占，不留失败账。 */
  const PRE_OUTBOUND_ERROR_CODES = new Set(['CONFIG_NOT_FOUND', 'CONFIG_MISSING', 'CONFIG_NO_KEY', 'HARNESS_UNAVAILABLE'])

  async function suggestCandidates(req, res, session) {
    const body = await readBody(req)
    const kind = String(body?.kind || '')
    if (!SUGGEST_KINDS.has(kind)) return sendError(res, 400, `未知候选类型：${kind}`, { code: 'UNKNOWN_CANDIDATE_KIND' })
    const ch = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
    if (!ch.ok) return sendError(res, 409, `AI 通道不可用：${ch.reason}`, { code: 'NEEDS_CONFIG', detail: ch })
    const data = normalizeWizardData(session.data || {})
    const brief = [
      `作品名：${data.name.title || '（未命名）'}`,
      `题材：${data.name.genre || '未指定'}；语言：${data.name.language}`,
      `premise：${data.name.premise || '未填写'}`,
      `目标：${data.name.goal || '未填写'}`,
      data.basis.era ? `世界时代：${data.basis.era}` : '',
      data.basis.rules ? `规则：${data.basis.rules}` : '',
      data.cast.length ? `已有角色：${data.cast.map((c) => c.name).join('、')}` : '',
      data.world.length ? `已有设定：${data.world.map((w) => w.title).join('、')}` : '',
    ].filter(Boolean).join('\n')
    const prompt = `${SUGGEST_PROMPTS[kind]}\n\n【作品简报】\n${brief}`
    const system = '你是小说设定编辑，只输出 JSON 数组，不要解释。'
    const maxTokens = 2200
    const table = priceTable()
    // NS-017：价格必须可解析（服务商/模型/版本/有效期/时段取最高价），否则零出站。
    const reserve = estimateReserve({ model: ch.model, priceTable: table, chars: String(prompt).length + system.length, maxTokens, provider: ch.provider })
    if (!reserve.ok) {
      return sendError(res, 409, `无法证明本次调用在预算内（${reserve.reason}）：未发起 AI 候选调用`, {
        code: 'COST_UNVERIFIABLE', detail: { reason: reserve.reason, model: ch.model },
      })
    }
    const callId = newId('call')
    const startedAt = nowIso()
    const requestHash = sha256(stableStringify({ stage: 'WIZARD_SUGGEST', kind, model: ch.model, config_id: ch.config_id, max_tokens: maxTokens, prompt }))
    // NS-014：次数与金额都在**出站前**同步原子预占（并发请求不可能同时挤过最后一个名额）。
    try {
      autopilotStore.reserveAttempt({
        callId, runId: `wizard:${session.wizard_id}`, workId: session.work_id || 0, chapterId: null,
        stage: 'WIZARD_SUGGEST', channel: ch.channel, provider: ch.provider, model: ch.model,
        reasoningEffort: ch.reasoning_effort, requestHash, priceTableVersion: table.version,
        reservedCostMicros: Number(reserve.reserve_micros), startedAt, retryIndex: 0,
        apiCallLimit: MAX_SUGGESTS_PER_SESSION, budgetLimitMicros: wizardBudgetMicros(session), pauseNearBudget: false,
      })
    } catch (e) {
      const m = mapWizardReserveError(e, { limitCode: 'SUGGEST_LIMIT_REACHED', limitStatus: 429 })
      const msg = m.code === 'SUGGEST_LIMIT_REACHED'
        ? `本次向导已生成 ${e?.detail?.calls ?? MAX_SUGGESTS_PER_SESSION} 次 AI 候选（上限 ${MAX_SUGGESTS_PER_SESSION}）：请人工补齐或重新开始向导`
        : m.message
      return sendError(res, m.status, msg, { code: m.code, detail: m.detail })
    }
    // 派发标记（出站前落库）：此后中断 = 可能已发送 → 重启时转为未决，不得自动重发。
    autopilotStore.markAttemptDispatched(callId)
    const t0 = Date.now()
    let result
    try {
      result = await deps.callModel({
        run: {
          run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0,
          // NS-004：选中的配置必须贯穿请求——带 config_id，宿主据此直达所选服务，账本同源。
          config_id: ch.config_id, channel: ch.channel, model: ch.model,
          reasoning_effort: ch.reasoning_effort, provider: ch.provider, consent: {}, plan: {},
        },
        chapterId: null, stage: 'WIZARD_SUGGEST', prompt, system, maxTokens, signal: null,
        meta: { call_id: callId, retry_index: 0 },
      })
    } catch (e) {
      const code = String(e?.code || '')
      if (PRE_OUTBOUND_ERROR_CODES.has(code)) {
        autopilotStore.releaseAttempt(callId, { fromDispatched: true })
        return sendError(res, 409, `AI 通道不可用：${e?.message || code}`, { code: 'NEEDS_CONFIG', detail: { reason: code } })
      }
      // NS-014：失败尝试同样入账（保留预占估算、费用未知、次数已占）。
      autopilotStore.settleAttempt(callId, {
        success: false, finished_at: nowIso(), duration_ms: Math.max(0, Date.now() - t0),
        usage_available: false, usage_unknown_reason: 'CALL_FAILED',
        estimated_cost_micros: Number(reserve.reserve_micros) || 0, actual_cost_micros: null,
        price_table_version: table.version, error_code: code || 'CALL_FAILED',
        channel: ch.channel, provider: ch.provider, model: ch.model, reasoning_effort: ch.reasoning_effort,
      })
      return sendError(res, 502, `AI 候选生成失败：${e?.message || e}`, { code: 'SUGGEST_CALL_FAILED', detail: { call_id: callId } })
    }
    const usage = normalizeUsage(result?.usage)
    const priced = computeCostMicros(ch.model, usage, table, { provider: ch.provider, at: startedAt })
    const reserveMicros = Number(reserve.reserve_micros) || 0
    autopilotStore.settleAttempt(callId, {
      success: true, finished_at: nowIso(), duration_ms: Math.max(0, Date.now() - t0),
      channel: result?.channel || ch.channel, provider: result?.provider || ch.provider,
      model: result?.model || ch.model, reasoning_effort: ch.reasoning_effort,
      finish_reason: String(result?.finish_reason || ''), ...usage,
      price_table_version: table.version,
      estimated_cost_micros: priced.status === 'known' ? null : reserveMicros,
      actual_cost_micros: priced.status === 'known' ? Number(priced.cost_micros) : null,
      error_code: priced.status === 'known' ? '' : priced.reason,
      price_period: priced.price_period || '', cost_raw_units: priced.cost_raw_units || '',
    })
    const raw = String(result?.text || '')
    let candidates = (() => {
      try { const parsed = JSON.parse(raw.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim()); return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []) } catch { return [] }
    })()
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return sendError(res, 502, 'AI 没有返回可解析的候选数组：没有写入任何正典', { code: 'SUGGEST_UNPARSABLE', detail: { call_id: callId } })
    }
    candidates = candidates.slice(0, 30)
    const diff = { existing: kind === 'characters' ? data.cast.map((c) => c.name) : data.world.map((w) => w.title), incoming: candidates.map((c) => c?.name || c?.title || '') }
    return sendJSON(res, 200, {
      ok: true, kind, candidates, diff,
      source: 'model', model: ch.model, call_id: callId,
      usage: { ...usage, cost_known: priced.status === 'known', cost_cny: priced.status === 'known' ? formatCny(priced.cost_micros) : null },
      note: '候选**不会**自动写入正典：必须由作者确认后调用 apply-candidates',
    })
  }

  /**
   * POST /wizard/:id/plan-chapters —— 按剧情线逐块生成「每章情节」。
   *
   * 为什么不复用 suggestCandidates：那是"生成候选给你挑"，一次一个数组、受
   * MAX_SUGGESTS_PER_SESSION=8 约束；这里是"把几百章补齐"，必须分批、可续跑、只补缺。
   * 两者共用同一个向导用量账本（run_id = wizard:<id>），但阶段名与上限各自独立——
   * 本端点的独立上限是 24 次（PLAN_MAX_BLOCKS_PER_REQUEST），**不提高**既有候选上限。
   *
   * 五条硬口径：
   *   ① 逐块调用：每块最多 PLAN_BLOCK_SIZE(12) 章；块数 > 24 直接 400（不偷偷少生成）；
   *   ② 续跑不重复付费：force=false 时只生成"还有章没有 goal"的块；
   *   ③ 部分失败：200 + missing[]/errors[]，已成功块照样保留（作者可再点一次）；
   *   ④ 全失败：502，且不写任何数据；
   *   ⑤ **不写正典库**：只更新向导草稿（章节计划属于运行计划，确认时才进 run.plan）。
   */
  async function planWizardChapters(req, res, session, batch = null) {
    const body = batch?.body || await readBody(req)
    if (session.status === 'CONSUMED' || session.status === 'PLAN_READY') {
      return sendError(res, 409, '该向导已确认并启动运行：请新建一个向导再生成章节计划', { code: 'WIZARD_ALREADY_CONFIRMED' })
    }
    const force = body?.force === true
    const maxChapters = Number(body?.max_chapters) > 0 ? Math.min(500, Math.floor(Number(body.max_chapters))) : 500
    const data = normalizeWizardData(session.data || {})
    const counts = chaptersForEstimate(session)
    const numbers = batch ? batch.blocks.flatMap(b=>b.indexes) : (session.mode === 'new'
      ? Array.from({ length: Math.min(maxChapters, Math.max(0, Number(counts.chapters) || 0)) }, (_, i) => i + 1)
      : (counts.selected || []).filter((c) => !c.skip).map((c) => Number(c.index) || 0).filter((n) => n > 0))
      .slice(0, maxChapters)
    if (batch && !numbers.length) return sendJSON(res,200,{ ok:true,blocks:0,calls:0,estimated_cost:0,candidates:[],missing:[],errors:[] })
    if (!numbers.length) {
      return sendError(res, 400, '没有可生成的章节：请先填总章节数/选作品，或检查"跳过已有正文"授权', { code: 'NO_PLAN_CHAPTERS' })
    }
    const existing = data.plot?.chapters || []
    const byIndex = new Map(existing.map((c) => [Number(c.index) || 0, c]))
    // 既有作品的章节目标存于细纲 detail_json。章节计划端点也必须读这份真值，
    // 否则作者刚应用完 240 章目标，下一次“续跑”仍会误判整本缺目标并再次计费。
    const dbByIndex = session.mode === 'existing' && session.work_id
      ? new Map(outlineOf(db, session.work_id).rows.map((c) => [Number(c.index), c]))
      : new Map()
    const rows = numbers.map((n) => ({ ...(dbByIndex.get(n) || {}), ...(byIndex.get(n) || {}), index: n }))
    const allocated = allocateChapterPlan({ chapters: rows, lines: data.plot?.lines || [] })
    // 补缺口径统一按**章**（A1/C5）：force=false 只有"还缺字段的章"才算待补，
    // 按块判会让整本 240 章里只缺 1 章的作品也整块重发、把作者手写的目标覆盖掉。
    const chapterNeedsWork = (c) => planGapsOf(c).length > 0
    const pendingChapters = force ? allocated.chapters.length : allocated.chapters.filter(chapterNeedsWork).length
    // 无事可做：直接 200 + 0 块（不再因为"作品总章数 ≥289"被无意义地 400 掉）。
    if (pendingChapters === 0) {
      return sendJSON(res, 200, {
        ok: true, blocks: 0, calls: 0, updated: 0,
        missing: [], errors: [], skipped_existing: true,
        message: '所有章节都已有本章情节（目标/要点/钩子）：没有发起调用（续跑不重复付费）',
        wizard: wizardView(session),
      })
    }
    const pending = batch?.blocks || allocated.blocks.filter((b) => b.chapters.some(chapterNeedsWork) || force)
    // 上限按**待补章数**换算的块数判：只补 3 章的作品不该被"整本 300 章 = 25 块"拒掉。
    if (pending.length > PLAN_MAX_BLOCKS_PER_REQUEST) {
      return sendError(res, 400,
        `本次需要补 ${pendingChapters} 章（合 ${pending.length} 块，每块 ${PLAN_BLOCK_SIZE} 章），超过单次上限 ${PLAN_MAX_BLOCKS_PER_REQUEST} 块：请用 max_chapters 缩小范围`,
        { code: 'PLAN_TOO_MANY_CALLS', detail: { blocks: pending.length, pending_chapters: pendingChapters, block_size: PLAN_BLOCK_SIZE, max_blocks: PLAN_MAX_BLOCKS_PER_REQUEST } })
    }
    const usedCalls = wizardPlanCalls(session.wizard_id)
    const budget = Math.max(0, PLAN_MAX_BLOCKS_PER_REQUEST - usedCalls)
    const attempted = pending.slice(0, budget)
    if (!attempted.length) {
      return sendError(res, 429,
        `本次向导已生成 ${usedCalls} 次章节计划（上限 ${PLAN_MAX_BLOCKS_PER_REQUEST} 次）：请人工补齐或重新开始向导`,
        { code: 'PLAN_CHAPTER_LIMIT_REACHED', detail: { used: usedCalls, max: PLAN_MAX_BLOCKS_PER_REQUEST } })
    }
    const ch = resolveChannel({ workId: session.work_id || 0, channel: session.data?.channel || 'auto', configId: session.data?.config_id })
    if (!ch.ok) return sendError(res, 409, `AI 通道不可用：${ch.reason}`, { code: 'NEEDS_CONFIG', detail: ch })
    const brief = [
      `作品名：${data.name.title || '（未命名）'}`,
      `题材：${data.name.genre || '未指定'}`,
      `premise：${data.name.premise || '未填写'}`,
      `总章节数：${Number(data.basis.total_chapters) || numbers.length}`,
      data.basis.era ? `世界时代：${data.basis.era}` : '',
    ].filter(Boolean).join('\n')

    const table = priceTable()
    const planSystem = '你是长篇小说的大纲编辑，只输出 JSON 数组，不要解释。'
    const planMaxTokens = 3200
    const promptFor = block => planBlockPrompt({ brief:batch ? block.brief : brief,block,lines:batch ? [] : (data.plot?.lines || []) })
    let estimated_cost = 0
    if (batch) {
      for (const block of attempted) {
        const reserve = estimateReserve({model:ch.model,priceTable:table,chars:promptFor(block).length+planSystem.length,maxTokens:planMaxTokens,provider:ch.provider})
        if (!reserve.ok) { estimated_cost=null; break }
        estimated_cost += Number(reserve.reserve_micros)/1e6
      }
      const quote = sha256(stableStringify({work:session.work_id,model:ch.model,config:ch.config_id,estimated_cost,prompts:attempted.map(promptFor)}))
      if (body.dry_run!==false) return sendJSON(res,200,{ok:true,dry_run:true,quote,blocks:attempted.length,calls:0,estimated_cost,model:ch.model})
      if (body.confirmed!==true || body.quote!==quote) return sendError(res,409,'请按最新预览确认范围与费用',{code:'CONFIRM_REQUIRED'})
      if (estimated_cost===null || estimated_cost*1e6>wizardBudgetMicros(session)) return sendError(res,409,'价格未知或超过批次预算，请检查定价或缩小范围',{code:'COST_UNVERIFIABLE'})
    }
    const errors = []
    let calls = 0
    let costMicros = 0
    let unknownCost = 0
    let merged = existing.slice()
    let limitFailure = null
    for (const block of attempted) {
      const callId = newId('call')
      const startedAt = nowIso()
      const prompt = promptFor(block)
      // NS-017：价格不可解析 → 零出站（不再用字符粗略估算放行）。
      const reserve = estimateReserve({ model: ch.model, priceTable: table, chars: String(prompt).length + planSystem.length, maxTokens: planMaxTokens, provider: ch.provider })
      if (!reserve.ok) {
        limitFailure = { status: 409, code: 'COST_UNVERIFIABLE', message: `无法证明本次调用在预算内（${reserve.reason}）：未发起章节计划调用`, detail: { reason: reserve.reason, model: ch.model } }
        errors.push({ block: `${block.from}-${block.to}`, error: limitFailure.message, code: limitFailure.code })
        break
      }
      const requestHash = sha256(stableStringify({ stage: 'WIZARD_PLAN', block: `${block.from}-${block.to}`, model: ch.model, config_id: ch.config_id, max_tokens: planMaxTokens, prompt }))
      // NS-014：每块调用前同步预占（阶段上限 24 + 与 AI 候选共用的预算上限）。
      try {
        autopilotStore.reserveAttempt({
          callId, runId: `wizard:${session.wizard_id}`, workId: session.work_id || 0, chapterId: null,
          stage: 'WIZARD_PLAN', channel: ch.channel, provider: ch.provider, model: ch.model,
          reasoningEffort: ch.reasoning_effort, requestHash, priceTableVersion: table.version,
          reservedCostMicros: Number(reserve.reserve_micros), startedAt, retryIndex: 0,
          stageCallLimit: PLAN_MAX_BLOCKS_PER_REQUEST,
          budgetLimitMicros: wizardBudgetMicros(session), pauseNearBudget: false,
        })
      } catch (e) {
        const mapped = mapWizardReserveError(e, { limitCode: 'PLAN_CHAPTER_LIMIT_REACHED', limitStatus: 429 })
        limitFailure = mapped
        errors.push({ block: `${block.from}-${block.to}`, error: mapped.message, code: mapped.code })
        break
      }
      autopilotStore.markAttemptDispatched(callId)
      const t0 = Date.now()
      let result = null
      try {
        result = await deps.callModel({
          run: {
            run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0,
            // NS-004：选中配置贯穿请求（请求 / 授权 / 账本同源）。
            config_id: ch.config_id, channel: ch.channel, model: ch.model,
            reasoning_effort: ch.reasoning_effort, provider: ch.provider, consent: {}, plan: {},
          },
          chapterId: null, stage: 'WIZARD_PLAN',
          prompt, system: planSystem, maxTokens: planMaxTokens, signal: null, meta: { call_id: callId, retry_index: 0 },
        })
      } catch (e) {
        const code = String(e?.code || '')
        if (PRE_OUTBOUND_ERROR_CODES.has(code)) {
          autopilotStore.releaseAttempt(callId, { fromDispatched: true })
          errors.push({ block: `${block.from}-${block.to}`, error: String(e?.message || e), code })
          break
        }
        // NS-014：失败尝试入账（保留预占、费用未知、次数已占）。
        autopilotStore.settleAttempt(callId, {
          success: false, finished_at: nowIso(), duration_ms: Math.max(0, Date.now() - t0),
          usage_available: false, usage_unknown_reason: 'CALL_FAILED',
          estimated_cost_micros: Number(reserve.reserve_micros) || 0, actual_cost_micros: null,
          price_table_version: table.version, error_code: code || 'CALL_FAILED',
          channel: ch.channel, provider: ch.provider, model: ch.model, reasoning_effort: ch.reasoning_effort,
        })
        errors.push({ block: `${block.from}-${block.to}`, error: String(e?.message || e) })
        continue
      }
      // 每次调用都如实记账（哪怕结果不可解析）：花掉的钱不能因为解析失败就消失。
      const usage = normalizeUsage(result?.usage)
      const priced = computeCostMicros(ch.model, usage, table, { provider: ch.provider, at: startedAt })
      const reserveMicros = Number(reserve.reserve_micros) || 0
      autopilotStore.settleAttempt(callId, {
        success: true, finished_at: nowIso(), duration_ms: Math.max(0, Date.now() - t0),
        channel: result?.channel || ch.channel, provider: result?.provider || ch.provider,
        model: result?.model || ch.model, reasoning_effort: ch.reasoning_effort,
        finish_reason: String(result?.finish_reason || ''), ...usage,
        price_table_version: table.version,
        estimated_cost_micros: priced.status === 'known' ? null : reserveMicros,
        actual_cost_micros: priced.status === 'known' ? Number(priced.cost_micros) : null,
        error_code: priced.status === 'known' ? '' : priced.reason,
        price_period: priced.price_period || '', cost_raw_units: priced.cost_raw_units || '',
      })
      calls += 1
      if (priced.status === 'known') costMicros += Number(priced.cost_micros) || 0
      else unknownCost += 1
      const parsed = parsePlanRows(result?.text)
      if (!parsed.length) {
        errors.push({ block: `${block.from}-${block.to}`, error: 'AI 没有返回可解析的章节计划数组' })
        continue
      }
      // force=true 是作者明确要求重写，允许覆盖；force=false 只填空字段（A1：不覆盖作者手写内容）。
      const upserted = upsertPlanChapters(merged, parsed, block, { overwrite: force })
      merged = upserted.chapters
    }
    if (batch) {
      const valid = new Map(merged.filter(c=>c.goal?.trim()).map(c=>[c.index,c]))
      const candidates = attempted.flatMap(b=>b.chapters).filter(c=>valid.has(c.index)).map(c=>{
        const row = valid.get(c.index)
        return {chapter_id:c.id,index:c.index,plotline_id:c.plotline_id,original:c.detail_json,goal:row.goal,
          must_include:(!force && c.must_include) || row.must_include || '',hook:(!force && c.hook) || row.hook || ''}
      })
      return sendJSON(res,200,{ok:!!candidates.length,blocks:attempted.length,calls,estimated_cost,candidates,
        missing:numbers.filter(i=>!valid.has(i)),errors,usage:{actual_cost_cny:unknownCost ? null : costMicros/1e6}})
    }
    const mergedData = normalizeWizardData({ ...(session.data || {}), plot: { ...(data.plot || {}), chapters: merged } })
    // 全失败：**一个字节都不写**（连 estimate 都不作废）——作者看到的应该是"这次什么都没成"，
    // 而不是一个被清空/重置过的草稿。
    if (calls === 0 || errors.length === attempted.length) {
      // 预算/上限/定价闸门导致 0 次成功：如实返回对应错误码（不伪装成模型失败）。
      if (limitFailure && calls === 0) {
        return sendError(res, limitFailure.status, limitFailure.message, { code: limitFailure.code, detail: limitFailure.detail })
      }
      return sendError(res, 502, `章节计划生成失败：${errors[0]?.error || 'AI 没有返回可用结果'}`, {
        code: 'PLAN_ALL_FAILED', detail: { errors, blocks: attempted.length },
      })
    }
    const updatedSession = autopilotStore.updateWizard(session.wizard_id, { data: mergedData, estimate: null })
    // 缺口按"还缺任何一个情节字段"算（与补缺判定同一口径，不只盯 goal）。
    const missing = numbers.filter((n) => {
      const row = mergedData.plot.chapters.find((c) => Number(c.index) === n) || {}
      return planGapsOf(row).length > 0
    })
    const placeholderMissing = placeholderChaptersOf(session, mergedData)
    return sendJSON(res, 200, {
      ok: true,
      blocks: allocated.blocks.length,
      calls,
      updated: numbers.length - missing.length,
      missing,
      errors,
      remaining_blocks: Math.max(0, pending.length - attempted.length),
      placeholder_chapters: { missing: placeholderMissing.missing.length, total: placeholderMissing.total, sample: placeholderMissing.missing.slice(0, 10) },
      usage: {
        calls, cost_known: unknownCost === 0,
        cost_cny: unknownCost === 0 ? formatCny(costMicros) : null,
        unknown_cost_calls: unknownCost,
      },
      note: '章节计划只写向导草稿：**不写正典库**，确认运行时才进 run.plan',
      wizard: wizardView(updatedSession),
    })
  }

  async function applyWizardCandidates(req, res, session) {
    const body = await readBody(req)
    if (body?.confirmed !== true) return sendError(res, 400, '写入候选必须由作者确认（confirmed=true）', { code: 'CANDIDATE_CONFIRM_REQUIRED' })
    const kind = String(body?.kind || '')
    if (!SUGGEST_KINDS.has(kind)) return sendError(res, 400, `未知候选类型：${kind}`, { code: 'UNKNOWN_CANDIDATE_KIND' })
    const candidates = Array.isArray(body?.candidates) ? body.candidates.slice(0, 100) : []
    if (!candidates.length) return sendError(res, 400, '没有可写入的候选', { code: 'NO_CANDIDATES' })
    if (jsonSize(candidates) > 400_000) return sendError(res, 413, '候选数据过大（上限 400KB）', { code: 'CANDIDATES_TOO_LARGE' })
    if (session.mode === 'new' && !session.work_id) {
      // 新作品尚未落库：候选只暂存向导数据，确认时才写正式库。
      const data = normalizeWizardData(session.data || {})
      if (kind === 'world') data.world = [...data.world, ...candidates]
      else if (kind === 'terms') data.terms = [...(data.terms || []), ...candidates]
      else if (kind === 'characters') data.cast = [...data.cast, ...candidates]
      else if (kind === 'plotlines') data.plot.lines = [...data.plot.lines, ...candidates]
      else if (kind === 'outline') data.plot.chapters = [...data.plot.chapters, ...candidates]
      autopilotStore.updateWizard(session.wizard_id, { data, preflight: null, estimate: null })
      return sendJSON(res, 200, { ok: true, mode: 'wizard-draft', message: '候选已暂存到向导草稿（确认时才写入正式作品）', wizard: wizardView(autopilotStore.getWizard(session.wizard_id)) })
    }
    if (!session.work_id) return sendError(res, 400, '请先选择作品', { code: 'WORK_NOT_SELECTED' })
    const result = withTx(() => applyCandidates({ db, workId: session.work_id, kind, candidates }))
    // 候选一旦写入正式表，之前的完整性报告就可能过期（计数/阻塞项已变化）。
    // 清掉旧报告，强制作者重新扫描后才能确认运行。
    autopilotStore.updateWizard(session.wizard_id, { preflight: null, estimate: null })
    autopilotStore.appendEvent(`wizard:${session.wizard_id}`, {
      type: 'candidates_applied', status: 'WORK_SELECTED', stage: 'PREFLIGHT',
      payload: { kind, created: result.created || result.updated || 0, source: 'author_confirmed' },
    })
    return sendJSON(res, 200, { ok: true, ...result, message: result.message || '候选已写入正式作品' })
  }

  async function fillWizard(req, res, session) {
    const body = await readBody(req)
    const action = String(body?.action || '')
    if (!action) return sendError(res, 400, '缺少 action', { code: 'FILL_ACTION_REQUIRED' })
    const needsConfirm = /^apply_/.test(action)
    if (needsConfirm && body?.confirmed !== true) {
      return sendError(res, 400, '写入正式作品需要作者确认（confirmed=true）', { code: 'CANDIDATE_CONFIRM_REQUIRED' })
    }
    if (session.mode === 'new' && !session.work_id) {
      return sendError(res, 409, '新作品尚未创建：请走向导步骤，确认时才写入', { code: 'WORK_NOT_CREATED' })
    }
    if (!session.work_id) return sendError(res, 400, '请先选择作品', { code: 'WORK_NOT_SELECTED' })
    const result = withTx(() => applyFillAction({
      db, workId: session.work_id, action,
      payload: body?.payload || {}, data: session.data,
    }))
    autopilotStore.updateWizard(session.wizard_id, { preflight: null, estimate: null })
    return sendJSON(res, 200, { ok: true, ...result })
  }

  // ── 运行 ────────────────────────────────────────────────────────────────
  async function handleRuns(req, res, segments, query, method) {
    const runId = segments[0] ? String(segments[0]) : ''
    const action = segments[1] ? String(segments[1]) : ''
    if (!runId) {
      if (method !== 'GET') return sendError(res, 405, 'Method not allowed')
      const workId = Number(query?.work_id) || 0
      return sendJSON(res, 200, { ok: true, runs: autopilotStore.listRuns({ workId, limit: Number(query?.limit) || 20 }).map((r) => ({ ...r, usage: autopilotStore.usageSummary(r.run_id) })) })
    }
    const run = autopilotStore.getRun(runId)
    if (!run) return sendError(res, 404, `运行不存在：${runId}`, { code: 'RUN_NOT_FOUND' })
    if (method === 'GET' && !action) return sendJSON(res, 200, runDetail(run, query))
    if (method === 'GET' && action === 'events') return await streamEvents(req, res, run, query)
    if (method === 'GET' && action === 'usage') return sendJSON(res, 200, usageDetail(run))
    if (method === 'GET' && action === 'preview') return sendJSON(res, 200, previewOf(run))
    if (method === 'GET' && action === 'fact-ledger') return sendJSON(res, 200, factLedgerDetailOf(run))
    if (method !== 'POST') return sendError(res, 405, 'Method not allowed')
    if (action === 'fact-ledger') {
      return await decideFactLedgerEntry(req, res, run, segments[2], segments[3])
    }
    if (action === 'book-audit') {
      const sub = String(segments[2] || '')
      if (sub === 'ack') return await ackBookAudit(req, res, run)
      if (sub === 'decision') return await decideBookAudit(req, res, run)
      if (sub === 'repair') return await repairBookAudit(req, res, run)
      if (sub === 'reaudit') return await reauditBookAudit(req, res, run)
      return sendError(res, 404, `未知整书审读动作：${sub || '（空）'}`, { code: 'UNKNOWN_BOOK_AUDIT_ACTION' })
    }
    if (action === 'pause') return await pauseRun(res, run)
    if (action === 'resume') return await resumeRun(res, run)
    if (action === 'cancel') return await cancelRun(res, run)
    if (action === 'retry') return await retryRun(res, run)
    if (action === 'attempts') return await reconcileAttempt(req, res, run, segments[2], segments[3])
    if (action === 'export') return await exportRun(req, res, run)
    return sendError(res, 404, `未知运行动作：${action}`, { code: 'UNKNOWN_RUN_ACTION' })
  }

  // ── 整书一致性审读（任务书 §C/D/E）：视图 / 作者确认 / 导出门禁 ──────────────
  // 视图与门禁全部从 ocb_steps + 已提交正文 + ocb_decisions 现算（不新增表）。
  // 已提交章节集合、顺序、文本来源与 previewOf/exportRun 同源：
  //   plan 顺序、COMMIT DONE、DB 当前标题、plainText(row.content)。
  // 这样引擎审计时的 bookAuditContentHash 与视图/导出重算的 content_hash 才能相等。
  function bookAuditChaptersOf(run, steps) {
    const list = []
    const plannedList = Array.isArray(run?.plan?.chapters) ? run.plan.chapters : []
    if (!plannedList.length) return list
    // 先把 COMMIT DONE 的章节 id 收成 Set：旧写法对每章都 steps.find（O(章 × 步骤)）。
    const committedIds = new Set()
    for (const s of Array.isArray(steps) ? steps : []) {
      if (s && s.step === 'COMMIT' && s.status === 'DONE') committedIds.add(Number(s.chapter_id))
    }
    const select = db.prepare('SELECT id, title, content FROM chapters WHERE id = ? AND work_id = ?')
    for (const planned of plannedList) {
      const chapterId = Number(planned?.chapter_id) || 0
      if (!(chapterId > 0) || !committedIds.has(chapterId)) continue
      const row = select.get(chapterId, run.work_id)
      // 与 previewOf 一致：章节已不在作品库 → 不计入正式交付，也不计入当前已提交正文的哈希。
      if (!row) continue
      const text = deps.plainText ? deps.plainText(row.content) : String(row.content || '')
      list.push({ chapter_id: Number(row.id), title: String(row.title || ''), text })
    }
    return list
  }

  function bookAuditStepOf(steps) {
    return steps.find((s) => Number(s.chapter_id) === 0 && s.step === 'BOOK_AUDIT') || null
  }

  /** 从决策账本取每条发现的最新「作者已知并保留」（重复确认取最新，历史不删）。 */
  function bookAuditAckMap(decisions, auditHash, contentHash) {
    const latest = new Map()
    for (const d of Array.isArray(decisions) ? decisions : []) {
      if (!d || d.decision !== 'BOOK_AUDIT_ACKNOWLEDGED') continue
      const refs = Array.isArray(d.evidence_refs) ? d.evidence_refs.map(String) : []
      const findingRef = refs.find((r) => r.startsWith('finding:'))
      if (!findingRef) continue
      // 只认属于「本次审读结果」的确认：audit/content 哈希必须与步骤记录一致。
      if (auditHash && !refs.includes(`audit:${auditHash}`)) continue
      if (contentHash && !refs.includes(`content:${contentHash}`)) continue
      latest.set(findingRef.slice('finding:'.length), {
        note: String(d.reason || ''), at: String(d.created_at || ''),
      })
    }
    return latest
  }

  /**
   * 从决策账本取每条发现的最新「作者决定」（BOOK_AUDIT_DECISION，P1-2）：
   * 只认属于本次审读结果的（audit/content 哈希必须与步骤记录一致）；重复决定取最新，历史不删。
   */
  function bookAuditDecisionMap(decisions, auditHash, contentHash) {
    const latest = new Map()
    for (const d of Array.isArray(decisions) ? decisions : []) {
      if (!d || d.decision !== 'BOOK_AUDIT_DECISION') continue
      const refs = Array.isArray(d.evidence_refs) ? d.evidence_refs.map(String) : []
      const findingRef = refs.find((r) => r.startsWith('finding:'))
      if (!findingRef) continue
      if (auditHash && !refs.includes(`audit:${auditHash}`)) continue
      if (contentHash && !refs.includes(`content:${contentHash}`)) continue
      const actionRef = refs.find((r) => r.startsWith('action:'))
      const optionRef = refs.find((r) => r.startsWith('option:'))
      const dv = actionRef ? actionRef.slice('action:'.length) : ''
      if (!['keep', 'fix', 'defer', 'author_decision'].includes(dv)) continue
      latest.set(findingRef.slice('finding:'.length), {
        decision: dv,
        option_id: optionRef ? optionRef.slice('option:'.length) : '',
        note: String(d.reason || ''),
        at: String(d.created_at || ''),
      })
    }
    return latest
  }

  /**
   * 作者是否已处理一条阻断项：legacy ack（作者已知并保留）或作者决定 ∈ {keep, fix, author_decision}。
   * `defer` 不解除导出阻断；`author_decision` 必须带 option_id。
   */
  function bookAuditDecisionSatisfied(decision, acknowledged, repairApplied) {
    if (acknowledged === true) return true
    if (!decision || typeof decision !== 'object') return false
    const dv = String(decision.decision || '')
    if (dv === 'author_decision') return String(decision.option_id || '') !== ''
    if (dv === 'keep') return true
    // fix 只是修复意向：必须存在该 finding 在本次审读下的成功 BOOK_AUDIT_REPAIR 回执
    // （repair_applied=true，由 bookAuditView 按 finding/audit_hash/content_hash 关联核验）。
    // 未应用或应用失败时仍算阻断项，导出门禁不得被"仅记录 fix"解除。
    if (dv === 'fix') return repairApplied === true
    return false
  }

  /**
   * 已成功应用的局部修订回执索引（只认 BOOK_AUDIT_REPAIR DONE 步骤，并按
   * finding_id + audit_hash + content_hash 与本次审读结果绑定；缺一不可）。
   */
  function bookAuditRepairAppliedMap(steps) {
    const map = new Map()
    for (const s of Array.isArray(steps) ? steps : []) {
      if (!s || s.step !== 'BOOK_AUDIT_REPAIR' || s.status !== 'DONE') continue
      const d = s.detail && typeof s.detail === 'object' && !Array.isArray(s.detail) ? s.detail : {}
      const fid = String(d.finding_id || '')
      const auditHash = String(d.audit_hash || '')
      const contentHash = String(d.content_hash || '')
      if (!fid || !auditHash || !contentHash) continue
      map.set(`${fid}\u0000${auditHash}\u0000${contentHash}`, {
        chapter_id: Number(s.chapter_id) || 0,
        finding_id: fid,
        stored_sha256: String(d.stored_sha256 || d.receipt?.stored_sha256 || ''),
        revision_of: String(d.revision_of || ''),
      })
    }
    return map
  }

  /** 阻断公式 v2（与 book-audit.mjs isBlockingFinding 同口径；兼容旧审读已存的 blocking 标记）。 */
  function bookAuditIsBlocking(f) {
    if (!f || typeof f !== 'object') return false
    if (f.blocking === true) return true
    const severity = String(f.severity || '')
    const confirmed = f.confirmed === true || String(f.confidence || '') === 'confirmed'
    return (confirmed || String(f.action || '') === 'author_decide') && (severity === 'blocker' || severity === 'major')
  }

  function bookAuditNoteOf(body) {
    return String(body?.note === undefined || body?.note === null ? '' : body.note).trim()
  }

  /** 规范化 finding.options 里的 option_id：接受 opt-N（或 1 基数字），越界/非方案一律非法。 */
  function normalizeBookAuditOptionId(finding, raw) {
    const opts = Array.isArray(finding?.options) ? finding.options : []
    const v = String(raw === undefined || raw === null ? '' : raw).trim()
    if (!opts.length) return { ok: v === '' || v === 'opt-0', option_id: '' }
    const m = /^opt-(\d+)$/.exec(v) || /^(\d+)$/.exec(v)
    if (!m) return { ok: false, option_id: '' }
    const n = Number(m[1])
    if (!Number.isInteger(n) || n < 1 || n > opts.length) return { ok: false, option_id: '' }
    return { ok: true, option_id: `opt-${n}` }
  }

  /** 读 ocb_commits.detail_json 的提交回执明细（story_state / fact_ledger 摘要源之一）。 */
  function bookAuditCommitRows(runId) {
    try {
      const rows = db.prepare('SELECT chapter_id, detail_json FROM ocb_commits WHERE run_id = ? ORDER BY chapter_number ASC, created_at ASC').all(String(runId))
      return rows.map((row) => {
        let detail = {}
        try { detail = JSON.parse(String(row.detail_json || '{}')) || {} } catch { detail = {} }
        return { chapter_id: Number(row.chapter_id) || 0, detail: detail && typeof detail === 'object' ? detail : {} }
      })
    } catch { return [] }
  }

  /**
   * 故事状态摘要（P1-1）：汇总 ocb_commits.detail_json.story_state / STORY_STATE_UNAVAILABLE 决策 /
   * CONTEXT step 的 story_state_status（若存在）。不阻断导出、不替作者确认任何绑定；无数据返回 null。
   */
  function storyStateSummaryOf(run, steps = [], decisions = null) {
    const decisionList = Array.isArray(decisions) ? decisions : autopilotStore.listDecisions(run.run_id)
    const states = []
    for (const row of bookAuditCommitRows(run.run_id)) {
      const ss = row.detail && row.detail.story_state
      if (ss && typeof ss === 'object' && ss.status) states.push({ ...ss, chapter_id: row.chapter_id })
    }
    for (const s of Array.isArray(steps) ? steps : []) {
      if (!s || s.step !== 'CONTEXT' || !s.detail || typeof s.detail !== 'object') continue
      const diag = s.detail.story_state_status
      if (diag && typeof diag === 'object' && diag.enabled === true && diag.status) {
        if (diag.status === 'ok') states.push({ status: 'ok', chapter_id: Number(s.chapter_id) || 0 })
        else if (!['disabled'].includes(diag.status)) {
          states.push({
            status: String(diag.status),
            summary: String(diag.summary || ''),
            warnings: Array.isArray(diag.warnings) ? diag.warnings.map((w) => String(w)) : (diag.summary ? [String(diag.summary)] : []),
            chapter_id: Number(s.chapter_id) || 0,
            pending_bindings: Number(diag.facts?.pending_bindings) || 0,
            valid_bindings: Number(diag.facts?.valid_bindings) || 0,
            analysis_failed: Number(diag.analysis_failed) || 0,
            trusted: diag.trusted === true,
          })
        }
      }
    }
    const unavailable = decisionList.filter((d) => d && d.decision === 'STORY_STATE_UNAVAILABLE')
    if (!states.length && !unavailable.length) return null
    if (!states.length) {
      for (const d of unavailable) {
        const refs = Array.isArray(d.evidence_refs) ? d.evidence_refs.map(String) : []
        const statusRef = refs.find((r) => r.startsWith('story_state:'))
        const st = statusRef ? statusRef.slice('story_state:'.length) : 'unknown'
        states.push({ status: st, summary: String(d.reason || ''), warnings: [String(d.reason || '')], chapter_id: Number(d.chapter_id) || 0 })
      }
    }
    const rank = { failed: 4, pending: 3, empty: 2, unknown: 1, ok: 0 }
    let worst = 'ok'
    for (const st of states) {
      if ((rank[st.status] ?? 0) > (rank[worst] ?? 0)) worst = st.status
    }
    const status = worst === 'ok' ? 'ok' : worst
    const warnings = [...new Set(states.flatMap((s) => (Array.isArray(s.warnings) ? s.warnings.map(String) : (s.summary ? [String(s.summary)] : []))))].slice(0, 5)
    const last = states[states.length - 1]
    const maxOf = (key) => states.reduce((n, s) => Math.max(n, Number(s[key]) || 0), 0)
    return {
      status,
      summary: String(last?.summary || warnings[0] || `story_state: ${status}`),
      warnings,
      chapters_affected: states.filter((s) => String(s.status) !== 'ok').length,
      pending_bindings: maxOf('pending_bindings'),
      valid_bindings: maxOf('valid_bindings'),
      analysis_failed: maxOf('analysis_failed'),
      trusted: states.some((s) => s.trusted === true),
      unavailable_decisions: unavailable.length,
      blocking: false,
      notice: 'story_state 只如实展示：不阻断导出，也不替作者确认任何时态/状态绑定。',
    }
  }

  /**
   * 事实账本摘要（P0-1 / Phase 2）：ocb_commits.detail_json.fact_ledger / COMMIT step detail.fact_ledger
   * 最新一条（累计账本快照）+ FACT_LEDGER_PENDING_AUTHOR 决策数。不阻断导出/不自动确认；无数据返回 null。
   */
  function factLedgerSummaryOf(run, steps = [], decisions = null) {
    const decisionList = Array.isArray(decisions) ? decisions : autopilotStore.listDecisions(run.run_id)
    let latest = null
    for (const row of bookAuditCommitRows(run.run_id)) {
      const fl = row.detail && row.detail.fact_ledger
      if (fl && typeof fl === 'object') latest = { ...fl, chapter_id: row.chapter_id }
    }
    if (!latest) {
      for (const s of Array.isArray(steps) ? steps : []) {
        if (!s || s.step !== 'COMMIT' || s.status !== 'DONE' || !s.detail || typeof s.detail !== 'object') continue
        const fl = s.detail.fact_ledger
        if (fl && typeof fl === 'object') latest = { ...fl, chapter_id: Number(s.chapter_id) || 0 }
      }
    }
    const pendingDecisions = decisionList.filter((d) => d && d.decision === 'FACT_LEDGER_PENDING_AUTHOR')
    const live = factLedgerLiveOf(run)
    const useLive = !!(live && live.counts.entries > 0)
    if (!latest && !pendingDecisions.length && !useLive) return null
    const pendingAuthor = useLive
      ? live.counts.pending_author
      : (latest ? Math.max(0, Number(latest.pending) || 0) : pendingDecisions.length)
    const entriesNum = useLive ? live.counts.entries : (latest ? Math.max(0, Number(latest.entries) || 0) : 0)
    const effective = useLive ? live.counts.effective : (latest ? Math.max(0, Number(latest.effective) || 0) : 0)
    const conflicts = useLive
      ? live.counts.conflicts
      : (latest ? Math.max(0, Number(latest.conflicts) || 0) : 0)
    const superseded = useLive
      ? live.counts.superseded
      : (latest && latest.superseded !== undefined ? Math.max(0, Number(latest.superseded) || 0) : undefined)
    return {
      entries: entriesNum,
      effective,
      pending_author: pendingAuthor,
      conflicts,
      ...(superseded !== undefined ? { superseded } : {}),
      ...(latest && latest.applied !== undefined && !useLive ? { applied: latest.applied } : {}),
      pending_author_decisions: pendingDecisions.length,
      summary_source: useLive ? 'live_ledger' : (latest ? 'commit_snapshot' : 'pending_decisions'),
      conflicts_basis: useLive ? 'live_unresolved' : (latest ? 'commit_snapshot' : 'none'),
      blocking: false,
      notice: 'fact_ledger 只如实展示：pending_author 待作者确认，不阻断导出，也不会自动确认或静默覆盖正典。',
    }
  }

  /**
   * 冻结 DTO 的 book_audit 视图（任务书 §D）：不新增表，从步骤 + 已提交正文 + 决策账本现算。
   * status：未开启→not_requested；步骤 DONE 且 content_hash 与当前已提交正文一致→done；
   * DONE 但哈希不符→stale；SKIPPED→skipped；FAILED/INTERRUPTED/其它中间态→failed；
   * 已开启但无步骤→skipped（绝不显示为通过）。
   */
  function bookAuditView(run, steps = null, decisions = null, consistency = null) {
    const stepList = Array.isArray(steps) ? steps : autopilotStore.listSteps(run.run_id)
    const decisionList = Array.isArray(decisions) ? decisions : autopilotStore.listDecisions(run.run_id)
    const requested = run?.consent?.flags?.book_audit_enabled === true
    const step = bookAuditStepOf(stepList)
    const detail = step && step.detail && typeof step.detail === 'object' && !Array.isArray(step.detail) ? step.detail : {}
    const reauditRunning = requested && typeof autopilotEngine.reauditInProgress === 'function'
      && autopilotEngine.reauditInProgress(run.run_id)
    // 性能：只有 DONE 步骤才需要重读全部已提交章节、重算 content_hash 来判断是否过期
    // （并映射证据的 chapter_index/title）；运行中“已开启但还没有 BOOK_AUDIT 步骤”此前每次
    // GET 都会读全章 + 逐章 sha256，现改为零重算——这类状态本来就只显示“跳过”，绝不可能显示通过。
    let doneStep = false
    let status = 'not_requested'
    if (requested) {
      // 重新审读在后台进行时旧步骤已归档、新步骤处于 RUNNING；这里必须显式标成“重新审读中”，
      // 不能临时降级成 failed/skipped（否则导出门禁与用户判断都会被误导）。
      if (reauditRunning) status = 'reaudit_in_progress'
      else if (step && step.status === 'DONE') doneStep = true
      else if (step && step.status === 'SKIPPED') status = 'skipped'
      else if (step) {
        // FAILED / INTERRUPTED / RUNNING 等：不是通过，也不是“跳过”，如实记 failed。
        status = 'failed'
      } else {
        // 已开启但还没有 BOOK_AUDIT 步骤：如实显示跳过（不得显示通过）。
        status = 'skipped'
      }
    }
    let currentChapters = []
    let currentHash = ''
    if (doneStep) {
      currentChapters = bookAuditChaptersOf(run, stepList)
      try { currentHash = bookAuditContentHash(currentChapters) } catch { currentHash = '' }
      status = (currentHash && String(detail.content_hash || '') === currentHash) ? 'done' : 'stale'
    }
    const rawFindings = (status === 'done' || status === 'stale') && Array.isArray(detail.findings) ? detail.findings : []
    const chapterIndexById = new Map(currentChapters.map((c, i) => [Number(c.chapter_id), i + 1]))
    const chapterTitleById = new Map(currentChapters.map((c) => [Number(c.chapter_id), c.title]))
    const acks = bookAuditAckMap(decisionList, String(detail.audit_hash || ''), String(detail.content_hash || ''))
    const decisionMap = bookAuditDecisionMap(decisionList, String(detail.audit_hash || ''), String(detail.content_hash || ''))
    const repairAppliedMap = bookAuditRepairAppliedMap(stepList)
    const auditHashOfDetail = String(detail.audit_hash || '')
    const contentHashOfDetail = String(detail.content_hash || '')
    const stringListOf = (value) => (Array.isArray(value) ? value.map((x) => String(x === null || x === undefined ? '' : x)).filter(Boolean) : [])
    const findings = rawFindings.map((f) => {
      const id = String(f?.id || '')
      const ack = acks.get(id) || null
      const decision = decisionMap.get(id) || null
      const evidence = (Array.isArray(f?.evidence) ? f.evidence : []).map((ev) => {
        const cid = Number(ev?.chapter_id)
        return {
          chapter_id: cid,
          chapter_index: chapterIndexById.has(cid) ? chapterIndexById.get(cid) : null,
          chapter_title: chapterTitleById.has(cid) ? chapterTitleById.get(cid) : '',
          quote: String(ev?.quote || ''),
        }
      })
      const severity = ['blocker', 'major', 'minor'].includes(String(f?.severity)) ? String(f.severity) : 'minor'
      const confidence = ['confirmed', 'hypothesis'].includes(String(f?.confidence)) ? String(f.confidence) : 'hypothesis'
      const confirmed = f?.confirmed === true || confidence === 'confirmed'
      const action = ['auto_fix', 'author_decide'].includes(String(f?.action)) ? String(f.action) : ''
      const scope = ['cross_chapter', 'intra_chapter'].includes(String(f?.scope)) ? String(f.scope) : ''
      const blocking = bookAuditIsBlocking({ ...f, confirmed, confidence, severity, action })
      const repairApplied = !!repairAppliedMap.get(`${id}\u0000${auditHashOfDetail}\u0000${contentHashOfDetail}`)
      return {
        id, severity, confidence, action, scope,
        topic: String(f?.topic || ''), summary: String(f?.summary || ''), why: String(f?.why || ''),
        suggested_action: String(f?.suggested_action || ''),
        author_question: String(f?.author_question || ''),
        options: stringListOf(f?.options),
        acceptance: String(f?.acceptance || ''),
        must_keep: stringListOf(f?.must_keep),
        do_not_add: stringListOf(f?.do_not_add),
        weak: f?.weak === true,
        evidence, blocking, confirmed,
        acknowledged: !!ack,
        ack_note: ack ? ack.note : '',
        acknowledged_at: ack ? ack.at : '',
        decision,
        repair_applied: repairApplied,
      }
    })
    const counts = {
      blocker: findings.filter((f) => f.severity === 'blocker').length,
      major: findings.filter((f) => f.severity === 'major').length,
      minor: findings.filter((f) => f.severity === 'minor').length,
      total: findings.length,
      blocking: findings.filter((f) => f.blocking).length,
      acknowledged: findings.filter((f) => f.acknowledged).length,
      // 未处理阻断项：legacy ack / keep / author_decision(选定方案) 解除；fix 需该 finding
      // 实际应用成功（repair_applied）才算处理；defer 与未应用的 fix 不解除。
      unacknowledged_blockers: findings.filter((f) => f.blocking && !bookAuditDecisionSatisfied(f.decision, f.acknowledged, f.repair_applied)).length,
    }
    const summary = status === 'failed' || status === 'skipped'
      ? String(detail.summary || detail.error_code || detail.code || '')
      : (status === 'done' || status === 'stale' ? String(detail.summary || '') : (status === 'reaudit_in_progress' ? '重新审读进行中：结果尚未产生' : ''))
    // P1-1 / P0-1 一致性摘要（story_state / fact_ledger）：只读透传，不阻断；无数据时不加键（旧 DTO 形状不变）。
    const storySummary = consistency ? consistency.story_state_summary : storyStateSummaryOf(run, stepList, decisionList)
    const factSummary = consistency ? consistency.fact_ledger_summary : factLedgerSummaryOf(run, stepList, decisionList)
    return {
      requested,
      status,
      summary,
      audit_hash: status === 'done' || status === 'stale' ? String(detail.audit_hash || '') : '',
      content_hash: String(detail.content_hash || '') || currentHash,
      findings,
      dropped_count: Number(detail.dropped_count) || 0,
      truncated: detail.truncated === true,
      counts,
      // v2 诊断/诚实告警字段只在本次确实请求了审读时出现；未启用(not_requested)保持旧冻结 DTO 形状不变
      // （旧测试/旧客户端对 not_requested 做逐字段比对；未启用本来就没有审读结果可言）。
      ...(status === 'not_requested' ? {} : {
        model_verdict: String(detail.model_verdict || ''),
        issue_without_findings: detail.issue_without_findings === true,
        dropped_evidence_count: Number(detail.dropped_evidence_count) || 0,
        truncated_count: Number(detail.truncated_count) || 0,
        review_clues_count: Number(detail.review_clues_count) || 0,
        shadow_check: detail.shadow_check && typeof detail.shadow_check === 'object' ? detail.shadow_check : null,
        untrusted_model_pass: detail.untrusted_model_pass === true,
        ...(storySummary ? { story_state_summary: storySummary } : {}),
        ...(factSummary ? { fact_ledger_summary: factSummary } : {}),
      }),
    }
  }

  /**
   * POST /runs/:id/book-audit/ack — 「作者已知并保留」：只写 ocb_decisions（不改正文/正典/作品）。
   * 仅 EXPORT_READY|COMPLETED；note 去首尾空白 2–500 字；必须是当前 DONE 且哈希匹配的
   * 本次审读结果里的 finding；重复确认追加新行（历史不删，视图取最新）。
   */
  async function ackBookAudit(req, res, run) {
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `当前运行状态为 ${run.status}：仅「导出准备」或「已完成」可提交整书审读的作者确认`, { code: 'NOT_EXPORT_READY' })
    }
    const body = await readBody(req).catch(() => ({}))
    const note = String(body?.note === undefined || body?.note === null ? '' : body.note).trim()
    if (note.length < 2 || note.length > 500) {
      return sendError(res, 400, `作者理由（去首尾空白后）需 2–500 字（当前 ${note.length} 字）：未记录确认`, {
        code: 'BOOK_AUDIT_NOTE_INVALID', detail: { note_chars: note.length, min: 2, max: 500 },
      })
    }
    const findingId = String(body?.finding_id === undefined || body?.finding_id === null ? '' : body.finding_id).trim()
    const steps = autopilotStore.listSteps(run.run_id)
    const decisions = autopilotStore.listDecisions(run.run_id)
    const view = bookAuditView(run, steps, decisions)
    if (view.status === 'stale') {
      return sendError(res, 409, '整书审读已过期：审读完成后正文又被改动（内容哈希不符），旧发现不能用于确认；请重新发起运行并开启整书审读', {
        code: 'BOOK_AUDIT_STALE', detail: { status: view.status, audit_hash: view.audit_hash, content_hash: view.content_hash },
      })
    }
    if (view.status !== 'done') {
      const label = { not_requested: '未启用', skipped: '跳过', failed: '失败' }[view.status] || view.status
      return sendError(res, 409, `当前整书审读状态为「${label}」：没有可确认的审读发现（需审读完成且正文未改动）`, {
        code: 'BOOK_AUDIT_FINDING_NOT_FOUND', detail: { status: view.status, finding_id: findingId },
      })
    }
    const target = view.findings.find((f) => f.id === findingId)
    if (!findingId || !target) {
      return sendError(res, 404, `审读发现不存在：${findingId || '（空）'}（必须是本次审读结果里的 finding id）`, {
        code: 'BOOK_AUDIT_FINDING_NOT_FOUND',
        detail: { finding_id: findingId, status: view.status, available: view.findings.map((f) => f.id) },
      })
    }
    const auditHash = view.audit_hash
    const contentHash = view.content_hash
    const insertedId = autopilotStore.addDecision({
      runId: run.run_id, chapterId: null, decision: 'BOOK_AUDIT_ACKNOWLEDGED',
      reason: note, automationScope: 'one_run',
      evidenceRefs: [`finding:${findingId}`, `audit:${auditHash}`, `content:${contentHash}`],
      inputHash: contentHash, outputHash: auditHash,
    })
    const freshDecisions = autopilotStore.listDecisions(run.run_id)
    const written = freshDecisions.find((d) => Number(d.id) === Number(insertedId)) || null
    const acknowledgedAt = String(written?.created_at || nowIso())
    const bookAudit = bookAuditView(run, autopilotStore.listSteps(run.run_id), freshDecisions)
    return sendJSON(res, 200, {
      ok: true, finding_id: findingId, ack_note: note, acknowledged_at: acknowledgedAt, book_audit: bookAudit,
    })
  }

  /**
   * POST /runs/:id/book-audit/decision（P1-2）：记录作者对一条审读发现的决定。
   * body: { finding_id, audit_hash, content_hash, decision:'keep'|'fix'|'defer'|'author_decision', option_id?, note }
   * 只写 ocb_decisions（BOOK_AUDIT_DECISION），不改正文/正典/作品；重复决定追加、视图取最新。
   * author_decide 类：author_decision/fix 必须带合法 option_id；keep 只需理由；defer 不解除导出阻断。
   */
  async function decideBookAudit(req, res, run) {
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `当前运行状态为 ${run.status}：仅「导出准备」或「已完成」可提交整书审读的作者决定`, { code: 'NOT_EXPORT_READY' })
    }
    const body = await readBody(req).catch(() => ({}))
    const note = bookAuditNoteOf(body)
    if (note.length < 2 || note.length > 500) {
      return sendError(res, 400, `作者决定理由（去首尾空白后）需 2–500 字（当前 ${note.length} 字）：未记录决定`, {
        code: 'BOOK_AUDIT_NOTE_INVALID', detail: { note_chars: note.length, min: 2, max: 500 },
      })
    }
    const decision = String(body?.decision === undefined || body?.decision === null ? '' : body.decision).trim()
    if (!['keep', 'fix', 'defer', 'author_decision'].includes(decision)) {
      return sendError(res, 400, `未知作者决定：${decision || '（空）'}（只接受 keep / fix / defer / author_decision）`, {
        code: 'BOOK_AUDIT_DECISION_INVALID', detail: { decision },
      })
    }
    const findingId = String(body?.finding_id === undefined || body?.finding_id === null ? '' : body.finding_id).trim()
    const steps = autopilotStore.listSteps(run.run_id)
    const decisions = autopilotStore.listDecisions(run.run_id)
    const view = bookAuditView(run, steps, decisions)
    if (view.status === 'stale') {
      return sendError(res, 409, '整书审读已过期：审读完成后正文又被改动（内容哈希不符），旧发现不能用于决定；请按作者显式确认重新审读', {
        code: 'BOOK_AUDIT_STALE', detail: { status: view.status, audit_hash: view.audit_hash, content_hash: view.content_hash },
      })
    }
    if (view.status !== 'done') {
      const label = { not_requested: '未启用', skipped: '跳过', failed: '失败' }[view.status] || view.status
      return sendError(res, 409, `当前整书审读状态为「${label}」：没有可决定的审读发现（需审读完成且正文未改动）`, {
        code: 'BOOK_AUDIT_FINDING_NOT_FOUND', detail: { status: view.status, finding_id: findingId },
      })
    }
    if (String(body?.audit_hash || '') !== view.audit_hash || String(body?.content_hash || '') !== view.content_hash) {
      return sendError(res, 409, '整书审读哈希已变化（audit_hash/content_hash 与当前不一致）：请刷新后重试', {
        code: 'BOOK_AUDIT_STALE',
        detail: { reason: 'HASH_MISMATCH', audit_hash: view.audit_hash, content_hash: view.content_hash },
      })
    }
    const target = view.findings.find((f) => f.id === findingId)
    if (!findingId || !target) {
      return sendError(res, 404, `审读发现不存在：${findingId || '（空）'}（必须是本次审读结果里的 finding id）`, {
        code: 'BOOK_AUDIT_FINDING_NOT_FOUND',
        detail: { finding_id: findingId, status: view.status, available: view.findings.map((f) => f.id) },
      })
    }
    const opts = Array.isArray(target.options) ? target.options : []
    let optionId = ''
    if (decision === 'author_decision') {
      if (!opts.length) {
        return sendError(res, 400, `发现 ${findingId} 没有可选方案：不能记录 author_decision（可填写理由保留或做局部修订）`, {
          code: 'BOOK_AUDIT_OPTION_INVALID', detail: { finding_id: findingId, options: 0 },
        })
      }
      const picked = normalizeBookAuditOptionId(target, body?.option_id)
      if (!picked.ok) {
        return sendError(res, 400, `选定口径需提供合法 option_id（opt-1..opt-${opts.length}）：当前 ${JSON.stringify(body?.option_id ?? null)}`, {
          code: 'BOOK_AUDIT_OPTION_INVALID', detail: { finding_id: findingId, option_id: body?.option_id ?? null, options: opts.length },
        })
      }
      optionId = picked.option_id
    } else if (body?.option_id !== undefined && body?.option_id !== null && String(body.option_id).trim() !== '') {
      const picked = normalizeBookAuditOptionId(target, body.option_id)
      if (!picked.ok) {
        return sendError(res, 400, `option_id 不合法（opt-1..opt-${opts.length} 或留空）：${JSON.stringify(body.option_id)}`, {
          code: 'BOOK_AUDIT_OPTION_INVALID', detail: { finding_id: findingId, option_id: body.option_id, options: opts.length },
        })
      }
      optionId = picked.option_id
    }
    if (decision === 'fix' && target.action === 'author_decide' && opts.length && !optionId) {
      return sendError(res, 400, `author_decide 类发现记录「局部修订（fix）」决定须先选定方案 option_id（opt-1..opt-${opts.length}）`, {
        code: 'BOOK_AUDIT_OPTION_INVALID', detail: { finding_id: findingId, reason: 'OPTION_REQUIRED', options: opts.length },
      })
    }
    const auditHash = view.audit_hash
    const contentHash = view.content_hash
    const insertedId = autopilotStore.addDecision({
      runId: run.run_id, chapterId: null, decision: 'BOOK_AUDIT_DECISION',
      reason: note, automationScope: 'author_decision',
      evidenceRefs: [
        `finding:${findingId}`, `audit:${auditHash}`, `content:${contentHash}`, `action:${decision}`,
        ...(optionId ? [`option:${optionId}`] : []),
      ],
      inputHash: contentHash, outputHash: auditHash,
    })
    const freshDecisions = autopilotStore.listDecisions(run.run_id)
    const written = freshDecisions.find((d) => Number(d.id) === Number(insertedId)) || null
    const freshView = bookAuditView(run, autopilotStore.listSteps(run.run_id), freshDecisions)
    const saved = freshView.findings.find((f) => f.id === findingId)?.decision || {
      decision, option_id: optionId, note, at: String(written?.created_at || nowIso()),
    }
    return sendJSON(res, 200, {
      ok: true, finding_id: findingId, decision: saved,
      ...(written?.created_at ? { decided_at: String(written.created_at) } : {}),
      book_audit: freshView,
    })
  }

  function summarizeRepairGates(gates) {
    if (!gates || typeof gates !== 'object') return null
    const num = gates.numbers && typeof gates.numbers === 'object' ? gates.numbers : null
    const mk = gates.must_keep && typeof gates.must_keep === 'object' ? gates.must_keep : null
    const dna = gates.do_not_add && typeof gates.do_not_add === 'object' ? gates.do_not_add : null
    const rl = gates.redlines && typeof gates.redlines === 'object' ? gates.redlines : null
    const ct = gates.continuity && typeof gates.continuity === 'object' ? gates.continuity : null
    const ql = gates.quality && typeof gates.quality === 'object' ? gates.quality : null
    const sf = gates.safety && typeof gates.safety === 'object' ? gates.safety : null
    return {
      numbers: num ? { ok: num.ok === true, preserved: num.preserved === true, missing: (num.missing || []).length, added: (num.added || []).length, changed: (num.changed || []).length } : null,
      must_keep: mk ? { ok: mk.ok === true, violated: (mk.violated || []).length } : null,
      do_not_add: dna ? { ok: dna.ok === true, violated: (dna.violated || []).length } : null,
      redlines: rl ? { ok: rl.ok === true, skipped: rl.skipped === true, before: rl.before || null, after: rl.after || null } : null,
      continuity: ct ? { ok: ct.ok === true, skipped: ct.skipped === true, before: ct.before || null, after: ct.after || null } : null,
      quality: ql ? { ok: ql.ok === true, skipped: ql.skipped === true, before: ql.before || null, after: ql.after || null } : null,
      safety: sf ? { ok: sf.ok === true, available: sf.available === true, verified: sf.verified === true, blocked: sf.blocked === true } : null,
    }
  }

  function sendBookAuditRepairFailure(res, result) {
    const code = String(result?.code || 'BOOK_AUDIT_REPAIR_BLOCKED')
    const status = [
      BOOK_AUDIT_REPAIR_ERROR_CODES.HASH_MISMATCH, BOOK_AUDIT_REPAIR_ERROR_CODES.CAS_MISMATCH, BOOK_AUDIT_REPAIR_ERROR_CODES.WRITE_FAILED,
    ].includes(code) ? 409 : (code === BOOK_AUDIT_REPAIR_ERROR_CODES.PAYLOAD_INVALID ? 400 : 422)
    const errors = Array.isArray(result?.errors) ? result.errors : []
    const message = String(errors[0]?.message || code)
    return sendError(res, status, message, {
      code,
      detail: {
        blocked: Array.isArray(result?.blocked) ? result.blocked : [],
        unresolved: Array.isArray(result?.unresolved) ? result.unresolved : [],
        errors,
        rejected_targets: Array.isArray(result?.rejected_targets) ? result.rejected_targets : [],
        gates: summarizeRepairGates(result?.gates),
      },
    })
  }

  function recordBookAuditRepairRejected(run, findingId, chapterId, view, result) {
    try {
      const code = String(result?.code || 'BOOK_AUDIT_REPAIR_REJECTED')
      const message = String(result?.errors?.[0]?.message || code).slice(0, 200)
      autopilotStore.addDecision({
        runId: run.run_id, chapterId: chapterId > 0 ? chapterId : null, decision: 'BOOK_AUDIT_REPAIR_REJECTED',
        reason: `${code}：${message}`, automationScope: 'author_decision',
        evidenceRefs: [
          `finding:${findingId}`, `audit:${view?.audit_hash || ''}`, `content:${view?.content_hash || ''}`,
          `code:${code}`, ...(chapterId > 0 ? [`chapter:${chapterId}`] : []),
        ],
        inputHash: String(view?.content_hash || ''), outputHash: code,
      })
      autopilotStore.appendEvent(run.run_id, {
        type: 'book_audit_repair_rejected', status: run.status, stage: run.stage || 'EXPORT_READY',
        payload: { chapter_id: chapterId || 0, finding_id: findingId, code, message },
      })
    } catch (_) { /* 留痕失败不掩盖拒绝结论 */ }
  }

  function archiveBookAuditStepForReaudit(runId) {
    const steps = autopilotStore.listSteps(runId)
    const existing = steps.find((s) => Number(s.chapter_id) === 0 && s.step === 'BOOK_AUDIT')
    if (!existing) return ''
    const used = new Set(steps.map((s) => String(s.step)))
    let n = 1
    while (used.has(`BOOK_AUDIT_R${n}`)) n += 1
    const name = `BOOK_AUDIT_R${n}`
    db.prepare('UPDATE ocb_steps SET step = ? WHERE run_id = ? AND chapter_id = 0 AND step = ?').run(name, String(runId), 'BOOK_AUDIT')
    return name
  }

  /**
   * POST /runs/:id/book-audit/repair（P1-2）：作者确认后的局部修订闭环。
   * body: { finding_id, chapter_id, audit_hash, content_hash, plan?:boolean, patches }
   *   · plan:true（预览）：patches 可为 [{ original, op:'replace'|'delete', replacement }]；服务端按 finding
   *     evidence 唯一锚定重建 PatchV2（snapshot_id/base_hash/span_id 由 Host 生成）并跑流水线 + 修后门禁，
   *     返回 { payload, updated_text, gates, receipt, ... }，不写库；
   *   · plan:false（应用）：patches 必须是预览返回的完整 PatchV2（含 snapshot_id/base_hash），且该 finding
   *     已记录 fix / author_decision 决定；只在 applyBookAuditRepair 全链路 ok 且 CAS 通过时同事务写库
   *     （备份旧版 chapter_save_versions + 更新 chapters.content + BOOK_AUDIT_REPAIR 回执步骤 +
   *     BOOK_AUDIT_REPAIR_APPLIED 决策 + 事件）；任何失败都不改正文，并记 BOOK_AUDIT_REPAIR_REJECTED。
   */
  async function repairBookAudit(req, res, run) {
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `当前运行状态为 ${run.status}：仅「导出准备」或「已完成」可做局部修订`, { code: 'NOT_EXPORT_READY' })
    }
    const body = await readBody(req).catch(() => ({}))
    const findingId = String(body?.finding_id === undefined || body?.finding_id === null ? '' : body.finding_id).trim()
    if (!findingId) return sendError(res, 400, '缺少 finding_id：不能定位修订目标', { code: 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID' })
    const planMode = body?.plan === true
    const steps = autopilotStore.listSteps(run.run_id)
    const decisions = autopilotStore.listDecisions(run.run_id)
    const view = bookAuditView(run, steps, decisions)
    if (view.status === 'stale') {
      return sendError(res, 409, '整书审读已过期：审读完成后正文又被改动（内容哈希不符），旧发现不能用于修订；请先重新审读', {
        code: 'BOOK_AUDIT_STALE', detail: { status: view.status, audit_hash: view.audit_hash, content_hash: view.content_hash },
      })
    }
    if (view.status !== 'done') {
      const label = { not_requested: '未启用', skipped: '跳过', failed: '失败' }[view.status] || view.status
      return sendError(res, 409, `当前整书审读状态为「${label}」：没有可用于局部修订的审读发现`, {
        code: 'BOOK_AUDIT_REPAIR_NOT_ALLOWED', detail: { status: view.status },
      })
    }
    if (String(body?.audit_hash || '') !== view.audit_hash || String(body?.content_hash || '') !== view.content_hash) {
      return sendError(res, 409, '整书审读哈希已变化（audit_hash/content_hash 与当前不一致）：请刷新后重新预览', {
        code: 'BOOK_AUDIT_STALE', detail: { reason: 'HASH_MISMATCH', audit_hash: view.audit_hash, content_hash: view.content_hash },
      })
    }
    const finding = view.findings.find((f) => f.id === findingId)
    if (!finding) {
      return sendError(res, 404, `审读发现不存在：${findingId}`, {
        code: 'BOOK_AUDIT_FINDING_NOT_FOUND', detail: { finding_id: findingId, available: view.findings.map((f) => f.id) },
      })
    }
    const chapterId = Number(body?.chapter_id)
    const evidenceChapters = new Set((finding.evidence || []).map((ev) => Number(ev.chapter_id)))
    if (!Number.isFinite(chapterId) || chapterId <= 0 || !evidenceChapters.has(chapterId)) {
      return sendError(res, 400, 'chapter_id 必须是该 finding 证据覆盖的已提交章节 id', {
        code: 'BOOK_AUDIT_REPAIR_CHAPTER_INVALID',
        detail: { chapter_id: body?.chapter_id ?? null, evidence_chapters: [...evidenceChapters] },
      })
    }
    const commit = steps.find((s) => Number(s.chapter_id) === chapterId && s.step === 'COMMIT' && s.status === 'DONE')
    const chapterRow = db.prepare('SELECT id, title, summary, content, target_words FROM chapters WHERE id = ? AND work_id = ?').get(chapterId, run.work_id)
    if (!commit || !chapterRow) {
      return sendError(res, 404, '章节不存在或未提交：不能做局部修订', {
        code: 'BOOK_AUDIT_REPAIR_CHAPTER_INVALID', detail: { chapter_id: chapterId },
      })
    }
    const latestDecision = finding.decision && typeof finding.decision === 'object' ? finding.decision : null
    const decisionAuthorized = !!(latestDecision && (latestDecision.decision === 'fix' || latestDecision.decision === 'author_decision'))
    if (!planMode && !decisionAuthorized) {
      return sendError(res, 409, '该发现尚未记录「局部修订（fix）」或「选定口径（author_decision）」决定：请先提交作者决定再应用修订', {
        code: 'BOOK_AUDIT_REPAIR_DECISION_REQUIRED', detail: { finding_id: findingId, decision: latestDecision ? latestDecision.decision : null },
      })
    }
    const baseRaw = String(deps.rawContent ? deps.rawContent(chapterId) : '')
    const expectedStored = repairSha256Hex(baseRaw)
    const baseText = String(deps.plainText ? deps.plainText(baseRaw) : baseRaw)
    let payload = body?.patches
    if (planMode && Array.isArray(payload)) {
      // 预览提案：只用 Host 重建的授权 target（finding evidence 唯一锚定）生成 PatchV2。
      const built = buildRepairTargets({ finding, baseText, chapterId })
      if (!built.targets.length) {
        return sendError(res, 422, `没有可授权的修订目标：${built.rejected.map((r) => r.code).join(',') || '无可用证据引文'}`, {
          code: 'BOOK_AUDIT_REPAIR_TARGET_REJECTED', detail: { rejected_targets: built.rejected, targets: [] },
        })
      }
      const targetsByText = new Map(built.targets.map((t) => [t.text, t]))
      const patchList = []
      const rawErrors = []
      for (let i = 0; i < payload.length; i += 1) {
        const spec = payload[i]
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { rawErrors.push({ code: 'patch_spec_invalid', message: `patches[${i}] 必须是对象` }); continue }
        const op = spec.op === 'delete' ? 'delete' : spec.op === 'replace' ? 'replace' : null
        if (!op) { rawErrors.push({ code: 'patch_op_invalid', message: `patches[${i}].op 只能是 replace 或 delete` }); continue }
        const original = String(spec.original === undefined || spec.original === null ? '' : spec.original).trim()
        const target = targetsByText.get(original)
        if (!target) { rawErrors.push({ code: 'target_not_authorized', message: `patches[${i}].original 不是该 finding 在本章的唯一逐字引文（或与 must_keep 硬保护重叠，未授权）` }); continue }
        const replacement = op === 'delete' ? '' : String(spec.replacement === undefined || spec.replacement === null ? '' : spec.replacement)
        if (op === 'replace' && !replacement) { rawErrors.push({ code: 'replacement_required', message: `patches[${i}] 为 replace 时必须提供非空 replacement` }); continue }
        patchList.push({
          patch_id: `p-${findingId}-${i + 1}`, group_id: `g-${findingId}-${i + 1}`, issue_ids: [findingId],
          span_id: target.span_id, op, original: target.text, replacement,
          reason: `作者确认局部修订（${findingId}）`,
        })
      }
      if (!patchList.length || rawErrors.length) {
        return sendError(res, 422, `修订提案无效：${rawErrors.map((e) => e.message).join('；') || '缺少补丁'}`, {
          code: 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID', detail: { errors: rawErrors },
        })
      }
      const snap = snapshotOfChapter(baseText, chapterId, { work_id: run.work_id })
      payload = { schema_version: 2, snapshot_id: snap.snapshot_id, base_hash: snap.body_hash, patches: patchList }
    } else if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendError(res, 400, 'patches 必须是 PatchV2 对象（或 plan:true 时的补丁提案数组）', { code: 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID' })
    }
    const prevRepair = [...steps]
      .filter((s) => Number(s.chapter_id) === chapterId && s.step === 'BOOK_AUDIT_REPAIR' && s.status === 'DONE')
      .sort((a, b) => String(b.finished_at || b.started_at || '').localeCompare(String(a.finished_at || a.started_at || '')))[0] || null
    const revisionOf = prevRepair
      ? `book_audit_repair:${chapterId}:attempt-${Number(prevRepair.attempt) || 1}`
      : `commit:${run.run_id}:${chapterId}`
    // 修后复核门禁（注入 deps）：红线 / 连续性 / 确定性质量（只禁止"变差/新增阻断"，不因原有风格例外误杀）。
    const chapterTitle = String(chapterRow.title || '')
    const gateDeps = {}
    if (deps.scanRedlines) {
      gateDeps.scanRedlines = async ({ text }) => deps.scanRedlines({ run, chapterId, text: `# ${chapterTitle}\n\n${text}` })
    }
    if (deps.continuityCheck) {
      gateDeps.continuityCheck = async ({ text }) => deps.continuityCheck({ run, chapterId, text })
    }
    {
      const plannedChapter = (Array.isArray(run.plan?.chapters) ? run.plan.chapters : []).find((c) => Number(c?.chapter_id) === chapterId) || null
      const targetWords = Number(plannedChapter?.target_words || chapterRow.target_words) || 2000
      let qualityBefore = null
      gateDeps.qualityCheck = ({ text, phase }) => {
        let q
        try {
          q = evaluateChapterQuality({ text, targetWords, looksLikeBlueprint: deps.looksLikeBlueprint })
        } catch (e) {
          return { ok: false, issues: [{ code: 'QUALITY_CHECK_ERROR', severity: 'critical', message: String(e?.message || e) }] }
        }
        const brief = (q?.issues || []).map((i) => ({ code: String(i.code || ''), severity: String(i.severity || '') }))
        if (phase === 'before') { qualityBefore = q; return { ok: q?.ok === true, issues: brief } }
        const beforeCodes = new Set(((qualityBefore && qualityBefore.issues) || []).filter((i) => i.severity === 'major' || i.severity === 'critical').map((i) => String(i.code || '')))
        const newBlocking = (q?.issues || []).filter((i) => (i.severity === 'major' || i.severity === 'critical') && !beforeCodes.has(String(i.code || '')))
        return { ok: newBlocking.length === 0, issues: brief }
      }
    }
    const repairInput = {
      finding, baseText, baseRaw, chapterId, payload,
      expectedStoredSha256: expectedStored,
      revisionOf, auditHash: view.audit_hash, contentHash: view.content_hash,
      deps: gateDeps,
    }
    if (planMode) {
      const plan = await planBookAuditRepair(repairInput)
      if (!plan.ok) {
        recordBookAuditRepairRejected(run, findingId, chapterId, view, plan)
        return sendBookAuditRepairFailure(res, plan)
      }
      return sendJSON(res, 200, {
        ok: true, plan: true, dry_run: true, finding_id: findingId, chapter_id: chapterId,
        payload,
        snapshot_id: plan.receipt.snapshot_id, base_hash: plan.receipt.base_hash,
        before_sha256: plan.receipt.before_sha256, after_sha256: plan.receipt.after_sha256,
        updated_text: plan.updatedText, gates: plan.gates, receipt: plan.receipt,
        targets: plan.targets, coverage: plan.coverage,
      })
    }
    const applyResult = await applyBookAuditRepair(repairInput, {
      readCurrentRawContent: () => String(deps.rawContent ? deps.rawContent(chapterId) : ''),
      write: async (plan) => withTx(() => {
        const row = db.prepare('SELECT id, title, summary, content FROM chapters WHERE id = ? AND work_id = ?').get(chapterId, run.work_id)
        if (!row) throw Object.assign(new Error('章节不存在'), { code: 'BOOK_AUDIT_REPAIR_CHAPTER_INVALID' })
        if (repairSha256Hex(row.content) !== expectedStored || repairSha256Hex(row.content) !== plan.receipt.before_stored_sha256) {
          throw Object.assign(new Error('事务内 CAS 失败：章节正文已被修改（未改动任何内容）'), { code: 'BOOK_AUDIT_REPAIR_CAS_MISMATCH' })
        }
        // 1) 旧正文备份进历史版本（与 server.js saveChapterVersion(manual) 同表同语义）
        db.prepare(`
          INSERT INTO chapter_save_versions (chapter_id, title, summary, content, created_at, kind, draft_applied)
          VALUES (?, ?, ?, ?, ?, 'manual', 0)
        `).run(chapterId, String(row.title || ''), String(row.summary || ''), String(row.content || ''), nowIso())
        // 2) CAS 更新正文（HTML 由纯模块生成并已回读校验；只改授权片段）
        const updatedAt = nowIso()
        const info = db.prepare('UPDATE chapters SET content = ?, updated_at = ? WHERE id = ? AND work_id = ? AND content = ?')
          .run(plan.storedHtml, updatedAt, chapterId, run.work_id, row.content)
        if (Number(info.changes) !== 1) throw Object.assign(new Error('章节正文更新 CAS 失败'), { code: 'BOOK_AUDIT_REPAIR_CAS_MISMATCH' })
        // 3) 新回执步骤 BOOK_AUDIT_REPAIR（同事务；只保留摘要，不存整段改写文本）
        const stepDetail = {
          finding_id: findingId, chapter_id: chapterId, revision_of: revisionOf,
          receipt: plan.receipt,
          stored_sha256: plan.receipt.stored_sha256,
          before_sha256: plan.receipt.before_sha256,
          after_sha256: plan.receipt.after_sha256,
          audit_hash: view.audit_hash, content_hash: view.content_hash,
          patch_plan: {
            patches: (plan.applied || []).map((a) => ({
              patch_id: String(a.patch_id || ''), span_id: String(a.span_id || ''),
              issue_ids: Array.isArray(a.issue_ids) ? a.issue_ids.map(String) : [findingId],
              op: String(a.op || ''),
              original_chars: String(a.original || '').length,
              replacement_chars: String(a.replacement || '').length,
            })),
          },
          gates: summarizeRepairGates(plan.gates),
        }
        autopilotStore.beginStep({ runId: run.run_id, chapterId, step: 'BOOK_AUDIT_REPAIR', inputHash: plan.receipt.before_stored_sha256, detail: stepDetail })
        autopilotStore.finishStep({ runId: run.run_id, chapterId, step: 'BOOK_AUDIT_REPAIR', status: 'DONE', outputHash: plan.receipt.stored_sha256, detail: stepDetail })
        // 4) 决策与事件留痕（不含正文/密钥；含回执哈希链）
        autopilotStore.addDecision({
          runId: run.run_id, chapterId, decision: 'BOOK_AUDIT_REPAIR_APPLIED',
          reason: `局部修订已应用（finding ${findingId}，章节 #${chapterId}）：${(plan.applied || []).length} 条补丁，审读将变为过期需重新审读`,
          automationScope: 'author_decision',
          evidenceRefs: [
            `finding:${findingId}`, `audit:${view.audit_hash}`, `content:${view.content_hash}`,
            `before_sha256:${plan.receipt.before_sha256}`, `after_sha256:${plan.receipt.after_sha256}`,
            `stored_sha256:${plan.receipt.stored_sha256}`, `revision_of:${revisionOf}`, `chapter:${chapterId}`,
          ],
          inputHash: plan.receipt.before_sha256, outputHash: plan.receipt.stored_sha256,
        })
        autopilotStore.appendEvent(run.run_id, {
          type: 'book_audit_repair_applied', status: run.status, stage: run.stage || 'EXPORT_READY',
          payload: {
            chapter_id: chapterId, finding_id: findingId, revision_of: revisionOf,
            before_sha256: plan.receipt.before_sha256, after_sha256: plan.receipt.after_sha256,
            stored_sha256: plan.receipt.stored_sha256,
            message: `局部修订已应用（finding ${findingId} · 章节 #${chapterId}）`,
          },
        })
        // 5) 可选宿主旁路钩子（当前 server.js 未注入则跳过；不影响已提交事务）
        if (typeof deps.afterChapterContentSave === 'function') {
          try { deps.afterChapterContentSave({ run, workId: run.work_id, chapterId, content: plan.storedHtml, source: 'book_audit_repair' }) } catch (_) {}
        }
        return { receipt: plan.receipt }
      }),
    })
    if (!applyResult.ok) {
      recordBookAuditRepairRejected(run, findingId, chapterId, view, applyResult)
      return sendBookAuditRepairFailure(res, applyResult)
    }
    const freshSteps = autopilotStore.listSteps(run.run_id)
    const freshDecisions = autopilotStore.listDecisions(run.run_id)
    return sendJSON(res, 200, {
      ok: true, applied: true, finding_id: findingId, chapter_id: chapterId, revision_of: revisionOf,
      before_sha256: applyResult.receipt.before_sha256,
      after_sha256: applyResult.receipt.after_sha256,
      stored_sha256: applyResult.receipt.stored_sha256,
      receipt: applyResult.receipt,
      gates: applyResult.gates,
      updated_text: applyResult.updatedText,
      book_audit: bookAuditView(run, freshSteps, freshDecisions),
    })
  }

  /**
   * POST /runs/:id/book-audit/reaudit（P1-2）：作者显式确认重新审读。
   * body: { confirmed:true }；仅 stale/failed 且 run=EXPORT_READY|COMPLETED 且已授权审读；
   * 前置校验预算/调用次数/定价（与 engine 同一份 bookAuditCallPreflight 投影预检；超了 409，不写授权、不发起调用）；
   * 写 BOOK_AUDIT_REAUDIT_AUTHORIZED 决策后立即返回（2026-12-22 修复：不再在 HTTP 内同步等待模型）：
   *   · 若 engine 提供公开 reaudit(runId) → 异步启动 engine.reaudit 后立即返回；前端轮询
   *     book_audit_reaudit_finished 事件直到完成/失败；
   *   · 否则在 EXPORT_READY 上走托管回退：归档旧 BOOK_AUDIT 步骤（不删除审计记录）→
   *     EXPORT_READY→PAUSED→RUNNING → engine #loop 跳过已 COMMIT 章节、重新执行 #runBookAudit → EXPORT_READY。
   * 每次都经 engine #callPaid 计费/记账（usage 行 stage=BOOK_AUDIT），不会静默免费也不会重复计旧账。
   */
  async function reauditBookAudit(req, res, run) {
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `当前运行状态为 ${run.status}：仅「导出准备」或「已完成」可重新审读`, { code: 'NOT_EXPORT_READY' })
    }
    const body = await readBody(req).catch(() => ({}))
    if (body?.confirmed !== true) {
      return sendError(res, 400, '重新审读需要作者显式确认（confirmed=true）：会额外发起 1 次模型调用并计入预算与调用次数（可能产生费用）', {
        code: 'BOOK_AUDIT_REAUDIT_CONFIRM_REQUIRED',
      })
    }
    if (run?.consent?.flags?.book_audit_enabled !== true) {
      return sendError(res, 409, '本次运行未开启整书一致性审读：不能重新审读（不扩大费用授权范围）', { code: 'BOOK_AUDIT_NOT_REQUESTED' })
    }
    const steps = autopilotStore.listSteps(run.run_id)
    const decisions = autopilotStore.listDecisions(run.run_id)
    // 并发守卫要放在视图状态校验之前：重审在途时视图返回 reaudit_in_progress，若先校验
    // stale|failed 会被误报成 NOT_ALLOWED，重复请求应明确得到 IN_PROGRESS（不计费）。
    if (typeof autopilotEngine.reaudit === 'function' && typeof autopilotEngine.reauditInProgress === 'function'
      && autopilotEngine.reauditInProgress(run.run_id)) {
      return sendError(res, 409, '重新审读正在进行中：拒绝并发重复发起（不重复计费）', {
        code: 'BOOK_AUDIT_REAUDIT_IN_PROGRESS', detail: { run_id: run.run_id },
      })
    }
    const view = bookAuditView(run, steps, decisions)
    if (!['stale', 'failed'].includes(view.status)) {
      return sendError(res, 409, `当前整书审读状态为「${view.status}」：只有「过期」或「失败」可重新审读（不重复调用已完成的审读）`, {
        code: 'BOOK_AUDIT_REAUDIT_NOT_ALLOWED', detail: { status: view.status },
      })
    }
    const currentChapters = bookAuditChaptersOf(run, steps)
    let currentHash = ''
    try { currentHash = bookAuditContentHash(currentChapters) } catch { currentHash = '' }
    // 预算/调用次数/定价前置门禁：与 engine 的 #preflightBookAuditCallGate 共用同一份实现，
    // 在写 BOOK_AUDIT_REAUDIT_AUTHORIZED 之前做与引擎同口径的投影预检（已花费 + 本次 reserve）。
    // 只有 prepared.ok 时才可能发起模型调用；超限/空章会走 SKIPPED（0 费用），不拦。
    let prepared = null
    try { prepared = prepareBookAudit({ chapters: currentChapters }) } catch { prepared = null }
    if (prepared && prepared.ok === true) {
      const gate = bookAuditCallPreflight({
        run, prepared, summary: autopilotStore.usageSummary(run.run_id), priceTable: priceTable(),
      })
      if (!gate.ok) {
        return sendError(res, 409, gate.message, { code: gate.code, detail: { ...(gate.detail || {}), stage: 'BOOK_AUDIT_REAUDIT' } })
      }
    }
    // 托管回退仅支持 EXPORT_READY；COMPLETED 需要 engine 公开 reaudit（否则先拒绝，不留授权决定、不扣费）。
    if (typeof autopilotEngine.reaudit !== 'function' && run.status !== 'EXPORT_READY') {
      return sendError(res, 409, '当前运行已是 COMPLETED：重新审读需要 engine.reaudit 支持（已写入 engine 请求，待合入）；本次未发起新调用、未产生费用', {
        code: 'BOOK_AUDIT_REAUDIT_NOT_READY', detail: { status: run.status, engine_reaudit: false },
      })
    }
    const usage = autopilotStore.usageSummary(run.run_id)
    autopilotStore.addDecision({
      runId: run.run_id, chapterId: null, decision: 'BOOK_AUDIT_REAUDIT_AUTHORIZED',
      reason: `作者显式确认重新审读（额外 1 次模型调用，计入预算/调用次数；上一轮审读状态 ${view.status}）`,
      automationScope: 'author_decision',
      evidenceRefs: [
        `run:${run.run_id}`, `audit:${view.audit_hash}`, `content:${currentHash || view.content_hash}`,
        'confirmed:true', 'estimated_calls:1',
        `spent_micros:${Number(usage.spent_micros) || 0}`, `budget_micros:${Number(run.budget_limit_micros) || 0}`,
        `calls:${Number(usage.calls) || 0}`, `api_call_limit:${Number(run.api_call_limit) || 0}`,
      ],
      inputHash: String(currentHash || view.content_hash || ''), outputHash: 'BOOK_AUDIT_REAUDIT_AUTHORIZED',
    })
    autopilotStore.appendEvent(run.run_id, {
      type: 'book_audit_reaudit_authorized', status: run.status, stage: run.stage || 'EXPORT_READY',
      payload: {
        message: '作者显式确认重新审读：额外 1 次模型调用（计入预算/次数）',
        previous_status: view.status, previous_audit_hash: view.audit_hash,
        content_hash: currentHash || view.content_hash, estimated_calls: 1,
      },
    })
    if (typeof autopilotEngine.reaudit === 'function') {
      // 异步启动：POST 只负责写授权并触发后台 reaudit（立即返回），真实模型调用最长 30 分钟，
      // 不能在一个 45s 超时的 HTTP 请求里同步等待（否则前端中断后服务端仍在计费、轮询也无法承载）。
      // 完成/失败由引擎写决策 BOOK_AUDIT_REAUDIT_COMPLETED|FAILED + 事件 book_audit_reaudit_finished，
      // 前端据此轮询 GET /runs/:id；后台启动异常也写警告事件避免轮询悬空。
      const reauditGeneration = activeTaskGeneration()
      Promise.resolve(runInRestoreGeneration(reauditGeneration, () => autopilotEngine.reaudit(run.run_id))).catch((e) => {
        // 旧代次重新审读在还原提交后放弃：不得把错误事件写进还原后的库。
        if (isRestoreFencedError(e) || !isRestoreGenerationCurrent(reauditGeneration)) return
        logger('warn', 'ocb_book_audit_reaudit_engine_failed', `重新审读引擎调用失败：${e?.message || e}`, { run_id: run.run_id })
        try {
          const cur = autopilotStore.getRun(run.run_id)
          autopilotStore.appendEvent(run.run_id, {
            type: 'warning', status: cur?.status || '', stage: 'BOOK_AUDIT',
            payload: {
              reaudit: true, reaudit_background_error: true,
              code: String(e?.code || 'BOOK_AUDIT_REAUDIT_NOT_READY'),
              message: `重新审读启动失败：${e?.message || e}`,
            },
          })
        } catch (_) { /* 留痕失败不掩盖日志 */ }
      })
      const freshRun = autopilotStore.getRun(run.run_id) || run
      const freshSteps = autopilotStore.listSteps(run.run_id)
      const freshDecisions = autopilotStore.listDecisions(run.run_id)
      return sendJSON(res, 200, {
        ok: true, reaudit_authorized: true, reaudit_started: true, engine_reaudit: true, async: true,
        run: freshRun, book_audit: bookAuditView(freshRun, freshSteps, freshDecisions),
      })
    }
    const archived = archiveBookAuditStepForReaudit(run.run_id)
    let updated
    try {
      autopilotStore.transition(run.run_id, 'PAUSED', { current_step: '重新审读准备中' })
      updated = autopilotStore.transition(run.run_id, 'RUNNING', {
        failure_code: null, failure_message: null, current_step: '重新审读（作者显式确认：额外 1 次调用）',
      })
    } catch (e) {
      // 启动失败：把归档的旧审读步骤改回 BOOK_AUDIT（保持旧视图），不留半启动状态。
      if (archived) {
        try { db.prepare("UPDATE ocb_steps SET step = 'BOOK_AUDIT' WHERE run_id = ? AND chapter_id = 0 AND step = ?").run(String(run.run_id), archived) } catch (_) {}
      }
      try {
        const cur = autopilotStore.getRun(run.run_id)
        if (cur && cur.status === 'PAUSED') autopilotStore.transition(run.run_id, 'EXPORT_READY', { current_step: '等待作者选择导出格式' })
      } catch (_) {}
      return sendError(res, 409, `无法启动重新审读：${e?.message || e}`, {
        code: 'BOOK_AUDIT_REAUDIT_NOT_READY', detail: { error: String(e?.message || e), archived_step: archived },
      })
    }
    autopilotStore.appendEvent(run.run_id, {
      type: 'resumed', status: 'RUNNING', stage: updated.stage,
      payload: { message: '开始重新审读：已完成章节不重跑；仅重新执行整书一致性审读（额外 1 次调用）', reaudit: true, archived_step: archived },
    })
    autopilotEngine.start(run.run_id)
    const freshSteps = autopilotStore.listSteps(run.run_id)
    const freshDecisions = autopilotStore.listDecisions(run.run_id)
    return sendJSON(res, 200, {
      ok: true, reaudit_authorized: true, reaudit_started: true, engine_reaudit: false,
      archived_step: archived, run: updated,
      book_audit: bookAuditView(updated, freshSteps, freshDecisions),
    })
  }

  // ── 事实账本作者出口（P0-1 / CR-05）────────────────────────────────────────
  // pending_author 是"不生效、不注入、待作者确认"的冲突事实；作者必须能查看明细并
  // 明确接受或拒绝。状态变更只改 ocb_fact_ledger 的 status（绝不自动确认 temporal binding、
  // 不写 story_prop_states/story_facts），并写决策与事件留痕。
  function stableJsonOf(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(stableJsonOf).join(',')}]`
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJsonOf(value[k])}`).join(',')}}`
  }

  function factLedgerLiveOf(run) {
    try {
      const workId = Number(run?.work_id) || 0
      const runId = String(run?.run_id || '')
      if (!workId || !runId) return null
      const entries = loadLedgerEntries(db, { workId, runId })
      const effectiveById = new Map()
      for (const e of entries) {
        if (!e || e.status !== 'effective') continue
        const list = effectiveById.get(e.id) || []
        list.push({ value: e.value, chapter_id: e.chapter_id, evidence: { quote: e.evidence.quote, offset: e.evidence.offset } })
        effectiveById.set(e.id, list)
      }
      const pending = entries
        .filter((e) => e && e.status === 'pending_author')
        .map((e) => ({ ...e, current_effective: effectiveById.get(e.id) || [] }))
      const conflicts = pending.filter((e) => (effectiveById.get(e.id) || [])
        .some((cur) => stableJsonOf(cur.value) !== stableJsonOf(e.value))).length
      const counts = {
        entries: entries.length,
        effective: entries.filter((e) => e.status === 'effective').length,
        pending_author: pending.length,
        conflicts,
        superseded: entries.filter((e) => e.status === 'superseded').length,
      }
      return { work_id: workId, run_id: runId, entries, pending, counts }
    } catch { return null }
  }

  function factLedgerDetailOf(run) {
    const live = factLedgerLiveOf(run)
    if (!live) {
      return {
        ok: true, available: false, run_id: String(run?.run_id || ''), work_id: Number(run?.work_id) || 0,
        entries: [], pending: [], counts: { entries: 0, effective: 0, pending_author: 0, superseded: 0 },
      }
    }
    return { ok: true, available: true, ...live }
  }

  async function decideFactLedgerEntry(req, res, run, rawEntryId, rawOp) {
    // 章节提交会用“章节开始时的账本快照”整表替换 ocb_fact_ledger；运行尚未最终停下时允许作者
    // 确认/拒绝，下一次提交会把作者决定静默覆盖回旧状态。与局部修订/审读作者端点同口径：
    // 只有 EXPORT_READY / COMPLETED 才允许改账本状态（运行页只展示待确认条目，不提供写按钮）。
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `当前运行状态为 ${run.status}：仅「导出准备」或「已完成」可确认/拒绝事实账本条目`, {
        code: 'FACT_LEDGER_RUN_NOT_READY', detail: { status: run.status },
      })
    }
    const body = await readBody(req).catch(() => ({}))
    let entryId = String(rawEntryId || '').trim()
    let op = String(rawOp || '').trim()
    // 推荐路由 POST /runs/:id/fact-ledger/decide（entry_id/action 放 body，避免 entry_id 中的
    // 冒号或斜杠参与路径分段）；也兼容 /runs/:id/fact-ledger/:entryId/confirm|reject。
    if (entryId === 'decide') {
      entryId = String(body?.entry_id === undefined || body?.entry_id === null ? '' : body.entry_id).trim()
      op = String(body?.action === undefined || body?.action === null ? '' : body.action).trim()
    }
    if (!entryId) return sendError(res, 400, '缺少事实账本条目编号（entryId）', { code: 'FACT_LEDGER_ENTRY_INVALID' })
    if (op !== 'confirm' && op !== 'reject') {
      return sendError(res, 404, `未知事实账本动作：${op || '（空）'}（只支持 confirm / reject）`, { code: 'FACT_LEDGER_ACTION_INVALID' })
    }
    const chapterId = Number(body?.chapter_id)
    if (!Number.isSafeInteger(chapterId) || chapterId < 0) {
      return sendError(res, 400, '缺少 chapter_id（需与待确认条目一致）', { code: 'FACT_LEDGER_ENTRY_INVALID' })
    }
    const evidenceQuote = String(body?.evidence_quote === undefined || body?.evidence_quote === null ? '' : body.evidence_quote).trim()
    if (!evidenceQuote) return sendError(res, 400, '缺少 evidence_quote（需与待确认条目一致）', { code: 'FACT_LEDGER_ENTRY_INVALID' })
    if (!body || !Object.prototype.hasOwnProperty.call(body, 'value')) {
      return sendError(res, 400, '缺少 value（需与待确认条目一致）', { code: 'FACT_LEDGER_ENTRY_INVALID' })
    }
    const live = factLedgerLiveOf(run)
    if (!live) return sendError(res, 409, '事实账本不可用：无法处理待确认条目', { code: 'FACT_LEDGER_UNAVAILABLE' })
    const valueKey = stableJsonOf(body.value)
    const candidates = live.entries.filter((e) => e.id === entryId
      && Number(e.chapter_id) === chapterId
      && String(e.evidence?.quote || '') === evidenceQuote
      && stableJsonOf(e.value) === valueKey)
    const target = candidates.find((e) => e.status === 'pending_author') || candidates[0] || null
    if (!target) {
      return sendError(res, 404, `事实账本条目不存在：${entryId}（章节 #${chapterId}）`, {
        code: 'FACT_LEDGER_ENTRY_NOT_FOUND', detail: { entry_id: entryId, chapter_id: chapterId },
      })
    }
    const targetStatus = op === 'confirm' ? 'effective' : 'superseded'
    if (target.status === targetStatus) {
      // 幂等：重复确认/拒绝同一行不再改状态、不重复写决策
      return sendJSON(res, 200, { ok: true, idempotent: true, action: op, status: targetStatus, entry: target, counts: live.counts })
    }
    if (target.status !== 'pending_author') {
      return sendError(res, 409, `该事实账本条目当前状态为 ${target.status}，仅 pending_author 可由作者确认/拒绝`, {
        code: 'FACT_LEDGER_STATUS_CONFLICT', detail: { entry_id: entryId, chapter_id: chapterId, status: target.status },
      })
    }
    const now = nowIso()
    const quoteSha = repairSha256Hex(evidenceQuote)
    const valueSha = repairSha256Hex(valueKey)
    try {
      withTx(() => {
        if (op === 'confirm') {
          // 同一实体的旧 effective 事实标为 superseded（保留历史）：作者确认的是"新值成为当前生效值"，
          // 不能让同一 entity 同时存在两个 effective 值。
          setLedgerEntryStatus(db, {
            workId: live.work_id, runId: live.run_id, entryId,
            status: 'superseded', fromStatus: 'effective', updatedAt: now,
          })
        }
        const r = setLedgerEntryStatus(db, {
          workId: live.work_id, runId: live.run_id, entryId,
          chapterId, evidenceQuote, value: target.value, fromStatus: 'pending_author',
          status: targetStatus, updatedAt: now,
        })
        if (Number(r.updated) !== 1) {
          throw Object.assign(new Error('事实账本条目状态已变化：未更新任何行'), { code: 'FACT_LEDGER_ENTRY_CHANGED', status: 409 })
        }
        const actionLabel = op === 'confirm' ? '确认采用' : '拒绝并标记 superseded'
        const decisionId = autopilotStore.addDecision({
          runId: run.run_id, chapterId,
          decision: op === 'confirm' ? 'FACT_LEDGER_CONFIRMED' : 'FACT_LEDGER_REJECTED',
          reason: `作者${actionLabel}事实账本条目「${target.subject}·${target.attribute}」=${JSON.stringify(target.value)}（章节 #${chapterId}）：不自动确认任何时态/状态绑定`,
          automationScope: 'author_decision',
          evidenceRefs: [`entry:${entryId}`, `chapter:${chapterId}`, `status:${targetStatus}`, `quote_sha256:${quoteSha}`, `value_sha256:${valueSha}`],
          inputHash: quoteSha, outputHash: valueSha,
        })
        autopilotStore.appendEvent(run.run_id, {
          type: 'fact_ledger_entry_decided', status: run.status, stage: run.stage || 'EXPORT_READY',
          payload: {
            entry_id: entryId, chapter_id: chapterId, action: op, status: targetStatus,
            subject: target.subject, attribute: target.attribute, value: target.value,
            decision_id: decisionId, quote_sha256: quoteSha, value_sha256: valueSha,
            message: `事实账本待确认条目已${op === 'confirm' ? '确认采用' : '拒绝'}：${target.subject}·${target.attribute}`,
          },
        })
      })
    } catch (e) {
      logger('warn', 'ocb_fact_ledger_decide_failed', `事实账本条目处理失败：${e?.message || e}`, { run_id: run.run_id, entry_id: entryId })
      const status = Number(e?.status) || (e?.code ? 409 : 500)
      return sendError(res, status, String(e?.message || e), { code: String(e?.code || 'FACT_LEDGER_DECISION_FAILED') })
    }
    const fresh = factLedgerLiveOf(run)
    const updatedEntry = fresh
      ? fresh.entries.find((e) => e.id === entryId && Number(e.chapter_id) === chapterId
        && String(e.evidence?.quote || '') === evidenceQuote && stableJsonOf(e.value) === valueKey) || null
      : null
    return sendJSON(res, 200, {
      ok: true, action: op, status: targetStatus, entry: updatedEntry,
      counts: fresh ? fresh.counts : live.counts,
    })
  }

  function stageProgress(run) {
    const chapters = run.plan?.chapters || []
    if (!chapters.some(c=>c.plotline_id)) return []
    const names = new Map(db.prepare('SELECT id,title FROM plotlines WHERE work_id=?').all(run.work_id).map(p=>[p.id,p.title]))
    const done = new Set(autopilotStore.listCommitReceipts(run.run_id).map(r=>r.chapter_id))
    return stageRanges(chapters).filter(r=>r.id).map(r=>{
      const active = chapters.slice(r.from-1,r.to).filter(c=>!c.skip)
      return {...r,title:names.get(r.id),total:active.length,done:active.filter(c=>done.has(c.chapter_id)).length}
    }).filter(r=>r.total)
  }

  function runDetail(run, query = {}) {
    const usage = autopilotStore.usageSummary(run.run_id)
    const steps = autopilotStore.listSteps(run.run_id)
    const sinceSeq = Math.max(0, Number(query?.since_seq) || 0)
    // 没有 since_seq 时给**最近** 200 条：最早的 200 条全是第 1 章附近的正文 delta，
    // 前端拿它算 SSE 续传游标 maxSeq 会算小 → 重连从第 1 章重放、重试后像"从第 1 章重新开始"。
    const events = sinceSeq > 0
      ? autopilotStore.listEvents(run.run_id, { sinceSeq, limit: 200 })
      : autopilotStore.listRecentEvents(run.run_id, 200)
    const workRow = (() => { try { return db.prepare('SELECT title FROM works WHERE id = ?').get(run.work_id) } catch { return null } })()
    const decisions = autopilotStore.listDecisions(run.run_id)
    const consistencySummaries = {
      story_state_summary: storyStateSummaryOf(run, steps, decisions),
      fact_ledger_summary: factLedgerSummaryOf(run, steps, decisions),
    }
    const liveLedger = factLedgerLiveOf(run)
    // NS-015/042：在途 / 重启后未决的尝试必须让界面看得见（提示作者核对；未核对前不得恢复执行）。
    const pendingAttempts = autopilotStore.listAttemptsByState(run.run_id, ['RESERVED', 'DISPATCHED', 'UNRESOLVED'])
      .map((a) => ({
        call_id: a.call_id, stage: a.stage, chapter_id: a.chapter_id, state: a.state,
        model: a.model, channel: a.channel, provider: a.provider, started_at: a.started_at,
        reserved_cost_micros: a.reserved_cost_micros, request_hash: a.request_hash,
        usage_unknown_reason: a.usage_unknown_reason, error_code: a.error_code,
      }))
    const unresolvedAttempts = pendingAttempts.filter((a) => a.state === 'UNRESOLVED')
    return {
      ok: true,
      run,
      work_title: workRow?.title || '',
      usage,
      pending_attempts: pendingAttempts,
      reconcile_required: unresolvedAttempts.length > 0,
      reconcile_hint: unresolvedAttempts.length > 0
        ? `重启前有 ${unresolvedAttempts.length} 次已发出的模型请求结果未知（费用未知、预占与调用次数仍保留）：请核对后调用 POST /runs/${run.run_id}/attempts/:call_id/reconcile 确认（settled / not_sent），再恢复运行`
        : null,
      events,
      latest_seq: autopilotStore.latestEventSeq(run.run_id),
      steps,
      decisions,
      // 整书一致性审读视图（冻结 DTO，任务书 §D）：未启用也会如实给出 not_requested，绝不省略或伪装通过。
      book_audit: bookAuditView(run, steps, decisions, consistencySummaries),
      // P1-1 / P0-1 一致性摘要（只读展示，不阻断导出、不含正文/密钥；旧运行无数据为 null）：
      // story_state: empty|pending|failed|ok；fact_ledger: entries/effective/pending_author/conflicts。
      story_state_summary: consistencySummaries.story_state_summary,
      fact_ledger_summary: consistencySummaries.fact_ledger_summary,
      // 事实账本作者出口（CR-05）：实时计数 + 待确认条目（含当前生效对照）；旧库/无行时为 null/[]。
      fact_ledger_live: liveLedger ? liveLedger.counts : null,
      fact_ledger_pending: liveLedger ? liveLedger.pending.slice(0, 100) : [],
      fact_ledger_pending_truncated: liveLedger ? liveLedger.pending.length > 100 : false,
      // 自动修复记录：结构化摘要（不含 prompt/正文/密钥）；旧运行没有这些决策时为空数组。
      auto_fix_log: buildAutoFixLog(decisions),
      exports: autopilotStore.listExports(run.run_id),
      progress: progressOf(run, usage, steps),
      stages: stageProgress(run),
      channel: {
        requested: run.channel,
        model: run.model,
        reasoning_effort: run.reasoning_effort,
        config_id: run.config_id,
      },
      pricing: { version: priceTable().version, effective_at: priceTable().effective_at, source: priceTable().source },
      can: {
        pause: ACTIVE_RUN_STATUSES.includes(run.status) && run.status !== 'PLAN_READY',
        resume: run.status === 'PAUSED',
        // 取消必须覆盖 EXPORT_READY：它既是"未终态"（active_work_id 仍占着作品，
        // 新运行会被 WORK_RUN_ACTIVE 拒绝），又不在 ACTIVE_RUN_STATUSES 里（不会被执行器恢复）。
        // 若已提交章节后来被删除，preview 没有正式章节 → 导出 409 NO_COMMITTED_CHAPTERS，
        // 旧 can.cancel 又为 false，运行既导不出也取消不了，整部作品被锁死。
        // 服务端 cancelRun 的守卫是"非终态即可取消"，这里让 can 与它同一口径（!terminal）。
        cancel: !terminal(run.status),
        retry: run.status === 'BLOCKED' || run.status === 'FAILED',
        export: run.status === 'EXPORT_READY' || run.status === 'COMPLETED',
      },
    }
  }

  function progressOf(run, usage, steps) {
    const committed = steps.filter((s) => s.step === 'COMMIT' && s.status === 'DONE').length
    const skipped = steps.filter((s) => s.step === 'COMMIT' && s.status === 'SKIPPED').length
    const total = Number(run.chapters_total) || runnableChapters(run.plan).length
    const percent = run.status === 'COMPLETED' ? 100
      : run.status === 'EXPORT_READY' ? 98
        : total > 0 ? Math.min(97, Math.round(((committed + skipped) / total) * 100)) : 0
    return {
      status: run.status, stage: run.stage, current_step: run.current_step,
      chapters_done: committed, chapters_skipped: skipped, chapters_total: total,
      percent, api_calls: usage.calls, chars_generated: steps.filter((s) => s.step === 'COMMIT' && s.status === 'DONE').reduce((n, s) => n + (Number(s.detail?.chars) || 0), 0),
      cost: {
        actual_cny: usage.unknown_cost_calls > 0 ? null : formatCny(usage.actual_cost_micros),
        estimated_cny: run.plan?.estimate?.cost_cny?.p50 ?? null,
        status: (usage.unknown_cost_calls > 0 || Number(usage.pending_calls) > 0) ? 'unknown' : 'known',
        unknown_reason: usage.unknown_cost_calls > 0
          ? (usage.usage_missing_calls > 0 ? '部分调用 provider 未返回 usage' : '部分调用没有价格表价格')
          : (Number(usage.pending_calls) > 0 ? '存在在途或未决调用：费用未知、预占保留' : null),
        spent_cny: formatCny(usage.spent_micros),
        held_cny: formatCny(usage.held_cost_micros),
        reconcile_required: Number(usage.unresolved_calls) > 0,
        budget_cny: run.budget_limit_micros ? formatCny(run.budget_limit_micros) : null,
      },
      blocking_reason: run.failure_code || null,
    }
  }

  async function pauseRun(res, run) {
    if (!ACTIVE_RUN_STATUSES.includes(run.status) || run.status === 'PLAN_READY') {
      return sendError(res, 409, `当前状态不可暂停：${run.status}`, { code: 'NOT_PAUSABLE' })
    }
    const updated = autopilotStore.transition(run.run_id, 'PAUSED', { paused_at: nowIso(), current_step: '作者暂停：将在安全断点停下' })
    autopilotStore.appendEvent(run.run_id, { type: 'pause_requested', status: 'PAUSED', stage: updated.stage, payload: { message: '收到暂停请求：在安全断点停止' } })
    return sendJSON(res, 200, { ok: true, run: updated, note: '暂停在安全断点生效：已在途的模型调用会完成并记账后才停' })
  }

  async function resumeRun(res, run) {
    if (run.status !== 'PAUSED') return sendError(res, 409, `只有 PAUSED 可以恢复（当前 ${run.status}）`, { code: 'NOT_RESUMABLE' })
    // NS-015：重启前已派出、结果未知的尝试必须先核对（settled / not_sent），否则恢复后可能重复发送。
    const unresolved = autopilotStore.listAttemptsByState(run.run_id, ['UNRESOLVED'])
    if (unresolved.length > 0) {
      return sendError(res, 409,
        `有 ${unresolved.length} 次在途模型请求结果未知（重启未决）：请先核对并确认结算（settled / not_sent），再恢复运行；未决期间费用未知、预占与调用次数保留`,
        { code: 'PENDING_ATTEMPTS_RECONCILE_REQUIRED', detail: { unresolved: unresolved.map((a) => ({ call_id: a.call_id, stage: a.stage, reserved_cost_micros: a.reserved_cost_micros, started_at: a.started_at })) } })
    }
    const updated = autopilotStore.transition(run.run_id, 'RUNNING', { paused_at: null, failure_code: null, failure_message: null, current_step: '恢复运行' })
    autopilotStore.appendEvent(run.run_id, { type: 'resumed', status: 'RUNNING', stage: updated.stage, payload: { message: '从断点恢复运行' } })
    autopilotEngine.start(run.run_id)
    return sendJSON(res, 200, { ok: true, run: updated })
  }

  async function cancelRun(res, run) {
    if (terminal(run.status)) return sendError(res, 409, `已经是终态：${run.status}`, { code: 'ALREADY_TERMINAL' })
    const updated = autopilotStore.transition(run.run_id, 'CANCELLED', { failure_message: '作者取消' })
    autopilotEngine.stop(run.run_id, 'cancelled')
    autopilotStore.appendEvent(run.run_id, {
      type: 'cancelled', status: 'CANCELLED', stage: updated.stage,
      payload: { message: '作者取消：已提交章节保留，不再发起新的付费调用' },
    })
    return sendJSON(res, 200, { ok: true, run: updated })
  }

  async function retryRun(res, run) {
    if (run.status !== 'BLOCKED' && run.status !== 'FAILED') {
      return sendError(res, 409, `只有 BLOCKED/FAILED 可以重试（当前 ${run.status}）`, { code: 'NOT_RETRYABLE' })
    }
    const unresolved = autopilotStore.listAttemptsByState(run.run_id, ['UNRESOLVED'])
    if (unresolved.length > 0) {
      return sendError(res, 409, `有 ${unresolved.length} 次在途模型请求结果未知：请先核对并确认结算，再重试`, {
        code: 'PENDING_ATTEMPTS_RECONCILE_REQUIRED',
        detail: { unresolved: unresolved.map((a) => ({ call_id: a.call_id, stage: a.stage, reserved_cost_micros: a.reserved_cost_micros })) },
      })
    }
    // 旧运行不会重新读取修改后的细纲。重试前按 buildRunPlan 的截断口径核对尚未提交的章节，
    // 避免作者已改目标，点击重试又按旧目标付费。此处不重置预算、不改运行状态。
    if (run.plan?.outline_mode && run.failure_code==='OUTLINE_STAGE_MISMATCH') {
      const live = outlineOf(db,run.work_id)
      const done = new Set(autopilotStore.listCommitReceipts(run.run_id).map(r=>r.chapter_id))
      const plan = run.plan.chapters
      const changed = plan.find((c,i)=>{
        const row = live.rows[i]
        if (row?.id!==c.chapter_id) return true
        if (c.skip) return false
        if (row.plotline_id!==c.plotline_id || !live.lines.some(l=>l.id===row.plotline_id)) return true
        if (done.has(c.chapter_id)) return false
        return ['goal','must_include','hook'].some(k=>String(row[k] || '').trim().slice(0,k==='goal'?240:600)!==(c[k] || ''))
      })
      if (changed || live.rows.length!==plan.length) {
        const where = changed ? '第 '+changed.index+' 章的顺序、挂靠或细纲' : '章节数量'
        return sendError(res,409,where+'与确认计划不一致。此次重试未调用模型。要使用新编排，请取消旧运行，重新打开已有作品向导并检测。',
          {code:'OUTLINE_PLAN_CHANGED'})
      }
    }
    // 作者重试必须给当前章一个新的修复/纠正预算：否则质检达上限、状态提案超限、DSH 修复已试过
    // 等情况会立刻撞回同一上限，让"重试"按钮变成摆设。
    // 只重置当前章"本次尝试的计数"；正文草稿、已完成步骤与已付费调用全部保留，由引擎按 DONE 跳过。
    // patchStepDetail 对尚不存在的步骤返回 null（例如更早阶段就阻塞）：那不算失败。
    let repairBudgetReset = false
    if (run.current_chapter_id) {
      const prosePatched = autopilotStore.patchStepDetail({
        runId: run.run_id, chapterId: run.current_chapter_id, step: 'PROSE_GENERATION',
        patch: {
          repairs_used: 0,
          dsh_repair_attempts: 0,
          advisory_repair_used: false,
          exception_repair_used: false,
          dsh_attempted_fingerprints: [],
          dsh_applied_fingerprints: [],
          repair_problem_attempts: [],
        },
      })
      const proposalPatched = autopilotStore.patchStepDetail({
        runId: run.run_id, chapterId: run.current_chapter_id, step: 'STATE_PROPOSALS',
        patch: {
          proposal_correction_used: false,
          proposal_correction_calls: 0,
          dsh_repair_attempts: 0,
        },
      })
      repairBudgetReset = !!prosePatched || !!proposalPatched
    }
    // 重试会重新进入活动态；同作品若已有别的活动 run，数据库部分唯一索引会拒绝。
    let updated
    try {
      updated = autopilotStore.transition(run.run_id, 'RUNNING', {
        failure_code: null, failure_message: null, current_step: '重试：从断点继续',
      })
    } catch (e) {
      if (String(e?.message || '').includes('UNIQUE constraint failed: ocb_runs.active_work_id')) {
        return sendError(res, 409, '该作品已有另一个进行中的运行：请先处理它', { code: 'WORK_RUN_ACTIVE' })
      }
      throw e
    }
    autopilotStore.appendEvent(run.run_id, {
      type: 'retry', status: 'RUNNING', stage: updated.stage,
      payload: { message: '作者重试：已完成步骤不重跑；阻塞步骤重试会重新调用并可能计费', repair_budget_reset: repairBudgetReset },
    })
    autopilotEngine.start(run.run_id)
    return sendJSON(res, 200, { ok: true, run: updated, repair_budget_reset: repairBudgetReset })
  }

  /**
   * NS-015：作者核对一次重启未决（UNRESOLVED）的在途尝试。
   *   decision='settled'  确认这次请求已实际发生/已计费 → 结算一次（可带实际费用；不带则保留预占估算、费用未知）；
   *   decision='not_sent' 确认请求未发出 → 释放预占并删除该尝试（调用次数返还，可重试）。
   * 同一尝试只能被确认一次（重复确认返回 409；不会二次记账）。
   */
  async function reconcileAttempt(req, res, run, callIdRaw, sub) {
    if (String(sub || '') !== 'reconcile') return sendError(res, 404, `未知尝试动作：${sub || '（空）'}`, { code: 'UNKNOWN_RUN_ACTION' })
    const callId = String(callIdRaw || '')
    if (!callId) return sendError(res, 400, '缺少 call_id', { code: 'ATTEMPT_NOT_FOUND' })
    const body = await readBody(req).catch(() => ({}))
    const decision = String(body?.decision || '')
    if (decision !== 'settled' && decision !== 'not_sent') {
      return sendError(res, 400, '核对结论必须是 settled（已发送/已计费）或 not_sent（未发送）', { code: 'ATTEMPT_STATE_INVALID' })
    }
    const attempt = autopilotStore.getUsage(callId)
    if (!attempt || String(attempt.run_id) !== String(run.run_id)) {
      return sendError(res, 404, `在途尝试不存在：${callId}`, { code: 'ATTEMPT_NOT_FOUND' })
    }
    if (attempt.state !== 'UNRESOLVED') {
      return sendError(res, 409, `该尝试当前状态为 ${attempt.state}：只有重启未决（UNRESOLVED）的尝试需要核对`, { code: 'ATTEMPT_STATE_INVALID' })
    }
    if (decision === 'not_sent') {
      const released = autopilotStore.releaseAttempt(callId)
      autopilotStore.addDecision({
        runId: run.run_id, chapterId: attempt.chapter_id ?? null, decision: 'ATTEMPT_RECONCILED',
        reason: '作者核对：该在途请求未发送 → 释放预占并返还调用次数',
        automationScope: 'one_run', evidenceRefs: [`call:${callId}`, 'decision:not_sent'],
      })
      autopilotStore.appendEvent(run.run_id, {
        type: 'attempt_reconciled', status: run.status, stage: attempt.stage,
        payload: { call_id: callId, decision: 'not_sent', released, message: `已确认尝试未发送并释放预占：${attempt.stage}` },
      })
      return sendJSON(res, 200, { ok: true, call_id: callId, decision: 'not_sent', released: released > 0, usage: null })
    }
    // 'settled'：结算一次（预占转为估算费用；若作者给出可信实际费用则记为已知费用）。
    let actual = null
    if (body?.actual_cost_micros !== undefined && body?.actual_cost_micros !== null && body?.actual_cost_micros !== '') {
      const n = Number(body.actual_cost_micros)
      if (!Number.isFinite(n) || n < 0) return sendError(res, 400, 'actual_cost_micros 必须是非负数字（微元）', { code: 'ATTEMPT_STATE_INVALID' })
      actual = Math.round(n)
    }
    const settled = autopilotStore.settleAttempt(callId, {
      success: body?.success === false ? false : true,
      finished_at: nowIso(),
      usage_available: false, usage_unknown_reason: 'RECONCILED_UNKNOWN_USAGE',
      actual_cost_micros: actual,
      estimated_cost_micros: actual === null ? (attempt.reserved_cost_micros ?? attempt.estimated_cost_micros ?? null) : null,
      error_code: actual === null ? 'RECONCILED_UNKNOWN_USAGE' : '',
      price_table_version: attempt.price_table_version || '',
    }, { allowUnresolved: true })
    autopilotStore.addDecision({
      runId: run.run_id, chapterId: attempt.chapter_id ?? null, decision: 'ATTEMPT_RECONCILED',
      reason: `作者核对：该在途请求已发送 → 结算一次（${actual === null ? '费用未知，保留预占估算' : `实际费用 ${actual} 微元`}）`,
      automationScope: 'one_run', evidenceRefs: [`call:${callId}`, 'decision:settled'],
    })
    autopilotStore.appendEvent(run.run_id, {
      type: 'attempt_reconciled', status: run.status, stage: attempt.stage,
      payload: { call_id: callId, decision: 'settled', settled: settled.settled, message: `已确认尝试已发生并完成结算：${attempt.stage}` },
    })
    return sendJSON(res, 200, { ok: true, call_id: callId, decision: 'settled', settled: settled.settled, usage: settled.usage })
  }

  function usageDetail(run) {
    const summary = autopilotStore.usageSummary(run.run_id)
    const rows = autopilotStore.listUsage(run.run_id, { limit: 2000 }).map((r) => ({
      call_id: r.call_id, chapter_id: r.chapter_id, stage: r.stage, channel: r.channel,
      provider: r.provider, model: r.model, reasoning_effort: r.reasoning_effort,
      started_at: r.started_at, finished_at: r.finished_at, duration_ms: r.duration_ms,
      success: r.success, retry_index: r.retry_index,
      state: r.state || 'SETTLED', reserved_cost_micros: r.reserved_cost_micros ?? null,
      reserved_cost_cny: formatCny(r.reserved_cost_micros),
      price_period: r.price_period || '', cost_raw_units: r.cost_raw_units || '',
      prompt_tokens: r.prompt_tokens, completion_tokens: r.completion_tokens,
      reasoning_tokens: r.reasoning_tokens, prompt_cache_hit_tokens: r.prompt_cache_hit_tokens,
      prompt_cache_miss_tokens: r.prompt_cache_miss_tokens, total_tokens: r.total_tokens,
      finish_reason: r.finish_reason, usage_available: r.usage_available,
      usage_unknown_reason: r.usage_unknown_reason, price_table_version: r.price_table_version,
      estimated_cost_cny: formatCny(r.estimated_cost_micros),
      actual_cost_cny: formatCny(r.actual_cost_micros),
      error_code: r.error_code,
    }))
    return {
      ok: true, run_id: run.run_id, work_id: run.work_id,
      summary: {
        ...summary,
        actual_cost_cny: formatCny(summary.actual_cost_micros),
        unverified_cost_cny: formatCny(summary.unverified_cost_micros),
        spent_cny: formatCny(summary.spent_micros),
        budget_cny: run.budget_limit_micros ? formatCny(run.budget_limit_micros) : null,
        api_call_limit: run.api_call_limit,
      },
      pricing: { version: priceTable().version, effective_at: priceTable().effective_at, source: priceTable().source },
      calls: rows,
    }
  }

  function previewOf(run) {
    const steps = autopilotStore.listSteps(run.run_id)
    const stepOf = (chapterId, name) => steps.find((s) => s.chapter_id === Number(chapterId) && s.step === name) || null
    const chapters = []
    for (const planned of run.plan?.chapters || []) {
      const row = db.prepare('SELECT id, title, content, volume_id, target_words FROM chapters WHERE id = ? AND work_id = ?').get(Number(planned.chapter_id), run.work_id)
      if (!row) {
        chapters.push({
          chapter_id: Number(planned.chapter_id), title: planned.title, index: planned.index,
          status: 'MISSING', message: '章节已不存在于作品库', content: '', chars: 0,
          auto_fix: null, quality_exception: '', style_exception_codes: [], review_findings: [],
        })
        continue
      }
      const commit = stepOf(row.id, 'COMMIT')
      const repair = stepOf(row.id, 'BOOK_AUDIT_REPAIR')
      const repairDone = repair && repair.status === 'DONE' ? repair : null
      const prose = stepOf(row.id, 'PROSE_GENERATION')
      const quality = stepOf(row.id, 'QUALITY_CHECK')
      const status = commit?.status === 'DONE' ? 'COMMITTED' : commit?.status === 'SKIPPED' ? 'SKIPPED' : (prose?.status === 'DONE' ? 'DRAFT_ONLY' : 'PENDING')
      const text = status === 'COMMITTED' ? deps.plainText(row.content) : ''
      // 自动修复结论只认已提交章节的 COMMIT 明细；旧运行（无这些字段）与非提交章节一律给默认值，
      // 界面才能用同一组空值区分"旧运行兼容"与"新运行确实自动修复过"。
      const commitDetail = status === 'COMMITTED' ? (commit?.detail || {}) : {}
      const rawAutoFix = commitDetail.auto_fix
      const autoFix = rawAutoFix && typeof rawAutoFix === 'object' && !Array.isArray(rawAutoFix) ? rawAutoFix : null
      const qualityException = String(commitDetail.quality_exception || '')
      const styleExceptionCodes = Array.isArray(commitDetail.style_exception_codes)
        ? commitDetail.style_exception_codes.map((code) => String(code))
        : []
      // 逐章复审意见（AI_REVIEW 步骤）：完成页展示遗留 minor 列表，不再只藏在步骤明细里。
      // 只透出短字段（引文/问题/影响/严重度/是否核验/是否升级），不含 prompt 或整章正文。
      const review = stepOf(row.id, 'AI_REVIEW')
      const reviewFindings = review && review.status === 'DONE' && review.detail && Array.isArray(review.detail.findings)
        ? review.detail.findings.map((f) => ({
          quote: String(f?.quote || '').slice(0, 120),
          issue: String(f?.issue || '').slice(0, 300),
          impact: String(f?.impact || '').slice(0, 300),
          severity: ['minor', 'major'].includes(String(f?.severity)) ? String(f.severity) : 'minor',
          verified: f?.verified !== false,
          fact_conflict_promoted: f?.fact_conflict_promoted === true,
          rule_id: String(f?.rule_id || ''),
          span: f?.span && Number.isFinite(Number(f.span.start)) && Number.isFinite(Number(f.span.end))
            ? { start: Number(f.span.start), end: Number(f.span.end) } : null,
        }))
        : []
      chapters.push({
        chapter_id: Number(row.id), title: row.title, index: planned.index,
        volume_id: row.volume_id === null ? null : Number(row.volume_id),
        status,
        is_formal: status === 'COMMITTED',
        content: text,
        chars: status === 'COMMITTED' ? charCount(text) : 0,
        draft_chars: status === 'DRAFT_ONLY' ? Number(prose?.detail?.chars) || 0 : 0,
        // 授权回执链：有成功的 BOOK_AUDIT_REPAIR 回执时，当前正文哈希以最新修订回执为准。
        sha256: status === 'COMMITTED'
          ? String(
            (repairDone ? (repairDone.detail?.receipt?.stored_sha256 || repairDone.detail?.stored_sha256 || '') : '')
            || commit?.detail?.stored_sha256 || commit?.output_hash || '',
          )
          : '',
        quality_ok: quality ? quality.status === 'DONE' : null,
        issues: quality?.detail?.issues || [],
        auto_fix: autoFix,
        quality_exception: qualityException,
        style_exception_codes: styleExceptionCodes,
        review_findings: reviewFindings,
        message: status === 'SKIPPED' ? '按授权跳过（已有正文）' : status === 'DRAFT_ONLY' ? '已有候选草稿但未提交：不计入正式交付' : '',
      })
    }
    const volumes = db.prepare('SELECT id, title, position FROM volumes WHERE work_id = ? ORDER BY position ASC').all(run.work_id).map((v) => ({
      volume_id: Number(v.id), title: v.title, chapters: chapters.filter((c) => c.volume_id === Number(v.id)).map((c) => c.chapter_id),
    }))
    const committedChars = chapters.filter((c) => c.is_formal).reduce((n, c) => n + c.chars, 0)
    return {
      ok: true, run_id: run.run_id, work_id: run.work_id, status: run.status,
      title: db.prepare('SELECT title FROM works WHERE id = ?').get(run.work_id)?.title || '',
      chapters, volumes,
      summary: {
        chapters_total: chapters.length,
        committed: chapters.filter((c) => c.is_formal).length,
        draft_only: chapters.filter((c) => c.status === 'DRAFT_ONLY').length,
        skipped: chapters.filter((c) => c.status === 'SKIPPED').length,
        pending: chapters.filter((c) => c.status === 'PENDING').length,
        chars: committedChars,
      },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容；DRAFT_ONLY 只是候选草稿。',
    }
  }

  async function exportRun(req, res, run) {
    const body = await readBody(req)
    // 失败门禁留痕：事件类型 export_blocked + 决策账本记同一错误码；只写 code/计数/必要 id，
    // 绝不写入密钥、命中示例正文或整章文本（detail 里的响应字段可能含样本，不能整包落库）。
    // 写留痕失败不得掩盖原始拒绝结论，但会记日志。确认/格式白名单这类请求形状错误不留痕。
    const rejectExport = (status, message, extra = null) => {
      const code = String(extra?.code || 'EXPORT_BLOCKED')
      if (status === 409 || code === 'EXPORT_OVERRIDE_INVALID') {
        const safe = buildExportBlockedSummary({ code, detail: extra?.detail })
        try {
          autopilotStore.appendEvent(run.run_id, {
            type: 'export_blocked', status: run.status, stage: run.stage || 'EXPORT',
            payload: { message, blocking_reason: code, ...safe },
          })
        } catch (e) {
          logger('warn', 'ocb_export_blocked_event_failed', `导出被拒事件写入失败：${e?.message || e}`, { run_id: run.run_id, code })
        }
        try {
          const evidenceRefs = [`run:${run.run_id}`, `code:${code}`]
          for (const [key, value] of Object.entries(safe)) {
            if (key === 'code' || value === null || typeof value === 'object') continue
            evidenceRefs.push(`${key}:${value}`)
          }
          autopilotStore.addDecision({
            runId: run.run_id, decision: code, reason: message,
            automationScope: 'export_gate', evidenceRefs,
          })
        } catch (e) {
          logger('warn', 'ocb_export_blocked_decision_failed', `导出被拒决策写入失败：${e?.message || e}`, { run_id: run.run_id, code })
        }
      }
      return sendError(res, status, message, extra || undefined)
    }
    if (body?.confirmed !== true) return sendError(res, 400, '导出需要作者在完成页显式选择（confirmed=true）', { code: 'EXPORT_CONFIRM_REQUIRED' })
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return rejectExport(409, `只有 EXPORT_READY 可以导出（当前 ${run.status}）`, { code: 'NOT_EXPORT_READY' })
    }
    // 重新审读期间旧 BOOK_AUDIT 已归档、新步骤处于 RUNNING；若不在这里拦截，视图会临时落到
    // failed/skipped，导出就会绕过原本的 stale 门禁。进行中一律拒绝，且不生成导出清单。
    if (typeof autopilotEngine.reauditInProgress === 'function' && autopilotEngine.reauditInProgress(run.run_id)) {
      return rejectExport(409, '导出被拒绝：整书重新审读正在进行中，完成后才能导出', {
        code: 'EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS',
        detail: { status: 'reaudit_in_progress', audit_in_progress: true },
      })
    }
    const preview = previewOf(run)
    const committed = preview.chapters.filter((c) => c.is_formal)
    if (committed.length === 0) return rejectExport(409, '没有已提交章节：拒绝生成空文件', { code: 'NO_COMMITTED_CHAPTERS' })
    // 交付前门禁：逐章 hash 校验（正文被改过就拒绝）。
    // 授权回执链（P1-2）：每章按时间取最新授权回执——有 BOOK_AUDIT_REPAIR DONE 步骤就用它的
    // stored_sha256，否则退回 COMMIT 的 stored_sha256；旧 run 无新回执行为不变。
    const steps = autopilotStore.listSteps(run.run_id)
    const tampered = []
    for (const chapter of committed) {
      const commit = steps.find((s) => s.chapter_id === chapter.chapter_id && s.step === 'COMMIT' && s.status === 'DONE')
      const repair = [...steps]
        .filter((s) => s.chapter_id === chapter.chapter_id && s.step === 'BOOK_AUDIT_REPAIR' && s.status === 'DONE')
        .sort((a, b) => String(b.finished_at || b.started_at || '').localeCompare(String(a.finished_at || a.started_at || '')))[0] || null
      const expected = repair
        ? String(repair?.detail?.receipt?.stored_sha256 || repair?.detail?.stored_sha256 || '')
        : String(commit?.detail?.stored_sha256 || '')
      if (!expected) { tampered.push({ chapter_id: chapter.chapter_id, reason: 'NO_STORED_HASH' }); continue }
      const current = createHash('sha256').update(String(deps.rawContent ? deps.rawContent(chapter.chapter_id) : '')).digest('hex')
      if (current !== expected) tampered.push({ chapter_id: chapter.chapter_id, reason: 'CONTENT_CHANGED_AFTER_COMMIT' })
    }
    if (tampered.length) {
      return rejectExport(409, '导出被拒绝：章节正文在提交后被修改，hash 与账本不一致', { code: 'EXPORT_HASH_MISMATCH', detail: { tampered } })
    }
    const joined = committed.map((c) => `# ${c.title}\n\n${c.content}`).join('\n\n')
    const secrets = deps.scanSecrets ? deps.scanSecrets(joined) : []
    if (secrets.length) {
      return rejectExport(409, `导出被拒绝：疑似密钥/凭证 ${secrets.length} 处`, { code: 'EXPORT_SECRET_FOUND', detail: { hits: secrets.slice(0, 5) } })
    }
    // 导出前重跑红线（提交时的结论可能已被后续编辑影响；导出物必须是最后一道检查的产物）。
    // 逐章扫描后汇总（C1）：不扫整书拼接文本，避免 format:em-dash-overuse 这类「全文 ≥3 才返回」
    // 的规则把逐章 1–2 次的命中放大成整书命中；判定口径与章节提交门一致：仅 legacy ≥3 阻断。
    const chapterRedlineHits = []
    let redlineChaptersScanned = 0
    if (deps.scanRedlines) {
      for (const chapter of committed) {
        const chapterText = `# ${chapter.title}\n\n${chapter.content}`
        const raw = await deps.scanRedlines({ run, chapterId: chapter.chapter_id, text: chapterText })
        redlineChaptersScanned += 1
        const hits = Array.isArray(raw?.hits) ? raw.hits : []
        if (hits.length) {
          for (const hit of hits) chapterRedlineHits.push(hit)
        } else if (Number(raw?.total) > 0) {
          // 兼容只回 total 不回 hits 的旧/外部 deps：无法分级时按 legacy 计（fail-closed，不让它静默放行）。
          chapterRedlineHits.push({ kind: 'unknown', pattern: 'unknown', count: Number(raw.total), sourced: false })
        }
      }
    }
    const redlineSummary = summarizeRedlineHits(chapterRedlineHits)
    const redlineGate = evaluateExportRedlineGate(redlineSummary)
    const overrideInput = parseRedlineOverride(body)
    let redlineOverride = null
    if (redlineGate.blocked) {
      if (overrideInput.present) {
        if (!overrideInput.valid) {
          // 走的是正式 override 通道但二次确认/理由不合法：400 拒绝并留痕，绝不降级为放行。
          return rejectExport(400, `强制导出请求无效：${overrideInput.message}`, {
            code: 'EXPORT_OVERRIDE_INVALID',
            detail: { reason_code: overrideInput.code },
          })
        }
        redlineOverride = {
          confirmed: true,
          reason: overrideInput.reason,
          at: nowIso(),
          total: redlineSummary.total,
          legacy_total: redlineSummary.legacyTotal,
          sourced_total: redlineSummary.sourcedTotal,
          threshold: redlineGate.threshold,
          hits: redlineSummary.hits,
          hits_total: redlineSummary.hitsTotal,
          hits_truncated: redlineSummary.hitsTruncated,
        }
      } else {
        return rejectExport(409, `导出被拒绝：legacy 红线命中 ${redlineSummary.legacyTotal} 处（阈值 ≥${redlineGate.threshold}）${redlineSummary.sourcedTotal > 0 ? `；sourced 红线 ${redlineSummary.sourcedTotal} 处仅提示` : ''}`, {
          code: 'EXPORT_REDLINE_BLOCKED', detail: redlineGate.detail,
        })
      }
    }
    // 连续性门禁：汇总各章最后一次连续性检查的硬冲突。
    const continuityBlocks = []
    for (const chapter of committed) {
      const rows = steps.filter((s) => s.chapter_id === chapter.chapter_id && s.step === 'CONTINUITY_CHECK')
      const last = rows[rows.length - 1]
      const critical = (last?.detail?.findings || []).filter((f) => f.severity === 'critical')
      if (critical.length) continuityBlocks.push({ chapter_id: chapter.chapter_id, critical })
    }
    if (continuityBlocks.length) {
      return rejectExport(409, '导出被拒绝：存在未解决的连续性硬冲突', { code: 'EXPORT_CONTINUITY_BLOCKED', detail: { chapters: continuityBlocks } })
    }
    // ── 整书一致性审读门禁（任务书 §C/F）：在现有检查（hash/密钥/红线/连续性）之后、开始导出前 ──
    // · stale（审读完成后正文/章节集合变了）→ 409 EXPORT_BOOK_AUDIT_STALE；
    // · done 且有未确认阻断项（confirmed && blocker|major && !acknowledged）→ 409 EXPORT_AUTHOR_DECISION_REQUIRED，
    //   detail 仅含 id/摘要/证据/计数，不放整章正文或密钥；
    // · failed/skipped/not_requested 不阻断，但如实写进 gates.book_audit（绝不显示为通过）。
    const auditDecisions = autopilotStore.listDecisions(run.run_id)
    const bookAudit = bookAuditView(run, steps, auditDecisions)
    if (bookAudit.status === 'stale') {
      return rejectExport(409, '导出被拒绝：整书审读已过期（审读完成后正文有改动，内容哈希不符）', {
        code: 'EXPORT_BOOK_AUDIT_STALE',
        detail: {
          status: bookAudit.status, audit_hash: bookAudit.audit_hash,
          content_hash: bookAudit.content_hash, counts: bookAudit.counts,
        },
      })
    }
    if (bookAudit.status === 'done') {
      // 作者已处理 = legacy ack（已知并保留）/ keep / author_decision（选定方案）；defer 不算解除；
      // fix 只是修复意向：必须有该 finding 实际应用的 BOOK_AUDIT_REPAIR 成功回执（repair_applied），
      // 未应用/应用失败的 fix 仍算阻断项（不过一旦应用成功正文 hash 变化，审读先变 stale 被挡）。
      const pending = bookAudit.findings.filter((f) => f.blocking && !bookAuditDecisionSatisfied(f.decision, f.acknowledged, f.repair_applied))
      if (pending.length) {
        return rejectExport(409, `导出被拒绝：整书审读还有 ${pending.length} 条阻断项待作者确认（作者已知并保留或已记录决定：选方案 / 局部修订；仅记录 fix 而未应用修订不解除阻断）`, {
          code: 'EXPORT_AUTHOR_DECISION_REQUIRED',
          detail: {
            counts: bookAudit.counts,
            findings: pending.map((f) => ({
              id: f.id, severity: f.severity, summary: f.summary, why: f.why,
              evidence: f.evidence.map((ev) => ({
                chapter_id: ev.chapter_id, chapter_index: ev.chapter_index,
                chapter_title: ev.chapter_title, quote: ev.quote,
              })),
            })),
          },
        })
      }
    }
    const bookAuditGate = {
      status: bookAudit.status,
      model_verdict: bookAudit.model_verdict || '',
      issue_without_findings: bookAudit.issue_without_findings === true,
      audit_hash: bookAudit.audit_hash,
      content_hash: bookAudit.content_hash,
      counts: bookAudit.counts,
      truncated: bookAudit.truncated === true,
      truncated_count: Number(bookAudit.truncated_count) || 0,
      dropped_count: Number(bookAudit.dropped_count) || 0,
      dropped_evidence_count: Number(bookAudit.dropped_evidence_count) || 0,
      acknowledged: bookAudit.findings
        .filter((f) => f.acknowledged === true)
        .map((f) => ({ finding_id: f.id, note: f.ack_note })),
      decisions: bookAudit.findings
        .filter((f) => f.decision && typeof f.decision === 'object')
        .map((f) => ({
          finding_id: f.id, decision: String(f.decision.decision || ''),
          ...(f.decision.option_id ? { option_id: String(f.decision.option_id) } : {}),
          note: String(f.decision.note || ''),
        })),
    }
    // P1-1 / P0-1 一致性摘要写进导出清单 gates（不阻断；不含正文/密钥；无数据时不写字段，旧 run 形状不变）。
    const auditStepsForSummary = steps
    const storyStateSummary = storyStateSummaryOf(run, auditStepsForSummary, auditDecisions)
    const factLedgerSummary = factLedgerSummaryOf(run, auditStepsForSummary, auditDecisions)
    const formats = Array.isArray(body?.formats) && body.formats.length
      ? [...new Set(body.formats.map((format) => String(format).trim()).filter(Boolean))]
      : ['md', 'txt', 'docx', 'epub', 'pdf']
    const allowed = new Set(['md', 'txt', 'docx', 'epub', 'pdf'])
    const bad = formats.filter((f) => !allowed.has(f))
    if (bad.length) return sendError(res, 400, `不支持的导出格式：${bad.join('、')}`, { code: 'UNSUPPORTED_FORMAT' })

    // 显式可审计 override：只有真正越过 legacy≥3 红线门禁、且后续全部门禁都通过时才落决策与事件
    // （被连续性/审读/hash/密钥拦下时 override 不算生效，不得留下“已覆盖”的假审计）。
    if (redlineOverride) {
      autopilotStore.addDecision({
        runId: run.run_id,
        decision: REDLINE_OVERRIDDEN_DECISION,
        reason: redlineOverride.reason,
        automationScope: 'author_explicit_override',
        evidenceRefs: [
          `run:${run.run_id}`,
          `legacy_total:${redlineSummary.legacyTotal}`,
          `sourced_total:${redlineSummary.sourcedTotal}`,
          `redline_total:${redlineSummary.total}`,
          'override_confirmed:true',
        ],
      })
    }
    const redlineGates = buildExportRedlineGates(redlineSummary, {
      chapters: redlineChaptersScanned,
      overrideGate: redlineOverride,
    })
    const reExport = run.status === 'COMPLETED'
    if (!reExport) {
      autopilotStore.transition(run.run_id, 'EXPORTING', { stage: 'EXPORTING', current_step: '生成导出产物' })
    }
    autopilotStore.appendEvent(run.run_id, {
      type: 'export_started', status: reExport ? 'COMPLETED' : 'EXPORTING', stage: 'EXPORTING',
      payload: {
        message: `开始导出：${formats.join(' / ')}`,
        ...(redlineOverride ? {
          redline_override: {
            reason: redlineOverride.reason,
            legacy_total: redlineOverride.legacy_total,
            sourced_total: redlineOverride.sourced_total,
            redline_total: redlineOverride.total,
          },
        } : {}),
      },
    })
    let result
    try {
      result = await deps.exportBook({
        run, title: preview.title, chapters: committed.map((c) => ({ id: c.chapter_id, title: c.title, text: c.content })),
        formats,
        gates: {
          // 红线留痕（逐章扫描汇总）：total / legacy_total / sourced_total 与限量 hits 摘要；
          // 只有 legacy≥3 才阻断，sourced 仅提示。override 生效时额外写 redline_override 摘要与理由。
          ...redlineGates,
          secrets: secrets.length,
          continuity_blocked: false,
          chapter_hashes_verified: committed.length,
          // 整书审读门禁留痕：状态/哈希/计数/已确认 id+理由/作者决定/截断与诚实告警（冷字段，不写整章正文或密钥）。
          book_audit: bookAuditGate,
          // P1-1 / P0-1 一致性摘要：只如实记录，不阻断导出、不含正文/密钥（无数据时不写字段，旧 run 形状不变）。
          ...(storyStateSummary ? { story_state: storyStateSummary } : {}),
          ...(factLedgerSummary ? { fact_ledger: factLedgerSummary } : {}),
        },
      })
    } catch (e) {
      try {
        autopilotStore.transition(run.run_id, 'BLOCKED', { failure_code: 'EXPORT_FAILED', failure_message: String(e?.message || e) })
      } catch { /* 已是终态时只留事件 */ }
      autopilotStore.appendEvent(run.run_id, { type: 'blocked', status: 'BLOCKED', stage: 'EXPORTING', payload: { message: `导出失败：${e?.message || e}`, blocking_reason: 'EXPORT_FAILED' } })
      return sendError(res, 500, `导出失败：${e?.message || e}`, { code: 'EXPORT_FAILED' })
    }
    const invalidFormats = (result.formats || []).filter((record) => record && record.format_ok !== true)
    if (invalidFormats.length) {
      try {
        if (!reExport) autopilotStore.transition(run.run_id, 'BLOCKED', {
          failure_code: 'EXPORT_INVALID_FORMAT', failure_message: '导出产物结构校验未通过',
        })
      } catch { /* 终态重导出失败不改变既有终态 */ }
      autopilotStore.appendEvent(run.run_id, {
        type: 'blocked', status: reExport ? run.status : 'BLOCKED', stage: 'EXPORTING',
        payload: { message: '导出失败：产物结构校验未通过', blocking_reason: 'EXPORT_INVALID_FORMAT', formats: invalidFormats.map((r) => r.format) },
      })
      return sendError(res, 502, '导出失败：至少一个产物结构校验未通过', {
        code: 'EXPORT_INVALID_FORMAT', detail: { formats: invalidFormats.map((r) => r.format) },
      })
    }
    // 部分重导出时 result.formats 可能含从旧清单合并保留的格式记录；导出记录只追加本次实际产出的格式。
    const producedFormats = Array.isArray(result.produced_formats) ? new Set(result.produced_formats) : null
    for (const record of result.formats || []) {
      if (producedFormats && !producedFormats.has(record.format)) continue
      autopilotStore.addExport({ run_id: run.run_id, ...record })
    }
    // 一个格式都没产出 = 没有交付物：不能把 COMPLETED 写出去。
    if (!Array.isArray(result.formats) || result.formats.length === 0) {
      try {
        autopilotStore.transition(run.run_id, 'BLOCKED', {
          failure_code: 'EXPORT_EMPTY', failure_message: '没有任何格式成功产出（PDF 不支持且其余格式失败）',
        })
      } catch { /* 已是终态时只留事件 */ }
      autopilotStore.appendEvent(run.run_id, {
        type: 'blocked', status: 'BLOCKED', stage: 'EXPORTING',
        payload: { message: '导出失败：没有任何格式成功产出', blocking_reason: 'EXPORT_EMPTY' },
      })
      return sendError(res, 502, '导出失败：没有任何格式成功产出（不写 COMPLETED、不产生空交付物）', {
        code: 'EXPORT_EMPTY', unsupported: result.unsupported || [],
      })
    }
    const updated = reExport
      ? autopilotStore.getRun(run.run_id)
      : autopilotStore.transition(run.run_id, 'COMPLETED', {
        stage: 'COMPLETED', current_step: '导出完成', finished_at: nowIso(),
      })
    autopilotStore.appendEvent(run.run_id, {
      type: 'completed', status: 'COMPLETED', stage: 'COMPLETED',
      payload: {
        message: `导出完成：${(result.formats || []).map((f) => f.format || f.kind).join(' / ')}`,
        unsupported: result.unsupported || [],
        deliverable_hash: result.deliverable_hash || null,
      },
    })
    return sendJSON(res, 200, {
      ok: true, run: updated, formats: result.formats || [], unsupported: result.unsupported || [],
      manifest_path: result.manifest_path || null, deliverable_hash: result.deliverable_hash || null,
      candidate_sha256: result.candidate_sha256 || null,
      batch_formats: Array.isArray(result.batch_formats) ? result.batch_formats : formats.slice(),
      produced_formats: Array.isArray(result.produced_formats) ? result.produced_formats : (result.formats || []).map((f) => f.format),
      merged_previous_formats: Array.isArray(result.merged_previous_formats) ? result.merged_previous_formats : [],
      ...(redlineOverride ? { redline_override: redlineOverride } : {}),
    })
  }

  // ── SSE ─────────────────────────────────────────────────────────────────
  async function streamEvents(req, res, run, query) {
    const headerLast = String(req.headers['last-event-id'] || '')
    const lastSeq = Number(headerLast || query?.last_event_id || 0) || 0
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    let cursor = lastSeq
    let closed = false
    const write = (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return
      try { res.write(chunk) } catch { closed = true }
    }
    const flush = () => {
      const events = autopilotStore.listEvents(run.run_id, { sinceSeq: cursor + 1, limit: 500 })
      for (const ev of events) {
        cursor = ev.seq
        // created_at 必须用库里的服务端时间：旧帧只有 payload（没有 created_at），前端只好用
        // 浏览器收到批次的时刻补时间，一次 1 秒的 flush 里几十条事件全挤在同一毫秒，
        // 事件日志看起来像同一时刻刷了几十行。
        write(`id: ${ev.seq}\ndata: ${JSON.stringify({ type: ev.type, ...ev.payload, created_at: ev.created_at })}\n\n`)
      }
      return events.length
    }
    write('retry: 3000\n\n')
    flush()
    const timer = setInterval(() => {
      if (closed) return
      flush()
      const fresh = autopilotStore.getRun(run.run_id)
      if (fresh && terminal(fresh.status)) {
        // 终态：补发完最后一批事件后主动收尾，让浏览器不再重连。
        const remaining = autopilotStore.listEvents(run.run_id, { sinceSeq: cursor + 1, limit: 500 })
        if (remaining.length === 0) {
          write(`event: end\ndata: ${JSON.stringify({ status: fresh.status, run_id: fresh.run_id })}\n\n`)
          cleanup()
        }
      }
    }, 1000)
    const heartbeat = setInterval(() => write(': ping\n\n'), 15000)
    if (typeof timer.unref === 'function') timer.unref()
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
    function cleanup() {
      if (closed) return
      closed = true
      clearInterval(timer)
      clearInterval(heartbeat)
      try { res.end() } catch { /* 已断开 */ }
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    return true
  }

  return {
    handle,
    recover: () => autopilotEngine.recover(),
    startRun: (runId) => autopilotEngine.start(runId),
    waitRun: (runId) => autopilotEngine.wait(runId),
    engine: autopilotEngine,
    store: autopilotStore,
    // 供测试/诊断直接调用（不经过 HTTP）
    _internal: { resolveChannel, estimateForSession, previewOf, usageDetail, workCounts, bookAuditView, bookAuditChaptersOf },
  }
}

/**
 * 自动修复记录（runDetail.auto_fix_log）纳入的决策码前缀。
 *
 * 只收"修复/纠正/例外提交"这几类结构化决策：它们能回答"自动修复做了什么、结果如何"，
 * 而 CHAPTER_COMMIT_AUTO / PROPOSAL_PENDING_AUTHOR 等常规决策已经由 decisions 全量提供给审计。
 * COMMIT_WITH_STYLE_EXCEPTION 没有下划线后缀，是既有稳定决策码，保持逐字匹配。
 */
const AUTO_FIX_LOG_PREFIXES = [
  'QUALITY_ADVISORY_REPAIR_',
  'QUALITY_REPAIR_',
  'DSH_REPAIR_',
  'STATE_PROPOSAL_CORRECTION_',
  // 顶层未声明元数据字段被剥离也要进「自动修复记录」：它不是静默丢弃，作者应能在运行页看到。
  'STATE_PROPOSAL_UNDECLARED_FIELDS_',
  // 事件 kind 归一为 event 同样不是静默修改：作者应能在「自动修复记录」看到。
  'STATE_PROPOSAL_KIND_',
  'COMMIT_WITH_STYLE_EXCEPTION',
]
const AUTO_FIX_LOG_LIMIT = 100

/**
 * 把决策行压成结构化摘要：只保留决策码/章/原因/时间。
 * 不复制 evidence_refs/input_hash/output_hash，更不复制 prompt、正文或密钥——
 * 这些摘要会随 GET /runs/:id 发给界面，必须按白名单字段构造。
 * 超过上限时取**最近** 100 条（按原时间顺序返回），界面看的是最近发生了什么。
 */
function buildAutoFixLog(decisions) {
  const log = []
  for (const d of Array.isArray(decisions) ? decisions : []) {
    const decision = String(d?.decision || '')
    if (!AUTO_FIX_LOG_PREFIXES.some((prefix) => decision.startsWith(prefix))) continue
    const chapterId = d?.chapter_id === null || d?.chapter_id === undefined || d?.chapter_id === ''
      ? null
      : Number(d.chapter_id) || 0
    log.push({
      decision,
      chapter_id: chapterId,
      reason: String(d?.reason || ''),
      created_at: String(d?.created_at || ''),
    })
  }
  return log.slice(-AUTO_FIX_LOG_LIMIT)
}

function charCount(text) {
  return String(text || '').replace(/\s+/g, '').length
}

export { safeConfig, workCounts }
