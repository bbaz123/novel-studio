/**
 * 上下文分层规格 —— **唯一来源**。
 *
 * 在 P2 之前，同一份层规格存在于两个地方：`server.js` 的 `buildNovelContext`
 * （2026-09-21 起为 14 层，含 terms）与 `docs` 里的散文描述；`.p1-baseline/context-floor.mjs` 是 P1 冻结的
 * **快照副本**，用于对照。本文件是「活」的那一份，装配器与预算核算都从这里读。
 *
 * 术语（P2 起明确化，见 docs/context-contract.md）：
 *   - `cap`      = **正文上限**（不含层标题与截断提示语）
 *   - `rendered` = 层标题 + 正文 + （被截断时的）提示语 = 该层在 assembled 中占用的真实字符数
 *   - 预算与收敛一律按 `rendered` 计算，因此 cap 不是「凭感觉」的数字，而是可核算的。
 *
 * `kind`：
 *   fixed   不参与收缩（零损失承诺的内容本身）
 *   flex    参与收缩，`floor` 为其正文收缩下限
 *   cond    条件层：数据缺失时整层不存在
 *   entity  层正文上限由构建函数决定（如角色卡的 5 级降级），此处声明其实际上限
 */

/**
 * 截断提示语：在不损失正文的前提下，让模型知道「这里被截断了」以及**用什么工具取回全文**。
 *
 * P5 更正：早先这句写死了「可用 novel_lookup 查证」——而 novel_lookup **覆盖不到长期记忆与
 * 事件账本**（它检索的是词条/章节/角色/剧情线/世界观/人物关系）。提示在误导模型：
 * 它照着去查只会一无所获。现在提示语由该层在 RETRIEVAL 里声明的工具生成；
 * 没有查回路径的层如实说明，不编一个查不到的工具名。
 */
export const truncationNotice = (originalLength, retrievalTool) =>
  `\n…（本层共 ${originalLength} 字，已按预算截断；${
    retrievalTool
      ? `如需精确内容可用 ${retrievalTool} 查证`
      : '被截掉的部分当前没有查回路径（已知缺口）'
  }）`;

/** 层标题渲染：`【label】\n` */
export const headerOf = (label) => `【${label}】\n`;

/** 空层占位（保持层的存在感，避免模型以为「没有这一类信息」与「这类信息为空」是一回事）。 */
export const EMPTY_PLACEHOLDER = '（无）';

/**
 * 层规格。顺序即渲染顺序。
 * `mode` 字段声明该层在哪些模式下出现；缺省表示所有模式。
 */
export const LAYERS = [
  { id: 'work', label: '作品', kind: 'fixed', cap: 900,
    source: 'works.title/description + 目标字数/总章数/结构/视角' },
  { id: 'outline', label: '卷/剧情线/章节进度（大纲）', kind: 'flex', cap: 2800, floor: 400,
    source: 'volumes + plotlines + chapters(title/summary)' },
  { id: 'memory', label: '长期记忆（已发生的故事摘要）', kind: 'fixed', cap: 2200,
    source: 'story_memories（版本化）' },
  { id: 'recall', label: '相关记忆检索（语义召回）', kind: 'cond', cap: 1400,
    source: 'OpenViking find（top-8 / 阈值 0.3 / 每段截 300 字）' },
  // ⚠ gated: true —— 共享资料库层（跨作品写作资料）：作品显式打开 library_enabled:<workId>
  // 才存在（与 story_state 同口径：未开启的作品 assembled/manifest 逐字节不变）。
  // 资料永不 canon：层标题与条目标注一律写明「参考资料（非本书事实）」（见 ai/library/ 与
  // recall-meta.mjs 的资料分支）。P0 实测：find 文件级命中、取回窗口 = 前 30 行。
  // 2026-12-06（M1 预算账）：4 个门控层从 kind:'cond' 改为 kind:'flex' + 声明 floor。
  // 它们仍然只在显式打开时才进入层列表（未打开时逐字节等价不变），区别在于**打开后可以被
  // 总预算收缩**：floor 是其正文收缩下限（装配器按此夹紧档位），而 computeFloor(mode) 默认
  // 仍不计入它们。不改的话，开满 4 层时可用性下限会被算成 29,875（fixedBody 把 cap 全算满），
  // 远超 TOTAL_BUDGET 的 26,000——预算常量与核算脱节。
  { id: 'library', label: '参考资料（非本书事实）', kind: 'flex', cap: 1200, floor: 600, gated: true,
    source: 'OpenViking find（共享资料根 top-4 / 阈值 0.40 / 每条 300 字 / 前 30 行）' },
  { id: 'events', label: '最近事件（事件账本）', kind: 'fixed', cap: 1800,
    source: 'story_events 近 30 条 × 每条 200 字' },
  { id: 'foreshadows', label: '未闭合伏笔（写作时必须照顾）', kind: 'fixed', cap: 1200,
    source: 'story_events kind=foreshadow 未回收 ≤20 × 160 字' },
  { id: 'scene', label: '当前场景', kind: 'cond', cap: 1200, skipInSettings: true,
    source: 'chapters（position/title/summary/author_note）' },
  { id: 'blueprint', label: '本章蓝图（写作必须遵守）', kind: 'cond', cap: 1500, skipInSettings: true,
    source: 'chapters.blueprint_json（5 字段各截 600 字）' },
  { id: 'story_tail', label: '前文衔接', kind: 'flex', cap: 1600, capContinuation: 4000, floor: 400,
    skipInSettings: true, source: 'chapters.content 尾部' },
  { id: 'characters', label: '出场角色卡', kind: 'entity', cap: Infinity, entityCap: 4000,
    entityCapNote: "buildCharacterCards(chars, entityCapOfId('characters'))：5 级字段降级 + 兜底提示语", source: 'characters（评分制选 ≤16）' },
  { id: 'relations', label: '人物关系', kind: 'cond', cap: 800,
    source: 'character_relations（仅出场角色之间）' },
  { id: 'world', label: '激活的世界观设定（优先级排列）', kind: 'flex', cap: 3000, floor: 400,
    source: 'world_entries（pinned/关键词命中 ≤30 × 每条 600 字）' },
  { id: 'terms', label: '相关设定词条（写作约束）', kind: 'cond', cap: 800,
    source: 'terms（标题/标签/正文关键词命中 ≤12 × 每条 300 字，按命中权重排序）' },
  // ⚠ gated: true —— 这是一层**门控层**：只有当作品显式打开「确定性故事状态」开关时，
  // 调用方才会把它推进层列表。未打开的作品里它**根本不存在**（不是 emitted:false），
  // 因此 assembled、manifest、excluded 三者都与它出现之前逐字节一致。
  { id: 'story_state', label: '故事状态（正典/时间线/契约/知识边界）', kind: 'flex', cap: 2400, floor: 800, gated: true,
    source: 'story_facts + story_timeline_entries + chapter_contracts + character_knowledge + story_entities' },
  // ⚠ gated: true —— R07 编辑规则层：作者在「创作上下文 → 编辑规则」里显式打开后才推进层列表。
  // 未打开的作品里它**根本不存在**（不是 emitted:false），assembled/manifest/excluded 与它出现之前逐字节一致。
  { id: 'edit_rules', label: '编辑规则（保护规则 / 档位 / 能力 / 题材档）', kind: 'flex', cap: 2400, floor: 800, gated: true,
    source: 'ai/editing/rules.mjs（本项目自写规则资产；版本与 hash 见 /api/novel/editing）' },
  // ⚠ gated: true —— R09 作者意图 / 文风证据层：作品里有作者意图或启用的样文时才推进层列表。
  // 没有这些数据的作品里它**根本不存在**（不是 emitted:false）：assembled/manifest/excluded 与接入前逐字节一致。
  { id: 'author_intent', label: '作者意图与文风证据（长期方向/阶段重点/本章意图 + 样文风格统计）', kind: 'flex', cap: 2400, floor: 800, gated: true,
    source: 'author_intents + author_samples/style_profiles（作者侧数据；样文只作风格证据，不是本书事实）' },
  { id: 'redlines', label: '写作风格红线', kind: 'fixed', cap: 4000,
    source: 'writing_redlines + style_positive' },
];

/**
 * **条件层**：会真的产生 manifest 行、但**不属于** `LAYERS` 固定规格的层 id。
 *
 * 目前只有一个：`mandatory`（M11 必达条目层，由「本章 active 契约 + 置顶世界观条目」动态产生）。
 * 它必须在 `PROVENANCE` 里声明溯源（完整性检查 C7 只认这张表，缺了就每章一条 warn），
 * 但**不能**进 `LAYERS`——那会改变层数、层序与 `computeFloor` / `totalBudgetOf` 的核算口径。
 *
 * 留这个清单的唯一理由：让 `.p1-baseline/test-context-manifest.mjs` 的
 * 「PROVENANCE 里没有多余的层」继续能抓**拼错的 id**（白名单之外的多余键照样判红）。
 */
export const CONDITIONAL_LAYERS = ['mandatory'];

/**
 * 收缩顺序（按 id）。顺序即优先级：先压门控层（作品可关掉的「可选层」），再压前文衔接，
 * 最后压大纲与世界观——**核心层排在后面，越晚被压**。
 *
 * 门控层未启用时根本不在本次装配里，收敛循环按 id 找不到就跳过；manifest 的
 * `trimPriority` 由 `trimPriorityOf(id, presentIds)` 按「本次实际出现的层」重排，
 * 因此未开门控的作品里 `story_tail` 的优先级仍是 1——manifest 与该层接入前逐字节一致。
 */
export const FLEX_ORDER = ['library', 'story_state', 'edit_rules', 'author_intent', 'story_tail', 'outline', 'world'];

/** 收缩档位（正文 cap 的逐档下调）。 */
export const FLEX_CAPS = [2400, 1600, 800, 400];

/**
 * 每层的「查回路径」——契约 I4 的可断言形式：**凡被裁剪，必须能查回原文**。
 *
 * 这是零损失承诺唯一站得住的落地方式：装配器允许裁掉某层的一部分，前提是模型
 * 有工具能把那部分取回来。没有路径的层，其裁剪就是真实损失。
 *
 *   tool       模型侧工具名（null = 当前**没有**查回路径 → I4 缺口）
 *   endpoint   服务端端点（供 verify-retrieval.mjs 实测，而不是只看声明）
 *   full       true 表示该端点返回整份内容（用于「返回长度 ≥ 被裁长度」的断言）
 *   countable  可按条数核对的表/类型（用于「返回条数 ≥ 装配采用的条数」的断言）
 *   gap        已知的覆盖缺口（诚实标注，不假装完整）
 */
export const RETRIEVAL = {
  work:        { tool: 'novel_works', note: '作品元信息本身很小，实际不会被裁' },
  outline:     { tool: 'novel_lookup', note: '被省略的中间章节可用标题/摘要关键词检索到' },
  memory:      { tool: 'novel_memory_read', endpoint: '/api/story_memory', full: true },
  recall:      { tool: null, intrinsic: true, note: '本层自身就是检索结果，没有更上层原文可查（非缺口）' },
  library:     { tool: 'novel_library', endpoint: '/api/novel/library/search', note: '资料被预算截断时可用 novel_library 按关键词/分类查回原文（GET /api/novel/library/doc 读全文窗口）' },
  events:      { tool: 'novel_events', endpoint: '/api/novel/events', countable: 'story_events' },
  foreshadows: { tool: 'novel_foreshadows', endpoint: '/api/novel/foreshadows?status=all', countable: 'foreshadow' },
  scene:       { tool: 'novel_lookup', note: '章节标题/摘要可检索' },
  blueprint:   { tool: 'novel_lookup', endpoint: '/api/search', note: 'P3 起 blueprint_json 纳入检索字段；章节结果本就带该行，模型可读回蓝图全文' },
  story_tail:  { tool: 'novel_lookup', note: '章节正文可检索（正文本身完整存在库里）' },
  characters:  { tool: 'novel_lookup', gap: '背景可检索，但 mes_example / system_prompt / appearance 不在检索字段内' },
  relations:   { tool: 'novel_lookup', endpoint: '/api/search', note: 'P3 起新增 relations 检索桶（含双方姓名与描述全文）' },
  world:       { tool: 'novel_lookup', endpoint: '/api/search', note: 'P3 新增 world_entries 检索桶' },
  terms:       { tool: 'novel_lookup', endpoint: '/api/search', countable: 'terms', note: '搜索端点含 terms 桶；被抽选掉的词条可用 novel_lookup 查回' },
  // 2026-09-21：原 gap（“端点只回红线、不回 work.style_positive”）已补——
  // /api/novel/redlines 与 novel_style_contract 现在同时返回正向风格契约，查回路径与装配路径同源。
  redlines:    { tool: 'novel_style_contract', endpoint: '/api/novel/redlines', countable: 'writing_redlines' },
  story_state: { tool: 'novel_state', endpoint: '/api/novel/story_state', note: '整块状态可用 GET /api/novel/story_state 读回；逐条事实/时间线/契约各有专用端点' },
  edit_rules:  { tool: 'novel_context', endpoint: '/api/novel/editing', note: '规则块是宿主的静态规则资产（本项目自写）；GET /api/novel/editing 可读回目录、原文与版本/hash' },
  author_intent: { tool: 'novel_context', endpoint: '/api/novel/author_intent', note: '意图原文、样文原文与风格证据可用 GET /api/novel/author_intent 读回（含装配预算截断前的样文证据）' },
};

/**
 * 决策 D8-#5：语义召回"期望有却没拿到"的缺口原因（没有缺口则返回空串）。
 *
 * 为什么这条判据住在内核模块而不是 server.js 里：
 * 它同时决定**三件事**——装配时是否往上下文插显式占位层、`/api/novel/context` 与
 * `/api/ai_context` 是否向界面报告缺口。三处必须同源，否则会出现
 * "上下文里插了占位、界面却说一切正常"这种自相矛盾。放在这里还能被**离线单测**。
 *
 * 刻意**不**把这两种算作缺口：
 *   - `disabled`：配置主动停用（是意图，不是意外）；
 *   - `empty`：查询为空，本来就没有可检索的东西。
 * 给它们插占位只会让每轮上下文多一层噪声，而噪声会让真正重要的缺口提示被忽略。
 */
export const RECALL_GAP_CN = {
  'no-hits': '检索没有命中（可能索引还没建，或本作品确实没有相关内容）',
  unavailable: '记忆服务当前不可用',
  error: '检索过程出错',
  // R04：检索回来了，但全部条目被来源校验（跨书 / 未来章 / 候选内容 / 布局不明）拦下。
  // 必须显式说明——"全部被拦"和"本来就没有"是两件事，静默成 no-hits 会让作者以为索引是空的。
  filtered: '召回结果全部未通过来源校验（跨书内容、未来章节或候选/草稿内容不得进入上下文）',
};

/** @param {{enabled?:boolean,status?:string}} recall getSemanticRecall 的返回值 */
export function recallGapReason(recall) {
  return recall && recall.enabled === true ? (RECALL_GAP_CN[recall.status] || '') : '';
}

/**
 * 总预算（正文+标题+提示语 的合计上界）。
 *
 * ⚠️ 这不是「凭感觉」的数字：**先算可执行下限，再定值**。历史失误 1：settings 曾设 12,000，
 * 而下限已 >13,000，收敛循环永远压不到，常量误导。下限由 `computeFloor(mode)` 自动核算。
 *
 * 2026-09-22 校正：新增 `terms` 层（相关设定词条，cap 800）后，settings 档下限从
 * 17,356 涨到 **18,173**，**越过了当时的 18,000**——`test-assembler.mjs` 的「预算可达」
 * 断言与文档对账同时报红。处置：抬预算到 **19,000**（= 现行下限 + 827 余量，与上一版
 * 18,000 相对 17,356 的 644 余量同量级，取整到千位便于人记）。
 * 为什么不反过来「压小某个质量层去迁就旧常量」：settings 档保留的都是**设定类生成必须看到**
 * 的层（角色卡/长期记忆/事件/伏笔/词条/红线），为迁就一个过期常量去压缩它们，
 * 是拿形式上的达标换真实的质量损失。
 * 口径见 `docs/context-contract.md` §三；回归判据在 `.p1-baseline/test-assembler.mjs`
 * 与 `harness-plugins/novel-writing/test/smoke.mjs` 的「大作品 settings 必须收敛」断言。
 *
 * 2026-12-06 校正（M1 上下文预算账）：4 个门控层由 `cond`（cap 全量计入下限）改为 `flex`
 * （floor 600/800/800/800）。开满门控时 settings 下限 = 默认下限 18,173 + 4 层标题/分隔/截断
 * 提示 335 + floor 合计 3,000 = **21,508**，旧常量 19,000 **不可达**。按同一条规则处置：
 * 抬到 **22,000**（= 下限 + 492 余量），**不动 floor**——门控层打开时它们本就是作者要看的
 * 质量内容，压到 400 字以下等于用形式达标换内容缺失。full 档开满门控 = 24,699 ≤ 26,000，
 * 不需要动；未开门控时下限仍是 21,364 / 18,173（逐字节不变）。
 */
export const TOTAL_BUDGET = { settings: 22000, default: 26000 };

/**
 * 某层在给定模式下的**正文 cap**。
 * 注意 entity 层返回的是 `cap`（= Infinity），不是 `entityCap`：角色卡的真实边界由
 * `buildCharacterCards` 内部保证，层渲染不再二次截断（否则会与既有输出不一致）。
 * `entityCap` 只用于预算核算与文档说明。
 */
export function capOf(layer, mode = 'full') {
  if (mode === 'continuation' && layer.capContinuation) return layer.capContinuation;
  return layer.cap;
}

/** 按 id 取层规格（单点来源的入口：调用方不要再抄一遍常量）。 */
function layerById(layerId) {
  return LAYERS.find((l) => l.id === layerId) || null;
}

/** 按 id 取正文 cap；找不到该层时返回 Infinity（与本模块对未知层的既有态度一致）。 */
export function capOfId(layerId, mode = 'full') {
  const l = layerById(layerId);
  return l ? capOf(l, mode) : Infinity;
}

/**
 * 按 id 取**实体层**的正文上限（`entityCap`）。
 *
 * ⚠️ 存在的理由：这个上限不是装配器强制的，而是由**构建函数**保证的
 * （角色卡走 `buildCharacterCards(chars, cap)` 的 5 级降级）。此前 `server.js` 里
 * 另写了一份字面量 `buildCharacterCards(sceneCharacters, 4000)`，与这里的 `entityCap: 4000`
 * 构成**同一常量的两份拷贝**——改了这边、忘了那边，预算核算就会与实际渲染脱节，
 * 而契约里只留了一句"改动时要同步"的注释，没有任何检查。
 * 现在把取值收成单点：调用方必须用本函数拿值，`verify-layer-constants.mjs` 会拦住字面量。
 */
export function entityCapOfId(layerId) {
  const l = layerById(layerId);
  return l?.entityCap ?? Infinity;
}

/** 某层是否在给定模式下出现。 */
function presentIn(layer, mode) {
  if (mode === 'settings' && layer.skipInSettings) return false;
  return true;
}

/** 提示语长度的核算样本：取 6 位数字 + **所有层里最长的查回工具名**，作为安全上界。 */
const NOTICE_SAMPLE_LENGTH = 999999;
export const noticeSampleLength = () => {
  // ⚠️ 不能写死某个工具名当"最长"——早先写死 `novel_memory_read`(17)，
  // 而 `novel_style_contract`(20)、`novel_foreshadow_update`(23) 更长，
  // 导致红线层的真实渲染长度**超出核算上界**（单元测试抓到的）。
  // 现在从 RETRIEVAL 派生，新增工具时自动跟上。
  const longest = Object.values(RETRIEVAL).reduce((n, r) => Math.max(n, (r.tool || '').length), 0);
  return truncationNotice(NOTICE_SAMPLE_LENGTH, 'x'.repeat(longest)).length;
};
/** 提示语的字面前缀（`…（本层共 `），供对照工具按结构归一提示语，避免手写正则踩字符差异。 */
export const noticePrefix = () => truncationNotice(1, 'X').slice(0, truncationNotice(1, 'X').indexOf('1'));

/**
 * **预算核算**用的「该层正文上限」。
 * 与 capOf 的区别：entity 层的 `cap` 是 Infinity（层渲染不做二次截断），
 * 但预算必须按它声明的实体上限（entityCap）计，否则下限会算成 Infinity。
 *
 * ⚠️ 这里依赖一个**跨模块约定**：entity 层的正文确实不超过 entityCap，
 * 而那个边界由**构建函数**保证（`buildCharacterCards(chars, entityCapOfId('characters'))`），
 * 不是由装配器保证的。该取值已是**单点**（构建函数从本模块取），
 * 由 `.p1-baseline/verify-layer-constants.mjs` 拦住任何在别处重写的字面量。
 */
export function budgetCapOf(layer, mode = 'full') {
  if (layer.kind === 'entity') return layer.entityCap ?? Infinity;
  return capOf(layer, mode);
}

/**
 * 可执行下限：所有不收缩层的正文上限 + 收缩层下限 + 标题开销 + 层间分隔 + 截断提示语开销。
 * 规则来自历史失误 1：凡设预算常量，先算「可执行下限」，再定值。
 */
export function computeFloor(mode = 'full', { includeGated = false, enabledGated = null } = {}) {
  // 门控层（gated）默认**不计入**可执行下限：未打开开关的作品里它根本不存在，
  // 把它算进 fixedBody 会让所有既有作品的下限凭空变化（预算行为就不是等价的了）。
  //
  // `enabledGated`：本次装配**实际启用**的门控层 id（数组或 Set），与 `includeGated` 取并集。
  // 为什么需要它：`includeGated` 只能回答「全开」这一种情形，而作者可能只开了其中一两层；
  // 按实际启用层核算，才能让「这作品的下限 ≤ 预算」这条断言对每种开关组合都成立。
  //   不传              → 未开门控（与旧值逐字节一致）
  //   {enabledGated:[…]} → 只计这些门控层
  //   {includeGated:true}→ 全部打开
  const enabled = enabledGated == null
    ? null
    : (enabledGated instanceof Set ? enabledGated : new Set(enabledGated));
  if (enabled != null) {
    // 拼错的 id 若被静默忽略，核算就会少算一层而断言仍然"通过"——这是最坏的一类假绿。
    const unknown = [...enabled].filter((id) => !LAYERS.some((l) => l.id === id && l.gated === true));
    if (unknown.length) throw new Error(`computeFloor：enabledGated 里有未知或非门控层 id：${unknown.join(', ')}`);
  }
  const present = LAYERS.filter((l) => presentIn(l, mode)
    && (l.gated !== true || includeGated || (enabled != null && enabled.has(l.id))));
  const headerTotal = present.reduce((n, l) => n + headerOf(l.label).length, 0);
  const separatorTotal = Math.max(0, present.length - 1) * 2;
  let fixedBody = 0;
  let flexFloorBody = 0;
  let noticeTotal = 0;
  for (const l of present) {
    if (l.kind === 'flex') {
      flexFloorBody += l.floor;
      noticeTotal += noticeSampleLength(); // 压到下限必然触发提示语
    } else {
      fixedBody += budgetCapOf(l, mode);
    }
  }
  return { mode, headerTotal, separatorTotal, fixedBody, flexFloorBody, noticeTotal,
    floor: headerTotal + separatorTotal + fixedBody + flexFloorBody + noticeTotal };
}

/** 层的渲染上界（正文 cap + 标题 + 提示语）：这才是「该层在 assembled 里最多占多少」。 */
export function renderedCapOf(layer, mode = 'full') {
  // entity 层**没有层级上界**：它的正文由构建函数产生（角色卡走 buildCharacterCards 的
  // 5 级降级 + 4000 上限），而装配器按 cap=Infinity 不截断（P2 已按此实测等价）。
  // 这里如实返回 Infinity，而不是拿 entityCap 冒充一个该层并未强制的上界——
  // 早先那样做会被单元测试判为「上界被突破」，因为那个上界本来就不存在。
  if (layer.kind === 'entity') return Infinity;
  const cap = capOf(layer, mode);
  if (!Number.isFinite(cap)) return Infinity;
  return headerOf(layer.label).length + cap + noticeSampleLength();
}

// ══════════════════════════════════════════════════════════════════════════════
// Context Provenance（2026-09-24 · 主体 V2 的 P0）
//
// 「关键上下文必须可追溯来源」在没有这张表时是句愿望：清单里只有「第 9 层占了 1600 字」，
// 没人能回答「这 1600 字是从哪张表的哪些行来的、为什么它在、要是没有它我该怎么取回来」。
// 于是「上下文被裁了」与「上下文本来就没有」在事后完全无法区分。
//
// 这张表**刻意只放与数据无关的事实**（来源表 / 时间视角 / 选择方式 / 为什么需要它）；
// 与**数据相关**的那一半（具体是哪几行、命中分数）由调用方按层传进来
// （`assemble()` 的 `sourceIds` / `scores`），因为只有 server.js 知道这次取了哪些行。
//
// 字段口径：
//   source            来源表/数据源（人类可读）
//   temporal_scope    这一层讲的是**哪个时间**的事：past 已发生 / present 正在写 / future 尚未回收 / plan 作者的规划 / work 作品元信息 / any 不限
//   knowledge_scope   知识来源：author 作者录入 / derived 由正文或工具派生 / mixed 两者都有
//   selection         这一层是怎么选出内容的：direct 全量直取 / recent 取最近 N 条 /
//                     keyword 关键词命中 / retrieval 语义召回 / pinned 作者置顶
//   reason            为什么这一层值得占上下文（一句话说清它防的是哪种质量损失）
//   known_gap         已知的覆盖缺口（诚实标注；没有就不写）
// ══════════════════════════════════════════════════════════════════════════════

export const PROVENANCE = {
  work: {
    source: 'works', temporal_scope: 'work', knowledge_scope: 'author', selection: 'direct',
    reason: '作品身份与写作参数（目标字数/总章数/结构/视角）：没有它模型不知道自己在写什么',
  },
  outline: {
    source: 'volumes + plotlines + chapters(title/summary)', temporal_scope: 'plan',
    knowledge_scope: 'author', selection: 'direct',
    reason: '作者已经排好的卷/线/章进度，防"写着写着忘了自己排到哪"',
    known_gap: '超长作品（>70 章）只列前 30 + 最近 40，中间的章由 novel_lookup 查回',
  },
  memory: {
    source: 'story_memories', temporal_scope: 'past', knowledge_scope: 'mixed', selection: 'direct',
    reason: '已发生的故事摘要（版本化、可回滚）：长篇里唯一能覆盖"几十章前发生了什么"的层',
  },
  recall: {
    source: 'OpenViking 作品子树', temporal_scope: 'any', knowledge_scope: 'derived',
    selection: 'retrieval',
    reason: '语义召回：补固定分层漏掉的旧章正文/词条/角色卡；不可用时插显式占位而不是静默消失',
  },
  library: {
    source: 'OpenViking 共享资料库（作者显式导入；novel-studio-library 根）', temporal_scope: 'any',
    knowledge_scope: 'author', selection: 'retrieval',
    reason: '跨作品共享的写作参考资料（方法/素材/范例）：需要专业细节时给模型可引用的依据；资料不是本书事实，永不进入正典判定',
    known_gap: '默认关闭：作品未打开 library_enabled 时没有这一层；导入后约 30 秒内可能召回不到（异步索引，P0 实测 wait:true 阻塞 28.9s）',
  },
  events: {
    source: 'story_events', temporal_scope: 'past', knowledge_scope: 'mixed', selection: 'recent',
    reason: '事件账本近 30 条：防"上一章刚发生的事这一章当作没发生"',
  },
  foreshadows: {
    source: 'story_events(kind=foreshadow, 未回收)', temporal_scope: 'future',
    knowledge_scope: 'mixed', selection: 'direct',
    reason: '未闭合伏笔：埋的线没人回收是长篇最常见的崩法之一',
  },
  scene: {
    source: 'chapters(position/title/summary/author_note)', temporal_scope: 'present',
    knowledge_scope: 'author', selection: 'direct',
    reason: '当前这一章的作者意图与状态，写作的锚点',
  },
  blueprint: {
    source: 'chapters.blueprint_json', temporal_scope: 'present', knowledge_scope: 'derived',
    selection: 'direct',
    reason: '本章蓝图（写作必须遵守）：防止成文跑偏到别的情节',
  },
  story_tail: {
    source: 'chapters.content（上一章/本章已写部分）', temporal_scope: 'past+present',
    knowledge_scope: 'author', selection: 'recent',
    reason: '前文衔接：文风、人称、刚写完的那句话的直接延续；弹性层，预算不足时**第一个**被压',
  },
  characters: {
    source: 'characters（评分制选出场角色）', temporal_scope: 'present',
    knowledge_scope: 'author', selection: 'keyword',
    reason: '出场角色卡（身份/性格/当前状态）：防"第 3 章死掉的配角又出场"这类状态错乱',
  },
  relations: {
    source: 'character_relations（仅出场角色之间）', temporal_scope: 'present',
    knowledge_scope: 'author', selection: 'direct',
    reason: '人物关系：称呼与立场写错是最扎眼的设定漂移',
  },
  world: {
    source: 'world_entries（pinned + 关键词命中）', temporal_scope: 'any',
    knowledge_scope: 'author', selection: 'keyword',
    reason: '激活的世界观设定：作者显式置顶的与本章相关的设定优先',
  },
  terms: {
    source: 'terms（标题/标签/正文关键词命中）', temporal_scope: 'any',
    knowledge_scope: 'author', selection: 'keyword',
    reason: '相关设定词条：设定类生成本身就靠它，写作时也用来约束专名与口径',
  },
  story_state: {
    source: 'story_facts + story_timeline_entries + chapter_contracts + character_knowledge + story_entities',
    temporal_scope: 'present', knowledge_scope: 'mixed', selection: 'direct',
    reason: '确定性故事状态：正典切片 / 时间线 / 本章契约 / 角色知识边界 / 伏笔状态——防「第 3 章死掉的人第 12 章又出场」这类跨章崩坏',
    known_gap: '只放**当前章节点看得见**的条目（future 一律不进）；被截断时可用 novel_state / 各专用端点读回全文',
  },
  edit_rules: {
    source: 'ai/editing/rules.mjs（宿主自写的规则资产，不是作品数据）', temporal_scope: 'plan',
    knowledge_scope: 'author', selection: 'direct',
    reason: '编辑规则块（保护规则 / 编辑档位 / 七项能力 / 题材档）：防「精修把作者的声音改没」与「反 AI 腔改写引入新套路」',
    known_gap: '默认关闭：未打开的作品没有这一层；规则文本是宿主静态资产，可用 GET /api/novel/editing 读回目录与版本/hash',
  },
  author_intent: {
    source: 'author_intents + author_samples + style_profiles（作者侧：意图与文风证据）', temporal_scope: 'plan+present',
    knowledge_scope: 'author', selection: 'direct',
    reason: '作者意图（长期/阶段/本章）与文风证据：让生成贴着作者自己的方向与笔法走，本章具体意图可覆盖较泛偏好但不静默取消长期硬约束',
    known_gap: '默认关闭：作品没有任何作者意图与启用样文时没有这一层；样文只做风格统计与风格证据，**不进入** story_facts/事件/角色知识（负向测试见 test-author-style.mjs）',
  },
  redlines: {
    source: 'writing_redlines + works.style_positive', temporal_scope: 'any',
    knowledge_scope: 'author', selection: 'direct',
    reason: '写作风格红线与正向风格契约：写作与审稿两条通道同源',
  },
  // M11（2026-12-08 修）：必达层的溯源声明。
  // 必达层**故意不在 LAYERS 里**：它不是固定规格，而是由「本章 active 契约 + 置顶世界观条目」
  // 动态产生的；加进 LAYERS 会改变层数、层序与 computeFloor / totalBudgetOf 的预算核算，影响面完全不同。
  // 但 manifest 的 `source` 只从这张表取（assembler.mjs: `source: prov ? prov.source : ''`），
  // 缺这一条时 C7 会判「无溯源声明：mandatory」→ 每次真实章节装配都落一条 warn，
  // integrity 从 PASS 掉到 WARNING（既有验收 golden-novel 8c 因此转红、告警疲劳）。
  // 所以这里**只补溯源**，不动层规格。
  mandatory: {
    source: 'chapter_contracts（本章 active 契约）+ world_entries(is_pinned)', temporal_scope: 'present',
    knowledge_scope: 'author', selection: 'direct',
    reason: '作者确认的不可变规则与本章强制契约：必须整条送达、装不下就停——防「设定静默缺席」导致的写偏',
    known_gap: '必达层不在 LAYERS 里，因此**不参与** computeFloor 的静态下限核算；它改由层上的 countsInBudget 单独加进本次装配的总预算（P2-02），所以"下限 ≤ 预算"那条静态断言覆盖不到它',
  },
};

/** 取某层的溯源声明（未知层返回 null，由调用方决定怎么处理——不编造）。 */
export function provenanceOf(layerId) {
  return PROVENANCE[layerId] || null;
}

/**
 * 裁剪优先级：**从既有事实派生，不另设一套数字**。
 *
 *   never  零损失层（不参与收缩；被压就是契约违反）
 *   1..n   弹性层按 `FLEX_ORDER` 的位置（1 = 最先被压）
 *   null   条件层/实体层：不参与收缩循环，只在自身 cap 处截断
 *
 * 为什么派生而不是手写一张优先级表：手写的那张一旦与 `FLEX_ORDER` 不一致，
 * 清单会开始描述一个不存在的世界（"这层优先级是 2"而实际最后才压它）。
 *
 * `presentIds`（可选）：本次装配**实际出现**的层 id 集合。给了它就只在在场的弹性层之间
 * 排名——未启用的门控层不在本次装配里，不该把 `story_tail` 从 1 顶到 5，否则
 * 「未开门控时 manifest 逐字节不变」就不成立了。不传则退回静态序号（旧行为）。
 */
export function trimPriorityOf(layerId, presentIds = null) {
  const layer = layerById(layerId);
  if (!layer) return null;
  if (layer.kind === 'fixed') return 'never';
  const idx = FLEX_ORDER.indexOf(layerId);
  if (idx < 0) return null;
  if (!presentIds) return idx + 1;
  let rank = 0;
  for (let i = 0; i <= idx; i++) if (presentIds.has(FLEX_ORDER[i])) rank++;
  return rank || idx + 1;
}
