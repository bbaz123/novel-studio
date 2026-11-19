#!/usr/bin/env node
/**
 * P8 Job API 真响应探针（本机 127.0.0.1:3987，服务由本会话后台启动）。
 * 每次运行前重置临时书根，保证可重复；只打本地回环，不触发出口守卫。
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = 3987
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const ROOT = path.join(WT, '.tmp-p8/book')

const brief = JSON.parse(fs.readFileSync(path.join(WT, 'fixtures/ocb/brief.json'), 'utf8'))
brief.sources = [path.join(WT, 'fixtures/ocb/source.md')]

const { runJob } = await import(pathToFileURL(path.join(WT, 'ai/one-click-book/job.mjs')).href)
fs.rmSync(path.join(WT, '.tmp-p8'), { recursive: true, force: true })
const created = runJob({ root: ROOT, idempotencyKey: 'p8-api', brief, approvals: {} })

function call(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: text }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const parse = (result) => {
  try { return { status: result.status, json: JSON.parse(result.body) } } catch { return { status: result.status, text: result.body.slice(0, 300) } }
}

const status = parse(await call('GET', '/api/one-click-book/status'))
const artifacts = parse(await call('GET', '/api/one-click-book/artifacts'))
const jobs = parse(await call('GET', '/api/one-click-book/jobs'))
const pause = parse(await call('POST', '/api/one-click-book/pause'))
const resume = parse(await call('POST', '/api/one-click-book/resume'))
const badApprove = parse(await call('POST', '/api/one-click-book/approve', { kind: 'export', hash: 'deadbeef' }))
const sameJob = parse(await call('POST', '/api/one-click-book/start', { idempotency_key: 'p8-api', brief }))
const missing = parse(await call('POST', '/api/one-click-book/start', { idempotency_key: 'p8-missing', brief: { book_kind: '', goal: '', sources: [] } }))
const cancel = parse(await call('POST', '/api/one-click-book/cancel'))

const sameJobId = sameJob.json?.job_id ?? sameJob.json?.jobId ?? null
const evidence = {
  at: new Date().toISOString(),
  port: PORT,
  created: { status: created.status, job_id: created.jobId },
  endpoints: {
    status: { http: status.status, status: status.json?.job?.status ?? null, job_id: status.json?.job?.job_id ?? null, progress: status.json?.progress ?? null },
    artifacts: { http: artifacts.status, ok: artifacts.json?.ok === true, count: Array.isArray(artifacts.json?.artifacts) ? artifacts.json.artifacts.length : null },
    jobs: { http: jobs.status, keys: Object.keys(jobs.json ?? {}) },
    pause: { http: pause.status, control: pause.json?.control ?? null },
    resume: { http: resume.status, control: resume.json?.control ?? null },
    approve_bad_hash: { http: badApprove.status, code: badApprove.json?.code ?? null },
    same_key_start: { http: sameJob.status, job_id: sameJobId, status: sameJob.json?.status ?? null },
    start_missing_inputs_while_job_active: { http: missing.status, code: missing.json?.code ?? null },
    cancel: { http: cancel.status, control: cancel.json?.control ?? null },
  },
  ui: {
    script_exists: fs.existsSync(path.join(REPO, 'public/one-click-book.js')),
    script_has_toggle: fs.readFileSync(path.join(REPO, 'public/one-click-book.js'), 'utf8').includes('一键成书'),
    index_includes: fs.readFileSync(path.join(REPO, 'public/index.html'), 'utf8').includes('one-click-book.js'),
  },
  ok: status.status === 200 && status.json?.job?.status === 'EXEMPLAR_REVIEW'
    && artifacts.status === 200 && artifacts.json?.ok === true
    && jobs.status === 200
    && pause.json?.control?.paused === true && pause.json?.control?.cancelled === false
    && resume.json?.control?.paused === false
    && badApprove.status === 409 && badApprove.json?.code === 'APPROVAL_HASH_MISMATCH'
    && sameJobId === created.jobId && sameJob.json?.status === 'EXEMPLAR_REVIEW'
    && missing.status === 409 && missing.json?.code === 'JOB_ACTIVE'
    && cancel.json?.control?.cancelled === true,
}
fs.writeFileSync(path.join(HERE, 'p8.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 1))
process.exit(evidence.ok ? 0 : 1)
