import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseStrictJson, validateModelReport, normalizeLegacyGate, gatePresentation } from './strict-report.mjs';

const text = '岳宸炎已经拿到检测结果。';
const textHash = createHash('sha256').update(text).digest('hex');
const evidence = { start: 0, end: text.length, quote: text, text_hash: textHash };
const options = { text, textHash, requiredChecks: ['canon', 'occurred:test'] };
const report = () => ({ schema_version: 1, verdict: 'pass', issues: [], coverage: [
  { id: 'canon', status: 'pass', evidence: [], reason: '已与指定事实快照逐项比较。' },
  { id: 'occurred:test', status: 'pass', evidence: [evidence], reason: '引用描述本次已经获得结果。' },
] });
const validate = value => validateModelReport(JSON.stringify(value), options);

test('strict report accepts a complete schema and preserves evidence', () => {
  assert.equal(validate(report()).status, 'pass');
  assert.deepEqual(parseStrictJson('```json\n{"a":1}\n```'), { a: 1 });
});
test('malformed JSON is unknown rather than an empty successful report', () => {
  assert.equal(validateModelReport('{', options).reason, 'MALFORMED_JSON');
  assert.throws(() => parseStrictJson('prefix {"a":1} suffix'));
});
test('missing or duplicate coverage cannot pass', () => {
  assert.equal(validate({ verdict: 'pass', issues: [] }).status, 'unknown');
  const value = report();
  value.coverage[1] = value.coverage[0];
  assert.equal(validate(value).reason, 'INCOMPLETE_COVERAGE');
});
test('pass with valid nonempty issues is contradictory', () => {
  const value = report();
  value.coverage[1].status = 'issues';
  value.issues = [{ id: 'i1', rule_id: 'occurred:test', message: '事件未满足冻结契约。', evidence: [evidence] }];
  assert.equal(validate(value).reason, 'CONTRADICTORY_VERDICT');
  value.verdict = 'issues';
  assert.equal(validate(value).status, 'fail');
});
test('unknown and unapproved not-applicable checks never become green', () => {
  const value = report();
  value.coverage[0].status = 'unknown';
  assert.equal(validate(value).reason, 'CHECK_UNRESOLVED');
  value.coverage[0].status = 'not_applicable';
  assert.equal(validate(value).reason, 'UNAUTHORIZED_NOT_APPLICABLE');
});
test('evidence is tied to exact final text and exact positions', () => {
  const value = report();
  value.coverage[1].evidence = [{ ...evidence, start: 1 }];
  assert.equal(validate(value).reason, 'INVALID_COVERAGE_EVIDENCE');
  value.coverage[1].evidence = [];
  assert.equal(validate(value).reason, 'EVENT_EVIDENCE_MISSING');
});
test('legacy skipped results and contradictory findings remain unknown', () => {
  assert.equal(normalizeLegacyGate({ ok: true, skipped_reason: 'GUARD_UNAVAILABLE' }).status, 'unknown');
  assert.equal(normalizeLegacyGate({ ok: true }).status, 'unknown');
  assert.equal(normalizeLegacyGate({ status: 'pass', findings: [{ severity: 'critical' }] }).status, 'unknown');
  assert.equal(normalizeLegacyGate({ status: 'pass', skipped: true }).status, 'unknown');
  assert.equal(normalizeLegacyGate({ status: 'pass', error: 'timeout' }).status, 'unknown');
  assert.equal(normalizeLegacyGate({ status: 'pass', findings: [{ blocking: true }] }).status, 'unknown');
});
test('UI only offers automatic commit for current pass status', () => {
  for (const status of ['unknown', 'stale', 'pending', 'fail', 'invented']) {
    assert.equal(gatePresentation(status).canAutoCommit, false);
  }
  assert.equal(gatePresentation('pass').canAutoCommit, true);
});
