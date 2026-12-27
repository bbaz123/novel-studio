import { createHash } from 'node:crypto'
import { outlineOf, stageRanges } from '../../ai/one-click-book/autopilot/outline.mjs'

/** 作者侧章节→剧情线挂靠路由。所有写入都要求同源作者请求，并保留可恢复备份。 */
export function createOutlineBindingRoutes(deps = {}) {
  const { prepare, sendJSON, sendError, readBody, withTransaction, parsePositiveInt, touchWork, isAgentRequest } = deps
  for (const [name, fn] of Object.entries({ prepare, sendJSON, sendError, readBody, withTransaction, parsePositiveInt, touchWork, isAgentRequest })) {
    if (typeof fn !== 'function') throw new Error(`createOutlineBindingRoutes 缺少依赖函数：${name}`)
  }
  const now = () => new Date().toISOString()
  const ensureBackupTable = () => prepare(`CREATE TABLE IF NOT EXISTS outline_binding_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL,
    backup_json TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`).run()
  const bodyOf = async (req) => {
    const value = await readBody(req)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }
  const workAndOutline = (workId) => {
    if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return null
    return outlineOf({ prepare }, workId)
  }
  const fingerprintOf = (outline, assignments = null) => {
    const rows = (outline.rows || []).map((r, i) => ({ id: Number(r.chapter_id || r.id), index: Number(r.index) || i + 1, plotline_id: Number(assignments?.get?.(Number(r.chapter_id || r.id)) ?? r.plotline_id) || 0 }))
    return createHash('sha256').update(JSON.stringify({ work_id: outline.work_id, lines: outline.lines.map(l => l.id), rows })).digest('hex')
  }
  const planAssignments = (outline) => {
    const lines = outline.lines || []
    const chapters = outline.rows || []
    const usable = lines.filter(l => Number(l.id) > 0)
    const out = new Map()
    const unbound = chapters.filter(c => !(Number(c.plotline_id) > 0))
    if (!usable.length) return out
    const per = Math.floor(unbound.length / usable.length)
    const remainder = unbound.length - per * usable.length
    let cursor = 0
    usable.forEach((line, lineIndex) => {
      const count = per + (lineIndex < remainder ? 1 : 0)
      for (let i = 0; i < count; i += 1) {
        const row = unbound[cursor++]
        if (row) out.set(Number(row.chapter_id), Number(line.id))
      }
    })
    return out
  }
  const rangesFor = (outline, assignments) => {
    const rows = (outline.rows || []).map((r) => ({ ...r, plotline_id: assignments.get(Number(r.chapter_id)) ?? (Number(r.plotline_id) || 0) }))
    return stageRanges(rows).map(r => ({ ...r, id: Number(r.id) || 0 }))
  }

  async function handle({ req, res, method, segments = [], query = {} } = {}) {
    // 章节计划采纳：模型候选只写入作者确认过的细纲字段，不直接改正文。
    if (segments[1] === 'novel' && segments[2] === 'chapter-plan' && segments[3] === 'apply' && method === 'POST') {
      if (isAgentRequest(req)) { sendError(res, 403, '章节计划采纳是作者侧动作，不接受模型通道'); return true }
      const payload = await bodyOf(req)
      const workId = parsePositiveInt(payload.work_id)
      const items = Array.isArray(payload.items) ? payload.items : []
      if (workId === null || !items.length) { sendError(res, 400, '缺少 work_id 或 items'); return true }
      const outline = workAndOutline(workId)
      if (!outline) { sendError(res, 404, `作品不存在（work_id=${workId}）`); return true }
      const byId = new Map(outline.rows.map(r => [Number(r.chapter_id), r]))
      const byIndex = new Map(outline.rows.map(r => [Number(r.index), r]))
      const normalized = []
      for (const item of items) {
        const row = Number(item.chapter_id) > 0 ? byId.get(Number(item.chapter_id)) : byIndex.get(Number(item.index))
        if (!row || (item.index !== undefined && Number(item.index) !== Number(row.index))) {
          sendError(res, 400, `章节不属于作品或章号不一致：${item.chapter_id || item.index || '?'}`)
          return true
        }
        if (!String(item.goal || '').trim()) { sendError(res, 400, `第 ${row.index} 章缺少目标`); return true }
        normalized.push({ row, goal: String(item.goal).trim().slice(0,240), must_include: String(item.must_include || '').trim().slice(0,600), hook: String(item.hook || '').trim().slice(0,200) })
      }
      const updated = withTransaction(() => {
        let n = 0
        for (const item of normalized) {
          const detail = (() => { try { const v = JSON.parse(String(item.row.detail_json || '{}')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} } catch { return {} } })()
          const next = { ...detail, goal: item.goal, ...(item.must_include ? { must_include: item.must_include } : {}), ...(item.hook ? { hook: item.hook } : {}) }
          const info = prepare('UPDATE chapters SET detail_json = ? WHERE id = ? AND work_id = ?').run(JSON.stringify(next), item.row.chapter_id, workId)
          n += Number(info.changes) || 0
        }
        return n
      })
      touchWork(workId)
      sendJSON(res, 200, { ok: true, work_id: workId, updated })
      return true
    }
    if (segments[1] !== 'plotlines') return false
    const sub = segments[2]
    if (!['auto-bind-chapters', 'bind-chapters', 'restore-bindings'].includes(sub)) return false
    if (method !== 'POST') { sendError(res, 405, '章节挂靠只支持 POST'); return true }
    if (isAgentRequest(req)) { sendError(res, 403, '章节挂靠是作者侧编排，不接受模型通道'); return true }
    const payload = await bodyOf(req)
    const workId = parsePositiveInt(payload.work_id)
    if (workId === null) { sendError(res, 400, '缺少 work_id（正整数）'); return true }
    const outline = workAndOutline(workId)
    if (!outline) { sendError(res, 404, `作品不存在（work_id=${workId}）`); return true }
    ensureBackupTable()

    if (sub === 'restore-bindings') {
      if (payload.confirmed !== true) { sendError(res, 400, '恢复挂靠需要 confirmed=true'); return true }
      const backup = prepare('SELECT * FROM outline_binding_backups WHERE work_id = ? ORDER BY id DESC LIMIT 1').get(workId)
      if (!backup) { sendError(res, 404, '没有可恢复的挂靠备份'); return true }
      const snapshot = JSON.parse(String(backup.backup_json || '[]'))
      const updated = withTransaction(() => {
        let n = 0
        for (const row of snapshot) {
          const info = prepare('UPDATE chapters SET plotline_id = ? WHERE id = ? AND work_id = ?').run(row.plotline_id || null, row.chapter_id, workId)
          n += Number(info.changes) || 0
        }
        return n
      })
      touchWork(workId)
      sendJSON(res, 200, { ok: true, work_id: workId, restored: updated, backup_id: backup.id })
      return true
    }

    if (sub === 'bind-chapters') {
      const items = Array.isArray(payload.items) ? payload.items : []
      if (!items.length) { sendError(res, 400, 'items 不能为空'); return true }
      const ranges = []
      const seen = new Set()
      for (const item of items) {
        const from = Number(item.from_index), to = Number(item.to_index), line = Number(item.plotline_id)
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || !Number.isInteger(line) || line < 1) { sendError(res, 400, '挂靠区间或剧情线编号不合法'); return true }
        if (seen.has(line)) { sendError(res, 400, '同一剧情线不能提交重复区间'); return true }
        seen.add(line)
        if (!outline.lines.some(l => Number(l.id) === line)) { sendError(res, 400, `剧情线 ${line} 不属于作品 ${workId}`); return true }
        ranges.push({ from, to, id: line })
      }
      ranges.sort((a, b) => a.from - b.from)
      for (let i = 1; i < ranges.length; i += 1) if (ranges[i].from <= ranges[i - 1].to) { sendError(res, 400, '挂靠区间不能重叠'); return true }
      const max = outline.rows.length
      if (ranges.some(r => r.to > max)) { sendError(res, 400, `章节范围不能超过本书总章数 ${max}`); return true }
      if (payload.dry_run !== false) { sendJSON(res, 200, { ok: true, dry_run: true, work_id: workId, ranges, updated: ranges.reduce((n, r) => n + r.to - r.from + 1, 0) }); return true }
      const before = outline.rows.map(r => ({ chapter_id: r.chapter_id, plotline_id: r.plotline_id || null }))
      const updated = withTransaction(() => {
        let n = 0
        for (const r of ranges) {
          for (const ch of outline.rows.filter(c => c.index >= r.from && c.index <= r.to)) {
            const info = prepare('UPDATE chapters SET plotline_id = ? WHERE id = ? AND work_id = ?').run(r.id, ch.chapter_id, workId)
            n += Number(info.changes) || 0
          }
        }
        return n
      })
      prepare('INSERT INTO outline_binding_backups(work_id,backup_json,fingerprint,created_at) VALUES(?,?,?,?)').run(workId, JSON.stringify(before), fingerprintOf(outline), now())
      touchWork(workId)
      sendJSON(res, 200, { ok: true, work_id: workId, updated, ranges })
      return true
    }

    const assignments = planAssignments(outline)
    const fingerprint = fingerprintOf(outline, assignments)
    const currentFingerprint = fingerprintOf(outline, new Map(outline.rows.map(r => [Number(r.chapter_id), Number(r.plotline_id) || 0])))
    const updates = [...assignments.entries()].filter(([chapterId, lineId]) => {
      const row = outline.rows.find(r => Number(r.chapter_id) === Number(chapterId))
      return row && Number(row.plotline_id) !== Number(lineId)
    })
    const ranges = rangesFor(outline, assignments)
    if (payload.dry_run !== false) {
      sendJSON(res, 200, { ok: true, dry_run: true, work_id: workId, updated: updates.length, fingerprint, current_fingerprint: currentFingerprint, ranges })
      return true
    }
    if (payload.fingerprint && String(payload.fingerprint) !== fingerprintOf(outline, assignments)) {
      sendError(res, 409, '章节编排在预览后已变化，请重新预览', { code: 'OUTLINE_FINGERPRINT_MISMATCH' })
      return true
    }
    const before = outline.rows.map(r => ({ chapter_id: r.chapter_id, plotline_id: r.plotline_id || null }))
    const updated = withTransaction(() => {
      let n = 0
      for (const [chapterId, lineId] of assignments) {
        n += Number(prepare('UPDATE chapters SET plotline_id = ? WHERE id = ? AND work_id = ?').run(lineId, chapterId, workId).changes) || 0
      }
      return n
    })
    prepare('INSERT INTO outline_binding_backups(work_id,backup_json,fingerprint,created_at) VALUES(?,?,?,?)').run(workId, JSON.stringify(before), fingerprint, now())
    touchWork(workId)
    sendJSON(res, 200, { ok: true, work_id: workId, dry_run: false, updated, fingerprint, ranges })
    return true
  }
  return { handle }
}
