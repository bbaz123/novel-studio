/**
 * ai/narrative/threads.mjs —— 剧情线 / 支线调度提示词块（G4，2026-12-19 契约 §5）。
 *
 * 为什么需要单独的调度块：
 *   1. 支线长期不触达会「失踪」，但每章强行碰支线又会把主线节奏切碎——所以这里只做
 *      「按久未触达/停滞排序，给出 1–2 条可触达候选 + 可选 0–1 触点 + 0–1 闲笔落点」，
 *      明确**不强制每章碰支线**，也**不设配额**。
 *   2. 调度信息里可能混着后续章计划，必须在这里做「只露章号、不露后续章目标/钩子/标题」的
 *      单向脱敏：后续章目标一旦进了写作 prompt，模型就会提前把后面的剧情写掉（越界）。
 *      只有「当前章」的计划目标允许出现（那是本章本来就该写的）。
 *   3. 纯函数、零依赖、不碰 DB：数据由调用方（G1/G3）传入，方便离线断言与复用。
 *
 * 输入约定（全部容错，缺字段/空数组/无当前章都不抛错）：
 *   plotlines   [{id,title,kind('main'|'side'|'sub'),summary,position}]
 *   chapters    [{id,position,plotline_id,title,summary,content?}]（position/序号按传参顺序兜底）
 *   planChapters[{index,chapter_id?,plotline_id?,plotline_title?,title?,goal?,skip?}]
 *   currentChapterId  当前章 id（可为空）
 *   lastTouchedByPlotline  Map / 普通对象：plotlineId（或标题）→ 最近触达章
 *       值可以是章节 id、章节 position/章号，或 {chapter_id|id|position|index|ordinal}；
 *       未传（或某条线没有记录）时，从 chapters 中「早于当前章且正文非空」的章节推断。
 *   openForeshadows  [{id,summary,chapter_id?}]（本块只用到条数，细目见伏笔块）
 */

import { clipText } from './rhythm.mjs'

/** 每章最多展示 2 条可触达支线（契约：1–2 条）。 */
export const MAX_DUE_SUBPLOTS = 2

/** 支线摘要展示上限（契约：60–120 字摘要；超长截到 120，短的不硬凑）。 */
export const SUBPLOT_SUMMARY_MAX = 120

const SIDE_KINDS = new Set(['side', 'sub', '支线', '副线', 'subplot'])

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toList(value) {
  return Array.isArray(value) ? value.filter((x) => isPlainObject(x)) : []
}

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function toPositiveInt(value) {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

function normalizeTitle(value) {
  return String(value ?? '').trim().replace(/\s+/g, '').toLowerCase()
}

/**
 * 正文是否非空：content 可能是 HTML，先剥标签与占位空白；摘要不算正文（契约要求「正文非空」）。
 * `hasContent` 为调用方用 SQL `CASE WHEN TRIM(COALESCE(content,'')) <> '' THEN 1 ELSE 0 END`
 * 预先算好的布尔/数值时优先采用——避免为了判断「有没有正文」把全书章节正文读进内存（CR-26）。
 */
function hasBody(content, hasContent) {
  if (hasContent !== undefined && hasContent !== null) return Boolean(Number(hasContent) || hasContent === true);
  return String(content ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .trim().length > 0
}

/** 章节归一化并按 (position, id, 入参顺序) 排序，补上 1 起算的章号 ordinal（展示用「第 N 章」）。 */
function normalizeChapters(chapters) {
  const rows = toList(chapters).map((c, i) => ({
    id: toNumber(c.id),
    position: toNumber(c.position, i + 1),
    plotline_id: toNumber(c.plotline_id),
    title: String(c.title ?? ''),
    content: c.content,
    has_content: c.has_content,
    _order: i,
  }))
  rows.sort((a, b) => (a.position - b.position) || (a.id - b.id) || (a._order - b._order))
  return rows.map((c, i) => ({ ...c, ordinal: i + 1 }))
}

function normalizePlotlines(plotlines) {
  return toList(plotlines)
    .map((p, i) => ({
      id: toNumber(p.id),
      title: String(p.title ?? '').trim(),
      kind: String(p.kind ?? 'main').trim().toLowerCase(),
      summary: String(p.summary ?? '').trim(),
      position: toNumber(p.position, i),
      _order: i,
    }))
    // 没有标题也没有摘要的空壳线不参与调度（避免给出无法使用的候选）
    .filter((p) => p.title || p.summary)
    .sort((a, b) => (a.position - b.position) || (a._order - b._order))
}

function normalizePlanChapters(planChapters, chapters) {
  return toList(planChapters).map((c, i) => {
    const chapterId = toPositiveInt(c.chapter_id)
    const chapterRow = chapterId > 0 ? chapters.find((x) => x.id === chapterId) || null : null
    const index = toPositiveInt(c.index) || (chapterRow ? chapterRow.ordinal : 0) || (i + 1)
    return {
      index,
      chapter_id: chapterId,
      plotline_id: toPositiveInt(c.plotline_id),
      plotline_title: String(c.plotline_title ?? c.plotline ?? '').trim(),
      goal: String(c.goal ?? '').trim(),
      skip: c.skip === true,
    }
  })
}

/** 当前章的计划条目：有 chapter_id 的按 id 严格匹配；没 chapter_id 的旧计划按章号兜底。 */
function pickCurrentPlan(planList, currentChapterId, currentOrdinal) {
  const cid = toPositiveInt(currentChapterId)
  if (cid > 0) {
    const byId = planList.find((p) => p.chapter_id > 0 && p.chapter_id === cid)
    if (byId) return byId
  }
  if (currentOrdinal > 0) {
    const byIndex = planList.find((p) => !(p.chapter_id > 0) && p.index === currentOrdinal)
    if (byIndex) return byIndex
  }
  return null
}

/** 计划条目是否属于某条 plotline：id 优先，只有标题时按标题匹配（不猜）。 */
function planMatchesLine(entry, line) {
  if (entry.skip) return false
  if (entry.plotline_id > 0 && line.id > 0) return entry.plotline_id === line.id
  if (entry.plotline_title && line.title) {
    return normalizeTitle(entry.plotline_title) === normalizeTitle(line.title)
  }
  return false
}

/**
 * 这条线「计划在哪一章」：优先取当前章及之后最近的计划章；都过期了取最近一次过期计划章。
 * 只返回章节条目本身由调用方决定露多少——buildThreadBlock 只露章号，不露 goal。
 */
function pickPlannedForLine(planList, line, currentOrdinal) {
  const matches = planList.filter((p) => planMatchesLine(p, line)).sort((a, b) => a.index - b.index)
  if (!matches.length) return null
  if (currentOrdinal > 0) {
    const upcoming = matches.find((p) => p.index >= currentOrdinal)
    if (upcoming) return upcoming
    return matches[matches.length - 1]
  }
  return matches[0]
}

/** 当前章所属线的 id 集合：chapters.plotline_id ∪ 当前计划条目的 plotline_id / plotline_title。 */
function currentLineIdsOf(current, currentPlan, lines) {
  const ids = new Set()
  if (current && current.plotline_id > 0) ids.add(current.plotline_id)
  if (currentPlan) {
    if (currentPlan.plotline_id > 0) ids.add(currentPlan.plotline_id)
    else if (currentPlan.plotline_title) {
      const title = normalizeTitle(currentPlan.plotline_title)
      const hit = lines.find((l) => normalizeTitle(l.title) === title)
      if (hit && hit.id > 0) ids.add(hit.id)
    }
  }
  return ids
}

/**
 * 从「早于当前章且正文非空」的章节推断最近触达：同一 plotline 取章号最大的那一章。
 * 为什么排除当前章及之后：当前章正在写（或重写），拿它当「上次触达」会让停滞度永远为 0。
 */
function inferLastTouched(chapters, currentOrdinal) {
  const map = new Map()
  for (const ch of chapters) {
    if (currentOrdinal > 0 && ch.ordinal >= currentOrdinal) continue
    if (!hasBody(ch.content, ch.has_content)) continue
    if (!(ch.plotline_id > 0)) continue
    const prev = map.get(ch.plotline_id)
    if (!prev || ch.ordinal > prev.ordinal) map.set(ch.plotline_id, { ordinal: ch.ordinal, chapter_id: ch.id })
  }
  return map
}

/** 从 lastTouchedByPlotline 里取某条线的记录（Map 或普通对象；按 id、字符串 id、标题依次探测）。 */
function lookupTouchedEntry(source, line) {
  if (!source || typeof source !== 'object') return undefined
  const probes = []
  if (line.id > 0) probes.push(line.id, String(line.id))
  if (line.title) probes.push(line.title)
  if (source instanceof Map) {
    for (const key of probes) {
      if (source.has(key)) return source.get(key)
    }
    return undefined
  }
  for (const key of probes) {
    if (Object.prototype.hasOwnProperty.call(source, key)) return source[key]
  }
  return undefined
}

/**
 * 把 lastTouchedByPlotline 的值解析成 {ordinal, chapter_id}。
 * 数值口径：先按章节 id 匹配，再按 position、章号（ordinal）匹配；对象口径优先显式字段。
 * 解析不出来返回 null（调用方回退到正文推断或「从未触达」）。
 */
function resolveTouchedValue(value, chapters) {
  if (value === null || value === undefined || value === '') return null
  if (isPlainObject(value) || Array.isArray(value)) {
    if (!isPlainObject(value)) return null
    const cid = toPositiveInt(value.chapter_id ?? value.chapterId ?? value.id)
    if (cid > 0) {
      const byId = chapters.find((c) => c.id === cid)
      if (byId) return { ordinal: byId.ordinal, chapter_id: byId.id }
    }
    const pos = toPositiveInt(value.position ?? value.chapter_index ?? value.chapterIndex ?? value.ordinal ?? value.index)
    if (pos > 0) {
      const byPos = chapters.find((c) => c.position === pos) || chapters.find((c) => c.ordinal === pos)
      if (byPos) return { ordinal: byPos.ordinal, chapter_id: byPos.id }
      if (pos <= chapters.length || chapters.length === 0) return { ordinal: pos, chapter_id: 0 }
    }
    return null
  }
  if (typeof value === 'boolean') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  const byId = chapters.find((c) => c.id === n)
  if (byId) return { ordinal: byId.ordinal, chapter_id: byId.id }
  const byPos = chapters.find((c) => c.position === n)
  if (byPos) return { ordinal: byPos.ordinal, chapter_id: byPos.id }
  if (Number.isInteger(n)) return { ordinal: n, chapter_id: 0 }
  return null
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null) return MAX_DUE_SUBPLOTS
  if (limit === Infinity || Number(limit) < 0) return Infinity
  const n = Math.floor(Number(limit))
  if (!Number.isFinite(n)) return MAX_DUE_SUBPLOTS
  return Math.max(0, n)
}

/**
 * 计算「久未触达/已停滞」的支线候选（按停滞度降序）。
 *
 * 返回条目字段：
 *   id, title, kind:'side', summary（≤120 字）, position,
 *   staleness（距上次触达过了多少章，越大越该触达；从未触达 = 到目前为止的全部章数）,
 *   lastTouchedChapterId, lastTouchedChapterIndex（1 起章号；null=从未触达）,
 *   plannedChapterId, plannedChapterIndex（计划章号；null=无计划）,
 *   plannedChapterGoal（**仅当计划章就是当前章**时给本章目标，否则恒为空串——防止后续章目标外泄）
 *
 * limit 默认 MAX_DUE_SUBPLOTS(2)；传 Infinity / 负数取全部（buildThreadBlock 内部用）。
 * 任何异常输入都返回 []，不向调用方抛错。
 */
export function dueSubplots(input = {}) {
  try {
    const args = isPlainObject(input) ? input : {}
    const chapters = normalizeChapters(args.chapters)
    const lines = normalizePlotlines(args.plotlines)
    const planList = normalizePlanChapters(args.planChapters, chapters)
    const currentId = toPositiveInt(args.currentChapterId)
    const current = currentId > 0 ? chapters.find((c) => c.id === currentId) || null : null
    const currentOrdinal = current ? current.ordinal : 0
    // 没有当前章时：以「最后一章之后」为参照，停滞度仍可比较（从未触达的最久）
    const refOrdinal = currentOrdinal > 0 ? currentOrdinal : (chapters.length > 0 ? chapters.length + 1 : 1)
    const inferred = inferLastTouched(chapters, currentOrdinal)
    const currentPlan = pickCurrentPlan(planList, args.currentChapterId, currentOrdinal)
    const entries = []

    for (const line of lines) {
      if (!SIDE_KINDS.has(line.kind)) continue
      let touched = null
      const override = lookupTouchedEntry(args.lastTouchedByPlotline, line)
      if (override !== undefined) {
        touched = resolveTouchedValue(override, chapters)
        if (!touched) touched = inferred.get(line.id) || null
      } else {
        touched = inferred.get(line.id) || null
      }
      const lastOrdinal = touched ? touched.ordinal : 0
      const staleness = Math.max(0, refOrdinal - lastOrdinal)
      const planned = pickPlannedForLine(planList, line, currentOrdinal)
      entries.push({
        id: line.id,
        title: line.title,
        kind: 'side',
        summary: clipText(line.summary, SUBPLOT_SUMMARY_MAX),
        position: line.position,
        staleness,
        lastTouchedChapterId: touched ? (touched.chapter_id || 0) : 0,
        lastTouchedChapterIndex: lastOrdinal > 0 ? lastOrdinal : null,
        plannedChapterId: planned ? (planned.chapter_id || 0) : 0,
        plannedChapterIndex: planned ? planned.index : null,
        // 只有当前章的计划目标可以进调度结果；后续章目标一律不落字段
        plannedChapterGoal: planned && currentOrdinal > 0 && planned.index === currentOrdinal ? planned.goal : '',
      })
    }

    // 停滞度降序；稳定排序的次级键：plotline position 升序、id 升序
    entries.sort((a, b) => (b.staleness - a.staleness) || (a.position - b.position) || (a.id - b.id))
    const limit = normalizeLimit(args.limit)
    return limit === Infinity ? entries : entries.slice(0, limit)
  } catch {
    return []
  }
}

function kindLabel(line) {
  return SIDE_KINDS.has(line.kind) ? '支线' : '主线'
}

function describeDueEntry(entry, currentOrdinal) {
  const parts = []
  parts.push(`摘要：${entry.summary || '（暂无摘要，轻触即可，不要凭空展开）'}`)
  if (entry.lastTouchedChapterIndex) {
    parts.push(`最近触达：第 ${entry.lastTouchedChapterIndex} 章`)
  } else {
    parts.push('最近触达：从未触及（新线或长期搁置）')
  }
  if (entry.plannedChapterIndex) {
    if (currentOrdinal > 0 && entry.plannedChapterIndex === currentOrdinal) {
      parts.push(`计划章：本章（第 ${entry.plannedChapterIndex} 章）`)
    } else if (currentOrdinal > 0 && entry.plannedChapterIndex < currentOrdinal) {
      parts.push(`计划章：原计划第 ${entry.plannedChapterIndex} 章（已过计划章，可自然补触达）`)
    } else {
      // 只露章号：后续章的目标/钩子/标题不进调度块，避免模型提前写出后面的剧情
      parts.push(`计划章：第 ${entry.plannedChapterIndex} 章`)
    }
  }
  return parts.join('；')
}

/**
 * 生成「支线与闲笔调度」提示词块。永远返回字符串；空数据也会给出「不强制、不硬造」的指引。
 *
 * 输出包含：
 *   - 不强制每章碰支线；可选 0–1 支线触点 + 0–1 日常闲笔落点；
 *   - 当前章所属线（若有）与本章计划目标（仅当前章）；
 *   - 久未触达优先的 1–2 条可触达支线（摘要/最近触达章/计划章号）；
 *   - 禁止提前写后续章目标；未闭合伏笔条数提示。
 */
export function buildThreadBlock(input = {}) {
  try {
    const args = isPlainObject(input) ? input : {}
    const chapters = normalizeChapters(args.chapters)
    const lines = normalizePlotlines(args.plotlines)
    const planList = normalizePlanChapters(args.planChapters, chapters)
    const currentId = toPositiveInt(args.currentChapterId)
    const current = currentId > 0 ? chapters.find((c) => c.id === currentId) || null : null
    const currentOrdinal = current ? current.ordinal : 0
    const currentPlan = pickCurrentPlan(planList, args.currentChapterId, currentOrdinal)
    const currentLineIds = currentLineIdsOf(current, currentPlan, lines)
    const currentLines = []
    for (const id of currentLineIds) {
      const hit = lines.find((l) => l.id === id)
      if (hit) currentLines.push(hit)
    }
    // 当前章已在「所属线」里展示的支线，不再塞进可触达列表（避免同一行重复推荐）
    const allDue = dueSubplots({ ...args, limit: Infinity })
    const dueShown = allDue.filter((d) => !(d.id > 0 && currentLineIds.has(d.id))).slice(0, MAX_DUE_SUBPLOTS)
    const openCount = toList(args.openForeshadows).length
    const planGoal = currentPlan ? clipText(currentPlan.goal, 200) : ''
    const displayOrdinal = currentOrdinal || (currentPlan ? currentPlan.index : 0)

    const out = []
    out.push('【支线与闲笔调度】')
    out.push('- 不强制每章碰支线：本章可以只推进主线；下面列出的支线只是候选，合适就轻触一笔，不合适就略过，禁止为了「刷存在感」硬塞支线。')
    out.push('- 可选落点：本章最多安排 0–1 个支线触点 + 0–1 处日常闲笔落点（日常过场/生活细节/斗嘴/轻梗/情绪缓冲，要有功能，不设字数/次数配额）；主线和支线可以交织在同一场景里，不必单独开场景。')
    out.push('- 禁止提前写后续章目标：后续章的计划、目标与钩子只作为作者侧的调度信息，不得在正文里提前写出结果；本章只写当前章。')
    out.push('')

    if (currentLines.length) {
      out.push(displayOrdinal > 0 ? `当前章所属线（第 ${displayOrdinal} 章）：` : '当前章所属线：')
      for (const line of currentLines) {
        out.push(`- 《${clipText(line.title || '未命名剧情线', 60)}》（${kindLabel(line)}）：${clipText(line.summary, SUBPLOT_SUMMARY_MAX) || '（暂无摘要）'}`)
      }
    } else {
      out.push('当前章所属线：未指定（可按主线或任意可触达支线自然展开）。')
    }
    if (planGoal) {
      out.push(`- 本章计划目标（仅当前章，不得提前写出后续章内容）：${planGoal}`)
    }
    out.push('')

    if (dueShown.length) {
      out.push(`可触达支线（按久未触达/停滞优先，最多 ${MAX_DUE_SUBPLOTS} 条；挑 0–1 条轻触即可）：`)
      dueShown.forEach((entry, idx) => {
        out.push(`${idx + 1}. 《${clipText(entry.title || '未命名支线', 60)}》— ${describeDueEntry(entry, currentOrdinal)}`)
      })
    } else if (allDue.length > 0) {
      // 有支线登记，只是它们正属于当前章所属线、已在上面列出（不能误报成「暂无登记的支线」）。
      out.push('可触达支线：其余已登记的支线已在本章所属线中列出，不重复推荐；可另选一处有功能的日常闲笔调节节奏。')
    } else {
      out.push('可触达支线：暂无登记的支线。不要凭空硬造支线；需要调节节奏时可用一处有功能的日常闲笔代替。')
    }
    out.push('')
    out.push('触点提示：')
    out.push('- 支线触点可以很轻：一通电话、一条消息、旁人一句提起、一个小物件、一段回忆都算触达，不必展开整条支线。')
    out.push('- 日常闲笔落点（可选 0–1 处）：从人物日常、生活细节、斗嘴或情绪缓冲里自然带出，有功能即可；不设字数/次数配额，反对复述前文与重复盘算。')
    if (openCount > 0) {
      out.push(`- 未闭合伏笔 ${openCount} 条（详见伏笔块）：与本章自然相关时可顺带推进或回收 0–1 条，不强制。`)
    } else {
      out.push('- 当前没有未闭合伏笔；不必强行翻旧账。')
    }
    return out.join('\n')
  } catch {
    return '【支线与闲笔调度】\n- 不强制每章碰支线；可选 0–1 个支线触点 + 0–1 处日常闲笔落点，不设字数/次数配额。\n- 禁止提前写后续章目标；本章只写当前章。'
  }
}
