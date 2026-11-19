#!/usr/bin/env node
/**
 * 一键成书 · AI 模式的价格表与 usage 归一化（纯函数，零依赖、零计费）。
 *
 * ── 为什么金额用「微元整数」而不是浮点数 ─────────────────────────────
 * 浮点数在累加时会把 0.1 + 0.2 变成 0.30000000000000004；账单金额一旦出现这种尾差，
 * 作者看到的是"明明没超出预算却提示超了"。因此本模块内部一律用 **1 CNY = 1_000_000 微元**
 * 的 BigInt 整数运算，只有展示层才除以 1e6。
 *
 * ── 为什么 usage 缺失必须是 UNKNOWN 而不是 0 ──────────────────────────
 * provider 没回 usage 时，把它当 0 会让"预算还剩多少"永远算不出来，于是要么悄悄超支、
 * 要么永远不触发预算暂停。本模块把这两种情况分开：
 *   · `usage_available=false` → `actual_cost_micros=null` + `unknown_reason`（不为 0）
 *   · 价格表没有该模型 → `status='unknown'` + `unknown_reason='MODEL_NOT_PRICED'`
 * 调用方据此显示"实际费用未知"，并可用**字符数估算**做预算预占——但估算永远不会被
 * 标记成 actual。这是"估算不是账单"这条纪律的唯一实现点。
 *
 * ── 价格表为什么放在数据库里 ──────────────────────────────────────────
 * 价格会变。写死在前端就无法回答"这笔费用按哪一版价格算的"。这里给出内置默认表
 * （`builtinReferenceTable`），但运行时以 `ocb_pricing` 表为准；响应里始终带
 * `version` 与 `effective_at`，账本每行都记 `price_table_version`。
 */

/** 1 CNY = 1_000_000 微元（整数，避免浮点尾差）。 */
export const MICROS_PER_CNY = 1_000_000
/** 价格表单位：每 100 万 token 的微元数。 */
export const PRICE_UNIT_TOKENS = 1_000_000

export const PRICING_VERSION_DEFAULT = 'builtin-2026-11-15'

/**
 * 内置参考价（**不是账单**）。
 *
 * 数值口径：每 100 万 token 的微元数。
 *   · prompt_cache_hit  = ¥0.20 / 1M  → 200_000 微元
 *   · prompt_cache_miss = ¥2.00 / 1M  → 2_000_000 微元
 *   · completion        = ¥3.00 / 1M  → 3_000_000 微元
 * 这些是"本地默认参考价"，随 DeepSeek 官方价格变动可能过时。作者可在 `ocb_pricing`
 * 表里写入自己的价格行（同 model 键覆盖内置价）。对外展示时必须标注 source。
 */
export function builtinReferenceTable() {
  return {
    version: PRICING_VERSION_DEFAULT,
    effective_at: '2026-11-15T00:00:00+08:00',
    currency: 'CNY',
    unit: 'micros_per_million_tokens',
    source: 'builtin-reference',
    note: '内置参考价，不是账单；可在 ocb_pricing 表覆盖。实际费用以 provider 返回的 usage 为准。',
    models: {
      'deepseek-flash': {
        prompt_cache_hit: 200_000,
        prompt_cache_miss: 2_000_000,
        completion: 3_000_000,
      },
    },
  }
}

/** 把任意输入收敛成一张可用的价格表；坏数据按"该模型未定价"处理，绝不猜价。 */
export function normalizePriceTable(raw, fallback = builtinReferenceTable()) {
  const table = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fallback
  const models = {}
  const src = table.models && typeof table.models === 'object' && !Array.isArray(table.models) ? table.models : {}
  for (const [model, price] of Object.entries(src)) {
    if (!price || typeof price !== 'object') continue
    const completion = toMicros(price.completion)
    const miss = toMicros(price.prompt_cache_miss)
    const hit = toMicros(price.prompt_cache_hit)
    if (completion === null || miss === null || hit === null) continue
    models[String(model)] = {
      prompt_cache_hit: hit,
      prompt_cache_miss: miss,
      completion,
    }
  }
  return {
    version: String(table.version || fallback.version || PRICING_VERSION_DEFAULT),
    effective_at: String(table.effective_at || fallback.effective_at || ''),
    currency: String(table.currency || 'CNY'),
    unit: String(table.unit || 'micros_per_million_tokens'),
    source: String(table.source || 'stored'),
    note: String(table.note || ''),
    models,
  }
}

function toMicros(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

function bigintOf(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0n
  return BigInt(Math.round(n))
}

/**
 * usage 归一化：把 provider 的原样 usage 变成账本字段。
 *
 * DeepSeek 的字段：`prompt_tokens` / `completion_tokens` / `total_tokens` /
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，
 * 以及 `completion_tokens_details.reasoning_tokens`。
 * 兼容端点可能只给前三个；缺失的缓存字段用 prompt_tokens 反推：
 *   miss = prompt - hit（hit 有值时）；都没有时 miss=prompt、hit=0（**保守假设不命中缓存**，
 *   宁可把费用估高，也不要把未知的缓存命中当成免费）。
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      usage_available: false,
      usage_unknown_reason: 'PROVIDER_NO_USAGE',
      prompt_tokens: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 0,
      total_tokens: 0,
    }
  }
  const prompt = num(raw.prompt_tokens)
  const completion = num(raw.completion_tokens)
  const reasoning = num(raw?.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens)
  const hit = num(raw.prompt_cache_hit_tokens)
  const missRaw = raw.prompt_cache_miss_tokens
  const miss = missRaw === undefined || missRaw === null ? null : num(missRaw)
  const totalRaw = raw.total_tokens
  const available = prompt !== null || completion !== null
  if (!available) {
    return {
      usage_available: false,
      usage_unknown_reason: 'PROVIDER_NO_USAGE',
      prompt_tokens: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 0,
      total_tokens: 0,
    }
  }
  const promptTokens = prompt ?? 0
  const completionTokens = completion ?? 0
  const hitTokens = hit ?? 0
  const missTokens = miss !== null ? miss : Math.max(0, promptTokens - hitTokens)
  const totalTokens = totalRaw === undefined || totalRaw === null
    ? promptTokens + completionTokens
    : num(totalRaw) ?? promptTokens + completionTokens
  return {
    usage_available: true,
    usage_unknown_reason: null,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    // reasoning 是 completion 的子集（DeepSeek 官方口径）。单列出来只用于展示，
    // **不能**在计费时再加一遍，否则同一批 token 会被收两次钱。
    reasoning_tokens: reasoning ?? 0,
    prompt_cache_hit_tokens: hitTokens,
    prompt_cache_miss_tokens: missTokens,
    total_tokens: totalTokens,
  }
}

function num(v) {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

/** 内部成本（微元）。整数运算，返回 BigInt。 */
export function computeCostMicros(model, usage, priceTable) {
  const table = priceTable || builtinReferenceTable()
  const price = table.models && table.models[String(model)] ? table.models[String(model)] : null
  if (!usage || usage.usage_available !== true) {
    return { status: 'unknown', cost_micros: null, reason: 'USAGE_UNAVAILABLE' }
  }
  if (!price) {
    return { status: 'unknown', cost_micros: null, reason: 'MODEL_NOT_PRICED' }
  }
  const hit = bigintOf(usage.prompt_cache_hit_tokens)
  const miss = bigintOf(usage.prompt_cache_miss_tokens)
  const out = bigintOf(usage.completion_tokens)
  const raw = hit * bigintOf(price.prompt_cache_hit)
    + miss * bigintOf(price.prompt_cache_miss)
    + out * bigintOf(price.completion)
  // 四舍五入到 1 微元（+半个单位后整除）。
  const rounded = (raw + BigInt(PRICE_UNIT_TOKENS / 2)) / BigInt(PRICE_UNIT_TOKENS)
  return { status: 'known', cost_micros: rounded.toString(), reason: null }
}

/**
 * 估算：**只用于预算预估**，永远不能写进 actual_cost。
 * 口径：中文 1 字 ≈ 1.6 token（保守偏高），英文按 0.3 token/字符。
 */
export function estimateTokensFromChars(chars) {
  const n = Math.max(0, Math.round(Number(chars) || 0))
  return Math.ceil(n * 1.6)
}

export function formatCny(micros) {
  if (micros === null || micros === undefined || micros === '') return null
  const n = Number(micros)
  if (!Number.isFinite(n)) return null
  const yuan = n / MICROS_PER_CNY
  // 最多 6 位小数（1 微元），去掉无意义的尾零；不引入浮点累加，只是格式化。
  let text = yuan.toFixed(6)
  text = text.replace(/0+$/, '').replace(/\.$/, '')
  return text === '' || text === '-0' ? '0' : text
}

export function sumMicros(values) {
  let total = 0n
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue
    const n = Number(v)
    if (!Number.isFinite(n)) continue
    total += BigInt(Math.round(n))
  }
  return total.toString()
}

/**
 * 单次调用的候选价格（预算预占用）：
 * 优先用最近一次同类调用实测 usage 外推；没有实测时用字符估算 +
 * **本次请求的 max_tokens 上界**（输出比输入更容易被低估）。
 * 返回微元字符串；模型未定价时返回 null（调用方据此暂停：无法证明在预算内）。
 */
export function estimateNextCallMicros({ model, priceTable, chars, maxTokens = 0, lastUsage = null }) {
  const table = priceTable || builtinReferenceTable()
  const price = table.models && table.models[String(model)] ? table.models[String(model)] : null
  if (!price) return null
  let usage = lastUsage
  if (!usage || usage.usage_available !== true) {
    const tokens = estimateTokensFromChars(chars)
    const completionFloor = Math.max(200, Math.ceil(tokens * 0.6))
    const completionCeil = Math.max(completionFloor, Math.min(Number(maxTokens) || 0, 64_000))
    usage = {
      usage_available: true,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: tokens,
      completion_tokens: completionCeil,
      total_tokens: tokens + completionCeil,
    }
  }
  const cost = computeCostMicros(model, usage, table)
  return cost.status === 'known' ? cost.cost_micros : null
}
