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
 * 确定性章节质量判据（不调用模型）。
 * 返回 `{ok, issues:[{code,severity,message}]}`；只有 severity 为 major/critical 会阻断提交。
 */
export function evaluateChapterQuality({ text, targetWords = 2000, redlines = null, continuity = null, looksLikeBlueprint = null }) {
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
  const blocking = issues.filter((i) => i.severity === 'major' || i.severity === 'critical')
  return { ok: blocking.length === 0, issues, chars, paragraphs, target_words: target, blocking_count: blocking.length }
}

function buildBlueprintPrompt({ contextText, chapter, run }) {
  return [
    '你是长篇小说的结构编辑。只输出**一个** JSON 对象本身（不要解释、不要 Markdown 代码块、不要在 JSON 前后写任何文字）。',
    'JSON 结构：{"goal": "本章目标（一句话）", "beats": ["3-6 个必须发生的节拍"], "must_include": ["必须出现的情节点/物件/对话要点"], "hook": "章末钩子", "target_words": 数字}',
    '约束：goal 不超过 80 字；beats 3–6 条、每条不超过 60 字；must_include 最多 5 条、每条不超过 40 字；hook 不超过 60 字。保持简短，这是规划不是正文。',
    '你的输出会被程序直接 JSON.parse：多一个字符（解释/注释/尾随逗号）就会导致整章无法生成。',
    '',
    '【服务端装配的本章上下文（含作品设定、角色、前文衔接、未闭合伏笔等，已按预算裁剪）】',
    String(contextText || '').slice(0, 26000),
    '',
    `【本章】第 ${chapter.index} 章《${chapter.title || ''}》；目标字数约 ${chapter.target_words || 2000} 字；运行模式：${run.mode}。`,
    '要求：不要引入上下文里不存在的新角色/新设定；蓝图只规划，不写正文。',
  ].join('\n')
}

function buildProsePrompt({ contextText, blueprint, chapter, run, style }) {
  const rules = []
  if (style?.narrative_style) rules.push(`叙事风格：${style.narrative_style}`)
  if (style?.syntax) rules.push(`句式要求：${style.syntax}`)
  if (style?.dialogue_ratio) rules.push(`对话比例：${style.dialogue_ratio}`)
  if (style?.pace) rules.push(`节奏：${style.pace}`)
  if (style?.keep_features) rules.push(`需要保留的作者特征：${style.keep_features}`)
  if (style?.banned_ai_phrases) rules.push(`禁止的 AI 腔表达：${style.banned_ai_phrases}`)
  return [
    '你是这部长篇小说的作者，正在写一章正文。只输出章节正文本身：不要标题、不要解释、不要 JSON、不要 Markdown 代码块。',
    '必须遵守下面由服务端装配的上下文；不得引入上下文中不存在的角色、设定或事实。',
    '',
    '【本章上下文】',
    String(contextText || '').slice(0, 26000),
    '',
    '【本章蓝图】',
    JSON.stringify(blueprint || {}, null, 2).slice(0, 6000),
    '',
    `【本章要求】第 ${chapter.index} 章《${chapter.title || ''}》，目标 ${chapter.target_words || 2000} 字：请控制在 ${Math.round((chapter.target_words || 2000) * 0.9)}–${Math.round((chapter.target_words || 2000) * 1.15)} 字之间，**不要超过上限**（超出会被质检标记并退回修复）。`,
    ...(rules.length ? ['【文风与红线】', ...rules] : []),
    '写完整这一章：有场景、有推进、有章末钩子；结束在一个自然段落边界。字数上限是硬约束，宁可写到下限也不要超写。',
  ].join('\n')
}

function buildRepairPrompt({ text, issues, chapter }) {
  return [
    '你是小说修稿编辑。下面是一章正文和它的质检问题。请**只输出修好后的完整正文**，不要解释、不要 JSON。',
    '要求：只做定向修复，保留原有情节与人物，不要整章重写；修完必须仍然是一章完整正文。',
    '',
    '【质检问题】',
    ...issues.map((i) => `- [${i.severity}] ${i.code}: ${i.message}`),
    '',
    '【原正文】',
    String(text || '').slice(0, 30000),
    '',
    `【本章目标】第 ${chapter.index} 章《${chapter.title || ''}》，约 ${chapter.target_words || 2000} 字。`,
  ].join('\n')
}

function buildProposalPrompt({ text, chapter, wants }) {
  return [
    '你是小说状态记录员。请从本章正文抽取可以入账的状态变化，只输出一个 JSON 对象。',
    'JSON 结构：{"events": [{"kind": "event|foreshadow|relationship|state", "summary": "一句话事实", "foreshadow_status": "open|resolved|", "note": "证据说明"}], "memory": "本章之后仍需要长期记住的事实（没有就留空）"}',
    '只写正文里**确实发生**的事；不要推测、不要补充背景。事件 0–8 条。',
    ...(wants.events ? [] : ['本次运行未授权事件提案：events 返回空数组。']),
    ...(wants.memory ? [] : ['本次运行未授权记忆提案：memory 返回空字符串。']),
    '',
    '【作品】' + (chapter.work_title || ''),
    '【本章】第 ' + chapter.index + ' 章《' + (chapter.title || '') + '》',
    '【正文】',
    String(text || '').slice(0, 20000),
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
          this.store.updateRun(runId, { chapters_done: done })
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
      target_words: Number(meta.target_words) || Number(planned.target_words) || 2000,
    }
    this.store.updateRun(runId, { current_chapter_id: chapterId, current_step: `第 ${planned.index} 章` })

    // ── CONTEXT ──
    this.#stage(runId, 'CONTEXT', chapterId, `第 ${planned.index} 章：装配上下文`)
    const ctx = await this.deps.buildContext({ run: this.store.getRun(runId), chapterId })
    if (!ctx || !String(ctx.text || '').trim()) {
      throw new AutopilotBlock('CONTEXT_EMPTY', '上下文装配为空：拒绝在缺少设定/前文的情况下生成正文', { evidence_refs: [`chapter:${chapterId}`] })
    }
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
      },
    })
    if (ctx.integrity && ctx.integrity.status === 'FAIL') {
      this.store.addDecision({
        runId, chapterId, decision: 'CONTEXT_INTEGRITY_FAIL_OBSERVED',
        reason: '上下文完整性 FAIL：按项目既有口径不拦截生成，但必须留痕',
        automationScope: 'one_run', evidenceRefs: [`context:${ctx.context_id}`],
      })
      this.#emit(runId, {
        type: 'warning', status: this.store.getRun(runId).status, stage: 'CHAPTER_CONTEXT',
        chapter_id: chapterId, message: `上下文完整性 FAIL（context_id=${ctx.context_id}）：已记录，继续生成`,
      })
    }

    // ── BLUEPRINT ──
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    const bpStep = this.store.getStep(runId, chapterId, 'BLUEPRINT')
    let blueprint = (bpStep && bpStep.status === 'DONE' && bpStep.detail?.blueprint)
      ? bpStep.detail.blueprint
      : this.#readBlueprint(meta)
    if (!blueprint) {
      this.#stage(runId, 'BLUEPRINT', chapterId, `第 ${planned.index} 章：生成蓝图`)
      const bp = await this.#callPaid({
        runId, chapterId, stage: 'BLUEPRINT', signal,
        prompt: buildBlueprintPrompt({ contextText: ctx.text, chapter: chapterCtx, run }),
        system: '你是长篇小说的结构编辑，只输出 JSON。',
        // 思考模式默认 high 时，思考 token 与正文共用 max_tokens：1400 会被全部吃在思考里，
        // 真正吐出的 JSON 被截断。JSON 结构阶段关闭思考 + 给足输出预算，两个都要做。
        maxTokens: 2600,
        reasoningEffort: 'off',
      })
      blueprint = this.#parseBlueprint(bp.text)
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
      })
      // 思考 token 与正文共用 max_tokens：按目标字数只给 1.8 倍，思考一多正文就被截短。
      // 正文阶段用 low（仍保留思考、但预算可控），预算按"思考 + 正文"留足。
      const proseBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
      const callProse = (reasoningEffort, retryIndex) => this.#callPaid({
        runId, chapterId, stage: 'PROSE_GENERATION', signal, retryIndex, reasoningEffort,
        prompt: prosePrompt,
        system: '你是这部长篇小说的作者，只输出章节正文。',
        maxTokens: proseBudget,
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
    for (;;) {
      if (this.#stopReason(runId)) return this.#stopReason(runId)
      const scans = await this.#runGates(runId, chapterId, prose, chapterCtx, signal)
      gates = scans
      if (scans.quality.ok) break
      if (repairsUsed >= maxRepairs) {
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
      const repairPrompt = buildRepairPrompt({ text: prose, issues: scans.quality.issues, chapter: chapterCtx })
      const repairBudget = Math.max(2400, Math.min(16000, Math.round(chapterCtx.target_words * 1.8) + 1800))
      const callRepair = (reasoningEffort, retryIndex) => this.#callPaid({
        runId, chapterId, stage: 'REPAIRING', signal, retryIndex, reasoningEffort,
        prompt: repairPrompt,
        system: '你是小说修稿编辑，只输出修好后的完整正文。',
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
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    const wants = {
      events: run.consent?.flags?.auto_propose_events !== false,
      memory: run.consent?.flags?.auto_propose_memory !== false,
    }
    if ((wants.events || wants.memory) && !this.#stepDone(runId, chapterId, 'STATE_PROPOSALS')) {
      this.#stage(runId, 'STATE_PROPOSALS', chapterId, `第 ${planned.index} 章：抽取状态提案`)
      const extraction = await this.#callPaid({
        runId, chapterId, stage: 'STATE_PROPOSALS', signal,
        prompt: buildProposalPrompt({ text: prose, chapter: chapterCtx, wants }),
        system: '你是小说状态记录员，只输出 JSON。',
        maxTokens: 2200,
        // 与蓝图同理：JSON 结构阶段关闭思考，避免思考 token 吃掉输出预算导致被截断。
        reasoningEffort: 'off',
      })
      const parsed = extractJson(extraction.text) || {}
      const events = Array.isArray(parsed.events) ? parsed.events.slice(0, 8) : []
      const memory = String(parsed.memory || '').slice(0, 4000)
      const refs = []
      if (wants.events && events.length && this.deps.proposeEvents) {
        const created = await this.deps.proposeEvents({ run: this.store.getRun(runId), chapterId, events })
        for (const item of created || []) refs.push(item)
      }
      if (wants.memory && memory.trim() && this.deps.proposeMemory) {
        const created = await this.deps.proposeMemory({ run: this.store.getRun(runId), chapterId, summary: memory })
        if (created) refs.push(created)
      }
      let settled = null
      const autoCommit = run.consent?.flags?.auto_commit_events || run.consent?.flags?.auto_commit_memory
      if (autoCommit && refs.length && this.deps.settleProposals) {
        try {
          settled = await this.deps.settleProposals({
            run: this.store.getRun(runId), chapterId, refs,
            allowEvents: run.consent?.flags?.auto_commit_events === true,
            allowMemory: run.consent?.flags?.auto_commit_memory === true,
          })
          if (settled && settled.ok === false) {
            throw new AutopilotBlock('PROPOSAL_COMMIT_FAILED', `提案自动提交被拒绝：${settled.reason || '未知原因'}`)
          }
          this.store.addDecision({
            runId, chapterId, decision: 'PROPOSAL_AUTO_COMMIT',
            reason: `按本次授权自动提交提案 ${refs.length} 条`,
            automationScope: 'one_run',
            evidenceRefs: refs.map((r) => `proposal:${r.type}:${r.id}`), inputHash: extraction.input_hash,
          })
        } catch (e) {
          if (e instanceof AutopilotBlock) throw e
          // 保留上游错误码（例如 PROPOSAL_GUARD_FAILED），否则界面只能看到笼统的失败。
          throw new AutopilotBlock(e?.code || 'PROPOSAL_COMMIT_FAILED', `提案自动提交失败：${e && e.message}`, { refs, detail: e?.detail ?? null })
        }
      } else if (refs.length) {
        this.store.addDecision({
          runId, chapterId, decision: 'PROPOSAL_PENDING_AUTHOR',
          reason: `本次授权不自动提交：${refs.length} 条提案留在待确认区`,
          automationScope: 'one_run', evidenceRefs: refs.map((r) => `proposal:${r.type}:${r.id}`),
        })
      }
      this.store.beginStep({ runId, chapterId, step: 'STATE_PROPOSALS', inputHash: extraction.input_hash })
      this.store.finishStep({
        runId, chapterId, step: 'STATE_PROPOSALS', status: 'DONE',
        detail: {
          proposals: refs.length, auto_committed: !!settled,
          refs: refs.map((r) => `${r.type}:${r.id}`).slice(0, 20), call_id: extraction.call_id,
        },
      })
      this.#emit(runId, {
        type: 'stage', status: this.store.getRun(runId).status, stage: 'STATE_PROPOSAL', chapter_id: chapterId,
        message: refs.length
          ? `第 ${planned.index} 章：${refs.length} 条状态提案${settled ? '已按授权自动提交' : '待作者确认'}`
          : `第 ${planned.index} 章：没有需要入账的新状态`,
      })
    }

    // ── COMMIT ──
    if (this.#stopReason(runId)) return this.#stopReason(runId)
    this.#stage(runId, 'COMMIT', chapterId, `第 ${planned.index} 章：通过门禁，提交正文`)
    const committed = await this.deps.commitChapter({
      run: this.store.getRun(runId), chapterId, text: prose,
      gates: {
        redlines: gates.redlines, continuity: gates.continuity, quality: gates.quality,
        context_id: ctx.context_id, draft_id: draftId,
      },
    })
    const outputHash = committed?.sha256 || sha256(prose)
    const storedSha = committed?.stored_sha256 || ''
    this.store.beginStep({ runId, chapterId, step: 'COMMIT', inputHash, outputHash })
    this.store.finishStep({
      runId, chapterId, step: 'COMMIT', status: 'DONE', outputHash,
      detail: {
        sha256: outputHash, stored_sha256: storedSha, chars: charCount(prose), version_id: committed?.version_id ?? null,
        context_id: ctx.context_id, draft_id: draftId, repairs_used: repairsUsed,
        quality_ok: gates.quality.ok,
      },
    })
    this.store.addDecision({
      runId, chapterId, decision: 'CHAPTER_COMMIT_AUTO',
      reason: `质量门禁通过（红线 ${gates.redlines?.total || 0} 处、连续性 ${gates.continuity?.ok ? '通过' : '告警'}），按授权自动提交`,
      automationScope: 'one_run',
      evidenceRefs: [
        `context:${ctx.context_id}`, `draft:${draftId}`, `sha256:${outputHash}`,
      ],
      inputHash, outputHash,
    })
    this.#emit(runId, {
      type: 'chapter_committed', status: this.store.getRun(runId).status, stage: 'CHAPTER_COMMIT',
      chapter_id: chapterId, message: `第 ${planned.index} 章已提交（${charCount(prose)} 字，sha256 ${outputHash.slice(0, 12)}）`,
      payload: { sha256: outputHash, chars: charCount(prose) },
    })
    return 'committed'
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

  async #runGates(runId, chapterId, text, chapterCtx, signal) {
    const run = this.store.getRun(runId)
    this.#stage(runId, 'REDLINE_SCAN', chapterId, `第 ${chapterCtx.index} 章：红线扫描`)
    const redlines = this.deps.scanRedlines
      ? await this.deps.scanRedlines({ run, chapterId, text })
      : { total: 0, hits: [] }
    this.store.beginStep({ runId, chapterId, step: 'REDLINE_SCAN', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'REDLINE_SCAN', status: 'DONE',
      detail: { total: Number(redlines?.total) || 0, hits: (redlines?.hits || []).slice(0, 10) },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'REDLINE_SCAN', chapter_id: chapterId,
      message: `第 ${chapterCtx.index} 章：红线命中 ${Number(redlines?.total) || 0} 处`,
    })

    if (this.#stopReason(runId)) throw new AutopilotBlock('RUN_STOPPED', '运行已停止')

    this.#stage(runId, 'CONTINUITY_CHECK', chapterId, `第 ${chapterCtx.index} 章：连续性检查`)
    const continuity = this.deps.continuityCheck
      ? await this.deps.continuityCheck({ run, chapterId, text, signal })
      : { ok: true, findings: [], checked: [] }
    this.store.beginStep({ runId, chapterId, step: 'CONTINUITY_CHECK', inputHash: sha256(text) })
    this.store.finishStep({
      runId, chapterId, step: 'CONTINUITY_CHECK', status: 'DONE',
      detail: { ok: continuity?.ok !== false, findings: (continuity?.findings || []).slice(0, 12) },
    })
    this.#emit(runId, {
      type: 'stage', status: this.store.getRun(runId).status, stage: 'CONTINUITY_CHECK', chapter_id: chapterId,
      message: `第 ${chapterCtx.index} 章：连续性 ${continuity?.ok === false ? '有告警' : '通过'}`,
    })

    this.#stage(runId, 'QUALITY_CHECK', chapterId, `第 ${chapterCtx.index} 章：质量检查`)
    const quality = evaluateChapterQuality({
      text, targetWords: chapterCtx.target_words, redlines, continuity,
      looksLikeBlueprint: this.deps.looksLikeBlueprint,
    })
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
    return {
      ok: unresolved.length === 0,
      reason: unresolved.length === 0 ? '全部目标章节已提交或按授权跳过' : `${unresolved.length} 章没有提交记录`,
      committed: commitSteps.length,
      skipped: skippedSteps.length,
      chars: totalChars,
      quality_retries: qualityFailures.length,
      evidence: [
        `steps:${steps.length}`, `committed:${commitSteps.length}`, `skipped:${skippedSteps.length}`,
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
