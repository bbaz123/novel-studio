/**
 * ai/narrative/index.mjs —— 叙事块的统一入口（G4，2026-12-19 契约 §5）。
 *
 * G1（server.js）在 /api/ai_context、/api/novel/context、ocbAutopilotBuildContext 里调用：
 *   buildNarrativeBlocks({work, plotlines, chapters, currentChapterId, planChapters,
 *                         openForeshadows, lastTouchedByPlotline})
 *   → { rhythm, threads, foreshadow }（三个中文字符串）
 *
 * 为什么由这个文件统一读 work 字段：
 *   - works 的新列（genre / world_mode / tone_json）可能尚未迁移或为空，G1 传进来的 work 行
 *     既可能是新行也可能是旧行（缺列）。这里做一次集中兼容读取：新列 → 旧字段/契约对象 → 默认值；
 *     下层 rhythm/threads/foreshadow 只接已归一化的普通参数，各自也能单独调用与测试。
 *   - 本文件（以及 ai/narrative/ 下所有模块）都是纯 ESM、零依赖、零副作用：没有顶层 I/O、
 *     不 import server/db，G1 可以在请求路径里安全 import。
 */

import {
  TONE_KEYS,
  buildRhythmBlock,
  clipText,
  defaultToneFor,
  normalizeTone,
  normalizeWorldMode,
  parseToneInput,
  resolveGenreKey,
  resolveTone,
} from './rhythm.mjs'
import { buildThreadBlock, dueSubplots } from './threads.mjs'
import {
  MAX_NEW_FORESHADOWS,
  buildForeshadowBlock,
  buildForeshadowGuide,
  selectForeshadowCandidates,
} from './foreshadow.mjs'

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue
    const text = typeof value === 'string' ? value.trim() : String(value).trim()
    if (text) return value
  }
  return ''
}

/**
 * 只接受字符串型契约块，避免把对象 String 成 "[object Object]" 塞进 prompt。
 * NR-07：不再自动取 `contract.block`（works 行的 genre_contract.block）——生产路径（server.js
 * buildNarrativeBlocksFor / OCB 上下文）已经把同一份契约块作为 narrative_blocks.genre 顶层单独下发，
 * 自动再附进 rhythm 末尾会让题材契约在提示词里出现两次（urban 多 ~678 字）。只认显式传入的
 * contractText / genreBlock / work.genre_block / work.genreBlock。
 */
function pickContractText(args, work, _contract) {
  const candidates = [args.contractText, args.genreBlock, work.genre_block, work.genreBlock]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 显式 tone 只有在「至少写了一个合法键」时才算覆盖；空对象/非法文本一律回落到题材默认。 */
function hasToneKeys(raw) {
  const obj = parseToneInput(raw)
  if (!obj) return false
  return TONE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(obj, key))
}

function pickToneRaw(work, contract) {
  const directCandidates = [work.tone_json, work.tone, work.toneJson]
  for (const raw of directCandidates) {
    if (hasToneKeys(raw)) return raw
  }
  if (contract && hasToneKeys(contract.tone)) return contract.tone
  // 没有任何显式手感：交空值给 resolveTone → 按题材默认
  return null
}

/**
 * 把 works 行（含旧行/契约对象）解析成叙事模块需要的最小字段集。
 * 兼容口径：works 新列（genre/world_mode/tone_json）→ work.genre_contract / 参数 genreContract → 默认值。
 */
export function resolveWorkNarrativeFields(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const work = isPlainObject(args.work) ? args.work : {}
  const contract = isPlainObject(work.genre_contract)
    ? work.genre_contract
    : (isPlainObject(args.genreContract) ? args.genreContract : null)
  const genre = String(firstNonEmpty(work.genre, contract && contract.genre) || '').trim()
  const worldModeRaw = firstNonEmpty(work.world_mode, work.worldMode, contract && contract.world_mode, contract && contract.worldMode)
  const worldMode = normalizeWorldMode(worldModeRaw)
  const toneRaw = pickToneRaw(work, contract)
  const contractText = pickContractText(args, work, contract)
  return { genre, worldMode, toneRaw, contractText }
}

/**
 * 未闭合伏笔补章号：story_events.chapter_id 是行 id，不是章号；直接展示会变成「第 17 章埋下」的错号。
 * 这里按 (position, id) 排序把 chapter_id 映射成 1 起算的章号 chapter_index；拿不到就不补（指南会省略章号）。
 */
function enrichOpenForeshadows(openForeshadows, chapters) {
  const list = Array.isArray(openForeshadows) ? openForeshadows.filter(isPlainObject) : []
  if (!list.length) return []
  const rows = (Array.isArray(chapters) ? chapters : [])
    .filter(isPlainObject)
    .map((c, i) => ({ id: Number(c.id) || 0, position: Number.isFinite(Number(c.position)) ? Number(c.position) : i + 1, order: i }))
  rows.sort((a, b) => (a.position - b.position) || (a.id - b.id) || (a.order - b.order))
  const ordinalById = new Map()
  rows.forEach((row, idx) => {
    if (row.id > 0) ordinalById.set(row.id, idx + 1)
  })
  return list.map((entry) => {
    if (entry.chapter_index || entry.chapter_ordinal || entry.chapter_no || entry.chapter_number) return entry
    const cid = Number(entry.chapter_id)
    const ordinal = cid > 0 ? ordinalById.get(cid) : 0
    return ordinal ? { ...entry, chapter_index: ordinal } : entry
  })
}

/**
 * 生成三块叙事文本：节奏（rhythm）、支线调度（threads）、伏笔指南（foreshadow）。
 * genre 块（题材契约）由 G1 单独生成，不在本函数返回里。
 *
 * 额外可选入参（都有默认值，不改变契约签名）：
 *   contractText / genreBlock   G1 生成的题材契约文本（**显式传入**时附在 rhythm 末尾，声明其优先级；
 *                               不再自动取 work.genre_contract.block——契约块由 G1 单独下发，避免重复，NR-07）
 *   genreContract               work.genre_contract 缺失时的兜底契约对象 {genre, world_mode, tone, block}（只读 genre/world_mode/tone）
 */
export function buildNarrativeBlocks(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const fields = resolveWorkNarrativeFields(args)
  const { genre, worldMode, toneRaw, contractText } = fields
  const enrichedOpen = enrichOpenForeshadows(args.openForeshadows, args.chapters)

  const rhythm = buildRhythmBlock({ genre, worldMode, tone: toneRaw, contractText })
  const threads = buildThreadBlock({
    plotlines: args.plotlines,
    chapters: args.chapters,
    currentChapterId: args.currentChapterId,
    planChapters: args.planChapters,
    lastTouchedByPlotline: args.lastTouchedByPlotline,
    openForeshadows: enrichedOpen,
  })
  const foreshadow = buildForeshadowGuide({
    genre,
    worldMode,
    tone: toneRaw,
    openForeshadows: enrichedOpen,
  })
  return { rhythm, threads, foreshadow }
}

export {
  TONE_KEYS,
  MAX_NEW_FORESHADOWS,
  buildRhythmBlock,
  buildThreadBlock,
  buildForeshadowGuide,
  buildForeshadowBlock,
  selectForeshadowCandidates,
  dueSubplots,
  normalizeTone,
  defaultToneFor,
  resolveTone,
  resolveGenreKey,
  normalizeWorldMode,
  clipText,
}

export default buildNarrativeBlocks
