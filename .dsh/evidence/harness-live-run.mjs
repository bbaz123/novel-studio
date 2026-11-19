#!/usr/bin/env node
/**
 * 一次性 Harness 真实联调（**会产生真实费用，默认不跑**）。
 *
 * 目的：证明一键成书的 `channel=harness` 真的走现有 `runHarnessTaskWithProgress`
 * + novel-writing 工具环境（而不是只测了注入的假实现）。
 *
 * 安全边界：
 *   · 使用隔离数据目录（.dsh/tmp/harness-live），不碰作者正式库；
 *   · NOVELSTUDIO_OV_DISABLED=1：不写作者 OpenViking 记忆；
 *   · budget_cny=2、api_call_limit=3、auto_propose_*=false、单章 350 字；
 *   · 只打印运行状态/用量结构，不打印 prompt、不打印凭据。
 *
 * 用法：node .dsh/evidence/harness-live-run.mjs
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'

const REPO = process.cwd()
const TMP = path.join(REPO, '.dsh', 'tmp', 'harness-live')
const DATA = path.join(TMP, 'data')
fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(DATA, { recursive: true })
const SERVER_LOG = path.join(REPO, '.dsh', 'evidence', 'harness-live-server.log')
fs.writeFileSync(SERVER_LOG, '')

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
}

const PORT = await freePort()
const BASE = `http://127.0.0.1:${PORT}`
let server = null
let serverLog = ''

async function api(method, pathname, body, timeout = 30000) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  if (!res.ok) {
    const err = new Error((json && json.error) || `HTTP ${res.status} ${text.slice(0, 200)}`)
    err.code = json && json.code
    err.status = res.status
    throw err
  }
  return json
}

function summaryOf(run, detail) {
  const usage = detail?.usage || {}
  return {
    run_id: run.run_id,
    work_id: run.work_id,
    status: run.status,
    stage: run.stage,
    failure_code: run.failure_code || null,
    failure_message: run.failure_message || null,
    chapters_done: detail?.progress?.chapters_done ?? null,
    chapters_total: detail?.progress?.chapters_total ?? null,
    calls: usage.calls ?? 0,
    cost: detail?.progress?.cost || null,
    committed: (detail?.steps || []).filter((s) => s.step === 'COMMIT' && s.status === 'DONE').length,
  }
}

try {
  server = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(PORT),
      NOVELSTUDIO_DATA_DIR: DATA,
      NOVELSTUDIO_OCB_ROOT: path.join(TMP, 'book-project'),
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      TEMP: path.join(REPO, '.dsh', 'tmp'),
      TMP: path.join(REPO, '.dsh', 'tmp'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', (c) => {
    serverLog = (serverLog + String(c)).slice(-60000)
    fs.appendFileSync(SERVER_LOG, String(c))
  })
  server.stderr.on('data', (c) => {
    serverLog = (serverLog + String(c)).slice(-60000)
    fs.appendFileSync(SERVER_LOG, String(c))
  })

  const readyStarted = Date.now()
  for (;;) {
    if (Date.now() - readyStarted > 45000) throw new Error(`服务未就绪\n${serverLog.slice(-3000)}`)
    try {
      const r = await api('GET', '/api/health')
      if (r.ready === true) break
    } catch (_) { /* 未就绪 */ }
    await sleep(250)
  }

  const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel: 'harness' })
  const wizardId = wiz.wizard.wizard_id
  const steps = [
    ['name', { title: 'Harness 联调样本', subtitle: '', genre: '悬疑', language: 'zh-CN', audience: '成人', premise: '深夜的旧车站有人等他', goal: '证明 Harness 通道可用' }],
    ['basis', { era: '近未来', geography: '沿海城市', society: '夜班车管制', rules: '旧站台只在末班车后开门', taboos: '不要回头', pov: '第三人称限知', person: '第三人称', scale: '短篇', total_chapters: 1, volumes: 1, words_min: 300, words_max: 400, allow_variance: true }],
    ['world', { entries: [{ title: '旧站台', content: '废弃地铁站，末班车后开门', keywords: '站台,末班车', priority: 80 }] }],
    ['cast', { entries: [{ name: '林川', aliases: '', identity: '记者', personality: '克制', goal: '查清旧站台', background: '跑社会新闻', status: '在职', faction: '报社', knowledge: '知道旧站台的传说', must_not_know: '谁在站台等他', relations: '' }] }],
    ['plot', {
      lines: [{ title: '主线', kind: 'main', goal: '进入旧站台', start: '拿到车票', midpoint: '进入站台', end: '看到登记簿', conflict: '有人不想让他查', foreshadow: '登记簿上的名字', payoff_chapter: '1' }],
      chapters: [{ index: 1, title: '末班车后', goal: '进入旧站台并看到登记簿', must_include: '车票', hook: '登记簿上的名字', target_words: 350 }],
    }],
    ['style', { narrative_style: '冷峻克制', syntax: '短句为主', dialogue_ratio: '30%', pace: '中速', banned_ai_phrases: '空气仿佛凝固', banned_words: '简直', keep_features: '具体细节', style_positive: '克制、具体', samples: '', auto_review: false, auto_repair: true, allow_partial_rewrite: true, author_intent: '不要煽情' }],
    ['automation', {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: false, auto_commit_events: false,
      auto_propose_memory: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 1, review_enabled: false,
      pause_near_budget: true, enter_export_ready: true,
      budget_cny: 2, api_call_limit: 3, words_hint: 350,
    }],
  ]
  for (const [step, data] of steps) {
    const r = await api('POST', `/api/one-click-book/wizard/${wizardId}/step`, { step, data })
    if (r.status && r.status >= 400) throw new Error(`步骤 ${step} 失败`)
  }
  const pre = await api('POST', `/api/one-click-book/wizard/${wizardId}/preflight`, {}, 60000)
  const est = await api('POST', `/api/one-click-book/wizard/${wizardId}/estimate`, {}, 60000)
  const confirm = await api('POST', `/api/one-click-book/wizard/${wizardId}/confirm`, {
    confirmed: true,
    consent_hash: est.consent.hash,
    accept_unpriced: est.estimate.status === 'unknown',
    accept_warnings: true,
  }, 120000)

  const runId = confirm.run.run_id
  const started = Date.now()
  let detail = null
  for (;;) {
    if (Date.now() - started > 20 * 60 * 1000) break
    detail = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`, undefined, 30000)
    const status = detail.run.status
    if (['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(status)) break
    await sleep(3000)
  }

  const run = detail ? detail.run : { run_id: runId, work_id: null, status: 'TIMEOUT', stage: '', failure_code: 'LIVE_TIMEOUT', failure_message: '20 分钟未结束' }
  const usage = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}/usage`, undefined, 30000).catch(() => null)
  const preview = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}/preview`, undefined, 30000).catch(() => null)
  const eventsText = JSON.stringify(detail?.events || [])
  const harnessCalls = (usage?.calls || []).filter((c) => c.channel === 'harness')
  const report = {
    ok: ['EXPORT_READY', 'COMPLETED'].includes(run.status) && harnessCalls.length >= 1,
    elapsed_ms: Date.now() - started,
    preflight: { verdict: pre?.preflight?.verdict, summary: pre?.preflight?.summary },
    estimate: {
      status: est?.estimate?.status, model: est?.estimate?.model,
      calls: est?.estimate?.calls, cost_cny: est?.estimate?.cost_cny,
      price_table_version: est?.estimate?.price_table_version,
    },
    run: summaryOf(run, detail),
    usage_summary: usage?.summary || null,
    harness_calls: harnessCalls.length,
    harness_providers: [...new Set(harnessCalls.map((c) => c.provider))],
    preview: preview?.summary || null,
    security: {
      key_leak: /sk-[A-Za-z0-9]{8,}/.test(eventsText),
      reasoning_content: eventsText.includes('reasoning_content'),
      prompt_field: eventsText.includes('"prompt":"'),
    },
    server_log_tail: serverLog.slice(-1200),
  }
  fs.writeFileSync(path.join(REPO, '.dsh', 'evidence', 'harness-live-report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exitCode = 2
} catch (e) {
  console.error('HARNESS_LIVE_FAILED:', e?.message || e)
  console.error(serverLog.slice(-3000))
  process.exitCode = 1
} finally {
  if (server) { try { server.kill('SIGTERM') } catch {} }
  await sleep(500)
  setTimeout(() => process.exit(process.exitCode || 0), 2000).unref()
}
