#!/usr/bin/env node
/**
 * 审查整改离线回归 · 核心层（NS-014/015/017/018/036/038/042/043）。
 *
 * 零计费、零网络、只碰 :memory: 临时库：价格解析与用量完整性、在途尝试预占/结算/重启恢复、
 * 暂停闸、AI 草稿源基线冲突、阅读顺序投影、FINAL_REVIEW→COMPLETED 精确迁移。
 */
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const results = []
function check(name, fn) {
  try { const detail = fn(); results.push({ name, ok: true }); console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`); return true }
  catch (e) { results.push({ name, ok: false, error: e }); console.log(`✗ ${name}\n    ${e && e.message}`); return false }
}
async function checkAsync(name, fn) {
  try { const detail = await fn(); results.push({ name, ok: true }); console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`); return true }
  catch (e) { results.push({ name, ok: false, error: e }); console.log(`✗ ${name}\n    ${e && e.message}`); return false }
}
function assert(cond, message) { if (!cond) throw new Error(message || '断言失败') }
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || '不相等'}：实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`)
}

const {
  builtinReferenceTable, normalizePriceTable, normalizeUsage, validateUsageIntegrity,
  computeCostMicros, estimateNextCallMicros, estimateReserve, resolvePrice,
} = await import('../ai/one-click-book/autopilot/pricing.mjs')
const { ensureAutopilotSchema } = await import('../ai/one-click-book/autopilot/schema.mjs')
const { AutopilotStore, canTransition } = await import('../ai/one-click-book/autopilot/store.mjs')
const { normalizeWizardData, buildConsent, stableStringify } = await import('../ai/one-click-book/autopilot/wizard.mjs')
const { AutopilotEngine } = await import('../ai/one-click-book/autopilot/engine.mjs')
const { readingOrderChapters, listWorkChapters } = await import('../ai/one-click-book/autopilot/chapter-order.mjs')
const { createAutopilotService } = await import('../ai/one-click-book/autopilot/service.mjs')

const sha = (text) => createHash('sha256').update(String(text)).digest('hex')

// ── 价格 / 用量（NS-017 / NS-018）────────────────────────────────────────

check('NS-017 官方三笔回放：156 / 138 / 184 微元（高峰），原始精度与合计正确', () => {
  const table = builtinReferenceTable()
  const at = '2026-12-24T16:54:36+08:00' // 周四 16:54 北京 → 高峰
  const cases = [
    [{ prompt_tokens: 30, completion_tokens: 12, total_tokens: 42, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 30 }, '156', 'write_stream'],
    [{ prompt_tokens: 37, completion_tokens: 8, total_tokens: 45, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 37 }, '138', 'polish'],
    [{ prompt_tokens: 36, completion_tokens: 14, total_tokens: 50, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 36 }, '184', 'test'],
  ]
  let sumRaw = 0n
  for (const [raw, expect, label] of cases) {
    const usage = normalizeUsage(raw)
    assert(usage.usage_available === true, `${label}: usage 应完整`)
    const cost = computeCostMicros('deepseek-flash', usage, table, { at })
    assertEqual(cost.status, 'known', `${label}: 应可定价`)
    assertEqual(cost.cost_micros, expect, `${label}: 微元`)
    assertEqual(cost.price_period, 'peak', `${label}: 高峰时段`)
    assert(BigInt(cost.cost_raw_units) === BigInt(expect) * 1_000_000n, `${label}: 原始单位 = 微元×1e6（保留精度）`)
    sumRaw += BigInt(cost.cost_raw_units)
  }
  assert(sumRaw === 478n * 1_000_000n, `三笔合计应为 478 微元，实际 ${sumRaw}`)
  const raw0 = cases[0][0]
  // 闲时：周六 10:00 与工作日 10:00 都按闲时价（30×1 + 12×4 = 78 微元）
  const sat = computeCostMicros('deepseek-flash', normalizeUsage(raw0), table, { at: '2026-12-26T10:00:00+08:00' })
  assert(sat.status === 'known' && sat.cost_micros === '78' && sat.price_period === 'off_peak', `周末闲时 78/off_peak，实际 ${sat.cost_micros}/${sat.price_period}`)
  const wk10 = computeCostMicros('deepseek-flash', normalizeUsage(raw0), table, { at: '2026-12-24T10:00:00+08:00' })
  assertEqual(wk10.price_period, 'off_peak', '工作日 10:00 为闲时')
  const wk14 = computeCostMicros('deepseek-flash', normalizeUsage(raw0), table, { at: '2026-12-24T14:00:00+08:00' })
  assertEqual(wk14.price_period, 'peak', '工作日 14:00 起为高峰')
  const wk18 = computeCostMicros('deepseek-flash', normalizeUsage(raw0), table, { at: '2026-12-24T18:00:00+08:00' })
  assertEqual(wk18.price_period, 'off_peak', '工作日 18:00 回到闲时')
  return '156/138/184 微元（合计 478，原始单位精确）；闲时 78；工作日 14–18 为高峰'
})

check('NS-017 预占：800 字符 / 2200 输出 ≥ 19200 微元（最高单价 × 请求上界），未定价/失效零出站', () => {
  const table = builtinReferenceTable()
  const r = estimateReserve({ model: 'deepseek-flash', priceTable: table, chars: 800, maxTokens: 2200 })
  assert(r.ok, '应可解析')
  assert(BigInt(r.reserve_micros) >= 19200n, `预占应 ≥ 19200，实际 ${r.reserve_micros}`)
  assertEqual(r.price_period, 'max', '按跨时段最高单价')
  // ceil(800×1.6)=1280 输入 token × ¥2/1M + 2200 × ¥8/1M = 2560 + 17600 = 20160
  assertEqual(r.reserve_micros, '20160', '预占金额')
  assertEqual(estimateNextCallMicros({ model: 'deepseek-flash', priceTable: table, chars: 800, maxTokens: 2200 }), '20160', 'estimateNextCallMicros 同口径')
  // 不限时间：即使“现在”是闲时也按最高单价预占
  const low = estimateNextCallMicros({ model: 'deepseek-flash', priceTable: table, chars: 800, maxTokens: 600 })
  const high = estimateNextCallMicros({ model: 'deepseek-flash', priceTable: table, chars: 800, maxTokens: 6000 })
  assert(BigInt(high) > BigInt(low), 'max_tokens 上界越高预占越高')
  assertEqual(estimateNextCallMicros({ model: 'not-priced', priceTable: table, chars: 800, maxTokens: 2200 }), null, '未定价 → null（零出站）')
  // 价格失效（整表过期）→ 零出站
  const expired = normalizePriceTable({ version: 'old', effective_at: '2026-01-01T00:00:00+08:00', expires_at: '2026-06-01T00:00:00+08:00', currency: 'CNY', unit: 'micros_per_million_tokens', models: { 'deepseek-flash': { prompt_cache_hit: 0, prompt_cache_miss: 2000000, completion: 8000000 } } })
  assertEqual(estimateNextCallMicros({ model: 'deepseek-flash', priceTable: expired, chars: 800, maxTokens: 2200 }), null, '过期价格 → null')
  const rr = resolvePrice({ model: 'deepseek-flash', priceTable: expired, at: '2026-12-24T16:00:00+08:00' })
  assert(rr.ok === false && rr.reason === 'PRICE_EXPIRED', `过期解析应 PRICE_EXPIRED，实际 ${rr.reason}`)
  return '预占 20160 ≥ 19200；未定价/过期 → null'
})

check('NS-017 价格表：服务商 / 模型 / 有效期 / 时段解析；自定义表、低峰对照与损坏表', () => {
  const custom = normalizePriceTable({
    version: 'custom-v1', effective_at: '2026-12-20T00:00:00+08:00', expires_at: '2026-12-31T00:00:00+08:00',
    currency: 'CNY', unit: 'micros_per_million_tokens', source: 'author',
    models: { 'other-model': { prompt_cache_hit: 0, prompt_cache_miss: 3000, completion: 0 } },
    entries: [
      {
        provider: 'prov-a', model: 'm-x',
        effective_at: '2026-12-20T00:00:00+08:00', expires_at: '2026-12-31T00:00:00+08:00',
        prices: { prompt_cache_hit: 0, prompt_cache_miss: 400, completion: 900 },
        periods: [{ label: 'promo', days: [1, 2, 3, 4, 5], from: '09:00', to: '12:00', tz: 'Asia/Shanghai',
          prices: { prompt_cache_hit: 0, prompt_cache_miss: 200, completion: 500 } }],
      },
      {
        provider: 'prov-b', model: 'm-x',
        effective_at: '2026-12-20T00:00:00+08:00',
        prices: { prompt_cache_hit: 0, prompt_cache_miss: 800, completion: 1600 },
      },
    ],
  })
  const usage = normalizeUsage({ prompt_tokens: 500000, completion_tokens: 200000, total_tokens: 700000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500000 })
  const promo = computeCostMicros('m-x', usage, custom, { provider: 'prov-a', at: '2026-12-24T10:00:00+08:00' })
  assert(promo.status === 'known' && promo.cost_micros === '200' && promo.price_period === 'promo', `prov-a promo 应 200 微元/promo，实际 ${promo.cost_micros}/${promo.price_period}`)
  const normal = computeCostMicros('m-x', usage, custom, { provider: 'prov-a', at: '2026-12-24T15:00:00+08:00' })
  assert(normal.status === 'known' && normal.cost_micros === '380' && normal.price_period === 'default', `prov-a 默认应 380/default，实际 ${normal.cost_micros}/${normal.price_period}`)
  const other = computeCostMicros('m-x', usage, custom, { provider: 'prov-b', at: '2026-12-24T10:00:00+08:00' })
  assert(other.status === 'known' && other.cost_micros === '720', `prov-b 应 720，实际 ${other.cost_micros}`)
  const none = computeCostMicros('m-x', usage, custom, { provider: 'prov-c', at: '2026-12-24T10:00:00+08:00' })
  assert(none.status === 'unknown' && none.reason === 'MODEL_NOT_PRICED', `未登记服务商应 MODEL_NOT_PRICED，实际 ${none.reason}`)
  // 有效期外
  const expired = computeCostMicros('m-x', usage, custom, { provider: 'prov-a', at: '2027-01-02T10:00:00+08:00' })
  assert(expired.status === 'unknown' && expired.reason === 'PRICE_EXPIRED', `过期应 PRICE_EXPIRED，实际 ${expired.reason}`)
  const early = computeCostMicros('m-x', usage, custom, { provider: 'prov-a', at: '2026-12-19T10:00:00+08:00' })
  assert(early.status === 'unknown' && early.reason === 'PRICE_NOT_EFFECTIVE', `未生效应 PRICE_NOT_EFFECTIVE，实际 ${early.reason}`)
  // 自定时段未覆盖（只有 promo 时段且无全时段价）→ 明确未知，绝不静默用默认价
  const onlyPeriods = normalizePriceTable({
    version: 'period-only', currency: 'CNY', unit: 'micros_per_million_tokens',
    entries: [{ provider: 'p', model: 'm', effective_at: '2026-01-01T00:00:00+08:00',
      periods: [{ label: 'p', days: [1, 2, 3, 4, 5], from: '09:00', to: '10:00', tz: 'Asia/Shanghai', prices: { prompt_cache_hit: 0, prompt_cache_miss: 1000, completion: 1000 } }] }],
  })
  const uncovered = computeCostMicros('m', usage, onlyPeriods, { provider: 'p', at: '2026-12-24T23:00:00+08:00' })
  assert(uncovered.status === 'unknown' && uncovered.reason === 'PRICE_PERIOD_UNCOVERED', `时段未覆盖应未知，实际 ${uncovered.reason}`)
  // 平铺自定义表（无服务商/无时段）仍可用
  const flat = computeCostMicros('other-model', normalizeUsage({ prompt_tokens: 1000000, completion_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000000 }), custom)
  assert(flat.status === 'known' && flat.cost_micros === '3000', `平铺模型应 3000，实际 ${flat.cost_micros}`)
  // 非法单位/币种的价格表：整表失效（零出站）
  const badUnit = normalizePriceTable({ version: 'bad', currency: 'USD', unit: 'yuan_per_token', models: { 'deepseek-flash': { prompt_cache_hit: 0, prompt_cache_miss: 1, completion: 1 } } })
  assert(badUnit.valid === false, '非法单位表应 invalid')
  const badCost = computeCostMicros('deepseek-flash', usage, badUnit)
  assert(badCost.status === 'unknown' && badCost.reason === 'PRICE_TABLE_INVALID', '非法表 → unknown PRICE_TABLE_INVALID')
  assertEqual(estimateNextCallMicros({ model: 'deepseek-flash', priceTable: badUnit }), null, '非法表 → 预占 null')
  return 'prov-a/prov-b 区分、promo/default/过期/未生效/未覆盖、平铺自定义表、非法表全部按预期'
})

check('NS-017 price 表持久化：store.savePriceTable / getPriceTable 往返保留条目；旧平铺存储兼容', () => {
  const table = builtinReferenceTable()
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  const store = new AutopilotStore(db)
  // 旧行：models_json 直接是平铺 map（没有包装）
  db.prepare('INSERT INTO ocb_pricing (version, effective_at, currency, unit, source, note, models_json, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('legacy-v1', '2026-11-15T00:00:00+08:00', 'CNY', 'micros_per_million_tokens', 'author', '', JSON.stringify({ 'legacy-m': { prompt_cache_hit: 0, prompt_cache_miss: 2000000, completion: 4000000 } }), '2026-11-15T00:00:00Z')
  const loadedLegacy = store.getPriceTable()
  assertEqual(loadedLegacy.version, 'legacy-v1', '取旧平铺存储为当前生效行')
  assert(loadedLegacy.models['legacy-m'] && loadedLegacy.models['legacy-m'].prompt_cache_miss === 2000000, '旧平铺存储兼容')
  // 新行：完整载荷（models + entries），生效时间更晚 → 成为当前生效版本
  const saved = store.savePriceTable({
    version: 'author-v2', effective_at: '2026-12-01T00:00:00+08:00', currency: 'CNY', unit: 'micros_per_million_tokens', source: 'author',
    models: { 'm1': { prompt_cache_hit: 0, prompt_cache_miss: 1000000, completion: 2000000 } },
    entries: [{ provider: 'prov-x', model: 'm2', prices: { prompt_cache_hit: 0, prompt_cache_miss: 500000, completion: 1000000 } }],
  })
  assert(saved.version === 'author-v2' && saved.entries.length === 1 && saved.entries[0].provider === 'prov-x', '保存后条目仍在')
  const loaded = store.getPriceTable()
  assertEqual(loaded.version, 'author-v2', '版本')
  assertEqual(loaded.entries.length, 1, 'entries 往返保留')
  assertEqual(loaded.models.m1.prompt_cache_miss, 1000000, 'models 往返保留')
  const cost = computeCostMicros('m2', normalizeUsage({ prompt_tokens: 1000000, completion_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000000 }), loaded, { provider: 'prov-x' })
  assert(cost.status === 'known' && cost.cost_micros === '500000', `解析后的自定义条目应可计价，实际 ${cost.cost_micros}`)
  return '自定义 entries 往返 + 旧平铺行兼容'
})

check('NS-018 用量完整性：三组异常 → unknown 保留原因；合法 0 / 无缓存明细 / reasoning 不重复计费 / 官方计数', () => {
  const table = builtinReferenceTable()
  const at = '2026-12-24T16:54:00+08:00'
  const bad = [
    [{ prompt_tokens: 100, total_tokens: 200 }, 'USAGE_INCOMPLETE', '只有 prompt'],
    [{ completion_tokens: 10, total_tokens: 200 }, 'USAGE_INCOMPLETE', '只有 completion'],
    [{ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 0 }, 'USAGE_CACHE_SPLIT_MISMATCH', '缓存拆分矛盾'],
    [{ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 11 } }, 'USAGE_REASONING_EXCEEDS_COMPLETION', 'reasoning 超过 completion'],
    [{ prompt_tokens: 100, completion_tokens: 10, total_tokens: 999, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }, 'USAGE_TOTAL_MISMATCH', 'total 不符'],
    [{ prompt_tokens: -1, completion_tokens: 10 }, 'USAGE_INVALID_VALUE', '负值'],
  ]
  for (const [raw, reason, label] of bad) {
    const u = normalizeUsage(raw)
    assert(u.usage_available === false, `${label}: 必须不可用`)
    assertEqual(u.usage_unknown_reason, reason, `${label}: 原因`)
    const cost = computeCostMicros('deepseek-flash', u, table, { at })
    assert(cost.status === 'unknown' && cost.cost_micros === null && cost.reason === reason, `${label}: 费用必须 unknown/${reason}，实际 ${JSON.stringify(cost)}`)
  }
  const integrity = validateUsageIntegrity({ prompt_tokens: 100, total_tokens: 200 })
  assert(integrity.ok === false && integrity.reasons.includes('USAGE_INCOMPLETE'), '完整性校验直接调用')
  // 合法 0
  const zero = normalizeUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  assert(zero.usage_available === true, '全 0 是合法用量')
  const zeroCost = computeCostMicros('deepseek-flash', zero, table, { at })
  assert(zeroCost.status === 'known' && zeroCost.cost_micros === '0', '0 用量费用 0 是已知的 0')
  // 无缓存明细对照：miss=prompt、hit=0（保守不命中）→ 100×2 + 10×8 = 280 微元
  const noCache = normalizeUsage({ prompt_tokens: 100, completion_tokens: 10 })
  assert(noCache.usage_available === true && noCache.prompt_cache_miss_tokens === 100 && noCache.prompt_cache_hit_tokens === 0, '无缓存明细 → miss=prompt/hit=0')
  assertEqual(computeCostMicros('deepseek-flash', noCache, table, { at }).cost_micros, '280', '无缓存明细对照 280 微元')
  // reasoning 是 completion 子集，不重复计费
  const withReason = normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens_details: { reasoning_tokens: 4 } })
  assert(withReason.usage_available === true && withReason.reasoning_tokens === 4, 'reasoning 保留展示')
  assertEqual(computeCostMicros('deepseek-flash', withReason, table, { at }).cost_micros, '280', 'reasoning 不重复计费')
  // 官方三笔计数正确
  for (const [p, c] of [[30, 12], [37, 8], [36, 14]]) {
    const u = normalizeUsage({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: p })
    assert(u.usage_available === true && u.prompt_tokens === p && u.completion_tokens === c && u.total_tokens === p + c, '官方笔计数')
  }
  return '缺项/拆分矛盾/total 不符/reasoning 越界 → unknown；合法 0、无缓存对照 280、reasoning 不重复计费'
})

// ── 在途尝试 / 预占 / 重启 / 暂停闸（NS-014 / NS-015 / NS-042）────────────

function freshDb() {
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  return db
}

function makeRun(store, { workId = 1, chapters = 1, budgetMicros = 2_000_000, apiCallLimit = 100, flags = {}, idempotencyKey = `test-${Math.random()}` } = {}) {
  const consent = buildConsent({
    data: normalizeWizardData({
      automation: {
        budget_cny: Math.max(0.01, Number(budgetMicros) / 1_000_000), api_call_limit: apiCallLimit,
        auto_propose_events: true, auto_propose_memory: true,
        auto_commit_events: false, auto_commit_memory: false,
        auto_repair: true, max_repairs_per_chapter: 2, ...flags,
      },
    }),
    workId, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash',
    estimate: { version: 'e1', price_table_version: 'p1', status: 'known' },
  })
  const planChapters = Array.from({ length: chapters }, (_, i) => ({
    chapter_id: i + 1, title: `第${i + 1}章`, index: i + 1, target_words: 600, skip: false,
  }))
  const created = store.createRun({
    workId, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'PLAN_READY', chaptersTotal: chapters, automationScope: 'one_run',
    budgetMicros, apiCallLimit, idempotencyKey,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: workId, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known' } },
  })
  return created.run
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

function makeFakeDeps() {
  const state = {
    calls: [], drafts: new Map(), draftSeq: 0, committed: [], savedBlueprints: [], blueprints: new Map(),
    usage: { prompt_tokens: 120, completion_tokens: 60, reasoning_tokens: 20, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, total_tokens: 180 },
  }
  const deps = {
    buildContext: async ({ chapterId }) => ({
      text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接、未闭合伏笔。`,
      context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }],
      integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 600,
      mandatory: { items: [], oversized: [], empty_items: [], overflow: false, contract_status: 'none' },
    }),
    callModel: async ({ chapterId, stage, prompt }) => {
      state.calls.push({ chapterId, stage })
      if (String(prompt).includes('结构编辑')) {
        return { text: JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 600 }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      if (String(prompt).includes('状态记录员')) {
        return { text: JSON.stringify({ events: [], memory: '' }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      if (String(prompt).includes('网文编辑')) {
        return { text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      return { text: SAFE_PROSE, usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    },
    scanRedlines: () => ({ total: 0, hits: [] }),
    continuityCheck: () => ({ status: 'pass', ok: true, findings: [], checked: ['chapter_length'] }),
    saveDraft: ({ text }) => { state.draftSeq += 1; state.drafts.set(state.draftSeq, String(text)); return { draft_id: state.draftSeq } },
    readDraft: ({ draftId }) => ({ text: state.drafts.get(Number(draftId)) || '' }),
    saveBlueprint: ({ chapterId, blueprint }) => { state.savedBlueprints.push(blueprint); state.blueprints.set(Number(chapterId), JSON.stringify(blueprint)) },
    getChapterMeta: ({ chapterId }) => ({ has_content: false, title: `章${chapterId}`, target_words: 600, blueprint_json: state.blueprints.get(Number(chapterId)) || '', content_sha256: '' }),
    workTitle: () => '测试作品',
    commitChapter: (args) => {
      const { chapterId, text, proposals } = args
      state.committed.push({ chapterId, chars: text.length, expected_content_sha256: args.expected_content_sha256 || '', proposals: Array.isArray(proposals) ? proposals.slice() : [] })
      const textSha = sha(text)
      return {
        sha256: textSha, stored_sha256: sha(`<p>${text}</p>`), version_id: state.committed.length,
        replayed: false, notification: { status: 'sent' },
        receipt: { key: `${args.run?.run_id || 'run'}:chapter:${chapterId}`, text_sha256: textSha, stored_html_sha256: sha(`<p>${text}</p>`), applied_proposals: [] },
      }
    },
    proposeEvents: ({ events }) => events.map((e, i) => ({ type: 'event', id: 100 + i })),
    proposeMemory: () => ({ type: 'memory', id: 200 }),
    settleProposals: () => ({ ok: true, applied: 2, rejected: 0, selected: 2 }),
    looksLikeBlueprint: (t) => /^\s*\{/.test(String(t)) && /"beats"/.test(String(t)),
    plainText: (h) => String(h),
  }
  return { state, deps }
}

await checkAsync('NS-014 原子预占：最后名额并发只成功 1 个；失败尝试入账（占次数/费用未知保留预占）；余额不足零预占', async () => {
  const db = freshDb(); const store = new AutopilotStore(db)
  const run = makeRun(store, { apiCallLimit: 2 })
  const rid = run.run_id
  store.reserveAttempt({ callId: 'c0', runId: rid, stage: 'BLUEPRINT', model: 'deepseek-flash', reservedCostMicros: 1000, apiCallLimit: 2, budgetLimitMicros: 2_000_000 })
  store.markAttemptDispatched('c0')
  store.settleAttempt('c0', { success: true, usage_available: true, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, actual_cost_micros: 120 })
  const attempt = (id) => {
    try { store.reserveAttempt({ callId: id, runId: rid, stage: 'PROSE_GENERATION', model: 'deepseek-flash', reservedCostMicros: 5000, apiCallLimit: 2, budgetLimitMicros: 2_000_000 }); return { ok: true } }
    catch (e) { return { ok: false, code: e.code } }
  }
  // 两个并发“请求”：预占是同步区间，只有一个能拿到最后 1 个名额
  const got = await Promise.all([Promise.resolve().then(() => attempt('c1')), Promise.resolve().then(() => attempt('c2'))])
  assertEqual(got.filter((r) => r.ok).length, 1, `并发只允许 1 个占到最后名额（实际 ${JSON.stringify(got)}）`)
  assertEqual(got.filter((r) => !r.ok && r.code === 'API_CALL_LIMIT_REACHED').length, 1, '另一个明确限流 API_CALL_LIMIT_REACHED')
  const winner = got[0].ok ? 'c1' : 'c2'
  store.markAttemptDispatched(winner)
  const settled = store.settleAttempt(winner, { success: false, usage_available: false, usage_unknown_reason: 'CALL_FAILED', estimated_cost_micros: 5000, actual_cost_micros: null, error_code: 'HTTP_503' })
  assert(settled.settled === true && settled.usage.state === 'SETTLED' && settled.usage.success === false, '503 失败尝试入账')
  const agg = store.usageSummary(rid)
  assertEqual(agg.calls, 2, '两次尝试都占次数')
  assertEqual(agg.failed, 1, '失败 1 次')
  assertEqual(agg.unknown_cost_calls, 1, '失败尝试费用未知')
  assertEqual(agg.spent_micros, 120 + 5000, '占用 = 已知 120 + 失败保留的预占估算 5000')
  assertEqual(agg.in_flight_calls, 0, '无残留 in-flight')
  // 预算闸门：余额不足 → 拒绝且零新增记录
  let err = null
  try { store.reserveAttempt({ callId: 'c9', runId: rid, stage: 'X', model: 'deepseek-flash', reservedCostMicros: 2_000_000, apiCallLimit: 0, budgetLimitMicros: 2_000_000 }) } catch (e) { err = e }
  assert(err && err.code === 'BUDGET_REACHED', `余额不足应 BUDGET_REACHED，实际 ${err && err.code}`)
  assert(store.getUsage('c9') === null, '被拒的预占不落任何记录（零出站）')
  // 在途只结算一次
  const again = store.settleAttempt(winner, { success: true, actual_cost_micros: 999999 })
  assert(again.settled === false && again.alreadySettled === true, '重复结算被忽略')
  assertEqual(store.getUsage(winner).actual_cost_micros, null, '不二次记账')
  assertEqual(store.countCalls(rid), 2, '次数不变')
  return '并发只准 1 个；503 入账（calls=2/failed=1/unknown=1/spent=5120）；余额不足零预占；重复结算忽略'
})

await checkAsync('NS-015 重启恢复：已派发未决 → 暂停核对（预占/次数保留、上限不失效）；未派发 → 释放后可恢复；核对只结算一次', async () => {
  const db = freshDb(); const store = new AutopilotStore(db)
  const run = makeRun(store, { apiCallLimit: 1 })
  store.reserveAttempt({ callId: 'u1', runId: run.run_id, stage: 'BLUEPRINT', model: 'deepseek-flash', reservedCostMicros: 25000, apiCallLimit: 1, budgetLimitMicros: 2_000_000, requestHash: 'req-abc' })
  store.markAttemptDispatched('u1') // 响应已到但账本未更新 / 未到响应：持久状态相同（DISPATCHED）
  const fake = makeFakeDeps(); fake.deps.priceTable = () => store.getPriceTable()
  const engine2 = new AutopilotEngine({ store, deps: fake.deps }) // 新实例 = 重启
  const rec = engine2.recover()
  assertEqual(rec.paused.length, 1, '重启发现未决 → 暂停核对')
  assertEqual(rec.resumed.length, 0, '不得自动恢复/重发')
  const after = store.getRun(run.run_id)
  assertEqual(after.status, 'PAUSED', 'run 暂停')
  assertEqual(after.failure_code, 'PENDING_RECONCILE', 'PENDING_RECONCILE')
  const u = store.getUsage('u1')
  assertEqual(u.state, 'UNRESOLVED', '尝试标记 UNRESOLVED')
  assertEqual(u.usage_unknown_reason, 'PENDING_RECONCILE', '成本未知原因')
  const agg = store.usageSummary(run.run_id)
  assertEqual(agg.calls, 1, '次数仍占（上限 1 不失效）')
  assertEqual(agg.unresolved_calls, 1, '未决计数 1')
  assertEqual(agg.held_cost_micros, 25000, '预占 25000 保留为未知成本')
  assertEqual(agg.spent_micros, 25000, '预算占用保留')
  const ev = store.listEvents(run.run_id).find((e) => e.type === 'pending_reconcile')
  assert(ev && ev.payload.code === 'PENDING_RECONCILE' && Array.isArray(ev.payload.call_ids) && ev.payload.call_ids.includes('u1'), 'UI 核对提示事件')
  // 上限 1：未决期间再预占 → 限流（零出站，fake.calls 仍为空）
  let e1 = null
  try { store.reserveAttempt({ callId: 'u2', runId: run.run_id, stage: 'BLUEPRINT', model: 'deepseek-flash', reservedCostMicros: 25000, apiCallLimit: 1, budgetLimitMicros: 2_000_000 }) } catch (e) { e1 = e }
  assert(e1 && e1.code === 'API_CALL_LIMIT_REACHED', `未决期间上限 1 仍生效（实际 ${e1 && e1.code}）`)
  assertEqual(fake.state.calls.length, 0, '未自动/重发任何请求')
  // 作者核对：确认已结算一次
  const s1 = store.settleAttempt('u1', { success: true, usage_available: false, usage_unknown_reason: 'RECONCILED_UNKNOWN_USAGE', estimated_cost_micros: 25000, actual_cost_micros: null, error_code: 'RECONCILED_UNKNOWN_USAGE' }, { allowUnresolved: true })
  assert(s1.settled === true, '核对结算一次')
  const s2 = store.settleAttempt('u1', { success: true, actual_cost_micros: 1 }, { allowUnresolved: true })
  assert(s2.settled === false && s2.alreadySettled === true, '重复结算不再记账')
  const agg2 = store.usageSummary(run.run_id)
  assertEqual(agg2.unresolved_calls, 0, '未决清零')
  assertEqual(agg2.calls, 1, '次数仍 1')
  assertEqual(agg2.unknown_cost_calls, 1, '费用仍未知')
  assertEqual(agg2.spent_micros, 25000, '预占继续占额（不误释放）')

  // 未派发（RESERVED）→ 确定未发送 → 释放，可恢复并正常完成
  const db2 = freshDb(); const store2 = new AutopilotStore(db2)
  const run2 = makeRun(store2, { chapters: 1, apiCallLimit: 0, flags: { auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false } })
  store2.reserveAttempt({ callId: 'r1', runId: run2.run_id, stage: 'BLUEPRINT', model: 'deepseek-flash', reservedCostMicros: 25000, apiCallLimit: 0, budgetLimitMicros: 2_000_000 })
  // 不 markAttemptDispatched → 确定未发送
  const fake2 = makeFakeDeps(); fake2.deps.priceTable = () => store2.getPriceTable()
  const engine3 = new AutopilotEngine({ store: store2, deps: fake2.deps })
  const rec2 = engine3.recover()
  assertEqual(rec2.resumed.length, 1, '未发送 → 正常恢复执行')
  assertEqual(rec2.paused.length, 0, '不应暂停')
  await engine3.wait(run2.run_id)
  assertEqual(store2.getUsage('r1'), null, '未发送预占已释放（删除）')
  assertEqual(store2.getRun(run2.run_id).status, 'EXPORT_READY', '恢复后正常跑完')
  assert(fake2.state.calls.length >= 2, '确有真实新调用发生')
  return 'DISPATCHED→UNRESOLVED 暂停核对/占额/次数保留/上限生效/核对只结算一次；RESERVED→释放并恢复正常完成'
})

checkAsync('NS-042 暂停闸：在途调用完成后不再派发下一笔；在途只结算一次；恢复后从检查点继续', async () => {
  const db = freshDb(); const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  let pausedOnce = false
  const baseCall = deps.callModel
  deps.callModel = async (args) => {
    const res = await baseCall(args)
    if (!pausedOnce && args.stage === 'BLUEPRINT') {
      pausedOnce = true
      store.transition(args.run.run_id, 'PAUSED', { paused_at: new Date().toISOString() })
    }
    return res
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = makeRun(store, { chapters: 1, flags: { auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'PAUSED', '暂停按 PAUSED 收尾')
  const stages = state.calls.map((c) => c.stage)
  assertEqual(stages.length, 1, `暂停后新请求计数为 0（实际调用 ${JSON.stringify(stages)}）`)
  assertEqual(stages[0], 'BLUEPRINT', '只完成在途的蓝图调用')
  const agg = store.usageSummary(run.run_id)
  assertEqual(agg.calls, 1, '账本 1 笔（在途只结算一次）')
  assertEqual(agg.in_flight_calls, 0, '无残留预占')
  assertEqual(agg.succeeded, 1, '在途调用已结算成功一次')
  // 恢复：从有效检查点继续，不丢已保存的蓝图步骤
  store.transition(run.run_id, 'RUNNING', { paused_at: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '恢复后完成')
  assertEqual(state.committed.length, 1, '章节提交 1 次')
  const agg2 = store.usageSummary(run.run_id)
  assertEqual(agg2.in_flight_calls, 0, '恢复后所有预占都已结算')
  assert(state.calls.filter((c) => c.stage === 'BLUEPRINT').length === 1, '已保存蓝图不重复调用')
  return '暂停后新请求 0、账本 1 笔已结算；恢复后 EXPORT_READY、蓝图不重调'
})

// ── 草稿源基线（NS-038）──────────────────────────────────────────────────

function draftBaselineSetup({ overwrite = true, initialContent = '人工旧稿正文（初始）' } = {}) {
  const db = freshDb(); const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const world = { content: String(initialContent) }
  deps.getChapterMeta = ({ chapterId }) => ({
    has_content: String(world.content || '').trim() !== '',
    title: `章${chapterId}`, target_words: 600, blueprint_json: state.blueprints.get(Number(chapterId)) || '',
    content_sha256: sha(world.content),
  })
  // 产品提交路径等价 CAS：expected_content_sha256 与当前正文指纹不符 → STALE_CONTENT（人工稿不被覆盖）
  deps.commitChapter = (args) => {
    const headSha = sha(world.content)
    if (args.expected_content_sha256 && headSha !== args.expected_content_sha256) {
      const e = new Error('章节正文在本次运行读取之后被改动过：拒绝覆盖'); e.code = 'STALE_CONTENT'; throw e
    }
    world.content = args.text
    state.committed.push({ chapterId: args.chapterId, chars: args.text.length, expected_content_sha256: args.expected_content_sha256 })
    const textSha = sha(args.text)
    return {
      sha256: textSha, stored_sha256: sha(`<p>${args.text}</p>`), version_id: state.committed.length,
      replayed: false, notification: { status: 'sent' },
      receipt: { key: `${args.run?.run_id || 'run'}:chapter:${args.chapterId}`, text_sha256: textSha, stored_html_sha256: sha(`<p>${args.text}</p>`), applied_proposals: [] },
    }
  }
  return { db, store, state, deps, world }
}

async function runUntilBlockedAtCommit({ store, engine, runId }) {
  engine.start(runId)
  await engine.wait(runId)
  const r = store.getRun(runId)
  assertEqual(r.status, 'BLOCKED', `首次应 BLOCKED（实际 ${r.status}:${r.failure_code || ''}:${r.failure_message || ''}）`)
}

await checkAsync('NS-038 暂停期间编辑正文 + 授权覆盖：恢复旧草稿必须冲突（不覆盖人工稿、AI 草稿保留），不补发调用', async () => {
  const { store, state, deps, world } = draftBaselineSetup({ overwrite: true })
  const flags = { overwrite_existing_content: true, auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false }
  const run = makeRun(store, { chapters: 1, flags })
  const baseCommit = deps.commitChapter
  let failOnce = true
  deps.commitChapter = (args) => {
    if (failOnce) { failOnce = false; const e = new Error('注入：提交暂时失败（模拟暂停中断）'); e.code = 'INJECTED_PAUSE'; throw e }
    return baseCommit(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  await runUntilBlockedAtCommit({ store, engine, runId: run.run_id })
  const proseStep = store.getStep(run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(proseStep.status, 'DONE', '草稿已生成并持久化')
  assert(proseStep.detail.source_content_sha256 === sha('人工旧稿正文（初始）'), '源正文基线随草稿持久化（生成时指纹）')
  const baseline = proseStep.detail.source_content_sha256
  const draftText = state.drafts.get(Number(proseStep.detail.draft_id))
  assert(typeof draftText === 'string' && draftText.length > 100, 'AI 草稿已保存')
  const callsBefore = state.calls.length
  // 暂停期间作者另行编辑正文
  world.content = '作者暂停期间新写的人工稿（绝不能被旧 AI 草稿覆盖）'
  const humanSha = sha(world.content)
  assert(humanSha !== baseline, '前置：正文确实已变')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  // 重启后恢复：新引擎实例（同一持久化库）
  const engine2 = new AutopilotEngine({ store, deps })
  engine2.start(run.run_id)
  await engine2.wait(run.run_id)
  const after = store.getRun(run.run_id)
  assertEqual(after.status, 'BLOCKED', '恢复旧草稿 → BLOCKED')
  assertEqual(after.failure_code, 'DRAFT_STALE_CONTENT', `冲突码（实际 ${after.failure_code}）`)
  assertEqual(world.content, '作者暂停期间新写的人工稿（绝不能被旧 AI 草稿覆盖）', '人工稿保持原样（未被覆盖）')
  assert(state.committed.length === 0, '没有提交覆盖人工稿')
  assertEqual(state.drafts.get(Number(proseStep.detail.draft_id)), draftText, 'AI 旧草稿仍保留在草稿库')
  assertEqual(state.calls.length, callsBefore, '冲突在发起新调用前停下（0 额外调用）')
  const decisions = store.listDecisions(run.run_id).map((d) => d.decision)
  assert(decisions.includes('DRAFT_SOURCE_CHANGED'), '留痕 DRAFT_SOURCE_CHANGED')
  const conflictEvent = store.listEvents(run.run_id).find((e) => e.type === 'draft_conflict')
  assert(conflictEvent && conflictEvent.payload.code === 'DRAFT_STALE_CONTENT', '留痕 draft_conflict 事件')
  return '暂停编辑后恢复：DRAFT_STALE_CONTENT，人工稿与 AI 草稿都在，0 额外调用'
})

await checkAsync('NS-038 正文未变且授权有效：旧草稿正常续跑（CAS 用原基线，重启实例同样成立）', async () => {
  const { store, state, deps, world } = draftBaselineSetup({ overwrite: true })
  const baseline = sha(world.content)
  const flags = { overwrite_existing_content: true, auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false }
  const run = makeRun(store, { chapters: 1, flags })
  const baseCommit = deps.commitChapter
  let failOnce = true
  deps.commitChapter = (args) => {
    if (failOnce) { failOnce = false; const e = new Error('注入：提交暂时失败'); e.code = 'INJECTED_PAUSE'; throw e }
    return baseCommit(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  await runUntilBlockedAtCommit({ store, engine, runId: run.run_id })
  const proseStep = store.getStep(run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(proseStep.detail.source_content_sha256, baseline, '基线=生成时正文指纹')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  const engine2 = new AutopilotEngine({ store, deps }) // 重启后恢复
  engine2.start(run.run_id)
  await engine2.wait(run.run_id)
  const after = store.getRun(run.run_id)
  assertEqual(after.status, 'EXPORT_READY', `未改正文应正常续跑完成（实际 ${after.status}:${after.failure_code || ''}）`)
  assertEqual(state.committed.length, 1, '章节提交 1 次')
  assertEqual(state.committed[0].expected_content_sha256, baseline, '提交 CAS 用生成时的原基线')
  assertEqual(proseStep.detail.draft_id > 0, true, '草稿 id')
  return '未改正文：恢复草稿 → CAS=原基线 → EXPORT_READY（提交 1 次）'
})

await checkAsync('NS-038 禁止覆盖：已有正文且未授权覆盖 → 跳过（人工稿不动）；历史草稿缺基线 → 阻塞裁决（不补有效授权）', async () => {
  // ① 未授权覆盖 → 跳过，正文原样
  {
    const { store, state, deps, world } = draftBaselineSetup({ overwrite: false })
    const run = makeRun(store, { chapters: 1, flags: { overwrite_existing_content: false, auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false } })
    const engine = new AutopilotEngine({ store, deps })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    assertEqual(world.content, '人工旧稿正文（初始）', '未授权覆盖时人工稿不动')
    assertEqual(state.calls.length, 0, '不产生模型调用')
    const step = store.getStep(run.run_id, 1, 'COMMIT')
    assert(step && step.status === 'SKIPPED', 'COMMIT SKIPPED')
    assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '跳过章节后正常结束（无正文冲突）')
  }
  // ② 历史草稿缺 source_content_sha256 → 不得用当前指纹补出有效授权
  {
    const { store, state, deps, world } = draftBaselineSetup({ overwrite: true })
    const run = makeRun(store, { chapters: 1, flags: { overwrite_existing_content: true, auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false } })
    const baseCommit = deps.commitChapter
    let failOnce = true
    deps.commitChapter = (args) => {
      if (failOnce) { failOnce = false; const e = new Error('注入：提交暂时失败'); e.code = 'INJECTED_PAUSE'; throw e }
      return baseCommit(args)
    }
    const engine = new AutopilotEngine({ store, deps })
    await runUntilBlockedAtCommit({ store, engine, runId: run.run_id })
    const proseStep = store.getStep(run.run_id, 1, 'PROSE_GENERATION')
    assert(proseStep.detail.source_content_sha256 !== undefined, '前置：新草稿带基线')
    // 模拟历史格式（没有基线字段）
    store.patchStepDetail({ runId: run.run_id, chapterId: 1, step: 'PROSE_GENERATION', patch: { source_content_sha256: undefined } })
    const patched = store.getStep(run.run_id, 1, 'PROSE_GENERATION')
    assert(!Object.prototype.hasOwnProperty.call(patched.detail, 'source_content_sha256'), '前置：已移除基线字段')
    const callsBefore = state.calls.length
    const draftBefore = state.drafts.get(Number(patched.detail.draft_id))
    world.content = '历史草稿之后的当前正文'
    store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
    const engine2 = new AutopilotEngine({ store, deps })
    engine2.start(run.run_id)
    await engine2.wait(run.run_id)
    const after = store.getRun(run.run_id)
    assertEqual(after.status, 'BLOCKED', '缺基线 → BLOCKED')
    assertEqual(after.failure_code, 'DRAFT_BASELINE_UNKNOWN', `失败码（实际 ${after.failure_code}）`)
    assertEqual(world.content, '历史草稿之后的当前正文', '正文未被覆盖')
    assertEqual(state.drafts.get(Number(patched.detail.draft_id)), draftBefore, 'AI 草稿保留')
    assertEqual(state.calls.length, callsBefore, '0 额外调用')
    assert(store.listDecisions(run.run_id).some((d) => d.decision === 'DRAFT_BASELINE_UNKNOWN'), '留痕 DRAFT_BASELINE_UNKNOWN')
  }
  return '禁止覆盖→SKIPPED 人工稿不动；缺基线→DRAFT_BASELINE_UNKNOWN 不补授权'
})

// ── NS-043 状态机与完成链路 ───────────────────────────────────────────────

await checkAsync('NS-043 enter_export_ready=false 精确迁移 FINAL_REVIEW→COMPLETED（释放活动锁、完成时间与事件一致）；true → EXPORT_READY；非法迁移仍拒', async () => {
  assertEqual(canTransition('FINAL_REVIEW', 'COMPLETED'), true, 'FINAL_REVIEW→COMPLETED 合法')
  assertEqual(canTransition('RUNNING', 'COMPLETED'), false, 'RUNNING→COMPLETED 仍非法')
  assertEqual(canTransition('BLUEPRINT', 'COMPLETED'), false, 'BLUEPRINT→COMPLETED 仍非法')
  assertEqual(canTransition('EXPORT_READY', 'COMPLETED'), false, 'EXPORT_READY→COMPLETED 仍非法（须经 EXPORTING）')
  assertEqual(canTransition('PAUSED', 'COMPLETED'), false, 'PAUSED→COMPLETED 仍非法')
  const baseFlags = { auto_propose_events: false, auto_propose_memory: false, review_enabled: false, auto_repair: false }
  // false 链路
  {
    const db = freshDb(); const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps(); deps.priceTable = () => store.getPriceTable()
    const engine = new AutopilotEngine({ store, deps })
    const run = makeRun(store, { chapters: 1, flags: { ...baseFlags, enter_export_ready: false } })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    const done = store.getRun(run.run_id)
    assertEqual(done.status, 'COMPLETED', `false → COMPLETED（实际 ${done.status}:${done.failure_code || ''}）`)
    assert(done.finished_at, 'finished_at 已写')
    const evs = store.listEvents(run.run_id).filter((e) => e.type === 'completed')
    assertEqual(evs.length, 1, '完成事件恰 1 条')
    assertEqual(evs[0].payload.finished_at, done.finished_at, '完成时间与事件一致')
    assertEqual(evs[0].payload.enter_export_ready, false, '事件标明不进入导出准备')
    assertEqual(store.findActiveRunOfWork(done.work_id), null, '活动作品锁已释放')
    assertEqual(state.committed.length, 1, '章节只提交一次')
    assert(!store.listSteps(run.run_id).some((s) => s.step === 'COMMIT' && s.status === 'DONE' && s.attempt > 1), 'COMMIT 未重复')
    // 锁释放后同作品可以立即再建运行
    const again = store.createRun({ workId: done.work_id, mode: 'existing', channel: 'direct', model: 'deepseek-flash', idempotencyKey: `after-${Math.random()}`, consent: {}, plan: {} })
    assert(again.created === true, '锁释放后可创建新运行')
  }
  // true 链路
  {
    const db = freshDb(); const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps(); deps.priceTable = () => store.getPriceTable()
    const engine = new AutopilotEngine({ store, deps })
    const run = makeRun(store, { chapters: 1, flags: { ...baseFlags, enter_export_ready: true } })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    const done = store.getRun(run.run_id)
    assertEqual(done.status, 'EXPORT_READY', `true → EXPORT_READY（实际 ${done.status}:${done.failure_code || ''}）`)
    assertEqual(state.committed.length, 1, '章节只提交一次')
    const readyEv = store.listEvents(run.run_id).find((e) => e.type === 'export_ready')
    assert(readyEv, 'export_ready 事件')
    assert(!store.listEvents(run.run_id).some((e) => e.type === 'completed'), '不出现 completed 事件')
  }
  // 非法迁移仍拒绝
  {
    const db = freshDb(); const store = new AutopilotStore(db)
    const run = makeRun(store, { chapters: 1 })
    let err = null
    try { store.transition(run.run_id, 'COMPLETED') } catch (e) { err = e }
    assert(err && err.code === 'INVALID_RUN_TRANSITION', `PLAN_READY→COMPLETED 应被拒绝（实际 ${err && err.code}）`)
    assertEqual(store.getRun(run.run_id).status, 'PLAN_READY', '拒绝后状态未变')
  }
  return 'false→COMPLETED（锁释放/时间与事件一致/只提交一次）；true→EXPORT_READY；非法迁移仍拒'
})

// ── NS-036 阅读顺序投影 ───────────────────────────────────────────────────

check('NS-036 阅读顺序投影：两卷各两章（卷内 position 均 1/2）→ 甲一甲二乙一乙二；场景随父章、未分卷根章在后', () => {
  const chapters = [
    { id: 1, volume_id: 10, parent_id: null, title: '甲一', position: 1 },
    { id: 2, volume_id: 10, parent_id: null, title: '甲二', position: 2 },
    { id: 3, volume_id: 20, parent_id: null, title: '乙一', position: 1 },
    { id: 4, volume_id: 20, parent_id: null, title: '乙二', position: 2 },
    { id: 5, volume_id: 10, parent_id: 1, title: '甲一·场景', position: 1 },
    { id: 6, volume_id: null, parent_id: null, title: '未分卷根章', position: 1 },
  ]
  const volumes = [{ id: 20, position: 2 }, { id: 10, position: 1 }] // 故意乱序输入
  const out = readingOrderChapters({ volumes, chapters })
  assertEqual(out.map((c) => c.title).join(','), '甲一,甲一·场景,甲二,乙一,乙二,未分卷根章', '阅读顺序（卷→卷内根章→场景子树→未分卷）')
  assertEqual(out.find((c) => c.id === 1).content, undefined, '只改顺序不改行数据（原行字段保持）')
  assertEqual(chapters[0].title, '甲一', '入参未被修改')

  // listWorkChapters 用传入的 db（不是单例连接）查库并复用同一投影
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, position INTEGER)')
  db.exec('CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, volume_id INTEGER, parent_id INTEGER, title TEXT, content TEXT, target_words INTEGER, position INTEGER)')
  db.prepare('INSERT INTO volumes VALUES (?,?,?,?)').run(10, 1, '卷一', 1)
  db.prepare('INSERT INTO volumes VALUES (?,?,?,?)').run(20, 1, '卷二', 2)
  for (const c of [chapters[0], chapters[1], chapters[2], chapters[3]]) {
    db.prepare('INSERT INTO chapters (id, work_id, volume_id, parent_id, title, content, target_words, position) VALUES (?,?,?,?,?,?,?,?)')
      .run(c.id, 1, c.volume_id, c.parent_id, c.title, '正文' + c.id, 600, c.position)
  }
  const rows = listWorkChapters(db, 1)
  assertEqual(rows.map((r) => r.title).join(','), '甲一,甲二,乙一,乙二', 'listWorkChapters 同序（跨卷不交错）')
  assertEqual(String(rows[0].content), '正文1', '行数据原样带出')
  return '甲一甲二乙一乙二（+场景子树/未分卷规则）；服务端选章共用同一投影'
})

// ── NS-036 服务层：已有书估算选章使用同一投影 ────────────────────────────────

function serviceCall(service, { method = 'GET', segments = [], body = null, query = {} } = {}) {
  const payload = body === null ? '' : JSON.stringify(body)
  const handlers = {}
  const req = {
    headers: { 'content-length': String(Buffer.byteLength(payload)) },
    on(event, cb) {
      ;(handlers[event] || (handlers[event] = [])).push(cb)
      if (event === 'end') {
        setImmediate(() => {
          if (payload) for (const f of handlers.data || []) f(Buffer.from(payload))
          for (const f of handlers.end || []) f()
        })
      }
      return req
    },
    off() { return req }, resume() {},
  }
  const res = {
    status: 0, body: '', headersSent: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); this.writableEnded = true },
  }
  return service.handle(req, res, segments, query, method).then(() => ({
    status: res.status, json: res.body ? JSON.parse(res.body) : null,
  }))
}

await checkAsync('NS-036 已有书估算：选章按阅读顺序（两卷各两章 position 1/2 → [甲一,甲二,乙一,乙二]），换卷序后投影跟随', async () => {
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  db.exec('CREATE TABLE works (id INTEGER PRIMARY KEY, title TEXT, updated_at TEXT, default_chapter_words INTEGER)')
  db.exec('CREATE TABLE volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, position INTEGER)')
  db.exec('CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, volume_id INTEGER, parent_id INTEGER, title TEXT, content TEXT, target_words INTEGER, position INTEGER, detail_json TEXT DEFAULT \'{}\')')
  db.exec('CREATE TABLE plotlines (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT)')
  db.exec('CREATE TABLE chapter_contracts (id INTEGER PRIMARY KEY, work_id INTEGER, chapter_id INTEGER, version INTEGER, contract_json TEXT)')
  db.prepare('INSERT INTO works VALUES (?,?,?,?)').run(1, '两卷四章', '2026-12-25T00:00:00.000Z', 600)
  db.prepare('INSERT INTO volumes VALUES (?,?,?,?)').run(10, 1, '甲卷', 1)
  db.prepare('INSERT INTO volumes VALUES (?,?,?,?)').run(20, 1, '乙卷', 2)
  // id 顺序故意与阅读顺序交错：乙一(id=4) < 甲二(id=2) 优先于? 实际 id: 甲一1, 乙一2, 甲二3, 乙二4（按位置排序会交错）
  const rows = [
    [1, 1, 10, null, '甲一', '', 600, 1],
    [2, 1, 20, null, '乙一', '', 600, 1],
    [3, 1, 10, null, '甲二', '', 600, 2],
    [4, 1, 20, null, '乙二', '', 600, 2],
  ]
  for (const r of rows) db.prepare('INSERT INTO chapters (id, work_id, volume_id, parent_id, title, content, target_words, position) VALUES (?,?,?,?,?,?,?,?)').run(...r)
  const store = new AutopilotStore(db)
  const cfg = { id: 1, name: 'fake', model: 'deepseek-flash', base_url: 'http://127.0.0.1:9', api_key: 'sk-x' }
  const deps = {
    priceTable: () => store.getPriceTable(),
    resolveRoute: () => ({ ok: true, source: 'global', config: cfg }),
    getConfig: (id) => (Number(id) === 1 ? cfg : null),
    modelForConfig: (c) => c.model, reasoningEffortFor: () => '', harnessAvailable: () => false,
  }
  const service = createAutopilotService({ db, withTx: (fn) => fn(), deps, store })
  const wiz = await serviceCall(service, { method: 'POST', segments: ['wizard'], body: { mode: 'existing', work_id: 1, channel: 'direct', config_id: 1 } })
  assertEqual(wiz.status, 201, '创建已有作品向导')
  const wid = wiz.json.wizard.wizard_id
  const est = await serviceCall(service, { method: 'POST', segments: ['wizard', wid, 'estimate'] })
  assertEqual(est.status, 200, `estimate HTTP ${est.status} ${est.json?.code || ''}`)
  const preview = est.json.chapters_preview
  assertEqual(preview.map((c) => c.title).join(','), '甲一,甲二,乙一,乙二', `估算选章应按阅读顺序（实际 ${preview.map((c) => c.title).join(',')}）`)
  assertEqual(preview.map((c) => c.chapter_id).join(','), '1,3,2,4', 'chapter_id 与阅读顺序一致')
  assertEqual(preview.map((c) => c.index).join(','), '1,2,3,4', '1 基章序按阅读顺序')
  assertEqual(preview.every((c) => c.skip === false && c.skip_reason === ''), true, '空章全部可运行、无跳过理由')
  // 让乙卷 position 改为 0（排在甲卷之前）→ 估算结果顺序变为乙一乙二甲一甲二（同一投影跟随作品顺序）
  db.prepare('UPDATE volumes SET position = 0 WHERE id = 20').run()
  const est2 = await serviceCall(service, { method: 'POST', segments: ['wizard', wid, 'estimate'] })
  assertEqual(est2.status, 200, '重估 HTTP')
  assertEqual(est2.json.chapters_preview.map((c) => c.title).join(','), '乙一,乙二,甲一,甲二', '按新卷序重排')
  return '估算选章 = 甲一甲二乙一乙二；卷序改变后投影跟随'
})

// ── NS-016 幂等键指纹（store 层）───────────────────────────────────────────

check('NS-016 createRun：幂等键绑定请求指纹；同键同指纹复用、跨向导同键拒绝（无孤儿）', () => {
  const db = freshDb(); const store = new AutopilotStore(db)
  const fp1 = sha(stableStringify({ wizard: 'w1', mode: 'new', work: 0, consent: 'h1' }))
  const base = { workId: 1, wizardId: 'w1', mode: 'new', channel: 'direct', model: 'deepseek-flash', idempotencyKey: 'same-key', consent: {}, plan: {} }
  const a = store.createRun({ ...base, idempotencyFingerprint: fp1 })
  assert(a.created === true, '首次创建')
  const b = store.createRun({ ...base, idempotencyFingerprint: fp1 })
  assert(b.created === false && b.run.run_id === a.run.run_id, '同请求复用')
  const fp2 = sha(stableStringify({ wizard: 'w2', mode: 'new', work: 0, consent: 'h2' }))
  let err = null
  try { store.createRun({ ...base, wizardId: 'w2', workId: 2, idempotencyFingerprint: fp2 }) } catch (e) { err = e }
  assert(err && err.code === 'IDEMPOTENCY_KEY_CONFLICT', `跨向导同键应拒绝，实际 ${err && err.code}`)
  assertEqual(store.listRuns({}).length, 1, '不产生孤儿运行')
  return '同键同指纹复用；跨向导同键 IDEMPOTENCY_KEY_CONFLICT，仅 1 条运行'
})

// 汇总
const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n审查整改核心层离线回归：通过 ${passed} / 未通过 ${failed}（共 ${results.length} 条，零计费）`)
if (failed) {
  console.log('未通过：' + results.filter((r) => !r.ok).map((r) => `${r.name}（${r.error && r.error.message}）`).join('；'))
  process.exitCode = 1
}
