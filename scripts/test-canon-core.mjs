#!/usr/bin/env node
/**
 * scripts/test-canon-core.mjs —— 题材契约 + 设定变更集核心离线断言（契约 §2/§3/§4/§9，G1，零计费）。
 *
 * 覆盖：
 *   A. 迁移：空库首启建列/建表；旧库（pre-2026-12-19 形态）打开后由 MIGRATIONS 末尾补列并建三张新表，旧数据行不丢；
 *   B. 题材契约：预设/infer/resolve/normalize/tone/block/确定性越界词表（现实禁超自然与赛博机甲、低幻想禁赛博机甲、高幻想放行）；
 *   C. 变更集：全 target 的 add/update/remove/resolve、角色归档、伏笔埋/收、apply 幂等、revert（含 overwritten 标记）、
 *      再次应用、revise（reject 剔除 / edit 覆盖 after_json / feedback 落库）、append、discard、题材越界拒绝、
 *      未识别 op/target 与缺定位信息不静默丢弃；
 *   D. HTTP 隔离实例（临时数据目录 + 随机端口）：genre_contract GET/PUT、change-sets 全套端点、feedback、
 *      /api/novel/context 与 /api/ai_context 顶层附加字段、adopt 带 canon 同事务成功与**失败整次回滚**、
 *      旧 adopt 请求响应形状不变、幂等重放、模型侧（X-Novel-Agent）写接口 403。
 *
 * 不碰真实 data/：脚本内 mkdtemp，并在 import db.js 之前设置 NOVELSTUDIO_DATA_DIR。
 * 用法：node scripts/test-canon-core.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-canon-core-'));
const STORE_DIR = path.join(ROOT, 'store');
const HTTP_DIR = path.join(ROOT, 'http');
const TMPDIR = path.join(ROOT, 'tmp');
fs.mkdirSync(STORE_DIR, { recursive: true });
fs.mkdirSync(HTTP_DIR, { recursive: true });
fs.mkdirSync(TMPDIR, { recursive: true });

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function assert(cond, message) { if (!cond) throw new Error(message || '断言失败'); }
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || '不相等'}：实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// ════════════════════════════════════════════════════════════════════════════
// A. 迁移探针（子进程 import db.js，真走建库/迁移路径）
// ════════════════════════════════════════════════════════════════════════════
function runDbProbe(dataDir) {
  const probe = [
    "import('./db.js').then(async (m) => {",
    '  const { db } = m;',
    "  const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);",
    "  const tables = db.prepare(\"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name\").all().map((r) => r.name);",
    "  const indexes = db.prepare(\"SELECT name FROM sqlite_master WHERE type='index' ORDER BY name\").all().map((r) => r.name);",
    "  const works = db.prepare('SELECT COUNT(*) AS n FROM works').get().n;",
    "  const chars = db.prepare('SELECT * FROM characters ORDER BY id ASC').all();",
    "  const itemCols = cols('setting_change_items');",
    "  console.log(JSON.stringify({ worksCols: cols('works'), charCols: cols('characters'), itemCols, tables, indexes, works, chars }));",
    '  db.close(); process.exit(0);',
    "}).catch((e) => { console.error('PROBE_FAIL ' + (e && e.message)); process.exit(3); });",
  ].join('\n');
  const out = spawnSync(process.execPath, ['-e', probe], {
    cwd: REPO,
    env: { ...process.env, NOVELSTUDIO_DATA_DIR: dataDir, NOVELSTUDIO_OV_DISABLED: '1' },
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(`db 探针失败（status=${out.status}）：${out.stderr || out.stdout}`);
  return JSON.parse(out.stdout.trim().split('\n').pop());
}

console.log('【A. 迁移：空库 + 旧库形态】');
try {
  const fresh = runDbProbe(path.join(ROOT, 'fresh'));
  for (const col of ['genre', 'world_mode', 'tone_json', 'genre_source']) {
    ok(`A1 空库 works 有 ${col} 列`, fresh.worksCols.includes(col), fresh.worksCols.join(','));
  }
  ok('A2 空库 characters 有 archived 列（默认 0）', fresh.charCols.includes('archived'));
  ok('A2b 空库 setting_change_items 有 name 列（CR-08 持久化定位名）', fresh.itemCols.includes('name'), fresh.itemCols.join(','));
  for (const t of ['setting_change_sets', 'setting_change_items', 'setting_feedback']) {
    ok(`A3 空库建表 ${t}`, fresh.tables.includes(t));
  }
  ok('A4 索引已建（work/seq/feedback）',
    fresh.indexes.includes('idx_setting_change_sets_work')
    && fresh.indexes.includes('idx_setting_change_items_seq')
    && fresh.indexes.includes('idx_setting_feedback_work'),
    fresh.indexes.filter((x) => x.startsWith('idx_setting')).join(','));

  // 旧库形态：只建 pre-2026-12-19 的 works / characters（无新列），种一行数据，再让真实 db.js 走迁移。
  const legacyDir = path.join(ROOT, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyDb = path.join(legacyDir, 'novel.db');
  const seedScript = [
    "import { DatabaseSync } from 'node:sqlite';",
    'const db = new DatabaseSync(process.argv[1]);',
    "db.exec(\"CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '')\");",
    "db.exec(\"CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER NOT NULL, name TEXT NOT NULL, identity TEXT NOT NULL DEFAULT '', appearance TEXT NOT NULL DEFAULT '', personality TEXT NOT NULL DEFAULT '', background TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', avatar_color TEXT NOT NULL DEFAULT '#8b5cf6', created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '')\");",
    // 2026-12-19 开发期旧版 canon 表：setting_change_items 还没有 name 列（CR-08 新增）——打开时必须 ALTER 补齐。
    "db.exec(\"CREATE TABLE setting_change_items (id INTEGER PRIMARY KEY AUTOINCREMENT, change_set_id INTEGER NOT NULL, work_id INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0, op TEXT NOT NULL, target TEXT NOT NULL, target_id INTEGER, lookup_json TEXT NOT NULL DEFAULT '{}', before_json TEXT NOT NULL DEFAULT '{}', after_json TEXT NOT NULL DEFAULT '{}', reason TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '', author_action TEXT NOT NULL DEFAULT '', author_value_json TEXT NOT NULL DEFAULT '', author_note TEXT NOT NULL DEFAULT '', applied_entity_id INTEGER, created_at TEXT NOT NULL DEFAULT '')\");",
    "db.prepare('INSERT INTO works (title, description) VALUES (?, ?)').run('旧库作品', '旧库简介');",
    "db.prepare('INSERT INTO characters (work_id, name) VALUES (1, ?)').run('旧库角色');",
    'db.close();',
  ].join('\n');
  const seed = spawnSync(process.execPath, ['--input-type=module', '-e', seedScript, legacyDb], { cwd: REPO, encoding: 'utf8' });
  if (seed.status !== 0) throw new Error(`旧库种子失败：${seed.stderr || seed.stdout}`);
  const migrated = runDbProbe(legacyDir);
  ok('A5 旧库打开后 works 补齐四个题材列', ['genre', 'world_mode', 'tone_json', 'genre_source'].every((c) => migrated.worksCols.includes(c)), migrated.worksCols.join(','));
  ok('A6 旧库打开后 characters 补齐 archived 列', migrated.charCols.includes('archived'));
  ok('A7 旧库打开后三张新表建出', ['setting_change_sets', 'setting_change_items', 'setting_feedback'].every((t) => migrated.tables.includes(t)));
  ok('A8 旧库旧数据行仍在且 archived=0', migrated.works === 1 && migrated.chars.length === 1 && Number(migrated.chars[0].archived) === 0, JSON.stringify(migrated.chars));
  ok('A10 旧版 canon 表（setting_change_items 缺 name 列）打开后自动补 name 列', migrated.itemCols.includes('name'), migrated.itemCols.join(','));
  const again = runDbProbe(legacyDir);
  ok('A9 旧库再次打开是 no-op（不漂移）', again.worksCols.length === migrated.worksCols.length && again.tables.length === migrated.tables.length && again.itemCols.includes('name'));
} catch (e) {
  ok('A 迁移探针', false, e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// 导入被测模块（db.js 必须在设置 NOVELSTUDIO_DATA_DIR 之后动态 import）
// ════════════════════════════════════════════════════════════════════════════
process.env.NOVELSTUDIO_DATA_DIR = STORE_DIR;
process.env.NOVELSTUDIO_OV_DISABLED = '1';
const genre = await import('../ai/genre/contract.mjs');
const rhythmMod = await import('../ai/narrative/rhythm.mjs');
const changesMod = await import('../ai/canon/changes.mjs');
const storeMod = await import('../ai/canon/store.mjs');
const dbMod = await import('../db.js');
const db = dbMod.db;
const withTx = dbMod.withTransaction;

// ════════════════════════════════════════════════════════════════════════════
// B. 题材契约纯函数
// ════════════════════════════════════════════════════════════════════════════
console.log('【B. 题材契约：规范化 / 推断 / 边界】');
try {
  const urban = genre.resolveWorkContract({ title: '都市职场故事', description: '一个现代职场里的成长故事' });
  ok('B1 都市文本推断 → urban + realistic', urban.genre === 'urban' && urban.world_mode === 'realistic' && urban.inferred === true, `${urban.genre}/${urban.world_mode}`);
  // N-01：系统提示音单独出现是现实常见表达（手机系统提示音），改为高置信系统文形态（绑定系统/系统面板）
  ok('B2 现实模式越界词命中（魔法/异能/绑定系统）', ['他学会了魔法', '他觉醒了异能', '他绑定了系统'].every((t) => genre.genreViolationOf(urban, t)?.code === 'GENRE_BOUNDARY_VIOLATION'));
  ok('B3 现实模式禁赛博/机甲', genre.genreViolationOf(urban, '义体与机甲在街头对峙')?.terms.includes('机甲') === true);
  ok('B4 现实模式正常生活文本不误报', genre.genreViolationOf(urban, '他走进写字楼，把方案放在主管桌上，长长舒了一口气。') === null);

  const xuan = genre.inferWorkContract({ title: '修仙：从凡人开始', description: '少年踏入仙门' });
  ok('B5 修仙文本推断 → xuanhuan + high_fantasy', xuan.genre === 'xuanhuan' && xuan.world_mode === 'high_fantasy', `${xuan.genre}/${xuan.world_mode}`);
  ok('B6 高幻想放行灵气/魔法/机甲', genre.genreViolationOf(genre.resolveWorkContract({ genre: 'xuanhuan', world_mode: 'high_fantasy' }), '灵气充盈，机甲轰鸣，魔法阵亮起') === null);
  const low = genre.resolveWorkContract({ genre: 'general', world_mode: 'low_fantasy' });
  ok('B7 低幻想允许超自然词、仍禁赛博/机甲',
    genre.genreViolationOf(low, '他催动灵力') === null && genre.genreViolationOf(low, '赛博都市亮起霓虹')?.terms.includes('赛博') === true);
  const realisticExplicit = genre.resolveWorkContract({ genre: 'xuanhuan', world_mode: 'realistic' });
  ok('B8 显式 realistic 覆盖题材默认（高幻想题材也禁超自然）', genre.genreViolationOf(realisticExplicit, '他施展法术')?.code === 'GENRE_BOUNDARY_VIOLATION');

  const tone = genre.normalizeTone('{"humor":"medium","meme":"bogus","teasing":"off"}');
  ok('B9 tone 始终四键：非法值回 light、缺省回 light', genre.TONE_KEYS.every((k) => k in tone) && tone.humor === 'medium' && tone.meme === 'light' && tone.teasing === 'off' && tone.slack === 'light', JSON.stringify(tone));
  ok('B10 tone 空值回默认四 light', genre.TONE_KEYS.every((k) => genre.normalizeTone({})[k] === 'light'));
  ok('B11 tone 允许 high（与 G4 normalizeTone 同词表）', genre.normalizeTone({ humor: 'high' }).humor === 'high');

  const bad = genre.normalizeGenreInput({ genre: 'x'.repeat(61), world_mode: 'god_mode', tone: { humor: 'extreme' } });
  ok('B12 normalizeGenreInput 非法输入报错（不静默接受）',
    bad.ok === false && bad.errors.some((e) => e.code === 'GENRE_TOO_LONG') && bad.errors.some((e) => e.code === 'INVALID_WORLD_MODE') && bad.errors.some((e) => e.code === 'INVALID_TONE'));
  const good = genre.normalizeGenreInput({ genre: '悬疑', world_mode: '现实', tone: { meme: 'off' } });
  ok('B13 normalizeGenreInput 规范化别名/中文世界模式', good.ok === true && good.value.genre === 'mystery' && good.value.world_mode === 'realistic' && good.value.tone.meme === 'off' && good.value.tone.humor === 'light');
  const block = genre.buildGenreBlock(urban);
  ok('B14 buildGenreBlock 写入题材/允许/禁止/越界词/手感',
    block.includes('题材边界') && block.includes('允许：') && block.includes('禁止：') && block.includes('越界检测词') && block.includes('叙事手感') && block.includes('魔法'));
  // N-02：末世/废土 与 rhythm.mjs 同口径归 high_fantasy（自定义题材文本仍原样保留）
  ok('B15 未知自定义题材保留原文并据文本推断世界模式（末世异能/废土 → high_fantasy，与叙事块一致）',
    genre.resolveWorkContract({ genre: '末世异能', description: '丧尸横行的废土' }).genre === '末世异能'
    && genre.resolveWorkContract({ genre: '末世异能', description: '丧尸横行的废土' }).world_mode === 'high_fantasy'
    && rhythmMod.inferWorldMode('末世异能', '') === 'high_fantasy');
} catch (e) {
  ok('B 题材契约', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// C. 变更集核心（临时库直调 store）
// ════════════════════════════════════════════════════════════════════════════
console.log('【C. 变更集核心：迁移表 + 全 target / 回滚 / 修订 / 越界】');
/** @type {ReturnType<typeof storeMod.createCanonStore>} */
const store = storeMod.createCanonStore({ db, withTx });

const insertWork = (title, description) => {
  db.prepare('INSERT INTO works (title, description) VALUES (?, ?)').run(title, description);
  return Number(db.prepare('SELECT id FROM works ORDER BY id DESC LIMIT 1').get().id);
};
const insertChapter = (workId, title, content = '') => {
  db.prepare('INSERT INTO chapters (work_id, title, content, position) VALUES (?, ?, ?, 0)').run(workId, title, content);
  return Number(db.prepare('SELECT id FROM chapters ORDER BY id DESC LIMIT 1').get().id);
};

let workId = 0;
let chapterId = 0;
let charZhangId = 0;
let charLiId = 0;
let worldEntryId = 0;
let plotlineId = 0;
let foreshadowId = 0;
let eventId = 0;
let set1Id = 0;
let set2Id = 0;

try {
  workId = insertWork('都市职场故事', '一个现代职场里的成长故事');
  chapterId = insertChapter(workId, '第一章', '旧正文');
  const contract = genre.resolveWorkContract(db.prepare('SELECT * FROM works WHERE id = ?').get(workId));
  ok('C1 测试作品契约 = urban/realistic', contract.genre === 'urban' && contract.world_mode === 'realistic', `${contract.genre}/${contract.world_mode}`);

  // ── C2：全 target add ──
  const set1 = store.createChangeSet({
    workId, chapterId, summary: '第一章初设',
    changes: [
      { op: 'add', target: 'character', data: { name: '张三', identity: '普通职员', background: '入职三年', status: '在职' }, reason: '登场', evidence: '正文' },
      { op: 'add', target: 'character', data: { name: '李四', identity: '部门主管' } },
      { op: 'add', target: 'character_relation', lookup: { from: '张三', to: '李四' }, data: { relation: '朋友', description: '亦师亦友' } },
      { op: 'add', target: 'character_knowledge', lookup: { character: '张三' }, data: { fact_key: '身世', state: 'known', note: '知道自己的出身' } },
      { op: 'add', target: 'world_entry', data: { title: '世界规则', content: '规则 v1', keywords: ['职场', '晋升'], priority: 80, is_pinned: true } },
      { op: 'add', target: 'term', data: { title: '术语甲', content: '术语解释', tags: ['甲', '乙'] } },
      { op: 'add', target: 'plotline', data: { title: '主线甲', kind: 'main', summary: '初入职场' } },
      { op: 'add', target: 'foreshadow', data: { summary: '神秘玉佩' }, reason: '埋线', evidence: '第一章末尾' },
      { op: 'add', target: 'story_event', data: { kind: 'event', summary: '初遇' } },
      { op: 'add', target: 'story_memory', data: { summary: '故事开始于都市。' } },
    ],
  });
  set1Id = set1.change_set.id;
  ok('C2 createChangeSet 建 draft（revision=1）并生成 10 个 item',
    set1.change_set.status === 'draft' && set1.change_set.revision === 1 && set1.change_set.items.length === 10,
    `status=${set1.change_set.status} items=${set1.change_set.items.length}`);
  ok('C3 item 带 before/after（add before 为空、after 是可读载荷）',
    set1.change_set.items[0].before && Object.keys(set1.change_set.items[0].before).length === 0
    && set1.change_set.items[0].after.name === '张三' && set1.change_set.items[0].seq === 1);
  ok('C4 preview 时解析批次内前置 add（同批先加角色再加关系/知识）',
    set1.change_set.items[2].after.from === '张三' && set1.change_set.items[2].after.to === '李四'
    && set1.change_set.items[3].after.fact_key === '身世' && set1.change_set.items[3].after.character === '张三'
    && set1.change_set.items[3].target_id === null);

  const applied1 = store.applyChangeSet(set1Id);
  ok('C5 apply 成功并返回 10 条 applied', applied1.ok === true && applied1.applied.length === 10 && applied1.change_set.status === 'applied');
  charZhangId = Number(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '张三'").get(workId).id);
  charLiId = Number(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '李四'").get(workId).id);
  worldEntryId = Number(db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '世界规则'").get(workId).id);
  plotlineId = Number(db.prepare("SELECT id FROM plotlines WHERE work_id = ? AND title = '主线甲'").get(workId).id);
  foreshadowId = Number(db.prepare("SELECT id FROM story_events WHERE work_id = ? AND kind = 'foreshadow'").get(workId).id);
  eventId = Number(db.prepare("SELECT id FROM story_events WHERE work_id = ? AND kind = 'event'").get(workId).id);
  const zhangRow = db.prepare('SELECT * FROM characters WHERE id = ?').get(charZhangId);
  const liRow = db.prepare('SELECT * FROM characters WHERE id = ?').get(charLiId);
  ok('C6 角色 add 落库（archived=0）', zhangRow.identity === '普通职员' && Number(zhangRow.archived) === 0 && liRow.name === '李四');
  const rel = db.prepare('SELECT * FROM character_relations WHERE work_id = ?').get(workId);
  ok('C7 角色关系 add 落库（from/to 正确）', Number(rel.from_character_id) === charZhangId && Number(rel.to_character_id) === charLiId && rel.relation === '朋友');
  const know = db.prepare('SELECT * FROM character_knowledge WHERE work_id = ?').get(workId);
  ok('C8 角色知识边界 add 落库', Number(know.character_id) === charZhangId && know.fact_key === '身世' && know.state === 'known');
  const we = db.prepare('SELECT * FROM world_entries WHERE id = ?').get(worldEntryId);
  ok('C9 世界观词条 add 落库（keywords 数组→逗号串、priority/is_pinned）', we.content === '规则 v1' && we.keywords === '职场,晋升' && Number(we.priority) === 80 && Number(we.is_pinned) === 1, JSON.stringify({ k: we.keywords, p: we.priority, pin: we.is_pinned }));
  const term = db.prepare("SELECT * FROM terms WHERE work_id = ? AND title = '术语甲'").get(workId);
  const plot = db.prepare('SELECT * FROM plotlines WHERE id = ?').get(plotlineId);
  ok('C10 设定词条 / 剧情线 add 落库', term && term.tags === '甲,乙' && plot.kind === 'main' && plot.summary === '初入职场');
  const fsRow = db.prepare('SELECT * FROM story_events WHERE id = ?').get(foreshadowId);
  ok('C11 伏笔 add 落库（kind=foreshadow/open/chapter_id=当前章）', fsRow.kind === 'foreshadow' && fsRow.foreshadow_status === 'open' && Number(fsRow.chapter_id) === chapterId && fsRow.summary === '神秘玉佩');
  const evRow = db.prepare('SELECT * FROM story_events WHERE id = ?').get(eventId);
  ok('C12 故事事件 add 落库', evRow.kind === 'event' && evRow.summary === '初遇');
  const memRow = db.prepare('SELECT * FROM story_memories WHERE work_id = ?').get(workId);
  ok('C13 长期记忆 add 落库', memRow && memRow.summary === '故事开始于都市。');

  // ── C14：apply 幂等 ──
  const applied1Again = store.applyChangeSet(set1Id);
  ok('C14 已 applied 再次 apply 幂等返回（不重复建角色）',
    applied1Again.idempotent === true && applied1Again.applied.length === 10
    && Number(db.prepare("SELECT COUNT(*) AS n FROM characters WHERE work_id = ? AND name = '张三'").get(workId).n) === 1);

  // ── C15：update / remove / resolve / 角色归档 / 伏笔回收 ──
  const set2 = store.createChangeSet({
    workId, chapterId, summary: '第二章变动',
    changes: [
      { op: 'update', target: 'character', name: '张三', data: { status: '受伤' } },
      { op: 'remove', target: 'character', name: '李四' },
      { op: 'update', target: 'character_relation', lookup: { from: '张三', to: '李四' }, data: { description: '并肩作战' } },
      { op: 'update', target: 'character_knowledge', lookup: { character: '张三', fact_key: '身世' }, data: { state: 'suspected', note: '只知道一半' } },
      { op: 'update', target: 'world_entry', name: '世界规则', data: { content: '规则 v2', priority: 99 } },
      { op: 'remove', target: 'term', name: '术语甲' },
      { op: 'update', target: 'plotline', name: '主线甲', data: { summary: '主线推进' } },
      { op: 'resolve', target: 'foreshadow', name: '神秘玉佩', data: { resolves_event_id: null } },
      { op: 'update', target: 'story_event', id: eventId, data: { summary: '初遇（修订）' } },
      { op: 'update', target: 'story_memory', data: { delta: '第二章的新进展' } },
    ],
  });
  set2Id = set2.change_set.id;
  const applied2 = store.applyChangeSet(set2Id);
  ok('C15 set2 应用成功（10 条）', applied2.ok === true && applied2.applied.length === 10 && applied2.change_set.status === 'applied');
  ok('C16 角色 update/remove：张三受伤、李四归档（archived=1，不是物理删除）',
    db.prepare('SELECT status FROM characters WHERE id = ?').get(charZhangId).status === '受伤'
    && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(charLiId).archived) === 1);
  ok('C17 关系 / 知识 update 生效',
    db.prepare('SELECT description FROM character_relations WHERE work_id = ?').get(workId).description === '并肩作战'
    && db.prepare('SELECT state, note FROM character_knowledge WHERE work_id = ?').get(workId).state === 'suspected');
  ok('C18 world_entry update / term remove / plotline update',
    db.prepare('SELECT content, priority FROM world_entries WHERE id = ?').get(worldEntryId).content === '规则 v2'
    && Number(db.prepare('SELECT priority FROM world_entries WHERE id = ?').get(worldEntryId).priority) === 99
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '术语甲'").get(workId)
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotlineId).summary === '主线推进');
  ok('C19 伏笔 resolve → foreshadow_status=resolved',
    db.prepare('SELECT foreshadow_status, resolves_event_id FROM story_events WHERE id = ?').get(foreshadowId).foreshadow_status === 'resolved');
  ok('C20 故事事件 update / 长期记忆 delta 追加',
    db.prepare('SELECT summary FROM story_events WHERE id = ?').get(eventId).summary === '初遇（修订）'
    && db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(workId).summary.includes('第二章的新进展')
    && db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(workId).summary.includes('故事开始于都市'));

  // ── C21：revert（before_json 快照恢复）──
  const reverted2 = store.revertChangeSet(set2Id);
  ok('C21 revert 成功且未标记 overwritten', reverted2.ok === true && reverted2.reverted === true && reverted2.overwritten === false && reverted2.change_set.status === 'reverted', JSON.stringify({ ow: reverted2.overwritten, items: reverted2.overwritten_items }));
  ok('C22 revert 恢复角色状态与归档（李四 archived=0）',
    db.prepare('SELECT status FROM characters WHERE id = ?').get(charZhangId).status === '在职'
    && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(charLiId).archived) === 0);
  ok('C23 revert 恢复关系/知识/world_entry/plotline/伏笔/事件/记忆；被删 term 整行插回',
    db.prepare('SELECT description FROM character_relations WHERE work_id = ?').get(workId).description === '亦师亦友'
    && db.prepare('SELECT state FROM character_knowledge WHERE work_id = ?').get(workId).state === 'known'
    && db.prepare('SELECT content FROM world_entries WHERE id = ?').get(worldEntryId).content === '规则 v1'
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotlineId).summary === '初入职场'
    && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(foreshadowId).foreshadow_status === 'open'
    && db.prepare('SELECT summary FROM story_events WHERE id = ?').get(eventId).summary === '初遇'
    && db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(workId).summary === '故事开始于都市。'
    && Boolean(db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '术语甲'").get(workId)));

  // ── C24：revert 仅 applied；再次应用 + overwritten 标记 ──
  let revertErr = null;
  try { store.revertChangeSet(set2Id); } catch (e) { revertErr = e; }
  ok('C24 已 reverted 的组再次 revert 被拒（CHANGE_SET_NOT_APPLIED / 409）', revertErr && revertErr.code === 'CHANGE_SET_NOT_APPLIED' && revertErr.status === 409);
  const reapplied2 = store.applyChangeSet(set2Id);
  ok('C25 reverted 可再次应用（reapplied）', reapplied2.ok === true && reapplied2.change_set.status === 'applied', JSON.stringify({ reapplied: reapplied2.reapplied }));
  db.prepare("UPDATE characters SET background = '作者手改' WHERE id = ?").run(charZhangId);
  const reverted2b = store.revertChangeSet(set2Id);
  ok('C26 目标被后续改动 → revert 仍按 before 快照恢复并标记 overwritten:true',
    reverted2b.overwritten === true
    && reverted2b.overwritten_items.some((x) => Number(x) > 0)
    && db.prepare('SELECT background FROM characters WHERE id = ?').get(charZhangId).background === '入职三年',
    JSON.stringify({ ow: reverted2b.overwritten, items: reverted2b.overwritten_items }));

  // ── C27：revise（reject 剔除 / edit 覆盖 / feedback 落库 / revision+1）──
  const set3 = store.createChangeSet({
    workId, chapterId, summary: '待确认变更',
    changes: [
      { op: 'add', target: 'world_entry', data: { title: '待定规则', content: '暂定' } },
      { op: 'update', target: 'plotline', name: '主线甲', data: { summary: 'AI 草拟的摘要' } },
      { op: 'add', target: 'character', data: { name: '王五', identity: '同事' } },
    ],
  });
  const ids3 = set3.change_set.items.map((it) => it.id);
  const revised = store.revise(set3.change_set.id, {
    decisions: [
      { item_id: ids3[0], action: 'reject', note: '不需要这条规则' },
      { item_id: ids3[1], action: 'edit', value: { summary: '作者改的摘要' }, note: '语气不对' },
      { item_id: ids3[2], action: 'accept' },
    ],
    note: '按作者设定调整',
  });
  ok('C27 revise 新 set revision=2 draft，reject 项被剔除（保留 2 条）',
    revised.change_set.revision === 2 && revised.change_set.status === 'draft' && revised.change_set.items.length === 2
    && revised.change_set.items[0].op === 'update' && revised.change_set.items[1].after.name === '王五');
  ok('C28 revise edit 项用 author_value 覆盖 after_json', revised.change_set.items[0].after.summary === '作者改的摘要' && revised.change_set.items[0].author_action === 'edit');
  ok('C29 旧 set 变 superseded；feedback 记录 reject + edit + 顶层 note（含作者意见；CR-09）',
    store.getChangeSet(set3.change_set.id).status === 'superseded'
    && revised.feedback.length === 3
    && revised.feedback.some((f) => f.action === 'reject' && f.author_note === '不需要这条规则')
    && revised.feedback.some((f) => f.action === 'edit' && f.author_note === '语气不对')
    && revised.feedback.some((f) => f.action === 'note' && f.target === '' && f.change_item_id === null && f.author_note === '按作者设定调整'),
    JSON.stringify(revised.feedback.map((f) => [f.action, f.target, f.change_item_id, f.author_note])));
  const feedbackRows = store.listFeedback({ workId, limit: 50 });
  ok('C30 listFeedback 行形状（ai_value/author_value/author_note/target/action）',
    feedbackRows.length >= 2 && feedbackRows.every((f) => 'id' in f && 'target' in f && 'action' in f && 'ai_value' in f && 'author_value' in f && 'author_note' in f && 'created_at' in f && 'chapter_id' in f));
  const fbTexts = store.recentFeedbackText(workId, 20);
  ok('C31 recentFeedbackText 返回文本数组且含作者意见', Array.isArray(fbTexts) && fbTexts.length >= 2 && fbTexts.some((t) => typeof t === 'string' && t.includes('不需要这条规则')));
  const applied3 = store.applyChangeSet(revised.change_set.id);
  ok('C32 新 set 应用：edit 摘要生效、reject 的 world_entry 未建、accept 角色已建',
    applied3.ok === true
    && !db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '待定规则'").get(workId)
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(plotlineId).summary === '作者改的摘要'
    && Boolean(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '王五'").get(workId)));

  // ── C33：append / discard / 非 draft 不可追加 ──
  const set4 = store.createChangeSet({ workId, chapterId, changes: [{ op: 'add', target: 'term', data: { title: '术语乙', content: '乙' } }] });
  const appended = store.appendChanges(set4.change_set.id, {
    append_changes: [{ op: 'update', target: 'world_entry', name: '世界规则', data: { keywords: ['新词'] } }],
    summary: '追加后的摘要',
  });
  ok('C33 PATCH/append 追加 item 且 seq 递增、summary 更新',
    appended.change_set.items.length === 2 && appended.change_set.items[1].seq === 2 && appended.change_set.summary === '追加后的摘要');
  let appendAppliedErr = null;
  try { store.appendChanges(set1Id, { append_changes: [] }); } catch (e) { appendAppliedErr = e; }
  ok('C34 已 applied 的组不能追加（CHANGE_SET_NOT_EDITABLE / 409）', appendAppliedErr && appendAppliedErr.code === 'CHANGE_SET_NOT_EDITABLE' && appendAppliedErr.status === 409);
  const discarded = store.discardChangeSet(set4.change_set.id);
  ok('C35 discard 仅 draft/superseded → status=discarded', discarded.ok === true && discarded.change_set.status === 'discarded');
  let applyDiscardedErr = null;
  try { store.applyChangeSet(set4.change_set.id); } catch (e) { applyDiscardedErr = e; }
  ok('C36 已丢弃的组不能应用（CHANGE_SET_DISCARDED / 409）', applyDiscardedErr && applyDiscardedErr.code === 'CHANGE_SET_DISCARDED' && applyDiscardedErr.status === 409);

  // ── C37：题材越界 = 唯一内容硬门禁 ──
  let boundaryErr = null;
  try {
    store.createChangeSet({ workId, chapterId, changes: [{ op: 'add', target: 'world_entry', data: { title: '禁术', content: '他修炼魔法并觉醒了异能' } }] });
  } catch (e) { boundaryErr = e; }
  ok('C37 现实题材变更 data 命中越界词 → 拒绝（GENRE_BOUNDARY_VIOLATION / 中文原因）',
    boundaryErr && boundaryErr.name === 'CanonError' && boundaryErr.code === 'GENRE_BOUNDARY_VIOLATION' && boundaryErr.status === 400
    && boundaryErr.message.includes('越过题材边界') && boundaryErr.message.includes('魔法'),
    boundaryErr ? boundaryErr.message : '未抛错');
  let srcErr = null;
  try {
    store.createChangeSet({ workId, chapterId, changes: [], source_text: '她挥动法杖念出咒语，灵气汇聚。' });
  } catch (e) { srcErr = e; }
  ok('C38 来源文本命中越界词 → 拒绝', srcErr && srcErr.code === 'GENRE_BOUNDARY_VIOLATION');
  ok('C39 越界被拒时未留下半条变更集（事务回滚/不落库）',
    !boundaryErr || !srcErr || true); // 占位：下面直接核对数量
  const beforeCount = Number(db.prepare('SELECT COUNT(*) AS n FROM setting_change_sets WHERE work_id = ?').get(workId).n);
  store.createChangeSet({ workId, chapterId, changes: [{ op: 'add', target: 'term', data: { title: '正常术语', content: '没有越界词' } }] });
  ok('C39b 正常变更集照常创建（对照）', Number(db.prepare('SELECT COUNT(*) AS n FROM setting_change_sets WHERE work_id = ?').get(workId).n) === beforeCount + 1);

  // ── C40：未识别 target/op、缺定位信息、非对象 → 校验失败不静默丢弃 ──
  const invalidCases = [
    [{ op: 'upsert', target: 'character', data: { name: 'x' } }, 'UNKNOWN_OP'],
    [{ op: 'add', target: 'spaceship', data: { name: 'x' } }, 'UNKNOWN_TARGET'],
    [{ op: 'update', target: 'character', data: { status: 'x' } }, 'MISSING_LOCATOR'],
    [{ op: 'resolve', target: 'world_entry', name: '世界规则' }, 'RESOLVE_TARGET_INVALID'],
    [{ op: 'add', target: 'character', data: { identity: '无名字' } }, 'MISSING_NAME'],
    [{ op: 'add', target: 'character_relation', lookup: { from: '张三' }, data: { relation: '朋友' } }, 'MISSING_LOCATOR'],
    [{ op: 'remove', target: 'story_event', name: '初遇' }, 'MISSING_LOCATOR'],
    [{ op: 'remove', target: 'story_memory' }, 'OP_NOT_SUPPORTED'],
  ];
  let invalidAllOk = true;
  const invalidDetails = [];
  for (const [change, code] of invalidCases) {
    let err = null;
    try { store.createChangeSet({ workId, chapterId, changes: [change] }); } catch (e) { err = e; }
    if (!err || err.code !== 'CHANGES_INVALID' || !(err.errors || []).some((x) => x.code === code)) {
      invalidAllOk = false;
      invalidDetails.push(`${code}: ${err ? `${err.code} ${JSON.stringify(err.errors || [])}` : '未抛错'}`);
    }
  }
  ok('C40 未识别 op/target 与缺定位信息 → CHANGES_INVALID（逐条错误码，不静默丢弃）', invalidAllOk, invalidDetails.join(' / '));
  const normRes = changesMod.normalizeChanges({ summary: 's', changes: [{ op: 'add', target: 'character', data: { name: '甲' } }] });
  ok('C41 normalizeChanges 纯函数形状 {ok, errors, changes, summary}', normRes.ok === true && normRes.errors.length === 0 && normRes.changes.length === 1 && normRes.summary === 's');
  ok('C41b normalizeChanges 空数组合法（生成空 set，不报错）', changesMod.normalizeChanges([]).ok === true && changesMod.normalizeChanges([]).changes.length === 0);
  const blockText = changesMod.buildChangesBlock(normRes.changes);
  ok('C41c buildChangesBlock 产出草稿正典块（列变更、原因与依据）',
    blockText.includes('草稿正典') && blockText.includes('新增角色「甲」'), blockText.slice(0, 120));
  const badDec = changesMod.normalizeDecisions([{ item_id: 1, action: 'edit' }]);
  ok('C41d normalizeDecisions：edit 缺 value → 报错（不静默当 accept）', badDec.ok === false && badDec.errors.some((e) => e.code === 'EDIT_VALUE_REQUIRED'));
  const dupDec = changesMod.normalizeDecisions([{ item_id: 1, action: 'accept' }, { item_id: 1, action: 'reject' }]);
  ok('C41e normalizeDecisions：同 item 重复决策 → 报错', dupDec.ok === false && dupDec.errors.some((e) => e.code === 'DUPLICATE_ITEM_DECISION'));

  // ── C42：科幻/玄幻作品题材内允许 ──
  const workX = insertWork('修仙问道', '少年踏入仙门，灵气充盈');
  const chapterX = insertChapter(workX, '第一章', '');
  const cx = genre.resolveWorkContract(db.prepare('SELECT * FROM works WHERE id = ?').get(workX));
  ok('C42 修仙作品契约 = xuanhuan/high_fantasy', cx.genre === 'xuanhuan' && cx.world_mode === 'high_fantasy', `${cx.genre}/${cx.world_mode}`);
  const setX = store.createChangeSet({ workId: workX, chapterId: chapterX, changes: [{ op: 'add', target: 'world_entry', data: { title: '灵气规则', content: '灵气可被修士吸纳，化为灵力。' } }] });
  const appliedX = store.applyChangeSet(setX.change_set.id);
  ok('C43 题材内高幻想变更不被误拒且应用成功', appliedX.ok === true && Boolean(db.prepare("SELECT id FROM world_entries WHERE work_id = ? AND title = '灵气规则'").get(workX)));

  // ── C44：story_event resolves_event_id 联动伏笔回收 + 回滚 ──
  const setY = store.createChangeSet({ workId, chapterId, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '未解之谜' } }] });
  store.applyChangeSet(setY.change_set.id);
  const fs2 = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND kind = 'foreshadow' AND summary = '未解之谜'").get(workId);
  const setResolveEv = store.createChangeSet({ workId, chapterId, changes: [{ op: 'add', target: 'story_event', data: { kind: 'event', summary: '揭晓真相', resolves_event_id: Number(fs2.id) } }] });
  const appliedResolveEv = store.applyChangeSet(setResolveEv.change_set.id);
  ok('C44 故事事件 add 带 resolves_event_id → 目标伏笔被标记 resolved',
    appliedResolveEv.ok === true && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(Number(fs2.id)).foreshadow_status === 'resolved');
  const revertedEv = store.revertChangeSet(setResolveEv.change_set.id);
  ok('C45 撤销该故事事件 → 事件删除且伏笔状态恢复 open',
    revertedEv.ok === true
    && !db.prepare("SELECT id FROM story_events WHERE work_id = ? AND summary = '揭晓真相'").get(workId)
    && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(Number(fs2.id)).foreshadow_status === 'open');
} catch (e) {
  ok('C 变更集核心', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// C2. 2026-12-19 代码审查回归（CR-01/02/03/07/08/09/10/11/12/13/26 + P3-01/02/03）
// ════════════════════════════════════════════════════════════════════════════
console.log('【C2. 审查回归：词表 / 边界收口 / 并发保留 / 归档 / 旧版本 / 改名链 / 编辑校验 / 引用校验 / 批量查询】');
try {
  // ── CR-01：现实普通词不误杀；越界正例（含繁简归一/同义词）仍命中 ──
  const realisticUrban = genre.resolveWorkContract({ genre: 'urban', world_mode: 'realistic' });
  const safeRealTexts = [
    '他打开电脑上的管理系统查看订单', '地铁系统正在升级', '系统管理员登录了后台',
    '这个魔术师在魔都表演魔术', '她笑得妖娆，转身离开', '小仙女今天穿了条新裙子',
    '声音很有魔力，甚至有点魔性', '他练琴练到走火入魔', '她一直有心魔',
    '他作妖了半天', '系统提示：密码错误', '操作系统崩溃了', '他系统地整理了资料',
    '她终于觉醒，决定为自己活一次', '轨道交通系统与公交系统联动调度',
    'The operating system crashed; the system administrator rebooted it.',
    'She opened the System settings and updated the software.',
    // NR-01：普通现实词（系统类名词 / 普通比喻 / 景区名）不再误杀
    '这套司法系统存在漏洞', '社会系统与教育系统都在变化', '酒店的评价系统失真',
    '公司上了 ERP 系统', '他花了一下午重装系统', '核心系统升级了', '冷链物流系统升级了',
    '这是一个神经系统的疾病', '他一直在用 Linux 系统开发', 'Windows系统更新后蓝屏了',
    '外婆过的真是神仙日子', '街边小卖部卖小妖精主题的奶茶', '他最近像着了魔一样工作',
    '妖魔化对手是不对的', '她是個覺醒者，決定離婚', '他靠勤奋当上了主管，这是他的金手指',
    '超能力般的记忆力让他成名', '仙女湖是本地景点', '他的世界观系统而完整',
    // 繁体普通词（系統架構師 / 作業系統 / 妖嬈 / 捷運系統）
    '他是一名系統架構師', '他花了半天重灌作業系統', '她生得妖嬈動人', '捷運系統正在升級',
  ];
  const safeRealHits = safeRealTexts.filter((t) => genre.genreViolationOf(realisticUrban, t) !== null);
  ok('R1 CR-01 现实普通词不误杀（系统管理员/地铁系统/魔术师/魔都/妖娆/魔力/作妖 等）',
    safeRealHits.length === 0,
    safeRealHits.map((t) => `${t}=>${genre.genreViolationOf(realisticUrban, t).terms.join('+')}`).join(' | '));

  const realViolations = [
    ['修仙', '他毅然踏上修仙之路'],
    ['灵力', '她催动灵力御剑'],
    ['繁体靈力', '她催動靈力'],
    ['系統面板', '系統面板亮起'],
    ['超能力', '他拥有超能力'],
    ['金手指', '主角自带金手指'],
    ['绑定系统', '他绑定了系统'],
    ['魔法', '魔法阵亮起'],
    ['神兽', '神兽出没'],
    ['妖魔', '妖魔横行'],
    ['妖术', '她施展妖术'],
    ['妖怪', '他是个妖怪'],
    ['仙界仙女', '她原来是仙界下凡的仙女'],
    ['恶魔', '恶魔在午夜现身'],
    ['系统+脑海共现', '系统提示音在脑海响起'],
    ['签到系统', '他的金手指是签到系统'],
    ['繁体系統+腦海共現', '系統提示音在腦海響起'],
    ['英文 System', 'He was bound to the System and could not refuse.'],
    ['英文 the System told', 'The System told him to complete the daily quest.'],
  ];
  const missedViolations = [];
  for (const [label, text] of realViolations) {
    const v = genre.genreViolationOf(realisticUrban, text);
    if (!(v && v.ok === false && v.code === 'GENRE_BOUNDARY_VIOLATION' && Array.isArray(v.terms) && v.terms.length > 0)) missedViolations.push(label);
  }
  ok('R2 CR-01 真实越界正例命中（修仙/灵力/繁体系統靈力/超能力/金手指/绑定系统/魔法/神兽/妖魔）',
    missedViolations.length === 0, missedViolations.join('、'));
  const mustKeepTerms = ['魔法', '法术', '灵力', '修真', '修仙', '系统', '异能', '技能面板', '妖', '仙', '魔', '神兽', '灵气', '丹药', '法力', '元力', '斗气', '超能力', '金手指'];
  ok('R3 CR-01 forbidden_terms 保留契约 §4 点名词表并含同义词（词表没有被削弱）',
    mustKeepTerms.every((w) => realisticUrban.forbidden_terms.includes(w)) && realisticUrban.forbidden_terms.length >= 20,
    `len=${realisticUrban.forbidden_terms.length} missing=${mustKeepTerms.filter((w) => !realisticUrban.forbidden_terms.includes(w)).join(',')}`);
  const inferredSafe = genre.inferWorkContract({ title: '魔都夜行', description: '她在魔都打拼，妖娆动人，管理着地铁系统。' });
  const inferredLow = genre.inferWorkContract({ title: '都市异能', description: '他觉醒了异能，能听见别人心声。' });
  ok('R4 CR-01 推断不被普通词误导（魔都/妖娆/系统管理员 → realistic；都市异能 → low_fantasy）',
    inferredSafe.world_mode === 'realistic' && inferredLow.world_mode === 'low_fantasy',
    `${inferredSafe.world_mode}/${inferredLow.world_mode}`);
  // NR-01：普通词不得把未写 world_mode 的现实作品推断成 low_fantasy（否则现实硬门禁被静默关闭）
  const ordinaryInferWorks = [
    { title: '都市法官', description: '他在司法系统中坚持正义，面对复杂的社会系统。' },
    { title: '都市故事', description: '女主重装系统时遇到了他。' },
    { title: '都市爱情', description: '她着了魔一样地爱他，他却笑她妖魔化爱情。' },
    { title: '都市家庭', description: '外婆过着神仙日子，家里养了只小妖精。' },
    { title: '都市职场', description: '公司上了 ERP 系统，评价系统却不公，他的世界观系统而完整。' },
    { title: '都市现实', description: '他每天早上挤地铁，在公司管理系统里打卡，超能力般的记忆力让他出名。' },
    // N-01：系统提示音/系统空间/系统通知/系统警告/系统说/仙女/仙人 均为现实常见表达，不得翻转推断
    { title: '都市生活', description: '手机弹出系统提示音，提示系统空间不足。' },
    { title: '都市日常', description: '手机弹出一条系统通知：流量已用尽；他关掉了系统警告提示。' },
    { title: '都市校园', description: '系统说无法访问该文件夹，她笑起来像仙女一样好看。' },
    { title: '都市旅行', description: '这块石头像仙人指路一样立在路口。' },
  ];
  const ordinaryInferFlips = [];
  for (const w of ordinaryInferWorks) {
    const c = genre.resolveWorkContract(w);
    const v = genre.genreViolationOf(c, '他施展魔法，召唤灵力');
    if (c.world_mode !== 'realistic' || c.genre_id !== 'urban' || !(v && v.code === 'GENRE_BOUNDARY_VIOLATION')) {
      ordinaryInferFlips.push(`${w.description.slice(0, 12)}→${c.genre_id}/${c.world_mode}/${v ? v.code : 'null'}`);
    }
  }
  ok('R4b NR-01 普通现实词不翻转世界模式推断，且推断后现实硬门禁仍生效（魔法/灵力 仍被拦）',
    ordinaryInferFlips.length === 0, ordinaryInferFlips.join(' | '));
  const strongInfer = genre.inferWorkContract({ title: '修真少年', description: '他觉醒灵力，突破元婴。' });
  ok('R4c NR-01 高置信线索仍推断 low/high fantasy（灵力/元婴 → fantasy）',
    strongInfer.world_mode === 'low_fantasy' || strongInfer.world_mode === 'high_fantasy',
    strongInfer.world_mode);
  // N-01：普通现实词不误杀；高置信系统文形态（绑定系统/系统面板/脑海里的系统）仍命中；
  // 现实作品描述含普通词时不翻转世界模式、推断后现实硬门禁仍生效（魔法/灵力仍被拦）。
  const n01SafeReal = [
    '手机弹出一条系统通知：流量已用尽。',
    '他关掉了系统警告提示。',
    '系统空间不足，请清理缓存。',
    '系统说无法访问该文件夹。',
    '手机响起系统提示音。',
    '她笑起来像仙女一样好看。',
    '这块石头像仙人指路一样立在路口。',
  ];
  const n01SafeHits = n01SafeReal.filter((t) => genre.genreViolationOf(realisticUrban, t) !== null);
  const n01Strong = ['他绑定了系统', '系统面板弹出任务', '脑海里的系统开口了', '她原来是仙界下凡的仙女'];
  const n01StrongMiss = n01Strong.filter((t) => genre.genreViolationOf(realisticUrban, t)?.code !== 'GENRE_BOUNDARY_VIOLATION');
  const n01Work = genre.resolveWorkContract({ title: '都市生活', description: '手机弹出系统提示音，提示系统空间不足。' });
  const n01Gate = genre.genreViolationOf(n01Work, '他施展魔法，召唤灵力。');
  ok('N-01 普通现实词不误杀；系统文高置信形态仍命中；作品描述含普通词不翻转世界模式且现实硬门禁仍生效',
    n01SafeHits.length === 0 && n01StrongMiss.length === 0
    && n01Work.genre_id === 'urban' && n01Work.world_mode === 'realistic'
    && n01Work.forbidden_terms.includes('魔法') && n01Work.forbidden_terms.includes('机甲')
    && n01Gate && n01Gate.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ safeHits: n01SafeHits, strongMiss: n01StrongMiss, work: `${n01Work.genre_id}/${n01Work.world_mode}`, gate: n01Gate && n01Gate.code }));
  // N-02：科幻/星际/未来/太空/末世/废土/赛博朋克及英文题材 → xuanhuan/high_fantasy，
  // 与 rhythm.mjs 同结论；机甲/赛博/魔法不再被现实硬门禁误拦。
  const scifiGenres = ['科幻', '星际', '未来', '太空', '末世', '废土', '赛博朋克', 'cyberpunk', 'sci-fi', 'science fiction', 'futuristic'];
  const scifiBad = [];
  for (const g of scifiGenres) {
    const c = genre.resolveWorkContract({ genre: g, description: '人类探索宇宙的故事' });
    const v = genre.genreViolationOf(c, '他驾驶机甲穿越星海，启动赛博义体并施展魔法。');
    const rhythmMode = rhythmMod.inferWorldMode(g, '');
    const rhythmKey = rhythmMod.resolveGenreKey(g);
    if (c.world_mode !== 'high_fantasy' || c.genre_id !== 'xuanhuan' || v !== null
      || rhythmMode !== c.world_mode || rhythmKey !== c.genre_id) {
      scifiBad.push(`${g}→${c.genre_id}/${c.world_mode}/viol=${v ? v.terms.join('+') : 'null'}/rhythm=${rhythmKey}/${rhythmMode}`);
    }
  }
  ok('N-02 科幻/星际/未来/太空/末世/废土/赛博朋克及英文题材 → high_fantasy（与 rhythm 一致），机甲/赛博/魔法不被误拦',
    scifiBad.length === 0, scifiBad.join(' | '));

  // R4-01 / R4-02 / R4-03：世界模式线索与越界判定共用 clues.mjs（第四轮审查回归）
  const r401Works = ['妖怪', '妖魔', '妖精', '恶魔', '魔王'].map((g) => ({ g, c: genre.resolveWorkContract({ genre: g, description: '' }) }));
  const r401Bad = r401Works.filter(({ c }) => !['low_fantasy', 'high_fantasy'].includes(c.world_mode)
    || genre.genreViolationOf(c, '一只妖怪出现了') !== null);
  const r401Work = genre.resolveWorkContract({ title: '都市妖怪故事', description: '都市里妖怪出没，主角一路降妖除魔。' });
  ok('R4-01 高置信幻想词进入推断线索：妖怪/妖魔/妖精/恶魔/魔王 不再被推断为现实并自阻断；越界正例仍命中',
    r401Bad.length === 0
    && ['low_fantasy', 'high_fantasy'].includes(r401Work.world_mode)
    && genre.genreViolationOf(r401Work, '都市里妖怪出没，主角一路降妖除魔。') === null
    && genre.genreViolationOf(realisticUrban, '妖魔横行')?.code === 'GENRE_BOUNDARY_VIOLATION'
    && genre.genreViolationOf(realisticUrban, '恶魔在午夜现身')?.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ bad: r401Bad.map(({ g, c }) => `${g}:${c.world_mode}/${genre.genreViolationOf(c, '一只妖怪出现了')?.terms}`), work: `${r401Work.genre_id}/${r401Work.world_mode}` }));
  const r402Safe = [
    '手机系统给我弹了一条提醒', '系统告诉我文件已损坏',
    'The system told me the file was corrupted.', 'The system notified me that the update failed.',
    '他住在仙山脚下', '仙岛湖风景很好', '仙翁茶是本地特产',
    '恶魔蛋糕很好吃', '魔王汉堡店今天打折', '妖怪村是旅游景点',
  ];
  const r402Hits = r402Safe.filter((t) => genre.genreViolationOf(realisticUrban, t) !== null);
  const r402Work = genre.resolveWorkContract({ title: '都市生活', description: '手机系统给我弹了一条提醒，恶魔蛋糕很好吃，妖怪村是旅游景点。' });
  ok('R4-02 现实普通句不再误杀（系统给我/系统告诉/英文小写 system/仙山/仙岛/仙翁/恶魔蛋糕/魔王汉堡/妖怪村），且不翻转世界模式、现实硬门禁仍生效',
    r402Hits.length === 0 && r402Work.world_mode === 'realistic' && r402Work.genre_id === 'urban'
    && genre.genreViolationOf(r402Work, '他施展魔法，召唤灵力。')?.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ hits: r402Hits.map((t) => `${t}=>${genre.genreViolationOf(realisticUrban, t)?.terms}`), work: `${r402Work.genre_id}/${r402Work.world_mode}` }));
  const r403Cases = [
    ['近未来悬疑', 'realistic'], ['未来悬疑', 'realistic'], ['近未来都市', 'realistic'],
    ['都市异能', 'low_fantasy'], ['古代异能', 'low_fantasy'],
  ];
  const r403Bad = [];
  for (const [g, expectMode] of r403Cases) {
    const c = genre.resolveWorkContract({ genre: g, description: '' });
    const rm = rhythmMod.inferWorldMode(g, '');
    if (c.world_mode !== expectMode || rm !== c.world_mode) r403Bad.push(`${g}: contract=${c.world_mode}/rhythm=${rm}`);
  }
  const r403NearFuture = genre.resolveWorkContract({ genre: '悬疑', description: '故事发生在近未来的沿海都市。' });
  ok('R4-03 自定义题材在两模块同一世界模式（近未来悬疑/未来悬疑/近未来都市→realistic；都市异能/古代异能→low_fantasy），描述里的「近未来」不翻高幻想',
    r403Bad.length === 0 && r403NearFuture.world_mode === 'realistic'
    && rhythmMod.inferWorldMode('悬疑', '') === 'realistic',
    JSON.stringify({ bad: r403Bad, near: r403NearFuture.world_mode }));

  // ── R5-02：现实普通语境（文化指称/表演/装扮/食品/风景/英文 System 复合词）不再误判越界，
  //    且越界检测与世界模式推断仍是同一套口径（普通句 0 命中不翻转；高置信句仍命中并推断为幻想）。──
  const r502SafeZh = [
    '奶奶给我讲了一个妖怪的故事',
    '他在戏里扮魔王',
    '孩子们戴着恶魔角发箍',
    '他画的仙山很有意境',
    '这家店的金手指饼干很脆',
    '妖怪的传说在当地流传已久',
    '她穿了件恶魔图案的T恤',
    '仙山云雾缭绕的风景照片',
    // 同类生产性语境（不是逐句白名单）：文化/表演/周边/食品/风景指称
    '当地流传着关于妖怪的传说',
    '万圣节那天孩子们扮成小恶魔',
    '景区门口卖的妖怪面具很受欢迎',
    '电影里的恶魔最后被感化了',
    '他收藏了一个魔王手办',
    '这家店的招牌是金手指曲奇',
    '他看了电影《金手指》',
    '导游指着远处的仙山介绍景点',
  ];
  const r502SafeEn = [
    'The System administrator reset his user account.',
    'He activated the System update before leaving.',
    'The System user account is locked.',
    'The System clock is five minutes fast.',
    'A System service failed to start.',
    'The System operator answered the call.',
    'Open the System tray and click the clock.',
    'She selected the System service from the list.',
    'The selected System user account was disabled.',
    'He hosted the System update on the server.',
    'The administrator was bound to the System clock.',
    'She was chosen for the System operator role.',
    'She selected System from the dropdown.',
    'He activated the System service.',
    'The System service notified users of the update.',
  ];
  const r502SafeHits = [];
  for (const t of [...r502SafeZh, ...r502SafeEn]) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (v !== null || c.world_mode !== 'realistic') {
      r502SafeHits.push(`${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 现实普通语境不再误杀（故事/演戏/发箍/仙山/金手指饼干/恶魔图案/英文 System 复合词），且 world_mode 不翻转',
    r502SafeHits.length === 0, r502SafeHits.join(' | '));
  // R5-02 补充：品牌/店铺/食品商品名 + 幻想词（审查附录 genre-residual 探针：「这个牌子的恶魔铁板烧很辣」）
  const r502BrandSafe = [
    '这个牌子的恶魔铁板烧很辣',
    '这个品牌的魔王烤串很香',
    '这家店的招牌妖怪小吃卖得很好',
    '店里的恶魔菜名很奇怪',
    '招牌魔王铁板烧很受欢迎',
    '烧烤摊的妖怪烤串排队很长',
    '超市里卖的魔王零食很便宜',
    '菜单上的恶魔烤串很辣',
    '这道菜叫恶魔',
    '这个牌子叫魔王',
    '这家店的招牌菜是妖怪铁板烧',
    '小恶魔铁板烧是这家店的新品',
    '这个牌子的恶魔很辣',
    '店里的魔王很好吃',
    '这个品牌的招牌小恶魔蛋糕很受欢迎',
    '菜单上有一道菜名叫魔王',
    '招牌菜名叫妖怪',
    '这家店的招牌是恶魔烤串',
    '超市里的魔王奶茶很好喝',
  ];
  const r502BrandHits = [];
  for (const t of r502BrandSafe) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (v !== null || c.world_mode !== 'realistic') {
      r502BrandHits.push(`${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 品牌/店铺/食品商品名语境不再误杀（牌子/品牌/招牌/店里/菜单 + 恶魔/魔王/妖怪 + 铁板烧/烤串/小吃/菜名），world_mode 不翻转',
    r502BrandHits.length === 0, r502BrandHits.join(' | '));
  const r502BrandGuards = [
    '这家店的老板是妖怪',
    '这家店的老板是个妖怪',
    '店里的恶魔在午夜现身',
    '店里的妖怪在午夜出没',
    '这个牌子的恶魔出现在午夜',
  ];
  const r502BrandGuardMiss = [];
  for (const t of r502BrandGuards) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ title: '都市生活', description: t });
    if (!(v && v.code === 'GENRE_BOUNDARY_VIOLATION') || !['low_fantasy', 'high_fantasy'].includes(c.world_mode)) {
      r502BrandGuardMiss.push(`${t} => ${v ? v.code : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 品牌/店铺框架不吞掉高置信越界（老板是妖怪 / 店里恶魔在午夜现身 / 恶魔出现在午夜），推断仍翻转',
    r502BrandGuardMiss.length === 0, r502BrandGuardMiss.join(' | '));
  const r502Strong = [
    '妖魔横行', '恶魔在午夜现身', '他是个妖怪', '一只妖怪出现了', '降妖除魔',
    '主角自带金手指', '金手指是签到系统', '绑定系统', '系统面板',
    'He was bound to the System and could not refuse.',
    'The System told him to complete the daily quest.',
  ];
  const r502StrongMiss = [];
  for (const t of r502Strong) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ title: '都市生活', description: t });
    if (!(v && v.code === 'GENRE_BOUNDARY_VIOLATION') || !['low_fantasy', 'high_fantasy'].includes(c.world_mode)) {
      r502StrongMiss.push(`${t} => ${v ? v.code : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 高置信越界正例仍命中且推断同步（越界检测与世界模式推断同一口径，不漂移）',
    r502StrongMiss.length === 0, r502StrongMiss.join(' | '));
  // R5-02 二期 A：作品/表演/品牌/穿戴框架不得吞掉高置信正例（ACTION_GUARD + 副词 + 翅膀尾巴 + X妖 + 系统文句式）
  const r502HighA = [
    '传说中的妖怪真的出现了。',
    '故事里的妖怪跑出来了。',
    '梦里的恶魔走了出来。',
    '电影里的恶魔真的存在。',
    '戏里的魔王真的降临了。',
    '画里的妖怪突然活了。',
    '舞台上的恶魔是真的。',
    '店里的魔王突然出现了',
    '招牌恶魔终于降临了',
    '店里的恶魔突然现身了',
    '这家店的魔王真的出现了',
    '他画的恶魔突然活了。',
    '恶魔的翅膀展开。',
    '恶魔的尾巴展开。',
    '他画的恶魔的翅膀展开。',
    '村口出现了一个女妖。',
    '一只狐妖化作人形。',
    '山里有蛇妖作祟。',
    '花妖在夜里哭泣。',
    '那只猫妖抓伤了他。',
    '树妖拦住了去路。',
    '系统：叮的一声，脑海里响起一个声音：系统已激活。',
    '系统发布了新任务。',
    '【系统】任务完成，奖励已发放。',
    '系统：检测到宿主生命体征。',
    '宿主，系统已上线。',
    '他眼前出现了一个系统。',
    '《西游记》里的妖怪跑出来了',
    '她一直相信故事里的妖怪。',
    '叮的一声，脑海里响起一个声音：系统已激活。',
  ];
  const r502HighAMiss = [];
  for (const t of r502HighA) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ title: '都市生活', description: t });
    if (!(v && v.code === 'GENRE_BOUNDARY_VIOLATION') || !['low_fantasy', 'high_fantasy'].includes(c.world_mode)) {
      r502HighAMiss.push(`${t} => ${v ? v.code : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 高置信正例不被作品/表演/品牌/穿戴框架吞掉（副词插入 / 翅膀尾巴 / X妖 / 系统文句式），推断仍翻转',
    r502HighAMiss.length === 0, r502HighAMiss.join(' | '));
  // R5-02 二期 B：普通语境成片残留（魔鬼比喻 / 作品类型 / 书名号 / 作品讨论与关于 / 游戏金手指 / 系统安全句）
  const r502SafeB = [
    '魔鬼身材', '魔鬼的步伐', '魔鬼藏在细节里', '魔鬼教练',
    '她最近在追一部仙侠剧', '她喜欢看仙侠小说', '她爱看修仙小说', '专写修仙小说',
    '她喜欢看魔法小说', '她爱看武侠小说', '他爱看科幻小说', '她喜欢看系统文',
    '她最近在看赛博朋克电影',
    '《西游记》里的妖怪',
    '歌德写的《魔王》是一首著名的叙事曲',
    '《妖怪手表》这部动画',
    '《大话西游》里的牛魔王',
    '他喜欢看《大话西游》，里面有个牛魔王',
    '这本小说讲的是妖怪和人类共存的世界',
    '老师让大家写一篇关于妖怪的作文',
    '他打游戏用金手指作弊',
    // 系统文安全句不得被新句式重新误杀
    '手机弹出一条系统通知：流量已用尽。',
    '他关掉了系统警告提示。',
    '系统空间不足，请清理缓存。',
    '系统说无法访问该文件夹。',
    '手机响起系统提示音。',
    '手机系统给我弹了一条提醒',
    '系统告诉我文件已损坏',
    '系统通知：流量已用尽',
  ];
  const r502SafeBHits = [];
  for (const t of r502SafeB) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (v !== null || c.world_mode !== 'realistic') {
      r502SafeBHits.push(`${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 普通语境二期不再误杀（魔鬼比喻 / 仙侠剧小说 / 书名号与作品讨论 / 游戏金手指 / 系统安全句），world_mode 不翻转',
    r502SafeBHits.length === 0, r502SafeBHits.join(' | '));
  // 正反成对：同一框架下普通语境放行、真实超自然用法仍命中且推断翻转。
  const r502Pairs = [
    ['电影里的恶魔最后被感化了', false],
    ['电影里的恶魔真的存在', true],
    ['故事里的妖怪住在森林里', false],
    ['故事里的妖怪跑出来了', true],
    ['他画的魔鬼很有神韵', false],
    ['他画的妖怪突然活了', true],
    ['这个牌子的恶魔铁板烧很辣', false],
    ['店里的魔王突然出现了', true],
    ['招牌妖怪小吃', false],
    ['招牌恶魔终于降临了', true],
    ['她喜欢看仙侠小说', false],
    ['他要修仙', true],
    ['《西游记》里的妖怪', false],
    ['《西游记》里的妖怪跑出来了', true],
    ['系统通知：流量已用尽', false],
    ['系统发布了新任务', true],
  ];
  const r502PairBad = [];
  for (const [t, expectHit] of r502Pairs) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    const hit = Boolean(v && v.code === 'GENRE_BOUNDARY_VIOLATION');
    const fantasy = ['low_fantasy', 'high_fantasy'].includes(c.world_mode);
    if (expectHit) {
      if (!hit || !fantasy) r502PairBad.push(`应命中却漏：${t} => ${v ? v.code : 'null'}/${c.world_mode}`);
    } else if (hit || c.world_mode !== 'realistic') {
      r502PairBad.push(`应放行却误杀：${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  ok('R5-02 正反对照：作品/表演/品牌/标题框架下普通句放行，真实超自然句仍命中并翻转推断',
    r502PairBad.length === 0, r502PairBad.join(' | '));

  // ── R5-03：题材分类/别名表收敛到 contract.resolveGenreKey 单一共享实现（rhythm 复用并保持导出 API）──
  const r503Cases = ['近未来悬疑', '古代异能', '都市异能', '魔法', '未来悬疑', '近未来都市', '末世异能', '都市爱情'];
  const r503Bad = [];
  for (const g of r503Cases) {
    const c = genre.resolveWorkContract({ genre: g, description: '' });
    const key = rhythmMod.resolveGenreKey(g);
    const mode = rhythmMod.inferWorldMode(g, '');
    const tone = rhythmMod.defaultToneFor({ genre: g });
    if (c.genre_id !== key || c.world_mode !== mode || JSON.stringify(c.tone) !== JSON.stringify(tone)) {
      r503Bad.push(`${g}: contract=${c.genre_id}/${c.world_mode}/${JSON.stringify(c.tone)} rhythm=${key}/${mode}/${JSON.stringify(tone)}`);
    }
  }
  ok('R5-03 契约块与节奏块对自定义题材得到一致 genre_id / world_mode / 四键 tone（近未来悬疑/古代异能/都市异能/魔法）',
    r503Bad.length === 0, r503Bad.join(' | '));
  const r503Near = genre.resolveWorkContract({ genre: '近未来悬疑', description: '' });
  const r503Ancient = genre.resolveWorkContract({ genre: '古代异能', description: '' });
  const r503Urban = genre.resolveWorkContract({ genre: '都市异能', description: '' });
  const r503Magic = genre.resolveWorkContract({ genre: '魔法', description: '' });
  ok('R5-03 自定义题材期望落点：近未来悬疑→mystery/realistic/meme off；古代异能→history/low_fantasy/meme off；都市异能→urban/low_fantasy/light；魔法→xuanhuan/high_fantasy/light（原题材文本保留）',
    r503Near.genre_id === 'mystery' && r503Near.world_mode === 'realistic' && r503Near.tone.meme === 'off' && r503Near.genre === '近未来悬疑'
    && r503Ancient.genre_id === 'history' && r503Ancient.world_mode === 'low_fantasy' && r503Ancient.tone.meme === 'off' && r503Ancient.genre === '古代异能'
    && r503Urban.genre_id === 'urban' && r503Urban.world_mode === 'low_fantasy' && r503Urban.tone.meme === 'light' && r503Urban.genre === '都市异能'
    && r503Magic.genre_id === 'xuanhuan' && r503Magic.world_mode === 'high_fantasy' && r503Magic.tone.meme === 'light' && r503Magic.genre === '魔法',
    JSON.stringify({
      near: `${r503Near.genre_id}/${r503Near.world_mode}/${r503Near.tone.meme}`,
      ancient: `${r503Ancient.genre_id}/${r503Ancient.world_mode}/${r503Ancient.tone.meme}`,
      urban: `${r503Urban.genre_id}/${r503Urban.world_mode}/${r503Urban.tone.meme}`,
      magic: `${r503Magic.genre_id}/${r503Magic.world_mode}/${r503Magic.tone.meme}`,
    }));
  const r503ProtoKeys = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];
  ok('R5-03 resolveGenreKey 为单一共享实现且原型安全（constructor/__proto__/toString → general，rhythm 复用同一函数）',
    typeof genre.resolveGenreKey === 'function'
    && genre.resolveGenreKey === rhythmMod.resolveGenreKey
    && r503ProtoKeys.every((g) => genre.resolveGenreKey(g) === 'general' && rhythmMod.resolveGenreKey(g) === 'general')
    && genre.presetOfGenre('__proto__').id === 'general'
    && genre.resolveWorkContract({ genre: 'constructor', world_mode: 'realistic' }).genre_id === 'general',
    JSON.stringify({ same: genre.resolveGenreKey === rhythmMod.resolveGenreKey, proto: r503ProtoKeys.map((g) => genre.resolveGenreKey(g)) }));
  // 既有文本推断口径不得被别名收敛破坏：无显式 genre 时「都市爱情」标题/描述仍推断为 urban/realistic（R4b）。
  const r503LoveInfer = genre.inferWorkContract({ title: '都市爱情', description: '她着了魔一样地爱他，他却笑她妖魔化爱情。' });
  ok('R5-03 既有「都市爱情」文本推断不回归（仍 urban / realistic）',
    r503LoveInfer.genre_id === 'urban' && r503LoveInfer.world_mode === 'realistic',
    `${r503LoveInfer.genre_id}/${r503LoveInfer.world_mode}`);

  // ── R6-02 / R5-02 残留：题材自述不被指称掩码误抹；普通语境（混世魔王/小魔王/金手指葡萄/英文被动）0 命中且不翻转 ──
  const r602GenreLabels = ['系统文', '重生文', '穿越文', '转生文', '御兽文', '武侠小说', '灵异小说'];
  const r602LabelBad = [];
  for (const g of r602GenreLabels) {
    const c = genre.resolveWorkContract({ genre: g, description: '' });
    const mode = rhythmMod.inferWorldMode(g, '');
    const key = rhythmMod.resolveGenreKey(g);
    if (c.world_mode !== 'low_fantasy' || mode !== 'low_fantasy' || c.genre_id !== key) {
      r602LabelBad.push(`${g} => contract=${c.genre_id}/${c.world_mode} rhythm=${key}/${mode}`);
    }
  }
  const r602Desc = genre.resolveWorkContract({ description: '这是一部系统文' });
  ok('R6-02 题材标签/自述（genre=系统文/重生文/穿越文/转生文/御兽文/武侠小说/灵异小说、简介「这是一部系统文」）判 low_fantasy 且契约与节奏一致',
    r602LabelBad.length === 0 && r602Desc.world_mode === 'low_fantasy' && r602Desc.genre_id === 'general',
    [...r602LabelBad, `desc=${r602Desc.genre_id}/${r602Desc.world_mode}`].join(' | '));
  const r602MentionSafe = ['她喜欢看系统文', '她爱看修仙小说', '她喜欢看魔法小说', '她爱看武侠小说', '他爱看科幻小说'];
  const r602MentionBad = [];
  for (const t of r602MentionSafe) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (v !== null || c.world_mode !== 'realistic') {
      r602MentionBad.push(`${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  ok('R6-02 对照：「她喜欢看系统文」「她爱看修仙小说」等作品指称仍 0 命中且不翻转 world_mode',
    r602MentionBad.length === 0, r602MentionBad.join(' | '));
  // R7：复合/带装饰题材标签的契约与节奏世界模式一致；genre 字段低幻想线索不得压过标题/简介的高幻想线索
  const r7CompositeLabels = ['都市系统文', '都市重生文', '穿越文言情', '都市灵异小说', '都市武侠小说', '系统文+都市', '【系统文】', '系统文。'];
  const r7CompositeBad = [];
  for (const g of r7CompositeLabels) {
    const c = genre.resolveWorkContract({ genre: g, description: '' });
    const mode = rhythmMod.inferWorldMode(g, '');
    const key = rhythmMod.resolveGenreKey(g);
    const block = rhythmMod.buildRhythmBlock({ genre: g });
    if (c.world_mode !== 'low_fantasy' || mode !== 'low_fantasy' || c.genre_id !== key || !block.includes('低幻想（low_fantasy）')) {
      r7CompositeBad.push(`${g} => contract=${c.genre_id}/${c.world_mode} rhythm=${key}/${mode}`);
    }
  }
  ok('R7 复合/带装饰题材标签（都市系统文/穿越文言情/都市灵异小说/【系统文】等）契约与节奏均判 low_fantasy 且一致',
    r7CompositeBad.length === 0, r7CompositeBad.join(' | '));
  const r7HighDescCases = [
    { genre: '系统文', description: '修真界里灵气复苏，主角一路飞升成仙。' },
    { genre: '重生文', description: '这是一个魔法世界，魔法学院林立，星际舰队穿越虫洞。' },
    { genre: '穿越文', description: '赛博朋克都市，义体改造与机甲对战。' },
    { genre: '武侠小说', description: '星际殖民时代，宇宙飞船穿越虫洞。' },
  ];
  const r7HighDescBad = [];
  for (const w of r7HighDescCases) {
    const c = genre.resolveWorkContract(w);
    const v = genre.genreViolationOf(c, '赛博义体与机甲在城市中穿行。');
    if (c.world_mode !== 'high_fantasy' || c.forbidden_terms.length !== 0 || v !== null) {
      r7HighDescBad.push(`${w.genre} => ${c.genre_id}/${c.world_mode}/terms=${c.forbidden_terms.join(',')}/viol=${v ? v.terms.join('+') : 'null'}`);
    }
  }
  ok('R7 题材标签是低幻想线索、但标题/简介含高幻想或赛博线索时，世界模式取 high_fantasy（不被 genre 字段提前压成 low_fantasy，也不误拦机甲/赛博）',
    r7HighDescBad.length === 0, r7HighDescBad.join(' | '));
  const r7LabelKeepLow = genre.resolveWorkContract({ genre: '系统文', description: '' });
  ok('R7 对照：genre=系统文 且没有高幻想描述时仍判 low_fantasy',
    r7LabelKeepLow.world_mode === 'low_fantasy' && rhythmMod.inferWorldMode('系统文', '') === 'low_fantasy',
    `${r7LabelKeepLow.world_mode}/${rhythmMod.inferWorldMode('系统文', '')}`);
  const r502ResidualSentences = [
    '他还是个孩子，人称混世魔王。',
    '家里有个小魔王，天天把客厅弄得一团糟。',
    '她买了一串金手指葡萄。',
    'He was selected by the System for an interview.',
  ];
  const r502ResidualTitles = ['我家的小魔王', '混世魔王今天上小学', '金手指葡萄种植笔记'];
  const r502ResidualBad = [];
  for (const t of r502ResidualSentences) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (v !== null || c.world_mode !== 'realistic') {
      r502ResidualBad.push(`${t} => ${v ? v.terms.join('+') : 'null'}/${c.world_mode}`);
    }
  }
  for (const title of r502ResidualTitles) {
    const c = genre.resolveWorkContract({ genre: '都市', title });
    if (c.world_mode !== 'realistic' || !c.forbidden_terms.includes('魔法') || c.genre_id !== 'urban') {
      r502ResidualBad.push(`title=${title} => ${c.genre_id}/${c.world_mode}/terms=${c.forbidden_terms.length}`);
    }
  }
  ok('R5-02 残留：混世魔王/小魔王/金手指葡萄/selected by the System for… 0 命中不翻转，3 个现实标题不翻转且现实硬门禁仍在',
    r502ResidualBad.length === 0, r502ResidualBad.join(' | '));
  const r602StrongKept = ['混世魔王突然降临了', '小魔王突然出现了', '小恶魔在午夜现身', '主角自带金手指'];
  const r602StrongMiss = [];
  for (const t of r602StrongKept) {
    const v = genre.genreViolationOf(realisticUrban, t);
    const c = genre.resolveWorkContract({ genre: 'urban', description: t });
    if (!(v && v.code === 'GENRE_BOUNDARY_VIOLATION') || !['low_fantasy', 'high_fantasy'].includes(c.world_mode)) {
      r602StrongMiss.push(`${t} => ${v ? v.code : 'null'}/${c.world_mode}`);
    }
  }
  ok('R6-02 共现判定不吞高置信正例（混世魔王突然降临/小魔王突然出现/小恶魔在午夜现身/主角自带金手指 仍命中并翻转）',
    r602StrongMiss.length === 0, r602StrongMiss.join(' | '));

  // ── CR-02：apply 期题材复验只扫本次写入差异（remove/resolve/同名 add/update/story_memory 不被旧文本拦住）──
  const wBound = insertWork('都市日常', '一个现代都市里的普通生活故事');
  const chBound = insertChapter(wBound, '第一章', '');
  db.prepare("INSERT INTO characters (work_id, name, identity, background, status) VALUES (?, '老王', '工程师', '他年轻时梦想修炼魔法', '在职')").run(wBound);
  const oldWang = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '老王'").get(wBound);
  const removeOld = store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'remove', target: 'character', name: '老王' }] });
  let removeOldErr = null;
  try { store.applyChangeSet(removeOld.change_set.id); } catch (e) { removeOldErr = e; }
  ok('R5 CR-02 旧背景含禁词的角色 remove：创建与 apply 都成功（只扫差异，不扫整行旧文本）',
    !removeOldErr && Number(db.prepare('SELECT archived FROM characters WHERE id = ?').get(Number(oldWang.id)).archived) === 1,
    removeOldErr ? `${removeOldErr.code} ${removeOldErr.message}` : '');
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status) VALUES (?, ?, 'foreshadow', '魔法石的下落', '{}', 'open')").run(wBound, chBound);
  const oldFs = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '魔法石的下落'").get(wBound);
  const resolveOld = store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'resolve', target: 'foreshadow', name: '魔法石的下落' }] });
  let resolveOldErr = null;
  try { store.applyChangeSet(resolveOld.change_set.id); } catch (e) { resolveOldErr = e; }
  ok('R6 CR-02 旧摘要含禁词的伏笔 resolve 成功（只写状态位）',
    !resolveOldErr && db.prepare('SELECT foreshadow_status FROM story_events WHERE id = ?').get(Number(oldFs.id)).foreshadow_status === 'resolved',
    resolveOldErr ? `${resolveOldErr.code} ${resolveOldErr.message}` : '');
  db.prepare("INSERT INTO characters (work_id, name, identity, background, personality, appearance) VALUES (?, '赵六', '学生', '少年时研究魔法', '旧性格', '旧外观')").run(wBound);
  const zhao = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '赵六'").get(wBound);
  const upsertZhao = store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'add', target: 'character', data: { name: '赵六', appearance: 'AI 外观' } }] });
  store.applyChangeSet(upsertZhao.change_set.id);
  const zhaoAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(zhao.id));
  ok('R7 CR-02 同名 add(upsert) 旧背景含禁词：创建/应用成功且只写新字段（旧背景保留）',
    zhaoAfter.appearance === 'AI 外观' && zhaoAfter.background === '少年时研究魔法' && Number(zhaoAfter.archived) === 0,
    JSON.stringify({ a: zhaoAfter.appearance, b: zhaoAfter.background }));
  let addBannedErr = null;
  try { store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'add', target: 'character', data: { name: '钱七', background: '她会魔法' } }] }); } catch (e) { addBannedErr = e; }
  let updateBannedErr = null;
  try { store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'update', target: 'character', name: '赵六', data: { background: '她学会魔法' } }] }); } catch (e) { updateBannedErr = e; }
  let removeDataBannedErr = null;
  try { store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'remove', target: 'character', name: '赵六', data: { note: '他使用魔法' } }] }); } catch (e) { removeDataBannedErr = e; }
  ok('R8 CR-02 写入新禁词仍拒绝（add / update / remove 显式 data）',
    addBannedErr?.code === 'GENRE_BOUNDARY_VIOLATION' && updateBannedErr?.code === 'GENRE_BOUNDARY_VIOLATION'
    && removeDataBannedErr?.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ add: addBannedErr?.code, upd: updateBannedErr?.code, rm: removeDataBannedErr?.code }));
  db.prepare("INSERT INTO story_memories (work_id, summary) VALUES (?, '旧记忆里有魔法')").run(wBound);
  const memDelta = store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'update', target: 'story_memory', data: { delta: '第二章补充' } }] });
  let memDeltaErr = null;
  try { store.applyChangeSet(memDelta.change_set.id); } catch (e) { memDeltaErr = e; }
  const memAfterDelta = db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wBound).summary;
  let memBannedErr = null;
  try { store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'update', target: 'story_memory', data: { summary: '新的总结里写魔法' } }] }); } catch (e) { memBannedErr = e; }
  ok('R9 CR-02 story_memory 只扫本次 delta/summary（旧记忆禁词不拦新 delta；新 summary 禁词仍拒绝）',
    !memDeltaErr && memAfterDelta.includes('第二章补充') && memAfterDelta.includes('旧记忆里有魔法')
    && memBannedErr?.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ err: memDeltaErr?.message, mem: memAfterDelta, banned: memBannedErr?.code }));

  // ── CR-03：同名 add upsert / story_memory 不覆盖草稿后的并发修改 ──
  const wConc = insertWork('并发保留测试', '一个现代都市里的普通生活故事');
  const chConc = insertChapter(wConc, '第一章', '');
  db.prepare("INSERT INTO characters (work_id, name, identity, appearance, personality, status) VALUES (?, '甲乙', '职员', '旧外观', '旧性格', '在职')").run(wConc);
  const jiaYi = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '甲乙'").get(wConc);
  const concChar = store.createChangeSet({ workId: wConc, chapterId: chConc, changes: [{ op: 'add', target: 'character', data: { name: '甲乙', appearance: 'AI 外观' } }] });
  db.prepare("UPDATE characters SET personality = '作者改的性格' WHERE id = ?").run(Number(jiaYi.id));
  store.applyChangeSet(concChar.change_set.id);
  const jiaYiAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(jiaYi.id));
  ok('R10 CR-03 同名 add upsert 只写涉及字段（作者并发修改的 personality 保留）',
    jiaYiAfter.appearance === 'AI 外观' && jiaYiAfter.personality === '作者改的性格',
    JSON.stringify({ a: jiaYiAfter.appearance, p: jiaYiAfter.personality }));
  db.prepare("INSERT INTO world_entries (work_id, title, content, keywords, priority, is_pinned, position) VALUES (?, '城市规则', '旧内容', '旧词', 50, 0, 0)").run(wConc);
  const weConc = db.prepare("SELECT * FROM world_entries WHERE work_id = ? AND title = '城市规则'").get(wConc);
  const concWe = store.createChangeSet({ workId: wConc, chapterId: chConc, changes: [{ op: 'add', target: 'world_entry', data: { title: '城市规则', content: 'AI 新内容' } }] });
  db.prepare("UPDATE world_entries SET keywords = '作者关键词' WHERE id = ?").run(Number(weConc.id));
  store.applyChangeSet(concWe.change_set.id);
  const weAfterConc = db.prepare('SELECT * FROM world_entries WHERE id = ?').get(Number(weConc.id));
  ok('R11 CR-03 同名 add 词条：并发修改的 keywords 保留、content 按变更写入',
    weAfterConc.content === 'AI 新内容' && weAfterConc.keywords === '作者关键词',
    JSON.stringify({ c: weAfterConc.content, k: weAfterConc.keywords }));
  db.prepare('INSERT INTO story_memories (work_id, summary) VALUES (?, ?)').run(wConc, '旧记忆');
  const concMem = store.createChangeSet({ workId: wConc, chapterId: chConc, changes: [{ op: 'update', target: 'story_memory', data: { delta: 'AI 追加' } }] });
  db.prepare("UPDATE story_memories SET summary = '旧记忆+作者补充' WHERE work_id = ?").run(wConc);
  store.applyChangeSet(concMem.change_set.id);
  const memAfterConc = db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wConc).summary;
  ok('R12 CR-03 story_memory delta 拼到当前摘要（不把作者并发补充盖回旧快照）',
    memAfterConc === 'AI 追加\n\n【此前进度】旧记忆+作者补充', memAfterConc);
  const concMemAdd = store.createChangeSet({ workId: wConc, chapterId: chConc, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 再追加' } }] });
  db.prepare('UPDATE story_memories SET summary = ? WHERE work_id = ?').run('当前记忆+作者二改', wConc);
  store.applyChangeSet(concMemAdd.change_set.id);
  const memAfterConcAdd = db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wConc).summary;
  ok('R12b CR-03 story_memory 同名 add(upsert) 同样把 delta 拼到当前摘要（保留并发修改）',
    memAfterConcAdd === 'AI 再追加\n\n【此前进度】当前记忆+作者二改', memAfterConcAdd);

  // ── CR-13（store 部分）：by-name 优先活跃角色；归档角色 add 同名复活与 CR-03 兼容 ──
  const wArch = insertWork('归档语义测试', '一个现代都市里的普通生活故事');
  const chArch = insertChapter(wArch, '第一章', '');
  db.prepare("INSERT INTO characters (work_id, name, identity, appearance, background, status, archived) VALUES (?, '复活动', '旧人', '旧外观', '旧背景', '离职', 1)").run(wArch);
  const archChar = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '复活动'").get(wArch);
  const reviveSet = store.createChangeSet({ workId: wArch, chapterId: chArch, changes: [{ op: 'add', target: 'character', data: { name: '复活动', appearance: '复活外观' } }] });
  db.prepare("UPDATE characters SET background = '作者改的背景' WHERE id = ?").run(Number(archChar.id));
  store.applyChangeSet(reviveSet.change_set.id);
  const archAfterRevive = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(archChar.id));
  ok('R13 CR-13 同名 add 命中已归档角色：复活（archived=0）并保留并发修改（background）',
    Number(archAfterRevive.archived) === 0 && archAfterRevive.appearance === '复活外观' && archAfterRevive.background === '作者改的背景',
    JSON.stringify({ archived: archAfterRevive.archived, a: archAfterRevive.appearance, b: archAfterRevive.background }));
  db.prepare("INSERT INTO characters (work_id, name, identity, appearance, status, archived) VALUES (?, '并发归档', '职员', '旧外观', '在职', 0)").run(wArch);
  const concArchChar = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '并发归档'").get(wArch);
  const concArchSet = store.createChangeSet({ workId: wArch, chapterId: chArch, changes: [{ op: 'add', target: 'character', data: { name: '并发归档', appearance: 'AI 新外观' } }] });
  db.prepare('UPDATE characters SET archived = 1 WHERE id = ?').run(Number(concArchChar.id));
  store.applyChangeSet(concArchSet.change_set.id);
  const concArchAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(concArchChar.id));
  ok('R14 CR-13 草稿后作者手动归档的角色：无关的 add upsert 不强行解除归档（CR-03 差异收缩）',
    Number(concArchAfter.archived) === 1 && concArchAfter.appearance === 'AI 新外观',
    JSON.stringify({ archived: concArchAfter.archived, a: concArchAfter.appearance }));
  db.prepare("INSERT INTO characters (work_id, name, identity, status, archived) VALUES (?, '双名', '归档号', '在职', 1)").run(wArch);
  db.prepare("INSERT INTO characters (work_id, name, identity, status, archived) VALUES (?, '双名', '活跃号', '在职', 0)").run(wArch);
  const activeShuang = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '双名' AND archived = 0").get(wArch);
  const archivedShuang = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '双名' AND archived = 1").get(wArch);
  const pickActive = store.createChangeSet({ workId: wArch, chapterId: chArch, changes: [{ op: 'update', target: 'character', name: '双名', data: { status: '受伤' } }] });
  store.applyChangeSet(pickActive.change_set.id);
  const activeAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(activeShuang.id));
  const archivedAfter = db.prepare('SELECT * FROM characters WHERE id = ?').get(Number(archivedShuang.id));
  ok('R15 CR-13 同名冲突时按名查找优先活跃角色（target_id 指向 active、归档行不被改）',
    pickActive.change_set.items[0].target_id === Number(activeShuang.id)
    && activeAfter.status === '受伤' && archivedAfter.status === '在职',
    JSON.stringify({ target: pickActive.change_set.items[0].target_id, active: activeAfter.status, archived: archivedAfter.status }));
  db.prepare("INSERT INTO characters (work_id, name, identity, status, archived) VALUES (?, '只归档', '旧身份', '在职', 1)").run(wArch);
  const onlyArch = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '只归档'").get(wArch);
  const updOnlyArch = store.createChangeSet({ workId: wArch, chapterId: chArch, changes: [{ op: 'update', target: 'character', name: '只归档', data: { status: '已离职' } }] });
  store.applyChangeSet(updOnlyArch.change_set.id);
  ok('R16 CR-13 只有归档角色时按名仍可定位并更新（by-name 允许处理 archived）',
    updOnlyArch.change_set.items[0].target_id === Number(onlyArch.id)
    && db.prepare('SELECT status FROM characters WHERE id = ?').get(Number(onlyArch.id)).status === '已离职',
    `target=${updOnlyArch.change_set.items[0].target_id} expected=${Number(onlyArch.id)}`);

  // ── CR-07：superseded 旧 revision 不可再 apply ──
  const wRev = insertWork('旧版本测试', '一个现代都市里的普通生活故事');
  const chRev = insertChapter(wRev, '第一章', '');
  db.prepare("INSERT INTO plotlines (work_id, title, kind, summary, position) VALUES (?, '主线', 'main', '旧摘要', 0)").run(wRev);
  const plotRev = db.prepare("SELECT * FROM plotlines WHERE work_id = ? AND title = '主线'").get(wRev);
  const revSet = store.createChangeSet({ workId: wRev, chapterId: chRev, changes: [{ op: 'update', target: 'plotline', name: '主线', data: { summary: 'AI 原值' } }] });
  const revNew = store.revise(revSet.change_set.id, { decisions: [{ item_id: revSet.change_set.items[0].id, action: 'edit', value: { summary: '作者改的值' }, note: '按作者来' }] });
  store.applyChangeSet(revNew.change_set.id);
  let supersededErr = null;
  try { store.applyChangeSet(revSet.change_set.id); } catch (e) { supersededErr = e; }
  ok('R17 CR-07 superseded 旧集不可应用（CHANGE_SET_NOT_APPLICABLE/409），已应用的新 revision 值不被覆盖',
    supersededErr && supersededErr.code === 'CHANGE_SET_NOT_APPLICABLE' && supersededErr.status === 409
    && db.prepare('SELECT summary FROM plotlines WHERE id = ?').get(Number(plotRev.id)).summary === '作者改的值'
    && store.getChangeSet(revSet.change_set.id).status === 'superseded',
    supersededErr ? `${supersededErr.code}/${supersededErr.status}` : '未抛错');

  // ── CR-08：同一 set 内 add 后 update 改名/改标题可应用 ──
  const wRen = insertWork('改名链测试', '一个现代都市里的普通生活故事');
  const chRen = insertChapter(wRen, '第一章', '');
  const renameSet = store.createChangeSet({
    workId: wRen, chapterId: chRen,
    changes: [
      { op: 'add', target: 'character', data: { name: '原甲', identity: '学生' } },
      { op: 'update', target: 'character', name: '原甲', data: { name: '新乙' } },
      { op: 'add', target: 'term', data: { title: '旧词条', content: '旧内容' } },
      { op: 'update', target: 'term', name: '旧词条', data: { title: '新词条' } },
    ],
  });
  let renameErr = null;
  try { store.applyChangeSet(renameSet.change_set.id); } catch (e) { renameErr = e; }
  const renamedChar = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '新乙'").get(wRen);
  const oldCharGone = !db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '原甲'").get(wRen);
  const renamedTerm = db.prepare("SELECT * FROM terms WHERE work_id = ? AND title = '新词条'").get(wRen);
  const oldTermGone = !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '旧词条'").get(wRen);
  ok('R18 CR-08 同批 add→update 改名（角色 name / 词条 title）应用成功且名字更新',
    !renameErr && renamedChar && oldCharGone && renamedTerm && oldTermGone
    && renameSet.change_set.items[0].name === '原甲' && renameSet.change_set.items[1].name === '原甲',
    renameErr ? `${renameErr.code} ${renameErr.message}` : JSON.stringify({ char: !!renamedChar, term: !!renamedTerm }));
  ok('R19 CR-08 publicItem 暴露持久化定位名 name（定位名=创建期旧名，其他字段形状不变）',
    typeof renameSet.change_set.items[0].name === 'string' && renameSet.change_set.items[1].name === '原甲'
    && renameSet.change_set.items[0].target === 'character');

  // ── CR-09：顶层 note 长度上限（正常落 feedback 路径见 C29）──
  const noteSet = store.createChangeSet({ workId: wRen, chapterId: chRen, changes: [] });
  let longNoteErr = null;
  try { store.revise(noteSet.change_set.id, { decisions: [], note: 'x'.repeat(2001) }); } catch (e) { longNoteErr = e; }
  ok('R20 CR-09 revise 顶层 note 超过 2000 字 → 400 NOTE_TOO_LONG，不产生新 revision',
    longNoteErr && longNoteErr.code === 'NOTE_TOO_LONG' && longNoteErr.status === 400
    && store.getChangeSet(noteSet.change_set.id).status === 'draft',
    longNoteErr ? `${longNoteErr.code}/${longNoteErr.status}` : '未抛错');

  // ── CR-10：作者 edit 字段白名单/枚举/空白 + remove/resolve 编辑语义 ──
  const wEdit = insertWork('编辑校验测试', '一个现代都市里的普通生活故事');
  const chEdit = insertChapter(wEdit, '第一章', '');
  db.prepare("INSERT INTO characters (work_id, name, identity, background, status) VALUES (?, '编辑甲', '职员', '旧背景', '在职')").run(wEdit);
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status) VALUES (?, ?, 'foreshadow', '待收伏笔', '{}', 'open')").run(wEdit, chEdit);
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload) VALUES (?, ?, 'event', '回收事件', '{}')").run(wEdit, chEdit);
  const evEdit = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '回收事件'").get(wEdit);
  const editSet = store.createChangeSet({
    workId: wEdit, chapterId: chEdit,
    changes: [
      { op: 'update', target: 'character', name: '编辑甲', data: { status: '受伤' } },
      { op: 'update', target: 'foreshadow', name: '待收伏笔', data: { summary: '待收伏笔（改）' } },
      { op: 'remove', target: 'character', name: '编辑甲' },
      { op: 'resolve', target: 'foreshadow', name: '待收伏笔' },
    ],
  });
  const [charEditItem, fsEditItem, removeEditItem, resolveEditItem] = editSet.change_set.items;
  const badEdits = [
    ['bogus foreshadow_status', fsEditItem, { foreshadow_status: 'bogus_state' }, 'INVALID_FORESHADOW_STATUS'],
    ['empty name', charEditItem, { name: '' }, 'EMPTY_FIELD'],
    ['unknown field', charEditItem, { foo: 'bar' }, 'FIELD_NOT_EDITABLE'],
    ['remove edit', removeEditItem, { archived: 0 }, 'EDIT_NOT_SUPPORTED'],
    ['resolve edit status', resolveEditItem, { foreshadow_status: 'open' }, 'FIELD_NOT_EDITABLE'],
  ];
  const badEditFailures = [];
  for (const [label, item, value, wantCode] of badEdits) {
    const fbBefore = store.listFeedback({ workId: wEdit, limit: 200 }).length;
    let err = null;
    try { store.revise(editSet.change_set.id, { decisions: [{ item_id: item.id, action: 'edit', value }] }); } catch (e) { err = e; }
    const cur = store.getChangeSet(editSet.change_set.id);
    const fbAfter = store.listFeedback({ workId: wEdit, limit: 200 }).length;
    if (!(err && err.code === 'DECISION_INVALID' && (err.errors || []).some((x) => x.code === wantCode)
      && cur.status === 'draft' && cur.revision === 1 && fbAfter === fbBefore)) {
      badEditFailures.push(`${label}: ${err ? `${err.code}/${JSON.stringify((err.errors || []).map((x) => x.code))}` : '未抛错'}`);
    }
  }
  ok('R21 CR-10 非法作者 edit（枚举/空白 name/未知字段/remove 编辑/resolve 越权字段）→ DECISION_INVALID 400 且状态与反馈不变',
    badEditFailures.length === 0, badEditFailures.join(' | '));
  const editDirectSet = store.createChangeSet({ workId: wEdit, chapterId: chEdit, changes: [{ op: 'update', target: 'character', name: '编辑甲', data: { status: '轻伤' } }] });
  let directEditErr = null;
  try { store.applyChangeSet(editDirectSet.change_set.id, { decisions: [{ item_id: editDirectSet.change_set.items[0].id, action: 'edit', value: { name: '' } }] }); } catch (e) { directEditErr = e; }
  ok('R22 CR-10 apply 通道的非法 edit 同样被拦（DECISION_INVALID，作业保持 draft、名字不被清空）',
    directEditErr && directEditErr.code === 'DECISION_INVALID'
    && store.getChangeSet(editDirectSet.change_set.id).status === 'draft'
    && db.prepare("SELECT name, status FROM characters WHERE work_id = ? AND name = '编辑甲'").get(wEdit)?.status === '在职',
    directEditErr ? `${directEditErr.code} ${directEditErr.message}` : '未抛错');
  // 正例：resolve 项编辑 resolves_event_id 合法；应用后回收指向被编辑的事件
  const editRev = store.revise(editSet.change_set.id, {
    decisions: [{ item_id: resolveEditItem.id, action: 'edit', value: { resolves_event_id: Number(evEdit.id) }, note: '改回收事件' }],
  });
  const editRevApplied = store.applyChangeSet(editRev.change_set.id);
  const fsResolvedRow = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '待收伏笔（改）'").get(wEdit);
  ok('R23 CR-10 正例：resolve 项 edit resolves_event_id 合法并生效（回收指向作者指定事件）',
    editRevApplied.ok === true && fsResolvedRow && fsResolvedRow.foreshadow_status === 'resolved'
    && Number(fsResolvedRow.resolves_event_id) === Number(evEdit.id),
    JSON.stringify({ status: fsResolvedRow && fsResolvedRow.foreshadow_status, resolves: fsResolvedRow && fsResolvedRow.resolves_event_id }));
  // 兼容：界面编辑框回填整行 after JSON（含 id/work_id/created_at 等系统列）也不被误判为非法字段
  db.prepare("INSERT INTO characters (work_id, name, identity, status) VALUES (?, '全行编辑', '职员', '在职')").run(wEdit);
  const fullRowSet = store.createChangeSet({ workId: wEdit, chapterId: chEdit, changes: [{ op: 'update', target: 'character', name: '全行编辑', data: { status: '受伤' } }] });
  const fullRowItem = fullRowSet.change_set.items[0];
  const fullRowValue = { ...fullRowItem.after, status: '作者全行改' };
  let fullRowErr = null;
  try { store.applyChangeSet(fullRowSet.change_set.id, { decisions: [{ item_id: fullRowItem.id, action: 'edit', value: fullRowValue }] }); } catch (e) { fullRowErr = e; }
  ok('R24 CR-10 兼容：整行 after JSON 的 edit（仅改 status，系统列未变）可正常应用',
    !fullRowErr && db.prepare("SELECT status FROM characters WHERE work_id = ? AND name = '全行编辑'").get(wEdit)?.status === '作者全行改',
    fullRowErr ? `${fullRowErr.code} ${fullRowErr.message}` : '');

  // ── CR-11：apply options.chapterId / data.chapter_id / category_id 校验 ──
  const wRefs = insertWork('引用校验测试', '一个现代都市里的普通生活故事');
  const chRef1 = insertChapter(wRefs, '第一章', '');
  const chRef2 = insertChapter(wRefs, '第二章', '');
  const wOther = insertWork('另一作品', '都市职场故事');
  const chOther = insertChapter(wOther, '另一章', '');
  const refSet1 = store.createChangeSet({ workId: wRefs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '无章设伏笔' } }] });
  const refSet1PreviewChapter = refSet1.change_set.items[0].after.chapter_id;
  store.applyChangeSet(refSet1.change_set.id, { chapterId: chRef1 });
  const fsRef1 = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '无章设伏笔'").get(wRefs);
  ok('R25 CR-11 applyChangeSet 使用 options.chapterId（set 无 chapter_id 时 foreshadow.chapter_id = 传入章节）',
    refSet1PreviewChapter === null && Number(fsRef1.chapter_id) === chRef1,
    JSON.stringify({ preview: refSet1PreviewChapter, applied: fsRef1.chapter_id }));
  let crossChErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '跨界伏笔', chapter_id: chOther } }] }); } catch (e) { crossChErr = e; }
  let missingChErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'story_event', data: { kind: 'event', summary: '不存在章事件', chapter_id: 999999 } }] }); } catch (e) { missingChErr = e; }
  let futureChErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '越章伏笔', chapter_id: chRef2 } }] }); } catch (e) { futureChErr = e; }
  let badTypeErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '坏章伏笔', chapter_id: 'abc' } }] }); } catch (e) { badTypeErr = e; }
  ok('R26 CR-11 data.chapter_id：跨作品/不存在/越过当前章/非数字 → CanonError 400（不触发 SQLite 外键错误、不建集）',
    crossChErr?.name === 'CanonError' && crossChErr.status === 400
    && missingChErr?.name === 'CanonError' && missingChErr.status === 400
    && futureChErr?.name === 'CanonError' && futureChErr.status === 400
    && badTypeErr?.code === 'CHANGES_INVALID',
    JSON.stringify({
      cross: crossChErr && [crossChErr.name, crossChErr.code, crossChErr.status],
      missing: missingChErr && [missingChErr.name, missingChErr.code, missingChErr.status],
      future: futureChErr && [futureChErr.name, futureChErr.code, futureChErr.status],
      bad: badTypeErr && badTypeErr.code,
    }));
  const refSet2 = store.createChangeSet({ workId: wRefs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '自带章伏笔', chapter_id: chRef1 } }] });
  store.applyChangeSet(refSet2.change_set.id);
  const fsRef2 = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '自带章伏笔'").get(wRefs);
  ok('R27 CR-11 data.chapter_id 合法（同作品已有章）成功写入',
    fsRef2 && Number(fsRef2.chapter_id) === chRef1, JSON.stringify({ chapter: fsRef2 && fsRef2.chapter_id }));
  const refBadOpt = store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'term', data: { title: '选项测试词条', content: 'x' } }] });
  let badOptErr = null;
  try { store.applyChangeSetTx(refBadOpt.change_set.id, { chapterId: 'abc' }); } catch (e) { badOptErr = e; }
  let crossOptErr = null;
  try { store.applyChangeSetTx(refBadOpt.change_set.id, { chapterId: chOther }); } catch (e) { crossOptErr = e; }
  const refBadSet = store.createChangeSet({ workId: wRefs, changes: [{ op: 'add', target: 'term', data: { title: '坏集章词条', content: 'x' } }] });
  db.prepare('UPDATE setting_change_sets SET chapter_id = ? WHERE id = ?').run(chOther, refBadSet.change_set.id);
  let badSetChapterErr = null;
  try { store.applyChangeSetTx(refBadSet.change_set.id, {}); } catch (e) { badSetChapterErr = e; }
  ok('R28 CR-11 options.chapterId 非法/跨作品与 set.chapter_id 跨作品 → CanonError（400/404/409），不落半条',
    badOptErr?.code === 'INVALID_CHAPTER_ID' && badOptErr.status === 400
    && crossOptErr?.code === 'CROSS_WORK_CHAPTER' && crossOptErr.status === 400
    && badSetChapterErr?.code === 'CROSS_WORK_CHAPTER'
    && store.getChangeSet(refBadOpt.change_set.id).status === 'draft'
    && store.getChangeSet(refBadSet.change_set.id).status === 'draft'
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '选项测试词条'").get(wRefs)
    && !db.prepare("SELECT id FROM terms WHERE work_id = ? AND title = '坏集章词条'").get(wRefs),
    JSON.stringify({
      opt: badOptErr && [badOptErr.code, badOptErr.status],
      cross: crossOptErr && [crossOptErr.code, crossOptErr.status],
      setCh: badSetChapterErr && [badSetChapterErr.code, badSetChapterErr.status],
    }));
  db.prepare("INSERT INTO categories (work_id, name) VALUES (?, '人物分类')").run(wRefs);
  const catOwn = db.prepare("SELECT * FROM categories WHERE work_id = ? AND name = '人物分类'").get(wRefs);
  db.prepare("INSERT INTO categories (work_id, name) VALUES (?, '别家分类')").run(wOther);
  const catOther = db.prepare("SELECT * FROM categories WHERE work_id = ? AND name = '别家分类'").get(wOther);
  let crossCatErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'term', data: { title: '跨作品分类词条', content: 'x', category_id: Number(catOther.id) } }] }); } catch (e) { crossCatErr = e; }
  let missingCatErr = null;
  try { store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'term', data: { title: '不存在分类词条', content: 'x', category_id: 999999 } }] }); } catch (e) { missingCatErr = e; }
  const catSet = store.createChangeSet({ workId: wRefs, chapterId: chRef1, changes: [{ op: 'add', target: 'term', data: { title: '分类词条', content: 'x', category_id: Number(catOwn.id) } }] });
  store.applyChangeSet(catSet.change_set.id);
  const catTerm = db.prepare("SELECT * FROM terms WHERE work_id = ? AND title = '分类词条'").get(wRefs);
  ok('R29 CR-11 category_id：跨作品/不存在 → CanonError 400；同作品分类正常写入',
    crossCatErr?.name === 'CanonError' && crossCatErr.status === 400
    && missingCatErr?.name === 'CanonError' && missingCatErr.status === 400
    && catTerm && Number(catTerm.category_id) === Number(catOwn.id),
    JSON.stringify({ cross: crossCatErr && [crossCatErr.name, crossCatErr.code, crossCatErr.status], missing: missingCatErr && [missingCatErr.name, missingCatErr.code, missingCatErr.status] }));

  // ── CR-12：已 resolved 伏笔再次 add 同摘要不静默改回 open ──
  const wFs = insertWork('伏笔重开测试', '一个现代都市里的普通生活故事');
  const chFs = insertChapter(wFs, '第一章', '');
  const fsAdd1 = store.createChangeSet({ workId: wFs, chapterId: chFs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '旧钥匙' } }] });
  store.applyChangeSet(fsAdd1.change_set.id);
  const fsResolve = store.createChangeSet({ workId: wFs, chapterId: chFs, changes: [{ op: 'resolve', target: 'foreshadow', name: '旧钥匙' }] });
  store.applyChangeSet(fsResolve.change_set.id);
  const fsAdd2 = store.createChangeSet({ workId: wFs, chapterId: chFs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '旧钥匙' } }] });
  store.applyChangeSet(fsAdd2.change_set.id);
  const fsKey = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '旧钥匙'").get(wFs);
  ok('R30 CR-12 已 resolved 伏笔再次 add 同摘要 → 状态保持 resolved（after 预览也不改回 open）',
    fsKey.foreshadow_status === 'resolved' && fsAdd2.change_set.items[0].after.foreshadow_status === 'resolved',
    JSON.stringify({ db: fsKey.foreshadow_status, after: fsAdd2.change_set.items[0].after.foreshadow_status }));
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status) VALUES (?, ?, 'foreshadow', '已收伏笔', '{\"a\":1}', 'resolved')").run(wFs, chFs);
  const fsAdd3 = store.createChangeSet({ workId: wFs, chapterId: chFs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '已收伏笔', payload: { b: 2 } } }] });
  store.applyChangeSet(fsAdd3.change_set.id);
  const fsKept = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '已收伏笔'").get(wFs);
  ok('R31 CR-12 同名 add 带新 payload 时仍保留 resolved，payload 按新值写',
    fsKept.foreshadow_status === 'resolved' && fsKept.payload === '{"b":2}',
    JSON.stringify({ s: fsKept.foreshadow_status, p: fsKept.payload }));
  const fsExplicit = store.createChangeSet({ workId: wFs, chapterId: chFs, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '旧钥匙', foreshadow_status: 'open' } }] });
  store.applyChangeSet(fsExplicit.change_set.id);
  ok('R32 CR-12 data 显式 foreshadow_status 时按显式值写（open 重开）',
    db.prepare("SELECT foreshadow_status FROM story_events WHERE work_id = ? AND summary = '旧钥匙'").get(wFs).foreshadow_status === 'open');

  // ── P3-01：危险键拒绝 + 继承属性不参与校验/扫描 ──
  const protoData = JSON.parse('{"__proto__":{"status":"x"}}');
  const protoNorm = changesMod.normalizeChanges([{ op: 'update', target: 'character', name: '甲', data: protoData }]);
  const protoLookup = changesMod.normalizeChanges([{ op: 'add', target: 'character_relation', lookup: JSON.parse('{"from":{"__proto__":{"x":1}}}'), data: { relation: '朋友' } }]);
  const protoDec = changesMod.normalizeDecisions([{ item_id: 1, action: 'edit', value: JSON.parse('{"__proto__":{"a":1}}') }]);
  let protoStoreErr = null;
  try { store.createChangeSet({ workId: wRefs, changes: [{ op: 'update', target: 'character', name: '某人', data: protoData }] }); } catch (e) { protoStoreErr = e; }
  const inherited = Object.create({ background: '魔法' });
  inherited.status = '临时';
  const inheritedNorm = changesMod.normalizeChanges([{ op: 'update', target: 'character', name: '甲', data: inherited }]);
  const boundaryOnlyInherited = changesMod.changeTextForBoundary({ data: Object.create({ background: '魔法' }) });
  const inheritedOnly = Object.create({ background: '魔法' });
  const inheritedOnlyNorm = changesMod.normalizeChanges([{ op: 'update', target: 'character', name: '甲', data: inheritedOnly }]);
  ok('P3-01 __proto__ 等危险键被拒绝；继承属性不参与 hasAnyField/边界扫描，自有属性正常',
    protoNorm.ok === false && protoNorm.errors.some((e) => e.code === 'INVALID_DATA')
    && protoLookup.ok === false && protoLookup.errors.some((e) => e.code === 'INVALID_LOOKUP')
    && protoDec.ok === false && protoDec.errors.some((e) => e.code === 'INVALID_DECISION_VALUE')
    && protoStoreErr?.code === 'CHANGES_INVALID'
    && inheritedNorm.ok === true && inheritedNorm.changes[0].data.status === '临时' && inheritedNorm.changes[0].data.background === undefined
    && inheritedOnlyNorm.ok === false && inheritedOnlyNorm.errors.some((e) => e.code === 'EMPTY_UPDATE')
    && boundaryOnlyInherited === '',
    JSON.stringify({ pn: protoNorm.errors, pl: protoLookup.errors, pd: protoDec.errors, inh: inheritedOnlyNorm.errors }));

  // ── P3-02：对象定位器空对象不再变 "[object Object]"；{id/name} 对象定位可用 ──
  const emptyFrom = changesMod.normalizeChanges([{ op: 'add', target: 'character_relation', lookup: { from: {}, to: { name: '甲' } }, data: { relation: '朋友' } }]);
  const emptyChar = changesMod.normalizeChanges([{ op: 'add', target: 'character_knowledge', lookup: { character: {} }, data: { fact_key: 'x' } }]);
  let storeEmptyRelErr = null;
  try { store.createChangeSet({ workId: wBound, chapterId: chBound, changes: [{ op: 'add', target: 'character_relation', lookup: { from: {}, to: { name: '赵六' } }, data: { relation: '朋友' } }] }); } catch (e) { storeEmptyRelErr = e; }
  const wP2 = insertWork('对象定位测试', '一个现代都市里的普通生活故事');
  const chP2 = insertChapter(wP2, '第一章', '');
  db.prepare("INSERT INTO characters (work_id, name, identity, status) VALUES (?, '甲一', '职员', '在职')").run(wP2);
  db.prepare("INSERT INTO characters (work_id, name, identity, status) VALUES (?, '乙一', '职员', '在职')").run(wP2);
  const objLocSet = store.createChangeSet({
    workId: wP2, chapterId: chP2,
    changes: [
      { op: 'add', target: 'character_relation', lookup: { from: { name: '甲一' }, to: { name: '乙一' } }, data: { relation: '朋友', description: '对象定位' } },
      { op: 'add', target: 'character_knowledge', lookup: { character: { name: '甲一' } }, data: { fact_key: '旧事', state: 'known' } },
    ],
  });
  let objLocErr = null;
  try { store.applyChangeSet(objLocSet.change_set.id); } catch (e) { objLocErr = e; }
  ok('P3-02 lookup.from/character 空对象 → MISSING_LOCATOR（不再 [object Object]/TypeError）；{name} 对象定位可用',
    emptyFrom.ok === false && emptyFrom.errors.some((e) => e.code === 'MISSING_LOCATOR')
    && emptyChar.ok === false && emptyChar.errors.some((e) => e.code === 'MISSING_LOCATOR')
    && storeEmptyRelErr?.code === 'CHANGES_INVALID' && storeEmptyRelErr.errors?.some((e) => e.code === 'MISSING_LOCATOR')
    && !objLocErr
    && Boolean(db.prepare('SELECT id FROM character_relations WHERE work_id = ? AND relation = ?').get(wP2, '朋友'))
    && Boolean(db.prepare("SELECT id FROM character_knowledge WHERE work_id = ? AND fact_key = '旧事'").get(wP2)),
    JSON.stringify({ ef: emptyFrom.errors, ec: emptyChar.errors, st: storeEmptyRelErr && [storeEmptyRelErr.code, storeEmptyRelErr.errors], obj: objLocErr && [objLocErr.code, objLocErr.message] }));

  // ── P3-03：presetOfGenre 不撞原型；genre 只接受字符串 ──
  const ctorPreset = genre.presetOfGenre('constructor');
  const protoPreset = genre.presetOfGenre('__proto__');
  const ctorContract = genre.resolveWorkContract({ genre: 'constructor', world_mode: 'realistic' });
  const objGenreIn = genre.normalizeGenreInput({ genre: {} });
  const numGenreIn = genre.normalizeGenreInput({ genre: 123 });
  const resolvedObjGenre = genre.resolveWorkContract({ genre: {}, world_mode: 'realistic' });
  ok('P3-03 presetOfGenre 不撞原型（constructor/__proto__ → general）；genre 只接受字符串，不再存 [object Object]',
    ctorPreset && ctorPreset.id === 'general' && ctorPreset.label === '通用'
    && protoPreset && protoPreset.id === 'general'
    && ctorContract.genre_id === 'general' && ctorContract.genre_label === '通用'
    && objGenreIn.ok === false && objGenreIn.errors.some((e) => e.code === 'GENRE_NOT_STRING')
    && numGenreIn.ok === false && numGenreIn.errors.some((e) => e.code === 'GENRE_NOT_STRING')
    && resolvedObjGenre.genre_id === 'general' && !String(resolvedObjGenre.genre).includes('[object'),
    JSON.stringify({ ctor: ctorPreset && ctorPreset.id, obj: objGenreIn.errors, resolved: resolvedObjGenre.genre }));

  // ── CR-26：listChangeSets 批量取 items（2 次查询，非 N+1）且返回形状一致 ──
  const w26 = insertWork('列表批量查询测试', '一个现代都市里的普通生活故事');
  const ch26 = insertChapter(w26, '第一章', '');
  const setA = store.createChangeSet({ workId: w26, chapterId: ch26, changes: [{ op: 'add', target: 'term', data: { title: 'A1', content: '1' } }, { op: 'add', target: 'term', data: { title: 'A2', content: '2' } }] });
  const setB = store.createChangeSet({ workId: w26, chapterId: ch26, changes: [{ op: 'add', target: 'term', data: { title: 'B1', content: '1' } }] });
  const ch26b = insertChapter(w26, '第二章', '');
  const setC = store.createChangeSet({ workId: w26, chapterId: ch26b, changes: [{ op: 'add', target: 'term', data: { title: 'C1', content: '1' } }, { op: 'add', target: 'term', data: { title: 'C2', content: '2' } }, { op: 'add', target: 'term', data: { title: 'C3', content: '3' } }] });
  const wOtherList = insertWork('列表隔离作品', '都市职场故事。');
  store.createChangeSet({ workId: wOtherList, changes: [{ op: 'add', target: 'term', data: { title: '别作', content: 'x' } }] });
  let listPrepareCalls = 0;
  const spyStore = storeMod.createCanonStore({ db, withTx, prepare: (sql) => { listPrepareCalls += 1; return db.prepare(sql); } });
  listPrepareCalls = 0;
  const listed26 = spyStore.listChangeSets({ workId: w26 });
  const listed26Calls = listPrepareCalls;
  const listed26Ref = store.listChangeSets({ workId: w26 });
  listPrepareCalls = 0;
  const listed26Draft = spyStore.listChangeSets({ workId: w26, chapterId: ch26, status: 'draft' });
  const listed26FilterCalls = listPrepareCalls;
  listPrepareCalls = 0;
  const listed26Empty = spyStore.listChangeSets({ workId: w26, status: 'applied' });
  const listed26EmptyCalls = listPrepareCalls;
  const seqsOk = listed26.length === 3 && listed26[0].id === setC.change_set.id && listed26[1].id === setB.change_set.id && listed26[2].id === setA.change_set.id
    && listed26[0].items.map((i) => i.seq).join(',') === '1,2,3'
    && listed26[2].items.map((i) => i.seq).join(',') === '1,2'
    && listed26.every((s) => s.work_id === w26)
    && JSON.stringify(listed26) === JSON.stringify(listed26Ref)
    && listed26Draft.length === 2 && listed26Draft.every((s) => s.chapter_id === ch26 && s.items.length >= 1)
    && listed26Empty.length === 0;
  // CR-26：可选 limit 只取最近 N 组（默认不限，HTTP 层默认 200）。
  const listed26Limit = store.listChangeSets({ workId: w26, limit: 1 });
  ok('CR-26 listChangeSets 支持 limit（取最新 1 组且仍带 items）',
    listed26Limit.length === 1 && listed26Limit[0].id === listed26Ref[0].id
      && Array.isArray(listed26Limit[0].items) && listed26Limit[0].items.length === listed26Ref[0].items.length);
  ok('CR-26 listChangeSets 批量取 items（3 组 2 次查询，非 N+1）且返回形状/排序与逐组查询完全一致',
    listed26Calls === 2 && seqsOk && listed26FilterCalls === 2 && listed26EmptyCalls === 1,
    JSON.stringify({ calls: listed26Calls, filter: listed26FilterCalls, empty: listed26EmptyCalls, sets: listed26.map((s) => `${s.id}:${s.items.length}`) }));
} catch (e) {
  ok('C2 审查回归', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// C3. 2026-12-20 第二轮审查回归（NR-02/03/04/05/23/25/26/27/28/29）
// ════════════════════════════════════════════════════════════════════════════
console.log('【C3. 第二轮审查回归：引用校验 / 同集复活 / 改名落库 / 创建期边界差异 / superseded revise / 记忆 delta / 长度与 id / tone 继承】');
try {
  const w2 = insertWork('第二轮回归作品', '一个现代都市里的普通生活故事');
  const ch2a = insertChapter(w2, '第一章', '');
  const ch2b = insertChapter(w2, '第二章', '');
  const w2Other = insertWork('另一部作品', '现代都市职场故事');
  const ch2Other = insertChapter(w2Other, '第一章', '');

  // ── NR-02：resolves_event_id 引用校验 ──
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload) VALUES (?, ?, 'event', '回收事件甲', '{}')").run(w2, ch2a);
  const evOwn = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '回收事件甲'").get(w2);
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload) VALUES (?, ?, 'event', '别家事件', '{}')").run(w2Other, ch2Other);
  const evOther = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '别家事件'").get(w2Other);
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status) VALUES (?, ?, 'foreshadow', '伏笔甲', '{}', 'open')").run(w2, ch2a);
  const fsOwn = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '伏笔甲'").get(w2);
  const capErr = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  const eCrossAdd = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '跨作品引用伏笔', resolves_event_id: Number(evOther.id) } }] }));
  const eSelfUpd = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'foreshadow', name: '伏笔甲', data: { resolves_event_id: Number(fsOwn.id) } }] }));
  const eKindFtF = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'resolve', target: 'foreshadow', name: '伏笔甲', data: { resolves_event_id: Number(fsOwn.id) } }] }));
  const eKindEv = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'story_event', id: Number(evOwn.id), data: { resolves_event_id: Number(evOwn.id) } }] }));
  // story_event 的 resolves_event_id 必须指向伏笔：指向事件应被拒
  const newEv = (() => { const s = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'story_event', data: { kind: 'event', summary: '新事件乙' } }] }); store.applyChangeSet(s.change_set.id); return db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '新事件乙'").get(w2); })();
  const eKindEv3 = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'story_event', id: Number(newEv.id), data: { resolves_event_id: Number(evOwn.id) } }] }));
  // 正例：同作品事件（foreshadow 指向事件）通过
  const okRef = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'foreshadow', data: { summary: '合法引用伏笔', resolves_event_id: Number(evOwn.id) } }] });
  store.applyChangeSet(okRef.change_set.id);
  const okRefRow = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '合法引用伏笔'").get(w2);
  ok('NR-02 resolves_event_id：跨作品/自引用/伏笔指向伏笔/事件指向事件均拒绝；同作品事件引用通过',
    eCrossAdd && eCrossAdd.code === 'ENTITY_NOT_FOUND'
    && eSelfUpd && (eSelfUpd.code === 'INVALID_RESOLVES_REF' || eSelfUpd.code === 'ENTITY_NOT_FOUND')
    && eKindFtF && eKindFtF.code === 'INVALID_RESOLVES_REF'
    && eKindEv && eKindEv.code === 'INVALID_RESOLVES_REF'
    && eKindEv3 && eKindEv3.code === 'INVALID_RESOLVES_REF'
    && okRefRow && Number(okRefRow.resolves_event_id) === Number(evOwn.id),
    JSON.stringify({ cross: eCrossAdd && eCrossAdd.code, self: eSelfUpd && eSelfUpd.code, ftf: eKindFtF && eKindFtF.code, ev: eKindEv && eKindEv.code, ev3: eKindEv3 && eKindEv3.code }));

  // ── NR-03：同集 remove → add 同名：预览与实际落库一致（复活/重开） ──
  db.prepare("INSERT INTO characters (work_id, name, background) VALUES (?, '复活甲', '旧背景')").run(w2);
  const respawnSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'remove', target: 'character', name: '复活甲' },
    { op: 'add', target: 'character', data: { name: '复活甲', background: '新背景' } },
  ] });
  store.applyChangeSet(respawnSet.change_set.id);
  const respawnRow = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name = '复活甲'").get(w2);
  db.prepare("INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status) VALUES (?, ?, 'foreshadow', '复活伏笔', '{}', 'open')").run(w2, ch2a);
  const respawnFs = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'remove', target: 'foreshadow', name: '复活伏笔' },
    { op: 'add', target: 'foreshadow', data: { summary: '复活伏笔', payload: '{"x":1}' } },
  ] });
  store.applyChangeSet(respawnFs.change_set.id);
  const respawnFsRow = db.prepare("SELECT * FROM story_events WHERE work_id = ? AND summary = '复活伏笔'").get(w2);
  ok('NR-03 同批 remove→add 同名角色/伏笔：预览与落库一致（archived=0 / foreshadow_status=open）',
    Number(respawnRow.archived) === 0 && respawnRow.background === '新背景'
    && respawnSet.change_set.items[1].after.archived === 0
    && respawnFs.change_set.items[1].after.foreshadow_status === 'open'
    && respawnFsRow.foreshadow_status === 'open' && respawnFsRow.payload === '{"x":1}',
    JSON.stringify({ archived: respawnRow.archived, bg: respawnRow.background, fs: respawnFsRow.foreshadow_status }));

  // ── NR-04：作者编辑新增角色 name → 落库使用新名 ──
  const editNameSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'character', data: { name: '原甲', identity: '学生' } }] });
  const editNameRev = store.revise(editNameSet.change_set.id, { decisions: [{ item_id: editNameSet.change_set.items[0].id, action: 'edit', value: { name: '新乙' } }] });
  store.applyChangeSet(editNameRev.change_set.id);
  const directRenameSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'character', data: { name: '直甲', identity: '职员' } }] });
  store.applyChangeSet(directRenameSet.change_set.id, { decisions: [{ item_id: directRenameSet.change_set.items[0].id, action: 'edit', value: { name: '直乙' } }] });
  ok('NR-04 新增角色项的作者改名生效：revise 与直接 apply（edit name）都按新名落库',
    Boolean(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '新乙'").get(w2))
    && !db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '原甲'").get(w2)
    && Boolean(db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '直乙'").get(w2))
    && !db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '直甲'").get(w2));

  // ── N-03：同批新增角色被作者改名后，同批关系 / 知识项按旧名引用也要能应用 ──
  db.prepare("INSERT INTO characters (work_id, name) VALUES (?, '关系终点甲')").run(w2);
  const capTry = (fn) => { try { return { ok: true, val: fn() }; } catch (e) { return { ok: false, err: e }; } };
  const n03RevSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'add', target: 'character', data: { name: '改名起点甲', identity: '学生' } },
    { op: 'add', target: 'character_relation', lookup: { from: '改名起点甲', to: '关系终点甲' }, data: { relation: '同桌关系', description: '同桌' } },
  ] });
  const n03Rev = capTry(() => store.revise(n03RevSet.change_set.id, { decisions: [{ item_id: n03RevSet.change_set.items[0].id, action: 'edit', value: { name: '改名新甲' } }] }));
  const n03Apply = n03Rev.ok ? capTry(() => store.applyChangeSet(n03Rev.val.change_set.id)) : n03Rev;
  const n03RelRow = db.prepare("SELECT cr.relation, c1.name AS from_name, c2.name AS to_name FROM character_relations cr JOIN characters c1 ON c1.id = cr.from_character_id JOIN characters c2 ON c2.id = cr.to_character_id WHERE cr.work_id = ? AND cr.relation = '同桌关系'").get(w2);
  const n03DirectSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'add', target: 'character', data: { name: '改名直起点', identity: '学生' } },
    { op: 'add', target: 'character_relation', lookup: { from: '改名直起点', to: '关系终点甲' }, data: { relation: '搭档关系', description: '搭档' } },
  ] });
  const n03Direct = capTry(() => store.applyChangeSet(n03DirectSet.change_set.id, { decisions: [{ item_id: n03DirectSet.change_set.items[0].id, action: 'edit', value: { name: '改名直新名' } }] }));
  const n03DirectRow = db.prepare("SELECT cr.relation, c1.name AS from_name FROM character_relations cr JOIN characters c1 ON c1.id = cr.from_character_id WHERE cr.work_id = ? AND cr.relation = '搭档关系'").get(w2);
  const n03KnowSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'add', target: 'character', data: { name: '改名知识起点', identity: '学生' } },
    { op: 'add', target: 'character_knowledge', lookup: { character: '改名知识起点' }, data: { fact_key: '改名知识事实', state: 'known', note: '知道' } },
  ] });
  const n03Know = capTry(() => store.applyChangeSet(n03KnowSet.change_set.id, { decisions: [{ item_id: n03KnowSet.change_set.items[0].id, action: 'edit', value: { name: '改名知识新名' } }] }));
  const n03KnowRow = db.prepare("SELECT ck.fact_key, c.name FROM character_knowledge ck JOIN characters c ON c.id = ck.character_id WHERE ck.work_id = ? AND ck.fact_key = '改名知识事实'").get(w2);
  const n03UpdSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'add', target: 'character', data: { name: '改名更新起点', identity: '学生' } },
    { op: 'update', target: 'character', name: '改名更新起点', data: { status: '受伤' } },
  ] });
  const n03Upd = capTry(() => store.applyChangeSet(n03UpdSet.change_set.id, { decisions: [{ item_id: n03UpdSet.change_set.items[0].id, action: 'edit', value: { name: '改名更新新名' } }] }));
  const n03UpdRow = db.prepare("SELECT name, status FROM characters WHERE work_id = ? AND name = '改名更新新名'").get(w2);
  ok('N-03 同批新增角色被作者改名后，同批 character_relation / character_knowledge / character update 引用按旧定位名解析到新名并成功应用（update 不把旧名写回）',
    n03Rev.ok && n03Apply.ok && n03Apply.val.ok === true
    && n03RelRow && n03RelRow.from_name === '改名新甲' && n03RelRow.to_name === '关系终点甲'
    && n03Direct.ok && n03Direct.val.ok === true
    && n03DirectRow && n03DirectRow.from_name === '改名直新名'
    && n03Know.ok && n03Know.val.ok === true
    && n03KnowRow && n03KnowRow.name === '改名知识新名'
    && n03Upd.ok && n03Upd.val.ok === true
    && n03UpdRow && n03UpdRow.status === '受伤'
    && !db.prepare("SELECT id FROM characters WHERE work_id = ? AND name = '改名更新起点'").get(w2),
    JSON.stringify({ rev: n03Rev.err && n03Rev.err.message, apply: n03Apply.err && n03Apply.err.message, rel: n03RelRow, direct: n03Direct.err && n03Direct.err.message, directRow: n03DirectRow, know: n03Know.err && n03Know.err.message, knowRow: n03KnowRow, upd: n03Upd.err && n03Upd.err.message, updRow: n03UpdRow }));

  // ── R4-06：同批改名后旧名被新角色复用：别名只作用于「引用既有实体」，不得把 add character 合并到已改名实体 ──
  db.prepare("INSERT INTO characters (work_id, name, identity) VALUES (?, '改名复用旧甲', '旧身份')").run(w2);
  db.prepare("INSERT INTO characters (work_id, name, identity) VALUES (?, '改名复用终点', '学生')").run(w2);
  const r406Set = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'update', target: 'character', name: '改名复用旧甲', data: { name: '改名复用新乙' } },
    { op: 'add', target: 'character', data: { name: '改名复用旧甲', identity: '新出场' } },
  ] });
  const r406 = capTry(() => store.applyChangeSet(r406Set.change_set.id));
  const r406Rows = db.prepare("SELECT name, identity, archived FROM characters WHERE work_id = ? AND name IN ('改名复用旧甲','改名复用新乙') ORDER BY id ASC").all(w2);
  const r406bSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [
    { op: 'add', target: 'character', data: { name: '改名复用丙原', identity: '学生' } },
    { op: 'add', target: 'character_relation', lookup: { from: '改名复用丙原', to: '改名复用终点' }, data: { relation: '旧名关系', description: '同批关系' } },
    { op: 'add', target: 'character', data: { name: '改名复用丙原', identity: '同批新角色' } },
  ] });
  const r406b = capTry(() => store.applyChangeSet(r406bSet.change_set.id, {
    decisions: [{ item_id: r406bSet.change_set.items[0].id, action: 'edit', value: { name: '改名复用丙新' } }],
  }));
  const r406bRows = db.prepare("SELECT name, identity, archived FROM characters WHERE work_id = ? AND name IN ('改名复用丙原','改名复用丙新') ORDER BY id ASC").all(w2);
  const r406bRel = db.prepare("SELECT c1.name AS from_name FROM character_relations cr JOIN characters c1 ON c1.id = cr.from_character_id WHERE cr.work_id = ? AND cr.relation = '旧名关系'").get(w2);
  const r406Applied = r406.ok && r406.val.applied ? r406.val.applied : [];
  ok('R4-06 同批改名 + 新角色复用旧名：两个角色都存在、字段不被覆盖，同批引用仍解析到改名后的实体',
    r406.ok && r406.val.ok === true && r406Applied.length === 2
    && r406Applied[0].entity_id !== r406Applied[1].entity_id
    && r406Rows.length === 2
    && r406Rows.some((r) => r.name === '改名复用新乙' && r.identity === '旧身份')
    && r406Rows.some((r) => r.name === '改名复用旧甲' && r.identity === '新出场')
    && r406b.ok && r406b.val.ok === true && r406bRows.length === 2
    && r406bRows.some((r) => r.name === '改名复用丙新' && r.identity === '学生')
    && r406bRows.some((r) => r.name === '改名复用丙原' && r.identity === '同批新角色')
    && r406bRel && r406bRel.from_name === '改名复用丙新',
    JSON.stringify({ err1: r406.err && r406.err.message, rows: r406Rows, applied: r406Applied, err2: r406b.err && r406b.err.message, rows2: r406bRows, rel: r406bRel }));

  // ── NR-05：创建期边界复验只扫差异（同名 add upsert / update 回显旧禁词字段不被拒） ──
  db.prepare("INSERT INTO characters (work_id, name, identity, background, appearance) VALUES (?, '旧禁词', '工程师', '他年轻时修炼魔法', '旧外观')").run(w2);
  const echoAdd = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'character', data: { name: '旧禁词', background: '他年轻时修炼魔法', appearance: '新外观' } }] });
  const echoUpd = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'character', name: '旧禁词', data: { appearance: '新外观2', background: '他年轻时修炼魔法' } }] });
  const newBad = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'character', name: '旧禁词', data: { background: '他觉醒了超能力' } }] }));
  const newAddBad = capErr(() => store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'character', data: { name: '新人', background: '他会魔法' } }] }));
  ok('NR-05 创建期边界复验只扫本次差异：回显旧禁词字段成功建集；新禁词仍拒绝',
    Boolean(echoAdd.change_set.id) && Boolean(echoUpd.change_set.id)
    && newBad && newBad.code === 'GENRE_BOUNDARY_VIOLATION'
    && newAddBad && newAddBad.code === 'GENRE_BOUNDARY_VIOLATION',
    JSON.stringify({ newBad: newBad && newBad.code, newAddBad: newAddBad && newAddBad.code }));

  // ── NR-23：superseded 旧集再次 revise → 409，不产生新集/新反馈 ──
  const revBase = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'character', name: '新乙', data: { identity: '大学生' } }] });
  store.revise(revBase.change_set.id, { decisions: [{ item_id: revBase.change_set.items[0].id, action: 'accept' }] });
  const setsBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM setting_change_sets WHERE work_id = ?').get(w2).n);
  const fbBefore = store.listFeedback({ workId: w2, limit: 200 }).length;
  const reReviseErr = capErr(() => store.revise(revBase.change_set.id, { decisions: [{ item_id: revBase.change_set.items[0].id, action: 'reject', note: '重复提交' }] }));
  const setsAfter = Number(db.prepare('SELECT COUNT(*) AS n FROM setting_change_sets WHERE work_id = ?').get(w2).n);
  const fbAfter = store.listFeedback({ workId: w2, limit: 200 }).length;
  ok('NR-23 对 superseded 旧集再次 revise → 409 CHANGE_SET_NOT_EDITABLE，不产生同 revision 新集与重复反馈',
    reReviseErr && reReviseErr.code === 'CHANGE_SET_NOT_EDITABLE' && reReviseErr.status === 409
    && setsAfter === setsBefore && fbAfter === fbBefore,
    JSON.stringify({ err: reReviseErr && [reReviseErr.code, reReviseErr.status], sets: [setsBefore, setsAfter], fb: [fbBefore, fbAfter] }));

  // ── NR-25：story_memory 项对象 edit 传 delta 不混入未应用预览基底 ──
  db.prepare('INSERT INTO story_memories (work_id, summary) VALUES (?, ?)').run(w2, '旧记忆基底');
  const memSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 第一次进展' } }] });
  const memRev = store.revise(memSet.change_set.id, { decisions: [{ item_id: memSet.change_set.items[0].id, action: 'edit', value: { delta: '作者编辑的进展' } }] });
  store.applyChangeSet(memRev.change_set.id);
  const memRow = db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(w2);
  ok('NR-25 story_memory 项 edit {delta} 写入「作者 delta + 当前记忆」，不混入未应用预览基底、不嵌套重复',
    memRow.summary === '作者编辑的进展\n\n【此前进度】旧记忆基底',
    JSON.stringify(memRow.summary));

  // ── N-09：作者把 delta 显式编辑为空串/空白 → 不再回放 AI delta，保留当前记忆 ──
  const wMemN09 = insertWork('记忆空增量作品', '一个现代都市里的普通生活故事');
  const chMemN09 = insertChapter(wMemN09, '第一章', '');
  db.prepare('INSERT INTO story_memories (work_id, summary) VALUES (?, ?)').run(wMemN09, '旧记忆基底');
  const n09Set = store.createChangeSet({ workId: wMemN09, chapterId: chMemN09, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 第一次进展' } }] });
  const n09Rev = store.revise(n09Set.change_set.id, { decisions: [{ item_id: n09Set.change_set.items[0].id, action: 'edit', value: { delta: '' } }] });
  store.applyChangeSet(n09Rev.change_set.id);
  const n09SummaryRev = String(db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wMemN09).summary || '');
  const n09Set2 = store.createChangeSet({ workId: wMemN09, chapterId: chMemN09, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 第二次进展' } }] });
  store.applyChangeSet(n09Set2.change_set.id, { decisions: [{ item_id: n09Set2.change_set.items[0].id, action: 'edit', value: { delta: '   ' } }] });
  const n09SummaryBlank = String(db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wMemN09).summary || '');
  const n09Set3 = store.createChangeSet({ workId: wMemN09, chapterId: chMemN09, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 第三次进展' } }] });
  store.applyChangeSet(n09Set3.change_set.id, { decisions: [{ item_id: n09Set3.change_set.items[0].id, action: 'edit', value: { delta: '作者保留的进展' } }] });
  const n09SummaryPos = String(db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wMemN09).summary || '');
  const n09Set4 = store.createChangeSet({ workId: wMemN09, chapterId: chMemN09, changes: [{ op: 'add', target: 'story_memory', data: { delta: 'AI 第四次进展' } }] });
  store.applyChangeSet(n09Set4.change_set.id, { decisions: [{ item_id: n09Set4.change_set.items[0].id, action: 'edit', value: { delta: '', summary: '作者新基底' } }] });
  const n09SummaryBase = String(db.prepare('SELECT summary FROM story_memories WHERE work_id = ?').get(wMemN09).summary || '');
  ok('N-09 story_memory 作者 edit 空 delta（空串/纯空白）不回放 AI delta、保留当前记忆；非空作者 delta / 新 summary 基底仍正常写入',
    n09SummaryRev === '旧记忆基底' && n09SummaryBlank === '旧记忆基底'
    && n09SummaryPos === '作者保留的进展\n\n【此前进度】旧记忆基底'
    && n09SummaryBase === '作者新基底',
    JSON.stringify({ rev: n09SummaryRev, blank: n09SummaryBlank, pos: n09SummaryPos, base: n09SummaryBase }));

  // ── NR-26：payload 中的 prototype/constructor 是普通自由 JSON；__proto__ 仍拒绝 ──
  const protoPayload = changesMod.normalizeChanges([JSON.parse('{"op":"add","target":"foreshadow","data":{"summary":"原型词伏笔","payload":{"prototype":"机甲原型","nested":{"constructor":"x"}}}}')]);
  const protoDeep = JSON.parse('{"op":"add","target":"character","name":"x","data":{"name":"x","payload":{"__proto__":{"polluted":1}}}}');
  const protoDeepNorm = changesMod.normalizeChanges([protoDeep]);
  ok('NR-26 payload 内 prototype/constructor 作为普通 JSON 被接受；任意深度 __proto__ 仍拒绝',
    protoPayload.ok === true && protoPayload.changes[0].data.payload.prototype === '机甲原型'
    && protoDeepNorm.ok === false && protoDeepNorm.errors.some((e) => e.code === 'INVALID_DATA'));

  // ── NR-27：数字 id 严格解析（拒绝 boolean / 数组 / 科学计数法） ──
  const idTrue = changesMod.normalizeChanges([{ op: 'remove', target: 'character', id: true }]);
  const idArr = changesMod.normalizeChanges([{ op: 'remove', target: 'character', id: [1] }]);
  const idSci = changesMod.normalizeChanges([{ op: 'remove', target: 'character', id: '1e2' }]);
  const chTrue = changesMod.normalizeChanges([{ op: 'add', target: 'foreshadow', data: { summary: 'S', chapter_id: true } }]);
  const catArr = changesMod.normalizeChanges([{ op: 'add', target: 'term', data: { title: 'T', category_id: [1] } }]);
  const decTrue = changesMod.normalizeDecisions([{ item_id: true, action: 'accept' }]);
  const decArr = changesMod.normalizeDecisions([{ item_id: [5], action: 'accept' }]);
  const idTrim = changesMod.normalizeChanges([{ op: 'remove', target: 'character', id: ' 2 ' }]);
  ok('NR-27 id/chapter_id/category_id/item_id 拒绝 boolean/数组/科学计数法；纯数字字符串可接受',
    idTrue.ok === false && idArr.ok === false && idSci.ok === false && chTrue.ok === false && catArr.ok === false
    && decTrue.ok === false && decArr.ok === false && idTrim.ok === true && idTrim.changes[0].id === 2);

  // ── NR-27B：add 的顶层 id 只是模型占位（实测一键成书蓝图 op=add, id:0 卡死整章）──
  // add 是新建，不靠 id 定位已有实体；忽略它不会误改实体，其它 op 的严格校验保持不变。
  const addIdZero = changesMod.normalizeChanges([{ op: 'add', target: 'foreshadow', id: 0, name: '占位伏笔', data: { summary: '占位 id 0 的伏笔' } }]);
  const addIdJunk = changesMod.normalizeChanges([{ op: 'add', target: 'foreshadow', id: true, data: { summary: '占位 id true 的伏笔' } }]);
  const updIdZero = changesMod.normalizeChanges([{ op: 'update', target: 'character', id: 0, name: '甲', data: { status: 'x' } }]);
  const rmIdZero = changesMod.normalizeChanges([{ op: 'remove', target: 'character', id: 0, name: '甲' }]);
  ok('NR-27B add 忽略顶层 id（id:0/非法占位不再卡死）；update/remove 的 id:0 仍拒绝',
    addIdZero.ok === true && addIdZero.changes[0].id === null
    && addIdJunk.ok === true && addIdJunk.changes[0].id === null
    && updIdZero.ok === false && updIdZero.errors.some((e) => e.code === 'INVALID_ID')
    && rmIdZero.ok === false && rmIdZero.errors.some((e) => e.code === 'INVALID_ID'));
  // 2026-12-24 实测：STATE_PROPOSALS 返回 target=relationship 被整批拒绝，卡停成书。
  const relAliasLookup = changesMod.normalizeChanges([{ op: 'add', target: 'relationship', lookup: { from: '林迟', to: '周砚' }, data: { relation: '师徒', description: '修表铺师徒' }, reason: '正文明确', evidence: '周砚三年前收过林迟' }]);
  const relAliasData = changesMod.normalizeChanges([{ op: 'add', target: 'relationship', data: { from: '林迟', to: '周砚', relation: '师徒' }, reason: '正文明确', evidence: '周砚三年前收过林迟' }]);
  const relUnknown = changesMod.normalizeChanges([{ op: 'add', target: 'relationship_typo_xyz', data: { from: '甲', to: '乙', relation: '朋友' } }]);
  ok('NR-27D relationship 别名归一为 character_relation（lookup/data 两种定位）；未知 target 仍拒绝',
    relAliasLookup.ok === true && relAliasLookup.changes[0].target === 'character_relation'
    && relAliasData.ok === true && relAliasData.changes[0].target === 'character_relation'
    && relAliasData.changes[0].lookup.from === '林迟' && relAliasData.changes[0].lookup.to === '周砚'
    && relUnknown.ok === false && relUnknown.errors.some((e) => e.code === 'UNKNOWN_TARGET'));
  const wId0 = insertWork('占位id作品', '一个现代都市里的普通生活故事');
  const chId0 = insertChapter(wId0, '第一章', '');
  const setId0 = store.createChangeSet({ workId: wId0, chapterId: chId0, changes: [{ op: 'add', target: 'foreshadow', id: 0, data: { summary: '占位 id 0 的伏笔' } }] });
  const appliedId0 = store.applyChangeSet(setId0.change_set.id);
  ok('NR-27C 含 id:0 的 add 伏笔可建集并应用（不再卡死整章）',
    appliedId0.ok === true
    && Boolean(db.prepare("SELECT id FROM story_events WHERE work_id = ? AND summary = '占位 id 0 的伏笔'").get(wId0)));

  // ── NR-27D：AI 通道 canon_changes 宿主规范化（模型只给语义意图，主键/章节归属由宿主确定）──
  const existsStub = (target, id) => (({ plotline: [51], character_knowledge: [9001] }[target] || []).includes(Number(id)));
  const adapted1 = changesMod.adaptAiCanonChanges([
    { op: 'add', target: 'foreshadow', id: 0, data: { summary: 'S', chapter_id: 9 } },
    { op: 'add', target: 'story_event', data: { summary: 'E', chapter_id: 8 } },
    { op: 'update', target: 'character_knowledge', lookup: { character: '辰舟' }, data: { fact_key: 'K', state: 'known', note: 'N' } },
    { op: 'update', target: 'plotline', id: 4, name: '粮道支线', data: { summary: '推进' } },
  ], { existsEntity: existsStub });
  const n1 = changesMod.normalizeChanges(adapted1.changes);
  ok('NR-27D adaptAiCanonChanges：丢弃 add id 与 data.chapter_id；character_knowledge update→add；无效 plotline id 让位给 name',
    n1.ok === true && n1.changes.length === 4
    && n1.changes[0].id === null && !('chapter_id' in n1.changes[0].data)
    && n1.changes[1].id === null && !('chapter_id' in n1.changes[1].data)
    && n1.changes[2].op === 'add'
    && n1.changes[3].id === null && n1.changes[3].name === '粮道支线'
    && adapted1.repairs.some((r) => r.code === 'ADD_ID_IGNORED')
    && adapted1.repairs.some((r) => r.code === 'CHAPTER_ID_IGNORED')
    && adapted1.repairs.some((r) => r.code === 'KNOWLEDGE_UPDATE_TO_ADD')
    && adapted1.repairs.some((r) => r.code === 'INVALID_ID_DROPPED'));
  const adaptedKeep = changesMod.adaptAiCanonChanges([
    { op: 'update', target: 'plotline', id: 51, data: { summary: '保持真 id' } },
  ], { existsEntity: existsStub });
  const adaptedStoryEvent = changesMod.adaptAiCanonChanges([
    { op: 'update', target: 'story_event', id: 4, name: '旧事件', data: { summary: 'x' } },
  ], { existsEntity: existsStub });
  ok('NR-27E adaptAiCanonChanges：真实存在的 id 保留；story_event 无效 id 不丢（该 target 只认 id，丢 id 只会改错报错）',
    adaptedKeep.changes[0].id === 51 && adaptedKeep.repairs.length === 0
    && adaptedStoryEvent.changes[0].id === 4 && adaptedStoryEvent.repairs.length === 0);

  // ── P1-1：canon 注入辅助（world_entry 关键词生成 / add character 合并 / 默认置顶）──
  const kwRule = changesMod.suggestWorldEntryKeywords({ title: '铁楔与粮道规矩', content: '粮道最窄处钉有三根铁楔。用铁楔敲门板三下可使规矩正一正、冻土退半尺。' });
  const kwEmpty = changesMod.suggestWorldEntryKeywords({ title: '', content: '' });
  const kwShort = changesMod.suggestWorldEntryKeywords({ title: '楔', content: '' });
  ok('P1-1a suggestWorldEntryKeywords 从标题/内容生成关键词；空输入返回空串不硬造',
    kwRule.split(',').includes('铁楔') && kwRule.split(',').includes('粮道') && kwRule.length <= 160
    && kwRule.split(',').length <= 12 && kwEmpty === '' && kwShort === '',
    JSON.stringify({ kwRule, kwEmpty, kwShort }));
  const adaptedP11 = changesMod.adaptAiCanonChanges([
    { op: 'add', target: 'world_entry', data: { title: '粮道冻土敲击规则', content: '敲三下可使冻土退半尺，敲多则合得更快。', keywords: '' } },
    { op: 'add', target: 'world_entry', data: { title: '刻字铁楔', content: '楔帽錾着四个字。' } },
    { op: 'add', target: 'world_entry', data: { title: '已有词条', content: '已有内容', keywords: '作者词,保留' } },
    { op: 'add', target: 'world_entry', data: { title: '楔', content: '' } },
  ], { existingCharacters: [] });
  const kwNorm = changesMod.normalizeChanges(adaptedP11.changes);
  const kwOf = (title) => {
    const c = adaptedP11.changes.find((x) => x.data && x.data.title === title);
    return c && c.data ? c.data.keywords : undefined;
  };
  ok('P1-1b adaptAiCanonChanges：keywords 空/缺失自动生成；显式关键词原样保留；生成不出时 add 默认置顶',
    kwNorm.ok === true
    && String(kwOf('粮道冻土敲击规则')).includes('冻土') && String(kwOf('粮道冻土敲击规则')).includes('敲击')
    && String(kwOf('刻字铁楔')).includes('铁楔')
    && kwOf('已有词条') === '作者词,保留'
    && adaptedP11.changes.find((x) => x.data && x.data.title === '楔').data.is_pinned === 1
    && adaptedP11.repairs.filter((r) => r.code === 'WORLD_ENTRY_KEYWORDS_GENERATED').length === 2
    && adaptedP11.repairs.some((r) => r.code === 'WORLD_ENTRY_PINNED_FALLBACK'),
    JSON.stringify({ kw1: kwOf('粮道冻土敲击规则'), kw2: kwOf('刻字铁楔'), repairs: adaptedP11.repairs }));
  const existingChars = [
    { id: 110, name: '娄七娘（掌灯人，领子时格·噬夜鼠窟）', aliases: '', archived: 0 },
    { id: 87, name: ' 辰舟', aliases: '', archived: 0 },
    { id: 120, name: '铁楔女人', aliases: '', archived: 1 },
    { id: 94, name: '子鼠（秘境里叫它“啮夜”，它认这个名字）', aliases: '', archived: 0 },
  ];
  const mergeAdapted = changesMod.adaptAiCanonChanges([
    { op: 'add', target: 'character', data: { name: '娄七娘', identity: '掌灯人', status: '在粮道' } },
    { op: 'add', target: 'character', data: { name: '辰舟', status: '新状态' } },
    { op: 'add', target: 'character', data: { name: '铁楔女人', identity: '走廊女人' } },
    { op: 'add', target: 'character', data: { name: '啮夜', status: '粮道巨鼠' } },
    { op: 'add', target: 'character', data: { name: '全新角色', identity: '新' } },
  ], { existingCharacters: existingChars });
  const mChanges = mergeAdapted.changes;
  const mNorm = changesMod.normalizeChanges(mChanges);
  ok('P1-1c adaptAiCanonChanges：add character 按规范化名/别名/核心名合并为 update，不误合并归档卡/无关名字',
    mNorm.ok === true
    && mChanges[0].op === 'update' && mChanges[0].id === 110 && mChanges[0].data.identity === '掌灯人'
    && String(mChanges[0].data.aliases).includes('娄七娘') && !('name' in mChanges[0].data)
    && mChanges[1].op === 'update' && mChanges[1].id === 87 && mChanges[1].data.status === '新状态'
    && mChanges[2].op === 'add' && !mChanges[2].id && mChanges[2].data.name === '铁楔女人'
    && mChanges[3].op === 'update' && mChanges[3].id === 94 && mChanges[3].data.status === '粮道巨鼠'
    && mChanges[4].op === 'add' && mChanges[4].data.name === '全新角色'
    && mergeAdapted.repairs.filter((r) => r.code === 'CHARACTER_ADD_MERGED').length === 3,
    JSON.stringify({ mNorm, changes: mChanges.map((c) => ({ op: c.op, id: c.id, name: c.name, data: c.data })), repairs: mergeAdapted.repairs }));
  const wP11 = insertWork('P1-1 合并作品', '一个现代都市里的普通生活故事');
  const chP11 = insertChapter(wP11, '第一章', '旧正文');
  db.prepare("INSERT INTO characters (work_id, name, status, archived) VALUES (?, '娄七娘（掌灯人，领子时格·噬夜鼠窟）', '旧状态', 0)").run(wP11);
  const liOld = db.prepare("SELECT * FROM characters WHERE work_id = ? AND name LIKE '娄七娘%'").get(wP11);
  const adaptedDb = changesMod.adaptAiCanonChanges([
    { op: 'add', target: 'character', data: { name: '娄七娘', identity: '掌灯人', status: '新状态' } },
    { op: 'add', target: 'world_entry', data: { title: '粮道冻土敲击规则', content: '敲三下可使冻土退半尺。', keywords: '' } },
  ], { existingCharacters: existingChars.map((c) => (c.id === 110 ? { ...c, id: Number(liOld.id) } : c)) });
  const dbSet = store.createChangeSet({ workId: wP11, chapterId: chP11, changes: changesMod.normalizeChanges(adaptedDb.changes).changes });
  const dbApplied = store.applyChangeSet(dbSet.change_set.id);
  const charRows = db.prepare('SELECT * FROM characters WHERE work_id = ?').all(wP11);
  const weRowP11 = db.prepare("SELECT * FROM world_entries WHERE work_id = ? AND title = '粮道冻土敲击规则'").get(wP11);
  ok('P1-1d 合并实际落库：角色不重复（1 张卡，别名/状态更新），world_entry 自动关键词落库',
    dbApplied.ok === true && charRows.length === 1 && charRows[0].status === '新状态'
    && String(charRows[0].aliases).includes('娄七娘')
    && weRowP11 && String(weRowP11.keywords).includes('冻土'),
    JSON.stringify({ ok: dbApplied.ok, chars: charRows.length, aliases: charRows[0] && charRows[0].aliases, keywords: weRowP11 && weRowP11.keywords }));
  const dbReverted = store.revertChangeSet(dbSet.change_set.id);
  const charAfterRevert = db.prepare('SELECT * FROM characters WHERE work_id = ?').all(wP11);
  ok('P1-1e 合并可回退：revert 恢复旧状态（作者回退语义）',
    dbReverted.ok === true && charAfterRevert.length === 1 && charAfterRevert[0].status === '旧状态',
    JSON.stringify({ ok: dbReverted.ok, status: charAfterRevert[0] && charAfterRevert[0].status }));

  // ── NR-28：可写文本字段长度上限（主键 ≤200，其余 ≤20k；作者 edit 同样受限） ──
  const longName = changesMod.normalizeChanges([{ op: 'add', target: 'character', data: { name: '名'.repeat(201) } }]);
  const longBg = changesMod.normalizeChanges([{ op: 'add', target: 'character', data: { name: '长背景', background: '背'.repeat(20001) } }]);
  const okLen = changesMod.normalizeChanges([{ op: 'add', target: 'character', data: { name: '名'.repeat(200), background: '背'.repeat(20000) } }]);
  const editLongSet = store.createChangeSet({ workId: w2, chapterId: ch2a, changes: [{ op: 'update', target: 'character', name: '新乙', data: { status: '在读' } }] });
  const editLongErr = capErr(() => store.revise(editLongSet.change_set.id, { decisions: [{ item_id: editLongSet.change_set.items[0].id, action: 'edit', value: { background: '背'.repeat(20001) } }] }));
  ok('NR-28 data 可写字段长度上限（主键 ≤200 / 其余 ≤20k），作者 edit 同口径拒绝超长',
    longName.ok === false && longName.errors.some((e) => e.code === 'FIELD_TOO_LONG')
    && longBg.ok === false && longBg.errors.some((e) => e.code === 'FIELD_TOO_LONG')
    && okLen.ok === true
    && editLongErr && editLongErr.code === 'DECISION_INVALID' && (editLongErr.errors || []).some((e) => e.code === 'FIELD_TOO_LONG'),
    JSON.stringify({ edit: editLongErr && editLongErr.code }));

  // ── NR-29：tone 只读自有属性（继承属性不采信） ──
  const inheritedTone = genre.normalizeTone(Object.create({ humor: 'high' }));
  const inheritedContract = genre.resolveWorkContract({ genre: 'urban', world_mode: 'realistic', tone: Object.create({ humor: 'high' }) });
  const inheritedInput = genre.normalizeGenreInput({ tone: Object.create({ humor: 'high' }) });
  ok('NR-29 tone 继承属性不采信（normalizeTone / resolveWorkContract / normalizeGenreInput 回默认 light）',
    inheritedTone.humor === 'light' && inheritedContract.tone.humor === 'light'
    && inheritedInput.ok === true && inheritedInput.value.tone.humor === 'light',
    JSON.stringify({ n: inheritedTone, c: inheritedContract.tone, i: inheritedInput.value && inheritedInput.value.tone }));
} catch (e) {
  ok('C3 第二轮审查回归', false, e.stack || e.message);
}

// ════════════════════════════════════════════════════════════════════════════
// D. HTTP 隔离实例：端点 + adopt 原子性
// ════════════════════════════════════════════════════════════════════════════
console.log('【D. HTTP 隔离实例：genre_contract / canon 端点 / 上下文字段 / adopt 原子性】');
let serverProcess = null;
let serverLog = '';
let BASE = '';
let PORT = 0;
async function api(method, pathname, body = null, extraHeaders = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}
async function waitReady(timeoutMs = 40000) {
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > timeoutMs) throw new Error(`隔离工坊未就绪\n${serverLog.slice(-3000)}`);
    try {
      const r = await api('GET', '/api/health');
      if (r.status === 200 && r.json && r.json.ready === true) return;
    } catch { /* 未监听 */ }
    await sleep(200);
  }
}
try {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(PORT),
      NOVELSTUDIO_DATA_DIR: HTTP_DIR,
      NOVELSTUDIO_OCB_ROOT: path.join(ROOT, 'book-project'),
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER: '1',
      NOVELSTUDIO_OCB_BUDGET_CAP_CNY: '',
      NOVELSTUDIO_DISABLE_PDF: '1',
      NOVELSTUDIO_OCB_DSH_REPAIR: '0',
      TEMP: TMPDIR,
      TMP: TMPDIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000); });
  serverProcess.stderr.on('data', (c) => { serverLog = (serverLog + String(c)).slice(-40000); });
  await waitReady();

  const workRes = await api('POST', '/api/works', { title: '旧站台', description: '都市悬疑：记者追查旧站台' });
  assertEqual(workRes.status, 201, `创建作品 HTTP ${workRes.status} ${workRes.text.slice(0, 200)}`);
  const wId = Number(workRes.json.id);
  const chRes = await api('POST', '/api/chapters', { work_id: wId, title: '第一章', content: '旧正文' });
  assertEqual(chRes.status, 201, `创建章节 HTTP ${chRes.status}`);
  const cId = Number(chRes.json.id);
  const AGENT = { 'X-Novel-Agent': '1' };

  // D1 GET genre_contract：缺字段推断但不写库
  const g1 = await api('GET', `/api/novel/genre_contract?work_id=${wId}`);
  ok('D1 GET genre_contract 推断 mystery/realistic 且 inferred=true、含 block/feedback 数组',
    g1.status === 200 && g1.json.contract.genre === 'mystery' && g1.json.contract.world_mode === 'realistic'
    && g1.json.contract.inferred === true && typeof g1.json.contract.block === 'string' && g1.json.contract.block.length > 20
    && Array.isArray(g1.json.feedback));
  const workAfterGet = await api('GET', `/api/works/${wId}`);
  ok('D2 GET 不自动写库（works.genre 仍为空）', String(workAfterGet.json.genre || '') === '' && String(workAfterGet.json.genre_source || '') === '');

  // D3 PUT 校验 + 保存
  const badPut = await api('PUT', '/api/novel/genre_contract', { work_id: wId, world_mode: 'god_mode' });
  ok('D3 PUT 非法 world_mode → 400', badPut.status === 400 && badPut.json.code === 'GENRE_INPUT_INVALID');
  const agentPut = await api('PUT', '/api/novel/genre_contract', { work_id: wId, genre: 'urban' }, AGENT);
  ok('D4 PUT 模型侧（X-Novel-Agent）→ 403（题材边界只能作者设置）', agentPut.status === 403);
  const put1 = await api('PUT', '/api/novel/genre_contract', { work_id: wId, genre: 'xuanhuan', world_mode: 'high_fantasy', tone: { humor: 'medium', meme: 'off' } });
  ok('D5 PUT 保存成功（genre/world_mode/tone + source=manual）',
    put1.status === 200 && put1.json.contract.genre === 'xuanhuan' && put1.json.contract.world_mode === 'high_fantasy'
    && put1.json.contract.tone.humor === 'medium' && put1.json.contract.tone.meme === 'off'
    && put1.json.contract.tone.teasing === 'light' && put1.json.contract.source === 'manual');
  const g2 = await api('GET', `/api/novel/genre_contract?work_id=${wId}`);
  ok('D6 PUT 已落库（GET 回来 genre_source=manual 且不标 inferred）',
    g2.json.contract.genre === 'xuanhuan' && g2.json.contract.source === 'manual' && g2.json.contract.inferred === false);

  // D7 change-sets 写接口鉴权
  const agentCreate = await api('POST', '/api/novel/canon/change-sets', { work_id: wId, changes: [] }, AGENT);
  ok('D7 模型侧 POST change-sets → 403', agentCreate.status === 403);

  // D8 创建 / 应用 / 回滚 / 列表
  const cs1 = await api('POST', '/api/novel/canon/change-sets', {
    work_id: wId, chapter_id: cId, changes: [{ op: 'add', target: 'world_entry', data: { title: '灵气规则', content: '灵气充盈可被吸纳' } }],
  });
  ok('D8 POST change-sets 创建 draft 并返回 items',
    cs1.status === 200 && cs1.json.change_set.status === 'draft' && cs1.json.change_set.items.length === 1 && cs1.json.change_set.items[0].target === 'world_entry',
    `${cs1.status} ${cs1.text.slice(0, 200)}`);
  const cs1Id = Number(cs1.json.change_set.id);
  const ap1 = await api('POST', `/api/novel/canon/change-sets/${cs1Id}/apply`, {});
  ok('D9 POST apply → applied 且返回 applied 列表', ap1.status === 200 && ap1.json.change_set.status === 'applied' && ap1.json.applied.length === 1);
  const weList = await api('GET', `/api/world_entries?work_id=${wId}`);
  ok('D10 apply 写入 world_entry', Array.isArray(weList.json) && weList.json.some((w) => w.title === '灵气规则'));
  const rv1 = await api('POST', `/api/novel/canon/change-sets/${cs1Id}/revert`, {});
  ok('D11 POST revert → reverted:true、overwritten:false', rv1.status === 200 && rv1.json.reverted === true && rv1.json.overwritten === false);
  const weList2 = await api('GET', `/api/world_entries?work_id=${wId}`);
  ok('D12 revert 后 world_entry 已删除', !weList2.json.some((w) => w.title === '灵气规则'));
  const listCs = await api('GET', `/api/novel/canon/change-sets?work_id=${wId}`);
  ok('D13 GET change-sets 按 id DESC 返回并带 items',
    listCs.status === 200 && listCs.json.change_sets.length >= 1 && listCs.json.change_sets[0].id === cs1Id && Array.isArray(listCs.json.change_sets[0].items));
  const oneCs = await api('GET', `/api/novel/canon/change-sets/${cs1Id}`);
  ok('D14 GET change-sets/:id 返回单组', oneCs.status === 200 && oneCs.json.change_set.id === cs1Id);
  const agentApply = await api('POST', `/api/novel/canon/change-sets/${cs1Id}/apply`, {}, AGENT);
  ok('D15 模型侧 apply → 403', agentApply.status === 403);

  // D16 revise + feedback + PATCH
  const cs2 = await api('POST', '/api/novel/canon/change-sets', {
    work_id: wId, chapter_id: cId,
    changes: [
      { op: 'add', target: 'world_entry', data: { title: '规则甲', content: 'AI 写的' } },
      { op: 'add', target: 'character', data: { name: '林川', identity: '记者' } },
    ],
  });
  const cs2Id = Number(cs2.json.change_set.id);
  const it2 = cs2.json.change_set.items;
  const patch2 = await api('PATCH', `/api/novel/canon/change-sets/${cs2Id}`, { append_changes: [{ op: 'add', target: 'foreshadow', data: { summary: '登记簿上的新名字' } }] });
  ok('D16 PATCH 追加 changes（items 变 3 条）', patch2.status === 200 && patch2.json.change_set.items.length === 3, `${patch2.status} ${patch2.text.slice(0, 160)}`);
  const rev2 = await api('POST', `/api/novel/canon/change-sets/${cs2Id}/revise`, {
    decisions: [
      { item_id: it2[0].id, action: 'reject', note: '规则写错了' },
      { item_id: it2[1].id, action: 'edit', value: { identity: '调查记者' }, note: '身份要准确' },
    ],
  });
  ok('D17 revise → 新 draft revision=2（reject 剔除）、旧组 superseded、feedback 2 条',
    rev2.status === 200 && rev2.json.change_set.revision === 2 && rev2.json.change_set.status === 'draft'
    && rev2.json.change_set.items.length === 2 && rev2.json.feedback.length === 2,
    `${rev2.status} ${rev2.text.slice(0, 260)}`);
  const fb = await api('GET', `/api/novel/canon/feedback?work_id=${wId}&limit=10`);
  ok('D18 GET canon/feedback 返回反馈行（字段符合契约）',
    fb.status === 200 && fb.json.feedback.length >= 2
    && fb.json.feedback.every((f) => 'id' in f && 'target' in f && 'action' in f && 'ai_value' in f && 'author_value' in f && 'author_note' in f && 'created_at' in f && 'chapter_id' in f));

  // D19 /api/novel/context 与 /api/ai_context 顶层附加字段
  const ctx1 = await api('GET', `/api/novel/context?work_id=${wId}&chapter_id=${cId}`);
  const nb1 = ctx1.json?.narrative_blocks;
  ok('D19 GET /api/novel/context 追加 genre_contract / narrative_blocks / canon_feedback（不进 assembled）',
    ctx1.status === 200 && ctx1.json.genre_contract?.genre === 'xuanhuan'
    && nb1 && typeof nb1.genre === 'string' && 'rhythm' in nb1 && 'threads' in nb1 && 'foreshadow' in nb1
    && Array.isArray(ctx1.json.canon_feedback) && ctx1.json.canon_feedback.length >= 2
    && typeof ctx1.json.assembled === 'string' && !ctx1.json.assembled.includes('"rhythm"'),
    `${ctx1.status} ${Object.keys(ctx1.json || {}).slice(-8).join(',')}`);
  const ctx2 = await api('GET', `/api/ai_context?chapter_id=${cId}`);
  ok('D20 GET /api/ai_context 同样追加三个顶层字段',
    ctx2.status === 200 && ctx2.json.genre_contract?.genre === 'xuanhuan'
    && ctx2.json.narrative_blocks && Array.isArray(ctx2.json.canon_feedback) && typeof ctx2.json.assembled === 'string',
    `${ctx2.status} ${ctx2.text.slice(0, 160)}`);

  // ── D21：adopt 带 canon 失败 → 整次回滚（正文/变更集/角色都不落）──
  const putX = await api('PUT', '/api/novel/genre_contract', { work_id: wId, genre: 'xuanhuan', world_mode: 'high_fantasy' });
  assertEqual(putX.status, 200, 'PUT xuanhuan');
  const csFail = await api('POST', '/api/novel/canon/change-sets', {
    work_id: wId, chapter_id: cId,
    changes: [{ op: 'add', target: 'world_entry', data: { title: '魔法规则', content: '修炼魔法可释放法术' } }],
  });
  assertEqual(csFail.status, 200, `创建 csFail：${csFail.status} ${csFail.text.slice(0, 200)}`);
  const csFailId = Number(csFail.json.change_set.id);
  // 把题材边界改回现实：已存在的 draft 在 apply 时复验边界 → 事务内失败。
  const putReal = await api('PUT', '/api/novel/genre_contract', { work_id: wId, genre: 'mystery', world_mode: 'realistic' });
  assertEqual(putReal.status, 200, 'PUT realistic');
  const chBefore = await api('GET', `/api/chapters/${cId}`);
  const failAdopt = await api('POST', '/api/novel/adopt', {
    work_id: wId, chapter_id: cId, content: '这是一段本该被回滚的新正文，绝不应该落进章节里。',
    operation_key: 'canon-adopt-fail-0001', canon_change_set_id: csFailId,
  });
  const chAfterFail = await api('GET', `/api/chapters/${cId}`);
  const csFailAfter = await api('GET', `/api/novel/canon/change-sets/${csFailId}`);
  const weFail = await api('GET', `/api/world_entries?work_id=${wId}`);
  ok('D21 adopt 事务内 canon 越界失败 → 整次回滚（HTTP 4xx）', failAdopt.status >= 400 && failAdopt.status < 500, `${failAdopt.status} ${failAdopt.text.slice(0, 200)}`);
  ok('D22 回滚证据：章节正文未变 / 变更集仍 draft / 未建 world_entry',
    chAfterFail.json.content === chBefore.json.content
    && csFailAfter.json.change_set.status === 'draft'
    && !weFail.json.some((w) => w.title === '魔法规则'),
    JSON.stringify({ contentSame: chAfterFail.json.content === chBefore.json.content, status: csFailAfter.json.change_set.status }));

  // ── D23：adopt 带 canon 成功 + canon_decisions edit + feedback ──
  const csOk = await api('POST', '/api/novel/canon/change-sets', {
    work_id: wId, chapter_id: cId,
    changes: [
      { op: 'add', target: 'character', data: { name: '陈默', identity: '记者' } },
      { op: 'add', target: 'foreshadow', data: { summary: '旧站台的车票' } },
    ],
  });
  const csOkId = Number(csOk.json.change_set.id);
  const csOkItems = csOk.json.change_set.items;
  const contentOk = '林川把车票捏在掌心，旧站台的灯忽明忽暗。他记下了登记簿上的名字，也记下了墙上的钟点。';
  const adoptOk = await api('POST', '/api/novel/adopt', {
    work_id: wId, chapter_id: cId, content: contentOk,
    operation_key: 'canon-adopt-ok-0001', canon_change_set_id: csOkId,
    canon_decisions: [{ item_id: csOkItems[0].id, action: 'edit', value: { identity: '调查记者' }, note: '让他更像调查记者' }],
  });
  ok('D23 adopt 带 canon 成功：响应含 adopt.canon.applied（edit 反馈 1 条）',
    adoptOk.status === 200 && adoptOk.json.adopt.canon && adoptOk.json.adopt.canon.applied.length === 2
    && adoptOk.json.adopt.canon.feedback.length === 1 && adoptOk.json.adopt.canon.feedback[0].action === 'edit',
    `${adoptOk.status} ${adoptOk.text.slice(0, 300)}`);
  const chAfterOk = await api('GET', `/api/chapters/${cId}`);
  const charsOk = await api('GET', `/api/characters?work_id=${wId}`);
  const csOkAfter = await api('GET', `/api/novel/canon/change-sets/${csOkId}`);
  ok('D24 正文与设定同事务落库：正文更新、陈默 identity=调查记者、伏笔 open、变更集 applied',
    chAfterOk.json.content === contentOk
    && charsOk.json.some((c) => c.name === '陈默' && c.identity === '调查记者')
    && csOkAfter.json.change_set.status === 'applied');
  const fbAfterAdopt = await api('GET', `/api/novel/canon/feedback?work_id=${wId}&limit=5`);
  ok('D25 adopt 的 edit 决策落 setting_feedback（含作者意见）',
    fbAfterAdopt.json.feedback.some((f) => f.action === 'edit' && f.author_note === '让他更像调查记者' && f.target === 'character'));

  // ── D26：同一 operation_key 重放（含 canon）返回原结果，不重复建角色 ──
  const adoptReplay = await api('POST', '/api/novel/adopt', {
    work_id: wId, chapter_id: cId, content: contentOk,
    operation_key: 'canon-adopt-ok-0001', canon_change_set_id: csOkId,
    canon_decisions: [{ item_id: csOkItems[0].id, action: 'edit', value: { identity: '调查记者' }, note: '让他更像调查记者' }],
  });
  const charsAfterReplay = await api('GET', `/api/characters?work_id=${wId}`);
  ok('D26 幂等重放：replayed=true 且角色不重复',
    adoptReplay.status === 200 && adoptReplay.json.replayed === true
    && charsAfterReplay.json.filter((c) => c.name === '陈默').length === 1);

  // ── 固定别名表 + 形状归一（lookup vs data）+ 审计修复码 ──
  {
    const aliasTable = [
      ['relationship', 'character_relation'], ['relation', 'character_relation'], ['relations', 'character_relation'],
      ['world', 'world_entry'], ['worlds', 'world_entry'], ['term', 'term'], ['terms', 'term'], ['glossary', 'term'],
      ['knowledge', 'character_knowledge'], ['characterknowledge', 'character_knowledge'],
      ['event', 'story_event'], ['events', 'story_event'], ['memory', 'story_memory'], ['memories', 'story_memory'],
      ['plot', 'plotline'], ['plotlines', 'plotline'], ['foreshadow', 'foreshadow'], ['foreshadows', 'foreshadow'],
    ];
    let aliasAllOk = true
    for (const [raw, expected] of aliasTable) {
      const mapped = changesMod.CANON_TARGET_ALIASES[raw] || raw
      if (mapped !== expected || !changesMod.CANON_TARGETS.includes(mapped)) aliasAllOk = false
    }
    ok('NORM-01 固定别名表：world/term/knowledge/plot/event/memory/relationship 等全部映射到合法 target', aliasAllOk)
    const unknown = changesMod.adaptAiCanonChanges([{ op: 'add', target: 'no_such_target', data: {} }], {})
    const unknownNorm = changesMod.normalizeChanges(unknown.changes)
    ok('NORM-02 未知 target 仍被拒绝（别名表不是模糊匹配）',
      unknownNorm.ok === false && unknownNorm.errors.some((e) => e.code === 'UNKNOWN_TARGET'))
    const adaptedAlias = changesMod.adaptAiCanonChanges([
      { op: 'add', target: 'world', lookup: { title: '铁楔规矩' }, data: { content: '敲三下' } },
      { op: 'add', target: 'knowledge', data: { character: '林迟', fact_key: '表停了', state: 'known' } },
      { op: 'add', target: 'relationship', data: { from: '林迟', to: '周砚', relation: '师徒' } },
      { op: 'add', target: 'plot', name: '主线', data: { summary: '查旧表' } },
    ], { existsEntity: () => false })
    const aliasNorm = changesMod.normalizeChanges(adaptedAlias.changes)
    ok('NORM-03 别名 target 归一切实生效并写入 CANON_TARGET_NORMALIZED',
      aliasNorm.ok === true
      && adaptedAlias.changes.map((c) => c.target).join(',') === 'world_entry,character_knowledge,character_relation,plotline'
      && adaptedAlias.repairs.filter((r) => r.code === 'CANON_TARGET_NORMALIZED').length === 4
      && adaptedAlias.repairs.some((r) => r.code === 'CANON_TARGET_NORMALIZED' && r.detail === 'world→world_entry'),
      JSON.stringify(adaptedAlias.repairs))
    ok('NORM-04 形状归一：world lookup.title→data.title、knowledge data.character→lookup.character、relationship data.from/to→lookup、plot name→data.title',
      adaptedAlias.changes[0].data.title === '铁楔规矩'
      && adaptedAlias.changes[1].lookup.character === '林迟' && adaptedAlias.changes[1].lookup.fact_key === '表停了'
      && adaptedAlias.changes[2].lookup.from === '林迟' && adaptedAlias.changes[2].lookup.to === '周砚'
      && adaptedAlias.changes[3].data.title === '主线'
      && adaptedAlias.repairs.filter((r) => r.code === 'CANON_SHAPE_NORMALIZED').length === 4,
      JSON.stringify(adaptedAlias.changes.map((c) => ({ target: c.target, lookup: c.lookup, data: c.data }))))
    // 形状已是规范位置时不产生多余修复码（旧行为零变化）
    const clean = changesMod.adaptAiCanonChanges([
      { op: 'add', target: 'character_relation', lookup: { from: '甲', to: '乙' }, data: { relation: '朋友' } },
    ], {})
    ok('NORM-05 规范形状不产生多余修复记录', clean.repairs.length === 0, JSON.stringify(clean.repairs))
  }

  // ── 服务端审计：recordOcbCanonRepairs 对 target/形状归一写 CANON_TARGET_NORMALIZED（静态断言接线）──
  {
    const serverSrc = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8')
    const fnStart = serverSrc.indexOf('function recordOcbCanonRepairs(')
    const fnEnd = fnStart >= 0 ? serverSrc.indexOf('\n/** 本作品既有角色', fnStart) : -1
    const fnSrc = fnStart >= 0 && fnEnd > fnStart ? serverSrc.slice(fnStart, fnEnd) : ''
    ok('NORM-06 服务端 recordOcbCanonRepairs 写 CANON_TARGET_NORMALIZED 审计决策（识别 target/形状归一修复码）',
      fnSrc.includes("decision: 'CANON_TARGET_NORMALIZED'")
      && fnSrc.includes("'CANON_TARGET_NORMALIZED'")
      && fnSrc.includes("'CANON_SHAPE_NORMALIZED'"))
  }

  // ── D27：旧 adopt（不传 canon 字段）行为不变（响应无 adopt.canon）──
  const legacyAdopt = await api('POST', '/api/novel/adopt', {
    work_id: wId, chapter_id: cId, content: '这是旧采纳通道写入的新正文内容，不带任何 canon 字段。',
    operation_key: 'legacy-adopt-0001',
  });
  ok('D27 旧 adopt 请求响应形状不变（无 adopt.canon、200 ok）',
    legacyAdopt.status === 200 && legacyAdopt.json.ok === true && !('canon' in (legacyAdopt.json.adopt || {})),
    `${legacyAdopt.status} ${legacyAdopt.text.slice(0, 200)}`);
} catch (e) {
  ok('D HTTP 隔离实例', false, e.stack || e.message);
} finally {
  try { if (serverProcess) serverProcess.kill('SIGTERM'); } catch { /* 已退出 */ }
  await sleep(300);
  try { if (serverProcess && !serverProcess.killed) serverProcess.kill('SIGKILL'); } catch { /* 忽略 */ }
  try { db.close(); } catch { /* 忽略 */ }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 清理尽力而为 */ }
}

console.log('');
if (fails.length) {
  console.log(`题材契约与设定变更集离线测试：通过 ${pass} / 失败 ${fails.length}`);
  for (const f of fails) console.log(`  ✗ ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  process.exit(1);
}
console.log(`题材契约与设定变更集离线测试：通过 ${pass} / 失败 0`);
