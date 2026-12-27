#!/usr/bin/env node
/**
 * 一键成书 · 整书审读发现后的局部修订闭环（book-audit repair，P1-2）纯模块。
 *
 * 定位：作者在完成页对一条审读发现显式选择「局部修订」后，Host 侧用**精确补丁协议 v2**
 * 把修改限制在 finding.evidence 锚定出来的唯一片段上——绝不整章重写、绝不替作者选正典、
 * 不做任何模型调用。它不读数据库、不写文件；调用方（service）负责读当前章 plainText、事务、
 * CAS 落库、存历史版本与回执链。
 *
 * ── 安全链路（每一步失败都不允许写库） ─────────────────────────────────────
 * 1) 快照绑定：baseText 由调用方传入（当前 chapters.content 经 plainText 得到）；本模块算
 *    sha256 快照（snapshot_id = `<chapterId>@sha256:<hex>`，base_hash = `sha256:<hex>`），
 *    payload 的 snapshot_id / base_hash 必须**逐字一致**，否则 `BOOK_AUDIT_REPAIR_HASH_MISMATCH`
 *    （不猜位置、不把旧稿补丁套到新稿）。
 * 2) 重建授权表（Host 决定"能改哪里"，不采信模型/客户端自报的 span）：
 *    - target 只能来自该 finding 在本章 evidence 的逐字引文（trim 后）；
 *    - 必须在 baseText **唯一出现**（多处出现 = 无法唯一定位 → 拒绝该 target）；
 *    - 长度 ≤ 5000 字；不得等于整章原文；同一 finding 内重复/互相重叠的引文只保留一条；
 *    - 与 must_keep 的逐字出现区间重叠的 target 直接拒绝（must_keep 是硬保护）。
 *    authorization = { authorized: { [findingId]: targets }, protected: must_keep 区间 }，
 *    其中每个 target 的 allowed_ops 固定为 ['replace','delete']（不做 insert）。
 * 3) 调 `public/revision-patch.js` 的 runRevisionPipeline（UMD，动态 import；
 *    expectedSchemaVersion:2、allowLegacy:false、selectedIssueIds:[findingId]）。它会校验：
 *    patch.original 与授权跨度逐字相等、issue_ids 在已选集合、patch 落在授权表登记的 span/原文上、
 *    同组原子化、跨度不重叠、安全门禁（NovelPatchSafety.gatePatches）与组合核验。
 * 4) 写库资格（**全部满足才允许写**，否则返回 blocked/unresolved/errors，调用方 409/422）：
 *    `rp.ok === true && rp.verified === true && rp.unresolved.length === 0 && 覆盖表全部 patched
 *     && rp.safety_blocked !== true && rp.safety_available !== false`。
 * 5) 修后复核（任一不过 → 不写库）：
 *    - 数字 token 对比（复用 ai/editing/ai-flavor.mjs 的 compareNumbers）：数字不得缺失/新增/改值；
 *    - must_keep 硬保护：baseText 中逐字出现的每条项，修后出现次数不得减少；
 *    - do_not_add：每条禁止新增项在修后正文的出现次数不得多于修前；
 *    - 注入的 deps.scanRedlines / continuityCheck / qualityCheck（复跑红线/连续性/确定性质量门禁）：
 *      红线 legacy 数不得增加、连续性 critical 数不得增加、质量门禁修后必须 ok。
 * 6) 落库表示（2026-12-22 CR-03 修复）：以**当前存储 HTML（baseRaw）**为底，用 htmlToPlain 的
 *    位置映射把每个授权补丁只替换到对应的原始 HTML 区间，未授权区域的标签/属性/空白逐字节不变
 *    （不再把整章纯文本重新包装成每行 <p>，避免丢掉 h2/strong/em/br 等格式）；替换文本转义后
 *    换行写为 <br>，最后仍要求 `htmlToPlain(storedHtml) === updatedText`，否则拒绝写库。
 *    receipt 记录 `revision_of / before_sha256 / after_sha256 / before_stored_sha256 / stored_sha256 /
 *    base_hash / snapshot_id / audit_hash / content_hash / finding_id / chapter_id`。
 *    其中 `before_sha256/after_sha256` 是**纯文本**的 sha256，`stored_sha256` 是落库 HTML 的
 *    sha256（导出 hash 链用它对当前 rawContent 做比对）。
 * 7) 两阶段 API：
 *    - `planBookAuditRepair(input)`：只做校验与候选生成（用于修复预览 plan:true），不写任何东西；
 *    - `applyBookAuditRepair(input, io)`：先 plan，ok 后再做 CAS（`io.readCurrentRawContent()` 的
 *      sha256 必须等于 `expectedStoredSha256`，并发修改 → `BOOK_AUDIT_REPAIR_CAS_MISMATCH`），
 *      通过后才调用 `io.write(plan)`；plan 不 ok 或 CAS 冲突时绝不调用 write。
 *
 * ── 边界：不做的事 ─────────────────────────────────────────────────────────
 * 不调用模型、不发网络请求、不写数据库/文件、不生成整章重写、不改 finding/正典；
 * 不把 author_decide 的正典选择自动化（必须由作者先在 decision 端点明确选择后，再提交补丁）。
 */
import { createHash } from 'node:crypto'
import { compareNumbers } from '../../editing/ai-flavor.mjs'
import { htmlToPlain } from '../../../text-utils.js'

export const BOOK_AUDIT_REPAIR_PROTOCOL_VERSION = 2
export const BOOK_AUDIT_REPAIR_MAX_TARGET_CHARS = 5000
export const BOOK_AUDIT_REPAIR_DECISIONS = Object.freeze(['keep', 'fix', 'defer', 'author_decision'])
export const BOOK_AUDIT_REPAIR_ERROR_CODES = Object.freeze({
  HASH_MISMATCH: 'BOOK_AUDIT_REPAIR_HASH_MISMATCH',
  PAYLOAD_INVALID: 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID',
  TARGET_REJECTED: 'BOOK_AUDIT_REPAIR_TARGET_REJECTED',
  PIPELINE_FAILED: 'BOOK_AUDIT_REPAIR_PIPELINE_FAILED',
  SAFETY_BLOCKED: 'BOOK_AUDIT_REPAIR_SAFETY_BLOCKED',
  UNRESOLVED: 'BOOK_AUDIT_REPAIR_UNRESOLVED',
  NOT_VERIFIED: 'BOOK_AUDIT_REPAIR_NOT_VERIFIED',
  NUMBER_CHANGED: 'BOOK_AUDIT_REPAIR_NUMBER_CHANGED',
  MUST_KEEP_VIOLATED: 'BOOK_AUDIT_REPAIR_MUST_KEEP_VIOLATED',
  DO_NOT_ADD_VIOLATED: 'BOOK_AUDIT_REPAIR_DO_NOT_ADD_VIOLATED',
  GATE_FAILED: 'BOOK_AUDIT_REPAIR_GATE_FAILED',
  EMPTY_RESULT: 'BOOK_AUDIT_REPAIR_EMPTY_RESULT',
  STORED_HTML_MISMATCH: 'BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH',
  CAS_MISMATCH: 'BOOK_AUDIT_REPAIR_CAS_MISMATCH',
  WRITE_FAILED: 'BOOK_AUDIT_REPAIR_WRITE_FAILED',
  ENGINE_UNAVAILABLE: 'BOOK_AUDIT_REPAIR_ENGINE_UNAVAILABLE',
})

export class BookAuditRepairError extends Error {
  constructor(code, message, detail = null) {
    super(message || code)
    this.name = 'BookAuditRepairError'
    this.code = code
    this.detail = detail
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex')
}

function countOccurrences(text, needle) {
  const s = String(text == null ? '' : text)
  const n = String(needle == null ? '' : needle)
  if (!n) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = s.indexOf(n, from)
    if (index < 0) break
    count += 1
    from = index + n.length
  }
  return count
}

function paragraphIndexAt(text, offset) {
  const before = text.slice(0, Math.max(0, Number(offset) || 0))
  // 与 revision-patch 的段落切分（2+ 换行）同口径，仅用于展示/审计字段。
  return before.split(/\n{2,}/).length - 1
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 纯文本 → 落库编辑器 HTML（每行一个 <p>，空行保留为空 <p>）。
 * 为什么不是 server.js 的 textToHtml（按 \n{2,} 分段）：这里要保证
 * `htmlToPlain(plainToStoredHtml(text)) === text` 对单换行与双换行都逐字成立，
 * 否则修复后的正文经 plainText 回读会与 updatedText 不同（导出/再审读哈希链断裂）。
 */
export function plainToStoredHtml(text) {
  const s = String(text == null ? '' : text)
  if (!s.trim()) return ''
  return s.split('\n').map((line) => `<p>${escapeHtml(line)}</p>`).join('')
}

/**
 * 按 text-utils.js htmlToPlain 的同一套变换把 HTML 转成「字符 → 原 HTML 区间」单元表，
 * 使局部修订能把 pure-text 偏移精确映射回原始 HTML 区间，只改授权片段、其余字节不变。
 * 若实现与 htmlToPlain 产生任何漂移（plain !== htmlToPlain(raw)），调用方 fail-closed 拒绝写库。
 */
function applyUnitRegex(units, re, replacer) {
  const text = units.map((u) => u.ch).join('')
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  const matches = []
  let m
  while ((m = rx.exec(text))) {
    matches.push({ index: m.index, length: m[0].length, text: m[0] })
    if (m[0].length === 0) rx.lastIndex += 1
  }
  if (!matches.length) return units
  const out = []
  let pos = 0
  for (const mt of matches) {
    for (let i = pos; i < mt.index; i += 1) out.push(units[i])
    const seg = units.slice(mt.index, mt.index + mt.length)
    const s = seg.length ? seg[0].s : (units[mt.index - 1] ? units[mt.index - 1].e : 0)
    const e = seg.length ? seg[seg.length - 1].e : s
    const replacement = replacer(mt.text, seg, s, e)
    if (Array.isArray(replacement)) out.push(...replacement)
    else if (replacement) out.push(replacement)
    pos = mt.index + mt.length
  }
  for (let i = pos; i < units.length; i += 1) out.push(units[i])
  return out
}

export function mapHtmlPlainUnits(rawHtml) {
  const raw = String(rawHtml == null ? '' : rawHtml)
  let units = []
  for (let i = 0; i < raw.length; i += 1) units.push({ ch: raw[i], s: i, e: i + 1 })
  const one = (ch) => (text, seg, s, e) => ({ ch, s, e })
  const remove = () => () => null
  units = applyUnitRegex(units, /<script[\s\S]*?<\/script>/gi, one(' '))
  units = applyUnitRegex(units, /<style[\s\S]*?<\/style>/gi, one(' '))
  units = applyUnitRegex(units, /<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, one('\n'))
  units = applyUnitRegex(units, /<br\s*\/?>/gi, one('\n'))
  units = applyUnitRegex(units, /<[^>]*>/g, remove())
  units = applyUnitRegex(units, /&nbsp;/g, one(' '))
  units = applyUnitRegex(units, /&amp;/g, one('&'))
  units = applyUnitRegex(units, /&lt;/g, one('<'))
  units = applyUnitRegex(units, /&gt;/g, one('>'))
  units = applyUnitRegex(units, /&quot;/g, one('"'))
  units = applyUnitRegex(units, /&#39;/g, one("'"))
  // [ \t]+\n → \n：保留换行字符，但源码区间覆盖被删掉的前导空白，映射边界完整。
  units = applyUnitRegex(units, /[ \t]+\n/g, (text, seg, s, e) => ({ ch: '\n', s, e }))
  // [ \t]+ → ' '：连续空白折叠为一个空格单元，区间覆盖整段空白。
  units = applyUnitRegex(units, /[ \t]+/g, (text, seg, s, e) => ({ ch: ' ', s, e }))
  // \n{3,} → \n\n：第二个换行单元区间覆盖第 2..N 个换行，边界替换时不会漏掉中间标签。
  units = applyUnitRegex(units, /\n{3,}/g, (text, seg) => [seg[0], { ch: '\n', s: seg[1].s, e: seg[seg.length - 1].e }])
  // /\s/ 与 JS String.trim 同口径
  let head = 0
  while (head < units.length && /\s/.test(units[head].ch)) head += 1
  let tail = units.length
  while (tail > head && /\s/.test(units[tail - 1].ch)) tail -= 1
  units = units.slice(head, tail)
  const plain = units.map((u) => u.ch).join('')
  return { plain, units }
}

function storedReplacementHtml(text) {
  return escapeHtml(text).replace(/\n/g, '<br>')
}

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])

/** 找到标签结束的 '>'（跳过属性值里的引号内容）；找不到返回 -1。 */
function findHtmlTagEnd(raw, from) {
  let quote = ''
  for (let i = from; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

/**
 * 检查常见编辑器 HTML 的标签配对/嵌套是否平衡。只在补丁碰到标签边界时作为写前门禁使用：
 * 允许“删除整段”这类跨边界但结果仍结构完好的替换，拦截会产生孤立闭合标签或未闭合标签的替换。
 */
export function isBalancedStoredHtml(rawHtml) {
  const raw = String(rawHtml == null ? '' : rawHtml)
  const stack = []
  let i = 0
  while (i < raw.length) {
    const lt = raw.indexOf('<', i)
    if (lt < 0) break
    if (raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4)
      if (end < 0) return false
      i = end + 3
      continue
    }
    if (raw[lt + 1] === '!' || raw[lt + 1] === '?') {
      const end = raw.indexOf('>', lt + 2)
      if (end < 0) return false
      i = end + 1
      continue
    }
    const end = findHtmlTagEnd(raw, lt + 1)
    if (end < 0) return false
    const inner = raw.slice(lt + 1, end).trim()
    i = end + 1
    if (!inner) continue
    if (inner[0] === '/') {
      const m = /^\/\s*([a-zA-Z][\w:-]*)\s*$/.exec(inner)
      if (!m) return false
      const name = m[1].toLowerCase()
      if (HTML_VOID_TAGS.has(name)) return false
      if (!stack.length || stack[stack.length - 1] !== name) return false
      stack.pop()
      continue
    }
    const m = /^([a-zA-Z][\w:-]*)([\s\S]*)$/.exec(inner)
    if (!m) return false
    const name = m[1].toLowerCase()
    const rest = m[2]
    if (rest.trim().endsWith('/') || HTML_VOID_TAGS.has(name)) continue
    if (name === 'script' || name === 'style') {
      const close = new RegExp(`</\\s*${name}\\s*>`, 'i')
      const tail = raw.slice(i)
      const hit = close.exec(tail)
      if (!hit) return false
      i += hit.index + hit[0].length
      continue
    }
    stack.push(name)
  }
  return stack.length === 0
}

/**
 * 用 baseRaw 原始 HTML 为底、应用补丁的纯文本区间 [start,end) 只替换对应原始区间；
 * 未授权区域逐字节保留。失败返回 { ok:false, code }（调用方 fail-closed）。
 */
export function spliceStoredHtmlForRepair(baseRaw, baseText, applied) {
  const raw = String(baseRaw == null ? '' : baseRaw)
  const text = String(baseText == null ? '' : baseText)
  const map = mapHtmlPlainUnits(raw)
  if (map.plain !== text || map.plain !== htmlToPlain(raw)) {
    return { ok: false, code: 'map_mismatch', message: 'baseRaw 的纯文本映射与 baseText/htmlToPlain 不一致：拒绝整章重建' }
  }
  const list = (Array.isArray(applied) ? applied : []).map((a) => ({
    start: Number(a && a.start), end: Number(a && a.end),
    replacement: String(a && a.replacement != null ? a.replacement : ''),
  }))
  if (!list.length) return { ok: false, code: 'no_patches', message: '没有可应用的补丁区间' }
  list.sort((a, b) => a.start - b.start || a.end - b.end)
  let html = ''
  let rawCursor = 0
  let plainCursor = 0
  let touchedTags = false
  for (const p of list) {
    if (!Number.isInteger(p.start) || !Number.isInteger(p.end) || p.start < plainCursor
      || p.end > map.units.length || p.end <= p.start) {
      return { ok: false, code: 'bad_range', message: '补丁区间非法或互相重叠：拒绝写库' }
    }
    const first = map.units[p.start]
    const last = map.units[p.end - 1]
    if (!first || !last || first.s < rawCursor) {
      return { ok: false, code: 'overlap', message: '补丁区间与原文 HTML 区间重叠：拒绝写库' }
    }
    if (/[<>]/.test(raw.slice(first.s, last.e))) touchedTags = true
    html += raw.slice(rawCursor, first.s) + storedReplacementHtml(p.replacement)
    rawCursor = last.e
    plainCursor = p.end
  }
  html += raw.slice(rawCursor)
  // 补丁跨过标签边界时，必须保证拼接后的 HTML 标签配对/嵌套仍然平衡（例如整段删除可安全
  // 折叠同标签段落；跨 h2/strong 留下的孤立闭合标签必须 fail-closed）。
  if (touchedTags && !isBalancedStoredHtml(html)) {
    return { ok: false, code: 'tag_imbalance', message: '授权片段跨越 HTML 标签/块边界后标签配对失衡：拒绝写库' }
  }
  return { ok: true, html }
}

/**
 * 章的正文快照（与 public/revision-patch.js `snapshotOf(baseText, { chapter_id, sha256 })` 同形）。
 */
export function snapshotOfChapter(baseText, chapterId, meta = {}) {
  const text = String(baseText == null ? '' : baseText)
  const sha = sha256Hex(text)
  const hash = `sha256:${sha}`
  return {
    schema_version: BOOK_AUDIT_REPAIR_PROTOCOL_VERSION,
    work_id: meta.work_id == null ? '' : String(meta.work_id),
    chapter_id: String(chapterId == null ? '' : chapterId),
    revision: meta.revision == null ? '' : String(meta.revision),
    snapshot_id: String(meta.snapshot_id || `${chapterId == null ? 'ch' : chapterId}@${hash}`),
    body_text: text,
    body_sha256: sha,
    body_hash: hash,
    hash_alg: 'sha256',
    policy_version: String(meta.policy_version || ''),
    style_profile_version: meta.style_profile_version == null ? null : String(meta.style_profile_version),
    normalization_version: 'raw_v1',
    created_at: '',
  }
}

let cachedEngines = null

/**
 * 加载公共 UMD 引擎（public/revision-patch.js + public/patch-safety.js）。
 * 本仓库 package.json 是 type:module，不能 require 取 UMD 导出；照 tests/narrative-repair/harness.mjs
 * 的方式动态 import 到 globalThis 再取 NovelRevisionPatch / NovelPatchSafety。
 * 也支持调用方/测试显式注入 `{ RP, engine }` 覆盖。
 */
export async function loadRevisionPatchEngines(override = null) {
  if (override && override.RP && override.engine) return override
  if (cachedEngines) return cachedEngines
  await import(new URL('../../../public/revision-patch.js', import.meta.url).href)
  await import(new URL('../../../public/patch-safety.js', import.meta.url).href)
  const RP = globalThis.NovelRevisionPatch
  const engine = globalThis.NovelPatchSafety
  if (!RP || typeof RP.runRevisionPipeline !== 'function' || typeof RP.snapshotOf !== 'function') {
    throw new BookAuditRepairError(
      BOOK_AUDIT_REPAIR_ERROR_CODES.ENGINE_UNAVAILABLE,
      'revision-patch.js 未提供 runRevisionPipeline / snapshotOf（UMD 未加载成功）',
    )
  }
  if (!engine || typeof engine.gatePatches !== 'function') {
    throw new BookAuditRepairError(
      BOOK_AUDIT_REPAIR_ERROR_CODES.ENGINE_UNAVAILABLE,
      'patch-safety.js 未提供 gatePatches（UMD 未加载成功）',
    )
  }
  cachedEngines = { RP, engine }
  return cachedEngines
}

/**
 * 重建 Host 授权表：target 只能来自 finding 在本章 evidence 的逐字引文。
 * 规则全部确定性、写死（见文件头 §2）：
 *   · must_keep 在 baseText 中逐字出现的所有区间 → protected（任何重叠 target 被拒）；
 *   · target 唯一出现、≤5000 字、不等于整章、非空；重复/重叠的引文只保留一条；
 *   · 每个 target 授权 op 只有 replace / delete。
 *
 * @returns {{finding_id:string, chapter_id:number, targets:Array, protected:Array, rejected:Array, warnings:Array}}
 */
export function buildRepairTargets({ finding, baseText, chapterId } = {}) {
  const text = String(baseText == null ? '' : baseText)
  const chapterKey = Number(chapterId)
  const findingId = String(finding && finding.id != null ? finding.id : '').trim()
  const out = {
    finding_id: findingId,
    chapter_id: Number.isFinite(chapterKey) ? chapterKey : 0,
    targets: [],
    protected: [],
    rejected: [],
    warnings: [],
  }
  if (!isPlainObject(finding) || !findingId) {
    out.rejected.push({ code: 'FINDING_INVALID', message: 'finding 缺少 id，无法登记授权表' })
    return out
  }
  if (!(chapterKey > 0) || !Number.isFinite(chapterKey)) {
    out.rejected.push({ code: 'CHAPTER_INVALID', message: 'chapter_id 非法' })
    return out
  }
  if (!text) {
    out.rejected.push({ code: 'BASE_EMPTY', message: '当前章正文为空，无可用目标' })
    return out
  }

  // 1) must_keep 硬保护：逐字出现的全部区间（去重后按位置排序）。
  const mustKeep = Array.isArray(finding.must_keep)
    ? finding.must_keep.map((x) => String(x == null ? '' : x).trim()).filter(Boolean)
    : []
  const protectedByKey = new Map()
  for (const item of mustKeep) {
    let from = 0
    for (;;) {
      const at = text.indexOf(item, from)
      if (at < 0) break
      const key = `${at}:${at + item.length}`
      if (!protectedByKey.has(key)) {
        protectedByKey.set(key, {
          span_id: `ba-protect-${protectedByKey.size + 1}`,
          kind: 'protected',
          start: at,
          end: at + item.length,
          text: item,
        })
      }
      from = at + Math.max(1, item.length)
    }
  }
  const protectedRanges = [...protectedByKey.values()].sort((a, b) => a.start - b.start || a.end - b.end)
  out.protected = protectedRanges

  // 2) target 候选：只认该 finding 在本章 evidence 的 trim 后逐字引文。
  const evidence = Array.isArray(finding.evidence) ? finding.evidence : []
  const seenQuotes = new Set()
  const candidates = []
  for (const ev of evidence) {
    if (!isPlainObject(ev)) continue
    if (Number(ev.chapter_id) !== chapterKey) continue
    const quote = typeof ev.quote === 'string' ? ev.quote.trim() : ''
    if (!quote) continue
    if (seenQuotes.has(quote)) {
      out.rejected.push({ code: 'TARGET_DUPLICATE_QUOTE', quote: quote.slice(0, 60), message: '同一引文在本 finding 重复出现：只登记一次' })
      continue
    }
    seenQuotes.add(quote)
    if (quote.length > BOOK_AUDIT_REPAIR_MAX_TARGET_CHARS) {
      out.rejected.push({ code: 'TARGET_TOO_LONG', quote: quote.slice(0, 60), message: `target 超过 ${BOOK_AUDIT_REPAIR_MAX_TARGET_CHARS} 字上限` })
      continue
    }
    if (text === quote) {
      out.rejected.push({ code: 'TARGET_IS_WHOLE_CHAPTER', quote: quote.slice(0, 60), message: 'target 等于整章原文：禁止整章重写' })
      continue
    }
    const first = text.indexOf(quote)
    if (first < 0) {
      out.rejected.push({ code: 'TARGET_NOT_FOUND', quote: quote.slice(0, 60), message: '引文不在当前章正文中：无法锚定（不做模糊定位）' })
      continue
    }
    if (text.indexOf(quote, first + 1) >= 0) {
      out.rejected.push({ code: 'TARGET_AMBIGUOUS', quote: quote.slice(0, 60), message: '引文在正文出现多次：无法唯一定位' })
      continue
    }
    const start = first
    const end = first + quote.length
    const hit = protectedRanges.find((p) => start < p.end && p.start < end)
    if (hit) {
      out.rejected.push({ code: 'TARGET_OVERLAPS_MUST_KEEP', quote: quote.slice(0, 60), message: `target 与 must_keep 硬保护重叠（${hit.span_id}）` })
      continue
    }
    candidates.push({ start, end, text: quote })
  }

  // 3) 去重叠：按起点升序、长者优先；互相重叠的候选只保留第一条，其余记 TARGET_OVERLAP。
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const accepted = []
  for (const c of candidates) {
    if (accepted.some((a) => c.start < a.end && a.start < c.end)) {
      out.rejected.push({ code: 'TARGET_OVERLAP', quote: c.text.slice(0, 60), message: '两条 evidence 引文互相重叠：只保留一条授权 target' })
      continue
    }
    accepted.push(c)
  }
  out.targets = accepted.map((c, index) => ({
    span_id: `ba-${findingId.replace(/[^A-Za-z0-9_-]/g, '_')}-t${index + 1}`,
    kind: 'authorized_fragment',
    start: c.start,
    end: c.end,
    text: c.text,
    paragraph_index: paragraphIndexAt(text, c.start),
    allowed_ops: ['replace', 'delete'],
  }))
  return out
}

function failure(code, errors, extra = {}) {
  return {
    ok: false,
    code,
    errors: Array.isArray(errors) && errors.length ? errors : [{ code, message: code }],
    blocked: Array.isArray(extra.blocked) ? extra.blocked : [],
    unresolved: Array.isArray(extra.unresolved) ? extra.unresolved : [],
    coverage: Array.isArray(extra.coverage) ? extra.coverage : [],
    targets: Array.isArray(extra.targets) ? extra.targets : [],
    rejected_targets: Array.isArray(extra.rejected_targets) ? extra.rejected_targets : [],
    updatedText: typeof extra.updatedText === 'string' ? extra.updatedText : '',
    storedHtml: '',
    applied: Array.isArray(extra.applied) ? extra.applied : [],
    gates: extra.gates || null,
    receipt: null,
  }
}

function normalizeRedlineCounts(raw) {
  if (Array.isArray(raw)) {
    let legacy = 0
    let sourced = 0
    for (const hit of raw) {
      if (!isPlainObject(hit)) continue
      const count = Math.max(0, Number(hit.count) || 1)
      if (hit.sourced === true) sourced += count
      else legacy += count
    }
    return { legacy, sourced, total: legacy + sourced }
  }
  const r = isPlainObject(raw) ? raw : {}
  if (Number.isFinite(Number(r.legacy_total)) || Number.isFinite(Number(r.sourced_total))) {
    const legacy = Math.max(0, Number(r.legacy_total) || 0)
    const sourced = Math.max(0, Number(r.sourced_total) || 0)
    return { legacy, sourced, total: Number.isFinite(Number(r.total)) ? Math.max(0, Number(r.total)) : legacy + sourced }
  }
  if (Array.isArray(r.hits)) return normalizeRedlineCounts(r.hits)
  // 只回 total 不回分项：无法分级时按 legacy 计（fail-closed）。
  const total = Math.max(0, Number(r.total) || 0)
  return { legacy: total, sourced: 0, total }
}

function criticalCountOf(raw) {
  const r = isPlainObject(raw) ? raw : {}
  if (Number.isFinite(Number(r.critical_total))) return Math.max(0, Number(r.critical_total))
  if (Array.isArray(r.findings)) return r.findings.filter((f) => f && f.severity === 'critical').length
  if (Array.isArray(r.critical)) return r.critical.length
  return r.status === 'fail' ? 1 : 0
}

/**
 * 规划一次局部修订（只读校验 + 候选正文 + 复核门禁；不写库）。
 *
 * @param {object} input
 * @param {object} input.finding 审读发现（含 id / evidence / must_keep / do_not_add）
 * @param {string} input.baseText 当前章纯文本（plainText(chapters.content)）
 * @param {number} input.chapterId 章 id（>0）
 * @param {object} input.payload PatchV2 对象：{ schema_version:2, snapshot_id, base_hash, patches, dispositions? }
 * @param {string} [input.expectedStoredSha256] 当前 chapters.content（HTML）的 sha256（写库 CAS 基准）
 * @param {string} [input.revisionOf] 上一份授权回执引用（COMMIT 或上一次 BOOK_AUDIT_REPAIR）
 * @param {string} [input.auditHash] 本次审读 audit_hash（回执审计字段）
 * @param {string} [input.contentHash] 审读时 content_hash（回执审计字段）
 * @param {object} [input.deps] 注入的修后门禁：compareNumbers / scanRedlines({chapterId,text,phase}) /
 *                              continuityCheck({chapterId,text,phase}) / qualityCheck({chapterId,text,phase})
 * @param {{RP:object, engine:object}} [input.engines] 注入 UMD 引擎（测试用；默认动态加载）
 * @returns {Promise<object>}
 */
export async function planBookAuditRepair(input = {}) {
  const opts = isPlainObject(input) ? input : {}
  const baseText = String(opts.baseText == null ? '' : opts.baseText)
  const chapterId = Number(opts.chapterId)
  const finding = isPlainObject(opts.finding) ? opts.finding : null
  const findingId = String(finding && finding.id != null ? finding.id : '').trim()
  if (!finding || !findingId) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.PAYLOAD_INVALID, [{ code: 'finding_invalid', message: '缺少合法的 finding（需含 id/evidence）' }])
  }
  if (!Number.isFinite(chapterId) || chapterId <= 0) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.PAYLOAD_INVALID, [{ code: 'chapter_invalid', message: 'chapter_id 必须是正整数' }])
  }
  if (!baseText.trim()) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.PAYLOAD_INVALID, [{ code: 'base_empty', message: '当前章正文为空，无法做局部修订' }])
  }
  // CR-03：必须以当前存储 HTML 为底做片段级替换。baseRaw 缺省时（纯模块旧调用）用
  // plainToStoredHtml(baseText) 作为等价底稿；提供时必须与 baseText/expectedStoredSha256 逐字一致，
  // 否则拒绝（不猜、不整章重写）。
  const baseRaw = opts.baseRaw === undefined || opts.baseRaw === null ? plainToStoredHtml(baseText) : String(opts.baseRaw)
  if (htmlToPlain(baseRaw) !== baseText) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.STORED_HTML_MISMATCH, [{
      code: 'base_raw_mismatch',
      message: 'baseRaw 的纯文本回读与 baseText 不一致（或包含无法保持不变的 HTML 形态）：拒绝局部修订，未改动正文',
    }])
  }
  if (String(opts.expectedStoredSha256 || '') && sha256Hex(baseRaw) !== String(opts.expectedStoredSha256)) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.STORED_HTML_MISMATCH, [{
      code: 'stored_base_sha_mismatch',
      message: 'baseRaw 的 sha256 与 expectedStoredSha256 不一致：当前章节已变化，拒绝局部修订，未改动正文',
    }])
  }
  const payload = opts.payload
  if (!isPlainObject(payload)) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.PAYLOAD_INVALID, [{ code: 'payload_not_object', message: 'patches 必须是 PatchV2 对象（不接受字符串/数组）' }])
  }

  let engines
  try {
    engines = await loadRevisionPatchEngines(opts.engines || null)
  } catch (e) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.ENGINE_UNAVAILABLE, [{ code: 'engine_unavailable', message: String(e && e.message || e) }])
  }
  const { RP, engine } = engines
  const snapshot = snapshotOfChapter(baseText, chapterId, { work_id: opts.workId })
  // snapshot 与 revision-patch 的 snapshotOf 同形（测试交叉核对；不一致以本地计算为准，避免双份漂移）。
  const reference = typeof RP.snapshotOf === 'function'
    ? RP.snapshotOf(baseText, { chapter_id: chapterId, sha256: sha256Hex })
    : null
  if (reference && (reference.body_hash !== snapshot.body_hash || reference.snapshot_id !== snapshot.snapshot_id)) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.ENGINE_UNAVAILABLE, [{ code: 'snapshot_drift', message: '本地快照与 revision-patch.snapshotOf 口径不一致' }])
  }

  // 2) 绑定快照/哈希：payload 必须显式带与当前快照一致的 snapshot_id 与 base_hash（不猜、不兼容旧稿）。
  const hashErrors = []
  if (Number(payload.schema_version) !== BOOK_AUDIT_REPAIR_PROTOCOL_VERSION) {
    hashErrors.push({ code: 'schema_version_mismatch', message: `payload.schema_version 必须为 ${BOOK_AUDIT_REPAIR_PROTOCOL_VERSION}` })
  }
  if (typeof payload.base_hash !== 'string' || !payload.base_hash) {
    hashErrors.push({ code: 'base_hash_missing', message: 'payload 缺少 base_hash（无法证明补丁针对当前正文快照）' })
  } else if (payload.base_hash !== snapshot.body_hash) {
    hashErrors.push({ code: 'stale_base_hash', message: `payload.base_hash 与当前正文快照不一致（当前 ${snapshot.body_hash}）：源稿已变化，不猜测重定位` })
  }
  if (typeof payload.snapshot_id !== 'string' || !payload.snapshot_id) {
    hashErrors.push({ code: 'snapshot_id_missing', message: 'payload 缺少 snapshot_id' })
  } else if (payload.snapshot_id !== snapshot.snapshot_id) {
    hashErrors.push({ code: 'stale_snapshot', message: `payload.snapshot_id 与当前快照不一致（当前 ${snapshot.snapshot_id}）` })
  }
  if (hashErrors.length) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.HASH_MISMATCH, hashErrors)
  }

  // 3) 重建 Host 授权表。
  const built = buildRepairTargets({ finding, baseText, chapterId })
  if (!built.targets.length) {
    return failure(
      BOOK_AUDIT_REPAIR_ERROR_CODES.TARGET_REJECTED,
      [{ code: 'no_authorized_target', message: `finding ${findingId} 在本章没有可授权的 target：${built.rejected.map((r) => r.code).join(',') || '无证据引文'}` }],
      { rejected_targets: built.rejected },
    )
  }
  const authorization = {
    authorized: { [findingId]: built.targets },
    protected: built.protected,
  }

  // 4) 精确补丁协议 v2 流水线（严格校验 + 安全门禁 + 组合核验）。
  const evidenceQuotes = (Array.isArray(finding.evidence) ? finding.evidence : [])
    .map((ev) => (ev && typeof ev.quote === 'string' ? ev.quote.trim() : ''))
    .filter(Boolean)
  const issueQuotes = [{ id: findingId, quotes: evidenceQuotes }]
  let rp
  try {
    rp = RP.runRevisionPipeline({
      snapshot,
      raw: payload,
      selectedIssueIds: [findingId],
      chapterId,
      engine,
      gateOpts: isPlainObject(opts.gateOpts) ? opts.gateOpts : {},
      authorization,
      expectedSchemaVersion: BOOK_AUDIT_REPAIR_PROTOCOL_VERSION,
      allowLegacy: false,
      issueQuotes,
    })
  } catch (e) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.PIPELINE_FAILED, [{ code: 'pipeline_exception', message: String(e && e.message || e) }], {
      targets: built.targets, rejected_targets: built.rejected,
    })
  }
  const coverage = Array.isArray(rp && rp.coverage) ? rp.coverage : []
  const rpBlocked = Array.isArray(rp && rp.blocked) ? rp.blocked : []
  const rpUnresolved = Array.isArray(rp && rp.unresolved) ? rp.unresolved : []
  const baseExtra = {
    targets: built.targets,
    rejected_targets: built.rejected,
    coverage,
    blocked: [...rpBlocked, ...rpUnresolved],
    unresolved: rpUnresolved,
    updatedText: typeof (rp && rp.text) === 'string' ? rp.text : '',
    applied: Array.isArray(rp && rp.applied) ? rp.applied : [],
  }
  if (!rp || rp.ok !== true) {
    return failure(
      BOOK_AUDIT_REPAIR_ERROR_CODES.PIPELINE_FAILED,
      Array.isArray(rp && rp.errors) && rp.errors.length ? rp.errors : [{ code: String(rp && rp.error_code || 'pipeline_failed'), message: '补丁流水线拒绝执行' }],
      baseExtra,
    )
  }
  const updatedText = baseExtra.updatedText
  const allPatched = coverage.length > 0 && coverage.every((c) => c && String(c.issue_id) === findingId && c.status === 'patched')
  const safetyAvailable = rp.safety_available !== false
  const safetyBlocked = rp.safety_blocked === true || !safetyAvailable || rpBlocked.length > 0
  const verified = rp.verified === true
  const safetyGate = {
    ok: !safetyBlocked && verified,
    available: safetyAvailable,
    blocked: safetyBlocked,
    verified,
    combined_status: String(rp.combined && rp.combined.status || ''),
    safety_findings: Array.isArray(rp.safety_findings) ? rp.safety_findings : [],
  }
  if (!verified || safetyBlocked) {
    const code = safetyBlocked
      ? BOOK_AUDIT_REPAIR_ERROR_CODES.SAFETY_BLOCKED
      : BOOK_AUDIT_REPAIR_ERROR_CODES.NOT_VERIFIED
    return failure(code, [{
      code: 'not_safe_or_not_verified',
      message: safetyBlocked
        ? '安全门禁未通过（或被拦补丁非空 / 门禁不可用）：拒绝写库，未生成可应用候选'
        : '候选未通过组合核验（verified !== true）：拒绝写库',
    }], { ...baseExtra, gates: { safety: safetyGate } })
  }
  if (rpUnresolved.length > 0 || !allPatched) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.UNRESOLVED, [{
      code: 'coverage_unresolved',
      message: !allPatched
        ? '覆盖表并非全部 patched（或缺少 finding 的覆盖记录）：拒绝写库'
        : '存在未完成项（unresolved 非空）：拒绝写库',
    }], { ...baseExtra, gates: { safety: safetyGate } })
  }
  if (!updatedText.trim()) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.EMPTY_RESULT, [{ code: 'empty_result', message: '修复后的正文为空：拒绝写库' }], { ...baseExtra, gates: { safety: safetyGate } })
  }
  if (updatedText === baseText) {
    return failure(BOOK_AUDIT_REPAIR_ERROR_CODES.NOT_VERIFIED, [{ code: 'unchanged', message: '修复后正文与原文逐字相同（没有实际改动）：拒绝写库' }], { ...baseExtra, gates: { safety: safetyGate } })
  }

  // 5) 修后复核门禁（数字 / must_keep / do_not_add / 注入的红线·连续性·质量门禁）。
  const injected = isPlainObject(opts.deps) ? opts.deps : {}
  const numbers = typeof injected.compareNumbers === 'function'
    ? injected.compareNumbers(baseText, updatedText)
    : compareNumbers(baseText, updatedText)
  const numbersGate = { ok: numbers.preserved === true, ...numbers }

  const mustKeepItems = []
  for (const item of Array.isArray(finding.must_keep) ? finding.must_keep : []) {
    const s = String(item == null ? '' : item).trim()
    if (!s) continue
    const before = countOccurrences(baseText, s)
    const after = countOccurrences(updatedText, s)
    mustKeepItems.push({ item: s, before, after, ok: before === 0 || after >= before })
  }
  const mustKeepViolated = mustKeepItems.filter((x) => !x.ok)
  const mustKeepGate = { ok: mustKeepViolated.length === 0, items: mustKeepItems, violated: mustKeepViolated }

  const doNotAddItems = []
  for (const item of Array.isArray(finding.do_not_add) ? finding.do_not_add : []) {
    const s = String(item == null ? '' : item).trim()
    if (!s) continue
    const before = countOccurrences(baseText, s)
    const after = countOccurrences(updatedText, s)
    doNotAddItems.push({ item: s, before, after, ok: after <= before })
  }
  const doNotAddViolated = doNotAddItems.filter((x) => !x.ok)
  const doNotAddGate = { ok: doNotAddViolated.length === 0, items: doNotAddItems, violated: doNotAddViolated }

  const gates = {
    numbers: numbersGate,
    must_keep: mustKeepGate,
    do_not_add: doNotAddGate,
    redlines: { ok: true, skipped: true, before: null, after: null },
    continuity: { ok: true, skipped: true, before: null, after: null },
    quality: { ok: true, skipped: true, before: null, after: null },
    safety: safetyGate,
  }

  const gateErrors = []
  if (!numbersGate.ok) {
    gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.NUMBER_CHANGED, message: '数字 token 发生变化（缺失/新增/改值）：局部修订不得改动数字事实' })
  }
  if (!mustKeepGate.ok) {
    gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.MUST_KEEP_VIOLATED, message: `must_keep 硬保护被破坏：${mustKeepViolated.map((x) => x.item).join('；')}` })
  }
  if (!doNotAddGate.ok) {
    gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.DO_NOT_ADD_VIOLATED, message: `新增了 do_not_add 禁止的内容：${doNotAddViolated.map((x) => x.item).join('；')}` })
  }
  // 注入门禁：红线 / 连续性 / 确定性质量。
  if (typeof injected.scanRedlines === 'function') {
    try {
      const before = normalizeRedlineCounts(await injected.scanRedlines({ chapterId, text: baseText, phase: 'before' }))
      const after = normalizeRedlineCounts(await injected.scanRedlines({ chapterId, text: updatedText, phase: 'after' }))
      const ok = after.legacy <= before.legacy
      gates.redlines = { ok, skipped: false, before, after }
      if (!ok) gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: `红线 legacy 命中增加（${before.legacy} → ${after.legacy}）` })
    } catch (e) {
      gates.redlines = { ok: false, skipped: false, before: null, after: null, error: String(e && e.message || e) }
      gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: `红线复核执行失败：${String(e && e.message || e)}` })
    }
  }
  if (typeof injected.continuityCheck === 'function') {
    try {
      const rawBefore = await injected.continuityCheck({ chapterId, text: baseText, phase: 'before' })
      const rawAfter = await injected.continuityCheck({ chapterId, text: updatedText, phase: 'after' })
      const before = { critical: criticalCountOf(rawBefore), status: String(rawBefore && rawBefore.status || '') || (isPlainObject(rawBefore) ? 'unknown' : '') }
      const after = { critical: criticalCountOf(rawAfter), status: String(rawAfter && rawAfter.status || '') || (isPlainObject(rawAfter) ? 'unknown' : '') }
      // fail-closed：修后连续性门禁不可用（unknown）不得当作通过；critical 数不得增加。
      const ok = after.status !== 'unknown' && after.critical <= before.critical && !(after.status === 'fail' && before.status !== 'fail')
      gates.continuity = { ok, skipped: false, before, after }
      if (!ok) gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: `连续性复核未通过（${before.critical} → ${after.critical}${after.status === 'unknown' ? '；门禁不可用 unknown' : ''}）` })
    } catch (e) {
      gates.continuity = { ok: false, skipped: false, before: null, after: null, error: String(e && e.message || e) }
      gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: `连续性复核执行失败：${String(e && e.message || e)}` })
    }
  }
  if (typeof injected.qualityCheck === 'function') {
    try {
      const rawBefore = await injected.qualityCheck({ chapterId, text: baseText, phase: 'before' })
      const rawAfter = await injected.qualityCheck({ chapterId, text: updatedText, phase: 'after' })
      const before = { ok: rawBefore && rawBefore.ok === true, issues: Array.isArray(rawBefore && rawBefore.issues) ? rawBefore.issues.length : 0 }
      const after = { ok: rawAfter && rawAfter.ok === true, issues: Array.isArray(rawAfter && rawAfter.issues) ? rawAfter.issues.length : 0 }
      const ok = after.ok === true
      gates.quality = { ok, skipped: false, before, after }
      if (!ok) gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: '确定性质量门禁修后未通过' })
    } catch (e) {
      gates.quality = { ok: false, skipped: false, before: null, after: null, error: String(e && e.message || e) }
      gateErrors.push({ code: BOOK_AUDIT_REPAIR_ERROR_CODES.GATE_FAILED, message: `质量门禁复核执行失败：${String(e && e.message || e)}` })
    }
  }

  if (gateErrors.length) {
    return failure(gateErrors[0].code, gateErrors, { ...baseExtra, gates })
  }

  // 6) 落库 HTML：以 baseRaw 为底只替换授权片段（未授权 HTML 字节不变）+ 回读校验 + 回执。
  const spliced = spliceStoredHtmlForRepair(baseRaw, baseText, baseExtra.applied)
  if (!spliced.ok) {
    return failure(
      BOOK_AUDIT_REPAIR_ERROR_CODES.STORED_HTML_MISMATCH,
      [{ code: 'stored_html_splice_failed', message: `局部修订无法在原始 HTML 上安全替换（${spliced.code}：${spliced.message}）：拒绝写库` }],
      { ...baseExtra, gates },
    )
  }
  const storedHtml = spliced.html
  if (htmlToPlain(storedHtml) !== updatedText) {
    return failure(
      BOOK_AUDIT_REPAIR_ERROR_CODES.STORED_HTML_MISMATCH,
      [{ code: 'stored_html_roundtrip', message: '局部替换后的 HTML 无法逐字回读为 updatedText：拒绝写库（避免导出/再审读哈希链断裂）' }],
      { ...baseExtra, gates },
    )
  }
  const receipt = {
    protocol_version: BOOK_AUDIT_REPAIR_PROTOCOL_VERSION,
    kind: 'BOOK_AUDIT_REPAIR',
    finding_id: findingId,
    chapter_id: chapterId,
    revision_of: String(opts.revisionOf == null ? '' : opts.revisionOf),
    before_sha256: sha256Hex(baseText),
    after_sha256: sha256Hex(updatedText),
    before_stored_sha256: String(opts.expectedStoredSha256 == null ? '' : opts.expectedStoredSha256),
    stored_sha256: sha256Hex(storedHtml),
    base_hash: snapshot.body_hash,
    snapshot_id: snapshot.snapshot_id,
    audit_hash: String(opts.auditHash == null ? '' : opts.auditHash),
    content_hash: String(opts.contentHash == null ? '' : opts.contentHash),
    applied_count: baseExtra.applied.length,
  }
  return {
    ok: true,
    code: '',
    errors: [],
    blocked: [],
    unresolved: [],
    coverage,
    targets: built.targets,
    rejected_targets: built.rejected,
    updatedText,
    storedHtml,
    applied: baseExtra.applied,
    gates,
    receipt,
  }
}

/**
 * 执行一次局部修订（写库前的 CAS + 调用方提供的 io.write）。
 * 只有 plan.ok === true 且 CAS 通过才会调用 io.write；失败绝不写库。
 *
 * @param {object} input 与 planBookAuditRepair 相同，另需 expectedStoredSha256（当前 chapters.content 的 sha256）
 * @param {{readCurrentRawContent:Function, write:Function}} io
 *   readCurrentRawContent(): 字符串 —— **写库前重读**当前章 rawContent（HTML）；
 *   write(plan): 在调用方事务内完成 版本备份 + 正文更新 + 回执/步骤/决策落库（必须自行再做一次 CAS）。
 */
export async function applyBookAuditRepair(input = {}, io = {}) {
  const plan = await planBookAuditRepair(input)
  if (!plan.ok) return { ...plan, cas: { ok: false, skipped: true } }
  const expectedStored = String(input && input.expectedStoredSha256 != null ? input.expectedStoredSha256 : '')
  if (!expectedStored || typeof io.readCurrentRawContent !== 'function' || typeof io.write !== 'function') {
    const code = BOOK_AUDIT_REPAIR_ERROR_CODES.CAS_MISMATCH
    return {
      ...plan,
      ok: false,
      code,
      errors: [{ code: 'cas_unavailable', message: '缺少 expectedStoredSha256 或 CAS 读写接口：拒绝写库' }],
      blocked: [...plan.blocked, { code, reason: 'CAS 基准/接口缺失' }],
      receipt: null,
      cas: { ok: false, skipped: false },
    }
  }
  const rawNow = io.readCurrentRawContent()
  const currentRaw = String(rawNow == null ? '' : rawNow)
  if (sha256Hex(currentRaw) !== expectedStored) {
    const code = BOOK_AUDIT_REPAIR_ERROR_CODES.CAS_MISMATCH
    return {
      ...plan,
      ok: false,
      code,
      errors: [{ code: 'stale_content', message: '写库前重读当前章内容 sha256 与 base 不一致（并发修改）：拒绝写库，未改动任何内容' }],
      blocked: [...plan.blocked, { code, reason: 'CAS 冲突：当前正文已不是本次修订基于的版本' }],
      receipt: null,
      cas: { ok: false, skipped: false },
    }
  }
  let written
  try {
    written = await io.write({ ...plan, findingId: String(input?.finding?.id || ''), expectedStoredSha256: expectedStored })
  } catch (e) {
    const code = String(e && e.code && e.code.startsWith('BOOK_AUDIT_REPAIR_') ? e.code : BOOK_AUDIT_REPAIR_ERROR_CODES.WRITE_FAILED)
    return {
      ...plan,
      ok: false,
      code,
      errors: [{ code: 'write_failed', message: String(e && e.message || e) }],
      blocked: [...plan.blocked, { code, reason: String(e && e.message || e) }],
      receipt: null,
      cas: { ok: false, skipped: false },
    }
  }
  const receipt = written && isPlainObject(written) && written.receipt ? written.receipt : plan.receipt
  return { ...plan, ok: true, cas: { ok: true, skipped: false }, written: written && isPlainObject(written) ? written : null, receipt }
}
