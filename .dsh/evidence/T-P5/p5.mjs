#!/usr/bin/env node
/**
 * P5 范例章：draft/review/commit 三态分离 + 未批准不得批量写章。
 * 既有书稿只读复核；负向闸门用 worktree 内临时根真实跑一次。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const BOOK = path.join(WT, 'book-project')
const core = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/core.mjs').replace(/\\/g, '/')).href)
const { runJob } = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/job.mjs').replace(/\\/g, '/')).href)

const ch = path.join(BOOK, 'chapters/001')
const draft = fs.readFileSync(path.join(ch, 'draft.md'))
const commit = fs.readFileSync(path.join(ch, 'commit.md'))
const commitJson = JSON.parse(fs.readFileSync(path.join(ch, 'commit.json'), 'utf8'))
const review = JSON.parse(fs.readFileSync(path.join(ch, 'review.json'), 'utf8'))
const state = JSON.parse(fs.readFileSync(path.join(BOOK, '.job/state.json'), 'utf8'))

const draftHash = core.sha256(draft)
const commitHash = core.sha256(commit)
const separation = {
  files: fs.readdirSync(ch).sort(),
  draft_sha256: draftHash,
  commit_sha256: commitHash,
  commit_declares_draft_hash: commitJson.sha256 === draftHash,
  commit_equals_draft: commitHash === draftHash,
  review_qa_ok: review.qa?.ok === true,
  approved_at: commitJson.approved_at,
  approval_exemplar: state.approvals?.exemplar === true,
  stage_order_ok: state.stage_history.indexOf('EXEMPLAR_REVIEW') >= 0 && state.stage_history.indexOf('EXEMPLAR_REVIEW') < state.stage_history.indexOf('DRAFTING'),
}

// 负向：不给 exemplar 批准，只能停在 EXEMPLAR_REVIEW，且不得出现 002 的 draft/commit
const negativeRoot = path.join(WT, '.tmp-p5/book')
fs.rmSync(path.join(WT, '.tmp-p5'), { recursive: true, force: true })
const brief = JSON.parse(fs.readFileSync(path.join(WT, 'fixtures/ocb/brief.json'), 'utf8'))
brief.sources = [path.join(WT, 'fixtures/ocb/source.md')]
const negative = runJob({ root: negativeRoot, idempotencyKey: 'p5-no-approval', brief, approvals: {} })
const blockedBatch = {
  status: negative.status,
  stage_history: negative.state?.stage_history ?? null,
  chapter_002_draft: fs.existsSync(path.join(negativeRoot, 'chapters/002/draft.md')),
  chapter_002_commit: fs.existsSync(path.join(negativeRoot, 'chapters/002/commit.md')),
}

const evidence = {
  at: new Date().toISOString(),
  separation,
  blocked_batch: blockedBatch,
  ok: separation.commit_declares_draft_hash && separation.commit_equals_draft && separation.review_qa_ok && separation.approval_exemplar && separation.stage_order_ok && blockedBatch.status === 'EXEMPLAR_REVIEW' && !blockedBatch.chapter_002_draft && !blockedBatch.chapter_002_commit,
}
fs.writeFileSync(path.join(HERE, 'p5.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
