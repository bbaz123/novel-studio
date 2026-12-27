#!/usr/bin/env node
/**
 * 审查整改离线回归 · 一键成书 harness 成功路径（零计费、零真实 dsh）。
 *
 * 真启动隔离工坊（os.tmpdir() 独立数据目录 + 随机回环端口），把
 * NOVELSTUDIO_DSH_REPO 指向临时假 dsh 仓库、NOVELSTUDIO_DSH_BIN 指向临时 node shim：
 *   · 走产品真实链路 ocbAutopilotCallModel → ocbAutopilotCallHarness →
 *     runHarnessTaskWithProgress → spawn 子进程 → stdout 解析 → 引擎解析/门禁/提交/记账；
 *   · 子进程只回文本（如真实 dsh headless），不联网、不调用任何真实模型/凭证；
 *   · DSH_SETTINGS / NOVELSTUDIO_DSH_HOME 全部指向临时目录，不读写作者真实 ~/.dsh 配置。
 *
 * 覆盖：channel=harness 完成 1 章并提交正文；usage 未知时账本不伪造成 0/已知；
 * 预算与调用次数占用；草稿检查点/提交回执/预览证据；失败与不可用分支不回归。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-review-harness-'))
const DATA_DIR = path.join(TMP, 'data')
const OCB_ROOT = path.join(TMP, 'book-project')
const TMPDIR = path.join(TMP, 'tmp')
const FAKE_DSH_REPO = path.join(TMP, 'fake-dsh')
const FAKE_SHIM = path.join(FAKE_DSH_REPO, 'bin', 'fake-dsh.mjs')
const FAKE_BUILT_ENTRY = path.join(FAKE_DSH_REPO, 'apps', 'cli', 'lib', 'bin.js')
const FAKE_LOG = path.join(TMP, 'fake-dsh-calls.jsonl')
const FAKE_CONTROL = path.join(TMP, 'fake-dsh-control.json')
const DSH_HOME = path.join(TMP, 'dsh-home')
const DSH_SETTINGS = path.join(TMP, 'dsh-settings.yaml')
const UNAVAILABLE_REPO = path.join(TMP, 'no-such-dsh-repo')
for (const d of [DATA_DIR, OCB_ROOT, TMPDIR, path.dirname(FAKE_SHIM), path.dirname(FAKE_BUILT_ENTRY), path.join(DSH_HOME, 'profiles', 'novel'), UNAVAILABLE_REPO]) {
  fs.mkdirSync(d, { recursive: true })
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

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex')
}

// ── 临时假 dsh 仓库 + shim（模拟 headless dsh：读参数/stdin，stdout 回最终文本）──
fs.writeFileSync(path.join(FAKE_DSH_REPO, 'package.json'), JSON.stringify({
  name: 'fake-dsh-offline-fixture', version: '0.1.7-rc.1', private: true,
}))
fs.writeFileSync(FAKE_BUILT_ENTRY, '// fake built entry: never executed, NOVELSTUDIO_DSH_BIN points at the shim\n')
fs.writeFileSync(DSH_SETTINGS, [
  'agent-default-model:',
  '  provider: deepseek-official',
  '  model: deepseek-flash',
  '  reasoningEffort: high',
  '',
].join('\n'))
fs.writeFileSync(FAKE_CONTROL, JSON.stringify({ log: FAKE_LOG, mode: 'ok' }))
fs.writeFileSync(FAKE_SHIM, `
import fs from 'node:fs'
const control = JSON.parse(fs.readFileSync(process.env.FAKE_DSH_CONTROL, 'utf8'))
const args = process.argv.slice(2)
const last = args[args.length - 1] || ''
const stdinMode = last === '-'
const prompt = stdinMode ? fs.readFileSync(0, 'utf8') : last
const profileIdx = args.indexOf('--profile')
const patchIdx = args.indexOf('--patch')
const profile = profileIdx >= 0 ? (args[profileIdx + 1] || '') : ''
const patchPath = patchIdx >= 0 ? (args[patchIdx + 1] || '') : ''
let patchText = ''
try { if (patchPath) patchText = fs.readFileSync(patchPath, 'utf8') } catch {}
let stage = 'UNKNOWN'
if (prompt.startsWith('你是长篇小说的结构编辑')) stage = 'BLUEPRINT'
else if (prompt.startsWith('你是这部长篇小说作者')) stage = 'PROSE_GENERATION'
else if (prompt.startsWith('你是小说状态记录员')) stage = 'STATE_PROPOSALS'
const record = {
  at: new Date().toISOString(), stage, stdin: stdinMode, profile, patch_present: !!patchPath,
  patch_text: patchText.slice(0, 400), prompt_chars: prompt.length, mode: control.mode || 'ok',
  base_url: process.env.NOVELSTUDIO_BASE_URL || '',
  propose_mode: process.env.NOVELSTUDIO_PROPOSE_MODE || '',
  work_id: process.env.NOVELSTUDIO_WORK_ID || '',
  chapter_id: process.env.NOVELSTUDIO_CHAPTER_ID || '',
  cwd: process.cwd(),
}
fs.appendFileSync(control.log, JSON.stringify(record) + '\\n')
const mode = control.mode || 'ok'
if (mode === 'fail') { process.stderr.write('fake dsh: injected subprocess failure\\n'); process.exit(3) }
if (mode === 'empty') process.exit(0)
if (stage === 'BLUEPRINT') {
  process.stdout.write(JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 }))
} else if (stage === 'PROSE_GENERATION') {
  process.stdout.write(${JSON.stringify(SAFE_PROSE)})
} else if (stage === 'STATE_PROPOSALS') {
  process.stdout.write(JSON.stringify({ events: [], memory: '' }))
} else {
  process.stderr.write('fake dsh: unrecognized task prompt\\n')
  process.exit(4)
}
`)

function shimCalls() {
  try {
    return fs.readFileSync(FAKE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}
function setShimMode(mode) {
  fs.writeFileSync(FAKE_CONTROL, JSON.stringify({ log: FAKE_LOG, mode }))
}

const results = []
async function step(name, fn) {
  try { const detail = await fn(); results.push({ name, ok: true }); console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`) }
  catch (e) { results.push({ name, ok: false, error: e }); console.log(`✗ ${name}\n    ${e && e.stack || e}`) }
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

// 本地回环“假直连提供商”：harness 通道不应有任何请求落到这里（计数必须为 0）。
const providerHits = []
const provider = http.createServer((req, res) => {
  providerHits.push({ method: req.method, url: req.url })
  res.writeHead(500, { 'Content-Type': 'application/json' })
  res.end('{"error":{"message":"harness channel must not hit direct provider"}}')
})

let PORT = 0
let BASE = ''
let serverProcess = null
let serverLog = ''
async function api(method, pathname, body = null) {
  const res = await fetch(`${BASE}${pathname}`, {
    method, headers: { 'Content-Type': 'application/json' },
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
    await sleep(150)
  }
}
async function waitRun(runId, timeoutMs = 60000, wanted = ['EXPORT_READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED']) {
  const started = Date.now()
  let last = null
  for (;;) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`运行未在 ${timeoutMs}ms 内结束（最后状态 ${last && last.status}${last && last.failure_code ? ` / ${last.failure_code}` : ''}：${last && last.failure_message || ''}）`)
    }
    const r = await api('GET', `/api/one-click-book/runs/${encodeURIComponent(runId)}`)
    if (r.status !== 200 || !r.json) throw new Error(`读取运行失败：HTTP ${r.status} ${r.text.slice(0, 300)}`)
    last = r.json.run
    if (wanted.includes(last.status)) return r.json
    await sleep(120)
  }
}

function buildServerEnv(harnessAvailable) {
  const env = { ...process.env }
  for (const k of ['NOVELSTUDIO_DSH_REPO', 'NOVELSTUDIO_DSH_BIN', 'NOVELSTUDIO_DSH_HOME', 'DSH_HOME', 'DSH_SETTINGS',
    'NOVELSTUDIO_DSH_PROFILE', 'NOVELSTUDIO_DSH_LAUNCH', 'NOVELSTUDIO_OPENVIKING_PEER_ID', 'OPENVIKING_PEER_ID',
    'NOVELSTUDIO_BASE_URL']) delete env[k]
  return {
    ...env,
    PORT: String(PORT),
    NOVELSTUDIO_DATA_DIR: DATA_DIR,
    NOVELSTUDIO_OCB_ROOT: OCB_ROOT,
    NOVELSTUDIO_OV_DISABLED: '1',
    NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
    NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
    NOVELSTUDIO_DISABLE_PDF: '1',
    NOVELSTUDIO_OCB_DSH_REPAIR: '0',
    NOVELSTUDIO_DSH_HOME: DSH_HOME,
    DSH_SETTINGS,
    FAKE_DSH_CONTROL: FAKE_CONTROL,
    ...(harnessAvailable
      ? { NOVELSTUDIO_DSH_REPO: FAKE_DSH_REPO, NOVELSTUDIO_DSH_BIN: FAKE_SHIM }
      : { NOVELSTUDIO_DSH_REPO: UNAVAILABLE_REPO }),
    TEMP: TMPDIR, TMP: TMPDIR,
  }
}
async function startServer(harnessAvailable = true) {
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: REPO, env: buildServerEnv(harnessAvailable), stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProcess.stdout.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-60000) })
  serverProcess.stderr.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-60000) })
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

/** 新建一个已填到可估算的新作品向导（1 章）。 */
async function makeNewWizard({ title, configId = null, channel = 'harness', budgetCny = 2, apiCallLimit = 10, enterExportReady = true }) {
  const created = await api('POST', '/api/one-click-book/wizard', { mode: 'new', channel, ...(configId ? { config_id: configId } : {}) })
  if (created.status !== 201) throw new Error(`创建向导失败 ${created.status} ${created.text.slice(0, 200)}`)
  const id = created.json.wizard.wizard_id
  const steps = [
    ['name', { title, genre: '悬疑', language: 'zh-CN', premise: '记者追查旧站台' }],
    ['basis', { era: '近未来', total_chapters: 1, volumes: 1, words_min: 500, words_max: 600, allow_variance: true }],
    ['plot', {
      lines: [{ title: '主线', kind: 'main', goal: '查清旧站台' }],
      chapters: [{ index: 1, title: '第1章', goal: '第1章目标', must_include: '车票', hook: '钩子', target_words: 600 }],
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

let PROVIDER_PORT = 0

try {
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  PROVIDER_PORT = provider.address().port
  PORT = await freePort()
  BASE = `http://127.0.0.1:${PORT}`
  await startServer(true)

  let configId = 0
  let successRunId = ''

  // ── A. 无任何 api_configs/路由：harness 用 dsh 自身模型设置（model 空 → 估算 unknown）──
  await step('H1 预检：harness 可用但无任何配置 → estimate 200/unknown，未接受费用未知 409 零调用', async () => {
    const wid = await makeNewWizard({ title: 'harness 无配置之书', configId: null, channel: 'harness' })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.text.slice(0, 300)}`)
    assertEqual(est.json.channel.channel, 'harness', 'resolveChannel 给出 harness')
    assertEqual(est.json.channel.harness_available, true, 'harness_available=true')
    assertEqual(est.json.channel.route_source, 'harness-default', 'route_source=harness-default')
    assertEqual(est.json.estimate.model, '', 'harness 无配置时 model 为空（用 dsh 自身设置）')
    assertEqual(est.json.estimate.status, 'unknown', '估算状态 unknown（不伪造已知）')
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(conf.status, 409, `未接受费用未知必须 409（实际 ${conf.status}）`)
    assertEqual(conf.json.code, 'PRICE_UNKNOWN_ACK_REQUIRED', `错误码（实际 ${conf.json && conf.json.code}）`)
    assertEqual(usageRows(`wizard:${wid}`).length, 0, '被拒不产生账本行')
    assertEqual(shimCalls().length, 0, '被拒绝零 harness 子进程调用')
    const works = await api('GET', '/api/works')
    assertEqual(works.json.length, 0, '被拒未建作品')
    return 'estimate 200/unknown（route_source=harness-default）；未 accept_unpriced → 409 零调用'
  })

  await step('H2 channel=harness 无配置 + accept_unpriced：完成 1 章并提交正文（真实子进程链路）', async () => {
    const wid = await makeNewWizard({ title: 'harness 成功之书', configId: null, channel: 'harness' })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `estimate HTTP ${est.status}`)
    assertEqual(est.json.estimate.status, 'unknown', '无配置 estimate unknown')
    const before = shimCalls().length
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, {
      confirmed: true, consent_hash: est.json.consent.hash, accept_unpriced: true,
    })
    assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 400)}`)
    const runId = conf.json.run.run_id
    successRunId = runId
    const detail = await waitRun(runId)
    assertEqual(detail.run.status, 'EXPORT_READY', `运行状态 ${detail.run.status}/${detail.run.failure_code || ''}: ${detail.run.failure_message || ''}`)
    assertEqual(detail.run.channel, 'harness', 'run.channel=harness')
    assertEqual(detail.run.config_id, null, 'run.config_id=null')
    assertEqual(detail.run.model, '', 'run.model 为空（dsh 自身模型设置）')
    assertEqual(detail.run.consent.accepted_unpriced, true, 'run.consent.accepted_unpriced 落库（作者确认页接受位不得丢）')
    const calls = shimCalls().slice(before)
    assertEqual(calls.map((c) => c.stage).join(','), 'BLUEPRINT,PROSE_GENERATION,STATE_PROPOSALS', `子进程调用阶段（实际 ${calls.map((c) => c.stage).join(',')}）`)
    for (const c of calls) {
      assertEqual(c.base_url, BASE, '子进程 NOVELSTUDIO_BASE_URL 指向隔离实例')
      assertEqual(c.propose_mode, '1', '子进程 NOVELSTUDIO_PROPOSE_MODE=1')
      assertEqual(c.profile, 'novel', '子进程 --profile novel')
      assertEqual(c.work_id, String(detail.run.work_id), '子进程 NOVELSTUDIO_WORK_ID')
      assert(c.patch_present, '每任务 --patch 文件传入')
      assert(c.patch_text.includes("model: 'deepseek-flash'"), '--patch 来自临时 DSH_SETTINGS 的模型选择')
      assertEqual(c.cwd, path.dirname(FAKE_SHIM), '子进程 cwd 为假 dsh 目录，不是真实 harness')
    }
    const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    assertEqual(preview.status, 200, `preview HTTP ${preview.status} ${preview.text.slice(0, 200)}`)
    assertEqual(preview.json.summary.committed, 1, '提交 1 章')
    const ch = preview.json.chapters[0]
    assertEqual(ch.status, 'COMMITTED', '章节 COMMITTED')
    assertEqual(ch.is_formal, true, 'is_formal')
    assert(ch.content.includes('林川把车票压在掌心'), '预览正文来自 harness 输出')
    assert(ch.sha256, '预览给出正文 sha256')
    return `EXPORT_READY；子进程 3 次（${calls.map((c) => c.stage).join('→')}）；正文已提交（${ch.chars} 字符）`
  })

  await step('H3 无配置账本不伪造费用：usage 未知 → actual/reserved/estimated 空、usage_available=0、成本 unknown', async () => {
    assert(successRunId, '依赖 H2')
    const rows = usageRows(successRunId)
    assertEqual(rows.length, 3, `调用账本 3 行（实际 ${rows.length}）`)
    for (const row of rows) {
      assertEqual(row.state, 'SETTLED', '已结算')
      assertEqual(Number(row.success), 1, '成功')
      assertEqual(row.channel, 'harness', '账本 channel=harness')
      assertEqual(row.provider, 'dsh (novel-writing)', '账本 provider')
      assertEqual(row.model, '', '账本 model 为空')
      assertEqual(Number(row.usage_available), 0, 'usage_available=0')
      assertEqual(row.usage_unknown_reason, 'PROVIDER_NO_USAGE', 'usage_unknown_reason')
      assertEqual(row.actual_cost_micros, null, 'actual_cost_micros 为空（绝不写 0）')
      assertEqual(row.reserved_cost_micros, null, '未定价预占为空（不伪造可证明的金额）')
      assertEqual(row.estimated_cost_micros, null, '估算为空（不伪造成 0 或精确已知）')
      assertEqual(row.error_code, 'USAGE_UNAVAILABLE', 'error_code 说明费用未知')
    }
    const detail = await waitRun(successRunId)
    assertEqual(detail.usage.calls, 3, 'usage.calls=3')
    assertEqual(detail.usage.succeeded, 3, 'usage.succeeded=3')
    assertEqual(detail.usage.failed, 0, 'usage.failed=0')
    assertEqual(detail.usage.unknown_cost_calls, 3, 'unknown_cost_calls=3')
    assertEqual(detail.usage.usage_missing_calls, 3, 'usage_missing_calls=3')
    assertEqual(detail.progress.cost.status, 'unknown', 'progress.cost.status=unknown')
    assertEqual(detail.progress.cost.actual_cny, null, 'progress.cost.actual_cny=null')
    assertEqual(detail.run.status, 'EXPORT_READY', '仍完成')
    return '3 行：usage_available=0 / actual=null / reserved=null / estimated=null / USAGE_UNAVAILABLE；cost unknown'
  })

  await step('H4 检查点与提交证据：草稿版本、PROSE 步骤、COMMIT 回执、ocb_commits、事件与决策', async () => {
    assert(successRunId, '依赖 H2')
    const detail = await waitRun(successRunId)
    const chapterId = detail.run.plan.chapters[0].chapter_id
    const byStep = (n) => detail.steps.find((s) => s.step === n)
    const prose = byStep('PROSE_GENERATION')
    const commit = byStep('COMMIT')
    assert(prose && prose.status === 'DONE', 'PROSE_GENERATION DONE')
    assert(commit && commit.status === 'DONE', 'COMMIT DONE')
    const commitDetail = commit.detail || {}
    const proseDetail = prose.detail || {}
    assert(commitDetail.text_sha256, `COMMIT detail.text_sha256（detail keys: ${Object.keys(commitDetail).join(',') || 'none'}；output_hash=${commit.output_hash || ''}）`)
    const draftId = Number(proseDetail.draft_id) || 0
    assert(draftId > 0, 'PROSE 步骤带 draft_id 检查点')
    const draftRow = withDb((db) => db.prepare('SELECT * FROM chapter_save_versions WHERE id = ?').get(draftId))
    assert(draftRow, 'chapter_save_versions 存在草稿检查点行')
    assert(String(draftRow.content || '').includes('林川把车票压在掌心'), '检查点里保存了候选正文')
    const chapterRow = withDb((db) => db.prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId))
    assert(String(chapterRow.content || '').includes('林川把车票压在掌心'), '章节正文已落库')
    const commits = withDb((db) => db.prepare('SELECT * FROM ocb_commits WHERE run_id = ?').all(successRunId))
    assertEqual(commits.length, 1, 'ocb_commits 恰 1 条回执')
    assertEqual(commits[0].chapter_id, chapterId, '回执绑定本章')
    assertEqual(commits[0].text_sha256, commitDetail.text_sha256, '回执 text_sha256 与 COMMIT 步骤一致')
    const preview = await api('GET', `/api/one-click-book/runs/${successRunId}/preview`)
    assertEqual(preview.status, 200, 'preview 200')
    assertEqual(commitDetail.text_sha256, sha256(SAFE_PROSE), '提交正文逐字等于假 dsh 的 stdout 输出')
    assertEqual(sha256(chapterRow.content), commitDetail.stored_sha256, '落库 HTML 哈希与提交回执一致')
    assertEqual(preview.json.chapters[0].sha256, commitDetail.stored_sha256, '预览 sha256 指向已落库正文')
    assertEqual(detail.run.last_checkpoint, 'EXPORT_READY', 'run.last_checkpoint')
    const committedEvents = detail.events.filter((e) => e.type === 'chapter_committed')
    assertEqual(committedEvents.length, 1, 'chapter_committed 事件 1 条')
    assert(detail.decisions.some((d) => d.decision === 'CHAPTER_COMMIT_AUTO'), '存在 CHAPTER_COMMIT_AUTO 决策')
    assertEqual(Number(commitDetail.draft_id) || 0, draftId, 'COMMIT 绑定同一 draft_id')
    assert(String(proseDetail.call_id || '').startsWith('call-'), 'PROSE 步骤记录 call_id')
    return `draft#${draftId} 检查点 + 正文落库 + ocb_commits 1 条 + COMMIT 回执 sha 与步骤一致`
  })

  // ── B. 建一个可用配置（唯一可用配置 → 自动路由到它，只提供模型名/价格口径；不应收到任何请求）──
  const cfg = await api('POST', '/api/api_configs', {
    name: 'fake-direct-provider', base_url: `http://127.0.0.1:${PROVIDER_PORT}`,
    api_key: 'sk-test-harness-offline', model: 'deepseek-flash', temperature: 0.8, max_tokens: 2048,
  })
  if (cfg.status !== 201) throw new Error(`创建假配置失败 ${cfg.status} ${cfg.text.slice(0, 200)}`)
  configId = cfg.json.id

  await step('H5 harness + 唯一可用配置（自动解析 model）：成功运行、pre-reserve 计入占用、actual 仍未知', async () => {
    const wid = await makeNewWizard({ title: 'harness 有配置成功之书', configId: null, channel: 'harness' })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.text.slice(0, 200)}`)
    assertEqual(est.json.channel.channel, 'harness', '通道仍是 harness（不因路由变 direct）')
    assertEqual(est.json.estimate.status, 'known', '有模型口径 → estimate known')
    assertEqual(est.json.estimate.model, 'deepseek-flash', 'estimate model')
    const before = shimCalls().length
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
    const runId = conf.json.run.run_id
    const detail = await waitRun(runId)
    assertEqual(detail.run.status, 'EXPORT_READY', `运行状态 ${detail.run.status}/${detail.run.failure_code || ''}: ${detail.run.failure_message || ''}`)
    assertEqual(detail.run.channel, 'harness', 'channel=harness')
    assertEqual(detail.run.model, 'deepseek-flash', 'run.model')
    assertEqual(shimCalls().length - before, 3, '子进程调用 3 次')
    const rows = usageRows(runId)
    assertEqual(rows.length, 3, '账本 3 行')
    let estimatedSum = 0
    for (const row of rows) {
      assertEqual(row.channel, 'harness', 'channel=harness')
      assertEqual(row.provider, 'dsh (novel-writing)', 'provider')
      assertEqual(row.model, 'deepseek-flash', 'model')
      assertEqual(Number(row.success), 1, 'success=1')
      assertEqual(Number(row.usage_available), 0, 'usage_available=0')
      assertEqual(row.usage_unknown_reason, 'PROVIDER_NO_USAGE', 'usage_unknown_reason')
      assertEqual(row.actual_cost_micros, null, 'actual null（未知，不写成精确已知）')
      assert(Number(row.reserved_cost_micros) > 0, '预占金额 > 0')
      assertEqual(Number(row.estimated_cost_micros), Number(row.reserved_cost_micros), '估算费用 = 预占估算')
      assertEqual(row.error_code, 'USAGE_UNAVAILABLE', 'error_code')
      estimatedSum += Number(row.estimated_cost_micros)
    }
    assertEqual(Number(detail.usage.unknown_cost_calls), 3, 'unknown_cost_calls=3')
    assertEqual(Number(detail.usage.usage_missing_calls), 3, 'usage_missing_calls=3')
    assertEqual(Number(detail.usage.unverified_cost_micros), estimatedSum, 'unverified_cost_micros 汇总')
    assertEqual(Number(detail.usage.spent_micros), estimatedSum, 'spent_micros 计入估算占用')
    assertEqual(detail.progress.cost.status, 'unknown', 'cost unknown')
    assertEqual(detail.progress.cost.actual_cny, null, 'actual_cny null')
    assert(Number(detail.progress.cost.spent_cny) > 0, 'spent_cny 计入占用')
    return `3 行 reserved=estimated>0（合计 ${estimatedSum} 微元）、actual=null、未知费用；EXPORT_READY`
  })

  await step('H6 失败分支：假 dsh 非零退出 → 失败入账（占次数、费用未知）且不提交正文', async () => {
    setShimMode('fail')
    try {
      const wid = await makeNewWizard({ title: 'harness 失败之书', configId, channel: 'harness' })
      const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
      assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.text.slice(0, 200)}`)
      assertEqual(est.json.estimate.status, 'known', '绑定模型后估算 known')
      const before = shimCalls().length
      const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
      assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
      const runId = conf.json.run.run_id
      const detail = await waitRun(runId)
      assertEqual(detail.run.status, 'BLOCKED', `应 BLOCKED（实际 ${detail.run.status}）`)
      assertEqual(detail.run.failure_code, 'MODEL_CALL_FAILED', `failure_code（实际 ${detail.run.failure_code}）`)
      assertEqual(shimCalls().length - before, 1, '失败只调用子进程 1 次')
      const rows = usageRows(runId)
      assertEqual(rows.length, 1, '失败尝试 1 行')
      assertEqual(Number(rows[0].success), 0, 'success=0')
      assertEqual(rows[0].state, 'SETTLED', '已结算')
      assertEqual(rows[0].channel, 'harness', 'channel=harness')
      assertEqual(rows[0].error_code, 'HARNESS_EXIT', 'error_code=HARNESS_EXIT')
      assertEqual(Number(rows[0].usage_available), 0, 'usage_available=0')
      assertEqual(rows[0].usage_unknown_reason, 'CALL_FAILED', 'usage_unknown_reason=CALL_FAILED')
      assertEqual(rows[0].actual_cost_micros, null, '失败尝试 actual 为空')
      assert(Number(rows[0].estimated_cost_micros) > 0, '失败尝试保留预占估算')
      const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
      assertEqual(preview.json.summary.committed, 0, '失败不提交正文')
      return '非零退出 → BLOCKED MODEL_CALL_FAILED；1 次调用 1 行失败账本（未知费用、保留预占）'
    } finally { setShimMode('ok') }
  })

  await step('H7 调用次数占用：harness 绑定模型、api_call_limit=1 → 第 2 次调用前被拦，零提交', async () => {
    const wid = await makeNewWizard({ title: 'harness 次数上限之书', configId, channel: 'harness', apiCallLimit: 1 })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.text.slice(0, 200)}`)
    const before = shimCalls().length
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
    const runId = conf.json.run.run_id
    const detail = await waitRun(runId)
    assertEqual(detail.run.status, 'BLOCKED', `应 BLOCKED（实际 ${detail.run.status}）`)
    assertEqual(detail.run.failure_code, 'API_CALL_LIMIT_REACHED', `failure_code（实际 ${detail.run.failure_code}）`)
    assertEqual(shimCalls().length - before, 1, '上限 1：只发出 1 次 harness 调用')
    const rows = usageRows(runId)
    assertEqual(rows.length, 1, '账本 1 行')
    assertEqual(Number(detail.usage.calls), 1, 'usage.calls=1')
    const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    assertEqual(preview.json.summary.committed, 0, '未提交正文')
    return '上限 1 → 蓝图 1 次后 API_CALL_LIMIT_REACHED；无提交'
  })

  await step('H8 预算占用：harness 绑定模型、预算 0.01 元不足以预占首调用 → BUDGET_REACHED 零子进程调用', async () => {
    const wid = await makeNewWizard({ title: 'harness 预算不足之书', configId, channel: 'harness', budgetCny: 0.01 })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.text.slice(0, 200)}`)
    const before = shimCalls().length
    const conf = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, { confirmed: true, consent_hash: est.json.consent.hash })
    assertEqual(conf.status, 201, `confirm HTTP ${conf.status} ${conf.text.slice(0, 300)}`)
    const runId = conf.json.run.run_id
    const detail = await waitRun(runId)
    assertEqual(detail.run.status, 'BLOCKED', `应 BLOCKED（实际 ${detail.run.status}）`)
    assertEqual(detail.run.failure_code, 'BUDGET_REACHED', `failure_code（实际 ${detail.run.failure_code}）`)
    assertEqual(shimCalls().length - before, 0, '预算不足零 harness 调用')
    assertEqual(usageRows(runId).length, 0, '预算不足无账本行')
    return '预算 0.01 → BUDGET_REACHED，零子进程调用零账本'
  })

  // 直连假提供商计数必须为 0（harness 通道不落到直连）
  await step('H9 全程零直连出站：本地回环假提供商收到 0 个请求', async () => {
    assertEqual(providerHits.length, 0, `harness 通道不应访问直连提供商（实际 ${providerHits.length} 次）`)
    return 'providerHits=0'
  })

  // ── 不可用分支：重启隔离实例，指向不存在 package.json 的假 dsh 目录 ──
  await stopServer()
  await startServer(false)

  await step('H10 harness 不可用：渠道选择 harness + 配置 → suggest 409（detail.reason=HARNESS_UNAVAILABLE），零子进程调用', async () => {
    const wid = await makeNewWizard({ title: 'harness 不可用之书', configId, channel: 'harness' })
    const before = shimCalls().length
    const hitsBefore = providerHits.length
    const s = await api('POST', `/api/one-click-book/wizard/${wid}/suggest`, { kind: 'world' })
    assertEqual(s.status, 409, `应 409（实际 ${s.status} ${s.text.slice(0, 200)}）`)
    assertEqual(s.json && s.json.code, 'NEEDS_CONFIG', `错误码（实际 ${s.json && s.json.code}）`)
    assertEqual(s.json && s.json.detail && s.json.detail.reason, 'HARNESS_UNAVAILABLE', `detail.reason（实际 ${s.json && s.json.detail && s.json.detail.reason}）`)
    assertEqual(shimCalls().length - before, 0, '零子进程调用')
    assertEqual(providerHits.length - hitsBefore, 0, '零直连出站')
    assertEqual(usageRows(`wizard:${wid}`).length, 0, '零账本行')
    return '409 NEEDS_CONFIG（detail.reason=HARNESS_UNAVAILABLE）；零子进程零出站零账本'
  })
} catch (e) {
  console.error(`✗ 套件异常：${e && e.stack || e}`)
  results.push({ name: 'suite', ok: false, error: e })
} finally {
  await stopServer()
  try { provider.close() } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结论 */ }
}

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n一键成书 harness 成功路径离线回归：通过 ${passed} / 未通过 ${failed}（共 ${results.length} 条，零计费）`)
if (failed) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ ${r.name}：${r.error && r.error.message}`)
  process.exitCode = 1
}
