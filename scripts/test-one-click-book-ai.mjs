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
  budgetCapCny, budgetCapSource, budgetCapInfo, setBudgetCapCny, clampBudgetCapCny, BUDGET_CAP_SOURCE_LABEL, HARD_CAP_CNY,
  mergeChapterPlan, allocateChapterPlan, buildRunPlan, PLAN_BLOCK_SIZE, PLAN_MAX_BLOCKS_PER_REQUEST,
} = await import('../ai/one-click-book/autopilot/wizard.mjs')
const { AutopilotEngine, evaluateChapterQuality, extractJson, resolveTargetWords, stripLeadingChapterTitle, duplicationOverlap, evaluateTemplateTics, buildBlueprintPrompt, buildProsePrompt, buildReviewPrompt, styleOnlyBlocking, parseProposalOutput, normalizeContinuityGate, validateBlueprintScope, BLUEPRINT_BEATS_MAX } = await import('../ai/one-click-book/autopilot/engine.mjs')
const { renderPlanScopedOutline } = await import('../ai/context/assembler.mjs')
const { runPreflight } = await import('../ai/one-click-book/autopilot/preflight.mjs')
// anti-drift：必达条目 / 原子提交 / 严格判据 / 契约发生性。全部是纯函数，这里按真实调用契约测。
const { buildMandatoryItems, buildMandatoryBlock, verifyMandatoryDelivery, preflightMandatory } = await import('../ai/context/mandatory.mjs')
const { commitChapterAtomically, commitDigest } = await import('../ai/one-click-book/autopilot/commit.mjs')
const StrictReport = await import('../ai/quality/strict-report.mjs')
const { checkContract, occurrenceOf, normalizeContract } = await import('../ai/story-state/contract.mjs')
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
  const good = validateStep('automation', { skip_existing_content: true, overwrite_existing_content: false, budget_cny: 2 })
  assertEqual(good.ok, true, '正常通过')
  assertEqual(good.data.automation.budget_cny, 2, '上限内的预算原样保存')
  return '互斥被拒绝；上限内预算不被改写'
})

check('A5b 预算上限可由环境变量放大（默认仍是 2 元；非法值回落）', () => {  const prev = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    // 无环境变量时上限 2 元：填 20 元属于"要在当场放大"，没有金额级确认就不接受（P2 契约）。
    assertEqual(validateStep('automation', { budget_cny: 20 }).code, 'BUDGET_ACK_REQUIRED', '无环境变量时 20 元要求金额级确认')
    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = '20'
    assertEqual(validateStep('automation', { budget_cny: 20 }).data.automation.budget_cny, 20, '环境变量可放大到 20 元')
    const capped = validateStep('automation', { budget_cny: 99 })
    assertEqual(capped.ok, false, '放大到 20 后填 99 仍要金额级确认')
    assertEqual(capped.code, 'BUDGET_ACK_REQUIRED', '错误码')
    assertEqual(validateStep('automation', { budget_cny: 99, budget_ack_cny: 99 }).data.automation.budget_cny, 99, '带等额确认才放行')
    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = 'abc'
    assertEqual(validateStep('automation', { budget_cny: 20 }).code, 'BUDGET_ACK_REQUIRED', '非法值回落 2 元：20 元又需要确认')
    assertEqual(validateStep('automation', { budget_cny: 2 }).data.automation.budget_cny, 2, '非法值回落 2 元后仍可存 2 元')
  } finally {
    if (prev === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prev
  }
  return '默认 2 元 / 环境变量放大 / 非法值回落；超上限一律要求等额确认'
})

check('A5b2 超上限不再静默截断：必须要求金额级确认（旧版会悄悄存成上限值）', () => {
  // 2026-12-13 实测：作者把费用上限填成 10，向导保存成 2，界面上没有任何提示，
  // 看起来就像"改了没生效"。P2 起改为**明确要求确认**：要么带等额确认放行，要么 400 说清原因。
  const prev = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    assertEqual(budgetCapCny(), 2, '未配置环境变量时上限是 2 元')
    const over = validateStep('automation', { budget_cny: 10 })
    assertEqual(over.ok, false, '超上限且无确认：必须拒绝，不能静默截断')
    assertEqual(over.code, 'BUDGET_ACK_REQUIRED', '错误码')
    assertEqual(over.data, null, '拒绝时不得返回可保存的数据')
    assert(Array.isArray(over.errors) && over.errors.length === 1, `必须给一条逐字段说明，实际 ${JSON.stringify(over.errors)}`)
    const err = over.errors[0]
    assertEqual(err.field, 'budget_ack_cny', '说明指向 budget_ack_cny')
    assertEqual(err.requested, 10, '说明带上作者填的值')
    assertEqual(err.cap, 2, '说明带上当前生效上限')
    assertEqual(err.required_ack_cny, 10, '说明带上需要确认的金额')
    assert(String(err.message).includes('10') && String(err.message).includes('2'), `说明文案要说清 2 → 10：${err.message}`)
    assert(String(err.message).includes('金额级确认'), '说明要告诉作者去勾确认')

    const under = validateStep('automation', { budget_cny: 1.5 })
    assertEqual(under.ok, true, '上限内通过')
    assertEqual(under.data.automation.budget_cny, 1.5, '上限内原样保存')
    assertEqual((under.warnings || []).length, 0, '上限内不产生提示')

    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = '20'
    assertEqual(budgetCapCny(), 20, '环境变量放大上限')
    assertEqual((validateStep('automation', { budget_cny: 10 }).warnings || []).length, 0, '上限放大后填 10 不需要确认、不提示')
    const needAck = validateStep('automation', { budget_cny: 99 })
    assertEqual(needAck.code, 'BUDGET_ACK_REQUIRED', '放大后超上限仍要确认')
  } finally {
    if (prev === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prev
  }
  return '超上限 10 → 400 BUDGET_ACK_REQUIRED（含金额/上限/需确认金额）；上限内不提示'
})

// ── P1. 单次费用上限可配（AI 设置页 → 注入 → 环境变量 → 默认 2 元）────────────
// 目标（方案 §P1）：作者不碰文件系统、不重启服务、不改环境变量，在设置页把上限改成 10 元后
// ——向导显示 10、保存存 10、run 的 budget_limit_micros=10000000；并且"这个上限是哪来的"可见。
check('P1a 上限三层优先级：设置页注入 > 环境变量 > 默认 2 元（来源如实回传）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    setBudgetCapCny(null)
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    assertEqual(budgetCapCny(), 2, '没有注入也没有环境变量时是默认 2 元')
    assertEqual(budgetCapSource(), 'default', '来源=默认值')
    assertEqual(budgetCapInfo().hard_cap_cny, 100, '硬上限 100 元')
    assertEqual(budgetCapInfo().default_cap_cny, 2, '默认值 2 元')

    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = '20'
    assertEqual(budgetCapCny(), 20, '环境变量可放大')
    assertEqual(budgetCapSource(), 'env', '来源=环境变量')

    // 设置页注入必须压过环境变量：否则作者在设置页改成 10、却被环境变量的 20 盖住，
    // 界面上显示来源与生效值就会互相矛盾。
    assertEqual(setBudgetCapCny('10'), 10, '注入生效')
    assertEqual(budgetCapCny(), 10, '注入优先于环境变量')
    assertEqual(budgetCapSource(), 'setting', '来源=设置页')
    assertEqual(budgetCapInfo().budget_cap_cny, 10, 'budgetCapInfo 与 budgetCapCny 同口径')
    assertEqual(budgetCapInfo().budget_cap_source, 'setting', 'budgetCapInfo 带回来源')
    assertEqual(BUDGET_CAP_SOURCE_LABEL.setting, 'AI 设置页', '来源的人话标签')
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
  return 'default 2 → env 20 → 注入 10（注入优先）；来源三态'
})

check('P1b 非法注入值 = 清除注入（回落环境变量/默认），不把保护变成无上限或 0', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    for (const bad of ['abc', '', 0, -5, null, undefined, NaN, {}]) {
      setBudgetCapCny('10')
      assertEqual(budgetCapCny(), 10, `注入前先抬高一次（bad=${String(bad)}）`)
      const applied = setBudgetCapCny(bad)
      assertEqual(applied, null, `非法值 ${String(bad)} 必须清除注入`)
      assertEqual(budgetCapCny(), 2, `清除注入后回落到默认 2 元（bad=${String(bad)}）`)
      assertEqual(budgetCapSource(), 'default', '来源回到默认值')
    }
    // 环境变量非法同样不生效（既有语义不变）。
    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = 'abc'
    assertEqual(budgetCapCny(), 2, '环境变量非法值回落 2 元')
    assertEqual(budgetCapSource(), 'default', '非法环境变量不算 env 来源')
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
  return 'abc/空/0/负数/NaN/对象 全部清除注入并回落 2 元'
})

check('P1c 硬上限 100 元：任何来源都被夹到 [0.01, 100]，不能变成无上限', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    setBudgetCapCny(null)
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    assertEqual(setBudgetCapCny('500'), 100, '注入 500 被夹到硬上限 100')
    assertEqual(budgetCapCny(), 100, '生效值就是 100')
    assertEqual(setBudgetCapCny('0.001'), 0.01, '过小值被抬到下限 0.01')
    assertEqual(setBudgetCapCny('7.777'), 7.78, '上限本身也保留两位小数')
    assertEqual(clampBudgetCapCny(999), 100, 'clampBudgetCapCny 对超硬顶返回 100')
    assertEqual(clampBudgetCapCny(0), null, 'clampBudgetCapCny 对 0 返回 null（非法）')
    setBudgetCapCny(null)
    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = '500'
    assertEqual(budgetCapCny(), 100, '环境变量里写 500 同样被夹到硬上限 100')
    assertEqual(budgetCapSource(), 'env', '夹取后来源仍是环境变量')
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
  return '500→100 / 0.001→0.01 / 7.777→7.78；环境变量同口径夹取'
})

check('P1d 设置页改成 10 元后：向导存 10 元、授权预算 10000000 微元（不用重启、不截断）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny('10')
    assertEqual(budgetCapCny(), 10, '生效上限 10 元')
    const r = validateStep('automation', { skip_existing_content: true, overwrite_existing_content: false, budget_cny: 10 })
    assertEqual(r.ok, true, '10 元等于当前上限：通过')
    assertEqual(r.data.automation.budget_cny, 10, '保存的就是 10 元（不再被截成 2）')
    assertEqual((r.warnings || []).length, 0, '上限内不该有截断提示')
    // 授权对象里的预算是整数微元：10 元 = 10,000,000 微元（run.budget_limit_micros 的来源）。
    const data = normalizeWizardData({ automation: { budget_cny: 10 } })
    const consent = buildConsent({ data, workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', estimate: { chapters: 2 } })
    assertEqual(consent.consent.budget_micros, 10_000_000, '授权预算 = 10000000 微元')
    return '存 10 元 / 无截断 / budget_micros=10000000'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('P1e 超上限的提示带上实际生效上限与来源（P2 起：先拒绝、确认后放行并说明）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny('10')
    // 没有金额级确认：拒绝，理由里必须带"当前上限 10 元 / 来源 setting"。
    const denied = validateStep('automation', { budget_cny: 50 })
    assertEqual(denied.ok, false, '超上限且无确认：拒绝')
    assertEqual(denied.errors[0].cap, 10, '说明带上实际生效上限')
    assertEqual(denied.errors[0].cap_source, 'setting', '说明带上上限来源')
    assert(String(denied.errors[0].message).includes('AI 设置页'), '说明里要指出上限来自设置页')
    // 带等额确认：放行，并回传一条"已按确认放大"的提示（指向设置页做长期放宽）。
    const r = validateStep('automation', { budget_cny: 50, budget_ack_cny: 50 })
    assertEqual(r.ok, true, '带等额确认即放行')
    assertEqual(r.data.automation.budget_cny, 50, '按确认的金额 50 保存')
    assertEqual(r.warnings.length, 1, '必须回传一条提示')
    const w = r.warnings[0]
    assertEqual(w.cap, 10, '提示带上实际生效上限')
    assertEqual(w.requested, 50, '提示带上作者填的值')
    assertEqual(w.applied, 50, '提示带上实际保存值')
    assertEqual(w.cap_source, 'setting', '提示带上上限来源')
    assertEqual(w.hard_cap_cny, 100, '提示带上硬上限')
    assert(String(w.message).includes('AI 设置页'), `提示要告诉作者去哪里长期放宽：${w.message}`)
    assert(String(w.message).includes('50') && String(w.message).includes('10'), `提示要说清 10 → 50：${w.message}`)
    // 归一化只夹硬上限：当前上限是"政策"，只能在 validateStep 里生效，不能在归一化里被静默改写。
    assertEqual(normalizeWizardData({ automation: { budget_cny: 50 } }).automation.budget_cny, 50, '归一化只夹硬上限（不按当前上限改写）')
    assertEqual(normalizeWizardData({ automation: { budget_cny: 500 } }).automation.budget_cny, 100, '归一化夹到硬上限 100')
    return '无确认→拒绝（带 cap/source）；带确认→存 50 + 提示指向设置页'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('P1f 清除设置（恢复默认）= 注入被清空，上限回落到环境变量/默认', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny('30')
    assertEqual(budgetCapCny(), 30, '先注入 30')
    // 设置页「恢复默认 2 元」= PUT {clear:true} → app_settings 清空 → 服务端注入 null。
    assertEqual(setBudgetCapCny(null), null, '清除注入返回 null')
    assertEqual(budgetCapCny(), 2, '清除后回落默认 2 元')
    assertEqual(budgetCapSource(), 'default', '来源回到默认值')
    process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = '20'
    setBudgetCapCny('30')
    setBudgetCapCny(null)
    assertEqual(budgetCapCny(), 20, '清除了设置页的值后，环境变量重新接管')
    assertEqual(budgetCapSource(), 'env', '来源回到环境变量')
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
  return 'clear → 默认 2 元；有环境变量时 clear 回落到 env'
})

// ── P2. 向导当场放大：金额级确认（budget_ack_cny）+ 进 consent hash ─────────────
// 安全线 C（当前生效上限，默认 2 元）之上、硬上限 H=100 以内的放大，必须带 budget_ack_cny=X。
// 防的是"确认 10 元、下次把数字改成 50 元沿用旧 ack"。
check('P2a C<X<=H 没有金额级确认 → BUDGET_ACK_REQUIRED（不是静默接受、也不是静默截断）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny(null)
    const r = validateStep('automation', { budget_cny: 10 })
    assertEqual(r.ok, false, '必须拒绝')
    assertEqual(r.code, 'BUDGET_ACK_REQUIRED', '错误码')
    assertEqual(r.data, null, '拒绝时不给数据')
    assertEqual(r.errors.length, 1, '一条逐字段说明')
    assertEqual(r.errors[0].field, 'budget_ack_cny', '字段指向 confirmation')
    assertEqual(r.detail.required_ack_cny, 10, 'detail 里带必须确认的金额')
    assertEqual(r.detail.cap, 2, 'detail 里带当前生效上限')
    // 边界：X 正好等于 C 时**不需要**确认。
    assertEqual(validateStep('automation', { budget_cny: 2 }).ok, true, 'X=C 直接通过')
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
  return 'X=10 → 400 BUDGET_ACK_REQUIRED；X=C=2 直接通过'
})

check('P2b 确认金额必须与请求金额一致（错金额不能放行）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny(null)
    for (const ack of [5, 9.99, 10.01, 0, -10, 'abc', null, undefined]) {
      const r = validateStep('automation', { budget_cny: 10, budget_ack_cny: ack })
      assertEqual(r.ok, false, `确认 ${String(ack)} 不等于 10 → 必须拒绝`)
      assertEqual(r.code, 'BUDGET_ACK_REQUIRED', `确认 ${String(ack)} 的错误码`)
    }
    // 字符串形式（表单/JSON 常把数字传成字符串）只要数值相等就放行。
    const strAck = validateStep('automation', { budget_cny: 10, budget_ack_cny: '10' })
    assertEqual(strAck.ok, true, '字符串 "10" 数值相等 → 放行')
    assertEqual(strAck.data.automation.budget_ack_cny, 10, '确认金额被归一化成数字')
    return '5/9.99/10.01/0/负数/abc/null 全部拒绝；"10" 放行'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('P2c 正确的等额确认放行：budget_cny=X 且留下 budget_ack_cny（at 由保存步骤填）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny(null)
    const r = validateStep('automation', { budget_cny: 50, budget_ack_cny: 50 })
    assertEqual(r.ok, true, '放行')
    const a = normalizeWizardData({ automation: r.data.automation }).automation
    assertEqual(a.budget_cny, 50, '预算就是确认的金额')
    assertEqual(a.budget_ack_cny, 50, '确认金额落库')
    // validateStep 不生成时间戳（否则每次重试都会变），由服务端保存步骤写入。
    assertEqual(a.budget_ack_at, null, 'at 不是校验阶段生成的')
    assertEqual(r.warnings[0].acked, true, '提示明确这是"已确认的放大"')
    // X<=C 时**清空**旧确认：patch 里必须带显式 null，浅合并才不会留下上一次的 10。
    const low = validateStep('automation', { budget_cny: 1.5 })
    assertEqual(low.data.automation.budget_cny, 1.5, '上限内')
    assertEqual(low.data.automation.budget_ack_cny, null, '上限内清空旧确认（显式 null）')
    assertEqual(low.data.automation.budget_ack_at, null, '上限内清空确认时间')
    return 'X=50 + ack=50 放行；X<=C 清空旧确认'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('P2d X>H → BUDGET_HARD_CAP（硬上限不可通过确认放大，也不按 100 截断）', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny(null)
    for (const x of [100.01, 101, 500, 100000]) {
      const r = validateStep('automation', { budget_cny: x, budget_ack_cny: x })
      assertEqual(r.ok, false, `${x} 超硬上限必须拒绝（即使带确认）`)
      assertEqual(r.code, 'BUDGET_HARD_CAP', `${x} 的错误码`)
      assertEqual(r.data, null, '不给数据（不截断成 100）')
      assertEqual(r.detail.hard_cap_cny, 100, 'detail 带硬上限')
    }
    // 恰好 100 是允许的（但需要等额确认）。
    const at100 = validateStep('automation', { budget_cny: 100, budget_ack_cny: 100 })
    assertEqual(at100.ok, true, '恰好 100 元可放行')
    return '100.01/101/500/100000 全部 BUDGET_HARD_CAP；100 可放行'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('P2e 金额级确认进 consent 且参与 hash；同一份数据 hash 稳定，换金额/换确认就变', () => {
  const prevEnv = process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
  try {
    delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    setBudgetCapCny(null) // 安全线 C = 2 元
    const est = { version: 'e1', price_table_version: 'p1', status: 'known', chapters: 2 }
    const make = (automation) => buildConsent({
      data: normalizeWizardData({ automation }), workId: 1, mode: 'new',
      channel: 'direct', configId: 1, model: 'deepseek-flash', estimate: est,
    })
    const acked = make({ budget_cny: 10, budget_ack_cny: 10, budget_ack_at: '2026-12-14T07:00:00.000Z' })
    assertEqual(acked.consent.budget_micros, 10_000_000, '确认后预算 = 10 元')
    assertEqual(acked.consent.budget_ack.cny, 10, 'consent 里带确认金额')
    assertEqual(acked.consent.budget_ack.at, '2026-12-14T07:00:00.000Z', 'consent 里带确认时间')
    assert(acked.canonical.includes('"budget_ack"'), 'budget_ack 必须进 hashable（范围扩张必须被 hash 覆盖）')
    // 同一份数据两次 → 同 hash（不能有 Date.now() 这种漂移源）。
    const again = make({ budget_cny: 10, budget_ack_cny: 10, budget_ack_at: '2026-12-14T07:00:00.000Z' })
    assertEqual(again.hash, acked.hash, '同数据必须同 hash')
    // 没有 at（保存步骤还没写）时也不该自己生成：两次仍然同 hash，且 at 为 null。
    const noAt1 = make({ budget_cny: 10, budget_ack_cny: 10 })
    const noAt2 = make({ budget_cny: 10, budget_ack_cny: 10 })
    assertEqual(noAt1.consent.budget_ack.at, null, 'buildConsent 不生成 at')
    assertEqual(noAt1.hash, noAt2.hash, '没有 at 时 hash 也稳定（说明没有 Date.now() 漂移）')
    // 换金额 → hash 变；确认金额与请求金额不一致 → 按安全线记入（fail-closed）。
    const twenty = make({ budget_cny: 20, budget_ack_cny: 20, budget_ack_at: '2026-12-14T07:00:00.000Z' })
    assert(twenty.hash !== acked.hash, '确认金额变化必须改变 hash')
    const wrongAck = make({ budget_cny: 20, budget_ack_cny: 10 })
    assertEqual(wrongAck.consent.budget_micros, 2_000_000, '确认金额对不上 → 按安全线 2 元记入（fail-closed）')
    assertEqual(wrongAck.consent.budget_ack, null, '对不上的确认不进 consent')
    const noAck = make({ budget_cny: 50 })
    assertEqual(noAck.consent.budget_micros, 2_000_000, '没有确认直接改 50 → 授权仍是 2 元')
    // 上限内不需要确认：不新增 ack 键，hash 与"没有 ack 的旧数据"一致。
    const plain = make({ budget_cny: 1.5 })
    assertEqual(plain.consent.budget_ack, null, '上限内 consent 的 budget_ack 为 null')
    assertEqual(plain.consent.budget_micros, 1_500_000, '上限内预算原样')
    return 'ack 进 hashable；同数据稳定；换金额变；对不上按安全线记入'
  } finally {
    setBudgetCapCny(null)
    if (prevEnv === undefined) delete process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY
    else process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY = prevEnv
  }
})

check('A5c 章节标题不入正文；相邻章整段复述要判重（目标字数仍以章节设定为准）', () => {
  // 向导的 words_hint 只服务估算，不能覆盖章节 target_words（已有作品允许逐章设定）。
  assertEqual(resolveTargetWords({ consent: { flags: { words_hint: 1800 } } }, { target_words: 4000 }, { target_words: 4000 }), 4000, '章节字数优先于估算提示')
  assertEqual(resolveTargetWords({ consent: { flags: {} } }, { target_words: 4000 }, {}), 4000, '没有授权时回落章节字数')
  // 第 13 章实测：正文第一行是「第十三章 战斗社邀请」。
  assertEqual(stripLeadingChapterTitle('第十三章 战斗社邀请\n早读铃响之前，教室很吵。', '第十三章 战斗社邀请'), '早读铃响之前，教室很吵。', '标题行被剥掉')
  assertEqual(stripLeadingChapterTitle('早读铃响之前，教室很吵。', '第十三章 战斗社邀请'), '早读铃响之前，教室很吵。', '正常正文不受影响')
  assertEqual(stripLeadingChapterTitle('第一章\n\n', '第一章'), '第一章\n\n', '只剥标题会变成空章时保留原文')
  // 第 33/34 章实测：整段同场景复述。
  const scene = '早读铃响，林清雪合上词汇书，从桌斗里抽出一张对折的纸条，推到他这边。纸条边缘压得很齐，折痕像拿尺子比着压出来的。岳宸炎打开。上面一行字，她的笔迹，清瘦，一字一字分开写。'
  const long = scene.repeat(14) // 判据只在 ≥800 字的正文上生效（真实章节量级）
  const dup = duplicationOverlap(long + long, long)
  assert(dup.opening >= 30 || dup.ending >= 30, `同场景复述必须判重：${JSON.stringify(dup)}`)
  const quality = evaluateChapterQuality({ text: long + long, targetWords: 800, duplication: dup })
  assert(quality.issues.some((i) => i.code === 'REPEATED_SCENE' && i.severity === 'major'), '复述计入 major 问题')
  const fresh = duplicationOverlap(long, '凌晨四点十六分，岳宸炎渴醒了。嗓子干得像吞过一口沙。他摸黑下床，脚趾磕在行李箱的轮子上，疼得蹲下去。'.repeat(24))
  assert(fresh.opening < 30 && fresh.ending < 30, `不相关正文不得误判：${JSON.stringify(fresh)}`)
  return '字数授权语义 / 标题剥离 / 复述判重且不误伤'
})

check('A5d 模板节拍与对话过载可被确定性检出', () => {
  const ticText = '岳宸炎把书合上。岳宸炎把灯关了。岳宸炎把门推开。像是有人。像是风。像是脚步声。他走了。'
  const tics = evaluateTemplateTics({ text: ticText })
  assert(tics.some((i) => i.code === 'TIC_OVERUSE'), '惯性词超限未检出')
  // 3–5 次只提示；≥6 次进样式阻断（触发一次定向修复，但带例外可提交）
  const heavyTic = evaluateTemplateTics({ text: '他低头看了一眼。'.repeat(6) })
  assert(heavyTic.some((i) => i.code === 'TIC_OVERUSE' && i.severity === 'major' && i.tier === 'style'), '≥6 次必须升级为 style 阻断')
  assert(tics.every((i) => i.severity === 'minor'), '3 次仍是提示，不升级')
  // P2-07：共享默认词表不得含某部作品的人名；作品特有词只能通过 run 配置追加。
  assert(!evaluateTemplateTics({ text: '岳宸炎把书合上。'.repeat(6) }).some((i) => i.code === 'TIC_OVERUSE'),
    '共享默认词表里不得再出现作品专有人名')
  const customTic = evaluateTemplateTics({ text: '岳宸炎把书合上。'.repeat(6), ticWords: ['岳宸炎把'] })
  assert(customTic.some((i) => i.code === 'TIC_OVERUSE' && i.severity === 'major' && i.tier === 'style'),
    '作品配置的惯性词必须仍能命中')
  const tail = evaluateTemplateTics({ text: '前面说了一大段。他低头看了一眼。然后把手按下去。' })
  assert(tail.some((i) => i.code === 'TIC_TAIL_TEMPLATE'), '模板收束未检出')
  // 对话过载：10 段全是对白，累计 >600 字 → major。
  const line = '「这一段对白要交代清楚的设定与冲突，所以故意写长一点，让统计口径明确落在对话段落里。」'
  const dialogText = Array.from({ length: 14 }, () => line).join('\n')
  const q = evaluateChapterQuality({ text: dialogText, targetWords: 300 })
  assert(q.issues.some((i) => i.code === 'DIALOGUE_OVERLOAD' && i.severity === 'major'), `对话过载未检出：${JSON.stringify(q.issues)}`)

  // 边界：65% 对话是"偏重"不是"写错"（R1 第 11 章实测 65.1% 被判 major → 两次修复仍阻塞整轮）。
  const long = '他在台阶上站了一会儿，听见走廊尽头有人拖着椅子走过，铁脚在地面上划出一声长响。'
  const mix = []
  for (let i = 0; i < 20; i += 1) mix.push(i < 13 ? '「这一段确实是对白，用来交代冲突，也用来把话说清楚一点，好让统计落在对话段落里。」' : long + long)
  const q65 = evaluateChapterQuality({ text: mix.join('\n'), targetWords: 300 })
  assert(!q65.issues.some((i) => i.code === 'DIALOGUE_OVERLOAD'), `65% 不应判硬阻断：${JSON.stringify(q65.issues)}`)
  assert(q65.issues.some((i) => i.code === 'DIALOGUE_HEAVY'), '65% 应给 DIALOGUE_HEAVY 提示')
  return '惯性词 / 模板收束 / 对话过载均命中；65% 只提示不阻断'
})

check('A5e 蓝图提示词必须带上一章事实与反重演硬规则', () => {
  // 实据：第 34 章的蓝图把第 33 章的最后一击重规划了一遍，正文跟着整章重演。
  const prev = {
    index: 33, title: '第三十三章 绝对力量', goal: '在无人区解除限制，一击破碎空间解决旧日眷属',
    beats: ['金色神光浮现，克制地动用极小比例力量挥剑', '拳头落点空间破碎，旧日眷属被一击瓦解'],
    hook: '林清雪递来纸条：你左手写的字和右手写的，不是一个人。', tail: '岳宸炎把剑往鞘里送。咔。',
  }
  const prompt = buildBlueprintPrompt({
    contextText: '【作品】测试作品', chapter: { index: 34, title: '第三十四章 旧日恐惧', target_words: 2000 },
    run: { mode: 'existing' }, prev,
  })
  assert(prompt.includes('上一章已经写完的事实'), '缺上一章事实块')
  assert(prompt.includes('拳头落点空间破碎'), '缺上一章节拍')
  assert(prompt.includes('不得重演'), '缺反重演硬规则')
  assert(prompt.includes('不得从这一击写起'), '缺"战斗最后一击"禁令')
  const first = buildBlueprintPrompt({
    contextText: '【作品】测试作品', chapter: { index: 1, title: '第一章', target_words: 2000 }, run: { mode: 'new' }, prev: null,
  })
  assert(!first.includes('上一章已经写完的事实'), '第一章不应带上一章块')
  return '上一章事实块 + 4 条硬规则；第一章不受影响'
})

check('A5f 每章复审提示词要求逐字引文与固定 JSON 结构', () => {
  const prompt = buildReviewPrompt({
    text: '林川把车票压在掌心，纸边被汗浸软。'.repeat(20),
    chapter: { index: 7, title: '第七章 旧站台', target_words: 1800 },
    blueprint: { goal: '进入旧站台', beats: ['压票'] },
  })
  assert(prompt.includes('"verdict"') && prompt.includes('"findings"'), '缺固定 JSON 结构')
  assert(prompt.includes('逐字存在'), '缺逐字引文要求')
  assert(prompt.includes('第七章 旧站台'), '缺本章标识')
  return 'JSON 结构 / 逐字引文 / 章号齐备'
})


check('A5g 风格类与正确性类阻断必须分开（否则修复达上限会卡死整轮）', () => {
  const style = [{ code: 'DIALOGUE_OVERLOAD', severity: 'major', tier: 'style' }]
  const both = [...style, { code: 'REPEATED_SCENE', severity: 'major' }]
  const short = [{ code: 'TOO_SHORT_TO_COMMIT', severity: 'critical' }]
  assertEqual(styleOnlyBlocking(style), true, '只有对话过载 → 可带例外提交')
  assertEqual(styleOnlyBlocking(both), false, '含复述 → 必须继续阻塞')
  assertEqual(styleOnlyBlocking(short), false, '内容过短（critical）→ 必须阻塞')
  assertEqual(styleOnlyBlocking([{ code: 'X', severity: 'minor' }]), false, '只有 minor → 不算有阻断')
  return '仅 style 类放行；correctness 与 critical 一律阻塞'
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

function makeFakeDeps({ prose = () => SAFE_PROSE, failProseAt = 0, budget = 2_000_000, callLimit = 100, blueprint = null } = {}) {
  const state = {
    calls: [], drafts: new Map(), draftSeq: 0, committed: [], savedBlueprints: [], blueprints: new Map(),
    failProseAt, proseCalls: 0, blueprintCalls: 0, usage: {
      prompt_tokens: 120, completion_tokens: 60, reasoning_tokens: 20,
      prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, total_tokens: 180,
    },
  }
  const deps = {
    buildContext: async ({ chapterId }) => ({
      text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接、未闭合伏笔。`,
      context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }, { id: 'story_state', trimmed_chars: 5 }],
      integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 900,
      // 宿主必须显式给必达清单：引擎把"缺字段"当未接线（阻断），不当作"没有约束"。
      mandatory: { items: [], oversized: [], empty_items: [], overflow: false, contract_status: 'none' },
    }),
    callModel: async ({ chapterId, stage, prompt }) => {
      state.calls.push({ chapterId, stage })
      if (prompt.includes('结构编辑')) {
        // P4：允许测试注入"第 N 次蓝图返回什么"，用来验证越界拦截与只重生 1 次。
        state.blueprintCalls += 1
        const injected = typeof blueprint === 'function' ? blueprint(state.blueprintCalls) : blueprint
        const body = injected || { goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900 }
        return { text: JSON.stringify(body), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      if (prompt.includes('状态记录员')) {
        return { text: JSON.stringify({ events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], memory: '林川发现旧站台登记簿上有一个新名字。' }), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      }
      if (prompt.includes('网文编辑')) {
        return {
          text: JSON.stringify({
            verdict: 'issues', severity: 'minor', summary: '章末钩子偏弱',
            findings: [{ quote: '他走进去时没有回头。', issue: '章末靠微小动作收束', impact: '追读拉力弱', severity: 'minor' }],
          }),
          usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake',
        }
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
    // 适配器契约（anti-drift P0-1）：必须明确给 status，`ok:true` 已经不足以证明"检查真的跑过"。
    continuityCheck: () => ({ status: 'pass', ok: true, findings: [], checked: ['chapter_length'] }),
    saveDraft: ({ text }) => { state.draftSeq += 1; state.drafts.set(state.draftSeq, String(text)); return { draft_id: state.draftSeq } },
    readDraft: ({ draftId }) => ({ text: state.drafts.get(Number(draftId)) || '' }),
    saveBlueprint: ({ chapterId, blueprint }) => {
      state.savedBlueprints.push(blueprint)
      state.blueprints.set(Number(chapterId), JSON.stringify(blueprint))
    },
    getChapterMeta: ({ chapterId }) => ({
      has_content: false, title: `章${chapterId}`, target_words: 600,
      blueprint_json: state.blueprints.get(Number(chapterId)) || '',
      content_sha256: '',
    }),
    workTitle: () => '测试作品',
    // 提交命令现在自带"获授权提案 + 门禁绑定 + CAS 期望值"：假依赖如实回一份同内容的回执，
    // 让引擎继续校验回执与正文是否绑定同一份稿（真实宿主由 commit.mjs + SQLite 事务负责）。
    commitChapter: (args) => {
      const { chapterId, text, proposals } = args
      state.committed.push({
        chapterId, chars: text.length,
        proposals: Array.isArray(proposals) ? proposals.slice() : [],
        contract_revision: args.contract_revision || '',
      })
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

async function makeRun({ db, store, chapters = 2, budgetMicros = 2_000_000, apiCallLimit = 100, flags = {}, style = {}, planGoals = null }) {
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
  // planGoals 可选：T5b 起「每章目标」真的会进 run.plan（buildRunPlan 透传），P3.1/P4 都读它。
  const planChapters = Array.from({ length: chapters }, (_, i) => ({
    chapter_id: i + 1, title: `第${i + 1}章`, index: i + 1, target_words: 600, skip: false,
    ...(planGoals && String(planGoals[i] || '').trim() ? { goal: String(planGoals[i]).trim() } : {}),
  }))
  const created = store.createRun({
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'PLAN_READY', chaptersTotal: chapters, automationScope: 'one_run',
    budgetMicros, apiCallLimit, idempotencyKey: `test-${Math.random()}`,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: 1, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known', cost_cny: { p50: '0.1' } }, style: { ...(style || {}) } },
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

await checkAsync('B8 提案授权后随正文一起提交（不再有独立 settle 事务）；未授权则只留 pending', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  let settleCalls = 0
  // 旧引擎在 STATE_PROPOSALS 里单独 settle（事务 A），再 commit（事务 B）。
  // anti-drift 之后提案必须进入 commit 命令，与正文同一事务；引擎再调用独立 settle 即为回归。
  deps.settleProposals = () => { settleCalls += 1; return { ok: true, applied: 2 } }
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_commit_events: true, auto_commit_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '授权后应完成')
  assertEqual(settleCalls, 0, '不得在提交事务之外单独 settle 提案')
  const committedWithProposals = state.committed[0]
  assert(committedWithProposals.proposals.length >= 2, `提交命令必须带获授权提案（实际 ${committedWithProposals.proposals.length} 条）`)
  const step = store.getStep(run.run_id, 1, 'COMMIT')
  assertEqual(step.detail.applied_proposals.length, committedWithProposals.proposals.length, '回执里记录了实际应用的提案')
  assert(store.listDecisions(run.run_id).some((d) => d.decision === 'PROPOSAL_AUTHORIZED_FOR_COMMIT'), '授权决策必须留痕')

  // 未授权：提案不进提交命令，但正文照常提交（保持既有"待作者确认"语义）。
  const db2 = freshDb()
  const store2 = new AutopilotStore(db2)
  const fake2 = makeFakeDeps()
  fake2.deps.priceTable = () => store2.getPriceTable()
  const engine2 = new AutopilotEngine({ store: store2, deps: fake2.deps })
  const run2 = await makeRun({ db: db2, store: store2, chapters: 1 })
  engine2.start(run2.run_id)
  await engine2.wait(run2.run_id)
  assertEqual(store2.getRun(run2.run_id).status, 'EXPORT_READY', '未授权也提交正文')
  assertEqual(fake2.state.committed[0].proposals.length, 0, '未授权的提案不得进入提交命令')
  assert(store2.listDecisions(run2.run_id).some((d) => d.decision === 'PROPOSAL_PENDING_AUTHOR'), '待确认决策必须留痕')
  return 'settle=0；授权提案随正文入账，未授权留 pending'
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

await checkAsync('B11 开启每章审稿：提交后产生 AI_REVIEW 步骤，且审稿失败不阻断提交', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2, flags: { review_enabled: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `审稿不得阻断（实际 ${done.status}：${done.failure_code || ''}）`)
  const reviews = store.listSteps(run.run_id).filter((s) => s.step === 'AI_REVIEW')
  assertEqual(reviews.length, 2, '每章一条审稿记录')
  assert(reviews.every((r) => r.status === 'DONE'), '审稿步骤必须 DONE')
  const detail = reviews[0].detail
  assertEqual(detail.verdict, 'issues', 'verdict 落库')
  assert(Array.isArray(detail.findings) && detail.findings.length >= 1, 'findings 落库')
  assert(detail.findings[0].quote, 'findings 必须带原文引证')
  assertEqual(state.calls.filter((c) => c.stage === 'AI_REVIEW').length, 2, '审稿调用计入账本')

  // 审稿失败：模型抛错也必须照常提交（非阻断），并留 FAILED 步骤而不是静默丢弃。
  const db2 = freshDb()
  const store2 = new AutopilotStore(db2)
  const fake2 = makeFakeDeps()
  fake2.deps.priceTable = () => store2.getPriceTable()
  const baseCall = fake2.deps.callModel
  fake2.deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('网文编辑')) {
      const e = new Error('fake review 断线'); e.code = 'FAKE_REVIEW_FAIL'; throw e
    }
    return baseCall(args)
  }
  const engine2 = new AutopilotEngine({ store: store2, deps: fake2.deps })
  const run2 = await makeRun({ db: db2, store: store2, chapters: 1, flags: { review_enabled: true } })
  engine2.start(run2.run_id)
  await engine2.wait(run2.run_id)
  assertEqual(store2.getRun(run2.run_id).status, 'EXPORT_READY', '审稿失败不得把运行卡死')
  const failedReviews = store2.listSteps(run2.run_id).filter((s) => s.step === 'AI_REVIEW')
  assertEqual(failedReviews.length, 1, '失败也要留一条审稿步骤')
  assertEqual(failedReviews[0].status, 'FAILED', '失败状态如实记录')
  return `2 章审稿落库；审稿异常时仍 EXPORT_READY 且留 FAILED 记录`
})

await checkAsync('B12 修复达上限只剩风格类问题 → 带例外提交（不再阻塞整轮）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  // 16/20 段是对白（80%）：修两次也不会变，旧逻辑会 QUALITY_GATE_FAILED 卡死。
  const heavy = Array.from({ length: 20 }, (_, i) => (i < 16
    ? '「这一段是对白，用来交代冲突与情绪，故意写得长一点，好让统计明确落在对话段落里。」'
    : '他把手按在窗台上，玻璃凉得像铁，楼下的灯一盏一盏灭下去。')).join('\n\n')
  const { state, deps } = makeFakeDeps({ prose: () => heavy })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `应当带例外提交（实际 ${done.status}：${done.failure_code || ''}）`)
  assert(store.listDecisions(run.run_id).some((d) => d.decision === 'COMMIT_WITH_STYLE_EXCEPTION'), '必须留 风格例外 决策')
  const commit = store.listSteps(run.run_id).find((s) => s.step === 'COMMIT' && s.status === 'DONE')
  assertEqual(commit.detail.quality_ok, false, '提交时如实记录质检未全绿')
  return `80% 对话、修复 2 次后带例外提交；决策与 quality_ok=false 都留痕`
})

await checkAsync('B13 正文被 max_tokens 截断 → 关思考放大预算重发一次（不把半截稿送检）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const short = '他只写到这里。'
  const { state, deps } = makeFakeDeps({ prose: ({ call }) => (call === 1 ? short : SAFE_PROSE) })
  deps.priceTable = () => store.getPriceTable()
  const orig = deps.callModel
  let proseCalls = 0
  deps.callModel = async (args) => {
    const r = await orig(args)
    if (args.stage === 'PROSE_GENERATION') {
      proseCalls += 1
      return { ...r, finish_reason: proseCalls === 1 ? 'length' : 'stop' }
    }
    return r
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '重发后应完成')
  assert(proseCalls >= 2, `必须重发一次（实际正文调用 ${proseCalls} 次）`)
  assert(state.committed[0].chars > 200, `提交的是重发后的完整正文（${state.committed[0].chars} 字）`)
  assert(store.listDecisions(run.run_id).some((d) => d.decision === 'TRUNCATION_RETRY'), '必须留截断重发决策')
  return `截断后重发 1 次，最终提交 ${state.committed[0].chars} 字`
})

// ── D. anti-drift（2026-11-26）：必达约束 / 三态 / 原子提交 / 严格判据 ──────────
// 这些用例全部跑在**真实调用链**上：引擎 + 假依赖 + 真 SQLite（:memory:），
// 不是"参考模块自测"（参考模块另见 .anti-drift-reference/ 与 docs 报告）。

await checkAsync('D1 连续性检查未完成（skipped/异常/无结论）→ UNKNOWN，不提交、不进入下一章', async () => {
  const shapes = [
    { status: 'unknown', skipped_reason: 'GUARD_UNAVAILABLE', findings: [], checked: [] },
    // 旧宿主形状：ok:true + skipped_reason。它**不能**再被当成通过。
    { ok: true, skipped_reason: 'CONTINUITY_GUARD_ERROR:boom', findings: [], checked: [] },
    // 完全空对象：没结论就是 unknown，不是 pass。
    {},
  ]
  for (const shape of shapes) {
    const db = freshDb()
    const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps()
    deps.priceTable = () => store.getPriceTable()
    deps.continuityCheck = () => shape
    const engine = new AutopilotEngine({ store, deps })
    const run = await makeRun({ db, store, chapters: 2 })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    const after = store.getRun(run.run_id)
    assertEqual(after.status, 'BLOCKED', `必须 BLOCKED（实际 ${after.status}）`)
    assertEqual(after.failure_code, 'CONTINUITY_CHECK_UNKNOWN', `失败码应为 CONTINUITY_CHECK_UNKNOWN（实际 ${after.failure_code}）`)
    assertEqual(state.committed.length, 0, '不得提交任何章节')
    const steps = store.listSteps(run.run_id).filter((s) => s.step === 'COMMIT')
    assertEqual(steps.length, 0, '不得写 COMMIT 步骤（否则等于"看起来提交过"）')
    const contStep = store.getStep(run.run_id, 1, 'CONTINUITY_CHECK')
    assertEqual(contStep.status, 'UNKNOWN', 'CONTINUITY_CHECK 步骤必须如实 UNKNOWN')
    assert(String(contStep.detail.reason || '').length > 0, '跳过原因必须被保留，不能只剩一个状态')
    // 下一章不得开始：第 2 章连上下文都不该装配。
    assertEqual(store.getStep(run.run_id, 2, 'CONTEXT'), null, '第 2 章不得被启动')
  }
  // 明确 pass 的适配器仍然通过（避免把收紧变成全面阻塞）
  assertEqual(normalizeContinuityGate({ status: 'pass', ok: true }).status, 'pass', 'status:pass 仍然通过')
  assertEqual(normalizeContinuityGate({ ok: true }).status, 'unknown', '只有 ok:true 不算通过')
  return '3 种"没做成"的形状都停在安全检查点；显式 pass 照常通过'
})

await checkAsync('D1b 连续性门禁判 fail 但质检漏判 → 提升为阻断并走有界修复，修不动则阻塞（不让提交端白拒）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  // 门禁说"有冲突"，但 findings 的 severity 是 warning（确定性质检只拦 critical）——
  // 这正是"质检说 OK、门禁说冲突"的自相矛盾形态。
  deps.continuityCheck = () => ({
    status: 'fail', ok: false, findings: [{ code: 'space_jump', severity: 'warning', message: '场景任意跳转' }], checked: ['space'],
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const after = store.getRun(run.run_id)
  assertEqual(after.status, 'BLOCKED', `必须 BLOCKED（实际 ${after.status}）`)
  // 不能走"带风格例外提交"：critical 没有 tier:'style'，所以只能是 QUALITY_GATE_FAILED。
  assertEqual(after.failure_code, 'QUALITY_GATE_FAILED', `应因质检失败阻塞（实际 ${after.failure_code}）`)
  assertEqual(state.committed.length, 0, '不得提交')
  const qStep = store.getStep(run.run_id, 1, 'QUALITY_CHECK')
  const codes = (qStep.detail.issues || []).map((i) => i.code)
  assert(codes.includes('CONTINUITY_CRITICAL'), `质检明细必须含被提升的 CONTINUITY_CRITICAL（实际 ${codes.join('、')}）`)
  // 提升后走的是同一条修复路径：修复调用发生过，但每轮都重新过门禁。
  assertEqual(store.listUsage(run.run_id).filter((u) => u.stage === 'REPAIRING').length, 2, '应有 2 次定向修复尝试')
  return '提升为 critical → 修复 2 次 → 阻塞；0 提交'
})

await checkAsync('D2 状态提案：非法 JSON / 截断 / 换协议 → 停下；合法空结果才算"没有新状态"', async () => {
  const bad = [
    '{"events":',                                  // 截断
    '{"events":null}',                             // 类型错
    '[]',                                          // 形状错
    '{"events":[],"memory":"","extra":1}',         // 未声明字段（换协议）
    '{}',                                          // 字段缺失（不是合法空结果）
    // P2-02：容器合法但**条目**非法——旧写法会静默跳过，状态事实就这么没入账。
    '{"events":[{}],"memory":""}',                 // 空对象
    '{"events":[{"summary":""}],"memory":""}',     // 空 summary
    '{"events":[{"summary":123}],"memory":""}',    // summary 类型错
    '{"events":[{"kind":"bad","summary":"x"}],"memory":""}', // 未知 kind
    '{"events":[{"summary":"x","foreshadow_status":"done"}],"memory":""}', // 非法伏笔状态
  ]
  for (const payload of bad) {
    const db = freshDb()
    const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps()
    deps.priceTable = () => store.getPriceTable()
    const base = deps.callModel
    deps.callModel = async (args) => (String(args.prompt || '').includes('状态记录员')
      ? { text: payload, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      : base(args))
    const engine = new AutopilotEngine({ store, deps })
    const run = await makeRun({ db, store, chapters: 1, flags: { auto_commit_events: true } })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    const after = store.getRun(run.run_id)
    assertEqual(after.status, 'BLOCKED', `非法提案必须 BLOCKED（输入 ${payload}，实际 ${after.status}）`)
    assertEqual(after.failure_code, 'STATE_PROPOSAL_INVALID', `失败码应为 STATE_PROPOSAL_INVALID（实际 ${after.failure_code}）`)
    assertEqual(state.committed.length, 0, '提案非法时不得提交正文（状态与正文同进退）')
  }
  // 超过协议上限（9 条事件）：不静默裁剪成 8 条，而是停下（多出来的状态不能无声消失）。
  {
    const db9 = freshDb()
    const store9 = new AutopilotStore(db9)
    const fake9 = makeFakeDeps()
    fake9.deps.priceTable = () => store9.getPriceTable()
    const base9 = fake9.deps.callModel
    fake9.deps.callModel = async (args) => (String(args.prompt || '').includes('状态记录员')
      ? { text: JSON.stringify({ events: Array.from({ length: 9 }, (_, i) => ({ kind: 'event', summary: `事实${i}` })), memory: '' }), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      : base9(args))
    const engine9 = new AutopilotEngine({ store: store9, deps: fake9.deps })
    const run9 = await makeRun({ db: db9, store: store9, chapters: 1 })
    engine9.start(run9.run_id)
    await engine9.wait(run9.run_id)
    assertEqual(store9.getRun(run9.run_id).failure_code, 'STATE_PROPOSAL_TOO_LARGE',
      `9 条事件必须停下（实际 ${store9.getRun(run9.run_id).failure_code}）`)
    assertEqual(fake9.state.committed.length, 0, '超上限时不得提交正文')
  }
  // 合法空结果：正常提交，且 step 记为 DONE、empty=true
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const base = deps.callModel
  deps.callModel = async (args) => (String(args.prompt || '').includes('状态记录员')
    ? { text: '{"events":[],"memory":""}', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    : base(args))
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '合法空结果应正常完成')
  assertEqual(state.committed.length, 1, '正文照常提交')
  assertEqual(store.getStep(run.run_id, 1, 'STATE_PROPOSALS').detail.empty, true, '空结果必须如实标记 empty')
  return '10 种非法输出全部停下（含 5 种条目级非法）；合法空结果正常提交'
})

await checkAsync('D3 单章记忆只产生增量（delta），不产生替换全书摘要的 summary', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const captured = []
  deps.proposeMemory = (args) => { captured.push(args); return { type: 'memory', id: 200 } }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(captured.length, 1, '每章一条记忆提案')
  assert(typeof captured[0].delta === 'string' && captured[0].delta.length > 0, '必须传 delta（增量）')
  assertEqual(captured[0].summary, undefined, '不得传 summary（那会在 settle 时覆盖全书摘要）')
  return `delta=${captured[0].delta.slice(0, 12)}…；summary 未传`
})

await checkAsync('D4 必达约束逐条出现在真实请求里；装不下就停在调用前（0 次付费）', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const items = [
    { id: 'contract.required_beat.1', text: '本章必须让林川拿到车票' },
    { id: 'contract.forbidden_beat.1', text: '不得提前揭示站长身份' },
  ]
  deps.buildContext = async ({ chapterId }) => ({
    text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接。`,
    context_id: `ctx-${chapterId}`,
    manifest: [{ id: 'story_state', trimmed_chars: 300 }], integrity: { status: 'PASS' },
    mandatory: { items, oversized: [], overflow: false, contract_hash: 'contract-hash-d4' },
  })
  const prompts = []
  const base = deps.callModel
  deps.callModel = async (args) => { prompts.push({ stage: args.stage, prompt: String(args.prompt || '') , system: String(args.system || '') }); return base(args) }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '正常应完成')
  const generation = prompts.filter((p) => p.stage === 'BLUEPRINT' || p.stage === 'PROSE_GENERATION')
  assertEqual(generation.length, 2, '蓝图 + 正文两次生成调用')
  for (const req of generation) {
    for (const item of items) {
      assert(`${req.system}\n${req.prompt}`.includes(item.text), `${req.stage} 的请求缺少必达条目 ${item.id}`)
    }
  }
  assertEqual(store.getStep(run.run_id, 1, 'CONTEXT').detail.mandatory_required, 2, 'CONTEXT 步骤必须记下必达条数')
  // P3-02：回执要能回答“按哪一版契约提交”，此前 contract_revision 恒为空串。
  assertEqual(state.committed[0].contract_revision, 'contract-hash-d4', '提交命令必须带上 mandatory.contract_hash')

  // 装不下（单条契约超长）→ 在发起任何付费调用之前停下
  const db2 = freshDb()
  const store2 = new AutopilotStore(db2)
  const fake2 = makeFakeDeps()
  fake2.deps.priceTable = () => store2.getPriceTable()
  let calls = 0
  const base2 = fake2.deps.callModel
  fake2.deps.callModel = async (args) => { calls += 1; return base2(args) }
  fake2.deps.buildContext = async ({ chapterId }) => ({
    text: '上下文', context_id: `ctx-${chapterId}`, manifest: [], integrity: { status: 'PASS' },
    mandatory: {
      items: [], overflow: false,
      oversized: [{ id: 'contract.continuity.1', chars: 900, max: 600, blocking: true }],
    },
  })
  const engine2 = new AutopilotEngine({ store: store2, deps: fake2.deps })
  const run2 = await makeRun({ db: db2, store: store2, chapters: 1 })
  engine2.start(run2.run_id)
  await engine2.wait(run2.run_id)
  assertEqual(store2.getRun(run2.run_id).failure_code, 'MANDATORY_ITEM_TOO_LONG', `应停在必达条目超长（实际 ${store2.getRun(run2.run_id).failure_code}）`)
  assertEqual(calls, 0, '必须在发起付费调用之前停下')

  // 条目**数量**超限：不是"前 40 条生效、后面静默消失"，而是调用前停下并点名被丢弃的条目。
  const db3 = freshDb()
  const store3 = new AutopilotStore(db3)
  const fake3 = makeFakeDeps()
  fake3.deps.priceTable = () => store3.getPriceTable()
  let calls3 = 0
  const base3 = fake3.deps.callModel
  fake3.deps.callModel = async (args) => { calls3 += 1; return base3(args) }
  const manyItems = Array.from({ length: 41 }, (_, i) => ({ id: `contract.required_beat.${i + 1}`, text: `第 ${i + 1} 条硬约束` }))
  fake3.deps.buildContext = async ({ chapterId }) => ({
    text: '上下文', context_id: `ctx-${chapterId}`, manifest: [], integrity: { status: 'PASS' },
    mandatory: {
      items: manyItems.slice(0, 40), oversized: [], overflow: true,
      dropped_by_count: ['contract.required_beat.41'],
    },
  })
  const engine3 = new AutopilotEngine({ store: store3, deps: fake3.deps })
  const run3 = await makeRun({ db: db3, store: store3, chapters: 1 })
  engine3.start(run3.run_id)
  await engine3.wait(run3.run_id)
  assertEqual(store3.getRun(run3.run_id).failure_code, 'MANDATORY_TOO_MANY_ITEMS', `应停在条目数超限（实际 ${store3.getRun(run3.run_id).failure_code}）`)
  assertEqual(calls3, 0, '条目数超限也必须在付费调用前停下')

  // 契约条目没有文字（只给了 event_id）：不能当它不存在，要在调用前停下并点名。
  const db4 = freshDb()
  const store4 = new AutopilotStore(db4)
  const fake4 = makeFakeDeps()
  fake4.deps.priceTable = () => store4.getPriceTable()
  let calls4 = 0
  const base4 = fake4.deps.callModel
  fake4.deps.callModel = async (args) => { calls4 += 1; return base4(args) }
  fake4.deps.buildContext = async ({ chapterId }) => ({
    text: '上下文', context_id: `ctx-${chapterId}`, manifest: [], integrity: { status: 'PASS' },
    mandatory: {
      items: [], oversized: [], overflow: false,
      empty_items: [{ id: 'contract.required_event.1', reason: 'EMPTY_TEXT', blocking: true }],
    },
  })
  const engine4 = new AutopilotEngine({ store: store4, deps: fake4.deps })
  const run4 = await makeRun({ db: db4, store: store4, chapters: 1 })
  engine4.start(run4.run_id)
  await engine4.wait(run4.run_id)
  assertEqual(store4.getRun(run4.run_id).failure_code, 'MANDATORY_ITEM_EMPTY', `应停在空契约条目（实际 ${store4.getRun(run4.run_id).failure_code}）`)
  assertEqual(calls4, 0, '空契约条目也必须在调用前停下')

  // 宿主根本没给必达清单（没接线）：不能当成"没有约束"，必须在调用前停下。
  const db5 = freshDb()
  const store5 = new AutopilotStore(db5)
  const fake5 = makeFakeDeps()
  fake5.deps.priceTable = () => store5.getPriceTable()
  let calls5 = 0
  const base5 = fake5.deps.callModel
  fake5.deps.callModel = async (args) => { calls5 += 1; return base5(args) }
  fake5.deps.buildContext = async ({ chapterId }) => ({
    text: '上下文', context_id: `ctx-${chapterId}`, manifest: [], integrity: { status: 'PASS' },
    // 故意不给 mandatory：模拟宿主没接线（旧实现会当成"零约束"继续写）。
  })
  const engine5 = new AutopilotEngine({ store: store5, deps: fake5.deps })
  const run5 = await makeRun({ db: db5, store: store5, chapters: 1 })
  engine5.start(run5.run_id)
  await engine5.wait(run5.run_id)
  assertEqual(store5.getRun(run5.run_id).failure_code, 'MANDATORY_NOT_PROVIDED', `缺必达清单应停下（实际 ${store5.getRun(run5.run_id).failure_code}）`)
  assertEqual(calls5, 0, '缺必达清单时不得发起任何付费调用')
  return '两次生成调用都带齐必达条目；超长/超条数/空文本/未接线时 0 次调用即停'
})

await checkAsync('D5 修稿请求带齐同一份硬约束与冻结蓝图，且正文不截断', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  deps.buildContext = async ({ chapterId }) => ({
    text: '上下文', context_id: `ctx-${chapterId}`, manifest: [], integrity: { status: 'PASS' },
    mandatory: { items: [{ id: 'contract.required_beat.1', text: '本章必须让林川拿到车票' }], oversized: [], overflow: false },
  })
  // 第一次质检失败（正文过短），修复后变长 → 走一次 REPAIRING。
  let proseCalls = 0
  const orig = deps.callModel
  deps.callModel = async (args) => {
    if (args.stage === 'PROSE_GENERATION') {
      proseCalls += 1
      return { text: proseCalls === 1 ? '短。' : SAFE_PROSE, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return orig(args)
  }
  const repairPrompts = []
  const origCall = deps.callModel
  deps.callModel = async (args) => {
    if (args.stage === 'REPAIRING') repairPrompts.push(String(args.prompt || ''))
    return origCall(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(repairPrompts.length, 1, '应发生一次定向修复')
  const prompt = repairPrompts[0]
  assert(prompt.includes('本章必须让林川拿到车票'), '修稿请求缺少硬约束')
  assert(prompt.includes('冻结的本章蓝图'), '修稿请求缺少冻结蓝图')
  assert(prompt.includes('【原正文（完整，不得只修开头）】'), '修稿必须声明送的是完整正文')
  assert(prompt.includes('短。'), '修稿请求必须包含被修正文全文')
  assert(!/slice\(0,\s*30000\)/.test(prompt), '不得在提示里暗示截断')
  return '硬约束 + 冻结蓝图 + 完整原正文齐备'
})

check('D6 契约发生性：否定/计划/转述不算"这一章做到了"', () => {
  const contract = normalizeContract({ required_beats: ['完成检测'] }).contract
  const cases = [
    ['岳宸炎已经完成检测。', 'pass', 'occurred'],
    ['岳宸炎还没有完成检测。', 'fail', 'negated'],
    ['主角计划完成检测。', 'fail', 'planned'],
    ['他梦见自己完成检测。', 'fail', 'recalled'],
  ]
  for (const [text, status, modality] of cases) {
    const out = checkContract(contract, text)
    const check1 = out.checks.find((c) => c.kind === 'required_beat')
    assertEqual(check1.status, status, `「${text}」应判 ${status}（实际 ${check1.status}）`)
    assertEqual(check1.evidence.modality, modality, `「${text}」模态应为 ${modality}`)
  }
  // 显式退出收紧的条目仍按字面判（作者可以关掉这项判据）
  const loose = normalizeContract({ required_beats: [{ text: '完成检测', allow_any_modality: true }] }).contract
  assertEqual(checkContract(loose, '还没有完成检测。').checks[0].status, 'pass', 'allow_any_modality 时按字面判')
  assertEqual(occurrenceOf('没有完成检测', { text: '完成检测' }).status, 'negated', 'occurrenceOf 直接可用')
  return '否定/计划/转述三种模态都被判 fail；显式关掉收紧时仍按字面'
})

// D7：真实 SQLite 上的原子提交（正文 / 授权状态 / 游标 / 回执同事务）
function commitFixture() {
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  db.exec(`CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT DEFAULT '', summary TEXT DEFAULT '', content TEXT DEFAULT '', updated_at TEXT)`)
  db.exec(`CREATE TABLE fixture_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, chapter_id INTEGER, content TEXT)`)
  db.exec(`CREATE TABLE fixture_cursor (run_id TEXT PRIMARY KEY, chapters_done INTEGER DEFAULT 0)`)
  db.exec(`CREATE TABLE fixture_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, dedup_key TEXT UNIQUE)`)
  db.exec(`CREATE TABLE fixture_proposals (id INTEGER PRIMARY KEY, kind TEXT, status TEXT DEFAULT 'pending')`)
  db.exec(`INSERT INTO chapters (id, work_id, title, content) VALUES (1, 1, '第一章', '')`)
  db.exec(`INSERT INTO fixture_cursor (run_id, chapters_done) VALUES ('run-1', 0)`)
  db.exec(`INSERT INTO fixture_proposals (id, kind) VALUES (10, 'event'), (11, 'memory'), (12, 'event')`)
  const store = new AutopilotStore(db)
  const counts = () => ({
    versions: db.prepare('SELECT COUNT(*) AS n FROM fixture_versions').get().n,
    receipts: db.prepare('SELECT COUNT(*) AS n FROM ocb_commits').get().n,
    outbox: db.prepare('SELECT COUNT(*) AS n FROM fixture_outbox').get().n,
    applied: db.prepare("SELECT COUNT(*) AS n FROM fixture_proposals WHERE status='applied'").get().n,
    cursor: db.prepare("SELECT chapters_done AS n FROM fixture_cursor WHERE run_id='run-1'").get().n,
  })
  const deps = {
    withTx: (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e } },
    loadReceipt: (key) => store.loadCommitReceipt(key),
    saveReceipt: (receipt) => { store.saveCommitReceipt(receipt); return 1 },
    readChapterHead: (c) => ({ content_sha256: sha256(db.prepare('SELECT content FROM chapters WHERE id=?').get(Number(c.chapter_id))?.content || '') }),
    validateGates: (c) => c.gates?.status === 'pass' && c.gates.text_sha256 === c.text_sha256,
    authorizeProposals: (c) => ({ allowed: c.proposals.slice(), pending_required: 0 }),
    writeChapter: (c) => {
      db.prepare('INSERT INTO fixture_versions (chapter_id, content) VALUES (?, ?)').run(Number(c.chapter_id), c.html)
      db.prepare('UPDATE chapters SET content = ? WHERE id = ?').run(c.html, Number(c.chapter_id))
      db.prepare('INSERT OR IGNORE INTO fixture_outbox (dedup_key) VALUES (?)').run(`ocb-commit:${c.key}`)
      return { version_id: db.prepare('SELECT MAX(id) AS id FROM fixture_versions').get().id, stored_html_sha256: sha256(c.html) }
    },
    applyProposals: (c, allowed) => {
      let applied = 0
      for (const p of allowed) applied += db.prepare("UPDATE fixture_proposals SET status='applied' WHERE id=?").run(Number(p.id)).changes
      return { applied, rejected: 0, selected: allowed.length, guard_failed: [] }
    },
    advanceCursor: (c) => db.prepare("UPDATE fixture_cursor SET chapters_done=chapters_done+1 WHERE run_id=? AND chapters_done=?").run(c.run_id, Number(c.expected_cursor)).changes,
    afterCommit: () => {},
  }
  return { db, store, deps, counts }
}

function commitCommand(overrides = {}) {
  const text = '第一章正文。'
  const html = `<p>${text}</p>`
  return {
    key: 'run-1:chapter:1', run_id: 'run-1', work_id: 1, chapter_id: 1, chapter_number: 1,
    text, text_sha256: sha256(text), stored_html_sha256: sha256(html), html,
    context_id: 'ctx-1', context_sha256: sha256('ctx'), contract_revision: 'v1', consent_hash: 'consent-1',
    expected: { content_sha256: sha256('') },
    expected_cursor: 0,
    draft_id: 0,
    gates: { status: 'pass', text_sha256: sha256(text), required_checks: ['redlines', 'continuity', 'quality', 'context'] },
    proposals: [{ type: 'event', id: 10 }, { type: 'memory', id: 11 }],
    ...overrides,
  }
}

check('D7 原子提交：正文/授权状态/游标/回执同事务；失败全回滚；幂等回放；内容不同则冲突', () => {
  // 1) 成功：四件事一起落地
  {
    const f = commitFixture()
    const out = commitChapterAtomically(commitCommand(), f.deps)
    assertEqual(out.committed, true, '应提交')
    const c = f.counts()
    assertEqual(c.versions, 1, '正文版本写入')
    assertEqual(c.receipts, 1, '回执写入')
    assertEqual(c.outbox, 1, '投影 outbox 同事务入队')
    assertEqual(c.applied, 2, '两条授权提案入账')
    assertEqual(c.cursor, 1, '章节游标推进')
    assertEqual(out.receipt.text_sha256, sha256('第一章正文。'), '回执绑定审核正文哈希')
    // 2) 幂等回放：同 key 同内容不二次写入
    const replay = commitChapterAtomically(commitCommand(), f.deps)
    assertEqual(replay.replayed, true, '同内容应回放')
    assertEqual(f.counts().versions, 1, '回放不得重复写正文')
    assertEqual(f.counts().outbox, 1, '回放不得重复入队')
    // 回执的 detail 必须**持久化**：回放时仍能取回 version_id，否则提交步骤会记成 null。
    assertEqual(replay.receipt.detail.version_id, out.receipt.detail.version_id, '回放必须保留 version_id')
    assert(Number(replay.receipt.detail.version_id) > 0, '回执 detail.version_id 必须可回放且非 0')
    assertEqual(out.receipt.detail.cas, 'checked', '有 expected 指纹时应记 cas=checked')
    // 3) 同 key 不同内容 → 明确冲突
    let conflict = null
    try {
      const changed = commitCommand()
      changed.text = '第一章正文（改过）。'
      changed.text_sha256 = sha256(changed.text)
      changed.gates.text_sha256 = changed.text_sha256
      changed.stored_html_sha256 = sha256(`<p>${changed.text}</p>`)
      changed.html = `<p>${changed.text}</p>`
      commitChapterAtomically(changed, f.deps)
    } catch (e) { conflict = e }
    assert(conflict && conflict.code === 'IDEMPOTENCY_CONFLICT', `应报 IDEMPOTENCY_CONFLICT（实际 ${conflict && conflict.code}）`)
    assertEqual(f.counts().versions, 1, '冲突不得写正文')
  }
  // 4) 回执写入失败 → 正文/状态/游标全部回滚
  {
    const f = commitFixture()
    const save = f.deps.saveReceipt
    f.deps.saveReceipt = () => { throw new Error('INJECTED_RECEIPT_FAILURE') }
    let threw = null
    try { commitChapterAtomically(commitCommand(), f.deps) } catch (e) { threw = e }
    assert(threw && /INJECTED/.test(threw.message), '必须抛出注入的失败')
    f.deps.saveReceipt = save
    const c = f.counts()
    assertEqual(c.versions, 0, '正文必须回滚')
    assertEqual(c.receipts, 0, '回执必须回滚')
    assertEqual(c.outbox, 0, 'outbox 必须回滚')
    assertEqual(c.applied, 0, '状态必须回滚')
    assertEqual(c.cursor, 0, '游标必须回滚')
  }
  // 5) CAS：作者并发改过正文 → 拒绝覆盖
  {
    const f = commitFixture()
    f.db.prepare("UPDATE chapters SET content='<p>作者改过</p>' WHERE id=1").run()
    let threw = null
    try { commitChapterAtomically(commitCommand(), f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'STALE_CONTENT', `应报 STALE_CONTENT（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '不得覆盖作者改动')
  }
  // 6) 未获授权的提案 → 正文也不得先提交
  {
    const f = commitFixture()
    f.deps.authorizeProposals = (c) => ({ allowed: c.proposals.slice(0, 1), pending_required: 0 })
    let threw = null
    try { commitChapterAtomically(commitCommand(), f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'PROPOSALS_PENDING_REVIEW', `应报 PROPOSALS_PENDING_REVIEW（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '状态未授权时正文不得先落地')
  }
  // 7) 提案被护栏拒绝 → 整次回滚
  {
    const f = commitFixture()
    f.deps.applyProposals = () => ({ applied: 0, rejected: 2, selected: 2, guard_failed: [{ proposal_id: 11 }] })
    let threw = null
    try { commitChapterAtomically(commitCommand(), f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'PROPOSAL_GUARD_FAILED', `应报 PROPOSAL_GUARD_FAILED（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '护栏拒绝必须回滚正文')
  }
  // 8) 异步适配器 → 进入事务前就拒绝
  {
    const f = commitFixture()
    let entered = false
    f.deps.writeChapter = async () => { entered = true; return { version_id: 1, stored_html_sha256: 'x' } }
    let threw = null
    try { commitChapterAtomically(commitCommand(), f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'ASYNC_ADAPTER_FORBIDDEN', `应报 ASYNC_ADAPTER_FORBIDDEN（实际 ${threw && threw.code}）`)
    assertEqual(entered, false, '异步适配器不得被执行')
  }
  // 9) 正文哈希与命令不一致 → 拒绝（防止"检查 A、提交 B"）
  {
    const f = commitFixture()
    const bad = commitCommand()
    bad.text = '被替换的正文。'
    let threw = null
    try { commitChapterAtomically(bad, f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'TEXT_HASH_MISMATCH', `应报 TEXT_HASH_MISMATCH（实际 ${threw && threw.code}）`)
  }
  return '成功/回放/冲突/回滚/CAS/未授权/护栏/异步/哈希 9 个场景全部符合'
})

await checkAsync('D8 严格质检判据：服务端模块与前端公共件对同一组输入给同一结论', async () => {
  // 前端公共件是 UMD（无构建步骤），用 vm 在同一上下文里取全局。
  const vm = await import('node:vm')
  const fsMod = await import('node:fs')
  const src = fsMod.readFileSync(new URL('../public/quality-strict.js', import.meta.url), 'utf8')
  const sandbox = { globalThis: {} }
  sandbox.globalThis = sandbox
  vm.runInNewContext(src, sandbox, { timeout: 5000 })
  const Browser = sandbox.NovelQualityStrict
  assert(Browser && typeof Browser.judgeLegacyQualityReport === 'function', '前端公共件未暴露 NovelQualityStrict')
  const checks = ['story_state', 'space']
  const fullCov = { story_state: true, space: true }
  const fixtures = [
    { name: 'pass+issues', report: { verdict: 'pass', issues: ['角色状态矛盾'], coverage: fullCov } },
    { name: 'pass+缺coverage', report: { verdict: 'pass', issues: [] } },
    { name: 'pass+coverage=false', report: { verdict: 'pass', issues: [], coverage: { story_state: true, space: false } } },
    { name: 'issues+空issues', report: { verdict: 'issues', issues: [], coverage: fullCov } },
    { name: 'unknown', report: { verdict: 'unknown', issues: [], coverage: fullCov } },
    { name: '非法结论', report: { verdict: 'ok', issues: [], coverage: fullCov } },
    { name: '正常 pass', report: { verdict: 'pass', issues: [], coverage: fullCov } },
    { name: 'deferred 不算 issues', report: { verdict: 'pass', issues: [], coverage: fullCov, deferred: [{ text: '疑似伏笔', type: 'possible_foreshadowing' }] } },
  ]
  for (const { name, report } of fixtures) {
    const server = StrictReport.judgeLegacyQualityReport(report, { requiredChecks: checks, text: '正文' })
    const browser = Browser.judgeLegacyQualityReport(report, { requiredChecks: checks, text: '正文' })
    assertEqual(browser.status, server.status, `${name}：两侧结论不一致（server=${server.status} browser=${browser.status}）`)
    assertEqual(browser.reason, server.reason, `${name}：两侧原因不一致（server=${server.reason} browser=${browser.reason}）`)
    if (name !== '正常 pass' && name !== 'deferred 不算 issues') {
      assert(server.status !== 'pass', `${name} 不得判 pass（实际 ${server.status}）`)
    }
  }
  // 引文归属：beats.evidence 给成"正文里没有的句子" → unknown
  const quoteMiss = StrictReport.judgeLegacyQualityReport({
    verdict: 'pass', issues: [], coverage: fullCov, beats: [{ id: 'B01', status: 'met', evidence: '并不存在的句子' }],
  }, { requiredChecks: checks, text: '正文里只有这一句。' })
  assertEqual(quoteMiss.reason, 'QUOTE_NOT_FOUND', '引文不在正文里必须 unknown')
  // 旧门禁归一：ok:true 不足以证明通过
  assertEqual(StrictReport.normalizeLegacyGate({ ok: true }).status, 'unknown', 'ok:true 不算 pass')
  assertEqual(StrictReport.normalizeLegacyGate({ status: 'pass', findings: [{ severity: 'critical' }] }).status, 'unknown', 'pass+critical 发现互相矛盾 → unknown')

  // 新协议 `{schema_version,verdict,coverage[],issues[]}` 的服务端校验：导出即被使用，必须有执行证据。
  // （生产的一键成书仍走上面的既有协议；这条保证"新协议实现"本身不是死代码。）
  const { createHash: hashOf } = await import('node:crypto')
  const draft = '岳宸炎已经拿到检测结果。'
  const draftHash = hashOf('sha256').update(draft).digest('hex')
  const ev = { start: 0, end: draft.length, quote: draft, text_hash: draftHash }
  const okOptions = { text: draft, textHash: draftHash, requiredChecks: ['canon', 'occurred:test'] }
  const strictOk = JSON.stringify({ schema_version: 1, verdict: 'pass', issues: [], coverage: [
    { id: 'canon', status: 'pass', evidence: [], reason: '已与指定快照逐项比较。' },
    { id: 'occurred:test', status: 'pass', evidence: [ev], reason: '正文写明已拿到结果。' },
  ] })
  assertEqual(StrictReport.validateModelReport(strictOk, okOptions).status, 'pass', '完整新协议报告应通过')
  assertEqual(StrictReport.validateModelReport('{', okOptions).reason, 'MALFORMED_JSON', '截断 JSON → MALFORMED_JSON')
  assertEqual(StrictReport.validateModelReport(
    JSON.stringify({ schema_version: 1, verdict: 'pass', issues: [], coverage: [] }), okOptions,
  ).reason, 'INCOMPLETE_COVERAGE', '缺覆盖 → INCOMPLETE_COVERAGE')
  // 同一份草稿上"pass 但覆盖里有一项 issues 且有对应 issue" → 自相矛盾，不得当成通过。
  assertEqual(StrictReport.validateModelReport(JSON.stringify({
    schema_version: 1, verdict: 'pass',
    coverage: [
      { id: 'canon', status: 'issues', evidence: [], reason: '与快照冲突。' },
      { id: 'occurred:test', status: 'pass', evidence: [ev], reason: '已发生。' },
    ],
    issues: [{ id: 'i1', rule_id: 'canon', message: '身份矛盾', evidence: [ev] }],
  }), okOptions).reason, 'CONTRADICTORY_VERDICT', 'pass + 失败覆盖 → CONTRADICTORY_VERDICT')
  // P3-01：风格例外码必须与当前问题码**双向相等**（单向包含会让"只声明一个子集"混过去）。
  const styleIssues = [
    { code: 'DIALOGUE_OVERLOAD', severity: 'major', tier: 'style' },
    { code: 'TIC_OVERUSE', severity: 'major', tier: 'style' },
  ]
  assert(StrictReport.styleExceptionCovers({ issues: styleIssues, declaredCodes: ['DIALOGUE_OVERLOAD', 'TIC_OVERUSE'] }) === true, '完整例外码应放行')
  assert(StrictReport.styleExceptionCovers({ issues: styleIssues, declaredCodes: ['DIALOGUE_OVERLOAD'] }) === false, '只声明子集必须拒绝')
  assert(StrictReport.styleExceptionCovers({ issues: styleIssues, declaredCodes: ['DIALOGUE_OVERLOAD', 'TIC_OVERUSE', 'OLD_CODE'] }) === false, '多出旧例外码必须拒绝')
  assert(StrictReport.styleExceptionCovers({ issues: [{ code: 'X', severity: 'major' }], declaredCodes: ['X'] }) === false, '非 style 阻断必须拒绝')
  return `${fixtures.length + 3} 组旧协议输入两侧一致；引文/旧门禁收紧 + 新协议 4 条校验 + 风格例外双向集合 4 条生效`
})

await checkAsync('D9 提交成功但 COMMIT 步骤缺失（提交后崩溃）→ 按回执回填，不判 SKIPPED、不漏章', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  // 章节已有正文 → 会走"按授权跳过"分支；这里模拟"正文是上次运行提交的"。
  deps.getChapterMeta = () => ({
    has_content: true, title: '章1', target_words: 600, blueprint_json: '',
    content_sha256: sha256('<p>上次提交的正文</p>'),
  })
  const run = await makeRun({ db, store, chapters: 1 })
  // 预置回执：代表"提交事务已成功、COMMIT 步骤没来得及写"的崩溃现场。
  store.saveCommitReceipt({
    key: `${run.run_id}:chapter:1`, run_id: run.run_id, chapter_id: 1, digest: sha256('digest'),
    chapter_number: 1, text_sha256: sha256('上次提交的正文'), stored_html_sha256: sha256('<p>上次提交的正文</p>'),
    context_id: 'ctx-1', gate_status: 'pass', required_checks: ['continuity'],
    applied_proposals: ['event:10'], detail: { version_id: 7, cas: 'checked' },
  })
  const engine = new AutopilotEngine({ store, deps })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const after = store.getRun(run.run_id)
  assertEqual(after.status, 'EXPORT_READY', `应正常收尾（实际 ${after.status}）`)
  const commitStep = store.getStep(run.run_id, 1, 'COMMIT')
  assertEqual(commitStep.status, 'DONE', '必须回填 COMMIT 为 DONE（否则成书预览会漏章）')
  assertEqual(commitStep.detail.recovered, true, '必须标记为按回执恢复')
  assertEqual(commitStep.detail.version_id, 7, '回填必须带上回执里的 version_id')
  assertEqual(commitStep.detail.quality_ok, null, '无法还原当时的质检明细时记 null，不伪造成 true')
  assertEqual(state.calls.length, 0, '恢复路径不得发起任何付费调用')
  assert(store.listDecisions(run.run_id).some((d) => d.decision === 'COMMIT_STEP_BACKFILLED'), '必须留恢复决策')

  // P2-03：授权覆盖已有正文时，回执必须仍然优先——否则会重写正文并撞 IDEMPOTENCY_CONFLICT。
  const db2 = freshDb()
  const store2 = new AutopilotStore(db2)
  const fake2 = makeFakeDeps()
  fake2.deps.priceTable = () => store2.getPriceTable()
  fake2.deps.getChapterMeta = () => ({
    has_content: true, title: '章1', target_words: 600, blueprint_json: '',
    content_sha256: sha256('<p>上次提交的正文</p>'),
  })
  const run2 = await makeRun({ db: db2, store: store2, chapters: 1, flags: { overwrite_existing_content: true } })
  store2.saveCommitReceipt({
    key: `${run2.run_id}:chapter:1`, run_id: run2.run_id, chapter_id: 1, digest: sha256('digest-overwrite'),
    chapter_number: 1, text_sha256: sha256('上次提交的正文'), stored_html_sha256: sha256('<p>上次提交的正文</p>'),
    context_id: 'ctx-overwrite', gate_status: 'pass', required_checks: ['continuity'],
    applied_proposals: [], detail: { version_id: 9, cas: 'checked' },
  })
  const engine2 = new AutopilotEngine({ store: store2, deps: fake2.deps })
  engine2.start(run2.run_id)
  await engine2.wait(run2.run_id)
  assertEqual(store2.getRun(run2.run_id).status, 'EXPORT_READY', `覆盖模式也应按回执收尾（实际 ${store2.getRun(run2.run_id).status}）`)
  assertEqual(store2.getStep(run2.run_id, 1, 'COMMIT').detail.recovered, true, '覆盖模式必须回填 COMMIT')
  assertEqual(fake2.state.calls.length, 0, '覆盖模式有回执时不得重新生成（0 次付费调用）')
  assertEqual(fake2.state.committed.length, 0, '覆盖模式有回执时不得再次提交')
  return '回执 → 回填 COMMIT DONE（0 次调用、不漏章）；覆盖模式同样先认回执'
})

await checkAsync('D10 提案步骤已完成但 COMMIT 失败 → 重试时恢复已授权提案，正文与状态仍同事务', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  // 第一次提交抛错（模拟回执写入失败/护栏拒绝），第二次成功。
  let commitCalls = 0
  const realCommit = deps.commitChapter
  deps.commitChapter = (args) => {
    commitCalls += 1
    if (commitCalls === 1) {
      const err = new Error('注入的提交失败')
      err.code = 'INJECTED_COMMIT_FAILURE'
      throw err
    }
    return realCommit(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_commit_events: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '第一次提交失败应 BLOCKED')
  assertEqual(state.committed.length, 0, '失败时正文不得落库')
  const propStep = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(propStep.status, 'DONE', '提案步骤已完成，明细里应有 authorized')
  assert(Array.isArray(propStep.detail.authorized) && propStep.detail.authorized.length >= 1, '授权引用必须落进步骤明细')

  // 作者重试：只恢复状态，不重发提案抽取（步骤 DONE → 从明细恢复引用）。
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', `重试后应完成（实际 ${store.getRun(run.run_id).status}）`)
  assertEqual(state.committed.length, 1, '重试应提交 1 章')
  const secondCommit = state.committed[0]
  assert(secondCommit.proposals.length >= 1,
    `重试提交必须带着已授权提案（实际 ${secondCommit.proposals.length} 条）——否则状态永远留 pending`)
  // 提案抽取只发生过一次（步骤 DONE 不重复付费）。
  assertEqual(store.listUsage(run.run_id).filter((u) => u.stage === 'STATE_PROPOSALS').length, 1, '提案抽取不得重复计费')
  return `首次提交失败 → 重试恢复 ${secondCommit.proposals.length} 条授权提案并随正文提交`
})

await checkAsync('D11 共享提示词不携带作品专有人名；惯性词来自 run.plan.style.tic_words', async () => {
  const promptsOf = async (style) => {
    const db = freshDb()
    const store = new AutopilotStore(db)
    const { deps } = makeFakeDeps()
    deps.priceTable = () => store.getPriceTable()
    const prompts = []
    const base = deps.callModel
    deps.callModel = async (args) => { prompts.push(String(args.prompt || '')); return base(args) }
    const engine = new AutopilotEngine({ store, deps })
    const run = await makeRun({ db, store, chapters: 1, style })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', `应正常完成（实际 ${store.getRun(run.run_id).status}）`)
    return prompts.join('\n')
  }
  const plain = await promptsOf({})
  assert(!plain.includes('岳宸炎把'), '默认提示词不得出现某部作品的人名（P2-07）')
  const custom = await promptsOf({ tic_words: '岳宸炎把,看了一眼' })
  assert(custom.includes('岳宸炎把'), '作品配置的惯性词必须进入提示词')
  return '默认词表无人名；tic_words 配置追加生效'
})

// ── C. 预检 ─────────────────────────────────────────────────────────────
check('C1 预检：空作品把"没有章节/没有配置"列为阻塞，而不是通过', () => {  const db = freshDb()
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

// ── F. 章节计划 / 本章边界 / 越界拦截 / 大纲收窄（T5a + T5b）──────────────
/**
 * 「无 goal 时提示词逐字节不变」的冻结指纹。
 *
 * 这两个 sha256 是 P3.1 收紧**之前**（`git show HEAD:…engine.mjs`）对下面这组固定入参算出的
 * 输出指纹：谁动了无 goal 分支的一个字符，这里就红。旧 plan 与非 OCB 路径走的正是这条分支。
 */
const NO_GOAL_PROMPT_SHA = Object.freeze({
  blueprint: '624d5006576c077279ec64ec016a47e9abb82b58e80c901570b605ed502f6b8f',
  prose: '2c62713f7cdc29441d89725705cc33cd5fdb03c94cdc206b7e0212a42fa6294d',
})
const NO_GOAL_BLUEPRINT_ARGS = Object.freeze({
  contextText: '【作品】测试作品\n【角色】林川',
  chapter: { index: 5, title: '第五章 旧站台', target_words: 2000 },
  run: { mode: 'new' },
  prev: { index: 4, title: '第四章', goal: '压票', beats: ['听轨'], hook: '门开了', tail: '他进去了。' },
  mandatoryBlock: '【必达约束】\n① 不得让主角开口解释设定',
})
const NO_GOAL_PROSE_ARGS = Object.freeze({
  contextText: '【作品】测试作品\n【角色】林川',
  blueprint: { goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900 },
  chapter: { index: 5, title: '第五章 旧站台', target_words: 2000 },
  run: { mode: 'new' },
  style: { narrative_style: '冷峻', tic_words: ['看了一眼'] },
  mandatoryBlock: '【必达约束】\n① 不得让主角开口解释设定',
})

check('F1 本章边界：无 goal 提示词逐字节不变；有 goal 才收紧 beats 并插入边界段', () => {
  // 1) 无 goal：sha256 必须等于收紧前的指纹（蓝图与正文各一条）。
  assertEqual(sha256(buildBlueprintPrompt(NO_GOAL_BLUEPRINT_ARGS)), NO_GOAL_PROMPT_SHA.blueprint, '无 goal 蓝图提示词必须逐字节不变')
  assertEqual(sha256(buildProsePrompt(NO_GOAL_PROSE_ARGS)), NO_GOAL_PROMPT_SHA.prose, '无 goal 正文提示词必须逐字节不变')
  const plain = buildBlueprintPrompt(NO_GOAL_BLUEPRINT_ARGS)
  assert(!plain.includes('【本章边界'), '无 goal 不得出现本章边界段')
  assert(plain.includes('3-6 个必须发生的节拍') && plain.includes('beats 3–6 条'), '无 goal 的 beats 提示仍是 3–6')
  // 2) 有 goal：边界段 + 目标原文 + beats 收紧到 3–4（与 P4 的 BLUEPRINT_BEATS_MAX 同一个数字）。
  const goalArgs = { ...NO_GOAL_BLUEPRINT_ARGS, chapter: { ...NO_GOAL_BLUEPRINT_ARGS.chapter, goal: '在旧站台把车票交出去' } }
  const bp = buildBlueprintPrompt(goalArgs)
  assert(bp !== plain, '有 goal 必须改变提示词')
  assert(bp.includes('【本章边界（必须遵守）】'), '有 goal 缺本章边界段')
  assert(bp.includes('在旧站台把车票交出去'), '边界段必须带本章目标')
  assert(bp.includes('不得提前实现后续章节的目标'), '缺「不得提前实现后续章目标」')
  assert(bp.includes('只用于避免矛盾'), '缺「剧情线摘要只用于避免矛盾」')
  assert(bp.includes('1 个主场景') && bp.includes('1 次转折') && bp.includes('1 个章末钩子'), '缺单章结构约束')
  assert(bp.includes('3-4 个必须发生的节拍') && bp.includes('beats 3–4 条'), '有 goal 时 beats 提示必须收紧为 3–4')
  assertEqual(BLUEPRINT_BEATS_MAX, 4, 'P4 的节拍上限必须是 4（提示词与校验同一个数字）')
  // 3) 正文提示词：同样有边界段，另外必须写明「后续章目标禁止写入」。
  const prose = buildProsePrompt({ ...NO_GOAL_PROSE_ARGS, chapter: { ...NO_GOAL_PROSE_ARGS.chapter, goal: '在旧站台把车票交出去' } })
  assert(prose.includes('【本章边界（必须遵守）】'), '正文缺本章边界段')
  assert(prose.includes('后续章目标禁止写入'), '正文缺「后续章目标禁止写入」')
  return '两条 sha256 冻结基线一致；有 goal 插入边界段并收紧到 3–4'
})

check('F2 validateBlueprintScope：无 goal / beats 超限 / 后续章被提前实现 / 未命中 / 缺字段', () => {
  const plan = {
    chapters: [
      { chapter_id: 11, index: 1, goal: '夜里在修理厂换掉刹车片' },
      { chapter_id: 12, index: 2, goal: '在图书馆找到旧档案与日记' },
      { chapter_id: 13, index: 3, goal: '和房东谈崩，搬去城南' },
      { chapter_id: 14, index: 4, goal: '' },
    ],
  }
  const planned = plan.chapters[0]
  // 1) 无 goal（旧计划）：skipped，判定整段跳过
  const old = validateBlueprintScope({ blueprint: { beats: ['a', 'b'] }, plan: { chapters: [{ chapter_id: 1, index: 1, title: '第一章' }] }, planned: { chapter_id: 1, index: 1 } })
  assertEqual(old.ok, true, '无 goal 必须 ok')
  assertEqual(old.skipped, true, '无 goal 必须 skipped（零额外调用）')
  // 2) beats 超限
  const five = validateBlueprintScope({ blueprint: { goal: '夜里在修理厂换掉刹车片', beats: ['一', '二', '三', '四', '五'], hook: '敲门' }, plan, planned })
  assertEqual(five.ok, false, '5 拍必须被拒')
  assert(five.codes.includes('BEATS_OVER_BUDGET'), `应含 BEATS_OVER_BUDGET（实际 ${five.codes}）`)
  assert(!five.codes.includes('OUT_OF_SCOPE'), '只超节拍时不该报越界')
  // 3) 提前实现后续章目标
  const oor = validateBlueprintScope({
    blueprint: { goal: '夜里在修理厂换掉刹车片', beats: ['在图书馆找到旧档案与日记', '回厂里装回轮胎'], hook: '电话响' },
    plan, planned,
  })
  assertEqual(oor.ok, false, '覆盖后续章目标必须被拒')
  assert(oor.codes.includes('OUT_OF_SCOPE'), `应含 OUT_OF_SCOPE（实际 ${oor.codes}）`)
  assertEqual(oor.hits.length, 1, '应命中 1 章')
  assertEqual(oor.hits[0].index, 2, '命中章号必须是 2')
  assert(Number(oor.hits[0].coverage) >= 0.6, `命中覆盖率 ≥0.6（实际 ${oor.hits[0].coverage}）`)
  assert(String(oor.hits[0].goal).includes('图书馆'), '结果必须附命中目标的片段')
  // 4) 未命中：正常蓝图放行
  const clean = validateBlueprintScope({ blueprint: { goal: '夜里在修理厂换掉刹车片', beats: ['拆下旧片', '发现卡钳裂纹'], hook: '车主没回来' }, plan, planned })
  assertEqual(clean.ok, true, '未命中必须放行')
  assertEqual(clean.skipped, false, '有 goal 时不是 skipped')
  assertEqual(clean.hits.length, 0, '未命中不得有 hits')
  // 5) 缺字段：全空 / plan 为空 / 蓝图没有 beats —— 一律不抛错
  assertEqual(validateBlueprintScope({}).skipped, true, '全空输入按 skipped')
  assertEqual(validateBlueprintScope({ blueprint: {}, plan: null, planned: { index: 1, goal: '夜里在修理厂换掉刹车片' } }).ok, true, 'plan 为空时按章号兜底且不抛错')
  assertEqual(validateBlueprintScope({ blueprint: {}, plan, planned }).ok, true, '蓝图无 beats 视为 0 条')
  // 6) 负样本（C4）：与下一章**共享物件但目标不同**不得被判越界——
  //    两章都出现「车票」很正常，误报会把好章节拦下（P4 是软约束，宁可漏一点）。
  const shared = validateBlueprintScope({
    blueprint: { goal: '夜里在修理厂换掉刹车片', beats: ['找到压在工具箱下的车票', '把车票拍照留底'], hook: '电话响' },
    plan: { chapters: [{ chapter_id: 21, index: 1, goal: '夜里在修理厂换掉刹车片' }, { chapter_id: 22, index: 2, goal: '把车票退回去' }] },
    planned: { chapter_id: 21, index: 1 },
  })
  assertEqual(shared.ok, true, `共享物件（车票）不得被判越界：${JSON.stringify(shared.codes)}`)
  assertEqual(shared.hits.length, 0, '负样本不得有命中章')
  return '五类输入 + 共享物件的负样本：skipped / BEATS_OVER_BUDGET / OUT_OF_SCOPE(章2, ≥0.6) / 放行 / 缺字段不抛错'
})

await checkAsync('F3 引擎级：无 goal 零额外调用；越界只重生 1 次；两次越界落 BLOCKED + failure_code', async () => {
  const GOOD_BP = { goal: '夜里在修理厂换掉刹车片', beats: ['拆下旧片', '发现卡钳裂纹', '车主没回来'], must_include: ['刹车片'], hook: '电话响', target_words: 600 }
  const OOR_BP = { goal: '夜里在修理厂换掉刹车片', beats: ['在图书馆找到旧档案与日记', '回厂里装回轮胎'], must_include: [], hook: '电话响', target_words: 600 }
  const GOALS = ['夜里在修理厂换掉刹车片', '在图书馆找到旧档案与日记']
  const runCase = async ({ planGoals, blueprint, chapters = Math.max(1, (planGoals || []).length) }) => {
    const db = freshDb()
    const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps({ blueprint })
    deps.priceTable = () => store.getPriceTable()
    const prompts = []
    const base = deps.callModel
    deps.callModel = async (args) => { prompts.push({ stage: args.stage, prompt: String(args.prompt || '') }); return base(args) }
    const engine = new AutopilotEngine({ store, deps })
    const run = await makeRun({ db, store, chapters, planGoals })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    return { store, state, prompts, run: store.getRun(run.run_id) }
  }
  // ① 无 goal：每章只 1 次蓝图调用（P4 整段跳过，零额外调用），提示词不含边界段
  const a = await runCase({ planGoals: null, chapters: 2, blueprint: () => GOOD_BP })
  assertEqual(a.state.blueprintCalls, 2, `无 goal 两章应各 1 次蓝图调用（实际 ${a.state.blueprintCalls}）`)
  assert(['EXPORT_READY', 'COMPLETED'].includes(a.run.status), `无 goal 应正常跑完（实际 ${a.run.status}）`)
  const aBp = a.prompts.filter((p) => p.stage === 'BLUEPRINT').map((p) => p.prompt)
  assert(aBp.every((p) => !p.includes('【本章边界')), '无 goal 的蓝图提示词不得含边界段')
  // ② 连续越界：只重生 1 次 → BLOCKED + failure_code
  const b = await runCase({ planGoals: GOALS, blueprint: () => OOR_BP })
  assertEqual(b.state.blueprintCalls, 2, `连续越界应只重生 1 次（共 2 次调用，实际 ${b.state.blueprintCalls}）`)
  assertEqual(b.run.status, 'BLOCKED', `连续越界必须 BLOCKED（实际 ${b.run.status}）`)
  assertEqual(b.run.failure_code, 'BLUEPRINT_OUT_OF_SCOPE', 'failure_code 必须是 BLUEPRINT_OUT_OF_SCOPE')
  const decisions = b.store.listDecisions(b.run.run_id).map((d) => d.decision || d.detail?.decision)
  assert(decisions.includes('BLUEPRINT_SCOPE_RETRY'), `决策账本必须记 BLUEPRINT_SCOPE_RETRY（实际 ${JSON.stringify(decisions)}）`)
  // C1：BLOCKED 的文案必须**可执行**。`run.plan` 在 createRun 时冻结、向导确认后 CONSUMED，
  // 所以"去改章节计划"是假出路；文案必须只给两条真能走的路（重试 / 取消重开向导）。
  const blockedMessage = String(b.run.failure_message || '')
  assert(blockedMessage.includes('重试') && blockedMessage.includes('取消本次运行'),
    `BLOCKED 文案必须给出「重试」与「取消本次运行、重开向导」两条路（实际：${blockedMessage}）`)
  assert(!/修正章节计划后/.test(blockedMessage), 'BLOCKED 文案不得再承诺"修正章节计划后重试"（run.plan 已冻结，没有端点能改）')
  const bRetry = b.prompts.filter((p) => p.stage === 'BLUEPRINT')[1]?.prompt || ''
  assert(bRetry.includes('【越界纠正'), '第二次提示词必须带【越界纠正】块')
  assert(bRetry.includes('第 2 章目标'), '纠正块必须点名后续章号与目标')
  // ③ 第一次越界、第二次合规：放行并落库**纠正后**的蓝图
  const c = await runCase({ planGoals: GOALS, blueprint: (n) => (n === 1 ? OOR_BP : GOOD_BP) })
  assertEqual(c.state.blueprintCalls, 3, `两章 + 1 次重生 = 3 次蓝图调用（实际 ${c.state.blueprintCalls}）`)
  assert(['EXPORT_READY', 'COMPLETED'].includes(c.run.status), `重生后应正常跑完（实际 ${c.run.status}）`)
  const saved = JSON.parse(c.state.blueprints.get(1) || '{}')
  assertEqual(saved.goal, GOOD_BP.goal, '落库的必须是纠正后的蓝图')
  assertEqual((saved.beats || []).length, 3, '落库节拍数应来自纠正后版本')
  const cFirst = c.prompts.filter((p) => p.stage === 'BLUEPRINT')[0]?.prompt || ''
  assert(cFirst.includes('【本章边界（必须遵守）】') && cFirst.includes('beats 3–4 条'), '有 goal 的首次提示词必须含边界段与 3–4')
  return '无 goal 2 次零重生；连续越界 2 次→BLOCKED+BLUEPRINT_OUT_OF_SCOPE；一次越界后 3 次并落库纠正版'
})

check('F4 buildRunPlan 透传章目标；mergeChapterPlan 只补非空字段；allocateChapterPlan 无空洞无重复', () => {
  // 1) 向导的每章情节必须真的进 run.plan（否则 P3.1/P4 全部 skipped）
  const data = normalizeWizardData({
    name: { title: '测试之书' },
    basis: { total_chapters: 4 },
    plot: {
      lines: [{ title: '主线', kind: 'main' }, { title: '支线A', kind: 'sub' }],
      chapters: [
        { index: 1, title: '夜班车', goal: '进入旧站台', must_include: '车票', hook: '门开了', plotline_id: 7 },
        { index: 2, title: '第二班', goal: '听轨' },
        { index: 4, title: '第四班', goal: '出门' },
      ],
    },
  })
  const chapters = [1, 2, 3, 4].map((i) => ({ chapter_id: 100 + i, index: i, title: `第${i}章`, target_words: 800, skip: false }))
  const plan = buildRunPlan({ data, mode: 'new', workId: 1, chapters, channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high', estimate: { version: 'e' } })
  assertEqual(plan.chapters[0].goal, '进入旧站台', 'run.plan 必须带第 1 章的本章目标')
  assertEqual(plan.chapters[0].must_include, '车票', 'run.plan 必须带 must_include')
  assertEqual(plan.chapters[0].hook, '门开了', 'run.plan 必须带 hook')
  assertEqual(plan.chapters[0].plotline_id, 7, 'run.plan 必须带 plotline_id')
  assertEqual(plan.chapters[1].goal, '听轨', '第 2 章目标同样要透传')
  assertEqual(plan.chapters[3].goal, '出门', '第 4 章目标同样要透传')
  // 2) 旧 plan：向导里没有章条 → 字段集合逐字节不变（不多 goal/must_include/hook/plotline_id）
  const oldData = normalizeWizardData({ name: { title: '旧书' }, basis: { total_chapters: 4 } })
  const oldPlan = buildRunPlan({ data: oldData, mode: 'existing', workId: 2, chapters, channel: 'direct', configId: 1, model: 'm', reasoningEffort: '', estimate: { version: 'e' } })
  for (const c of oldPlan.chapters) {
    assertEqual(Object.keys(c).sort().join(','), 'chapter_id,index,skip,skip_reason,target_words,title', `旧 plan 章条字段集合必须不变（实际 ${Object.keys(c).join(',')}）`)
  }
  // 3) mergeChapterPlan：只补非空字段，空串不新增键；输入不被修改
  const merged = mergeChapterPlan({ chapters: [{ chapter_id: 1, index: 1 }], planChapters: [{ index: 1, goal: '   ', must_include: '票', hook: '' }] })
  assertEqual(Object.keys(merged[0]).sort().join(','), 'chapter_id,index,must_include', '空 goal/hook 不得新增键')
  const mergedLong = mergeChapterPlan({ chapters: [{ chapter_id: 1, index: 1 }], planChapters: [{ index: 1, goal: '字'.repeat(400), must_include: '句'.repeat(900), hook: '钩'.repeat(400) }] })
  assertEqual(mergedLong[0].goal.length, 240, 'goal 进 plan 时截到 240 字')
  assertEqual(mergedLong[0].must_include.length, 600, 'must_include 进 plan 时截到 600 字')
  assertEqual(mergedLong[0].hook.length, 200, 'hook 进 plan 时截到 200 字')
  // 4) allocateChapterPlan：240 章 / 12 支线 = 每线 20 章，无空洞、无重复，块 ≤12
  const many = Array.from({ length: 240 }, (_, i) => ({ index: i + 1 }))
  const lines = Array.from({ length: 12 }, (_, i) => ({ title: `支线${i + 1}`, kind: 'sub' }))
  const alloc = allocateChapterPlan({ chapters: many, lines })
  assertEqual(alloc.per_line, 20, '240/12 支线 → 每线 20 章')
  assertEqual(alloc.remainder, 0, '整除时没有余数')
  const indexes = alloc.chapters.map((c) => c.index)
  assertEqual(new Set(indexes).size, 240, '章号必须无重复')
  assertEqual(indexes[0], 1, '第一个章号是 1')
  assertEqual(indexes[indexes.length - 1], 240, '最后一个章号是 240')
  for (let i = 1; i < indexes.length; i += 1) assertEqual(indexes[i], indexes[i - 1] + 1, `章号必须连续（第 ${i} 位）`)
  const byLine = new Map()
  for (const c of alloc.chapters) byLine.set(c.plotline_title, (byLine.get(c.plotline_title) || 0) + 1)
  assertEqual(byLine.size, 12, '12 条支线都要分到章')
  assert([...byLine.values()].every((n) => n === 20), `每条支线 20 章（实际 ${[...byLine.values()].join('/')}）`)
  assertEqual(alloc.blocks.length, Math.ceil(240 / PLAN_BLOCK_SIZE), `块数应为 ceil(240/${PLAN_BLOCK_SIZE})`)
  assert(alloc.blocks.every((b) => b.chapters.length <= PLAN_BLOCK_SIZE), '每块不得超过 12 章')
  assert(alloc.blocks.length <= PLAN_MAX_BLOCKS_PER_REQUEST, '240 章不应超过单次 24 块上限')
  // 5) 有 plotline_id 的章用真值；余数给主线；无支线时按全部线分块
  const keepOwn = allocateChapterPlan({ chapters: [{ index: 1, plotline_id: 9 }], lines: [{ title: '主线', kind: 'main' }] })
  assertEqual(keepOwn.chapters[0].plotline_id, 9, '已有 plotline_id 不得被覆盖')
  const rem = allocateChapterPlan({ chapters: Array.from({ length: 245 }, (_, i) => ({ index: i + 1 })), lines: [...lines, { title: '主线', kind: 'main' }] })
  assertEqual(rem.per_line, 20, '245 章仍按 12 条支线每线 20 章')
  assertEqual(rem.remainder, 5, '余数 5 章')
  const tail = rem.chapters.slice(-5)
  assert(tail.every((c) => c.plotline_title === '主线'), '余数归属主线')
  const noSub = allocateChapterPlan({ chapters: Array.from({ length: 30 }, (_, i) => ({ index: i + 1 })), lines: [{ title: '主线', kind: 'main' }, { title: '另一线', kind: 'main' }] })
  assertEqual(noSub.per_line, 15, '无支线时按全部剧情线分块（30/2=15）')
  return `run.plan 透传 goal/must_include/hook/plotline_id；旧 plan 字段集合不变；240 章 12×20、块 ${alloc.blocks.length}、余数归主线`
})

check('F5 renderPlanScopedOutline：当前线摘要 / 其它线只给标题 / ±1 章 / 其余 N 章 / 无 plan 不崩', () => {
  const volumes = [{ title: '第一卷', summary: '入行' }]
  const plotlines = [
    { id: 1, kind: 'main', title: '主线·修车铺', summary: '主线A的详细摘要' },
    { id: 2, kind: 'side', title: '支线·旧档案', summary: '支线B的详细摘要' },
    { id: 3, kind: 'main', title: '主线·房东', summary: '主线C的详细摘要' },
  ]
  const chapters = [0, 1, 2, 3, 4].map((i) => ({ id: 500 + i, position: i, title: `第${i + 1}节标题`, summary: `旧摘要${i + 1}` }))
  const chapterPlan = {
    currentIndex: 2,
    chapters: [0, 1, 2, 3, 4].map((i) => ({ index: i + 1, goal: `本章目标-${i + 1}`, plotline_id: i === 1 ? 1 : (i === 3 ? 2 : null) })),
  }
  const out = renderPlanScopedOutline({ volumes, plotlines, chapters, chapterPlan, currentPlotlineId: 1 })
  // 1) 当前线给完整摘要，且走的是 renderOutlinePlotline 的无时态分支（同格式）
  assert(out.includes('【主线】主线·修车铺：主线A的详细摘要'), '当前线必须给完整摘要（同旧模板）')
  // 2) 其它线只给标题
  assert(out.includes('【支线】支线·旧档案') && !out.includes('支线B的详细摘要'), '其它支线只给标题')
  assert(out.includes('【主线】主线·房东') && !out.includes('主线C的详细摘要'), '其它主线同样只给标题')
  // 3) ±1 章：只列本章与前后各一章，并带 plan 里的 goal
  assert(out.includes('第2节') && out.includes('第3节') && out.includes('第4节'), '必须列出 ±1 章')
  assert(!out.includes('第1节') && !out.includes('第5节'), '±1 章之外不得出现')
  assert(out.includes('本章目标-3') && out.includes('★'), '本章行必须带 plan goal 与 ★')
  assert(out.includes('【未来章·禁止写入】'), '下一章必须标未来章禁止写入')
  // 4) 卷行保留 + 末尾「其余 N 章」
  assert(out.includes('【卷】第一卷：入行'), '卷行必须保留')
  assert(out.includes('（其余 2 章仅用于避免矛盾'), `末尾必须给出「其余 N 章仅用于避免矛盾」（实际 ${JSON.stringify(out)}）`)
  // 5) 归属未知的兜底：第一条主线给完整摘要，其余仍只给标题（不许整层连摘要都没有）
  const fallback = renderPlanScopedOutline({ volumes, plotlines, chapters, currentIndex: 0 })
  assert(fallback.includes('主线A的详细摘要'), '归属未知时应回落到第一条主线给摘要')
  // 卷行只能出现一次：按**行**统计（`【卷】【卷】` 这种拼接字符串永远不会出现，用它断言等于什么都没测）。
  assertEqual((fallback.match(/【卷】/g) || []).length, 1, '卷行只能出现一次')
  // 6) 占位章（无 goal）回落旧摘要：不出现"只有章号、什么都不剩"的空条目
  const noGoalPlan = { currentIndex: 1, chapters: [{ index: 2, title: '第二章' }] }
  const noGoalOut = renderPlanScopedOutline({ volumes, plotlines, chapters, chapterPlan: noGoalPlan, currentPlotlineId: 1 })
  assert(noGoalOut.includes('旧摘要2'), '没有 goal 的章必须回落到旧摘要（占位章也读得懂）')
  const bareOut = renderPlanScopedOutline({
    volumes, plotlines, chapters: [{ id: 1, position: 0, title: '空章', summary: '' }], currentIndex: 0,
  })
  const bareLine = bareOut.split('\n').find((l) => l.includes('第1节')) || ''
  assert(bareLine.includes('空章'), '占位章行至少要有章名')
  assert(bareLine.replace(/第1节/g, '').replace(/★/g, '').trim().length > 0, `占位章行不得为空条目（实际 ${JSON.stringify(bareLine)}）`)
  return '当前线摘要/其它线标题/±1 章/卷行/其余 N 章/兜底与占位回落齐备'
})

// ── 汇总 ────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
console.log(`\n一键成书 AI 离线验收：通过 ${results.length - failed.length} / 未通过 ${failed.length}（共 ${results.length} 条，零计费）`)
if (failed.length) {
  console.log('未通过：' + failed.map((f) => f.name).join('；'))
  process.exitCode = 1
}
fs.rmSync(TMP_ROOT, { recursive: true, force: true })
