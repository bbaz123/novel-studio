#!/usr/bin/env node
/**
 * P3 冻结任务契约、book requirements 与需求到验收的映射（零模型调用）。
 * 读：worktree 内 docs/one-click-book/task-contract.json、book-requirements.json；
 * 写：worktree 内 .dsh/frozen-plan.json；证据写主工作区 .dsh/evidence/T-P3/contract-check.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const mod = (rel) => import(new URL('file://' + path.join(REPO, rel).replace(/\\/g, '/')).href)
const core = await mod('ai/one-click-book/core.mjs')

const readJson = (abs) => JSON.parse(fs.readFileSync(abs, 'utf8'))
const contractPath = path.join(WT, 'docs/one-click-book/task-contract.json')
const reqPath = path.join(WT, 'docs/one-click-book/book-requirements.json')
const contract = readJson(contractPath)
const requirements = readJson(reqPath)

const contractErrors = core.validateContract('task-contract', contract)
const reqErrors = []
if (typeof requirements.schema_version !== 'string') reqErrors.push('schema_version 缺失')
if (typeof requirements.job_id !== 'string') reqErrors.push('job_id 缺失')
const brief = requirements.brief ?? {}
for (const field of ['book_kind', 'goal', 'title', 'language', 'audience']) {
  if (typeof brief[field] !== 'string' || brief[field].trim() === '') reqErrors.push(`brief.${field} 缺失`)
}
if (!Array.isArray(requirements.book_bible?.style_guide?.notes)) reqErrors.push('book_bible.style_guide.notes 缺失')
if (!Array.isArray(requirements.sources) || requirements.sources.length === 0) reqErrors.push('sources 为空')
for (const source of requirements.sources ?? []) {
  for (const field of ['id', 'sha256', 'fetched_at', 'location']) {
    if (source[field] === undefined) reqErrors.push(`source.${field} 缺失`)
  }
  if (!Array.isArray(source.parse_errors)) reqErrors.push('source.parse_errors 缺失')
}
const mapping = requirements.requirement_to_acceptance ?? {}
const knownIds = new Set(core.PLAN_ACCEPTANCE.map((item) => item.id))
for (const [key, ids] of Object.entries(mapping)) {
  if (!Array.isArray(ids) || ids.length === 0) reqErrors.push(`mapping.${key} 为空`)
  for (const id of ids) if (!knownIds.has(id)) reqErrors.push(`mapping.${key} 引用了未知验收项 ${id}`)
}

const contractIds = (contract.acceptance ?? []).map((item) => item.id)
const unique = new Set(contractIds)
const planTwenty = Array.from({ length: 20 }, (_, index) => `AC-${String(index + 1).padStart(2, '0')}`)
const missingPlanIds = planTwenty.filter((id) => !unique.has(id))
const extraIds = [...unique].filter((id) => !planTwenty.includes(id))

const sha = (abs) => core.sha256(fs.readFileSync(abs))
const files = {
  markdown: 'C:/Users/a1941/Desktop/dsh-one-click-book-plan.md',
  yaml: 'C:/Users/a1941/Desktop/dsh-one-click-book.plan.yaml',
}
const sourceFiles = Object.fromEntries(Object.entries(files).map(([key, abs]) => [key, { path: abs, exists: fs.existsSync(abs), sha256: fs.existsSync(abs) ? sha(abs) : null }]))
const snapshotHash = 'eaae52722b26e2bfe43a09c2689969de85570a348254abf7f10c102165c6529e'

const frozen = {
  plan_id: 'plan-ad9f75c12fbb',
  snapshot_sha256: snapshotHash,
  frozen_at: new Date().toISOString(),
  baseline: { head: 'fda67b0a19b9819c8e61ea62a06a4f9ea456ada2', tree: '76ee4a4fe8d4b2fe9fd20e051daa97541a4d24fa', worktree: '.dsh/worktrees/ocb-plan-ad9f75c12fbb' },
  contracts: {
    task_contract: { path: 'docs/one-click-book/task-contract.json', sha256: sha(contractPath), errors: contractErrors },
    book_requirements: { path: 'docs/one-click-book/book-requirements.json', sha256: sha(reqPath), errors: reqErrors },
  },
  acceptance: {
    implemented_ids: [...unique].sort(),
    plan_ids: planTwenty,
    missing_plan_ids: missingPlanIds,
    extra_ids: extraIds,
    traceability: core.PLAN_ACCEPTANCE.map((item) => ({ ...item, requirement_key: Object.keys(mapping).find((key) => mapping[key].includes(item.id)) ?? null })),
  },
  requirement_to_acceptance: mapping,
  source_files: sourceFiles,
  plan_steps_total: 80,
}
fs.mkdirSync(path.join(WT, '.dsh'), { recursive: true })
fs.writeFileSync(path.join(WT, '.dsh/frozen-plan.json'), JSON.stringify(frozen, null, 2) + '\n')
fs.writeFileSync(path.join(HERE, 'contract-check.json'), JSON.stringify({
  at: frozen.frozen_at,
  contract_errors: contractErrors,
  requirement_errors: reqErrors,
  acceptance_ids: contractIds,
  duplicate_ids: contractIds.length - unique.size,
  missing_plan_ids: missingPlanIds,
  extra_ids: extraIds,
  mapping_keys: Object.keys(mapping).length,
  frozen_plan: path.join(WT, '.dsh/frozen-plan.json'),
  frozen_sha256: core.sha256(JSON.stringify(frozen)),
  source_files: sourceFiles,
  snapshot_sha256: snapshotHash,
  ok: contractErrors.length === 0 && reqErrors.length === 0 && missingPlanIds.length === 0 && contractIds.length === unique.size,
}, null, 2) + '\n')
console.log(JSON.stringify({ ok: contractErrors.length === 0 && reqErrors.length === 0 && missingPlanIds.length === 0, contract_errors: contractErrors, requirement_errors: reqErrors, missing_plan_ids: missingPlanIds, extra_ids: extraIds, acceptance: contractIds.length }, null, 1))
process.exit(contractErrors.length === 0 && reqErrors.length === 0 && missingPlanIds.length === 0 ? 0 : 1)
