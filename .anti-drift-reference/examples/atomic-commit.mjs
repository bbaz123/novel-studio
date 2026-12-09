import { createHash } from 'node:crypto';

/**
 * Reference orchestration only: all durable adapters below MUST be synchronous
 * writes to the SAME database/transaction. Model calls and external I/O happen
 * before this function. Rejecting a Promise cannot undo external side effects
 * already started by a misbehaving adapter; never treat it as that guarantee.
 * Production: reuse server.js withTx, proposal/temporal primitives, ocb_steps
 * and projection_outbox. The fixture_* tables in the tests are not a schema
 * migration and must never become a second production fact store.
 */
export class AtomicCommitError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'AtomicCommitError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new AtomicCommitError(code, message); };
const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const requiredAdapters = [
  'withTx', 'loadReceipt', 'readHead', 'validateGates', 'authorizeProposals',
  'compareAndSwap', 'writeChapter', 'applyProposals', 'advanceCursor',
  'enqueueOutbox', 'saveReceipt',
];

function assertSyncFunction(name, fn) {
  if (typeof fn !== 'function') fail('ADAPTER_MISSING', name);
  if (/Async|Generator/.test(fn.constructor?.name || '')) {
    fail('ASYNC_ADAPTER_FORBIDDEN', name);
  }
}

function callSync(name, fn, ...args) {
  const result = fn(...args);
  if (result && typeof result.then === 'function') {
    // Observe a rejected Promise to avoid an unhandled rejection. Do not await it.
    Promise.resolve(result).catch(() => {});
    fail('ASYNC_ADAPTER_FORBIDDEN', `${name} returned a Promise/thenable`);
  }
  return result;
}

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  fail('COMMAND_NOT_JSON', 'Only finite, plain JSON values are accepted');
}

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function validVersion(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateCommand(c) {
  for (const key of ['key', 'runId', 'consentDigest', 'text']) {
    if (typeof c[key] !== 'string' || !c[key].trim()) fail('COMMAND_INVALID', key);
  }
  for (const key of ['workId', 'chapterId']) {
    if (!Number.isSafeInteger(c[key]) || c[key] <= 0) fail('COMMAND_INVALID', key);
  }
  for (const key of ['revision', 'stateVersion', 'cursor']) {
    if (!validVersion(c.expected?.[key])) fail('COMMAND_INVALID', `expected.${key}`);
  }
  if (!validVersion(c.nextCursor) || c.nextCursor !== c.expected.cursor + 1) fail('CURSOR_NOT_NEXT');
  if (!Array.isArray(c.proposals)) fail('COMMAND_INVALID', 'proposals');
  const ids = new Set();
  for (const p of c.proposals) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id)) {
      fail('PROPOSAL_INVALID', 'Proposal IDs must be unique nonempty strings');
    }
    ids.add(p.id);
  }
}

/**
 * command: {key, runId, workId, chapterId, consentDigest, text, gateReceipt,
 *   expected:{revision,stateVersion,cursor}, nextCursor, proposals:[{id,...}]}
 * validateGates must verify final text hash AND current rule/canon versions.
 * authorizeProposals must read persisted run consent, returning allowed IDs;
 * never authorize from client booleans or model confidence. It must throw when
 * required state cannot advance with the currently authorized subset.
 * It must also compare each proposal's payload hash, text hash and source-state
 * version with the persisted approved proposal, or load authoritative payloads
 * by ID. Matching an approved ID alone does not authorize substituted contents.
 * compareAndSwap/advanceCursor return an affected-row count; both must be 1.
 * withTx must COMMIT only on synchronous success and ROLLBACK on every throw.
 */
export function commitChapterAtomically(command, deps) {
  for (const name of requiredAdapters) assertSyncFunction(name, deps[name]);
  if (deps.afterCommit !== undefined) assertSyncFunction('afterCommit', deps.afterCommit);
  const json = canonical(command);
  const c = freezeDeep(JSON.parse(json));
  validateCommand(c);
  const digest = hash(`novel-atomic-commit-v1\n${json}`);
  const invoke = (name, ...args) => callSync(name, deps[name], ...args);
  let transactionBodyFinished = false;
  const outcome = invoke('withTx', () => {
    const previous = invoke('loadReceipt', c.key);
    if (previous) {
      if (previous.digest !== digest) fail('IDEMPOTENCY_CONFLICT', c.key);
      transactionBodyFinished = true;
      return { receipt: previous, replayed: true };
    }
    const head = invoke('readHead', c);
    for (const key of ['revision', 'stateVersion', 'cursor']) {
      if (!head || head[key] !== c.expected[key]) fail('STALE_STATE', key);
    }
    if (invoke('validateGates', c) !== true) fail('GATE_NOT_PASS');
    const allowedIds = invoke('authorizeProposals', c);
    if (!Array.isArray(allowedIds) || new Set(allowedIds).size !== allowedIds.length) {
      fail('AUTHORIZATION_INVALID');
    }
    const proposed = new Map(c.proposals.map((p) => [p.id, p]));
    if (allowedIds.some((id) => !proposed.has(id))) fail('AUTHORIZATION_INVALID');
    // The command contains all facts required for this chapter to advance.
    // Explicitly rejected or non-factual annotations must be resolved before it.
    if (allowedIds.length !== c.proposals.length) fail('PROPOSALS_PENDING_REVIEW');
    const selected = allowedIds.map((id) => proposed.get(id));
    if (invoke('compareAndSwap', c) !== 1) fail('CAS_CONFLICT');
    invoke('writeChapter', c);
    // All required changes are now authorized; apply them incrementally.
    invoke('applyProposals', c, selected);
    if (invoke('advanceCursor', c) !== 1) fail('CURSOR_CONFLICT');
    invoke('enqueueOutbox', c);
    const receipt = freezeDeep({
      key: c.key, digest, runId: c.runId, workId: c.workId,
      chapterId: c.chapterId, textHash: hash(c.text),
      appliedProposalIds: allowedIds.slice(), head: invoke('readHead', c),
    });
    invoke('saveReceipt', receipt);
    transactionBodyFinished = true;
    return { receipt, replayed: false };
  });
  if (!transactionBodyFinished || !outcome?.receipt) fail('TRANSACTION_CONTRACT_BROKEN');
  // The durable outbox owns retry. Notification is a post-commit optimization.
  let notification = { status: outcome.replayed ? 'not_repeated' : 'pending' };
  if (!outcome.replayed && deps.afterCommit) {
    try {
      invoke('afterCommit', outcome.receipt);
      notification = { status: 'sent' };
    } catch (error) {
      notification = {
        status: 'deferred', code: String(error?.code || 'NOTIFY_FAILED'),
        message: String(error?.message || error),
      };
    }
  }
  return { committed: true, ...outcome, notification };
}
