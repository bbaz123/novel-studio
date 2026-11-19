#!/usr/bin/env node
/**
 * 一键成书 · AI 模式离线验收（零计费）。
 *
 * 分两层：
 *   A. 纯单元：价格/usage 口径、向导校验与授权 hash、SQLite 账本与状态机；
 *   B. 引擎：用**注入的假模型/假上下文/假提交**跑完整逐章链路，覆盖
 *      成功路径、质量修复、调用上限、预算不足、断点恢复不重复付费、提案授权。
 *
 * 不启动服务器、不访问网络、不读取 data/。所有临时库都在仓库内 `.dsh/tmp/`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const TMP_ROOT = path.join(REPO, '.dsh', 'tmp', `ocb-ai-${process.pid}`)
fs.mkdirSync(TMP_ROOT, { recursive: true })

const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail })
    console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, error: e })
    console.log(`✗ ${name}\n    ${e && e.message}`)
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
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

const {
  normalizeUsage, computeCostMicros, builtinReferenceTable, normalizePriceTable, formatCny, estimateTokensFromChars,
  estimateNextCallMicros,
} = await import('../ai/one-click-book/autopilot/pricing.mjs')
const { ensureAutopilotSchema } = await import('../ai/one-click-book/autopilot/schema.mjs')
const { AutopilotStore, canTransition } = await import('../ai/one-click-book/autopilot/store.mjs')
const {
  normalizeWizardData, validateStep, buildConsent, estimateRun, selectExistingChapters, progressPercent, stepsForMode, stableStringify,
} = await import('../ai/one-click-book/autopilot/wizard.mjs')
const { AutopilotEngine, evaluateChapterQuality, extractJson } = await import('../ai/one-click-book/autopilot/engine.mjs')
const { runPreflight } = await import('../ai/one-click-book/autopilot/preflight.mjs')
const { provisionNewWork, applyCandidates } = await import('../ai/one-click-book/autopilot/provision.mjs')

// ── A1. 价格与 usage ─────────────────────────────────────────────────────
check('A1 usage 归一化：缺失即 unknown，不伪装成 0', () => {
  const u = normalizeUsage(null)
  assertEqual(u.usage_available, false, 'usage_available')
  assertEqual(u.total_tokens, 0, 'total_tokens')
  assertEqual(u.usage_unknown_reason, 'PROVIDER_NO_USAGE', 'reason')
  const ok = normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens_details: { reasoning_tokens: 5 } })
  assertEqual(ok.usage_available, true, '可用')
  assertEqual(ok.prompt_cache_miss_tokens, 60, 'miss')
  assertEqual(ok.reasoning_tokens, 5, 'reasoning')
  return '缺失→unknown；有值→逐字段'
})

check('A2 成本用整数微元计算（无浮点尾差）', () => {
  const table = builtinReferenceTable()
  const usage = normalizeUsage({ prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1_000_000, completion_tokens: 0 })
  const cost = computeCostMicros('deepseek-flash', usage, table)
  assertEqual(cost.status, 'known', 'known')
  // ¥2 / 1M prompt（未命中）= 2_000_000 微元
  assertEqual(String(cost.cost_micros), '2000000', '成本微元')
  const unknownModel = computeCostMicros('not-priced', usage, table)
  assertEqual(unknownModel.status, 'unknown', '未定价 unknown')
  assertEqual(unknownModel.reason, 'MODEL_NOT_PRICED', '原因')
  assertEqual(computeCostMicros('deepseek-flash', normalizeUsage(null), table).status, 'unknown', '无 usage unknown')
  return '¥2/1M = 2000000 微元；未定价与无 usage 都 unknown'
})

check('A3 价格表可配置且带版本；非法价格不会被当成 0', () => {
  const t = normalizePriceTable({ version: 'v-test', effective_at: '2026-01-01T00:00:00Z', models: { m1: { prompt_cache_hit: 1, prompt_cache_miss: 2, completion: 3 }, bad: { completion: -5 } } })
  assertEqual(t.version, 'v-test', 'version')
  assert(t.models.m1, '合法模型保留')
  assert(!t.models.bad, '负价格被丢弃（该模型未定价）')
  assert(Number(formatCny(1_500_000)) === 1.5, `formatCny 实际 ${formatCny(1_500_000)}`)
  assert(Number(formatCny(200)) === 0.0002, `formatCny 微额实际 ${formatCny(200)}`)
  // 预算预占必须把 max_tokens 上界算进去：只按输入字符估算会系统性低估长文。
  const low = estimateNextCallMicros({ model: 'deepseek-flash', priceTable: builtinReferenceTable(), chars: 200, maxTokens: 600 })
  const high = estimateNextCallMicros({ model: 'deepseek-flash', priceTable: builtinReferenceTable(), chars: 200, maxTokens: 6000 })
  assert(Number(high) > Number(low), `max_tokens 上界必须抬高预占：${low} → ${high}`)
  return 'v-test / bad 被丢弃 / 1.5 CNY / max_tokens 预占生效'
})

// ── A4. 向导校验 / 授权 ──────────────────────────────────────────────────
check('A4 作品名为空不能进入下一步（不创建作品、不调用 AI）', () => {
  const r = validateStep('name', { title: '   ' })
  assertEqual(r.ok, false, '必须拒绝')
  assert(r.errors.some((e) => e.field === 'title'), '必须指出 title')
  const good = validateStep('name', { title: '雾城档案' })
  assertEqual(good.ok, true, '有名称通过')
  assertEqual(good.data.name.title, '雾城档案', '标题规范化')
  return '空名称 BLOCK；有名称 PASS'
})

check('A5 自动化授权互斥：跳过已有正文 vs 允许覆盖', () => {
  const r = validateStep('automation', { skip_existing_content: true, overwrite_existing_content: true })
  assertEqual(r.ok, false, '必须拒绝同时打开')
  const good = validateStep('automation', { skip_existing_content: true, overwrite_existing_content: false, budget_cny: 99 })
  assertEqual(good.ok, true, '正常通过')
  assertEqual(good.data.automation.budget_cny, 2, '预算被安全上限截断到 2 元')
  return '互斥被拒绝；budget 上限 2 CNY'
})

check('A6 授权 hash 覆盖花钱与写正典的字段（改一项 hash 就变）', () => {
  const data = normalizeWizardData({ automation: { budget_cny: 1.5, api_call_limit: 20, auto_commit_events: false } })
  const est = { version: 'e1', price_table_version: 'p1', status: 'known', chapters: 4 }
  const a = buildConsent({ data, workId: 1, mode: 'existing', channel: 'auto', configId: 1, model: 'deepseek-flash', estimate: est })
  const b = buildConsent({ data: { ...data, automation: { ...data.automation, budget_cny: 1.6 } }, workId: 1, mode: 'existing', channel: 'auto', configId: 1, model: 'deepseek-flash', estimate: est })
  assert(a.hash !== b.hash, '预算变化必须改变 hash')
  const c = buildConsent({ data, workId: 1, mode: 'existing', channel: 'auto', configId: 1, model: 'deepseek-flash', estimate: est })
  assertEqual(a.hash, c.hash, '同样输入必须同 hash')
  const d = buildConsent({ data, workId: 1, mode: 'existing', channel: 'auto', configId: 1, model: 'deepseek-flash', estimate: { ...est, chapters: 5 } })
  assert(d.hash !== a.hash, '估算章节数变化必须改变 hash（防止估算后偷改章节范围）')
  const unpricedAcked = buildConsent({ data: { ...data, automation: { ...data.automation, accept_unpriced: true } }, workId: 1, mode: 'existing', channel: 'auto', configId: 1, model: 'deepseek-flash', estimate: est })
  assertEqual(unpricedAcked.hash, a.hash, '费用未知的"接受"不改变授权范围 hash（但会写进 consent_json）')
  assertEqual(unpricedAcked.consent.accepted_unpriced, true, '接受位必须落进 consent')
  return `${a.hash.slice(0, 12)}… 稳定`
})

check('A7 估算：未定价模型给 unknown 而不是 0', () => {
  const known = estimateRun({ chapters: 4, wordsPerChapter: 2000, model: 'deepseek-flash', priceTable: builtinReferenceTable(), automation: { auto_repair: true, max_repairs_per_chapter: 2 } })
  assertEqual(known.status, 'known', 'known')
  assert(Number(known.cost_micros.p50) > 0, 'p50 必须为正')
  assert(Number(known.cost_micros.max) >= Number(known.cost_micros.p90), 'max >= p90')
  assert(known.calls.p50 > 0 && known.calls.max >= known.calls.p90, '调用次数分层')
  const unknown = estimateRun({ chapters: 2, wordsPerChapter: 1000, model: 'no-such-model', priceTable: builtinReferenceTable(), automation: {} })
  assertEqual(unknown.status, 'unknown', '未定价 unknown')
  assertEqual(unknown.cost_micros.p50, null, '金额必须是 null 不是 0')
  return 'known 有 P50/P90/MAX；未定价 null'
})

check('A8 已有章节选择：已有正文默认跳过，覆盖必须显式授权', () => {
  const chapters = [
    { chapter_id: 1, index: 1, title: 'A', content: '有正文' },
    { chapter_id: 2, index: 2, title: 'B', content: '' },
    { chapter_id: 3, index: 3, title: 'C', content: '有正文' },
  ]
  const skip = selectExistingChapters({ chapters, automation: { skip_existing_content: true, overwrite_existing_content: false }, contentOf: (c) => c.content })
  assertEqual(skip.filter((c) => c.skip).length, 2, '两章跳过')
  assertEqual(skip.find((c) => c.chapter_id === 2).skip, false, '空章可写')
  const overwrite = selectExistingChapters({ chapters, automation: { skip_existing_content: false, overwrite_existing_content: true }, contentOf: (c) => c.content })
  assertEqual(overwrite.filter((c) => c.skip).length, 0, '授权覆盖后不跳过')
  return '默认跳过 2 章；授权覆盖后 0 跳过'
})

check('A9 进度百分比按真实完成量计算', () => {
  assertEqual(progressPercent({ chaptersDone: 0, chaptersTotal: 10, stageIndex: 0 }), 0, '起点')
  assertEqual(progressPercent({ chaptersDone: 5, chaptersTotal: 10, stageIndex: 0 }), 50, '半程')
  assertEqual(progressPercent({ chaptersDone: 10, chaptersTotal: 10, finalStage: 'COMPLETED' }), 100, '完成')
  const mid = progressPercent({ chaptersDone: 2, chaptersTotal: 10, stageIndex: 5, stageCount: 10 })
  assert(mid >= 20 && mid < 30, `章内进度落在 20-30，实际 ${mid}`)
  return '0/50/100 与章内小步进'
})

// ── A10. 数据库账本 ─────────────────────────────────────────────────────
function freshDb() {
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  return db
}

check('A10 幂等 + 同作品互斥由数据库原子保证', () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const base = { workId: 7, mode: 'new', channel: 'direct', model: 'deepseek-flash', idempotencyKey: 'k1', plan: {}, consent: {} }
  const first = store.createRun(base)
  assertEqual(first.created, true, '首次创建')
  const again = store.createRun(base)
  assertEqual(again.created, false, '同 key 复用')
  assertEqual(again.run.run_id, first.run.run_id, '同一 run')
  let conflict = null
  try { store.createRun({ ...base, idempotencyKey: 'k2' }) } catch (e) { conflict = e }
  assert(conflict && conflict.code === 'WORK_RUN_ACTIVE', `必须拒绝同作品并发：${conflict && conflict.code}`)
  store.transition(first.run.run_id, 'CANCELLED')
  const after = store.createRun({ ...base, idempotencyKey: 'k3' })
  assertEqual(after.created, true, '终态后可再创建')
  return '复用 / 409 WORK_RUN_ACTIVE / 终态释放'
})

check('A11 状态机拒绝非法迁移（终态不可复活）', () => {
  assertEqual(canTransition('PLAN_READY', 'RUNNING'), true, 'PLAN_READY→RUNNING')
  assertEqual(canTransition('COMPLETED', 'RUNNING'), false, 'COMPLETED→RUNNING 非法')
  assertEqual(canTransition('RUNNING', 'PAUSED'), true, '可暂停')
  assertEqual(canTransition('PAUSED', 'RUNNING'), true, '可恢复')
  const db = freshDb()
  const store = new AutopilotStore(db)
  const run = store.createRun({ workId: 1, mode: 'new', channel: 'direct', model: 'm', idempotencyKey: 'x', consent: {}, plan: {} }).run
  store.transition(run.run_id, 'CANCELLED')
  let threw = false
  try { store.transition(run.run_id, 'RUNNING') } catch (e) { threw = e.code === 'INVALID_RUN_TRANSITION' }
  assert(threw, '必须抛 INVALID_RUN_TRANSITION')
  return '非法迁移被拒'
})

check('A12 usage 汇总把"未知费用"单独计数，不摊成 0', () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const run = store.createRun({ workId: 1, mode: 'new', channel: 'direct', model: 'm', idempotencyKey: 'u', consent: {}, plan: {} }).run
  store.recordUsage({ call_id: 'c1', run_id: run.run_id, stage: 'PROSE_GENERATION', success: true, usage_available: true, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, actual_cost_micros: 1234 })
  store.recordUsage({ call_id: 'c2', run_id: run.run_id, stage: 'STATE_PROPOSALS', success: false, usage_available: false, estimated_cost_micros: 500, actual_cost_micros: null, error_code: 'CALL_FAILED' })
  const s = store.usageSummary(run.run_id)
  assertEqual(s.calls, 2, '调用数')
  assertEqual(s.succeeded, 1, '成功')
  assertEqual(s.failed, 1, '失败')
  assertEqual(s.unknown_cost_calls, 1, '未知费用调用')
  assertEqual(s.actual_cost_micros, 1234, '真实费用只算 known')
  assertEqual(s.spent_micros, 1734, '预算占用=真实+估算预占')
  return 'unknown 单列；spent 含预占'
})

// ── A13. 新建作品落库 ────────────────────────────────────────────────────
check('A13 新建作品走正式表（作品/卷/章/设定/角色/剧情线/契约/红线）', () => {
  const db = freshDb()
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT DEFAULT '', author_note TEXT DEFAULT '', default_chapter_words INTEGER DEFAULT 2000, total_chapters INTEGER DEFAULT 0, story_structure TEXT DEFAULT '', narrative_pov TEXT DEFAULT '', style_positive TEXT DEFAULT '', ov_uri TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE volumes (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, title TEXT, summary TEXT DEFAULT '', position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE chapters (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, volume_id INTEGER, plotline_id INTEGER, parent_id INTEGER, title TEXT, summary TEXT DEFAULT '', content TEXT DEFAULT '', author_note TEXT DEFAULT '', blueprint_json TEXT DEFAULT '', target_words INTEGER DEFAULT 0, context_character_ids TEXT DEFAULT '', position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE world_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, title TEXT, content TEXT DEFAULT '', keywords TEXT DEFAULT '', is_pinned INTEGER DEFAULT 0, priority INTEGER DEFAULT 50, position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE terms (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, category_id INTEGER, title TEXT, content TEXT DEFAULT '', tags TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, name TEXT, identity TEXT DEFAULT '', appearance TEXT DEFAULT '', personality TEXT DEFAULT '', background TEXT DEFAULT '', status TEXT DEFAULT '', avatar_color TEXT DEFAULT '#8b5cf6', mes_example TEXT DEFAULT '', tags TEXT DEFAULT '', system_prompt TEXT DEFAULT '', aliases TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE character_relations (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, from_character_id INTEGER, to_character_id INTEGER, relation TEXT DEFAULT '', description TEXT DEFAULT '')`)
  db.exec(`CREATE TABLE character_knowledge (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, character_id INTEGER, fact_id INTEGER, fact_key TEXT DEFAULT '', state TEXT DEFAULT 'known', learned_chapter_id INTEGER, learned_chapter_index INTEGER DEFAULT 0, learned_scene_index INTEGER DEFAULT 0, story_time TEXT DEFAULT '', source TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT)`)
  db.exec(`CREATE TABLE plotlines (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, title TEXT, kind TEXT DEFAULT 'main', summary TEXT DEFAULT '', position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE writing_redlines (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, kind TEXT DEFAULT 'phrase', pattern TEXT, note TEXT DEFAULT '', exceptions TEXT DEFAULT '', enabled INTEGER DEFAULT 1, created_at TEXT)`)
  db.exec(`CREATE TABLE author_samples (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, title TEXT DEFAULT '', text TEXT DEFAULT '', chars INTEGER DEFAULT 0, content_hash TEXT DEFAULT '', source TEXT DEFAULT 'author', enabled INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE author_intents (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, chapter_id INTEGER DEFAULT 0, tier TEXT, text TEXT DEFAULT '', hard INTEGER DEFAULT 0, updated_at TEXT, UNIQUE(work_id, chapter_id, tier))`)
  db.exec(`CREATE TABLE chapter_contracts (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, chapter_id INTEGER, version INTEGER DEFAULT 1, contract_hash TEXT DEFAULT '', status TEXT DEFAULT 'active', contract_json TEXT DEFAULT '{}', note TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  const data = normalizeWizardData({
    name: { title: '测试之书', premise: '一个测试', genre: '悬疑' },
    basis: { total_chapters: 3, volumes: 1, words_min: 800, words_max: 1000, pov: '第三人称限知', era: '近未来' },
    world: [{ title: '旧站台', content: '废弃的地铁站' }],
    cast: [{ name: '林川', identity: '记者', relations: '林川→老周:师生' }, { name: '老周', identity: '站长' }],
    plot: {
      lines: [{ title: '主线', kind: 'main', goal: '查清旧站台' }],
      chapters: [{ index: 1, title: '夜班车', goal: '进入旧站台', must_include: '车票', hook: '门开了' }],
    },
    style: { style_positive: '克制', banned_words: '简直', samples: '样文一段。', author_intent: '保持冷峻' },
  })
  const out = provisionNewWork({ db, data })
  assertEqual(out.counts.chapters, 3, '章节数')
  assertEqual(out.counts.volumes, 1, '卷数')
  assertEqual(out.counts.characters, 2, '角色数')
  assertEqual(out.counts.relations, 1, '关系解析')
  assertEqual(out.counts.contracts, 1, '章契约')
  assertEqual(db.prepare('SELECT COUNT(*) AS n FROM writing_redlines WHERE work_id = ?').get(out.work_id).n, 1, '红线')
  assertEqual(db.prepare('SELECT content FROM chapters WHERE id = ?').get(out.chapter_ids[0]).content, '', '新章不写正文')
  assertEqual(db.prepare('SELECT title FROM chapters WHERE id = ?').get(out.chapter_ids[0]).title, '夜班车', '章标题来自大纲')
  // 候选确认后才写入
  const applied = applyCandidates({ db, workId: out.work_id, kind: 'world', candidates: [{ title: '灯塔', content: '海岸' }] })
  assertEqual(applied.created, 1, '候选写入')
  return `work#${out.work_id}：3 章 / 2 角色 / 1 契约 / 1 红线`
})

// ── B. 引擎（假依赖，零计费）────────────────────────────────────────────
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

function makeFakeDeps({ prose = () => SAFE_PROSE, failProseAt = 0, budget = 2_000_000, callLimit = 100 } = {}) {
  const state = {
    calls: [], drafts: new Map(), draftSeq: 0, committed: [], savedBlueprints: [], blueprints: new Map(),
    failProseAt, proseCalls: 0, usage: {
      prompt_tokens: 120, completion_tokens: 60, reasoning_tokens: 20,
      prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, total_tokens: 180,
    },
  }
  const deps = {
    buildContext: async ({ chapterId }) => ({
      text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接、未闭合伏笔。`,
      context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }, { id: 'story_state', trimmed_chars: 5 }],
      integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 900,
    }),
    callModel: async ({ chapterId, stage, prompt }) => {
      state.calls.push({ chapterId, stage })
      if (prompt.includes('结构编辑')) {
        return { text: JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900 }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      if (prompt.includes('状态记录员')) {
        return { text: JSON.stringify({ events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], memory: '林川发现旧站台登记簿上有一个新名字。' }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      // 正文 / 修复
      state.proseCalls += 1
      if (state.failProseAt && state.proseCalls >= state.failProseAt) {
        const err = new Error('fake provider 断线')
        err.code = 'FAKE_DISCONNECT'
        throw err
      }
      const text = typeof prose === 'function' ? prose({ call: state.proseCalls, stage }) : prose
      return { text: String(text), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    },
    scanRedlines: () => ({ total: 0, hits: [] }),
    continuityCheck: () => ({ ok: true, findings: [], checked: ['chapter_length'] }),
    saveDraft: ({ text }) => { state.draftSeq += 1; state.drafts.set(state.draftSeq, String(text)); return { draft_id: state.draftSeq } },
    readDraft: ({ draftId }) => ({ text: state.drafts.get(Number(draftId)) || '' }),
    saveBlueprint: ({ chapterId, blueprint }) => {
      state.savedBlueprints.push(blueprint)
      state.blueprints.set(Number(chapterId), JSON.stringify(blueprint))
    },
    getChapterMeta: ({ chapterId }) => ({
      has_content: false, title: `章${chapterId}`, target_words: 600,
      blueprint_json: state.blueprints.get(Number(chapterId)) || '',
    }),
    workTitle: () => '测试作品',
    commitChapter: ({ chapterId, text }) => {
      state.committed.push({ chapterId, chars: text.length })
      return { sha256: sha256(text), stored_sha256: sha256(`<p>${text}</p>`), version_id: state.committed.length }
    },
    proposeEvents: ({ events }) => events.map((e, i) => ({ type: 'event', id: 100 + i })),
    proposeMemory: () => ({ type: 'memory', id: 200 }),
    settleProposals: () => ({ ok: true, applied: 2, rejected: 0, selected: 2 }),
    looksLikeBlueprint: (t) => /^\s*\{/.test(String(t)) && /"beats"/.test(String(t)),
    plainText: (h) => String(h),
    priceTable: null,
  }
  return { state, deps }
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}
import { createHash } from 'node:crypto'

async function makeRun({ db, store, chapters = 2, budgetMicros = 2_000_000, apiCallLimit = 100, flags = {} }) {
  const consent = buildConsent({
    data: normalizeWizardData({
      automation: {
        budget_cny: 2, api_call_limit: apiCallLimit,
        auto_propose_events: true, auto_propose_memory: true,
        auto_commit_events: false, auto_commit_memory: false,
        auto_repair: true, max_repairs_per_chapter: 2, ...flags,
      },
    }),
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash',
    estimate: { version: 'e1', price_table_version: 'p1', status: 'known' },
  })
  const planChapters = Array.from({ length: chapters }, (_, i) => ({ chapter_id: i + 1, title: `第${i + 1}章`, index: i + 1, target_words: 600, skip: false }))
  const created = store.createRun({
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'PLAN_READY', chaptersTotal: chapters, automationScope: 'one_run',
    budgetMicros, apiCallLimit, idempotencyKey: `test-${Math.random()}`,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: 1, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known', cost_cny: { p50: '0.1' } }, style: {} },
  })
  created.run.plan = { ...created.run.plan, chapters: planChapters }
  return created.run
}

await checkAsync('B1 成功路径：逐章 上下文→蓝图→正文→门禁→提案→提交', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `结束状态（实际 ${done.status}：${done.failure_code || ''}）`)
  assertEqual(state.committed.length, 2, '提交章数')
  assertEqual(state.savedBlueprints.length, 2, '蓝图数')
  assertEqual(store.countCalls(run.run_id), 6, '调用次数 = 2章×(蓝图+正文+提案)')
  const commits = store.listSteps(run.run_id).filter((s) => s.step === 'COMMIT' && s.status === 'DONE')
  assertEqual(commits.length, 2, 'COMMIT 步骤')
  assert(commits[0].detail.stored_sha256, '必须记录 stored_sha256')
  const decisions = store.listDecisions(run.run_id)
  assert(decisions.some((d) => d.decision === 'CHAPTER_COMMIT_AUTO'), '必须有自动提交决策')
  assert(decisions.some((d) => d.decision === 'PROPOSAL_PENDING_AUTHOR'), '未授权自动提交时必须留待确认')
  const events = store.listEvents(run.run_id)
  assert(events.some((e) => e.type === 'chapter_committed'), '提交事件')
  const usage = store.usageSummary(run.run_id)
  assert(usage.actual_cost_micros > 0, '真实费用必须落账')
  return `${done.status}，2 章提交，6 次调用，${events.length} 条事件`
})

await checkAsync('B2 同作品并发 run 被拒（数据库原子）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const run = await makeRun({ db, store, chapters: 1 })
  let conflict = null
  try {
    store.createRun({
      workId: 1, mode: 'existing', channel: 'direct', model: 'deepseek-flash',
      idempotencyKey: 'other', consent: {}, plan: {},
    })
  } catch (e) { conflict = e }
  assert(conflict && conflict.code === 'WORK_RUN_ACTIVE', '必须 409')
  return `${run.run_id} 活动期间第二个 run 被拒`
})

await checkAsync('B3 质量门禁失败 → 有界修复 → 重新检查 → 通过', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  let proseCall = 0
  const { state, deps } = makeFakeDeps({
    prose: () => {
      proseCall += 1
      // 第一次故意写短（< 60% 目标），修复后给合格正文。
      return proseCall === 1 ? '太短了。' : SAFE_PROSE
    },
  })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `结束时状态（${done.failure_code || ''}）`)
  assert(state.calls.some((c) => c.stage === 'REPAIRING'), '必须发生修复调用')
  const decisions = store.listDecisions(run.run_id)
  assert(decisions.some((d) => d.decision === 'QUALITY_REPAIR_REQUESTED'), '修复前必须留下失败决策')
  const quality = store.listSteps(run.run_id).filter((s) => s.step === 'QUALITY_CHECK')
  assert(quality.some((s) => s.status === 'DONE'), '修复后必须重新检查并通过')
  assertEqual(state.committed.length, 1, '最终提交')
  return `修复 ${state.calls.filter((c) => c.stage === 'REPAIRING').length} 次后通过`
})

await checkAsync('B4 修复达上限仍失败 → BLOCKED，不写正文', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ prose: () => '短。' })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'BLOCKED', `必须 BLOCKED（实际 ${done.status}）`)
  assertEqual(done.failure_code, 'QUALITY_GATE_FAILED', '失败码')
  assertEqual(state.committed.length, 0, '不得提交正文')
  const repairs = state.calls.filter((c) => c.stage === 'REPAIRING').length
  assertEqual(repairs, 2, `修复次数必须等于上限 2（实际 ${repairs}）`)
  return `${done.failure_code}，修复 ${repairs} 次，0 提交`
})

await checkAsync('B5 调用次数上限 → BLOCKED，不再发起新调用', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2, apiCallLimit: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(done.failure_code, 'API_CALL_LIMIT_REACHED', '失败码')
  assertEqual(store.countCalls(run.run_id), 1, '只允许 1 次调用')
  assertEqual(state.committed.length, 0, '0 提交')
  return `${done.failure_code}，调用 ${store.countCalls(run.run_id)} 次`
})

await checkAsync('B6 预算不足 → 在付费调用前 BLOCKED', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, budgetMicros: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(done.failure_code, 'BUDGET_REACHED', '失败码')
  assertEqual(state.calls.length, 0, '不得发起任何付费调用')
  return `${done.failure_code}，0 次模型调用`
})

await checkAsync('B7 断点恢复：已提交章节不重复付费', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  // 第二次正文调用断线 → 第 1 章完成、第 2 章 BLOCKED
  let disconnect = true
  let proseCalls = 0
  const { state, deps } = makeFakeDeps({
    prose: () => {
      proseCalls += 1
      if (disconnect && proseCalls >= 2) {
        const err = new Error('fake 断线')
        err.code = 'FAKE_DISCONNECT'
        throw err
      }
      return SAFE_PROSE
    },
  })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  let blocked = store.getRun(run.run_id)
  assertEqual(blocked.status, 'BLOCKED', `第一次必须 BLOCKED（实际 ${blocked.status}）`)
  const callsBefore = store.listUsage(run.run_id).length
  const chapter1CallsBefore = store.listUsage(run.run_id).filter((u) => Number(u.chapter_id) === 1).length
  disconnect = false
  // 作者重试：先恢复状态，再让引擎从断点继续
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `重试后必须完成（实际 ${done.status}：${done.failure_code || ''}）`)
  const chapter1CallsAfter = store.listUsage(run.run_id).filter((u) => Number(u.chapter_id) === 1).length
  assertEqual(chapter1CallsAfter, chapter1CallsBefore, '第 1 章不得重复调用')
  assertEqual(state.committed.filter((c) => c.chapterId === 1).length, 1, '第 1 章只提交一次')
  assert(store.listUsage(run.run_id).length > callsBefore, '第 2 章重试产生新调用记录')
  return `断线→BLOCKED→重试→EXPORT_READY；第1章调用 ${chapter1CallsBefore} 次未增加`
})

await checkAsync('B8 提案自动提交需显式授权；授权后走 settle 并记账', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { deps } = makeFakeDeps()
  let settleCalls = 0
  deps.settleProposals = () => { settleCalls += 1; return { ok: true, applied: 2 } }
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_commit_events: true, auto_commit_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(settleCalls, 1, '授权后必须调用一次 settle')
  const decisions = store.listDecisions(run.run_id)
  assert(decisions.some((d) => d.decision === 'PROPOSAL_AUTO_COMMIT'), '自动提交决策必须留痕')
  return 'settle=1，决策留痕'
})

await checkAsync('B9 暂停在安全断点生效，恢复后继续', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({
    prose: () => SAFE_PROSE,
  })
  deps.priceTable = () => store.getPriceTable()
  // 第 1 章提交后由"作者"暂停；引擎应在下一章开始前停下。
  const origCommit = deps.commitChapter
  deps.commitChapter = (args) => {
    const out = origCommit(args)
    if (state.committed.length === 1) store.transition(args.run.run_id, 'PAUSED', { paused_at: new Date().toISOString() })
    return out
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const paused = store.getRun(run.run_id)
  assertEqual(paused.status, 'PAUSED', `必须 PAUSED（实际 ${paused.status}）`)
  assertEqual(state.committed.length, 1, '只提交第 1 章')
  store.transition(run.run_id, 'RUNNING', { paused_at: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '恢复后完成')
  assertEqual(state.committed.length, 2, '两章都提交')
  return 'PAUSED→RESUME→EXPORT_READY'
})

await checkAsync('B10 质检达上限阻塞后，重试会重置该章修复预算（草稿与已付费调用保留）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  let good = false
  const { state, deps } = makeFakeDeps({ prose: () => (good ? SAFE_PROSE : '短。') })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '第一次必须 BLOCKED')
  const before = store.getStep(run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(Number(before.detail.repairs_used), 2, '已用完 2 次修复')
  const callsBefore = store.countCalls(run.run_id)
  // 模拟服务端 retry：只重置"本次尝试的修复计数"，不重发已完成的模型调用。
  store.patchStepDetail({ runId: run.run_id, chapterId: 1, step: 'PROSE_GENERATION', patch: { repairs_used: 0 } })
  good = true
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '重试后必须完成')
  assertEqual(state.committed.length, 1, '最终提交 1 章')
  assert(store.countCalls(run.run_id) > callsBefore, '修复调用产生新账本行')
  return `BLOCKED→重置修复预算→EXPORT_READY（新增 ${store.countCalls(run.run_id) - callsBefore} 次调用）`
})

// ── C. 预检 ─────────────────────────────────────────────────────────────
check('C1 预检：空作品把"没有章节/没有配置"列为阻塞，而不是通过', () => {
  const db = freshDb()
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT DEFAULT '', default_chapter_words INTEGER DEFAULT 2000, total_chapters INTEGER DEFAULT 0, story_structure TEXT DEFAULT '', narrative_pov TEXT DEFAULT '', style_positive TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, summary TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.exec(`CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, volume_id INTEGER, plotline_id INTEGER, parent_id INTEGER, title TEXT, summary TEXT DEFAULT '', content TEXT DEFAULT '', author_note TEXT DEFAULT '', blueprint_json TEXT DEFAULT '', target_words INTEGER DEFAULT 0, context_character_ids TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.prepare("INSERT INTO works (title, total_chapters) VALUES ('空书', 5)").run()
  const pre = runPreflight({ db, workId: 1, resolveRoute: () => ({ ok: false, reason: 'NO_ROUTE' }), channel: 'direct' })
  assertEqual(pre.verdict, 'BLOCK', '必须 BLOCK')
  assert(pre.blocking_ids.includes('structure.chapters'), '缺章节是阻塞项')
  assert(pre.blocking_ids.includes('ai.route'), '无路由是阻塞项')
  assert(pre.warning_ids.length > 0, '缺设定必须是警告')
  return `${pre.summary.blocking} 阻塞 / ${pre.summary.warnings} 警告 / ${pre.summary.passed} 通过`
})

// ── 汇总 ────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
console.log(`\n一键成书 AI 离线验收：通过 ${results.length - failed.length} / 未通过 ${failed.length}（共 ${results.length} 条，零计费）`)
if (failed.length) {
  console.log('未通过：' + failed.map((f) => f.name).join('；'))
  process.exitCode = 1
}
fs.rmSync(TMP_ROOT, { recursive: true, force: true })
