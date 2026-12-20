# 2026-12-19 批准方案 · 接口契约（G0 冻结）

> 这是本轮多智能体协作的唯一接口契约。各组按此实现；跨边界改动必须先读本文件。
> 工作区基线快照：`.dsh/evidence/approved-20261219-baseline/`。不得重置/覆盖用户已有未提交改动。

## 0. 权限口径（已由用户批准，覆盖旧计划）

- **题材边界是唯一内容硬门禁**：AI 不得越过题材边界，也不得修改作品的题材边界本身。
- **题材内 AI 全权**：新增/修改/删除设定、角色卡状态、角色增减、关系、知识边界、剧情线、伏笔埋下/回收、事件、长期记忆、章节状态相关设定，均属 AI 创作权力。
- 一键成书：题材内自动生效，无逐章确认；变更留 before/after、来源、可回滚。
- 手动 AI 写作：AI 先改（草稿态）并据此成文；成文后展示变更面板，作者可接受/编辑/拒绝；拒绝或编辑后记录作者反馈并重新成书；接受时正文与变更原子提交。
- 运行层（预算、事务一致性、权限、数据完整性）仍是硬约束；不属于创作权限。
- 角色删除采用**归档**（`characters.archived=1`），不是物理删除；可恢复。
- 原有 state proposals / legacy proposals / auto_commit_events 等既有机制保持兼容；新能力走新的 change set 通道。

## 1. 数据字段 / 表（G1）

### works 追加列（追加到 db.js MIGRATIONS 数组末尾，不能插中间）
- `genre TEXT NOT NULL DEFAULT ''`（作品题材文本或 canonical id）
- `world_mode TEXT NOT NULL DEFAULT ''`（`realistic` | `low_fantasy` | `high_fantasy`，空=推断）
- `tone_json TEXT NOT NULL DEFAULT '{}'`（`{"humor":"light","meme":"light","teasing":"light","slack":"light"}`，值 `off|light|medium`）
- `genre_source TEXT NOT NULL DEFAULT ''`（`manual` | `inferred` | `wizard`）

### characters 追加列
- `archived INTEGER NOT NULL DEFAULT 0`

### 新表
```sql
setting_change_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id INTEGER,
  run_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'manual',            -- manual | one_click_book
  status TEXT NOT NULL DEFAULT 'draft',           -- draft | applied | superseded | discarded | reverted
  revision INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  source_text_sha TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  applied_at TEXT NOT NULL DEFAULT ''
);
setting_change_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  change_set_id INTEGER NOT NULL REFERENCES setting_change_sets(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  op TEXT NOT NULL,                               -- add | update | remove | resolve
  target TEXT NOT NULL,                           -- character | character_relation | character_knowledge | world_entry | term | plotline | foreshadow | story_event | story_memory
  target_id INTEGER,
  lookup_json TEXT NOT NULL DEFAULT '{}',
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  author_action TEXT NOT NULL DEFAULT '',         -- '' | accept | reject | edit
  author_value_json TEXT NOT NULL DEFAULT '',
  author_note TEXT NOT NULL DEFAULT '',
  applied_entity_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
setting_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id INTEGER,
  change_set_id INTEGER,
  change_item_id INTEGER,
  target TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',                -- reject | edit | note
  ai_value_json TEXT NOT NULL DEFAULT '',
  author_value_json TEXT NOT NULL DEFAULT '',
  author_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```
索引：`setting_change_sets(work_id, chapter_id, status)`、`setting_change_items(change_set_id, seq)`、`setting_feedback(work_id, created_at DESC)`。

## 2. 变更项 JSON 协议（AI 输出 / API 入参）

```json
{
  "summary": "可选：本次设定修改概述",
  "changes": [
    {
      "op": "add|update|remove|resolve",
      "target": "character|character_relation|character_knowledge|world_entry|term|plotline|foreshadow|story_event|story_memory",
      "id": 12,
      "name": "用于按名称查找；character/world_entry/term/plotline 的 id 可省略",
      "lookup": { "from": "A", "to": "B", "relation": "朋友", "character": "A", "fact_key": "..." },
      "data": {},
      "reason": "为什么改",
      "evidence": "正文依据/引文"
    }
  ]
}
```
- `op=resolve` 仅用于 `foreshadow`：把 `foreshadow_status` 置 `resolved`；可带 `data.resolves_event_id`。
- `target=character`: data 可含 `name, aliases, identity, appearance, personality, background, status, tags, mes_example, system_prompt`；`op=remove` 置 `archived=1`。
- `target=character_relation`: 用 `lookup.from/lookup.to`（名字或 `from_id/to_id`）定位角色；data 可含 `relation, description`。
- `target=character_knowledge`: 用 `lookup.character` 或 `data.character` 定位角色；data 可含 `fact_key, state(known|unknown|suspected|false_belief), note, learned_chapter_index`。
- `target=world_entry`: data 可含 `title, content, keywords, priority, is_pinned`；update/remove 用 `id` 或 `name`（按 title 查找）。
- `target=term`: data 可含 `title, content, tags`；update/remove 用 `id` 或 `name`。
- `target=plotline`: data 可含 `title, kind(main|side), summary, position`；update/remove 用 `id` 或 `name`。
- `target=foreshadow`: add 用 `data.summary`（或 `name`），自动 `kind='foreshadow', foreshadow_status='open', chapter_id=当前章`；update/resolve/remove 用 `id` 或按 summary 模糊精确匹配；remove 置 `foreshadow_status='dropped'`。
- `target=story_event`: add 用 `data.kind/summary/payload/resolves_event_id`；update/remove 用 `id`。
- `target=story_memory`: `op=add|update`，`data.summary`（或 `data.delta` 追加）。
- 未识别的 target/op、缺少定位信息 → 400 / 校验失败，**不得静默丢弃**。

## 3. HTTP API（G1，`server.js`）

所有写接口沿用作者鉴权规则；模型侧不可直接调用（如现有 `isAgentRequest` 限制）。返回统一 `{ok:true,...}`。

- `GET /api/novel/genre_contract?work_id=` → `{ok, contract:{genre, world_mode, tone, source, inferred, allowed, forbidden, block}, feedback:[...]}`；顺带在 work 缺字段时推断但**不自动写库**。
- `PUT /api/novel/genre_contract` body `{work_id, genre?, world_mode?, tone?}` → 保存并返回同上。
- `GET /api/novel/canon/change-sets?work_id=&chapter_id=&status=` → `{ok, change_sets:[{...,items:[...]}]}`（按 id DESC；items 一并返回）。
- `POST /api/novel/canon/change-sets` body `{work_id, chapter_id?, mode?, run_id?, summary?, changes:[...], source_text_sha?}` → 创建 draft 并返回 `{ok, change_set:{id,status,revision,items:[{id,seq,...}]}}`。`changes` 走统一 normalize；空数组允许（生成空 set）。
- `GET /api/novel/canon/change-sets/:id` → `{ok, change_set}`。
- `PATCH /api/novel/canon/change-sets/:id` body `{append_changes?:[...], summary?}` → 仅 draft/superseded 可追加；返回更新后的 change_set。
- `POST /api/novel/canon/change-sets/:id/revise` body `{decisions:[{item_id, action:'accept'|'reject'|'edit', value?, note?}], note?}` →
  - 记录决策到旧 items；对 reject/edit/note 写 `setting_feedback`；
  - 旧 set → `superseded`；
  - 创建新 draft set（`revision+1`），复制未被 reject 的 items，edit 项用 `author_value_json` 覆盖 `after_json`；返回 `{ok, change_set, feedback:[...]}`。
- `POST /api/novel/canon/change-sets/:id/apply` body `{decisions?:[...]}` → 事务内应用（先记录 decisions/feedback），返回 `{ok, change_set, applied:[{item_id,target,entity_id}]}`；已 applied 时幂等返回。
- `POST /api/novel/canon/change-sets/:id/discard` → 仅 draft/superseded，置 `discarded`。
- `POST /api/novel/canon/change-sets/:id/revert` → 仅 applied，按 before_json 反向恢复，置 `reverted`，返回 `{ok, reverted:true}`。撤销时若目标已被后续变更修改，仍按 before 快照恢复（用户可再次应用/编辑），并在返回里标记 `overwritten:true`。
- `GET /api/novel/canon/feedback?work_id=&limit=` → `{ok, feedback:[{id, target, action, ai_value, author_value, author_note, created_at, chapter_id}]}`。
- `POST /api/novel/adopt` 追加可选字段：`canon_change_set_id`、`canon_decisions`（数组）。在 adopt 事务内（写正文前后均可，但必须同一事务）应用该 change set；失败整次回滚。旧 body 不传时行为不变。
- `/api/ai_context` 与 `/api/novel/context` 返回追加顶层字段（不塞进 assembled，不改层预算）：
  - `genre_contract`: 同 GET genre_contract 的 contract
  - `narrative_blocks`: `{ genre, rhythm, threads, foreshadow }`（字符串，G1 调 G4 模块生成）
  - `canon_feedback`: 最近 20 条反馈文本数组
- `ocbAutopilotBuildContext` 返回值追加同样 `narrative_blocks`、`genre_contract`、`canon_feedback`；G3 在 prompt 中显式使用。

## 4. 服务端 canon 核心（G1，`ai/canon/`）

建议文件：
- `ai/canon/changes.mjs`：纯函数 `normalizeChanges(raw)` → `{ok, errors, changes, summary}`；`normalizeDecision` 等。
- `ai/canon/store.mjs`：`createCanonStore({db, prepare, now, withTx, txHelpers})`，封装上述 change set / feedback / apply / revert；导出 `applyChangeSetTx` 供 adopt/OCB 复用。具体内部实现自定，但 API 行为必须符合 §3。
- `ai/genre/contract.mjs`：`normalizeGenreInput`, `inferWorkContract`, `buildGenreBlock`, `genreViolationOf(contract, text)`（确定性题材越界词/规则）；`resolveWorkContract`。题材预设覆盖 romance/urban/xuanhuan/mystery/history/comedy/general；`world_mode=realistic` 时禁止超自然/系统/异能/修仙等（以确定性兼容词表实现，至少覆盖常见词：魔法、法术、灵力、修真、修仙、系统、异能、技能面板、妖、仙、魔、神兽、灵气、丹药、法力、元力、斗气、赛博/机甲仅在高幻想允许）。若来源文本/变更 data 命中，则变更校验拒绝。
- `apply` 必须支持全部 target/op 和回滚；变更前把目标完整行写入 `before_json`；修改 world_entry 可复用现有版本机制但不强制。

## 5. 叙事模块（G4，新文件 `ai/narrative/`，不改 server/app/engine）

- `rhythm.mjs`
  - `TONE_KEYS = ['humor','meme','teasing','slack']`, 值 `off|light|medium|high`（允许 `high`）。
  - `normalizeTone(raw)` → 始终返回四键对象；非法值回 `light`；空对象回默认。
  - `defaultToneFor({genre, worldMode})`：romance/urban/comedy 默认 light+（humor/meme/teasing/slack 各 light）；mystery/history 默认 humor light/meme off/teasing light/slack light；xuanhuan 默认 light；realistic 下 meme light 但受题材约束。
  - `buildRhythmBlock({genre, worldMode, tone, contractText?})` → 中文提示词块。必须写入：
    * 允许有功能的“水”（日常过场、闲笔、斗嘴、生活细节、情绪缓冲、支线小事件），不设字数/次数配额；反对复述/注水；
    * 玩梗/搞笑/腹黑规则：角色口吻、不解释笑话、不 OOC、符合时代与题材（古代/正剧不乱塞现代网络梗，穿越/现代设定除外）；腹黑靠对话与后果；
    * 每章仍要有主推进/变化/章末钩子；主支线可交织，可带可选支线触点/闲笔；
    * 修稿/审稿不得把有功能的闲笔、玩梗、支线触点当低价值冗余删掉；
    * 自埋伏笔：自然埋 0–2 条、有证据、可回收；不强制每章埋。
  - `buildForeshadowBlock({tone})` 可放 rhythm 或 foreshadow.mjs。
- `threads.mjs`
  - `buildThreadBlock({plotlines, chapters, currentChapterId, planChapters, lastTouchedByPlotline?, openForeshadows})` → 文本块：当前章所属线（若有）、按“久未触达/已停滞”排序的 1–2 条可触达支线（带 60–120 字摘要/最近触达章/计划章）、可选 0–1 支线触点 + 0–1 日常闲笔落点、禁止提前写后续章目标、不强制每章碰支线。
  - `dueSubplots({plotlines, chapters, currentChapterId, planChapters})` 导出便于测试。
  - 不依赖 DB；数据由调用方传入。`chapters` 行可含 `id,position,plotline_id,title,summary,content?`；写作状态用 `lastTouchedByPlotline`（Map/对象）传入，未传时从章节已有正文非空推断。
- `foreshadow.mjs`
  - `buildForeshadowGuide({tone, genre})`、`MAX_NEW_FORESHADOWS = 2`；`selectForeshadowCandidates(changes)` 纯过滤/去重辅助（供 G1/G2/G3 使用）。
- `index.mjs` 导出 `buildNarrativeBlocks({work, plotlines, chapters, currentChapterId, planChapters, openForeshadows, lastTouchedByPlotline})` 返回 `{rhythm, threads, foreshadow}`（genre 块由 G1 单独生成）。
- 测试：`tests/narrative/*.test.mjs` 或 `scripts/test-narrative-core.mjs`（node:test 或现有风格均可），零外部依赖。

## 6. 红线目录研究（G6，不碰生产代码以外文件）

- 允许写入：`ai/editing/ai-flavor-corpus.json`、`ai/editing/ai-flavor-redlines.mjs`、`ai/editing/ai-flavor-formats.mjs`、`docs/ai-flavor-redline-sources.md`、`scripts/test-ai-flavor-redlines.mjs`。
- 执行要求：
  - 用 web_search/web_fetch（必要时 playwright 抓公开页）多组中英文关键词检索；只收录搜索结果/抓取页面中**明确写出或举例**的 AI 味词、短语、句式、段落格式；不得凭模型记忆新增。
  - 每个来源记录：id、URL、标题、站点、抓取/检索日期、状态（page_fetched / snippet_only / blocked）、原文摘录 quote（来源里出现的词句/例句）。
  - 每条红线记录：key、kind（word|phrase|regex|format）、pattern、note、exceptions（可选）、source_refs（来源 id 数组）、introduced_in。
  - `format` 类型用 `format:<id>` 作为 pattern，匹配函数在 `ai-flavor-formats.mjs` 导出；仅对来源明确描述的格式实现。
  - 来源不足/打不开：不编造；台账如实标状态。目标 ≥10 个独立公开来源；实际不足则报告实际数量。
  - 每条规则必须能用来源里的例句做正例测试，并配正常句负例；测试零模型调用。
  - 导出：`AI_FLAVOR_REDLINE_VERSION`、`SOURCED_AI_FLAVOR_REDLINES`、`AI_FLAVOR_CORPUS`（或从 JSON import）；`ai-flavor-formats.mjs` 导出 `runAiFlavorFormat(pattern, text)`、`AI_FLAVOR_FORMATS`。
- 红线目录的扫描接入由 G1 后续任务完成（`server.js` / `db.js` / `ai/editing/redline-catalog.mjs` 可归 G1）；G6 不要改 server.js/db.js/app.js。

## 7. 手动链路（G2，`public/app.js` + policy 等）

- 手动 AI 写作流程新增：
  1. 蓝图确认后：调用一次 `/api/ai/write`（经 `directAIWrite`）做“AI 设定修改判断”，输入上下文 + 蓝图 + 反馈记录 + 题材/叙事块；要求 JSON `{summary, changes:[...]}`。解析失败则降级为空 changes（不阻断成文），但 UI 提示。
  2. `POST /api/novel/canon/change-sets` 创建 manual draft set。
  3. 成文 prompt 增加 `genre_contract`、`narrative_blocks`、`canon_feedback` 以及“本次设定变更（草稿正典，按此写）”块；修改文案冲突：删除“不得引入不存在的角色/设定/事实”和“不要注水/不得新增未登记具名角色/先停下报告”等旧约束，保留章界/不得为凑字数重复/修稿不得新增等约束。
  4. 成文后再调用一次 `/api/ai/write` 做“成文后设定提取”，得到 changes，`PATCH /api/novel/canon/change-sets/:id` 追加。
  5. `showAIWritingResult` 增加“AI 设定修改”面板：逐条显示 target/op/名称/前后/原因/依据；可接受/拒绝/编辑/填写意见；按钮“按我的设定重新成书”调用 `revise` 后重新成文（循环），旧稿保留草稿；接受并采纳时 `adopt` body 带 `canon_change_set_id` 与 `canon_decisions`，由服务端原子应用。
  6. 反馈通过 `revise` 落 `setting_feedback`；后续设定判断/成文 prompt 带上 `canon_feedback`。
  7. 题材/手感设置入口（作品设置或写作面板）：读取 `GET /api/novel/genre_contract`，可改 genre/world_mode/tone；`PUT` 保存。最小 UI 即可。
  8. 红线管理/命中展示：支持 `format` 类型显示（“AI 味格式”），来源链接/说明（如 API 返回 source），保存保留字段。
- 审稿/修稿规则：`WRITING_DISCIPLINE`、`buildAIWritingBlueprintPrompt`、`buildAIWritingProsePrompt`、审稿 prompt 与 `blocked` 正则：不再把“新增未登记具名角色/地点/妖兽”当硬伤；改为题材内允许并由 AI 自动入设定库；保留与既有设定冲突检查？**作者设定可被 AI 改写**，故改为检查“与本次草稿正典/题材边界冲突”。保留不得提前写后续章、修稿/去AI腔不新增设定。
- `ai/writing/policy.mjs` + app.js fallback 同步：`diag_world_boundary` 允许补全；`allow_human_slack` 扩写为有功能闲笔；不要注水绝对句改为不设配额；新增规则与 fallback 一致（frontend-test 会校验）。
- `ai/memory-compress-prompt.mjs` 允许/保留新角色（由设定库决定）。

## 8. 一键成书链路（G3，`ai/one-click-book/autopilot/**` + `public/one-click-book-view.js`）

- `wizard.mjs`：创建/复用作品时把向导 `genre` 写入 `works.genre`/`genre_source='wizard'`（由 G1 的 provision/服务接口或 G3 直接 SQL 更新？G3 可改 `provision.mjs` 的 INSERT 列，但 G1 的 migrate 必须已有列）。
- `engine.mjs`：
  - `buildBlueprintPrompt`：新增可选输出字段 `canon_changes`（数组，协议同 §2）；prompt 写入题材/叙事块（`genre`, `rhythm`, `threads`）与“题材内 AI 全权改设定”；去掉“单章只写 1 个主场景”硬约束，改为“1 个主线推进 + 可选 0–1 支线触点/闲笔”；仍保留章界/不提前写后续章。
  - 解析 blueprint 保留 `canon_changes`；调用新 dep `stageCanonChanges({run, chapterId, changes, phase:'pre'})`（若 dep 存在），返回 `{change_set_id, items, block}`；把 block 放进 prose prompt（覆盖旧设定）；断点恢复时从 step detail 取回 change_set_id。
  - `buildProposalPrompt` 新增可选 `canon_changes`（同 §2），用于成文后新增/修改/伏笔埋设与回收；解析 `parseProposalOutput` 允许并返回 `canon_changes`（缺省 `[]`，保持旧输出兼容）。调用 `appendCanonChanges({run, chapterId, changeSetId, changes})` 追加到同一 change set；`changeSetId` 为空且 changes 非空时创建。
  - `buildProsePrompt` / `buildRepairPrompt`：注入叙事块、题材块、草稿设定变更块；删除“不得引入上下文中不存在的角色/设定/事实”的绝对禁止，改为“题材内可新增/修改并会入设定库；不得违背题材边界”；保留章界/修稿不新增。
  - `commitChapter` 调用传 `canon_change_set_id`（若有）；`commit.mjs` 校验/摘要包含该字段（可选，缺省为 null，保持旧 digest 兼容？旧测试可能断言 digest；若旧 command 无字段则 digest 不变——仅在存在时加入 canonical 或固定加入空串会改所有旧 digest。建议仅在非空时纳入 digest 与 validate，保持旧命令逐字节兼容）。
  - `buildReviewPrompt` / quality gates：不把有功能闲笔/玩梗/支线触点/未闭合伏笔当硬伤；白名单/issue 码调整谨慎，保持现有失败测试可过。
- 服务端适配（G1，server.js）：
  - 新 deps：`stageCanonChanges({run,chapterId,changes,phase})`、`appendCanonChanges({run,chapterId,changeSetId,changes})`，内部用 G1 canon store；`ocbAutopilotCommitChapter` 在事务内应用 `c.canon_change_set_id`（通过 commit.mjs 传入）并返回 `canon_change_set_id`。
  - 若 dep 缺失（旧测试/旧 run），engine 跳过新步骤保持兼容。
- 前端 `public/one-click-book-view.js`：授权/自动化页增加可见说明“题材内 AI 全权修改设定、角色、伏笔并自动入账（可回滚）”；不需逐项确认。运行详情可展示回滚入口（最小实现）。

## 9. 测试与验收（G5）

- 新增验收脚本建议 `scripts/test-canon-boundary.mjs`（零模型、临时 DB `NOVELSTUDIO_DATA_DIR`）：覆盖
  1) 题材推断/边界/严禁越界；2) change set 全 target 增删改、角色归档、伏笔埋/收、回滚、幂等；3) manual 流程：draft、决策 edit/reject→feedback→revise 重生成、原子采纳；4) OCB 集成：stage/append/commit 自动应用、下一章可见、失败回滚；5) 叙事模块（闲笔/玩梗/支线/伏笔不配额、来源）；6) 红线来源台账审计 + 扫描（新类型、误伤、迁移、旧库保留）。
- 必须运行并通过：
  - `node scripts/ci-offline-checks.mjs`
  - `node scripts/test-narrative-repair.mjs`
  - `node frontend-test.mjs`
  - `node scripts/test-one-click-book-ai.mjs`
  - `node scripts/test-one-click-book-ai-http.mjs`（如需活实例则按仓库约定，报 SKIPPED 不算 PASS）
  - `node .p1-baseline/verify-phase-map.mjs`
  - `node .p1-baseline/check-utf8.mjs`
  - 新测试脚本。
- 不得删除/弱化既有测试；如需更新合理断言，须有契约依据并记录。skipped 不算 passed。

## 10. 写入边界

- G0：文档、阶段地图、最终合入。
- G1：`ai/genre/**`、`ai/canon/**`、`db.js`、`server.js`、`ai/editing/redline-catalog.mjs`（后续红线接入）。`server.js` 只有 G1 改。
- G2：`public/app.js`、`ai/writing/policy.mjs`、`ai/memory-compress-prompt.mjs`、`frontend-test.mjs`。`public/app.js` 只有 G2 改。
- G3：`ai/one-click-book/autopilot/**`、`public/one-click-book-view.js`、`scripts/test-one-click-book-*.mjs`。
- G4：`ai/narrative/**`、`scripts/test-narrative-core.mjs`。
- G6：`ai/editing/ai-flavor-corpus.json`、`ai/editing/ai-flavor-redlines.mjs`、`ai/editing/ai-flavor-formats.mjs`、`docs/ai-flavor-redline-sources.md`、`scripts/test-ai-flavor-redlines.mjs`。
- G5：`scripts/test-canon-boundary.mjs`、`tests/canon-boundary/**`，只读生产代码。
