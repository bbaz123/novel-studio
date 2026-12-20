/**
 * ai/narrative/foreshadow.mjs —— 伏笔写作指南与候选筛选（G4，2026-12-19 契约 §5）。
 *
 * 为什么把「伏笔指南」和「候选筛选」放同一模块：
 *   1. 指南（写给模型的约束）和候选筛选（给 G1/G2/G3 的确定性过滤）必须共用同一套口径：
 *      上限 MAX_NEW_FORESHADOWS、什么算「新埋伏笔」（op=add + target=foreshadow + 有摘要）、
 *      怎样算「同一条」（归一化摘要去重）。两边各写一份迟早对不上。
 *   2. 自埋伏笔是「允许」不是「指标」：文本里必须写明 0–2 条、**不强制每章埋**、要求有证据且可回收；
 *      否则模型会为了凑数每条线索都埋一刀，变成新的套路感。
 *   3. 纯函数、零依赖、不碰 DB；buildForeshadowBlock 是 buildForeshadowGuide 的别名
 *      （契约允许 buildForeshadowBlock 放 rhythm 或 foreshadow，这里统一放 foreshadow 并同时导出）。
 */

import { clipText, resolveGenreKey, resolveTone } from './rhythm.mjs'

/** 每章新增伏笔上限（契约：自埋伏笔 0–2 条，不强制每章埋）。 */
export const MAX_NEW_FORESHADOWS = 2

/** 未闭合伏笔在指南里最多展开的条数（再多就只给条数，避免挤压 prompt 预算）。 */
const MAX_OPEN_SHOWN = 10

const GENRE_FORESHADOW_HINTS = {
  romance: '言情：优先从关系里没说出的话、旧物、误会与约定入手，伏笔要能牵动情感走向。',
  urban: '都市：从日常里的反常细节、人情往来、旧账与承诺里自然带出。',
  xuanhuan: '玄幻/仙侠：可从功法、器物、身世、规则代价与旧伤入手，回收时要有力量体系内的合理解法。',
  mystery: '悬疑：线索要公平可推（证词矛盾、物件异常、时间差），回收时能让读者回看时信服。',
  history: '历史/古装：可从立场、旧事、信物与身份来历入手，贴合时代礼法与人物处境。',
  comedy: '喜剧：可用错位误会、口头禅、小道具或反复出现的笑点做轻伏笔，回收时仍要落在人物与情境上。',
  general: '通用：优先藏在人物细节、物件、对话里的未解信息，贴合题材。',
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toList(value) {
  return Array.isArray(value) ? value.filter((x) => isPlainObject(x)) : []
}

function toPositiveInt(value) {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 伏笔摘要的去重键：归一化全半角/大小写、去掉空白与常见标点后再比较。
 * 为什么不用原文直接比：AI 两次写同一条伏笔常只差一个标点或空格，原文比较会漏判重复。
 */
export function foreshadowKey(value) {
  const text = String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''「」『』（）()\[\]【】《》〈〉<>.,!?;:'"`~·…—\-_/\\|]/g, '')
  return text
}

/** 从一条 change（契约 §2 协议）里提取新埋伏笔的摘要文本；不是新增伏笔则返回 ''。 */
function newForeshadowSummary(change) {
  if (!isPlainObject(change)) return ''
  if (String(change.target ?? '').trim().toLowerCase() !== 'foreshadow') return ''
  const op = String(change.op ?? 'add').trim().toLowerCase() || 'add'
  if (op !== 'add') return '' // update / resolve / remove 都不是「新埋」
  const data = isPlainObject(change.data) ? change.data : {}
  const raw = data.summary ?? change.name ?? data.name ?? change.summary ?? data.title ?? data.content ?? ''
  return String(raw ?? '').trim()
}

function existingSummaryOf(item) {
  if (typeof item === 'string') return item
  if (!isPlainObject(item)) return ''
  return String(item.summary ?? item.name ?? item.title ?? '').trim()
}

/**
 * 从变更列表里挑出「可自动登记的新埋伏笔」候选（纯过滤/去重，不修改入参）。
 *
 * 过滤规则：
 *   - 只认 target='foreshadow' 且 op='add'（缺省 op 视为 add；resolve/update/remove 不算新埋）；
 *   - 摘要为空（data.summary / name 都空）的过滤掉——没有摘要的伏笔无法登记也无法回收；
 *   - 按归一化摘要去重：同一批里重复的、与 existing（已存在/已开口的伏笔摘要，字符串或含 summary 的对象）重复的都跳过；
 *   - 最多返回 MAX_NEW_FORESHADOWS 条（保持原顺序）。
 */
export function selectForeshadowCandidates(changes, existing = []) {
  const list = Array.isArray(changes) ? changes : []
  const seen = new Set()
  for (const item of Array.isArray(existing) ? existing : []) {
    const key = foreshadowKey(existingSummaryOf(item))
    if (key) seen.add(key)
  }
  const out = []
  for (const change of list) {
    const summary = newForeshadowSummary(change)
    if (!summary) continue
    const key = foreshadowKey(summary)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(change)
    if (out.length >= MAX_NEW_FORESHADOWS) break
  }
  return out
}

function openChapterNo(entry) {
  return toPositiveInt(entry.chapter_index ?? entry.chapter_ordinal ?? entry.chapter_no ?? entry.chapter_number)
}

function formatOpenList(openForeshadows) {
  const list = toList(openForeshadows)
  if (!list.length) {
    return '（当前没有未闭合伏笔：不必硬回收旧伏笔；若本章自然出现可埋 0–2 条新伏笔，也可以一条都不埋。）'
  }
  const shown = list.slice(0, MAX_OPEN_SHOWN)
  const lines = shown.map((entry) => {
    const id = entry.id !== undefined && entry.id !== null && entry.id !== '' ? `#${entry.id} ` : ''
    const summary = clipText(String(entry.summary ?? entry.name ?? entry.title ?? ''), 90) || '（无摘要）'
    const chapterNo = openChapterNo(entry)
    const from = chapterNo ? `（第 ${chapterNo} 章埋下）` : ''
    return `- ${id}${summary}${from}`
  })
  if (list.length > shown.length) {
    lines.push(`- …另有 ${list.length - shown.length} 条未展开（保持开放即可，不必都碰）。`)
  }
  return lines.join('\n')
}

/**
 * 生成「伏笔指南」提示词块。永远返回字符串（空输入也给完整规则）。
 *
 * 参数：
 *   tone       手感（对象或 JSON 字符串；缺省/空对象按题材默认）
 *   genre      题材文本或 canonical id
 *   worldMode  世界模式（只用于题材默认手感的推断）
 *   openForeshadows 未闭合伏笔 [{id,summary,chapter_index?|chapter_ordinal?}]；index.mjs 会把章号补成 chapter_index
 *   maxNew     本章新增上限（0..MAX_NEW_FORESHADOWS，默认 MAX_NEW_FORESHADOWS）
 */
export function buildForeshadowGuide(input = {}) {
  const args = isPlainObject(input) ? input : {}
  const genreKey = resolveGenreKey(args.genre)
  // resolveTone 已处理缺省/空对象：没有显式 tone 时按题材默认（悬疑/历史 meme=off）
  const effectiveTone = resolveTone({ genre: args.genre, worldMode: args.worldMode, tone: args.tone })
  const rawMax = Number(args.maxNew)
  const maxNew = Number.isFinite(rawMax)
    ? Math.max(0, Math.min(MAX_NEW_FORESHADOWS, Math.floor(rawMax)))
    : MAX_NEW_FORESHADOWS
  const rangeText = maxNew <= 0 ? '0 条（本章不新增伏笔）' : `0–${maxNew} 条`
  const toneNote = `当前手感：搞笑=${effectiveTone.humor}、玩梗=${effectiveTone.meme}、打趣/腹黑=${effectiveTone.teasing}、松弛闲笔=${effectiveTone.slack}；伏笔以自然叙事为准，不靠玩梗点破。`

  const lines = [
    '【伏笔指南】',
    `一、自埋伏笔（${rangeText}，不强制每章埋）`,
    `- 本章可在语境自然时新埋 ${rangeText}（上限 ${MAX_NEW_FORESHADOWS} 条，0 到 2 条都可以）；不强制每章埋，没有自然落点就一条都不埋，禁止为了凑数硬埋。`,
    '- 有证据：每条新伏笔都要在正文里有可指认的依据（人物细节、物件、台词、异常现象、承诺或规矩），后文回指时读者能对上。',
    '- 可回收：埋的时候就要想好回收路径（人物、物件、信息差、承诺、伤势、误会等），不埋收不回来的死雷，也不把谜面写死到没有腾挪空间。',
    '- 自然、不声张：优先顺手藏在本章已经在写的动作、对话或场景里；不借旁白或人物之口点明「这是伏笔」，不让角色做不合情理的事只为埋钩子。',
    `- 题材口径：${GENRE_FORESHADOW_HINTS[genreKey] || GENRE_FORESHADOW_HINTS.general}`,
    '',
    '二、回收与登记',
    '- 本章若自然推进或回收了已有伏笔，在设定变更里显式登记：回收用 op=resolve、target=foreshadow；新埋用 op=add、target=foreshadow（data.summary 写清伏笔内容，evidence 写正文依据）。',
    '- 不要为了指标强行回收与本章无关的伏笔；未闭合伏笔继续保持开放不扣分。',
    '',
    '三、手感与修稿',
    `- 伏笔可以借日常闲笔、玩梗、斗嘴自然带出，但玩笑不能消解伏笔的可回收性；伏笔本身不解释、不点破。${toneNote}`,
    '- 修稿/审稿不得把正常的伏笔触点当低价值细节删掉；修稿不新增伏笔。',
    '',
    '当前未闭合伏笔（可顺带触及，不强制；本章推进或回收 0–1 条即可）：',
    formatOpenList(args.openForeshadows),
  ]
  return lines.join('\n')
}

/** 契约里的可选名字：buildForeshadowBlock({tone}) 与 buildForeshadowGuide 同义。 */
export function buildForeshadowBlock(input = {}) {
  return buildForeshadowGuide(input)
}
