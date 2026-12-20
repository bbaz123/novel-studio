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
import { AutopilotEngine } from './engine.mjs'
import { runPreflight, preflightDigest } from './preflight.mjs'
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
import { formatCny } from './pricing.mjs'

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
        actual_cost_cny: preRun.unknown_cost_calls > 0 ? null : formatCny(preRun.actual_cost_micros),
        unknown_cost_calls: preRun.unknown_cost_calls,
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

  function chaptersForEstimate(session) {
    const data = session.data || {}
    if (session.mode === 'new') {
      const count = Math.max(1, Math.min(500, Number(data.basis?.total_chapters) || Number(data.name?.total_chapters) || 12))
      const auto = data.automation || {}
      return { chapters: count, words: Number(auto.words_hint) || Math.round(((Number(data.basis?.words_min) || 1800) + (Number(data.basis?.words_max) || 2600)) / 2) || 2000 }
    }
    if (!session.work_id) return { chapters: 0, words: 2000 }
    const rows = db.prepare('SELECT id, title, content, target_words FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(session.work_id)
    const auto = data.automation || {}
    const selected = selectExistingChapters({
      chapters: rows.map((r, i) => ({ chapter_id: Number(r.id), title: r.title, index: i + 1, target_words: Number(r.target_words) || 0, content: r.content })),
      automation: auto,
      contentOf: (c) => String(c.content || '').trim() !== '',
    })
    const runnable = selected.filter((c) => !c.skip)
    const work = db.prepare('SELECT default_chapter_words FROM works WHERE id = ?').get(session.work_id)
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
    const goals = new Map()
    let chapters = []
    try {
      chapters = db.prepare('SELECT id, detail_json FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(session.work_id)
    } catch { return goals }
    const contracts = new Map()
    try {
      const rows = db.prepare(`
        SELECT c.chapter_id, c.contract_json FROM chapter_contracts c
        JOIN chapters ch ON ch.id = c.chapter_id
        WHERE ch.work_id = ?
          AND c.version = (SELECT MAX(x.version) FROM chapter_contracts x WHERE x.chapter_id = c.chapter_id)
      `).all(session.work_id)
      for (const r of rows) {
        let goal = ''
        try { goal = String(JSON.parse(r.contract_json || '{}')?.chapter_goal || '').trim() } catch { goal = '' }
        if (goal) contracts.set(Number(r.chapter_id), goal)
      }
    } catch { /* 旧库没有章节契约表：按无契约处理 */ }
    chapters.forEach((row, i) => {
      let goal = ''
      try { goal = String(JSON.parse(row.detail_json || '{}')?.goal || '').trim() } catch { goal = '' }
      if (!goal) goal = contracts.get(Number(row.id)) || ''
      if (goal) goals.set(i + 1, goal)
    })
    return goals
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
        actual_cost_cny: preRun.unknown_cost_calls > 0 ? null : formatCny(preRun.actual_cost_micros),
        unknown_cost_calls: preRun.unknown_cost_calls,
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
    if (!['work-options', 'wizard', 'runs', 'pricing'].includes(head)) return false
    try {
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
        NEEDS_CONFIG: 409, HARNESS_UNAVAILABLE: 409, PRICE_UNKNOWN_ACK_REQUIRED: 409,
        CONSENT_HASH_REQUIRED: 409, CONSENT_HASH_MISMATCH: 409, PREFLIGHT_BLOCKED: 409, PREFLIGHT_REQUIRED: 409, WARNINGS_NOT_ACCEPTED: 409,
        NO_RUNNABLE_CHAPTERS: 409, WIZARD_ALREADY_CONFIRMED: 409, WORK_NOT_CREATED: 409,
        IDEMPOTENCY_KEY_REQUIRED: 400, WORK_ID_REQUIRED: 400, INVALID_STEP: 400,
        UNKNOWN_STEP: 400, UNKNOWN_WIZARD_ACTION: 400, UNKNOWN_RUN_ACTION: 400,
        CONFIRM_REQUIRED: 400, TITLE_REQUIRED: 400, CANDIDATE_CONFIRM_REQUIRED: 400,
        NO_CANDIDATES: 400, UNSIGNED_BODY: 400,
        SUGGEST_LIMIT_REACHED: 429, CANDIDATES_TOO_LARGE: 413,
        SUGGEST_UNPARSABLE: 502, SUGGEST_CALL_FAILED: 502,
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
      version: body.version, effective_at: body.effective_at, currency: body.currency || 'CNY',
      unit: 'micros_per_million_tokens', source: body.source || 'author', note: body.note || '',
      models: body.models || {},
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
    const preflight = runPreflight({
      db, workId: session.work_id,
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
    if (session.status === 'CONSUMED' || session.status === 'PLAN_READY') {
      const existing = autopilotStore.listRuns({}).find((r) => r.wizard_id === session.wizard_id)
      if (existing) return sendJSON(res, 200, { ok: true, run: existing, reused: true })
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

    // 1) 先确定目标章节与作品（新建作品在这里落库）。
    let workId = session.work_id
    let chapters = []
    let created = null
    if (session.mode === 'new') {
      created = withTx(() => provisionNewWork({ db, data }))
      workId = created.work_id
      chapters = created.chapter_ids.map((id, i) => ({ chapter_id: id, title: db.prepare('SELECT title FROM chapters WHERE id = ?').get(id)?.title || '', index: i + 1, target_words: 0, skip: false }))
      const wordsAvg = Math.round(((Number(data.basis.words_min) || 1800) + (Number(data.basis.words_max) || 2600)) / 2)
      chapters = chapters.map((c) => ({ ...c, target_words: wordsAvg }))
      // 新作品要进 OpenViking 索引，否则后续语义召回层永远是空的；
      // 这是宿主副作用（网络/索引），放在事务外、非阻塞、失败不阻断建书。
      try {
        if (typeof deps.afterWorkCreated === 'function') await deps.afterWorkCreated(workId)
      } catch (e) {
        logger('warn', 'ocb_after_work_created_failed', `新作品后处理失败（不阻断）：${e?.message || e}`, { work_id: workId })
      }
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
      const rows = db.prepare('SELECT id, title, content, target_words FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId)
      chapters = selectExistingChapters({
        chapters: rows.map((r, i) => ({ chapter_id: Number(r.id), title: r.title, index: i + 1, target_words: Number(r.target_words) || 0, content: r.content })),
        automation: data.automation,
        contentOf: (c) => String(c.content || '').trim() !== '',
      })
      if (chapters.filter((c) => !c.skip).length === 0) {
        return sendError(res, 409, '按当前授权没有可运行的章节（全部被跳过）：请调整"跳过已有正文/章节范围"', { code: 'NO_RUNNABLE_CHAPTERS', detail: { chapters } })
      }
    }

    // 章 → 剧情线：计划章条里可能只有 plotline_title（向导里的剧情线没有 DB id），
    // 这里用**刚建好/已有的** plotlines 把标题解析成真 id —— P3.4 的大纲层按章收窄要的是真 id。
    const plotlineIdByTitle = new Map(
      (workId ? db.prepare('SELECT id, title FROM plotlines WHERE work_id = ?').all(workId) : [])
        .map((r) => [String(r.title || '').trim(), Number(r.id)])
    )
    const dbGoals = existingDbChapterGoals(session)
    const planChapters = (data.plot?.chapters || []).map((c) => {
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
      if (session.mode === 'existing' && index > 0 && !String(next.goal || '').trim()) {
        const dbGoal = dbGoals.get(index)
        if (dbGoal) next.goal = dbGoal
      }
      return next
    })
    if (session.mode === 'existing' && dbGoals.size) {
      const seen = new Set(planChapters.map((c) => Number(c.index) || 0))
      for (const [index, goal] of dbGoals) {
        if (!seen.has(index)) planChapters.push({ index, goal })
      }
    }
    // 只喂给 buildRunPlan 的副本：向导会话数据保持作者看到的原样（解析出来的 id 是运行期事实）。
    const planData = { ...data, plot: { ...(data.plot || {}), chapters: planChapters } }

    // 2) 用真实 work_id 重建最终授权（预览 hash 已在上面校验过一致性）。
    const finalConsent = buildConsent({
      data: { ...normalizeWizardData(session.data || {}), accepted_warning_ids: session.data?.accepted_warning_ids || [] },
      workId, mode: session.mode, channel: ch.requested, configId: ch.config_id, model: ch.model, estimate,
      acceptPlaceholderChapters: body?.accept_placeholder_chapters === true,
    })
    finalConsent.consent.accepted_at = nowIso()
    const plan = buildRunPlan({
      data: planData, mode: session.mode, workId, chapters, channel: ch.requested, configId: ch.config_id,
      model: ch.model, reasoningEffort: ch.reasoning_effort, estimate,
      preflightDigest: preflightDigest(session.preflight) || null,
    })
    const idempotencyKey = String(body?.idempotency_key || `wizard:${session.wizard_id}:${finalConsent.hash.slice(0, 12)}`)
    // 运行预算取**授权对象里的那一份**，而不是再算一次 data.automation.budget_cny：
    // 两处各算一次就会分叉（buildConsent 会按金额级确认规则兜底），
    // 于是"授权写 2 元、run 却按 50 元花"这种最坏的形态就出现了。
    const budgetMicros = Number(finalConsent.consent.budget_micros) || 0
    let result
    try {
      result = autopilotStore.createRun({
        workId, wizardId: session.wizard_id, mode: session.mode, channel: ch.channel, configId: ch.config_id,
        model: ch.model, reasoningEffort: ch.reasoning_effort, status: 'PLAN_READY',
        chaptersTotal: chapters.filter((c) => !c.skip).length,
        automationScope: 'one_run', budgetMicros, apiCallLimit: data.automation.api_call_limit,
        idempotencyKey, consent: finalConsent.consent, consentHash: finalConsent.hash, plan,
      })
    } catch (e) {
      if (e?.code === 'WORK_RUN_ACTIVE') return sendError(res, 409, e.message, { code: e.code, detail: e.detail })
      throw e
    }
    autopilotStore.updateWizard(session.wizard_id, { status: 'CONSUMED', work_id: workId, estimate: { ...estimate, consent_hash: finalConsent.hash } })
    if (result.created) {
      autopilotStore.appendEvent(result.run.run_id, {
        type: 'created', status: 'PLAN_READY', stage: 'PLAN_READY',
        payload: { message: '运行已创建（获得一次性授权）', consent_hash: finalConsent.hash, chapters_total: chapters.filter((c) => !c.skip).length },
      })
      autopilotEngine.start(result.run.run_id)
    }
    return sendJSON(res, result.created ? 201 : 200, {
      ok: true, created: result.created, run: maskRun(result.run), work_id: result.run.work_id,
      consent_hash: finalConsent.hash, provisioned: created,
    })
  }

  async function suggestCandidates(req, res, session) {
    const body = await readBody(req)
    const kind = String(body?.kind || '')
    if (!SUGGEST_KINDS.has(kind)) return sendError(res, 400, `未知候选类型：${kind}`, { code: 'UNKNOWN_CANDIDATE_KIND' })
    // 每次候选生成都是一次真实付费调用：先查历史计数，避免无限点。
    const used = Number(db.prepare("SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ?").get(`wizard:${session.wizard_id}`)?.n) || 0
    if (used >= MAX_SUGGESTS_PER_SESSION) {
      return sendError(res, 429, `本次向导已生成 ${used} 次 AI 候选（上限 ${MAX_SUGGESTS_PER_SESSION}）：请人工补齐或重新开始向导`, { code: 'SUGGEST_LIMIT_REACHED' })
    }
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
    const callId = newId('call')
    const startedAt = nowIso()
    const t0 = Date.now()
    let result
    try {
      result = await deps.callModel({
        run: { run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0, channel: ch.channel, model: ch.model, reasoning_effort: ch.reasoning_effort, consent: {}, plan: {} },
        chapterId: null, stage: 'WIZARD_SUGGEST', prompt: `${SUGGEST_PROMPTS[kind]}\n\n【作品简报】\n${brief}`,
        system: '你是小说设定编辑，只输出 JSON 数组，不要解释。', maxTokens: 2200, signal: null,
        meta: { call_id: callId, retry_index: 0 },
      })
    } catch (e) {
      return sendError(res, 502, `AI 候选生成失败：${e?.message || e}`, { code: 'SUGGEST_CALL_FAILED' })
    }
    const { normalizeUsage, computeCostMicros } = await import('./pricing.mjs')
    const usage = normalizeUsage(result?.usage)
    const priced = computeCostMicros(ch.model, usage, priceTable())
    autopilotStore.recordUsage({
      call_id: callId, run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0, chapter_id: null,
      stage: 'WIZARD_SUGGEST', channel: ch.channel, provider: ch.provider, model: ch.model,
      reasoning_effort: ch.reasoning_effort, started_at: startedAt, finished_at: nowIso(),
      duration_ms: Math.max(0, Date.now() - t0), success: true, retry_index: 0,
      ...usage, finish_reason: '',
      price_table_version: priceTable().version,
      estimated_cost_micros: priced.status === 'known' ? null : Math.max(0, Math.round(String(SUGGEST_PROMPTS[kind]).length * 1.6 * 2)),
      actual_cost_micros: priced.status === 'known' ? Number(priced.cost_micros) : null,
      error_code: priced.status === 'known' ? '' : priced.reason,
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
  async function planWizardChapters(req, res, session) {
    const body = await readBody(req)
    if (session.status === 'CONSUMED' || session.status === 'PLAN_READY') {
      return sendError(res, 409, '该向导已确认并启动运行：请新建一个向导再生成章节计划', { code: 'WIZARD_ALREADY_CONFIRMED' })
    }
    const force = body?.force === true
    const maxChapters = Number(body?.max_chapters) > 0 ? Math.min(500, Math.floor(Number(body.max_chapters))) : 500
    const data = normalizeWizardData(session.data || {})
    const counts = chaptersForEstimate(session)
    const numbers = (session.mode === 'new'
      ? Array.from({ length: Math.min(maxChapters, Math.max(0, Number(counts.chapters) || 0)) }, (_, i) => i + 1)
      : (counts.selected || []).filter((c) => !c.skip).map((c) => Number(c.index) || 0).filter((n) => n > 0))
      .slice(0, maxChapters)
    if (!numbers.length) {
      return sendError(res, 400, '没有可生成的章节：请先填总章节数/选作品，或检查"跳过已有正文"授权', { code: 'NO_PLAN_CHAPTERS' })
    }
    const existing = data.plot?.chapters || []
    const byIndex = new Map(existing.map((c) => [Number(c.index) || 0, c]))
    const rows = numbers.map((n) => ({ ...(byIndex.get(n) || {}), index: n }))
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
    const pending = allocated.blocks.filter((b) => b.chapters.some(chapterNeedsWork) || force)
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

    const { normalizeUsage, computeCostMicros } = await import('./pricing.mjs')
    const errors = []
    let calls = 0
    let costMicros = 0
    let unknownCost = 0
    let merged = existing.slice()
    for (const block of attempted) {
      const callId = newId('call')
      const startedAt = nowIso()
      const t0 = Date.now()
      let result = null
      try {
        result = await deps.callModel({
          run: {
            run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0,
            channel: ch.channel, model: ch.model, reasoning_effort: ch.reasoning_effort, consent: {}, plan: {},
          },
          chapterId: null, stage: 'WIZARD_PLAN',
          prompt: planBlockPrompt({ brief, block, lines: data.plot?.lines || [] }),
          system: '你是长篇小说的大纲编辑，只输出 JSON 数组，不要解释。',
          maxTokens: 3200, signal: null, meta: { call_id: callId, retry_index: 0 },
        })
      } catch (e) {
        errors.push({ block: `${block.from}-${block.to}`, error: String(e?.message || e) })
        continue
      }
      // 每次调用都如实记账（哪怕结果不可解析）：花掉的钱不能因为解析失败就消失。
      const usage = normalizeUsage(result?.usage)
      const priced = computeCostMicros(ch.model, usage, priceTable())
      autopilotStore.recordUsage({
        call_id: callId, run_id: `wizard:${session.wizard_id}`, work_id: session.work_id || 0, chapter_id: null,
        stage: 'WIZARD_PLAN', channel: ch.channel, provider: ch.provider, model: ch.model,
        reasoning_effort: ch.reasoning_effort, started_at: startedAt, finished_at: nowIso(),
        duration_ms: Math.max(0, Date.now() - t0), success: true, retry_index: 0,
        ...usage, finish_reason: '',
        price_table_version: priceTable().version,
        estimated_cost_micros: priced.status === 'known' ? null : Math.max(0, Math.round(String(brief).length * 1.6 * 2)),
        actual_cost_micros: priced.status === 'known' ? Number(priced.cost_micros) : null,
        error_code: priced.status === 'known' ? '' : priced.reason,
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
    const mergedData = normalizeWizardData({ ...(session.data || {}), plot: { ...(data.plot || {}), chapters: merged } })
    // 全失败：**一个字节都不写**（连 estimate 都不作废）——作者看到的应该是"这次什么都没成"，
    // 而不是一个被清空/重置过的草稿。
    if (calls === 0 || errors.length === attempted.length) {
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
    if (method !== 'POST') return sendError(res, 405, 'Method not allowed')
    if (action === 'pause') return await pauseRun(res, run)
    if (action === 'resume') return await resumeRun(res, run)
    if (action === 'cancel') return await cancelRun(res, run)
    if (action === 'retry') return await retryRun(res, run)
    if (action === 'export') return await exportRun(req, res, run)
    return sendError(res, 404, `未知运行动作：${action}`, { code: 'UNKNOWN_RUN_ACTION' })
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
    return {
      ok: true,
      run,
      work_title: workRow?.title || '',
      usage,
      events,
      latest_seq: autopilotStore.latestEventSeq(run.run_id),
      steps,
      decisions,
      // 自动修复记录：结构化摘要（不含 prompt/正文/密钥）；旧运行没有这些决策时为空数组。
      auto_fix_log: buildAutoFixLog(decisions),
      exports: autopilotStore.listExports(run.run_id),
      progress: progressOf(run, usage, steps),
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
        status: usage.unknown_cost_calls > 0 ? 'unknown' : 'known',
        unknown_reason: usage.unknown_cost_calls > 0 ? (usage.usage_missing_calls > 0 ? '部分调用 provider 未返回 usage' : '部分调用没有价格表价格') : null,
        spent_cny: formatCny(usage.spent_micros),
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
    const updated = autopilotStore.transition(run.run_id, 'RUNNING', { paused_at: null, current_step: '恢复运行' })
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
          dsh_attempted_fingerprints: [],
          dsh_applied_fingerprints: [],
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

  function usageDetail(run) {
    const summary = autopilotStore.usageSummary(run.run_id)
    const rows = autopilotStore.listUsage(run.run_id, { limit: 2000 }).map((r) => ({
      call_id: r.call_id, chapter_id: r.chapter_id, stage: r.stage, channel: r.channel,
      provider: r.provider, model: r.model, reasoning_effort: r.reasoning_effort,
      started_at: r.started_at, finished_at: r.finished_at, duration_ms: r.duration_ms,
      success: r.success, retry_index: r.retry_index,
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
          auto_fix: null, quality_exception: '', style_exception_codes: [],
        })
        continue
      }
      const commit = stepOf(row.id, 'COMMIT')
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
      chapters.push({
        chapter_id: Number(row.id), title: row.title, index: planned.index,
        volume_id: row.volume_id === null ? null : Number(row.volume_id),
        status,
        is_formal: status === 'COMMITTED',
        content: text,
        chars: status === 'COMMITTED' ? charCount(text) : 0,
        draft_chars: status === 'DRAFT_ONLY' ? Number(prose?.detail?.chars) || 0 : 0,
        sha256: commit?.status === 'DONE' ? String(commit.detail?.stored_sha256 || commit.output_hash || '') : '',
        quality_ok: quality ? quality.status === 'DONE' : null,
        issues: quality?.detail?.issues || [],
        auto_fix: autoFix,
        quality_exception: qualityException,
        style_exception_codes: styleExceptionCodes,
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
    if (body?.confirmed !== true) return sendError(res, 400, '导出需要作者在完成页显式选择（confirmed=true）', { code: 'EXPORT_CONFIRM_REQUIRED' })
    if (run.status !== 'EXPORT_READY' && run.status !== 'COMPLETED') {
      return sendError(res, 409, `只有 EXPORT_READY 可以导出（当前 ${run.status}）`, { code: 'NOT_EXPORT_READY' })
    }
    const preview = previewOf(run)
    const committed = preview.chapters.filter((c) => c.is_formal)
    if (committed.length === 0) return sendError(res, 409, '没有已提交章节：拒绝生成空文件', { code: 'NO_COMMITTED_CHAPTERS' })
    // 交付前门禁：逐章 hash 校验（正文被改过就拒绝）。
    const steps = autopilotStore.listSteps(run.run_id)
    const tampered = []
    for (const chapter of committed) {
      const commit = steps.find((s) => s.chapter_id === chapter.chapter_id && s.step === 'COMMIT' && s.status === 'DONE')
      const expected = String(commit?.detail?.stored_sha256 || '')
      if (!expected) { tampered.push({ chapter_id: chapter.chapter_id, reason: 'NO_STORED_HASH' }); continue }
      const current = createHash('sha256').update(String(deps.rawContent ? deps.rawContent(chapter.chapter_id) : '')).digest('hex')
      if (current !== expected) tampered.push({ chapter_id: chapter.chapter_id, reason: 'CONTENT_CHANGED_AFTER_COMMIT' })
    }
    if (tampered.length) {
      return sendError(res, 409, '导出被拒绝：章节正文在提交后被修改，hash 与账本不一致', { code: 'EXPORT_HASH_MISMATCH', detail: { tampered } })
    }
    const joined = committed.map((c) => `# ${c.title}\n\n${c.content}`).join('\n\n')
    const secrets = deps.scanSecrets ? deps.scanSecrets(joined) : []
    if (secrets.length) {
      return sendError(res, 409, `导出被拒绝：疑似密钥/凭证 ${secrets.length} 处`, { code: 'EXPORT_SECRET_FOUND', detail: { hits: secrets.slice(0, 5) } })
    }
    // 导出前重跑一次红线（提交时的结论可能已被后续编辑影响；导出物必须是最后一道检查的产物）。
    const redline = deps.scanRedlines ? await deps.scanRedlines({ run, text: joined }) : { enabled: false, total: 0, hits: [] }
    if (Number(redline?.total) >= 3) {
      return sendError(res, 409, `导出被拒绝：红线命中 ${redline.total} 处（阈值 ≥3）`, {
        code: 'EXPORT_REDLINE_BLOCKED', detail: { total: redline.total, hits: (redline.hits || []).slice(0, 10) },
      })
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
      return sendError(res, 409, '导出被拒绝：存在未解决的连续性硬冲突', { code: 'EXPORT_CONTINUITY_BLOCKED', detail: { chapters: continuityBlocks } })
    }
    const formats = Array.isArray(body?.formats) && body.formats.length
      ? [...new Set(body.formats.map((format) => String(format).trim()).filter(Boolean))]
      : ['md', 'txt', 'docx', 'epub', 'pdf']
    const allowed = new Set(['md', 'txt', 'docx', 'epub', 'pdf'])
    const bad = formats.filter((f) => !allowed.has(f))
    if (bad.length) return sendError(res, 400, `不支持的导出格式：${bad.join('、')}`, { code: 'UNSUPPORTED_FORMAT' })

    const reExport = run.status === 'COMPLETED'
    if (!reExport) {
      autopilotStore.transition(run.run_id, 'EXPORTING', { stage: 'EXPORTING', current_step: '生成导出产物' })
    }
    autopilotStore.appendEvent(run.run_id, { type: 'export_started', status: reExport ? 'COMPLETED' : 'EXPORTING', stage: 'EXPORTING', payload: { message: `开始导出：${formats.join(' / ')}` } })
    let result
    try {
      result = await deps.exportBook({
        run, title: preview.title, chapters: committed.map((c) => ({ id: c.chapter_id, title: c.title, text: c.content })),
        formats,
        gates: {
          redline_total: Number(redline?.total) || 0,
          secrets: secrets.length,
          continuity_blocked: false,
          chapter_hashes_verified: committed.length,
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
    for (const record of result.formats || []) {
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
        write(`id: ${ev.seq}\ndata: ${JSON.stringify({ type: ev.type, ...ev.payload })}\n\n`)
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
    _internal: { resolveChannel, estimateForSession, previewOf, usageDetail, workCounts },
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
