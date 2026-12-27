#!/usr/bin/env node
/**
 * 一键成书 · 事实账本持久化（ocb_fact_ledger 表读写；P0-1）。
 *
 * 为什么单独一张表：`story_prop_states` 是作者手工登记的道具端点，`story_facts` / 时态世界线
 * 是"作者确认后才生效"的授权模型（pending binding）。一键成书的跨章事实账本要的是
 * "随正文同事务落库、按 work_id/run_id 归属、有逐字证据、冲突挂 pending_author" 的语义——
 * 混用会把作者确认语义搅乱（绝不能在 OCB 里自动确认 temporal 绑定）。
 *
 * 纪律：
 *   · 同步 API、接受 db handle（commit.mjs 的 withTx 事务内调用；也兼容独立调用）；
 *   · 不写其它表；表不存在时让 SQLite 报错，不静默吞；
 *   · 条目形状与 fact-ledger.mjs 的 Entry 完全一致，不增字段；
 *   · 唯一键 = (work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status)：
 *     同一实体在同一章同一句引文里的 effective 事实与新值 pending_author 可以并存，
 *     不同 value/status 之间绝不会 ON CONFLICT 静默覆盖；
 *   · 写操作幂等：同一唯一键（同值同状态）upsert 只更新非身份元数据；entries 内部的
 *     完全同身份条目先去重，inserted 反映实际写入行数。
 *
 * 接口冻结文档：.dsh/tmp/ocb-opt-plan/handoff/fact-ledger-interface.md
 */
import {
  FactLedgerError,
  FACT_LEDGER_KINDS,
  FACT_LEDGER_STATUSES,
  factEntryId,
} from './fact-ledger.mjs'

export const FACT_LEDGER_TABLE = 'ocb_fact_ledger'

const trimStr = (v) => String(v == null ? '' : v).trim()
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

function nowOr(now) {
  if (typeof now === 'function') return String(now() || '')
  if (typeof now === 'string' && now) return now
  return new Date().toISOString()
}

function assertDb(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new FactLedgerError('FL_DB_INVALID', '需要 sqlite 连接（db handle）', { reason: 'DB_REQUIRED' })
  }
}

function normalizeScope(scope = {}) {
  const workId = Number(scope?.workId)
  if (!Number.isSafeInteger(workId) || workId <= 0) {
    throw new FactLedgerError('FL_SCOPE_INVALID', 'workId 必须是正整数', { reason: 'WORK_ID_REQUIRED' })
  }
  const rawRun = scope?.runId
  const runId = rawRun === undefined || rawRun === null ? '' : String(rawRun).trim()
  return { workId, runId }
}

function isJsonValue(value, topLevel = true) {
  if (value === null) return !topLevel
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => item !== undefined && isJsonValue(item, false))
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (value[key] === undefined || !isJsonValue(value[key], false)) return false
    }
    return true
  }
  return false
}

function normalizeEntryForStore(raw, index, nowIso) {
  const fail = (reason, message) => {
    throw new FactLedgerError('FL_ENTRY_INVALID', message, { index, reason })
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_ENTRY', `entries[${index}] 必须是对象`)
  const kind = trimStr(raw.kind)
  if (!FACT_LEDGER_KINDS.includes(kind)) fail('UNKNOWN_KIND', `entries[${index}].kind 未知：${kind || '(空)'}`)
  const subject = trimStr(raw.subject)
  const attribute = trimStr(raw.attribute)
  if (!subject || !attribute) fail('MISSING_FIELD', `entries[${index}] 缺少 subject/attribute`)
  const statusRaw = raw.status === undefined || raw.status === null || raw.status === '' ? 'effective' : trimStr(raw.status)
  if (!FACT_LEDGER_STATUSES.includes(statusRaw)) fail('INVALID_STATUS', `entries[${index}].status 未知：${statusRaw}`)
  if (!isJsonValue(raw.value)) fail('INVALID_VALUE', `entries[${index}].value 必须是纯 JSON 值`)
  const chapterId = Number(raw.chapter_id)
  if (!Number.isSafeInteger(chapterId) || chapterId < 0) fail('INVALID_CHAPTER', `entries[${index}].chapter_id 必须是非负整数`)
  const quote = trimStr(raw.evidence?.quote)
  if (!quote) fail('EVIDENCE_REQUIRED', `entries[${index}] 缺少 evidence.quote`)
  const offsetRaw = Number(raw.evidence?.offset)
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.trunc(offsetRaw)) : 0
  return {
    id: trimStr(raw.id) || factEntryId(kind, subject, attribute),
    kind,
    subject,
    attribute,
    value: raw.value,
    chapter_id: chapterId,
    evidence: { quote, offset },
    status: statusRaw,
    updated_at: trimStr(raw.updated_at) || nowIso,
  }
}

/** 稳定 JSON 序列化（对象键排序）：让同值不同键序的记录共享同一存储身份。 */
function stableValueJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableValueJson).join(',')}]`
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableValueJson(value[k])}`).join(',')}}`
}

/**
 * 存储唯一身份 = (entry_id, chapter_id, evidence_quote, value_json, status)。
 * 与 db.js 的 ux_ocb_fact_ledger_entry 唯一索引同口径。
 */
function storageKeyOf(entry, valueJson = stableValueJson(entry.value)) {
  return `${entry.id}\u0000${entry.chapter_id}\u0000${entry.evidence.quote}\u0000${valueJson}\u0000${entry.status}`
}

function dedupeForStorage(entries) {
  const seen = new Set()
  const out = []
  for (const entry of entries) {
    const key = storageKeyOf(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function mapRow(row) {
  let value = null
  try {
    value = JSON.parse(String(row.value_json))
  } catch {
    value = String(row.value_json)
  }
  return {
    id: String(row.entry_id),
    kind: String(row.kind),
    subject: String(row.subject),
    attribute: String(row.attribute),
    value,
    chapter_id: Number(row.chapter_id) || 0,
    evidence: { quote: String(row.evidence_quote || ''), offset: Number(row.evidence_offset) || 0 },
    status: String(row.status),
    updated_at: String(row.updated_at || ''),
  }
}

/**
 * 写操作原子性：已在事务内（commit.mjs 的 withTx / db.js 的 withTransaction）就直接执行，
 * 否则自己包一层 BEGIN IMMEDIATE/COMMIT；失败回滚并原样抛出。
 */
function runAtomic(db, fn) {
  if (db.isTransaction === true) return fn()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    try { db.exec('ROLLBACK') } catch (_) { /* 事务可能已被 SQLite 自动回滚 */ }
    throw e
  }
}

/**
 * 读取账本条目（Entry 形状；value 已还原为 JSON）。
 * @param {object} db
 * @param {{ workId:number, runId?:string, status?:string|null, chapterId?:number|null, kind?:string|null }} scope
 * @returns {object[]}
 */
export function loadLedgerEntries(db, opts = {}) {
  assertDb(db)
  const { workId, runId } = normalizeScope(opts)
  const where = ['work_id = ?', 'run_id = ?']
  const params = [workId, runId]
  if (opts.status !== undefined && opts.status !== null && opts.status !== '') {
    const status = trimStr(opts.status)
    if (!FACT_LEDGER_STATUSES.includes(status)) {
      throw new FactLedgerError('FL_ENTRY_INVALID', `未知 status：${status}`, { reason: 'INVALID_STATUS' })
    }
    where.push('status = ?')
    params.push(status)
  }
  if (opts.chapterId !== undefined && opts.chapterId !== null && opts.chapterId !== '') {
    where.push('chapter_id = ?')
    params.push(Number(opts.chapterId) || 0)
  }
  if (opts.kind !== undefined && opts.kind !== null && opts.kind !== '') {
    const kind = trimStr(opts.kind)
    if (!FACT_LEDGER_KINDS.includes(kind)) {
      throw new FactLedgerError('FL_ENTRY_INVALID', `未知 kind：${kind}`, { reason: 'UNKNOWN_KIND' })
    }
    where.push('kind = ?')
    params.push(kind)
  }
  const rows = db.prepare(`SELECT * FROM ${FACT_LEDGER_TABLE} WHERE ${where.join(' AND ')} ORDER BY chapter_id ASC, id ASC`).all(...params)
  return rows.map(mapRow)
}

/**
 * 写入（upsert）条目：唯一键 (work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status) 冲突时只更新
 * 非身份元数据（offset/updated_at）。同实体同章同引文但不同 value/status 是两条独立记录，绝不覆盖。
 * @returns {{ ok:true, count:number, deduped:number }}
 */
export function insertLedgerEntries(db, opts = {}) {
  assertDb(db)
  const { workId, runId } = normalizeScope(opts)
  const rawEntries = opts.entries === undefined ? [] : opts.entries
  if (!Array.isArray(rawEntries)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'entries 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  const nowIso = nowOr(opts.now)
  const normalized = rawEntries.map((raw, index) => normalizeEntryForStore(raw, index, nowIso))
  const entries = dedupeForStorage(normalized)
  runAtomic(db, () => {
    const stmt = db.prepare(`
      INSERT INTO ${FACT_LEDGER_TABLE} (
        work_id, run_id, entry_id, kind, subject, attribute, value_json,
        chapter_id, evidence_quote, evidence_offset, status, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status) DO UPDATE SET
        kind = excluded.kind,
        subject = excluded.subject,
        attribute = excluded.attribute,
        evidence_offset = excluded.evidence_offset,
        updated_at = excluded.updated_at
    `)
    for (const entry of entries) {
      stmt.run(
        workId, runId, entry.id, entry.kind, entry.subject, entry.attribute,
        stableValueJson(entry.value), entry.chapter_id, entry.evidence.quote, entry.evidence.offset,
        entry.status, entry.updated_at, nowIso,
      )
    }
  })
  return { ok: true, count: entries.length, deduped: normalized.length - entries.length }
}

/**
 * 整体替换某作用域（work+run）的账本：先删后写，同一事务；空数组 = 清空。
 * 供 commit 事务内在 mergeLedger 之后落最终账本。entries 完全同身份先按唯一键去重，
 * inserted 等于实际写入行数（不是入参数组长度）。
 * @returns {{ ok:true, deleted:number, inserted:number, deduped:number }}
 */
export function replaceLedgerEntries(db, opts = {}) {
  assertDb(db)
  const { workId, runId } = normalizeScope(opts)
  const rawEntries = opts.entries === undefined ? [] : opts.entries
  if (!Array.isArray(rawEntries)) {
    throw new FactLedgerError('FL_INPUT_INVALID', 'entries 必须是数组', { reason: 'ENTRIES_NOT_ARRAY' })
  }
  const nowIso = nowOr(opts.now)
  const normalized = rawEntries.map((raw, index) => normalizeEntryForStore(raw, index, nowIso))
  const entries = dedupeForStorage(normalized)
  let deleted = 0
  runAtomic(db, () => {
    const info = db.prepare(`DELETE FROM ${FACT_LEDGER_TABLE} WHERE work_id = ? AND run_id = ?`).run(workId, runId)
    deleted = Number(info.changes) || 0
    if (!entries.length) return
    const stmt = db.prepare(`
      INSERT INTO ${FACT_LEDGER_TABLE} (
        work_id, run_id, entry_id, kind, subject, attribute, value_json,
        chapter_id, evidence_quote, evidence_offset, status, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status) DO UPDATE SET
        kind = excluded.kind,
        subject = excluded.subject,
        attribute = excluded.attribute,
        evidence_offset = excluded.evidence_offset,
        updated_at = excluded.updated_at
    `)
    for (const entry of entries) {
      stmt.run(
        workId, runId, entry.id, entry.kind, entry.subject, entry.attribute,
        stableValueJson(entry.value), entry.chapter_id, entry.evidence.quote, entry.evidence.offset,
        entry.status, entry.updated_at, nowIso,
      )
    }
  })
  return { ok: true, deleted, inserted: entries.length, deduped: normalized.length - entries.length }
}

/**
 * 更新条目状态（作者确认 pending_author → effective / superseded 的出口）。
 * 指定 chapterId / evidenceQuote / value / fromStatus 可精确锁定某一行（同 entry_id 可能有多行：
 * 不同章、不同引文或不同 value/status）；都不指定则改该 entryId 的所有行（向后兼容）。
 * @returns {{ ok:true, updated:number }}
 */
export function setLedgerEntryStatus(db, opts = {}) {
  assertDb(db)
  const { workId, runId } = normalizeScope(opts)
  const entryId = trimStr(opts.entryId)
  if (!entryId) throw new FactLedgerError('FL_ENTRY_INVALID', 'entryId 必填', { reason: 'MISSING_FIELD' })
  const status = trimStr(opts.status)
  if (!FACT_LEDGER_STATUSES.includes(status)) {
    throw new FactLedgerError('FL_ENTRY_INVALID', `未知 status：${status || '(空)'}`, { reason: 'INVALID_STATUS' })
  }
  const updatedAt = trimStr(opts.updatedAt) || nowOr(opts.now)
  const where = ['work_id = ?', 'run_id = ?', 'entry_id = ?']
  const params = [workId, runId, entryId]
  if (opts.chapterId !== undefined && opts.chapterId !== null && opts.chapterId !== '') {
    where.push('chapter_id = ?')
    params.push(Number(opts.chapterId) || 0)
  }
  if (opts.evidenceQuote !== undefined && opts.evidenceQuote !== null) {
    where.push('evidence_quote = ?')
    params.push(trimStr(opts.evidenceQuote))
  }
  if (opts.value !== undefined) {
    where.push('value_json = ?')
    params.push(stableValueJson(opts.value))
  }
  if (opts.fromStatus !== undefined && opts.fromStatus !== null && opts.fromStatus !== '') {
    const fromStatus = trimStr(opts.fromStatus)
    if (!FACT_LEDGER_STATUSES.includes(fromStatus)) {
      throw new FactLedgerError('FL_ENTRY_INVALID', `未知 fromStatus：${fromStatus}`, { reason: 'INVALID_STATUS' })
    }
    where.push('status = ?')
    params.push(fromStatus)
  }
  const info = db.prepare(`UPDATE ${FACT_LEDGER_TABLE} SET status = ?, updated_at = ? WHERE ${where.join(' AND ')}`)
    .run(status, updatedAt, ...params)
  return { ok: true, updated: Number(info.changes) || 0 }
}

/** 统计条目数（可按 status 过滤）。 */
export function countLedgerEntries(db, opts = {}) {
  assertDb(db)
  const { workId, runId } = normalizeScope(opts)
  const where = ['work_id = ?', 'run_id = ?']
  const params = [workId, runId]
  if (opts.status !== undefined && opts.status !== null && opts.status !== '') {
    const status = trimStr(opts.status)
    if (!FACT_LEDGER_STATUSES.includes(status)) {
      throw new FactLedgerError('FL_ENTRY_INVALID', `未知 status：${status}`, { reason: 'INVALID_STATUS' })
    }
    where.push('status = ?')
    params.push(status)
  }
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${FACT_LEDGER_TABLE} WHERE ${where.join(' AND ')}`).get(...params)
  return Number(row?.n) || 0
}

/**
 * 绑定 db 与时钟的工厂：M5 在 server.js / commit 接线里可以直接拿一组绑好的方法。
 */
export function createFactLedgerStore(db, { now = () => new Date().toISOString() } = {}) {
  assertDb(db)
  const nowFn = typeof now === 'function' ? now : () => nowOr(now)
  return {
    loadLedgerEntries: (args = {}) => loadLedgerEntries(db, args),
    insertLedgerEntries: (args = {}) => insertLedgerEntries(db, { ...args, now: args.now !== undefined ? args.now : nowFn }),
    replaceLedgerEntries: (args = {}) => replaceLedgerEntries(db, { ...args, now: args.now !== undefined ? args.now : nowFn }),
    setLedgerEntryStatus: (args = {}) => setLedgerEntryStatus(db, { ...args, now: args.now !== undefined ? args.now : nowFn }),
    countLedgerEntries: (args = {}) => countLedgerEntries(db, args),
  }
}
