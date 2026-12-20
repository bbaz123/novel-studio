#!/usr/bin/env node
/**
 * 一键成书 · 把"已确认的向导/候选"写进正式 SQLite 作品库。
 *
 * 边界（与方案 §5/§7 一致）：
 *   · 本模块**只**在作者显式确认后调用（新建作品确认、候选确认、补齐动作）；
 *   · 写入的都是正式表（works / volumes / chapters / world_entries / characters /
 *     character_relations / plotlines / terms / writing_redlines / author_samples /
 *     author_intents / chapter_contracts），不建"平行书库"；
 *   · 不写正文（chapters.content 保持空，等引擎逐章写入）；
 *   · 不写故事状态正典（事件/记忆必须走提案）。
 *
 * 事务由调用方提供（withTx），本模块不自行 BEGIN/COMMIT。
 */

import { createHash } from 'node:crypto'

function sha256Text(text) {
  return createHash('sha256').update(String(text || '')).digest('hex')
}

function s(v, max = 4000) {
  return String(v === undefined || v === null ? '' : v).replace(/\u0000/g, '').slice(0, max)
}

function n(v, fallback = 0) {
  const x = Number(v)
  return Number.isFinite(x) ? x : fallback
}

function nowIso() {
  return new Date().toISOString()
}

/** 标题占位：作者没给章节名时仍要有稳定标题（后续引擎可覆盖）。 */
export function placeholderChapterTitle(index) {
  return `第 ${index} 章`
}

export function nextPosition(db, table, workId) {
  const row = db.prepare(`SELECT COALESCE(MAX(position), 0) AS p FROM ${table} WHERE work_id = ?`).get(Number(workId))
  return (Number(row?.p) || 0) + 1
}

export function insertWorldEntries(db, workId, entries = []) {
  const insert = db.prepare(`
    INSERT INTO world_entries (work_id, title, content, keywords, is_pinned, priority, position, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  let created = 0
  let position = nextPosition(db, 'world_entries', workId)
  const at = nowIso()
  for (const entry of entries) {
    const title = s(entry?.title, 120).trim()
    if (!title) continue
    insert.run(Number(workId), title, s(entry?.content), s(entry?.keywords, 300), 0,
      Math.max(0, Math.min(100, n(entry?.priority, 50))), position, at, at)
    position += 1
    created += 1
  }
  return created
}

export function insertTerms(db, workId, entries = []) {
  const insert = db.prepare(`
    INSERT INTO terms (work_id, title, content, tags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  let created = 0
  const at = nowIso()
  for (const entry of entries) {
    const title = s(entry?.title || entry?.name, 120).trim()
    if (!title) continue
    insert.run(Number(workId), title, s(entry?.content || entry?.description), s(entry?.tags || entry?.keywords, 300), at, at)
    created += 1
  }
  return created
}

/** 解析 "A→B:关系" / "A -> B : 关系" 形式的角色关系；解析不出的行不猜。 */
export function parseRelationLine(line) {
  const text = s(line, 400).trim()
  if (!text) return null
  const m = text.match(/^(.{1,40}?)\s*(?:→|->|—>)\s*(.{1,40}?)\s*[:：]\s*(.+)$/)
  if (!m) return null
  return { from: m[1].trim(), to: m[2].trim(), relation: s(m[3], 120).trim() }
}

export function insertCharacters(db, workId, entries = []) {
  const insert = db.prepare(`
    INSERT INTO characters (work_id, name, identity, appearance, personality, background, status,
      avatar_color, mes_example, tags, system_prompt, aliases, created_at, updated_at)
    VALUES (?, ?, ?, '', ?, ?, ?, '#8b5cf6', '', ?, '', ?, ?, ?)
  `)
  const at = nowIso()
  const created = []
  for (const entry of entries) {
    const name = s(entry?.name, 120).trim()
    if (!name) continue
    const info = insert.run(Number(workId), name, s(entry?.identity, 300), s(entry?.personality, 800),
      s(entry?.background, 1200), s(entry?.status, 400), s(entry?.faction || entry?.tags, 200),
      s(entry?.aliases, 200), at, at)
    created.push({ id: Number(info.lastInsertRowid), name, entry })
  }
  // 关系：先写能解析的；未解析的行保留在角色 background 之外，不猜造。
  const byName = new Map(created.map((c) => [c.name, c.id]))
  const relInsert = db.prepare(`
    INSERT INTO character_relations (work_id, from_character_id, to_character_id, relation, description)
    VALUES (?, ?, ?, ?, ?)
  `)
  let relations = 0
  for (const c of created) {
    const lines = String(c.entry?.relations || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    for (const line of lines) {
      const parsed = parseRelationLine(line)
      if (!parsed) continue
      const fromId = byName.get(parsed.from)
      const toId = byName.get(parsed.to)
      if (!fromId || !toId || fromId === toId) continue
      relInsert.run(Number(workId), fromId, toId, parsed.relation, '')
      relations += 1
    }
  }
  return { created: created.length, relations, characters: created.map((c) => ({ id: c.id, name: c.name })) }
}

export function insertCharacterKnowledge(db, workId, characters = []) {
  const insert = db.prepare(`
    INSERT INTO character_knowledge (work_id, character_id, fact_id, fact_key, state, learned_chapter_id,
      learned_chapter_index, learned_scene_index, story_time, source, note, created_at)
    VALUES (?, ?, NULL, ?, ?, NULL, 0, 0, '', ?, '', ?)
  `)
  const at = nowIso()
  let created = 0
  for (const c of characters) {
    const charId = Number(c.id) || 0
    if (!charId) continue
    const known = String(c.entry?.knowledge || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    for (const fact of known.slice(0, 60)) {
      insert.run(Number(workId), charId, s(fact, 300), 'known', 'one_click_book', at)
      created += 1
    }
    const unknown = String(c.entry?.must_not_know || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    for (const fact of unknown.slice(0, 60)) {
      insert.run(Number(workId), charId, s(fact, 300), 'unknown', 'one_click_book', at)
      created += 1
    }
  }
  return created
}

export function insertPlotlines(db, workId, lines = []) {
  const insert = db.prepare(`
    INSERT INTO plotlines (work_id, title, kind, summary, position, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  let position = nextPosition(db, 'plotlines', workId)
  const at = nowIso()
  let created = 0
  for (const line of lines) {
    const title = s(line?.title, 120).trim()
    if (!title) continue
    const summary = [
      line?.goal ? `目标：${s(line.goal, 1000)}` : '',
      line?.start ? `起点：${s(line.start, 1000)}` : '',
      line?.midpoint ? `中段转折：${s(line.midpoint, 1000)}` : '',
      line?.end ? `终点：${s(line.end, 1000)}` : '',
      line?.conflict ? `关键冲突：${s(line.conflict, 1000)}` : '',
      line?.foreshadow ? `伏笔：${s(line.foreshadow, 1000)}` : '',
      line?.payoff_chapter ? `计划回收点：${s(line.payoff_chapter, 80)}` : '',
    ].filter(Boolean).join('\n')
    insert.run(Number(workId), title, line?.kind === 'sub' ? 'sub' : 'main', summary, position, at, at)
    position += 1
    created += 1
  }
  return created
}

export function insertVolumes(db, workId, { count = 1 } = {}) {
  const at = nowIso()
  const insert = db.prepare(`
    INSERT INTO volumes (work_id, title, summary, position, created_at, updated_at)
    VALUES (?, ?, '', ?, ?, ?)
  `)
  const total = Math.max(0, Math.min(50, Number(count) || 1))
  const ids = []
  for (let i = 1; i <= total; i += 1) {
    const info = insert.run(Number(workId), `第 ${i} 卷`, i, at, at)
    ids.push(Number(info.lastInsertRowid))
  }
  return ids
}

/**
 * 创建章节骨架。`chapterPlans` 可为空（按章数生成占位章节）。
 * 不写正文：`content` 保持空串。
 */
export function insertChapters(db, workId, { count = 12, words = 2000, volumeIds = [], chapterPlans = [] } = {}) {
  const at = nowIso()
  const insert = db.prepare(`
    INSERT INTO chapters (work_id, volume_id, plotline_id, parent_id, title, summary, content, author_note,
      blueprint_json, target_words, context_character_ids, position, created_at, updated_at)
    VALUES (?, ?, NULL, NULL, ?, ?, '', '', '', ?, '', ?, ?, ?)
  `)
  const total = Math.max(1, Math.min(500, Number(count) || 1))
  const planByIndex = new Map()
  for (const p of chapterPlans || []) {
    const idx = Math.max(1, Math.min(500, Number(p?.index) || 0))
    if (idx && !planByIndex.has(idx)) planByIndex.set(idx, p)
  }
  const ids = []
  const wordTarget = Math.max(300, Math.min(20000, Number(words) || 2000))
  for (let i = 1; i <= total; i += 1) {
    const plan = planByIndex.get(i) || {}
    const title = s(plan.title, 120).trim() || placeholderChapterTitle(i)
    const summary = [plan.goal, plan.must_include, plan.hook].filter(Boolean).map((x) => s(x, 1200)).join('\n')
    const target = Math.max(0, Math.min(20000, Number(plan.target_words) || wordTarget))
    const volIdx = volumeIds.length ? Math.min(volumeIds.length - 1, Math.floor((i - 1) / Math.ceil(total / volumeIds.length))) : -1
    const volumeId = volIdx >= 0 ? volumeIds[volIdx] : null
    const info = insert.run(Number(workId), volumeId, title, summary, target, i, at, at)
    ids.push(Number(info.lastInsertRowid))
  }
  return ids
}

export function insertChapterContracts(db, workId, chapterPlans = [], chapterIds = []) {
  const insert = db.prepare(`
    INSERT INTO chapter_contracts (work_id, chapter_id, version, contract_hash, status, contract_json, note, created_at, updated_at)
    VALUES (?, ?, 1, ?, 'active', ?, 'one_click_book', ?, ?)
  `)
  const at = nowIso()
  const byIndex = new Map()
  for (const p of chapterPlans || []) {
    const idx = Math.max(1, Math.min(500, Number(p?.index) || 0))
    if (idx && !byIndex.has(idx)) byIndex.set(idx, p)
  }
  let created = 0
  for (let i = 0; i < chapterIds.length; i += 1) {
    const plan = byIndex.get(i + 1)
    if (!plan) continue
    const contract = {
      goal: s(plan.goal, 1200),
      must_include: s(plan.must_include, 2000),
      hook: s(plan.hook, 400),
      target_words: Math.max(0, Math.min(20000, Number(plan.target_words) || 0)),
      source: 'one_click_book',
      version: 1,
    }
    const hash = (() => {
      // 与宿主其它写入点保持同一算法：contract_hash 必须是可核对的 sha256，
      // 不能是自造的短散列（下游可能按 sha256 校验同一份契约）。
      return sha256Text(JSON.stringify(contract))
    })()
    insert.run(Number(workId), chapterIds[i], hash, JSON.stringify(contract), at, at)
    created += 1
  }
  return created
}

export function insertRedlines(db, workId, style = {}) {
  const entries = []
  const pushLines = (text, kind) => {
    for (const raw of String(text || '').split(/[\r\n,，、;；]+/)) {
      const pattern = s(raw, 200).trim()
      if (pattern) entries.push({ kind, pattern, note: '一键成书·作者填写' })
    }
  }
  pushLines(style.banned_ai_phrases, 'phrase')
  pushLines(style.banned_words, 'word')
  const insert = db.prepare(`
    INSERT INTO writing_redlines (work_id, kind, pattern, note, enabled, created_at)
    VALUES (?, ?, ?, ?, 1, ?)
  `)
  const at = nowIso()
  let created = 0
  for (const entry of entries.slice(0, 200)) {
    try {
      if (entry.kind === 'regex') continue
      insert.run(Number(workId), entry.kind, entry.pattern, entry.note, at)
      created += 1
    } catch { /* 重复/非法模式跳过，不阻断建作品 */ }
  }
  return created
}

export function insertAuthorSamples(db, workId, samplesText) {
  const text = s(samplesText, 8000).trim()
  if (!text) return 0
  const contentHash = sha256Text(text)
  db.prepare(`
    INSERT INTO author_samples (work_id, title, text, chars, content_hash, source, enabled, created_at, updated_at)
    VALUES (?, '', ?, ?, ?, 'one_click_book', 1, ?, ?)
  `).run(Number(workId), text, text.length, contentHash, nowIso(), nowIso())
  return 1
}

export function insertAuthorIntent(db, workId, text) {
  const value = s(text, 2000).trim()
  if (!value) return 0
  db.prepare(`
    INSERT INTO author_intents (work_id, chapter_id, tier, text, hard, updated_at)
    VALUES (?, 0, 'long_term', ?, 0, ?)
    ON CONFLICT(work_id, chapter_id, tier) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
  `).run(Number(workId), value, nowIso())
  return 1
}

/** works 表现有列名集合；旧库/旧测试临时 schema 可能还没有 G1 追加的题材列。 */
function worksColumns(db) {
  try {
    return new Set((db.prepare('PRAGMA table_info(works)').all() || []).map((r) => String(r?.name || '')))
  } catch {
    return new Set()
  }
}

/**
 * 把向导题材写入 works.genre / genre_source='wizard'（列存在且题材非空时才写）。
 *
 * 为什么按列探测而不是直接写：G1 的迁移与 OCB 适配并行落地，旧库与旧测试的临时 schema
 * 还没有这些列；写死列名会让旧 schema 直接抛 SQLITE_ERROR，整次建书失败。
 * 题材为空时不改 genre_source：留给 G1 的推断按既有信息决定来源，不冒充"作者在向导里选了题材"。
 */
export function writeWizardGenre(db, workId, genre) {
  const id = Number(workId) || 0
  const text = s(genre, 80).trim()
  if (!id || !text) return 0
  const cols = worksColumns(db)
  if (!cols.has('genre')) return 0
  const fields = ['genre = ?']
  const args = [text]
  if (cols.has('genre_source')) fields.push("genre_source = 'wizard'")
  if (cols.has('updated_at')) { fields.push('updated_at = ?'); args.push(nowIso()) }
  args.push(id)
  const info = db.prepare(`UPDATE works SET ${fields.join(', ')} WHERE id = ?`).run(...args)
  return Number(info.changes) || 0
}

/**
 * 新建作品：一次写入作品 + 卷 + 章骨架 + 设定 + 角色 + 剧情线 + 契约 + 红线 + 样文。
 * @returns {{work_id:number, volume_ids:number[], chapter_ids:number[], counts:object}}
 */
export function provisionNewWork({ db, data }) {
  const w = data?.name || {}
  const b = data?.basis || {}
  const style = data?.style || {}
  const at = nowIso()
  const wordsAvg = Math.round(((Number(b.words_min) || 1800) + (Number(b.words_max) || 2600)) / 2)
  const description = [w.premise, w.goal].filter(Boolean).join('\n\n')
  const genre = s(w.genre, 80).trim()
  // 题材落库：G1 迁移加列后把向导 genre 与来源一并写入（world_mode/tone_json 留空由 G1 推断）。
  const cols = worksColumns(db)
  const hasGenre = cols.has('genre')
  const hasGenreSource = cols.has('genre_source')
  const info = db.prepare(`
    INSERT INTO works (title, description, author_note, default_chapter_words, total_chapters,
      story_structure, narrative_pov, style_positive, ov_uri, created_at, updated_at${hasGenre ? ', genre' : ''}${hasGenreSource ? ', genre_source' : ''})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?${hasGenre ? ', ?' : ''}${hasGenreSource ? ', ?' : ''})
  `).run(
    s(w.title, 120).trim() || '未命名作品',
    s(description, 4000),
    [b.era ? `世界时代：${s(b.era, 400)}` : '', b.geography ? `地理空间：${s(b.geography, 800)}` : '',
      b.society ? `社会规则：${s(b.society, 800)}` : '', b.rules ? `科技/超自然规则：${s(b.rules, 1200)}` : '',
      b.taboos ? `禁止事项：${s(b.taboos, 1200)}` : ''].filter(Boolean).join('\n'),
    wordsAvg,
    Math.max(1, Math.min(500, Number(b.total_chapters) || 12)),
    s(b.scale, 120),
    s(b.pov, 80),
    s(style.style_positive, 4000),
    at, at,
    ...(hasGenre ? [genre] : []),
    ...(hasGenreSource ? [genre ? 'wizard' : ''] : []),
  )
  const workId = Number(info.lastInsertRowid)
  const volumeIds = insertVolumes(db, workId, { count: Math.max(1, Number(b.volumes) || 1) })
  const chapterIds = insertChapters(db, workId, {
    count: Math.max(1, Number(b.total_chapters) || 12),
    words: wordsAvg,
    volumeIds,
    chapterPlans: data?.plot?.chapters || [],
  })
  const counts = {
    volumes: volumeIds.length,
    chapters: chapterIds.length,
    world_entries: insertWorldEntries(db, workId, data?.world || []),
    terms: insertTerms(db, workId, data?.terms || []),
    plotlines: insertPlotlines(db, workId, data?.plot?.lines || []),
    redlines: insertRedlines(db, workId, style),
    samples: insertAuthorSamples(db, workId, style.samples),
    author_intent: insertAuthorIntent(db, workId, style.author_intent),
    contracts: insertChapterContracts(db, workId, data?.plot?.chapters || [], chapterIds),
  }
  const cast = insertCharacters(db, workId, data?.cast || [])
  counts.characters = cast.created
  counts.relations = cast.relations
  counts.knowledge = insertCharacterKnowledge(db, workId, cast.characters)
  return { work_id: workId, volume_ids: volumeIds, chapter_ids: chapterIds, counts }
}

/** 已有作品的确定性补齐动作（不调用模型）。 */
export function applyFillAction({ db, workId, action, payload = {}, data = null }) {
  const wid = Number(workId) || 0
  if (!wid) throw Object.assign(new Error('缺少 work_id'), { code: 'WORK_ID_REQUIRED' })
  if (action === 'create_volumes') {
    const existing = db.prepare('SELECT COUNT(*) AS n FROM volumes WHERE work_id = ?').get(wid)
    if ((Number(existing?.n) || 0) > 0) return { ok: true, created: 0, message: '已有卷，跳过' }
    const ids = insertVolumes(db, wid, { count: 1 })
    return { ok: true, created: ids.length, volume_ids: ids }
  }
  if (action === 'create_chapters') {
    const work = db.prepare('SELECT * FROM works WHERE id = ?').get(wid)
    if (!work) throw Object.assign(new Error('作品不存在'), { code: 'WORK_NOT_FOUND' })
    const existing = Number(db.prepare('SELECT COUNT(*) AS n FROM chapters WHERE work_id = ?').get(wid)?.n) || 0
    const target = Math.max(1, Math.min(500, Number(payload.count) || Number(work.total_chapters) || 12))
    if (existing >= target) return { ok: true, created: 0, message: `已有 ${existing} 章，达到目标 ${target}，跳过` }
    const volume = db.prepare('SELECT id FROM volumes WHERE work_id = ? ORDER BY position ASC LIMIT 1').get(wid)
    const ids = insertChapters(db, wid, {
      count: target - existing,
      words: Number(work.default_chapter_words) || 2000,
      volumeIds: volume ? [Number(volume.id)] : [],
      chapterPlans: [],
    })
    // 新章位置从 1 开始，需要顺延到已有章之后，避免 position 重复。
    const shift = db.prepare('UPDATE chapters SET position = position + ? WHERE work_id = ? AND id IN (' + ids.map(() => '?').join(',') + ')')
    shift.run(existing, wid, ...ids)
    return { ok: true, created: ids.length, chapter_ids: ids }
  }
  if (action === 'set_work_meta') {
    const work = db.prepare('SELECT * FROM works WHERE id = ?').get(wid)
    if (!work) throw Object.assign(new Error('作品不存在'), { code: 'WORK_NOT_FOUND' })
    const patch = payload && typeof payload === 'object' ? payload : {}
    const fields = []
    const args = []
    const setIf = (col, val, max) => {
      if (val === undefined || val === null) return
      fields.push(`${col} = ?`)
      args.push(s(val, max))
    }
    setIf('description', patch.description, 4000)
    setIf('narrative_pov', patch.narrative_pov, 80)
    setIf('story_structure', patch.story_structure, 120)
    setIf('style_positive', patch.style_positive, 4000)
    if (patch.default_chapter_words !== undefined) {
      fields.push('default_chapter_words = ?')
      args.push(Math.max(300, Math.min(20000, Number(patch.default_chapter_words) || 2000)))
    }
    if (patch.total_chapters !== undefined) {
      fields.push('total_chapters = ?')
      args.push(Math.max(1, Math.min(500, Number(patch.total_chapters) || 1)))
    }
    if (!fields.length) return { ok: true, updated: 0, message: '没有可更新的字段' }
    fields.push('updated_at = ?')
    args.push(nowIso(), wid)
    db.prepare(`UPDATE works SET ${fields.join(', ')} WHERE id = ?`).run(...args)
    return { ok: true, updated: 1 }
  }
  if (action === 'apply_world' || action === 'apply_terms' || action === 'apply_characters' || action === 'apply_plotlines' || action === 'apply_outline') {
    const list = Array.isArray(payload?.candidates) ? payload.candidates : []
    return applyCandidates({ db, workId: wid, kind: action.replace(/^apply_/, ''), candidates: list })
  }
  if (action === 'apply_style') {
    const style = data?.style || payload?.style || {}
    const redlines = insertRedlines(db, wid, style)
    if (style.style_positive) {
      db.prepare('UPDATE works SET style_positive = ?, updated_at = ? WHERE id = ?').run(s(style.style_positive, 4000), nowIso(), wid)
    }
    insertAuthorSamples(db, wid, style.samples)
    insertAuthorIntent(db, wid, style.author_intent)
    return { ok: true, created: redlines, message: `写入红线 ${redlines} 条` }
  }
  throw Object.assign(new Error(`未知补齐动作：${action}`), { code: 'UNKNOWN_FILL_ACTION' })
}

/** 候选写入（作者确认后调用）。候选来自 AI 时 source 必须是 'model'，便于溯源。 */
export function applyCandidates({ db, workId, kind, candidates = [] }) {
  const wid = Number(workId) || 0
  if (!wid) throw Object.assign(new Error('缺少 work_id'), { code: 'WORK_ID_REQUIRED' })
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw Object.assign(new Error('没有可写入的候选'), { code: 'NO_CANDIDATES' })
  }
  if (kind === 'world') {
    const created = insertWorldEntries(db, wid, candidates)
    return { ok: true, kind, created, message: `写入 ${created} 条世界设定` }
  }
  if (kind === 'terms') {
    const created = insertTerms(db, wid, candidates)
    return { ok: true, kind, created, message: `写入 ${created} 条词条` }
  }
  if (kind === 'characters') {
    const cast = insertCharacters(db, wid, candidates)
    const knowledge = insertCharacterKnowledge(db, wid, cast.characters)
    return { ok: true, kind, created: cast.created, relations: cast.relations, knowledge, message: `写入 ${cast.created} 个角色` }
  }
  if (kind === 'plotlines') {
    const created = insertPlotlines(db, wid, candidates)
    return { ok: true, kind, created, message: `写入 ${created} 条剧情线` }
  }
  if (kind === 'outline') {
    const work = db.prepare('SELECT * FROM works WHERE id = ?').get(wid)
    if (!work) throw Object.assign(new Error('作品不存在'), { code: 'WORK_NOT_FOUND' })
    const existing = Number(db.prepare('SELECT COUNT(*) AS n FROM chapters WHERE work_id = ?').get(wid)?.n) || 0
    if (existing > 0) {
      // 已有章节时不新建：把候选作为章节蓝图/契约补丁写入现有章节，避免重复建章。
      const rows = db.prepare('SELECT id, position FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(wid)
      let updated = 0
      candidates.slice(0, rows.length).forEach((c, i) => {
        const row = rows[i]
        const plan = { index: i + 1, title: s(c?.title, 120), goal: s(c?.goal, 1200), must_include: s(c?.must_include, 2000), hook: s(c?.hook, 400), target_words: Number(c?.target_words) || 0 }
        if (!plan.title && !plan.goal) return
        // 只给了 goal 时不得把原标题清空：标题是作者/既有章节的属性，候选只负责补大纲。
        const summary = [plan.goal, plan.must_include, plan.hook].filter(Boolean).join('\n')
        if (plan.title) {
          db.prepare('UPDATE chapters SET title = ?, summary = ?, target_words = ?, updated_at = ? WHERE id = ?')
            .run(plan.title, summary, plan.target_words || 0, nowIso(), Number(row.id))
        } else {
          db.prepare('UPDATE chapters SET summary = ?, target_words = ?, updated_at = ? WHERE id = ?')
            .run(summary, plan.target_words || 0, nowIso(), Number(row.id))
        }
        insertChapterContracts(db, wid, [plan], [Number(row.id)])
        updated += 1
      })
      return { ok: true, kind, updated, message: `更新 ${updated} 章的大纲/契约（未新建章节）` }
    }
    const volume = db.prepare('SELECT id FROM volumes WHERE work_id = ? ORDER BY position ASC LIMIT 1').get(wid)
    const ids = insertChapters(db, wid, { count: candidates.length, words: Number(work.default_chapter_words) || 2000, volumeIds: volume ? [Number(volume.id)] : [], chapterPlans: candidates })
    insertChapterContracts(db, wid, candidates, ids)
    return { ok: true, kind, created: ids.length, chapter_ids: ids, message: `写入 ${ids.length} 章大纲` }
  }
  throw Object.assign(new Error(`未知候选类型：${kind}`), { code: 'UNKNOWN_CANDIDATE_KIND' })
}
