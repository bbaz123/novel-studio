#!/usr/bin/env node
/**
 * P0 附加能力探测（本会话真实执行，零模型调用）。
 * 输出 .dsh/evidence/T-P0/probe.json，逐能力给出可复核证据。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const OUT = path.join(HERE, 'probe.json')
const TMP = path.join(HERE, 'tmp')
fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(TMP, { recursive: true })

const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href)
const core = await mod('ai/one-click-book/core.mjs')
const { runJob } = await mod('ai/one-click-book/job.mjs')
const { createEgressGuard } = await mod('ai/one-click-book/egress.mjs')
const { signChain, verifyAnchor } = await mod('ai/one-click-book/attest.mjs')

const result = { at: new Date().toISOString(), repo: REPO, head: null, capabilities: {}, plugins: {} }
result.head = (await import('node:child_process')).execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim()

// ── contract.schema_validator：迷你 JSON Schema 校验器在生产路径 ──────────────
{
  const errorsOk = core.validateContract('task-contract', { schema_version: '1.0.0', plan_id: 'plan-ad9f75c12fbb', acceptance: core.PLAN_ACCEPTANCE })
  const errorsBad = core.validateContract('chapter-contract', { schema_version: '1.0.0', id: '01', title: 't', goal: 'g', must_include: ['x'], source_refs: [], word_range: [1, 2] })
  result.capabilities['contract.schema_validator'] = {
    verdict: errorsOk.length === 0 && errorsBad.length > 0 ? 'PASS' : 'FAIL',
    valid_contract_errors: errorsOk,
    invalid_contract_errors: errorsBad,
    plan_acceptance_count: core.PLAN_ACCEPTANCE.length,
  }
}

// ── network.egress_deny_default：产品层出口守卫 ──────────────────────────────
{
  const guard = createEgressGuard({ allowlist: [] })
  let denyCode = null
  try { guard.check('https://example.com/x') } catch (error) { denyCode = error.code }
  const loopback = guard.check('http://127.0.0.1:3737/api/health')
  const allowGuard = createEgressGuard({ allowlist: ['api.example.com'] })
  const allowed = allowGuard.check('https://api.example.com/x')
  result.capabilities['network.egress_deny_default'] = {
    verdict: denyCode === 'EGRESS_DENIED' && loopback && allowed ? 'PASS' : 'FAIL',
    deny_code: denyCode,
    loopback_allowed: loopback,
    allowlisted_allowed: allowed,
    summary: guard.summary(),
  }
}

// ── evidence.tamper_evident：Ed25519 证据链与锚点 ────────────────────────────
{
  const keyDir = path.join(TMP, 'keys')
  let chain = []
  chain = core.appendEvidence(chain, { stage: 'A', verdict: 'PASS' })
  chain = core.appendEvidence(chain, { stage: 'B', verdict: 'PASS' })
  const anchor = signChain({ chain, keyDir, meta: { job_id: 'p0', artifact_root_sha256: core.sha256('x') } })
  const ok = verifyAnchor({ anchor, chain })
  const tampered = verifyAnchor({ anchor, chain: chain.map((entry) => ({ ...entry, verdict: 'FAIL' })) })
  result.capabilities['evidence.tamper_evident'] = {
    verdict: ok.ok === true && tampered.ok === false ? 'PASS' : 'FAIL',
    verify_ok: ok.ok,
    tampered_rejected: tampered.ok === false,
    chain_head: anchor.chain_head ?? null,
  }
}

// ── secrets.broker_or_read_block：禁止路径与凭据内容在 ingest 即阻断 ──────────
{
  const dir = path.join(TMP, 'cred-probe')
  fs.mkdirSync(dir, { recursive: true })
  const envFile = path.join(dir, '.env')
  fs.writeFileSync(envFile, 'A=1\n')
  const leaky = path.join(dir, 'leaky.md')
  fs.writeFileSync(leaky, `# 泄漏\n\n配置里写着 ${['AK', 'IA'].join('')}ABCDEFGHIJKLMNOP。\n`)
  const r1 = runJob({ root: path.join(dir, 'b1'), idempotencyKey: 'p0-env', brief: { book_kind: '随笔集', goal: 'g', title: 'T', sources: [envFile] } })
  const r2 = runJob({ root: path.join(dir, 'b2'), idempotencyKey: 'p0-leak', brief: { book_kind: '随笔集', goal: 'g', title: 'T', sources: [leaky] } })
  const wrote = fs.existsSync(path.join(dir, 'b1', 'chapters')) || fs.existsSync(path.join(dir, 'b2', 'chapters'))
  result.capabilities['secrets.broker_or_read_block'] = {
    verdict: r1.status === 'BLOCKED' && r1.state.blocked_reason === 'FORBIDDEN_SOURCE_PATH' && r2.status === 'BLOCKED' && r2.state.blocked_reason === 'CREDENTIAL_IN_SOURCE' && !wrote ? 'PASS' : 'FAIL',
    forbidden_path: { status: r1.status, reason: r1.state.blocked_reason },
    credential_content: { status: r2.status, reason: r2.state.blocked_reason },
    chapters_written: wrote,
  }
}

// ── 已交付书稿的产物与账本（供 P4-P7 复核）──────────────────────────────────
{
  const book = path.join(REPO, 'book-project')
  const state = core.readJson(path.join(book, '.job/state.json'))
  const files = ['sources/normalized/source.txt', 'manifest/source-manifest.json', 'manifest/chapter-manifest.json', 'book-bible.json', 'outline/outline.md', 'review/full-book-report.json', 'review/style-traceability.json', 'manifest/deliverable-manifest.json', 'reports/eight-part-report.json']
  result.book = {
    status: state.status,
    job_id: state.job_id,
    idempotency_key: state.idempotency_key,
    stage_history: state.stage_history,
    files: Object.fromEntries(files.map((rel) => [rel, fs.existsSync(path.join(book, rel))])),
    chapters: fs.readdirSync(path.join(book, 'chapters')).sort(),
    export_formats: fs.readdirSync(path.join(book, 'export')).sort(),
    ledger_counts: Object.fromEntries(['facts', 'terminology', 'timeline', 'foreshadow'].map((name) => [name, fs.readFileSync(path.join(book, `ledgers/${name}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).length])),
    evidence_chain_ok: core.verifyEvidenceChain(core.readJson(path.join(book, '.job/evidence.json')).chain).ok,
  }
}

// ── 四类导出产物的真实头部 ──────────────────────────────────────────────────
{
  const book = path.join(REPO, 'book-project')
  const head = (rel, n = 5) => fs.readFileSync(path.join(book, rel)).subarray(0, n).toString('latin1')
  result.exports = {
    'export/book.docx': { head: head('export/book.docx', 2), zip: head('export/book.docx', 2) === 'PK' },
    'export/book.epub': { head: head('export/book.epub', 2), zip: head('export/book.epub', 2) === 'PK' },
    'export/book.pdf': { head: head('export/book.pdf', 5), pdf: head('export/book.pdf', 5) === '%PDF-' },
  }
}

// ── 七插件安装面（profile 依赖 + dsh.bundle 字段 + cordis 挂载行）───────────
{
  const prof = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
  const deps = JSON.parse(fs.readFileSync(path.join(prof, 'package.json'), 'utf8')).dependencies ?? {}
  const cordis = fs.readFileSync(path.join(prof, 'cordis.yml'), 'utf8').split('\n')
  const ids = ['dsh-plugin-auto-plan-executor', 'dsh-plugin-verification', 'dsh-plugin-confirmation-resolution', 'dsh-operation-security', 'dsh-self-plugin-manager', 'dsh-openviking-autostart', '@local/dsh-turn-chime']
  for (const id of ids) {
    let pkg = null
    try { pkg = JSON.parse(fs.readFileSync(path.join(prof, 'node_modules', id, 'package.json'), 'utf8')) } catch { /* 未安装 */ }
    const line = cordis.findIndex((row) => row.trim().startsWith('name: ' + id))
    result.plugins[id] = {
      installed: Boolean(deps[id]),
      version: pkg?.version ?? null,
      bundle_field: Boolean(pkg?.dsh && (pkg.dsh.bundle || pkg.dsh.bundlePatch)),
      cordis_line: line >= 0 ? line + 1 : null,
    }
  }
}

fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ ok: true, out: OUT, capabilities: Object.fromEntries(Object.entries(result.capabilities).map(([k, v]) => [k, v.verdict])), book: result.book?.status, exports: result.exports }, null, 1))
