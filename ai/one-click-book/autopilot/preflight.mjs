#!/usr/bin/env node
/**
 * 一键成书 · 已有作品的**确定性完整性预检**。
 *
 * 设计立场：预检**先**跑确定性检查，不先花钱问模型。每一检查项都返回
 * 「状态 / 严重级 / 说明 / 证据 / 建议 / 预计调用次数 / 是否需要确认」，
 * 界面据此跳转到对应补齐位置。
 *
 * `jump` 的目标是**主界面的设置位置**（不是向导步骤名）：已有作品向导只有
 * work/preflight/style/automation/confirm 五步，没有 角色/设定/大纲 这些步骤，
 * 旧值 basis/world/cast/plot 点了等于没反应（2026-12-15 作者截图报障）。
 * 可用值由 public/one-click-book-view.js 的 SETTING_TITLES 解释，
 * 再由 public/app.js 的 window.NovelStudioOpenSetting 负责切作品 + 切视图/页签。
 *
 * 三种状态的口径（不允许混用）：
 *   · PASS    —— 事实成立（用计数/结构直接证明）
 *   · WARNING —— 可以继续，但缺东西会让生成质量下降（作者可显式接受风险）
 *   · BLOCK   —— 不补齐就不能开始（如没有章节、没有可用 AI 路由）
 * `skipped`（作者跳过）不会被记成 PASS：跳过会单独记在 run 的 consent 里，
 * 报告里仍显示原状态。
 *
 * 本模块只读数据库（只 SELECT），不写任何表、不调用模型。
 */

function safeCount(db, sql, params = []) {
  try {
    const row = db.prepare(sql).get(...params)
    return Number(row?.n) || 0
  } catch {
    return null
  }
}

function clampText(text, max = 160) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function item(fields) {
  return {
    id: fields.id,
    group: fields.group,
    label: fields.label,
    status: fields.status,
    severity: fields.severity || (fields.status === 'BLOCK' ? 'critical' : fields.status === 'WARNING' ? 'medium' : 'info'),
    message: fields.message || '',
    evidence: fields.evidence ?? null,
    suggestion: fields.suggestion || '',
    est_calls: Number(fields.est_calls) || 0,
    needs_confirm: fields.needs_confirm === true,
    fill: fields.fill || null,
    jump: fields.jump || null,
  }
}

/**
 * @param {{
 *  db: import('node:sqlite').DatabaseSync,
 *  workId: number,
 *  resolveRoute?: (args:{workId:number,purpose:string})=>object,
 *  channel?: 'auto'|'direct'|'harness',
 *  harnessAvailable?: boolean,
 * }} args
 */
export function checkOutline({rows,lines,ranges,work}, selected, mode = 'milestone') {
  const ids = new Set(selected.filter(c=>!c.skip).map(c=>Number(c.chapter_id)))
  const active = rows.filter(c=>ids.has(c.id))
  const byId = new Map(lines.map(l=>[l.id,l]))
  const bound = active.filter(c=>byId.has(c.plotline_id)).length
  const goals = active.filter(c=>c.goal).length
  const stages = ranges.filter(r=>r.id && active.some(c=>c.index>=r.from && c.index<=r.to))
  const fragmented = stages.filter((r,i)=>stages.findIndex(x=>x.id===r.id)!==i)
  const missing = active.filter(c=>!c.goal && !(mode==='arc' && byId.get(c.plotline_id)?.summary?.trim()))
  const unbound = active.filter(c=>!byId.has(c.plotline_id)).map(c=>c.index)
  const summaryGaps = [...new Set(stages.filter(r=>byId.has(r.id) && !byId.get(r.id).summary?.trim()).map(r=>r.id))]
  const label = id => clampText(byId.get(id)?.title || '剧情线',36)+' #'+id
  const where = nums => '第 '+nums.slice(0,8).join('、')+' 章'+(nums.length>8?'等 '+nums.length+' 章':'')
  // 只检测本次要写的章节。缺绑定和无可用目标会阻塞，有目标但摘要缺失或目标重复只提醒。
  const problems = [], cautions = []
  if (!lines.length) problems.push('请先在「剧情线与大纲」创建剧情线并填写摘要。')
  if (unbound.length) problems.push(where(unbound)+'没有有效挂靠，请用「平均分配 / 按章数挂靠」检查并应用。')
  if (fragmented.length) problems.push('剧情线分散在不连续的区间：'+fragmented.slice(0,4).map(r=>label(r.id)+' 从第 '+r.from+' 章再次出现').join('、')+'。请调整挂靠。')
  const needGoals = missing.filter(c=>byId.has(c.plotline_id))
  if (needGoals.length) problems.push(where(needGoals.map(c=>c.index))+(mode==='arc'
    ? '既无目标也无可用阶段摘要，请补写对应剧情线摘要或本章目标。'
    : '缺少本章目标，请在「细纲」填写或批量生成后应用。已有阶段摘要可改用弧线模式。'))
  if (summaryGaps.length) cautions.push('缺少阶段摘要：'+summaryGaps.slice(0,5).map(label).join('、')+'。请补写当前阶段要推进的事件和停止位置。')
  const groups = new Map()
  for (const c of active) {
    const goal = String(c.goal || '').replace(/\s+/g,'').slice(0,240)
    if (!goal) continue
    if (!groups.has(goal)) groups.set(goal,[])
    groups.get(goal).push(c.index)
  }
  const repeated = [...groups.values()].filter(nums=>nums.length>1)
  if (repeated.length) cautions.push(repeated.slice(0,3).map(where).join('，')+'存在重复目标。建议逐章写清谁完成什么动作、在哪一步停下。')
  const ok = problems.length===0
  let acts = []
  try { acts = JSON.parse(work.outline_json || '{}').acts } catch {}
  return { ok, mode, unbound, summaryGaps, repeated, problems, cautions, total:active.length, lines:lines.length, bound, goals,
    missing:missing.map(c=>c.index), fragmented, foundation: Array.isArray(acts) && acts.length>=3 &&
      acts.every(a=>Array.isArray(a?.beats) && a.beats.some(b=>b?.text?.trim?.())) }
}

export function runPreflight({ db, workId, outline = null, memory = null, resolveRoute = null, channel = 'auto', harnessAvailable = false }) {
  const wid = Number(workId) || 0
  const items = []
  const work = wid ? db.prepare('SELECT * FROM works WHERE id = ?').get(wid) : null

  // ── 作品元数据 ────────────────────────────────────────────────────────
  items.push(item({
    id: 'work.exists', group: 'metadata', label: '作品存在',
    status: work ? 'PASS' : 'BLOCK',
    message: work ? `作品 #${wid} 存在` : `作品 #${wid} 不存在`,
    evidence: work ? { work_id: wid, title: work.title } : { work_id: wid },
    suggestion: work ? '' : '从作品列表重新选择，或新建作品',
    jump: 'works',
  }))
  if (work) {
    items.push(item({
      id: 'work.title', group: 'metadata', label: '作品名称',
      status: String(work.title || '').trim() ? 'PASS' : 'BLOCK',
      message: String(work.title || '').trim() ? `名称：${clampText(work.title, 60)}` : '作品名称为空',
      evidence: { title: work.title || '' },
      suggestion: '在基础信息里填写作品名称',
      jump: 'work-info',
    }))
    items.push(item({
      id: 'work.description', group: 'metadata', label: '简介 / premise',
      status: String(work.description || '').trim() ? 'PASS' : 'WARNING',
      message: String(work.description || '').trim() ? `简介 ${String(work.description).length} 字` : '简介为空：模型缺少"这本书是什么"的总述',
      evidence: { chars: String(work.description || '').length },
      suggestion: '在基础信息里补一句 premise / 简介',
      jump: 'work-info',
    }))
    items.push(item({
      id: 'work.pov', group: 'metadata', label: '叙事视角',
      status: String(work.narrative_pov || '').trim() ? 'PASS' : 'WARNING',
      message: String(work.narrative_pov || '').trim() ? `视角：${clampText(work.narrative_pov, 40)}` : '未设置叙事视角',
      evidence: { narrative_pov: work.narrative_pov || '' },
      suggestion: '填写叙事视角（第一人称 / 第三人称限知 等）',
      jump: 'work-info',
    }))
    const totalChapters = Number(work.total_chapters) || 0
    items.push(item({
      id: 'work.total_chapters', group: 'metadata', label: '目标章节数',
      status: totalChapters > 0 ? 'PASS' : 'WARNING',
      message: totalChapters > 0 ? `目标 ${totalChapters} 章` : '未设置目标章节数（会按现有章节数运行）',
      evidence: { total_chapters: totalChapters },
      suggestion: '填写预计总章节数',
      jump: 'work-info',
    }))
    const words = Number(work.default_chapter_words) || 0
    items.push(item({
      id: 'work.chapter_words', group: 'metadata', label: '每章目标字数',
      status: words >= 500 && words <= 20000 ? 'PASS' : 'WARNING',
      message: `每章 ${words || '未设置'} 字${words && (words < 500 || words > 20000) ? '（超出 500–20000 的合理区间）' : ''}`,
      evidence: { default_chapter_words: words },
      suggestion: '调整每章目标字数',
      jump: 'work-info',
    }))
    const styleChars = String(work.style_positive || '').trim().length
    const redlineCount = safeCount(db, 'SELECT COUNT(*) AS n FROM writing_redlines WHERE work_id IS NULL OR work_id = ?', [wid])
    items.push(item({
      id: 'work.style', group: 'metadata', label: '文风与写作红线',
      status: (styleChars > 0 || (redlineCount || 0) > 0) ? 'PASS' : 'WARNING',
      message: styleChars > 0 || (redlineCount || 0) > 0
        ? `正向文风 ${styleChars} 字 / 适用红线 ${redlineCount ?? 0} 条`
        : '既没有正向文风，也没有红线：生成缺少约束',
      evidence: { style_positive_chars: styleChars, redlines: redlineCount },
      suggestion: '在文风与编辑规则里补正向文风或红线',
      fill: (styleChars > 0 || (redlineCount || 0) > 0)
        ? null
        : { kind: 'apply_style', label: '把向导里的文风写入作品（需确认）' },
      needs_confirm: !(styleChars > 0 || (redlineCount || 0) > 0),
      jump: 'style',
    }))
  }

  // ── 结构 ──────────────────────────────────────────────────────────────
  if (work) {
    const volumes = safeCount(db, 'SELECT COUNT(*) AS n FROM volumes WHERE work_id = ?', [wid])
    items.push(item({
      id: 'structure.volumes', group: 'structure', label: '卷结构',
      status: (volumes || 0) > 0 ? 'PASS' : 'WARNING',
      message: (volumes || 0) > 0 ? `${volumes} 卷` : '没有卷：章节会平铺在作品下',
      evidence: { volumes },
      suggestion: '创建一个默认卷，或保留平铺',
      fill: (volumes || 0) > 0 ? null : { kind: 'create_volumes', label: '创建默认卷' },
      jump: 'outline',
    }))
    const chapters = safeCount(db, 'SELECT COUNT(*) AS n FROM chapters WHERE work_id = ?', [wid])
    items.push(item({
      id: 'structure.chapters', group: 'structure', label: '章节',
      status: (chapters || 0) > 0 ? 'PASS' : 'BLOCK',
      message: (chapters || 0) > 0 ? `${chapters} 章` : '作品里没有章节：无法开始写作',
      evidence: { chapters },
      suggestion: '先创建章节骨架',
      fill: (chapters || 0) > 0 ? null : { kind: 'create_chapters', label: '按目标章节数创建空章' },
      jump: 'outline',
    }))
    const structure = db.prepare(`
      SELECT
        SUM(CASE WHEN TRIM(title) = '' THEN 1 ELSE 0 END) AS empty_titles,
        SUM(CASE WHEN content = '' OR content IS NULL THEN 1 ELSE 0 END) AS empty_content,
        SUM(CASE WHEN content <> '' THEN 1 ELSE 0 END) AS with_content,
        SUM(CASE WHEN blueprint_json <> '' THEN 1 ELSE 0 END) AS with_blueprint,
        SUM(CASE WHEN target_words > 20000 OR target_words < 0 THEN 1 ELSE 0 END) AS bad_targets,
        COUNT(*) AS total,
        COUNT(DISTINCT position) AS positions
      FROM chapters WHERE work_id = ?
    `).get(wid) || {}
    items.push(item({
      id: 'structure.empty_chapters', group: 'structure', label: '空章节',
      status: 'PASS',
      message: `空章节 ${Number(structure.empty_content) || 0} / 共 ${Number(structure.total) || 0} 章（AI 模式会逐章填充空章）`,
      evidence: { empty_content: Number(structure.empty_content) || 0, with_content: Number(structure.with_content) || 0 },
      suggestion: '',
      jump: 'outline',
    }))
    items.push(item({
      id: 'structure.chapter_titles', group: 'structure', label: '章节标题',
      status: (Number(structure.empty_titles) || 0) === 0 ? 'PASS' : 'WARNING',
      message: (Number(structure.empty_titles) || 0) === 0 ? '所有章节都有标题' : `${structure.empty_titles} 章标题为空`,
      evidence: { empty_titles: Number(structure.empty_titles) || 0 },
      suggestion: '补齐空标题（缺失时引擎会生成占位标题并记录）',
      jump: 'outline',
    }))
    items.push(item({
      id: 'structure.chapter_order', group: 'structure', label: '章节顺序',
      status: (Number(structure.positions) || 0) === (Number(structure.total) || 0) ? 'PASS' : 'WARNING',
      message: (Number(structure.positions) || 0) === (Number(structure.total) || 0)
        ? 'position 唯一，顺序连续'
        : `position 有重复（唯一值 ${structure.positions} / 章节 ${structure.total}）：顺序不稳定`,
      evidence: { positions: Number(structure.positions) || 0, total: Number(structure.total) || 0 },
      suggestion: '在作品结构里重新排序章节',
      jump: 'outline',
    }))
    items.push(item({
      id: 'structure.blueprints', group: 'structure', label: '章节蓝图覆盖',
      status: (Number(structure.with_blueprint) || 0) === (Number(structure.total) || 0) && (Number(structure.total) || 0) > 0 ? 'PASS' : 'WARNING',
      message: `已有蓝图 ${Number(structure.with_blueprint) || 0} / ${Number(structure.total) || 0} 章（缺失的会由 AI 生成蓝图）`,
      evidence: { with_blueprint: Number(structure.with_blueprint) || 0 },
      suggestion: '引擎会按 BOUNDED 流程生成蓝图，无需手工补齐',
      est_calls: Math.max(0, (Number(structure.total) || 0) - (Number(structure.with_blueprint) || 0)),
      jump: 'writing',
    }))
    const contracts = safeCount(db, 'SELECT COUNT(*) AS n FROM chapter_contracts WHERE work_id = ?', [wid])
    items.push(item({
      id: 'structure.contracts', group: 'structure', label: '章节契约',
      status: (contracts || 0) > 0 ? 'PASS' : 'WARNING',
      message: (contracts || 0) > 0 ? `${contracts} 份章节契约` : '没有章节契约（目标/必含情节点缺失时质量闸门会放宽）',
      evidence: { contracts },
      suggestion: '可在补齐向导里为每章填写目标与必含情节点',
      jump: 'detail',
    }))
    items.push(item({
      id: 'structure.target_words', group: 'structure', label: '章节目标字数',
      status: (Number(structure.bad_targets) || 0) === 0 ? 'PASS' : 'WARNING',
      message: (Number(structure.bad_targets) || 0) === 0 ? '章节目标字数在合理区间' : `${structure.bad_targets} 章目标字数异常（>20000 或 <0）`,
      evidence: { bad_targets: Number(structure.bad_targets) || 0 },
      suggestion: '修正异常的目标字数',
      jump: 'detail',
    }))
    const versions = safeCount(db, 'SELECT COUNT(*) AS n FROM chapter_save_versions WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)', [wid])
    items.push(item({
      id: 'structure.versions', group: 'structure', label: '版本历史',
      status: (versions || 0) >= 0 ? 'PASS' : 'PASS',
      message: `历史版本 ${versions ?? 0} 条（覆盖已有正文前会自动留版本）`,
      evidence: { versions },
      jump: 'writing',
    }))
  }

  // ── 设定 ──────────────────────────────────────────────────────────────
  if (work) {
    const world = safeCount(db, 'SELECT COUNT(*) AS n FROM world_entries WHERE work_id = ?', [wid])
    items.push(item({
      id: 'settings.world', group: 'settings', label: '世界设定',
      status: (world || 0) > 0 ? 'PASS' : 'WARNING',
      message: (world || 0) > 0 ? `${world} 条世界设定` : '没有世界设定：角色会漂在真空里',
      evidence: { world_entries: world },
      suggestion: '补世界规则 / 地点 / 阵营；可让 AI 生成候选后确认',
      fill: (world || 0) > 0 ? null : { kind: 'suggest_world', label: 'AI 生成世界观候选' },
      est_calls: (world || 0) > 0 ? 0 : 1,
      needs_confirm: true,
      jump: 'st',
    }))
    const terms = safeCount(db, 'SELECT COUNT(*) AS n FROM terms WHERE work_id = ?', [wid])
    items.push(item({
      id: 'settings.terms', group: 'settings', label: '术语 / 词条',
      status: (terms || 0) > 0 ? 'PASS' : 'WARNING',
      message: (terms || 0) > 0 ? `${terms} 条词条` : '没有术语词条（专有名词容易前后不一致）',
      evidence: { terms },
      suggestion: '补术语表；可让 AI 生成候选后确认',
      fill: (terms || 0) > 0 ? null : { kind: 'suggest_terms', label: 'AI 生成术语候选' },
      est_calls: (terms || 0) > 0 ? 0 : 1,
      needs_confirm: true,
      jump: 'terms',
    }))
    // NR-12：归档角色不计入预检的活跃角色数。
    const characters = safeCount(db, 'SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0', [wid])
    items.push(item({
      id: 'settings.characters', group: 'settings', label: '角色',
      status: (characters || 0) > 0 ? 'PASS' : 'WARNING',
      message: (characters || 0) > 0 ? `${characters} 个角色` : '没有角色卡：模型无法稳定维持人物',
      evidence: { characters },
      suggestion: '补主要角色与关系；可让 AI 生成候选后确认',
      fill: (characters || 0) > 0 ? null : { kind: 'suggest_characters', label: 'AI 生成角色候选' },
      est_calls: (characters || 0) > 0 ? 0 : 1,
      needs_confirm: true,
      jump: 'characters',
    }))
    const relations = safeCount(db, 'SELECT COUNT(*) AS n FROM character_relations WHERE work_id = ?', [wid])
    items.push(item({
      id: 'settings.relations', group: 'settings', label: '人物关系',
      status: (relations || 0) > 0 ? 'PASS' : ((characters || 0) > 1 ? 'WARNING' : 'PASS'),
      message: (relations || 0) > 0 ? `${relations} 条关系` : ((characters || 0) > 1 ? '有多个角色但没有关系网' : '关系网不适用'),
      evidence: { relations, characters },
      suggestion: '补人物关系（谁认识谁、谁与谁对立）',
      jump: 'characters',
    }))
    const knowledge = safeCount(db, 'SELECT COUNT(*) AS n FROM character_knowledge WHERE work_id = ?', [wid])
    items.push(item({
      id: 'settings.knowledge', group: 'settings', label: '角色知识边界',
      status: (knowledge || 0) > 0 ? 'PASS' : 'WARNING',
      message: (knowledge || 0) > 0 ? `${knowledge} 条知识边界` : '没有角色知识边界（模型可能让角色知道不该知道的事）',
      evidence: { character_knowledge: knowledge },
      suggestion: '为关键角色登记"知道什么 / 不知道什么"',
      jump: 'characters',
    }))
    const categories = safeCount(db, 'SELECT COUNT(*) AS n FROM categories WHERE work_id = ?', [wid])
    items.push(item({
      id: 'settings.categories', group: 'settings', label: '题材 / 分类',
      status: (categories || 0) > 0 ? 'PASS' : 'WARNING',
      message: (categories || 0) > 0 ? `${categories} 个分类` : '没有题材分类（不影响生成，但影响检索与题材门控）',
      evidence: { categories },
      suggestion: '可选：建一个题材分类',
      jump: 'terms',
    }))
  }

  // ── 剧情与故事状态 ────────────────────────────────────────────────────
  if (work) {
    const plotlines = safeCount(db, 'SELECT COUNT(*) AS n FROM plotlines WHERE work_id = ?', [wid])
    items.push(item({
      id: 'story.plotlines', group: 'story', label: '剧情线',
      status: (plotlines || 0) > 0 ? 'PASS' : 'WARNING',
      message: (plotlines || 0) > 0 ? `${plotlines} 条剧情线` : '没有剧情线：全书没有主线/支线结构',
      evidence: { plotlines },
      suggestion: '补主线与支线；可让 AI 生成候选后确认',
      fill: (plotlines || 0) > 0 ? null : { kind: 'suggest_plotlines', label: 'AI 生成剧情线候选' },
      est_calls: (plotlines || 0) > 0 ? 0 : 1,
      needs_confirm: true,
      jump: 'outline',
    }))
    const events = safeCount(db, 'SELECT COUNT(*) AS n FROM story_events WHERE work_id = ?', [wid])
    items.push(item({
      id: 'story.events', group: 'story', label: '事件时间线',
      status: 'PASS',
      message: `${events ?? 0} 条事件（AI 生成的事件会先落提案）`,
      evidence: { story_events: events },
      jump: 'story-state',
    }))
    const memories = safeCount(db, 'SELECT COUNT(*) AS n FROM story_memories WHERE work_id = ?', [wid])
    items.push(item({
      id: 'story.memories', group: 'story', label: '长期记忆',
      status: 'PASS',
      message: `${memories ?? 0} 条长期记忆`,
      evidence: { story_memories: memories },
      jump: 'memory',
    }))
    const foreshadows = (() => {
      try {
        return db.prepare(`
          SELECT
            SUM(CASE WHEN foreshadow_status <> 'resolved' AND foreshadow_status <> 'dropped' THEN 1 ELSE 0 END) AS open_count,
            SUM(CASE WHEN foreshadow_status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count
          FROM story_events WHERE work_id = ? AND kind = 'foreshadow'
        `).get(wid) || {}
      } catch {
        // 旧库/最小测试库可能没有该表：按"0 条伏笔"处理而不是让整个预检抛错。
        return { open_count: 0, resolved_count: 0 }
      }
    })()
    items.push(item({
      id: 'story.foreshadows', group: 'story', label: '伏笔',
      status: 'PASS',
      message: `未闭合 ${Number(foreshadows.open_count) || 0} 条 / 已回收 ${Number(foreshadows.resolved_count) || 0} 条`,
      evidence: { open: Number(foreshadows.open_count) || 0, resolved: Number(foreshadows.resolved_count) || 0 },
      jump: 'story-state',
    }))
    const pending = (safeCount(db, 'SELECT COUNT(*) AS n FROM story_event_proposals WHERE work_id = ? AND status = ?', [wid, 'pending']) || 0)
      + (safeCount(db, 'SELECT COUNT(*) AS n FROM story_memory_proposals WHERE work_id = ? AND status = ?', [wid, 'pending']) || 0)
      + (safeCount(db, 'SELECT COUNT(*) AS n FROM story_state_proposals WHERE work_id = ? AND status = ?', [wid, 'pending']) || 0)
    items.push(item({
      id: 'story.pending_proposals', group: 'story', label: '未处理提案',
      status: pending === 0 ? 'PASS' : 'WARNING',
      message: pending === 0 ? '没有未处理提案' : `${pending} 条未处理提案（建议先处理，避免新旧状态混杂）`,
      evidence: { pending },
      suggestion: '先到故事状态页采纳/拒绝旧提案',
      jump: 'story-state',
    }))
    const cfg = (() => {
      try { return db.prepare('SELECT * FROM story_state_config WHERE work_id = ?').get(wid) } catch { return null }
    })()
    items.push(item({
      id: 'story.story_state', group: 'story', label: '故事状态开关',
      status: cfg && Number(cfg.enabled) ? 'PASS' : 'WARNING',
      message: cfg && Number(cfg.enabled) ? '故事状态已启用（会走提案/快照/校验链路）' : '故事状态未启用：只有基础上下文，没有正典提案链',
      evidence: cfg ? { enabled: Number(cfg.enabled), temporal_enabled: Number(cfg.temporal_enabled) || 0 } : null,
      suggestion: '在故事状态页启用（或不启用并接受限制）',
      jump: 'story-state',
    }))
    const snapshots = safeCount(db, 'SELECT COUNT(*) AS n FROM story_snapshots WHERE work_id = ?', [wid])
    items.push(item({
      id: 'story.snapshots', group: 'story', label: '故事状态快照',
      status: (snapshots || 0) > 0 ? 'PASS' : 'WARNING',
      message: (snapshots || 0) > 0 ? `${snapshots} 个快照` : '没有快照：状态写入后回滚点不足',
      evidence: { snapshots },
      suggestion: '故事状态启用后会自动建快照',
      jump: 'story-state',
    }))
    const validations = safeCount(db, 'SELECT COUNT(*) AS n FROM story_validations WHERE work_id = ?', [wid])
    items.push(item({
      id: 'story.validations', group: 'story', label: '状态校验记录',
      status: 'PASS',
      message: `${validations ?? 0} 条校验记录`,
      evidence: { validations },
      jump: 'temporal-settings',
    }))
    const failedRepairs = safeCount(db, "SELECT COUNT(*) AS n FROM story_repair_runs WHERE work_id = ? AND status IN ('failed','blocked')", [wid])
    items.push(item({
      id: 'story.failed_repairs', group: 'story', label: '失败修复任务',
      status: (failedRepairs || 0) === 0 ? 'PASS' : 'WARNING',
      message: (failedRepairs || 0) === 0 ? '没有失败的历史修复任务' : `${failedRepairs} 个失败修复任务`,
      evidence: { failed_repairs: failedRepairs },
      suggestion: '先清理/重试历史失败修复',
      jump: 'temporal-settings',
    }))
  }

  // ── AI 与工具 ─────────────────────────────────────────────────────────
  if (work) {
    let route = null
    let routeError = null
    if (typeof resolveRoute === 'function') {
      try {
        route = resolveRoute({ workId: wid, purpose: 'writing' })
      } catch (e) {
        routeError = String(e && e.message || e)
      }
    }
    const routeOk = !!(route && route.ok === true)
    const harnessUsable = channel === 'harness' && harnessAvailable
    items.push(item({
      id: 'ai.route', group: 'ai', label: 'AI 路由（正文生成）',
      status: routeOk || typeof resolveRoute !== 'function' || harnessUsable ? 'PASS' : 'BLOCK',
      message: typeof resolveRoute !== 'function'
        ? '未注入路由解析（离线检查模式）'
        : routeOk
          ? `路由：${route.route?.source || 'unknown'} → 配置 #${route.config?.id ?? '?'}（${route.config?.name || ''} / ${route.config?.model || ''}）`
          : harnessUsable
            ? 'Harness 通道使用 dsh 自己的模型设置（不依赖 api_configs / model_routes）'
            : `无法解析 AI 路由：${route?.reason || routeError || 'NO_ROUTE'}${route?.detail ? `（${clampText(route.detail)}）` : ''}`,
      evidence: routeOk ? {
        source: route.route?.source || '', config_id: route.config?.id ?? null,
        model: route.config?.model || '', has_api_key: route.has_api_key === true,
      } : (route ? { reason: route.reason || '', detail: route.detail || '', harness_fallback: harnessUsable } : null),
      suggestion: routeOk || harnessUsable ? '' : '到 AI 设置里为写作用途配置路由（只有一个可用配置时可直接使用）',
      jump: 'ai',
    }))
    const usable = safeCount(db, "SELECT COUNT(*) AS n FROM api_configs WHERE TRIM(api_key) <> '' OR base_url LIKE 'http://127.0.0.1%' OR base_url LIKE 'http://localhost%'")
    items.push(item({
      id: 'ai.configs', group: 'ai', label: '可用 AI 配置',
      status: (usable || 0) > 0 ? 'PASS' : harnessUsable ? 'WARNING' : 'BLOCK',
      message: (usable || 0) > 0
        ? `${usable} 个可用配置`
        : harnessUsable
          ? '没有本地 API 配置：Harness 通道使用 dsh 自己的模型设置（实际费用会显示未知）'
          : '没有任何可用 API 配置（无 key 且非本地回环地址）',
      evidence: { usable_configs: usable, harness_fallback: harnessUsable },
      suggestion: (usable || 0) > 0 ? '' : (harnessUsable ? '确认 dsh profile 的模型设置可用；费用未知需在确认页显式接受' : '在 AI 设置里添加配置；本地假模型用 http://127.0.0.1:<port> 可免 key'),
      jump: 'ai',
    }))
    items.push(item({
      id: 'ai.channel', group: 'ai', label: '执行通道',
      status: channel === 'harness' && !harnessAvailable ? 'BLOCK' : 'PASS',
      message: channel === 'harness'
        ? (harnessAvailable ? 'Harness 通道可用（需要 dsh 与 novel-writing 插件）' : '选择了 Harness 通道，但本机 dsh 不可用')
        : channel === 'direct' ? '直连流式通道' : '自动选择（按现有模型路由）',
      evidence: { channel, harness_available: harnessAvailable },
      suggestion: channel === 'harness' && !harnessAvailable ? '切回直连，或先安装/配置 DeepSeek Harness' : '',
      jump: 'ai',
    }))
    const storyTools = safeCount(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('story_events','story_state_config','chapter_contracts')")
    items.push(item({
      id: 'ai.tools', group: 'ai', label: '故事工具可用性',
      status: (storyTools || 0) >= 3 ? 'PASS' : 'WARNING',
      message: (storyTools || 0) >= 3 ? '事件 / 状态 / 契约表齐备' : '部分故事状态表缺失：提案链会降级',
      evidence: { matched_tables: storyTools },
      suggestion: '检查数据库迁移是否完整',
      jump: 'story-state',
    }))
  }

  if (outline) {
    items.push(item({id:'NEEDS_OUTLINE_PLAN',group:'story',label:'阶段与本章目标',
      status:outline.ok ? 'PASS' : 'BLOCK', evidence:outline,
      message:`${outline.lines} 条剧情线，已挂靠 ${outline.bound}/${outline.total}，有目标 ${outline.goals}/${outline.total}${outline.fragmented.length?'，阶段区间不连续':''}`,
      suggestion:(outline.problems || []).join(' ')}))
    if (outline.cautions?.length) items.push(item({id:'outline.clarity',group:'story',label:'阶段摘要与目标区分度',
      status:'WARNING',message:outline.cautions.join(' '),suggestion:'核对后重新检测，确认无误也可接受警告继续。'}))
    if (!outline.foundation) items.push(item({id:'outline.foundation',group:'story',label:'故事基石',status:'WARNING',message:'三幕节拍尚未补齐，可在故事设计中完善。'}))
  }
  if (memory) items.push(item({id:'memory.source',group:'story',label:'记忆来源',status:'PASS',
    message:`${memory.source==='openviking'?'OpenViking':'本地副本'}，待同步 ${Number(memory.pending)}，不影响写作`}))
  const blocking = items.filter((i) => i.status === 'BLOCK')
  const warnings = items.filter((i) => i.status === 'WARNING')
  const passed = items.filter((i) => i.status === 'PASS')
  return {
    ...(outline ? {outline, ...(!outline.ok ? {code:'NEEDS_OUTLINE_PLAN'} : {})} : {}),
    work_id: wid,
    scanned_at: new Date().toISOString(),
    verdict: blocking.length > 0 ? 'BLOCK' : warnings.length > 0 ? 'WARN' : 'PASS',
    items,
    summary: {
      total: items.length,
      passed: passed.length,
      warnings: warnings.length,
      blocking: blocking.length,
    },
    blocking_ids: blocking.map((i) => i.id),
    warning_ids: warnings.map((i) => i.id),
    /** 需要作者显式接受风险的项（UI 用）。 */
    needs_risk_accept: warnings.length > 0,
    estimate_calls_for_fills: items.reduce((n, i) => n + (i.est_calls || 0), 0),
  }
}

/** 把预检结果压成 run.plan_json 里只需长期保存的摘要（不存逐条大证据）。 */
export function preflightDigest(preflight) {
  // 新作品向导没有预检步骤：session.preflight 是 `{}`（parseJson 的默认值）而不是 null。
  // 这里不能只判 `!preflight`：空对象是 truthy，接着对 undefined 的 items 调 .map，
  // 会让「新建作品 → 最终确认」100% 报 "Cannot read properties of undefined (reading 'map')"。
  // 只有真正扫描过（有 scanned_at + items 数组）的预检才值得快照进 plan_json。
  if (!preflight || !preflight.scanned_at || !Array.isArray(preflight.items)) return null
  return {
    verdict: preflight.verdict,
    summary: preflight.summary,
    blocking_ids: preflight.blocking_ids,
    warning_ids: preflight.warning_ids,
    scanned_at: preflight.scanned_at,
    items: preflight.items.map((i) => ({
      id: i.id, group: i.group, label: i.label, status: i.status,
      severity: i.severity, message: i.message, suggestion: i.suggestion,
      est_calls: i.est_calls, needs_confirm: i.needs_confirm,
    })),
  }
}
