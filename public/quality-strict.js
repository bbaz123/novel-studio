/*
 * 严格质检判据（浏览器端共享件，UMD，零依赖）。
 *
 * 为什么要有这一份而不是把判据留在 app.js 里：
 *   · 质检报告"看起来通过"的三种典型输入（pass 同带 issues、coverage 缺项、issues 为空）
 *     原先散落在 app.js 的一个内联 judge 里，前端没有测试能直接打它；
 *   · 服务端 `ai/quality/strict-report.mjs` 已经有同一套判据，两份文本迟早漂移。
 *     这里把**纯结构判据**抽成独立的可加载脚本：app.js 只做适配（取字段、保留既有返回形状），
 *     测试可以直接加载本文件跑同一组 fixture（frontend-test.mjs）。
 *
 *  防漂移契约（改这里必须同时看服务端，否则两边会给出不同结论）：
 *   1. 本文件与 `ai/quality/strict-report.mjs: judgeLegacyQualityReport` 的规则逐条一致
 *      （判断顺序、reason 码、`coverage` 必须 `=== true` 的严格度）；
 *   2. `scripts/test-one-click-book-ai.mjs` 的 D8 用同一组 fixture 对拍两侧的
 *      `status` **与** `reason`——只比 status 不够，reason 漂移会让界面文案对不上账本；
 *   3. 本文件不得出现 ESM `import/export`（浏览器按经典脚本加载），由
 *      `scripts/test-one-click-book-ai-http.mjs` 的 E16 断言。
 *
 * 纪律：
 *   · UNKNOWN 是一等结论：判断不了就 unknown，绝不默认 pass；
 *   · coverage 必须是 {每个必需项: true}；false、缺失、非布尔都算"没核验完"；
 *   · pass 与非空 issues 同时出现 = 自相矛盾 → unknown（不是 fail：它没说清到底有没有问题）；
 *   · beats 里的 evidence 若给成引文，必须能在正文里逐字找到（引文归属）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NovelQualityStrict = api;
})(typeof globalThis !== 'undefined' ? globalThis : null, function () {
  'use strict';

  const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const textOf = (x) => String(x == null ? '' : x);

  /** 三态词表。 */
  const STATUS = Object.freeze(['pass', 'fail', 'unknown']);

  /** 界面文案：状态由服务端/判据给，客户端只如实呈现。 */
  function gatePresentation(status, reason) {
    const labels = {
      pass: '已核验通过', fail: '发现冲突，等待处理', unknown: '尚未完成核验',
      stale: '正文或设定已变化，需重新核验', pending: '等待作者确认状态',
    };
    const key = labels[status] ? status : 'unknown';
    return {
      label: labels[key], reason: textOf(reason),
      canAutoCommit: key === 'pass', className: key === 'pass' ? 'gate-pass' : 'gate-pending',
    };
  }

  /**
   * 旧门禁结果归一：`ok:true` 不足以证明通过（它没说明检查是否真的跑过）。
   * 只有明确 status:'pass' 且没有跳过/异常/互相矛盾的阻断发现才算 pass。
   */
  function normalizeLegacyGate(result) {
    if (!isRecord(result)) return { status: 'unknown', reason: 'MISSING_GATE_RESULT' };
    if (result.skipped_reason || result.skipped === true || result.error || result.parse_error
      || result.checked === false || result.status === 'skipped') {
      return { status: 'unknown', reason: textOf(result.skipped_reason || 'GATE_NOT_CHECKED') };
    }
    if (STATUS.indexOf(result.status) >= 0) {
      if (result.status === 'pass' && Array.isArray(result.findings)
        && result.findings.some((f) => f && (f.blocking === true
          || ['major', 'critical', 'error', 'blocking'].indexOf(f.severity) >= 0))) {
        return { status: 'unknown', reason: 'CONTRADICTORY_GATE_RESULT' };
      }
      return { status: result.status, reason: null };
    }
    return { status: result.ok === false ? 'fail' : 'unknown', reason: 'LEGACY_RESULT_NEEDS_ADAPTER' };
  }

  /**
   * 既有质检协议的严格判定（与服务端 judgeLegacyQualityReport 同一套规则）。
   * @param {object} parsed 模型 JSON（已解析）
   * @param {{requiredChecks?:string[], text?:string, issueTextOf?:function}} options
   * @returns {{status:'pass'|'fail'|'unknown', reason:string|null, issues:Array, deferred:Array, beats:Array}}
   */
  function judgeLegacyQualityReport(parsed, options) {
    const opts = options || {};
    const requiredChecks = Array.isArray(opts.requiredChecks) ? opts.requiredChecks : [];
    const text = textOf(opts.text);
    const unknown = (reason, extra) => ({
      status: 'unknown', reason: reason, issues: [], deferred: [], beats: [],
      ...(extra || {}),
    });
    if (!isRecord(parsed)) return unknown('INVALID_REPORT_SHAPE');
    // 字段**存在但类型不对**必须拒绝，不能"当成空列表"：模型回 `{"verdict":"pass","issues":"角色矛盾"}`
    // 时把 issues 读成 []，就会得到一个"没有问题"的 pass——这正是静默放行的入口。
    // （与服务端 strict-report.mjs 的判断顺序、reason 码逐条一致，D8 对拍。）
    if (parsed.issues !== undefined && !Array.isArray(parsed.issues)) return unknown('INVALID_REPORT_SHAPE');
    if (parsed.deferred !== undefined && !Array.isArray(parsed.deferred)) return unknown('INVALID_REPORT_SHAPE');
    if (parsed.beats !== undefined && !Array.isArray(parsed.beats)) return unknown('INVALID_REPORT_SHAPE');
    const textOfIssue = typeof opts.issueTextOf === 'function'
      ? opts.issueTextOf
      : (x) => (typeof x === 'string' ? x : textOf(x && x.text));
    const raw = textOf(parsed.verdict).trim().toLowerCase();
    const verdict = ['pass', 'issues', 'unknown'].indexOf(raw) >= 0 ? raw : 'unknown';
    const issues = (Array.isArray(parsed.issues) ? parsed.issues : []).map(textOfIssue).filter(Boolean);
    const deferred = Array.isArray(parsed.deferred)
      ? parsed.deferred.map((x) => (isRecord(x)
        ? { text: textOf(x.text), type: textOf(x.type), recheck_within_chapters: Number(x.recheck_within_chapters) || 0 }
        : { text: textOf(x), type: '', recheck_within_chapters: 0 })).filter((d) => d.text)
      : [];
    const beats = Array.isArray(parsed.beats)
      ? parsed.beats.map((b) => ({
        id: textOf(b && b.id), status: textOf(b && b.status), evidence: textOf(b && b.evidence),
      })).filter((b) => b.id)
      : [];
    if (!requiredChecks.length) return unknown('MISSING_REQUIRED_CHECKS');
    const cov = parsed.coverage;
    if (!isRecord(cov)) return unknown('INCOMPLETE_COVERAGE');
    const notCovered = requiredChecks.filter((k) => cov[k] !== true);
    if (notCovered.length) return unknown('INCOMPLETE_COVERAGE', { not_covered: notCovered });
    if (text) {
      for (let i = 0; i < beats.length; i += 1) {
        const quote = textOf(beats[i].evidence).trim();
        if (quote && text.indexOf(quote) < 0) return unknown('QUOTE_NOT_FOUND', { beat_id: beats[i].id });
      }
    }
    if (verdict === 'issues' && issues.length === 0) return unknown('EMPTY_ISSUES');
    if (verdict === 'pass' && issues.length > 0) return unknown('CONTRADICTORY_VERDICT');
    if (verdict === 'unknown') return unknown('MODEL_UNCERTAIN', { issues: issues, deferred: deferred, beats: beats });
    return { status: verdict === 'pass' ? 'pass' : 'fail', reason: null, issues: issues, deferred: deferred, beats: beats };
  }

  return Object.freeze({ STATUS: STATUS, gatePresentation: gatePresentation, normalizeLegacyGate: normalizeLegacyGate, judgeLegacyQualityReport: judgeLegacyQualityReport });
});
