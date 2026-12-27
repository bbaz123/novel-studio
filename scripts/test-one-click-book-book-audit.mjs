#!/usr/bin/env node
/**
 * 一键成书 · 整书审读纯模块离线验收（T2 / P0-4 v2；零计费、零网络、零模型调用、零服务启动）。
 *
 * 覆盖：
 *   1) 超限（60000/60001 边界）返回 TOO_LARGE、不抛错、不截断、不产生提示词；
 *   2) 提示词含全部章节原文、题名、chapter_id（按章序、不截断）与 v2 契约（单章矛盾/称谓规则未定义/
 *      author_decide 字段/confidence 语义/输出长度约束/输出预算自洽）；
 *   3) 逐字证据通过；伪造引文 / 跨范围 chapter_id / 短引文与重复引文 weak / 同章不同位置 intra confirmed /
 *      cross ≥2 章 / 证据数（<2 剔除，>6 取前 6 条有效证据）的确定性规则；
 *   4) 阻断公式 (confirmed || action==='author_decide') && (blocker||major) 真值表；
 *   5) 先校验后截断：全部候选校验后存活 >12 才截前 12，truncated_count=存活数-12；
 *   6) content_hash / audit_hash 稳定性与改章失效；新字段入哈希、诊断计数不入哈希；
 *   7) 非法 JSON / 空输出 / 多余字段的稳健行为；作者决策字段白名单保留且 patch 等仍被剥离；
 *      verdict=issues 但全剔除时 issue_without_findings=true；不修改入参；纯模块无 I/O；
 *   8) 常量联动：engine BOOK_AUDIT_MAX_TOKENS = wizard CALL_SHAPES.book_audit.output = 4096、
 *      BOOK_AUDIT_OUTPUT_CHARS_HINT 与之自洽；wizard 60k 长书提示与计划章目标告警；
 *      关闭审读时 consent/hash/估算逐字节不变。
 *
 * 本测试只读 import 模块并读源码做静态检查；不写任何文件、不读写 data/。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as bookAudit from '../ai/one-click-book/autopilot/book-audit.mjs'
import * as wizard from '../ai/one-click-book/autopilot/wizard.mjs'

const MODULE_PATH = fileURLToPath(new URL('../ai/one-click-book/autopilot/book-audit.mjs', import.meta.url))
const ENGINE_PATH = fileURLToPath(new URL('../ai/one-click-book/autopilot/engine.mjs', import.meta.url))

// ── 断言计数与用例队列 ──────────────────────────────────────────────────────
let assertions = 0
const cases = []
const test = (name, fn) => cases.push({ name, fn })

function ok(cond, message = '断言失败') {
  assertions += 1
  assert.ok(cond, message)
}
function eq(actual, expected, message = '值不相等') {
  assertions += 1
  assert.equal(actual, expected, message)
}
function deq(actual, expected, message = '结构不相等') {
  assertions += 1
  assert.deepEqual(actual, expected, message)
}
function throwsCode(fn, code, reason, message = '调用') {
  assertions += 1
  let caught = null
  try { fn() } catch (e) { caught = e }
  assert.ok(caught, `${message} 应当抛错（code=${code}），但未抛错`)
  assert.equal(caught.code, code, `${message} 错误码`)
  if (reason) assert.equal(caught?.detail?.reason, reason, `${message} 错误原因 detail.reason`)
  return caught
}

// ── 独立参考实现（不从被测模块导入，用于交叉核对哈希算法） ───────────────────
const sha256Ind = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex')
function stableInd(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableInd(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableInd(value[key])}`).join(',')}}`
}
function contentHashInd(chapters) {
  return sha256Ind(chapters.map((chapter) => `${Number(chapter.chapter_id)}:${sha256Ind(chapter.text)}`).join('\n'))
}
function auditHashInd({ verdict, summary, findings }) {
  return sha256Ind(stableInd({ verdict, summary, findings }))
}

const clone = (value) => JSON.parse(JSON.stringify(value))
const rawOf = (value) => JSON.stringify(value)
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

// ── 固定夹具（自造小样本，不引用真实作品/数据库） ─────────────────────────────
const CHAPTERS = [
  {
    chapter_id: 101,
    title: '第 1 章 三根楔子',
    text: '底下、侧面、顶梁各一根铁楔。辰舟数过，青铜钥匙共有三把，放在门后的木匣里。他把第一根楔子拔了出来，收进左袋。',
  },
  {
    chapter_id: 102,
    title: '第 2 章 粮道',
    text: '门后的木匣里只剩两把青铜钥匙。走廊尽头有一扇门，门后是粮道。啮夜说：顶梁那根楔子还在原处，没动过。',
  },
  {
    chapter_id: 103,
    title: '第 3 章 夜谈',
    text: '辰舟摊开手，掌心里是两根拔下的铁楔。顶梁那根楔子还在原处，没动过。粮道的尽头又出现一间亮灯的办公室。',
  },
  {
    chapter_id: 104,
    title: '第 4 章 门缝',
    text: '门后的 木匣 里空着。石壁上刻着：丑时。',
  },
]

function makeFinding(overrides = {}) {
  return {
    severity: 'major',
    confidence: 'confirmed',
    topic: '物件数量',
    summary: '青铜钥匙数量前后不一致',
    why: '第 1 章说共有三把，第 2 章却说只剩两把。',
    evidence: [
      { chapter_id: 101, quote: '青铜钥匙共有三把' },
      { chapter_id: 102, quote: '只剩两把青铜钥匙' },
    ],
    ...overrides,
  }
}
function makeResponse(overrides = {}) {
  return { verdict: 'issues', summary: '发现跨章冲突。', findings: [], ...overrides }
}

const OPTIONS = { chapters: CHAPTERS }

// ── 01 导出与常量 ───────────────────────────────────────────────────────────
test('BA-01 导出齐全：常量、函数、错误类（v2 新增 actions/scopes/weak/输出预算常量）', () => {
  eq(bookAudit.BOOK_AUDIT_MAX_CHARS, 60000, '上限常量')
  eq(bookAudit.BOOK_AUDIT_MAX_FINDINGS, 12, 'findings 上限')
  eq(bookAudit.BOOK_AUDIT_MIN_EVIDENCE, 2)
  eq(bookAudit.BOOK_AUDIT_MAX_EVIDENCE, 6)
  eq(bookAudit.BOOK_AUDIT_MIN_CONFIRMED_CHAPTERS, 2)
  eq(bookAudit.BOOK_AUDIT_MAX_QUOTE_CHARS, 1000, '引文硬上限')
  eq(bookAudit.BOOK_AUDIT_MIN_QUOTE_CHARS, 8, '短引文 weak 阈值')
  eq(bookAudit.BOOK_AUDIT_OUTPUT_CHARS_HINT, 3000, '整份 JSON 输出长度建议')
  eq(bookAudit.BOOK_AUDIT_SUMMARY_HINT_CHARS, 120)
  eq(bookAudit.BOOK_AUDIT_WHY_HINT_CHARS, 300)
  eq(bookAudit.BOOK_AUDIT_QUOTE_HINT_CHARS, 200)
  deq([...bookAudit.BOOK_AUDIT_ACTIONS], ['auto_fix', 'author_decide'])
  deq([...bookAudit.BOOK_AUDIT_SCOPES], ['cross_chapter', 'intra_chapter'])
  deq([...bookAudit.BOOK_AUDIT_SEVERITIES], ['blocker', 'major', 'minor'])
  deq([...bookAudit.BOOK_AUDIT_CONFIDENCES], ['confirmed', 'hypothesis'])
  deq([...bookAudit.BOOK_AUDIT_VERDICTS], ['pass', 'issues'])
  eq(bookAudit.BOOK_AUDIT_PROMPT_VERSION, 'ocb-book-audit-v2', '提示词契约版本 v2')
  eq(bookAudit.BOOK_AUDIT_ERROR_CODES.TOO_LARGE, 'TOO_LARGE')
  eq(bookAudit.BOOK_AUDIT_ERROR_CODES.NO_CHAPTERS, 'NO_CHAPTERS')
  eq(bookAudit.BOOK_AUDIT_ERROR_CODES.RESPONSE_INVALID, 'BOOK_AUDIT_RESPONSE_INVALID')
  eq(bookAudit.BOOK_AUDIT_ERROR_CODES.INPUT_INVALID, 'BOOK_AUDIT_INPUT_INVALID')
  for (const name of ['bookAuditContentHash', 'prepareBookAudit', 'buildBookAuditPrompt', 'parseBookAuditResponse', 'auditHashOf', 'isBlockingFinding']) {
    eq(typeof bookAudit[name], 'function', `缺少导出函数 ${name}`)
  }
  eq(typeof bookAudit.BookAuditError, 'function', 'BookAuditError 应为类')
  ok(typeof bookAudit.BOOK_AUDIT_PROMPT_VERSION === 'string' && bookAudit.BOOK_AUDIT_PROMPT_VERSION.length > 0)
  ok(typeof bookAudit.BOOK_AUDIT_SYSTEM_PROMPT === 'string' && bookAudit.BOOK_AUDIT_SYSTEM_PROMPT.length > 0)
})

// ── 02 纯模块静态约束 ───────────────────────────────────────────────────────
test('BA-02 纯模块约束：不 import engine/store、无 I/O、无时间/随机/网络', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8')
  const imports = [...source.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map((match) => match[1])
  deq(imports, ['node:crypto'], '模块唯一依赖应为 node:crypto')
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
  ok(!/engine\.mjs|store\.mjs/.test(codeOnly), '不得 import engine.mjs / store.mjs')
  ok(!/node:fs|node:child_process|node:http|node:https|node:net|node:dns/.test(codeOnly), '不得引入 I/O、子进程或网络模块')
  ok(!/\bDate\b|Math\.random|fetch\s*\(|process\.|\brequire\s*\(|import\s*\(/.test(codeOnly), '不得使用时间、随机、网络、进程或动态 require/import')
})

// ── 03/04/05 超限边界 ───────────────────────────────────────────────────────
test('BA-03 超限边界：恰好 60000 字符通过、不截断', () => {
  const chapters = [
    { chapter_id: 1, title: '第一章', text: '甲'.repeat(20000) },
    { chapter_id: 2, title: '第二章', text: '乙'.repeat(20000) },
    { chapter_id: 3, title: '第三章', text: '丙'.repeat(19997) + '尾标记' },
  ]
  eq(chapters[2].text.length, 20000, '夹具长度')
  const res = bookAudit.prepareBookAudit({ chapters })
  eq(res.ok, true, '60000 字符应通过')
  eq(res.code, null)
  eq(res.chars, 60000)
  eq(res.max_chars, 60000)
  eq(res.chapter_count, 3)
  eq(res.prompt_version, bookAudit.BOOK_AUDIT_PROMPT_VERSION)
  eq(res.prompt_chars, res.prompt.length)
  ok(res.prompt.includes(chapters[0].text), '第 1 章原文完整入提示词')
  ok(res.prompt.includes(chapters[1].text), '第 2 章原文完整入提示词')
  ok(res.prompt.includes(chapters[2].text), '第 3 章原文完整入提示词（不截断）')
  ok(res.prompt.includes('尾标记'), '末章结尾标记仍在提示词里（未截断）')
  ok(/^[0-9a-f]{64}$/.test(res.content_hash))
  eq(res.content_hash, contentHashInd(chapters))
  const exactSingle = bookAudit.prepareBookAudit({ chapters: [{ chapter_id: 9, title: '单章', text: '字'.repeat(60000) }] })
  eq(exactSingle.ok, true, '单章恰好 60000 也通过')
  eq(exactSingle.chars, 60000)
  ok(exactSingle.prompt.includes('字'.repeat(60000)))
})

test('BA-04 超限边界：60001 字符返回 TOO_LARGE，不抛错、不截断、不产生提示词', () => {
  const chapters = [
    { chapter_id: 1, title: '第一章', text: '甲'.repeat(20000) },
    { chapter_id: 2, title: '第二章', text: '乙'.repeat(20000) },
    { chapter_id: 3, title: '第三章', text: '丙'.repeat(20000) + '尾' },
  ]
  let caught = null
  let res = null
  try { res = bookAudit.prepareBookAudit({ chapters }) } catch (e) { caught = e }
  eq(caught, null, '超限应返回 ok:false（不抛错）')
  eq(res.ok, false)
  eq(res.code, 'TOO_LARGE')
  eq(res.chars, 60001)
  eq(res.max_chars, 60000)
  eq(res.chapter_count, 3)
  eq(res.prompt, '', '超限不得生成/返回提示词（不截断后调用）')
  eq(res.prompt_chars, 0)
  ok(/^[0-9a-f]{64}$/.test(res.content_hash))
  eq(res.content_hash, bookAudit.bookAuditContentHash(chapters))
  deq(bookAudit.buildBookAuditPrompt({ chapters }), res, 'buildBookAuditPrompt 与 prepareBookAudit 行为一致')
  const single = bookAudit.prepareBookAudit({ chapters: [{ chapter_id: 9, title: '单章', text: '字'.repeat(60001) }] })
  eq(single.ok, false)
  eq(single.code, 'TOO_LARGE')
  eq(single.prompt, '')
  eq(single.prompt_chars, 0)
  eq(single.chars, 60001)
})

test('BA-05 空章节：返回 NO_CHAPTERS，不产生提示词', () => {
  const res = bookAudit.prepareBookAudit({ chapters: [] })
  eq(res.ok, false)
  eq(res.code, 'NO_CHAPTERS')
  eq(res.chars, 0)
  eq(res.chapter_count, 0)
  eq(res.prompt, '')
  eq(res.prompt_chars, 0)
  eq(res.content_hash, sha256Ind(''))
  deq(bookAudit.buildBookAuditPrompt({ chapters: [] }), res)
})

// ── 06/07 提示词 ────────────────────────────────────────────────────────────
test('BA-06 提示词含全部章节原文、题名、chapter_id（按章序、不截断）与约束说明', () => {
  const res = bookAudit.prepareBookAudit({ chapters: CHAPTERS })
  eq(res.ok, true)
  eq(res.chapter_count, CHAPTERS.length)
  let cursor = -1
  for (const chapter of CHAPTERS) {
    ok(res.prompt.includes(chapter.text), `提示词缺少第 ${chapter.chapter_id} 章原文`)
    ok(res.prompt.includes(chapter.title), `提示词缺少第 ${chapter.chapter_id} 章题名`)
    ok(res.prompt.includes(`chapter_id=${chapter.chapter_id}`), `提示词缺少 chapter_id=${chapter.chapter_id}`)
    const position = res.prompt.indexOf(chapter.text)
    ok(position > cursor, '章节原文按输入章序出现')
    cursor = position
  }
  eq(res.prompt_chars, res.prompt.length)
  for (const token of ['verdict', 'summary', 'findings', 'severity', 'confidence', 'topic', 'why', 'evidence', 'chapter_id', 'quote', 'blocker', 'major', 'minor', 'confirmed', 'hypothesis']) {
    ok(res.prompt.includes(token), `提示词缺少 JSON 字段/取值 ${token}`)
  }
  ok(res.prompt.includes('最多 12 条'), '提示词写明最多 12 条')
  ok(res.prompt.includes('2–6 条'), '提示词写明每条 2–6 条证据')
  ok(res.prompt.includes('至少 2 条 evidence 且覆盖至少 2 个不同章节'), '提示词写明 confirmed 跨章要求')
  for (const category of ['物件数量', '空间位置', '名称/字数', '规则/因果', '重复场景']) {
    ok(res.prompt.includes(category), `提示词缺少可报冲突类别：${category}`)
  }
  // v2 契约：单章内部矛盾 + 称谓/规则未定义（F006）纳入可报类别；仍禁报单章措辞等
  ok(res.prompt.includes('单章内部事实自相矛盾'), '提示词须把单章内部事实矛盾列入可报类别')
  ok(res.prompt.includes('称谓/规则未定义'), '提示词须把称谓/规则未定义（需作者选口径）列入可报类别')
  ok(res.prompt.includes('不报单章内部的措辞、错别字、排版、文风或 AI 味'), '仍禁报单章措辞/错别字/排版/文风/AI 味')
  ok(res.prompt.includes('author_decide'), '提示词写明 author_decide')
  ok(res.prompt.includes('auto_fix'), '提示词写明 auto_fix')
  ok(res.prompt.includes('缺失按 author_decide 处理'), '提示词写明 action 缺失语义')
  for (const field of ['action', 'scope', 'suggested_action', 'author_question', 'options', 'acceptance', 'must_keep', 'do_not_add', 'weak']) {
    ok(res.prompt.includes(`"${field}"`) || res.prompt.includes(field), `提示词缺少 v2 finding 字段 ${field}`)
  }
  ok(res.prompt.includes('cross_chapter') && res.prompt.includes('intra_chapter'), '提示词写明 scope 取值')
  ok(res.prompt.includes('同一章 2 条不同位置'), '提示词写明 intra_chapter confirmed 要求')
  ok(res.prompt.includes('weak 发现不能以 confirmed 阻断'), '提示词写明 weak 语义')
  ok(res.prompt.includes('(confidence="confirmed" 或 action="author_decide")'), '提示词写明 v2 阻断公式')
  // 输出长度约束写进提示，与 4096 token 输出预算自洽
  ok(res.prompt.includes(`约 ${bookAudit.BOOK_AUDIT_OUTPUT_CHARS_HINT} 字以内`), '提示词写明整份 JSON 输出长度建议')
  ok(res.prompt.includes('4096 token'), '提示词写明输出 token 上限口径')
  ok(res.prompt.includes('summary ≤120 字'), '提示词写明 summary 长度约束')
  ok(res.prompt.includes('why ≤300 字'), '提示词写明 why 长度约束')
  ok(res.prompt.includes('尽量不超过 200 字'), '提示词写明 quote 长度建议')
  ok(res.prompt.includes('options 2–3 条'), '提示词写明 options 数量与长度')
  ok(res.prompt.includes('不要输出 patch、replacement'), '提示词继续禁止 patch/replacement 字段')
  ok(res.prompt.includes('不补设定'))
  ok(res.prompt.includes('不选正典'))
  ok(res.prompt.includes('不输出补丁'))
  ok(res.prompt.includes('逐字'))
})

test('BA-07 提示词与准备结果确定性：同输入重复调用完全一致', () => {
  const a = bookAudit.prepareBookAudit({ chapters: CHAPTERS })
  const b = bookAudit.prepareBookAudit({ chapters: clone(CHAPTERS) })
  deq(a, b, '同输入两次准备结果一致')
  deq(bookAudit.buildBookAuditPrompt({ chapters: CHAPTERS }), a, '两个入口返回同一结构')
  deq(Object.keys(a).sort(), ['chapter_count', 'chars', 'code', 'content_hash', 'max_chars', 'ok', 'prompt', 'prompt_chars', 'prompt_version'], '准备结果字段固定，不含 patch/replacement')
  ok(a.prompt.length > 0)
})

// ── 08 content_hash ─────────────────────────────────────────────────────────
test('BA-08 content_hash：算法、稳定性、标题不参与，改章/换序/换 id/增删章即失效', () => {
  const hash = bookAudit.bookAuditContentHash(CHAPTERS)
  ok(/^[0-9a-f]{64}$/.test(hash))
  eq(hash, contentHashInd(CHAPTERS), '算法=sha256(有序 chapter_id + 正文 sha256)')
  eq(bookAudit.bookAuditContentHash(clone(CHAPTERS)), hash, '同输入稳定')
  eq(bookAudit.prepareBookAudit({ chapters: CHAPTERS }).content_hash, hash)

  const titleChanged = clone(CHAPTERS).map((chapter) => ({ ...chapter, title: `${chapter.title}（改题）` }))
  eq(bookAudit.bookAuditContentHash(titleChanged), hash, '标题不参与 content_hash')

  const textChanged = clone(CHAPTERS)
  textChanged[1].text += '！'
  ok(bookAudit.bookAuditContentHash(textChanged) !== hash, '改任一章正文即失效')

  const idChanged = clone(CHAPTERS)
  idChanged[2].chapter_id = 999
  ok(bookAudit.bookAuditContentHash(idChanged) !== hash, '改 chapter_id 即失效')

  const reordered = [CHAPTERS[1], CHAPTERS[0], CHAPTERS[2], CHAPTERS[3]]
  ok(bookAudit.bookAuditContentHash(reordered) !== hash, '换序即失效（有序绑定）')

  const appended = [...clone(CHAPTERS), { chapter_id: 105, title: '第 5 章', text: '新增。' }]
  ok(bookAudit.bookAuditContentHash(appended) !== hash, '增章即失效')
  ok(bookAudit.bookAuditContentHash(CHAPTERS.slice(0, 3)) !== hash, '删章即失效')

  const overLimit = bookAudit.prepareBookAudit({ chapters: [{ chapter_id: 7, title: '超限', text: '字'.repeat(60001) }] })
  eq(overLimit.content_hash, bookAudit.bookAuditContentHash([{ chapter_id: 7, title: '超限', text: '字'.repeat(60001) }]), '超限时 content_hash 仍可独立核对')
})

// ── 09 合法响应标准化 ───────────────────────────────────────────────────────
test('BA-09 合法响应：confirmed 跨章证据通过，字段/ID/counts/audit_hash 全部标准化', () => {
  const raw = rawOf(makeResponse({
    verdict: 'issues',
    summary: '  发现多处跨章冲突。  ',
    findings: [
      makeFinding({ severity: 'blocker' }),
      makeFinding({
        severity: 'major',
        topic: '物件状态',
        summary: '楔子数量与手中实物不一致',
        why: '第 1 章说三处各一根，第 3 章手里却有两根拔下的楔子。',
        evidence: [
          { chapter_id: 101, quote: '底下、侧面、顶梁各一根铁楔' },
          { chapter_id: 103, quote: '掌心里是两根拔下的铁楔' },
        ],
      }),
      makeFinding({
        severity: 'minor',
        topic: '物件归属',
        summary: '钥匙剩余数量（引文带空白）',
        why: '引文两端多余空白应被裁剪后逐字核验。',
        evidence: [
          { chapter_id: 101, quote: '青铜钥匙共有三把' },
          { chapter_id: 102, quote: '  只剩两把青铜钥匙  ' },
        ],
      }),
      {
        severity: 'major',
        confidence: 'hypothesis',
        topic: '规则/因果',
        summary: '敲击后果存疑',
        why: '两章都写顶梁楔子未动，疑似旧稿叠压。',
        evidence: [
          { chapter_id: 102, quote: '顶梁那根楔子还在原处，没动过' },
          { chapter_id: 103, quote: '顶梁那根楔子还在原处，没动过' },
        ],
      },
    ],
  }))
  const res = bookAudit.parseBookAuditResponse(raw, OPTIONS)

  deq(Object.keys(res).sort(), ['audit_hash', 'content_hash', 'counts', 'dropped_count', 'dropped_evidence_count', 'findings', 'issue_without_findings', 'model_verdict', 'summary', 'truncated', 'truncated_count', 'verdict'])
  eq(res.verdict, 'issues')
  eq(res.model_verdict, 'issues', '模型 verdict 归一值')
  eq(res.issue_without_findings, false, '有存活 finding 时不是 issue_without_findings')
  eq(res.summary, '发现多处跨章冲突。')
  eq(res.findings.length, 4)
  deq(res.findings.map((f) => f.id), ['BA-1', 'BA-2', 'BA-3', 'BA-4'])
  deq(res.findings.map((f) => f.severity), ['blocker', 'major', 'minor', 'major'])
  deq(res.findings.map((f) => f.confidence), ['confirmed', 'confirmed', 'confirmed', 'hypothesis'])
  deq(res.findings.map((f) => f.confirmed), [true, true, true, false])
  // v2 阻断公式：BA-4 是 major+hypothesis 且未给 action → 归一化为 author_decide → 阻断
  deq(res.findings.map((f) => f.action), ['author_decide', 'author_decide', 'author_decide', 'author_decide'])
  deq(res.findings.map((f) => f.scope), ['cross_chapter', 'cross_chapter', 'cross_chapter', 'cross_chapter'])
  deq(res.findings.map((f) => f.blocking), [true, true, false, true])
  const findingKeys = [
    'acceptance', 'action', 'author_question', 'blocking', 'confidence', 'confirmed', 'do_not_add',
    'evidence', 'id', 'must_keep', 'options', 'scope', 'severity', 'suggested_action', 'summary',
    'topic', 'weak', 'why',
  ]
  for (let i = 0; i < res.findings.length; i += 1) {
    eq(res.findings[i].blocking, bookAudit.isBlockingFinding(res.findings[i]), `BA-${i + 1} blocking 与公式一致`)
    deq(Object.keys(res.findings[i]).sort(), findingKeys, `BA-${i + 1} 字段白名单固定`)
    for (const evidence of res.findings[i].evidence) {
      deq(Object.keys(evidence).sort(), ['chapter_id', 'quote'])
      eq(typeof evidence.chapter_id, 'number')
      ok(CHAPTERS.find((c) => c.chapter_id === evidence.chapter_id).text.includes(evidence.quote), '引文逐字存在')
    }
  }
  eq(res.findings[2].evidence[1].quote, '只剩两把青铜钥匙', '引文两端空白已裁剪')
  deq(res.counts, { total: 4, blocker: 1, major: 2, minor: 1, confirmed: 3, hypothesis: 1, blocking: 3 })
  eq(res.dropped_count, 0)
  eq(res.dropped_evidence_count, 0)
  eq(res.truncated, false)
  eq(res.truncated_count, 0)
  eq(res.content_hash, bookAudit.bookAuditContentHash(CHAPTERS))
  eq(res.content_hash, contentHashInd(CHAPTERS))

  const auditDefaults = {
    action: 'author_decide', scope: 'cross_chapter', suggested_action: '', author_question: '',
    options: [], acceptance: '', must_keep: [], do_not_add: [], weak: false,
  }
  const expectedFindings = [
    {
      id: 'BA-1', severity: 'blocker', confidence: 'confirmed', topic: '物件数量',
      summary: '青铜钥匙数量前后不一致', why: '第 1 章说共有三把，第 2 章却说只剩两把。',
      evidence: [{ chapter_id: 101, quote: '青铜钥匙共有三把' }, { chapter_id: 102, quote: '只剩两把青铜钥匙' }],
      ...auditDefaults, confirmed: true, blocking: true,
    },
    {
      id: 'BA-2', severity: 'major', confidence: 'confirmed', topic: '物件状态',
      summary: '楔子数量与手中实物不一致', why: '第 1 章说三处各一根，第 3 章手里却有两根拔下的楔子。',
      evidence: [{ chapter_id: 101, quote: '底下、侧面、顶梁各一根铁楔' }, { chapter_id: 103, quote: '掌心里是两根拔下的铁楔' }],
      ...auditDefaults, confirmed: true, blocking: true,
    },
    {
      id: 'BA-3', severity: 'minor', confidence: 'confirmed', topic: '物件归属',
      summary: '钥匙剩余数量（引文带空白）', why: '引文两端多余空白应被裁剪后逐字核验。',
      evidence: [{ chapter_id: 101, quote: '青铜钥匙共有三把' }, { chapter_id: 102, quote: '只剩两把青铜钥匙' }],
      ...auditDefaults, confirmed: true, blocking: false,
    },
    {
      id: 'BA-4', severity: 'major', confidence: 'hypothesis', topic: '规则/因果',
      summary: '敲击后果存疑', why: '两章都写顶梁楔子未动，疑似旧稿叠压。',
      evidence: [{ chapter_id: 102, quote: '顶梁那根楔子还在原处，没动过' }, { chapter_id: 103, quote: '顶梁那根楔子还在原处，没动过' }],
      ...auditDefaults, confirmed: false, blocking: true,
    },
  ]
  deq(res.findings, expectedFindings, '标准化结果应与期望逐字段一致（含 v2 默认 action/scope 与作者决策字段）')
  ok(/^[0-9a-f]{64}$/.test(res.audit_hash))
  eq(res.audit_hash, bookAudit.auditHashOf(res))
  eq(res.audit_hash, auditHashInd({ verdict: 'issues', summary: '发现多处跨章冲突。', findings: expectedFindings }), 'audit_hash 算法独立核对')
})

// ── 10 逐字证据边界 ─────────────────────────────────────────────────────────
test('BA-10 逐字证据：只裁剪两端空白；内部空白折叠/标点替换/省略号/错章一律不匹配', () => {
  const findings = [
    makeFinding({
      topic: '两端空白裁剪后通过',
      evidence: [
        { chapter_id: 101, quote: '  青铜钥匙共有三把\t' },
        { chapter_id: 102, quote: '\n只剩两把青铜钥匙 ' },
      ],
    }),
    makeFinding({
      topic: '内部空白折叠',
      evidence: [
        { chapter_id: 104, quote: '门后的木匣里空着' },
        { chapter_id: 101, quote: '青铜钥匙共有三把' },
      ],
    }),
    makeFinding({
      topic: '标点替换',
      evidence: [
        { chapter_id: 104, quote: '石壁上刻着:丑时。' },
        { chapter_id: 101, quote: '青铜钥匙共有三把' },
      ],
    }),
    makeFinding({
      topic: '追加省略号',
      evidence: [
        { chapter_id: 101, quote: '青铜钥匙共有三把……' },
        { chapter_id: 102, quote: '只剩两把青铜钥匙' },
      ],
    }),
    makeFinding({
      topic: '引文标错章节',
      evidence: [
        { chapter_id: 101, quote: '只剩两把青铜钥匙' },
        { chapter_id: 103, quote: '掌心里是两根拔下的铁楔' },
      ],
    }),
    makeFinding({
      topic: '内部空白原样一致',
      evidence: [
        { chapter_id: 104, quote: '门后的 木匣 里空着' },
        { chapter_id: 101, quote: '青铜钥匙共有三把' },
      ],
    }),
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), OPTIONS)
  eq(res.findings.length, 2, '只有两条证据逐字有效的 finding 存活')
  deq(res.findings.map((f) => f.topic), ['两端空白裁剪后通过', '内部空白原样一致'])
  eq(res.findings[0].evidence[0].quote, '青铜钥匙共有三把')
  eq(res.findings[0].evidence[1].quote, '只剩两把青铜钥匙')
  eq(res.dropped_count, 4)
  eq(res.dropped_evidence_count, 4)
})

test('BA-10b 引文长度上限：单条 quote ≤ 1000 字符；超长证据剔除并计数（不截断）', () => {
  eq(bookAudit.BOOK_AUDIT_MAX_QUOTE_CHARS, 1000, '引文长度上限常量')
  const longA = '甲'.repeat(1000)
  const longB = '乙'.repeat(1001)
  const chapters = [
    { chapter_id: 1, title: '第一章', text: `${longA}${longB}尾` },
    { chapter_id: 2, title: '第二章', text: '另一章原文。' },
  ]
  const atLimit = bookAudit.parseBookAuditResponse(rawOf(makeResponse({
    findings: [makeFinding({
      topic: '恰好 1000 字符',
      evidence: [{ chapter_id: 1, quote: longA }, { chapter_id: 2, quote: '另一章原文。' }],
    })],
  })), { chapters })
  eq(atLimit.findings.length, 1, '恰好 1000 字符的引文保留')
  eq(atLimit.findings[0].evidence[0].quote.length, 1000)
  eq(atLimit.dropped_count, 0)
  eq(atLimit.dropped_evidence_count, 0)

  const overLimit = bookAudit.parseBookAuditResponse(rawOf(makeResponse({
    findings: [
      makeFinding({
        topic: '超长引文不足两证',
        evidence: [{ chapter_id: 1, quote: longB }, { chapter_id: 2, quote: '另一章原文。' }],
      }),
      makeFinding({
        topic: '超长+合法两证仍存活',
        evidence: [
          { chapter_id: 1, quote: longB },
          { chapter_id: 2, quote: '另一章原文。' },
          { chapter_id: 1, quote: longA.slice(0, 500) },
        ],
      }),
    ],
  })), { chapters })
  eq(overLimit.findings.length, 1, '只有有效证据足够的 finding 存活')
  eq(overLimit.findings[0].topic, '超长+合法两证仍存活')
  eq(overLimit.findings[0].evidence.length, 2, '超长证据被剔除，不截断保留')
  eq(overLimit.dropped_count, 1, '一条整条剔除')
  eq(overLimit.dropped_evidence_count, 2, '超长证据逐条剔除并计数')
  ok(!JSON.stringify(overLimit).includes(longB), '超长引文不进入结果')
})

// ── 11 伪造引文 / 跨范围 / 数值字符串 id ────────────────────────────────────
test('BA-11 伪造引文与跨范围 chapter_id：剔除证据；不足则整条剔除并计数', () => {
  const findings = [
    makeFinding({ topic: '基准合法' }),
    makeFinding({
      topic: '伪造引文',
      evidence: [
        { chapter_id: 101, quote: '这是一句原文里根本没有的话' },
        { chapter_id: 102, quote: '只剩两把青铜钥匙' },
      ],
    }),
    makeFinding({
      topic: '跨范围两证',
      evidence: [
        { chapter_id: 101, quote: '青铜钥匙共有三把' },
        { chapter_id: 999, quote: '只剩两把青铜钥匙' },
      ],
    }),
    makeFinding({
      topic: '跨范围三证',
      evidence: [
        { chapter_id: 101, quote: '青铜钥匙共有三把' },
        { chapter_id: 102, quote: '只剩两把青铜钥匙' },
        { chapter_id: 999, quote: '掌心里是两根拔下的铁楔' },
      ],
    }),
    {
      severity: 'major',
      confidence: 'hypothesis',
      topic: '数值字符串 id',
      summary: '字符串 chapter_id 归一化',
      why: '数值字符串应归一化为数字后再定位章节。',
      evidence: [
        { chapter_id: '101', quote: '第一根楔子拔了出来' },
        { chapter_id: 103, quote: '掌心里是两根拔下的铁楔' },
      ],
    },
    makeFinding({
      topic: '非法 id 文本',
      evidence: [
        { chapter_id: 'ch-1', quote: '青铜钥匙共有三把' },
        { chapter_id: 102, quote: '只剩两把青铜钥匙' },
      ],
    }),
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), OPTIONS)
  eq(res.findings.length, 3)
  deq(res.findings.map((f) => f.topic), ['基准合法', '跨范围三证', '数值字符串 id'])
  deq(res.findings.map((f) => f.id), ['BA-1', 'BA-2', 'BA-3'])
  eq(res.findings[1].evidence.length, 2, '跨范围证据被剔除后余下 2 条跨章有效证据，finding 保留')
  deq(res.findings[1].evidence.map((e) => e.chapter_id), [101, 102])
  deq(res.findings[2].evidence.map((e) => e.chapter_id), [101, 103])
  ok(res.findings[2].evidence.every((e) => typeof e.chapter_id === 'number'), '数值字符串 id 已归一化为数字')
  eq(res.dropped_count, 3, '伪造引文、跨范围两证、非法 id 文本各整条剔除')
  eq(res.dropped_evidence_count, 4, '被剔除证据：伪造 1 + 跨范围 1 + 跨范围 1 + 非法 id 1')
})

// ── 12 单章证据 / scope（v2：intra 同章 2 条不同位置强引文可 confirmed；weak 降级） ──
test('BA-12 单章 scope：intra_chapter 同章 2 条不同位置强引文可 confirmed；重复/短引文 weak 降级；cross 维持 ≥2 章', () => {
  const sameChapter = [
    { chapter_id: 101, quote: '青铜钥匙共有三把' }, // 8 字、在 101 唯一出现（起点 24）
    { chapter_id: 101, quote: '放在门后的木匣里' }, // 8 字、在 101 唯一出现（起点 33，不同位置）
  ]
  const findings = [
    // 1) 同章两条不同位置的强引文 → 推断为 intra_chapter，confirmed 成立（不再整条剔除）
    makeFinding({ severity: 'blocker', confidence: 'confirmed', topic: 'intra confirmed', evidence: sameChapter }),
    // 2) 显式声明 cross_chapter 但证据只覆盖 1 章 → 不合格 → 降为 hypothesis（保留线索）
    makeFinding({ severity: 'blocker', confidence: 'confirmed', scope: 'cross_chapter', action: 'auto_fix', topic: 'cross 单章降级', evidence: sameChapter }),
    // 3) 同一引文重复两次：重复引文 weak，且不能算两个位置 → 降为 hypothesis
    makeFinding({
      severity: 'major', confidence: 'confirmed', scope: 'intra_chapter', action: 'auto_fix', topic: '重复引文 weak',
      evidence: [{ chapter_id: 101, quote: '青铜钥匙共有三把' }, { chapter_id: 101, quote: '青铜钥匙共有三把' }],
    }),
    // 4) 短引文（<8 字）weak → 降为 hypothesis
    makeFinding({
      severity: 'major', confidence: 'confirmed', scope: 'intra_chapter', action: 'auto_fix', topic: '短引文 weak',
      evidence: [{ chapter_id: 104, quote: '丑时。' }, { chapter_id: 104, quote: '石壁上刻着' }],
    }),
    // 5) hypothesis 同章证据原样保留
    {
      severity: 'major',
      confidence: 'hypothesis',
      action: 'auto_fix',
      scope: 'intra_chapter',
      topic: 'hypothesis 同章',
      summary: '同章两处措辞',
      why: 'hypothesis 不要求跨章。',
      evidence: sameChapter,
    },
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), OPTIONS)
  eq(res.findings.length, 5, '降级不整条丢弃（5 条全部保留）')
  const byTopic = new Map(res.findings.map((f) => [f.topic, f]))
  const intra = byTopic.get('intra confirmed')
  eq(intra.scope, 'intra_chapter', '缺省 scope 按证据推断为 intra_chapter')
  eq(intra.confirmed, true, '同章 2 条不同位置强引文 → confirmed')
  eq(intra.blocking, true, 'confirmed + blocker 阻断')
  eq(intra.weak, false)
  const cross = byTopic.get('cross 单章降级')
  eq(cross.confidence, 'hypothesis', 'cross 单章证据不满足 confirmed → 降级')
  eq(cross.confirmed, false)
  eq(cross.blocking, false, 'action=auto_fix 的 hypothesis 不阻断')
  const dup = byTopic.get('重复引文 weak')
  eq(dup.weak, true, '重复引文标 weak')
  eq(dup.confidence, 'hypothesis', 'weak 不得 confirmed')
  eq(dup.blocking, false)
  const short = byTopic.get('短引文 weak')
  eq(short.weak, true, '短引文标 weak')
  eq(short.confidence, 'hypothesis', 'short quote 不得 confirmed')
  eq(short.blocking, false)
  const hyp = byTopic.get('hypothesis 同章')
  eq(hyp.confidence, 'hypothesis')
  eq(hyp.confirmed, false)
  eq(hyp.blocking, false)
  eq(res.dropped_count, 0, '降级不是剔除')
  eq(res.dropped_evidence_count, 0)
  eq(res.counts.blocking, 1, '仅 intra confirmed 一条阻断')
})

// ── 13 证据数（v2：<2 剔除；>6 取前 6 条有效证据，不整条剔除） ─────────────────
test('BA-13 证据数：不足 2/缺失/非数组整条剔除；原始 >6 取前 6 条有效证据（不整条剔除）', () => {
  const six = [
    { chapter_id: 101, quote: '底下、侧面、顶梁各一根铁楔' },
    { chapter_id: 101, quote: '青铜钥匙共有三把' },
    { chapter_id: 101, quote: '放在门后的木匣里' },
    { chapter_id: 102, quote: '只剩两把青铜钥匙' },
    { chapter_id: 102, quote: '走廊尽头有一扇门' },
    { chapter_id: 103, quote: '掌心里是两根拔下的铁楔' },
  ]
  const seven = [...six, { chapter_id: 103, quote: '又出现一间亮灯的办公室' }]
  const eightWithInvalidFirst = [
    { chapter_id: 101, quote: '原文里根本没有这句伪造引文' },
    ...six,
    { chapter_id: 103, quote: '顶梁那根楔子还在原处，没动过' },
  ]
  const findings = [
    makeFinding({ topic: '零证据', evidence: [] }),
    makeFinding({ topic: '单证据', evidence: [six[0]] }),
    { severity: 'major', confidence: 'confirmed', topic: '缺 evidence 字段', summary: '摘要', why: '原因' },
    { severity: 'major', confidence: 'confirmed', topic: 'evidence 非数组', summary: '摘要', why: '原因', evidence: 'six' },
    makeFinding({ topic: '恰好六条', evidence: six }),
    makeFinding({ topic: '七条取前六', evidence: seven }),
    makeFinding({ topic: '八条含无效取前六有效', evidence: eightWithInvalidFirst }),
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), OPTIONS)
  eq(res.findings.length, 3, '恰好六条 / 七条 / 八条含无效 均保留（不再因 >6 整条剔除）')
  eq(res.findings[0].id, 'BA-1')
  eq(res.findings[0].topic, '恰好六条')
  eq(res.findings[0].evidence.length, 6)
  eq(res.findings[1].topic, '七条取前六')
  eq(res.findings[1].evidence.length, 6, '>6 取前 6 条有效证据')
  deq(res.findings[1].evidence, six, '七条时保留前 6 条有效证据')
  eq(res.findings[2].topic, '八条含无效取前六有效')
  eq(res.findings[2].evidence.length, 6)
  deq(res.findings[2].evidence, six, '第一条无效时从后续有效证据补齐前 6 条')
  eq(res.dropped_count, 4, '零证据/单证据/缺字段/非数组 各整条剔除')
  eq(res.dropped_evidence_count, 1, '八条夹具里伪造引文剔除并计数')
})

// ── 14 非法 severity / confidence / 缺字段 ──────────────────────────────────
test('BA-14 非法 severity/confidence/缺空字段：整条剔除并计数；大小写与空白归一化', () => {
  const findings = [
    makeFinding({ severity: 'critical' }),
    makeFinding({ severity: 'blocker', confidence: 'certain' }),
    makeFinding({ severity: undefined }),
    makeFinding({ severity: 'minor', confidence: undefined }),
    makeFinding({ severity: ' MAJOR ', confidence: ' Confirmed ', topic: '归一化-1' }),
    makeFinding({ severity: 'BLOCKER', confidence: 'HYPOTHESIS', topic: '归一化-2' }),
    makeFinding({ topic: '   ' }),
    makeFinding({ summary: undefined }),
    makeFinding({ why: ' \n ' }),
    null,
    'not-a-finding',
    ['array-finding'],
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), OPTIONS)
  eq(res.findings.length, 2)
  eq(res.dropped_count, 10)
  deq(res.findings.map((f) => f.id), ['BA-1', 'BA-2'])
  deq(res.findings.map((f) => f.topic), ['归一化-1', '归一化-2'])
  deq(res.findings.map((f) => f.severity), ['major', 'blocker'])
  deq(res.findings.map((f) => f.confidence), ['confirmed', 'hypothesis'])
  eq(res.findings[0].blocking, true, 'major+confirmed 阻断')
  // v2：blocker+hypothesis 缺 action → 归一化为 author_decide → 阻断（需作者表态）
  eq(res.findings[1].blocking, true, 'blocker+hypothesis+默认 author_decide 阻断')
  eq(res.findings[0].confirmed, true)
  eq(res.findings[1].confirmed, false)
  deq(res.findings.map((f) => f.action), ['author_decide', 'author_decide'], '缺 action 统一归一化为 author_decide')
})

test('BA-15 展示字段封顶：topic 120 / summary 500 / why 2000 / 顶层 summary 2000', () => {
  const raw = rawOf(makeResponse({
    summary: '总'.repeat(2500),
    findings: [makeFinding({ topic: '题'.repeat(200), summary: '摘'.repeat(800), why: '因'.repeat(3000) })],
  }))
  const res = bookAudit.parseBookAuditResponse(raw, OPTIONS)
  eq(res.findings.length, 1)
  eq(res.summary.length, 2000)
  eq(res.findings[0].topic.length, 120)
  eq(res.findings[0].summary.length, 500)
  eq(res.findings[0].why.length, 2000)
  eq(res.findings[0].topic, '题'.repeat(120))
  eq(res.findings[0].why, '因'.repeat(2000))
  eq(res.dropped_count, 0)

  // v2 作者决策字段的封顶与清洗（字符串列表过滤非字符串/空白、按条数封顶）
  const rawFields = rawOf(makeResponse({
    findings: [makeFinding({
      action: 'author_decide',
      author_question: '问'.repeat(450),
      suggested_action: '建'.repeat(200),
      acceptance: '收'.repeat(450),
      options: ['选'.repeat(250), '  ', 42, '第二项', '第三项', '第四项', '第五项'],
      must_keep: Array.from({ length: 7 }, (_, i) => `保留${i + 1}`),
      do_not_add: ['不得'.repeat(100), null, '新增项'],
    })],
  }))
  const capped = bookAudit.parseBookAuditResponse(rawFields, OPTIONS)
  eq(capped.findings.length, 1)
  const f = capped.findings[0]
  eq(f.author_question.length, 400, 'author_question 封顶 400')
  eq(f.suggested_action.length, 160, 'suggested_action 封顶 160')
  eq(f.acceptance.length, 400, 'acceptance 封顶 400')
  eq(f.options.length, 4, 'options 最多 4 条（过滤非字符串与空白）')
  eq(f.options[0].length, 200, 'option 每条封顶 200')
  ok(!f.options.some((x) => typeof x !== 'string' || !x), 'options 只留非空字符串')
  eq(f.must_keep.length, 5, 'must_keep 最多 5 条')
  eq(f.do_not_add.length, 2, 'do_not_add 过滤非字符串/null')
  eq(f.do_not_add[0].length, 160, 'do_not_add 每条封顶 160')
})

// ── 16 先校验后截断（v2） ───────────────────────────────────────────────────
test('BA-16 先校验后截断：全部候选校验后存活 >12 才截前 12，truncated_count=存活数-12', () => {
  const makeN = (n) => Array.from({ length: n }, (_, index) => makeFinding({
    topic: `冲突-${index + 1}`,
    summary: `摘要-${index + 1}`,
    why: `原因-${index + 1}`,
  }))
  const badFinding = (topic) => makeFinding({
    topic,
    evidence: [
      { chapter_id: 101, quote: '原文里没有的句子' },
      { chapter_id: 102, quote: '只剩两把青铜钥匙' },
    ],
  })
  const res14 = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings: makeN(14) })), OPTIONS)
  eq(res14.findings.length, 12)
  eq(res14.truncated, true)
  eq(res14.truncated_count, 2)
  eq(res14.dropped_count, 0)
  deq(res14.findings.map((f) => f.id), Array.from({ length: 12 }, (_, index) => `BA-${index + 1}`))
  eq(res14.findings[11].topic, '冲突-12')
  ok(!res14.findings.some((f) => f.topic === '冲突-13' || f.topic === '冲突-14'), '第 13/14 条有效发现被截掉')
  eq(res14.counts.total, 12)

  const res12 = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings: makeN(12) })), OPTIONS)
  eq(res12.findings.length, 12)
  eq(res12.truncated, false)
  eq(res12.truncated_count, 0)
  eq(res12.dropped_count, 0)

  // 13 条原始候选里 1 条不合格 → 先校验剔 1，存活 12 → 不再截断，第 13 条有效发现被保回
  const mixed = makeN(13)
  mixed[3] = badFinding('伪造项')
  const res13 = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings: mixed })), OPTIONS)
  eq(res13.findings.length, 12, '存活 12 条全部保留')
  eq(res13.dropped_count, 1)
  eq(res13.truncated, false, '存活数未超 12 → 不标截断')
  eq(res13.truncated_count, 0)
  ok(res13.findings.some((f) => f.topic === '冲突-13'), '第 13 条有效发现不被前 12 条里不合格的挤掉')
  eq(res13.findings[3].topic, '冲突-5', '剔除项不会占名额')
  deq(res13.findings.map((f) => f.id), Array.from({ length: 12 }, (_, index) => `BA-${index + 1}`))

  // 16 条里前 4 条不合格 + 12 条有效 → 存活 12，不截断；被剔除的记 dropped_count
  const invalidFirst = [
    badFinding('坏-1'), badFinding('坏-2'), badFinding('坏-3'), badFinding('坏-4'),
    ...Array.from({ length: 12 }, (_, index) => makeFinding({ topic: `有效-${index + 1}`, summary: `摘要-${index + 1}`, why: `原因-${index + 1}` })),
  ]
  const res16 = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings: invalidFirst })), OPTIONS)
  eq(res16.findings.length, 12)
  eq(res16.dropped_count, 4)
  eq(res16.truncated, false)
  eq(res16.truncated_count, 0)
  deq(res16.findings.map((f) => f.topic), Array.from({ length: 12 }, (_, index) => `有效-${index + 1}`))

  // 18 条：1 不合格 + 17 有效 → 存活 17 > 12 → 截前 12，truncated_count=5（被截掉的有效发现数）
  const many = [badFinding('坏-开头'), ...makeN(17)]
  const res18 = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings: many })), OPTIONS)
  eq(res18.findings.length, 12)
  eq(res18.dropped_count, 1)
  eq(res18.truncated, true)
  eq(res18.truncated_count, 5, '17 存活 - 12 = 5')
  deq(res18.findings.map((f) => f.topic), Array.from({ length: 12 }, (_, index) => `冲突-${index + 1}`))
  deq(res18.findings.map((f) => f.id), Array.from({ length: 12 }, (_, index) => `BA-${index + 1}`))
})

// ── 17 阻断真值表（v2 公式） ─────────────────────────────────────────────────
test('BA-17 isBlockingFinding 真值表：(confirmed || action==="author_decide") && (blocker|major)', () => {
  const table = {
    'confirmed:blocker': true,
    'confirmed:major': true,
    'confirmed:minor': false,
    'hypothesis:blocker': false,
    'hypothesis:major': false,
    'hypothesis:minor': false,
  }
  for (const [key, expected] of Object.entries(table)) {
    const [confidence, severity] = key.split(':')
    eq(bookAudit.isBlockingFinding({ severity, confidence }), expected, `${key}（缺 action）`)
  }
  const v2table = {
    'confirmed:blocker:auto_fix': true,
    'confirmed:major:auto_fix': true,
    'confirmed:minor:auto_fix': false,
    'hypothesis:blocker:auto_fix': false,
    'hypothesis:major:auto_fix': false,
    'hypothesis:minor:auto_fix': false,
    'confirmed:blocker:author_decide': true,
    'confirmed:major:author_decide': true,
    'confirmed:minor:author_decide': false,
    'hypothesis:blocker:author_decide': true,
    'hypothesis:major:author_decide': true,
    'hypothesis:minor:author_decide': false,
  }
  for (const [key, expected] of Object.entries(v2table)) {
    const [confidence, severity, action] = key.split(':')
    eq(bookAudit.isBlockingFinding({ severity, confidence, action }), expected, key)
  }
  eq(bookAudit.isBlockingFinding({ severity: 'major', confidence: 'confirmed', blocking: false }), true, '按公式重算，不信任预置 blocking')
  eq(bookAudit.isBlockingFinding({ severity: 'blocker', confidence: 'confirmed', blocking: false }), true)
  eq(bookAudit.isBlockingFinding({ severity: 'major', confidence: 'hypothesis', action: 'author_decide', blocking: false }), true, 'author_decide 的 major+hypothesis 阻断（F005/F006 式）')
  eq(bookAudit.isBlockingFinding({ severity: 'minor', confidence: 'confirmed', action: 'author_decide' }), false, 'minor 永不阻断')
  eq(bookAudit.isBlockingFinding({ severity: 'major', confidence: 'hypothesis', action: 'bogus' }), false, '非法 action 不触发 author_decide 分支')
  eq(bookAudit.isBlockingFinding(null), false)
  eq(bookAudit.isBlockingFinding(undefined), false)
  eq(bookAudit.isBlockingFinding({}), false)
  eq(bookAudit.isBlockingFinding({ severity: 'blocker' }), false)
  eq(bookAudit.isBlockingFinding({ confidence: 'confirmed' }), false)
  eq(bookAudit.isBlockingFinding({ severity: 'critical', confidence: 'confirmed' }), false)
  eq(bookAudit.isBlockingFinding({ severity: 'blocker', confidence: 'certain' }), false)
})

// ── 18 audit_hash ───────────────────────────────────────────────────────────
test('BA-18 audit_hash：基于标准化结果的稳定哈希；输入敏感、无时间戳/原始文本', () => {
  const base = makeResponse({
    summary: '固定摘要。',
    findings: [makeFinding({ severity: 'major', topic: '冲突A' })],
  })
  const resA = bookAudit.parseBookAuditResponse(rawOf(base), OPTIONS)
  const resA2 = bookAudit.parseBookAuditResponse(rawOf(base), OPTIONS)
  deq(resA2, resA, '同输入重复解析结果完全一致')
  ok(/^[0-9a-f]{64}$/.test(resA.audit_hash))
  eq(resA.audit_hash, bookAudit.auditHashOf(resA), 'auditHashOf 与 parse 返回的 audit_hash 一致')
  eq(resA.audit_hash, auditHashInd({ verdict: resA.verdict, summary: resA.summary, findings: resA.findings }), '算法=sha256(stableStringify({verdict,summary,findings}))')

  // 前后解释文字 + 多余字段不改变标准化结果 → 同一 audit_hash（不含原始文本）
  const withExtras = {
    ...base,
    patch: 'PATCH-SHOULD-BE-DROPPED',
    timestamp: '2026-12-21T00:00:00Z',
    findings: [{ ...base.findings[0], replacement: 'NEW-TEXT', id: 'X-1' }],
  }
  const resExtras = bookAudit.parseBookAuditResponse(`说明：\n${rawOf(withExtras)}\n以上。`, OPTIONS)
  eq(resExtras.audit_hash, resA.audit_hash, '模型原始文本/多余字段不进入 audit_hash')
  deq(resExtras.findings, resA.findings)

  // 标准化结果任一字段变化 → audit_hash 变化
  const resSummary = bookAudit.parseBookAuditResponse(rawOf({ ...base, summary: '换了摘要。' }), OPTIONS)
  ok(resSummary.audit_hash !== resA.audit_hash, 'summary 变化即变')
  const resSeverity = bookAudit.parseBookAuditResponse(rawOf({
    verdict: 'issues',
    summary: base.summary,
    findings: [makeFinding({ severity: 'blocker', topic: '冲突A' })],
  }), OPTIONS)
  ok(resSeverity.audit_hash !== resA.audit_hash, 'finding severity 变化即变')
  const resTwo = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [makeFinding({ topic: '冲突A' }), makeFinding({ topic: '冲突B' })],
  }), OPTIONS)
  const resTwoSwapped = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [makeFinding({ topic: '冲突B' }), makeFinding({ topic: '冲突A' })],
  }), OPTIONS)
  ok(resTwo.audit_hash !== resTwoSwapped.audit_hash, 'findings 顺序敏感（稳定序列化保留顺序）')

  // dropped_count 不参与哈希（同一 verdict/summary/findings）
  const withDropped = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [
      makeFinding({ topic: '冲突A' }),
      makeFinding({
        topic: '坏项',
        evidence: [
          { chapter_id: 101, quote: '原文里没有的句子' },
          { chapter_id: 102, quote: '只剩两把青铜钥匙' },
        ],
      }),
    ],
  }), OPTIONS)
  eq(withDropped.dropped_count, 1)
  deq(withDropped.findings, resA.findings)
  eq(withDropped.audit_hash, resA.audit_hash, 'dropped_count 不参与 audit_hash')

  eq(bookAudit.auditHashOf({}), auditHashInd({ verdict: 'pass', summary: '', findings: [] }), 'auditHashOf({}) 期望值')
  eq(bookAudit.auditHashOf({ ...resA, dropped_count: 999, truncated: true, extra: 'x' }), resA.audit_hash, 'auditHashOf 只取 verdict/summary/findings')
  // v2 作者决策字段进入 findings → 进入 audit_hash（决定绑定到审读结论）；诊断字段不入哈希
  const resOptionA = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [makeFinding({ topic: '冲突A', action: 'author_decide', options: ['方案甲', '方案乙'], author_question: '选哪套口径？' })],
  }), OPTIONS)
  const resOptionB = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [makeFinding({ topic: '冲突A', action: 'author_decide', options: ['方案甲', '方案丙'], author_question: '选哪套口径？' })],
  }), OPTIONS)
  ok(resOptionA.audit_hash !== resOptionB.audit_hash, 'options 变化 → audit_hash 变化')
  eq(resOptionA.audit_hash, bookAudit.auditHashOf(resOptionA))
  const resDiag = bookAudit.parseBookAuditResponse(rawOf({
    ...base,
    findings: [makeFinding({ topic: '冲突A', action: 'author_decide', options: ['方案甲', '方案乙'], author_question: '选哪套口径？' })],
  }), OPTIONS)
  eq(resDiag.audit_hash, resOptionA.audit_hash, '同 findings 重复解析 hash 稳定')
  ok(!/[年月日TZ:\-]/.test(resA.audit_hash), 'audit_hash 只是 64 位 hex，不含时间戳字符')
})

// ── 19 非法输出 ─────────────────────────────────────────────────────────────
test('BA-19 非法 JSON / 空输出 / 非对象形状：抛 BookAuditError 带短码与原因，不退化成通过', () => {
  const bad = [
    ['', 'EMPTY_OUTPUT'],
    ['   \n\t ', 'EMPTY_OUTPUT'],
    ['```json\n\n```', 'EMPTY_OUTPUT'],
    ['这不是 JSON', 'MALFORMED_JSON'],
    ['{"verdict":"pass","summary":"x","findings":[', 'MALFORMED_JSON'],
    ['[{"verdict":"pass","summary":"x","findings":[]}]', 'INVALID_SHAPE'],
    ['"pass"', 'INVALID_SHAPE'],
    ['null', 'INVALID_SHAPE'],
    ['123', 'INVALID_SHAPE'],
    ['{"verdict":"pass","summary":"x","findings":"none"}', 'INVALID_FINDINGS'],
    ['{"verdict":"pass","summary":"x","findings":{}}', 'INVALID_FINDINGS'],
  ]
  for (const [raw, reason] of bad) {
    const err = throwsCode(() => bookAudit.parseBookAuditResponse(raw, OPTIONS), 'BOOK_AUDIT_RESPONSE_INVALID', reason, `raw=${JSON.stringify(raw.slice(0, 30))}`)
    ok(err instanceof bookAudit.BookAuditError, '应为 BookAuditError 实例')
    eq(err.name, 'BookAuditError')
  }
})

// ── 20 容错解析 ─────────────────────────────────────────────────────────────
test('BA-20 容错：代码围栏、前后解释文字、无关花括号、缺省/ null findings', () => {
  const body = { verdict: 'pass', summary: '未发现可举证的跨章冲突。', findings: [] }
  const fenced = `\`\`\`json\n${rawOf(body)}\n\`\`\``
  const resFenced = bookAudit.parseBookAuditResponse(fenced, OPTIONS)
  eq(resFenced.verdict, 'pass')
  eq(resFenced.findings.length, 0)
  const prose = `好的，审读结果如下：\n${rawOf(body)}\n以上。`
  eq(bookAudit.parseBookAuditResponse(prose, OPTIONS).audit_hash, resFenced.audit_hash)
  const noisy = `说明 {这不是 JSON} 然后 ${rawOf(body)} 结束。`
  eq(bookAudit.parseBookAuditResponse(noisy, OPTIONS).audit_hash, resFenced.audit_hash)
  const missing = bookAudit.parseBookAuditResponse('{"verdict":"pass","summary":"无发现"}', OPTIONS)
  eq(missing.findings.length, 0)
  eq(missing.verdict, 'pass')
  eq(missing.dropped_count, 0)
  eq(missing.truncated, false)
  eq(missing.counts.total, 0)
  eq(missing.content_hash, bookAudit.bookAuditContentHash(CHAPTERS))
  const nullFindings = bookAudit.parseBookAuditResponse('{"verdict":"issues","summary":"有疑点","findings":null}', OPTIONS)
  eq(nullFindings.findings.length, 0)
  eq(nullFindings.verdict, 'issues', '模型说 issues 但无有效 finding：仍不写成 pass')
  eq(nullFindings.model_verdict, 'issues', 'model_verdict 记录模型原判')
  eq(nullFindings.issue_without_findings, true, '模型说 issues 但无任何存活 finding → 告警位')
  eq(nullFindings.audit_hash, bookAudit.auditHashOf(nullFindings))
  eq(missing.issue_without_findings, false, '模型说 pass 且无 finding → 非告警')
  eq(missing.model_verdict, 'pass')
  // 模型说 issues 且 finding 全被剔除（有候选但均不合格）→ 同样保留告警位
  const droppedAll = bookAudit.parseBookAuditResponse(rawOf({
    verdict: 'issues', summary: '疑似有冲突',
    findings: [makeFinding({ evidence: [{ chapter_id: 101, quote: '原文里没有的句子' }, { chapter_id: 102, quote: '只剩两把青铜钥匙' }] })],
  }), OPTIONS)
  eq(droppedAll.findings.length, 0)
  eq(droppedAll.verdict, 'issues')
  eq(droppedAll.model_verdict, 'issues')
  eq(droppedAll.issue_without_findings, true)
  eq(droppedAll.dropped_count, 1)
  ok(!JSON.stringify(droppedAll).includes('原文里没有的句子'), '被剔除候选不进入结果')
})

// ── 21 多余字段剥离 / 不输出补丁 ────────────────────────────────────────────
test('BA-21 字段白名单：v2 作者决策字段保留并清洗；模型 id/假哈希/patch/replacement/改文指令仍全部剥离', () => {
  const modelFinding = {
    ...makeFinding({ severity: 'blocker', topic: '物件数量' }),
    id: 'MODEL-1',
    action: 'author_decide',
    scope: 'cross_chapter',
    suggested_action: '  建议先统一三楔账口径（不是改文文本）  ',
    author_question: '三根原楔究竟在哪三个位置？',
    options: ['以前五章为准', '以后段为准', 123, '   '],
    acceptance: '每根楔子的位置、持有人与剩余数全无歧义',
    must_keep: ['三根、底下、侧面、顶梁的原始配置', 42, '  '],
    do_not_add: ['未经作者确认的第四种楔子规则'],
    patch: 'PATCH-BODY',
    replacement: 'REPLACEMENT-BODY',
    new_text: 'NEW-TEXT-BODY',
    suggested_fix: 'FIX-BODY',
    rewrite: 'REWRITE-BODY',
    chapter_title: '模型自带标题',
    evidence: [
      { chapter_id: 101, quote: '青铜钥匙共有三把', chapter_title: '第 1 章', replace: 'REPLACE-EVIDENCE' },
      { chapter_id: 102, quote: '只剩两把青铜钥匙', note: 'extra-evidence-note' },
    ],
  }
  const raw = rawOf({
    verdict: 'issues',
    summary: '模型摘要。',
    findings: [modelFinding],
    patch: 'TOP-PATCH',
    replacement: 'TOP-REPLACEMENT',
    new_text: 'TOP-NEW-TEXT',
    suggested_fix: 'TOP-FIX',
    audit_hash: 'deadbeef'.repeat(8),
    content_hash: 'fakehash',
    timestamp: '2026-12-21T00:00:00Z',
    raw_text: 'RAW-MODEL-TEXT',
    extra: { anything: true },
  })
  const res = bookAudit.parseBookAuditResponse(raw, OPTIONS)
  deq(Object.keys(res).sort(), ['audit_hash', 'content_hash', 'counts', 'dropped_count', 'dropped_evidence_count', 'findings', 'issue_without_findings', 'model_verdict', 'summary', 'truncated', 'truncated_count', 'verdict'])
  eq(res.findings.length, 1)
  deq(Object.keys(res.findings[0]).sort(), [
    'acceptance', 'action', 'author_question', 'blocking', 'confidence', 'confirmed', 'do_not_add',
    'evidence', 'id', 'must_keep', 'options', 'scope', 'severity', 'suggested_action', 'summary',
    'topic', 'weak', 'why',
  ])
  deq(Object.keys(res.findings[0].evidence[0]).sort(), ['chapter_id', 'quote'])
  deq(Object.keys(res.findings[0].evidence[1]).sort(), ['chapter_id', 'quote'])
  eq(res.findings[0].id, 'BA-1')
  eq(res.summary, '模型摘要。')
  ok(res.audit_hash !== 'deadbeef'.repeat(8))
  ok(res.content_hash !== 'fakehash')
  eq(res.content_hash, bookAudit.bookAuditContentHash(CHAPTERS))
  eq(res.audit_hash, auditHashInd({ verdict: res.verdict, summary: res.summary, findings: res.findings }))
  eq(res.findings[0].blocking, true)
  eq(res.findings[0].confirmed, true)
  // v2 作者决策字段被保留并清洗（不是 patch/replacement 文本）
  eq(res.findings[0].action, 'author_decide')
  eq(res.findings[0].scope, 'cross_chapter')
  eq(res.findings[0].suggested_action, '建议先统一三楔账口径（不是改文文本）')
  eq(res.findings[0].author_question, '三根原楔究竟在哪三个位置？')
  deq(res.findings[0].options, ['以前五章为准', '以后段为准'])
  eq(res.findings[0].acceptance, '每根楔子的位置、持有人与剩余数全无歧义')
  deq(res.findings[0].must_keep, ['三根、底下、侧面、顶梁的原始配置'])
  deq(res.findings[0].do_not_add, ['未经作者确认的第四种楔子规则'])
  eq(res.findings[0].weak, false)
  const serialized = rawOf(res)
  for (const kept of ['三根原楔究竟在哪三个位置？', '以前五章为准', '以后段为准', '每根楔子的位置、持有人与剩余数全无歧义', '未经作者确认的第四种楔子规则']) {
    ok(serialized.includes(kept), `新字段值应保留：${kept}`)
  }
  for (const leaked of [
    'PATCH-BODY', 'REPLACEMENT-BODY', 'NEW-TEXT-BODY', 'FIX-BODY', 'REWRITE-BODY',
    'TOP-PATCH', 'TOP-REPLACEMENT', 'TOP-NEW-TEXT', 'TOP-FIX',
    'MODEL-1', 'deadbeef', 'fakehash', '2026-12-21', 'RAW-MODEL-TEXT',
    'REPLACE-EVIDENCE', 'extra-evidence-note', '模型自带标题',
  ]) {
    ok(!serialized.includes(leaked), `结果不应含模型多余字段值：${leaked}`)
  }
})

// ── 22 入参不可变 + 非法 chapters ───────────────────────────────────────────
test('BA-22 不修改入参、无共享引用；非法 chapters 抛带码错误', () => {
  const chapters = deepFreeze(clone(CHAPTERS))
  const snapshot = rawOf(chapters)
  const raw = rawOf(makeResponse({ findings: [makeFinding({ severity: 'blocker' })] }))
  let prepared = null
  let promptRes = null
  let contentHash = null
  let parsed = null
  try {
    prepared = bookAudit.prepareBookAudit({ chapters })
    promptRes = bookAudit.buildBookAuditPrompt({ chapters })
    contentHash = bookAudit.bookAuditContentHash(chapters)
    parsed = bookAudit.parseBookAuditResponse(raw, { chapters })
  } catch (e) {
    ok(false, `对冻结入参调用不应抛错（不允许修改入参）：${e?.message || e}`)
  }
  ok(prepared && prepared.ok === true)
  deq(promptRes, prepared)
  eq(contentHash, prepared.content_hash)
  eq(rawOf(chapters), snapshot, '入参未被修改')
  eq(parsed.findings[0].evidence[0].quote, '青铜钥匙共有三把')

  parsed.findings[0].evidence.push({ chapter_id: 104, quote: '丑时。' })
  parsed.findings[0].topic = '被改写'
  parsed.findings[0].evidence[0].quote = '被改写'
  eq(rawOf(chapters), snapshot, '修改返回值不影响入参')
  eq(chapters[0].topic, undefined)

  throwsCode(() => bookAudit.prepareBookAudit({ chapters: 'nope' }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
  throwsCode(() => bookAudit.prepareBookAudit(), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
  throwsCode(() => bookAudit.prepareBookAudit({ chapters: [null] }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTER_ITEM_INVALID')
  throwsCode(() => bookAudit.prepareBookAudit({ chapters: [{ title: '无 id', text: 'x' }] }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTER_ID_INVALID')
  throwsCode(() => bookAudit.prepareBookAudit({ chapters: [{ chapter_id: 'abc', title: '', text: '' }] }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTER_ID_INVALID')
  throwsCode(() => bookAudit.bookAuditContentHash(CHAPTERS.concat([{ chapter_id: 101, title: '重复', text: 'x' }])), 'BOOK_AUDIT_INPUT_INVALID', 'DUPLICATE_CHAPTER_ID')
  throwsCode(() => bookAudit.parseBookAuditResponse(raw, { chapters: null }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
  throwsCode(() => bookAudit.buildBookAuditPrompt({ chapters: undefined }), 'BOOK_AUDIT_INPUT_INVALID', 'CHAPTERS_NOT_ARRAY')
})

// ── 23 10 章书稿形态 ────────────────────────────────────────────────────────
test('BA-23 10 章书稿：提示词覆盖全章，解析与计数汇总正确', () => {
  const chapters = Array.from({ length: 10 }, (_, index) => ({
    chapter_id: 201 + index,
    title: `第 ${index + 1} 章 卷${index + 1}`,
    text: `这是第 ${index + 1} 章的正文。铁楔编号 ${index + 1}。`,
  }))
  const prep = bookAudit.prepareBookAudit({ chapters })
  eq(prep.ok, true)
  eq(prep.chapter_count, 10)
  for (const chapter of chapters) {
    ok(prep.prompt.includes(chapter.text), `缺第 ${chapter.chapter_id} 章原文`)
    ok(prep.prompt.includes(chapter.title), `缺第 ${chapter.chapter_id} 章题名`)
    ok(prep.prompt.includes(`chapter_id=${chapter.chapter_id}`), `缺 chapter_id=${chapter.chapter_id}`)
  }
  const model = {
    verdict: 'issues',
    summary: '两处冲突。',
    findings: [
      {
        severity: 'blocker',
        confidence: 'confirmed',
        topic: '物件数量',
        summary: '铁楔编号冲突',
        why: '第 1 章与第 2 章对同一编号的铁楔记法不同。',
        evidence: [
          { chapter_id: 201, quote: '铁楔编号 1。' },
          { chapter_id: 202, quote: '铁楔编号 2。' },
        ],
      },
      {
        severity: 'minor',
        confidence: 'hypothesis',
        topic: '重复场景',
        summary: '相邻章句式近似',
        why: '两章句式近似，疑似叠压。',
        evidence: [
          { chapter_id: 209, quote: '这是第 9 章的正文。' },
          { chapter_id: 210, quote: '这是第 10 章的正文。' },
        ],
      },
    ],
  }
  const res = bookAudit.parseBookAuditResponse(rawOf(model), { chapters })
  eq(res.findings.length, 2)
  eq(res.counts.total, 2)
  eq(res.counts.blocker, 1)
  eq(res.counts.minor, 1)
  eq(res.counts.blocking, 1)
  // v2：第一条正文引文「铁楔编号 1。」只有 7 字（<8 字）→ 两条证据都 weak → confirmed 降为 hypothesis；
  // 缺 action 归一化为 author_decide → blocker+major 条件里 severity=blocker → 仍阻断。
  eq(res.counts.hypothesis, 2, '短引文 weak → 两条都是 hypothesis')
  eq(res.counts.confirmed, 0)
  eq(res.findings[0].weak, true, '短引文标 weak')
  eq(res.findings[0].confidence, 'hypothesis', 'weak 不得 confirmed')
  eq(res.findings[0].blocking, true, 'blocker + 默认 author_decide 仍阻断')
  eq(res.dropped_count, 0)
  eq(res.content_hash, prep.content_hash)
  eq(res.content_hash, contentHashInd(chapters))
})

// ── 24 verdict 归一化 ───────────────────────────────────────────────────────
test('BA-24 verdict 归一化：有存活 finding 即 issues；模型 issues 全剔时 issue_without_findings 告警', () => {
  const passWithFinding = bookAudit.parseBookAuditResponse(rawOf({ verdict: 'pass', summary: '说 pass', findings: [makeFinding()] }), OPTIONS)
  eq(passWithFinding.verdict, 'issues', '模型说 pass 但存在已核验 finding → issues')
  eq(passWithFinding.model_verdict, 'pass')
  eq(passWithFinding.issue_without_findings, false)

  const issuesAllDropped = bookAudit.parseBookAuditResponse(rawOf({
    verdict: 'issues',
    summary: '有冲突',
    findings: [makeFinding({
      evidence: [
        { chapter_id: 101, quote: '原文里没有的句子' },
        { chapter_id: 102, quote: '只剩两把青铜钥匙' },
      ],
    })],
  }), OPTIONS)
  eq(issuesAllDropped.verdict, 'issues', '模型说 issues 但证据全被剔除：仍不写成 pass')
  eq(issuesAllDropped.model_verdict, 'issues')
  eq(issuesAllDropped.issue_without_findings, true, '全剔除告警位：UI/manifest 不得静默说“未发现”')
  eq(issuesAllDropped.findings.length, 0)
  eq(issuesAllDropped.dropped_count, 1)
  eq(issuesAllDropped.counts.blocking, 0)

  const unknown = bookAudit.parseBookAuditResponse(rawOf({ verdict: 'warning', summary: 'x', findings: [] }), OPTIONS)
  eq(unknown.verdict, 'pass')
  eq(unknown.model_verdict, 'pass')
  eq(unknown.issue_without_findings, false)
  ok(['pass', 'issues'].includes(unknown.verdict), 'verdict 只能是 pass/issues')

  const clean = bookAudit.parseBookAuditResponse(rawOf({ verdict: 'pass', summary: '无冲突', findings: [] }), OPTIONS)
  eq(clean.verdict, 'pass')
  eq(clean.model_verdict, 'pass')
  eq(clean.issue_without_findings, false)
  eq(clean.counts.total, 0)
  eq(clean.counts.blocking, 0)
})

// ── 25 弱证据：章节内多处出现（无法唯一定位）与 intra 位置判定 ────────────────
test('BA-25 弱证据：长引文在章节内出现多次 → weak 降级；intra 需不同位置的强引文', () => {
  const chapters = [
    {
      chapter_id: 1,
      title: '重复句章',
      text: '同一句话出现了两次。另一句不同的原文。同一句话出现了两次。结尾一句也不短。',
    },
  ]
  const repeatedQuote = '同一句话出现了两次。' // 10 字，但在本章出现 2 次 → 无法唯一定位 → weak
  const uniqueQuote = '另一句不同的原文。' // 10 字，唯一出现
  const findings = [
    // 同章两条，其中一条多处出现 → 含 weak 证据 → 不得 confirmed
    makeFinding({
      severity: 'major', confidence: 'confirmed', action: 'auto_fix', scope: 'intra_chapter', topic: '多处出现 weak',
      evidence: [{ chapter_id: 1, quote: repeatedQuote }, { chapter_id: 1, quote: uniqueQuote }],
    }),
    // 同章两条唯一强引文、位置不同 → confirmed 成立
    makeFinding({
      severity: 'major', confidence: 'confirmed', action: 'auto_fix', scope: 'intra_chapter', topic: 'intra 两条强引文',
      evidence: [{ chapter_id: 1, quote: uniqueQuote }, { chapter_id: 1, quote: '结尾一句也不短。' }],
    }),
  ]
  const res = bookAudit.parseBookAuditResponse(rawOf(makeResponse({ findings })), { chapters })
  eq(res.findings.length, 2)
  const weak = res.findings.find((f) => f.topic === '多处出现 weak')
  eq(weak.weak, true, '章节内多处出现 → weak')
  eq(weak.confidence, 'hypothesis', 'weak 不得 confirmed')
  eq(weak.confirmed, false)
  eq(weak.blocking, false, 'auto_fix + hypothesis 不阻断')
  const strong = res.findings.find((f) => f.topic === 'intra 两条强引文')
  eq(strong.weak, false)
  eq(strong.confidence, 'confirmed', '同章 2 条唯一且位置不同的引文 → confirmed')
  eq(strong.blocking, true)
  eq(res.dropped_count, 0)
})

// ── 26 常量联动：engine max_tokens = wizard 估算输出 = 4096；输出建议与预算自洽；关闭态逐字节不变 ──
test('BA-26 常量联动：BOOK_AUDIT_MAX_TOKENS = CALL_SHAPES.book_audit.output = 4096，输出建议与之自洽；关闭态 consent/估算逐字节不变', () => {
  const engineSource = fs.readFileSync(ENGINE_PATH, 'utf8')
  const matched = /const BOOK_AUDIT_MAX_TOKENS\s*=\s*(\d+)/.exec(engineSource)
  ok(matched, 'engine.mjs 应存在 BOOK_AUDIT_MAX_TOKENS 常量')
  const engineMaxTokens = Number(matched[1])
  eq(engineMaxTokens, 4096, 'engine BOOK_AUDIT_MAX_TOKENS = 4096（改它必须同步 wizard 估算与请求文件）')
  const baseAuto = {
    auto_propose_events: false, auto_propose_memory: false, review_enabled: false,
    auto_repair: false, max_repairs_per_chapter: 0,
  }
  const estOff = wizard.estimateRun({ chapters: 2, wordsPerChapter: 600, model: 'm', automation: baseAuto })
  const estOn = wizard.estimateRun({ chapters: 2, wordsPerChapter: 600, model: 'm', automation: { ...baseAuto, book_audit_enabled: true } })
  eq(estOn.tokens.output - estOff.tokens.output, engineMaxTokens, 'wizard CALL_SHAPES.book_audit.output 与 engine max_tokens 同值')
  eq(estOn.tokens.input - estOff.tokens.input, 67000, '输入估算按 60000×1.1 + 固定说明 1000 口径')
  eq(estOn.calls.p50 - estOff.calls.p50, 1, '开启审读固定 +1 次调用')
  ok(bookAudit.BOOK_AUDIT_OUTPUT_CHARS_HINT * 1.1 <= engineMaxTokens, '整份 JSON ≤3000 字（≈3300 token）不超过 4096 输出预算')
  ok(bookAudit.BOOK_AUDIT_WHY_HINT_CHARS + bookAudit.BOOK_AUDIT_SUMMARY_HINT_CHARS + bookAudit.BOOK_AUDIT_QUOTE_HINT_CHARS * 2 < bookAudit.BOOK_AUDIT_OUTPUT_CHARS_HINT, '单条典型 finding 长度上限之和落在整份输出建议内')

  const strip = (e) => { const { generated_at: _g, ...rest } = e; return JSON.stringify(rest) }
  const estOff2 = wizard.estimateRun({ chapters: 2, wordsPerChapter: 600, model: 'm', automation: baseAuto })
  eq(strip(estOff2), strip(estOff), '关闭审读时估算逐字节一致')
  const estFalse = wizard.estimateRun({ chapters: 2, wordsPerChapter: 600, model: 'm', automation: { ...baseAuto, book_audit_enabled: false } })
  eq(strip(estFalse), strip(estOff), '显式 false 与缺省逐字节一致')
  ok(!('warnings' in estOff) && !('warnings' in estFalse), '关闭态没有长书告警字段')

  const mkConsent = (automation) => wizard.buildConsent({
    data: wizard.normalizeWizardData({ automation }),
    workId: 1, mode: 'new', channel: 'direct', configId: 1, model: 'm', estimate: { chapters: 2 },
  })
  const cOff = mkConsent({ budget_cny: 1, api_call_limit: 60 })
  const cFalse = mkConsent({ budget_cny: 1, api_call_limit: 60, book_audit_enabled: false })
  eq(cOff.hash, cFalse.hash, '关闭态 consent hash 逐字节不变')
  eq(JSON.stringify(cFalse.consent), JSON.stringify(cOff.consent), '关闭态 consent 形状逐字节不变')
  ok(!Object.prototype.hasOwnProperty.call(cOff.consent.flags, 'book_audit_enabled'))
  const cOn = mkConsent({ budget_cny: 1, api_call_limit: 60, book_audit_enabled: true })
  eq(cOn.consent.flags.book_audit_enabled, true, '开启时进 consent.flags')
  ok(cOn.hash !== cOff.hash, '开启改变 consent hash（仅开启态形状变化）')
})

// ── 27 长书 60k 上限：向导预估阶段提示（TOO_LARGE 跳过 + 不自动分窗计费） ──────
test('BA-27 长书 60k 上限：预计 30 章 × 2000 字起在预估阶段提示 TOO_LARGE 跳过，不做自动分窗计费', () => {
  eq(bookAudit.BOOK_AUDIT_MAX_CHARS, 60000)
  const auto = {
    auto_propose_events: false, auto_propose_memory: false, review_enabled: false,
    auto_repair: false, max_repairs_per_chapter: 0, book_audit_enabled: true,
  }
  const at30 = wizard.estimateRun({ chapters: 30, wordsPerChapter: 2000, model: 'm', automation: auto })
  ok(Array.isArray(at30.warnings) && at30.warnings.length === 1, '30 章 × 2000 字达到 60000 上限 → 告警')
  ok(at30.warnings[0].includes('60000'))
  ok(at30.warnings[0].includes('TOO_LARGE'))
  ok(at30.warnings[0].includes('不会调用模型'))
  ok(at30.warnings[0].includes('不会自动分窗'))
  ok(at30.warnings[0].includes('分窗审读需作者显式授权'))
  ok(at30.uncertainty.some((u) => u.includes('TOO_LARGE') && u.includes('分窗')), 'uncertainty 同步写明')
  const over = wizard.estimateRun({ chapters: 31, wordsPerChapter: 2000, model: 'm', automation: auto })
  ok(over.warnings && over.warnings[0].includes('62000'), '31 章 × 2000 字 = 62000 如实列出预计字符数')
  const small = wizard.estimateRun({ chapters: 10, wordsPerChapter: 2000, model: 'm', automation: auto })
  ok(!('warnings' in small), '10 章 × 2000 字远低于上限 → 无告警')
  const off = wizard.estimateRun({ chapters: 31, wordsPerChapter: 2000, model: 'm', automation: { ...auto, book_audit_enabled: false } })
  ok(!('warnings' in off), '关闭审读不告警、不加字段')
  ok(!off.uncertainty.some((u) => u.includes('整书')), '关闭时 uncertainty 不出现审读说明')
})

// ── 28 计划层校验：每章应有非空 goal 的保存告警；不改旧 plan 字段集合 ──────────
test('BA-28 计划层校验：缺本章目标 → plot 保存告警（不拦截、不写回伪造 goal）；旧 plan 字段集合逐字节不变', () => {
  const partial = wizard.validateStep('plot', {
    lines: [{ title: '主线', kind: 'main' }],
    chapters: [{ index: 1, title: '夜班车', goal: '进入旧站台' }],
  }, { chapterCount: 4 })
  eq(partial.ok, true, '缺目标不拦截保存（作者可稍后补或显式接受占位确认）')
  const gap = (partial.warnings || []).find((w) => w.code === 'CHAPTER_GOAL_MISSING')
  ok(gap, '缺目标必须有可验证的保存告警')
  eq(gap.missing_count, 3)
  deq(gap.sample, [2, 3, 4])
  ok(gap.message.includes('本章目标'))
  ok(gap.message.includes('占位章节'))
  eq(partial.data.plot.chapters.length, 1, '校验不补造缺目标章条')
  eq(partial.data.plot.chapters[0].goal, '进入旧站台')

  const full = wizard.validateStep('plot', {
    lines: [{ title: '主线', kind: 'main' }],
    chapters: Array.from({ length: 4 }, (_, i) => ({ index: i + 1, title: `第${i + 1}章`, goal: `第${i + 1}章目标` })),
  }, { chapterCount: 4 })
  eq((full.warnings || []).length, 0, '每章都有 goal → 无告警')

  const noChapters = wizard.validateStep('plot', { lines: [{ title: '主线', kind: 'main' }] }, { chapterCount: 4 })
  eq((noChapters.warnings || []).length, 0, '前端只读展示不提交 chapters → 不误报')

  // 旧 plan 逐字节不变：向导没有章条时不新增 goal 键（F4 既有断言同口径，不破坏）
  const oldData = wizard.normalizeWizardData({ name: { title: '旧书' }, basis: { total_chapters: 4 } })
  const oldPlan = wizard.buildRunPlan({
    data: oldData, mode: 'existing', workId: 2,
    chapters: [{ chapter_id: 11, index: 1, title: '第1章', target_words: 800, skip: false }],
    channel: 'direct', configId: 1, model: 'm', reasoningEffort: '', estimate: { version: 'e' },
  })
  eq(Object.keys(oldPlan.chapters[0]).sort().join(','), 'chapter_id,index,skip,skip_reason,target_words,title', '旧 plan 章条字段集合逐字节不变')
  const merged = wizard.mergeChapterPlan({ chapters: [{ chapter_id: 1, index: 1 }], planChapters: [{ index: 1, goal: '   ' }] })
  ok(!Object.prototype.hasOwnProperty.call(merged[0], 'goal'), '空 goal 不新增键（不破坏旧 plan 形状）')
})

// ── 逐章复审遗留线索 + 确定性影子核对（P0-1）────────────────────────────────
const SHADOW_CHAPTERS = [
  { chapter_id: 201, title: '停在十一点四十七分', text: '柜台后面那座老座钟敲了六下。五点四十一分。林迟把木牌翻过去一半。' },
  { chapter_id: 202, title: '复写页上的名字', text: '这一页填得很满。送修人那栏空着，物件写的是“怀表一只”。' },
  { chapter_id: 203, title: '午夜前一刻', text: '林迟把登记簿放回铁柜。雨又落起来了。' },
]
const SHADOW_CLUES = [
  { chapter_id: 201, quote: '柜台后面那座老座钟敲了六下。五点四十一分。', issue: '座钟敲六下应是六点整，与五点四十一分自相矛盾', impact: '时间对不上', severity: 'minor' },
  { chapter_id: 202, quote: '送修人那栏空着', issue: '与上一章三年前那页送修人姓名被潮气泡开半边相矛盾', impact: '前后章事实对不上', severity: 'minor' },
]

test('SH-01 线索进提示词：无线索时提示词与 v2 逐字一致；有线索追加区块且不改 content_hash/字段集合', () => {
  const plain = bookAudit.prepareBookAudit({ chapters: SHADOW_CHAPTERS })
  const plainAgain = bookAudit.prepareBookAudit({ chapters: SHADOW_CHAPTERS, clues: [] })
  eq(plain.prompt, plainAgain.prompt, '无线索与空线索提示词一致')
  ok(!plain.prompt.includes('逐章复审遗留线索'), '无线索时不出现线索区块')
  const withClues = bookAudit.prepareBookAudit({ chapters: SHADOW_CHAPTERS, clues: SHADOW_CLUES })
  ok(withClues.prompt.includes(bookAudit.BOOK_AUDIT_CLUES_VERSION), '提示词标注线索区块版本')
  ok(withClues.prompt.includes('柜台后面那座老座钟敲了六下。五点四十一分。'), '线索引文进入提示词')
  ok(withClues.prompt.includes('送修人那栏空着'), '第二条线索进入提示词')
  eq(withClues.content_hash, plain.content_hash, '线索不改 content_hash（仍绑定章节正文）')
  deq(Object.keys(withClues).sort(), Object.keys(plain).sort(), '准备结果字段集合不变')
  ok(withClues.prompt_chars > plain.prompt_chars, '有线索时提示词更长')
})

test('SH-02 collectBookAuditClues：只收逐字存在、语义为事实矛盾且仍留在正文里的意见；风格换算/已修复引文不收', () => {
  const reviews = [
    { chapter_id: 201, findings: [
      { quote: '柜台后面那座老座钟敲了六下。五点四十一分。', issue: '时间前后矛盾', impact: '时间错乱', severity: 'minor', verified: true },
      { quote: '林迟把木牌翻过去一半。', issue: '这句与上一章自相矛盾，但其实是同一事实的两次表述/换算', impact: '赘述', severity: 'minor', verified: true },
      { quote: '并不存在于正文里的一句话', issue: '前后矛盾', impact: '对不上', severity: 'minor', verified: true },
    ] },
    { chapter_id: 202, findings: [
      { quote: '送修人那栏空着', issue: '与上一章相矛盾', impact: '前后对不上', severity: 'minor', verified: true },
    ] },
  ]
  const clues = bookAudit.collectBookAuditClues({ chapters: SHADOW_CHAPTERS, reviews })
  eq(clues.length, 2, '只保留 2 条事实矛盾线索')
  eq(clues[0].chapter_id, 201, '第一条属第 1 章')
  eq(clues[1].chapter_id, 202, '第二条属第 2 章')
  ok(clues.every((c) => c.source === 'chapter_review'), '线索标注来源')
  // 引文已不在最终正文（被修复/改写）→ 不再算遗留
  const replaced = SHADOW_CHAPTERS.map((c) => c.chapter_id === 202 ? { ...c, text: '这一页填得很满。送修人一栏写着名字。' } : c)
  const after = bookAudit.collectBookAuditClues({ chapters: replaced, reviews })
  eq(after.length, 1, '被改掉的矛盾引文不再作为遗留线索')
})

test('SH-03 影子兜底：模型 pass/0 但仍有遗留矛盾 → verdict=issues + 阻断 finding，不写成 0 发现', () => {
  const parsed = bookAudit.parseBookAuditResponse('{"verdict":"pass","summary":"未发现可举证的跨章冲突","findings":[]}', { chapters: SHADOW_CHAPTERS })
  eq(parsed.verdict, 'pass', '解析阶段仍为 pass')
  const out = bookAudit.applyBookAuditShadowCheck({ parsed, clues: SHADOW_CLUES, chapters: SHADOW_CHAPTERS })
  eq(out.shadow_check.triggered, true, '影子核对触发')
  eq(out.shadow_check.reason, 'MODEL_PASS_BUT_UNRESOLVED_CHAPTER_CONFLICTS', '触发原因')
  eq(out.parsed.verdict, 'issues', '兜底后 verdict=issues')
  eq(out.parsed.findings.length, 2, '两条遗留矛盾各报一条')
  eq(out.parsed.counts.major, 2, '都按 major 报告')
  eq(out.parsed.counts.blocking, 2, '都按 author_decide+major 形成阻断项')
  eq(out.parsed.findings[0].source, 'chapter_review_shadow', 'finding 标注确定性来源')
  eq(out.parsed.findings[0].evidence[0].quote, SHADOW_CLUES[0].quote, 'finding 引文逐字来自线索')
  ok(out.parsed.findings[0].blocking === true && bookAudit.isBlockingFinding(out.parsed.findings[0]) === true, '阻断公式成立')
  eq(out.parsed.audit_hash, auditHashInd({ verdict: out.parsed.verdict, summary: out.parsed.summary, findings: out.parsed.findings }), 'audit_hash 按兜底后的结果重算')
  ok(!/^verify|^sha256-[0-9a-f]{64}$/.test(out.parsed.audit_hash) && /^[0-9a-f]{64}$/.test(out.parsed.audit_hash), 'audit_hash 为 64 位 hex')
  eq(out.parsed.model_verdict, 'pass', '保留模型原始 verdict 便于诊断')
})

test('SH-04 影子兜底不覆盖模型已报的发现；无线索/线索全失效时原样返回', () => {
  const chapters = SHADOW_CHAPTERS
  const reported = { verdict: 'issues', findings: [{ id: 'BA-1' }], counts: { total: 1 } }
  const kept = bookAudit.applyBookAuditShadowCheck({ parsed: reported, clues: SHADOW_CLUES, chapters })
  eq(kept.shadow_check.triggered, false, '模型已报发现不触发兜底')
  ok(kept.parsed === reported, '原样返回 parsed')
  const none = bookAudit.applyBookAuditShadowCheck({ parsed: { verdict: 'pass', findings: [] }, clues: [], chapters })
  eq(none.shadow_check, null, '无线索不触发兜底')
  const invalid = bookAudit.applyBookAuditShadowCheck({
    parsed: { verdict: 'pass', findings: [], summary: '', counts: {} },
    clues: [{ chapter_id: 999, quote: '不存在章节', issue: '前后矛盾' }, { chapter_id: 201, quote: '正文里没有', issue: '前后矛盾' }],
    chapters,
  })
  eq(invalid.shadow_check, null, '线索章节/引文无效时不算遗留矛盾')
  eq(invalid.parsed.verdict, 'pass', '不伪造问题')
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
console.log(`\n整书审读纯模块离线验收：passed=${passed} failed=${failed} assertions=${assertions}（共 ${cases.length} 条用例，零计费）`)
if (failures.length) {
  console.log(`未通过：${failures.map((item) => item.name).join('、')}`)
}
process.exit(failed === 0 ? 0 : 1)
