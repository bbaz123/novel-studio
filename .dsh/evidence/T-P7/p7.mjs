#!/usr/bin/env node
/**
 * P7 全书复审、风格追踪、对抗式 Oracle 探针、影响图与定点修改。
 * 既有复审报告只读复核；对抗式探针用 core.fullReview 注入故障；定点修改在临时副本上做（不污染交付物）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const BOOK = path.join(WT, 'book-project')
const core = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/core.mjs').replace(/\\/g, '/')).href)
const { applyPointEdit, JobStore } = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/job.mjs').replace(/\\/g, '/')).href)

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(BOOK, rel), 'utf8'))
const report = readJson('review/full-book-report.json')
const style = readJson('review/style-traceability.json')
const manifest = readJson('manifest/source-manifest.json')
const chapterIds = fs.readdirSync(path.join(BOOK, 'chapters')).filter((name) => /^\d{3}$/.test(name)).sort()
const chapters = chapterIds.map((id) => {
  const contract = readJson(`chapters/${id}/contract.json`)
  const commitJson = readJson(`chapters/${id}/commit.json`)
  return { id, title: contract.title, text: fs.readFileSync(path.join(BOOK, `chapters/${id}/commit.md`), 'utf8'), source_map: commitJson.source_map }
})
const outline = { chapters: chapters.map(({ id, title }) => ({ id, title })) }

const normal = core.fullReview({ chapters, outline, sourceManifest: { sources: manifest.sources } })
const tocBroken = core.fullReview({ chapters: chapters.map((item, index) => index === 1 ? { ...item, title: '被改坏的标题' } : item), outline, sourceManifest: { sources: manifest.sources } })
const provenanceBroken = core.fullReview({ chapters: chapters.map((item, index) => index === 0 ? { ...item, source_map: [{ id: 'SRC-999', location: 'x' }] } : item), outline, sourceManifest: { sources: manifest.sources } })
const donorLine = chapters[0].text.split('\n').map((line) => line.trim()).find((line) => line !== '' && !line.startsWith('#') && line.length > 10)
const duplicate = core.fullReview({ chapters: chapters.map((item, index) => index === 2 ? { ...item, text: item.text.trimEnd() + '\n' + donorLine + '。' } : item), outline, sourceManifest: { sources: manifest.sources } })

// 定点修改：在临时副本上验证影响图、旧版保留、门禁退回
const tmp = path.join(WT, '.tmp-p7/book')
fs.rmSync(path.join(WT, '.tmp-p7'), { recursive: true, force: true })
fs.mkdirSync(path.dirname(tmp), { recursive: true })
fs.cpSync(BOOK, tmp, { recursive: true })
const before = core.readJson(path.join(tmp, 'chapters/002/commit.json')).sha256
const edited = applyPointEdit({ root: tmp, chapterId: '002', text: '# 夏：浆糊、棉线与一张借书卡\n\n人工改写的一句话。\n', reason: 'p7-probe' })
const afterState = new JobStore({ root: tmp }).state()
const versions = fs.readdirSync(path.join(tmp, 'versions'))
const impact = {
  graph: edited.graph,
  old_version_kept: versions.some((name) => name.includes(before)),
  status_after: afterState.status,
  full_review_approval_reset: afterState.approvals?.full_review === false,
  export_approval_reset: afterState.approvals?.export === false,
  impact_graph_file: fs.existsSync(path.join(tmp, '.job/impact-graph.json')),
}

const evidence = {
  at: new Date().toISOString(),
  full_book_report: { ok: report.ok, checks: report.checks, findings: report.findings.length, ledger: report.ledger },
  style_traceability: { notes: style.notes.length, all_ok: style.notes.every((note) => note.ok === true), with_chapters: style.notes.filter((note) => note.chapters.length > 0).length, with_reason: style.notes.filter((note) => typeof note.reason === 'string' && note.reason.length > 0).length },
  adversarial_probes: {
    normal: { ok: normal.ok, findings: normal.findings.map((f) => f.code) },
    toc_broken: tocBroken.findings.map((f) => f.code),
    provenance_broken: provenanceBroken.findings.map((f) => f.code),
    cross_duplicate: duplicate.findings.map((f) => f.code),
  },
  impact,
  ok: report.ok === true
    && report.checks?.toc_match === true && report.checks?.provenance_covered === true
    && style.notes.every((note) => note.ok === true)
    && normal.ok === true
    && tocBroken.findings.some((f) => f.code === 'TOC_MISMATCH')
    && provenanceBroken.findings.some((f) => f.code === 'PROVENANCE_BROKEN')
    && duplicate.findings.some((f) => f.code === 'CROSS_CHAPTER_DUPLICATE')
    && edited.graph.downstream.length >= 1
    && impact.old_version_kept && impact.status_after === 'FULL_REVIEW' && impact.full_review_approval_reset && impact.export_approval_reset,
}
fs.rmSync(path.join(WT, '.tmp-p7'), { recursive: true, force: true })
fs.writeFileSync(path.join(HERE, 'p7.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
