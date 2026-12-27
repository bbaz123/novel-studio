#!/usr/bin/env node
/**
 * 一键成书 · AI 模式持久化层。
 *
 * 三条硬约束（每条都对应一个真实失效模式）：
 *   ① **幂等**：同一 idempotency_key 重复提交不得创建第二个 run；
 *   ② **同作品互斥**：同一作品不能同时存在两个活动 run（部分唯一索引原子保证，
 *      不是"先查再写"——那有竞态）；
 *   ③ **断点可恢复**：每一步都落 `ocb_steps`，重启后按它跳过已完成阶段，避免重复付费。
 *
 * 本模块只做"读写 + 状态约束"，不发网络请求、不调用模型、不碰业务正文。
 */
import { randomBytes } from 'node:crypto'
import { normalizePriceTable, builtinReferenceTable, formatCny as formatCnyMoney } from './pricing.mjs'
import { ensureAutopilotSchema } from './schema.mjs'

/** 所有状态（与方案 §11 的建议状态集一致，另加两个中途态）。 */
export const RUN_STATUSES = Object.freeze([
  'WIZARD_DRAFT', 'WORK_SELECTED', 'WORK_CREATED', 'PREFLIGHT_SCANNING', 'NEEDS_INPUT',
  'PLAN_READY', 'RUNNING',
  'CHAPTER_CONTEXT', 'BLUEPRINT', 'PROSE_GENERATION', 'REDLINE_SCAN', 'CONTINUITY_CHECK',
  'QUALITY_CHECK', 'REPAIRING', 'STATE_PROPOSAL', 'CHAPTER_COMMIT',
  'FINAL_REVIEW', 'EXPORT_READY', 'EXPORTING',
  'COMPLETED', 'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED',
])

/** 活动状态：服务重启后需要恢复执行器的那些。 */
export const ACTIVE_RUN_STATUSES = Object.freeze([
  'PLAN_READY', 'RUNNING',
  'CHAPTER_CONTEXT', 'BLUEPRINT', 'PROSE_GENERATION', 'REDLINE_SCAN', 'CONTINUITY_CHECK',
  'QUALITY_CHECK', 'REPAIRING', 'STATE_PROPOSAL', 'CHAPTER_COMMIT',
  'FINAL_REVIEW', 'EXPORTING',
])

export const TERMINAL_RUN_STATUSES = Object.freeze(['COMPLETED', 'CANCELLED', 'FAILED'])

const ACTIVE_SET = new Set(ACTIVE_RUN_STATUSES)
const KNOWN = new Set(RUN_STATUSES)

/**
 * 允许的状态迁移。活动态之间互相可达（同一轮运行内的阶段推进）；
 * 终态不可复活；PAUSED/BLOCKED 只能通过显式恢复或重试重新进入活动态。
 */
const TRANSITIONS = (() => {
  const map = new Map()
  const allow = (from, to) => {
    if (!map.has(from)) map.set(from, new Set())
    map.get(from).add(to)
  }
  const wizard = ['WIZARD_DRAFT', 'WORK_SELECTED', 'PREFLIGHT_SCANNING', 'NEEDS_INPUT']
  for (const s of wizard) {
    allow(s, 'PLAN_READY')
    allow(s, 'NEEDS_INPUT')
    allow(s, 'CANCELLED')
  }
  for (const s of ACTIVE_RUN_STATUSES) {
    for (const t of ACTIVE_RUN_STATUSES) allow(s, t)
    allow(s, 'PAUSED')
    allow(s, 'BLOCKED')
    allow(s, 'FAILED')
    allow(s, 'CANCELLED')
    // 逐章执行完成后的出口：EXPORT_READY 不是"活动态"（不需要恢复执行），
    // 但它是 FINAL_REVIEW 的合法下一站。
    allow(s, 'EXPORT_READY')
  }
  for (const t of ['RUNNING', 'CANCELLED', 'FAILED']) allow('PAUSED', t)
  for (const t of ['RUNNING', 'CANCELLED', 'FAILED']) allow('BLOCKED', t)
  for (const t of ['RUNNING', 'CANCELLED']) allow('FAILED', t)
  // NS-043：`enter_export_ready=false` 时引擎按授权把 FINAL_REVIEW 直接收尾为 COMPLETED
  // （不经过导出准备、不占活动锁）。只放行这一条精确迁移，其它直达 COMPLETED 仍非法。
  allow('FINAL_REVIEW', 'COMPLETED')
  allow('EXPORT_READY', 'EXPORTING')
  allow('EXPORT_READY', 'PAUSED')
  allow('EXPORT_READY', 'CANCELLED')
  allow('EXPORTING', 'COMPLETED')
  allow('COMPLETED', 'COMPLETED')
  allow('CANCELLED', 'CANCELLED')
  allow('FAILED', 'FAILED')
  return map
})()

export function canTransition(from, to) {
  if (!KNOWN.has(to)) return false
  if (from === to) return true
  if (!from) return true
  const set = TRANSITIONS.get(from)
  return !!(set && set.has(to))
}

export function assertTransition(from, to) {
  if (canTransition(from, to)) return true
  const err = new Error(`非法的一键成书状态迁移：${from} → ${to}`)
  err.code = 'INVALID_RUN_TRANSITION'
  throw err
}

export function newId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

export function nowIso() {
  return new Date().toISOString()
}

function parseJson(text, fallback) {
  try {
    const v = JSON.parse(String(text || ''))
    return v === null || v === undefined ? fallback : v
  } catch {
    return fallback
  }
}

function eventRowDto(row) {
  return {
    seq: Number(row.seq),
    event_id: row.event_id,
    run_id: row.run_id,
    type: row.type,
    status: row.status,
    stage: row.stage,
    payload: parseJson(row.payload_json, {}),
    created_at: row.created_at,
  }
}

function publicRun(row) {
  if (!row) return null
  return {
    run_id: row.run_id,
    work_id: Number(row.work_id) || 0,
    wizard_id: row.wizard_id || null,
    mode: row.mode,
    channel: row.channel,
    config_id: row.config_id === null || row.config_id === undefined ? null : Number(row.config_id),
    model: row.model,
    reasoning_effort: row.reasoning_effort,
    status: row.status,
    stage: row.stage,
    current_step: row.current_step,
    current_volume_id: row.current_volume_id === null ? null : Number(row.current_volume_id),
    current_chapter_id: row.current_chapter_id === null ? null : Number(row.current_chapter_id),
    chapters_done: Number(row.chapters_done) || 0,
    chapters_total: Number(row.chapters_total) || 0,
    chapters_skipped: Number(row.chapters_skipped) || 0,
    automation_scope: row.automation_scope,
    budget_limit_micros: Number(row.budget_limit_micros) || 0,
    api_call_limit: Number(row.api_call_limit) || 0,
    idempotency_key: row.idempotency_key,
    idempotency_fingerprint: row.idempotency_fingerprint || '',
    consent: parseJson(row.consent_json, {}),
    consent_hash: row.consent_hash,
    plan: parseJson(row.plan_json, {}),
    started_at: row.started_at || null,
    updated_at: row.updated_at,
    paused_at: row.paused_at || null,
    finished_at: row.finished_at || null,
    failure_code: row.failure_code || null,
    failure_message: row.failure_message || null,
    last_checkpoint: row.last_checkpoint || null,
    created_at: row.created_at,
  }
}

export class AutopilotStore {
  constructor(db) {
    if (!db || typeof db.prepare !== 'function') throw new TypeError('AutopilotStore 需要 SQLite 连接')
    this.db = db
    // 安全的幂等自迁移（IF NOT EXISTS / 补列）：即使 store 被用在没有走 db.js 的测试连接上，
    // 新列（state / reserved_cost_micros / idempotency_fingerprint …）也一定存在。
    try { ensureAutopilotSchema(db) } catch { /* 只读连接等场景由后续查询如实报错 */ }
  }

  // ── 价格表 ──────────────────────────────────────────────────────────────
  /** 当前生效价格表：优先取 ocb_pricing 最新生效行；没有则用内置参考价（只读默认，不写库）。 */
  getPriceTable() {
    let row = null
    try {
      row = this.db.prepare('SELECT * FROM ocb_pricing ORDER BY effective_at DESC, created_at DESC LIMIT 1').get()
    } catch {
      row = null
    }
    if (!row) return normalizePriceTable(builtinReferenceTable())
    const stored = parseJson(row.models_json, {})
    // 兼容两代存储：旧行只存 `{ model: price }` 平铺表；新行存完整表载荷（models + entries + 有效期）。
    const isPayload = !!(stored && typeof stored === 'object' && !Array.isArray(stored)
      && ((stored.models && typeof stored.models === 'object' && !Array.isArray(stored.models)) || Array.isArray(stored.entries)))
    const payload = isPayload
      ? { ...stored }
      : { models: stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {} }
    return normalizePriceTable({
      ...payload,
      version: row.version,
      effective_at: payload.effective_at || row.effective_at,
      expires_at: payload.expires_at ?? null,
      currency: row.currency,
      unit: row.unit,
      source: row.source,
      note: row.note,
    })
  }

  /** 写一版价格表（同 version 覆盖）。作者显式操作后才调用。 */
  savePriceTable(table) {
    const t = normalizePriceTable(table)
    if (!t.version) throw new Error('价格表必须有 version')
    const payload = { models: t.models, entries: t.entries, effective_at: t.effective_at, expires_at: t.expires_at }
    this.db.prepare(`
      INSERT INTO ocb_pricing (version, effective_at, currency, unit, source, note, models_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(version) DO UPDATE SET
        effective_at = excluded.effective_at,
        currency = excluded.currency,
        unit = excluded.unit,
        source = excluded.source,
        note = excluded.note,
        models_json = excluded.models_json
    `).run(t.version, t.effective_at || nowIso(), t.currency, t.unit, t.source, t.note, JSON.stringify(payload), nowIso())
    return this.getPriceTable()
  }

  // ── 向导会话 ────────────────────────────────────────────────────────────
  createWizard({ mode = 'new', workId = null, data = {} } = {}) {
    const id = newId('wiz')
    const at = nowIso()
    this.db.prepare(`
      INSERT INTO ocb_wizard_sessions (id, mode, work_id, status, current_step, data_json, created_at, updated_at)
      VALUES (?, ?, ?, 'WIZARD_DRAFT', ?, ?, ?, ?)
    `).run(id, mode === 'existing' ? 'existing' : 'new', workId ? Number(workId) : null, '', JSON.stringify(data || {}), at, at)
    return this.getWizard(id)
  }

  getWizard(id) {
    const row = this.db.prepare('SELECT * FROM ocb_wizard_sessions WHERE id = ?').get(String(id || ''))
    if (!row) return null
    return {
      wizard_id: row.id,
      mode: row.mode,
      work_id: row.work_id === null ? null : Number(row.work_id),
      status: row.status,
      current_step: row.current_step || '',
      data: parseJson(row.data_json, {}),
      preflight: parseJson(row.preflight_json, {}),
      estimate: parseJson(row.estimate_json, {}),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  updateWizard(id, patch = {}) {
    const current = this.getWizard(id)
    if (!current) return null
    const next = {
      mode: patch.mode ?? current.mode,
      work_id: patch.work_id === undefined ? current.work_id : (patch.work_id === null ? null : Number(patch.work_id)),
      status: patch.status ?? current.status,
      current_step: patch.current_step === undefined ? current.current_step : String(patch.current_step || ''),
      data: patch.data === undefined ? current.data : patch.data,
      preflight: patch.preflight === undefined ? current.preflight : patch.preflight,
      estimate: patch.estimate === undefined ? current.estimate : patch.estimate,
    }
    this.db.prepare(`
      UPDATE ocb_wizard_sessions
      SET mode = ?, work_id = ?, status = ?, current_step = ?, data_json = ?, preflight_json = ?, estimate_json = ?, updated_at = ?
      WHERE id = ?
    `).run(next.mode, next.work_id, next.status, next.current_step, JSON.stringify(next.data || {}),
      JSON.stringify(next.preflight || {}), JSON.stringify(next.estimate || {}), nowIso(), String(id))
    return this.getWizard(id)
  }

  deleteWizard(id) {
    this.db.prepare('DELETE FROM ocb_wizard_sessions WHERE id = ?').run(String(id || ''))
  }

  // ── 运行 ────────────────────────────────────────────────────────────────
  getRun(runId) {
    return publicRun(this.db.prepare('SELECT * FROM ocb_runs WHERE run_id = ?').get(String(runId || '')))
  }

  findRunByIdempotencyKey(key) {
    return publicRun(this.db.prepare('SELECT * FROM ocb_runs WHERE idempotency_key = ?').get(String(key || '')))
  }

  findActiveRunOfWork(workId) {
    return publicRun(this.db.prepare(
      'SELECT * FROM ocb_runs WHERE active_work_id = ? LIMIT 1',
    ).get(Number(workId) || 0))
  }

  listRuns({ workId = 0, limit = 20 } = {}) {
    const rows = workId
      ? this.db.prepare('SELECT * FROM ocb_runs WHERE work_id = ? ORDER BY created_at DESC LIMIT ?').all(Number(workId), Math.max(1, Math.min(100, Number(limit) || 20)))
      : this.db.prepare('SELECT * FROM ocb_runs ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(100, Number(limit) || 20)))
    return rows.map(publicRun)
  }

  /**
   * 创建 run。幂等键命中 → 返回既有 run（created=false），不重复建；
   * 同作品已有活动 run → 抛 409（数据库部分唯一索引兜底，兼容并发）。
   *
   * NS-016：幂等键绑定请求指纹（向导 / 模式 / 目标 / 授权摘要）。同键但指纹不同
   * （例如另一个向导复用了显式 idempotency_key）必须拒绝，不能把别的向导的运行返回给它。
   */
  createRun(fields) {
    const key = String(fields.idempotencyKey || '')
    if (!key) throw Object.assign(new Error('缺少 idempotency_key'), { code: 'IDEMPOTENCY_KEY_REQUIRED' })
    const fingerprint = String(fields.idempotencyFingerprint || '')
    const reuseExisting = (existing) => {
      if (!existing) return { created: false, run: null }
      const storedFp = String(existing.idempotency_fingerprint || '')
      if (fingerprint && storedFp && fingerprint !== storedFp) {
        const err = new Error('该幂等键已被另一个确认请求占用（向导 / 模式 / 目标 / 授权摘要不一致）：拒绝复用')
        err.code = 'IDEMPOTENCY_KEY_CONFLICT'
        err.detail = { existing_run_id: existing.run_id, existing_wizard_id: existing.wizard_id || null }
        throw err
      }
      return { created: false, run: existing }
    }
    const existing = this.findRunByIdempotencyKey(key)
    if (existing) return reuseExisting(existing)
    const workId = Number(fields.workId) || 0
    if (!workId) throw Object.assign(new Error('缺少 work_id'), { code: 'WORK_ID_REQUIRED' })
    const runId = String(fields.runId || newId('run'))
    const at = nowIso()
    const status = String(fields.status || 'PLAN_READY')
    if (!KNOWN.has(status)) throw Object.assign(new Error(`未知状态：${status}`), { code: 'UNKNOWN_STATUS' })
    const active = TERMINAL_RUN_STATUSES.includes(status) ? null : workId
    try {
      this.db.prepare(`
        INSERT INTO ocb_runs (
          run_id, work_id, wizard_id, mode, channel, config_id, model, reasoning_effort,
          status, stage, current_step, chapters_done, chapters_total, chapters_skipped,
          automation_scope, budget_limit_micros, api_call_limit, idempotency_key, idempotency_fingerprint,
          consent_json, consent_hash, plan_json, active_work_id, started_at, updated_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId, workId, fields.wizardId || null, String(fields.mode || 'new'), String(fields.channel || 'direct'),
        fields.configId === null || fields.configId === undefined ? null : Number(fields.configId),
        String(fields.model || ''), String(fields.reasoningEffort || ''),
        status, String(fields.stage || ''), String(fields.currentStep || ''),
        Number(fields.chaptersTotal) || 0,
        String(fields.automationScope || 'per_chapter'),
        Number(fields.budgetMicros) || 0, Number(fields.apiCallLimit) || 0, key, fingerprint,
        JSON.stringify(fields.consent || {}), String(fields.consentHash || ''),
        JSON.stringify(fields.plan || {}), active, fields.startedAt || at, at, at,
      )
    } catch (e) {
      const msg = String(e && e.message || '')
      if (/UNIQUE constraint failed: ocb_runs\.idempotency_key/i.test(msg)) {
        return reuseExisting(this.findRunByIdempotencyKey(key))
      }
      if (/UNIQUE constraint failed: ocb_runs\.active_work_id/i.test(msg)) {
        const activeRun = this.findActiveRunOfWork(workId)
        const err = new Error(`该作品已有进行中的一键成书任务（${activeRun?.run_id || 'unknown'}），请先暂停/取消或完成它`)
        err.code = 'WORK_RUN_ACTIVE'
        err.detail = { work_id: workId, existing_run_id: activeRun?.run_id || null }
        throw err
      }
      throw e
    }
    return { created: true, run: this.getRun(runId) }
  }

  /**
   * 读取→校验迁移→写回（单条 SQL 里用旧值做条件，避免"读到 A 写回时已是 B"）。
   * @param {string} runId
   * @param {string} status
   * @param {object} extra 其它要一起写的列（stage/current_step/failure_code ...）
   */
  transition(runId, status, extra = {}) {
    const current = this.getRun(runId)
    if (!current) throw Object.assign(new Error('run 不存在'), { code: 'RUN_NOT_FOUND' })
    if (!KNOWN.has(status)) throw Object.assign(new Error(`未知状态：${status}`), { code: 'UNKNOWN_STATUS' })
    assertTransition(current.status, status)
    return this.updateRun(runId, { ...extra, status })
  }

  updateRun(runId, patch = {}) {
    const current = this.getRun(runId)
    if (!current) return null
    const status = patch.status === undefined ? current.status : String(patch.status)
    if (!KNOWN.has(status)) throw Object.assign(new Error(`未知状态：${status}`), { code: 'UNKNOWN_STATUS' })
    if (patch.status !== undefined && patch.status !== current.status) assertTransition(current.status, status)
    const terminal = TERMINAL_RUN_STATUSES.includes(status)
    const activeWork = terminal ? null : current.work_id
    const at = nowIso()
    const next = {
      stage: patch.stage === undefined ? current.stage : String(patch.stage || ''),
      current_step: patch.current_step === undefined ? current.current_step : String(patch.current_step || ''),
      current_volume_id: patch.current_volume_id === undefined ? current.current_volume_id : patch.current_volume_id,
      current_chapter_id: patch.current_chapter_id === undefined ? current.current_chapter_id : patch.current_chapter_id,
      chapters_done: patch.chapters_done === undefined ? current.chapters_done : Math.max(0, Number(patch.chapters_done) || 0),
      chapters_total: patch.chapters_total === undefined ? current.chapters_total : Math.max(0, Number(patch.chapters_total) || 0),
      chapters_skipped: patch.chapters_skipped === undefined ? current.chapters_skipped : Math.max(0, Number(patch.chapters_skipped) || 0),
      failure_code: patch.failure_code === undefined ? current.failure_code : patch.failure_code,
      failure_message: patch.failure_message === undefined ? current.failure_message : patch.failure_message,
      last_checkpoint: patch.last_checkpoint === undefined ? current.last_checkpoint : patch.last_checkpoint,
      paused_at: patch.paused_at === undefined ? current.paused_at : patch.paused_at,
      finished_at: patch.finished_at === undefined ? (terminal ? at : null) : patch.finished_at,
      started_at: patch.started_at === undefined ? (current.started_at || at) : patch.started_at,
      config_id: patch.config_id === undefined ? current.config_id : (patch.config_id === null ? null : Number(patch.config_id)),
      model: patch.model === undefined ? current.model : String(patch.model || ''),
      reasoning_effort: patch.reasoning_effort === undefined ? current.reasoning_effort : String(patch.reasoning_effort || ''),
      consent: patch.consent === undefined ? current.consent : patch.consent,
      plan: patch.plan === undefined ? current.plan : patch.plan,
      budget_limit_micros: patch.budget_limit_micros === undefined ? current.budget_limit_micros : Math.max(0, Number(patch.budget_limit_micros) || 0),
      api_call_limit: patch.api_call_limit === undefined ? current.api_call_limit : Math.max(0, Number(patch.api_call_limit) || 0),
    }
    this.db.prepare(`
      UPDATE ocb_runs SET
        status = ?, stage = ?, current_step = ?, current_volume_id = ?, current_chapter_id = ?,
        chapters_done = ?, chapters_total = ?, chapters_skipped = ?,
        failure_code = ?, failure_message = ?, last_checkpoint = ?,
        paused_at = ?, finished_at = ?, started_at = ?, config_id = ?, model = ?, reasoning_effort = ?,
        consent_json = ?, plan_json = ?, budget_limit_micros = ?, api_call_limit = ?,
        active_work_id = ?, updated_at = ?
      WHERE run_id = ?
    `).run(
      status, next.stage, next.current_step, next.current_volume_id, next.current_chapter_id,
      next.chapters_done, next.chapters_total, next.chapters_skipped,
      next.failure_code, next.failure_message, next.last_checkpoint,
      next.paused_at, next.finished_at, next.started_at, next.config_id, next.model, next.reasoning_effort,
      JSON.stringify(next.consent || {}), JSON.stringify(next.plan || {}), next.budget_limit_micros, next.api_call_limit,
      activeWork, at, runId,
    )
    return this.getRun(runId)
  }

  /** 服务重启后需要恢复的活动 run（不含 EXPORTING：导出不是长任务）。 */
  listRecoverableRuns() {
    const placeholders = ACTIVE_RUN_STATUSES.filter((s) => s !== 'EXPORTING').map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM ocb_runs WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...ACTIVE_RUN_STATUSES.filter((s) => s !== 'EXPORTING'))
    return rows.map(publicRun)
  }

  // ── 步骤断点 ────────────────────────────────────────────────────────────
  getStep(runId, chapterId, step) {
    const row = this.db.prepare(
      'SELECT * FROM ocb_steps WHERE run_id = ? AND chapter_id = ? AND step = ?',
    ).get(String(runId), Number(chapterId) || 0, String(step))
    if (!row) return null
    return {
      run_id: row.run_id,
      chapter_id: Number(row.chapter_id) || 0,
      step: row.step,
      status: row.status,
      attempt: Number(row.attempt) || 0,
      input_hash: row.input_hash,
      output_hash: row.output_hash,
      context_id: row.context_id,
      detail: parseJson(row.detail_json, {}),
      started_at: row.started_at,
      finished_at: row.finished_at,
    }
  }

  listSteps(runId) {
    return this.db.prepare('SELECT * FROM ocb_steps WHERE run_id = ? ORDER BY chapter_id ASC, started_at ASC').all(String(runId)).map((row) => ({
      run_id: row.run_id,
      chapter_id: Number(row.chapter_id) || 0,
      step: row.step,
      status: row.status,
      attempt: Number(row.attempt) || 0,
      input_hash: row.input_hash,
      output_hash: row.output_hash,
      context_id: row.context_id,
      detail: parseJson(row.detail_json, {}),
      started_at: row.started_at,
      finished_at: row.finished_at,
    }))
  }

  /** 开始一步：attempt+1，状态 RUNNING。重复开始时保留既有 attempt（重试要可见）。 */
  beginStep({ runId, chapterId = 0, step, inputHash = '', contextId = '', detail = {} }) {
    const at = nowIso()
    const existing = this.getStep(runId, chapterId, step)
    const attempt = (existing?.attempt || 0) + 1
    this.db.prepare(`
      INSERT INTO ocb_steps (run_id, chapter_id, step, status, attempt, input_hash, context_id, detail_json, started_at)
      VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, chapter_id, step) DO UPDATE SET
        status = 'RUNNING', attempt = excluded.attempt, input_hash = excluded.input_hash,
        context_id = excluded.context_id, detail_json = excluded.detail_json, started_at = excluded.started_at,
        finished_at = NULL
    `).run(String(runId), Number(chapterId) || 0, String(step), attempt, String(inputHash || ''), String(contextId || ''), JSON.stringify(detail || {}), at)
    return this.getStep(runId, chapterId, step)
  }

  finishStep({ runId, chapterId = 0, step, status = 'DONE', outputHash = '', detail = {} }) {
    const at = nowIso()
    const current = this.getStep(runId, chapterId, step)
    if (!current) throw Object.assign(new Error(`step 不存在：${step}`), { code: 'STEP_NOT_FOUND' })
    this.db.prepare(`
      UPDATE ocb_steps SET status = ?, output_hash = ?, detail_json = ?, finished_at = ?
      WHERE run_id = ? AND chapter_id = ? AND step = ?
    `).run(String(status), String(outputHash || ''), JSON.stringify(detail || {}), at, String(runId), Number(chapterId) || 0, String(step))
    return this.getStep(runId, chapterId, step)
  }

  /**
   * 局部更新一步的 detail（不改状态/哈希）。
   * 用途：作者重试"质检达上限"的章节时，把该次尝试的修复计数清零——
   * 否则重试会立刻撞回同一个上限，让"重试"按钮变成摆设。草稿与已付费调用仍保留。
   */
  patchStepDetail({ runId, chapterId = 0, step, patch = {} }) {
    const current = this.getStep(runId, chapterId, step)
    if (!current) return null
    const detail = { ...(current.detail || {}), ...(patch || {}) }
    this.db.prepare(`
      UPDATE ocb_steps SET detail_json = ? WHERE run_id = ? AND chapter_id = ? AND step = ?
    `).run(JSON.stringify(detail), String(runId), Number(chapterId) || 0, String(step))
    return this.getStep(runId, chapterId, step)
  }

  /** 中断回收：把"重启前还在 RUNNING"的步骤标为 INTERRUPTED（恢复时按阶段语义重跑）。 */
  interruptInFlightSteps(runId) {
    const at = nowIso()
    const info = this.db.prepare(`
      UPDATE ocb_steps SET status = 'INTERRUPTED', finished_at = ?
      WHERE run_id = ? AND status = 'RUNNING'
    `).run(at, String(runId))
    return Number(info.changes) || 0
  }

  // ── 事件流 ──────────────────────────────────────────────────────────────
  appendEvent(runId, { type = 'progress', status = '', stage = '', payload = {} } = {}) {
    const at = nowIso()
    const info = this.db.prepare(`
      INSERT INTO ocb_events (run_id, event_id, type, status, stage, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(String(runId), '', String(type), String(status || ''), String(stage || ''), JSON.stringify(payload || {}), at)
    const seq = Number(info.lastInsertRowid) || 0
    const eventId = `${runId}:${seq}`
    // 把最终 event_id / seq 回填进 payload：SSE 客户端拿到的事件对象与库里的行**逐字同源**。
    const body = { ...(payload && typeof payload === 'object' ? payload : {}), event_id: eventId, seq }
    this.db.prepare('UPDATE ocb_events SET event_id = ?, payload_json = ? WHERE seq = ?').run(eventId, JSON.stringify(body), seq)
    return { seq, event_id: eventId, at }
  }

  listEvents(runId, { sinceSeq = 0, limit = 500 } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM ocb_events WHERE run_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?
    `).all(String(runId), Math.max(0, Number(sinceSeq) || 0), Math.max(1, Math.min(2000, Number(limit) || 500)))
    return rows.map(eventRowDto)
  }

  /**
   * 最新 N 条事件（按 seq 升序返回）。
   *
   * GET /runs/:id 给界面看、并让前端算 SSE 续传游标（last_event_id）要用**最近**的事件：
   * 长运行的事件绝大多数是正文 delta，最早的 200 条全在第 1 章附近；前端把 maxSeq 算成
   * 第 1 章的事件号后，重连带 ?last_event_id= 就会从第 1 章开始重放，把进度/当前章拨回开头
   * （重试后看起来像"从第 1 章重新开始"）。所以这里倒序取最新 N 条再反转回升序。
   */
  listRecentEvents(runId, limit = 200) {
    const n = Math.max(1, Math.min(2000, Number(limit) || 200))
    const rows = this.db.prepare(
      'SELECT * FROM ocb_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?',
    ).all(String(runId), n)
    return rows.reverse().map(eventRowDto)
  }

  latestEventSeq(runId) {
    const row = this.db.prepare('SELECT MAX(seq) AS s FROM ocb_events WHERE run_id = ?').get(String(runId))
    return Number(row?.s) || 0
  }

  // ── 调用账本 ────────────────────────────────────────────────────────────
  recordUsage(row) {
    const at = nowIso()
    const state = String(row.state || 'SETTLED')
    const settledAt = state === 'SETTLED' ? String(row.settled_at || row.finished_at || at) : (row.settled_at ?? null)
    const numOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
    this.db.prepare(`
      INSERT INTO ocb_usage (
        call_id, run_id, work_id, chapter_id, stage, channel, provider, model, reasoning_effort,
        started_at, finished_at, duration_ms, success, retry_index,
        prompt_tokens, completion_tokens, reasoning_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens,
        total_tokens, finish_reason, usage_available, usage_unknown_reason,
        price_table_version, estimated_cost_micros, actual_cost_micros, error_code,
        state, reserved_cost_micros, request_hash, settled_at, price_period, cost_raw_units
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(call_id) DO UPDATE SET
        finished_at = excluded.finished_at, duration_ms = excluded.duration_ms, success = excluded.success,
        prompt_tokens = excluded.prompt_tokens, completion_tokens = excluded.completion_tokens,
        reasoning_tokens = excluded.reasoning_tokens, prompt_cache_hit_tokens = excluded.prompt_cache_hit_tokens,
        prompt_cache_miss_tokens = excluded.prompt_cache_miss_tokens, total_tokens = excluded.total_tokens,
        finish_reason = excluded.finish_reason, usage_available = excluded.usage_available,
        usage_unknown_reason = excluded.usage_unknown_reason, price_table_version = excluded.price_table_version,
        estimated_cost_micros = excluded.estimated_cost_micros, actual_cost_micros = excluded.actual_cost_micros,
        error_code = excluded.error_code,
        state = excluded.state, reserved_cost_micros = excluded.reserved_cost_micros,
        request_hash = excluded.request_hash, settled_at = excluded.settled_at,
        price_period = excluded.price_period, cost_raw_units = excluded.cost_raw_units
    `).run(
      String(row.call_id || newId('call')), String(row.run_id), Number(row.work_id) || 0,
      row.chapter_id === null || row.chapter_id === undefined ? null : Number(row.chapter_id),
      String(row.stage || ''), String(row.channel || ''), String(row.provider || ''), String(row.model || ''),
      String(row.reasoning_effort || ''), String(row.started_at || at), String(row.finished_at || at),
      Math.max(0, Number(row.duration_ms) || 0), row.success === false ? 0 : 1, Math.max(0, Number(row.retry_index) || 0),
      Math.max(0, Number(row.prompt_tokens) || 0), Math.max(0, Number(row.completion_tokens) || 0),
      Math.max(0, Number(row.reasoning_tokens) || 0), Math.max(0, Number(row.prompt_cache_hit_tokens) || 0),
      Math.max(0, Number(row.prompt_cache_miss_tokens) || 0), Math.max(0, Number(row.total_tokens) || 0),
      String(row.finish_reason || ''), row.usage_available ? 1 : 0, String(row.usage_unknown_reason || ''),
      String(row.price_table_version || ''),
      numOrNull(row.estimated_cost_micros),
      numOrNull(row.actual_cost_micros),
      String(row.error_code || ''),
      state, numOrNull(row.reserved_cost_micros), String(row.request_hash || ''), settledAt,
      String(row.price_period || ''), String(row.cost_raw_units || ''),
    )
    return this.getUsage(row.call_id)
  }

  usageDto(row) {
    if (!row) return null
    return {
      ...row,
      success: Number(row.success) === 1,
      usage_available: Number(row.usage_available) === 1,
      state: String(row.state || 'SETTLED'),
      actual_cost_micros: row.actual_cost_micros === null ? null : Number(row.actual_cost_micros),
      estimated_cost_micros: row.estimated_cost_micros === null ? null : Number(row.estimated_cost_micros),
      reserved_cost_micros: row.reserved_cost_micros === null || row.reserved_cost_micros === undefined ? null : Number(row.reserved_cost_micros),
    }
  }

  getUsage(callId) {
    const row = this.db.prepare('SELECT * FROM ocb_usage WHERE call_id = ?').get(String(callId))
    return this.usageDto(row)
  }

  listUsage(runId, { limit = 500 } = {}) {
    return this.db.prepare('SELECT * FROM ocb_usage WHERE run_id = ? ORDER BY started_at ASC, call_id ASC LIMIT ?')
      .all(String(runId), Math.max(1, Math.min(5000, Number(limit) || 500)))
      .map((row) => this.usageDto(row))
  }

  /**
   * 用量汇总：尝试数 = 所有已落库尝试（含在途与未决），成功/失败只统计已结算行。
   * `spent_micros` 是预算判定用的"已占用"：
   *   已结算已知费用 + 已结算但未知/不完整用量的预占（estimated）+ 在途/未决尝试的预占（held）。
   * 任何一项都不得被当成 0——未知成本与未决请求都必须继续占额（NS-015/018）。
   */
  usageSummary(runId) {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' AND success = 1 THEN 1 ELSE 0 END), 0) AS succeeded,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' AND success = 0 THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(CASE WHEN state IN ('RESERVED', 'DISPATCHED') THEN 1 ELSE 0 END), 0) AS in_flight_calls,
        COALESCE(SUM(CASE WHEN state = 'UNRESOLVED' THEN 1 ELSE 0 END), 0) AS unresolved_calls,
        COALESCE(SUM(CASE WHEN state IN ('RESERVED', 'DISPATCHED', 'UNRESOLVED')
          THEN COALESCE(reserved_cost_micros, estimated_cost_micros, 0) ELSE 0 END), 0) AS held_cost_micros,
        COALESCE(SUM(CASE WHEN retry_index > 0 THEN 1 ELSE 0 END), 0) AS retried,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(prompt_cache_hit_tokens), 0) AS prompt_cache_hit_tokens,
        COALESCE(SUM(prompt_cache_miss_tokens), 0) AS prompt_cache_miss_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' THEN actual_cost_micros ELSE 0 END), 0) AS actual_cost_micros,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' AND actual_cost_micros IS NULL
          THEN COALESCE(estimated_cost_micros, 0) ELSE 0 END), 0) AS unverified_cost_micros,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' AND actual_cost_micros IS NULL THEN 1 ELSE 0 END), 0) AS unknown_cost_calls,
        COALESCE(SUM(CASE WHEN state = 'SETTLED' AND usage_available = 0 THEN 1 ELSE 0 END), 0) AS usage_missing_calls,
        MAX(retry_index) AS max_retry_index
      FROM ocb_usage WHERE run_id = ?
    `).get(String(runId))
    const calls = Number(row?.calls) || 0
    const actual = Number(row?.actual_cost_micros) || 0
    const unverified = Number(row?.unverified_cost_micros) || 0
    const held = Number(row?.held_cost_micros) || 0
    const inFlight = Number(row?.in_flight_calls) || 0
    const unresolved = Number(row?.unresolved_calls) || 0
    return {
      calls,
      succeeded: Number(row?.succeeded) || 0,
      failed: Number(row?.failed) || 0,
      in_flight_calls: inFlight,
      unresolved_calls: unresolved,
      pending_calls: inFlight + unresolved,
      retried: Number(row?.retried) || 0,
      prompt_tokens: Number(row?.prompt_tokens) || 0,
      completion_tokens: Number(row?.completion_tokens) || 0,
      reasoning_tokens: Number(row?.reasoning_tokens) || 0,
      prompt_cache_hit_tokens: Number(row?.prompt_cache_hit_tokens) || 0,
      prompt_cache_miss_tokens: Number(row?.prompt_cache_miss_tokens) || 0,
      total_tokens: Number(row?.total_tokens) || 0,
      actual_cost_micros: actual,
      unverified_cost_micros: unverified,
      held_cost_micros: held,
      unknown_cost_calls: Number(row?.unknown_cost_calls) || 0,
      usage_missing_calls: Number(row?.usage_missing_calls) || 0,
      max_retry_index: Number(row?.max_retry_index) || 0,
      // 预算判定用的"已占用"：真实费用 + 未知费用调用的估算预占 + 在途/未决尝试的预占（绝不当 0）。
      spent_micros: actual + unverified + held,
    }
  }

  countCalls(runId) {
    // 尝试数（含在途/未决）：调用上限按"尝试"计，失败与未知也必须占次数（NS-014/015）。
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ?').get(String(runId))
    return Number(row?.n) || 0
  }

  // ── 在途尝试预占与结算（NS-014 / NS-015 / NS-042）──────────────────────
  /**
   * 出站前同步完成「上限检查 + 预算检查 + 落库预占」：两个并发请求不可能同时挤过最后一个名额
   * （node:sqlite 同步语句之间没有让出点，检查与 INSERT 在同一同步区间内完成）。
   * 抛出的错误码与 engine 的既有门禁一致：API_CALL_LIMIT_REACHED / BUDGET_REACHED / BUDGET_EXCEEDED。
   */
  reserveAttempt(fields = {}) {
    const runId = String(fields.runId || '')
    if (!runId) throw Object.assign(new Error('reserveAttempt 需要 runId'), { code: 'RUN_ID_REQUIRED' })
    const callId = String(fields.callId || newId('call'))
    const apiCallLimit = Math.max(0, Number(fields.apiCallLimit) || 0)
    if (apiCallLimit > 0) {
      const used = this.countCalls(runId)
      if (used >= apiCallLimit) {
        const err = new Error(`已达到 API 调用次数上限（${apiCallLimit} 次）：已暂停，未发起新的付费调用`)
        err.code = 'API_CALL_LIMIT_REACHED'
        err.detail = { calls: used, api_call_limit: apiCallLimit }
        throw err
      }
    }
    // 按阶段计的次数上限（例如向导「章节计划」每阶段 24 次）：同样在出站前原子检查。
    const stageCallLimit = Math.max(0, Number(fields.stageCallLimit) || 0)
    if (stageCallLimit > 0) {
      const stageName = String(fields.stage || '')
      const usedStage = Number(this.db.prepare('SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ? AND stage = ?').get(runId, stageName)?.n) || 0
      if (usedStage >= stageCallLimit) {
        const err = new Error(`本阶段 ${stageName} 已达到调用次数上限（${stageCallLimit} 次）：未发起新的付费调用`)
        err.code = 'STAGE_CALL_LIMIT_REACHED'
        err.detail = { stage: stageName, used: usedStage, limit: stageCallLimit }
        throw err
      }
    }
    const reservedRaw = fields.reservedCostMicros
    const reserved = reservedRaw === null || reservedRaw === undefined || reservedRaw === ''
      ? null : Math.max(0, Math.ceil(Number(reservedRaw) || 0))
    const budgetLimit = Math.max(0, Number(fields.budgetLimitMicros) || 0)
    if (budgetLimit > 0 && reserved === null && fields.allowUnknownReserve !== true) {
      const err = new Error('无法证明本次调用在预算内（价格未知）：未发起新的付费调用')
      err.code = 'COST_UNVERIFIABLE'
      throw err
    }
    if (budgetLimit > 0 && reserved !== null) {
      const summary = this.usageSummary(runId)
      const spent = Number(summary.spent_micros) || 0
      if (spent + reserved > budgetLimit) {
        const pauseNear = fields.pauseNearBudget !== false
        const pause = pauseNear ? '（已暂停）' : ''
        const err = new Error(pauseNear
          ? `预算不足：已占用 ${formatCnyMoney(spent)} / 上限 ${formatCnyMoney(budgetLimit)}，下一次调用需预占 ${formatCnyMoney(reserved)}（已暂停）`
          : `预算已超限：${formatCnyMoney(spent)} + ${formatCnyMoney(reserved)} > ${formatCnyMoney(budgetLimit)}`)
        err.code = pauseNear ? 'BUDGET_REACHED' : 'BUDGET_EXCEEDED'
        err.detail = { spent_micros: spent, reserved_micros: reserved, budget_limit_micros: budgetLimit, pause }
        throw err
      }
    }
    const at = String(fields.startedAt || nowIso())
    this.db.prepare(`
      INSERT INTO ocb_usage (
        call_id, run_id, work_id, chapter_id, stage, channel, provider, model, reasoning_effort,
        started_at, finished_at, duration_ms, success, retry_index,
        prompt_tokens, completion_tokens, reasoning_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens,
        total_tokens, finish_reason, usage_available, usage_unknown_reason,
        price_table_version, estimated_cost_micros, actual_cost_micros, error_code,
        state, reserved_cost_micros, request_hash, settled_at, price_period, cost_raw_units
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0, 0, 0, 0, 0, '', 0, '', ?, ?, NULL, '', 'RESERVED', ?, ?, NULL, '', '')
    `).run(
      callId, runId, Number(fields.workId) || 0,
      fields.chapterId === null || fields.chapterId === undefined ? null : Number(fields.chapterId),
      String(fields.stage || ''), String(fields.channel || ''), String(fields.provider || ''), String(fields.model || ''),
      String(fields.reasoningEffort || ''), at, at, Math.max(0, Number(fields.retryIndex) || 0),
      String(fields.priceTableVersion || ''), reserved, reserved, String(fields.requestHash || ''),
    )
    return this.getUsage(callId)
  }

  /** 派发标记：必须在真正调用提供商之前落库。此后中断 = 可能已发送（UNRESOLVED），不得当未发送处理。 */
  markAttemptDispatched(callId) {
    const info = this.db.prepare("UPDATE ocb_usage SET state = 'DISPATCHED' WHERE call_id = ? AND state = 'RESERVED'")
      .run(String(callId || ''))
    return Number(info.changes) || 0
  }

  /**
   * 结算一次尝试：只能从 RESERVED / DISPATCHED（或核对时从 UNRESOLVED）进入 SETTLED，
   * 且只成功一次——重复调用返回既有行并标 `settled:false`（在途调用只结算一次，NS-042）。
   */
  settleAttempt(callId, row = {}, { allowUnresolved = false } = {}) {
    const id = String(callId || '')
    const current = this.getUsage(id)
    if (!current) throw Object.assign(new Error(`在途尝试不存在：${id}`), { code: 'ATTEMPT_NOT_FOUND' })
    if (current.state === 'SETTLED') return { settled: false, alreadySettled: true, usage: current }
    const allowed = allowUnresolved ? ['RESERVED', 'DISPATCHED', 'UNRESOLVED'] : ['RESERVED', 'DISPATCHED']
    if (!allowed.includes(String(current.state))) return { settled: false, alreadySettled: false, usage: current }
    const at = nowIso()
    const finishedAt = String(row.finished_at || at)
    const startedMs = Date.parse(String(current.started_at || ''))
    const duration = row.duration_ms !== undefined && row.duration_ms !== null
      ? Math.max(0, Number(row.duration_ms) || 0)
      : (Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0)
    const numOrNull = (v, fallback = null) => {
      if (v === undefined) return fallback
      if (v === null || v === '') return null
      const n = Number(v)
      return Number.isFinite(n) ? n : fallback
    }
    const estFallback = current.reserved_cost_micros ?? current.estimated_cost_micros ?? null
    const patch = {
      channel: row.channel === undefined ? current.channel : String(row.channel || ''),
      provider: row.provider === undefined ? current.provider : String(row.provider || ''),
      model: row.model === undefined ? current.model : String(row.model || ''),
      reasoning_effort: row.reasoning_effort === undefined ? current.reasoning_effort : String(row.reasoning_effort || ''),
      success: row.success === false ? 0 : 1,
      prompt_tokens: Math.max(0, Number(row.prompt_tokens) || 0),
      completion_tokens: Math.max(0, Number(row.completion_tokens) || 0),
      reasoning_tokens: Math.max(0, Number(row.reasoning_tokens) || 0),
      prompt_cache_hit_tokens: Math.max(0, Number(row.prompt_cache_hit_tokens) || 0),
      prompt_cache_miss_tokens: Math.max(0, Number(row.prompt_cache_miss_tokens) || 0),
      total_tokens: Math.max(0, Number(row.total_tokens) || 0),
      finish_reason: String(row.finish_reason || ''),
      usage_available: row.usage_available ? 1 : 0,
      usage_unknown_reason: String(row.usage_unknown_reason || ''),
      price_table_version: row.price_table_version === undefined ? current.price_table_version : String(row.price_table_version || ''),
      estimated_cost_micros: numOrNull(row.estimated_cost_micros, estFallback),
      actual_cost_micros: numOrNull(row.actual_cost_micros, null),
      error_code: String(row.error_code || ''),
      price_period: String(row.price_period || current.price_period || ''),
      cost_raw_units: String(row.cost_raw_units || current.cost_raw_units || ''),
    }
    const stateList = allowUnresolved ? "('RESERVED', 'DISPATCHED', 'UNRESOLVED')" : "('RESERVED', 'DISPATCHED')"
    const info = this.db.prepare(`
      UPDATE ocb_usage SET
        state = 'SETTLED', channel = ?, provider = ?, model = ?, reasoning_effort = ?, success = ?,
        finished_at = ?, duration_ms = ?, prompt_tokens = ?, completion_tokens = ?, reasoning_tokens = ?,
        prompt_cache_hit_tokens = ?, prompt_cache_miss_tokens = ?, total_tokens = ?, finish_reason = ?,
        usage_available = ?, usage_unknown_reason = ?, price_table_version = ?,
        estimated_cost_micros = ?, actual_cost_micros = ?, error_code = ?,
        price_period = ?, cost_raw_units = ?, settled_at = ?
      WHERE call_id = ? AND state IN ${stateList}
    `).run(
      patch.channel, patch.provider, patch.model, patch.reasoning_effort, patch.success,
      finishedAt, duration, patch.prompt_tokens, patch.completion_tokens, patch.reasoning_tokens,
      patch.prompt_cache_hit_tokens, patch.prompt_cache_miss_tokens, patch.total_tokens, patch.finish_reason,
      patch.usage_available, patch.usage_unknown_reason, patch.price_table_version,
      patch.estimated_cost_micros, patch.actual_cost_micros, patch.error_code,
      patch.price_period, patch.cost_raw_units, at, id,
    )
    const usage = this.getUsage(id)
    return { settled: Number(info.changes) === 1, alreadySettled: Number(info.changes) !== 1, usage }
  }

  /**
   * 释放一次**确定未发送**的预占：预占后、标记派发前被停止；或宿主明确报告通道不可用
   * （DSH 槽满/未安装，根本没发出请求）。删除该行 → 不占次数、不占预算、不留 usage 行。
   * 已派发的尝试默认不允许释放（结果未知只能走 UNRESOLVED 核对）；除非调用方明确
   * 知道请求未出站（`fromDispatched: true`）。
   */
  releaseAttempt(callId, { fromDispatched = false } = {}) {
    const states = fromDispatched ? "('RESERVED', 'DISPATCHED')" : "('RESERVED')"
    const info = this.db.prepare(`DELETE FROM ocb_usage WHERE call_id = ? AND state IN ${states}`).run(String(callId || ''))
    return Number(info.changes) || 0
  }

  listAttemptsByState(runId, states = ['DISPATCHED', 'UNRESOLVED']) {
    const list = states.map(() => '?').join(', ')
    return this.db.prepare(`SELECT * FROM ocb_usage WHERE run_id = ? AND state IN (${list}) ORDER BY started_at ASC, call_id ASC`)
      .all(String(runId || ''), ...states)
      .map((row) => this.usageDto(row))
  }

  /**
   * 服务重启后的在途尝试核对（NS-015）：
   *   · RESERVED（已预占但未标记派发 → 确定未发送）→ 释放（删除行，恢复为可重试）；
   *   · DISPATCHED（已派发、结果未知）→ 标为 UNRESOLVED：保留预占、保留调用次数、成本保持未知。
   * 调用方（engine.recover）在 unresolved > 0 时必须暂停该 run 等作者核对，不得自动重发。
   */
  recoverPendingAttempts(runId) {
    const id = String(runId || '')
    const reserved = this.listAttemptsByState(id, ['RESERVED'])
    let released = 0
    for (const row of reserved) released += this.releaseAttempt(row.call_id)
    const dispatched = this.listAttemptsByState(id, ['DISPATCHED'])
    for (const row of dispatched) {
      this.db.prepare(`
        UPDATE ocb_usage SET state = 'UNRESOLVED', usage_unknown_reason = 'PENDING_RECONCILE', error_code = 'PENDING_RECONCILE'
        WHERE call_id = ? AND state = 'DISPATCHED'
      `).run(row.call_id)
    }
    const unresolved = this.listAttemptsByState(id, ['UNRESOLVED'])
    return { released, moved: dispatched.length, unresolved: unresolved.length, unresolved_calls: unresolved }
  }

  // ── 自动决策账本 ────────────────────────────────────────────────────────
  addDecision({ runId, chapterId = null, decision, reason = '', automationScope = '', evidenceRefs = [], inputHash = '', outputHash = '' }) {
    const at = nowIso()
    const info = this.db.prepare(`
      INSERT INTO ocb_decisions (run_id, chapter_id, decision, reason, automation_scope, evidence_refs, input_hash, output_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(String(runId), chapterId === null ? null : Number(chapterId), String(decision), String(reason || ''),
      String(automationScope || ''), JSON.stringify(Array.isArray(evidenceRefs) ? evidenceRefs : []),
      String(inputHash || ''), String(outputHash || ''), at)
    return Number(info.lastInsertRowid) || 0
  }

  listDecisions(runId) {
    return this.db.prepare('SELECT * FROM ocb_decisions WHERE run_id = ? ORDER BY id ASC').all(String(runId)).map((row) => ({
      ...row,
      evidence_refs: parseJson(row.evidence_refs, []),
    }))
  }

  // ── 章节提交回执（anti-drift P0-3）────────────────────────────────────────
  // 回执是"正文/状态/游标在同一个事务里一起落地"的唯一证据。它的读写必须发生在
  // **同一个事务、同一个连接**里：跨连接读回执会让"已提交"与"看到已提交"之间出现窗口。
  loadCommitReceipt(key) {
    const row = this.db.prepare('SELECT * FROM ocb_commits WHERE key = ?').get(String(key || ''))
    if (!row) return null
    return {
      key: row.key,
      run_id: row.run_id,
      chapter_id: Number(row.chapter_id) || 0,
      digest: row.digest,
      chapter_number: Number(row.chapter_number) || 0,
      text_sha256: row.text_sha256,
      stored_html_sha256: row.stored_html_sha256,
      request_sha256: row.request_sha256,
      context_sha256: row.context_sha256,
      context_id: row.context_id,
      contract_revision: row.contract_revision,
      consent_hash: row.consent_hash,
      gate_status: row.gate_status,
      required_checks: parseJson(row.required_checks, []),
      applied_proposals: parseJson(row.applied_proposals, []),
      created_at: row.created_at,
      detail: parseJson(row.detail_json, {}),
    }
  }

  /**
   * 写入回执。key 已存在时**不覆盖**：幂等冲突必须由调用方在事务内显式判定
   * （先 `loadCommitReceipt` 比对 digest，再决定"回放"还是"冲突"）。
   *
   * `detail_json` 必须一起落库：回放时调用方要从回执里取 `version_id` 等派生信息，
   * 不落库的话"回放"只能返回一个空 detail，提交步骤里就会出现 version_id=null
   * ——看起来像"没写进版本表"，实际只是回执丢了细节。
   */
  saveCommitReceipt(receipt) {
    const at = nowIso()
    const info = this.db.prepare(`
      INSERT INTO ocb_commits (
        key, run_id, chapter_id, digest, chapter_number, text_sha256, stored_html_sha256,
        request_sha256, context_sha256, context_id, contract_revision, consent_hash,
        gate_status, required_checks, applied_proposals, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(receipt.key), String(receipt.run_id), Number(receipt.chapter_id) || 0,
      String(receipt.digest), Number(receipt.chapter_number) || 0,
      String(receipt.text_sha256 || ''), String(receipt.stored_html_sha256 || ''),
      String(receipt.request_sha256 || ''), String(receipt.context_sha256 || ''),
      String(receipt.context_id || ''), String(receipt.contract_revision || ''),
      String(receipt.consent_hash || ''), String(receipt.gate_status || ''),
      JSON.stringify(Array.isArray(receipt.required_checks) ? receipt.required_checks : []),
      JSON.stringify(Array.isArray(receipt.applied_proposals) ? receipt.applied_proposals : []),
      JSON.stringify(receipt.detail && typeof receipt.detail === 'object' ? receipt.detail : {}),
      at,
    )
    return Number(info.lastInsertRowid) || 0
  }

  listCommitReceipts(runId) {
    return this.db.prepare('SELECT key, chapter_id, chapter_number, text_sha256, stored_html_sha256, created_at FROM ocb_commits WHERE run_id = ? ORDER BY chapter_number ASC, created_at ASC')
      .all(String(runId))
  }

  countCommitReceipts(runId) {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ocb_commits WHERE run_id = ?').get(String(runId))
    return Number(row?.n) || 0
  }

  // ── 导出产物 ────────────────────────────────────────────────────────────
  addExport(record) {
    const info = this.db.prepare(`
      INSERT INTO ocb_exports (run_id, format, path, sha256, producer, tool_version, format_ok, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(String(record.run_id), String(record.format), String(record.path), String(record.sha256),
      String(record.producer || ''), String(record.tool_version || ''), record.format_ok ? 1 : 0,
      Math.max(0, Number(record.bytes) || 0), nowIso())
    return Number(info.lastInsertRowid) || 0
  }

  listExports(runId) {
    return this.db.prepare('SELECT * FROM ocb_exports WHERE run_id = ? ORDER BY id ASC').all(String(runId)).map((row) => ({
      ...row,
      format_ok: Number(row.format_ok) === 1,
      bytes: Number(row.bytes) || 0,
    }))
  }
}

export { publicRun, parseJson }
