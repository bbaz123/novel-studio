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
import { prepareChapter } from './chapter-headings.mjs'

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
  const body = chapters.map((chapter, index) => {
    // 章题与正文开头去重统一走 chapter-headings：每章只留一个 h2 章题；
    // 正文不再自己删 `#` 行——只移除开头那一行重复章题。
    const { heading, body: chapterBody } = prepareChapter(chapter, index + 1)
    const paragraphs = chapterBody
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `<p>${escapeXml(line)}</p>`)
      .join('')
    return `<section><h2>${escapeXml(heading)}</h2>${paragraphs}</section>`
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

/**
 * 等 PDF 文件出现并落盘稳定（NS-029）：Edge 启动器进程退出 ≠ 渲染完成，渲染子进程会在父进程退出后
 * 数百毫秒才写出文件；必须先等到文件出现，再确认连续两次轮询大小不变，而不是立即判定失败。
 * @returns {{ok: boolean, seen: boolean}}
 */
function waitForStablePdf(file, waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs)
  let last = -1
  let seen = false
  while (true) {
    try {
      const size = fs.statSync(file).size
      if (size > 0) {
        seen = true
        if (size === last) return { ok: true, seen: true }
        last = size
      }
    } catch {
      last = -1
    }
    const left = deadline - Date.now()
    if (left <= 0) return { ok: false, seen }
    sleepSync(Math.min(200, left))
  }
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

/**
 * PDF 不可用/失败的约定错误码集合：这些错误都表示“本次 PDF 产物没有产出”
 * （Edge 缺失或关闭 / 启动失败 / 超时 / 输出非法）。导出入口应把它们如实记进 unsupported
 * （带 reason + detail），而不是让 md/txt/docx/epub 一起失败——PDF 本就是“视 Edge 能力”的可选格式。
 * 注意：这不是把失败说成成功——没有 pdf 产物、unsupported 里明确写了原因。
 */
const PDF_UNAVAILABLE_CODES = Object.freeze(new Set(['UNSUPPORTED_EXPORT', 'PDF_RENDER_TIMEOUT', 'PDF_RENDER_FAILED', 'PDF_INVALID']))
export function isPdfUnavailableError(error) {
  return Boolean(error) && PDF_UNAVAILABLE_CODES.has(String(error.code || ''))
}

const PDF_LOCK_DIR_NAME = '.pdf-render.lock'
const PDF_LOCK_STALE_MS = 5 * 60 * 1000
/** 陈旧锁（上次渲染崩溃遗留，超过 5 分钟）视为可回收；活跃锁直接让本次 PDF 降级，避免多实例争用。 */
function acquirePdfRenderLock(absWorkDir) {
  const lockDir = path.join(absWorkDir, PDF_LOCK_DIR_NAME)
  const release = () => {
    try { fs.rmSync(lockDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
  }
  const create = () => {
    fs.mkdirSync(lockDir)
    try { fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() })) } catch { /* 仅诊断用 */ }
    return { ok: true, lockDir, release }
  }
  try {
    return create()
  } catch (e) {
    if (e?.code !== 'EEXIST') return { ok: false, reason: `无法创建 PDF 渲染锁（${e?.code || e?.message || e}）：${lockDir}` }
    let stale = false
    try { stale = (Date.now() - fs.statSync(lockDir).mtimeMs) > PDF_LOCK_STALE_MS } catch { stale = false }
    if (stale) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }) } catch { /* 交给下面的重试/失败判定 */ }
      try { return create() } catch { /* 另一个渲染抢先拿锁 → 按忙碌处理 */ }
    }
    return {
      ok: false,
      reason: `已有另一个 PDF 渲染进行中（锁：${lockDir}）：为避免多实例/遗留无头 Edge 进程冲突，本次跳过 PDF，其它格式不受影响`,
    }
  }
}

/**
 * 清理陈旧（> maxAgeMs，默认 30 分钟）的 ocb-edge-profile-* 临时目录（进程中途被杀遗留）。
 * 只动自己的前缀、只删足够旧的目录；任何异常都忽略（清理是尽力而为，不影响渲染）。
 */
export function cleanupStaleEdgeProfiles({ tmpDir = os.tmpdir(), maxAgeMs = 30 * 60 * 1000, now = Date.now() } = {}) {
  let removed = 0
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      if (!name.startsWith('ocb-edge-profile-')) continue
      const target = path.join(tmpDir, name)
      try {
        const st = fs.statSync(target)
        if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) {
          fs.rmSync(target, { recursive: true, force: true })
          removed += 1
        }
      } catch { /* 单个目录清理失败不影响其它 */ }
    }
  } catch { /* tmpdir 不可读时跳过 */ }
  return removed
}

/** Windows 上 spawnSync 超时只终止直接子进程；Edge 的渲染子进程树用 taskkill /T 一并清理，避免孤儿进程。 */
function killProcessTree(pid) {
  if (!pid || process.platform !== 'win32') return
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, stdio: 'ignore', windowsHide: true })
  } catch { /* 清理失败不影响错误语义 */ }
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
  // 渲染前做锁/进程冲突检查：同一 workDir 已有活跃渲染 → 本次 PDF 按不可用降级（不拖垮其它格式）。
  const renderLock = acquirePdfRenderLock(absWorkDir)
  if (!renderLock.ok) {
    const err = new Error(renderLock.reason)
    err.code = 'PDF_RENDER_FAILED'
    throw err
  }
  try {
    try { cleanupStaleEdgeProfiles() } catch { /* 尽力而为 */ }
    return renderPdfLocked({ html, absWorkDir, title, spawn, edge })
  } finally {
    renderLock.release()
  }
}

function renderPdfLocked({ html, absWorkDir, title = 'book', spawn = spawnSync, edge }) {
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
    let result
    try {
      result = spawn(edge, [
        '--headless=new',
        // 打印的是本进程生成的静态 HTML（所有动态文本已 escapeXml，无脚本/远程资源）；
        // 受限会话里 Chromium 沙箱/插件 broker 不可用时无头打印会一直不产出文件，关闭浏览器沙箱才能正常退出。
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-pdf-header-footer',
        `--user-data-dir=${profileDir}`,
        `--print-to-pdf=${pdfFile}`,
        pathToFileURL(htmlFile).href,
      ], { timeout: timeoutMs, killSignal: 'SIGKILL', stdio: 'ignore', windowsHide: true })
    } catch (e) {
      const err = new Error(`Edge 启动失败：${e?.message || e}`)
      err.code = 'PDF_RENDER_FAILED'
      throw err
    }
    const elapsed = Date.now() - startedAt
    if (result?.error && result.error.code === 'ETIMEDOUT') {
      killProcessTree(result.pid)
      const err = new Error(`Edge 打印超过 ${timeoutMs}ms 仍未产出 PDF（已终止）`)
      err.code = 'PDF_RENDER_TIMEOUT'
      throw err
    }
    if (result?.error) {
      const err = new Error(`Edge 启动失败：${result.error.message || result.error}`)
      err.code = 'PDF_RENDER_FAILED'
      throw err
    }
    // 启动器先退出 ≠ 失败（NS-029）：Edge 的渲染子进程可能在启动器退出后数百毫秒才写完 PDF。
    // 在总超时内等文件出现并大小稳定；退出后等待窗口不超过 min(8s, 剩余总超时)。
    const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt))
    const waitMs = Math.min(8000, remaining)
    const settled = waitForStablePdf(pdfFile, waitMs)
    if (!settled.ok) {
      const why = settled.seen ? 'PDF 文件未落盘稳定' : '没有产出 PDF'
      const exit = `${result?.status ?? 'null'}${result?.signal ? `/${result.signal}` : ''}`
      const err = new Error(`Edge 已退出（exit ${exit}，${elapsed}ms），${why}（等待 ${waitMs}ms）`)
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
