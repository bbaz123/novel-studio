#!/usr/bin/env node
/**
 * 装配器单元测试（P5 补齐）。
 *
 * 为什么需要：在此之前，装配器只有「在真实/压力数据上跑基线」这一种验证——
 * 那覆盖的是**典型路径**。以下边界从未被测过：
 *   · `context_overflow`（压到下限仍超预算）—— 我在 P2/P4 报告里承认它"从未被真实用例触发过"；
 *   · 没有查回路径的层，截断提示是否正确如实说明（而不是编一个查不到的工具名）；
 *   · 弹性层收缩是否**只**动弹性层、且按 FLEX_ORDER 顺序；
 *   · `computeFloor()` 与 `renderedCapOf()` 两条核算路径是否自洽。
 *
 * 纯离线、零依赖、不碰数据库。用法: node .p1-baseline/test-assembler.mjs
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LAYERS, FLEX_ORDER, FLEX_CAPS, TOTAL_BUDGET, RETRIEVAL,
  computeFloor, renderedCapOf, capOf, truncationNotice, headerOf, EMPTY_PLACEHOLDER,
} from '../ai/context/layers.mjs';
import {
  assemble, renderSection,
  totalBudgetOf, GATED_LAYER_IDS, plotlineEventDigest, renderOutlinePlotline, buildCharacterArcBlock,
} from '../ai/context/assembler.mjs';
import { mandatoryDeliveryProblems } from '../ai/context/mandatory.mjs';

let passed = 0;
const failures = [];
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failures.push({ name, detail }); console.log(`  ✗ ${name}${detail ? '  — ' + detail : ''}`); }
};

// ── renderSection ───────────────────────────────────────────────────────
console.log('\n【renderSection】');
{
  const empty = renderSection('测试层', '', 100);
  check('空正文渲染为占位符', empty.text === `${headerOf('测试层')}${EMPTY_PLACEHOLDER}` && empty.empty === true);

  const fits = renderSection('测试层', 'x'.repeat(50), 100);
  check('正文未超 cap 时不截断', fits.truncated === false && fits.emitted === 50);

  const over = renderSection('测试层', 'x'.repeat(500), 100, { retrievalTool: 'novel_events' });
  check('正文超 cap 时正文严格等于 cap', over.emitted === 100 && over.truncated === true);
  check('截断提示写明声明的查回工具', over.text.includes('novel_events'), over.text.slice(-60));

  const noTool = renderSection('测试层', 'x'.repeat(500), 100, { retrievalTool: '' });
  check('无查回路径时如实说明（不编造工具名）',
    noTool.text.includes('没有查回路径') && !/novel_/.test(noTool.text), noTool.text.slice(-60));

  const inf = renderSection('测试层', 'x'.repeat(500), Infinity);
  check('cap=Infinity 不截断（角色卡层的行为）', inf.truncated === false && inf.emitted === 500);
}

// ── assemble：常规路径 ──────────────────────────────────────────────────
console.log('\n【assemble · 常规】');
{
  const layers = [
    { id: 'work', label: '作品', kind: 'fixed', cap: 900, text: 'w'.repeat(100) },
    { id: 'memory', label: '长期记忆（已发生的故事摘要）', kind: 'fixed', cap: 2200, text: 'm'.repeat(100) },
  ];
  const r = assemble(layers, { mode: 'full' });
  check('文本 = 各段以空行相连', r.text === `${headerOf('作品')}${'w'.repeat(100)}\n\n${headerOf('长期记忆（已发生的故事摘要）')}${'m'.repeat(100)}`);
  check('未超预算时无 overflow', r.overflow === null);
  check('manifest 与文本自洽', r.manifest.reduce((n, m) => n + m.renderedLength, 0) + (r.manifest.length - 1) * 2 === r.text.length);
  check('空层被过滤（不产生空段）', assemble([null, undefined, { id: 'work', label: '作品', kind: 'fixed', cap: 900, text: 'a' }]).manifest.length === 1);
}

// ── assemble：收敛只动弹性层 ────────────────────────────────────────────
console.log('\n【assemble · 收敛】');
{
  const layers = [
    { id: 'memory', label: '长期记忆（已发生的故事摘要）', kind: 'fixed', cap: 2200, text: 'm'.repeat(2200) },
    { id: 'story_tail', label: '前文衔接', kind: 'flex', cap: 1600, text: 't'.repeat(4000) },
    { id: 'redlines', label: '写作风格红线', kind: 'fixed', cap: 4000, text: 'r'.repeat(4000) },
  ];
  // 预算刚好卡在：fixed 合计 6200 + 弹性层原样会超 → 必须压 story_tail
  const budget = 7000;
  const r = assemble(layers, { mode: 'full', totalBudget: budget });
  const mem = r.manifest.find((m) => m.id === 'memory');
  const red = r.manifest.find((m) => m.id === 'redlines');
  const tail = r.manifest.find((m) => m.id === 'story_tail');
  check('零损失层未被收缩（I3）', mem.emitted === 2200 && red.emitted === 4000);
  check('弹性层被收缩', tail.emitted < 1600, `emitted=${tail.emitted}`);
  check('收缩后仍在预算内', r.text.length <= budget, `${r.text.length} vs ${budget}`);
  check('收缩档位来自 FLEX_CAPS',
    FLEX_CAPS.includes(tail.emitted) || tail.emitted === 1600, `emitted=${tail.emitted}`);
}

// ── assemble：溢出必须显式报告（此前从未被触发过）────────────────────────
console.log('\n【assemble · 溢出（P2 起一直是"防御性、未触发"的分支）】');
{
  // 不收缩层本身就超预算 → 弹性层压到下限也无济于事 → 必须报 overflow，不得静默
  const layers = [
    { id: 'memory', label: '长期记忆（已发生的故事摘要）', kind: 'fixed', cap: 2200, text: 'm'.repeat(2200) },
    { id: 'events', label: '最近事件（事件账本）', kind: 'fixed', cap: 1800, text: 'e'.repeat(1800) },
  ];
  const budget = 1000; // 远低于不收缩层之和
  const r = assemble(layers, { mode: 'full', totalBudget: budget });
  check('超预算时产出 overflow 标记', r.overflow !== null);
  check('overflow 带预算/实际/超出量',
    r.overflow && r.overflow.budget === budget && r.overflow.actual === r.text.length && r.overflow.over === r.text.length - budget,
    JSON.stringify(r.overflow));
  check('overflow 时正文未被静默截断（零损失层不动）',
    r.manifest.every((m) => m.kind !== 'fixed' || m.emitted === m.bodyLength));
  check('overflow 时给出可执行的提示', !!(r.overflow && r.overflow.hint));

  // 反向：压得动的时候不应误报 overflow
  const ok = assemble([
    { id: 'story_tail', label: '前文衔接', kind: 'flex', cap: 1600, text: 't'.repeat(1600) },
  ], { mode: 'full', totalBudget: 600 });
  check('压得动时不误报 overflow', ok.overflow === null && ok.text.length <= 600);
}

// ── 预算核算自洽 ────────────────────────────────────────────────────────
console.log('\n【预算核算】');
{
  for (const mode of ['full', 'continuation', 'fragment', 'settings']) {
    const f = computeFloor(mode);
    const budget = mode === 'settings' ? TOTAL_BUDGET.settings : TOTAL_BUDGET.default;
    check(`[${mode}] 可执行下限 < 总预算（预算可达）`, f.floor < budget, `floor=${f.floor} budget=${budget}`);
  }
  check('continuation 的下限与 full 相同（只有弹性层 cap 变化）',
    computeFloor('continuation').floor === computeFloor('full').floor);
  check('settings 的层数少于 full',
    computeFloor('settings').headerTotal < computeFloor('full').headerTotal);

  // renderedCapOf 必须 ≥ 任何真实渲染结果——否则 I2 的核算上界失去意义
  let boundHolds = true;
  for (const spec of LAYERS) {
    const mode = 'full';
    const cap = capOf(spec, mode);
    const body = 'x'.repeat(Number.isFinite(cap) ? cap + 5000 : 5000);
    const rendered = renderSection(spec.label, body, cap, { retrievalTool: (RETRIEVAL[spec.id] || {}).tool || '' }).text.length;
    const bound = renderedCapOf(spec, mode);
    if (Number.isFinite(bound) && rendered > bound) { boundHolds = false; failures.push({ name: `renderedCapOf 上界被突破: ${spec.id}`, detail: `${rendered} > ${bound}` }); }
  }
  check('renderedCapOf 是所有层真实渲染长度的上界', boundHolds);
}

// ── 层规格自身的一致性 ──────────────────────────────────────────────────
console.log('\n【层规格一致性】');
{
  check('FLEX_ORDER 里的每个 id 都存在且是 flex 层',
    FLEX_ORDER.every((id) => { const s = LAYERS.find((l) => l.id === id); return s && s.kind === 'flex'; }));
  check('每个 flex 层都声明了 floor', LAYERS.filter((l) => l.kind === 'flex').every((l) => Number.isFinite(l.floor)));
  check('FLEX_CAPS 单调递减', FLEX_CAPS.every((c, i) => i === 0 || c < FLEX_CAPS[i - 1]));
  check('每个层 id 都有 RETRIEVAL 声明', LAYERS.every((l) => RETRIEVAL[l.id] !== undefined),
    LAYERS.filter((l) => !RETRIEVAL[l.id]).map((l) => l.id).join(','));
  check('声明了 tool 的层其 endpoint 或 note 至少有一个',
    LAYERS.every((l) => { const r = RETRIEVAL[l.id]; return !r.tool || r.endpoint || r.note || r.gap; }));
  check('截断提示句由工具名参数化（不再写死）',
    truncationNotice(100, 'novel_events').includes('novel_events') && !truncationNotice(100, 'x').includes('novel_lookup'));
}

// ── 门控层（M1）：预算账、收缩顺序、关闭时逐字节等价 ────────────────────
console.log('\n【门控层 · 预算账（M1）】');
{
  const gated = LAYERS.filter((l) => l.gated === true);
  const gatedIds = gated.map((l) => l.id);
  check('门控层共 4 个', gatedIds.length === 4, gatedIds.join(','));
  check('门控层改为 flex 且声明了 floor（可收缩但保底）',
    gated.every((l) => l.kind === 'flex' && Number.isFinite(l.floor)),
    gated.map((l) => `${l.id}:${l.kind}/${l.floor}`).join(','));
  check('门控层在 FLEX_ORDER 最前，核心层相对顺序不变',
    FLEX_ORDER.slice(0, gatedIds.length).join(',') === gatedIds.join(',')
    && FLEX_ORDER.slice(gatedIds.length).join(',') === 'story_tail,outline,world',
    FLEX_ORDER.join(' → '));

  // 默认口径（不传 opts）必须与改动前逐值一致：既有作品的预算行为不变。
  const fullOff = computeFloor('full').floor;
  const settingsOff = computeFloor('settings').floor;
  check('默认（不计门控）与旧值逐值一致：full=21364 / settings=18173',
    fullOff === 21364 && settingsOff === 18173, `${fullOff} / ${settingsOff}`);
  check('enabledGated 为空 = 默认（没有额外层，核算不变）',
    computeFloor('full', { enabledGated: [] }).floor === fullOff
    && computeFloor('settings', { enabledGated: [] }).floor === settingsOff);
  check('enabledGated 接受 Set 与数组等价',
    computeFloor('full', { enabledGated: new Set(['story_state']) }).floor
    === computeFloor('full', { enabledGated: ['story_state'] }).floor);
  check('enabledGated 拼错 id 必须响亮失败（不得静默少算一层）', (() => {
    try { computeFloor('full', { enabledGated: ['story-state'] }); return false; }
    catch (e) { return /未知或非门控层/.test(e.message); }
  })());

  const fullAll = computeFloor('full', { includeGated: true }).floor;
  const settingsAll = computeFloor('settings', { includeGated: true }).floor;
  check('开满 4 个门控层：full 下限 ≤ 总预算（M1 核心）',
    fullAll <= TOTAL_BUDGET.default, `floor=${fullAll} budget=${TOTAL_BUDGET.default}`);
  check('开满 4 个门控层：settings 下限 ≤ 总预算（M1 核心）',
    settingsAll <= TOTAL_BUDGET.settings, `floor=${settingsAll} budget=${TOTAL_BUDGET.settings}`);

  const fullStory = computeFloor('full', { enabledGated: ['story_state'] }).floor;
  const settingsStory = computeFloor('settings', { enabledGated: ['story_state'] }).floor;
  check('单开 story_state：settings 不越顶', settingsStory <= TOTAL_BUDGET.settings, `floor=${settingsStory}`);
  check('单开 story_state：full 不越顶', fullStory <= TOTAL_BUDGET.default, `floor=${fullStory}`);
  check('enabledGated 只计实际启用的层（单开 < 开满）',
    fullStory < fullAll && settingsStory < settingsAll,
    `${fullStory}<${fullAll} / ${settingsStory}<${settingsAll}`);
}

// ── 门控层（M1）：未启用时装配输出与改动前逐字节相同 ─────────────────────
console.log('\n【门控层 · 未启用时输出不变】');
{
  const label = (id) => LAYERS.find((l) => l.id === id).label;
  const gatedIds = LAYERS.filter((l) => l.gated === true).map((l) => l.id);
  // 这组层里没有任何门控层（改动前 HEAD cac8f068 的同一组输入）。
  const layers = [
    { id: 'memory', label: label('memory'), kind: 'fixed', cap: 2200, text: 'm'.repeat(2200) },
    { id: 'story_tail', label: label('story_tail'), kind: 'flex', cap: 1600, text: 't'.repeat(4000) },
    { id: 'outline', label: label('outline'), kind: 'flex', cap: 2800, text: 'o'.repeat(5000) },
    { id: 'world', label: label('world'), kind: 'flex', cap: 3000, text: 'w'.repeat(5000) },
    { id: 'redlines', label: label('redlines'), kind: 'fixed', cap: 4000, text: 'r'.repeat(4000) },
  ];
  const r = assemble(layers, { mode: 'full', totalBudget: 12000 });
  // 冻结值：改动前（2026-12-06，HEAD cac8f068）实测。改动后必须逐字节相同。
  const FROZEN = {
    sha256: '3a4b544074509d09186cd4021551de5fe42445da0a82b9e321f26982ede81589',
    length: 11414, initialLength: 13814, contextId: '3a4b54407450',
    manifest: [['memory', 2200, 'never'], ['story_tail', 400, 1], ['outline', 1600, 2],
      ['world', 3000, 3], ['redlines', 4000, 'never']],
  };
  const sha = createHash('sha256').update(r.text).digest('hex');
  check('未启用门控层：正文与改动前逐字节相同（sha256）', sha === FROZEN.sha256, `${sha} vs ${FROZEN.sha256}`);
  check('未启用门控层：长度 / 首轮长度 / contextId 与改动前一致',
    r.text.length === FROZEN.length && r.stats.initialLength === FROZEN.initialLength
    && r.contextId === FROZEN.contextId,
    `${r.text.length}/${r.stats.initialLength}/${r.contextId}`);
  check('未启用门控层：manifest 的 emitted / trimPriority 与改动前一致（不因 FLEX_ORDER 扩前缀而重编号）',
    JSON.stringify(r.manifest.map((m) => [m.id, m.emitted, m.trimPriority])) === JSON.stringify(FROZEN.manifest),
    JSON.stringify(r.manifest.map((m) => [m.id, m.emitted, m.trimPriority])));
  check('未启用门控层：收缩日志里没有门控层（它们不在本次装配里）',
    r.shrinkLog.every((s) => !gatedIds.includes(s.id)), r.shrinkLog.map((s) => s.id).join(','));
}

// ── 声明了 floor 的弹性层：收缩档位不得压穿 floor ───────────────────────
console.log('\n【门控层 · floor 保底】');
{
  const label = (id) => LAYERS.find((l) => l.id === id).label;
  const r = assemble([{ id: 'story_state', label: label('story_state'), kind: 'flex', cap: 2400,
    floor: 800, text: 's'.repeat(5000) }], { mode: 'full', totalBudget: 300 });
  check('收敛循环停在声明 floor（800），不继续压到 400',
    r.manifest[0].emitted === 800, `emitted=${r.manifest[0].emitted}`);
  check('压到 floor 仍超预算时照常报告 overflow（不静默超限）', r.overflow !== null);
}

// ── 门控层在场时：先压可选层，优先级按在场层重排 ─────────────────────────
console.log('\n【门控层 · 收缩顺序】');
{
  const spec = (id) => LAYERS.find((l) => l.id === id);
  // 注意：**不显式传 floor** —— 模拟 server.js 的真实调用（它只传 cap/kind），
  // 用于证明装配器会从层规格回落取 floor，而不是把声明当装饰。
  const mk = (id, chars = 4000) => ({ id, label: spec(id).label, kind: spec(id).kind,
    cap: spec(id).cap, text: 'x'.repeat(chars) });
  const layers = [
    mk('memory', 2200),
    mk('library'), mk('story_state'), mk('edit_rules'), mk('author_intent'),
    mk('story_tail'), mk('redlines'),
  ];
  const r = assemble(layers, { mode: 'full', totalBudget: 11200 });
  const firstFour = [...new Set(r.shrinkLog.map((s) => s.id))].slice(0, 4);
  check('预算不足时先压门控层（收缩顺序 = FLEX_ORDER 前缀）',
    firstFour.join(',') === 'library,story_state,edit_rules,author_intent', firstFour.join(','));
  check('门控层压到声明 floor（从规格回落取 floor）就停：600/800/800/800',
    r.manifest.filter((m) => m.kind === 'flex' && spec(m.id).gated === true)
      .map((m) => `${m.id}:${m.emitted}`).join(',') === 'library:600,story_state:800,edit_rules:800,author_intent:800',
    JSON.stringify(r.manifest.map((m) => [m.id, m.emitted])));
  check('核心层未被牺牲（story_tail 未被收缩）',
    r.shrinkLog.every((s) => s.id !== 'story_tail'), r.shrinkLog.map((s) => s.id).join(','));
  check('trimPriority 按在场层重排：门控层 1–4，story_tail 5',
    ['library', 'story_state', 'edit_rules', 'author_intent', 'story_tail']
      .every((id, i) => r.manifest.find((m) => m.id === id).trimPriority === i + 1),
    JSON.stringify(r.manifest.map((m) => [m.id, m.trimPriority])));
  check('门控层在场时 totalBudget 仍满足（不溢出）', r.overflow === null, `${r.text.length} vs 11200`);
}

// ── M1b：总预算按「本次实际推进的门控层」回落（buildNovelContext 不再恒定吃 22,000）──
console.log('\n【M1b · 门控层预算回落】');
{
  const gated = LAYERS.filter((l) => l.gated === true);
  const gatedFloorTotal = gated.reduce((n, l) => n + (Number.isFinite(l.floor) ? l.floor : 0), 0);

  check('零门控层：settings 总预算回落到 19,000', totalBudgetOf('settings') === 19000, String(totalBudgetOf('settings')));
  check('任一 gated 层在场：settings 用 22,000（单开与开满同档——开一层也是作者要看的内容）',
    totalBudgetOf('settings', ['author_intent']) === 22000
    && totalBudgetOf('settings', GATED_LAYER_IDS) === 22000,
    `${totalBudgetOf('settings', ['author_intent'])} / ${totalBudgetOf('settings', GATED_LAYER_IDS)}`);
  check('非 settings 恒 26,000（与门控开关无关）',
    ['full', 'continuation', 'fragment'].every((m) => totalBudgetOf(m) === TOTAL_BUDGET.default
      && totalBudgetOf(m, GATED_LAYER_IDS) === TOTAL_BUDGET.default));
  check('19,000 由 22,000 − 门控层 floor 合计派生（不是第二个魔数）',
    19000 === TOTAL_BUDGET.settings - gatedFloorTotal,
    `${TOTAL_BUDGET.settings} - ${gatedFloorTotal} = ${TOTAL_BUDGET.settings - gatedFloorTotal}`);

  // 全组合（16 种开关组合 × 4 种模式）：预算必须 ≥ 同一组门控层的可执行下限，否则「预算可达」为假。
  let combos = 0;
  let combosOk = true;
  for (let mask = 0; mask < (1 << GATED_LAYER_IDS.length); mask++) {
    const ids = GATED_LAYER_IDS.filter((_, i) => (mask & (1 << i)) !== 0);
    for (const mode of ['settings', 'full', 'continuation', 'fragment']) {
      const budget = totalBudgetOf(mode, ids);
      const floor = computeFloor(mode, { enabledGated: ids }).floor;
      combos++;
      if (budget < floor) {
        combosOk = false;
        failures.push({ name: `预算不可达：${mode}/${ids.join('+') || 'none'}`, detail: `floor ${floor} > budget ${budget}` });
      }
    }
  }
  check(`16 种门控组合 × 4 种模式（共 ${combos} 组）预算都 ≥ computeFloor 下限`, combosOk);

  // 参数层：装配器在不传 totalBudget 时也必须按同一规则定预算（buildNovelContext 的同一条路径）。
  const label = (id) => LAYERS.find((l) => l.id === id).label;
  const plain = assemble([
    { id: 'work', label: label('work'), kind: 'fixed', cap: 900, text: 'w' },
    { id: 'redlines', label: label('redlines'), kind: 'fixed', cap: 4000, text: 'r' },
  ], { mode: 'settings' });
  check('assemble 参数层：settings + 零门控层 → stats.budget 19,000', plain.stats.budget === 19000, String(plain.stats.budget));
  const withGated = assemble([
    { id: 'work', label: label('work'), kind: 'fixed', cap: 900, text: 'w' },
    { id: 'author_intent', label: label('author_intent'), kind: 'flex', cap: 2400, text: 'a' },
  ], { mode: 'settings' });
  check('assemble 参数层：settings + 有门控层 → stats.budget 22,000', withGated.stats.budget === 22000, String(withGated.stats.budget));
  check('totalBudgetOf 对拼错的 id 响亮失败（不得静默按"零门控"少算预算）', (() => {
    try { totalBudgetOf('settings', ['story-state']); return false; }
    catch (e) { return /未知或非门控层/.test(e.message); }
  })());

  // 接线回归：函数写了却没接上 = 没做。buildNovelContext 必须按最终层数组算、并真的把值传下去。
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const serverSrc = fs.readFileSync(path.join(HERE, '..', 'server.js'), 'utf8');
  check('server.js：buildNovelContext 从最终层数组取门控层 id 并算预算',
    /const enabledGatedIds = layers\.map\(\(l\) => l\.id\)\.filter\(\(id\) => GATED_LAYER_IDS\.includes\(id\)\)/.test(serverSrc)
    && /totalBudgetOf\(mode, enabledGatedIds\)/.test(serverSrc));
  check('server.js：算出的预算真的作为 totalBudget 传给装配器（不是只算不用）',
    /totalBudget:\s*contextTotalBudget/.test(serverSrc));
}

// ── M2b：剧情线—事件关联在 outline 层的消费 ─────────────────────────────────
console.log('\n【M2b · 剧情线事件摘要】');
{
  const label = (id) => LAYERS.find((l) => l.id === id).label;
  // 无关联时逐字节一致：下面这些"冻结串"就是接入前 server.js 模板的原文，
  // 改它们等于改基线——必须同时说明理由（与 FROZEN sha 断言同一条纪律）。
  check('无关联：主线行与基线逐字节一致',
    renderOutlinePlotline({ kind: 'main', title: '主线甲', summary: '主线甲的摘要' }) === '【主线】主线甲：主线甲的摘要');
  check('无关联：支线行 + 无摘要时不留冒号（与基线一致）',
    renderOutlinePlotline({ kind: 'side', title: '支线乙' }) === '【支线】支线乙');
  check('无关联：时态分支（状态 + 摘要）与基线逐字节一致',
    renderOutlinePlotline({ kind: 'main', title: '主线甲' }, { temporal: true, state: { state: '推进中', summary: '已到第二幕' } })
      === '【主线】主线甲：推进中｜已到第二幕');
  check('无关联：时态分支未登记与基线逐字节一致',
    renderOutlinePlotline({ kind: 'main', title: '主线甲' }, { temporal: true })
      === '【主线】主线甲：（截至本章时态状态未登记；旧摘要不采用）');
  check('M12：时态状态与作者摘要不一致时，行尾标注（不静默丢弃作者改动）',
    renderOutlinePlotline({ kind: 'main', title: '主线甲', summary: '作者旧摘要' },
      { temporal: true, state: { state: '推进中', summary: '已到第二幕' } })
      === '【主线】主线甲：推进中｜已到第二幕（作者摘要与已确认状态不一致，以状态为准）');
  check('M12：摘要相同 / 任一侧为空时不加标注（保持旧输出）',
    renderOutlinePlotline({ kind: 'main', title: '主线甲', summary: '一致' },
      { temporal: true, state: { state: '推进中', summary: '一致' } }) === '【主线】主线甲：推进中｜一致'
    && renderOutlinePlotline({ kind: 'main', title: '主线甲' },
      { temporal: true, state: { state: '推进中', summary: '只有状态' } }) === '【主线】主线甲：推进中｜只有状态');
  check('空关联（null / []）不追加任何字符',
    renderOutlinePlotline({ kind: 'main', title: '主线甲', summary: 's' }, { digest: [] })
      === renderOutlinePlotline({ kind: 'main', title: '主线甲', summary: 's' })
    && plotlineEventDigest(null) === '' && plotlineEventDigest([]) === '');

  const long = 'x'.repeat(200);
  const rows = [
    { role: 'start', summary: '起线' },
    { role: 'beat', summary: long },
    { role: 'turn', summary: '转折' },
    { role: 'resolve', summary: '收束' },
  ];
  const digest = plotlineEventDigest(rows);
  check('最多 3 条关联事件（第 4 条不进上下文）',
    (digest.match(/\[(?:start|beat|turn|resolve)\]/g) || []).length === 3, digest);
  check('每条摘要截到 60 字（61 字不得出现）',
    digest.includes('x'.repeat(60)) && !digest.includes('x'.repeat(61)));
  check('每条带 role 标签（缺省顺序 start/beat/turn，第 4 条 resolve 不出现）',
    ['[start]', '[beat]', '[turn]'].every((t) => digest.includes(t)) && !digest.includes('[resolve]'), digest);
  check('摘要里的换行被压平（"一行"承诺）',
    !plotlineEventDigest([{ role: 'beat', summary: 'a\nb' }]).includes('\n'));

  // 总长仍在层 cap 内：5 条剧情线各带摘要，交给装配器按 outline 的 cap(2800) 收敛。
  const outlineBody = Array.from({ length: 5 }, (_, i) =>
    renderOutlinePlotline({ kind: 'main', title: `第${i + 1}线`, summary: 's'.repeat(200) }, { digest: rows })).join('\n')
    + '\n' + 'c'.repeat(1600);
  const r = assemble([{ id: 'outline', label: label('outline'), kind: 'flex', cap: 2800, text: outlineBody }], { mode: 'full' });
  check('带摘要的 outline 层仍不超过层 cap（2800）', r.manifest[0].emitted <= 2800, `emitted=${r.manifest[0].emitted}`);
  check('有关联时 outline 文本里确实出现关联摘要行', r.text.includes('关联事件：'));
}

// ── M4：人物弧里程碑 → story_state 层注入（含三条阴性验收）──────────────────
console.log('\n【M4 · 人物弧里程碑】');
{
  const label = (id) => LAYERS.find((l) => l.id === id).label;
  const arcs = [
    { id: 1, character_id: 1, character_name: '甲', milestone: '第一次决裂', phase: 'achieved', chapter_index: 0 },
    { id: 2, character_id: 1, character_name: '甲', milestone: '终于站起来', phase: 'achieved', chapter_index: 1 },
    { id: 3, character_id: 1, character_name: '甲', milestone: '计划中的黑化', phase: 'planned', chapter_index: 1 },
    { id: 4, character_id: 1, character_name: '甲', milestone: '未来的胜利', phase: 'achieved', chapter_index: 5 },
    { id: 5, character_id: 2, character_name: '乙', milestone: '乙的第三件事', phase: 'achieved', chapter_index: 2 },
  ];
  const block = buildCharacterArcBlock(arcs, { currentChapterIndex: 2, characterIds: [1, 2] });
  check('achieved + 过去章 → 出现', block.includes('第一次决裂') && block.includes('终于站起来'), block);
  check('planned → 不出现（阴性验收）', !block.includes('计划中的黑化'));
  check('achieved + 未来章 → 不出现（阴性验收）', !block.includes('未来的胜利'));
  check('achieved 恰在当前章（chapter_index == 当前）→ 出现（判据是 ≤ 不是 <）', block.includes('乙的第三件事'));
  check('非出场角色（不在本次阵容）的弧不注入', (() => {
    const onlyTwo = buildCharacterArcBlock(arcs, { currentChapterIndex: 2, characterIds: [2] });
    return onlyTwo.includes('乙的第三件事') && !onlyTwo.includes('第一次决裂');
  })());

  // 无弧数据：追加逻辑对 story_state 层正文零改动，装配结果逐字节一致（同构断言）。
  const stateBody = '【故事状态】当前暂无已确认的状态事实；不得把候选内容当作正典。';
  const withArcsAppend = (body, rows) => {
    const extra = buildCharacterArcBlock(rows, { currentChapterIndex: 2 });
    return extra ? `${body}\n${extra}` : body;
  };
  const noArcsBody = withArcsAppend(stateBody, []);
  check('无弧数据：story_state 层正文与基线逐字节一致', noArcsBody === stateBody);
  const mkLayer = (text) => [{ id: 'story_state', label: label('story_state'), kind: 'flex', cap: 2400, text }];
  const baseline = assemble(mkLayer(stateBody), { mode: 'full' });
  const untouched = assemble(mkLayer(noArcsBody), { mode: 'full' });
  check('无弧数据：装配结果与基线逐字节一致（text + contextId）',
    untouched.text === baseline.text && untouched.contextId === baseline.contextId);
  check('有弧数据：追加后 story_state 层真的带上里程碑块',
    withArcsAppend(stateBody, arcs).includes('【人物弧里程碑（已达成，截至本章）】'));

  // 长度预算：5 个角色 × 4 条超长里程碑 → 每人 ≤2 条、每条 ≤60 字、总长 ≤400。
  const many = [];
  for (let c = 1; c <= 5; c++) {
    for (let k = 0; k < 4; k++) {
      many.push({ id: c * 10 + k, character_id: c, character_name: `角色${c}`, milestone: '长'.repeat(200), phase: 'achieved', chapter_index: k });
    }
  }
  const big = buildCharacterArcBlock(many, { currentChapterIndex: 3, characterIds: [1, 2, 3, 4, 5] });
  const bodyLines = big.split('\n').slice(1);
  check('每角色最多 2 条（每行最多 2 个里程碑）',
    bodyLines.length > 0 && bodyLines.every((line) => line.split('；').length <= 2), String(bodyLines.length));
  check('每条里程碑 ≤60 字', big.length > 0 && !big.includes('长'.repeat(61)));
  check('总长 ≤400 字', big.length > 0 && big.length <= 400, String(big.length));
}

// ── M10/M11：视角字段与必达层清单（条件字段，不改契约字段清单）────────────────
console.log('\n【M10/M11 · 视角字段与必达层】');
{
  const base = [{ id: 'work', label: '作品', kind: 'fixed', cap: 900, text: 'w' }];
  const plain = assemble(base, { mode: 'full' });
  check('未传 perspectiveMode：信封没有 perspective_mode（Host Contract 字段清单不变）',
    !('perspective_mode' in plain.envelope));
  const author = assemble(base, { mode: 'full', perspectiveMode: 'author' });
  check('perspectiveMode=author → envelope.perspective_mode=author', author.envelope.perspective_mode === 'author');
  const character = assemble(base, { mode: 'full', perspectiveMode: 'character' });
  check('perspectiveMode=character → envelope.perspective_mode=character', character.envelope.perspective_mode === 'character');

  const mandatoryLayer = {
    id: 'mandatory', label: '必达条目', kind: 'fixed', cap: 1200, text: '【必须遵守】x',
    mandatory: { items: ['contract.required_beat.1'], dropped: [], oversized: [] },
  };
  const withMandatory = assemble([...base, mandatoryLayer], { mode: 'full' });
  const entry = withMandatory.manifest.find((m) => m.id === 'mandatory');
  check('必达层：manifest 带 mandatory 审计字段',
    !!entry && JSON.stringify(entry.mandatory) === JSON.stringify(mandatoryLayer.mandatory));
  check('其它层不带 mandatory 字段（清单字段清单不变）',
    withMandatory.manifest.filter((m) => m.id !== 'mandatory').every((m) => !('mandatory' in m)));
}

// ── 必达判据 / 头部优先块 ───────────────────────────────────────────────
console.log('\n【必达判据与层头优先】');
{
  const head = '【本章契约（本章必须/不得包含）】\n必须写到 X\n【人物弧里程碑】\n林川：第一次决裂\n';
  const truncated = renderSection('故事状态', head + 'a'.repeat(3000), 2400);
  check('层头关键块在 cap 截断后仍存在（契约/人物弧前置的依据）',
    truncated.truncated === true && truncated.text.includes('必须写到 X') && truncated.text.includes('人物弧里程碑'));

  const base = { items: [], oversized: [], empty_items: [], overflow: false, dropped_by_count: [] };
  check('必达判据：区块超限阻断',
    mandatoryDeliveryProblems(base, { overflow: true, chars: 12001 }).reasons.includes('BLOCK_OVERFLOW'));
  const many = mandatoryDeliveryProblems({ ...base, overflow: true, dropped_by_count: ['x.41'] }, { overflow: false });
  check('必达判据：条目超量阻断并点名', many.blocked === true && many.ids.includes('x.41'));
  const mixed = mandatoryDeliveryProblems({
    ...base,
    oversized: [{ id: 'o1', blocking: true }, { id: 'o2', blocking: false }],
    empty_items: [{ id: 'e1', blocking: true }],
  }, { overflow: false });
  check('必达判据：只把 blocking 的超长/空文本算阻断', mixed.blocked === true && mixed.ids.join(',') === 'o1,e1', mixed.ids.join(','));
  check('必达判据：全空时放行', mandatoryDeliveryProblems(base, { overflow: false }).blocked === false);
}

// ── 非时态 story_state：超 cap 时契约不能被头部截断（P1-05 的另一条分支）──────
console.log('\n【非时态 story_state 的契约优先】');
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-story-state-'));
  const prevDataDir = process.env.NOVELSTUDIO_DATA_DIR;
  process.env.NOVELSTUDIO_DATA_DIR = tmp;
  try {
    const { storyStateLayerOf } = await import('../ai/story-state/index.mjs');
    const contract = { chapter_goal: '本章目标', required_beats: [{ text: '契约头部标记' }] };
    const compOf = (canon, leaks = []) => ({
      facts: [], cursor: { chapter_index: 0 },
      projection: { canon, planned: [], future: [] },
      timelineView: { visible: [], leaks, inversions: [] },
      knowledge: [], derived: { items: [] },
      contract, aliasIndex: { conflicts: [] },
    });
    const longCanon = Array.from({ length: 40 }, (_, i) => ({
      subject: '主角', predicate: `事实${i}`, value: `值${'长'.repeat(24)}`,
    }));
    // 正典本身被 renderCanonLines 截到 1600；再用 8 条长硬规则把总长推过 2400。
    const leaks = Array.from({ length: 8 }, (_, i) => ({
      reason: `未来泄漏${i}：${'不该提前出现的未来事件'.repeat(12)}`,
    }));
    const over = storyStateLayerOf(compOf(longCanon, leaks), { maxChars: 2400 });
    check('超 cap 时 layer 仍不超过 maxChars', over.text.length <= 2400, `${over.text.length}`);
    check('超 cap 时本章契约仍在文本里（层头优先，不静默丢）',
      over.truncated === true && over.text.includes('契约头部标记')
        && over.text.indexOf('〔本章契约〕') === 0,
      `${over.text.slice(0, 40)}…`);
    const normal = storyStateLayerOf(compOf([{ subject: '主角', predicate: '现状', value: '在镇上' }]), { maxChars: 2400 });
    check('未超 cap 时保持原有带序（契约仍在正典之后，不改变普通作品输出）',
      normal.truncated === false
        && normal.text.indexOf('〔正典切片') >= 0
        && normal.text.indexOf('〔正典切片') < normal.text.indexOf('〔本章契约〕'),
      `${normal.text.indexOf('〔正典切片')}/${normal.text.indexOf('〔本章契约〕')}`);
  } finally {
    try { const { db } = await import('../db.js'); db.close(); } catch (_) { /* 已关闭 */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows 占用时留给系统临时目录 */ }
    if (prevDataDir === undefined) delete process.env.NOVELSTUDIO_DATA_DIR;
    else process.env.NOVELSTUDIO_DATA_DIR = prevDataDir;
  }
}

// ── 汇总 ────────────────────────────────────────────────────────────────
console.log(`\n══════════════════════════════════════`);
console.log(`装配器单元测试：通过 ${passed} / 失败 ${failures.length}`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  · ${f.name}${f.detail ? '  — ' + f.detail : ''}`);
}
process.exitCode = failures.length ? 1 : 0;
