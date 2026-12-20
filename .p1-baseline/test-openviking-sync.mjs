#!/usr/bin/env node
/**
 * test-openviking-sync.mjs —— 合并同步的离线时序证据（P1-02 / P1-03 / P2-08 / P3-08）。
 *
 * 为什么不连真实 OpenViking：这里要证明的是**顺序与次数**（删除有没有发、未变更的有没有重写、
 * 退出前有没有冲刷、删除后重建会不会被哈希跳过），不是服务端语义。用 fake `ovClient` 记录
 * 每一次 write/remove，就能在零网络、零计费下逐条断言。
 *
 * 覆盖：
 *   ① 首次全量同步写入作品文件；
 *   ② 同内容再同步 → 0 次写（P1-03 的内容哈希去重）；
 *   ③ 新增一章 → 只写该章（meta 等未变更文件不重写）；
 *   ④ 删除一章 → 远端文件被删，且同步结束后不会被写回（P1-02 tombstone）；
 *   ⑤ `flushDebouncedSync` 不等 15 秒窗口（P2-08）；
 *   ⑥ 删除后重建同内容 → 必须重新写（P3-08 哈希失效）；
 *   ⑦ 在途同步阻塞时，flush 会先 drain，再应用删除（竞态顺序）。
 *
 * 用法: node .p1-baseline/test-openviking-sync.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-ov-sync-'));
// 必须在 import db.js / openviking-sync.js 之前设置：db.js 在模块加载时就会打开数据库。
process.env.NOVELSTUDIO_DATA_DIR = TMP;
delete process.env.NOVELSTUDIO_OV_DISABLED;

const { db } = await import('../db.js');
const { ovClient, pendingQueueLength } = await import('../openviking.js');
const sync = await import('../openviking-sync.js');

let pass = 0;
const fails = [];
const skips = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? `  — ${detail}` : ''}`); }
};
// 跳过必须显式计数：skipped 不等于 passed（AGENTS.md §6），否则"没测"会伪装成"通过"。
const skip = (name, why) => { skips.push({ name, why }); console.log(`  ⊘ SKIP ${name} — ${why}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fake OpenViking：记录调用 + 维护远端文件表 ─────────────────────────────
const remote = new Map();
const calls = [];
let writeGate = null;
ovClient.write = async (uri, content) => {
  calls.push({ op: 'write', uri, at: Date.now() });
  if (writeGate && writeGate.uri === uri && !writeGate.released) {
    writeGate.hit = true;
    await writeGate.promise;
  }
  remote.set(uri, String(content ?? ''));
  return { ok: true };
};
ovClient.remove = async (uri, options = {}) => {
  calls.push({ op: 'remove', uri, recursive: !!options.recursive, at: Date.now() });
  if (options.recursive) {
    for (const key of [...remote.keys()]) {
      if (key === uri || key.startsWith(`${uri}/`)) remote.delete(key);
    }
  } else {
    remote.delete(uri);
  }
  return { ok: true };
};
// R4-09：全量同步会 list 本作品目录来清理升级前残留的归档角色卡（旧版只写不删）。
ovClient.list = async (uri, options = {}) => {
  calls.push({ op: 'list', uri, at: Date.now() });
  const base = String(uri || '').replace(/\/+$/, '');
  const entries = [];
  for (const key of remote.keys()) {
    if (key === base || !key.startsWith(`${base}/`)) continue;
    if (options.recursive !== true && key.slice(base.length + 1).includes('/')) continue;
    entries.push({ uri: key, isDir: false });
  }
  return { ok: true, entries, error: '' };
};

const writesSince = (mark, uri = '') => calls.slice(mark).filter((c) => c.op === 'write' && c.uri.includes(uri));
const removesSince = (mark, uri = '') => calls.slice(mark).filter((c) => c.op === 'remove' && c.uri.includes(uri));

try {
  // ── 种子：1 本作品 / 1 章 ──────────────────────────────────────────────
  db.prepare('INSERT INTO works (title, description) VALUES (?, ?)').run('同步测试书', '只在本测试的临时库里');
  const workId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  const insertChapter = db.prepare('INSERT INTO chapters (work_id, title, content, position, target_words) VALUES (?, ?, ?, ?, ?)');
  insertChapter.run(workId, '第1章', '<p>第一章正文。</p>', 0, 600);
  const c1 = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  const dir = sync.workDir(workId);
  const uriOf = (rel) => `${dir}/${rel}`;

  console.log('\n【1. 首次全量同步 + 第二次内容哈希去重】');
  {
    const r1 = await sync.syncWorkFull(workId);
    ok('首次同步成功', r1 && r1.ok === true, JSON.stringify(r1));
    ok('作品 meta / 大纲 / 第1章 都在远端',
      remote.has(uriOf('meta.md')) && remote.has(uriOf('outline.md')) && remote.has(uriOf(`chapters/${c1}.md`)));
    const mark = calls.length;
    const r2 = await sync.syncWorkFull(workId);
    ok('第二次同步成功（全部命中哈希）', r2 && r2.ok === true, JSON.stringify(r2));
    ok('第二次同步 0 次写（P1-03：不为同一段文字反复付费）', writesSince(mark).length === 0,
      `实际写入 ${writesSince(mark).length} 条：${writesSince(mark).map((c) => c.uri).slice(0, 5).join('、')}`);
    ok('第二次同步把 skipped 计数如实回报', Number(r2.skipped) > 0, JSON.stringify(r2));
  }

  console.log('\n【2. 新增一章：只写该章，不重写 meta】');
  {
    insertChapter.run(workId, '第2章', '<p>第二章正文。</p>', 1, 600);
    const c2 = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    const mark = calls.length;
    sync.notifyChange('chapters', { workId, id: c2 });
    await sync.flushDebouncedSync(); // 不等 15 秒：退出冲刷必须覆盖合并队列（P2-08）
    ok('flush 立即处理了合并队列（未等 15s）', writesSince(mark, `chapters/${c2}.md`).length === 1,
      `第2章写入 ${writesSince(mark, `chapters/${c2}.md`).length} 次`);
    ok('未变更的 meta 没有被重写', writesSince(mark, 'meta.md').length === 0);
    ok('第1章没有被重写', writesSince(mark, `chapters/${c1}.md`).length === 0);
    ok('第2章已进入远端', remote.has(uriOf(`chapters/${c2}.md`)));
  }

  let deletedChapterId = 0;
  console.log('\n【3. 删除一章：远端文件消失，且同步后不复活（P1-02）】');
  {
    const c2 = Number(db.prepare('SELECT id FROM chapters WHERE work_id = ? ORDER BY position DESC LIMIT 1').get(workId).id);
    const target = uriOf(`chapters/${c2}.md`);
    ok('删除前第2章在远端（阴性对照：不是空跑）', remote.has(target));
    db.prepare('DELETE FROM chapters WHERE id = ?').run(c2);
    const mark = calls.length;
    sync.notifyChange('chapters', { workId, id: c2, deleted: true });
    await sync.flushDebouncedSync();
    ok('删除后远端文件不存在', !remote.has(target));
    ok('确实发出了 remove（不是靠本地假象）', removesSince(mark, `chapters/${c2}.md`).length >= 1,
      `remove ${removesSince(mark, `chapters/${c2}.md`).length} 次`);
    ok('删除之后没有再把该章写回（tombstone 在同步结束后应用）',
      writesSince(mark, `chapters/${c2}.md`).length === 0);
    deletedChapterId = c2;
  }

  console.log('\n【4. 删除后重建同内容（同一 id）：哈希已清，必须重写（P3-08）】');
  {
    // ⚠ 必须复用被删章节的 **id**：旧写法用 MAX(id)+1 会得到新 URI，新 URI 本来就没有哈希，
    // 断言变成恒真（独立复审抓到的测试缺陷）。
    const c2 = deletedChapterId;
    db.prepare('INSERT INTO chapters (id, work_id, title, content, position, target_words) VALUES (?, ?, ?, ?, ?, ?)')
      .run(c2, workId, '第2章（重建）', '<p>第二章正文。</p>', 1, 600);
    const mark = calls.length;
    sync.notifyChange('chapters', { workId, id: c2 });
    await sync.flushDebouncedSync();
    ok('删除后重建同内容会重新写入', writesSince(mark, `chapters/${c2}.md`).length === 1,
      `实际写入 ${writesSince(mark, `chapters/${c2}.md`).length} 次`);
    ok('重建后的文件真的回到远端', remote.has(uriOf(`chapters/${c2}.md`)));
  }

  console.log('\n【5. 在途同步未结束时，flush 先 drain 再删（竞态顺序）】');
  {
    const targetChapter = Number(db.prepare('SELECT id FROM chapters WHERE work_id = ? ORDER BY position ASC LIMIT 1').get(workId).id);
    const target = uriOf(`chapters/${targetChapter}.md`);
    // 先改正文（否则内容哈希命中，syncWorkFull 根本不会写这一章，也就制造不出在途写）。
    db.prepare('UPDATE chapters SET content = ? WHERE id = ?').run('<p>第一章正文（在途写测试）。</p>', targetChapter);
    // 让下一次对第 1 章的写入阻塞，制造"在途同步"。
    let releaseWrite;
    const gatePromise = new Promise((resolve) => { releaseWrite = resolve; });
    writeGate = { uri: target, promise: gatePromise, released: false, hit: false };
    const inflight = sync.syncWorkFull(workId);
    // 等到它真的撞上阻塞写（最多 2 秒）。
    for (let i = 0; i < 200 && !writeGate.hit; i += 1) await sleep(10);
    ok('已制造在途写（阴性对照：写入确实被阻塞）', writeGate.hit === true);

    db.prepare('DELETE FROM chapters WHERE id = ?').run(targetChapter);
    const mark = calls.length;
    sync.notifyChange('chapters', { workId, id: targetChapter, deleted: true });
    let flushed = false;
    const flushPromise = sync.flushDebouncedSync().then(() => { flushed = true; });
    await sleep(30);
    ok('flush 在在途同步结束前不返回（drain 生效）', flushed === false);
    writeGate.released = true;
    releaseWrite();
    writeGate = null;
    await inflight;
    await flushPromise;
    ok('最终删除生效（在途写没有把已删章节留在远端）', !remote.has(target));
    const seq = calls.slice(mark).filter((c) => c.uri === target);
    const last = seq[seq.length - 1];
    ok('该 URI 的最后一次副作用是 remove', !!last && last.op === 'remove',
      `最后一条：${last ? last.op : '无'}`);
  }

  console.log('\n【6. 非章节资源删除也不会被在途全量写复活】');
  {
    db.prepare('INSERT INTO terms (work_id, title, content) VALUES (?, ?, ?)').run(workId, '被删词条', '词条内容');
    const termId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    await sync.syncWorkFull(workId);
    const termUri = uriOf(`settings/${termId}.md`);
    ok('删除前词条文件在远端（阴性对照）', remote.has(termUri));

    // 改内容让下一轮全量同步会写这个 term，并阻塞该写，制造"旧快照在途"。
    db.prepare('UPDATE terms SET content = ? WHERE id = ?').run('词条内容（在途写测试）', termId);
    let releaseTerm;
    const termGate = new Promise((resolve) => { releaseTerm = resolve; });
    writeGate = { uri: termUri, promise: termGate, released: false, hit: false };
    const inflightTerm = sync.syncWorkFull(workId);
    for (let i = 0; i < 200 && !writeGate.hit; i += 1) await sleep(10);
    ok('已制造词条在途写（阴性对照：写入确实被阻塞）', writeGate.hit === true);

    db.prepare('DELETE FROM terms WHERE id = ?').run(termId);
    sync.notifyChange('terms', { workId, id: termId, deleted: true });
    let flushed = false;
    const flushTerm = sync.flushDebouncedSync().then(() => { flushed = true; });
    await sleep(30);
    ok('flush 在在途全量同步结束前不返回（单文件删除也先 drain）', flushed === false);

    writeGate.released = true;
    releaseTerm();
    writeGate = null;
    await inflightTerm;
    await flushTerm;
    ok('词条删除后远端不存在（旧快照没有复活它）', !remote.has(termUri));
    const lastTerm = calls.filter((c) => c.uri === termUri).pop();
    ok('词条 URI 最后一次副作用是 remove', !!lastTerm && lastTerm.op === 'remove',
      `最后一条：${lastTerm ? lastTerm.op : '无'}`);
  }

  console.log('\n【7. 删除后在 flush 前重建同 id：tombstone 必须撤销，不能误删】');
  {
    insertChapter.run(workId, '第3章', '<p>第三章正文。</p>', 2, 600);
    const c3 = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    await sync.syncWorkFull(workId);
    const c3Uri = uriOf(`chapters/${c3}.md`);
    ok('重建前第3章在远端（阴性对照）', remote.has(c3Uri));
    db.prepare('DELETE FROM chapters WHERE id = ?').run(c3);
    sync.notifyChange('chapters', { workId, id: c3, deleted: true });
    await sleep(20); // 让立即 safeRemove 先落地，再模拟"删除后马上重建"
    db.prepare('INSERT INTO chapters (id, work_id, title, content, position, target_words) VALUES (?, ?, ?, ?, ?, ?)')
      .run(c3, workId, '第3章（回填）', '<p>第三章正文。</p>', 2, 600);
    sync.notifyChange('chapters', { workId, id: c3 });
    await sync.flushDebouncedSync();
    ok('同 id 重建后 tombstone 被撤销，文件留在远端', remote.has(c3Uri));
  }

  console.log('\n【8. 删除发生在在途全量同步期间：旧快照不得把该章写回（R2-05）】');
  {
    insertChapter.run(workId, '第4章（在途删除）', '<p>第四章正文。</p>', 3, 600);
    const c4 = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    await sync.syncWorkFull(workId);
    const c4Uri = uriOf(`chapters/${c4}.md`);
    ok('删除前第4章在远端（阴性对照）', remote.has(c4Uri));

    // 改一个**仍然存在**的章节（§5 已把第 1 章删掉）：下一轮全量同步会**在第 4 章之前**
    // 阻塞在这一章，第 4 章尚未被写。
    const liveChapter = Number(db.prepare('SELECT id FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC LIMIT 1').get(workId).id);
    db.prepare('UPDATE chapters SET content = ? WHERE id = ?').run('<p>第一章正文（删除窗口测试）。</p>', liveChapter);
    const liveUri = uriOf(`chapters/${liveChapter}.md`);
    let releaseWindow;
    const windowGate = new Promise((resolve) => { releaseWindow = resolve; });
    writeGate = { uri: liveUri, promise: windowGate, released: false, hit: false };
    const inflightWindow = sync.syncWorkFull(workId);
    for (let i = 0; i < 200 && !writeGate.hit; i += 1) await sleep(10);
    ok('已制造"全量同步在途且尚未写到第 4 章"（阴性对照）', writeGate.hit === true);

    db.prepare('DELETE FROM chapters WHERE id = ?').run(c4);
    sync.notifyChange('chapters', { workId, id: c4, deleted: true });
    for (let i = 0; i < 50 && remote.has(c4Uri); i += 1) await sleep(10); // 等"立即删除"落地
    ok('删除后立即从远端消失（不是等 15s 后才删）', !remote.has(c4Uri));
    const markAfterDelete = calls.length;
    writeGate.released = true;
    releaseWindow();
    writeGate = null;
    await inflightWindow;
    // 旧实现：旧快照继续写，文件被重新创建 → 窗口内仍可召回已删正文。
    ok('在途旧同步没有把已删章节写回（窗口内不得复活）', !remote.has(c4Uri),
      `远端存在=${remote.has(c4Uri)}`);
    ok('在途旧同步对该 URI 一次写都没有（不是"先写回再删掉"）',
      calls.slice(markAfterDelete).every((c) => c.uri !== c4Uri),
      `删除后写入 ${calls.slice(markAfterDelete).filter((c) => c.uri === c4Uri).length} 次`);
    await sync.flushDebouncedSync();
    const lastC4 = calls.filter((c) => c.uri === c4Uri).pop();
    ok('flush 应用 tombstone 后仍不存在，且最后一次副作用是 remove',
      !remote.has(c4Uri) && !!lastC4 && lastC4.op === 'remove',
      `最后一条：${lastC4 ? lastC4.op : '无'}`);
  }

  console.log('\n【8b. 归档角色退出活跃链路：全量/增量同步不写归档角色，归档时删远端文件，召回过滤】');
  {
    const insChar = db.prepare('INSERT INTO characters (work_id, name, identity, archived) VALUES (?, ?, ?, ?)');
    insChar.run(workId, '活跃角色甲', '主角', 0);
    const activeId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    insChar.run(workId, '归档角色乙', '旧配角', 1);
    const archivedId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    insChar.run(workId, '活跃角色丙', '配角', 0);
    const activeId2 = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare('INSERT INTO character_relations (work_id, from_character_id, to_character_id, relation, description) VALUES (?, ?, ?, ?, ?)')
      .run(workId, activeId2, archivedId, '旧友', '与归档角色的关系');
    db.prepare('INSERT INTO character_relations (work_id, from_character_id, to_character_id, relation, description) VALUES (?, ?, ?, ?, ?)')
      .run(workId, activeId2, activeId, '搭档', '活跃角色间的关系');

    const expected = sync.expectedWorkUris(workId);
    ok('expectedWorkUris 不含归档角色卡、含活跃角色卡',
      !expected.some((u) => u.endsWith(`/characters/${archivedId}.md`))
      && expected.some((u) => u.endsWith(`/characters/${activeId}.md`))
      && expected.some((u) => u.endsWith(`/characters/${activeId2}.md`)));

    const mark = calls.length;
    // R4-09：模拟升级前就已归档的角色在远端残留的旧角色卡（旧全量同步只写不删）——全量同步必须顺手清掉。
    remote.set(uriOf(`characters/${archivedId}.md`), '# 角色：归档角色乙\n旧卡残留');
    const rFull = await sync.syncWorkFull(workId);
    ok('全量同步成功且不写归档角色卡', rFull && rFull.ok === true
      && !remote.has(uriOf(`characters/${archivedId}.md`))
      && writesSince(mark, `characters/${archivedId}.md`).length === 0,
      JSON.stringify({ ok: rFull && rFull.ok, archivedWritten: writesSince(mark, `characters/${archivedId}.md`).length }));
    ok('R4-09 全量同步清理远端残留的已归档角色卡（旧卡不再占检索名额），活跃角色卡保留',
      rFull && rFull.ok === true && Number(rFull.pruned) >= 1
      && removesSince(mark, `characters/${archivedId}.md`).length >= 1
      && remote.has(uriOf(`characters/${activeId}.md`)) && remote.has(uriOf(`characters/${activeId2}.md`)),
      JSON.stringify({ pruned: rFull && rFull.pruned, archivedRemoved: removesSince(mark, `characters/${archivedId}.md`).length }));
    ok('活跃角色卡写入，且不含指向归档角色的关系行', remote.has(uriOf(`characters/${activeId}.md`))
      && remote.has(uriOf(`characters/${activeId2}.md`))
      && String(remote.get(uriOf(`characters/${activeId2}.md`))).includes('活跃角色甲')
      && !String(remote.get(uriOf(`characters/${activeId2}.md`))).includes('归档角色乙'));

    // 活跃 → 归档：增量同步必须删除远端角色卡（不得继续写入）
    db.prepare('UPDATE characters SET archived = 1 WHERE id = ?').run(activeId);
    const mark2 = calls.length;
    sync.notifyChange('characters', { workId, id: activeId });
    await sync.flushDebouncedSync();
    ok('角色归档后增量同步删除远端角色卡（不是继续写）',
      !remote.has(uriOf(`characters/${activeId}.md`))
      && removesSince(mark2, `characters/${activeId}.md`).length >= 1
      && writesSince(mark2, `characters/${activeId}.md`).length === 0);
    // 关系变更涉及归档端点：只删该归档角色卡、不把它写回；活跃端点卡正常刷新
    const relToArchivedId = Number(db.prepare('SELECT id FROM character_relations WHERE work_id = ? AND to_character_id = ?').get(workId, archivedId).id);
    const mark3 = calls.length;
    sync.notifyChange('relations', { workId, id: relToArchivedId });
    await sync.flushDebouncedSync();
    ok('关系同步涉及归档端点：归档角色卡只删不写，活跃端点卡刷新',
      removesSince(mark3, `characters/${archivedId}.md`).length >= 1
      && writesSince(mark3, `characters/${archivedId}.md`).length === 0
      && writesSince(mark3, `characters/${activeId2}.md`).length >= 1);
    ok('已归档角色不会被后续全量同步写回', (await sync.syncWorkFull(workId))
      && !remote.has(uriOf(`characters/${activeId}.md`)) && writesSince(mark3, `characters/${activeId}.md`).length === 0);
    // 删除本就不存在的归档角色卡（服务端 404）按幂等成功处理，不得把 404 当失败塞进离线重试队列
    {
      const savedRemove = ovClient.remove;
      const beforePending = pendingQueueLength();
      ovClient.remove = async () => ({ ok: false, status: 404, error: { message: 'HTTP 404' } });
      sync.notifyChange('characters', { workId, id: archivedId });
      await sync.flushDebouncedSync();
      ovClient.remove = savedRemove;
      ok('删除不存在的归档角色卡（404）按幂等成功处理，不入离线重试队列',
        pendingQueueLength() === beforePending,
        JSON.stringify({ before: beforePending, after: pendingQueueLength() }));
    }

    // 召回来源校验：残留的归档角色卡文件也不得进入上下文
    const { filterRecallItems, validateRecallItem } = await import('../ai/openviking/recall-meta.mjs');
    const verdictArchived = validateRecallItem({ uri: uriOf(`characters/${activeId}.md`) }, {
      workUri: dir, archivedCharacterIds: new Set([String(activeId)]),
    });
    const verdictActive = validateRecallItem({ uri: uriOf(`characters/${activeId2}.md`) }, {
      workUri: dir, archivedCharacterIds: new Set([String(activeId)]),
    });
    ok('validateRecallItem：已归档角色卡返回 archived_character，活跃角色卡仍放行',
      verdictArchived.ok === false && verdictArchived.code === 'archived_character'
      && verdictActive.ok === true,
      JSON.stringify({ archived: verdictArchived.code, active: verdictActive.ok }));
    const filtered = filterRecallItems([
      { uri: uriOf(`characters/${activeId}.md`), score: 90, text: '# 角色：归档' },
      { uri: uriOf(`characters/${activeId2}.md`), score: 80, text: '# 角色：活跃' },
    ], { workUri: dir, archivedCharacterIds: new Set([String(activeId)]) });
    ok('filterRecallItems 过滤掉归档角色卡并留 dropped 记录',
      filtered.kept.length === 1 && filtered.kept[0].uri === uriOf(`characters/${activeId2}.md`)
      && filtered.dropped.some((d) => d.code === 'archived_character'));

    // 端到端 getSemanticRecall：即使索引返回残留归档角色卡，也不进入 hit
    const savedFind = ovClient.find;
    const savedRead = ovClient.readContent;
    try {
      ovClient.find = async () => [
        { uri: uriOf(`characters/${activeId}.md`), score: 0.95, abstract: '# 角色：归档角色甲\n旧内容' },
        { uri: uriOf(`characters/${activeId2}.md`), score: 0.9, abstract: '# 角色：活跃角色丙\n活跃内容' },
      ];
      ovClient.readContent = async (uri) => ({
        ok: true,
        text: String(uri).includes(`characters/${activeId}.md`) ? '# 角色：归档角色甲\n旧内容' : '# 角色：活跃角色丙\n活跃内容',
      });
      const recall = await sync.getSemanticRecall(workId, null);
      ok('getSemanticRecall 不返回已归档角色卡，活跃角色卡正常保留',
        recall && recall.status === 'ok' && Array.isArray(recall.hits) && recall.hits.length === 1
        && recall.hits[0].uri === uriOf(`characters/${activeId2}.md`)
        && recall.omitted.some((d) => d.code === 'archived_character'),
        JSON.stringify({ status: recall && recall.status, hits: (recall && recall.hits || []).map((h) => h.uri), omitted: recall && recall.omitted }));

      // R4-09：semanticSearchMerge（/api/search 与 novel_lookup 共用）同样不得返回已归档角色卡；
      // 作品内检索与全局检索（workId=null）两条路径都覆盖。
      const searchWork = await sync.semanticSearchMerge('旧角色', workId);
      ok('R4-09 semanticSearchMerge（作品内）过滤已归档角色卡，活跃角色卡保留',
        searchWork && Array.isArray(searchWork.hits) && searchWork.hits.length === 1
        && searchWork.hits[0].uri === uriOf(`characters/${activeId2}.md`),
        JSON.stringify((searchWork && searchWork.hits || []).map((h) => h.uri)));
      const searchGlobal = await sync.semanticSearchMerge('旧角色', null);
      ok('R4-09 semanticSearchMerge（全局）按 URI 归属作品过滤已归档角色卡，活跃角色卡保留',
        searchGlobal && Array.isArray(searchGlobal.hits) && searchGlobal.hits.length === 1
        && searchGlobal.hits[0].uri === uriOf(`characters/${activeId2}.md`),
        JSON.stringify((searchGlobal && searchGlobal.hits || []).map((h) => h.uri)));
    } finally {
      ovClient.find = savedFind;
      ovClient.readContent = savedRead;
    }
  }

  console.log('\n【9. flush 必须等待"已启动、尚未结束"的合并同步（R2-03）】');
  {
    // 复现退出路径的真实形状：定时器已经触发、工作已移出 dirtyWorkIds，只剩一条在跑的
    // promise。旧实现 flush 只看 dirty/debounce，会立刻返回并让进程带着半轮同步退出。
    const liveChapter = Number(db.prepare('SELECT id FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC LIMIT 1').get(workId).id);
    db.prepare('UPDATE chapters SET content = ? WHERE id = ?').run('<p>第一章正文（flush 等待测试）。</p>', liveChapter);
    const liveUri = uriOf(`chapters/${liveChapter}.md`);
    let releaseFlush;
    const flushGate = new Promise((resolve) => { releaseFlush = resolve; });
    writeGate = { uri: liveUri, promise: flushGate, released: false, hit: false };
    sync.notifyChange('chapters', { workId, id: liveChapter });
    const flush1 = sync.flushDebouncedSync(); // 启动这一轮合并同步
    for (let i = 0; i < 200 && !writeGate.hit; i += 1) await sleep(10);
    ok('已启动合并同步并阻塞在写入（阴性对照）', writeGate.hit === true);

    let flush2Done = false;
    const flush2 = sync.flushDebouncedSync().then(() => { flush2Done = true; });
    await sleep(50);
    ok('没有新的 dirty 变更时，flush 仍等待已启动的那一轮（旧实现会立刻返回）', flush2Done === false);
    writeGate.released = true;
    releaseFlush();
    writeGate = null;
    await flush1;
    await flush2;
    ok('释放后在途同步结束，flush 也随之结束', flush2Done === true);
  }

  console.log('\n【10. 「关闭服务」路由走同一段退出冲刷（R2-03 端到端）】');
  {
    const { spawn } = await import('node:child_process');
    const { createServer } = await import('node:http');
    const net = (await import('node:net')).default;
    const freePort = () => new Promise((res) => {
      const probe = net.createServer();
      probe.once('error', () => res(5600 + (process.pid % 300)));
      probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => res(port)); });
    });
    const ovPort = await freePort();
    const srvPort = await freePort();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-ov-shutdown-'));
    const writes = [];
    const stub = createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${ovPort}`);
      const send = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/api/v1/content/write') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => { try { writes.push(JSON.parse(raw || '{}')); } catch { /* 忽略坏包 */ } send({ status: 'ok', result: { ok: true } }); });
        return;
      }
      if (url.pathname === '/api/v1/fs' && req.method === 'DELETE') return send({ status: 'ok', result: { ok: true } });
      if (url.pathname === '/health') return send({ status: 'ok', result: { ok: true } });
      return send({ status: 'ok', result: {} });
    });
    await new Promise((resolve) => stub.listen(ovPort, '127.0.0.1', resolve));
    const child = spawn(process.execPath, ['server.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        PORT: String(srvPort),
        NOVELSTUDIO_DATA_DIR: dataDir,
        NOVELSTUDIO_OV_DISABLED: '0',
        NOVELSTUDIO_OV_AUTOINDEX: '0',
        OPENVIKING_URL: `http://127.0.0.1:${ovPort}`,
        OPENVIKING_CREDENTIAL_SOURCE: 'env',
        OPENVIKING_API_KEY: '',
        OPENVIKING_BEARER_TOKEN: '',
        NOVELSTUDIO_OPENVIKING_PEER_ID: 'ov-sync-shutdown',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childLog = '';
    child.stdout.on('data', (c) => { childLog += c; });
    child.stderr.on('data', (c) => { childLog += c; });
    const base = `http://127.0.0.1:${srvPort}`;
    const jfetchSrv = async (p, method = 'GET', body) => {
      const r = await fetch(base + p, {
        method, headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const text = await r.text();
      let data = {}; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      return { status: r.status, data };
    };
    let ready = false;
    for (let i = 0; i < 200 && !ready; i += 1) {
      try { if ((await jfetchSrv('/api/novel/ping')).status === 200) ready = true; } catch { /* 未就绪 */ }
      if (!ready) await sleep(150);
    }
    try {
      ok('隔离实例就绪（用本地 OV stub，不碰真实记忆库）', ready, childLog.slice(-400));
      if (ready) {
        const work = await jfetchSrv('/api/works', 'POST', { title: '退出冲刷之书' });
        const workId = Number(work.data.id);
        ok('建作品 201', work.status === 201 && workId > 0, JSON.stringify(work.data).slice(0, 160));
        // 等首轮全量同步落一份 meta（证明 stub 链路真的通；阴性对照）。
        for (let i = 0; i < 100 && !writes.some((w) => String(w.uri || '').endsWith('/meta.md')); i += 1) await sleep(50);
        ok('首轮全量同步已到达 OV stub（链路阴性对照）', writes.some((w) => String(w.uri || '').endsWith('/meta.md')));
        const ch = await jfetchSrv('/api/chapters', 'POST', { work_id: workId, title: '第1章', content: '<p>退出冲刷正文·哨兵</p>', position: 0 });
        const chapterId = Number(ch.data.id);
        ok('建章 201', ch.status === 201 && chapterId > 0, JSON.stringify(ch.data).slice(0, 160));
        await sleep(300); // 让防抖窗口（15s）确实只由退出冲刷来兑现
        const before = writes.filter((w) => String(w.uri || '').endsWith(`/chapters/${chapterId}.md`)).length;
        ok('关闭前该章尚未同步（阴性对照：15s 防抖确实还没触发）', before === 0, `已写 ${before} 次`);
        const shut = await jfetchSrv('/api/shutdown', 'POST', {});
        ok('关闭服务 200', shut.status === 200, JSON.stringify(shut.data).slice(0, 160));
        const exitCode = await new Promise((resolve) => {
          if (child.exitCode !== null) return resolve(child.exitCode);
          const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } resolve('timeout'); }, 25000);
          child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
        });
        ok('进程在 25s 内退出（不会因冲刷挂死）', exitCode === 0 || exitCode === null, `exit=${exitCode}`);
        const chapterWrites = writes.filter((w) => String(w.uri || '').endsWith(`/chapters/${chapterId}.md`));
        ok('「关闭服务」冲刷把防抖窗口里的章节写到了记忆库（R2-03：旧实现退出即丢）',
          chapterWrites.some((w) => String(w.content || '').includes('退出冲刷正文·哨兵')),
          `该章写入 ${chapterWrites.length} 次；stderr 尾部：${childLog.slice(-200)}`);
      }
    } finally {
      try { child.kill(); } catch { /* 已退出 */ }
      try { stub.close(); } catch { /* 已关闭 */ }
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
    }
  }
  console.log('\n【11. 进程信号（SIGTERM / SIGINT）的退出冲刷接线（R2-03 / P2-18）】');
  {
    // P2-18（2026-12-09）：R2-03 的承诺是"进程信号与「关闭服务」走同一段退出冲刷"，此前只有
    // §9（flushDebouncedSync 本体）与 §10（/api/shutdown 路由）两条证据，信号**接线**本身没有任何断言。
    // 为什么不直接给子进程发信号：Node 在 Windows 上 `process.kill(pid,'SIGTERM')` 是
    // TerminateProcess 语义，**不会**执行 SIGTERM 处理器——在本机做这种实验只会得到假红/假绿。
    // 因此这里钉住两件可机读的事实：① 两个信号都接到同一个 shutdown；② 冲刷在 flushLogs 与
    // process.exit 之前。真正的信号端到端留给 POSIX 环境（本次如实记为 SKIP）。
    const loggerSrc = fs.readFileSync(path.join(REPO, 'logger.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(REPO, 'server.js'), 'utf8');
    const sigint = /process\.on\('SIGINT',\s*\(\)\s*=>\s*shutdown\('SIGINT'\)\)/.test(loggerSrc);
    const sigterm = /process\.on\('SIGTERM',\s*\(\)\s*=>\s*shutdown\('SIGTERM'\)\)/.test(loggerSrc);
    ok('SIGINT 与 SIGTERM 都注册到同一个 shutdown 函数（不是各写一段退出逻辑）', sigint && sigterm,
      JSON.stringify({ sigint, sigterm }));
    const shutdownBody = loggerSrc.slice(loggerSrc.indexOf('const shutdown = (signal)'), loggerSrc.indexOf("process.on('SIGINT'"));
    const iExitHandler = shutdownBody.indexOf('exitHandler');
    const iFlushLogs = shutdownBody.indexOf('flushLogs()');
    // 取**最后**一个 process.exit：shutdown 开头有"第二次信号强制退出"那条早退，不算有序退出的终点。
    const iExit = shutdownBody.lastIndexOf('process.exit(0)');
    ok('shutdown 的顺序是「先冲刷防抖同步（exitHandler）→ 再 flushLogs → 最后 exit」',
      iExitHandler >= 0 && iFlushLogs > iExitHandler && iExit > iFlushLogs,
      JSON.stringify({ iExitHandler, iFlushLogs, iExit }));
    ok('server.js 把 flushBeforeExit 注入成 onExit（信号路径冲刷的就是它）',
      /initLogger\(db,\s*\{\s*onExit:\s*flushBeforeExit\s*\}\)/.test(serverSrc));
    ok('「关闭服务」路由调用的是同一个 flushBeforeExit（两条退出路径同源）',
      (serverSrc.match(/flushBeforeExit\(\)/g) || []).length >= 2);
    if (process.platform === 'win32') {
      skip('SIGTERM/SIGINT 实时端到端（子进程收到真实信号后冲刷）',
        'Windows 上 process.kill() 的信号是 TerminateProcess 语义，不执行 SIGTERM 处理器；需在 POSIX 环境跑');
    } else {
      // POSIX：真的发信号，确认最后一版防抖同步被冲刷到 OV。
      const { spawn } = await import('node:child_process');
      // …留待 POSIX CI 实现；此处如实记为 SKIP，不假装已覆盖。
      skip('SIGTERM/SIGINT 实时端到端（子进程收到真实信号后冲刷）', 'POSIX 实时信号用例尚未实现，记为未覆盖');
    }
  }
} catch (e) {
  fails.push({ name: '测试执行异常', detail: String(e && e.stack || e) });
  console.log(`  ✗ 测试执行异常：${e && e.stack || e}`);
} finally {
  try { db.close(); } catch (_) { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
}

console.log('\n══════════════════════════════');
console.log(`OpenViking 合并同步离线测试：通过 ${pass} / 失败 ${fails.length} / 跳过 ${skips.length}`);
for (const f of fails) console.log(`  · ${f.name}${f.detail ? `  — ${f.detail}` : ''}`);
for (const s of skips) console.log(`  ⊘ ${s.name} — ${s.why}`);
process.exitCode = fails.length ? 1 : 0;
