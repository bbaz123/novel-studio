#!/usr/bin/env node
/**
 * 审查整改离线回归 · HTTP 端到端（NS-004 / NS-014 / NS-015 / NS-016 / NS-036 / NS-043）。
 *
 * 真启动隔离工坊（os.tmpdir() 独立数据目录 + 随机端口），模型端点全部是本地回环假提供商：
 * 不调用任何真实模型/凭证，不触碰 data/。
 *
 * 覆盖：双回环提供商显式路由全链一致、并发原子预占与失败入账、重启未决暂停核对、
 * 确认幂等键绑定与建书+运行+消费原子、选章阅读顺序、enter_export_ready 真实/假完整链路。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-review-http-'))
const DATA_DIR = path.join(TMP, 'data')
const OCB_ROOT = path.join(TMP, 'book-project')
const TMPDIR = path.join(TMP, 'tmp')
fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(OCB_ROOT, { recursive: true })
fs.mkdirSync(TMPDIR, { recursive: true })

const results = []
async function step(name, fn) {
  try { const detail = await fn(); results.push({ name, ok: true }); console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`) }
  catch (e) { results.push({ name, ok: false, error: e }); console.log(`✗ ${name}\n    ${e && e.message}`) }
}
function assert(cond, message) { if (!cond) throw new Error(message || '断言失败') }
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || '不相等'}：实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)) })
  })
}

const SAFE_PROSE = [
  '林川把车票压在掌心，纸边被汗浸软。站台尽头的灯管一闪一灭，像有人在数拍子。他没有往前走，先听了一分钟，确认脚下没有回声。',
  '老周说过，旧站台只在夜班车过后开一次门。林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。他记下时间，翻开随身带的笔记本，写下“二十三点四十七分”。',
  '门确实开了。不是他面前这扇，而是检票口后面那道窄缝。风从缝里出来，带着旧报纸和机油的味道。林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
  '他走进去时没有回头。身后那盏灯管终于灭了，站台安静得只剩他的脚步。笔记本上的时间还在，纸页却没有再翻动。',
  '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。他把这一页拍下来，又把本子按原样合上，退回到灯下。',
  '回程的台阶比来时多。他数到第三十级时停下，听见上面有人在咳嗽。咳嗽声很短，随后是一句听不清的问话。林川没有回答，把车票举到灯下。',
  '问话的人没有再说话。台阶上面的门开了一线，光落下来，正好照亮他手里的票根。林川把票收回口袋，抬脚往上走。',
].join('\n\n')

function fakeContent(name, user) {
  if (user.includes('结构编辑')) return JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 })
  if (user.includes('状态记录员')) return JSON.stringify({ events: [], memory: '' })
  if (user.includes('设定编辑')) return JSON.stringify([{ title: `候选-${name}`, content: `来自 ${name} 的设定候选`, keywords: '候选', priority: 60 }])
  if (user.includes('大纲编辑')) {
    const indexes = [...user.matchAll(/第\s*(\d+)\s*章/g)].map((m) => Number(m[1]))
    const uniq = [...new Set(indexes)].filter((n) => n > 0).sort((a, b) => a - b)
    return JSON.stringify(uniq.map((n) => ({ index: n, goal: `第${n}章目标`, must_include: '车票', hook: `第${n}章钩子` })))
  }
  if (user.includes('网文编辑')) return JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] })
  return SAFE_PROSE
}

function makeFakeProvider(name) {
  const state = {
    log: [], mode: 'normal', delayMs: 0,
    holdNext: false, holdClaimed: false, holdClosed: false, started: null, startedResolve: null,
  }
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !String(req.url).includes('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"not found"}}'); return
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { parsed = {} }
      const user = (parsed.messages || []).map((m) => String(m.content || '')).join('\n')
      state.log.push({ model: parsed.model, stream: parsed.stream === true, user })
      if (state.mode === 'fail503') {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'fake upstream 503' } }))
        return
      }
      const content = fakeContent(name, user)
      const sendContent = () => {
        if (res.destroyed) return
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
        const half = Math.ceil(content.length / 2)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, half) } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(half) } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 20 } } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }
      // 重启用例：蓝图请求只发第一段内容，保持连接不结束
      if (state.holdNext && user.includes('结构编辑')) {
        state.holdNext = false
        state.holdClaimed = true
        res.on('close', () => { state.holdClosed = true })
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{' } }] })}\n\n`)
        if (state.startedResolve) state.startedResolve()
        return
      }
      if (state.mode === 'delay' && state.delayMs > 0) {
        await sleep(state.delayMs)
        sendContent()
        return
      }
      sendContent()
    })
  })
  return { name, state, server }
}

let PORT = 0
let BASE = ''
let serverProcess = null
let serverLog = ''
async function api(method, pathname, body = null, extraHeaders = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method, headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: body === null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
  })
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
async function waitRun(runId, timeoutMs = 90000, wanted = ['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED']) {
  const started = Date.now()
  let last = null
  for (;;) {
    if (Date.now() - started > timeoutMs) throw new Error(`运行未在 ${timeoutMs}ms 内结束（最后状态 ${last && last.status}${last && last.failure_code ? ` / ${last.failure_code}` : ''}）`)
    const r = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`)
    if (r.status !== 200 || !r.json) throw new Error(`读取运行失败：HTTP ${r.status} ${r.text.slice(0, 300)}`)
    last = r.json.run
    if (wanted.includes(last.status)) return r.json
    await sleep(150)
  }
}
async function startServer() {
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(PORT),
      NOVELSTUDIO_DATA_DIR: DATA_DIR,
      NOVELSTUDIO_OCB_ROOT: OCB_ROOT,
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      TEMP: TMPDIR, TMP: TMPDIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProcess.stdout.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000) })
  serverProcess.stderr.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000) })
  await waitReady()
}
async function stopServer() {
  const p = serverProcess
  if (!p) return
  const exited = new Promise((resolve) => p.once('exit', resolve))
  try { p.kill('SIGTERM') } catch { /* 已退出 */ }
  await Promise.race([exited, sleep(5000)])
  if (p.exitCode === null) { try { p.kill('SIGKILL') } catch { /* ignore */ } await Promise.race([exited, sleep(2000)]) }
  serverProcess = null
}
function withDb(fn) {
  const db = new DatabaseSync(path.join(DATA_DIR, 'novel.db'))
  try { return fn(db) } finally { db.close() }
}
function usageRows(runId) {
  return withDb((db) => db.prepare('SELECT * FROM ocb_usage WHERE run_id = ? ORDER BY started_at ASC, call_id ASC').all(runId))
}

/** 新建一个已填到可估算的新作品向导（1 章、带目标、关闭额外调用）。 */
async function makeNewWizard({ title, configId, channel = 'direct', budgetCny = 2, apiCallLimit = 5, totalChapters = 1, enterExportReady = true, withGoal = true }) {
  const created = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel, ...(configId ? { config_id: configId } : {}) })
  if (created.status !== 201) throw new Error(`创建向导失败 ${created.status} ${created.text.slice(0, 200)}`)
  const id = created.json.wizard.wizard_id
  const steps = [
    ['name', { title, genre: '悬疑', language: 'zh-CN', premise: '记者追查旧站台' }],
    ['basis', { era: '近未来', total_chapters: totalChapters, volumes: 1, words_min: 500, words_max: 600, allow_variance: true }],
    ['plot', {
      lines: [{ title: '主线', kind: 'main', goal: '查清旧站台' }],
      chapters: withGoal ? Array.from({ length: totalChapters }, (_, i) => ({ index: i + 1, title: `第${i + 1}章`, goal: `第${i + 1}章目标`, must_include: '车票', hook: '钩子', target_words: 600 })) : [],
    }],
    ['automation', {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: false, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: false, max_repairs_per_chapter: 0, review_enabled: false, pause_near_budget: true,
      enter_export_ready: enterExportReady, budget_cny: budgetCny, api_call_limit: apiCallLimit, words_hint: 600,
    }],
  ]
  for (const [stepName, data] of steps) {
    const r = await api('POST', `/api/one-click-book/wizard/${id}/step`, { step: stepName, data })
    if (r.status !== 200) throw new Error(`向导步骤 ${stepName} 失败 ${r.status} ${r.text.slice(0, 300)}`)
  }
  return id
}

const providers = []
async function startProviders() {
  for (const name of ['A', 'B']) {
    const p = makeFakeProvider(name)
    await new Promise((resolve) => p.server.listen(0, '127.0.0.1', resolve))
    p.port = p.server.address().port
    providers.push(p)
  }
}
const provA = () => providers[0]
const provB = () => providers[1]

try {
  await startProviders()
  PORT = await freePort()
  BASE = `http://127.0.0.1:${PORT}`
  await startServer()

  const cfgA = await api('POST', '/api/api_configs', { name: 'prov-A', base_url: `http://127.0.0.1:${provA().port}`, api_key: 'sk-test-A', model: 'deepseek-flash', temperature: 0.8, max_tokens: 2048 })
  const cfgB = await api('POST', '/api/api_configs', { name: 'prov-B', base_url: `http://127.0.0.1:${provB().port}`, api_key: 'sk-test-B', model: 'deepseek-flash', temperature: 0.8, max_tokens: 2048 })
  if (cfgA.status !== 201 || cfgB.status !== 201) throw new Error(`创建假配置失败 ${cfgA.status}/${cfgB.status}`)
  const configA = cfgA.json.id
  const configB = cfgB.json.id

  // ── NS-004 显式配置全链一致 ─────────────────────────────────────────────
  await step('NS-004 无默认路由 + 选 B：suggest 只达 B，账本 provider/model 与接收端一致', async () => {
    const wid = await makeNewWizard({ title: '显式路由之书', configId: configB, withGoal: false })
    const beforeA = provA().state.log.length
    const beforeB = provB().state.log.length
    const r = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
    assertEqual(r.status, 200, `suggest HTTP ${r.status} ${r.text.slice(0, 300)}`)
    assertEqual(r.json.candidates[0].title, '候选-B', `候选必须来自 B（实际 ${r.json.candidates[0].title}）`)
    assertEqual(provA().state.log.length - beforeA, 0, 'A 不得收到请求（无默认路由）')
    assertEqual(provB().state.log.length - beforeB, 1, 'B 收到恰好 1 次请求')
    const rows = usageRows(`wizard:${wid}`)
    assertEqual(rows.length, 1, '账本 1 行')
    assertEqual(rows[0].provider, 'prov-B', '账本 provider = B')
    assertEqual(rows[0].model, 'deepseek-flash', '账本 model')
    assertEqual(rows[0].state, 'SETTLED', '已结算')
    return `B 收 1 次 / A 0 次 / 账本 provider=prov-B；候选=${r.json.candidates[0].title}`
  })

  await step('NS-004 默认 writing 路由改为 A 后，显式选 B 的 suggest 与 plan-chapters 仍只达 B', async () => {
    withDb((db) => { db.prepare("INSERT INTO model_routes (work_id, purpose, api_config_id, note) VALUES (0, 'writing', ?, 'test default A') ON CONFLICT(work_id, purpose) DO UPDATE SET api_config_id = excluded.api_config_id").run(configA) })
    // suggest（已有向导，显式 config B）
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'auto', config_id: configB })
    assertEqual(wiz.status, 201, '创建向导')
    const wid = wiz.json.wizard.wizard_id
    await api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'name', data: { title: '默认路由对照之书' } })
    const beforeA = provA().state.log.length
    const beforeB = provB().state.log.length
    const s = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
    assertEqual(s.status, 200, `suggest HTTP ${s.status} ${s.text.slice(0, 300)}`)
    assertEqual(s.json.candidates[0].title, '候选-B', '候选仍来自 B')
    assertEqual(provA().state.log.length - beforeA, 0, 'suggest 不得到 A')
    assertEqual(provB().state.log.length - beforeB, 1, 'suggest 到 B 1 次')
    // plan-chapters（新向导，显式 config B；channel auto 刻意制造“默认路由 A”的干扰）
    const planWid = await makeNewWizard({ title: '路由计划之书', configId: configB, channel: 'auto', totalChapters: 2, withGoal: false })
    const beforeA2 = provA().state.log.length
    const beforeB2 = provB().state.log.length
    const p = await api('POST', `/api/one-click-book/wizard/${planWid}/plan-chapters`, { force: false })
    assertEqual(p.status, 200, `plan-chapters HTTP ${p.status} ${p.text.slice(0, 300)}`)
    assertEqual(provA().state.log.length - beforeA2, 0, 'plan-chapters 不得到 A')
    assertEqual(provB().state.log.length - beforeB2, 1, 'plan-chapters 到 B 1 次')
    assert(provB().state.log.at(-1).user.includes('大纲编辑'), 'B 收到的是章节计划请求')
    const planRows = usageRows(`wizard:${planWid}`).filter((r) => r.stage === 'WIZARD_PLAN')
    assertEqual(planRows.length, 1, '计划账本 1 行')
    assertEqual(planRows[0].provider, 'prov-B', '计划账本 provider = B')
    assertEqual(planRows[0].model, 'deepseek-flash', '计划账本 model')
    return '默认路由 A 下：suggest/plan-chapters 均只达 B（A 0 次），账本一致'
  })

  await step('NS-004 删除 B 后显式调用零出站并报错；自动路由照常走默认配置；harness 不可用不偷发', async () => {
    const planWiz = await makeNewWizard({ title: '删配置前计划之书', configId: configB, totalChapters: 2, withGoal: false })
    const wiz = await makeNewWizard({ title: '删配置之书', configId: configB, withGoal: false })
    // 先记一次 B 正常（确认配置有效）
    const wizY = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'direct', config_id: configB })
    assertEqual(wizY.status, 201, '删前创建向导')
    const del = await api('DELETE', `/api/api_configs/${configB}`)
    assert(del.status === 200 || del.status === 204, `删除配置 B HTTP ${del.status}`)
    const beforeA = provA().state.log.length
    const beforeB = provB().state.log.length
    const s = await api('POST', `/api/one-click-book/wizard/${wiz}/suggest`, { kind: 'world' })
    assert(s.status >= 400 && s.status < 500, `删 B 后 suggest 必须明确报错（实际 ${s.status}）`)
    assertEqual(s.json && s.json.code, 'NEEDS_CONFIG', `错误码（实际 ${s.json && s.json.code}）`)
    const p = await api('POST', `/api/one-click-book/wizard/${planWiz}/plan-chapters`, { force: false })
    assert(p.status >= 400 && p.status < 500, `删 B 后 plan-chapters 必须明确报错（实际 ${p.status}）`)
    assertEqual(p.json && p.json.code, 'NEEDS_CONFIG', 'plan-chapters 错误码')
    assertEqual(provA().state.log.length - beforeA, 0, 'A 零出站')
    assertEqual(provB().state.log.length - beforeB, 0, 'B 零出站')
    assertEqual(usageRows(`wizard:${wizY.json.wizard.wizard_id}`).length, 0, '向导创建本身不产生调用账本')
    assertEqual(usageRows(`wizard:${wiz}`).length, 0, '被拒的显式调用零账本行')
    // 自动路由（resolveRoute → 默认 writing 路由 A）照常工作
    const autoWiz = await makeNewWizard({ title: '自动路由之书', configId: null, channel: 'auto', withGoal: false })
    const beforeA2 = provA().state.log.length
    const sa = await api('POST', `/api/one-click-book/wizard/${autoWiz}/suggest`, { kind: 'world' })
    assertEqual(sa.status, 200, `自动路由 suggest HTTP ${sa.status} ${sa.text.slice(0, 300)}`)
    assertEqual(provA().state.log.length - beforeA2, 1, '自动路由到默认 writing 配置 A 1 次')
    assertEqual(usageRows(`wizard:${autoWiz}`)[0].provider, 'prov-A', '自动路由账本 = A')
    // harness 通道：本机没有 dsh → 409 HARNESS_UNAVAILABLE，零出站
    const beforeA3 = provA().state.log.length
    const hw = await makeNewWizard({ title: 'harness 选择之书', configId: null, channel: 'harness', withGoal: false })
    const hs = await api('POST', `/api/one-click-book/wizard/${hw}/suggest`, { kind: 'world' })
    assertEqual(hs.status, 409, `harness 不可用应 409（实际 ${hs.status}）`)
    assertEqual(provA().state.log.length - beforeA3, 0, 'harness 不可用零出站')
    return '删 B：显式调用 4xx NEEDS_CONFIG、A/B 零出站；自动路由走 A；harness 不可用 409 不偷发'
  })

  // ── NS-014 并发 / 失败入账 ───────────────────────────────────────────────
  await step('NS-014 向导并发：7 次后再并发 2 次，最多新增 1 个请求，另一个 429；上限 8', async () => {
    const wid = await makeNewWizard({ title: '并发上限之书', configId: configA, withGoal: false })
    provA().state.mode = 'delay'
    provA().state.delayMs = 180
    try {
      for (let i = 0; i < 7; i += 1) {
        const r = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
        assertEqual(r.status, 200, `第 ${i + 1} 次 suggest HTTP ${r.status} ${r.text.slice(0, 200)}`)
      }
      const before = provA().state.log.length
      const [r1, r2] = await Promise.all([
        api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' }),
        api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' }),
      ])
      const oks = [r1, r2].filter((r) => r.status === 200)
      const limited = [r1, r2].filter((r) => r.status === 429)
      assertEqual(oks.length, 1, `并发 2 次只能成功 1 个（实际 ${r1.status}/${r2.status}）`)
      assertEqual(limited.length, 1, '另一个明确限流 429')
      assertEqual(limited[0].json.code, 'SUGGEST_LIMIT_REACHED', '限流错误码')
      assertEqual(provA().state.log.length - before, 1, `接收端最多新增 1 个请求（实际 ${provA().state.log.length - before}）`)
      const rows = usageRows(`wizard:${wid}`)
      assertEqual(rows.length, 8, `账本 8 条（实际 ${rows.length}）`)
      assertEqual(rows.every((r) => r.state === 'SETTLED' && Number(r.success) === 1), true, '8 条都已结算')
    } finally {
      provA().state.mode = 'normal'; provA().state.delayMs = 0
    }
    return '7+并发2 → 只多 1 个请求（总 8），另一个 429 SUGGEST_LIMIT_REACHED'
  })

  await step('NS-014 上游 503 两次：失败尝试入账（2 条可追溯、费用未知、占次数），向导不再显示 0 次 0 元', async () => {
    const wid = await makeNewWizard({ title: '失败入账之书', configId: configA, withGoal: false })
    provA().state.mode = 'fail503'
    let r1, r2, before, held
    try {
      before = provA().state.log.length
      r1 = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
      r2 = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
      held = provA().state.log.length - before
    } finally { provA().state.mode = 'normal' }
    assertEqual(r1.status, 502, `503 映射 502（实际 ${r1.status}）`)
    assertEqual(r2.status, 502, '第二次也 502')
    assertEqual(held, 2, '上游收到 2 次请求')
    const rows = usageRows(`wizard:${wid}`)
    assertEqual(rows.length, 2, `失败尝试 2 条可追溯记录（实际 ${rows.length}）`)
    for (const row of rows) {
      assertEqual(Number(row.success), 0, '记录为失败')
      assertEqual(row.state, 'SETTLED', '已结算')
      assertEqual(row.provider, 'prov-A', 'provider 可追溯')
      assertEqual(row.actual_cost_micros, null, '失败尝试实际费用未知（不写 0）')
      assert(Number(row.estimated_cost_micros) > 0, '保留预占估算')
      assert(String(row.error_code || '').length > 0, '错误码可追溯')
    }
    const wiz = await api('GET', `/api/one-click-book/wizard/${wid}`)
    assertEqual(wiz.status, 200, '读取向导')
    const pre = wiz.json.wizard.pre_run_usage
    assertEqual(pre.calls, 2, `向导显示 2 次尝试（实际 ${pre.calls}）`)
    assertEqual(pre.failed, 2, '失败 2 次')
    assertEqual(pre.unknown_cost_calls, 2, '费用未知 2 次')
    assertEqual(pre.actual_cost_cny, null, '实际费用 null（未知）')
    assertEqual(pre.status, 'unknown', '状态 unknown')
    // 失败尝试也占候选上限：再成功 6 次后第 9 次 429
    for (let i = 0; i < 6; i += 1) {
      const ok = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
      assertEqual(ok.status, 200, `后续第 ${i + 1} 次成功`)
    }
    const ninth = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
    assertEqual(ninth.status, 429, '失败尝试计入上限：第 9 次 429')
    assertEqual(usageRows(`wizard:${wid}`).length, 8, '账本停在 8 条')
    return '503×2 → 2 条失败入账（未知费用/占次数）、pre_run_usage calls=2 failed=2 unknown；第 9 次 429'
  })

  await step('NS-014 计划上限并发：阶段已用 23 块时并发 2 次 → 只新增 1 个请求，另一个 429 PLAN_CHAPTER_LIMIT_REACHED', async () => {
    const wid = await makeNewWizard({ title: '计划上限并发之书', configId: configA, totalChapters: 2, withGoal: false })
    // 预置 23 条 WIZARD_PLAN 已结算记录（等价于本向导已用掉 23 块）
    withDb((db) => {
      const stmt = db.prepare("INSERT INTO ocb_usage (call_id, run_id, work_id, stage, started_at, finished_at, success, usage_available, actual_cost_micros, state, prompt_tokens, completion_tokens, total_tokens) VALUES (?, ?, 0, 'WIZARD_PLAN', ?, ?, 1, 1, 1, 'SETTLED', 1, 1, 2)")
      for (let i = 0; i < 23; i += 1) stmt.run(`seed-plan-${wid}-${i}`, `wizard:${wid}`, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:01.000Z')
    })
    provA().state.mode = 'delay'; provA().state.delayMs = 180
    try {
      const before = provA().state.log.length
      const [r1, r2] = await Promise.all([
        api('POST', `/api/one-click-book/wizard/${wid}/plan-chapters`, { force: false }),
        api('POST', `/api/one-click-book/wizard/${wid}/plan-chapters`, { force: false }),
      ])
      const oks = [r1, r2].filter((r) => r.status === 200)
      const limited = [r1, r2].filter((r) => r.status === 429)
      assertEqual(oks.length, 1, `并发只成功 1 个（实际 ${r1.status}/${r2.status}）`)
      assertEqual(limited.length, 1, '另一个 429')
      assertEqual(limited[0].json.code, 'PLAN_CHAPTER_LIMIT_REACHED', `错误码（实际 ${limited[0].json.code}）`)
      assertEqual(provA().state.log.length - before, 1, '接收端只新增 1 个请求')
      const planRows = usageRows(`wizard:${wid}`).filter((r) => r.stage === 'WIZARD_PLAN')
      assertEqual(planRows.length, 24, `阶段账本 24 条（23 种子 + 1，实际 ${planRows.length}）`)
    } finally { provA().state.mode = 'normal'; provA().state.delayMs = 0 }
    return '阶段 23→并发 2：只多 1 块（共 24），另一个 429 PLAN_CHAPTER_LIMIT_REACHED'
  })

  await step('NS-014 两阶段共用金额：suggest 已花费后 plan-chapters 预占超预算 → 409 BUDGET_EXCEEDED 零出站', async () => {
    const wid = await makeNewWizard({ title: '共享预算之书', configId: configA, totalChapters: 2, withGoal: false, budgetCny: 0.05 })
    // 预置一条已结算的 suggest 花费 30,000 微元（与真实账本同一 run_id = wizard:<id>）
    withDb((db) => {
      db.prepare("INSERT INTO ocb_usage (call_id, run_id, work_id, stage, started_at, finished_at, success, usage_available, actual_cost_micros, state, prompt_tokens, completion_tokens, total_tokens) VALUES (?, ?, 0, 'WIZARD_SUGGEST', ?, ?, 1, 1, 30000, 'SETTLED', 1, 1, 2)")
        .run(`seed-budget-${wid}`, `wizard:${wid}`, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:01.000Z')
    })
    const before = provA().state.log.length
    const p = await api('POST', `/api/one-click-book/wizard/${wid}/plan-chapters`, { force: false })
    assertEqual(p.status, 409, `预算不足应 409（实际 ${p.status} ${p.text.slice(0, 200)}）`)
    assertEqual(p.json.code, 'BUDGET_EXCEEDED', 'BUDGET_EXCEEDED')
    assertEqual(provA().state.log.length - before, 0, '零出站')
    const planRows = usageRows(`wizard:${wid}`).filter((r) => r.stage === 'WIZARD_PLAN')
    assertEqual(planRows.length, 0, '被拒预占不落记录')
    return '已花 30k + 计划预占 > 50k → 409 BUDGET_EXCEEDED，零出站零新增'
  })

  await step('NS-017 价格失效零出站：保存一张 2020 年就过期的价格表 → 向导调用 409 COST_UNVERIFIABLE，接收端 0 次', async () => {
    const set = await api('POST', '/api/one-click-book/pricing', {
      confirmed: true, version: 'expired-test-v1', effective_at: '2019-01-01T00:00:00+08:00', expires_at: '2020-01-01T00:00:00+08:00',
      source: 'author', models: { 'deepseek-flash': { prompt_cache_hit: 0, prompt_cache_miss: 2000000, completion: 8000000 } },
    })
    assertEqual(set.status, 200, `保存过期价格表 HTTP ${set.status}`)
    try {
      const wid = await makeNewWizard({ title: '价格失效之书', configId: configA, withGoal: false })
      const before = provA().state.log.length
      const s = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
      assertEqual(s.status, 409, `价格失效应 409（实际 ${s.status} ${s.text.slice(0, 200)}）`)
      assertEqual(s.json.code, 'COST_UNVERIFIABLE', `错误码（实际 ${s.json && s.json.code}）`)
      assertEqual(provA().state.log.length - before, 0, '价格失效零出站')
      assertEqual(usageRows(`wizard:${wid}`).length, 0, '零账本行')
    } finally {
      // 恢复一张当前生效的自定义价格表（与内置官方价一致），供后续用例使用
      const restore = await api('POST', '/api/one-click-book/pricing', {
        confirmed: true, version: 'restore-test-v2', effective_at: '2026-12-24T00:00:00+08:00', expires_at: null, source: 'author',
        models: { 'deepseek-flash': { prompt_cache_hit: 40000, prompt_cache_miss: 2000000, completion: 8000000 } },
      })
      assertEqual(restore.status, 200, '恢复价格表')
    }
    return '过期价格表：suggest 409 COST_UNVERIFIABLE，零出站零账本'
  })

  // ── NS-016 确认幂等键绑定 + 原子 ─────────────────────────────────────────
  let sharedRunId = ''
  const sharedKey = 'shared-key-ns016'
  const worksCount = async () => (await api('GET', '/api/works')).json.length
  const runsCount = async () => (await api('GET', '/api/one-click-book/runs')).json.runs.length
  await step('NS-016 跨向导复用同键：拒绝并保持第二向导可继续；同向导错摘要 409、正确重放 200 复用', async () => {
    const w1 = await makeNewWizard({ title: '幂等之书甲', configId: configA })
    const w2 = await makeNewWizard({ title: '幂等之书乙', configId: configA })
    const e1 = await api('POST', `/api/one-click-book/wizard/${w1}/estimate`)
    const e2 = await api('POST', `/api/one-click-book/wizard/${w2}/estimate`)
    assertEqual(e1.status, 200, 'e1'); assertEqual(e2.status, 200, 'e2')
    const h1 = e1.json.consent.hash
    const h2 = e2.json.consent.hash
    const works0 = await worksCount(); const runs0 = await runsCount()
    // 错摘要 → 409，不建书不建运行
    const badHash = await api('POST', `/api/one-click-book/wizard/${w1}/confirm`, { confirmed: true, consent_hash: 'wrong-hash', idempotency_key: sharedKey })
    assertEqual(badHash.status, 409, '错摘要 409')
    assertEqual(badHash.json.code, 'CONSENT_HASH_MISMATCH', '错摘要错误码')
    assertEqual(await worksCount(), works0, '错摘要不建书')
    // 正确确认
    const ok1 = await api('POST', `/api/one-click-book/wizard/${w1}/confirm`, { confirmed: true, consent_hash: h1, idempotency_key: sharedKey })
    assertEqual(ok1.status, 201, `w1 确认 HTTP ${ok1.status} ${ok1.text.slice(0, 300)}`)
    assertEqual(ok1.json.created, true, 'created=true')
    sharedRunId = ok1.json.run.run_id
    assertEqual(await worksCount(), works0 + 1, '建书 1 本')
    assertEqual(await runsCount(), runs0 + 1, '建运行 1 条')
    // 已消费后：错摘要重放 → 409（NS-016 原缺陷是错摘要也 200）
    const wrongReplay = await api('POST', `/api/one-click-book/wizard/${w1}/confirm`, { confirmed: true, consent_hash: 'wrong-hash', idempotency_key: sharedKey })
    assertEqual(wrongReplay.status, 409, '已消费后错摘要必须 409')
    assertEqual(wrongReplay.json.code, 'CONSENT_HASH_MISMATCH', '错摘要重放错误码')
    // 正确重放 → 200 reused 同一运行
    const replay = await api('POST', `/api/one-click-book/wizard/${w1}/confirm`, { confirmed: true, consent_hash: h1, idempotency_key: sharedKey })
    assertEqual(replay.status, 200, `正确重放 HTTP ${replay.status}`)
    assertEqual(replay.json.reused, true, 'reused=true')
    assertEqual(replay.json.run.run_id, sharedRunId, '同一 run')
    assertEqual(await worksCount(), works0 + 1, '重放不多建书')
    assertEqual(await runsCount(), runs0 + 1, '重放不多建运行')
    // 第二向导用相同显式 idempotency_key → 409 拒绝，且不建书、不消费
    const clash = await api('POST', `/api/one-click-book/wizard/${w2}/confirm`, { confirmed: true, consent_hash: h2, idempotency_key: sharedKey })
    assertEqual(clash.status, 409, `跨向导同键应 409（实际 ${clash.status}）`)
    assertEqual(clash.json.code, 'IDEMPOTENCY_KEY_CONFLICT', `错误码（实际 ${clash.json && clash.json.code}）`)
    assertEqual(await worksCount(), works0 + 1, '跨向导同键不建书（无孤儿）')
    assertEqual(await runsCount(), runs0 + 1, '不多建运行')
    const w2State = await api('GET', `/api/one-click-book/wizard/${w2}`)
    assertEqual(w2State.json.wizard.status === 'CONSUMED', false, '第二向导仍未被消费')
    // 第二向导换（默认）键仍可合法继续
    const ok2 = await api('POST', `/api/one-click-book/wizard/${w2}/confirm`, { confirmed: true, consent_hash: h2 })
    assertEqual(ok2.status, 201, `w2 换默认键确认 HTTP ${ok2.status} ${ok2.text.slice(0, 300)}`)
    assertEqual(await worksCount(), works0 + 2, '第二向导建自己的书')
    assertEqual(await runsCount(), runs0 + 2, '第二向导建自己的运行')
    assert(ok2.json.run.run_id !== sharedRunId, '第二向导得到自己的 run')
    return '错摘要 409 / 正确重放 200 同 run / 跨向导同键 409 且不建书 / 第二向导改默认键可继续'
  })

  await step('NS-016 并发确认同一向导只产生一套数据（1 书 1 运行）', async () => {
    const wid = await makeNewWizard({ title: '并发确认之书', configId: configA })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, 'estimate')
    const h = est.json.consent.hash
    const works0 = await worksCount(); const runs0 = await runsCount()
    const [a, b] = await Promise.all([
      api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: h, idempotency_key: 'conc-key-1' }),
      api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: h, idempotency_key: 'conc-key-1' }),
    ])
    const created = [a, b].filter((r) => r.status === 201)
    const reused = [a, b].filter((r) => r.status === 200)
    assertEqual(created.length, 1, `恰好 1 个 201（实际 ${a.status}/${b.status}）`)
    assertEqual(reused.length, 1, '另一个 200 复用')
    assertEqual(reused[0].json.run.run_id, created[0].json.run.run_id, '同一 run')
    assertEqual(await worksCount(), works0 + 1, '只建 1 本书')
    assertEqual(await runsCount(), runs0 + 1, '只建 1 条运行')
    const wiz = await api('GET', `/api/one-click-book/wizard/${wid}`)
    assertEqual(wiz.json.wizard.status, 'CONSUMED', '向导已消费一次')
    return '并发 2 次确认 → 1×201 + 1×200 同一 run，1 书 1 运行'
  })

  await step('NS-016 建书后故障：运行插入被注入失败 → 事务整体回滚（无孤儿作品、向导未消费），恢复后可再确认', async () => {
    const wid = await makeNewWizard({ title: '回滚原子之书', configId: configA })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, 'estimate')
    const h = est.json.consent.hash
    const works0 = await worksCount(); const runs0 = await runsCount()
    withDb((db) => db.exec("CREATE TRIGGER fail_ocb_runs_insert BEFORE INSERT ON ocb_runs BEGIN SELECT RAISE(ABORT, 'injected run failure'); END;"))
    let failed
    try {
      failed = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: h, idempotency_key: 'rollback-key-1' })
    } finally {
      withDb((db) => db.exec('DROP TRIGGER IF EXISTS fail_ocb_runs_insert'))
    }
    assert(failed.status >= 500, `注入失败应 5xx（实际 ${failed.status}）`)
    assertEqual(await worksCount(), works0, '建书被回滚：没有孤儿作品')
    assertEqual(await runsCount(), runs0, '没有运行')
    const wiz = await api('GET', `/api/one-click-book/wizard/${wid}`)
    assert(wiz.json.wizard.status !== 'CONSUMED', `向导未被消费（实际 ${wiz.json.wizard.status}）`)
    // 恢复后再确认成功
    const again = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: h, idempotency_key: 'rollback-key-1' })
    assertEqual(again.status, 201, `恢复后确认 HTTP ${again.status} ${again.text.slice(0, 300)}`)
    assertEqual(await worksCount(), works0 + 1, '恢复后建 1 本书')
    assertEqual(await runsCount(), runs0 + 1, '恢复后建 1 条运行')
    return '插入失败 → 作品回滚、向导未消费、0 运行；去掉故障后同键确认 201'
  })

  // ── NS-036 选章阅读顺序（HTTP）──────────────────────────────────────────
  await step('NS-036 已有作品两卷各两章（卷内 position 1/2）：估算预览与确认后 run.plan 均为 甲一甲二乙一乙二', async () => {
    const work = await api('POST', '/api/works', { title: '选章顺序之书', description: '两卷四章', default_chapter_words: 600, total_chapters: 4 })
    assertEqual(work.status, 201, '建作品')
    const workId = work.json.id
    const vA = await api('POST', '/api/volumes', { work_id: workId, title: '甲卷', position: 1 })
    const vB = await api('POST', '/api/volumes', { work_id: workId, title: '乙卷', position: 2 })
    assert(vA.status === 201 && vB.status === 201, `建卷 ${vA.status}/${vB.status}`)
    const ch = []
    for (const [vid, title, position] of [[vA.json.id, '甲一', 1], [vB.json.id, '乙一', 1], [vA.json.id, '甲二', 2], [vB.json.id, '乙二', 2]]) {
      const r = await api('POST', '/api/chapters', { work_id: workId, volume_id: vid, title, content: '', target_words: 600, position })
      assert(r.status === 201, `建章 ${title} HTTP ${r.status} ${r.text.slice(0, 200)}`)
      ch.push(r.json)
    }
    const wid = (await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configA })).json.wizard.wizard_id
    const auto = await api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'automation', data: {
      budget_cny: 2, api_call_limit: 20, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false, enter_export_ready: true, words_hint: 600,
    } })
    assertEqual(auto.status, 200, '保存自动化步骤')
    const pre = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`)
    assertEqual(pre.status, 200, `预检 HTTP ${pre.status}`)
    assert(pre.json.preflight.verdict !== 'BLOCK', `不应阻塞：${JSON.stringify(pre.json.preflight.blocking_ids)}`)
    const allWarnings = pre.json.preflight.warning_ids || []
    const preAcc = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`, { accepted_warning_ids: allWarnings })
    assertEqual(preAcc.status, 200, '接受全部警告')
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.json?.code || ''}`)
    const preview = est.json.chapters_preview
    assertEqual(preview.map((c) => c.title).join(','), '甲一,甲二,乙一,乙二', `估算预览应按阅读顺序（实际 ${preview.map((c) => c.title).join(',')}）`)
    assertEqual(preview.map((c) => c.skip_reason).join(','), ',,,', '空章都不跳过')
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, {
      confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true,
    })
    assertEqual(conf.status, 201, `确认 HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
    const detail = await waitRun(conf.json.run.run_id)
    assertEqual(detail.run.status, 'EXPORT_READY', `运行状态 ${detail.run.status}/${detail.run.failure_code || ''}`)
    const titles = detail.run.plan.chapters.map((c) => c.title)
    assertEqual(titles.join(','), '甲一,甲二,乙一,乙二', `确认选章（run.plan）应为阅读顺序（实际 ${titles.join(',')}）`)
    assertEqual(detail.run.plan.chapters.map((c) => c.index).join(','), '1,2,3,4', '1 基章序')
    return `两卷各两章 position 1/2：估算预览=${preview.map((c) => c.title).join(',')}，run.plan=${titles.join(',')}`
  })

  // ── NS-043 真实 HTTP 链路（true / false）─────────────────────────────────
  await step('NS-043 真实链路：enter_export_ready=false → COMPLETED（锁释放/事件一致/只提交一次）；true → EXPORT_READY', async () => {
    const widFalse = await makeNewWizard({ title: '直达完成之书', configId: configA, totalChapters: 1, enterExportReady: false, apiCallLimit: 10 })
    const estF = await api('POST', `/api/one-click-book/wizard/${widFalse}/estimate`)
    assertEqual(estF.status, 200, 'estimate(false)')
    const cF = await api('POST', `/api/one-click-book/wizard/${widFalse}/confirm`, { confirmed: true, consent_hash: estF.json.consent.hash })
    assertEqual(cF.status, 201, `confirm(false) HTTP ${cF.status} ${cF.text.slice(0, 300)}`)
    const runF = cF.json.run.run_id
    const detailF = await waitRun(runF)
    assertEqual(detailF.run.status, 'COMPLETED', `false → COMPLETED（实际 ${detailF.run.status}:${detailF.run.failure_code || ''}:${detailF.run.failure_message || ''}）`)
    assertEqual(detailF.run.failure_code || null, null, '无失败码（不是 INVALID_RUN_TRANSITION/BLOCKED）')
    assert(detailF.run.finished_at, '完成时间已写')
    const completedEvent = detailF.events.filter((e) => e.type === 'completed')
    assertEqual(completedEvent.length, 1, '完成事件恰 1 条')
    assertEqual(completedEvent[0].payload.finished_at, detailF.run.finished_at, '完成时间与事件一致')
    assertEqual(detailF.progress.chapters_done, 1, '已提交 1 章')
    const commitSteps = detailF.steps.filter((s) => s.step === 'COMMIT' && s.status === 'DONE')
    assertEqual(commitSteps.length, 1, 'COMMIT DONE 恰 1 步（只提交一次）')
    assertEqual(commitSteps[0].attempt, 1, 'COMMIT attempt=1')
    // 1 章：蓝图 + 正文 + 状态/设定抽取（服务端题材通道启用时引擎仍跑一次抽取）= 3 次调用
    assertEqual(detailF.usage.calls, 3, `1 章调用数（蓝图+正文+抽取，实际 ${detailF.usage.calls}）`)
    // 活动锁释放：该作品 active_work_id 为空；同一作品可立刻再建运行
    const locked = withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM ocb_runs WHERE work_id = ? AND active_work_id IS NOT NULL').get(detailF.run.work_id).n)
    assertEqual(locked, 0, '活动作品锁已释放')
    // true 对照
    const widTrue = await makeNewWizard({ title: '导出准备之书', configId: configA, totalChapters: 1, enterExportReady: true, apiCallLimit: 10 })
    const estT = await api('POST', `/api/one-click-book/wizard/${widTrue}/estimate`)
    assertEqual(estT.status, 200, 'estimate(true)')
    const cT = await api('POST', `/api/one-click-book/wizard/${widTrue}/confirm`, { confirmed: true, consent_hash: estT.json.consent.hash })
    assertEqual(cT.status, 201, `confirm(true) HTTP ${cT.status}`)
    const detailT = await waitRun(cT.json.run.run_id)
    assertEqual(detailT.run.status, 'EXPORT_READY', `true → EXPORT_READY（实际 ${detailT.run.status}:${detailT.run.failure_code || ''}）`)
    assertEqual(detailT.steps.filter((s) => s.step === 'COMMIT' && s.status === 'DONE').length, 1, 'COMMIT 只 1 次')
    assertEqual(detailT.events.filter((e) => e.type === 'completed').length, 0, 'true 不出现 completed 事件')
    return 'false：COMPLETED + 事件时间一致 + 锁释放 + COMMIT 一次；true：EXPORT_READY'
  })

  // ── NS-015 重启未决（放在最后：会重启服务）────────────────────────────────
  await step('NS-015 上限 1 在蓝图首段后杀进程重启：接收数仍 1、暂停核对、未决占额、核对只记一次、恢复后上限仍生效', async () => {
    const wid = await makeNewWizard({ title: '重启上限一之书', configId: configA, totalChapters: 1, apiCallLimit: 1, enterExportReady: true })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, 'estimate')
    // 让假提供商对首个蓝图请求只发第一段并保持连接
    const hold = (() => {
      let resolve
      const p = new Promise((r) => { resolve = r })
      provA().state.startedResolve = resolve
      return p
    })()
    provA().state.holdNext = true
    const before = provA().state.log.length
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
    const runId = conf.json.run.run_id
    await Promise.race([hold, sleep(20000)])
    assert(provA().state.holdClaimed, '前置：首个蓝图请求已到达假提供商并在途')
    assertEqual(provA().state.log.length - before, 1, '重启前接收 1 个请求')
    // 受控终止进程（在途请求未完成）
    await stopServer()
    assert(provA().state.holdClosed === true, '进程终止后提供商侧连接已关闭')
    // 同一数据目录重启
    await startServer()
    const waited = await (async () => {
      for (let i = 0; i < 50; i += 1) {
        const d = await api('GET', `/api/one-click-book/runs/${runId}`)
        if (d.status === 200 && d.json.run.status === 'PAUSED') return d.json
        await sleep(150)
      }
      return (await api('GET', `/api/one-click-book/runs/${runId}`)).json
    })()
    assertEqual(waited.run.status, 'PAUSED', `重启后应暂停核对（实际 ${waited.run.status}:${waited.run.failure_code || ''}）`)
    assertEqual(waited.run.failure_code, 'PENDING_RECONCILE', 'PENDING_RECONCILE')
    assertEqual(waited.reconcile_required, true, 'reconcile_required=true')
    assert(Array.isArray(waited.pending_attempts) && waited.pending_attempts.some((a) => a.state === 'UNRESOLVED'), '存在 UNRESOLVED 未决记录')
    assert(typeof waited.reconcile_hint === 'string' && waited.reconcile_hint.includes('reconcile'), 'UI 核对提示')
    const un = waited.pending_attempts.find((a) => a.state === 'UNRESOLVED')
    assert(Number(un.reserved_cost_micros) > 0, '未决保留预占金额')
    // 再等一会：不得自动重发（接收数仍为 1）
    await sleep(600)
    assertEqual(provA().state.log.length - before, 1, `重启后不得自动重发（接收数应仍为 1，实际 ${provA().state.log.length - before}）`)
    assertEqual(waited.usage.calls, 1, '调用次数仍为 1（上限不失效）')
    assertEqual(waited.usage.in_flight_calls, 0, '无残留 in-flight（已转 UNRESOLVED）')
    assertEqual(waited.usage.unresolved_calls, 1, '未决计数 1')
    assertEqual(Number(waited.usage.held_cost_micros) > 0, true, '未知成本占用额度')
    assertEqual(waited.progress.cost.status, 'unknown', '成本状态 unknown（未误标已知）')
    // 未核对前不得恢复
    const res1 = await api('POST', `/api/one-click-book/runs/${runId}/resume`, {})
    assertEqual(res1.status, 409, `未核对不得恢复（实际 ${res1.status}）`)
    assertEqual(res1.json.code, 'PENDING_ATTEMPTS_RECONCILE_REQUIRED', '恢复被拒错误码')
    // 作者核对：确认已发生并结算一次
    const rec1 = await api('POST', `/api/one-click-book/runs/${runId}/attempts/${un.call_id}/reconcile`, { decision: 'settled' })
    assertEqual(rec1.status, 200, `核对结算 HTTP ${rec1.status} ${rec1.text.slice(0, 200)}`)
    assertEqual(rec1.json.settled, true, '结算一次')
    const rec2 = await api('POST', `/api/one-click-book/runs/${runId}/attempts/${un.call_id}/reconcile`, { decision: 'settled' })
    assertEqual(rec2.status, 409, `重复核对被拒（实际 ${rec2.status}）`)
    assertEqual(rec2.json.code, 'ATTEMPT_STATE_INVALID', '重复核对错误码')
    const afterRec = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(afterRec.json.reconcile_required, false, '未决清零')
    assertEqual(afterRec.json.usage.calls, 1, '调用次数仍 1')
    assertEqual(afterRec.json.usage.unresolved_calls, 0, '无未决')
    assertEqual(afterRec.json.usage.unknown_cost_calls, 1, '费用仍未知（保留预占估算）')
    assertEqual(afterRec.json.progress.cost.status, 'unknown', '仍 unknown')
    // 核对后恢复：引擎重试蓝图 → 上限 1 仍生效（零新出站），转入 BLOCKED
    const res2 = await api('POST', `/api/one-click-book/runs/${runId}/resume`, {})
    assertEqual(res2.status, 200, `核对后恢复 HTTP ${res2.status} ${res2.text.slice(0, 200)}`)
    const final = await waitRun(runId, 30000, ['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'])
    assertEqual(final.run.status, 'BLOCKED', `恢复后应被上限拦住（实际 ${final.run.status}:${final.run.failure_code || ''}）`)
    assertEqual(final.run.failure_code, 'API_CALL_LIMIT_REACHED', '上限仍生效 API_CALL_LIMIT_REACHED')
    assertEqual(provA().state.log.length - before, 1, `全程接收端仍只有 1 个请求（实际 ${provA().state.log.length - before}）`)
    assertEqual(final.usage.calls, 1, '账本仍 1 条')
    return '重启：接收数仍 1 / PAUSED PENDING_RECONCILE / 未决占额 / 恢复被拒 / 核对只记一次 / 恢复后上限仍生效'
  })
} catch (e) {
  console.error(`✗ 套件异常：${e && e.stack || e}`)
  results.push({ name: 'suite', ok: false, error: e })
} finally {
  await stopServer()
  for (const p of providers) { try { p.server.close() } catch { /* ignore */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结论 */ }
}

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n审查整改 HTTP 端到端离线回归：通过 ${passed} / 未通过 ${failed}（共 ${results.length} 条，零计费）`)
if (failed) {
  console.log('未通过：' + results.filter((r) => !r.ok).map((r) => `${r.name}（${r.error && r.error.message}）`).join('；'))
  process.exitCode = 1
}
