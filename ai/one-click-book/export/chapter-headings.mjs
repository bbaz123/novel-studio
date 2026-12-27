#!/usr/bin/env node
/**
 * 章节题名的唯一规则（F016）。
 *
 * 为什么单独成模块：五种导出格式各自拼章题时，TXT 无条件拼“第 N 章”撞上
 * 本来就叫“第 N 章”的题名，就成了“第 N 章 第 N 章”；MD 不拼章题，正文里的
 * `# 题名` 又原样混在正文里。这里把“章题显示成什么”和“正文开头那一行要不要去掉”
 * 定成两个纯函数，MD/TXT/DOCX/EPUB/PDF 全部走同一条规则。
 */

// 已有章回标记：`第 1 章`、`第一章`、`第 12 回`、`序章`、`楔子`……原样使用，不重编号。
// 只认“第 + 数字 + 章回卷……”的结构，避免把“第一次交表”“第三人称”这类正常题名误判。
// 非“章”的量词（回/节/卷/部/篇/集/幕/话）还要排除常见复合词：“第三节课”“第一回合”
// 是普通题名，不是章回标记——若不排除，它们会被当成已有章号、不再补 `第 N 章`。
const NUM = '[0-9０-９零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+'
const NON_ZHANG_MARKER = '(?:'
  + '回(?!合|答|顾|忆|头|来|去|声|响|应|暖|冷|家|归|春|秋|夏|冬|放|收|升|落)'
  + '|节(?!课|日|奏|约|点|时|气|拍|选|目|制|省|度|操|庆|育|食|假|水|电|能|衣|住|行)'
  + '|卷(?!轴|入|起|帘|尺|宗|铺|土|发|曲|心)'
  + '|部(?!分|队|门|位|长|落|署|首|件|族|曲|织)'
  + '|篇(?!幅|章|首|目|论)'
  + '|集(?!体|合|团|中|市|装|结|会|训|资|权|大|散|邮|锦)'
  + '|幕(?!布|后|前|落|间|僚|友|墙)'
  + '|话(?!剧|题|语|术|筒|费|说|音|外|别|本|头|柄)'
  + ')'
const CHAPTER_MARKER_RE = new RegExp(
  `^(?:第\\s*${NUM}\\s*(?:章|${NON_ZHANG_MARKER})`
  + '|序章|序言|前言|引子|楔子|序幕|尾声|终章|后记|附录|番外|外传|结语'
  + '|chapter\\s*(?:\\d+|[ivxlcdm]+)\\b)',
  'i',
)

function positiveIndex(index) {
  const num = Number(index)
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : 1
}

/**
 * 章节在成书里的显示题名。
 * @param {{index: number, title?: string}} input index 从 1 起（章节在书里的序号）
 * @returns {string} 空题名回退 `第 N 章`；已有章回标记原样返回；否则 `第 N 章 题名`
 */
export function chapterDisplayTitle({ index, title } = {}) {
  const num = positiveIndex(index)
  const clean = String(title ?? '').trim()
  if (clean === '') return `第 ${num} 章`
  if (CHAPTER_MARKER_RE.test(clean)) return clean
  return `第 ${num} 章 ${clean}`
}

const BOM_RE = /^\uFEFF+/

function isBlankLine(line) {
  return line.trim() === ''
}

/** 一行去掉 Markdown `#` 标记后的候选章题；没有 `#` 时就是整行去空白。 */
function lineTitleCandidate(line) {
  const withMarker = /^\s*(#{1,6})\s*(.*)$/.exec(line)
  if (withMarker) return withMarker[2].replace(/\s+#+\s*$/, '').trim()
  return line.trim()
}

/**
 * 去掉正文开头“重复的一行章题”，返回 `{heading, body}`。
 *
 * 规则是窄的：只看开头第一行非空行（允许 BOM/空白与 Markdown `#`），
 * 去掉 `#` 后必须与 `title` 或 `heading` 完全相等才移除；中间/后面的题名、
 * 无关标题与其余正文一律逐字保留（包括末尾空白，不做任何裁剪）。为什么只去一行：
 * 正文里写了两行重复章题是数据问题，静默全删会掩盖它；导出器只该处理自己造成的那一次重复。
 *
 * @param {{title?: string, text?: string}} chapter
 * @param {number} index 从 1 起
 * @returns {{heading: string, body: string}}
 */
export function prepareChapter(chapter, index) {
  const heading = chapterDisplayTitle({ index, title: chapter?.title })
  const title = String(chapter?.title ?? '').trim()
  const text = String(chapter?.text ?? '').replace(BOM_RE, '')
  const lines = text.split('\n')
  let first = 0
  while (first < lines.length && isBlankLine(lines[first].replace(/\r$/, ''))) first += 1
  if (first < lines.length) {
    const candidate = lineTitleCandidate(lines[first].replace(/\r$/, ''))
    if (candidate !== '' && (candidate === title || candidate === heading)) {
      let next = first + 1
      while (next < lines.length && isBlankLine(lines[next].replace(/\r$/, ''))) next += 1
      return { heading, body: lines.slice(next).join('\n') }
    }
  }
  return { heading, body: text }
}
