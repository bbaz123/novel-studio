#!/usr/bin/env node
/**
 * P1 输入校验与确认事项登记（零模型调用）。
 * 观测点：
 *   1) fixtures/ocb/brief.json 通过 core.validateBrief；
 *   2) 缺 book_kind/goal/sources 时只能是 WAITING_CONFIRMATION；
 *   3) 已存在的审批事件与幂等 key 可追溯。
 * 写 .dsh/input-snapshot.json、.dsh/confirmation-export.json、.dsh/evidence/T-P1/p1.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const mod = (rel) => import(new URL('file://' + path.join(REPO, rel).replace(/\\/g, '/')).href)
const core = await mod('ai/one-click-book/core.mjs')
const { runJob } = await mod('ai/one-click-book/job.mjs')

const briefPath = path.join(REPO, 'fixtures/ocb/brief.json')
const brief = fs.readFileSync(briefPath, 'utf8')
const parsed = JSON.parse(brief)
const check = core.validateBrief(parsed)
const snapshotHash = core.sha256(brief)
const state = core.readJson(path.join(REPO, 'book-project/.job/state.json'))
const approvals = state.approvals ?? {}

// 负向：缺必需输入只能 WAITING_CONFIRMATION（用证据目录内的临时根，不污染主工作区）
const tmpRoot = path.join(HERE, 'tmp/missing/book')
const negative = runJob({ root: tmpRoot, idempotencyKey: 'p1-missing', brief: { book_kind: '', goal: '', sources: [] } })
const confirmation = core.readJson(path.join(tmpRoot, '.job/confirmation-export.json'))

const snapshot = {
  plan_id: 'plan-ad9f75c12fbb',
  generated_at: new Date().toISOString(),
  repo: REPO,
  head: fs.existsSync(path.join(REPO, 'book-project/.job/state.json')) ? state.head_commit ?? null : null,
  brief,
  brief_source: 'fixtures/ocb/brief.json',
  snapshot_hash: snapshotHash,
  required_inputs: {
    book_kind: parsed.book_kind,
    goal: parsed.goal,
    title: parsed.title,
    language: parsed.language,
    audience: parsed.audience,
    sources: parsed.sources,
    output_formats_default: ['md', 'docx', 'pdf'],
    budget_cny: parsed.budget_cny,
  },
  validation: { ok: check.ok, missing: check.missing ?? [] },
  job: { job_id: state.job_id, idempotency_key: state.idempotency_key, status: state.status },
  approvals_existing: approvals,
  idempotency_key: state.idempotency_key,
}
fs.writeFileSync(path.join(REPO, '.dsh/input-snapshot.json'), JSON.stringify(snapshot, null, 2) + '\n')

const confirmationExport = {
  plan_id: 'plan-ad9f75c12fbb',
  generated_at: snapshot.generated_at,
  job_id: state.job_id,
  snapshot_hash: snapshotHash,
  missing: [],
  items: [],
  approvals_recorded: Object.keys(approvals).map((key) => ({ key, value: approvals[key] })),
  export_approval: fs.existsSync(path.join(REPO, 'book-project/.job/export-approval.json'))
    ? core.readJson(path.join(REPO, 'book-project/.job/export-approval.json'))
    : null,
  negative_probe: {
    status: negative.status,
    missing: confirmation.missing,
    expected: 'WAITING_CONFIRMATION',
  },
}
fs.writeFileSync(path.join(REPO, '.dsh/confirmation-export.json'), JSON.stringify(confirmationExport, null, 2) + '\n')

const evidence = {
  at: snapshot.generated_at,
  brief_source: 'fixtures/ocb/brief.json',
  validate_brief: check,
  snapshot_hash: snapshotHash,
  negative: { status: negative.status, missing: confirmation.missing },
  idempotency_key: state.idempotency_key,
  job_id: state.job_id,
  approvals: Object.keys(approvals),
  export_approval_hash: confirmationExport.export_approval?.hash ?? null,
  ok: check.ok === true && negative.status === 'WAITING_CONFIRMATION' && Array.isArray(confirmation.missing) && confirmation.missing.length === 3,
}
fs.writeFileSync(path.join(HERE, 'p1.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
