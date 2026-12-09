import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleContext, hashText, revisionBinding, gateReport, DEFAULT_GATES,
  ValidationRegistry, validEvidence, planProposals, proposalKey, parseProposalPayload, checkEventOrder,
  MemoryStoryStore, ChapterRunner,
} from './integrity.mjs';

const snapshot = (text = '检测完成。') => ({ chapterId: 'chapter-1', text,
  contextHash: hashText('core rules'), stateRevision: 0, contractRevision: 'v1' });
const reports = s => DEFAULT_GATES.map(name => gateReport(s, name, 'pass'));
const evidence = (text, quote) => ({ textHash: hashText(text),
  start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, quote });
const p = (text, overrides = {}) => ({ id: 'p1', kind: 'event', subjectId: 'hero',
  predicate: 'test_completed', value: 'yes', evidence: evidence(text, text), ...overrides });
const verified = () => ({ verified: true, risk: 'low' });

test('required clauses survive optional pressure without substring truncation', () => {
  const pack = assembleContext({ required: [{ id: 'rule', text: '魔法必须付出代价。' }],
    optional: [{ id: 'long', text: '旧事'.repeat(200) }, { id: 'short', text: '在码头。' }],
    header: 'BEGIN', footer: 'END', characterBudget: 70 });
  assert.match(pack.prompt, /魔法必须付出代价。/);
  assert.match(pack.prompt, /在码头。/);
  assert.deepEqual(pack.manifest.omitted, [{ id: 'long', reason: 'optional_budget_exceeded' }]);
  assert.equal(pack.manifest.unit, 'utf16_code_units');
  assert.equal(pack.contextHash, hashText(pack.prompt));
});

test('required overflow stops before generation and includes item IDs', () => {
  assert.throws(() => assembleContext({ required: [{ id: 'rule', text: '不可复活。' }],
    characterBudget: 4 }), e => e.code === 'REQUIRED_CONTEXT_OVERFLOW' && e.details.ids[0] === 'rule');
});

test('duplicate context IDs are rejected', () => {
  assert.throws(() => assembleContext({ required: [{ id: 'a', text: 'x' }],
    optional: [{ id: 'a', text: 'y' }], characterBudget: 100 }), { code: 'DUPLICATE_ITEM_ID' });
});

test('validation binds exact text, including whitespace, and all revisions', () => {
  const registry = new ValidationRegistry();
  const s = snapshot();
  const ticket = registry.issue(s, reports(s));
  registry.assertCurrent(ticket, s);
  for (const change of [{ text: s.text + ' ' }, { contextHash: hashText('new') },
    { stateRevision: 1 }, { contractRevision: 'v2' }, { chapterId: 'chapter-2' }]) {
    assert.throws(() => registry.assertCurrent(ticket, { ...s, ...change }), { code: 'STALE_VALIDATION' });
  }
});

test('ticket forgery, missing gates and stale reports cannot pass', () => {
  const r = new ValidationRegistry();
  const s = snapshot();
  assert.throws(() => r.assertCurrent({ id: 'fake', binding: revisionBinding(s) }, s), { code: 'UNTRUSTED_TICKET' });
  assert.throws(() => r.issue(s, reports(s).slice(1)), { code: 'INCOMPLETE_GATE_SET' });
  assert.throws(() => r.issue(s, reports(snapshot('旧稿。'))), { code: 'STALE_GATE_REPORT' });
  const unknown = reports(s);
  unknown[0].status = 'unknown';
  assert.throws(() => r.issue(s, unknown), { code: 'GATE_NOT_PASSED' });
});

test('evidence offsets and hash both bind to final text', () => {
  const text = '检测完成。';
  assert.equal(validEvidence(text, evidence(text, text)), true);
  assert.equal(validEvidence(text + '离开。', evidence(text, text)), false);
  assert.equal(validEvidence(text, { ...evidence(text, text), start: 1 }), false);
});

test('malformed, truncated or wrongly typed proposal JSON is never an empty success', () => {
  for (const raw of ['', '{"proposals":', '```json\n{"proposals":[]}\n```']) {
    assert.throws(() => parseProposalPayload(raw), { code: 'PROPOSAL_JSON_INVALID' });
  }
  for (const raw of ['{}', '[]', '{"proposals":null}', '{"proposals":[],"unexpected":1}']) {
    assert.throws(() => parseProposalPayload(raw), { code: 'PROPOSAL_SCHEMA_INVALID' });
  }
  const proposal = p('检测完成。');
  assert.deepEqual(parseProposalPayload(JSON.stringify({ proposals: [proposal] })), [proposal]);
  assert.deepEqual(parseProposalPayload('{"proposals":[]}'), []);
});

test('model confidence has no authority without preauthorization and verification', () => {
  const text = '检测完成。';
  const proposal = p(text, { confidence: 1 });
  assert.equal(planProposals({ text, proposals: [proposal], verify: verified }).review[0].reason,
    'not_preauthorized');
  assert.equal(planProposals({ text, proposals: [proposal], authorizedKeys: [proposalKey(proposal)] })
    .review[0].reason, 'unverified_meaning');
  assert.equal(planProposals({ text, proposals: [proposal], authorizedKeys: [proposalKey(proposal)],
    verify: verified }).autoApply.length, 1);
});

test('high-risk proposals always await review', () => {
  const text = '他又活过来了。';
  const proposal = p(text, { predicate: 'resurrection' });
  const plan = planProposals({ text, proposals: [proposal], authorizedKeys: [proposalKey(proposal)],
    verify: verified });
  assert.equal(plan.review[0].reason, 'sensitive_change');
});

test('conflicting facts within one batch are not silently overwritten', () => {
  const text = '观察到红色和蓝色的封印。';
  const first = p(text, { kind: 'fact', predicate: 'seal_color', value: 'red' });
  const second = { ...first, id: 'p2', value: 'blue' };
  const plan = planProposals({ text, proposals: [first, second],
    authorizedKeys: [proposalKey(first)], verify: verified });
  assert.equal(plan.review[0].reason, 'canon_conflict');
});

test('completed -> waiting is rejected unless reopening is explicitly authorized', () => {
  const text = '拿到检测结果。重新排队等待检测。';
  const events = [
    { taskId: 'test-1', state: 'completed', evidence: evidence(text, '拿到检测结果。') },
    { taskId: 'test-1', state: 'waiting', evidence: evidence(text, '重新排队等待检测。') },
  ];
  const result = checkEventOrder({ text, events });
  assert.equal(result.status, 'fail');
  assert.equal(result.findings[0].code, 'ILLEGAL_TASK_TRANSITION');
  const reopening = { ...events[1], state: 'reopened' };
  assert.equal(checkEventOrder({ text, events: [events[0], reopening] }).status, 'fail');
  assert.equal(checkEventOrder({ text, events: [events[0], reopening],
    authorizedReopens: [`test-1:${reopening.evidence.start}`] }).status, 'pass');
});

test('commit is atomic on pending review and idempotent on exact binding', () => {
  const store = new MemoryStoryStore();
  const registry = new ValidationRegistry();
  const s = snapshot();
  const ticket = registry.issue(s, reports(s));
  const args = { number: 1, snapshot: s, ticket, registry,
    plan: { textHash: hashText(s.text), autoApply: [], review: [{ reason: 'high-risk' }] } };
  assert.throws(() => store.commit(args), { code: 'PENDING_REVIEW' });
  assert.equal(store.snapshot().revision, 0);
  args.plan.review = [];
  const receipt = store.commit(args);
  assert.deepEqual(store.commit(args), receipt);
  assert.equal(store.snapshot().nextChapter, 2);
  assert.equal(store.snapshot().revision, 1);
});

test('committed events do not retain mutable aliases owned by the caller', () => {
  const store = new MemoryStoryStore();
  const registry = new ValidationRegistry();
  const s = snapshot();
  const proposal = p(s.text);
  store.commit({ number: 1, snapshot: s, ticket: registry.issue(s, reports(s)), registry,
    plan: { textHash: hashText(s.text), autoApply: [proposal], review: [] } });
  proposal.value = 'changed after commit';
  assert.equal(store.snapshot().events[0].value, 'yes');
});

function input(overrides = {}) {
  return { chapterId: 'chapter-1', number: 1, contractRevision: 'v1',
    contextInput: { required: [{ id: 'rule', text: '死者不可复活。' }], characterBudget: 200 },
    generate: async () => ({ text: '他走到码头。', finishReason: 'stop' }),
    gates: Object.fromEntries(DEFAULT_GATES.map(name => [name, async s => gateReport(s, name, 'pass')])),
    extract: async () => '{"proposals":[]}', ...overrides };
}

test('any repair reruns every gate against the revised text', async () => {
  const calls = new Map(DEFAULT_GATES.map(name => [name, []]));
  const runner = new ChapterRunner();
  const gates = Object.fromEntries(DEFAULT_GATES.map(name => [name, async s => {
    calls.get(name).push(s.text);
    return gateReport(s, name, s.text === '初稿。' && name === 'continuity' ? 'fail' : 'pass');
  }]));
  const result = await runner.run(input({ gates,
    generate: async () => ({ text: '初稿。', finishReason: 'stop' }),
    repair: async () => ({ text: '修订稿。', finishReason: 'stop' }) }));
  assert.equal(result.status, 'committed');
  for (const seen of calls.values()) assert.deepEqual(seen, ['初稿。', '修订稿。']);
  assert.equal(result.receipt.text, '修订稿。');
});

test('exhausted gates pause the current chapter and block the next', async () => {
  const runner = new ChapterRunner();
  const args = input();
  args.gates.continuity = async s => gateReport(s, 'continuity', 'unknown');
  assert.equal((await runner.run(args)).status, 'paused');
  await assert.rejects(runner.run(input({ chapterId: 'chapter-2', number: 2 })),
    { code: 'PENDING_CHAPTER_BARRIER' });
  assert.equal(runner.store.snapshot().revision, 0);
});

test('provider truncation never creates accepted state', async () => {
  const runner = new ChapterRunner();
  const result = await runner.run(input({
    generate: async () => ({ text: '未完', finishReason: 'length' }) }));
  assert.equal(result.reason, 'INCOMPLETE_GENERATION');
  assert.equal(runner.store.snapshot().chapters.size, 0);
});

test('unknown or skipped gates pause without spending a repair attempt', async () => {
  for (const extra of [{ status: 'unknown' }, { skipped: true },
    { skipped_reason: 'provider_timeout' }, { error: 'provider_error' }, { parse_error: 'invalid_json' }]) {
    const runner = new ChapterRunner();
    let repairs = 0;
    const args = input({ repair: async () => { repairs++; return { text: '修订。', finishReason: 'stop' }; } });
    args.gates.continuity = async s => ({ ...gateReport(s, 'continuity', 'pass'), ...extra });
    const result = await runner.run(args);
    assert.equal(result.reason, 'GATE_UNCHECKED');
    assert.equal(repairs, 0);
  }
});

test('pass plus blocking findings cannot issue a validation ticket', () => {
  const s = snapshot();
  for (const finding of [{ severity: 'blocking' }, { severity: 'critical' },
    { severity: 'major' }, { severity: 'error' }, { severity: 'minor', blocking: true }]) {
    const checks = reports(s);
    checks[0].findings = [{ ...finding, message: 'Core world rule violated.' }];
    assert.throws(() => new ValidationRegistry().issue(s, checks), { code: 'GATE_NOT_PASSED' });
  }
});

test('a gate claiming pass with a major finding cannot commit a chapter', async () => {
  const runner = new ChapterRunner();
  let repairs = 0;
  const args = input({ repair: async () => { repairs++; return { text: '修订。', finishReason: 'stop' }; } });
  args.gates.continuity = async s => gateReport(s, 'continuity', 'pass', [{ severity: 'major' }]);
  const result = await runner.run(args);
  assert.equal(result.reason, 'INCONSISTENT_GATE_REPORT');
  assert.equal(runner.store.snapshot().revision, 0);
  assert.equal(runner.store.snapshot().chapters.size, 0);
  assert.equal(repairs, 0);
});

test('malformed proposal output pauses without updating canon', async () => {
  const runner = new ChapterRunner();
  const result = await runner.run(input({ extract: async () => '{"proposals":' }));
  assert.equal(result.reason, 'PROPOSAL_JSON_INVALID');
  assert.equal(runner.store.snapshot().revision, 0);
});

test('concurrent calls cannot overtake one chapter in the same runner', async () => {
  const runner = new ChapterRunner();
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const first = runner.run(input({ generate: async () => {
    await ready;
    return { text: '到达。', finishReason: 'stop' };
  } }));
  await assert.rejects(runner.run(input()), { code: 'RUN_ALREADY_ACTIVE' });
  release();
  assert.equal((await first).status, 'committed');
});
