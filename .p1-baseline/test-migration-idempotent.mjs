#!/usr/bin/env node
/**
 * test-migration-idempotent.mjs —— 任务书 §18「新 migration 在空库、旧库副本、重复启动及中途失败场景下数据与 schema 状态正确」的离线对照（零计费）。
 *
 * 钉五件事：
 *   A. 空库首启：契约声明的表全部建成（含各批次新增的表与新补的列）；
 *   B. 重复启动：同一数据目录再次初始化，schema 指纹与数据行数不变（不重建、不丢行、不重复记账）；
 *   C. 旧库副本：只读打开冻结副本，schema 指纹仍等于契约冻结值（旧作品仍可打开）；
 *   D. 损坏库：无法打开的库必须**响亮失败**（非零退出 + 原文件字节不变），不得被静默当成空库重建；
 *   E. M2a 前向迁移：把库退回 pre-M2a 状态再走真实迁移路径，新表/新列建出来而旧表行数一行不少。
 *
 * 用法: node .p1-baseline/test-migration-idempotent.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NL = String.fromCharCode(10);
const CONTRACT = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/host-contract.v1.json'), 'utf8'));

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fails.push({ name, detail }); console.log(`  ✗ ${name}${detail ? '  — ' + detail : ''}`); }
};

// 子进程探针：在指定数据目录 import db.js（即真实启动路径的建库/迁移），回报 schema 指纹与行数。
// 三种模式：
//   · 默认：只读观测；
//   · NOVELSTUDIO_PROBE_INSERT=1：种入旧表数据（用来证明迁移不动既有行）；
//   · NOVELSTUDIO_PROBE_ROLLBACK=1：把库退回 M2a 之前（删新表/新列/对应账本行），
//     这样下一次打开走的是**真实前向迁移**，而不是「新建库时顺便建表」。
const PROBE = [
  "import('./db.js').then((m) => {",
  '  const { db } = m;',
  "  if (process.env.NOVELSTUDIO_PROBE_INSERT === '1') {",
  "    db.prepare('INSERT INTO author_samples (work_id, title, text, chars) VALUES (1, ?, ?, ?)').run('迁移幂等探针', '样文正文', 4);",
  "    db.prepare('INSERT INTO works (title) VALUES (?)').run('迁移幂等探针作品');",
  "    db.prepare('INSERT INTO volumes (work_id, title) VALUES (1, ?)').run('第一卷');",
  "    db.prepare('INSERT INTO plotlines (work_id, title) VALUES (1, ?)').run('主线');",
  "    db.prepare('INSERT INTO chapters (work_id, title) VALUES (1, ?)').run('第一章');",
  "    db.prepare('INSERT INTO characters (work_id, name) VALUES (1, ?)').run('探针角色');",
  "    db.prepare('INSERT INTO story_events (work_id, kind, summary) VALUES (1, ?, ?)').run('event', '探针事件');",
  '  }',
  "  if (process.env.NOVELSTUDIO_PROBE_ROLLBACK === '1') {",
  "    db.exec('DROP TABLE IF EXISTS plotline_events');",
  "    db.exec('DROP TABLE IF EXISTS character_arcs');",
  "    db.exec('ALTER TABLE story_events DROP COLUMN prerequisite_event_ids');",
  "    db.exec(`DELETE FROM schema_migrations WHERE sql LIKE '%prerequisite_event_ids%'`);",
  '  }',
  "  const schema = db.prepare(\"SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') ORDER BY name\").all();",
  "  const crypto = require('node:crypto');",
  "  const sha = crypto.createHash('sha256').update(schema.map((r) => r.name + '::' + (r.sql || '')).join(String.fromCharCode(10))).digest('hex').slice(0, 16);",
  "  const tables = schema.filter((r) => r.type === 'table').map((r) => r.name);",
  "  const cols = db.prepare('PRAGMA table_info(story_events)').all().map((c) => c.name);",
  '  const counts = {};',
  "  for (const t of ['works', 'volumes', 'plotlines', 'chapters', 'characters', 'story_events']) {",
  "    counts[t] = db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n;",
  '  }',
  "  const samples = db.prepare('SELECT COUNT(*) AS n FROM author_samples').get().n;",
  "  let migrations = -1;",
  "  try { migrations = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n; } catch (e) { migrations = -1; }",
  '  console.log(JSON.stringify({',
  '    fingerprint: sha, tables, samples, migrations, counts,',
  "    has_plotline_events: tables.includes('plotline_events'),",
  "    has_character_arcs: tables.includes('character_arcs'),",
  "    has_prerequisite_column: cols.includes('prerequisite_event_ids'),",
  '  }));',
  '  db.close();',
  '  process.exit(0);',
  "}).catch((e) => { console.error('PROBE_FAIL ' + e.message); process.exit(3); });",
].join(NL);

const runProbe = (dir, insert, rollback = false) => {
  const out = execFileSync(process.execPath, ['-e', PROBE], {
    cwd: ROOT,
    env: {
      ...process.env,
      NOVELSTUDIO_DATA_DIR: dir,
      NOVELSTUDIO_OV_DISABLED: '1',
      NOVELSTUDIO_PROBE_INSERT: insert ? '1' : '0',
      NOVELSTUDIO_PROBE_ROLLBACK: rollback ? '1' : '0',
    },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim().split(NL).pop());
};

const NEW_TABLES = ['author_approvals', 'adoption_operations', 'projection_outbox', 'ov_projection_audit',
  'author_samples', 'style_profiles', 'author_intents', 'branch_sandboxes', 'branch_candidates',
  'import_rebuild_runs', 'import_rebuild_batches', 'library_docs',
  'library_index', 'novel_index_chapters', 'novel_index_characters', 'novel_index_events', 'novel_index_foreshadows',
  'novel_index_items', 'novel_index_knowledge', 'novel_index_locations', 'novel_index_meta', 'novel_index_relations',
  'novel_index_style', 'novel_index_threads', 'novel_index_world',
  // 1.21.0（2026-10-06）：章节蓝图历史（每章最多两份；chapters.blueprint_json 降级为最新一份的镜像）
  'chapter_blueprints',
  // 1.22.0（2026-10-09）：修稿选择记录（每一次发起修稿的输入快照，供复核与越权判定）
  'revision_selections',
  // M2a（2026-12-06）：剧情线事件挂载 + 角色成长弧（追加式；旧表零改动）
  'plotline_events', 'character_arcs'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-migration-'));
let first = null;
try {
  console.log('【A. 空库首启（从零建库）】');
  const dirA = path.join(tmpRoot, 'empty');
  fs.mkdirSync(dirA, { recursive: true });
  first = runProbe(dirA, false);
  const declared = CONTRACT.db.tables;
  const missing = declared.filter((t) => !first.tables.includes(t));
  ok('A1 契约声明的 ' + declared.length + ' 张表全部建成', missing.length === 0, '缺：' + missing.join('、'));
  const missingNew = NEW_TABLES.filter((t) => !first.tables.includes(t));
  ok('A2 各批次新增的 ' + NEW_TABLES.length + ' 张表全部建成', missingNew.length === 0, '缺：' + missingNew.join('、'));
  ok('A3 有 schema 指纹可对账（非空）', /^[0-9a-f]{16}$/.test(first.fingerprint), first.fingerprint);
  // D4（S06）：迁移必须有账本 —— 空库首启后账本应已记录每条迁移，而不是靠错误文本猜。
  ok('A4 D4 迁移账本已建立并记录了每条迁移', first.migrations > 0, 'schema_migrations 行数=' + first.migrations);
  // M2a：两张新表与 story_events 的追加列必须真的落到库里（不是只写了 SQL 字符串）。
  ok('A5 M2a 新表 plotline_events / character_arcs 已建成',
    first.has_plotline_events === true && first.has_character_arcs === true,
    'plotline_events=' + first.has_plotline_events + ' character_arcs=' + first.has_character_arcs);
  ok('A6 story_events 已补 prerequisite_event_ids 列', first.has_prerequisite_column === true,
    'prerequisite_event_ids=' + first.has_prerequisite_column);

  console.log('【B. 重复启动（同一数据目录再初始化）】');
  const withRow = runProbe(dirA, true);
  ok('B1 新表可写（author_samples 插入 1 行）', withRow.samples === 1, 'samples=' + withRow.samples);
  const second = runProbe(dirA, false);
  ok('B2 第二次初始化的 schema 指纹与首次一致（不重建、不漂移）', second.fingerprint === first.fingerprint, first.fingerprint + ' → ' + second.fingerprint);
  ok('B3 第二次初始化后数据仍在（行数不变）', second.samples === 1, 'samples=' + second.samples);
  ok('B4 表数量不变（没有把新库当成空库重来）', second.tables.length === first.tables.length, first.tables.length + ' → ' + second.tables.length);
  // D4（S06）：账本是幂等判据 —— 重复启动不得重复记账（否则等于每次重跑迁移）。
  ok('B5 D4 账本幂等：重复启动不重复记账', second.migrations === first.migrations, first.migrations + ' → ' + second.migrations);
  // M2a：重复启动只读不写 —— 旧表行数（works/chapters/story_events 等）必须与种入后完全一致，
  // 新增的表/列也不能被重建掉。
  const countsSame = Object.keys(withRow.counts).every((t) => withRow.counts[t] === second.counts[t]);
  ok('B6 重复启动后旧表行数不变（works/volumes/plotlines/chapters/characters/story_events）',
    countsSame, JSON.stringify(withRow.counts) + ' → ' + JSON.stringify(second.counts));
  ok('B7 重复启动后 M2a 表/列仍在（没有把新库当成空库重来）',
    second.has_plotline_events === true && second.has_character_arcs === true && second.has_prerequisite_column === true);

  console.log('【C. 旧库副本（只读）】');
  const oldDb = path.join(ROOT, '.p1-baseline', 'data', 'novel.db');
  if (!fs.existsSync(oldDb)) {
    console.log('  – 旧库副本不存在，跳过（跳过≠通过）：' + oldDb);
  } else {
    const db = new DatabaseSync(oldDb, { readOnly: true });
    const schema = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') ORDER BY name").all();
    const crypto = await import('node:crypto');
    const sha = crypto.createHash('sha256').update(schema.map((r) => r.name + '::' + (r.sql || '')).join(NL)).digest('hex').slice(0, 16);
    const tables = new Set(schema.filter((r) => r.type === 'table').map((r) => r.name));
    const frozen = CONTRACT.db.frozen_tables || [];
    const missingFrozen = frozen.filter((t) => !tables.has(t));
    ok('C1 旧库只读打开成功（旧作品仍可打开）', tables.size > 0, '表数 ' + tables.size);
    ok('C2 旧库 schema 指纹与契约冻结值一致（' + CONTRACT.db.old_db_schema_sha16_at_freeze + '）', sha === CONTRACT.db.old_db_schema_sha16_at_freeze, '实际 ' + sha);
    ok('C3 契约冻结的表在旧库里都存在', missingFrozen.length === 0, '缺：' + missingFrozen.join('、'));
  }

  console.log('【D. 损坏库（中途失败的阴性对照）】');
  const dirD = path.join(tmpRoot, 'corrupt');
  fs.mkdirSync(dirD, { recursive: true });
  const bad = path.join(dirD, 'novel.db');
  fs.writeFileSync(bad, Buffer.from('this is not a sqlite database — corrupt probe — '.repeat(64), 'utf8'));
  const before = fs.readFileSync(bad);
  let failed = false; let status = 0; let stderr = '';
  try {
    execFileSync(process.execPath, ['-e', PROBE], {
      cwd: ROOT,
      env: { ...process.env, NOVELSTUDIO_DATA_DIR: dirD, NOVELSTUDIO_OV_DISABLED: '1' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) { failed = true; status = e.status; stderr = String(e.stderr || ''); }
  const after = fs.readFileSync(bad);
  ok('D1 损坏库必须响亮失败（非零退出）', failed && status !== 0, 'status=' + status);
  ok('D2 失败原因可见（不是静默吞掉）', /PROBE_FAIL|not a database|file is not a database/i.test(stderr), stderr.trim().split(NL).pop() || '(空)');
  ok('D3 失败不篡改原文件（字节不变）', Buffer.compare(before, after) === 0, before.length + ' → ' + after.length + ' 字节');

  console.log('【E. M2a 前向迁移（退回 pre-M2a 状态，再走真实迁移路径）】');
  const dirE = path.join(tmpRoot, 'm2a');
  fs.mkdirSync(dirE, { recursive: true });
  // 先在完整库上种入旧表数据，再把这些新对象拆掉（含对应账本行）——此刻它就是「M2a 之前的旧库」。
  const seeded = runProbe(dirE, true);
  const preM2a = runProbe(dirE, false, true);
  ok('E1 回退探针确实回到 pre-M2a 状态（无新表、无新列）',
    preM2a.has_plotline_events === false && preM2a.has_character_arcs === false && preM2a.has_prerequisite_column === false,
    'plotline_events=' + preM2a.has_plotline_events + ' character_arcs=' + preM2a.has_character_arcs + ' column=' + preM2a.has_prerequisite_column);
  const migrated = runProbe(dirE, false);
  ok('E2 前向迁移把两张新表与 prerequisite_event_ids 列建出来',
    migrated.has_plotline_events === true && migrated.has_character_arcs === true && migrated.has_prerequisite_column === true);
  const preCounts = JSON.stringify(preM2a.counts);
  ok('E3 迁移前后旧表行数不变（一行都没丢）', preCounts === JSON.stringify(migrated.counts),
    preCounts + ' → ' + JSON.stringify(migrated.counts));
  ok('E4 迁移只补记一条账（行数回到已迁移基线）', migrated.migrations === seeded.migrations,
    seeded.migrations + ' → ' + migrated.migrations);
  const againE = runProbe(dirE, false);
  ok('E5 迁移后再次打开是 no-op（schema 指纹/行数/账本全不变）',
    againE.fingerprint === migrated.fingerprint && preCounts === JSON.stringify(againE.counts) && againE.migrations === migrated.migrations,
    migrated.fingerprint + ' → ' + againE.fingerprint);
  ok('E6 重复打开不重复建表也不重复记账',
    againE.has_plotline_events === true && againE.migrations === migrated.migrations,
    migrated.migrations + ' → ' + againE.migrations);
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* 清理尽力而为 */ }
}

console.log('');
if (fails.length) {
  console.log('迁移幂等离线测试：通过 ' + pass + ' / 失败 ' + fails.length);
  for (const f of fails) console.log('  ✗ ' + f.name + (f.detail ? ' — ' + f.detail : ''));
  process.exit(1);
}
console.log('迁移幂等离线测试：通过 ' + pass + ' / 失败 0');
