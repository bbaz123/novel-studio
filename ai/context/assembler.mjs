/**
 * 唯一上下文装配器（P2）。
 *
 * 设计目标（对应 docs/context-contract.md 的不变量）：
 *   I1 装配结果 ≤ 总预算；压不动时**显式标记溢出**，不静默超限。
 *   I2 cap 是正文的硬上界；层在 assembled 中的真实占用 = 标题 + 正文 + 提示语，可核算。
 *   I3 零损失层（fixed）永不参与收缩。
 *   I7 装配结果可复现：输出 manifest（每层的 cap / 正文长 / 实际占用 / 是否截断）。
 *
 * 与旧实现的兼容性：本模块的 renderSection 与收敛循环是**逐字节复刻** server.js 原有的
 * `section()`（:1701-1708）与收敛循环（:1786-1798）——P2 的抽取阶段必须先证明行为等价
 * （用 P1 基线逐字节对照），再谈改进。
 *
 * 纯函数、零依赖、不碰数据库：数据由调用方按层给好，本模块只负责「预算内如何排布」。
 */

import {
  headerOf, truncationNotice, EMPTY_PLACEHOLDER,
  FLEX_ORDER, FLEX_CAPS, TOTAL_BUDGET, computeFloor, RETRIEVAL,
  provenanceOf, trimPriorityOf, LAYERS,
} from './layers.mjs';
import { foundation } from '../one-click-book/autopilot/outline.mjs';
import { estimateTokens, TOKEN_ESTIMATE_NOTE } from './tokens.mjs';
import { verifyContextIntegrity, shortHash } from './integrity.mjs';

/**
 * 每层声明的正文收缩下限（来自 layers.mjs）。调用方（server.js）只传 cap/kind，
 * 不传 floor；若不在这里回落到规格，声明在规格里的 floor 就成了装饰，收敛循环仍会压到
 * FLEX_CAPS 的最小档（400），门控层「保底 600–800」的承诺就不成立。
 */
const FLOOR_BY_ID = new Map(LAYERS.filter((l) => Number.isFinite(l.floor)).map((l) => [l.id, l.floor]));

/**
 * 门控层的 id 清单（单一来源：从层规格派生，不在调用方另抄一份字面量）。
 * 调用方（server.js）用它回答「这次装配实际推进了哪些门控层」，再交给 totalBudgetOf 定预算。
 */
export const GATED_LAYER_IDS = Object.freeze(LAYERS.filter((l) => l.gated === true).map((l) => l.id));

/** 门控层声明 floor 的正文合计：开满门控时总预算为它们预留的正文额度（当前 600+800+800+800 = 3,000）。 */
const GATED_FLOOR_TOTAL = LAYERS
  .filter((l) => l.gated === true)
  .reduce((n, l) => n + (Number.isFinite(l.floor) ? l.floor : 0), 0);

/**
 * 本次装配的总预算（M1b，2026-12-06）。
 *
 * 问题：buildNovelContext 此前从不传 totalBudget，装配器就永远吃「settings = 22,000 /
 * 其它 = 26,000」这一对常量——**没有任何门控层的作品也拿 22,000**，等于替四层门控空出
 * 3,000 字的正文额度，而它们根本不在这次装配里。作者看到的是预算账，模型看到的是多出来的余量。
 *
 * 判据（与 computeFloor 自洽，不写死第二份魔数）：
 *   · 任一门控层在场 → settings 用 TOTAL_BUDGET.settings（22,000；开满时下限 21,508，
 *     只有这一档装得下）；
 *   · 零门控层     → 从上面那档里剔掉「门控层 floor 合计」（当前 600+800+800+800 = 3,000）
 *     → 19,000（= 未开门控时下限 18,173 + 827 余量，与 2026-09-22 校正的历史值一致）；
 *   · 非 settings  → TOTAL_BUDGET.default（26,000；开满门控时下限 24,699 也够）。
 * 为什么按「开/关」两档而不是按实际启用层逐层加减：门控层一旦打开就是作者要看的内容，
 * 开一层也按全额给——否则"少开一层反而少拿那层的 floor 额度"，预算与内容规模反着走。
 *
 * @param {string} mode 'settings' | 'full' | 'continuation' | 'fragment'
 * @param {string[]|Set<string>|null} enabledGated 本次实际推进的门控层 id
 */
export function totalBudgetOf(mode = 'full', enabledGated = null) {
  const enabled = enabledGated == null
    ? []
    : (enabledGated instanceof Set ? [...enabledGated] : [...enabledGated]);
  // 拼错的 id 若被静默忽略，预算就会按「没有门控层」少算 → 收敛循环压穿门控层 floor。
  // 与 computeFloor 同一条处置：响亮失败，不静默少算。
  const unknown = enabled.filter((id) => !GATED_LAYER_IDS.includes(id));
  if (unknown.length) {
    throw new Error(`totalBudgetOf：enabledGated 里有未知或非门控层 id：${unknown.join(', ')}`);
  }
  if (mode !== 'settings') return TOTAL_BUDGET.default;
  return enabled.length ? TOTAL_BUDGET.settings : TOTAL_BUDGET.settings - GATED_FLOOR_TOTAL;
}

/**
 * 渲染一层。
 * @param {number} cap 正文上限
 * @param {{retrievalTool?: string}} [options] 该层的查回工具名（来自 RETRIEVAL），
 *        用于生成**准确**的截断提示——早先写死 novel_lookup，而它查不到长期记忆/事件账本。
 * @returns {{text: string, bodyLength: number, emitted: number, truncated: boolean, empty: boolean}}
 */
export function renderSection(label, text, cap, options = {}) {
  const body = String(text || '');
  if (!body) {
    return { text: `${headerOf(label)}${EMPTY_PLACEHOLDER}`, bodyLength: 0, emitted: 0, truncated: false, empty: true };
  }
  if (cap && body.length > cap) {
    // 注意：提示语追加在 cap 之外（正文严格 ≤ cap）。层在 assembled 中的真实占用因此
    // 恒等于 标题 + cap + 提示语，是可核算的上界。
    return {
      text: `${headerOf(label)}${body.slice(0, cap)}${truncationNotice(body.length, options.retrievalTool)}`,
      bodyLength: body.length, emitted: cap, truncated: true, empty: false,
    };
  }
  return { text: `${headerOf(label)}${body}`, bodyLength: body.length, emitted: body.length, truncated: false, empty: false };
}

/**
 * 在预算内装配各层。
 *
 * @param {Array<{id:string,label:string,text:string,cap:number,kind?:string}>} layers 按渲染顺序；null/undefined 项会被跳过
 * @param {{mode?:string,totalBudget?:number,flexOrder?:string[],flexCaps?:number[]}} [options]
 * @returns {{text:string,manifest:object[],overflow:object|null,shrinkLog:object[],stats:object}}
 */
/**
 * 渲染选项：把该层在 RETRIEVAL 里声明的查回工具带进截断提示语，
 * 让模型看到的是**真实可用**的工具名——早先提示语写死 novel_lookup，
 * 而它覆盖不到长期记忆与事件账本，等于让模型去查一个查不到的地方。
 *
 * ⚠️ P1-07：工具可用性取决于**通道**，不取决于层的声明。
 * 直连通道（`/api/ai/*`）的请求体里没有 `tools` 字段，模型根本调不了任何工具；
 * 但 `assembled` 是两条通道共用的同一段文本，于是直连通道上的截断提示语会指示模型
 * 去调用一个它在这个通道里不存在的工具（`layers.mjs:32` 的"没有查回路径"分支被跳过）。
 * 现在：调用方按通道能力传 `tools: false`，装配器据此**如实**降级提示语。
 */
function renderOptionsOf(layerId, opts = {}) {
  const decl = RETRIEVAL[layerId];
  const toolsAvailable = opts.toolsAvailable !== false;
  return { retrievalTool: toolsAvailable ? ((decl && decl.tool) || '') : '' };
}

export function assemble(layers, options = {}) {
  const mode = options.mode || 'full';
  // M1b：总预算按**本次实际出现的门控层**裁决（调用方显式给 totalBudget 时以它为准）。
  // 这里直接从 layers 自己数门控层，而不是要调用方另传一份清单——否则「层数组里有门控层、
  // 预算却按没有算」这种漂移没有任何地方能发现，只会表现为收敛循环压穿门控层 floor。
  // 与 rows 的 id 口径一致（`l.id || l.label`）：层没写 id 时按 label 也算同一个层。
  const presentGated = (layers || [])
    .filter(Boolean)
    .map((l) => l.id || l.label)
    .filter((id) => GATED_LAYER_IDS.includes(id));
  // P2-02（2026-12-09）：**条件层**（如必达条目层 mandatory）不在 LAYERS 里、也不进 computeFloor
  // 的静态核算，但它们确实要占预算。调用方在层上声明 `countsInBudget: true` 时，把该层 cap
  // 计入本次总预算——否则「必达 cap 12,000 + 其它层已排满」必然突破预算，契约 I1 只能靠 C4 记 warn。
  // 没声明这个字段的层一律不参与，因此既有作品的预算与输出逐字节不变。
  const extraBudget = (layers || [])
    .filter((l) => l && l.countsInBudget === true)
    .reduce((n, l) => n + (Number.isFinite(l.cap) ? l.cap : 0), 0);
  const budget = (options.totalBudget ?? totalBudgetOf(mode, presentGated)) + extraBudget;
  const flexOrder = options.flexOrder || FLEX_ORDER;
  const flexCaps = options.flexCaps || FLEX_CAPS;
  const renderOpts = { toolsAvailable: options.toolsAvailable !== false };

  // 过滤空层（与旧实现的 .filter(Boolean) 一致），保持数组下标与层一一对应
  const rows = layers.filter(Boolean).map((l) => ({
    id: l.id || l.label,
    label: l.label,
    kind: l.kind || 'fixed',
    cap: l.cap,
    // 收缩下限：调用方可显式给；否则按 id 从层规格取（见 FLOOR_BY_ID 的说明）。
    floor: Number.isFinite(l.floor) ? l.floor : (FLOOR_BY_ID.get(l.id) ?? null),
    text: l.text,
    section: null,
    // 与**数据相关**的那一半溯源：这次到底取了哪几行、命中分数如何。
    // 由调用方按层传入（只有它知道），装配器只负责放进清单、不编造。
    sourceIds: Array.isArray(l.sourceIds) ? l.sourceIds : null,
    scores: l.scores && typeof l.scores === 'object' ? l.scores : null,
    note: typeof l.note === 'string' ? l.note : '',
    // M11：必达层自带审计摘要（items / dropped / oversized）。只有给了才进清单——
    // 其它层不带这个字段，Host Contract 的 manifest 字段清单因此保持不变。
    mandatory: l.mandatory && typeof l.mandatory === 'object' ? l.mandatory : null,
  }));
  for (const r of rows) r.section = renderSection(r.label, r.text, r.cap, renderOptionsOf(r.id, renderOpts));

  const sections = rows.map((r) => r.section.text);
  let joined = sections.join('\n\n');
  const initialLength = joined.length;

  // ── 收敛：按弹性层顺序逐档压缩，直到进入预算或压到下限 ──────────────
  const shrinkLog = [];
  if (joined.length > budget) {
    for (const id of flexOrder) {
      if (joined.length <= budget) break;
      const idx = rows.findIndex((r) => r.id === id || r.label === id);
      if (idx < 0) continue;
      for (const cap of flexCaps) {
        if (joined.length <= budget) break;
        // 收缩档位只能缩小声明 cap；不得因 mode/调用方传入更大的 flex cap 而越过层规格。
        const declaredCap = Number.isFinite(rows[idx].cap) ? rows[idx].cap : Infinity;
        // 声明了 floor 的弹性层不得被压到 floor 以下（门控层的保底：先压它，但别把它压没）。
        // 既有弹性层 floor=400 = FLEX_CAPS 最小档，因此这段夹紧对它们没有可观测影响。
        const floor = Number.isFinite(rows[idx].floor) ? rows[idx].floor : 0;
        const appliedCap = Math.min(declaredCap, Math.max(Number(cap), floor));
        rows[idx].section = renderSection(rows[idx].label, rows[idx].text, appliedCap, renderOptionsOf(rows[idx].id, renderOpts));
        rows[idx].shrunk = true; // 记录「被收敛循环压过」——与「被自身 cap 截断」是两件事
        sections[idx] = rows[idx].section.text;
        joined = sections.join('\n\n');
        shrinkLog.push({ id: rows[idx].id, appliedCap, declaredCap: Number.isFinite(declaredCap) ? declaredCap : null, totalAfter: joined.length });
      }
    }
  }

  // ── I1：压到下限仍超限 → 显式标记，不静默 ────────────────────────────
  const overflow = joined.length > budget
    ? { budget, actual: joined.length, over: joined.length - budget,
        hint: '所有弹性层已压到下限仍超出预算：应下调不收缩层的 cap，或提高总预算。' }
    : null;

  // 本次装配里实际出现的层 id：裁剪优先级只在在场的弹性层之间排名
  // （未启用的门控层不在场，不该把 story_tail 的优先级从 1 顶到 5）。
  const presentIds = new Set(rows.map((r) => r.id));

  const manifest = rows.map((r) => {
    const dropped = r.section.bodyLength - r.section.emitted;
    const prov = provenanceOf(r.id);
    const recovery = RETRIEVAL[r.id] || null;
    return {
      id: r.id,
      label: r.label,
      kind: r.kind,
      declaredCap: Number.isFinite(r.cap) ? r.cap : null,   // 声明的正文上限（entity 层为构建函数上限）
      bodyLength: r.section.bodyLength,                     // 原始正文长度
      emitted: r.section.emitted,                           // 实际进入上下文的正文字数
      renderedLength: r.section.text.length,                // 该层在 assembled 中的真实占用
      truncated: r.section.truncated,
      shrunk: !!r.shrunk,                                   // 是否被总预算收敛循环压过（仅弹性层可能为 true）
      empty: r.section.empty,
      dropped,                                              // 被裁掉的正文字数（零损失审计用）
      estimatedTokens: estimateTokens(r.section.text),      // 该层大约占多少 token（估算，不参与裁剪）
      // ── 2026-09-24 起新增（全部为 additive，旧消费方不受影响）──
      // 溯源：这段字从哪来、讲的是哪个时间、怎么选出来的、被裁时怎么取回、为什么它值得占位置
      source: prov ? prov.source : '',
      sourceId: r.sourceIds,                 // 本次实际取用的行 id（null = 该层未声明）
      temporalScope: prov ? prov.temporal_scope : '',
      knowledgeScope: prov ? prov.knowledge_scope : '',
      selection: prov ? prov.selection : '',
      trimPriority: trimPriorityOf(r.id, presentIds),    // 从 FLEX_ORDER/kind 派生，不另设一套数字
      reason: prov ? prov.reason : '',
      knownGap: prov && prov.known_gap ? prov.known_gap : '',
      scores: r.scores,                      // 检索类层的命中分布（如语义召回）
      note: r.note || '',
      // M11：仅必达层有（审计：哪几条送达、哪几条超长/超量被挡）。
      ...(r.mandatory ? { mandatory: r.mandatory } : {}),
      recoveryPath: recovery
        ? { tool: recovery.tool || '', intrinsic: recovery.intrinsic === true,
            endpoint: recovery.endpoint || '', note: recovery.note || '', gap: recovery.gap || '' }
        : null,
      // 「为什么最后是这个样子」——由**实测结果**推导，不是另记一份可能漂移的说明
      outcomeReason: r.section.empty ? '本层没有数据（占位说明）'
        : (dropped > 0
          ? (r.shrunk ? `被总预算收敛压到 ${r.section.emitted} 字（原 ${r.section.bodyLength} 字）`
                      : `超过本层上限，截到 ${r.section.emitted} 字（原 ${r.section.bodyLength} 字）`)
          : '完整进入上下文'),
    };
  });

  const contentId = shortHash(joined);

  const stats = {
    mode,
    budget,
    length: joined.length,
    initialLength,
    layerCount: rows.length,
    truncatedLayers: manifest.filter((m) => m.truncated).length,
    droppedChars: manifest.reduce((n, m) => n + m.dropped, 0),
    shrinkSteps: shrinkLog.length,
    // 2026-09-24 新增（additive）：规模估算。**不参与**任何预算/裁剪决策，只用于横向比较。
    estimatedTokens: estimateTokens(joined),
    tokenEstimateNote: TOKEN_ESTIMATE_NOTE,
  };

  // ── 完整性：清单与文字必须自洽（不合格要响亮，不许"看起来有护栏"）──
  const integrity = verifyContextIntegrity({
    text: joined, manifest, overflow, budget, contextId: contentId,
  });

  // ── 本次装配的信封（request/context 身份 + 预算 + selected/trimmed/excluded）──
  // 「被排除的层」由**层规格**反推：声明了却没进这次装配的层，以及它为什么不在。
  // 门控层（gated）不进 excluded：它在未打开开关的作品里**根本不属于这一套层**，
  // 列进"被排除的层"会让每部作品的信封凭空多一条，也会误导读者以为"这次本可以有它"。
  const excluded = LAYERS
    .filter((spec) => !presentIds.has(spec.id) && spec.gated !== true)
    .map((spec) => ({
      id: spec.id,
      label: spec.label,
      reason: (mode === 'settings' && spec.skipInSettings)
        ? '本模式（settings：设定类生成）按层规格跳过该层'
        : '本次没有该层的数据（条件层未命中 / 构建结果为空）',
    }));

  const envelope = {
    requestId: options.requestId || '',
    contextId: contentId,
    workId: options.workId ?? null,
    chapterId: options.chapterId ?? null,
    mode,
    budget,
    length: joined.length,
    estimatedTokens: stats.estimatedTokens,
    tokenEstimateNote: TOKEN_ESTIMATE_NOTE,
    selected: manifest.map((m) => m.id),
    trimmed: manifest.filter((m) => m.truncated || m.dropped > 0).map((m) => ({
      id: m.id,
      dropped: m.dropped,
      emitted: m.emitted,
      bodyLength: m.bodyLength,
      recoveryTool: m.recoveryPath ? (m.recoveryPath.tool || '') : '',
      recoveryIntrinsic: !!(m.recoveryPath && m.recoveryPath.intrinsic),
    })),
    excluded,
    integrity,
  };

  // M10：POV 视角模式（只在调用方显式告知时出现）。为什么走"条件字段"而不是常驻字段：
  // Host Contract 1.23.0 冻结了 envelope 的字段清单，常驻新字段会让契约对账报红；
  // 条件写入让契约测试（直接调 assemble、不传该选项）保持逐字段一致，同时 API 消费者看得到它。
  if (options.perspectiveMode === 'author' || options.perspectiveMode === 'character') {
    envelope.perspective_mode = options.perspectiveMode;
  }

  return { text: joined, manifest, overflow, shrinkLog, stats, contextId: contentId, integrity, envelope };
}

/**
 * M2b：剧情线—事件关联摘要（outline 层里每条剧情线后面追加的一行）。
 *
 * 为什么单独抽成纯函数：这段字直接进模型上下文，三条判据（最多 3 条、每条 ≤60 字、
 * 必须带 role 标签）只有在离线单测里才能逐条核对；写在 server.js 的 SQL 循环里就只能靠肉眼。
 * 为什么**没有任何关联时必须返回空串**：outline 层的文本要与此功能接入前逐字节一致
 * （见 .p1-baseline/test-assembler.mjs 的冻结断言）——空串拼回原行，不产生任何额外字符。
 *
 * @param {Array<{role?:string,summary?:string}>|null} rows 按 position 排好序的关联行
 * @param {{max?:number,perEvent?:number}} [opts]
 * @returns {string} 一行摘要；没有关联时为空串
 */
export function plotlineEventDigest(rows, { max = 3, perEvent = 60 } = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && String(r.summary || '').trim());
  if (!list.length) return '';
  const shown = list.slice(0, max).map((r) => {
    const role = String(r.role || '').trim();
    // 摘要里的换行会破坏「一行」的承诺（也会让层内排版散架），先压成空格再截断。
    const summary = String(r.summary || '').replace(/\s+/g, ' ').trim().slice(0, perEvent);
    return `[${role}] ${summary}`;
  });
  return `　关联事件：${shown.join('｜')}`;
}

/**
 * outline 层里**一条剧情线**的正文（含可选的关联事件摘要行）。
 *
 * 这段模板原样搬自 server.js 的 outline 循环：`temporal` 分支保留 T5 的三种形态
 * （有时态状态 / 有游标但该线未登记 / 未启用游标），一字未改；未启用游标时仍按
 * `p.summary.slice(0, 200)` 截断。搬出来的唯一理由是要让"没有关联时逐字节一致"
 * 变成可断言的性质，而不是靠读代码相信。
 *
 * @param {{kind?:string,title?:string,summary?:string}} plotline
 * @param {{temporal?:boolean,state?:{state?:string,summary?:string}|null,digest?:Array|null}} [options]
 * @returns {string}
 */
export function renderOutlinePlotline(plotline, { temporal = false, state = null, digest = null } = {}) {
  const p = plotline || {};
  const kindLabel = p.kind === 'side' ? '支线' : '主线';
  let text;
  if (temporal) {
    // M12（2026-12-06）：时态引擎启用后，作者在剧情线上改的 summary 不会被采用（以已确认状态为准）。
    // 这本身是设计（状态才是权威），但**静默丢弃**会让作者以为自己改的东西模型看见了。
    // 判据：两处都非空且不相等 → 在行尾标注不一致；相同或任一侧为空 → 不加字（保持旧输出）。
    const authorSummary = String(p.summary || '').trim();
    const stateSummary = String(state?.summary || '').trim();
    // 2026-12-08 修（P2-05）：判据必须与上一行注释一致——「相同**或任一侧为空** → 不加字」。
    // 原写法只挡了 authorSummary 为空，没挡 stateSummary 为空：状态侧没有摘要时（很常见，
    // 状态只登记了 state 没登记 summary），每一行剧情线都会被追加「不一致，以状态为准」，
    // 而作者摘要是这一层唯一可用的摘要。漏判会让"误标"变成常态，真不一致反而没人信。
    const diverged = !!state && !!authorSummary && !!stateSummary && authorSummary !== stateSummary;
    text = `【${kindLabel}】${p.title}${state
      ? `：${String(state.state || '状态未登记').slice(0, 60)}${state.summary ? `｜${state.summary.slice(0, 160)}` : ''}`
      : '：（截至本章时态状态未登记；旧摘要不采用）'}${diverged ? '（作者摘要与已确认状态不一致，以状态为准）' : ''}`;
  } else {
    text = `【${kindLabel}】${p.title}${p.summary ? `：${p.summary.slice(0, 200)}` : ''}`;
  }
  const appendix = plotlineEventDigest(digest);
  return appendix ? `${text}\n${appendix}` : text;
}

/**
 * P3.4：按章收窄的 outline 层正文（纯函数，可离线断言）。
 *
 * 为什么需要它：outline 层是「全部卷 + 全部剧情线 + 全部章节」，240 章的作品撞上 2,800 字的
 * cap 会被从尾部截断——模型看到的是一部被切掉尾巴的大纲，而不是「这一章该写什么」，
 * 而它同时还在被要求"不要提前实现后续章目标"（P3.1）。收窄口径（方案 §P3.4）：
 *   · 卷行保留（章节归属/卷名是判断位置的必要信息，且很短）；
 *   · 本章所属剧情线给完整摘要——复用 `renderOutlinePlotline` 的**无时态**分支，
 *     与旧输出同源同格式，避免"两套剧情线模板"漂移；
 *   · 其它剧情线（含其它主线）只给标题：它们是"别处的进展"，本章写不到，占位必须让给正文目标；
 *   · 章节只列本章 ±1 章，并带上向导 plan 里的 goal（±1 章回答的是"上一章写到哪、下一章接什么"）；
 *   · 末尾一句「其余 N 章仅用于避免矛盾」，把省略掉的章明确成"不是本章任务"，而不是"不存在"。
 *
 * 为什么是纯函数：三条性质（当前线摘要进得去、其它线只剩标题、±1 章之外不出现）只有在
 * 离线单测里才能逐条核对；写在 server.js 的 SQL 循环里就只能靠肉眼看一次。
 * 为什么**不改**既有渲染：调用方（T5b 的 server.js）**未传 chapterPlan 时根本不调用本函数**，
 * 既有 outline 层因此保持逐字节不变——这是接线轮的前置条件，不是本函数的责任。
 *
 * @param {object} [o]
 * @param {Array<{title?:string,summary?:string}>} [o.volumes] 卷行（保留）
 * @param {Array<{id?:any,kind?:string,title?:string,summary?:string}>} [o.plotlines] 剧情线
 * @param {Array<{id?:any,position?:number,title?:string,summary?:string}>} [o.chapters] 全章行（与旧 outline 同源）
 * @param {{chapters?:Array,currentIndex?:number}|Array|null} [o.chapterPlan] 向导 plan 章条（含 goal/plotline_id）
 * @param {number|null} [o.currentIndex] 本章在 `chapters` 里的下标（0 基）；省略时取 `chapterPlan.currentIndex`
 * @param {any} [o.currentPlotlineId] 本章所属剧情线 id；省略时从 plan 对应章条取 `plotline_id`
 * @param {((p:object)=>Array|null)|null} [o.digestOf] 关联事件行（可选，与旧层同源）
 * @param {number} [o.window] ±N 章（默认 1，与方案一致）
 * @param {number} [o.maxChapterSummary] 章条没有 goal 时的摘要截断（默认 120，与旧层一致）
 * @param {number} [o.maxGoalChars] plan goal 的截断（默认 120；goal 本身 ≤240 字）
 * @returns {string} outline 层正文（不含层标题；层标题由调用方按层包装）
 */
export function renderPlanScopedOutline({
  volumes = [],
  plotlines = [],
  chapters = [],
  chapterPlan = null,
  outline = null,
  currentIndex = null,
  currentPlotlineId = null,
  digestOf = null,
  window = 1,
  maxChapterSummary = 120,
  maxGoalChars = 120,
} = {}) {
  const planChapters = Array.isArray(chapterPlan)
    ? chapterPlan
    : (Array.isArray(chapterPlan?.chapters) ? chapterPlan.chapters : []);
  const chapterRows = Array.isArray(chapters) ? chapters : [];
  const rawIndex = currentIndex === null || currentIndex === undefined ? chapterPlan?.currentIndex : currentIndex;
  const current = (rawIndex === null || rawIndex === undefined || !Number.isFinite(Number(rawIndex)))
    ? null
    : Math.max(0, Math.floor(Number(rawIndex)));

  // 章条 ↔ plan 章条：按**数组序**（第 pos+1 章），再按 chapter_id 兜底。
  // 为什么不用 `chapter.position`：provision 写的是 1 基位置、而 POST /api/chapters 允许 0 基，
  // 两种混在同一条时间线上；而计划里的 index（buildRunPlan / selectExistingChapters）一律按
  // "第几条"编号，所以这里必须跟它同口径，否则 240 章作品的 goal 会整体错位一章。
  const planEntryFor = (chapter, pos) => {
    if (chapterPlan && chapter?.id) {
      const match = planChapters.find(p=>Number(p.chapter_id)===Number(chapter.id));
      if (match) return match;
    }
    const number = pos + 1;
    const byNumber = planChapters.find((p) => Number(p?.index) === number);
    if (byNumber) return byNumber;
    const id = Number(chapter?.id) || 0;
    return id ? (planChapters.find((p) => Number(p?.chapter_id) === id) || null) : null;
  };

  const lines = [];
  for (const v of Array.isArray(volumes) ? volumes : []) {
    if (!v) continue;
    lines.push(`【卷】${v.title}${v.summary ? `：${String(v.summary).slice(0, 200)}` : ''}`);
  }

  // 本章所属剧情线：显式给了就用；否则从 plan 的对应章条取 plotline_id（无则视为没有归属线）。
  const planCurrent = current === null ? null : planEntryFor(chapterRows[current], current);
  const explicitId = currentPlotlineId === null || currentPlotlineId === undefined ? null : currentPlotlineId;
  const planId = planCurrent?.plotline_id ?? null;
  const plotlineList = (Array.isArray(plotlines) ? plotlines : []).filter(Boolean);
  let currentId = explicitId ?? planId;
  if (chapterPlan && current !== null) {
    currentId = Number(planId) || Number(explicitId) || Number(chapterRows[current]?.plotline_id) || null;
    const line = plotlineList.find(p=>Number(p.id)===currentId);
    const idAt = i => Number(planEntryFor(chapterRows[i],i)?.plotline_id || chapterRows[i]?.plotline_id);
    let first = current, last = current;
    while (first>0 && idAt(first-1)===currentId) first--;
    while (last+1<chapterRows.length && idAt(last+1)===currentId) last++;
    const next = plotlineList.find(p=>Number(p.id)===idAt(last+1));
    const progress = line
      ? `${String(line.title).slice(0,48)}（第${first+1}–${last+1}章），阶段内 ${current-first+1}/${last-first+1}`
        + (next ? `，下一阶段 ${String(next.title).slice(0,48)}（第${last+2}章起）` : '')
      : 'OUTLINE_BINDING_MISSING：本章无有效挂靠';
    const head = [`【结构进度】第${current+1}章 / 共${chapterRows.length}章，${progress}`,
      '【全书故事基石】'+foundation(outline)];
    if (line) head.push(`【${line.kind==='side'?'支线':'主线'}】${String(line.title).slice(0,80)}：${String(line.summary || '').slice(0,1200)}`);
    const from = Math.max(0,current-window), to = Math.min(chapterRows.length-1,current+Number(window));
    for (let i=from;i<=to;i++) {
      const c = chapterRows[i], future = i>current;
      // 旧新书向导的同线相邻计划保留既有提示契约。阶段编排只给未来章标题。
      const showGoal = !future || (chapterPlan.legacyPreview && idAt(i)===currentId);
      const goal = showGoal ? String(planEntryFor(c,i)?.goal || '').slice(0,maxGoalChars) : '';
      const body = goal || (!future && (c.written == null || c.written) ? String(c.summary || '').slice(0,maxChapterSummary) : '');
      head.push(`${future?'【未来章·禁止写入】':''}第${i+1}节${current===i?'★':''} ${String(c.title || '').slice(0,60)}${body?'：'+body:''}`);
    }
    const remaining = chapterRows.length-(to-from+1);
    if (remaining>0) head.push(`（其余 ${remaining} 章仅用于避免矛盾，不得提前写入正文）`);
    for (const p of plotlineList) if (p!==line) head.push(`【${p.kind==='side'?'支线':'主线'}】${String(p.title || '').slice(0,60)}`);
    for (const v of volumes) if (v) head.push('【卷】'+v.title+(!chapterPlan.strict && v.summary ? '：'+String(v.summary).slice(0,200) : ''));
    return head.join('\n').slice(0,2800);
  }
  // 归属未知时的兜底：**第一条主线**（没有主线就用第一条）。
  // 为什么不一降到底（全都只给标题）：那一层的摘要就整段消失了——作者会看到"大纲层只剩几个线名"，
  // 连"这本书在讲什么"都没有了。宁可给一条最可能相关的线完整摘要，其余仍然只给标题。
  if (currentId === null || currentId === undefined) {
    const fallback = plotlineList.find((p) => p.kind !== 'side') || plotlineList[0] || null;
    currentId = fallback ? (fallback.id ?? null) : null;
  }
  let markedCurrent = false;
  for (const p of plotlineList) {
    // 只给标题的那几行必须与 renderOutlinePlotline 的标签口径一致（【主线】/【支线】）。
    const kindLabel = p.kind === 'side' ? '支线' : '主线';
    const isCurrent = !markedCurrent && currentId !== null && currentId !== undefined && String(p.id ?? '') === String(currentId);
    if (isCurrent) {
      markedCurrent = true;
      lines.push(renderOutlinePlotline(p, {
        temporal: false,
        digest: typeof digestOf === 'function' ? digestOf(p) : null,
      }));
    } else {
      lines.push(`【${kindLabel}】${p.title || ''}`);
    }
  }

  const span = Math.max(0, Number(window) || 0);
  const listed = [];
  if (current !== null && chapterRows.length) {
    const from = Math.max(0, current - span);
    const to = Math.min(chapterRows.length - 1, current + span);
    for (let i = from; i <= to; i += 1) listed.push(i);
  }
  for (const i of listed) {
    const c = chapterRows[i] || {};
    const number = Number(c.position ?? i) + 1;
    const goal = String(planEntryFor(c, i)?.goal ?? '').trim();
    const prefix = current !== null && i > current ? '【未来章·禁止写入】' : '';
    const marker = i === current ? '★' : '';
    // 有 goal 就只给 goal：这一章"要写什么"比它的旧摘要更权威；占位章（无 goal）回落到摘要，
    // 免得 ±1 章里出现一行什么都没有的空条目。
    const body = goal
      ? `：${goal.slice(0, maxGoalChars)}`
      : (c.summary ? `：${String(c.summary).slice(0, maxChapterSummary)}` : '');
    lines.push(`${prefix}第${number}节${marker} ${c.title || ''}${body}`);
  }

  const rest = chapterRows.length - listed.length;
  if (rest > 0) lines.push(`（其余 ${rest} 章仅用于避免矛盾，不得提前写入正文）`);
  return lines.join('\n');
}

/**
 * M4：人物弧里程碑 → story_state 层追加块（纯函数，可离线断言）。
 *
 * 为什么是纯函数：这一块有四条互斥的准入判据（phase / 章索引 / 出场角色 / 长度预算），
 * 每条都有对应的**阴性验收**（planned 不进、未来章不进、非出场角色不进、超长不散架）。
 * 写在 buildNovelContext 的 SQL 循环里就只能靠手工 curl 看一次，判据漂移没人发现。
 *
 * 输入 rows 来自 `character_arcs LEFT JOIN characters`：
 *   { id, character_id, character_name, milestone, phase, chapter_index }
 * 输出：空串（没有任何可注入的弧）或一段带标题的文本块，块总长 ≤ maxTotalChars。
 *
 * 准入：
 *   · phase 必须 `achieved`——planned 是计划，不是已发生的事实，一律不注入；
 *   · chapter_index 必须可定位（≥0）且 ≤ currentChapterIndex——未来章不注入（本项阴性验收）；
 *   · 给了 characterIds 时只保留这些角色（= 本次场景阵容里的「出场角色」）；
 *   · 每个角色最多 maxPerCharacter 条，每条截 maxCharsEach 字；总长超预算时**整行跳过**，
 *     不把某条里程碑截成半句（半句比没有更容易误导）。
 *
 * 为什么取"最近的"而不是"最早的"：弧是成长轨迹，模型最需要知道「这个人最近变成了什么样」；
 * 取最早两条会让第 3 章之后的成长永远进不了上下文。
 */
export function buildCharacterArcBlock(arcs, {
  currentChapterIndex = null,
  characterIds = null,
  maxPerCharacter = 2,
  maxCharsEach = 60,
  maxTotalChars = 400,
} = {}) {
  const list = Array.isArray(arcs) ? arcs : [];
  if (!list.length) return '';
  if (currentChapterIndex === null || currentChapterIndex === undefined) return '';
  const current = Number(currentChapterIndex);
  if (!Number.isFinite(current)) return '';
  const allowed = characterIds == null
    ? null
    : new Set((Array.isArray(characterIds) ? characterIds : [...characterIds]).map((v) => Number(v)));
  const byCharacter = new Map();
  for (const arc of list) {
    if (!arc) continue;
    if (String(arc.phase) !== 'achieved') continue;
    const chapterIndex = arc.chapter_index === null || arc.chapter_index === undefined ? null : Number(arc.chapter_index);
    if (!Number.isFinite(chapterIndex) || chapterIndex < 0) continue; // 没定位到章 = 不是"已发生"的坐标
    if (chapterIndex > current) continue;                             // 未来章不注入
    const characterId = Number(arc.character_id);
    if (!Number.isFinite(characterId)) continue;
    if (allowed && !allowed.has(characterId)) continue;               // 非出场角色不注入
    const milestone = String(arc.milestone || '').replace(/\s+/g, ' ').trim();
    if (!milestone) continue;
    const entry = byCharacter.get(characterId) || {
      characterId,
      name: String(arc.character_name || '').trim() || `#${characterId}`,
      items: [],
    };
    entry.items.push({ chapterIndex, arcId: Number(arc.id) || 0, text: milestone.slice(0, maxCharsEach) });
    byCharacter.set(characterId, entry);
  }
  if (!byCharacter.size) return '';
  const HEADER = '【人物弧里程碑（已达成，截至本章）】';
  const lines = [];
  let used = HEADER.length;
  for (const entry of [...byCharacter.values()].sort((a, b) => a.characterId - b.characterId)) {
    entry.items.sort((a, b) => a.chapterIndex - b.chapterIndex || a.arcId - b.arcId);
    const picked = entry.items.slice(-Math.max(1, maxPerCharacter));
    if (!picked.length) continue;
    const line = `${entry.name}：${picked.map((x) => x.text).join('；')}`;
    if (used + 1 + line.length > maxTotalChars) break; // 预算耗尽：宁可少一个角色，不截成半句
    lines.push(line);
    used += 1 + line.length;
  }
  if (!lines.length) return '';
  return `${HEADER}\n${lines.join('\n')}`;
}

export { computeFloor };
