#!/usr/bin/env node
/**
 * P10 导出与收尾复核：交付清单 hash、审批 hash、格式头、README/过程记录、八部分报告、completion。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const BOOK = path.join(WT, 'book-project')
const core = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/core.mjs').replace(/\\/g, '/')).href)

const readJson = (abs) => JSON.parse(fs.readFileSync(abs, 'utf8'))
const deliverable = readJson(path.join(BOOK, 'manifest/deliverable-manifest.json'))
const artifacts = (deliverable.artifacts ?? []).map((item) => {
  const abs = path.join(BOOK, item.path)
  return { path: item.path, kind: item.kind ?? null, exists: fs.existsSync(abs), sha256_match: fs.existsSync(abs) && core.sha256(fs.readFileSync(abs)) === item.sha256 }
})
const bookMd = path.join(BOOK, 'export/book.md')
const bookHash = fs.existsSync(bookMd) ? core.sha256(fs.readFileSync(bookMd)) : null
const approval = readJson(path.join(BOOK, '.job/export-approval.json'))
const head = (rel, n) => fs.readFileSync(path.join(BOOK, rel)).subarray(0, n).toString('latin1')
const eight = readJson(path.join(BOOK, 'reports/eight-part-report.json'))
const sections = ['scope', 'design', 'changes', 'tests', 'security', 'performance', 'cost', 'risks_and_handoff']
const completion = readJson(path.join(WT, '.dsh/completion.json'))
const frozen = readJson(path.join(WT, '.dsh/frozen-plan.json'))
const contract = readJson(path.join(WT, 'docs/one-click-book/task-contract.json'))

const formats = {
  docx: head('export/book.docx', 2) === 'PK',
  epub: head('export/book.epub', 2) === 'PK',
  pdf: fs.existsSync(path.join(BOOK, 'export/book.pdf')) ? head('export/book.pdf', 5) === '%PDF-' : 'ABSENT',
  unsupported: deliverable.unsupported ?? [],
}
const evidence = {
  at: new Date().toISOString(),
  deliverable: { artifacts, all_hashes_match: artifacts.every((item) => item.exists && item.sha256_match) },
  approval: { hash: approval.hash ?? null, matches_book_md: approval.hash === bookHash, job_id: approval.job_id ?? null },
  formats,
  docs: { readme: fs.existsSync(path.join(BOOK, 'README.md')), process_log: fs.existsSync(path.join(BOOK, '过程记录.md')) },
  eight_part: { sections, present: sections.filter((key) => eight[key] !== undefined), missing: sections.filter((key) => eight[key] === undefined) },
  completion: { plan_id: completion.plan_id, gates: completion.gates, recovery: completion.recovery, acceptance: completion.acceptance, chapter_count: completion.chapter_count },
  frozen_plan: { plan_id: frozen.plan_id, snapshot_sha256: frozen.snapshot_sha256 },
  contract_amendment: contract.amendment ?? null,
  ok: artifacts.every((item) => item.exists && item.sha256_match)
    && approval.hash === bookHash
    && formats.docx && formats.epub
    && fs.existsSync(path.join(BOOK, 'README.md')) && fs.existsSync(path.join(BOOK, '过程记录.md'))
    && sections.every((key) => eight[key] !== undefined)
    && completion.gates === true && completion.recovery === true && completion.plan_id === 'plan-ad9f75c12fbb'
    && frozen.plan_id === 'plan-ad9f75c12fbb',
}
fs.writeFileSync(path.join(HERE, 'p10.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
