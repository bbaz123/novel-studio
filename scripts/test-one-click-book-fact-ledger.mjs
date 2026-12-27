#!/usr/bin/env node
/**
 * 一键成书 · 事实账本（P0-1）离线验收（零计费、零网络、零模型调用、零服务启动）。
 *
 * 覆盖任务卡与方案 §5 P0-1 / §7：
 *   1) extractLedgerCandidates 确定性命中：数量+量词、位置枚举、名称字数、称法别名、
 *      规则触发→效果、位置状态转移、笔锋方向；只产候选、不改入参；
 *   2) normalizeLedgerEntries：证据必须唯一命中正文（重算 offset）；不唯一/缺失/无正文 →
 *      pending_author（不生效）；形状非法 → dropped；pending_author 不被静默提升；
 *   3) F001 三楔 / F003 名字字数 / F004 敲击因果 / F006 称法 / F008 笔锋方向夹具：
 *      checkFactsAgainstLedger 命中冲突（含 code/引文/账本证据），正常文本不误报；
 *      diffLedger 报冲突只作线索；相反新规则入 pending_author 不直接生效；
 *   4) mergeLedger：同物/别名合并、同值去重、可变状态跨章 supersede（历史保留）、
 *      不可变事实冲突不静默覆盖；pending_author 不参与核对/注入；
 *   5) formatFactBlock：只含 effective、≤maxChars 硬上限（800/1200 与预算钳制）、空集返回空串；
 *   6) checkFactsAgainstLedger：修后数字核对复用 ai-flavor.compareNumbers；语义项标记需 LLM 复核；
 *   7) fact-ledger-store：在临时目录用 db.js 真实迁移建库后验证读写/upsert/替换/状态/
 *      作用域隔离/事务内调用（模拟 commit.mjs 的 withTx），且不写 story_prop_states 等表。
 *
 * 自造最小夹具（不依赖真实作品/数据库/网络）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import * as ledger from '../ai/one-click-book/autopilot/fact-ledger.mjs'
import * as ledgerStore from '../ai/one-click-book/autopilot/fact-ledger-store.mjs'
import { commitDigest } from '../ai/one-click-book/autopilot/commit.mjs'
import { compareNumbers } from '../ai/editing/ai-flavor.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MODULE_PATH = path.join(ROOT, 'ai', 'one-click-book', 'autopilot', 'fact-ledger.mjs')
const STORE_PATH = path.join(ROOT, 'ai', 'one-click-book', 'autopilot', 'fact-ledger-store.mjs')
const DB_SOURCE = fs.readFileSync(path.join(ROOT, 'db.js'), 'utf8')

const NOW = '2026-12-22T00:00:00.000Z'

// ── 断言计数与用例队列 ──────────────────────────────────────────────────────
let assertions = 0
const cases = []
const test = (name, fn) => cases.push({ name, fn })
const ok = (cond, message = '断言失败') => { assertions += 1; assert.ok(cond, message) }
const eq = (actual, expected, message = '值不相等') => { assertions += 1; assert.equal(actual, expected, message) }
const deq = (actual, expected, message = '结构不相等') => { assertions += 1; assert.deepEqual(actual, expected, message) }
const throwsCode = (fn, code, reason, message = '调用') => {
  assertions += 1
  let caught = null
  try { fn() } catch (e) { caught = e }
  assert.ok(caught, `${message} 应当抛错（code=${code}），但未抛错`)
  assert.equal(caught.code, code, `${message} 错误码`)
  if (reason) assert.equal(caught?.detail?.reason, reason, `${message} 错误原因 detail.reason`)
  return caught
}
const clone = (value) => JSON.parse(JSON.stringify(value))
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}
const countOccurrences = (body, quote) => {
  let n = 0
  for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + 1)) n += 1
  return n
}

// ── 自造最小夹具 ────────────────────────────────────────────────────────────
const CH401 = '三根铁楔。底下、侧面、顶梁各一根。这枚丑时铜印背面錾着三个字，末端收笔的位置左下挑锋。这枚丑时铜印，他们都叫它‘丑时印’。子时纸签是黄纸做的。'
const CH402 = '顶梁那根铁楔从土里脱了出来，底部那根也被拔掉了，只剩侧面那根还钉在原处。娄七娘说：我敲三下，规矩正一正，冻土退半尺。'
const CH403 = '刻字铁楔楔帽上錾着四个字。桌上还剩两枚符纸。官差清点过，只剩两枚时辰印。'
const CHAPTERS = [
  { chapter_id: 401, text: CH401 },
  { chapter_id: 402, text: CH402 },
  { chapter_id: 403, text: CH403 },
]
// 手工声明的称法正名（模型/作者可产出同形条目；按 normalize 的证据规则核验）
const MANUAL_ENTRIES = [
  { kind: 'naming', subject: '子时纸签', attribute: 'canonical', value: '子时纸签', chapter_id: 401, evidence: { quote: '子时纸签是黄纸做的。', offset: 0 }, status: 'effective', updated_at: NOW },
]
const EXTRACTED = ledger.extractLedgerCandidates(CHAPTERS, { now: NOW })
const NORMALIZED = ledger.normalizeLedgerEntries([...EXTRACTED.candidates, ...MANUAL_ENTRIES], { chapters: CHAPTERS, now: NOW })
const MERGED = ledger.mergeLedger([], NORMALIZED.entries, { now: NOW })
const BASE_ENTRIES = MERGED.entries
const entryOf = (entries, subject, attribute, status = 'effective') => entries.find((e) => e.subject === subject && e.attribute === attribute && e.status === status)
const conflictsOf = (result, subtype) => result.conflicts.filter((c) => c.subtype === subtype)

// ── 用例 ────────────────────────────────────────────────────────────────────
test('模块静态纪律：fact-ledger.mjs 是零依赖纯函数模块（无 fs/网络/DB/子进程 import）', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8')
  const imports = [...src.matchAll(/^import\s+[^;]+?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  deq(imports, ['../../editing/ai-flavor.mjs'], 'fact-ledger.mjs 只允许 import ai/editing/ai-flavor.mjs（复用 compareNumbers）')
  ok(!/from\s+['"](?:node:)?(?:fs|http|https|net|tls|child_process|sqlite|os|path)['"]/.test(src), '不得 import 文件/网络/DB/子进程模块')
  ok(!/\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/.test(src), '不得发起网络请求')
  for (const name of ['extractLedgerCandidates', 'normalizeLedgerEntries', 'diffLedger', 'mergeLedger', 'formatFactBlock', 'checkFactsAgainstLedger', 'factEntryId', 'effectiveEntries', 'isEffectiveEntry', 'FactLedgerError']) {
    eq(typeof ledger[name], 'function', `导出 ${name}`)
  }
  eq(ledger.FACT_LEDGER_VERSION, '1.0.0')
  deq([...ledger.FACT_LEDGER_KINDS], ['item', 'rule', 'naming', 'space', 'promise'])
  deq([...ledger.FACT_LEDGER_STATUSES], ['effective', 'superseded', 'pending_author'])
  eq(ledger.FACT_LEDGER_MAX_BLOCK_CHARS, 1200)
  eq(ledger.factEntryId('item', '铁楔', 'count'), 'fl:item:铁楔:count')
  ok(fs.readFileSync(STORE_PATH, 'utf8').includes('ocb_fact_ledger'), 'store 模块使用 ocb_fact_ledger 表')
})

test('extractLedgerCandidates：数量+量词与位置枚举（F001）', () => {
  const count = EXTRACTED.candidates.find((c) => c.subject === '铁楔' && c.attribute === 'count' && c.chapter_id === 401)
  ok(count, '应抽到 铁楔.count=3')
  eq(count.value, 3)
  eq(count.id, 'fl:item:铁楔:count')
  eq(count.status, 'effective')
  eq(count.evidence.quote, '三根铁楔。')
  eq(CH401.slice(count.evidence.offset, count.evidence.offset + count.evidence.quote.length), count.evidence.quote)
  eq(countOccurrences(CH401, count.evidence.quote), 1)
  const positions = EXTRACTED.candidates.find((c) => c.subject === '铁楔' && c.attribute === 'positions')
  ok(positions, '应抽到 铁楔.positions')
  deq(positions.value, ['底下', '侧面', '顶梁'])
  for (const loc of ['底下', '侧面', '顶梁']) {
    const state = EXTRACTED.candidates.find((c) => c.subject === '铁楔' && c.attribute === `position:${loc}` && c.chapter_id === 401)
    ok(state, `应抽到 position:${loc}=原位`)
    eq(state.value, '原位')
    eq(state.evidence.quote, '底下、侧面、顶梁各一根。')
  }
  ok(EXTRACTED.stats.patterns.quantity >= 3, 'stats.quantity 计数')
  ok(EXTRACTED.stats.patterns.position_enum >= 4, 'stats.position_enum 计数')
})

test('extractLedgerCandidates：名称字数 / 称法别名 / 规则触发→效果 / 位置转移 / 笔锋方向', () => {
  const seal = EXTRACTED.candidates.find((c) => c.subject === '丑时铜印' && c.attribute === 'name_char_count')
  ok(seal, '应抽到 丑时铜印 字数')
  eq(seal.value, 3)
  eq(seal.evidence.quote, '这枚丑时铜印背面錾着三个字，末端收笔的位置左下挑锋。')
  const wedge = EXTRACTED.candidates.find((c) => c.subject === '刻字铁楔' && c.attribute === 'name_char_count')
  ok(wedge, '应抽到 刻字铁楔 字数')
  eq(wedge.value, 4)
  eq(wedge.chapter_id, 403)

  const alias = EXTRACTED.candidates.find((c) => c.kind === 'naming' && c.attribute === 'alias')
  ok(alias, '应抽到称法别名')
  eq(alias.subject, '丑时铜印')
  eq(alias.value, '丑时印')

  const rule = EXTRACTED.candidates.find((c) => c.kind === 'rule' && c.attribute === 'effect')
  ok(rule, '应抽到规则触发→效果')
  eq(rule.subject, '敲三下')
  ok(rule.value.includes('冻土退半尺'), '规则效果文本包含"冻土退半尺"')
  eq(rule.chapter_id, 402)

  const topBeam = EXTRACTED.candidates.find((c) => c.subject === '铁楔' && c.attribute === 'position:顶梁' && c.chapter_id === 402)
  const bottom = EXTRACTED.candidates.find((c) => c.subject === '铁楔' && c.attribute === 'position:底部' && c.chapter_id === 402)
  ok(topBeam && topBeam.value === '已拔除', '顶梁位置转移应抽到 已拔除')
  ok(bottom && bottom.value === '已拔除', '底部位置转移应抽到 已拔除')
  ok(!EXTRACTED.candidates.some((c) => c.subject === '铁楔' && c.attribute === 'position:侧面' && c.chapter_id === 402 && c.value === '已拔除'), '侧面仍原位，不得错抽成已拔除')

  const dir = EXTRACTED.candidates.find((c) => c.subject === '丑时铜印' && c.attribute === 'brush_direction')
  ok(dir, '应抽到笔锋方向')
  eq(dir.value, '左下')

  const paperCount = EXTRACTED.candidates.find((c) => c.subject === '符纸' && c.attribute === 'count')
  ok(paperCount && paperCount.value === 2, '符纸 count=2')
  const hourSealCount = EXTRACTED.candidates.find((c) => c.subject === '时辰印' && c.attribute === 'count')
  ok(hourSealCount && hourSealCount.value === 2, '时辰印 count=2')
  ok(!EXTRACTED.candidates.some((c) => c.attribute === 'count' && c.value === 4 && c.subject === '丑时铜印'), '「四个字」不得误抽成数量')

  // 每条候选的证据都必须唯一命中本章正文
  for (const c of EXTRACTED.candidates) {
    const body = CHAPTERS.find((ch) => ch.chapter_id === c.chapter_id).text
    eq(countOccurrences(body, c.evidence.quote), 1, `候选 ${c.id} 证据应唯一命中`)
    eq(body.slice(c.evidence.offset, c.evidence.offset + c.evidence.quote.length), c.evidence.quote)
  }
})

test('extractLedgerCandidates：动作对象「表冠」不混进规则效果，跨章同义表述不误报冲突', () => {
  const a = [{ chapter_id: 601, text: '他按了一次表冠，没响。' }]
  const b = [{ chapter_id: 602, text: '他把内盖按回去，内圈扣紧，捏着表冠，按了一次，没响。' }]
  const ca = ledger.extractLedgerCandidates(a, { now: NOW }).candidates.find((c) => c.kind === 'rule' && c.attribute === 'effect')
  const cb = ledger.extractLedgerCandidates(b, { now: NOW }).candidates.find((c) => c.kind === 'rule' && c.attribute === 'effect')
  ok(ca && cb, '两句都应抽到 rule/effect')
  eq(ca.value, '没响', '「按了一次表冠，没响」的效果只能是「没响」，不能把表冠算进效果')
  eq(cb.value, '没响', '「按了一次，没响」的效果是「没响」')
  eq(ca.subject, cb.subject, '两句规则触发主体一致')
  const n1 = ledger.normalizeLedgerEntries([ca], { chapters: a, now: NOW }).entries
  const n2 = ledger.normalizeLedgerEntries([cb], { chapters: b, now: NOW }).entries
  const merged = ledger.mergeLedger(n1, n2, { now: NOW })
  eq(merged.conflicts.length, 0, '同义效果不得误报规则冲突')
  eq(merged.effective.filter((e) => e.kind === 'rule' && e.attribute === 'effect').length, 1, '相同规则只保留 1 条生效条目')
})

test('extractLedgerCandidates：重复句证据自动扩展为唯一引文；输入校验；不改入参', () => {
  const repeated = [{ chapter_id: 501, text: '他敲三下，冻土退半尺。他敲三下，冻土退半尺。' }]
  const res = ledger.extractLedgerCandidates(deepFreeze(clone(repeated)), { now: NOW })
  eq(res.candidates.length, 1, '重复句同值候选去重后只剩 1 条')
  const c = res.candidates[0]
  eq(countOccurrences(repeated[0].text, c.evidence.quote), 1, '扩展后的引文必须唯一')
  eq(c.evidence.offset, repeated[0].text.indexOf(c.evidence.quote))
  throwsCode(() => ledger.extractLedgerCandidates('not-array'), 'FL_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
  // 非法/空章节被跳过而不抛错
  deq(ledger.extractLedgerCandidates([null, { chapter_id: 'x', text: '三根铁楔。' }, { chapter_id: 1, text: '' }]).candidates, [])
})

test('normalizeLedgerEntries：证据唯一命中重算 offset；不唯一/缺失/无正文 → pending_author；形状非法 → dropped', () => {
  const text = '铜印背面錾着三个字。铜印背面錾着三个字。他把铜印收好。'
  const chapters = [{ chapter_id: 7, text }]
  const raw = [
    // 有效但 offset 故意写错 → 重算
    { kind: 'item', subject: '铜印', attribute: 'count', value: 1, chapter_id: 7, evidence: { quote: '他把铜印收好。', offset: 999 }, status: 'effective' },
    // 证据出现 2 次 → 歧义 pending
    { kind: 'item', subject: '铜印', attribute: 'name_char_count', value: 3, chapter_id: 7, evidence: { quote: '铜印背面錾着三个字。', offset: 0 }, status: 'effective' },
    // 证据不存在 → pending
    { kind: 'item', subject: '铜印', attribute: 'brush_direction', value: '左下', chapter_id: 7, evidence: { quote: '笔锋朝右', offset: 0 }, status: 'effective' },
    // 章节无正文 → pending
    { kind: 'item', subject: '铜印', attribute: 'holder', value: '辰舟', chapter_id: 9, evidence: { quote: '他把铜印收好。', offset: 0 }, status: 'effective' },
    // 输入已 pending → 保持，不进强制 pending 诊断
    { kind: 'item', subject: '铁楔', attribute: 'count', value: 3, chapter_id: 7, evidence: { quote: '他把铜印收好。', offset: 0 }, status: 'pending_author' },
    // 历史 superseded → 原样保留
    { kind: 'item', subject: '铁楔', attribute: 'position:顶梁', value: '原位', chapter_id: 7, evidence: { quote: '他把铜印收好。', offset: 0 }, status: 'superseded' },
  ]
  const frozen = deepFreeze(clone(raw))
  const res = ledger.normalizeLedgerEntries(frozen, { chapters, now: NOW })
  eq(res.stats.input, 6)
  const valid = res.entries.find((e) => e.subject === '铜印' && e.attribute === 'count')
  eq(valid.status, 'effective')
  eq(valid.evidence.offset, text.indexOf('他把铜印收好。'))
  eq(valid.id, 'fl:item:铜印:count')
  eq(valid.updated_at, NOW)
  eq(res.entries.find((e) => e.attribute === 'name_char_count').status, 'pending_author')
  eq(res.entries.find((e) => e.attribute === 'brush_direction').status, 'pending_author')
  eq(res.entries.find((e) => e.attribute === 'holder').status, 'pending_author')
  eq(res.entries.find((e) => e.subject === '铁楔' && e.status === 'pending_author').status, 'pending_author')
  eq(res.entries.find((e) => e.attribute === 'position:顶梁').status, 'superseded')
  deq(res.pending.map((p) => p.code), ['EVIDENCE_AMBIGUOUS', 'EVIDENCE_NOT_FOUND', 'CHAPTER_TEXT_MISSING'])
  ok(res.pending[0].reason.includes('2 处'), '歧义原因带次数')
  eq(res.stats.effective, 1)
  eq(res.stats.pending_author, 4)
  eq(res.stats.superseded, 1)
  eq(res.stats.dropped, 0)
  // 冻结入参未被改写
  eq(frozen[0].evidence.offset, 999, '不改入参 offset')

  // 形状非法
  const bad = ledger.normalizeLedgerEntries([
    null,
    { kind: 'unknown', subject: 'x', attribute: 'y', value: 1, chapter_id: 1, evidence: { quote: 'q', offset: 0 } },
    { kind: 'item', subject: '', attribute: 'count', value: 1, chapter_id: 1, evidence: { quote: 'q', offset: 0 } },
    { kind: 'item', subject: 'x', attribute: 'count', value: null, chapter_id: 1, evidence: { quote: 'q', offset: 0 } },
    { kind: 'item', subject: 'x', attribute: 'count', value: 1, chapter_id: 1, evidence: { quote: 'q', offset: 0 }, status: 'weird' },
    { kind: 'item', subject: 'x', attribute: 'count', value: 1, chapter_id: -1, evidence: { quote: 'q', offset: 0 } },
    { kind: 'item', subject: 'x', attribute: 'count', value: 1, chapter_id: 1, evidence: { quote: '   ', offset: 0 } },
  ], { chapters: [], now: NOW })
  eq(bad.entries.length, 0)
  deq(bad.dropped.map((d) => d.code), ['INVALID_ENTRY', 'UNKNOWN_KIND', 'MISSING_FIELD', 'INVALID_VALUE', 'INVALID_STATUS', 'INVALID_CHAPTER', 'EVIDENCE_REQUIRED'])
  throwsCode(() => ledger.normalizeLedgerEntries('x', { chapters: [] }), 'FL_INPUT_INVALID', 'ENTRIES_NOT_ARRAY')
  throwsCode(() => ledger.normalizeLedgerEntries([], { chapters: 'x' }), 'FL_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
})

test('F001 三楔：账本记顶梁/底部已拔、侧面原位；checkFacts 命中"第三根…顶梁"；diffLedger 报冲突；负例不误报', () => {
  const top = entryOf(BASE_ENTRIES, '铁楔', 'position:顶梁')
  const bottom = entryOf(BASE_ENTRIES, '铁楔', 'position:底部')
  const side = entryOf(BASE_ENTRIES, '铁楔', 'position:侧面')
  ok(top && top.value === '已拔除' && top.chapter_id === 402, '顶梁=已拔除（ch402）')
  ok(bottom && bottom.value === '已拔除' && bottom.chapter_id === 402, '底部=已拔除（ch402）')
  ok(side && side.value === '原位' && side.chapter_id === 401, '侧面=原位（ch401）')
  ok(BASE_ENTRIES.some((e) => e.subject === '铁楔' && e.attribute === 'position:顶梁' && e.value === '原位' && e.status === 'superseded' && e.chapter_id === 401), '旧值保留为 superseded 历史')

  const draft = '第三根铁楔还嵌在粮道顶梁的楔孔里，怎么拔都拔不动。'
  const res = ledger.checkFactsAgainstLedger({ text: draft, entries: BASE_ENTRIES, chapterId: 405, now: NOW })
  eq(res.ok, false)
  eq(res.blocking, true)
  eq(res.code, 'FACT_LEDGER_CONFLICT')
  const hit = conflictsOf(res, 'position')[0]
  ok(hit, '应命中 position 冲突')
  eq(hit.code, 'FACT_LEDGER_CONFLICT')
  eq(hit.severity, 'blocking')
  eq(hit.subject, '铁楔')
  eq(hit.attribute, 'position:顶梁')
  eq(hit.expected, '已拔除')
  eq(hit.found, '仍在顶梁')
  eq(hit.quote, draft)
  eq(hit.offset, 0)
  eq(hit.chapter_id, 405)
  eq(hit.ledger.chapter_id, 402)
  eq(hit.ledger.evidence.quote, '顶梁那根铁楔从土里脱了出来，底部那根也被拔掉了，只剩侧面那根还钉在原处。')
  eq(hit.ledger.value, '已拔除')
  eq(res.semantic_review.required, true)
  ok(res.semantic_review.checks.length >= 1, '语义复核清单非空')

  const negative = ledger.checkFactsAgainstLedger({ text: '侧面那根铁楔还钉在原处，他用指尖敲了敲。', entries: BASE_ENTRIES, chapterId: 405, now: NOW })
  eq(negative.ok, true)
  eq(negative.conflicts.length, 0)

  // diffLedger：新稿把顶梁又写成原位 → 线索冲突（不选正典）
  const prevLedger = BASE_ENTRIES.filter((e) => e.status === 'effective')
  const nextEntry = {
    id: 'fl:item:铁楔:position:顶梁', kind: 'item', subject: '铁楔', attribute: 'position:顶梁', value: '原位',
    chapter_id: 405, evidence: { quote: '第三根铁楔还嵌在顶梁。', offset: 0 }, status: 'effective', updated_at: NOW,
  }
  const diff = ledger.diffLedger(prevLedger, [nextEntry])
  eq(diff.ok, false)
  const dc = diff.conflicts.find((c) => c.subject === '铁楔' && c.attribute === 'position:顶梁')
  ok(dc, 'diffLedger 应报 铁楔·顶梁 冲突')
  eq(dc.code, 'FACT_LEDGER_CONFLICT')
  eq(dc.type, 'value_changed')
  eq(dc.previous.value, '已拔除')
  eq(dc.next.value, '原位')
  eq(dc.requires_author, true)
  ok(typeof dc.message === 'string' && dc.message.length > 0)
  eq(diff.added.length, 0)
  ok(Array.isArray(diff.removed), 'diffLedger 返回 removed 列表')
})

test('F003 名字字数：铜印三个字入账；四个字冲突；刻字铁楔四字与"第四个字"不误报；负例不误报', () => {
  ok(entryOf(BASE_ENTRIES, '丑时铜印', 'name_char_count')?.value === 3, '丑时铜印 字数=3')
  ok(entryOf(BASE_ENTRIES, '刻字铁楔', 'name_char_count')?.value === 4, '刻字铁楔 字数=4 单独入账')

  const draft = '他翻过铜印，背面连笔带划，四个字上下。'
  const res = ledger.checkFactsAgainstLedger({ text: draft, entries: BASE_ENTRIES, chapterId: 406, now: NOW })
  eq(res.ok, false)
  const hit = conflictsOf(res, 'name_chars')[0]
  ok(hit, '应命中 name_chars 冲突')
  eq(hit.subject, '丑时铜印')
  eq(hit.expected, 3)
  eq(hit.found, 4)
  eq(hit.quote, draft)
  eq(hit.ledger.evidence.quote, '这枚丑时铜印背面錾着三个字，末端收笔的位置左下挑锋。')

  const okText = '铜印背面錾着三个字。'
  eq(ledger.checkFactsAgainstLedger({ text: okText, entries: BASE_ENTRIES, now: NOW }).ok, true)

  // 刻字铁楔写四个字一致；序数「第四个字」不是"四个字"
  const otherSubject = ledger.checkFactsAgainstLedger({ text: '刻字铁楔楔帽上錾着四个字。', entries: BASE_ENTRIES, now: NOW })
  eq(otherSubject.ok, true)
  const ordinal = ledger.checkFactsAgainstLedger({ text: '楔帽转过来，錾着三个字，第四个字被褶子遮住。', entries: BASE_ENTRIES, now: NOW })
  eq(ordinal.ok, true, '「第四个字」是序数，不得当成四字冲突')
})

test('F004 敲击因果：相反效果冲突；相反新规则入 pending_author 不直接生效；merge 不静默覆盖；负例不误报', () => {
  const ruleEntry = entryOf(BASE_ENTRIES, '敲三下', 'effect')
  ok(ruleEntry, '规则 敲三下 生效')
  ok(ruleEntry.value.includes('冻土退半尺'))

  const draft = '他用刻字楔对着顶梁敲了三下。顶梁往里一沉，侧壁跟着往里挤，敲得越急，楔孔越窄，不退反窄。'
  const res = ledger.checkFactsAgainstLedger({ text: draft, entries: BASE_ENTRIES, chapterId: 407, now: NOW })
  eq(res.ok, false)
  const hit = conflictsOf(res, 'rule_effect')[0]
  ok(hit, '应命中 rule_effect 冲突')
  eq(hit.subject, '敲三下')
  eq(hit.attribute, 'effect')
  ok(String(hit.expected).includes('冻土退半尺'))
  ok(hit.found.includes('不退反窄') || hit.found.includes('越窄'))
  eq(hit.quote, '他用刻字楔对着顶梁敲了三下。')
  eq(res.pending_entries.length, 1, '相反新规则产出 1 条 pending 候选')
  const pending = res.pending_entries[0]
  eq(pending.kind, 'rule')
  eq(pending.subject, '敲三下')
  eq(pending.attribute, 'effect')
  eq(pending.status, 'pending_author')
  eq(pending.chapter_id, 407)
  eq(pending.id, 'fl:rule:敲三下:effect')
  eq(countOccurrences(draft, pending.evidence.quote), 1)
  eq(draft.slice(pending.evidence.offset, pending.evidence.offset + pending.evidence.quote.length), pending.evidence.quote)
  ok(pending.value.includes('不退反窄'))

  // mergeLedger：相反规则即使以 effective 传入，也不得覆盖旧生效规则
  const incoming = clone(pending)
  incoming.status = 'effective'
  const ruleOnly = [ruleEntry]
  const merged = ledger.mergeLedger(ruleOnly, [incoming], { now: NOW })
  const ruleConflicts = merged.conflicts.filter((c) => c.type === 'rule_conflict')
  eq(ruleConflicts.length, 1, '规则冲突 type=rule_conflict')
  eq(ruleConflicts[0].requires_author, true)
  eq(merged.effective.filter((e) => e.subject === '敲三下').length, 1, '仍只有一条生效规则')
  eq(merged.effective.find((e) => e.subject === '敲三下').value, ruleEntry.value, '旧生效规则保持')
  const forced = merged.entries.find((e) => e.value === incoming.value)
  eq(forced.status, 'pending_author', '相反新规则被强制 pending_author')
  eq(merged.pending.length, 1)
  eq(incoming.status, 'effective', '不修改入参条目状态')

  const negative = ledger.checkFactsAgainstLedger({ text: '她敲三下，冻土便退开半尺，洞口宽了些。', entries: BASE_ENTRIES, now: NOW })
  eq(negative.ok, true, '同向效果不得误报')
  eq(negative.pending_entries.length, 0)
  const unrelated = ledger.checkFactsAgainstLedger({ text: '他敲了三下门，屋里没人应。', entries: BASE_ENTRIES, now: NOW })
  eq(unrelated.ok, true, '敲门无人应答不得误报为规则冲突')

  // 触发词之前的同句叙述（“说让辰舟……”里的“让”）不属于规则效果，不能当成相反词。
  const beforeTriggerCausative = ledger.checkFactsAgainstLedger({
    text: '他说让辰舟把刻名铁楔拔下来，往门板正中间那枚楔帽上敲四下，顿一粒米，再两下紧挨，收尾那一记沉住不抬。敲完了等着听回音，那头若照着这个节拍回四下，就算应了。',
    entries: [{
      ...ruleEntry,
      id: 'fl:rule:敲四下:effect',
      subject: '敲四下',
      value: '再两下紧挨，收尾那一记沉住不抬',
      evidence: { quote: '他敲四下，顿一粒米，再两下紧挨，收尾那一记沉住不抬。', offset: 0 },
      chapter_id: 407,
    }],
    now: NOW,
  })
  eq(beforeTriggerCausative.ok, true, '触发词前同句的“让”不得误判为规则效果冲突')
  eq(beforeTriggerCausative.pending_entries.length, 0)

  // 后续句里的使役“让”（“不想让我多试”）同样不属于相反效果。
  const afterTriggerCausative = ledger.checkFactsAgainstLedger({
    text: '他蹲回旧缝前，用楔帽抵住缝口，又敲了四下：起头两下，再两下紧挨，收尾那一记沉住不抬。墙里回了两下：短促，紧挨着，中间只隔一粒米，敲完就收。辰舟收回楔子站起来，说它不想让我多试，回得急。',
    entries: [{
      ...ruleEntry,
      id: 'fl:rule:敲四下:effect',
      subject: '敲四下',
      value: '再两下紧挨，收尾那一记沉住不抬',
      evidence: { quote: '他敲四下，顿一粒米，再两下紧挨，收尾那一记沉住不抬。', offset: 0 },
      chapter_id: 407,
    }],
    now: NOW,
  })
  eq(afterTriggerCausative.ok, true, '后续句的使役“让”不得误判为规则效果冲突')
  eq(afterTriggerCausative.pending_entries.length, 0)

  // 敲完之后的无关动作（“退后半步”）不含账本效果词，不得当成相反效果。
  const postActionStep = ledger.checkFactsAgainstLedger({
    text: '他屈起指节，在砖棱上敲了三下，一长两短，收尾那一下压住不抬。敲完他退后半步，蹲着等。',
    entries: [{
      ...ruleEntry,
      id: 'fl:rule:敲三下:effect',
      subject: '敲三下',
      value: '一长两短，收尾那一下压住不抬',
      evidence: { quote: '他敲三下，一长两短，收尾那一下压住不抬。', offset: 0 },
      chapter_id: 407,
    }],
    now: NOW,
  })
  eq(postActionStep.ok, true, '敲完后退半步的后续动作不得误判为规则效果冲突')
  eq(postActionStep.pending_entries.length, 0)
})

test('F006 称法：子时纸签 ≠ 子时印；已确认别名丑时印允许；数量对比（三枚 vs 两枚）', () => {
  const naming = entryOf(BASE_ENTRIES, '子时纸签', 'canonical')
  ok(naming, '正名 子时纸签 生效')
  ok(entryOf(BASE_ENTRIES, '丑时铜印', 'alias')?.value === '丑时印', '别名 丑时印 生效')
  const hourCount = entryOf(BASE_ENTRIES, '时辰印', 'count')
  ok(hourCount && hourCount.value === 2, '时辰印 数量=2 入账')

  const namingRes = ledger.checkFactsAgainstLedger({ text: '他从袋里摸出子时印一枚。', entries: BASE_ENTRIES, chapterId: 408, now: NOW })
  eq(namingRes.ok, false)
  const namingHit = conflictsOf(namingRes, 'naming')[0]
  ok(namingHit, '应命中 naming 冲突')
  eq(namingHit.subject, '子时纸签')
  eq(namingHit.expected, '子时纸签')
  eq(namingHit.found, '子时印')
  eq(namingHit.quote, '他从袋里摸出子时印一枚。')

  eq(ledger.checkFactsAgainstLedger({ text: '子时纸签上写着一个子时。', entries: BASE_ENTRIES, now: NOW }).ok, true, '正名不误报')
  eq(ledger.checkFactsAgainstLedger({ text: '丑时印还在他左口袋里。', entries: BASE_ENTRIES, now: NOW }).ok, true, '已确认别名不误报')

  const countRes = ledger.checkFactsAgainstLedger({ text: '三枚时辰印，他手里只有子时这一枚。', entries: BASE_ENTRIES, chapterId: 408, now: NOW })
  eq(countRes.ok, false)
  const countHit = conflictsOf(countRes, 'count')[0]
  ok(countHit, '应命中 count 冲突')
  eq(countHit.subject, '时辰印')
  eq(countHit.expected, 2)
  eq(countHit.found, 3)
  eq(countHit.quote, '三枚时辰印，他手里只有子时这一枚。')
  eq(ledger.checkFactsAgainstLedger({ text: '桌上还剩两枚时辰印。', entries: BASE_ENTRIES, now: NOW }).ok, true, '一致数量不误报')
})

test('F008 笔锋方向：左下入账；收锋朝右冲突；左下方斜挑一致；负例不误报', () => {
  const dirEntry = entryOf(BASE_ENTRIES, '丑时铜印', 'brush_direction')
  ok(dirEntry && dirEntry.value === '左下')
  const draft = '收锋朝右，跟铜印背面那位名字的收锋一致。'
  const res = ledger.checkFactsAgainstLedger({ text: draft, entries: BASE_ENTRIES, chapterId: 409, now: NOW })
  eq(res.ok, false)
  const hit = conflictsOf(res, 'direction')[0]
  ok(hit, '应命中 direction 冲突')
  eq(hit.subject, '丑时铜印')
  eq(hit.expected, '左下')
  eq(hit.found, '右')
  eq(hit.quote, draft)
  eq(hit.ledger.value, '左下')
  eq(ledger.checkFactsAgainstLedger({ text: '笔锋往左下方斜挑，跟丑时铜印背面一致。', entries: BASE_ENTRIES, now: NOW }).ok, true)
  // 多方向并存不武断报冲突（只进 semantic hints）
  const ambiguous = ledger.checkFactsAgainstLedger({ text: '铜印笔锋时左时右，收锋朝右又往左下方挑。', entries: BASE_ENTRIES, now: NOW })
  eq(ambiguous.ok, true, '多方向并存不直接报确定性冲突')
  ok(ambiguous.semantic_review.hints.some((h) => h.type === 'brush_direction_ambiguous'), '多方向进 semantic hints')
})

test('正常文本不误报；语义复核恒标记需 LLM；pending_author 不参与核对', () => {
  const normal = '清早他推开窗，院子里积了薄雪。桌上还剩两枚符纸，他收进袖子里。丑时印在左口袋里。铜印背面錾着三个字，笔锋往左下方斜挑。他敲了三下门，屋里没人应。'
  const res = ledger.checkFactsAgainstLedger({ text: normal, entries: BASE_ENTRIES, chapterId: 410, now: NOW })
  eq(res.ok, true, '正常文本不得误报冲突')
  eq(res.conflicts.length, 0)
  eq(res.code, 'OK')
  eq(res.blocking, false)
  eq(res.semantic_review.required, true)
  ok(res.semantic_review.checks.some((c) => c.includes('LLM') || c.includes('语义') || c.includes('物件')), '语义复核检查项')

  // 只有 pending_author 的账本不参与核对（不生效事实不能当对照）
  const pendingOnly = [{
    id: 'fl:item:铜印:name_char_count', kind: 'item', subject: '铜印', attribute: 'name_char_count', value: 3,
    chapter_id: 7, evidence: { quote: 'q', offset: 0 }, status: 'pending_author', updated_at: NOW,
  }]
  eq(ledger.checkFactsAgainstLedger({ text: '铜印背面錾着四个字。', entries: pendingOnly, now: NOW }).ok, true, 'pending_author 不参与核对')

  throwsCode(() => ledger.checkFactsAgainstLedger({ text: 123, entries: [] }), 'FL_INPUT_INVALID', 'TEXT_REQUIRED')
  throwsCode(() => ledger.checkFactsAgainstLedger({ text: 'x', entries: null }), 'FL_INPUT_INVALID', 'ENTRIES_NOT_ARRAY')
})

test('mergeLedger：同物/别名合并、同值去重、可变状态跨章 supersede、同章互斥 pending、不可变冲突不覆盖', () => {
  // 别名归一：naming.alias 丑时印 → 丑时铜印
  const aliasEntry = {
    id: 'fl:item:丑时印:brush_direction', kind: 'item', subject: '丑时印', attribute: 'brush_direction', value: '左下',
    chapter_id: 403, evidence: { quote: 'q', offset: 0 }, status: 'effective', updated_at: NOW,
  }
  const withAlias = ledger.mergeLedger(BASE_ENTRIES, [aliasEntry], { now: NOW })
  const mergedAlias = withAlias.effective.filter((e) => e.attribute === 'brush_direction')
  eq(mergedAlias.length, 1, '别名条目并入正名实体，不产生第二个实体')
  eq(mergedAlias[0].subject, '丑时铜印')
  eq(mergedAlias[0].id, 'fl:item:丑时铜印:brush_direction')
  eq(withAlias.stats.duplicates, 1, '同值去重计数')

  // 可变状态（holder）：跨章更新 → 旧值 superseded 保留、新值 effective
  const holderOld = { id: 'fl:item:丑时铜印:holder', kind: 'item', subject: '丑时铜印', attribute: 'holder', value: '辰舟左口袋', chapter_id: 401, evidence: { quote: 'q1', offset: 0 }, status: 'effective', updated_at: NOW }
  const holderNew = { id: 'fl:item:丑时铜印:holder', kind: 'item', subject: '丑时铜印', attribute: 'holder', value: '辰舟右口袋', chapter_id: 405, evidence: { quote: 'q2', offset: 0 }, status: 'effective', updated_at: NOW }
  const held = ledger.mergeLedger([holderOld], [holderNew], { now: NOW })
  eq(held.conflicts.length, 0, '跨章可变状态更新不算冲突')
  eq(held.superseded.length, 1)
  eq(held.entries.find((e) => e.status === 'superseded').value, '辰舟左口袋')
  eq(held.effective.length, 1)
  eq(held.effective[0].value, '辰舟右口袋')
  eq(holderOld.status, 'effective', '不改入参')
  // 同章互斥：同章两个不同 holder → 新值 pending_author + 冲突
  const holderSame = { ...holderNew, chapter_id: 401, value: '辰舟右口袋' }
  const same = ledger.mergeLedger([holderOld], [holderSame], { now: NOW })
  eq(same.conflicts.length, 1, '同章互斥值记冲突')
  ok(same.conflicts[0].type === 'value_changed' && same.conflicts[0].requires_author === true)
  eq(same.effective[0].value, '辰舟左口袋', '同章冲突不覆盖原生效值')
  eq(same.entries.find((e) => e.value === '辰舟右口袋').status, 'pending_author')

  // 不可变事实（name_char_count 3→4）→ pending_author，不静默覆盖
  const nameOld = entryOf(BASE_ENTRIES, '丑时铜印', 'name_char_count')
  const nameNew = { ...clone(nameOld), value: 4, chapter_id: 405, evidence: { quote: '四个字', offset: 0 } }
  const nameMerged = ledger.mergeLedger([nameOld], [nameNew], { now: NOW })
  eq(nameMerged.conflicts.length, 1)
  eq(nameMerged.conflicts[0].type, 'value_changed')
  eq(nameMerged.effective[0].value, 3)
  eq(nameMerged.entries.find((e) => e.value === 4).status, 'pending_author')
  eq(nameMerged.pending.length, 1)
  eq(nameNew.status, 'effective', '不改入参')
  // 不可变数量冲突同样不覆盖
  const countOld = entryOf(BASE_ENTRIES, '时辰印', 'count')
  const countNew = { ...clone(countOld), value: 3, chapter_id: 405 }
  const countMerged = ledger.mergeLedger([countOld], [countNew], { now: NOW })
  eq(countMerged.effective[0].value, 2)
  eq(countMerged.entries.find((e) => e.value === 3).status, 'pending_author')
})

test('formatFactBlock：只含 effective、≤maxChars 硬上限、空集返回空串、chapterId 过滤', () => {
  const block = ledger.formatFactBlock(BASE_ENTRIES, { maxChars: 1200 })
  ok(block.startsWith('【事实账本'), '事实块带固定头')
  ok(block.includes('铁楔') && block.includes('顶梁=已拔除') && block.includes('底部=已拔除'), '含物件当前状态')
  ok(block.includes('数量=3') && block.includes('字数=3') && block.includes('笔锋=左下'), '含数量/字数/笔锋')
  ok(block.includes('敲三下') && block.includes('冻土退半尺'), '含规则因果')
  ok(block.includes('正名「子时纸签」') && block.includes('可用别名：丑时印'), '含称法表')
  ok(block.length <= 1200, `默认预算内（实际 ${block.length}）`)
  ok(!block.includes('顶梁=原位'), 'superseded 旧值不注入')

  const hard = ledger.formatFactBlock(BASE_ENTRIES, { maxChars: 800 })
  ok(hard.length <= 800, `800 预算内（实际 ${hard.length}）`)
  const tiny = ledger.formatFactBlock(BASE_ENTRIES, { maxChars: 300 })
  ok(tiny.length <= 300, `300 预算内（实际 ${tiny.length}）`)
  ok(tiny.length > 0 && tiny.includes('事实账本'), '小预算仍保留头部')
  const clamp = ledger.formatFactBlock(BASE_ENTRIES, { maxChars: 5000 })
  ok(clamp.length <= 1200, 'maxChars 超上限钳制到 1200')
  eq(ledger.formatFactBlock([], { maxChars: 1200 }), '', '无 effective 条目返回空串')
  eq(ledger.formatFactBlock([{ ...BASE_ENTRIES[0], status: 'pending_author' }], {}), '', '只有 pending 返回空串')

  // pending / superseded 的值不得出现在事实块
  const withPending = [...BASE_ENTRIES, {
    id: 'fl:item:铁楔:positions', kind: 'item', subject: '铁楔', attribute: 'positions', value: ['隐藏地'], chapter_id: 410,
    evidence: { quote: 'x', offset: 0 }, status: 'pending_author', updated_at: NOW,
  }]
  ok(!ledger.formatFactBlock(withPending, { maxChars: 1200 }).includes('隐藏地'), 'pending_author 不注入')

  const asOf401 = ledger.formatFactBlock(BASE_ENTRIES, { maxChars: 1200, chapterId: 401 })
  ok(!asOf401.includes('顶梁=已拔除') && asOf401.includes('侧面=原位') && !asOf401.includes('敲三下'), 'chapterId=401 不注入之后章节才生效的事实')

  // 超长账本：仍严格 ≤1200 且带省略标记
  const many = []
  for (let i = 0; i < 120; i += 1) {
    many.push({
      id: `fl:item:物品${i}:position:位置${i}`, kind: 'item', subject: `物品${i}`, attribute: `position:位置${i}`, value: '原位',
      chapter_id: 1, evidence: { quote: 'x', offset: 0 }, status: 'effective', updated_at: NOW,
    })
  }
  const big = ledger.formatFactBlock(many, { maxChars: 1200 })
  ok(big.length <= 1200, `超长账本仍 ≤1200（实际 ${big.length}）`)
  ok(big.includes('已省略'), '截断时有省略标记')
  eq(typeof ledger.formatFactBlock(many, { maxChars: 'oops' }), 'string')
  ok(ledger.formatFactBlock(many, { maxChars: 'oops' }).length <= 1200, '非法 maxChars 回落默认 1200')
})

test('checkFactsAgainstLedger：修后数字核对复用 ai-flavor.compareNumbers；语义项需 LLM 复核', () => {
  const before = '他数了三遍，一共 12 枚。'
  const after = '他数了三遍，一共 13 枚。'
  const res = ledger.checkFactsAgainstLedger({ text: after, entries: [], beforeText: before, chapterId: 1, now: NOW })
  const expected = compareNumbers(before, after)
  deq(res.number_check, expected, 'number_check 必须与 ai-flavor.compareNumbers 同结果')
  eq(res.number_check.preserved, false)
  deq(res.number_check.missing, [{ token: '12', before: 1 }])
  deq(res.number_check.added, [{ token: '13', after: 1 }])
  const same = ledger.checkFactsAgainstLedger({ text: before, entries: [], beforeText: before, now: NOW })
  eq(same.number_check.preserved, true)
  eq(ledger.checkFactsAgainstLedger({ text: before, entries: [], now: NOW }).number_check, null)
  eq(res.semantic_review.required, true)
  // 未传 beforeText 时不该调用/编造数字核对
  eq(ledger.checkFactsAgainstLedger({ text: '没有数字。', entries: [] }).number_check, null)
})

test('CR-02 同句多值与 pending 去重：mergeLedger 不重复追加 pending，重试/恢复结果稳定', () => {
  const t = '屋里只剩三根铁楔，他说两根铁楔就够了。'
  const chapters = [{ chapter_id: 1, text: t }]
  const extracted = ledger.extractLedgerCandidates(chapters)
  const countCands = extracted.candidates.filter((c) => c.id === 'fl:item:铁楔:count')
  eq(countCands.length, 2, '同句抽出两条不同数量候选')
  const normalized = ledger.normalizeLedgerEntries(countCands, { chapters })
  const first = ledger.mergeLedger([], normalized.entries, { now: NOW })
  const eff = first.entries.filter((e) => e.status === 'effective' && e.id === 'fl:item:铁楔:count')
  const pend = first.entries.filter((e) => e.status === 'pending_author' && e.id === 'fl:item:铁楔:count')
  eq(eff.length, 1, '保留 1 条 effective')
  eq(eff[0].value, 3, 'effective 值是最初事实 3（不被 2 覆盖）')
  eq(pend.length, 1, '冲突新值只保留 1 条 pending_author')
  eq(pend[0].value, 2, 'pending 值保留 2 可审计')
  // 重试/恢复：prev 已含本次合并结果（effective + pending），再与同一候选合并不得增加 pending
  const second = ledger.mergeLedger(first.entries, normalized.entries, { now: NOW })
  eq(second.entries.length, first.entries.length, '重试合并条目不漂移')
  eq(second.entries.filter((e) => e.status === 'pending_author').length, 1, 'pending 不重复累积')
  eq(JSON.stringify(second.entries.map((e) => [e.id, e.status, e.value, e.chapter_id, e.evidence.quote])),
    JSON.stringify(first.entries.map((e) => [e.id, e.status, e.value, e.chapter_id, e.evidence.quote])), 'entries 身份与顺序稳定（digest 可复现）')
  // 单独验证 pending 同键同值重复合并不增加条目
  const pendingOnly = ledger.mergeLedger([pend[0]], [pend[0]], { now: NOW })
  eq(pendingOnly.entries.filter((e) => e.status === 'pending_author').length, 1, 'pending 同键同值去重')
  // 存储身份不同（同章不同引文）的 pending 仍各自保留
  const otherQuote = { ...pend[0], evidence: { quote: '另一句证据。', offset: 0 } }
  const twoQuotes = ledger.mergeLedger([], [pendingOnly.entries[0], otherQuote], { now: NOW })
  eq(twoQuotes.entries.filter((e) => e.status === 'pending_author').length, 2, '不同引文的 pending 各自保留')
  // commitDigest：同 (id, chapter, quote, offset) 的 effective/pending 并存时顺序确定；重试合并结果与原合并 digest 一致
  const mkCmd = (entries) => ({
    key: 'run-r:chapter:1', run_id: 'run-r', work_id: 1, chapter_id: 1, chapter_number: 1,
    text_sha256: 'a'.repeat(64), stored_html_sha256: 'b'.repeat(64),
    gates: { status: 'pass', required_checks: ['redlines'] }, proposals: [],
    fact_ledger: { entries, summary: { conflicts: 1 } },
  })
  const digestFirst = commitDigest(mkCmd(first.entries))
  const digestRetry = commitDigest(mkCmd(second.entries))
  eq(digestRetry, digestFirst, '崩溃重试：同一合并结果 digest 稳定（不会 IDEMPOTENCY_CONFLICT）')
  eq(commitDigest(mkCmd([...second.entries].reverse())), digestFirst, 'entries 顺序不同 digest 仍确定（status/value 参与稳定排序）')
})

test('F009 抽取覆盖：钟点状态 / 名词+数量词 / 半枚完整度 / 持有者 / 位置；三章夹具抽出核心事实且跨章零误报', () => {
  const FIX = [
    { chapter_id: 901, text: '他把一只怀表搁在柜台上，打开表盖，指针停在十一点四十七分。他在簿子上写：物件——怀表一只，内盖半枚店号。原先刻着的店号只剩了一半。' },
    { chapter_id: 902, text: '复写页上写着“怀表一只，内盖半枚店号”，暗号一栏写着“十一点四十七分”。落款还刻意磨掉了店号的一半。' },
    { chapter_id: 903, text: '十一点五十八分，怀表重新扣上后盖。停在三年前的十一点四十七分，重新往前走。' },
  ]
  const ex = ledger.extractLedgerCandidates(FIX, { now: NOW })
  ok(ex.stats.patterns.time_state >= 3, '钟点状态模式命中')
  ok(ex.stats.patterns.completeness >= 2, '完整度减半模式命中')
  ok(ex.stats.patterns.noun_quantity + ex.stats.patterns.quantity >= 2, '名词+数量词命中')
  const timeFact = ex.candidates.find((c) => c.subject === '怀表' && c.attribute === 'state:time' && c.chapter_id === 901)
  ok(timeFact, '抽到 怀表·state:time')
  eq(timeFact.value, '11:47', '钟点归一为 11:47')
  const halfFact = ex.candidates.find((c) => c.subject === '店号' && c.attribute === 'completeness' && c.chapter_id === 901)
  ok(halfFact, '抽到 店号·completeness（半枚店号）')
  eq(halfFact.value, 0.5, '半枚/只剩一半归一为 0.5')
  const countFact = ex.candidates.find((c) => c.subject === '怀表' && c.attribute === 'count' && c.chapter_id === 901)
  ok(countFact && countFact.value === 1, '怀表一只 → count=1')
  const norm = ledger.normalizeLedgerEntries(ex.candidates, { chapters: FIX, now: NOW })
  eq(norm.dropped.length, 0, '全部候选形状合法')
  eq(norm.pending.length, 0, '引文唯一命中，无 pending')
  const merged = ledger.mergeLedger([], norm.entries, { now: NOW })
  eq(merged.conflicts.length, 0, '三章一致：跨章零误报冲突')
  eq(merged.entries.filter((e) => e.status === 'pending_author').length, 0, '无 pending_author')
  ok(merged.entries.some((e) => e.subject === '怀表' && e.attribute === 'state:time' && e.value === '11:47' && e.status === 'effective'), '钟点事实有效入账')
  ok(merged.entries.some((e) => e.subject === '店号' && e.attribute === 'completeness' && e.value === 0.5 && e.status === 'effective'), '半枚事实有效入账')
  const diff = ledger.diffLedger(ledger.effectiveEntries(merged.entries), ledger.effectiveEntries(merged.entries))
  eq(diff.conflicts.length, 0, '同账本自比无冲突')

  // 持有者 / 位置（可变状态）
  const HV = ledger.extractLedgerCandidates([
    { chapter_id: 911, text: '怀表在师父手里。' },
    { chapter_id: 912, text: '怀表放在柜台底下的抽屉里。' },
    { chapter_id: 913, text: '林迟坐在柜台前，听着旧钟一个接一个敲过十二点。' },
  ], { now: NOW })
  const holder = HV.candidates.find((c) => c.subject === '怀表' && c.attribute === 'holder')
  ok(holder && holder.value === '师父', '持有者：怀表在师父手里 → holder=师父')
  const loc = HV.candidates.find((c) => c.subject === '怀表' && c.attribute === 'location')
  ok(loc && loc.value === '柜台', '位置：怀表放在柜台底下 → location=柜台')
  ok(!HV.candidates.some((c) => c.subject === '钟' || c.attribute === 'count' && c.subject === '钟'), '「一个接一个」「敲过十二点」不误抽数量/钟点')
  ok(!HV.candidates.some((c) => c.attribute === 'state:time' && c.chapter_id === 913), '无断言动词的「十二点」不抽钟点状态')
})

test('fact-ledger-store：用 db.js 真实迁移建库，读写/upsert/替换/状态/作用域隔离/事务内调用/无副作用', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-fact-ledger-'))
  let db = null
  try {
    const env = { ...process.env, NOVELSTUDIO_DATA_DIR: tmpDir, NOVELSTUDIO_OV_DISABLED: '1' }
    // ① 真实启动路径（db.js）建立空库；重复启动必须幂等（不重建、不丢数据）
    const boot = "import('./db.js').then((m) => { m.db.close(); process.exit(0) }).catch((e) => { console.error(e); process.exit(1) })"
    execFileSync(process.execPath, ['-e', boot], { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const dbPath = path.join(tmpDir, 'novel.db')
    ok(fs.existsSync(dbPath), 'db.js 已在临时目录建库')
    db = new DatabaseSync(dbPath)

    // 表结构核对（与 handoff §6 一致）
    const cols = db.prepare('PRAGMA table_info(ocb_fact_ledger)').all().map((c) => c.name)
    deq(cols, ['id', 'work_id', 'run_id', 'entry_id', 'kind', 'subject', 'attribute', 'value_json', 'chapter_id', 'evidence_quote', 'evidence_offset', 'status', 'updated_at', 'created_at'])
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='ocb_fact_ledger'").all().map((r) => r.name)
    for (const name of ['ix_ocb_fact_ledger_scope', 'ix_ocb_fact_ledger_entity', 'ux_ocb_fact_ledger_entry']) {
      ok(indexes.includes(name), `索引 ${name} 已建`)
    }
    ok(/CREATE TABLE IF NOT EXISTS ocb_fact_ledger/.test(DB_SOURCE), 'db.js 含 ocb_fact_ledger 的 CREATE TABLE IF NOT EXISTS 迁移')

    // ② 作用域隔离与基本读写
    const scopeA = { workId: 7, runId: 'run-A' }
    const entries = clone(BASE_ENTRIES.slice(0, 6))
    const ins = ledgerStore.insertLedgerEntries(db, { ...scopeA, entries, now: NOW })
    eq(ins.ok, true)
    eq(ins.count, entries.length)
    const loaded = ledgerStore.loadLedgerEntries(db, scopeA)
    eq(loaded.length, entries.length, '写入后可读回等量条目')
    const one = loaded.find((e) => e.id === entries[0].id && e.chapter_id === entries[0].chapter_id)
    deq(Object.keys(one).sort(), ['attribute', 'chapter_id', 'evidence', 'id', 'kind', 'status', 'subject', 'updated_at', 'value'], 'Entry 形状冻结（不增字段）')
    deq(one.value, entries[0].value, 'value 经 JSON 往返保持一致')
    eq(one.evidence.quote, entries[0].evidence.quote)
    eq(one.evidence.offset, entries[0].evidence.offset)
    eq(ledgerStore.countLedgerEntries(db, scopeA), entries.length)
    eq(ledgerStore.loadLedgerEntries(db, { workId: 8, runId: 'run-A' }).length, 0, '不同 work 隔离')
    eq(ledgerStore.loadLedgerEntries(db, { workId: 7, runId: 'run-B' }).length, 0, '不同 run 隔离')
    // 过滤
    const eff = ledgerStore.loadLedgerEntries(db, { ...scopeA, status: 'effective' })
    eq(eff.length, entries.filter((e) => e.status === 'effective').length)
    const onlyRule = ledgerStore.loadLedgerEntries(db, { ...scopeA, kind: 'rule' })
    ok(onlyRule.every((e) => e.kind === 'rule'))
    const only401 = ledgerStore.loadLedgerEntries(db, { ...scopeA, chapterId: 401 })
    ok(only401.length > 0 && only401.every((e) => e.chapter_id === 401))

    // ③ upsert 幂等 + 同身份幂等 + 同键不同 value 并存（CR-02：绝不静默覆盖）
    ledgerStore.insertLedgerEntries(db, { ...scopeA, entries, now: NOW })
    eq(ledgerStore.countLedgerEntries(db, scopeA), entries.length, '重复 upsert 不增加行数')
    const target = entries[0]
    const changedValue = target.value === 3 ? 4 : '改变后的值'
    const insChanged = ledgerStore.insertLedgerEntries(db, {
      ...scopeA, now: NOW,
      entries: [{ ...target, value: changedValue }],
    })
    eq(insChanged.count, 1)
    eq(ledgerStore.countLedgerEntries(db, scopeA), entries.length + 1, '同键不同 value 作为独立记录保留（旧唯一键会静默覆盖）')
    const rowsAfter = ledgerStore.loadLedgerEntries(db, { ...scopeA })
      .filter((e) => e.id === target.id && e.chapter_id === target.chapter_id && e.evidence.quote === target.evidence.quote)
    ok(rowsAfter.some((e) => JSON.stringify(e.value) === JSON.stringify(target.value)), '旧 value 仍然保留（未被 pending/新值覆盖）')
    ok(rowsAfter.some((e) => JSON.stringify(e.value) === JSON.stringify(changedValue)), '新 value 与旧 value 并存')
    ledgerStore.insertLedgerEntries(db, { ...scopeA, entries, now: NOW })
    eq(ledgerStore.countLedgerEntries(db, scopeA), entries.length + 1, '同身份重复 upsert 不增加行数')
    // 恢复原值供后续断言
    ledgerStore.replaceLedgerEntries(db, { ...scopeA, entries, now: NOW })

    // ④ 事务内调用（模拟 commit.mjs 的 withTx：外层已 BEGIN，store 不得再 BEGIN）
    db.exec('BEGIN IMMEDIATE')
    const txEntry = { ...entries[0], id: 'fl:item:事务内条目:state', subject: '事务内条目', attribute: 'state', value: '已入账', chapter_id: 420 }
    ledgerStore.insertLedgerEntries(db, { ...scopeA, entries: [txEntry], now: NOW })
    db.exec('COMMIT')
    eq(ledgerStore.loadLedgerEntries(db, { ...scopeA, chapterId: 420 }).length, 1, '事务内 insert 正常提交')
    db.exec('BEGIN IMMEDIATE')
    ledgerStore.insertLedgerEntries(db, { ...scopeA, entries: [{ ...txEntry, chapter_id: 421 }], now: NOW })
    db.exec('ROLLBACK')
    eq(ledgerStore.loadLedgerEntries(db, { ...scopeA, chapterId: 421 }).length, 0, '事务回滚后不残留')
    // 事务内 replace
    db.exec('BEGIN IMMEDIATE')
    ledgerStore.replaceLedgerEntries(db, { ...scopeA, entries: [txEntry], now: NOW })
    db.exec('ROLLBACK')
    ok(ledgerStore.loadLedgerEntries(db, { ...scopeA }).length > 1, '事务内 replace 回滚不破坏原账本')

    // ⑤ replace / 状态 / 清空
    const rep = ledgerStore.replaceLedgerEntries(db, { ...scopeA, entries: entries.slice(0, 2), now: NOW })
    eq(rep.ok, true)
    eq(rep.inserted, 2)
    eq(ledgerStore.countLedgerEntries(db, scopeA), 2)
    const st = ledgerStore.setLedgerEntryStatus(db, { ...scopeA, entryId: 'fl:item:铁楔:count', status: 'pending_author', updatedAt: NOW })
    eq(st.ok, true)
    ok(st.updated >= 1)
    eq(ledgerStore.countLedgerEntries(db, { ...scopeA, status: 'pending_author' }), 1)
    // ⑤b CR-02：同一实体同章同引文下 effective 与 pending_author 可并存；重复入参去重；inserted=实际行数
    {
      const sameQuote = entries[0].evidence.quote
      const effEntry = { ...entries[0], value: 3, status: 'effective', evidence: { quote: sameQuote, offset: 0 } }
      const pendEntry = { ...entries[0], value: 2, status: 'pending_author', evidence: { quote: sameQuote, offset: 0 } }
      const rep2 = ledgerStore.replaceLedgerEntries(db, { ...scopeA, entries: [effEntry, pendEntry, { ...pendEntry }], now: NOW })
      eq(rep2.inserted, 2, 'inserted 等于去重后的实际写入行数')
      eq(rep2.deduped, 1, '完全同身份的重复条目被去重')
      const coexist = ledgerStore.loadLedgerEntries(db, scopeA)
      eq(coexist.length, 2, '同句多值双行并存')
      ok(coexist.some((e) => e.status === 'effective' && e.value === 3), 'effective 事实未被 pending 覆盖')
      ok(coexist.some((e) => e.status === 'pending_author' && e.value === 2), 'pending 新值保留可审计')
      // 精确过滤更新：只改目标 pending 行，不动同 entry_id 的 effective 行
      const st2 = ledgerStore.setLedgerEntryStatus(db, {
        ...scopeA, entryId: effEntry.id, chapterId: effEntry.chapter_id, evidenceQuote: sameQuote,
        value: 2, fromStatus: 'pending_author', status: 'superseded', updatedAt: NOW,
      })
      eq(st2.updated, 1, '精确过滤只更新目标 pending 行')
      const afterSt2 = ledgerStore.loadLedgerEntries(db, scopeA)
      ok(afterSt2.some((e) => e.status === 'effective' && e.value === 3), 'effective 行保持不动')
      ok(afterSt2.some((e) => e.status === 'superseded' && e.value === 2), '目标 pending 行标 superseded')
      // 恢复原账本供后续断言
      ledgerStore.replaceLedgerEntries(db, { ...scopeA, entries: entries.slice(0, 2), now: NOW })
    }
    // ⑥ 非法输入
    throwsCode(() => ledgerStore.loadLedgerEntries(db, { workId: 0 }), 'FL_SCOPE_INVALID', 'WORK_ID_REQUIRED')
    throwsCode(() => ledgerStore.insertLedgerEntries(db, { workId: 7, entries: [{ kind: 'nope', subject: 'x', attribute: 'y', value: 1, chapter_id: 1, evidence: { quote: 'q', offset: 0 } }] }), 'FL_ENTRY_INVALID', 'UNKNOWN_KIND')
    throwsCode(() => ledgerStore.setLedgerEntryStatus(db, { workId: 7, runId: 'run-A', entryId: 'x', status: 'weird' }), 'FL_ENTRY_INVALID', 'INVALID_STATUS')
    // ⑦ 工厂（绑定时钟）
    const factory = ledgerStore.createFactLedgerStore(db, { now: () => '2026-01-02T03:04:05.000Z' })
    const freshEntry = { ...entries[2], chapter_id: 430, updated_at: '' }
    factory.insertLedgerEntries({ ...scopeA, entries: [{ ...freshEntry, updated_at: '' }] })
    const fromFactory = factory.loadLedgerEntries({ ...scopeA, chapterId: 430 })
    eq(fromFactory.length, 1)
    eq(fromFactory[0].updated_at, '2026-01-02T03:04:05.000Z', '工厂时钟写入 updated_at')
    eq(factory.countLedgerEntries({ ...scopeA }) > 0, true)

    // ⑧ 不写作者侧/时态表（语义分离）
    for (const table of ['story_prop_states', 'story_facts', 'story_chapter_bindings']) {
      eq(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `store 不得写入 ${table}`)
    }

    // ⑨ 重复启动 db.js：schema 幂等、账本行保留
    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM ocb_fact_ledger').get().n
    db.close()
    db = null
    execFileSync(process.execPath, ['-e', boot], { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    db = new DatabaseSync(dbPath)
    eq(db.prepare('SELECT COUNT(*) AS n FROM ocb_fact_ledger').get().n, beforeCount, '重复启动后账本行保留')
    eq(db.prepare('PRAGMA table_info(ocb_fact_ledger)').all().length, 14, '重复启动后表结构不变')
  } finally {
    if (db) { try { db.close() } catch (_) { /* ignore */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (_) { /* ignore */ }
  }
})

// ── 运行 ────────────────────────────────────────────────────────────────────
let passed = 0
let failed = 0
const failures = []
for (const item of cases) {
  try {
    await item.fn()
    passed += 1
    console.log(`  ✓ ${item.name}`)
  } catch (e) {
    failed += 1
    failures.push({ name: item.name, error: e })
    console.log(`  ✗ ${item.name}`)
    console.log(`    ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e}`)
  }
}
console.log(`\n${passed}/${passed + failed} 用例通过，断言 ${assertions} 条，失败 ${failed} 条`)
if (failed > 0) {
  console.error(`失败用例：${failures.map((f) => f.name).join('；')}`)
  process.exit(1)
}
process.exit(0)
