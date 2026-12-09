import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { commitChapterAtomically } from './atomic-commit.mjs';

const hash = (v) => createHash('sha256').update(v).digest('hex');
// Deliberately miniature fixture schema; NEVER apply these tables to production.
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE fixture_head(work INTEGER PRIMARY KEY, revision INTEGER, state INTEGER, cursor INTEGER);
    CREATE TABLE fixture_chapters(id INTEGER PRIMARY KEY, work INTEGER, text TEXT);
    CREATE TABLE fixture_facts(work INTEGER, id TEXT, value TEXT, PRIMARY KEY(work,id));
    CREATE TABLE fixture_receipts(key TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE fixture_outbox(key TEXT PRIMARY KEY, delivered INTEGER DEFAULT 0);
    INSERT INTO fixture_head VALUES(1,0,0,0);
  `);
  const events = [];
  const deps = {
    withTx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    loadReceipt: (key) => {
      const row = db.prepare('SELECT body FROM fixture_receipts WHERE key=?').get(key);
      return row ? JSON.parse(row.body) : null;
    },
    readHead: (c) => {
      const row = db.prepare('SELECT * FROM fixture_head WHERE work=?').get(c.workId);
      return row && { revision: row.revision, stateVersion: row.state, cursor: row.cursor };
    },
    validateGates: (c) => c.gateReceipt.status === 'PASS' && c.gateReceipt.textHash === hash(c.text),
    // Fixture authorization is an in-memory authority, not an input command flag.
    authorizeProposals: (c) => {
      if (c.consentDigest !== 'fixture-approved-consent') throw new Error('CONSENT_INVALID');
      return c.proposals.filter((p) => p.kind === 'event').map((p) => p.id);
    },
    compareAndSwap: (c) => Number(db.prepare(`UPDATE fixture_head SET revision=revision+1
      WHERE work=? AND revision=? AND state=? AND cursor=?`)
      .run(c.workId, c.expected.revision, c.expected.stateVersion, c.expected.cursor).changes),
    writeChapter: (c) => db.prepare('INSERT INTO fixture_chapters VALUES(?,?,?)')
      .run(c.chapterId, c.workId, c.text),
    applyProposals: (c, proposals) => {
      for (const p of proposals) db.prepare('INSERT INTO fixture_facts VALUES(?,?,?)').run(c.workId, p.id, p.value);
      db.prepare('UPDATE fixture_head SET state=state+1 WHERE work=?').run(c.workId);
    },
    advanceCursor: (c) => Number(db.prepare('UPDATE fixture_head SET cursor=? WHERE work=? AND cursor=?')
      .run(c.nextCursor, c.workId, c.expected.cursor).changes),
    enqueueOutbox: (c) => db.prepare('INSERT INTO fixture_outbox(key) VALUES(?)').run(c.key),
    saveReceipt: (r) => db.prepare('INSERT INTO fixture_receipts VALUES(?,?)').run(r.key, JSON.stringify(r)),
    afterCommit: (r) => {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fixture_receipts').get().n, r.head.cursor);
      events.push(r.key);
    },
  };
  const counts = () => Object.fromEntries(['chapters', 'facts', 'receipts', 'outbox'].map((table) =>
    [table, db.prepare(`SELECT COUNT(*) AS n FROM fixture_${table}`).get().n]));
  return { db, deps, events, counts };
}
function command(index = 1) {
  const text = `Chapter ${index}: confirmed fact ${index}.`;
  return {
    key: `run-demo:chapter:${index}`, runId: 'run-demo', workId: 1, chapterId: index,
    consentDigest: 'fixture-approved-consent', text,
    expected: { revision: index - 1, stateVersion: index - 1, cursor: index - 1 },
    nextCursor: index, gateReceipt: { status: 'PASS', textHash: hash(text) },
    proposals: [{ id: `fact:${index}`, kind: 'event', value: `Fact ${index}` }],
  };
}

test('commits text, authorized facts, cursor, outbox and receipt together', (t) => {
  const f = fixture(t), c = command();
  const result = commitChapterAtomically(c, f.deps);
  assert.deepEqual(f.counts(), { chapters: 1, facts: 1, receipts: 1, outbox: 1 });
  assert.deepEqual(result.receipt.appliedProposalIds, ['fact:1']);
  assert.deepEqual(result.receipt.head, { revision: 1, stateVersion: 1, cursor: 1 });
  assert.equal(result.notification.status, 'sent');
});
test('an unresolved required proposal blocks the entire chapter commit', (t) => {
  const f = fixture(t), c = command();
  c.proposals.push({ id: 'pending', kind: 'canon-rewrite', value: 'Not authorized' });
  assert.throws(() => commitChapterAtomically(c, f.deps), { code: 'PROPOSALS_PENDING_REVIEW' });
  assert.deepEqual(f.counts(), { chapters: 0, facts: 0, receipts: 0, outbox: 0 });
});
test('a receipt failure rolls back every earlier database write', (t) => {
  const f = fixture(t);
  f.deps.saveReceipt = () => { throw new Error('INJECTED_FAILURE'); };
  assert.throws(() => commitChapterAtomically(command(), f.deps), /INJECTED_FAILURE/);
  assert.deepEqual(f.counts(), { chapters: 0, facts: 0, receipts: 0, outbox: 0 });
  assert.deepEqual(f.deps.readHead(command()), { revision: 0, stateVersion: 0, cursor: 0 });
  assert.deepEqual(f.events, []);
});
test('exact replay returns the receipt without a second write or notification', (t) => {
  const f = fixture(t), c = command();
  const first = commitChapterAtomically(c, f.deps);
  const replay = commitChapterAtomically(c, f.deps);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.deepEqual(f.counts(), { chapters: 1, facts: 1, receipts: 1, outbox: 1 });
  assert.deepEqual(f.events, [c.key]);
});
test('the same key with a different request digest is rejected', (t) => {
  const f = fixture(t), c = command();
  commitChapterAtomically(c, f.deps);
  c.text += ' Changed.';
  c.gateReceipt.textHash = hash(c.text);
  assert.throws(() => commitChapterAtomically(c, f.deps), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.counts().facts, 1);
});
test('stale state and an actual failed CAS both refuse all writes', (t) => {
  const f = fixture(t), c = command();
  c.expected.stateVersion = 9;
  assert.throws(() => commitChapterAtomically(c, f.deps), { code: 'STALE_STATE' });
  f.deps.compareAndSwap = () => 0;
  assert.throws(() => commitChapterAtomically(command(), f.deps), { code: 'CAS_CONFLICT' });
  assert.deepEqual(f.counts(), { chapters: 0, facts: 0, receipts: 0, outbox: 0 });
});
test('three chapters append facts instead of replacing earlier memory', (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 3; i++) commitChapterAtomically(command(i), f.deps);
  const facts = f.db.prepare('SELECT value FROM fixture_facts ORDER BY id').all().map((r) => r.value);
  assert.deepEqual(facts, ['Fact 1', 'Fact 2', 'Fact 3']);
  assert.deepEqual(f.counts(), { chapters: 3, facts: 3, receipts: 3, outbox: 3 });
});
test('post-commit notification failure leaves a committed receipt and retryable outbox', (t) => {
  const f = fixture(t);
  f.deps.afterCommit = () => { throw new Error('NOTIFICATION_DOWN'); };
  const result = commitChapterAtomically(command(), f.deps);
  assert.equal(result.committed, true);
  assert.equal(result.notification.status, 'deferred');
  assert.equal(f.counts().receipts, 1);
  assert.equal(f.db.prepare('SELECT delivered FROM fixture_outbox').get().delivered, 0);
});
test('declared async adapters are rejected before running their bodies', (t) => {
  const f = fixture(t);
  let entered = false;
  f.deps.writeChapter = async () => { entered = true; };
  assert.throws(() => commitChapterAtomically(command(), f.deps), { code: 'ASYNC_ADAPTER_FORBIDDEN' });
  assert.equal(entered, false);
  assert.equal(f.counts().chapters, 0);
});
test('a hidden Promise return throws inside the transaction and rolls back synchronous SQL', (t) => {
  const f = fixture(t), write = f.deps.writeChapter;
  f.deps.writeChapter = (c) => { write(c); return Promise.resolve(); };
  assert.throws(() => commitChapterAtomically(command(), f.deps), { code: 'ASYNC_ADAPTER_FORBIDDEN' });
  assert.equal(f.counts().chapters, 0);
  assert.deepEqual(f.deps.readHead(command()), { revision: 0, stateVersion: 0, cursor: 0 });
});
test('a modified final text cannot reuse an earlier gate receipt', (t) => {
  const f = fixture(t), c = command();
  c.text += ' Unverified continuation.';
  assert.throws(() => commitChapterAtomically(c, f.deps), { code: 'GATE_NOT_PASS' });
  assert.deepEqual(f.counts(), { chapters: 0, facts: 0, receipts: 0, outbox: 0 });
});
