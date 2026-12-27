#!/usr/bin/env node
/**
 * scripts/test-one-click-book-wiring.mjs —— P1-1 上下文 / canon / 状态接线离线验收（零计费）。
 *
 * 真启动隔离工坊实例（独立 NOVELSTUDIO_DATA_DIR / 随机端口 / 独立 OCB 根目录），
 * 模型端点指向本机 fake provider（SSE 流式、固定 usage），没有任何真实 API 调用。
 *
 * 覆盖（P1-1）：
 *   1. canon 注入：无 keywords 的 world_entry 从标题/内容生成关键词；corpus 含蓝图与 plan goal；
 *      自动入典的词条进入后续章节 prompt；
 *   2. 角色去重/状态：add character 合并到可证明同一的既有角色；跨 run 重名卡只留最新一张；
 *      时态 overlay 未登记时不清空角色 status（保留旧值并标注待确认）；归档角色不进出场；
 *   3. 事件/伏笔窗口：事件按规则/实体保留关键事实；伏笔优先保留开篇承诺；
 *   4. 审计字段：ocb_steps.CONTEXT 的 sources / trimmed_layers 非空（字段名与 assembler 对齐）；
 *   5. 计划层收窄：无 goal 章不再注入全量 outline，改为 ±1 章；
 *   6. 状态层不静默为空：开启 story_state 而上下文无事实/绑定 pending 时，运行账本写
 *      STORY_STATE_UNAVAILABLE 决策 + warning 事件，提交回执 detail.story_state 留痕；
 *   7. story_events.created_at 统一 ISO（canon 写入的空格格式被归一）；
 *   8. Phase 2 事实账本接线：commit 带 fact_ledger → 同事务写 ocb_fact_ledger；失败整章回滚；
 *      旧命令（无 fact_ledger）digest/回执不变；应用后幂等回放不重复写；load/replace 按 work_id+run_id 隔离；
 *      pending_author 计数进回执摘要。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createAssert, createClient, startIsolatedServer } from '../tests/temporal/http-harness.mjs'
import { commitChapterAtomically, commitDigest } from '../ai/one-click-book/autopilot/commit.mjs'
import { loadLedgerEntries, insertLedgerEntries, replaceLedgerEntries } from '../ai/one-click-book/autopilot/fact-ledger-store.mjs'

const a = createAssert()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-wiring-'))
const OCB_ROOT = path.join(TMP, 'book-project')
fs.mkdirSync(OCB_ROOT, { recursive: true })

const SAFE_PROSE = (() => {
  const paragraphs = [
    '林川把车票压在掌心，纸边被汗浸软。站台尽头的灯管一闪一灭，像有人在数拍子。他没有往前走，先听了一分钟，确认脚下没有回声。',
    '老周说过，旧站台只在夜班车过后开一次门。林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。他记下时间，翻开随身带的笔记本，写下“二十三点四十七分”。',
    '门确实开了。不是他面前这扇，而是检票口后面那道窄缝。风从缝里出来，带着旧报纸和机油的味道。林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
    '他走进去时没有回头。身后那盏灯管终于灭了，站台安静得只剩他的脚步。笔记本上的时间还在，纸页却没有再翻动。',
    '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。他把这一页拍下来，又把本子按原样合上，退回到灯下。',
    '回程的台阶比来时多。他数到第三十级时停下，听见上面有人在咳嗽。咳嗽声很短，随后是一句听不清的问话。林川没有回答，把车票举到灯下。',
    '问话的人没有再说话。台阶上面的门开了一线，光落下来，正好照亮他手里的票根。林川把票收回口袋，抬脚往上走。',
    '门上钉着三根铁楔。林川数了一遍，没有伸手去碰。',
  ]
  return paragraphs.join('\n\n')
})()

// ── fake OpenAI 兼容 provider（SSE 流式 + 非流式，固定 usage）────────────────
const providerLog = []
let blueprintCalls = 0
function sseReply(res, content) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
  const half = Math.ceil(content.length / 2)
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, half) } }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(half) } }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 20 } } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}
function jsonReply(res, content) {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    id: 'stub', object: 'chat.completion', model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
  }))
}
const provider = http.createServer((req, res) => {
  if (req.method !== 'POST' || !String(req.url).includes('/chat/completions')) {
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
    return
  }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let parsed = {}
    try { parsed = JSON.parse(body) } catch { parsed = {} }
    const user = (parsed.messages || []).map((m) => String(m.content || '')).join('\n')
    providerLog.push({ model: parsed.model, stream: parsed.stream === true, user })
    let content
    if (user.includes('结构编辑')) {
      blueprintCalls += 1
      const bp = {
        goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600,
      }
      if (blueprintCalls === 1) {
        bp.canon_changes = [
          { op: 'add', target: 'character', data: { name: '娄七娘', identity: '掌灯人', status: '在粮道' }, reason: '登场', evidence: '正文' },
          { op: 'add', target: 'world_entry', data: { title: '粮道冻土敲击规则', content: '敲三下可使冻土退半尺，敲多则合得更快。', keywords: '' }, reason: '规则', evidence: '正文' },
          { op: 'add', target: 'foreshadow', data: { summary: '粮道冻土的承诺：三楔归位' }, reason: '埋线', evidence: '正文' },
        ]
      }
      content = JSON.stringify(bp)
    } else if (user.includes('状态记录员')) {
      content = JSON.stringify({
        events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }],
        memory: '林川发现旧站台登记簿上有一个新名字。',
      })
    } else {
      content = SAFE_PROSE
    }
    if (parsed.stream === true) sseReply(res, content)
    else jsonReply(res, content)
  })
})

let server = null
let client = null
let fakeDataDir = ''
try {
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const providerPort = provider.address().port
  server = await startIsolatedServer({
    tag: 'ocb-wiring',
    env: {
      NOVELSTUDIO_OCB_ROOT: OCB_ROOT,
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      TEMP: TMP,
      TMP: TMP,
    },
  })
  fakeDataDir = server.dataDir
  client = createClient(server.base)
  const api = client.api
  const cfg = await api('POST', '/api/api_configs', {
    name: 'wiring-fake', base_url: `http://127.0.0.1:${providerPort}`,
    api_key: 'sk-wiring-stub-not-billed', model: 'deepseek-flash', temperature: 0.6, max_tokens: 4096,
  })
  a.ok('W0 假模型配置已建立（零计费）', cfg.status === 201 && cfg.json && cfg.json.id > 0, `status=${cfg.status}`)
  const cfgId = Number(cfg.json.id)
  const readDb = () => new DatabaseSync(path.join(fakeDataDir, 'novel.db'), { readOnly: true })

  // ── 1. 蓝图进入 corpus + 事件/伏笔窗口 ───────────────────────────────────
  const w1 = await api('POST', '/api/works', { title: '接线上下文之书', description: '铁楔与粮道的悬疑故事', default_chapter_words: 600, total_chapters: 3 })
  a.ok('W1 作品已建立', w1.status === 201 && w1.json && w1.json.id > 0, `status=${w1.status}`)
  const W1 = Number(w1.json.id)
  const cEvt = await api('POST', '/api/chapters', { work_id: W1, title: '第3章', summary: '铁楔与粮道规矩', content: '', position: 2 })
  a.ok('W1 章节已建立', cEvt.status === 201, `status=${cEvt.status}`)
  const cEvtId = Number(cEvt.json.id)
  // 词条无 keywords：只能靠从标题/内容派生的关键词 + corpus 里的蓝图命中
  const we = await api('POST', '/api/world_entries', { work_id: W1, title: '暗号蓝鲸', content: '门后刻着一圈套一圈的暗记。', keywords: '', priority: 50, is_pinned: 0 })
  a.ok('W1 无关键词世界词条已建立', we.status === 201, `status=${we.status} ${we.text.slice(0, 120)}`)
  const weId = Number(we.json.id)
  const bp = await api('PUT', '/api/novel/chapter_blueprint', {
    work_id: W1, chapter_id: cEvtId,
    blueprint: { scene_goal: '找到暗号蓝鲸留下的暗记', plot_points: [], conflicts: '', character_changes: '', hook: '', references: '' },
  })
  a.ok('W1 蓝图写入', bp.status === 200, `status=${bp.status} ${bp.text.slice(0, 120)}`)
  // 关键规则事件（最早写入） + 40 条噪声，验证事件窗口「保留关键事实」而不是只取最近 30 条。
  const ruleEv = await api('POST', '/api/novel/events', {
    work_id: W1, chapter_id: cEvtId, kind: 'event',
    summary: '粮道规矩：三根铁楔分别钉在顶梁、底部、侧面，拔两根后冻土会拱起堵路。',
  })
  a.ok('W1 关键规则事件已写入', ruleEv.status === 201, `status=${ruleEv.status}`)
  for (let i = 0; i < 40; i += 1) {
    await api('POST', '/api/novel/events', {
      work_id: W1, chapter_id: cEvtId, kind: 'event',
      summary: `无关噪声事件${i}：风吹过院子里的树叶，远处有人关上窗户。`,
    })
  }
  // 开篇承诺（最早）+ 23 条后续伏笔：最近 20 条窗口会挤掉最早的承诺。
  const earlyPromise = await api('POST', '/api/novel/events', {
    work_id: W1, chapter_id: cEvtId, kind: 'foreshadow',
    summary: '开篇承诺：走廊尽头第三间办公室的循环录像',
  })
  await api('POST', '/api/novel/events', { work_id: W1, chapter_id: cEvtId, kind: 'foreshadow', summary: '开篇承诺二：张姐手里那沓报表' })
  for (let i = 0; i < 23; i += 1) {
    await api('POST', '/api/novel/events', { work_id: W1, chapter_id: cEvtId, kind: 'foreshadow', summary: `后续伏笔${i}：门外的脚步与纸签` })
  }
  const ctx1 = await api('GET', `/api/novel/context?work_id=${W1}&chapter_id=${cEvtId}&mode=full`)
  a.ok('W1 上下文装配 200', ctx1.status === 200, `status=${ctx1.status} ${ctx1.text.slice(0, 160)}`)
  const j1 = ctx1.json || {}
  const assembled1 = String(j1.assembled || '')
  a.ok('P1-1 corpus 补 blueprint：无 keywords 词条按标题派生关键词并被蓝图命中（世界层/响应可见）',
    Array.isArray(j1.world_entries) && j1.world_entries.some((w) => Number(w.id) === weId) && assembled1.includes('暗号蓝鲸'),
    JSON.stringify((j1.world_entries || []).map((w) => w.title)))
  a.ok('P1-1 事件窗口：30 条上限内仍保留早先的关键规则事件（不再只看最近 30 条）',
    Array.isArray(j1.events) && j1.events.length <= 30
    && j1.events.some((e) => String(e.summary).includes('粮道规矩：三根铁楔')),
    `events=${(j1.events || []).length} / keys=${(j1.events || []).map((e) => String(e.summary).slice(0, 12)).join('|')}`)
  a.ok('P1-1 伏笔窗口：≤20 条且优先保留最早的开篇承诺',
    Array.isArray(j1.open_foreshadows) && j1.open_foreshadows.length <= 20
    && j1.open_foreshadows.some((e) => String(e.summary).includes('走廊尽头第三间办公室的循环录像'))
    && assembled1.includes('开篇承诺：走廊尽头第三间办公室的循环录像'),
    `open=${(j1.open_foreshadows || []).length}`)

  // ── 2. 角色去重 + 时态 overlay 未登记不清空 status ────────────────────────
  const w2 = await api('POST', '/api/works', { title: '接线角色之书', description: '角色去重测试', default_chapter_words: 600, total_chapters: 2 })
  const W2 = Number(w2.json.id)
  a.ok('W2 作品已建立', w2.status === 201 && W2 > 0)
  const c2a = await api('POST', '/api/chapters', { work_id: W2, title: '第1章', content: '', position: 0 })
  const c2aId = Number(c2a.json.id)
  const mkChar = (body) => api('POST', '/api/characters', { work_id: W2, ...body })
  const chOld = await mkChar({ name: ' 辰舟', status: '旧辰舟状态', identity: '旧卡' })
  const chNew = await mkChar({ name: '辰舟', status: '新辰舟状态', identity: '新卡' })
  const liOld = await mkChar({ name: '娄七娘（掌灯人，领子时格·噬夜鼠窟）', status: '旧娄七娘状态', identity: '旧卡' })
  const liNew = await mkChar({ name: '娄七娘', status: '新娄七娘状态', identity: '新卡' })
  const ratOld = await mkChar({ name: '子鼠（秘境里叫它“啮夜”，它认这个名字）', status: '旧鼠状态', identity: '旧卡' })
  const ratNew = await mkChar({ name: '啮夜', status: '新啮夜状态', identity: '新卡' })
  const archived = await mkChar({ name: '归档人', status: '已归档', identity: '归档', archived: 1 })
  a.ok('W2 新旧/归档角色已建立', [chOld, chNew, liOld, liNew, ratOld, ratNew, archived].every((r) => r.status === 201), [chOld.status, chNew.status, liOld.status, liNew.status, ratOld.status, ratNew.status, archived.status].join(','))
  const ids2 = [chOld, chNew, liOld, liNew, ratOld, ratNew, archived].map((r) => Number(r.json.id))
  const onTemporal = await api('PUT', '/api/novel/state/temporal', { work_id: W2, temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false })
  a.ok('W2 时态引擎开启', onTemporal.status === 200 && onTemporal.json && onTemporal.json.config && onTemporal.json.config.enabled === true, `status=${onTemporal.status} ${onTemporal.text.slice(0, 160)}`)
  const chRow = await api('GET', `/api/chapters/${c2aId}`)
  const putCh = await api('PUT', `/api/chapters/${c2aId}`, {
    ...chRow.json, summary: '辰舟与娄七娘、啮夜在粮道遇见归档人', context_character_ids: ids2.join(','),
  })
  a.ok('W2 章节强制带入 7 张角色卡并写入摘要', putCh.status === 200, `status=${putCh.status} ${putCh.text.slice(0, 160)}`)
  const ctx2 = await api('GET', `/api/novel/context?work_id=${W2}&chapter_id=${c2aId}&mode=full`)
  const j2 = ctx2.json || {}
  const scene = Array.isArray(j2.scene_characters) ? j2.scene_characters : []
  const byName = (n) => scene.filter((c) => String(c.name) === n)
  a.ok('P1-1 角色去重：同名跨 run 旧卡不进阵容，只留最新一张（辰舟/娄七娘/啮夜）',
    ctx2.status === 200 && byName('辰舟').length === 1 && byName('娄七娘').length === 1 && byName('啮夜').length === 1
    && !scene.some((c) => String(c.name).trim() === '辰舟' && String(c.name) !== '辰舟')
    && !scene.some((c) => String(c.name).includes('（掌灯人'))
    && byName('辰舟')[0].id === Number(chNew.json.id)
    && byName('娄七娘')[0].id === Number(liNew.json.id)
    && byName('啮夜')[0].id === Number(ratNew.json.id),
    JSON.stringify(scene.map((c) => ({ id: c.id, name: c.name, status: c.status }))))
  a.ok('P1-1 归档角色不进出场（即使被 forced）', !scene.some((c) => String(c.name) === '归档人'))
  a.ok('P1-1 时态 overlay 未登记不清空 status：保留角色卡旧值并标注待确认',
    byName('辰舟').length === 1 && String(byName('辰舟')[0].status).includes('新辰舟状态')
    && String(byName('辰舟')[0].status).includes('待确认')
    && byName('辰舟')[0].status_source === 'character_card_unconfirmed'
    && String(j2.assembled || '').includes('新辰舟状态')
    && !String(j2.assembled || '').includes('旧辰舟状态'),
    JSON.stringify(byName('辰舟')))
  a.ok('P1-1 去重计数进 temporal_context 审计', j2.temporal_context && j2.temporal_context.filtered && Number(j2.temporal_context.filtered.cast_duplicates_hidden) >= 3, JSON.stringify(j2.temporal_context && j2.temporal_context.filtered))

  // ── 3. OCB 全链路：canon 合并/关键词、审计字段、计划收窄、story_state 告警 ──
  const w3 = await api('POST', '/api/works', { title: '接线成书之书', description: '铁楔与粮道的故事', default_chapter_words: 600, total_chapters: 4, narrative_pov: '第三人称' })
  const W3 = Number(w3.json.id)
  a.ok('W3 作品已建立', w3.status === 201 && W3 > 0)
  const chIds3 = []
  const summaries3 = ['', '粮道冻土里敲三下，冻土退半尺', '', '第四区标']
  for (let i = 0; i < 4; i += 1) {
    const ch = await api('POST', '/api/chapters', { work_id: W3, title: `第${i + 1}章`, summary: summaries3[i], content: '', position: i, target_words: 600 })
    chIds3.push(Number(ch.json.id))
  }
  a.ok('W3 4 章已建立', chIds3.length === 4 && chIds3.every((x) => x > 0))
  const liSeed = await api('POST', '/api/characters', { work_id: W3, name: '娄七娘（掌灯人，领子时格·噬夜鼠窟）', status: '旧状态', identity: '掌灯人' })
  a.ok('W3 既有带注释的角色卡已建立', liSeed.status === 201, `status=${liSeed.status}`)
  const weSeed = await api('POST', '/api/world_entries', { work_id: W3, title: '既有粮道设定', content: '粮道最窄处有三根铁楔。', keywords: '', priority: 50, is_pinned: 0 })
  a.ok('W3 既有世界词条已建立', weSeed.status === 201)
  // 35 条长事件 → events 层超 cap 1800 被截断，用于断言 CONTEXT 的 trimmed_layers 非空
  for (let i = 0; i < 35; i += 1) {
    await api('POST', '/api/novel/events', {
      work_id: W3, chapter_id: chIds3[0], kind: 'event',
      summary: `粮道事件记录${i}：${'铁楔与冻土的细节。'.repeat(10)}`,
    })
  }
  const onTemporal3 = await api('PUT', '/api/novel/state/temporal', { work_id: W3, temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false })
  a.ok('W3 时态引擎开启（story_state 层本次将为空/待确认）', onTemporal3.status === 200 && onTemporal3.json && onTemporal3.json.config && onTemporal3.json.config.enabled === true, `status=${onTemporal3.status} ${onTemporal3.text.slice(0, 160)}`)
  const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: W3, channel: 'direct', config_id: cfgId })
  a.ok('W3 OCB 向导已建立', wiz.status === 201 && wiz.json && wiz.json.wizard && wiz.json.wizard.wizard_id, `status=${wiz.status} ${wiz.text.slice(0, 200)}`)
  const wizardId = wiz.json.wizard.wizard_id
  const autoStep = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, {
    step: 'automation', data: { budget_cny: 2, api_call_limit: 60, auto_propose_events: false, auto_propose_memory: false, auto_repair: true, max_repairs_per_chapter: 0, review_enabled: false },
  })
  a.ok('W3 自动化步骤写入', autoStep.status === 200, `status=${autoStep.status} ${autoStep.text.slice(0, 160)}`)
  const styleStep = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'style', data: { style_positive: '克制', auto_repair: true } })
  a.ok('W3 风格步骤写入', styleStep.status === 200, `status=${styleStep.status} ${styleStep.text.slice(0, 160)}`)
  const pre = await api('POST', `/api/one-click-book/wizard/${wizardId}/preflight`)
  a.ok('W3 预检返回', pre.status === 200 && pre.json && pre.json.preflight, `status=${pre.status} ${pre.text.slice(0, 200)}`)
  const warningIds = (pre.json && pre.json.preflight && pre.json.preflight.warning_ids) || []
  const preAccepted = await api('POST', `/api/one-click-book/wizard/${wizardId}/preflight`, { accepted_warning_ids: warningIds })
  a.ok('W3 风险警告已显式接受', preAccepted.status === 200, `status=${preAccepted.status} ${preAccepted.text.slice(0, 160)}`)
  const est = await api('POST', `/api/one-click-book/wizard/${wizardId}/estimate`)
  a.ok('W3 估算返回 consent hash', est.status === 200 && est.json && est.json.consent && est.json.consent.hash, `status=${est.status} ${est.text.slice(0, 200)}`)
  const logStart = providerLog.length
  const confirm = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, {
    confirmed: true, consent_hash: est.json && est.json.consent ? est.json.consent.hash : '', accept_warnings: true, accept_placeholder_chapters: true,
  })
  a.ok('W3 确认启动运行', confirm.status === 201 && confirm.json && confirm.json.run && confirm.json.run.run_id, `status=${confirm.status} ${confirm.text.slice(0, 300)}`)
  const runId = confirm.json && confirm.json.run ? confirm.json.run.run_id : ''
  let detail = null
  if (runId) {
    const t0 = Date.now()
    for (;;) {
      if (Date.now() - t0 > 120000) throw new Error(`运行未在 120s 内结束（最后 ${detail && detail.run && detail.run.status} / ${detail && detail.run && detail.run.failure_code} / ${detail && detail.run && detail.run.failure_message}）`)
      const r = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`)
      if (r.status !== 200 || !r.json) throw new Error(`读取运行失败：HTTP ${r.status} ${r.text.slice(0, 200)}`)
      detail = r.json
      const st = detail.run && detail.run.status
      if (['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(st)) break
      await sleep(250)
    }
  }
  a.ok('W3 运行到 EXPORT_READY 且 4 章全部提交',
    !!detail && detail.run.status === 'EXPORT_READY' && Number(detail.progress.chapters_done) === 4,
    detail ? `status=${detail.run.status} done=${detail.progress.chapters_done}/${detail.progress.chapters_total} failure=${detail.run.failure_code}/${detail.run.failure_message} ${JSON.stringify((detail.steps || []).filter((s) => s.step === 'QUALITY_CHECK').map((s) => s.detail))} ${JSON.stringify((detail.decisions || []).filter((d) => /QUALITY|BLUEPRINT/.test(d.decision)).map((d) => `${d.decision}:${String(d.reason || '').slice(0, 120)}`))}` : 'no run')
  const ctxSteps = (detail.steps || []).filter((s) => s.step === 'CONTEXT' && s.status === 'DONE')
  a.ok('P1-1 CONTEXT 审计字段非空：sources 与 trimmed_layers 均可回答「哪层哪条进了上下文、哪层被截」',
    ctxSteps.length === 4
    && ctxSteps.every((s) => s.detail && Array.isArray(s.detail.sources) && s.detail.sources.length > 0)
    && ctxSteps.some((s) => s.detail && Array.isArray(s.detail.trimmed_layers) && s.detail.trimmed_layers.includes('events')),
    JSON.stringify(ctxSteps.map((s) => ({ ch: s.chapter_id, sources: ((s.detail && s.detail.sources) || []).length, trimmed: s.detail && s.detail.trimmed_layers }))))
  a.ok('P1-1 CONTEXT 审计字段落库：layer_sources（逐层来源/截断）+ story_state_status + warnings',
    ctxSteps.length === 4
    && ctxSteps.every((s) => s.detail && Array.isArray(s.detail.layer_sources) && s.detail.layer_sources.length > 0
      && s.detail.layer_sources.every((l) => l && Array.isArray(l.sourceIds) && typeof l.id === 'string' && l.id !== '')
      && s.detail.story_state_status && typeof s.detail.story_state_status === 'object'
      && typeof s.detail.story_state_status.status === 'string'
      && Array.isArray(s.detail.warnings) && s.detail.warnings.length > 0),
    JSON.stringify(ctxSteps.map((s) => ({
      ch: s.chapter_id,
      layers: ((s.detail && s.detail.layer_sources) || []).length,
      story_state_status: s.detail && s.detail.story_state_status && s.detail.story_state_status.status,
      warnings: ((s.detail && s.detail.warnings) || []).length,
    }))))
  const decisions = detail.decisions || []
  a.ok('P1-1 状态层不静默为空：运行账本写 STORY_STATE_UNAVAILABLE 决策（明示 story_state: empty/pending）',
    decisions.some((d) => d.decision === 'STORY_STATE_UNAVAILABLE' && /story_state: (empty|pending|failed)/.test(String(d.reason || ''))),
    JSON.stringify(decisions.filter((d) => d.decision === 'STORY_STATE_UNAVAILABLE').map((d) => d.reason)))
  const warnEvents = (detail.events || []).filter((e) => e.type === 'warning' && e.payload && e.payload.code === 'STORY_STATE_UNAVAILABLE')
  a.ok('P1-1 状态层 warning 事件进事件流', warnEvents.length >= 1 && warnEvents.every((e) => /story_state: (empty|pending|failed)/.test(String(e.payload.message || ''))), JSON.stringify(warnEvents.map((e) => e.payload && e.payload.message)))

  // 蓝图提示词：无 goal 章按 ±1 收窄（第 4 章注入里不得出现第 1 节），且第 2 章注入自动入典词条
  const bpPrompts = providerLog.slice(logStart).filter((x) => String(x.user || '').includes('结构编辑'))
  const prompt4 = bpPrompts[3] ? bpPrompts[3].user : ''
  a.ok('P1-1 计划层收窄：无 goal 章不再注入全量 outline（第 4 章注入只列 ±1 章）',
    bpPrompts.length >= 4
    && prompt4.includes('第3节 第3章') && prompt4.includes('第4节★ 第4章')
    && !prompt4.includes('第1节 第1章') && !prompt4.includes('第2节 第2章'),
    `bp=${bpPrompts.length} has1=${prompt4.includes('第1节 第1章')} has2=${prompt4.includes('第2节 第2章')} has3=${prompt4.includes('第3节 第3章')} has4=${prompt4.includes('第4节')}`)
  a.ok('P1-1 canon 注入命中：第 2 章上下文（非草稿 canon 块）带上了自动入典的「粮道冻土敲击规则」',
    bpPrompts.length >= 2 && bpPrompts[1].user.includes('【粮道冻土敲击规则】'),
    bpPrompts[1] ? bpPrompts[1].user.includes('粮道冻土敲击规则') : 'no prompt')

  const db3 = readDb()
  try {
    const chars3 = db3.prepare('SELECT * FROM characters WHERE work_id = ?').all(W3)
    const liRows = chars3.filter((c) => String(c.name).startsWith('娄七娘'))
    a.ok('P1-1 add character 合并：娄七娘只有 1 张卡（不新增重复卡），别名/状态更新',
      liRows.length === 1 && String(liRows[0].name).includes('（掌灯人') && String(liRows[0].aliases).includes('娄七娘')
      && String(liRows[0].status).includes('在粮道'),
      JSON.stringify(liRows.map((c) => ({ id: c.id, name: c.name, aliases: c.aliases, status: c.status }))))
    const weNew = db3.prepare("SELECT * FROM world_entries WHERE work_id = ? AND title = '粮道冻土敲击规则'").all(W3)
    a.ok('P1-1 OCB 自动入典 world_entry 关键词已生成并落库',
      weNew.length === 1 && String(weNew[0].keywords).includes('冻土') && String(weNew[0].keywords).includes('敲击'),
      JSON.stringify(weNew.map((w) => ({ id: w.id, keywords: w.keywords }))))
    const fsRow = db3.prepare("SELECT * FROM story_events WHERE work_id = ? AND kind = 'foreshadow' AND summary = ?").get(W3, '粮道冻土的承诺：三楔归位')
    a.ok('P1-1 story_events.created_at 统一 ISO（canon 写入的空格格式已归一为带 T/Z 的 ISO）',
      !!fsRow && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(String(fsRow.created_at)),
      fsRow ? String(fsRow.created_at) : 'missing')
    const commits = db3.prepare('SELECT * FROM ocb_commits WHERE run_id = ? ORDER BY chapter_number ASC').all(runId)
    const notices = commits.map((c) => { try { return (JSON.parse(c.detail_json || '{}') || {}).story_state || null } catch { return null } })
    a.ok('P1-1 提交回执 detail.story_state 留痕（empty/pending，作者回看与导出清单可读）',
      commits.length === 4 && notices.every((n) => n && ['empty', 'pending', 'failed'].includes(n.status)) && notices.every((n) => /story_state: (empty|pending|failed)/.test(String(n.summary || ''))),
      JSON.stringify(notices.map((n) => n && n.summary)))
    // Phase 2 端到端（M2 engine + M5 server/commit 已接线）：prose 里的「三根铁楔」→ 事实账本抽取 →
    // commit 命令带 fact_ledger → 同事务落 ocb_fact_ledger；下一章由 deps.loadFactLedger 读回旧账并注入。
    const ledgerRows3 = db3.prepare('SELECT * FROM ocb_fact_ledger WHERE work_id = ? AND run_id = ? ORDER BY id ASC').all(W3, runId)
    const ledgerNotices = commits.map((c) => { try { return (JSON.parse(c.detail_json || '{}') || {}).fact_ledger || null } catch { return null } })
    a.ok('P0-1 端到端：OCB 运行把事实账本写进 ocb_fact_ledger（提取自正文的三根铁楔，effective）',
      ledgerRows3.length === 1 && ledgerRows3[0].entry_id === 'fl:item:铁楔:count'
      && ledgerRows3[0].kind === 'item' && ledgerRows3[0].subject === '铁楔' && ledgerRows3[0].attribute === 'count'
      && JSON.parse(ledgerRows3[0].value_json) === 3 && ledgerRows3[0].status === 'effective'
      && String(ledgerRows3[0].evidence_quote || '').includes('三根铁楔'),
      JSON.stringify(ledgerRows3.map((r) => ({ id: r.entry_id, value: r.value_json, status: r.status, quote: r.evidence_quote }))))
    a.ok('P0-1 端到端：每章提交回执 detail.fact_ledger 带摘要（entries/effective/pending/conflicts）',
      ledgerNotices.length === 4 && ledgerNotices.every((n) => n && n.entries >= 1 && n.effective >= 1 && Number.isInteger(n.pending) && Number.isInteger(n.conflicts)),
      JSON.stringify(ledgerNotices))
    const ctxLedger = ctxSteps.map((s) => s.detail && s.detail.fact_ledger_entries).filter((x) => x !== undefined)
    a.ok('P0-1 端到端：deps.loadFactLedger 按本 run 读回旧账（第 2 章起 CONTEXT 记录 fact_ledger_entries>=1）',
      ctxLedger.length === 4 && Number(ctxLedger[0]) === 0 && ctxLedger.slice(1).some((n) => Number(n) >= 1),
      JSON.stringify(ctxLedger))
    const bindings3 = db3.prepare('SELECT validity, COUNT(*) AS c FROM story_chapter_bindings WHERE work_id = ? GROUP BY validity').all(W3)
    const validBindings3 = Number((bindings3.find((r) => r.validity === 'valid') || {}).c) || 0
    const pendingBindings3 = Number((bindings3.find((r) => r.validity === 'pending') || {}).c) || 0
    const propStates3 = Number(db3.prepare('SELECT COUNT(*) AS n FROM story_prop_states WHERE work_id = ?').get(W3).n) || 0
    const storyFacts3 = Number(db3.prepare('SELECT COUNT(*) AS n FROM story_facts WHERE work_id = ?').get(W3).n) || 0
    a.ok('P0-1 账本接线不越权：不自动确认 temporal binding（valid=0 / pending>=1），不写 story_prop_states/story_facts',
      validBindings3 === 0 && pendingBindings3 >= 1 && propStates3 === 0 && storyFacts3 === 0,
      JSON.stringify({ validBindings3, pendingBindings3, propStates3, storyFacts3 }))
  } finally {
    db3.close()
  }

  // ── 4. Phase 2（P0-1 接线）：fact_ledger 的 commit.mjs 事务契约（临时 SQLite + 假适配器）──
  const sha2 = (t) => crypto.createHash('sha256').update(String(t), 'utf8').digest('hex')
  const ledgerDb = new DatabaseSync(path.join(TMP, 'ledger-contract.db'))
  ledgerDb.exec(`
    CREATE TABLE IF NOT EXISTS ocb_fact_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_id INTEGER NOT NULL,
      run_id TEXT NOT NULL DEFAULT '',
      entry_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      attribute TEXT NOT NULL,
      value_json TEXT NOT NULL DEFAULT 'null',
      chapter_id INTEGER NOT NULL DEFAULT 0,
      evidence_quote TEXT NOT NULL DEFAULT '',
      evidence_offset INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'effective',
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_ocb_fact_ledger_scope ON ocb_fact_ledger(work_id, run_id, status);
    CREATE INDEX IF NOT EXISTS ix_ocb_fact_ledger_entity ON ocb_fact_ledger(work_id, run_id, kind, subject, attribute);
    DROP INDEX IF EXISTS ux_ocb_fact_ledger_entry;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_ocb_fact_ledger_entry ON ocb_fact_ledger(work_id, run_id, entry_id, chapter_id, evidence_quote, value_json, status);
  `)
  try {
    const mkEntry = (over = {}) => ({
      id: 'fl:item:铁楔:count', kind: 'item', subject: '铁楔', attribute: 'count', value: 3,
      chapter_id: 11, evidence: { quote: '三根铁楔', offset: 2 },
      status: 'effective', updated_at: '2026-12-22T00:00:00.000Z', ...over,
    })
    const mkCommand = (over = {}) => {
      const text = '林川把车票压在掌心。站台尽头的灯管一闪一灭。'
      const html = `<p>${text}</p>`
      return {
        key: 'run-ledger-1:chapter:11', run_id: 'run-ledger-1', work_id: 901, chapter_id: 11, chapter_number: 1,
        text, text_sha256: sha2(text), stored_html_sha256: sha2(html), html,
        context_id: 'ctx-ledger-1', context_sha256: sha2('ctx1'), contract_revision: '', consent_hash: 'consent-1',
        request_sha256: '', expected: { content_sha256: sha2('') }, expected_cursor: 0,
        gates: { status: 'pass', text_sha256: sha2(text), required_checks: ['redlines', 'continuity', 'quality', 'context'] },
        proposals: [], draft_id: 0,
        ...over,
      }
    }
    const makeFixture = (opts = {}) => {
      const state = { body: null, cursor: 0, versionSeq: 0, receipts: new Map(), ledgerCalls: 0 }
      const deps = {
        withTx: (fn) => {
          const snap = { body: state.body, cursor: state.cursor, versionSeq: state.versionSeq, receipts: new Map(state.receipts) }
          ledgerDb.exec('BEGIN IMMEDIATE')
          try {
            const r = fn()
            ledgerDb.exec('COMMIT')
            return r
          } catch (e) {
            try { ledgerDb.exec('ROLLBACK') } catch { /* 事务可能已回滚 */ }
            state.body = snap.body
            state.cursor = snap.cursor
            state.versionSeq = snap.versionSeq
            state.receipts = snap.receipts
            throw e
          }
        },
        loadReceipt: (k) => state.receipts.get(k) || null,
        saveReceipt: (r) => { state.receipts.set(r.key, r); return 1 },
        readChapterHead: () => ({ exists: true, content_sha256: sha2('') }),
        validateGates: () => true,
        authorizeProposals: () => ({ allowed: [] }),
        writeChapter: (c) => { state.versionSeq += 1; state.body = c.html; return { version_id: state.versionSeq, stored_html_sha256: sha2(c.html) } },
        applyProposals: () => ({ applied: 0, rejected: 0, selected: 0, guard_failed: [] }),
        advanceCursor: (c) => { if (state.cursor !== c.expected_cursor) return 0; state.cursor += 1; return 1 },
        applyFactLedger: (c) => {
          state.ledgerCalls += 1
          const r = replaceLedgerEntries(ledgerDb, { workId: Number(c.work_id), runId: String(c.run_id), entries: c.fact_ledger.entries })
          if (opts.throwAfterLedgerWrite) throw new Error('ledger adapter boom after write')
          return { ok: true, count: r.inserted }
        },
        afterCommit: () => {},
      }
      if (opts.omitAdapter) delete deps.applyFactLedger
      return { state, deps }
    }
    // 4a. 旧命令（无 fact_ledger）：digest 稳定；回执无 fact_ledger；不写账本表
    const base = mkCommand()
    const digestBase = commitDigest(base)
    const f1 = makeFixture()
    const out1 = commitChapterAtomically(base, f1.deps)
    a.ok('P0-1 旧命令（无 fact_ledger）行为/回执不变：无 fact_ledger 字段、不写账本表',
      out1.committed === true && out1.receipt.detail.fact_ledger === undefined && out1.fact_ledger === undefined
      && f1.state.body === base.html && f1.state.cursor === 1
      && loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-ledger-1' }).length === 0,
      JSON.stringify({ detail: out1.receipt.detail, ledgerRows: loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-ledger-1' }).length }))
    a.ok('P0-1 digest：缺省 fact_ledger 时与基线一致；带账本才变化；updated_at 不同不改变 digest（幂等重放稳定）',
      commitDigest(base) === digestBase
      && commitDigest(mkCommand({ fact_ledger: { entries: [mkEntry()] } })) !== digestBase
      && commitDigest(mkCommand({ fact_ledger: { entries: [mkEntry({ updated_at: '2026-12-22T00:00:00.000Z' })] } }))
        === commitDigest(mkCommand({ fact_ledger: { entries: [mkEntry({ updated_at: '2026-12-23T12:34:56.000Z' })] } })))
    // 4b. 带 fact_ledger 提交：同事务写 ocb_fact_ledger；摘要含 entries/effective/pending/conflicts
    const ledgerEntries = [
      mkEntry({ id: 'fl:item:铁楔:count', subject: '铁楔', attribute: 'count', value: 3 }),
      mkEntry({ id: 'fl:rule:敲三下:effect', kind: 'rule', subject: '敲三下', attribute: 'effect', value: '规矩正一正，冻土退半尺', evidence: { quote: '敲三下', offset: 1 } }),
      mkEntry({ id: 'fl:item:丑时铜印:name_char_count', subject: '丑时铜印', attribute: 'name_char_count', value: 4, chapter_id: 11, evidence: { quote: '四个字', offset: 5 }, status: 'pending_author' }),
    ]
    const flObj = { entries: ledgerEntries, summary: { entries: 3, effective: 2, pending: 1, conflicts: 1 } }
    const f2 = makeFixture()
    const cmd2 = mkCommand({ key: 'run-ledger-1:chapter:12', chapter_id: 12, chapter_number: 2, fact_ledger: flObj })
    const out2 = commitChapterAtomically(cmd2, f2.deps)
    const stored2 = loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-ledger-1' })
    a.ok('P0-1 commit 带 fact_ledger：同事务写入 ocb_fact_ledger；回执 detail.fact_ledger 摘要含 entries/effective/pending/conflicts/applied',
      out2.committed === true && out2.replayed === false && f2.state.cursor === 1 && f2.state.body === cmd2.html
      && stored2.length === 3
      && stored2.some((e) => e.id === 'fl:item:铁楔:count' && e.value === 3 && e.status === 'effective')
      && stored2.some((e) => e.id === 'fl:rule:敲三下:effect' && e.value === '规矩正一正，冻土退半尺')
      && stored2.some((e) => e.status === 'pending_author' && e.value === 4)
      && out2.receipt.detail.fact_ledger.entries === 3 && out2.receipt.detail.fact_ledger.effective === 2
      && out2.receipt.detail.fact_ledger.pending === 1 && out2.receipt.detail.fact_ledger.conflicts === 1
      && out2.receipt.detail.fact_ledger.applied === 3 && out2.fact_ledger && out2.fact_ledger.pending === 1,
      JSON.stringify({ detail: out2.receipt.detail.fact_ledger, stored: stored2.map((e) => `${e.id}:${e.status}:${JSON.stringify(e.value)}`) }))
    // 4c. 幂等回放：不重复写账本、不重复推进游标，回执摘要来自原回执
    const callsBefore = f2.state.ledgerCalls
    const out2b = commitChapterAtomically(cmd2, f2.deps)
    const stored2b = loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-ledger-1' })
    a.ok('P0-1 幂等回放：不重复调用 applyFactLedger、不重复写账本、游标不变，回执 detail 保留摘要',
      out2b.replayed === true && f2.state.ledgerCalls === callsBefore && stored2b.length === 3
      && f2.state.cursor === 1
      && out2b.receipt.detail.fact_ledger.entries === 3 && out2b.receipt.detail.fact_ledger.pending === 1
      && out2b.fact_ledger && out2b.fact_ledger.conflicts === 1,
      JSON.stringify({ ledgerCalls: f2.state.ledgerCalls, rows: stored2b.length, cursor: f2.state.cursor }))
    // 4d. 失败回滚：非法 entries 在事务前拒绝；适配器写后抛错 → 正文/游标/账本全部回滚
    const fBad = makeFixture()
    let errBad = null
    try {
      commitChapterAtomically(mkCommand({
        key: 'run-ledger-2:chapter:1', run_id: 'run-ledger-2', work_id: 902,
        fact_ledger: { entries: [{ id: 'x', kind: 'item', subject: '铁楔', attribute: 'count', value: 3, chapter_id: 1, evidence: {}, status: 'effective', updated_at: '2026-12-22T00:00:00.000Z' }] },
      }), fBad.deps)
    } catch (e) { errBad = e }
    a.ok('P0-1 fact_ledger 形状非法：COMMAND_INVALID 拒绝，正文/游标/账本均未落',
      errBad && errBad.code === 'COMMAND_INVALID' && fBad.state.body === null && fBad.state.cursor === 0
      && loadLedgerEntries(ledgerDb, { workId: 902, runId: 'run-ledger-2' }).length === 0,
      String(errBad && `${errBad.code}:${errBad.message}`))
    const fRollback = makeFixture({ throwAfterLedgerWrite: true })
    let errRollback = null
    try {
      commitChapterAtomically(mkCommand({ key: 'run-ledger-3:chapter:1', run_id: 'run-ledger-3', work_id: 903, fact_ledger: { entries: [mkEntry()] } }), fRollback.deps)
    } catch (e) { errRollback = e }
    a.ok('P0-1 适配器写账本后抛错 → 整章回滚：正文/游标/回执/账本行全部不落',
      !!errRollback && /ledger adapter boom after write/.test(String(errRollback.message))
      && fRollback.state.body === null && fRollback.state.cursor === 0 && fRollback.state.receipts.size === 0
      && loadLedgerEntries(ledgerDb, { workId: 903, runId: 'run-ledger-3' }).length === 0,
      JSON.stringify({ err: errRollback && errRollback.message, body: fRollback.state.body, cursor: fRollback.state.cursor, ledger: loadLedgerEntries(ledgerDb, { workId: 903, runId: 'run-ledger-3' }).length }))
    const fMissing = makeFixture({ omitAdapter: true })
    let errMissing = null
    try {
      commitChapterAtomically(mkCommand({ key: 'run-ledger-4:chapter:1', run_id: 'run-ledger-4', work_id: 904, fact_ledger: { entries: [mkEntry()] } }), fMissing.deps)
    } catch (e) { errMissing = e }
    a.ok('P0-1 命令带 fact_ledger 但宿主未接线 applyFactLedger → FACT_LEDGER_ADAPTER_MISSING（不提交正文）',
      errMissing && errMissing.code === 'FACT_LEDGER_ADAPTER_MISSING' && fMissing.state.body === null && fMissing.state.cursor === 0,
      String(errMissing && `${errMissing.code}:${errMissing.message}`))
    // 4e. 账本读取按 work_id + run_id 隔离
    insertLedgerEntries(ledgerDb, { workId: 901, runId: 'run-B', entries: [mkEntry({ id: 'fl:item:别run:count', subject: '别run', evidence: { quote: '别处', offset: 0 } })] })
    insertLedgerEntries(ledgerDb, { workId: 902, runId: 'run-ledger-1', entries: [mkEntry({ id: 'fl:item:别work:count', subject: '别work', evidence: { quote: '别处', offset: 0 } })] })
    const scopeA = loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-ledger-1' })
    const scopeB = loadLedgerEntries(ledgerDb, { workId: 901, runId: 'run-B' })
    const scopeC = loadLedgerEntries(ledgerDb, { workId: 902, runId: 'run-ledger-1' })
    a.ok('P0-1 loadLedgerEntries 按 work_id+run_id 隔离（跨 run/跨作品互不可见）',
      scopeA.length === 3 && scopeA.every((e) => !String(e.subject).startsWith('别'))
      && scopeB.length === 1 && scopeB[0].subject === '别run'
      && scopeC.length === 1 && scopeC[0].subject === '别work',
      JSON.stringify({ a: scopeA.length, b: scopeB.map((e) => e.subject), c: scopeC.map((e) => e.subject) }))
    // 服务端隔离实例的 DB 确实有 ocb_fact_ledger 表（server.js deps.loadFactLedger / applyFactLedger 接线前提）
    const srvDb = readDb()
    try {
      const tableRow = srvDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ocb_fact_ledger'").get()
      a.ok('P0-1 隔离实例已建 ocb_fact_ledger 表（server loadFactLedger/applyFactLedger 接线可用）', !!tableRow)
    } finally { srvDb.close() }
  } finally {
    ledgerDb.close()
  }
} catch (e) {
  a.ok('W 接线测试执行', false, e && e.stack ? e.stack : String(e))
  console.error(e)
} finally {
  try {
    if (client && client.deleteWork) { /* 临时库随进程清理，无需删作品 */ }
  } catch { /* noop */ }
  try { if (server && server.stop) server.stop() } catch { /* noop */ }
  try { provider.close() } catch { /* noop */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
}
const failed = a.summary('一键成书 P1-1 / Phase 2 事实账本接线离线验收')
process.exit(failed ? 1 : 0)
