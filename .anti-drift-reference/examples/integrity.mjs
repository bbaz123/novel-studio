import { createHash, randomUUID } from 'node:crypto';

// Standalone reference module; these are not existing novel-studio APIs.
export class IntegrityError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'IntegrityError';
    this.code = code;
    this.details = details;
  }
}

function requireValue(condition, code, details) {
  if (!condition) throw new IntegrityError(code, details);
}

function stable(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  requireValue(value && Object.getPrototypeOf(value) === Object.prototype,
    'INVALID_SERIALIZABLE_VALUE');
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

export const hashText = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const hashValue = value => hashText(stable(value));

export function assembleContext({ required = [], optional = [], characterBudget,
  header = '', footer = '' }) {
  requireValue(Number.isSafeInteger(characterBudget) && characterBudget > 0,
    'INVALID_CONTEXT_BUDGET');
  requireValue(typeof header === 'string' && typeof footer === 'string', 'INVALID_WRAPPER');
  const ids = new Set();
  for (const item of [...required, ...optional]) {
    requireValue(typeof item.id === 'string' && /^[\w.:-]+$/.test(item.id), 'INVALID_ITEM_ID');
    requireValue(!ids.has(item.id), 'DUPLICATE_ITEM_ID', { id: item.id });
    requireValue(typeof item.text === 'string' && item.text.trim().length > 0,
      'EMPTY_CONTEXT_ITEM', { id: item.id });
    ids.add(item.id);
  }
  const render = items => [header, ...items.map(x => `[${x.id}]\n${x.text}`), footer]
    .filter(Boolean).join('\n\n');
  const selected = [...required];
  const minimum = render(selected);
  requireValue(minimum.length <= characterBudget, 'REQUIRED_CONTEXT_OVERFLOW', {
    budget: characterBudget, required: minimum.length, ids: required.map(x => x.id),
  });
  const omitted = [];
  for (const item of optional) {
    if (render([...selected, item]).length <= characterBudget) selected.push(item);
    else omitted.push({ id: item.id, reason: 'optional_budget_exceeded' });
  }
  const prompt = render(selected);
  return {
    prompt,
    contextHash: hashText(prompt),
    manifest: {
      unit: 'utf16_code_units', budget: characterBudget, used: prompt.length,
      requiredIds: required.map(x => x.id), includedIds: selected.map(x => x.id), omitted,
    },
  };
}

export function revisionBinding(snapshot) {
  const { chapterId, text, contextHash, stateRevision, contractRevision } = snapshot;
  requireValue(typeof chapterId === 'string' && chapterId.length > 0, 'INVALID_CHAPTER_ID');
  requireValue(typeof text === 'string' && text.trim().length > 0, 'EMPTY_DRAFT');
  requireValue(typeof contextHash === 'string' && /^[a-f0-9]{64}$/.test(contextHash),
    'INVALID_CONTEXT_HASH');
  requireValue(Number.isSafeInteger(stateRevision) && stateRevision >= 0, 'INVALID_STATE_REVISION');
  requireValue(typeof contractRevision === 'string' && contractRevision.length > 0,
    'INVALID_CONTRACT_REVISION');
  return hashValue({ chapterId, textHash: hashText(text), contextHash, stateRevision, contractRevision });
}

export const DEFAULT_GATES = Object.freeze(['hard_constraints', 'continuity', 'quality', 'intra_chapter']);

// Gate adapters are trusted server code. A model cannot issue a ticket itself.
export function gateReport(snapshot, name, status, findings = []) {
  requireValue(['pass', 'fail', 'unknown'].includes(status), 'INVALID_GATE_STATUS');
  return { name, status, findings, binding: revisionBinding(snapshot) };
}

const skippedReport = r => Boolean(r.skipped || r.skipped_reason || r.error || r.parse_error);
const blockingFindings = r => Array.isArray(r.findings) && r.findings.some(f =>
  f.blocking === true || ['blocking', 'critical', 'major', 'error'].includes(f.severity));

export class ValidationRegistry {
  #tickets = new Map();
  issue(snapshot, reports, requiredGates = DEFAULT_GATES) {
    const binding = revisionBinding(snapshot);
    requireValue(requiredGates.length > 0 && new Set(requiredGates).size === requiredGates.length,
      'INVALID_GATE_SET');
    requireValue(reports.length === requiredGates.length, 'INCOMPLETE_GATE_SET');
    for (const name of requiredGates) {
      const matches = reports.filter(x => x.name === name);
      requireValue(matches.length === 1, 'MISSING_OR_DUPLICATE_GATE', { name });
      requireValue(matches[0].binding === binding, 'STALE_GATE_REPORT', { name });
      requireValue(matches[0].status === 'pass' && !skippedReport(matches[0])
        && Array.isArray(matches[0].findings) && !blockingFindings(matches[0]),
      'GATE_NOT_PASSED', { name });
    }
    const id = randomUUID();
    this.#tickets.set(id, { binding, gates: [...requiredGates] });
    return { id, binding };
  }
  assertCurrent(ticket, snapshot, requiredGates = DEFAULT_GATES) {
    const stored = this.#tickets.get(ticket?.id);
    requireValue(stored && stored.binding === ticket.binding, 'UNTRUSTED_TICKET');
    requireValue(stored.binding === revisionBinding(snapshot), 'STALE_VALIDATION');
    requireValue(requiredGates.every(name => stored.gates.includes(name)), 'INCOMPLETE_GATE_SET');
  }
}

export function validEvidence(text, evidence) {
  if (!evidence || evidence.textHash !== hashText(text)) return false;
  const { start, end, quote } = evidence;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && end > start && end <= text.length
    && typeof quote === 'string' && text.slice(start, end) === quote;
}

const SENSITIVE_PREDICATES = new Set(['identity', 'world_rule', 'death', 'resurrection', 'knowledge']);
export const proposalKey = p => `${p.kind}:${p.subjectId}:${p.predicate}`;

export function parseProposalPayload(raw) {
  requireValue(typeof raw === 'string' && raw.length <= 200_000, 'INVALID_PROPOSAL_PAYLOAD');
  let payload;
  try { payload = JSON.parse(raw); }
  catch { throw new IntegrityError('PROPOSAL_JSON_INVALID'); }
  requireValue(payload && !Array.isArray(payload) && typeof payload === 'object'
    && Object.keys(payload).length === 1 && Array.isArray(payload.proposals)
    && payload.proposals.length <= 24, 'PROPOSAL_SCHEMA_INVALID');
  const allowed = new Set(['id', 'kind', 'subjectId', 'predicate', 'value', 'evidence']);
  const ids = new Set();
  for (const p of payload.proposals) {
    requireValue(p && !Array.isArray(p) && typeof p === 'object'
      && Object.keys(p).length === allowed.size && Object.keys(p).every(k => allowed.has(k)),
    'PROPOSAL_SCHEMA_INVALID');
    requireValue(typeof p.id === 'string' && p.id.length > 0 && !ids.has(p.id)
      && ['fact', 'event'].includes(p.kind)
      && typeof p.subjectId === 'string' && /^[\w.-]+$/.test(p.subjectId)
      && typeof p.predicate === 'string' && /^[\w.-]+$/.test(p.predicate)
      && typeof p.value === 'string' && p.value.length > 0 && p.value.length <= 4000,
    'PROPOSAL_SCHEMA_INVALID');
    ids.add(p.id);
    const e = p.evidence;
    requireValue(e && !Array.isArray(e) && typeof e === 'object'
      && Object.keys(e).length === 4
      && ['start', 'end', 'quote', 'textHash'].every(k => Object.hasOwn(e, k))
      && Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end)
      && e.start >= 0 && e.end > e.start && typeof e.quote === 'string' && e.quote.length > 0
      && typeof e.textHash === 'string' && /^[a-f0-9]{64}$/.test(e.textHash),
    'PROPOSAL_SCHEMA_INVALID');
  }
  return payload.proposals;
}

// verify() must independently classify risk and validate meaning; default denies.
// Matching an excerpt proves provenance only, not its semantic truth.
export function planProposals({ text, proposals, authorizedKeys = [], canon = new Map(),
  verify = () => ({ verified: false, risk: 'unknown' }) }) {
  const authorized = new Set(authorizedKeys);
  const autoApply = [];
  const review = [];
  const seen = new Set();
  const batch = new Map(canon);
  for (const p of proposals) {
    let reason = null;
    const key = proposalKey(p);
    if (!p.id || seen.has(p.id)) reason = 'invalid_or_duplicate_id';
    seen.add(p.id);
    if (!['fact', 'event'].includes(p.kind)
      || typeof p.subjectId !== 'string' || !p.subjectId
      || typeof p.predicate !== 'string' || !p.predicate
      || typeof p.value !== 'string' || !p.value) reason = 'invalid_schema';
    else if (!validEvidence(text, p.evidence)) reason = 'invalid_evidence';
    else if (SENSITIVE_PREDICATES.has(p.predicate)) reason = 'sensitive_change';
    else if (!authorized.has(key)) reason = 'not_preauthorized';
    if (!reason) {
      const verdict = verify(p, { text, canon: new Map(batch) });
      if (!verdict || verdict.verified !== true || verdict.risk !== 'low') reason = 'unverified_meaning';
    }
    if (!reason && p.kind === 'fact' && batch.has(key) && batch.get(key) !== p.value) {
      reason = 'canon_conflict';
    }
    if (reason) review.push({ proposal: p, reason });
    else {
      autoApply.push(structuredClone(p));
      if (p.kind === 'fact') batch.set(key, p.value);
    }
  }
  return { textHash: hashText(text), autoApply, review };
}

// Events must come from a validated extractor or deterministic fixture.
// This detects transition conflicts; it cannot discover missing/unextracted events.
export function checkEventOrder({ text, initial = {}, events, authorizedReopens = [] }) {
  const tasks = new Map(Object.entries(initial));
  const findings = [];
  let previousOffset = -1;
  const transitions = {
    unseen: new Set(['waiting', 'completed']),
    waiting: new Set(['waiting', 'completed']),
    completed: new Set(['completed', 'reopened']),
    reopened: new Set(['waiting', 'completed']),
  };
  for (const event of events) {
    if (!validEvidence(text, event.evidence) || typeof event.taskId !== 'string' || !event.taskId) {
      findings.push({ code: 'INVALID_EVENT_EVIDENCE' });
      continue;
    }
    if (event.evidence.start < previousOffset) findings.push({ code: 'UNORDERED_EVENTS' });
    previousOffset = event.evidence.start;
    const before = tasks.get(event.taskId) ?? 'unseen';
    if (!transitions[before]?.has(event.state)) {
      findings.push({ code: 'ILLEGAL_TASK_TRANSITION', taskId: event.taskId, before, after: event.state });
    } else if (event.state === 'reopened'
      && !authorizedReopens.includes(`${event.taskId}:${event.evidence.start}`)) {
      findings.push({ code: 'UNAUTHORIZED_TASK_REOPEN', taskId: event.taskId });
    } else tasks.set(event.taskId, event.state);
  }
  return { status: findings.length ? 'fail' : 'pass', findings, tasks: Object.fromEntries(tasks) };
}

// Demonstration store: atomic only inside this process. Production needs a DB
// transaction, revision compare-and-swap, unique chapter key and durable audit log.
export class MemoryStoryStore {
  #state = { revision: 0, nextChapter: 1, canon: new Map(), events: [], chapters: new Map() };
  snapshot() {
    return structuredClone(this.#state);
  }
  commit({ number, snapshot, ticket, registry, plan }) {
    const existing = this.#state.chapters.get(snapshot.chapterId);
    if (existing) {
      requireValue(existing.binding === revisionBinding(snapshot), 'IDEMPOTENCY_CONFLICT');
      return structuredClone(existing);
    }
    requireValue(number === this.#state.nextChapter, 'CHAPTER_BARRIER');
    requireValue(snapshot.stateRevision === this.#state.revision, 'STATE_REVISION_CONFLICT');
    registry.assertCurrent(ticket, snapshot);
    requireValue(plan.textHash === hashText(snapshot.text), 'STALE_PROPOSALS');
    requireValue(plan.review.length === 0, 'PENDING_REVIEW');
    const next = structuredClone(this.#state);
    for (const p of plan.autoApply) {
      if (p.kind === 'fact') next.canon.set(proposalKey(p), p.value);
      else next.events.push(structuredClone(p));
    }
    next.revision += 1;
    next.nextChapter += 1;
    const receipt = { chapterId: snapshot.chapterId, number, text: snapshot.text,
      textHash: hashText(snapshot.text), binding: revisionBinding(snapshot), stateRevision: next.revision };
    next.chapters.set(snapshot.chapterId, receipt);
    this.#state = next;
    return structuredClone(receipt);
  }
}

const TRANSITIONS = {
  START: ['CONTEXT'], CONTEXT: ['PROSE'], PROSE: ['VALIDATE'],
  VALIDATE: ['REPAIR', 'PROPOSALS', 'PAUSED'], REPAIR: ['VALIDATE', 'PAUSED'],
  PROPOSALS: ['COMMIT', 'PAUSED'], COMMIT: ['COMMITTED'],
};

export class ChapterRunner {
  #busy = false;
  #pendingChapter = null;
  constructor({ store = new MemoryStoryStore(), registry = new ValidationRegistry() } = {}) {
    this.store = store;
    this.registry = registry;
  }
  async run({ chapterId, number, contractRevision, contextInput, generate, gates, extract,
    repair, maxRepairs = 1, authorizedKeys = [], verifyProposal }) {
    requireValue(!this.#busy, 'RUN_ALREADY_ACTIVE');
    requireValue(!this.#pendingChapter || this.#pendingChapter === chapterId, 'PENDING_CHAPTER_BARRIER');
    requireValue(Number.isSafeInteger(maxRepairs) && maxRepairs >= 0 && maxRepairs <= 3,
      'INVALID_REPAIR_LIMIT');
    requireValue(DEFAULT_GATES.every(name => typeof gates[name] === 'function'), 'MISSING_GATE_ADAPTER');
    this.#busy = true;
    const trace = ['START'];
    let state = 'START';
    const move = next => {
      requireValue(TRANSITIONS[state]?.includes(next), 'INVALID_PIPELINE_TRANSITION', { state, next });
      state = next;
      trace.push(next);
    };
    const pause = (reason, details = {}) => {
      this.#pendingChapter = chapterId;
      move('PAUSED');
      return { status: 'paused', reason, trace, ...details };
    };
    try {
      const before = this.store.snapshot();
      requireValue(number === before.nextChapter, 'CHAPTER_BARRIER');
      move('CONTEXT');
      const context = assembleContext(typeof contextInput === 'function'
        ? await contextInput(structuredClone(before)) : contextInput);
      move('PROSE');
      const output = await generate({ context, before: structuredClone(before) });
      requireValue(output?.finishReason === 'stop', 'INCOMPLETE_GENERATION');
      let snapshot = { chapterId, text: output.text, contextHash: context.contextHash,
        stateRevision: before.revision, contractRevision };
      revisionBinding(snapshot);
      move('VALIDATE');
      let reports;
      let repairs = 0;
      for (;;) {
        reports = await Promise.all(DEFAULT_GATES.map(async name => {
          const result = await gates[name](structuredClone(snapshot));
          requireValue(result.name === name && result.binding === revisionBinding(snapshot),
            'STALE_GATE_REPORT', { name });
          return result;
        }));
        if (reports.some(r => !['pass', 'fail'].includes(r.status) || skippedReport(r))) {
          return pause('GATE_UNCHECKED', { reports });
        }
        if (reports.some(r => r.status === 'pass' && blockingFindings(r))) {
          return pause('INCONSISTENT_GATE_REPORT', { reports });
        }
        if (reports.every(r => r.status === 'pass')) break;
        if (!repair || repairs >= maxRepairs) return pause('GATE_NOT_PASSED', { reports });
        move('REPAIR');
        const revised = await repair({ snapshot: structuredClone(snapshot), reports, attempt: ++repairs });
        if (revised?.finishReason !== 'stop') return pause('INCOMPLETE_REPAIR');
        snapshot = { ...snapshot, text: revised.text };
        revisionBinding(snapshot);
        move('VALIDATE');
      }
      const ticket = this.registry.issue(snapshot, reports);
      move('PROPOSALS');
      const proposals = parseProposalPayload(await extract(structuredClone(snapshot)));
      const plan = planProposals({ text: snapshot.text, proposals, authorizedKeys,
        canon: before.canon, verify: verifyProposal });
      if (plan.review.length) return pause('PENDING_REVIEW', { review: plan.review });
      move('COMMIT');
      const receipt = this.store.commit({ number, snapshot, ticket, registry: this.registry, plan });
      move('COMMITTED');
      this.#pendingChapter = null;
      return { status: 'committed', receipt, manifest: context.manifest, trace };
    } catch (error) {
      this.#pendingChapter = chapterId;
      return { status: 'paused', reason: error.code ?? 'ADAPTER_ERROR', trace: [...trace, 'PAUSED'] };
    } finally {
      this.#busy = false;
    }
  }
}
