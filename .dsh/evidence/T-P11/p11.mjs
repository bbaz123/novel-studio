#!/usr/bin/env node
/**
 * P11 恢复与清理复核：
 *   - finalize 的三进程重启记录；
 *   - 同 idempotency_key 重跑：resume_noop、同 job、交付物 hash 不变；
 *   - 临时目录清理回执；
 *   - OpenViking / 提示音降级不改 verdict（由测试 AC-10/11 与 P0 清单支撑）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const BOOK = path.join(WT, 'book-project')
const core = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/core.mjs').replace(/\\/g, '/')).href)
const { JobStore, jobStatus, deliverableHash } = await import(new URL('file://' + path.join(REPO, 'ai/one-click-book/job.mjs')).href)

const recoveryReport = JSON.parse(fs.readFileSync(path.join(WT, 'reports/recovery-test.json'), 'utf8'))
const stateBefore = new JobStore({ root: BOOK }).state()
const hashBefore = deliverableHash(stateBefore.deliverable)
const eventsBefore = jobStatus({ root: BOOK }).events.length
const updatedBefore = stateBefore.updated_at

// 同 key 重跑（真实 CLI 子进程）
const briefPath = path.join(WT, 'fixtures/ocb/brief.json')
const cliOut = execFileSync(process.execPath, [
  path.join(WT, 'scripts/one-click-book-cli.mjs'),
  '--root', BOOK,
  '--brief', briefPath,
  '--sources', path.join(WT, 'fixtures/ocb/source.md'),
  '--key', 'cli-旧书修复室的四季',
], { cwd: WT, encoding: 'utf8', timeout: 120_000 })
const cliResult = JSON.parse(cliOut)
const stateAfter = new JobStore({ root: BOOK }).state()
const eventsAfter = jobStatus({ root: BOOK }).events
const resumeNoop = eventsAfter.filter((event) => event.type === 'resume_noop').length

// 清理回执
const tmpDirs = fs.readdirSync(WT).filter((name) => name.startsWith('.tmp-'))
for (const dir of tmpDirs) fs.rmSync(path.join(WT, dir), { recursive: true, force: true })
const cleanup = { removed: tmpDirs, remaining: fs.readdirSync(WT).filter((name) => name.startsWith('.tmp-')) }
fs.writeFileSync(path.join(WT, '.dsh/cleanup-receipt.json'), JSON.stringify({ at: new Date().toISOString(), ...cleanup }, null, 2) + '\n')

const evidence = {
  at: new Date().toISOString(),
  finalize_recovery: recoveryReport,
  idempotent_rerun: {
    cli_status: cliResult.status,
    same_job: cliResult.job_id === stateBefore.job_id,
    hash_before: hashBefore,
    hash_after: deliverableHash(stateAfter.deliverable),
    hash_stable: hashBefore !== null && hashBefore === deliverableHash(stateAfter.deliverable),
    updated_at_unchanged: updatedBefore === stateAfter.updated_at,
    resume_noop_events: resumeNoop,
    events_added: eventsAfter.length - eventsBefore,
  },
  cleanup,
  degraded: {
    memory: stateAfter.memory_state ?? null,
    chime: stateAfter.chime_state ?? null,
    note: 'OpenViking/提示音失败只写 DEGRADED，不改变 review.ok；chime 当前未挂载（P0 记录）',
  },
  ok: recoveryReport.ok === true
    && cliResult.status === 'COMPLETED'
    && cliResult.job_id === stateBefore.job_id
    && hashBefore !== null && hashBefore === deliverableHash(stateAfter.deliverable)
    && resumeNoop >= 1
    && cleanup.remaining.length === 0,
}
fs.writeFileSync(path.join(HERE, 'p11.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify({ ok: evidence.ok, finalize_recovery: recoveryReport.ok, idempotent: evidence.idempotent_rerun, cleanup, degraded: evidence.degraded }, null, 1))
process.exit(evidence.ok ? 0 : 1)
