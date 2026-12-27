#!/usr/bin/env node
/**
 * 一键成书 · AI 模式的持久化 schema（单点定义）。
 *
 * 为什么单独一个模块：`db.js` 需要建表，而离线测试需要能在 `:memory:` 或临时库上
 * 复用**同一份** DDL。把 DDL 抄两份必然漂移（本仓库已有"同一判据两份文本"的历史事故）。
 *
 * 所有表都是**附加式**：不改任何既有表的语义，既有作品/故事状态/版本历史一行不动。
 * 旧库升级时 `CREATE TABLE IF NOT EXISTS` 幂等；新增列用 `addColumnIfMissing` 兜底
 * （老库上表已存在但列不全时也能补上）。
 */

export const AUTOPILOT_TABLES = [
  // 向导会话：一次"开始成书"的整份设置。数据存 JSON，是因为向导字段会演进，
  // 而它又是**草稿**（确认后会被快照进 run.plan_json），不适合为每个字段建列。
  `CREATE TABLE IF NOT EXISTS ocb_wizard_sessions (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'new',
    work_id INTEGER,
    status TEXT NOT NULL DEFAULT 'WIZARD_DRAFT',
    current_step TEXT NOT NULL DEFAULT '',
    data_json TEXT NOT NULL DEFAULT '{}',
    preflight_json TEXT NOT NULL DEFAULT '{}',
    estimate_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 运行：一条 = 一次获得授权的自动托管。
  // `active_work_id` 只在活动期间等于 work_id，终态置 NULL——配合下面的部分唯一索引，
  // "同一作品不能同时跑两个冲突任务"由数据库原子保证，而不是靠先查后写（有竞态）。
  `CREATE TABLE IF NOT EXISTS ocb_runs (
    run_id TEXT PRIMARY KEY,
    work_id INTEGER NOT NULL,
    wizard_id TEXT,
    mode TEXT NOT NULL DEFAULT 'new',
    channel TEXT NOT NULL DEFAULT 'direct',
    config_id INTEGER,
    model TEXT NOT NULL DEFAULT '',
    reasoning_effort TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'PLAN_READY',
    stage TEXT NOT NULL DEFAULT '',
    current_step TEXT NOT NULL DEFAULT '',
    current_volume_id INTEGER,
    current_chapter_id INTEGER,
    chapters_done INTEGER NOT NULL DEFAULT 0,
    chapters_total INTEGER NOT NULL DEFAULT 0,
    chapters_skipped INTEGER NOT NULL DEFAULT 0,
    automation_scope TEXT NOT NULL DEFAULT 'per_chapter',
    budget_limit_micros INTEGER NOT NULL DEFAULT 0,
    api_call_limit INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT NOT NULL UNIQUE,
    -- 幂等键绑定的请求指纹（向导 / 模式 / 目标 / 授权摘要），跨向导复用同键必须被识别并拒绝（NS-016）。
    idempotency_fingerprint TEXT NOT NULL DEFAULT '',
    consent_json TEXT NOT NULL DEFAULT '{}',
    consent_hash TEXT NOT NULL DEFAULT '',
    plan_json TEXT NOT NULL DEFAULT '{}',
    active_work_id INTEGER,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    paused_at TEXT,
    finished_at TEXT,
    failure_code TEXT,
    failure_message TEXT,
    last_checkpoint TEXT,
    created_at TEXT NOT NULL
  )`,

  // 断点：每章每个阶段一行。恢复时按它判断"这一步是否已经完成"，从而不重复付费。
  `CREATE TABLE IF NOT EXISTS ocb_steps (
    run_id TEXT NOT NULL,
    chapter_id INTEGER NOT NULL DEFAULT 0,
    step TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    attempt INTEGER NOT NULL DEFAULT 0,
    input_hash TEXT NOT NULL DEFAULT '',
    output_hash TEXT NOT NULL DEFAULT '',
    context_id TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    started_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (run_id, chapter_id, step)
  )`,

  // 事件流：SSE 的 Last-Event-ID 就是这里的 seq。只存结构化状态与必要短文本，
  // **不存 reasoning_content、不存完整 prompt、不存 API Key**。
  `CREATE TABLE IF NOT EXISTS ocb_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  // 调用账本：**每次**模型调用一行（失败也记），预算、次数上限、完成页都读它。
  `CREATE TABLE IF NOT EXISTS ocb_usage (
    call_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    work_id INTEGER,
    chapter_id INTEGER,
    stage TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    reasoning_effort TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 1,
    retry_index INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    prompt_cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
    prompt_cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    finish_reason TEXT NOT NULL DEFAULT '',
    usage_available INTEGER NOT NULL DEFAULT 0,
    usage_unknown_reason TEXT NOT NULL DEFAULT '',
    price_table_version TEXT NOT NULL DEFAULT '',
    estimated_cost_micros INTEGER,
    actual_cost_micros INTEGER,
    error_code TEXT NOT NULL DEFAULT '',
    -- 在途尝试（NS-014/015/042）：出站前先落 RESERVED → 派发前 DISPATCHED → 完成/失败 SETTLED；
    -- 重启时 DISPATCHED 未决 → UNRESOLVED（成本未知、预占与次数保留）；未派发的 RESERVED → RELEASED。
    state TEXT NOT NULL DEFAULT 'SETTLED',
    reserved_cost_micros INTEGER,
    request_hash TEXT NOT NULL DEFAULT '',
    settled_at TEXT,
    price_period TEXT NOT NULL DEFAULT '',
    cost_raw_units TEXT NOT NULL DEFAULT ''
  )`,

  // 自动决策账本：每一次"托管替作者做的决定"都要可复核（run/chapter/decision/reason/证据/hash）。
  `CREATE TABLE IF NOT EXISTS ocb_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    chapter_id INTEGER,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    automation_scope TEXT NOT NULL DEFAULT '',
    evidence_refs TEXT NOT NULL DEFAULT '[]',
    input_hash TEXT NOT NULL DEFAULT '',
    output_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,

  // 价格表：可配置、带版本与生效时间。没有该模型价格时费用是 UNKNOWN，不是 0。
  `CREATE TABLE IF NOT EXISTS ocb_pricing (
    version TEXT PRIMARY KEY,
    effective_at TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CNY',
    unit TEXT NOT NULL DEFAULT 'micros_per_million_tokens',
    source TEXT NOT NULL DEFAULT 'builtin-reference',
    note TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  // 导出产物：格式 / 路径 / sha256 / 生产者 / 工具版本 / 归属 run+work。
  // 未通过门禁的导出**不写**这一行；写进来的都带 hash 与结构校验结论。
  `CREATE TABLE IF NOT EXISTS ocb_exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    format TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    producer TEXT NOT NULL DEFAULT '',
    tool_version TEXT NOT NULL DEFAULT '',
    format_ok INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,

  // 章节提交回执（anti-drift P0-3）：正文 + 获授权状态 + 章节游标 + 回执**同事务**落地的证据。
  //   · key 是逻辑提交键（run:chapter），唯一键保证重试幂等：同 key 同 digest → 回放，不重写；
  //     同 key 不同 digest → 明确冲突（绝不能"用旧回执掩盖新内容"）。
  //   · text_sha256 是**审核用正文**的哈希，stored_html_sha256 是**实际存入编辑器**的 HTML 哈希：
  //     两者分开，才能回答"检查的稿子和保存下来的东西是不是同一份"。
  //   · applied_proposals 记录本次事务里真正被应用的状态引用（不含 pending/rejected）。
  `CREATE TABLE IF NOT EXISTS ocb_commits (
    key TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    chapter_id INTEGER NOT NULL DEFAULT 0,
    digest TEXT NOT NULL,
    chapter_number INTEGER NOT NULL DEFAULT 0,
    text_sha256 TEXT NOT NULL DEFAULT '',
    stored_html_sha256 TEXT NOT NULL DEFAULT '',
    request_sha256 TEXT NOT NULL DEFAULT '',
    context_sha256 TEXT NOT NULL DEFAULT '',
    context_id TEXT NOT NULL DEFAULT '',
    contract_revision TEXT NOT NULL DEFAULT '',
    consent_hash TEXT NOT NULL DEFAULT '',
    gate_status TEXT NOT NULL DEFAULT '',
    required_checks TEXT NOT NULL DEFAULT '[]',
    applied_proposals TEXT NOT NULL DEFAULT '[]',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS ux_ocb_runs_active_work
     ON ocb_runs(active_work_id) WHERE active_work_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_runs_work ON ocb_runs(work_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_events_run ON ocb_events(run_id, seq)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_usage_run ON ocb_usage(run_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_usage_state ON ocb_usage(run_id, state)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_decisions_run ON ocb_decisions(run_id, chapter_id)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_exports_run ON ocb_exports(run_id)`,
  `CREATE INDEX IF NOT EXISTS ix_ocb_commits_run ON ocb_commits(run_id, chapter_id)`,
];

/** 曾用名/早期草案的列（老库上表已存在时补齐）。当前没有，保留接线以便后续演进。 */
const COLUMN_PATCHES = [
  // NS-016：幂等键绑定指纹（旧库上 ocb_runs 已存在时补齐）。
  { table: 'ocb_runs', column: 'idempotency_fingerprint', ddl: "ALTER TABLE ocb_runs ADD COLUMN idempotency_fingerprint TEXT NOT NULL DEFAULT ''" },
  // NS-014/015/042：在途尝试持久化（旧库上 ocb_usage 已存在时补齐）。
  { table: 'ocb_usage', column: 'state', ddl: "ALTER TABLE ocb_usage ADD COLUMN state TEXT NOT NULL DEFAULT 'SETTLED'" },
  { table: 'ocb_usage', column: 'reserved_cost_micros', ddl: 'ALTER TABLE ocb_usage ADD COLUMN reserved_cost_micros INTEGER' },
  { table: 'ocb_usage', column: 'request_hash', ddl: "ALTER TABLE ocb_usage ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''" },
  { table: 'ocb_usage', column: 'settled_at', ddl: 'ALTER TABLE ocb_usage ADD COLUMN settled_at TEXT' },
  { table: 'ocb_usage', column: 'price_period', ddl: "ALTER TABLE ocb_usage ADD COLUMN price_period TEXT NOT NULL DEFAULT ''" },
  { table: 'ocb_usage', column: 'cost_raw_units', ddl: "ALTER TABLE ocb_usage ADD COLUMN cost_raw_units TEXT NOT NULL DEFAULT ''" },
];

function hasTable(db, name) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch {
    return false;
  }
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

/**
 * 建表/补列。幂等；可在任何 SQLite 连接上反复调用。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ now?: ()=>string }} [opts]
 */
export function ensureAutopilotSchema(db, opts = {}) {
  // 顺序不能动：先建表 → 再补列（旧库）→ 最后建索引。
  // 依赖新列的索引若先于 COLUMN_PATCHES 执行，旧库重启会以 "no such column" 失败（NS-014/015 补列时实测）。
  const isIndexDdl = (ddl) => /^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(String(ddl));
  const tableDdls = AUTOPILOT_TABLES.filter((ddl) => !isIndexDdl(ddl));
  const indexDdls = AUTOPILOT_TABLES.filter(isIndexDdl);
  for (const ddl of tableDdls) db.exec(ddl);
  for (const patch of COLUMN_PATCHES) {
    if (!hasTable(db, patch.table)) continue;
    if (tableColumns(db, patch.table).has(patch.column)) continue;
    db.exec(patch.ddl);
  }
  for (const ddl of indexDdls) db.exec(ddl);
  return { ok: true, tables: AUTOPILOT_TABLES.length };
}

/** 表名清单（测试/诊断用，避免测试里手抄表名）。 */
export const AUTOPILOT_TABLE_NAMES = [
  'ocb_wizard_sessions', 'ocb_runs', 'ocb_steps', 'ocb_events',
  'ocb_usage', 'ocb_decisions', 'ocb_pricing', 'ocb_exports', 'ocb_commits',
];
