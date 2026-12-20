#!/usr/bin/env node
/**
 * PDF 导出：用本机 Edge 无头打印（用户已确认接受这一依赖）。
 *
 * 为什么不自己写 PDF：中文 PDF 需要嵌入 CJK 字体，零依赖实现既重又容易产出乱码；
 * Edge 打印走系统字体栈，实测中文正常（2026-10-25 探针：`%PDF-`，35,989 字节）。
 *
 * 为什么要同步实现：一键成书的流水线是同步的（runJob 返回结果），
 * 异步 spawn 会把整条链改成 async 并影响所有调用方；这里用 execFileSync + 同步轮询。
 *
 * 诚实边界：渲染结果随浏览器版本变化——所以把浏览器标识写进 manifest；
 * 找不到 Edge 时抛 UNSUPPORTED_EXPORT，调用方把 pdf 标 UNSUPPORTED，绝不生成空文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { escapeXml } from './zip.mjs'

// 内置候选只写死盘符路径；`NOVELSTUDIO_EDGE_PATH` 在**每次调用时**读取，
// 而不是模块加载时快照——否则运行中改环境变量（测试、换浏览器路径）永远不生效。
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]

export function findEdge(env = process.env) {
  const candidates = [env.NOVELSTUDIO_EDGE_PATH, ...EDGE_CANDIDATES].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* 忽略不可读路径 */
    }
  }
  return null
}

function fileStamp(edgePath) {
  try {
    const stat = fs.statSync(edgePath)
    return `file-mtime:${stat.mtime.toISOString()};size:${stat.size}`
  } catch {
    return 'unknown'
  }
}

export function edgeIdentity(edgePath) {
  // `msedge --version` 在中文系统上会返回本地化提示而不是版本号（实测），
  // 所以只在输出看起来像版本号时采用，否则退回文件指纹——不编造版本。
  try {
    const output = execFileSync(edgePath, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (/^\d+\.\d+\.\d+/.test(output) || /Edge\/\d+/.test(output)) return output
  } catch {
    /* 落到文件指纹 */
  }
  return fileStamp(edgePath)
}

export function buildPrintHtml({ title, chapters, language = 'zh-CN' }) {
  const body = chapters.map((chapter) => {
    const paragraphs = String(chapter.text)
      .split('\n')
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .filter(Boolean)
      .map((line) => `<p>${escapeXml(line)}</p>`)
      .join('')
    return `<section><h2>${escapeXml(chapter.title)}</h2>${paragraphs}</section>`
  }).join('')
  return `<!DOCTYPE html><html lang="${escapeXml(language)}"><head><meta charset="utf-8"><title>${escapeXml(title)}</title>
<style>
  @page { size: A4; margin: 22mm 20mm; }
  body { font-family: "SimSun", "Songti SC", serif; font-size: 12pt; line-height: 1.9; color: #111; }
  h1 { font-size: 22pt; text-align: center; margin: 0 0 28mm; }
  h2 { font-size: 15pt; margin: 10mm 0 4mm; page-break-after: avoid; }
  section { page-break-before: always; }
  section:first-of-type { page-break-before: avoid; }
  p { margin: 0 0 2mm; text-align: justify; }
</style></head><body><h1>${escapeXml(title)}</h1>${body}</body></html>`
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 实测：Edge 退出码 0 时 PDF 仍可能尚未落盘；必须同步轮询到大小稳定。 */
function waitForStableFile(file, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last = -1
  while (Date.now() < deadline) {
    try {
      const size = fs.statSync(file).size
      if (size > 0 && size === last) return true
      last = size
    } catch {
      last = -1
    }
    sleepSync(200)
  }
  return false
}

export const PDF_RENDER_TIMEOUT_DEFAULT_MS = 45_000

/**
 * 打印等待上限（毫秒）。默认 45 秒：正常 4–50 章的浅排版打印 10–30 秒即可完成；
 * 而 Edge 起不来（受限 shell / 无桌面会话 / 沙箱拒绝命名管道）时会**一直不产出文件**——
 * 旧实现同步等 120 秒，作者看到的是界面假死。这里把等待上限收紧并允许覆盖。
 * `NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS` 钳制在 5 秒–5 分钟，非法值回落默认（不放大成无上限）。
 */
export function pdfRenderTimeoutMs(env = process.env) {
  const raw = Number(env.NOVELSTUDIO_PDF_RENDER_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw <= 0) return PDF_RENDER_TIMEOUT_DEFAULT_MS
  return Math.min(300_000, Math.max(5_000, Math.round(raw)))
}

/** @returns {{buffer: Buffer, tool_version: string}} */
export function renderPdf({ html, workDir, title = 'book', spawn = spawnSync }) {
  // 显式环境开关：无头 CI / 受限 shell 里 Edge 可能根本无法启动（会挂到超时）。
  // 语义与"找不到 Edge"相同（UNSUPPORTED_EXPORT）——调用方如实登记 unsupported，绝不生成空文件。
  if (String(process.env.NOVELSTUDIO_DISABLE_PDF || '') === '1') {
    const err = new Error('PDF 导出已被环境开关关闭（NOVELSTUDIO_DISABLE_PDF=1）');
    err.code = 'UNSUPPORTED_EXPORT';
    throw err;
  }
  const edge = findEdge()
  if (!edge) {
    const err = new Error('本机未找到 Edge，PDF 导出不可用')
    err.code = 'UNSUPPORTED_EXPORT'
    throw err
  }
  // 绝对路径是硬要求：相对路径会让 Edge “退出码 0 但没文件”（实测）。
  const absWorkDir = path.resolve(workDir)
  fs.mkdirSync(absWorkDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const htmlFile = path.join(absWorkDir, `print-${stamp}.html`)
  const pdfFile = path.join(absWorkDir, `print-${stamp}.pdf`)
  const profileDir = path.join(os.tmpdir(), `ocb-edge-profile-${stamp}`)
  // 清理必须覆盖 writeFileSync 之后的**全部**步骤（含 spawnSync 与四个错误分支）：
  // 只包住最后的读文件/校验会让失败路径把整书 HTML（含正文）与 Edge profile 目录留在磁盘上。
  try {
    fs.writeFileSync(htmlFile, html, 'utf8')
    // 为什么用 spawnSync 而不是 execFileSync：要给打印等待一个**明确上限**。
    // Edge 起不来（受限 shell / 沙箱拒绝命名管道）时进程永远不退出，execFileSync 只能干等；
    // spawnSync 在 process 退出时立即返回，超时则杀掉进程并按"超时"报错，不再拖成假死。
    const timeoutMs = pdfRenderTimeoutMs()
    const startedAt = Date.now()
    // `spawn` 默认就是 spawnSync；只在测试里注入假浏览器（真实创建 --user-data-dir 后退出），
    // 用来验证失败路径对 Edge profile 目录的清理（NR-32）。
    const result = spawn(edge, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-pdf-header-footer',
      `--user-data-dir=${profileDir}`,
      `--print-to-pdf=${pdfFile}`,
      pathToFileURL(htmlFile).href,
    ], { timeout: timeoutMs, killSignal: 'SIGKILL', stdio: 'ignore', windowsHide: true })
    const elapsed = Date.now() - startedAt
    if (result.error && result.error.code === 'ETIMEDOUT') {
      const err = new Error(`Edge 打印超过 ${timeoutMs}ms 仍未产出 PDF（已终止）`)
      err.code = 'PDF_RENDER_TIMEOUT'
      throw err
    }
    if (result.error) {
      const err = new Error(`Edge 启动失败：${result.error.message || result.error}`)
      err.code = 'PDF_RENDER_FAILED'
      throw err
    }
    if (!fs.existsSync(pdfFile)) {
      const err = new Error(`Edge 已退出（exit ${result.status}${result.signal ? `/${result.signal}` : ''}，${elapsed}ms），没有产出 PDF`)
      err.code = 'PDF_RENDER_FAILED'
      throw err
    }
    // 进程已退出不等于文件已写完（实测"退出码 0 但 PDF 还在落盘"）：必须等大小稳定。
    if (!waitForStableFile(pdfFile, Math.min(8000, timeoutMs))) {
      const err = new Error('Edge 已退出，但 PDF 文件未落盘稳定')
      err.code = 'PDF_RENDER_FAILED'
      throw err
    }
    const buffer = fs.readFileSync(pdfFile)
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      const err = new Error('PDF 头部校验失败（不是合法 PDF）')
      err.code = 'PDF_INVALID'
      throw err
    }
    return { buffer, tool_version: `edge ${edgeIdentity(edge)}` }
  } finally {
    for (const target of [htmlFile, pdfFile]) {
      try { fs.rmSync(target, { force: true }) } catch { /* 清理失败不影响结果 */ }
    }
    try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch { /* Edge 可能仍持有目录 */ }
  }
}
