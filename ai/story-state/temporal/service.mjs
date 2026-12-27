/**
 * 时态故事状态 · 单一保存后处理服务与作者确认入口（方案的唯一生产接线点）。
 *
 * 两条流程：
 *   recordContentSave —— 正文事实变化后（且仅在**真的变化**时）：
 *     不可变 revision → 归档旧的待确认绑定 → 新建 pending 保存提案 → 返回；
 *     默认 HEAD 查询会在此章停住（pending），旧状态不会冒充新稿最新；
 *     本函数**不调用模型、不等待分析**，可安全放进保存请求的同步事务里。
 *   applyChapterEvents —— 作者确认一批事件（T1 为作者手动确认；T2 在其上加提案/审批）：
 *     落事件 → 对章前状态跑确定性校验（前置条件/证据）→ 输入/输出快照 → valid 绑定
 *     → 提交（HEAD CAS）→ 复制父提交信任覆盖 → 下游一律先 stale → 依赖入索引。
 *     任何一步失败整事务回滚；重复调用幂等（事件/绑定/提交均按内容寻址）。
 *
 * 纪律：未开启 temporal_enabled 的作品，本模块全部入口立即返回 {enabled:false}，不写一行。
 */
import { db, inTransaction, withTransaction } from '../../../db.js';
import { assertTemporalSchema, getTemporalConfig, isTemporalEnabled, setTemporalConfig } from './config.mjs';
import { getRevision, latestRevisionOf, recordRevision } from './revision-store.mjs';
import {
  createBinding, supersedePendingBindings, insertEvents, listBindings,
  getBinding, eventsOfBinding, updateBindingProposal,
  copyTrustOverlay,
} from './event-store.mjs';
import { saveSnapshot } from './snapshot.mjs';
import { stateAt, stateBefore, trustReport, listCommits } from './history.mjs';
import { ensureMainCommit, ensureMainWorldline, commitManifest, getCommit, manifestOf } from './worldline-store.mjs';
import { cursorOfChapter, ensureOrderVersion } from './order.mjs';
import { explainDecision, validateEventSet } from './validation.mjs';
import { dependenciesFromEvents, recordDependencies, summarizeDependencies } from './dependencies.mjs';
import { markDownstreamStale } from './impact.mjs';
import { canonicalJson, cellKey, normalizeEvent, sha16, TEMPORAL_ALGORITHM_VERSION, TEMPORAL_SCHEMA_VERSION } from './schema.mjs';
import { sanitizeText, summarizeProposalEvents } from './extraction.mjs';
import { statePanelData } from './projection.mjs';
import { refreshCompatProjection } from './compat.mjs';
import * as Approvals from '../approval.mjs';
import { assertRestoreGenerationCurrent } from './restore-fence.mjs';
function guard(workId) {
  const schema = assertTemporalSchema();
  if (!schema.ok) throw new Error(`TEMPORAL_SCHEMA_MISSING:${(schema.missing || []).join(',')}`);
  return isTemporalEnabled(workId);
}
function appearancesOfEvents(events) {
  const out = [];
  for (const event of events || []) {
    for (const op of event.ops || []) {
      const cell = op.cell || {};
      if (cell.domain !== 'appearance' || op.type !== 'set') continue;
      const value = op.value && typeof op.value === 'object' ? op.value : {};
      out.push({ name: String(value.name || cell.predicate || ''), entity_id: value.entity_id || null, scene_index: value.scene_index ?? null });
    }
  }
  return out.filter((x) => x.name);
}
function cellsOfEvents(events) {
  const cells = new Set();
  for (const event of events || []) for (const op of event.ops || []) if (op && op.cell) {
    try {
      cells.add(JSON.stringify([op.cell.domain, op.cell.entityId, op.cell.predicate, op.cell.scope || 'canon', op.cell.scope === 'character' ? op.cell.holderId ?? null : null]));
    } catch { /* 结构非法事件由校验层报告 */ }
  }
  return [...cells];
}
/** 事件 payload 的确定性摘要（写入提交备注，便于审计与幂等）。 */
function eventDigest(events) {
  const parts = [];
  for (const event of events || []) for (const op of event.ops || []) {
    parts.push(`${(op.cell || {}).domain}:${(op.cell || {}).entityId}:${(op.cell || {}).predicate}=${op.type}`);
  }
  return parts.join(',');
}
/** 反查某绑定所在的主世界线提交（历史回执用；找不到返回 null）。 */
function commitOf(workId, bindingId) {
  for (const row of listCommits(Number(workId) || 0, 200)) {
    const commit = getCommit(row.id);
    if (!commit) continue;
    for (const id of Object.values(manifestOf(commit).chapters)) {
      if (String(id) === String(bindingId)) return row.id;
    }
  }
  return null;
}

/** 提案载荷（cursor + ops + 证据锚点）的确定性摘要：确认与审批都按它复核，防止绑定被篡改。 */
export function payloadHashOfEvents(events = []) {
  const payload = (events || []).map((e) => ({
    cursor: e.cursor || null,
    story_time: e.story_time || null,
    ops: (e.ops || []).map((op) => ({
      type: op.type,
      cell: op.cell || null,
      expected: op.expected === undefined ? null : op.expected,
      value: op.value === undefined ? null : op.value,
    })),
    evidence: (e.evidence || []).map((x) => ({
      narrative: x.narrative, quote: x.quote || '',
      paragraph: x.paragraph === undefined ? null : x.paragraph,
    })),
  }));
  return sha16(canonicalJson(payload));
}

/** 作者一次授权（一次性审批）的服务端预检：不匹配就拒绝，**绝不消费无关审批**（AC-43）。 */
function precheckApproval({ approvalId, op, workId, chapterId = null, baselineHash = '', binding = {} }) {
  const row = Approvals.getApproval(String(approvalId || ''));
  if (!row) return { ok: false, decision: 'rejected', reason: '审批不存在（可能已被清理）' };
  if (row.status !== 'active') return { ok: false, decision: 'rejected', reason: `审批状态为 ${row.status}（默认单次消费），不可再用` };
  if (String(row.op) !== String(op)) return { ok: false, decision: 'rejected', reason: `审批用于 ${row.op}，不能顶替 ${op}` };
  if (Number(row.work_id) !== Number(workId)) return { ok: false, decision: 'rejected', reason: '审批属于另一部作品（跨作品审批无效）' };
  if (row.chapter_id !== null && row.chapter_id !== undefined && Number(row.chapter_id) !== Number(chapterId)) {
    return { ok: false, decision: 'rejected', reason: `审批绑定的是第 #${row.chapter_id} 章，本次是 #${chapterId}` };
  }
  if (row.expires_at && String(row.expires_at) <= new Date().toISOString()) {
    return { ok: false, decision: 'rejected', reason: '审批已过期：请作者重新确认' };
  }
  if (baselineHash && row.baseline_hash && String(row.baseline_hash) !== String(baselineHash)) {
    return { ok: false, decision: 'rejected', reason: '审批所绑定的基线已变化（提案在其后发生修改）：本审批不适用，且未被消费' };
  }
  let want = {};
  try { want = JSON.parse(row.binding_json || '{}'); } catch { want = {}; }
  const problem = Approvals.checkBinding(String(row.op), want, binding || {});
  if (problem) return { ok: false, decision: 'rejected', reason: problem };
  return { ok: true, approval: row };
}

/** 事务收尾：把"审批消费失败"转成明确回执（且整事务回滚），其余异常原样抛出。 */
/**
 * 事务边界 + "把带结论的失败转回回执"。
 *
 * 两种错误载体都必须**先抛出**（只有抛出才能让 `withTransaction` 整体回滚），
 * 由本函数在事务外转回普通返回值：
 *   · `err.approvalVerdict` —— 审批消费失败；
 *   · `err.eventSetVerdict` —— D2（2026-10-16 修）：事件集校验未通过。
 *
 * D2 修改前的问题：`applyChapterEvents` 先 `insertEvents()`，校验失败时**直接 return** 结论，
 * 事务照常提交 → 事件行已入库却不被任何 binding 引用（孤儿行），历史回放看不到它，
 * 而下游失效判据却可能基于这份不完整事实计算。
 * 修法：校验失败改为**抛出**带 `eventSetVerdict` 的错误 → 整个事务（含已插入的事件行）回滚 →
 * 在这里把同一份结论**原样**转回调用方。因此对外契约（`{ok:false, decision, issues, event_ids}`）
 * 一个字都没变，变的只是"孤儿行不再留在库里"。（对应用户可见行为见 S03 的到期条件。）
 */
function commitOrRollback(run) {
  if (inTransaction()) return run();
  try {
    return withTransaction(run);
  } catch (e) {
    if (e && e.approvalVerdict) {
      return {
        ok: false, enabled: true, decision: 'rejected',
        reason: `审批消费失败：${e.approvalVerdict.reason || ''}`,
        issues: [{ code: 'APPROVAL_CONSUME_FAILED', detail: String(e.approvalVerdict.code || '') }],
      };
    }
    if (e && e.eventSetVerdict) return e.eventSetVerdict;
    throw e;
  }
}

/** 在事务内消费审批；失败抛出（由 commitOrRollback 转回执并整体回滚写入）。 */
function consumeApprovalOrThrow(approval, { op, workId, chapterId, baselineHash, binding }) {
  const verdict = Approvals.consumeApproval(String(approval.id), { op, workId, chapterId, baselineHash, binding, by: 'author' });
  if (!verdict.ok) {
    const err = new Error('APPROVAL_CONSUME_FAILED:' + verdict.code + ':' + verdict.reason);
    err.approvalVerdict = verdict;
    throw err;
  }
  return verdict.approval;
}

/**
 * 提案绑定的服务端复核（T2 §6.1）：契约 / 章序 / 输入快照（状态哈希 + 提交）/ payload hash。
 * 过期提案**原样保留**：只返回冲突原因，绝不套用到新正文（重新分析后由新提案取代）。
 */
export function verifyPendingContext({ workId, chapterId, binding, stored = [], before = null } = {}) {
  const w = Number(workId) || 0;
  const pending = (binding && ((binding.validation || {}).pending_context || (binding.contract_ref || {}).pending_context)) || null;
  if (!pending) {
    return { ok: false, decision: 'needs_review', reason: '提案缺少保存时绑定的输入上下文（旧版提案）：请对当前正文重新分析后再确认', issues: [{ code: 'PENDING_CONTEXT_MISSING' }], context: null };
  }
  const currentOrder = ensureOrderVersion(w);
  const contractVersion = String((pending.contract || {}).version || '');
  if (contractVersion && contractVersion !== TEMPORAL_SCHEMA_VERSION) {
    return { ok: false, decision: 'stale', reason: `契约版本已变化（提案 ${contractVersion} → 当前 ${TEMPORAL_SCHEMA_VERSION}）：请重新分析`, issues: [{ code: 'CONTRACT_CHANGED' }], context: pending };
  }
  if (pending.order_version_id && String(pending.order_version_id) !== String(currentOrder.id)) {
    return { ok: false, decision: 'stale', reason: '提案建立后章序发生了变化：提案已过期（保留可查），请重新分析', issues: [{ code: 'ORDER_CHANGED' }], context: pending };
  }
  if (pending.input_trusted === false) {
    return { ok: false, decision: 'needs_review', reason: '提案建立时上游尚不可信（章前状态不可用）：先补齐上游，再重新分析本章', issues: [{ code: 'INPUT_WAS_UNTRUSTED', detail: String(pending.input_unavailable_reason || '') }], context: pending };
  }
  const currentStateHash = before ? (before.state_content_hash || null) : null;
  const currentCommitId = before ? (before.commit_id || null) : null;
  if (pending.input_state_hash && currentStateHash && String(pending.input_state_hash) !== String(currentStateHash)) {
    return {
      ok: false, decision: 'stale',
      reason: '提案建立后章前状态发生了变化（上游有新确认）：该提案已过期（保留可查），请重新分析本章',
      issues: [{ code: 'INPUT_STATE_CHANGED', from: String(pending.input_state_hash), to: String(currentStateHash) }],
      context: pending,
    };
  }
  const payloadHash = payloadHashOfEvents(stored);
  const analysisPayload = ((binding.validation || {}).analysis || {}).payload_hash || null;
  const recordedPayload = pending.payload_hash || analysisPayload || null;
  if (recordedPayload && String(recordedPayload) !== String(payloadHash)) {
    return { ok: false, decision: 'needs_review', reason: '提案载荷与记录的分析结果不一致（绑定被改动或分析结果已更新）：请重新分析后再确认', issues: [{ code: 'PAYLOAD_HASH_MISMATCH' }], context: pending };
  }
  return {
    ok: true, decision: 'valid', payload_hash: payloadHash, context: pending,
    lineage_changed: !!(pending.input_commit_id && currentCommitId && String(pending.input_commit_id) !== String(currentCommitId)),
  };
}

/**
 * 重新分析前刷新提案的输入绑定（章前快照 / HEAD / 章序 / 输入状态哈希）。
 * 语义：分析结论只对"当时的输入"成立；输入变了必须重新分析——重新分析时绑定必须跟着更新，
 * 否则确认会被 verifyPendingContext 判为过期（这是有意的保护，不是故障）。
 */
/** 便捷入口：用当前存储复核 pending 绑定的输入是否仍有效（分析刷新与确认共用同一套规则）。 */
export function pendingInputCheck({ workId, chapterId, binding } = {}) {
  const before = stateBefore({ workId: Number(workId) || 0, chapterId: Number(chapterId) || 0 });
  if (before.ok === false || before.trusted !== true) {
    return { ok: false, decision: 'blocked', reason: '上游章节尚未验证通过：不能基于不可信前缀分析或确认' };
  }
  return verifyPendingContext({ workId, chapterId, binding, stored: eventsOfBinding(binding), before });
}
export function refreshPendingContext({ workId, chapterId, bindingId } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.refreshPendingContext');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('refreshPendingContext: 缺少 workId / chapterId');
  const binding = getBinding(bindingId);
  if (!binding || Number(binding.work_id) !== w || Number(binding.chapter_id) !== c) {
    return { ok: false, reason: '提案不存在或不属于该章' };
  }
  const orderVersion = ensureOrderVersion(w);
  const headCommit = ensureMainCommit(w);
  const before = stateBefore({ workId: w, chapterId: c });
  const inputTrusted = before.ok !== false && before.trusted === true;
  let snapshot = null;
  if (inputTrusted) {
    const cursor = cursorOfChapter(w, c, orderVersion.order);
    snapshot = saveSnapshot({
      workId: w, chapterId: c, orderVersionId: before.order_version_id || orderVersion.id,
      cursor: { chapter_index: cursor.chapter_index, scene_index: cursor.scene_index, boundary: 'before' },
      state: before.state, stateHash: before.state_content_hash || null, commitId: before.commit_id || '',
    });
  }
  const previous = (binding.validation || {}).pending_context || {};
  const context = {
    ...previous,
    contract: { id: 'story-state-temporal', version: TEMPORAL_SCHEMA_VERSION, algorithm: TEMPORAL_ALGORITHM_VERSION },
    order_version_id: orderVersion.id,
    head_commit_id: headCommit ? headCommit.id : null,
    input_snapshot_id: snapshot ? snapshot.id : null,
    input_state_hash: inputTrusted ? (before.state_content_hash || null) : null,
    input_commit_id: inputTrusted ? (before.commit_id || null) : null,
    input_trusted: inputTrusted,
    input_unavailable_reason: inputTrusted ? null : (before.stop ? String(before.stop.reason) : 'upstream_untrusted'),
    payload_hash: null,
    refreshed_at: new Date().toISOString(),
  };
  updateBindingProposal({ bindingId: binding.id, validation: { ...(binding.validation || {}), pending_context: context } });
  return { ok: true, context };
}

/**
 * 保存后处理（所有正文写入口统一调用；见 T2 的 8 个接入点）。
 * @returns {object} JSON 安全的回执
 */
export function recordContentSave({ workId, chapterId, contentHtml, origin = {} } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.recordContentSave');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('recordContentSave: 缺少 workId / chapterId');
  if (!guard(w)) return { enabled: false, work_id: w, chapter_id: c, recorded: false, reason: '该作品未开启时态故事状态引擎' };
  const run = () => {
    ensureMainCommit(w);
    const prevLatest = latestRevisionOf(c);
    const { revision, dedup } = recordRevision({ workId: w, chapterId: c, contentHtml, origin });
    if (dedup) {
      return { enabled: true, work_id: w, chapter_id: c, recorded: false, dedup: true, revision_id: revision.id, reason: '正文内容未变化：不产生新修订、不触发失效' };
    }
    // 仅格式变化（纯文本哈希不变）：沿用同一文本的既有事件挂到新修订上，不触发重复分析（AC-29）。
    const formatOnly = !!(prevLatest && String(prevLatest.id) !== String(revision.id)
      && String(prevLatest.text_hash) === String(revision.text_hash));
    const superseded = supersedePendingBindings(w, c);
    // T2 §6.1：提案必须绑定「作品 / 正文修订 / 输入快照 / HEAD / 章序 / 契约 / payload hash / 依赖 / 作者审批」。
    // 确认时由服务端逐项复核（verifyPendingContext）；过期提案原样保留，不套用到新正文。
    const orderVersion = ensureOrderVersion(w);
    const headCommit = ensureMainCommit(w);
    const before = stateBefore({ workId: w, chapterId: c });
    const inputTrusted = before.ok !== false && before.trusted === true;
    let inputSnapshot = null;
    if (inputTrusted) {
    const cursor = cursorOfChapter(w, c, orderVersion.order);
      inputSnapshot = saveSnapshot({
        workId: w, chapterId: c, orderVersionId: before.order_version_id || orderVersion.id,
        cursor: { chapter_index: cursor.chapter_index, scene_index: cursor.scene_index, boundary: 'before' },
        state: before.state, stateHash: before.state_content_hash || null, commitId: before.commit_id || '',
      });
    }
    let carried = null;
    if (formatOnly) {
      const sameText = listBindings(w, { chapterId: c, limit: 20 }).filter((x) => {
        if (!x.revision_id || !(x.event_ids || []).length) return false;
        const r = getRevision(x.revision_id);
        return !!(r && String(r.text_hash) === String(revision.text_hash));
      });
      // 优先沿用已经完成过分析的绑定（保留 analysis 状态，避免“格式修改后重新分析”）。
      carried = sameText.find((x) => String(((x.validation || {}).analysis || {}).status) === 'done') || sameText[0] || null;
    }
    const pendingContext = {
      contract: { id: 'story-state-temporal', version: TEMPORAL_SCHEMA_VERSION, algorithm: TEMPORAL_ALGORITHM_VERSION },
      kind: 'save_proposal_group',
      work_id: w, chapter_id: c,
      revision_id: revision.id, revision_text_hash: revision.text_hash,
      order_version_id: orderVersion.id,
      head_commit_id: headCommit ? headCommit.id : null,
      input_snapshot_id: inputSnapshot ? inputSnapshot.id : null,
      input_state_hash: inputTrusted ? (before.state_content_hash || null) : null,
      input_commit_id: inputTrusted ? (before.commit_id || null) : null,
      input_trusted: inputTrusted,
      input_unavailable_reason: inputTrusted ? null : (before.stop ? String(before.stop.reason) : 'upstream_untrusted'),
      payload_hash: carried ? payloadHashOfEvents(eventsOfBinding(carried)) : null,
      dependencies: carried ? summarizeDependencies(dependenciesFromEvents(eventsOfBinding(carried), { workId: w })) : [],
      created_at: new Date().toISOString(),
    };
    const binding = createBinding({
      workId: w, chapterId: c, revisionId: revision.id,
      eventIds: carried ? carried.event_ids : [], validity: 'pending',
      validation: carried
        ? {
            ...(carried.validation || {}), kind: 'proposal_group', revision_text_hash: revision.text_hash,
            pending_context: pendingContext,
            note: '仅格式变化：沿用同一文本的事件与结论，无需重新分析',
            analysis: {
              ...((carried.validation || {}).analysis || {}), status: 'done', carried_from: carried.id,
              note: '仅格式变化：沿用此前已确认的事件，无需重新分析',
            },
          }
        : { kind: 'save', note: '保存后等待分析与作者确认', revision_text_hash: revision.text_hash, pending_context: pendingContext },
      appearances: carried ? carried.appearances : [],
      contractRef: carried
        ? { ...(carried.contract_ref || {}), kind: 'save_proposal', origin: String(origin.kind || 'save'), revision_text_hash: revision.text_hash, pending_context: pendingContext }
        : { kind: 'save_proposal', origin: String(origin.kind || 'save'), revision_text_hash: revision.text_hash, pending_context: pendingContext },
    });
    return {
      enabled: true, work_id: w, chapter_id: c, recorded: true, dedup: false, format_only: formatOnly,
      revision_id: revision.id, binding_id: binding.id, superseded_pending: superseded,
      carried_events: carried ? (carried.event_ids || []).length : 0,
      pending_context: pendingContext,
      invalidated: { mode: 'pending_stop', note: '默认 HEAD 查询将在此章停住；下游必须在确认后重新验证。' },
    };
  };
  return inTransaction() ? run() : withTransaction(run);
}
/**
 * 作者确认一批事件（正文必须已有修订；同一内容 + 同一事件集幂等）。
 * @param {object} args
 * @param {number} args.workId
 * @param {number} args.chapterId
 * @param {Array} args.events 原始事件（normalizeEvent 形状，revision_id 可缺省=本章最新修订）
 * @param {string} [args.source] 来源标记（author_confirm / author_correction / import_rebuild）
 * @param {string} [args.author] 作者标识（审计用）
 * @param {string|null} [args.expectedHead] HEAD CAS；默认=当前 HEAD
 */
export function applyChapterEvents({ workId, chapterId, events = [], source = 'author_confirm', author = 'author', expectedHead = null, contentHtml = null, approval = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.applyChapterEvents');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('applyChapterEvents: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, decision: 'disabled', reason: '该作品未开启时态故事状态引擎' };
  const run = () => {
    if (contentHtml !== null && contentHtml !== undefined) {
      recordRevision({ workId: w, chapterId: c, contentHtml, origin: { kind: 'confirm_input' } });
    }
    const revision = latestRevisionOf(c);
    if (!revision) {
      return { ok: false, enabled: true, decision: 'blocked', reason: '该章节还没有任何正文修订：先保存正文或随确认提供 content_html。', issues: [] };
    }
    ensureMainCommit(w);
    const before = stateBefore({ workId: w, chapterId: c });
    const upstreamTrusted = before.ok !== false && before.trusted === true;
    let stored = [];
    try {
      const normalized = (events || []).map((e) => normalizeEvent(e, { workId: w, chapterId: c, revisionId: revision.id }));
      stored = insertEvents(normalized);
    } catch (e) {
      return { ok: false, enabled: true, decision: 'conflict', reason: `事件结构非法：${e.message}`, issues: [{ code: 'EVENT_NORMALIZE_FAILED', message: String(e.message || e) }], revision_id: revision.id };
    }
    const report = validateEventSet({ workId: w, chapterId: c, revision, events: stored, inputState: before.state, upstreamTrusted });
    if (report.decision !== 'valid') {
      // D2：**不能**在这里直接 return —— 那会让上面 `insertEvents()` 插进去的事件行随事务一并提交，
      // 形成"没有 binding 引用、历史回放也看不到"的孤儿行。改为抛出带结论的错误 → 整体回滚 →
      // 由 commitOrRollback 把同一份结论原样转回（对外契约不变）。
      const err = new Error(`EVENT_SET_NOT_VALID:${report.decision}`);
      err.eventSetVerdict = {
        ok: false, enabled: true, decision: report.decision, reason: explainDecision(report),
        issues: [...report.conflicts, ...report.unresolved], revision_id: revision.id,
        event_ids: stored.map((e) => e.id), upstream_trusted: upstreamTrusted,
      };
      throw err;
    }
    const finalized = finalizeValidGroup({ workId: w, chapterId: c, revision, stored, report, before, source, author, expectedHead });
    if (finalized && finalized.ok && approval && approval.id) {
      consumeApprovalOrThrow(approval, {
        op: String(approval.op || 'temporal_apply'), workId: w, chapterId: c,
        baselineHash: String(approval.baselineHash || ''), binding: approval.binding || {},
      });
      finalized.approval = { id: String(approval.id), op: String(approval.op || 'temporal_apply'), consumed: true };
    }
    return finalized;
  };
  return commitOrRollback(run);}
/**
 * 校验通过后的统一收尾（作者确认 与 提案确认 共用）：
 * 快照 → valid 绑定 → 提交（HEAD CAS）→ 复制信任覆盖 → 下游 stale → 依赖索引。
 * 任何一步失败由调用方的事务整体回滚；重复调用按内容寻址幂等。
 */
function finalizeValidGroup({ workId: w, chapterId: c, revision, stored, report, before, source, author, expectedHead = null, assumptions = [] }) {
  const orderVersion = ensureOrderVersion(w);
  const cursor = cursorOfChapter(w, c, orderVersion.order);
  const inputSnap = saveSnapshot({
    workId: w, chapterId: c, orderVersionId: before.order_version_id || orderVersion.id,
    cursor: { chapter_index: cursor.chapter_index, scene_index: cursor.scene_index, boundary: 'before' },
    state: before.state, stateHash: before.state_content_hash || null, commitId: before.commit_id || '',
  });
  const eventHashes = stored.map((e) => e.event_hash);
  const outputSnap = saveSnapshot({
    workId: w, chapterId: c, orderVersionId: orderVersion.id, cursor,
    state: report.output_state, stateHash: report.output_state_hash || null,
    commitId: before.commit_id || '', revisionIds: [revision.id], eventHashes,
  });
  const appearances = appearancesOfEvents(stored);
  const binding = createBinding({
    workId: w, chapterId: c, revisionId: revision.id, eventIds: stored.map((e) => e.id), validity: 'valid',
    inputSnapshotId: inputSnap.id, outputSnapshotId: outputSnap.id,
    validation: {
      decision: 'valid', checked: report.checked, state_content_hash: report.output_state_hash, input_state_hash: report.input_state_hash,
      // 行动前提随确认保留（去重、截断）；复核与影响分析按它检查动机/资源/承诺/知识。
      assumptions: (assumptions || []).slice(0, 40).map((a) => ({
        kind: String((a && a.kind) || 'reason'),
        statement: sanitizeText(String((a && a.statement) || ''), 200).trim(),
        quote: sanitizeText(String((a && a.quote) || ''), 200).trim(),
      })).filter((a) => a.statement),
    },
    appearances,
    contractRef: { kind: 'author_confirm', source, author, revision_text_hash: revision.text_hash, state_content_hash: report.output_state_hash, contract_version: TEMPORAL_SCHEMA_VERSION },
  });
  if (!binding.output_snapshot_id) throw new Error('BINDING_OUTPUT_SNAPSHOT_REQUIRED');
  const parentCommitId = before.commit_id || null;
  const { commit, reused } = commitManifest({
    workId: w, worldlineId: ensureMainWorldline(w).id, parentCommitId,
    orderVersionId: orderVersion.id, chapters: { [String(c)]: binding.id },
    note: `${source}:${c}:${binding.id}`, expectedHead: expectedHead === null ? parentCommitId : expectedHead,
  });
  copyTrustOverlay({ workId: w, fromCommitId: parentCommitId, toCommitId: commit.id, exceptBindingIds: [binding.id] });
  const impact = markDownstreamStale({
    workId: w, fromChapterId: c, commitId: commit.id, reason: `${source}:upstream_changed`,
    changedCells: cellsOfEvents(stored),
  });
  supersedePendingBindings(w, c, { exceptId: binding.id });
  const deps = recordDependencies({ workId: w, bindingId: binding.id, events: stored });
  // 兼容视图（characters.status / character_relations）只从**已确认状态**单向投影；旧字段不再直写（AC-44）。
  const compat = refreshCompatProjection({ workId: w, state: report.output_state, commitId: commit.id });
  return {
    ok: true, enabled: true, decision: 'valid', work_id: w, chapter_id: c, compat,
    revision_id: revision.id, event_ids: stored.map((e) => e.id),
    binding_id: binding.id, commit_id: commit.id, commit_reused: !!reused,
    input_snapshot_id: inputSnap.id, output_snapshot_id: outputSnap.id,
    state_content_hash: report.output_state_hash,
    appearances, dependencies: summarizeDependencies(deps),
    invalidated: impact.applied,
    validation: { checked: report.checked, decision: report.decision },
  };
}
/** 章节状态面板（正文下方「本章状态」的真实数据源）。 */
export function chapterPanel({ workId, chapterId, boundary = 'after', includeFull = false } = {}) {
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('chapterPanel: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  return { enabled: true, ...statePanelData({ workId: w, chapterId: c, boundary, includeFull }) };
}
/** 历史查询（透传 history.stateAt 的门控包装）。 */
export function stateAtChapter({ workId, chapterId, boundary = 'after', commitId = null, worldlineId = null } = {}) {
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('stateAtChapter: 缺少 workId / chapterId');
  if (!isTemporalEnabled(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  const view = stateAt({ workId: w, chapterId: c, boundary, commitId, worldlineId });
  return { enabled: true, ...view, state_json: view.state_json || Object.fromEntries(view.state.entries()) };
}
/** 引擎总览（设置页与验收脚本共用）。 */
export function temporalOverview(workId, { commitLimit = 10 } = {}) {
  const w = Number(workId) || 0;
  const config = getTemporalConfig(w);
  const schema = assertTemporalSchema();
  let head = null;
  let trust = null;
  let commits = [];
  if (config.enabled && schema.ok) {
    try {
      head = ensureMainCommit(w);
      trust = trustReport({ workId: w });
      commits = listCommits(w, commitLimit);
    } catch {
      head = null;
      trust = null;
      commits = [];
    }
  }
  return {
    ok: true, work_id: w, config, schema_ok: schema.ok, missing_tables: schema.missing || [],
    head_commit_id: head ? head.id : null,
    order_version_id: head ? head.order_version_id : null,
    manifest_size: head ? Object.keys(manifestOf(head).chapters).length : 0,
    trust, commits,
    version: 1,
  };
}
export { setTemporalConfig };


/** 本章待确认提案（分析目标）：唯一入口，避免各处自己拼 pending 判断。 */
export function analysisTarget({ workId, chapterId } = {}) {
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('analysisTarget: 缺少 workId / chapterId');
  if (!guard(w)) return { enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  const revision = latestRevisionOf(c);
  const pending = listBindings(w, { chapterId: c, validity: 'pending', limit: 20 })
    .find((b) => String((b.contract_ref || {}).kind) === 'save_proposal') || null;
  if (!revision) return { enabled: true, work_id: w, chapter_id: c, status: 'no_content', revision: null, binding: null };
  if (!pending) return { enabled: true, work_id: w, chapter_id: c, status: 'up_to_date', revision, binding: null };
  if (String(pending.revision_id) !== String(revision.id)) {
    return { enabled: true, work_id: w, chapter_id: c, status: 'stale', revision, binding: pending };
  }
  const analysis = (pending.validation || {}).analysis || {};
  return { enabled: true, work_id: w, chapter_id: c, status: analysis.status || 'pending', revision, binding: pending, analysis };
}
/** 分析上下文：章前状态（权威来源）+ 已知实体名（避免模型自造名字）。 */
export function analysisContext({ workId, chapterId } = {}) {
  const t = analysisTarget({ workId, chapterId });
  if (!t.enabled) return t;
  if (!t.revision) return { ...t, ok: false, reason: '该章节还没有正文修订：先保存正文', code: 'NO_CONTENT' };
  const w = t.work_id;
  const c = t.chapter_id;
  // HEAD 提交的章序版本可能落后（插图/删章/一键成书插入章节后尚未确认新绑定）：先同步章序提交，
  // 否则新章节被判 chapter_not_in_order，每次分析都失败「章前状态不可用」。
  ensureMainCommit(w);
  const before = stateBefore({ workId: w, chapterId: c });
  if (before.ok === false) {
    // P1-1：不再只回一句笼统的「章前状态不可用」——把机器可判的 code / stop / 章序版本暴露出来，
    // 调用方（分析任务/运行诊断/作者界面）能直接看出是章序落后还是上游未确认。**绝不自动确认 binding。**
    const stop = before.stop || null;
    const code = String((stop && stop.reason) || before.reason || 'state_before_unavailable');
    const detail = String((stop && stop.detail) || before.reason || '');
    let currentOrderVersionId = null;
    try { currentOrderVersionId = ensureOrderVersion(w).id; } catch { currentOrderVersionId = null; }
    return {
      ...t, ok: false,
      reason: `章前状态不可用：${code}${detail ? `（${detail}）` : ''}`,
      code,
      detail,
      diagnosis: {
        code,
        stop,
        detail,
        chapter_id: c,
        commit_id: before.commit_id || null,
        order_version_id: before.order_version_id || null,
        current_order_version_id: currentOrderVersionId,
        advisory: code === 'chapter_not_in_order'
          ? '章节不在 HEAD 提交的章序版本里：已尝试同步章序；若仍失败请重新保存正文或为这章建立修订后再分析（不会自动确认任何绑定）'
          : '上游章节尚未确认/处于阻塞状态：先由作者确认上游章节，再重新分析本章（不会自动确认任何绑定）',
      },
    };
  }
  const names = (sql) => db.prepare(sql).all(w).map((r) => String(r.name || r.title || '')).filter(Boolean);
  return {
    ...t, ok: true,
    boundary: 'before',
    commit_id: before.commit_id || null,
    trusted: !!before.trusted,
    stop: before.stop || null,
    warning: before.trusted ? '' : `章前状态不完整：${before.stop ? `${before.stop.reason}${before.stop.detail ? `（${before.stop.detail}）` : ''}` : '可信前缀未知'}；本次分析仅基于可信前缀内的事实`,
    state_json: Object.fromEntries(before.state.entries()),
    known: {
      // NR-12：分析上下文的已知实体名只列活跃角色，归档角色不得被当成可再出场的实体。
      characters: names('SELECT name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY id ASC'),
      plotlines: names('SELECT title FROM plotlines WHERE work_id = ? ORDER BY id ASC'),
      terms: names('SELECT title FROM terms WHERE work_id = ? ORDER BY id ASC'),
    },
  };
}

/**
 * P1-1：状态层健康诊断（只读，不写任何表、不自动确认 binding）。
 * 回答「作品开启了 story_state/temporal，而这一章的状态层现在到底是什么」：
 *   · ok       有可信且有内容的已确认状态；
 *   · empty    已开启但没有任何已确认事实（如新章尚未保存/确认）；
 *   · pending  存在待确认绑定或待确认分析（含分析 failed 计数与最近错误）；
 *   · failed   时态表缺失 / 章前状态不可用（带明确 code 与 detail）；
 *   · disabled 未开启。
 * 供 OCB 上下文装配写 warning + 运行页/完成页/导出清单明示（不再静默为空）。
 * 返回的 warnings 形如「story_state: empty（…）」「story_state: pending（…）」，可直接展示。
 */
export function storyStateDiagnosis({ workId, chapterId = null } = {}) {
  const w = Number(workId) || 0;
  if (!w) throw new Error('storyStateDiagnosis: 缺少 workId');
  const c = Number(chapterId) > 0 ? Number(chapterId) : null;
  const config = getTemporalConfig(w);
  const schema = assertTemporalSchema();
  const enabled = !!(config.enabled || config.story_state_enabled);
  const facts = {
    state_events: 0,
    valid_bindings: 0, pending_bindings: 0, superseded_bindings: 0, other_bindings: 0,
    chapter_valid_bindings: 0, chapter_pending_bindings: 0,
    analysis: { queued: 0, running: 0, done: 0, failed: 0, last_error: '' },
    chapter_analysis: null,
    visible_facts: 0,
  };
  const base = {
    work_id: w, chapter_id: c, enabled,
    story_state_enabled: !!config.story_state_enabled,
    temporal_enabled: !!config.enabled,
    schema_ok: !!schema.ok,
    status: 'disabled',
    summary: '未开启故事状态/时态引擎',
    warnings: [],
    facts, trusted: null, stop: null, chapter: null,
  };
  if (!enabled) return base;
  if (!schema.ok) {
    const msg = `story_state: failed（时态状态表缺失：${(schema.missing || []).join(',')}）`;
    return { ...base, status: 'failed', summary: msg, warnings: [msg] };
  }
  try {
    const bindingsOf = (sql, params) => {
      const out = { valid: 0, pending: 0, superseded: 0, other: 0 };
      for (const row of db.prepare(sql).all(...params)) {
        const validity = String(row.validity || '');
        const n = Number(row.c) || 0;
        if (validity === 'valid') out.valid += n;
        else if (validity === 'pending') out.pending += n;
        else if (validity === 'superseded') out.superseded += n;
        else out.other += n;
      }
      return out;
    };
    const workBindings = bindingsOf('SELECT validity, COUNT(*) AS c FROM story_chapter_bindings WHERE work_id = ? GROUP BY validity', [w]);
    facts.valid_bindings = workBindings.valid;
    facts.pending_bindings = workBindings.pending;
    facts.superseded_bindings = workBindings.superseded;
    facts.other_bindings = workBindings.other;
    if (c) {
      const chBindings = bindingsOf('SELECT validity, COUNT(*) AS c FROM story_chapter_bindings WHERE work_id = ? AND chapter_id = ? GROUP BY validity', [w, c]);
      facts.chapter_valid_bindings = chBindings.valid;
      facts.chapter_pending_bindings = chBindings.pending;
    }
    try {
      facts.state_events = Number(db.prepare(c
        ? 'SELECT COUNT(*) AS n FROM story_state_events WHERE work_id = ? AND chapter_id = ?'
        : 'SELECT COUNT(*) AS n FROM story_state_events WHERE work_id = ?').get(...(c ? [w, c] : [w])).n) || 0;
    } catch { facts.state_events = 0; }
    try {
      const rows = db.prepare(`SELECT status, last_error, COUNT(*) AS c FROM story_analysis_tasks
        WHERE work_id = ? AND kind = 'analysis'${c ? ' AND chapter_id = ?' : ''}
        GROUP BY status, last_error`).all(...(c ? [w, c] : [w]));
      for (const row of rows) {
        const status = String(row.status || '');
        const n = Number(row.c) || 0;
        if (status in facts.analysis) facts.analysis[status] += n;
        if (status === 'failed' && row.last_error) facts.analysis.last_error = String(row.last_error).slice(0, 200);
      }
      if (c) {
        const latest = db.prepare(`SELECT status, last_error, updated_at_ms FROM story_analysis_tasks
          WHERE work_id = ? AND chapter_id = ? AND kind = 'analysis' ORDER BY id DESC LIMIT 1`).get(w, c) || null;
        facts.chapter_analysis = latest ? { status: String(latest.status || ''), last_error: String(latest.last_error || '').slice(0, 200) } : null;
      }
    } catch { /* 分析任务表缺失时按无任务处理 */ }
    const target = c ? analysisTarget({ workId: w, chapterId: c }) : null;
    const before = c ? stateBefore({ workId: w, chapterId: c }) : null;
    const analysisMeta = target && target.binding ? ((target.binding.validation || {}).analysis || {}) : {};
    const chapterAnalysisStatus = String((target && target.analysis && target.analysis.status) || analysisMeta.status || '');
    const chapterAnalysisError = String((target && target.analysis && target.analysis.error) || analysisMeta.error || '').slice(0, 200);
    const beforeOk = !before || before.ok !== false;
    const trusted = before ? !!before.trusted && beforeOk : null;
    const stop = before ? (before.stop || null) : null;
    const visibleFacts = before && before.state ? before.state.size : 0;
    facts.visible_facts = visibleFacts;
    const chapterFailed = chapterAnalysisStatus === 'failed' || !!(facts.chapter_analysis && facts.chapter_analysis.status === 'failed');
    const chapterPending = ['pending', 'queued', 'running'].includes(chapterAnalysisStatus)
      || !!(facts.chapter_analysis && ['queued', 'running'].includes(facts.chapter_analysis.status));
    const pendingLike = facts.pending_bindings > 0 || facts.chapter_pending_bindings > 0 || chapterPending
      || !!(stop && stop.reason === 'pending');
    const failedTaskCount = facts.analysis.failed + (chapterFailed && !(facts.chapter_analysis && facts.chapter_analysis.status === 'failed') && chapterAnalysisStatus === 'failed' ? 1 : 0);
    const lastError = chapterAnalysisError || (facts.chapter_analysis && facts.chapter_analysis.last_error) || facts.analysis.last_error;
    const detailParts = [];
    let status = 'empty';
    if (c && before && before.ok === false) {
      const code = String((stop && stop.reason) || before.reason || 'state_before_unavailable');
      const detail = String((stop && stop.detail) || '');
      const noRevisionYet = !!(target && (target.status === 'no_content' || !target.revision));
      if (noRevisionYet && code === 'chapter_not_in_order') {
        status = 'empty';
        detailParts.push(`章序尚未同步（${code}）：本章还没有正文修订，首次保存正文时会自动建立章序同步提交`);
      } else {
        status = 'failed';
        detailParts.push(`章前状态不可用：${code}${detail ? `（${detail}）` : ''}`);
        detailParts.push('不自动确认任何绑定；请先确认上游或重新保存本章后再分析');
      }
    } else if (trusted === true && visibleFacts > 0 && !chapterFailed) {
      status = 'ok';
    } else if (pendingLike || chapterFailed) {
      status = 'pending';
      if (facts.pending_bindings > 0) detailParts.push(`待确认绑定 ${facts.pending_bindings} 条（时态状态须作者确认后才进入正典）`);
      if (chapterFailed) detailParts.push(`本章分析失败${chapterAnalysisError ? `：${chapterAnalysisError}` : ''}`);
      else if (chapterPending) detailParts.push(`本章分析进行中（${chapterAnalysisStatus}）`);
    } else {
      status = 'empty';
      if (c && target && target.status === 'no_content') detailParts.push('本章尚无正文修订');
      if (facts.valid_bindings === 0) detailParts.push('尚无可信已确认状态绑定');
    }
    if (failedTaskCount > 0 && status !== 'failed') {
      detailParts.push(`分析失败 ${failedTaskCount} 条${lastError ? `（最近错误：${lastError}）` : ''}`);
    }
    if (trusted === false && beforeOk && stop && status !== 'failed' && !detailParts.some((p) => p.includes('可信前缀'))) {
      detailParts.push(`可信前缀停在 ${stop.reason || 'unknown'}${stop.chapter_id ? `（章节 #${stop.chapter_id}）` : ''}`);
    }
    const summary = `story_state: ${status}${detailParts.length ? `（${detailParts.join('；')}）` : ''}`;
    const warnings = status === 'ok' ? [] : [summary];
    if (status === 'pending' && failedTaskCount > 0) warnings.push(`story_state 分析失败 ${failedTaskCount} 条${lastError ? `：${lastError}` : ''}`);
    return {
      ...base,
      status,
      summary,
      warnings,
      trusted,
      stop,
      analysis_failed: failedTaskCount,
      chapter: c ? {
        target_status: target ? String(target.status || '') : '',
        analysis_status: chapterAnalysisStatus || '',
        analysis_error: chapterAnalysisError,
        task_status: facts.chapter_analysis ? facts.chapter_analysis.status : '',
        pending_binding: facts.chapter_pending_bindings > 0,
        valid_binding: facts.chapter_valid_bindings > 0,
      } : null,
    };
  } catch (e) {
    const msg = `story_state: failed（状态诊断失败：${e && e.message ? e.message : e}）`;
    return { ...base, status: 'failed', summary: msg, warnings: [msg] };
  }
}
/** 开始分析：pending → running（CAS；过期或被替代的分析不得回写）。 */
export function beginAnalysis({ workId, chapterId, expectedBindingId = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.beginAnalysis');
  const t = analysisTarget({ workId, chapterId });
  if (!t.enabled) return { ...t, ok: false };
  if (t.status === 'no_content' || t.status === 'up_to_date') return { ...t, ok: false };
  if (!t.binding) return { ...t, ok: false, reason: '没有待确认提案' };
  if (expectedBindingId && String(t.binding.id) !== String(expectedBindingId)) {
    return { ok: false, enabled: true, work_id: t.work_id, chapter_id: t.chapter_id, status: 'stale', reason: '提案已被新的保存替代' };
  }
  const current = t.analysis || {};
  if (current.status === 'running' && current.lease_expires_at && Date.parse(current.lease_expires_at) > Date.now()) {
    return { ok: false, enabled: true, work_id: t.work_id, chapter_id: t.chapter_id, status: 'running', reason: '已有分析在进行中', binding_id: t.binding.id };
  }
  const run = () => {
    // 分析必须针对**当前**输入：刷新章前快照/HEAD/章序绑定，并清空上一次分析的载荷哈希。
    const refreshed = refreshPendingContext({ workId: t.work_id, chapterId: t.chapter_id, bindingId: t.binding.id });
    const fresh = refreshed.ok ? getBinding(t.binding.id) : t.binding;
    const requestId = 'an_' + sha16(`${t.work_id}|${t.chapter_id}|${t.binding.id}|${(Number(current.attempts) || 0) + 1}`);
    const analysis = {
      ...current, status: 'running', request_id: requestId,
      attempts: (Number(current.attempts) || 0) + 1,
      started_at: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    };
    updateBindingProposal({ bindingId: t.binding.id, validation: { ...(fresh.validation || {}), analysis } });
    return { ok: true, enabled: true, work_id: t.work_id, chapter_id: t.chapter_id, status: 'running', revision_id: t.revision.id, binding_id: t.binding.id, analysis, pending_context: (fresh.validation || {}).pending_context || null };
  };
  return commitOrRollback(run);
}
/**
 * P08（2026-10-18）：分析 attempt 的 fencing 判据。
 *
 * 竞争形状：worker A 开始分析（request_id=A）→ 租约过期 → worker B 重新开始（request_id=B）
 * → A 晚到的结果回来。旧实现只校验 binding 是否 pending / revision 是否最新，不校验
 * "这次完成动作属于哪个 attempt"，于是 A 可以把 B 正在跑（甚至已经写的）结果覆盖掉。
 *
 * 判据：只有当前 running attempt 的 token 才允许回写；没有 running attempt 的历史路径
 *（直接对 pending 绑定调用 completeAnalysis 的离线夹具）不受影响，因为没有可被覆盖的租约。
 */
export function analysisFenceVerdict(analysis, { requestId = '', attempt = null } = {}) {
  const a = analysis || {};
  if (!a.request_id) return { ok: true };
  const got = String(requestId || '').trim();
  if (!got) {
    // 没有记录过 token 的绑定不受影响；有记录且当前正在跑时，缺 token 一律拒绝。
    if (a.status === 'running') {
      return { ok: false, reason: '缺少分析 attempt 的 fencing token（request_id）：拒绝回写，避免旧 worker 覆盖当前结果' };
    }
    return { ok: true };
  }
  // 只要提交的 token 与记录不符，**无论当前状态是 running 还是 done** 都拒绝：
  // 旧 attempt 的"完成"晚于新 attempt 完成时，不能把旧结果叠加到新结果上。
  if (got !== String(a.request_id)) {
    return { ok: false, reason: `fencing token 不匹配（当前 ${a.request_id}，提交 ${got}）：旧 attempt 的结果不得回写` };
  }
  if (attempt !== null && attempt !== undefined && Number(attempt) !== Number(a.attempts)) {
    return { ok: false, reason: `attempt 不匹配（当前 ${a.attempts}，提交 ${attempt}）：旧 attempt 的结果不得回写` };
  }
  return { ok: true };
}
/** 分析完成：把候选事件挂到待确认绑定上（**不写正式状态**，等作者确认）。 */
export function completeAnalysis({ workId, chapterId, bindingId, events = [], assumptions = [], provider = 'model', model = '', inputHash = '', resultHash = '', issues = [], requestId = '', attempt = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.completeAnalysis');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('completeAnalysis: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  const run = () => {
    const binding = getBinding(bindingId);
    if (!binding || Number(binding.work_id) !== w || Number(binding.chapter_id) !== c) {
      return { ok: false, enabled: true, decision: 'rejected', reason: '提案不存在或不属于该章' };
    }
    if (binding.validity !== 'pending') {
      return { ok: false, enabled: true, decision: 'stale', reason: `提案已 ${binding.validity}：过期分析结果不得回写` };
    }
    const revision = latestRevisionOf(c);
    if (!revision || String(revision.id) !== String(binding.revision_id)) {
      return { ok: false, enabled: true, decision: 'stale', reason: '保存了更新的正文：分析结果已过期' };
    }
    // P08：在写事件之前先核对 fencing token —— 不匹配时**零副作用**。
    const currentAnalysis = (binding.validation || {}).analysis || {};
    const fence = analysisFenceVerdict(currentAnalysis, { requestId, attempt });
    if (!fence.ok) {
      return { ok: false, enabled: true, decision: 'stale', reason: fence.reason, binding_id: binding.id };
    }
    // 同一 attempt 重复完成：幂等回执（不重复写事件，也不把已完成的结果再叠加一次）。
    if (currentAnalysis.status === 'done' && currentAnalysis.request_id && String(requestId) === String(currentAnalysis.request_id)) {
      return {
        ok: true, enabled: true, status: 'done', repeated: true, binding_id: binding.id, revision_id: binding.revision_id,
        event_ids: Array.isArray(binding.event_ids) ? binding.event_ids : [],
        proposal: (binding.contract_ref || {}).proposal || null,
        dependencies: (binding.contract_ref || {}).dependencies || null,
        issues: currentAnalysis.issues || [],
      };
    }
    let stored = [];
    try {
      const revisionId = binding.revision_id;
      stored = insertEvents((events || []).map((e) => normalizeEvent(e, { workId: w, chapterId: c, revisionId })));
    } catch (e) {
      return { ok: false, enabled: true, decision: 'needs_review', reason: `事件结构非法：${e.message}`, issues: [{ code: 'EVENT_INVALID', message: String(e.message || e) }] };
    }
    const summary = summarizeProposalEvents(stored);
    const deps = dependenciesFromEvents(stored, { workId: w, bindingId: binding.id });
    // 行动前提（T3 §7.1）：随提案组一起等待作者确认；确认后随 valid 绑定保留，供隐性因果复核使用。
    const cleanAssumptions = (assumptions || []).slice(0, 40).map((a) => ({
      kind: String((a && a.kind) || 'reason'),
      statement: sanitizeText(String((a && a.statement) || ''), 200).trim(),
      quote: sanitizeText(String((a && a.quote) || ''), 200).trim(),
    })).filter((a) => a.statement);
    const analysis = {
      ...((binding.validation || {}).analysis || {}),
      status: 'done', provider, model,
      finished_at: new Date().toISOString(),
      input_hash: inputHash, result_hash: resultHash,
      payload_hash: payloadHashOfEvents(stored),
      payload_dependencies: summarizeDependencies(deps),
      assumptions_count: cleanAssumptions.length,
      issues: (issues || []).slice(0, 20), summary,
    };
    const updated = updateBindingProposal({
      bindingId: binding.id,
      eventIds: stored.map((e) => e.id),
      appearances: appearancesOfEvents(stored),
      validation: { ...(binding.validation || {}), kind: 'proposal_group', revision_text_hash: revision.text_hash, assumptions: cleanAssumptions, analysis },
      contractRef: { ...(binding.contract_ref || {}), kind: 'save_proposal', payload_hash: payloadHashOfEvents(stored), proposal: summary, dependencies: summarizeDependencies(deps) },
    });
    return {
      ok: true, enabled: true, status: 'done', binding_id: updated.id, revision_id: revision.id,
      event_ids: stored.map((e) => e.id), proposal: summary, dependencies: summarizeDependencies(deps), issues: analysis.issues,
    };
  };
  return inTransaction() ? run() : withTransaction(run);
}
/** 分析失败 / 未运行（无模型）：如实记录，保存本身不受影响。 */
export function finishAnalysis({ workId, chapterId, bindingId, status = 'failed', error = '', provider = 'model', requestId = '', attempt = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.finishAnalysis');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('finishAnalysis: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c };
  const binding = getBinding(bindingId);
  if (!binding || binding.validity !== 'pending') return { ok: false, enabled: true, reason: '提案不存在或已不是待确认状态' };
  // P08：旧 attempt 的失败回调同样不得改写当前任务状态（否则会把新 attempt 标成 failed）。
  const fence = analysisFenceVerdict((binding.validation || {}).analysis || {}, { requestId, attempt });
  if (!fence.ok) return { ok: false, enabled: true, decision: 'stale', status: 'stale', reason: fence.reason, binding_id: binding.id };
  const analysis = {
    ...((binding.validation || {}).analysis || {}),
    status: String(status), provider,
    error: sanitizeText(error, 300),
    finished_at: new Date().toISOString(),
  };
  updateBindingProposal({ bindingId: binding.id, validation: { ...(binding.validation || {}), analysis } });
  return { ok: true, enabled: true, status: analysis.status, binding_id: binding.id, analysis };
}
/** 本章统一提案组（界面一次确认的对象）。 */
export function listProposalGroups({ workId, chapterId = null, limit = 20 } = {}) {
  const w = Number(workId) || 0;
  if (!w) throw new Error('listProposalGroups: 缺少 workId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, proposals: [] };
  const rows = listBindings(w, { chapterId, validity: 'pending', limit });
  const proposals = rows
    .filter((b) => String((b.contract_ref || {}).kind) === 'save_proposal')
    .map((b) => ({
      binding_id: b.id, chapter_id: b.chapter_id, revision_id: b.revision_id,
      created_at: b.created_at,
      status: ((b.validation || {}).analysis || {}).status || 'pending',
      analysis: (b.validation || {}).analysis || {},
      proposal: (b.contract_ref || {}).proposal || { events: 0, ops: 0, by_domain: {} },
      event_ids: b.event_ids || [],
      input_snapshot_id: b.input_snapshot_id,
      output_snapshot_id: b.output_snapshot_id,
      pending_context: (b.validation || {}).pending_context || null,
    }));
  return { ok: true, enabled: true, work_id: w, chapter_id: chapterId, proposals };
}
/** 作者确认一个提案组（原子：校验 → 提交 → 信任覆盖 → 下游 stale → 依赖）。 */
export function confirmBinding({ workId, chapterId, bindingId, expectedHead = null, source = 'author_confirm', author = 'author', approvalId = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.confirmBinding');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('confirmBinding: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  const run = () => {
    const binding = getBinding(bindingId);
    if (!binding || Number(binding.work_id) !== w || Number(binding.chapter_id) !== c) {
      return { ok: false, enabled: true, decision: 'rejected', reason: '提案不存在或不属于该章' };
    }
    const revision = getRevision(binding.revision_id);
    if (!revision) return { ok: false, enabled: true, decision: 'blocked', reason: '提案引用的正文修订不存在' };
    // D5（2026-10-16 修）：**输入复核必须先于"复用回执"**。
    // 修改前：`binding.validity === 'valid'` 的早退发生在任何输入/信任复核之前，
    // 于是"先确认、之后又保存了新正文、再重放确认"会拿到 ok+reused——作者会以为当前状态就是这个提案的样子，
    // 实际上该提案早已被更新的正文取代。
    // 现在：先把"是否已被更新的正文取代"这条**输入**判据提到所有早退之前（两条早退路径共用）。
    // ⚠️ 不变的部分：立刻重放（中间没有新保存）仍返回 `reused: true`——上面那些幂等断言靠的就是它。
    const latest = latestRevisionOf(c);
    const supersededByNewerText = latest
      && String(latest.id) !== String(revision.id)
      && String(latest.text_hash) !== String(revision.text_hash);
    if (binding.validity !== 'pending') {
      // 幂等：已经确认过的同一提案（或同内容同事件集的 valid 绑定）直接返回成功回执。
      if (binding.validity === 'valid') {
        if (supersededByNewerText) {
          return { ok: false, enabled: true, decision: 'stale', reason: '保存了更新的正文：该提案已被取代，其复用回执不再可信，请重新分析', binding_id: binding.id };
        }
        return { ok: true, enabled: true, decision: 'valid', reused: true, binding_id: binding.id, commit_id: commitOf(w, binding.id), event_ids: binding.event_ids || [] };
      }
      if (binding.validity === 'superseded') {
        const same = listBindings(w, { chapterId: c, validity: 'valid', limit: 50 })
          .find((b) => String(b.revision_id) === String(binding.revision_id) && JSON.stringify(b.event_ids || []) === JSON.stringify(binding.event_ids || []));
        if (same) {
          if (supersededByNewerText) {
            return { ok: false, enabled: true, decision: 'stale', reason: '保存了更新的正文：该提案已被取代，其复用回执不再可信，请重新分析', binding_id: same.id };
          }
          return { ok: true, enabled: true, decision: 'valid', reused: true, binding_id: same.id, commit_id: commitOf(w, same.id), event_ids: same.event_ids };
        }
      }
      return { ok: false, enabled: true, decision: 'rejected', reason: `提案状态为 ${binding.validity}，不能确认` };
    }
    if (supersededByNewerText) {
      return { ok: false, enabled: true, decision: 'stale', reason: '保存了更新的正文：该提案已过期，请重新分析' };
    }
    ensureMainCommit(w);
    const before = stateBefore({ workId: w, chapterId: c });
    const upstreamTrusted = before.ok !== false && before.trusted === true;
    if (!upstreamTrusted) {
      return { ok: false, enabled: true, decision: 'blocked', reason: '上游章节尚未验证通过：不能把新事实接到不可信前缀上', issues: [{ code: 'UPSTREAM_UNTRUSTED' }] };
    }
    const stored = eventsOfBinding(binding);
    if (!stored.length) return { ok: false, enabled: true, decision: 'needs_review', reason: '提案还没有事件（分析未完成或未产出变化）' };
    const pendingCheck = verifyPendingContext({ workId: w, chapterId: c, binding, stored, before });
    if (!pendingCheck.ok) {
      return {
        ok: false, enabled: true, decision: pendingCheck.decision, reason: pendingCheck.reason,
        issues: pendingCheck.issues, binding_id: binding.id, pending_context: pendingCheck.context,
      };
    }
    const payloadHash = pendingCheck.payload_hash;
    if (approvalId) {
      const pre = precheckApproval({
        approvalId, op: 'temporal_apply', workId: w, chapterId: c, baselineHash: payloadHash,
        binding: { binding_id: binding.id, revision_id: binding.revision_id, payload_hash: payloadHash },
      });
      if (!pre.ok) return { ok: false, enabled: true, decision: pre.decision, reason: pre.reason, binding_id: binding.id };
    }
    const report = validateEventSet({ workId: w, chapterId: c, revision, events: stored, inputState: before.state, upstreamTrusted });
    if (report.decision !== 'valid') {
      return {
        ok: false, enabled: true, decision: report.decision, reason: explainDecision(report),
        issues: [...report.conflicts, ...report.unresolved], binding_id: binding.id,
      };
    }
    const finalized = finalizeValidGroup({
      workId: w, chapterId: c, revision, stored, report, before, source, author, expectedHead,
      assumptions: (binding.validation || {}).assumptions || [],
    });
    if (finalized && finalized.ok && approvalId) {
      consumeApprovalOrThrow({ id: approvalId, op: 'temporal_apply' }, {
        op: 'temporal_apply', workId: w, chapterId: c, baselineHash: payloadHash,
        binding: { binding_id: binding.id, revision_id: binding.revision_id, payload_hash: payloadHash },
      });
      finalized.approval = { id: String(approvalId), op: 'temporal_apply', consumed: true };
    }
    return finalized;
  };
  return commitOrRollback(run);
}

/** 作者更正（手工改角色/关系/剧情线等的唯一命令入口）：形成 author_correction 事件。 */
export function correctAuthorState({ workId, chapterId, corrections = [], note = '', approvalId = null } = {}) {
  assertRestoreGenerationCurrent(undefined, 'temporal.correctAuthorState');
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) throw new Error('correctAuthorState: 缺少 workId / chapterId');
  if (!guard(w)) return { ok: false, enabled: false, work_id: w, chapter_id: c, reason: '该作品未开启时态故事状态引擎' };
  const before = stateBefore({ workId: w, chapterId: c });
  if (before.ok === false) return { ok: false, enabled: true, decision: 'blocked', reason: before.reason || '章前状态不可用' };
  const state = before.state;
  const ops = [];
  for (const item of corrections || []) {
    const kind = String(item && item.kind || '');
    let cell = null;
    let value;
    if (kind === 'character') {
      cell = { domain: 'character', entityId: String(item.entity_id || item.name || ''), predicate: String(item.predicate || 'status'), scope: 'canon' };
      value = item.value;
    } else if (kind === 'relation') {
      const from = String(item.from || ''); const to = String(item.to || '');
      const label = String(item.label || item.predicate || '关系');
      cell = { domain: 'relation', entityId: `${from}|${to}`, predicate: label, scope: 'canon' };
      value = { from, to, label, ...(item.description ? { description: String(item.description) } : {}) };
    } else if (kind === 'plotline') {
      cell = { domain: 'plotline', entityId: String(item.entity_id || item.title || ''), predicate: String(item.predicate || 'state'), scope: 'canon' };
      value = item.value;
    } else if (kind === 'knowledge') {
      cell = { domain: 'knowledge', entityId: String(item.entity_id || ''), predicate: String(item.predicate || 'state'), scope: 'character', holderId: String(item.holder_id || '') };
      value = item.value;
    } else if (kind === 'disclosure') {
      cell = { domain: 'disclosure', entityId: String(item.entity_id || ''), predicate: String(item.predicate || 'disclosed'), scope: 'reader' };
      value = item.value;
    } else {
      return { ok: false, enabled: true, decision: 'rejected', reason: `不支持的更正类型：${kind}` };
    }
    if (!cell.entityId || !cell.predicate) return { ok: false, enabled: true, decision: 'rejected', reason: '更正必须指明目标实体与字段' };
    let key;
    try { key = cellKey(cell); } catch (e) { return { ok: false, enabled: true, decision: 'rejected', reason: `更正目标非法：${e.message}` }; }
    const expected = state.has(key) ? { kind: 'value', value: state.get(key) } : { kind: 'missing' };
    ops.push(item.value === undefined || item.value === null
      ? { type: 'unset', cell, expected }
      : { type: 'set', cell, expected, value });
  }
  if (!ops.length) return { ok: false, enabled: true, decision: 'rejected', reason: '没有可应用的更正' };
  const events = [{ cursor: cursorOfChapter(w, c), ops, evidence: [{ narrative: 'present', note: note || '作者手动更正（统一命令入口）' }] }];
  const correctionsHash = correctionsHashOf(corrections);
  let approval = null;
  if (approvalId) {
    const pre = precheckApproval({
      approvalId, op: 'temporal_correction', workId: w, chapterId: c, baselineHash: correctionsHash,
      binding: { chapter_id: c, corrections_hash: correctionsHash },
    });
    if (!pre.ok) return { ok: false, enabled: true, decision: pre.decision, reason: pre.reason };
    approval = { id: pre.approval.id, op: 'temporal_correction', baselineHash: correctionsHash, binding: { chapter_id: c, corrections_hash: correctionsHash } };
  }
  const result = applyChapterEvents({ workId: w, chapterId: c, events, source: 'author_correction', author: 'author', approval });
  return { ...result, correction: true, corrections_hash: correctionsHash };
}

/** 提案组的载荷哈希与绑定信息（审批创建端点的服务端计算来源，客户端不能自报）。 */
export function proposalPayloadHash({ workId, chapterId = null, bindingId } = {}) {
  const w = Number(workId) || 0;
  const binding = getBinding(String(bindingId || ''));
  if (!binding || Number(binding.work_id) !== w) return { ok: false, reason: '提案不存在或不属于该作品' };
  if (chapterId && Number(binding.chapter_id) !== Number(chapterId)) return { ok: false, reason: '提案不属于该章' };
  const stored = eventsOfBinding(binding);
  return {
    ok: true, binding_id: binding.id, chapter_id: Number(binding.chapter_id), revision_id: binding.revision_id,
    validity: binding.validity, payload_hash: payloadHashOfEvents(stored), event_count: stored.length,
  };
}
/** 更正集合的确定性哈希（temporal_correction 审批的基线，服务端计算）。 */
export function correctionsHashOf(corrections = []) {
  return sha16(canonicalJson(corrections || []));
}
