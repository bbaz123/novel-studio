#!/usr/bin/env node
/**
 * 一键成书 · 整书审读局部修订闭环（book-audit-repair）离线验收（零计费、零网络、零真实模型调用）。
 *
 * 覆盖（P1-2 / task-8 A）：
 *   1) 快照绑定：snapshot_id/base_hash 不符/缺失 → BOOK_AUDIT_REPAIR_HASH_MISMATCH；
 *   2) 授权表重建：target 只来自 finding evidence 锚定、唯一出现、≤5000 字、不得等于整章、
 *      不覆盖 must_keep 硬保护；重复/歧义/重叠/整章 target 一律拒绝；
 *   3) PatchV2 严格流水线：original 不逐字匹配拒绝、未授权 span/issue 拒绝、失败不改正文、
 *      no-op/未 verified/未全部 patched/blocked 都不允许写库；
 *   4) 修后复核：数字对比拦截、must_keep 计数、do_not_add 禁增、注入红线/连续性/质量门禁失败拦截；
 *   5) CAS：写库前重读 sha256(content) 一致才写，并发冲突不改库；ok 才写库、失败不改库；
 *   6) 回执：revision_of / before_sha256 / after_sha256 / stored_sha256 与 HTML 回读一致；
 *   7) 纯模块：无网络/无子进程/无时间随机/不调用模型；不修改入参。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as repair from '../ai/one-click-book/autopilot/book-audit-repair.mjs'
import { htmlToPlain } from '../text-utils.js'

const MODULE_PATH = fileURLToPath(new URL('../ai/one-click-book/autopilot/book-audit-repair.mjs', import.meta.url))

// ── 断言计数与用例队列 ──────────────────────────────────────────────────────
let assertions = 0
const cases = []
const test = (name, fn) => cases.push({ name, fn })
function ok(cond, message = '断言失败') { assertions += 1; assert.ok(cond, message) }
function eq(actual, expected, message = '值不相等') { assertions += 1; assert.equal(actual, expected, message) }
function deq(actual, expected, message = '结构不相等') { assertions += 1; assert.deepEqual(actual, expected, message) }
const clone = (x) => JSON.parse(JSON.stringify(x))
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

// ── 固定夹具（自造小样本，不引用真实作品/数据库） ─────────────────────────────
const BASE_TEXT = [
  '他推开门，间隔比上一章听到的短。',
  '门后是粮道，粮道尽头有一盏灯。三根铁楔分别编号 3、4、5。',
  '辰舟数过，青铜钥匙共有三把，收进左袋。',
].join('\n')
const TARGET_QUOTE = '间隔比上一章听到的短。'
const TARGET_REPLACEMENT = '间隔比先前听到的短。'

function makeFinding(overrides = {}) {
  return {
    id: 'BA-1',
    severity: 'major',
    confidence: 'confirmed',
    action: 'auto_fix',
    scope: 'intra_chapter',
    topic: '元叙述',
    summary: '正文出现章节自指',
    why: '叙述中出现“上一章”',
    suggested_action: '',
    author_question: '',
    options: [],
    acceptance: '',
    must_keep: ['门后是粮道'],
    do_not_add: ['第四根铁楔'],
    evidence: [{ chapter_id: 1, quote: TARGET_QUOTE }],
    ...overrides,
  }
}
function makePayload({ baseText = BASE_TEXT, chapterId = 1, findingId = 'BA-1', patches } = {}) {
  const snap = repair.snapshotOfChapter(baseText, chapterId)
  return {
    schema_version: 2,
    snapshot_id: snap.snapshot_id,
    base_hash: snap.body_hash,
    patches: patches || [{
      patch_id: 'p-BA-1-1', group_id: 'g-BA-1-1', issue_ids: [findingId],
      span_id: `ba-${findingId}-t1`, op: 'replace',
      original: TARGET_QUOTE, replacement: TARGET_REPLACEMENT, reason: '处理 BA-1：删去元叙述',
    }],
  }
}
function baseOpts(overrides = {}) {
  const finding = overrides.finding || makeFinding()
  const baseText = overrides.baseText === undefined ? BASE_TEXT : overrides.baseText
  const chapterId = overrides.chapterId === undefined ? 1 : overrides.chapterId
  return {
    finding, baseText, chapterId,
    payload: overrides.payload || makePayload({ baseText, chapterId, findingId: finding.id }),
    expectedStoredSha256: overrides.expectedStoredSha256 === undefined
      ? repair.sha256Hex(repair.plainToStoredHtml(baseText))
      : overrides.expectedStoredSha256,
    auditHash: 'a'.repeat(64),
    contentHash: 'c'.repeat(64),
    revisionOf: 'commit:run-test:1',
    deps: overrides.deps,
    ...overrides,
  }
}

// ── 01 导出 / 常量 / 纯模块约束 ──────────────────────────────────────────────
test('R-01 导出齐全：协议版本/常量/错误码/函数；纯模块无网络/无子进程/无时间随机/不调用模型', () => {
  eq(repair.BOOK_AUDIT_REPAIR_PROTOCOL_VERSION, 2)
  eq(repair.BOOK_AUDIT_REPAIR_MAX_TARGET_CHARS, 5000)
  deq([...repair.BOOK_AUDIT_REPAIR_DECISIONS], ['keep', 'fix', 'defer', 'author_decision'])
  eq(repair.BOOK_AUDIT_REPAIR_ERROR_CODES.HASH_MISMATCH, 'BOOK_AUDIT_REPAIR_HASH_MISMATCH')
  eq(repair.BOOK_AUDIT_REPAIR_ERROR_CODES.CAS_MISMATCH, 'BOOK_AUDIT_REPAIR_CAS_MISMATCH')
  eq(repair.BOOK_AUDIT_REPAIR_ERROR_CODES.NUMBER_CHANGED, 'BOOK_AUDIT_REPAIR_NUMBER_CHANGED')
  eq(repair.BOOK_AUDIT_REPAIR_ERROR_CODES.MUST_KEEP_VIOLATED, 'BOOK_AUDIT_REPAIR_MUST_KEEP_VIOLATED')
  eq(repair.BOOK_AUDIT_REPAIR_ERROR_CODES.DO_NOT_ADD_VIOLATED, 'BOOK_AUDIT_REPAIR_DO_NOT_ADD_VIOLATED')
  for (const name of ['planBookAuditRepair', 'applyBookAuditRepair', 'buildRepairTargets', 'snapshotOfChapter', 'plainToStoredHtml', 'sha256Hex', 'loadRevisionPatchEngines']) {
    eq(typeof repair[name], 'function', `缺少导出函数 ${name}`)
  }
  eq(typeof repair.BookAuditRepairError, 'function')
  const source = fs.readFileSync(MODULE_PATH, 'utf8')
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  ok(!/node:fs|node:child_process|node:http|node:https|node:net|node:dns/.test(codeOnly), '不得引入 I/O/子进程/网络模块')
  ok(!/\bfetch\s*\(|callModel|XMLHttpRequest/.test(codeOnly), '不得发起网络/模型调用')
  ok(!/\bDate\b|Math\.random|process\./.test(codeOnly), '不得依赖时间、随机或进程状态')
  ok(!/^import\s+(?:[^'"]*?\s+from\s+)?['"](?!node:crypto['"]|\.\.\/)/m.test(codeOnly), '只允许 node:crypto 与仓内相对路径的静态导入')
})

// ── 02 快照与存储 HTML 回读 ──────────────────────────────────────────────────
test('R-02 快照口径与 revision-patch.snapshotOf 一致；plainToStoredHtml 可被 htmlToPlain 逐字回读', async () => {
  const snap = repair.snapshotOfChapter(BASE_TEXT, 7)
  eq(snap.schema_version, 2)
  eq(snap.chapter_id, '7')
  eq(snap.body_hash, `sha256:${repair.sha256Hex(BASE_TEXT)}`)
  eq(snap.snapshot_id, `7@${snap.body_hash}`)
  eq(snap.body_text, BASE_TEXT)
  const { RP } = await repair.loadRevisionPatchEngines()
  const ref = RP.snapshotOf(BASE_TEXT, { chapter_id: 7, sha256: repair.sha256Hex })
  eq(snap.body_hash, ref.body_hash, '与 RP.snapshotOf 的 body_hash 同口径')
  eq(snap.snapshot_id, ref.snapshot_id, '与 RP.snapshotOf 的 snapshot_id 同口径')

  for (const sample of [
    '第一段。\n第二段。',
    '第一段。\n\n第二段。\n第三段。',
    '含 <标签> & 符号 &amp; 的字面文本。',
    '',
    '只有一行。',
  ]) {
    const html = repair.plainToStoredHtml(sample)
    if (!sample.trim()) eq(html, '', '空白正文 → 空 HTML')
    else eq(htmlToPlain(html), sample, `HTML 回读必须逐字等于原文：${JSON.stringify(sample.slice(0, 16))}`)
  }
})

// ── 03 授权 target 重建 ─────────────────────────────────────────────────────
test('R-03 buildRepairTargets：只认 evidence 唯一锚定、≤5000 字、非整章、不覆盖 must_keep；歧义/重复/重叠拒绝', () => {
  const finding = makeFinding()
  const built = repair.buildRepairTargets({ finding, baseText: BASE_TEXT, chapterId: 1 })
  eq(built.targets.length, 1)
  const t = built.targets[0]
  eq(t.span_id, 'ba-BA-1-t1')
  eq(t.kind, 'authorized_fragment')
  eq(t.text, TARGET_QUOTE)
  eq(t.start, BASE_TEXT.indexOf(TARGET_QUOTE))
  eq(t.end, t.start + TARGET_QUOTE.length)
  deq(t.allowed_ops, ['replace', 'delete'])
  ok(built.protected.some((p) => p.text === '门后是粮道' && p.start === BASE_TEXT.indexOf('门后是粮道')), 'must_keep 逐字区间进入 protected')

  // 引文出现两次 → 歧义拒绝
  const ambiguousText = '同一句旧话在这里。中间隔开。同一句旧话在这里。'
  const amb = repair.buildRepairTargets({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: '同一句旧话在这里。' }] }),
    baseText: ambiguousText, chapterId: 1,
  })
  eq(amb.targets.length, 0)
  eq(amb.rejected[0].code, 'TARGET_AMBIGUOUS')

  // 引文不在正文 → 拒绝
  const miss = repair.buildRepairTargets({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: '正文里没有这句。' }] }),
    baseText: BASE_TEXT, chapterId: 1,
  })
  eq(miss.targets.length, 0)
  eq(miss.rejected[0].code, 'TARGET_NOT_FOUND')

  // 重复引文只登记一次
  const dup = repair.buildRepairTargets({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: TARGET_QUOTE }, { chapter_id: 1, quote: TARGET_QUOTE }] }),
    baseText: BASE_TEXT, chapterId: 1,
  })
  eq(dup.targets.length, 1)
  ok(dup.rejected.some((r) => r.code === 'TARGET_DUPLICATE_QUOTE'))

  // 引文等于整章 → 拒绝（禁止整章重写）
  const tinyBase = '整章只有这一句话。'
  const whole = repair.buildRepairTargets({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: tinyBase }] }),
    baseText: tinyBase, chapterId: 1,
  })
  eq(whole.targets.length, 0)
  eq(whole.rejected[0].code, 'TARGET_IS_WHOLE_CHAPTER')

  // 引文超过 5000 字 → 拒绝
  const longQuote = '长'.repeat(5001)
  const longBase = `${longQuote}尾巴。`
  const tooLong = repair.buildRepairTargets({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: longQuote }] }),
    baseText: longBase, chapterId: 1,
  })
  eq(tooLong.targets.length, 0)
  eq(tooLong.rejected[0].code, 'TARGET_TOO_LONG')

  // 与 must_keep 硬保护重叠 → 拒绝
  const overlap = repair.buildRepairTargets({
    finding: makeFinding({
      evidence: [{ chapter_id: 1, quote: '门后是粮道，粮道尽头有一盏灯。' }],
      must_keep: ['粮道尽头有一盏灯'],
    }),
    baseText: BASE_TEXT, chapterId: 1,
  })
  eq(overlap.targets.length, 0)
  eq(overlap.rejected[0].code, 'TARGET_OVERLAPS_MUST_KEEP')

  // 两条 evidence 引文互相重叠 → 只保留长者/前者
  const overlapping = repair.buildRepairTargets({
    finding: makeFinding({
      evidence: [
        { chapter_id: 1, quote: '门后是粮道，粮道尽头有一盏灯。' },
        { chapter_id: 1, quote: '粮道尽头有一盏灯' },
      ],
      must_keep: [],
    }),
    baseText: BASE_TEXT, chapterId: 1,
  })
  eq(overlapping.targets.length, 1)
  ok(overlapping.rejected.some((r) => r.code === 'TARGET_OVERLAP'))
})

// ── 04 正常路径 plan ────────────────────────────────────────────────────────
test('R-04 正常局部修订：PatchV2 校验 + 安全门禁 + 组合核验 + 修后门禁全过才返回 ok 与回执', async () => {
  const input = baseOpts()
  const res = await repair.planBookAuditRepair(input)
  eq(res.ok, true, `应通过（${res.code} ${JSON.stringify(res.errors)}）`)
  eq(res.code, '')
  deq(res.errors, [])
  deq(res.blocked, [])
  deq(res.unresolved, [])
  eq(res.updatedText, BASE_TEXT.replace(TARGET_QUOTE, TARGET_REPLACEMENT))
  eq(res.storedHtml, repair.plainToStoredHtml(res.updatedText))
  eq(htmlToPlain(res.storedHtml), res.updatedText, '落库 HTML 回读一致')
  eq(res.coverage.length, 1)
  eq(res.coverage[0].issue_id, 'BA-1')
  eq(res.coverage[0].status, 'patched')
  eq(res.applied.length, 1)
  eq(res.gates.numbers.ok, true)
  eq(res.gates.must_keep.ok, true)
  eq(res.gates.do_not_add.ok, true)
  eq(res.gates.safety.ok, true)
  eq(res.gates.safety.verified, true)
  eq(res.receipt.kind, 'BOOK_AUDIT_REPAIR')
  eq(res.receipt.protocol_version, 2)
  eq(res.receipt.finding_id, 'BA-1')
  eq(res.receipt.chapter_id, 1)
  eq(res.receipt.revision_of, 'commit:run-test:1')
  eq(res.receipt.before_sha256, repair.sha256Hex(BASE_TEXT))
  eq(res.receipt.after_sha256, repair.sha256Hex(res.updatedText))
  eq(res.receipt.before_stored_sha256, repair.sha256Hex(repair.plainToStoredHtml(BASE_TEXT)))
  eq(res.receipt.stored_sha256, repair.sha256Hex(res.storedHtml))
  eq(res.receipt.audit_hash, 'a'.repeat(64))
  eq(res.receipt.content_hash, 'c'.repeat(64))
  eq(res.receipt.applied_count, 1)
})

test('R-04b 多条补丁/两个授权 target 与 delete 操作：只改授权范围内文字，其余逐字不变', async () => {
  const evidence = [{ chapter_id: 1, quote: TARGET_QUOTE }, { chapter_id: 1, quote: '辰舟数过，青铜钥匙共有三把，收进左袋。' }]
  const finding = makeFinding({ evidence, must_keep: ['门后是粮道'], do_not_add: ['第四根铁楔'] })
  const payload = makePayload({
    findingId: finding.id,
    patches: [
      { patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: TARGET_QUOTE, replacement: TARGET_REPLACEMENT, reason: '处理 BA-1' },
      { patch_id: 'p2', group_id: 'g2', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t2', op: 'delete', original: '辰舟数过，青铜钥匙共有三把，收进左袋。', replacement: '', reason: '处理 BA-1：删去重复清点' },
    ],
  })
  const res = await repair.planBookAuditRepair(baseOpts({ finding, payload }))
  eq(res.ok, true, `应通过（${res.code} ${JSON.stringify(res.errors)}）`)
  eq(res.applied.length, 2)
  ok(!res.updatedText.includes(TARGET_QUOTE), 'target1 已替换')
  ok(!res.updatedText.includes('青铜钥匙共有三把'), 'target2 已删除')
  ok(res.updatedText.startsWith('他推开门，间隔比先前听到的短。\n门后是粮道，粮道尽头有一盏灯。三根铁楔分别编号 3、4、5。'), '未授权文字逐字不变')
  eq(res.gates.numbers.ok, true, '数字未变')
})

// ── 05 快照 / 哈希不匹配 ────────────────────────────────────────────────────
test('R-05 snapshot_id / base_hash 不符或缺失 → BOOK_AUDIT_REPAIR_HASH_MISMATCH（不进入流水线）', async () => {
  const good = makePayload()
  const cases = [
    ['base_hash 不符', { ...good, base_hash: `sha256:${'0'.repeat(64)}` }, 'stale_base_hash'],
    ['base_hash 缺失', { ...good, base_hash: '' }, 'base_hash_missing'],
    ['snapshot_id 不符', { ...good, snapshot_id: '1@sha256:deadbeef' }, 'stale_snapshot'],
    ['snapshot_id 缺失', { ...good, snapshot_id: undefined }, 'snapshot_id_missing'],
    ['schema_version 非 2', { ...good, schema_version: 1 }, 'schema_version_mismatch'],
  ]
  for (const [label, payload, reason] of cases) {
    const res = await repair.planBookAuditRepair(baseOpts({ payload }))
    eq(res.ok, false, `${label} 必须拒绝`)
    eq(res.code, 'BOOK_AUDIT_REPAIR_HASH_MISMATCH', `${label} 错误码`)
    ok(res.errors.some((e) => e.code === reason), `${label} 应带 ${reason}：${JSON.stringify(res.errors)}`)
    eq(res.updatedText, '', `${label} 不产出候选正文`)
    eq(res.receipt, null)
  }
  const badPayload = await repair.planBookAuditRepair(baseOpts({ payload: 'not-an-object' }))
  eq(badPayload.ok, false)
  eq(badPayload.code, 'BOOK_AUDIT_REPAIR_PAYLOAD_INVALID')
})

// ── 06 original 不逐字匹配 / 未授权 span / issue 越界 / no-op ───────────────
test('R-06 original 不逐字匹配、未授权 span、issue 未选/越界都拒绝执行；不回退整章重写', async () => {
  const base = baseOpts()
  const wrongOriginal = makePayload({
    patches: [{
      patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace',
      original: '间隔比上一章听到的长。', replacement: TARGET_REPLACEMENT, reason: '处理 BA-1',
    }],
  })
  const r1 = await repair.planBookAuditRepair(baseOpts({ payload: wrongOriginal }))
  eq(r1.ok, false)
  eq(r1.code, 'BOOK_AUDIT_REPAIR_PIPELINE_FAILED')
  // 授权表路径按「授权条目登记的逐字原文」认身份：original 与授权原文不一致 → out_of_scope（不猜测近似文本）
  ok(r1.errors.some((e) => ['out_of_scope', 'anchor_mismatch'].includes(e.code)), `original 不逐字匹配必须拒绝：${JSON.stringify(r1.errors)}`)
  ok(r1.errors.some((e) => String(e.message || '').includes('授权表登记的跨度') || String(e.message || '').includes('不逐字相等')), '错误信息应说明未落在授权原文/逐字不等')

  const unauthorizedSpan = makePayload({
    patches: [{
      patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'p1', op: 'replace',
      original: TARGET_QUOTE, replacement: TARGET_REPLACEMENT, reason: '处理 BA-1',
    }],
  })
  const r2 = await repair.planBookAuditRepair(baseOpts({ payload: unauthorizedSpan }))
  eq(r2.ok, false)
  eq(r2.code, 'BOOK_AUDIT_REPAIR_PIPELINE_FAILED')
  ok(r2.errors.some((e) => e.code === 'out_of_scope'), `应报 out_of_scope：${JSON.stringify(r2.errors)}`)

  const wrongIssue = makePayload({
    patches: [{
      patch_id: 'p', group_id: 'g', issue_ids: ['BA-999'], span_id: 'ba-BA-1-t1', op: 'replace',
      original: TARGET_QUOTE, replacement: TARGET_REPLACEMENT, reason: '处理 BA-999',
    }],
  })
  const r3 = await repair.planBookAuditRepair(baseOpts({ payload: wrongIssue }))
  eq(r3.ok, false)
  ok(r3.code === 'BOOK_AUDIT_REPAIR_PIPELINE_FAILED' || r3.code === 'BOOK_AUDIT_REPAIR_UNRESOLVED')
  ok(r3.errors.some((e) => ['out_of_scope', 'selection_mismatch'].includes(e.code)), `应报越界/选择不匹配：${JSON.stringify(r3.errors)}`)

  // 只给 keep 处置（无补丁）→ 覆盖表 keep 不是 patched → 拒绝
  const keepOnly = makePayload({ patches: [] })
  keepOnly.dispositions = [{ issue_id: 'BA-1', status: 'keep', reason: '不改' }]
  const r4 = await repair.planBookAuditRepair(baseOpts({ payload: keepOnly }))
  eq(r4.ok, false)
  ok(['BOOK_AUDIT_REPAIR_UNRESOLVED', 'BOOK_AUDIT_REPAIR_SAFETY_BLOCKED', 'BOOK_AUDIT_REPAIR_NOT_VERIFIED'].includes(r4.code), `keep-only 必须拒绝：${r4.code}`)
  ok(!r4.ok && r4.receipt === null)
})

// ── 07 target 被拒时整次拒绝（歧义/整章/must_keep 重叠） ───────────────────
test('R-07 无可用授权 target（歧义/整章/与 must_keep 重叠）→ BOOK_AUDIT_REPAIR_TARGET_REJECTED', async () => {
  const ambiguousText = '同一句旧话在这里。中间隔开。同一句旧话在这里。'
  const r1 = await repair.planBookAuditRepair(baseOpts({
    baseText: ambiguousText,
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: '同一句旧话在这里。' }], must_keep: [], do_not_add: [] }),
    payload: { schema_version: 2, snapshot_id: repair.snapshotOfChapter(ambiguousText, 1).snapshot_id, base_hash: repair.snapshotOfChapter(ambiguousText, 1).body_hash, patches: [{ patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '同一句旧话在这里。', replacement: '同一句新话在这里。', reason: '处理 BA-1' }] },
  }))
  eq(r1.ok, false)
  eq(r1.code, 'BOOK_AUDIT_REPAIR_TARGET_REJECTED')
  ok(r1.rejected_targets.some((r) => r.code === 'TARGET_AMBIGUOUS'))

  const tinyBase = '整章只有这一句话。'
  const r2 = await repair.planBookAuditRepair(baseOpts({
    baseText: tinyBase,
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: tinyBase }], must_keep: [], do_not_add: [] }),
    payload: makePayload({ baseText: tinyBase, patches: [{ patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: tinyBase, replacement: '整章只有那一句话。', reason: '处理 BA-1' }] }),
  }))
  eq(r2.ok, false)
  eq(r2.code, 'BOOK_AUDIT_REPAIR_TARGET_REJECTED')
  ok(r2.rejected_targets.some((r) => r.code === 'TARGET_IS_WHOLE_CHAPTER'))

  const r3 = await repair.planBookAuditRepair(baseOpts({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: '门后是粮道，粮道尽头有一盏灯。' }], must_keep: ['粮道尽头有一盏灯'] }),
    payload: makePayload({
      patches: [{ patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '门后是粮道，粮道尽头有一盏灯。', replacement: '门后是粮道，粮道尽头没有灯。', reason: '处理 BA-1' }],
    }),
  }))
  eq(r3.ok, false)
  eq(r3.code, 'BOOK_AUDIT_REPAIR_TARGET_REJECTED')
  ok(r3.rejected_targets.some((r) => r.code === 'TARGET_OVERLAPS_MUST_KEEP'))
})

// ── 08 数字对比拦截 ─────────────────────────────────────────────────────────
test('R-08 数字 token 对比拦截：改数字（缺失/改值/新增）→ BOOK_AUDIT_REPAIR_NUMBER_CHANGED，不写库', async () => {
  const quote = '三根铁楔分别编号 3、4、5。'
  const finding = makeFinding({ evidence: [{ chapter_id: 1, quote }], must_keep: ['门后是粮道'], do_not_add: ['第四根铁楔'] })
  for (const [label, replacement, expectedKinds] of [
    ['改值', '三根铁楔分别编号 3、4、6。', ['missing', 'added']],
    ['删数字', '三根铁楔分别编号 3、4。', ['missing']],
    ['加数字', '三根铁楔分别编号 3、4、5，共 9 处。', ['added']],
  ]) {
    const payload = makePayload({
      findingId: finding.id,
      patches: [{ patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: quote, replacement, reason: '处理 BA-1' }],
    })
    const res = await repair.planBookAuditRepair(baseOpts({ finding, payload }))
    eq(res.ok, false, `${label} 必须被数字对比拦截（实际 ${res.ok} ${res.code}）`)
    eq(res.code, 'BOOK_AUDIT_REPAIR_NUMBER_CHANGED', `${label} 错误码`)
    eq(res.gates.numbers.ok, false)
    eq(res.gates.numbers.preserved, false)
    for (const kind of expectedKinds) ok(res.gates.numbers[kind].length > 0, `${label} 应报告 ${kind}：${JSON.stringify(res.gates.numbers)}`)
    eq(res.receipt, null)
  }
})

// ── 09 do_not_add 禁增 ──────────────────────────────────────────────────────
test('R-09 do_not_add 禁增：替换文本新增禁用内容 → BOOK_AUDIT_REPAIR_DO_NOT_ADD_VIOLATED', async () => {
  const payload = makePayload({
    patches: [{
      patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace',
      original: TARGET_QUOTE, replacement: '间隔比先前听到的短，第四根铁楔不在这里。', reason: '处理 BA-1',
    }],
  })
  const res = await repair.planBookAuditRepair(baseOpts({ payload }))
  eq(res.ok, false, `应被 do_not_add 拦截（实际 ${res.ok} ${res.code} ${JSON.stringify(res.errors)}）`)
  eq(res.code, 'BOOK_AUDIT_REPAIR_DO_NOT_ADD_VIOLATED')
  eq(res.gates.do_not_add.ok, false)
  ok(res.gates.do_not_add.violated.some((v) => v.item === '第四根铁楔' && v.after === 1 && v.before === 0))
  eq(res.receipt, null)
})

// ── 10 注入门禁（红线/连续性/质量）失败拦截 ──────────────────────────────────
test('R-10 注入的修后门禁：红线 legacy 增加 / 连续性 critical 增加 / 质量 ok=false / 回调抛错 → 全部阻断写库', async () => {
  const baseInput = baseOpts()
  // 红线：after legacy 比 before 多
  const r1 = await repair.planBookAuditRepair({
    ...baseInput,
    deps: { scanRedlines: ({ phase }) => (phase === 'before' ? { hits: [], total: 0 } : { hits: [{ pattern: '嘴角', kind: 'word', count: 1, sourced: false }], total: 1 }) },
  })
  eq(r1.ok, false)
  eq(r1.code, 'BOOK_AUDIT_REPAIR_GATE_FAILED')
  eq(r1.gates.redlines.ok, false)
  eq(r1.gates.redlines.before.legacy, 0)
  eq(r1.gates.redlines.after.legacy, 1)

  // 连续性：after 出现额外 critical
  const r2 = await repair.planBookAuditRepair({
    ...baseInput,
    deps: { continuityCheck: ({ phase }) => ({ status: phase === 'before' ? 'pass' : 'fail', findings: phase === 'before' ? [] : [{ severity: 'critical', message: '时间线硬冲突' }] }) },
  })
  eq(r2.ok, false)
  eq(r2.code, 'BOOK_AUDIT_REPAIR_GATE_FAILED')
  eq(r2.gates.continuity.ok, false)
  eq(r2.gates.continuity.before.critical, 0)
  eq(r2.gates.continuity.after.critical, 1)

  // 质量门禁：after ok=false
  const r3 = await repair.planBookAuditRepair({
    ...baseInput,
    deps: { qualityCheck: ({ phase }) => ({ ok: phase === 'before', issues: phase === 'before' ? [] : [{ code: 'TOO_SHORT' }] }) },
  })
  eq(r3.ok, false)
  eq(r3.code, 'BOOK_AUDIT_REPAIR_GATE_FAILED')
  eq(r3.gates.quality.ok, false)

  // 回调抛错：fail-closed
  const r4 = await repair.planBookAuditRepair({
    ...baseInput,
    deps: { scanRedlines: () => { throw new Error('扫描器崩了') } },
  })
  eq(r4.ok, false)
  eq(r4.code, 'BOOK_AUDIT_REPAIR_GATE_FAILED')
  eq(r4.gates.redlines.ok, false)
  ok(String(r4.gates.redlines.error).includes('扫描器崩了'))

  // 连续性门禁不可用（unknown）→ fail-closed，不当作通过
  const r4b = await repair.planBookAuditRepair({
    ...baseInput,
    deps: { continuityCheck: () => ({ status: 'unknown', ok: false, findings: [], skipped_reason: 'CONTINUITY_GUARD_UNAVAILABLE' }) },
  })
  eq(r4b.ok, false)
  eq(r4b.code, 'BOOK_AUDIT_REPAIR_GATE_FAILED')
  eq(r4b.gates.continuity.ok, false)

  // 门禁通过（红线不增加、连续性不增加、质量 ok）→ ok
  const r5 = await repair.planBookAuditRepair({
    ...baseInput,
    deps: {
      scanRedlines: () => ({ legacy_total: 1, sourced_total: 2, total: 3 }),
      continuityCheck: () => ({ status: 'pass', findings: [] }),
      qualityCheck: () => ({ ok: true, issues: [] }),
    },
  })
  eq(r5.ok, true, `门禁不变差应放行（${r5.code}）`)
  eq(r5.gates.redlines.ok, true)
  eq(r5.gates.redlines.before.legacy, 1)
  eq(r5.gates.continuity.ok, true)
  eq(r5.gates.quality.ok, true)
})

// ── 11 CAS 与写库门禁（applyBookAuditRepair） ───────────────────────────────
test('R-11 写库前 CAS：并发修改 → CAS_MISMATCH 不写；ok 才写一次；plan 失败/缺 IO/写失败都不写库', async () => {
  const input = baseOpts()
  const baseHtml = repair.plainToStoredHtml(BASE_TEXT)
  const expectedStored = repair.sha256Hex(baseHtml)
  eq(input.expectedStoredSha256, expectedStored)

  // ① 正常：CAS 通过 → write 恰一次，携带 updatedText/storedHtml/receipt
  let currentRaw = baseHtml
  const writes = []
  const rOk = await repair.applyBookAuditRepair(
    { ...input, expectedStoredSha256: expectedStored },
    { readCurrentRawContent: () => currentRaw, write: (plan) => { writes.push(plan); return { version_id: 9, receipt: plan.receipt } } },
  )
  eq(rOk.ok, true, `应写库成功（${rOk.code}）`)
  eq(writes.length, 1)
  eq(rOk.cas.ok, true)
  eq(writes[0].updatedText, BASE_TEXT.replace(TARGET_QUOTE, TARGET_REPLACEMENT))
  eq(writes[0].storedHtml, repair.plainToStoredHtml(writes[0].updatedText))
  eq(writes[0].receipt.stored_sha256, repair.sha256Hex(writes[0].storedHtml))
  eq(rOk.receipt.stored_sha256, repair.sha256Hex(baseHtml.replace(/<p>他推开门，间隔比上一章听到的短。<\/p>/, '<p>他推开门，间隔比先前听到的短。</p>')))
  eq(rOk.written.version_id, 9)

  // ② 并发修改：重读 rawContent 的 sha256 已变 → CAS 冲突，不调用 write
  let concurrentWrites = 0
  const rCas = await repair.applyBookAuditRepair(
    { ...input, expectedStoredSha256: expectedStored },
    { readCurrentRawContent: () => baseHtml.replace('粮道', '河道（作者刚改）'), write: () => { concurrentWrites += 1; return { receipt: {} } } },
  )
  eq(rCas.ok, false)
  eq(rCas.code, 'BOOK_AUDIT_REPAIR_CAS_MISMATCH')
  eq(concurrentWrites, 0, 'CAS 冲突绝不写库')
  eq(rCas.receipt, null)

  // ③ plan 失败（数字被改）→ 不调用 write / 不读库
  let failedWrites = 0
  let failedReads = 0
  const badInput = baseOpts({
    finding: makeFinding({ evidence: [{ chapter_id: 1, quote: '三根铁楔分别编号 3、4、5。' }], must_keep: ['门后是粮道'], do_not_add: ['第四根铁楔'] }),
    payload: makePayload({
      findingId: 'BA-1',
      patches: [{ patch_id: 'p', group_id: 'g', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '三根铁楔分别编号 3、4、5。', replacement: '三根铁楔分别编号 3、4、6。', reason: '处理 BA-1' }],
    }),
  })
  const rBad = await repair.applyBookAuditRepair(badInput, {
    readCurrentRawContent: () => { failedReads += 1; return baseHtml },
    write: () => { failedWrites += 1; return { receipt: {} } },
  })
  eq(rBad.ok, false)
  eq(rBad.code, 'BOOK_AUDIT_REPAIR_NUMBER_CHANGED')
  eq(failedWrites, 0, 'plan 失败绝不写库')
  eq(failedReads, 0, 'plan 失败不必重读库')
  eq(rBad.cas.skipped, true)

  // ④ 缺 IO / 缺 expectedStoredSha256 → CAS_MISMATCH 不写
  let noIoWrites = 0
  const rNoIo = await repair.applyBookAuditRepair(input, { write: () => { noIoWrites += 1; return {} } })
  eq(rNoIo.ok, false)
  eq(rNoIo.code, 'BOOK_AUDIT_REPAIR_CAS_MISMATCH')
  eq(noIoWrites, 0)
  const rNoExpected = await repair.applyBookAuditRepair(
    { ...input, expectedStoredSha256: '' },
    { readCurrentRawContent: () => baseHtml, write: () => { noIoWrites += 1; return {} } },
  )
  eq(rNoExpected.ok, false)
  eq(rNoExpected.code, 'BOOK_AUDIT_REPAIR_CAS_MISMATCH')
  eq(noIoWrites, 0)

  // ⑤ io.write 抛错 → WRITE_FAILED，不返回成功回执
  const rWriteErr = await repair.applyBookAuditRepair(input, {
    readCurrentRawContent: () => baseHtml,
    write: () => { throw new Error('数据库事务失败') },
  })
  eq(rWriteErr.ok, false)
  eq(rWriteErr.code, 'BOOK_AUDIT_REPAIR_WRITE_FAILED')
  ok(rWriteErr.errors[0].message.includes('数据库事务失败'))
  eq(rWriteErr.receipt, null)
})

// ── 12 入参不可变 / 确定性 / 零模型调用 ──────────────────────────────────────
test('R-12 不修改入参（冻结对象可调用）；同输入重复 plan 结果一致；无模型/计费调用', async () => {
  const input = baseOpts()
  deepFreeze(input)
  const snapshotBefore = JSON.stringify(input)
  const a = await repair.planBookAuditRepair(input)
  const b = await repair.planBookAuditRepair(clone(baseOpts()))
  eq(a.ok, true)
  eq(a.updatedText, b.updatedText)
  eq(a.receipt.after_sha256, b.receipt.after_sha256)
  eq(a.receipt.stored_sha256, b.receipt.stored_sha256)
  eq(JSON.stringify(input), snapshotBefore, '入参未被修改')
  eq(a.updatedText, BASE_TEXT.replace(TARGET_QUOTE, TARGET_REPLACEMENT))
  // 零模型调用：模块源码不含 callModel / 费用相关调用，且不 import engine/service/http
  const source = fs.readFileSync(MODULE_PATH, 'utf8')
  ok(!/from\s+['"][^'"]*(engine|service|store)\.mjs['"]/.test(source), '不得 import engine/service/store')
  ok(!/priceTable|recordUsage|#callPaid|callModel/.test(source), '无计费/模型调用逻辑')
})

// ── 13 HTML 保真（CR-03）：只替换授权片段，未授权 HTML 字节不变；不一致 fail-closed ──
test('R-13 局部修订保真：含 h2/strong/em/br 的章节只改授权片段，未授权 HTML 逐字节不变；baseRaw 不一致拒绝', async () => {
  const richHtml = '<h2>第一节</h2><p><strong>甲</strong>乙<em>丙</em></p><p>丁<br>戊</p>'
  const richText = htmlToPlain(richHtml)
  eq(richText, '第一节\n甲乙丙\n丁\n戊', '夹具纯文本形状')
  // 1) 只替换普通文本「乙」：相邻 strong/em 标签、h2、br、其他段落全部逐字节不变
  {
    const finding = makeFinding({ evidence: [{ chapter_id: 1, quote: '乙' }], must_keep: [], do_not_add: [] })
    const payload = makePayload({
      baseText: richText, findingId: finding.id,
      patches: [{ patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '乙', replacement: '己', reason: '处理 BA-1' }],
    })
    const res = await repair.planBookAuditRepair(baseOpts({
      finding, baseText: richText, payload, baseRaw: richHtml,
      expectedStoredSha256: repair.sha256Hex(richHtml),
    }))
    eq(res.ok, true, `应通过（${res.code} ${JSON.stringify(res.errors)}）`)
    eq(res.storedHtml, '<h2>第一节</h2><p><strong>甲</strong>己<em>丙</em></p><p>丁<br>戊</p>', '只改授权字符，其余 HTML 逐字节不变')
    eq(htmlToPlain(res.storedHtml), res.updatedText, '回读纯文本一致')
    eq(res.receipt.before_stored_sha256, repair.sha256Hex(richHtml), '回执 CAS 基准是原始 HTML')
    eq(res.receipt.stored_sha256, repair.sha256Hex(res.storedHtml), '回执 stored_sha256 对应新 HTML')
  }
  // 2) 替换文本含换行：落库为 <br> 且回读一致；替换范围外的标签仍不变
  {
    const finding = makeFinding({ evidence: [{ chapter_id: 1, quote: '乙' }], must_keep: [], do_not_add: [] })
    const payload = makePayload({
      baseText: richText, findingId: finding.id,
      patches: [{ patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '乙', replacement: '己\n庚', reason: '处理 BA-1' }],
    })
    const res = await repair.planBookAuditRepair(baseOpts({
      finding, baseText: richText, payload, baseRaw: richHtml,
      expectedStoredSha256: repair.sha256Hex(richHtml),
    }))
    eq(res.ok, true, `含换行替换应通过（${res.code} ${JSON.stringify(res.errors)}）`)
    eq(res.storedHtml, '<h2>第一节</h2><p><strong>甲</strong>己<br>庚<em>丙</em></p><p>丁<br>戊</p>', '换行转 <br> 且未授权 HTML 不变')
    eq(htmlToPlain(res.storedHtml), res.updatedText, '含换行回读一致')
  }
  // 3) baseRaw 与 baseText 不一致 → fail-closed（不整章重写、不写库）
  {
    const finding = makeFinding({ evidence: [{ chapter_id: 1, quote: '乙' }], must_keep: [], do_not_add: [] })
    const payload = makePayload({
      baseText: richText, findingId: finding.id,
      patches: [{ patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace', original: '乙', replacement: '己', reason: '处理 BA-1' }],
    })
    const bad = await repair.planBookAuditRepair(baseOpts({
      finding, baseText: richText, payload, baseRaw: '<p>另一份正文</p>',
      expectedStoredSha256: repair.sha256Hex('<p>另一份正文</p>'),
    }))
    eq(bad.ok, false, 'baseRaw 不一致必须拒绝')
    eq(bad.code, 'BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH')
    eq(bad.storedHtml, '')
    const badSha = await repair.planBookAuditRepair(baseOpts({
      finding, baseText: richText, payload, baseRaw: richHtml,
      expectedStoredSha256: repair.sha256Hex('<p>过期版本</p>'),
    }))
    eq(badSha.ok, false, 'expectedStoredSha256 不一致必须拒绝')
    eq(badSha.code, 'BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH')
  }
})

// ── 14 跨块/跨标签边界（N-01）：不允许写出结构损坏的 HTML ─────────────────────
test('R-14 跨标题/内联标签/段落边界的局部修订：失衡 HTML fail-closed；整段删除等安全折叠仍可用', async () => {
  const runCase = async ({ raw, quote, replacement, expectOk, expectHtml = '' }) => {
    const text = htmlToPlain(raw)
    ok(text.includes(quote), `夹具引文应存在：${JSON.stringify(quote)} / ${JSON.stringify(text)}`)
    const finding = makeFinding({ evidence: [{ chapter_id: 1, quote }], must_keep: [], do_not_add: [] })
    const payload = makePayload({
      baseText: text, findingId: finding.id,
      patches: [{
        patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'replace',
        original: quote, replacement, reason: '处理 BA-1',
      }],
    })
    const opts = baseOpts({
      finding, baseText: text, payload, baseRaw: raw,
      expectedStoredSha256: repair.sha256Hex(raw),
    })
    const res = await repair.planBookAuditRepair(opts)
    if (expectOk) {
      eq(res.ok, true, `应安全通过（${res.code} ${JSON.stringify(res.errors)}）`)
      eq(res.storedHtml, expectHtml)
      eq(htmlToPlain(res.storedHtml), res.updatedText)
      eq(repair.isBalancedStoredHtml(res.storedHtml), true)
      return
    }
    eq(res.ok, false, '会写出失衡 HTML 的修订必须拒绝')
    eq(res.code, 'BOOK_AUDIT_REPAIR_STORED_HTML_MISMATCH')
    eq(res.storedHtml, '', '拒绝时不得返回可写回的 HTML')
    ok(res.errors.some((e) => String(e.message || '').includes('tag_imbalance')), '错误说明应指向 tag_imbalance')
    let writes = 0
    const ap = await repair.applyBookAuditRepair(opts, {
      readCurrentRawContent: () => raw,
      write: () => { writes += 1; return {} },
    })
    eq(ap.ok, false)
    eq(writes, 0, '拒绝后绝不调用写库回调')
  }
  // 审查报告原始复现：跨 h2 与 strong 边界会留下孤立 </strong> / 未闭合 h2 → 拒绝
  await runCase({
    raw: '<h2>第一节的完整标题</h2><p><strong>甲走进来</strong>乙跑<em>丙</em>。</p>',
    quote: '完整标题\n甲走进来', replacement: '新', expectOk: false,
  })
  // 跨 strong/em 开闭边界 → 拒绝
  await runCase({
    raw: '<p>前<strong>甲</strong><em>乙</em>后</p>',
    quote: '甲乙', replacement: '丙', expectOk: false,
  })
  // 跨段落 + <br> 边界但拼接后仍是合法段落 HTML → 安全通过
  await runCase({
    raw: '<p>甲<br>乙</p><p>丙</p>',
    quote: '乙\n丙', replacement: '丁', expectOk: true,
    expectHtml: '<p>甲<br>丁</p>',
  })
  // 删除最后一个纯文本段落（引擎会连带删除前导换行）→ HTML 保持平衡、正文正确
  {
    const raw = '<p>甲</p><p>乙</p><p>丙</p>'
    const text = htmlToPlain(raw)
    const quote = '丙'
    const finding = makeFinding({ evidence: [{ chapter_id: 1, quote }], must_keep: [], do_not_add: [] })
    const payload = makePayload({
      baseText: text, findingId: finding.id,
      patches: [{
        patch_id: 'p1', group_id: 'g1', issue_ids: ['BA-1'], span_id: 'ba-BA-1-t1', op: 'delete',
        original: quote, replacement: '', reason: '处理 BA-1：删除末段',
      }],
    })
    const res = await repair.planBookAuditRepair(baseOpts({
      finding, baseText: text, payload, baseRaw: raw,
      expectedStoredSha256: repair.sha256Hex(raw),
    }))
    eq(res.ok, true, `整段删除应通过（${res.code} ${JSON.stringify(res.errors)}）`)
    eq(res.storedHtml, '<p>甲</p><p>乙</p>')
    eq(htmlToPlain(res.storedHtml), res.updatedText)
    eq(repair.isBalancedStoredHtml(res.storedHtml), true)
  }
})

// ── 汇总 ────────────────────────────────────────────────────────────────────
let passed = 0
let failed = 0
const failures = []
for (const { name, fn } of cases) {
  try {
    await fn()
    passed += 1
    console.log(`✓ ${name}`)
  } catch (e) {
    failed += 1
    failures.push({ name, message: String(e?.message || e) })
    console.error(`✗ ${name}\n    ${String(e?.message || e)}`)
  }
}
console.log(`\n整书审读局部修订闭环离线验收：passed=${passed} failed=${failed} assertions=${assertions}（共 ${cases.length} 条用例，零计费）`)
if (failures.length) console.log(`未通过：${failures.map((item) => item.name).join('、')}`)
process.exit(failed === 0 ? 0 : 1)
