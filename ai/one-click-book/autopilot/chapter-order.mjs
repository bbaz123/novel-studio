#!/usr/bin/env node
/**
 * 一键成书 · 作品章节阅读顺序投影（NS-036 / 与 NS-020 导出顺序对齐）。
 *
 * 章节阅读顺序的唯一口径与 `ai/story-state/temporal/order.mjs` 的 `listOrder` 一致：
 *   卷（position, id）→ 卷内根章（position, id）→ 未分卷（或卷已不存在）根章（position, id）；
 *   场景是章节的子树，按 (position, id) 深度优先展开在父章之后。
 *
 * 为什么单独一个模块：`service.mjs` 的估算 / 计划 / 确认选章三处原来各自写了一份
 * `ORDER BY position ASC, id ASC` 的 SQL 与映射，既重复又跨卷交错（NS-036/NS-020）。
 * 这里用纯函数 `readingOrderChapters` 做投影，`listWorkChapters` 用调用方传入的 db
 * （不是 order.mjs 的单例连接）查询，估算 / 计划 / 确认 / 选章预览共用同一份实现。
 */

function byPositionThenId(a, b) {
  return (Number(a.position) || 0) - (Number(b.position) || 0) || (Number(a.id) || 0) - (Number(b.id) || 0)
}

/** 纯投影：输入卷与章节行，输出按阅读顺序排列的章节行（不改入参、不改行数据）。 */
export function readingOrderChapters({ volumes = [], chapters = [] } = {}) {
  const vols = (Array.isArray(volumes) ? volumes : []).slice().sort(byPositionThenId)
  const chs = (Array.isArray(chapters) ? chapters : []).slice().sort(byPositionThenId)
  const isRoot = (c) => c.parent_id === null || c.parent_id === undefined
  const roots = chs.filter(isRoot)
  const childrenOf = new Map()
  for (const c of chs) {
    if (isRoot(c)) continue
    const pid = Number(c.parent_id)
    if (!childrenOf.has(pid)) childrenOf.set(pid, [])
    childrenOf.get(pid).push(c)
  }
  const volumeIds = new Set(vols.map((v) => Number(v.id)))
  const orderedRoots = []
  for (const v of vols) {
    for (const c of roots) if (Number(c.volume_id) === Number(v.id)) orderedRoots.push(c)
  }
  for (const c of roots) {
    const vid = c.volume_id === null || c.volume_id === undefined ? null : Number(c.volume_id)
    if (vid === null || !volumeIds.has(vid)) orderedRoots.push(c)
  }
  const out = []
  const seen = new Set()
  const walk = (c) => {
    const id = Number(c.id)
    if (!Number.isFinite(id) || seen.has(id)) return
    seen.add(id)
    out.push(c)
    for (const child of childrenOf.get(id) || []) walk(child)
  }
  for (const root of orderedRoots) walk(root)
  // 环 / 父节点缺失的孤儿：按 (position,id) 追加，保证不漏章且结果确定。
  for (const c of chs) if (!seen.has(Number(c.id))) walk(c)
  return out
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)))
  } catch {
    return new Set()
  }
}

/**
 * 读取某作品的全部章节行（含估算/确认需要的字段），按阅读顺序返回。
 * 兼容缺列的精简测试库：缺 parent_id/position/plotline_id/detail_json 时按无值处理。
 */
export function listWorkChapters(db, workId) {
  const w = Number(workId) || 0
  if (!w) return []
  const cols = tableColumns(db, 'chapters')
  if (!cols.size) return []
  const pick = (name, fallback) => (cols.has(name) ? name : `${fallback} AS ${name}`)
  let volumes = []
  try {
    const vcols = tableColumns(db, 'volumes')
    if (vcols.has('position')) {
      volumes = db.prepare('SELECT id, title, position FROM volumes WHERE work_id = ? ORDER BY position ASC, id ASC').all(w)
    } else if (vcols.has('id')) {
      volumes = db.prepare('SELECT id, title, 0 AS position FROM volumes WHERE work_id = ? ORDER BY id ASC').all(w)
    }
  } catch { volumes = [] }
  const rows = db.prepare(`
    SELECT id, ${pick('title', "''")}, ${pick('content', "''")}, ${pick('target_words', '0')},
           ${pick('volume_id', 'NULL')}, ${pick('parent_id', 'NULL')}, ${pick('plotline_id', 'NULL')},
           ${pick('position', '0')}, ${pick('detail_json', "'{}'")}
    FROM chapters WHERE work_id = ? ORDER BY ${cols.has('position') ? 'position ASC, ' : ''}id ASC
  `).all(w)
  return readingOrderChapters({ volumes, chapters: rows })
}
