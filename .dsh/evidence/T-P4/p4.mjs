#!/usr/bin/env node
/**
 * P4 复核来源导入、book bible、目录/章节契约与一致性账本。
 * 只读 worktree 内 book-project/**（HEAD 已提交产物），不重写交付物。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const BOOK = path.join(WT, 'book-project')
const core = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/core.mjs').replace(/\\/g, '/')).href)

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(BOOK, rel), 'utf8'))
const exists = (rel) => fs.existsSync(path.join(BOOK, rel))

const sourceManifest = readJson('manifest/source-manifest.json')
const sourceFile = path.join(WT, 'fixtures/ocb/source.md')
const sourceHash = core.sha256(fs.readFileSync(sourceFile))
const sourceChecks = (sourceManifest.sources ?? []).map((source) => ({
  id: source.id,
  path: source.path,
  sha256_match: source.sha256 === sourceHash,
  fetched_at: source.fetched_at,
  location: source.location,
  parse_errors: source.parse_errors,
}))

const bible = readJson('book-bible.json')
const outline = fs.readFileSync(path.join(BOOK, 'outline/outline.md'), 'utf8')
const chapterIds = fs.readdirSync(path.join(BOOK, 'chapters')).filter((name) => /^\d{3}$/.test(name)).sort()
const contracts = chapterIds.map((id) => {
  const contract = readJson(`chapters/${id}/contract.json`)
  return { id, title: contract.title, errors: core.validateContract('chapter-contract', contract), in_outline: outline.includes(contract.title) }
})

const ledgers = {}
for (const name of ['facts', 'terminology', 'timeline', 'foreshadow']) {
  const rows = fs.readFileSync(path.join(BOOK, `ledgers/${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  ledgers[name] = { count: rows.length, chapters: [...new Set(rows.map((row) => row.chapter))].sort() }
}

const evidence = {
  at: new Date().toISOString(),
  source_manifest: { exists: exists('manifest/source-manifest.json'), citation_policy: sourceManifest.citation_policy, sources: sourceChecks },
  book_bible: { exists: exists('book-bible.json'), title: bible.title, style_guide_notes: bible.style_guide?.notes?.length ?? 0, chapter_count: bible.chapter_count },
  outline: { exists: exists('outline/outline.md'), bytes: Buffer.byteLength(outline), chapter_titles: contracts.map((item) => item.title) },
  chapter_contracts: contracts,
  ledgers,
  ok: sourceChecks.length > 0 && sourceChecks.every((item) => item.sha256_match) && contracts.every((item) => item.errors.length === 0 && item.in_outline) && Object.values(ledgers).every((ledger) => ledger.count > 0),
}
fs.writeFileSync(path.join(HERE, 'p4.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
