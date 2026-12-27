#!/usr/bin/env node
/**
 * 一键成书 · AI 模式的价格表与 usage 归一化（纯函数，零依赖、零计费）。
 *
 * 三条硬口径（NS-017 / NS-018）：
 *   ① 价格按 **服务商 / 模型 / 计价版本 / 有效期 / 时段** 解析，硬预算按**最高单价**与
 *      **请求上界**（输入按 UTF-16 码元 ≤ 3 字节 UTF-8 → token 数不超过 UTF-8 字节数；
 *      输出按本次请求的 max_tokens）预占，绝不拿最近一次实测 usage 外推当上限。
 *   ② 金额计算保留原始精度：中间结果用 BigInt「微元 × 1e6」的原始单位，只在落账时四舍五入到微元。
 *   ③ usage 必须通过完整性校验（缺项 / total 不符 / 缓存拆分矛盾 / reasoning 超过 completion
 *      都是 unknown）；不认识或自相矛盾的用量不得标成已知费用，也不得释放预占。
 *
 * 为什么金额用「微元整数」而不是浮点数：浮点累加会出现 0.1+0.2 尾差；内部一律 BigInt。
 *
 * 价格表为什么放在数据库里：价格会变，写死在前端无法回答"这笔按哪一版价格算的"。
 * 内置表是 DeepSeek 官方计价（2026-12-24 抓取），作者可在 `ocb_pricing` 表里覆盖。
 */
import { Buffer } from 'node:buffer'

/** 1 CNY = 1_000_000 微元（整数，避免浮点尾差）。 */
export const MICROS_PER_CNY = 1_000_000
/** 价格表单位：每 100 万 token 的微元数。 */
export const PRICE_UNIT_TOKENS = 1_000_000

export const PRICING_VERSION_DEFAULT = 'deepseek-official-2026-12-24'
const DEFAULT_TZ = 'Asia/Shanghai'

/**
 * 内置官方价（**参考价，不是账单**）：每 10^6 token 的微元数。
 *   deepseek-flash · 高峰（工作日 14:00–18:00 北京时间）：
 *     hit ¥0.04 / miss ¥2 / out ¥8  → 40_000 / 2_000_000 / 8_000_000 微元
 *   deepseek-flash · 闲时（其余时段）：
 *     hit ¥0.02 / miss ¥1 / out ¥4  → 20_000 / 1_000_000 / 4_000_000 微元
 * 来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing （2026-12-24 抓取）
 */
export function builtinReferenceTable() {
  return {
    version: PRICING_VERSION_DEFAULT,
    effective_at: '2026-12-24T00:00:00+08:00',
    expires_at: null,
    currency: 'CNY',
    unit: 'micros_per_million_tokens',
    source: 'official-deepseek-pricing',
    source_url: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
    note: 'DeepSeek 官方计价（2026-12-24 抓取）：工作日 14:00–18:00（北京时间）为高峰价，其余为闲时价。实际费用以 provider 返回的 usage 为准；可在 ocb_pricing 表覆盖。',
    models: {
      // 平铺默认 = 最高单价（无时段信息时的保守口径，也用于旧消费方）。
      'deepseek-flash': {
        prompt_cache_hit: 40_000,
        prompt_cache_miss: 2_000_000,
        completion: 8_000_000,
      },
    },
    entries: [
      {
        provider: 'deepseek',
        model: 'deepseek-flash',
        effective_at: '2026-12-24T00:00:00+08:00',
        expires_at: null,
        prices: null,
        periods: [
          {
            label: 'peak', days: [1, 2, 3, 4, 5], from: '14:00', to: '18:00', tz: 'Asia/Shanghai',
            prices: { prompt_cache_hit: 40_000, prompt_cache_miss: 2_000_000, completion: 8_000_000 },
          },
          {
            label: 'off_peak', days: 'all', from: '00:00', to: '24:00', tz: 'Asia/Shanghai',
            prices: { prompt_cache_hit: 20_000, prompt_cache_miss: 1_000_000, completion: 4_000_000 },
          },
        ],
      },
    ],
  }
}

function toMicros(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

function normalizePriceFields(price) {
  if (!price || typeof price !== 'object' || Array.isArray(price)) return null
  const completion = toMicros(price.completion)
  const miss = toMicros(price.prompt_cache_miss)
  const hit = toMicros(price.prompt_cache_hit)
  if (completion === null || miss === null || hit === null) return null
  return { prompt_cache_hit: hit, prompt_cache_miss: miss, completion }
}

function parseClock(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim())
  if (!m) return null
  const h = Number(m[1]); const min = Number(m[2])
  if (h < 0 || h > 24 || min < 0 || min > 59) return null
  if (h === 24 && min !== 0) return null
  return h * 60 + min
}

function normalizeDays(days) {
  if (days === undefined || days === null || days === 'all' || days === '*') return [1, 2, 3, 4, 5, 6, 7]
  if (!Array.isArray(days) || !days.length) return null
  const out = []
  for (const d of days) {
    const n = Number(d)
    if (!Number.isInteger(n) || n < 0 || n > 7) return null
    // 1..7 = 周一..周日（ISO 序）；0 视为周日。
    out.push(n === 0 ? 7 : n)
  }
  return [...new Set(out)]
}

function strOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  return String(v)
}

/** 把任意输入收敛成一张可用的价格表；坏数据按"该模型未定价"处理，绝不猜价。 */
export function normalizePriceTable(raw, fallback = builtinReferenceTable()) {
  const table = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fallback
  const models = {}
  const src = table.models && typeof table.models === 'object' && !Array.isArray(table.models) ? table.models : {}
  for (const [model, price] of Object.entries(src)) {
    const p = normalizePriceFields(price)
    if (!p) continue
    models[String(model)] = p
  }
  const entries = []
  for (const e of Array.isArray(table.entries) ? table.entries : []) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue
    const model = String(e.model || '').trim()
    if (!model) continue
    const prices = e.prices === null || e.prices === undefined ? null : normalizePriceFields(e.prices)
    const periods = []
    for (const p of Array.isArray(e.periods) ? e.periods : []) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue
      const pp = normalizePriceFields(p.prices)
      if (!pp) continue
      const days = normalizeDays(p.days)
      const from = parseClock(p.from)
      const to = parseClock(p.to)
      if (!days || from === null || to === null || to <= from) continue
      periods.push({
        label: String(p.label || ''),
        days, from: String(p.from), to: String(p.to), fromMin: from, toMin: to,
        tz: String(p.tz || DEFAULT_TZ),
        prices: pp,
      })
    }
    // 既没有全时段价也没有任何合法时段 → 这条明细无效（该条目未定价）。
    if (!prices && !periods.length) continue
    entries.push({
      provider: String(e.provider || '').trim(),
      model,
      effective_at: strOrNull(e.effective_at),
      expires_at: strOrNull(e.expires_at),
      prices,
      periods,
    })
  }
  const currency = String(table.currency || 'CNY')
  const unit = String(table.unit || 'micros_per_million_tokens')
  const valid = currency === 'CNY' && unit === 'micros_per_million_tokens'
  return {
    version: String(table.version || fallback.version || PRICING_VERSION_DEFAULT),
    effective_at: String(table.effective_at || fallback.effective_at || ''),
    expires_at: strOrNull(table.expires_at),
    currency,
    unit,
    source: String(table.source || 'stored'),
    source_url: String(table.source_url || ''),
    note: String(table.note || ''),
    valid,
    invalid_reason: valid ? null : 'UNSUPPORTED_PRICE_UNIT',
    models,
    entries,
  }
}

const clockFormats = new Map()
function localClock(date, tz) {
  let fmt = clockFormats.get(tz)
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    } catch {
      fmt = new Intl.DateTimeFormat('en-US', { timeZone: DEFAULT_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    }
    clockFormats.set(tz, fmt)
  }
  const map = {}
  for (const part of fmt.formatToParts(date)) map[part.type] = part.value
  const weekday = ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 })[map.weekday] || 0
  const minutes = (Number(map.hour) % 24) * 60 + Number(map.minute)
  return { weekday, minutes }
}

function matchPeriod(periods, atMs) {
  const date = new Date(atMs)
  for (const p of periods) {
    const clock = localClock(date, p.tz)
    if (!p.days.includes(clock.weekday)) continue
    if (clock.minutes >= p.fromMin && clock.minutes < p.toMin) return p
  }
  return null
}

function maxPrice(prices) {
  const out = { prompt_cache_hit: 0, prompt_cache_miss: 0, completion: 0 }
  for (const p of prices) {
    out.prompt_cache_hit = Math.max(out.prompt_cache_hit, p.prompt_cache_hit)
    out.prompt_cache_miss = Math.max(out.prompt_cache_miss, p.prompt_cache_miss)
    out.completion = Math.max(out.completion, p.completion)
  }
  return out
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return { present: false }
  const ms = Date.parse(String(value))
  if (!Number.isFinite(ms)) return { present: true, bad: true }
  return { present: true, ms }
}

/**
 * 解析一条模型价格。
 *
 * @param {{ model: string, provider?: string, priceTable?: object, at?: string|number|Date|null, highest?: boolean }} args
 *   - `at` 有值且 `highest` 为假：按该时刻的有效期与时段解析（actual cost 口径）；
 *   - `highest: true`（预占口径，需带 `at`）：先用该时刻校验有效期/生效期，
 *     再在有效条目内跨时段取**最高单价**（硬预算按最高单价预占，但过期/未生效价一律拒绝）；
 *   - `at` 缺省：在全部条目/时段中逐项取最高单价（保守；调用方未提供时刻时的兼容口径）。
 * @returns {{ok:true, price:object, period:string, version:string, source:string, effective_at?:string}
 *   | {ok:false, reason:string}}
 */
export function resolvePrice({ model, provider = '', priceTable = null, at = null, highest = false } = {}) {
  const table = normalizePriceTable(priceTable || builtinReferenceTable())
  if (!table.valid) return { ok: false, reason: 'PRICE_TABLE_INVALID', detail: table.invalid_reason }
  const wantModel = String(model || '')
  const wantProvider = String(provider || '').trim().toLowerCase()
  const atTime = parseTime(at)
  if (atTime.bad) return { ok: false, reason: 'PRICE_TIME_INVALID' }
  const atMs = atTime.present ? atTime.ms : null
  const wantMax = highest === true || atMs === null

  const entries = table.entries.filter((e) => e.model === wantModel
    && (!wantProvider || !e.provider || e.provider.toLowerCase() === wantProvider))
  const candidates = []
  let sawNotEffective = false
  let sawExpired = false
  let sawUncovered = false

  if (entries.length) {
    for (const e of entries) {
      const eff = e.effective_at ? Date.parse(e.effective_at) : Number.NEGATIVE_INFINITY
      const exp = e.expires_at ? Date.parse(e.expires_at) : Number.POSITIVE_INFINITY
      if (atMs !== null) {
        if (Number.isFinite(eff) && atMs < eff) { sawNotEffective = true; continue }
        if (atMs >= exp) { sawExpired = true; continue }
      }
      const specificity = (e.provider ? 2 : 0) + (e.effective_at ? 1 : 0)
      if (wantMax) {
        const all = [...(e.prices ? [e.prices] : []), ...e.periods.map((p) => p.prices)]
        if (!all.length) continue
        candidates.push({
          price: all.length === 1 ? all[0] : maxPrice(all), period: 'max',
          specificity, effective_at: e.effective_at || table.effective_at,
        })
        continue
      }
      if (e.periods.length) {
        const period = matchPeriod(e.periods, atMs)
        if (period) {
          candidates.push({ price: period.prices, period: period.label || 'period', specificity, effective_at: e.effective_at || table.effective_at })
          continue
        }
      }
      if (e.prices) {
        candidates.push({ price: e.prices, period: 'default', specificity, effective_at: e.effective_at || table.effective_at })
        continue
      }
      sawUncovered = true
    }
  } else {
    // 平铺 models 表（兼容旧表与只按模型定价的自定义表）；支持 `provider/model` 键。
    const flat = (wantProvider ? table.models[`${wantProvider}/${wantModel}`] : null) || table.models[wantModel] || null
    if (flat) {
      const eff = table.effective_at ? Date.parse(table.effective_at) : Number.NEGATIVE_INFINITY
      const exp = table.expires_at ? Date.parse(table.expires_at) : Number.POSITIVE_INFINITY
      if (atMs !== null) {
        if (Number.isFinite(eff) && atMs < eff) sawNotEffective = true
        else if (atMs >= exp) sawExpired = true
        else candidates.push({ price: flat, period: wantMax ? 'max' : 'default', specificity: 1, effective_at: table.effective_at })
      } else {
        candidates.push({ price: flat, period: 'max', specificity: 1, effective_at: table.effective_at })
      }
    }
  }

  if (!candidates.length) {
    const reason = sawNotEffective ? 'PRICE_NOT_EFFECTIVE'
      : sawExpired ? 'PRICE_EXPIRED'
        : sawUncovered ? 'PRICE_PERIOD_UNCOVERED'
          : 'MODEL_NOT_PRICED'
    return { ok: false, reason }
  }
  let chosen = candidates[0]
  if (wantMax && candidates.length > 1) {
    chosen = candidates.reduce((best, c) => {
      const merged = maxPrice([best.price, c.price])
      const same = merged.prompt_cache_hit === best.price.prompt_cache_hit
        && merged.prompt_cache_miss === best.price.prompt_cache_miss
        && merged.completion === best.price.completion
      return { ...best, price: merged, period: same ? best.period : 'max' }
    })
  } else if (!wantMax && candidates.length > 1) {
    candidates.sort((a, b) => (b.specificity - a.specificity)
      || ((Date.parse(b.effective_at || '') || 0) - (Date.parse(a.effective_at || '') || 0)))
    chosen = candidates[0]
  }
  return {
    ok: true, price: chosen.price, period: chosen.period,
    version: table.version, source: table.source, effective_at: chosen.effective_at,
  }
}

// ── usage 完整性校验（NS-018）──────────────────────────────────────────────

function fieldOf(raw, key) {
  const v = raw[key]
  if (v === undefined || v === null || v === '') return { present: false }
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return { present: true, bad: true }
  return { present: true, value: Math.round(n) }
}

/**
 * 校验 provider 返回的 usage 是否完整、自洽。
 *
 * 不完整的用量（缺输入/输出、total 不符、缓存拆分矛盾、reasoning 超过 completion）
 * 一律判 invalid —— 调用方必须按 unknown 记账并保留预占，不得补零后当成已知低价。
 * 输出缓存明细缺失时的保守假设（hit=0、miss=prompt）保留：那是"按不命中计费"的上界，不是漏项。
 *
 * @returns {{ok:boolean, reasons:string[], normalized?:object, partial?:object}}
 */
export function validateUsageIntegrity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reasons: ['PROVIDER_NO_USAGE'] }
  const reasons = []
  const promptF = fieldOf(raw, 'prompt_tokens')
  const completionF = fieldOf(raw, 'completion_tokens')
  if (!promptF.present) reasons.push('USAGE_INCOMPLETE')
  else if (promptF.bad) reasons.push('USAGE_INVALID_VALUE')
  if (!completionF.present) reasons.push('USAGE_INCOMPLETE')
  else if (completionF.bad) reasons.push('USAGE_INVALID_VALUE')
  const hitF = fieldOf(raw, 'prompt_cache_hit_tokens')
  const missF = fieldOf(raw, 'prompt_cache_miss_tokens')
  const totalF = fieldOf(raw, 'total_tokens')
  const reasoningRaw = raw?.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens
  const reasoningF = fieldOf({ reasoning_tokens: reasoningRaw }, 'reasoning_tokens')
  for (const f of [hitF, missF, totalF, reasoningF]) if (f.present && f.bad) reasons.push('USAGE_INVALID_VALUE')

  const partial = {
    prompt_tokens: promptF.present && !promptF.bad ? promptF.value : 0,
    completion_tokens: completionF.present && !completionF.bad ? completionF.value : 0,
    reasoning_tokens: reasoningF.present && !reasoningF.bad ? reasoningF.value : 0,
    prompt_cache_hit_tokens: hitF.present && !hitF.bad ? hitF.value : 0,
    prompt_cache_miss_tokens: missF.present && !missF.bad ? missF.value : 0,
    total_tokens: totalF.present && !totalF.bad ? totalF.value : 0,
  }

  const prompt = promptF.present && !promptF.bad ? promptF.value : null
  const completion = completionF.present && !completionF.bad ? completionF.value : null
  if (prompt !== null && completion !== null) {
    if (totalF.present && !totalF.bad && totalF.value !== prompt + completion) reasons.push('USAGE_TOTAL_MISMATCH')
    if (hitF.present && !hitF.bad && missF.present && !missF.bad) {
      if (hitF.value + missF.value !== prompt) reasons.push('USAGE_CACHE_SPLIT_MISMATCH')
    } else if (hitF.present && !hitF.bad) {
      if (hitF.value > prompt) reasons.push('USAGE_CACHE_SPLIT_MISMATCH')
    } else if (missF.present && !missF.bad) {
      if (missF.value > prompt) reasons.push('USAGE_CACHE_SPLIT_MISMATCH')
    }
    if (reasoningF.present && !reasoningF.bad && reasoningF.value > completion) reasons.push('USAGE_REASONING_EXCEEDS_COMPLETION')
  }
  // 去重但保留顺序（reason[0] 作为 usage_unknown_reason）。
  const uniq = [...new Set(reasons)]
  if (uniq.length) return { ok: false, reasons: uniq, partial }

  const hit = hitF.present && !hitF.bad ? hitF.value : null
  const missRaw = missF.present && !missF.bad ? missF.value : null
  const hitTokens = hit !== null ? hit : (missRaw !== null ? Math.max(0, prompt - missRaw) : 0)
  const missTokens = missRaw !== null ? missRaw : Math.max(0, prompt - hitTokens)
  return {
    ok: true,
    reasons: [],
    normalized: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      // reasoning 是 completion 的子集（DeepSeek 官方口径）。单列出来只用于展示，
      // 不能在计费时再加一遍，否则同一批 token 会被收两次钱。
      reasoning_tokens: reasoningF.present && !reasoningF.bad ? reasoningF.value : 0,
      prompt_cache_hit_tokens: hitTokens,
      prompt_cache_miss_tokens: missTokens,
      total_tokens: totalF.present && !totalF.bad ? totalF.value : prompt + completion,
    },
  }
}

/**
 * usage 归一化：把 provider 的原样 usage 变成账本字段。
 * 不完整/矛盾的 usage → usage_available=false + usage_unknown_reason（绝不补零后标成已知）。
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      usage_available: false,
      usage_unknown_reason: 'PROVIDER_NO_USAGE',
      usage_valid: false,
      usage_reasons: ['PROVIDER_NO_USAGE'],
      prompt_tokens: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 0,
      total_tokens: 0,
    }
  }
  const check = validateUsageIntegrity(raw)
  if (!check.ok) {
    const p = check.partial || {}
    return {
      usage_available: false,
      usage_unknown_reason: check.reasons[0] || 'USAGE_INCOMPLETE',
      usage_valid: false,
      usage_reasons: check.reasons,
      prompt_tokens: p.prompt_tokens || 0,
      completion_tokens: p.completion_tokens || 0,
      reasoning_tokens: p.reasoning_tokens || 0,
      prompt_cache_hit_tokens: p.prompt_cache_hit_tokens || 0,
      prompt_cache_miss_tokens: p.prompt_cache_miss_tokens || 0,
      total_tokens: p.total_tokens || 0,
    }
  }
  return {
    usage_available: true,
    usage_unknown_reason: null,
    usage_valid: true,
    usage_reasons: [],
    ...check.normalized,
  }
}

function bigintOf(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0n
  return BigInt(Math.round(n))
}

/**
 * 内部成本（微元）。整数运算，返回 BigInt。
 * `opts.at` / `opts.provider` 用于解析有效期与时段；`opts.at` 缺省按最高单价（保守）。
 * 返回同时带 `cost_raw_units`（微元 × 1e6 的原始单位）以保留计费精度、避免逐笔四舍五入累积误差。
 */
export function computeCostMicros(model, usage, priceTable, opts = {}) {
  const table = normalizePriceTable(priceTable || builtinReferenceTable())
  if (!table.valid) {
    return { status: 'unknown', cost_micros: null, reason: 'PRICE_TABLE_INVALID' }
  }
  if (!usage || usage.usage_available !== true) {
    const raw = usage && usage.usage_unknown_reason ? String(usage.usage_unknown_reason) : ''
    // 旧口径：provider 根本没回 usage → USAGE_UNAVAILABLE（既有契约依赖）；其它不完整/矛盾原因原样透出（NS-018）。
    const reason = !raw || raw === 'PROVIDER_NO_USAGE' ? 'USAGE_UNAVAILABLE' : raw
    return { status: 'unknown', cost_micros: null, reason }
  }
  const integrity = validateUsageIntegrity(usage)
  if (!integrity.ok) {
    return { status: 'unknown', cost_micros: null, reason: integrity.reasons[0] || 'USAGE_INVALID', usage_reasons: integrity.reasons }
  }
  const resolved = resolvePrice({ model, provider: opts.provider, priceTable: table, at: opts.at ?? null })
  if (!resolved.ok) {
    return { status: 'unknown', cost_micros: null, reason: resolved.reason }
  }
  const u = integrity.normalized
  const hit = BigInt(u.prompt_cache_hit_tokens)
  const miss = BigInt(u.prompt_cache_miss_tokens)
  const out = BigInt(u.completion_tokens)
  const raw = hit * bigintOf(resolved.price.prompt_cache_hit)
    + miss * bigintOf(resolved.price.prompt_cache_miss)
    + out * bigintOf(resolved.price.completion)
  // 四舍五入到 1 微元（+半个单位后整除）；原始精度保留在 cost_raw_units。
  const rounded = (raw + BigInt(PRICE_UNIT_TOKENS / 2)) / BigInt(PRICE_UNIT_TOKENS)
  return {
    status: 'known',
    cost_micros: rounded.toString(),
    cost_raw_units: raw.toString(),
    cost_unit_scale: PRICE_UNIT_TOKENS,
    reason: null,
    price_period: resolved.period,
    price_version: resolved.version,
  }
}

/**
 * 估算：**只用于预算预估**，永远不能写进 actual_cost。
 * 口径：中文 1 字 ≈ 1.6 token（启发式），英文按 0.3 token/字符。
 */
export function estimateTokensFromChars(chars) {
  const n = Math.max(0, Math.round(Number(chars) || 0))
  return Math.ceil(n * 1.6)
}

/**
 * 请求输入的 token 上界口径：与估算同源的保守字符→token 换算（中文 1 字 ≈ 1.6 token，
 * 英文 0.3 token/字符；取整向上）。硬预算的"请求上界"由**本次请求**自身决定：
 * 输入按提示词字符上界换算、输出按本次请求的 max_tokens 上界，而不是拿最近一次实测 usage 外推。
 */
export function inputTokensUpperBound(chars) {
  const n = Math.max(0, Math.ceil(Number(chars) || 0))
  return estimateTokensFromChars(n)
}

/**
 * 单次调用的硬预算预占（分解版）：
 *   - 价格：按最高单价解析（忽略 `at`，跨时段/有效期取最大）；
 *   - 输入：可证明的 token 上界 × max(hit, miss) 单价；
 *   - 输出：请求的 max_tokens 上界 × completion 单价；
 *   - 结果向上取整到 1 微元（多占不少占）。
 * 未定价 / 已过期 / 时段未覆盖 → `{ok:false, reason}`，调用方必须零出站。
 */
export function estimateReserve({ model, priceTable = null, chars = 0, maxTokens = 0, provider = '', at = null } = {}) {
  const table = normalizePriceTable(priceTable || builtinReferenceTable())
  if (!table.valid) return { ok: false, reason: 'PRICE_TABLE_INVALID' }
  // 预占先按**当前时刻**校验有效期（过期/未生效价失效 → 零出站），再在有效条目内跨时段取最高单价。
  const resolved = resolvePrice({ model, provider, priceTable: table, at: at === null || at === undefined ? new Date().toISOString() : at, highest: true })
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  const inputTokens = inputTokensUpperBound(chars)
  const requestedOut = Math.floor(Number(maxTokens) || 0)
  if (requestedOut < 0) return { ok: false, reason: 'INVALID_MAX_TOKENS' }
  const completionTokens = Math.max(requestedOut, 200)
  const inputPrice = Math.max(resolved.price.prompt_cache_hit, resolved.price.prompt_cache_miss)
  const raw = BigInt(inputTokens) * BigInt(inputPrice)
    + BigInt(completionTokens) * BigInt(resolved.price.completion)
  const micros = (raw + BigInt(PRICE_UNIT_TOKENS - 1)) / BigInt(PRICE_UNIT_TOKENS)
  return {
    ok: true,
    reserve_micros: micros.toString(),
    raw_units: raw.toString(),
    input_tokens_upper_bound: inputTokens,
    completion_tokens_upper_bound: completionTokens,
    price_period: resolved.period,
    price_version: resolved.version,
    price_source: resolved.source,
  }
}

/**
 * 单次调用的候选价格（预算预占用）：最高单价 × 请求上界。
 * 返回微元字符串；模型未定价 / 价格失效时返回 null（调用方据此暂停：无法证明在预算内）。
 */
export function estimateNextCallMicros({ model, priceTable = null, chars = 0, maxTokens = 0, provider = '' }) {
  const r = estimateReserve({ model, priceTable, chars, maxTokens, provider })
  return r.ok ? r.reserve_micros : null
}

export function formatCny(micros) {
  if (micros === null || micros === undefined || micros === '') return null
  const n = Number(micros)
  if (!Number.isFinite(n)) return null
  const yuan = n / MICROS_PER_CNY
  // 最多 6 位小数（1 微元），去掉无意义的尾零；只是格式化。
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

/** UTF-8 字节上界（用于诊断；inputTokensUpperBound 已内联同一口径 3×chars）。 */
export function utf8BytesOf(text) {
  return Buffer.byteLength(String(text || ''), 'utf8')
}
