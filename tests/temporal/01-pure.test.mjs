/**
 * T1 领域测试：reducer 前置条件、两种哈希、验证结论矩阵、唯一章序服务。
 * 覆盖 AC-01/03 的纯函数前提与 AC-30 的章序部分。
 */
import assert from 'node:assert/strict';
import { isolatedDir, suite } from './harness.mjs';
isolatedDir('ns-temporal-pure-');
const T = await import('../../ai/story-state/temporal/index.mjs');
const { db } = await import('../../db.js');
function cell(domain, entityId, predicate, scope = 'canon', holderId = null) {
  return { domain, entityId, predicate, scope, ...(scope === 'character' ? { holderId } : {}) };
}
function ev(id, ops) {
  return { id, ops: ops.map((op) => T.normalizeOp(op)) };
}
suite('temporal/01-pure', [
  ['cellKey 拒绝非法域与缺失 holder', () => {
    assert.throws(() => T.cellKey(cell('nonsense', 'a', 'p')), /INVALID_DOMAIN_OR_SCOPE/);
    assert.throws(() => T.cellKey(cell('knowledge', 'a', 'p', 'character')), /INVALID_HOLDER_ID/);
    const key = T.cellKey(cell('knowledge', 'fact:1', 'state', 'character', '主角'));
    assert.ok(key.includes('主角'));
  }],
  ['normalizeOp 必须带 expected（不许偷偷补写）', () => {
    assert.throws(() => T.normalizeOp({ type: 'set', cell: cell('character', 'a', 'alive'), value: true }), /EXPECTED_VALUE_REQUIRED/);
    const op = T.normalizeOp({ type: 'set', cell: cell('character', 'a', 'alive'), expected: { kind: 'missing' }, value: true });
    assert.equal(op.expected.kind, 'missing');
    assert.equal(op._key, T.cellKey(cell('character', 'a', 'alive')));
  }],
  ['reduceBatch：前置条件失败 → PRECONDITION_FAILED 且 before 不被污染', () => {
    const before = new Map();
    const e1 = ev('e1', [{ type: 'set', cell: cell('character', '王师傅', 'alive'), expected: { kind: 'missing' }, value: true }]);
    const next = T.reduceBatch(before, [e1]);
    assert.equal(next.get(T.cellKey(cell('character', '王师傅', 'alive'))), true);
    assert.equal(before.size, 0, 'before 必须保持空');
    const e2 = ev('e2', [{ type: 'set', cell: cell('character', '王师傅', 'alive'), expected: { kind: 'value', value: false }, value: true }]);
    assert.throws(() => T.reduceBatch(next, [e2]), (e) => e.code === 'PRECONDITION_FAILED');
    assert.equal(next.get(T.cellKey(cell('character', '王师傅', 'alive'))), true, '失败批次不得留下半成品');
  }],
  ['reduceBatch：unset 需要 expected=value 且批内原子', () => {
    const before = new Map([[T.cellKey(cell('task', '寻找王师傅', 'state')), '进行中']]);
    const ok = ev('e1', [
      { type: 'set', cell: cell('task', '寻找王师傅', 'state'), expected: { kind: 'value', value: '进行中' }, value: '完成' },
      { type: 'unset', cell: cell('task', '寻找王师傅', 'state'), expected: { kind: 'value', value: '完成' } },
    ]);
    const after = T.reduceBatch(before, [ok]);
    assert.equal(after.size, 0);
    const bad = ev('e2', [
      { type: 'set', cell: cell('task', 'x', 'state'), expected: { kind: 'missing' }, value: 1 },
      { type: 'set', cell: cell('task', 'y', 'state'), expected: { kind: 'value', value: 999 }, value: 1 },
    ]);
    assert.throws(() => T.reduceBatch(before, [bad]), (e) => e.code === 'PRECONDITION_FAILED');
  }],
  ['state_content_hash 与 lineage_hash 严格分开（AC-31 的基础）', () => {
    const state = new Map([[T.cellKey(cell('character', '王师傅', 'alive')), true]]);
    const h1 = T.stateContentHash(state);
    const l1 = T.lineageHash({ commitId: 'c1', revisionIds: ['r1'], eventHashes: ['e1'], orderVersionId: 'o1', algorithmVersion: 'v1' });
    const l2 = T.lineageHash({ commitId: 'c2', revisionIds: ['r2'], eventHashes: ['e1'], orderVersionId: 'o1', algorithmVersion: 'v1' });
    assert.equal(h1, T.stateContentHash(state), '同内容同哈希');
    assert.notEqual(l1, l2, '来源改变 → lineage 改变');
  }],
  ['validationDecision：缺检查/上游不可信都不得当 valid', () => {
    assert.equal(T.validationDecision({ upstreamTrusted: false, coverageComplete: true }), 'blocked');
    assert.equal(T.validationDecision({ upstreamTrusted: true, coverageComplete: true, conflicts: [{ code: 'X' }] }), 'conflict');
    assert.equal(T.validationDecision({ upstreamTrusted: true, coverageComplete: false, unresolved: [] }), 'needs_review');
    assert.equal(T.validationDecision({ upstreamTrusted: true, coverageComplete: true, unresolved: [{ code: 'X' }] }), 'needs_review');
    assert.equal(T.validationDecision({ upstreamTrusted: true, coverageComplete: true }), 'valid');
  }],
  ['唯一章序：卷→根章节→场景（含跨卷与未分卷兜底）', () => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('序测试', now, now);
    const workId = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
    db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(workId, '卷一', 0, now, now);
    const v1 = Number(db.prepare('SELECT id FROM volumes ORDER BY id DESC LIMIT 1').get().id);
    db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(workId, '卷二', 1, now, now);
    const v2 = Number(db.prepare('SELECT id FROM volumes ORDER BY id DESC LIMIT 1').get().id);
    const mk = (title, volumeId, parentId, position) => {
      db.prepare('INSERT INTO chapters (work_id, volume_id, parent_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(workId, volumeId, parentId, title, '', position, now, now);
      return Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
    };
    const A = mk('A', v1, null, 0);
    const B = mk('B', v1, null, 1);
    const C = mk('C', v2, null, 0);
    const D = mk('D', null, null, 0);
    const A1 = mk('A-1', v1, A, 0);
    const A2 = mk('A-2', v1, A, 1);
    const A1a = mk('A-1-a', v1, A1, 0);
    const order = T.listOrder(workId);
    assert.deepEqual(order.chapters, [A, B, C, D], '章序 = 卷内根章节 → 未分卷兜底');
    assert.deepEqual(order.scenes[String(A)], [A1, A1a, A2], '场景深度优先（position,id）');
    assert.equal(T.chapterOrderIndexOf(workId, A2), 0, '场景归到父章节');
    assert.deepEqual(T.cursorOfChapter(workId, A2), { chapter_index: 0, scene_index: 2, chapter_id: A2 });
    const v1st = T.ensureOrderVersion(workId);
    const v1again = T.ensureOrderVersion(workId);
    assert.equal(v1again.reused, true, '顺序未变 → 幂等复用');
    // 跨卷移动：把卷二移到卷零 → 顺序变化生成新版本，旧版本保持原样。
    db.prepare('UPDATE volumes SET position = ? WHERE id = ?').run(0, v2);
    db.prepare('UPDATE volumes SET position = ? WHERE id = ?').run(1, v1);
    const v2nd = T.ensureOrderVersion(workId);
    assert.equal(v2nd.reused, false, '顺序变化 → 新版本');
    assert.notEqual(v2nd.id, v1st.id);
    assert.deepEqual(T.getOrderVersion(v1st.id).parsed.chapters, [A, B, C, D], '旧版本不被新顺序改写');
    assert.deepEqual(T.getOrderVersion(v2nd.id).parsed.chapters, [C, A, B, D], '新版本按新卷序');
  }],
  ['orderOfCommit 使用提交自己的章序版本（历史不被改写）', () => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('序测试2', now, now);
    const workId = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
    const mk = (title, position) => {
      db.prepare('INSERT INTO chapters (work_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(workId, title, '', position, now, now);
      return Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
    };
    const a = mk('a', 0);
    const b = mk('b', 1);
    T.setTemporalConfig(workId, { temporal_enabled: true });
    const commit = T.ensureMainCommit(workId);
    const orderV1 = T.orderOfCommit(commit);
    assert.deepEqual(orderV1.chapters, [a, b]);
    const c = mk('c', 0);
    db.prepare('UPDATE chapters SET position = ? WHERE id = ?').run(1, a);
    db.prepare('UPDATE chapters SET position = ? WHERE id = ?').run(2, b);
    assert.deepEqual(T.orderOfCommit(T.getCommit(commit.id)).chapters, [a, b], '旧提交仍按旧顺序');
    // 章序同步（根因修复）：章节新增/重排后 ensureMainCommit 应把 HEAD 推进到引用新章序的提交；
    // 否则新章节被判 chapter_not_in_order，时态分析永远失败「章前状态不可用」。
    const synced = T.ensureMainCommit(workId);
    assert.notEqual(synced.id, commit.id, '章序变化后 ensureMainCommit 应建立章序同步提交');
    assert.deepEqual(T.orderOfCommit(synced).chapters, [c, a, b], '新 HEAD 按当前章序（position 0/1/2）');
    assert.deepEqual(T.orderOfCommit(T.getCommit(commit.id)).chapters, [a, b], '旧提交仍按旧顺序（历史不被改写）');
  }],
  ['storyStateDiagnosis / analysisContext：状态层不静默为空、失败可诊断、绝不自动确认 binding', () => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO works (title, description, created_at, updated_at) VALUES (?, ?, ?, ?)').run('状态诊断', '测试', now, now);
    const w = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
    db.prepare('INSERT INTO chapters (work_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(w, '第1章', '<p>旧正文</p>', 0, now, now);
    const c1 = Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
    T.setTemporalConfig(w, { temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false });
    // 章序同步：genesis → 当前章序
    const head = T.ensureMainCommit(w);
    assert.deepEqual(T.orderOfCommit(head).chapters, [c1]);
    // 保存正文：recordContentSave 同步章序并建 pending 绑定；不得自动确认
    const saved = T.recordContentSave({ workId: w, chapterId: c1, contentHtml: '<p>新的正文</p>', origin: { kind: 'test' } });
    assert.equal(saved.recorded, true);
    assert(saved.binding_id, '保存必须建立 pending 绑定');
    const pendingBindings = T.listBindings(w, { chapterId: c1, limit: 20 });
    assert(pendingBindings.length >= 1 && pendingBindings.every((b) => b.validity === 'pending'), '保存后只能是 pending，不得自动确认');
    const diagPending = T.storyStateDiagnosis({ workId: w, chapterId: c1 });
    assert.equal(diagPending.enabled, true);
    assert.equal(diagPending.status, 'pending', `status=${diagPending.status} ${JSON.stringify(diagPending.warnings)}`);
    assert(diagPending.warnings.some((x) => x.startsWith('story_state: pending')), JSON.stringify(diagPending.warnings));
    assert(diagPending.facts.pending_bindings >= 1 && diagPending.facts.valid_bindings === 0, JSON.stringify(diagPending.facts));
    // 分析失败可见：最近错误进告警，但 binding 仍保持 pending
    const failed = T.finishAnalysis({ workId: w, chapterId: c1, bindingId: saved.binding_id, status: 'failed', error: '模型 500：测试失败' });
    assert.equal(failed.ok, true);
    const diagFailed = T.storyStateDiagnosis({ workId: w, chapterId: c1 });
    assert.equal(diagFailed.status, 'pending');
    assert(diagFailed.analysis_failed >= 1);
    assert(diagFailed.warnings.join(' ').includes('模型 500'), JSON.stringify(diagFailed.warnings));
    assert(T.listBindings(w, { chapterId: c1, limit: 20 }).every((b) => b.validity === 'pending'), '分析失败后仍保持 pending，不自动确认');
    const ctx = T.analysisContext({ workId: w, chapterId: c1 });
    assert.equal(ctx.ok, true);
    assert.equal(ctx.trusted, true);
    assert(Array.isArray(ctx.known.characters), '已知实体名随分析上下文提供');
    // 章序里定位不到的坏章（父章属于另一作品 → 自己的章序里找不到）：analysisContext 给出可诊断 code/advisory
    db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('别家作品', now, now);
    const wOther = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
    db.prepare('INSERT INTO chapters (work_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(wOther, '别家章', '', 0, now, now);
    const foreignParent = Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
    db.prepare('INSERT INTO chapters (work_id, title, content, parent_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(w, '坏章', '<p>坏章正文</p>', foreignParent, 9, now, now);
    const bad = Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
    const savedBad = T.recordContentSave({ workId: w, chapterId: bad, contentHtml: '<p>坏章正文</p>', origin: { kind: 'test' } });
    assert.equal(savedBad.recorded, true);
    const badCtx = T.analysisContext({ workId: w, chapterId: bad });
    assert.equal(badCtx.ok, false);
    assert.equal(badCtx.code, 'chapter_not_in_order');
    assert(String(badCtx.reason).includes('章前状态不可用'), `reason=${badCtx.reason}`);
    assert(badCtx.diagnosis && badCtx.diagnosis.code === 'chapter_not_in_order');
    assert(String(badCtx.diagnosis.advisory).includes('不会自动确认'));
    assert(T.listBindings(w, { chapterId: bad, limit: 20 }).every((b) => b.validity === 'pending'), '失败诊断不得自动确认绑定');
    const diagBad = T.storyStateDiagnosis({ workId: w, chapterId: bad });
    assert.equal(diagBad.status, 'failed');
    assert(diagBad.warnings.some((x) => x.includes('chapter_not_in_order')), JSON.stringify(diagBad.warnings));
    // 未开启作品：诊断如实 disabled
    db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run('未开启作品', now, now);
    const wOff = Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
    const diagOff = T.storyStateDiagnosis({ workId: wOff });
    assert.equal(diagOff.enabled, false);
    assert.equal(diagOff.status, 'disabled');
  }],
]);
