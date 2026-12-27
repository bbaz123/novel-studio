#!/usr/bin/env node
/**
 * T1 章题完整性（F016）专项 + P0-3 导出门禁断言。
 *
 * 覆盖：
 *   1) chapterDisplayTitle：普通题名 → `第 N 章 题名`；空题名 → `第 N 章`；
 *      已有章回标记（`第 1 章`/`第一章`/`序章`/`楔子`…）原样使用、不重编号；
 *   2) prepareChapter：只去掉正文开头一行重复章题（允许 BOM/空白、`#`/`##` 与无标记），
 *      去标记后须等于 title 或 heading；正文中间题名、开头无关标题、其余正文逐字保留；
 *   3) F016 同形样本（10 章题名 `第 1 章`…`第 10 章`，正文开头带同题 Markdown 标题）：
 *      MD / TXT / DOCX / EPUB / PDF(HTML) 每章恰好一处章题，不出现 `第 N 章 第 N 章`；
 *   4) exportAllFormats 与 core.buildMarkdown 走同一路径；PDF 用 buildPrintHtml 断言 HTML，
 *      不依赖本机 Edge（exportAllFormats 的 PDF 分支用 NOVELSTUDIO_DISABLE_PDF=1 走 UNSUPPORTED）；
 *   5) G1–G11（P0-3）：红线口径统一为「仅 legacy≥3 阻断、sourced 仅提示」、逐章扫描汇总
 *      （复现《时光秘境》逐章 4+5 / 整书 16 的 em-dash 放大）、force/override/skip_redline 等
 *      未授权字段无效、409 写 export_blocked 事件/决策（无密钥/正文）、显式 override
 *      （二次确认 + 2–500 字理由）写 EXPORT_REDLINE_OVERRIDDEN 与 manifest redline_override，
 *      且绝不跳过 hash/密钥/连续性门禁。
 *
 * 零 npm 依赖、零计费、不写活跃库/真实作品/证据目录；闸门服务层用例只用内存 SQLite + 假 deps。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as core from '../ai/one-click-book/core.mjs'
import * as exportIndex from '../ai/one-click-book/export/index.mjs'
import { chapterDisplayTitle, prepareChapter } from '../ai/one-click-book/export/chapter-headings.mjs'
import { buildDocx } from '../ai/one-click-book/export/docx.mjs'
import { buildEpub } from '../ai/one-click-book/export/epub.mjs'
import { buildPrintHtml } from '../ai/one-click-book/export/pdf.mjs'
import { buildTxtBook, exportAllFormats } from '../ai/one-click-book/export/index.mjs'
import { readZip } from '../zip-reader.mjs'
import { runAiFlavorFormat } from '../ai/editing/ai-flavor-formats.mjs'
import { AutopilotStore } from '../ai/one-click-book/autopilot/store.mjs'
import { ensureAutopilotSchema } from '../ai/one-click-book/autopilot/schema.mjs'
import { createAutopilotService } from '../ai/one-click-book/autopilot/service.mjs'
import { buildConsent, normalizeWizardData } from '../ai/one-click-book/autopilot/wizard.mjs'
import {
  summarizeRedlineHits, evaluateExportRedlineGate, parseRedlineOverride,
  buildExportBlockedSummary, buildExportRedlineGates,
} from '../ai/one-click-book/autopilot/gate-policy.mjs'

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`ok ${name}\n`)
  } catch (error) {
    failed += 1
    failures.push({ name, error: String(error?.message || error) })
    process.stderr.write(`FAIL ${name}\n  ${String(error?.message || error)}\n`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`ok ${name}\n`)
  } catch (error) {
    failed += 1
    failures.push({ name, error: String(error?.message || error) })
    process.stderr.write(`FAIL ${name}\n  ${String(error?.message || error)}\n`)
  }
}

const count = (haystack, needle) => (needle ? haystack.split(needle).length - 1 : 0)

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// ── F016 同形样本：10 章题名 `第 1 章`…`第 10 章`，正文开头带同题 Markdown 标题 ──────────
const SAMPLE_TITLE = '时光秘境'
const SAMPLE_TITLES = Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 章`)
const SAMPLE_PARAGRAPHS = SAMPLE_TITLES.map((_, i) => [
  `正文第${i + 1}章第一段。`,
  `正文第${i + 1}章第二段，包含标点与“引号”。`,
])
const sampleChapters = SAMPLE_TITLES.map((title, i) => {
  const n = i + 1
  // 两种真实形态都覆盖：composeChapter 产出的 `# 题名`，以及手工稿里的 `## 题名`。
  const marker = n % 2 === 1 ? '#' : '##'
  return { id: String(n).padStart(3, '0'), title, text: `${marker} ${title}\n\n${SAMPLE_PARAGRAPHS[i].join('\n')}\n` }
})

// ── chapterDisplayTitle ─────────────────────────────────────────────────────
check('chapterDisplayTitle 普通题名 → 第 N 章 题名', () => {
  assert.equal(chapterDisplayTitle({ index: 3, title: '来处' }), '第 3 章 来处')
  assert.equal(chapterDisplayTitle({ index: 10, title: ' 雨夜 ' }), '第 10 章 雨夜')
})

check('chapterDisplayTitle 空题名 → 第 N 章', () => {
  assert.equal(chapterDisplayTitle({ index: 4, title: '' }), '第 4 章')
  assert.equal(chapterDisplayTitle({ index: 4, title: '   ' }), '第 4 章')
  assert.equal(chapterDisplayTitle({ index: 4 }), '第 4 章')
})

check('chapterDisplayTitle 已有章回标记原样使用、不重编号', () => {
  for (const title of ['第 1 章', '第 10 章', '第1章', '第一章', '第一章 来处', '第十二回 夜行', '序章', '楔子', '尾声', '第 2 卷']) {
    assert.equal(chapterDisplayTitle({ index: 7, title }), title, `${title} 不应被重编号`)
  }
})

check('chapterDisplayTitle 不把普通题名误判为章回标记', () => {
  assert.equal(chapterDisplayTitle({ index: 1, title: '第一次交表' }), '第 1 章 第一次交表')
  assert.equal(chapterDisplayTitle({ index: 2, title: '第三人称' }), '第 2 章 第三人称')
  // “第X回/节/…”后面紧跟常见复合词时是普通名词/量词，不是章回标记：
  assert.equal(chapterDisplayTitle({ index: 3, title: '第三节课' }), '第 3 章 第三节课')
  assert.equal(chapterDisplayTitle({ index: 4, title: '第一回合' }), '第 4 章 第一回合')
  assert.equal(chapterDisplayTitle({ index: 5, title: '第一幕落下' }), '第 5 章 第一幕落下')
  // 真正的章回标记仍原样（含无空格的回目式写法）：
  assert.equal(chapterDisplayTitle({ index: 6, title: '第1回大战' }), '第1回大战')
  assert.equal(chapterDisplayTitle({ index: 6, title: '第12回 大战' }), '第12回 大战')
})

// ── prepareChapter ──────────────────────────────────────────────────────────
check('prepareChapter 去掉开头同题 # 行，正文逐字保留', () => {
  const { heading, body } = prepareChapter({ title: '第 1 章', text: '# 第 1 章\n\n第一段。\n第二段。\n' }, 1)
  assert.equal(heading, '第 1 章')
  assert.equal(body, '第一段。\n第二段。\n')
})

check('prepareChapter 允许 BOM/空白/#/##/无标记 开头的同题行', () => {
  const cases = [
    ['\uFEFF# 第 1 章\n\n正文。', '正文。'],
    ['  \n\n## 第 1 章\n\n正文。', '正文。'],
    ['\uFEFF  \n### 第 1 章\n正文。', '正文。'],
    ['第 1 章\n\n正文。', '正文。'],
    ['#第 1 章\n正文。', '正文。'],
    ['　# 第 1 章　\n正文。', '正文。'],
    ['# 第 1 章 ##\n正文。', '正文。'],
  ]
  for (const [text, expected] of cases) {
    const { heading, body } = prepareChapter({ title: '第 1 章', text }, 1)
    assert.equal(heading, '第 1 章')
    assert.equal(body, expected, JSON.stringify(text))
  }
})

check('prepareChapter 正文开头重复两行章题只去一行', () => {
  const { body } = prepareChapter({ title: '第 1 章', text: '# 第 1 章\n# 第 1 章\n正文。\n' }, 1)
  assert.equal(body, '# 第 1 章\n正文。\n')
})

check('prepareChapter 保留开头无关标题', () => {
  const { body } = prepareChapter({ title: '第 1 章', text: '# 无关标题\n\n正文。\n' }, 1)
  assert.equal(body, '# 无关标题\n\n正文。\n')
})

check('prepareChapter 保留正文中间/后面的题名', () => {
  const text = '# 第 1 章\n\n第一段。\n第 1 章\n# 第 1 章\n最后一段。\n'
  const { body } = prepareChapter({ title: '第 1 章', text }, 1)
  assert.equal(body, '第一段。\n第 1 章\n# 第 1 章\n最后一段。\n')
})

check('prepareChapter 其余正文逐字保留：末尾空白与换行不裁剪', () => {
  const withTitle = prepareChapter({ title: '来处', text: '# 来处\n\n正文   \n结尾  ' }, 1)
  assert.equal(withTitle.body, '正文   \n结尾  ')
  const noTitle = prepareChapter({ title: '来处', text: '正文\n结尾   \n' }, 1)
  assert.equal(noTitle.body, '正文\n结尾   \n')
})

check('prepareChapter title 或 heading 任一相等都去重（普通题名）', () => {
  const byTitle = prepareChapter({ title: '来处', text: '# 来处\n\n正文。' }, 3)
  assert.equal(byTitle.heading, '第 3 章 来处')
  assert.equal(byTitle.body, '正文。')
  const byHeading = prepareChapter({ title: '来处', text: '## 第 3 章 来处\n\n正文。' }, 3)
  assert.equal(byHeading.heading, '第 3 章 来处')
  assert.equal(byHeading.body, '正文。')
})

check('prepareChapter 自带“第一章”不重编号，仍去重开头同题', () => {
  const { heading, body } = prepareChapter({ title: '第一章的来处', text: '# 第一章的来处\n\n正文。' }, 5)
  assert.equal(heading, '第一章的来处')
  assert.equal(body, '正文。')
})

check('prepareChapter 空正文/空题名', () => {
  const empty = prepareChapter({ title: '', text: '' }, 2)
  assert.equal(empty.heading, '第 2 章')
  assert.equal(empty.body, '')
  const headingOnly = prepareChapter({ title: '第 2 章', text: '# 第 2 章\n' }, 2)
  assert.equal(headingOnly.heading, '第 2 章')
  assert.equal(headingOnly.body, '')
})

// ── F016 同形样本：五种格式各恰好一处章题 ────────────────────────────────────
const md = core.buildMarkdown({ title: SAMPLE_TITLE, chapters: sampleChapters })
check('F016 MD：每章正文一个 ## 章题、目录同题，恰好一次', () => {
  const lines = md.split('\n')
  assert.equal(lines[0], `# ${SAMPLE_TITLE}`)
  assert.equal(lines[2], '## 目录')
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    const n = i + 1
    assert.equal(lines.filter((line) => line === `## ${title}`).length, 1, `第 ${n} 章正文应恰好一个 ## 章题`)
    assert.equal(lines.filter((line) => line === `${n}. ${title}`).length, 1, `第 ${n} 章目录同题`)
    assert.equal(count(md, title), 2, `第 ${n} 章题名只应出现在目录与章题各一次`)
    assert.ok(!md.includes(`${title} ${title}`), `第 ${n} 章不得叠成 ${title} ${title}`)
    assert.ok(!lines.includes(title), `第 ${n} 章不应残留无标记的重复章题行`)
    assert.ok(!lines.includes(`# ${title}`), `第 ${n} 章不应残留正文开头 # 标题`)
    assert.ok(md.includes(`## ${title}\n\n${SAMPLE_PARAGRAPHS[i].join('\n')}`), `第 ${n} 章章题后应紧跟正文`)
    assert.equal(count(md, SAMPLE_PARAGRAPHS[i].join('\n')), 1, `第 ${n} 章正文逐字保留一次`)
  }
})

const txt = buildTxtBook({ title: SAMPLE_TITLE, chapters: sampleChapters })
check('F016 TXT：章题独占一行、不叠加，正文逐字保留', () => {
  const lines = txt.split('\n')
  assert.equal(lines[0], SAMPLE_TITLE)
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    const n = i + 1
    assert.equal(lines.filter((line) => line === title).length, 1, `第 ${n} 章题独占一行恰好一次`)
    assert.equal(count(txt, title), 1, `第 ${n} 章题全文只出现一次`)
    assert.ok(!txt.includes(`${title} ${title}`), `第 ${n} 章不得叠成 ${title} ${title}`)
    assert.ok(txt.includes(`${title}\n\n${SAMPLE_PARAGRAPHS[i].join('\n')}`), `第 ${n} 章章题后空一行接正文`)
    assert.ok(!lines.includes(`第 ${n} 章 ${title}`), `第 ${n} 章不得出现“第 N 章 题名”叠加`)
    assert.equal(count(txt, SAMPLE_PARAGRAPHS[i].join('\n')), 1, `第 ${n} 章正文逐字保留一次`)
  }
})

check('TXT 书名与第一章之间只留一个空行（F016 残留：旧写法多 3 个空行）', () => {
  const one = buildTxtBook({ title: '样书', chapters: [{ title: '第 1 章', text: '正文第一段。\n' }] })
  assert.equal(one, '样书\n\n第 1 章\n\n正文第一段。\n')
  assert.ok(!one.includes('样书\n\n\n\n'), '不得出现书名后三个空行')
  assert.ok(txt.startsWith(`${SAMPLE_TITLE}\n\n${SAMPLE_TITLES[0]}\n\n`), '多章时同样只有一个空行')
})

const docxBuffer = buildDocx({ title: SAMPLE_TITLE, chapters: sampleChapters })
check('F016 DOCX：ZIP 魔数保留 + 每章一个标题段、题名恰一次', () => {
  assert.equal(docxBuffer.subarray(0, 2).toString('latin1'), 'PK')
  const xml = readZip(docxBuffer).get('word/document.xml').toString('utf8')
  assert.ok(xml.includes(`<w:t xml:space="preserve">${escapeXml(SAMPLE_TITLE)}</w:t>`), '书名段保留')
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    const n = i + 1
    const paragraph = `<w:p><w:r><w:rPr><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/><w:rFonts w:eastAsia="SimSun"/></w:rPr><w:t xml:space="preserve">${escapeXml(title)}</w:t></w:r></w:p>`
    assert.equal(count(xml, paragraph), 1, `第 ${n} 章应恰好一个标题段`)
    assert.equal(count(xml, escapeXml(title)), 1, `第 ${n} 章题在 DOCX 中恰出现一次`)
    assert.ok(!xml.includes(`${escapeXml(title)} ${escapeXml(title)}`), `第 ${n} 章不得叠成 ${title} ${title}`)
    for (const line of SAMPLE_PARAGRAPHS[i]) {
      assert.equal(count(xml, `<w:t xml:space="preserve">${escapeXml(line)}</w:t>`), 1, `第 ${n} 章正文段逐字保留`)
    }
    assert.ok(!xml.includes(escapeXml(`# ${title}`)), `第 ${n} 章不应残留 # 标题文本`)
    assert.ok(!xml.includes(escapeXml(`## ${title}`)), `第 ${n} 章不应残留 ## 标题文本`)
  }
})

const epubBuffer = buildEpub({ title: SAMPLE_TITLE, chapters: sampleChapters })
check('F016 EPUB：ZIP 魔数保留 + 每章一个 h1、目录同题', () => {
  assert.equal(epubBuffer.subarray(0, 2).toString('latin1'), 'PK')
  const entries = readZip(epubBuffer)
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    const n = i + 1
    const id = `chapter-${String(n).padStart(3, '0')}`
    const xhtml = entries.get(`OEBPS/${id}.xhtml`).toString('utf8')
    assert.equal(count(xhtml, '<h1>'), 1, `第 ${n} 章应恰好一个 h1`)
    assert.equal(count(xhtml, `<h1>${escapeXml(title)}</h1>`), 1, `第 ${n} 章 h1 为章题`)
    assert.ok(!xhtml.includes(`${escapeXml(title)} ${escapeXml(title)}`), `第 ${n} 章不得叠成 ${title} ${title}`)
    for (const line of SAMPLE_PARAGRAPHS[i]) {
      assert.equal(count(xhtml, `<p>${escapeXml(line)}</p>`), 1, `第 ${n} 章正文段逐字保留`)
    }
    assert.ok(!xhtml.includes(escapeXml(`# ${title}`)), `第 ${n} 章不应残留 # 标题文本`)
    assert.ok(!xhtml.includes(escapeXml(`## ${title}`)), `第 ${n} 章不应残留 ## 标题文本`)
  }
  const ncx = entries.get('OEBPS/toc.ncx').toString('utf8')
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    assert.equal(count(ncx, `<text>${escapeXml(title)}</text>`), 1, `EPUB 目录第 ${i + 1} 章同题`)
  }
})

const printHtml = buildPrintHtml({ title: SAMPLE_TITLE, chapters: sampleChapters })
check('F016 PDF（buildPrintHtml）：每章一个 h2 章题，不依赖 Edge', () => {
  assert.ok(printHtml.includes(`<h1>${escapeXml(SAMPLE_TITLE)}</h1>`), '书名 h1 保留')
  const sections = printHtml.split('<section>').slice(1)
  assert.equal(sections.length, SAMPLE_TITLES.length, '每章一个 section')
  for (const [i, title] of SAMPLE_TITLES.entries()) {
    const n = i + 1
    const section = sections[i]
    assert.equal(count(section, '<h2>'), 1, `第 ${n} 章 section 应恰好一个 h2`)
    assert.ok(section.startsWith(`<h2>${escapeXml(title)}</h2>`), `第 ${n} 章 h2 为章题`)
    assert.equal(count(section, escapeXml(title)), 1, `第 ${n} 章题在该章 section 中恰出现一次`)
    assert.ok(!section.includes(`${escapeXml(title)} ${escapeXml(title)}`), `第 ${n} 章不得叠成 ${title} ${title}`)
    for (const line of SAMPLE_PARAGRAPHS[i]) {
      assert.equal(count(section, `<p>${escapeXml(line)}</p>`), 1, `第 ${n} 章正文段逐字保留`)
    }
    assert.ok(!section.includes(escapeXml(`# ${title}`)), `第 ${n} 章不应残留 # 标题文本`)
    assert.ok(!section.includes(escapeXml(`## ${title}`)), `第 ${n} 章不应残留 ## 标题文本`)
  }
})

// ── 混合题名：普通题名 / 自带“第一章” / 空题名，五格式同题 ─────────────────────
check('普通题名 / 自带“第一章” / 空题名：五种格式 headings 一致且各只出现一次', () => {
  const mixed = [
    { id: '001', title: '来处', text: '# 来处\n\n第一段。\n第二段。\n' },
    { id: '002', title: '第一章', text: '# 第一章\n\n自成一章。\n' },
    { id: '003', title: '', text: '# 第 3 章\n\n空题名。\n' },
  ]
  const headings = ['第 1 章 来处', '第一章', '第 3 章']
  const mixedMd = core.buildMarkdown({ title: '样书', chapters: mixed })
  const mixedTxt = buildTxtBook({ title: '样书', chapters: mixed })
  const mixedDocx = readZip(buildDocx({ title: '样书', chapters: mixed })).get('word/document.xml').toString('utf8')
  const mixedEpub = readZip(buildEpub({ title: '样书', chapters: mixed }))
  const mixedHtml = buildPrintHtml({ title: '样书', chapters: mixed })
  for (const [i, heading] of headings.entries()) {
    const n = i + 1
    assert.ok(mixedMd.includes(`${n}. ${heading}`), `MD 目录 ${heading}`)
    assert.equal(mixedMd.split('\n').filter((line) => line === `## ${heading}`).length, 1, `MD ## ${heading}`)
    assert.equal(mixedTxt.split('\n').filter((line) => line === heading).length, 1, `TXT ${heading}`)
    assert.equal(count(mixedDocx, escapeXml(heading)), 1, `DOCX ${heading}`)
    const xhtml = mixedEpub.get(`OEBPS/chapter-${String(n).padStart(3, '0')}.xhtml`).toString('utf8')
    assert.equal(count(xhtml, `<h1>${escapeXml(heading)}</h1>`), 1, `EPUB ${heading}`)
    assert.equal(count(mixedHtml, `<h2>${escapeXml(heading)}</h2>`), 1, `HTML ${heading}`)
  }
  assert.ok(!mixedMd.includes('第 2 章 第一章'), '自带“第一章”不得重编号')
  assert.ok(!mixedTxt.includes('第 2 章 第一章'), 'TXT 自带“第一章”不得重编号')
  assert.ok(!mixedMd.includes('第 1 章 第 1 章'), 'MD 不得叠成 第 1 章 第 1 章')
  assert.ok(!mixedTxt.includes('第 1 章 第 1 章'), 'TXT 不得叠成 第 1 章 第 1 章')
  assert.ok(mixedTxt.includes('第 1 章 来处\n\n第一段。\n第二段。'), 'TXT 普通题名后接正文')
  assert.ok(mixedTxt.includes('第 3 章\n\n空题名。'), 'TXT 空题名回退 第 3 章')
  assert.ok(mixedMd.includes('第一段。\n第二段。'), 'MD 正文逐字保留')
  assert.ok(!mixedTxt.includes('# 来处'), 'TXT 不应残留 # 标题文本')
})

check('开头无关标题、正文中间题名在五种格式中都保留（不再删所有 # 行）', () => {
  const chapters = [{
    id: '001',
    title: '第 1 章',
    text: '# 无关标题\n\n第一段。\n第 1 章\n# 中间的小标题\n最后一段。\n',
  }]
  const keepMd = core.buildMarkdown({ title: '样书', chapters })
  const keepTxt = buildTxtBook({ title: '样书', chapters })
  const keepDocx = readZip(buildDocx({ title: '样书', chapters })).get('word/document.xml').toString('utf8')
  const keepEpub = readZip(buildEpub({ title: '样书', chapters })).get('OEBPS/chapter-001.xhtml').toString('utf8')
  const keepHtml = buildPrintHtml({ title: '样书', chapters })
  const bodyText = '# 无关标题\n\n第一段。\n第 1 章\n# 中间的小标题\n最后一段。'
  assert.ok(keepMd.includes(`## 第 1 章\n\n${bodyText}`), 'MD 开头无关标题与中间题名逐字保留')
  assert.ok(keepTxt.includes(`第 1 章\n\n${bodyText}`), 'TXT 开头无关标题与中间题名逐字保留')
  for (const [label, output] of [['DOCX', keepDocx], ['EPUB', keepEpub], ['HTML', keepHtml]]) {
    for (const line of ['# 无关标题', '第一段。', '第 1 章', '# 中间的小标题', '最后一段。']) {
      assert.ok(output.includes(escapeXml(line)), `${label} 应保留正文行 ${line}`)
    }
  }
  assert.equal(count(keepDocx, `<w:t xml:space="preserve">${escapeXml('第 1 章')}</w:t>`), 2, 'DOCX：标题段 + 正文中间题名各一次')
  assert.equal(count(keepEpub, '<h1>'), 1, 'EPUB 仍只有一个 h1 章题')
  assert.equal(count(keepEpub, `<p>${escapeXml('# 无关标题')}</p>`), 1, 'EPUB 开头无关标题作为正文段落保留')
  assert.equal(count(keepEpub, `<p>${escapeXml('# 中间的小标题')}</p>`), 1, 'EPUB 中间小标题作为正文段落保留')
  assert.equal(count(keepHtml, '<h2>'), 1, 'PDF HTML 仍只有一个 h2 章题')
  assert.equal(count(keepHtml, `<p>${escapeXml('# 中间的小标题')}</p>`), 1, 'PDF HTML 中间小标题作为正文段落保留')
})

check('正文本来没有章题行时：MD 仍补一个 ## 章题，TXT 不叠加', () => {
  const chapters = [{ title: '第 1 章', text: '辰舟是被一通电话叫醒的。\n第二段。\n' }]
  const realMd = core.buildMarkdown({ title: '时光秘境', chapters })
  assert.equal(realMd.split('\n').filter((line) => line === '## 第 1 章').length, 1, 'MD 独立章题')
  assert.ok(realMd.includes('## 第 1 章\n\n辰舟是被一通电话叫醒的。\n第二段。'), 'MD 章题后接正文')
  const realTxt = buildTxtBook({ title: '时光秘境', chapters })
  assert.equal(realTxt.split('\n').filter((line) => line === '第 1 章').length, 1, 'TXT 章题独占一行')
  assert.ok(realTxt.includes('第 1 章\n\n辰舟是被一通电话叫醒的。\n第二段。'), 'TXT 章题后接正文')
  assert.ok(!realMd.includes('第 1 章 第 1 章'), 'MD 不叠加')
  assert.ok(!realTxt.includes('第 1 章 第 1 章'), 'TXT 不叠加')
})

// ── 导出入口：同一路径与导出面 ──────────────────────────────────────────────
check('export/index.mjs 重导出同一套章题规则', () => {
  assert.equal(exportIndex.chapterDisplayTitle, chapterDisplayTitle)
  assert.equal(exportIndex.prepareChapter, prepareChapter)
})

check('exportAllFormats 与 core.buildMarkdown 同路径（docx/epub 落盘同题，PDF 不依赖 Edge）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-headings-'))
  const prevDisablePdf = process.env.NOVELSTUDIO_DISABLE_PDF
  process.env.NOVELSTUDIO_DISABLE_PDF = '1'
  try {
    const result = exportAllFormats({ bookDir: dir, title: SAMPLE_TITLE, chapters: sampleChapters })
    const byKind = Object.fromEntries(result.formats.map((item) => [item.kind, item]))
    assert.ok(byKind.docx && byKind.epub, 'docx/epub 必出')
    assert.ok(result.unsupported.some((item) => item.kind === 'pdf'), '禁用 PDF 时如实登记 unsupported')
    assert.ok(!fs.existsSync(path.join(dir, 'export/book.pdf')), '不支持的格式不得留下空文件')
    const docxXml = readZip(fs.readFileSync(path.join(dir, byKind.docx.path))).get('word/document.xml').toString('utf8')
    const epubEntries = readZip(fs.readFileSync(path.join(dir, byKind.epub.path)))
    for (const [i, title] of SAMPLE_TITLES.entries()) {
      const n = i + 1
      assert.equal(count(docxXml, escapeXml(title)), 1, `导出包 DOCX ${title}`)
      const xhtml = epubEntries.get(`OEBPS/chapter-${String(n).padStart(3, '0')}.xhtml`).toString('utf8')
      assert.equal(count(xhtml, `<h1>${escapeXml(title)}</h1>`), 1, `导出包 EPUB ${title}`)
      assert.ok(!docxXml.includes(escapeXml(`${title} ${title}`)), `导出包 DOCX 不得叠成 ${title} ${title}`)
      assert.ok(!xhtml.includes(escapeXml(`${title} ${title}`)), `导出包 EPUB 不得叠成 ${title} ${title}`)
    }
    assert.ok(byKind.docx.sha256 && byKind.epub.sha256, '仍记录 sha256')
  } finally {
    if (prevDisablePdf === undefined) delete process.env.NOVELSTUDIO_DISABLE_PDF
    else process.env.NOVELSTUDIO_DISABLE_PDF = prevDisablePdf
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ── P0-3 导出门禁：红线口径统一 + 逐章汇总 + 显式可审计 override（零计费）──────────────
check('G1 summarizeRedlineHits 拆分 legacy/sourced 并限量摘要', () => {
  const summary = summarizeRedlineHits([
    { kind: 'format', pattern: 'format:em-dash-overuse', count: 15, sourced: true, sample: '——' },
    { kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '正文样本' },
  ])
  assert.equal(summary.total, 16)
  assert.equal(summary.legacyTotal, 1)
  assert.equal(summary.sourcedTotal, 15)
  assert.deepEqual(summary.hits, [
    { pattern: 'format:em-dash-overuse', kind: 'format', count: 15, sourced: true },
    { pattern: '嘴角', kind: 'word', count: 1, sourced: false },
  ])
  assert.equal(summary.hitsTotal, 2)
  assert.equal(summary.hitsTruncated, false)
  assert.deepEqual(Object.keys(summary.hits[0]).sort(), ['count', 'kind', 'pattern', 'sourced'], 'hits 摘要字段白名单（不带 sample/note）')

  // 同一规则跨章命中合并计数；同 pattern 但 sourced 标记不同不混在一起。
  const merged = summarizeRedlineHits([
    { kind: 'word', pattern: '嘴角', count: 1, sourced: false },
    { kind: 'word', pattern: '嘴角', count: 2, sourced: false },
    { kind: 'word', pattern: '嘴角', count: 4, sourced: true },
  ])
  assert.equal(merged.total, 7)
  assert.equal(merged.legacyTotal, 3)
  assert.equal(merged.sourcedTotal, 4)
  assert.deepEqual(merged.hits.map((h) => [h.count, h.sourced]), [[4, true], [3, false]])

  // 限量：12 条规则只保留前 limit 条，但 total/legacyTotal 仍按全量计。
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'word', pattern: `规则${i + 1}`, count: i + 1, sourced: i % 2 === 0 }))
  const capped = summarizeRedlineHits(many, { limit: 5 })
  assert.equal(capped.hits.length, 5)
  assert.equal(capped.hitsTotal, 12)
  assert.equal(capped.hitsTruncated, true)
  assert.equal(capped.total, 78)
  assert.equal(capped.hits[0].pattern, '规则12', '按命中数降序取前 5')
})

check('G2 导出判定与提交门一致：仅 legacy≥3 阻断；sourced 15 与 legacy 2 均不拦', () => {
  const gateOf = (hits) => evaluateExportRedlineGate(summarizeRedlineHits(hits))
  const legacy2 = gateOf([{ kind: 'word', pattern: '嘴角', count: 2 }])
  assert.equal(legacy2.blocked, false)
  assert.equal(legacy2.code, '')
  const legacy3 = gateOf([{ kind: 'word', pattern: '嘴角', count: 3 }])
  assert.equal(legacy3.blocked, true)
  assert.equal(legacy3.code, 'EXPORT_REDLINE_BLOCKED')
  assert.equal(legacy3.detail.legacy_total, 3)
  assert.equal(legacy3.detail.threshold, 3)
  assert.equal(legacy3.detail.total, 3)
  const sourced15 = gateOf([{ kind: 'format', pattern: 'format:em-dash-overuse', count: 15, sourced: true }])
  assert.equal(sourced15.blocked, false)
  assert.equal(sourced15.sourcedTotal, 15)
  const mixed = gateOf([
    { kind: 'format', pattern: 'format:em-dash-overuse', count: 15, sourced: true },
    { kind: 'word', pattern: '嘴角', count: 2 },
  ])
  assert.equal(mixed.blocked, false, 'sourced 15 + legacy 2 不阻断')
  assert.equal(mixed.detail.total, 17)
  assert.equal(mixed.detail.legacy_total, 2)
  assert.equal(mixed.detail.sourced_total, 15)
  const blocked = gateOf([
    { kind: 'format', pattern: 'format:em-dash-overuse', count: 15, sourced: true },
    { kind: 'word', pattern: '嘴角', count: 3 },
  ])
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.detail.legacy_total, 3)
  assert.equal(blocked.detail.sourced_total, 15)
  assert.equal(blocked.detail.total, 18)
  assert.match(blocked.detail.sourced_notice || '', /仅提示/)
})

check('G3 逐章 4+5 vs 整书 16：em-dash 规则在逐章汇总下不再放大（真实 runAiFlavorFormat）', () => {
  const dashCounts = [0, 0, 4, 0, 1, 5, 2, 0, 1, 2] // 合计 15 个破折号：《时光秘境》分布
  const chapters = dashCounts.map((dashes, i) => {
    const body = `第 ${i + 1} 章的正文${dashes > 0 ? `，${'破折号——'.repeat(dashes)}` : '。'}${i === 0 ? '嘴角' : ''}`
    return { id: i + 1, title: `第 ${i + 1} 章`, text: body }
  })
  const scanFormat = (text) => {
    const found = runAiFlavorFormat('format:em-dash-overuse', text)
    return found.length ? [{ kind: 'format', pattern: 'format:em-dash-overuse', count: found.length, sourced: true }] : []
  }
  const perChapterHits = chapters.flatMap((chapter) => scanFormat(`# ${chapter.title}\n\n${chapter.text}`))
  assert.deepEqual(perChapterHits.map((h) => h.count), [4, 5], '逐章只有 4 与 5 过「全文 ≥3」阈值')
  const perChapterSummary = summarizeRedlineHits([...perChapterHits, { kind: 'word', pattern: '嘴角', count: 1, sourced: false }])
  assert.equal(perChapterSummary.sourcedTotal, 9, '逐章汇总 sourced = 4+5')
  assert.equal(perChapterSummary.legacyTotal, 1)
  assert.equal(perChapterSummary.total, 10)
  assert.equal(evaluateExportRedlineGate(perChapterSummary).blocked, false, '逐章汇总下 legacy 1 < 3，不阻断导出')

  // 旧口径：把 10 章拼成整书文本重扫 → em-dash 15（阈值为全文计数）+ legacy 1 = 16，旧 total≥3 会阻断。
  const joined = chapters.map((chapter) => `# ${chapter.title}\n\n${chapter.text}`).join('\n\n')
  const wholeHits = [...scanFormat(joined), { kind: 'word', pattern: '嘴角', count: 1, sourced: false }]
  const wholeSummary = summarizeRedlineHits(wholeHits)
  assert.equal(wholeSummary.sourcedTotal, 15, '整书拼接重扫放大成 15')
  assert.equal(wholeSummary.legacyTotal, 1)
  assert.equal(wholeSummary.total, 16, '复现《时光秘境》16 处 = 15 sourced + 1 legacy')
  assert.ok(wholeSummary.total >= 3, '旧判定 total>=3 会错误阻断这本书')
  assert.equal(evaluateExportRedlineGate(wholeSummary).blocked, false, '即便整书 16，按 legacy≥3 也不阻断')
})

check('G4 override 解析：只认 redline_override{confirmed,reason}，未授权字段不改变判定', () => {
  for (const body of [
    { confirmed: true, force: true }, { confirmed: true, override: true },
    { confirmed: true, skip_redline: true },
    { confirmed: true, override: { confirmed: true, reason: '作者决定保留' } },
    { confirmed: true, force: { confirmed: true, reason: '作者决定保留' } },
    { confirmed: true, skip_redline: { confirmed: true, reason: '作者决定保留' } },
  ]) {
    const parsed = parseRedlineOverride(body)
    assert.equal(parsed.present, false, `未授权字段不得进入 override 通道：${JSON.stringify(body)}`)
    assert.equal(parsed.valid, false)
  }
  const bad = [
    [true, 'OVERRIDE_INVALID'],
    [{ confirmed: false, reason: '作者决定保留' }, 'OVERRIDE_CONFIRM_REQUIRED'],
    [{ reason: '作者决定保留' }, 'OVERRIDE_CONFIRM_REQUIRED'],
    [{ confirmed: true }, 'OVERRIDE_REASON_REQUIRED'],
    [{ confirmed: true, reason: 42 }, 'OVERRIDE_REASON_REQUIRED'],
    [{ confirmed: true, reason: '   ' }, 'OVERRIDE_REASON_REQUIRED'],
    [{ confirmed: true, reason: ' 好 ' }, 'OVERRIDE_REASON_TOO_SHORT'],
    [{ confirmed: true, reason: '长'.repeat(501) }, 'OVERRIDE_REASON_TOO_LONG'],
  ]
  for (const [raw, code] of bad) {
    const parsed = parseRedlineOverride({ redline_override: raw })
    assert.equal(parsed.present, true, `${JSON.stringify(raw)} present`)
    assert.equal(parsed.valid, false, `${JSON.stringify(raw)} invalid`)
    assert.equal(parsed.code, code, `${JSON.stringify(raw)} code`)
  }
  const ok = parseRedlineOverride({ redline_override: { confirmed: true, reason: '  作者已知红线命中，决定保留原稿导出  ' } })
  assert.equal(ok.present, true)
  assert.equal(ok.valid, true)
  assert.equal(ok.reason, '作者已知红线命中，决定保留原稿导出', '理由 trim 后保存')
  assert.equal(ok.reasonLength, [...ok.reason].length)
  const boundary = parseRedlineOverride({ redline_override: { confirmed: true, reason: '两字' } })
  assert.equal(boundary.valid, true, '2 字边界合法')
  const max = parseRedlineOverride({ redline_override: { confirmed: true, reason: '长'.repeat(500) } })
  assert.equal(max.valid, true, '500 字边界合法')
})

check('G5 失败事件/决策摘要白名单：不含密钥/正文/命中样本', () => {
  const redline = buildExportBlockedSummary({
    code: 'EXPORT_REDLINE_BLOCKED',
    detail: {
      total: 4, legacy_total: 3, sourced_total: 1, threshold: 3, hits_total: 2,
      hits: [{ pattern: '嘴角', kind: 'word', count: 3, sourced: false, sample: '正文样本绝不能泄漏', note: 'x' }],
    },
  })
  assert.deepEqual(redline, { code: 'EXPORT_REDLINE_BLOCKED', threshold: 3, total: 4, legacy_total: 3, sourced_total: 1, hits_total: 2, hits_truncated: false })
  assert(!JSON.stringify(redline).includes('正文样本'), '不带命中样本')
  const secrets = buildExportBlockedSummary({ code: 'EXPORT_SECRET_FOUND', detail: { hits: [{ sample: 'sk-test-secret' }, { sample: 'sk-2' }] } })
  assert.deepEqual(secrets, { code: 'EXPORT_SECRET_FOUND', secrets_found: 2 })
  assert(!JSON.stringify(secrets).includes('sk-test'), '不带密钥样本')
  const audit = buildExportBlockedSummary({
    code: 'EXPORT_AUTHOR_DECISION_REQUIRED',
    detail: { counts: { total: 3, blocking: 2, unacknowledged_blockers: 1 }, findings: [{ id: 'BA-1', summary: '正文引文', evidence: [{ quote: '逐字引文' }] }] },
  })
  assert.deepEqual(audit, { code: 'EXPORT_AUTHOR_DECISION_REQUIRED', counts_total: 3, counts_blocking: 2, unacknowledged_blockers: 1, blocking_ids: ['BA-1'] })
  assert(!JSON.stringify(audit).includes('逐字引文') && !JSON.stringify(audit).includes('正文引文'), '不带发现引文/摘要')
})

// ── 服务层导出探针（临时内存库 + 假 deps；零计费、真实走 service.exportRun）──────────────
function freshGateDb() {
  const db = new DatabaseSync(':memory:')
  ensureAutopilotSchema(db)
  db.exec('CREATE TABLE IF NOT EXISTS works (id INTEGER PRIMARY KEY, title TEXT)')
  db.exec('CREATE TABLE IF NOT EXISTS volumes (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, position INTEGER)')
  db.exec('CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY, work_id INTEGER, title TEXT, content TEXT, volume_id INTEGER, target_words INTEGER)')
  return db
}

function serviceCall(service, { method = 'GET', segments = [], body = null, query = {} } = {}) {
  const payload = body === null ? '' : JSON.stringify(body)
  const handlers = {}
  const req = {
    headers: { 'content-length': String(Buffer.byteLength(payload)) },
    on(event, cb) {
      ;(handlers[event] || (handlers[event] = [])).push(cb)
      if (event === 'end') {
        setImmediate(() => {
          if (payload) for (const f of handlers.data || []) f(Buffer.from(payload))
          for (const f of handlers.end || []) f()
        })
      }
      return req
    },
    off() { return req },
    resume() {},
  }
  const res = {
    status: 0, body: '', headersSent: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); this.writableEnded = true },
  }
  return service.handle(req, res, segments, query, method).then(() => ({
    status: res.status, text: res.body, json: res.body ? JSON.parse(res.body) : null,
  }))
}

function gateFixture({ chapterDefs = null, scanner = null, scanSecrets = null, continuityCritical = false } = {}) {
  const db = freshGateDb()
  const store = new AutopilotStore(db)
  const defs = Array.isArray(chapterDefs) && chapterDefs.length
    ? chapterDefs
    : [
        { title: '第 1 章', content: '第一章正文：林川把车票压在掌心。' },
        { title: '第 2 章', content: '第二章正文：通道尽头有一张桌子。' },
      ]
  const plainText = (html) => String(html || '').replace(/<[^>]+>/g, '')
  const rawByChapter = new Map()
  const planChapters = []
  const commits = []
  db.prepare('INSERT INTO works (id, title) VALUES (?, ?)').run(1, '导出门禁探针')
  defs.forEach((def, i) => {
    const id = i + 1
    const raw = `<p>${def.content}</p>`
    rawByChapter.set(id, raw)
    db.prepare('INSERT INTO chapters (id, work_id, title, content, volume_id, target_words) VALUES (?, ?, ?, ?, ?, ?)').run(id, 1, def.title, raw, 1, 600)
    planChapters.push({ chapter_id: id, title: def.title, index: id, target_words: 600, skip: false })
    commits.push({ id, raw, digest: core.sha256(raw) })
  })
  const chapterCount = defs.length
  const consent = buildConsent({
    data: normalizeWizardData({ automation: { budget_cny: 2, api_call_limit: 60 } }),
    workId: 1, mode: 'existing', channel: 'direct', configId: 1, model: 'deepseek-flash', estimate: { chapters: chapterCount },
  })
  const created = store.createRun({
    workId: 1, mode: 'existing', channel: 'direct', configId: 1, model: 'deepseek-flash', reasoningEffort: 'high',
    status: 'EXPORT_READY', chaptersTotal: chapterCount, automationScope: 'one_run',
    budgetMicros: 2_000_000, apiCallLimit: 60, idempotencyKey: `svc-export-gate-${Math.random()}`,
    consent: consent.consent, consentHash: consent.hash,
    plan: { work_id: 1, chapters: planChapters, automation: consent.consent.flags, estimate: { status: 'known' } },
  })
  const run = created.run
  for (const item of commits) {
    store.beginStep({ runId: run.run_id, chapterId: item.id, step: 'COMMIT', inputHash: item.digest })
    store.finishStep({
      runId: run.run_id, chapterId: item.id, step: 'COMMIT', status: 'DONE', outputHash: item.digest,
      detail: { stored_sha256: item.digest, text_sha256: item.digest },
    })
    if (continuityCritical) {
      store.beginStep({ runId: run.run_id, chapterId: item.id, step: 'CONTINUITY_CHECK', inputHash: 'continuity' })
      store.finishStep({
        runId: run.run_id, chapterId: item.id, step: 'CONTINUITY_CHECK', status: 'DONE', outputHash: '',
        detail: { findings: [{ severity: 'critical', code: 'TEST_CRITICAL' }] },
      })
    }
  }
  const scanCalls = []
  const exported = []
  const deps = {
    priceTable: () => store.getPriceTable(),
    plainText,
    rawContent: (chapterId) => rawByChapter.get(Number(chapterId)) || '',
    scanSecrets: scanSecrets || (() => []),
    scanRedlines: async (args) => {
      scanCalls.push({ ...args })
      if (typeof scanner === 'function') return scanner(args)
      return { enabled: true, total: 0, hits: [] }
    },
    exportBook: async (args) => {
      exported.push(args)
      return {
        formats: [{ format: 'md', kind: 'md', path: '/tmp/fake-book.md', sha256: 'fake-sha', producer: 'fake', tool_version: 'v', format_ok: true, bytes: 1 }],
        unsupported: [], manifest_path: '/tmp/fake-manifest.json',
        deliverable_hash: 'fake-deliverable', candidate_sha256: 'fake-candidate',
      }
    },
  }
  const service = createAutopilotService({ db, withTx: (fn) => fn(), deps, store })
  return { db, store, service, run, deps, scanCalls, exported, rawByChapter, defs }
}

const postExport = (fx, body = { confirmed: true, formats: ['md'] }) =>
  serviceCall(fx.service, { method: 'POST', segments: ['runs', fx.run.run_id, 'export'], body })

function legacyMapScanner(map) {
  return ({ chapterId }) => {
    const hits = map.get(Number(chapterId)) || []
    return { enabled: true, total: hits.reduce((n, h) => n + h.count, 0), hits }
  }
}

await checkAsync('G6 exportRun 逐章扫描汇总：逐章 4+5（+legacy 1）放行；整书本会 16 也不阻断', async () => {
  const dashCounts = [0, 0, 4, 0, 1, 5, 2, 0, 1, 2]
  const defs = dashCounts.map((dashes, i) => ({
    title: `第 ${i + 1} 章`,
    content: `正文${dashes > 0 ? `，${'破折号——'.repeat(dashes)}` : '。'}${i === 0 ? '嘴角' : ''}`,
  }))
  const scanner = ({ text }) => {
    const hits = []
    const formatHits = runAiFlavorFormat('format:em-dash-overuse', text)
    if (formatHits.length) hits.push({ kind: 'format', pattern: 'format:em-dash-overuse', count: formatHits.length, sourced: true, sample: '——' })
    const legacyCount = count(text, '嘴角')
    if (legacyCount > 0) hits.push({ kind: 'word', pattern: '嘴角', count: legacyCount, sourced: false, sample: '嘴角' })
    return { enabled: true, total: hits.reduce((n, h) => n + h.count, 0), hits }
  }
  const fx = gateFixture({ chapterDefs: defs, scanner })
  const r = await postExport(fx)
  assert.equal(r.status, 200, `逐章 legacy 1 / sourced 9 应放行（实际 ${r.status} ${JSON.stringify(r.json)}）`)
  assert.equal(fx.scanCalls.length, 10, '逐章调用 scanRedlines 10 次')
  for (const call of fx.scanCalls) {
    assert(call.run && call.run.run_id === fx.run.run_id, 'scanRedlines 收到 run')
    assert(Number(call.chapterId) > 0, 'scanRedlines 收到 chapterId')
    assert(call.text.startsWith(`# ${defs[call.chapterId - 1].title}\n\n`), '逐章文本带章题前缀')
    assert.equal(count(call.text, '第 1 章'), call.chapterId === 1 ? 1 : 0, '逐章文本只含本章，不拼接其他章')
  }
  assert.equal(fx.exported.length, 1, '导出执行 1 次')
  const gates = fx.exported[0].gates
  assert.equal(gates.legacy_total, 1)
  assert.equal(gates.sourced_total, 9)
  assert.equal(gates.redline_total, 10)
  assert.equal(gates.redline_scan_mode, 'per_chapter')
  assert.equal(gates.redline_chapters_scanned, 10)
  assert.deepEqual(gates.redline_hits, [
    { pattern: 'format:em-dash-overuse', kind: 'format', count: 9, sourced: true },
    { pattern: '嘴角', kind: 'word', count: 1, sourced: false },
  ])
  // 同一批章节按旧口径拼接重扫：15 sourced + 1 legacy = 16，证明差异确实来自逐章 vs 整书。
  const joined = defs.map((d) => `# ${d.title}\n\n${d.content}`).join('\n\n')
  const wholeFormat = runAiFlavorFormat('format:em-dash-overuse', joined)
  assert.equal(wholeFormat.length, 15, '整书拼接重扫 em-dash 15 处')
  assert.equal(count(joined, '嘴角'), 1, 'legacy 嘴角 1 处')
  assert.equal(wholeFormat.length + 1, 16, '整书口径 16 处（旧 total>=3 会阻断）')
})

await checkAsync('G7 legacy 2 不拦 / legacy 3 拦；409 留痕（事件+决策、无密钥/正文）；force/override/skip_redline 无效', async () => {
  const legacy2 = gateFixture({
    scanner: legacyMapScanner(new Map([
      [1, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角' }]],
      [2, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角' }]],
    ])),
  })
  let r = await postExport(legacy2)
  assert.equal(r.status, 200, `legacy 2 不应阻断（实际 ${r.status} ${JSON.stringify(r.json)}）`)
  assert.equal(legacy2.exported.length, 1)
  assert.equal(legacy2.exported[0].gates.legacy_total, 2)
  assert.equal(legacy2.exported[0].gates.sourced_total, 0)
  assert.equal(legacy2.exported[0].gates.redline_total, 2)
  assert.deepEqual(legacy2.exported[0].gates.redline_hits, [{ pattern: '嘴角', kind: 'word', count: 2, sourced: false }])

  const makeLegacy3 = () => legacyMapScanner(new Map([
    [1, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角出现在正文' }]],
    [2, [{ kind: 'word', pattern: '嘴角', count: 2, sourced: false, sample: '嘴角出现在正文' }]],
  ]))
  const legacy3 = gateFixture({ scanner: makeLegacy3() })
  r = await postExport(legacy3, { confirmed: true, formats: ['md'], force: true, override: true, skip_redline: true })
  assert.equal(r.status, 409, `legacy 3 必须 409（实际 ${r.status}）`)
  assert.equal(r.json.code, 'EXPORT_REDLINE_BLOCKED')
  assert.equal(r.json.detail.legacy_total, 3)
  assert.equal(r.json.detail.sourced_total, 0)
  assert.equal(r.json.detail.total, 3)
  assert.equal(r.json.detail.threshold, 3)
  assert.deepEqual(r.json.detail.hits, [{ pattern: '嘴角', kind: 'word', count: 3, sourced: false }])
  assert(!r.text.includes('嘴角出现在正文'), '响应 detail 不带命中示例正文')
  assert.equal(legacy3.exported.length, 0, '被拒时不得调用 exportBook')

  // 同 fixtures 不带未授权字段：结果必须一致（409 EXPORT_REDLINE_BLOCKED）。
  const legacy3Plain = gateFixture({ scanner: makeLegacy3() })
  const rPlain = await postExport(legacy3Plain, { confirmed: true, formats: ['md'] })
  assert.equal(rPlain.status, 409)
  assert.equal(rPlain.json.code, r.json.code)

  const blockedEvents = legacy3.store.listEvents(legacy3.run.run_id).filter((e) => e.type === 'export_blocked')
  assert.equal(blockedEvents.length, 1, '409 写一条 export_blocked 事件')
  const payload = blockedEvents[0].payload
  assert.equal(payload.code, 'EXPORT_REDLINE_BLOCKED')
  assert.equal(payload.blocking_reason, 'EXPORT_REDLINE_BLOCKED')
  assert.equal(payload.legacy_total, 3)
  assert.equal(payload.sourced_total, 0)
  assert.equal(payload.total, 3)
  assert(!JSON.stringify(payload).includes('嘴角出现在正文'), '事件不带命中样本/正文')
  const decisions = legacy3.store.listDecisions(legacy3.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_BLOCKED')
  assert.equal(decisions.length, 1, '409 写一条 EXPORT_REDLINE_BLOCKED 决策')
  assert(decisions[0].evidence_refs.includes('code:EXPORT_REDLINE_BLOCKED'), '决策证据带 code')
  assert(decisions[0].evidence_refs.includes('legacy_total:3'), '决策证据带计数')
  assert(!legacy3.store.listDecisions(legacy3.run.run_id).some((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN'), '未 override 不得写覆盖决策')
  assert.equal(legacy3.store.getRun(legacy3.run.run_id).status, 'EXPORT_READY', '409 不改运行状态')
})

await checkAsync('G8 sourced 15 不阻断导出；legacy 2 + sourced 15 仍放行且 gates 分项/hits 摘要正确', async () => {
  const fx = gateFixture({
    scanner: ({ chapterId }) => {
      const hits = Number(chapterId) === 1
        ? [{ kind: 'format', pattern: 'format:em-dash-overuse', count: 7, sourced: true, sample: '——' }, { kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角' }]
        : [{ kind: 'format', pattern: 'format:em-dash-overuse', count: 8, sourced: true, sample: '——' }, { kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角' }]
      return { enabled: true, total: hits.reduce((n, h) => n + h.count, 0), hits }
    },
  })
  const r = await postExport(fx)
  assert.equal(r.status, 200, `sourced 15 + legacy 2 不得阻断（实际 ${r.status} ${JSON.stringify(r.json)}）`)
  assert.equal(fx.exported.length, 1)
  const gates = fx.exported[0].gates
  assert.equal(gates.legacy_total, 2)
  assert.equal(gates.sourced_total, 15)
  assert.equal(gates.redline_total, 17)
  assert.equal(gates.redline_chapters_scanned, 2)
  assert.deepEqual(gates.redline_hits, [
    { pattern: 'format:em-dash-overuse', kind: 'format', count: 15, sourced: true },
    { pattern: '嘴角', kind: 'word', count: 2, sourced: false },
  ])
  assert(!('redline_override' in gates), '未使用 override 时 gates 不写 redline_override')

  const manyHits = Array.from({ length: 12 }, (_, i) => ({ kind: 'word', pattern: `规则${i + 1}`, count: i + 1, sourced: i % 2 === 0 }))
  const summaryMany = summarizeRedlineHits(manyHits)
  const gatesMany = buildExportRedlineGates(summaryMany, { chapters: 2 })
  assert.equal(gatesMany.redline_hits.length, 10)
  assert.equal(gatesMany.redline_hits_total, 12)
  assert.equal(gatesMany.redline_hits_truncated, true)
})

await checkAsync('G9 显式 override：二次确认 + 2–500 字理由 → 200；写 EXPORT_REDLINE_OVERRIDDEN 与 gates.redline_override', async () => {
  const fx = gateFixture({
    scanner: legacyMapScanner(new Map([
      [1, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false, sample: '嘴角' }]],
      [2, [{ kind: 'word', pattern: '嘴角', count: 2, sourced: false, sample: '嘴角' }]],
    ])),
  })
  const reason = '  作者已知 legacy 红线 3 处，决定保留原稿并自行修订  '
  const r = await postExport(fx, { confirmed: true, formats: ['md'], redline_override: { confirmed: true, reason } })
  assert.equal(r.status, 200, `合法 override 应放行（实际 ${r.status} ${JSON.stringify(r.json)}）`)
  assert.equal(fx.exported.length, 1, '导出被执行 1 次')
  const gates = fx.exported[0].gates
  assert.equal(gates.legacy_total, 3)
  assert.equal(gates.redline_total, 3)
  const ov = gates.redline_override
  assert(ov && typeof ov === 'object', 'gates 必须带 redline_override')
  assert.equal(ov.reason, '作者已知 legacy 红线 3 处，决定保留原稿并自行修订', 'override 理由 trim')
  assert.equal(ov.confirmed, true)
  assert(ov.at && !Number.isNaN(Date.parse(ov.at)), 'override 带 ISO 时间')
  assert.equal(ov.legacy_total, 3)
  assert.equal(ov.sourced_total, 0)
  assert.equal(ov.total, 3)
  assert.deepEqual(ov.hits, [{ pattern: '嘴角', kind: 'word', count: 3, sourced: false }])
  assert.equal(ov.hits_truncated, false)
  assert.equal(gates.redline_scan_mode, 'per_chapter')
  const decisions = fx.store.listDecisions(fx.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN')
  assert.equal(decisions.length, 1, '决策账本 1 条 EXPORT_REDLINE_OVERRIDDEN')
  assert.equal(decisions[0].reason, '作者已知 legacy 红线 3 处，决定保留原稿并自行修订')
  assert.equal(decisions[0].chapter_id, null, 'override 是 run 级决策')
  for (const ref of ['run:' + fx.run.run_id, 'legacy_total:3', 'sourced_total:0', 'redline_total:3', 'override_confirmed:true']) {
    assert(decisions[0].evidence_refs.includes(ref), `证据引用 ${ref}`)
  }
  const started = fx.store.listEvents(fx.run.run_id).filter((e) => e.type === 'export_started')
  assert.equal(started.length, 1)
  assert.equal(started[0].payload.redline_override.reason, decisions[0].reason, 'export_started 事件标记 override')
  assert.equal(started[0].payload.redline_override.legacy_total, 3)
  assert.equal(r.json.redline_override.reason, decisions[0].reason, '响应带 override 摘要')
  assert.equal(fx.store.getRun(fx.run.run_id).status, 'COMPLETED', 'override 导出后正常 COMPLETED')
})

await checkAsync('G10 override 非法（假确认/短理由/超长/非对象）一律拒绝且不写覆盖决策；未授权字段不改变门禁', async () => {
  const makeScanner = () => legacyMapScanner(new Map([
    [1, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false }]],
    [2, [{ kind: 'word', pattern: '嘴角', count: 2, sourced: false }]],
  ]))
  const cases = [
    [{ redline_override: { confirmed: true, reason: ' 好 ' } }, 'OVERRIDE_REASON_TOO_SHORT'],
    [{ redline_override: { confirmed: true, reason: '长'.repeat(501) } }, 'OVERRIDE_REASON_TOO_LONG'],
    [{ redline_override: { confirmed: true, reason: '   ' } }, 'OVERRIDE_REASON_REQUIRED'],
    [{ redline_override: { confirmed: true } }, 'OVERRIDE_REASON_REQUIRED'],
    [{ redline_override: { confirmed: false, reason: '作者决定保留原稿' } }, 'OVERRIDE_CONFIRM_REQUIRED'],
    [{ redline_override: { reason: '作者决定保留原稿' } }, 'OVERRIDE_CONFIRM_REQUIRED'],
    [{ redline_override: true }, 'OVERRIDE_INVALID'],
  ]
  for (const [extra, reasonCode] of cases) {
    const fx = gateFixture({ scanner: makeScanner() })
    const r = await postExport(fx, { confirmed: true, formats: ['md'], ...extra })
    assert.equal(r.status, 400, `${JSON.stringify(extra)} 应 400（实际 ${r.status}）`)
    assert.equal(r.json.code, 'EXPORT_OVERRIDE_INVALID', `${JSON.stringify(extra)} 错误码`)
    assert.equal(r.json.detail.reason_code, reasonCode, `${JSON.stringify(extra)} reason_code`)
    assert.equal(fx.exported.length, 0, '非法 override 不得放行导出')
    assert.equal(fx.store.listDecisions(fx.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN').length, 0, '非法 override 不得写覆盖决策')
    const events = fx.store.listEvents(fx.run.run_id).filter((e) => e.type === 'export_blocked')
    assert.equal(events.length, 1, '非法 override 留 export_blocked 事件')
    assert.equal(events[0].payload.reason_code, reasonCode)
  }
  const fx = gateFixture({ scanner: makeScanner() })
  const r = await postExport(fx, { confirmed: true, formats: ['md'], force: true, override: true, skip_redline: true })
  assert.equal(r.status, 409)
  assert.equal(r.json.code, 'EXPORT_REDLINE_BLOCKED')
  assert.equal(fx.exported.length, 0)
  // 红线未阻断时带 redline_override：不视为覆盖（不写决策、不写 gates.redline_override）。
  const clean = gateFixture({ scanner: () => ({ enabled: true, total: 0, hits: [] }) })
  const ok = await postExport(clean, { confirmed: true, formats: ['md'], redline_override: { confirmed: true, reason: '作者决定保留原稿' } })
  assert.equal(ok.status, 200)
  assert.equal(clean.store.listDecisions(clean.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN').length, 0, '红线未阻断时 override 不生效、不写决策')
  assert(!('redline_override' in clean.exported[0].gates), '红线未阻断时 gates 不写 redline_override')
})

await checkAsync('G11 override 绝不跳过 hash/密钥/连续性门禁；后续门禁失败不得留下覆盖决策', async () => {
  const makeLegacy3 = () => legacyMapScanner(new Map([
    [1, [{ kind: 'word', pattern: '嘴角', count: 1, sourced: false }]],
    [2, [{ kind: 'word', pattern: '嘴角', count: 2, sourced: false }]],
  ]))
  const override = { confirmed: true, reason: '作者决定保留原稿导出' }
  const secretFx = gateFixture({
    scanner: makeLegacy3(),
    scanSecrets: () => [{ label: 'api-key', sample: 'sk-test-secret…', index: 0 }],
  })
  let r = await postExport(secretFx, { confirmed: true, formats: ['md'], redline_override: override })
  assert.equal(r.status, 409)
  assert.equal(r.json.code, 'EXPORT_SECRET_FOUND')
  assert.equal(secretFx.exported.length, 0)
  assert.equal(secretFx.store.listEvents(secretFx.run.run_id).filter((e) => e.type === 'export_blocked').length, 1)
  assert(!JSON.stringify(secretFx.store.listEvents(secretFx.run.run_id)).includes('sk-test-secret'), '事件不得写密钥样本')
  assert(!JSON.stringify(secretFx.store.listDecisions(secretFx.run.run_id)).includes('sk-test-secret'), '决策不得写密钥样本')
  assert.equal(secretFx.store.listDecisions(secretFx.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN').length, 0, '后续门禁失败时 override 不算生效')

  const contFx = gateFixture({ scanner: makeLegacy3(), continuityCritical: true })
  r = await postExport(contFx, { confirmed: true, formats: ['md'], redline_override: override })
  assert.equal(r.status, 409)
  assert.equal(r.json.code, 'EXPORT_CONTINUITY_BLOCKED')
  assert.equal(contFx.exported.length, 0)
  assert.equal(contFx.store.listDecisions(contFx.run.run_id).filter((dd) => dd.decision === 'EXPORT_REDLINE_OVERRIDDEN').length, 0, '连续性阻断时 override 不算生效')
  const contDecisions = contFx.store.listDecisions(contFx.run.run_id).filter((dd) => dd.decision === 'EXPORT_CONTINUITY_BLOCKED')
  assert.equal(contDecisions.length, 1)
  assert(contDecisions[0].evidence_refs.includes('critical_total:2'), '连续性留痕带 critical 计数')

  const hashFx = gateFixture({ scanner: makeLegacy3() })
  hashFx.rawByChapter.set(1, '<p>提交后被改动的正文</p>')
  r = await postExport(hashFx, { confirmed: true, formats: ['md'], redline_override: override })
  assert.equal(r.status, 409)
  assert.equal(r.json.code, 'EXPORT_HASH_MISMATCH')
  assert.equal(hashFx.exported.length, 0)
  const hashDecisions = hashFx.store.listDecisions(hashFx.run.run_id).filter((dd) => dd.decision === 'EXPORT_HASH_MISMATCH')
  assert.equal(hashDecisions.length, 1)
  assert(!JSON.stringify(hashDecisions).includes('提交后被改动的正文'), 'hash 留痕不带正文')
})

// ── 汇总 ────────────────────────────────────────────────────────────────────
process.stdout.write(`\n章题完整性（F016）+ 导出门禁（P0-3）专项：passed=${passed} failed=${failed}\n`)
for (const item of failures) process.stdout.write(`  ✗ ${item.name}\n`)
process.exit(failed === 0 ? 0 : 1)
