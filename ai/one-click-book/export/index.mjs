#!/usr/bin/env node
/**
 * 导出总入口（同步）：Markdown 由 core 负责，DOCX/EPUB 必出，PDF 视 Edge 能力。
 * 每种产物都记录 producer 与工具标识——渲染结果随工具版本变化，这是可复核的前提。
 *
 * 章题规则统一在 chapter-headings.mjs：docx/epub/pdf 各自在渲染前调用 prepareChapter，
 * 所以无论从 exportAllFormats 还是直接调单个 builder，章题都只出现一次且与 MD/TXT 同题。
 */
import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from '../core.mjs'
import { chapterDisplayTitle, prepareChapter } from './chapter-headings.mjs'
import { buildDocx } from './docx.mjs'
import { buildEpub } from './epub.mjs'
import { buildPrintHtml, renderPdf, isPdfUnavailableError } from './pdf.mjs'

// 供 server.js 等调用方从导出入口取同一套章题规则，不必各自复制文件名。
export { chapterDisplayTitle, prepareChapter }

/**
 * 纯文本成书内容（不落盘）：章题独占一行，空一行后接正文；章与章之间空一行。
 * 为什么不让调用方自己拼 `第 N 章 ${title}`：那会在题名本身已是“第 N 章”时
 * 叠成“第 N 章 第 N 章”（F016）——prepareChapter 已去掉正文开头重复章题。
 * @param {{title: string, chapters: {title?: string, text?: string}[]}} input
 * @returns {string}
 */
export function buildTxtBook({ title, chapters }) {
  const sections = chapters.map((chapter, index) => {
    const { heading, body } = prepareChapter(chapter, index + 1)
    return `${heading}\n\n${body}`
  })
  // 书名与第一章之间只留一个空行：旧写法多塞一个 '' 再 join('\n\n')，会输出
  // `书名\n\n\n\n第 1 章`（三个空行）；章题/正文本身不受影响，只是排版多余空白（F016 残留）。
  return [`${title}`, ...sections].join('\n\n')
}

export function exportAllFormats({ bookDir, title, chapters, language = 'zh-CN' }) {
  const absBook = path.resolve(bookDir)
  fs.mkdirSync(path.join(absBook, 'export'), { recursive: true })
  const formats = []
  const unsupported = []
  const write = (rel, buffer, producer, toolVersion) => {
    const abs = path.join(absBook, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buffer)
    const record = {
      kind: rel.split('.').pop(),
      path: rel.replace(/\\/g, '/'),
      sha256: sha256(buffer),
      bytes: Buffer.byteLength(buffer),
      producer,
      tool_version: toolVersion,
    }
    formats.push(record)
    return record
  }

  write('export/book.docx', buildDocx({ title, chapters, language }), 'zero-dep-ooxml', 'novel-studio/one-click-book docx v1')
  write('export/book.epub', buildEpub({ title, chapters, language }), 'zero-dep-epub', 'novel-studio/one-click-book epub v1')

  try {
    const pdf = renderPdf({ html: buildPrintHtml({ title, chapters, language }), workDir: path.join(absBook, '.job/pdf-work'), title })
    write('export/book.pdf', pdf.buffer, 'edge-headless-print', pdf.tool_version)
  } catch (error) {
    // PDF 是“视 Edge 能力”的可选格式：缺失/被关闭/启动失败/超时/输出非法都记 unsupported 并如实写原因，
    // 不连累 md/txt/docx/epub，也绝不生成空 PDF 或把失败写成成功。
    if (!isPdfUnavailableError(error)) throw error
    const code = String(error?.code || 'PDF_UNAVAILABLE')
    unsupported.push({
      kind: 'pdf',
      reason: code === 'UNSUPPORTED_EXPORT' ? 'EDGE_NOT_FOUND' : code,
      detail: String(error?.message || ''),
    })
  }
  return { formats, unsupported }
}
