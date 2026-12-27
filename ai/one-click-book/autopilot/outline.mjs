#!/usr/bin/env node
/**
 * 一键成书的章节编排读取与分块工具。
 *
 * 该模块只读数据库并返回普通对象。它是已有作品预检、费用估算、运行计划和阶段进度
 * 共用的章节顺序口径，避免每个入口各自按 id 或 position 猜章号。
 */
import { allocateChapterPlan, PLAN_BLOCK_SIZE } from './wizard.mjs'

function jsonObject(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  try {
    const parsed = JSON.parse(String(value))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// 兼容旧版上下文装配器的纯函数导出。已有本地改动可能仍从本模块读取这些名字，
// 新版章节编排逻辑继续使用上面的统一解析口径。
export function parseObject(value, fallback = {}) {
  const parsed = jsonObject(value)
  return Object.keys(parsed).length ? parsed : fallback
}

/** 从作品行或 outline_json 中提取可直接放进上下文的故事基石。 */
export function foundation(input = {}) {
  const source = parseObject(input?.outline_json ?? input?.outline ?? input)
  const parts = [
    ['核心概念', source.concept ?? source.core ?? source.logline],
    ['主题', source.theme],
    ['前提', source.premise ?? source.summary],
    ['世界设定', source.world ?? source.setting],
  ].map(([label, value]) => {
    const body = text(value, 2000)
    return body ? `${label}：${body}` : ''
  }).filter(Boolean)
  return parts.join('\n')
}

/** 将已有章节计划按 chapter_id / index 稳定挂回章节行，供旧装配器继续使用。 */
export function bindPlan(chaptersOrOutline = [], plan = []) {
  const rows = Array.isArray(chaptersOrOutline)
    ? chaptersOrOutline
    : (Array.isArray(chaptersOrOutline?.rows) ? chaptersOrOutline.rows : [])
  const entries = Array.isArray(plan)
    ? plan
    : (Array.isArray(plan?.chapters) ? plan.chapters : [])
  const byId = new Map(entries.map((entry) => [Number(entry?.chapter_id ?? entry?.id), entry]))
  const byIndex = new Map(entries.map((entry) => [Number(entry?.index), entry]))
  return rows.map((row, i) => {
    const entry = byId.get(Number(row?.chapter_id ?? row?.id)) || byIndex.get(Number(row?.index) || i + 1)
    return entry ? { ...row, ...entry, chapter_id: Number(row?.chapter_id ?? row?.id) || Number(entry.chapter_id) || 0 } : { ...row }
  })
}

/** 读取章节 detail_json 中可能存在的设定变更列表，旧数据没有时返回空数组。 */
export function detailChanges(row = {}) {
  const detail = parseObject(row?.detail_json ?? row?.detail ?? row)
  const changes = detail.changes ?? detail.canon_changes ?? detail.detail_changes ?? detail.change_set
  return Array.isArray(changes) ? changes : []
}

function text(value, max = 2000) {
  return String(value === null || value === undefined ? '' : value).replace(/\u0000/g, '').trim().slice(0, max)
}

function chapterGoal(row) {
  const detail = jsonObject(row.detail_json)
  return text(row.goal || detail.goal || detail.chapter_goal || detail.objective || detail.chapter_objective, 240)
}

function chapterField(row, key, max) {
  const detail = jsonObject(row.detail_json)
  return text(row[key] || detail[key], max)
}

/**
 * 读取一本作品的剧情线、章节和按连续章段计算的阶段范围。
 * position ASC, id ASC 是项目现有阅读顺序的唯一确定性口径。
 */
export function outlineOf(db, workId) {
  const id = Number(workId) || 0
  if (!id) return { work_id: 0, lines: [], rows: [], ranges: [] }
  const lines = db.prepare(`
    SELECT id, work_id, title, kind, summary, position
    FROM plotlines WHERE work_id = ? ORDER BY position ASC, id ASC
  `).all(id).map((row) => ({
    id: Number(row.id), work_id: Number(row.work_id), title: text(row.title, 120),
    kind: text(row.kind, 40) || 'main', summary: text(row.summary, 2000), position: Number(row.position) || 0,
  }))
  const raw = db.prepare(`
    SELECT c.id, c.id AS chapter_id, c.work_id, c.title, c.summary, c.content,
           c.author_note, c.blueprint_json, c.detail_json, c.target_words, c.position,
           c.plotline_id, p.title AS plotline_title
    FROM chapters c
    LEFT JOIN plotlines p ON p.id = c.plotline_id AND p.work_id = c.work_id
    WHERE c.work_id = ?
    ORDER BY c.position ASC, c.id ASC
  `).all(id)
  const rows = raw.map((row, index) => ({
    id: Number(row.id), chapter_id: Number(row.chapter_id), work_id: id,
    index: index + 1, title: text(row.title, 160), summary: text(row.summary, 1000),
    content: String(row.content || ''), author_note: text(row.author_note, 1000),
    target_words: Number(row.target_words) || 0, position: Number(row.position) || 0,
    plotline_id: Number(row.plotline_id) || 0, plotline_title: text(row.plotline_title, 120),
    goal: chapterGoal(row), must_include: chapterField(row, 'must_include', 600), hook: chapterField(row, 'hook', 200),
    detail_json: row.detail_json || '', blueprint_json: row.blueprint_json || '',
  }))
  return { work_id: id, lines, rows, ranges: stageRanges(rows) }
}

/** 连续且同一剧情线的章段。重复剧情线会产生多个 range，供预检提示分散挂靠。 */
export function stageRanges(chapters = []) {
  const list = (Array.isArray(chapters) ? chapters : [])
    .map((c, i) => ({ ...c, index: Number(c?.index) || i + 1, plotline_id: Number(c?.plotline_id) || 0 }))
    .sort((a, b) => a.index - b.index)
  const ranges = []
  for (const chapter of list) {
    const id = Number(chapter.plotline_id) || 0
    const previous = ranges[ranges.length - 1]
    if (previous && previous.id === id && previous.to + 1 === chapter.index) {
      previous.to = chapter.index
      previous.count += 1
    } else {
      ranges.push({ id, from: chapter.index, to: chapter.index, count: 1 })
    }
  }
  return ranges
}

/**
 * 生成章节计划预览所需的分块。from_index/to_index 是作者筛选范围，max_chapters
 * 只限制本次预览，不改数据库，也不改变已有章节的剧情线挂靠。
 */
export function generationBlocks(outline, body = {}) {
  const source = outline && typeof outline === 'object' ? outline : { rows: [], lines: [] }
  const from = Number(body.from_index ?? body.from ?? body.chapter_from) || 1
  const toRaw = Number(body.to_index ?? body.to ?? body.chapter_to)
  const to = Number.isFinite(toRaw) && toRaw > 0 ? toRaw : Number.MAX_SAFE_INTEGER
  const max = Number(body.max_chapters) > 0 ? Math.min(500, Math.floor(Number(body.max_chapters))) : 500
  const requested = new Set(Array.isArray(body.chapter_indexes) ? body.chapter_indexes.map(Number).filter(n => n > 0) : [])
  const rows = (source.rows || []).filter((row) => {
    const index = Number(row.index) || 0
    return index >= from && index <= to && (!requested.size || requested.has(index))
  }).slice(0, max)
  const allocated = allocateChapterPlan({ chapters: rows, lines: source.lines || [], blockSize: PLAN_BLOCK_SIZE }).chapters
  const blocks = []
  // 阶段交界处必须拆块。这样每次提示词只携带一条剧情线的摘要，不把下一阶段的摘要带进当前批次。
  let current = []
  let currentLine = null
  const flush = () => {
    if (!current.length) return
    for (let i = 0; i < current.length; i += PLAN_BLOCK_SIZE) {
      const slice = current.slice(i, i + PLAN_BLOCK_SIZE)
      blocks.push({
        from: slice[0].index, to: slice[slice.length - 1].index,
        indexes: slice.map(c => c.index),
        plotline_id: Number(slice[0].plotline_id) || 0,
        plotline_title: String(slice[0].plotline_title || ''),
        brief: (() => {
          const line = (source.lines || []).find(l => Number(l.id) === Number(slice[0].plotline_id))
          return line && line.summary ? `剧情线摘要：${String(line.summary).slice(0, 2000)}` : ''
        })(),
        chapters: slice,
      })
    }
    current = []
  }
  for (const row of allocated) {
    const line = Number(row.plotline_id) || 0
    if (current.length && line !== currentLine) flush()
    currentLine = line
    current.push(row)
  }
  flush()
  return blocks
}
