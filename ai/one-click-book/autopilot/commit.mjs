/**
 * 章节原子提交编排（anti-drift P0-3 的可执行契约）。
 *
 * 为什么需要这一层：改造前的顺序是「先 settle 提案（事务 A）→ 再 commit 正文（事务 B）」。
 * 两个事务之间崩溃，就会留下"正典说某件事发生了、正文里却没有"或者反过来的状态；
 * 而状态提案一旦进了正典，后续章节会把它当成事实继续写下去——漂移从这里开始。
 *
 * 这里的纪律（每条都对应一种失效模式）：
 *   ① 一切持久化适配器必须是**同步写、同一个连接/同一个事务**。在同步 `withTx` 里 `await`
 *      会提前返回、让事务在异步续体里"看起来提交了"——所以异步适配器在进入事务前就被拒绝。
 *   ② 回执先查后写：同 key 同 digest → 回放（不二次写入）；同 key 不同 digest → 冲突。
 *      绝不能用旧回执掩盖新内容。
 *   ③ 事务内重读章节版本做 CAS：并发作者编辑/另一个运行必须让本次提交失败，而不是覆盖。
 *   ④ 正文、获授权状态、章节游标、回执**一起**成功或一起回滚。任一适配器返回的数量不符
 *      （CAS=0、游标=0、guard_failed 非空、应用数与授权数不等）都抛错 → 整轮回滚。
 *   ⑤ 通知/索引是**提交后**的优化，失败只记为 deferred；数据库里的回执才是唯一凭据。
 *
 * 本模块不碰 SQL：SQL 由 server.js 用既有原语（withTx / settleProposalsInTx /
 * saveChapterVersion / ocb_commits）提供。这样离线测试能换夹具，生产路径却只有一份编排。
 */
import { createHash } from 'node:crypto'

export class CommitError extends Error {
  constructor(code, message = code, detail = null) {
    super(message)
    this.name = 'CommitError'
    this.code = code
    this.detail = detail
  }
}

const fail = (code, message, detail) => { throw new CommitError(code, message, detail) }
const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex')

/** 只能提交有限、纯 JSON 值：字符串/布尔/数字/数组/纯对象。 */
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  }
  fail('COMMAND_NOT_JSON', '提交命令只接受纯 JSON 值')
}

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child)
    Object.freeze(value)
  }
  return value
}

const REQUIRED_ADAPTERS = [
  'withTx', 'loadReceipt', 'saveReceipt', 'readChapterHead', 'validateGates',
  'authorizeProposals', 'writeChapter', 'applyProposals', 'advanceCursor',
]
// 注意这里**没有** `enqueueOutbox`：投影 outbox 由 `writeChapter` 适配器在同一个事务里入队
// （生产是 server.js 里的 `enqueueProjectionInTx`）。少一层适配器，就少一次"忘了在同事务里写"
// 的机会——但适配器的实现者必须知道这个约定，所以生产注释里也重复写了一遍。

function assertSyncAdapter(name, fn) {
  if (typeof fn !== 'function') fail('ADAPTER_MISSING', `缺少适配器：${name}`)
  // AsyncFunction / GeneratorFunction 一律在入口拒绝：同步事务里不允许有 await 的可能。
  if (/Async|Generator/.test(fn.constructor?.name || '')) fail('ASYNC_ADAPTER_FORBIDDEN', `适配器必须是同步函数：${name}`)
}

function callSync(name, fn, ...args) {
  const result = fn(...args)
  if (result && typeof result.then === 'function') {
    // 观察 rejected Promise 避免 unhandled rejection，但**不 await**：事务已结束，异步续体不可能再回滚。
    Promise.resolve(result).catch(() => {})
    fail('ASYNC_ADAPTER_FORBIDDEN', `适配器返回了 Promise：${name}`)
  }
  return result
}

function validSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function validateCommand(c) {
  for (const key of ['key', 'run_id']) {
    if (typeof c[key] !== 'string' || !c[key].trim()) fail('COMMAND_INVALID', `${key} 必填`)
  }
  for (const key of ['work_id', 'chapter_id', 'chapter_number']) {
    if (!Number.isSafeInteger(c[key]) || c[key] < 0) fail('COMMAND_INVALID', `${key} 必须是非负整数`)
  }
  if (!c.chapter_id) fail('COMMAND_INVALID', 'chapter_id 必须 > 0')
  // 游标 CAS 的期望旧值：没有它，`advanceCursor` 就只能"无条件 +1"，那不是 CAS。
  if (!Number.isSafeInteger(c.expected_cursor) || c.expected_cursor < 0) {
    fail('COMMAND_INVALID', 'expected_cursor 必须是非负整数（游标 CAS 依据）')
  }
  // 要标记为已应用的草稿。0 = 没有草稿（旧调用方），正整数 = 具体那一份。
  if (!Number.isSafeInteger(c.draft_id) || c.draft_id < 0) {
    fail('COMMAND_INVALID', 'draft_id 必须是非负整数')
  }
  if (!validSha(c.text_sha256)) fail('COMMAND_INVALID', 'text_sha256 必须是服务端算出的 sha256')
  if (!validSha(c.stored_html_sha256)) fail('COMMAND_INVALID', 'stored_html_sha256 必须是服务端算出的 sha256')
  if (c.text_sha256 !== sha256(c.text)) fail('TEXT_HASH_MISMATCH', '提交正文与 text_sha256 不一致')
  const g = c.gates
  if (!g || typeof g !== 'object') fail('GATE_NOT_PASS', '缺少门禁结果')
  if (g.text_sha256 !== c.text_sha256) fail('GATE_TEXT_MISMATCH', '门禁检查的不是这份正文')
  if (g.status !== 'pass') fail('GATE_NOT_PASS', `门禁状态不是 pass：${g.status || 'unknown'}`)
  if (Array.isArray(g.required_checks) && !g.required_checks.length) fail('GATE_CHECKS_INCOMPLETE', '门禁没有声明任何必需检查')
  if (!Array.isArray(c.proposals)) fail('COMMAND_INVALID', 'proposals 必须是数组')
  const ids = new Set()
  for (const p of c.proposals) {
    if (!p || typeof p.id === 'undefined' || p.id === null) fail('PROPOSAL_INVALID', '提案引用缺少 id')
    const key = `${p.type === 'memory' ? 'memory' : 'event'}:${Number(p.id)}`
    if (!Number(p.id)) fail('PROPOSAL_INVALID', '提案 id 必须是正整数')
    if (ids.has(key)) fail('PROPOSAL_INVALID', `提案引用重复：${key}`)
    ids.add(key)
  }
}

/** 回执摘要：只含"这次提交的内容"的可比较身份，不含时间/自增 id。 */
export function commitDigest(command) {
  return sha256(canonical({
    key: command.key,
    run_id: command.run_id,
    chapter_id: command.chapter_id,
    chapter_number: command.chapter_number,
    text_sha256: command.text_sha256,
    stored_html_sha256: command.stored_html_sha256,
    context_id: command.context_id || '',
    context_sha256: command.context_sha256 || '',
    contract_revision: command.contract_revision || '',
    consent_hash: command.consent_hash || '',
    // 草稿与游标也进摘要：回放必须证明"同一份草稿、同一个游标起点"，
    // 否则"同 key 不同内容"的冲突检查会漏掉这两个维度。
    draft_id: Number(command.draft_id) || 0,
    expected_cursor: Number(command.expected_cursor) || 0,
    gate_status: command.gates?.status || '',
    required_checks: [...(command.gates?.required_checks || [])].sort(),
    proposals: [...(command.proposals || [])]
      .map((p) => `${p.type === 'memory' ? 'memory' : 'event'}:${Number(p.id)}`).sort(),
  }))
}

/**
 * 原子提交一章。
 * @param {object} command 见 validateCommand
 * @param {object} deps 同步适配器（见 README/§9.3 的生产适配表）
 */
export function commitChapterAtomically(command, deps) {
  for (const name of REQUIRED_ADAPTERS) assertSyncAdapter(name, deps?.[name])
  if (deps.afterCommit !== undefined) assertSyncAdapter('afterCommit', deps.afterCommit)
  const c = freezeDeep(JSON.parse(canonical(command)))
  validateCommand(c)
  const digest = commitDigest(c)
  const invoke = (name, ...args) => callSync(name, deps[name], ...args)
  let bodyFinished = false
  const outcome = invoke('withTx', () => {
    const previous = invoke('loadReceipt', c.key)
    if (previous) {
      if (previous.digest !== digest) {
        fail('IDEMPOTENCY_CONFLICT', `同一提交键对应不同内容：${c.key}`, { key: c.key })
      }
      bodyFinished = true
      return { receipt: previous, replayed: true }
    }
    const head = invoke('readChapterHead', c)
    if (c.expected && c.expected.content_sha256 && head?.content_sha256 !== c.expected.content_sha256) {
      fail('STALE_CONTENT', '章节正文在本次运行读取之后被改动过：拒绝覆盖', {
        expected: c.expected.content_sha256, actual: head?.content_sha256 || null,
      })
    }
    if (invoke('validateGates', c) !== true) fail('GATE_NOT_PASS', '服务端复核门禁未通过')
    const auth = invoke('authorizeProposals', c)
    const allowed = Array.isArray(auth?.allowed) ? auth.allowed : []
    if (auth?.pending_required) fail('PROPOSALS_PENDING_REVIEW', '本章必要的状态提案尚未获得授权', { pending: auth.pending_required })
    if (allowed.length !== c.proposals.length) {
      fail('PROPOSALS_PENDING_REVIEW', '存在未获授权的状态提案：章节不得先于状态入账', {
        requested: c.proposals.length, allowed: allowed.length,
      })
    }
    const written = invoke('writeChapter', c)
    if (!written || Number(written.version_id) <= 0) fail('CHAPTER_WRITE_FAILED', '正文写入没有返回版本号')
    if (String(written.stored_html_sha256 || '') !== c.stored_html_sha256) {
      fail('STORED_HASH_MISMATCH', '实际保存的 HTML 与审核时的 HTML 不一致')
    }
    const applied = invoke('applyProposals', c, allowed)
    if (Array.isArray(applied?.guard_failed) && applied.guard_failed.length) {
      fail('PROPOSAL_GUARD_FAILED', '提案被护栏拒绝，正文与状态必须一起回滚', { guard_failed: applied.guard_failed })
    }
    const appliedCount = Number(applied?.applied) || 0
    const rejectedCount = Number(applied?.rejected) || 0
    if (appliedCount + rejectedCount !== allowed.length) {
      fail('PROPOSAL_RESULT_INCONSISTENT', '提案处理数与授权数不一致', { applied: appliedCount, rejected: rejectedCount, allowed: allowed.length })
    }
    if (appliedCount !== allowed.length) fail('PROPOSAL_NOT_APPLIED', '有提案未真正应用（不得声称已入账）')
    if (invoke('advanceCursor', c) !== 1) fail('CURSOR_CONFLICT', '章节游标推进失败（版本已变化）')
    const receipt = freezeDeep({
      key: c.key, run_id: c.run_id, chapter_id: c.chapter_id, digest,
      chapter_number: c.chapter_number,
      text_sha256: c.text_sha256, stored_html_sha256: c.stored_html_sha256,
      request_sha256: c.request_sha256 || '', context_sha256: c.context_sha256 || '',
      context_id: c.context_id || '', contract_revision: c.contract_revision || '',
      consent_hash: c.consent_hash || '', gate_status: c.gates.status,
      required_checks: [...(c.gates.required_checks || [])],
      applied_proposals: allowed.map((p) => `${p.type === 'memory' ? 'memory' : 'event'}:${Number(p.id)}`),
      // `detail` 会被**原样持久化**（store.saveCommitReceipt → detail_json），回放时从这里取回
      // version_id。因此它只能放"可重放的派生信息"，不能放时间戳或一次性的运行时句柄。
      // `cas` 如实记录这次有没有做并发版本比较：没有 expected 指纹时是 `not_provided`
      // （旧调用方/离线夹具），不能让读者误以为"每次都校验过"。
      detail: {
        version_id: Number(written.version_id),
        cas: c.expected?.content_sha256 ? 'checked' : 'not_provided',
        cursor: { expected: c.expected_cursor, next: c.expected_cursor + 1 },
        draft_id: c.draft_id || 0,
      },
    })
    invoke('saveReceipt', receipt)
    bodyFinished = true
    return { receipt, replayed: false }
  })
  if (!bodyFinished || !outcome?.receipt) fail('TRANSACTION_CONTRACT_BROKEN', '事务体没有正常结束：拒绝把这次提交当作成功')
  let notification = { status: outcome.replayed ? 'not_repeated' : 'pending' }
  if (!outcome.replayed && typeof deps.afterCommit === 'function') {
    try {
      callSync('afterCommit', deps.afterCommit, outcome.receipt)
      notification = { status: 'sent' }
    } catch (error) {
      // 通知失败不影响"已提交"：回执已经在库，重试由下一次幂等调用或投影任务承担。
      notification = { status: 'deferred', code: String(error?.code || 'NOTIFY_FAILED'), message: String(error?.message || error) }
    }
  }
  return { committed: true, replayed: !!outcome.replayed, receipt: outcome.receipt, notification }
}
