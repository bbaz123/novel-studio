#!/usr/bin/env node
/**
 * 一键成书 · 向导规划（纯函数：校验、归一化、预算估算、run-scoped 授权）。
 *
 * 为什么把"计划"与"执行"分开：向导阶段**不能**产生付费调用，也不能写作品正文；
 * 它只产出两样东西——一份可复核的 plan 和一个可验证的 consent（含 hash）。
 * 执行器只认数据库里那条 run 的 plan/consent，不认浏览器再传的布尔值。
 *
 * 纯函数模块（不读环境、不碰数据库、不发请求），便于离线断言。
 */
import { createHash } from 'node:crypto'
import { computeCostMicros, estimateTokensFromChars, formatCny, PRICING_VERSION_DEFAULT } from './pricing.mjs'
// 整书审读的 60000 字符上限单一真源在 book-audit.mjs（纯模块、只依赖 node:crypto，无环依赖）；
// 向导在预估阶段用同一常量提示长书会被 TOO_LARGE 跳过，避免两处数字漂移。
import { BOOK_AUDIT_MAX_CHARS } from './book-audit.mjs'

export const WIZARD_VERSION = 'ocb-wizard-v1'
export const CONSENT_VERSION = 'ocb-consent-v1'

export const NEW_STEPS = Object.freeze(['name', 'basis', 'world', 'cast', 'plot', 'style', 'automation', 'confirm'])
export const EXISTING_STEPS = Object.freeze(['work', 'preflight', 'style', 'automation', 'confirm'])

export const STEP_META = Object.freeze({
  name: { title: '作品名称', hint: '先给作品起名；名称为空时不会创建作品、不会调用 AI' },
  basis: { title: '基础设定', hint: '世界时代、尺度、章节规模与叙事视角' },
  world: { title: '世界观与设定', hint: '世界规则 / 地点 / 阵营 / 术语；AI 候选必须确认后才入正典' },
  cast: { title: '角色与关系', hint: '主要角色、别名、阵营与知识边界' },
  plot: { title: '剧情线与大纲', hint: '主线/支线、卷结构、每章目标与必含情节点' },
  style: { title: '文风与编辑规则', hint: '复用作品现有的正向文风、红线与作者意图' },
  automation: { title: '自动托管策略', hint: '明确本次运行的授权范围与上限' },
  confirm: { title: '预计费用与最终确认', hint: '只有最终确认后才允许进入付费生成' },
  work: { title: '选择作品', hint: '从正式作品库选择目标作品' },
  preflight: { title: '完整性检测', hint: '先确定性体检，再补齐缺失项' },
})

export function stepsForMode(mode) {
  return mode === 'existing' ? EXISTING_STEPS.slice() : NEW_STEPS.slice()
}

export function normalizeMode(mode) {
  return mode === 'existing' ? 'existing' : 'new'
}

/** 稳定序列化：键排序后输出，保证同一份授权内容永远同一 hash。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

// ── 归一化 ────────────────────────────────────────────────────────────────

function str(v, max = 4000) {
  return String(v === undefined || v === null ? '' : v).replace(/\u0000/g, '').slice(0, max)
}

function bool(v, fallback = false) {
  return v === undefined || v === null ? fallback : v === true || v === 'true' || v === 1 || v === '1'
}

function int(v, fallback, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function array(v, maxItems) {
  return Array.isArray(v) ? v.slice(0, maxItems) : []
}

export function normalizeWizardData(input = {}) {
  const d = input && typeof input === 'object' ? input : {}
  const name = d.name && typeof d.name === 'object' ? d.name : {}
  const basis = d.basis && typeof d.basis === 'object' ? d.basis : {}
  const style = d.style && typeof d.style === 'object' ? d.style : {}
  const plot = d.plot && typeof d.plot === 'object' ? d.plot : {}
  const automation = d.automation && typeof d.automation === 'object' ? d.automation : {}

  return {
    version: WIZARD_VERSION,
    // 元字段必须在归一化后保留：`channel/config_id` 决定执行通道，
    // `accepted_warning_ids` 决定作者接受了哪些风险，`terms` 是候选暂存。
    channel: ['auto', 'direct', 'harness'].includes(d.channel) ? d.channel : 'auto',
    config_id: Number(d.config_id) > 0 ? Number(d.config_id) : null,
    accepted_warning_ids: Array.isArray(d.accepted_warning_ids) ? d.accepted_warning_ids.map((x) => String(x)).slice(0, 200) : [],
    name: {
      title: str(name.title, 120).trim(),
      subtitle: str(name.subtitle, 120).trim(),
      genre: str(name.genre, 80).trim(),
      language: str(name.language, 40).trim() || 'zh-CN',
      audience: str(name.audience, 120).trim(),
      premise: str(name.premise, 1200).trim(),
      goal: str(name.goal, 2000).trim(),
    },
    basis: {
      era: str(basis.era, 400).trim(),
      geography: str(basis.geography, 800).trim(),
      society: str(basis.society, 800).trim(),
      rules: str(basis.rules, 1200).trim(),
      taboos: str(basis.taboos, 1200).trim(),
      pov: str(basis.pov, 80).trim(),
      person: str(basis.person, 40).trim(),
      scale: str(basis.scale, 120).trim(),
      total_chapters: int(basis.total_chapters, 12, 1, 500),
      volumes: int(basis.volumes, 1, 1, 50),
      words_min: int(basis.words_min, 1800, 300, 20000),
      words_max: int(basis.words_max, 2600, 300, 20000),
      allow_variance: bool(basis.allow_variance, true),
    },
    world: array(d.world, 200).map((w) => ({
      title: str(w?.title, 120).trim(),
      content: str(w?.content, 4000).trim(),
      keywords: str(w?.keywords, 300).trim(),
      priority: int(w?.priority, 50, 0, 100),
      source: str(w?.source, 40).trim() || 'author',
    })).filter((w) => w.title || w.content),
    cast: array(d.cast, 200).map((c) => ({
      name: str(c?.name, 120).trim(),
      aliases: str(c?.aliases, 200).trim(),
      identity: str(c?.identity, 300).trim(),
      personality: str(c?.personality, 800).trim(),
      goal: str(c?.goal, 800).trim(),
      background: str(c?.background, 1200).trim(),
      status: str(c?.status, 400).trim(),
      faction: str(c?.faction, 200).trim(),
      knowledge: str(c?.knowledge, 1200).trim(),
      must_not_know: str(c?.must_not_know, 1200).trim(),
      relations: str(c?.relations, 800).trim(),
      source: str(c?.source, 40).trim() || 'author',
    })).filter((c) => c.name),
    terms: array(d.terms, 200).map((t) => ({
      title: str(t?.title || t?.name, 120).trim(),
      content: str(t?.content || t?.description, 4000).trim(),
      keywords: str(t?.keywords || t?.tags, 300).trim(),
      source: str(t?.source, 40).trim() || 'author',
    })).filter((t) => t.title),
    plot: {
      lines: array(plot.lines, 100).map((l) => ({
        title: str(l?.title, 120).trim(),
        kind: l?.kind === 'sub' ? 'sub' : 'main',
        goal: str(l?.goal, 1000).trim(),
        start: str(l?.start, 1000).trim(),
        midpoint: str(l?.midpoint, 1000).trim(),
        end: str(l?.end, 1000).trim(),
        conflict: str(l?.conflict, 1000).trim(),
        foreshadow: str(l?.foreshadow, 1000).trim(),
        payoff_chapter: str(l?.payoff_chapter, 80).trim(),
        source: str(l?.source, 40).trim() || 'author',
      })).filter((l) => l.title),
      volumes: array(plot.volumes, 60).map((v) => ({
        title: str(v?.title, 120).trim(),
        summary: str(v?.summary, 2000).trim(),
        from: int(v?.from, 1, 1, 500),
        to: int(v?.to, 1, 1, 500),
      })).filter((v) => v.title),
      chapters: array(plot.chapters, 500).map((c, i) => ({
        index: int(c?.index, i + 1, 1, 500),
        title: str(c?.title, 120).trim(),
        goal: str(c?.goal, 1200).trim(),
        must_include: str(c?.must_include, 2000).trim(),
        hook: str(c?.hook, 400).trim(),
        target_words: int(c?.target_words, 0, 0, 20000),
        source: str(c?.source, 40).trim() || 'author',
        // 章 → 剧情线的归属（`allocateChapterPlan` 按位置分配后写回）。只有**确实带了**才进形状：
        // 旧 plan / 旧向导数据没有这两个键，字段集合保持逐字节不变。
        ...(Number(c?.plotline_id) > 0 ? { plotline_id: Math.floor(Number(c.plotline_id)) } : {}),
        ...(str(c?.plotline_title, 120).trim() ? { plotline_title: str(c?.plotline_title, 120).trim() } : {}),
      })).filter((c) => c.title || c.goal),
    },
    style: {
      narrative_style: str(style.narrative_style, 1000).trim(),
      syntax: str(style.syntax, 600).trim(),
      dialogue_ratio: str(style.dialogue_ratio, 40).trim(),
      pace: str(style.pace, 80).trim(),
      banned_ai_phrases: str(style.banned_ai_phrases, 2000).trim(),
      banned_words: str(style.banned_words, 1000).trim(),
      keep_features: str(style.keep_features, 1000).trim(),
      style_positive: str(style.style_positive, 4000).trim(),
      // 作品特有的惯性词：只在本作品的提示词/判据里出现，不进共享默认词表（P2-07）。
      tic_words: str(style.tic_words, 500).trim(),
      samples: str(style.samples, 8000).trim(),
      auto_review: bool(style.auto_review, false),
      auto_repair: bool(style.auto_repair, true),
      allow_partial_rewrite: bool(style.allow_partial_rewrite, true),
      author_intent: str(style.author_intent, 2000).trim(),
    },
    automation: normalizeAutomation(automation),
  }
}

/**
 * 单次运行的费用上限（元）。三层优先级（高 → 低）：
 *   1. `setBudgetCapCny()` 的注入值 —— 服务端从 app_settings 取「AI 设置页」里保存的值；
 *   2. 环境变量 NOVELSTUDIO_OCB_BUDGET_CAP_CNY（长跑/压测的旧通道，保留兼容）；
 *   3. 默认 2 元（防手滑）。
 *
 * 为什么必须有注入层：此前只能靠环境变量，而环境变量**只在进程启动时生效**——作者在设置页
 * 改了上限要重启服务，且服务没重启时环境变量也改不了。于是"改了没生效"成了必然。
 *
 * 两层规则（方案 §P1）：
 *   - 默认上限 2 元；可放大到硬上限 HARD_CAP_CNY（100 元）；
 *   - 硬上限是代码常量，不随配置变化；任何来源的值都夹到 [0.01, HARD_CAP_CNY]。
 * 非法值一律不作为上限（回落下一层），避免配置写错时把保护变成无上限或 0。
 */
export const HARD_CAP_CNY = 100
export const DEFAULT_BUDGET_CAP_CNY = 2

/** 金额统一保留两位小数（微元换算不出现 0.1+0.2 这类尾差）。 */
function money2(n) {
  return Math.round(Number(n) * 100) / 100
}

/** 把任意候选上限夹进 [0.01, HARD_CAP_CNY]；非数字返回 null（=不是合法上限）。 */
export function clampBudgetCapCny(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.min(HARD_CAP_CNY, Math.max(0.01, money2(n)))
}

// 设置页注入值。null = 没有注入（回落到环境变量/默认值）。
let injectedCapCny = null

/**
 * 注入生效上限（server.js 在启动时与设置保存后调用）。
 * null / 空串 / 非法值 = **清除注入**（回落环境变量或默认 2 元），返回 null。
 */
export function setBudgetCapCny(value) {
  if (value === null || value === undefined || value === '') {
    injectedCapCny = null
    return null
  }
  const clamped = clampBudgetCapCny(value)
  injectedCapCny = clamped
  return clamped
}

/** 当前生效的单次上限（元）——三层优先级的唯一出口，界面与校验都读它。 */
export function budgetCapCny() {
  if (injectedCapCny !== null) return injectedCapCny
  const capFromEnv = clampBudgetCapCny(process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY)
  return capFromEnv === null ? DEFAULT_BUDGET_CAP_CNY : capFromEnv
}

/**
 * 上限来源：'setting' | 'env' | 'default'。
 * 界面必须显示来源——"这个上限是哪来的"决定了作者下一步该去哪改。
 */
export function budgetCapSource() {
  if (injectedCapCny !== null) return 'setting'
  return clampBudgetCapCny(process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY) === null ? 'default' : 'env'
}

/** 上限来源的人话（界面/警告文案共用，避免两处各写一份说法）。 */
export const BUDGET_CAP_SOURCE_LABEL = Object.freeze({
  setting: 'AI 设置页',
  env: '环境变量 NOVELSTUDIO_OCB_BUDGET_CAP_CNY',
  default: '默认值',
})

/** 上限的完整口径（上限值/来源/硬上限/默认值），供 wizardView 与设置页接口共用。 */
export function budgetCapInfo() {
  return {
    budget_cap_cny: budgetCapCny(),
    budget_cap_source: budgetCapSource(),
    hard_cap_cny: HARD_CAP_CNY,
    default_cap_cny: DEFAULT_BUDGET_CAP_CNY,
  }
}

export function normalizeAutomation(input = {}) {
  const a = input && typeof input === 'object' ? input : {}
  const words = int(a.words_hint, 2000, 300, 20000)
  const out = {
    generate_empty_chapters: bool(a.generate_empty_chapters, true),
    skip_existing_content: bool(a.skip_existing_content, true),
    overwrite_existing_content: bool(a.overwrite_existing_content, false),
    chapter_range: (() => {
      const r = a.chapter_range
      if (!r || typeof r !== 'object') return null
      const from = int(r.from, 1, 1, 500)
      const to = int(r.to, from, 1, 500)
      return { from: Math.min(from, to), to: Math.max(from, to) }
    })(),
    auto_propose_events: bool(a.auto_propose_events, true),
    auto_propose_memory: bool(a.auto_propose_memory, true),
    auto_commit_events: bool(a.auto_commit_events, false),
    auto_commit_memory: bool(a.auto_commit_memory, false),
    auto_repair: bool(a.auto_repair, true),
    // 默认 1 轮常规修复；仍有正确性问题时引擎最多再授予 1 次例外修复（见 engine 预算用尽分支）。
    max_repairs_per_chapter: int(a.max_repairs_per_chapter, 1, 0, 5),
    review_enabled: bool(a.review_enabled, false),
    pause_near_budget: bool(a.pause_near_budget, true),
    enter_export_ready: bool(a.enter_export_ready, true),
    // 归一化只夹到**硬上限**（100）：当前生效上限（默认 2 / 设置页 / 环境变量）是"政策"，
    // 它只在 validateStep('automation') 里生效——因为超上限要能被明确拒绝或要求金额级确认，
    // 而不是在归一化里被静默改成上限值（那正是 2026-12-13「填 10 存 2 且无提示」的成因）。
    budget_cny: Math.min(HARD_CAP_CNY, Math.max(0.01, money2(Number(a.budget_cny) || 2))),
    api_call_limit: int(a.api_call_limit, 120, 1, 10000),
    words_hint: words,
    // 未定价模型的显式接受位：必须进授权对象，否则执行器无法证明"作者已知费用未知"。
    accept_unpriced: bool(a.accept_unpriced, false),
    notes: str(a.notes, 1000).trim(),
  }
  // 金额级确认只在"把上限放大到当前安全线以上"时存在。没有就**不新增键**：
  // 旧向导 / 旧 plan / 旧 consent 的形状必须逐字节不变（否则所有既有断言与已存数据都会漂移）。
  const ackCny = money2(Number(a.budget_ack_cny))
  if (Number.isFinite(ackCny) && ackCny > 0) {
    out.budget_ack_cny = ackCny
    // at 由**保存步骤时**的服务端时钟生成（见 service.mjs saveWizardStep）；
    // 这里只透传，绝不 Date.now()——否则 estimate→confirm 的 consent hash 会漂移。
    out.budget_ack_at = str(a.budget_ack_at, 40).trim() || null
  }
  // 整书一致性审读（可选，默认关闭）：**只有开启时才写键**。关闭/缺省时不新增
  // `book_audit_enabled`，旧 automation 形状、consent flags 与 hash 才能逐字节不变。
  if (bool(a.book_audit_enabled, false)) out.book_audit_enabled = true
  return out
}

// ── 步骤校验 ──────────────────────────────────────────────────────────────

/**
 * 校验单个步骤。返回 `{ok, errors, data}`：errors 是逐字段人话，
 * data 是该步归一化后的补丁（服务端用它合并，而不是整份覆盖）。
 */
export function validateStep(step, rawData, ctx = {}) {
  const errors = []
  const field = (name, message) => errors.push({ field: name, message })
  const raw = rawData && typeof rawData === 'object' ? rawData : {}

  if (step === 'name') {
    const title = str(raw.title ?? raw.data?.title, 120).trim()
    if (!title) field('title', '作品名称必填：名称为空时不会创建作品、也不会调用 AI')
    if (str(raw.genre, 80).length > 80) field('genre', '题材最多 80 字')
    if (errors.length) return { ok: false, errors, data: null }
    return { ok: true, errors, data: { name: { title, subtitle: str(raw.subtitle, 120), genre: str(raw.genre, 80), language: str(raw.language, 40) || 'zh-CN', audience: str(raw.audience, 120), premise: str(raw.premise, 1200), goal: str(raw.goal, 2000) } } }
  }

  if (step === 'basis') {
    const total = Number(raw.total_chapters)
    if (raw.total_chapters !== undefined && (!Number.isInteger(total) || total < 1 || total > 500)) {
      field('total_chapters', '总章节数必须是 1–500 的整数')
    }
    const wordsMin = Number(raw.words_min ?? 1800)
    const wordsMax = Number(raw.words_max ?? 2600)
    if (!Number.isFinite(wordsMin) || wordsMin < 300) field('words_min', '每章最少字数不得低于 300')
    if (!Number.isFinite(wordsMax) || wordsMax > 20000) field('words_max', '每章最多字数不得高于 20000')
    if (Number.isFinite(wordsMin) && Number.isFinite(wordsMax) && wordsMin > wordsMax) field('words_max', '每章最多字数不能小于最少字数')
    if (errors.length) return { ok: false, errors, data: null }
    return {
      ok: true, errors,
      data: {
        basis: {
          era: str(raw.era, 400), geography: str(raw.geography, 800), society: str(raw.society, 800),
          rules: str(raw.rules, 1200), taboos: str(raw.taboos, 1200), pov: str(raw.pov, 80),
          person: str(raw.person, 40), scale: str(raw.scale, 120),
          total_chapters: int(raw.total_chapters, 12, 1, 500),
          volumes: int(raw.volumes, 1, 1, 50),
          words_min: int(wordsMin, 1800, 300, 20000), words_max: int(wordsMax, 2600, 300, 20000),
          allow_variance: bool(raw.allow_variance, true),
        },
      },
    }
  }

  if (step === 'world') {
    const entries = array(raw.entries, 200)
    const clean = []
    entries.forEach((e, i) => {
      const title = str(e?.title, 120).trim()
      if (!title) { field(`entries[${i}].title`, '第 ' + (i + 1) + ' 条设定缺少标题'); return }
      clean.push({ title, content: str(e?.content, 4000), keywords: str(e?.keywords, 300), priority: int(e?.priority, 50, 0, 100), source: str(e?.source, 40) || 'author' })
    })
    if (errors.length) return { ok: false, errors, data: null }
    return { ok: true, errors, data: { world: clean } }
  }

  if (step === 'cast') {
    const entries = array(raw.entries, 200)
    const clean = []
    entries.forEach((c, i) => {
      const name = str(c?.name, 120).trim()
      if (!name) { field(`entries[${i}].name`, '第 ' + (i + 1) + ' 个角色缺少姓名'); return }
      clean.push({
        name, aliases: str(c?.aliases, 200), identity: str(c?.identity, 300),
        personality: str(c?.personality, 800), goal: str(c?.goal, 800),
        background: str(c?.background, 1200), status: str(c?.status, 400),
        faction: str(c?.faction, 200), knowledge: str(c?.knowledge, 1200),
        must_not_know: str(c?.must_not_know, 1200), relations: str(c?.relations, 800),
        source: str(c?.source, 40) || 'author',
      })
    })
    if (errors.length) return { ok: false, errors, data: null }
    return { ok: true, errors, data: { cast: clean } }
  }

  if (step === 'plot') {
    const chapterCount = int(ctx.chapterCount, 0, 0, 500)
    const warnings = []
    const lines = array(raw.lines, 100).map((l) => ({
      title: str(l?.title, 120).trim(), kind: l?.kind === 'sub' ? 'sub' : 'main',
      goal: str(l?.goal, 1000), start: str(l?.start, 1000), midpoint: str(l?.midpoint, 1000),
      end: str(l?.end, 1000), conflict: str(l?.conflict, 1000), foreshadow: str(l?.foreshadow, 1000),
      payoff_chapter: str(l?.payoff_chapter, 80), source: str(l?.source, 40) || 'author',
    })).filter((l) => l.title)
    // 章节计划可以由服务端生成（POST /wizard/:id/plan-chapters）：前端只读展示时**不提交这个键**。
    // 合并是浅合并（mergeStepData 里 `{...data.plot, ...patch}`），返回 `chapters: []` 会把刚生成的
    // 几百条计划一次清空；所以"没提供"必须表现为"没有这个键"，而不是"空数组"。
    const providedChapters = Array.isArray(raw.chapters)
    const chapters = providedChapters
      ? array(raw.chapters, 500).map((c, i) => ({
        index: int(c?.index, i + 1, 1, 500), title: str(c?.title, 120).trim(), goal: str(c?.goal, 1200),
        must_include: str(c?.must_include, 2000), hook: str(c?.hook, 400),
        target_words: int(c?.target_words, 0, 0, 20000), source: str(c?.source, 40) || 'author',
        ...(Number(c?.plotline_id) > 0 ? { plotline_id: Math.floor(Number(c.plotline_id)) } : {}),
        ...(str(c?.plotline_title, 120).trim() ? { plotline_title: str(c?.plotline_title, 120).trim() } : {}),
      })).filter((c) => c.title || c.goal)
      : null
    if (providedChapters && chapters.length > 0 && chapterCount > 0 && chapters.length > chapterCount) {
      field('chapters', `章节计划 ${chapters.length} 条，超过总章节数 ${chapterCount}`)
    }
    // 每章都应有非空 goal：不强制拦截（作者可能稍后补，或显式接受占位章节浓缩），但在保存这一步
    // 就把缺口如实告警，避免直到确认时才撞 409 或被当成有目标的章节跑（P0-2 计划层约束的校验面）。
    // 不写回任何补全值，旧 plan 的字段集合逐字节不变（见 mergeChapterPlan/buildRunPlan）。
    if (providedChapters && chapterCount > 0 && chapters.length > 0) {
      const goalByIndex = new Map(chapters.map((c) => [Number(c.index), String(c.goal || '').trim()]))
      const missing = []
      for (let n = 1; n <= chapterCount; n += 1) {
        if (!goalByIndex.get(n)) missing.push(n)
      }
      if (missing.length) {
        warnings.push({
          field: 'chapters',
          code: 'CHAPTER_GOAL_MISSING',
          missing_count: missing.length,
          sample: missing.slice(0, 10),
          message: `${missing.length} 章没有「本章目标」（${missing.length > 10 ? `第 ${missing.slice(0, 10).join('、')} 等` : `第 ${missing.join('、')} 章`}）：确认前请补齐；否则须显式接受按占位章节浓缩，系统不会静默假设本章目标。`,
        })
      }
    }
    const volumes = array(raw.volumes, 60).map((v) => ({
      title: str(v?.title, 120).trim(), summary: str(v?.summary, 2000),
      from: int(v?.from, 1, 1, 500), to: int(v?.to, 1, 1, 500),
    })).filter((v) => v.title)
    if (errors.length) return { ok: false, errors, warnings, data: null }
    return { ok: true, errors, warnings, data: { plot: { lines, ...(providedChapters ? { chapters } : {}), volumes } } }
  }

  if (step === 'style') {
    const autoReview = bool(raw.auto_review, false)
    const autoRepair = bool(raw.auto_repair, true)
    if (autoReview && autoRepair) {
      // 允许：审稿 + 修复是最完整的质量闭环；只是提醒成本会更高（不拦）。
    }
    return {
      ok: true, errors,
      data: {
        style: {
          narrative_style: str(raw.narrative_style, 1000), syntax: str(raw.syntax, 600),
          dialogue_ratio: str(raw.dialogue_ratio, 40), pace: str(raw.pace, 80),
          banned_ai_phrases: str(raw.banned_ai_phrases, 2000), banned_words: str(raw.banned_words, 1000),
          keep_features: str(raw.keep_features, 1000), style_positive: str(raw.style_positive, 4000),
          // 作品特有的惯性动作/比喻词（逗号/顿号分隔）。共享提示词里不再写死任何作品的人名：
          // 执行器是通用的，写死的人名会污染其他作品的生成（P2-07）。
          tic_words: str(raw.tic_words, 500),
          samples: str(raw.samples, 8000), auto_review: autoReview, auto_repair: autoRepair,
          allow_partial_rewrite: bool(raw.allow_partial_rewrite, true),
          author_intent: str(raw.author_intent, 2000),
        },
      },
    }
  }

  if (step === 'automation') {
    const a = normalizeAutomation(raw)
    // 当前生效上限是"政策"（设置页 → 环境变量 → 默认 2），归一化只负责硬上限，
    // 所以超出当前上限的值必须在这一步被拦下：要么要求金额级确认，要么直接拒绝。
    // 2026-12-13 实测：作者填 10 元、被静默存成 2 元，界面上看不到任何变化，只会以为"改了没生效"。
    const cap = budgetCapCny()
    const capSource = budgetCapSource()
    const capSourceLabel = BUDGET_CAP_SOURCE_LABEL[capSource] || capSource
    const requested = Number(raw.budget_cny)
    const warnings = []
    if (raw.overwrite_existing_content === true && raw.skip_existing_content === true) {
      field('overwrite_existing_content', '「跳过已有正文」与「允许覆盖已有正文」不能同时打开')
    }
    if (errors.length) return { ok: false, errors, warnings, data: null }

    // 1) 超过硬上限：明确拒绝。不截断——"按 100 保存"会让作者以为 500 生效了。
    if (Number.isFinite(requested) && requested > HARD_CAP_CNY) {
      return {
        ok: false, code: 'BUDGET_HARD_CAP', warnings: [],
        errors: [{
          field: 'budget_cny',
          message: `单次费用上限最多 ${HARD_CAP_CNY} 元（这是程序里的硬上限，不随设置变化）：填的是 ${requested} 元`,
          requested, hard_cap_cny: HARD_CAP_CNY,
        }],
        detail: { requested, hard_cap_cny: HARD_CAP_CNY },
        data: null,
      }
    }

    // 2) 超过当前生效上限（安全线 C）但不超过硬上限 H：必须带**金额级确认**。
    //    为什么要求金额相等：确认的是"这一次把上限放大到 X 元"，不是"允许随便多大"——
    //    否则作者确认了 10 元、下次把数字改成 50 元可以沿用旧确认。
    const patch = { ...a }
    // 取消勾选「整书一致性审读」时必须让 patch 明确带 `book_audit_enabled: false`：
    // normalizeAutomation 在关闭时不写该键（旧形状不变），而 mergeStepData 是浅合并——
    // 不带键就清不掉已存的 true（取消勾选关不掉审读）。只在请求**明确带了**该键时补，
    // 旧调用不带该键 → patch 形状逐字节不变。
    if (Object.prototype.hasOwnProperty.call(raw, 'book_audit_enabled') && a.book_audit_enabled !== true) {
      patch.book_audit_enabled = false
    }
    if (a.budget_cny > cap) {
      const ack = Number(raw.budget_ack_cny)
      const ackMatches = Number.isFinite(ack) && ack > 0 && money2(ack) === a.budget_cny
      if (!ackMatches) {
        return {
          ok: false, code: 'BUDGET_ACK_REQUIRED', warnings: [],
          errors: [{
            field: 'budget_ack_cny',
            message: `费用上限要从当前生效上限 ${cap} 元（来源：${capSourceLabel}）放大到 ${a.budget_cny} 元：请勾选「金额级确认」再保存——这次确认只对 ${a.budget_cny} 元有效，改成别的金额要重新确认。`,
            requested: a.budget_cny, cap, cap_source: capSource,
            hard_cap_cny: HARD_CAP_CNY, required_ack_cny: a.budget_cny,
          }],
          detail: { requested: a.budget_cny, cap, cap_source: capSource, required_ack_cny: a.budget_cny },
          data: null,
        }
      }
      patch.budget_ack_cny = a.budget_cny
      // at 留空：由保存步骤（service.mjs saveWizardStep）用服务端时钟填，见 buildConsent 的注释。
      patch.budget_ack_at = str(raw.budget_ack_at, 40).trim() || null
      warnings.push({
        field: 'budget_cny',
        requested: a.budget_cny,
        applied: a.budget_cny,
        cap,
        cap_source: capSource,
        hard_cap_cny: HARD_CAP_CNY,
        acked: true,
        message: `已按你的金额级确认把这次的单次费用上限放大到 ${a.budget_cny} 元（当前生效上限 ${cap} 元，来源：${capSourceLabel}）：花到 ${a.budget_cny} 元会自动暂停。要长期放宽请到「AI 设置页 → 一键成书 · 单次费用上限」改。`,
      })
    } else {
      // 上限内：不需要确认，并且要把**上一次的确认清掉**——
      // 否则"先确认 10 元、再改成 1 元"会把 ack 留在数据里，下次改成 50 元时看起来像已确认过。
      patch.budget_ack_cny = null
      patch.budget_ack_at = null
    }
    return { ok: true, errors: [], warnings, data: { automation: patch } }
  }

  if (step === 'work') {
    const workId = Number(raw.work_id)
    if (!Number.isInteger(workId) || workId <= 0) field('work_id', '必须从作品列表里选择一个真实作品')
    if (errors.length) return { ok: false, errors, data: null }
    return { ok: true, errors, data: { work_id: workId } }
  }

  if (step === 'preflight') {
    return { ok: true, errors, data: {} }
  }

  return { ok: false, errors: [{ field: 'step', message: `未知向导步骤：${step}` }], data: null }
}

// ── 授权（run-scoped consent） ─────────────────────────────────────────────

/**
 * 构造本次运行的授权对象与 hash。
 * 关键点：hash 覆盖**所有会改变花钱/写正典行为的字段**；确认时服务端要求回传同一个 hash，
 * 于是"估算时看到的范围"与"实际执行的范围"必须逐字一致（中间改过就 409）。
 */
export function buildConsent({ data, workId, mode, channel, configId, model, estimate, acceptPlaceholderChapters = false }) {
  const automation = normalizeAutomation(data?.automation || {})
  // 超上限放款必须有**与金额完全一致**的金额级确认才进授权；否则按当前上限记入（fail-closed）。
  // 为什么在这里再判一次：estimate / confirm 走的是"读回向导数据"，不像保存步骤那样经过
  // validateStep——不在这里兜住，一个直接打 estimate 的请求就能绕过金额级确认把预算放大。
  const capCny = budgetCapCny()
  const requestedCny = automation.budget_cny
  const ackCny = Number(automation.budget_ack_cny)
  const ackedExactly = Number.isFinite(ackCny) && ackCny > 0 && ackCny === requestedCny
  const overCap = requestedCny > capCny
  const budgetCny = overCap && !ackedExactly ? capCny : requestedCny
  const consent = {
    version: CONSENT_VERSION,
    scope: 'one_run',
    work_id: Number(workId) || 0,
    mode: normalizeMode(mode),
    channel: String(channel || 'auto'),
    config_id: configId === null || configId === undefined ? null : Number(configId),
    model: String(model || ''),
    budget_micros: Math.round(budgetCny * 1_000_000),
    api_call_limit: automation.api_call_limit,
    flags: {
      generate_empty_chapters: automation.generate_empty_chapters,
      skip_existing_content: automation.skip_existing_content,
      overwrite_existing_content: automation.overwrite_existing_content,
      auto_propose_events: automation.auto_propose_events,
      auto_propose_memory: automation.auto_propose_memory,
      auto_commit_events: automation.auto_commit_events,
      auto_commit_memory: automation.auto_commit_memory,
      auto_repair: automation.auto_repair,
      review_enabled: automation.review_enabled,
      pause_near_budget: automation.pause_near_budget,
      enter_export_ready: automation.enter_export_ready,
      // 每章目标字数必须进授权：它决定费用估算的篇幅口径。真正的写作目标以章节
      // target_words 为准（resolveTargetWords：章节 > 计划 > 2000）；这里不覆盖章节设定，
      // 否则作者改一个估算值就会把整本书的篇幅口径改掉。
      words_hint: automation.words_hint,
      allow_partial_rewrite: data?.style ? data.style.allow_partial_rewrite !== false : true,
      // 整书一致性审读（可选，默认关闭）：只开启时进 flags——它是范围扩张（多一次付费调用），
      // 必须进 consent hash；关闭时 flags 不新增键，旧 consent 形状与 hash 逐字节不变。
      ...(automation.book_audit_enabled === true ? { book_audit_enabled: true } : {}),
    },
    chapter_range: automation.chapter_range,
    max_repairs_per_chapter: automation.max_repairs_per_chapter,
    // 估算覆盖的章节数也进授权：估算后偷偷改"跳过/章节范围"会让费用口径失真。
    estimate_chapters: Number(estimate?.chapters) || 0,
    estimate_version: estimate?.version || null,
    price_table_version: estimate?.price_table_version || PRICING_VERSION_DEFAULT,
    // 金额级确认：`{cny, at}`。与 accepted_unpriced 相反，它**必须进 hashable**——
    // 它改变的是"这次最多花多少钱"这个授权范围本身（不是确认页追加的风险接受）。
    // `at` 是保存步骤时服务端写下的时间戳（不是这里 Date.now()）：估算与确认读的是同一份
    // 已存数据，所以 hash 稳定；如果在这里取当前时间，estimate→confirm 必然 hash 不一致。
    budget_ack: overCap && ackedExactly ? { cny: ackCny, at: automation.budget_ack_at || null } : null,
    accepted_unpriced: data?.automation?.accept_unpriced === true,
    // 占位章节确认：作者明确接受「N 章没有本章目标，按占位章节浓缩」。
    // 与 accepted_unpriced 同一口径——它是**确认页追加的风险接受**，不是范围扩张：
    // 进 consent_json（执行器/审计要能回答"这次是不是被授权带占位章跑"），但**不进 hash**。
    // 否则估算时还没有这个勾选、确认时勾上，hash 必然不一致，一条真确认会被报成假冲突。
    accepted_placeholder_chapters: acceptPlaceholderChapters === true,
    accepted_warning_ids: Array.isArray(data?.accepted_warning_ids) ? data.accepted_warning_ids.map(String).slice(0, 200) : [],
    accepted_at: null,
  }
  // `accepted_unpriced` 是作者在**确认页**追加的风险接受，不是范围扩张：
  // 它不参与 hash（否则估算时还没有这个勾选，确认必然 hash 不一致），
  // 但仍写进 run 的 consent_json，供执行器判断"未知费用是否被接受"。
  // 注意 `budget_ack` **不在这里剔除**：它是范围扩张（花多少钱），必须被 hash 覆盖。
  // `accepted_placeholder_chapters` 同理（占位章节确认），见上面 consent 里的注释。
  const { accepted_unpriced: _acceptUnpriced, accepted_placeholder_chapters: _acceptPlaceholder, ...hashable } = consent
  const canonical = stableStringify(hashable)
  return { consent, canonical, hash: sha256(canonical) }
}

// ── 预算估算 ──────────────────────────────────────────────────────────────

const CALL_SHAPES = Object.freeze({
  blueprint: { input: 6000, output: 900 },
  prose: { input: 12000, output: 2200 },
  proposals: { input: 7000, output: 500 },
  review: { input: 11000, output: 1200 },
  repair: { input: 11000, output: 2200 },
  // 整书一致性审读（可选，默认关闭）：完成后额外 1 次独立调用，不随章节数放大。
  // 输入按 BOOK_AUDIT_MAX_CHARS=60000 字符上限估（中文 1 字 ≈ 1.1 token，与 prose 同口径）
  // + 固定说明约 1000 token；输出按调用 max_tokens=4096 的上界预占（findings JSON）。
  // 与 engine.mjs BOOK_AUDIT_MAX_TOKENS=4096 同值；提示词要求整份 JSON ≤ BOOK_AUDIT_OUTPUT_CHARS_HINT=3000 字
  // （约 3300 token），输出预算与契约自洽（test-one-click-book-book-audit.mjs 有常量联动断言）。
  book_audit: { input: 67000, output: 4096 },
})

function usageOf(shape) {
  const input = Math.max(1, Math.round(shape.input))
  const output = Math.max(1, Math.round(shape.output))
  return {
    usage_available: true,
    prompt_tokens: input,
    completion_tokens: output,
    reasoning_tokens: Math.round(output * 0.35),
    prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: input,
    total_tokens: input + output,
  }
}

/**
 * 估算一次 run 的调用次数与费用。
 *
 * 三个口径**必须分开**（方案 §8 要求）：
 *   P50 —— 正常路径（每章：蓝图 + 正文 + 提案；少量修复）
 *   P90 —— 约 1/3 章节触发一次修复 + 部分章节启用审稿
 *   MAX —— 每章都跑满 max_repairs + 审稿 + 提案（预算上限用）
 * 未定价模型：所有金额返回 null + `unknown_reason`，绝不 return 0。
 */
export function estimateRun({ chapters, wordsPerChapter = 2000, model, priceTable, automation, channel = 'direct', mode = 'new' }) {
  const chapterCount = Math.max(0, Math.min(500, Number(chapters) || 0))
  const words = Math.max(300, Math.min(20000, Number(wordsPerChapter) || 2000))
  const a = normalizeAutomation(automation || {})
  const propose = a.auto_propose_events || a.auto_propose_memory
  const review = a.review_enabled
  const repairsMax = a.auto_repair ? a.max_repairs_per_chapter : 0
  // 例外修复预留：授权了自动修复且常规轮数 >0 时，最多再发生 1 次有进展才授予的例外修复
  // （见 engine 的 QUALITY_EXCEPTION_REPAIR_GRANTED）；P50/P90 仍按常规修复口径估算。
  const exceptionRepairReserve = a.auto_repair && a.max_repairs_per_chapter > 0 ? 1 : 0
  const totalRepairsMax = repairsMax + exceptionRepairReserve
  // 整书一致性审读：只有本次授权开启（consent.flags.book_audit_enabled===true 同源）才加这 1 次调用。
  // 关闭时整个估算对象逐字节不变（旧测试与旧 hash 不得漂移）。
  const bookAudit = a.book_audit_enabled === true
  // 长书 60k 上限提示（C2）：按向导口径（章数 × 每章目标字数）估算正文总量；达到/超过
  // BOOK_AUDIT_MAX_CHARS（30 章 × 2000 字 = 60000 起）时提示：实际正文超过上限时引擎会
  // TOO_LARGE SKIPPED（不调用模型、不计费、不截断），不做自动分窗计费。
  // 只在开启审读时出现（关闭时估算对象逐字节不变）。
  const projectedChars = bookAudit ? chapterCount * words : 0
  const bookAuditTooLarge = bookAudit && projectedChars >= BOOK_AUDIT_MAX_CHARS
  const bookAuditWarnings = bookAuditTooLarge
    ? [`预计正文约 ${projectedChars} 字符（${chapterCount} 章 × 每章 ${words} 字），达到或超过整书审读上限 ${BOOK_AUDIT_MAX_CHARS} 字符：若实际正文超过上限，审读会被跳过（TOO_LARGE），不会调用模型、不产生审读费用；不会自动分窗（分窗审读需作者显式授权，当前版本未提供）。`]
    : []
  const proseShape = { ...CALL_SHAPES.prose, output: Math.max(600, Math.round(words * 1.1)) }

  const price = (shape) => computeCostMicros(model, usageOf(shape), priceTable)
  const costOf = (shape) => price(shape).cost_micros
  // 只有**实际会发生的调用形态**都定了价，估算才是"已知"；少一个就是 unknown。
  const shapesInPlay = [
    CALL_SHAPES.blueprint,
    proseShape,
    ...(propose ? [CALL_SHAPES.proposals] : []),
    ...(review ? [CALL_SHAPES.review] : []),
    ...(repairsMax > 0 ? [CALL_SHAPES.repair] : []),
    ...(bookAudit ? [CALL_SHAPES.book_audit] : []),
  ]
  const priced = shapesInPlay.every((shape) => price(shape).status === 'known')

  // 提案纠正（事件/memory/summary/note 超限时的一轮有界纠正）：只在 MAX 里预留 1 次提案形态调用。
  // P50/P90 是正常路径（提案不超限），保持原口径；把纠正算进 P50 会让"正常能跑完"的估算偏高。
  // auto_repair=false 时引擎明确不发起任何纠正调用（engine 超限分支直接 BLOCKED），估算不得多算一次调用/费用。
  const proposalCorrectionCalls = propose && a.auto_repair ? 1 : 0
  const baseCallsPerChapter = 2 + (propose ? 1 : 0) + (review ? 1 : 0)
  const p50CallsPerChapter = baseCallsPerChapter + (repairsMax > 0 ? 0.15 : 0)
  const p90CallsPerChapter = baseCallsPerChapter + (repairsMax > 0 ? 0.6 : 0) + (review ? 0.2 : 0)
  const maxCallsPerChapter = baseCallsPerChapter + proposalCorrectionCalls + totalRepairsMax + (review ? Math.min(2, totalRepairsMax) : 0)

  const callsP50 = Math.ceil(chapterCount * p50CallsPerChapter) + (bookAudit ? 1 : 0)
  const callsP90 = Math.ceil(chapterCount * p90CallsPerChapter) + (bookAudit ? 1 : 0)
  const callsMax = Math.ceil(chapterCount * maxCallsPerChapter) + (bookAudit ? 1 : 0)

  const perChapterCost = (repairs, proposalCorrections = 0) => {
    let total = 0n
    const add = (shape) => {
      const c = costOf(shape)
      if (c === null) return false
      total += BigInt(c)
      return true
    }
    if (!add(CALL_SHAPES.blueprint)) return null
    if (!add(proseShape)) return null
    if (propose && !add(CALL_SHAPES.proposals)) return null
    for (let i = 0; i < proposalCorrections; i += 1) if (!add(CALL_SHAPES.proposals)) return null
    if (review && !add(CALL_SHAPES.review)) return null
    for (let i = 0; i < repairs; i += 1) if (!add(CALL_SHAPES.repair)) return null
    return total
  }

  // 整书审读的固定附加费用（每次开启只加一次，不随章节数变化）；未开启为 0n（结果逐字节不变）。
  const bookAuditCost = bookAudit ? costOf(CALL_SHAPES.book_audit) : 0n
  let p50 = null, p90 = null, max = null
  if (priced && chapterCount > 0) {
    const base = perChapterCost(0)
    const p50RepairCost = repairsMax > 0 ? perChapterCost(1) : base
    const p90RepairCost = repairsMax > 0 ? perChapterCost(Math.min(repairsMax, 1)) : base
    const maxRepairCost = perChapterCost(totalRepairsMax, proposalCorrectionCalls)
    if (base !== null && p50RepairCost !== null && p90RepairCost !== null && maxRepairCost !== null) {
      // 用"每章期望 = base + 触发概率 × 单次修复增量"计算，避免把小数章节四舍五入成整章。
      const repairDelta50 = p50RepairCost - base
      const repairDelta90 = p90RepairCost - base
      const auditCost = bookAuditCost === null ? 0n : BigInt(bookAuditCost)
      p50 = (base * BigInt(chapterCount) + repairDelta50 * BigInt(Math.round(chapterCount * 0.15)) + auditCost).toString()
      p90 = (base * BigInt(chapterCount) + repairDelta90 * BigInt(Math.ceil(chapterCount * 0.6)) + auditCost).toString()
      max = (maxRepairCost * BigInt(chapterCount) + auditCost).toString()
    }
  } else if (priced && bookAudit && chapterCount === 0) {
    // 0 章时旧口径 cost 为 null；开启审读后仍按"开启即 +1 次独立调用"估算这一次审读
    // （实际执行 0 章会在 NO_CHAPTERS 处 SKIPPED 不调用——宁可多估一次，也不低估）。
    // 未开启审读时保持旧口径（cost=null）不变。
    if (bookAuditCost !== null) {
      p50 = bookAuditCost.toString()
      p90 = bookAuditCost.toString()
      max = bookAuditCost.toString()
    }
  }

  const inputTokens = chapterCount * (CALL_SHAPES.blueprint.input + proseShape.input + (propose ? CALL_SHAPES.proposals.input : 0) + (review ? CALL_SHAPES.review.input : 0))
    + (bookAudit ? CALL_SHAPES.book_audit.input : 0)
  const outputTokens = chapterCount * (CALL_SHAPES.blueprint.output + proseShape.output + (propose ? CALL_SHAPES.proposals.output : 0) + (review ? CALL_SHAPES.review.output : 0))
    + (bookAudit ? CALL_SHAPES.book_audit.output : 0)
  const reasoningTokens = Math.round(outputTokens * 0.35)
  const unknownReason = priced ? null : 'MODEL_NOT_PRICED'
  return {
    version: 'ocb-estimate-v1',
    mode: normalizeMode(mode),
    channel: String(channel || 'direct'),
    model: String(model || ''),
    chapters: chapterCount,
    words_per_chapter: words,
    calls: { p50: callsP50, p90: callsP90, max: callsMax },
    tokens: {
      input: inputTokens,
      output: outputTokens,
      reasoning: reasoningTokens,
      cache_hit_effect: '估算不含缓存命中收益（P50/P90 按未命中价算，实际可能更低）',
    },
    cost_micros: { p50, p90, max },
    cost_cny: { p50: formatCny(p50), p90: formatCny(p90), max: formatCny(max) },
    price_table_version: String(priceTable?.version || ''),
    price_table_effective_at: String(priceTable?.effective_at || ''),
    price_source: String(priceTable?.source || ''),
    status: priced ? 'known' : 'unknown',
    unknown_reason: unknownReason,
    uncertainty: [
      '上下文实际长度取决于装配预算与作品规模（本估算按满预算上界）',
      '重试与自动修复的触发次数取决于质量闸门结果',
      // 自动修复/提案纠正可能走本地 DSH 子进程：宿主不回传 usage，无法按价格表估算，只能提前告知未知。
      '自动修复/提案纠正可能调用本地 DSH 子进程，usage 不可得、实际费用未知',
      ...(bookAudit ? [`已开启整书一致性审读：估算已含完成后额外 1 次调用（固定按正文 ${BOOK_AUDIT_MAX_CHARS} 字符上限估）；只报告不自动改文，不保证召回`] : []),
      ...(bookAuditTooLarge ? [`预计正文达到或超过 ${BOOK_AUDIT_MAX_CHARS} 字符：实际超过上限时本次审读会被跳过（TOO_LARGE），不调用模型、不计费用；不做自动分窗，分窗审读需作者显式授权（当前版本未提供）`] : []),
      priced ? '实际费用以 provider 返回的 usage 为准' : '当前价格表没有该模型价格：费用未知，不能当成 0',
    ],
    // 长书 60k 上限告警只在开启且预计超限时出现；关闭/不超限时字段集合与旧估算逐字节一致。
    ...(bookAuditWarnings.length ? { warnings: bookAuditWarnings } : {}),
    generated_at: new Date().toISOString(),
  }
}

/**
 * 把向导里的「每章情节」按 index 合并进执行计划章条。
 *
 * 为什么不按 chapter_id：新作品是在**确认那一刻**才建章的，向导计划里的章条没有 chapter_id；
 * 已有作品的章号口径同样是 1 基章序（chapters.position + 1）。两边都只有 index 可比。
 *
 * 为什么只带非空字段：旧 plan（向导里没有章条、或章条没写 goal）必须保持**字段集合不变**——
 * 既有断言与已存 run.plan_json 的形状都靠这一点，多一个 `goal: ''` 就会让"旧 plan 逐字节不变"失效。
 *
 * 为什么在进 plan 时再截一次（goal 240 / must_include 600 / hook 200）：提示词里每章只该出现
 * 一句目标与一两条要点，超长段会把 P3.1 的「本章边界」挤成第二篇大纲（收窄前提就没了）。
 *
 * @param {{chapters?:Array, planChapters?:Array}} [o]
 * @returns {Array} 合并后的章条（不修改入参；未命中的章条原样浅拷贝）
 */
export function mergeChapterPlan({ chapters = [], planChapters = [] } = {}) {
  const byIndex = new Map()
  for (const p of Array.isArray(planChapters) ? planChapters : []) {
    const index = Number(p?.index) || 0
    // 同一章号重复时取**第一条**：向导里章号本应唯一，重复说明数据有问题，
    // 取第一条至少是可解释的稳定行为（不静默合并成半条）。
    if (index > 0 && !byIndex.has(index)) byIndex.set(index, p)
  }
  return (Array.isArray(chapters) ? chapters : []).map((c) => {
    const plan = byIndex.get(Number(c?.index) || 0)
    if (!plan) return { ...c }
    const goal = String(plan.goal || '').trim().slice(0, 240)
    const mustInclude = String(plan.must_include || '').trim().slice(0, 600)
    const hook = String(plan.hook || '').trim().slice(0, 200)
    const plotlineId = Number(plan.plotline_id) || 0
    return {
      ...c,
      ...(goal ? { goal } : {}),
      ...(mustInclude ? { must_include: mustInclude } : {}),
      ...(hook ? { hook } : {}),
      ...(plotlineId > 0 ? { plotline_id: plotlineId } : {}),
    }
  })
}

/** 章节计划的生成分块粒度：每次 AI 调用最多处理这么多章。 */
export const PLAN_BLOCK_SIZE = 12
/** 一次「按剧情线生成章节计划」请求里最多发起多少次调用（与单会话上限同一口径）。 */
export const PLAN_MAX_BLOCKS_PER_REQUEST = 24

/**
 * 按剧情线把章节计划分配到各条线，再切成可逐块生成的块（纯函数，可离线断言）。
 *
 * 分配规则（方案 §P3.2）：
 *   ① 章条**已有** plotline_id → 用真值（作者已编排过的不覆盖）；
 *   ② 否则按章序给 `kind='sub'` 的支线连续分块：240 章 / 12 支线 = 每线 20 章；
 *      余数给主线（没有主线就给最后一条）；
 *   ③ 一条支线都没有时按**全部**剧情线分块（否则整本 0 块，一次都调不动）；
 *   ④ 最后按 ≤ blockSize（默认 12）章一组切块。
 *
 * 为什么位置分块是主路径而不是兜底：实测该作品 240 章的 chapters.plotline_id 全为 NULL，
 * 而向导里的剧情线只有标题与 kind——所以"章→线"的归属几乎总是要靠位置推出来。
 *
 * @param {{chapters?:Array, lines?:Array, blockSize?:number}} [o]
 * @returns {{chapters:Array, blocks:Array, per_line:number, remainder:number, remainder_line:string}}
 */
export function allocateChapterPlan({ chapters = [], lines = [], blockSize = PLAN_BLOCK_SIZE } = {}) {
  const list = (Array.isArray(chapters) ? chapters : [])
    .map((c, i) => ({ ...c, index: Number(c?.index) || i + 1 }))
    .sort((a, b) => a.index - b.index)
  const allLines = (Array.isArray(lines) ? lines : []).filter((l) => l && String(l?.title || '').trim())
  const subs = allLines.filter((l) => l.kind === 'sub')
  const mains = allLines.filter((l) => l.kind !== 'sub')
  const group = subs.length ? subs : allLines
  const remainderLine = mains.length ? mains[mains.length - 1] : (group.length ? group[group.length - 1] : null)
  const total = list.length
  const per = group.length ? Math.floor(total / group.length) : 0
  const remainder = group.length ? total - per * group.length : 0
  const linePatch = (line) => ({
    ...(Number(line?.id) > 0 ? { plotline_id: Number(line.id) } : {}),
    ...(String(line?.title || '').trim() ? { plotline_title: String(line.title).trim() } : {}),
  })
  const allocated = list.map((c, i) => {
    if (Number(c.plotline_id) > 0) return c
    if (!group.length) return c
    // 既有作品 side 也可以承担阶段结构，余数优先给靠前的阶段。
    if (!subs.length && group.some(l => l.kind === 'side')) {
      const extra = (per+1)*remainder
      const pos = i < extra ? Math.floor(i/(per+1)) : remainder+Math.floor((i-extra)/per)
      return {...c,...linePatch(group[pos])}
    }
    if (per > 0) {
      const line = i < per * group.length ? group[Math.floor(i / per)] : remainderLine
      return { ...c, ...linePatch(line) }
    }
    // 章数比线数还少：一章一条线（多出来的章归最后一条），避免整本都压到主线。
    return { ...c, ...linePatch(group[i] || group[group.length - 1]) }
  })
  const size = Math.max(1, Math.min(60, Number(blockSize) || PLAN_BLOCK_SIZE))
  const blocks = []
  for (let i = 0; i < allocated.length; i += size) {
    const slice = allocated.slice(i, i + size)
    blocks.push({
      from: slice[0].index,
      to: slice[slice.length - 1].index,
      indexes: slice.map((c) => c.index),
      plotline_id: Number(slice[0].plotline_id) || 0,
      plotline_title: String(slice[0].plotline_title || ''),
      chapters: slice,
    })
  }
  return {
    chapters: allocated,
    blocks,
    per_line: per,
    remainder,
    remainder_line: remainderLine ? String(remainderLine.title || '') : '',
  }
}

/**
 * 由向导数据 + 章节清单生成执行计划（确认时快照进 run.plan_json）。
 */
export function buildRunPlan({ data, mode, workId, chapters, channel, configId, model, reasoningEffort, estimate, preflightDigest }) {
  const automation = normalizeAutomation(data?.automation || {})
  // 向导里的「每章情节」必须真正进执行计划：引擎的 P3.1 本章边界与 P4 越界判定都读 plan 章条的
  // goal，而旧 buildRunPlan 只搬 chapter_id/title/index/target_words/skip —— 于是"向导写了每章目标、
  // 运行却按占位章节跑"，P4 永远 skipped（2026-12-14 实测：240 章作品的 goal 一个都没进 plan）。
  const merged = mergeChapterPlan({ chapters, planChapters: data?.plot?.chapters || [] })
  return {
    version: 'ocb-plan-v1',
    mode: normalizeMode(mode),
    work_id: Number(workId) || 0,
    channel: String(channel || 'auto'),
    config_id: configId === null || configId === undefined ? null : Number(configId),
    model: String(model || ''),
    reasoning_effort: String(reasoningEffort || ''),
    chapters: merged.map((c) => ({
      chapter_id: Number(c.chapter_id ?? c.id) || 0,
      title: String(c.title || ''),
      index: Number(c.index) || 0,
      target_words: Number(c.target_words) || 0,
      skip: c.skip === true,
      skip_reason: c.skip_reason || '',
      // 以下四个键**只在有值时出现**：旧 plan 的字段集合保持逐字节不变。
      ...(String(c.goal || '').trim() ? { goal: String(c.goal).trim().slice(0, 240) } : {}),
      ...(String(c.must_include || '').trim() ? { must_include: String(c.must_include).trim().slice(0, 600) } : {}),
      ...(String(c.hook || '').trim() ? { hook: String(c.hook).trim().slice(0, 200) } : {}),
      ...(Number(c.plotline_id) > 0 ? { plotline_id: Number(c.plotline_id) } : {}),
    })),
    automation,
    style: data?.style ? { ...data.style } : null,
    estimate,
    preflight: preflightDigest || null,
    created_at: new Date().toISOString(),
  }
}

/** 计划里真正要写的章节（跳过项不进入执行队列）。 */
export function runnableChapters(plan) {
  return (plan?.chapters || []).filter((c) => !c.skip && c.chapter_id > 0)
}

/** 按授权规则筛选已有作品章节（已有正文默认跳过；越界覆盖必须显式授权）。 */
export function selectExistingChapters({ chapters, automation, contentOf }) {
  const a = normalizeAutomation(automation)
  const range = a.chapter_range
  const selected = []
  for (const c of chapters || []) {
    const index = Number(c.index) || 0
    let skip = false
    let reason = ''
    if (range && (index < range.from || index > range.to)) { skip = true; reason = 'OUT_OF_RANGE' }
    else if (contentOf(c) && a.skip_existing_content && !a.overwrite_existing_content) { skip = true; reason = 'HAS_CONTENT' }
    else if (contentOf(c) && !a.overwrite_existing_content && !a.skip_existing_content) { skip = true; reason = 'NEEDS_OVERWRITE_CONSENT' }
    selected.push({ chapter_id: c.chapter_id ?? c.id, title: c.title || '', index, target_words: Number(c.target_words) || 0, skip, skip_reason: reason })
  }
  return selected
}

/** 完成度百分比：只按真实完成量算（章 + 章内阶段），绝不用时间动画。 */
export function progressPercent({ chaptersDone = 0, chaptersTotal = 0, stageIndex = 0, stageCount = 10, finalStage = '' }) {
  const total = Math.max(0, Number(chaptersTotal) || 0)
  if (finalStage === 'COMPLETED') return 100
  if (total <= 0) {
    const stagePct = finalStage === 'FINAL_REVIEW' ? 90 : finalStage === 'EXPORT_READY' ? 95 : 0
    return stagePct
  }
  const done = Math.min(total, Math.max(0, Number(chaptersDone) || 0))
  const fraction = done >= total ? 1 : Math.min(0.95, Math.max(0, Number(stageIndex) || 0) / Math.max(1, Number(stageCount) || 10))
  let pct = Math.round(((done + (done >= total ? 0 : fraction)) / total) * 100)
  if (finalStage === 'FINAL_REVIEW') pct = Math.max(pct, 96)
  if (finalStage === 'EXPORT_READY') pct = Math.max(pct, 98)
  return Math.min(100, Math.max(0, pct))
}
