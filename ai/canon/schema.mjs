/**
 * ai/canon/schema.mjs —— 设定变更集三张表（契约 §1，G1）。
 *
 * 为什么 DDL 独立成模块而不是在 db.js 里再抄一份 CREATE TABLE：
 *   · 与 `ensureAutopilotSchema`（一键成书表）同一约定：db.js 只负责在**唯一时点**调用它，
 *     新旧库都走 `CREATE TABLE IF NOT EXISTS`，旧库打开即补表、新库首启即建表——不需要 ALTER，
 *     也不会因为「旧库没这张表」把迁移账本卡在半路；
 *   · 三张表是追加式新表，不触碰任何既有表。列的追加（works / characters）仍然走 db.js 的
 *     MIGRATIONS 末尾（那是列迁移的唯一入口，迁移编号必须稳定）。
 *
 * 幂等性：全部 `IF NOT EXISTS`，重复启动是 no-op；失败由调用方响亮抛出（fail-fast），
 * 不允许「表没建全却照常启动」——那会让第一次写变更集时才以奇怪的方式失败。
 */

export const CANON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS setting_change_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id INTEGER,
  run_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'draft',
  revision INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  source_text_sha TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  applied_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS setting_change_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  change_set_id INTEGER NOT NULL REFERENCES setting_change_sets(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  op TEXT NOT NULL,
  target TEXT NOT NULL,
  -- 创建/追加/修订时保存的"定位名"（改名前旧名/标题/摘要/fact_key）：CR-08 的 add→update 改名链靠它定位
  name TEXT NOT NULL DEFAULT '',
  target_id INTEGER,
  lookup_json TEXT NOT NULL DEFAULT '{}',
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  author_action TEXT NOT NULL DEFAULT '',
  author_value_json TEXT NOT NULL DEFAULT '',
  author_note TEXT NOT NULL DEFAULT '',
  applied_entity_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS setting_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id INTEGER,
  change_set_id INTEGER,
  change_item_id INTEGER,
  target TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  ai_value_json TEXT NOT NULL DEFAULT '',
  author_value_json TEXT NOT NULL DEFAULT '',
  author_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_setting_change_sets_work
  ON setting_change_sets(work_id, chapter_id, status);
CREATE INDEX IF NOT EXISTS idx_setting_change_items_seq
  ON setting_change_items(change_set_id, seq);
CREATE INDEX IF NOT EXISTS idx_setting_feedback_work
  ON setting_feedback(work_id, created_at DESC);
`;

/**
 * 建表 + 建索引（幂等）。由 db.js 在 `ensureAutopilotSchema(db)` 之后调用。
 * 旧库（本轮开发期已建过旧版 setting_change_items、缺 name 列）在此补列：
 * CREATE TABLE IF NOT EXISTS 不会改已有表，必须显式 ALTER；失败照常响亮抛出（fail-fast）。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureCanonSchema(db) {
  db.exec(CANON_SCHEMA_SQL);
  const itemCols = db.prepare('PRAGMA table_info(setting_change_items)').all().map((c) => String(c.name));
  if (!itemCols.includes('name')) {
    db.exec("ALTER TABLE setting_change_items ADD COLUMN name TEXT NOT NULL DEFAULT ''");
  }
}
