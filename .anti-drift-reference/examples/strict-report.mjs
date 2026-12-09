// Pure JavaScript: share this contract between the server and browser adapters.
// Evidence matching proves attribution; it does not prove semantic correctness.
// textHash MUST be computed from text by trusted server code, never copied from
// a model response or a browser request. This portable parser does not hash data.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => record(value)
  && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));

export function parseStrictJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('EMPTY_MODEL_JSON');
  const source = raw.trim();
  const fenced = source.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  return JSON.parse(fenced ? fenced[1] : source);
}

export function evidenceMatches(text, textHash, evidence) {
  return exactKeys(evidence, ['start', 'end', 'quote', 'text_hash'])
    && evidence.text_hash === textHash
    && Number.isSafeInteger(evidence.start) && Number.isSafeInteger(evidence.end)
    && evidence.start >= 0 && evidence.end > evidence.start && evidence.end <= text.length
    && typeof evidence.quote === 'string'
    && text.slice(evidence.start, evidence.end) === evidence.quote;
}

export function validateModelReport(raw, {
  text, textHash, requiredChecks, allowNotApplicable = [],
}) {
  const unknown = reason => ({ status: 'unknown', reason, report: null });
  if (typeof text !== 'string' || !/^[a-f0-9]{64}$/.test(textHash)
    || !Array.isArray(requiredChecks) || !requiredChecks.length
    || requiredChecks.some(id => typeof id !== 'string' || !id)
    || new Set(requiredChecks).size !== requiredChecks.length) {
    return unknown('INVALID_VALIDATION_INPUT');
  }
  let value;
  try { value = parseStrictJson(raw); } catch { return unknown('MALFORMED_JSON'); }
  if (!exactKeys(value, ['schema_version', 'verdict', 'coverage', 'issues'])
    || value.schema_version !== 1
    || !['pass', 'issues', 'unknown'].includes(value.verdict)
    || !Array.isArray(value.coverage) || !Array.isArray(value.issues)) {
    return unknown('INVALID_REPORT_SCHEMA');
  }
  const ids = value.coverage.map(item => item?.id);
  if (ids.length !== requiredChecks.length || new Set(ids).size !== ids.length
    || !requiredChecks.every(id => ids.includes(id))) return unknown('INCOMPLETE_COVERAGE');
  const allowedNA = new Set(allowNotApplicable);
  for (const item of value.coverage) {
    if (!exactKeys(item, ['id', 'status', 'evidence', 'reason'])
      || !['pass', 'issues', 'unknown', 'not_applicable'].includes(item.status)
      || typeof item.reason !== 'string' || !item.reason.trim()
      || !Array.isArray(item.evidence)
      || item.evidence.some(e => !evidenceMatches(text, textHash, e))) {
      return unknown('INVALID_COVERAGE_EVIDENCE');
    }
    if (item.status === 'unknown') return unknown('CHECK_UNRESOLVED');
    if (item.status === 'not_applicable' && !allowedNA.has(item.id)) {
      return unknown('UNAUTHORIZED_NOT_APPLICABLE');
    }
    // A claim about an event needs a located excerpt. Absence-based checks may
    // have no excerpt and must explain their reasoning; the LLM is still fallible.
    if (item.id.startsWith('occurred:') && item.status !== 'not_applicable'
      && item.evidence.length === 0) return unknown('EVENT_EVIDENCE_MISSING');
  }
  const issueIds = new Set();
  for (const issue of value.issues) {
    if (!exactKeys(issue, ['id', 'rule_id', 'message', 'evidence'])
      || typeof issue.id !== 'string' || !issue.id || issueIds.has(issue.id)
      || !requiredChecks.includes(issue.rule_id)
      || typeof issue.message !== 'string' || !issue.message.trim()
      || !Array.isArray(issue.evidence) || !issue.evidence.length
      || issue.evidence.some(e => !evidenceMatches(text, textHash, e))) {
      return unknown('INVALID_ISSUE_EVIDENCE');
    }
    issueIds.add(issue.id);
  }
  const failedChecks = value.coverage.filter(item => item.status === 'issues');
  if (failedChecks.some(item => !value.issues.some(issue => issue.rule_id === item.id))
    || value.issues.some(issue => !failedChecks.some(item => item.id === issue.rule_id))) {
    return unknown('INCONSISTENT_ISSUE_COVERAGE');
  }
  if (value.verdict === 'unknown') return unknown('MODEL_UNCERTAIN');
  if (value.verdict === 'pass' && (value.issues.length || failedChecks.length)) {
    return unknown('CONTRADICTORY_VERDICT');
  }
  if (value.verdict === 'issues' && !value.issues.length) return unknown('EMPTY_ISSUES');
  return { status: value.verdict === 'pass' ? 'pass' : 'fail', reason: null, report: value };
}

export function normalizeLegacyGate(result) {
  if (!record(result)) return { status: 'unknown', reason: 'MISSING_GATE_RESULT' };
  if (result.skipped_reason || result.skipped === true || result.error || result.parse_error
    || result.checked === false || result.status === 'skipped') {
    return { status: 'unknown', reason: result.skipped_reason || 'GATE_NOT_CHECKED' };
  }
  if (['pass', 'fail', 'unknown'].includes(result.status)) {
    if (result.status === 'pass' && Array.isArray(result.findings)
      && result.findings.some(f => f.blocking === true
        || ['major', 'critical', 'error', 'blocking'].includes(f.severity))) {
      return { status: 'unknown', reason: 'CONTRADICTORY_GATE_RESULT' };
    }
    return { ...result };
  }
  // A legacy ok:true is insufficient. The adapter must prove the required
  // checks actually ran and explicitly produce status:'pass'.
  return { status: result.ok === false ? 'fail' : 'unknown', reason: 'LEGACY_RESULT_NEEDS_ADAPTER' };
}

export function gatePresentation(status, reason = '') {
  const labels = {
    pass: '已核验通过', fail: '发现冲突，等待处理', unknown: '尚未完成核验',
    stale: '正文或设定已变化，需重新核验', pending: '等待作者确认状态',
  };
  return { label: labels[status] || labels.unknown, reason,
    canAutoCommit: status === 'pass', className: status === 'pass' ? 'gate-pass' : 'gate-pending' };
}
