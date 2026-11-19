#!/usr/bin/env node
/**
 * P6 逐章复核：契约/正文/摘要/来源映射/账本增量/验证回执 + 未 commit 不得交付。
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
const manifest = readJson('manifest/chapter-manifest.json')
const deliverable = readJson('manifest/deliverable-manifest.json')
const artifactPaths = (deliverable.artifacts ?? []).map((item) => item.path)

const chapters = fs.readdirSync(path.join(BOOK, 'chapters')).filter((name) => /^\d{3}$/.test(name)).sort().map((id) => {
  const dir = path.join(BOOK, 'chapters', id)
  const files = fs.readdirSync(dir).sort()
  const draft = fs.readFileSync(path.join(dir, 'draft.md'))
  const commit = fs.readFileSync(path.join(dir, 'commit.md'))
  const commitJson = JSON.parse(fs.readFileSync(path.join(dir, 'commit.json'), 'utf8'))
  const review = JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'))
  const contract = JSON.parse(fs.readFileSync(path.join(dir, 'contract.json'), 'utf8'))
  const fromManifest = (manifest.chapters ?? []).find((item) => item.id === id) ?? null
  return {
    id,
    files,
    has_contract: files.includes('contract.json'),
    has_draft: files.includes('draft.md'),
    has_review: files.includes('review.json'),
    has_commit: files.includes('commit.json') && files.includes('commit.md'),
    contract_errors: core.validateContract('chapter-contract', contract).length,
    review_qa_ok: review.qa?.ok === true,
    commit_matches_draft: commitJson.sha256 === core.sha256(draft) && core.sha256(commit) === core.sha256(draft),
    source_refs: contract.source_refs,
    manifest_ok: fromManifest !== null && fromManifest.draft_sha256 === core.sha256(draft) && fromManifest.qa_ok === true,
    in_deliverable: artifactPaths.includes(`chapters/${id}/commit.md`),
  }
})

const allCommitted = core.assertCommitted({ bookDir: BOOK, chapterIds: chapters.map((item) => item.id) })
// 负向：只有 draft、没有 commit 的章节不能被交付
const tmp = path.join(HERE, 'tmp-draft-only')
fs.rmSync(tmp, { recursive: true, force: true })
fs.mkdirSync(path.join(tmp, 'chapters/099'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'chapters/099/draft.md'), '# 只有草稿\n')
let draftOnly = { thrown: false }
try { core.assertCommitted({ bookDir: tmp, chapterIds: ['099'] }) } catch (error) { draftOnly = { thrown: true, code: error.code } }
fs.rmSync(tmp, { recursive: true, force: true })

const evidence = {
  at: new Date().toISOString(),
  chapter_count: chapters.length,
  manifest_chapters: (manifest.chapters ?? []).length,
  deliverable_artifacts: artifactPaths.length,
  chapters,
  assert_committed: allCommitted,
  draft_only_rejected: draftOnly,
  ok: chapters.length === 4
    && chapters.every((item) => item.has_contract && item.has_draft && item.has_review && item.has_commit && item.contract_errors === 0 && item.review_qa_ok && item.commit_matches_draft && item.manifest_ok && item.in_deliverable)
    && allCommitted === true
    && draftOnly.thrown === true
    && draftOnly.code === 'DRAFT_NOT_COMMITTED',
}
fs.writeFileSync(path.join(HERE, 'p6.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
