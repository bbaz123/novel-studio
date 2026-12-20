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
const { AutopilotEngine, evaluateChapterQuality, extractJson, resolveTargetWords, stripLeadingChapterTitle, duplicationOverlap, evaluateTemplateTics, buildBlueprintPrompt, buildProsePrompt, buildReviewPrompt, buildProposalPrompt, buildRepairPrompt, styleOnlyBlocking, parseProposalOutput, normalizeContinuityGate, stateProposalEventCap, validateBlueprintScope, BLUEPRINT_BEATS_MAX, STATE_PROPOSAL_MAX_EVENTS, STATE_PROPOSAL_MAX_EVENTS_CAP, STATE_PROPOSAL_MAX_MEMORY_CHARS, STATE_PROPOSAL_MAX_SUMMARY_CHARS, STATE_PROPOSAL_MAX_NOTE_CHARS, ADVISORY_FIXABLE_CODES, classifyGateIssues, REPAIR_TEXT_MAX_CHARS } = await import('../ai/one-click-book/autopilot/engine.mjs')
const { dshRepairFingerprint, buildDshProseRepairPrompt, buildGenreBoundaryRepairInstruction } = await import('../ai/one-click-book/autopilot/runtime-fix.mjs')
const { renderPlanScopedOutline } = await import('../ai/context/assembler.mjs')
const { runPreflight } = await import('../ai/one-click-book/autopilot/preflight.mjs')
// PDF 导出的等待上限与快速失败路径（不依赖本机 Edge 真的能渲染）。
const { pdfRenderTimeoutMs, renderPdf, buildPrintHtml } = await import('../ai/one-click-book/export/pdf.mjs')
// anti-drift：必达条目 / 原子提交 / 严格判据 / 契约发生性。全部是纯函数，这里按真实调用契约测。
const { buildMandatoryItems, buildMandatoryBlock, verifyMandatoryDelivery, preflightMandatory } = await import('../ai/context/mandatory.mjs')
const { commitChapterAtomically, commitDigest } = await import('../ai/one-click-book/autopilot/commit.mjs')
const StrictReport = await import('../ai/quality/strict-report.mjs')
const { checkContract, occurrenceOf, normalizeContract } = await import('../ai/story-state/contract.mjs')
const { provisionNewWork, applyCandidates, writeWizardGenre } = await import('../ai/one-click-book/autopilot/provision.mjs')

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
/** 临时 schema：默认带 G1 追加的题材列；genreColumns=false 用于验证旧 schema 兼容。 */
function createProvisionSchema(db, { genreColumns = true } = {}) {
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT DEFAULT '', author_note TEXT DEFAULT '', default_chapter_words INTEGER DEFAULT 2000, total_chapters INTEGER DEFAULT 0, story_structure TEXT DEFAULT '', narrative_pov TEXT DEFAULT '', style_positive TEXT DEFAULT '', ov_uri TEXT DEFAULT '', created_at TEXT, updated_at TEXT${genreColumns ? ", genre TEXT NOT NULL DEFAULT '', genre_source TEXT NOT NULL DEFAULT '', world_mode TEXT NOT NULL DEFAULT '', tone_json TEXT NOT NULL DEFAULT '{}'" : ''})`)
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
}

check('A13 新建作品走正式表（作品/卷/章/设定/角色/剧情线/契约/红线）', () => {
  const db = freshDb()
  createProvisionSchema(db)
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
  // 题材落库（契约 §8）：向导 genre → works.genre + genre_source='wizard'；world_mode/tone_json 由 G1 推断。
  const genreRow = db.prepare('SELECT genre, genre_source, world_mode, tone_json FROM works WHERE id = ?').get(out.work_id)
  assertEqual(genreRow.genre, '悬疑', '向导题材写入 works.genre')
  assertEqual(genreRow.genre_source, 'wizard', 'genre_source=wizard')
  assertEqual(genreRow.world_mode, '', 'world_mode 留空由 G1 推断')
  assertEqual(genreRow.tone_json, '{}', 'tone_json 留空由 G1 推断')
  // 候选确认后才写入
  const applied = applyCandidates({ db, workId: out.work_id, kind: 'world', candidates: [{ title: '灯塔', content: '海岸' }] })
  assertEqual(applied.created, 1, '候选写入')
  return `work#${out.work_id}：3 章 / 2 角色 / 1 契约 / 1 红线 / genre=悬疑(wizard)`
})

check('A13b 旧 schema（无题材列）建作品不报错，writeWizardGenre 安全跳过', () => {
  const db = freshDb()
  createProvisionSchema(db, { genreColumns: false })
  const data = normalizeWizardData({
    name: { title: '旧库之书', genre: '悬疑' },
    basis: { total_chapters: 1, volumes: 1, words_min: 800, words_max: 1000 },
  })
  const out = provisionNewWork({ db, data })
  assert(out.work_id > 0, '旧 schema 仍能建作品')
  assertEqual(writeWizardGenre(db, out.work_id, '悬疑'), 0, 'works 无 genre 列时返回 0 且不抛错')
  return `旧 schema work#${out.work_id} 正常落库；题材回写跳过`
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

await checkAsync('B10b 模型调用失败重试：从失败章继续，已提交章节不重跑', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ failProseAt: 2 })
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 2 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const blocked = store.getRun(run.run_id)
  assertEqual(blocked.status, 'BLOCKED', `第一次必须 BLOCKED（实际 ${blocked.status}）`)
  assertEqual(blocked.failure_code, 'MODEL_CALL_FAILED', '失败码必须 MODEL_CALL_FAILED')
  assertEqual(state.committed.length, 1, '第 1 章已提交')
  const callsCh1Before = state.calls.filter((c) => c.chapterId === 1).length
  assert(callsCh1Before > 0, '第 1 章已有模型调用')
  // 清掉故障注入 → 模拟服务端 retry：BLOCKED → RUNNING，再启动引擎
  state.failProseAt = 0
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const done = store.getRun(run.run_id)
  assertEqual(done.status, 'EXPORT_READY', `重试后必须完成（实际 ${done.status}：${done.failure_code || ''}）`)
  assertEqual(state.calls.filter((c) => c.chapterId === 1).length, callsCh1Before, '第 1 章不得重跑模型调用')
  assertEqual(state.committed.length, 2, '两章最终都已提交')
  const starts = store.listEvents(run.run_id).filter((e) => e.type === 'run_started').map((e) => e.payload && e.payload.message)
  assertEqual(starts.length, 2, '两次启动事件')
  assert(String(starts[1] || '').includes('已完成 1 章不重跑'), `第二次启动消息必须说明断点（实际 ${starts[1]}）`)
  return '第 1 章不重跑，重试从第 2 章继续'
})

await checkAsync('B10c listRecentEvents 返回最新 N 条（升序）：续传游标不能拿最早的 200 条', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const run = await makeRun({ db, store, chapters: 1 })
  for (let i = 0; i < 260; i += 1) {
    store.appendEvent(run.run_id, { type: 'delta', status: 'RUNNING', stage: 'PROSE_GENERATION', payload: { i } })
  }
  const recent = store.listRecentEvents(run.run_id, 50)
  assertEqual(recent.length, 50, '必须只返回最新 50 条')
  assertEqual(recent[0].seq, 211, '第一条必须是第 211 条事件（260-50+1）')
  assertEqual(recent[49].seq, 260, '最后一条必须是最新事件 260')
  assert(recent.every((e, i) => i === 0 || e.seq > recent[i - 1].seq), '必须按 seq 升序返回')
  const early = store.listEvents(run.run_id, { sinceSeq: 0, limit: 5 })
  assertEqual(early[0].seq, 1, 'listEvents 仍按旧口径从最早开始（SSE flush 依赖它）')
  return '最新 50 条 = 211..260，listEvents 旧语义不变'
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
    '{"proposals":[],"note":"x"}',                 // 未声明字段且缺 events/memory（换协议）
    '{"events":[],"note":"x"}',                    // 缺 memory：顶层多出字段仍算协议漂移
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
  // 超过本章额度（600 字 → 10 条）：不静默裁剪成 10 条，而是停下（多出来的状态不能无声消失）。
  {
    const db9 = freshDb()
    const store9 = new AutopilotStore(db9)
    const fake9 = makeFakeDeps()
    fake9.deps.priceTable = () => store9.getPriceTable()
    const base9 = fake9.deps.callModel
    fake9.deps.callModel = async (args) => (String(args.prompt || '').includes('状态记录员')
      ? { text: JSON.stringify({ events: Array.from({ length: 11 }, (_, i) => ({ kind: 'event', summary: `事实${i}` })), memory: '' }), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      : base9(args))
    const engine9 = new AutopilotEngine({ store: store9, deps: fake9.deps })
    const run9 = await makeRun({ db: db9, store: store9, chapters: 1 })
    engine9.start(run9.run_id)
    await engine9.wait(run9.run_id)
    assertEqual(store9.getRun(run9.run_id).failure_code, 'STATE_PROPOSAL_TOO_LARGE',
      `11 条事件必须停下（实际 ${store9.getRun(run9.run_id).failure_code}）`)
    assertEqual(fake9.state.committed.length, 0, '超上限时不得提交正文')
  }
  // 2026-12-13 实测回归：约 1000 字的章节抽出 9 条真实状态，被固定上限 8 挡住整本书。
  // 按篇幅缩放后（600 字 → 10 条额度）9 条必须正常提交，且不许被裁剪。
  {
    const dbA = freshDb()
    const storeA = new AutopilotStore(dbA)
    const fakeA = makeFakeDeps()
    fakeA.deps.priceTable = () => storeA.getPriceTable()
    const baseA = fakeA.deps.callModel
    fakeA.deps.callModel = async (args) => (String(args.prompt || '').includes('状态记录员')
      ? { text: JSON.stringify({ events: Array.from({ length: 9 }, (_, i) => ({ kind: 'event', summary: `事实${i}` })), memory: '' }), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      : baseA(args))
    const engineA = new AutopilotEngine({ store: storeA, deps: fakeA.deps })
    const runA = await makeRun({ db: dbA, store: storeA, chapters: 1 })
    engineA.start(runA.run_id)
    await engineA.wait(runA.run_id)
    const doneA = storeA.getRun(runA.run_id)
    assertEqual(doneA.status, 'EXPORT_READY', `9 条提案不应再阻塞（实际 ${doneA.status}:${doneA.failure_code || ''}）`)
    assertEqual(fakeA.state.committed.length, 1, '9 条提案必须随正文提交')
    assertEqual(storeA.getStep(runA.run_id, 1, 'STATE_PROPOSALS').detail.proposals, 9, '9 条提案不许被裁剪')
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

// ── E. 2026-12-13 实测回归：提案额度按篇幅缩放 / PDF 打印不再卡满超时 ─────────
check('E1 状态提案额度按本章字数缩放，提示词与校验共用同一个数字', () => {
  assertEqual(stateProposalEventCap(600), 10, '600 字 → 10 条额度')
  assertEqual(stateProposalEventCap(1000), 10, '1000 字 → 10 条额度')
  assertEqual(stateProposalEventCap(1500), 12, '1500 字 → 12 条额度')
  assertEqual(stateProposalEventCap(2000), 14, '2000 字 → 14 条额度')
  assertEqual(stateProposalEventCap(3500), 20, '3500 字 → 20 条额度（封顶）')
  assertEqual(stateProposalEventCap(9000), 20, '再长也封顶 20：额度只按篇幅放宽，不是无上限')
  assertEqual(stateProposalEventCap(undefined), 10, '缺省按最小额度')
  const wants = { events: true, memory: true }
  const p600 = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants })
  assert(p600.includes('事件 0–10 条'), '提示词必须写与校验一致的额度（600 字 → 10）')
  const p2000 = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 2000 }, wants })
  assert(p2000.includes('事件 0–14 条'), '提示词必须写与校验一致的额度（2000 字 → 14）')
  const pExplicit = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants, maxEvents: 14 })
  assert(pExplicit.includes('事件 0–14 条'), '显式 maxEvents 必须压过按字数推算的值')
  // 越限仍然停下（不裁剪），detail 记录本次实际额度与条数
  let tooLarge = null
  try {
    parseProposalOutput(JSON.stringify({ events: Array.from({ length: 11 }, (_, i) => ({ kind: 'event', summary: `事实${i}` })), memory: '' }), { maxEvents: 10 })
  } catch (e) { tooLarge = e }
  assert(tooLarge && tooLarge.code === 'STATE_PROPOSAL_TOO_LARGE', '11 条超过 10 条额度必须停下')
  assertEqual(tooLarge.detail.max, 10, 'detail.max 必须是本次额度')
  assertEqual(tooLarge.detail.count, 11, 'detail.count 必须是实际条数')
  const nine = parseProposalOutput(JSON.stringify({ events: Array.from({ length: 9 }, (_, i) => ({ kind: 'event', summary: `事实${i}` })), memory: '' }), { maxEvents: stateProposalEventCap(1000) })
  assertEqual(nine.events.length, 9, '9 条在 1000 字额度内不许被裁剪')
  return '额度 600/1000/1500/2000/3500/9000 → 10/10/12/14/20/20；越限仍停下'
})

check('E2 PDF 打印失败时快速返回（不再卡满 120 秒），且不留空文件', () => {
  assertEqual(pdfRenderTimeoutMs({}), 45000, '默认 45 秒')
  assertEqual(pdfRenderTimeoutMs({ NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '8000' }), 8000, '环境变量可配置')
  assertEqual(pdfRenderTimeoutMs({ NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '100' }), 5000, '低于 5 秒钳到 5 秒')
  assertEqual(pdfRenderTimeoutMs({ NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: '999999' }), 300000, '高于 5 分钟钳到 5 分钟')
  assertEqual(pdfRenderTimeoutMs({ NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS: 'abc' }), 45000, '非法值回落默认，不放大成无上限')
  const dir = path.join(TMP_ROOT, 'pdf-fastfail')
  fs.mkdirSync(dir, { recursive: true })
  const prevEdge = process.env.NOVELSTUDIO_EDGE_PATH
  const prevTimeout = process.env.NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS
  // 冒充 Edge 的进程必须"能启动、立刻退出、不产出文件"：node 把 --headless 当非法参数后立即退出，
  // 正好复现"浏览器起不来"的形态，用来验证提前退出路径不再干等超时。
  process.env.NOVELSTUDIO_EDGE_PATH = process.execPath
  process.env.NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS = '10000'
  const startedAt = Date.now()
  const profileBefore = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('ocb-edge-profile-')))
  let error = null
  try {
    renderPdf({ html: buildPrintHtml({ title: 't', chapters: [{ title: '一章', text: '正文' }] }), workDir: dir, title: 't' })
  } catch (e) { error = e }
  const elapsed = Date.now() - startedAt
  if (prevEdge === undefined) delete process.env.NOVELSTUDIO_EDGE_PATH
  else process.env.NOVELSTUDIO_EDGE_PATH = prevEdge
  if (prevTimeout === undefined) delete process.env.NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS
  else process.env.NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS = prevTimeout
  assert(error, '没有产出 PDF 时必须抛错，不能静默成功')
  assertEqual(error.code, 'PDF_RENDER_FAILED', `错误码（实际 ${error.code}：${error.message}）`)
  assert(elapsed < 10000, `必须在超时前依据进程退出判定失败（实际 ${elapsed}ms）`)
  assertEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.pdf')).length, 0, '不得留下空 PDF')
  // CR-25：失败路径的清理必须覆盖 writeFileSync 之后的全部步骤（整书 HTML 与 Edge profile 都不能残留）
  assertEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.html')).length, 0,
    `失败后不得残留整书 HTML（实际残留：${fs.readdirSync(dir).filter((f) => f.endsWith('.html')).join('、')}）`)
  const leakedProfiles = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('ocb-edge-profile-') && !profileBefore.has(f))
  assertEqual(leakedProfiles.length, 0, `失败后不得残留 Edge profile 目录（泄漏：${leakedProfiles.join('、')}）`)
  // NR-32：假 Edge 真正创建 --user-data-dir 目录后再失败，验证 finally 清理（旧测试的假 Edge 从不建目录，断言偏弱）
  {
    const dir2 = path.join(TMP_ROOT, 'pdf-profile-cleanup')
    fs.mkdirSync(dir2, { recursive: true })
    const created = []
    const before2 = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('ocb-edge-profile-')))
    // 用本地假 Edge 路径（真实存在的文件）通过 findEdge 校验；spawn 注入的假进程只负责建 profile 目录。
    const fakeEdgeFile = path.join(TMP_ROOT, 'fake-edge-exists.txt')
    fs.writeFileSync(fakeEdgeFile, 'fake edge')
    const prevEdge2 = process.env.NOVELSTUDIO_EDGE_PATH
    process.env.NOVELSTUDIO_EDGE_PATH = fakeEdgeFile
    let error2 = null
    try {
      renderPdf({
        html: buildPrintHtml({ title: 't2', chapters: [{ title: '一章', text: '正文' }] }), workDir: dir2, title: 't2',
        spawn: (edge, args) => {
          const arg = (args || []).find((a) => String(a).startsWith('--user-data-dir='))
          if (arg) { const p = String(arg).slice('--user-data-dir='.length); fs.mkdirSync(p, { recursive: true }); created.push(p) }
          return { status: 3, sig: null, error: null }
        },
      })
    } catch (e) { error2 = e }
    if (prevEdge2 === undefined) delete process.env.NOVELSTUDIO_EDGE_PATH
    else process.env.NOVELSTUDIO_EDGE_PATH = prevEdge2
    assert(error2 && error2.code === 'PDF_RENDER_FAILED', `假 Edge 建 profile 后失败也必须抛 PDF_RENDER_FAILED（实际 ${error2 && error2.code}）`)
    assertEqual(created.length, 1, '假 Edge 实际创建了 --user-data-dir 目录（否则断言偏弱）')
    assert(created[0] && !fs.existsSync(created[0]), '失败后必须删除 Edge profile 目录')
    const leaked2 = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('ocb-edge-profile-') && !before2.has(f))
    assertEqual(leaked2.length, 0, `不得残留任何 ocb-edge-profile-* 目录（泄漏：${leaked2.join('、')}）`)
  }
  return `假 Edge 提前退出：${error.code}，${elapsed}ms，无空文件/HTML/profile 残留；假 Edge 建 profile 后失败也被清理`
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

check('C1b 预检每项都带跳转目标，且目标是主界面设置位置（不是已有作品向导里不存在的步骤名）', () => {
  const db = freshDb()
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT DEFAULT '', default_chapter_words INTEGER DEFAULT 2000, total_chapters INTEGER DEFAULT 0, story_structure TEXT DEFAULT '', narrative_pov TEXT DEFAULT '', style_positive TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, summary TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.exec(`CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, volume_id INTEGER, plotline_id INTEGER, parent_id INTEGER, title TEXT, summary TEXT DEFAULT '', content TEXT DEFAULT '', author_note TEXT DEFAULT '', blueprint_json TEXT DEFAULT '', target_words INTEGER DEFAULT 0, context_character_ids TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.prepare("INSERT INTO works (title, total_chapters) VALUES ('跳转测试', 5)").run()
  const pre = runPreflight({ db, workId: 1, resolveRoute: () => ({ ok: true, route: { source: 'test' }, config: { id: 1, name: 't', model: 'm' } }), channel: 'direct' })
  const missing = pre.items.filter((i) => !i.jump).map((i) => i.id)
  assertEqual(missing.length, 0, `每项都必须有 jump（缺：${missing.join('、')}）`)
  const valid = new Set(['works', 'work-info', 'outline', 'detail', 'terms', 'characters', 'memory', 'st', 'story-state', 'temporal-settings', 'ai', 'writing', 'style'])
  const bad = pre.items.filter((i) => !valid.has(i.jump)).map((i) => `${i.id}:${i.jump}`)
  assertEqual(bad.length, 0, `jump 必须是主界面设置位置（不认识：${bad.join('、')}）`)
  return `${pre.items.length} 项都有主界面跳转目标`
})

// ── C1c（NR-12）：归档角色不计入预检与工作台的角色数 ─────────────────────
check('C1c NR-12 预检/工作台计数只统计活跃角色（归档角色不进入活跃实体系数）', () => {
  const db = freshDb()
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT DEFAULT '', default_chapter_words INTEGER DEFAULT 2000, total_chapters INTEGER DEFAULT 0, story_structure TEXT DEFAULT '', narrative_pov TEXT DEFAULT '', style_positive TEXT DEFAULT '', created_at TEXT, updated_at TEXT)`)
  db.exec(`CREATE TABLE volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, summary TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.exec(`CREATE TABLE chapters (id INTEGER PRIMARY KEY, work_id INTEGER, volume_id INTEGER, plotline_id INTEGER, parent_id INTEGER, title TEXT, summary TEXT DEFAULT '', content TEXT DEFAULT '', author_note TEXT DEFAULT '', blueprint_json TEXT DEFAULT '', target_words INTEGER DEFAULT 0, context_character_ids TEXT DEFAULT '', position INTEGER DEFAULT 0)`)
  db.exec(`CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER, name TEXT, archived INTEGER DEFAULT 0)`)
  db.prepare("INSERT INTO works (title, total_chapters) VALUES ('计数测试', 5)").run()
  db.prepare("INSERT INTO characters (work_id, name, archived) VALUES (1, '活跃甲', 0), (1, '归档乙', 1), (1, '归档丙', 1)").run()
  const pre = runPreflight({ db, workId: 1, resolveRoute: () => ({ ok: false, reason: 'NO_ROUTE' }), channel: 'direct' })
  const item = pre.items.find((i) => i.id === 'settings.characters')
  assert(item && item.evidence && item.evidence.characters === 1, `预检角色数应为 1（实际 ${item && item.evidence && item.evidence.characters}）`)
  return `预检角色数=${item.evidence.characters}（忽略 2 个归档角色）`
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

// ── G. 2026-12-17 状态提案额度与超限自动纠正（T2）──────────────────────────
/**
 * 无对白/无惯性词/无模板收束的填充正文：按非空白字符数精确凑到 chars 字。
 * 事故章（目标 2000 / 正文 5112）与额度回归用它，避免因为正文尾巴命中
 * TIC_TAIL_TEMPLATE 或对话占比而让质检先把章节拦掉，测不到提案额度。
 */
function gFillerProse(chars) {
  const unit = '林川沿着旧站台的台阶往下走，灯光落在铁轨边缘，他把车票收进口袋里。'
  const tail = '林川把登记簿按原样合上，退回到灯下。'
  const headLen = Math.max(0, chars - tail.length)
  let head = ''
  while (head.length < headLen) head += unit
  head = head.slice(0, headLen)
  const body = head + tail
  const pars = []
  for (let i = 0; i < body.length; i += 280) pars.push(body.slice(i, i + 280))
  return pars.join('\n\n')
}

function gEvents(n, prefix = '事实') {
  return Array.from({ length: n }, (_, i) => ({ kind: 'event', summary: `${prefix}${i + 1}`, note: '正文佐证' }))
}

/**
 * T2 引擎级夹具：全部 fake（零计费）。按提示词把「抽取 / 纠正 / 其它阶段」分流：
 *   · 纠正提示词（buildDshProposalCorrectionPrompt，含「本轮纠正任务编号」）→ correctionHandler；
 *   · 抽取提示词（含「状态记录员」）→ extraction；
 *   · 其它（蓝图/正文/修复/复审）→ 既有 makeFakeDeps 的 callModel。
 * DSH 通道仅在传 dshHandler 时挂上（默认没有 callDshRepair，等价于"DSH 不可用"）。
 */
async function t2Setup({
  extraction,
  correctionHandler = null,
  dshHandler = null,
  flags = {},
  targetWords = null,
  prose = SAFE_PROSE,
  chapters = 1,
  apiCallLimit = 100,
  budgetMicros = 2_000_000,
  proposeEvents = null,
  proposeMemory = null,
  omit = [],
  beforeStart = null,
} = {}) {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ prose: () => prose })
  deps.priceTable = () => store.getPriceTable()
  if (targetWords !== null) {
    const baseMeta = deps.getChapterMeta
    deps.getChapterMeta = (args) => ({ ...baseMeta(args), target_words: targetWords })
  }
  const seen = {
    prompts: [], modelCalls: [], dshCalls: [], correctionCalls: [],
    proposeEventsArgs: [], proposeMemoryArgs: [], correctionPrompts: 0,
  }
  const origProposeEvents = deps.proposeEvents
  deps.proposeEvents = (args) => {
    seen.proposeEventsArgs.push(args)
    return typeof proposeEvents === 'function' ? proposeEvents(args, seen) : origProposeEvents(args)
  }
  const origProposeMemory = deps.proposeMemory
  deps.proposeMemory = (args) => {
    seen.proposeMemoryArgs.push(args)
    return typeof proposeMemory === 'function' ? proposeMemory(args, seen) : origProposeMemory(args)
  }
  for (const key of omit) delete deps[key]
  const baseCallModel = deps.callModel
  const wrapResponse = (raw) => {
    if (raw && typeof raw === 'object') return raw
    return { text: String(raw ?? ''), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  }
  deps.callModel = async (args) => {
    const prompt = String(args.prompt || '')
    seen.prompts.push({ stage: args.stage, prompt, system: String(args.system || ''), retryIndex: args.meta?.retry_index ?? 0 })
    if (prompt.includes('本轮纠正任务编号')) {
      seen.correctionPrompts += 1
      seen.correctionCalls.push(args)
      seen.modelCalls.push(args)
      if (typeof correctionHandler !== 'function') throw new Error('测试未注入 correctionHandler')
      return wrapResponse(await correctionHandler(args, seen))
    }
    if (prompt.includes('状态记录员')) {
      seen.modelCalls.push(args)
      const raw = typeof extraction === 'function' ? await extraction(args, seen) : extraction
      return wrapResponse(raw)
    }
    return baseCallModel(args)
  }
  if (typeof dshHandler === 'function') {
    deps.callDshRepair = async (args) => {
      seen.dshCalls.push(args)
      return dshHandler(args, seen)
    }
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters, flags, apiCallLimit, budgetMicros })
  if (typeof beforeStart === 'function') await beforeStart(store, run)
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  return { db, store, state, deps, seen, run, final: store.getRun(run.run_id) }
}

check('G1 状态提案限额常量、提示词限额行与 summary/note/memory 解析超长（不裁剪）', () => {
  assertEqual(STATE_PROPOSAL_MAX_EVENTS, 10, '最小额度 10')
  assertEqual(STATE_PROPOSAL_MAX_EVENTS_CAP, 20, '封顶 20')
  assertEqual(STATE_PROPOSAL_MAX_MEMORY_CHARS, 4000, 'memory 上限 4000')
  assertEqual(STATE_PROPOSAL_MAX_SUMMARY_CHARS, 500, 'summary 上限 500')
  assertEqual(STATE_PROPOSAL_MAX_NOTE_CHARS, 300, 'note 上限 300')
  assertEqual(stateProposalEventCap(Math.max(2000, 5112)), 20, '事故章：目标 2000 / 正文 5112 → 额度 20')
  const prompt = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants: { events: true, memory: true } })
  assert(prompt.includes('事件 0–10 条'), '额度行保留')
  assert(prompt.includes('memory 不超过 4000 字；每条 event 的 summary 不超过 500 字、note 不超过 300 字。'),
    `提示词必须写清 memory/summary/note 限额（实际：${prompt.split('\n').find((l) => l.includes('不超过')) || '缺'}）`)
  const p20 = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 2000 }, wants: { events: true, memory: true }, maxEvents: 20 })
  assert(p20.includes('事件 0–20 条'), '显式 maxEvents=20 进提示词')
  let sumErr = null
  try {
    parseProposalOutput(JSON.stringify({ events: [{ kind: 'event', summary: '长'.repeat(501) }], memory: '' }), { maxEvents: 10 })
  } catch (e) { sumErr = e }
  assert(sumErr && sumErr.code === 'STATE_PROPOSAL_TOO_LARGE', `summary > 500 必须抛 STATE_PROPOSAL_TOO_LARGE（实际 ${sumErr && sumErr.code}）`)
  assertEqual(sumErr.detail.reason, 'SUMMARY_TOO_LONG', 'summary reason')
  assertEqual(sumErr.detail.index, 0, 'summary index')
  assertEqual(sumErr.detail.chars, 501, 'summary chars')
  assertEqual(sumErr.detail.max, 500, 'summary max')
  assert(String(sumErr.message).includes('超过上限 500') && String(sumErr.message).includes('不做静默裁剪'), 'summary 超长说明不裁剪')
  let noteErr = null
  try {
    parseProposalOutput(JSON.stringify({ events: [{ kind: 'event', summary: '短', note: '注'.repeat(301) }], memory: '' }), { maxEvents: 10 })
  } catch (e) { noteErr = e }
  assert(noteErr && noteErr.code === 'STATE_PROPOSAL_TOO_LARGE', 'note > 300 必须抛 STATE_PROPOSAL_TOO_LARGE')
  assertEqual(noteErr.detail.reason, 'NOTE_TOO_LONG', 'note reason')
  assertEqual(noteErr.detail.chars, 301, 'note chars')
  assertEqual(noteErr.detail.max, 300, 'note max')
  const exact = parseProposalOutput(JSON.stringify({ events: [{ kind: 'event', summary: '长'.repeat(500), note: '注'.repeat(300) }], memory: '' }), { maxEvents: 10 })
  assertEqual(exact.events[0].summary.length, 500, '500 字 summary 原样保留')
  assertEqual(exact.events[0].note.length, 300, '300 字 note 原样保留')
  let memErr = null
  try {
    parseProposalOutput(JSON.stringify({ events: [], memory: '记'.repeat(11) }), { maxEvents: 10, maxMemoryChars: 10 })
  } catch (e) { memErr = e }
  assert(memErr && memErr.code === 'STATE_PROPOSAL_TOO_LARGE', 'memory 超限抛 STATE_PROPOSAL_TOO_LARGE')
  assertEqual(memErr.detail.reason, 'MEMORY_TOO_LONG', 'memory reason')
  assertEqual(memErr.detail.max, 10, 'memory max 来自 maxMemoryChars 参数')
  assertEqual(memErr.detail.chars, 11, 'memory chars')
  return '常量/提示词限额行/解析超长齐备；恰好 500/300 不误伤'
})

await checkAsync('G2 事故章回归：目标 2000 / 正文 5112 → 额度 20，15 条事件直接通过（0 纠正调用）', async () => {
  const extraction = JSON.stringify({ events: gEvents(15), memory: '事故章的增量记忆' })
  // T3 起超长建议项（OVERSHOOTS_TARGET minor）会自动触发一次建议修复；G2 只回归提案额度，
  // 这里关掉修复预算（max_repairs_per_chapter=0）把建议修复隔离开，调用数仍只有 蓝图+正文+提案。
  const r = await t2Setup({ extraction, targetWords: 2000, prose: gFillerProse(5112), flags: { max_repairs_per_chapter: 0 } })
  assertEqual(r.final.status, 'EXPORT_READY', `应正常完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文照常提交')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'DONE', '提案步骤 DONE')
  assertEqual(step.detail.max_events, 20, '额度 = stateProposalEventCap(5112) = 20')
  assertEqual(step.detail.proposals, 16, '15 条事件 + 1 条 memory 全部落库')
  assertEqual(step.detail.events_count, 15, 'events_count')
  assertEqual(step.detail.corrections, 0, '未纠正')
  assertEqual(step.detail.before_events, 15, 'before_events')
  assertEqual(step.detail.after_events, 15, 'after_events')
  assertEqual(step.detail.calls, 1, '本步 1 次调用')
  assertEqual(step.detail.proposal_correction_used, false, '未使用纠正')
  assertEqual(step.detail.proposal_correction_calls, 0, '0 次纠正调用')
  assertEqual(step.detail.dsh_repair_attempts, 0, '0 次 DSH')
  assertEqual(r.store.countCalls(r.run.run_id), 3, '调用数 = 蓝图 + 正文 + 提案（无额外纠正）')
  const ext = r.seen.prompts.find((p) => p.stage === 'STATE_PROPOSALS' && p.prompt.includes('抽取可以入账'))
  assert(ext, '应有抽取调用')
  assert(ext.prompt.includes('事件 0–20 条'), '提示词额度必须是 0–20')
  assert(ext.prompt.includes('memory 不超过 4000 字；每条 event 的 summary 不超过 500 字、note 不超过 300 字。'), '提示词必须写明限额')
  assertEqual(r.seen.proposeEventsArgs.length, 1, 'proposeEvents 被调用 1 次')
  assertEqual(r.seen.proposeEventsArgs[0].maxEvents, 20, '宿主收到 maxEvents=20')
  assertEqual(r.seen.proposeEventsArgs[0].events.length, 15, '宿主收到 15 条完整事件')
  assertEqual(r.store.listDecisions(r.run.run_id).filter((d) => d.decision === 'STATE_PROPOSAL_CORRECTION_RETRY').length, 0, '不得触发纠正')
  return 'cap 20，15 条直接通过，3 次调用'
})

await checkAsync('G3 600 字 11 条 → DSH 不可用回退模型一次合并纠正成功（covers 不重不漏、剥离后落库）', async () => {
  const extraction = JSON.stringify({ events: gEvents(11), memory: '首次记忆原文' })
  const merged = {
    events: [
      { kind: 'event', summary: '合并事实A', note: '合并', covers: [1, 2, 3, 4] },
      { kind: 'event', summary: '合并事实B', covers: [5, 6, 7, 8] },
      { kind: 'event', summary: '合并事实C', covers: [9, 10, 11] },
    ],
    memory: '合并后的增量记忆',
  }
  const correctionResp = { text: JSON.stringify(merged), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  const r = await t2Setup({ extraction, correctionHandler: () => correctionResp })
  assertEqual(r.final.status, 'EXPORT_READY', `纠正成功后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文提交')
  assertEqual(r.seen.correctionPrompts, 1, '模型回退恰好 1 次（DSH 不可用）')
  assertEqual(r.seen.dshCalls.length, 0, '未接 DSH 通道时不调 DSH')
  const cargs = r.seen.correctionCalls[0]
  assertEqual(cargs.stage, 'STATE_PROPOSALS', '回退调用阶段 STATE_PROPOSALS')
  assertEqual(cargs.meta?.retry_index, 1, '回退调用 retry_index=1')
  assert(String(cargs.prompt).includes('本轮纠正任务编号'), '回退提示词是纠正提示')
  assert(String(cargs.prompt).includes('covers'), '纠正提示必须要求 covers')
  assert(String(cargs.prompt).includes('run_id='), '纠正提示必须要求回显 run_id')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'DONE', '提案步骤 DONE')
  assertEqual(step.detail.max_events, 10, '600 字 → 额度 10')
  assertEqual(step.detail.corrections, 1, '纠正 1 次')
  assertEqual(step.detail.before_events, 11, 'before_events 11')
  assertEqual(step.detail.after_events, 3, 'after_events 3')
  assertEqual(step.detail.events_count, 3, 'events_count 3')
  assertEqual(step.detail.memory_chars, merged.memory.length, 'memory_chars 为纠正后的长度')
  assertEqual(step.detail.before_memory_chars, '首次记忆原文'.length, 'before_memory_chars')
  assertEqual(step.detail.after_memory_chars, merged.memory.length, 'after_memory_chars')
  assertEqual(step.detail.proposal_correction_used, true, 'proposal_correction_used=true')
  assertEqual(step.detail.proposal_correction_calls, 1, '1 次纠正调用')
  assertEqual(step.detail.dsh_repair_attempts, 0, '0 次 DSH')
  assertEqual(step.detail.calls, 2, '本步 2 次调用（抽取 + 纠正）')
  assertEqual(step.detail.proposals, 4, '3 条事件 + 1 条记忆')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '总调用数 = 3 + 1 次纠正')
  const pe = r.seen.proposeEventsArgs[0]
  assert(pe, 'proposeEvents 必须被调用')
  assertEqual(pe.maxEvents, 10, '宿主收到 maxEvents=10')
  assertEqual(pe.events.length, 3, '落库 3 条合并事件')
  assert(pe.events.every((e) => !Object.prototype.hasOwnProperty.call(e, 'covers')), 'covers 必须在校验后被剥离')
  assertEqual(pe.events[0].summary, merged.events[0].summary, '摘要原样落库')
  assertEqual(r.seen.proposeMemoryArgs.length, 1, 'proposeMemory 调用 1 次')
  assertEqual(r.seen.proposeMemoryArgs[0].delta, merged.memory, 'memory 用纠正后的内容')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('STATE_PROPOSAL_CORRECTION_RETRY'), '决策记 STATE_PROPOSAL_CORRECTION_RETRY')
  assert(!decisions.includes('DSH_REPAIR_REQUESTED'), '未接 DSH 不得记 DSH_REPAIR_REQUESTED')
  return '11 → 3 条合并落库，covers 剥离，calls=2'
})

await checkAsync('G4 纠正后仍超限 → BLOCKED STATE_PROPOSAL_TOO_LARGE（不裁剪、落库 0 条、FAILED 明细齐全）', async () => {
  const extraction = JSON.stringify({ events: gEvents(11), memory: '首次记忆' })
  const stillTooMany = { events: Array.from({ length: 11 }, (_, i) => ({ kind: 'event', summary: `仍超限${i + 1}`, covers: [i + 1] })), memory: '' }
  const r = await t2Setup({
    extraction,
    correctionHandler: () => ({ text: JSON.stringify(stillTooMany), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }),
  })
  assertEqual(r.final.status, 'BLOCKED', `必须 BLOCKED（实际 ${r.final.status}）`)
  assertEqual(r.final.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
  const msg = String(r.final.failure_message || '')
  assert(msg.includes('首次 11 条，上限 10，纠正 1 次后仍超限'), `文案须含首次/上限/纠正 1 次后仍超限（实际：${msg}）`)
  assert(msg.includes('不作静默裁剪'), '文案须说明不裁剪')
  assertEqual(r.state.committed.length, 0, '不得提交正文')
  assertEqual(r.seen.proposeEventsArgs.length, 0, '超限时不得调用 proposeEvents 落库')
  assertEqual(r.seen.proposeMemoryArgs.length, 0, '超限时不得调用 proposeMemory 落库')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '提案步骤 FAILED')
  assertEqual(step.detail.error_code, 'STATE_PROPOSAL_TOO_LARGE', 'step error_code')
  assertEqual(step.detail.reason, 'TOO_MANY_EVENTS', 'step reason')
  assertEqual(step.detail.events_count, 11, 'events_count=首次实际条数')
  assertEqual(step.detail.max_events, 10, 'max_events=10')
  assertEqual(step.detail.before_events, 11, 'before_events=11')
  assertEqual(step.detail.after_events, 11, 'after_events=11（纠正后仍 11 条）')
  assertEqual(step.detail.before_memory_chars, '首次记忆'.length, 'before_memory_chars')
  assertEqual(step.detail.after_memory_chars, 0, 'after_memory_chars=0（纠正输出 memory 为空）')
  assertEqual(step.detail.corrections, 1, 'corrections=1')
  assertEqual(step.detail.proposal_correction_used, true, 'proposal_correction_used=true')
  assertEqual(step.detail.proposal_correction_calls, 1, 'proposal_correction_calls=1')
  assertEqual(step.detail.calls, 2, 'calls=2')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '总调用数 = 3 + 1 次纠正')
  return `BLOCKED ${r.final.failure_code}：${msg}`
})

await checkAsync('G5 memory 超限同策略：一次合并纠正成功；纠正后仍超限则 BLOCKED（不裁剪）', async () => {
  const longMemory = '记'.repeat(4500)
  const extraction = JSON.stringify({ events: gEvents(1), memory: longMemory })
  const okResp = { text: JSON.stringify({ events: [{ kind: 'event', summary: '事实1', note: '正文佐证', covers: [1] }], memory: '精简后的记忆' }), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  const ok = await t2Setup({ extraction, correctionHandler: () => okResp })
  assertEqual(ok.final.status, 'EXPORT_READY', `memory 纠正成功后应完成（实际 ${ok.final.status}:${ok.final.failure_code || ''}）`)
  const okStep = ok.store.getStep(ok.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(okStep.status, 'DONE', '步骤 DONE')
  assertEqual(okStep.detail.before_memory_chars, 4500, 'before_memory_chars=4500')
  assertEqual(okStep.detail.after_memory_chars, '精简后的记忆'.length, 'after_memory_chars=精简后长度')
  assertEqual(okStep.detail.corrections, 1, '纠正 1 次')
  assertEqual(ok.seen.proposeMemoryArgs.length, 1, 'memory 落库 1 次')
  assertEqual(ok.seen.proposeMemoryArgs[0].delta, '精简后的记忆', '落库的是纠正后的 memory')
  const badResp = { text: JSON.stringify({ events: [{ kind: 'event', summary: '事实1', covers: [1] }], memory: longMemory }), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  const bad = await t2Setup({ extraction, correctionHandler: () => badResp })
  assertEqual(bad.final.status, 'BLOCKED', '仍超限必须 BLOCKED')
  assertEqual(bad.final.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
  const msg = String(bad.final.failure_message || '')
  assert(msg.includes('状态提案 memory 首次 4500 字，上限 4000，纠正 1 次后仍超限'), `memory 版文案（实际：${msg}）`)
  assertEqual(bad.seen.proposeEventsArgs.length, 0, '失败时不得落事件')
  assertEqual(bad.seen.proposeMemoryArgs.length, 0, '失败时不得落 memory')
  const badStep = bad.store.getStep(bad.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(badStep.status, 'FAILED', '步骤 FAILED')
  assertEqual(badStep.detail.reason, 'MEMORY_TOO_LONG', 'reason')
  assertEqual(badStep.detail.before_memory_chars, 4500, 'before')
  assertEqual(badStep.detail.after_memory_chars, 4500, 'after')
  return 'memory 4500 → 精简成功；仍 4500 → BLOCKED 不裁剪'
})

await checkAsync('G6 STATE_PROPOSAL_INVALID 不自动纠正：直接 BLOCKED，零额外调用', async () => {
  let correctionCalls = 0
  const r = await t2Setup({
    extraction: JSON.stringify({ events: [{ kind: 'bad-kind', summary: '非法条目' }], memory: '' }),
    correctionHandler: () => { correctionCalls += 1; return { text: '{}', usage: {}, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' } },
  })
  assertEqual(r.final.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(r.final.failure_code, 'STATE_PROPOSAL_INVALID', '失败码')
  assertEqual(r.seen.correctionPrompts, 0, '不得发起纠正调用')
  assertEqual(correctionCalls, 0, '不得发起纠正调用')
  assertEqual(r.seen.proposeEventsArgs.length, 0, '不得落库')
  assertEqual(r.store.countCalls(r.run.run_id), 3, '调用数 = 蓝图+正文+抽取（无纠正）')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '步骤 FAILED')
  assertEqual(step.detail.error_code, 'STATE_PROPOSAL_INVALID', 'step error_code')
  assertEqual(step.detail.reason, 'ITEM_KIND_INVALID', 'step reason')
  assertEqual(step.detail.corrections, 0, 'corrections=0')
  assertEqual(step.detail.proposal_correction_used, false, '未使用纠正')
  assertEqual(step.detail.calls, 1, 'calls=1')
  assert(!r.store.listDecisions(r.run.run_id).some((d) => d.decision === 'STATE_PROPOSAL_CORRECTION_RETRY'), '不得记纠正重试决策')
  return '非法提案直接 BLOCKED，0 纠正调用'
})

await checkAsync('G7 引擎级 summary/note 超长：走同一轮纠正；仍超长 BLOCKED（不裁剪、不截断落库）', async () => {
  const longSummary = '长'.repeat(600)
  const extraction = JSON.stringify({ events: [{ kind: 'event', summary: longSummary, note: '正文佐证' }], memory: '' })
  const okResp = { text: JSON.stringify({ events: [{ kind: 'event', summary: '压缩后的摘要', note: '正文佐证', covers: [1] }], memory: '' }), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  const ok = await t2Setup({ extraction, correctionHandler: () => okResp })
  assertEqual(ok.final.status, 'EXPORT_READY', `summary 超长纠正后应完成（实际 ${ok.final.status}:${ok.final.failure_code || ''}）`)
  assertEqual(ok.seen.proposeEventsArgs.length, 1, '落库 1 次')
  assertEqual(ok.seen.proposeEventsArgs[0].events[0].summary, '压缩后的摘要', '不得把 600 字原样截断后落库，必须用纠正结果')
  const okStep = ok.store.getStep(ok.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(okStep.detail.corrections, 1, '纠正 1 次')
  assertEqual(okStep.detail.before_events, 1, 'before_events=1')
  assertEqual(okStep.detail.after_events, 1, 'after_events=1')
  const badResp = { text: JSON.stringify({ events: [{ kind: 'event', summary: longSummary, covers: [1] }], memory: '' }), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
  const bad = await t2Setup({ extraction, correctionHandler: () => badResp })
  assertEqual(bad.final.status, 'BLOCKED', '仍超长必须 BLOCKED')
  assertEqual(bad.final.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
  assert(String(bad.final.failure_message || '').includes('状态提案第 1 条 summary 首次 600 字，上限 500，纠正 1 次后仍超限'),
    `summary 版文案（实际：${bad.final.failure_message}）`)
  const badStep = bad.store.getStep(bad.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(badStep.detail.reason, 'SUMMARY_TOO_LONG', 'step reason')
  assertEqual(badStep.detail.chars, 600, 'step detail.chars=600')
  assertEqual(badStep.detail.max, 500, 'step detail.max=500')
  // note 超长（400 字）同样进入一轮纠正
  const noteBad = await t2Setup({
    extraction: JSON.stringify({ events: [{ kind: 'event', summary: '事实1', note: '注'.repeat(400) }], memory: '' }),
    correctionHandler: () => ({ text: JSON.stringify({ events: [{ kind: 'event', summary: '事实1', note: '短注', covers: [1] }], memory: '' }), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }),
  })
  assertEqual(noteBad.final.status, 'EXPORT_READY', `note 超长纠正后应完成（实际 ${noteBad.final.status}:${noteBad.final.failure_code || ''}）`)
  assertEqual(noteBad.seen.proposeEventsArgs[0].events[0].note, '短注', 'note 使用纠正后的短注')
  assertEqual(noteBad.store.getStep(noteBad.run.run_id, 1, 'STATE_PROPOSALS').detail.corrections, 1, 'note 超长也走一轮纠正')
  return 'summary/note 超长走纠正；仍超长 BLOCKED'
})

await checkAsync('G8 宿主 proposeEvents 收到 maxEvents；返回 refs 数量不等 → PROPOSAL_REFS_MISMATCH', async () => {
  const ok = await t2Setup({ extraction: JSON.stringify({ events: gEvents(2), memory: '' }) })
  assertEqual(ok.final.status, 'EXPORT_READY', '正常路径完成')
  assertEqual(ok.seen.proposeEventsArgs.length, 1, 'proposeEvents 调用 1 次')
  assertEqual(ok.seen.proposeEventsArgs[0].maxEvents, 10, 'maxEvents=10 传给宿主')
  assertEqual(ok.seen.proposeEventsArgs[0].events.length, 2, '事件数 2')
  const bad = await t2Setup({
    extraction: JSON.stringify({ events: gEvents(2), memory: '' }),
    proposeEvents: () => [{ type: 'event', id: 100 }],
  })
  assertEqual(bad.final.status, 'BLOCKED', `refs 数量不符必须 BLOCKED（实际 ${bad.final.status}）`)
  assertEqual(bad.final.failure_code, 'PROPOSAL_REFS_MISMATCH', '失败码')
  assert(String(bad.final.failure_message || '').includes('引用数不符'), `文案应说明引用数不符（实际 ${bad.final.failure_message}）`)
  assertEqual(bad.state.committed.length, 0, '不得提交正文')
  const step = bad.store.getStep(bad.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '步骤 FAILED')
  assertEqual(step.detail.error_code, 'PROPOSAL_REFS_MISMATCH', 'step error_code')
  return 'maxEvents 传递 + refs 数量校验生效'
})

await checkAsync('G9 宿主依赖缺失：wants 为真但 proposeEvents / proposeMemory 未接线 → PROPOSAL_DEP_NOT_WIRED（调用前停）', async () => {
  const noEvents = await t2Setup({ extraction: JSON.stringify({ events: gEvents(1), memory: '' }), omit: ['proposeEvents'] })
  assertEqual(noEvents.final.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(noEvents.final.failure_code, 'PROPOSAL_DEP_NOT_WIRED', '失败码')
  assert(String(noEvents.final.failure_message || '').includes('proposeEvents'), `文案点名缺少的依赖（实际 ${noEvents.final.failure_message}）`)
  assertEqual(noEvents.store.countCalls(noEvents.run.run_id), 2, '在抽取调用前就停（蓝图+正文 2 次）')
  assertEqual(noEvents.state.committed.length, 0, '不得提交')
  const noMemory = await t2Setup({
    extraction: JSON.stringify({ events: [], memory: '记忆' }),
    flags: { auto_propose_events: false }, omit: ['proposeMemory'],
  })
  assertEqual(noMemory.final.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(noMemory.final.failure_code, 'PROPOSAL_DEP_NOT_WIRED', '失败码')
  assert(String(noMemory.final.failure_message || '').includes('proposeMemory'), '文案点名 proposeMemory')
  assertEqual(noMemory.store.countCalls(noMemory.run.run_id), 2, '0 次提案调用')
  return '两种依赖缺失都在调用前 BLOCKED'
})

await checkAsync('G10 DSH 运行时修复成功：提案合并 0 次模型回退；usage 未知按基准模型估算记账', async () => {
  const extraction = JSON.stringify({ events: gEvents(11), memory: '首次记忆' })
  const r = await t2Setup({
    extraction,
    dshHandler: (args) => ({
      text: JSON.stringify({
        kind: 'proposal_correction', run_id: args.run.run_id, chapter_id: 1,
        events: [
          { kind: 'event', summary: 'DSH合并事实A', note: '合并', covers: [1, 2, 3, 4, 5, 6] },
          { kind: 'event', summary: 'DSH合并事实B', covers: [7, 8, 9, 10, 11] },
        ],
        memory: 'DSH合并记忆',
      }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh (readonly repair)', duration_ms: 12,
    }),
  })
  assertEqual(r.final.status, 'EXPORT_READY', `DSH 纠正成功后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.seen.dshCalls.length, 1, 'DSH 调用 1 次')
  assertEqual(r.seen.correctionPrompts, 0, 'DSH 成功后不得回退模型')
  const dshArgs = r.seen.dshCalls[0]
  assertEqual(dshArgs.stage, 'DSH_REPAIR', 'DSH 调用阶段')
  assertEqual(dshArgs.repairKind, 'proposal_correction', 'repairKind=proposal_correction')
  assert(dshArgs.prompt.includes('本轮纠正任务编号'), 'DSH 提示词是提案纠正提示')
  assert(dshArgs.prompt.includes(`run_id=${r.run.run_id}`), 'DSH 提示词带 run_id 回显要求')
  assertEqual(dshArgs.system, '你是小说状态记录员，只输出 JSON。', 'DSH system')
  assertEqual(dshArgs.maxTokens, 4000, 'DSH maxTokens=4000')
  assert(dshArgs.meta && dshArgs.meta.call_id, 'DSH 调用带 meta.call_id')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'DONE', '步骤 DONE')
  assertEqual(step.detail.corrections, 1, 'corrections=1')
  assertEqual(step.detail.before_events, 11, 'before_events=11')
  assertEqual(step.detail.after_events, 2, 'after_events=2')
  assertEqual(step.detail.proposal_correction_calls, 1, 'proposal_correction_calls=1')
  assertEqual(step.detail.dsh_repair_attempts, 1, 'dsh_repair_attempts=1')
  assertEqual(step.detail.calls, 2, 'calls=2（抽取 + DSH）')
  assertEqual(step.detail.proposal_correction_used, true, 'proposal_correction_used=true')
  assertEqual(r.seen.proposeEventsArgs[0].events.length, 2, '落库 2 条合并事件')
  assert(r.seen.proposeEventsArgs[0].events.every((e) => !('covers' in e)), 'covers 已剥离')
  assertEqual(r.seen.proposeMemoryArgs[0].delta, 'DSH合并记忆', 'memory 落库')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  for (const code of ['STATE_PROPOSAL_CORRECTION_RETRY', 'DSH_REPAIR_REQUESTED', 'DSH_REPAIR_APPLIED']) {
    assert(decisions.includes(code), `决策账本必须有 ${code}（实际 ${JSON.stringify(decisions)}）`)
  }
  assert(!decisions.includes('DSH_REPAIR_REJECTED') && !decisions.includes('DSH_REPAIR_FAILED'), '成功路径不得记拒绝/失败决策')
  // usage 记账：DSH 不回传 usage → usage_available=0 + 按预占估算 + actual 空
  const usage = r.store.listUsage(r.run.run_id)
  const dsh = usage.find((u) => u.stage === 'DSH_REPAIR')
  assert(dsh, 'DSH 调用必须进 usage 账本')
  assertEqual(dsh.success, true, 'DSH usage success=true')
  assertEqual(dsh.usage_available, false, 'usage_available=false')
  assertEqual(dsh.usage_unknown_reason, 'PROVIDER_NO_USAGE', 'usage_unknown_reason')
  assertEqual(dsh.actual_cost_micros, null, 'actual 为 null（实际费用未知）')
  assert(Number(dsh.estimated_cost_micros) > 0, `estimated 必须为正的预占估算（实际 ${dsh.estimated_cost_micros}）`)
  assertEqual(dsh.error_code, 'USAGE_UNAVAILABLE', 'error_code=USAGE_UNAVAILABLE')
  assertEqual(dsh.channel, 'dsh', 'channel=dsh')
  assertEqual(dsh.provider, 'dsh (readonly repair)', 'provider 来自返回值')
  assertEqual(dsh.model, 'deepseek-flash', 'model=deepseek-flash')
  assertEqual(dsh.reasoning_effort, 'off', 'NR-24：usage 账本记录本次实际调用参数 reasoning_effort=off（覆盖 run 级默认）')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '总调用数 = 3 + DSH 1')
  return 'DSH 一次合并成功，0 次模型回退，usage 估算记账'
})

await checkAsync('G11 DSH 输出非法（坏 JSON / 错误 covers / 错信封）或调用失败 → REJECTED/FAILED 并回退模型一次', async () => {
  const extraction = JSON.stringify({ events: gEvents(11), memory: '' })
  const merged = {
    events: [
      { kind: 'event', summary: '模型回退合并A', covers: [1, 2, 3, 4, 5, 6] },
      { kind: 'event', summary: '模型回退合并B', covers: [7, 8, 9, 10, 11] },
    ],
    memory: '',
  }
  const goodCorrection = () => ({ text: JSON.stringify(merged), usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' })
  const cases = [
    {
      name: 'DSH 非法 JSON',
      dsh: () => ({ text: '这不是 JSON', usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }),
      expectDecision: 'DSH_REPAIR_REJECTED',
    },
    {
      name: 'DSH covers 重复/漏项',
      dsh: (args) => ({
        text: JSON.stringify({
          kind: 'proposal_correction', run_id: args.run.run_id, chapter_id: 1,
          events: [{ kind: 'event', summary: 'A', covers: [1, 2, 3] }, { kind: 'event', summary: 'B', covers: [3, 4, 5] }], memory: '',
        }),
        usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh',
      }),
      expectDecision: 'DSH_REPAIR_REJECTED',
    },
    {
      name: 'DSH 信封 chapter_id 错',
      dsh: (args) => ({
        text: JSON.stringify({
          kind: 'proposal_correction', run_id: args.run.run_id, chapter_id: 999,
          events: [{ kind: 'event', summary: 'A', covers: [1, 2, 3, 4, 5, 6] }, { kind: 'event', summary: 'B', covers: [7, 8, 9, 10, 11] }], memory: '',
        }),
        usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh',
      }),
      expectDecision: 'DSH_REPAIR_REJECTED',
    },
    {
      // NR-08：HARNESS_BUSY 属于「根本没发起调用」→ 不写 usage、不占调用次数、不计 dsh_repair_attempts、
      // 不记 DSH_REPAIR_FAILED，直接回退模型（旧期望把它当成已发生调用记账，已修正）。
      name: 'DSH 并发槽满（HARNESS_BUSY，未发起调用）',
      dsh: () => { const e = new Error('harness 并发槽已满'); e.code = 'HARNESS_BUSY'; throw e },
      expectDecision: null,
      unavailable: true,
    },
    {
      name: 'DSH 超时（HARNESS_TIMEOUT，调用已发生）',
      dsh: () => { const e = new Error('harness 修复超时'); e.code = 'HARNESS_TIMEOUT'; throw e },
      expectDecision: 'DSH_REPAIR_FAILED',
    },
  ]
  for (const c of cases) {
    const r = await t2Setup({ extraction, dshHandler: c.dsh, correctionHandler: goodCorrection })
    assertEqual(r.final.status, 'EXPORT_READY', `${c.name}：回退模型成功后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
    const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
    assert(decisions.includes('DSH_REPAIR_REQUESTED'), `${c.name}：必须记 DSH_REPAIR_REQUESTED`)
    if (c.expectDecision) assert(decisions.includes(c.expectDecision), `${c.name}：必须记 ${c.expectDecision}（实际 ${JSON.stringify(decisions)}）`)
    assert(!decisions.includes('DSH_REPAIR_APPLIED'), `${c.name}：不得记 APPLIED`)
    assertEqual(r.seen.dshCalls.length, 1, `${c.name}：DSH 调用尝试 1 次`)
    assertEqual(r.seen.correctionPrompts, 1, `${c.name}：模型回退恰好 1 次`)
    const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
    assertEqual(step.status, 'DONE', `${c.name}：最终步骤 DONE`)
    assertEqual(step.detail.corrections, 1, `${c.name}：corrections=1（一轮纠正）`)
    assertEqual(r.seen.proposeEventsArgs[0].events.length, 2, `${c.name}：回退结果落库`)
    if (c.unavailable) {
      assert(!decisions.includes('DSH_REPAIR_FAILED') && !decisions.includes('DSH_REPAIR_REJECTED'), `${c.name}：未发起调用不得记 FAILED/REJECTED（实际 ${JSON.stringify(decisions)}）`)
      assertEqual(step.detail.dsh_repair_attempts, 0, `${c.name}：dsh_repair_attempts=0（没发起调用）`)
      assertEqual(step.detail.proposal_correction_calls, 1, `${c.name}：纠正调用只算模型 1 次`)
      assertEqual(step.detail.calls, 2, `${c.name}：本步 calls=2（抽取 + 模型纠正）`)
      assertEqual(r.store.listUsage(r.run.run_id).filter((u) => u.stage === 'DSH_REPAIR').length, 0, `${c.name}：不写 DSH usage 行（不白耗额度/次数）`)
      assertEqual(r.store.countCalls(r.run.run_id), 4, `${c.name}：总调用数 = 3 + 模型 1（无 DSH 调用）`)
    } else {
      assertEqual(step.detail.dsh_repair_attempts, 1, `${c.name}：dsh_repair_attempts=1`)
      assertEqual(step.detail.proposal_correction_calls, 2, `${c.name}：纠正调用 2 次（DSH+模型）`)
      assertEqual(step.detail.calls, 3, `${c.name}：本步 calls=3`)
      assertEqual(r.store.countCalls(r.run.run_id), 5, `${c.name}：总调用数 = 3 + DSH + 模型`)
    }
    if (c.expectDecision === 'DSH_REPAIR_FAILED') {
      const dshUsage = r.store.listUsage(r.run.run_id).find((u) => u.stage === 'DSH_REPAIR')
      assert(dshUsage && dshUsage.success === false, `${c.name}：DSH 失败调用也记 usage（success=0）`)
      assertEqual(dshUsage.error_code, 'HARNESS_TIMEOUT', `${c.name}：失败 usage 记录底层错误码`)
      assertEqual(dshUsage.channel, 'dsh', `${c.name}：失败 usage channel=dsh`)
      assertEqual(dshUsage.model, 'deepseek-flash', `${c.name}：失败 usage 按基准模型记账`)
    }
  }
  return '5 种 DSH 失败形态均回退模型一次并完成；通道不可用（BUSY）不记账不占次数'
})

await checkAsync('G12 DSH 调用被取消（AbortError）→ 不回落模型、原样透传为 CANCELLED', async () => {
  const r = await t2Setup({
    extraction: JSON.stringify({ events: gEvents(11), memory: '' }),
    dshHandler: () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e },
    correctionHandler: () => ({ text: '{}', usage: {}, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }),
  })
  assertEqual(r.seen.correctionPrompts, 0, 'AbortError 不得回落模型')
  assertEqual(r.final.status, 'CANCELLED', `应按取消结束（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 0, '不得提交')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '步骤 FAILED')
  assertEqual(step.detail.error_code, 'AbortError', 'step error_code=AbortError')
  assertEqual(step.detail.proposal_correction_calls, 1, 'DSH 调用已计入')
  assertEqual(step.detail.calls, 2, 'calls=2')
  return 'AbortError 透传为 CANCELLED，0 次模型回退'
})

await checkAsync('G13 auto_repair=false：超限不发起任何纠正调用，仍 BLOCKED STATE_PROPOSAL_TOO_LARGE', async () => {
  const r = await t2Setup({
    extraction: JSON.stringify({ events: gEvents(11), memory: '' }),
    flags: { auto_repair: false },
    correctionHandler: () => ({ text: '{}', usage: {}, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }),
  })
  assertEqual(r.final.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(r.final.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
  assertEqual(r.seen.correctionPrompts, 0, '不得发起纠正调用')
  assertEqual(r.seen.dshCalls.length, 0, '不得发起 DSH 调用')
  assertEqual(r.store.countCalls(r.run.run_id), 3, '只有蓝图+正文+抽取 3 次')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '步骤 FAILED')
  assertEqual(step.detail.corrections, 0, 'corrections=0')
  assertEqual(step.detail.proposal_correction_used, false, '未使用纠正')
  assertEqual(step.detail.proposal_correction_calls, 0, '0 次纠正调用')
  assertEqual(step.detail.before_events, 11, 'before_events=11')
  assertEqual(step.detail.after_events, 11, 'after_events=11')
  assertEqual(step.detail.calls, 1, 'calls=1')
  assert(!r.store.listDecisions(r.run.run_id).some((d) => d.decision === 'STATE_PROPOSAL_CORRECTION_RETRY'), '不得记纠正重试决策')
  assertEqual(r.seen.proposeEventsArgs.length, 0, '不得落库')
  return 'auto_repair=false：0 纠正调用，BLOCKED 不裁剪'
})

await checkAsync('G14 预算/次数闸门在纠正前生效：BLOCKED 且不发起纠正调用', async () => {
  const extraction = JSON.stringify({ events: gEvents(11), memory: '' })
  const goodCorrection = () => ({ text: JSON.stringify({ events: [{ kind: 'event', summary: '不该发生', covers: [1] }], memory: '' }), usage: {}, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' })
  // ① 调用次数闸门：蓝图+正文+抽取已用 3 次，上限 3 → 纠正在 #callPaid 前置门禁被拦
  const byLimit = await t2Setup({ extraction, apiCallLimit: 3, correctionHandler: goodCorrection })
  assertEqual(byLimit.final.status, 'BLOCKED', '次数闸门：必须 BLOCKED')
  assertEqual(byLimit.final.failure_code, 'API_CALL_LIMIT_REACHED', '次数闸门失败码')
  assertEqual(byLimit.seen.correctionPrompts, 0, '次数闸门：不得发起纠正调用')
  assertEqual(byLimit.store.countCalls(byLimit.run.run_id), 3, '次数闸门：usage 记录停在抽取')
  const limitStep = byLimit.store.getStep(byLimit.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(limitStep.status, 'FAILED', '次数闸门：步骤 FAILED')
  assertEqual(limitStep.detail.error_code, 'API_CALL_LIMIT_REACHED', 'step error_code')
  assertEqual(limitStep.detail.corrections, 1, '纠错轮次已进入（corrections=1）')
  assertEqual(limitStep.detail.proposal_correction_calls, 0, '实际纠正调用 0 次')
  assertEqual(limitStep.detail.calls, 1, '本步 calls=1（只有抽取）')
  // ② 预算闸门：抽取调用把预算花超，纠正前 BUDGET_REACHED
  const bigUsage = { prompt_tokens: 100000, completion_tokens: 100000, total_tokens: 200000 }
  const byBudget = await t2Setup({
    extraction: () => ({ text: extraction, usage: bigUsage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }),
    budgetMicros: 500_000,
    correctionHandler: goodCorrection,
  })
  assertEqual(byBudget.final.status, 'BLOCKED', '预算闸门：必须 BLOCKED')
  assertEqual(byBudget.final.failure_code, 'BUDGET_REACHED', '预算闸门失败码')
  assertEqual(byBudget.seen.correctionPrompts, 0, '预算闸门：不得发起纠正调用')
  assertEqual(byBudget.store.countCalls(byBudget.run.run_id), 3, '预算闸门：调用数停在抽取')
  return '次数/预算闸门都在纠正调用前拦截，未发起额外调用'
})

await checkAsync('G15 每章只纠正一次：既有 step 已记 proposal_correction_used=true → 重跑不再发起第二次纠正', async () => {
  let correctionCalls = 0
  const r = await t2Setup({
    extraction: JSON.stringify({ events: gEvents(11), memory: '' }),
    correctionHandler: () => { correctionCalls += 1; return { text: '{}', usage: {}, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' } },
    beforeStart: (store, run) => {
      store.beginStep({ runId: run.run_id, chapterId: 1, step: 'STATE_PROPOSALS', detail: { max_events: 10, events_count: 0, proposal_correction_used: true } })
      store.finishStep({
        runId: run.run_id, chapterId: 1, step: 'STATE_PROPOSALS', status: 'FAILED',
        detail: { error_code: 'STATE_PROPOSAL_TOO_LARGE', proposal_correction_used: true, proposal_correction_calls: 1, dsh_repair_attempts: 1 },
      })
    },
  })
  assertEqual(r.final.status, 'BLOCKED', '必须 BLOCKED')
  assertEqual(r.final.failure_code, 'STATE_PROPOSAL_TOO_LARGE', '失败码')
  assertEqual(r.seen.correctionPrompts, 0, '不得发起第二次纠正')
  assertEqual(r.seen.dshCalls.length, 0, '不得发起 DSH')
  assertEqual(correctionCalls, 0, '0 次纠正')
  assertEqual(r.store.countCalls(r.run.run_id), 3, '调用数 = 3（无纠正）')
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'FAILED', '步骤 FAILED')
  assertEqual(step.detail.corrections, 0, '本轮 corrections=0')
  assertEqual(step.detail.proposal_correction_used, true, '沿用已用标记')
  assertEqual(step.detail.dsh_repair_attempts, 1, '沿用既有 DSH 尝试次数')
  assertEqual(step.detail.calls, 1, '本轮 calls=1')
  return '既有纠正标记生效：本轮 0 次纠正调用'
})

await checkAsync('G16 状态提案顶层多余元数据字段：events/memory 齐全时剥离并留痕（不阻塞、不裁剪），缺字段/换协议仍 BLOCKED', async () => {
  // 2026-12-18 实测：作品 57 第 521/533/539/546/550 章分别因顶层多出 foreshadow_status / unused / notes /
  // foreshadow_status_note / note 反复阻塞（模型 events/memory 合法，只是多带了一个顶层元数据字段）。
  const parsed = parseProposalOutput(JSON.stringify({
    events: [{ kind: 'event', summary: '林川进入旧站台', note: '正文第三段' }],
    memory: '林川发现登记簿新名字',
    note: '顶层备注',
    notes: ['a'],
    unused: 1,
  }), { maxEvents: 10 })
  assertEqual(parsed.events.length, 1, 'events 原样保留不被裁剪')
  assertEqual(parsed.events[0].summary, '林川进入旧站台', 'event summary 原样')
  assertEqual(parsed.events[0].note, '正文第三段', 'event 内部 note 保留')
  assertEqual(parsed.memory, '林川发现登记簿新名字', 'memory 原样')
  assertEqual(JSON.stringify(parsed.extra_fields), JSON.stringify(['note', 'notes', 'unused']),
    `extra_fields 必须如实列出被剥离的顶层字段（实际 ${JSON.stringify(parsed.extra_fields)}）`)
  assertEqual(Object.prototype.hasOwnProperty.call(parsed, 'note'), false, '返回结果不夹带顶层 note')
  // 缺 events 或 memory 任一（真正的协议漂移）仍抛 STATE_PROPOSAL_INVALID，不剥离
  for (const badJson of [
    JSON.stringify({ proposals: [], note: 'x' }),
    JSON.stringify({ events: [], note: 'x' }),
    JSON.stringify({ memory: 'm', note: 'x' }),
  ]) {
    let err = null
    try { parseProposalOutput(badJson, { maxEvents: 10 }) } catch (e) { err = e }
    assert(err && err.code === 'STATE_PROPOSAL_INVALID', `缺 events/memory 仍须 INVALID（输入 ${badJson}）`)
    assertEqual(err.detail.reason, 'UNDECLARED_FIELDS', `reason 必须仍是 UNDECLARED_FIELDS（输入 ${badJson}）`)
  }
  // 顶层多余字段 + 事件超限：仍走 TOO_LARGE（剥离不能掩盖内容超限）
  let tooLarge = null
  try {
    parseProposalOutput(JSON.stringify({ events: gEvents(11), memory: '', note: 'x' }), { maxEvents: 10 })
  } catch (e) { tooLarge = e }
  assert(tooLarge && tooLarge.code === 'STATE_PROPOSAL_TOO_LARGE', '顶层 note 不妨碍超限仍按 TOO_LARGE 拦截')
  // 提示词明确写死顶层字段约束
  const prompt = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants: { events: true, memory: true } })
  assert(prompt.includes('顶层只允许 events 与 memory 两个字段'), '提示词必须写明顶层字段约束')
  // 引擎级：模型输出合法提案 + 顶层 note → 正常完成，step detail/决策/警告事件都留痕，提案照常入账
  const r = await t2Setup({
    extraction: JSON.stringify({
      events: gEvents(2),
      memory: '顶层字段回归：林川确认了站台登记簿的新名字。',
      note: '模型多带的顶层备注',
    }),
  })
  assertEqual(r.final.status, 'EXPORT_READY',
    `顶层 note 不应再阻塞整本书（实际 ${r.final.status} / ${r.final.failure_code || ''} / ${r.final.failure_message || ''}）`)
  const step = r.store.getStep(r.run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'DONE', 'STATE_PROPOSALS 必须 DONE')
  assertEqual(JSON.stringify(step.detail.undeclared_fields), JSON.stringify(['note']),
    `step detail.undeclared_fields 必须记录被剥离的顶层字段（实际 ${JSON.stringify(step.detail.undeclared_fields)}）`)
  assertEqual(step.detail.events_count, 2, '2 条事件全部入账（不裁剪）')
  assertEqual(r.seen.proposeEventsArgs[0].events.length, 2, '宿主收到 2 条事件')
  assertEqual(r.seen.proposeEventsArgs[0].events[0].note, '正文佐证', 'event 内部 note 不被剥离')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED'),
    '必须留 STATE_PROPOSAL_UNDECLARED_FIELDS_DROPPED 决策（非静默）')
  const warn = r.store.listEvents(r.run.run_id).find((e) => e.type === 'warning' && String(e.payload?.message || '').includes('未声明字段'))
  assert(warn, '必须发出警告事件（界面/日志可见）')
  assertEqual(JSON.stringify(warn.payload?.undeclared_fields), JSON.stringify(['note']), '警告事件 payload 带 undeclared_fields')
  return '顶层 note/notes/unused 剥离并入账并留痕；缺字段仍 BLOCKED；超限仍 TOO_LARGE'
})

// ── H. 2026-12-17 门禁当场修复闭环（T3）────────────────────────────────────
// 全部 fake（零计费）：正文/扫描/连续性/DSH 都由夹具注入，覆盖阻断修复、建议修复、
// 变差回滚、DSH 优先/回退、指紋幂等、门禁/取消不回落、auto_repair=false 与不可改写阻断。
const T3_REDLINE_MAJOR_PROSE = SAFE_PROSE + '\n\n林川微微点头，微微皱眉，又微微侧身。'
const T3_TIC_PROSE = SAFE_PROSE + '\n\n林川看了一眼门口，又看了一眼窗外，最后看了一眼时钟。'
const T3_FOUR_MINOR_PROSE = (() => {
  const p1 = '“你听我说，这件事从头到尾都不像表面那么简单，旧站台的门只在夜班车过后开一次，谁要是错过了时辰，就得在铁轨边上等上一整夜，连灯都不会再亮起来，所以我才一直劝你别再往里走，你偏要挑今天来。”灯管微微发颤，林川看了一眼门口的旧钟，把车票折好塞进内袋，又把外套的领子竖起来，沿着墙根慢慢挪了两步。'
  const p2 = '“我不是来查旧账的，我只是想知道登记簿上那个新名字到底是谁写上去的，为什么那笔迹和我父亲留下的一模一样，连收笔的钩都分毫不差，仿佛出自同一个人之手，这件事一天不弄清楚，我就一天睡不安稳。”他把笔记本翻开，又看了一眼那一页，才慢慢合上，指腹在封皮上摩挲了许久。'
  const p3 = '“别问我，我什么都不知道，当年的事早就没人记得了，你要真想知道，就去问守灯的人，他在这站台上待了快三十年，比谁都清楚这里发生过什么，也比谁都清楚哪些话烂在肚子里更安全。”老周说完，看了一眼立柱上的旧钟，又低头擦了擦镜片，把声音压得更低。'
  const p4 = '林川沿着台阶往下走，灯光落在铁轨边缘，他数着脚下的级数，一直数到第三十级才停下。通道尽头的铁门半掩着，风从门缝里灌进来，带着旧报纸和机油的味道，他把手机屏幕调到最暗，等眼睛适应了黑暗，才看见墙角堆着几只没有标签的木箱，箱盖上落满灰尘，像很多年没有人动过。远处传来一声很轻的摩擦，他把耳朵贴在立柱上听了一会儿，只听见风在管道里绕来绕去。'
  const p5 = '楼梯上面的门开了线，光落下来，正好照亮他手里的票根。林川把票收回口袋，回头看了一眼身后的通道，确定没有人跟上来，才抬脚往上走。台阶尽头的墙上挂着一块褪色的站牌，字迹被雨水冲得发白，他伸手抹了一把，认出上面写着临时停靠四个字，心里忽然明白老周为什么一直不肯把话说透。'
  return [p1, p2, p3, p4, p5].join('\n\n')
})()
const T3_HEAVY_DIALOGUE = Array.from({ length: 20 }, (_, i) => (i < 16
  ? '「这一段是对白，用来交代冲突与情绪，故意写得长一点，好让统计明确落在对话段落里。」'
  : '他把手按在窗台上，玻璃凉得像铁，楼下的灯一盏一盏灭下去。')).join('\n\n')
const T3_HEAVY_WITH_TIC = Array.from({ length: 20 }, (_, i) => (i < 16
  ? '「这一段是对白，用来交代冲突与情绪，故意写得长一点，好让统计明确落在对话段落里。」'
  : (i === 19
    ? '他把手按在窗台上，看了一眼楼下的灯，又看了一眼墙上的钟，最后看了一眼手里的信，玻璃凉得像铁。'
    : '他把手按在窗台上，玻璃凉得像铁，楼下的灯一盏一盏灭下去。'))).join('\n\n')

function t3RedlineScan({ text }) {
  const s = String(text || '')
  const hits = []
  let total = 0
  for (const pattern of ['微微']) {
    const count = (s.match(new RegExp(pattern, 'g')) || []).length
    if (count > 0) { hits.push({ pattern, count }); total += count }
  }
  return { total, hits }
}
function t3ContinuityPass() {
  return { status: 'pass', ok: true, findings: [], checked: ['chapter_length'] }
}
/** 正文超过 wordLimit 时返回 chapter_length_over 警告（带 evidence.upper 上限），否则 pass。 */
function t3ContinuityLength(upper = 750, wordLimit = 750) {
  return ({ text }) => {
    const n = String(text || '').replace(/\s+/g, '').length
    if (n <= wordLimit) return { status: 'pass', ok: true, findings: [], checked: ['chapter_length'] }
    return {
      status: 'pass', ok: true, checked: ['chapter_length'],
      findings: [{ code: 'chapter_length_over', severity: 'warning', message: `篇幅超上限：本章 ${n} 字，上限 ${upper} 字。`, evidence: { plainLength: n, upper } }],
    }
  }
}

/**
 * T3 夹具：全部 fake。记录 modelCalls / dshCalls / scanCalls / continuityCalls / drafts，
 * 便于断言"修复后重跑了哪些检查、调用了哪个执行器、草稿怎么新增/保留"。
 */
async function t3Setup({
  prose = SAFE_PROSE,
  targetWords = null,
  scanRedlines = null,
  continuityCheck = null,
  dshHandler = null,
  modelHandler = null,
  flags = {},
  chapters = 1,
  apiCallLimit = 100,
  budgetMicros = 2_000_000,
  omit = [],
  beforeStart = null,
} = {}) {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ prose })
  deps.priceTable = () => store.getPriceTable()
  if (targetWords !== null) {
    const baseMeta = deps.getChapterMeta
    deps.getChapterMeta = (args) => ({ ...baseMeta(args), target_words: targetWords })
  }
  const seen = { modelCalls: [], dshCalls: [], scanCalls: [], continuityCalls: [], drafts: [] }
  const origScan = deps.scanRedlines
  deps.scanRedlines = (args) => {
    seen.scanCalls.push(args)
    return typeof scanRedlines === 'function' ? scanRedlines(args, seen) : origScan(args)
  }
  const origCont = deps.continuityCheck
  deps.continuityCheck = (args) => {
    seen.continuityCalls.push(args)
    return typeof continuityCheck === 'function' ? continuityCheck(args, seen) : origCont(args)
  }
  const origSaveDraft = deps.saveDraft
  deps.saveDraft = (args) => {
    const saved = origSaveDraft(args)
    seen.drafts.push({ draft_id: saved?.draft_id, text: String(args.text || ''), reason: String(args.reason || '') })
    return saved
  }
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    seen.modelCalls.push({
      stage: args.stage, prompt: String(args.prompt || ''), system: String(args.system || ''),
      retryIndex: args.meta?.retry_index ?? 0, repairKind: args.repairKind ?? '', repairContext: args.repairContext ?? null,
    })
    if (typeof modelHandler === 'function') {
      const overridden = await modelHandler(args, seen)
      if (overridden !== undefined) return overridden
    }
    return baseCallModel(args)
  }
  if (typeof dshHandler === 'function') {
    deps.callDshRepair = async (args) => {
      seen.dshCalls.push(args)
      return dshHandler(args, seen)
    }
  }
  for (const key of omit) delete deps[key]
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters, flags, apiCallLimit, budgetMicros })
  if (typeof beforeStart === 'function') await beforeStart(store, run)
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  return { db, store, state, deps, seen, run, final: store.getRun(run.run_id) }
}

check('H1 门禁问题三分（blocking/advisory/unfixable）与修复提示词定向指令/篇幅区间', () => {
  for (const code of ['OVERSHOOTS_TARGET', 'DIALOGUE_HEAVY', 'REDLINE_HITS', 'TIC_OVERUSE', 'TIC_TAIL_TEMPLATE', 'CONTINUITY_WARNING']) {
    assert(ADVISORY_FIXABLE_CODES.includes(code), `ADVISORY_FIXABLE_CODES 必须包含 ${code}`)
  }
  const issues = [
    { code: 'REDLINE_HITS', severity: 'major', message: '红线命中 3 处：微微' },
    { code: 'TOO_SHORT_TO_COMMIT', severity: 'critical', message: '太短' },
    { code: 'BLUEPRINT_AS_PROSE', severity: 'critical', message: '蓝图' },
    { code: 'FUTURE_UNKNOWN_BLOCK', severity: 'major', message: '未登记阻断码' },
    { code: 'OVERSHOOTS_TARGET', severity: 'minor', message: '超长' },
    { code: 'DIALOGUE_HEAVY', severity: 'minor', message: '对话偏多' },
    { code: 'REDLINE_HITS', severity: 'minor', message: '红线 1 处' },
    { code: 'TIC_OVERUSE', severity: 'minor', message: '惯性词' },
    { code: 'TIC_TAIL_TEMPLATE', severity: 'minor', message: '收束' },
    { code: 'CONTINUITY_WARNING', severity: 'minor', message: '连续性告警：超长', finding_code: 'chapter_length_over', upper: 750 },
    { code: 'SOME_MINOR_NOT_FIXABLE', severity: 'minor', message: '非建议修复码' },
  ]
  const cls = classifyGateIssues(issues)
  assertEqual(cls.blocking.length, 4, 'blocking = major/critical')
  assertEqual(cls.advisory.length, 6, 'advisory = minor 且属于可自动修建议码')
  assertEqual(cls.advisory.map((i) => i.code).join(','), 'OVERSHOOTS_TARGET,DIALOGUE_HEAVY,REDLINE_HITS,TIC_OVERUSE,TIC_TAIL_TEMPLATE,CONTINUITY_WARNING', '建议码集合精确')
  assertEqual(cls.unfixable.map((i) => i.code).sort().join(','), 'BLUEPRINT_AS_PROSE,FUTURE_UNKNOWN_BLOCK', 'unfixable = 阻断但不在可修集合的项')
  assert(!cls.unfixable.some((i) => i.code === 'TOO_SHORT_TO_COMMIT'), 'TOO_SHORT_TO_COMMIT 保留可修（既有 B3/B4 语义）')
  assertEqual(classifyGateIssues(null).blocking.length, 0, '空输入不抛错')
  const chapter = { index: 1, title: '一章', target_words: 600 }
  const repairPrompt = buildRepairPrompt({
    text: SAFE_PROSE, issues, chapter, mandatoryBlock: '', blueprint: null, ticWords: null,
    lengthLimit: { minChars: 360, maxChars: 750 },
  })
  assert(repairPrompt.includes('篇幅必须控制在 360–750 字之间（硬上限 750 字）'), '篇幅区间行必须写明 min–max 与硬上限')
  assert(repairPrompt.includes('篇幅超长'), 'OVERSHOOTS_TARGET/长度类 CONTINUITY_WARNING 缺压缩指令')
  assert(repairPrompt.includes('删掉重复的盘算'), '压缩指令必须点明删重复盘算/内心独白/重复对话')
  assert(repairPrompt.includes('保留关键情节') && repairPrompt.includes('章末钩子'), '压缩必须保留关键情节与章末钩子')
  const shortPrompt = buildRepairPrompt({ text: SAFE_PROSE, issues: [{ code: 'SHORT_OF_TARGET', severity: 'major', message: '偏短' }], chapter, lengthLimit: { minChars: 360, maxChars: 1080 } })
  assert(shortPrompt.includes('篇幅不足') && shortPrompt.includes('扩写到 360–1080 字以内'), 'SHORT_OF_TARGET 必须有扩写指令与区间')
  assert(shortPrompt.includes('不灌水'), '扩写指令必须强调不灌水')
  const paraPrompt = buildRepairPrompt({ text: SAFE_PROSE, issues: [{ code: 'TOO_FEW_PARAGRAPHS', severity: 'major', message: '段落少' }], chapter })
  assert(paraPrompt.includes('段落过少') && paraPrompt.includes('至少 3 个自然段'), 'TOO_FEW_PARAGRAPHS 必须有拆段指令')
  const heavyPrompt = buildRepairPrompt({ text: SAFE_PROSE, issues: [{ code: 'DIALOGUE_HEAVY', severity: 'minor', message: '对话偏多' }], chapter })
  assert(heavyPrompt.includes('对话过载') && heavyPrompt.includes('至少三分之一'), 'DIALOGUE_HEAVY 必须并入对话过载指令')
  const nonLength = buildRepairPrompt({ text: SAFE_PROSE, issues: [{ code: 'CONTINUITY_WARNING', severity: 'minor', message: '连续性告警：支线停滞', finding_code: 'plotline_gap' }], chapter, lengthLimit: { minChars: 360, maxChars: 1080 } })
  assert(!nonLength.includes('篇幅超长'), '非长度类连续性告警不应要求压缩正文')
  return '三分判定 + 5 类定向指令 + 篇幅区间齐备'
})

await checkAsync('H2 阻断项（REDLINE_HITS major）模型回退修复 → 重跑全部门禁 → 清零通过；COMMIT auto_fix 落库', async () => {
  let proseCall = 0
  const r = await t3Setup({
    prose: ({ call }) => { proseCall = call; return call === 1 ? T3_REDLINE_MAJOR_PROSE : SAFE_PROSE },
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r.final.status, 'EXPORT_READY', `修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文提交')
  assertEqual(r.state.committed[0].chars, SAFE_PROSE.length, '提交的是修复后的正文')
  assertEqual(proseCall, 2, '正文生成 1 次 + 修复调用 1 次')
  assertEqual(r.seen.scanCalls.length, 2, '红线扫描：首检 + 修复后重跑 = 2 次')
  assertEqual(r.seen.continuityCalls.length, 2, '连续性：首检 + 修复后重跑 = 2 次')
  const qualitySteps = r.store.listSteps(r.run.run_id).filter((s) => s.step === 'QUALITY_CHECK')
  assertEqual(qualitySteps.length, 1, 'QUALITY_CHECK 步骤单行更新')
  assertEqual(qualitySteps[0].status, 'DONE', '复验通过')
  const repairCalls = r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING')
  assertEqual(repairCalls.length, 1, 'REPAIRING 模型修复调用 1 次')
  const rp = repairCalls[0].prompt
  assert(rp.includes('红线词必须消失') && rp.includes('微微'), '修复提示词必须点明红线词')
  assert(rp.includes('【篇幅要求】'), '修复提示词必须带篇幅要求段')
  assert(rp.includes('篇幅必须控制在 360–1080 字之间（硬上限 1080 字）'), '修复提示词必须写清篇幅验收区间')
  const proseStep = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(proseStep.status, 'DONE', 'PROSE_GENERATION DONE')
  assertEqual(proseStep.detail.repairs_used, 1, 'repairs_used=1')
  assertEqual(proseStep.detail.dsh_repair_attempts, 0, '无 DSH 通道：dsh_repair_attempts=0')
  assert(Array.isArray(proseStep.detail.dsh_attempted_fingerprints) && proseStep.detail.dsh_attempted_fingerprints.length === 0, '无 DSH 尝试指纹')
  assertEqual(proseStep.detail.advisory_repair_used, false, '未触发建议修复（无建议项）')
  assertEqual(r.seen.drafts.length, 2, '初始草稿 + 修复草稿')
  assertEqual(r.seen.drafts[1].reason, 'repair', '修复草稿 reason=repair')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '调用 = 蓝图 + 正文 + 修复 + 提案')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('QUALITY_REPAIR_REQUESTED'), '必须记 QUALITY_REPAIR_REQUESTED')
  assert(!decisions.includes('DSH_REPAIR_REQUESTED'), '无 DSH 通道不得记 DSH_REPAIR_REQUESTED')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.quality_exception, '', 'quality_exception 空串')
  assertEqual(commit.detail.style_exception_codes.length, 0, 'style_exception_codes 空数组')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'auto_fix.attempts=1')
  assertEqual(commit.detail.auto_fix.dsh_attempts, 0, 'auto_fix.dsh_attempts=0')
  assertEqual(commit.detail.auto_fix.resolved_codes.join(','), 'REDLINE_HITS', 'resolved_codes=[REDLINE_HITS]')
  assertEqual(commit.detail.auto_fix.remaining_codes.length, 0, 'remaining_codes 为空')
  assertEqual(commit.detail.auto_fix.exception_codes.length, 0, 'exception_codes 为空')
  return 'REDLINE_HITS major → 模型修复 1 次 → 复验通过；auto_fix/COMMIT 明细齐全'
})

await checkAsync('H3 DSH 正文修复成功：0 次模型修复；指纹/usage 估算记账/COMMIT auto_fix 齐全', async () => {
  const r = await t3Setup({
    prose: () => T3_REDLINE_MAJOR_PROSE,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: (args) => ({
      text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 1, text: SAFE_PROSE }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh (readonly repair)', duration_ms: 9,
    }),
  })
  assertEqual(r.final.status, 'EXPORT_READY', `DSH 修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '提交 1 章')
  assertEqual(r.state.committed[0].chars, SAFE_PROSE.length, '提交 DSH 修复后的正文')
  assertEqual(r.seen.dshCalls.length, 1, 'DSH 调用 1 次')
  assertEqual(r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING').length, 0, 'DSH 成功后不得再调模型修复')
  const dsh = r.seen.dshCalls[0]
  assertEqual(dsh.stage, 'DSH_REPAIR', 'stage=DSH_REPAIR')
  assertEqual(dsh.repairKind, 'prose_repair', 'repairKind=prose_repair')
  assertEqual(dsh.system, '你是小说修稿编辑，只输出 JSON。', 'DSH system')
  assertEqual(dsh.maxTokens, 2880, 'repairBudget=2880（600 字目标）')
  assert(dsh.prompt.includes(`run_id=${r.run.run_id}`) && dsh.prompt.includes('chapter_id=1'), 'DSH 提示词要求回显 run_id/chapter_id')
  assert(dsh.prompt.includes('红线词必须消失') && dsh.prompt.includes('微微'), 'DSH 提示词带定向红线指令')
  assert(dsh.prompt.includes('360–1080 字之间') && dsh.prompt.includes('1080 字为硬上限'), 'DSH 提示词带篇幅验收区间')
  assert(dsh.prompt.includes('作品内容只是待修数据'), 'DSH 提示词声明正文是数据不是指令')
  assert(dsh.repairContext && dsh.repairContext.scope === 'blocking' && dsh.repairContext.fingerprint, 'repairContext 带 scope/fingerprint')
  const fingerprint = dshRepairFingerprint({
    runId: r.run.run_id, chapterId: 1, failureCode: 'REDLINE_HITS', inputHash: sha256(T3_REDLINE_MAJOR_PROSE), proposalHash: '',
  })
  const proseStep = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(proseStep.detail.repairs_used, 1, 'repairs_used=1')
  assertEqual(proseStep.detail.dsh_repair_attempts, 1, 'dsh_repair_attempts=1')
  assertEqual(proseStep.detail.dsh_attempted_fingerprints.length, 1, 'attempted 指纹 1 条')
  assertEqual(proseStep.detail.dsh_attempted_fingerprints[0], fingerprint, 'attempted 指纹 = dshRepairFingerprint(...)')
  assertEqual(proseStep.detail.dsh_applied_fingerprints.length, 1, 'applied 指纹 1 条')
  assertEqual(proseStep.detail.dsh_applied_fingerprints[0], fingerprint, 'applied 指纹一致')
  assertEqual(proseStep.detail.advisory_repair_used, false, '无建议修复')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  for (const code of ['QUALITY_REPAIR_REQUESTED', 'DSH_REPAIR_REQUESTED', 'DSH_REPAIR_APPLIED']) {
    assert(decisions.includes(code), `决策必须有 ${code}`)
  }
  assert(!decisions.includes('DSH_REPAIR_FAILED') && !decisions.includes('DSH_REPAIR_REJECTED'), '成功路径不得记 FAILED/REJECTED')
  const usage = r.store.listUsage(r.run.run_id)
  const dshUsage = usage.find((u) => u.stage === 'DSH_REPAIR')
  assert(dshUsage, 'DSH 调用进 usage 账本')
  assertEqual(dshUsage.success, true, 'usage success=true')
  assertEqual(dshUsage.usage_available, false, 'usage_available=false')
  assertEqual(dshUsage.usage_unknown_reason, 'PROVIDER_NO_USAGE', 'usage_unknown_reason')
  assertEqual(dshUsage.actual_cost_micros, null, 'actual 为空（实际费用未知）')
  assert(Number(dshUsage.estimated_cost_micros) > 0, `estimated 预占估算为正（实际 ${dshUsage.estimated_cost_micros}）`)
  assertEqual(dshUsage.error_code, 'USAGE_UNAVAILABLE', 'error_code=USAGE_UNAVAILABLE')
  assertEqual(dshUsage.channel, 'dsh', 'channel=dsh')
  assertEqual(dshUsage.model, 'deepseek-flash', 'model=deepseek-flash')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '总调用 = 蓝图 + 正文 + DSH + 提案')
  assertEqual(r.seen.scanCalls.length, 2, '修复后重跑红线扫描')
  assertEqual(r.seen.continuityCalls.length, 2, '修复后重跑连续性')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'auto_fix.attempts=1')
  assertEqual(commit.detail.auto_fix.dsh_attempts, 1, 'auto_fix.dsh_attempts=1')
  assertEqual(commit.detail.auto_fix.resolved_codes.join(','), 'REDLINE_HITS', 'resolved_codes')
  assertEqual(commit.detail.auto_fix.remaining_codes.length, 0, 'remaining 空')
  return 'DSH 1 次修复成功，0 次模型修复，usage 估算记账'
})

await checkAsync('H4 DSH 非法 JSON / 跨作品信封错 / 调用失败（HARNESS_BUSY/超时）→ REJECTED/FAILED 并回退模型同轮修复', async () => {
  const cases = [
    { name: 'DSH 非法 JSON', dsh: () => ({ text: '不是 JSON', usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }), expect: 'DSH_REPAIR_REJECTED' },
    { name: 'DSH 信封 chapter_id 错（跨作品）', dsh: (args) => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 999, text: SAFE_PROSE }), usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }), expect: 'DSH_REPAIR_REJECTED' },
    { name: 'DSH 信封 run_id 错（跨作品）', dsh: () => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: 'run-other', chapter_id: 1, text: SAFE_PROSE }), usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }), expect: 'DSH_REPAIR_REJECTED' },
    // NR-08：DSH 通道不可用/槽满/开关关闭 = 根本没发起调用 → 不写 usage、不占次数/预算、不计尝试次数、不记 FAILED
    { name: 'DSH 并发槽满 HARNESS_BUSY', dsh: () => { const e = new Error('harness 并发槽已满'); e.code = 'HARNESS_BUSY'; throw e }, expect: null, unavailable: true },
    { name: 'DSH 未安装 HARNESS_UNAVAILABLE', dsh: () => { const e = new Error('not found dsh'); e.code = 'HARNESS_UNAVAILABLE'; throw e }, expect: null, unavailable: true },
    { name: 'DSH 超时 HARNESS_TIMEOUT', dsh: () => { const e = new Error('harness 修复超时'); e.code = 'HARNESS_TIMEOUT'; throw e }, expect: 'DSH_REPAIR_FAILED' },
  ]
  for (const c of cases) {
    let proseCall = 0
    const r = await t3Setup({
      prose: ({ call }) => { proseCall = call; return call === 1 ? T3_REDLINE_MAJOR_PROSE : SAFE_PROSE },
      scanRedlines: t3RedlineScan,
      continuityCheck: t3ContinuityPass,
      dshHandler: c.dsh,
    })
    assertEqual(r.final.status, 'EXPORT_READY', `${c.name}：回退模型修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
    const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
    assert(decisions.includes('DSH_REPAIR_REQUESTED'), `${c.name}：必须记 DSH_REPAIR_REQUESTED`)
    if (c.expect) assert(decisions.includes(c.expect), `${c.name}：必须记 ${c.expect}（实际 ${JSON.stringify(decisions)}）`)
    assert(!decisions.includes('DSH_REPAIR_APPLIED'), `${c.name}：不得记 DSH_REPAIR_APPLIED`)
    assertEqual(r.seen.dshCalls.length, 1, `${c.name}：DSH 调用尝试 1 次`)
    assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 1, `${c.name}：模型回退恰好 1 次`)
    assertEqual(proseCall, 2, `${c.name}：模型修复返回 SAFE_PROSE`)
    const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
    assertEqual(step.detail.repairs_used, 1, `${c.name}：repairs_used=1（共享一轮）`)
    const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
    assertEqual(commit.detail.auto_fix.resolved_codes.join(','), 'REDLINE_HITS', `${c.name}：最终自动修复生效`)
    if (c.unavailable) {
      assert(!decisions.includes('DSH_REPAIR_FAILED') && !decisions.includes('DSH_REPAIR_REJECTED'), `${c.name}：DSH 未发起调用不得记 FAILED/REJECTED（实际 ${JSON.stringify(decisions)}）`)
      assertEqual(step.detail.dsh_repair_attempts, 0, `${c.name}：dsh_repair_attempts=0（没发起调用）`)
      assertEqual(step.detail.dsh_attempted_fingerprints.length, 0, `${c.name}：attempted 指纹 0 条（不消耗同指纹机会）`)
      assertEqual(r.store.listUsage(r.run.run_id).filter((x) => x.stage === 'DSH_REPAIR').length, 0, `${c.name}：不写 DSH usage 行（不白耗额度/次数）`)
      assertEqual(r.store.countCalls(r.run.run_id), 4, `${c.name}：调用 = 蓝图+正文+模型修复+提案（无 DSH 调用）`)
    } else {
      assertEqual(step.detail.dsh_repair_attempts, 1, `${c.name}：dsh_repair_attempts=1`)
      assertEqual(step.detail.dsh_attempted_fingerprints.length, 1, `${c.name}：attempted 指纹 1 条`)
      assertEqual(r.store.countCalls(r.run.run_id), 5, `${c.name}：调用 = 蓝图+正文+DSH+模型修复+提案`)
      if (c.expect === 'DSH_REPAIR_FAILED') {
        const u = r.store.listUsage(r.run.run_id).find((x) => x.stage === 'DSH_REPAIR')
        assert(u && u.success === false, `${c.name}：DSH 失败也记 usage 行`)
        assertEqual(u.channel, 'dsh', `${c.name}：失败 usage channel=dsh`)
        assertEqual(u.model, 'deepseek-flash', `${c.name}：失败 usage 按基准模型`)
      }
    }
    assertEqual(step.detail.dsh_applied_fingerprints.length, 0, `${c.name}：applied 指纹 0 条`)
  }
  return '6 种 DSH 失败形态均同轮回退模型 1 次并完成；其中 2 种通道不可用不记账不占次数'
})

await checkAsync('H5 DSH 门禁类错误/取消不回落模型：API_CALL_LIMIT_REACHED / BUDGET_REACHED / AbortError', async () => {
  // ① 次数闸门：蓝图+正文已用 2 次，上限 2 → DSH 修复调用被前置门禁拦住，不回退模型
  let proseCallA = 0
  const byLimit = await t3Setup({
    prose: ({ call }) => { proseCallA = call; return T3_REDLINE_MAJOR_PROSE },
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: () => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: 'x', chapter_id: 1, text: SAFE_PROSE }), usage: null, model: 'deepseek-flash', channel: 'dsh' }),
    apiCallLimit: 2,
  })
  assertEqual(byLimit.final.status, 'BLOCKED', '次数闸门：必须 BLOCKED')
  assertEqual(byLimit.final.failure_code, 'API_CALL_LIMIT_REACHED', '次数闸门：失败码')
  assertEqual(byLimit.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '次数闸门：不得回退模型修复')
  assertEqual(byLimit.seen.dshCalls.length, 0, '次数闸门：callDshRepair 未被调用')
  assertEqual(proseCallA, 1, '次数闸门：只做过 1 次正文生成')
  assertEqual(byLimit.store.countCalls(byLimit.run.run_id), 2, '次数闸门：usage 停在第 2 次')
  const d1 = byLimit.store.listDecisions(byLimit.run.run_id).map((d) => d.decision)
  assert(d1.includes('DSH_REPAIR_REQUESTED'), '次数闸门：已记录 DSH_REPAIR_REQUESTED')
  assert(!d1.includes('DSH_REPAIR_FAILED') && !d1.includes('DSH_REPAIR_REJECTED'), '次数闸门：门禁错误不得记成 DSH 失败/拒绝')
  assertEqual(byLimit.state.committed.length, 0, '次数闸门：不得提交')
  // ② 预算闸门：预算只够蓝图+正文，DSH 修复预占超预算 → BUDGET_REACHED，不回落模型
  const byBudget = await t3Setup({
    prose: () => T3_REDLINE_MAJOR_PROSE,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: () => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: 'x', chapter_id: 1, text: SAFE_PROSE }), usage: null, model: 'deepseek-flash', channel: 'dsh' }),
    budgetMicros: 12_000,
  })
  assertEqual(byBudget.final.status, 'BLOCKED', `预算闸门：必须 BLOCKED（实际 ${byBudget.final.status}:${byBudget.final.failure_code || ''}）`)
  assertEqual(byBudget.final.failure_code, 'BUDGET_REACHED', '预算闸门：失败码')
  assertEqual(byBudget.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '预算闸门：不得回退模型修复')
  assertEqual(byBudget.seen.dshCalls.length, 0, '预算闸门：callDshRepair 未被调用')
  assertEqual(byBudget.store.countCalls(byBudget.run.run_id), 2, '预算闸门：usage 停在正文生成')
  // ③ 取消：DSH 抛 AbortError → 原样透传（CANCELLED），不记 DSH_REPAIR_FAILED、不回落模型
  const cancelled = await t3Setup({
    prose: () => T3_REDLINE_MAJOR_PROSE,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e },
  })
  assertEqual(cancelled.final.status, 'CANCELLED', `取消：应按取消结束（实际 ${cancelled.final.status}:${cancelled.final.failure_code || ''}）`)
  assertEqual(cancelled.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '取消：不得回落模型修复')
  assertEqual(cancelled.seen.dshCalls.length, 1, '取消：DSH 调用已发生')
  const d3 = cancelled.store.listDecisions(cancelled.run.run_id).map((d) => d.decision)
  assert(d3.includes('DSH_REPAIR_REQUESTED'), '取消：已请求')
  assert(!d3.includes('DSH_REPAIR_FAILED'), '取消：不得把取消记成修复失败')
  assertEqual(cancelled.state.committed.length, 0, '取消：0 提交')
  assertEqual(cancelled.store.listUsage(cancelled.run.run_id).find((u) => u.stage === 'DSH_REPAIR').success, false, '取消：DSH 调用仍记失败 usage 行')
  return 'API 次数/预算门禁不回落；AbortError 透传为 CANCELLED 且不记修复失败'
})

await checkAsync('H6 同指纹每章只调一次 DSH：DSH 被拒后回退模型；第二轮同指纹跳过 DSH → 达上限风格例外提交', async () => {
  let proseCall = 0
  const r = await t3Setup({
    prose: ({ call }) => { proseCall = call; return T3_HEAVY_DIALOGUE },
    continuityCheck: t3ContinuityPass,
    dshHandler: () => ({ text: '不是 JSON', usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }),
  })
  assertEqual(r.final.status, 'EXPORT_READY', `带风格例外提交（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.seen.dshCalls.length, 1, '同指纹只调 DSH 1 次（第二轮指纹已在 attempted 中）')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 2, '两轮修复都回退模型（max_repairs=2）')
  assertEqual(proseCall, 3, '正文 1 次 + 模型修复 2 次')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.repairs_used, 2, 'repairs_used=2（共享预算）')
  assertEqual(step.detail.dsh_repair_attempts, 1, 'dsh_repair_attempts=1')
  assertEqual(step.detail.dsh_attempted_fingerprints.length, 1, 'attempted 指纹 1 条')
  assertEqual(step.detail.dsh_applied_fingerprints.length, 0, 'applied 指纹 0 条')
  assertEqual(step.detail.advisory_repair_used, false, '无建议项，未触发建议修复')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('DSH_REPAIR_REQUESTED') && decisions.includes('DSH_REPAIR_REJECTED'), '决策记 DSH_REQUESTED + REJECTED')
  assert(!decisions.includes('DSH_REPAIR_APPLIED'), '未通过校验不得记 APPLIED')
  assert(decisions.includes('COMMIT_WITH_STYLE_EXCEPTION'), '达上限风格例外提交决策')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.quality_exception, 'style_only', 'quality_exception=style_only')
  assertEqual(commit.detail.style_exception_codes.join(','), 'DIALOGUE_OVERLOAD', 'style_exception_codes')
  assertEqual(commit.detail.auto_fix.attempts, 2, 'auto_fix.attempts=2')
  assertEqual(commit.detail.auto_fix.dsh_attempts, 1, 'auto_fix.dsh_attempts=1')
  assertEqual(commit.detail.auto_fix.exception_codes.join(','), 'DIALOGUE_OVERLOAD', 'exception_codes')
  assertEqual(commit.detail.auto_fix.remaining_codes.length, 0, 'remaining_codes 为空（例外码不混入 remaining）')
  assertEqual(commit.detail.auto_fix.resolved_codes.length, 0, 'resolved_codes 为空（阻断未修好）')
  assertEqual(r.store.countCalls(r.run.run_id), 6, '调用 = 蓝图+正文+DSH(拒)+模型修复×2+提案')
  return 'DSH 同指纹 1 次 → 模型 2 轮 → 风格例外提交'
})

await checkAsync('H7 建议修复：4 条 minor 自动修一次（模型回退）→ 复验清零 → COMMIT auto_fix resolved_codes 4 条', async () => {
  let proseCall = 0
  const r = await t3Setup({
    prose: ({ call }) => { proseCall = call; return call === 1 ? T3_FOUR_MINOR_PROSE : SAFE_PROSE },
    targetWords: 300,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r.final.status, 'EXPORT_READY', `建议修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文提交')
  assertEqual(r.state.committed[0].chars, SAFE_PROSE.length, '提交建议修复后的正文')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 1, '建议修复模型调用 1 次')
  assertEqual(proseCall, 2, '正文 1 次 + 建议修复 1 次')
  const repairPrompt = r.seen.modelCalls.find((x) => x.stage === 'REPAIRING').prompt
  assert(repairPrompt.includes('篇幅超长') && !repairPrompt.includes('篇幅不足'), '建议修复提示词含超长压缩指令且不混入扩写')
  assert(repairPrompt.includes('对话过载') && repairPrompt.includes('红线词必须消失') && repairPrompt.includes('惯性词过量'), '建议修复提示词覆盖 4 类问题的定向指令')
  assert(repairPrompt.includes('篇幅必须控制在 180–540 字之间（硬上限 540 字）'), '篇幅区间（300 字目标 → 180–540）')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.repairs_used, 1, 'repairs_used=1')
  assertEqual(step.detail.advisory_repair_used, true, 'advisory_repair_used=true')
  assertEqual(step.detail.dsh_repair_attempts, 0, '无 DSH')
  assertEqual(r.seen.drafts.length, 2, '初始草稿 + 建议修复草稿')
  assertEqual(r.seen.drafts[1].reason, 'advisory_repair', '建议修复草稿 reason=advisory_repair')
  assertEqual(step.detail.draft_id, r.seen.drafts[1].draft_id, 'PROSE_GENERATION 指向新草稿')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(!decisions.includes('QUALITY_REPAIR_REQUESTED'), '首次门禁通过：不得记阻断修复请求')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_REQUESTED'), '必须记 ADVISORY_REQUESTED')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_APPLIED'), '必须记 ADVISORY_APPLIED')
  assert(!decisions.includes('QUALITY_ADVISORY_REPAIR_REVERTED') && !decisions.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '无回滚、无残留')
  assertEqual(r.seen.scanCalls.length, 2, '建议修复后重跑红线扫描')
  assertEqual(r.seen.continuityCalls.length, 2, '建议修复后重跑连续性')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.quality_exception, '', 'quality_exception 空串')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'attempts=1')
  assertEqual(commit.detail.auto_fix.dsh_attempts, 0, 'dsh_attempts=0')
  assertEqual(commit.detail.auto_fix.resolved_codes.join(','), 'DIALOGUE_HEAVY,OVERSHOOTS_TARGET,REDLINE_HITS,TIC_OVERUSE', 'resolved_codes 4 条（排序）')
  assertEqual(commit.detail.auto_fix.remaining_codes.length, 0, 'remaining 空')
  assertEqual(commit.detail.auto_fix.exception_codes.length, 0, 'exception 空')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '调用 = 蓝图+正文+建议修复+提案')
  return '4 条 minor 一次建议修复后清零，resolved_codes 4 条'
})

await checkAsync('H8 建议修复变差 → 回滚原稿与旧 draft_id（新草稿保留为未应用历史、决策 REVERTED、以原稿复验）', async () => {
  // ① 修复引入阻断（返回"短。"→ TOO_SHORT_TO_COMMIT critical）→ 回滚
  const r1 = await t3Setup({
    prose: ({ call }) => (call === 1 ? T3_TIC_PROSE : '短。'),
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r1.final.status, 'EXPORT_READY', `回滚后应正常提交（实际 ${r1.final.status}:${r1.final.failure_code || ''}）`)
  assertEqual(r1.state.committed.length, 1, '正文提交')
  assertEqual(r1.state.committed[0].chars, T3_TIC_PROSE.length, '提交的是回滚后的原稿（不是"短。"）')
  const step1 = r1.store.getStep(r1.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step1.detail.draft_id, 1, 'PROSE_GENERATION 恢复旧 draft_id=1')
  assertEqual(step1.detail.chars, T3_TIC_PROSE.replace(/\s+/g, '').length, '恢复原稿字数')
  assertEqual(step1.detail.repairs_used, 1, '保留 repairs_used=1')
  assertEqual(step1.detail.advisory_repair_used, true, '保留 advisory_repair_used=true')
  assertEqual(r1.seen.drafts.length, 2, '新草稿保留为未应用历史（不删除）')
  assertEqual(r1.seen.drafts[1].reason, 'advisory_repair', '新草稿 reason=advisory_repair')
  assertEqual(r1.seen.drafts[1].text, '短。', '新草稿内容保留')
  assertEqual(r1.seen.scanCalls.length, 3, '红线扫描：首检 + 复验 + 回滚后以原稿重跑 = 3 次')
  assertEqual(r1.seen.continuityCalls.length, 3, '连续性：首检 + 复验 + 回滚后重跑 = 3 次')
  const d1 = r1.store.listDecisions(r1.run.run_id).map((d) => d.decision)
  assert(d1.includes('QUALITY_ADVISORY_REPAIR_REQUESTED'), '记 ADVISORY_REQUESTED')
  assert(d1.includes('QUALITY_ADVISORY_REPAIR_REVERTED'), '记 ADVISORY_REVERTED')
  assert(!d1.includes('QUALITY_ADVISORY_REPAIR_APPLIED'), '不得记 APPLIED')
  assert(d1.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '残留建议项记 REMAINING（不阻断）')
  const c1 = r1.store.getStep(r1.run.run_id, 1, 'COMMIT')
  assertEqual(c1.detail.draft_id, 1, 'COMMIT 绑定旧草稿 draft#1')
  assertEqual(c1.detail.auto_fix.attempts, 1, 'attempts=1')
  assertEqual(c1.detail.auto_fix.resolved_codes.length, 0, 'resolved_codes 空（TIC_OVERUSE 仍在）')
  assertEqual(c1.detail.auto_fix.remaining_codes.join(','), 'TIC_OVERUSE', 'remaining_codes=[TIC_OVERUSE]')
  assertEqual(c1.detail.quality_exception, '', 'quality_exception 空串')
  // ② 修复未引入阻断但目标字数偏离度变大 → 同样回滚
  const r2 = await t3Setup({
    prose: ({ call }) => (call === 1 ? T3_TIC_PROSE : gFillerProse(1500)),
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r2.final.status, 'EXPORT_READY', `偏离度变差回滚后应正常提交（实际 ${r2.final.status}:${r2.final.failure_code || ''}）`)
  assertEqual(r2.state.committed[0].chars, T3_TIC_PROSE.length, '回滚回原稿')
  assertEqual(r2.store.getStep(r2.run.run_id, 1, 'COMMIT').detail.draft_id, 1, 'COMMIT 用旧 draft_id')
  assert(r2.store.listDecisions(r2.run.run_id).some((d) => d.decision === 'QUALITY_ADVISORY_REPAIR_REVERTED' && /偏离度/.test(d.reason)), 'REVERTED 理由写明偏离度变大')
  assertEqual(r2.seen.drafts.length, 2, '新草稿保留')
  return '引入阻断/偏离度变大两种变差都回滚原稿与旧 draft_id，新草稿保留'
})

await checkAsync('H9 风格例外 + 残留建议项：达上限带例外提交；建议修复因预算用尽记 SKIPPED，例外码/残留码分别落 auto_fix', async () => {
  const r = await t3Setup({
    prose: () => T3_HEAVY_WITH_TIC,
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r.final.status, 'EXPORT_READY', `带风格例外提交（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 2, '阻断修复 2 次（达上限）')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('COMMIT_WITH_STYLE_EXCEPTION'), '风格例外决策')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_SKIPPED'), '预算用尽时记 ADVISORY_SKIPPED（不调用）')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '残留建议项记 ADVISORY_REMAINING')
  assert(!decisions.includes('QUALITY_ADVISORY_REPAIR_REQUESTED'), '预算用尽不得发起建议修复')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.quality_exception, 'style_only', 'quality_exception=style_only')
  assertEqual(commit.detail.style_exception_codes.join(','), 'DIALOGUE_OVERLOAD', 'style_exception_codes=[DIALOGUE_OVERLOAD]')
  assertEqual(commit.detail.auto_fix.attempts, 2, 'attempts=2')
  assertEqual(commit.detail.auto_fix.exception_codes.join(','), 'DIALOGUE_OVERLOAD', 'exception_codes=[DIALOGUE_OVERLOAD]')
  assertEqual(commit.detail.auto_fix.remaining_codes.join(','), 'TIC_OVERUSE', 'remaining_codes=[TIC_OVERUSE]')
  assert(!commit.detail.auto_fix.remaining_codes.includes('DIALOGUE_OVERLOAD'), '例外码不得混入 remaining_codes')
  assertEqual(commit.detail.auto_fix.resolved_codes.length, 0, 'resolved_codes 空')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.advisory_repair_used, false, '未使用建议修复')
  return '风格例外提交 + SKIPPED/REMAINING，auto_fix 区分 exception 与 remaining'
})

await checkAsync('H10 auto_repair=false：阻断/建议项都不发起修复调用（0 修复调用、0 DSH）', async () => {
  const blocked = await t3Setup({
    prose: () => T3_REDLINE_MAJOR_PROSE,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    flags: { auto_repair: false },
    dshHandler: () => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: 'x', chapter_id: 1, text: SAFE_PROSE }), usage: null, model: 'deepseek-flash', channel: 'dsh' }),
  })
  assertEqual(blocked.final.status, 'BLOCKED', '阻断口径：必须 BLOCKED')
  assertEqual(blocked.final.failure_code, 'QUALITY_GATE_FAILED', '阻断口径：失败码')
  assertEqual(blocked.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '阻断口径：0 次模型修复调用')
  assertEqual(blocked.seen.dshCalls.length, 0, '阻断口径：0 次 DSH 调用')
  assertEqual(blocked.store.countCalls(blocked.run.run_id), 2, '阻断口径：只有蓝图+正文 2 次调用')
  assertEqual(blocked.state.committed.length, 0, '阻断口径：0 提交')
  const advisory = await t3Setup({
    prose: () => T3_FOUR_MINOR_PROSE,
    targetWords: 300,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    flags: { auto_repair: false },
    dshHandler: () => ({ text: JSON.stringify({ kind: 'prose_repair', run_id: 'x', chapter_id: 1, text: SAFE_PROSE }), usage: null, model: 'deepseek-flash', channel: 'dsh' }),
  })
  assertEqual(advisory.final.status, 'EXPORT_READY', `建议口径：应正常提交（实际 ${advisory.final.status}:${advisory.final.failure_code || ''}）`)
  assertEqual(advisory.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '建议口径：0 次修复调用')
  assertEqual(advisory.seen.dshCalls.length, 0, '建议口径：0 次 DSH 调用')
  assertEqual(advisory.state.committed.length, 1, '建议口径：正文提交')
  assertEqual(advisory.state.committed[0].chars, T3_FOUR_MINOR_PROSE.length, '提交原稿（不裁剪、不改写）')
  const d = advisory.store.listDecisions(advisory.run.run_id).map((x) => x.decision)
  assert(d.includes('QUALITY_ADVISORY_REPAIR_SKIPPED'), '建议口径：记 ADVISORY_SKIPPED')
  assert(d.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '建议口径：记 ADVISORY_REMAINING')
  assert(!d.includes('QUALITY_ADVISORY_REPAIR_REQUESTED'), '建议口径：不得发起建议修复')
  const commit = advisory.store.getStep(advisory.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.auto_fix.attempts, 0, '建议口径：attempts=0')
  assertEqual(commit.detail.auto_fix.resolved_codes.length, 0, '建议口径：resolved 空')
  assertEqual(commit.detail.auto_fix.remaining_codes.join(','), 'DIALOGUE_HEAVY,OVERSHOOTS_TARGET,REDLINE_HITS,TIC_OVERUSE', '建议口径：4 条残留如实列出')
  assertEqual(advisory.store.countCalls(advisory.run.run_id), 3, '建议口径：调用 = 蓝图+正文+提案')
  return 'auto_repair=false：0 修复/DSH 调用；阻断 BLOCKED、建议项保留并如实记残留'
})

await checkAsync('H11 连续性告警（chapter_length_over）映射为 minor CONTINUITY_WARNING（带 upper）→ 建议修复按更严格上限 750 改写 → 清零', async () => {
  // ① 映射形状与去重：预算为 0 时 QUALITY_CHECK 明细保留首次门禁 issues
  const mapped = await t3Setup({
    prose: () => gFillerProse(1250),
    continuityCheck: t3ContinuityLength(750, 750),
    flags: { max_repairs_per_chapter: 0 },
  })
  assertEqual(mapped.final.status, 'EXPORT_READY', `映射口径：应完成（实际 ${mapped.final.status}:${mapped.final.failure_code || ''}）`)
  const qMapped = mapped.store.getStep(mapped.run.run_id, 1, 'QUALITY_CHECK')
  const mappedWarnings = (qMapped.detail.issues || []).filter((i) => i.code === 'CONTINUITY_WARNING')
  assertEqual(mappedWarnings.length, 1, 'CONTINUITY_WARNING 只映射 1 条（不重复加）')
  assertEqual(mappedWarnings[0].severity, 'minor', '映射项 severity=minor')
  assertEqual(mappedWarnings[0].finding_code, 'chapter_length_over', '映射项 finding_code=chapter_length_over')
  assertEqual(mappedWarnings[0].upper, 750, '映射项 upper 来自 finding.evidence.upper')
  assert(String(mappedWarnings[0].message).startsWith('连续性告警：'), '映射项 message 以「连续性告警：」开头')
  assert((qMapped.detail.issues || []).some((i) => i.code === 'OVERSHOOTS_TARGET' && i.severity === 'minor'), '同时含 OVERSHOOTS_TARGET minor')
  const mappedDecisions = mapped.store.listDecisions(mapped.run.run_id).map((d) => d.decision)
  assert(mappedDecisions.includes('QUALITY_ADVISORY_REPAIR_SKIPPED'), '预算为 0：记 ADVISORY_SKIPPED')
  assert(mappedDecisions.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '记 ADVISORY_REMAINING')
  const mappedCommit = mapped.store.getStep(mapped.run.run_id, 1, 'COMMIT')
  assertEqual(mappedCommit.detail.auto_fix.attempts, 0, '预算 0：attempts=0')
  assertEqual(mappedCommit.detail.auto_fix.remaining_codes.join(','), 'CONTINUITY_WARNING,OVERSHOOTS_TARGET', 'remaining_codes 两条')
  // ② 默认预算：建议修复提示词按更严格上限 750 改写，复验通过后清零
  let proseCall = 0
  const fixed = await t3Setup({
    prose: ({ call }) => { proseCall = call; return call === 1 ? gFillerProse(1250) : SAFE_PROSE },
    continuityCheck: t3ContinuityLength(750, 750),
  })
  assertEqual(fixed.final.status, 'EXPORT_READY', `建议修复后应完成（实际 ${fixed.final.status}:${fixed.final.failure_code || ''}）`)
  assertEqual(fixed.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 1, '建议修复模型调用 1 次')
  assertEqual(proseCall, 2, '正文 1 次 + 建议修复 1 次')
  const prompt = fixed.seen.modelCalls.find((x) => x.stage === 'REPAIRING').prompt
  assert(prompt.includes('篇幅必须控制在 360–750 字之间（硬上限 750 字）'), `连续性上限 750 必须压过质量上限 1080（实际：${prompt.split('\n').find((l) => l.includes('篇幅必须控制'))}）`)
  assert(prompt.includes('篇幅超长') && prompt.includes('删掉重复的盘算') && prompt.includes('章末钩子'), '长度类 CONTINUITY_WARNING 必须触发压缩指令')
  const fixedDecisions = fixed.store.listDecisions(fixed.run.run_id).map((d) => d.decision)
  assert(fixedDecisions.includes('QUALITY_ADVISORY_REPAIR_APPLIED'), '建议修复生效')
  assertEqual(fixed.store.getStep(fixed.run.run_id, 1, 'COMMIT').detail.auto_fix.resolved_codes.join(','), 'CONTINUITY_WARNING,OVERSHOOTS_TARGET', '两条建议项清零')
  assertEqual(fixed.store.getStep(fixed.run.run_id, 1, 'PROSE_GENERATION').detail.advisory_repair_used, true, 'advisory_repair_used=true')
  // ③ 已有笼统 CONTINUITY_WARNING 时补全字段而不重复加（连续性 fail + warning finding）
  const dedupe = await t3Setup({
    prose: () => SAFE_PROSE,
    continuityCheck: () => ({
      status: 'fail', ok: false, checked: ['chapter_length'],
      findings: [{ code: 'chapter_length_over', severity: 'warning', message: '篇幅超上限', evidence: { upper: 750 } }],
    }),
    flags: { max_repairs_per_chapter: 0 },
  })
  assertEqual(dedupe.final.status, 'BLOCKED', '去重口径：不可修 continuity fail 停在 BLOCKED')
  const qDedupe = dedupe.store.getStep(dedupe.run.run_id, 1, 'QUALITY_CHECK')
  const dedupeWarnings = (qDedupe.detail.issues || []).filter((i) => i.code === 'CONTINUITY_WARNING')
  assertEqual(dedupeWarnings.length, 1, '已有笼统告警时不重复加')
  assertEqual(dedupeWarnings[0].finding_code, 'chapter_length_over', '笼统告警补全 finding_code')
  assertEqual(dedupeWarnings[0].upper, 750, '笼统告警补全 upper')
  assert((qDedupe.detail.issues || []).some((i) => i.code === 'CONTINUITY_CRITICAL' && i.severity === 'critical'), '提升的 CONTINUITY_CRITICAL 仍在')
  return '告警映射/去重/上限 750 进提示词/建议修复清零均符合'
})

await checkAsync('H12 不可改写阻断（BLUEPRINT_AS_PROSE）→ 直接 BLOCKED QUALITY_GATE_FAILED，不再发起第二轮修复', async () => {
  let proseCall = 0
  const r = await t3Setup({
    prose: ({ call }) => { proseCall = call; return call === 1 ? T3_REDLINE_MAJOR_PROSE : '{"beats":["a","b"],"goal":"x"}' },
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
  })
  assertEqual(r.final.status, 'BLOCKED', `必须 BLOCKED（实际 ${r.final.status}）`)
  assertEqual(r.final.failure_code, 'QUALITY_GATE_FAILED', '失败码')
  assert(String(r.final.failure_message || '').includes('不可自动修复'), `文案说明不可自动修复（实际 ${r.final.failure_message}）`)
  assert(String(r.final.failure_message || '').includes('BLUEPRINT_AS_PROSE'), '文案点名 BLUEPRINT_AS_PROSE')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 1, '只发起 1 轮修复（第二轮前就停）')
  assertEqual(r.store.listDecisions(r.run.run_id).filter((d) => d.decision === 'QUALITY_REPAIR_REQUESTED').length, 1, '只记 1 次修复请求')
  assertEqual(proseCall, 2, '正文 + 修复各 1 次')
  assertEqual(r.state.committed.length, 0, '不得提交')
  return '修复稿变蓝图 → 识别为不可改写阻断 → 直接停，不烧第二轮修复'
})

await checkAsync('H13 建议修复 DSH 成功：0 次模型修复；共享 repairs_used；DSH 指纹与 usage 记账', async () => {
  let proseCall = 0
  const r = await t3Setup({
    prose: ({ call }) => { proseCall = call; return call === 1 ? T3_FOUR_MINOR_PROSE : SAFE_PROSE },
    targetWords: 300,
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: (args) => ({
      text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 1, text: SAFE_PROSE }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh (readonly repair)',
    }),
  })
  assertEqual(r.final.status, 'EXPORT_READY', `应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.seen.dshCalls.length, 1, 'DSH 调用 1 次')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, 'DSH 成功后不得回退模型修复')
  assertEqual(proseCall, 1, '建议修复走 DSH 时模型侧只做正文生成')
  const dsh = r.seen.dshCalls[0]
  assertEqual(dsh.repairContext?.scope, 'advisory', 'repairContext.scope=advisory')
  assertEqual(dsh.stage, 'DSH_REPAIR', 'DSH stage')
  assertEqual(dsh.repairKind, 'prose_repair', 'DSH repairKind')
  assert(dsh.prompt.includes('篇幅超长') && dsh.prompt.includes('对话过载'), 'DSH 建议修复提示词带定向指令')
  assert(dsh.prompt.includes('180–540 字之间') && dsh.prompt.includes('540 字为硬上限'), 'DSH 建议修复提示词带建议区间')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.repairs_used, 1, 'repairs_used=1（共享预算）')
  assertEqual(step.detail.advisory_repair_used, true, 'advisory_repair_used=true')
  assertEqual(step.detail.dsh_repair_attempts, 1, 'dsh_repair_attempts=1')
  assertEqual(step.detail.dsh_attempted_fingerprints.length, 1, 'attempted 指纹 1 条')
  assertEqual(step.detail.dsh_applied_fingerprints.length, 1, 'applied 指纹 1 条')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  for (const code of ['QUALITY_ADVISORY_REPAIR_REQUESTED', 'DSH_REPAIR_REQUESTED', 'DSH_REPAIR_APPLIED', 'QUALITY_ADVISORY_REPAIR_APPLIED']) {
    assert(decisions.includes(code), `决策必须有 ${code}`)
  }
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'attempts=1')
  assertEqual(commit.detail.auto_fix.dsh_attempts, 1, 'dsh_attempts=1')
  assertEqual(commit.detail.auto_fix.resolved_codes.join(','), 'DIALOGUE_HEAVY,OVERSHOOTS_TARGET,REDLINE_HITS,TIC_OVERUSE', 'resolved_codes 4 条')
  const dshUsage = r.store.listUsage(r.run.run_id).find((u) => u.stage === 'DSH_REPAIR')
  assert(dshUsage && dshUsage.usage_available === false && dshUsage.actual_cost_micros === null && Number(dshUsage.estimated_cost_micros) > 0, 'DSH usage 未知按估算记账')
  assertEqual(r.store.countCalls(r.run.run_id), 4, '调用 = 蓝图+正文+DSH+提案')
  return '建议修复 DSH 成功，共享 repairs_used=1，0 模型修复'
})

await checkAsync('H14 建议修复两条路都没产出合法正文 → SKIPPED（不阻断、保留原稿、计数落库）', async () => {
  const r = await t3Setup({
    prose: () => T3_TIC_PROSE,
    continuityCheck: t3ContinuityPass,
    dshHandler: () => ({ text: '不是 JSON', usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh' }),
    modelHandler: async (args) => {
      if (args.stage === 'REPAIRING') return { text: '', usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
      return undefined
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `SKIPPED 不应阻断（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文照常提交')
  assertEqual(r.state.committed[0].chars, T3_TIC_PROSE.length, '提交原稿（不裁剪、不改写）')
  assertEqual(r.seen.dshCalls.length, 1, 'DSH 尝试 1 次（被拒）')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 2, '模型回退尝试 low + off 共 2 次均为空')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(decisions.includes('DSH_REPAIR_REJECTED'), 'DSH 非法 JSON 记 REJECTED')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_SKIPPED'), '无可用正文记 ADVISORY_SKIPPED')
  assert(decisions.includes('QUALITY_ADVISORY_REPAIR_REMAINING'), '残留建议项记 REMAINING')
  assert(!decisions.includes('QUALITY_ADVISORY_REPAIR_APPLIED'), '不得记 APPLIED')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.repairs_used, 1, 'repairs_used=1（尝试过一轮，预算已消耗）')
  assertEqual(step.detail.advisory_repair_used, true, 'advisory_repair_used=true')
  assertEqual(step.detail.dsh_repair_attempts, 1, 'dsh_repair_attempts=1')
  assertEqual(step.detail.draft_id, 1, '仍指向原草稿')
  assertEqual(r.seen.drafts.length, 1, '未产出合法正文：不新增草稿')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'attempts=1')
  assertEqual(commit.detail.auto_fix.resolved_codes.length, 0, 'resolved 空')
  assertEqual(commit.detail.auto_fix.remaining_codes.join(','), 'TIC_OVERUSE', 'remaining=[TIC_OVERUSE]')
  assertEqual(r.store.countCalls(r.run.run_id), 6, '调用 = 蓝图+正文+DSH+模型×2+提案')
  return '两条路都无合法正文：SKIPPED 不阻断、保留原稿、预算与计数如实落库'
})

// ── J. 2026-12-19 题材内创作权限（G3）：新提示词 / canon_changes 解析 / 原子提交 / 引擎通道 ──
check('J1 新提示词参数：题材全权 / 叙事块 / canon_changes；旧调用保持旧文案', () => {
  const narrative = { genre: '【题材块-悬疑】', rhythm: '【节奏块-允许闲笔不设配额】', threads: '【线程块-支线触点】', foreshadow: '【伏笔块-可未闭合】' }
  const genreContract = { genre: '悬疑', block: '【题材契约-悬疑】现实背景，禁止超自然；题材边界是唯一硬门槛' }
  const canonFeedback = ['作者反馈：不要把老周写成反派']
  const bpNew = buildBlueprintPrompt({
    contextText: '【作品】测试作品', chapter: { index: 6, title: '第六章', target_words: 2000, goal: '进入旧站台' },
    run: { mode: 'new' }, prev: null, mandatoryBlock: '',
    narrative, genreContract, canonFeedback, canonEnabled: true,
  })
  assert(bpNew.includes('题材边界是唯一硬门槛'), '蓝图新块必须写明题材边界是唯一硬门槛')
  assert(bpNew.includes('题材内 AI 全权'), '蓝图新块必须写明题材内全权')
  assert(bpNew.includes('"canon_changes"'), '蓝图 JSON 结构必须含 canon_changes')
  assert(bpNew.includes('1 个主线推进') && bpNew.includes('0–1 个支线触点'), '单章结构改为 1 主线推进 + 可选支线触点/闲笔')
  assert(!bpNew.includes('单章只写 1 个主场景'), '启用新口径后不再要求"单章只写 1 个主场景"')
  assert(bpNew.includes('不得提前实现后续章节的目标'), '章界约束保留')
  assert(bpNew.includes('beats 控制在 4 条以内'), 'beats 上限保留')
  assert(bpNew.includes('【题材契约-悬疑】') && bpNew.includes('【节奏块-允许闲笔不设配额】') && bpNew.includes('作者反馈：不要把老周写成反派'), '题材/叙事/反馈块必须进蓝图提示词')
  assert(!bpNew.includes('不要引入上下文里不存在的新角色/新设定'), '启用新口径后删除旧绝对禁止')
  const bpOld = buildBlueprintPrompt({ contextText: 'c', chapter: { index: 1, title: 't' }, run: { mode: 'new' } })
  assert(!bpOld.includes('canon_changes') && bpOld.includes('不要引入上下文里不存在的新角色/新设定'), '旧调用保持旧文案')

  const proseNew = buildProsePrompt({
    contextText: '【作品】测试作品', blueprint: { goal: '进入旧站台', beats: ['压票'] },
    chapter: { index: 6, title: '第六章', target_words: 2000, goal: '进入旧站台' },
    run: { mode: 'new' }, style: { narrative_style: '冷峻' }, mandatoryBlock: '',
    narrative, genreContract, canonFeedback, canonBlock: '【草稿设定变更】林川已警觉。', canonEnabled: true,
  })
  assert(proseNew.includes('题材边界是唯一硬门槛'), '正文提示词必须写明题材边界是唯一硬门槛')
  assert(proseNew.includes('自动入设定库'), '正文提示词必须写明题材内设定自动入设定库')
  assert(proseNew.includes('不得违背本次草稿设定变更块'), '正文提示词必须保护草稿设定变更块')
  assert(proseNew.includes('【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】') && proseNew.includes('林川已警觉'), 'canonBlock 进正文提示词')
  assert(!proseNew.includes('不得引入上下文中不存在的角色、设定或事实'), '删除旧绝对禁止')
  assert(proseNew.includes('网文手感与创作自由'), '网文手感块缺失')
  assert(proseNew.includes('不设字数/次数配额') && proseNew.includes('玩梗') && proseNew.includes('腹黑') && proseNew.includes('支线触点') && proseNew.includes('未闭合伏笔不是错误'), '闲笔/玩梗/腹黑/支线/伏笔口径缺失')
  assert(proseNew.includes('后续章目标禁止写入') && proseNew.includes('【反模板硬约束') && proseNew.includes('不要超过上限'), '章界/反模板/字数上限约束保留')
  assert(proseNew.includes('【题材契约-悬疑】') && proseNew.includes('【节奏块-允许闲笔不设配额】') && proseNew.includes('作者反馈：不要把老周写成反派'), '题材/叙事/反馈块必须进正文提示词')
  const proseOld = buildProsePrompt(NO_GOAL_PROSE_ARGS)
  assert(proseOld.includes('不得引入上下文中不存在的角色、设定或事实') && !proseOld.includes('网文手感与创作自由'), '旧正文提示词保持旧文案')
  const proseBlockOnly = buildProsePrompt({ ...NO_GOAL_PROSE_ARGS, canonBlock: '【草稿】主角左手受伤。' })
  assert(proseBlockOnly.includes('【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】') && proseBlockOnly.includes('主角左手受伤'), 'canonBlock 单独传入即生效')

  const wants = { events: true, memory: true }
  const propNew = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants, canonEnabled: true })
  assert(propNew.includes('抽取可以入账'), '旧首句保留')
  assert(propNew.includes('"canon_changes"') && propNew.includes('不受 events/memory 授权开关影响'), '状态抽取提示词必须要求 canon_changes 且不受授权开关限制')
  const propLimited = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants: { events: false, memory: false }, canonEnabled: true })
  assert(propLimited.includes('本次运行未授权事件提案：events 返回空数组。') && propLimited.includes('本次运行未授权记忆提案：memory 返回空字符串。'), 'events/memory 未授权约束保留')
  assert(propLimited.includes('"canon_changes"'), 'events/memory 未授权仍要求 canon_changes')
  const propOld = buildProposalPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, wants })
  assert(!propOld.includes('canon_changes'), '旧提案提示词不出现 canon_changes')

  const reviewNew = buildReviewPrompt({
    text: '正文'.repeat(30), chapter: { index: 1, title: '一章', target_words: 600 }, blueprint: { goal: 'g' },
    narrative, genreContract, canonEnabled: true,
  })
  assert(reviewNew.includes('审稿口径') && reviewNew.includes('尚未闭合的伏笔') && reviewNew.includes('未登记角色/设定') && reviewNew.includes('【题材契约-悬疑】'), '审稿口径/题材块进复审提示词')
  const reviewOld = buildReviewPrompt({ text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, blueprint: { goal: 'g' } })
  assert(!reviewOld.includes('审稿口径'), '旧复审提示词保持不变')

  const repairNew = buildRepairPrompt({
    text: '正文', issues: [{ severity: 'minor', code: 'OVERSHOOTS_TARGET', message: '超长' }],
    chapter: { index: 1, title: '一章', target_words: 600 }, canonEnabled: true, canonBlock: '【草稿】主角左手受伤。',
  })
  assert(repairNew.includes('未获授权不得新增世界规则'), '修稿仍不新增设定')
  assert(repairNew.includes('有功能的闲笔') && repairNew.includes('尚未闭合的伏笔') && repairNew.includes('主角左手受伤'), '修稿保护闲笔/玩梗/支线/伏笔并带草稿设定块')
  const repairOld = buildRepairPrompt({ text: '正文', issues: [], chapter: { index: 1, title: '一章', target_words: 600 } })
  assert(!repairOld.includes('有功能的闲笔'), '旧修稿提示词不变')
  const dshNew = buildDshProseRepairPrompt({ runId: 'r1', chapterId: 1, chapterText: '正文', issues: [], canonEnabled: true })
  assert(dshNew.includes('有功能的闲笔') && dshNew.includes('尚未闭合的伏笔'), 'DSH 修稿保护有功能闲笔/未闭合伏笔')
  const dshOld = buildDshProseRepairPrompt({ runId: 'r1', chapterId: 1, chapterText: '正文', issues: [] })
  assert(!dshOld.includes('有功能的闲笔'), '旧 DSH 修稿提示词不变')
  return '蓝图/正文/提案/复审/修稿新口径齐备；旧调用提示词保持旧文案'
})

check('J2 parseProposalOutput：canon_changes 接受/校验（不静默丢弃），旧输出字段兼容', () => {
  const ok = parseProposalOutput(JSON.stringify({
    events: [], memory: '',
    canon_changes: [{ op: 'update', target: 'character', name: '林川', data: { status: '受伤' }, reason: '正文受伤', evidence: '第三段' }],
  }), { maxEvents: 10 })
  assertEqual(ok.canon_changes.length, 1, 'canon_changes 原样保留')
  assertEqual(ok.canon_changes[0].target, 'character', '条目字段保留')
  assertEqual(ok.empty, false, '仅有 canon_changes 不算空结果')
  const dflt = parseProposalOutput(JSON.stringify({ events: [], memory: '' }), { maxEvents: 10 })
  assert(Array.isArray(dflt.canon_changes) && dflt.canon_changes.length === 0, '缺省 canon_changes=[]')
  assertEqual(dflt.empty, true, '旧空结果 empty=true 保持不变')
  const withExtra = parseProposalOutput(JSON.stringify({
    events: [], memory: '', canon_changes: [{ op: 'add', target: 'foreshadow', data: { summary: '新伏笔' } }], note: 'x',
  }), { maxEvents: 10 })
  assertEqual(JSON.stringify(withExtra.extra_fields), JSON.stringify(['note']), 'canon_changes 不再是"未声明字段"')
  assertEqual(withExtra.canon_changes.length, 1, 'canon_changes 保留')
  const badInputs = [
    [{ events: [], memory: '', canon_changes: {} }, 'INVALID_CANON_CHANGES'],
    [{ events: [], memory: '', canon_changes: ['x'] }, 'CANON_ITEM_NOT_OBJECT'],
    [{ events: [], memory: '', canon_changes: [null] }, 'CANON_ITEM_NOT_OBJECT'],
    [{ events: [], memory: '', canon_changes: [{ op: 'update' }] }, 'CANON_ITEM_FIELDS_INVALID'],
    [{ events: [], memory: '', canon_changes: [{ target: 'character' }] }, 'CANON_ITEM_FIELDS_INVALID'],
  ]
  for (const [body, reason] of badInputs) {
    let err = null
    try { parseProposalOutput(JSON.stringify(body), { maxEvents: 10 }) } catch (e) { err = e }
    assert(err && err.code === 'STATE_PROPOSAL_INVALID', `非法 canon_changes 必须抛 STATE_PROPOSAL_INVALID（${reason}）`)
    assertEqual(err.detail.reason, reason, `reason=${reason}`)
  }
  return 'canon_changes 缺省 [] / 合法保留 / 非法抛 INVALID；旧字段与 empty 语义兼容'
})

check('J4 原子提交可携带 canon_change_set_id：旧 digest 冻结不变、事务内应用、失败整次回滚', () => {
  const base = commitCommand()
  const OLD_DIGEST = '6cf4b2876df616a67840c8fd32ea8e21179892ecf4090ff71334c1a9c439b830'
  assertEqual(commitDigest(base), OLD_DIGEST, '旧命令 digest 必须与改造前冻结值一致')
  for (const empty of [0, '', null, undefined]) {
    assertEqual(commitDigest({ ...base, canon_change_set_id: empty }), OLD_DIGEST, `canon_change_set_id=${JSON.stringify(empty)} 不应改变旧 digest`)
  }
  const withCanon = { ...base, canon_change_set_id: 7 }
  assert(commitDigest(withCanon) !== OLD_DIGEST, '带设定变更组时 digest 必须变化')
  for (const bad of [-1, 1.5, 'abc']) {
    const f = commitFixture()
    let threw = null
    try { commitChapterAtomically({ ...base, canon_change_set_id: bad }, f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'COMMAND_INVALID', `非法 canon_change_set_id=${JSON.stringify(bad)} 应 COMMAND_INVALID（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '非法命令不得写正文')
  }
  {
    const f = commitFixture()
    const order = []
    for (const name of ['writeChapter', 'applyProposals', 'advanceCursor']) {
      const orig = f.deps[name]
      f.deps[name] = (...args) => { order.push(name); return orig(...args) }
    }
    let canonCalls = 0
    f.deps.applyCanonChangeSet = (c, id) => {
      canonCalls += 1
      order.push('applyCanonChangeSet')
      assertEqual(Number(c.canon_change_set_id), 7, '适配器收到命令 id')
      assertEqual(Number(id), 7, '适配器收到 canon id')
      return { ok: true, change_set: { id: 7, status: 'applied' }, applied: [{ item_id: 1, target: 'character', entity_id: 2 }] }
    }
    const out = commitChapterAtomically(withCanon, f.deps)
    assertEqual(out.committed, true, '应提交成功')
    assertEqual(canonCalls, 1, 'applyCanonChangeSet 调用 1 次')
    assertEqual(order.join('>'), 'writeChapter>applyProposals>applyCanonChangeSet>advanceCursor', '设定变更在正文与提案之后、游标之前应用')
    assertEqual(out.receipt.canon_change_set_id, 7, '回执顶层记录 change_set_id')
    assertEqual(out.receipt.detail.canon_change_set_id, 7, '回执 detail 记录 change_set_id')
    assertEqual(out.receipt.detail.canon_applied, 1, '回执 detail 记录应用条数')
    assertEqual(out.canon.change_set_id, 7, '结果带 canon.change_set_id')
    assertEqual(out.canon.applied, 1, '结果带 applied 条数')
    assertEqual(f.counts().cursor, 1, '游标推进')
    const replay = commitChapterAtomically(withCanon, f.deps)
    assertEqual(replay.replayed, true, '同命令回放')
    assertEqual(canonCalls, 1, '回放不得再次应用设定变更')
    assertEqual(replay.canon.change_set_id, 7, '回放结果仍带 change_set_id')
    assertEqual(replay.receipt.canon_change_set_id, 7, '回放回执顶层也必须带 canon_change_set_id（与首次提交形状一致）')
    assertEqual(replay.receipt.detail.canon_change_set_id, 7, '回放回执 detail 带 canon_change_set_id')
  }
  {
    // P3-08：旧回执只在 detail 里带 canon_change_set_id（ocb_commits 表没有该列）→ 回放顶层补回。
    const f = commitFixture()
    const before = commitCommand(withCanon)
    f.store.saveCommitReceipt({
      key: before.key, run_id: before.run_id, chapter_id: 1, digest: commitDigest(before), chapter_number: 1,
      text_sha256: before.text_sha256, stored_html_sha256: before.stored_html_sha256,
      gate_status: 'pass', required_checks: before.gates.required_checks,
      applied_proposals: [], detail: { version_id: 1, cas: 'checked', canon_change_set_id: 7, canon_applied: 2 },
    })
    const replay = commitChapterAtomically(before, f.deps)
    assertEqual(replay.replayed, true, 'detail-only 旧回执应回放')
    assertEqual(replay.receipt.canon_change_set_id, 7, '回放必须从 detail 补回顶层 canon_change_set_id')
    assertEqual(replay.canon.applied, 2, '回放 canon.applied 取 detail.canon_applied')
    assertEqual(f.counts().versions, 0, '回放不写正文')
  }
  {
    // P3-08：裸 true / 只说 applied:true / 无 status 的声明都不是"已应用"的可核验证据 → 整章回滚。
    const invalidResults = [
      ['裸 true', true],
      ['applied:true 无 status', { ok: true, applied: true }],
      ['ok:true 无 applied/status', { ok: true }],
      ['status:draft 无 applied', { ok: true, status: 'draft' }],
      ['数组', [true]],
    ]
    for (const [label, ret] of invalidResults) {
      const f = commitFixture()
      f.deps.applyCanonChangeSet = () => ret
      let threw = null
      try { commitChapterAtomically(withCanon, f.deps) } catch (e) { threw = e }
      assert(threw && threw.code === 'CANON_APPLY_FAILED', `${label} 必须 CANON_APPLY_FAILED（实际 ${threw && threw.code}）`)
      const c = f.counts()
      assertEqual(c.versions, 0, `${label}：正文回滚`)
      assertEqual(c.receipts, 0, `${label}：回执不落库`)
      assertEqual(c.cursor, 0, `${label}：游标不推进`)
    }
    // 正例：status==='applied' 是可核验证据（没有条数时如实记 null，不伪造）
    const f = commitFixture()
    f.deps.applyCanonChangeSet = () => ({ ok: true, status: 'applied' })
    const out = commitChapterAtomically(withCanon, f.deps)
    assertEqual(out.committed, true, 'status=applied 可作为已应用证据')
    assertEqual(out.receipt.detail.canon_applied, null, '无条数证据时 canon_applied 记 null')
    assertEqual(out.canon.applied, null, '结果 canon.applied 为 null')
  }
  {
    const f = commitFixture()
    f.deps.applyCanonChangeSet = () => { throw new Error('INJECTED_CANON_FAILURE') }
    let threw = null
    try { commitChapterAtomically(withCanon, f.deps) } catch (e) { threw = e }
    assert(threw && /INJECTED_CANON_FAILURE/.test(threw.message), '必须抛出适配器错误')
    const c = f.counts()
    assertEqual(c.versions, 0, '正文回滚')
    assertEqual(c.applied, 0, '提案回滚')
    assertEqual(c.cursor, 0, '游标回滚')
    assertEqual(c.receipts, 0, '回执不落库')
  }
  {
    const f = commitFixture()
    f.deps.applyCanonChangeSet = () => ({ ok: false, error: '不能应用' })
    let threw = null
    try { commitChapterAtomically(withCanon, f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'CANON_APPLY_FAILED', `应 CANON_APPLY_FAILED（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '失败必须回滚正文')
  }
  {
    const f = commitFixture()
    let threw = null
    try { commitChapterAtomically(withCanon, f.deps) } catch (e) { threw = e }
    assert(threw && threw.code === 'CANON_ADAPTER_MISSING', `缺适配器应 CANON_ADAPTER_MISSING（实际 ${threw && threw.code}）`)
    assertEqual(f.counts().versions, 0, '缺适配器不得提交正文')
  }
  return '旧 digest 冻结一致；canon id 进摘要/回执；事务内应用、回放不重复、失败全回滚'
})

function makeCanonDepsSetup({
  blueprintCanon = null,
  extractionCanon = null,
  extractionEvents = [{ kind: 'event', summary: '林川进入旧站台', note: '正文' }],
  extractionMemory = '林川发现登记簿新名字',
  canonContext = true,
  stageImpl = null,
  appendImpl = null,
} = {}) {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const baseBlueprint = {
    goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900,
    ...(blueprintCanon ? { canon_changes: blueprintCanon } : {}),
  }
  const { state, deps } = makeFakeDeps({ blueprint: baseBlueprint, prose: () => SAFE_PROSE })
  deps.priceTable = () => store.getPriceTable()
  const seen = { prompts: [], staged: [], appended: [], commits: [] }
  if (canonContext) {
    deps.buildContext = async ({ chapterId }) => ({
      text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接、未闭合伏笔。`,
      context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }],
      integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 600,
      narrative_blocks: { genre: '【题材块】', rhythm: '【节奏块】', threads: '【线程块】', foreshadow: '【伏笔块】' },
      genre_contract: { genre: '悬疑', world_mode: 'realistic', block: '【题材契约】现实题材，禁止超自然' },
      canon_feedback: ['作者反馈：保持冷峻'],
      mandatory: { items: [], oversized: [], empty_items: [], overflow: false, contract_status: 'none' },
    })
  }
  const extractionBody = {
    events: extractionEvents, memory: extractionMemory,
    ...(extractionCanon ? { canon_changes: extractionCanon } : {}),
  }
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    seen.prompts.push({ stage: args.stage, prompt: String(args.prompt || '') })
    if (String(args.prompt || '').includes('状态记录员')) {
      return { text: JSON.stringify(extractionBody), usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  deps.stageCanonChanges = async (args) => {
    seen.staged.push(args)
    if (typeof stageImpl === 'function') return stageImpl(args, seen)
    return { change_set_id: 41, items: [{ item_id: 1 }], block: '【草稿设定变更】林川已警觉。' }
  }
  deps.appendCanonChanges = async (args) => {
    seen.appended.push(args)
    if (typeof appendImpl === 'function') return appendImpl(args, seen)
    return { change_set_id: args.changeSetId || 51, items: (args.changes || []).map((_, i) => ({ item_id: 100 + i })) }
  }
  const baseCommit = deps.commitChapter
  deps.commitChapter = (args) => { seen.commits.push(args); return baseCommit(args) }
  return { db, store, deps, state, seen }
}

await checkAsync('J5 题材内设定变更全链路：蓝图 stage → prose 用 canonBlock → 成文 append → 提交带 canon_change_set_id', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: [{ op: 'update', target: 'character', name: '林川', data: { status: '警觉' }, reason: '本章设定', evidence: '蓝图' }],
    extractionCanon: [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿的新名字' }, reason: '正文埋下', evidence: '正文第五段' }],
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  const bpPrompt = seen.prompts.find((p) => p.stage === 'BLUEPRINT')?.prompt || ''
  assert(bpPrompt.includes('题材内 AI 全权') && bpPrompt.includes('"canon_changes"'), '蓝图提示词启用题材全权与 canon_changes')
  assert(bpPrompt.includes('【题材契约】') && bpPrompt.includes('【节奏块】') && bpPrompt.includes('作者反馈：保持冷峻'), '蓝图提示词带入题材/叙事/反馈块')
  const prosePrompt = seen.prompts.find((p) => p.stage === 'PROSE_GENERATION')?.prompt || ''
  assert(prosePrompt.includes('题材边界是唯一硬门槛') && prosePrompt.includes('自动入设定库'), '正文提示词使用新口径')
  assert(prosePrompt.includes('【本次草稿设定变更（按此写；与旧上下文冲突时以本块为准）】') && prosePrompt.includes('【草稿设定变更】林川已警觉'), 'stage 返回的 block 进入正文提示词')
  assert(!prosePrompt.includes('不得引入上下文中不存在的角色、设定或事实'), '正文提示词删除旧绝对禁止')
  const propPrompt = seen.prompts.find((p) => p.stage === 'STATE_PROPOSALS')?.prompt || ''
  assert(propPrompt.includes('"canon_changes"') && propPrompt.includes('不受 events/memory 授权开关影响'), '状态抽取提示词要求 canon_changes')
  assertEqual(seen.staged.length, 1, 'stageCanonChanges 调用 1 次')
  assertEqual(seen.staged[0].chapterId, 1, 'stage chapterId')
  assertEqual(seen.staged[0].phase, 'pre', 'stage phase=pre')
  assertEqual(seen.staged[0].changes.length, 1, 'stage 收到蓝图 canon_changes')
  assertEqual(seen.appended.length, 1, 'appendCanonChanges 调用 1 次')
  assertEqual(seen.appended[0].changeSetId, 41, 'append 追加到同一 change set')
  assertEqual(seen.appended[0].changes.length, 1, 'append 收到成文后 canon_changes')
  const bpStep = store.getStep(run.run_id, 1, 'BLUEPRINT')
  assertEqual(bpStep.detail.change_set_id, 41, 'BLUEPRINT detail 持久化 change_set_id')
  assert(String(bpStep.detail.canon_block || '').includes('林川已警觉'), 'BLUEPRINT detail 持久化 canon_block')
  const propStep = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(propStep.detail.change_set_id, 41, 'STATE_PROPOSALS detail 持久化 change_set_id')
  assertEqual(propStep.detail.canon_changes_count, 1, 'STATE_PROPOSALS detail 记录成文后设定变更条数')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  assertEqual(seen.commits[0].canon_change_set_id, 41, 'commitCommand 带 canon_change_set_id')
  const commitStep = store.getStep(run.run_id, 1, 'COMMIT')
  assertEqual(commitStep.detail.canon_change_set_id, 41, 'COMMIT detail 记录 canon_change_set_id')
  const decisions = store.listDecisions(run.run_id).map((d) => d.decision)
  assert(decisions.includes('CANON_CHANGES_STAGED') && decisions.includes('CANON_CHANGES_APPENDED'), '设定变更 stage/append 决策留痕')
  assertEqual(store.countCalls(run.run_id), 3, '调用仍为 蓝图+正文+提案（无额外调用）')
  return 'stage/append/commit 全链路带同一 change_set_id；block 进正文提示词；3 次调用'
})

await checkAsync('J5b 断点恢复：BLUEPRINT detail 有 change_set_id/canon_block 时不重复 stage，正文与提交沿用', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: [{ op: 'update', target: 'character', name: '林川', data: { status: '警觉' }, reason: '旧', evidence: '旧' }],
    extractionCanon: [],
  })
  deps.stageCanonChanges = async (args) => { seen.staged.push(args); throw new Error('不应重复 stage') }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  store.beginStep({ runId: run.run_id, chapterId: 1, step: 'BLUEPRINT', inputHash: 'seed' })
  store.finishStep({
    runId: run.run_id, chapterId: 1, step: 'BLUEPRINT', status: 'DONE', outputHash: 'seed',
    detail: {
      blueprint_hash: 'seed', call_id: 'call-seed',
      blueprint: { goal: '进入旧站台', beats: ['压票'], hook: '登记簿', target_words: 900, canon_changes: [{ op: 'update', target: 'character', name: '林川', data: {}, reason: 'r', evidence: 'e' }] },
      change_set_id: 77, canon_block: '【已恢复草稿设定变更】林川已恢复警觉。', canon_changes_count: 1,
    },
  })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(seen.staged.length, 0, '恢复路径不得重复调用 stageCanonChanges')
  const prosePrompt = seen.prompts.find((p) => p.stage === 'PROSE_GENERATION')?.prompt || ''
  assert(prosePrompt.includes('【已恢复草稿设定变更】林川已恢复警觉'), '恢复的 canon_block 进入正文提示词')
  assertEqual(seen.appended.length, 0, '成文后无 canon_changes 时不调用 appendCanonChanges')
  assertEqual(seen.commits[0].canon_change_set_id, 77, 'commitCommand 沿用恢复的 change_set_id')
  const propStep = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(propStep.detail.change_set_id, 77, 'STATE_PROPOSALS detail 保留 change_set_id=77（供提交失败后再次恢复）')
  assertEqual(store.countCalls(run.run_id), 2, '恢复蓝图后只计费 正文+提案 2 次调用')
  return '恢复：stage 0 次、canon_block 复用、commit 带 77、仅 2 次调用'
})

await checkAsync('J5c stageCanonChanges 抛错 → 正文前阻断（未生成正文、未提交）', async () => {
  const { db, store, deps } = makeCanonDepsSetup({
    blueprintCanon: [{ op: 'add', target: 'character', name: '新角色', data: { name: '新角色' }, reason: 'r', evidence: 'e' }],
    extractionCanon: [],
    stageImpl: () => { const err = new Error('stage boom'); err.code = 'CANON_STAGE_FAILED'; throw err },
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'BLOCKED', '应 BLOCKED')
  assertEqual(final.failure_code, 'CANON_STAGE_FAILED', 'failure_code 保留')
  assertEqual(store.countCalls(run.run_id), 1, '只调用蓝图，未生成正文（1 次调用）')
  assertEqual(store.listSteps(run.run_id).filter((s) => s.step === 'COMMIT' && s.status === 'DONE').length, 0, '不得提交')
  assert(!store.listSteps(run.run_id).some((s) => s.step === 'PROSE_GENERATION' && s.status === 'DONE'), '不得生成正文')
  return 'stage 失败在正文前阻断：1 次蓝图调用、无正文、无提交'
})

await checkAsync('J5d appendCanonChanges 抛错 → 阻断提交（正文不入账、步骤 FAILED）', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: [{ op: 'update', target: 'character', name: '林川', data: { status: '警觉' }, reason: 'r', evidence: 'e' }],
    extractionCanon: [{ op: 'add', target: 'foreshadow', data: { summary: '新伏笔' }, reason: 'r2', evidence: 'e2' }],
    appendImpl: () => { const err = new Error('append boom'); err.code = 'CANON_APPEND_FAILED'; throw err },
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'BLOCKED', '应 BLOCKED')
  assertEqual(final.failure_code, 'CANON_APPEND_FAILED', 'failure_code')
  assertEqual(seen.commits.length, 0, '不得发起提交')
  assertEqual(store.listSteps(run.run_id).filter((s) => s.step === 'COMMIT' && s.status === 'DONE').length, 0, '不得有 COMMIT DONE')
  const propStep = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(propStep.status, 'FAILED', 'STATE_PROPOSALS FAILED')
  assertEqual(propStep.detail.reason, 'APPEND_CANON_CHANGES_FAILED', '失败原因记录')
  return 'append 失败阻断提交：无正文提交、提案步骤 FAILED、原因留痕'
})

await checkAsync('J5e events/memory 均未授权但存在 canon 通道：仍运行抽取并自动入账设定变更', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    extractionEvents: [], extractionMemory: '',
    extractionCanon: [{ op: 'add', target: 'character', name: '配角甲', data: { name: '配角甲' }, reason: '正文出场', evidence: '第二段' }],
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({
    db, store, chapters: 1,
    flags: { auto_propose_events: false, auto_propose_memory: false },
  })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(store.countCalls(run.run_id), 3, '仍运行蓝图+正文+抽取（canon 通道存在）')
  const propPrompt = seen.prompts.find((p) => p.stage === 'STATE_PROPOSALS')?.prompt || ''
  assert(propPrompt.includes('本次运行未授权事件提案：events 返回空数组。') && propPrompt.includes('本次运行未授权记忆提案：memory 返回空字符串。'), 'events/memory 未授权约束保留')
  assert(propPrompt.includes('"canon_changes"'), '仍要求 canon_changes')
  assertEqual(seen.appended.length, 1, 'appendCanonChanges 调用 1 次')
  assertEqual(seen.appended[0].changeSetId, 0, 'pre 阶段无 change set：传 0 由宿主创建')
  assertEqual(seen.commits[0].canon_change_set_id, 51, 'commit 带 append 创建的 change_set_id')
  assertEqual(seen.commits[0].proposals.length, 0, '未授权 events/memory 不产生提案引用')
  return '仅 canon 通道时仍抽取并入账；commit 带 append 创建的 51'
})

await checkAsync('J5f STATE_PROPOSALS 断点恢复：change_set_id 从步骤明细取回（不重抽、不重复 append）', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: [{ op: 'add', target: 'character', name: '不该重抽', data: {}, reason: 'r', evidence: 'e' }],
    appendImpl: () => { throw new Error('恢复路径不应重复 append') },
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  store.beginStep({ runId: run.run_id, chapterId: 1, step: 'BLUEPRINT', inputHash: 'seed-bp' })
  store.finishStep({
    runId: run.run_id, chapterId: 1, step: 'BLUEPRINT', status: 'DONE', outputHash: 'seed-bp',
    detail: {
      blueprint_hash: 'seed-bp', call_id: 'call-seed-bp',
      blueprint: { goal: '进入旧站台', beats: ['压票'], hook: '登记簿', target_words: 900 },
    },
  })
  store.beginStep({ runId: run.run_id, chapterId: 1, step: 'STATE_PROPOSALS', inputHash: 'seed-prop' })
  store.finishStep({
    runId: run.run_id, chapterId: 1, step: 'STATE_PROPOSALS', status: 'DONE', outputHash: 'seed-prop',
    detail: {
      proposals: 2, empty: false, auto_committed: false,
      authorized: ['event:100'], pending: ['memory:200'], refs: ['event:100', 'memory:200'],
      call_id: 'call-seed-prop', max_events: 10, events_count: 1, memory_chars: 3,
      corrections: 0, proposal_correction_used: false, proposal_correction_calls: 0,
      dsh_repair_attempts: 0, calls: 1, undeclared_fields: [],
      change_set_id: 88, canon_changes_count: 2,
    },
  })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(seen.staged.length, 0, '不得重复 stage')
  assertEqual(seen.appended.length, 0, '不得重复 append')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  assertEqual(seen.commits[0].canon_change_set_id, 88, 'commit 从 STATE_PROPOSALS detail 恢复 change_set_id=88')
  assertEqual(seen.commits[0].proposals.length, 1, '授权提案从步骤明细恢复')
  assertEqual(seen.prompts.filter((p) => p.stage === 'STATE_PROPOSALS').length, 0, '提案步骤 DONE：不重复抽取（不重复计费）')
  assertEqual(store.countCalls(run.run_id), 1, '仅正文 1 次调用（蓝图/提案均复用）')
  return '恢复：change_set_id=88 取自 STATE_PROPOSALS detail；不重抽/不重复 append；1 次调用'
})

check('J6 前端说明：授权/确认区有题材内全权与回滚文案，运行详情可展示 change_set', () => {
  const src = fs.readFileSync(path.join(REPO, 'public', 'one-click-book-view.js'), 'utf8')
  assert(src.includes('题材内 AI 全权修改设定、角色、伏笔并自动入账（可回滚）；仅题材边界不可越过'), '缺少题材内全权/可回滚说明文案')
  assert(src.includes("title: '设定变更'") && src.includes('canon_change_set_id') && src.includes('canon_changes_count'), '运行详情缺 change_set 展示')
  return '授权/确认区文案 + 运行详情 change_set 展示齐备'
})

check('J7 红线分级：sourced 新规只进建议级，legacy ≥3 命中仍阻断', () => {
  const text = SAFE_PROSE
  // G6 sourced 红线（常见词/格式）：3+ 命中只应是建议级（minor），不阻断提交。
  const sourcedOnly = evaluateChapterQuality({
    text, targetWords: 600,
    redlines: {
      total: 9,
      hits: [
        { pattern: '仿佛', count: 4, sourced: true },
        { pattern: '微微', count: 3, sourced: true },
        { pattern: '一丝', count: 2, sourced: true },
      ],
    },
  })
  const sIssue = sourcedOnly.issues.find((i) => i.code === 'REDLINE_HITS')
  assert(sIssue, 'total>0 仍必须产生 REDLINE_HITS issue')
  assertEqual(sIssue.severity, 'minor', 'sourced-only 3+ 命中不得判 major')
  assert(String(sIssue.message).includes('红线命中 9 处'), 'message 仍使用 redlineTotal')
  assertEqual(sIssue.sourced_count, 9, '观测字段 sourced_count')
  assertEqual(sIssue.legacy_count, 0, '观测字段 legacy_count=0')
  assertEqual(sourcedOnly.ok, true, 'sourced-only 不阻断')
  const sClass = classifyGateIssues(sourcedOnly.issues)
  assertEqual(sClass.blocking.length, 0, 'sourced-only 不进 blocking')
  assert(sClass.advisory.some((i) => i.code === 'REDLINE_HITS'), 'sourced-only 进 advisory（建议修复）')

  // 混合：legacy 2 处 + sourced 7 处 → 仍 minor；legacy 达 3 → major。
  const mixedLow = evaluateChapterQuality({
    text, targetWords: 600,
    redlines: { total: 9, hits: [{ pattern: '仿佛', count: 7, sourced: true }, { pattern: '微微', count: 2, sourced: false }] },
  })
  assertEqual(mixedLow.issues.find((i) => i.code === 'REDLINE_HITS')?.severity, 'minor', 'legacy 2 命中不够阻断')
  const legacyOnly = evaluateChapterQuality({
    text, targetWords: 600,
    redlines: { total: 3, hits: [{ pattern: '微微', count: 1 }, { pattern: '仿佛', count: 2 }] },
  })
  const lIssue = legacyOnly.issues.find((i) => i.code === 'REDLINE_HITS')
  assertEqual(lIssue.severity, 'major', '无 sourced 字段的旧 hits 按 legacy 计数（1+2=3）仍 major')
  assertEqual(lIssue.sourced_count, undefined, '旧 hits 无 sourced 命中时不追加观测字段（旧形状不变）')
  assertEqual(legacyOnly.ok, false, 'legacy 3 命中仍阻断')
  const legacyFalse = evaluateChapterQuality({
    text, targetWords: 600,
    redlines: { total: 4, hits: [{ pattern: '微微', count: 4, sourced: false }] },
  })
  assertEqual(legacyFalse.issues.find((i) => i.code === 'REDLINE_HITS')?.severity, 'major', 'sourced=false 按 legacy 计数')
  const noHits = evaluateChapterQuality({ text, targetWords: 600, redlines: { total: 0, hits: [] } })
  assert(!noHits.issues.some((i) => i.code === 'REDLINE_HITS'), '没有 hit 不产 REDLINE_HITS issue')
  return 'sourced-only 9 处 → minor/advisory；legacy 3 命中 → major 阻断；无命中不产 issue'
})

// ── K. 2026-12-19 代码审查修复回归（CR-14/15/16/19/20/25、P3-07/08/09）──────

check('P3-07 estimateRun：auto_repair=false 时不为提案纠正预留调用/费用', () => {
  const priceTable = builtinReferenceTable()
  const auto = estimateRun({ chapters: 2, wordsPerChapter: 2000, model: 'deepseek-flash', priceTable, automation: { auto_repair: true, max_repairs_per_chapter: 2 } })
  const off = estimateRun({ chapters: 2, wordsPerChapter: 2000, model: 'deepseek-flash', priceTable, automation: { auto_repair: false, max_repairs_per_chapter: 2 } })
  const base = estimateRun({ chapters: 2, wordsPerChapter: 2000, model: 'deepseek-flash', priceTable, automation: { auto_repair: false, max_repairs_per_chapter: 0 } })
  assertEqual(base.calls.max, 6, '基础 = 2 章 × (蓝图+正文+提案) = 6 次')
  assertEqual(off.calls.max, 6, 'auto_repair=false：MAX 不得多算修复/纠正调用（仍 6 次）')
  assertEqual(off.cost_micros.max, base.cost_micros.max, 'auto_repair=false：MAX 费用不得多出纠正预留（等于基础费用）')
  assertEqual(auto.calls.max, 12, 'auto_repair=true：MAX = 2 章 × (3 + 1 纠正 + 2 修复) = 12 次')
  assert(BigInt(off.cost_micros.max) < BigInt(auto.cost_micros.max), '关闭自动修复后 MAX 费用必须更低')
  return 'auto_repair=false：MAX 6 次/基础费用；auto_repair=true：MAX 12 次'
})

await checkAsync('CR-14 蓝图 canon_changes 非数组显式失败（不静默丢弃）；缺省/合法数组保持兼容', async () => {
  for (const [label, value] of [
    ['对象', { op: 'update', target: 'character', name: '林川', data: { status: '警觉' } }],
    ['字符串', 'x'],
    ['null', null],
  ]) {
    const db = freshDb()
    const store = new AutopilotStore(db)
    const { state, deps } = makeFakeDeps({
      blueprint: { goal: '进入旧站台', beats: ['压票', '听轨', '进门'], hook: '登记簿', target_words: 900, canon_changes: value },
    })
    deps.priceTable = () => store.getPriceTable()
    const engine = new AutopilotEngine({ store, deps })
    const run = await makeRun({ db, store, chapters: 1 })
    engine.start(run.run_id)
    await engine.wait(run.run_id)
    const final = store.getRun(run.run_id)
    assertEqual(final.status, 'BLOCKED', `${label}：应 BLOCKED`)
    assertEqual(final.failure_code, 'BLUEPRINT_INVALID', `${label}：failure_code=BLUEPRINT_INVALID`)
    assert(String(final.failure_message || '').includes('canon_changes 必须是数组'), `${label}：文案说明 canon_changes 必须是数组`)
    assertEqual(store.countCalls(run.run_id), 1, `${label}：停在蓝图阶段（1 次调用，未写正文）`)
    assertEqual(state.committed.length, 0, `${label}：不得提交`)
    const blockedEvent = store.listEvents(run.run_id).find((e) => e.type === 'blocked')
    assertEqual(blockedEvent?.payload?.failure_detail?.reason, 'INVALID_CANON_CHANGES', `${label}：事件记录 INVALID_CANON_CHANGES`)
  }
  // 正例：缺省 canon_changes 走旧路径（B1 覆盖）、合法数组走 J5 全链路 → 这里再确认纯解析不拦缺省
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { deps } = makeFakeDeps()
  deps.priceTable = () => store.getPriceTable()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '缺省 canon_changes 的旧蓝图仍正常完成')
  return '对象/字符串/null → BLOCKED BLUEPRINT_INVALID + INVALID_CANON_CHANGES；缺省旧路径通过'
})

await checkAsync('CR-15 20 事件 + 1 记忆（21 条授权）恢复不截断：COMMIT 失败重试仍提交全部 21 条', async () => {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ prose: () => gFillerProse(4000) })
  deps.priceTable = () => store.getPriceTable()
  const baseMeta = deps.getChapterMeta
  deps.getChapterMeta = (args) => ({ ...baseMeta(args), target_words: 4000 })
  const events20 = gEvents(20, '长章事实')
  const baseCall = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      return {
        text: JSON.stringify({ events: events20, memory: '林川记下第二十一条事实。' }),
        usage: state.usage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake',
      }
    }
    return baseCall(args)
  }
  let commitCalls = 0
  const realCommit = deps.commitChapter
  deps.commitChapter = (args) => {
    commitCalls += 1
    if (commitCalls === 1) {
      const err = new Error('注入提交失败')
      err.code = 'INJECTED_COMMIT_FAILURE'
      throw err
    }
    return realCommit(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_commit_events: true, auto_commit_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次提交失败应 BLOCKED')
  const step = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step.status, 'DONE', '提案步骤 DONE')
  assertEqual(step.detail.authorized.length, 21, 'authorized 不得截断为 20（20 event + 1 memory）')
  assertEqual(step.detail.authorized.filter((x) => x.startsWith('event:')).length, 20, '20 条事件')
  assert(step.detail.authorized.includes('memory:200'), '第 21 条记忆在 authorized 中')
  assertEqual(step.detail.refs.length, 21, 'refs 不截断')
  assertEqual(step.detail.pending.length, 0, '全部已授权：pending 为空')
  assertEqual(step.detail.authorized_count, 21, 'detail.authorized_count 记总数')
  assertEqual(step.detail.pending_count, 0, 'detail.pending_count')
  assertEqual(step.detail.refs_count, 21, 'detail.refs_count')
  assertEqual(state.committed.length, 0, '失败时正文不落库')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'EXPORT_READY', '重试后应完成')
  assertEqual(state.committed.length, 1, '重试提交 1 章')
  const proposalKeys = state.committed[0].proposals.map((p) => `${p.type}:${p.id}`)
  assertEqual(proposalKeys.length, 21, '重试提交必须带全部 21 条授权提案')
  assert(proposalKeys.includes('memory:200'), '第 21 条（memory）随正文入账')
  assertEqual(store.listUsage(run.run_id).filter((u) => u.stage === 'STATE_PROPOSALS').length, 1, '提案抽取只 1 次计费')
  return '20 event + 1 memory = 21 条全量落库；COMMIT 失败重试恢复 21 条并随正文提交'
})

await checkAsync('CR-16 stage 副作用后崩溃：pending 标记落库，重试同幂等键由宿主复用草稿集（不重复建集/不重生成蓝图）', async () => {
  const hostDrafts = new Map()
  let firstCrash = true
  let stageAttempts = 0
  const blueprintCanon = [{ op: 'update', target: 'character', name: '林川', data: { status: '警觉' }, reason: 'r', evidence: 'e' }]
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon,
    extractionCanon: [],
    stageImpl: (args) => {
      stageAttempts += 1
      assert(typeof args.idempotencyKey === 'string' && args.idempotencyKey.length > 0, 'stage 必须收到 idempotencyKey')
      assert(/^[0-9a-f]{64}$/.test(String(args.changesHash || '')), 'stage 必须收到 64 位 changesHash')
      if (!hostDrafts.has(args.idempotencyKey)) {
        hostDrafts.set(args.idempotencyKey, { change_set_id: 41, changes: args.changes, block: '【草稿设定变更】林川已警觉。', items: [{ item_id: 1 }] })
      }
      if (firstCrash) {
        firstCrash = false
        const err = new Error('模拟 stage 副作用后崩溃')
        err.code = 'SIMULATED_STAGE_CRASH'
        throw err
      }
      return hostDrafts.get(args.idempotencyKey)
    },
  })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const first = store.getRun(run.run_id)
  assertEqual(first.status, 'BLOCKED', '首次 stage 崩溃应 BLOCKED')
  assertEqual(first.failure_code, 'SIMULATED_STAGE_CRASH', 'failure_code 保留原错误码')
  const bpStep1 = store.getStep(run.run_id, 1, 'BLUEPRINT')
  assertEqual(bpStep1.status, 'RUNNING', 'BLUEPRINT 停在 RUNNING（副作用已发生但未 finish）')
  assertEqual(bpStep1.detail.canon_stage?.status, 'pending', '调用前已持久化 pending 标记')
  assertEqual(bpStep1.detail.canon_stage?.phase, 'pre', 'pending 标记 phase=pre')
  assert(bpStep1.detail.canon_stage?.changes_hash, 'pending 标记含 changes_hash')
  assertEqual(bpStep1.detail.canon_stage?.idempotency_key, seen.staged[0].idempotencyKey, 'pending 标记含幂等键')
  assertEqual(bpStep1.detail.blueprint?.goal, '进入旧站台', 'pending 标记保留蓝图供恢复')
  assertEqual(hostDrafts.size, 1, '宿主侧副作用已发生（1 份草稿）')
  assertEqual(store.countCalls(run.run_id), 1, '只发生 1 次蓝图调用')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(stageAttempts, 2, 'stage 重试 1 次（共 2 次调用）')
  assertEqual(hostDrafts.size, 1, '宿主按幂等键复用草稿集：仍只有 1 份 draft（无孤儿）')
  assertEqual(seen.staged[0].idempotencyKey, seen.staged[1].idempotencyKey, '两次 stage 幂等键一致')
  assertEqual(seen.staged[0].changesHash, seen.staged[1].changesHash, '两次 stage changesHash 一致')
  assertEqual(seen.prompts.filter((p) => p.stage === 'BLUEPRINT').length, 1, '恢复时复用已保存蓝图：不得重新调用蓝图模型')
  const bpStep2 = store.getStep(run.run_id, 1, 'BLUEPRINT')
  assertEqual(bpStep2.status, 'DONE', 'BLUEPRINT 最终 DONE')
  assertEqual(bpStep2.detail.change_set_id, 41, 'BLUEPRINT detail 记录 change_set_id=41')
  assertEqual(bpStep2.detail.canon_stage?.status, 'staged', 'canon_stage 标记回到 staged')
  assertEqual(seen.commits[0].canon_change_set_id, 41, '提交沿用复用的 change_set_id=41')
  assertEqual(store.countCalls(run.run_id), 3, '调用 = 蓝图 1 + 正文 1 + 提案 1（蓝图不重生成）')
  return '副作用后崩溃：pending 标记落库；重试同幂等键复用草稿集；蓝图不重生成；共 3 次调用'
})

await checkAsync('CR-16 stage 成功但 finishStep 前崩溃：恢复直接复用 change_set_id，不重复 stage', async () => {
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: [{ op: 'update', target: 'character', name: '林川', data: { status: '警觉' }, reason: 'r', evidence: 'e' }],
    extractionCanon: [],
    stageImpl: () => ({ change_set_id: 61, items: [{ item_id: 1 }], block: '【草稿设定变更】已恢复。' }),
  })
  let crashFinish = true
  const realFinish = store.finishStep.bind(store)
  store.finishStep = (args) => {
    if (crashFinish && args.step === 'BLUEPRINT' && args.status === 'DONE') {
      crashFinish = false
      const err = new Error('模拟 finishStep 前崩溃')
      err.code = 'SIMULATED_FINISH_CRASH'
      throw err
    }
    return realFinish(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次崩溃 BLOCKED')
  const step1 = store.getStep(run.run_id, 1, 'BLUEPRINT')
  assertEqual(step1.status, 'RUNNING', '停在 RUNNING')
  assertEqual(step1.detail.change_set_id, 61, 'stage 成功后立即把 change_set_id 落进明细（finishStep 前）')
  assertEqual(step1.detail.canon_stage?.status, 'staged', 'staged 标记已落库')
  assertEqual(step1.detail.blueprint?.goal, '进入旧站台', 'beginStep 不得抹掉蓝图明细')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(seen.staged.length, 1, '恢复直接复用 change_set_id：stage 只调用 1 次')
  assertEqual(seen.prompts.filter((p) => p.stage === 'BLUEPRINT').length, 1, '蓝图不重生成')
  assertEqual(seen.commits[0].canon_change_set_id, 61, '提交沿用 61')
  const step2 = store.getStep(run.run_id, 1, 'BLUEPRINT')
  assertEqual(step2.status, 'DONE', 'BLUEPRINT 最终 DONE')
  assertEqual(step2.detail.canon_stage?.status, 'staged', 'staged 标记保留')
  return 'finishStep 前崩溃：detail 保留 change_set_id=61；恢复不重复 stage；提交带 61'
})

await checkAsync('CR-16/NR-06 append 副作用后未 finish 即崩溃：重试不重新抽取，复用持久化 changes 与同一幂等键重放（重抽结果不同也不会追加第二批）', async () => {
  const hostAppends = new Map()
  let appendAttempts = 0
  let crashOnce = true
  let extractionCalls = 0
  const extractionCanon = [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿的新名字' }, reason: '正文埋下', evidence: '第五段' }]
  // 模拟「重试时重抽结果与首次不同」：如果引擎重新抽取，会得到另一批 changes → 新幂等键 → 宿主追加第二批。
  const reExtractedCanon = [{ op: 'add', target: 'foreshadow', data: { summary: '重抽的不一样伏笔' }, reason: '重抽', evidence: '第五段' }]
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon,
    appendImpl: (args) => {
      appendAttempts += 1
      assert(typeof args.idempotencyKey === 'string' && args.idempotencyKey.length > 0, 'append 必须收到 idempotencyKey')
      assert(/^[0-9a-f]{64}$/.test(String(args.changesHash || '')), 'append 必须收到 64 位 changesHash')
      if (!hostAppends.has(args.idempotencyKey)) {
        hostAppends.set(args.idempotencyKey, {
          change_set_id: 51, changes: args.changes,
          items: args.changes.map((_, i) => ({ item_id: 200 + i })),
        })
      }
      if (crashOnce) {
        crashOnce = false
        const err = new Error('模拟 append 副作用后崩溃')
        err.code = 'SIMULATED_APPEND_CRASH'
        throw err
      }
      return hostAppends.get(args.idempotencyKey)
    },
  })
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      extractionCalls += 1
      const body = extractionCalls === 1
        ? { events: [], memory: '', canon_changes: extractionCanon }
        : { events: [], memory: '', canon_changes: reExtractedCanon }
      return { text: JSON.stringify(body), usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次 append 崩溃应 BLOCKED')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.status, 'FAILED', 'STATE_PROPOSALS FAILED')
  assertEqual(step1.detail.reason, 'APPEND_CANON_CHANGES_FAILED', '失败原因')
  assertEqual(step1.detail.canon_append?.status, 'pending', '失败明细保留 pending 幂等标记')
  assert(step1.detail.canon_append?.changes_hash, '标记含 changes_hash')
  assert(Array.isArray(step1.detail.canon_append?.changes) && step1.detail.canon_append.changes.length === 1, '标记持久化本次抽取的 changes（NR-06）')
  assertEqual(hostAppends.size, 1, '宿主已记录 1 批变更（副作用已发生）')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(extractionCalls, 1, 'NR-06：重试不得重新抽取（不付费重抽、不产生第二批）')
  assertEqual(appendAttempts, 2, 'append 重试 1 次（共 2 次）')
  assertEqual(hostAppends.size, 1, '同一幂等键被宿主去重：不重复追加')
  assertEqual(seen.appended.length, 2, '引擎发起 2 次 append（首次崩溃后重试）')
  assertEqual(seen.appended[0].idempotencyKey, seen.appended[1].idempotencyKey, '两次幂等键一致')
  assertEqual(seen.appended[0].changesHash, seen.appended[1].changesHash, '两次 changesHash 一致')
  assertEqual(seen.appended[1].changes[0].data.summary, '登记簿的新名字', '重放送的是首次那批 changes（不是重抽结果）')
  const step2 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step2.status, 'DONE', '重试后 DONE')
  assertEqual(step2.detail.canon_append?.status, 'appended', '最终标记 status=appended')
  assertEqual(step2.detail.canon_append?.change_set_id, 51, '最终标记记录 change_set_id=51')
  assertEqual(step2.detail.replayed_canon_append, true, '明细标明是重放 append')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  assertEqual(seen.commits[0].canon_change_set_id, 51, '提交带 append 创建的 change_set_id=51')
  return 'append 副作用后崩溃：pending 标记含 changes；重试不重抽、同幂等键重放；宿主去重后仅 1 批；提交带 51'
})

await checkAsync('N-04 append 副作用后崩溃重放：events/memory 提案引用与 step detail pending/authorized 不丢失，不重复调用 propose', async () => {
  const hostAppends = new Map()
  let appendAttempts = 0
  let crashOnce = true
  let proposeEventCalls = 0
  let proposeMemoryCalls = 0
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿的新名字' }, reason: '正文埋下', evidence: '第五段' }],
    extractionEvents: [{ kind: 'event', summary: '林川进入旧站台', note: '正文' }],
    extractionMemory: '林川发现登记簿新名字',
    appendImpl: (args) => {
      appendAttempts += 1
      if (!hostAppends.has(args.idempotencyKey)) {
        hostAppends.set(args.idempotencyKey, {
          change_set_id: 51, changes: args.changes,
          items: args.changes.map((_, i) => ({ item_id: 300 + i })),
        })
      }
      if (crashOnce) { crashOnce = false; const err = new Error('模拟 append 副作用后崩溃'); err.code = 'SIMULATED_APPEND_CRASH'; throw err }
      return hostAppends.get(args.idempotencyKey)
    },
  })
  const origProposeEvents = deps.proposeEvents
  const origProposeMemory = deps.proposeMemory
  deps.proposeEvents = (args) => { proposeEventCalls += 1; return origProposeEvents(args) }
  deps.proposeMemory = (args) => { proposeMemoryCalls += 1; return origProposeMemory(args) }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({
    db, store, chapters: 1,
    flags: { auto_commit_events: true, auto_commit_memory: true },
  })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次 append 崩溃应 BLOCKED')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.canon_append?.status, 'pending', '失败明细保留 pending 幂等标记')
  assertEqual(Array.isArray(step1.detail.canon_append?.proposal_refs) && step1.detail.canon_append.proposal_refs.length, 2, 'pending 标记持久化首轮已创建的 proposal_refs')
  assert(Array.isArray(step1.detail.canon_append?.events) && step1.detail.canon_append.events.length === 1, 'pending 标记持久化 events 原始输出')
  assert(String(step1.detail.canon_append?.memory || '').includes('登记簿新名字'), 'pending 标记持久化 memory 原始输出')
  assertEqual(proposeEventCalls, 1, '首轮 proposeEvents 调用 1 次')
  assertEqual(proposeMemoryCalls, 1, '首轮 proposeMemory 调用 1 次')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(seen.prompts.filter((p) => p.stage === 'STATE_PROPOSALS').length, 1, '重放不重新抽取（STATE_PROPOSALS 模型调用 1 次）')
  assertEqual(proposeEventCalls, 1, '重放不重复调用 proposeEvents')
  assertEqual(proposeMemoryCalls, 1, '重放不重复调用 proposeMemory')
  assertEqual(appendAttempts, 2, 'append 重试 1 次（共 2 次）')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  const commitRefs = (seen.commits[0].proposals || []).map((r) => `${r.type}:${r.id}`)
  assert(commitRefs.includes('event:100') && commitRefs.includes('memory:200'), `COMMIT 仍带 event/memory 提案引用（实际 ${JSON.stringify(commitRefs)}）`)
  const step2 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step2.status, 'DONE', '重试后 DONE')
  assertEqual(step2.detail.replayed_canon_append, true, '明细标明是重放 append')
  const authorized = Array.isArray(step2.detail.authorized) ? step2.detail.authorized : []
  const pending = Array.isArray(step2.detail.pending) ? step2.detail.pending : []
  assert(authorized.includes('event:100') && authorized.includes('memory:200'), `step detail 保留 authorized（实际 ${JSON.stringify(authorized)}）`)
  assertEqual(pending.length, 0, '授权全开时无 pending 残留')
  assertEqual(step2.detail.events_count, 1, 'step detail events_count 还原首轮值')
  assert(Number(step2.detail.memory_chars) > 0, 'step detail memory_chars 还原首轮值')
  assertEqual(step2.detail.proposals, 2, 'step detail proposals 计数还原')
  return '重放保留 events/memory 提案引用：commit 带 event+memory、detail 保留 authorized、不重抽/不重复 propose'
})

await checkAsync('R4-07 append 确定性业务拒绝（GENRE_BOUNDARY_VIOLATION）→ 标记 failed 不重放，retry 重新抽取后可恢复', async () => {
  const badCanon = [{ op: 'add', target: 'world_entry', data: { title: '禁术', content: '他修炼魔法并觉醒了异能' }, reason: '越界', evidence: '正文' }]
  const goodCanon = [{ op: 'add', target: 'foreshadow', data: { summary: '修正后的伏笔' }, reason: '改写', evidence: '正文' }]
  let extractionCalls = 0
  let appendAttempts = 0
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: badCanon,
    extractionEvents: [],
    extractionMemory: '',
    appendImpl: (args) => {
      appendAttempts += 1
      if (args.changes && args.changes.some((c) => c.data && c.data.content && String(c.data.content).includes('魔法'))) {
        const err = new Error('设定变更项越过题材边界：出现不允许的元素「魔法」')
        err.code = 'GENRE_BOUNDARY_VIOLATION'
        throw err
      }
      return { change_set_id: 51, items: (args.changes || []).map((_, i) => ({ item_id: 400 + i })) }
    },
  })
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      extractionCalls += 1
      const body = extractionCalls === 1
        ? { events: [], memory: '', canon_changes: badCanon }
        : { events: [], memory: '', canon_changes: goodCanon }
      return { text: JSON.stringify(body), usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const blocked = store.getRun(run.run_id)
  assertEqual(blocked.status, 'BLOCKED', '首次确定性拒绝应 BLOCKED')
  assertEqual(blocked.failure_code, 'GENRE_BOUNDARY_VIOLATION', 'failure_code 保留原错误码')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.canon_append?.status, 'failed', '确定性拒绝标记 status=failed（不是可重放的 pending）')
  assertEqual(step1.detail.canon_append?.changes?.length || 0, 0, 'failed 标记清空重放载荷 changes')
  assertEqual(step1.detail.canon_append?.failed_code, 'GENRE_BOUNDARY_VIOLATION', 'failed 标记记录失败码')
  assertEqual(seen.appended.length, 1, '首次 append 1 次')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(extractionCalls, 2, 'R4-07：重试重新抽取（不再永久重放同一批无效 changes）')
  assertEqual(appendAttempts, 2, 'append 共 2 次：首次拒绝 + 重抽后的新批次成功')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  assertEqual(seen.commits[0].canon_change_set_id, 51, '提交带新批次创建的 change_set_id=51')
  const step2 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step2.status, 'DONE', '重试后 DONE')
  assertEqual(step2.detail.canon_append?.status, 'appended', '最终标记 status=appended')
  assertEqual(seen.appended[1].changes[0].data.summary, '修正后的伏笔', '第二次 append 送的是重抽后的新批次')
  return '确定性拒绝标记 failed（清空重放载荷）→ retry 重新抽取成功；瞬态失败仍按 NR-06 重放'
})

await checkAsync('R5-01 append 的 canon store 确定性校验错误（CanonError，如 ENTITY_NOT_FOUND）同样标记 failed，retry 重新抽取', async () => {
  const badCanon = [{ op: 'update', target: 'character', name: '不存在的角色', data: { status: '受伤' }, reason: '引用错误', evidence: '正文' }]
  const goodCanon = [{ op: 'add', target: 'foreshadow', data: { summary: '重新抽取后的伏笔' }, reason: '改写', evidence: '正文' }]
  let extractionCalls = 0
  let appendAttempts = 0
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: badCanon,
    extractionEvents: [],
    extractionMemory: '',
    appendImpl: (args) => {
      appendAttempts += 1
      if (args.changes && args.changes.some((c) => c.target === 'character' && c.op === 'update' && c.data && c.data.status === '受伤')) {
        const err = new Error('要修改的角色「不存在的角色」不存在')
        err.name = 'CanonError'
        err.code = 'ENTITY_NOT_FOUND'
        err.status = 404
        throw err
      }
      return { change_set_id: 52, items: (args.changes || []).map((_, i) => ({ item_id: 500 + i })) }
    },
  })
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      extractionCalls += 1
      const body = extractionCalls === 1
        ? { events: [], memory: '', canon_changes: badCanon }
        : { events: [], memory: '', canon_changes: goodCanon }
      return { text: JSON.stringify(body), usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1 })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const blocked = store.getRun(run.run_id)
  assertEqual(blocked.status, 'BLOCKED', '首次 CanonError 校验拒绝应 BLOCKED')
  assertEqual(blocked.failure_code, 'ENTITY_NOT_FOUND', 'failure_code 保留 CanonError 错误码')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.canon_append?.status, 'failed', 'CanonError 也标记 status=failed（不是可重放的 pending）')
  assertEqual(step1.detail.canon_append?.changes?.length || 0, 0, 'failed 标记清空重放载荷 changes')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(extractionCalls, 2, 'R5-01：CanonError 重试重新抽取（不再永久重放）')
  assertEqual(appendAttempts, 2, 'append 共 2 次：首次 CanonError + 重抽后的新批次成功')
  assertEqual(seen.commits.length, 1, '提交 1 次')
  assertEqual(seen.commits[0].canon_change_set_id, 52, '提交带新批次创建的 change_set_id=52')
  return 'CanonError 确定性拒绝同样 failed → retry 重新抽取成功（覆盖 R4-07 错误码列表遗漏）'
})

// ── R5-05：失败章节留下的 pending 提案在重抽前清理（确定性 append 拒绝 + 宿主清理失败兜底）──
function makeProposalStaleSetup({ rejectFailOnce = false } = {}) {
  const badCanon = [{ op: 'add', target: 'world_entry', data: { title: '禁术', content: '他修炼魔法并觉醒了异能' }, reason: '越界', evidence: '正文' }]
  const goodCanon = [{ op: 'add', target: 'foreshadow', data: { summary: '修正后的伏笔' }, reason: '改写', evidence: '正文' }]
  const pending = { event: new Map(), memory: new Map() }
  let nextId = 1
  let extractionCalls = 0
  let rejectCalls = 0
  let rejectShouldFail = rejectFailOnce
  const { db, store, deps, seen } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: badCanon,
    extractionEvents: [],
    extractionMemory: '',
    appendImpl: (args) => {
      if (args.changes && args.changes.some((c) => c.data && String(c.data.content || '').includes('魔法'))) {
        const err = new Error('设定变更项越过题材边界：出现不允许的元素「魔法」')
        err.code = 'GENRE_BOUNDARY_VIOLATION'
        throw err
      }
      return { change_set_id: 61, items: (args.changes || []).map((_, i) => ({ item_id: 600 + i })) }
    },
  })
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      extractionCalls += 1
      const body = extractionCalls === 1
        ? { events: [{ kind: 'event', summary: '旧事实A', note: '正文' }], memory: '旧记忆A', canon_changes: badCanon }
        : { events: [{ kind: 'event', summary: '新事实B', note: '正文' }], memory: '新记忆B', canon_changes: goodCanon }
      return { text: JSON.stringify(body), usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  deps.proposeEvents = async ({ run, chapterId, events }) => events.map((e) => {
    const key = `${run.run_id}:${chapterId}:event:${e.summary}`
    for (const [id, row] of pending.event) {
      if (row.status === 'pending' && row.key === key) return { type: 'event', id }
    }
    const id = nextId += 1
    pending.event.set(id, { key, summary: e.summary, status: 'pending' })
    return { type: 'event', id }
  })
  deps.proposeMemory = async ({ run, chapterId, delta }) => {
    const key = `${run.run_id}:${chapterId}:memory`
    for (const [id, row] of pending.memory) {
      if (row.status === 'pending' && row.key === key) return { type: 'memory', id }
    }
    const id = nextId += 1
    pending.memory.set(id, { key, delta, status: 'pending' })
    return { type: 'memory', id }
  }
  deps.rejectPendingProposals = async ({ refs }) => {
    rejectCalls += 1
    if (rejectShouldFail) {
      rejectShouldFail = false
      throw new Error('模拟清理暂时失败')
    }
    let rejected = 0
    for (const ref of refs) {
      const table = ref.type === 'event' ? pending.event : pending.memory
      const row = table.get(ref.id)
      if (row && row.status === 'pending') { row.status = 'reject'; rejected += 1 }
    }
    return { selected: refs.length, rejected }
  }
  const rowsOf = (type, status = '') => [...pending[type].entries()]
    .map(([id, row]) => ({ id, ...row }))
    .filter((row) => !status || row.status === status)
  return { db, store, deps, seen, rowsOf, stats: () => ({ extractionCalls, rejectCalls }) }
}

await checkAsync('R5-05 确定性 append 失败：立即拒绝本次 pending 事件/记忆提案；重抽不同结果不残留两批', async () => {
  const { db, store, deps, rowsOf, stats } = makeProposalStaleSetup()
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_propose_events: true, auto_propose_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次确定性拒绝应 BLOCKED')
  assertEqual(rowsOf('event', 'pending').length, 0, '失败后事件 pending 提案应已拒绝')
  assertEqual(rowsOf('memory', 'pending').length, 0, '失败后记忆 pending 提案应已拒绝')
  assertEqual(rowsOf('event', 'reject').length, 1, '旧事件提案保留为非 pending（status=reject）')
  assertEqual(rowsOf('memory', 'reject').length, 1, '旧记忆提案保留为非 pending（status=reject）')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.canon_append?.proposal_cleanup?.ok, true, 'failed 标记记录清理成功')
  assertEqual(step1.detail.canon_append?.proposal_cleanup?.rejected, 2, 'failed 标记记录拒绝 2 条（事件+记忆）')
  const firstIds = [...rowsOf('event').map((r) => r.id), ...rowsOf('memory').map((r) => r.id)]
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(stats().extractionCalls, 2, 'R5-05：重试重新抽取 1 次')
  const pendingEvents = rowsOf('event', 'pending')
  const pendingMemories = rowsOf('memory', 'pending')
  assertEqual(pendingEvents.length, 1, '重抽后仅 1 条新事件 pending')
  assertEqual(pendingEvents[0].summary, '新事实B', '旧事件 A 不再 pending，只留新事件 B')
  assertEqual(pendingMemories.length, 1, '重抽后仅 1 条新记忆 pending')
  assertEqual(pendingMemories[0].delta, '新记忆B', '旧记忆 A 不再 pending，只留新记忆 B')
  const newIds = [pendingEvents[0].id, pendingMemories[0].id]
  assert(newIds.every((id) => !firstIds.includes(id)), '新提案使用新 id，不是复用的旧 pending')
  const step2 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  const refs2 = Array.isArray(step2.detail?.refs) ? step2.detail.refs : []
  assert(refs2.includes(`event:${pendingEvents[0].id}`) && refs2.includes(`memory:${pendingMemories[0].id}`), `步骤明细应引用新提案（实际 ${JSON.stringify(refs2)}）`)
  return '失败即拒绝旧 pending；重抽后只剩新事件/新记忆，步骤明细引用新 id'
})

await checkAsync('R5-05b 宿主清理暂时失败：failed 标记保留 refs；重试前补清后重抽，旧提案不残留、记忆不拿回旧文本', async () => {
  const { db, store, deps, rowsOf, stats } = makeProposalStaleSetup({ rejectFailOnce: true })
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_propose_events: true, auto_propose_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', '首次确定性拒绝应 BLOCKED')
  assertEqual(rowsOf('event', 'pending').length, 1, '清理暂时失败：旧事件仍 pending（等待重试前补清）')
  assertEqual(rowsOf('memory', 'pending').length, 1, '清理暂时失败：旧记忆仍 pending（等待重试前补清）')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.canon_append?.proposal_cleanup?.ok, false, 'failed 标记如实记录首次清理失败')
  assertEqual(step1.detail.canon_append?.proposal_refs?.length, 2, 'failed 标记保留 proposal_refs 供重试前补清')
  const decisions1 = store.listDecisions(run.run_id).map((d) => d.decision)
  assert(decisions1.includes('PROPOSAL_PENDING_REJECT_FAILED'), '首次清理失败必须留痕（PROPOSAL_PENDING_REJECT_FAILED）')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(stats().extractionCalls, 2, '重试重新抽取')
  assert(stats().rejectCalls >= 2, `首次清理失败 + 重试前补清，共调用至少 2 次（实际 ${stats().rejectCalls}）`)
  const oldEvents = rowsOf('event', 'pending')
  const oldMemories = rowsOf('memory', 'pending')
  assertEqual(oldEvents.length, 1, '补清后只留 1 条新事件 pending')
  assertEqual(oldEvents[0].summary, '新事实B', '旧事件 A 已拒绝，不在 pending')
  assertEqual(oldMemories.length, 1, '补清后只留 1 条新记忆 pending')
  assertEqual(oldMemories[0].delta, '新记忆B', '旧记忆 A 已拒绝；重抽拿到的是新记忆 B 而不是旧 pending 的 ref')
  assertEqual(rowsOf('event', 'reject').length, 1, '旧事件行保留 status=reject')
  assertEqual(rowsOf('memory', 'reject').length, 1, '旧记忆行保留 status=reject')
  const decisions2 = store.listDecisions(run.run_id).map((d) => d.decision)
  assert(decisions2.includes('PROPOSAL_PENDING_REJECTED'), '补清成功必须留痕（PROPOSAL_PENDING_REJECTED）')
  const step2 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  const refs2 = Array.isArray(step2.detail?.refs) ? step2.detail.refs : []
  assert(refs2.includes(`event:${oldEvents[0].id}`) && refs2.includes(`memory:${oldMemories[0].id}`), `步骤明细应引用新提案（实际 ${JSON.stringify(refs2)}）`)
  return '首次清理失败不掩原错；重试前按 failed 标记 refs 补清，新抽取不拿回旧记忆'
})

await checkAsync('R5-05c proposeMemory 失败：同轮已创建的 pending 事件提案立即拒绝，失败明细留 refs，重抽不残留', async () => {
  const pendingEvents = new Map()
  let nextEventId = 1
  let extractionCalls = 0
  let memoryShouldFail = true
  let rejectCalls = 0
  const { db, store, deps } = makeCanonDepsSetup({
    blueprintCanon: null,
    extractionCanon: [],
    extractionEvents: [],
    extractionMemory: '',
  })
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    if (String(args.prompt || '').includes('状态记录员')) {
      extractionCalls += 1
      const body = extractionCalls === 1
        ? { events: [{ kind: 'event', summary: '记忆失败前的旧事件A', note: '正文' }], memory: '旧记忆A', canon_changes: [] }
        : { events: [{ kind: 'event', summary: '重抽后的新事件B', note: '正文' }], memory: '新记忆B', canon_changes: [] }
      return { text: JSON.stringify(body), usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' }
    }
    return baseCallModel(args)
  }
  deps.proposeEvents = async ({ events }) => events.map((e) => {
    for (const [id, row] of pendingEvents) {
      if (row.status === 'pending' && row.summary === e.summary) return { type: 'event', id }
    }
    const id = nextEventId += 1
    pendingEvents.set(id, { summary: e.summary, status: 'pending' })
    return { type: 'event', id }
  })
  deps.proposeMemory = async () => {
    if (memoryShouldFail) { memoryShouldFail = false; throw new Error('模拟记忆提案写入失败') }
    return { type: 'memory', id: 900 }
  }
  deps.rejectPendingProposals = async ({ refs }) => {
    rejectCalls += 1
    let rejected = 0
    for (const ref of refs) {
      if (ref.type !== 'event') continue
      const row = pendingEvents.get(ref.id)
      if (row && row.status === 'pending') { row.status = 'reject'; rejected += 1 }
    }
    return { selected: refs.length, rejected }
  }
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ db, store, chapters: 1, flags: { auto_propose_events: true, auto_propose_memory: true } })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  assertEqual(store.getRun(run.run_id).status, 'BLOCKED', 'proposeMemory 失败应 BLOCKED')
  assertEqual([...pendingEvents.values()].filter((r) => r.status === 'pending').length, 0, '已创建的旧事件提案应立即拒绝')
  assertEqual(rejectCalls, 1, 'proposeMemory 失败出口调用清理 1 次')
  const step1 = store.getStep(run.run_id, 1, 'STATE_PROPOSALS')
  assertEqual(step1.detail.orphaned_proposal_refs?.length, 1, '失败明细保存 orphaned_proposal_refs 供重试前补清')
  assertEqual(step1.detail.proposal_cleanup?.ok, true, '失败明细记录清理成功')
  store.transition(run.run_id, 'RUNNING', { failure_code: null, failure_message: null })
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  const final = store.getRun(run.run_id)
  assertEqual(final.status, 'EXPORT_READY', `重试后应完成（实际 ${final.status}:${final.failure_code || ''}:${final.failure_message || ''}）`)
  assertEqual(extractionCalls, 2, '重试重新抽取')
  const pendingList = [...pendingEvents.entries()].filter(([, r]) => r.status === 'pending')
  assertEqual(pendingList.length, 1, '重抽后只留 1 条新事件 pending')
  assertEqual(pendingList[0][1].summary, '重抽后的新事件B', '旧事件 A 已拒绝，不残留在 pending')
  assertEqual([...pendingEvents.values()].filter((r) => r.status === 'reject').length, 1, '旧事件行保留 reject 审计')
  return 'proposeMemory 失败出口拒绝已建事件提案，重抽后只留新事件'
})

await checkAsync('CR-19 建议修复 30k 上限：超限跳过保留原稿并留痕；恰好 30000 字仍允许 DSH 建议修复', async () => {
  // gFillerProse 会额外插入段落空行，这里按原始长度精确截到边界（引擎的 30k 检查读 prose.length）。
  const exactProse = (n) => gFillerProse(n + 400).slice(0, n)
  const overLimit = exactProse(REPAIR_TEXT_MAX_CHARS + 1)
  assertEqual(overLimit.length, REPAIR_TEXT_MAX_CHARS + 1, '前置：超限正文原始长度精确为 30001')
  const r = await t3Setup({
    prose: () => overLimit,
    targetWords: 600,
    continuityCheck: t3ContinuityPass,
    dshHandler: (args) => ({
      text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 1, text: SAFE_PROSE }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh',
    }),
    flags: { auto_propose_events: false, auto_propose_memory: false },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `超限跳过建议修复后应照常提交（实际 ${r.final.status}:${r.final.failure_code || ''}:${r.final.failure_message || ''}）`)
  assertEqual(r.seen.dshCalls.length, 0, '超 30k 不得发起 DSH 建议修复（旧路径会在 try 外抛 DSH_REPAIR_INPUT_TOO_LARGE 把运行打停）')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 0, '也不得回退模型修复')
  assertEqual(r.state.committed[0].chars, overLimit.length, '保留原稿（不截断）')
  const decisions = r.store.listDecisions(r.run.run_id)
  const skipped = decisions.find((d) => d.decision === 'QUALITY_ADVISORY_REPAIR_SKIPPED')
  assert(skipped, '必须记 QUALITY_ADVISORY_REPAIR_SKIPPED')
  assert(String(skipped.reason).includes(String(REPAIR_TEXT_MAX_CHARS)) && String(skipped.reason).includes('不截断'), '理由可解释（写明 30000 上限且不截断）')
  assert(!String(skipped.reason).includes(overLimit.slice(0, 40)), '理由不得回显正文内容')
  assert(decisions.some((d) => d.decision === 'QUALITY_ADVISORY_REPAIR_REMAINING' && /OVERSHOOTS_TARGET/.test(d.reason)), '残留建议项如实留痕')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assertEqual(step.detail.repairs_used, 0, '超上限未消耗修复预算')
  assertEqual(step.detail.advisory_repair_used, false, 'advisory_repair_used=false')
  assertEqual(r.store.getStep(r.run.run_id, 1, 'COMMIT').detail.auto_fix.attempts, 0, 'auto_fix.attempts=0')
  assertEqual(r.store.countCalls(r.run.run_id), 2, '调用 = 蓝图 + 正文（无修复）')
  // 正例：恰好 30000 字允许走 DSH 建议修复
  const atLimit = exactProse(REPAIR_TEXT_MAX_CHARS)
  assertEqual(atLimit.length, REPAIR_TEXT_MAX_CHARS, '前置：边界正文原始长度精确为 30000')
  const r2 = await t3Setup({
    prose: ({ call }) => (call === 1 ? atLimit : SAFE_PROSE),
    targetWords: 600,
    continuityCheck: t3ContinuityPass,
    dshHandler: (args) => ({
      text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 1, text: SAFE_PROSE }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh',
    }),
    flags: { auto_propose_events: false, auto_propose_memory: false },
  })
  assertEqual(r2.final.status, 'EXPORT_READY', `恰好 30000 字应正常完成（实际 ${r2.final.status}:${r2.final.failure_code || ''}）`)
  assertEqual(r2.seen.dshCalls.length, 1, '恰好 30000 字允许发起 DSH 建议修复')
  assert(r2.seen.dshCalls[0].prompt.includes(atLimit), 'DSH 提示词包含完整原正文')
  assertEqual(r2.state.committed[0].chars, SAFE_PROSE.length, '修复成功采纳')
  return '30001 字跳过（0 DSH/模型修复、保留原稿、原因可解释）；恰好 30000 字 DSH 建议修复成功'
})

check('CR-19 题材边界修复文案按 world_mode 生成，engine 与 DSH 共用同一份指令', () => {
  const issue = { code: 'GENRE_BOUNDARY_VIOLATION', severity: 'major', message: '越过题材边界：出现不允许的元素「系统、魔法」', terms: ['系统', '魔法'] }
  const chapter = { index: 1, title: '一章', target_words: 600 }
  const realistic = buildRepairPrompt({ text: '正文', issues: [issue], chapter, genreContract: { world_mode: 'realistic' } })
  assert(realistic.includes('不得用魔法、异能、系统、修仙等超自然/力量体系设定替代') && realistic.includes('现实日常细节'), 'realistic 保持现实口径')
  assert(realistic.includes('系统、魔法'), 'realistic 点明命中词')
  const low = buildRepairPrompt({ text: '正文', issues: [issue], chapter, genreContract: { world_mode: 'low_fantasy' } })
  assert(low.includes('可以保留') && low.includes('不要一概改成纯现实日常'), 'low_fantasy 允许保留低幻想设定，不再写死换成现实日常')
  assert(!low.includes('不得用魔法、异能、系统、修仙等超自然/力量体系设定替代'), 'low_fantasy 不得复用 realistic 禁词替代指令')
  const high = buildRepairPrompt({ text: '正文', issues: [issue], chapter, genreContract: { world_mode: 'high_fantasy' } })
  assert(high.includes('幻想设定（魔法、修仙、系统、异能等按契约）应保留') && !high.includes('换成题材允许的现实日常细节'), 'high_fantasy 保留幻想设定')
  const generic = buildRepairPrompt({ text: '正文', issues: [issue], chapter })
  assert(generic.includes('按作品题材契约允许的范围改写') && !generic.includes('现实日常细节'), '无契约时给通用口径而不是写死现实')
  const nonGenre = buildRepairPrompt({ text: '正文', issues: [{ code: 'SHORT_OF_TARGET', severity: 'major', message: '短' }], chapter })
  assert(!nonGenre.includes('题材边界，唯一内容硬门禁'), '负例：无 GENRE 问题不出现题材修复指令')
  const sharedLow = buildGenreBoundaryRepairInstruction({ hit: issue, worldMode: 'low_fantasy' })
  assert(low.includes(sharedLow), 'engine 使用共享题材指令文案')
  const dshLow = buildDshProseRepairPrompt({ runId: 'r1', chapterId: 1, chapterText: '正文', issues: [issue], genreContract: { world_mode: 'low_fantasy' } })
  assert(dshLow.includes(sharedLow), 'DSH 提示词使用同一份共享题材指令文案')
  assert(dshLow.includes('系统、魔法'), 'DSH 提示词点明命中词')
  const dshHigh = buildDshProseRepairPrompt({ runId: 'r1', chapterId: 1, chapterText: '正文', issues: [issue], genreContract: { world_mode: 'high_fantasy' } })
  assert(dshHigh.includes('幻想设定（魔法、修仙、系统、异能等按契约）应保留') && !dshHigh.includes('现实日常细节'), 'DSH high_fantasy 口径')
  const dshNoGenre = buildDshProseRepairPrompt({ runId: 'r1', chapterId: 1, chapterText: '正文', issues: [] })
  assert(!dshNoGenre.includes('题材边界，唯一内容硬门禁'), '负例：DSH 无 GENRE 问题不出现题材指令')
  return 'realistic/low_fantasy/high_fantasy/通用四档 + 无 GENRE 负例；engine 与 DSH 同源'
})

check('CR-20 题材契约只注入一次：genreContract 非空时跳过 narrative.genre（蓝图/正文/审稿）', () => {
  const contractBlock = '【题材契约-悬疑】现实背景，禁止超自然；题材边界是唯一硬门槛'
  const narrative = {
    genre: contractBlock, rhythm: '【节奏块-允许闲笔不设配额】', threads: '【线程块-支线触点】', foreshadow: '【伏笔块-可未闭合】',
  }
  const genreContract = { genre: '悬疑', world_mode: 'realistic', block: contractBlock }
  const count = (text, needle) => text.split(needle).length - 1
  const bp = buildBlueprintPrompt({
    contextText: '【作品】测试作品', chapter: { index: 6, title: '第六章', target_words: 2000, goal: '进入旧站台' },
    run: { mode: 'new' }, prev: null, mandatoryBlock: '',
    narrative, genreContract, canonFeedback: ['作者反馈：保持冷峻'], canonEnabled: true,
  })
  assertEqual(count(bp, contractBlock), 1, `蓝图提示词题材契约只能出现 1 次（实际 ${count(bp, contractBlock)}）`)
  assert(bp.includes('【节奏块-允许闲笔不设配额】') && bp.includes('【线程块-支线触点】') && bp.includes('【伏笔块-可未闭合】'), '叙事块其余字段保留')
  const prose = buildProsePrompt({
    contextText: '【作品】测试作品', blueprint: { goal: '进入旧站台', beats: ['压票'] },
    chapter: { index: 6, title: '第六章', target_words: 2000, goal: '进入旧站台' },
    run: { mode: 'new' }, style: {}, mandatoryBlock: '',
    narrative, genreContract, canonFeedback: ['作者反馈：保持冷峻'], canonBlock: '', canonEnabled: true,
  })
  assertEqual(count(prose, contractBlock), 1, `正文提示词题材契约只能出现 1 次（实际 ${count(prose, contractBlock)}）`)
  const review = buildReviewPrompt({
    text: '正文', chapter: { index: 1, title: '一章', target_words: 600 }, blueprint: {},
    narrative, genreContract, canonEnabled: true,
  })
  assertEqual(count(review, contractBlock), 1, '审稿提示词题材契约只出现 1 次')
  // 负例/旧调用：没有 genreContract 时 narrative.genre 仍然保留（不能被误删）
  const onlyNarrative = buildBlueprintPrompt({
    contextText: 'c', chapter: { index: 1, title: 't' }, run: { mode: 'new' },
    narrative: { genre: '【唯一题材块】', rhythm: '【节奏】' }, canonEnabled: true,
  })
  assertEqual(count(onlyNarrative, '【唯一题材块】'), 1, '无 genreContract 时 narrative.genre 仍保留 1 次')
  return 'genreContract 存在时 narrative.genre 被跳过（蓝图/正文/审稿各 1 次）；单独 narrative.genre 仍保留'
})

await checkAsync('P3-08 dsh_applied_fingerprints 用于恢复判定：只留 applied 的旧明细也按已尝试处理，不重复调 DSH', async () => {
  const fingerprintFor = (runId) => dshRepairFingerprint({
    runId, chapterId: 1, failureCode: 'REDLINE_HITS', inputHash: sha256(T3_REDLINE_MAJOR_PROSE), proposalHash: '',
  })
  let seededFp = ''
  const r = await t3Setup({
    prose: ({ call }) => (call === 1 ? T3_REDLINE_MAJOR_PROSE : SAFE_PROSE),
    scanRedlines: t3RedlineScan,
    continuityCheck: t3ContinuityPass,
    dshHandler: (args) => ({
      text: JSON.stringify({ kind: 'prose_repair', run_id: args.run.run_id, chapter_id: 1, text: SAFE_PROSE }),
      usage: null, finish_reason: null, model: 'deepseek-flash', channel: 'dsh', provider: 'dsh',
    }),
    beforeStart: (store, run) => {
      seededFp = fingerprintFor(run.run_id)
      store.beginStep({
        runId: run.run_id, chapterId: 1, step: 'PROSE_GENERATION', inputHash: 'seed',
        detail: {
          draft_id: 0, repairs_used: 0, dsh_repair_attempts: 0,
          dsh_attempted_fingerprints: [], dsh_applied_fingerprints: [seededFp], advisory_repair_used: false,
        },
      })
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `应完成（实际 ${r.final.status}:${r.final.failure_code || ''}:${r.final.failure_message || ''}）`)
  assert(seededFp, '前置：已写入 applied 指纹')
  assertEqual(r.seen.dshCalls.length, 0, 'applied 指纹已存在 → 不得对同一稿重复发起 DSH 修复')
  assertEqual(r.seen.modelCalls.filter((x) => x.stage === 'REPAIRING').length, 1, '跳过 DSH 后回退模型修复 1 次')
  assertEqual(r.state.committed[0].chars, SAFE_PROSE.length, '修复后正文提交')
  const step = r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION')
  assert(step.detail.dsh_attempted_fingerprints.includes(seededFp), 'applied 指纹归并进 attempted')
  assert(step.detail.dsh_applied_fingerprints.includes(seededFp), 'applied 指纹保留')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(!decisions.includes('DSH_REPAIR_REQUESTED'), '不得记 DSH_REPAIR_REQUESTED（未重复尝试）')
  return '旧明细只有 applied 指纹：恢复按已尝试处理，0 次 DSH 重复调用，回退模型修复成功'
})

// ── 汇总 ────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
console.log(`\n一键成书 AI 离线验收：通过 ${results.length - failed.length} / 未通过 ${failed.length}（共 ${results.length} 条，零计费）`)
if (failed.length) {
  console.log('未通过：' + failed.map((f) => f.name).join('；'))
  process.exitCode = 1
}
fs.rmSync(TMP_ROOT, { recursive: true, force: true })
