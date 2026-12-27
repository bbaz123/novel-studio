#!/usr/bin/env node
/**
 * 离线回归：一键成书 AI 语义复核批处理（一次复核列全量 → 一次批量修复全量 → 再复核）。
 *
 * 覆盖：
 *   · 复核提示词明确要求先通读全章、一次性穷举全部逐字可证实的问题（major + minor）；
 *   · findings > 5、major > 3 时解析与阻断汇总都不截断（旧上限 5/3）；
 *   · 一次修复调用包含本轮全部 major 的逐字引文与问题说明，强调一条不漏、输出完整正文；
 *   · 调用次数为「初检 → 批量修 → 复检」，不是逐问题复核/逐问题修复；复检有遗留时整批再修一次；
 *   · 逐字引文校验（编造/过短/verified:false 不阻断）与 major 达上限阻断门槛不回归。
 *
 * 零计费：SQLite 临时库放在 os.tmpdir()，模型/上下文/提交全部是假依赖；不读写 data/，不连网络。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-review-batch-'))
process.on('exit', () => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响断言 */ }
})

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

const { ensureAutopilotSchema } = await import('../ai/one-click-book/autopilot/schema.mjs')
const { AutopilotStore } = await import('../ai/one-click-book/autopilot/store.mjs')
const { normalizeWizardData, buildConsent } = await import('../ai/one-click-book/autopilot/wizard.mjs')
const {
  AutopilotEngine, buildReviewPrompt, buildRepairPrompt, parseReviewFindings,
  verifiedSemanticMajorFindings, promoteVerifiedFactualReviewFindings,
  REVIEW_FINDINGS_MAX, REVIEW_MAJOR_MAX_BLOCKING, REVIEW_MAX_TOKENS, SEMANTIC_REVIEW_MAJOR,
} = await import('../ai/one-click-book/autopilot/engine.mjs')
const { buildDshProseRepairPrompt } = await import('../ai/one-click-book/autopilot/runtime-fix.mjs')

let dbSeq = 0
function freshDb() {
  dbSeq += 1
  const db = new DatabaseSync(path.join(TMP_ROOT, `ocb-${process.pid}-${dbSeq}.db`))
  ensureAutopilotSchema(db)
  return db
}
function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

// 与既有套件同一份安全正文（600 字目标下通过确定性质量门禁，无建议项）。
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

// 6 条互相不相交、逐字存在于 SAFE_PROSE 的 major 引文；每处的改写保持相近长度，修完仍通过质量门禁。
const MAJOR_FIXES = [
  ['林川把车票压在掌心，纸边被汗浸软。', '林川把车票夹在指间，纸边被汗浸软。'],
  ['站台尽头的灯管一闪一灭，像有人在数拍子。', '站台尽头的灯管忽明忽暗，像有人在数拍子。'],
  ['他没有往前走，先听了一分钟，确认脚下没有回声。', '他停在原地，先听了一分钟，确认脚下没有回声。'],
  ['老周说过，旧站台只在夜班车过后开一次门。', '老周提过，旧站台只在夜班车过后开一次门。'],
  ['林川把耳朵贴在立柱上，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。', '林川侧耳贴着立柱，铁轨深处传来一声很轻的摩擦，像有人拖着箱子走远。'],
  ['门确实开了。', '门果然开了。'],
]
const MAJOR_QUOTES = MAJOR_FIXES.map(([quote]) => quote)
// 与 major 引文不相交的 6 条 minor 引文（只落复核意见，不进入阻断修复）。
const MINOR_QUOTES = [
  '不是他面前这扇，而是检票口后面那道窄缝。',
  '风从缝里出来，带着旧报纸和机油的味道。',
  '林川后退半步，把手机屏幕调到最暗，等眼睛适应。',
  '通道尽头有一张桌子，桌上放着一本登记簿。',
  '回程的台阶比来时多。',
  '问话的人没有再说话。',
]

function replaceAll(text, pairs) {
  let out = String(text)
  for (const [from, to] of pairs) {
    assert(out.includes(from), `夹具缺少待替换句子：${from}`)
    out = out.replace(from, to)
  }
  return out
}
const majorFinding = (quote, n) => ({
  quote, issue: `硬伤 ${n}：与前文事实冲突，状态对不上`, impact: `读者会发现前后不一致（${n}）`, severity: 'major',
})
const majorFindings = (quotes = MAJOR_QUOTES) => quotes.map((q, i) => majorFinding(q, i + 1))
const minorFinding = (quote, n) => ({
  quote, issue: `建议 ${n}：叙述略平，可增加动作细节`, impact: '节奏可以更紧', severity: 'minor',
})
const minorFindings = (quotes = MINOR_QUOTES) => quotes.map((q, i) => minorFinding(q, i + 1))

const reviewResponse = (findings = [], { verdict = null, severity = null, summary = '复核结论' } = {}) => JSON.stringify({
  verdict: verdict || (findings.length ? 'issues' : 'pass'),
  severity: severity || (findings.some((f) => f.severity === 'major') ? 'major' : (findings.length ? 'minor' : 'none')),
  summary,
  findings,
})
const fakeUsage = {
  prompt_tokens: 120, completion_tokens: 60, reasoning_tokens: 20,
  prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 100, total_tokens: 180,
}
const fakeResult = (text) => ({ text, usage: fakeUsage, finish_reason: 'stop', model: 'deepseek-flash', channel: 'direct', provider: 'fake' })

/** 从修复提示词里截出语义复核逐条清单（不含原正文，避免「引文在正文里出现过」的假阳性）。 */
function semanticBlock(prompt) {
  const lines = String(prompt || '').split('\n')
  const start = lines.findIndex((l) => l.startsWith('【语义复核阻断项逐条清单（'))
  if (start < 0) return ''
  // 逐条清单后面紧跟可选的【写前约束对照】块（编号行不该被算进语义清单），到任一下一段为止。
  const end = lines.findIndex((l, i) => i > start && (l === '【质检问题】' || l.startsWith('【写前约束对照')))
  return lines.slice(start, end < 0 ? undefined : end).join('\n')
}
function blockRows(block) {
  return block.split('\n').map((l) => l.trim()).filter((l) => /^\d+\. /.test(l))
}

// ── P1 复核提示词：先通读全章、一次性穷举 ────────────────────────────────
check('R1 buildReviewPrompt 要求先通读全章、一次性穷举 major+minor，并写明新上限', () => {
  const prompt = buildReviewPrompt({
    text: SAFE_PROSE, chapter: { index: 1, title: '第一章 旧站台', target_words: 600 }, blueprint: { goal: '进入旧站台' },
  })
  for (const marker of [
    '先通读全章', '一次性穷举', '可通过逐字引文证实的问题', 'major 与 minor 全部列出',
    '不得只报第一个', '前几条', '统一复核清单', '人物/物件的位置与状态', '空间方位',
    '章界承接', '事实账本与时间线', '不得漏报明显硬伤',
  ]) {
    assert(prompt.includes(marker), `复核提示词缺穷举要求：${marker}`)
  }
  assert(prompt.includes(`findings 最多 ${REVIEW_FINDINGS_MAX} 条`), '复核提示词必须写入新的 findings 上限')
  assert(!prompt.includes('findings 最多 5 条'), '不得残留旧的「最多 5 条」上限')
  // 既有逐字校验契约与清单仍在（不弱化既有断言）
  assert(prompt.includes('引文不逐字命中的 major 意见不会阻断提交'), '逐字校验契约说明不得消失')
  assert(prompt.includes('【统一复核清单'), '统一复核清单区块不得消失')
  assert(REVIEW_FINDINGS_MAX >= 20, `findings 上限应放宽到 20+（实际 ${REVIEW_FINDINGS_MAX}）`)
  assertEqual(REVIEW_MAJOR_MAX_BLOCKING, REVIEW_FINDINGS_MAX, 'major 阻断上限与 findings 上限同源，不再单独截到 3')
  assert(REVIEW_MAX_TOKENS > 1800, `复核输出 token 预算必须放宽（实际 ${REVIEW_MAX_TOKENS}）`)
  return `上限 findings=${REVIEW_FINDINGS_MAX} / major=${REVIEW_MAJOR_MAX_BLOCKING} / maxTokens=${REVIEW_MAX_TOKENS}`
})

// ── P2 解析与汇总：>5 条 findings、>3 条 major 不截断；逐字校验保留 ─────────
check('R2 parseReviewFindings / verifiedSemanticMajorFindings 不截断 12 条（8 major），仍拒绝编造引文', () => {
  const all = [...MAJOR_QUOTES, ...MINOR_QUOTES]
  // 8 条 major：6 条互不相同 + 2 条复用引文但问题不同（去重键是 quote|issue，不会误合并）
  const eightMajors = [
    ...majorFindings(MAJOR_QUOTES),
    majorFinding(MAJOR_QUOTES[0], 7),
    majorFinding(MAJOR_QUOTES[1], 8),
  ]
  const twelve = [
    ...eightMajors,
    ...MINOR_QUOTES.slice(0, 4).map((q, i) => minorFinding(q, i + 1)),
  ]
  assertEqual(twelve.length, 12, '夹具：8 major + 4 minor = 12')
  const parsed = parseReviewFindings(SAFE_PROSE, { findings: twelve })
  assertEqual(parsed.length, 12, '12 条 findings 必须全部保留（旧上限 5 会砍到 5）')
  assert(parsed.every((f) => f.verified === true), '逐字命中正文的引文标 verified=true')
  assertEqual(parsed.filter((f) => f.severity === 'major').length, 8, '8 条 major 全部保留')
  const majors = verifiedSemanticMajorFindings(SAFE_PROSE, parsed)
  assertEqual(majors.length, 8, '8 条逐字校验通过的 major 全部进入阻断汇总（旧上限 3）')
  for (const q of MAJOR_QUOTES) assert(majors.some((m) => m.quote === q), `阻断汇总缺 major 引文：${q}`)

  // 逐字校验门槛不回归：编造引文 / 过短引文 / verified:false 都不放行
  // （解析层重新按原文核验引文，不采信模型自报的 verified；已有 verified:false 的条目在汇总层直接挡下）
  const bad = parseReviewFindings(SAFE_PROSE, {
    findings: [
      { quote: '这句引文在正文里根本找不到', issue: '编造引文', impact: 'x', severity: 'major' },
      { quote: '他走', issue: '引文过短', impact: 'x', severity: 'major' },
    ],
  })
  assertEqual(bad[0].verified, false, '编造引文必须标 verified=false')
  assertEqual(bad[1].verified, false, '过短引文必须标 verified=false')
  assertEqual(verifiedSemanticMajorFindings(SAFE_PROSE, bad).length, 0, '编造/过短引文的 major 不得进入阻断')
  const markedFalse = verifiedSemanticMajorFindings(SAFE_PROSE, [
    { quote: MAJOR_QUOTES[0], issue: '宿主已判不命中', impact: 'x', severity: 'major', verified: false },
  ])
  assertEqual(markedFalse.length, 0, 'verified:false 的 major 不得靠逐字命中复活')
  const dup = verifiedSemanticMajorFindings(SAFE_PROSE, [
    { quote: MAJOR_QUOTES[0], issue: '同一问题', impact: '', severity: 'major' },
    { quote: MAJOR_QUOTES[0], issue: '同一问题', impact: '', severity: 'major' },
  ])
  assertEqual(dup.length, 1, '同一引文+问题只算一条')

  // 超过新上限时仍按 REVIEW_FINDINGS_MAX 封顶（解析与阻断汇总同一口径），不是无界膨胀
  const big = Array.from({ length: 40 }, (_, i) => ({
    quote: all[i % all.length], issue: `问题 ${i}`, impact: 'x', severity: 'major',
  }))
  const parsedBig = parseReviewFindings(SAFE_PROSE, { findings: big })
  assertEqual(parsedBig.length, REVIEW_FINDINGS_MAX, `40 条输入应按新上限 ${REVIEW_FINDINGS_MAX} 封顶`)
  assertEqual(verifiedSemanticMajorFindings(SAFE_PROSE, parsedBig).length, REVIEW_FINDINGS_MAX, '阻断汇总与解析同一上限')
  assertEqual(verifiedSemanticMajorFindings(SAFE_PROSE, parsedBig, { max: 2 }).length, 2, '显式 max 参数保留')

  // 长引文（>60 字）在截短展示前按原始引文校验
  const longQuote = '长'.repeat(70)
  const longParsed = parseReviewFindings(`前缀${longQuote}后缀`, { findings: [{ quote: longQuote, issue: 'x', impact: 'y', severity: 'major' }] })
  assertEqual(longParsed.length, 1, '长引文仍保留')
  assertEqual(longParsed[0].verified, true, '长引文按原始引文校验通过')
  return `12 条全部保留；8 major 全部阻断；40 条按 ${REVIEW_FINDINGS_MAX} 封顶；编造/过短被拒`
})

// ── P3 批量修复提示词：逐条列出 quote/issue，强调全部修复 ──────────────────
check('R3 buildRepairPrompt 逐条列出 6 条 major 的 quote/issue/impact，并要求一条不漏输出完整正文', () => {
  const issues = majorFindings().map((f) => ({
    code: SEMANTIC_REVIEW_MAJOR, severity: 'major', source: 'AI_REVIEW',
    message: `语义复核 major：${f.issue}（引文：「${f.quote}」）`,
    quote: f.quote, issue: f.issue, impact: f.impact,
  }))
  const prompt = buildRepairPrompt({ text: SAFE_PROSE, issues, chapter: { index: 1, title: '第一章', target_words: 600 } })
  const block = semanticBlock(prompt)
  assert(block.includes('共 6 条，必须全部修复、一条不漏'), '语义清单标题必须写明总条数与「全部修复、一条不漏」')
  assert(prompt.includes('每一条问题都必须修复，一条都不能漏'), '修复提示词必须强调整体一条不漏')
  assert(prompt.includes('逐条改完后输出完整正文'), '修复提示词必须强调整条完再输出完整正文')
  assert(prompt.includes('本轮重点（语义复核阻断项）') && prompt.includes('逐字引文'), '既有语义复核定向指令不得缺失')
  assertEqual(blockRows(block).length, 6, '逐条清单必须恰好 6 行（每条 major 一行，不合并）')
  MAJOR_QUOTES.forEach((quote, i) => {
    assert(block.includes(`引文：「${quote}」`), `逐条清单缺第 ${i + 1} 条引文`)
    assert(block.includes(`问题：硬伤 ${i + 1}`), `逐条清单缺第 ${i + 1} 条问题`)
    assert(block.includes(`影响：读者会发现前后不一致（${i + 1}）`), `逐条清单缺第 ${i + 1} 条影响`)
  })
  for (const r of blockRows(block)) assert(r.includes('引文：「') && r.includes('问题：'), `每条清单都必须带引文与问题：${r}`)

  // DSH 修复路径的同源定向指令同步（同文，不漂移）
  const dsh = buildDshProseRepairPrompt({
    runId: 'run-batch', chapterId: 1, chapterText: SAFE_PROSE, targetWords: 600, issues,
  })
  assert(dsh.includes('本轮列出的全部语义复核阻断项必须一次性全部修复，一条都不能漏'), 'DSH 提示词的语义指令必须与 engine 同文')
  assert(dsh.includes(MAJOR_QUOTES[0]) && dsh.includes(MAJOR_QUOTES[5]), 'DSH 提示词必须列出全部 major 引文')
  return '6 条 major（引文/问题/影响）全部在清单中；DSH 同源指令一致'
})

// ── 引擎夹具（与既有离线套件同一形状，全部假依赖）────────────────────────
function makeFakeDeps({ prose = () => SAFE_PROSE } = {}) {
  const state = {
    calls: [], drafts: new Map(), draftSeq: 0, committed: [], savedBlueprints: [], blueprints: new Map(),
    proseCalls: 0, blueprintCalls: 0, usage: { ...fakeUsage },
  }
  const deps = {
    buildContext: async ({ chapterId }) => ({
      text: `上下文（章 ${chapterId}）：作品设定、角色、前文衔接、未闭合伏笔。`,
      context_id: `ctx-${chapterId}`, manifest: [{ id: 'work', trimmed_chars: 0 }],
      integrity: { status: 'PASS' }, sources: [`chapter:${chapterId}`], target_words: 900,
      mandatory: { items: [], oversized: [], empty_items: [], overflow: false, contract_status: 'none' },
    }),
    callModel: async ({ chapterId, stage, prompt }) => {
      state.calls.push({ chapterId, stage })
      if (prompt.includes('结构编辑')) {
        state.blueprintCalls += 1
        return fakeResult(JSON.stringify({ goal: '进入旧站台', beats: ['压票', '听轨', '进门'], must_include: ['车票'], hook: '登记簿', target_words: 900 }))
      }
      if (prompt.includes('状态记录员')) {
        return fakeResult(JSON.stringify({ events: [{ kind: 'event', summary: '林川进入旧站台并拍下登记簿', note: '正文第三段' }], memory: '林川发现旧站台登记簿上有一个新名字。' }))
      }
      if (prompt.includes('网文编辑')) {
        return fakeResult(reviewResponse([minorFinding(MINOR_QUOTES[5], 1)]))
      }
      state.proseCalls += 1
      const text = typeof prose === 'function' ? prose({ call: state.proseCalls, stage }) : prose
      return fakeResult(String(text))
    },
    scanRedlines: () => ({ total: 0, hits: [] }),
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

async function makeRun({ store, chapters = 1, flags = {}, budgetMicros = 2_000_000, apiCallLimit = 100 }) {
  const consent = buildConsent({
    data: normalizeWizardData({
      automation: {
        budget_cny: 2, api_call_limit: apiCallLimit,
        auto_propose_events: false, auto_propose_memory: false,
        auto_commit_events: false, auto_commit_memory: false,
        auto_repair: true, max_repairs_per_chapter: 2, ...flags,
      },
    }),
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash',
    estimate: { version: 'e1', price_table_version: 'p1', status: 'known' },
  })
  const planChapters = Array.from({ length: chapters }, (_, i) => ({
    chapter_id: i + 1, title: `第${i + 1}章`, index: i + 1, target_words: 600, skip: false,
  }))
  const created = store.createRun({
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'PLAN_READY', chaptersTotal: chapters, automationScope: 'one_run',
    budgetMicros, apiCallLimit, idempotencyKey: `test-batch-${Math.random()}`,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: 1, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known', cost_cny: { p50: '0.1' } }, style: {} },
  })
  created.run.plan = { ...created.run.plan, chapters: planChapters }
  return created.run
}

async function batchSetup({ prose = SAFE_PROSE, flags = {}, modelHandler = null, beforeStart = null, depsHook = null } = {}) {
  const db = freshDb()
  const store = new AutopilotStore(db)
  const { state, deps } = makeFakeDeps({ prose })
  deps.priceTable = () => store.getPriceTable()
  const seen = { modelCalls: [], drafts: [] }
  const baseCallModel = deps.callModel
  deps.callModel = async (args) => {
    seen.modelCalls.push({
      stage: args.stage, prompt: String(args.prompt || ''), system: String(args.system || ''),
      retryIndex: args.meta?.retry_index ?? 0, maxTokens: args.max_tokens ?? args.maxTokens ?? null,
    })
    if (typeof modelHandler === 'function') {
      const overridden = await modelHandler(args, seen)
      if (overridden !== undefined) return overridden
    }
    return baseCallModel(args)
  }
  const origSaveDraft = deps.saveDraft
  deps.saveDraft = (args) => {
    const saved = origSaveDraft(args)
    seen.drafts.push({ draft_id: saved?.draft_id, reason: String(args.reason || '') })
    return saved
  }
  if (typeof depsHook === 'function') depsHook(deps, seen)
  const engine = new AutopilotEngine({ store, deps })
  const run = await makeRun({ store, flags })
  if (typeof beforeStart === 'function') await beforeStart(store, run)
  engine.start(run.run_id)
  await engine.wait(run.run_id)
  return { db, store, state, deps, seen, run, final: store.getRun(run.run_id) }
}

// 按顺序只取复核/修复调用：证明调用序列是「一次复核 → 一次批量修复 → 再复核」。
function stageOrder(seen, stages = ['AI_REVIEW', 'REPAIRING']) {
  return seen.modelCalls.filter((c) => stages.includes(c.stage)).map((c) => c.stage)
}

// ── E1 一次初检 12 条（6 major + 6 minor）→ 一次批量修 6 major → 复检通过 ──
await checkAsync('E1 首检 12 条（6 major + 6 minor）全量落库；一次批量修复 6 条 major；复检 pass 后提交', async () => {
  const initial = [...majorFindings(), ...minorFindings()]
  const REPAIRED = replaceAll(SAFE_PROSE, MAJOR_FIXES)
  let reviewCalls = 0
  const savedReviews = []
  const r = await batchSetup({
    flags: { review_enabled: true },
    depsHook: (deps) => {
      deps.saveReview = async (args) => { savedReviews.push(args); return { review_id: savedReviews.length } }
    },
    modelHandler: async (args) => {
      if (args.stage === 'AI_REVIEW') {
        reviewCalls += 1
        return fakeResult(reviewResponse(reviewCalls === 1 ? initial : []))
      }
      if (args.stage === 'REPAIRING') return fakeResult(REPAIRED)
      return undefined
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed.length, 1, '正文提交 1 章')
  assertEqual(r.state.committed[0].chars, REPAIRED.length, '提交的是批量修复后的正文')
  const reviewModelCalls = r.seen.modelCalls.filter((c) => c.stage === 'AI_REVIEW')
  const repairModelCalls = r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING')
  assertEqual(reviewCalls, 2, '复核调用 = 初检 1 + 批量修复后复检 1 = 2 次（不是逐问题复核）')
  assertEqual(reviewModelCalls.length, 2, 'AI_REVIEW 模型调用 2 次')
  assertEqual(repairModelCalls.length, 1, '6 条 major 必须合并成 1 次批量修复（不是逐条 6 次）')
  assertEqual(stageOrder(r.seen).join('>'), 'AI_REVIEW>REPAIRING>AI_REVIEW', '调用顺序必须是 初检→批量修复→复检')
  assert(reviewModelCalls.every((c) => c.maxTokens === REVIEW_MAX_TOKENS), `复核调用 maxTokens 必须为 ${REVIEW_MAX_TOKENS}（旧 1800 会截断多条 findings）`)

  // >5 findings / >3 major 不被截断：复核结果完整、阻断计数一致
  assertEqual(savedReviews[0].findings.length, 12, '首检 12 条 findings 全部保留（旧上限 5 会丢掉 7 条）')
  assertEqual(savedReviews[0].findings.filter((f) => f.severity === 'major').length, 6, '6 条 major 全部保留（旧上限 3）')
  assert(savedReviews[0].findings.every((f) => f.verified === true), '逐字命中正文的引文全部标 verified=true')
  const reviewEvents = r.store.listEvents(r.run.run_id).filter((e) => e.stage === 'AI_REVIEW' && e.type === 'stage')
  const firstEvent = reviewEvents.find((e) => e.payload?.findings === 12)
  assert(firstEvent && firstEvent.payload.major_count === 6, '首检事件必须记录 12 条 findings / 6 条 major')
  const blockDecisions = r.store.listDecisions(r.run.run_id).filter((d) => d.decision === 'AI_REVIEW_BLOCKING_FINDINGS')
  assertEqual(blockDecisions.length, 1, '只记一次 AI_REVIEW_BLOCKING_FINDINGS 决策')
  assert(blockDecisions[0].reason.includes('6 条'), `决策理由必须写 6 条 major（实际：${blockDecisions[0].reason}）`)

  // 一次修复提示词覆盖全部 6 条 major 的 quote/issue/impact
  const repairPrompt = repairModelCalls[0].prompt
  const block = semanticBlock(repairPrompt)
  assert(block.includes('共 6 条，必须全部修复、一条不漏'), '一次修复清单必须写明共 6 条且一条不漏')
  assertEqual(blockRows(block).length, 6, '逐条清单必须是 6 行（每条 major 一行）')
  MAJOR_QUOTES.forEach((quote, i) => {
    assert(block.includes(`引文：「${quote}」`), `批量修复清单缺第 ${i + 1} 条 major 引文`)
    assert(block.includes(`问题：硬伤 ${i + 1}`), `批量修复清单缺第 ${i + 1} 条 major 问题`)
  })
  assert(repairPrompt.includes('每一条问题都必须修复，一条都不能漏'), '修复提示词必须强调一条不漏')
  assert(repairPrompt.includes('逐条改完后输出完整正文'), '修复提示词必须强调输出完整正文')
  assert(repairPrompt.includes('本轮重点（语义复核阻断项）'), '修复提示词必须带语义复核定向指令')
  MINOR_QUOTES.forEach((quote) => assert(!block.includes(quote), `minor 引文不得进入阻断修复清单：${quote}`))

  // 修复后复检与收尾状态
  const reviewStep = r.store.getStep(r.run.run_id, 1, 'AI_REVIEW')
  assertEqual(reviewStep.status, 'DONE', 'AI_REVIEW 最终 DONE')
  assertEqual(reviewStep.detail.verdict, 'pass', '复检 verdict=pass')
  assertEqual(reviewStep.input_hash, sha256(REPAIRED), '复检绑定修复后正文哈希')
  assertEqual(r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION').detail.repairs_used, 1, 'repairs_used=1（一次批量修复）')
  const commit = r.store.getStep(r.run.run_id, 1, 'COMMIT')
  assertEqual(commit.detail.auto_fix.attempts, 1, 'auto_fix.attempts=1')
  assert(commit.detail.auto_fix.resolved_codes.includes(SEMANTIC_REVIEW_MAJOR), 'resolved_codes 含 SEMANTIC_REVIEW_MAJOR')
  return '12 条 findings 全量保留（6 major）；2 次复核 + 1 次批量修复；复检 pass 后提交'
})

// ── E2 复检仍有遗留 2 条 → 整批再修一次（一次调用）→ 三检通过 ─────────────
await checkAsync('E2 复检遗留 2 条 major → 再一次批量修复这 2 条 → 三检通过；总 3 次复核 + 2 次修复', async () => {
  const initial = [...majorFindings(), ...minorFindings()]
  const residual = [majorFinding(MAJOR_QUOTES[4], 5), majorFinding(MAJOR_QUOTES[5], 6)]
  const REPAIRED1 = replaceAll(SAFE_PROSE, MAJOR_FIXES.slice(0, 4))
  const REPAIRED2 = replaceAll(SAFE_PROSE, MAJOR_FIXES)
  let reviewCalls = 0
  let repairCalls = 0
  const r = await batchSetup({
    flags: { review_enabled: true, max_repairs_per_chapter: 3 },
    modelHandler: async (args) => {
      if (args.stage === 'AI_REVIEW') {
        reviewCalls += 1
        if (reviewCalls === 1) return fakeResult(reviewResponse(initial))
        if (reviewCalls === 2) return fakeResult(reviewResponse(residual))
        return fakeResult(reviewResponse([]))
      }
      if (args.stage === 'REPAIRING') {
        repairCalls += 1
        return fakeResult(repairCalls === 1 ? REPAIRED1 : REPAIRED2)
      }
      return undefined
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `两轮批量修复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(r.state.committed[0].chars, REPAIRED2.length, '提交的是第二次批量修复后的正文')
  assertEqual(reviewCalls, 3, '复核调用 = 初检 + 复检 + 再复检 = 3 次')
  assertEqual(repairCalls, 2, '修复调用 = 2 次批量修复（首轮 6 条一次、遗留 2 条一次）')
  assertEqual(
    stageOrder(r.seen).join('>'),
    'AI_REVIEW>REPAIRING>AI_REVIEW>REPAIRING>AI_REVIEW',
    '调用顺序必须是 复核→批量修→复核→批量修→复核（有界批量循环）',
  )
  const repairs = r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING')
  const block1 = semanticBlock(repairs[0].prompt)
  const block2 = semanticBlock(repairs[1].prompt)
  assertEqual(blockRows(block1).length, 6, '第一轮批量修复清单 6 条')
  assertEqual(blockRows(block2).length, 2, '第二轮批量修复清单 2 条（遗留的 2 条合并到一次调用）')
  assert(block2.includes('共 2 条，必须全部修复、一条不漏'), '第二轮清单标题写共 2 条')
  assert(block2.includes(`引文：「${MAJOR_QUOTES[4]}」`) && block2.includes(`引文：「${MAJOR_QUOTES[5]}」`), '第二轮清单必须列出 2 条遗留引文')
  assert(!block2.includes(`引文：「${MAJOR_QUOTES[0]}」`), '已修掉的引文不得混进第二轮清单')
  const blockDecisions = r.store.listDecisions(r.run.run_id).filter((d) => d.decision === 'AI_REVIEW_BLOCKING_FINDINGS')
  assertEqual(blockDecisions.length, 2, '每轮有 major 各记一次 AI_REVIEW_BLOCKING_FINDINGS')
  assert(blockDecisions[0].reason.includes('6 条') && blockDecisions[1].reason.includes('2 条'), '两轮决策理由分别写 6 条与 2 条')
  assertEqual(r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION').detail.repairs_used, 2, 'repairs_used=2')
  const reviewStep = r.store.getStep(r.run.run_id, 1, 'AI_REVIEW')
  assertEqual(reviewStep.detail.verdict, 'pass', '最终复检 verdict=pass')
  assertEqual(reviewStep.input_hash, sha256(REPAIRED2), '最终复检绑定第二次修复后的正文')
  return '首轮 6 major → 批量修 1 次 → 复检 2 major → 批量修 1 次 → 复检 pass；3 次复核 + 2 次修复'
})

// ── E3 逐字引文校验不回归：编造/过短 major 不进批量修复 ─────────────────
await checkAsync('E3 编造引文/过短引文的 major 不进阻断修复；4 条真实 major 仍一次批量修复', async () => {
  const realMajors = majorFindings(MAJOR_QUOTES.slice(0, 4))
  const fabricated = { quote: '这句引文在正文里根本找不到', issue: '硬伤 5：编造引文', impact: 'x', severity: 'major' }
  const tooShort = { quote: '他走', issue: '硬伤 6：引文过短', impact: 'x', severity: 'major' }
  const mixed = [...realMajors, fabricated, tooShort, ...minorFindings(MINOR_QUOTES.slice(0, 2))]
  const REPAIRED = replaceAll(SAFE_PROSE, MAJOR_FIXES.slice(0, 4))
  let reviewCalls = 0
  const savedReviews = []
  const r = await batchSetup({
    flags: { review_enabled: true },
    depsHook: (deps) => {
      deps.saveReview = async (args) => { savedReviews.push(args); return { review_id: savedReviews.length } }
    },
    modelHandler: async (args) => {
      if (args.stage === 'AI_REVIEW') {
        reviewCalls += 1
        return fakeResult(reviewResponse(reviewCalls === 1 ? mixed : []))
      }
      if (args.stage === 'REPAIRING') return fakeResult(REPAIRED)
      return undefined
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `引文不合法的 major 不得阻断（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(reviewCalls, 2, '初检 + 复检 2 次')
  const repairCalls = r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING')
  assertEqual(repairCalls.length, 1, '4 条真实 major 合并成 1 次批量修复')
  // 复核结果完整保留 8 条，并如实标注 verified=false
  assertEqual(savedReviews[0].findings.length, 8, '8 条 findings 全部保留（不过滤不截断）')
  const unverified = savedReviews[0].findings.filter((f) => f.verified === false)
  assertEqual(unverified.length, 2, '编造引文与过短引文如实标 verified=false')
  // 阻断只来自 4 条真实 major
  const decision = r.store.listDecisions(r.run.run_id).find((d) => d.decision === 'AI_REVIEW_BLOCKING_FINDINGS')
  assert(decision && decision.reason.includes('4 条'), `阻断决策必须只计 4 条真实 major（实际：${decision && decision.reason}）`)
  const reviewEvent = r.store.listEvents(r.run.run_id).find((e) => e.stage === 'AI_REVIEW' && e.type === 'stage' && e.payload?.findings === 8)
  assert(reviewEvent && reviewEvent.payload.major_count === 4, '复核事件必须记录 8 条 findings / 4 条 major')
  // 修复清单只含 4 条真实 major
  const block = semanticBlock(repairCalls[0].prompt)
  assertEqual(blockRows(block).length, 4, '语义修复清单恰好 4 行')
  assert(block.includes('共 4 条'), '清单标题写共 4 条')
  for (const q of MAJOR_QUOTES.slice(0, 4)) assert(block.includes(`引文：「${q}」`), `清单缺真实 major 引文：${q}`)
  assert(!block.includes(fabricated.quote), '编造引文不得进入修复清单')
  assert(!block.includes('硬伤 6：引文过短'), '过短引文的 major 不得进入修复清单')
  assertEqual(r.state.committed[0].chars, REPAIRED.length, '提交修复后的正文')
  // 纯函数层：宿主标 verified:false 的 major 不得被逐字校验「复活」
  const revived = verifiedSemanticMajorFindings(SAFE_PROSE, [
    { quote: MAJOR_QUOTES[0], issue: 'x', impact: '', severity: 'major', verified: false },
  ])
  assertEqual(revived.length, 0, 'verified:false 的 major 不得进入阻断汇总')
  // promote 仍对逐字命中的硬事实 minor 升级、style-only 不升级
  const promoted = promoteVerifiedFactualReviewFindings(SAFE_PROSE, [{
    quote: MAJOR_QUOTES[0], issue: '与上一章事实冲突', impact: '前后不一致', severity: 'minor', verified: true,
  }])
  assertEqual(promoted[0].severity, 'major', '逐字命中的硬事实 minor 仍升级 major')
  return '8 条 findings 全留、2 条不合法引文被挡；4 条真实 major 一次批量修复仍阻断'
})

// ── E4 有界：max_repairs_per_chapter=1 仍有遗留 major → BLOCKED 不降门槛 ──
await checkAsync('E4 达 max_repairs_per_chapter 仍有遗留 major → BLOCKED QUALITY_GATE_FAILED，不超预算不降门槛', async () => {
  const sticky = majorFinding(MAJOR_QUOTES[5], 1) // 「门确实开了。」在 SAFE_PROSE 与 REPAIRED 中都在
  const REPAIRED = replaceAll(SAFE_PROSE, MAJOR_FIXES.slice(0, 4))
  const r = await batchSetup({
    flags: { review_enabled: true, max_repairs_per_chapter: 1 },
    modelHandler: async (args) => {
      if (args.stage === 'AI_REVIEW') return fakeResult(reviewResponse([sticky]))
      if (args.stage === 'REPAIRING') return fakeResult(REPAIRED)
      return undefined
    },
  })
  assertEqual(r.final.status, 'BLOCKED', `遗留 major 修不掉必须 BLOCKED（实际 ${r.final.status}）`)
  assertEqual(r.final.failure_code, 'QUALITY_GATE_FAILED', `失败码（实际 ${r.final.failure_code}）`)
  assertEqual(r.state.committed.length, 0, '不得提交')
  assertEqual(r.seen.modelCalls.filter((c) => c.stage === 'AI_REVIEW').length, 2, '初检 1 次 + 修复后复检 1 次（不再多调）')
  assertEqual(r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING').length, 1, '修复上限 1：只批量修 1 次')
  const decisions = r.store.listDecisions(r.run.run_id).map((d) => d.decision)
  assert(!decisions.includes('COMMIT_WITH_STYLE_EXCEPTION'), '语义 major 属正确性类，不得走风格例外提交')
  assert(decisions.includes('AI_REVIEW_BLOCKING_FINDINGS'), '留 AI_REVIEW_BLOCKING_FINDINGS 决策')
  assertEqual(r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION').detail.repairs_used, 1, 'repairs_used=1')
  return '遗留 major + 修复上限 1 → 2 次复核 / 1 次修复后 BLOCKED QUALITY_GATE_FAILED，0 提交'
})

// ── E5 断点恢复：复用已保存的 6 条 major 复核结果，不再被旧上限 3 截断 ────
await checkAsync('E5 断点复用：已保存 6 条 major → 复用不重调初始复核 → 一次批量修复 6 条 → 复检 pass', async () => {
  const seeded = majorFindings().map((f) => ({ ...f, verified: true }))
  const REPAIRED = replaceAll(SAFE_PROSE, MAJOR_FIXES)
  let reviewModelCalls = 0
  const r = await batchSetup({
    flags: { review_enabled: true },
    beforeStart: (store, run) => {
      store.beginStep({ runId: run.run_id, chapterId: 1, step: 'AI_REVIEW', inputHash: sha256(SAFE_PROSE) })
      store.finishStep({
        runId: run.run_id, chapterId: 1, step: 'AI_REVIEW', status: 'DONE', outputHash: 'seed-output',
        detail: {
          verdict: 'issues', severity: 'major', summary: '断点前的复核结论',
          findings: seeded, call_id: 'seed-call', review_id: null,
        },
      })
    },
    modelHandler: async (args) => {
      if (args.stage === 'AI_REVIEW') {
        reviewModelCalls += 1
        return fakeResult(reviewResponse([]))
      }
      if (args.stage === 'REPAIRING') return fakeResult(REPAIRED)
      return undefined
    },
  })
  assertEqual(r.final.status, 'EXPORT_READY', `断点恢复后应完成（实际 ${r.final.status}:${r.final.failure_code || ''}）`)
  assertEqual(reviewModelCalls, 1, '复用已保存复核（0 次调用）+ 修复后复检 1 次 = 1 次模型调用')
  const repairCalls = r.seen.modelCalls.filter((c) => c.stage === 'REPAIRING')
  assertEqual(repairCalls.length, 1, '复用的 6 条 major 合并成 1 次批量修复')
  const block = semanticBlock(repairCalls[0].prompt)
  assertEqual(blockRows(block).length, 6, '复用路径的批量修复清单必须包含全部 6 条 major（旧上限 3 会砍到 3）')
  MAJOR_QUOTES.forEach((q) => assert(block.includes(`引文：「${q}」`), `复用路径清单缺引文：${q}`))
  const decision = r.store.listDecisions(r.run.run_id).find((d) => d.decision === 'AI_REVIEW_BLOCKING_FINDINGS')
  assert(decision && decision.reason.includes('6 条'), `复用路径决策必须写 6 条（实际：${decision && decision.reason}）`)
  assertEqual(r.store.getStep(r.run.run_id, 1, 'AI_REVIEW').detail.verdict, 'pass', '复检 verdict=pass')
  assertEqual(r.store.getStep(r.run.run_id, 1, 'PROSE_GENERATION').detail.repairs_used, 1, 'repairs_used=1')
  assertEqual(r.state.committed[0].chars, REPAIRED.length, '提交批量修复后的正文')
  return '复用 6 条 major 全部进入一次批量修复，复检 1 次 pass'
})

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed, ${failed.length} failed`)
if (failed.length) process.exitCode = 1
