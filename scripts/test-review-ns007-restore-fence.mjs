#!/usr/bin/env node
/**
 * scripts/test-review-ns007-restore-fence.mjs —— NS-007 残余离线回归：
 * 备份还原后旧代次后台异步任务不得再写库，新代次正常；还原失败时旧代次一致。
 *
 * 全程 os.tmpdir() 临时数据目录 + 内存 SQLite，不触碰 data/，不调用模型/外部服务。
 * 覆盖：
 *   A. 代次围栏本体（ALS 继承 / commit 失效 / rollback 恢复 / 围栏 db）
 *   B. 时态后台分析（analyzeChapter）：模型等待期间还原提交 → 旧结果被拒、库不变；新代次正常
 *   C. 时态还原失败回滚：begin→rollback 后旧代次任务正常完成（旧代次不受影响）
 *   D. 一键成书引擎（AutopilotEngine）：旧代次运行等待模型时还原 → 旧任务放弃、不覆盖还原后状态；
 *      新代次 recover() 正常跑完并落库（内存态运行/恢复路径）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-review-ns007-'))
const dataDir = path.join(tmpRoot, 'data')
fs.mkdirSync(dataDir, { recursive: true })
// 必须在动态 import db.js 之前设置：确保使用的是临时库，绝不触碰真实 data/。
process.env.NOVELSTUDIO_DATA_DIR = dataDir
process.env.NOVELSTUDIO_OV_DISABLED = '1'
process.env.NOVELSTUDIO_OPENVIKING_PEER_ID = 'ci-review-ns007'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let pass = 0
const fails = []
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? `  — ${detail}` : ''}`) }
}
const section = (title) => console.log(`\n【${title}】`)
async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true
    await sleep(5)
  }
  return false
}

const Fence = await import('../ai/story-state/temporal/restore-fence.mjs')

// ── A. 代次围栏本体 ─────────────────────────────────────────────────────────
section('A. restore-fence 代次围栏本体')
{
  const g0 = Fence.currentRestoreGeneration()
  let seenGen = null
  await Fence.runInRestoreGeneration(g0, async () => {
    await sleep(1)
    seenGen = Fence.activeTaskGeneration()
  })
  ok('runInRestoreGeneration 让 await 续体继承所捕获代次', seenGen === g0, `seen=${seenGen} g0=${g0}`)

  const handle = Fence.beginRestoreGeneration()
  ok('beginRestoreGeneration 递增代次', Fence.currentRestoreGeneration() === g0 + 1, `now=${Fence.currentRestoreGeneration()}`)
  let duringErr = null
  try { Fence.assertRestoreGenerationCurrent(undefined, 'during') } catch (e) { duringErr = e }
  ok('还原进行中（commit 前）写检查被拒', duringErr?.code === 'RESTORE_FENCED')
  handle.commit()
  ok('commit 后当前代次保持新值', Fence.currentRestoreGeneration() === g0 + 1)

  let oldErr = null
  let newOk = false
  await Fence.runInRestoreGeneration(g0, async () => {
    await sleep(1)
    try { Fence.assertRestoreGenerationCurrent(undefined, 'old-task') } catch (e) { oldErr = e }
  })
  await Fence.runInRestoreGeneration(Fence.currentRestoreGeneration(), async () => {
    await sleep(1)
    try { Fence.assertRestoreGenerationCurrent(undefined, 'new-task'); newOk = true } catch { newOk = false }
  })
  ok('commit 后旧代次异步续体写检查抛 RESTORE_FENCED', oldErr?.code === 'RESTORE_FENCED')
  ok('commit 后新代次异步续体写检查放行', newOk)
  Fence.assertRestoreGenerationCurrent(undefined, 'sync-request')
  ok('普通同步调用（无任务上下文）按当前代次放行', true)

  // 围栏 db：旧代次拒绝、新代次与无上下文放行
  const mem = new DatabaseSync(':memory:')
  mem.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  const fdb = Fence.fenceDatabase(mem, 'test.db')
  const ins = fdb.prepare('INSERT INTO t (v) VALUES (?)')
  ins.run('a')
  let fencedWrite = null
  await Fence.runInRestoreGeneration(g0, async () => {
    try { fdb.prepare('INSERT INTO t (v) VALUES (?)').run('old') } catch (e) { fencedWrite = e }
  })
  await Fence.runInRestoreGeneration(Fence.currentRestoreGeneration(), async () => {
    fdb.prepare('INSERT INTO t (v) VALUES (?)').run('new')
  })
  const rowsA = mem.prepare('SELECT v FROM t ORDER BY id').all().map((r) => r.v)
  ok('fenceDatabase：旧代次 prepare/run 被拒，新代次写入成功', fencedWrite?.code === 'RESTORE_FENCED' && rowsA.join(',') === 'a,new', JSON.stringify(rowsA))

  // 失败还原：rollback 恢复旧代次（恢复到 begin 之前的当前代次）
  const gBeforeRollback = Fence.currentRestoreGeneration()
  const h2 = Fence.beginRestoreGeneration()
  h2.rollback()
  let rollbackOk = false
  await Fence.runInRestoreGeneration(gBeforeRollback, async () => {
    await sleep(1)
    try { Fence.assertRestoreGenerationCurrent(undefined, 'after-rollback'); rollbackOk = true } catch { rollbackOk = false }
  })
  let committedOldStillFenced = false
  await Fence.runInRestoreGeneration(g0, async () => {
    try { Fence.assertRestoreGenerationCurrent(undefined, 'still-fenced'); committedOldStillFenced = false } catch { committedOldStillFenced = true }
  })
  ok('rollback 后代次恢复旧值，旧代次任务重新有效', Fence.currentRestoreGeneration() === gBeforeRollback && rollbackOk)
  ok('rollback 不会复活更早已提交失效的代次', committedOldStillFenced)
  mem.close()
}

// ── B/C. 时态后台分析（临时库 + 真实 db.js 迁移）─────────────────────────────
section('B. 时态后台分析：旧代次被拒 / 新代次正常')
const { db } = await import('../db.js')
const Temporal = await import('../ai/story-state/temporal/index.mjs')
const workId = Number(db.prepare("INSERT INTO works (title) VALUES ('NS007 围栏测试')").run().lastInsertRowid)
const chapterId = Number(db.prepare("INSERT INTO chapters (work_id, title, content, position) VALUES (?, '第一章', '', 0)").run(workId).lastInsertRowid)
Temporal.setTemporalConfig(workId, { temporal_enabled: true, auto_analysis_enabled: true })

const save = (html) => Temporal.recordContentSave({ workId, chapterId, contentHtml: html })
const pendingBinding = () => Temporal.listBindings(workId, { chapterId, validity: 'pending', limit: 5 })[0] || null
const analysisOf = (binding) => (binding?.validation?.analysis) || {}

{
  const firstSave = save('<p>第一版正文：林川走进旧站台，灯管一闪一灭。</p>')
  ok('准备：保存正文产生 pending 提案', firstSave?.recorded === true && !!pendingBinding(), `recorded=${firstSave?.recorded}`)
  const oldBindingId = pendingBinding()?.id
  const genBefore = Fence.currentRestoreGeneration()

  let releaseModel
  const gate = new Promise((resolve) => { releaseModel = resolve })
  const pending = Fence.runInRestoreGeneration(genBefore, () => Temporal.analyzeChapter({
    workId, chapterId, provider: 'fake', model: 'fake-model',
    generate: async () => { await gate; return JSON.stringify({ events: [] }) },
  }))
  const begun = analysisOf(pendingBinding())
  ok('旧代次分析已进入 running（模型等待中）', begun.status === 'running' && !!begun.request_id, `status=${begun.status}`)

  // 模拟「还原提交」：代次递增并提交；旧代次模型随后返回。
  const restoreHandle = Fence.beginRestoreGeneration()
  restoreHandle.commit()
  releaseModel()
  const oldResult = await pending
  const bindingAfterRestore = pendingBinding()
  const analysisAfter = analysisOf(bindingAfterRestore)
  ok('旧代次 analyzeChapter 在还原提交后返回 fenced（放弃结果）', oldResult?.ok === false && oldResult?.status === 'fenced', JSON.stringify({ status: oldResult?.status, ok: oldResult?.ok }))
  ok('旧代次结果未写库：binding 仍为 running（未变 done/failed），事件与提案未更新',
    bindingAfterRestore?.id === oldBindingId && analysisAfter.status === 'running'
      && analysisAfter.request_id === begun.request_id
      && Array.isArray(bindingAfterRestore?.event_ids) && bindingAfterRestore.event_ids.length === 0,
    JSON.stringify({ id: bindingAfterRestore?.id, status: analysisAfter.status, events: bindingAfterRestore?.event_ids?.length }))

  // 直接调用写入口：旧代次上下文里的时态写函数必须被拒，且库不变
  let finishErr = null
  await Fence.runInRestoreGeneration(genBefore, async () => {
    try {
      Temporal.finishAnalysis({ workId, chapterId, bindingId: oldBindingId, status: 'failed', error: 'stale-write', provider: 'fake', requestId: begun.request_id, attempt: begun.attempts })
    } catch (e) { finishErr = e }
  })
  let impactErr = null
  await Fence.runInRestoreGeneration(genBefore, async () => {
    try {
      Temporal.markDownstreamStale({ workId, fromChapterId: chapterId, reason: 'stale-old-task' })
    } catch (e) { impactErr = e }
  })
  ok('旧代次 finishAnalysis / markDownstreamStale 被拒（RESTORE_FENCED）', finishErr?.code === 'RESTORE_FENCED' && impactErr?.code === 'RESTORE_FENCED', `${finishErr?.code}/${impactErr?.code}`)
  ok('被拒后 binding 仍未被旧代次改动', analysisOf(pendingBinding()).status === 'running' && analysisOf(pendingBinding()).request_id === begun.request_id)

  // 新代次：新的保存产生新的 pending 提案，新代次分析正常写入
  const secondSave = save('<p>第二版正文：林川在旧站台捡到一本登记簿。</p>')
  const newBindingId = pendingBinding()?.id
  const newGen = Fence.currentRestoreGeneration()
  const newResult = await Fence.runInRestoreGeneration(newGen, () => Temporal.analyzeChapter({
    workId, chapterId, provider: 'fake', model: 'fake-model',
    generate: async () => JSON.stringify({ events: [] }),
  }))
  const newBinding = pendingBinding()
  ok('新代次 analyzeChapter 正常完成并写入 done', newResult?.ok === true && newResult?.status === 'done' && newBinding?.id === newBindingId && analysisOf(newBinding).status === 'done',
    JSON.stringify({ ok: newResult?.ok, status: newResult?.status, dbStatus: analysisOf(newBinding).status, newBindingId }))
  ok('新保存确实替换了旧 pending 提案', secondSave?.recorded === true && newBindingId !== oldBindingId, `${newBindingId} vs ${oldBindingId}`)

  // ── C. 还原失败（rollback）：旧代次任务不受影响，仍能正常完成写库 ──
  section('C. 还原失败回滚：旧代次保持一致')
  const thirdSave = save('<p>第三版正文：旧站台的登记簿上写着一个新名字。</p>')
  const thirdBindingId = pendingBinding()?.id
  const genForThird = Fence.currentRestoreGeneration()
  let releaseSecond
  const gate2 = new Promise((resolve) => { releaseSecond = resolve })
  const pendingThird = Fence.runInRestoreGeneration(genForThird, () => Temporal.analyzeChapter({
    workId, chapterId, provider: 'fake', model: 'fake-model',
    generate: async () => { await gate2; return JSON.stringify({ events: [] }) },
  }))
  ok('准备：旧代次任务进入 running', thirdSave?.recorded === true && analysisOf(pendingBinding()).status === 'running' && pendingBinding()?.id === thirdBindingId)
  const failHandle = Fence.beginRestoreGeneration()
  ok('还原开始时代次已递增', Fence.currentRestoreGeneration() === genForThird + 1)
  failHandle.rollback()
  ok('还原失败回滚后代次恢复原值', Fence.currentRestoreGeneration() === genForThird)
  releaseSecond()
  const thirdResult = await pendingThird
  const thirdBinding = pendingBinding()
  ok('回滚后旧代次任务正常完成（结果写库）', thirdResult?.ok === true && thirdResult?.status === 'done' && thirdBinding?.id === thirdBindingId && analysisOf(thirdBinding).status === 'done',
    JSON.stringify({ ok: thirdResult?.ok, status: thirdResult?.status, dbStatus: analysisOf(thirdBinding).status }))
}

// ── D. 一键成书引擎：内存态运行 / 恢复 fencing（内存 SQLite）─────────────────
section('D. OCB AutopilotEngine：旧代次任务被拒 / 新代次 recover 正常')
const { ensureAutopilotSchema } = await import('../ai/one-click-book/autopilot/schema.mjs')
const { AutopilotStore } = await import('../ai/one-click-book/autopilot/store.mjs')
const { AutopilotEngine } = await import('../ai/one-click-book/autopilot/engine.mjs')
const { normalizeWizardData, buildConsent } = await import('../ai/one-click-book/autopilot/wizard.mjs')
{
  const SAFE_PROSE = [
    '林川把车票压在掌心，纸边被汗浸软。站台尽头的灯管一闪一灭，像有人在数拍子。他没有往前走，先听了一分钟，确认脚下没有回声。',
    '老周说过，旧站台只在夜班车过后开一次门。林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。他记下时间，翻开随身带的笔记本，写下“二十三点四十七分”。',
    '门确实开了。不是他面前这扇，而是检票口后面那道窄缝。风从缝里出来，带着旧报纸和机油的味道。林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
    '他走进去时没有回头。身后那盏灯管终于灭了，站台安静得只剩他的脚步。笔记本上的时间还在，纸页却没有再翻动。',
    '通道尽头有一张桌子，桌上放着一本登记簿。林川翻开第一页，看见一个名字，笔迹很新。他把这一页拍下来，又把本子按原样合上，退回到灯下。',
    '回程的台阶比来时多。他数到第三十级时停下，听见上面有人在咳嗽。咳嗽声很短，随后是一句听不清的问话。林川没有回答，把车票举到灯下。',
    '问话的人没有再说话。台阶上面的门开了一线，光落下来，正好照亮他手里的票根。林川把票收回口袋，抬脚往上走。',
  ].join('\n\n')
  const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex')
  const makeDeps = ({ callModel } = {}) => {
    const state = { calls: [], drafts: new Map(), draftSeq: 0, committed: [], blueprints: new Map() }
    const usage = { prompt_tokens: 120, completion_tokens: 60, reasoning_tokens: 20, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, total_tokens: 180 }
    const deps = {
      buildContext: async ({ chapterId }) => ({
        text: `上下文（章 ${chapterId}）：旧站台、林川、老周。`,
        context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }],
        integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 900,
        mandatory: { items: [], oversized: [], empty_items: [], overflow: false, contract_status: 'none' },
      }),
      callModel: async ({ chapterId, prompt }) => {
        state.calls.push({ chapterId })
        if (callModel) {
          const override = await callModel({ chapterId, prompt, usage })
          if (override !== undefined) return override
        }
        if (prompt.includes('结构编辑')) {
          return { text: JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900 }), usage, finish_reason: 'stop', model: 'fake', channel: 'direct', provider: 'fake' }
        }
        if (prompt.includes('状态记录员')) {
          return { text: JSON.stringify({ events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], memory: '林川发现登记簿上有一个新名字。' }), usage, finish_reason: 'stop', model: 'fake', channel: 'direct', provider: 'fake' }
        }
        if (prompt.includes('网文编辑')) {
          return { text: JSON.stringify({ verdict: 'pass', severity: 'none', summary: '通过', findings: [] }), usage, finish_reason: 'stop', model: 'fake', channel: 'direct', provider: 'fake' }
        }
        return { text: SAFE_PROSE, usage, finish_reason: 'stop', model: 'fake', channel: 'direct', provider: 'fake' }
      },
      scanRedlines: () => ({ total: 0, hits: [] }),
      continuityCheck: () => ({ status: 'pass', ok: true, findings: [], checked: ['chapter_length'] }),
      saveDraft: ({ text }) => { state.draftSeq += 1; state.drafts.set(state.draftSeq, String(text)); return { draft_id: state.draftSeq } },
      readDraft: ({ draftId }) => ({ text: state.drafts.get(Number(draftId)) || '' }),
      saveBlueprint: ({ chapterId, blueprint }) => { state.blueprints.set(Number(chapterId), JSON.stringify(blueprint)) },
      getChapterMeta: ({ chapterId }) => ({ has_content: false, title: `章${chapterId}`, target_words: 600, blueprint_json: state.blueprints.get(Number(chapterId)) || '', content_sha256: '' }),
      workTitle: () => '测试作品',
      commitChapter: (args) => {
        const { chapterId, text, proposals } = args
        state.committed.push({ chapterId, chars: text.length })
        const textSha = sha256(text)
        return {
          sha256: textSha, stored_sha256: sha256(`<p>${text}</p>`), version_id: state.committed.length,
          replayed: false, notification: { status: 'sent' },
          receipt: {
            key: `${args.run?.run_id || 'run'}:chapter:${chapterId}`, text_sha256: textSha,
            stored_html_sha256: sha256(`<p>${text}</p>`),
            applied_proposals: (Array.isArray(proposals) ? proposals : []).map((p) => `${p.type}:${p.id}`),
          },
        }
      },
      proposeEvents: ({ events }) => (events || []).map((e, i) => ({ type: 'event', id: 100 + i })),
      proposeMemory: () => ({ type: 'memory', id: 200 }),
      settleProposals: () => ({ ok: true, applied: 2, rejected: 0, selected: 2 }),
      looksLikeBlueprint: (t) => /^\s*\{/.test(String(t)) && /"beats"/.test(String(t)),
      plainText: (h) => String(h),
      priceTable: null,
    }
    return { state, deps }
  }
  const mem = new DatabaseSync(':memory:')
  ensureAutopilotSchema(mem)
  const store = new AutopilotStore(mem)
  const consent = buildConsent({
    data: normalizeWizardData({
      automation: {
        budget_cny: 2, api_call_limit: 100,
        auto_propose_events: true, auto_propose_memory: true,
        auto_commit_events: false, auto_commit_memory: false,
        auto_repair: true, max_repairs_per_chapter: 2,
      },
    }),
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash',
    estimate: { version: 'e1', price_table_version: 'p1', status: 'known' },
  })
  const planChapters = [{ chapter_id: 1, title: '第1章', index: 1, target_words: 600, skip: false }]
  const created = store.createRun({
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'PLAN_READY', chaptersTotal: 1, automationScope: 'one_run',
    budgetMicros: 2_000_000, apiCallLimit: 100, idempotencyKey: `ns007-${Date.now()}-${Math.random()}`,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: 1, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known', cost_cny: { p50: '0.1' } }, style: {} },
  })
  const runId = created.run.run_id

  // 旧代次运行：第一次模型调用被闸门卡住（模拟在途模型请求）
  let releaseModel
  const modelGate = new Promise((resolve) => { releaseModel = resolve })
  let modelStarted = false
  let firstCall = true
  const { state: oldState, deps: oldDeps } = makeDeps({
    callModel: async () => {
      if (firstCall) {
        firstCall = false
        modelStarted = true
        await modelGate
      }
      return undefined
    },
  })
  oldDeps.priceTable = () => store.getPriceTable()
  const oldGen = Fence.currentRestoreGeneration()
  const engine = new AutopilotEngine({ store, deps: oldDeps })
  const oldTask = engine.start(runId)
  const started = await waitFor(() => modelStarted)
  if (!started) console.log('debug run:', JSON.stringify({ status: store.getRun(runId).status, failure: store.getRun(runId).failure_code, message: store.getRun(runId).failure_message }))
  ok('旧代次 OCB 运行启动并卡在在途模型调用', started && engine.isRunning(runId), `started=${started}`)

  // 模拟「还原提交」：代次提交 + 中止旧引擎任务 + 还原库把运行置回备份态（直接 SQL 模拟整库替换后的行）。
  const hRestore = Fence.beginRestoreGeneration()
  hRestore.commit()
  engine.abortAll('restore')
  mem.prepare("UPDATE ocb_runs SET status = 'PAUSED', current_step = ?, paused_at = ? WHERE run_id = ?")
    .run('还原后的备份状态', new Date().toISOString(), runId)
  const baseline = {
    status: store.getRun(runId).status,
    step: store.getRun(runId).current_step,
    steps: mem.prepare('SELECT COUNT(*) AS n FROM ocb_steps WHERE run_id = ?').get(runId).n,
    usage: mem.prepare('SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ?').get(runId).n,
    events: mem.prepare('SELECT COUNT(*) AS n FROM ocb_events WHERE run_id = ?').get(runId).n,
    decisions: mem.prepare('SELECT COUNT(*) AS n FROM ocb_decisions WHERE run_id = ?').get(runId).n,
  }
  releaseModel()
  await oldTask
  const afterOld = {
    status: store.getRun(runId).status,
    step: store.getRun(runId).current_step,
    steps: mem.prepare('SELECT COUNT(*) AS n FROM ocb_steps WHERE run_id = ?').get(runId).n,
    usage: mem.prepare('SELECT COUNT(*) AS n FROM ocb_usage WHERE run_id = ?').get(runId).n,
    events: mem.prepare('SELECT COUNT(*) AS n FROM ocb_events WHERE run_id = ?').get(runId).n,
    decisions: mem.prepare('SELECT COUNT(*) AS n FROM ocb_decisions WHERE run_id = ?').get(runId).n,
  }
  ok('旧代次 OCB 任务在还原提交后放弃：还原库状态/步骤/用量/事件/决策均未被旧任务改写',
    JSON.stringify(afterOld) === JSON.stringify(baseline) && afterOld.status === 'PAUSED' && afterOld.step === '还原后的备份状态',
    JSON.stringify({ baseline, afterOld }))
  ok('abortAll 后旧任务登记已清理（内存态不残留）', engine.isRunning(runId) === false)

  // 新代次：还原库（模拟为旧任务开始前的干净备份：无在途尝试/步骤/事件）里的活动 run 由 recover() 继续执行并落库。
  for (const table of ['ocb_usage', 'ocb_steps', 'ocb_events', 'ocb_decisions']) {
    mem.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId)
  }
  const resumedRun = store.transition(runId, 'RUNNING', { paused_at: null, failure_code: null, failure_message: null, current_step: '恢复运行' })
  ok('还原后 run 可重新进入活动态', resumedRun?.status === 'RUNNING', resumedRun?.status)
  const { state: newState, deps: newDeps } = makeDeps()
  newDeps.priceTable = () => store.getPriceTable()
  const newEngine = new AutopilotEngine({ store, deps: newDeps })
  const resumed = newEngine.recover()
  ok('新代次 recover() 恢复活动 run', Array.isArray(resumed.resumed) && resumed.resumed.some((r) => r.run_id === runId), JSON.stringify(resumed.resumed))
  await newEngine.wait(runId)
  const finalRun = store.getRun(runId)
  const commitSteps = store.listSteps(runId).filter((s) => s.step === 'COMMIT' && s.status === 'DONE')
  const usageRows = store.listUsage(runId)
  ok('新代次 OCB 运行正常完成并落库（EXPORT_READY + COMMIT DONE + usage 记录）',
    finalRun.status === 'EXPORT_READY' && commitSteps.length >= 1 && usageRows.length > 0 && newState.committed.length >= 1,
    JSON.stringify({ status: finalRun.status, commits: commitSteps.length, usage: usageRows.length, failure: finalRun.failure_code || '' }))
  mem.close()
}

console.log('\n' + '─'.repeat(52))
console.log(`NS-007 残余围栏离线回归：通过 ${pass} / 失败 ${fails.length}`)
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f.name}${f.detail ? '  — ' + f.detail : ''}`)
}
try { db.close() } catch { /* 已关闭 */ }
try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响断言 */ }
process.exit(fails.length ? 1 : 0)
