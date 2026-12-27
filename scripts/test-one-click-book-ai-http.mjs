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
import { chapterDisplayTitle } from '../ai/one-click-book/export/chapter-headings.mjs'
import { readZip } from '../zip-reader.mjs'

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
function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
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
// 整书一致性审读（T3）测试模式：
//   pass      合法通过（verdict pass / 0 findings）
//   blocking  2 条阻断（blocker + major confirmed、跨章逐字引文）+ 1 条提示（minor hypothesis）+ 1 条伪造引文（应被剔除）
//   failing   审读请求返回 HTTP 500（模型调用失败：不重试、只 1 次）
//   too_large 普通正文请求返回逐章唯一的超长填充正文（每章 15050 字；4 章 = 60200 > 60000 → 审读 SKIPPED TOO_LARGE）
let bookAuditMode = 'pass'
let auditHold = null
let giantProseSeq = 0
function holdNextBookAudit() {
  let resolveStarted
  let resolveReleased
  const started = new Promise((resolve) => { resolveStarted = resolve })
  const released = new Promise((resolve) => { resolveReleased = resolve })
  const hold = {
    claimed: false, clientClosed: false, started, released,
    markStarted: () => resolveStarted(),
    release: () => resolveReleased(),
  }
  auditHold = hold
  return hold
}
async function waitFor(promise, ms, message) {
  return await Promise.race([
    promise,
    sleep(ms).then(() => { throw new Error(message || `超时 ${ms}ms`) }),
  ])
}
function uniqueGiantProse(chars, seed) {
  // 逐章唯一的填充正文：纯汉字池 + 线性同余伪随机；不含对白引号 / 默认惯性词 / 章末模板，
  // 且相邻章没有可重叠的 8 字片段（不触发 REPEATED_SCENE）。
  const pool = '林川老周旧站台灯管铁轨车门票根登记簿笔记本石阶立柱走廊风声铁楔铜印纸签冻土粮道钟声窗口泥缝木板砖墙灰烬寒气月光水面影子脚步钟表指针门缝粮袋布袋印泥铜锈水汽冷雾屋檐雨滴铁链锁扣砖缝'
  let x = (seed * 7919 + 104729) % 233280
  const next = () => {
    x = (x * 9301 + 49297) % 233280
    return pool[Math.floor((x / 233280) * pool.length) % pool.length]
  }
  let body = ''
  while (body.length < chars) body += next()
  body = body.slice(0, chars)
  const pars = []
  for (let i = 0; i < body.length; i += 300) pars.push(body.slice(i, i + 300))
  return pars.join('\n\n')
}
function fakeBookAuditOutput(user, mode) {
  const ids = [...String(user).matchAll(/chapter_id=(\d+)/g)].map((m) => Number(m[1]))
  const ch1 = ids[0] || 1
  const ch2 = ids[1] || ch1
  const q1 = '林川把车票压在掌心，纸边被汗浸软。'
  const q2 = '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。'
  if (mode === 'blocking') {
    return JSON.stringify({
      verdict: 'issues',
      summary: '发现车票归属与登记簿位置两类跨章冲突',
      findings: [
        {
          severity: 'blocker', confidence: 'confirmed', action: 'author_decide', scope: 'cross_chapter', topic: '物件归属',
          summary: '同一张车票在两章里的归属互相矛盾', why: '同一件物品不可能同时在两处',
          author_question: '车票究竟归谁？请选一套口径统一两章',
          options: ['以第五章为准：车票归林川', '以后段为准：车票归老周'],
          acceptance: '两章里车票的归属与持有人一致',
          must_keep: ['旧站台与夜班车的原始配置'],
          do_not_add: ['未经作者确认的第三张车票'],
          evidence: [{ chapter_id: ch1, quote: q1 }, { chapter_id: ch2, quote: q2 }],
        },
        {
          severity: 'major', confidence: 'confirmed', action: 'auto_fix', scope: 'cross_chapter', topic: '空间位置',
          summary: '登记簿的位置前后互斥', why: '同一本登记簿不可能同时出现在两处',
          evidence: [{ chapter_id: ch1, quote: q2 }, { chapter_id: ch2, quote: q1 }],
        },
        {
          severity: 'minor', confidence: 'hypothesis', topic: '称呼',
          summary: '称呼可能不一致（提示级）', why: '可能是有意保留的称呼差异',
          evidence: [{ chapter_id: ch1, quote: q1 }, { chapter_id: ch2, quote: q1 }],
        },
        {
          severity: 'major', confidence: 'confirmed', topic: '伪造证据',
          summary: '引文不在正文里（应被剔除）', why: '模型编造的引文',
          evidence: [{ chapter_id: ch1, quote: '这条引文不在任何章节正文里' }, { chapter_id: ch2, quote: '这条也不在正文里' }],
        },
      ],
    })
  }
  return JSON.stringify({ verdict: 'pass', summary: '未发现可举证的跨章冲突', findings: [] })
}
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
    if (user.includes('整书一致性审读员')) {
      if (bookAuditMode === 'failing') {
        // 审读模型调用失败（HTTP 500）：引擎/账本只能记 1 次调用、不重试。
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'fake audit provider down' } }))
        return
      }
      content = fakeBookAuditOutput(user, bookAuditMode)
    } else if (user.includes('状态记录员')) {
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
      content = bookAuditMode === 'too_large' ? uniqueGiantProse(15050, ++giantProseSeq) : SAFE_PROSE
    }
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
    const hold = auditHold
    if (hold && !hold.claimed && user.includes('整书一致性审读员')) {
      hold.claimed = true
      res.on('close', () => { if (!res.writableEnded) hold.clientClosed = true })
      hold.markStarted()
      hold.released.then(() => {
        if (hold.clientClosed || res.destroyed) return
        sendContent()
      })
      return
    }
    sendContent()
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
    // F016 残留：HTTP 导出断言（MD 有 ## heading、TXT 无「第 N 章 第 N 章」、DOCX/EPUB 题名恰一次）
    const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    const expectedHeadings = preview.json.chapters.map((c) => chapterDisplayTitle({ index: c.index, title: c.title }))
    assertEqual(expectedHeadings.length, 2, '两章预期章题')
    const recordByFormat = Object.fromEntries(r.json.formats.map((f) => [f.format, f]))
    const mdText = fs.readFileSync(recordByFormat.md.path, 'utf8')
    const txtText = fs.readFileSync(recordByFormat.txt.path, 'utf8')
    assertEqual(mdText.split('\n').filter((line) => line === '## 目录').length, 1, 'MD 保留 ## 目录')
    assertEqual(txtText.split('\n')[0], manifest.title, 'TXT 首行书名')
    assert(!txtText.startsWith(`${manifest.title}\n\n\n\n`), 'TXT 书名与第一章之间只留一个空行')
    for (const heading of expectedHeadings) {
      assertEqual(mdText.split('\n').filter((line) => line === `## ${heading}`).length, 1, `MD 每章一个 ## 章题：${heading}`)
      assertEqual(txtText.split('\n').filter((line) => line === heading).length, 1, `TXT 章题独占一行恰一次：${heading}`)
      assert(!txtText.includes(`${heading} ${heading}`), `TXT 不得叠成「${heading} ${heading}」`)
    }
    assert(!/第\s*\d+\s*章\s*第\s*\d+\s*章/.test(txtText), 'TXT 不得出现「第 N 章 第 N 章」')
    const docxXml = readZip(fs.readFileSync(recordByFormat.docx.path)).get('word/document.xml').toString('utf8')
    const epubEntries = readZip(fs.readFileSync(recordByFormat.epub.path))
    const epubNcx = epubEntries.get('OEBPS/toc.ncx').toString('utf8')
    for (const [i, heading] of expectedHeadings.entries()) {
      assertEqual(docxXml.split(escapeXml(heading)).length - 1, 1, `DOCX 题名恰一次：${heading}`)
      const xhtml = epubEntries.get(`OEBPS/chapter-${String(i + 1).padStart(3, '0')}.xhtml`).toString('utf8')
      assertEqual(xhtml.split(`<h1>${escapeXml(heading)}</h1>`).length - 1, 1, `EPUB 章节题名恰一次：${heading}`)
      assertEqual(epubNcx.split(`<text>${escapeXml(heading)}</text>`).length - 1, 1, `EPUB 目录题名恰一次：${heading}`)
    }
    // 导出门禁留痕：gates 增记 legacy/sourced/total 与限量 hits 摘要（只含 pattern/kind/count/sourced）
    for (const key of ['legacy_total', 'sourced_total', 'redline_total']) {
      assert(Number.isInteger(manifest.gates[key]) && manifest.gates[key] >= 0, `manifest.gates.${key} 必须是非负整数`)
    }
    assertEqual(manifest.gates.redline_total, manifest.gates.legacy_total + manifest.gates.sourced_total, 'redline_total = legacy_total + sourced_total')
    assertEqual(manifest.gates.redline_scan_mode, 'per_chapter', 'manifest.gates.redline_scan_mode')
    assertEqual(manifest.gates.redline_chapters_scanned, 2, 'manifest.gates.redline_chapters_scanned')
    assert(Array.isArray(manifest.gates.redline_hits), 'manifest.gates.redline_hits 必须为数组')
    for (const hit of manifest.gates.redline_hits) {
      assertEqual(Object.keys(hit).sort().join(','), 'count,kind,pattern,sourced', 'redline_hits 字段白名单 pattern/kind/count/sourced')
      assert(typeof hit.count === 'number' && hit.count > 0, 'redline_hits 计数为正整数')
    }
    const detail = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(detail.json.run.status, 'COMPLETED', '导出后 COMPLETED')
    assertEqual(detail.json.exports.length, 4, '导出记录 4 条')
    // 部分重导出合并：只重导 md → 清单保留其余同正文格式记录，deliverable_hash 不变，导出记录不重复追加。
    const partial = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(partial.status, 200, `部分重导出 HTTP ${partial.status} ${partial.text.slice(0, 300)}`)
    assertEqual(partial.json.formats.length, 4, '合并后清单仍有 4 种格式（含保留的旧格式）')
    assert(Array.isArray(partial.json.batch_formats) && partial.json.batch_formats.join(',') === 'md', 'batch_formats 只记本次请求')
    assertEqual(partial.json.produced_formats.join(','), 'md', 'produced_formats 只记本次实际产出')
    assertEqual(partial.json.deliverable_hash, r.json.deliverable_hash, '同正文部分重导出不改变交付 hash')
    const manifest2 = JSON.parse(fs.readFileSync(partial.json.manifest_path, 'utf8'))
    assertEqual(manifest2.formats.length, 4, '清单合并保留旧格式')
    assertEqual(manifest2.formats.find((f) => f.format === 'md').sha256, recordByFormat.md.sha256, 'md 记录更新为本次产物')
    assert(manifest2.merged_previous_formats.includes('txt') && manifest2.merged_previous_formats.includes('docx')
      && manifest2.merged_previous_formats.includes('epub'), '合并来源可辨（txt/docx/epub 来自旧清单）')
    assert(manifest2.unsupported.some((u) => u.kind === 'pdf'), '旧 unsupported 记录保留')
    const detail2 = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(detail2.json.exports.length, 5, '导出记录只追加本次实际产出的 1 条（4+1）')
    return `4 格式 / PDF 不支持已登记 / MD ## 章题 / TXT 无叠号 / DOCX/EPUB 题名恰一次 / gates 分项 / 部分重导出合并 / ${manifest.deliverable_hash.slice(0, 12)}…`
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

  await step('E21 真实 HTTP 导出门禁：legacy 2 放行 / +1→3 阻断、sourced 仅提示、force/override/skip_redline 无效、409 留痕、显式 override 写 manifest/决策', async () => {
    const runInfo = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(runInfo.status, 200, '读取 E7 run')
    assertEqual(runInfo.json.run.status, 'COMPLETED', 'E7 run 为 COMPLETED（可重导出）')
    const workId = withDb((testDb) => Number(testDb.prepare('SELECT work_id FROM ocb_runs WHERE run_id = ?').get(runId)?.work_id) || 0)
    assert(workId > 0, 'E7 run 必须绑定作品')
    const preview = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    const chapter1Title = preview.json.chapters[0].title
    assert(chapter1Title, '第一章标题')
    // 工作级 legacy 规则（无 catalog_key → sourced=false）：
    //   · '林川把车票' 两章各 1 次 → legacy 2
    //   · 种子 sourced 正则「不是…而是」两章各 1 次 → sourced 2
    // 合计 total 4：旧口径 total≥3 会拦，新口径仅 legacy≥3 阻断 → 应 200。
    withDb((testDb) => {
      testDb.prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, ?, ?, ?, ?, 1)')
        .run(workId, 'word', '林川把车票', 'E21 legacy 规则', '')
    })
    let exportRows = Number(runInfo.json.exports?.length) || 0
    let r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 200, `legacy 2 + sourced 2 应放行（实际 ${r.status} ${r.text.slice(0, 400)}）`)
    exportRows += 1
    let manifest = JSON.parse(fs.readFileSync(r.json.manifest_path, 'utf8'))
    assertEqual(manifest.gates.legacy_total, 2, 'legacy 2（旧 total=4 不再误拦）')
    assertEqual(manifest.gates.sourced_total, 2, '种子 sourced 规则 2 处仅提示')
    assertEqual(manifest.gates.redline_total, 4, 'total 仍如实记录 4')
    assertEqual(manifest.gates.redline_scan_mode, 'per_chapter')
    assert(!('redline_override' in manifest.gates), '未 override 不写 redline_override')

    // 再加 1 条只在第一章命中的 legacy 规则（章题前缀 '# <title>' 只出现在第 1 章扫描文本）：
    // legacy 3 + sourced 2 = total 5 → 409 EXPORT_REDLINE_BLOCKED。
    withDb((testDb) => {
      testDb.prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled) VALUES (?, ?, ?, ?, ?, 1)')
        .run(workId, 'word', `# ${chapter1Title}`, 'E21 legacy 规则 2', '')
    })
    r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 409, `legacy 3 必须 409（实际 ${r.status} ${r.text.slice(0, 300)}）`)
    assertEqual(r.json.code, 'EXPORT_REDLINE_BLOCKED')
    assertEqual(r.json.detail.legacy_total, 3)
    assertEqual(r.json.detail.sourced_total, 2)
    assertEqual(r.json.detail.total, 5)
    assertEqual(r.json.detail.threshold, 3)
    const detailHits = Array.isArray(r.json.detail.hits) ? r.json.detail.hits : []
    assertEqual(detailHits.length, 3, 'detail.hits 规则级摘要 3 条')
    for (const hit of detailHits) assertEqual(Object.keys(hit).sort().join(','), 'count,kind,pattern,sourced', 'detail.hits 字段白名单')
    const byPattern = (pattern, sourced) => detailHits.find((h) => h.pattern === pattern && h.sourced === sourced)
    assertEqual(byPattern('林川把车票', false)?.count, 2, 'legacy 林川把车票×2')
    assertEqual(byPattern(`# ${chapter1Title}`, false)?.count, 1, 'legacy 章题前缀×1')
    assertEqual(byPattern('不是[^。！？\\n]{1,24}而是', true)?.count, 2, 'sourced 正则×2 仅提示')
    assert(!r.text.includes('林川把车票压在掌心'), '响应 detail 不带命中示例正文')

    // 409 留痕：decisions 有 EXPORT_REDLINE_BLOCKED、events 有 export_blocked（code+计数，无正文/密钥）
    const afterBlocked = await api('GET', `/api/one-click-book/runs/${runId}`)
    const blockDecisions = afterBlocked.json.decisions.filter((d) => d.decision === 'EXPORT_REDLINE_BLOCKED')
    assert(blockDecisions.length >= 1, '409 必须写 EXPORT_REDLINE_BLOCKED 决策')
    const lastBlockDecision = blockDecisions[blockDecisions.length - 1]
    assert(lastBlockDecision.evidence_refs.includes('legacy_total:3'), '决策 evidence_refs 带 legacy_total:3')
    const blockEvents = afterBlocked.json.events.filter((e) => e.type === 'export_blocked')
    assert(blockEvents.length >= 1, '409 必须写 export_blocked 事件')
    const lastBlockEvent = blockEvents[blockEvents.length - 1]
    assertEqual(lastBlockEvent.payload.code, 'EXPORT_REDLINE_BLOCKED')
    assertEqual(lastBlockEvent.payload.legacy_total, 3)
    assertEqual(lastBlockEvent.payload.sourced_total, 2)
    assert(!JSON.stringify(lastBlockEvent.payload).includes('林川把车票压在掌心'), '事件 payload 不带正文')
    assert(!JSON.stringify(lastBlockEvent.payload).includes('sk-test-secret'), '事件 payload 不带密钥')
    assertEqual(afterBlocked.json.exports.length, exportRows, '被拒后不新增导出记录')

    // 请求体未授权字段不得改变门禁结果
    r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'], force: true, override: true, skip_redline: true, bypass: true })
    assertEqual(r.status, 409, 'force/override/skip_redline 不得放行')
    assertEqual(r.json.code, 'EXPORT_REDLINE_BLOCKED')
    assertEqual((await api('GET', `/api/one-click-book/runs/${runId}`)).json.exports.length, exportRows, '未授权字段未产生导出')

    // override 非法：假确认/短理由/超长/缺理由 → 400 EXPORT_OVERRIDE_INVALID；不留覆盖决策
    for (const [override, reasonCode] of [
      [{ confirmed: false, reason: '作者已知 legacy 红线，决定保留原稿' }, 'OVERRIDE_CONFIRM_REQUIRED'],
      [{ confirmed: true, reason: ' 好 ' }, 'OVERRIDE_REASON_TOO_SHORT'],
      [{ confirmed: true, reason: '长'.repeat(501) }, 'OVERRIDE_REASON_TOO_LONG'],
      [{ confirmed: true }, 'OVERRIDE_REASON_REQUIRED'],
    ]) {
      r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'], redline_override: override })
      assertEqual(r.status, 400, `非法 override 必须 400（实际 ${r.status} ${r.text.slice(0, 200)}）`)
      assertEqual(r.json.code, 'EXPORT_OVERRIDE_INVALID')
      assertEqual(r.json.detail.reason_code, reasonCode)
    }
    const afterInvalid = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(afterInvalid.json.decisions.filter((d) => d.decision === 'EXPORT_REDLINE_OVERRIDDEN').length, 0, '非法 override 不得写覆盖决策')
    assertEqual(afterInvalid.json.exports.length, exportRows, '非法 override 不得产生导出')

    // override 绝不跳过 hash 门禁：已篡改的 existingRun 即便带合法 override 仍先被 hash 拒绝
    const tampered = await api('POST', `/api/one-click-book/runs/${existingRunId}/export`, { confirmed: true, formats: ['md'], redline_override: { confirmed: true, reason: '作者已知红线，决定保留原稿导出' } })
    assertEqual(tampered.status, 409, 'override 不得跳过 hash 门禁')
    assertEqual(tampered.json.code, 'EXPORT_HASH_MISMATCH')

    // 合法显式 override：二次确认 + 理由 → 200；manifest 写 override 摘要+理由，决策账本写 EXPORT_REDLINE_OVERRIDDEN
    const overrideReason = '  作者已知 3 处 legacy 红线，决定保留原稿导出  '
    r = await api('POST', `/api/one-click-book/runs/${runId}/export`, {
      confirmed: true, formats: ['md'], redline_override: { confirmed: true, reason: overrideReason },
    })
    assertEqual(r.status, 200, `合法 override 应导出成功（实际 ${r.status} ${r.text.slice(0, 400)}）`)
    exportRows += 1
    manifest = JSON.parse(fs.readFileSync(r.json.manifest_path, 'utf8'))
    const gate = manifest.gates
    assertEqual(gate.legacy_total, 3)
    assertEqual(gate.sourced_total, 2)
    assertEqual(gate.redline_total, 5)
    assert(gate.redline_override && typeof gate.redline_override === 'object', 'manifest.gates.redline_override 必须存在')
    assertEqual(gate.redline_override.reason, '作者已知 3 处 legacy 红线，决定保留原稿导出', 'override 理由 trim 后落 manifest')
    assert(gate.redline_override.at && !Number.isNaN(Date.parse(gate.redline_override.at)), 'override 时间 ISO')
    assertEqual(gate.redline_override.legacy_total, 3)
    assertEqual(gate.redline_override.sourced_total, 2)
    assertEqual(gate.redline_override.total, 5)
    assert(Array.isArray(gate.redline_override.hits) && gate.redline_override.hits.length === 3, 'override 摘要带限量 hits')
    assert(!JSON.stringify(gate).includes('林川把车票压在掌心'), 'manifest gates 不含正文')
    assert(!JSON.stringify(gate).includes('sk-test-secret'), 'manifest gates 不含密钥')
    const afterOverride = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(afterOverride.json.run.status, 'COMPLETED', 'override 后仍 COMPLETED')
    assertEqual(afterOverride.json.exports.length, exportRows, 'override 导出新增 1 条导出记录')
    const overrideDecisions = afterOverride.json.decisions.filter((d) => d.decision === 'EXPORT_REDLINE_OVERRIDDEN')
    assertEqual(overrideDecisions.length, 1, '决策账本恰 1 条 EXPORT_REDLINE_OVERRIDDEN')
    assertEqual(overrideDecisions[0].reason, '作者已知 3 处 legacy 红线，决定保留原稿导出', '决策理由=作者理由')
    for (const ref of ['legacy_total:3', 'sourced_total:2', 'redline_total:5', 'override_confirmed:true']) {
      assert(overrideDecisions[0].evidence_refs.includes(ref), `决策 evidence_refs 含 ${ref}`)
    }
    const startedEvents = afterOverride.json.events.filter((e) => e.type === 'export_started')
    assert(startedEvents.some((e) => e.payload?.redline_override?.reason === overrideDecisions[0].reason), 'export_started 事件标记 override')
    assertEqual(r.json.redline_override?.reason, overrideDecisions[0].reason, '响应带 override 摘要')
    return 'legacy 2 放行 → +1 阻断；sourced 仅提示；未授权字段无效；409 留痕；override 写 manifest/决策/事件；hash 不可绕过'
  })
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
    assertEqual(off.estimate.calls.max, 5, `propose 关闭 max 调用数应为 5（基础 2 + 2 常规修复 + 1 例外修复；实际 ${off.estimate.calls.max}）`)
    assertEqual(on.estimate.calls.max, 7, `propose 开启 max 调用数应为 7（基础 3 + 纠错 1 + 2 常规修复 + 1 例外修复；实际 ${on.estimate.calls.max}）`)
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
      'MAX 费用 = 蓝图+正文 + 2 次提案形态（抽取+纠正）+ 3 次修复（2 常规 + 1 例外）',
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

  // ── 5. T3 整书一致性审读：运行 / 视图 / ack / 导出门禁（隔离实例 + 伪 provider，零计费）──
  const sameJsonT3 = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  function bookAuditPromptCount(log = providerLog) {
    return log.filter((x) => String(x.user || '').includes('整书一致性审读员')).length
  }
  async function makeBookAuditRun({
    title, auditMode = 'pass', auditEnabled = true, chapters = 2, chapterTargetWords = 600, automation = {},
  } = {}) {
    bookAuditMode = auditMode
    // 复位状态提案桩（前序 T5 用例把它留在了 eleven_ok 等模式）：默认 1 条事件 + memory，不触发纠正调用，
    // 这样每章固定 3 次调用（蓝图/正文/提案），审读 +1 次可被精确断言。
    proposalMode = 'default'
    canonRetryExtraction = 0
    giantProseSeq = 0
    const work = await api('POST', '/api/works', { title, description: `整书审读测试 ${auditMode}`, default_chapter_words: chapterTargetWords })
    assertEqual(work.status, 201, `建作品 HTTP ${work.status} ${work.text.slice(0, 200)}`)
    const workId = work.json.id
    const chapterIds = []
    for (let i = 1; i <= chapters; i += 1) {
      const ch = await api('POST', '/api/chapters', { work_id: workId, title: `第${i}章`, content: '', position: i - 1, target_words: chapterTargetWords })
      assertEqual(ch.status, 201, `建章 HTTP ${ch.status} ${ch.text.slice(0, 200)}`)
      chapterIds.push(ch.json.id)
      const saved = await api('PUT', `/api/chapters/${ch.json.id}`, { detail_json: JSON.stringify({ goal: `第${i}章目标：查清旧站台登记簿上的名字` }) })
      assertEqual(saved.status, 200, `写细纲 HTTP ${saved.status}`)
    }
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: workId, channel: 'direct', config_id: configId })
    assertEqual(wiz.status, 201, `建向导 HTTP ${wiz.status} ${wiz.text.slice(0, 200)}`)
    const wid = wiz.json.wizard.wizard_id
    const auto = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 1, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, budget_cny: 2, api_call_limit: 80, words_hint: chapterTargetWords,
      ...(auditEnabled ? { book_audit_enabled: true } : {}),
      ...automation,
    }
    const stepSave = await api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'automation', data: auto })
    assertEqual(stepSave.status, 200, `保存自动化 HTTP ${stepSave.status} ${stepSave.text.slice(0, 200)}`)
    assertEqual(stepSave.json.wizard.data.automation.book_audit_enabled === true, auditEnabled, 'automation.book_audit_enabled 持久化符合预期')
    if (!auditEnabled) assert(!('book_audit_enabled' in stepSave.json.wizard.data.automation), '未开启时 automation 不含 book_audit_enabled 键')
    const pre = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`)
    assertEqual(pre.status, 200, `预检 HTTP ${pre.status}`)
    await api('POST', `/api/one-click-book/wizard/${wid}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const est = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(est.status, 200, `估算 HTTP ${est.status} ${est.text.slice(0, 200)}`)
    assertEqual(est.json.consent.scope.flags.book_audit_enabled === true, auditEnabled, 'consent.flags.book_audit_enabled 符合预期')
    if (!auditEnabled) assert(!('book_audit_enabled' in est.json.consent.scope.flags), '未开启时 consent.flags 不含该键')
    const ok = await api('POST', `/api/one-click-book/wizard/${wid}/confirm`, {
      confirmed: true, consent_hash: est.json.consent.hash, accept_warnings: true, accept_placeholder_chapters: true,
    })
    assertEqual(ok.status, 201, `确认 HTTP ${ok.status} ${ok.text.slice(0, 300)}`)
    const runId = ok.json.run.run_id
    const detail = await waitRun(runId)
    return { runId, workId, wid, chapterIds, detail, estimate: est.json.estimate }
  }

  await step('T3-1 向导/估算/consent：整书审读仅开启时进形状；显式 false 清掉已存 true；估算 +1 次调用且关闭时旧值不变', async () => {
    const work = await api('POST', '/api/works', { title: '整书审读开关之书', description: '开关契约测试', default_chapter_words: 600 })
    assertEqual(work.status, 201, '建作品')
    const ch = await api('POST', '/api/chapters', { work_id: work.json.id, title: '第1章', content: '', position: 0, target_words: 600 })
    assertEqual(ch.status, 201, '建章')
    await api('PUT', `/api/chapters/${ch.json.id}`, { detail_json: JSON.stringify({ goal: '查清登记簿名字' }) })
    const wiz = await api('POST', '/api/one-click-book/wizard', { mode: 'existing', work_id: work.json.id, channel: 'direct', config_id: configId })
    const wid = wiz.json.wizard.wizard_id
    const baseAuto = {
      generate_empty_chapters: true, skip_existing_content: true, overwrite_existing_content: false,
      auto_propose_events: true, auto_propose_memory: false, auto_commit_events: false, auto_commit_memory: false,
      auto_repair: true, max_repairs_per_chapter: 2, review_enabled: false, pause_near_budget: true,
      enter_export_ready: true, budget_cny: 2, api_call_limit: 60, words_hint: 600,
    }
    const pre = await api('POST', `/api/one-click-book/wizard/${wid}/preflight`)
    assertEqual(pre.status, 200, '预检 HTTP')
    await api('POST', `/api/one-click-book/wizard/${wid}/preflight`, { accepted_warning_ids: pre.json.preflight.warning_ids || [] })
    const save = (extra) => api('POST', `/api/one-click-book/wizard/${wid}/step`, { step: 'automation', data: { ...baseAuto, ...extra } })
    // 未开启（旧调用：不带键）→ 形状不含键，估算旧口径
    let s = await save({})
    assertEqual(s.status, 200, '保存（不带键）')
    assert(!('book_audit_enabled' in s.json.wizard.data.automation), '旧调用：automation 不含键')
    const estOff = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(estOff.status, 200, `估算（关闭）HTTP ${estOff.status}`)
    assert(!('book_audit_enabled' in estOff.json.consent.scope.flags), '关闭：consent.flags 不含键')
    const offCalls = estOff.json.estimate.calls
    const offMax = Number(estOff.json.estimate.cost_micros.max)
    // 勾选 → true 写入 + 进 consent flags + 估算 +1 次调用
    s = await save({ book_audit_enabled: true })
    assertEqual(s.status, 200, '保存（开启）')
    assertEqual(s.json.wizard.data.automation.book_audit_enabled, true, '开启：automation 写 true')
    const estOn = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(estOn.status, 200, `估算（开启）HTTP ${estOn.status}`)
    assertEqual(estOn.json.consent.scope.flags.book_audit_enabled, true, '开启：consent.flags 含 true')
    assert(estOn.json.consent.hash !== estOff.json.consent.hash, '开启改变 consent hash')
    for (const k of ['p50', 'p90', 'max']) assertEqual(estOn.json.estimate.calls[k], offCalls[k] + 1, `估算 calls.${k} +1`)
    assert(Number(estOn.json.estimate.cost_micros.max) > offMax, '开启后估算费用增加')
    assert(estOn.json.estimate.tokens.input > estOff.json.estimate.tokens.input, '开启后估算 tokens 同步增加')
    // 取消勾选（显式 false）→ 必须真的清掉已存的 true，估算/hash 回到旧值
    s = await save({ book_audit_enabled: false })
    assertEqual(s.status, 200, '保存（取消勾选）')
    assert(!('book_audit_enabled' in s.json.wizard.data.automation), '显式 false 清掉已存的 true（normalized 输出不含键）')
    const estBack = await api('POST', `/api/one-click-book/wizard/${wid}/estimate`)
    assertEqual(estBack.status, 200, '估算（取消后）')
    assert(!('book_audit_enabled' in estBack.json.consent.scope.flags), '取消后 consent.flags 回到不含键')
    assertEqual(estBack.json.consent.hash, estOff.json.consent.hash, '取消后 consent hash 回到旧值')
    assertEqual(estBack.json.estimate.calls.max, offCalls.max, '取消后 calls 回到旧值')
    assertEqual(Number(estBack.json.estimate.cost_micros.max), offMax, '取消后费用回到旧值')
    return `关闭 calls.max=${offCalls.max}；开启 +1 且 hash 变；显式 false 清掉 true 并恢复旧值`
  })

  let blockingRun = null
  await step('T3-2 开启审读的阻断运行（伪 provider 返回阻断+提示+伪造引文）：恰 1 次额外调用、落步骤/决策、视图 done 且证据映射两侧章节、不改正文', async () => {
    const beforeLog = providerLog.length
    blockingRun = await makeBookAuditRun({ title: '审读阻断之书', auditMode: 'blocking', auditEnabled: true, chapters: 2, chapterTargetWords: 600 })
    const d = blockingRun.detail
    assertEqual(d.run.status, 'EXPORT_READY', `应完成（实际 ${d.run.status} / ${d.run.failure_code || ''} / ${d.run.failure_message || ''}）`)
    assertEqual(d.run.consent.flags.book_audit_enabled, true, 'consent.flags 记录开启')
    const auditReqs = bookAuditPromptCount(providerLog.slice(beforeLog))
    assertEqual(auditReqs, 1, `审读模型请求恰 1 次（实际 ${auditReqs}）`)
    assertEqual(d.usage.calls, 7, `2章×3 + 审读 1 = 7 次调用（实际 ${d.usage.calls}）`)
    const usage = await api('GET', `/api/one-click-book/runs/${blockingRun.runId}/usage`)
    const auditCalls = usage.json.calls.filter((c) => c.stage === 'BOOK_AUDIT')
    assertEqual(auditCalls.length, 1, 'usage 账本 1 条 BOOK_AUDIT')
    assertEqual(auditCalls[0].chapter_id, 0, 'usage chapter_id=0')
    assertEqual(auditCalls[0].retry_index, 0, '不重试')
    const step = d.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assert(step, '必须有 BOOK_AUDIT 步骤（chapter_id=0）')
    assertEqual(step.status, 'DONE', '步骤 DONE')
    assertEqual(step.detail.findings.length, 3, '3 条存活（伪造引文被剔除）')
    assertEqual(step.detail.dropped_count, 1, 'dropped_count=1')
    assertEqual(step.detail.findings[0].id, 'BA-1', '稳定 ID')
    assertEqual(step.detail.findings[0].blocking, true, 'BA-1 blocking')
    assertEqual(step.detail.findings[1].blocking, true, 'BA-2 blocking')
    assertEqual(step.detail.findings[2].blocking, false, 'BA-3 仅提示')
    assert(d.decisions.some((x) => x.decision === 'BOOK_AUDIT_RECORDED'), '决策账本记 BOOK_AUDIT_RECORDED')
    assert(!d.decisions.some((x) => String(x.decision).startsWith('BOOK_AUDIT_FAILED')), '不得记失败')
    const ba = d.book_audit
    assertEqual(ba.requested, true, '视图 requested true')
    assertEqual(ba.status, 'done', '视图 status done')
    assertEqual(ba.summary, step.detail.summary, '视图 summary')
    assertEqual(ba.audit_hash, step.detail.audit_hash, '视图 audit_hash')
    assertEqual(ba.content_hash, step.detail.content_hash, '视图 content_hash 与引擎审计时一致')
    assertEqual(ba.findings.length, 3, '视图 findings 3')
    const f0 = ba.findings[0]
    assertEqual(f0.id, 'BA-1', 'view id')
    assertEqual(f0.severity, 'blocker', 'view severity')
    assertEqual(f0.confidence, 'confirmed', 'view confidence')
    assertEqual(f0.topic, '物件归属', 'view topic')
    assertEqual(f0.blocking, true, 'view blocking')
    assertEqual(f0.confirmed, true, 'view confirmed')
    assertEqual(f0.acknowledged, false, 'view 初始未确认')
    assertEqual(f0.ack_note, '', 'view ack_note 空串')
    assertEqual(f0.acknowledged_at, '', 'view acknowledged_at 空串')
    assertEqual(f0.evidence.length, 2, 'view 证据 2 条')
    assertEqual(f0.evidence[0].chapter_id, blockingRun.chapterIds[0], '证据 chapter_id 第1章')
    assertEqual(f0.evidence[0].chapter_index, 1, '证据 chapter_index=1（1 起章序）')
    assertEqual(f0.evidence[0].chapter_title, '第1章', '证据 chapter_title=当前章节标题')
    assertEqual(f0.evidence[1].chapter_id, blockingRun.chapterIds[1], '证据 chapter_id 第2章')
    assertEqual(f0.evidence[1].chapter_index, 2, '证据 chapter_index=2')
    assertEqual(f0.evidence[1].chapter_title, '第2章', '证据 chapter_title 第2章')
    assert(sameJsonT3(ba.counts, { blocker: 1, major: 1, minor: 1, total: 3, blocking: 2, acknowledged: 0, unacknowledged_blockers: 2 }), `视图 counts（实际 ${JSON.stringify(ba.counts)}）`)
    // 审读只报告不改正文：preview 的 sha256 与提交步骤 stored_sha256 一致
    const preview = await api('GET', `/api/one-click-book/runs/${blockingRun.runId}/preview`)
    assertEqual(preview.json.summary.committed, 2, '2 章已提交')
    for (const c of preview.json.chapters) {
      const commit = d.steps.find((s) => Number(s.chapter_id) === Number(c.chapter_id) && s.step === 'COMMIT' && s.status === 'DONE')
      assertEqual(c.sha256, commit.detail.stored_sha256, `第 ${c.index} 章 preview sha256 与提交一致（审读未改正文）`)
      assert(c.content.includes('林川把车票压在掌心'), '正文仍是提交的正文')
    }
    return '1 次审读调用 / 步骤 DONE / 视图 done（3 findings、2 阻断未确认）/ 证据映射两侧章节 / 正文未改'
  })

  await step('T3-3 导出 409 白名单 → 理由/假 finding 拒绝 → 逐条 ack → 导出成功且 manifest.gates.book_audit 留痕（不含整章正文/密钥）', async () => {
    const runId = blockingRun.runId
    let r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 409, `未确认阻断必须 409（实际 ${r.status} ${r.text.slice(0, 200)}）`)
    assertEqual(r.json.code, 'EXPORT_AUTHOR_DECISION_REQUIRED', '错误码')
    const df = r.json.detail && r.json.detail.findings
    assert(Array.isArray(df) && df.length === 2, `detail.findings 只列未确认阻断项（实际 ${Array.isArray(df) ? df.length : typeof df}）`)
    assertEqual(df[0].id, 'BA-1', 'detail 首条 BA-1')
    assert(sameJsonT3(Object.keys(df[0]), ['id', 'severity', 'summary', 'why', 'evidence']), `detail findings 字段白名单（实际 ${Object.keys(df[0]).join(',')}）`)
    assertEqual(r.json.detail.counts.unacknowledged_blockers, 2, 'detail.counts.unacknowledged_blockers=2')
    assert(!r.text.includes('sk-test-secret'), 'detail 不含密钥')
    assert(!r.text.includes('林川把车票压在掌心，纸边被汗浸软。林川翻开'), 'detail 不含整章正文')
    const ack = (body) => api('POST', `/api/one-click-book/runs/${runId}/book-audit/ack`, body)
    let bad = await ack({ finding_id: 'BA-1', note: '' })
    assertEqual(bad.status, 400, '空理由 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_NOTE_INVALID', '空理由码')
    bad = await ack({ finding_id: 'BA-1', note: '   ' })
    assertEqual(bad.status, 400, '空白理由 400')
    bad = await ack({ finding_id: 'BA-1', note: ' 好 ' })
    assertEqual(bad.status, 400, 'trim 后 1 字 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_NOTE_INVALID', '短理由码')
    bad = await ack({ finding_id: 'BA-1', note: '长'.repeat(501) })
    assertEqual(bad.status, 400, '超 500 字 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_NOTE_INVALID', '长理由码')
    bad = await ack({ finding_id: 'BA-999', note: '已知并保留' })
    assertEqual(bad.status, 404, '假 finding 404'); assertEqual(bad.json.code, 'BOOK_AUDIT_FINDING_NOT_FOUND', '假 finding 码')
    const ok1 = await ack({ finding_id: 'BA-1', note: '  作者已知车票归属冲突，保留原稿  ' })
    assertEqual(ok1.status, 200, `ack BA-1 HTTP ${ok1.status} ${ok1.text.slice(0, 200)}`)
    assertEqual(ok1.json.ok, true, 'ack ok')
    assertEqual(ok1.json.finding_id, 'BA-1', 'finding_id')
    assertEqual(ok1.json.ack_note, '作者已知车票归属冲突，保留原稿', 'ack_note trim 后')
    assert(ok1.json.acknowledged_at, 'acknowledged_at 非空')
    assertEqual(ok1.json.book_audit.status, 'done', '刷新视图 done')
    assertEqual(ok1.json.book_audit.findings[0].acknowledged, true, '视图标已确认')
    assertEqual(ok1.json.book_audit.findings[0].ack_note, '作者已知车票归属冲突，保留原稿', '视图 ack_note')
    assertEqual(ok1.json.book_audit.findings[0].acknowledged_at, ok1.json.acknowledged_at, '视图时间与响应一致')
    assertEqual(ok1.json.book_audit.counts.acknowledged, 1, 'acknowledged 1')
    assertEqual(ok1.json.book_audit.counts.unacknowledged_blockers, 1, 'unacknowledged_blockers 1')
    const afterAck1 = await api('GET', `/api/one-click-book/runs/${runId}`)
    const ackDecisions = afterAck1.json.decisions.filter((x) => x.decision === 'BOOK_AUDIT_ACKNOWLEDGED')
    assertEqual(ackDecisions.length, 1, '决策账本 1 条 BOOK_AUDIT_ACKNOWLEDGED')
    assertEqual(ackDecisions[0].reason, '作者已知车票归属冲突，保留原稿', 'reason=note')
    assert(ackDecisions[0].evidence_refs.includes('finding:BA-1'), 'evidence_refs 带 finding:BA-1')
    assert(ackDecisions[0].evidence_refs.includes(`audit:${afterAck1.json.book_audit.audit_hash}`), 'evidence_refs 带 audit:<hash>')
    assert(ackDecisions[0].evidence_refs.includes(`content:${afterAck1.json.book_audit.content_hash}`), 'evidence_refs 带 content:<hash>')
    r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 409, '仍有一条未确认 → 409')
    assertEqual(r.json.detail.findings.length, 1, '只剩 BA-2')
    assertEqual(r.json.detail.findings[0].id, 'BA-2', '待确认 BA-2')
    const ok2 = await ack({ finding_id: 'BA-2', note: '已核实登记簿位置冲突，作者决定保留' })
    assertEqual(ok2.status, 200, `ack BA-2 HTTP ${ok2.status}`)
    r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md', 'txt'] })
    assertEqual(r.status, 200, `全部确认后导出成功（实际 ${r.status} ${r.text.slice(0, 300)}）`)
    assertEqual(r.json.formats.length, 2, 'md+txt 两种格式')
    const manifest = JSON.parse(fs.readFileSync(r.json.manifest_path, 'utf8'))
    const gate = manifest.gates && manifest.gates.book_audit
    assert(gate, 'manifest.gates.book_audit 必须存在')
    assertEqual(gate.status, 'done', 'gate.status done')
    assertEqual(gate.audit_hash, blockingRun.detail.book_audit.audit_hash, 'gate.audit_hash')
    assertEqual(gate.content_hash, blockingRun.detail.book_audit.content_hash, 'gate.content_hash')
    assert(sameJsonT3(gate.counts, { blocker: 1, major: 1, minor: 1, total: 3, blocking: 2, acknowledged: 2, unacknowledged_blockers: 0 }), `gate.counts（实际 ${JSON.stringify(gate.counts)}）`)
    assert(sameJsonT3(gate.acknowledged, [
      { finding_id: 'BA-1', note: '作者已知车票归属冲突，保留原稿' },
      { finding_id: 'BA-2', note: '已核实登记簿位置冲突，作者决定保留' },
    ]), `gate.acknowledged（实际 ${JSON.stringify(gate.acknowledged)}）`)
    const gateText = JSON.stringify(gate)
    assert(!gateText.includes('林川把车票压在掌心，纸边被汗浸软。林川'), 'gates 不含整章正文')
    assert(!gateText.includes('sk-test-secret'), 'gates 不含密钥')
    const done = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(done.json.run.status, 'COMPLETED', '导出后 COMPLETED')
    assertEqual(done.json.book_audit.status, 'done', '完成页视图仍 done')
    assertEqual(done.json.book_audit.counts.unacknowledged_blockers, 0, '完成页无未确认阻断')
    // TXT 章题走统一规则（T1）：题名自带章号时不叠加（不再出现“第 1 章 第1章”），每章题只出现一次
    const txtRec = r.json.formats.find((f) => f.format === 'txt')
    const txt = fs.readFileSync(txtRec.path, 'utf8')
    assertEqual(txt.split('第1章').length - 1, 1, 'TXT 第1章 题名恰出现一次')
    assertEqual(txt.split('第2章').length - 1, 1, 'TXT 第2章 题名恰出现一次')
    assert(!txt.includes('第 1 章 第1章') && !txt.includes('第1章 第1章'), 'TXT 不得叠加章题')
    return '409 白名单 → 理由/假 finding 拒绝 → 逐条 ack → 导出 200；manifest.gates.book_audit 留痕；TXT 章题唯一'
  })

  await step('T3-4 审读后正文被改：视图 stale、ack 409 BOOK_AUDIT_STALE、导出被既有 hash 门禁拒绝', async () => {
    const runId = blockingRun.runId
    const chId = blockingRun.chapterIds[0]
    const put = await api('PUT', `/api/chapters/${chId}`, { content: '<p>第一章正文被作者改写：车票归属改成了老周。</p>' })
    assertEqual(put.status, 200, `改正文 HTTP ${put.status}`)
    const detail = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(detail.json.book_audit.status, 'stale', '改正文后审读视图 stale')
    assertEqual(detail.json.book_audit.findings.length, 3, 'stale 仍给旧发现供回看')
    assertEqual(detail.json.book_audit.findings[0].acknowledged, true, '旧确认记录保留（历史事实）')
    const ack = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/ack`, { finding_id: 'BA-3', note: '作者已知并保留' })
    assertEqual(ack.status, 409, `stale ack 必须 409（实际 ${ack.status}）`)
    assertEqual(ack.json.code, 'BOOK_AUDIT_STALE', 'stale ack 错误码 BOOK_AUDIT_STALE')
    const r = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(r.status, 409, '改正文后导出 409')
    assertEqual(r.json.code, 'EXPORT_HASH_MISMATCH', '既有 hash 门禁在审读门禁之前')
    return 'stale 视图 / ack 409 BOOK_AUDIT_STALE / 导出 409 EXPORT_HASH_MISMATCH'
  })

  await step('T3-5 开启审读但模型调用失败：只 1 次调用不重试、步骤 FAILED、视图 failed 且导出不阻断、gates 如实记 failed', async () => {
    const beforeLog = providerLog.length
    const run = await makeBookAuditRun({ title: '审读失败之书', auditMode: 'failing', auditEnabled: true, chapters: 1, chapterTargetWords: 600 })
    const d = run.detail
    assertEqual(d.run.status, 'EXPORT_READY', `普通失败不把运行改成 BLOCKED（实际 ${d.run.status} / ${d.run.failure_code || ''}）`)
    assertEqual(bookAuditPromptCount(providerLog.slice(beforeLog)), 1, '审读请求恰 1 次（模型失败也不重试）')
    const usage = await api('GET', `/api/one-click-book/runs/${run.runId}/usage`)
    const auditCalls = usage.json.calls.filter((c) => c.stage === 'BOOK_AUDIT')
    assertEqual(auditCalls.length, 1, 'usage 1 条 BOOK_AUDIT（失败也记账）')
    assertEqual(auditCalls[0].retry_index, 0, 'retry_index=0')
    const step = d.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assertEqual(step.status, 'FAILED', '步骤 FAILED')
    assertEqual(step.detail.error_code, 'MODEL_CALL_FAILED', '短错误码 MODEL_CALL_FAILED')
    assert(d.decisions.some((x) => x.decision === 'BOOK_AUDIT_FAILED'), '决策记 BOOK_AUDIT_FAILED')
    const ba = d.book_audit
    assertEqual(ba.requested, true, 'requested true')
    assertEqual(ba.status, 'failed', '视图 failed')
    assert(ba.summary.includes('MODEL_CALL_FAILED'), 'summary 如实带错误码')
    assertEqual(ba.findings.length, 0, '无 findings')
    assertEqual(ba.audit_hash, '', '无 audit_hash')
    assertEqual(ba.counts.unacknowledged_blockers, 0, '无阻断项')
    const preview = await api('GET', `/api/one-click-book/runs/${run.runId}/preview`)
    assertEqual(preview.json.summary.committed, 1, '已提交章节保留')
    const exp = await api('POST', `/api/one-click-book/runs/${run.runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, `failed 导出不阻断（实际 ${exp.status} ${exp.text.slice(0, 200)}）`)
    const manifest = JSON.parse(fs.readFileSync(exp.json.manifest_path, 'utf8'))
    assertEqual(manifest.gates.book_audit.status, 'failed', 'manifest.gates.book_audit.status=failed')
    assertEqual(manifest.gates.book_audit.audit_hash, '', 'failed gates 无 audit_hash')
    assertEqual(manifest.gates.book_audit.acknowledged.length, 0, 'failed gates 无确认记录')
    assert(!JSON.stringify(manifest.gates.book_audit).includes('"pass"'), 'failed gates 不得写 pass')
    const ack = await api('POST', `/api/one-click-book/runs/${run.runId}/book-audit/ack`, { finding_id: 'BA-1', note: '已知并保留' })
    assertEqual(ack.status, 409, 'failed 状态 ack 拒绝')
    assertEqual(ack.json.code, 'BOOK_AUDIT_FINDING_NOT_FOUND', 'failed ack 错误码')
    return '1 次失败调用不重试 / 步骤 FAILED / 视图 failed / 导出 200 且 gates=failed / ack 拒绝'
  })

  await step('T3-6 已开启但正文超过 60000 字符：不调用审读、步骤 SKIPPED(TOO_LARGE)、视图 skipped 且导出不阻断', async () => {
    const beforeLog = providerLog.length
    const run = await makeBookAuditRun({ title: '审读过限之书', auditMode: 'too_large', auditEnabled: true, chapters: 4, chapterTargetWords: 15050 })
    const d = run.detail
    assertEqual(d.run.status, 'EXPORT_READY', `应完成（实际 ${d.run.status} / ${d.run.failure_code || ''} / ${d.run.failure_message || ''}）`)
    assertEqual(bookAuditPromptCount(providerLog.slice(beforeLog)), 0, '超限时不得发起审读模型请求')
    assertEqual(d.usage.calls, 12, `4章×3 = 12 次调用（实际 ${d.usage.calls}）`)
    const step = d.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assertEqual(step.status, 'SKIPPED', '步骤 SKIPPED')
    assertEqual(step.detail.code, 'TOO_LARGE', 'code TOO_LARGE')
    assert(step.detail.chars > 60000, `chars > 60000（实际 ${step.detail.chars}）`)
    assert(step.detail.summary.includes('TOO_LARGE'), 'summary 含 TOO_LARGE')
    assert(d.decisions.some((x) => x.decision === 'BOOK_AUDIT_SKIPPED'), '决策记 BOOK_AUDIT_SKIPPED')
    const ba = d.book_audit
    assertEqual(ba.requested, true, 'requested true')
    assertEqual(ba.status, 'skipped', '视图 skipped')
    assert(ba.summary.includes('TOO_LARGE'), '视图 summary 如实说明超限')
    assertEqual(ba.findings.length, 0, '无 findings')
    assertEqual(ba.audit_hash, '', '无 audit_hash')
    const preview = await api('GET', `/api/one-click-book/runs/${run.runId}/preview`)
    assertEqual(preview.json.summary.committed, 4, '4 章已提交保留')
    const exp = await api('POST', `/api/one-click-book/runs/${run.runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, `skipped 导出不阻断（实际 ${exp.status} ${exp.text.slice(0, 200)}）`)
    const manifest = JSON.parse(fs.readFileSync(exp.json.manifest_path, 'utf8'))
    assertEqual(manifest.gates.book_audit.status, 'skipped', 'gates.status=skipped')
    assertEqual(manifest.gates.book_audit.counts.total, 0, 'skipped gates counts.total=0')
    const ack = await api('POST', `/api/one-click-book/runs/${run.runId}/book-audit/ack`, { finding_id: 'BA-1', note: '已知并保留' })
    assertEqual(ack.status, 409, 'skipped 状态 ack 拒绝')
    assertEqual(ack.json.code, 'BOOK_AUDIT_FINDING_NOT_FOUND', 'skipped ack 错误码')
    return `4 章 ${step.detail.chars} 字符：0 次审读请求、SKIPPED(TOO_LARGE)、视图 skipped、导出 200 + gates skipped`
  })

  await step('T3-7 未开启审读（旧行为）：调用数/consent 形状不变，视图 not_requested，导出成功且 gates 如实记 not_requested', async () => {
    const beforeLog = providerLog.length
    const run = await makeBookAuditRun({ title: '未开启审读之书', auditMode: 'pass', auditEnabled: false, chapters: 1, chapterTargetWords: 600 })
    const d = run.detail
    assertEqual(d.run.status, 'EXPORT_READY', `未开启应照常完成（实际 ${d.run.status} / ${d.run.failure_code || ''}）`)
    assertEqual(bookAuditPromptCount(providerLog.slice(beforeLog)), 0, '未开启不得发起审读请求')
    assertEqual(d.usage.calls, 3, `1章×3 = 3 次调用（实际 ${d.usage.calls}）`)
    assert(!d.steps.some((s) => s.step === 'BOOK_AUDIT'), '未开启不得有 BOOK_AUDIT 步骤')
    assert(!d.decisions.some((x) => String(x.decision).startsWith('BOOK_AUDIT')), '未开启不得有 BOOK_AUDIT 决策')
    assert(!('book_audit_enabled' in d.run.consent.flags), '未开启 consent.flags 不含键')
    assert(sameJsonT3(d.book_audit, {
      requested: false, status: 'not_requested', summary: '', audit_hash: '', content_hash: '',
      findings: [], dropped_count: 0, truncated: false,
      counts: { blocker: 0, major: 0, minor: 0, total: 0, blocking: 0, acknowledged: 0, unacknowledged_blockers: 0 },
    }), `未开启视图必须如实 not_requested（实际 ${JSON.stringify(d.book_audit)}）`)
    const exp = await api('POST', `/api/one-click-book/runs/${run.runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, `未开启导出不阻断（实际 ${exp.status} ${exp.text.slice(0, 200)}）`)
    const manifest = JSON.parse(fs.readFileSync(exp.json.manifest_path, 'utf8'))
    assertEqual(manifest.gates.book_audit.status, 'not_requested', 'gates.status=not_requested')
    assertEqual(manifest.gates.book_audit.acknowledged.length, 0, '未开启无确认记录')
    return '未开启：0 次审读请求、3 次调用、无步骤/决策、视图 not_requested、导出 200 + gates not_requested'
  })

  // ── P1-2（证据报告 T3-5/T3-6）：作者决定 / 局部修订闭环 / 重新审读 ─────────────
  let decisionRun = null
  await step('T3-8 作者决定端点（P1-2）：405/403/400/404/409 校验 → defer 不解除 → author_decision(选方案)+keep → 导出 200 且 manifest.gates.book_audit 带 decisions/告警字段（不含正文/密钥）', async () => {
    decisionRun = await makeBookAuditRun({ title: '审读决定之书', auditMode: 'blocking', auditEnabled: true, chapters: 2, chapterTargetWords: 600 })
    const runId = decisionRun.runId
    const detail = decisionRun.detail
    assertEqual(detail.run.status, 'EXPORT_READY', `应完成（实际 ${detail.run.status} / ${detail.run.failure_code || ''}）`)
    const ba = detail.book_audit
    assertEqual(ba.status, 'done', '视图 done')
    const f1 = ba.findings.find((f) => f.id === 'BA-1')
    const f2 = ba.findings.find((f) => f.id === 'BA-2')
    assert(f1 && f2, '前置：BA-1/BA-2 存在')
    // 视图透传 v2 字段
    assertEqual(f1.action, 'author_decide', '视图透传 action')
    assertEqual(f1.scope, 'cross_chapter', '视图透传 scope')
    assertEqual(f1.author_question, '车票究竟归谁？请选一套口径统一两章', '视图透传 author_question')
    assert(sameJsonT3(f1.options, ['以第五章为准：车票归林川', '以后段为准：车票归老周']), `视图透传 options（实际 ${JSON.stringify(f1.options)}）`)
    assertEqual(f1.acceptance, '两章里车票的归属与持有人一致', '视图透传 acceptance')
    assert(sameJsonT3(f1.must_keep, ['旧站台与夜班车的原始配置']), '视图透传 must_keep')
    assert(sameJsonT3(f1.do_not_add, ['未经作者确认的第三张车票']), '视图透传 do_not_add')
    assertEqual(f1.weak, false, '视图 weak=false')
    assertEqual(f1.decision, null, '初始没有决定')
    assertEqual(f2.action, 'auto_fix', 'BA-2 action=auto_fix')
    assertEqual(ba.model_verdict, 'issues', '视图透传 model_verdict')
    assertEqual(ba.issue_without_findings, false, '视图透传 issue_without_findings')
    assertEqual(ba.dropped_count, 1, '视图保留 dropped_count')
    const auditHash = ba.audit_hash
    const contentHash = ba.content_hash
    const post = (sub, body, headers) => api('POST', `/api/one-click-book/runs/${runId}/book-audit/${sub}`, body, headers)
    // 405：GET 三个 P1-2 端点
    for (const sub of ['decision', 'repair', 'reaudit']) {
      const g = await api('GET', `/api/one-click-book/runs/${runId}/book-audit/${sub}`)
      assertEqual(g.status, 405, `GET ${sub} 必须 405（实际 ${g.status}）`)
    }
    // 403：模型通道 / 跨源写
    let r = await post('decision', { finding_id: 'BA-1', audit_hash: auditHash, content_hash: contentHash, decision: 'keep', note: '作者决定保留' }, { 'X-Novel-Agent': '1' })
    assertEqual(r.status, 403, '模型通道 X-Novel-Agent 必须 403')
    r = await post('decision', { finding_id: 'BA-1', audit_hash: auditHash, content_hash: contentHash, decision: 'keep', note: '作者决定保留' }, { Origin: 'http://evil.example' })
    assertEqual(r.status, 403, '跨源写必须 403')
    const base = { finding_id: 'BA-1', audit_hash: auditHash, content_hash: contentHash, decision: 'keep' }
    // 400：note / decision
    let bad = await post('decision', { ...base, note: ' ' })
    assertEqual(bad.status, 400, '空理由 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_NOTE_INVALID')
    bad = await post('decision', { ...base, note: '长'.repeat(501) })
    assertEqual(bad.status, 400, '超 500 字 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_NOTE_INVALID')
    bad = await post('decision', { ...base, decision: 'nope', note: '作者决定保留' })
    assertEqual(bad.status, 400, '未知决定 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_DECISION_INVALID')
    // 404：不存在 finding
    bad = await post('decision', { ...base, finding_id: 'BA-999', note: '作者决定保留' })
    assertEqual(bad.status, 404, '假 finding 404'); assertEqual(bad.json.code, 'BOOK_AUDIT_FINDING_NOT_FOUND')
    // 409：哈希不符（stale）
    bad = await post('decision', { ...base, audit_hash: 'deadbeef', note: '作者决定保留' })
    assertEqual(bad.status, 409, '哈希不符 409'); assertEqual(bad.json.code, 'BOOK_AUDIT_STALE'); assertEqual(bad.json.detail.reason, 'HASH_MISMATCH')
    // 400：option 校验（author_decision 必须带合法 option；author_decide 的 fix 也必须有方案）
    bad = await post('decision', { ...base, decision: 'author_decision', note: '选定口径' })
    assertEqual(bad.status, 400, '缺 option_id 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_OPTION_INVALID')
    bad = await post('decision', { ...base, decision: 'author_decision', option_id: 'opt-9', note: '选定口径' })
    assertEqual(bad.status, 400, '越界 option 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_OPTION_INVALID')
    bad = await post('decision', { ...base, decision: 'fix', note: '按方案局部修订' })
    assertEqual(bad.status, 400, 'author_decide 的 fix 缺方案 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_OPTION_INVALID')
    // defer 不解除阻断
    let dec = await post('decision', { ...base, finding_id: 'BA-2', decision: 'defer', note: '暂缓处理待作者复核' })
    assertEqual(dec.status, 200, `defer HTTP ${dec.status} ${dec.text.slice(0, 200)}`)
    let d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.counts.unacknowledged_blockers, 2, 'defer 不解除阻断（仍 2 条未处理）')
    let exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 409, 'defer 后导出仍 409'); assertEqual(exp.json.code, 'EXPORT_AUTHOR_DECISION_REQUIRED')
    // author_decision 选方案 opt-2 → 解除 BA-1 阻断
    dec = await post('decision', { ...base, decision: 'author_decision', option_id: 'opt-2', note: '以后段为准：车票归老周' })
    assertEqual(dec.status, 200, `author_decision HTTP ${dec.status} ${dec.text.slice(0, 200)}`)
    assertEqual(dec.json.decision.decision, 'author_decision', '响应 decision=author_decision')
    assertEqual(dec.json.decision.option_id, 'opt-2', '响应 option_id=opt-2')
    assertEqual(dec.json.decision.note, '以后段为准：车票归老周', '响应 note')
    assertEqual(dec.json.book_audit.findings.find((f) => f.id === 'BA-1').decision.decision, 'author_decision', '视图 finding.decision 已更新')
    assertEqual(dec.json.book_audit.counts.unacknowledged_blockers, 1, 'unacknowledged_blockers=1')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const decRows = d.json.decisions.filter((x) => x.decision === 'BOOK_AUDIT_DECISION')
    assertEqual(decRows.length, 2, '决策账本 2 条 BOOK_AUDIT_DECISION（defer + author_decision）')
    const row1 = decRows.find((x) => x.evidence_refs.includes('finding:BA-1'))
    assert(row1.evidence_refs.includes(`audit:${auditHash}`) && row1.evidence_refs.includes(`content:${contentHash}`), 'evidence_refs 带 audit/content 哈希')
    assert(row1.evidence_refs.includes('action:author_decision') && row1.evidence_refs.includes('option:opt-2'), 'evidence_refs 带 action/option')
    assertEqual(row1.reason, '以后段为准：车票归老周', 'reason=note')
    // keep 覆盖 BA-2 的 defer（重复决定取最新）
    dec = await post('decision', { ...base, finding_id: 'BA-2', decision: 'keep', note: '作者确认保留原稿并已复核' })
    assertEqual(dec.status, 200, `keep HTTP ${dec.status}`)
    assertEqual(dec.json.decision.decision, 'keep', '最新决定 keep')
    assertEqual(dec.json.decision.option_id, '', 'keep 不带 option_id')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.counts.unacknowledged_blockers, 0, '全部处理后 unacknowledged_blockers=0')
    // 导出成功 + manifest decisions/告警字段（不含正文/密钥）
    exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, `决定后导出成功（实际 ${exp.status} ${exp.text.slice(0, 300)}）`)
    const manifest = JSON.parse(fs.readFileSync(exp.json.manifest_path, 'utf8'))
    const gate = manifest.gates && manifest.gates.book_audit
    assert(gate, 'manifest.gates.book_audit 必须存在')
    assert(Array.isArray(gate.decisions) && gate.decisions.length === 2, `gate.decisions 应为 2（实际 ${JSON.stringify(gate.decisions)}）`)
    const gd1 = gate.decisions.find((x) => x.finding_id === 'BA-1')
    const gd2 = gate.decisions.find((x) => x.finding_id === 'BA-2')
    assertEqual(gd1.decision, 'author_decision', 'gate BA-1 author_decision')
    assertEqual(gd1.option_id, 'opt-2', 'gate BA-1 option_id')
    assertEqual(gd1.note, '以后段为准：车票归老周', 'gate BA-1 note')
    assertEqual(gd2.decision, 'keep', 'gate BA-2 keep')
    assertEqual(gate.issue_without_findings, false, 'gate.issue_without_findings=false')
    assertEqual(gate.truncated, false, 'gate.truncated=false')
    assertEqual(gate.model_verdict, 'issues', 'gate.model_verdict=issues')
    const gateText = JSON.stringify(gate)
    assert(!gateText.includes('林川把车票压在掌心'), 'manifest gates 不含正文')
    assert(!gateText.includes('sk-test-secret'), 'manifest gates 不含密钥')
    return '决定端点 405/403/400/404/409 → defer 不解除 → author_decision(opt-2)+keep → 导出 200 + manifest decisions/告警字段'
  })

  await step('T3-9 局部修订闭环（P1-2）：预览不写库 → fix 决定 → 应用(CAS/版本/回执/决策) → stale 拒绝 → reaudit（confirm/预算/次数 409；成功 +1 次调用/usage）→ 导出 hash 链 + manifest gates(story_state/fact_ledger/decisions) → 篡改 409', async () => {
    const run = await makeBookAuditRun({ title: '审读修订之书', auditMode: 'blocking', auditEnabled: true, chapters: 2, chapterTargetWords: 600 })
    const runId = run.runId
    const ch1 = run.chapterIds[0]
    const ch2 = run.chapterIds[1]
    let d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const ba = d.json.book_audit
    assertEqual(ba.status, 'done', '初始视图 done')
    const auditHash = ba.audit_hash
    const contentHash = ba.content_hash
    const f2 = ba.findings.find((f) => f.id === 'BA-2')
    assertEqual(f2.action, 'auto_fix', 'BA-2 action=auto_fix')
    const q2 = f2.evidence.find((ev) => Number(ev.chapter_id) === Number(ch1)).quote
    const replacement = q2.replace('笔迹很新。', '字迹很新。')
    assert(replacement !== q2 && q2.includes('笔迹很新。') && replacement.includes('字迹很新。'), '替换文本与原文有差异')
    const repairPost = (body, headers) => api('POST', `/api/one-click-book/runs/${runId}/book-audit/repair`, body, headers)
    // 405 / 403
    assertEqual((await api('GET', `/api/one-click-book/runs/${runId}/book-audit/repair`)).status, 405, 'GET repair 405')
    assertEqual((await repairPost({}, { 'X-Novel-Agent': '1' })).status, 403, '修复端点模型通道 403')
    assertEqual((await repairPost({}, { Origin: 'http://evil.example' })).status, 403, '修复端点跨源 403')
    // 400 / 404 / 422 校验
    let bad = await repairPost({})
    assertEqual(bad.status, 400, '缺 finding_id 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID')
    bad = await repairPost({ finding_id: 'BA-999', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: true, patches: [] })
    assertEqual(bad.status, 404, '假 finding 404'); assertEqual(bad.json.code, 'BOOK_AUDIT_FINDING_NOT_FOUND')
    bad = await repairPost({ finding_id: 'BA-2', chapter_id: 9999, audit_hash: auditHash, content_hash: contentHash, plan: true, patches: [{ original: q2, op: 'replace', replacement }] })
    assertEqual(bad.status, 400, '跨证据章节 400'); assertEqual(bad.json.code, 'BOOK_AUDIT_REPAIR_CHAPTER_INVALID')
    bad = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: true, patches: [{ original: '不存在的引文片段', op: 'replace', replacement: 'x' }] })
    assertEqual(bad.status, 422, '未授权引文 422'); assertEqual(bad.json.code, 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID')
    // 预览 plan:true（无需 decision）：不写库、不调用模型、返回完整 PatchV2
    const prevBefore = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    const contentBefore = prevBefore.json.chapters.find((c) => Number(c.chapter_id) === Number(ch1)).content
    const promptBefore0 = bookAuditPromptCount(providerLog)
    const pv = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: true, patches: [{ original: q2, op: 'replace', replacement }] })
    assertEqual(pv.status, 200, `预览 HTTP ${pv.status} ${pv.text.slice(0, 400)}`)
    assertEqual(pv.json.plan, true, '预览 plan:true')
    assertEqual(pv.json.dry_run, true, '预览 dry_run:true')
    const payload = pv.json.payload
    assert(payload && payload.schema_version === 2 && payload.base_hash && payload.snapshot_id, '返回完整 PatchV2 payload')
    assert(Array.isArray(payload.patches) && payload.patches.length === 1, 'payload 1 条补丁')
    assertEqual(payload.patches[0].original, q2, '补丁 original=目标引文整段')
    assertEqual(payload.patches[0].replacement, replacement, '补丁 replacement=替换文本')
    assertEqual(payload.patches[0].op, 'replace', '补丁 op=replace')
    assert(String(payload.patches[0].span_id).startsWith('ba-BA-2-t'), `span_id 由 Host 授权表生成（实际 ${payload.patches[0].span_id}）`)
    assert(pv.json.updated_text.includes('字迹很新。') && !pv.json.updated_text.includes('笔迹很新。'), '预览 updated_text 已修改')
    assertEqual(pv.json.gates.numbers.ok, true, '预览数字门禁 ok')
    assertEqual(pv.json.gates.safety.ok, true, '预览安全门禁 ok')
    assertEqual(bookAuditPromptCount(providerLog), promptBefore0, '预览不调用模型（零计费）')
    const prevAfter = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    assertEqual(prevAfter.json.chapters.find((c) => Number(c.chapter_id) === Number(ch1)).content, contentBefore, '预览不写库')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assert(!d.json.steps.some((s) => s.step === 'BOOK_AUDIT_REPAIR'), '预览不写 BOOK_AUDIT_REPAIR 步骤')
    // 应用前必须有 fix / author_decision 决定
    let ap = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: false, patches: payload })
    assertEqual(ap.status, 409, '未决定应用 409'); assertEqual(ap.json.code, 'BOOK_AUDIT_REPAIR_DECISION_REQUIRED')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const blockersBeforeFix = d.json.book_audit.counts.unacknowledged_blockers
    assert(blockersBeforeFix >= 1, '初始存在待处理阻断项')
    let expFix = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(expFix.status, 409, '未处理审读阻断前导出 409'); assertEqual(expFix.json.code, 'EXPORT_AUTHOR_DECISION_REQUIRED')
    let dec = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/decision`, { finding_id: 'BA-2', audit_hash: auditHash, content_hash: contentHash, decision: 'fix', note: '作者确认局部修订：修正措辞' })
    assertEqual(dec.status, 200, `decision fix HTTP ${dec.status} ${dec.text.slice(0, 200)}`)
    // CR-04：仅记录 fix（未应用修订）不得解除导出门禁
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const baAfterFix = d.json.book_audit
    const f2AfterFix = baAfterFix.findings.find((f) => f.id === 'BA-2')
    assertEqual(f2AfterFix.decision.decision, 'fix', 'fix 决定已记录')
    assertEqual(f2AfterFix.repair_applied, false, '未应用修订时 repair_applied=false')
    assertEqual(baAfterFix.counts.unacknowledged_blockers, blockersBeforeFix, '仅记录 fix 不减少未处理阻断数')
    expFix = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(expFix.status, 409, '仅记录 fix 未应用时导出仍 409'); assertEqual(expFix.json.code, 'EXPORT_AUTHOR_DECISION_REQUIRED')
    // 模拟应用失败（base_hash 不符）：正文未改，fix 仍不算已处理，导出继续阻断
    const badPayload = { ...payload, base_hash: `sha256:${'0'.repeat(64)}` }
    const badApply = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: false, patches: badPayload })
    assertEqual(badApply.status, 409, '应用失败（hash 不符）409'); assertEqual(badApply.json.code, 'BOOK_AUDIT_REPAIR_HASH_MISMATCH')
    expFix = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(expFix.status, 409, '应用失败后 fix 仍不解除导出阻断'); assertEqual(expFix.json.code, 'EXPORT_AUTHOR_DECISION_REQUIRED')
    // 应用（预览 payload 带 snapshot_id/base_hash；服务端重读正文做 CAS）
    ap = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: false, patches: payload })
    assertEqual(ap.status, 200, `应用 HTTP ${ap.status} ${ap.text.slice(0, 400)}`)
    assertEqual(ap.json.applied, true, 'applied true')
    assertEqual(ap.json.revision_of, `commit:${runId}:${ch1}`, 'revision_of 指向上一份授权回执（COMMIT）')
    assert(ap.json.receipt && ap.json.receipt.before_sha256 && ap.json.receipt.after_sha256 && ap.json.receipt.stored_sha256, '回执含 before/after/stored sha256')
    assertEqual(ap.json.book_audit.status, 'stale', '修订后审读视图 stale')
    const prevApplied = await api('GET', `/api/one-click-book/runs/${runId}/preview`)
    const ch1New = prevApplied.json.chapters.find((c) => Number(c.chapter_id) === Number(ch1))
    assert(ch1New.content.includes('字迹很新。') && !ch1New.content.includes('笔迹很新。'), '第 1 章正文已局部修订')
    assertEqual(ch1New.sha256, ap.json.receipt.stored_sha256, 'preview sha256 以修订回执为准')
    assert(prevApplied.json.chapters.find((c) => Number(c.chapter_id) === Number(ch2)).content.includes('笔迹很新。'), '未授权章节正文未被改动')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const repStep = d.json.steps.find((s) => s.step === 'BOOK_AUDIT_REPAIR' && Number(s.chapter_id) === Number(ch1))
    assert(repStep && repStep.status === 'DONE', 'BOOK_AUDIT_REPAIR 步骤 DONE')
    assertEqual(repStep.detail.stored_sha256, ap.json.receipt.stored_sha256, '步骤 detail.stored_sha256')
    assertEqual(repStep.detail.receipt.before_sha256, ap.json.receipt.before_sha256, '步骤 detail.receipt 保留回执')
    assert(Array.isArray(repStep.detail.patch_plan?.patches) && repStep.detail.patch_plan.patches.length === 1, '步骤 detail.patch_plan 摘要')
    assert(!JSON.stringify(repStep.detail).includes('字迹很新'), '步骤 detail 不存改写正文全文')
    const appliedDec = d.json.decisions.find((x) => x.decision === 'BOOK_AUDIT_REPAIR_APPLIED')
    assert(appliedDec && appliedDec.evidence_refs.includes(`stored_sha256:${ap.json.receipt.stored_sha256}`), '留 BOOK_AUDIT_REPAIR_APPLIED 决策（含回执哈希）')
    const versions = withDb((testDb) => testDb.prepare('SELECT content FROM chapter_save_versions WHERE chapter_id = ? ORDER BY id DESC LIMIT 5').all(ch1))
    assert(versions.some((v) => String(v.content).includes('笔迹很新。')), '旧版正文已备份进 chapter_save_versions（manual 版本）')
    // stale 后旧决定/ack/修订全部拒绝
    bad = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/decision`, { finding_id: 'BA-1', audit_hash: auditHash, content_hash: contentHash, decision: 'keep', note: '作者已知并保留' })
    assertEqual(bad.status, 409, 'stale 后 decision 409'); assertEqual(bad.json.code, 'BOOK_AUDIT_STALE')
    bad = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/ack`, { finding_id: 'BA-1', note: '作者已知并保留' })
    assertEqual(bad.status, 409, 'stale 后 ack 409'); assertEqual(bad.json.code, 'BOOK_AUDIT_STALE')
    bad = await repairPost({ finding_id: 'BA-2', chapter_id: ch1, audit_hash: auditHash, content_hash: contentHash, plan: false, patches: payload })
    assertEqual(bad.status, 409, 'stale 后 repair 409'); assertEqual(bad.json.code, 'BOOK_AUDIT_STALE')
    // 修订后导出：hash 链以修订回执通过，先被审读 stale 拒绝（EXPORT_BOOK_AUDIT_STALE 而非 HASH_MISMATCH）
    let exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 409, '修订后导出 409'); assertEqual(exp.json.code, 'EXPORT_BOOK_AUDIT_STALE', `hash 链应通过修订回执、由审读 stale 拒绝（实际 ${exp.json && exp.json.code}）`)
    // reaudit：确认/预算/次数门禁
    let rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, {})
    assertEqual(rr.status, 400, 'reaudit 未确认 400'); assertEqual(rr.json.code, 'BOOK_AUDIT_REAUDIT_CONFIRM_REQUIRED')
    // CR-08：预算投影预检（已花费 + 本次 reserve > 上限）必须在写授权前拒绝，且不改账本
    const usagePre = (await api('GET', `/api/one-click-book/runs/${runId}/usage`)).json
    const spentPre = Number(usagePre.summary.spent_micros) || 0
    const decisionsBeforeGate = (await api('GET', `/api/one-click-book/runs/${runId}`)).json.decisions
    const authBeforeGate = decisionsBeforeGate.filter((x) => x.decision === 'BOOK_AUDIT_REAUDIT_AUTHORIZED').length
    const failedBeforeGate = decisionsBeforeGate.filter((x) => x.decision === 'BOOK_AUDIT_REAUDIT_FAILED').length
    withDb((testDb) => testDb.prepare('UPDATE ocb_runs SET budget_limit_micros = ? WHERE run_id = ?').run(spentPre + 1, runId))
    rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 409, 'reaudit 预算投影超限 409'); assertEqual(rr.json.code, 'BUDGET_REACHED')
    const decisionsAfterGate = (await api('GET', `/api/one-click-book/runs/${runId}`)).json.decisions
    assertEqual(decisionsAfterGate.filter((x) => x.decision === 'BOOK_AUDIT_REAUDIT_AUTHORIZED').length, authBeforeGate, '预算投影拒绝前不写 BOOK_AUDIT_REAUDIT_AUTHORIZED 决策')
    assertEqual(decisionsAfterGate.filter((x) => x.decision === 'BOOK_AUDIT_REAUDIT_FAILED').length, failedBeforeGate, '预算投影拒绝不写 BOOK_AUDIT_REAUDIT_FAILED 消费标记')
    withDb((testDb) => testDb.prepare('UPDATE ocb_runs SET budget_limit_micros = 2000000 WHERE run_id = ?').run(runId))
    withDb((testDb) => {
      const u = testDb.prepare('SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ?').get(runId)
      testDb.prepare('UPDATE ocb_runs SET api_call_limit = ? WHERE run_id = ?').run(Number(u.n) || 1, runId)
    })
    rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 409, 'reaudit 超调用次数 409'); assertEqual(rr.json.code, 'API_CALL_LIMIT_REACHED')
    withDb((testDb) => testDb.prepare('UPDATE ocb_runs SET api_call_limit = 80 WHERE run_id = ?').run(runId))
    // 第二轮：伪 provider 切到 pass；作者显式确认 → 异步启动（立即返回）+ 事件轮询到完成 + 计 1 次调用/usage 记账
    bookAuditMode = 'pass'
    const usageBefore = (await api('GET', `/api/one-click-book/runs/${runId}/usage`)).json
    const auditCallsBefore = usageBefore.calls.filter((c) => c.stage === 'BOOK_AUDIT').length
    const promptBefore = bookAuditPromptCount(providerLog)
    const baselineSeq = Number((await api('GET', `/api/one-click-book/runs/${runId}`)).json.latest_seq) || 0
    rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 200, `reaudit HTTP ${rr.status} ${rr.text.slice(0, 300)}`)
    assertEqual(rr.json.reaudit_authorized, true, 'reaudit_authorized')
    assertEqual(rr.json.reaudit_started, true, 'reaudit_started（异步立即返回）')
    assertEqual(rr.json.async, true, 'reaudit POST 不再同步等待模型调用')
    let afterReaudit = null
    let lastDetail = null
    for (let i = 0; i < 400; i += 1) {
      const cur = await api('GET', `/api/one-click-book/runs/${runId}`)
      lastDetail = cur.json
      const finishedEvent = (Array.isArray(cur.json.events) ? cur.json.events : [])
        .find((e) => e && e.type === 'book_audit_reaudit_finished' && Number(e.seq || 0) > baselineSeq)
      if (finishedEvent) { afterReaudit = cur.json; break }
      await sleep(50)
    }
    assert(afterReaudit, `未等到 book_audit_reaudit_finished 事件（status=${lastDetail && lastDetail.book_audit && lastDetail.book_audit.status}）`)
    assertEqual(afterReaudit.run.status, 'EXPORT_READY', `reaudit 后回到 EXPORT_READY（实际 ${afterReaudit.run.status} / ${afterReaudit.run.failure_code || ''}）`)
    const usageAfter = (await api('GET', `/api/one-click-book/runs/${runId}/usage`)).json
    assertEqual(usageAfter.calls.filter((c) => c.stage === 'BOOK_AUDIT').length, auditCallsBefore + 1, 'reaudit 恰好 +1 次 BOOK_AUDIT 调用（usage 记账）')
    assertEqual(bookAuditPromptCount(providerLog), promptBefore + 1, 'reaudit 模型请求 +1')
    assertEqual(afterReaudit.book_audit.status, 'done', 'reaudit 后视图 done')
    assertEqual(afterReaudit.book_audit.findings.length, 0, '第二轮 pass → 0 findings')
    assert(afterReaudit.book_audit.content_hash !== contentHash, 'reaudit content_hash 已更新为修订后正文哈希')
    assert(afterReaudit.book_audit.audit_hash !== auditHash, 'reaudit audit_hash 已更新')
    const newAuditStep = afterReaudit.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assertEqual(newAuditStep.status, 'DONE', '新 BOOK_AUDIT 步骤 DONE')
    assertEqual(newAuditStep.detail.content_hash, afterReaudit.book_audit.content_hash, '新步骤 content_hash 与视图一致')
    assert(afterReaudit.decisions.some((x) => x.decision === 'BOOK_AUDIT_REAUDIT_AUTHORIZED' && x.evidence_refs.includes('confirmed:true') && x.evidence_refs.includes('estimated_calls:1')), '留 BOOK_AUDIT_REAUDIT_AUTHORIZED 决策（confirmed/estimated_calls）')
    // 注入 story_state/fact_ledger 摘要源数据（ocb_commits detail），验证 runDetail 与 manifest.gates（不阻断、不含正文/密钥）
    withDb((testDb) => {
      const rows = testDb.prepare('SELECT key, detail_json FROM ocb_commits WHERE run_id = ?').all(runId)
      for (const row of rows) {
        const det = JSON.parse(row.detail_json || '{}')
        det.story_state = { status: 'pending', summary: 'story_state: pending（待确认绑定 2 条）', warnings: ['story_state: pending（待确认绑定 2 条）'], pending_bindings: 2, valid_bindings: 0, analysis_failed: 0, trusted: false }
        det.fact_ledger = { entries: 5, effective: 2, pending: 1, conflicts: 1 }
        testDb.prepare('UPDATE ocb_commits SET detail_json = ? WHERE key = ?').run(JSON.stringify(det), row.key)
      }
    })
    const d2 = await api('GET', `/api/one-click-book/runs/${runId}`)
    assert(d2.json.story_state_summary && d2.json.story_state_summary.status === 'pending', 'runDetail 透传 story_state_summary=pending')
    assertEqual(d2.json.story_state_summary.pending_bindings, 2, 'story_state_summary.pending_bindings')
    assertEqual(d2.json.story_state_summary.blocking, false, 'story_state_summary 不阻断')
    assert(d2.json.fact_ledger_summary && d2.json.fact_ledger_summary.pending_author === 1, 'runDetail 透传 fact_ledger_summary pending_author=1')
    assertEqual(d2.json.fact_ledger_summary.entries, 5, 'fact_ledger_summary.entries')
    assert(d2.json.book_audit.story_state_summary && d2.json.book_audit.story_state_summary.status === 'pending', 'bookAuditView 同时透传 story_state_summary')
    assertEqual(d2.json.book_audit.fact_ledger_summary && d2.json.book_audit.fact_ledger_summary.pending_author, 1, 'bookAuditView 同时透传 fact_ledger_summary')
    exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, `reaudit 后导出成功（实际 ${exp.status} ${exp.text.slice(0, 300)}）`)
    const manifest = JSON.parse(fs.readFileSync(exp.json.manifest_path, 'utf8'))
    const gate = manifest.gates.book_audit
    assertEqual(gate.status, 'done', 'manifest gate.status=done')
    assert(Array.isArray(gate.decisions) && gate.decisions.length === 0, '新一轮审读下旧决定失效（decisions=[]）')
    assertEqual(gate.issue_without_findings, false, 'gate.issue_without_findings=false')
    assertEqual(gate.truncated, false, 'gate.truncated=false')
    assertEqual(gate.model_verdict, 'pass', 'gate.model_verdict=pass')
    assert(manifest.gates.story_state && manifest.gates.story_state.status === 'pending' && manifest.gates.story_state.blocking === false, 'manifest.gates.story_state 摘要（不阻断）')
    assert(manifest.gates.fact_ledger && manifest.gates.fact_ledger.pending_author === 1 && manifest.gates.fact_ledger.blocking === false, 'manifest.gates.fact_ledger 摘要（不阻断）')
    const manifestGateText = JSON.stringify(manifest.gates)
    assert(!manifestGateText.includes('林川把车票压在掌心'), 'manifest gates 不含正文')
    assert(!manifestGateText.includes('sk-test-secret'), 'manifest gates 不含密钥')
    // 导出 hash 链防篡改：绕过回执直接改库正文 → 409 EXPORT_HASH_MISMATCH；恢复后可再导出
    const savedRaw = withDb((testDb) => testDb.prepare('SELECT content FROM chapters WHERE id = ?').get(ch1).content)
    withDb((testDb) => testDb.prepare('UPDATE chapters SET content = ? WHERE id = ?').run(savedRaw + '<p>篡改。</p>', ch1))
    exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 409, '篡改后导出 409'); assertEqual(exp.json.code, 'EXPORT_HASH_MISMATCH', 'hash 链拒绝绕过回执的正文改动')
    withDb((testDb) => testDb.prepare('UPDATE chapters SET content = ? WHERE id = ?').run(savedRaw, ch1))
    exp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(exp.status, 200, '恢复正文后重新导出成功（仍以修订回执+新审读为准）')
    // reaudit on done run → 409 NOT_ALLOWED
    rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 409, '已完成审读不可重复 reaudit'); assertEqual(rr.json.code, 'BOOK_AUDIT_REAUDIT_NOT_ALLOWED')
    // 未开启审读的 run → reaudit 409 BOOK_AUDIT_NOT_REQUESTED
    const plainRun = await makeBookAuditRun({ title: '未开启重审之书', auditMode: 'pass', auditEnabled: false, chapters: 1, chapterTargetWords: 600 })
    bookAuditMode = 'pass'
    rr = await api('POST', `/api/one-click-book/runs/${plainRun.runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 409, '未开启审读 reaudit 409'); assertEqual(rr.json.code, 'BOOK_AUDIT_NOT_REQUESTED')
    return '预览不写库 → fix 决定 → 应用（CAS/版本/回执/决策）→ stale 拒绝 → reaudit（409 校验 + 成功 +1 调用/usage）→ 导出 200（hash 链 + manifest story_state/fact_ledger/decisions）→ 篡改 409'
  })

  await step('T3-10 事实账本 pending_author 作者出口（CR-05）：列出明细/确认采用/拒绝/幂等/状态冲突/作者通道/不自动确认时态', async () => {
    const run = await makeBookAuditRun({ title: '事实账本确认之书', auditMode: 'pass', auditEnabled: false, chapters: 1, chapterTargetWords: 600 })
    const runId = run.runId
    const chId = run.chapterIds[0]
    const workId = run.workId
    const entryId = 'fl:item:铁楔:count'
    const holderId = 'fl:item:铁楔:holder'
    const quote = '三根铁楔。'
    withDb((testDb) => {
      const now = new Date().toISOString()
      const ins = testDb.prepare(`INSERT INTO ocb_fact_ledger (work_id, run_id, entry_id, kind, subject, attribute, value_json, chapter_id, evidence_quote, evidence_offset, status, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      ins.run(workId, runId, entryId, 'item', '铁楔', 'count', '3', chId, quote, 'effective', now, now)
      ins.run(workId, runId, entryId, 'item', '铁楔', 'count', '2', chId, quote, 'pending_author', now, now)
      ins.run(workId, runId, holderId, 'item', '铁楔', 'holder', JSON.stringify('林川'), chId, quote, 'pending_author', now, now)
    })
    const countsOf = () => withDb((testDb) => ({
      bindings: Number(testDb.prepare('SELECT COUNT(*) AS n FROM story_chapter_bindings WHERE work_id = ?').get(workId)?.n) || 0,
      props: Number(testDb.prepare('SELECT COUNT(*) AS n FROM story_prop_states WHERE work_id = ?').get(workId)?.n) || 0,
      facts: Number(testDb.prepare('SELECT COUNT(*) AS n FROM story_facts WHERE work_id = ?').get(workId)?.n) || 0,
    }))
    const temporalBefore = countsOf()
    const decideBody = { entry_id: entryId, chapter_id: chId, evidence_quote: quote, value: 2, action: 'confirm' }
    const postDecide = (body, headers) => api('POST', `/api/one-click-book/runs/${runId}/fact-ledger/decide`, body, headers)
    // 0) N-04：运行尚未进入导出准备/完成时，作者确认/拒绝必须被拒（否则下一章提交会用旧快照覆盖）
    withDb((testDb) => testDb.prepare('UPDATE ocb_runs SET status = ? WHERE run_id = ?').run('RUNNING', runId))
    const activeDecide = await postDecide(decideBody)
    assertEqual(activeDecide.status, 409, '运行中确认事实账本必须 409')
    assertEqual(activeDecide.json.code, 'FACT_LEDGER_RUN_NOT_READY', '运行中确认错误码')
    const ledgerWhileActive = await api('GET', `/api/one-click-book/runs/${runId}/fact-ledger`)
    assert(ledgerWhileActive.json.entries.some((e) => e.id === entryId && Number(e.value) === 2 && e.status === 'pending_author'), '运行中被拒后条目仍为 pending_author')
    withDb((testDb) => testDb.prepare('UPDATE ocb_runs SET status = ? WHERE run_id = ?').run('EXPORT_READY', runId))
    // 1) 视图暴露实时计数与待确认明细（含当前生效对照）
    let d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assert(d.json.fact_ledger_live && d.json.fact_ledger_live.pending_author >= 2, 'runDetail 实时 fact_ledger_live 可见 2 条 pending')
    assert(Array.isArray(d.json.fact_ledger_pending), 'runDetail 带 fact_ledger_pending 明细')
    const pendCount = d.json.fact_ledger_pending.find((e) => e.id === entryId && Number(e.chapter_id) === Number(chId) && e.status === 'pending_author' && Number(e.value) === 2)
    assert(pendCount, '待确认明细含 铁楔.count=2')
    assert(Array.isArray(pendCount.current_effective) && pendCount.current_effective.some((x) => Number(x.value) === 3), '待确认条目带当前生效对照 effective=3')
    // 2) GET /runs/:id/fact-ledger 完整条目与 pending（含冲突来源）
    let flr = await api('GET', `/api/one-click-book/runs/${runId}/fact-ledger`)
    assertEqual(flr.status, 200, 'GET fact-ledger 200')
    assertEqual(flr.json.available, true, '账本可用')
    assert(flr.json.entries.some((e) => e.id === entryId && Number(e.value) === 3 && e.status === 'effective'), '完整条目含 effective 3')
    assert(flr.json.entries.some((e) => e.id === entryId && Number(e.value) === 2 && e.status === 'pending_author'), '完整条目含 pending 2（同句不同值并存）')
    const flPending = flr.json.pending.find((e) => e.id === holderId)
    assert(flPending && Array.isArray(flPending.current_effective) && flPending.current_effective.length === 0, 'pending 条目带 current_effective（无旧值时为空）')
    // 3) 作者通道 / 同源 403；错误定位 404
    assertEqual((await postDecide(decideBody, { 'X-Novel-Agent': '1' })).status, 403, '事实账本确认拒绝模型通道')
    assertEqual((await postDecide(decideBody, { Origin: 'http://evil.example' })).status, 403, '事实账本确认拒绝跨源')
    let bad = await postDecide({ ...decideBody, evidence_quote: '不存在的引文' })
    assertEqual(bad.status, 404, '错误引文 404'); assertEqual(bad.json.code, 'FACT_LEDGER_ENTRY_NOT_FOUND')
    bad = await postDecide({ ...decideBody, action: 'nope' })
    assertEqual(bad.status, 404, '未知动作 404'); assertEqual(bad.json.code, 'FACT_LEDGER_ACTION_INVALID')
    // 4) 确认采用：目标变 effective，同实体旧 effective 标 superseded
    let r = await postDecide(decideBody)
    assertEqual(r.status, 200, `confirm HTTP ${r.status} ${r.text.slice(0, 200)}`)
    assertEqual(r.json.action, 'confirm', '响应 action=confirm')
    assertEqual(r.json.status, 'effective', '响应 status=effective')
    assert(r.json.entry && r.json.entry.value === 2 && r.json.entry.status === 'effective', '响应 entry 为新生效值 2')
    flr = await api('GET', `/api/one-click-book/runs/${runId}/fact-ledger`)
    const countRows = flr.json.entries.filter((e) => e.id === entryId)
    assert(countRows.some((e) => Number(e.value) === 2 && e.status === 'effective'), '新值 2 生效')
    assert(countRows.some((e) => Number(e.value) === 3 && e.status === 'superseded'), '旧 effective 值 3 标 superseded（保留历史）')
    assert(!flr.json.pending.some((e) => e.id === entryId), '确认后不再 pending')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    const confirmedDecisions = d.json.decisions.filter((x) => x.decision === 'FACT_LEDGER_CONFIRMED')
    assertEqual(confirmedDecisions.length, 1, '写 1 条 FACT_LEDGER_CONFIRMED 决策')
    assert(confirmedDecisions[0].evidence_refs.includes(`entry:${entryId}`) && confirmedDecisions[0].evidence_refs.includes(`chapter:${chId}`) && confirmedDecisions[0].evidence_refs.includes('status:effective'), '确认决策 evidence_refs 完整')
    assert(d.json.events.some((e) => e.type === 'fact_ledger_entry_decided' && e.payload && e.payload.action === 'confirm' && e.payload.entry_id === entryId), '写 fact_ledger_entry_decided 事件')
    // 4b) N-05：确认后摘要/导出清单必须反映实时账本（3 entries / 1 effective / 1 pending / 1 superseded / 0 unresolved conflicts）
    assert(d.json.fact_ledger_summary && d.json.fact_ledger_summary.summary_source === 'live_ledger', 'runDetail fact_ledger_summary 以实时账本为准')
    assertEqual(d.json.fact_ledger_summary.entries, 3, '确认后 summary.entries=3')
    assertEqual(d.json.fact_ledger_summary.effective, 1, '确认后 summary.effective=1')
    assertEqual(d.json.fact_ledger_summary.pending_author, 1, '确认后 summary.pending_author=1')
    assertEqual(d.json.fact_ledger_summary.superseded, 1, '确认后 summary.superseded=1')
    assertEqual(d.json.fact_ledger_summary.conflicts, 0, '确认后未解决冲突=0')
    assertEqual(d.json.fact_ledger_live.conflicts, 0, 'live counts 同步给出 conflicts=0')
    let manifestExp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(manifestExp.status, 200, `确认后导出成功（实际 ${manifestExp.status} ${manifestExp.text.slice(0, 200)}）`)
    let manifest = JSON.parse(fs.readFileSync(manifestExp.json.manifest_path, 'utf8'))
    const flGateAfterConfirm = manifest.gates && manifest.gates.fact_ledger
    assert(flGateAfterConfirm && flGateAfterConfirm.pending_author === 1 && flGateAfterConfirm.effective === 1 && flGateAfterConfirm.superseded === 1 && flGateAfterConfirm.conflicts === 0,
      `manifest.gates.fact_ledger 反映确认后的实时状态（实际 ${JSON.stringify(flGateAfterConfirm)}）`)
    // 5) 重复确认幂等：不再改状态、不重复写决策
    r = await postDecide(decideBody)
    assertEqual(r.status, 200, '重复确认 200'); assertEqual(r.json.idempotent, true, '重复确认幂等')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.decisions.filter((x) => x.decision === 'FACT_LEDGER_CONFIRMED').length, 1, '重复确认不重复写决策')
    // 6) 拒绝 pending：标 superseded；重复拒绝幂等；对 superseded 再确认 409
    const rejectBody = { entry_id: holderId, chapter_id: chId, evidence_quote: quote, value: '林川', action: 'reject' }
    r = await postDecide(rejectBody)
    assertEqual(r.status, 200, `reject HTTP ${r.status} ${r.text.slice(0, 200)}`)
    assertEqual(r.json.status, 'superseded', '拒绝后状态 superseded')
    r = await postDecide(rejectBody)
    assertEqual(r.status, 200, '重复拒绝 200'); assertEqual(r.json.idempotent, true, '重复拒绝幂等')
    flr = await api('GET', `/api/one-click-book/runs/${runId}/fact-ledger`)
    assert(flr.json.entries.some((e) => e.id === holderId && e.status === 'superseded'), '拒绝条目保留为 superseded 历史')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.decisions.filter((x) => x.decision === 'FACT_LEDGER_REJECTED').length, 1, '写 1 条 FACT_LEDGER_REJECTED 决策')
    // N-05：拒绝后摘要与再次导出的清单都更新为 0 pending / 2 superseded
    assertEqual(d.json.fact_ledger_summary.pending_author, 0, '拒绝后 summary.pending_author=0')
    assertEqual(d.json.fact_ledger_summary.effective, 1, '拒绝后 summary.effective=1')
    assertEqual(d.json.fact_ledger_summary.superseded, 2, '拒绝后 summary.superseded=2')
    assertEqual(d.json.fact_ledger_summary.conflicts, 0, '拒绝后 conflicts=0')
    manifestExp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(manifestExp.status, 200, `拒绝后再次导出成功（实际 ${manifestExp.status} ${manifestExp.text.slice(0, 200)}）`)
    manifest = JSON.parse(fs.readFileSync(manifestExp.json.manifest_path, 'utf8'))
    const flGateAfterReject = manifest.gates && manifest.gates.fact_ledger
    assert(flGateAfterReject && flGateAfterReject.pending_author === 0 && flGateAfterReject.effective === 1 && flGateAfterReject.superseded === 2 && flGateAfterReject.conflicts === 0,
      `manifest.gates.fact_ledger 反映拒绝后的实时状态（实际 ${JSON.stringify(flGateAfterReject)}）`)
    r = await postDecide({ ...rejectBody, action: 'confirm' })
    assertEqual(r.status, 409, '已拒绝条目不能直接确认 409'); assertEqual(r.json.code, 'FACT_LEDGER_STATUS_CONFLICT')
    // 7) 不自动确认时态/状态：不写 story_chapter_bindings / story_prop_states / story_facts
    const temporalAfter = countsOf()
    assertEqual(temporalAfter.bindings, temporalBefore.bindings, '不写 story_chapter_bindings')
    assertEqual(temporalAfter.props, temporalBefore.props, '不写 story_prop_states')
    assertEqual(temporalAfter.facts, temporalBefore.facts, '不写 story_facts')
    return 'GET 明细 + confirm（新值生效/旧值 superseded/决策+事件）+ reject（superseded）+ 幂等 + 409 冲突 + 403/404 + 不碰时态表'
  })

  await step('T3-11 重新审读生命周期（N-02/N-03）：进行中导出 409 且视图=重新审读中；取消中止在途请求、授权 FAILED/CANCELLED、步骤非 DONE', async () => {
    const run = await makeBookAuditRun({ title: '重审生命周期之书', auditMode: 'pass', auditEnabled: true, chapters: 2, chapterTargetWords: 600 })
    const runId = run.runId
    const ch1 = run.chapterIds[0]
    const ch2 = run.chapterIds[1]
    assertEqual((await api('PUT', `/api/chapters/${ch1}`, { content: '<p>第一章正文被作者改写，用于触发审读过期。</p>' })).status, 200, '改正文触发 stale')
    let d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.status, 'stale', '改正文后审读 stale')
    bookAuditMode = 'pass'
    // ① N-02：延迟重审期间，导出门禁不得因视图临时 failed/skipped 而放行
    const hold1 = holdNextBookAudit()
    let baselineSeq = Number(d.json.latest_seq) || 0
    let rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 200, `reaudit 启动 HTTP ${rr.status} ${rr.text.slice(0, 300)}`)
    assertEqual(rr.json.async, true, 'reaudit 异步立即返回')
    await waitFor(hold1.started, 20000, '延迟重审未到达 provider')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.status, 'reaudit_in_progress', '重审进行中视图=reaudit_in_progress（不是 failed/skipped）')
    assert(d.json.book_audit.summary.includes('重新审读进行中'), '进行中视图带明确说明')
    const dupReaudit = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(dupReaudit.status, 409, '重审进行中再次发起必须 409')
    assertEqual(dupReaudit.json.code, 'BOOK_AUDIT_REAUDIT_IN_PROGRESS', '重审进行中重复发起错误码')
    const blockedExp = await api('POST', `/api/one-click-book/runs/${runId}/export`, { confirmed: true, formats: ['md'] })
    assertEqual(blockedExp.status, 409, '重审进行中导出必须 409')
    assertEqual(blockedExp.json.code, 'EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS', '重审进行中导出错误码')
    assertEqual(d.json.run.status, 'EXPORT_READY', '重审中 run 仍为 EXPORT_READY')
    hold1.release()
    let finished = null
    for (let i = 0; i < 800; i += 1) {
      const cur = await api('GET', `/api/one-click-book/runs/${runId}`)
      const ev = (cur.json.events || []).find((e) => e && e.type === 'book_audit_reaudit_finished' && Number(e.seq || 0) > baselineSeq)
      if (ev) { finished = cur.json; break }
      await sleep(25)
    }
    assert(finished, '未等到第一次重审 finished 事件')
    assertEqual(finished.book_audit.status, 'done', '第一次重审完成后 done')
    assertEqual(finished.book_audit.findings.length, 0, '第一次重审 pass 0 findings')
    assertEqual(finished.run.status, 'EXPORT_READY', '第一次重审后 run 保持 EXPORT_READY')
    // ② N-03：再次 stale → 延迟重审 → 取消，必须中止在途请求并按失败消费授权
    assertEqual((await api('PUT', `/api/chapters/${ch2}`, { content: '<p>第二章正文被作者改写，用于触发第二次过期。</p>' })).status, 200, '再次改正文触发 stale')
    d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.status, 'stale', '第二次 stale')
    const hold2 = holdNextBookAudit()
    baselineSeq = Number(d.json.latest_seq) || 0
    const usageBeforeCancel = (await api('GET', `/api/one-click-book/runs/${runId}/usage`)).json
    const successAuditBefore = usageBeforeCancel.calls.filter((c) => c.stage === 'BOOK_AUDIT' && c.success === true).length
    rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 200, `第二次 reaudit 启动 HTTP ${rr.status} ${rr.text.slice(0, 300)}`)
    await waitFor(hold2.started, 20000, '第二次重审未到达 provider')
    const cancel = await api('POST', `/api/one-click-book/runs/${runId}/cancel`, {})
    assertEqual(cancel.status, 200, `取消 HTTP ${cancel.status} ${cancel.text.slice(0, 200)}`)
    assertEqual(cancel.json.run.status, 'CANCELLED', '取消后 run=CANCELLED')
    for (let i = 0; i < 250 && !hold2.clientClosed; i += 1) await sleep(20)
    let cancelledDetail = null
    for (let i = 0; i < 800; i += 1) {
      const cur = await api('GET', `/api/one-click-book/runs/${runId}`)
      const ev = (cur.json.events || []).find((e) => e && e.type === 'book_audit_reaudit_finished' && Number(e.seq || 0) > baselineSeq)
      if (ev) { cancelledDetail = cur.json; break }
      await sleep(25)
    }
    hold2.release()
    assertEqual(hold2.clientClosed, true, '取消后 provider 观察到模型请求已被中止（连接关闭）')
    assert(cancelledDetail, '取消后应写 reaudit finished 事件')
    assertEqual(cancelledDetail.run.status, 'CANCELLED', '取消后 run 保持 CANCELLED')
    const cancelledStep = cancelledDetail.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assert(cancelledStep && cancelledStep.status !== 'DONE', `取消后 BOOK_AUDIT 不得为 DONE（实际 ${cancelledStep && cancelledStep.status}）`)
    assertEqual(cancelledStep.status, 'FAILED', '取消后新 BOOK_AUDIT 步骤 FAILED')
    const finishEv = (cancelledDetail.events || []).find((e) => e && e.type === 'book_audit_reaudit_finished' && Number(e.seq || 0) > baselineSeq)
    assertEqual(finishEv.payload.outcome, 'failed', '取消后 finished outcome=failed')
    assertEqual(finishEv.payload.code, 'CANCELLED', '取消后 finished code=CANCELLED')
    const authIdCancel = Number(finishEv.payload.authorization_decision_id) || 0
    const failedDec = cancelledDetail.decisions.find((x) => x.decision === 'BOOK_AUDIT_REAUDIT_FAILED' && Array.isArray(x.evidence_refs) && x.evidence_refs.includes(`authorization:${authIdCancel}`))
    assert(failedDec && failedDec.evidence_refs.includes('code:CANCELLED'), '取消授权按 FAILED/CANCELLED 消费')
    assert(!cancelledDetail.decisions.some((x) => x.decision === 'BOOK_AUDIT_REAUDIT_COMPLETED' && Array.isArray(x.evidence_refs) && x.evidence_refs.includes(`authorization:${authIdCancel}`)), '取消的授权不得写 COMPLETED')
    const usageAfterCancel = (await api('GET', `/api/one-click-book/runs/${runId}/usage`)).json
    const successAuditAfter = usageAfterCancel.calls.filter((c) => c.stage === 'BOOK_AUDIT' && c.success === true).length
    assertEqual(successAuditAfter, successAuditBefore, '取消后不得新增成功的 BOOK_AUDIT 调用')
    auditHold = null
    return '进行中视图=reaudit_in_progress、导出 409；取消中止模型请求、授权 FAILED/CANCELLED、步骤 FAILED、run CANCELLED'
  })

  await step('T3-12 已提交章节被删除后重审（N-06）：service 与 engine 的章节集合/哈希同口径，重审成功', async () => {
    const run = await makeBookAuditRun({ title: '删章重审之书', auditMode: 'pass', auditEnabled: true, chapters: 2, chapterTargetWords: 600 })
    const runId = run.runId
    const ch2 = run.chapterIds[1]
    const del = await api('DELETE', `/api/chapters/${ch2}`)
    assertEqual(del.status, 200, `删除章节 HTTP ${del.status} ${del.text.slice(0, 200)}`)
    let d = await api('GET', `/api/one-click-book/runs/${runId}`)
    assertEqual(d.json.book_audit.status, 'stale', '删章后审读 stale')
    const baselineSeq = Number(d.json.latest_seq) || 0
    bookAuditMode = 'pass'
    const rr = await api('POST', `/api/one-click-book/runs/${runId}/book-audit/reaudit`, { confirmed: true })
    assertEqual(rr.status, 200, `删章后 reaudit HTTP ${rr.status} ${rr.text.slice(0, 300)}`)
    let finished = null
    for (let i = 0; i < 800; i += 1) {
      const cur = await api('GET', `/api/one-click-book/runs/${runId}`)
      const ev = (cur.json.events || []).find((e) => e && e.type === 'book_audit_reaudit_finished' && Number(e.seq || 0) > baselineSeq)
      if (ev) { finished = cur.json; break }
      await sleep(25)
    }
    assert(finished, '未等到删章后重审 finished 事件')
    assertEqual(finished.book_audit.status, 'done', `删章后重审应成功（实际 ${finished.book_audit.status} / ${finished.book_audit.summary}）`)
    const freshStep = finished.steps.find((s) => s.step === 'BOOK_AUDIT' && Number(s.chapter_id) === 0)
    assertEqual(freshStep.status, 'DONE', '新 BOOK_AUDIT 步骤 DONE')
    assertEqual(freshStep.detail.chapter_count, 1, '已删章节不计入审读输入（只审剩余 1 章）')
    assertEqual(finished.book_audit.content_hash, freshStep.detail.content_hash, '视图与引擎 content_hash 同口径')
    assert(!finished.decisions.some((x) => x.decision === 'BOOK_AUDIT_REAUDIT_FAILED' && Array.isArray(x.evidence_refs) && x.evidence_refs.includes('code:BOOK_AUDIT_REAUDIT_NOT_AUTHORIZED')), '重审不得因删章哈希不一致被拒')
    return '删章后视图 stale → 重审授权哈希与引擎一致 → 1 章 DONE、0 NOT_AUTHORIZED'
  })

  await step('T3-13 选书前拦截数据源：work-options 暴露 active_run（含 EXPORT_READY），关闭任务后清空', async () => {
    const run = await makeBookAuditRun({ title: '进行中任务拦截之书', auditMode: 'pass', auditEnabled: false, chapters: 1, chapterTargetWords: 600 })
    assertEqual(run.detail.run.status, 'EXPORT_READY', `前提：运行应到 EXPORT_READY（实际 ${run.detail.run.status}）`)
    const before = await api('GET', '/api/one-click-book/work-options')
    const w = before.json.works.find((x) => x.work_id === run.workId)
    assert(w && w.active_run && w.active_run.run_id === run.runId, `work-options 必须给出进行中任务的 run_id（实际 ${JSON.stringify(w && w.active_run)}）`)
    assertEqual(w.active_run.status, 'EXPORT_READY', 'active_run.status')
    assertEqual(w.active_run.can_cancel, true, 'active_run.can_cancel')
    const cancel = await api('POST', `/api/one-click-book/runs/${run.runId}/cancel`, {})
    assertEqual(cancel.status, 200, `关闭任务 HTTP ${cancel.status}`)
    const after = await api('GET', '/api/one-click-book/work-options')
    const w2 = after.json.works.find((x) => x.work_id === run.workId)
    assertEqual(w2.active_run, null, '任务关闭后 active_run 必须清空')
    return 'EXPORT_READY 占用锁 → active_run 非空；关闭后为 null'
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
