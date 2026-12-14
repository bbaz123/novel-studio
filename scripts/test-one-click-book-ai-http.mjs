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
    if (user.includes('结构编辑')) {
      content = JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 })
    } else if (user.includes('状态记录员')) {
      content = JSON.stringify({ events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], memory: '林川发现旧站台登记簿上有一个新名字。' })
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
      // 本机/CI 的 Edge 无头打印在受限 shell 里可能挂到超时：显式关闭 PDF，
      // 让"不支持"分支被真实覆盖（不生成空文件，也不把导出标成成功）。
      NOVELSTUDIO_DISABLE_PDF: '1',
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

  await step('E2b 费用上限超过服务端上限：按上限保存并明确返回 warnings（不再静默）', async () => {
    // 2026-12-13 实测工坊：作者把费用上限填成 10 元、保存后界面仍是 2 元，且没有任何提示。
    // 截断行为本身必须保留（预算保护不可绕过），但响应要说清楚"填了什么、实际生效什么"。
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
    assertEqual(r.status, 200, `超上限不是校验错误：${r.status} ${r.text.slice(0, 200)}`)
    assert(Array.isArray(r.json.warnings) && r.json.warnings.length === 1, `必须回传一条截断提示：${JSON.stringify(r.json.warnings)}`)
    assertEqual(r.json.warnings[0].requested, over, '提示带上作者填的值')
    assertEqual(r.json.warnings[0].applied, cap, '提示带上实际生效值')
    assertEqual(r.json.wizard.data.automation.budget_cny, cap, '实际按上限保存')
    const persisted = await api('GET', `/api/one-click-book/wizard/${wizardId}`)
    assertEqual(persisted.json.wizard.data.automation.budget_cny, cap, '持久化后仍是上限值')
    // 还原到 2 元（或上限本身）：上限内保存不得再产生提示，后续估算/确认路径不受影响。
    const back = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step: 'automation', data: { ...base, budget_cny: Math.min(cap, 2) } })
    assertEqual((back.json.warnings || []).length, 0, '上限内保存不应产生提示')
    assertEqual(back.json.wizard.data.automation.budget_cny, Math.min(cap, 2), '上限内原样保存')
    return `cap=${cap}；填 ${over} → 存 ${cap} 且带 warnings；填回 ${Math.min(cap, 2)} 无提示`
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
    const ok = await api('POST', `/api/one-click-book/wizard/${wizardId3}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true })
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
