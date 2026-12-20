#!/usr/bin/env node
/**
 * 一键成书 · AI 模式 HTTP 端到端验收（零计费）。
 *
 * 真启动一个隔离工坊实例（独立 NOVELSTUDIO_DATA_DIR / 独立端口 / 独立 OCB 根目录），
 * 模型端点指向本机 **fake OpenAI 兼容 provider**（会返回固定 usage），因此：
 *   · 走的是真实的 callAIStream / buildNovelContext / 章节落库 / SSE / 导出链路；
 *   · 没有任何真实 API Key、没有任何真实计费。
 *
 * 覆盖：新作品向导→预算确认→逐章生成→完成→预览→导出；已有作品预检/补齐/AI 候选确认；
 * 幂等、作者通道、跨源写拒绝、事件不含密钥、导出 hash 校验、旧端点兼容。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { estimateRun } from '../ai/one-click-book/autopilot/wizard.mjs'
import { builtinReferenceTable } from '../ai/one-click-book/autopilot/pricing.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const STAMP = `${process.pid}-${Date.now()}`
const TMP = path.join(REPO, '.dsh', 'tmp', `ocb-http-${STAMP}`)
const DATA_DIR = path.join(TMP, 'data')
const OCB_ROOT = path.join(TMP, 'book-project')
const TMPDIR = path.join(TMP, 'tmp')
fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(OCB_ROOT, { recursive: true })
fs.mkdirSync(TMPDIR, { recursive: true })

const SAFE_PROSE = (() => {
  const paragraphs = [
    '林川把车票压在掌心，纸边被汗浸软。站台尽头的灯管一闪一灭，像有人在数拍子。他没有往前走，先听了一分钟，确认脚下没有回声。',
    '老周说过，旧站台只在夜班车过后开一次门。林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。他记下时间，翻开随身带的笔记本，写下“二十三点四十七分”。',
    '门确实开了。不是他面前这扇，而是检票口后面那道窄缝。风从缝里出来，带着旧报纸和机油的味道。林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
    '他走进去时没有回头。身后那盏灯管终于灭了，站台安静得只剩他的脚步。笔记本上的时间还在，纸页却没有再翻动。',
    '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。他把这一页拍下来，又把本子按原样合上，退回到灯下。',
    '回程的台阶比来时多。他数到第三十级时停下，听见上面有人在咳嗽。咳嗽声很短，随后是一句听不清的问话。林川没有回答，把车票举到灯下。',
    '问话的人没有再说话。台阶上面的门开了一线，光落下来，正好照亮他手里的票根。林川把票收回口袋，抬脚往上走。',
  ]
  return paragraphs.join('\n\n')
})()

const results = []
async function step(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true })
    console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, error: e })
    console.log(`✗ ${name}\n    ${e && e.message}`)
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message || '断言失败')
}
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || '不相等'}：实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`)
}
function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}
async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

// ── fake OpenAI 兼容 provider（SSE 流式，固定 usage）──────────────────────
const providerLog = []
// 章节计划生成的故障注入：'none' 正常；'all' 每个块都失败；'odd' 只让单次调用失败。
let planCallMode = 'none'
let planCallCount = 0
// 状态提案测试模式（默认保持既有 1 条输出，旧断言不受影响）：
//   default      既有行为：1 条事件 + memory
//   ten          合法 10 条（目标 600 字 → cap 10：验证 10 条全部落库不截断）
//   eleven_ok    首次 11 条超限 → 纠正合并成 10 条（covers 1..11 不重不漏）
//   eleven_stuck 首次 11 条 → 纠正后仍 11 条（BLOCKED，不裁剪）
//   summary_long 首次 summary 501 字 → 纠正为短摘要
//   note_long    首次 note 301 字 → 纠正为短备注
let proposalMode = 'default'
let canonRetryExtraction = 0
function fakeProposalEvents(count, prefix) {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'event',
    summary: `${prefix}：林川在旧站台记录第 ${i + 1} 条可入账变化`,
    foreshadow_status: '',
    note: `正文第 ${(i % 7) + 1} 段`,
  }))
}
// 把前 originalCount-resultCount+1 条合并成第 1 条，其余一对一保留；
// covers 合并后恰好覆盖 1..originalCount 每个一次（不重不漏），可用来构造"纠正成功"与"纠正后仍超限"。
function fakeMergedEvents(originalCount, resultCount) {
  const events = []
  const mergeFirst = Math.max(1, originalCount - resultCount + 1)
  events.push({
    kind: 'event',
    summary: `合并后的状态事实：林川在旧站台确认了前 ${mergeFirst} 条同类变化`,
    foreshadow_status: '',
    note: '合并自原始事件',
    covers: Array.from({ length: mergeFirst }, (_, i) => i + 1),
  })
  for (let index = mergeFirst + 1; events.length < resultCount; index += 1) {
    events.push({
      kind: 'event',
      summary: `保留的状态事实：林川在旧站台记录第 ${index} 条可入账变化`,
      foreshadow_status: '',
      note: '保留原始事件',
      covers: [index],
    })
  }
  return events
}
function fakeProposalOutput(user, mode) {
  const isCorrection = user.includes('covers')
  const json = (events, memory = '') => JSON.stringify({ events, memory })
  if (mode === 'canon_retry' || mode === 'canon_retry_same') {
    // R5-05：首次抽取必撞 canon store 确定性拒绝（ENTITY_NOT_FOUND），重试重新抽取时给出合法设定。
    // canon_retry_same 覆盖“重抽摘要与首次完全相同”的真实模型常见情形（服务端 dedup 不得复用已 reject 行）。
    canonRetryExtraction += 1
    const same = mode === 'canon_retry_same'
    if (canonRetryExtraction === 1) {
      return JSON.stringify({
        events: [{ kind: 'event', summary: same ? '同一事件：重抽仍相同' : '旧事件：错误设定批次', note: '正文第三段' }],
        memory: same ? '同一记忆：重抽仍相同' : '旧记忆：错误设定批次',
        canon_changes: [{ op: 'update', target: 'character', name: '不存在的角色', data: { status: '受伤' }, reason: '错误引用', evidence: '正文第三段' }],
      })
    }
    return JSON.stringify({
      events: [{ kind: 'event', summary: same ? '同一事件：重抽仍相同' : '新事件：重抽后的状态', note: '正文第三段' }],
      memory: same ? '同一记忆：重抽仍相同' : '新记忆：重抽后的状态',
      canon_changes: [{ op: 'add', target: 'foreshadow', data: { summary: '重抽后的伏笔' }, reason: '正文', evidence: '正文第三段' }],
    })
  }
  if (mode === 'ten') return json(fakeProposalEvents(10, '十条提案'))
  if (mode === 'eleven_ok') {
    if (!isCorrection) return json(fakeProposalEvents(11, '十一条提案'))
    return json(fakeMergedEvents(11, 10))
  }
  if (mode === 'eleven_stuck') {
    if (!isCorrection) return json(fakeProposalEvents(11, '仍超限提案'))
    return json(fakeMergedEvents(11, 11))
  }
  if (mode === 'summary_long') {
    if (!isCorrection) {
      return json([{ kind: 'event', summary: '长'.repeat(501), foreshadow_status: '', note: '证据见第三段' }])
    }
    return json([{ kind: 'event', summary: '被纠正后的简短摘要：林川进入旧站台', foreshadow_status: '', note: '正文第三段', covers: [1] }])
  }
  if (mode === 'note_long') {
    if (!isCorrection) {
      return json([{ kind: 'event', summary: '林川记录了一条备注超长的状态', foreshadow_status: '', note: '注'.repeat(301) }])
    }
    return json([{ kind: 'event', summary: '林川记录了一条备注超长的状态', foreshadow_status: '', note: '被纠正后的短备注', covers: [1] }])
  }
  if (mode === 'stray_note') {
    // 2026-12-18 实测：模型输出合法 events/memory，却在顶层多带一个 note（旧解析直接 INVALID 阻塞整本书）。
    return JSON.stringify({
      events: [{ kind: 'event', summary: '林川在旧站台确认了顶层字段回归', foreshadow_status: '', note: '正文第三段' }],
      memory: '林川确认了顶层字段不再阻塞。',
      note: '模型多带的顶层备注',
    })
  }
  return json([{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], '林川发现旧站台登记簿上有一个新名字。')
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
    // user 正文也留一份：P2-01 要证明"同一份必达约束只注入一次"，只能数真实请求里的区块头。
    providerLog.push({ model: parsed.model, stream: parsed.stream === true, chars: user.length, user })
    let content
    if (user.includes('状态记录员')) {
      // 状态提案抽取 / 提案纠正共用同一个 system（状态记录员）；纠正提示词带 covers 要求，用它区分。
      content = fakeProposalOutput(user, proposalMode)
    } else if (user.includes('结构编辑')) {
      content = JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 })
    } else if (user.includes('大纲编辑')) {
      // T5b：按剧情线逐块生成章节计划。故意**不改章号、不增不减**，并回可解析的 JSON 数组。
      planCallCount += 1
      const failThis = planCallMode === 'all' || (planCallMode === 'odd' && planCallCount % 2 === 1)
      if (failThis) {
        content = '这不是 JSON：注入的失败'
      } else {
        const indexes = [...user.matchAll(/第\s*(\d+)\s*章/g)].map((m) => Number(m[1]))
        const uniq = [...new Set(indexes)].filter((n) => n > 0).sort((a, b) => a - b)
        content = JSON.stringify(uniq.map((n) => ({ index: n, goal: `第${n}章目标：查清旧站台的登记簿`, must_include: '车票', hook: `第${n}章钩子` })))
      }
    } else if (user.includes('设定编辑')) {
      content = JSON.stringify([{ title: '灯塔', content: '海岸边的旧灯塔', keywords: '灯塔,海岸', priority: 60 }])
    } else {
      content = SAFE_PROSE
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
    const half = Math.ceil(content.length / 2)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, half) } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(half) } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 20 } } })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

let PORT = 0
let BASE = ''
let serverProcess = null
let serverLog = ''
async function api(method, pathname, body = null, extraHeaders = {}) {
  const url = `${BASE}${pathname}`
  const headers = { 'Content-Type': 'application/json', ...extraHeaders }
  // 超时是必须的：被挂住的 fetch 会让整个套件"看起来在跑"却永远不结束。
  const res = await fetch(url, { method, headers, body: body === null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}
async function waitReady(timeoutMs = 40000) {
  const started = Date.now()
  for (;;) {
    if (Date.now() - started > timeoutMs) throw new Error(`隔离工坊未在 ${timeoutMs}ms 内就绪\n${serverLog.slice(-4000)}`)
    try {
      const r = await api('GET', '/api/health')
      if (r.status === 200 && r.json && r.json.ready === true) return
    } catch { /* 还没监听 */ }
    await sleep(200)
  }
}
async function waitRun(runId, timeoutMs = 90000) {
  const started = Date.now()
  let last = null
  for (;;) {
    if (Date.now() - started > timeoutMs) throw new Error(`运行未在 ${timeoutMs}ms 内结束（最后状态 ${last && last.status}${last && last.failure_code ? ` / ${last.failure_code}` : ''}）`)
    const r = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`)
    if (r.status !== 200 || !r.json) throw new Error(`读取运行失败：HTTP ${r.status} ${r.text.slice(0, 300)}`)
    last = r.json.run
    if (['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(last.status)) return r.json
    await sleep(200)
  }
}

function stopServer() {
  if (!serverProcess) return
  try { serverProcess.kill('SIGTERM') } catch { /* 已退出 */ }
  serverProcess = null
}

try {
  // 启动 provider
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const providerPort = provider.address().port
  PORT = await freePort()
  BASE = `http://127.0.0.1:${PORT}`

  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(PORT),
      NOVELSTUDIO_DATA_DIR: DATA_DIR,
      NOVELSTUDIO_OCB_ROOT: OCB_ROOT,
      // 2026-12-08（审查 P2-17）：这个套件没有断言任何 OpenViking 行为，却不关 OV —— 隔离实例
      // 一旦连上作者本机 127.0.0.1:1933，就会把测试作品的记忆写进**真实**记忆库。
      // 与 `.p1-baseline/test-import-guard.mjs` 同口径：零计费套件只碰临时目录。
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      // 预算上限的默认值必须可复现：作者机器上若设过 NOVELSTUDIO_OCB_BUDGET_CAP_CNY，
      // 会把「默认 2 元 / 来源=default」这些断言变成环境相关的假失败。显式置空 = 走默认值。
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      // 本机/CI 的 Edge 无头打印在受限 shell 里可能挂到超时：显式关闭 PDF，
      // 让"不支持"分支被真实覆盖（不生成空文件，也不把导出标成成功）。
      NOVELSTUDIO_DISABLE_PDF: '1',
      // 离线套件绝不允许触发真实 dsh 子进程（付费且需登录）：显式关闭运行时 DSH 修复通道，
      // 让"DSH 不可用 → 回退模型纠正"的真实分支被覆盖，而不是真的去 spawn dsh。
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      TEMP: TMPDIR,
      TMP: TMPDIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProcess.stdout.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000) })
  serverProcess.stderr.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000) })
  await waitReady()

  const configRow = await api('POST', '/api/api_configs', {
    name: 'fake-local', base_url: `http://127.0.0.1:${providerPort}`,
    api_key: 'sk-test-secret-abc', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096,
  })
  if (configRow.status !== 201) throw new Error(`创建假模型配置失败：${configRow.status} ${configRow.text.slice(0, 300)}`)
  const configId = configRow.json.id
  assert(configId > 0, '配置 id')

  // ── 1. 新作品向导 ─────────────────────────────────────────────────────
  let wizardId = ''
  let runId = ''
  let consentHash = ''
  await step('E1 新作品向导：名称为空时停留在第一步（不建作品、不调用 AI）', async () => {
    const created = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'direct', config_id: configId })
    assertEqual(created.status, 201, `创建向导 HTTP ${created.status} ${created.text.slice(0, 200)}`)
    wizardId = created.json.wizard.wizard_id
    const bad = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'name', data: { title: '   ' } })
    assertEqual(bad.status, 400, '空名称必须 400')
    assertEqual(bad.json.code, 'INVALID_STEP', '错误码')
    const works = await api('GET', '/api/works')
    assertEqual(Array.isArray(works.json) ? works.json.length : -1, 0, '不得创建空作品')
    assertEqual(providerLog.length, 0, '不得调用模型')
    return '400 INVALID_STEP / 0 作品 / 0 调用'
  })

  await step('E2 逐步填写向导并持久化（刷新可恢复）', async () => {
    const steps = [
      ['name', { title: '旧站台', subtitle: '测试', genre: '悬疑', language: 'zh-CN', audience: '成人', premise: '一个记者追查旧站台', goal: '查清登记簿上的名字' }],
      ['basis', { era: '近未来', geography: '沿海城市', society: '海岸线管制', rules: '旧站台只在夜班车后开门', taboos: '不能带电子设备进站台', pov: '第三人称限知', person: '第三人称', scale: '中篇', total_chapters: 2, volumes: 1, words_min: 500, words_max: 600, allow_variance: true }],
      ['world', { entries: [{ title: '旧站台', content: '废弃的地铁站，夜班车后开门', keywords: '站台,夜班车', priority: 80 }] }],
      ['cast', { entries: [{ name: '林川', aliases: '小林', identity: '记者', personality: '克制', goal: '查清真相', background: '跑社会新闻', status: '在职', faction: '报社', knowledge: '知道旧站台的传说', must_not_know: '登记簿的真正主人', relations: '' }] }],
      ['plot', {
        lines: [{ title: '主线', kind: 'main', goal: '查清旧站台', start: '拿到车票', midpoint: '进入站台', end: '找到登记簿', conflict: '有人不想让他查', foreshadow: '登记簿上的新名字', payoff_chapter: '2' }],
        chapters: [{ index: 1, title: '夜班车', goal: '进入旧站台', must_include: '车票', hook: '门开了', target_words: 600 }, { index: 2, title: '登记簿', goal: '看到名字', must_include: '登记簿', hook: '上面的名字', target_words: 600 }],
      }],
      ['style', { narrative_style: '冷峻克制', syntax: '短句为主', dialogue_ratio: '30%', pace: '中速', banned_ai_phrases: '空气仿佛凝固', banned_words: '简直', keep_features: '保留细节', style_positive: '克制、具体', samples: '样文一段。', auto_review: false, auto_repair: true, allow_partial_rewrite: true, author_intent: '不要煽情' }],
      ['automation', { generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false, auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false, auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true, enter_export_ready: true, budget_cny: 2, api_call_limit: 60, words_hint: 600 }],
    ]
    for (const [name, data] of steps) {
      const r = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: name, data })
      if (r.status !== 200) throw new Error(`步骤 ${name} 失败：${r.status} ${r.text.slice(0, 300)}`)
    }
    const got = await api('GET', `/api/one-click-book/wizard/${wizardId}`)
    assertEqual(got.status, 200, '读取向导')
    assertEqual(got.json.wizard.data.name.title, '旧站台', '标题持久化')
    assertEqual(got.json.wizard.data.basis.total_chapters, 2, '章节数持久化')
    assertEqual(got.json.wizard.data.automation.api_call_limit, 60, '授权持久化')
    assertEqual(got.json.wizard.steps.length, 8, '新作品 8 步')
    return '7 步写入 + 重新读取一致'
  })

  await step('E2b 费用上限超过当前上限：400 BUDGET_ACK_REQUIRED（不再静默按上限保存）', async () => {
    // 2026-12-13 实测工坊：作者把费用上限填成 10 元、保存后界面仍是 2 元，且没有任何提示。
    // P2 起改为**明确要求金额级确认**：无确认一律 400 并说明原因；上限内的值仍然直接保存。
    const cap = Number((await api('GET', `/api/one-click-book/wizard/${wizardId}`)).json.wizard.budget_cap_cny)
    assert(cap > 0, `向导必须回传服务端预算上限，实际 ${cap}`)
    const base = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, api_call_limit: 60, words_hint: 600,
    }
    const over = cap + 10
    const r = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, budget_cny: over } })
    assertEqual(r.status, 400, `超上限必须 400（实际 ${r.status} ${r.text.slice(0, 200)}）`)
    assertEqual(r.json.code, 'BUDGET_ACK_REQUIRED', `错误码 ${r.json.code}`)
    // 真断言（A2）：此前这里是 `Array.isArray(detail) ? … : true` —— detail 实际是对象，永远走 `: true`，
    // 等于什么都没验。现在 detail 固定为对象（逐字段 errors 收在 detail.errors 下）。
    assertEqual(r.json.detail && r.json.detail.required_ack_cny, over, `detail.required_ack_cny 必须等于请求上限 ${over}`)
    assertEqual(r.json.detail && r.json.detail.cap, cap, 'detail.cap 必须是当前生效上限')
    assert(Array.isArray(r.json.detail && r.json.detail.errors), 'detail.errors 必须保留逐字段说明')
    assertEqual(r.json.detail.errors[0] && r.json.detail.errors[0].field, 'budget_ack_cny', '逐字段说明要指向 budget_ack_cny')
    // 被拒绝时不得改动已存值（不能"看起来存了"）。
    const persisted = await api('GET', `/api/one-click-book/wizard/${wizardId}`)
    assertEqual(persisted.json.wizard.data.automation.budget_cny, 2, '拒绝后保存的仍是 2 元')
    // 上限内保存不得产生任何提示，后续估算/确认路径不受影响。
    const back = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, budget_cny: Math.min(cap, 2) } })
    assertEqual(back.status, 200, `上限内保存 HTTP ${back.status}`)
    assertEqual((back.json.warnings || []).length, 0, '上限内保存不应产生提示')
    assertEqual(back.json.wizard.data.automation.budget_cny, Math.min(cap, 2), '上限内原样保存')
    return `cap=${cap}；填 ${over} → 400 BUDGET_ACK_REQUIRED；填回 ${Math.min(cap, 2)} → 200 无提示`
  })

  await step('E2c 费用上限改在 AI 设置页：GET/PUT /api/novel/ocb-budget 保存即生效（不用重启）', async () => {
    // 目标（方案 §P1）：作者不碰文件系统、不重启服务、不改环境变量，就能把上限从 2 元改成 10 元，
    // 且"这个上限是哪来的"在接口里可见。这里直接打真实 HTTP 端点，不用任何桩。
    const before = await api('GET', '/api/novel/ocb-budget')
    assertEqual(before.status, 200, `GET ocb-budget HTTP ${before.status} ${before.text.slice(0, 200)}`)
    assertEqual(before.json.budget_cap_cny, 2, '默认上限 2 元')
    assertEqual(before.json.budget_cap_source, 'default', '默认来源=default')
    assertEqual(before.json.budget_cap_source_label, '默认值', '来源人话标签')
    assertEqual(before.json.hard_cap_cny, 100, '硬上限 100 元')
    assertEqual(before.json.default_cap_cny, 2, '默认值 2 元')

    // 非法输入必须 400，并且给机器可判的错误码（不能"看起来保存了、其实没保存"）。
    const bad = [
      [{}, 'CAP_VALUE_REQUIRED'],
      [{ cap_cny: 'abc' }, 'CAP_VALUE_INVALID'],
      [{ cap_cny: 500 }, 'CAP_ABOVE_HARD_LIMIT'],
      [{ cap_cny: 0.001 }, 'CAP_BELOW_MINIMUM'],
      [{ cap_cny: 10.005 }, 'CAP_TOO_MANY_DECIMALS'],
    ]
    for (const [body, code] of bad) {
      const r = await api('PUT', '/api/novel/ocb-budget', body)
      assertEqual(r.status, 400, `${JSON.stringify(body)} 必须 400（实际 ${r.status} ${r.text.slice(0, 160)}）`)
      assertEqual(r.json.code, code, `${JSON.stringify(body)} 错误码`)
    }
    // 非法请求不得改动已保存的值。
    assertEqual((await api('GET', '/api/novel/ocb-budget')).json.budget_cap_cny, 2, '非法请求后上限仍是 2 元')

    const saved = await api('PUT', '/api/novel/ocb-budget', { cap_cny: 10 })
    assertEqual(saved.status, 200, `PUT ocb-budget HTTP ${saved.status} ${saved.text.slice(0, 200)}`)
    assertEqual(saved.json.budget_cap_cny, 10, '生效上限 10 元')
    assertEqual(saved.json.budget_cap_source, 'setting', '来源=设置页')
    assertEqual(saved.json.previous, 2, '返回改前的值')

    // 关键断言：**同一个进程、没有重启**，向导立刻读到的就是 10。
    const wiz = await api('GET', `/api/one-click-book/wizard/${wizardId}`)
    assertEqual(wiz.json.wizard.budget_cap_cny, 10, 'wizardView 的上限立即变成 10（无需重启服务）')
    assertEqual(wiz.json.wizard.budget_cap_source, 'setting', 'wizardView 回传来源')
    assertEqual(wiz.json.wizard.hard_cap_cny, 100, 'wizardView 回传硬上限')

    // 上限内填 10 元必须原样保存（这正是此前"填 10 存 2"的场景）。
    const base = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, api_call_limit: 60, words_hint: 600,
    }
    const ten = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, budget_cny: 10 } })
    assertEqual(ten.status, 200, `保存 10 元 HTTP ${ten.status} ${ten.text.slice(0, 200)}`)
    assertEqual((ten.json.warnings || []).length, 0, '上限内保存不得有截断提示')
    assertEqual(ten.json.wizard.data.automation.budget_cny, 10, '向导里存的就是 10 元')

    // 恢复默认：clear 清掉设置页的值，上限回落到默认 2 元（环境变量此时为空）。
    const cleared = await api('PUT', '/api/novel/ocb-budget', { clear: true })
    assertEqual(cleared.status, 200, `clear HTTP ${cleared.status} ${cleared.text.slice(0, 200)}`)
    assertEqual(cleared.json.budget_cap_cny, 2, '清除后回落到默认 2 元')
    assertEqual(cleared.json.budget_cap_source, 'default', '清除后来源=default')
    assertEqual((await api('GET', `/api/one-click-book/wizard/${wizardId}`)).json.wizard.budget_cap_cny, 2, '向导上限同时回落')

    // 最终把上限固定成 10 元并重新存一次授权：后续 E3 确认出来的 run 才能验证真实的运行预算。
    // （顺序固定：先恢复默认、再改 10，确保"改上去"这条路径本身被走到两次。）
    const again = await api('PUT', '/api/novel/ocb-budget', { cap_cny: 10 })
    assertEqual(again.status, 200, '再次保存 10 元')
    const ten2 = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, budget_cny: 10 } })
    assertEqual(ten2.status, 200, `再次保存 10 元授权 HTTP ${ten2.status}`)
    assertEqual(ten2.json.wizard.data.automation.budget_cny, 10, '授权里的费用上限 = 10 元')
    return 'GET 默认 2/100 → 5 类 400 → PUT 10 立即生效（向导同步）→ clear 回落 2'
  })

  await step('E2d 向导当场放大：金额级确认（budget_ack_cny）才放行，且 run 预算 = 确认金额', async () => {
    // 回到默认安全线 2 元，走"向导里当场放大到 10 元"这条真实路径。
    const cleared = await api('PUT', '/api/novel/ocb-budget', { clear: true })
    assertEqual(cleared.json.budget_cap_cny, 2, '安全线回到 2 元')
    const base = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, api_call_limit: 60, words_hint: 600,
    }
    const post = (data) => api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, ...data } })

    // 1) 无确认 → 400，且错误码可判、说明字段指向 budget_ack_cny。
    const noAck = await post({ budget_cny: 10 })
    assertEqual(noAck.status, 400, `无金额确认必须 400（实际 ${noAck.status} ${noAck.text.slice(0, 200)}）`)
    assertEqual(noAck.json.code, 'BUDGET_ACK_REQUIRED', `错误码 ${noAck.json.code}`)
    assert(!/INVALID_STEP/.test(noAck.text), '不再笼统返回 INVALID_STEP（界面要能按原因给补救动作）')

    // 2) 确认金额与请求金额不一致 → 仍然 400（"确认 10 元"不能放行 50 元）。
    const wrongAck = await post({ budget_cny: 10, budget_ack_cny: 5 })
    assertEqual(wrongAck.status, 400, `金额对不上的确认必须 400（实际 ${wrongAck.status}）`)
    assertEqual(wrongAck.json.code, 'BUDGET_ACK_REQUIRED', '错误码')

    // 3) 超过硬上限：即使带确认也拒绝，且不按 100 截断。
    const tooBig = await post({ budget_cny: 500, budget_ack_cny: 500 })
    assertEqual(tooBig.status, 400, `超硬上限必须 400（实际 ${tooBig.status}）`)
    assertEqual(tooBig.json.code, 'BUDGET_HARD_CAP', `错误码 ${tooBig.json.code}`)

    // 4) 等额确认 → 放行，确认金额与时间戳都落库（at 由服务端在保存这一步生成）。
    const ok = await post({ budget_cny: 10, budget_ack_cny: 10 })
    assertEqual(ok.status, 200, `带确认必须放行（实际 ${ok.status} ${ok.text.slice(0, 200)}）`)
    const a = ok.json.wizard.data.automation
    assertEqual(a.budget_cny, 10, '保存的预算 = 确认的 10 元')
    assertEqual(a.budget_ack_cny, 10, '确认金额落库')
    assert(typeof a.budget_ack_at === 'string' && a.budget_ack_at.length >= 10, `确认时间落库（实际 ${a.budget_ack_at}）`)
    assertEqual((ok.json.warnings || []).length, 1, '回传一条"已按确认放大"的提示')
    assertEqual(ok.json.warnings[0].acked, true, '提示标明是已确认的放大')

    // 5) 上限内保存要把旧确认清掉（否则下次放大看起来像已确认过）。
    const shrink = await post({ budget_cny: 1.5 })
    assertEqual(shrink.status, 200, '上限内保存 200')
    assertEqual(shrink.json.wizard.data.automation.budget_cny, 1.5, '保存 1.5 元')
    assert(!('budget_ack_cny' in shrink.json.wizard.data.automation), '上限内必须清空旧确认')

    // 6) 回到 10 元（带确认）供 E3 用：确认后 run 的预算必须等于 10 元。
    const finalSave = await post({ budget_cny: 10, budget_ack_cny: 10 })
    assertEqual(finalSave.status, 200, '再次带确认保存 10 元')
    const est = await api('POST', `/api/one-click-book/wizard/${wizardId}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status}`)
    // 同一份数据两次估算的 consent hash 必须一致（at 不能在 buildConsent 里取当前时间）。
    const est2 = await api('POST', `/api/one-click-book/wizard/${wizardId}/estimate`)
    assertEqual(est2.json.consent.hash, est.json.consent.hash, '同数据两次估算的 consent hash 必须一致')
    return '无确认 400 → 错金额 400 → 超硬顶 400 → 等额确认 200（ack+at 落库）→ 缩回清空 → 估算 hash 稳定'
  })

  await step('E3 预检 + 估算 + 最终确认（确认后才建 run）', async () => {
    const pre = await api('POST', `/api/one-click-book/wizard/${wizardId}/preflight`)
    assertEqual(pre.status, 200, `预检 HTTP ${pre.status} ${pre.text.slice(0, 200)}`)
    assertEqual(pre.json.preflight.verdict, 'PASS', `新作品计划预检：${JSON.stringify(pre.json.preflight.summary)}`)
    const est = await api('POST', `/api/one-click-book/wizard/${wizardId}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.text.slice(0, 300)}`)
    assertEqual(est.json.estimate.status, 'known', '价格表已知')
    assert(Number(est.json.estimate.cost_micros.p50) > 0, 'P50 必须为正')
    assert(Number(est.json.estimate.cost_micros.max) >= Number(est.json.estimate.cost_micros.p50), 'max >= p50')
    consentHash = est.json.consent.hash
    // 未确认时不得建 run
    let runs = await api('GET', '/api/one-click-book/runs')
    assertEqual(runs.json.runs.length, 0, '估算阶段不得创建 run')
    const bad = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, { confirmed: false, consent_hash: consentHash })
    assertEqual(bad.status, 400, '未确认必须 400')
    const missingHash = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, { confirmed: true })
    assertEqual(missingHash.status, 409, '确认缺少授权 hash 必须拒绝')
    assertEqual(missingHash.json.code, 'CONSENT_HASH_REQUIRED', '缺 hash 错误码')
    const ok = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, { confirmed: true, consent_hash: consentHash })
    assertEqual(ok.status, 201, `确认 HTTP ${ok.status} ${ok.text.slice(0, 300)}`)
    runId = ok.json.run.run_id
    assert(runId.startsWith('run-'), 'run_id 前缀')
    assertEqual(ok.json.run.work_id > 0, true, '必须绑定正式 work_id')
    // P1 的终点：设置页把上限改成 10 元后，run 的真实预算必须是 10,000,000 微元。
    assertEqual(Number(ok.json.run.budget_limit_micros), 10_000_000, 'run 的单次预算 = 10 元（10000000 微元）')
    return `${runId} / work#${ok.json.run.work_id} / P50 ¥${est.json.estimate.cost_cny.p50}`
  })

  await step('E4 逐章执行：真实调用 fake provider，按章提交（非离线 compose）', async () => {
    const detail = await waitRun(runId)
    assertEqual(detail.run.status, 'EXPORT_READY', `结束状态 ${detail.run.status} / ${detail.run.failure_code || ''} / ${detail.run.failure_message || ''}`)
    assertEqual(detail.progress.chapters_done, 2, '已提交章数')
    assertEqual(detail.progress.chapters_total, 2, '总章数')
    assertEqual(detail.progress.percent, 98, '进度按完成量')
    assertEqual(detail.usage.calls, 6, `调用次数（2章×蓝图/正文/提案）：${detail.usage.calls}`)
    assert(Number(detail.usage.actual_cost_micros) > 0, '实际费用必须 > 0')
    assert(providerLog.length >= 6, 'fake provider 必须真的收到请求')
    assert(providerLog.some((c) => c.stream === true), '必须走流式通道')
    const ctxSteps = detail.steps.filter((s) => s.step === 'CONTEXT' && s.status === 'DONE')
    assertEqual(ctxSteps.length, 2, '两章都有上下文断点')
    assert(ctxSteps.every((s) => String(s.context_id || '').startsWith('ctx') || s.context_id), '必须记录 context_id')
    const decisions = detail.decisions
    assert(decisions.some((d) => d.decision === 'CHAPTER_COMMIT_AUTO'), '自动提交决策留痕')
    return `${detail.usage.calls} 次调用 / ${detail.progress.chapters_done}/${detail.progress.chapters_total} 章 / context_id 已记录`
  })

  await step('E5 预览只把已提交章节当正式内容', async () => {
    const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    assertEqual(preview.status, 200, '预览 HTTP')
    const p = preview.json
    assertEqual(p.summary.committed, 2, '已提交 2 章')
    assertEqual(p.summary.chars > 0, true, '总字数 > 0')
    assert(p.chapters.every((c) => c.status === 'COMMITTED' && c.is_formal === true), '预览里所有章都必须是 COMMITTED')
    assert(p.chapters.every((c) => c.content && c.content.length > 100), '预览必须有正文')
    assert(p.chapters.every((c) => c.sha256), '预览必须带 hash')
    return `${p.summary.committed} 章 / ${p.summary.chars} 字 / ${p.volumes.length} 卷`
  })

  await step('E6 SSE：事件含进度/用量，不含 API Key / reasoning_content', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    const res = await fetch(`${BASE}/api/one-click-book/runs/${runId}/events`, { headers: { Accept: 'text/event-stream', 'Last-Event-ID': '0' }, signal: controller.signal })
    assertEqual(res.status, 200, 'SSE HTTP')
    assert(String(res.headers.get('content-type')).includes('text/event-stream'), 'Content-Type')
    let text = ''
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const deadline = Date.now() + 6000
    try {
      while (Date.now() < deadline) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        // EXPORT_READY 不是终态（还能导出），SSE 会保持连接——读到足够事件就主动收尾。
        if (text.includes('chapter_committed') && text.includes('"api_calls"')) break
        if (text.includes('event: end')) break
      }
    } catch (e) {
      // AbortController 到点中止是预期行为：保留已读到的帧继续断言。
      if (e?.name !== 'AbortError' && !/aborted/i.test(String(e && e.message))) throw e
    } finally {
      clearTimeout(timer)
      try { await reader.cancel() } catch { /* 已结束 */ }
    }
    assert(text.includes('"run_id":"' + runId + '"'), 'SSE 必须带 run_id')
    assert(text.includes('"chapters_total":2'), 'SSE 必须带章节进度')
    assert(text.includes('"api_calls"'), 'SSE 必须带 api_calls')
    assert(!text.includes('sk-test-secret'), 'SSE 绝不能带 API Key')
    assert(!text.includes('reasoning_content'), 'SSE 绝不能带 reasoning_content')
    assert(!text.includes('"prompt":"'), 'SSE 不能带完整 prompt')
    return `${text.length} 字节事件流 / 密钥与推理内容均未出现`
  })

  await step('E7 导出：作者显式选择 + 结构校验 + sha256 落账（PDF 不支持时如实登记）', async () => {
    const r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md', 'txt', 'docx', 'epub', 'pdf'] })
    assertEqual(r.status, 200, `导出 HTTP ${r.status} ${r.text.slice(0, 400)}`)
    assertEqual(r.json.formats.length, 4, `4 种可用格式，实际 ${r.json.formats.length}`)
    assertEqual(r.json.unsupported.length, 1, 'PDF 应如实登记为不支持')
    assertEqual(r.json.unsupported[0].kind, 'pdf', '不支持项是 pdf')
    assert(r.json.unsupported[0].missing && r.json.unsupported[0].why, '不支持必须说明缺什么/为什么')
    assert(r.json.formats.every((f) => f.format_ok === true), '每种格式结构校验必须通过')
    assert(r.json.manifest_path && fs.existsSync(r.json.manifest_path), 'manifest 必须存在')
    for (const f of r.json.formats) {
      assert(fs.existsSync(f.path), `产物存在：${f.format}`)
      const buf = fs.readFileSync(f.path)
      assertEqual(sha256Buffer(buf), f.sha256, `${f.format} sha256 与落账一致`)
      assert(buf.length > 0, `${f.format} 非空`)
      if (f.format === 'docx' || f.format === 'epub') assertEqual(buf.slice(0, 2).toString('latin1'), 'PK', `${f.format} zip 魔数`)
    }
    const manifest = JSON.parse(fs.readFileSync(r.json.manifest_path, 'utf8'))
    assertEqual(manifest.run_id, runId, 'manifest run_id')
    assertEqual(manifest.deliverable_hash, r.json.deliverable_hash, 'deliverable hash 一致')
    assert(manifest.candidate_sha256, 'candidate hash')
    assert(manifest.unsupported.some((u) => u.kind === 'pdf'), 'manifest 必须记录不支持项')
    assert(manifest.gates && manifest.gates.chapter_hashes_verified === 2, 'manifest 必须记录导出前门禁证据')
    const pdfFile = path.join(path.dirname(r.json.manifest_path), '..', 'export', 'book.pdf')
    assert(!fs.existsSync(pdfFile), '不支持的格式不得留下空文件')
    const detail = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(detail.json.run.status, 'COMPLETED', '导出后 COMPLETED')
    assertEqual(detail.json.exports.length, 4, '导出记录 4 条')
    return `4 格式 / PDF 不支持已登记 / ${manifest.deliverable_hash.slice(0, 12)}…`
  })

  await step('E8 完成页数据：token/费用/未知原因/价格表版本', async () => {
    const usage = await api('GET', `/api/one-click-book/runs/${runId}/usage`)
    assertEqual(usage.status, 200, 'usage HTTP')
    const s = usage.json.summary
    assertEqual(s.calls, 6, '调用数')
    assertEqual(s.succeeded, 6, '成功数')
    assertEqual(s.failed, 0, '失败数')
    assert(s.prompt_tokens > 0 && s.completion_tokens > 0, 'token 统计')
    assert(s.reasoning_tokens > 0, 'reasoning token 统计')
    assert(s.prompt_cache_hit_tokens > 0, '缓存命中统计')
    assert(Number(s.actual_cost_cny) > 0, '实际费用')
    assertEqual(s.unknown_cost_calls, 0, '本次没有未知费用调用')
    assert(usage.json.pricing.version, '价格表版本')
    assert(usage.json.calls.every((c) => c.call_id && c.model), '逐次调用账本')
    const detail = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(detail.json.progress.cost.status, 'known', '成本状态 known')
    return `${s.calls} 次 / ${s.prompt_tokens}+${s.completion_tokens} tokens / ¥${s.actual_cost_cny} / 价格表 ${usage.json.pricing.version}`
  })

  await step('E9 幂等：同一向导重复确认不重复建 run', async () => {
    const again = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, { confirmed: true, consent_hash: consentHash })
    assertEqual(again.status, 200, `重复确认 HTTP ${again.status}`)
    assertEqual(again.json.reused, true, '必须复用')
    assertEqual(again.json.run.run_id, runId, '同一个 run')
    const runs = await api('GET', '/api/one-click-book/runs')
    assertEqual(runs.json.runs.length, 1, '只有一条 run')
    return 'reused=true / 1 条 run'
  })

  await step('E10 安全：作者通道拒绝模型调用、跨源写拒绝、响应不含密钥', async () => {
    const agent = await api('POST', `/api/one-click-book/runs/${runId}/pause`, {}, { 'X-Novel-Agent': '1' })
    assertEqual(agent.status, 403, `模型通道必须 403，实际 ${agent.status}`)
    const cross = await api('POST', '/api/one-click-book/wizard', { mode: 'new' }, { Origin: 'http://evil.example' })
    assertEqual(cross.status, 403, `跨源写必须 403，实际 ${cross.status}`)
    const options = await api('GET', '/api/one-click-book/work-options')
    assertEqual(options.status, 200, 'work-options')
    assert(!options.text.includes('sk-test-secret'), 'work-options 不得泄露 key')
    assert(options.json.configs.every((c) => !('api_key' in c)), '配置白名单不含 api_key')
    assert(options.json.works.length === 1, '一个作品')
    assertEqual(options.json.works[0].ai_route.ok, true, '作品应有可用路由（sole config）')
    const wiz = await api('GET', `/api/one-click-book/wizard/${wizardId}`)
    assert(!wiz.text.includes('sk-test-secret'), '向导响应不得泄露 key')
    // 新端点不得被旧离线路由器二次处理：否则服务器日志会出现 headers 已发送后的再次写入。
    const logs = await api('GET', '/api/logs?limit=200')
    assertEqual(logs.status, 200, 'logs HTTP')
    assert(!JSON.stringify(logs.json).includes('Cannot write headers after they are sent'), '不得出现 double-send（新旧路由器重复写响应）')
    return '模型通道 403 / 跨源 403 / 两处响应无密钥 / 无 double-send'
  })

  await step('E16 独立界面资源：侧栏入口 + 经典脚本（非 ESM）+ 样式', async () => {
    const page = await fetch(`${BASE}/index.html`).then((r) => r.text())
    assert(page.includes('data-view="one-click-book"'), '侧栏必须有「一键成书」入口')
    assert(page.includes('/one-click-book-view.js'), '页面必须加载独立视图脚本')
    assert(page.includes('/one-click-book.css'), '页面必须加载独立视图样式')
    const js = await fetch(`${BASE}/one-click-book-view.js`).then((r) => r.text())
    assert(js.includes('window.OneClickBookView'), '必须暴露 window.OneClickBookView')
    assert(!/^\s*(import|export)\s/m.test(js), '浏览器以经典脚本加载：不得包含 ESM import/export')
    assert(js.includes('EventSource'), '必须使用 SSE（EventSource）驱动进度')
    const css = await fetch(`${BASE}/one-click-book.css`).then((r) => r.text())
    assert(css.includes('.ocbv'), '样式必须作用域化')
    // anti-drift：严格质检判据必须以**经典脚本**被服务出去，且页面在 app.js 之前引用它。
    const strictJs = await fetch(`${BASE}/quality-strict.js`).then((r) => r.text())
    assert(strictJs.includes('NovelQualityStrict'), '严格质检判据必须暴露 NovelQualityStrict')
    assert(!/^\s*(import|export)\s/m.test(strictJs), 'quality-strict.js 必须是经典脚本（无 ESM import/export）')
    const strictAt = page.indexOf('/quality-strict.js')
    const appAt = page.indexOf('"/app.js"')
    assert(strictAt > 0 && appAt > strictAt, 'quality-strict.js 必须在 app.js 之前加载')
    const compat = await fetch(`${BASE}/one-click-book.js`).then((r) => r.text())
    assert(!compat.includes("id = 'ocb-toggle'"), '兼容脚本不得再创建旧浮动入口')
    assert(!compat.includes("call('/start'"), '兼容脚本不得调用旧离线 start API')
    assert(js.includes('renderUsageCalls'), '运行页必须把调用账本渲染为结构化行，不能直接拼数组')
    return '入口 + 脚本 + 样式均 200 且为经典脚本'
  })

  await step('E11 旧离线端点继续可用（不回归）', async () => {
    const legacy = await api('GET', '/api/one-click-book/status')
    assertEqual(legacy.status, 200, `旧 status HTTP ${legacy.status}`)
    assert('job' in legacy.json, '旧响应结构必须保留 job 字段')
    const artifacts = await api('GET', '/api/one-click-book/artifacts')
    assertEqual(artifacts.status, 200, '旧 artifacts')
    return 'GET status/artifacts 均 200'
  })

  // ── 2. 已有作品路径 ────────────────────────────────────────────────────
  let existingWorkId = 0
  let existingRunId = ''
  await step('E12 已有作品：预检出阻塞 → 补齐 → AI 候选确认后才入正典', async () => {
    const work = await api('POST', '/api/works', { title: '已有之书', description: '一本已有作品', default_chapter_words: 600, total_chapters: 1, narrative_pov: '第三人称' })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status} ${work.text.slice(0, 200)}`)
    existingWorkId = work.json.id
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: existingWorkId, channel: 'direct', config_id: configId })
    assertEqual(wiz.status, 201, '向导')
    const wizardId2 = wiz.json.wizard.wizard_id
    const pre1 = await api('POST', `/api/one-click-book/wizard/${wizardId2}/preflight`)
    assertEqual(pre1.status, 200, '预检')
    assertEqual(pre1.json.preflight.verdict, 'BLOCK', '空作品必须 BLOCK')
    assert(pre1.json.preflight.blocking_ids.includes('structure.chapters'), '缺章节是阻塞')
    // 确定性补齐：建卷 + 建章
    const fill = await api('POST', `/api/one-click-book/wizard/${wizardId2}/fill`, { action: 'create_chapters', payload: { count: 1 } })
    assertEqual(fill.status, 200, `补齐 HTTP ${fill.status} ${fill.text.slice(0, 200)}`)
    assert(fill.json.created === 1, '创建 1 章')
    // AI 候选：先展示，不写正典
    const before = await api('GET', `/api/one-click-book/work-options`)
    const worldBefore = before.json.works.find((w) => w.work_id === existingWorkId).world_entries
    const suggest = await api('POST', `/api/one-click-book/wizard/${wizardId2}/suggest`, { kind: 'world' })
    assertEqual(suggest.status, 200, `候选 HTTP ${suggest.status} ${suggest.text.slice(0, 300)}`)
    assertEqual(suggest.json.source, 'model', '候选来源必须是模型')
    assert(Array.isArray(suggest.json.candidates) && suggest.json.candidates.length > 0, '候选不能为空')
    const middle = await api('GET', `/api/one-click-book/work-options`)
    assertEqual(middle.json.works.find((w) => w.work_id === existingWorkId).world_entries, worldBefore, '候选不能自动写正典')
    const noConfirm = await api('POST', `/api/one-click-book/wizard/${wizardId2}/apply-candidates`, { kind: 'world', candidates: suggest.json.candidates })
    assertEqual(noConfirm.status, 400, '未确认不得写入')
    const applied = await api('POST', `/api/one-click-book/wizard/${wizardId2}/apply-candidates`, { kind: 'world', candidates: suggest.json.candidates, confirmed: true })
    assertEqual(applied.status, 200, `确认写入 HTTP ${applied.status} ${applied.text.slice(0, 300)}`)
    const after = await api('GET', `/api/one-click-book/work-options`)
    assertEqual(after.json.works.find((w) => w.work_id === existingWorkId).world_entries, worldBefore + 1, '确认后 +1')
    const pre2 = await api('POST', `/api/one-click-book/wizard/${wizardId2}/preflight`)
    assertEqual(pre2.status, 200, '重新扫描')
    assert(!pre2.json.preflight.blocking_ids.includes('structure.chapters'), '章节阻塞已消除')
    // 向导阶段的候选生成也是付费调用：估算必须单独显示，不混进运行预估。
    const est2 = await api('POST', `/api/one-click-book/wizard/${wizardId2}/estimate`)
    assertEqual(est2.status, 200, '估算')
    assertEqual(est2.json.pre_run_usage.calls, 1, '预运行调用应单独计 1 次')
    assert(Number(est2.json.pre_run_usage.actual_cost_cny) > 0, '预运行费用应有真实值')
    return `BLOCK→补齐→候选待确认→确认后 +1 世界设定；复查 ${pre2.json.preflight.verdict}；预运行调用 1 次`
  })

  await step('E13 已有作品：警告需显式接受，确认后逐章成书到完成页', async () => {
    const list = await api('GET', '/api/one-click-book/runs?work_id=' + existingWorkId)
    assertEqual(list.status, 200, 'runs 列表')
    // 找到该作品的向导（列表无 wizard 关联接口，按 run 列表为空 + 重新走一次 wizard 状态获取）
    const options = await api('GET', '/api/one-click-book/work-options')
    const target = options.json.works.find((w) => w.work_id === existingWorkId)
    assert(target, '作品选项存在')
    // 复用上一个测试创建的向导：通过 work_id 找不到 id，这里重新创建并补齐到可确认状态（预检缓存不共享）。
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: existingWorkId, channel: 'direct', config_id: configId })
    const wizardId3 = wiz.json.wizard.wizard_id
    await api('POST', `/api/one-click-book/wizard/${wizardId3}/step`, { step: 'automation', data: { budget_cny: 2, api_call_limit: 40, auto_propose_events: false, auto_propose_memory: false, auto_repair: true, max_repairs_per_chapter: 2 } })
    await api('POST', `/api/one-click-book/wizard/${wizardId3}/step`, { step: 'style', data: { style_positive: '克制', auto_repair: true } })
    const pre = await api('POST', `/api/one-click-book/wizard/${wizardId3}/preflight`)
    assertEqual(pre.status, 200, '预检')
    assert(pre.json.preflight.verdict !== 'BLOCK', `补齐后不应再阻塞：${JSON.stringify(pre.json.preflight.blocking_ids)}`)
    const acceptedWarningIds = (pre.json.preflight.warning_ids || []).slice(0, 2)
    const preAccepted = await api('POST', `/api/one-click-book/wizard/${wizardId3}/preflight`, { accepted_warning_ids: acceptedWarningIds })
    assertEqual(preAccepted.status, 200, '带风险接受的预检')
    const wizardAfterAccept = await api('GET', `/api/one-click-book/wizard/${wizardId3}`)
    assertEqual(JSON.stringify(wizardAfterAccept.json.wizard.data.accepted_warning_ids || []), JSON.stringify(acceptedWarningIds), '接受的 warning 必须持久化到向导授权')
    const incompleteAccept = await api('POST', `/api/one-click-book/wizard/${wizardId3}/confirm`, {
      confirmed: true, consent_hash: 'stale', accept_warnings: true,
    })
    assertEqual(incompleteAccept.status, 409, '授权记录不完整时不得启动')
    assertEqual(incompleteAccept.json.code, 'WARNINGS_NOT_ACCEPTED', '错误码')
    const allWarningIds = pre.json.preflight.warning_ids || []
    const preAcceptedAll = await api('POST', `/api/one-click-book/wizard/${wizardId3}/preflight`, { accepted_warning_ids: allWarningIds })
    assertEqual(preAcceptedAll.status, 200, '完整接受风险的预检')
    // P2-01：把一条世界设定置顶，让 OCB 的必达层真的存在；随后数真实请求里的区块头必须只有 1 份。
    const worldRows = await api('GET', `/api/world_entries?work_id=${existingWorkId}`)
    const worldRow = (Array.isArray(worldRows.json) ? worldRows.json : [])[0]
    assert(worldRow && worldRow.id, '已有作品至少有一条世界设定（E12 已确认写入）')
    const pinned = await api('PUT', `/api/world_entries/${worldRow.id}`, { ...worldRow, is_pinned: 1 })
    assertEqual(pinned.status, 200, `置顶世界设定 HTTP ${pinned.status}`)
    const est = await api('POST', `/api/one-click-book/wizard/${wizardId3}/estimate`)
    assertEqual(est.status, 200, `估算 ${est.status} ${est.text.slice(0, 300)}`)
    const needAccept = await api('POST', `/api/one-click-book/wizard/${wizardId3}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    if (pre.json.preflight.verdict === 'WARN') {
      assertEqual(needAccept.status, 409, '警告未接受必须 409')
      assertEqual(needAccept.json.code, 'WARNINGS_NOT_ACCEPTED', '错误码')
    }
    const logStart = providerLog.length
    const ok = await api('POST', `/api/one-click-book/wizard/${wizardId3}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true })
    assertEqual(ok.status, 201, `确认 ${ok.status} ${ok.text.slice(0, 300)}`)
    existingRunId = ok.json.run.run_id
    const detail = await waitRun(existingRunId)
    assertEqual(detail.run.status, 'EXPORT_READY', `已有作品成书状态 ${detail.run.status} / ${detail.run.failure_code || ''} / ${detail.run.failure_message || ''}`)
    assertEqual(detail.run.work_id, existingWorkId, 'run 绑定真实 work_id')
    const preview = await api('GET', `/api/one-click-book/runs/${existingRunId}/preview`)
    assertEqual(preview.json.summary.committed, 1, '1 章提交')
    assert(preview.json.chapters[0].content.length > 100, '正文进入正式作品')
    // 确认最终写的是正式作品库（通过作品章节接口读回）
    const chapters = await api('GET', `/api/chapters?work_id=${existingWorkId}`)
    const row = (chapters.json || []).find((c) => c.id === preview.json.chapters[0].chapter_id)
    assert(row && String(row.content || '').length > 100, '正文必须写入正式 SQLite 作品库')
    // P2-01：旧实现把 mandatory 层放进 ctx.text，引擎又单独加一块 → 同一份硬约束发两遍。
    const MANDATORY_HEADER = '【必须遵守的事实与边界（逐条送达，缺一条就不许生成）】'
    const promptHeaderCounts = providerLog.slice(logStart)
      .map((x) => String(x.user || '').split(MANDATORY_HEADER).length - 1)
    assert(promptHeaderCounts.some((n) => n === 1), `至少一条生成请求应带必达区块：${promptHeaderCounts.join(',')}`)
    assert(promptHeaderCounts.every((n) => n <= 1), `同一份必达区块不得重复注入：${promptHeaderCounts.join(',')}`)
    return `${existingRunId} / 1 章提交 / 正式库正文 ${String(row.content).length} 字符 / 必达区块只注入 1 次`
  })

  await step('E17 已有作品未跑预检不能直接确认（服务端强制，不依赖前端）', async () => {
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: existingWorkId, channel: 'direct', config_id: configId })
    const wizardId5 = wiz.json.wizard.wizard_id
    const confirm = await api('POST', `/api/one-click-book/wizard/${wizardId5}/confirm`, { confirmed: true, consent_hash: 'anything' })
    assertEqual(confirm.status, 409, `必须 409，实际 ${confirm.status}`)
    assertEqual(confirm.json.code, 'PREFLIGHT_REQUIRED', '错误码')
    return '409 PREFLIGHT_REQUIRED'
  })

  await step('E18 已有作品：预检后改文风/策略不得把预检作废（否则向导永远确认不了）', async () => {
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: existingWorkId, channel: 'direct', config_id: configId })
    const wizardId6 = wiz.json.wizard.wizard_id
    const pre = await api('POST', `/api/one-click-book/wizard/${wizardId6}/preflight`)
    assertEqual(pre.status, 200, '预检')
    const scanned = await api('GET', `/api/one-click-book/wizard/${wizardId6}`)
    const scannedAt = scanned.json.wizard.preflight && scanned.json.wizard.preflight.scanned_at
    assert(scannedAt, '预检必须落库')
    // 向导的真实操作顺序：预检 → 填文风 → 填策略 → 确认。这两步不改变被扫描的事实。
    await api('POST', `/api/one-click-book/wizard/${wizardId6}/step`, { step: 'style', data: { style_positive: '克制' } })
    await api('POST', `/api/one-click-book/wizard/${wizardId6}/step`, { step: 'automation', data: { budget_cny: 2, api_call_limit: 12, skip_existing_content: true, overwrite_existing_content: false } })
    const still = await api('GET', `/api/one-click-book/wizard/${wizardId6}`)
    assertEqual(still.json.wizard.preflight && still.json.wizard.preflight.scanned_at, scannedAt, 'style/automation 保存后预检仍在')
    const est = await api('POST', `/api/one-click-book/wizard/${wizardId6}/estimate`)
    assertEqual(est.status, 200, '估算')
    const confirm = await api('POST', `/api/one-click-book/wizard/${wizardId6}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true })
    assert(!(confirm.status === 409 && confirm.json.code === 'PREFLIGHT_REQUIRED'), `不得再报 PREFLIGHT_REQUIRED，实际 ${confirm.status} ${confirm.json.code}`)
    return '预检跨 style/automation 保留'
  })

  await step('E19 复验回执闸：无回执 409 → 回执 verdict 必须 VERIFIED_CANDIDATE → 同一候选可合并（P2-06/R2-06）', async () => {
    const work = await api('POST', '/api/works', { title: '回执闸之书', description: '复验回执测试', default_chapter_words: 600 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status} ${work.text.slice(0, 200)}`)
    const workId = work.json.id
    const ch = await api('POST', '/api/chapters', { work_id: workId, title: '第1章', content: '<p>原正文。</p>', position: 0 })
    assertEqual(ch.status, 201, `建章 HTTP ${ch.status} ${ch.text.slice(0, 200)}`)
    const chapterId = ch.json.id
    const candidate = '<p>候选正文（复验后合并）。</p>'
    const base = {
      work_id: workId, chapter_id: chapterId, content: candidate,
      mode: 'normal', adopt_kind: 'review_merge',
      expected: { candidate_hash: 'cand-hash-1' },
    }
    const denied = await api('POST', '/api/novel/adopt', { ...base, operation_key: 'rev-gate-op-1' })
    assertEqual(denied.status, 409, `无回执必须 409（实际 ${denied.status} ${denied.text.slice(0, 200)}）`)
    assertEqual(denied.json.code, 'REVISION_NOT_VERIFIED', `错误码 ${denied.json.code}`)
    // R2-06：回执的 verdict 必须与"验过了"的语义一致；写别的结论不得落库，更不能让 adopt 通过。
    const wrongVerdict = await api('POST', '/api/novel/revision/verified', {
      work_id: workId, chapter_id: chapterId, candidate_hash: 'cand-hash-1',
      verdict: 'NOT_VERIFIED', content: candidate,
    })
    assertEqual(wrongVerdict.status, 400, `非 VERIFIED_CANDIDATE 回执必须 400（实际 ${wrongVerdict.status} ${wrongVerdict.text.slice(0, 160)}）`)
    assertEqual(wrongVerdict.json.code, 'REVISION_RECEIPT_VERDICT_INVALID', `错误码 ${wrongVerdict.json.code}`)
    const stillDenied = await api('POST', '/api/novel/adopt', { ...base, operation_key: 'rev-gate-op-invalid' })
    assertEqual(stillDenied.status, 409, `坏回执不得留下可用的复验记录（实际 ${stillDenied.status}）`)
    const receipt = await api('POST', '/api/novel/revision/verified', {
      work_id: workId, chapter_id: chapterId, candidate_hash: 'cand-hash-1',
      verdict: 'VERIFIED_CANDIDATE', content: candidate,
    })
    assertEqual(receipt.status, 200, `回执上报 HTTP ${receipt.status} ${receipt.text.slice(0, 200)}`)
    const adopted = await api('POST', '/api/novel/adopt', { ...base, operation_key: 'rev-gate-op-2' })
    assertEqual(adopted.status, 200, `有回执后合并 HTTP ${adopted.status} ${adopted.text.slice(0, 300)}`)
    const read = await api('GET', `/api/chapters/${chapterId}`)
    assert(String((read.json && read.json.content) || '').includes('候选正文'), '合并后正文必须落库')
    await api('DELETE', `/api/works/${workId}`)
    return '409 REVISION_NOT_VERIFIED → 坏 verdict 400 → 回执 → 200'
  })

  await step('E20 手工写作必达闸：短契约通过；超限/超长 409（P1-04）', async () => {
    const work = await api('POST', '/api/works', { title: '必达闸之书', description: '手工上下文测试' })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status}`)
    const workId = work.json.id
    const ch = await api('POST', '/api/chapters', { work_id: workId, title: '第1章', content: '', position: 0 })
    assertEqual(ch.status, 201, `建章 HTTP ${ch.status}`)
    const chapterId = ch.json.id
    const putContract = (contract) => api('PUT', '/api/novel/story_state/contract', { work_id: workId, chapter_id: chapterId, contract })
    const ctxOf = () => api('GET', `/api/novel/context?work_id=${workId}&chapter_id=${chapterId}&mode=full`)

    const small = await putContract({
      required_beats: [{ text: '本章必须让主角拿到车票' }],
      forbidden_beats: [{ text: '不得提前揭示站长身份' }],
    })
    assertEqual(small.status, 200, `短契约写入 HTTP ${small.status} ${small.text.slice(0, 200)}`)
    const okCtx = await ctxOf()
    assertEqual(okCtx.status, 200, `短契约装配 HTTP ${okCtx.status} ${okCtx.text.slice(0, 200)}`)
    const asm = String((okCtx.json || {}).assembled || '')
    assert(asm.includes('【必须遵守的事实与边界'), '必达层必须进入 assembled')
    assert(asm.includes('本章必须让主角拿到车票') && asm.includes('不得提前揭示站长身份'), '每一条必达约束都必须完整出现')

    // 读不出来 ≠ 里面没有（P0-2 同族）：active 契约的原始 JSON 损坏时，手工路径也必须 fail-closed，
    // 不能因为 readContract 的 safeParse 折成 {} 就当成"0 条必达"继续写。
    const corruptDb = new DatabaseSync(path.join(DATA_DIR, 'novel.db'))
    try {
      const info = corruptDb.prepare("UPDATE chapter_contracts SET contract_json = ? WHERE chapter_id = ? AND status = 'active'")
        .run('{bad-json', chapterId)
      assertEqual(Number(info.changes), 1, `损坏契约 UPDATE 必须命中 1 行（实际 ${info.changes}）`)
    } finally { corruptDb.close() }
    // 直接改库绕过了 touchWork，装配缓存还留着上一份合法上下文；用一次普通 PUT 作废缓存再读。
    const bump = await api('PUT', `/api/chapters/${chapterId}`, { title: '第1章' })
    assertEqual(bump.status, 200, `损坏契约后作废上下文缓存 HTTP ${bump.status}`)
    const corruptCtx = await ctxOf()
    assertEqual(corruptCtx.status, 409, `损坏契约必须 409（实际 ${corruptCtx.status} ${corruptCtx.text.slice(0, 200)}）`)
    assertEqual(corruptCtx.json.code, 'MANDATORY_CONTEXT_INCOMPLETE', `损坏契约错误码 ${corruptCtx.json.code}`)
    const restored = await putContract({ required_beats: [{ text: '恢复后的短契约' }] })
    assertEqual(restored.status, 200, `恢复契约 HTTP ${restored.status} ${restored.text.slice(0, 200)}`)

    const heavy = await putContract({
      required_beats: Array.from({ length: 40 }, (_, i) => ({ text: `${'规'.repeat(600)}${i}` })),
    })
    assertEqual(heavy.status, 200, `超量契约写入 HTTP ${heavy.status}`)
    const blocked = await ctxOf()
    assertEqual(blocked.status, 409, `40×600 必须 409（实际 ${blocked.status} ${blocked.text.slice(0, 200)}）`)
    assertEqual(blocked.json.code, 'MANDATORY_CONTEXT_INCOMPLETE', `错误码 ${blocked.json.code}`)

    const longOne = await putContract({ required_beats: [{ text: '规'.repeat(601) }] })
    assertEqual(longOne.status, 200, `单条超长契约写入 HTTP ${longOne.status}`)
    const blocked2 = await ctxOf()
    assertEqual(blocked2.status, 409, `单条 601 必须 409（实际 ${blocked2.status}）`)
    assertEqual(blocked2.json.code, 'MANDATORY_CONTEXT_INCOMPLETE', `错误码 ${blocked2.json.code}`)
    await api('DELETE', `/api/works/${workId}`)
    return '短契约 200 且两条都在；40×600 / 单条 601 均 409'
  })

  await step('E14 已有正文默认不被覆盖（跳过且不计费）', async () => {
    // 用同一作品再跑一次：已有正文 + 默认 skip → 0 可运行章 → 409
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: existingWorkId, channel: 'direct', config_id: configId })
    const wizardId4 = wiz.json.wizard.wizard_id
    await api('POST', `/api/one-click-book/wizard/${wizardId4}/step`, { step: 'automation', data: { skip_existing_content: true, overwrite_existing_content: false, budget_cny: 2, api_call_limit: 10 } })
    const pre = await api('POST', `/api/one-click-book/wizard/${wizardId4}/preflight`)
    await api('POST', `/api/one-click-book/wizard/${wizardId4}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const est = await api('POST', `/api/one-click-book/wizard/${wizardId4}/estimate`)
    assertEqual(est.status, 200, '估算')
    assertEqual(est.json.chapters, 0, '没有可运行章节')
    const confirm = await api('POST', `/api/one-click-book/wizard/${wizardId4}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true })
    assertEqual(confirm.status, 409, `必须拒绝空运行，实际 ${confirm.status}`)
    assertEqual(confirm.json.code, 'NO_RUNNABLE_CHAPTERS', '错误码')
    return '0 可运行章 → 409 NO_RUNNABLE_CHAPTERS'
  })

  // ── 3. T5b：章节计划生成 / 占位确认 / 大纲层按章收窄 ────────────────────
  let planWizardId = ''
  let planRunId = ''
  const PLAN_STEPS_BASE = {
    generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
    auto_propose_events: false, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
    auto_repair: true, max_repairs_per_chapter: 1, review_enabled: false, pause_near_budget: true,
    enter_ready: true, enter_export_ready: true, budget_cny: 2, api_call_limit: 60, words_hint: 600,
  }
  // 新建一个"新作品"向导并填到剧情步骤（plot 的 chapters 由 plan-chapters 生成，这里留空）。
  async function makePlanWizard({ totalChapters, title, lines = [] }) {
    const created = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'direct', config_id: configId })
    assertEqual(created.status, 201, `建向导 HTTP ${created.status}`)
    const id = created.json.wizard.wizard_id
    const steps = [
      ['name', { title, premise: '一个记者追查旧站台的登记簿', genre: '悬疑' }],
      ['basis', { total_chapters: totalChapters, volumes: 1, words_min: 500, words_max: 600 }],
      ['plot', { lines: lines.map((l) => ({ ...l })), chapters: [] }],
      ['automation', PLAN_STEPS_BASE],
    ]
    for (const [name, data] of steps) {
      const r = await api('POST', `/api/one-click-book/wizard/${id}/step`, { step: name, data })
      if (r.status !== 200) throw new Error(`向导步骤 ${name} 失败：${r.status} ${r.text.slice(0, 300)}`)
    }
    return id
  }

  await step('H1 按剧情线生成章节计划（伪 provider，一次块覆盖 4 章，零计费）+ 续跑只补缺', async () => {
    planCallMode = 'none'
    planWizardId = await makePlanWizard({
      totalChapters: 4, title: '计划之书',
      lines: [
        { title: '主线', kind: 'main', goal: '主线的独特摘要词' },
        { title: '支线A', kind: 'sub', goal: '支线A的独特摘要词' },
      ],
    })
    const logStart = providerLog.length
    const r = await api('POST', `/api/one-click-book/wizard/${planWizardId}/plan-chapters`, { force: false })
    assertEqual(r.status, 200, `plan-chapters HTTP ${r.status} ${r.text.slice(0, 300)}`)
    assertEqual(r.json.calls, 1, `4 章应 1 块 1 次调用（实际 ${r.json.calls}）`)
    assertEqual(r.json.updated, 4, '4 章都要拿到本章目标')
    assertEqual((r.json.missing || []).length, 0, '不应有缺口')
    const calls = providerLog.slice(logStart)
    assertEqual(calls.length, 1, '一次调用只应发 1 个真实请求')
    assert(calls[0].user.includes('大纲编辑'), '提示词必须标明是章节计划生成')
    assert(calls[0].user.includes('第 1 章') && calls[0].user.includes('第 4 章'), '提示词必须给出本批章号')
    assert(calls[0].user.includes('支线A'), '提示词必须带剧情线（按线分块）')
    const got = await api('GET', `/api/one-click-book/wizard/${planWizardId}`)
    const planChapters = got.json.wizard.data.plot.chapters
    assertEqual(planChapters.length, 4, '计划章条应合并成 4 条')
    assert(planChapters.every((c) => String(c.goal || '').length > 0), '每一章都必须有本章目标')
    assert(planChapters.every((c) => Number(c.index) >= 1 && Number(c.index) <= 4), '章号不得被模型改掉')
    assert(planChapters.every((c) => String(c.plotline_title || '') === '支线A'), '4 章都应按位置分到支线A')
    // 只写向导草稿：作品还没建（不写正典库）
    const works = await api('GET', '/api/works')
    assertEqual((works.json || []).filter((w) => w.title === '计划之书').length, 0, '章节计划不得写正典库（确认时才建作品）')
    // 续跑只补缺：清掉第 3 章目标 → 只补这一块，不重复生成已有目标的章
    const emptied = planChapters.map((c) => ({ ...c, goal: Number(c.index) === 3 ? '' : c.goal }))
    const save = await api('POST', `/api/one-click-book/wizard/${planWizardId}/step`, { step: 'plot', data: { lines: got.json.wizard.data.plot.lines, chapters: emptied } })
    assertEqual(save.status, 200, `清空第 3 章目标 HTTP ${save.status}`)
    const logStart2 = providerLog.length
    const again = await api('POST', `/api/one-click-book/wizard/${planWizardId}/plan-chapters`, { force: false })
    assertEqual(again.status, 200, `补缺 HTTP ${again.status}`)
    assertEqual(again.json.calls, 1, '含缺口的块要补 1 次')
    assertEqual((again.json.missing || []).length, 0, '补完后没有缺口')
    assertEqual(providerLog.length - logStart2, 1, '补缺只发 1 个请求')
    // 再点一次：全齐 → 0 次调用（续跑不重复付费）
    const third = await api('POST', `/api/one-click-book/wizard/${planWizardId}/plan-chapters`, { force: false })
    assertEqual(third.status, 200, '第三次 HTTP')
    assertEqual(third.json.calls, 0, '全齐时不得再发起调用')
    assertEqual(third.json.skipped_existing, true, '应明确回报 skipped_existing')
    return `4 章 1 次调用 / 缺口补 1 次 / 全齐 0 次（提示词带章号与剧情线，未写正典）`
  })

  await step('H1b 作者手写的本章情节不被 force=false 补缺覆盖（按章补缺，不是按块重发）', async () => {
    // A1：按块判定时"块里缺 1 章就整块重发"，模型文本会把作者手写的 goal 覆盖掉，且 source 仍是 author。
    const got = await api('GET', `/api/one-click-book/wizard/${planWizardId}`)
    const chapters = got.json.wizard.data.plot.chapters
    const lines = got.json.wizard.data.plot.lines
    // 第 3 章改成作者手写（三个字段都写了 → 它自己没有缺口）；
    // 第 4 章清空 → 块里仍有缺口 → 触发一次补缺调用，用来检验"补缺不动已有值"。
    const edited = chapters.map((c) => {
      const index = Number(c.index)
      if (index === 3) return { index, title: c.title || '', goal: '作者手写', must_include: '作者手写的要点', hook: '作者手写的钩子', target_words: Number(c.target_words) || 0, source: 'author' }
      if (index === 4) return { index, title: c.title || '', goal: '', must_include: '', hook: '', target_words: Number(c.target_words) || 0, source: 'author' }
      return { ...c }
    })
    const save = await api('POST', `/api/one-click-book/wizard/${planWizardId}/step`, { step: 'plot', data: { lines, chapters: edited } })
    assertEqual(save.status, 200, `保存手写章条 HTTP ${save.status}`)
    const before = (await api('GET', `/api/one-click-book/wizard/${planWizardId}`)).json.wizard.data.plot.chapters
    assertEqual(before.find((c) => Number(c.index) === 3).goal, '作者手写', '前置：第 3 章是作者手写')
    assertEqual(before.find((c) => Number(c.index) === 3).source, 'author', '前置：第 3 章 source=author')
    const again = await api('POST', `/api/one-click-book/wizard/${planWizardId}/plan-chapters`, { force: false })
    assertEqual(again.status, 200, `补缺 HTTP ${again.status} ${again.text.slice(0, 200)}`)
    assertEqual(again.json.calls, 1, '块里有缺口 → 1 次调用')
    const after = (await api('GET', `/api/one-click-book/wizard/${planWizardId}`)).json.wizard.data.plot.chapters
    const third = after.find((c) => Number(c.index) === 3)
    assertEqual(third.goal, '作者手写', '作者手写的 goal 不得被模型文本覆盖')
    assertEqual(third.must_include, '作者手写的要点', '作者手写的要点不得被覆盖')
    assertEqual(third.hook, '作者手写的钩子', '作者手写的钩子不得被覆盖')
    assertEqual(third.source, 'author', '没有真正写入的章，source 必须仍是 author')
    assert(String(after.find((c) => Number(c.index) === 4).goal || '').trim().length > 0, '缺口章必须被补齐')
    assertEqual(after.find((c) => Number(c.index) === 4).source, 'model', '真正写入的章才标 model')
    return '第 3 章三字段与 source=author 原样保留；第 4 章补齐并标 model；1 次调用'
  })

  await step('H2 章节计划的两道上限：块数 >24 → 400；全失败 502、部分失败 200 且保留已成功块', async () => {
    // ① 块数上限：300 章 / 每块 12 = 25 块 > 24 → 400（不偷偷少生成）
    const bigWizard = await makePlanWizard({ totalChapters: 300, title: '超大批量之书', lines: [{ title: '主线', kind: 'main' }] })
    const logStart = providerLog.length
    const tooMany = await api('POST', `/api/one-click-book/wizard/${bigWizard}/plan-chapters`, { force: false })
    assertEqual(tooMany.status, 400, `300 章必须 400（实际 ${tooMany.status} ${tooMany.text.slice(0, 200)}）`)
    assertEqual(tooMany.json.code, 'PLAN_TOO_MANY_CALLS', `错误码 ${tooMany.json.code}`)
    assertEqual(providerLog.length - logStart, 0, '被上限拦下时不得发起任何调用')
    // ② 全失败 → 502，且不写数据
    const failWizard = await makePlanWizard({ totalChapters: 13, title: '失败之书', lines: [{ title: '主线', kind: 'main' }] })
    planCallMode = 'all'
    const allFail = await api('POST', `/api/one-click-book/wizard/${failWizard}/plan-chapters`, { force: false })
    assertEqual(allFail.status, 502, `全失败必须 502（实际 ${allFail.status} ${allFail.text.slice(0, 200)}）`)
    assertEqual(allFail.json.code, 'PLAN_ALL_FAILED', `错误码 ${allFail.json.code}`)
    const failWizardAfter = await api('GET', `/api/one-click-book/wizard/${failWizard}`)
    assertEqual((failWizardAfter.json.wizard.data.plot.chapters || []).length, 0, '全失败不得留下半套数据')
    // ③ 部分失败 → 200 + errors[]/missing[]，已成功块保留
    planCallMode = 'odd'
    const partial = await api('POST', `/api/one-click-book/wizard/${failWizard}/plan-chapters`, { force: false })
    assertEqual(partial.status, 200, `部分失败必须 200（实际 ${partial.status} ${partial.text.slice(0, 300)}）`)
    assertEqual((partial.json.errors || []).length, 1, '13 章 2 块：单次失败应留 1 条错误')
    assert(Number(partial.json.updated) > 0, '成功块必须保留（updated > 0）')
    assert((partial.json.missing || []).length > 0, '失败块对应的章必须出现在 missing[]')
    // ④ 复位后再跑：只补缺，且缺口减少
    planCallMode = 'none'
    const resumed = await api('POST', `/api/one-click-book/wizard/${failWizard}/plan-chapters`, { force: false })
    assertEqual(resumed.status, 200, `复位后续跑 HTTP ${resumed.status}`)
    assertEqual((resumed.json.missing || []).length, 0, '续跑后缺口应清零')
    return '25 块 → 400 PLAN_TOO_MANY_CALLS（0 调用）；全失败 502 不落数据；单块失败 200 留错并续跑补齐'
  })

  await step('H3 没有本章目标不许静默开跑：409 PLACEHOLDER_CHAPTERS_NOT_ACKED → 勾选 → 201 且 run.plan 带 goal', async () => {
    // ① 有目标的计划：确认后 run.plan 必须真的带着 goal（buildRunPlan 透传）
    const est = await api('POST', `/api/one-click-book/wizard/${planWizardId}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.text.slice(0, 300)}`)
    const wiz = await api('GET', `/api/one-click-book/wizard/${planWizardId}`)
    assertEqual(wiz.json.wizard.data.plot.chapters.length, 4, '计划章条仍应是 4 条（浅合并没被清空）')
    const ok = await api('POST', `/api/one-click-book/wizard/${planWizardId}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(ok.status, 201, `有目标的计划应 201（实际 ${ok.status} ${ok.text.slice(0, 300)}）`)
    planRunId = ok.json.run.run_id
    const runDetail = await api('GET', `/api/one-click-book/runs/${planRunId}`)
    const planRows = runDetail.json.run.plan.chapters
    assert(planRows.every((c) => String(c.goal || '').trim().length > 0), 'run.plan 的每一章都必须带本章目标')
    assert(String(planRows[0].goal).includes('第1章目标'), `goal 必须是向导里生成的那一条（实际 ${planRows[0].goal}）`)
    assert(Number(planRows[0].plotline_id) > 0, 'plotline_title 必须在确认时解析成真 plotline_id')
    assertEqual(runDetail.json.run.consent.accepted_placeholder_chapters === true, false, '没有缺口时不该有占位确认位')

    // ② 没有目标的旧路径：409 → 勾选 → 201
    const work = await api('POST', '/api/works', { title: '占位确认之书', description: '没有本章目标的旧作品', default_chapter_words: 600 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status}`)
    const workId = work.json.id
    for (let i = 0; i < 3; i += 1) {
      const ch = await api('POST', '/api/chapters', { work_id: workId, title: `第${i + 1}章`, content: '', position: i })
      assertEqual(ch.status, 201, `建章 HTTP ${ch.status}`)
    }
    const wiz2 = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configId })
    const wizardId7 = wiz2.json.wizard.wizard_id
    await api('POST', `/api/one-click-book/wizard/${wizardId7}/step`, { step: 'automation', data: { ...PLAN_STEPS_BASE, api_call_limit: 20 } })
    const pre = await api('POST', `/api/one-click-book/wizard/${wizardId7}/preflight`)
    assertEqual(pre.status, 200, '预检')
    await api('POST', `/api/one-click-book/wizard/${wizardId7}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const est2 = await api('POST', `/api/one-click-book/wizard/${wizardId7}/estimate`)
    assertEqual(est2.status, 200, `估算 HTTP ${est2.status}`)
    assertEqual(est2.json.placeholder_chapters.missing, 3, '估算必须如实报出 3 章没有本章目标')
    assert((est2.json.warnings || []).some((w) => w.includes('没有本章目标')), '估算 warnings 必须提示占位章节浓缩')
    const noAck = await api('POST', `/api/one-click-book/wizard/${wizardId7}/confirm`, { confirmed: true, consent_hash: est2.json.consent.hash, accept_warnings: true })
    assertEqual(noAck.status, 409, `缺目标未确认必须 409（实际 ${noAck.status} ${noAck.text.slice(0, 200)}）`)
    assertEqual(noAck.json.code, 'PLACEHOLDER_CHAPTERS_NOT_ACKED', `错误码 ${noAck.json.code}`)
    assertEqual(noAck.json.detail.missing_count, 3, 'detail 必须给出缺失章数')
    assert(Array.isArray(noAck.json.detail.sample) && noAck.json.detail.sample.length > 0, 'detail 必须给出示例章号')
    assertEqual((await api('GET', '/api/one-click-book/runs')).json.runs.filter((r) => r.work_id === workId).length, 0, '被拒绝时不得创建 run')
    const acked = await api('POST', `/api/one-click-book/wizard/${wizardId7}/confirm`, { confirmed: true, consent_hash: est2.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true })
    assertEqual(acked.status, 201, `勾选占位确认后必须 201（实际 ${acked.status} ${acked.text.slice(0, 300)}）`)
    // 占位确认进 consent（可审计）但**不进 hash**：同数据估算两次 hash 一致这点在 E2d 已守，
    // 这里补一条：授权对象里能看到这个确认位。
    const ackedRun = await api('GET', `/api/one-click-book/runs/${acked.json.run.run_id}`)
    assertEqual(ackedRun.json.run.consent.accepted_placeholder_chapters, true, '占位确认必须写进 consent')
    await api('POST', `/api/one-click-book/runs/${acked.json.run.run_id}/cancel`)
    return `有目标 → 201 且 run.plan 带 goal+plotline_id；无目标 → 409（3 章/示例章号）→ 勾选 → 201（consent 留痕）`
  })

  await step('H3b 已有作品：细纲/章节契约里的本章目标算数，确认后进 run.plan', async () => {
    const work = await api('POST', '/api/works', { title: '细纲有目标之书', description: '已有目标测试', default_chapter_words: 600 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status}`)
    const workId = work.json.id
    const chIds = []
    for (let i = 0; i < 2; i += 1) {
      const ch = await api('POST', '/api/chapters', { work_id: workId, title: `第${i + 1}章`, content: '', position: i })
      assertEqual(ch.status, 201, `建章 HTTP ${ch.status}`)
      chIds.push(ch.json.id)
    }
    // 第 1 章在细纲里写了「人物目标」——属于已有作品自己的本章目标
    const saved = await api('PUT', `/api/chapters/${chIds[0]}`, { detail_json: JSON.stringify({ goal: '在旧站台找回丢失的车票' }) })
    assertEqual(saved.status, 200, `写细纲 HTTP ${saved.status}`)
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configId })
    const wid = wiz.json.wizard.wizard_id
    await api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'automation', data: { ...PLAN_STEPS_BASE, api_call_limit: 20 } })
    const pre = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`)
    assertEqual(pre.status, 200, '预检')
    await api('POST', `/api/one-click-book/wizard/${wid}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status}`)
    assertEqual(est.json.placeholder_chapters.missing, 1, '细纲有目标的第 1 章不能再被算成缺目标')
    const noAck = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true })
    assertEqual(noAck.status, 409, '第 2 章缺目标仍未确认 → 409')
    assertEqual(noAck.json.code, 'PLACEHOLDER_CHAPTERS_NOT_ACKED', '错误码')
    assertEqual(noAck.json.detail.missing_count, 1, '缺目标只算第 2 章')
    const ok = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true })
    assertEqual(ok.status, 201, `确认 HTTP ${ok.status} ${ok.text.slice(0, 200)}`)
    const detail = await api('GET', `/api/one-click-book/runs/${ok.json.run.run_id}`)
    const row1 = detail.json.run.plan.chapters.find((c) => Number(c.index) === 1) || {}
    assertEqual(String(row1.goal || ''), '在旧站台找回丢失的车票', '细纲目标必须进 run.plan')
    await api('POST', `/api/one-click-book/runs/${ok.json.run.run_id}/cancel`)
    return '细纲目标算数（2 章缺 1）→ 未确认 409 → 确认后 run.plan 带 goal'
  })

  const FROZEN_OUTLINE_SHA = 'b59bf34bf90a91b636e5f0e77426f2833d451b701a03bed5ddb3bbd1aa5b1799'
  await step('H5 大纲层逐字节冻结基线：不传 chapterPlan 时输出与 HEAD 版本完全相同（sha256）', async () => {
    // 这个常量由 `git worktree add <tmp> HEAD` 拉出旧版本、用**旧 server.js** 跑同一夹具后取出
    // outline 层文本再 sha256 得到（见 .git/scratch/derive-outline-baseline.mjs）——不是拿当前实现自证。
    const work = await api('POST', '/api/works', { title: '冻结基线之书', description: '大纲层逐字节基线', default_chapter_words: 600, total_chapters: 3 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status}`)
    const workId = work.json.id
    const volume = await api('POST', '/api/volumes', { work_id: workId, title: '第一卷', summary: '入行', position: 0 })
    assertEqual(volume.status, 201, `建卷 HTTP ${volume.status}`)
    const main = await api('POST', '/api/plotlines', { work_id: workId, title: '主线', kind: 'main', summary: '主线的独特摘要词', position: 0 })
    assertEqual(main.status, 201, `建主线 HTTP ${main.status}`)
    const sub = await api('POST', '/api/plotlines', { work_id: workId, title: '支线A', kind: 'sub', summary: '支线A的独特摘要词', position: 1 })
    assertEqual(sub.status, 201, `建支线 HTTP ${sub.status}`)
    const chapterIds = []
    for (let i = 0; i < 3; i += 1) {
      // position 必须显式给（0/1/2）：章节行里的「第 N 节」由 position+1 拼出，
      // 不传就全落 0 → 三行都变成「第1节」，冻结基线当然对不上。
      const ch = await api('POST', '/api/chapters', { work_id: workId, title: `第${i + 1}章`, content: '', summary: `第${i + 1}章摘要`, position: i })
      assertEqual(ch.status, 201, `建章 HTTP ${ch.status}`)
      chapterIds.push(ch.json.id)
    }
    const ctx = await api('GET', `/api/novel/context?work_id=${workId}&chapter_id=${chapterIds[1]}&mode=full`)
    assertEqual(ctx.status, 200, `上下文 HTTP ${ctx.status} ${ctx.text.slice(0, 200)}`)
    const assembled = String(ctx.json.assembled || '')
    const manifest = Array.isArray(ctx.json.context_manifest) ? ctx.json.context_manifest : []
    // 按装入顺序 + renderedLength 切层：assemble() 用 '\n\n' 拼接各层，所以每层偏移 +2。
    const layerText = (id) => {
      let offset = 0
      for (const m of manifest) {
        const len = Number(m.renderedLength) || 0
        if (m.id === id) return assembled.slice(offset, offset + len)
        offset += len + 2
      }
      return ''
    }
    const outline = layerText('outline')
    assert(outline.includes('【卷/剧情线/章节进度（大纲）】'), '必须切到大纲层（层名不符说明 manifest 口径变了）')
    assertEqual(outline.includes('（其余 '), false, '旧路径不得出现收窄层的「其余 N 章」句')
    const got = crypto.createHash('sha256').update(outline, 'utf8').digest('hex')
    assertEqual(got, FROZEN_OUTLINE_SHA, '大纲层输出必须与 HEAD 版本逐字节相同（只信 sha256）')
    return `outline sha256=${got.slice(0, 12)}… 与 HEAD 一致`
  })

  await step('H6 补缺口径按章：大作品只补少数章不被整本块数 400；无事可做 200+0 块；单会话 24 次后 429', async () => {
    planCallMode = 'none'
    // ① 300 章作品只缺最后 12 章：待补 1 块，必须 200（旧实现按整本 25 块判会 400）
    const wiz = await makePlanWizard({ totalChapters: 300, title: '大作品之书', lines: [{ title: '主线', kind: 'main' }] })
    const many = Array.from({ length: 300 }, (_, i) => {
      const index = i + 1
      const filled = index <= 288
      return {
        index, title: `第${index}章`,
        goal: filled ? `作者目标${index}` : '',
        must_include: filled ? `要点${index}` : '',
        hook: filled ? `钩子${index}` : '',
        target_words: 600, source: 'author',
      }
    })
    const saved = await api('POST', `/api/one-click-book/wizard/${wiz}/step`, { step: 'plot', data: { lines: [{ title: '主线', kind: 'main' }], chapters: many } })
    assertEqual(saved.status, 200, `保存 300 章计划 HTTP ${saved.status} ${saved.text.slice(0, 200)}`)
    const logStart = providerLog.length
    const partial = await api('POST', `/api/one-click-book/wizard/${wiz}/plan-chapters`, { force: false })
    assertEqual(partial.status, 200, `只缺 12 章必须 200（旧实现会 400 PLAN_TOO_MANY_CALLS）：${partial.status} ${partial.text.slice(0, 200)}`)
    assertEqual(partial.json.calls, 1, '12 章 = 1 块')
    assertEqual((partial.json.missing || []).length, 0, '补齐后无缺口')
    assertEqual(providerLog.length - logStart, 1, '只发 1 个请求')
    // ② 补完之后再点：无事可做 → 200 + 0 块（不是 400，也不发起调用）
    const noop = await api('POST', `/api/one-click-book/wizard/${wiz}/plan-chapters`, { force: false })
    assertEqual(noop.status, 200, `无事可做必须 200（实际 ${noop.status} ${noop.text.slice(0, 200)}）`)
    assertEqual(noop.json.calls, 0, '无事可做不得发起调用')
    assertEqual(noop.json.blocks, 0, '无事可做应回报 0 块')
    // ③ 单会话累计上限：force=true 反复重写（每次最多 24 章 = 2 块），累计 24 次后必须 429
    let totalCalls = 1
    let last = null
    let rounds = 0
    for (;;) {
      rounds += 1
      if (rounds > 20) throw new Error('连续 20 轮都没打到 429：单会话上限没生效')
      last = await api('POST', `/api/one-click-book/wizard/${wiz}/plan-chapters`, { force: true, max_chapters: 24 })
      if (last.status === 429) break
      assertEqual(last.status, 200, `第 ${rounds} 轮应 200（实际 ${last.status} ${last.text.slice(0, 200)}）`)
      // 末尾那轮可能只剩 1 次额度（24 - 已用 = 1），所以只要求 1–2 次，不做"每轮必须 2 次"的死断言。
      assert(last.json.calls >= 1 && last.json.calls <= 2, `每轮最多 24 章 = 2 块（实际 ${last.json.calls}）`)
      totalCalls += last.json.calls
    }
    assertEqual(last.status, 429, '累计 24 次后必须 429')
    assertEqual(last.json.code, 'PLAN_CHAPTER_LIMIT_REACHED', `错误码 ${last.json.code}`)
    assertEqual(last.json.detail && last.json.detail.used, 24, `detail.used 必须是 24（实际 ${last.json.detail && last.json.detail.used}）`)
    assertEqual(totalCalls, 24, `累计调用必须正好 24 次才 429（实际 ${totalCalls}）`)
    assert(rounds >= 2, '必须真打到上限才 429')
    return `只缺 12 章 → 200/1 次；无事可做 → 200/0 块；累计 ${totalCalls} 次后 429`
  })

  await step('H4 大纲层按章收窄：只给本章所属剧情线摘要 + ±1 章；不传计划时仍走旧渲染', async () => {
    const done = await waitRun(planRunId, 120000)
    assertEqual(done.run.status, 'EXPORT_READY', `计划之书的 run 应完成（实际 ${done.run.status} ${done.run.failure_code || ''}）`)
    const blueprintCalls = providerLog.filter((x) => String(x.user || '').includes('结构编辑'))
    assert(blueprintCalls.length >= 1, 'fake provider 必须收到蓝图请求')
    // 只看**本次作品**的蓝图请求：providerLog 累积了前面所有步骤的调用。
    const scopedCalls = blueprintCalls.filter((x) => String(x.user || '').includes('计划之书'))
    assert(scopedCalls.length >= 1, '必须收到「计划之书」的蓝图请求')
    const scoped = scopedCalls[0].user
    // ① 有 goal：本章边界真的进了提示词
    assert(scoped.includes('【本章边界（必须遵守）】'), '有 goal 的蓝图提示词必须含本章边界段')
    // ② 收窄：当前线（支线A）给完整摘要，其它线只剩标题
    assert(scoped.includes('支线A的独特摘要词'), '本章所属剧情线必须给出摘要')
    assert(scoped.includes('【主线】主线'), '其它剧情线只给标题')
    assert(!scoped.includes('主线的独特摘要词'), '其它剧情线的摘要不得进入收窄后的大纲层')
    // ③ ±1 章 + 其余计数（用 plan goal 的章号口径断言，不依赖"第 N 节"的序号口径）
    assert(scoped.includes('（其余 ') && scoped.includes('仅用于避免矛盾'), '必须给出「其余 N 章仅用于避免矛盾」')
    assert(scoped.includes('第1章目标'), '必须列出本章（带 plan goal）')
    assert(scoped.includes('第2章目标'), '必须列出下一章（带 plan goal）')
    assert(!scoped.includes('第3章目标') && !scoped.includes('第4章目标'), `±1 章之外的章不得进入收窄层（3=${scoped.includes('第3章目标')} 4=${scoped.includes('第4章目标')}）`)
    // ④ 对照：同一作品走 /api/novel/context（不传 chapterPlan）必须仍是旧渲染
    const workId = done.run.work_id
    const chapters = await api('GET', `/api/chapters?work_id=${workId}`)
    const firstChapter = (chapters.json || [])[0]
    assert(firstChapter && firstChapter.id, '作品必须有章节')
    const ctx = await api('GET', `/api/novel/context?work_id=${workId}&chapter_id=${firstChapter.id}&mode=full`)
    assertEqual(ctx.status, 200, `旧路径上下文 HTTP ${ctx.status} ${ctx.text.slice(0, 200)}`)
    const asm = String(ctx.json.assembled || '')
    assert(asm.includes('主线的独特摘要词'), '不传计划时必须保留旧渲染（所有剧情线都给摘要）')
    // 收窄层独有的句子是「（其余 N 章仅用于避免矛盾」；旧层本来就有「仅用于避免矛盾，不得提前写入正文」
    // 这句（未来章说明），所以判别标记必须带上「其余 N 章」这一半，否则断言恒真。
    assert(!asm.includes('（其余 '), '旧路径不得出现收窄层的「其余 N 章」说明句')
    return `收窄：支线A 摘要 + 主线仅标题 + ±1 章 + 其余计数；旧路径仍给全部摘要`
  })

  await step('E15 导出 hash 被篡改后拒绝导出', async () => {
    // 直接改正式库正文，模拟"提交后又被改"→ 导出必须拒绝。
    const preview = await api('GET', `/api/one-click-book/runs/${existingRunId}/preview`)
    const chapterId = preview.json.chapters[0].chapter_id
    const put = await api('PUT', `/api/chapters/${chapterId}`, { content: '<p>被篡改的正文</p>' })
    assertEqual(put.status, 200, `篡改 HTTP ${put.status}`)
    const r = await api('POST', `/api/one-click-book/runs/${existingRunId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 409, `篡改后必须 409，实际 ${r.status}`)
    assertEqual(r.json.code, 'EXPORT_HASH_MISMATCH', '错误码')
    return '409 EXPORT_HASH_MISMATCH'
  })

  // ── 4. T5：自动修复/提案纠正接线（估算 / 提案不截断 / 纠正 / 预览 / 自动修复记录 / 重试）──
  function withDb(fn) {
    const testDb = new DatabaseSync(path.join(DATA_DIR, 'novel.db'))
    try { return fn(testDb) } finally { testDb.close() }
  }
  function countEventProposals(workId) {
    return withDb((testDb) => Number(testDb.prepare('SELECT COUNT(*) AS n FROM story_event_proposals WHERE work_id = ?').get(workId)?.n) || 0)
  }
  async function estimateProposalRun({ title, proposeEvents }) {
    const work = await api('POST', '/api/works', { title, description: '估算口径测试', default_chapter_words: 600 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status} ${work.text.slice(0, 200)}`)
    const workId = work.json.id
    const ch = await api('POST', '/api/chapters', { work_id: workId, title: '第1章', content: '', position: 0, target_words: 600 })
    assertEqual(ch.status, 201, `建章 HTTP ${ch.status}`)
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configId })
    assertEqual(wiz.status, 201, `建向导 HTTP ${wiz.status}`)
    const wid = wiz.json.wizard.wizard_id
    const save = await api('POST', `/api/one-click-book/wizard/${wid}/step`, {
      step: 'automation',
      data: {
        generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
        auto_propose_events: proposeEvents, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
        auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true,
        enter_export_ready: true, budget_cny: 2, api_call_limit: 60, words_hint: 600,
      },
    })
    assertEqual(save.status, 200, `保存自动化 HTTP ${save.status} ${save.text.slice(0, 200)}`)
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.text.slice(0, 300)}`)
    return { workId, wid, estimate: est.json.estimate, chapters: est.json.chapters }
  }
  async function makeProposalRun({ title, mode, automation = {} }) {
    proposalMode = mode
    if (mode === 'canon_retry' || mode === 'canon_retry_same') canonRetryExtraction = 0
    const work = await api('POST', '/api/works', { title, description: `提案纠正测试 ${mode}`, default_chapter_words: 600 })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status} ${work.text.slice(0, 200)}`)
    const workId = work.json.id
    const ch = await api('POST', '/api/chapters', { work_id: workId, title: '第1章', content: '', position: 0, target_words: 600 })
    assertEqual(ch.status, 201, `建章 HTTP ${ch.status} ${ch.text.slice(0, 200)}`)
    const chapterId = ch.json.id
    const saved = await api('PUT', `/api/chapters/${chapterId}`, { detail_json: JSON.stringify({ goal: '查清旧站台登记簿上的新名字' }) })
    assertEqual(saved.status, 200, `写细纲 HTTP ${saved.status}`)
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configId })
    assertEqual(wiz.status, 201, `建向导 HTTP ${wiz.status} ${wiz.text.slice(0, 200)}`)
    const wid = wiz.json.wizard.wizard_id
    const auto = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 1, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, budget_cny: 2, api_call_limit: 80, words_hint: 600,
      ...automation,
    }
    const stepSave = await api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'automation', data: auto })
    assertEqual(stepSave.status, 200, `保存自动化 HTTP ${stepSave.status} ${stepSave.text.slice(0, 200)}`)
    const pre = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`)
    assertEqual(pre.status, 200, `预检 HTTP ${pre.status}`)
    await api('POST', `/api/one-click-book/wizard/${wid}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.text.slice(0, 200)}`)
    const ok = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, {
      confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true,
    })
    assertEqual(ok.status, 201, `确认 HTTP ${ok.status} ${ok.text.slice(0, 300)}`)
    const runId = ok.json.run.run_id
    const detail = await waitRun(runId)
    return { runId, workId, chapterId, wid, detail }
  }

  await step('T5-E1 估算：propose 开启时 max 调用数每章 +1（提案纠正）、max 费用加一次提案形态、uncertainty 说明 DSH 费用未知', async () => {
    const on = await estimateProposalRun({ title: '估算开启提案', proposeEvents: true })
    const off = await estimateProposalRun({ title: '估算关闭提案', proposeEvents: false })
    assertEqual(on.chapters, 1, 'propose 开启：1 个可运行章')
    assertEqual(off.chapters, 1, 'propose 关闭：1 个可运行章')
    assertEqual(off.estimate.calls.max, 4, `propose 关闭 max 调用数应为 4（实际 ${off.estimate.calls.max}）`)
    assertEqual(on.estimate.calls.max, 6, `propose 开启 max 调用数应为 6（旧口径 5 + 纠错 1；实际 ${on.estimate.calls.max}）`)
    assertEqual(Number(on.estimate.calls.p50) - Number(off.estimate.calls.p50), 1, 'P50 只多提案抽取 1 次（纠正只在 MAX 预留）')
    const oracle = (automation) => estimateRun({
      chapters: 1, wordsPerChapter: 600, model: 'deepseek-flash', priceTable: builtinReferenceTable(), automation,
    })
    const baseAuto = { auto_propose_memory: false, review_enabled: false }
    const oracleOn = oracle({ ...baseAuto, auto_propose_events: true, auto_repair: true, max_repairs_per_chapter: 2 })
    const oracleOff = oracle({ ...baseAuto, auto_propose_events: false, auto_repair: true, max_repairs_per_chapter: 2 })
    assertEqual(on.estimate.calls.max, oracleOn.calls.max, 'HTTP 估算与纯估算 calls.max 一致（propose 开）')
    assertEqual(off.estimate.calls.max, oracleOff.calls.max, 'HTTP 估算与纯估算 calls.max 一致（propose 关）')
    assertEqual(Number(on.estimate.cost_micros.max), Number(oracleOn.cost_micros.max), 'HTTP 估算与纯估算 cost_micros.max 一致（propose 开）')
    assertEqual(Number(off.estimate.cost_micros.max), Number(oracleOff.cost_micros.max), 'HTTP 估算与纯估算 cost_micros.max 一致（propose 关）')
    // 无修复时 MAX − P50 正好是一次提案形态费用（P50 只有抽取、MAX 是抽取 + 纠正）。
    // P3-07：纠正预留以 auto_repair=true 为前提（即使 max_repairs_per_chapter=0 只预留纠正、不预留正文修复）。
    const noRepairOn = oracle({ ...baseAuto, auto_propose_events: true, auto_repair: true, max_repairs_per_chapter: 0 })
    const proposalShape = Number(noRepairOn.cost_micros.max) - Number(noRepairOn.cost_micros.p50)
    assert(proposalShape > 0, `MAX−P50 必须等于一次提案形态费用（实际 ${proposalShape}）`)
    // auto_repair=false 时引擎不发起纠正调用：估算不得多算这一次调用/费用。
    const noAutoRepairOn = oracle({ ...baseAuto, auto_propose_events: true, auto_repair: false })
    assertEqual(noAutoRepairOn.calls.max, 3, `auto_repair=false 时 propose 开启 max 调用数应为 3（蓝图+正文+抽取，无纠正；实际 ${noAutoRepairOn.calls.max}）`)
    assertEqual(String(noAutoRepairOn.cost_micros.max), String(noAutoRepairOn.cost_micros.p50), 'auto_repair=false 时 MAX 与 P50 费用应相同（无修复/无纠正预留）')
    const baseNoRepair = oracle({ ...baseAuto, auto_propose_events: false, auto_repair: false })
    const repairPairShape = Number(oracleOff.cost_micros.max) - Number(baseNoRepair.cost_micros.max)
    assert(repairPairShape > 0, `修复预算本身也必须计入 MAX（实际 ${repairPairShape}）`)
    assertEqual(
      Number(oracleOn.cost_micros.max),
      Number(baseNoRepair.cost_micros.max) + proposalShape * 2 + repairPairShape,
      'MAX 费用 = 蓝图+正文 + 2 次提案形态（抽取+纠正）+ 2 次修复',
    )
    assert(Array.isArray(on.estimate.uncertainty) && on.estimate.uncertainty.some((s) => s.includes('自动修复/提案纠正可能调用本地 DSH 子进程，usage 不可得、实际费用未知')), 'uncertainty 必须含 DSH 子进程费用未知说明')
    assert(off.estimate.uncertainty.some((s) => s.includes('自动修复/提案纠正可能调用本地 DSH 子进程，usage 不可得、实际费用未知')), 'propose 关闭也必须提示自动修复可能调用 DSH')
    return `max 调用数 ${off.estimate.calls.max}→${on.estimate.calls.max}；提案形态 ${proposalShape} 微元 ×2 已计入 MAX；uncertainty 已含 DSH 费用未知`
  })

  await step('T5-P1 10 条状态提案全部落库不截断（提示词 0–10、refs=10、宿主不再 slice 8、preview auto_fix 默认对象）', async () => {
    const run = await makeProposalRun({ title: '十条提案之书', mode: 'ten' })
    assertEqual(run.detail.run.status, 'EXPORT_READY', `十条提案应正常完成（实际 ${run.detail.run.status} / ${run.detail.run.failure_code || ''} / ${run.detail.run.failure_message || ''}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assert(stateStep, '必须有 STATE_PROPOSALS 步骤')
    assertEqual(stateStep.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
    assertEqual(Number(stateStep.detail?.proposals), 10, `proposals 必须计 10 条（实际 ${stateStep.detail?.proposals}）`)
    assertEqual(Array.isArray(stateStep.detail?.refs) ? stateStep.detail.refs.length : -1, 10, 'refs 必须 10 条（与事件一一对应）')
    assertEqual(Number(stateStep.detail?.events_count), 10, 'events_count 必须 10')
    assertEqual(Number(stateStep.detail?.max_events), 10, '目标 600 字 → max_events 必须 10')
    assertEqual(Number(stateStep.detail?.corrections) || 0, 0, '未超限不应触发纠正')
    const stored = withDb((testDb) => testDb.prepare('SELECT summary FROM story_event_proposals WHERE work_id = ? ORDER BY id ASC').all(run.workId).map((r) => String(r.summary)))
    assertEqual(stored.length, 10, `故事事件提案必须落库 10 条（实际 ${stored.length}）`)
    assert(stored.some((s) => s.includes('第 10 条')), '第 10 条提案必须落库（不得被 slice(0,8) 静默丢弃）')
    const promptHit = providerLog.some((x) => String(x.user || '').includes('十条提案之书') && String(x.user || '').includes('事件 0–10 条'))
    assert(promptHit, '状态提案提示词必须写明 0–10 条额度')
    const preview = await api('GET', `/api/one-click-book/runs/${run.runId}/preview`)
    assertEqual(preview.status, 200, '预览 HTTP')
    const ch = preview.json.chapters.find((c) => c.chapter_id === run.chapterId)
    assert(ch && ch.status === 'COMMITTED', '章节必须 COMMITTED')
    assert(ch.auto_fix && typeof ch.auto_fix === 'object' && !Array.isArray(ch.auto_fix), `preview.auto_fix 必须是对象（实际 ${JSON.stringify(ch.auto_fix)}）`)
    assertEqual(Number(ch.auto_fix.attempts) || 0, 0, '未修复章节 auto_fix.attempts = 0')
    assert(Array.isArray(ch.auto_fix.resolved_codes) && Array.isArray(ch.auto_fix.remaining_codes) && Array.isArray(ch.auto_fix.exception_codes), 'auto_fix 必须带 resolved/remaining/exception 数组')
    assertEqual(ch.quality_exception, '', '未带风格例外：quality_exception 必须是空串')
    assert(Array.isArray(ch.style_exception_codes) && ch.style_exception_codes.length === 0, '未带风格例外：style_exception_codes 必须是空数组')
    const detail = await api('GET', `/api/one-click-book/runs/${run.runId}`)
    assert(Array.isArray(detail.json.auto_fix_log), 'runDetail 必须带 auto_fix_log 数组')
    // 2026-12-18 实测死锁：EXPORT_READY 不是终态（active_work_id 仍占着作品，新运行会被 WORK_RUN_ACTIVE 拒绝），
    // 但旧 can.cancel 为 false → 已提交章节被删后导出 409 NO_COMMITTED_CHAPTERS，运行既导出不了也取消不了。
    // 现在 EXPORT_READY 必须可取消，取消后回到终态释放作品锁，作者才能重新发起。
    assertEqual(run.detail.can?.cancel, true, 'EXPORT_READY 运行必须可取消（can.cancel=true）')
    const cancelled = await api('POST', `/api/one-click-book/runs/${run.runId}/cancel`)
    assertEqual(cancelled.status, 200, `取消 EXPORT_READY HTTP ${cancelled.status} ${cancelled.text.slice(0, 200)}`)
    assertEqual(cancelled.json.run?.status, 'CANCELLED', '取消后状态必须 CANCELLED（终态释放 active_work_id）')
    return '10 条全部落库；prompt 0–10；preview.auto_fix 默认对象；auto_fix_log 为数组；EXPORT_READY 可取消并释放作品'
  })

  await step('T5-P2 11 条事件 → 一轮纠正（DSH 开关关闭时不发起尝试，直接走模型）covers 校验通过后落库 10 条', async () => {
    const run = await makeProposalRun({ title: '纠正成功之书', mode: 'eleven_ok' })
    assertEqual(run.detail.run.status, 'EXPORT_READY', `纠正成功后应完成（实际 ${run.detail.run.status} / ${run.detail.run.failure_code || ''} / ${run.detail.run.failure_message || ''}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
    const d = stateStep.detail || {}
    assertEqual(Number(d.corrections), 1, '纠正次数必须为 1')
    assertEqual(Number(d.before_events), 11, 'before_events 必须 11（首次输出条数）')
    assertEqual(Number(d.after_events), 10, 'after_events 必须 10（合并后条数）')
    assertEqual(Number(d.proposals), 10, 'proposals 必须 10')
    assertEqual(Number(d.events_count), 10, 'events_count 必须 10')
    assertEqual(d.proposal_correction_used, true, 'proposal_correction_used 必须 true')
    assert(Number(d.proposal_correction_calls) >= 1, 'proposal_correction_calls >= 1')
    const decisions = run.detail.decisions.map((x) => x.decision)
    assert(decisions.includes('STATE_PROPOSAL_CORRECTION_RETRY'), '必须有 STATE_PROPOSAL_CORRECTION_RETRY 决策')
    // CR-18：NOVELSTUDIO_OCB_DSH_REPAIR=0 时宿主不注入 callDshRepair → 引擎不发起 DSH 尝试，
    // 不写 DSH 失败 usage、不记 DSH_REPAIR_REQUESTED/FAILED；直接走一次模型纠正。
    assert(!decisions.includes('DSH_REPAIR_REQUESTED'), 'DSH 开关关闭时不得发起 DSH 尝试（不记 DSH_REPAIR_REQUESTED）')
    assert(!decisions.includes('DSH_REPAIR_FAILED'), 'DSH 开关关闭时不得记 DSH_REPAIR_FAILED（未发起调用）')
    assert(!decisions.includes('DSH_REPAIR_APPLIED'), 'DSH 开关关闭时不得记 DSH_REPAIR_APPLIED')
    assertEqual(Number(d.dsh_repair_attempts) || 0, 0, 'DSH 开关关闭时 dsh_repair_attempts 必须为 0')
    const dshUsageRows = withDb((testDb) => testDb.prepare("SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ? AND stage = 'DSH_REPAIR'").get(run.runId)?.n || 0)
    assertEqual(dshUsageRows, 0, 'DSH 开关关闭时不得写入 DSH_REPAIR 失败 usage 行（不白耗额度/预算预占）')
    const correctionPromptHit = providerLog.some((x) => String(x.user || '').includes('纠正成功之书') && String(x.user || '').includes('covers'))
    assert(correctionPromptHit, '纠正提示词必须交给模型（带 covers 要求）')
    const stored = withDb((testDb) => testDb.prepare('SELECT summary FROM story_event_proposals WHERE work_id = ? ORDER BY id ASC').all(run.workId).map((r) => String(r.summary)))
    assertEqual(stored.length, 10, '合并后的 10 条提案必须落库')
    assert(stored.some((s) => s.includes('合并后的状态事实')), '合并事件必须落库')
    const log = run.detail.auto_fix_log || []
    const corr = log.find((x) => x.decision === 'STATE_PROPOSAL_CORRECTION_RETRY' && x.chapter_id === run.chapterId)
    assert(corr, 'auto_fix_log 必须包含该章的 STATE_PROPOSAL_CORRECTION_RETRY')
    assert(typeof corr.reason === 'string' && corr.reason.length > 0, 'auto_fix_log 条目必须带 reason')
    assert(typeof corr.created_at === 'string' && corr.created_at.length >= 10, 'auto_fix_log 条目必须带 created_at')
    const logText = JSON.stringify(log)
    assert(!logText.includes('林川把车票压在掌心'), 'auto_fix_log 不得包含正文')
    assert(!logText.includes('sk-test-secret'), 'auto_fix_log 不得包含密钥')
    return '11→10 条合并落库；corrections=1；DSH 开关关闭时零 DSH 尝试/usage，直接模型纠正；auto_fix_log 含纠正记录'
  })

  await step('T5-P3 summary 超 500 字 → 宿主/引擎抛 STATE_PROPOSAL_TOO_LARGE → 纠正为短摘要后落库', async () => {
    const run = await makeProposalRun({ title: '摘要超长之书', mode: 'summary_long' })
    assertEqual(run.detail.run.status, 'EXPORT_READY', `摘要纠正后应完成（实际 ${run.detail.run.status} / ${run.detail.run.failure_code || ''} / ${run.detail.run.failure_message || ''}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
    const d = stateStep.detail || {}
    assertEqual(Number(d.corrections), 1, 'summary 超长必须触发 1 次纠正')
    assertEqual(d.proposal_correction_used, true, 'proposal_correction_used 必须 true')
    assertEqual(Number(d.before_events), 1, 'before_events 必须 1')
    assertEqual(Number(d.after_events), 1, 'after_events 必须 1')
    const stored = withDb((testDb) => testDb.prepare('SELECT summary FROM story_event_proposals WHERE work_id = ?').all(run.workId).map((r) => String(r.summary)))
    assertEqual(stored.length, 1, '纠正后的 1 条提案必须落库')
    assert(stored[0].includes('被纠正后的简短摘要'), `落库的必须是纠正后的摘要（实际 ${stored[0].slice(0, 40)}）`)
    assert(stored[0].length <= 500, '落库 summary 必须 ≤ 500 字（不静默裁剪）')
    return 'summary 501 → 纠正后落库；corrections=1'
  })

  await step('T5-P4 note 超 300 字 → 宿主/引擎抛 STATE_PROPOSAL_TOO_LARGE → 纠正为短备注后落库', async () => {
    const run = await makeProposalRun({ title: '备注超长之书', mode: 'note_long' })
    assertEqual(run.detail.run.status, 'EXPORT_READY', `备注纠正后应完成（实际 ${run.detail.run.status} / ${run.detail.run.failure_code || ''} / ${run.detail.run.failure_message || ''}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
    const d = stateStep.detail || {}
    assertEqual(Number(d.corrections), 1, 'note 超长必须触发 1 次纠正')
    assertEqual(d.proposal_correction_used, true, 'proposal_correction_used 必须 true')
    const rows = withDb((testDb) => testDb.prepare('SELECT summary, payload FROM story_event_proposals WHERE work_id = ?').all(run.workId))
    assertEqual(rows.length, 1, '纠正后的 1 条提案必须落库')
    const payload = JSON.parse(String(rows[0].payload || '{}'))
    assertEqual(payload.note, '被纠正后的短备注', `落库 note 必须来自纠正后的短备注（实际 ${String(payload.note).slice(0, 20)}）`)
    return 'note 301 → 纠正后落库；payload.note 为短备注'
  })

  let stuckRun = null
  await step('T5-P5 纠正后仍超限 → BLOCKED（message 含「首次 11 条，上限 10，纠正 1 次后仍超限」），绝不裁剪', async () => {
    const run = await makeProposalRun({ title: '纠正仍超限之书', mode: 'eleven_stuck' })
    stuckRun = run
    assertEqual(run.detail.run.status, 'BLOCKED', `纠正仍超限必须 BLOCKED（实际 ${run.detail.run.status}）`)
    assertEqual(run.detail.run.failure_code, 'STATE_PROPOSAL_TOO_LARGE', `失败码 ${run.detail.run.failure_code}`)
    assert(String(run.detail.run.failure_message || '').includes('首次 11 条，上限 10，纠正 1 次后仍超限'), `失败文案必须写明首次/上限/纠正后仍超限（实际 ${run.detail.run.failure_message}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'FAILED', 'STATE_PROPOSALS 必须是 FAILED 步骤（失败可见）')
    const d = stateStep.detail || {}
    assertEqual(d.error_code, 'STATE_PROPOSAL_TOO_LARGE', 'step detail.error_code')
    assertEqual(Number(d.max_events), 10, 'step detail.max_events 必须 10')
    assertEqual(Number(d.before_events), 11, 'step detail.before_events 必须 11')
    assertEqual(Number(d.events_count), 11, 'step detail.events_count（首次条数）必须 11')
    assertEqual(Number(d.corrections), 1, 'step detail.corrections 必须 1')
    assertEqual(countEventProposals(run.workId), 0, '任何一条提案都不得落库（不裁剪、不部分写入）')
    const preview = await api('GET', `/api/one-click-book/runs/${run.runId}/preview`)
    const ch = preview.json.chapters.find((c) => c.chapter_id === run.chapterId)
    assertEqual(ch.status, 'DRAFT_ONLY', '未提交章必须是 DRAFT_ONLY')
    assertEqual(ch.auto_fix, null, '非提交章节 auto_fix 必须是 null')
    assertEqual(ch.quality_exception, '', '非提交章节 quality_exception 必须是空串')
    assert(Array.isArray(ch.style_exception_codes) && ch.style_exception_codes.length === 0, '非提交章节 style_exception_codes 必须是空数组')
    return 'BLOCKED STATE_PROPOSAL_TOO_LARGE；step FAILED；落库 0 条；preview 默认值正确'
  })

  await step('T5-P6 作者重试：事件文案更新、PROSE_GENERATION/STATE_PROPOSALS 修复与纠正计数重置', async () => {
    assert(stuckRun, '前置：T5-P5 的阻塞运行存在')
    const { runId, workId, chapterId } = stuckRun
    // 先注入非零计数，证明重试真的清零（而不是本来就为 0）。
    withDb((testDb) => {
      const row = testDb.prepare("SELECT detail_json FROM ocb_steps WHERE run_id = ? AND chapter_id = ? AND step = 'PROSE_GENERATION'").get(runId, chapterId)
      assert(row, '前置：PROSE_GENERATION 步骤必须存在')
      const detail = JSON.parse(row.detail_json || '{}')
      detail.repairs_used = 2
      detail.dsh_repair_attempts = 1
      detail.advisory_repair_used = true
      detail.dsh_attempted_fingerprints = ['fp-attempt-1']
      detail.dsh_applied_fingerprints = ['fp-applied-1']
      testDb.prepare("UPDATE ocb_steps SET detail_json = ? WHERE run_id = ? AND chapter_id = ? AND step = 'PROSE_GENERATION'").run(JSON.stringify(detail), runId, chapterId)
      const propRow = testDb.prepare("SELECT detail_json FROM ocb_steps WHERE run_id = ? AND chapter_id = ? AND step = 'STATE_PROPOSALS'").get(runId, chapterId)
      assert(propRow, '前置：STATE_PROPOSALS 步骤必须存在')
      const propDetail = JSON.parse(propRow.detail_json || '{}')
      propDetail.proposal_correction_used = true
      propDetail.proposal_correction_calls = 9
      propDetail.dsh_repair_attempts = 7
      testDb.prepare("UPDATE ocb_steps SET detail_json = ? WHERE run_id = ? AND chapter_id = ? AND step = 'STATE_PROPOSALS'").run(JSON.stringify(propDetail), runId, chapterId)
    })
    const retry = await api('POST', `/api/one-click-book/runs/${runId}/retry`)
    assertEqual(retry.status, 200, `重试 HTTP ${retry.status} ${retry.text.slice(0, 300)}`)
    assertEqual(retry.json.repair_budget_reset, true, '响应 repair_budget_reset 必须为 true')
    const after = await waitRun(runId)
    assertEqual(after.run.status, 'BLOCKED', '同一模型输出下重试仍应 BLOCKED（证明重试真的重新调用了）')
    const retryEvent = after.events.filter((e) => e.type === 'retry').pop()
    assert(retryEvent, '必须有 retry 事件')
    assertEqual(retryEvent.payload?.message, '作者重试：已完成步骤不重跑；阻塞步骤重试会重新调用并可能计费', 'retry 事件文案')
    assertEqual(retryEvent.payload?.repair_budget_reset, true, 'retry 事件 payload.repair_budget_reset 必须为 true')
    assert(!JSON.stringify(retryEvent.payload || {}).includes('不会重复付费'), '旧文案必须消失')
    const proseStep = after.steps.find((s) => s.chapter_id === chapterId && s.step === 'PROSE_GENERATION')
    assertEqual(Number(proseStep.detail?.repairs_used), 0, 'repairs_used 必须重置为 0')
    assertEqual(Number(proseStep.detail?.dsh_repair_attempts), 0, 'dsh_repair_attempts 必须重置为 0')
    assertEqual(proseStep.detail?.advisory_repair_used, false, 'advisory_repair_used 必须重置为 false')
    assert(Array.isArray(proseStep.detail?.dsh_attempted_fingerprints) && proseStep.detail.dsh_attempted_fingerprints.length === 0, 'dsh_attempted_fingerprints 必须重置为 []')
    assert(Array.isArray(proseStep.detail?.dsh_applied_fingerprints) && proseStep.detail.dsh_applied_fingerprints.length === 0, 'dsh_applied_fingerprints 必须重置为 []')
    // STATE_PROPOSALS 被重新执行且再次做了纠正：若 proposal_correction_used 没被重置，引擎会跳过纠正（corrections=0）。
    const stateStep = after.steps.find((s) => s.chapter_id === chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'FAILED', '重试后 STATE_PROPOSALS 仍是 FAILED')
    assertEqual(stateStep?.detail?.proposal_correction_used, true, '重试后必须再次标记 proposal_correction_used=true')
    assertEqual(Number(stateStep?.detail?.corrections), 1, '重试后必须再次执行 1 轮纠正')
    // CR-18：本套件以 NOVELSTUDIO_OCB_DSH_REPAIR=0 启动，重试后不得产生 DSH 尝试计数（应从注入的 7 清零，而不是记 1）。
    assertEqual(Number(stateStep?.detail?.dsh_repair_attempts) || 0, 0, '重试后 dsh_repair_attempts 必须从注入值 7 清零为 0（DSH 关闭时未发起尝试）')
    const corrDecisions = after.decisions.filter((x) => x.decision === 'STATE_PROPOSAL_CORRECTION_RETRY' && Number(x.chapter_id) === chapterId).length
    assert(corrDecisions >= 2, `STATE_PROPOSAL_CORRECTION_RETRY 决策应至少出现 2 次（实际 ${corrDecisions}）`)
    assertEqual(countEventProposals(workId), 0, '重试仍超限：仍不得落库任何提案')
    return 'retry 文案已更新；PROSE 计数清零；STATE_PROPOSALS 再纠正 1 次（corrections=1 / dsh_repair_attempts=0，DSH 开关关闭）；落库 0 条'
  })

  await step('T5-P8 R5-05 确定性 append 拒绝（ENTITY_NOT_FOUND）：pending 提案被拒绝；重试重抽后不残留旧批/旧记忆', async () => {
    const run = await makeProposalRun({
      title: '提案失败重抽之书', mode: 'canon_retry',
      automation: { auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false },
    })
    assertEqual(run.detail.run.status, 'BLOCKED', `首次确定性拒绝应 BLOCKED（实际 ${run.detail.run.status}）`)
    assertEqual(run.detail.run.failure_code, 'ENTITY_NOT_FOUND', `失败码应保留 ENTITY_NOT_FOUND（实际 ${run.detail.run.failure_code}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.detail?.canon_append?.status, 'failed', '确定性拒绝标记 status=failed')
    assertEqual(stateStep?.detail?.canon_append?.proposal_cleanup?.ok, true, '失败明细记录清理成功')
    assertEqual(stateStep?.detail?.canon_append?.proposal_cleanup?.rejected, 2, '清理拒绝旧事件+旧记忆共 2 条')
    const rowsAfterFail = withDb((testDb) => ({
      events: testDb.prepare('SELECT id, summary, status FROM story_event_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
      memories: testDb.prepare('SELECT id, delta, status FROM story_memory_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
    }))
    assertEqual(rowsAfterFail.events.filter((r) => r.status === 'pending').length, 0, '失败后 old 事件提案不得停留 pending')
    assertEqual(rowsAfterFail.memories.filter((r) => r.status === 'pending').length, 0, '失败后 old 记忆提案不得停留 pending')
    assert(rowsAfterFail.events.some((r) => String(r.summary).includes('旧事件') && r.status === 'reject'), '旧事件行保留 status=reject 审计')
    assert(rowsAfterFail.memories.some((r) => String(r.delta).includes('旧记忆') && r.status === 'reject'), '旧记忆行保留 status=reject 审计')
    const retry = await api('POST', `/api/one-click-book/runs/${run.runId}/retry`)
    assertEqual(retry.status, 200, `重试 HTTP ${retry.status} ${retry.text.slice(0, 300)}`)
    const after = await waitRun(run.runId)
    assertEqual(after.run.status, 'EXPORT_READY', `重试重抽后应完成（实际 ${after.run.status}:${after.run.failure_code || ''}:${after.run.failure_message || ''}）`)
    const rowsAfterRetry = withDb((testDb) => ({
      events: testDb.prepare('SELECT id, summary, status FROM story_event_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
      memories: testDb.prepare('SELECT id, delta, status FROM story_memory_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
    }))
    const pendingEvents = rowsAfterRetry.events.filter((r) => r.status === 'pending')
    const pendingMemories = rowsAfterRetry.memories.filter((r) => r.status === 'pending')
    assertEqual(pendingEvents.length, 1, '重抽后只留 1 条新事件 pending')
    assert(String(pendingEvents[0].summary).includes('新事件'), 'pending 事件是重抽后的新事件')
    assertEqual(pendingMemories.length, 1, '重抽后只留 1 条新记忆 pending')
    assert(String(pendingMemories[0].delta).includes('新记忆'), 'pending 记忆是重抽后的新记忆（不是旧 pending 的 ref）')
    assertEqual(rowsAfterRetry.events.filter((r) => r.status === 'reject').length, 1, '旧事件只保留 reject 一档')
    assertEqual(rowsAfterRetry.memories.filter((r) => r.status === 'reject').length, 1, '旧记忆只保留 reject 一档')
    const decisions = after.decisions.map((d) => d.decision)
    assert(decisions.includes('PROPOSAL_PENDING_REJECTED'), '清理成功必须留 PROPOSAL_PENDING_REJECTED 决策')
    return '服务端 rejectPendingProposals 接线生效：失败即拒绝 2 条；重试只留新事件/新记忆'
  })

  await step('T5-P9 R5-05 同摘要重抽：被 reject 的旧事件不得被 dedup 复用；新 pending 行与步骤明细/refs 一致', async () => {
    const run = await makeProposalRun({
      title: '提案同摘要重抽之书', mode: 'canon_retry_same',
      automation: { auto_propose_events: true, auto_propose_memory: true, auto_commit_events: false, auto_commit_memory: false },
    })
    assertEqual(run.detail.run.status, 'BLOCKED', `首次确定性拒绝应 BLOCKED（实际 ${run.detail.run.status}）`)
    assertEqual(run.detail.run.failure_code, 'ENTITY_NOT_FOUND', '失败码 ENTITY_NOT_FOUND')
    const firstRows = withDb((testDb) => ({
      events: testDb.prepare('SELECT id, summary, status FROM story_event_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
      memories: testDb.prepare('SELECT id, delta, status FROM story_memory_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
    }))
    assertEqual(firstRows.events.length, 1, '首次只落 1 条事件（已 reject）')
    assertEqual(firstRows.events[0].status, 'reject', '首轮失败后旧事件应 reject')
    const oldEventId = Number(firstRows.events[0].id)
    const oldMemoryId = Number(firstRows.memories[0].id)
    const retry = await api('POST', `/api/one-click-book/runs/${run.runId}/retry`)
    assertEqual(retry.status, 200, `重试 HTTP ${retry.status} ${retry.text.slice(0, 300)}`)
    const after = await waitRun(run.runId)
    assertEqual(after.run.status, 'EXPORT_READY', `重试同摘要后应完成（实际 ${after.run.status}:${after.run.failure_code || ''}:${after.run.failure_message || ''}）`)
    const rows = withDb((testDb) => ({
      events: testDb.prepare('SELECT id, summary, status FROM story_event_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
      memories: testDb.prepare('SELECT id, delta, status FROM story_memory_proposals WHERE work_id = ? ORDER BY id').all(run.workId),
    }))
    const newEvent = rows.events.find((r) => r.status === 'pending')
    const newMemory = rows.memories.find((r) => r.status === 'pending')
    assert(newEvent, `重抽同摘要事件必须新建 pending 行（当前事件行 ${JSON.stringify(rows.events)}）`)
    assert(newMemory, `重抽同摘要记忆必须新建 pending 行（当前记忆行 ${JSON.stringify(rows.memories)}）`)
    assert(Number(newEvent.id) !== oldEventId, '新事件 id 不得复用已被 reject 的旧行 id')
    assert(Number(newMemory.id) !== oldMemoryId, '新记忆 id 不得复用已被 reject 的旧行 id')
    assertEqual(rows.events.filter((r) => r.status === 'pending').length, 1, '只留 1 条新事件 pending')
    assertEqual(rows.memories.filter((r) => r.status === 'pending').length, 1, '只留 1 条新记忆 pending')
    const stateStep = after.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    const refs = Array.isArray(stateStep?.detail?.refs) ? stateStep.detail.refs : []
    const pendingRefs = Array.isArray(stateStep?.detail?.pending) ? stateStep.detail.pending : []
    assert(refs.includes(`event:${newEvent.id}`) && refs.includes(`memory:${newMemory.id}`), `step refs 必须指向新 pending 行（实际 ${JSON.stringify(refs)}）`)
    assert(pendingRefs.includes(`event:${newEvent.id}`) && pendingRefs.includes(`memory:${newMemory.id}`), `step pending 必须指向新 pending 行（实际 ${JSON.stringify(pendingRefs)}）`)
    assert(!refs.includes(`event:${oldEventId}`) && !refs.includes(`memory:${oldMemoryId}`), 'step refs 不得指向被 reject 的旧行')
    assert(rows.events.filter((r) => r.status === 'reject').length === 1 && rows.memories.filter((r) => r.status === 'reject').length === 1, '旧行保留 reject 审计且仅 1 条')
    return '同摘要重抽不复用 reject 行：新 pending 行被创建，step refs/pending 指向新 id'
  })

  await step('T5-P7 顶层多余元数据字段（note）不再反复阻塞：剥离入账并留痕（step detail/决策/auto_fix_log），events/memory 原样落库', async () => {
    const run = await makeProposalRun({ title: '顶层备注之书', mode: 'stray_note' })
    assertEqual(run.detail.run.status, 'EXPORT_READY',
      `顶层 note 不应阻塞（实际 ${run.detail.run.status} / ${run.detail.run.failure_code || ''} / ${run.detail.run.failure_message || ''}）`)
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
    assertEqual(JSON.stringify(stateStep.detail?.undeclared_fields), JSON.stringify(['note']),
      `step detail.undeclared_fields 必须记录被剥离的顶层字段（实际 ${JSON.stringify(stateStep.detail?.undeclared_fields)}）`)
    assertEqual(Number(stateStep.detail?.events_count), 1, '1 条事件全部入账（不裁剪）')
    assertEqual(countEventProposals(run.workId), 1, '1 条事件必须落库')
    assert(run.detail.decisions.some((x) => x.decision === 'STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED' && Number(x.chapter_id) === run.chapterId),
      '必须留 STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED 决策（非静默）')
    const warn = run.detail.events.find((e) => e.type === 'warning' && String(e.payload?.message || '').includes('未声明字段'))
    assert(warn, '必须有警告事件（界面事件日志可见）')
    const log = run.detail.auto_fix_log || []
    assert(log.some((x) => x.decision === 'STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED' && Number(x.chapter_id) === run.chapterId),
      'auto_fix_log 必须包含该剥离记录（自动修复记录卡可见）')
    const logText = JSON.stringify(log)
    assert(!logText.includes('林川把车票压在掌心'), 'auto_fix_log 不得含正文')
    return '顶层 note 剥离并入账；undeclared_fields/决策/警告事件/auto_fix_log 均留痕；1 条提案落库'
  })

  await step('T5-A1 未授权自动修复（auto_repair=false）：提案超限不发起任何纠正调用，直接 BLOCKED', async () => {
    const logStart = providerLog.length
    const run = await makeProposalRun({ title: '未授权修复之书', mode: 'eleven_ok', automation: { auto_repair: false } })
    assertEqual(run.detail.run.status, 'BLOCKED', `auto_repair=false 超限必须直接 BLOCKED（实际 ${run.detail.run.status}）`)
    assertEqual(run.detail.run.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
    assert(!String(run.detail.run.failure_message || '').includes('纠正 1 次后仍超限'), '未授权时不得声称做过纠正')
    const stateStep = run.detail.steps.find((s) => s.chapter_id === run.chapterId && s.step === 'STATE_PROPOSALS')
    assertEqual(stateStep?.status, 'FAILED', 'STATE_PROPOSALS 必须 FAILED')
    assertEqual(Number(stateStep.detail?.corrections) || 0, 0, '未授权时 corrections 必须为 0')
    assertEqual(countEventProposals(run.workId), 0, '不得落库任何提案')
    const newCalls = providerLog.slice(logStart).filter((x) => String(x.user || '').includes('未授权修复之书'))
    assert(!newCalls.some((x) => String(x.user || '').includes('covers')), '未授权时不得发起纠正调用（无论 DSH 还是模型）')
    assertEqual(newCalls.filter((x) => String(x.user || '').includes('状态记录员')).length, 1, '只应有 1 次状态抽取调用')
    assert(!run.detail.decisions.some((x) => x.decision === 'STATE_PROPOSAL_CORRECTION_RETRY'), '不得记录 STATE_PROPOSAL_CORRECTION_RETRY')
    assert(!run.detail.decisions.some((x) => x.decision === 'DSH_REPAIR_REQUESTED'), '未授权时不得发起 DSH 修复')
    return 'auto_repair=false：仅 1 次抽取，无纠正/DSH 调用，BLOCKED 且 0 提案落库'
  })

  await step('T5-C1 旧运行兼容：COMMIT 明细无 auto_fix 字段时 preview 给 null / 空串 / 空数组', async () => {
    const before = await api('GET', `/api/one-click-book/runs/${existingRunId}/preview`)
    assertEqual(before.status, 200, '预览 HTTP')
    const beforeCh = before.json.chapters[0]
    assert(beforeCh && beforeCh.chapter_id, '前置：旧运行必须有一章')
    // 直接删掉 COMMIT 明细里的新字段，模拟本轮改动之前落库的旧运行。
    withDb((testDb) => {
      const row = testDb.prepare("SELECT detail_json FROM ocb_steps WHERE run_id = ? AND chapter_id = ? AND step = 'COMMIT'").get(existingRunId, beforeCh.chapter_id)
      assert(row, '前置：COMMIT 步骤必须存在')
      const detail = JSON.parse(row.detail_json || '{}')
      delete detail.auto_fix
      delete detail.quality_exception
      delete detail.style_exception_codes
      const info = testDb.prepare("UPDATE ocb_steps SET detail_json = ? WHERE run_id = ? AND chapter_id = ? AND step = 'COMMIT'").run(JSON.stringify(detail), existingRunId, beforeCh.chapter_id)
      assertEqual(Number(info.changes), 1, 'COMMIT 明细必须被改写（模拟旧运行）')
    })
    const after = await api('GET', `/api/one-click-book/runs/${existingRunId}/preview`)
    assertEqual(after.status, 200, '预览 HTTP（旧运行）')
    const ch = after.json.chapters[0]
    assertEqual(ch.auto_fix, null, '旧运行 auto_fix 必须是 null')
    assertEqual(ch.quality_exception, '', '旧运行 quality_exception 必须是空串')
    assert(Array.isArray(ch.style_exception_codes) && ch.style_exception_codes.length === 0, '旧运行 style_exception_codes 必须是空数组')
    return '旧运行章节：auto_fix=null / quality_exception="" / style_exception_codes=[]'
  })

  await step('T5-L1 自动修复记录：auto_fix_log 只收相关决策、四字段白名单、最多 100 条、不含 prompt/正文/密钥', async () => {
    const detail = await api('GET', `/api/one-click-book/runs/${stuckRun.runId}`)
    const log = detail.json.auto_fix_log
    assert(Array.isArray(log) && log.length >= 2, `auto_fix_log 必须是数组且有记录（实际 ${Array.isArray(log) ? log.length : typeof log}）`)
    const allDecisions = detail.json.decisions.map((d) => d.decision)
    assert(allDecisions.includes('RUN_BLOCKED'), '前置：decisions 里应有常规决策 RUN_BLOCKED')
    assert(log.every((x) => !String(x.decision).startsWith('RUN_BLOCKED')), '常规决策 RUN_BLOCKED 不得进入 auto_fix_log')
    const allowed = new Set(['decision', 'chapter_id', 'reason', 'created_at'])
    assert(log.every((x) => Object.keys(x).every((k) => allowed.has(k))), 'auto_fix_log 只能含 decision/chapter_id/reason/created_at 四个字段')
    assert(log.every((x) => typeof x.decision === 'string' && x.decision.length > 0), '每条记录必须有 decision')
    assert(log.every((x) => x.chapter_id === null || Number.isInteger(x.chapter_id)), 'chapter_id 必须是整数或 null')
    const text = JSON.stringify(log)
    assert(!text.includes('sk-test-secret'), 'auto_fix_log 不得含密钥')
    assert(!text.includes('林川把车票压在掌心'), 'auto_fix_log 不得含正文原文')
    assert(log.some((x) => String(x.decision).startsWith('STATE_PROPOSAL_CORRECTION_')), '应含 STATE_PROPOSAL_CORRECTION_* 记录')
    // 上限 100：注入 150 条有效前缀决策后，只保留最近 100 条。
    withDb((testDb) => {
      const insert = testDb.prepare("INSERT INTO ocb_decisions (run_id, chapter_id, decision, reason, automation_scope, evidence_refs, input_hash, output_hash, created_at) VALUES (?, ?, 'DSH_REPAIR_REQUESTED', ?, 'one_run', '[]', '', '', ?)")
      const at = new Date().toISOString()
      for (let i = 0; i < 150; i += 1) insert.run(stuckRun.runId, stuckRun.chapterId, `上限测试记录 ${i + 1}`, at)
    })
    const capped = await api('GET', `/api/one-click-book/runs/${stuckRun.runId}`)
    const cappedLog = capped.json.auto_fix_log
    assertEqual(cappedLog.length, 100, `auto_fix_log 上限必须是 100 条（实际 ${cappedLog.length}）`)
    assert(cappedLog.every((x) => x.decision === 'DSH_REPAIR_REQUESTED'), '超上限时应保留最近的 100 条相关决策')
    assert(JSON.stringify(cappedLog).includes('上限测试记录 150'), '最近一条必须保留')
    assert(!JSON.stringify(cappedLog).includes('上限测试记录 1"'), '最早的记录应被上限裁掉')
    return '仅收修复/纠正/例外决策；字段白名单；上限 100 保留最近记录；无 prompt/正文/密钥'
  })
} catch (e) {
  console.error('E2E 初始化失败：', e && e.message)
  console.error(serverLog.slice(-5000))
  process.exitCode = 1
} finally {
  stopServer()
  // fetch 的 keep-alive 连接会让 server.close() 永远等下去：先强制断开，再 close。
  try { provider.closeAllConnections?.() } catch { /* 旧 Node 没有该方法 */ }
  await Promise.race([
    new Promise((resolve) => provider.close(resolve)),
    sleep(1500),
  ])
  await sleep(300)
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 清理失败不影响退出码 */ }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n一键成书 AI HTTP 端到端：通过 ${results.length - failed.length} / 未通过 ${failed.length}（共 ${results.length} 条，零计费）`)
  if (failed.length) {
    console.log('未通过：' + failed.map((f) => `${f.name}（${f.error && f.error.message}）`).join('；'))
    if (process.exitCode !== 1) process.exitCode = 1
  }
  // 兜底：任何残留句柄（子进程管道/定时器）都不能让 CI 悬挂。
  setTimeout(() => process.exit(process.exitCode || 0), 3000).unref()
}
