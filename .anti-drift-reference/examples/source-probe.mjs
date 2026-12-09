/**
 * Read-only reproduction against a selected Novel Studio checkout.
 * Usage: node evidence/context-probe.mjs /absolute/path/to/novel-studio
 * Does not import server.js, start a server, access the writing database,
 * call a model, or edit the checkout. Uses only Node.js built-in modules.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

if (!process.argv[2]) {
  throw new Error('Usage: node evidence/context-probe.mjs /path/to/novel-studio');
}
const root = resolve(process.argv[2]);
const load = (relative) => import(pathToFileURL(resolve(root, relative)).href);
const { assemble } = await load('ai/context/assembler.mjs');
const { LAYERS, FLEX_ORDER, TOTAL_BUDGET } = await load('ai/context/layers.mjs');
const { checkContract } = await load('ai/story-state/contract.mjs');
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

// Probe 1: "fixed" means excluded from the convergence loop; it still has its own cap.
const fixed = assemble([
  { id: 'memory', label: 'Memory', kind: 'fixed', cap: 10, text: 'A'.repeat(20) },
], { totalBudget: 10000 });
const fixedResult = {
  truncated: fixed.manifest[0].truncated,
  shrunk: fixed.manifest[0].shrunk,
  emitted: fixed.manifest[0].emitted,
  dropped: fixed.manifest[0].dropped,
};

// Probe 2: a tail-positioned chapter contract is cut by the existing story_state cap.
// Synthetic layer input; this demonstrates a mechanism, not a user's real request.
const stateSpec = LAYERS.find((layer) => layer.id === 'story_state');
assert.ok(stateSpec, 'story_state layer is required for this probe');
const sentinel = '【本章契约】不得提前揭示凶手身份';
const storyState = assemble([
  { ...stateSpec, text: '角色状态信息'.repeat(600) + sentinel },
], { totalBudget: 26000 });
const tailResult = {
  synthetic_input: true,
  contract_included: storyState.text.includes(sentinel),
  truncated: storyState.manifest[0].truncated,
  emitted: storyState.manifest[0].emitted,
};

// Probe 3: a substring match cannot establish that an event really happened.
const negated = checkContract({
  required_beats: [{ text: '完成检测', match: '完成检测' }],
}, '岳宸炎还没有完成检测。');

// Probe 4: execute the unchanged local judge body nested inside verifyAIDraft.
// Fail if the source layout changes; do not silently test a copied implementation.
// Sandbox contains only pure contract parsing and supplied data. The whole UI is
// not evaluated, so no browser APIs, requests or application side effects execute.
const appSource = readFileSync(resolve(root, 'public/app.js'), 'utf8');
const verifyStart = appSource.indexOf('async function verifyAIDraft(');
assert.ok(verifyStart >= 0, 'verifyAIDraft function not found');
const start = appSource.indexOf("  const REQUIRED_COVERAGE = ['story_state'", verifyStart);
const end = appSource.indexOf('  // 质检通道不可用：', start);
assert.ok(start > verifyStart && end > start, 'judge extraction markers changed; inspect source first');
const judgeSource = appSource.slice(start, end);
assert.ok(judgeSource.includes('const judge = (parsed) =>'), 'judge declaration missing');
const inputs = [
  { name: 'pass_with_issues', report: { verdict: 'pass', issues: ['角色状态矛盾'] } },
  { name: 'pass_without_coverage', report: { verdict: 'pass', issues: [] } },
  { name: 'issues_without_evidence', report: { verdict: 'issues', issues: [] } },
];
const judgeResults = inputs.map(({ name, report }) => ({
  name,
  input: report,
  actual: vm.runInNewContext(`${judgeSource}\njudge(input);`, { input: report }, { timeout: 1000 }),
}));

const result = {
  source_commit: sha,
  source_root: root,
  probe_kind: 'read-only mechanism probes; not end-to-end acceptance tests',
  layer_specification: {
    count: LAYERS.length,
    base_count: LAYERS.filter((layer) => !layer.gated).length,
    gated: LAYERS.filter((layer) => layer.gated).map((layer) => layer.id),
    FLEX_ORDER,
    TOTAL_BUDGET,
    budget_unit: 'JavaScript string.length (UTF-16 code units), not tokenizer tokens',
  },
  fixed_layer_cap: fixedResult,
  tail_contract_truncation: tailResult,
  negated_event_contract_check: negated,
  verifyAIDraft_judge: judgeResults,
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
