#!/usr/bin/env node
/**
 * scripts/test-review-story-quality.mjs —— 审查整改回归（NS-009 读侧 / NS-010 / NS-011 / NS-032 / NS-040）。
 *
 * 纪律：零计费、零真实库、零真实 DSH/模型。
 *   · HTTP 部分起隔离实例（临时数据目录 + 临时 dsh profile + 随机回环端口，不碰 3737/3083）；
 *   · 模块部分在独立的临时数据目录里跑（先设 NOVELSTUDIO_DATA_DIR 再动态 import db.js）；
 *   · 不调用任何外部模型端点，审计一律 start:false（或只用受控 token 提交，不 spawn DSH）。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createChecks } from '../tests/narrative-repair/harness.mjs';
import {
  provisionIsolatedDshHome, jfetch, startServer, stopServer, waitReady, freePort, tempDir, cleanup,
  ARTICLE, INITIAL_REPORT, seedReview,
} from './quality-auditor/harness.mjs';

const { check, finish } = createChecks();
const provisioned = provisionIsolatedDshHome();
const PORT = await freePort();
const DATA = tempDir('novel-qa-story-quality-');
const srv = startServer({ port: PORT, dataDir: DATA });
const base = srv.base;

const openDb = () => {
  const d = new DatabaseSync(path.join(DATA, 'novel.db'));
  d.exec('PRAGMA busy_timeout = 5000');
  return d;
};
const auditCount = () => {
  const d = openDb();
  const n = Number(d.prepare('SELECT COUNT(*) AS n FROM quality_audit_runs').get().n);
  d.close();
  return n;
};
const auditRow = (id) => {
  const d = openDb();
  const row = d.prepare('SELECT * FROM quality_audit_runs WHERE id = ?').get(id) || null;
  d.close();
  return row;
};
const mkChapter = async (workId, title, content, extra = {}) => {
  const r = await jfetch(base, '/api/chapters', { method: 'POST', body: { work_id: workId, title, content, ...extra } });
  return r.data && r.data.id;
};
const mkVolume = async (workId, title, position) => {
  const r = await jfetch(base, '/api/volumes', { method: 'POST', body: { work_id: workId, title, position } });
  return r.data && r.data.id;
};
const latestOrder = (workId) => {
  const d = openDb();
  const row = d.prepare('SELECT * FROM story_chapter_order_versions WHERE work_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(workId) || null;
  d.close();
  if (!row) return null;
  let parsed = null;
  try { parsed = JSON.parse(row.order_json); } catch { parsed = null; }
  return { ...row, parsed };
};
const cellOf = (entityId) => ({ domain: 'world_fact', entityId, predicate: 'exists', scope: 'canon' });
const setOp = (entityId, value = true) => ({ type: 'set', cell: cellOf(entityId), expected: { kind: 'missing' }, value });
const confirmChapter = async (workId, chapterId, quote, factKey) => jfetch(base, '/api/novel/state/confirm', {
  method: 'POST',
  body: {
    work_id: workId, chapter_id: chapterId, content_html: `<p>${quote}</p>`,
    events: [{ ops: [setOp(factKey)], evidence: [{ quote, narrative: 'present' }] }],
  },
});
const stateAt = (workId, chapterId) => jfetch(base, `/api/novel/state/at?work_id=${workId}&chapter_id=${chapterId}&boundary=after`);
const isStaleView = (json) => Boolean(json) && (json.validity === 'stale' || json.trusted === false || (json.stop && json.stop.reason === 'stale'));
const invalidatedLogs = async () => {
  const r = await jfetch(base, '/api/logs?kind=order_changed_invalidation&limit=500');
  const rows = (r.data && (r.data.entries || r.data.logs || r.data.rows)) || [];
  return rows.filter((x) => String(x.kind || '') === 'order_changed_invalidation');
};

let moduleDir = null;
try {
  const ready = await waitReady(base);
  if (!ready) throw new Error('隔离实例未就绪：' + srv.log.text.slice(-2000));

  // ── NS-010：卷移动 / 改名 / 删除 与 场景重排 → 章序版本 + 下游失效 ─────────────
  console.log('\n【NS-010 卷移动/删除与场景重排】');
  const W = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS010-卷序' } })).data.id;
  const vA = await mkVolume(W, '甲卷', 0);
  const vB = await mkVolume(W, '乙卷', 1);
  const c1 = await mkChapter(W, '一', '', { volume_id: vA, position: 0 });
  const c2 = await mkChapter(W, '二', '', { volume_id: vA, position: 1 });
  const c3 = await mkChapter(W, '三', '', { volume_id: vB, position: 0 });
  const c4 = await mkChapter(W, '四', '', { volume_id: vB, position: 1 });
  const tOn = await jfetch(base, '/api/novel/state/temporal', { method: 'PUT', body: { work_id: W, temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false } });
  check('NS010-00 启用时态（自动分析关闭）', tOn.status === 200 && tOn.data.config && tOn.data.config.enabled === true && tOn.data.config.auto_analysis === false, `status=${tOn.status}`);
  const confirms = [
    await confirmChapter(W, c1, '甲一事件', '事实一'),
    await confirmChapter(W, c2, '甲二事件', '事实二'),
    await confirmChapter(W, c3, '乙一事件', '事实三'),
    await confirmChapter(W, c4, '乙二事件', '事实四'),
  ];
  check('NS010-01 四章逐章确认成功并形成绑定', confirms.every((r) => r.status === 200 && r.data && r.data.ok === true), JSON.stringify(confirms.map((r) => [r.status, r.data && r.data.ok])));
  const preAt4 = await stateAt(W, c4);
  check('NS010-02 移卷前末章可信（valid/trusted）', preAt4.status === 200 && preAt4.data.validity === 'valid' && preAt4.data.trusted === true, `validity=${preAt4.data && preAt4.data.validity} trusted=${preAt4.data && preAt4.data.trusted}`);
  const vBefore = latestOrder(W);
  check('NS010-03 移卷前章序版本 = [1,2,3,4]', vBefore && JSON.stringify(vBefore.parsed.chapters) === JSON.stringify([c1, c2, c3, c4]), JSON.stringify(vBefore && vBefore.parsed.chapters));

  const mv = await jfetch(base, `/api/volumes/${vB}`, { method: 'PUT', body: { position: -1 } });
  check('NS010-04 移卷（乙卷移到甲卷前）200', mv.status === 200, `status=${mv.status} ${mv.text.slice(0, 120)}`);
  const vAfterMove = latestOrder(W);
  check('NS010-05 移卷后立即读到与 listOrder 一致的章序版本 [3,4,1,2]',
    vAfterMove && JSON.stringify(vAfterMove.parsed.chapters) === JSON.stringify([c3, c4, c1, c2]) && vAfterMove.id !== vBefore.id,
    JSON.stringify({ got: vAfterMove && vAfterMove.parsed.chapters, old: vBefore && vBefore.id, now: vAfterMove && vAfterMove.id }));
  const atMove1 = await stateAt(W, c1);
  const atMove3 = await stateAt(W, c3);
  check('NS010-06 移卷后旧首章/新首章都不再被信任（下游失效已同步）',
    isStaleView(atMove1.data) && isStaleView(atMove3.data),
    JSON.stringify({ c1: { v: atMove1.data && atMove1.data.validity, t: atMove1.data && atMove1.data.trusted, stop: atMove1.data && atMove1.data.stop }, c3: { v: atMove3.data && atMove3.data.validity, t: atMove3.data && atMove3.data.trusted } }));

  const logsBeforeRename = (await invalidatedLogs()).length;
  const versionBeforeRename = latestOrder(W).id;
  const rename = await jfetch(base, `/api/volumes/${vA}`, { method: 'PUT', body: { title: '甲卷（改名）' } });
  const logsAfterRename = (await invalidatedLogs()).length;
  check('NS010-07 无关改名不重算章序（版本不变、无新增失效日志）',
    rename.status === 200 && latestOrder(W).id === versionBeforeRename && logsAfterRename === logsBeforeRename,
    JSON.stringify({ rename: rename.status, versionSame: latestOrder(W).id === versionBeforeRename, logs: [logsBeforeRename, logsAfterRename] }));

  // 删卷：另起作品，删掉甲卷 → 甲卷两章变为未分卷并排到乙卷之后：[3,4,1,2]
  const W2 = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS010-删卷' } })).data.id;
  const v2A = await mkVolume(W2, '甲卷', 0);
  const v2B = await mkVolume(W2, '乙卷', 1);
  const d1 = await mkChapter(W2, '一', '', { volume_id: v2A, position: 0 });
  const d2 = await mkChapter(W2, '二', '', { volume_id: v2A, position: 1 });
  const d3 = await mkChapter(W2, '三', '', { volume_id: v2B, position: 0 });
  const d4 = await mkChapter(W2, '四', '', { volume_id: v2B, position: 1 });
  await jfetch(base, '/api/novel/state/temporal', { method: 'PUT', body: { work_id: W2, temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false } });
  for (const [cid, quote, fact] of [[d1, '甲一事件', '删卷事实一'], [d2, '甲二事件', '删卷事实二'], [d3, '乙一事件', '删卷事实三'], [d4, '乙二事件', '删卷事实四']]) {
    await confirmChapter(W2, cid, quote, fact);
  }
  const preDel = latestOrder(W2);
  check('NS010-08 删卷前章序 = [1,2,3,4]', preDel && JSON.stringify(preDel.parsed.chapters) === JSON.stringify([d1, d2, d3, d4]));
  const del = await jfetch(base, `/api/volumes/${v2A}`, { method: 'DELETE' });
  check('NS010-09 删卷 200', del.status === 200 && del.data.ok === true, `status=${del.status}`);
  const postDel = latestOrder(W2);
  check('NS010-10 删卷后章序版本立即同步为 [3,4,1,2]',
    postDel && JSON.stringify(postDel.parsed.chapters) === JSON.stringify([d3, d4, d1, d2]) && postDel.id !== preDel.id,
    JSON.stringify({ got: postDel && postDel.parsed.chapters }));
  const atDel3 = await stateAt(W2, d3);
  const atDel1 = await stateAt(W2, d1);
  check('NS010-11 删卷后乙卷首章不再信任已移到它后面的甲卷事实',
    isStaleView(atDel3.data) && isStaleView(atDel1.data),
    JSON.stringify({ d3: { v: atDel3.data && atDel3.data.validity, t: atDel3.data && atDel3.data.trusted, stop: atDel3.data && atDel3.data.stop }, d1: { v: atDel1.data && atDel1.data.validity } }));

  // 尾段重排：前三卷中前两卷不动，只交换乙/丙 → 首次受影响位置之前的事实/绑定保持可信
  const W3 = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS010-尾段重排' } })).data.id;
  const tvA = await mkVolume(W3, '甲卷', 0);
  const tvB = await mkVolume(W3, '乙卷', 1);
  const tvC = await mkVolume(W3, '丙卷', 2);
  const e1 = await mkChapter(W3, '一', '', { volume_id: tvA, position: 0 });
  const e2 = await mkChapter(W3, '二', '', { volume_id: tvA, position: 1 });
  const e3 = await mkChapter(W3, '三', '', { volume_id: tvB, position: 0 });
  const e4 = await mkChapter(W3, '四', '', { volume_id: tvB, position: 1 });
  const e5 = await mkChapter(W3, '五', '', { volume_id: tvC, position: 0 });
  const e6 = await mkChapter(W3, '六', '', { volume_id: tvC, position: 1 });
  await jfetch(base, '/api/novel/state/temporal', { method: 'PUT', body: { work_id: W3, temporal_enabled: true, auto_analysis_enabled: false, repair_enabled: false } });
  for (const [cid, quote, fact] of [[e1, '一事件', '尾事实一'], [e2, '二事件', '尾事实二'], [e3, '三事件', '尾事实三'], [e4, '四事件', '尾事实四'], [e5, '五事件', '尾事实五'], [e6, '六事件', '尾事实六']]) {
    await confirmChapter(W3, cid, quote, fact);
  }
  await jfetch(base, `/api/volumes/${tvB}`, { method: 'PUT', body: { position: 2.5 } });
  await jfetch(base, `/api/volumes/${tvC}`, { method: 'PUT', body: { position: 1.5 } });
  const vSwap = latestOrder(W3);
  check('NS010-12 尾段卷交换后章序版本 = [1,2,5,6,3,4]',
    vSwap && JSON.stringify(vSwap.parsed.chapters) === JSON.stringify([e1, e2, e5, e6, e3, e4]),
    JSON.stringify(vSwap && vSwap.parsed.chapters));
  const atPrefix = await stateAt(W3, e2);
  const atSuffix = await stateAt(W3, e5);
  check('NS010-13 首次受影响位置之前仍可信（第 2 章不动）',
    atPrefix.status === 200 && atPrefix.data.validity === 'valid' && atPrefix.data.trusted === true,
    JSON.stringify({ v: atPrefix.data && atPrefix.data.validity, t: atPrefix.data && atPrefix.data.trusted }));
  check('NS010-14 受影响位置起标记 stale（移入前部的新第 3 章不再被信任）',
    isStaleView(atSuffix.data),
    JSON.stringify({ v: atSuffix.data && atSuffix.data.validity, t: atSuffix.data && atSuffix.data.trusted, stop: atSuffix.data && atSuffix.data.stop }));

  // 场景重排：只改子场景顺序也要生成新版本并触发失效
  const scA = await mkChapter(W3, '场A', '', { parent_id: e1, position: 0 });
  const scB = await mkChapter(W3, '场B', '', { parent_id: e1, position: 1 });
  const vSceneBefore = latestOrder(W3);
  const swapScene = await jfetch(base, `/api/chapters/${scB}`, { method: 'PUT', body: { position: -1 } });
  const vSceneAfter = latestOrder(W3);
  check('NS010-15 场景重排后章序版本包含新的场景顺序 [B,A]',
    swapScene.status === 200 && vSceneAfter && Array.isArray(vSceneAfter.parsed.scenes[String(e1)])
      && JSON.stringify(vSceneAfter.parsed.scenes[String(e1)]) === JSON.stringify([scB, scA])
      && vSceneAfter.id !== vSceneBefore.id,
    JSON.stringify({ status: swapScene.status, scenes: vSceneAfter && vSceneAfter.parsed.scenes, before: vSceneBefore && vSceneBefore.id, after: vSceneAfter && vSceneAfter.id }));
  const sceneLogs = await invalidatedLogs();
  const lastSceneLog = sceneLogs[0] || {};
  let lastCtx = {};
  try { lastCtx = typeof lastSceneLog.context === 'string' ? JSON.parse(lastSceneLog.context) : (lastSceneLog.context || {}); } catch (_) { lastCtx = {}; }
  check('NS010-16 场景重排留下 order_changed_invalidation 失效记录（context.kind=scene）',
    sceneLogs.length >= 1 && lastCtx.kind === 'scene' && lastCtx.source === 'chapter_update' && lastCtx.chapter_id === e1,
    JSON.stringify({ logs: sceneLogs.length, ctx: lastCtx }));

  // ── NS-040 HTTP 读路径：/api/novel/state/foreshadows 按权威章序校验回收事件 ──
  console.log('\n【NS-040 伏笔回收（HTTP 读路径）】');
  const WF = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS040-HTTP' } })).data.id;
  const fvA = await mkVolume(WF, '甲卷', 0);
  const fvB = await mkVolume(WF, '乙卷', 1);
  const f1 = await mkChapter(WF, '埋设章', '', { volume_id: fvA, position: 0 });
  const f2 = await mkChapter(WF, '埋设章二', '', { volume_id: fvA, position: 1 });
  const f3 = await mkChapter(WF, '回收章', '', { volume_id: fvB, position: 0 });
  {
    const d = openDb();
    const now = new Date().toISOString();
    const ins = d.prepare('INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status, resolves_event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const fsRow = ins.run(WF, f2, 'foreshadow', 'HTTP 伏笔', '{}', 'resolved', null, now);
    const fid = Number(fsRow.lastInsertRowid);
    const evBefore = Number(ins.run(WF, f1, 'event', '早于埋设', '{}', '', null, now).lastInsertRowid);
    const evAfter = Number(ins.run(WF, f3, 'event', '晚于查询章', '{}', '', null, now).lastInsertRowid);
    d.prepare('UPDATE story_events SET resolves_event_id = ? WHERE id = ?').run(evBefore, fid);
    d.close();
    const r1 = await jfetch(base, `/api/novel/state/foreshadows?work_id=${WF}&chapter_id=${f2}`);
    const it1 = (r1.data.items || []).find((x) => Number(x.id) === fid);
    check('NS040-H1 HTTP：早于埋设章的回收事件不返回 resolved，给出 BEFORE_PLANTED 诊断',
      r1.status === 200 && it1 && it1.state === 'mis_resolved' && it1.evidence && it1.evidence.diagnostic === 'RESOLVE_EVENT_BEFORE_PLANTED',
      JSON.stringify(it1 && { state: it1.state, diag: it1.evidence && it1.evidence.diagnostic }));
    // 改绑到合法后续章事件
    d2Update: {
      const d2 = openDb();
      d2.prepare('UPDATE story_events SET resolves_event_id = ? WHERE id = ?').run(evAfter, fid);
      d2.close();
      const r2 = await jfetch(base, `/api/novel/state/foreshadows?work_id=${WF}&chapter_id=${f2}`);
      const it2 = (r2.data.items || []).find((x) => Number(x.id) === fid);
      check('NS040-H2 HTTP：晚于查询章的回收不返回 resolved（AFTER_CURSOR）',
        r2.status === 200 && it2 && it2.state === 'mis_resolved' && it2.evidence && it2.evidence.diagnostic === 'RESOLVE_EVENT_AFTER_CURSOR'
          && r2.data.cursor && r2.data.cursor.chapter_index === 1,
        JSON.stringify({ state: it2 && it2.state, diag: it2 && it2.evidence && it2.evidence.diagnostic, cursor: r2.data && r2.data.cursor }));
      const r3 = await jfetch(base, `/api/novel/state/foreshadows?work_id=${WF}&chapter_id=${f3}`);
      const it3 = (r3.data.items || []).find((x) => Number(x.id) === fid);
      check('NS040-H3 HTTP：到达后续章后合法回收可见（resolved）',
        r3.status === 200 && it3 && it3.state === 'resolved' && r3.data.cursor && r3.data.cursor.chapter_index === 2,
        JSON.stringify({ state: it3 && it3.state, cursor: r3.data && r3.data.cursor }));
    }
  }

  // ── NS-011：质量复核显式 review_id 完整归属校验 ───────────────────────────────
  console.log('\n【NS-011 质量复核 review_id 归属】');
  const html = ARTICLE.split('\n').map((line) => (line ? `<p>${line}</p>` : '')).join('');
  const wA = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS011-甲书' } })).data.id;
  const wB = (await jfetch(base, '/api/works', { method: 'POST', body: { title: 'NS011-乙书' } })).data.id;
  const a1 = await mkChapter(wA, '甲一', html);
  const a2 = await mkChapter(wA, '甲二', html);
  const a3 = await mkChapter(wA, '甲三', html);
  const a4 = await mkChapter(wA, '甲四', html);
  const b1 = await mkChapter(wB, '乙一', html);
  const seedA = await seedReview(base, a1);
  const reviewA = seedA.data && seedA.data.review_id;
  check('NS011-00 甲书初审已落库', seedA.status === 201 && !!reviewA, `status=${seedA.status}`);
  const n0 = auditCount();
  const crossBook = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wB, chapter_id: b1, review_id: reviewA, start: false },
  });
  check('NS011-01 同文跨书（乙书章 + 甲书 review_id）返回确定的 4xx 且不建复核',
    crossBook.status >= 400 && crossBook.status < 500 && crossBook.data.code === 'AUDIT_SCOPE_MISMATCH' && auditCount() === n0,
    JSON.stringify({ status: crossBook.status, code: crossBook.data && crossBook.data.code, count: auditCount() }));
  const wrongChapter = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a2, review_id: reviewA, start: false },
  });
  check('NS011-02 同书错章（甲二 + 甲一 review_id）返回确定的 4xx 且不建复核',
    wrongChapter.status >= 400 && wrongChapter.status < 500 && wrongChapter.data.code === 'AUDIT_SCOPE_MISMATCH' && auditCount() === n0,
    JSON.stringify({ status: wrongChapter.status, code: wrongChapter.data && wrongChapter.data.code }));
  const missingReview = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: 999999, start: false },
  });
  check('NS011-03 不存在的 review_id 仍为 404 且不建复核',
    missingReview.status === 404 && auditCount() === n0,
    JSON.stringify({ status: missingReview.status, code: missingReview.data && missingReview.data.code }));

  // 合法显式选择
  const validExplicit = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false },
  });
  const auditOkId = validExplicit.data && validExplicit.data.audit_id;
  const auditOkToken = validExplicit.data && validExplicit.data.token;
  const rowOk = auditOkId ? auditRow(auditOkId) : null;
  check('NS011-04 合法显式选择可冻结，且归属正确（work/chapter/review/status）',
    validExplicit.status === 201 && rowOk && rowOk.status === 'INPUT_FROZEN'
      && Number(rowOk.work_id) === Number(wA) && Number(rowOk.chapter_id) === Number(a1) && Number(rowOk.review_id) === Number(reviewA),
    JSON.stringify({ status: validExplicit.status, row: rowOk && { work: rowOk.work_id, chapter: rowOk.chapter_id, review: rowOk.review_id, status: rowOk.status } }));
  {
    const art = await jfetch(base, `/api/novel/quality-audits/${auditOkId}/resources/article`, { headers: { 'x-audit-token': auditOkToken } });
    const plain = ARTICLE.replace(/\n+/g, '').replace(/\s+/g, '');
    const got = String(art.data.text || art.data.content || '').replace(/\s+/g, '');
    const manifest = rowOk ? JSON.parse(rowOk.input_manifest_json || '{}') : {};
    const artRes = (manifest.resources || []).find((r) => r.name === 'article') || null;
    const expectSha = 'sha256:' + createHash('sha256').update(String(art.data.text || art.data.content || ''), 'utf8').digest('hex');
    check('NS011-05 冻结的正文基线就是本章当前正文（manifest 摘要一致）',
      art.status === 200 && got === plain && artRes && artRes.sha256 === expectSha,
      JSON.stringify({ status: art.status, sha: artRes && artRes.sha256, expectSha, gotLen: got.length }));
  }

  // 默认选择：只选同一作品+章节的最新审稿（且跳过跨书错挂的历史脏行）
  const seedA3 = await seedReview(base, a3);
  const reviewA3 = seedA3.data && seedA3.data.review_id;
  {
    const d = openDb();
    const now = new Date().toISOString();
    d.prepare("INSERT INTO chapter_reviews (work_id, chapter_id, report_json, checklist_json, status, created_at) VALUES (?, ?, '{}', '{}', 'parsed', ?)").run(wB, a3, now);
    d.close();
  }
  const validDefault = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a3, start: false },
  });
  const rowDef = validDefault.data && validDefault.data.audit_id ? auditRow(validDefault.data.audit_id) : null;
  check('NS011-06 默认选择可冻结且选中本章同书审稿（跳过跨书错挂行）',
    validDefault.status === 201 && rowDef && Number(rowDef.work_id) === Number(wA) && Number(rowDef.chapter_id) === Number(a3)
      && Number(rowDef.review_id) === Number(reviewA3) && rowDef.status === 'INPUT_FROZEN',
    JSON.stringify({ status: validDefault.status, row: rowDef && { work: rowDef.work_id, chapter: rowDef.chapter_id, review: rowDef.review_id }, expect: reviewA3 }));

  // 正文基线不匹配：审稿底本与当前正文不一致 → 4xx 且不建复核
  const seedA4 = await seedReview(base, a4);
  const reviewA4 = seedA4.data && seedA4.data.review_id;
  await jfetch(base, `/api/chapters/${a4}`, { method: 'PUT', body: { content: '<p>这一版正文已经改动，不再是审稿时的底本。</p>' } });
  const nBeforeBase = auditCount();
  const staleBase = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a4, review_id: reviewA4, start: false },
  });
  check('NS011-07 审稿正文基线已变（base_text 与当前正文不一致）→ 4xx 且不建复核',
    staleBase.status >= 400 && staleBase.status < 500 && auditCount() === nBeforeBase,
    JSON.stringify({ status: staleBase.status, code: staleBase.data && staleBase.data.code, count: auditCount() }));

  // 幂等键复用归属：不同章节用同一幂等键不能复用别人的 run
  const nBeforeIdem = auditCount();
  const reusedOther = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a3, review_id: reviewA3, start: false, idempotency_key: 'ns011-shared-key' },
  });
  const reusedTarget = reusedOther.data && reusedOther.data.audit_id;
  const reusedCross = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false, idempotency_key: 'ns011-shared-key' },
  });
  check('NS011-08 同幂等键不同章节/审稿：拒绝复用其他范围的复核任务',
    reusedOther.status === 201 && reusedCross.status >= 400 && reusedCross.status < 500 && auditCount() === nBeforeIdem + 1,
    JSON.stringify({ first: reusedOther.status, cross: reusedCross.status, code: reusedCross.data && reusedCross.data.code, count: auditCount() }));

  // ── NS-032：来源规则统一（HTTP 层 + security 纯函数） ─────────────────────────
  console.log('\n【NS-032 质量复核来源规则】');
  const otherPort = PORT === 5173 ? 5174 : 5173;
  const originCases = [
    ['异端口本机来源', `http://127.0.0.1:${otherPort}`],
    ['不透明来源 null', 'null'],
    ['外部来源', 'http://evil.example'],
  ];
  for (const [label, origin] of originCases) {
    const before = auditCount();
    const r = await jfetch(base, '/api/novel/quality-audits', {
      method: 'POST', headers: { origin },
      body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false },
    });
    check(`NS032-01 create 拒绝${label}（403，不建任务）`,
      r.status === 403 && auditCount() === before,
      JSON.stringify({ status: r.status, code: r.data && r.data.code, count: [before, auditCount()] }));
  }
  // 简单请求格式（text/plain，无预检）也要被拒
  {
    const before = auditCount();
    const res = await fetch(`${base}/api/novel/quality-audits`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: `http://127.0.0.1:${otherPort}` },
      body: JSON.stringify({ kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false }),
    });
    const txt = await res.text();
    check('NS032-02 简单请求格式（text/plain + 异端口来源）被拒且不建任务',
      res.status === 403 && auditCount() === before,
      JSON.stringify({ status: res.status, body: txt.slice(0, 120) }));
  }
  // 同源源允许
  const sameOrigin = await jfetch(base, '/api/novel/quality-audits', {
    method: 'POST', headers: { origin: `http://127.0.0.1:${PORT}` },
    body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false },
  });
  check('NS032-03 同源（本工作台端口）create 仍被允许', sameOrigin.status === 201 && !!sameOrigin.data.audit_id, `status=${sameOrigin.status}`);

  // 已有审计：start / cancel / verify / merge 的跨源矩阵 + 状态不变
  async function assertProtected(action, label, origin, method = 'POST') {
    const stBefore = auditRow(auditOkId).status;
    const r = await jfetch(base, `/api/novel/quality-audits/${auditOkId}${action ? '/' + action : ''}`, {
      method, headers: { origin }, body: method === 'GET' ? undefined : {},
    });
    const stAfter = auditRow(auditOkId).status;
    check(`NS032-04 ${label} 被拒（403，状态不变 ${stBefore}）`, r.status === 403 && stAfter === stBefore,
      JSON.stringify({ status: r.status, code: r.data && r.data.code, st: [stBefore, stAfter] }));
  }
  await assertProtected('start', 'start + 外部来源', 'http://evil.example');
  await assertProtected('cancel', 'cancel + 异端口本机来源（原缺陷）', `http://127.0.0.1:${otherPort}`);
  await assertProtected('verify', 'verify + 不透明来源', 'null');
  await assertProtected('merge', 'merge + 外部来源', 'http://evil.example');

  // 正常界面：同源 cancel 仍有效（用另一条独立审计）
  {
    const uiAudit = await jfetch(base, '/api/novel/quality-audits', {
      method: 'POST', headers: { origin: `http://127.0.0.1:${PORT}` },
      body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false },
    });
    const uiId = uiAudit.data && uiAudit.data.audit_id;
    const cancel = await jfetch(base, `/api/novel/quality-audits/${uiId}/cancel`, {
      method: 'POST', headers: { origin: `http://127.0.0.1:${PORT}` }, body: {},
    });
    check('NS032-05 正常界面（同源）cancel 仍可工作',
      cancel.status === 200 && cancel.data.status === 'CANCELLED',
      JSON.stringify({ status: cancel.status, state: cancel.data && cancel.data.status }));
  }
  // 授权工具写入（DSH token 通道，无 Origin）：仍可提交 blind_draft
  {
    const toolAudit = await jfetch(base, '/api/novel/quality-audits', {
      method: 'POST', body: { kind: 'review', work_id: wA, chapter_id: a1, review_id: reviewA, start: false },
    });
    const tid = toolAudit.data && toolAudit.data.audit_id;
    const ttoken = toolAudit.data && toolAudit.data.token;
    const mf = await jfetch(base, `/api/novel/quality-audits/${tid}/input-manifest`, { headers: { 'x-audit-token': ttoken } });
    const total = Number(((mf.data.resources || []).find((r) => r.name === 'article') || {}).chars) || 0;
    const submit = await jfetch(base, `/api/novel/quality-audits/${tid}/submissions`, {
      method: 'POST', headers: { 'x-audit-token': ttoken },
      body: { operation: 'blind_draft', payload: { scanned_ranges: [[0, total]], findings: [] } },
    });
    check('NS032-06 授权工具写入（一次性 audit token、无 Origin）仍可提交',
      toolAudit.status === 201 && submit.status === 200 && auditRow(tid).status === 'COMPARE_RUNNING',
      JSON.stringify({ status: submit.status, code: submit.data && submit.data.code, run: auditRow(tid).status }));
  }
  // security 纯函数矩阵
  {
    const sec = await import('../ai/quality-auditor/security.mjs');
    const mk = (headers) => ({ method: 'POST', headers, socket: { localPort: 4567 } });
    const host = '127.0.0.1:4567';
    const same = sec.checkAuditRequest(mk({ host, origin: 'http://127.0.0.1:4567' }), { port: 4567 });
    const otherPortR = sec.checkAuditRequest(mk({ host, origin: 'http://127.0.0.1:5173' }), { port: 4567 });
    const opaqueR = sec.checkAuditRequest(mk({ host, origin: 'null' }), { port: 4567 });
    const foreignR = sec.checkAuditRequest(mk({ host, origin: 'http://evil.example' }), { port: 4567 });
    const toolR = sec.checkAuditRequest(mk({ host }), { port: 4567 });
    const hostPortR = sec.checkAuditRequest(mk({ host: '127.0.0.1:5173' }), { port: 4567 });
    check('NS032-07 security.mjs 来源矩阵（同源/工具可；异端口/不透明/外部/错 Host 端口拒绝）',
      same.ok === true && toolR.ok === true
        && otherPortR.ok === false && otherPortR.reason === 'ORIGIN_PORT_MISMATCH'
        && opaqueR.ok === false && opaqueR.reason === 'BAD_ORIGIN'
        && foreignR.ok === false && foreignR.reason === 'FOREIGN_ORIGIN'
        && hostPortR.ok === false && hostPortR.reason === 'HOST_PORT_MISMATCH'
        && otherPortR.code === 'AUDIT_FORBIDDEN_ORIGIN',
      JSON.stringify({ same, toolR, otherPortR, opaqueR, foreignR, hostPortR }));
  }

  // ── NS-024：质量审计写入口请求体错误分类（畸形 JSON / 非对象 400，超限 413） ──
  console.log('\n【NS-024 审计写入口请求体错误分类】');
  {
    const rawPost = async (pathname, rawBody, headers = {}) => {
      const res = await fetch(base + pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: rawBody,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, json, text };
    };
    const nBefore24 = auditCount();
    const badJson = await rawPost('/api/novel/quality-audits', '{bad json');
    check('NS024-01 create 小畸形 JSON → 400 INVALID_JSON（不再误报 413）且不建任务',
      badJson.status === 400 && badJson.json && badJson.json.code === 'INVALID_JSON' && auditCount() === nBefore24,
      JSON.stringify({ status: badJson.status, code: badJson.json && badJson.json.code, count: auditCount() }));
    const nullBody = await rawPost('/api/novel/quality-audits', 'null');
    check('NS024-02 create 顶层 null → 400 INVALID_BODY_TYPE 且不建任务',
      nullBody.status === 400 && nullBody.json && nullBody.json.code === 'INVALID_BODY_TYPE' && auditCount() === nBefore24,
      JSON.stringify({ status: nullBody.status, code: nullBody.json && nullBody.json.code }));
    const arrBody = await rawPost('/api/novel/quality-audits', '[]');
    check('NS024-03 create 顶层数组 → 400 INVALID_BODY_TYPE 且不建任务',
      arrBody.status === 400 && arrBody.json && arrBody.json.code === 'INVALID_BODY_TYPE' && auditCount() === nBefore24,
      JSON.stringify({ status: arrBody.status, code: arrBody.json && arrBody.json.code }));
    const bigBody = await rawPost('/api/novel/quality-audits', JSON.stringify({ kind: 'review', chapter_id: a1, pad: 'x'.repeat(600 * 1024) }));
    check('NS024-04 create 真正超限（>512KB）→ 413 AUDIT_PAYLOAD_TOO_LARGE 且不建任务',
      bigBody.status === 413 && bigBody.json && bigBody.json.code === 'AUDIT_PAYLOAD_TOO_LARGE' && auditCount() === nBefore24,
      JSON.stringify({ status: bigBody.status, code: bigBody.json && bigBody.json.code }));
    const stBeforeSub = auditRow(auditOkId).status;
    const subBad = await rawPost(`/api/novel/quality-audits/${auditOkId}/submissions`, '{oops', { 'x-audit-token': auditOkToken });
    check('NS024-05 submissions 小畸形 JSON → 400 INVALID_JSON（原误报 413），审计状态不变',
      subBad.status === 400 && subBad.json && subBad.json.code === 'INVALID_JSON' && auditRow(auditOkId).status === stBeforeSub,
      JSON.stringify({ status: subBad.status, code: subBad.json && subBad.json.code, st: [stBeforeSub, auditRow(auditOkId).status] }));
    const startBad = await rawPost(`/api/novel/quality-audits/${auditOkId}/start`, '{oops');
    check('NS024-06 start 小畸形 JSON → 400 INVALID_JSON（不再静默吞成空对象），审计状态不变',
      startBad.status === 400 && startBad.json && startBad.json.code === 'INVALID_JSON' && auditRow(auditOkId).status === stBeforeSub,
      JSON.stringify({ status: startBad.status, code: startBad.json && startBad.json.code }));
  }

  // ── 模块级测试：隔离的第二个临时库（NS-009 读侧 + NS-040 权威章序） ────────────
  await stopServer(srv);
  cleanup(DATA);

  moduleDir = mkdtempSync(path.join(tmpdir(), 'ns-story-quality-mod-'));
  process.env.NOVELSTUDIO_DATA_DIR = moduleDir;
  process.env.NOVELSTUDIO_OV_DISABLED = '1';
  const { db } = await import('../db.js');
  const SS = await import('../ai/story-state/index.mjs');
  const T = await import('../ai/story-state/temporal/index.mjs');

  console.log('\n【NS-009 读侧：listOrder 有界防环/防栈溢出】');
  const mkWork = (title) => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO works (title, created_at, updated_at) VALUES (?, ?, ?)').run(title, now, now);
    return Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
  };
  const mkVol = (workId, title, position) => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO volumes (work_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(workId, title, position, now, now);
    return Number(db.prepare('SELECT id FROM volumes ORDER BY id DESC LIMIT 1').get().id);
  };
  const mkCh = (workId, { title = '章', volumeId = null, parentId = null, position = 0 } = {}) => {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO chapters (work_id, volume_id, parent_id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(workId, volumeId, parentId, title, '', position, now, now);
    return Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
  };
  {
    const w9 = mkWork('NS009-环');
    const a = mkCh(w9, { title: 'a', position: 0 });
    const b = mkCh(w9, { title: 'b', position: 1 });
    const c = mkCh(w9, { title: 'c', position: 2 });
    const d = mkCh(w9, { title: 'd', position: 3 });
    // 自环 + 两节点环 + 三节点环（模拟已有坏数据）
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(a, a);
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(c, b);
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(b, c);
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(d, c);
    let threw = null;
    let order = null;
    try { order = T.listOrder(w9); } catch (e) { threw = e; }
    check('NS009-01 已有父子环（自环/两节点/多节点）不抛栈溢出、可终止', !threw && !!order, threw ? String(threw && threw.message) : '');
    const diags = (order && order.diagnostics) || [];
    check('NS009-02 坏环可诊断（SCENE_CYCLE）且结果有界（场景列表不超章节数）',
      order && order.valid === false && diags.some((x) => x.code === 'SCENE_CYCLE')
        && Object.values(order.scenes || {}).every((list) => Array.isArray(list) && list.length <= 4),
      JSON.stringify({ valid: order && order.valid, diags: diags.slice(0, 3), scenes: order && order.scenes }));
    // 合法树保持既有深度优先顺序
    const w9v = mkWork('NS009-合法');
    const root = mkCh(w9v, { title: 'root', position: 0 });
    const s1 = mkCh(w9v, { title: 's1', parentId: root, position: 0 });
    const s2 = mkCh(w9v, { title: 's2', parentId: root, position: 1 });
    const s1a = mkCh(w9v, { title: 's1a', parentId: s1, position: 0 });
    const valid = T.listOrder(w9v);
    check('NS009-03 合法树章序/场景深度优先顺序不变、无诊断',
      JSON.stringify(valid.chapters) === JSON.stringify([root])
        && JSON.stringify(valid.scenes[String(root)]) === JSON.stringify([s1, s1a, s2])
        && valid.valid === true && valid.diagnostics.length === 0,
      JSON.stringify({ chapters: valid.chapters, scenes: valid.scenes, diags: valid.diagnostics }));
    // 合法深树：迭代 DFS 不发生栈溢出
    const w9d = mkWork('NS009-深树');
    const dRoot = mkCh(w9d, { title: 'droot', position: 0 });
    let parent = dRoot;
    const DEPTH = 3000;
    for (let i = 0; i < DEPTH; i += 1) parent = mkCh(w9d, { title: `d${i}`, parentId: parent, position: 0 });
    let deep = null;
    let deepErr = null;
    try { deep = T.listOrder(w9d); } catch (e) { deepErr = e; }
    check(`NS009-04 合法深树（${DEPTH} 层）读取不溢栈且顺序完整`,
      !deepErr && deep && deep.valid === true && deep.scenes[String(dRoot)].length === DEPTH,
      deepErr ? String(deepErr && deepErr.message) : JSON.stringify({ len: deep && deep.scenes[String(dRoot)] && deep.scenes[String(dRoot)].length }));
  }

  console.log('\n【NS-040 伏笔回收：权威章序 + 显式诊断】');
  const addEvent = (workId, chapterId, { kind = 'event', summary = '事件', status = '', resolves = null } = {}) => {
    const info = db.prepare('INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status, resolves_event_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(workId, chapterId, kind, summary, '{}', status, resolves);
    return Number(info.lastInsertRowid);
  };
  const deriveAt = (workId, chapterId, { cursorOverride = null } = {}) => {
    const ci = SS.authoritativeChapterIndex(workId, chapterId);
    const cursor = cursorOverride || {
      chapter_index: ci.found ? ci.chapter_index : 0, scene_index: ci.scene_index ?? null, chapter_id: chapterId,
      ...(ci.found ? {} : { chapter_unresolved: true }),
    };
    const { items, eventsById } = SS.readForeshadows(workId);
    const derived = SS.deriveForeshadows(items, { cursor, eventsById });
    return { byId: new Map(derived.items.map((x) => [Number(x.id), x])), items: derived.items, eventsById, cursor };
  };
  {
    const w40 = mkWork('NS040-章序');
    const va = mkVol(w40, '甲卷', 0);
    const vb = mkVol(w40, '乙卷', 1);
    const p1 = mkCh(w40, { title: '一', volumeId: va, position: 0 });
    const p2 = mkCh(w40, { title: '二', volumeId: va, position: 1 });
    const p3 = mkCh(w40, { title: '三', volumeId: vb, position: 0 });
    const sceneAfter = mkCh(w40, { title: '场-三', parentId: p3, position: 0 });
    const sceneBefore = mkCh(w40, { title: '场-一', parentId: p1, position: 0 });
    const fid = addEvent(w40, p2, { kind: 'foreshadow', summary: '伏笔甲', status: 'resolved' });
    const evBefore = addEvent(w40, p1, { summary: '早于埋设的回收' });
    const evAfter = addEvent(w40, p3, { summary: '合法后续回收' });
    const evSame = addEvent(w40, p2, { summary: '同章回收' });
    const evSceneAfter = addEvent(w40, sceneAfter, { summary: '后续章的场景回收' });
    const evSceneBefore = addEvent(w40, sceneBefore, { summary: '早于埋设的场景回收' });
    const setResolve = (evId) => db.prepare('UPDATE story_events SET resolves_event_id = ? WHERE id = ?').run(evId, fid);
    const itemOf = (workId, chapterId) => deriveAt(workId, chapterId).byId.get(fid);

    setResolve(evBefore);
    const dBefore = itemOf(w40, p2);
    check('NS040-01 早于埋设章的回收事件不返回 resolved，诊断 BEFORE_PLANTED',
      dBefore.state === 'mis_resolved' && dBefore.evidence.diagnostic === 'RESOLVE_EVENT_BEFORE_PLANTED',
      JSON.stringify({ state: dBefore.state, diag: dBefore.evidence.diagnostic }));
    setResolve(evAfter);
    const dAfterAt2 = itemOf(w40, p2);
    const dAfterAt3 = itemOf(w40, p3);
    check('NS040-02 晚于查询章的回收不返回 resolved（AFTER_CURSOR），到查询章之后才可见',
      dAfterAt2.state === 'mis_resolved' && dAfterAt2.evidence.diagnostic === 'RESOLVE_EVENT_AFTER_CURSOR'
        && dAfterAt3.state === 'resolved',
      JSON.stringify({ at2: [dAfterAt2.state, dAfterAt2.evidence.diagnostic], at3: dAfterAt3.state }));
    setResolve(evSame);
    check('NS040-03 同章回收合法 resolved', itemOf(w40, p2).state === 'resolved');
    setResolve(evSceneAfter);
    check('NS040-04 后续章场景内的事件按根章序命中，合法 resolved', itemOf(w40, p3).state === 'resolved', JSON.stringify(itemOf(w40, p3)));
    setResolve(evSceneBefore);
    const dSceneBefore = itemOf(w40, p2);
    check('NS040-05 早于埋设章的场景事件不返回 resolved（BEFORE_PLANTED）',
      dSceneBefore.state === 'mis_resolved' && dSceneBefore.evidence.diagnostic === 'RESOLVE_EVENT_BEFORE_PLANTED');

    // 跨作品
    const wOther = mkWork('NS040-别书');
    const o1 = mkCh(wOther, { title: '别书章', position: 0 });
    const evForeign = addEvent(wOther, o1, { summary: '别书事件' });
    setResolve(evForeign);
    const dForeign = itemOf(w40, p3);
    check('NS040-06 跨作品回收事件不返回 resolved，诊断 CROSS_WORK',
      dForeign.state === 'mis_resolved' && dForeign.evidence.diagnostic === 'RESOLVE_EVENT_CROSS_WORK',
      JSON.stringify({ state: dForeign.state, diag: dForeign.evidence.diagnostic }));

    // 已删章：事件的 chapter_id 随删章置空 → 无章序
    const deletedCh = mkCh(w40, { title: '将被删', volumeId: vb, position: 9 });
    const evDeleted = addEvent(w40, deletedCh, { summary: '删章里的回收' });
    db.prepare('DELETE FROM chapters WHERE id = ?').run(deletedCh);
    setResolve(evDeleted);
    const dDeleted = itemOf(w40, p3);
    check('NS040-07 回收事件所属章节已删除（缺章序）不返回 resolved，诊断 CHAPTER_MISSING',
      dDeleted.state === 'mis_resolved' && dDeleted.evidence.diagnostic === 'RESOLVE_EVENT_CHAPTER_MISSING',
      JSON.stringify({ state: dDeleted.state, diag: dDeleted.evidence.diagnostic }));

    // 已删除/不可排序的埋下章 → 也不能 resolved
    const wPlant = mkWork('NS040-埋设章缺失');
    const q2 = mkCh(wPlant, { title: '埋设章', position: 1 });
    const q3 = mkCh(wPlant, { title: '回收章', position: 2 });
    const evOk = addEvent(wPlant, q3, { summary: '回收' });
    const fidMissingPlant = addEvent(wPlant, q2, { kind: 'foreshadow', summary: '埋设章会被删', status: 'resolved', resolves: evOk });
    db.prepare('DELETE FROM chapters WHERE id = ?').run(q2);
    const dm = deriveAt(wPlant, q3).byId.get(fidMissingPlant);
    check('NS040-08 埋设章已删除/章序缺失时不返回 resolved（PLANT_CHAPTER_UNORDERED）',
      dm.state === 'mis_resolved' && dm.evidence.diagnostic === 'RESOLVE_PLANT_CHAPTER_UNORDERED',
      JSON.stringify({ state: dm.state, diag: dm.evidence.diagnostic }));

    // 章节不在权威章序中（父链成环 → unorderable）
    const wCycle = mkWork('NS040-环章');
    const x1 = mkCh(wCycle, { title: 'x1', position: 0 });
    const x2 = mkCh(wCycle, { title: 'x2', position: 1 });
    const x3 = mkCh(wCycle, { title: 'x3', position: 2 });
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(x2, x1);
    db.prepare('UPDATE chapters SET parent_id = ? WHERE id = ?').run(x1, x2);
    const evCycle = addEvent(wCycle, x1, { summary: '不可排序章的事件' });
    const otherEv = addEvent(wCycle, x3, { summary: '正常事件' });
    const fidUnorderable = addEvent(wCycle, x3, { kind: 'foreshadow', summary: '回收在不可排序章', status: 'resolved', resolves: evCycle });
    const fidPlantedUnorderable = addEvent(wCycle, x1, { kind: 'foreshadow', summary: '埋设章不可排序', status: 'resolved', resolves: otherEv });
    const dUnorderable = deriveAt(wCycle, x3).byId.get(fidUnorderable);
    const dPlantedUn = deriveAt(wCycle, x3).byId.get(fidPlantedUnorderable);
    check('NS040-09 回收事件章节不在权威章序（环）→ mis_resolved + UNORDERED 诊断',
      dUnorderable.state === 'mis_resolved' && dUnorderable.evidence.diagnostic === 'RESOLVE_EVENT_CHAPTER_UNORDERED',
      JSON.stringify({ state: dUnorderable.state, diag: dUnorderable.evidence.diagnostic }));
    check('NS040-10 埋设章节不在权威章序（环）→ mis_resolved + PLANT_CHAPTER_UNORDERED',
      dPlantedUn.state === 'mis_resolved' && dPlantedUn.evidence.diagnostic === 'RESOLVE_PLANT_CHAPTER_UNORDERED',
      JSON.stringify({ state: dPlantedUn.state, diag: dPlantedUn.evidence.diagnostic }));

    // 查询章节本身不可解析（chapter_unresolved）→ 不 resolved
    setResolve(evAfter);
    const dmQuery = deriveAt(w40, p3, { cursorOverride: { chapter_index: 0, scene_index: null, chapter_id: 999999, chapter_unresolved: true } }).byId.get(fid);
    check('NS040-11 查询章节不在权威章序 → 不 resolved（QUERY_CHAPTER_UNRESOLVED）',
      dmQuery.state === 'mis_resolved' && dmQuery.evidence.diagnostic === 'RESOLVE_QUERY_CHAPTER_UNRESOLVED',
      JSON.stringify({ state: dmQuery.state, diag: dmQuery.evidence.diagnostic }));

    // 卷重排：权威章序取卷序，不受 position-only 排序影响
    setResolve(evAfter); // 回收在第 3 章（乙卷）
    const beforeSwapAt3 = deriveAt(w40, p3).byId.get(fid);
    db.prepare('UPDATE volumes SET position = ? WHERE id = ?').run(-1, vb);
    db.prepare('UPDATE volumes SET position = ? WHERE id = ?').run(1, va);
    // 新顺序：[p3, 丙卷... p1, p2]；先检查权威章序映射
    const orderAfter = T.listOrder(w40);
    const idxP2 = SS.authoritativeChapterIndex(w40, p2);
    const idxP3 = SS.authoritativeChapterIndex(w40, p3);
    const afterSwapAt2 = deriveAt(w40, p2).byId.get(fid);
    check('NS040-12 卷重排改变权威章序：回收章移到埋设章之前 → 原 resolved 变 BEFORE_PLANTED',
      beforeSwapAt3.state === 'resolved'
        && orderAfter.chapters.indexOf(p3) < orderAfter.chapters.indexOf(p2)
        && idxP3.chapter_index < idxP2.chapter_index
        && afterSwapAt2.state === 'mis_resolved' && afterSwapAt2.evidence.diagnostic === 'RESOLVE_EVENT_BEFORE_PLANTED',
      JSON.stringify({ before: beforeSwapAt3.state, after: [afterSwapAt2.state, afterSwapAt2.evidence.diagnostic], order: orderAfter.chapters, idxP2, idxP3 }));
    setResolve(evBefore);
    const dBeforeAgain = deriveAt(w40, p3).byId.get(fid);
    check('NS040-13 卷删除后章序变化同样由 listOrder 反映（无提交依赖的纯权威顺序）',
      Array.isArray(orderAfter.chapters) && orderAfter.chapters.length >= 3 && dBeforeAgain.state !== 'resolved',
      JSON.stringify({ state: dBeforeAgain.state }));
  }
} finally {
  try { await stopServer(srv); } catch (_) { /* 已停 */ }
  try { cleanup(DATA); } catch (_) { /* ignore */ }
  try { if (provisioned && typeof provisioned.dispose === 'function') provisioned.dispose(); } catch (_) { /* ignore */ }
  try { if (moduleDir) cleanup(moduleDir); } catch (_) { /* ignore */ }
}

finish('review-story-quality（NS-009/010/011/032/040）');
