// 前端真实执行验证：用最小 DOM 桩在 Node 里加载并运行 public/app.js，
// 验证「🐞 运行追踪」页能真实渲染、开关能切换、客户端节点能产生并上报。
// 这不是替代人工点击，而是排除「运行时抛错 / 渲染为空 / 逻辑不通」这类硬故障。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { writingPolicySnapshot } from './ai/writing/policy.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'app.js');
const src = fs.readFileSync(APP, 'utf8');
// 跨文件契约断言要用到仓库根（server.js 的响应形状）。由本文件位置反推，
// 不写死作者机器的绝对路径——README 让所有用户跑这个脚本，写死路径换台机器就 ENOENT。
const repoRoot = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures += 1;
};

// ---------- 最小 DOM 桩 ----------
/**
 * 桩用的"取可见文本"：只做到足够真实的一步——去掉标签、还原常见实体、丢掉注释。
 * 刻意不追求与浏览器逐字一致（那是真 DOM 的事），但"标签里没有文字、注释不算文字、
 * `&nbsp;` 是空白"这三件事必须与浏览器一致，否则任何以"可读字符数"为判据的逻辑在测试里都会失真。
 */
function htmlToStubText(html) {
  return String(html == null ? '' : html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}
class El {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this._html = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.title = '';
    this.id = '';
    this.className = '';
    this.classList = {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      toggle(c, on) { if (on === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); } else if (on) this._s.add(c); else this._s.delete(c); },
      contains(c) { return this._s.has(c); }
    };
  }
  get innerHTML() { return this._html; }
  // 桩必须让 innerHTML→textContent 也成立（浏览器里 el.innerHTML='<p>x</p>' 之后 el.textContent 就是 'x'）。
  // 此前只有反方向成立，于是 stripHtml()（产品里就是"取 textContent"）在桩里恒返回空串 ——
  // 结果"正文有没有可读字符"这类判据在测试里永远判成空（2026-10-02 空内容护栏的回归用例正是这么假失败的）。
  set innerHTML(v) {
    this._html = String(v);
    this._text = htmlToStubText(this._html);
  }
  // 桩必须让 textContent 与 innerHTML 互见：浏览器里 el.textContent='x' 之后 innerHTML 就是 'x'。
  // 早先两者各存各的，于是"产品用 textContent 写状态"的路径在断言里永远是空的（假失败/假绿都可能）。
  get textContent() { return this._text || ''; }
  set textContent(v) { this._text = String(v); this._html = String(v); }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  insertAdjacentHTML(_pos, html) { this._html += String(html); }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  addEventListener() {}
  removeEventListener() {}
  setAttribute() {}
  getAttribute() { return null; }
  querySelector(sel) { return globalThis.__doc ? globalThis.__doc.querySelector(sel) : null; }
  querySelectorAll() { return []; }
  closest(sel) {
    // 只用于 e.target.closest('[data-action]')：桩元素自身带 dataset.action 时命中
    if (sel === '[data-action]' && this.dataset && this.dataset.action) return this;
    return null;
  }
  focus() {}
  click() {}
  contains() { return false; }
}

const registered = new Map();
function mkEl(idOrTag, tag = 'div') {
  const el = new El(tag);
  if (idOrTag) { el.id = idOrTag; registered.set(`#${idOrTag}`, el); }
  return el;
}

// 关键容器
const containers = {
  '#content': mkEl('content', 'main'),
  '#sidebar': mkEl('sidebar', 'aside'),
  '#trace-toggle': mkEl('trace-toggle', 'button'), // 桩不解析 innerHTML，单独登记顶栏按钮
  '#topbar-right': mkEl('topbar-right'),
  '#sidebar-nav': mkEl('sidebar-nav'),
  '#toast-root': mkEl('toast-root'),
  '#modal-root': mkEl('modal-root'),
  '#search-results': mkEl('search-results'),
  '#sidebar-title': mkEl('sidebar-title'),
  '#topbar-title': mkEl('topbar-title'),
  '#global-search': mkEl('global-search', 'input'),
  '#tooltip': mkEl('tooltip'),
  '#ai-task-progress': mkEl('ai-task-progress'),
  '#sidebar-toggle': mkEl('sidebar-toggle', 'button'),
  '#log-list': mkEl('log-list'),
  '#log-stats': mkEl('log-stats'),
  '#log-more': mkEl('log-more', 'button'),
  // AI 设置页「工具与记忆库」三张卡：卡内状态区由异步加载回填，
  // 因此必须在这里登记，否则 renderOpenVikingStatus/renderEnvTools 找不到容器、
  // 直接 return —— 断言会变成"永远为空"的假绿。
  '#ov-status': mkEl('ov-status'),
  '#dsh-status': mkEl('dsh-status'),
  '#tools-list': mkEl('tools-list'),
  '#ov-endpoint-input': mkEl('ov-endpoint-input', 'input'),
  '#ov-key-input': mkEl('ov-key-input', 'input'),
  '#dsh-repo-input': mkEl('dsh-repo-input', 'input'),
  '#stale-banner': mkEl('stale-banner')
};

// document 级监听器按类型留档：app.js 的全局 keydown（Esc / 资料检索回车）走 document 委托，
// 留档后测试才能真的把键盘事件送进去（click 不模拟：点击路径已由 handleAction 直调覆盖）。
const docListeners = new Map();
const doc = {
  getElementById: (id) => registered.get(`#${id}`) || null,
  querySelector: (sel) => containers[sel] || registered.get(sel) || null,
  querySelectorAll: () => [],
  createElement: (tag) => new El(tag),
  createDocumentFragment: () => new El('#fragment'),
  addEventListener: (type, fn) => { const list = docListeners.get(type) || []; list.push(fn); docListeners.set(type, list); },
  removeEventListener: () => {},
  body: new El('body'),
  documentElement: new El('html'),
  hidden: false,
  visibilityState: 'visible'
};
globalThis.__doc = doc;

const storage = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear()
  };
};

// 记录所有出站请求，供断言客户端上报行为
const requests = [];
// 可切换的桩状态：stale = 模拟「页面是新版、服务进程还是旧代码」→ 新接口一律 404 API not found
// directEmptyOnce = 模拟实测现象「思考 token 吃光 max_tokens → 空回复」；blueprintAsProse = 模拟模型跳过蓝图直接给正文
const stub = { stale: false, directEmptyOnce: false, blueprintAsProse: false, editorConflict: false, editorPutBodies: [], serverBlocksEmpty: false };
// R09 桩：作者样文 / 文风档案 / 三级意图。桩也维护"服务端状态"：
// 这样断言的是"请求真的发出去了、界面用的是服务端回来的数据"，而不是本地状态自说自话。
const styleStub = {
  samples: [{ id: 5, work_id: 1, title: '我的旧作片段', text: '他推开门。', chars: 73, content_hash: 'd388e1f8c16df052', enabled: true }],
  stale: true,
  profile: {
    profile_version: '1.0.0',
    sample_set: { count: 1, chars: 73, hash: 'set-a33f821832b2d3b6', ids: [5] },
    metrics: {
      sentence_length: { value: { count: 12, mean: 18.25, p50: 17, p90: 33, distribution: {} }, unit: 'char', how: '按句末标点切句；长度按字符数' },
      dialogue_rate: { value: { paragraphs: 3, dialogue_paragraphs: 1, ratio: 0.333 }, unit: 'ratio', how: '段落里含引号的占比' },
      narration_person: { value: { third: 3, first: 0, second: 0 }, unit: 'paragraphs', how: '按段首人称词计数' },
      punctuation_per_1000: { value: { comma: 5 }, unit: 'per_1000_chars', how: '每 1000 字符出现次数' },
      paragraph_length: { value: { count: 3, mean: 23, long_ratio: 0 }, unit: 'char', how: '段落按空行切分；长度按字符数' },
      rhetoric_per_1000: { value: { metaphor: 13.7, parallel_paragraphs: 0 }, unit: 'per_1000_chars', how: '比喻提示词与排比段每 1000 字符次数' },
      emotion_per_1000: { value: 0, unit: 'per_1000_chars', how: '情绪直陈词每 1000 字符次数' },
      suspense_tail: { value: { ends_with_ellipsis: false, ends_with_question: true, unterminated: false }, unit: 'bool', how: '章末悬疑标记' }
    },
    habits: { openings: ['他推开门，风从'], closings: ['像一枚旧邮票。'], keep: ['短句收尾'], avoid: ['滥用叹号'] }
  },
  intents: [{ id: 1, work_id: 1, chapter_id: 0, tier: 'long_term', text: '保持克制的叙述，不要直白抒情', hard: true }],
  conflicts: [{ long_term_id: 1, other_tier: 'stage', other_id: 2, other_text: '不再克制，改成直白抒情', reason: '可能静默取消长期硬约束' }]
};
// R10 桩：故事状态总览 + 披露派生视图（只读派生，桩给一份"三档都有内容"的最小样本）
const storyStub = {
  enabled: true,
  disclosure: {
    cursor: { chapter_index: 2, chapter_id: 7, scene_index: null },
    fingerprint: 'disclosure-abcdef0123456789',
    rules: { effective_window: '在窗口内 ⇔ effective_from ≤ 当前章下标 且（effective_to 为空 或 effective_to > 当前章下标）。', undetermined: '没有任何知识记录的条目是「未定义」：既不算知道也不算不知道。' },
    items: [],
    author: { truth: [{ id: 2, label: '林昭 其实是 卧底', scope: 'AUTHOR_KNOWLEDGE', state: 'known', tier: 'author_truth', evidence: { chapter_index: 0, written: true } }], plan: [], retracted: [] },
    reader: {
      disclosed: [{ id: 1, label: '林昭 身份 潮汐会记账人', scope: 'CANON_KNOWLEDGE', state: 'known', tier: 'reader_disclosed', evidence: { chapter_index: 0, written: true } }],
      not_yet: [{ id: 3, label: '碎钟 残片 被收进匣子', scope: 'CANON_KNOWLEDGE', state: 'known', tier: 'not_yet_disclosed', evidence: { chapter_index: 2, written: false } }],
      future: [], private_not_disclosed: [], beliefs: [], disclosed_ids: [1]
    },
    characters: [{
      character_id: 9, name: '林昭',
      known: [{ fact_id: 1, label: '林昭 身份 潮汐会记账人' }], known_ids: [1], actionable_ids: [1],
      unknown: [{ fact_key: '旧约的内容' }], suspected: [], false_beliefs: [],
      undetermined: { count: 1, sample: ['暗格 藏着 一封没有署名的信'], ids: [9] }
    }],
    unknown: { no_evidence_ids: [5] },
    counts: { facts: 5 }
  }
};
// R11 桩：剧情分支沙盘。桩维护"服务端状态"：断言请求真的发出去、界面用的是服务端回来的数据。
// stale_now=true 是服务端**现算**的（内容哈希变了），不是候选自己存的标记。
const branchStub = {
  sandboxes: [{ id: 21, work_id: 1, chapter_id: 7, requested: 3, status: 'open', deps: { hash: 'sandbox-1111222233334444' }, progress: { done: 2, requested: 3, missing: 1, complete: false } }],
  candidates: [
    { id: 101, work_id: 1, sandbox_id: 21, chapter_id: 7, ordinal: 1, title: '潜入钟楼', core_action: '林昭潜入潮汐钟楼夺取钥匙', conflict: '用偷窃解决通行问题', counts: { choices: 1, beats: 2, consequences: 2, risks: 1, required_setup: 1, relations_foreshadows: 1 }, intent_stance: 'follows', status: 'candidate', stale: false, stale_now: true, stale_changed: ['content'], created_by: 'agent', deps_hash: 'sandbox-1111222233334444' },
    { id: 102, work_id: 1, sandbox_id: 21, chapter_id: 7, ordinal: 2, title: '正面质问', core_action: '林昭在账房当面质问账房先生', conflict: '摊牌的时机与代价', counts: { choices: 1, beats: 3, consequences: 1, risks: 1, required_setup: 0, relations_foreshadows: 0 }, intent_stance: 'neutral', status: 'candidate', stale: false, stale_now: false, stale_changed: [], created_by: 'author', deps_hash: 'sandbox-1111222233334444' },
    { id: 103, work_id: 1, sandbox_id: 21, chapter_id: 7, ordinal: 3, title: '已被丢弃的方向', core_action: '无关方向', conflict: '无关', counts: { choices: 0, beats: 0, consequences: 0, risks: 0, required_setup: 0, relations_foreshadows: 0 }, intent_stance: 'neutral', status: 'discarded', stale: false, stale_now: false, stale_changed: [], created_by: 'author', deps_hash: 'sandbox-1111222233334444' }
  ],
  submitted: []
};
// R12 桩：导入后分析重建。桩维护"服务端状态"：批次状态/计数被写操作改变，读接口回读。
const rebuildStub = {
  run: { id: 31, work_id: 1, status: 'planned', extractor_version: '1.0.0', schema_version: '1.0.0', route: { model: 'default', reasoning_effort: 'default' }, batch_size: 2, note: '' },
  batches: [
    { batch_index: 0, chapter_ids: [7, 8], chapter_indexes: [0, 1], chars: 1234, baseline_hash: 'rb-0000111122223333', db_status: 'pending', state: 'pending', reason: '本批尚未抽取', result_hash: '', attempts: 0, proposals: 0, proposal_ids: [], error: '' },
    { batch_index: 1, chapter_ids: [9], chapter_indexes: [2], chars: 600, baseline_hash: 'rb-4444555566667777', db_status: 'extracted', state: 'reuse', reason: '基线与结果均在，直接复用', result_hash: 'rboldresult123456', attempts: 1, proposals: 2, proposal_ids: [], error: '' }
  ],
  counts: { reuse: 1, stale: 0, pending: 1 },
  recorded: [], confirmed: [], cancelled: false
};
const rebuildProgress = () => ({
  batches: rebuildStub.batches.length,
  pending: rebuildStub.batches.filter((b) => b.db_status === 'pending').length,
  extracted: rebuildStub.batches.filter((b) => b.db_status === 'extracted').length,
  confirmed: rebuildStub.batches.filter((b) => b.db_status === 'confirmed').length,
  stale: rebuildStub.batches.filter((b) => b.db_status === 'stale').length,
  failed: rebuildStub.batches.filter((b) => b.db_status === 'failed').length,
  chars: rebuildStub.batches.reduce((n, b) => n + b.chars, 0),
  proposals: rebuildStub.batches.reduce((n, b) => n + b.proposals, 0)
});

// P4 桩：共享资料库（跨作品写作参考资料）。桩维护"服务端状态"：写操作改桩状态、读接口回读；
// 断言的是"请求真的发出去了、界面用的是服务端回来的数据"，而不是本地状态自说自话。
const libraryStub = {
  enabled: false,
  ov: { disabled: false, semantic_enabled: true, connected: true, pending_ops: 0 },
  docs: [
    { id: 41, category: '设定', slug: 'tide-ledger', title: '潮汐会的记账规矩', chars: 1200, bytes: 2600, est_chunks: 3, status: 'active', indexed_at: '2026-09-28T03:00:00', source_path: 'D:/写作资料/设定/tide-ledger.md', rel: '设定/tide-ledger.md', uri: 'viking://user/default/resources/novel-studio-library/设定/tide-ledger.md' },
    { id: 42, category: '风格', slug: 'short-lines', title: '短句范例', chars: 800, bytes: 1700, est_chunks: 2, status: 'active', indexed_at: '2026-09-27T21:00:00', source_path: 'D:/写作资料/风格/short-lines.md', rel: '风格/short-lines.md', uri: 'viking://user/default/resources/novel-studio-library/风格/short-lines.md' }
  ],
  // 读原文按 offset/limit 切片（34 行）：用于验证「窗口按行计」与翻页按钮的禁用状态
  docLines: Array.from({ length: 34 }, (_, i) => `第 ${i + 1} 行：潮汐会的规矩写在总册扉页上。`),
  docReads: []
};
function libraryStatusJson(workId) {
  const active = libraryStub.docs.filter((d) => d.status === 'active');
  const cats = [];
  for (const d of libraryStub.docs) {
    const hit = cats.find((c) => c.category === d.category);
    if (hit) hit.n += 1; else cats.push({ category: d.category, n: 1 });
  }
  return {
    ok: true,
    root: 'viking://user/default/resources/novel-studio-library',
    work_id: workId || null,
    enabled: workId ? libraryStub.enabled : null,
    ov: { ...libraryStub.ov },
    index: { key: 'ov_indexed_at:library', last_indexed_at: '2026-09-28T03:00:00' },
    summary: {
      total: libraryStub.docs.length,
      active: active.length,
      marked_missing: libraryStub.docs.filter((d) => d.status === 'marked_missing').length,
      bytes: libraryStub.docs.reduce((n, d) => n + d.bytes, 0),
      chars: libraryStub.docs.reduce((n, d) => n + d.chars, 0),
      categories: cats, last_indexed_at: '2026-09-28T03:00:00', last_updated_at: '2026-09-28T03:00:00'
    },
    docs: active.map((d) => ({ id: d.id, category: d.category, slug: d.slug, title: d.title, chars: d.chars, bytes: d.bytes, est_chunks: d.est_chunks, status: d.status, indexed_at: d.indexed_at, source_path: d.source_path })),
    ingest: { version: '1.0.0', exts: ['.md', '.txt'], max_file_bytes: 2097152, max_files: 500, ignore_dirs: ['node_modules', '.git'], symlink: '不跟随（文件与目录都跳过）' }
  };
}

const directCalls = []; // /api/ai/write 的请求体（用于断言"空回复重试"真的换了参数）
// T6 桩：时态状态面板 / 提案组 / 影响分析 / 逐章重建。读接口回读桩状态；写操作改桩状态，
// 断言"请求真的发出去了、界面用的是服务端回来的数据"，而不是本地状态自说自话。
const temporalStub = {
  panelCalls: [],
  panel: {
    ok: true, work_id: 1, chapter_id: 7, boundary: 'after',
    commit_id: 'commit-abcdef123456', worldline_id: 'worldline-main-0001', order_version_id: 'order-000000000001',
    binding_id: 'bind-ch7', binding_validity: 'valid', stored_binding_validity: 'valid',
    state_scope: 'through_chapter', trusted: true, verified_through: 6, validity: 'valid', stop: null,
    state_content_hash: 'statehash12345678',
    appearances: [{ name: '林昭', role: 'action', scene_index: 0, evidence: [{ quote: '林昭推开钟楼的门' }] }],
    characters: [
      { entity_id: '林昭', status: '存活', location: '青云镇', in_chapter: true },
      { entity_id: '王师傅', status: '存活', location: '青云镇', in_chapter: false }
    ],
    relations: [{ from: '林昭', to: '王师傅', label: '师徒', related_in_chapter: true }],
    plotlines: [{ entity_id: '黑风谷任务', state: '进行中', touched_in_chapter: true }],
    events: [{ entity_id: 'evt-ch7', predicate: 'battle', value: { summary: '林昭潜入钟楼' } }],
    changes: [{ event_id: 'evt-ch7', type: 'set', domain: 'character', entity_id: '林昭', predicate: 'status', scope: 'canon', holder_id: null, from: '受伤', from_missing: false, to: '存活', evidence: [{ quote: '伤口已经结痂' }] }],
    counts: { appearances: 1, characters: 2, relations: 1, plotlines: 1, events: 1, changes: 1 },
    policy: { source: 'test', note: '面板只读真实时态状态' }
  },
  panelFullState: {
    '["character","林昭","status","canon",null]': '存活',
    '["plotline","黑风谷任务","state","canon",null]': '进行中'
  },
  proposalsJson: () => ({
    ok: true, enabled: true, work_id: 1, chapter_id: 7,
    proposals: [{
      binding_id: 'bind-prop-1', chapter_id: 7, revision_id: 'rev-9', created_at: '2026-09-30T01:00:00',
      status: 'done', analysis: { status: 'done', provider: 'api_config' },
      proposal: { events: 1, ops: 2, by_domain: { character: 2 } }, event_ids: ['evt-ch7'], pending_context: null
    }]
  }),
  appliedProposals: [],
  impactReport: {
    run_id: 'run-impact-1', mode: 'analyze', root_chapter_id: 7, tentative: false, coverage: 'all',
    changes: [{ cell: '["character","王师傅","status","canon",null]', to: '战死' }],
    downstream: [
      { chapter_id: 8, status: 'needs_review', reason: '依赖前提：王师傅仍然活着', explicit_appearances: ['王师傅'], explicit_dependencies: [{ resource_key: '王师傅的护身符' }], implicit_causal: [{ kind: 'premise_change', premise: '王师傅仍然活着', quote: '他还在等王师傅回信' }], tentative: false },
      { chapter_id: 9, status: 'kept', reason: '正文在新世界状态下仍成立', kept_revision_id: 'rev-9', explicit_appearances: [], explicit_dependencies: [], implicit_causal: [] }
    ],
    totals: { downstream: 2, kept: 1, needs_review: 1, blocked: 0, skipped_by_coverage: 0, model_calls: 1, generated_revisions: 0 },
    writer_calls: 0, notes: ['只分析、只标记；未生成后文修订']
  },
  impactRuns: [{
    id: 'run-impact-1', work_id: 1, mode: 'analyze', root_chapter_id: 7, base_commit_id: 'commit-abcdef123456',
    working_worldline_id: null, status: 'done', baseline: {}, policy: {}, authorization: {}, coverage: { coverage: 'all' },
    result: null, idempotency_key: 'impact|1|7', lease_owner: null, lease_expires_at: null, fencing_token: 0,
    created_at: '2026-09-30T01:05:00', updated_at: '2026-09-30T01:05:10'
  }],
  impactPosts: [],
  repairRun: null,
  repairSteps: [],
  repairCandidate: null,
  repairGate: { can_apply: false, reasons: ['运行状态为 running'] },
  repairStarts: [],
  repairActions: [],
  approvals: []
};
temporalStub.impactRuns[0].result = temporalStub.impactReport;

// T7 桩：时态引擎开关 / 存量重建 / bootstrap 候选（读回桩状态；写操作改桩状态）。
// 断言目标：界面读的是服务端返回的真实字段；开关分离；逐章流程真实 POST；不伪造历史。
temporalStub.temporalPuts = [];
temporalStub.stepPosts = [];
temporalStub.confirmPosts = [];
temporalStub.bootstrapPosts = [];
temporalStub.temporalFail = false;
temporalStub.temporalBroken = false;
temporalStub.engineDefault = () => ({
  ok: true, work_id: 1, version: 1, schema_ok: true, missing_tables: [],
  config: { work_id: 1, enabled: false, auto_analysis: false, repair: false, story_state_enabled: false },
  head_commit_id: null, order_version_id: null, manifest_size: 0, trust: null, commits: []
});
temporalStub.temporal = temporalStub.engineDefault();
temporalStub.backfillDefault = () => ({
  ok: true, work_id: 1,
  migration: { ok: true, applied: false, version: '1.0.0', recorded_version: '', recorded_at: '', missing_tables: [], missing_indexes: [], note: '' },
  config: { work_id: 1, enabled: false, auto_analysis: false, repair: false, story_state_enabled: false },
  totals: { chapters: 3, valid: 1, pending_confirm: 0, pending_analysis: 1, analysis_running: 0, missing_revision: 1, stale: 0, needs_review: 0, conflict: 0, blocked: 0 },
  next_chapter_id: 8, trusted_through: 0,
  chapters: [
    { index: 0, chapter_id: 7, title: '第一章', state: 'valid', revision_id: 'rev-7', revision_text_hash: 'h7', binding_id: 'bind-7', binding_validity: 'valid', analysis_status: 'done', dependencies: 1, snapshots_after: 1, provenance: {} },
    { index: 1, chapter_id: 8, title: '第二章', state: 'pending_analysis', revision_id: 'rev-8', revision_text_hash: 'h8', binding_id: 'bind-8', binding_validity: 'pending', analysis_status: '', dependencies: 0, snapshots_after: 0, provenance: {} },
    { index: 2, chapter_id: 9, title: '第三章', state: 'missing_revision', revision_id: null, revision_text_hash: '', binding_id: null, binding_validity: null, analysis_status: '', dependencies: 0, snapshots_after: 0, provenance: {} }
  ],
  bootstrap: {
    total: 1, pending: 1,
    items: [{
      candidate_key: 'bst_x', candidate_id: 'bind-boot-1', work_id: 1, chapter_id: 7, status: 'pending', validity: 'pending',
      domain: 'character', entity_id: '王师傅', predicate: 'status', value: '存活', detail: '',
      source: { table: 'characters', key: '9', field: 'status' }, suggested_effective: null,
      note: '角色卡最新 status：生效时点未知（可能是中途状态），不得当作开篇状态', decided_at: null, event_ids: ['evt-boot-1']
    }]
  },
  budget: {
    chapters_total: 3, chapters_needing_extraction: 2, chapters_awaiting_confirm: 0, model_calls_estimated: 2,
    model_calls_note: '每次抽取一章一次调用；作者可用本机 fake / 离线结果替代（零计费）。保存路径本身不调用模型。', auto_analysis_default: 'off'
  }
});
temporalStub.backfill = temporalStub.backfillDefault();
temporalStub.backfillStepOut = {
  ok: true, enabled: true, work_id: 1, chapter_id: 8, index: 1, status: 'awaiting_extraction',
  revision_id: 'rev-8', binding_id: 'bind-8', input_trusted: true, refreshed: true,
  prompt: { system: '你是长篇小说的"状态记账员"。只输出 JSON。', user: '章节：8（第二章）\n章前状态（权威来源）：...\n请输出 JSON。', input_hash: 'ih-8' },
  provenance: { manuscript: 'frozen', generation_context: 'unknown', support: 'reconstructed', note: '事后重建' }
};

const fetchStub = async (url, opts = {}) => {
  requests.push({ url: String(url), method: (opts.method || 'GET').toUpperCase(), headers: opts.headers || {}, body: opts.body });
  const u = String(url);
  let json = {};
  let status = 200;
  if (stub.serverBlocksEmpty && u.includes('/api/chapters/121')) {
    // 服务端空正文护栏的契约形状（server.js checkEmptyOverwrite）：409 + 机器可判的 code + 现正文字数。
    // 桩必须与服务端同形，否则"客户端能不能读懂这个拒绝"这件事在测试里根本发生不了。
    if ((opts.method || 'GET').toUpperCase() === 'PUT') {
      const sent = JSON.parse(String(opts.body || '{}'));
      stub.editorPutBodies.push(sent);
      if (sent.confirm_empty === true) {
        json = { id: 121, title: '第三章', content: String(sent.content || ''), summary: '', updated_at: 'after-clear' };
      } else {
        json = { error: '本章正文现有 3982 字，这次写入的内容是空的——已拒绝，未改动任何内容。', code: 'EMPTY_OVERWRITE_BLOCKED', current_chars: 3982 };
        status = 409;
      }
    } else {
      json = { id: 121, title: '第三章', content: `<p>${'正文'.repeat(900)}</p>`, summary: '', updated_at: 'base-1' };
    }
  } else if (stub.editorConflict && u.includes('/api/chapters/107')) {
    if ((opts.method || 'GET').toUpperCase() === 'PUT') {
      stub.editorPutBodies.push(JSON.parse(String(opts.body || '{}')));
      if (stub.editorPutBodies.length === 1) { json = { error: '内容已在其他窗口被修改' }; status = 409; }
      else json = { id: 107, title: '本地标题', content: '<p>本地稿</p>', summary: '', updated_at: 'server-v2' };
    } else {
      json = { id: 107, title: '服务端标题', content: '<p>服务端稿</p>', summary: '', updated_at: 'server-v2' };
    }
  } else if (stub.stale && (u.includes('/api/novel/openviking') || u.includes('/api/env/tools'))) {
    json = { error: 'API not found' };
    status = 404;
  } else
  if (u.includes('/api/ai/write')) {
    directCalls.push(JSON.parse(String(opts.body || '{}')));
    if (stub.directEmptyOnce && directCalls.length === 1) json = { reply: '' }; // 思考吃光预算 → 空回复
    else if (stub.blueprintAsProse) json = { reply: '这是没有蓝图标记的正文。\n\n第二段。' }; // 降级路径
    else json = { reply: '重试后拿到的正文' };
  }
  // ⚠️ 桩必须与服务端契约同形：/api/novel/scan 返回的是 { kind, pattern, note, count, sample }，
  // **没有 word**。此前桩里写的是 { word: … }，于是"前端读错字段名"这个真实缺陷被桩掩盖了。
  // R07：编辑规则（目录 + 选择 + 规则块预览）与确定性扫描端点
  else if (u.includes('/api/novel/editing/scan')) json = {
    ok: true,
    findings: [{ rule_id: 'deterministic:ai-tell', layer: 'deterministic', severity: 'low', paragraph: 0, excerpt: '空气仿佛凝固了', message: '命中机械表达：「仿佛」式比喻', suggestion: '改为具体动作 / 感官细节 / 潜台词。' }],
    skipped: [], scanned: { paragraphs: 3, chars: 30, deterministic: true, abilities: ['fiction-humanizer'], genre: 'general', task: 'review' }
  };
  else if (u.includes('/api/novel/editing')) json = {
    ok: true,
    catalog: {
      version: '1.0.0',
      tiers: [{ id: 'light', name: '轻度润色', summary: '最小改动' }, { id: 'deai', name: '去 AI 腔', summary: '保持剧情' }, { id: 'deep', name: '深度修稿', summary: '较大调整' }],
      abilities: [{ id: 'fiction-humanizer', name: '去 AI 腔（Humanizer）', summary: '识别机械表达', tasks: ['write', 'review'], genre_affinity: [] }],
      genres: [{ id: 'general', name: '通用' }, { id: 'mystery', name: '悬疑' }]
    },
    selection: { enabled: false, tier: 'light', abilities: [], genre: 'general' },
    block: { text: '', hash: '0000000000000000', version: '1.0.0', decisions: [], sources: [] }
  };
  // R09：作者样文 / 文风档案 / 三级意图（写操作改桩状态，读操作回读桩状态）
  else if (u.includes('/api/novel/style/samples')) {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      const s = { id: 9, work_id: 1, title: body.title || '', text: body.text || '', chars: String(body.text || '').length, content_hash: 'aaaaaaaaaaaaaaaa', enabled: true };
      styleStub.samples = [...styleStub.samples, s];
      json = { ok: true, work_id: 1, sample: s, counts: { total: styleStub.samples.length, enabled: styleStub.samples.filter((x) => x.enabled).length, chars: 100, enabled_chars: 100 }, sample_set_hash: 'set-new' };
    } else if (method === 'PUT') {
      const body = JSON.parse(String(opts.body || '{}'));
      styleStub.samples = styleStub.samples.map((s) => (s.id !== body.id ? s : (body.enabled === undefined
        ? { ...s, title: body.title !== undefined ? body.title : s.title, text: body.text !== undefined ? body.text : s.text }
        : { ...s, enabled: !!body.enabled })));
      json = { ok: true, work_id: 1, sample: styleStub.samples.find((s) => s.id === body.id) || null, counts: { total: styleStub.samples.length, enabled: styleStub.samples.filter((x) => x.enabled).length, chars: 73, enabled_chars: 73 }, sample_set_hash: 'set-a33f821832b2d3b6' };
    } else if (method === 'DELETE') {
      const id = Number((u.match(/[?&]id=(\d+)/) || [])[1] || 0);
      styleStub.samples = styleStub.samples.filter((s) => s.id !== id);
      json = { ok: true, work_id: 1, counts: { total: styleStub.samples.length, enabled: styleStub.samples.filter((x) => x.enabled).length, chars: 0, enabled_chars: 0 }, sample_set_hash: 'set-0' };
    } else {
      json = { ok: true, work_id: 1, samples: styleStub.samples, limits: { per_sample_chars: 20000, max_samples: 20, total_chars: 200000, min_sample_chars: 20 }, counts: { total: styleStub.samples.length, enabled: styleStub.samples.filter((x) => x.enabled).length, chars: 73, enabled_chars: 73 }, sample_set_hash: 'set-a33f821832b2d3b6' };
    }
  }
  else if (u.includes('/api/novel/style/profile')) {
    if ((opts.method || 'GET').toUpperCase() === 'POST') json = { ok: true, work_id: 1, profile: styleStub.profile, profile_hash: 'style-eb6c0b732c46fd60', semantic_status: 'not_run', replaced_previous: false, notes: {} };
    else json = { ok: true, work_id: 1, profile: styleStub.profile, profile_hash: 'style-eb6c0b732c46fd60', analysis_version: '1.0.0', semantic_status: 'not_run', stale: styleStub.stale, notes: {}, limits: {} };
  }
  else if (u.includes('/api/novel/author_intent')) {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'PUT') {
      const body = JSON.parse(String(opts.body || '{}'));
      const chapterId = Number(body.chapter_id) || 0;
      const found = styleStub.intents.find((x) => x.tier === body.tier && x.chapter_id === chapterId);
      if (found) { found.text = body.text; found.hard = !!body.hard; }
      else styleStub.intents.push({ id: 20 + styleStub.intents.length, work_id: 1, chapter_id: chapterId, tier: body.tier, text: body.text, hard: !!body.hard });
      json = { ok: true, work_id: 1, chapter_id: chapterId, saved: styleStub.intents.find((x) => x.tier === body.tier && x.chapter_id === chapterId), intents: styleStub.intents, merged: { resolved: [], conflicts: styleStub.conflicts, priority: [], note: '' } };
    } else if (method === 'DELETE') {
      json = { ok: true, work_id: 1, chapter_id: Number((u.match(/chapter_id=(\d+)/) || [])[1] || 0) };
    } else {
      json = { ok: true, work_id: 1, chapter_id: 0, intents: styleStub.intents, merged: { resolved: [], conflicts: styleStub.conflicts, priority: ['confirmed_story_constraints', 'chapter_contract', 'author_intent', 'generic_editing_rules'], note: '' }, tiers: [], priority: ['confirmed_story_constraints', 'chapter_contract', 'author_intent', 'generic_editing_rules'], block: '', samples: [], profile: null, evidence: { text: '', chars: 0, truncated: false, sample_ids: [] }, limits: {} };
    }
  }
  else if (u.includes('/api/novel/story_state')) json = {
    ok: true, work_id: 1, enabled: storyStub.enabled, facts: 5, timeline: 2, knowledge: 3, entities: 1, contracts: 1,
    proposals_pending: 0, proposals_stale: 0, snapshots: 1, validations: 0, state_hash: 'abcdef0123456789', kernel_version: '1.0.0'
  };
  else if (u.includes('/api/novel/state/disclosure')) json = { ok: true, work_id: 1, chapter_id: 7, chapter_title: '第一章', state_enabled: true, ...storyStub.disclosure };
  // R11：剧情分支沙盘（沙盘/候选/采纳/丢弃/取消/恢复/比较；写操作改桩状态）
  else if (/\/api\/novel\/branch\/sandboxes\/\d+\/(cancel|reopen)/.test(u)) {
    const id = Number((u.match(/sandboxes\/(\d+)/) || [])[1]);
    const op = (u.match(/\/(cancel|reopen)/) || [])[1];
    branchStub.sandboxes = branchStub.sandboxes.map((s) => (s.id === id ? { ...s, status: op === 'cancel' ? 'cancelled' : 'open' } : s));
    json = { ok: true, sandbox: { ...(branchStub.sandboxes.find((s) => s.id === id) || {}), progress: { done: 2, requested: 3, missing: 1, complete: false } }, resume: op === 'reopen' };
  }
  else if (u.includes('/api/novel/branch/sandboxes')) {
    if ((opts.method || 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      const sb = { id: 22, work_id: 1, chapter_id: body.chapter_id, requested: body.requested, status: 'open', deps: { hash: 'sandbox-newnewnewnew0000' }, progress: { done: 0, requested: body.requested, missing: body.requested, complete: false } };
      branchStub.sandboxes = [...branchStub.sandboxes, sb];
      json = { ok: true, sandbox: sb, progress: sb.progress, deps: sb.deps, cursor: { chapter_index: 2 }, limits: { min_candidates: 2, max_candidates: 5 }, boundary: { candidates_are_facts: false } };
    } else {
      json = { ok: true, work_id: 1, chapter_id: 7, sandboxes: branchStub.sandboxes, limits: { min_candidates: 2, max_candidates: 5 }, note: '沙盘运行可取消/恢复：取消后已产出的候选仍可阅读；恢复只继续未完成槽位，不重跑已完成候选。' };
    }
  }
  else if (/\/api\/novel\/branch\/candidates\/\d+\/(adopt|discard)/.test(u)) {
    const id = Number((u.match(/candidates\/(\d+)/) || [])[1]);
    const op = (u.match(/\/(adopt|discard)/) || [])[1];
    branchStub.candidates = branchStub.candidates.map((c) => (c.id === id ? { ...c, status: op === 'adopt' ? 'adopted' : 'discarded' } : c));
    const c = branchStub.candidates.find((x) => x.id === id);
    json = op === 'adopt'
      ? { ok: true, candidate_id: id, candidate: c, adopted: { blueprint_written: true, contract_saved: false }, contract_saved: false }
      : { ok: true, candidate_id: id, candidate: c };
  }
  else if (/\/api\/novel\/branch\/candidates\/\d+/.test(u)) {
    const id = Number((u.match(/candidates\/(\d+)/) || [])[1]);
    const c = branchStub.candidates.find((x) => x.id === id) || branchStub.candidates[0];
    json = {
      ok: true, candidate: { ...c, stale_now: true, stale_changed: ['content'] }, current_deps: {},
      adoption_plan: { blueprint: { scene_goal: c.core_action, plot_points: '摸清换班时刻' }, contract_suggestion: { note: `来自剧情候选 #${id}（第一章）` }, never_touched: ['chapters.content', 'story_facts', 'story_events', 'character_knowledge', 'characters'], disclaimer: '只写蓝图' },
      boundary: {}
    };
  }
  else if (u.includes('/api/novel/branch/candidates')) {
    if ((opts.method || 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      branchStub.submitted.push(body);
      const created = (body.candidates || []).map((c, i) => ({ id: 200 + i, work_id: 1, sandbox_id: body.sandbox_id || 21, chapter_id: body.chapter_id, ordinal: i + 1, title: c.title, core_action: c.core_action, conflict: c.conflict, counts: { choices: (c.character_choices || []).length, beats: 0, consequences: (c.consequences || []).length, risks: 0, required_setup: 0, relations_foreshadows: 0 }, intent_stance: 'neutral', status: 'candidate', created_by: 'author' }));
      json = { ok: true, work_id: 1, chapter_id: body.chapter_id, sandbox: { id: body.sandbox_id || 21, requested: 3 }, progress: { done: 3, requested: 3, missing: 0, complete: true }, candidates: created, distinctness: { ok: true, report: [] }, knowledge: [{ index: 0, status: 'checked', warnings: [] }], deps: {}, boundary: { candidates_are_facts: false } };
    } else {
      json = { ok: true, work_id: 1, chapter_id: 7, status: null, candidates: branchStub.candidates, current_deps: {}, limits: {}, note: 'stale_now 表示保存候选时的依赖基线（状态/正文/契约/作者意图/披露指纹）与现在不一致：旧候选仍可阅读，重新采纳必须先复核或重新生成。' };
    }
  }
  else if (u.includes('/api/novel/branch/compare')) {
    const body = JSON.parse(String(opts.body || '{}'));
    const ids = body.ids || [];
    json = {
      ok: true, work_id: 1,
      candidates: ids.map((id) => branchStub.candidates.find((c) => c.id === id)),
      comparisons: [{ a: { id: ids[0], title: '潜入钟楼' }, b: { id: ids[1], title: '正面质问' }, dimensions: [{ key: 'core_action', label: '核心行动', a: '潜入', b: '质问', same: false }, { key: 'risks', label: '风险', a: '守卫换班延迟', b: '守卫换班延迟', same: true }], differences: ['core_action'], same_count: 1, note: '只并列差异，不替作者打分或排序。' }],
      note: '只并列差异，不替作者打分或排序；未采纳的候选不是本书事实。'
    };
  }
  // R12：导入后分析重建（状态/规划/记录/确认/取消；写操作改桩状态）
  else if (u.includes('/api/import/rebuild/status')) json = {
    ok: true, work_id: 1, run: rebuildStub.run, batches: rebuildStub.batches, counts: rebuildStub.counts,
    progress: rebuildProgress(), rules: { version: '1.0.0', batch: '整本书不得作为一次请求发送', resume: '基线一致才复用，变化标 stale' },
    limits: { max_chapters_per_batch: 6, max_chars_per_batch: 12000 }, categories: [{ key: 'entity', label: '人物/实体' }]
  };
  else if (u.includes('/api/import/rebuild/plan')) {
    const body = JSON.parse(String(opts.body || '{}'));
    json = {
      ok: true, work_id: body.work_id, run: rebuildStub.run, batches: rebuildStub.batches, counts: rebuildStub.counts,
      progress: rebuildProgress(), rules: { version: '1.0.0' }, limits: { max_chapters_per_batch: 6 }, categories: [],
      note: '抽取由调用方按批执行：挑 state=pending/stale 的批次逐批跑，再用 record 记录结果；不要整本一次请求。'
    };
  }
  else if (u.includes('/api/import/rebuild/record')) {
    const body = JSON.parse(String(opts.body || '{}'));
    rebuildStub.recorded.push(body);
    const items = (body.result && body.result.items) || [];
    rebuildStub.batches = rebuildStub.batches.map((b) => Number(b.batch_index) === Number(body.batch_index)
      ? { ...b, db_status: 'extracted', state: 'reuse', result_hash: 'rbnewresult654321', attempts: 1, proposals: items.length }
      : b);
    json = { ok: true, run_id: 31, batch_index: body.batch_index, status: 'extracted', result_hash: 'rbnewresult654321', stats: { items: items.length, valid: items.length, conflicts: 0 }, proposals: items.length, skipped: [], note: '候选已记录（未写入任何正式状态）' };
  }
  else if (u.includes('/api/import/rebuild/confirm')) {
    const body = JSON.parse(String(opts.body || '{}'));
    rebuildStub.confirmed.push(body);
    const idx = Array.isArray(body.batch_indexes) && body.batch_indexes.length ? Number(body.batch_indexes[0]) : 1;
    rebuildStub.batches = rebuildStub.batches.map((b) => Number(b.batch_index) === idx ? { ...b, db_status: 'confirmed', proposal_ids: [701, 702] } : b);
    json = {
      ok: true, applied: 1, proposals_created: 2, stale: 0, skipped: 1,
      results: [{ batch_index: idx, verdict: 'confirmed', proposal_ids: [701, 702], applied_ops: 3, snapshot_id: 9 }],
      progress: rebuildProgress(), rebuild_complete: false,
      assembled: { story_state_enabled: true, context_ready: false, synced: true, note: '仍有未确认/过期的批次：不得宣称已完整重建（状态端点可查看剩余批次）。' }
    };
  }
  else if (u.includes('/api/import/rebuild/cancel')) {
    const body = JSON.parse(String(opts.body || '{}'));
    rebuildStub.cancelled = true;
    rebuildStub.run = { ...rebuildStub.run, status: 'cancelled' };
    json = { ok: true, run: rebuildStub.run, progress: rebuildProgress(), note: '已取消：已记录的批次结果保留，恢复时用 plan 带 run_id 继续（基线不一致的批次会标 stale）。' };
  }
  // P4：共享资料库（列表 / 检索 / 读原文 / 开关 / 导入 plan+confirm / 标记与删除；写操作改桩状态）
  else if (u.includes('/api/novel/library/')) {
    if (u.includes('/library/status')) {
      const workId = Number((u.match(/[?&]work_id=(\d+)/) || [])[1] || 0);
      json = libraryStatusJson(workId);
    } else if (u.includes('/library/search')) {
      const q = decodeURIComponent((u.match(/[?&]q=([^&]*)/) || [])[1] || '');
      const category = decodeURIComponent((u.match(/[?&]category=([^&]*)/) || [])[1] || '');
      const docs = libraryStub.docs.filter((d) => d.status === 'active' && (!category || d.category === category));
      const matched = q ? docs.filter((d) => `${d.title} ${d.slug} ${d.source_path}`.includes(q)) : [];
      const mode = q && matched.length ? 'semantic' : 'keyword';
      json = {
        ok: true, q, category, mode, total: docs.length,
        hits: matched.map((d) => ({
          id: d.id, category: d.category, slug: d.slug, title: d.title, uri: d.uri,
          score: mode === 'semantic' ? 87 : undefined,
          abstract: mode === 'semantic' ? '潮汐会记账：先记账，再谈情。' : undefined
        }))
      };
    } else if (u.includes('/library/doc/')) {
      // DELETE /api/novel/library/doc/:id —— 默认只标记缺失；confirm=1 才真删
      const id = Number((u.match(/\/library\/doc\/(\d+)/) || [])[1] || 0);
      const doc = libraryStub.docs.find((d) => d.id === id) || null;
      if (!doc) { json = { error: '资料不存在' }; status = 404; }
      else if (u.includes('confirm=1')) {
        libraryStub.docs = libraryStub.docs.filter((d) => d.id !== id);
        json = { ok: true, removed: doc.uri, id };
      } else {
        doc.status = 'marked_missing';
        json = { ok: true, marked_missing: true, doc: { id, status: 'marked_missing' }, hint: '默认只标记缺失；确认删除请带 confirm=1（会同时从记忆库删除该文件并删登记行）' };
      }
    } else if (u.includes('/library/doc')) {
      // GET /api/novel/library/doc?id=&offset=&limit= —— 服务端按行切片
      const id = Number((u.match(/[?&]id=(\d+)/) || [])[1] || 0);
      const offset = Number((u.match(/[?&]offset=(\d+)/) || [])[1] || 0);
      const limit = Number((u.match(/[?&]limit=(\d+)/) || [])[1] || 30);
      const doc = libraryStub.docs.find((d) => d.id === id && d.status === 'active') || null;
      if (!doc) { json = { error: '资料不存在或已被移除' }; status = 404; }
      else {
        libraryStub.docReads.push({ id, offset, limit });
        json = {
          ok: true,
          doc: { id: doc.id, uri: doc.uri, rel: doc.rel, category: doc.category, slug: doc.slug, title: doc.title, total_chars: doc.chars, total_bytes: doc.bytes, status: doc.status, indexed_at: doc.indexed_at },
          text: libraryStub.docLines.slice(offset, offset + limit).join('\n')
        };
      }
    } else if (u.includes('/library/enabled')) {
      const body = JSON.parse(String(opts.body || '{}'));
      libraryStub.enabled = body.enabled === true;
      libraryStub.enabledFor = Number(body.work_id) || 0;
      json = { ok: true, work_id: Number(body.work_id) || 0, enabled: libraryStub.enabled };
    } else if (u.includes('/library/import/confirm')) {
      const body = JSON.parse(String(opts.body || '{}'));
      const dir = String(body.dir || '');
      const indexedAt = '2026-09-28T04:00:00';
      const updated = { id: 41, category: '设定', slug: 'tide-ledger', title: '潮汐会的记账规矩', chars: 1244, bytes: 2700, est_chunks: 3, status: 'active', indexed_at: indexedAt, source_path: `${dir}/设定/tide-ledger.md`, rel: '设定/tide-ledger.md', uri: 'viking://user/default/resources/novel-studio-library/设定/tide-ledger.md' };
      const added = { id: 43, category: '方法', slug: 'scene-notes', title: '场景描写笔记', chars: 900, bytes: 1800, est_chunks: 2, status: 'active', indexed_at: indexedAt, source_path: `${dir}/方法/scene-notes.md`, rel: '方法/scene-notes.md', uri: 'viking://user/default/resources/novel-studio-library/方法/scene-notes.md' };
      libraryStub.docs = libraryStub.docs.map((d) => (d.id === 41 ? updated : d)).concat([added]);
      json = {
        ok: true, executed: true, dir,
        written: [{ rel: updated.rel, uri: updated.uri, action: 'update', chars: updated.chars }, { rel: added.rel, uri: added.uri, action: 'add', chars: added.chars }],
        failed: [], skipped: [],
        summary: { files_scanned: 3, add: 1, update: 1, skip_unchanged: 1, skipped_files: 0, will_write: 2, bytes: 4500, chars: 2144, est_chunks: 5, written: 2, failed: 0 },
        index: { key: 'ov_indexed_at:library', at: indexedAt, wait: false, note: '异步索引：写后约 30 秒内可被召回' }
      };
    } else if (u.includes('/library/import')) {
      const body = JSON.parse(String(opts.body || '{}'));
      const dir = String(body.dir || '');
      // 与服务端同形：dry-run 返回 path.resolve 归一化后的目录（Windows 反斜杠、去尾斜杠）；
      // 桩若直接回显原输入，前端「归一化后再比对」的行为会被测成假绿。
      const resolvedDir = dir.replace(/\//g, '\\').replace(/\\+$/, '');
      json = {
        ok: true, dry_run: true, dir: resolvedDir,
        items: [
          { source_path: `${dir}/方法/scene-notes.md`, rel_path: '方法/scene-notes.md', uri: 'viking://user/default/resources/novel-studio-library/方法/scene-notes.md', rel: '方法/scene-notes.md', category: '方法', slug: 'scene-notes', title: '场景描写笔记', action: 'add', reason: '新入库', sha256: 'newsha1', bytes: 1800, chars: 900, est_chunks: 2, warnings: [] },
          { source_path: `${dir}/设定/tide-ledger.md`, rel_path: '设定/tide-ledger.md', uri: 'viking://user/default/resources/novel-studio-library/设定/tide-ledger.md', rel: '设定/tide-ledger.md', category: '设定', slug: 'tide-ledger', title: '潮汐会的记账规矩', action: 'update', reason: '内容有更新（sha256 变了）', sha256: 'newsha2', bytes: 2700, chars: 1244, est_chunks: 3, warnings: [] },
          { source_path: `${dir}/设定/old-notes.md`, rel_path: '设定/old-notes.md', uri: 'viking://user/default/resources/novel-studio-library/设定/old-notes.md', rel: '设定/old-notes.md', category: '设定', slug: 'old-notes', title: '旧笔记', action: 'skip', reason: '内容未变（sha256 相同）', sha256: 'same', bytes: 500, chars: 200, est_chunks: 1, warnings: [] }
        ],
        skipped: [{ path: '随笔.pdf', code: 'ext_not_allowed', reason: '扩展名不在白名单（.md / .txt）' }],
        truncated: false,
        summary: { files_scanned: 4, add: 1, update: 1, skip_unchanged: 1, skipped_files: 1, will_write: 2, bytes: 4500, chars: 2144, est_chunks: 5 },
        rules: { version: '1.0.0', exts: ['.md', '.txt'], max_file_bytes: 2097152, max_files: 500, ignore_dirs: ['node_modules', '.git'], symlink: '不跟随（文件与目录都跳过）', encoding: '严格 UTF-8（失败即跳过，不猜编码）', target: '<共享资料根>/<分类>/<slug>.md（分类一层目录）' }
      };
    } else { json = { error: '未知的资料库操作' }; status = 404; }
  }
  else if (u.includes('/api/novel/scan')) json = { ok: true, total: 1, hits: [{ kind: 'phrase', pattern: '嘴角勾起', note: '', count: 1, sample: '他嘴角勾起一抹笑' }] };
  // T6：章末状态面板 / 提案组 / 影响分析 / 逐章重建 / 候选修订（读回桩状态；写操作改桩状态）
  else if (u.includes('/api/novel/state/panel')) {
    const chapterId = Number((u.match(/chapter_id=(\d+)/) || [])[1] || 7);
    const boundary = (u.match(/boundary=(\w+)/) || [])[1] || 'after';
    const full = /[?&]full=1/.test(u);
    temporalStub.panelCalls.push({ chapterId, boundary, full });
    const delay = (temporalStub.panelDelays && temporalStub.panelDelays[chapterId]) || 0;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    // 按章给不同状态：第 7 章王师傅存活（未出场），第 8 章战死——面板必须按章显示，不得把未来状态泄漏到过去。
    const rows = chapterId >= 8
      ? [{ entity_id: '林昭', status: '存活', location: '青云镇', in_chapter: true }, { entity_id: '王师傅', status: '战死', location: '黑风谷', in_chapter: true }]
      : temporalStub.panel.characters;
    json = Object.assign({}, temporalStub.panel, {
      chapter_id: chapterId, boundary,
      characters: rows,
      full_state: full ? temporalStub.panelFullState : undefined
    });
  }
  else if (u.includes('/api/novel/state/proposal-groups')) {
    if ((opts.method || 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.appliedProposals.push(body);
      json = { ok: true, enabled: true, work_id: 1, chapter_id: body.chapter_id, decision: 'valid', binding_id: decodeURIComponent((u.match(/proposal-groups\/([^/]+)\/apply/) || [])[1] || ''), event_ids: ['evt-ch7'] };
    } else {
      json = temporalStub.proposalsJson();
    }
  }
  else if (u.includes('/api/novel/state/impact')) {
    if ((opts.method || 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.impactPosts.push(body);
      json = { ok: true, enabled: true, tentative: false, run: temporalStub.impactRuns[0], report: temporalStub.impactReport };
    } else if (/run_id=/.test(u)) {
      json = { ok: true, enabled: true, run: temporalStub.impactRuns[0], steps: [], report: temporalStub.impactReport, coverage: 'all', policy: {}, baseline: {} };
    } else {
      json = { ok: true, work_id: 1, runs: temporalStub.impactRuns };
    }
  }
  else if (u.includes('/api/novel/state/repair')) {
    const method = (opts.method || 'GET').toUpperCase();
    const action = (u.match(/repair\/(\w+)/) || [])[1] || '';
    if (method === 'POST' && action === 'start') {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.repairStarts.push(body);
      temporalStub.repairRun = {
        id: 'run-repair-1', work_id: 1, mode: 'repair', root_chapter_id: Number(body.root_chapter_id) || 7,
        base_commit_id: 'commit-abcdef123456', working_worldline_id: null, status: 'running',
        baseline: {}, policy: {}, authorization: {}, coverage: { coverage: 'all' },
        result: { totals: { chapters: 2, kept: 1, repaired: 0, needs_review: 0, blocked: 0, model_calls: 1, tokens: 120 }, halt: null },
        idempotency_key: 'repair|1|7', lease_owner: 'test', lease_expires_at: null, fencing_token: 1,
        created_at: '2026-09-30T02:00:00', updated_at: '2026-09-30T02:00:00'
      };
      temporalStub.repairSteps = [
        { id: 'step-1', work_id: 1, run_id: 'run-repair-1', chapter_id: 8, step_key: 'ch8', input_fingerprint: 'fp-1', attempt: 1, status: 'queued', candidate_revision_id: null, candidate_binding_id: null, result: {}, created_at: '2026-09-30T02:00:00', updated_at: '2026-09-30T02:00:00' },
        { id: 'step-2', work_id: 1, run_id: 'run-repair-1', chapter_id: 9, step_key: 'ch9', input_fingerprint: 'fp-2', attempt: 1, status: 'queued', candidate_revision_id: null, candidate_binding_id: null, result: {}, created_at: '2026-09-30T02:00:00', updated_at: '2026-09-30T02:00:00' }
      ];
      temporalStub.repairCandidate = null;
      temporalStub.repairGate = { can_apply: false, reasons: ['运行状态为 running'] };
      json = { ok: true, enabled: true, reused: false, run: temporalStub.repairRun, steps: temporalStub.repairSteps };
    } else if (method === 'POST') {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.repairActions.push({ action, body });
      if (action === 'apply') {
        temporalStub.repairRun = { ...temporalStub.repairRun, status: 'applied' };
        json = { ok: true, enabled: true, applied: true, run_id: body.run_id, commit_id: 'commit-applied-1' };
      } else if (action === 'cancel') {
        temporalStub.repairRun = { ...temporalStub.repairRun, status: 'paused' };
        json = { ok: true, enabled: true, run: temporalStub.repairRun };
      } else if (action === 'revert') {
        temporalStub.repairRun = { ...temporalStub.repairRun, status: 'reverted' };
        json = { ok: true, enabled: true, run: temporalStub.repairRun };
      } else {
        json = { ok: true, enabled: true, run: temporalStub.repairRun };
      }
    } else if (/run_id=/.test(u) && temporalStub.repairRun) {
      json = { ok: true, enabled: true, work_id: 1, run: temporalStub.repairRun, steps: temporalStub.repairSteps, candidate: temporalStub.repairCandidate, ready_gate: temporalStub.repairGate };
    } else {
      json = { ok: true, work_id: 1, runs: temporalStub.repairRun ? [temporalStub.repairRun] : [] };
    }
  }
  // T7：时态引擎开关（GET 总览 / PUT 分离开关 + enable_scope）与存量重建（step / confirm / bootstrap）
  else if (u.includes('/api/novel/state/temporal')) {
    const method = (opts.method || 'GET').toUpperCase();
    if (temporalStub.temporalFail) { json = { error: 'temporal boom' }; status = 500; }
    else if (temporalStub.temporalBroken) { json = { ...temporalStub.temporal, schema_ok: false, missing_tables: ['story_commits'] }; }
    else if (method === 'PUT') {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.temporalPuts.push(body);
      const config = { ...temporalStub.temporal.config };
      if (body.temporal_enabled !== undefined) config.enabled = !!body.temporal_enabled;
      if (body.auto_analysis_enabled !== undefined) config.auto_analysis = !!body.auto_analysis_enabled;
      if (body.repair_enabled !== undefined) config.repair = !!body.repair_enabled;
      temporalStub.temporal = { ...temporalStub.temporal, config, schema_ok: true, missing_tables: [] };
      const enableScope = (config.enabled && body.temporal_enabled === true)
        ? {
          ok: true, work_id: 1,
          pending_rebuild: { chapters: 2 },
          upcoming: [{ chapter_id: 8, index: 1, state: 'pending_analysis' }, { chapter_id: 9, index: 2, state: 'missing_revision' }],
          bootstrap_pending: 1,
          budget: { chapters_total: 3, chapters_needing_extraction: 2, chapters_awaiting_confirm: 0, model_calls_estimated: 2, auto_analysis_default: 'off' },
          notes: ['旧作品默认不启用自动模型分析：auto_analysis_enabled 仍为 0 时，保存只登记修订与待确认提案。']
        }
        : null;
      json = {
        ...temporalStub.temporal,
        migration: { ok: true, applied: true, version: '1.0.0', recorded_version: '1.0.0', recorded_at: '2026-09-30T04:00:00', missing_tables: [], missing_indexes: [], note: '' },
        enable_scope: enableScope
      };
    } else {
      json = temporalStub.temporal;
    }
  }
  else if (u.includes('/api/novel/state/backfill')) {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'POST' && u.includes('/bootstrap/plan')) {
      temporalStub.bootstrapPosts.push({ action: 'plan' });
      json = { ok: true, enabled: true, work_id: 1, anchor_chapter_id: 7, found: 1, created: 0, deferred: [], skipped: [], candidates: temporalStub.backfill.bootstrap.items, note: '候选只是待确认记录（pending 绑定 + 未确认事件）：确认前不进入任何章的历史状态。' };
    } else if (method === 'POST' && u.includes('/bootstrap/decide')) {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.bootstrapPosts.push({ action: 'decide', body });
      const next = { ...temporalStub.backfill };
      next.bootstrap = { total: 1, pending: 0, items: temporalStub.backfill.bootstrap.items.map((c) => ({ ...c, status: body.decision === 'reject' ? 'rejected' : 'confirmed' })) };
      temporalStub.backfill = next;
      json = { ok: true, enabled: true, work_id: 1, decision: body.decision === 'reject' ? 'rejected' : 'valid', candidate: temporalStub.backfill.bootstrap.items[0], note: body.decision === 'reject' ? '已拒绝：没有写入任何状态。' : '已确认' };
    } else if (method === 'POST' && /\/backfill\/step/.test(u)) {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.stepPosts.push(body);
      if (body.result) {
        json = { ok: true, enabled: true, work_id: 1, chapter_id: body.chapter_id, index: 1, status: 'pending_confirm', binding_id: 'bind-8', revision_id: 'rev-8', proposal: { events: 1, ops: 1 }, issues: [], note: '候选已登记（未写入任何正式状态）：请作者确认本章后可信前缀才会前进。' };
      } else {
        json = { ...temporalStub.backfillStepOut, chapter_id: body.chapter_id };
      }
    } else if (method === 'POST' && /\/backfill\/confirm/.test(u)) {
      const body = JSON.parse(String(opts.body || '{}'));
      temporalStub.confirmPosts.push(body);
      if (Number(body.chapter_id) !== 8) { json = { error: '本章没有待确认提案（先跑 backfill step 记录抽取结果）' }; status = 409; }
      else json = { ok: true, enabled: true, work_id: 1, chapter_id: body.chapter_id, decision: 'valid', binding_id: 'bind-8', trusted_through: 1, note: '本章已按序确认：可信前缀前进；如正文仍成立则无需改写。' };
    } else {
      json = temporalStub.backfill;
    }
  }
  else if (u.includes('/api/novel/state/revision')) {
    const revisionId = decodeURIComponent((u.match(/revision_id=([^&]+)/) || [])[1] || '');
    json = { ok: true, work_id: 1, revision: { id: revisionId, chapter_id: 8, content_html: '<p>新的正文第一段。</p><p>新的正文第二段。</p>', text_hash: 'hash-rev-cand-1', created_at: '2026-09-30T02:00:00', origin: 'repair' } };
  }
  else if (u.includes('/api/novel/approvals')) {
    const body = JSON.parse(String(opts.body || '{}'));
    temporalStub.approvals.push(body);
    json = { ok: true, id: 'appr-' + temporalStub.approvals.length, status: 'active', op: body.op, work_id: body.work_id, binding_json: {}, baseline_hash: 'basehash00000000', expires_at: '2026-09-30T03:00:00' };
  }
  else if (u.includes('/api/debug/state')) json = { ok: true, state: { recording: false }, config: {} };
  else if (u.includes('/api/debug/start')) json = { ok: true, recording: true, session_id: 'test-session' };
  else if (u.includes('/api/debug/stop')) json = { ok: true, recording: false, summary: { ops: 1, nodes: 3, prompt_tokens: 10, completion_tokens: 5 } };
  else if (u.includes('/api/debug/op')) json = { ok: true, summary: { opId: 'x' } };
  else if (u.includes('/api/debug/ops')) json = { ok: true, ops: [], tools: [], summary: {} };
  else if (u.includes('/api/debug/sessions')) json = { ok: true, sessions: [{ file: 'trace-a.jsonl', size: 1024, mtime: '2026-09-14T10:00:00.000Z', current: true }] };
  // 作品数据（编辑规则卡用例需要最小作品状态；其余用例不受影响：返回空集合）
  // NS-030：书架统计轻量投影（不含任何章节正文）
  else if (u.includes('/api/works/meta')) {
    const ids = ((u.match(/[?&]ids=([\d,]+)/) || [])[1] || '').split(',').map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    json = { ok: true, items: ids.map((id) => ({ work_id: id, chapters: 2, words: 120, recent_id: id * 10 + 2, recent_title: '第二章', recent_updated_at: '2026-01-01T00:00:00Z', revision: 'rev-' + id })) };
  }
  else if (/\/api\/works\/\d+/.test(u)) json = { id: Number(u.match(/\/api\/works\/(\d+)/)[1]), title: '编辑规则测试书', description: '', author_note: '' };
  else if (/\/(volumes|plotlines|chapters|categories|terms|characters|relations|plotline_characters|world_entries)\?work_id=/.test(u)) json = [];
  else if (u.includes('/api/works')) json = [];
  else if (u.includes('/api/api_configs')) json = [];
  else if (u.includes('/api/novel/openviking')) {
    json = {
      ok: true,
      endpoint: 'http://127.0.0.1:1933',
      endpoint_source: 'default',
      endpoint_source_label: '默认值',
      api_key_source: 'cli',
      api_key_source_label: '~/.openviking/ovcli.conf',
      has_api_key: true,
      config_paths: { cli: 'C:/Users/x/.openviking/ovcli.conf', conf: 'C:/Users/x/.openviking/ov.conf' },
      workshop: { endpoint: '', api_key_mask: '', has_api_key: false },
      semantic: { setting_enabled: true, effective_enabled: true },
      healthy: true,
      pending: 0,
      work_root: 'viking://user/default/resources/novel-studio'
    };
  } else if (u.includes('/api/env/tools')) {
    json = {
      ok: true,
      node: { version: 'v24.19.0', sqlite_ok: true, note: '' },
      server: { port: 3738, pid: 1, data_dir: 'C:/tmp/ns/data', log_dir: 'C:/tmp/ns/data/logs' },
      dsh: {
        dir: 'C:/fake/deepseek-harness', source: 'sibling', found: true, built: true, looks_like_dsh: true,
        checked: [{ source: 'sibling', label: '工坊仓库同级的 deepseek-harness', dir: 'C:/fake/deepseek-harness', ok: true }],
        override: '', profile: 'novel', settings_file: 'C:/fake/.dsh-novel/settings.yaml',
        task_home: { home: 'C:/fake/.dsh-novel', path: 'C:/fake/.dsh-novel', ambient: '', overridesAmbient: false },
        plugin: {
          dir: 'C:/repo/harness-plugins/novel-writing', exists: true,
          installs: [{ home: 'C:/fake/.dsh-novel', profile: 'novel', path: 'C:/fake/.dsh-novel/profiles/novel/node_modules/novel-writing', exists: true, points_here: true, is_link: true }],
          installed: true,
          gui_preset: { path: 'C:/fake/.dsh/.agent-presets/novel-writing', exists: false }
        }
      },
      openviking: {
        endpoint: 'http://127.0.0.1:1933', endpoint_source: 'default', endpoint_source_label: '默认值',
        api_key_source: 'cli', api_key_source_label: '~/.openviking/ovcli.conf', has_api_key: true,
        config_paths: { cli: 'C:/Users/x/.openviking/ovcli.conf', conf: '' },
        setting_enabled: true, effective_enabled: true, pending: 0
      }
    };
  }
  return { ok: status === 200, status, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json, blob: async () => ({}) };
};

const sandbox = {
  document: doc,
  // getSelection 必须有：`buildAIWritingInitialRequest` 会调它，缺了会抛错并被上层的 catch 吞掉——
  // 结果是"测试跑到了函数、但根本没走到被测分支"（第一版第 11 段的假绿就是这么来的）。
  window: { addEventListener: () => {}, removeEventListener: () => {}, getSelection: () => null, location: { href: 'http://127.0.0.1:3738/' } },
  navigator: { sendBeacon: () => true, userAgent: 'node-stub' },
  location: { href: 'http://127.0.0.1:3738/', hash: '', pathname: '/' },
  localStorage: storage(),
  sessionStorage: storage(),
  fetch: fetchStub,
  performance: { now: () => Date.now() },
  console,
  JSON, Math, Date, Object, Array, String, Number, Boolean, Promise, Map, Set, WeakMap, WeakSet,
  Error, TypeError, RangeError, RegExp, Symbol, Proxy, Reflect, Intl,
  parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
  setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  URL, URLSearchParams, Blob: class { constructor() {} }, AbortController: class { constructor() { this.signal = {}; } },
  AbortSignal: { timeout: () => ({}) },
  TextDecoder: class { decode() { return ''; } }, TextEncoder: class {},
  EventSource: class { constructor() {} close() {} },
  DOMParser: class { parseFromString() { return { body: Object.assign(new El('body'), { childNodes: [] }) }; } },
  Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, Element: El, HTMLElement: El,
  crypto: { randomUUID: () => 'uuid-' + Math.random().toString(36).slice(2, 10) },
  structuredClone: (x) => JSON.parse(JSON.stringify(x)),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  alert: () => {}, confirm: () => true, prompt: () => null
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

// ---------- 运行 ----------
// 注意：app.js 里的 `const trace` / `function ...` 是脚本级词法绑定，不会挂到 vm 上下文对象上，
// 因此把「探针」拼进同一段脚本一起执行，由它把需要的引用导出到 globalThis.__probe。
const probeSrc = `
globalThis.__probe = {
  trace, goView, render, api, toast,
  traceToggle, traceStop, traceWrapHandler, traceHeaders, traceApiRecord,
  traceStart, traceStopStream, traceRenderTopbarButton, traceOpSummary, renderTraceList, traceShape, traceCallerLocation,
  traceUpsertOp, traceHandleStreamItem, traceFilteredOps, normalizeTraceSummary,
  extractReviewFromText, extractJSONFromText,
  parseBlueprintJSON, detectNonProseOutput, buildAIWritingProseRetryPrompt, BLUEPRINT_FIELDS,
  HELP_TEXT, helpDot, fieldHelp, helpTitle, renderToolRows, TOOL_SPECS, loadOpenVikingStatus, loadEnvTools,
  tooltipHtmlFor,
  state, openLastReview, htmlNodeToText, editorPlainText, diffParagraphs,
  saveChapterSnapshot, resolveEditorConflict, flushSave, flushEditorSaves, scheduleSave,
  writeChapterBody, editorSnapIsBlank, readableCharCount, recoveryBarHtml, knownChapterBodyChars, clearChapterBodyExplicit, restoreLastSavedVersion, refreshChapterRecovery,
  renderEditorSaveStatus, captureActiveEditorSnapshot, pendingEditorSnapshotFor, retryUnsavedEditorSaves, autoResolveEditorConflictSnapshot,
  exportSavedDownload, pendingExportChapters, loadWorksMeta, loadWorkMeta, renderWorks, editorDraftHtmlFor, hasUnsavedEditorWork,
  unsavedEditorWorkLabel, unsavedEditorWorkChapterId, localDraftForChapter, restoreLocalDraftForChapter, discardLocalDraftForChapter,
  discardPendingEditorWorkFor, applyEditorSaveSuccess, shouldWarnBeforeUnload,
  adoptEditorContentImpl,
  settleOldContentBeforeOverwrite, reportLegacyGuardFailures, pendingEditorSnapshotFor, discardPendingEditorWorkFor, discardSupersededEditorWorkFor,
  proposalRefOf, collectCheckedProposalRefs, proposalIdsOfRefs,
  parseRevisionPatches, applyRevisionPatches, tryApplyRevisionOutput, buildAIRevisionPatchPrompt, buildAIRevisionPrompt,
  parseRevisionPatchesDetailed, revisionPatchEngine, revisionSnapshotFor, revisionSpanCatalogue,
  showRevisionUnresolved, refineByFullRewrite, revisionCoverageHtml, showRevisionDispositions,
  revisionPlanEngine, revisionPlanFor, revisionAuthorizationFor, issueStableId, revisionRetryBudgetFor, revisionRetryBudgetKey, revisionSpanCatalogue, showReviewReport, revisionPreference, setRevisionPreference,
  revisionFindingsFor, revisionHasStructuredEvidence, revisionSemanticFor, revisionClosureFor, revisionResultToast, revisionClosureHtml,
  revisionAutoRepairEnabled, revisionAutoRepairNotice, runRevisionAutoRepair, revisionPlanForIssues, mergeRepairPatches, mergeRepairCoverage,
  revisionArticleForRepair,
  reportConsistencyHtml,
  reviewFindingsAuditHtml, chapterBodyEmptyInDb,
  revisionComparisonHtml, showRevisionComparison,
  patchSafetyEngine, patchSafetyOptions, patchSafetyGate, patchSafetyVerify, patchSafetyNotesHtml,
  WRITING_DISCIPLINE, WRITING_DISCIPLINE_REVIEW, buildAIWritingBlueprintPrompt, buildAIWritingProsePrompt, buildAIReviewPrompt, buildRedlineScanText, showReviewDiff, mergeReviewDiff, revisionBaseArticle, chapterTitleOf, refineByChecklist, runArticleReview, batchGenerateChapters, aiContextTruncated, directAIWrite,
  // 2026-12-19（G2）：AI 设定修改 / 题材设置 / 红线格式适配的离线探针
  buildAIWriteQualityPrompt, buildAIWriteRepairPrompt, parseCanonChangeOutput, buildAICanonChangePrompt,
  canonChangeSetPanelHtml, captureCanonSelection, canonItemsOf, canonChangeBlockText, canonValueText, canonFeedbackLines,
  canonDecisionLines, canonDecisionLabel, canonReviewSelectionOf, discardCanonDraftSet, renderCharacters,
  redlineKindLabel, redlineSourceOf, redlineRowHtml, collectRedlineRows, openGenreSettingsModal, saveGenreSettings,
  applyAIWritingArticle, showAIWritingResult,
  revisionMergeGate, revisionChapterBaseline, mergeConflictCopyOf, unresolvedIssueIdsOf, showMergeConflictDialog, rebaseMergeOnCurrentText, showForceOverwriteConfirm,
  revisionAuditChecksForWorkspace, reviewEvidenceHtml,
  continuityGuardSummaryHtml,
  streamAIDirectWrite,
  performToolbarAIWrite, askAIQuestion, askToolbarAIWriteRequirement, showBlueprintConfirm, openModal, closeModal, restoreChapterDraft, previewChapterDraft, dismissChapterDraft, refreshRecoveryBar, dismissJobResult, dismissChapterReview,
  loadAIContext, aiFillChapterDetail, buildStoryBibleBlock, aiContextBlock, parseOutlineJson, parseDetailJson, buildAIOutlineMessages,
  WRITING_DIRECTION_MAX_CHARS, normalizeWritingDirectionText, clipWritingDirectionText, buildWritingDirectionFromBlueprint, directionKeyHashOf,
  newWriteTiming,
  withThinkingHeadroom,
  verifyAIDraft,
  contentHashOf, textFingerprint, showAuditDefectDialog, startReviewQualityAudit, startRevisionQualityAudit, classifyChapterLength, writingPolicyLines, writingStageAudit,
  WRITING_POLICY_FALLBACK_RULES, WRITING_POLICY_FALLBACK_VERSION,
  pollHarnessJob, showAITaskProgress, runHarnessJob, handleAction,
  autoResumeChapterJob, resumeHarnessJob,
  ATTRIBUTIONS, renderThanks, AI_TABS,
  openBatchDeleteChaptersModal, batchDeleteSelectedChapters, batchDeleteCheckedIds, updateBatchDeleteCount,
  loadEditRules, renderEditRulesCard, collectEditSelection, saveEditRules, scanEditRules, renderEditScanHtml,
  loadAuthorStyle, renderAuthorStyleCard, authorIntentRow, openAuthorSampleModal, saveAuthorSample, toggleAuthorSample, deleteAuthorSample, analyzeAuthorProfile, saveAuthorIntents,
  configRow, applyStoryStateFilter, loadStoryState, renderStoryStateCard, toggleStoryState, refreshDisclosure, disclosureListHtml,
  loadBranch, renderBranchCard, branchCandidateHtml, branchPromptText, branchTemplate, openBranchSandboxModal, branchCreateSandbox, openBranchSubmitModal, branchSubmitCandidates, branchView, branchCompareAll, branchAdopt, branchDiscard, branchCancel, branchReopen, openBranchConfirm,
  loadRebuild, renderRebuildCard, rebuildBatchById, rebuildPromptForBatch, rebuildPlan, rebuildExtractBatch, rebuildConfirm, rebuildCancel,
  chapterTitleOfId, refreshChapterStatePanel, setChapterPanelView, chapterPanelHtml, chapterStateListHtml, confirmChapterProposals, jumpToEvidence,
  impactSectionHtml, impactAnalyze, loadImpactRuns, loadImpactRun, repairSectionHtml, repairStart, repairAction, repairPreview, loadRepairRuns, loadRepairRun, stopRepairPoll, AI_BOARD_TABS,
  renderStoryStatePage, loadTemporalEngine, loadBackfill, renderTemporalEngineCard, renderBackfillCard, temporalToggle, backfillStepRun, backfillConfirmRun, backfillBootstrapPlan, backfillBootstrapDecide, backfillPromptText, BACKFILL_STATE_LABEL,
  // v1.2.4：时态引擎设置独立视图 + 审稿工作区 + 统一终验出口
  renderTemporalSettingsPage, revisionFinalizeFor, revisionFeatureEnabled, setRevisionFeature, reviewWorkspaceEnabled, temporalSettingsViewEnabled,
  presentRevisionResult, openReviewWorkspace, renderReviewWorkspace, reviewWorkspaceBack, reviewWorkspaceSelect, reviewWorkspaceMove,
  reviewWorkspaceSetFilter, reviewWorkspaceSetMode, reviewWorkspaceToggleDrawer, reviewWorkspaceExportPending, reviewWorkspaceContext, reviewWorkspaceModule,
  revisionClosureStripHtml, primePendingReviewDiff, runRevisionSemanticVerify, canonConflictIdsFrom, downloadTextFile, revisionReceiptPayload, revisionResultToast,
  revisionFinalizeFor, qualityProfileFor, setQualityProfile, qualityHistoryLoad, qualityHistoryAppend,
  revisionRunStoreSave, revisionRunStoreLoad, revisionRunStoreClear, reviewWorkspaceRestoreRun, persistRevisionRun,
  archiveReviewVersions, revisionArchiveModule, revisionArchiveStripItems,
  openQualityProfileModal, applyQualityProfileFromModal, exportQualityProfileTemplate, revisionRunStoreModule, qualityProfileModule,
  loadLibrary, renderLibrary, renderLibraryDocCard, libraryDocRow, libraryHitRow, libraryPlanHtml, libraryImportResultHtml, libraryStatusChip, librarySkipLabel, LIBRARY_SKIP_LABEL,
  libraryRefresh, librarySearchRun, librarySetCategory, libraryViewDoc, libraryToggleEnabled, libraryPreviewImport, libraryConfirmImport, libraryMarkMissing, libraryDeleteDoc, libraryRenderSafely, handleAction,
  longTextEngine, longTextLimits, longTextPlanFor, longTextRunTask, longTextStatusHtml, longTextContextBlock,
  longTextKindMeta, longTextCancelRun, buildAIPolishMessages, buildAIExpandMessages, buildAIPersonalityMessages
};
`;
const ctx = vm.createContext(sandbox);
let runtimeError = null;
try {
  // R08：index.html 里 /long-text.js 先于 /app.js 加载；桩环境必须同序，
  // 否则 app.js 里的分段模块会缺失（而这个缺失本身是**故意**的硬失败，不是静默降级）。
  // 第三批同理：/patch-safety.js 也先于 /app.js（修稿安全门禁；缺了它 app.js 会**放行**但在预览里明示）。
  const patchSafetySrc = fs.readFileSync(path.join(repoRoot, 'public', 'patch-safety.js'), 'utf8');
  new vm.Script(patchSafetySrc, { filename: 'patch-safety.js' }).runInContext(ctx, { timeout: 10000 });
  // E01：补丁协议 v2 也必须先于 app.js（index.html 里同序）。缺了它 app.js 会退回旧格式路径，
  // 所以这条加载与下面 "1c" 断言一起，负责把"少一个 script 标签导致新协议整体失效"钉住。
  const revisionPatchSrc = fs.readFileSync(path.join(repoRoot, 'public', 'revision-patch.js'), 'utf8');
  new vm.Script(revisionPatchSrc, { filename: 'revision-patch.js' }).runInContext(ctx, { timeout: 10000 });
  // E05：编辑计划模块必须在 revision-patch.js 之后（它复用那边的 buildSpans 口径）。
  const revisionPlanSrc = fs.readFileSync(path.join(repoRoot, 'public', 'revision-plan.js'), 'utf8');
  new vm.Script(revisionPlanSrc, { filename: 'revision-plan.js' }).runInContext(ctx, { timeout: 10000 });
  // v1.2.1 质量闭环：与 index.html 同序（findings → 语义验收 → 闭环状态），先于 app.js。
  for (const name of ['revision-findings.js', 'revision-semantic-verifier.js', 'revision-closure.js']) {
    const code = fs.readFileSync(path.join(repoRoot, 'public', name), 'utf8');
    new vm.Script(code, { filename: name }).runInContext(ctx, { timeout: 10000 });
  }
  // v1.2.4：统一终验出口 + 审稿工作区 + 时态设置页（与 index.html 同序，仍先于 app.js）。
  for (const name of ['revision-timeline.js', 'revision-canon-strength.js', 'revision-finalize.js', 'revision-run-store.js', 'revision-archive.js', 'review-workspace.js', 'temporal-settings.js', 'quality-trend.js', 'quality-profile.js', 'quality-insights.js', 'quality-audit-panel.js', 'review-contract.js']) {
    const code = fs.readFileSync(path.join(repoRoot, 'public', name), 'utf8');
    new vm.Script(code, { filename: name }).runInContext(ctx, { timeout: 10000 });
  }
  const longTextSrc = fs.readFileSync(path.join(repoRoot, 'public', 'long-text.js'), 'utf8');
  new vm.Script(longTextSrc, { filename: 'long-text.js' }).runInContext(ctx, { timeout: 10000 });
  // anti-drift P0-4：严格质检判据（与 index.html 同序，先于 app.js —— 缺了它 judge 会显式 unknown，
  // 而不是退回旧的"pass 就放行"内联判据）。
  {
    const strictSrc = fs.readFileSync(path.join(repoRoot, 'public', 'quality-strict.js'), 'utf8');
    new vm.Script(strictSrc, { filename: 'quality-strict.js' }).runInContext(ctx, { timeout: 10000 });
  }
  // 审稿契约 v3（review.v3）：与 index.html 同序，先于 app.js。
  // 缺了它 app.js 会返回 REVIEW_CONTRACT_UNAVAILABLE 并禁用修稿（fail-closed，不是静默降级），
  // 所以这里必须真的加载它 —— 否则下面所有"勾选→修稿计划"的断言都在测一条不可达路径。
  {
    const contractSrc = fs.readFileSync(path.join(repoRoot, 'public', 'review-contract.js'), 'utf8');
    new vm.Script(contractSrc, { filename: 'review-contract.js' }).runInContext(ctx, { timeout: 10000 });
  }
  new vm.Script(src + probeSrc, { filename: 'app.js' }).runInContext(ctx, { timeout: 20000 });
} catch (e) {
  runtimeError = e;
}
// ---- 严格质检判据（anti-drift P0-4）：页面加载顺序 + 判据行为 + app.js 确实接线 ----
{
  const QS = sandbox.NovelQualityStrict;
  check('AD-P1 严格质检模块随页面加载（先于 app.js）',
    !!QS && typeof QS.judgeLegacyQualityReport === 'function' && typeof QS.gatePresentation === 'function');
  const required = ['story_state', 'space', 'timeline', 'world_rules', 'chapter_boundary', 'style_structure'];
  const cov = Object.fromEntries(required.map((k) => [k, true]));
  const judge = (report) => (QS ? QS.judgeLegacyQualityReport(report, { requiredChecks: required, text: '正文' }) : null);
  check('AD-P2 pass 与非空 issues 同时出现 → unknown（不再放行）',
    judge({ verdict: 'pass', issues: ['角色状态矛盾'], coverage: cov })?.status === 'unknown');
  check('AD-P3 coverage 缺项/为 false → unknown',
    judge({ verdict: 'pass', issues: [] })?.status === 'unknown'
    && judge({ verdict: 'pass', issues: [], coverage: { ...cov, space: false } })?.status === 'unknown');
  check('AD-P4 issues 结论但 issues 为空 → unknown；正常 pass 仍为 pass',
    judge({ verdict: 'issues', issues: [], coverage: cov })?.status === 'unknown'
    && judge({ verdict: 'pass', issues: [], coverage: cov })?.status === 'pass');
  check('AD-P5 引文不在正文里 → unknown；界面只为 pass 开放自动提交',
    judge({ verdict: 'pass', issues: [], coverage: cov, beats: [{ id: 'B01', status: 'met', evidence: '不存在的句子' }] })?.reason === 'QUOTE_NOT_FOUND'
    && QS && QS.gatePresentation('pass').canAutoCommit === true
    && QS.gatePresentation('unknown').canAutoCommit === false
    && QS.gatePresentation('stale').canAutoCommit === false);
  // 接线证明：app.js 的 judge 必须委托给公共件（不能又长出第二份内联判据）。
  const appSrc = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
  check('AD-P6 app.js 的质检判定委托给 NovelQualityStrict（判据只有一份）',
    /QS\.judgeLegacyQualityReport\s*\(/.test(appSrc)
    && /typeof NovelQualityStrict/.test(appSrc)
    && /STRICT_JUDGE_MODULE_MISSING/.test(appSrc));
  const htmlSrc = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
  const strictAt = htmlSrc.indexOf('/quality-strict.js');
  const appAt = htmlSrc.indexOf('"/app.js"');
  check('AD-P7 index.html 里 quality-strict.js 位于 app.js 之前', strictAt > 0 && appAt > strictAt);
  // 一键成书视图的冒烟：在最小桩里加载，证明没有顶层运行时错误，且"门禁与提交证据"确实接上
  // （纯函数 gateRowsOf 在闭包里，DOM 级断言成本过高；这里钉住"能加载 + 有入口 + 状态映射存在"）。
  {
    const viewCtx = vm.createContext({
      window: null, document: {
        querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      AbortSignal: { timeout: () => undefined },
      console, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    viewCtx.window = viewCtx;
    const viewSrc = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
    let viewErr = null;
    try {
      new vm.Script(viewSrc, { filename: 'one-click-book-view.js' }).runInContext(viewCtx, { timeout: 10000 });
    } catch (e) { viewErr = e; }
    check('AD-P8 一键成书视图可加载且暴露入口（无顶层运行时错误）',
      !viewErr && viewCtx.OneClickBookView && typeof viewCtx.OneClickBookView.render === 'function',
      viewErr ? String(viewErr.message) : '');
    check('AD-P9 视图里有「门禁与提交证据」并区分 UNKNOWN/失败/待确认（不把未知显示成通过）',
      /门禁与提交证据/.test(viewSrc)
      && /UNKNOWN: 'unknown'/.test(viewSrc)
      && /尚未完成核验/.test(viewSrc)
      && /renderGateSummary\(d0\)/.test(viewSrc));
    // 旧记录必须显式降级，不能因为步骤是 DONE 就显示"已核验/已入账"：
    // 三态改造之前的 CONTINUITY/REDLINE 步骤没有 detail.status；回执改造之前的 COMMIT 没有 receipt_key。
    check('AD-P10 旧记录与旧提交显式降级（DONE 不足以证明核验/回执）',
      /旧记录（未带三态，不算通过）/.test(viewSrc)
      && /旧提交（无回执）/.test(viewSrc)
      && /receipt_key/.test(viewSrc));
    // 真实调用视图事件：嵌入窄面板里 basis 底部操作区可被裁掉，顶部入口必须能把粘贴的值保存。
    // 同一容器反复 render/destroy 不能积累 click 监听，否则单击会并发提交多次。
    const fieldValues = { 'ocbv-basis-era': '近未来', 'ocbv-basis-total': '1', 'ocbv-basis-volumes': '1', 'ocbv-basis-wmin': '900', 'ocbv-basis-wmax': '1200' };
    const requests = [];
    const listeners = new Set();
    const wizard = { wizard_id: 'wiz-ui-test', mode: 'new', current_step: 'basis', data: {} };
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn); },
      removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn); },
      querySelector: (sel) => {
        const id = sel.startsWith('#') ? sel.slice(1) : '';
        return id in fieldValues ? { value: fieldValues[id], checked: false } : null;
      },
      querySelectorAll: () => [],
    };
    viewCtx.fetch = async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url, body });
      if (url.endsWith('/work-options')) return { ok: true, status: 200, text: async () => JSON.stringify({ works: [], configs: [] }) };
      if (url.endsWith('/step')) {
        wizard.data[body.step] = body.data;
        wizard.current_step = 'world';
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ wizard }) };
    };
    viewCtx.localStorage.getItem = (key) => key === 'ns_ocb_wizard_id' ? wizard.wizard_id : null;
    const view = viewCtx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    check('AD-P11 基础设定顶部有可见保存入口', /ocbv-actions-top[\s\S]*保存基础设定并进入下一步/.test(root.innerHTML));
    view.destroy();
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const click = { target: { closest: () => ({ getAttribute: () => 'next-step' }) } };
    await Promise.all([...listeners].map((fn) => fn(click)));
    check('AD-P12 纯粘贴输入单击下一步只提交一次且 basis 落库后进入 world',
      requests.filter((r) => r.url.endsWith('/step')).length === 1
      && wizard.data.basis?.era === '近未来' && view._state.stepIndex === 2);
    view.destroy();
    check('AD-P13 离开视图移除事件监听', listeners.size === 0);
    // 完成页此前只给计数（"2 章有残留问题 / 4 条"），作者点不到是哪两章、改什么——2026-12-13 实测截图里
    // 结论卡有数字、预览列表只有章节标题。这里钉住章节级明细与判据原文真的进 DOM，
    // 且 major 不会和 minor 混成同一档"不影响交付"。
    const previewFixture = {
      ok: true, run_id: 'run-ui-issues', work_id: 1, title: '测试作品',
      chapters: [
        { chapter_id: 1, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 3047, content: '正文',
          issues: [
            { code: 'TIC_OVERUSE', severity: 'minor', message: '惯性词「看了一眼」本章 4 次（上限建议 1 次）' },
            { code: 'REDLINE_HITS', severity: 'minor', message: '红线命中 1 处：嘴角' },
          ] },
        { chapter_id: 2, index: 2, title: '第 2 章', status: 'COMMITTED', is_formal: true, chars: 2020, content: '正文', issues: [] },
        { chapter_id: 3, index: 3, title: '第 3 章', status: 'COMMITTED', is_formal: true, chars: 2773, content: '正文',
          issues: [{ code: 'DIALOGUE_OVERLOAD', severity: 'major', message: '对话段落占比 80%（上限 72%）：需要补动作结果/环境变化' }] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [1, 2, 3] }],
      summary: { chapters_total: 3, committed: 3, draft_only: 0, skipped: 0, pending: 0, chars: 7840 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容；DRAFT_ONLY 只是候选草稿。',
    };
    viewCtx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? 'run-ui-issues' : null);
    viewCtx.fetch = async (url) => {
      const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url.endsWith('/work-options')) return json({ works: [], configs: [] });
      if (url.endsWith('/preview')) return json(previewFixture);
      if (/\/runs\/[^/]+$/.test(url)) return json({ ok: true, run: { run_id: 'run-ui-issues', status: 'COMPLETED' }, events: [] });
      return json({});
    };
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const doneHtml = root.innerHTML;
    check('AD-P14 完成页列出残留问题所在章节与判据原文（作者看得到改哪章、改什么）',
      /残留问题与修改建议/.test(doneHtml)
      && /2 章有残留问题/.test(doneHtml)
      && /第 1 章、第 3 章/.test(doneHtml)
      && /惯性词「看了一眼」本章 4 次（上限建议 1 次）/.test(doneHtml)
      && /红线命中 1 处：嘴角/.test(doneHtml)
      && /DIALOGUE_OVERLOAD/.test(doneHtml)
      && /2 章共 3 条/.test(doneHtml));
    check('AD-P15 major 级残留单独提示，不被当成"不影响交付的 minor"',
      /该章按门禁本不该提交/.test(doneHtml)
      && !/以上都是 minor 级残留/.test(doneHtml)
      && /ocbv-status bad">major/.test(doneHtml));
    view.destroy();
  }
}
// ---- 质量审计面板（dsh-novel-quality-auditor 阶段 5/6）：纯函数级断言 ----
{
  const QP = sandbox.NovelQualityAuditPanel;
  check('QA-P1 审计面板模块随页面加载（先于 app.js）', !!QP && typeof QP.summaryLine === 'function' && typeof QP.revisionTableHtml === 'function');
  const line = QP ? QP.summaryLine({ kind: 'revision', status: 'RUNNING', counts: { selected: 6, pass: 4 } }) : '';
  check('QA-P2 写作台只显示一行状态（含 4/6 与未通过数）',
    /修稿验收 · 4\/6 已通过/.test(line) && /2 项未通过/.test(line));
  check('QA-P3 无审计运行时不占位', QP && QP.summaryLine(null) === '');
  const blocked = { status: 'COMPLETED', issues: [{ final: 'PASS' }, { final: 'BLOCKED_SCOPE' }] };
  const partial = { status: 'COMPLETED', issues: [{ final: 'PASS' }, { final: 'PARTIAL' }] };
  check('QA-P4 任一非 PASS（含越权/部分修复）都不得显示"全部完成"',
    QP && QP.allDone(blocked, blocked.issues) === false && QP.allDone(partial, partial.issues) === false
    && QP.allDone({ status: 'COMPLETED' }, [{ final: 'PASS' }]) === true);
  const table = QP ? QP.revisionTableHtml({ issues: [{ issue_id: 'Q01', final: 'FAIL', final_reason: '锚点未动' }], counts: { selected: 1, fail: 1 }, repair_targets: ['Q01'] }) : '';
  check('QA-P5 终验表逐条显示终态/原因/可复修目标，并写明"补丁已应用 ≠ 验收通过"',
    /Q01/.test(table) && /复验失败/.test(table) && /锚点未动/.test(table) && /可定向复修：Q01/.test(table) && /不等于/.test(table));
  check('QA-P6 BLOCKED_SCOPE / STALE 禁止合并；PARTIAL 允许带标签合并',
    QP && QP.mergeAllowed(blocked) === false && QP.mergeAllowed({ issues: [{ final: 'STALE' }] }) === false
    && QP.mergeAllowed(partial) === true);
  check('QA-P8 独立复核入口三态可见（未做/进行中/已复核），并写明"会消耗额度"',
  (() => {
    const idle = QP.auditEntryHtml({ run: null, pluginReady: true, hasStructuredReview: true });
    const busy = QP.auditEntryHtml({ run: { status: 'COMPARE_RUNNING' }, pluginReady: true, hasStructuredReview: true });
    const done = QP.auditEntryHtml({ run: { status: 'COMPLETED' }, pluginReady: true, hasStructuredReview: false });
    // 2026-10-22（草稿链实测）：库内正文为空时不能再给"点了才失败"的按钮，
    // 入口必须当场说明"独立复核只读已保存的正文"并给出路。
    const empty = QP.auditEntryHtml({ run: null, pluginReady: true, hasStructuredReview: true, articleEmpty: true });
    const emptyDone = QP.auditEntryHtml({ run: { status: 'COMPLETED' }, pluginReady: true, hasStructuredReview: true, articleEmpty: true });
    return /未做独立复核/.test(idle) && /消耗模型额度/.test(idle)
      && /进行中/.test(busy) && /disabled/.test(busy)
      && /上次独立复核/.test(done) && /待核验/.test(done)
      && /正文为空/.test(empty) && /disabled/.test(empty) && /先保存本章/.test(empty)
      && /只读已保存的正文/.test(empty) && /正文为空/.test(emptyDone);
  })());
check('QA-P9 缺依赖弹窗内容含名称/原因/可复制命令/一键安装',
  (() => {
    const html = QP.missingDepsHtml([{ code: 'AUDIT_PLUGIN_NOT_INSTALLED', name: '审计插件', why: '还没装进 profile', cmd: 'node harness-plugins/dsh-novel-quality-auditor/scripts/install.mjs', action: 'install_audit_plugin' }]);
    return /审计插件/.test(html) && /还没装进 profile/.test(html)
      && /scripts\/install\.mjs/.test(html) && /一键安装插件/.test(html) && /data-action="copy-text"/.test(html);
  })());
check('QA-P10 依赖清单新增审计插件行；dsh 状态文案带版本与启动方式',
  (() => {
    // 这段在 const P = sandbox.__probe 之前执行：直接读 sandbox，避免 TDZ。
    const probe = sandbox.__probe || {};
    const specs = Array.isArray(probe.TOOL_SPECS) ? probe.TOOL_SPECS : [];
    const audit = specs.find((t) => t.key === 'quality_auditor');
    const dsh = specs.find((t) => t.key === 'dsh');
    if (!audit || !dsh) return false;
    const auditSt = audit.status({ dsh: { plugins: { qualityAuditor: { source_exists: true, ready: true, profile: 'novel', installs: [{ home: '~/.dsh-novel', ready: true }] } } } });
    const dshSt = dsh.status({ dsh: { found: true, built: true, dir: 'X', version: '0.2.0-rc.2', launcher: { kind: 'bin' } } });
    return auditSt.ok === true && /已装到/.test(auditSt.text)
      && dshSt.ok === true && /0\.2\.0-rc\.2/.test(dshSt.text) && /npm 安装的 bin/.test(dshSt.text);
  })());
check('QA-P11 页面样式包含入口条与缺依赖横幅（不是无声无色的裸文本）',
  fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8').includes('.qa-entry')
  && fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8').includes('.env-missing-banner'));
check('QA-P7 审稿报告与差异预览都接入了独立审计入口（动作名真实存在于 app.js）',
    /data-action="quality-audit-review"/.test(src) && /data-action="quality-audit-revision"/.test(src)
    && /startReviewQualityAudit\(/.test(src) && /startRevisionQualityAudit\(/.test(src));
}

check('1 app.js 在最小 DOM 环境下无顶层运行时错误', !runtimeError, runtimeError ? runtimeError.message : '');
if (runtimeError) {
  console.log('\n--- 栈 ---');
  console.log(runtimeError.stack);
  process.exit(1);
}
const P = sandbox.__probe;
check('1b 探针成功取出追踪模块引用', !!P && !!P.trace && typeof P.traceToggle === 'function');
check('1c 补丁协议 v2 模块随页面加载（UMD，先于 app.js）',
  !!sandbox.NovelRevisionPatch
  && typeof sandbox.NovelRevisionPatch.VERSION === 'string'
  && sandbox.NovelRevisionPatch.VERSION.startsWith('2.')
  && typeof sandbox.NovelRevisionPatch.runRevisionPipeline === 'function',
  sandbox.NovelRevisionPatch ? sandbox.NovelRevisionPatch.VERSION : 'missing');
if (!P) process.exit(1);

// --- 2026-10-22：库内正文为空时的口径（独立复核只读已保存的正文） ---
// --- 2026-10-22：审计结果的「缺字段台账 / 子条件 / 反例相关性」三件事必须能在界面上说清 ---
{
  const QP = sandbox.NovelQualityAuditPanel;
  check('QA-P14 单条终验显示子条件进度与"模型原判被降级"（不让 PARTIAL 看起来像随便判的）', (() => {
    const html = QP.acceptanceLine({
      issue_id: 'R-0004', final: 'PARTIAL', verdict_declared: 'PASS', verdict_derived: true,
      acceptance_checks: [
        { key: 'duplicate_crowd_sigh_reduced', kind: 'soft', status: 'PASS' },
        { key: 'hero_relief_visible', kind: 'soft', status: 'FAIL', evidence: '候选里没有可见的放松反应' },
      ],
    });
    return /子条件 1\/2 通过/.test(html) && /未达成：hero_relief_visible/.test(html)
      && /模型原判 验收通过/.test(html) && /降为 部分修复/.test(html)
      && /候选里没有可见的放松反应/.test(html);
  })());
  check('QA-P15 缺字段台账逐行给出 问题/字段/期望/实际/怎么修，并写明"不进逐项验收"', (() => {
    const html = QP.defectTableHtml([
      { finding_id: 'R-0002', field_path: 'initial_findings[R-0002].counter_evidence', expected_type: 'array[1..]', actual_type: 'undefined', resolution_path: 'PAID_REGENERATE', severity: 'blocker' },
      { finding_id: '', field_path: 'schema_version', expected_type: 'review-audit.v1', actual_type: 'string', resolution_path: 'FREE_REPARSE', severity: 'blocker' },
    ], { total: 2, blockers: 2, by_resolution: { PAID_REGENERATE: 1, FREE_REPARSE: 1 } });
    return /共 2 处（阻断 2）/.test(html) && /R-0002/.test(html) && /counter_evidence/.test(html)
      && /需模型重新生成/.test(html) && /可免费补齐/.test(html)
      && /不会变成正式修稿问题/.test(html) && /不进逐项验收/.test(html);
  })());
  check('QA-P16 反例相关性降级写成"不改判为作者判错"，并给出共享词证据', (() => {
    const html = QP.relevanceTableHtml([
      { issue_id: 'R-0001', verdict: 'INVALID_RELEVANCE', overlap: [], reasons: ['主张与反例没有任何共享词'] },
      { issue_id: 'R-0003', verdict: 'ADVISORY_NEEDS_REVIEW', overlap: ['主角'], reasons: ['只共享 1 个词'] },
    ]);
    return /这 2 条不改判为"作者判错"/.test(html) && /R-0001/.test(html) && /反例与主张不相干/.test(html)
      && /R-0003/.test(html) && /关联太弱/.test(html) && /共享词：主角/.test(html);
  })());
  check('QA-P17 ADVISORY_NEEDS_REVIEW 有中文标签（不会以英文码出现在界面）',
    QP.issueLabel('ADVISORY_NEEDS_REVIEW') === '反例待人工判断');
  check('QA-P19 费用未知时不打印"实际 ¥0.00"（真实跑完的审计不能显示成免费）', (() => {
    const unknown = QP.chargeText({ charged_microunits: null, charge_known: false });
    const notYet = QP.chargeText({ charged_microunits: 0, charge_known: true, charge_source: 'not_billed_yet' });
    const settled = QP.chargeText({ charged_microunits: 120000, charge_known: true, charge_source: 'settled' });
    const drawer = QP.drawerHtml({ status: 'RESULT_RECEIVED', kind: 'review', base_hash: 'x', budget: { authorized_microunits: 2000000, estimated_microunits: 1200000, charged_microunits: null, charge_known: false } }, []);
    return /未知/.test(unknown) && !/0\.00/.test(unknown)
      && /尚未走到付费阶段/.test(notYet)
      && /¥0\.12/.test(settled)
      && /实际费用未知/.test(drawer) && !/实际 ¥0\.00/.test(drawer);
  })());
  // 接线：契约被拒时真的会把台账弹出来（跑真实函数，而不是 grep 代码）
  check('QA-P18 审计被契约拒绝时弹出缺字段台账（跑真实函数，断言弹窗内容）', (() => {
    containers['#modal-root'].innerHTML = '';
    const shown = P.showAuditDefectDialog({
      status: 422, code: 'AUDIT_CONTRACT_INVALID',
      defects: [{ finding_id: 'R-0002', field_path: 'initial_findings[R-0002].counter_evidence', expected_type: 'array[1..]', actual_type: 'undefined', resolution_path: 'PAID_REGENERATE', severity: 'blocker' }],
      defect_summary: { total: 1, blockers: 1, by_resolution: { PAID_REGENERATE: 1 } },
    }, '独立复核被拒');
    const html = String(containers['#modal-root'].innerHTML);
    const empty = P.showAuditDefectDialog({ code: 'AUDIT_CONTRACT_INVALID' }, 'x');
    return shown === true && /独立复核被拒/.test(html) && /counter_evidence/.test(html)
      && empty === false;
  })());
}

check('QA-P12 回执里"库内正文为空"单独显示，不说成"与正文无差异"', (() => {
  const html = P.reviewFindingsAuditHtml({ total: 2, accepted: 2, rejected: 0, shape_defects: 0, quote_base: { source: 'reviewed', differs_from_chapter: false, chapter_empty: true } });
  const legacy = P.reviewFindingsAuditHtml({ total: 2, accepted: 2, rejected: 0, shape_defects: 0, quote_base: { source: 'reviewed', differs_from_chapter: false } });
  return /库内本章正文为空/.test(html) && /不是同一份/.test(html) === false
    && !/库内本章正文为空/.test(legacy);
})());
check('QA-P13 库内正文判空与服务端同口径（<br>/只有标点算空；有汉字不算；未知章节不误伤）', (() => {
  const prev = P.state.chapters;
  P.state.chapters = [
    { id: 991, content: '<br>' },
    { id: 992, content: '<p>，。</p>' },
    { id: 993, content: '<p>清晨五点四十。</p>' },
  ];
  const ok = P.chapterBodyEmptyInDb(991) === true && P.chapterBodyEmptyInDb(992) === true
    && P.chapterBodyEmptyInDb(993) === false && P.chapterBodyEmptyInDb(999) === false;
  P.state.chapters = prev;
  return ok;
})());
// --- P0-01：409 保存冲突必须可恢复（本地优先 / 服务端优先） ---
{
  const savedChapters = P.state.chapters, savedWorkId = P.state.workId;
  const savedConflict = P.state.editorConflictSnapshot, savedFailed = P.state.editorSaveFailedSnapshot;
  const savedNodes = { editor: containers['#editor-content'], title: containers['#editor-title'], status: containers['#editor-status'] };
  const editor = mkEl('editor-content', 'div'); editor.dataset.chapterId = '107'; editor.innerHTML = '<p>本地冲突稿</p>';
  const title = mkEl('editor-title', 'input'); title.value = '本地标题';
  const status = mkEl('editor-status', 'div');
  containers['#editor-content'] = editor; containers['#editor-title'] = title; containers['#editor-status'] = status;
  P.state.workId = 1; P.state.chapters = [{ id: 107, title: '旧标题', content: '<p>旧稿</p>', summary: '', updated_at: 'client-v1' }];
  P.state.editorConflictSnapshot = null; P.state.editorSaveFailedSnapshot = null;
  stub.editorConflict = true; stub.editorPutBodies.length = 0;
  const first = await P.saveChapterSnapshot({ id: 107, content: '<p>本地冲突稿</p>', title: '本地标题' });
  check('P0-01a 409 保存失败进入可见冲突态而非静默丢稿', first === false && !!P.state.editorConflictSnapshot && P.state.editorConflictSnapshot.content.includes('本地冲突稿') && String(status.innerHTML).includes('以本地为准'));
  check('P0-01b 冲突态 flushSave 明确等待作者决策', await P.flushSave() === false);
  const localResolved = await P.resolveEditorConflict('local');
  check('P0-01c 以本地为准读取最新版本并再次 PUT，清除冲突态', localResolved === true && !P.state.editorConflictSnapshot && stub.editorPutBodies.length >= 2 && stub.editorPutBodies[1]._if_updated_at === 'server-v2');
  check('P0-01d 本地决策后自动保存闸门恢复', await P.flushSave() === true);
  P.state.editorConflictSnapshot = { id: 107, content: '<p>不要覆盖</p>', title: '本地标题' };
  const serverResolved = await P.resolveEditorConflict('server');
  check('P0-01e 以服务端为准加载正文并清除冲突态', serverResolved === true && !P.state.editorConflictSnapshot
    && P.state.chapters.find((c) => c.id === 107)?.content.includes('服务端稿') && title.value === '服务端标题');
  check('P0-01f 服务端决策后自动保存闸门恢复', await P.flushSave() === true);
  stub.editorConflict = false; P.state.chapters = savedChapters; P.state.workId = savedWorkId;
  P.state.editorConflictSnapshot = savedConflict; P.state.editorSaveFailedSnapshot = savedFailed;
  for (const [k, v] of Object.entries(savedNodes)) { if (v) containers['#' + (k === 'editor' ? 'editor-content' : k === 'title' ? 'editor-title' : 'editor-status')] = v; }
}
// 把 document 级 keydown 真的送到 app.js 的监听器（此前桩丢弃监听器 → 键盘路径不可测）
const fireDocKeydown = (event) => { for (const fn of docListeners.get('keydown') || []) fn({ preventDefault() {}, ...event }); };

// --- P-STOP：进度卡的「停止」必须对**每一条**在跑的路都有效（2026-10-02 晚，作者报"给我个停止按钮啊"）---
// 根因：按钮一直在卡里，但默认 hidden，只有调用方显式 setCancel 时才显示/可用。而审稿/修稿管线与
// 成文管线的质检阶段各自 new 了一张卡却从没注册 → 那些阶段画面在转、却没有停止按钮。
// 改成"登记制"后，判据是：**只要有一条 harness 任务在跑，点停止就必须真的发出取消请求**。
{
  const savedJob = P.state.currentJob, savedApi = sandbox.api, savedToast = sandbox.toast;
  const calls = [];
  const toasts = [];
  sandbox.toast = (m) => { toasts.push(String(m)); };
  sandbox.api = async (p, o = {}) => {
    const u = String(p);
    if (u.startsWith('/harness/job?id=')) return { id: 'job-stop-1', status: 'running', tail: '正在写…', model_slot: 'running' };
    if (u === '/harness/cancel') { calls.push(o && o.body); return { ok: true }; }
    return { ok: true };
  };
  P.state.aiTaskRunning = false;
  const card = P.showAITaskProgress('停止按钮回归');
  let done = false;
  const poll = P.pollHarnessJob('job-stop-1', card, { timeoutMs: 30000 })
    .then(() => { done = true; })
    .catch(() => { done = true; });
  await new Promise((r) => setTimeout(r, 1800));   // 让轮询真的跑起来（首轮 1.5s 退避）
  const stillRunning = !done;
  P.handleAction('ai-task-cancel');                // ← 等价于点进度卡上的「停止」
  await new Promise((r) => setTimeout(r, 200));
  check('P-STOP-1 没有显式注册取消回调的任务，点「停止」也会真的发出 /harness/cancel',
    stillRunning && calls.length === 1 && Number(calls[0].job_id) !== 0 && String(calls[0].job_id) === 'job-stop-1',
    JSON.stringify({ stillRunning, calls }));
  await poll;
  check('P-STOP-2 取消后轮询立即结束（不再继续等这条任务）', done === true, JSON.stringify({ done }));
  card.close();
  sandbox.api = savedApi; sandbox.toast = savedToast;
}
// 三道判据分别验证，缺一条这次事故就会重演：
//   ① 客户端：编辑器被清空时不发写入请求（只在编辑器/内存层拦，不依赖服务端）；
//   ② 服务端：真的发出去也要被 409 EMPTY_OVERWRITE_BLOCKED 拦下，且本地进入可见的暂停态（不是静默丢稿）；
//   ③ 唯一放行口：作者显式确认后才带上 confirm_empty 落库；
//   ④ 出路可见：恢复条同时给出「取回历史版本」「确认清空本章」两个动作；
//   ⑤ 导航不能被保存问题锁死（旧实现 flushSave 在暂停/失败态返回 false，20 多处导航全失灵）。
{
  const savedChapters = P.state.chapters, savedWorkId = P.state.workId;
  const savedConflict = P.state.editorConflictSnapshot, savedFailed = P.state.editorSaveFailedSnapshot;
  const savedEmpty = P.state.editorEmptyBlocked, savedSaveSnap = P.state.editorSaveSnapshot;
  const savedRecoveryFor = P.state.recoveryForChapter;
  const savedNodes = { editor: containers['#editor-content'], title: containers['#editor-title'], status: containers['#editor-status'] };
  const editor = mkEl('editor-content', 'div'); editor.dataset.chapterId = '121'; editor.innerHTML = '';
  const title = mkEl('editor-title', 'input'); title.value = '第三章 我的S级天赋去哪了？';
  const status = mkEl('editor-status', 'div');
  containers['#editor-content'] = editor; containers['#editor-title'] = title; containers['#editor-status'] = status;
  P.state.workId = 18;
  P.state.chapters = [{ id: 121, title: '第三章 我的S级天赋去哪了？', content: `<p>${'正文'.repeat(900)}</p>`, summary: '', updated_at: 'base-1' }];
  // 让"本页见过这一章有正文"这件事成立：真实链路里 loadWorkData 从 state.chapters 记峰值、
  // 打开章节时编辑器里就是那份正文；测试里没有走 loadWorkData，所以**编辑器先装正文、再清空**，
  // 顺序必须与真实一致（护栏判据是"编辑器空 + 本页记得它有正文"，跳过前一步就等于没测到）。
  P.state.chapterBodyPeak.delete(121);
  editor.innerHTML = `<p>${'正文'.repeat(900)}</p>`;
  P.knownChapterBodyChars(121);           // 编辑器里装着正文 → 峰值记下 1800 字
  editor.innerHTML = '';                  // 作者误触清空（这就是事故的那一步）
  const peakSeen = P.knownChapterBodyChars(121);
  P.state.editorConflictSnapshot = null; P.state.editorSaveFailedSnapshot = null;
  P.state.editorEmptyBlocked = null; P.state.editorSaveSnapshot = null;
  stub.serverBlocksEmpty = true;
  stub.editorPutBodies.length = 0;

  const blocked = await P.saveChapterSnapshot({ id: 121, content: '', title: '第三章 我的S级天赋去哪了？' });
  // 判据：客户端**不自己拍板**（它问服务端），但发现服务端也拒绝后就绝不落库，
  // 并且不会带着 confirm_empty 偷偷写进去 —— "清空"永远是作者显式选的，不是回退出来的。
  check('P-EMPTY-1 编辑器被清空时写入被拦下（正文没有被覆盖，也没有替作者确认清空）', blocked === false
    && !P.state.editorConflictSnapshot
    && !stub.editorPutBodies.some((b) => b.confirm_empty === true)
    && stub.editorPutBodies.every((b) => String(b.content || '').trim() === ''),
    `ret=${JSON.stringify(blocked)} peak=${peakSeen} puts=${JSON.stringify(stub.editorPutBodies)}`);

  const verdictEmpty = await P.writeChapterBody(121, { content: '<div><br></div>', title: '第三章 我的S级天赋去哪了？' });
  check('P-EMPTY-2 显式写入空正文时进入「已暂停」态（不是冲突、也不是静默丢稿）', verdictEmpty === 'empty'
    && !!P.state.editorEmptyBlocked && !P.state.editorConflictSnapshot
    && P.state.editorSaveFailedSnapshot?.code === 'EMPTY_OVERWRITE_BLOCKED',
    `verdict=${JSON.stringify(verdictEmpty)} blocked=${!!P.state.editorEmptyBlocked} conflict=${!!P.state.editorConflictSnapshot} code=${P.state.editorSaveFailedSnapshot?.code}`);

  check('P-EMPTY-3 判空口径=去掉标签后没有可读字符（`<div><br></div>`、纯空白都算空）',
    P.editorSnapIsBlank('<div><br></div>') && P.editorSnapIsBlank('   ') && P.editorSnapIsBlank('<p>&nbsp;</p>')
    && !P.editorSnapIsBlank('<p>醒。</p>') && P.readableCharCount('<p>醒。</p>') === 1);

  const forced = await P.writeChapterBody(121, { content: '', title: '第三章 我的S级天赋去哪了？', confirmEmpty: true });
  check('P-EMPTY-4 只有作者显式确认才带 confirm_empty 落库（这是唯一的空正文写入口）', forced === 'saved'
    && stub.editorPutBodies.length >= 1 && stub.editorPutBodies[stub.editorPutBodies.length - 1].confirm_empty === true);

  P.state.editorEmptyBlocked = { id: 121, content: '', title: '第三章 我的S级天赋去哪了？' };
  const bar = P.recoveryBarHtml(P.state.chapters.find((c) => c.id === 121));
  check('P-EMPTY-5 恢复条给出两条出路（取回历史版本 / 确认清空本章），作者不会卡在"已暂停"上',
    bar.includes('editor-empty-restore') && bar.includes('editor-empty-clear'));

  check('P-EMPTY-6 空内容暂停不再锁死导航（flushSave 放行；只有 409 真冲突才拦人）', (await P.flushSave()) === true);

  // ── P-EMPTY-7/8/9：2026-10-02 晚，作者报"修稿完成后无法直接加进正文，而是报错" ──
  // 根因：暂停态是**粘性**的（只在显式清空/采纳成功时才清），作者把正文粘回来之后它还挂着；
  // 而"合并到正文"（mergeReviewDiff→adopt）**完全不经过编辑器**，却在开头调 flushSave，
  // 于是每次合并/导航都弹一句"本章编辑器是空的，已暂停保存"，看起来像是它挡住了操作。
  const savedToast = sandbox.toast;
  const msgs = [];
  sandbox.toast = (m) => { msgs.push(String(m)); };
  // 7) 粘性暂停态：编辑器已经有正文 → 必须自动清除，且不再认为"有未保存的空白"
  editor.innerHTML = '<p>正文已经粘回来了，这一版不该再被当成空稿。</p>';
  P.state.editorEmptyBlocked = { id: 121, content: '', title: '第三章' };
  P.state.editorSaveFailedSnapshot = { id: 121, message: '旧失败态', code: 'EMPTY_OVERWRITE_BLOCKED' };
  const quietOk = await P.flushEditorSaves();
  check('P-EMPTY-7 编辑器已有正文时，粘性暂停态自动清除（不再把这一章当成空稿）',
    quietOk === true && P.state.editorEmptyBlocked === null && P.state.editorSaveFailedSnapshot === null);

  // 8) 内部等待落盘（采纳/合并走的那条）**不得产生任何提示**
  msgs.length = 0;
  await P.flushEditorSaves();
  check('P-EMPTY-8 内部等待落盘不弹任何提示（采纳/合并路径不再听到"编辑器是空的"）',
    msgs.length === 0, JSON.stringify(msgs));

  // 9) 导航闸门仍在真的暂停时提示（提示没有被误删，只是搬回了导航这一层）
  editor.innerHTML = '';
  P.state.editorEmptyBlocked = { id: 121, content: '', title: '第三章' };
  msgs.length = 0;
  const navOk = await P.flushSave();
  check('P-EMPTY-9 真的还空着时，导航仍给出那条提示并放行（提示搬到了导航层）',
    navOk === true && msgs.some((m) => m.includes('已暂停保存')), JSON.stringify(msgs));

  // 10) 作者报障的**原路径**：编辑器是空的，但要点"合并修稿到正文"。
  //     这条路的正文来自入参（调用方算好的修稿稿），与编辑器无关 —— 必须：
  //     ① 采纳请求里带的是**修订稿**（不是编辑器那份空内容）；② 全程不弹"编辑器是空的"警报。
  const savedApi10 = sandbox.api, savedFetch10 = sandbox.fetch;
  const adoptBodies = [];
  sandbox.api = async (url, opts = {}) => {
    const u = String(url);
    // 注意：这里替换的是 api() 本身（不是 fetch），所以 body 是**对象**而不是 JSON 字符串。
    if (u.includes('/novel/adopt')) { adoptBodies.push(typeof opts.body === 'string' ? JSON.parse(opts.body) : (opts.body || {})); return { ok: true, adopt: { legacy: { events: 0, memories: 0 }, chapter_updated_at: 'rev-1' } }; }
    if (u.includes('/chapters/121')) return { id: 121, title: '第三章', content: '<p>库里的旧稿</p>', summary: '', updated_at: 'rev-1', content_hash: 'hash-rev' };
    if (u.includes('/harness/recoverable')) return { jobs: [] };
    if (u.includes('/novel/draft')) return { draft: null };
    if (u.includes('/novel/review')) return { review: null };
    return { ok: true };
  };
  sandbox.fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"adopt":{"legacy":{"events":0,"memories":0},"chapter_updated_at":"rev-1"}}' });
  editor.innerHTML = '';                                  // 编辑器确实是空的
  P.state.editorEmptyBlocked = { id: 121, content: '', title: '第三章' };
  msgs.length = 0;
  let merged = false; let mergeErr = '';
  try {
    await P.adoptEditorContentImpl({ targetChapterId: 121, html: '<p>这是修稿后的正文，必须写进去。</p>', selectionIds: [], adoptKind: 'review_merge' });
    merged = true;
  } catch (e) { mergeErr = String(e && e.message); }
  check('P-EMPTY-10 编辑器为空时合并修稿：写进去的是**修订稿**，且不弹"编辑器是空的"警报',
    merged && !mergeErr && adoptBodies.length === 1
      && String(adoptBodies[0].content).includes('这是修稿后的正文')
      && !msgs.some((m) => m.includes('已暂停保存')),
    mergeErr || JSON.stringify({ bodies: adoptBodies.map((b) => String(b.content).slice(0, 30)), msgs }));
  sandbox.api = savedApi10; sandbox.fetch = savedFetch10;
  sandbox.toast = savedToast;
  P.state.editorEmptyBlocked = savedEmpty;

  P.state.chapters = savedChapters; P.state.workId = savedWorkId;
  P.state.editorConflictSnapshot = savedConflict; P.state.editorSaveFailedSnapshot = savedFailed;
  P.state.editorEmptyBlocked = savedEmpty; P.state.editorSaveSnapshot = savedSaveSnap;
  P.state.recoveryForChapter = savedRecoveryFor;
  P.state.chapterBodyPeak.delete(121); // 峰值是"本页见过"的累积量，测试用完要清掉，避免影响后续用例
  stub.serverBlocksEmpty = false;
  for (const [k, v] of Object.entries(savedNodes)) { if (v) containers['#' + (k === 'editor' ? 'editor-content' : k === 'title' ? 'editor-title' : 'editor-status')] = v; }
}

// --- P-EMPTY-11/12（2026-10-04 报障）：空稿被拦下时，恢复条必须**当场**画出那两条出路 ---
// 现场（作者原话）："编辑器当前是空的，已暂停自动保存（正文没有被覆盖）——用编辑器上方的恢复条
// 取回原稿，或明确选择清空本章，你没有按钮让我选择清空本章，一刷新又恢复了"。
// 即：那句话把他指向了一个**不存在的出口** —— 恢复条上根本没有「确认清空本章」，
// 于是他清不掉这一章，刷新后正文又回来了（护栏没让它落盘，这本身是对的）。
// 根因：那两个调用点只调 `refreshChapterRecovery`（**只取数据、不碰 DOM**），
// 而且"这一章的恢复数据已经取过"（`state.recoveryForChapter === id`，打开章节后必然如此）时，
// 连这个调用都被整个跳过 → 恢复条保持旧 HTML，按钮永远不出现。
{
  const savedChapters = P.state.chapters; const savedChapterId = P.state.currentChapterId;
  const savedDraft = P.state.chapterDraft; const savedReview = P.state.chapterReview;
  const savedJobs = P.state.chapterJobs; const savedBlocked = P.state.editorEmptyBlocked;
  const savedFailed = P.state.editorSaveFailedSnapshot; const savedSaveSnap = P.state.editorSaveSnapshot;
  const savedRecoveryFor = P.state.recoveryForChapter; const savedToast = sandbox.toast;
  const savedNodes = { editor: containers['#editor-content'], title: containers['#editor-title'] };

  const editor = mkEl('editor-content', 'div');
  editor.dataset.chapterId = '121';
  editor.innerHTML = '';                                   // 作者把正文清掉了
  const title = mkEl('editor-title', 'input');
  title.value = '第三章 我的S级天赋去哪了？';
  containers['#editor-content'] = editor; containers['#editor-title'] = title;
  const box = mkEl('chapter-recovery', 'div');              // 恢复条容器（渲染前是空的，与真实一致）
  P.state.chapters = [{ id: 121, title: '第三章 我的S级天赋去哪了？', content: `<p>${'正文'.repeat(900)}</p>`, updated_at: 'base-1' }];
  P.state.currentChapterId = 121;
  P.state.chapterDraft = null; P.state.chapterReview = null; P.state.chapterJobs = [];
  P.state.editorEmptyBlocked = null; P.state.editorSaveFailedSnapshot = null; P.state.editorSaveSnapshot = null;
  P.state.recoveryForChapter = 121;                         // ← 复现条件：这一章的恢复数据已经取过了
  P.state.chapterBodyPeak.delete(121);
  P.state.chapterBodyPeak.set(121, 3982);                   // 本页见过这一章有正文（护栏判据）
  sandbox.toast = () => {};

  // ① 自动保存那条路：空稿 → 800ms 后闸门命中
  P.scheduleSave();
  await new Promise((r) => setTimeout(r, 900));
  check('P-EMPTY-11 空稿被自动保存闸门拦下时，恢复条当场给出「取回历史版本 / 确认清空本章」',
    !!P.state.editorEmptyBlocked && String(box.innerHTML).includes('data-action="editor-empty-restore"')
      && String(box.innerHTML).includes('data-action="editor-empty-clear"'),
    JSON.stringify({ blocked: !!P.state.editorEmptyBlocked, bar: String(box.innerHTML).slice(0, 140) }));

  // ② 服务端拦下那条路（tripEmptyGuardState）同样不能只记状态、不画出路
  box.innerHTML = '';
  P.state.editorEmptyBlocked = null; P.state.editorSaveFailedSnapshot = null;
  stub.serverBlocksEmpty = true; stub.editorPutBodies.length = 0;
  await P.saveChapterSnapshot({ id: 121, content: '', title: '第三章 我的S级天赋去哪了？' });
  check('P-EMPTY-12 服务端拦下空正文后，恢复条同样当场给出两条出路（不是只在状态栏写"已暂停"）',
    String(box.innerHTML).includes('data-action="editor-empty-clear"')
      && String(box.innerHTML).includes('data-action="editor-empty-restore"'),
    String(box.innerHTML).slice(0, 160));

  stub.serverBlocksEmpty = false;
  sandbox.toast = savedToast;
  P.state.chapters = savedChapters; P.state.currentChapterId = savedChapterId;
  P.state.chapterDraft = savedDraft; P.state.chapterReview = savedReview; P.state.chapterJobs = savedJobs;
  P.state.editorEmptyBlocked = savedBlocked; P.state.editorSaveFailedSnapshot = savedFailed;
  P.state.editorSaveSnapshot = savedSaveSnap; P.state.recoveryForChapter = savedRecoveryFor;
  P.state.chapterBodyPeak.delete(121);
  if (savedNodes.editor) { containers['#editor-content'] = savedNodes.editor; registered.set('#editor-content', savedNodes.editor); }
  else registered.delete('#editor-content');
  if (savedNodes.title) { containers['#editor-title'] = savedNodes.title; registered.set('#editor-title', savedNodes.title); }
  else registered.delete('#editor-title');
}

// init() 是异步的，等它跑完
await new Promise((r) => setTimeout(r, 800));

check('2 顶栏注入了运行追踪开关按钮', String(containers['#topbar-right'].innerHTML).includes('trace-toggle'));
check('3 追踪开关按钮带录制态样式钩子', String(containers['#topbar-right'].innerHTML).includes('trace-btn'));

// 切到追踪页并渲染
try {
  P.goView('trace');
  await P.render();
} catch (e) {
  check('4 打开追踪页渲染', false, e.message);
}
const contentHtml = String(containers['#content'].innerHTML);
check('4 追踪页渲染出工具栏与列表容器', contentHtml.includes('trace-page') && contentHtml.includes('trace-list') && contentHtml.includes('trace-toolbar'));
check('5 追踪页含开始/停止录制按钮', contentHtml.includes('data-action="trace-toggle"'));
check('6 追踪页含筛选与历史录制区', contentHtml.includes('trace-only-error') && contentHtml.includes('trace-sessions-list'));
check('7 追踪页说明了「不记正文」与慢通道边界', contentHtml.includes('不记录正文') || contentHtml.includes('不记录正文内容'));

// 开关：开启录制
P.traceToggle();
await new Promise((r) => setTimeout(r, 400));
check('8 点击开关后进入录制态', P.trace.on === true);
check('9 开启时向后端发起 /api/debug/start', requests.some((r) => r.url.includes('/api/debug/start')));
check('10 按钮切换为「录制中」', String(doc.getElementById('trace-toggle').textContent).includes('录制中'));

// 模拟一次被追踪的用户操作
requests.length = 0;
try {
  await P.traceWrapHandler('save-chapter', { dataset: { action: 'save-chapter' } }, async () => {
    await P.api('/works/1');
    return { ok: true, id: 1 };
  });
} catch (e) {
  check('11 追踪包装执行处理链', false, e.message);
}
await new Promise((r) => setTimeout(r, 500)); // 等待 scheduleOpFlush 的 150ms 收尾延迟
const reportReq = requests.find((r) => r.url.includes('/api/debug/op'));
check('11 处理链执行后回传客户端节点', !!reportReq);
if (reportReq) {
  const payload = JSON.parse(reportReq.body);
  check('12 上报内容含操作标题与节点', payload.title === '保存本章' && Array.isArray(payload.nodes) && payload.nodes.length >= 2, `title=${payload.title} nodes=${payload.nodes?.length}`);
  const kinds = (payload.nodes || []).map((n) => n.kind);
  check('13 节点含前端处理链与 API 调用', kinds.includes('fn') && kinds.includes('api'), `kinds=${kinds.join(',')}`);
  const apiNode = (payload.nodes || []).find((n) => n.kind === 'api');
  check('14 API 节点带代码位置与耗时', !!apiNode && Number.isFinite(apiNode.cost_ms) && !!apiNode.file, apiNode ? `${apiNode.file}:${apiNode.line}` : '');
  check('15 上报含渲染快照与状态', !!payload.render && payload.status === 'done', JSON.stringify(payload.render));
  const resultDump = JSON.stringify((payload.nodes || []).map((n) => n.result || {}));
  check('16 上报的形状摘要不含正文原文', !/小说正文|chapter content/i.test(resultDump), resultDump.slice(0, 80));
}
check('17 被追踪的 API 请求带 X-Trace-Op 头', requests.some((r) => r.headers && r.headers['X-Trace-Op']));

// ---- 回归：真实会话里「每个会话必崩」的记录格式（app.js:1174 op.nodes.push） ----
// 后端摘要里的 nodes 是「数量」，前端操作对象里的 nodes 是「数组」。
// 旧实现直接 { ...op, ...summary }，数组被计数覆盖成 number，下一条 SSE 节点帧必崩。
if (reportReq) {
  const payload = JSON.parse(reportReq.body);
  const opId = payload.op_id;
  // 复现真实时序：节点先到 → op-end 摘要到（旧实现此处把 nodes 变 number）→ 下一条节点帧
  const sum = { opId, title: '保存本章', status: 'done', cost_ms: 12, nodes: 4, errors: 0 };
  P.traceUpsertOp(sum);
  check('22 SSE 收到 op-end 摘要后 nodes 仍为数组', (() => {
    const o = P.trace.ops.find((x) => x.opId === opId);
    return !!o && Array.isArray(o.nodes);
  })());
  let crashed = '';
  try {
    P.traceHandleStreamItem({ type: 'node', opId, node: { kind: 'fn', name: '后到的节点', cost_ms: 1, status: 'ok' } });
  } catch (e) { crashed = e.message; }
  check('23 摘要之后到来的节点帧不再崩溃', crashed === '', crashed);
  check('24 摘要里的节点计数转入 nodeCount 且与数组长度并存', (() => {
    const s = P.traceOpSummary(P.trace.ops.find((x) => x.opId === opId));
    return s.nodes >= 1 && !!s.title;
  })(), `nodes=${P.traceOpSummary(P.trace.ops.find((x) => x.opId === opId)).nodes}`);
  check('25 合并服务端摘要不会清空本地已收节点', (() => {
    const o = P.trace.ops.find((x) => x.opId === opId);
    const before = o.nodes.length;
    P.traceUpsertOp({ opId, title: '保存本章', status: 'done', cost_ms: 12, nodes: 99, errors: 0 });
    const after = P.trace.ops.find((x) => x.opId === opId);
    return Array.isArray(after.nodes) && after.nodes.length === before && after.nodeCount === 99;
  })());
}

// ---- 回归：记录里有 error 节点，但摘要 errors: 0 / status: done（真实会话 blueprint-confirm / 取消节点） ----
P.trace.ops = [{
  opId: 'probe-err-op', title: 'error 节点未被计数', nodes: [], nodeCount: 0, updatedAt: Date.now(),
  summary: { opId: 'probe-err-op', title: 'error 节点未被计数', status: 'done', cost_ms: 6, nodes: 1, errors: 0 }
}];
P.traceHandleStreamItem({
  type: 'node', opId: 'probe-err-op',
  node: { kind: 'api', name: 'PUT /novel/chapter_blueprint', cost_ms: 6, status: 'error', error: { message: '蓝图内容不能为空' } }
});
check('26 列表级 errors 计入后到的 error 节点', P.traceOpSummary(P.trace.ops[0]).errors >= 1, `errors=${P.traceOpSummary(P.trace.ops[0]).errors}`);
P.trace.filters.onlyError = true;
check('27「只看错误」筛选能捞到这条操作', P.traceFilteredOps().some((o) => o.opId === 'probe-err-op'));
P.trace.filters.onlyError = false;

// ---- 回归：审稿报告 JSON 里多一个引号，绝不能再让整份报告作废 ----
// 样本取自 2026-09-14 真实事故：模型在 issues 值末尾多吐了一个引号，
// 形成 `…挪用。","},{"text":"…`，旧实现 JSON.parse 失败 → 3.6 分钟的审稿报告被整份丢弃。
{
  const broken = '{"summary":"本章完成度较高。","issues":[{"text":"第一条问题。”均与示例一字不差。","},{"text":"第二条问题：数字打架。"}],"strengths":[{"text":"反AI腔执行到位。"}]}';
  check('28 畸形 JSON 直接解析确实失败（样本有效性）', P.extractJSONFromText(broken) === null);
  const salvaged = P.extractReviewFromText(broken);
  check('29 畸形 JSON 仍能抢救出审稿报告', !!salvaged && salvaged.issues.length === 2, salvaged ? `issues=${salvaged.issues.length}` : 'null');
  check('30 抢救出的总评完整', !!salvaged && salvaged.summary === '本章完成度较高。', salvaged ? salvaged.summary : '');
  check('31 抢救出的优点未被丢弃', !!salvaged && salvaged.strengths.length === 1, salvaged ? `strengths=${salvaged.strengths.length}` : '');
  // review.v3：issues 是**对象**（带稳定 id），文本在 `.text`。断言改为直接验证这一点，
  // 而不是用"字符串"这个已经不再成立的形态作前提（那会把契约改造本身判成失败）。
  check('32 抢救出的问题文本未被截断', !!salvaged && String(salvaged.issues[0].text || '').includes('一字不差'), salvaged ? String(salvaged.issues[0].text).slice(-12) : '');
  check('32b 畸形尾巴的多余引号不残留在正文里', !!salvaged && !/["']$/.test(String(salvaged.issues[0].text || '')), salvaged ? JSON.stringify(String(salvaged.issues[0].text).slice(-6)) : '');
  // 合法 JSON 必须走严格解析、结果完全一致（不能被抢救逻辑改坏）
  const good = '{"summary":"总评","issues":[{"text":"A"}],"strengths":[{"text":"B"}]}';
  const strict = P.extractReviewFromText(good);
  check('33 合法 JSON 仍走严格解析且结果一致', !!strict && strict.summary === '总评' && strict.issues[0].text === 'A' && strict.strengths[0] === 'B');
  check('34 完全不可解析时返回 null（交由上层存原文）', P.extractReviewFromText('这不是 JSON') === null);
  // 2026-10-13（《0731 增补方案》§2 P0-A）：结构化 findings 不得在浏览器侧的解析里被丢掉。
  // 旧实现只留下 summary/issues/strengths/deferred —— 每个问题的**逐字引用/反证/verdict** 全没了，
  // 于是下游只能拿到一句自然语言，修后无法核验"这条问题的证据是否还在正文里"（§4 issue_coverage）。
  const structured = P.extractReviewFromText(JSON.stringify({
    summary: '总评',
    issues: ['把「他站着没动。」改掉'],
    findings: [{ id: '2', verdict: 'confirmed', counterevidence: '也可能是有意留白', evidence: [{ span_id: 'p1s1', quote: '他站着没动。' }] }],
  }));
  check('34b 结构化 findings 被保留（id / verdict / 反证 / 逐字引用），供下游核验使用',
    !!structured && Array.isArray(structured.findings) && structured.findings.length === 1
    && structured.findings[0].id === '2' && structured.findings[0].verdict === 'confirmed'
    && structured.findings[0].evidence[0].quote === '他站着没动。'
    && structured.findings[0].counterevidence === '也可能是有意留白',
    JSON.stringify(structured && structured.findings));
  const legacy = P.extractReviewFromText('{"summary":"总评","issues":["A"]}');
  check('34c 老报告（无 findings）如实留空数组 —— 不伪造逐字引用（伪造会让修后核验得出错误结论）',
    !!legacy && Array.isArray(legacy.findings) && legacy.findings.length === 0,
    JSON.stringify(legacy && legacy.findings));
  const evObj = P.extractReviewFromText(JSON.stringify({
    summary: '总评', issues: ['A'],
    findings: [{ id: 1, evidence: { quote: '单条证据写成对象而非数组' } }],
  }));
  check('34d evidence 写成单个对象（不是数组）时同样归一，不静默丢掉引用',
    !!evObj && evObj.findings[0].evidence.length === 1
    && evObj.findings[0].evidence[0].quote === '单条证据写成对象而非数组',
    JSON.stringify(evObj && evObj.findings));

  // ---- P0 身份链的**展示层**（方案 ID-08 / ID-09 / ID-10 / ID-12）----------------
  // 契约层断言在 scripts/quality-auditor/verify-id-chain.mjs；这里钉的是"界面真的用它"。
  // 只测契约不测 DOM 的话，把 showReviewReport 改回按下标生成复选框，契约测试依然全绿。
  {
    const ordered = P.extractReviewFromText(JSON.stringify({
      summary: '总评',
      issues: [{ id: 'R-0002', text: '第二条问题' }, { id: 'R-0001', text: '第一条问题' }],
      findings: [
        { id: 'R-0001', title: '第一条问题', evidence: [{ quote: 'q1' }] },
        { id: 'R-0002', title: '第二条问题', evidence: [{ quote: 'q2' }] },
      ],
    }));
    containers['#modal-root'].innerHTML = '';
    P.showReviewReport({ ...ordered, review_id: 55, chapter_id: 1 });
    const reviewHtml = String(containers['#modal-root'].innerHTML);
    check('34e ID-12 审稿弹窗显示 issue.text，不出现 [object Object]',
      reviewHtml.includes('第二条问题') && reviewHtml.includes('第一条问题') && !reviewHtml.includes('[object Object]'),
      reviewHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 80));
    check('34f ID-08/09 复选框同时带位置与稳定 id（重排不改身份）',
      reviewHtml.includes('data-review-issue="0" data-review-issue-id="R-0002"')
      && reviewHtml.includes('data-review-issue="1" data-review-issue-id="R-0001"'),
      reviewHtml.includes('data-review-issue-id="R-0002"') ? 'ok' : 'missing id attr');
    P.closeModal();
    // 结构不完整（抢救后 findings 丢失）→ 按钮禁用 + 错误码可见；不能"看起来能修"。
    const brokenReport = P.extractReviewFromText(JSON.stringify({ summary: '总评', issues: ['问题一'] }));
    containers['#modal-root'].innerHTML = '';
    P.showReviewReport({ ...brokenReport, review_id: 56, chapter_id: 1 });
    const brokenHtml = String(containers['#modal-root'].innerHTML);
    check('34g ID-10 结构不完整时「按确认清单修稿」被禁用，并显示 REVIEW_FINDINGS_MISSING',
      /data-action="review-confirm"[^>]*disabled/.test(brokenHtml) && brokenHtml.includes('REVIEW_FINDINGS_MISSING'),
      brokenHtml.includes('REVIEW_FINDINGS_MISSING') ? 'ok' : brokenHtml.replace(/<[^>]*>/g, ' ').slice(0, 80));
    // 2026-10-23（现场 REVIEW_SELECTION_MISSING_FINDING）：结构化报告里"只有文字、没有逐字证据"的
    // 问题曾被默认勾选，于是 9 条真问题 + 9 条同义重复一起送进映射闸门 → fail-closed，整章没法修。
    // 现在这些项必须置灰（不勾选但仍在清单里），有证据的项照常默认勾选。
    const mixed = P.extractReviewFromText(JSON.stringify({
      summary: '总评',
      issues: [{ id: 'R-0001', text: '有逐字证据的第一条' }, '只有文字的第二条'],
      findings: [{ id: 'R-0001', title: '有逐字证据的第一条', evidence: [{ quote: 'q1' }] }],
    }));
    containers['#modal-root'].innerHTML = '';
    P.showReviewReport({ ...mixed, schema_version: 2, review_id: 57, chapter_id: 1 });
    const mixedHtml = String(containers['#modal-root'].innerHTML);
    const inputTagOf = (id) => (mixedHtml.match(new RegExp(`<input[^>]*data-review-issue-id="${id}"[^>]*>`)) || [''])[0];
    const linkedTag = inputTagOf('R-0001');
    const lockedTag = inputTagOf('UNLINKED-2');
    check('34h ID-13 结构化报告里无逐字证据的问题被置灰、不默认勾选（否则映射闸门整体 fail-closed）',
      !!lockedTag && lockedTag.includes('disabled') && !lockedTag.includes('checked')
      && !!linkedTag && linkedTag.includes('checked') && !linkedTag.includes('disabled')
      && mixedHtml.includes('已置灰'),
      `linked=${linkedTag.slice(0, 90)} locked=${lockedTag.slice(0, 90)}`);
    // 置灰只针对"结构化报告里的未链接项"：纯存量报告（没有 findings）仍可人工选择，
    // 结论上限由 mapping.legacy 的"待核验"口径兜住 —— 不能顺手把兼容路径也关掉。
    // 归一化器给"无 findings 报告"的行文本问题补了 legacy_index（显示 id = "1"），这里按实际身份断言。
    check('34h2 ID-13b 存量报告（无 findings）的问题仍可勾选，兼容路径不被改成"不可用"',
      /<input[^>]*data-review-issue-id="1"[^>]*checked[^>]*>/.test(brokenHtml)
      && !/<input[^>]*data-review-issue-id="1"[^>]*disabled/.test(brokenHtml),
      brokenHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 100));
    P.closeModal();
  }
}

// ==================== 新手引导：AI 设置页三张卡 + 界面内帮助 ====================
// 背景：刚下载仓库的人不知道 OpenViking / dsh 是什么、装在哪，也不知道 SillyTavern、
// 章节作者注、剧情线和大纲分别是什么关系。这一段把"界面上真的能看到""数据真的接到了
// 渲染点"钉住——只写接口不接线，测试全绿也等于没交付（2026-09-14 的教训）。

// --- 1) AI 设置页渲染出三张卡与关键控件 ---
try {
  P.goView('ai');
  await P.render();
} catch (e) {
  check('35 打开 AI 设置页', false, e.message);
}
const aiHtml = String(containers['#content'].innerHTML);
check('35 AI 设置页渲染出 OpenViking 记忆库卡', aiHtml.includes('id="ov-card"') && aiHtml.includes('id="ov-endpoint-input"') && aiHtml.includes('id="ov-key-input"'));
check('36 AI 设置页渲染出 dsh 创作内核卡', aiHtml.includes('id="dsh-card"') && aiHtml.includes('id="dsh-repo-input"'));
check('37 AI 设置页渲染出工具与环境清单卡', aiHtml.includes('id="tools-card"') && aiHtml.includes('id="tools-list"'));
check('38 卡片操作按钮齐备', ['save-ov-config', 'write-ov-global', 'clear-ov-key', 'save-dsh-repo', 'refresh-env-tools', 'open-folder', 'test-ov-connection'].every((a) => aiHtml.includes(`data-action="${a}"`)));
check('39 页面标题上真的挂了帮助标记', aiHtml.includes('class="help-dot"') && aiHtml.includes('data-help="model_policy"'));
// ⚠️ 「版本不一致横幅」此前只断言了桩元素（containers['#stale-banner']）被写入——
// 而那个元素在桩里是**预注册**的：把 app.js 里渲染它的那行删掉，63/64 依然全绿，
// 真机上横幅却永不出现（典型的"桩里有、真机没有"）。这里补上"HTML 里真的有它"。
check('39b AI 设置页真的渲染了横幅容器（不只是桩里存在）', aiHtml.includes('id="stale-banner"'));

// --- 2) 异步加载真的把状态回填到状态区（"改了要能看到"） ---
await new Promise((r) => setTimeout(r, 400));
const ovStatusHtml = String(containers['#ov-status'].innerHTML);
check('40 OpenViking 卡回填了生效地址与来源', ovStatusHtml.includes('127.0.0.1:1933') && ovStatusHtml.includes('默认值'), ovStatusHtml.slice(0, 90));
check('41 OpenViking 卡回填了连接状态', ovStatusHtml.includes('服务在线'));
check('42 Key 输入框给出「留空则沿用」的提示', String(containers['#ov-key-input'].placeholder).includes('留空'), String(containers['#ov-key-input'].placeholder).slice(0, 60));
const toolsHtml = String(containers['#tools-list'].innerHTML);
check('43 工具清单渲染出四类工具', ['Node.js', 'DeepSeek Harness', 'novel-writing', 'OpenViking'].every((n) => toolsHtml.includes(n)));
check('44 工具清单状态来自检测结果（版本号来自接口）', toolsHtml.includes('已安装 v24.19.0'), toolsHtml.slice(0, 60));
check('45 插件行报告真实安装位置', toolsHtml.includes('已装到 C:/fake/.dsh-novel'));
check('46 清单带安装地址与可复制命令', toolsHtml.includes('nodejs.org') && toolsHtml.includes('data-action="copy-text"') && toolsHtml.includes('git clone'));
const dshStatusHtml = String(containers['#dsh-status'].innerHTML);
check('47 dsh 卡回填路径来源与实际路径', dshStatusHtml.includes('工坊仓库隔壁的 deepseek-harness') && dshStatusHtml.includes('C:/fake/deepseek-harness'), dshStatusHtml.slice(0, 90));

// --- 3) 清单状态是**推导**的，不是写死的文案 ---
const envStub = (dsh) => ({ dsh: { checked: [], plugin: { exists: false, installs: [] }, ...dsh } });
check('48 dsh 未找到时清单显示「未找到」', P.renderToolRows(envStub({ found: false, built: false }), null).includes('未找到'));
check('49 找到了但不是 dsh 仓库时如实提示', P.renderToolRows(envStub({ found: true, looks_like_dsh: false, built: false }), null).includes('不像 dsh 仓库'));
const readyRows = P.renderToolRows(envStub({ found: true, looks_like_dsh: true, built: true, dir: 'X:/dsh', plugin: { exists: true, installs: [{ home: 'H', profile: 'novel', exists: true, points_here: true }] } }), { healthy: true, has_api_key: true, endpoint: 'http://x' });
check('50 全就绪时清单显示「已就绪」并报出安装位置', readyRows.includes('已就绪') && readyRows.includes('已装到 H'));
check('51 清单状态里掺入的 HTML 被转义', (() => {
  const html = P.renderToolRows(envStub({ found: true, looks_like_dsh: true, built: true, dir: '<img src=x onerror=alert(1)>' }), null);
  return !html.includes('<img') && html.includes('&lt;img');
})());

// --- 4) 帮助文案：没有死条目、没有拼错的 key ---
// 死条目判据与"导出符号 → 外部引用数"是同一条纪律：HELP_TEXT 里每个 key 都必须能在
// app.js 里找到真实调用点，否则它就是一段永远不会被任何人看到的文案。
const helpKeys = Object.keys(P.HELP_TEXT);
const usedKeys = new Set();
for (const m of src.matchAll(/helpDot\('([a-z_]+)'\)|fieldHelp\('([a-z_]+)'|helpTitle\('([a-z_]+)'\)/g)) {
  usedKeys.add(m[1] || m[2] || m[3]);
}
// 第二条通道（v1.2.4）：审稿工作区的底栏按钮把 help key 写在动作对象里（`help: 'xxx'`），
// 由 actionBtn 转成 `data-help="xxx"` 才真正挂到界面上。这里把那条通道也纳入"有人真的用它"，
// 否则合法用法会被当成死条目；反过来，任何 HELP_TEXT key 在两处都找不到调用点，仍然判红。
{
  const wsSrc = fs.readFileSync(path.join(repoRoot, 'public', 'review-workspace.js'), 'utf8');
  for (const m of wsSrc.matchAll(/help:\s*'([a-z_]+)'/g)) usedKeys.add(m[1]);
}
check('52 没有永远不会显示的帮助文案（死条目）', helpKeys.every((k) => usedKeys.has(k)), helpKeys.filter((k) => !usedKeys.has(k)).join(','));
check('53 helpDot/fieldHelp 的 key 都真实存在（拼错不会静默变空白）', [...usedKeys].every((k) => k in P.HELP_TEXT), [...usedKeys].filter((k) => !(k in P.HELP_TEXT)).join(','));
check('54 用户点名的术语既写好了解释、也真的挂到了界面上', ['sillytavern', 'creation_context', 'chapter_note', 'plotline', 'outline', 'plotline_vs_outline'].every((k) => k in P.HELP_TEXT && usedKeys.has(k)));
check('55 帮助标记可悬停也可键盘聚焦', String(P.helpDot('sillytavern')).includes('data-help="sillytavern"') && String(P.helpDot('sillytavern')).includes('tabindex="0"'));
check('56 未知 key 不产生半个空标签', P.helpDot('not_a_real_key') === '' && P.fieldHelp('not_a_real_key') === '');
check('57 字段小字把说明写进了 DOM', String(P.fieldHelp('plotline_vs_outline')).includes('两种看法'));

// --- 5) 悬停气泡：帮助标记与词条链接共用同一个取值函数 ---
const bubble = P.tooltipHtmlFor({ classList: { contains: () => false }, dataset: { help: 'sillytavern' } });
check('58 悬停帮助标记能取到标题与解释', String(bubble).includes('创作上下文') && String(bubble).includes('tt-body'));
// --- R06：改名与首页「借鉴与致谢」 ---
// 命名纪律：用户面统一叫「创作上下文」；内部键 sillytavern / 视图 st / renderST 保留为兼容 alias
// （旧会话、旧 localStorage、旧帮助锚点不能失效）；历史来源在正文里说清，不假装它从没叫过 SillyTavern。
check('58a 用户面改名为创作上下文，且旧键仍可用（兼容 alias）',
  P.HELP_TEXT.sillytavern.title === '创作上下文' && P.HELP_TEXT.creation_context === P.HELP_TEXT.sillytavern
    && P.HELP_TEXT.sillytavern.body.includes('SillyTavern'),
  P.HELP_TEXT.sillytavern.title);
check('58b 菜单里不再出现旧名，AI 标签仍是内部键 st', P.AI_TABS.some(([k, l]) => k === 'st' && l.includes('创作上下文')) && !P.AI_TABS.some(([, l]) => l.includes('SillyTavern')), JSON.stringify(P.AI_TABS));
{
  const thanksEl = { innerHTML: '' };
  P.renderThanks(thanksEl);
  const thanks = String(thanksEl.innerHTML);
  const brackets = thanks.match(/target="_blank"/g) || [];
  const safe = thanks.match(/target="_blank" rel="noopener noreferrer"/g) || [];
  check('58c 借鉴与致谢页列出三类关系（运行组件 / 设计参考 / 实际资产）',
    thanks.includes('实际运行组件') && thanks.includes('设计 / 方法参考') && thanks.includes('实际引入的代码 / 规则 / 资产'));
  check('58d 每张外链卡都带 noopener noreferrer（外链安全）', brackets.length > 0 && brackets.length === safe.length, `${safe.length}/${brackets.length}`);
  check('58e 不显示 stars、不暗示官方合作/背书', !/stars/i.test(thanks) && !thanks.includes('官方合作伙伴') && thanks.includes('不表示与任何项目存在官方合作或背书'));
  check('58f 参考项目都带许可核验版本（日期 + 仓库@commit + LICENSE）',
    ['SillyTavern/SillyTavern', 'blader/humanizer', 'Narcooo/inkos', 'lingfengQAQ/webnovel-writer', 'zenstory-ai/oh-story-claudecode'].every((r) => thanks.includes(r))
      && /核验 2026-09-27/.test(thanks) && /LICENSE/.test(thanks));
  check('58g 未完成能力不写成已集成（状态字段如实标注“设计参考”）',
    P.ATTRIBUTIONS[1].cards.every((c) => c.status.startsWith('设计参考')));
}

// --- 6b) R07：编辑规则卡（三档编辑 / 七项能力 / 题材档）---
{
  // 渲染创作上下文页需要最小作品状态；跑完必须原样还原（后面的用例依赖当前 state）。
  const savedState = {
    workId: P.state.workId, chapters: P.state.chapters, characters: P.state.characters,
    worldEntries: P.state.worldEntries, work: P.state.work, currentChapterId: P.state.currentChapterId,
    view: P.state.view, editRules: P.state.editRules,
  };
  P.state.workId = 1;
  P.state.chapters = [];
  P.state.characters = [];
  P.state.worldEntries = [];
  P.state.work = { title: '编辑规则测试书', author_note: '' };
  P.state.editRules = null;
  P.state.currentChapterId = null;
  // AI 板块的子容器：renderAIBoard 把 renderST 的输出写进 #board-content（桩里必须先登记）。
  containers['#board-content'] = mkEl('board-content');
  P.goView('rules'); // T6：编辑规则已拆为独立页面（不再是创作上下文的一部分）
  await P.render();
  const stHtml = String(containers['#content'].innerHTML);
  const stHtmlFull = stHtml + String(containers['#board-content'].innerHTML);
  check('58h 编辑规则独立页渲染出编辑规则卡（开关 / 档位 / 题材 / 能力 / 扫描 / 保存）',
    stHtmlFull.includes('id="edit-rules-enabled"') && stHtmlFull.includes('name="edit-tier"') && stHtmlFull.includes('id="edit-genre"')
      && stHtmlFull.includes('class="edit-ability"') && stHtmlFull.includes('data-action="scan-edit-rules"') && stHtmlFull.includes('data-action="save-edit-rules"'),
    stHtmlFull.includes('编辑规则') ? 'has-card' : 'no-card');
  check('58i 三档编辑都出现在界面上（轻度润色 / 去 AI 腔 / 深度修稿）',
    ['轻度润色', '去 AI 腔', '深度修稿'].every((t) => stHtmlFull.includes(t)));
  check('58j 能力卡带说明与适用任务（不是只有一个开关）',
    stHtmlFull.includes('识别机械表达') && stHtmlFull.includes('适用：'));
  // 保存：收集选择 → 真的发出 PUT（不是只改本地状态）
  registered.set('#edit-rules-enabled', { checked: true });
  registered.set('#edit-genre', { value: 'mystery' });
  const sel = P.collectEditSelection();
  check('58k 保存前收集作者选择（开关 / 档位 / 题材 / 能力列表）',
    sel.enabled === true && sel.genre === 'mystery' && Array.isArray(sel.abilities), JSON.stringify(sel));
  const beforePut = requests.length;
  try { await P.saveEditRules(); } catch (e) { check('58l 保存编辑规则不抛错', false, e.message); }
  const putReq = requests.slice(beforePut).find((r) => r.method === 'PUT' && r.url.includes('/api/novel/editing'));
  check('58l 保存真的发出 PUT /api/novel/editing（设置持久化走服务端）',
    !!putReq && JSON.parse(String(putReq.body)).enabled === true && JSON.parse(String(putReq.body)).genre === 'mystery',
    putReq ? String(putReq.body).slice(0, 80) : 'no-put');
  // 扫描：确定性结果渲染到卡片里（严重性 / 规则 / 摘录 / 建议）
  registered.set('#edit-rules-enabled', { checked: false });
  containers['#edit-rules-scan'] = mkEl('edit-rules-scan');
  P.state.currentChapterId = 7;
  await P.scanEditRules();
  const scanHtml = String(containers['#edit-rules-scan'].innerHTML);
  check('58m 扫描结果渲染出严重性 / 规则 id / 摘录 / 建议',
    scanHtml.includes('deterministic:ai-tell') && scanHtml.includes('空气仿佛凝固了') && scanHtml.includes('建议：') && scanHtml.includes('low'),
    scanHtml.slice(0, 90));
  delete containers['#edit-rules-scan'];
  registered.delete('#edit-rules-enabled');
  registered.delete('#edit-genre');
  Object.assign(P.state, savedState);
}
// --- R09 作者样文 / 文风档案 / 三级作者意图：卡片可读可写，写路径真的打到服务端 ---
{
  const savedR09State = {
    workId: P.state.workId, chapters: P.state.chapters, characters: P.state.characters,
    worldEntries: P.state.worldEntries, work: P.state.work, currentChapterId: P.state.currentChapterId,
    view: P.state.view, editRules: P.state.editRules, authorStyle: P.state.authorStyle,
  };
  P.state.workId = 1;
  P.state.chapters = [{ id: 7, title: '第一章' }];
  P.state.currentChapterId = 7;
  P.state.authorStyle = null;
  containers['#board-content'] = mkEl('board-content');
  P.goView('style'); // T6：作者样文 / 文风档案已拆为独立页面
  await P.render();
  const r09Html = String(containers['#content'].innerHTML) + String(containers['#board-content'].innerHTML);
  check('R09-1 作者样文独立页渲染出作者样文卡（添加 / 启用开关 / 编辑 / 删除 / 样文行）',
    r09Html.includes('data-action="new-author-sample"') && r09Html.includes('data-action="toggle-author-sample"')
      && r09Html.includes('data-action="edit-author-sample"') && r09Html.includes('data-action="delete-author-sample"')
      && r09Html.includes('我的旧作片段'),
    r09Html.includes('作者样文') ? 'has-card' : 'no-card');
  check('R09-2 卡片写明样文是独立数据来源（不进入正典事实 / 人物 / 地点 / 事件）与上限',
    r09Html.includes('独立数据来源') && r09Html.includes('正典事实') && r09Html.includes('20000'));
  check('R09-3 文风档案区显示过期徽标 / 指标数字 / 计算口径',
    r09Html.includes('已过期') && r09Html.includes('18.25') && r09Html.includes('对白段占比') && r09Html.includes('口径：'));
  check('R09-4 三级意图三个输入框 + 硬约束复选框 + 冲突提请裁决都在界面上',
    r09Html.includes('id="author-intent-long_term"') && r09Html.includes('id="author-intent-stage"')
      && r09Html.includes('id="author-intent-chapter"') && r09Html.includes('id="author-intent-long_term-hard"')
      && r09Html.includes('需要你裁决') && r09Html.includes('不再克制'));
  {
    const beforeToggle = requests.length;
    await P.toggleAuthorSample('5', false);
    const req = requests.slice(beforeToggle).find((r) => r.method === 'PUT' && r.url.includes('/api/novel/style/samples'));
    check('R09-5 停用样文发出 PUT（enabled=false，走服务端而不是只改本地）',
      !!req && JSON.parse(String(req.body)).enabled === false && JSON.parse(String(req.body)).id === 5,
      req ? String(req.body).slice(0, 80) : 'no-put');
  }
  {
    const beforeAnalyze = requests.length;
    try { await P.analyzeAuthorProfile(); } catch (e) { check('R09-6 分析不抛错', false, e.message); }
    const reqs = requests.slice(beforeAnalyze);
    check('R09-6 分析 = POST /novel/style/profile（确定性计数，零模型调用）',
      reqs.some((r) => r.method === 'POST' && r.url.includes('/api/novel/style/profile'))
        && !reqs.some((r) => r.url.includes('/api/ai/')),
      JSON.stringify(reqs.map((r) => r.url.slice(0, 40))));
  }
  {
    registered.set('#author-intent-long_term', { value: '保持克制的叙述' });
    registered.set('#author-intent-long_term-hard', { checked: true });
    registered.set('#author-intent-stage', { value: '第二卷写决裂' });
    registered.set('#author-intent-stage-hard', { checked: false });
    registered.set('#author-intent-chapter', { value: '本章以雨夜追捕收尾' });
    registered.set('#author-intent-chapter-hard', { checked: false });
    const beforeSave = requests.length;
    try { await P.saveAuthorIntents(); } catch (e) { check('R09-7 保存意图不抛错', false, e.message); }
    const bodies = requests.slice(beforeSave)
      .filter((r) => r.method === 'PUT' && r.url.includes('/api/novel/author_intent'))
      .map((r) => JSON.parse(String(r.body)));
    check('R09-7 保存三级意图发出三条 PUT（层级 / 章节归属 / 硬约束正确）',
      bodies.length === 3 && bodies.find((b) => b.tier === 'long_term').hard === true
        && bodies.find((b) => b.tier === 'long_term').chapter_id === 0
        && bodies.find((b) => b.tier === 'chapter').chapter_id === 7
        && bodies.find((b) => b.tier === 'stage').text === '第二卷写决裂',
      JSON.stringify(bodies));
  }
  {
    registered.set('#author-intent-stage', { value: '' });
    const beforeDel = requests.length;
    await P.saveAuthorIntents();
    const dels = requests.slice(beforeDel).filter((r) => r.method === 'DELETE' && r.url.includes('tier=stage'));
    check('R09-8 清空某一档 → 删除该档意图（不是写空字符串）', dels.length === 1,
      JSON.stringify(requests.slice(beforeDel).map((r) => r.method + ' ' + r.url.slice(0, 70))));
  }
  {
    const beforeDelete = requests.length;
    try { await P.deleteAuthorSample('5'); } catch (e) { check('R09-9 删除样文不抛错', false, e.message); }
    const del = requests.slice(beforeDelete).find((r) => r.method === 'DELETE' && r.url.includes('/api/novel/style/samples'));
    check('R09-9 删除样文发出 DELETE 并带 work_id / id',
      !!del && del.url.includes('work_id=1') && del.url.includes('id=5'), del ? del.url : 'no-del');
  }
  check('R09-10 卡片内容来自服务端读回（GET style/samples + style/profile + author_intent）',
    requests.some((r) => r.method === 'GET' && r.url.includes('/api/novel/style/samples'))
      && requests.some((r) => r.method === 'GET' && r.url.includes('/api/novel/style/profile'))
      && requests.some((r) => r.method === 'GET' && r.url.includes('/api/novel/author_intent')));
  delete containers['#board-content'];
  Object.assign(P.state, savedR09State);
  for (const k of ['#author-intent-long_term', '#author-intent-long_term-hard', '#author-intent-stage', '#author-intent-stage-hard', '#author-intent-chapter', '#author-intent-chapter-hard']) registered.delete(k);
}
// --- R10 故事状态与披露视图：按当前章看"作者真相 / 读者已披露 / 角色掌握" ---
{
  const savedR10State = {
    workId: P.state.workId, chapters: P.state.chapters, characters: P.state.characters,
    worldEntries: P.state.worldEntries, work: P.state.work, currentChapterId: P.state.currentChapterId,
    view: P.state.view, editRules: P.state.editRules, authorStyle: P.state.authorStyle, storyState: P.state.storyState,
  };
  P.state.workId = 1;
  P.state.chapters = [{ id: 7, title: '第一章' }];
  P.state.currentChapterId = 7;
  P.state.authorStyle = null;
  P.state.storyState = null;
  containers['#board-content'] = mkEl('board-content');
  P.goView('story-state'); // T6：故事状态与披露已拆为独立页面（含影响 / 逐章重建）
  await P.render();
  const r10Html = String(containers['#content'].innerHTML) + String(containers['#board-content'].innerHTML);
  check('R10-1 故事状态独立页渲染出故事状态卡（开关 / 计数 / 状态哈希 / 重算入口）',
    r10Html.includes('data-action="toggle-story-state"') && r10Html.includes('data-action="refresh-disclosure"')
      && r10Html.includes('状态哈希') && r10Html.includes('abcdef012345'),
    r10Html.includes('故事状态') ? 'has-card' : 'no-card');
  check('R10-2 三档视图都在：作者真相（读者未披露）/ 读者已披露 / 未披露，且带证据章与"已写/未写"',
    r10Html.includes('作者真相（读者未披露）') && r10Html.includes('读者已披露') && r10Html.includes('尚未披露')
      && r10Html.includes('林昭 其实是 卧底') && r10Html.includes('汐会记账人') && r10Html.includes('（未写）'));
  check('R10-3 视图按当前章重算并给出指纹与口径（不是一句"读者已知"）',
    r10Html.includes('第 3 章') && r10Html.includes('disclosure-abcdef0123456789') && r10Html.includes('effective_from ≤'));
  check('R10-4 角色掌握分档显示：可行动 / 显式不知道 / 未定义（不得当成已知）',
    r10Html.includes('可行动 1 条') && r10Html.includes('显式不知道 1') && r10Html.includes('未定义（不得当成已知）')
      && r10Html.includes('暗格 藏着'));
  {
    const beforeToggle = requests.length;
    try { await P.toggleStoryState(); } catch (e) { check('R10-5 切换故事状态不抛错', false, e.message); }
    const put = requests.slice(beforeToggle).find((r) => r.method === 'PUT' && r.url.includes('/api/novel/story_state'));
    check('R10-5 开关真的发 PUT /novel/story_state（enabled=false，作者显式控制）',
      !!put && JSON.parse(String(put.body)).enabled === false && JSON.parse(String(put.body)).work_id === 1,
      put ? String(put.body).slice(0, 80) : 'no-put');
  }
  {
    const beforeRefresh = requests.length;
    try { await P.refreshDisclosure(); } catch (e) { check('R10-6 重算不抛错', false, e.message); }
    const reqs = requests.slice(beforeRefresh);
    check('R10-6 重算只读：再次 GET /novel/state/disclosure，且没有任何写请求',
      reqs.some((r) => r.method === 'GET' && r.url.includes('/api/novel/state/disclosure'))
        && !reqs.some((r) => ['PUT', 'POST', 'DELETE'].includes(r.method)),
      JSON.stringify(reqs.map((r) => r.method + ' ' + r.url.slice(0, 44))));
  }
  // 走与真实侧栏相同的入口；换章前故意保留上一章缓存。
  {
    const before = requests.length;
    P.state.aiTab = 'ai';
    P.state.chapters = [...P.state.chapters, { id: 8, title: '另一章' }];
    P.state.currentChapterId = 8;
    P.goView('ai-board');
    await P.render();
    const board = containers['#content'].innerHTML;
    const page = containers['#board-content'].innerHTML;
    check('R10-7 进入工具默认查看当前章，不沿用旧章披露或读取服务诊断',
      P.state.aiTab === 'story-state' && board.includes('id="tool-chapter"')
      && board.includes('data-tab="branch"') && board.includes('data-tab="rebuild"')
      && page.includes('data-action="state-inbox"') && !page.includes('时态引擎已开启')
      && requests.slice(before).some(r => r.url.includes('disclosure?work_id=1&chapter_id=8'))
      && !requests.slice(before).some(r => /env\/tools|novel\/openviking/.test(r.url)));
    const config = { id: 10, name: '<工作室>', api_key: '不要显示-1234', model: 'flash' };
    const oldId = P.state.activeConfigId;
    P.state.activeConfigId = config.id;
    const activeRow = P.configRow(config);
    P.state.activeConfigId = oldId;
    check('R10-8 已选模型不显示重复动作，名称转义，密钥只显示尾号',
      !activeRow.includes('set-active-config') && activeRow.includes('&lt;工作室&gt;')
      && !activeRow.includes('不要显示') && activeRow.includes('1234')
      && P.configRow({ ...config, id: -1 }).includes('set-active-config'));
    const oldQuery = doc.querySelectorAll;
    const oldUi = P.state.storyStateUi;
    const rows = Array.from({ length: 85 }, (_, i) => ({
      dataset: { stIndex: String(i), stSearch: '角色' + i, stFlags: 'clean' }
    }));
    try {
      doc.querySelectorAll = sel => sel === '[data-st-char]' ? rows : oldQuery(sel);
      P.state.storyStateUi = { q: '角色84', limit: 80, filter: 'all' };
      P.applyStoryStateFilter();
      check('R10-9 先匹配后分页，第一页也能找到第 85 个角色', !rows[84].hidden && rows.filter(r => !r.hidden).length === 1);
    } finally {
      doc.querySelectorAll = oldQuery;
      P.state.storyStateUi = oldUi;
    }
    const oldRead = sandbox.api;
    const original = P.state.storyState;
    try {
      let release;
      sandbox.api = async path => path.includes('chapter_id=8')
        ? new Promise(resolve => { release = resolve; }) : { marker: '新章' };
      const slow = P.loadStoryState();
      P.state.currentChapterId = 7;
      await P.loadStoryState();
      release({ marker: '旧章' });
      await slow;
      check('R10-10 迟到的旧章请求不会覆盖新章', P.state.storyState.disclosure.marker === '新章');
    } finally {
      sandbox.api = oldRead;
      P.state.storyState = original;
    }
  }
  delete containers['#board-content'];
  Object.assign(P.state, savedR10State);
}
// --- R11 剧情分支沙盘：候选是提案，采纳/丢弃/取消/重开是作者动作 ---
{
  const savedR11State = {
    workId: P.state.workId, chapters: P.state.chapters, characters: P.state.characters, work: P.state.work,
    currentChapterId: P.state.currentChapterId, branch: P.state.branch, storyState: P.state.storyState,
    authorStyle: P.state.authorStyle, editRules: P.state.editRules, view: P.state.view, aiContext: P.state.aiContext
  };
  const savedBranchStub = JSON.parse(JSON.stringify(branchStub));
  P.state.workId = 1;
  P.state.chapters = [{ id: 7, title: '第一章' }];
  P.state.characters = [{ id: 9, name: '林昭' }];
  P.state.work = { title: '沙盘测试书' };
  P.state.currentChapterId = 7;
  P.state.branch = null;
  P.state.storyState = null;
  P.state.authorStyle = null;
  P.state.editRules = null;
  containers['#board-content'] = mkEl('board-content');
  P.goView('branch'); // T6：剧情分支沙盘已拆为独立页面
  await P.render();
  const r11 = String(containers['#content'].innerHTML) + String(containers['#board-content'].innerHTML);
  check('R11-1 剧情分支独立页渲染出沙盘进度与候选（核心行动/冲突/计数/来源）',
    r11.includes('data-action="branch-open-sandbox"') && r11.includes('data-action="branch-submit"')
      && r11.includes('沙盘 #21') && r11.includes('候选 2/3') && r11.includes('还差 1 个')
      && r11.includes('林昭潜入潮汐钟楼夺取钥匙') && r11.includes('人物选择 1') && r11.includes('模型提交'),
    r11.includes('剧情分支沙盘') ? 'has-card' : 'no-card');
  check('R11-2 过期候选显式标"重新采纳必须先复核"，卡片写明"未采纳前不进正文…模型侧 403"',
    r11.includes('已过期') && r11.includes('重新采纳必须先复核')
      && r11.includes('未采纳前不进正文') && r11.includes('模型侧调用返回 403'));
  check('R11-3 只有未丢弃候选才有 采用/丢弃 按钮（已丢弃的只可查看）',
    (r11.match(/data-action="branch-adopt"/g) || []).length === 2
      && (r11.match(/data-action="branch-discard"/g) || []).length === 2
      && (r11.match(/data-action="branch-view"/g) || []).length === 3,
    'adopt=' + (r11.match(/data-action="branch-adopt"/g) || []).length);
  check('R11-4 「复制沙盘提示词」把 novel_branch 的用法复制给会话（复制本身不调模型）',
    r11.includes('data-action="copy-text"') && r11.includes('novel_branch') && r11.includes('disclosure')
      && r11.includes('action=open') && r11.includes('action=submit'));
  {
    const input = mkEl('branch-requested', 'input');
    input.value = '4';
    const before = requests.length;
    try { await P.branchCreateSandbox(); } catch (e) { check('R11-5 开沙盘不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/novel/branch/sandboxes'));
    const body = post ? JSON.parse(String(post.body)) : {};
    check('R11-5 开沙盘 = POST /novel/branch/sandboxes（work_id/chapter_id/requested 都来自界面）',
      !!post && body.requested === 4 && body.chapter_id === 7 && body.work_id === 1,
      post ? String(post.body) : 'no-post');
    registered.delete('#branch-requested');
  }
  {
    const ta = mkEl('branch-candidates-json', 'textarea');
    ta.value = P.branchTemplate();
    let templateOk = false;
    try { const x = JSON.parse(ta.value); templateOk = Array.isArray(x) && x.length >= 1 && !!x[0].core_action && Array.isArray(x[0].character_choices) && Array.isArray(x[0].consequences); } catch (_) { templateOk = false; }
    check('R11-6 「填入模板」给出可解析的候选 JSON（core_action/character_choices/consequences 齐）', templateOk, String(ta.value).slice(0, 80));
    const before = requests.length;
    try { await P.branchSubmitCandidates('21'); } catch (e) { check('R11-6 提交候选不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/novel/branch/candidates'));
    const body = post ? JSON.parse(String(post.body)) : {};
    check('R11-6 提交候选 = POST /novel/branch/candidates（解析成数组、带 sandbox_id，不是把 JSON 当字符串发）',
      Array.isArray(body.candidates) && body.candidates.length === 1 && Number(body.sandbox_id) === 21 && body.chapter_id === 7,
      post ? String(post.body).slice(0, 120) : 'no-post');
    registered.delete('#branch-candidates-json');
  }
  {
    const before = requests.length;
    try { await P.branchView(101); } catch (e) { check('R11-9 查看不抛错', false, e.message); }
    const get = requests.slice(before).find((r) => r.method === 'GET' && r.url.includes('/candidates/101'));
    const html = String(containers['#modal-root'].innerHTML);
    check('R11-9 查看 = GET 单条候选 + 采纳计划（只写蓝图；never_touched 明示）',
      !!get && html.includes('采纳计划（只写章节蓝图') && html.includes('chapters.content') && html.includes('复核并采用'),
      get ? 'GET 单条候选 + 采纳计划已渲染' : 'no-get');
  }  {
    const before = requests.length;
    try { await P.branchAdopt(101, false); } catch (e) { check('R11-7 采纳不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/candidates/101/adopt'));
    const body = post ? JSON.parse(String(post.body)) : {};
    check('R11-7 采纳 = POST …/adopt（recheck=false；作者通道不带 X-Novel-Agent）',
      !!post && body.recheck === false && body.work_id === 1 && !(post.headers && post.headers['X-Novel-Agent']),
      post ? String(post.body) : 'no-post');
  }
  {
    const before = requests.length;
    try { await P.branchAdopt(102, true); } catch (e) { check('R11-7 复核采纳不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/candidates/102/adopt'));
    check('R11-7 「复核并采用」= 同端点 recheck=true（过期候选不静默覆盖）',
      !!post && JSON.parse(String(post.body)).recheck === true, post ? String(post.body) : 'no-post');
  }
  {
    const before = requests.length;
    try { await P.branchCompareAll(); } catch (e) { check('R11-8 比较不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/novel/branch/compare'));
    const ids = post ? JSON.parse(String(post.body)).ids : [];
    const html = String(containers['#modal-root'].innerHTML);
    check('R11-8 比较 = POST /novel/branch/compare（≥2 个非丢弃候选），只列差异、不替作者打分',
      !!post && ids.length >= 2 && !ids.includes(103) && html.includes('差异') && html.includes('不替作者打分')
        && !/最好|推荐方向/.test(html),
      post ? JSON.stringify(ids) : 'no-post');
  }

  {
    const before = requests.length;
    try { await P.branchDiscard(102); } catch (e) { check('R11-10 丢弃不抛错', false, e.message); }
    try { await P.branchCancel(21); } catch (e) { check('R11-10 取消不抛错', false, e.message); }
    try { await P.branchReopen(21); } catch (e) { check('R11-10 恢复不抛错', false, e.message); }
    const reqs = requests.slice(before);
    check('R11-10 丢弃/取消/重启恢复分别打到对应端点（都是作者动作，不带模型标记）',
      reqs.some((r) => r.method === 'POST' && r.url.includes('/candidates/102/discard'))
        && reqs.some((r) => r.method === 'POST' && r.url.includes('/sandboxes/21/cancel'))
        && reqs.some((r) => r.method === 'POST' && r.url.includes('/sandboxes/21/reopen'))
        && !reqs.some((r) => r.headers && r.headers['X-Novel-Agent']),
      JSON.stringify(reqs.map((r) => r.method + ' ' + r.url.slice(0, 60))));
  }
  delete containers['#board-content'];
  Object.assign(P.state, savedR11State);
  Object.assign(branchStub, savedBranchStub);
}

// --- R12 导入后重建：分批抽取 / 基线复用 / 确认即原子应用 ---
{
  const savedR12State = { rebuild: P.state.rebuild, rebuildLoaded: P.state.rebuildLoaded, rebuildRunner: P.state.rebuildRunner, currentChapterId: P.state.currentChapterId, workId: P.state.workId };
  const savedR12Stub = JSON.parse(JSON.stringify({ run: rebuildStub.run, batches: rebuildStub.batches, counts: rebuildStub.counts, recorded: rebuildStub.recorded, confirmed: rebuildStub.confirmed, cancelled: rebuildStub.cancelled }));

  P.state.rebuild = null; P.state.rebuildLoaded = false;
  P.state.currentChapterId = 7;
  P.state.workId = 1;
  P.state.chapters = [
    { id: 7, title: '第一章', content: '<p>原文一句。</p>' },
    { id: 8, title: '第二章', content: '<p>第二章正文。</p>' },
    { id: 9, title: '第三章', content: '<p>第三章正文。</p>' }
  ];
  const r12Toasts = [];
  const savedToast = sandbox.toast;
  sandbox.toast = (m) => { r12Toasts.push(String(m)); };
  try { await P.loadRebuild(true); } catch (e) { check('R12-1 读取重建状态不抛错', false, e.message); }
  const card = String(P.renderRebuildCard());
  check('R12-1 重建卡渲染批次与状态（可复用/待抽取/候选数/基线指纹），并写明取舍口径',
    card.includes('导入后重建创作状态') && card.includes('批次 1/2') && card.includes('批次 2/2')
      && card.includes('待抽取') && card.includes('可复用')
      && card.includes('已过期') && card.includes('未确认前不进') && card.includes('会产生费用'),
    card.slice(0, 120));
  check('R12-2 只有已抽取未确认的批次显示「确认应用本批」，待抽取的显示「抽取本批」',
    card.includes('抽取本批') && /确认应用本批（2 条候选）/.test(card),
    card.slice(0, 200));

  {
    const before = requests.length;
    try { await P.rebuildPlan(); } catch (e) { check('R12-3 规划不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/import/rebuild/plan'));
    check('R12-3 「规划分析批次」= POST /import/rebuild/plan（带 work_id；不是把整本一次发给模型）',
      !!post && JSON.parse(String(post.body)).work_id === 1
        && !requests.slice(before).some((r) => /\/api\/ai\//.test(r.url) || /harness/.test(r.url)),
      post ? String(post.body).slice(0, 100) : 'no-post');
  }

  {
    let runnerCalls = 0;
    P.state.rebuildRunner = async ({ prompt, index }) => {
      runnerCalls += 1;
      if (!prompt.includes('【章节 #7') || !prompt.includes('evidence.quote')) throw new Error('提示词缺少本批章节或证据口径');
      return '先说明一下。\n' + '```json\n' + '{"items":[{"category":"entity","chapter_id":7,"chapter_index":0,"evidence":{"quote":"原文一句"},"data":{"name":"青雀"}}]}' + '\n```' + '\n以上。';
    };
    const before = requests.length;
    try { await P.rebuildExtractBatch(0); } catch (e) { check('R12-4 抽取本批不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/import/rebuild/record'));
    const body = post ? JSON.parse(String(post.body)) : null;
    check('R12-4 「抽取本批」按批请求（注入 runner，不触发真实模型），围栏 JSON 能解析后 record（带 run_id/batch_index/items）',
      runnerCalls === 1 && !!body && body.run_id === 31 && Number(body.batch_index) === 0
        && Array.isArray(body.result.items) && body.result.items.length === 1
        && !requests.slice(before).some((r) => /\/api\/ai\//.test(r.url))
        && !r12Toasts.some((m) => /本批抽取失败|规划失败/.test(m)),
      `runnerCalls=${runnerCalls} body=${post ? String(post.body).slice(0, 120) : 'no-post'} toast=${r12Toasts.join(' / ')}`);
  }

  {
    const before = requests.length;
    try { await P.rebuildConfirm([0]); } catch (e) { check('R12-5 确认不抛错', false, e.message); }
    const post = requests.slice(before).find((r) => r.method === 'POST' && r.url.includes('/api/import/rebuild/confirm'));
    const body = post ? JSON.parse(String(post.body)) : null;
    check('R12-5 「确认应用本批」= POST …/confirm（batch_indexes=[0]，作者通道不带模型标记）',
      !!body && JSON.stringify(body.batch_indexes) === '[0]' && body.run_id === 31
        && !(post.headers && post.headers['X-Novel-Agent']),
      post ? String(post.body).slice(0, 100) : 'no-post');
  }

  {
    const before = requests.length;
    try { await P.rebuildConfirm(null); } catch (e) { check('R12-6 确认全部不抛错', false, e.message); }
    try { await P.rebuildCancel(); } catch (e) { check('R12-6 取消不抛错', false, e.message); }
    const reqs = requests.slice(before);
    const all = reqs.find((r) => r.method === 'POST' && r.url.includes('/api/import/rebuild/confirm'));
    const cancel = reqs.find((r) => r.method === 'POST' && r.url.includes('/api/import/rebuild/cancel'));
    check('R12-6 「确认全部」不带 batch_indexes（整跑确认）+「取消」保留已记录结果（都走作者通道）',
      !!all && JSON.parse(String(all.body)).batch_indexes === undefined
        && !!cancel && JSON.parse(String(cancel.body)).run_id === 31
        && !reqs.some((r) => r.headers && r.headers['X-Novel-Agent']),
      JSON.stringify(reqs.map((r) => r.method + ' ' + r.url.slice(0, 50))));
  }

  sandbox.toast = savedToast;
  P.state.rebuildRunner = null;
  Object.assign(P.state, savedR12State);
  Object.assign(rebuildStub, savedR12Stub);
}

// --- P4 共享资料库：列表 / 检索 / 导入两段式 / 读原文 / 开关 / 标记与删除 ---
// 边界口径：导入是"先预览（从不写入）→ 作者确认才写"；删除是"先标记缺失 → 确认才真删"；
// 开关按作品、默认关闭；模型侧写操作一律 403（后端职责，此处断言界面不越权、不假装能写）。
{
  const savedLibState = {
    workId: P.state.workId, work: P.state.work, view: P.state.view, chapters: P.state.chapters,
    library: P.state.library, libraryLoaded: P.state.libraryLoaded, libraryKey: P.state.libraryKey, libraryDir: P.state.libraryDir,
    libraryCategory: P.state.libraryCategory, librarySearch: P.state.librarySearch,
    libraryDoc: P.state.libraryDoc, libraryPlan: P.state.libraryPlan, libraryImportResult: P.state.libraryImportResult
  };
  const savedLibStub = JSON.parse(JSON.stringify({ enabled: libraryStub.enabled, ov: libraryStub.ov, docs: libraryStub.docs, docReads: libraryStub.docReads }));
  const savedConfirm = sandbox.confirm;
  let confirmCalls = 0;
  sandbox.confirm = () => { confirmCalls += 1; return true; };
  P.state.workId = 1;
  P.state.work = { title: '资料库测试书' };
  P.state.library = null; P.state.libraryLoaded = false;
  P.state.libraryDir = ''; P.state.libraryCategory = ''; P.state.librarySearch = null;
  P.state.libraryDoc = null; P.state.libraryPlan = null; P.state.libraryImportResult = null;
  libraryStub.enabled = false; libraryStub.ov.disabled = false; libraryStub.docReads = [];

  P.goView('library');
  await P.render();
  let libHtml = String(containers['#content'].innerHTML);
  check('LIB-1 资料库页渲染：标题 / 开关卡 / 列表行（字数·块数·分类）/ 导入卡 / 帮助入口齐备',
    libHtml.includes('共享资料') && libHtml.includes('跨作品共享的写作参考资料')
      && libHtml.includes('data-help="library"') && libHtml.includes('资料层开关（本作品）')
      && libHtml.includes('data-action="library-import-preview"') && libHtml.includes('data-action="library-refresh"')
      && libHtml.includes('潮汐会的记账规矩') && libHtml.includes('短句范例')
      // 分类名与**计数**必须一起断言：旧版 DOM 是「设定（1）」一个串，改成两个 span 后
      // 只断言 `>设定<` 的话，把 <span class="lib-cat-n"> 的渲染改成空串仍然全绿——
      // 计数显示回退就再也发现不了（2026-12-08 审查 P2-08）。这里钉住「名字 + 同一行的数字」。
      && libHtml.includes('<span class="lib-cat-name">设定</span><span class="lib-cat-n">1</span>')
      && libHtml.includes('<span class="lib-cat-name">风格</span><span class="lib-cat-n">1</span>')
      && libHtml.includes('预计 3 块')
      && libHtml.includes('先「扫描预览」，再「确认导入」') && libHtml.includes('不跟随符号链接'),
    libHtml.includes('共享资料') ? 'has-page' : 'no-page');

  // 未进入作品：开关按作品生效，不给开 / 关按钮（不假装可以全局开关）
  // 未进入作品：开关按作品生效，不给开 / 关按钮；缓存按作品为键——这里故意不清 libraryLoaded，
  // 验证退回作品列表后会重新取状态，而不是复用上一个作品的「开关」。
  P.state.workId = null;
  const beforeNoWork = requests.length;
  await P.render();
  const noWorkHtml = String(containers['#content'].innerHTML);
  check('LIB-2 未进入作品时开关卡只提示、不开按钮（开关按作品生效，默认关闭）',
    noWorkHtml.includes('还没进入作品') && !noWorkHtml.includes('data-action="library-toggle"')
      && requests.slice(beforeNoWork).some((r) => r.method === 'GET' && r.url.includes('/api/novel/library/status')),
    noWorkHtml.includes('还没进入作品') ? 'hint-only' : 'has-buttons');
  P.state.workId = 1; P.state.libraryLoaded = false;
  await P.render();
  const offPut = requests.filter((r) => r.method === 'PUT' && r.url.includes('/api/novel/library/enabled'));
  check('LIB-2b 渲染资料库页从不悄悄替作者开 / 关资料层（没有 PUT /library/enabled）', offPut.length === 0, String(offPut.length));
  // —— 异步竞态：过期响应不得覆盖新状态（作品切换 / 视图切走 / 快速连点）——
  {
    const realLibFetch = sandbox.fetch;
    const libInFlight = [];
    sandbox.fetch = (url, opts) => {
      const u = String(url);
      if (u.includes('/api/novel/library/status') || u.includes('/api/novel/library/doc?') || u.includes('/api/novel/library/search?')) {
        return new Promise((resolve) => { libInFlight.push({ u, resolve }); });
      }
      return realLibFetch(url, opts);
    };
    const takeLibReq = (frag) => {
      const idx = libInFlight.findIndex((p) => p.u.includes(frag));
      if (idx < 0) return null;
      return libInFlight.splice(idx, 1)[0];
    };
    const libReply = (json) => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json });

    // 1) 等待期间切换作品：旧作品的 status 响应必须被丢弃
    P.state.library = null; P.state.libraryLoaded = true; P.state.libraryKey = 1; P.state.workId = 1;
    const pendingStatus = P.loadLibrary(true);
    await new Promise((r) => setTimeout(r, 0));
    P.state.workId = 2;
    const stReq = takeLibReq('/api/novel/library/status');
    if (!stReq) throw new Error('LIB-2c 桩未收到 library/status 请求');
    stReq.resolve(libReply(libraryStatusJson(1)));
    const staleOut = await pendingStatus;
    check('LIB-2c 等待期间切换作品：过期 status 被丢弃（不把作品 1 的开关贴到作品 2）',
      staleOut === null && P.state.library === null && P.state.libraryKey === 1,
      'library=' + (P.state.library ? 'stale-written' : 'null'));

    // 2) 等待期间切走视图：过期渲染不得覆盖新页面
    P.state.workId = 1; P.state.library = null; P.state.libraryLoaded = false; P.state.libraryKey = null;
    P.state.view = 'library';
    const pendingRender = P.render();
    await new Promise((r) => setTimeout(r, 0));
    const stReq2 = takeLibReq('/api/novel/library/status');
    if (!stReq2) throw new Error('LIB-2d 桩未收到 library/status 请求');
    P.state.view = 'works';
    containers['#content'].innerHTML = '<div id="works-marker">作品列表页</div>';
    stReq2.resolve(libReply(libraryStatusJson(1)));
    await pendingRender;
    check('LIB-2d 等待服务端期间切走视图：过期渲染不覆盖当前页面',
      String(containers['#content'].innerHTML).includes('works-marker'),
      String(containers['#content'].innerHTML).slice(0, 40));

    // 3) 快速连读两篇：迟到的旧响应不得覆盖新结果
    P.state.view = 'library'; P.state.libraryLoaded = true; P.state.libraryKey = 1; P.state.library = libraryStatusJson(1);
    P.state.libraryDoc = null;
    const readA = P.libraryViewDoc(41);
    const readB = P.libraryViewDoc(42);
    await new Promise((r) => setTimeout(r, 0));
    const reqA = takeLibReq('id=41');
    const reqB = takeLibReq('id=42');
    if (!reqA || !reqB) throw new Error('LIB-5c 桩未收到 doc 请求');
    const docReply = (id) => {
      const d = libraryStub.docs.find((x) => x.id === id) || {};
      return { ok: true, doc: { id: d.id, rel: d.rel, title: d.title, total_chars: d.chars }, text: libraryStub.docLines.slice(0, 30).join('\n') };
    };
    reqB.resolve(libReply(docReply(42)));
    await readB;
    reqA.resolve(libReply(docReply(41)));
    await readA;
    check('LIB-5c 快速连读两篇：迟到的旧响应不覆盖新结果（读原文请求序号）',
      P.state.libraryDoc && P.state.libraryDoc.doc && P.state.libraryDoc.doc.id === 42,
      'doc=' + (((P.state.libraryDoc || {}).doc || {}).id || ''));

    // 4) 连续检索：迟到的旧响应不得覆盖新结果
    P.state.libraryDoc = null;
    P.state.librarySearch = { q: '记账' };
    const searchA = P.librarySearchRun();
    P.state.librarySearch = { q: '短句' };
    const searchB = P.librarySearchRun();
    await new Promise((r) => setTimeout(r, 0));
    const sReqA = takeLibReq('q=' + encodeURIComponent('记账'));
    const sReqB = takeLibReq('q=' + encodeURIComponent('短句'));
    if (!sReqA || !sReqB) throw new Error('LIB-3e 桩未收到 search 请求');
    const searchReply = (q, mode) => ({ ok: true, q, mode, total: 2, hits: [{ id: 41, category: '设定', slug: 'tide-ledger', title: q === '短句' ? '短句范例' : '潮汐会的记账规矩' }] });
    sReqB.resolve(libReply(searchReply('短句', 'keyword')));
    await searchB;
    sReqA.resolve(libReply(searchReply('记账', 'semantic')));
    await searchA;
    check('LIB-3e 连续检索：迟到的旧响应不覆盖新结果（检索请求序号）',
      (P.state.librarySearch || {}).q === '短句',
      'q=' + ((P.state.librarySearch || {}).q || ''));

    sandbox.fetch = realLibFetch;
    P.state.view = 'library'; P.state.libraryLoaded = false; P.state.libraryKey = null; P.state.library = null;
    P.state.librarySearch = null; P.state.libraryDoc = null; P.state.workId = 1;
    await P.render();
  }

  // 检索：请求真的打到服务端，界面用服务端返回的 mode/hits
  const qInput = mkEl('library-q', 'input');
  qInput.value = '记账';
  const beforeSearch = requests.length;
  await P.librarySearchRun();
  const searchReq = requests.slice(beforeSearch).find((r) => r.method === 'GET' && r.url.includes('/api/novel/library/search'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-3 检索 = GET /novel/library/search（q 与 limit 来自界面），按服务端 mode/hits 渲染（语义 + 相关度）',
    !!searchReq && searchReq.url.includes('q=' + encodeURIComponent('记账')) && searchReq.url.includes('limit=20')
      && libHtml.includes('检索方式：语义') && libHtml.includes('相关度 87%')
      && libHtml.includes('潮汐会的记账规矩') && libHtml.includes('先记账，再谈情'),
    searchReq ? searchReq.url : 'no-get');
  qInput.value = '不存在的词';
  await P.librarySearchRun();
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-3b 没有命中时如实说明"语义与关键词都没找到"，并标出当前走的是关键词兜底',
    libHtml.includes('没有命中（语义与关键词都没找到）') && libHtml.includes('关键词兜底'),
    libHtml.includes('没有命中') ? 'empty-state' : 'no-empty');
  // 回车 = 点「检索」：键盘走 document 委托，只有 library-q 上的 Enter 才算
  qInput.value = '记账';
  const beforeEnter = requests.length;
  fireDocKeydown({ key: 'Enter', target: { id: 'global-search' } });
  fireDocKeydown({ key: 'Enter', isComposing: true, target: qInput }); // 输入法候选确认的回车：不算检索
  fireDocKeydown({ key: 'Enter', target: qInput });
  await new Promise((r) => setTimeout(r, 0));
  const enterReqs = requests.slice(beforeEnter).filter((r) => r.method === 'GET' && r.url.includes('/api/novel/library/search'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-3d 检索框回车 = 点「检索」（只在 library-q 上触发；结果按服务端返回渲染）',
    enterReqs.length === 1 && enterReqs[0].url.includes('q=' + encodeURIComponent('记账'))
      && libHtml.includes('检索方式：语义') && libHtml.includes('潮汐会的记账规矩'),
    'enterReqs=' + enterReqs.length);
  P.state.librarySearch = null;
  const beforeCat = requests.length;
  await P.librarySetCategory('风格');
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-3c 分类按钮来自服务端 summary.categories（含计数）；切到某类后列表只剩该类资料',
    libHtml.includes('data-action="library-category" data-category="设定"') && libHtml.includes('data-category="风格"')
      && libHtml.includes('全部分类')
      && libHtml.includes('短句范例') && !libHtml.includes('潮汐会的记账规矩')
      && !requests.slice(beforeCat).some((r) => ['POST', 'PUT', 'DELETE'].includes(r.method)),
    libHtml.includes('短句范例') ? 'filtered' : 'not-filtered');
  P.state.libraryCategory = '';
  await P.render();

  // 读原文：GET /novel/library/doc（按行窗口），翻页按钮走分派器
  const beforeRead = requests.length;
  await P.libraryViewDoc(41);
  const readReq = requests.slice(beforeRead).find((r) => r.method === 'GET' && r.url.includes('/api/novel/library/doc?'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-4 读原文 = GET /novel/library/doc（id/offset/limit 均为界面参数），服务端返回的正文真的渲染出来',
    !!readReq && readReq.url.includes('id=41') && readReq.url.includes('offset=0') && readReq.url.includes('limit=30')
      && libHtml.includes('读原文：潮汐会的记账规矩') && libHtml.includes('第 1 行：潮汐会的规矩')
      && libHtml.includes('data-offset="0" disabled') && libHtml.includes('data-offset="30" >'),
    readReq ? readReq.url : 'no-get');
  const beforePage = requests.length;
  await P.handleAction('library-doc-page', { dataset: { offset: '30' } });
  const pageReq = requests.slice(beforePage).find((r) => r.method === 'GET' && r.url.includes('/api/novel/library/doc?'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-5 分派 library-doc-page：用当前文档 id + 新 offset 再取一段；末段禁用「下一段」、可回退',
    !!pageReq && pageReq.url.includes('id=41') && pageReq.url.includes('offset=30')
      && libHtml.includes('data-offset="60" disabled') && libHtml.includes('data-offset="0" >')
      && (libraryStub.docReads[1] || {}).offset === 30 && (libraryStub.docReads[1] || {}).limit === 30,
    pageReq ? pageReq.url : 'no-get');
  await P.handleAction('library-doc-close', { dataset: {} });
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-5b 分派 library-doc-close：读原文卡收起（不残留）',
    P.state.libraryDoc === null && !libHtml.includes('读原文：潮汐会的记账规矩'));

  // 导入两段式：扫描预览（从不写入）→ 作者确认才写共享资料根
  const dirInput = mkEl('library-dir-input', 'input');
  dirInput.value = 'D:/写作资料';
  const docsBeforePlan = JSON.stringify(libraryStub.docs.map((d) => d.id).sort());
  const beforePlan = requests.length;
  await P.libraryPreviewImport();
  const planReq = requests.slice(beforePlan).find((r) => r.method === 'POST' && r.url.includes('/api/novel/library/import'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-6 「扫描预览」= POST /novel/library/import（绝不带 confirm、不写任何东西）',
    !!planReq && !planReq.url.includes('confirm') && JSON.parse(String(planReq.body)).dir === 'D:/写作资料'
      && JSON.stringify(libraryStub.docs.map((d) => d.id).sort()) === docsBeforePlan,
    planReq ? planReq.url : 'no-post');
  check('LIB-6b 预览渲染新增/更新/未变/跳过计数与跳过原因中文说明；「未变」条目不进待写入清单',
    libHtml.includes('<span class="chip">新增</span>') && libHtml.includes('<span class="chip">更新</span>')
      && libHtml.includes('新增 1') && libHtml.includes('更新 1') && libHtml.includes('未变 1') && libHtml.includes('跳过 1')
      && libHtml.includes('扩展名不在白名单') && libHtml.includes('确认导入 2 篇')
      && !libHtml.includes('旧笔记'),
    libHtml.includes('确认导入 2 篇') ? 'plan-rendered' : 'no-plan');
  dirInput.value = 'D:/另一个目录';
  const beforeBadConfirm = requests.length;
  await P.libraryConfirmImport();
  check('LIB-7 预览后目录被改 → 拒绝导入且不发确认请求（必须对新目录重新扫描）',
    P.state.libraryPlan !== null
      && !requests.slice(beforeBadConfirm).some((r) => r.method === 'POST' && r.url.includes('/import/confirm')),
    'plan=' + (P.state.libraryPlan ? 'kept' : 'lost'));
  dirInput.value = 'D:/写作资料/';
  const beforeConfirm = requests.length;
  await P.libraryConfirmImport();
  const confirmReq = requests.slice(beforeConfirm).find((r) => r.method === 'POST' && r.url.includes('/import/confirm'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-7b 「确认导入」先经作者确认框，再 POST /import/confirm；结果卡给出写入/未变/异步索引说明',
    confirmCalls === 1 && !!confirmReq && JSON.parse(String(confirmReq.body)).dir === 'D:/写作资料/'
      && libHtml.includes('已写入 2') && libHtml.includes('未变 1') && libHtml.includes('异步索引')
      && libraryStub.docs.length === 3,
    'confirmCalls=' + confirmCalls + ' docs=' + libraryStub.docs.length);

  // 开关：作者动作，PUT 按作品；界面状态以服务端回读为准
  const beforeToggle = requests.length;
  await P.handleAction('library-toggle', { dataset: { enabled: '1' } });
  const putReq = requests.slice(beforeToggle).find((r) => r.method === 'PUT' && r.url.includes('/api/novel/library/enabled'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-8 分派 library-toggle = PUT /novel/library/enabled（带 work_id），开启后以服务端回读显示「已开启」',
    !!putReq && JSON.parse(String(putReq.body)).work_id === 1 && JSON.parse(String(putReq.body)).enabled === true
      && libraryStub.enabled === true && libHtml.includes('已开启'),
    putReq ? String(putReq.body) : 'no-put');

  // 删除边界：默认只标记缺失；确认框取消则什么都不删；确认才带 confirm=1
  const beforeMark = requests.length;
  await P.libraryMarkMissing(42);
  const markReq = requests.slice(beforeMark).find((r) => r.method === 'DELETE' && r.url.includes('/api/novel/library/doc/42'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-9 「标记缺失」= DELETE 不带 confirm=1（记忆库文件与登记行都不删），列表随服务端状态刷新',
    !!markReq && !markReq.url.includes('confirm=1')
      && (libraryStub.docs.find((d) => d.id === 42) || {}).status === 'marked_missing'
      && !libHtml.includes('短句范例') && libHtml.includes('标记缺失 1'),
    markReq ? markReq.url : 'no-delete');
  sandbox.confirm = () => { confirmCalls += 1; return false; };
  const beforeAbort = requests.length;
  await P.libraryDeleteDoc(41);
  check('LIB-9b 「确认删除」点取消 → 不发删除请求（登记行与记忆库文件都不动）',
    confirmCalls === 2 && !requests.slice(beforeAbort).some((r) => r.method === 'DELETE'),
    'confirmCalls=' + confirmCalls);
  sandbox.confirm = () => { confirmCalls += 1; return true; };
  const beforeDel = requests.length;
  await P.handleAction('library-delete', { dataset: { id: '41' } });
  const delReq = requests.slice(beforeDel).find((r) => r.method === 'DELETE' && r.url.includes('/api/novel/library/doc/41'));
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-9c 分派 library-delete：确认后 DELETE 带 confirm=1，登记行随服务端回读消失',
    confirmCalls === 3 && !!delReq && delReq.url.includes('confirm=1')
      && !libraryStub.docs.some((d) => d.id === 41) && !libHtml.includes('潮汐会的记账规矩'),
    delReq ? delReq.url : 'no-delete');

  // 刷新：重取服务端状态（不是本地缓存回放）
  P.state.libraryLoaded = true; P.state.library = { ok: true, summary: {}, docs: [] };
  const beforeRefresh = requests.length;
  await P.handleAction('library-refresh', { dataset: {} });
  check('LIB-10 分派 library-refresh = 强制重取 GET /novel/library/status（刷新后以服务端最新状态渲染）',
    requests.slice(beforeRefresh).some((r) => r.method === 'GET' && r.url.includes('/api/novel/library/status'))
      && (((P.state.library || {}).docs) || []).length === libraryStub.docs.filter((d) => d.status === 'active').length,
    'docs=' + ((((P.state.library || {}).docs) || []).length));

  // 记忆库总闸关闭：如实说明能做什么、不能做什么（不假装能导入 / 删除）
  libraryStub.ov.disabled = true; P.state.libraryLoaded = false;
  await P.render();
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-11 记忆库总闸关闭时如实说明：可预览 / 关键词兜底，但确认导入与删除会被拒绝',
    libHtml.includes('记忆库总闸已关闭') && libHtml.includes('确认导入与删除会被拒绝'));
  libraryStub.ov.disabled = false;

  // 旧服务端（没有该接口）：如实显示不可用，不假装有资料库、不抛错
  P.state.library = null; P.state.libraryLoaded = true;
  await P.render();
  libHtml = String(containers['#content'].innerHTML);
  check('LIB-11b 旧服务端不提供该接口时如实提示重启，而不是空列表 / 报错',
    libHtml.includes('当前服务端不提供该接口') && libHtml.includes('重启 Novel Studio 后可用'));

  registered.delete('#library-q');
  registered.delete('#library-dir-input');
  sandbox.confirm = savedConfirm;
  Object.assign(P.state, savedLibState);
  libraryStub.enabled = savedLibStub.enabled;
  libraryStub.ov = savedLibStub.ov;
  libraryStub.docs = savedLibStub.docs;
  libraryStub.docReads = savedLibStub.docReads;
}
// --- R08 长正文：目标正文不再被 slice，分段处理必须有覆盖证明 ---
{
  const savedR08State = {
    longTextSettings: P.state.longTextSettings, longTextRunner: P.state.longTextRunner,
    longTextCancel: P.state.longTextCancel, longTextJobIds: P.state.longTextJobIds
  };
  const savedR08Store = sandbox.localStorage.getItem('ns_long_text_run');
  const fnBody = (name) => {
    const m = src.match(new RegExp('function ' + name + '\\([^)]*\\)[\\s\\S]*?\\n}'));
    return m ? m[0] : '';
  };
  const targets = ['buildAIPolishMessages', 'buildAIExpandMessages', 'buildAIReviewPrompt', 'buildAIRevisionPrompt', 'buildAIRevisionPatchPrompt'];
  check('58n 五个目标正文入口都不再 slice(0, 6000/12000)', targets.every((n) => fnBody(n) && !/slice\(0,\s*(6000|12000)\)/.test(fnBody(n))),
    targets.filter((n) => !fnBody(n) || /slice\(0,\s*(6000|12000)\)/.test(fnBody(n))).join(','));
  check('58o 邻接段被显式标成 context-only（不许改、不许回吐）',
    fnBody('buildAIPolishMessages').includes('context-only')
    && P.longTextContextBlock({ context_before: '上文一句', context_after: null }).includes('禁止修改'));
  check('58p 长正文分段模块已加载（与 index.html 的脚本顺序一致）',
    !!P.longTextEngine() && P.longTextEngine().VERSION === '1.0.0' && P.longTextEngine() === sandbox.NovelLongText);

  const r08Chapter = Array.from({ length: 24 }, (_, i) => `第${i + 1}段：他推开门，雨点砸在台阶上。` + '这是一句用来凑长度的测试文本。'.repeat(4)).join('\n\n');
  // 分段阈值用例（58q/58r）：预算刻意压到 1000，让 24 段的长章节必须分段。
  P.state.longTextSettings = { request_chars: 1000, output_reserve_chars: 400, protocol_chars: 100, max_segment_chars: 600, min_segment_chars: 100 };
  const planShort = P.longTextPlanFor('polish', '短正文一段。', {});
  const planLong = P.longTextPlanFor('polish', r08Chapter, {});
  check('58q 短正文走单请求、超限正文自动分段（按最终序列化请求判定）',
    planShort.mode === 'single' && planLong.mode === 'segmented' && planLong.segments.length > 3,
    `${planShort.mode}/${planLong.mode}/${planLong.segments.length}`);
  const ids1 = planLong.segments.map((x) => x.segment_id).join(',');
  const ids2 = P.longTextPlanFor('polish', r08Chapter, {}).segments.map((x) => x.segment_id).join(',');
  check('58r 片号由内容 hash 得出且稳定（不含随前文漂移的字符 offset）', ids1 === ids2 && /seg-[0-9a-f]{10}/.test(ids1));
  const segMsg = P.buildAIPolishMessages(planLong.segments[1].target.text, '更口语化', { segment: planLong.segments[1], context: '作品背景' });
  check('58s 单片消息含该片全文与片号，邻接段带 context-only 围栏',
    segMsg[1].content.includes(planLong.segments[1].target.text) && segMsg[1].content.includes(planLong.segments[1].segment_id)
    && segMsg[1].content.includes('context-only') && segMsg[1].content.includes('禁止修改'));

  // 端到端（注入确定性 runner，不打电话）：跑完整章 → 覆盖清单通过 → 合并
  const calls = [];
  P.state.longTextRunner = async ({ segment }) => { calls.push(segment.segment_id); return segment.target.text + '（分段处理）'; };
  const run = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 107, currentText: () => r08Chapter });
  check('58t 分段跑完整章：每片恰好一次、覆盖清单通过、可合并',
    run.mode === 'segmented' && calls.length === planLong.segments.length && new Set(calls).size === calls.length
    && run.manifest.ok === true && typeof run.merged === 'string' && run.merged.split('（分段处理）').length - 1 === planLong.segments.length,
    `calls=${calls.length}/${planLong.segments.length} ok=${run.manifest && run.manifest.ok}`);
  check('58u 状态摘要含原文档位/片数/覆盖结论（UI 显示处理到哪儿）',
    run.statusHtml.includes('原文版本') && run.statusHtml.includes('覆盖') && run.statusHtml.includes('结论') && run.statusHtml.includes(String(planLong.segments.length)));

  // 部分失败：不合并、失败片点名；续跑只补失败片
  const calls2 = [];
  let failOnce = true;
  P.state.longTextRunner = async ({ segment }) => {
    calls2.push(segment.segment_id);
    if (segment.segment_id === planLong.segments[2].segment_id && failOnce) { failOnce = false; throw new Error('模拟网络失败'); }
    return segment.target.text + '（分段处理）';
  };
  const runFail = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 108, currentText: () => r08Chapter });
  check('58v 单片刻失败 → 不合并（merged=null），失败片可见并可点名',
    runFail.merged === null && runFail.resume.rerun.includes(planLong.segments[2].segment_id) && runFail.statusHtml.includes('失败'));
  const callsBefore = calls2.length;
  const runResume = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 108, currentText: () => r08Chapter });
  check('58w 续跑只补失败片（已成功且源版本一致的片不重复调用）',
    calls2.length === callsBefore + 1 && calls2[calls2.length - 1] === planLong.segments[2].segment_id
    && runResume.manifest.ok === true && runResume.merged !== null);

  // 越界拒绝
  P.state.longTextRunner = async ({ segment }) => (segment.context_before ? segment.context_before : segment.target.text + '（改）');
  const runCtx = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 109, currentText: () => r08Chapter });
  check('58x 模型回吐邻接段 → 判越界（violation）且拒绝合并', runCtx.merged === null && runCtx.manifest.violations.length >= 1);

  // 源版本在处理中被作者改动
  P.state.longTextRunner = async ({ segment }) => segment.target.text + '（改）';
  const runStale = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 110, currentText: () => r08Chapter + '\n\n作者又加了一段。' });
  check('58y 处理中源正文被改动 → 候选过期（stale）且拒绝合并', runStale.merged === null && runStale.manifest.stale === true && runStale.statusHtml.includes('过期'));

  // 分段审稿：报告合并后每条问题带片号
  P.state.longTextRunner = async ({ segment }) => JSON.stringify({ summary: `第${segment.ordinal}片总评`, issues: [{ text: '节奏偏慢' }], strengths: [{ text: '对白自然' }] });
  const runReview = await P.longTextRunTask('review', { text: r08Chapter, chapterId: 111, currentText: () => r08Chapter });
  check('58z 分段审稿：报告按片合并、每条问题带片号，形态与单请求一致',
    runReview.mode === 'segmented' && !!runReview.report && runReview.report.issues.length === planLong.segments.length
    && typeof runReview.report.issues[0] === 'string' && runReview.report.issues[0].includes(planLong.segments[0].segment_id));

  // 取消：片间生效、不产生可合并结果
  let cancelCalls = 0;
  P.state.longTextRunner = async ({ segment }) => { cancelCalls += 1; if (cancelCalls === 2) P.longTextCancelRun(); return segment.target.text + '（改）'; };
  const runCancel = await P.longTextRunTask('polish', { text: r08Chapter, instruction: '', chapterId: 112, currentText: () => r08Chapter });
  check('58aa 取消在片间生效：不再继续调用，且不产生可合并结果', runCancel.cancelled === true && runCancel.merged === null && cancelCalls === 2);

  // 状态摘要必须转义
  const escHtml = P.longTextStatusHtml({ plan: planLong, results: [], manifest: { ok: false, segments: [], unresolved: ['<script>alert(1)</script>'] } });
  check('58ab 状态摘要按 HTML 转义（正文/模型文本不会变成脚本）', escHtml.includes('&lt;script&gt;') && !escHtml.includes('<script>'));
  check('58ac 分段模块缺失时硬失败，拒绝用截断方式处理整章',
    /长正文分段模块未加载/.test(src) && /拒绝用截断方式处理整章/.test(src));

  // 单请求路径（不超限，不分段）：修稿解析不得依赖 segment；三类"调用方自己跑单请求"的任务
  // 不得在模块内先跑一遍再让调用方跑第二遍（同一份钱花两次）。
  const revBase = '雨点敲在窗上。陈默数着第七次雷声。';
  // 2026-10-10（《修复.md》E01-D）：新修稿作业是 **v2**，legacy 载荷按格式不兼容拒绝；
  // 旧断言用的是 `{patches:[{anchor,revised}]}` 形态，那正是新任务不再接受的输入。
  // 同时（E01-A/B）问题描述里必须带**逐字引用**，否则 Host 编译不出授权跨度、不会发起付费调用。
  const revIssue = '补动作：在「陈默数着第七次雷声。」之后补一笔';
  const revSnap = P.revisionSnapshotFor(revBase, null);
  const revSpan = sandbox.NovelRevisionPatch.buildSpans(revBase, { sentences: true })
    .find((s) => s.text === '陈默数着第七次雷声。');
  const revJSON = JSON.stringify({
    schema_version: 2, snapshot_id: revSnap.snapshot_id, base_hash: revSnap.body_hash,
    patches: [{
      patch_id: 'p1', group_id: 'p1', issue_ids: ['1'], span_id: revSpan.span_id, op: 'replace',
      original: '陈默数着第七次雷声。', replacement: '陈默数着第七次雷声。他按住口袋里的芯片。',
    }],
    dispositions: [{ issue_id: '1', status: 'patched', reason: '补一笔动作' }],
  });
  let revParseErr = null; let revParsed = null;
  try { revParsed = P.longTextKindMeta('revision_patch', { text: revBase, issues: [revIssue] }).parse(null, revJSON); }
  catch (e) { revParseErr = e; }
  check('58ad 修稿单请求路径可直接解析补丁（解析不得要求 segment）',
    !revParseErr && !!revParsed && revParsed.extra && revParsed.extra.applied === 1 && String(revParsed.output).includes('他按住口袋里的芯片'),
    revParseErr ? String(revParseErr.message) : JSON.stringify(revParsed && revParsed.extra));
  // E01-D：新作业收到 legacy 载荷 → 格式不兼容（不落进"anchor 包含即替换整段"的旧路径）
  let revLegacyErr = null;
  try { P.longTextKindMeta('revision_patch', { text: revBase, issues: [revIssue] }).parse(null, JSON.stringify({ patches: [{ issue: 1, anchor: revBase, revised: revBase + '补。' }] })); }
  catch (e) { revLegacyErr = e; }
  check('58ad2 新修稿作业（v2）不接受 legacy 自动应用（旧格式只作为独立兼容通道可读）',
    !!revLegacyErr && sandbox.NovelRevisionPatch.decodePatchOutput(JSON.stringify({ patches: [{ anchor: '甲。', revised: '乙。' }] })).ok === true,
    revLegacyErr ? String(revLegacyErr.message).slice(0, 60) : 'no-error');

  const singleCalls = [];
  P.state.longTextRunner = async ({ segment, kind }) => { singleCalls.push(kind + ':' + (segment ? segment.segment_id : 'single')); return '模块内单请求结果'; };
  // ⚠️ 单请求归属用例（58ae/58af）必须先把预算抬回默认量级：审稿提示词自身已长到 ≈1400 字符
  //（buildAIReviewPrompt 内联了写作纪律与反 AI 腔清单），而上面为 58q 压到的 1000 字符可用额度
  // 会让 17 字的短正文也判成"必须分段"——那两个用例测的是**归属**（谁来跑这一次模型），
  // 不是分段阈值。2026-10-02 复核：沿用旧值 1500 时 58ae/58af 必然失败。
  P.state.longTextSettings = { request_chars: 8000, output_reserve_chars: 400, protocol_chars: 100, max_segment_chars: 600, min_segment_chars: 100 };
  let singleRev = null; let singleReview = null; let singleErr = null;
  try {
    singleRev = await P.longTextRunTask('revision_patch', { text: revBase, chapterId: 113, issues: ['补动作'], currentText: () => revBase, singleRunByCaller: true });
    singleReview = await P.longTextRunTask('review', { text: revBase, chapterId: 113, currentText: () => revBase, singleRunByCaller: true });
  } catch (e) { singleErr = e; }
  check('58ae 单请求路径交回调用方执行：模块内不再预跑一次模型（避免一次任务双倍计费）',
    !singleErr && !!singleRev && !!singleReview && singleRev.mode === 'single' && singleReview.mode === 'single' && singleCalls.length === 0 && singleRev.merged === null && singleReview.merged === null,
    singleErr ? String(singleErr.message) : 'calls=' + singleCalls.length);
  const singlePolish = await P.longTextRunTask('polish', { text: '短正文。', instruction: '', chapterId: 114, currentText: () => '短正文。' });
  check('58af 其它任务（润色）单请求路径行为不变：模块内执行并返回结果',
    singlePolish.mode === 'single' && singlePolish.merged === '模块内单请求结果' && singleCalls.length === 1);

  P.state.longTextSettings = savedR08State.longTextSettings;
  P.state.longTextRunner = savedR08State.longTextRunner;
  P.state.longTextCancel = savedR08State.longTextCancel;
  P.state.longTextJobIds = savedR08State.longTextJobIds;
  if (savedR08Store === null) sandbox.localStorage.removeItem('ns_long_text_run'); else sandbox.localStorage.setItem('ns_long_text_run', savedR08Store);
}

check('59 未知帮助 key 不产生空气泡', P.tooltipHtmlFor({ classList: { contains: () => false }, dataset: { help: 'nope' } }) === '');
check('60 词条链接没有缓存时不产生空气泡', P.tooltipHtmlFor({ classList: { contains: (c) => c === 'term-link' }, dataset: { termId: '999999' } }) === '');

// --- 6) 服务端还在跑旧代码时，界面必须说人话（这次真实踩到过：404 "API not found"） ---
// 症状：页面文件来自磁盘（新版），进程是重启前启动的（旧代码）→ 新接口一律 404。
// 新手看到 "API not found" 只会以为软件坏了；它其实只有一个动作：重启服务。
stub.stale = true;
await P.loadEnvTools();
await P.loadOpenVikingStatus();
check('61 旧服务端时清单给出可执行的提示（而不是 API not found）', String(containers['#tools-list'].innerHTML).includes('重启') && !String(containers['#tools-list'].innerHTML).includes('API not found'), String(containers['#tools-list'].innerHTML).slice(0, 70));
check('62 OpenViking 卡同样翻译成可执行提示', String(containers['#ov-status'].innerHTML).includes('重启'));
check('63 页面顶部出现版本不一致横幅', containers['#stale-banner'].hidden === false && String(containers['#stale-banner'].innerHTML).includes('重启'));
stub.stale = false;
await P.loadEnvTools();
await P.loadOpenVikingStatus();
check('64 服务端恢复正常后横幅自动消失', containers['#stale-banner'].hidden === true && String(containers['#tools-list'].innerHTML).includes('Node.js'));

// --- 7) 审稿路径的 HTML→纯文本：必须保留段落（用户点「查看上次审稿」真实报过 plainText is not defined） ---
{
  const el = (tag, children) => ({ nodeType: 1, tagName: tag, childNodes: children });
  const tx = (v) => ({ nodeType: 3, nodeValue: v });
  const p = (v) => el('P', [tx(v)]);

  const two = P.htmlNodeToText(el('DIV', [p('第一段'), p('第二段')]));
  check('65 段落之间保留空行（差异比对据此分段）', two === '第一段\n\n第二段', JSON.stringify(two));
  check('66 该文本能被 diffParagraphs 切成多段', P.diffParagraphs(two, two).length >= 2, `tokens=${P.diffParagraphs(two, two).length}`);
  check('67 行内 <br> 只断一行、不制造新段落', P.htmlNodeToText(el('DIV', [el('P', [tx('上'), el('BR', []), tx('下')])])) === '上\n下');
  check('68 块内多余空白折叠、首尾去空', P.htmlNodeToText(el('DIV', [el('P', [tx('  前   后  ')])])) === '前 后');
  check('69 script/style 内容不进正文', P.htmlNodeToText(el('DIV', [el('SCRIPT', [tx('alert(1)')]), el('STYLE', [tx('p{}')]), p('正文')])) === '正文');
  check('70 空输入给空串，不制造假正文', P.htmlNodeToText(null) === '' && P.editorPlainText('') === '');
  check('71 解析器不可用时原样返回（而不是静默交空白给 AI）', P.editorPlainText('<p>x</p>', () => null) === '<p>x</p>');
  check('72 走完整解析路径（注入解析器）', P.editorPlainText('<p>甲</p><p>乙</p>', () => ({ querySelector: () => el('DIV', [p('甲'), p('乙')]) })) === '甲\n\n乙');

  // 用户真实路径：点「查看」打开上次审稿，不能抛错，报告要真的渲染出来
  P.state.chapterReview = { chapter_id: 1, parsed: true, report: { summary: '总评', issues: ['问题一'], strengths: ['优点一'] } };
  let reviewErr = '';
  try { await P.openLastReview(); } catch (e) { reviewErr = e.message; }
  check('73 打开「上次审稿」不再抛错', reviewErr === '', reviewErr);
  check('74 审稿报告真的渲染进了弹窗', String(containers['#modal-root'].innerHTML).includes('AI 审稿报告') && String(containers['#modal-root'].innerHTML).includes('总评'));
}

// --- 9) 修稿改为"只改被勾选的问题段"：补丁解析 + 逐段写回（①） ---
// 背景：整章重写要让模型把 5000+ 字原样吐一遍（2026-09-18 实测一条修稿 8 分 25 秒仍在生成）。
// 补丁式把它降到几百字。代价是引入"定位"，所以这里把三条底线钉死：
// 能解析、只改命中的段、**定位不到必须进 unresolved（可见）**。
{
  const article = ['第一段：陈默走进雨里。', '第二段：他摸到一枚芯片。', '第三段：芯片开口说话。'].join('\n\n');
  const strict = JSON.stringify({
    patches: [
      { issue: 1, anchor: '第二段：他摸到一枚芯片。', revised: '第二段：他在积水中摸到一枚发烫的芯片。' },
      { issue: 2, anchor: '第三段：芯片开口说话。', revised: '第三段：芯片忽然开口，声音像旧收音机。' }
    ]
  });
  const parsed = P.parseRevisionPatches(strict);
  check('77 严格 JSON 补丁可解析', Array.isArray(parsed) && parsed.length === 2, `patches=${parsed && parsed.length}`);
  const applied = P.applyRevisionPatches(article, parsed);
  check('78 只改命中的段落，未涉及的段落一字不动', applied.text.includes('第一段：陈默走进雨里。') && applied.text.includes('发烫的芯片') && applied.applied.length === 2);
  check('79 段落仍以空行分隔（差异预览按 \\n{2,} 分段）', applied.text.split(/\n{2,}/).length === 3, JSON.stringify(applied.text.split(/\n{2,}/).length));
  check('80 该结果能被 diffParagraphs 正确切成 3 段', P.diffParagraphs(article, applied.text).length >= 3, `tokens=${P.diffParagraphs(article, applied.text).length}`);

  // 畸形引号：与审稿报告同一类瑕疵（模型在字符串值末尾多吐一个引号）——必须仍能抢救
  const broken = '{"patches":[{"issue":1,"anchor":"第二段：他摸到一枚芯片。","revised":"第二段：他在积水中摸到芯片。”"},{"issue":2,"anchor":"第三段：芯片开口说话。","revised":"第三段：芯片开口了。"}]}';
  // ⚠️ 诚实标注（第四轮重审 + 独立复核）：这条载荷**是合法的严格 JSON**（值里的 `”` 只是普通字符），
  // 所以 81/82 测的是"值里带全角引号不影响解析"，**不是**抢救路径——
  // 独立复核质疑"删掉抢救代码 81/82 仍绿"，成立；抢救层的覆盖见下面 80c/80d（新增）。
  // 前提断言把这件事钉住：载荷若变成非严格 JSON，这里会立刻报警提示改标注。
  let strictOk = true;
  try { JSON.parse(broken); } catch { strictOk = false; }
  check('80b 前提：这条载荷是合法严格 JSON（故 81/82 只覆盖"全角引号"，不覆盖抢救）', strictOk === true);
  const salvaged = P.parseRevisionPatches(broken);
  check('81 值里带全角引号（”）仍能正常解析', Array.isArray(salvaged) && salvaged.length === 2, `patches=${salvaged && salvaged.length}`);
  check('82 该结果里的 anchor 仍可用于定位', !!salvaged && P.applyRevisionPatches(article, salvaged).applied.length === 2);

  // 第三层：抢救分支。载荷里的裸引号（值中间的引号）会让"修引号重试"也失败 ——
  // 这正是真实模型会吐出的形态（对话里的引号没转义）。前两层都失败才会走到这里。
  const brokenSalvage = '{"patches":[{"issue":1,"anchor":"第二段：他摸到一枚芯片。","revised":"第二段：他说"芯片"两个字。"},{"issue":2,"anchor":"第三段：芯片开口说话。","revised":"第三段：芯片开口了。"}]}';
  check('80c 前提：这条载荷连"修引号重试"都救不回（才会落到抢救分支）',
    P.extractJSONFromText(brokenSalvage) === null);
  const salvagedDeep = P.parseRevisionPatches(brokenSalvage);
  check('80d 抢救分支真的能从裸引号里取出 anchor/revised（删掉它这组必红）',
    Array.isArray(salvagedDeep) && salvagedDeep.length === 2
    && P.applyRevisionPatches(article, salvagedDeep).applied.length === 2,
    `patches=${salvagedDeep && salvagedDeep.length}`);

  // 定位不到 / 内容为空：必须进 unresolved，绝不静默丢弃
  const miss = P.applyRevisionPatches(article, [{ issue: 3, anchor: '第四段：这段在正文里根本不存在。', revised: '第四段：改后。' }]);
  check('83 定位不到的改动进 unresolved 且不改正文', miss.applied.length === 0 && miss.unresolved.length === 1 && miss.text === article, JSON.stringify(miss.unresolved[0] && miss.unresolved[0].reason));
  const emptyRevised = P.applyRevisionPatches(article, [{ issue: 4, anchor: '第一段：陈默走进雨里。', revised: '   ' }]);
  check('84 改后内容为空的补丁被拒并说明原因', emptyRevised.applied.length === 0 && /revised/.test(emptyRevised.unresolved[0].reason), emptyRevised.unresolved[0].reason);
  // 模糊退让只对足够长的 anchor 生效（避免误改）。真实场景：模型漏抄了段末句号。
  const longPara = '第二段：他摸到一枚芯片，指尖被烫得一缩。';
  const fuzzyArticle = ['第一段：陈默走进雨里。', longPara, '第三段：芯片开口说话。'].join('\n\n');
  const fuzzy = P.applyRevisionPatches(fuzzyArticle, [{ issue: 5, anchor: '他摸到一枚芯片，指尖被烫得一缩', revised: '第二段：他摸到两枚芯片，指尖被烫得一缩。' }]);
  check('85 长 anchor 允许"包含"式退让命中（模型漏抄尾标点）', fuzzy.applied.length === 1 && fuzzy.text.includes('两枚芯片'), `applied=${fuzzy.applied.length}`);
  const tooShort = P.applyRevisionPatches(article, [{ issue: 6, anchor: '芯片', revised: '晶片' }]);
  check('86 过短的 anchor 不参与模糊匹配（防误改）', tooShort.applied.length === 0 && tooShort.unresolved.length === 1);

  // 统一入口：ok / 回退 / 空补丁
  const okOut = P.tryApplyRevisionOutput(strict, article);
  check('87 tryApplyRevisionOutput：补丁可用时返回 ok', !!okOut && okOut.ok === true && okOut.applied.length === 2);
  check('88 解析不出补丁时返回 null（调用方回退整章重写）', P.tryApplyRevisionOutput('这不是 JSON', article) === null);
  // ⚠️ 2026-09-27 规格修正（R02.3）：空补丁是**合法的"无修改"**，不是解析失败。
  //    旧行为（返回 null → 调用方回退整章重写）会让一次"没有要改的"任务再花一次钱，
  //    还可能把整章改坏。现在的语义：ok + noop + 原文原样返回，调用方据此收尾。
  check('89 空补丁清单 = 合法"无修改"（ok+noop，不回退整章重写）', (() => {
    const r = P.tryApplyRevisionOutput('{"patches":[]}', article);
    return !!r && r.ok === true && r.noop === true && r.text === article && r.applied.length === 0 && r.unresolved.length === 0;
  })());
  // ⚠️ 2026-10-08 规格变更（《叙事性专项修复》E01／§6.6）：`ok=false` 仍然表示"这批补丁不可用"，
  //    但**调用方不再据此回退整章重写**（那是付费且无门禁的整章覆盖）。断言保持不变，
  //    "不回退"由下面 94s 那组接线断言（refineByChecklist 里已没有 buildAIRevisionPrompt）负责。
  check('90 补丁都定位不到时 ok=false（调用方不得据此整章重写，见 94s）', (() => { const r = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ anchor: '不存在的段落。', revised: 'x' }] }), article); return !!r && r.ok === false && r.unresolved.length === 1; })());

  // R02.3（2026-09-27）：唯一性与重叠必须显式失败，不能静默改错段/吞补丁。
  const dupArticle = ['相同的话。', '第二段：别的。', '相同的话。'].join('\n\n');
  const dup = P.applyRevisionPatches(dupArticle, [{ issue: 1, anchor: '相同的话。', revised: '改后。' }]);
  check('90a 重复 anchor（逐字相同出现两段）拒绝改动并说明', dup.applied.length === 0 && dup.unresolved.length === 1 && /重复 anchor/.test(dup.unresolved[0].reason) && dup.text === dupArticle, JSON.stringify(dup.unresolved[0] && dup.unresolved[0].reason));
  const ambArticle = ['甲：他摸到一枚芯片，指尖一缩。', '乙：他摸到一枚芯片，指尖一缩，然后又缩了一下。'].join('\n\n');
  const amb = P.applyRevisionPatches(ambArticle, [{ issue: 2, anchor: '他摸到一枚芯片，指尖一缩', revised: '他摸到两枚芯片。' }]);
  check('90b 包含型 anchor 命中多段时拒绝（非唯一）', amb.applied.length === 0 && /非唯一/.test(amb.unresolved[0].reason), JSON.stringify(amb.unresolved[0] && amb.unresolved[0].reason));
  const overlap = P.applyRevisionPatches(article, [
    { issue: 1, anchor: '第一段：陈默走进雨里。', revised: '第一段：改甲。' },
    { issue: 2, anchor: '第一段：陈默走进雨里。', revised: '第一段：改乙。' },
  ]);
  check('90c 重叠补丁（同段两条）显式拒绝第二条、保留第一条', overlap.applied.length === 1 && overlap.unresolved.length === 1 && /重叠/.test(overlap.unresolved[0].reason) && overlap.text.includes('改甲。') && !overlap.text.includes('改乙。'), JSON.stringify(overlap.unresolved[0] && overlap.unresolved[0].reason));

  // 提示词契约：必须要求 JSON 补丁、只改相关跨度、span 与原句逐字
  // ⚠️ 2026-10-08 规格变更（E01／§6.4）：下发协议从"anchor/revised"改成 v2
  //    （span_id + op + original + replacement）。旧字段名不再出现在新提示词里，
  //    旧字段仍由解析器的兼容分支接收（见 80c/80d 的抢救断言）。
  const prompt = P.buildAIRevisionPatchPrompt(article, ['问题一', '问题二']);
  check('91 补丁提示词含 JSON 契约与协议 v2 字段（span_id/op/original/replacement）',
    prompt.includes('"patches"') && prompt.includes('span_id') && prompt.includes('"op"')
    && prompt.includes('original') && prompt.includes('replacement') && prompt.includes('"schema_version":2'));
  check('92 补丁提示词明确"只修相关跨度、其余不要输出"', /只修改/.test(prompt) && /不要输出/.test(prompt));
  check('93 补丁提示词带上确认清单', prompt.includes('1. 问题一') && prompt.includes('2. 问题二'));
  check('94 整章重写提示词仍保留（兜底路径）', P.buildAIRevisionPrompt(article, ['问题一']).includes('完整正文'));
}
// --- 9b) Safe Editing：修稿安全门禁（第三批）---
// 背景（《Novel-Studio 修稿前后问题整合与 Safe-Editing 修改方案》§3/§14）：补丁式修稿只校验
// "能不能定位"，不校验"该不该应用"，于是修稿器会把后文赖以成立的结构桥删掉——
// 删掉王磊递面包 → 面包凭空出现；删掉首次人物主体 → 后面的"她"没有先行语；
// 删掉"大屏切到海澜市" → 读者不知道在看现场还是屏幕；为一个轻度时间疑问顺手新增整套 B 区支线。
// 门禁只做一件事：**命中的那一条补丁不进差异稿**，同批其余补丁照旧应用（逐条粒度）。
{
  const K = sandbox.NovelPatchSafety;
  check('94a 安全门禁模块随页面加载（UMD 纯函数模块，与 long-text.js 同序、先于 app.js）',
    !!K && typeof K.gatePatches === 'function' && K.VERSION === '1.1.0', K ? K.VERSION : 'missing');

  // Test 1（§14）：把"王磊递面包"的那一句删掉 → 后文面包凭空出现 → REJECT object_provenance
  // ⚠️ 补丁契约的可表达形态是"anchor → 改好后的段落"，整段删除（revised 为空）由既有护栏拒绝
  //（见 84「改后内容为空」），所以这里用真实形态：段落里**少了递面包那一句**。
  const breadBase = ['王磊把面包递给岳宸炎，一个字没说。', '岳宸炎吃面包。'].join('\n\n');
  const breadOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '王磊把面包递给岳宸炎，一个字没说。', revised: '岳宸炎接过来。' }] }), breadBase, {});
  check('94b 删除物件来源（递面包那一句）被门禁拦下，正文保持原样',
    !!breadOut && breadOut.ok === true && breadOut.allBlocked === true && breadOut.applied.length === 0 && breadOut.text === breadBase,
    JSON.stringify({ ok: breadOut && breadOut.ok, allBlocked: breadOut && breadOut.allBlocked, applied: breadOut && breadOut.applied.length }));
  check('94c 拦截码是 object_provenance，原因可读（含被删词面与后文证据）', (() => {
    const b = (breadOut && breadOut.blocked) || [];
    return b.length === 1 && b[0].code === 'object_provenance' && /面包/.test(b[0].reason);
  })(), JSON.stringify(((breadOut && breadOut.blocked) || []).map((b) => b.code)));
  // 同一处的"整段删除"形态（revised 为空）也必须被识别为物件来源断裂
  const breadWhole = P.patchSafetyGate(breadBase, [{ issue: 1, anchor: '王磊把面包递给岳宸炎，一个字没说。', revised: '' }], {});
  check('94c2 整段删除形态（revised 为空）同样按物件来源断裂拦下',
    breadWhole.blocked.length === 1 && breadWhole.blocked[0].code === 'object_provenance',
    JSON.stringify(breadWhole.blocked.map((b) => b.code)));

  // Test 2（§14）：删场景锚点 → scene_anchor；删首次人物介绍 → reference_anchor
  const liveBase = ['大屏切到海澜市。', '一个女生从通道走出来。', '她走到检测台前。'].join('\n\n');
  const sceneOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '大屏切到海澜市。', revised: '' }] }), liveBase, {});
  check('94d 删除场景锚点（大屏切到海澜市）被拦下：scene_anchor',
    !!sceneOut && sceneOut.blocked.length === 1 && sceneOut.blocked[0].code === 'scene_anchor',
    JSON.stringify(((sceneOut && sceneOut.blocked) || []).map((b) => b.code)));
  const subjectOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '一个女生从通道走出来。', revised: '' }] }), liveBase, {});
  check('94e 删除首次人物主体（一个女生）被拦下：reference_anchor',
    !!subjectOut && subjectOut.blocked.length === 1 && subjectOut.blocked[0].code === 'reference_anchor',
    JSON.stringify(((subjectOut && subjectOut.blocked) || []).map((b) => b.code)));

  // Test 3（§14）：轻度时间疑问却新增多个剧情事实 → story_fact（Level 3 禁止自动应用）
  const queueBase = ['傍晚的检测台前排着队。', '岳宸炎握着号单。'].join('\n\n');
  const queueOut = P.tryApplyRevisionOutput(JSON.stringify({
    patches: [{ issue: 1, anchor: '傍晚的检测台前排着队。', revised: '傍晚的检测台前排着队。少队的人把 B区 的号单发错，岳宸炎误入 B区 排了半小时，被人赶回来重新排号。' }],
  }), queueBase, {});
  check('94f 新增正式事实（B区 + 整段新增剧情）被拦下：story_fact',
    !!queueOut && queueOut.blocked.length === 1 && queueOut.blocked[0].code === 'story_fact',
    JSON.stringify((queueOut && queueOut.blocked[0] && queueOut.blocked[0].signals) || []));

  // Test 4（§14）：删多余光效比喻 → ALLOW，edit_scope = wording（纯表达压缩）
  const gradeBase = ['李拓的名字后面跟着 A级 两个字，金红色的光柱打下来，横幅都发白了。', '他站在大厅中央。'].join('\n\n');
  const gradeGate = P.patchSafetyGate(gradeBase, [{ issue: 1, anchor: '李拓的名字后面跟着 A级 两个字，金红色的光柱打下来，横幅都发白了。', revised: '李拓的名字后面跟着 A级 两个字。' }], {});
  check('94g 删多余光效（纯表达压缩）放行，且分级为 wording（Level 1）',
    gradeGate.blocked.length === 0 && gradeGate.allowed.length === 1 && gradeGate.allowedMeta[0].scope === 'wording',
    JSON.stringify({ blocked: gradeGate.blocked.length, scope: gradeGate.allowedMeta[0] && gradeGate.allowedMeta[0].scope }));

  // Test 5（§14）：删"他坐着等系统下一句"（前文已充分表现等待）→ ALLOW
  const endBase = ['他坐着等系统下一句。窗外没有动静。', '他坐在床边没动。', '系统没有响。'].join('\n\n');
  const endOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '他坐着等系统下一句。窗外没有动静。', revised: '窗外没有动静。' }] }), endBase, {});
  check('94h 删除章尾冗余总结放行（代词仍有先行语、后文不依赖该句）',
    !!endOut && endOut.ok === true && endOut.applied.length === 1 && !endOut.allBlocked && endOut.blocked.length === 0,
    JSON.stringify({ applied: endOut && endOut.applied.length, blocked: endOut && endOut.blocked.length }));

  // 阴性对照（零误报优先）：正常压缩同功能描写不该被拦
  const denseBase = ['大厅里很亮，灯很亮，地板也很亮，亮得他眯起眼。', '他走进去。', '他站住了。'].join('\n\n');
  const denseOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '大厅里很亮，灯很亮，地板也很亮，亮得他眯起眼。', revised: '大厅里亮得他眯起眼。' }] }), denseBase, {});
  check('94i 阴性对照：压缩同功能描写不被拦（零误报）', !!denseOut && denseOut.blocked.length === 0 && denseOut.applied.length === 1);
  // 阴性对照：人物已在前文引入，把本段的名字换成代词不该判成"指代断裂"
  const namedBase = ['王磊站在门口。', '王磊把耳机摘下来，把线绕在手上。', '他看了看岳宸炎。', '岳宸炎点头。'].join('\n\n');
  const namedChars = { characters: ['王磊', '岳宸炎'] };
  const namedOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '王磊把耳机摘下来，把线绕在手上。', revised: '他把耳机摘下来，把线绕在手上。' }] }), namedBase, namedChars);
  check('94j 阴性对照：先行语仍在前文（王磊）时放行，不误判指代断裂',
    !!namedOut && namedOut.blocked.length === 0 && namedOut.applied.length === 1,
    JSON.stringify(((namedOut && namedOut.blocked) || []).map((b) => b.code)));

  // 逐条粒度：同批里一条该拦、一条该放 —— 拦的进 blocked，放的照旧应用（§17 两条要求同时成立）
  const mixedOut = P.tryApplyRevisionOutput(JSON.stringify({
    patches: [
      { issue: 1, anchor: '王磊把面包递给岳宸炎，一个字没说。', revised: '岳宸炎接过来。' },
      { issue: 2, anchor: '岳宸炎吃面包。', revised: '岳宸炎咬了一口。' },
    ],
  }), breadBase, {});
  check('94k 逐条粒度：只拦命中的那一条，同批其余补丁照旧应用',
    !!mixedOut && mixedOut.ok === true && mixedOut.blocked.length === 1 && mixedOut.applied.length === 1 && mixedOut.text.includes('咬了一口'),
    JSON.stringify({ blocked: mixedOut && mixedOut.blocked.length, applied: mixedOut && mixedOut.applied.length }));

  // Diff-aware 修后核验（§12/§17）：补丁路径之外（整章重写）也要能发现断裂
  const verify = K.verifyPatchedText(breadBase, '岳宸炎吃面包。');
  check('94l 修后核验能发现整章重写造成的物件断裂（object_provenance）',
    verify.findings.some((f) => f.code === 'object_provenance' && /面包/.test(f.reason)),
    JSON.stringify(verify.findings.map((f) => f.code)));
  check('94m 修后核验不误报：原文原样当新文时零断裂', K.verifyPatchedText(breadBase, breadBase).findings.length === 0);

  // protected_content（§13）：作者指定的保护句被改写 → 拦；逐字保留 → 放行
  const protectBase = ['“我信A级存在。没说你。”他说。', '岳宸炎没接话。'].join('\n\n');
  const protectOpts = { protectedContent: ['我信A级存在。没说你。'] };
  const protectOut = P.tryApplyRevisionOutput(JSON.stringify({ patches: [{ issue: 1, anchor: '“我信A级存在。没说你。”他说。', revised: '他说他相信A级存在。' }] }), protectBase, protectOpts);
  check('94n 命中保护句的改写被拦下：protected_content',
    !!protectOut && protectOut.blocked.length === 1 && protectOut.blocked[0].code === 'protected_content',
    JSON.stringify(((protectOut && protectOut.blocked) || []).map((b) => b.code)));
  const protectKeep = P.patchSafetyGate(protectBase, [{ issue: 1, anchor: '“我信A级存在。没说你。”他说。', revised: '“我信A级存在。没说你。”他把杯子放下。' }], protectOpts);
  check('94o 保护句原样保留时不算命中（逐字子串判据，零误报）', protectKeep.blocked.length === 0 && protectKeep.allowed.length === 1);

  // 失败姿态：门禁模块不可用时 **fail-closed**（2026-10-12，0731 增补方案 P0-C）。
  // 旧行为是"放行但明示 safety_unavailable"——问题是"放行"意味着候选文本被真的形成，
  // 保护恰好在门禁失灵的那一刻消失。现在不产出可应用候选，并把每条补丁连同原因列出来。
  const savedEngine = sandbox.NovelPatchSafety;
  try {
    sandbox.NovelPatchSafety = undefined;
    const noEngine = P.patchSafetyGate(breadBase, [{ issue: 1, anchor: '王磊把面包递给岳宸炎，一个字没说。', revised: '岳宸炎接过来。' }], {});
    check('94p 门禁不可用时 fail-closed：不放行任何补丁但明示 safety_unavailable（不静默降级）',
      noEngine.allowed.length === 0 && noEngine.blocked.length === 1
      && noEngine.blocked[0].code === 'safety_unavailable'
      && noEngine.findings.some((f) => f.code === 'safety_unavailable'),
      JSON.stringify({ allowed: noEngine.allowed.length, blocked: noEngine.blocked.map((b) => b.code) }));
  } finally { sandbox.NovelPatchSafety = savedEngine; }

  // 接线：差异预览必须把"未自动应用"的补丁与原因显示给作者（而不是静默吞掉）
  containers['#modal-root'].innerHTML = '';
  P.showReviewDiff(breadBase, breadBase, { applied: 0, chapterId: 1, blocked: (breadOut && breadOut.blocked) || [], findings: [] });
  const diffHtml = String(containers['#modal-root'].innerHTML);
  check('94q 差异预览出现「安全门禁」分区并逐条说明未自动应用的原因',
    diffHtml.includes('安全门禁') && diffHtml.includes('未自动应用') && /面包/.test(diffHtml),
    diffHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
  check('94r 门禁零命中时不渲染安全分区（不制造噪音）', P.patchSafetyNotesHtml([], []) === '');
  P.closeModal();
}

// --- 9c) E01 接线：《叙事性专项修复》局部补丁协议 v2（2026-10-08）-----------------
// 覆盖 P06/P10/P13 的**应用层**面（模块级判定在 tests/narrative-repair/01-patch-protocol.test.mjs）：
//   · 新协议真的被下发（span_id + op + original + replacement），跨度目录里带稳定 span_id；
//   · 精确跨度替换：只授权长段里的一句 → 只改这一句；
//   · 协议 schema 错误与 stale 都被**如实拒绝**，且原文一个字符不动；
//   · 失败不再自动扩大为整章重写（静态：调用方里没有整章重写分支；动态：只有作者动作才发整章请求）。
{
  const RP = sandbox.NovelRevisionPatch;
  check('94s 补丁协议 v2 模块随页面加载（index.html 顺序先于 app.js）',
    !!RP && typeof RP.VERSION === 'string' && RP.VERSION.startsWith('2.') && P.revisionPatchEngine() === RP,
    RP ? RP.VERSION : 'missing');

  const longPara = '第一句写了很多东西，其中提到了雨、伞和鞋子，还有一整段别的内容。';
  const v2Article = [longPara, '第二段：他站着没动。'].join('\n\n');
  const snap = P.revisionSnapshotFor(v2Article, 107);
  const sentSpan = RP.buildSpans(v2Article, { sentences: true }).find((x) => x.kind === 'sentence');
  const v2Payload = JSON.stringify({
    schema_version: 2, snapshot_id: snap.snapshot_id, base_hash: snap.body_hash,
    patches: [{ patch_id: 'p1', group_id: 'p1', issue_ids: [1], span_id: sentSpan.span_id, op: 'replace', original: sentSpan.text, replacement: '第一句很短。' }],
    dispositions: [{ issue_id: '1', status: 'patched', reason: '删重复' }],
  });
  const applied = P.tryApplyRevisionOutput(v2Payload, v2Article, {}, { snapshot: snap, chapterId: 107, selectedIssueIds: ['1'] });
  check('94t 精确跨度替换：只授权长段里的一句时只改这一句（其余逐字不变）',
    !!applied && applied.ok === true && applied.applied.length === 1 && applied.text === v2Article.replace(sentSpan.text, '第一句很短。'),
    applied ? JSON.stringify(applied.text) : 'null');
  check('94u 应用层把"已改/未完成/被拦下"分开报（覆盖率可解释）',
    !!applied && Array.isArray(applied.coverage) && applied.coverage.length === 1 && applied.coverage[0].status === 'patched');

  // 协议 schema 错误：坏元素丢光**不能**变成"合法无修改"
  const schemaBad = P.tryApplyRevisionOutput('{"patches":[{}]}', v2Article, {}, { chapterId: 107 });
  check('94v patches:[{}] → schema_error（不是 noop 成功），且原文不动',
    !!schemaBad && schemaBad.ok === false && schemaBad.error_code === 'schema_error' && schemaBad.text === v2Article,
    JSON.stringify({ ok: schemaBad && schemaBad.ok, code: schemaBad && schemaBad.error_code }));

  // stale：补丁针对旧快照，正文已经变了 → 拒绝，且**不覆盖**新稿
  const edited = v2Article.replace('第二段', '第二段（作者刚改过）');
  const staleOut = P.tryApplyRevisionOutput(v2Payload, edited, {}, { snapshot: P.revisionSnapshotFor(edited, 107), chapterId: 107, selectedIssueIds: ['1'] });
  check('94w 源稿变化后旧补丁按 stale 拒绝，不覆盖作者新稿',
    !!staleOut && staleOut.ok === false && staleOut.error_code === 'stale' && staleOut.text === edited,
    JSON.stringify({ ok: staleOut && staleOut.ok, code: staleOut && staleOut.error_code }));

  // 整章重写只能由作者动作触发：调用方里不再有失败回退分支
  const refineBody = (src.match(/async function refineByChecklist\(\)[\s\S]*?\n}\n/) || [''])[0];
  check('94x refineByChecklist 里不再出现"解析失败就整章重写"的回退分支',
    refineBody.length > 0 && !refineBody.includes('buildAIRevisionPrompt') && refineBody.includes('showRevisionUnresolved'),
    `len=${refineBody.length}`);
  check('94y 整章重写被拆成独立函数，且只被显式动作调用',
    /async function refineByFullRewrite\(/.test(src) && /state\.pendingLongTextAltRetry = \(\) => refineByFullRewrite\(/.test(src));

  // 失败弹窗：两个出口都是作者动作，不静默不扩大
  containers['#modal-root'].innerHTML = '';
  P.state.pendingLongTextRetry = null; P.state.pendingLongTextAltRetry = null;
  P.showRevisionUnresolved({ article: v2Article, chapterId: 107 }, { issues: ['问题一'] }, ['问题一'], '补丁协议未通过校验（schema_error）');
  const failHtml = String(containers['#modal-root'].innerHTML);
  check('94z 修稿失败时给作者显式选择（重试补丁 / 整章重写），而不是自动改写整章',
    failHtml.includes('正文未被改动') && failHtml.includes('重试补丁修稿') && failHtml.includes('整章重写')
    && typeof P.state.pendingLongTextRetry === 'function' && typeof P.state.pendingLongTextAltRetry === 'function',
    failHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 120));
  P.state.pendingLongTextRetry = null; P.state.pendingLongTextAltRetry = null;
  P.closeModal();

  // 提示词：跨度目录（span_id｜原文）必须下发，否则模型无法证明改动落在授权范围内。
  // 2026-10-11（S04-1）：该断言原先**不传 plan**、依赖"未传 plan → 整章目录"的宽松默认。
  // 现在默认严格，所以这里改为按**两种真实用法**分别钉住，原来的意图（目录必须下发、
  // 且 id 与原句成对出现）一条都没少：
  //   · 有计划（生产路径）→ 目录按热点收窄，且不得出现第二套 span_id；
  //   · 无计划（历史宽松语义）→ 必须**显式** opt-in 才恢复。
  // 2026-10-11（S04-1）：该断言原先**不传 plan**、依赖"未传 plan → 整章目录"的宽松默认。
  // 现在默认严格（见 S04-1a/S04-1b/94A2），因此这里**显式** opt-in 以保留原意：
  // "没有计划热点时也要把 span_id｜逐字原文 目录下发，模型才能自证改动落在授权范围内"。
  const v2Plan = P.revisionPlanFor(v2Article, ['重复解释'], { snapshot: snap, chapterId: 107 });
  const v2Prompt = P.buildAIRevisionPatchPrompt(v2Article, ['重复解释'], {
    snapshot: snap, chapterId: 107, plan: v2Plan, allowCatalogueWithoutPlan: true,
  });
  check('94A 修稿提示词下发授权跨度目录（span_id｜逐字原文）',
    /p1｜/.test(v2Prompt) && /p1s1｜/.test(v2Prompt) && v2Prompt.includes('original 必须与授权跨度'),
    v2Prompt.slice(v2Prompt.indexOf('【授权跨度'), v2Prompt.indexOf('【授权跨度') + 60));
  const v2PromptLoose = P.buildAIRevisionPatchPrompt(v2Article, ['重复解释'], { snapshot: snap, chapterId: 107, allowCatalogueWithoutPlan: true });
  check('94A2（S04-1）"未传 plan → 整章目录"不再是默认；显式 opt-in 才恢复旧语义',
    !P.buildAIRevisionPatchPrompt(v2Article, ['重复解释'], { snapshot: snap, chapterId: 107 }).includes('因此给整章跨度')
    && v2PromptLoose.includes('因此给整章跨度'),
    JSON.stringify({ defaultLoose: P.buildAIRevisionPatchPrompt(v2Article, ['重复解释'], { snapshot: snap, chapterId: 107 }).includes('因此给整章跨度') }));
}

// --- 9d) E02 接线：阶段化（提示词口径 + 真实路由输入）-------------------------
// 覆盖 §5.1/§5.2 的三条可验证要求：
//   · 审稿轮把同一份纪律当**判据**用（诊断口径 + 反证），不当重写授权；
//   · 生成/修稿轮各自带上真实阶段，且阶段进了**客户端 key 与请求 URL**（否则阶段白加）；
//   · 审计摘要能证明诊断规则没有流入生成阶段。
{
  // ① 审稿轮：诊断口径（不是另一份纪律，而是同一份纪律 + 判据说明）
  const review = P.buildAIReviewPrompt('正文');
  check('94B 审稿提示词带诊断口径（判据 / 不许输出改写稿 / 要给反证）',
    review.includes('【本轮是审稿/诊断，不是重写】') && review.includes('不要输出改写后的正文')
    && review.includes('反证') && review.includes('放 deferred')
    && review.includes(P.WRITING_DISCIPLINE),
    review.slice(review.indexOf('【本轮是审稿/诊断'), review.indexOf('【本轮是审稿/诊断') + 40));
  // 同一份纪律仍在（不为了阶段化把生成纪律从审稿轮里删掉）
  check('94C 审稿轮仍带完整写作纪律（阶段化 = 换口径，不是删规则）',
    P.WRITING_DISCIPLINE.includes('不要为了证明读者已经理解的事实') && review.includes('【写作纪律（务必遵守）】'));
  // ② 生成轮不带诊断口径（诊断口径只属于审稿轮）
  const prose = P.buildAIWritingProsePrompt('需求', { scene_goal: '开场' }, 2000);
  check('94D 生成轮不带审稿口径（诊断规则不回流进生成提示词）',
    !prose.includes('【本轮是审稿/诊断，不是重写】') && prose.includes(P.WRITING_DISCIPLINE));
  // ③ 审计摘要：draft 一条诊断都没有，verify_style 才有
  const auditDraft = P.writingStageAudit('draft');
  const auditVerify = P.writingStageAudit('verify_style');
  check('94E 阶段审计摘要证明诊断规则没有流入生成阶段',
    !('diagnostic' in auditDraft.counts_by_type) && auditDraft.diagnostic_excluded.length > 0
    && (auditVerify.counts_by_type.diagnostic || 0) > 0
    && auditDraft.rule_ids.length > 0 && auditDraft.policy_version === P.WRITING_POLICY_FALLBACK_VERSION,
    JSON.stringify({ draft: auditDraft.counts_by_type, verify: auditVerify.counts_by_type }));
  // ④ 蓝图：身体动作不再是每个情节点的必填项（E02 的"从通用必填清单改为按事件必要性"）
  const bp = P.buildAIWritingBlueprintPrompt('续写', [], 2000, true);
  check('94F 蓝图情节点不再把"身体动作"列为每点必填',
    !/每个一行：地点、出场人物、身体动作/.test(bp)
    && /身体动作只在确实发生或构成关键因果时写/.test(bp));
  // ⑤ 真实路由输入：阶段真的进了请求 URL（走 loadAIContext 的实际拼装）
  const savedCtx = P.state.aiContext;
  const savedChapterId107 = P.state.currentChapterId;
  const savedWorkId107 = P.state.workId;
  const stageUrls = [];
  const grabStage = () => {
    for (const r of requests) {
      if (r.url.includes('/ai_context') || r.url.includes('/novel/context')) stageUrls.push(r.url);
    }
  };
  try {
    requests.length = 0;
    P.state.currentChapterId = 107;
    P.state.workId = 1;
    P.state.aiContext = { assembled: '【装配结果】正文' };
    await P.loadAIContext({ stage: 'verify_style' });
    grabStage();
    await P.loadAIContext({ stage: 'nonsense' });
    grabStage();
  } catch (_) { /* 桩环境不保证网络路径全通；下面的断言只看是否发出过带 stage 的请求 */ }
  P.state.aiContext = savedCtx;
  // 状态必须成对还原：这个块改了"当前章/作品"，后续断言的前置条件不能被它悄悄改掉。
  P.state.currentChapterId = savedChapterId107;
  P.state.workId = savedWorkId107;
  check('94G 阶段通过真实请求 URL 下发（白名单外的一律不加）',
    stageUrls.some((u) => /[?&]stage=verify_style(&|$)/.test(u))
    && !stageUrls.some((u) => /stage=nonsense/.test(u)),
    JSON.stringify(stageUrls.map((u) => u.slice(u.indexOf('?'), u.indexOf('?') + 120))));
}

// --- 9e) 2026-10-09 审查修复的**应用层**回归（每条都先复现旧行为）-----------------
// 覆盖：协议模块缺失时的归因与前置拒绝 / 覆盖表渲染 / 空补丁时的处置呈现 /
//      "失败不整章重写"的**运行时**证据 + §6.6 的一次仅格式重试。
{
  const RP9e = sandbox.NovelRevisionPatch;
  const article = '第一段：陈默走进雨里。\n\n第二段：他站着没动。';
  const snap9e = P.revisionSnapshotFor(article, 107);
  const v2Payload9e = JSON.stringify({
    schema_version: 2, snapshot_id: snap9e.snapshot_id, base_hash: snap9e.body_hash,
    patches: [{ patch_id: 'p1', group_id: 'p1', issue_ids: [1], span_id: 'p2', op: 'replace', original: '第二段：他站着没动。', replacement: '第二段：他把伞收了。' }],
  });

  // 94H：协议模块缺失 → 明确结论码（旧行为：判成 parse_error，弹"模型没输出可用的补丁 JSON"）
  const savedEngine9e = sandbox.NovelRevisionPatch;
  const savedPending9e = P.state.pendingReview;
  const savedRunning9e = P.state.aiTaskRunning;
  const savedLt9e = P.state.longTextSettings;
  try {
    sandbox.NovelRevisionPatch = undefined;
    const d = P.parseRevisionPatchesDetailed(v2Payload9e);
    check('94H 协议模块缺失时给出可读结论码（不把原因错写成"模型没输出 JSON"）',
      d.ok === false && d.error_code === 'schema_unavailable' && /模块未加载/.test(String((d.errors && d.errors[0] || {}).message || '')),
      JSON.stringify({ ok: d.ok, code: d.error_code }));
    requests.length = 0;
    containers['#toast-root'].innerHTML = '';
    P.state.aiTaskRunning = false;
    P.state.pendingReview = { info: { article, chapterId: 107, baseChapterFingerprint: null }, review: { issues: ['问题一'] }, confirmedOverride: ['问题一'] };
    await P.refineByChecklist();
    const posts = requests.filter((r) => r.method === 'POST' && r.url.includes('harness/run'));
    const toastBox = containers['#toast-root'];
    const toastsText = (toastBox.children || []).map((c) => String(c.textContent || '')).join(' ｜ ');
    check('94H2 协议模块缺失时在**付费之前**拒绝（0 次 AI 请求 + 明确文案）',
      posts.length === 0 && toastsText.includes('协议模块未加载'),
      JSON.stringify({ posts: posts.length, toast: toastsText.slice(0, 80) }));
  } finally {
    sandbox.NovelRevisionPatch = savedEngine9e;
    P.state.pendingReview = savedPending9e;
    P.state.aiTaskRunning = savedRunning9e;
    P.state.longTextSettings = savedLt9e;
  }
  check('94H3 进程内引用仍然指向已恢复的模块（前后一致）', P.revisionPatchEngine() === RP9e && !!sandbox.NovelRevisionPatch);

  // 94I：覆盖表渲染（此前 coverage 传进去被静默忽略 → 作者看不到"哪个问题改了/哪个没改"）
  containers['#modal-root'].innerHTML = '';
  P.showReviewDiff(article, article.replace('第二段：他站着没动。', '第二段：他把伞收了。'), {
    checklist: 2, applied: 1, chapterId: 107,
    coverage: [
      { issue_id: '1', status: 'patched', reason: '删掉重复解释' },
      { issue_id: '2', status: 'deferred', reason: '证据不足，保留原文' },
    ],
  });
  const covHtml = String(containers['#modal-root'].innerHTML);
  check('94I 差异预览渲染问题覆盖表（每个已选问题的处置可见，含未改的那个）',
    covHtml.includes('问题覆盖') && covHtml.includes('已改（候选里）') && covHtml.includes('待核验（证据不足）')
    && covHtml.includes('证据不足，保留原文'),
    covHtml.includes('问题覆盖') ? 'ok' : covHtml.replace(/<[^>]*>/g, ' ').slice(0, 80));
  check('94I2 没有覆盖数据时不渲染空表（不制造噪音）', P.revisionCoverageHtml([]) === '');
  P.closeModal();

  // 94J：空补丁但模型给了 blocked/deferred → 必须展示处置，而不是转述成"没有需要改动"
  containers['#modal-root'].innerHTML = '';
  P.showRevisionDispositions('模型对 2 个问题给出了"不自动改"的处置（未改动正文）', [
    { issue_id: '1', status: 'blocked', reason: '缺少后文上下文' },
    { issue_id: '2', status: 'keep', reason: '承担辨识度的对白' },
  ]);
  const dispHtml = String(containers['#modal-root'].innerHTML);
  check('94J 空补丁时把 blocked/keep 的处置与理由摊给作者（不谎称"不需要改"）',
    dispHtml.includes('被拦下/无法应用') && dispHtml.includes('保留（模型说明无需改）')
    && dispHtml.includes('缺少后文上下文') && dispHtml.includes('没有需要展示的文本差异'),
    dispHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 100));
  P.closeModal();

  // 94K：**运行时**证明"失败不整章重写"，并顺手钉住"至多一次仅格式重试"
  requests.length = 0;
  const savedPending9k = P.state.pendingReview;
  const savedRunning9k = P.state.aiTaskRunning;
  const savedLt9k = P.state.longTextSettings;
  const savedRetry9k = P.state.pendingLongTextRetry;
  const savedAlt9k = P.state.pendingLongTextAltRetry;
  try {
    P.state.aiTaskRunning = false;
    P.state.longTextSettings = { request_chars: 200000, output_reserve_chars: 1000, protocol_chars: 100, max_segment_chars: 120000, min_segment_chars: 100 };
    // 2026-10-10（《修复.md》E01-A/B、E02）：问题描述里带**逐字引用**（Host 才能编译出授权跨度），
    // 勾选的是报告里的**第 2 条**（confirmedIdsOverride 固化稳定编号）——
    // 旧写法只勾第 2 条却把编号写成 1，重试时更会被重新编号成 1，事后对不回原审稿（K5）。
    P.state.pendingReview = {
      info: { article, chapterId: 107, baseChapterFingerprint: null },
      review: { issues: ['问题一', '把「第二段：他站着没动。」改掉'] },
      confirmedOverride: ['把「第二段：他站着没动。」改掉'],
      confirmedIdsOverride: ['2'],
    };
    await P.refineByChecklist();
  } catch (_) { /* 桩不提供真实模型：这里只观察"发了什么请求" */ }
  const posts9k = requests.filter((r) => r.method === 'POST' && r.url.includes('harness/run'));
  const askedFullRewrite = posts9k.some((r) => String(r.body || '').includes('完整正文'));
  check('94K 修稿失败不产生整章重写请求（运行时证据，非源码正则）',
    posts9k.length > 0 && askedFullRewrite === false,
    JSON.stringify({ posts: posts9k.length, fullRewriteAsked: askedFullRewrite }));
  check('94K2 §6.6 的格式失败只做**一次**仅格式重试（同一授权范围，不叠成无限调用）',
    posts9k.length === 2 && String(posts9k[1].body || '').includes('上一次响应未通过输出格式验证')
    && String(posts9k[1].body || '').includes('不要扩大编辑范围'),
    JSON.stringify({ posts: posts9k.length }));
  check('94K3 失败后给作者的是**显式选择**（重试补丁 / 整章重写），不是自动改写',
    typeof P.state.pendingLongTextRetry === 'function' && typeof P.state.pendingLongTextAltRetry === 'function'
    && String(containers['#modal-root'].innerHTML).includes('正文未被改动'));
  // E03：发起修稿前，本次勾选必须写成**独立的选择记录**（快照 + 两个 hash + 勾选集合）
  const selReq = requests.find((r) => r.method === 'PUT' && r.url.includes('/novel/revision/selection'));
  const selBody = selReq ? String(selReq.body || '') : '';
  check('94K4 E03：修稿前写独立选择记录（含勾选集合 / 快照 / selection_hash / 章节）',
    !!selReq && /"selected_issue_ids":\["2"\]/.test(selBody)
    && /"base_hash"/.test(selBody) && /"selection_hash"/.test(selBody)
    && /"snapshot_id"/.test(selBody) && /"chapter_id":107/.test(selBody),
    selBody.slice(0, 200));
  check('94K5 选择记录用**稳定编号**（只勾第 2 条就记 "2"，不按当前勾选顺序重编成 1）',
    /"selected_issue_ids":\["2"\]/.test(selBody) && !/"selected_issue_ids":\["1"\]/.test(selBody));
  P.state.pendingPendingReview = undefined;
  P.state.pendingReview = savedPending9k;
  P.state.aiTaskRunning = savedRunning9k;
  P.state.longTextSettings = savedLt9k;
  P.state.pendingLongTextRetry = savedRetry9k;
  P.state.pendingLongTextAltRetry = savedAlt9k;
  P.closeModal();
}

// --- 9f) E05 接线：局部编辑计划把"整章跨度目录"收窄到热点 -----------------------
{
  const article = '第一段：陈默走进雨里。\n\n第二段：他站着没动。\n\n第三段：雨还在下。';
  const snap = P.revisionSnapshotFor(article, 108);
  const plan = P.revisionPlanFor(article, ['把「第二段：他站着没动。」改成他收了伞'], { snapshot: snap, chapterId: 108 });
  check('94L 计划把问题描述里的引号片段定位成**片段级**授权跨度',
    !!plan && plan.hotspots.length === 1 && plan.hotspots[0].original === '第二段：他站着没动。'
    && plan.hotspots[0].span.end - plan.hotspots[0].span.start === '第二段：他站着没动。'.length,
    JSON.stringify(plan && plan.hotspots.map((h) => h.original)));
  const planPrompt = P.buildAIRevisionPatchPrompt(article, ['把「第二段：他站着没动。」改成他收了伞'], { snapshot: snap, chapterId: 108, plan });
  // 2026-10-10（E01-B 续，现场事故）：计划在手时**不再下发带 span_id 的原生目录** ——
  // 同一处文字出现两套 id（计划登记的跨度 vs 原生 `p1s1`）正是现场 5/5 判 out_of_scope、
  // 正文一个字没动的根源。现在目录降级为**不含 id 的只读上下文块**；
  // "只列热点所在段落"的收窄判据改为对该块内部断言（整章正文仍在【待修正文】里，不能用全文判断）。
  const ctxBlock = planPrompt.slice(planPrompt.indexOf('【相关段落'), planPrompt.indexOf('【待修正文】'));
  check('94L2 有计划时只下一套跨度：只读上下文块收窄到热点段落，且不再出现原生 span_id 目录',
    planPrompt.includes('【本次授权范围') && planPrompt.includes('【相关段落（只读上下文')
    && ctxBlock.includes('第二段：他站着没动。') && !ctxBlock.includes('第一段：陈默走进雨里。')
    && !planPrompt.includes('【授权跨度（span_id'),
    ctxBlock.replace(/\s+/g, ' ').slice(0, 90));
  check('94L3（E01-A）定位不到 → needs_scope；计划在手时**不**退回整章目录（旧退位分支已删除）',
    (() => {
      const p2 = P.revisionPlanFor(article, ['后半段读起来有点 AI 感'], { snapshot: snap, chapterId: 108 });
      const prompt2 = P.buildAIRevisionPatchPrompt(article, ['后半段读起来有点 AI 感'], { snapshot: snap, chapterId: 108, plan: p2 });
      return p2.unlocated_hotspots.length === 1 && p2.coverage[0].status === 'needs_scope'
        && p2.scope_incomplete === true
        && !prompt2.includes('【授权跨度（span_id')
        && prompt2.includes('【本次没有任何被授权的可编辑跨度】');
    })());
  check('94L4 计划是干跑：不含候选正文、不写盘（dry_run）',
    !!plan && plan.dry_run === true && plan.writes_to_disk === false && !('candidate_text' in plan));
}

// --- 9g) E06 接线：设置开关 + 可解释报告 + 单处撤销 -----------------------------
{
  const article = '第一段：陈默走进雨里。\n\n第二段：他站着没动。';
  const at = (s) => ({ start: article.indexOf(s), end: article.indexOf(s) + s.length });
  const p1 = '第一段：陈默走进雨里。';
  const p2 = '第二段：他站着没动。';
  const patches = [
    { issue: 1, op: 'replace', anchor: p1, revised: '第一段：陈默撑着伞走进雨里。', ...at(p1) },
    { issue: 2, op: 'replace', anchor: p2, revised: '第二段：他把伞收了。', ...at(p2) },
  ];
  const coverage = [
    { issue_id: '1', status: 'patched', reason: '去掉重复的雨景交代' },
    { issue_id: '2', status: 'patched', reason: '收紧动作交代' },
  ];

  // ① 审稿报告弹窗里的两个可选授权（默认关闭 + 会持久化）
  sandbox.localStorage.setItem('ns_revision_allow_condense', '0');
  sandbox.localStorage.setItem('ns_revision_protect_selection', '0');
  containers['#modal-root'].innerHTML = '';
  P.showReviewReport({ summary: '总评', issues: ['问题一'], strengths: [], deferred: [] });
  const reportHtml = String(containers['#modal-root'].innerHTML);
  check('94M 审稿报告带两个可选授权开关（默认关闭；只影响这次修稿）',
    reportHtml.includes('data-revision-opt="condense"') && reportHtml.includes('data-revision-opt="protect"')
    && !/data-revision-opt="condense"[^>]*checked/.test(reportHtml)
    && reportHtml.includes('不改变生成行为'),
    reportHtml.includes('data-revision-opt') ? 'ok' : 'missing');
  P.closeModal();

  // ② 可解释报告：逐条改动（问题 ID / 前 / 后 / 理由 / 撤销入口）+ 校验状态 + 相对结论
  containers['#modal-root'].innerHTML = '';
  P.showReviewDiff(article, article.replace(p1, '第一段：陈默撑着伞走进雨里。'), {
    chapterId: 108, applied: 1, patches, coverage,
    verification: {
      safety_blocked: false, verified: true, unresolved: [], findings: [],
      comparison: P.revisionPlanEngine().comparisonVerdict({ metricDelta: -6, diffRead: true }),
    },
  });
  const diffHtml = String(containers['#modal-root'].innerHTML);
  check('94N 预览给出逐条改动：问题 ID / 改动前后 / 理由 / 「撤销这一处」入口',
    diffHtml.includes('本次改动') && diffHtml.includes('data-action="diff-drop-issue"')
    && diffHtml.includes('撤销这一处') && diffHtml.includes('理由：') && diffHtml.includes('去掉重复'),
    'len=' + diffHtml.length);
  check('94O 预览给出校验状态（不让"未核验"看起来像"已验证"）',
    diffHtml.includes('校验状态') && diffHtml.includes('已验证（组合核验通过）'));
  check('94P 相对结论只给"相对"观察并要求作者确认（不把指标变化写成质量结论）',
    diffHtml.includes('相对结论') && /相对/.test(diffHtml) && /作者确认/.test(diffHtml)
    && !/本次改善|质量提升|已提升质量|改善完成/.test(diffHtml));  check('94P2 未读 diff 时不给改善结论（守卫可达）',
    P.revisionPlanEngine().comparisonVerdict({ metricDelta: -9, diffRead: false }).verdict === 'needs_diff_review'
    && String(P.revisionPlanEngine().comparisonVerdict({ metricDelta: -9, diffRead: false }).reason).includes('diff'));

  // ③ 单处撤销：真的用"原稿 + 其余补丁"重建候选，并在同一预览里刷新
  // ⚠️ toast 是 appendChild 的（innerHTML 清不掉旧节点），这里清 children。
  containers['#toast-root'].children.length = 0;
  await P.handleAction('diff-drop-issue', { dataset: { issue: '1' } }, {});
  const afterHtml = String(containers['#modal-root'].innerHTML);
  const toastText = (containers['#toast-root'].children || []).map((c) => String(c.textContent || '')).join('｜');
  check('94Q 撤销一处后重建候选：被撤销的那处不再出现在候选里',
    afterHtml.includes('已按你的撤销重建候选')
    && !/#1<\/b> · 替换/.test(afterHtml)
    && /#2<\/b> · 替换/.test(afterHtml)
    && afterHtml.includes('已从候选里去掉'),
    JSON.stringify({
      notice: afterHtml.includes('已按你的撤销重建候选'),
      issue1: /#1<\/b> · 替换/.test(afterHtml),
      issue2: /#2<\/b> · 替换/.test(afterHtml),
      dropped: afterHtml.includes('已从候选里去掉'),
      toast: toastText.slice(0, 80),
    }));
  check('94Q2 撤销后该问题在覆盖表里标成 dropped（处置可解释）',
    afterHtml.includes('撤销') && afterHtml.includes('已从候选里去掉') && afterHtml.includes('问题覆盖'));
  P.closeModal();
  P.state.pendingReviewDiff = null;
}

// --- 9h) E06 对照视图：模型诊断 / 人工复判 / 结构指标（比例受样本量守卫约束）--------
{
  const data = {
    ok: true, chapter_id: 108,
    model: {
      reviews: 2,
      latest: { id: 9, status: 'parsed', structure: 'review_v2', issues: 3, findings: 2, findings_rejected: 1, deferred: 1 },
      report_shapes: [{ id: 9, confirmed: 2, ignored: 1 }],
    },
    human: { reviews_with_checklist: 1, confirmed: 2, ignored: 1, selections: 2, latest_selection: { id: 4, created_at: '2026-10-09T00:00:00.000Z' } },
    structure: { paragraphs: 88, chars: 4200, dialogue_ratio: 0.12, narrative_candidates: 9, insufficient_data: 0 },
    sample_inputs: { reviews: 2, runs: 2 },
  };
  const html = P.revisionComparisonHtml(data);
  check('94R 对照视图并列三类证据（模型/人工/结构），不把结构指标当质量结论',
    html.includes('模型诊断') && html.includes('人工复判') && html.includes('结构指标')
    && html.includes('88 段 / 4200 字') && html.includes('不判"好不好"'),
    'len=' + html.length);
  check('94R2 样本不足时明确标注"不得据此判断趋势"，且不出现改善类结论',
    html.includes('样本不足') && html.includes('不得据此判断趋势') && !/本次改善|质量已提升|已提升质量/.test(html));
  const rich = P.revisionComparisonHtml({ ...data, sample_inputs: { reviews: 3, runs: 4 }, structure: { paragraphs: 88, chars: 4200, dialogue_ratio: 0.12, narrative_candidates: 9, insufficient_data: 0 } });
  check('94R3 样本够时也只说"相对观察"，不宣告质量结论',
    rich.includes('相对观察') && !/本次改善|质量已提升|已提升质量/.test(rich) && rich.includes('必须先看实际差异'));
  check('94R4 结构化结论与拒收条数分开展示（引用没通过核验的要看得见）',
    html.includes('2 条通过引用核验') && html.includes('1 条被拒收'));
  // 入口：从审稿报告能打开对照（请求真的带上了 chapter_id）
  requests.length = 0;
  containers['#modal-root'].innerHTML = '';
  P.showReviewReport({ summary: '总评', issues: ['问题一'], strengths: [], deferred: [] });
  check('94R5 审稿报告里给出「模型/人工/结构对照」入口（带章节号）',
    String(containers['#modal-root'].innerHTML).includes('data-action="review-compare"')
    && String(containers['#modal-root'].innerHTML).includes('data-chapter='));
  P.closeModal();
  await P.handleAction('review-compare', { dataset: { chapter: '108' } }, {});
  const cmpReq = requests.find((r) => r.url.includes('/novel/revision/comparison'));
  check('94R6 打开对照时按章请求数据（不是拿当前章硬套）',
    !!cmpReq && /chapter_id=108/.test(cmpReq.url), cmpReq ? cmpReq.url : 'no request');
  P.closeModal();
}

// --- 10) 写作路径提速（S1/S2/S3）：纪律内联、截断回退、空回复重试 ---
{
  // S1：蓝图提示词必须带上内联的写作纪律（直连通道没有插件人设）
  const bp = P.buildAIWritingBlueprintPrompt('续写本章', [], 2000, true);
  check('95 蓝图提示词内联了写作纪律（直连没有插件人设）', bp.includes('【写作纪律（务必遵守）】') && bp.includes('已按预算截断'), bp.length + ' 字');
  check('96 纪律常量本身含"不要编造与既有设定冲突的内容"', /不要编造与既有设定冲突/.test(P.WRITING_DISCIPLINE));
  check('96b 蓝图专用那条（references）只出现在蓝图提示词里', bp.includes('references') );

  // E02（2026-10-09）：**直连通道的成文提示词**必须仍带明确事实限制，且**不含**诊断判据/逐项评分任务。
  // 为什么在这一层验：「生成阶段不做自评」是 E02 的通过条件，而它只在拼到最终提示词后才算数——
  // 只验规则模块（模块级已另有用例）会漏掉"提示词里其实没带/带错了阶段文本"。
  const proseStage = P.buildAIWritingProsePrompt('续写本章', { scene_goal: '开场', plot_points: '甲' }, 1200);
  check('96c 直连成文提示词仍写明"不要编造与既有设定冲突的内容"（明确事实限制）',
    /不要编造与既有设定冲突的内容/.test(proseStage), 'len=' + proseStage.length);
  check('96d 直连成文提示词不含诊断阶段的东西（逐项评分任务 / 完整判据 / 审稿清单）',
    !/逐项评分|诊断期·完整判据|逐处识别机械表达，每条都要给出/.test(proseStage));
  const reviewStage = P.buildAIReviewPrompt('一段正文');
  check('96e 审稿提示词仍带完整判据（诊断阶段没有被"去自评"削掉）',
    /逐处识别机械表达|诊断|逐条/.test(reviewStage) && reviewStage.includes('【写作纪律（务必遵守）】'));

  // S2：审稿提示词内联确定性红线扫描（慢通道的工具优势被抵消）
  const withScan = P.buildAIReviewPrompt('正文内容', '命中 1 处：嘴角勾起×1');
  const withoutScan = P.buildAIReviewPrompt('正文内容');
  check('97 审稿提示词带确定性红线扫描结果', withScan.includes('【确定性红线扫描结果') && withScan.includes('嘴角勾起'));
  check('98 扫描不可用时不出现空标题（不编造"零命中"）', !withoutScan.includes('【确定性红线扫描结果'));
  check('98b 审稿提示词不带蓝图专用字段（references 对不上审稿的 JSON 契约）', !withoutScan.includes('写进 references'));
  // 2026-10-11（S01 / 《修改方案.md》§5.1）：扫描命中是**信号**，不是结论。
  // 旧措辞"扫描命中的要写进 issues 并指出位置"把一份字面词表统计直接升格成文学缺陷，
  // 于是「微微」「嘴角」这类正常用法也会被要求报成 AI 腔。现在必须显式给出 not_applicable 出口。
  check('S01-a（S01）扫描结果被明确声明为"候选信号"，不再强制命中进 issues',
    withScan.includes('候选信号') && !/扫描命中的要写进 issues/.test(withScan),
    JSON.stringify({ candidate: withScan.includes('候选信号'), forced: /扫描命中的要写进 issues/.test(withScan) }));
  check('S01-b（S01）提示词给出 not_applicable 出口与逐条判断要求（词命中 ≠ 文学错误）',
    withScan.includes('not_applicable') && /不成立|逐条判断/.test(withScan),
    JSON.stringify({ na: withScan.includes('not_applicable') }));
  check('S01-c（S01）合法语境可用 keep/deferred 处置，不靠"命中过扫描"定罪',
    withScan.includes('deferred') && withScan.includes('counterevidence'),
    JSON.stringify({ deferred: withScan.includes('deferred'), counter: withScan.includes('counterevidence') }));
  // 2026-09-22：篇幅的**权威口径**必须进提示词。此前模型只能自己挑尺子：AI 写作按本章目标
  // （3000）补足、审稿却按作品默认/风格区间（4000）判，于是 work#18 第 5、6 章被反复误报
  // 「篇幅不足」——一条由口径不一致制造、却被记成正文问题的假 issue。
  const withTarget = P.buildAIReviewPrompt('正文内容', '', '', 3000);
  check('98e 审稿提示词声明篇幅权威口径（本章目标字数）',
    withTarget.includes('篇幅口径：本章目标 3000 字') && withTarget.includes('不要据此报"篇幅不足"'));
  check('98f 拿不到目标字数时不编造数字（不出现空的篇幅口径段）',
    !P.buildAIReviewPrompt('正文内容').includes('篇幅口径'));
  // 2026-09-22 复盘（REV-1 / REV-2）：预检块的两条"如实性"——
  // 没给章号时只跑了作品级检查，不能写成"四项均未发现问题"；已忽略项要显示当初那句话，
  // 内部键（character:67 之类）作者看不懂，只配放在 title 里给排查用。
  const guardWithChapter = P.continuityGuardSummaryHtml(
    { findings: [], exempted: [], checked: { chapterLabel: '第五章' } }, 123);
  const guardNoChapter = P.continuityGuardSummaryHtml(
    { findings: [], exempted: [], checked: { chapterLabel: '' } }, null);
  check('98g 有章号时零命中照旧写"四项均未发现问题"', guardWithChapter.includes('均未发现问题'));
  check('98h 无章号时如实标注"未指定章节"（不谎称四项都通过）',
    guardNoChapter.includes('未指定章节') && !guardNoChapter.includes('均未发现问题'));
  const exemptedHtml = P.continuityGuardSummaryHtml({
    findings: [],
    exempted: [{ key: 'system_frequency:chapter:123', message: '系统出场 20 次，超过上限 15 次', severity: 'info' }],
    checked: { chapterLabel: '第五章' },
  }, 123);
  check('98i 已忽略项显示原话、键退到 title（作者看得懂忽略的是哪条）',
    exemptedHtml.includes('系统出场 20 次') && exemptedHtml.includes('title="system_frequency:chapter:123"'));
  check('98j 「恢复」按钮带章号（刷新必须与列表同口径）',
    exemptedHtml.includes('data-action="continuity-restore"') && exemptedHtml.includes('data-chapter-id="123"'));

  // ⚠️ 第四轮重审抓到的真缺陷：S2 的扫描文本用了 `h.word`，而服务端返回的是 `pattern`
  // —— 提示词里实际是「命中 6 处：undefined×3」，模型拿到的是噪声（却还被要求"与扫描一致"）。
  // 下面三条：① 渲染必须用真实字段；② 零命中不编造；③ 字段名与服务端契约同源（跨文件）。
  const scanText = P.buildRedlineScanText({
    total: 2,
    hits: [
      { kind: 'phrase', pattern: '嘴角勾起', note: '', count: 2, sample: '' },
      { kind: 'word', pattern: '微微', note: '', count: 1, sample: '' }
    ]
  });
  check('98c 扫描文本按服务端字段渲染，不出现 undefined',
    scanText.includes('嘴角勾起×2') && scanText.includes('微微×1') && !scanText.includes('undefined'), scanText);
  check('98d 零命中时不编造命中项', P.buildRedlineScanText({ total: 0, hits: [] }) === '零命中（这篇正文没有触发任何红线词句）');
  {
    // 跨文件字段契约（这类"字段名对不上"已栽过三次：plainText、trace.nodes、scan.word）。
    // 前提断言：两侧都必须真读到东西，否则"都没读到"会伪装成"一致"。
    //
    // ⚠️ 扫描前**必须剥掉注释**：app.js 里恰恰有一行注释写着「这里曾读 `h.word`」——
    // 不剥注释就会把反面教材当成真实缺陷，报出 `缺=[word]` 的假红
    // （仓库里已有同款教训：verify-all.mjs 的视图路由扫描也因此先剥注释）。
    const stripComments = (s) => s
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(/\r?\n/).filter((l) => !l.trim().startsWith('//')).join('\n');
    const appCode = stripComments(src);
    const srvSrc = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');
    const pushM = srvSrc.match(/hits\.push\(\{([^}]*)\}\)/);
    const srvFields = pushM ? pushM[1].split(',').map((s) => s.trim().split(':')[0].trim()).filter(Boolean) : [];
    const appReads = [...new Set([...appCode.matchAll(/\bh\.(pattern|word|note|count|sample|kind)\b/g)].map((m) => m[1]))];
    const missing = appReads.filter((f) => !srvFields.includes(f));
    check('98e 扫描命中字段名与服务端契约一致（防 h.word 这类错位）',
      srvFields.length >= 5 && appReads.length > 0 && missing.length === 0,
      `服务端=[${srvFields.join(',')}] 前端读=[${appReads.join(',')}] 缺=[${missing.join(',') || '无'}]`);
  }

  // S1 的截断判据：只在"上下文完整"时才允许走直连
  P.state.aiContext = null;
  check('99 取不到上下文时保守判为截断（宁可慢）', P.aiContextTruncated() === true);
  P.state.aiContext = { context_manifest: [{ label: 'a', truncated: false, dropped: 0 }], context_stats: { truncatedLayers: 0 } };
  check('100 无截断时允许走直连', P.aiContextTruncated() === false);
  P.state.aiContext = { context_manifest: [{ label: 'a', truncated: true, dropped: 680 }] };
  check('101 有截断层时回退慢通道（工具能取回被截断原文）', P.aiContextTruncated() === true);
  P.state.aiContext = { context_overflow: { dropped: 10 } };
  check('102 溢出同样判为截断', P.aiContextTruncated() === true);

  // S3：空回复 → 先保持原思考强度 + 更大上限重试一次（实测：思考会把 max_tokens 吃光）
  P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
  P.state.activeConfigId = 1;
  directCalls.length = 0;
  stub.directEmptyOnce = true;
  const reply = await P.directAIWrite([{ role: 'user', content: '写点东西' }], {});
  check('103 首次空回复后重试并拿到内容', reply === '重试后拿到的正文', String(reply));
  check('104 确实发生了两次调用', directCalls.length === 2, directCalls.length + ' 次');
  check('105 第一次空回复后先保持原思考强度重试（不降 low）', directCalls[1] && directCalls[1].reasoning_effort === undefined, JSON.stringify(directCalls[1] && directCalls[1].reasoning_effort));
  check('106 重试时放宽输出上限（≥8192）', directCalls[1] && Number(directCalls[1].max_tokens) >= 8192, String(directCalls[1] && directCalls[1].max_tokens));
  stub.directEmptyOnce = false;

  // 修稿差异预览的**计数口径**：一次修稿只有一个事实，标题与正文不许给出两个互斥的数。
  // 第四轮重审抓到的形态：接回进度时标题写「按 0 条清单修改」（把 applied 当成清单条数），
  // 而同一弹窗正文写「有 2 条改动没能自动定位」。顺带钉住正文里不再泄漏 Markdown 的 `**`。
  {
    const opened = [];
    const realOpenModal = sandbox.openModal;
    sandbox.openModal = (o) => { opened.push({ title: String((o && o.title) || ''), body: String((o && o.body) || '') }); };
    P.showReviewDiff('第一段。\n\n第二段。', '第一段改。\n\n第二段。', { applied: 2, notes: ['anchor 未找到：某某段'] });
    P.showReviewDiff('甲段。', '乙段。', { checklist: 3, applied: 2 });
    sandbox.openModal = realOpenModal;
    // v1.2.1（质量闭环 P0-8）：标题里的数字是**补丁数**，不是"已修好条数"。
    // 断言随之升级为"既说清补丁数、又不得出现'改好/已修好'这类结论词"。
    check('107a 只知"改好几处"时标题不借用"按 N 条清单"口径，且不把补丁数说成已修好',
      opened[0].title.includes('应用 2 个局部补丁') && !opened[0].title.includes('清单')
      && !/改好|已修好/.test(opened[0].title), opened[0].title);
    check('107b 正常流程同时给出清单条数与实际应用的补丁数（并明确不是"改好 N 处"）',
      opened[1].title.includes('按 3 条清单修改') && opened[1].title.includes('应用 2 个局部补丁')
      && !/改好|已修好/.test(opened[1].title), opened[1].title);
    check('107c 未定位提示不再泄漏 Markdown 字面量（**）', !opened[0].body.includes('**'));
    check('107d 未定位条数与正文一致（不再出现标题/正文互斥）',
      opened[0].body.includes('有 1 条改动没能自动定位'), '');
  }

  // 跨章归属（第四轮重审的遗留项）：修稿要跑几分钟，期间切章是正常操作。
  // 旧实现按"当前打开的章"合并 → 把 A 章的修稿稿整篇写进 B 章（B 章原文只剩历史版本）。
  {
    P.state.chapters = [{ id: 107, title: '第107章' }, { id: 108, title: '第108章' }];
    P.state.currentChapterId = 108;
    const modals = [];
    const realOpen = sandbox.openModal;
    sandbox.openModal = (o) => { modals.push({ title: String(o.title || ''), body: String(o.body || '') }); };
    P.showReviewDiff('甲。', '乙。', { applied: 1, chapterId: 107 });
    sandbox.openModal = realOpen;
    check('107e 差异预览把章号绑定到"修稿那一章"（不是当前打开的章）',
      Number(P.state.pendingReviewDiff && P.state.pendingReviewDiff.chapterId) === 107,
      String(P.state.pendingReviewDiff && P.state.pendingReviewDiff.chapterId));
    check('107f 看的不是那一章时，弹窗明确说明会写回哪一章',
      modals[0].body.includes('第107章') && modals[0].body.includes('第108章'),
      modals[0].body.slice(0, 70));

    // 合并：必须写回 107（当前打开的是 108）
    const calls = [];
    const msgs = [];
    const saved = {
      api: sandbox.api, toast: sandbox.toast, applySelectedProposals: sandbox.applySelectedProposals,
      loadWorkData: sandbox.loadWorkData, render: sandbox.render, closeModal: sandbox.closeModal
    };
    // R02.3：合并现在会先取当前正文比对指纹（原文被改就拒绝）。stub 必须回出与预览底稿一致的正文。
    // P0（2026-10-22）：门禁还要"服务端权威基线"（content_hash）—— 真服务端一直回这个字段，
    // 桩里缺了会被判成 BASE_UNREADABLE（读不到基线），那不是被测行为，是夹具不全。
    sandbox.api = async (url, opts = {}) => {
      calls.push({ url: String(url), body: opts.body });
      if (String(url).includes('/chapters/107')) return { id: 107, content: '甲。', content_hash: 'HASH-107', updated_at: 'T-107' };
      return { ok: true };
    };
    sandbox.toast = (m) => { msgs.push(String(m)); };
    sandbox.applySelectedProposals = () => {};
    sandbox.loadWorkData = async () => {};
    sandbox.render = async () => {};
    sandbox.closeModal = () => {};
    // 差异预览（带生成时原文指纹）——合并闸门要能核到这一版底稿
    // R03：结果弹窗关闭时固化下来的勾选集合（真实流程里先于差异预览产生），
    // 差异预览会把它固化成「本次合并要采纳的提案」。
    P.state.pendingProposalSelection = { workId: 1, ids: [71, 72] };
    const realOpen2 = sandbox.openModal;
    sandbox.openModal = () => {};
    P.showReviewDiff('甲。', '乙。', { applied: 1, chapterId: 107 });
    sandbox.openModal = realOpen2;
    // R03：合并走 /novel/adopt 的整次采纳（正文 + 勾选提案同一事务），不再是 chapter_save + 另发提案请求
    await P.mergeReviewDiff();
    Object.assign(sandbox, saved);
    const mergeCall = calls.find((c) => c.url.includes('/novel/adopt'));
    check('107g 合并走整次采纳且写回的是修稿所属的那一章（不是当前打开的章）',
      !!mergeCall && Number(mergeCall.body && mergeCall.body.chapter_id) === 107
        && String(mergeCall.body.content || '').includes('乙'),
      JSON.stringify(mergeCall && mergeCall.body && mergeCall.body.chapter_id));
    check('107g2 整次采纳携带勾选提案 id 与稳定的幂等键 operation_key',
      !!mergeCall && Array.isArray(mergeCall.body.legacy_proposal_ids)
        && mergeCall.body.legacy_proposal_ids.join(',') === '71,72'
        && typeof mergeCall.body.operation_key === 'string' && mergeCall.body.operation_key.length >= 8,
      JSON.stringify(mergeCall && mergeCall.body && { ids: mergeCall.body.legacy_proposal_ids, key: mergeCall.body.operation_key }));
    check('107g3 不再出现"先正文后提案"的两次请求（旧路径必须消失）',
      !calls.some((c) => c.url.includes('/novel/chapter_save')) && !calls.some((c) => c.url.includes('/novel/proposals/apply')),
      calls.map((c) => c.url).join(','));
    // F1（2026-10-06）：裸 id 在两表之间会撞号（事件 #71 与记忆 #71 是不同行的同号提案），
    // 所以采纳必须同时把**带来源类型**的引用交给服务端；裸 ids 只为向后兼容保留。
    check('107g4 整次采纳同时携带带来源类型的提案引用（event:71 / event:72）',
      !!mergeCall && Array.isArray(mergeCall.body.legacy_proposal_refs)
        && mergeCall.body.legacy_proposal_refs.join(',') === 'event:71,event:72',
      JSON.stringify(mergeCall && mergeCall.body && mergeCall.body.legacy_proposal_refs));
    check('107h 跨章合并后明确告知写到了哪一章', msgs.some((m) => m.includes('第107章')), msgs.join(' | ').slice(0, 70));

    // P0（2026-10-22 新裁决，取代 2026-10-06 的"无条件强制合并"）：
    // 预览期间原文被改 → **普通合并不写库**，作者必须先看见"这一章变过"，再显式确认覆盖。
    // 出口没有被取消（107h3 证明确认后照样写进去），但"顺手一点就抹掉新编辑"这条副作用没了。
    {
      const calls2 = [];
      const msgs2 = [];
      const saved2 = { api: sandbox.api, toast: sandbox.toast, closeModal: sandbox.closeModal, loadWorkData: sandbox.loadWorkData, render: sandbox.render, applySelectedProposals: sandbox.applySelectedProposals, openModal: sandbox.openModal };
      const stubApi = (sink) => async (url, opts = {}) => {
        sink.push({ url: String(url), body: opts.body });
        if (String(url).includes('/chapters/107')) return { id: 107, content: '甲。作者又改过了。', content_hash: 'HASH-107-LATER', updated_at: 'T-107-LATER' };
        return { ok: true };
      };
      sandbox.toast = (m) => { msgs2.push(String(m)); };
      sandbox.closeModal = () => {};
      sandbox.loadWorkData = async () => {};
      sandbox.render = async () => {};
      sandbox.applySelectedProposals = () => {};
      sandbox.openModal = () => {};
      P.state.currentChapterId = 108;

      // ① 普通合并：门禁拒绝，一个 adopt 都不发，候选不丢
      sandbox.api = stubApi(calls2);
      P.showReviewDiff('甲。', '乙。', { applied: 1, chapterId: 107 });
      const warn1 = await P.revisionMergeGate(107, P.state.pendingReviewDiff);
      check('107h2 原文在预览后被修改 → 普通合并被门禁拒绝（不再静默覆盖），候选仍在',
        warn1.verdict === 'BASE_STALE' && Boolean(P.state.pendingReviewDiff)
          && !calls2.some((c) => c.url.includes('/novel/adopt')),
        JSON.stringify({ verdict: warn1.verdict, calls: calls2.map((c) => c.url) }));

      // ② 作者明确覆盖：照常写入，请求体带二次确认，提示里说清"是覆盖"
      calls2.length = 0;
      sandbox.api = stubApi(calls2);
      await P.mergeReviewDiff({ forceMode: true });
      Object.assign(sandbox, saved2);
      const adopt2 = calls2.find((c) => c.url.includes('/novel/adopt'));
      check('107h3 作者确认覆盖后仍然写入正文，且请求体带 mode=explicit_force + force_ack + base_conflict',
        !!adopt2 && String(adopt2.body.content || '').includes('乙')
          && adopt2.body.mode === 'explicit_force'
          && adopt2.body.expected && adopt2.body.expected.force_ack === 'confirmed-by-author'
          && adopt2.body.expected.base_conflict === 'BASE_CHANGED_SINCE_PREVIEW'
          && adopt2.body.expected.content_hash === 'HASH-107-LATER'
          && msgs2.some((m) => m.includes('已合并') && /覆盖/.test(m)),
        (msgs2.join(' | ') || '(无提示)').slice(0, 140));
    }

    // P2-06 安全边界（2026-12-07 独立复审抓到的自证漏洞）：
    // 服务端 409 REVISION_NOT_VERIFIED 后，前端只能在**这一版候选确实有复验结论**时补发回执；
    // 旧审稿/补丁路径 `verifiedContentHash` 为空，补发等于前端自己发合格证，必须继续 409。
    {
      const saved4 = {
        api: sandbox.api, toast: sandbox.toast, closeModal: sandbox.closeModal,
        loadWorkData: sandbox.loadWorkData, render: sandbox.render,
        applySelectedProposals: sandbox.applySelectedProposals, openModal: sandbox.openModal,
        reportClientLog: sandbox.reportClientLog,
        workId: P.state.workId, work: P.state.work,
      };
      P.state.currentChapterId = 108;
      P.state.workId = 1;
      P.state.work = { id: 1 };
      const mkApi = ({ receiptSink, adoptSink }) => async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/chapters/107')) return { id: 107, content: '甲。', content_hash: 'HASH-107', updated_at: 'T-107' };
        if (u.includes('/novel/revision/verified')) { receiptSink.push({ url: u, body: opts.body }); return { ok: true }; }
        if (u.includes('/novel/adopt')) {
          adoptSink.push({ url: u, body: opts.body });
          if (adoptSink.length === 1) {
            const err = new Error('这份候选还没有服务端复验回执');
            err.status = 409; err.code = 'REVISION_NOT_VERIFIED';
            throw err;
          }
          return { ok: true, adopt: { chapter_updated_at: 'T2' } };
        }
        return { ok: true };
      };
      const toastMsgs = [];
      sandbox.toast = (m) => { toastMsgs.push(String(m)); };
      sandbox.closeModal = () => {};
      sandbox.loadWorkData = async () => {};
      sandbox.render = async () => {};
      sandbox.applySelectedProposals = () => {};
      sandbox.openModal = () => {};
      sandbox.reportClientLog = () => {};

      // ① 未复验候选（verifiedHash 为空）：不得补发回执；合并失败提示保留，只发 1 次 adopt。
      const receipts1 = [];
      const adopts1 = [];
      toastMsgs.length = 0;
      sandbox.api = mkApi({ receiptSink: receipts1, adoptSink: adopts1 });
      P.showReviewDiff('甲。', '乙。', { applied: 1, chapterId: 107 });
      await P.mergeReviewDiff();
      check('P2-06a 未复验候选 409 后不得补发回执自证（无回执请求、只发 1 次 adopt）',
        receipts1.length === 0 && adopts1.length === 1
          && toastMsgs.some((m) => m.includes('合并失败')),
        JSON.stringify({ receipts: receipts1.length, adopts: adopts1.length, toast: toastMsgs.slice(-1) }));

      // ② 已复验候选（verifiedHash 与候选 hash 相等）：允许补发本次正文回执并重试一次。
      const receipts2 = [];
      const adopts2 = [];
      sandbox.api = mkApi({ receiptSink: receipts2, adoptSink: adopts2 });
      P.showReviewDiff('甲。', '乙。', { applied: 1, chapterId: 107, verifiedHash: P.contentHashOf('乙。') });
      await P.mergeReviewDiff();
      check('P2-06b 已复验候选 409 后可按本次正文补发回执并重试（同 operation_key / 同正文）',
        receipts2.length === 1 && adopts2.length === 2
          && receipts2[0].body.content === adopts2[0].body.content
          && adopts2[0].body.operation_key === adopts2[1].body.operation_key,
        JSON.stringify({ receipts: receipts2.length, adopts: adopts2.length }));
      P.state.workId = saved4.workId;
      P.state.work = saved4.work;
      delete saved4.workId;
      delete saved4.work;
      Object.assign(sandbox, saved4);
    }

    // 2026-10-06 21:47 作者报障 + 当天作者裁决：**「合并到正文」不再有任何拦阻**。
    // 报障现场（活库可复算）：ch119 正文是 `<p><br></p>`（空），作者走「AI 写作 → 先审稿再应用 →
    // 按清单修稿」，点「合并到正文」被回「正文在差异预览之后被修改过（或已读不到）」，
    // 再点多少次都一样 —— 旧闸门把「空正文」与「读不到」并进了同一个拒绝条件
    // （`!String(current).trim()`），而"合并进一个空章"恰恰是这条草稿链存在的理由；
    // 作者最后只能手工把预览抄进编辑器（比覆盖更坏：抄写会把旧段落与新段落叠在一起）。
    // 新契约：**只要作者点了就写正文**；正文变过 / 读不到只做"如实告知 + 留痕"，永不拦。
    {
      const saved3 = {
        api: sandbox.api, toast: sandbox.toast, closeModal: sandbox.closeModal,
        loadWorkData: sandbox.loadWorkData, render: sandbox.render, openModal: sandbox.openModal,
        applySelectedProposals: sandbox.applySelectedProposals, editorPlainText: sandbox.editorPlainText,
        reportClientLog: sandbox.reportClientLog
      };
      // 强制走"读库"这条路（与目标章不是当前打开的章 / 编辑器不在 DOM 时一致），排除编辑器干扰。
      const editorEl = containers['#editor-content'];
      const editorReg = registered.get('#editor-content');
      delete containers['#editor-content'];
      registered.delete('#editor-content');
      P.state.currentChapterId = 108;
      sandbox.closeModal = () => {};
      sandbox.loadWorkData = async () => {};
      sandbox.render = async () => {};
      sandbox.applySelectedProposals = () => {};
      sandbox.openModal = () => {};
      // ⚠️ 本套件的 DOMParser 桩解析不出节点（parseFromString 返回空 body），真实的 editorPlainText
      // 在这个环境里会走"解析器不可用 → 原样返回 HTML"的兜底 —— 那是桩的限制，不是被测行为。
      // 现场用的正文是 `<p><br></p>`（空章），在浏览器里它的纯文本是空串；这里换成一段等价的
      // 最小转换，才能让"正文有没有变过"的**观测**与浏览器同口径。
      sandbox.editorPlainText = (html) => String(html || '')
        .replace(/<br\s*\/?>/gi, '').replace(/<\/?(p|div)[^>]*>/gi, '').trim();
      // 一次合并的完整跑法：底稿文本 = 差异预览的"原文"，接口按现场值应答；日志单独收集。
      // P0（2026-10-22）：`force` 代表"作者在冲突框里已经确认过覆盖"（两次确认后的那一次重入）。
      const runMerge = async (chapterContent, baseText, opts = {}) => {
        const calls = [];
        const msgs = [];
        const logs = [];
        sandbox.api = async (url, opts2 = {}) => {
          calls.push({ url: String(url), body: opts2.body });
          if (String(url).includes('/chapters/119')) return chapterContent;
          return { ok: true };
        };
        sandbox.toast = (m) => { msgs.push(String(m)); };
        sandbox.reportClientLog = (entry) => { logs.push(entry); };
        P.showReviewDiff(baseText, '改好的第一段。\n\n改好的第二段。', { applied: 2, chapterId: 119 });
        const run = P.mergeReviewDiff(opts.force ? { forceMode: true } : {});
        // 普通合并若被门禁拦下，函数会 await 冲突框 —— 测试里必须替作者应答（等同点了「先不合并」），
        // 否则这个 await 永远不返回（桩里的 openModal 是空实现，没有真实的点击）。
        let conflicted = false;
        if (!opts.force) {
          for (let i = 0; i < 10 && !P.state.pendingMergeConflict; i += 1) await new Promise((r) => setTimeout(r, 0));
          if (P.state.pendingMergeConflict) { conflicted = true; await P.handleAction('merge-conflict-cancel'); }
        }
        await run;
        return { msgs, logs, conflicted, adopt: calls.find((c) => c.url.includes('/novel/adopt')) };
      };
      const HASH = 'HASH-119';
      // ① 空正文（草稿链的常态）且基线一致：普通合并照常写入（不能被"空正文"误判成"读不到"）
      const stillEmpty = await runMerge({ id: 119, content: '<p><br></p>', content_hash: HASH, updated_at: 'T1' }, '');
      check('107m 空正文的章节且基线一致：普通合并照常写入（不被误拒）',
        !!stillEmpty.adopt && String(stillEmpty.adopt.body.content || '').includes('改好的第一段')
          && stillEmpty.adopt.body.mode === 'normal'
          && !stillEmpty.msgs.some((m) => /拒绝|合并失败/.test(m)),
        (stillEmpty.msgs.join(' | ') || '(无提示)').slice(0, 80));
      // ② 预览时是空的，之后作者自己写了字 → 普通合并不写；明确覆盖后才写，且必须留痕
      const authorWrotePlain = await runMerge({ id: 119, content: '<p>作者自己写的一段。</p>', content_hash: 'H2', updated_at: 'T2' }, '');
      check('107n 空基线之后作者自己写了正文：普通合并不写库（不再静默覆盖新写的内容）',
        !authorWrotePlain.adopt && authorWrotePlain.conflicted,
        JSON.stringify(authorWrotePlain.msgs.slice(0, 2)));
      const authorWrote = await runMerge({ id: 119, content: '<p>作者自己写的一段。</p>', content_hash: 'H2', updated_at: 'T2' }, '', { force: true });
      check('107n1 作者明确覆盖后才写入，并在提示里点明是它覆盖了更新的那一版',
        !!authorWrote.adopt && String(authorWrote.adopt.body.content || '').includes('改好的第一段')
          && authorWrote.msgs.some((m) => m.includes('已合并') && /覆盖/.test(m)),
        (authorWrote.msgs.join(' | ') || '(无提示)').slice(0, 120));
      check('107n2 这次覆盖留下客户端日志（事后可查"为什么覆盖了"）',
        authorWrote.logs.some((e) => String(e && e.kind) === 'review_merge_overwrite'),
        JSON.stringify(authorWrote.logs.map((e) => e && e.kind)));
      // ③ 预览时有正文、之后被清空 → 同样要先确认覆盖
      const clearedPlain = await runMerge({ id: 119, content: '<p><br></p>', content_hash: 'H3', updated_at: 'T3' }, '原来的正文。');
      check('107o 正文在预览后被清空：普通合并不写库（先让作者看见这一章变过）',
        !clearedPlain.adopt && clearedPlain.conflicted);
      const cleared = await runMerge({ id: 119, content: '<p><br></p>', content_hash: 'H3', updated_at: 'T3' }, '原来的正文。', { force: true });
      check('107o1 明确覆盖后写入（覆盖前那一版由服务端存进历史版本）',
        !!cleared.adopt && cleared.msgs.some((m) => m.includes('已合并') && /覆盖/.test(m)),
        (cleared.msgs.join(' | ') || '(无提示)').slice(0, 120));
      // ④ 读不到这一章（接口没给出这一行）→ 普通合并不写；明确覆盖后才写，并如实说明"没能读到"
      const unreadablePlain = await runMerge(null, '');
      check('107p 读不到这一章正文：普通合并不写库（不在"不知道覆盖谁"的情况下整篇替换）',
        !unreadablePlain.adopt && unreadablePlain.conflicted);
      const unreadable = await runMerge(null, '', { force: true });
      check('107p1 明确覆盖后写入，并如实说明没能读到（覆盖前那一版可在历史版本找回）',
        !!unreadable.adopt && unreadable.msgs.some((m) => /没能读到|覆盖/.test(m)),
        (unreadable.msgs.join(' | ') || '(无提示)').slice(0, 120));
      // ⑤ 底稿读取要能区分「读不到」与「这一章没有正文」（上面两句告知文案靠它区分）
      {
        const realApi = sandbox.api;
        sandbox.api = async () => null;
        let threw = '';
        try { await P.revisionBaseArticle(119); } catch (e) { threw = e.message; }
        sandbox.api = async () => ({ id: 119, content: '' });
        const emptyRead = await P.revisionBaseArticle(119);
        sandbox.api = realApi;
        check('107q 底稿读取区分「读不到」（抛错）与「空正文」（返回空串）',
          /读不到/.test(threw) && emptyRead === '',
          `threw=${JSON.stringify(threw)} emptyRead=${JSON.stringify(emptyRead)}`);
      }
      Object.assign(sandbox, saved3);
      if (editorEl) containers['#editor-content'] = editorEl;
      if (editorReg) registered.set('#editor-content', editorReg);
    }

    // 底稿按章取：目标章 ≠ 当前章 → 取那一章已保存的正文；相等 → 用编辑器（不额外请求）
    const editor = mkEl('editor-content');
    editor.innerHTML = '<p>当前章正文</p>';
    containers['#editor-content'] = editor;
    const fetchCalls = [];
    const realApi2 = sandbox.api;
    sandbox.api = async (url) => { fetchCalls.push(String(url)); return { id: 107, content: '<p>目标章正文</p>' }; };
    const otherBase = await P.revisionBaseArticle(107);
    const sameBase = await P.revisionBaseArticle(108);
    sandbox.api = realApi2;
    check('107i 目标章不是当前章时：取那一章已保存的正文当补丁底稿',
      otherBase === P.editorPlainText('<p>目标章正文</p>') && fetchCalls.some((u) => u.includes('/chapters/107')),
      JSON.stringify({ otherBase, fetchCalls }));
    check('107j 目标章就是当前章时：用编辑器正文（含未保存改动），不发多余请求',
      sameBase === P.editorPlainText(editor.innerHTML) && !fetchCalls.some((u) => u.includes('/chapters/108')),
      JSON.stringify({ sameBase }));
    check('107k 章节标题查不到时退回 #id（不显示 undefined）',
      P.chapterTitleOf(999) === '#999' && P.chapterTitleOf(107) === '第107章',
      `${P.chapterTitleOf(999)} / ${P.chapterTitleOf(107)}`);
    // ⚠️ 第五轮重审抓到的第二个真缺陷：编辑器只在写作视图存在，切到总览/设定等视图后
    // `#editor-content` 被卸载；旧实现此时**静默返回空串**（违背"取不到就报错"的契约），
    // 而「接回进度」等待期间切视图正好命中 → 补丁全落空 → 把模型原始输出当修稿稿。
    {
      const savedEditor = containers['#editor-content'];
      // ⚠️ 只删 containers 不够：mkEl 会把元素同时登记进 `registered`，
      // 而 `$()` 的兜底顺序正是 containers → registered（第一版这里没删后者，于是编辑器照样被找到）。
      const savedRegistered = registered.get('#editor-content');
      delete containers['#editor-content'];
      registered.delete('#editor-content');
      const calls2 = [];
      const realApi3 = sandbox.api;
      sandbox.api = async (url) => { calls2.push(String(url)); return { id: 108, content: '<p>库里那一章的正文</p>' }; };
      const fallbackBase = await P.revisionBaseArticle(108); // 108 就是当前章，但编辑器不在 DOM
      sandbox.api = realApi3;
      containers['#editor-content'] = savedEditor;
      if (savedRegistered) registered.set('#editor-content', savedRegistered);
      check('107l 编辑器不在 DOM 时退回库里正文，而不是静默给空底稿',
        fallbackBase === P.editorPlainText('<p>库里那一章的正文</p>') && calls2.some((u) => u.includes('/chapters/108')),
        JSON.stringify({ fallbackBase, calls2 }));
    }
  }

  // 提案采纳：被零损失护栏拦下时必须**说明原因**（第 2 步新增的拒绝路径）。
  // 背景：AI 自压缩提案在作者点「采纳」时过实体完整性护栏，不通过就保留 pending。
  // 旧实现的 else 分支只说"提案已保留"——作者不知道是被拦了、还是自己没勾选，
  // 也就无从修正。这里用五条断言钉住全部分支（被拦 / 未拦 / 旧服务端缺字段 / 正常采纳 / 超长原因截断）。
  // ⚠️ 应用函数挂在 sandbox（真实 app.js 作用域）上，**不在** P（__probe 只挑了一部分）。
  {
    const saved = {
      api: sandbox.api, toast: sandbox.toast,
      qsa: sandbox.document.querySelectorAll, pending: P.state.pendingAIProposals
    };
    const msgs = [];
    sandbox.toast = (m) => { msgs.push(String(m)); };
    sandbox.document.querySelectorAll = () => [{ dataset: { proposalId: '7' } }];
    P.state.pendingAIProposals = { workId: 2 };

    // ① 被护栏拦下 → 必须报出条数与原因，而不是笼统的"已保留"
    //    夹具刻意用**很长的 reasons**：toast 可见文案在 240 字处截断（完整内容挂 title），
    //    所以断言要保证前缀（条数/原因标题）与缺失实体名都落在截断线内——否则等于没说。
    const longReasons = ['实体覆盖率 50% 低于下限 100%（丢失 1/2）：林晚（社里人称“晚姐”）'
      + '；' + '这项原因刻意写得很长'.repeat(20)];
    sandbox.api = async () => ({
      applied: { events: 0, memories: 0 },
      guard_failed: [{ proposal_id: 7, reasons: longReasons }]
    });
    await sandbox.applySelectedProposals();
    check('108h 被护栏拦下时说明原因（含缺失实体名），不再只说"已保留"',
      msgs.length === 1 && msgs[0].includes('零损失护栏') && msgs[0].includes('林晚'),
      msgs.join(' | ').slice(0, 90));
    check('108h2 超长原因被截断后，缺失实体名仍在可见文案内（不被前缀挤出截断线）',
      msgs.length === 1 && msgs[0].includes('林晚') && msgs[0].length < 300,
      `len=${msgs[0] ? msgs[0].length : 0}`);

    // ② 无被拦项（例如作者没勾选）→ 保持原有文案，不谎报护栏
    // ⚠️ 函数入口会把 state.pendingAIProposals 置空（防重复提交），所以每个用例都要重设，
    // 否则第二次调用直接 return，断言会"因为没跑到"而假失败。
    msgs.length = 0;
    P.state.pendingAIProposals = { workId: 2 };
    sandbox.api = async () => ({ applied: { events: 0, memories: 0 }, guard_failed: [] });
    await sandbox.applySelectedProposals();
    check('108i 没有提案被拦时保持原有提示（不误报护栏拦截）',
      msgs.length === 1 && msgs[0].includes('已保留') && !msgs[0].includes('护栏'),
      msgs.join(' | ').slice(0, 90));

    // ③ 旧服务端不返回 guard_failed → 不得因此报错或误报（向后兼容）
    msgs.length = 0;
    P.state.pendingAIProposals = { workId: 2 };
    sandbox.api = async () => ({ applied: { events: 0, memories: 0 } });
    await sandbox.applySelectedProposals();
    check('108j 旧服务端不返回 guard_failed 时不误报、不抛错',
      msgs.length === 1 && msgs[0].includes('已保留') && !msgs[0].includes('护栏'),
      msgs.join(' | ').slice(0, 90));

    // ④ 正常采纳 → 成功提示不受影响（回归）
    msgs.length = 0;
    P.state.pendingAIProposals = { workId: 2 };
    sandbox.api = async () => ({ applied: { events: 1, memories: 1 }, guard_failed: [] });
    await sandbox.applySelectedProposals();
    check('108k 正常采纳仍提示已采纳条数（成功路径未受影响）',
      msgs.length === 1 && msgs[0].includes('已采纳 2 条'), msgs.join(' | ').slice(0, 90));

    sandbox.api = saved.api;
    sandbox.toast = saved.toast;
    sandbox.document.querySelectorAll = saved.qsa;
    P.state.pendingAIProposals = saved.pending;
  }

  // 付费调用的前置校验：底稿为空时**一次调用都不许发**。
  // ⚠️ 这是第四轮改动引入的新可能：'接回进度 / 查看上次审稿'那条路上，
  // 取目标章正文失败会让 info.article 为空 —— 空底稿的审稿/修稿是"必花钱、必无用"。
  {
    const calls = { harness: 0, review: 0 };
    const msgs = [];
    const saved = {
      runHarnessJob: sandbox.runHarnessJob, toast: sandbox.toast, closeModal: sandbox.closeModal,
      querySelectorAll: sandbox.document.querySelectorAll, pendingReview: P.state.pendingReview
    };
    sandbox.runHarnessJob = async () => { calls.harness += 1; return { output: '' }; };
    sandbox.toast = (m) => { msgs.push(String(m)); };
    sandbox.closeModal = () => {};
    // 桩里 querySelectorAll 恒返回空 → 让「勾选清单」这一关先通过，才能测到"底稿为空"这一关
    sandbox.document.querySelectorAll = () => [{ dataset: { reviewIssue: '0' } }];

    P.state.pendingReview = { info: { article: '', chapterId: 107 }, review: { issues: ['问题一'] } };
    await P.refineByChecklist();
    check('108a 底稿为空时不发起修稿调用（空底稿必花钱必无用）', calls.harness === 0, `harness=${calls.harness}`);
    check('108b 底稿为空时明确告知原因', msgs.some((m) => m.includes('没有拿到这一章的正文')), msgs.join(' | ').slice(0, 60));

    // 同样地：审稿也不该在空正文上发起
    await P.runArticleReview({ article: '', chapterId: 107 });
    check('108c 正文为空时不发起审稿调用', calls.harness === 0, `harness=${calls.harness}`);
    check('108d 空正文审稿被拦下时给出可执行的提示', msgs.some((m) => m.includes('未发起审稿')), msgs.join(' | ').slice(0, 60));

    // 反证：有底稿时必须真的调用（否则上面两条可能只是"函数永远不动"）
    // 2026-10-10（E01-A）：问题描述带逐字引用，Host 才能编译出授权跨度并发起调用。
    calls.harness = 0;
    P.state.pendingReview = { info: { article: '第一段：正文。', chapterId: 107 }, review: { issues: ['把「第一段：正文。」改一下'] } };
    sandbox.runHarnessJob = async () => { calls.harness += 1; return { output: '{"patches":[]}' }; };
    await P.refineByChecklist();
    check('108e 有底稿时正常发起修稿（证明 108a 不是"函数根本不会调用"）', calls.harness >= 1, `harness=${calls.harness}`);

    sandbox.runHarnessJob = saved.runHarnessJob;
    sandbox.toast = saved.toast;
    sandbox.closeModal = saved.closeModal;
    sandbox.document.querySelectorAll = saved.querySelectorAll;
    P.state.pendingReview = saved.pendingReview;
  }
}

// --- 11) 回归：AI 写作"降级路径"必须真的能跑通（重审抓到的 ReferenceError） ---
// 背景：把蓝图轮改成"直连优先 + 慢通道回退"时，慢通道那条路的结果被写进了 if 块内的 `const data`，
// 而两个降级分支（模型跳过蓝图直接给正文 / 兜底按原文交付）在**块外**引用它 → 运行时 ReferenceError，
// 而 node --check 完全看不见。这条测试就是让那个分支真的被执行一次。
{
  P.state.aiContext = { assembled: '上下文', context_manifest: [], context_stats: { truncatedLayers: 0 } };
  P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
  P.state.activeConfigId = 1;
  P.state.currentChapterId = 107;
  P.state.workId = 2;
  P.state.work = { id: 2, title: '测试作品' };
  P.state.chapters = [{ id: 107, title: '第107章', content: '<p>原文</p>' }];
  containers['#editor-content'] = mkEl('editor-content');
  containers['#editor-content'].innerHTML = '<p>原文</p>';
  containers['#editor-content'].dataset = { chapterId: '107' };
  let resultOpened = 0;
  const resultArgs = [];
  const applyArgs = [];
  const realShowResult = sandbox.showAIWritingResult;
  const realApply = sandbox.applyAIWritingArticle;
  const realToast = sandbox.toast;
  const toastMsgs = [];
  sandbox.showAIWritingResult = async (...a) => { resultOpened += 1; resultArgs.push(a); return null; };
  sandbox.applyAIWritingArticle = async (...a) => { applyArgs.push(a); };
  sandbox.toast = (m, t) => { toastMsgs.push(String(m)); return realToast(m, t); };
  const clientLogs = [];
  const realReport = sandbox.reportClientLog;
  sandbox.reportClientLog = (o) => { clientLogs.push(String(o && o.message || '')); return realReport && realReport(o); };
  const realCardFn = sandbox.showAITaskProgress;
  let cardInv = 0;
  sandbox.showAITaskProgress = (...a) => { cardInv += 1; return realCardFn(...a); };
  const realDirectFn = sandbox.directAIWrite;
  let directInv = 0;
  sandbox.directAIWrite = async (...a) => { directInv += 1; return realDirectFn(...a); };
  stub.blueprintAsProse = true;
  containers['#modal-root'].innerHTML = ''; // 清干净：下面要断言"没有出现错误框"
  let degradeErr = '';
  try { await P.performToolbarAIWrite('续写本章'); } catch (e) { degradeErr = e.message; }
  stub.blueprintAsProse = false;
  // ⚠️ 只断言"没往外抛"是不够的：这条 bug 的 ReferenceError 会被 performToolbarAIWrite 自己的 catch
  // 吞掉并弹「AI 写作未完成」错误框（变异测试实测：只查抛错的断言在 bug 面前照样绿）。
  // 所以这里必须同时查"没有错误框"，与 108 一起才算真的钉住。
  const errModalShown = String(containers['#modal-root'].innerHTML).includes('AI 写作未完成');
  check('107 模型跳过蓝图直接给正文时既不抛错、也不弹错误框', degradeErr === '' && !errModalShown,
    `err=${degradeErr} errModal=${errModalShown} toasts=${JSON.stringify(toastMsgs.slice(0, 2))}`);
  check('108 该降级路径确实走到了结果弹窗', resultOpened === 1,
    `opened=${resultOpened} cardInv=${cardInv} directInv=${directInv} directCalls=${directCalls.length} logs=${JSON.stringify(clientLogs.slice(0, 2))} trunc=${P.aiContextTruncated()} ctx=${JSON.stringify(P.state.aiContext).slice(0, 60)}`);
  // ⚠️ 第五轮重审抓到的真缺陷：三处 showAIWritingResult 都没传 meta.chapterId，
  // 于是 pendingAIArticle.chapterId 取的是"弹窗出现那一刻打开的章"——写作要跑几分钟，
  // 期间切章就会让后续「先审稿再应用 → 修稿 → 合并」把这一章的稿写进另一章。
  // 这里断言结果弹窗拿到的是**入口捕获的章号**（本例 state.currentChapterId = 107）。
  const metaArg = resultArgs[0] && resultArgs[0][5];
  check('108f 结果弹窗拿到入口捕获的章号（不是弹窗出现时的当前章）',
    !!metaArg && Number(metaArg.chapterId) === 107, JSON.stringify(metaArg));
  // 成文耗时账本（口径 A）：结果弹窗还必须拿到**真实**的通道 / 模型 / 分轮耗时 ——
  // 2026-09-21 的真实库里这三项从来是空串与 0（4 行全部如此），这条断言钉的正是那个失效的测量口径。
  check('108h 结果弹窗拿到真实的通道/模型与分轮耗时账本（埋点不再记空串与 0）',
    !!metaArg && typeof metaArg.channel === 'string' && metaArg.channel !== ''
      && typeof metaArg.model === 'string' && metaArg.model !== ''
      && Number.isFinite(Number(metaArg.ms)) && Number(metaArg.ms) >= 0
      && !!metaArg.timing && Array.isArray(metaArg.timing.phases) && metaArg.timing.phases.length >= 1
      && Number.isFinite(metaArg.timing.total_ms),
    JSON.stringify(metaArg && { channel: metaArg.channel, model: metaArg.model, ms: metaArg.ms, phases: metaArg.timing && metaArg.timing.phases }));
  // 应用动作也必须写回同一章：让"写作期间切章"真的发生（在结果弹窗打开的那一刻改当前章），
  // 断言应用动作拿到的仍是入口捕获的 107 —— 这正是缺陷现场（旧实现会写 999）。
  {
    const beforeApply = applyArgs.length;
    P.state.currentChapterId = 107;   // 入口时还在 107
    sandbox.showAIWritingResult = async (...a) => {
      resultOpened += 1; resultArgs.push(a);
      P.state.currentChapterId = 999;  // 模拟：弹窗打开的这一刻，作者已经切到别的章
      return 'replace';
    };
    stub.blueprintAsProse = true;
    await P.performToolbarAIWrite('续写本章');
    stub.blueprintAsProse = false;
    const call = applyArgs[beforeApply];
    check('108g 写作期间切章后，应用动作仍写回发起写作的那一章',
      !!call && String(call[2]) === '107', JSON.stringify(call && call[2]));
    P.state.currentChapterId = 107;
  }
  sandbox.showAIWritingResult = realShowResult;
  sandbox.applyAIWritingArticle = realApply;
  sandbox.toast = realToast;
}

// --- 11b) 回归（2026-10-01 真实事故）：模型在蓝图 JSON 的值里写裸 ASCII 引号时，
//     整篇蓝图曾被当成"正文"写进章节（第一章正文 1589 字全是 `【蓝图】{…}`，
//     而 chapters.blueprint_json 反而是空的 —— 蓝图既没进确认弹窗，也没落库）。
//     这里同时钉三件事：① 解析器必须把六段内容抢救出来；② 交付闸门必须拒绝"规划当正文"；
//     ③ 闸门在写回之前生效（不许出现"先写进去再说"）。
{
  const savedCtx = P.state.aiContext;
  const savedConfigs = P.state.apiConfigs;
  const savedActive = P.state.activeConfigId;
  const savedChapters = P.state.chapters;
  const savedWork = P.state.work;
  const savedChapterId = P.state.currentChapterId;
  const savedNode = containers['#editor-content'];
  const savedHarness = sandbox.runHarnessJob;
  const savedConfirm = sandbox.showBlueprintConfirm;
  const savedResult = sandbox.showAIWritingResult;
  const savedApply = sandbox.applyAIWritingArticle;
  const savedReport = sandbox.reportClientLog;

  // 事故原文（结构照抄真实产物）：hook/conflicts 的值里带**未转义的 ASCII 引号**，
  // 严格 JSON.parse 必失败；蓝图专属字段名齐全，闸门靠它们判定"这不是正文"。
  const INCIDENT_BLUEPRINT = [
    '【蓝图】',
    '{',
    '  "scene_goal": "在全国直播的觉醒日最高光时刻，岳宸炎被检测石判成D级·无战斗能力，全场惋惜散去之后，系统在他脑子里开口。",',
    '  "plot_points": "1｜检测中心外广场·排队人群：天没亮就到，他手里那张体检通知单被汗捏出折痕。\\n2｜主检测台·轮到他：按手、三秒，暗黄色。",',
    '  "conflicts": "表层冲突是「场面期待 vs 检测结果」；里层是他刚被判成最底层，却被告知自己是"符合条件的"。",',
    '  "character_changes": "岳宸炎：从排队时的一点期待，到接受D级结果。",',
    '  "hook": "系统又说：这个，别扔。他问为什么。回答："因为从今天起，它是你唯一的伪装。"",',
    '  "references": "回扣：觉醒检测石·光色分级；系统开场语「检测完成，宿主符合绑定条件」。",',
    '}'
  ].join('\n');
  check('108i 前提：这条事故样本严格 JSON 解析必然失败（否则测不到那条兜底路径）',
    P.extractJSONFromText(INCIDENT_BLUEPRINT) === null);

  const bpParsed = P.parseBlueprintJSON(INCIDENT_BLUEPRINT);
  check('108j 蓝图解析能按字段抢救出全部六段（不再把整篇蓝图当成成文）',
    bpParsed.stage === 'salvaged' && P.BLUEPRINT_FIELDS.every((k) => String(bpParsed.blueprint[k] || '').trim()),
    `${bpParsed.stage}｜${JSON.stringify(Object.keys(bpParsed.blueprint || {}))}`);
  check('108k 抢救出的情节点未截断（换行与内容都在，弹窗里作者能直接改）',
    String(bpParsed.blueprint.plot_points || '').includes('主检测台') && String(bpParsed.blueprint.plot_points).includes('\n'),
    JSON.stringify(String(bpParsed.blueprint.plot_points || '').slice(-30)));

  // 闸门本身：规划要拦，真正文不能误拦
  check('108l 交付闸门拦下"带【蓝图】过程头的规划"',
    P.detectNonProseOutput(INCIDENT_BLUEPRINT).includes('过程头'), P.detectNonProseOutput(INCIDENT_BLUEPRINT));
  check('108m 交付闸门拦下"没有过程头但字段名齐全的规划"',
    P.detectNonProseOutput('{"scene_goal":"目标","plot_points":"一","hook":"钩"}').includes('蓝图字段'),
    P.detectNonProseOutput('{"scene_goal":"目标","plot_points":"一","hook":"钩"}'));
  const realProseSample = '岳宸炎把手按在石板上，三秒钟，黑色的石头亮起来，是暗黄色。\n\n广播里念：「D级·普通人，能力：无。」他听见身后有人说"可惜"——那声音不大，却比嘲笑更难受。';
  check('108n 交付闸门不误拦真正文（对话里的引号与项目符号都不算规划）',
    P.detectNonProseOutput(realProseSample) === '', JSON.stringify(P.detectNonProseOutput(realProseSample)));
  check('108o 纠正提示词明确禁止过程标记与 JSON（重生成才有机会拿到正文）',
    P.buildAIWritingProseRetryPrompt('输出含蓝图字段', 4000).includes('只输出本章正文本身')
      && P.buildAIWritingProseRetryPrompt('输出含蓝图字段', 4000).includes('4000'));

  // 端到端：成文轮"两次都吐规划"时，绝不能写进章节。
  // ⚠️ 2026-10-04 起，本章**预置已保存蓝图**不再让写作入口跳过蓝图轮（作者报障后移除了那条捷径），
  //    因此这里必须把蓝图轮喂成一个正常成功的蓝图（否则 fetch 桩的通用回复会被蓝图轮接走，
  //    测到的就是别的分支）。成文轮仍按原样返回规划 —— 那才是本用例要测的事故现场。
  const SAVED_BP = {
    scene_goal: '第一章：觉醒日全场失望与系统上线之间的那一秒反差。',
    plot_points: '1｜检测中心外广场·排队。\n2｜主检测台·轮到他：暗黄色。',
    conflicts: '场面期待 vs 检测结果。',
    character_changes: '岳宸炎：接受D级结果。',
    hook: '系统开口。',
    references: '光色分级。'
  };
  P.state.aiContext = { assembled: '上下文', context_manifest: [], context_stats: { truncatedLayers: 0 } };
  P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
  P.state.activeConfigId = 1;
  P.state.workId = 2;
  P.state.work = { id: 2, title: '测试作品' };
  P.state.currentChapterId = 107;
  P.state.chapters = [{
    id: 107, title: '第107章', target_words: 3000, content: '<p>原文</p>',
    blueprint_json: JSON.stringify(SAVED_BP)
  }];
  containers['#editor-content'] = mkEl('editor-content');
  containers['#editor-content'].innerHTML = '<p>原文</p>';
  containers['#modal-root'].innerHTML = '';
  check('108p0 前提：本章已保存蓝图（旧实现会因此跳过蓝图轮 —— 2026-10-04 起不再跳过）',
    String(P.state.chapters[0].blueprint_json || '').includes('scene_goal'));
  const prosePrompts = [];
  const proseBodies = [];
  sandbox.runHarnessJob = async (body) => {
    const prompt = String((body && body.prompt) || '');
    prosePrompts.push(prompt);
    proseBodies.push(body || {});
    // 成文轮与重生成轮**都**吐规划（事故现场）
    return { output: INCIDENT_BLUEPRINT };
  };
  // 蓝图轮：走直连并给出一个正常蓝图（这样流程才会进入本用例真正要测的成文轮）。
  const savedDirectFor108 = sandbox.directAIWrite;
  sandbox.directAIWrite = async (messages) => {
    const prompt = String((messages && messages[0] && messages[0].content) || '');
    if (prompt.includes('【蓝图】')) return `【蓝图】\n${JSON.stringify(SAVED_BP)}`;
    return '';
  };
  sandbox.showBlueprintConfirm = async (bp) => ({ ...bp, skip: false, target_words: 3000 });
  let resultOpened = 0;
  sandbox.showAIWritingResult = async () => { resultOpened += 1; return null; };
  let applied = 0;
  sandbox.applyAIWritingArticle = async () => { applied += 1; };
  const rejectLogs = [];
  sandbox.reportClientLog = (o) => { if (o && o.kind) rejectLogs.push(String(o.kind)); };
  let e2eErr = '';
  try { await P.performToolbarAIWrite('写第一章'); } catch (e) { e2eErr = e.message; }
  check('108p 成文轮连续返回规划时：不打开结果弹窗、不写回章节（绝不把蓝图正文写进去）',
    resultOpened === 0 && applied === 0,
    `opened=${resultOpened} applied=${applied} err=${e2eErr}`);
  check('108q 拦下时如实说明原因（作者知道发生了什么，而不是静默无结果）',
    String(containers['#modal-root'].innerHTML).includes('不是章节正文'),
    String(containers['#modal-root'].innerHTML).slice(0, 120));
  check('108r 拦下这件事留下客户端日志（事故在日志里必须可见）',
    rejectLogs.includes('prose_output_rejected'), JSON.stringify(rejectLogs));
  check('108s 确实重生成过一次（不是一次失败就放弃）',
    prosePrompts.filter((p) => p.includes('只输出本章正文本身')).length === 1,
    JSON.stringify(prosePrompts.map((p) => p.slice(0, 24))));
  check('108p1 本章已有蓝图也不再跳过蓝图轮：成文轮之前先跑了一轮"要蓝图"',
    prosePrompts.length >= 1 && !prosePrompts[0].includes('只输出本章正文本身'),
    JSON.stringify(prosePrompts.map((p) => p.slice(0, 24))));
  // 规划轮走慢通道时模型带着检索工具（novel_context / novel_lookup），它们会绕过前端那层 omit ——
  // 这条由独立用例 P-OMIT-1 验证（见下方），本用例只管事故现场的拦截语义。
  P.state.aiContext = savedCtx;
  P.state.apiConfigs = savedConfigs;
  P.state.activeConfigId = savedActive;
  P.state.chapters = savedChapters;
  P.state.work = savedWork;
  P.state.currentChapterId = savedChapterId;
  if (savedNode === undefined) delete containers['#editor-content']; else containers['#editor-content'] = savedNode;
  sandbox.runHarnessJob = savedHarness;
  sandbox.directAIWrite = savedDirectFor108;
  sandbox.showBlueprintConfirm = savedConfirm;
  sandbox.showAIWritingResult = savedResult;
  sandbox.applyAIWritingArticle = savedApply;
  sandbox.reportClientLog = savedReport;
}

// --- 12) 批量生成：红线自检结果必须**告知**作者（此前完全没读 scan，作者永远不知道命中多少） ---
// 关键点有两个：① 扫的是**成文 + 补足合并后**的全文（不是 harness 单次 job 的 output）；
//            ② 三种口径（命中 / 通过 / 不可用）要分别说得出口，不能含糊成一句"完成"。
{
  // 直连通道的可控桩：`directReply(prompt)` 返回内容 → 直连成功；返回 '' / null → 直连不可用（走回退）。
  // `truncated` 模拟"上下文被预算截断"（此时**不允许**走直连：只有慢通道能取回被裁掉的原文）。
  const runBatch = async ({
    scanTotal = 2, scanThrows = false,
    directReply = () => null, truncated = false
  } = {}) => {
    const toasts = [];
    const calls = [];
    const harnessPrompts = [];
    const directPrompts = [];
    const saved = {
      api: sandbox.api, toast: sandbox.toast, runHarnessJob: sandbox.runHarnessJob,
      loadWorkData: sandbox.loadWorkData, render: sandbox.render, reportClientLog: sandbox.reportClientLog,
      refreshProposalBadge: sandbox.refreshProposalBadge,
      directAIWrite: sandbox.directAIWrite, aiContextTruncated: sandbox.aiContextTruncated
    };
    P.state.workId = 2;
    P.state.work = { id: 2, title: '测试作品', default_chapter_words: 8 };
    P.state.currentChapterId = 107;
    P.state.chapters = [{ id: 107, title: '第107章', target_words: 8, content: '' }];
    containers['#editor-content'] = containers['#editor-content'] || mkEl('editor-content');
    sandbox.toast = (m) => { toasts.push(String(m)); };
    sandbox.aiContextTruncated = () => truncated;
    sandbox.directAIWrite = async (messages) => {
      const prompt = String((messages && messages[0] && messages[0].content) || '');
      directPrompts.push(prompt);
      return directReply(prompt);
    };
    sandbox.api = async (url, opts = {}) => {
      calls.push({ url: String(url), body: opts.body });
      if (String(url).includes('/novel/empty_chapters')) return { chapters: [{ id: 107, title: '第107章', target_words: 8 }] };
      if (String(url).includes('/novel/scan')) {
        if (scanThrows) throw new Error('扫描服务不可用');
        return { ok: true, total: scanTotal, hits: scanTotal ? [{ kind: 'phrase', pattern: '嘴角勾起', note: '', count: scanTotal }] : [] };
      }
      return { ok: true };
    };
    // harness 侧：蓝图一次 + 成文一次（P0-1 起不再有按字数补足轮）
    let harnessCalls = 0;
    sandbox.runHarnessJob = async (body) => {
      harnessCalls += 1;
      const prompt = String((body && body.prompt) || '');
      harnessPrompts.push(prompt);
      // ⚠️ 按**提示词特征**分派，不按调用序号：蓝图改走直连后，harness 的第一次调用就是"成文"，
      //    序号派发会让下面所有断言跟着错位（顺序一变就假通过）。
      if (isBlueprintPrompt(prompt)) return { output: '【蓝图】{"scene_goal":"开场","target_words":8}' };
      return { output: '【成文】正文第一段。' };
    };
    sandbox.loadWorkData = async () => {};
    sandbox.render = async () => {};
    sandbox.refreshProposalBadge = async () => {};
    sandbox.reportClientLog = () => {};
    await P.batchGenerateChapters(1);
    Object.assign(sandbox, saved);
    const scanCall = calls.find((c) => c.url.includes('/novel/scan'));
    const finalToast = toasts[toasts.length - 1] || '';
    return { calls, toasts, finalToast, harnessCalls, harnessPrompts, directPrompts, scannedText: scanCall && scanCall.body && scanCall.body.text };
  };
  // 蓝图提示词与续写提示词的判别串（分别取自 buildAIWritingBlueprintPrompt 的 auto 分支与
  // buildAIWritingContinuationPrompt 的首行）——用结构特征而不是"第几次调用"，避免顺序一变就假通过。
  const isBlueprintPrompt = (p) => p.includes('【蓝图】') && p.includes('批量自动模式');
  const isContinuationPrompt = (p) => p.includes('继续写本章正文'); // P0-1 后应为恒 false（保留以钉住'不再出现'）

  const hit = await runBatch({ scanTotal: 2 });
  check('109a 批量生成对成文全文跑红线自检，且不再自动补足字数（无续写片段）',
    String(hit.scannedText || '').includes('正文第一段') && !String(hit.scannedText || '').includes('续写片段'),
    JSON.stringify(hit.scannedText));
  check('109a2 批量路径不再出现任何续写补足轮（直连与慢通道都没有）',
    !hit.directPrompts.some(isContinuationPrompt) && !hit.harnessPrompts.some(isContinuationPrompt),
    JSON.stringify({ direct: hit.directPrompts.length, harness: hit.harnessPrompts.length }));
  check('109b 命中时收尾 toast 如实报出命中数与章名',
    hit.finalToast.includes('红线自检命中 2 处') && hit.finalToast.includes('第107章'), hit.finalToast);
  check('109c 命中时仍保留提案去处指路', hit.finalToast.includes('待确认提案'), hit.finalToast);

  const clean = await runBatch({ scanTotal: 0 });
  check('109d 零命中时报"通过"，不谎报命中也不省略', clean.finalToast.includes('红线自检通过'), clean.finalToast);

  const broken = await runBatch({ scanThrows: true });
  check('109e 扫描不可用时如实说明，且不影响写回', broken.finalToast.includes('红线自检不可用') && broken.finalToast.includes('已写入正文'), broken.finalToast);
  check('109f 三种口径互斥（同一次运行只出现其中一种说法）', (() => {
    const markers = ['红线自检命中', '红线自检通过', '红线自检不可用'];
    const n = (t) => markers.filter((m) => t.includes(m)).length;
    // ⚠️ 不能用 `!clean.includes('命中')`：'未命中反 AI 腔词句' 里也含"命中"两个字（第一版就是这么假失败的）。
    return n(hit.finalToast) === 1 && n(clean.finalToast) === 1 && n(broken.finalToast) === 1
      && hit.finalToast.includes('红线自检命中') && clean.finalToast.includes('红线自检通过')
      && broken.finalToast.includes('红线自检不可用');
  })(), JSON.stringify([hit.finalToast.slice(0, 30), clean.finalToast.slice(0, 30), broken.finalToast.slice(0, 30)]));

  // --- 13) 批量生成的**通道策略**：中间产物走直连、成文轮保留精写内核 ---
  // 这一组的价值在于钉住"提速"本身：慢通道每任务固定开销 ≈17–18 秒（README 实测），
  // 把蓝图/小缺口补足搬出慢通道就是实打实的省时；同时钉住它**没有**顺手改掉成文轮
  // （成文轮承担事件/记忆入账与一致性核对，改直连等于悄悄降质量）。
  const directBlueprint = '【蓝图】{"scene_goal":"直连开场","plot_points":"一","hook":"钩"}';
  const blueprintViaDirect = await runBatch({
    scanTotal: 0,
    directReply: (p) => (isBlueprintPrompt(p) ? directBlueprint : null)
  });
  const blueprintFallback = await runBatch({ scanTotal: 0, directReply: () => null });
  // ⚠️ 断言用**相对口径**（比回退路径少一次慢通道任务），不写死绝对次数：补足轮会跑满 2 轮，
  //    绝对次数会随补足策略变化而漂移，那种断言会在无害改动后假失败。
  check('110a 蓝图走直连时**不再占用慢通道**（慢通道任务数比回退路径正好少一次）',
    !blueprintViaDirect.harnessPrompts.some(isBlueprintPrompt)
      && blueprintViaDirect.directPrompts.some(isBlueprintPrompt)
      && blueprintFallback.harnessCalls - blueprintViaDirect.harnessCalls === 1,
    JSON.stringify({ viaDirect: blueprintViaDirect.harnessCalls, fallback: blueprintFallback.harnessCalls }));
  check('110b 蓝图走直连时，蓝图内容仍然落库（直连产物被正常解析）',
    blueprintViaDirect.calls.some((c) => c.url.includes('/novel/chapter_blueprint')
      && c.body && c.body.blueprint && c.body.blueprint.scene_goal === '直连开场'),
    JSON.stringify(blueprintViaDirect.calls.filter((c) => c.url.includes('blueprint')).map((c) => c.body)));

  // ⚠️ 断言不写死 harness 次数（2026-10-02 修）：次数取决于"成文有没有达到 target_words"，
  //    而那个长度口径此前被桩的缺陷污染 —— 桩的 stripHtml（取 textContent）恒返回空串，
  //    于是正文长度恒为 0，补足轮**必然**跑满 2 轮，次数才凑成 4。桩修好后补足轮按需触发，
  //    写死次数就成了"桩越准越假失败"的脆断言。这里改钉真正的不变量：
  //    ① 直连不可用时蓝图必须出现在慢通道里；② 回退路径的慢通道任务数比直连成功路径正好多一次。
  check('110c 直连不可用（空回复）时蓝图回退慢通道，且回退路径恰好比直连路径多占用一次慢通道',
    blueprintFallback.harnessPrompts.some(isBlueprintPrompt)
      && blueprintFallback.harnessCalls === blueprintViaDirect.harnessCalls + 1
      && blueprintFallback.harnessCalls >= 2,
    JSON.stringify({
      fallback: blueprintFallback.harnessCalls, viaDirect: blueprintViaDirect.harnessCalls,
      kinds: blueprintFallback.harnessPrompts.map((p) => (isBlueprintPrompt(p) ? 'bp' : 'prose'))
    }));

  const truncatedRun = await runBatch({ scanTotal: 0, truncated: true, directReply: () => directBlueprint });
  check('110d 上下文被预算截断时蓝图**不走直连**（只有慢通道能取回被裁掉的原文）',
    !truncatedRun.directPrompts.some(isBlueprintPrompt) && truncatedRun.harnessPrompts.some(isBlueprintPrompt),
    JSON.stringify({ direct: truncatedRun.directPrompts.length }));

  // 110e：旧用例钉的是"小缺口补足走直连"。P0-1 取消机械补字后这个行为**不应再存在**——
  // 用例反过来钉住"无论直连还是慢通道，都不再出现续写补足轮"。
  const contDirect = await runBatch({
    scanTotal: 0,
    directReply: (p) => (isBlueprintPrompt(p) ? directBlueprint : null)
  });
  check('110e 已成文后不再按字数续写（直连/慢通道都不出现续写轮）',
    !contDirect.directPrompts.some(isContinuationPrompt)
      && !contDirect.harnessPrompts.some(isContinuationPrompt)
      && String(contDirect.scannedText || '').includes('正文第一段'),
    JSON.stringify({ harnessPrompts: contDirect.harnessPrompts.length, scanned: String(contDirect.scannedText || '').slice(0, 40) }));

  check('110f 收尾 toast 报出本批实际耗时（让"提速有没有生效"当场可核对）',
    hit.finalToast.includes('用时') && hit.finalToast.includes('/章'), hit.finalToast);
}

// --- 14) 成文轮（正文写作的主链路）：① 内联写作纪律；② 空回复必须重试而不是白等/报错 ---
// 这两条都来自"正文写作"这条主链路，而不是批量/审稿等旁路。
{
  // ① 纪律内联：成文轮此前是唯一漏掉 WRITING_DISCIPLINE 的一轮（蓝图轮/审稿轮都有），
  //    于是直连成文既没有插件人设、也没有内联纪律 —— 只有上下文里的红线**词表**。
  const prosePrompt = P.buildAIWritingProsePrompt('需求文本', { scene_goal: '开场' }, 2000);
  check('111a 成文提示词内联了写作纪律（与蓝图轮/审稿轮同源，不再只有红线词表）',
    prosePrompt.includes('【写作纪律（务必遵守）】') && prosePrompt.includes('感官细节'),
    prosePrompt.slice(0, 120));

  // --- 14b) 第五批：叙事结构机械感（2026-10-08）---------------------------------
  // 这五条断言的用途是**把作者对第一章的结构层审稿固化成回归**：
  // 判据本体在 ai/editing/scan.mjs（离线探针 probe-story-shape-20261008.mjs 管），
  // 这里管的是**接线与提示词**——它们才是"下一章会不会以新形式复发"的关键。
  {
    // ① P0 根因：成文提示词不能再说"每个场面必须有…"，必须改成功能驱动。
    //    旧那句与写作策略源的 avoid_repeated_full_mechanism 直接冲突，模型只能选前者，
    //    这就是"觉醒检测流程完整演示 4 次"的来源。这条断言是防它被改回去。
    check('119a 成文提示词的场面要求是**功能驱动**（旧写法"每个场面必须有"已删，否则与策略源冲突）',
      !/每个场面必须有/.test(prosePrompt) && prosePrompt.includes('场面写法：功能驱动')
        && prosePrompt.includes('过渡场面允许略写、跳过'),
      prosePrompt.includes('每个场面必须有') ? '仍含旧冲突句' : 'ok');
    // ② 但"功能驱动"不能变成"每个场面都压掉"：首展必须写足。
    check('119b 成文提示词同时写明"第一次要写足"（避免把首展也一起压掉）',
      /第一次\*\*?出现要写足|第一次\*\*出现要写足/.test(prosePrompt) || /第一次\*\*出现要写足/.test(prosePrompt)
        || prosePrompt.includes('第一次'),
      prosePrompt.includes('第一次') ? 'ok' : 'missing');
    // ③ 总原则进写作纪律（与人设同源：直连通道没有插件人设）
    check('119c 写作纪律含第五批总原则（不要为了证明读者已经理解的事实再解释第二遍）',
      P.WRITING_DISCIPLINE.includes('不要为了证明读者已经理解的事实')
        && P.WRITING_DISCIPLINE.includes('10.'),
      P.WRITING_DISCIPLINE.slice(-80));
    // ④ 修稿器的取舍必须可执行：改第二次及以后、**第一次原样保留**。
    const patchPrompt = P.buildAIRevisionPatchPrompt('他走上台，把手掌按上去。', ['第 3 段与第 1 段流程重复']);
    check('119d 修稿（补丁式）提示词写明"同类机制只完整演示一次，第一次必须保留"',
      patchPrompt.includes('同类机制只完整演示一次') && patchPrompt.includes('第一次完整展示的段落必须原样保留'),
      patchPrompt.slice(patchPrompt.indexOf('规则：'), patchPrompt.indexOf('规则：') + 60));
    // ⑤ 策略源三条新偏好真的进了成文提示词（编译自统一策略源，不是另写一份）
    check('119e 成文提示词带上了策略源的三条新偏好（渐进揭示 / 结果优先 / 首展写足）',
      prosePrompt.includes('世界观随事件**渐进揭示**')
        && prosePrompt.includes('默认写**结果与差异**')
        && prosePrompt.includes('第一次') ,
      ['渐进揭示', '结果与差异'].map((k) => `${k}:${prosePrompt.includes(k)}`).join(' '));
  }

  // ② 空回复重试：/api/ai/write_stream 在"思考吃光 max_tokens"时会回 done + text:''，
  //    旧实现把空的 text 包成一个**真值对象**返回 → 调用方 `if (!proseData)` 判不出来 →
  //    既不重试也不回退，直接报"AI 没有返回正文内容"，整章白等。
  const savedFetch = sandbox.fetch;
  const savedTextDecoder = sandbox.TextDecoder;
  const savedReport = sandbox.reportClientLog;
  sandbox.TextDecoder = class { decode(bytes) { return bytes ? Buffer.from(bytes).toString('utf8') : ''; } };
  sandbox.reportClientLog = () => {};
  const sse = (frames) => {
    const bytes = Buffer.from(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), 'utf8');
    let sent = false;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) }) },
      json: async () => ({}), text: async () => ''
    };
  };
  const runStream = async (script) => {
    const bodies = [];
    const urls = [];
    let i = 0;
    sandbox.fetch = async (url, opts = {}) => {
      bodies.push(JSON.parse(String(opts.body || '{}')));
      urls.push(String(url));
      const frames = script[Math.min(i, script.length - 1)];
      i += 1;
      return String(url).includes('/api/ai/write_stream') ? sse(frames) : { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    };
    P.state.aiTaskRunning = false;
    let outcome = null;
    try {
      outcome = { ok: true, value: await P.streamAIDirectWrite({ config_id: 1, messages: [{ role: 'user', content: 'x' }], max_tokens: 4096 }, '测试成文') };
    } catch (e) {
      outcome = { ok: false, error: e };
    }
    // ⚠️ 2026-10-08（第五批）：只统计**打到流式端点**的请求。
    // 提示词构造会懒加载一次 `/api/novel/editing`（editingProtectionText 的缓存未命中路径，
    // 第四批的接线，行为正确），它会夹在两次重试之间进入 fetch 记录 ——
    // 旧断言直接数 `bodies.length`，于是被这次懒加载挤红（"重试次数变了"是假象）。
    // 口径应该是"流式请求发了几次、每次带什么参数"，与旁路请求无关。
    const streamBodies = bodies.filter((_, k) => urls[k].includes('/api/ai/write_stream'));
    return { bodies: streamBodies, allBodies: bodies, urls, outcome };
  };

  const retried = await runStream([
    [{ done: true, text: '' }],
    [{ delta: '重试后拿到的正文' }, { done: true, text: '重试后拿到的正文' }]
  ]);
  check('111b 空回复会先保持原思考强度并放宽输出上限重试一次',
    retried.bodies.length === 2
      && retried.bodies[1].reasoning_effort === undefined
      && Number(retried.bodies[1].max_tokens) > Number(retried.bodies[0].max_tokens),
    JSON.stringify(retried.bodies.map((b) => ({ e: b.reasoning_effort, m: b.max_tokens }))));
  check('111c 重试成功时用重试结果交付（不再整章白等、也不再报错）',
    retried.outcome.ok && retried.outcome.value.text === '重试后拿到的正文',
    JSON.stringify(retried.outcome.ok ? retried.outcome.value : String(retried.outcome.error)));

  const alwaysEmpty = await runStream([[{ done: true, text: '' }]]);
  check('111d 保持原思考强度重试仍空后，再降 low 兜底；三次都空才抛错',
    !alwaysEmpty.outcome.ok && alwaysEmpty.outcome.error.emptyReply === true
      && alwaysEmpty.bodies.length === 3
      && alwaysEmpty.bodies[1].reasoning_effort === undefined
      && alwaysEmpty.bodies[2].reasoning_effort === 'low'
      && Number(alwaysEmpty.bodies[2].max_tokens) > Number(alwaysEmpty.bodies[0].max_tokens),
    JSON.stringify({ calls: alwaysEmpty.bodies.length, msg: String(alwaysEmpty.outcome.error && alwaysEmpty.outcome.error.message), bodies: alwaysEmpty.bodies.map((b) => ({ e: b.reasoning_effort, m: b.max_tokens })) }));

  const partial = await runStream([[{ delta: '半截正文' }]]);
  check('111e 半截流（有正文但没等到 done）仍抛错——绝不把残缺正文当成品交付',
    !partial.outcome.ok && /未收到完成信号/.test(String(partial.outcome.error && partial.outcome.error.message)),
    String(partial.outcome.error && partial.outcome.error.message));

  sandbox.fetch = savedFetch;
  sandbox.TextDecoder = savedTextDecoder;
  sandbox.reportClientLog = savedReport;
}

// --- 12b) 成文耗时账本落地：埋点必须真的收到通道/模型/耗时，并留下可核对的分轮明细 ---
// 依据是真实库实测（2026-09-21）：ai_eval_events 共 4 行，**全部** ms=0、channel/model 为空串 ——
// 三处 showAIWritingResult 调用从来没把 meta.channel/model/ms 传进来过。
// 只断言"参数传进去了"不算证明：必须断言**落库请求**里就是真值，否则等于没修。
{
  const posts = [];
  const timingLogs = [];
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedReport = sandbox.reportClientLog;
  const savedContext = P.state.aiContext;
  sandbox.api = async (p, o = {}) => { if (p === '/ai/eval') posts.push(o.body); return {}; };
  sandbox.toast = () => {};
  sandbox.reportClientLog = (o) => { timingLogs.push(o); return savedReport && savedReport(o); };
  P.state.aiContext = { assembled: '上下文', context_stats: { length: 1234 } };
  const t = P.newWriteTiming();
  t.round('blueprint', 1200, { via: 'direct' });
  t.round('prose', 30500, { via: 'direct', ttft_ms: 2100, chars: 8000 });
  const sum = t.summary();
  const pending = sandbox.showAIWritingResult('正文', null, null, 3000, null,
    { chapterId: 107, channel: 'direct', model: 'deepseek-flash', ms: sum.total_ms, timing: sum });
  const gen = posts[0] || {};
  check('112a 成文埋点写入了真实通道/模型/上下文规模（不再是空串与 0）',
    gen.action === 'generate' && gen.channel === 'direct' && gen.model === 'deepseek-flash' && Number(gen.chars_in) === 1234,
    JSON.stringify(gen));
  const tl = timingLogs.find((l) => l.kind === 'ai_write_timing');
  check('112b 每次成文留下分轮耗时账（总时长 / 首字 / 直连与慢通道分量可核对）',
    !!tl && tl.context.total_ms === sum.total_ms && tl.context.ttft_ms === 2100
      && tl.context.direct_ms === 31700 && tl.context.phases.length === 2 && tl.context.draft_key === gen.draft_key,
    JSON.stringify(tl && tl.context));
  P.state.pendingAIFinal('insert');
  await pending;
  const adopt = posts.find((p) => p.action === 'adopt');
  check('112c 采纳行与生成行共用 draft_key（口径 B 交付时间 = 两行时间之差，可直接算出来）',
    !!adopt && adopt.draft_key === gen.draft_key && String(adopt.draft_key || '') !== '',
    JSON.stringify(posts.map((p) => ({ a: p.action, k: p.draft_key }))));
  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  sandbox.reportClientLog = savedReport;
  P.state.aiContext = savedContext;
}

// --- 13) 空回复阶梯与「思考 + 正文」额度：非流式直连路径 ---
// 依据（真实库 + 真实日志，2026-09-21）：7 次空回复**全部**来自非流式路径（成文流式 0 次），
// 其中同一天两条完整失败链，每次都是「1500 被思考吃光 → 8192 又被吃光 → 换 low + 8192 还是被吃光
// → 回退精写内核」，一个 gap≈250 字的补足白等 2–6 分钟。
// 另据本函数头注释：它一直写着"放宽输出上限再试一次；只有仍为空时才降思考预算兜底"，
// 但实现在 budgetExhausted 时**跳过**了保持原强度的那次重试 —— 实现与自己的描述自相矛盾。
{
  const savedApi = sandbox.api;
  const savedReport = sandbox.reportClientLog;
  const savedConfigs = P.state.apiConfigs;
  const savedActive = P.state.activeConfigId;
  const savedToast = sandbox.toast;
  const bodies = [];
  const logs = [];
  sandbox.api = async (p, o = {}) => {
    if (String(p).startsWith('/ai/write')) {
      bodies.push(o.body);
      return {
        reply: '',
        raw: {
          choices: [{ finish_reason: 'length' }],
          usage: { completion_tokens: 1500, completion_tokens_details: { reasoning_tokens: 1500 } }
        }
      };
    }
    return {};
  };
  sandbox.reportClientLog = (o) => { logs.push(o); return savedReport && savedReport(o); };
  sandbox.toast = () => {};
  P.state.apiConfigs = [{ id: 7, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 393216 }];
  P.state.activeConfigId = 7;

  const empty = await P.directAIWrite([{ role: 'user', content: '续写' }], { model: 'deepseek-flash', maxTokens: 1500 });
  check('113a 预算被思考吃光时也走完整的 3 次阶梯（不再跳过"保强度"的那次重试）',
    empty === null && bodies.length === 3,
    JSON.stringify(bodies.map((b) => ({ e: b.reasoning_effort, m: b.max_tokens }))));
  check('113b 第一次重试保持原思考强度、只放宽输出上限（不拿降强度换速度）',
    bodies.length === 3 && bodies[0].reasoning_effort === undefined && bodies[1].reasoning_effort === undefined
      && Number(bodies[1].max_tokens) > Number(bodies[0].max_tokens),
    JSON.stringify(bodies.map((b) => ({ e: b.reasoning_effort, m: b.max_tokens }))));
  check('113c 只有第三次才允许受控降级到 low（前两次都是原强度）',
    bodies.length === 3 && bodies[2].reasoning_effort === 'low' && Number(bodies[2].max_tokens) === Number(bodies[1].max_tokens),
    JSON.stringify(bodies.map((b) => ({ e: b.reasoning_effort, m: b.max_tokens }))));
  const ladderLog = logs.find((l) => l.kind === 'ai_empty_ladder');
  check('113d 整条失败阶梯留一条可诊断的结构化日志（每次的额度 / 结束原因 / 思考 token 都在）',
    !!ladderLog && !!ladderLog.context && Array.isArray(ladderLog.context.attempts)
      && ladderLog.context.attempts.length === 3
      && ladderLog.context.attempts[0].reasoning_tokens === 1500
      && Number(ladderLog.context.base_max) === 1500 && Number(ladderLog.context.larger_max) === 8192,
    JSON.stringify(ladderLog && ladderLog.context));

  bodies.length = 0;
  logs.length = 0;
  sandbox.api = async (p, o = {}) => {
    if (String(p).startsWith('/ai/write')) {
      bodies.push(o.body);
      return { reply: '{"verdict":"pass"}', raw: { choices: [{ finish_reason: 'stop' }], usage: {} } };
    }
    return {};
  };
  const verdict = await P.verifyAIDraft(null, '正文正文', 3000);
  check('113e 质检轮的额度带上了思考余量（不再是连思考都不够的 1500）',
    !!verdict && bodies.length === 1 && Number(bodies[0].max_tokens) === P.withThinkingHeadroom(1500)
      && Number(bodies[0].max_tokens) >= 8192 + 1500,
    JSON.stringify({ v: verdict && verdict.pass, m: bodies.map((b) => b.max_tokens) }));
  check('113f 思考余量函数本身：只抬上限、封顶 16384（不凭空产生 token）',
    P.withThinkingHeadroom(1500) === 9692 && P.withThinkingHeadroom(8000) === 16192 && P.withThinkingHeadroom(100000) === 16384 && P.withThinkingHeadroom(0) === 8192,
    [P.withThinkingHeadroom(1500), P.withThinkingHeadroom(8000), P.withThinkingHeadroom(100000), P.withThinkingHeadroom(0)].join(','));
  // ── 去 AI 味 P0（2026-10-06）回归 ──────────────────────────────────────────
  check('113g 已取消按字数机械补足：续写提示词/两处补足轮/旧函数都不再存在',
    src.indexOf('withThinkingHeadroom(Math.ceil(gap * 2 + 1000))') === -1
      && src.indexOf('function buildAIWritingContinuationPrompt') === -1
      && src.indexOf('继续写本章正文') === -1,
    'hit=' + (src.split('withThinkingHeadroom(Math.ceil(gap * 2 + 1000))').length - 1));

  // P0-2：质检严格三态。空对象 / 无证据的 issues / 覆盖声明含 false 一律 unknown，绝不静默 pass。
  {
    const apiBackup = sandbox.api;
    const logBackup = sandbox.reportClientLog;
    sandbox.reportClientLog = () => {};
    const runVerify = async (reply) => {
      sandbox.api = async (p) => {
        if (String(p).startsWith('/ai/write')) return { reply, raw: { choices: [{ finish_reason: 'stop' }], usage: {} } };
        return {};
      };
      return P.verifyAIDraft(null, '正文正文', 3000);
    };
    const vEmpty = await runVerify('{}');
    check('P0-2a 质检返回空对象 → unknown（不再算 pass）',
      vEmpty.verdict === 'unknown' && vEmpty.pass === false, JSON.stringify({ v: vEmpty.verdict, pass: vEmpty.pass }));
    const vNoEvidence = await runVerify('{"verdict":"issues","issues":[]}');
    check('P0-2b verdict=issues 但 issues 为空 → unknown（有问题却无证据）',
      vNoEvidence.verdict === 'unknown' && vNoEvidence.pass === false, JSON.stringify({ v: vNoEvidence.verdict }));
    const vCov = await runVerify('{"verdict":"pass","coverage":{"story_state":false}}');
    check('P0-2c coverage 明确为 false → unknown（覆盖不全不算通过）',
      vCov.verdict === 'unknown' && vCov.pass === false, JSON.stringify({ v: vCov.verdict }));
    const covAll = JSON.stringify({ story_state: true, space: true, timeline: true, world_rules: true, chapter_boundary: true, style_structure: true });
    // anti-drift P0-4：缺 coverage 的 pass 不再算通过（"没逐项核验"就是没核验完）。
    const vNoCov = await runVerify('{"verdict":"pass"}');
    check('P0-2d0 缺 coverage 的 pass → unknown（覆盖未声明不算核验完）',
      vNoCov.verdict === 'unknown' && vNoCov.pass === false, JSON.stringify({ v: vNoCov.verdict }));
    const vPass = await runVerify(`{"verdict":"pass","coverage":${covAll}}`);
    check('P0-2d 显式 pass + 完整覆盖 仍是唯一"通过"态',
      vPass.verdict === 'pass' && vPass.pass === true, JSON.stringify({ v: vPass.verdict }));
    const vIssues = await runVerify(`{"verdict":"issues","issues":["中段时间线矛盾"],"coverage":${covAll}}`);
    check('P0-2e 有证据的 issues 正常成立',
      vIssues.verdict === 'issues' && vIssues.pass === false && vIssues.issues.length === 1, JSON.stringify({ v: vIssues.verdict }));
    sandbox.api = apiBackup;
    sandbox.reportClientLog = logBackup;
  }

  // P0-1/P0-3：篇幅只做诊断；提示词不再含全局硬配额。
  {
    const st = P.classifyChapterLength('一二三', 100, null);
    check('P0-1 篇幅不足但无漏写证据 → short_but_complete（不触发续写）',
      st.status === 'short_but_complete' && st.gap === 97, JSON.stringify(st));
    const stMiss = P.classifyChapterLength('一二三', 100, { issues: ['重要情节点遗漏：主角检测后的反应没写'] });
    check('P0-1b 质检指出漏写 → missing_content（交作者决定，不自动补）',
      stMiss.status === 'missing_content', JSON.stringify(stMiss));
    const bpPrompt = P.buildAIWritingBlueprintPrompt('续写本章', [], 2000, true);
    const prosePrompt = P.buildAIWritingProsePrompt('需求', { scene_goal: '开场' }, 2000);
    const reviewPrompt = P.buildAIReviewPrompt('正文');
    const allPrompts = [bpPrompt, prosePrompt, reviewPrompt].join('\n');
    check('P0-3 提示词不再出现全局硬配额（3～5 场景 / 系统 5～15 次 / 有效场景不足 3 个）',
      !/3～5\s*个场景/.test(allPrompts) && !/5～15/.test(allPrompts) && !/有效场景不足/.test(allPrompts),
      JSON.stringify({ bp: /3～5/.test(bpPrompt), prose: /5～15/.test(prosePrompt) }));
    check('P0-4 提示词使用统一策略源的无配额规则文本',
      bpPrompt.includes('场面数量按剧情需要决定') && prosePrompt.includes('目标字数是范围参考，不是配额')
        && reviewPrompt.includes('叙述诊断项'),
      JSON.stringify({ bp: bpPrompt.includes('场面数量按剧情需要决定') }));
  }

  // P0-4：前端兜底规则必须与 ai/writing/policy.mjs 真源逐条一致（防两侧漂移）。
  {
    const snap = writingPolicySnapshot();
    const norm = (r) => JSON.stringify({ id: r.id, type: r.type, scopes: [...r.scopes].sort(), priority: r.priority, text: r.text });
    const server = snap.rules.map(norm).sort();
    const front = [...P.WRITING_POLICY_FALLBACK_RULES].map(norm).sort();
    check('P0-4b 前端兜底规则与策略源真源逐条一致（id/type/scopes/priority/text）',
      snap.version === P.WRITING_POLICY_FALLBACK_VERSION
        && server.length === front.length && server.every((x, i) => x === front[i]),
      JSON.stringify({ server: server.length, front: front.length, version: snap.version }));
    // 服务端已编译分区优先：有 compiled 时不再本地编译（两端编译逻辑同源）。
    const savedWP = P.state.writingPolicy;
    P.state.writingPolicy = { version: 'x', rules: [], compiled: { preference: { draft: ['- 来自服务端'] }, diagnostic: {} } };
    check('P0-4c 有服务端已编译分区时优先使用（本地编译只作兜底）',
      P.writingPolicyLines('draft')[0] === '- 来自服务端', JSON.stringify(P.writingPolicyLines('draft')));
    P.state.writingPolicy = savedWP;
  }

  sandbox.api = savedApi;
  sandbox.reportClientLog = savedReport;
  sandbox.toast = savedToast;
  P.state.apiConfigs = savedConfigs;
  P.state.activeConfigId = savedActive;
}

// --- 14b) 流式成文的用量回传：把「预算到底花在哪了」变成可实测的数字 ---
// 依据（真实代码，先测量后优化）：server.js 的 callAIStream 早就把流式最后一个 chunk 的 usage
// 收进了 streamUsage（server.js:834 定义 / 880 赋值），却**从来没有向外传过**。于是两个直接决定
// 成文耗时的问题一直只能靠猜：
//   ① 前缀缓存命不命中（prompt_cache_hit_tokens）—— 长上下文的重复发送是成文时间的大头；
//   ② 思考吃掉了多少输出预算（reasoning_tokens）—— 空回复事故的根因就在这里（见上面 113 组）。
// 不把这两个数测出来，任何"提速"改动都无法证明自己真的省了时间、也没有多烧 token。
// 这一组钉住三段链路：服务端随 done 下发 → 客户端透传到返回值 → 落进成文耗时账本的成文轮。
{
  const savedFetch = sandbox.fetch;
  const savedTextDecoder = sandbox.TextDecoder;
  const savedReport = sandbox.reportClientLog;
  sandbox.TextDecoder = class { decode(bytes) { return bytes ? Buffer.from(bytes).toString('utf8') : ''; } };
  sandbox.reportClientLog = () => {};
  const sse = (frames) => {
    const bytes = Buffer.from(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), 'utf8');
    let sent = false;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) }) },
      json: async () => ({}), text: async () => ''
    };
  };
  const runOnce = async (frames) => {
    sandbox.fetch = async (url) => (String(url).includes('/api/ai/write_stream')
      ? sse(frames)
      : { ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
    P.state.aiTaskRunning = false;
    try {
      return { ok: true, value: await P.streamAIDirectWrite({ config_id: 1, messages: [{ role: 'user', content: 'x' }], max_tokens: 4096 }, '测试成文') };
    } catch (e) {
      return { ok: false, error: e };
    }
  };
  const liveUsage = {
    prompt_tokens: 12980, prompt_cache_hit_tokens: 11520,
    completion_tokens: 4210, completion_tokens_details: { reasoning_tokens: 1830 }
  };
  const withUsage = await runOnce([{ delta: '正文一句' }, { done: true, text: '正文一句', usage: liveUsage }]);
  check('114a 服务端随 done 下发的用量被如实透传（缓存命中 / 思考 token 都留得下来）',
    withUsage.ok && !!withUsage.value.usage
      && withUsage.value.usage.prompt_cache_hit_tokens === 11520
      && withUsage.value.usage.completion_tokens_details.reasoning_tokens === 1830,
    JSON.stringify(withUsage.ok ? withUsage.value.usage : String(withUsage.error)));
  // 阴性对照：旧服务端（done 帧不带 usage）必须记 null —— 宁可"这次没数"，也不能编一个看起来正常的数。
  const noUsage = await runOnce([{ delta: '旧服务端正文' }, { done: true, text: '旧服务端正文' }]);
  check('114b 旧服务端不下发用量时记 null（不编造、不拿 0 冒充实测值）',
    noUsage.ok && noUsage.value.usage === null && noUsage.value.text === '旧服务端正文',
    JSON.stringify(noUsage.ok ? noUsage.value.usage : String(noUsage.error)));

  // 跨文件契约：DOM 桩只能证明"收到 usage 会透传"，证明不了服务端真的发了 —— 所以这里直接读 server.js。
  // 三处缺一不可：① 流式收尾把 usage 交给调用方；② 路由注册回调；③ done 帧带上它。
  const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');
  check('114c 服务端确实把流式用量与终止原因随 done 下发（回流 + 回调 + 下发三处齐全）',
    serverSrc.includes('if (streamUsage && typeof options.onUsage === \'function\') options.onUsage(streamUsage);')
      && serverSrc.includes('onUsage: (u) => { usage = u; }')
      && /send\(\{\s*done: true, text, scan, usage,/.test(serverSrc)
      && serverSrc.includes('generation_status: generationStatus'),
    JSON.stringify({
      emit: serverSrc.includes('options.onUsage(streamUsage)'),
      wire: serverSrc.includes('onUsage: (u) => { usage = u; }'),
      frame: /send\(\{\s*done: true, text, scan, usage,/.test(serverSrc),
      termination: serverSrc.includes('generation_status: generationStatus')
    }));

  // 成文耗时账本：拿到了 usage 还必须真的记下来，否则"测到了"等于白测。
  const measured = P.newWriteTiming();
  measured.round('prose', 1234, { via: 'direct', ttft_ms: 900, chars: 3000, prompt_tokens: 12980, cached_tokens: 11520, completion_tokens: 4210, reasoning_tokens: 1830 });
  const prosePhase = measured.summary().phases.find((p) => p.name === 'prose') || {};
  check('114d 成文轮的账本保留 token 明细（缓存命中与思考占比能逐轮核对）',
    prosePhase.cached_tokens === 11520 && prosePhase.reasoning_tokens === 1830 && prosePhase.prompt_tokens === 12980,
    JSON.stringify(prosePhase));
  check('114e 前端接线完整：成文轮把 usage 展开进账本，非流式留痕也带上输入侧用量',
    src.includes('const proseUsage = proseData.usage || null;')
      && src.includes('...proseTokens')
      && src.includes('promptTokens: Number.isFinite(Number(usage.prompt_tokens))')
      && src.includes('cachedTokens: Number.isFinite(Number(usage.prompt_cache_hit_tokens))')
      && src.includes('prompt_tokens: meta.promptTokens')
      && src.includes('cached_tokens: meta.cachedTokens'),
    '');

  sandbox.fetch = savedFetch;
  sandbox.TextDecoder = savedTextDecoder;
  sandbox.reportClientLog = savedReport;
}

// --- 15) 取消 / 超时不再丢已生成的正文（P0-3） ---
// 背景：一次成文要跑 30s–6min。此前点「停止」或连接中断时，**已经写出来的正文连同进度卡一起被丢掉**，
// 错误文案自己都写着"白等" —— 而这是口径 B（点击 → 真正拿到能用的稿子）上最贵的一种损失：
// 机器时间白烧了，作者手里还什么都没有。
// 现在的口径：够长就落成草稿（**只保存、不应用**，正文永远由作者自己决定要不要写回），
// 并如实告诉作者去哪里取；碎片段不存 —— getLatestDraft 只取最新一份，一次误点「停止」
// 不该把上一份好稿从「取回生成稿」里顶掉。
{
  const savedFetch = sandbox.fetch;
  const savedDecoder = sandbox.TextDecoder;
  const savedReport = sandbox.reportClientLog;
  const savedToast = sandbox.toast;
  const savedApi = sandbox.api;
  const savedConfirm = sandbox.showBlueprintConfirm;
  const savedCardFn = sandbox.showAITaskProgress;
  const savedDirect = sandbox.directAIWrite;
  const savedApply = sandbox.applyAIWritingArticle;
  // ⚠️ 全局 DOM 桩的 AbortController 只有 signal、没有 abort()：真实浏览器里点「停止」会调用
  // controller.abort()，在这套桩里直接 TypeError（本测试第一版就崩在 app.js:4740）。
  // 只在本段换成"有 abort() 的最小实现"，不碰全局桩 —— 其他段不走取消路径，改全局是没必要的面。
  const savedAbort = sandbox.AbortController;
  const drafts = [];
  let capturedCancel = null;
  let lastToasts = [];
  let applyCalls = 0;

  P.state.aiContext = { assembled: '上下文', context_manifest: [], context_stats: { truncatedLayers: 0 } };
  P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
  P.state.activeConfigId = 1;
  P.state.currentChapterId = 107;
  P.state.workId = 2;
  P.state.work = { id: 2, title: '测试作品' };
  P.state.chapters = [{ id: 107, title: '第107章', content: '<p>原文</p>' }];
  containers['#editor-content'] = mkEl('editor-content');
  containers['#editor-content'].innerHTML = '<p>原文</p>';
  containers['#editor-content'].dataset = { chapterId: '107' };

  sandbox.TextDecoder = class { decode(b) { return b ? Buffer.from(b).toString('utf8') : ''; } };
  sandbox.reportClientLog = () => {};
  sandbox.toast = (m) => { lastToasts.push(String(m)); };
  // 蓝图轮直连返回一份合法蓝图，并跳过确认弹窗 —— 这样才走得到成文轮（被测的那一轮）。
  sandbox.directAIWrite = async () => '【蓝图】{"scene_goal":"取消测试","plot_points":"一","hook":"钩"}';
  sandbox.showBlueprintConfirm = async (bp) => ({ ...bp, skip: false });
  sandbox.api = async (p, o = {}) => {
    if (p === '/novel/draft') { drafts.push(o && o.body); return { ok: true, chars: String((o && o.body && o.body.content) || '').length }; }
    return savedApi(p, o);
  };
  sandbox.applyAIWritingArticle = async (...a) => { applyCalls += 1; return savedApply(...a); };
  sandbox.AbortController = class { constructor() { this.signal = {}; this.aborted = false; } abort() { this.aborted = true; } };
  sandbox.showAITaskProgress = (label) => {
    const c = savedCardFn(label);
    const orig = c.setCancel;
    c.setCancel = (fn) => { if (fn) capturedCancel = fn; return orig.call(c, fn); };
    return c;
  };
  // 卡住的 SSE：先吐一段正文，然后**一直不结束** —— 直到测试替作者点「停止」，或模拟断线。
  const heldStream = (firstChunk, mode) => {
    let release = null;
    const gate = new Promise((r) => { release = r; });
    let sent = false;
    return {
      release,
      resp: {
        ok: true, status: 200,
        body: { getReader: () => ({ read: async () => {
          if (!sent) { sent = true; return { done: false, value: Buffer.from('data: ' + JSON.stringify({ delta: firstChunk }) + '\n\n', 'utf8') }; }
          await gate;
          const err = new Error(mode === 'abort' ? 'aborted' : 'socket hang up');
          err.name = mode === 'abort' ? 'AbortError' : 'TypeError';
          throw err;
        } }) },
        json: async () => ({}), text: async () => ''
      }
    };
  };
  const runHeld = async (held, cancelIt) => {
    containers['#modal-root'].innerHTML = '';
    sandbox.fetch = async (url, opts) => (String(url).includes('/api/ai/write_stream') ? held.resp : savedFetch(url, opts));
    capturedCancel = null;
    lastToasts = [];
    const p = P.performToolbarAIWrite('续写本章').catch(() => {});
    // 等成文轮真的挂上取消回调（蓝图轮不注册取消，所以拿到的一定是成文轮那一个）
    for (let i = 0; i < 400 && !capturedCancel; i += 1) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 40)); // 让第一段正文真的进到账本
    if (cancelIt && capturedCancel) capturedCancel();
    held.release();
    await p;
  };

  const heldA = heldStream('甲'.repeat(260), 'abort');
  await runHeld(heldA, true);
  check('115a 点「停止」后已生成的正文不再被销毁（落成草稿，且只保存、不应用）',
    drafts.length === 1 && Number(drafts[0].chapter_id) === 107 && String(drafts[0].content).length >= 260 && applyCalls === 0,
    JSON.stringify({ n: drafts.length, ch: drafts[0] && drafts[0].chapter_id, len: drafts[0] && String(drafts[0].content).length, apply: applyCalls }));
  check('115b 取消提示如实告诉作者去哪里取回（不再只有一句"已取消"）',
    lastToasts.some((t) => t.includes('已取消 AI 写作') && t.includes('取回生成稿')),
    JSON.stringify(lastToasts));
  check('115c 取消仍然是"取消"语义：不弹错误框',
    capturedCancel !== null && !String(containers['#modal-root'].innerHTML).includes('AI 写作未完成'),
    JSON.stringify({ cancelHooked: capturedCancel !== null, modal: String(containers['#modal-root'].innerHTML).slice(0, 60) }));

  const heldB = heldStream('乙'.repeat(20), 'abort');
  drafts.length = 0;
  await runHeld(heldB, true);
  check('115d 误点「停止」产生的碎片不落草稿（否则会顶掉「取回生成稿」里的上一份好稿）',
    drafts.length === 0 && lastToasts.some((t) => t === '已取消 AI 写作'),
    JSON.stringify({ drafts: drafts.length, toast: lastToasts }));

  const heldC = heldStream('丙'.repeat(260), 'broken');
  drafts.length = 0;
  await runHeld(heldC, false);
  check('115e 断流/超时同样保住已写出的部分，且错误弹窗说明草稿去处',
    drafts.length === 1 && String(containers['#modal-root'].innerHTML).includes('AI 写作未完成')
      && String(containers['#modal-root'].innerHTML).includes('取回生成稿'),
    JSON.stringify({ drafts: drafts.length, modal: String(containers['#modal-root'].innerHTML).replace(/<[^>]*>/g, ' ').slice(0, 120) }));

  sandbox.fetch = savedFetch;
  sandbox.TextDecoder = savedDecoder;
  sandbox.reportClientLog = savedReport;
  sandbox.toast = savedToast;
  sandbox.api = savedApi;
  sandbox.showBlueprintConfirm = savedConfirm;
  sandbox.showAITaskProgress = savedCardFn;
  sandbox.directAIWrite = savedDirect;
  sandbox.applyAIWritingArticle = savedApply;
  sandbox.AbortController = savedAbort;
}

// --- 15b) 回归（2026-10-01 实测缺陷）：取回生成稿必须把**纯文本**转成段落 HTML ---
// 现场：AI 成文的草稿是以纯文本（`\n\n` 分段，无任何 <p>）落库的，而「取回生成稿」把草稿原文
// 直接 POST 给 /novel/chapter_save，于是正文被写成一整段 —— 浏览器把 147 处换行全部折叠，
// 作者看到的就是"取回正文后没有重新排版"（第一章走 AI 结果应用那条路却排版正常，差别就在这次转换）。
{
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedConfirm = sandbox.confirm;
  const savedDraft = P.state.chapterDraft;
  const savedChapterId = P.state.currentChapterId;
  const savedChapters = P.state.chapters;

  const plainDraft = '第一段正文。\n\n第二段正文，带一个行内换行。\n这里接上一行。\n\n第三段正文。';
  const posts = [];
  sandbox.api = async (p, o = {}) => {
    if (String(p) === '/novel/chapter_save') { posts.push(o && o.body); return { ok: true, version_id: 9 }; }
    return savedApi(p, o);
  };
  sandbox.toast = () => {};
  sandbox.confirm = () => true; // 取回前会问"覆盖当前正文吗"，测试里直接确认
  P.state.currentChapterId = 107;
  P.state.chapters = [{ id: 107, title: '第107章', content: '' }];
  P.state.chapterDraft = { chapter_id: 107, chars: plainDraft.length, content: plainDraft };

  let restoreErr = '';
  try { await P.restoreChapterDraft(); } catch (e) { restoreErr = e.message; }
  const body = posts[0] || {};
  check('115f 取回生成稿时把纯文本草稿转成段落 HTML（<p> 齐备，不再是裸换行）',
    !restoreErr && String(body.content || '').includes('<p>第一段正文。</p>') && String(body.content || '').includes('<p>第三段正文。</p>'),
    `err=${restoreErr} content=${JSON.stringify(String(body.content || '').slice(0, 90))}`);
  check('115g 段落内的单换行保留为 <br>（不被压平、也不被拆成两段）',
    String(body.content || '').includes('带一个行内换行。<br>这里接上一行。'),
    JSON.stringify(String(body.content || '').slice(0, 160)));
  check('115h 已经是 HTML 的草稿原样写回（不二次包装）',
    await (async () => {
      posts.length = 0;
      P.state.chapterDraft = { chapter_id: 107, chars: 4, content: '<p>已是 HTML。</p>' };
      try { await P.restoreChapterDraft(); } catch (_) { return false; }
      return String((posts[0] || {}).content || '') === '<p>已是 HTML。</p>';
    })());

  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  sandbox.confirm = savedConfirm;
  P.state.chapterDraft = savedDraft;
  P.state.currentChapterId = savedChapterId;
  P.state.chapters = savedChapters;
}

// --- 15c) 回归（2026-10-04，作者报障）：生成稿那条提示必须有「关闭」出口 ---
// 现场：编辑器上方的「🗂 有未应用的生成稿（219 字，22:48:44）」只有「取回生成稿 / 预览」，
// 作者明确不要这一版时无处可点 —— 那条提示会一直挂着（"永远也不想要这个版本"却没有关闭按钮）。
// 判据不是"按钮长得像关闭"，而是：① 点它真的落到专用接口且带的是这一份的 id；
// ② 本地与服务端同步（提示立刻消失）；③ 它**不是写路径**（正文一个字都不动）；
// ④ 取消 = 什么都不发生（误点不丢稿）。
{
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedConfirm = sandbox.confirm;
  const savedDraft = P.state.chapterDraft;
  const savedChapterId = P.state.currentChapterId;
  const savedChapters = P.state.chapters;
  const savedJobs = P.state.chapterJobs;
  const savedReview = P.state.chapterReview;

  const draft = { id: 49, chapter_id: 121, chars: 219, content: '<p>AI 写的那一版。</p>', created_at: '2026-10-02T14:48:44.000Z' };
  const chapter = { id: 121, title: '第三章', content: '<p>正文</p>' };
  P.state.currentChapterId = 121;
  P.state.chapters = [chapter];
  P.state.chapterDraft = { ...draft };
  P.state.chapterReview = null;
  P.state.chapterJobs = [];
  P.state.editorEmptyBlocked = null;
  P.state.editorSaveFailedSnapshot = null;

  const barHtml = P.recoveryBarHtml(chapter);
  check('P-DISMISS-1 生成稿那条上同时有「取回生成稿 / 预览 / 关闭」（关闭不再缺失）',
    barHtml.includes('data-action="restore-draft"') && barHtml.includes('data-action="preview-draft"')
    && barHtml.includes('data-action="dismiss-draft"'), barHtml.slice(0, 200));

  const calls = [];
  const box = mkEl('chapter-recovery', 'div');
  sandbox.api = async (p, o = {}) => {
    calls.push({ p: String(p), o });
    if (String(p) === '/novel/draft/dismiss') return { ok: true, dismissed: 1, draft: null };
    return { ok: true };
  };
  sandbox.toast = () => {};
  sandbox.confirm = () => true; // 关闭前会问一句；测试里直接确认
  let err = '';
  try { await P.handleAction('dismiss-draft', { dataset: { action: 'dismiss-draft' } }); } catch (e) { err = String(e && e.message); }
  const dismissCall = calls.find((c) => c.p === '/novel/draft/dismiss');
  check('P-DISMISS-2 「关闭」落在专用接口上，且带的是**这一份**草稿的 id',
    !err && !!dismissCall && Number(dismissCall.o?.body?.chapter_id) === 121 && Number(dismissCall.o?.body?.draft_id) === 49,
    err || JSON.stringify(calls.map((c) => c.p)));
  check('P-DISMISS-3 关闭后本地立刻同步：那条提示从恢复条上消失（不必等切章/刷新）',
    P.state.chapterDraft === null && !P.recoveryBarHtml(chapter).includes('未应用的生成稿')
    && !String(box.innerHTML).includes('未应用的生成稿'), String(box.innerHTML).slice(0, 160));
  check('P-DISMISS-4 关闭**不是写路径**：没有任何正文写入请求（不影响正常写作）',
    calls.length > 0 && calls.every((c) => !/chapter_save|\/novel\/adopt|\/chapters\//.test(c.p)),
    JSON.stringify(calls.map((c) => c.p)));

  // 服务端若回话说"还剩更早的一份"，界面按服务端真值显示它 —— 不自己猜、也不静默吞掉
  calls.length = 0;
  sandbox.api = async (p, o = {}) => {
    calls.push({ p: String(p), o });
    if (String(p) === '/novel/draft/dismiss') {
      return { ok: true, dismissed: 1, draft: { id: 40, chapter_id: 121, chars: 88, content: '<p>更早的一版。</p>', created_at: '2026-09-01T10:00:00.000Z' } };
    }
    return { ok: true };
  };
  P.state.chapterDraft = { ...draft };
  await P.handleAction('dismiss-draft', { dataset: { action: 'dismiss-draft' } });
  check('P-DISMISS-5 关闭后若还有更早的未应用草稿，界面按服务端真值显示它（不静默藏掉）',
    Number(P.state.chapterDraft?.id) === 40 && String(box.innerHTML).includes('88 字'), String(box.innerHTML).slice(0, 160));

  // 反悔/误点：确认框里选取消 → 一个请求都不发，草稿原地不动
  calls.length = 0;
  sandbox.confirm = () => false;
  P.state.chapterDraft = { ...draft };
  await P.handleAction('dismiss-draft', { dataset: { action: 'dismiss-draft' } });
  check('P-DISMISS-6 确认框里选「取消」时不发任何请求、草稿原样留着（误点不丢稿）',
    calls.length === 0 && Number(P.state.chapterDraft?.id) === 49, JSON.stringify(calls.map((c) => c.p)));

  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  sandbox.confirm = savedConfirm;
  P.state.chapterDraft = savedDraft;
  P.state.currentChapterId = savedChapterId;
  P.state.chapters = savedChapters;
  P.state.chapterJobs = savedJobs;
  P.state.chapterReview = savedReview;
}

// --- 15d) 同一类缺口的第二处：长任务那条「⏳ AI 写作：已完成，结果待应用 · 产出 N 字符」 ---
// 现场（作者截图）：同一条恢复条上挂着三条「已完成，结果待应用」（1711 / 75 / 135 字符），
// 只有「取回结果并应用」——同样没有"这结果我不要了"的出口，它们就一直挂在那儿。
// 判据：① 已完成/失败的行有关闭、**正在跑的行没有**（跑着的只能停止/接回）；
// ② 关闭要等 /harness/mark_applied 成功后才收起本行；③ 服务端拒绝时本行必须留着。
{
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedConfirm = sandbox.confirm;
  const savedJobs = P.state.chapterJobs;
  const savedChapterId = P.state.currentChapterId;
  const savedChapters = P.state.chapters;
  const savedDraft = P.state.chapterDraft;
  const savedReview = P.state.chapterReview;

  const chapter = { id: 119, title: '第119章', content: '<p>正文</p>' };
  const doneJob = { id: 'job-done-1', chapter_id: 119, kind: 'prose', stage: 'AI 写作', status: 'done', has_output: true, output_chars: 1711 };
  const failedJob = { id: 'job-failed-1', chapter_id: 119, kind: 'prose', stage: 'AI 写作', status: 'failed', has_output: false, output_chars: 0, error: 'spawn EPERM' };
  const runningJob = { id: 'job-run-1', chapter_id: 119, kind: 'prose', stage: 'AI 写作', status: 'running', resumable: true, has_output: false, output_chars: 0 };
  P.state.currentChapterId = 119;
  P.state.chapters = [chapter];
  P.state.chapterDraft = null;
  P.state.chapterReview = null;
  P.state.chapterJobs = [runningJob, doneJob, failedJob];
  P.state.editorEmptyBlocked = null;
  P.state.editorSaveFailedSnapshot = null;

  const bar = P.recoveryBarHtml(chapter);
  check('P-DISMISS-7 已完成/失败的任务行都有「关闭」，正在跑的那行没有（跑着的只能停止/接回）',
    bar.includes('data-action="dismiss-job" data-id="job-done-1"')
    && bar.includes('data-action="dismiss-job" data-id="job-failed-1"')
    && !bar.includes('data-action="dismiss-job" data-id="job-run-1"')
    && bar.includes('data-action="resume-job" data-id="job-run-1"'),
    bar.slice(0, 260));

  const box = mkEl('chapter-recovery', 'div');
  const calls = [];
  const msgs = [];
  sandbox.toast = (m) => { msgs.push(String(m)); };
  sandbox.confirm = () => true;
  sandbox.api = async (p, o = {}) => { calls.push({ p: String(p), o }); return { ok: true }; };
  await P.handleAction('dismiss-job', { dataset: { action: 'dismiss-job', id: 'job-done-1' } });
  check('P-DISMISS-8 关闭一条结果：落到 /harness/mark_applied（带这条 job id），成功后本行从恢复条上收起',
    calls.length === 1 && calls[0].p === '/harness/mark_applied' && calls[0].o?.body?.job_id === 'job-done-1'
    && !P.state.chapterJobs.some((j) => j.id === 'job-done-1')
    && !String(box.innerHTML).includes('job-done-1') && String(box.innerHTML).includes('job-failed-1'),
    JSON.stringify({ calls: calls.map((c) => c.p), left: (P.state.chapterJobs || []).map((j) => j.id) }));

  // 失败态：服务端没答应（例如服务端还是旧代码 → 404 API not found）时，本地那一行**必须留着**，
  // 否则作者看到"关掉了"，刷新后它又回来 —— 那比不关更糟。
  calls.length = 0;
  msgs.length = 0;
  sandbox.api = async (p) => { calls.push({ p: String(p) }); const e = new Error('API not found'); e.status = 404; throw e; };
  P.state.chapterJobs = [doneJob];
  await P.handleAction('dismiss-job', { dataset: { action: 'dismiss-job', id: 'job-done-1' } });
  check('P-DISMISS-9 服务端拒绝时不移除本地那一行，并明确报错（不允许"关了又自己回来"）',
    P.state.chapterJobs.some((j) => j.id === 'job-done-1') && msgs.some((m) => m.includes('关闭失败')),
    JSON.stringify({ jobs: P.state.chapterJobs.map((j) => j.id), msgs }));

  calls.length = 0;
  sandbox.confirm = () => false;
  await P.handleAction('dismiss-job', { dataset: { action: 'dismiss-job', id: 'job-done-1' } });
  check('P-DISMISS-10 取消确认时不发任何请求、那一行还在（误点不丢结果）',
    calls.length === 0 && P.state.chapterJobs.some((j) => j.id === 'job-done-1'), JSON.stringify(calls.map((c) => c.p)));

  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  sandbox.confirm = savedConfirm;
  P.state.chapterJobs = savedJobs;
  P.state.currentChapterId = savedChapterId;
  P.state.chapters = savedChapters;
  P.state.chapterDraft = savedDraft;
  P.state.chapterReview = savedReview;
}

// --- 15d-2) 刷新后**自动**接回在跑的任务（2026-10-13）---
// 背景：任务执行体早已不绑 HTTP 请求（server.js 的作业设施），刷新不会杀它，
// 但页面与它之间的联系会丢（进度 / 轮询 / 完成后的落地回调全在页面内存里）。
// 旧行为只给一个「接回进度」按钮，作者不点就永远看不到结果 —— 观感就是"刷新就断"。
// 判据：自动接回必须**安静且克制**：只在没有任务在跑时、只接还在跑的、同一条只接一次。
{
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedJobs = P.state.chapterJobs;
  const savedRunning = P.state.aiTaskRunning;
  const savedChapterId = P.state.currentChapterId;

  const runningJob = { id: 'job-auto-1', chapter_id: 121, kind: 'prose', stage: 'AI 写作', status: 'running', resumable: true, has_output: false };
  const queuedJob = { id: 'job-auto-2', chapter_id: 121, kind: 'prose', stage: 'AI 写作', status: 'queued', resumable: true, has_output: false };
  const doneJob = { id: 'job-auto-3', chapter_id: 121, kind: 'prose', status: 'done', resumable: false, has_output: true };
  const interruptedJob = { id: 'job-auto-4', chapter_id: 121, kind: 'prose', status: 'interrupted', resumable: false, has_output: false };

  const probeReattach = async (jobs, { aiRunning = false } = {}) => {
    const hits = [];
    sandbox.api = async (path, opts) => {
      hits.push(String(path));
      if (String(path).includes('/harness/recovered')) {
        // 只回一条可接回的任务；其余字段按服务端形状给足。
        return { job: { id: 'job-auto-1', chapter_id: 121, kind: 'prose', status: 'running', resumable: true, chapter_id: 121 } };
      }
      return null;
    };
    sandbox.toast = () => {};
    P.state.chapterJobs = jobs;
    P.state.aiTaskRunning = aiRunning;
    P.state.currentChapterId = 121;
    try { sandbox.sessionStorage.clear(); } catch (_) { /* 沙箱存储不可用则跳过 */ }
    const fn = P.autoResumeChapterJob;
    if (typeof fn !== 'function') return { missing: true, hits };
    await fn();
    // 让 fire-and-forget 的接回有机会发出请求
    await new Promise((r) => setTimeout(r, 0));
    return { missing: false, hits };
  };

  const onlyRunning = await probeReattach([runningJob, doneJob, interruptedJob]);
  check('AR-1 刷新后本章有「在跑」的任务 → 自动发起接回（不再等作者点按钮）',
    !onlyRunning.missing && onlyRunning.hits.some((u) => u.includes('/harness/recovered')),
    JSON.stringify(onlyRunning.missing ? 'autoResumeChapterJob 不存在' : onlyRunning.hits.slice(0, 4)));

  const quiet = await probeReattach([doneJob, interruptedJob]);
  check('AR-2 阴性对照：只有「已完成 / 已中断」的任务 → 不自动接（那要作者裁决：取回 / 重试 / 放弃）',
    !quiet.missing && !quiet.hits.some((u) => u.includes('/harness/recovered')),
    JSON.stringify(quiet.hits.slice(0, 4)));

  const busy = await probeReattach([runningJob], { aiRunning: true });
  check('AR-3 阴性对照：已有 AI 任务在跑 → 不抢锁、不自动接（复用既有互斥语义，不新造状态）',
    !busy.missing && !busy.hits.some((u) => u.includes('/harness/recovered')),
    JSON.stringify(busy.hits.slice(0, 4)));

  // 同一条 job 在一次页面生命里只自动接一次：否则 render → resume → render 会反复触发。
  const twice = await probeReattach([runningJob]);
  const firstHits = twice.hits.filter((u) => u.includes('/harness/recovered')).length;
  P.state.chapterJobs = [runningJob];
  P.state.aiTaskRunning = false;
  if (typeof P.autoResumeChapterJob === 'function') await P.autoResumeChapterJob();
  await new Promise((r) => setTimeout(r, 0));
  const secondHits = twice.hits.filter((u) => u.includes('/harness/recovered')).length;
  check('AR-4 同一条任务只自动接回一次（否则 render→接回→render 会反复触发）',
    !twice.missing && firstHits === 1 && secondHits === 1,
    JSON.stringify({ firstHits, secondHits }));

  const many = await probeReattach([runningJob, queuedJob]);
  check('AR-5 同时有多条在跑时只接**一条**（不并发抢模型槽位）',
    !many.missing && many.hits.filter((u) => u.includes('/harness/recovered')).length === 1,
    JSON.stringify(many.hits.slice(0, 4)));

  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  P.state.chapterJobs = savedJobs;
  P.state.aiTaskRunning = savedRunning;
  P.state.currentChapterId = savedChapterId;
  try { sandbox.sessionStorage.clear(); } catch (_) { /* 同上 */ }
}

// --- 15e) 第三处（同一形状的最后一个出口）：🔍 上次审稿 那一条 ---
// 现场：恢复条上「🔍 上次审稿（N 个问题，时间）」同样只有「查看」——作者看过、不想再看到时，
// 那条提示会一直挂着（审稿记录每章保留最近 10 份，于是它总能"顶上来"）。
// 判据：① 那行有关闭；② dismissed 的记录**不再渲染**（关掉是真关掉，不是只改个状态）；
// ③ 关闭等服务端确认，失败保留本行；④ 取消＝什么都不发生。
{
  const savedApi = sandbox.api;
  const savedToast = sandbox.toast;
  const savedConfirm = sandbox.confirm;
  const savedReview = P.state.chapterReview;
  const savedJobs = P.state.chapterJobs;
  const savedChapterId = P.state.currentChapterId;
  const savedChapters = P.state.chapters;
  const savedDraft = P.state.chapterDraft;
  const savedEmpty = P.state.editorEmptyBlocked;
  const savedFailed = P.state.editorSaveFailedSnapshot;

  const chapter = { id: 121, title: '第三章', content: '<p>正文</p>' };
  const review = { id: 77, chapter_id: 121, issue_count: 3, parsed: true, dismissed: 0, created_at: '2026-10-02T13:42:59.367Z' };
  P.state.currentChapterId = 121;
  P.state.chapters = [chapter];
  P.state.chapterDraft = null;
  P.state.chapterReview = { ...review };
  P.state.chapterJobs = [];
  P.state.editorEmptyBlocked = null;
  P.state.editorSaveFailedSnapshot = null;

  const withRow = P.recoveryBarHtml(chapter);
  check('P-DISMISS-11 审稿那条上有「查看 / 关闭」（关闭不再缺失）',
    withRow.includes('data-action="open-last-review"') && withRow.includes('data-action="dismiss-review"'),
    withRow.slice(0, 200));
  // 判据要落在"渲染结果"上，而不是"状态字段被改了"：只有那一条从 HTML 里真的没了，才算关掉。
  P.state.chapterReview = { ...review, dismissed: 1 };
  check('P-DISMISS-12 dismissed=1 的审稿不再渲染那一条（它是唯一一条时，整条恢复条随之消失）',
    P.recoveryBarHtml(chapter) === '', JSON.stringify(P.recoveryBarHtml(chapter)));
  P.state.chapterReview = { ...review };

  const box = mkEl('chapter-recovery', 'div');
  const calls = [];
  const msgs = [];
  sandbox.toast = (m) => { msgs.push(String(m)); };
  sandbox.confirm = () => true;
  sandbox.api = async (p, o = {}) => {
    calls.push({ p: String(p), o });
    if (String(p) === '/novel/review/dismiss') return { ok: true, dismissed: 1, review: { ...review, dismissed: 1 } };
    return { ok: true };
  };
  await P.handleAction('dismiss-review', { dataset: { action: 'dismiss-review', id: '77' } });
  check('P-DISMISS-13 关闭审稿提示：落到 /novel/review/dismiss（带这一章的 review id），成功后本地同步、那行消失',
    calls.length === 1 && calls[0].p === '/novel/review/dismiss'
    && Number(calls[0].o?.body?.chapter_id) === 121 && Number(calls[0].o?.body?.review_id) === 77
    && Number(P.state.chapterReview?.dismissed) === 1
    && !String(box.innerHTML).includes('上次审稿'),
    JSON.stringify({ calls: calls.map((c) => c.p), dismissed: P.state.chapterReview?.dismissed }));

  // 失败态：服务端没答应 → 本地那一条必须留着（否则刷新后它又出现）
  calls.length = 0;
  msgs.length = 0;
  sandbox.api = async (p) => { calls.push({ p: String(p) }); const e = new Error('API not found'); e.status = 404; throw e; };
  P.state.chapterReview = { ...review };
  await P.handleAction('dismiss-review', { dataset: { action: 'dismiss-review', id: '77' } });
  check('P-DISMISS-14 服务端拒绝时不收起本行，并明确报错（避免"关了又回来"）',
    Number(P.state.chapterReview?.dismissed) === 0 && msgs.some((m) => m.includes('关闭失败')) && P.recoveryBarHtml(chapter).includes('上次审稿'),
    JSON.stringify({ dismissed: P.state.chapterReview?.dismissed, msgs }));

  calls.length = 0;
  sandbox.confirm = () => false;
  await P.handleAction('dismiss-review', { dataset: { action: 'dismiss-review', id: '77' } });
  check('P-DISMISS-15 取消确认时不发请求、那一条还在（误点不丢报告）',
    calls.length === 0 && Number(P.state.chapterReview?.dismissed) === 0, JSON.stringify(calls.map((c) => c.p)));

  sandbox.api = savedApi;
  sandbox.toast = savedToast;
  sandbox.confirm = savedConfirm;
  P.state.chapterReview = savedReview;
  P.state.chapterJobs = savedJobs;
  P.state.currentChapterId = savedChapterId;
  P.state.chapters = savedChapters;
  P.state.chapterDraft = savedDraft;
  P.state.editorEmptyBlocked = savedEmpty;
  P.state.editorSaveFailedSnapshot = savedFailed;
}

// --- P-MODAL-1（2026-10-04 作者报障）：AI 写作的提问窗口不该被"点到窗口外面"关掉 ---
// 现场：提问窗口正等着他回答，鼠标一滑点到遮罩上，窗口就关了 —— 而关掉等于把 pending 解析成
// null（整次写作取消），作者什么意图都没表达。已有的机制是 openModal 的 protectedBackdrop
// （点遮罩只提示、不关闭），但那两个 AI 交互框都没传它。这里钉三件事：
// ① 提问框与蓝图确认框都带这个保护；② 保护状态下关窗仍可走明确动作（✕/取消 → closeModal）；
// ③ 普通弹窗（不带保护）的行为不被误改。
{
  const modalRoot = containers['#modal-root'];
  const savedHtml = String(modalRoot.innerHTML || '');
  const p = P.askAIQuestion('觉醒地点要改成学校吗？', 'AI 写作 · 需要向你确认');
  await new Promise((r) => setTimeout(r, 5));
  check('P-MODAL-1 AI 写作的提问窗口带遮罩保护（点窗口外面不会关掉它）',
    P.state.modalProtected === true
      && String(modalRoot.innerHTML).includes('ai-writing-question')
      && String(modalRoot.innerHTML).includes('ai-writing-answer'),
    JSON.stringify({ protected: P.state.modalProtected, html: String(modalRoot.innerHTML).slice(0, 120) }));
  let answer = 'unset';
  p.then((v) => { answer = v; });
  P.closeModal();                       // 明确关闭（等同于点 ✕ / 取消）
  await new Promise((r) => setTimeout(r, 5));
  check('P-MODAL-2 保护状态下「✕/取消」仍然一按就关（只是不再被误触关闭）',
    answer === null, JSON.stringify({ answer }));

  const bp = P.showBlueprintConfirm({ scene_goal: '雨夜摊牌', plot_lines: '' });
  let bpVal = 'unset';
  bp.then((v) => { bpVal = v; });
  await new Promise((r) => setTimeout(r, 5));
  check('P-MODAL-3 蓝图确认框同样带遮罩保护（它是要填的表单，关掉＝放弃这次写作）',
    P.state.modalProtected === true && String(modalRoot.innerHTML).includes('bp-scene-goal'),
    JSON.stringify({ protected: P.state.modalProtected }));
  P.closeModal();
  await new Promise((r) => setTimeout(r, 5));
  // 2026-12-18 实测缺陷：closeModal 以前漏了 pendingBlueprint → 点 ✕/取消 关掉蓝图框后
  // showBlueprintConfirm 永不 resolve，aiWritePipelineRunning 永不释放、进度卡也没了（写作卡死）。
  check('P-MODAL-3b 关闭蓝图确认框也把等待中的 Promise 收口为 null（否则写作管线永远挂起、互斥不释放）',
    bpVal === null && P.state.pendingBlueprint === null,
    JSON.stringify({ bpVal, pending: P.state.pendingBlueprint === undefined ? 'undefined' : (P.state.pendingBlueprint === null ? 'null' : typeof P.state.pendingBlueprint) }));

  // 第三处（作者截图报障）：AI 写作的**需求框**（✍️ AI 写作 · 写点什么？）。
  // 它同样带 textarea 与"开始生成"按钮，误触关闭＝丢需求 + 取消这次生成。
  const req = P.askToolbarAIWriteRequirement();
  await new Promise((r) => setTimeout(r, 5));
  check('P-MODAL-4 AI 写作需求框带遮罩保护（点外面不会把需求框关掉）',
    P.state.modalProtected === true && String(modalRoot.innerHTML).includes('toolbar-ai-write-req'),
    JSON.stringify({ protected: P.state.modalProtected, html: String(modalRoot.innerHTML).slice(0, 100) }));
  let reqVal = 'unset';
  req.then((v) => { reqVal = v; });
  P.closeModal();
  await new Promise((r) => setTimeout(r, 5));
  check('P-MODAL-5 需求框的「✕/取消」仍然一按就关（返回 null = 明确放弃）',
    reqVal === null, JSON.stringify({ reqVal }));

  // 默认值口径：openModal 现在默认保护（作者要求"任何弹窗都别被误触点外面关掉"）；
  // 仍想"点外面就关"的纯信息弹窗必须显式传 protectedBackdrop: false。
  P.openModal({ title: '默认口径', body: '<div>纯信息</div>' });
  const defaultProtected = P.state.modalProtected === true;
  P.openModal({ title: '显式放行', body: '<div>纯信息</div>', protectedBackdrop: false });
  const optOut = P.state.modalProtected === false;
  check('P-MODAL-6 openModal 默认带保护；显式 protectedBackdrop:false 可放行（保留"点外面关闭"的能力）',
    defaultProtected && optOut, JSON.stringify({ defaultProtected, optOut }));
  P.closeModal();
  await new Promise((r) => setTimeout(r, 5));
  modalRoot.innerHTML = savedHtml;

  // 2026-12-18：写作进行中必须在页面上有一个随时点得到的「停止本次写作」，
  // 不能只靠进度卡（卡可能被切走/没有取消句柄/等蓝图确认时压根没有卡）。
  {
    const appSrcStop = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
    const htmlSrcStop = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
    const cssSrcStop = fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8');
    check('P-MODAL-7 写作期间有常驻「停止本次写作」按钮（index.html / styles.css / app.js 三处接线齐全）',
      /id="ai-write-stop-bar"/.test(htmlSrcStop)
        && /data-action="ai-write-stop"/.test(htmlSrcStop)
        && /\.ai-write-stop-bar\s*\{/.test(cssSrcStop)
        && /\.ai-write-stop-bar\[hidden\]\s*\{\s*display:\s*none;?\s*\}/.test(cssSrcStop)
        && /case 'ai-write-stop':/.test(appSrcStop)
        && /function showWriteStopBar\(\)/.test(appSrcStop)
        && /function hideWriteStopBar\(\)/.test(appSrcStop)
        && /showWriteStopBar\(\);/.test(appSrcStop)
        && /hideWriteStopBar\(\);/.test(appSrcStop)
        && /let cancelActiveWritePipeline = null;/.test(appSrcStop)
        && /页面顶部的「停止本次写作」/.test(appSrcStop)
        && /throwIfWriteCancelled\(\);/.test(appSrcStop),
      JSON.stringify({
        bar: /id="ai-write-stop-bar"/.test(htmlSrcStop),
        css: /\.ai-write-stop-bar\s*\{/.test(cssSrcStop),
        action: /case 'ai-write-stop':/.test(appSrcStop),
        cancel: /let cancelActiveWritePipeline = null;/.test(appSrcStop),
      }));
  }
}

// --- P-Q-1（2026-10-04 作者报障）：提问轮的产出是**问句**，必须当场标记已应用 ---
// 现场：恢复条上挂着「AI 写作：已完成，结果待应用 · 产出 144 / 186 字符」+「取回结果并应用」，
// 而那两轮的产出其实是两个反问句（"要改成学校还是保留检测中心？"）。作者点"取回结果"只会
// 把一句问句当稿子取回来；他自己在截图里问的就是"任务完成但是没显示？"。
{
  const saved = {
    api: sandbox.api, toast: sandbox.toast, harness: sandbox.runHarnessJob,
    ask: sandbox.askAIQuestion, chapterId: P.state.currentChapterId,
    workId: P.state.workId, work: P.state.work, chapters: P.state.chapters, aiContext: P.state.aiContext,
    direct: sandbox.directAIWrite, card: sandbox.showAITaskProgress, editor: containers['#editor-content'],
    pipeRunning: P.state.aiWritePipelineRunning,
  };
  P.state.currentChapterId = 620;
  P.state.workId = 2;
  P.state.work = { id: 2, title: '测试作品' };
  P.state.chapters = [{ id: 620, title: '第620章' }];
  P.state.aiContext = { assembled: '上下文', context_manifest: [], context_stats: { truncatedLayers: 0 } };
  containers['#editor-content'] = mkEl('editor-content');
  containers['#editor-content'].dataset = { chapterId: '620' };
  const marked = [];
  const baseApi = sandbox.api;
  sandbox.api = async (p, o = {}) => {
    if (String(p) === '/harness/mark_applied') { marked.push(o?.body?.job_id); return { ok: true }; }
    if (String(p).startsWith('/ai_context') || String(p).startsWith('/novel/context')) {
      return { assembled: '上下文', context_manifest: [], context_stats: { truncatedLayers: 0 } };
    }
    return baseApi(p, o);
  };
  sandbox.toast = () => {};
  sandbox.directAIWrite = async () => '';
  sandbox.runHarnessJob = async () => ({ job_id: 'job-q-1', output: '【提问】觉醒日要改成在学校操场举行吗？' });
  let asked = 0;
  sandbox.askAIQuestion = async () => { asked += 1; return { type: 'skip' }; };   // 作者点"跳过提问直接生成"
  sandbox.showAITaskProgress = () => ({ note() {}, close() {}, track: () => () => {}, runCancel: () => {} });
  let qErr = '';
  try { await P.performToolbarAIWrite('重写第一章'); } catch (e) { qErr = e.message; }
  await new Promise((r) => setTimeout(r, 20));
  check('P-Q-1 提问轮任务在问句展示后立刻标记已应用（不再以"结果待应用"挂在恢复条上）',
    asked >= 1 && marked.length >= 1 && marked.every((id) => id === 'job-q-1'),
    JSON.stringify({ asked, marked: marked.length, err: qErr }));
  sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.runHarnessJob = saved.harness;
  sandbox.askAIQuestion = saved.ask;
  sandbox.directAIWrite = saved.direct; sandbox.showAITaskProgress = saved.card;
  if (saved.editor) containers['#editor-content'] = saved.editor;
  P.state.currentChapterId = saved.chapterId; P.state.workId = saved.workId; P.state.work = saved.work;
  P.state.chapters = saved.chapters; P.state.aiContext = saved.aiContext;
  P.state.aiWritePipelineRunning = saved.pipeRunning;
}

// --- 16) 「模型正在思考」相位：把长时间思考从"像卡死"变成看得见的进展 ---
// 背景：DeepSeek 的思考以 `delta.reasoning_content` 逐片下发，正文之前**可能持续十几秒**。
// 此前这些帧被整个忽略，客户端在这段时间里一帧都收不到 —— 进度卡上一直写着"已 0 字"，
// 作者看到的与一个卡死的界面完全一样。而作者一旦以为卡死，就会点「停止」或「重新生成」，
// 口径 B（交付时间）直接变差 —— 所以这条不是"好看"，它保护的是作者不去白烧一轮。
// 现在的口径：服务端只在**进入思考**时下一次 `{ phase: 'thinking' }`，不转发思考内容本身；
// 客户端把进度卡换成"模型正在思考…"。纯展示，不改任何生成参数。
{
  const savedFetch = sandbox.fetch;
  const savedDecoder = sandbox.TextDecoder;
  const savedReport = sandbox.reportClientLog;
  const savedCardFn = sandbox.showAITaskProgress;
  const updates = [];
  sandbox.TextDecoder = class { decode(b) { return b ? Buffer.from(b).toString('utf8') : ''; } };
  sandbox.reportClientLog = () => {};
  // 用记账替身而不是真进度卡：真卡片的 label 节点在 DOM 桩里取不到，断言会变成永久假绿/假红。
  // ⚠️ update(tail, label) 有两个参数：tail 是卡片正文（心跳的"已思考 Ns"在这里），
  // label 是卡片标题。只记 label 会看不到心跳文案（2026-10-02 实测撞到）。
  sandbox.showAITaskProgress = () => ({
    update: (tail, label) => { updates.push(String(tail || '')); if (label) updates.push(String(label)); },
    note: () => {}, close: () => {}, setCancel: () => {}
  });
  const sse = (frames) => {
    const bytes = Buffer.from(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), 'utf8');
    let sent = false;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) }) },
      json: async () => ({}), text: async () => ''
    };
  };
  const runFrames = async (frames) => {
    sandbox.fetch = async (url) => (String(url).includes('/api/ai/write_stream')
      ? sse(frames)
      : { ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
    P.state.aiTaskRunning = false;
    try { return { ok: true, value: await P.streamAIDirectWrite({ config_id: 1, messages: [{ role: 'user', content: 'x' }], max_tokens: 4096 }, '测试成文') }; }
    catch (e) { return { ok: false, error: e }; }
  };

  updates.length = 0;
  const withPhase = await runFrames([
    { phase: 'thinking' },
    { delta: '正文' },
    { done: true, text: '正文' }
  ]);
  check('116a 进入思考时进度卡改说"模型正在思考"（十几秒的思考不再看起来像卡死）',
    withPhase.ok && updates.some((u) => u.includes('思考')),
    JSON.stringify(updates));

  // 116a2（2026-10-02 补）：只有"进入思考"这一帧还不够 —— 实测成文轮首字延迟 25s，
  // 期间卡片上一动不动仍然像卡死。服务端现在每 2.5s 发一次 heartbeat 心跳
  // （带 elapsed_ms / reasoning_chars，仍不含推理内容），客户端要把它渲染成
  // "已思考 Ns · 思考已写 M 字"，让作者看得出任务在推进。
  updates.length = 0;
  const withHeartbeat = await runFrames([
    { phase: 'thinking', reasoning_chars: 12 },
    { phase: 'thinking', heartbeat: true, elapsed_ms: 7500, reasoning_chars: 380 },
    { delta: '正文' },
    { done: true, text: '正文' }
  ]);
  check('116a2 思考期心跳让进度卡带上"已思考 Ns"与思考规模（首字到来前也在动）',
    withHeartbeat.ok && updates.some((u) => /已思考\s*8?s/.test(u) && u.includes('380'))
      && !updates.some((u) => u.includes('reasoning')),
    JSON.stringify(updates));
  check('116b 思考相位不影响正文：交付的正文仍然只有模型写出的那部分',
    withPhase.ok && withPhase.value.text === '正文',
    JSON.stringify(withPhase.ok ? withPhase.value.text : String(withPhase.error)));

  updates.length = 0;
  const noPhase = await runFrames([{ delta: '正文' }, { done: true, text: '正文' }]);
  check('116c 老服务端不发思考相位时一切照旧（兼容，且不误报"正在思考"）',
    noPhase.ok && !updates.some((u) => u.includes('思考')),
    JSON.stringify(updates));

  // 跨文件契约：DOM 桩看不出服务端到底怎么处理思考帧，直接读 server.js。
  // ⚠️ 断言的是"服务端确实在 work_stream 的回调里发出 thinking 相位"，而不是某个固定字面量：
  // 2026-10-02 起 onThinking 还带 `reasoning_chars`（只报思考规模、仍不转发推理内容），
  // 旧断言钉死了 `onThinking: () => send({ phase: 'thinking' })` 这一整串，于是"合法的字段扩充"
  // 会被判成回归。这里改为允许附加字段、同时继续钉住"不外泄推理内容"。
  const srvSrc = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');
  const thinkingWired = /onThinking:\s*\([^)]*\)\s*=>\s*send\(\{[^}]*phase:\s*'thinking'[^}]*\}\)/.test(srvSrc);
  check('116d 服务端只上报相位、不转发思考内容（推理过程不外泄，也不多传数据）',
    srvSrc.includes('delta?.reasoning_content') && thinkingWired
      && !/send\(\{[^}]*reasoning_content\s*:/.test(srvSrc),
    JSON.stringify({ detects: srvSrc.includes('reasoning_content'), wires: thinkingWired }));

  sandbox.fetch = savedFetch;
  sandbox.TextDecoder = savedDecoder;
  sandbox.reportClientLog = savedReport;
  sandbox.showAITaskProgress = savedCardFn;
}

// --- 17) 慢通道轮询：发现延迟的上限从 10s 收到 3s（P0-2 主体里"便宜的那一半"） ---
// 依据（先算账再决定）：发现延迟 ≈ 下一个轮询时刻 − 任务真正完成的时刻，**上界就是轮询间隔上限**，
// 与任务时长无关。按这段退避推算，中位 65s 的任务在 10s 上限下平均晚 4.5–5s 才被发现；
// 3s 上限下平均晚约 1.5s。代价只有请求数 ×3（每次回包最多 600 字、服务端只读内存任务表）。
// 而新增 SSE 推送端点相对这条只多回收约 1.5s/轮，却要引入断线重连与双路径兼容 —— 不值得，
// 所以这里钉住的是"收紧常量"而不是"新增端点"。
{
  const realSetTimeout = sandbox.setTimeout;
  const savedApi = sandbox.api;
  const waits = [];
  // 把 setTimeout 换成"记下间隔、立即执行"：轮询节奏可以被精确观察，测试也不必真的等十几秒。
  sandbox.setTimeout = (fn, ms) => { waits.push(Number(ms) || 0); return realSetTimeout(fn, 0); };
  let calls = 0;
  sandbox.api = async () => {
    calls += 1;
    return calls < 13 ? { status: 'running', tail: '输出中…' } : { status: 'done', output: '正文成品', tail: '' };
  };
  let out = null;
  let err = null;
  try {
    out = await P.pollHarnessJob(7, { setCancel() {}, note() {}, update() {} }, { timeoutMs: 600000 });
  } catch (e) { err = e; }
  sandbox.api = savedApi;
  sandbox.setTimeout = realSetTimeout;
  const intervals = waits.filter((w) => w > 0);
  check('117a 轮询间隔上限是 3s（发现延迟从平均约 5s 降到约 1.5s，且不必新增推送端点）',
    intervals.length >= 6 && Math.max(...intervals) === 3000 && intervals[0] === 1500,
    JSON.stringify(intervals.slice(0, 8)));
  check('117b 收窄上限后轮询照常收尾（任务完成立即返回产出，不改变语义）',
    !!out && out.output === '正文成品' && !err && calls === 13,
    JSON.stringify({ out: out && out.output, calls, err: err && err.message }));
}

// --- 8) 派生式护栏：浏览器脚本不得调用"只存在于服务端"的函数 ---// 它来自一个真实缺陷：v0.9.3 的提交里 public/app.js 有三处 `plainText(editor.innerHTML)`，
// 而那个提交从未在任何地方定义 plainText（前端从来没有过这个函数）→ 点「查看上次审稿」
// 必抛 ReferenceError。node --check、接口套件、当时的前端断言**全都看不见**它：
// 语法合法、路径没被断言覆盖。所以这里把判据做成**派生**的：
// 收集仓库根目录（服务端文件）里的所有函数名，凡 app.js 也在调用、却在自己文件里找不到
// 定义的，就是这类"幽灵调用"。
{
  // ⚠️ APP 在 public/ 下，服务端文件在它的**上一级**。第一版这里写的是 path.dirname(APP)，
  // 于是只读到了 app.js 自己 → 服务端函数名一个都没收集到 → 判据恒为空、护栏永远绿。
  // 这是变异测试抓出来的（把 plainText 调用放回去，护栏居然照样 PASS）。
  // 现在改成"往上找，直到看见 server.js"，并加一条前提断言：连已知样本都看不见就直接红。
  let ROOT_DIR = path.dirname(APP);
  if (!fs.existsSync(path.join(ROOT_DIR, 'server.js'))) ROOT_DIR = path.dirname(ROOT_DIR);
  const serverFiles = fs.readdirSync(ROOT_DIR).filter((f) => f.endsWith('.js'));
  const serverSrc = serverFiles.map((f) => fs.readFileSync(path.join(ROOT_DIR, f), 'utf8')).join('\n');
  const fnNames = (s) => new Set([...s.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
  const serverFns = fnNames(serverSrc);
  // 阴性对照 / 护栏自检：plainText 是服务端真实存在的函数，用它证明"确实读到了服务端源码"。
  check('75 护栏前提成立：读到了服务端函数名（以 plainText 为已知样本）', serverFns.has('plainText') && serverFiles.length >= 3, `${ROOT_DIR} 文件=${serverFiles.length} 函数名=${serverFns.size}`);
  const appDefined = new Set([
    ...fnNames(src),
    ...[...src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]),
    // 解构声明也算定义：`const { readZip } = await import(...)` 这种写法此前被判成幽灵调用
    // （插件侧的 readZip 就是这样被误报的）。宁可多收（`{a: b}` 会把 a、b 都算定义），
    // 也不能漏收——假红会磨损红灯信任。
    ...[...src.matchAll(/(?:const|let|var)\s*[\{\[]([^\}\]]*)[\}\]]\s*=/g)]
      .flatMap((m) => [...m[1].matchAll(/[A-Za-z_$][\w$]*/g)].map((x) => x[0]))
  ]);
  const ghosts = [...serverFns].filter((n) => !appDefined.has(n) && new RegExp('\\b' + n + '\\s*\\(').test(src));
  check('76 没有"只存在于服务端"的幽灵调用', ghosts.length === 0, ghosts.join(','));
}

// 停止录制
await P.traceStop();
check('18 停止后退出录制态', P.trace.on === false);
check('19 停止后按钮恢复未录制显示', String(doc.getElementById('trace-toggle').textContent).includes('运行追踪'));

P.traceStopStream();
// --- 21) C1/C3：写作方向（纯函数）与「方向化装配」的前端纪律 ---
// 为什么单独测：direction 在前端要同时满足三件事——与服务端同口径的规范化/截断、
// 只从"已保存蓝图"保守提取、以及一次写作任务**最多一次**方向化资料召回（无蓝图时先 defer）。
// 纯函数部分与服务器 ai/direction.mjs 同口径（服务端侧由 test-direction-retrieval.mjs 验证）；
// 这里钉住前端镜像不会漂移，以及请求参数真的带上方向/阶段。
{
  check('C1a 方向规范化：非字符串一律视为未提供',
    P.normalizeWritingDirectionText(null) === '' && P.normalizeWritingDirectionText(42) === '' && P.normalizeWritingDirectionText({}) === '');
  check('C1b 方向规范化：控制字符折叠为空格、连续空白压平、首尾去空',
    P.normalizeWritingDirectionText('  \u0007第一段\n\n第二段\t  ') === '第一段 第二段');
  check('C1c 方向规范化：超长按 400 Unicode 码点截断（代理对不撕裂）',
    P.WRITING_DIRECTION_MAX_CHARS === 400 && Array.from(P.normalizeWritingDirectionText('🀄'.repeat(500))).length === 400);
  check('C1d 方向规范化：同输入同输出、不同输入可区分（纯函数）',
    P.normalizeWritingDirectionText('甲 乙') === P.normalizeWritingDirectionText('甲 乙')
      && P.normalizeWritingDirectionText('甲') !== P.normalizeWritingDirectionText('乙'));
  const sentenceText = '甲'.repeat(330) + '。' + '乙'.repeat(200);
  check('C1e 截断尽量落在句子边界（句末标点处收口）',
    Array.from(P.clipWritingDirectionText(sentenceText, 400)).length === 331 && P.clipWritingDirectionText(sentenceText, 400).endsWith('。'));
  check('C1f 找不到句子边界时按额度硬截', Array.from(P.clipWritingDirectionText('丙'.repeat(500), 400)).length === 400);

  const bp = { hook: '钩子内容', plot_points: ['情节点一', '情节点二'], conflicts: '冲突内容', scene_goal: '场景目标', references: '参考内容', character_changes: '角色变化' };
  const dirFromBp = P.buildWritingDirectionFromBlueprint(bp);
  check('C1g 蓝图→方向按字段优先级拼装（references 最前、hook 最后；数组用；连接）',
    dirFromBp.startsWith('参考内容') && dirFromBp.includes('场景目标') && dirFromBp.includes('情节点一；情节点二')
      && dirFromBp.indexOf('冲突内容') < dirFromBp.indexOf('角色变化') && dirFromBp.indexOf('钩子内容') > dirFromBp.indexOf('角色变化'));
  check('C1h 蓝图→方向是纯文本（不夹带 JSON 结构/换行）', !/[{}]/.test(dirFromBp) && !dirFromBp.includes('\n'));
  check('C1i 蓝图无有效字段时回退到 fallback；两者都空则为空串',
    P.buildWritingDirectionFromBlueprint({}, '用户要求') === '用户要求'
      && P.buildWritingDirectionFromBlueprint({ unknown_field: 'x' }, '') === ''
      && P.buildWritingDirectionFromBlueprint(null, '') === '');
  const hugeDir = P.buildWritingDirectionFromBlueprint({ references: '甲'.repeat(500), scene_goal: '不应出现的目标' }, '');
  check('C1j 蓝图→方向仍受 400 码点硬上限；被截断后不再拼后续字段（不产生半句）',
    Array.from(hugeDir).length === 400 && !hugeDir.includes('不应出现的目标'));
  check('C1k 前端方向哈希稳定、可区分（仅用于 in-flight 去重）',
    /^[0-9a-f]{8}$/.test(P.directionKeyHashOf('甲')) && P.directionKeyHashOf('甲') === P.directionKeyHashOf('甲')
      && P.directionKeyHashOf('甲') !== P.directionKeyHashOf('乙'));

  // C1l（2026-10-04 删除）：原用例断言 `savedBlueprintForChapter` 的保守判据。
  // 作者报障"已有蓝图就跳过蓝图轮"之后，那条捷径整个被移除、函数与用例一并删除 ——
  // 保留一条测死代码的用例，只会让"它还活着"这件事看起来像真的。新行为由 C3e 系列守。

  // C3：loadAIContext 的方向/阶段进请求；in-flight 去重按「方向+阶段」分键
  {
    const saved = { api: sandbox.api, aiContext: P.state.aiContext, chapterId: P.state.currentChapterId, workId: P.state.workId, work: P.state.work };
    P.state.currentChapterId = 601; P.state.workId = 2; P.state.work = { id: 2, title: '测试作品' };
    const seen = [];
    sandbox.api = async (p) => {
      seen.push(String(p));
      if (String(p).startsWith('/ai_context')) return { assembled: '服务端装配文本', context_manifest: [], context_stats: { truncatedLayers: 0 } };
      return {};
    };
    await P.loadAIContext({ direction: '方向甲', directionSource: 'saved_blueprint', libraryRecallPhase: 'direction' });
    const dirUrl = seen[0] || '';
    check('C3a 方向化装配：direction / phase / source 全部进请求（中文已编码；用服务端 assembled）',
      dirUrl.startsWith('/ai_context?') && decodeURIComponent(dirUrl).includes('direction=方向甲')
        && dirUrl.includes('library_recall_phase=direction') && dirUrl.includes('direction_source=saved_blueprint')
        && !!P.state.aiContext && P.state.aiContext.assembled === '服务端装配文本',
      JSON.stringify({ dirUrl, ctx: P.state.aiContext && P.state.aiContext.assembled }));
    seen.length = 0;
    await P.loadAIContext({ libraryRecallPhase: 'defer' });
    const deferUrl = seen[0] || '';
    check('C3b defer 装配：带 library_recall_phase=defer 且不带 direction',
      deferUrl.includes('library_recall_phase=defer') && !decodeURIComponent(deferUrl).includes('direction='));
    seen.length = 0;
    let release = null;
    sandbox.api = async (p) => { seen.push(String(p)); await new Promise((r) => { release = r; }); return { assembled: 'x', context_manifest: [] }; };
    const p1 = P.loadAIContext({ direction: '方向乙', libraryRecallPhase: 'direction' });
    const p2 = P.loadAIContext({ direction: '方向乙', libraryRecallPhase: 'direction' });
    await new Promise((r) => setTimeout(r, 0));
    const inflightCount = seen.length;
    if (release) release();
    await Promise.all([p1, p2]);
    check('C3c 相同方向+相同阶段的并发装配只发一次请求（in-flight 去重）', inflightCount === 1 && seen.length === 1, JSON.stringify(seen));
    seen.length = 0;
    const releases = [];
    sandbox.api = async (p) => { seen.push(String(p)); await new Promise((r) => { releases.push(r); }); return { assembled: 'y', context_manifest: [] }; };
    const g1 = P.loadAIContext({ direction: '方向丙', libraryRecallPhase: 'direction' });
    const g2 = P.loadAIContext({ direction: '方向丁', libraryRecallPhase: 'direction' });
    await new Promise((r) => setTimeout(r, 0));
    check('C3d 不同方向/阶段各发各的请求（不互相顶掉或误命中）', seen.length === 2, JSON.stringify(seen));
    releases.forEach((r) => r());
    await Promise.all([g1, g2]);
    sandbox.api = saved.api;
    P.state.aiContext = saved.aiContext; P.state.currentChapterId = saved.chapterId; P.state.workId = saved.workId; P.state.work = saved.work;
  }

  // C3e（2026-10-04 改写）：作者报障 —— 本章已有蓝图时，以前入口会**静默沿用旧蓝图并跳过蓝图轮**，
  // 于是"改了前文/对蓝图不满意 → 再点一次 AI 写作（含结果弹窗里的「重新生成」）"仍然按旧蓝图写。
  // 现在每次都必须完整执行：入口一律 defer 且显式跳过上一版蓝图层，蓝图轮照跑、照弹确认框。
  {
    const saved = {
      fetch: sandbox.fetch, api: sandbox.api, toast: sandbox.toast, report: sandbox.reportClientLog,
      showResult: sandbox.showAIWritingResult, apply: sandbox.applyAIWritingArticle, harness: sandbox.runHarnessJob,
      decoder: sandbox.TextDecoder, card: sandbox.showAITaskProgress,
      chapterId: P.state.currentChapterId, workId: P.state.workId, work: P.state.work, chapters: P.state.chapters,
      aiContext: P.state.aiContext, apiConfigs: P.state.apiConfigs, activeConfigId: P.state.activeConfigId,
      aiTaskRunning: P.state.aiTaskRunning,
    };
    P.state.aiTaskRunning = false; // 干净起点：前面用例可能留着"任务进行中"标志（否则本次写作直接拒绝启动）
    P.state.currentChapterId = 601;
    P.state.workId = 2;
    P.state.work = { id: 2, title: '测试作品' };
    P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
    P.state.activeConfigId = 1;
    P.state.chapters = [{ id: 601, title: '第601章', blueprint_json: JSON.stringify({ scene_goal: '主角在雨夜摊牌', conflicts: '旧账被翻出', plot_points: ['对峙', '证据出现'], hook: '门外有人' }) }];
    containers['#editor-content'] = mkEl('editor-content');
    containers['#editor-content'].innerHTML = '<p>已有正文</p>';
    containers['#editor-content'].dataset = { chapterId: '601' };
    const aiCalls = [];
    const baseApi = sandbox.api;
    sandbox.api = async (p, o = {}) => {
      const s = String(p);
      if (s.startsWith('/ai_context') || s.startsWith('/novel/context')) {
        aiCalls.push(s);
        return { assembled: '服务端装配文本', context_manifest: [], context_stats: { truncatedLayers: 0 } };
      }
      return baseApi(p, o);
    };
    const toasts = [];
    sandbox.toast = (m) => { toasts.push(String(m)); };
    sandbox.reportClientLog = () => {};
    sandbox.TextDecoder = class { decode(b) { return b ? Buffer.from(b).toString('utf8') : ''; } };
    sandbox.runHarnessJob = async () => ({ output: '' });
    // 蓝图轮走直连：桩必须能分辨"这是在问蓝图"还是"这是在要正文"，
    // 否则蓝图轮会拿到一段正文、整个流程就不是真实形状了。
    const blueprintPrompts = [];
    const savedDirect = sandbox.directAIWrite;
    sandbox.directAIWrite = async (messages) => {
      const prompt = String((messages && messages[0] && messages[0].content) || '');
      if (prompt.includes('【蓝图】')) {
        blueprintPrompts.push(prompt);
        return '【蓝图】\n{"scene_goal":"雨夜摊牌","plot_points":"对峙","conflicts":"旧账被翻出","character_changes":"主角动摇","hook":"门外有人","references":""}';
      }
      return '';
    };
    // 蓝图确认框必须被走过一次：作者要能改、能重规划、也能跳过（这是"先出蓝图"的意义）
    const savedConfirmFn = sandbox.showBlueprintConfirm;
    let confirmCalls = 0;
    sandbox.showBlueprintConfirm = async (bp) => { confirmCalls += 1; return { ...bp, skip: false, target_words: 3000 }; };
    let resultOpened = 0;
    sandbox.showAIWritingResult = async () => { resultOpened += 1; return null; };
    let applyCalls = 0;
    sandbox.applyAIWritingArticle = async () => { applyCalls += 1; };
    const sse = (frames) => {
      const bytes = Buffer.from(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), 'utf8');
      let sent = false;
      return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) }) }, json: async () => ({}), text: async () => '' };
    };
    sandbox.fetch = async (url, opts) => (String(url).includes('/api/ai/write_stream')
      ? sse([{ delta: '雨夜的正文。' }, { done: true, text: '雨夜的正文。' }])
      : saved.fetch(url, opts));
    containers['#modal-root'].innerHTML = '';
    let writeErr = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { writeErr = e.message; }
    const errModal = String(containers['#modal-root'].innerHTML).includes('AI 写作未完成');
    check('C3e 本章已有蓝图也照样先出蓝图：入口一律 defer + 显式跳过上一版蓝图层（不再有 saved_blueprint 捷径）',
      aiCalls.length >= 2
        && aiCalls[0].includes('library_recall_phase=defer') && aiCalls[0].includes('omit_layers=blueprint')
        && !aiCalls.some((u) => u.includes('direction_source=saved_blueprint'))
        && aiCalls.some((u) => u.includes('library_recall_phase=direction') && u.includes('direction_source=confirmed_blueprint')),
      JSON.stringify({ aiCalls, err: writeErr, toasts: toasts.slice(0, 3) }));
    check('C3e2 已有 blueprint_json 时蓝图轮照样跑（模型被问一次新蓝图）且新蓝图走确认框',
      blueprintPrompts.length === 1 && confirmCalls === 1,
      JSON.stringify({ blueprintPrompts: blueprintPrompts.length, confirmCalls }));
    check('C3f 该路径照常走到结果弹窗（流程完整：蓝图 → 确认 → 成文）',
      resultOpened === 1 && applyCalls === 0 && !errModal && writeErr === '',
      JSON.stringify({ resultOpened, applyCalls, errModal, writeErr, modal: String(containers['#modal-root'].innerHTML).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 400), toasts }));
    sandbox.fetch = saved.fetch; sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.reportClientLog = saved.report;
    sandbox.showAIWritingResult = saved.showResult; sandbox.applyAIWritingArticle = saved.apply; sandbox.runHarnessJob = saved.harness;
    sandbox.directAIWrite = savedDirect; sandbox.showBlueprintConfirm = savedConfirmFn;
    sandbox.TextDecoder = saved.decoder; sandbox.showAITaskProgress = saved.card;
    P.state.currentChapterId = saved.chapterId; P.state.workId = saved.workId; P.state.work = saved.work;
    P.state.chapters = saved.chapters; P.state.aiContext = saved.aiContext;
    P.state.apiConfigs = saved.apiConfigs; P.state.activeConfigId = saved.activeConfigId;
    P.state.aiTaskRunning = saved.aiTaskRunning;
  }
}
// --- 15g) 已保存蓝图（2026-10-06 作者要求）---
// 现场：蓝图只存在 chapters.blueprint_json 一列（覆盖式写入），**正文写完仍留着**并被检索索引
// 喂给模型（规划新章时模型拿着旧计划反问作者）；历史条又把蓝图轮的产出显示成
// 「AI 写作：已完成，结果待应用 · 产出 N 字符」，还给了「取回结果并应用」——那等于把一份
// 【蓝图】JSON 当正文写进章节（2026-10-01 / 2026-10-04 两次真实事故的同一形状）。
// 作者要求：① 已保存的蓝图**全部**显示出来 + 「生成 / 删除」按钮；② 蓝图轮的记录显示成「蓝图」。
// 判据：① 本章蓝图逐条渲染（带生成/查看/删除），别的章的不渲染、显示口径是"n/上限"；
//       ② 蓝图轮（新 kind='blueprint' 与历史遗留 is_blueprint）都显示「📐 蓝图」且**不给**
//          「取回结果并应用」，成文任务照常可应用；
//       ③ 已完成的蓝图轮不再进「结果待应用」列表（蓝图只从「已保存蓝图」块走），跑着的仍保留；
//       ④ 「删除」走 DELETE /novel/chapter_blueprints（带 chapter_id + blueprint_id），
//          并照服务端返回的真值重画；
//       ⑤ 点「生成」**先进入**蓝图确认框，且不再向模型要蓝图（作者明确要求"先进入这个界面"）。
{
  const saved = {
    api: sandbox.api, toast: sandbox.toast, confirm: sandbox.confirm,
    chapters: P.state.chapters, currentId: P.state.currentChapterId, workId: P.state.workId, work: P.state.work,
    jobs: P.state.chapterJobs, bps: P.state.chapterBlueprints, limit: P.state.chapterBlueprintLimit,
    draft: P.state.chapterDraft, review: P.state.chapterReview,
    empty: P.state.editorEmptyBlocked, failed: P.state.editorSaveFailedSnapshot,
    aiContext: P.state.aiContext, apiConfigs: P.state.apiConfigs, activeConfigId: P.state.activeConfigId,
  };
  const chapter = { id: 119, title: '第119章', content: '<p>正文</p>' };
  P.state.currentChapterId = 119;
  P.state.chapters = [chapter];
  P.state.chapterDraft = null;
  P.state.chapterReview = null;
  P.state.chapterJobs = [];
  P.state.editorEmptyBlocked = null;
  P.state.editorSaveFailedSnapshot = null;
  P.state.chapterBlueprints = [
    { id: 21, chapter_id: 119, created_at: '2026-10-06T13:31:21.121Z', target_words: 3000, blueprint: { scene_goal: '觉醒日一整天', plot_points: '一、二' } },
    { id: 20, chapter_id: 119, created_at: '2026-10-06T12:31:43.930Z', target_words: 3000, blueprint: { scene_goal: '稍早那一版计划', plot_points: '' } },
    { id: 9, chapter_id: 777, created_at: '2026-09-25T05:57:54.610Z', target_words: 0, blueprint: { scene_goal: '别的章节的蓝图' } },
  ];
  P.state.chapterBlueprintLimit = 2;

  const bar = P.recoveryBarHtml(chapter);
  check('P-BP-1 已保存蓝图逐条渲染（带上限口径），每条带「生成 / 查看 / 删除」，别的章的蓝图不出现',
    bar.includes('已保存蓝图 1/2') && bar.includes('蓝图 2/2')
    && bar.includes('data-action="bp-generate" data-id="21"') && bar.includes('data-action="bp-delete" data-id="21"')
    && bar.includes('data-action="bp-view" data-id="20"') && bar.includes('data-action="bp-delete" data-id="20"')
    && !bar.includes('data-id="9"') && bar.includes('觉醒日一整天'),
    bar.slice(0, 320));

  const bpJob = { id: 'job-bp-1', chapter_id: 119, kind: 'blueprint', stage: '蓝图', status: 'done', has_output: true, output_chars: 1622 };
  const legacyBpJob = { id: 'job-bp-legacy', chapter_id: 119, kind: 'prose', stage: 'AI 写作', status: 'done', has_output: true, output_chars: 1589, is_blueprint: true };
  const proseJob = { id: 'job-prose-1', chapter_id: 119, kind: 'prose', stage: 'AI 写作', status: 'done', has_output: true, output_chars: 4908 };
  P.state.chapterJobs = [bpJob, legacyBpJob, proseJob];
  const bar2 = P.recoveryBarHtml(chapter);
  check('P-BP-2 蓝图轮显示成「蓝图」且不给「取回结果并应用」（成文任务照常可应用）',
    bar2.includes('<span class="recovery-item">蓝图')
    && !bar2.includes('data-action="fetch-job" data-id="job-bp-1"')
    && !bar2.includes('data-action="fetch-job" data-id="job-bp-legacy"')
    && bar2.includes('data-action="fetch-job" data-id="job-prose-1"'),
    bar2.slice(0, 320));

  // ③ 过滤发生在 refreshChapterRecovery（它才决定"哪些记录出现在恢复条上"）
  const baseApi = sandbox.api;
  sandbox.api = async (p) => {
    const s = String(p);
    if (s.startsWith('/novel/draft')) return { draft: null };
    if (s.startsWith('/novel/review')) return { review: null };
    if (s.startsWith('/harness/recoverable')) {
      return { jobs: [bpJob, legacyBpJob, proseJob, { id: 'job-run-bp', chapter_id: 119, kind: 'blueprint', stage: '蓝图', status: 'running', resumable: true, has_output: false, output_chars: 0 }] };
    }
    if (s.startsWith('/novel/chapter_blueprints')) return { limit: 2, blueprints: P.state.chapterBlueprints };
    return baseApi(p);
  };
  await P.refreshChapterRecovery(119);
  const kept = (P.state.chapterJobs || []).map((j) => j.id);
  check('P-BP-3 已完成的蓝图轮不再进「结果待应用」列表，跑着的蓝图轮仍保留（能停止）',
    !kept.includes('job-bp-1') && !kept.includes('job-bp-legacy') && kept.includes('job-prose-1') && kept.includes('job-run-bp'),
    JSON.stringify(kept));

  // ④ 删除
  const calls = [];
  const msgs = [];
  sandbox.toast = (m) => msgs.push(String(m));
  sandbox.confirm = () => true;
  sandbox.api = async (p, o = {}) => {
    calls.push({ p: String(p), o });
    if (String(p) === '/novel/chapter_blueprints' && o.method === 'DELETE') {
      return { ok: true, limit: 2, deleted: 1, blueprints: [{ ...P.state.chapterBlueprints[1] }] };
    }
    return { ok: true };
  };
  await P.handleAction('bp-delete', { dataset: { action: 'bp-delete', id: '21' } });
  check('P-BP-4 「删除」走 DELETE /novel/chapter_blueprints（带 chapter_id + blueprint_id），并照服务端返回的真值重画',
    calls.length === 1 && calls[0].o.method === 'DELETE'
    && Number(calls[0].o.body.chapter_id) === 119 && Number(calls[0].o.body.blueprint_id) === 21
    && P.state.chapterBlueprints.length === 1 && Number(P.state.chapterBlueprints[0].id) === 20,
    JSON.stringify({ calls: calls.map((c) => [c.p, c.o.method]), bps: P.state.chapterBlueprints.map((b) => b.id), msgs }));

  // 删除失败必须如实报错、不动本地列表（不允许"看起来删了、刷新又回来"）
  calls.length = 0; msgs.length = 0;
  sandbox.api = async (p, o = {}) => { calls.push({ p: String(p), o }); const e = new Error('API not found'); e.status = 404; throw e; };
  P.state.chapterBlueprints = [{ id: 21, chapter_id: 119, created_at: '', target_words: 0, blueprint: { scene_goal: 'x' } }];
  await P.handleAction('bp-delete', { dataset: { action: 'bp-delete', id: '21' } });
  check('P-BP-5 服务端拒绝删除时如实报错，本地列表保留原样',
    P.state.chapterBlueprints.length === 1 && msgs.some((m) => m.includes('删除失败')),
    JSON.stringify({ bps: P.state.chapterBlueprints.length, msgs }));

  // ⑤ 点「生成」先进入确认框（不再向模型要蓝图）
  const savedWrite = {
    direct: sandbox.directAIWrite, confirmFn: sandbox.showBlueprintConfirm, card: sandbox.showAITaskProgress,
    fetch: sandbox.fetch, report: sandbox.reportClientLog, harness: sandbox.runHarnessJob,
    decoder: sandbox.TextDecoder, result: sandbox.showAIWritingResult,
  };
  containers['#editor-content'].dataset = { chapterId: '119' };
  P.state.chapterBlueprints = [{ id: 21, chapter_id: 119, created_at: '2026-10-06T13:31:21.121Z', target_words: 3000, blueprint: { scene_goal: '觉醒日一整天', plot_points: '一、二', conflicts: '', character_changes: '', hook: '', references: '' } }];
  P.state.workId = 18; P.state.work = { id: 18, title: '探针作品' }; P.state.aiContext = null;
  sandbox.reportClientLog = () => {};
  sandbox.TextDecoder = class { decode(b) { return b ? Buffer.from(b).toString('utf8') : ''; } };
  sandbox.api = async (p) => {
    const s = String(p);
    if (s.startsWith('/ai_context') || s.startsWith('/novel/context')) {
      return { assembled: '服务端装配文本', context_manifest: [], context_stats: { truncatedLayers: 0 } };
    }
    return { ok: true };
  };
  const blueprintPrompts = [];
  sandbox.directAIWrite = async (messages) => {
    const prompt = String((messages && messages[0] && messages[0].content) || '');
    if (prompt.includes('【蓝图】')) blueprintPrompts.push(prompt);
    return '';
  };
  let confirmArg = null;
  sandbox.showBlueprintConfirm = async (bp) => { confirmArg = bp; return null; }; // 作者在确认框上点了「取消」
  containers['#modal-root'].innerHTML = '';
  let genErr = '';
  try { await P.handleAction('bp-generate', { dataset: { action: 'bp-generate', id: '21' } }); } catch (e) { genErr = e.message; }
  check('P-BP-6 点「生成」先进入蓝图确认框（拿到的是那份已保存蓝图），且**不**再向模型要蓝图',
    !!confirmArg && String(confirmArg.scene_goal) === '觉醒日一整天' && blueprintPrompts.length === 0 && genErr === '',
    JSON.stringify({ confirmGoal: confirmArg && confirmArg.scene_goal, blueprintPrompts: blueprintPrompts.length, genErr }));

  // 找不到那一份时早退：不发任何请求（也不能启动一次付费写作）
  const ghostCalls = [];
  const ghostMsgs = [];
  sandbox.toast = (m) => ghostMsgs.push(String(m));
  sandbox.api = async (p, o = {}) => { ghostCalls.push(String(p)); return { ok: true }; };
  sandbox.showBlueprintConfirm = async () => { throw new Error('不该打开确认框'); };
  await P.handleAction('bp-generate', { dataset: { action: 'bp-generate', id: '999999' } });
  check('P-BP-7 按一份已不存在的蓝图生成：只提示、不发请求、不开确认框',
    ghostCalls.length === 0 && ghostMsgs.some((m) => m.includes('已经不在了')),
    JSON.stringify({ calls: ghostCalls, msgs: ghostMsgs }));

  sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.confirm = saved.confirm;
  sandbox.directAIWrite = savedWrite.direct; sandbox.showBlueprintConfirm = savedWrite.confirmFn;
  sandbox.showAITaskProgress = savedWrite.card; sandbox.fetch = savedWrite.fetch;
  sandbox.reportClientLog = savedWrite.report; sandbox.runHarnessJob = savedWrite.harness;
  sandbox.TextDecoder = savedWrite.decoder; sandbox.showAIWritingResult = savedWrite.result;
  P.state.chapters = saved.chapters; P.state.currentChapterId = saved.currentId;
  P.state.workId = saved.workId; P.state.work = saved.work; P.state.aiContext = saved.aiContext;
  P.state.chapterJobs = saved.jobs; P.state.chapterBlueprints = saved.bps; P.state.chapterBlueprintLimit = saved.limit;
  P.state.chapterDraft = saved.draft; P.state.chapterReview = saved.review;
  P.state.editorEmptyBlocked = saved.empty; P.state.editorSaveFailedSnapshot = saved.failed;
  P.state.apiConfigs = saved.apiConfigs; P.state.activeConfigId = saved.activeConfigId;
}

// --- P-OMIT-1（2026-10-04）：规划轮走慢通道时，检索工具也不许把上一版蓝图端出来 ---
// 背景：前端那层 `omit_layers=blueprint` 只作用于**前端自己装配的上下文**。慢通道的模型还带着
// 检索工具（novel_context → /api/novel/context、novel_lookup → /api/search 的 blueprint_json），
// 那两条路各自去服务端取数据，会绕过前端。因此规划轮的 harness 任务必须带
// `env.NOVEL_OMIT_LAYERS=blueprint`（服务端透传到子进程 → 插件按标记省略蓝图层与蓝图摘要）；
// 成文轮不带 —— 那时新蓝图已确认，必须能被查到。
{
  const saved = {
    fetch: sandbox.fetch, api: sandbox.api, toast: sandbox.toast, report: sandbox.reportClientLog,
    showResult: sandbox.showAIWritingResult, apply: sandbox.applyAIWritingArticle, harness: sandbox.runHarnessJob,
    direct: sandbox.directAIWrite, confirm: sandbox.showBlueprintConfirm, card: sandbox.showAITaskProgress,
    chapterId: P.state.currentChapterId, workId: P.state.workId, work: P.state.work, chapters: P.state.chapters,
    aiContext: P.state.aiContext, apiConfigs: P.state.apiConfigs, activeConfigId: P.state.activeConfigId,
  };
  P.state.aiTaskRunning = false;
  P.state.currentChapterId = 610;
  P.state.workId = 2;
  P.state.work = { id: 2, title: '测试作品' };
  P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
  P.state.activeConfigId = 1;
  P.state.chapters = [{ id: 610, title: '第610章' }];
  containers['#editor-content'] = mkEl('editor-content');
  containers['#editor-content'].innerHTML = '<p>已有正文</p>';
  containers['#editor-content'].dataset = { chapterId: '610' };
  const baseApi = sandbox.api;
  const ctxCalls = [];
  const ledgerPosts = [];
  sandbox.api = async (p, o = {}) => {
    const s = String(p);
    if (s.startsWith('/harness/run') && o && o.body && o.body.action === 'ledger') { ledgerPosts.push(o.body); return { job_id: '' }; }
    if (s.startsWith('/ai_context') || s.startsWith('/novel/context')) {
      ctxCalls.push(s);
      return { assembled: '服务端装配文本', context_manifest: [], context_stats: { truncatedLayers: 0 } };
    }
    return baseApi(p, o);
  };
  sandbox.toast = () => {};
  sandbox.reportClientLog = () => {};
  sandbox.TextDecoder = class { decode(b) { return b ? Buffer.from(b).toString('utf8') : ''; } };
  // 进度卡替身必须实现 track/runCancel：流式成文会注册取消句柄，缺了它会抛错并静默回退慢通道，
  // 于是本用例测到的是"回退路径"而不是"直连成文 + 采纳 + 入账"。
  sandbox.showAITaskProgress = () => ({ note() {}, close() {}, track: () => () => {}, runCancel: () => {} });
  sandbox.directAIWrite = async () => '';   // 规划轮**强制走慢通道**，才能看到它的任务体
  sandbox.showBlueprintConfirm = async (bp) => ({ ...bp, skip: false, target_words: 3000 });
  let pOmitResultOpened = 0; let pOmitApplied = 0;
  sandbox.showAIWritingResult = async () => { pOmitResultOpened += 1; return 'replace'; };   // 走到"采纳"，才会触发入账提案
  sandbox.applyAIWritingArticle = async () => { pOmitApplied += 1; };
  const bodies = [];
  sandbox.runHarnessJob = async (body) => {
    bodies.push(body || {});
    const p = String(body?.prompt || '');
    // 规划轮给蓝图，成文轮给正文：两轮都走慢通道，才能同时验 env 标记与"采纳后入账"。
    return p.includes('【蓝图】')
      ? { output: '【蓝图】\n{"scene_goal":"雨夜摊牌","plot_points":"对峙","conflicts":"旧账","character_changes":"主角动摇","hook":"门外有人","references":""}' }
      : { output: '雨夜的正文。他把伞收起来，抖掉上面的水。' };
  };
  let omitErr = '';
  try { await P.performToolbarAIWrite('续写本章'); } catch (e) { omitErr = e.message; }
  const norm = (v) => String(v || '').split(',').filter(Boolean).sort().join(',');
  const FULL = 'blueprint,events,foreshadows,memory,recall,scene';
  const PROSE = 'events,foreshadows,memory,recall,scene';
  check('P-OMIT-1 「重写本章」标记随规划轮的慢通道任务下发（含旧蓝图与"前面发生过什么"那一组）',
    bodies.length >= 1 && norm(bodies[0]?.env?.NOVEL_OMIT_LAYERS) === FULL
      && String(bodies[0].prompt || '').includes('【蓝图】'),
    omitErr || JSON.stringify(bodies.map((b) => ({ env: b.env || null, head: String(b.prompt || '').slice(0, 16) }))));
  // 两次前端装配都要带跳层参数：规划轮（defer）带全套，成文轮（direction）少 blueprint 一项
  // —— 成文轮发生时新蓝图已确认，那一层此刻装的就是新蓝图。
  const deferCall = ctxCalls.find((u) => u.includes('library_recall_phase=defer')) || '';
  const dirCall = ctxCalls.find((u) => u.includes('library_recall_phase=direction')) || '';
  check('P-OMIT-2 规划轮装配 omit 全套、成文轮装配少 blueprint（新蓝图必须可见）',
    norm(decodeURIComponent(deferCall).match(/omit_layers=([^&]*)/)?.[1]) === FULL
      && norm(decodeURIComponent(dirCall).match(/omit_layers=([^&]*)/)?.[1]) === PROSE,
    JSON.stringify({ ctxCalls: ctxCalls.map((u) => decodeURIComponent(u).slice(0, 120)) }));
  // 说明：这里**不**断言"重写模式额外补一次入账" —— 核对该需求时发现慢通道内核本来就会提交
  // 入账提案（前端再补一次会变成两套提案），所以重写模式在该处不改行为。本用例只守三条：
  // 慢通道任务的标记、两次装配的 omit 参数、以及流程仍能走到采纳。
  sandbox.fetch = saved.fetch; sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.reportClientLog = saved.report;
  sandbox.showAIWritingResult = saved.showResult; sandbox.applyAIWritingArticle = saved.apply; sandbox.runHarnessJob = saved.harness;
  sandbox.directAIWrite = saved.direct; sandbox.showBlueprintConfirm = saved.confirm; sandbox.showAITaskProgress = saved.card;
  P.state.currentChapterId = saved.chapterId; P.state.workId = saved.workId; P.state.work = saved.work;
  P.state.chapters = saved.chapters; P.state.aiContext = saved.aiContext;
  P.state.apiConfigs = saved.apiConfigs; P.state.activeConfigId = saved.activeConfigId;
}

// --- T6：五组独立导航（真实点击 + 每页只加载自己的数据）+ 章末状态面板 + 影响 / 逐章重建接线 ---
{
  const savedT6 = {
    workId: P.state.workId, work: P.state.work, loadedWorkId: P.state.loadedWorkId,
    chapters: P.state.chapters, volumes: P.state.volumes, characters: P.state.characters,
    worldEntries: P.state.worldEntries, currentChapterId: P.state.currentChapterId,
    view: P.state.view, aiTab: P.state.aiTab, storyState: P.state.storyState,
    editRules: P.state.editRules, authorStyle: P.state.authorStyle, branch: P.state.branch,
    rebuild: P.state.rebuild, rebuildLoaded: P.state.rebuildLoaded,
    chapterPanel: P.state.chapterPanel, chapterProposals: P.state.chapterProposals,
    chapterPanelView: P.state.chapterPanelView, chapterPanelFull: P.state.chapterPanelFull,
    impactRuns: P.state.impactRuns, impactRun: P.state.impactRun, impactRootId: P.state.impactRootId,
    repairRuns: P.state.repairRuns, repairRun: P.state.repairRun, repairPreview: P.state.repairPreview
  };
  const resetTemporalCaches = () => {
    P.state.editRules = null; P.state.authorStyle = null; P.state.storyState = null; P.state.branch = null;
    P.state.rebuild = null; P.state.rebuildLoaded = false;
    P.state.impactRuns = null; P.state.impactRun = null;
    P.state.repairRuns = null; P.state.repairRun = null; P.state.repairPreview = null;
    P.state.chapterPanel = null; P.state.chapterProposals = null; P.state.chapterPanelView = 'cast';
  };
  P.state.workId = 1;
  P.state.loadedWorkId = 1;
  P.state.work = { title: 'T6 测试书', author_note: '作者注' };
  P.state.volumes = [];
  P.state.chapters = [
    { id: 7, title: '第一章', content: '<p>旧正文第一段。</p>' },
    { id: 8, title: '第二章', content: '<p>旧正文二段。</p><p>旧正文三段。</p>' }
  ];
  P.state.characters = [{ id: 9, name: '林昭' }]; // 注意：角色表里没有任何 status 字段
  P.state.worldEntries = [];
  P.state.currentChapterId = 7;
  resetTemporalCaches();
  containers['#board-content'] = mkEl('board-content');

  // (1) 真实点击七个 tab（board-tab 是界面上的真实动作入口）：每一页只加载自己的数据
  const tabChecks = [
    { key: 'rules', must: ['/api/novel/editing'] },
    { key: 'style', must: ['/api/novel/style/samples', '/api/novel/style/profile', '/api/novel/author_intent'] },
    // v1.2.4（P0F）：故事状态页**不再**连带读时态引擎/影响/重建/回填 —— 它们都在独立设置页。
    // 这条断言因此从"必须读到"改成"必须读不到（+ 独立页必须读到）"，见下面的 T6-3b。
    { key: 'story-state', must: ['/api/novel/story_state', '/api/novel/state/disclosure'] },
    { key: 'branch', must: ['/api/novel/branch/sandboxes'] },
    { key: 'rebuild', must: ['/api/import/rebuild/status'] }
  ];
  const otherPages = {
    rules: ['/api/novel/style/', '/api/novel/story_state', '/api/novel/branch/', '/api/import/rebuild/status'],
    style: ['/api/novel/editing', '/api/novel/story_state', '/api/novel/branch/', '/api/import/rebuild/status'],
    'story-state': ['/api/novel/editing', '/api/novel/style/', '/api/novel/branch/', '/api/import/rebuild/status',
      '/api/novel/state/temporal', '/api/novel/state/backfill', '/api/novel/state/impact', '/api/novel/state/repair'],
    branch: ['/api/novel/editing', '/api/novel/style/', '/api/novel/story_state', '/api/import/rebuild/status'],
    rebuild: ['/api/novel/editing', '/api/novel/style/', '/api/novel/story_state', '/api/novel/branch/']
  };
  let isolationOk = true;
  const isolationDetail = [];
  for (const t of tabChecks) {
    resetTemporalCaches();
    const before = requests.length;
    await P.handleAction('board-tab', { dataset: { action: 'board-tab', board: 'ai', tab: t.key } }, {});
    const urls = requests.slice(before).map((r) => r.url);
    const missMust = t.must.filter((m) => !urls.some((u) => u.includes(m)));
    const leaked = (otherPages[t.key] || []).filter((m) => urls.some((u) => u.includes(m)));
    if (missMust.length || leaked.length) isolationOk = false;
    const pageHtml = String(containers['#board-content'].innerHTML);
    isolationDetail.push(`${t.key}:miss=${missMust.join(',') || '-'};leak=${leaked.join(',') || '-'}`);
    if (t.key === 'rules') {
      check('T6-1 编辑规则页独立渲染（三档 / 能力 / 扫描 / 保存）', pageHtml.includes('name="edit-tier"') && pageHtml.includes('data-action="scan-edit-rules"') && pageHtml.includes('data-action="save-edit-rules"'));
    }
    if (t.key === 'rebuild') check('T6-2 导入后重建页独立渲染（有真实内容，不是空壳）', pageHtml.length > 200);
  }
  check('T6-3 五组独立页面各自只发自己的请求（切一页不连带读取其余四页）', isolationOk, isolationDetail.join(' | '));

  // T6-3b（v1.2.4 P0F）：时态引擎设置独立成页后，它读自己的数据，但绝不连带读别页。
  {
    resetTemporalCaches();
    const before = requests.length;
    P.goView('temporal-settings');
    await P.render();
    await new Promise((r) => setTimeout(r, 40));
    const urls = requests.slice(before).map((r) => r.url);
    const must = ['/api/novel/state/temporal', '/api/novel/state/backfill', '/api/novel/state/impact', '/api/novel/state/repair'];
    const miss = must.filter((m) => !urls.some((u) => u.includes(m)));
    const leaked = ['/api/novel/editing', '/api/novel/style/', '/api/novel/branch/', '/api/import/rebuild/status']
      .filter((m) => urls.some((u) => u.includes(m)));
    const html = String(containers['#content'].innerHTML);
    check('T6-3b 时态引擎设置是独立视图：读 temporal/backfill/impact/repair，且不连带读编辑规则/样文/沙盘/导入重建',
      miss.length === 0 && leaked.length === 0
        && html.includes('时态引擎设置') && html.includes('ts-group')
        && html.includes('data-action="go-view" data-view="ai-board"'),
      `miss=${miss.join(',') || '-'};leak=${leaked.join(',') || '-'}`);
    // 故事状态页只留摘要 + 入口，长列表不再堆在同一页（第二张报障截图的成因）。
    P.goView('story-state');
    await P.render();
    const stateHtml = String(containers['#board-content'].innerHTML);
    check('T6-3c 故事状态页只保留摘要与「⚙ 时态引擎设置」入口，不再堆时态/影响/重建/回填长列表',
      stateHtml.includes('时态引擎设置') && stateHtml.includes('st-summary-line')
        && !stateHtml.includes('时态状态引擎（迁移与开关）')
        && !stateHtml.includes('存量重建（逐章按叙事顺序）')
        && !stateHtml.includes('id="impact-section"') && !stateHtml.includes('id="repair-section"'),
      stateHtml.slice(0, 120));
  }

  // (1b) 旧路由键 st 仍是兼容别名，且不再连带加载五组
  resetTemporalCaches();
  {
    const before = requests.length;
    await P.handleAction('board-tab', { dataset: { action: 'board-tab', board: 'ai', tab: 'st' } }, {});
    const urls = requests.slice(before).map((r) => r.url);
    const html = String(containers['#board-content'].innerHTML);
    check('T6-4 旧键 st 兼容：创作上下文仍可用，且不再自动加载编辑规则/样文/故事状态/沙盘/重建',
      P.state.aiTab === 'st' && html.includes('创作上下文')
        && !urls.some((u) => ['/api/novel/editing', '/api/novel/style/', '/api/novel/story_state', '/api/novel/branch/', '/api/import/rebuild/status'].some((m) => u.includes(m))),
      urls.slice(0, 4).join(' | '));
  }

  // (2) 章末状态面板：读真实后端时态状态（角色表里没有 status，面板显示的只能是后端投影）
  registered.set('#chapter-state-panel', mkEl('chapter-state-panel'));
  registered.set('#repair-section', mkEl('repair-section'));
  P.state.currentChapterId = 7;
  P.state.chapterPanel = null; P.state.chapterProposals = null; P.state.chapterPanelView = 'cast';
  temporalStub.panelCalls = [];
  P.goView('writing');
  await P.render();
  await new Promise((r) => setTimeout(r, 80));
  const panelEl = registered.get('#chapter-state-panel');
  const panelHtml7 = String(panelEl.innerHTML);
  const writingHtml = String(containers['#content'].innerHTML);
  check('T6-5 面板两次读取都带 work_id/chapter_id（章节面板 + 本章提案组）',
    requests.some((r) => r.url.includes('/api/novel/state/panel') && r.url.includes('work_id=1') && r.url.includes('chapter_id=7'))
      && requests.some((r) => r.url.includes('/api/novel/state/proposal-groups') && r.url.includes('chapter_id=7')));
  check('T6-6 面板渲染后端时态字段：出场角色 / 截至本章状态 / 状态变化 / 关系 / 剧情线 / 事件',
    panelHtml7.includes('林昭') && panelHtml7.includes('本章出场') && panelHtml7.includes('存活')
      && panelHtml7.includes('受伤') && panelHtml7.includes('师徒')
      && panelHtml7.includes('黑风谷任务') && panelHtml7.includes('林昭潜入钟楼'),
    panelHtml7.slice(0, 120));
  check('T6-7 过去章节不显示未来状态（第 7 章不出现第 8 章才发生的战死）', !panelHtml7.includes('战死'));
  check('T6-6b 面板表头含章节 / 章前章后 / 世界线 / 提交 / 有效性 / 可信前缀',
    panelHtml7.includes('第一章') && panelHtml7.includes('章后状态') && panelHtml7.includes('世界线')
      && panelHtml7.includes('提交 commit-abcde') && panelHtml7.includes('已确认（正式稿）') && panelHtml7.includes('可信前缀'));
  check('T6-6c 状态变化带原文证据与「定位」入口（不是只有结论）',
    panelHtml7.includes('原文证据') && panelHtml7.includes('伤口已经结痂') && panelHtml7.includes('data-action="panel-jump"'));
  {
    let jumped = false;
    const fakeNode = { children: [], textContent: '他伤口已经结痂，动作却更快了。', scrollIntoView: () => { jumped = true; } };
    const fakeEditor = mkEl('editor-content');
    fakeEditor.querySelectorAll = () => [fakeNode];
    registered.set('#editor-content', fakeEditor);
    await P.handleAction('panel-jump', { dataset: { action: 'panel-jump', quote: '伤口已经结痂' } }, {});
    check('T6-6d 证据「定位」在正文里找到引文后滚动到该段（不是只有按钮没有行为）', jumped === true);
    fakeEditor.querySelectorAll = () => []; // 编辑器在，但正文里没有这段引文（比如正文已被改过）
    await P.handleAction('panel-jump', { dataset: { action: 'panel-jump', quote: '正文里不存在的引文' } }, {});
    const lastToast = containers['#toast-root'].children[containers['#toast-root'].children.length - 1];
    check('T6-6e 找不到证据时给出诚实提示（不假装跳转成功）',
      String((lastToast && lastToast.textContent) || '').includes('没有找到这段证据'), String((lastToast && lastToast.textContent) || ''));
    registered.delete('#editor-content');
  }
  check('T6-8 面板在正文编辑区之外（editor-content / editor-status 之后），不进入正文字数与导出',
    writingHtml.indexOf('id="chapter-state-panel"') > writingHtml.indexOf('id="editor-content"')
      && writingHtml.indexOf('id="chapter-state-panel"') > writingHtml.indexOf('id="editor-status"'));

  // (2b) 三档视图：切到「全部故事状态」会带 full=1 重新取数，并渲染完整状态条目
  temporalStub.panelCalls.length = 0;
  await P.setChapterPanelView('all');
  const allHtml = String(panelEl.innerHTML);
  check('T6-9 「全部故事状态」档带 full=1 重新取数，并渲染完整状态条目（域 + 值）',
    temporalStub.panelCalls.some((c) => c.full === true) && allHtml.includes('全部故事状态')
      && allHtml.includes('存活') && allHtml.includes('进行中'), JSON.stringify(temporalStub.panelCalls));
  await P.setChapterPanelView('cast');

  // (2c) 本章提案一次确认：真实 POST 到 proposal-groups/:id/apply（原子组，模型侧不能确认）
  temporalStub.appliedProposals.length = 0;
  await P.confirmChapterProposals();
  check('T6-10 一次确认本章提案 = POST /novel/state/proposal-groups/:id/apply（无事件子集，整体确认）',
    temporalStub.appliedProposals.length === 1
      && requests.some((r) => r.method === 'POST' && r.url.includes('/api/novel/state/proposal-groups/bind-prop-1/apply')
        && JSON.parse(String(r.body)).events === undefined && JSON.parse(String(r.body)).chapter_id === 7));

  // (2d) 切章：面板请求目标章，且第 8 章显示第 8 章的状态（战死）
  temporalStub.panelCalls.length = 0;
  P.state.currentChapterId = 8;
  await P.render();
  await new Promise((r) => setTimeout(r, 80));
  const panelHtml8 = String(panelEl.innerHTML);
  check('T6-11 切章后面板请求本章（chapter_id=8）并显示该章状态（战死），不沿用上一章',
    temporalStub.panelCalls.some((c) => c.chapterId === 8) && panelHtml8.includes('战死') && panelHtml8.includes('第二章'),
    JSON.stringify(temporalStub.panelCalls));
  // (2e) 迟到响应：先发的慢请求（第 7 章）不得把状态画到已切到的第 8 章
  {
    temporalStub.panelDelays = { 7: 120, 8: 10 };
    P.state.currentChapterId = 7; P.state.chapterPanel = null; P.state.chapterProposals = null;
    const slow = P.refreshChapterStatePanel(7);
    await new Promise((r) => setTimeout(r, 5));
    P.state.currentChapterId = 8;
    await P.refreshChapterStatePanel(8);
    await slow;
    await new Promise((r) => setTimeout(r, 150));
    const raced = String(panelEl.innerHTML);
    check('T6-11b 迟到响应被请求序号拦下：慢的第 7 章响应不覆盖已切换到的第 8 章面板',
      raced.includes('第二章') && raced.includes('战死') && !raced.includes('第一章'), raced.slice(0, 90));
    temporalStub.panelDelays = null;
    P.state.currentChapterId = 7; P.state.chapterPanel = null; P.state.chapterProposals = null;
  }

  // (3) 影响分析（只分析、只标记；隐性因果，不是角色名搜索）
  P.state.currentChapterId = 7;
  resetTemporalCaches();
  // v1.2.4（P0F）：影响分析与逐章重建已迁入「时态引擎设置」独立页。
  P.goView('temporal-settings');
  await P.render();
  const statePage1 = String(containers['#content'].innerHTML);
  check('T6-12 影响区展示后端报告：需要复核 / 保留原文 / 隐性因果证据（前提 + 原文引文 + 资源依赖）',
    statePage1.includes('需要复核') && statePage1.includes('保留原文')
      && statePage1.includes('前提：王师傅仍然活着') && statePage1.includes('他还在等王师傅回信')
      && statePage1.includes('王师傅的护身符') && statePage1.includes('<details') && statePage1.includes('展开原因与证据'));
  temporalStub.impactPosts.length = 0;
  await P.impactAnalyze();
  check('T6-13 「分析影响」真实 POST（refresh=true）；分析阶段不产生任何正文写请求',
    temporalStub.impactPosts.length === 1 && temporalStub.impactPosts[0].chapter_id === 7 && temporalStub.impactPosts[0].refresh === true
      && !requests.some((r) => ['PUT', 'PATCH'].includes(r.method) && r.url.includes('/api/chapters/')));

  // (4) 逐章重建：按钮 → 一次性审批 → 启动；运行中不出现「应用」；就绪后才可应用；预览读只读端点
  temporalStub.repairRun = null; temporalStub.repairSteps = []; temporalStub.repairCandidate = null;
  temporalStub.repairGate = { can_apply: false, reasons: ['运行状态为 running'] };
  temporalStub.repairStarts.length = 0; temporalStub.repairActions.length = 0; temporalStub.approvals.length = 0;
  P.state.repairRuns = null; P.state.repairRun = null;
  await P.render();
  await P.repairStart();
  P.stopRepairPoll();
  check('T6-14 重建必须先签发一次性审批：POST /novel/approvals(op=repair_run_start) → POST /repair/start(带 approval_id)',
    temporalStub.approvals.length === 1 && temporalStub.approvals[0].op === 'repair_run_start' && temporalStub.approvals[0].root_chapter_id === 7
      && temporalStub.repairStarts.length === 1 && temporalStub.repairStarts[0].approval_id === 'appr-1'
      && temporalStub.repairStarts[0].root_chapter_id === 7 && temporalStub.repairStarts[0].work_id === 1);
  const runningHtml = P.repairSectionHtml();
  check('T6-15 运行中按章显示逐章进度；未就绪不出现「应用候选」按钮（只出现取消）',
    runningHtml.includes('逐章进度') && runningHtml.includes('第一章') && runningHtml.includes('第二章')
      && !runningHtml.includes('data-action="repair-apply"') && runningHtml.includes('data-action="repair-cancel"'));

  // 就绪 + 有候选：应用按钮出现；预览走只读 revision 端点做真实 diff
  temporalStub.repairRun = { ...temporalStub.repairRun, status: 'ready', result: { totals: { chapters: 2, kept: 1, repaired: 1, needs_review: 0, blocked: 0, model_calls: 2 }, halt: null } };
  temporalStub.repairSteps = temporalStub.repairSteps.map((s) => (s.chapter_id === 8
    ? { ...s, status: 'repaired', candidate_revision_id: 'rev-cand-1', candidate_binding_id: 'bind-cand-1', result: { reason: '按新前提最小修订' } }
    : { ...s, status: 'kept', result: { reason: '正文仍成立，保留原文' } }));
  temporalStub.repairCandidate = { head_commit_id: 'commit-cand-1', manifest_hash: 'manifest-hash-1' };
  temporalStub.repairGate = { can_apply: true, reasons: [] };
  await P.loadRepairRun('run-repair-1');
  await P.render();
  const readyHtml = P.repairSectionHtml();
  check('T6-16 就绪后出现「应用候选（需一次性审批）」按钮；保留章与修订章分开显示，候选预览按钮只挂在有候选的章',
    readyHtml.includes('data-action="repair-apply"') && readyHtml.includes('data-action="repair-preview"')
      && readyHtml.includes('保留原文') && readyHtml.includes('按新前提最小修订'));
  await P.repairPreview(0);
  check('T6-17 候选预览读只读 /novel/state/revision（不是本地编造），并与当前正文逐段 diff',
    requests.some((r) => r.method === 'GET' && r.url.includes('/api/novel/state/revision') && r.url.includes('revision_id=rev-cand-1'))
      && String(containers['#content'].innerHTML).includes('新的正文第一段'));
  temporalStub.approvals.length = 0;
  await P.repairAction('apply');
  check('T6-18 应用候选：签发 repair_run_apply 一次性审批 → POST /repair/apply（带 approval_id，正文切换由服务端原子完成）',
    temporalStub.approvals.length === 1 && temporalStub.approvals[0].op === 'repair_run_apply' && temporalStub.approvals[0].run_id === 'run-repair-1'
      && temporalStub.repairActions.some((a) => a.action === 'apply' && a.body.approval_id === 'appr-1' && a.body.run_id === 'run-repair-1'));

  P.stopRepairPoll();
  delete containers['#board-content'];
  registered.delete('#chapter-state-panel');
  registered.delete('#repair-section');
  Object.assign(P.state, savedT6);
  temporalStub.panelCalls = [];
  temporalStub.appliedProposals = [];
  temporalStub.impactPosts = [];
  temporalStub.repairRun = null; temporalStub.repairSteps = []; temporalStub.repairCandidate = null;
  temporalStub.repairGate = { can_apply: false, reasons: [] };
  temporalStub.repairStarts = []; temporalStub.repairActions = []; temporalStub.approvals = [];
}

// --- T7：时态引擎开关（迁移门禁 / 预算告知）与存量重建（逐章按钮流程 + bootstrap 候选）---
{
  const savedT7 = {
    workId: P.state.workId, work: P.state.work, loadedWorkId: P.state.loadedWorkId,
    chapters: P.state.chapters, volumes: P.state.volumes, characters: P.state.characters,
    currentChapterId: P.state.currentChapterId, view: P.state.view, aiTab: P.state.aiTab,
    temporalEngine: P.state.temporalEngine, temporalEngineEnable: P.state.temporalEngineEnable,
    backfill: P.state.backfill, backfillStep: P.state.backfillStep, backfillRunner: P.state.backfillRunner,
    chapterPanel: P.state.chapterPanel
  };
  P.state.workId = 1; P.state.loadedWorkId = 1;
  P.state.work = { title: 'T7 测试书' };
  P.state.volumes = [];
  P.state.chapters = [
    { id: 7, title: '第一章', content: '<p>旧正文第一段。</p>' },
    { id: 8, title: '第二章', content: '<p>旧正文二段。</p>' },
    { id: 9, title: '第三章', content: '<p>旧正文三段。</p>' }
  ];
  P.state.characters = [{ id: 9, name: '王师傅' }];
  P.state.currentChapterId = 7;
  P.state.temporalEngine = null; P.state.temporalEngineEnable = null;
  P.state.backfill = null; P.state.backfillStep = null; P.state.backfillRunner = null;
  temporalStub.temporal = temporalStub.engineDefault();
  temporalStub.backfill = temporalStub.backfillDefault();
  temporalStub.temporalPuts.length = 0; temporalStub.stepPosts.length = 0;
  temporalStub.confirmPosts.length = 0; temporalStub.bootstrapPosts.length = 0;
  temporalStub.temporalFail = false; temporalStub.temporalBroken = false;
  containers['#board-content'] = mkEl('board-content');

  const lastToastText = () => {
    const box = containers['#toast-root'];
    const last = box && box.children[box.children.length - 1];
    return String((last && last.textContent) || '');
  };

  // (1) 打开页面：引擎卡 + 存量重建卡都读真实后端字段
  const before7 = requests.length;
  P.goView('temporal-settings');
  await P.render();
  await new Promise((r) => setTimeout(r, 40));
  const t7page = String(containers['#content'].innerHTML);
  const t7urls = requests.slice(before7).map((r) => r.url);
  check('T7-1 故事状态页渲染引擎卡与存量重建卡（真实迁移 / 预算 / 逐章状态字段，不是占位文案）',
    t7page.includes('时态状态引擎（迁移与开关）') && t7page.includes('旧作品默认不启用')
      && t7page.includes('启用后的待重建范围：共 3 章') && t7page.includes('预计模型调用 2 次')
      && t7page.includes('扫描旧字段待确认 1 条')
      && t7page.includes('存量重建（逐章按叙事顺序）') && t7page.includes('可信前缀：截至第 1 章')
      && t7page.includes('待处理章节（2）') && t7page.includes('未冻结修订'),
    t7page.slice(0, 140));
  check('T7-1b 页面真实请求 /novel/state/temporal 与 /novel/state/backfill（都带 work_id）',
    t7urls.some((u) => u.includes('/api/novel/state/temporal') && u.includes('work_id=1'))
      && t7urls.some((u) => u.includes('/api/novel/state/backfill') && u.includes('work_id=1')),
    t7urls.slice(0, 6).join(' | '));
  check('T7-2 三个开关分离：引擎 / 自动分析 / 逐章重建各自独立按钮，自动分析与重建在引擎未开启时不可点',
    t7page.includes('data-flag="temporal_enabled"') && t7page.includes('data-flag="auto_analysis_enabled"') && t7page.includes('data-flag="repair_enabled"')
      && /data-flag="auto_analysis_enabled"[^>]*disabled/.test(t7page) && /data-flag="repair_enabled"[^>]*disabled/.test(t7page));

  // (2) 首次启用：只带一个 flag；enable_scope 展示预算与待重建范围
  await P.temporalToggle('temporal_enabled', true);
  const afterEnableHtml = String(containers['#content'].innerHTML);
  check('T7-3 首次启用只 PUT temporal_enabled=true（不连带开启其它开关），并展示服务端 enable_scope（待重建 2 章 / 预计 2 次调用）',
    temporalStub.temporalPuts.length === 1 && temporalStub.temporalPuts[0].temporal_enabled === true && temporalStub.temporalPuts[0].work_id === 1
      && temporalStub.temporalPuts[0].auto_analysis_enabled === undefined && temporalStub.temporalPuts[0].repair_enabled === undefined
      && afterEnableHtml.includes('启用范围（本次启用时告知）：待重建 2 章')
      && lastToastText().includes('已启用') && lastToastText().includes('预计 2 次模型调用'),
    JSON.stringify(temporalStub.temporalPuts) + ' | ' + lastToastText());

  // (3) 自动分析（独立开关）与逐章重建（独立开关）各自 PUT 自己
  await P.temporalToggle('auto_analysis_enabled', true);
  await P.temporalToggle('repair_enabled', true);
  check('T7-4 自动分析 / 逐章重建是独立开关：各自单独 PUT 自己的 flag（不重发引擎开关）',
    temporalStub.temporalPuts.length === 3
      && temporalStub.temporalPuts[1].auto_analysis_enabled === true && temporalStub.temporalPuts[1].temporal_enabled === undefined
      && temporalStub.temporalPuts[2].repair_enabled === true && temporalStub.temporalPuts[2].temporal_enabled === undefined,
    JSON.stringify(temporalStub.temporalPuts));

  // (4) 迁移门禁：缺表时禁止开启（按钮禁用 + 明确警示）
  temporalStub.temporalBroken = true; P.state.temporalEngine = null;
  await P.render();
  const brokenHtml = String(containers['#content'].innerHTML);
  check('T7-5 迁移缺表/缺索引时禁止开启（按钮禁用 + 明确警示，不吞错误继续跑）',
    brokenHtml.includes('缺失：story_commits') && brokenHtml.includes('迁移未完成前不允许开启')
      && /data-flag="temporal_enabled"[^>]*disabled/.test(brokenHtml));
  temporalStub.temporalBroken = false; P.state.temporalEngine = temporalStub.temporal = temporalStub.engineDefault();

  // (5) 逐章：冻结并生成抽取请求（真实 POST，不带 result；不调用模型、不写正文）
  temporalStub.stepPosts.length = 0;
  const beforeStep = requests.length;
  await P.backfillStepRun(8);
  const stepHtml = String(containers['#content'].innerHTML);
  check('T7-6 「冻结并生成抽取请求」真实 POST step（无 result、不调用模型），界面给出「复制抽取请求」与「记录本机结果」入口',
    temporalStub.stepPosts.length === 1 && temporalStub.stepPosts[0].chapter_id === 8 && temporalStub.stepPosts[0].result === undefined
      && stepHtml.includes('已生成抽取请求（未调用模型）') && stepHtml.includes('复制抽取请求')
      && stepHtml.includes('data-action="backfill-record"') && stepHtml.includes('data-action="copy-text"'),
    JSON.stringify(temporalStub.stepPosts) + ' | ' + stepHtml.slice(0, 120));
  check('T7-6b 生成抽取请求不产生任何正文写入（没有 chapters 的 PUT/PATCH）',
    !requests.slice(beforeStep).some((r) => ['PUT', 'PATCH'].includes(r.method) && r.url.includes('/api/chapters/')));

  // (6) 记录本机结果：注入 runner 走本机管线 → 解析 JSON → POST step（带 result）→ 候选登记
  let t7ranPrompt = '';
  P.state.backfillRunner = async ({ prompt }) => {
    t7ranPrompt = prompt;
    return '```json\n{"events":[{"ops":[{"type":"set","cell":{"domain":"character","entityId":"王师傅","predicate":"status","scope":"canon","holderId":null},"expected":{"kind":"missing"},"value":"存活"}],"evidence":[{"quote":"他在等回信","narrative":"present"}]}]}\n```';
  };
  temporalStub.stepPosts.length = 0;
  const beforeRecord = requests.length;
  await P.backfillStepRun(8, { record: true });
  check('T7-7 「记录本机结果」走本机管线（生产等价 runPipelineStage）：解析 JSON 后 POST step（带 result）→ 候选 pending_confirm，未写正式状态',
    temporalStub.stepPosts.length === 1 && !!temporalStub.stepPosts[0].result && t7ranPrompt.includes('状态记账员')
      && String(containers['#content'].innerHTML).includes('候选已登记（未写正式状态）')
      && !requests.slice(beforeRecord).some((r) => r.method === 'POST' && r.url.includes('/novel/state/proposal-groups')),
    t7ranPrompt.slice(0, 80));
  P.state.backfillRunner = null;

  // (7) 确认本章：作者动作、真实 POST；跳章被服务端拒绝时如实报错
  temporalStub.confirmPosts.length = 0;
  await P.backfillConfirmRun(8);
  check('T7-8 「确认本章」真实 POST confirm（作者动作）；可信前缀提示来自服务端返回',
    temporalStub.confirmPosts.length === 1 && temporalStub.confirmPosts[0].chapter_id === 8
      && lastToastText().includes('可信前缀前进'), lastToastText());
  await P.backfillConfirmRun(9);
  check('T7-8b 跳章确认被服务端 409 拒绝时如实报错（不假装成功）', lastToastText().includes('确认失败'), lastToastText());

  // (8) bootstrap：扫描旧字段建立候选；决定（开篇 / 拒绝 / 转本章）都真实 POST decide
  temporalStub.bootstrapPosts.length = 0;
  temporalStub.backfill = temporalStub.backfillDefault();
  P.state.backfill = null;
  await P.backfillBootstrapPlan();
  const bootHtml = String(containers['#content'].innerHTML);
  check('T7-9 「扫描旧字段建立候选」真实 POST bootstrap/plan；候选列表显示来源与值，并提供 开篇/拒绝/转章节 三种决定',
    temporalStub.bootstrapPosts.some((x) => x.action === 'plan')
      && bootHtml.includes('开篇设定候选（旧字段扫描）') && bootHtml.includes('王师傅')
      && bootHtml.includes('characters.status') && bootHtml.includes('作为开篇设定')
      && bootHtml.includes('data-effective="chapter"') && bootHtml.includes('转为该章提案'),
    JSON.stringify(temporalStub.bootstrapPosts));
  temporalStub.bootstrapPosts.length = 0;
  await P.backfillBootstrapDecide('bind-boot-1', 'reject');
  check('T7-9b 「拒绝」真实 POST decide(decision=reject)：不写任何状态（以服务端返回为准）',
    temporalStub.bootstrapPosts.length === 1 && temporalStub.bootstrapPosts[0].body.decision === 'reject'
      && temporalStub.bootstrapPosts[0].body.candidate_id === 'bind-boot-1');
  temporalStub.bootstrapPosts.length = 0;
  await P.backfillBootstrapDecide('bind-boot-1', 'confirm', 'chapter', 8);
  check('T7-9c 「转为该章提案」带 effective=chapter + 作者指定 chapter_id（生效章由作者决定）',
    temporalStub.bootstrapPosts.length === 1 && temporalStub.bootstrapPosts[0].body.effective === 'chapter'
      && temporalStub.bootstrapPosts[0].body.chapter_id === 8 && temporalStub.bootstrapPosts[0].body.decision === 'confirm');

  // (9) 接口失败不伪装：显示真实失败原因（不冒充"没有此功能"、不显示推测内容）
  temporalStub.temporalFail = true; P.state.temporalEngine = null;
  await P.render();
  check('T7-10 引擎接口失败时显示读取失败与原因（不冒充"未开启"，也不显示推测内容）',
    String(containers['#content'].innerHTML).includes('读取失败：temporal boom'));
  temporalStub.temporalFail = false; P.state.temporalEngine = null;

  // (10) 章末面板空态指向本页开关（跨页闭环）
  P.state.chapterPanel = { enabled: false };
  check('T7-11 章末面板未启用空态指向「故事状态与披露」页开启（与 T7 开关卡闭环）',
    P.chapterPanelHtml().includes('可在「故事状态与披露」页开启'));

  delete containers['#board-content'];
  Object.assign(P.state, savedT7);
  temporalStub.temporal = temporalStub.engineDefault();
  temporalStub.backfill = temporalStub.backfillDefault();
  temporalStub.temporalPuts.length = 0; temporalStub.stepPosts.length = 0;
  temporalStub.confirmPosts.length = 0; temporalStub.bootstrapPosts.length = 0;
  temporalStub.temporalFail = false; temporalStub.temporalBroken = false;
}

// --- F3（2026-10-06）：「旧内容是否保存？」是/否弹窗 -------------------------------
// 现场：正文被新内容覆盖前，作者手里那一版**还没落盘**的旧内容被静默处理（悄悄落盘或悄悄丢弃），
// 作者无从选择。作者要求：未保存的内容弹窗告知「旧内容是否保存？」，是/否两个答案都继续写入新内容。
{
  const saved = {
    workId: P.state.workId, chapters: P.state.chapters, currentChapterId: P.state.currentChapterId,
    snap: P.state.editorSaveSnapshot, pendingMap: P.state.editorPendingByChapter,
    conflict: P.state.editorConflictSnapshot, failed: P.state.editorSaveFailedSnapshot,
    emptyBlocked: P.state.editorEmptyBlocked, pendingOld: P.state.pendingOldContent,
    api: sandbox.api, toast: sandbox.toast, closeModal: sandbox.closeModal,
    lastProposals: P.state.pendingProposalSelection,
  };
  const prevEditor = containers['#editor-content'];
  const prevTitle = containers['#editor-title'];
  const editor = mkEl('editor-content', 'div');
  editor.dataset.chapterId = '107';
  editor.innerHTML = '<p>作者手里的旧稿</p>';
  const titleEl = mkEl('editor-title', 'input'); titleEl.value = '第107章';
  containers['#editor-content'] = editor;
  containers['#editor-title'] = titleEl;
  P.state.workId = 1;
  P.state.currentChapterId = 107;
  P.state.chapters = [{ id: 107, title: '第107章', content: '<p>库里的旧稿</p>', summary: 's', updated_at: 'v1' }];
  const versionPosts = [];
  const adoptBodies = [];
  sandbox.api = async (p, o = {}) => {
    const url = String(p);
    if (url.includes('/chapter_versions')) { versionPosts.push(o && o.body); return { id: 9, created_at: 't' }; }
    if (url.includes('/novel/adopt')) {
      adoptBodies.push(o && o.body);
      return { ok: true, adopt: { legacy: { events: 1, memories: 0, guard_failed: [] }, chapter_updated_at: 'v2' } };
    }
    if (/\/chapters\/107$/.test(url)) return { id: 107, content_hash: 'h1', updated_at: 'v1' };
    return { ok: true };
  };
  sandbox.toast = () => {};
  // ⚠️ 本套件的 DOMParser 桩 parseFromString 返回**空 body**（见文件上方的桩定义），
  // 于是真实的 sanitizeEditorHtml 在这个环境里必然消毒成空串 —— 那是桩的限制，不是被测行为。
  // 这里换成"身份消毒 + 计数"，才能同时断言两件真事：①旧内容确实经消毒路径交出 ②内容没有被吞掉。
  const realSanitize = sandbox.sanitizeEditorHtml;
  let sanitizeCalls = 0;
  sandbox.sanitizeEditorHtml = (h) => { sanitizeCalls += 1; return String(h); };
  const withUnsavedOld = () => {
    P.state.editorSaveSnapshot = { id: 107, content: '<p>作者手里的旧稿</p>', title: '第107章' };
    P.state.editorPendingByChapter = new Map();
    P.state.editorConflictSnapshot = null;
    P.state.editorSaveFailedSnapshot = null;
    P.state.editorEmptyBlocked = null;
    P.state.pendingOldContent = null;
  };
  const modalHtml = () => String(containers['#modal-root'].innerHTML);
  const tick = () => new Promise((r) => setTimeout(r, 0));

  // ① 有未保存内容 → 必须问，且只给是/否两个出口 + 遮罩不关
  withUnsavedOld(); versionPosts.length = 0; sanitizeCalls = 0; containers['#modal-root'].innerHTML = '';
  const pYes = P.settleOldContentBeforeOverwrite(107);
  await tick();
  check('F3-1 正文即将被覆盖且这一章有未落盘的旧内容 → 弹出「旧内容是否保存？」',
    !!P.state.pendingOldContent && Number(P.state.pendingOldContent.chapterId) === 107,
    JSON.stringify(P.state.pendingOldContent && P.state.pendingOldContent.chapterId));
  check('F3-2 弹窗只给是/否两个出口，且遮罩不关（误触关闭等于把选择丢掉）',
    modalHtml().includes('旧内容是否保存？') && modalHtml().includes('save-old-content-yes')
      && modalHtml().includes('save-old-content-no') && P.state.modalProtected === true,
    JSON.stringify({ protected: P.state.modalProtected, html: modalHtml().replace(/<[^>]*>/g, ' ').slice(0, 80) }));
  // 标题里必须出现"旧内容是否保存"这七个字，而不是含糊的"是否继续"
  check('F3-3 弹窗文案区分"旧那一版怎么处理"与"要不要继续"（不问是否继续）',
    modalHtml().includes('旧内容是否保存？') && !modalHtml().includes('是否继续'));
  await P.handleAction('save-old-content-yes', { dataset: { action: 'save-old-content-yes' } });
  const verdictYes = await pYes;
  check('F3-4 选「是」：旧内容经白名单消毒路径存进本章历史版本，且真的落到服务端',
    verdictYes === 'save' && versionPosts.length === 1 && Number(versionPosts[0].chapter_id) === 107
      && String(versionPosts[0].content).includes('作者手里的旧稿') && sanitizeCalls === 1,
    JSON.stringify({ verdictYes, posts: versionPosts.length, sanitizeCalls, body: versionPosts[0] }));
  check('F3-5 选「是」之后它从本地待保存队列撤下（否则自动重试会把新正文倒回旧稿）',
    !P.state.editorSaveSnapshot && !P.state.editorPendingByChapter.has(107) && !P.state.editorConflictSnapshot);

  // ② 选「否」：不为这一版额外留档，同样撤下；仍然不拦操作
  withUnsavedOld(); versionPosts.length = 0;
  const pNo = P.settleOldContentBeforeOverwrite(107);
  await tick();
  await P.handleAction('save-old-content-no', { dataset: { action: 'save-old-content-no' } });
  const verdictNo = await pNo;
  check('F3-6 选「否」：不为这一版额外留档（不发 /chapter_versions），队列照样撤下',
    verdictNo === 'discard' && versionPosts.length === 0 && !P.state.editorSaveSnapshot,
    JSON.stringify({ verdictNo, posts: versionPosts.length }));

  // ③ ✕ 关掉也必须有个结局，且默认按「是」收口（误触关闭最不该丢作者那一版）
  withUnsavedOld(); versionPosts.length = 0;
  const pClose = P.settleOldContentBeforeOverwrite(107);
  await tick();
  sandbox.closeModal();
  const verdictClose = await pClose;
  check('F3-7 ✕ 关掉弹窗不会让这次写入永远挂着：默认按「是」收口并保存旧内容',
    verdictClose === 'save' && versionPosts.length === 1,
    JSON.stringify({ verdictClose, posts: versionPosts.length }));
  containers['#modal-root'].innerHTML = '';

  // ④ 没有未保存内容 → 不打扰（不回退 2026-10-05「提示只属于导航」的修正）
  P.state.editorSaveSnapshot = null;
  P.state.editorPendingByChapter = new Map();
  P.state.pendingOldContent = null;
  const pNone = await P.settleOldContentBeforeOverwrite(107);
  check('F3-8 这一章没有未落盘内容时不弹窗、不问任何问题',
    pNone === '' && !P.state.pendingOldContent);

  // ⑤ 接线：「替换当前正文」这条覆盖路径在写入前必须先问过（问的是被覆盖的那一章）
  const seenIds = [];
  const realSettle = sandbox.settleOldContentBeforeOverwrite;
  sandbox.settleOldContentBeforeOverwrite = async (id) => { seenIds.push(Number(id)); return 'discard'; };
  withUnsavedOld();
  P.state.pendingProposalSelection = { workId: 1, refs: ['event:71', 'memory:71'], ids: [71] };
  await sandbox.applyAIWritingArticle('replace', '<p>AI 新稿</p>', 107);
  check('F3-9 「替换当前正文」在写入前先问过「旧内容是否保存？」（按目标章）',
    seenIds.join(',') === '107', JSON.stringify(seenIds));
  sandbox.settleOldContentBeforeOverwrite = realSettle;

  // ⑥ F1：交给服务端的提案引用必须带来源类型（裸 id 在两表之间会撞号）
  const lastAdopt = adoptBodies[adoptBodies.length - 1];
  check('F3-10 采纳把带类型的提案引用交给服务端（event:71 / memory:71，不再只有裸 id）',
    !!lastAdopt && Array.isArray(lastAdopt.legacy_proposal_refs)
      && lastAdopt.legacy_proposal_refs.join(',') === 'event:71,memory:71',
    JSON.stringify(lastAdopt && lastAdopt.legacy_proposal_refs));

  // ⑦ F2：被零损失护栏拦下的记忆提案要如实说出来，但不谎报整次失败
  const guardMsgs = [];
  sandbox.toast = (m) => { guardMsgs.push(String(m)); };
  P.reportLegacyGuardFailures([{ proposal_id: 1, reasons: ['实体覆盖率 56% 低于下限 100%（丢失 7/16）：夜鸦、陈牧野'] }]);
  check('F3-11 护栏拦下时如实告知（正文已写入 + 缺哪些实体），不谎报"整次失败"',
    guardMsgs.length === 1 && guardMsgs[0].includes('正文已写入') && guardMsgs[0].includes('夜鸦'),
    JSON.stringify(guardMsgs));
  guardMsgs.length = 0;
  P.reportLegacyGuardFailures([]);
  check('F3-12 没有被拦提案时不发任何提示（阴性对照，不误报护栏）', guardMsgs.length === 0);
  sandbox.toast = () => {};

  // ⑧ F1：复选框携带带类型引用，读取点据此产出 refs
  check('F3-13 提案复选框带 data-proposal-ref（event:7 / memory:9），裸 id 仅作兼容保留',
    P.proposalRefOf({ id: 7, type: 'event' }) === 'event:7'
      && P.proposalRefOf({ id: 9, type: 'memory' }) === 'memory:9'
      && P.proposalIdsOfRefs(['event:7', 'memory:9', 'event:7']).join(',') === '7,9',
    JSON.stringify([P.proposalRefOf({ id: 7, type: 'event' }), P.proposalRefOf({ id: 9, type: 'memory' })]));

  // 恢复现场
  sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.closeModal = saved.closeModal;
  sandbox.sanitizeEditorHtml = realSanitize;
  if (prevEditor) containers['#editor-content'] = prevEditor; else delete containers['#editor-content'];
  if (prevTitle) containers['#editor-title'] = prevTitle; else delete containers['#editor-title'];
  P.state.workId = saved.workId; P.state.chapters = saved.chapters; P.state.currentChapterId = saved.currentChapterId;
  P.state.editorSaveSnapshot = saved.snap; P.state.editorPendingByChapter = saved.pendingMap;
  P.state.editorConflictSnapshot = saved.conflict; P.state.editorSaveFailedSnapshot = saved.failed;
  P.state.editorEmptyBlocked = saved.emptyBlocked; P.state.pendingOldContent = saved.pendingOld;
  P.state.pendingProposalSelection = saved.lastProposals;
  containers['#modal-root'].innerHTML = '';
}

// --- 13b) 第四批（2026-10-08）：事实锁 / 跨段整句重复 / 转场桥 / 保护规则进润色通道 ---
// 依据：作者拿"审稿前 vs 审稿后"两版正文做的对比复核，点名了六类问题。这一组把其中
// **能在源码里确定性命中**的四类钉住（另外两类是取舍问题，见 probe-scan-round4 的测量值）。
{
  const K = sandbox.NovelPatchSafety;

  // ① 事实锁：单点改名（复核稿里的 1738→1736）
  const lockBase = [
    '岳宸炎站在队伍中间，手里攥着那张排号纸。纸已经被他捏出了毛边，右上角的数字是1738。',
    '李拓把手掌按上去。',
  ].join('\n\n');
  const lockAnchor = '岳宸炎站在队伍中间，手里攥着那张排号纸。纸已经被他捏出了毛边，右上角的数字是1738。';
  const lockPatch = [{ issue: 1, anchor: lockAnchor, revised: lockAnchor.replace('1738', '1736') }];
  const charsOpt = { characters: ['岳宸炎', '王磊', '李拓'] };
  const lockGate = P.patchSafetyGate(lockBase, lockPatch, charsOpt);
  check('118a 事实锁：把 1738 单点改成 1736 → 该条补丁不进差异稿',
    lockGate.blocked.length === 1 && lockGate.blocked[0].code === 'fact_lock_conflict',
    JSON.stringify(lockGate.blocked.map((b) => b.code)));
  check('118b 事实锁：拦下的理由**并列两处位置**（不是只给一个错误码）',
    /第 \d+ 段/.test(String(lockGate.blocked[0] && lockGate.blocked[0].conflict)),
    String(lockGate.blocked[0] && lockGate.blocked[0].conflict));
  check('118c 事实锁：没有人物卡名字时判据静默（宁可漏，也不猜主人）',
    P.patchSafetyGate(lockBase, lockPatch, {}).blocked.length === 0);
  check('118d 事实锁：只压缩描写、不动编号的补丁照常放行',
    P.patchSafetyGate(lockBase, [{ issue: 2, anchor: '李拓把手掌按上去。', revised: '李拓把手按上去。' }], charsOpt)
      .allowed.length === 1);
  const dirtyBase = ['岳宸炎的排号纸是1736。', '岳宸炎的排号纸是1738。', '李拓把手掌按上去。'].join('\n\n');
  check('118e 事实锁：底稿自带的矛盾不把无关补丁一起拦死（门禁不得变成不可用状态）',
    P.patchSafetyGate(dirtyBase, [{ issue: 3, anchor: '李拓把手掌按上去。', revised: '李拓把手按上去。' }], charsOpt)
      .allowed.length === 1);

  // ② 跨段整句重复（复核稿里的真实事故）
  const dupText = [
    '岳宸炎把手从石板上拿开。',
    '岳宸炎把手从石板上拿开。',
    '岳宸炎把手从石板上拿开。',
  ].join('\n\n');
  check('118f 跨段整句重复：同一句出现在 3 段 → 报（相邻窗口 2 段抓不到它）',
    K.scanCrossParagraphDuplicates(dupText).length === 1);
  check('118g 跨段整句重复：只重复一次（2 段）→ 不报（避开合法复沓）',
    K.scanCrossParagraphDuplicates('岳宸炎把手从石板上拿开。\n\n岳宸炎把手从石板上拿开。').length === 0);

  // ③ 转场桥（复核稿里的真实事故）
  const withBridge = [
    '整个画面都白了。',
    '再切回来的时候，镜头已经拉到了场地外面。',
    '外面在下雪。',
  ].join('\n\n');
  const withoutBridge = ['整个画面都白了。', '外面在下雪。'].join('\n\n');
  check('118h 转场桥：删掉「镜头拉到场地外面」→ 外景失去来源 → 报告（不拦）',
    K.sceneBridgeRisks(withoutBridge, '再切回来的时候，镜头已经拉到了场地外面。', '', 1, {}).length === 1);
  check('118i 转场桥：转场句还在时 → 不报（阴性对照）',
    K.sceneBridgeRisks(withBridge, '整个画面都白了。', '整个画面都白了。', 0, {}).length === 0);
  const bridgeRun = P.patchSafetyVerify(withBridge, withoutBridge, {});
  check('118j 转场桥：修后核验（整章重写兜底路径）也能报出这段断裂',
    bridgeRun.some((f) => f.code === 'scene_bridge'), JSON.stringify(bridgeRun.map((f) => f.code)));

  // ④ 保护规则必须进润色 / 修稿提示词（复核稿第一号缺口：这两条通道此前一条规则都没有）
  const savedEditRules = P.state.editRules;
  P.state.editRules = {
    catalog: { protection: { text: '【编辑保护规则（所有档位共用）】\n8. 数字锁：编号、排号、年龄、日期、等级、概率是既有事实。' } },
    selection: null,
  };
  const polishMsgs = P.buildAIPolishMessages('岳宸炎的排号纸是1738。', '');
  check('118k 润色提示词带上编辑保护规则（此前这条通道一条保护规则都没有）',
    polishMsgs[0].role === 'system' && polishMsgs[0].content.includes('数字锁'),
    String(polishMsgs[0].content).slice(0, 60));
  check('118l 修稿（补丁式）提示词带上编辑保护规则',
    P.buildAIRevisionPatchPrompt('岳宸炎的排号纸是1738。', ['问题一']).includes('数字锁'));
  check('118m 修稿（整章重写兜底路径）提示词带上编辑保护规则',
    P.buildAIRevisionPrompt('岳宸炎的排号纸是1738。', ['问题一']).includes('数字锁'));
  // 取不到目录时必须如实降级，不假装有规则
  P.state.editRules = null;
  const noRuleMsgs = P.buildAIPolishMessages('正文。', '');
  check('118n 取不到规则目录时如实写明"本轮未取到规则正文"（不假装有规则）',
    noRuleMsgs[0].content.includes('未取到规则正文'), String(noRuleMsgs[0].content).slice(-60));
  P.state.editRules = savedEditRules;

  // 目录必须在**启动时**就取回来：润色可以从编辑器工具栏直接触发，
  // 作者不需要打开「编辑规则」页；只在那一页加载会让"开机后第一次润色"没有保护规则。
  check('118o 启动流程里预先取回编辑规则目录（润色不依赖作者先打开设置页）',
    /async function init\(\)[\s\S]{0,1200}loadEditRules\(true\)/.test(String(src)),
    String(src).indexOf('loadEditRules(true)') >= 0 ? 'loadEditRules(true) 出现在 src' : '缺少启动预取');
}

// ── 接线修复（2026-10-08）：把"有写路径、界面打不开"的开关补上界面动作 ──────────
// 判据钉的是**动作函数发出的请求体**，而不是"界面上有没有一个勾选框"：
// 这套前端桩里 `El` 没有 `matches()`、`addEventListener` 是空操作（无法派发事件），
// 所以能测的前提是动作本身是**可调用的有名函数**（`temporalToggle` 就是这个模式）。
{
  const savedFetch = sandbox.fetch;
  const puts = [];
  sandbox.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('/novel/semantic') && method === 'PUT') {
      puts.push(JSON.parse(String(opts.body || '{}')));
      return { ok: true, status: 200, text: async () => '{"ok":true,"enabled":true,"dedup_recall":true}' };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };
  try {
    await sandbox.setRecallDedup(true);
    await sandbox.setRecallDedup(false);
  } finally {
    sandbox.fetch = savedFetch;
  }
  check('119f 召回去重开关发出 PUT /novel/semantic 且带 dedup_recall（此前界面上够不到这一档）',
    puts.length === 2 && puts[0].dedup_recall === true && puts[1].dedup_recall === false,
    JSON.stringify(puts));
}

// ── 接线修复（2026-10-08）第二批：另三个"有写路径、界面打不开"的开关 ────────────
{
  const savedFetch = sandbox.fetch;
  const calls = [];
  sandbox.fetch = async (url, opts = {}) => {
    calls.push({
      url: String(url),
      method: String(opts.method || 'GET').toUpperCase(),
      body: opts.body ? JSON.parse(String(opts.body)) : null,
    });
    return { ok: true, status: 200, text: async () => '{"ok":true,"enabled":true}' };
  };
  try {
    await sandbox.setMemoryAutoCompress(true);
    await sandbox.setNovelIndexEnabled(true);
    await sandbox.rebuildNovelIndex();
    await sandbox.setLibraryIndexEnabled(true);
    await sandbox.rebuildLibraryIndex();
  } finally {
    sandbox.fetch = savedFetch;
  }
  const hit = (m, frag) => calls.find((c) => c.method === m && c.url.includes(frag));
  const memPut = hit('PUT', '/novel/memory_auto_compress');
  check('119g 自动压缩开关发出 PUT /novel/memory_auto_compress（它计费，作者必须能显式开关）',
    memPut && memPut.body && memPut.body.enabled === true, JSON.stringify(memPut));

  const novPut = hit('PUT', '/novel/novel_index');
  const novRebuild = hit('POST', '/novel/novel_index/rebuild');
  check('119h 资产索引：开关与重建都从界面可达（重建必须带 work_id）',
    novPut && novPut.body && novPut.body.enabled === true && novRebuild && /work_id=\d+/.test(novRebuild.url),
    JSON.stringify([novPut, novRebuild]));

  const libPut = hit('PUT', '/novel/library/index/enabled');
  const libRebuild = hit('POST', '/novel/library/index/rebuild');
  check('119i 资料索引：开关与重建都从界面可达',
    libPut && libPut.body && libPut.body.enabled === true && !!libRebuild, JSON.stringify([libPut, libRebuild]));

  const row = sandbox.retrievalIndexesHtml(
    { enabled: true, version: 'v3', tiers: { wired: ['character', 'event'], structure_only: ['world'] } },
    { enabled: false, version: { version_key: 'lv9' } });
  check('119j 索引那一行同时给出开关 / 重建按钮 / 分层 / 版本；未建时如实写"未建"',
    row.includes('data-action="novel-index-toggle"') && row.includes('data-action="rebuild-novel-index"')
    && row.includes('data-action="rebuild-library-index"')
    && row.includes('character/event') && row.includes('world') && row.includes('v3') && row.includes('lv9')
    && sandbox.retrievalIndexesHtml({}, {}).includes('未建'),
    row.replace(/\s+/g, ' ').slice(0, 120));

  const mrow = sandbox.memoryAutoCompressRow({ enabled: true, threshold: 6000, last_job: { status: 'failed', error: 'boom' } });
  check('119k 自动压缩那一行带费用提示与上次作业状态（失败要能看见，而不是只能翻日志）',
    mrow.includes('费用') && mrow.includes('阈值 6000') && mrow.includes('上次作业：failed') && mrow.includes('boom'),
    mrow.replace(/\s+/g, ' ').slice(0, 120));
}

// --- 116 轮 E01/E02/E05：授权边界 / 稳定编号 / 授权跨度收窄（《修复.md》E01、E02、E05）---------
// 为什么放在应用层（而不是只测模块）：K1/K2/K5 三个风险全部是**接线**风险 ——
// revision-plan / revision-patch 单独看都对，是 app.js 的参数与顺序把它们绕过去了。
{
  const article = '第一段：陈默走进雨里。\n\n第二段：他站着没动。\n\n第三段：雨还在下。';
  const saved116 = {
    pendingReview: P.state.pendingReview, aiTaskRunning: P.state.aiTaskRunning,
    longTextSettings: P.state.longTextSettings, qsa: sandbox.document.querySelectorAll,
    modal: containers['#modal-root'].innerHTML,
  };
  const since = () => requests.slice(marker);
  let marker = requests.length;
  // ⚠️ fetchStub 记录的是**请求体原文**（api() 已经 JSON.stringify 过），所以这里必须解析回来：
  //    直接拿字符串做 `^` 行首匹配会永远失败（换行是字面 `\n` 两个字符），那会变成假红。
  const jsonBody = (r) => {
    if (!r || r.body == null) return null;
    if (typeof r.body === 'object') return r.body;
    try { return JSON.parse(String(r.body)); } catch (_) { return null; }
  };
  const posts = () => requests.slice(marker).filter((r) => r.method === 'POST' && r.url.includes('harness/run'));
  try {
    P.state.aiTaskRunning = false;
    P.state.longTextSettings = { request_chars: 200000, output_reserve_chars: 1000, protocol_chars: 100, max_segment_chars: 120000, min_segment_chars: 100 };
    containers['#modal-root'].innerHTML = '';

    // ① E01-A：勾选的问题里没有可唯一定位的原文 → **不发起付费修稿**，也不退回整章可编辑
    marker = requests.length;
    P.state.pendingReview = { info: { article, chapterId: 301 }, review: { review_id: 4242, issues: ['后半段读起来有点 AI 感'] } };
    sandbox.document.querySelectorAll = () => [{ dataset: { reviewIssue: '0' } }];
    await P.refineByChecklist();
    check('116E-a（E01-A）没有可唯一定位的引用 → 0 次修稿调用（K1：不再退回整章可编辑）',
      posts().length === 0 && !since().some((r) => String(r.body || '').includes('【授权跨度（span_id')),
      JSON.stringify({ harness: posts().length }));
    const modalText = String(containers['#modal-root'].innerHTML).replace(/<[^>]*>/g, ' ');
    check('116E-b 拒绝时说实话并保留作者出口（整章重写仍是显式动作）',
      /没有发起付费修稿/.test(modalText) && /整章重写/.test(modalText),
      modalText.replace(/\s+/g, ' ').slice(0, 90));

    // ② E02：报告 10 项、只勾第 3/7 项 → 稳定编号 ['3','7']，且 review_id 一起带下去
    marker = requests.length;
    const issues10 = Array.from({ length: 10 }, (_, i) => `问题 ${i + 1}`);
    issues10[2] = '把「第二段：他站着没动。」改掉';
    issues10[6] = '把「第三段：雨还在下。」压缩一下';
    P.state.pendingReview = { info: { article, chapterId: 302 }, review: { review_id: 4242, issues: issues10 } };
    sandbox.document.querySelectorAll = () => [{ dataset: { reviewIssue: '2' } }, { dataset: { reviewIssue: '6' } }];
    containers['#modal-root'].innerHTML = '';
    await P.refineByChecklist();
    const selReq = since().find((r) => r.url.includes('/novel/revision/selection'));
    const selBody = jsonBody(selReq);
    check('116E-c（E02）报告 10 项只勾第 3/7 项 → 选择记录写稳定编号 3/7（不重编成 1/2）',
      !!selBody && JSON.stringify(selBody.selected_issue_ids) === JSON.stringify(['3', '7']),
      JSON.stringify(selBody && selBody.selected_issue_ids));
    check('116E-d（E02）review_id 从审稿报告带到选择记录（旧写法从已清空的 pendingReview 读，恒为 undefined）',
      !!selBody && Number(selBody.review_id) === 4242, JSON.stringify(selBody && selBody.review_id));
    const firstPost = posts()[0];
    const prompt116 = String((jsonBody(firstPost) || {}).prompt || '');
    check('116E-e（E02/E05）补丁请求里的编号也是稳定编号 3/7，且只列本次选中问题',
      /【本次选择的稳定编号[^\n]*】\n3\/7/.test(prompt116) && /^3\. /m.test(prompt116) && /^7\. /m.test(prompt116)
      && !/^1\. 问题 1/m.test(prompt116),
      prompt116.slice(prompt116.indexOf('【本次选择的稳定编号'), prompt116.indexOf('【本次选择的稳定编号') + 40));

    // ③ E05：授权跨度目录只列热点所在段落（K1 的正面：收窄真的生效）
    const plan116 = P.revisionPlanFor(article, [issues10[2], issues10[6]], { snapshot: P.revisionSnapshotFor(article, 303), chapterId: 303, issueIds: ['3', '7'] });
    const auth116 = P.revisionAuthorizationFor(plan116);
    const promptNarrow = P.buildAIRevisionPatchPrompt(article, [issues10[2], issues10[6]], {
      snapshot: P.revisionSnapshotFor(article, 303), chapterId: 303, plan: plan116, issueIds: ['3', '7'],
    });
    check('116E-f（E05）计划把两条问题都登记成授权跨度，授权表按稳定编号给出',
      Object.keys(auth116.authorized).sort().join(',') === '3,7' && auth116.authorized_span_count === 2,
      JSON.stringify(Object.keys(auth116.authorized)));
    const ctx116 = promptNarrow.slice(promptNarrow.indexOf('【相关段落'), promptNarrow.indexOf('【待修正文】'));
    check('116E-g（E05）只读上下文只含热点所在段落，未授权段落不作为跨度下发',
      ctx116.includes('第二段：他站着没动。') && !ctx116.includes('第一段：陈默走进雨里。')
      && !promptNarrow.includes('【授权跨度（span_id'),
      ctx116.replace(/\s+/g, ' ').slice(0, 90));
    check('116E-m（E01-B 续，2026-10-10 现场事故）计划在手时提示词里只有一套 span_id：原生 `span_id｜原文` 目录不再下发',
      !promptNarrow.includes('【授权跨度（span_id') && !/(^|\n)p\d+(s\d+)?｜/.test(promptNarrow),
      JSON.stringify({ idCatalogue: promptNarrow.includes('【授权跨度（span_id'), pipeId: /(^|\n)p\d+(s\d+)?｜/.test(promptNarrow) }));
    check('116E-h（E05）修稿提示词不夹带诊断阈值/逐项评分（rewrite 不再次自由审评全文）',
      !/逐项评分|AI 综合分|统一性得分|阈值/.test(promptNarrow));

    // ③′ S04-1（补充轮）：**未传 plan 时默认也不得下发整章跨度目录**。
    // 取证结论（重要，避免把结论说大）：本函数在拿到 plan 时**总是**按热点收窄（历史上就是），
    // 真正的潜在退化面只有一处 —— `strictPlan = opts.plan !== undefined` 让"未传 plan"落进旧语义，
    // 而**今天的调用点恰好都传 plan**，所以现场没有越权。硬化目标是让"忘记传 plan"这件事
    // 也变得安全：默认严格，要旧语义必须显式 `allowCatalogueWithoutPlan: true`。
    const wholeMarker = '因此给整章跨度';
    const promptNoPlan = P.buildAIRevisionPatchPrompt(article, [issues10[2], issues10[6]], {
      snapshot: P.revisionSnapshotFor(article, 304), chapterId: 304,
    });
    check('S04-1a 未传 plan → 不再下发"整章跨度"目录（只下发收窄后的相关段落，或明确不授权）',
      !promptNoPlan.includes(wholeMarker),
      JSON.stringify({ wholeChapter: promptNoPlan.includes(wholeMarker) }));
    check('S04-1b 未传计划且无任何可定位热点时 → 明确说"没有任何被授权的可编辑跨度"（不沉默、不整章放行）',
      (() => {
        const noHit = '这一章还有些别的东西。\n\n中间也有别的东西。\n\n最后也是这样。';
        const p = P.buildAIRevisionPatchPrompt(noHit, ['中间某处写得机械。'], {
          snapshot: P.revisionSnapshotFor(noHit, 305), chapterId: 305, plan: null,
        });
        return p.includes('【本次没有任何被授权的可编辑跨度】') && !p.includes(wholeMarker);
      })(),
      'plan=null');
    // 阴性对照：显式 opt-in 的旧语义仍可用（不能把整条路堵死），且必须**显式**要求。
    const promptOptIn = P.buildAIRevisionPatchPrompt(article, [issues10[2], issues10[6]], {
      snapshot: P.revisionSnapshotFor(article, 304), chapterId: 304, allowCatalogueWithoutPlan: true,
    });
    check('S04-1c（阴性对照）显式 allowCatalogueWithoutPlan:true 时恢复旧语义：不再强制"没有任何可编辑跨度"这条路',
      !promptOptIn.includes('【本次没有任何被授权的可编辑跨度】') || promptOptIn.includes('【授权跨度（span_id'),
      JSON.stringify({ noScope: promptOptIn.includes('【本次没有任何被授权的可编辑跨度】') }));

    // ③″ 闭环缺陷回归（2026-10-11）：自洽检测把 strength↔issue 的重叠从 conflicts 降级为 advisories 之后，
    // **呈现层没有跟着改** —— 那段信号在界面上彻底消失（只改数据层、没改展示层）。
    // 这条断言把"advisories 必须真的渲染出来，且措辞不得像指控"钉住。
    const consistencyWithAdvisory = {
      status: 'ok',
      conflicts: [],
      advisories: [{ type: 'strength_vs_issue_overlap', strength: '等级分量全靠事件给出，不靠旁白建体系。', issue: '开篇时间线与既有设定冲突。' }],
      note: 'x',
    };
    const htmlAdv = P.reportConsistencyHtml(consistencyWithAdvisory);
    check('S04-2a（闭环回归）advisories 必须渲染出来，不能只躺在数据层',
      typeof htmlAdv === 'string' && htmlAdv.includes('不靠旁白建体系'),
      JSON.stringify({ rendered: String(htmlAdv).slice(0, 60), len: String(htmlAdv).length }));
    check('S04-2b（闭环回归）advisories 的措辞是"建议核对"，不得像 conflicts 那样指控"互相矛盾"',
      !/互相否认|自相矛盾/.test(String(htmlAdv)) || /建议核对|请核对/.test(String(htmlAdv)),
      String(htmlAdv).slice(0, 120));
    check('S04-2c（阴性对照）既无 conflicts 也无 advisories 时不得凭空出现该区块',
      P.reportConsistencyHtml({ status: 'ok', conflicts: [], advisories: [] }) === '',
      JSON.stringify(P.reportConsistencyHtml({ status: 'ok', conflicts: [], advisories: [] })));
    // S04-2d（第二条闭环回归）：**回读**「查看上次审稿」时 consistency 的来源与新鲜路径**不一致** ——
    // 新鲜路径放在 `review.consistency`（顶层），而落库报告里它在 `report.consistency`（嵌套），
    // 回读路径把 `report` 交给 showReviewReport → 顶层没有该字段 → **警告静默消失**。
    // 渲染器必须同时接受两种形状（否则"落库后仍可追溯"只是数据层成立）。
    const nested = { summary: 's', review_id: 7, consistency: consistencyWithAdvisory };
    check('S04-2d（回读闭环）把整个报告对象传进来（consistency 嵌在 report 上）时同样必须渲染出来',
      P.reportConsistencyHtml(nested).includes('不靠旁白建体系')
      && P.reportConsistencyHtml(consistencyWithAdvisory).includes('不靠旁白建体系'),
      JSON.stringify({ viaReport: P.reportConsistencyHtml(nested).length, viaConsistency: P.reportConsistencyHtml(consistencyWithAdvisory).length }));

    // ③‴ v118（§3/§4/§5）闭环回归：quote_audit 与 strength_qualifications 同样是"数据层早就有、
    //     展示层从没读过"的形态（与 S04-2 那次是同一个坑）。四条断言把接线钉住。
    const quoteAuditReport = {
      summary: 's', strengths: [],
      quote_audit: {
        items: [
          { quote: '你就不能配合一下气氛', status: 'quote_not_found', found: false, line: 'x' },
          { quote: '羡慕不？', status: 'verbatim_ok', found: true, line: 'y' },
        ],
        quote_not_found_count: 1, checked_count: 2,
      },
      consistency: { status: 'ok', conflicts: [], advisories: [], strength_qualifications: [] },
    };
    const htmlQuote = String(P.reportConsistencyHtml(quoteAuditReport));
    check('V118-06u 引文没有逐字出处时必须渲染「引文归属」区块并点名那句引文',
      htmlQuote.includes('引文归属') && htmlQuote.includes('你就不能配合一下气氛'),
      htmlQuote.replace(/<[^>]*>/g, ' ').slice(0, 100));
    check('V118-08u（阴性对照）逐字命中的引文不得被列进"对不上原文"（不误报合法引文）',
      !/羡慕不[？?][^]{0,40}没有逐字出处/.test(htmlQuote),
      htmlQuote.replace(/<[^>]*>/g, ' ').slice(0, 160));

    const qualReport = {
      summary: 's', strengths: ['林清雪只给动作，完全没有内心独白。'],
      quote_audit: { items: [], quote_not_found_count: 0, checked_count: 0 },
      consistency: {
        status: 'ok', conflicts: [], advisories: [],
        strength_qualifications: [{
          code: 'strengths_needs_qualification', strength: '林清雪只给动作，完全没有内心独白。',
          evidence: '他从小觉得人应该是这样。', note: '请加限定',
        }],
      },
    };
    const htmlQual = String(P.reportConsistencyHtml(qualReport));
    check('V118-09u 绝对局限措辞必须渲染「优点需加限定」并给出正文反例',
      htmlQual.includes('优点需加限定') && htmlQual.includes('他从小觉得人应该是这样'),
      htmlQual.replace(/<[^>]*>/g, ' ').slice(0, 120));
    check('V118-09v 该区块只提示加限定，不得声称要删掉优点或删正文',
      /建议限定|只提示加限定/.test(htmlQual) && !/删除该优点|删掉整条优点评价/.test(htmlQual),
      htmlQual.replace(/<[^>]*>/g, ' ').slice(0, 120));
    check('V118-09w（阴性对照）无引文问题且无待限定项时不得凭空出现这两个区块',
      P.reportConsistencyHtml({ status: 'ok', conflicts: [], advisories: [] }) === '',
      JSON.stringify(String(P.reportConsistencyHtml({ status: 'ok', conflicts: [], advisories: [] })).slice(0, 60)));

    // V118-12u：覆盖表的"最终结论"必须来自引擎、且**语义未跑时绝不显示已解决**。
    //   ⚠️ 断言只取**结论标签本身**（`<span class="chip">结论：…</span>`），不扫整段 HTML ——
    //   详情里会引用判据原话（被 esc 成 `&quot;问题已解决&quot;`），扫全串会自造假红。
    const verdictLabels = (html) => {
      const out = [];
      const re = /<span class="chip">(结论：[^<]*)<\/span>/g;
      let m = re.exec(String(html));
      while (m) { out.push(m[1]); m = re.exec(String(html)); }
      return out;
    };
    const covPatched = [{ issue_id: '2', status: 'patched', reason: '只删了旁白' }];
    const htmlStill = String(P.revisionCoverageHtml(covPatched, { issueCoverage: [{ issue_id: '2', still_present: 1 }], semantic: null }));
    const labelsStill = verdictLabels(htmlStill);
    check('V118-12u 语义未跑 + 旧证据仍在 → 结论标签是"部分解决"，不是"已解决"',
      labelsStill.length === 1 && labelsStill[0].includes('部分解决') && !labelsStill[0].includes('已解决'),
      JSON.stringify(labelsStill));
    const htmlNoSem = String(P.revisionCoverageHtml(covPatched, { issueCoverage: [], semantic: null }));
    const labelsNoSem = verdictLabels(htmlNoSem);
    check('V118-12u2 语义未跑 + 旧证据已消失 → 结论标签是"待语义复核"，不是"已解决"',
      labelsNoSem.length === 1 && labelsNoSem[0].includes('待语义复核') && !labelsNoSem[0].includes('已解决'),
      JSON.stringify(labelsNoSem));
    const htmlResolved = String(P.revisionCoverageHtml(covPatched, { issueCoverage: [], semantic: { status: 'pass' } }));
    check('V118-12v（反例）语义层明确通过且旧证据已不在时，才允许结论标签为"已解决"',
      verdictLabels(htmlResolved).some((l) => l.includes('已解决')),
      JSON.stringify(verdictLabels(htmlResolved)));

    // ④ E05-B：重试预算跨刷新共享（刷新不等于重新领一次额度）
    sandbox.localStorage.removeItem('ns_revision_retry_budget');
    const budgetKey = P.revisionRetryBudgetKey(P.revisionSnapshotFor(article, 302), ['3', '7']);
    const b1 = P.revisionRetryBudgetFor(budgetKey);
    check('116E-i（E05-B）预算键绑定"章号|快照|勾选集合"：同一个键只领一份额度',
      typeof budgetKey === 'string' && budgetKey.includes('302') && budgetKey.includes('3,7'),
      budgetKey.slice(0, 60));
    const t1 = b1.take();
    const b2 = P.revisionRetryBudgetFor(budgetKey);
    check('116E-j（E05-B）刷新后重建预算读到已用次数（不能重新领一次格式重试额度）',
      t1.ok === true && b2.used === 1 && b2.remaining === 0 && b2.take().ok === false,
      JSON.stringify({ first: t1.ok, used: b2.used, remaining: b2.remaining }));
    const b3 = P.revisionRetryBudgetFor(P.revisionRetryBudgetKey(P.revisionSnapshotFor(article, 302), ['1']));
    const b3UsedBeforeTake = b3.used;
    check('116E-k（E05-B）换勾选集合就是新任务：应当领新额度（不因旧预算残留被误拒）',
      b3UsedBeforeTake === 0 && b3.take().ok === true, JSON.stringify({ used_before_take: b3UsedBeforeTake }));
    sandbox.localStorage.removeItem('ns_revision_retry_budget');

    // ⑤ E01-B（分段命名空间）：整章编译的授权表在**片**底稿上仍精确生效
    //    为什么必须单独测：分片与整章的 span 命名空间不同（片里的 `p2s1` 与整章的 `p2s1` 是两句不同的话），
    //    认 id 就会认错位置 —— 这是本轮修掉的第二个真实缺口（见 implementation-report 的 K2′）。
    const whole = '第一段：陈默走进雨里。\n\n第二段：他站着没动。\n\n第三段：雨还在下。';
    const segText = '第二段：他站着没动。\n\n第三段：雨还在下。';
    const wholePlan = P.revisionPlanFor(whole, ['把「第二段：他站着没动。」改掉'], { snapshot: P.revisionSnapshotFor(whole, 305), chapterId: 305, issueIds: ['5'] });
    const wholeAuth = P.revisionAuthorizationFor(wholePlan);
    const segSnap = P.revisionSnapshotFor(segText, 305);
    const seg = { segment_id: 'seg-2', target: { text: segText } };
    const metaSeg = () => P.longTextKindMeta('revision_patch', {
      text: whole, chapterId: 305, issues: ['把「第二段：他站着没动。」改掉'], issueIds: ['5'], authorization: wholeAuth,
    });
    const segOut = metaSeg().parse(seg, JSON.stringify({
      schema_version: 2, snapshot_id: segSnap.snapshot_id, base_hash: segSnap.body_hash,
      patches: [{
        patch_id: 'p1', group_id: 'p1', issue_ids: ['5'], span_id: wholePlan.hotspots[0].span.span_id, op: 'replace',
        original: '第二段：他站着没动。', replacement: '第二段：他把伞收了。',
      }],
      dispositions: [{ issue_id: '5', status: 'patched', reason: '收紧动作' }],
    }));
    check('116E-l（E01-B）分段修稿：整章编译的授权表在**片**底稿上仍精确生效（命名空间不同也认对位置）',
      String(segOut.output) === '第二段：他把伞收了。\n\n第三段：雨还在下。',
      JSON.stringify(segOut.output));
    let segRejected = null;
    try {
      metaSeg().parse(seg, JSON.stringify({
        schema_version: 2, snapshot_id: segSnap.snapshot_id, base_hash: segSnap.body_hash,
        patches: [{
          patch_id: 'p1', group_id: 'p1', issue_ids: ['5'], span_id: 'p2s1', op: 'replace',
          original: '第三段：雨还在下。', replacement: '第三段：雨停了。',
        }],
      }));
    } catch (e) { segRejected = e; }
    check('116E-m（E01-B）分段修稿：同名的整章 span_id 指向片内另一句 → 仍被拒（授权不因分片放宽）',
      !!segRejected && /out_of_scope|未能定位/.test(String(segRejected.message)),
      segRejected ? String(segRejected.message).slice(0, 50) : 'no-error');
  } catch (e) {
    check('116E-x 应用层断言未抛异常（桩环境缺模型不影响接线判定）', false, String(e && e.message ? e.message : e));
  } finally {
    P.state.pendingReview = saved116.pendingReview;
    P.state.aiTaskRunning = saved116.aiTaskRunning;
    P.state.longTextSettings = saved116.longTextSettings;
    sandbox.document.querySelectorAll = saved116.qsa;
    containers['#modal-root'].innerHTML = saved116.modal;
  }
}

// ==================== v1.2.1 质量闭环：P0-1/P0-3/P0-6/P0-8 的界面接线 ====================
// 这一节验的是"模块真的接进了 app.js"，而不是"模块自身逻辑对不对"（后者由
// .p1-baseline/test-1019-* 分套件覆盖）。两边都过才算接线可用。
{
  check('QC-0 质量闭环三模块随页面加载（UMD，先于 app.js）',
    !!sandbox.NovelRevisionFindings && !!sandbox.NovelRevisionSemanticVerifier && !!sandbox.NovelRevisionClosure
    && sandbox.NovelRevisionFindings.CONTRACT_VERSION === 2,
    JSON.stringify({
      findings: !!(sandbox.NovelRevisionFindings), verifier: !!(sandbox.NovelRevisionSemanticVerifier), closure: !!(sandbox.NovelRevisionClosure),
    }));

  const prompt = P.buildAIReviewPrompt('正文');
  check('QC-1 审稿提示词索取 findings/evidence/role/acceptance，并保留旧 issues 兼容',
    prompt.includes('"findings"') && prompt.includes('"evidence"') && prompt.includes('candidate_edit')
    && prompt.includes('reference') && prompt.includes('acceptance') && prompt.includes('"issues"')
    && /逐字/.test(prompt),
    prompt.slice(prompt.indexOf('findings 规则'), prompt.indexOf('findings 规则') + 60));

  const body = '岳宸炎把检测单折过两折。\n\n王磊把单子拍在桌上。\n\n检测单也在同一个口袋里，折过一折。';
  const snap = P.revisionSnapshotFor(body, 1);
  const findings = [{
    id: 'R-1', title: '折数矛盾', explanation: '开头两折、章尾一折',
    evidence: [
      { quote: '折过两折', role: 'reference' },
      { quote: '折过一折', role: 'candidate_edit' },
    ],
    acceptance: { rule: '折数与动作链一致', preserve: ['检测单'] },
  }];
  const plan = P.revisionPlanFor(body, [], { snapshot: snap, chapterId: 1, issueIds: ['R-1'], findings, planV2: true });
  check('QC-2 结构化 findings → v2 计划：只给 candidate_edit 发可写热点，reference 留作只读证据',
    !!plan && plan.schema_version === 2 && plan.hotspots.length === 1
    && plan.hotspots[0].original === '折过一折'
    && plan.issue_evidence['R-1'].references.length === 1,
    plan ? JSON.stringify({ schema: plan.schema_version, hotspots: plan.hotspots.map((h) => h.original) }) : 'null');

  const auth = P.revisionAuthorizationFor(plan);
  check('QC-3 授权表走 v2：authorized_targets 与 authorized 指向同一张表，scope_complete=true',
    auth.authorized === auth.authorized_targets && auth.scope_complete === true && auth.authorized_span_count === 1,
    JSON.stringify({ keys: Object.keys(auth), complete: auth.scope_complete }));

  const cov = [{ issue_id: 'R-1', status: 'patched' }];
  const htmlAwait = P.revisionCoverageHtml(cov, {
    semanticByIssue: { 'R-1': { issue_id: 'R-1', final_status: 'AWAITING_SEMANTIC', semantic_status: 'not_run', reason: '语义核验未运行' } },
  });
  check('QC-4 语义未运行 → 覆盖表显示"待语义复核/待语义复验"，不出现肯定性"已解决"标签',
    htmlAwait.includes('待语义') && !htmlAwait.includes('结论：已解决') && !htmlAwait.includes('逐条验收：已解决'),
    htmlAwait.slice(0, 200));
  const htmlPass = P.revisionCoverageHtml(cov, {
    semanticByIssue: { 'R-1': { issue_id: 'R-1', final_status: 'ISSUE_VERIFIED', semantic_status: 'pass', reason: '语义层判定通过' } },
  });
  check('QC-5 只有语义层明确通过时才显示"已解决"',
    htmlPass.includes('已解决') && htmlPass.includes('逐条验收：已解决'), htmlPass.slice(0, 160));

  const toastNoSem = P.revisionResultToast(2, { applied: [{}, {}] }, null);
  check('QC-6 没有语义结论时 toast 说"局部补丁 + 未复验"，并明确不能当作已修好',
    /局部补丁/.test(toastNoSem) && /未做复验|未复验/.test(toastNoSem)
    && !/已按清单改好/.test(toastNoSem) && /不能当作/.test(toastNoSem),
    toastNoSem);
  const toastSem = P.revisionResultToast(2, { applied: [{}, {}] }, { summary: { total: 2, verified: 1, semantic_not_run: 1 } });
  check('QC-7 有语义结论时分别给出"独立核验通过 / 待处理"计数',
    /独立核验通过 1 项/.test(toastSem) && /待处理 1 项/.test(toastSem), toastSem);

  const opened = [];
  const realOpen = sandbox.openModal;
  sandbox.openModal = (o) => { opened.push({ title: String(o.title || ''), body: String(o.body || ''), footer: String(o.footer || '') }); };
  P.showReviewDiff('旧。', '新。', {
    applied: 1,
    coverage: [{ issue_id: 'R-1', status: 'patched' }],
    semantic: { summary: { total: 1, verified: 0, awaiting_semantic: 1 }, issues: [{ issue_id: 'R-1', final_status: 'AWAITING_SEMANTIC', semantic_status: 'not_run', reason: '语义核验未运行' }] },
    closure: { text: '审稿确认：1 条\n候选稿状态：PARTIAL_VERIFIED（不宣称全部修好）' },
  });
  sandbox.openModal = realOpen;
  check('QC-8 语义待复验时差异预览给出"独立语义复验"按钮（作者显式触发付费）',
    opened[0].footer.includes('diff-semantic-verify'), opened[0].footer);
  check('QC-9 闭环报告渲染进差异预览（真实计数 + 候选/入库分离）',
    opened[0].body.includes('质量闭环') && opened[0].body.includes('审稿确认：1 条')
    && opened[0].body.includes('PARTIAL_VERIFIED'), opened[0].body.slice(0, 120));
  check('QC-10 本轮没有"已按清单改好"这类把补丁数当修复数的文案',
    !/已按清单改好|已全部修好/.test(opened[0].title + opened[0].body), opened[0].title);

  // v1.2.2 自动二次复修：默认开、最多 2 轮、成本门与提示词接线。
  check('QC-11 自动二次复修默认开启（可用 localStorage 关闭），轮次上限 2',
    typeof P.revisionAutoRepairEnabled === 'function' && P.revisionAutoRepairEnabled() === true
    && /REVISION_AUTO_REPAIR_MAX_ROUNDS = 2/.test(fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8')));
  const autoPrompt = P.buildAIRevisionPatchPrompt('正文一句话。', ['检测单折数不一致'], {
    snapshot: P.revisionSnapshotFor('正文一句话。', 1), chapterId: 1, issueIds: ['R-1'],
    autoRepair: { round: 1, failures: [{ issue_id: 'R-1', reason_code: 'SEMANTIC_FAILED', reason: '章尾仍是一折', hint: '只改章尾' }] },
  });
  check('QC-12 自动复修提示词写明轮次/失败原因/定向提示，并要求不扩大范围',
    autoPrompt.includes('自动定向复修') && autoPrompt.includes('SEMANTIC_FAILED')
    && autoPrompt.includes('章尾仍是一折') && autoPrompt.includes('只改章尾')
    && autoPrompt.includes('不要扩大范围'), autoPrompt.slice(autoPrompt.indexOf('自动定向复修'), autoPrompt.indexOf('自动定向复修') + 80));
  const notice = P.revisionAutoRepairNotice({
    rounds: [{ round: 1, status: 'applied', applied: 2, verified: 1, unresolved: 1 }],
  });
  check('QC-13 自动复修摘要同时给出补丁数、语义通过与未解决数（不宣称全部修好）',
    /自动定向复修 1 轮/.test(notice) && /语义通过 1/.test(notice) && /未解决 1/.test(notice), notice);
  check('QC-14 被成本门/预算挡住时如实说明原因（不静默跳过）',
    /费用无法可靠核价/.test(P.revisionAutoRepairNotice({ rounds: [{ round: 1, status: 'skipped', reason: 'COST_UNKNOWN' }] }))
    && /超出本轮预算上界/.test(P.revisionAutoRepairNotice({ rounds: [{ round: 1, status: 'skipped', reason: 'BUDGET_EXCEEDED' }] })),
    P.revisionAutoRepairNotice({ rounds: [{ round: 1, status: 'skipped', reason: 'COST_UNKNOWN' }] }));
  check('QC-15 自动复修接线在源码里存在，且候选仍走差异预览（不自动写库）',
    /runRevisionAutoRepair\(/.test(fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8'))
    && /state\.pendingRevisionClosure = \{/.test(fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8')));

  // 补丁合并：先失败条目整条替换，其余保留；覆盖表未回答的条目标 uncounted，不假装处理过。
  const baseText = '开头折过一折，结尾有雨。';
  const prior = [{ issue_ids: ['R-2'], span_id: 'p1s1~0', op: 'replace', original: '有雨', replacement: '下雨', start: baseText.indexOf('有雨'), end: baseText.indexOf('有雨') + 2 }];
  const repaired = [{ issue_ids: ['R-1'], span_id: 'p1s1~0', op: 'replace', original: '折过一折', replacement: '折过两折', start: baseText.indexOf('折过一折'), end: baseText.indexOf('折过一折') + 4 }];
  const merged = P.mergeRepairPatches(baseText, prior, repaired, ['R-1']);
  check('QC-16 自动复修补丁按 issue 合并回原候选（两处都生效）',
    merged.ok === true && merged.text === '开头折过两折，结尾下雨。' && merged.applied.length === 2,
    JSON.stringify(merged));
  const covMerged = P.mergeRepairCoverage(
    [{ issue_id: 'R-1', status: 'blocked' }, { issue_id: 'R-2', status: 'patched' }],
    [{ issue_id: 'R-1', status: 'patched' }], ['R-1']);
  check('QC-17 覆盖表按 issue 替换，未回答的条目标 unaccounted（不伪装已处理）',
    covMerged.find((c) => c.issue_id === 'R-1').status === 'patched'
    && covMerged.find((c) => c.issue_id === 'R-2').status === 'patched'
    && P.mergeRepairCoverage([{ issue_id: 'R-1', status: 'blocked' }], [], ['R-1'])[0].status === 'unaccounted',
    JSON.stringify(covMerged));

  // 2026-10-18 报障：对照视图不得顶掉审稿报告；关闭对照后回到报告。
  {
    const root = sandbox.document.getElementById('modal-root');
    P.openModal({ title: '审稿报告', body: 'report-body' });
    P.openModal({ title: '对照视图', body: 'cmp-body', stack: true });
    const top = root.innerHTML;
    P.closeModal();
    const afterClose = root.innerHTML;
    P.closeModal();
    check('QC-18 对照视图叠加在审稿报告上，关闭后回到报告（不再整块清空）',
      top.includes('对照视图') && afterClose.includes('审稿报告') && afterClose.includes('report-body')
      && root.innerHTML.trim() === '',
      JSON.stringify({ top: top.slice(0, 40), after: afterClose.slice(0, 40) }));

    // 2026-10-18 报障：底稿丢失时先恢复（审稿快照 → 当前章节正文），不要直接报"没有正文"。
    const fromReview = await P.revisionArticleForRepair({ info: { article: '' }, review: { base_text: 'AI 看过的正文' }, chapterId: 123 });
    const savedApi = sandbox.api;
    sandbox.api = async (p) => (String(p).includes('/chapters/123') ? { content: '<p>当前章节正文。</p>' } : {});
    const fromChapter = await P.revisionArticleForRepair({ info: { article: '' }, review: {}, chapterId: 123 });
    sandbox.api = savedApi;
    check('QC-19 底稿为空时按"审稿快照 → 当前正文"恢复，只有都取不到才拒绝',
      fromReview.source === 'review_base_text' && fromReview.text === 'AI 看过的正文'
      && fromChapter.source === 'chapter' && fromChapter.text.includes('当前章节正文'),
      JSON.stringify({ fromReview, fromChapter }));

    const css = fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8');
    check('QC-20 正文书写区有高度下限、章末状态面板限高滚动（不再挤掉写作区）',
      /\.editor-content\s*\{[^}]*min-height:\s*46vh/.test(css)
      && /\.chapter-state-panel\s*\{[^}]*max-height:\s*28vh[^}]*overflow-y:\s*auto/.test(css),
      'editor min-height / chapter-state max-height');
  }
}

// ==================== v1.2.4：一次完整修稿链路的真实代码路径 ====================
// 这一节验的是**真实操作链**（方案 §17 第 3 点 / §14.4）：
//   审稿发现 8 项 → 全部勾选 → 点修稿 → 局部补丁 → 安全门禁 → 逐项语义复验
//   → 失败项定向复修 → 显示实际通过数量 → 作者确认合并。
// 模型是**注入的**（零计费），但走的是产品里那条完整路径：refineByChecklist 的
// plan/authorization/patch/门禁/终审/工作区渲染/合并，一个环节都没有被替换掉。
{
  const saved = {
    workId: P.state.workId, loadedWorkId: P.state.loadedWorkId, work: P.state.work,
    chapters: P.state.chapters, currentChapterId: P.state.currentChapterId, view: P.state.view,
    pendingReview: P.state.pendingReview, pendingReviewDiff: P.state.pendingReviewDiff,
    pendingRevisionClosure: P.state.pendingRevisionClosure, view_reviewWorkspace: P.state.reviewWorkspace,
    harness: sandbox.runHarnessJob, api: sandbox.api, toast: sandbox.toast,
    qsa: sandbox.document.querySelectorAll,
    localStorage: null,
  };
  const BASE = [
    '九月上午，闷得人后背发潮。他抬手擦了擦手心的汗。',
    '登记处摆着三块石板，每一块前面都排着队。',
    '他掏出手机，10:41，没有新消息。',
    '母亲的消息是 10:23 发的。',
    '母亲这个点刚交完班。晚上十点出门，早上八点半回来。',
    'B 级的家长在旁边鼓掌。',
    'A 级的家长也在旁边鼓掌。',
    '检测大厅里亮着灯，上午的太阳照得人发暖。',
    '回执单在手里，热敏纸上的字迹正在变淡。',
  ].join('\n\n');
  const FINDINGS = [
    { id: 'B01', title: '手汗重复', evidence: [{ quote: '他抬手擦了擦手心的汗', role: 'candidate_edit' }], acceptance: { rule: '按功能保留' } },
    { id: 'B02', title: '时间戳冲突', evidence: [{ quote: '10:23 发的', role: 'candidate_edit' }], acceptance: { rule: '消息在两次查看之间到达' } },
    { id: 'B03', title: '母亲行程矛盾', evidence: [{ quote: '母亲这个点刚交完班', role: 'candidate_edit' }], acceptance: { rule: '行程自洽' } },
    { id: 'B04', title: '群众反应模式化', evidence: [{ quote: 'A 级的家长也在旁边鼓掌', role: 'candidate_edit' }], acceptance: { rule: '保留对照功能' } },
    { id: 'B05', title: '石板数量与队伍不符', evidence: [{ quote: '登记处摆着三块石板', role: 'candidate_edit' }], acceptance: { rule: '空间一致' } },
    { id: 'B06', title: '光照重复', evidence: [{ quote: '上午的太阳照得人发暖', role: 'candidate_edit' }], acceptance: { rule: '纯布景重复删减' } },
    { id: 'B07', title: '缺纪年锚点', evidence: [{ quote: '3751年全民觉醒日', role: 'reference' }], acceptance: { rule: '纪年必须落地', must_contain: ['3751'] } },
    { id: 'B08', title: '篇幅不足', evidence: [], acceptance: { rule: '硬目标', min_chars: 4000 } },
  ];
  const IDS = FINDINGS.map((f) => f.id);

  // 8 项勾选：DOM 读勾选的那条路要能取到 8 个勾选元素（桩环境没有真实 checkbox）
  sandbox.document.querySelectorAll = (sel) => (String(sel).includes('data-review-issue')
    ? IDS.map((_, i) => ({ dataset: { reviewIssue: String(i) } }))
    : saved.qsa.call(sandbox.document, sel));

  // 预编译计划：补丁里的 span_id 必须与 Host 授权表一致（模型在真实提示词里看得到这些 id）。
  const snap = P.revisionSnapshotFor(BASE, 41);
  const plan = P.revisionPlanFor(BASE, IDS.map((id) => id), { snapshot: snap, chapterId: 41, issueIds: IDS, findings: FINDINGS, planV2: true });
  const hotspotOf = (id) => (plan && Array.isArray(plan.hotspots) ? plan.hotspots.find((h) => String(h.issue_id) === String(id)) : null);
  const patchFor = (id, replacement) => {
    const h = hotspotOf(id);
    if (!h) return null;
    return { patch_id: `p-${id}`, group_id: `g-${id}`, issue_ids: [id], span_id: h.span.span_id, op: 'replace', original: h.original, replacement };
  };
  const plannedPatches = [
    patchFor('B01', '他把登记条从窗口递进去。'),
    patchFor('B02', '母亲的消息是刚发的。'),
    patchFor('B04', '人群里的掌声稀稀拉拉。'),
    patchFor('B05', '登记处摆着一块石板，石板前只排着一队。'),
    patchFor('B06', '检测大厅里亮着灯。'),
  ].filter(Boolean);

  const harnessCalls = [];
  sandbox.runHarnessJob = async (body) => {
    const prompt = String((body && body.prompt) || '');
    const kind = String((body && body.kind) || '');
    harnessCalls.push({ kind, stage: body && body.stage });
    if (kind === 'revision' || prompt.includes('【本次授权范围】')) {
      // 第一次修稿给 5 个补丁；B03/B07/B08 保持原样（真实场景里"没改到"就是这样）
      return {
        job_id: 'job-rev-1',
        output: JSON.stringify({
          schema_version: 2, snapshot_id: snap.snapshot_id, base_hash: snap.body_hash,
          patches: plannedPatches,
          dispositions: IDS.map((id) => (plannedPatches.some((p) => p.issue_ids.includes(id)) ? { issue_id: id, status: 'patched' } : { issue_id: id, status: 'keep', reason: '证据不足，未改' })),
        }),
      };
    }
    if (kind === 'revision_auto_repair') {
      // 定向复修：这一轮模型什么也没改（因此复修轮次有界、不会无限重试）
      return { job_id: 'job-repair-1', output: JSON.stringify({ schema_version: 2, snapshot_id: snap.snapshot_id, base_hash: snap.body_hash, patches: [], dispositions: IDS.map((id) => ({ issue_id: id, status: 'keep', reason: '无法在已授权跨度内改好' })) }) };
    }
    if (kind === 'revision_semantic_verify') {
      return {
        job_id: 'job-sem-1',
        output: JSON.stringify({
          issues: FINDINGS.map((f) => (['B03', 'B07', 'B08'].includes(f.id)
            ? { issue_id: f.id, verdict: 'fail', reason: '修后仍违反成功判据', repair_hint: '只在该问题已授权范围内改' }
            : { issue_id: f.id, verdict: 'pass', reason: '逐条核对通过', checks: [{ criterion: '对照证据', passed: true, evidence: ['候选已满足成功判据'] }] })),
        }),
      };
    }
    return { job_id: 'job-other', output: '' };
  };

  const receipts = [];
  const adopts = [];
  sandbox.api = async (url, opts = {}) => {
    const u = String(url);
    const bodyOf = (o) => (typeof o.body === 'string' ? JSON.parse(o.body || '{}') : (o.body || {}));
    if (u.includes('/novel/revision/closure-receipt')) { receipts.push(bodyOf(opts)); return { ok: true }; }
    if (u.includes('/novel/adopt')) { adopts.push(bodyOf(opts)); return { adopt: { chapter_updated_at: 'v-after-merge', legacy: { events: 0, memories: 0 } } }; }
    if (u.includes('/novel/revision/selection')) return { ok: true, id: 1 };
    // P0 合并门禁要"服务端权威基线"与"当前正文"：桩里必须给出 content_hash，
    // 且正文用**纯文本**（本套件的 DOMParser 桩解析不出节点，editorPlainText 会原样返回 HTML，
    // 那会让"预览底稿 vs 当前正文"的指纹天然对不上 —— 测到的就不是合并闸门，而是夹具缺陷）。
    if (u.includes('/chapters/')) return { id: 41, content: BASE, content_hash: 'HASH-E2E-41', updated_at: 'T-E2E-41' };
    return { ok: true };
  };
  const toasts = [];
  sandbox.toast = (m) => { toasts.push(String(m)); };

  P.state.workId = 1; P.state.loadedWorkId = 1;
  P.state.work = { id: 1, title: 'v1.2.4 端到端' };
  P.state.chapters = [{ id: 41, title: '第一章', content: '<p>' + BASE + '</p>' }];
  P.state.currentChapterId = 41;
  P.state.editorPendingByChapter = new Map();
  P.state.pendingReviewDiff = null;
  P.state.pendingRevisionClosure = null;
  P.state.pendingReview = {
    info: { article: BASE, chapterId: 41, baseChapterFingerprint: P.textFingerprint ? P.textFingerprint(BASE) : 'fp' },
    review: { review_id: 9001, issues: FINDINGS.map((f) => ({ id: f.id, text: f.title })), findings: FINDINGS },
  };
  // 工作区默认开着（v1.2.4 交付的就是它）；这里显式打开，避免受本机 localStorage 影响。
  P.setRevisionFeature('review_workspace_v124', true);
  containers['#content'].innerHTML = '';
  containers['#modal-root'].innerHTML = '';

  let e2eErr = '';
  try { await P.refineByChecklist(); } catch (e) { e2eErr = e && e.message ? e.message : String(e); }
  // presentRevisionResult 里的工作区重绘是异步的：等它把 DOM 画出来再断言（否则测的是空容器）
  await new Promise((r) => setTimeout(r, 30));
  const ctx = P.state.pendingRevisionClosure;
  const fin = ctx && ctx.finalized;
  check('QC-21 修稿走到统一终审出口（单请求路径也在跑 revision-finalize），且 8 项都有结论',
    !e2eErr && !!fin && Array.isArray(fin.rows) && fin.rows.length === 8,
    e2eErr || JSON.stringify({ rows: fin && fin.rows.map((r) => `${r.issue_id}:${r.final_status}`) }));
  check('QC-22 补丁真的应用了 5 个，但"应用了几个补丁"不等于"修好了几条"',
    fin && fin.summary.patch_applied === 5 && fin.summary.verified === 0 && fin.status === 'AWAITING_SEMANTIC',
    JSON.stringify(fin && fin.summary));
  check('QC-23 语义未跑时，客观没消除的项已被确定性层判失败（B03/B07/B08）',
    fin && ['B03', 'B07', 'B08'].every((id) => fin.rows.find((r) => r.issue_id === id).final_status === 'UNRESOLVED'),
    JSON.stringify(fin && fin.rows.filter((r) => ['B03', 'B07', 'B08'].includes(r.issue_id)).map((r) => [r.issue_id, r.reason_code])));
  check('QC-24 结果进了独立审稿工作区（一级视图），不再是"更大的弹窗"',
    P.state.view === 'review' && String(containers['#content'].innerHTML).includes('审稿工作区'),
    String(containers['#content'].innerHTML).slice(0, 80));
  check('QC-25 工作区顶部一行统计：已选 8 / 已应用 5 补丁 / 待复验 3，且**不出现**"已验证 N"',
    /已选 8/.test(String(containers['#content'].innerHTML))
      && /已应用 5 补丁/.test(String(containers['#content'].innerHTML))
      && !/已验证 [1-9]/.test(String(containers['#content'].innerHTML)),
    String(containers['#content'].innerHTML).match(/已选[^<]*/));
  // 2026-10-18 作者授权"跳过复验直接合并"：这一档不再只有复验入口，但**唯一**的合并入口必须是
  // 那个显式的次按钮（danger + 悬停后果），绝不能出现普通"合并到正文"（那会让人以为验过了）。
  const idleHtml = String(containers['#content'].innerHTML);
  const idleMergeButtons = (idleHtml.match(/data-action="diff-merge"/g) || []).length;
  check('QC-26 底栏在"未跑语义"时只给复验入口；合并只能来自显式"跳过复验"次按钮（danger + 悬停后果）',
    idleHtml.includes('diff-semantic-verify')
      && idleMergeButtons === 1
      && /data-action="diff-merge"[^>]*data-help="review_merge_forced"/.test(idleHtml)
      && /class="btn small secondary danger"/.test(idleHtml)
      && !/data-action="diff-merge"[^>]*>(?!跳过)/.test(idleHtml),
    JSON.stringify({ mergeButtons: idleMergeButtons }));

  // ── 语义复验（付费动作由作者显式触发；这里等价于点了那个按钮）──────────────
  e2eErr = '';
  try { await P.runRevisionSemanticVerify(); } catch (e) { e2eErr = e && e.message ? e.message : String(e); }
  await new Promise((r) => setTimeout(r, 30));
  const fin2 = P.state.pendingRevisionClosure.finalized;
  check('QC-27 逐项语义复验后：5 项通过、3 项未通过，状态是"部分完成"而不是"完成"',
    !e2eErr && fin2 && fin2.summary.verified === 5 && fin2.summary.unresolved === 3
      && fin2.status === 'PARTIAL_CANDIDATE',
    e2eErr || JSON.stringify(fin2 && fin2.summary));
  const afterHtml = String(containers['#content'].innerHTML);
  check('QC-28 界面明确显示"5 通过、3 待处理"，不存在任何"已全部修好"的肯定性文案',
    /已验证 5/.test(afterHtml) && /未通过 3/.test(afterHtml)
      // 注意：底部说明里有一句"不能宣称「全部修好」"——那是否定句，必须允许；
      // 这里禁的是**肯定性**宣称。
      && !/已全部修好|8\s*项全(部)?解决|已按清单改好|全部通过/.test(afterHtml),
    afterHtml.match(/已选[^<]*/));
  check('QC-29 底栏的合并按钮明写剩余未通过数（部分合并必须让人看见风险）',
    /data-action="diff-merge"/.test(afterHtml) && /仍有 3 条未通过/.test(afterHtml), '');
  check('QC-30 闭环回执按 v3 写入：带 run 记录、覆盖完备性与逐项原因码（8 条）',
    receipts.length >= 1 && receipts[receipts.length - 1].closure.closure_version === 3
      && Array.isArray(receipts[receipts.length - 1].closure.issues)
      && receipts[receipts.length - 1].closure.issues.length === 8
      && !!receipts[receipts.length - 1].closure.run,
    JSON.stringify({ receipts: receipts.length, v: receipts[0] && receipts[0].closure.closure_version }));
  check('QC-31 定向复修被真实调用过（有界：模型不改就停止，不无限重试）',
    harnessCalls.some((c) => c.kind === 'revision_auto_repair'),
    JSON.stringify(harnessCalls.map((c) => c.kind)));

  // ── 作者确认合并：仍然走原子采纳，且写进去的是**候选稿** ────────────────
  e2eErr = '';
  try { await P.mergeReviewDiff(); } catch (e) { e2eErr = e && e.message ? e.message : String(e); }
  check('QC-32 作者点合并 → POST /novel/adopt，内容就是候选稿（不是原文、不是模型原文）',
    adopts.length === 1
      && String(adopts[0].content || '').includes('登记处摆着一块石板')
      && String(adopts[0].content || '').includes('母亲这个点刚交完班')
      && !String(adopts[0].content || '').includes('三块石板'),
    JSON.stringify({ adopts: adopts.length, chars: String(adopts[0] && adopts[0].content || '').length, err: e2eErr }));

  // 清理
  sandbox.document.querySelectorAll = saved.qsa;
  sandbox.runHarnessJob = saved.harness;
  sandbox.api = saved.api;
  sandbox.toast = saved.toast;
  P.state.pendingReview = saved.pendingReview;
  P.state.pendingReviewDiff = saved.pendingReviewDiff;
  P.state.pendingRevisionClosure = saved.pendingRevisionClosure;
  P.state.reviewWorkspace = saved.view_reviewWorkspace;
  P.state.workId = saved.workId; P.state.loadedWorkId = saved.loadedWorkId; P.state.work = saved.work;
  P.state.chapters = saved.chapters; P.state.currentChapterId = saved.currentChapterId;
  P.state.view = saved.view;
  P.setRevisionFeature('review_workspace_v124', true);
}

// ==================== v1.2.4：界面结构与版本安全的结构断言 ====================
{
  const css = fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8');
  check('QC-33 审稿工作区是"顶部一行 + 三栏 + 底栏"的独立视图，右侧详情是**覆盖式**（不挤压正文）',
    /\.review-ws\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/.test(css)
      && /\.rw-drawer\s*\{[^}]*position:\s*absolute/.test(css)
      && /\.rw-body\s*\{[^}]*min-height:\s*0/.test(css)
      && /\.rw-foot\s*\{[^}]*min-height:\s*52px/.test(css),
    'review-ws / rw-drawer / rw-body / rw-foot');
  // 只看 v1.2.4 **新增**的那一段：整站早就用 transform:scale 做按钮按下与动画，
  // 用全文件匹配会把"新增样式引入缩放"和"既有按钮反馈"混为一谈。
  const v124Css = css.slice(css.indexOf('v1.2.4 审稿工作区（P0E）'));
  check('QC-34 时态设置页分组用原生 details，且新增样式里没有 zoom / transform:scale 压内容',
    /\.ts-group\s*\{/.test(v124Css) && /\.ts-group-summary\s*\{/.test(v124Css)
      && !/zoom\s*:/.test(v124Css) && !/transform:\s*scale\(/.test(v124Css),
    'ts-group / no-zoom（仅新增段）');
  check('QC-35 写作台布局没有被审稿/时态视图改动（列宽与编辑器高度仍是原来那一套）',
    /\.writing-layout\s*\{[^}]*height:\s*calc\(100vh - 104px\)/.test(css)
      && /\.editor-content\s*\{[^}]*min-height:\s*46vh/.test(css),
    'writing-layout / editor-content');

  // 版本安全：只允许增量（v1.3.0 → 当前版本），不得把既有能力改回去。
  // 2026-12-19（G2）：断言从过期的 1.3.1 更新为 package.json 实际版本 1.3.3（基线快照已记录该断言过期）。
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  check('QC-36 版本声明与 package.json 一致且不回退（当前 1.3.3）', pkg.version === '1.3.3', String(pkg.version));
  const appSrc = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
  const keep = [
    ['自动二次复修上限 2 轮', /REVISION_AUTO_REPAIR_MAX_ROUNDS\s*=\s*2/],
    ['作者一次性写回审批仍在（合并走 /novel/adopt）', /api\('\/novel\/adopt'/],
    ['底稿恢复链仍在', /function revisionArticleForRepair/],
    ['分段修稿仍走同一授权表', /singleRunByCaller:\s*true/],
    ['时态开关仍走原 API', /novel\/state\/temporal/],
  ];
  const missing = keep.filter(([, re]) => !re.test(appSrc)).map(([k]) => k);
  check('QC-37 既有能力没有被"升级"顺手改回去（逐项在源码里仍成立）', missing.length === 0, JSON.stringify(missing));
}


// ==================== v1.2.4 补全轮：时间线 / 词条强弱 / 运行记录 / 费用 / P2 洞察 ====================
{
  const FZ = sandbox.NovelRevisionFinalize;
  const RW = sandbox.NovelRevisionWorkspace;
  const TL = sandbox.NovelRevisionTimeline;
  const CS = sandbox.NovelRevisionCanonStrength;
  const QP = sandbox.NovelQualityProfile;
  const QI = sandbox.NovelQualityInsights;
  const QT = sandbox.NovelQualityTrend;
  check('QC-38 补全轮模块随页面加载（时间线/词条强弱/运行记录/趋势/档案/洞察）',
    !!TL && !!CS && !!sandbox.NovelRevisionRunStore && !!QT && !!QP && !!QI,
    JSON.stringify({ TL: !!TL, CS: !!CS, RS: !!sandbox.NovelRevisionRunStore, QT: !!QT, QP: !!QP, QI: !!QI }));

  // ── 时间线 + 词条强弱：经**统一终审出口**真的改变结论 ─────────────────────
  const savedEntries = P.state.worldEntries;
  P.state.worldEntries = [{ id: 5, title: '等级体系', keywords: 'D 级,普通职业', content: 'D 级 = 普通职业', is_pinned: 1, version: 3 }];
  const base = '他掏出手机，10:41，没有新消息。\n\n母亲的消息是 10:23 发的。\n\n母亲这个点刚交完班。晚上十点出门，早上八点半回来。';
  const after = base.replace('10:23 发的', '刚发的');
  const temporal = FZ.finalizeRevisionCandidate({
    mode: 'single', originalText: base, candidateText: after,
    selectedIssueIds: ['B03'],
    applied: [{ issue_ids: ['B03'], span_id: 's', op: 'replace', original: 'x', replacement: 'y', start: 0, end: 0 }],
    coverage: [{ issue_id: 'B03', status: 'patched' }],
    findings: [{ id: 'B03', type: 'temporal_consistency', title: '母亲行程矛盾', evidence: [{ quote: '母亲这个点刚交完班', role: 'candidate_edit' }], acceptance: { rule: '行程自洽' } }],
    semanticByIssue: { B03: { status: 'pass', reason: '模型自称已修好' } },
  });
  check('QC-39 时间线接入：时序矛盾在"模型说已修好"时仍判 UNRESOLVED（SHIFT_GAP_CONFLICT）',
    temporal.rows[0].final_status === 'UNRESOLVED'
      && temporal.rows[0].checks.some((c) => c.code === 'SHIFT_GAP_CONFLICT' && !c.passed),
    JSON.stringify({ final: temporal.rows[0].final_status, code: temporal.rows[0].reason_code }));

  const canon = P.revisionFinalizeFor({
    mode: 'single', article: 'D 级评价：普通作业类。', patched: {
      text: 'D 级评价：普通职业。', applied: [{ issue_ids: ['A03'], span_id: 's', op: 'replace', original: '普通作业类', replacement: '普通职业', start: 6, end: 11 }],
      blocked: [], coverage: [{ issue_id: 'A03', status: 'patched' }], safety_available: true, verified: false,
    },
    findings: [{ id: 'A03', type: 'canon_conflict', title: 'D 级评价与词条冲突', evidence: [{ quote: '普通作业类', role: 'candidate_edit' }], acceptance: { rule: '与词条一致' } }],
    selectedIssueIds: ['A03'],
  });
  check('QC-40 词条强弱接线：命中硬约束 + canon_conflict → 走 CANON_CONFLICT（无需调用方手工注入）',
    canon && canon.rows[0].final_status === 'CANON_CONFLICT'
      && canon.rows[0].canon && canon.rows[0].canon.strength === 'hard',
    JSON.stringify({ final: canon && canon.rows[0].final_status, canon: canon && canon.rows[0].canon }));
  P.state.worldEntries = savedEntries;

  // ── 费用三栏 ─────────────────────────────────────────────────────────────
  const cost = RW.costLine({ estimateCents: 37, authorizedCents: 200 });
  check('QC-41 费用三栏分开，且"已扣费未知"不被显示成 ¥0.00',
    /预计上界/.test(cost) && /已授权：¥2\.00/.test(cost) && /已扣费：未知/.test(cost) && !/已扣费：¥0\.00/.test(cost),
    cost);

  // ── 质量档案：真的改验收 + 白名单 ────────────────────────────────────────
  const savedProfile = P.qualityProfileFor(P.state.workId || 0);
  P.setQualityProfile(P.state.workId || 0, { hard_min_chars: 5000, required_terms: ['3751'], bogus: 1 });
  const withProfile = P.revisionFinalizeFor({
    mode: 'single', article: '短正文。', patched: { text: '短正文。', applied: [], blocked: [], coverage: [], safety_available: true, verified: false },
    findings: [{ id: 'B08', type: 'target_length', title: '篇幅不足', evidence: [], acceptance: {} }],
    selectedIssueIds: ['B08'],
  });
  check('QC-42 作品级档案影响验收（min_chars 从档案补进 acceptance 并判失败）',
    withProfile && withProfile.rows[0].final_status === 'UNRESOLVED'
      && /TARGET_LENGTH_MISSED|DETERMINISTIC/.test(withProfile.rows[0].reason_code),
    JSON.stringify({ final: withProfile && withProfile.rows[0].final_status, code: withProfile && withProfile.rows[0].reason_code }));
  P.setQualityProfile(P.state.workId || 0, savedProfile);

  // ── 运行记录：写作台出现恢复入口（索引存在即可）──────────────────────────
  const store = P.revisionRunStoreModule();
  const workId = P.state.workId || 0;
  const chapterId = 999;
  store.save(sandbox.localStorage, store.serialize({
    runId: 'run:ui', workId, chapterId, baseHash: 'h', candidateText: '候选', patches: [], rows: [], semanticRuns: 1, status: 'AWAITING_SEMANTIC', at: new Date().toISOString(),
  }));
  const prevChapter = P.state.currentChapterId;
  const strip = P.revisionClosureStripHtml(chapterId);
  check('QC-43 有本地运行记录时，写作台给出"可恢复"入口（并说明它不是已合并）',
    /可恢复/.test(strip) && /review-restore-run/.test(strip) && /revision-run-discard/.test(strip),
    strip.slice(0, 120));
  P.revisionRunStoreClear(chapterId);
  P.state.currentChapterId = prevChapter;
  check('QC-44 清除记录后入口消失（不留幽灵按钮）',
    P.revisionClosureStripHtml(chapterId) === '', P.revisionClosureStripHtml(chapterId).slice(0, 60));

  // ── P2：洞察/趋势文案只在有数据时出现，且措辞不夸大 ─────────────────────
  const stats = QI.effectStats([{ rows: [{ final_status: 'ISSUE_VERIFIED', type: 'a' }] }]);
  const trend = QT.trendOf([{ value: 1 }, { value: 2 }]);
  check('QC-45 质量洞察与趋势遵守样本守卫（不足时明说，不给成功率/方向）',
    /样本不足/.test(QI.summaryLine(stats)) && trend.enough === false && /少于 5/.test(trend.note),
    JSON.stringify({ stats: QI.summaryLine(stats), trend: trend.note }));

  // ── 2026-10-18 作者要求：「跳过复验直接合并」（悬停说清后果）+ 复验进度条 ──────
  // 这三条钉的是**界面真的画出来**（不只纯函数返回对）：作者点不到/看不到的入口等于不存在。
  const prevClosure = P.state.pendingRevisionClosure;
  const mkRows = () => ([
    { issue_id: '1', final_status: 'AWAITING_SEMANTIC', title: '开头第一段', patch_count: 1 },
    { issue_id: '2', final_status: 'AWAITING_SEMANTIC', title: '大厅直播段', patch_count: 1 },
  ]);
  P.state.pendingRevisionClosure = {
    patched: { text: '新正文', applied: [] },
    article: '旧正文',
    diffArgs: { oldText: '旧正文', newText: '新正文', chapterId: 1 },
    finalized: { status: 'AWAITING_SEMANTIC', rows: mkRows(), findings: [], closure: null },
    findings: [],
    chapterId: 1,
    semanticRuns: 0,
  };
  const drawWs = () => { const box = { innerHTML: '' }; P.renderReviewWorkspace(box); return box.innerHTML; };

  const idlHtml = drawWs();
  check('QC-46 待复验档位把"跳过复验直接合并"画成真实按钮，并挂上悬停后果（data-help + title 都指向同一份文案）',
    /data-action="diff-merge"[\s\S]{0,200}跳过复验直接合并/.test(idlHtml)
      && /data-help="review_merge_forced"/.test(idlHtml)
      && /跳过语义复验：只证明字符变了/.test(idlHtml)
      && /class="btn small secondary danger"/.test(idlHtml),
    (idlHtml.match(/<button[^>]*跳过复验直接合并/) || [''])[0].slice(0, 220));

  P.state.revisionSemanticRunning = { startedAt: Date.now() - 12000, count: 2 };
  const busyHtml = drawWs();
  P.state.revisionSemanticRunning = null;
  const disabledCount = (busyHtml.match(/<button class="btn small[^"]*" data-action="[^"]+"[^>]*disabled/g) || []).length;
  check('QC-47 复验进行中：工作区自己画出进度条（不确定进度 + 已用时间），且按钮全灰、文案改"正在复验…"',
    /id="rw-progress"/.test(busyHtml) && /class="rw-progress-track"/.test(busyHtml)
      && /已用 0:(11|12|13)/.test(busyHtml)
      && /正在复验…（请勿关闭）/.test(busyHtml)
      && /拿不到模型内部进度/.test(busyHtml)
      && disabledCount >= 3
      && !/跳过复验直接合并/.test(busyHtml),
    JSON.stringify({ disabled: disabledCount, progress: /id="rw-progress"/.test(busyHtml) }));

  P.state.pendingRevisionClosure.mergedAt = new Date().toISOString();
  P.state.pendingRevisionClosure.mergedUnverified = true;
  const mergedHtml = drawWs();
  check('QC-48 跳过复验后合并：档位变成"已合并 · 未做语义复验"，不再给合并按钮，但**还能补跑复验**',
    /data-stage="PERSISTED_UNVERIFIED"/.test(mergedHtml)
      && /已合并 · 未做语义复验/.test(mergedHtml)
      && /没有结论/.test(mergedHtml)
      && !/data-action="diff-merge"/.test(mergedHtml)
      && /data-action="diff-semantic-verify"/.test(mergedHtml)
      && /对已合并的候选运行语义复验/.test(mergedHtml),
    (mergedHtml.match(/data-stage="[^"]+"/) || [''])[0]);

  // ── 2026-10-18 作者要求：三份存档 + 存档入口 + 真页面必须加载这些模块 ─────────
  const AR = sandbox.NovelRevisionArchive;
  const A_BASE = '审稿前原文';
  const A_UNV = '候选（未复验）';
  const slotsUnv = AR.buildSlots({ article: A_BASE, candidateText: A_UNV, verified: false });
  const slotsVer = AR.buildSlots({ article: A_BASE, candidateText: '候选（已复验）', verified: true });
  check('QC-49 存档槽位不混淆：未复验候选只进 unverified、已复验候选只进 verified；摘要不吹成齐全',
    slotsUnv.map((s) => s.id).join(',') === 'base,unverified'
      && slotsVer.map((s) => s.id).join(',') === 'base,verified'
      && AR.summaryOf({ base: { hash: 'x' } }).count === 1
      && /还没有：未复验候选、已复验候选/.test(AR.summaryOf({ base: { hash: 'x' } }).line),
    JSON.stringify({ unv: slotsUnv.map((s) => s.id), ver: slotsVer.map((s) => s.id) }));

  // 存档入口：真把索引写进 localStorage，工作区就该画出"修稿存档 N 份 · 查看/回退"
  const AR_KEY = AR.storageKey(1);
  sandbox.localStorage.setItem(AR_KEY, JSON.stringify({ v: 1, slots: { base: { hash: 'h', version_id: 21 }, unverified: { hash: 'h2', version_id: 22 } } }));
  const withArchive = drawWs();
  sandbox.localStorage.removeItem(AR_KEY);
  const withoutArchive = drawWs();
  check('QC-50 有存档才画"查看/回退"入口，且点了落到历史版本（没有存档时不给空按钮）',
    /data-action="review-archive-history"/.test(withArchive)
      && /修稿存档 2 份 · 查看\/回退/.test(withArchive)
      && !/data-action="review-archive-history"/.test(withoutArchive),
    JSON.stringify({ with: /review-archive-history/.test(withArchive), without: /review-archive-history/.test(withoutArchive) }));

  // 2026-10-21 作者报的两件事，必须验"页面真的画出来"（纯函数对了不等于界面变了）：
  //   ① 切「相关段落」/点问题时中间对照区一模一样 ② AI 跑完没有验收与合并入口。
  {
    const savedWs = P.state.reviewWorkspace;
    const savedClosure2 = P.state.pendingRevisionClosure;
    P.state.pendingRevisionClosure = {
      patched: { text: '甲段。\n\n乙段改后了。\n\n丙段改后了。', applied: [], text2: '' },
      article: '甲段。\n\n乙段原文。\n\n丙段原文。',
      diffArgs: {
        oldText: '甲段。\n\n乙段原文。\n\n丙段原文。',
        newText: '甲段。\n\n乙段改后了。\n\n丙段改后了。',
        chapterId: 1,
      },
      finalized: {
        status: 'AWAITING_SEMANTIC',
        rows: [{ issue_id: 'B03', final_status: 'AWAITING_SEMANTIC', title: '丙段问题', patch_count: 1, semantic_status: 'need_context' }],
        findings: [{ id: 'B03', title: '丙段问题', evidence: [{ role: 'candidate_edit', quote: '丙段原文。' }] }],
        closure: null,
      },
      findings: [{ id: 'B03', title: '丙段问题', evidence: [{ role: 'candidate_edit', quote: '丙段原文。' }] }],
      chapterId: 1,
      semanticRuns: 1,
    };
    P.state.reviewWorkspace = { activeId: 'B03', filter: 'all', mode: 'context', drawer: false, navOpen: false, chapterId: 1 };
    const ctxHtml2 = drawWs();
    P.state.reviewWorkspace.mode = 'diff';
    const diffHtml2 = drawWs();
    const blockCount = (html) => (html.match(/class="rw-block /g) || []).length;
    check('QC-53 「相关段落」只排当前问题命中的段落并高亮（不再与「差异」逐字相同）',
      blockCount(ctxHtml2) === 1 && blockCount(diffHtml2) === 2
        && /class="rw-block change hit"/.test(ctxHtml2)
        && ctxHtml2.includes('丙段原文。') && !ctxHtml2.includes('乙段原文。'),
      JSON.stringify({ context: blockCount(ctxHtml2), diff: blockCount(diffHtml2) }));
    check('QC-54 「差异」里命中的那一段也被高亮（点问题要看得出落在哪一段）',
      (diffHtml2.match(/class="rw-block change hit"/g) || []).length === 1
        && (diffHtml2.match(/class="rw-block change"/g) || []).length === 1,
      JSON.stringify({ hit: (diffHtml2.match(/class="rw-block change hit"/g) || []).length }));
    P.state.reviewWorkspace = savedWs;
    P.state.pendingRevisionClosure = savedClosure2;
  }
  check('QC-55 轮次已用尽（零结论）时仍画出作者确认合并入口，并在悬停文案里说清"跳过什么"',
    (() => {
      const savedClosure3 = P.state.pendingRevisionClosure;
      const savedWs3 = P.state.reviewWorkspace;
      P.state.pendingRevisionClosure = {
        patched: { text: '新正文', applied: [] },
        article: '旧正文',
        diffArgs: { oldText: '旧正文', newText: '新正文', chapterId: 1 },
        finalized: { status: 'AWAITING_SEMANTIC', rows: mkRows(), findings: [], closure: null },
        findings: [],
        chapterId: 1,
        semanticRuns: 1,
      };
      P.state.reviewWorkspace = { activeId: null, filter: 'all', mode: 'diff', drawer: false, navOpen: false, chapterId: 1 };
      const html = drawWs();
      P.state.pendingRevisionClosure = savedClosure3;
      P.state.reviewWorkspace = savedWs3;
      return /作者确认：跳过复验直接合并/.test(html) && /data-action="diff-merge"/.test(html)
        && /data-help="review_merge_forced"/.test(html)
        && /没有结论/.test(html);
    })(),
    '轮次已用尽时必须仍能作者确认合并（否则只剩导出/返回）');

  // 2026-10-21（六项审稿漏修）：工作区必须能看到"还差哪个子条件""这条是否该由正文补丁处理"。
  // 只校验纯函数与**渲染接线**两件事；具体页面的视觉细节由真机复现检查，不在这里假装截图。
  {
    const row = RW.issueRowsOf({
      rows: [{
        issue_id: 'Q05', title: '角色卡四次A级', final_status: 'AWAITING_SEMANTIC', reason_code: 'EXTERNAL_CONTEXT_REQUIRED',
        external_context: { required: true, resolved: false, code: 'EXTERNAL_CONTEXT_REQUIRED', evidence: ['还没有只读核对结论'] },
        condition_results: [{ id: 'q6-action', kind: 'required_action', severity: 'hard', status: 'FAIL', code: 'REQUIRED_CHARACTER_DECISION_MISSING', evidence: ['候选里没有任何动作标记'] }],
        unresolved_conditions: ['q6-action'],
      }],
    })[0];
    check('QC-56 工作区行透传子条件结果与外部资料状态，且外部项归入"需作者决定"而不是失败重试',
      row.condition_results.length === 1 && row.unresolved_conditions.length === 1
        && row.external_context && row.external_context.required === true
        && row.needs_author === true,
      JSON.stringify({ conds: row.condition_results.length, ext: row.external_context && row.external_context.required, author: row.needs_author }));
    const line = RW.conditionLineOf(row);
    check('QC-57 子条件摘要说得清"待外部核验"与"未达成子条件"，且不把它写成通过',
      /外部资料：待核验/.test(line) && /未达成子条件 1 条/.test(line) && !/通过/.test(line.replace(/不是正文补丁/g, '')),
      line);
    check('QC-58 详情抽屉真的渲染这段摘要（接线存在，不是只有函数没人调）',
      /conditionLineOf\(row\)/.test(src));
    // 分母：只勾 4 条时统计与一句话摘要都按 4
    const four = RW.issueRowsOf({
      rows: [
        { issue_id: '1', final_status: 'ISSUE_VERIFIED' }, { issue_id: '2', final_status: 'UNRESOLVED' },
        { issue_id: '3', final_status: 'PARTIAL' }, { issue_id: '4', final_status: 'AWAITING_SEMANTIC' },
      ],
    });
    const c = RW.countsOf(four);
    const ident = RW.summaryFormulaOf(four);
    // 2026-10-22（阶段 4）：审计的子条件要并进工作区行，候选与正式正文的版本关系要能说出来。
    {
      // 闭环自己的 condition_results 与审计的 acceptance_checks 说的是同一件事：只画一套。
      const withAudit = RW.issueRowsOf({
        rows: [{ issue_id: 'R-0004', final_status: 'PARTIAL', title: '群众叹息' }],
        auditChecks: [{
          issue_id: 'R-0004', verdict: 'PARTIAL', verdict_declared: 'PASS', verdict_derived: true,
          acceptance_checks: [
            { key: 'duplicate_crowd_sigh_reduced', kind: 'soft', status: 'PASS' },
            { key: 'hero_relief_visible', kind: 'soft', status: 'FAIL', evidence: '看不到放松' },
          ],
        }],
      })[0];
      const line = RW.conditionLineOf(withAudit);
      check('QC-60 工作区行带上审计子条件，并写明"审计原判被降级"（不各自画一套）',
        withAudit.audit_checks.length === 2
          && /审计子条件 1\/2 通过/.test(line)
          && /未达成：hero_relief_visible/.test(line)
          && /审计原判 PASS，按子条件降为 PARTIAL/.test(line),
        JSON.stringify({ checks: withAudit.audit_checks.length, line }));

      const noAudit = RW.issueRowsOf({ rows: [{ issue_id: 'R-0009', final_status: 'PARTIAL' }] })[0];
      check('QC-61 没跑过审计就保持空（不得画成"全部通过"）',
        Array.isArray(noAudit.audit_checks) && noAudit.audit_checks.length === 0
          && RW.conditionLineOf(noAudit).includes('审计子条件') === false);

      // 2026-10-22（§6 分档）：独立复核与逐项验收必须在**同一条**梯子上，四态各自可辨。
      const L = (audit) => RW.stageLadderOf({ audit, verifyStage: 'PARTIAL_CANDIDATE', selected: 6, patchedCount: 4 });
      const lNone = L(null);
      const lRun = L({ kind: 'review', status: 'COMPARE_RUNNING' });
      const lRecv = L({ kind: 'review', status: 'RESULT_RECEIVED' });
      const lHost = L({ kind: 'review', status: 'HOST_VERIFIED' });
      const lFail = L({ kind: 'review', status: 'FAILED_CONTRACT' });
      const stepOf = (x, id) => (x.steps.find((s) => s.id === id) || {});
      check('QC-64 一条梯子同时含独立复核与逐项验收（不再是两套各自出现的标签）',
        lNone.steps.map((x) => x.id).join(',') === 'review,audit,candidate,verify,commit'
          && /独立复核/.test(lNone.line) && /逐项验收/.test(lNone.line),
        lNone.line);
      check('QC-65 复核四态分档：未做 / 进行中 / 待主机校验 / 已复核 / 未通过 各是各的',
        /未做/.test(stepOf(lNone, 'audit').label)
          && /进行中/.test(stepOf(lRun, 'audit').label) && stepOf(lRun, 'audit').state === 'active'
          && /待主机校验/.test(stepOf(lRecv, 'audit').label) && stepOf(lRecv, 'audit').state === 'active'
          && /已复核/.test(stepOf(lHost, 'audit').label) && stepOf(lHost, 'audit').state === 'done'
          && /未通过/.test(stepOf(lFail, 'audit').label) && stepOf(lFail, 'audit').state === 'blocked',
        JSON.stringify([lNone, lRun, lRecv, lHost, lFail].map((x) => stepOf(x, 'audit').label)));
      check('QC-66 没跑独立复核时"当前步骤"指向逐项验收（可选步骤不能把箭头指到没做的事上）',
        lNone.current === 'verify' && lHost.current === 'verify',
        JSON.stringify({ none: lNone.current, host: lHost.current }));

      // 历史候选不继承验收：结论绑定 hash，不绑定槽位
      const A = sandbox.NovelRevisionArchive;
      const records = { verified: { hash: 'h1', verified_hash: 'h1', verdict: 'VERIFIED_CANDIDATE', pass: 4, total: 6 } };
      const same = A.acceptanceOf(records, 'verified', 'h1');
      const hist = A.acceptanceOf(records, 'verified', 'h2');
      const none = A.acceptanceOf(records, 'base', 'h2');
      check('QC-67 存档结论按 hash 归属：同一份=适用，历史候选=不继承，没存过=不存在',
        same.own === true && /适用于它/.test(same.line)
          && hist.own === false && /不继承/.test(hist.line) && /h1/.test(hist.line)
          && none.found === false,
        JSON.stringify({ same: same.line, hist: hist.line }));

      check('QC-62 候选与正式正文的版本关系三态可陈述（同版 / 预览后更新过 / 已合并）',
        /同一版（合并会直接写入）/.test(RW.versionLineOf({ previewBaseUpdatedAt: 't1', chapterUpdatedAt: 't1' }))
          && /打开预览之后更新过/.test(RW.versionLineOf({ previewBaseUpdatedAt: 't1', chapterUpdatedAt: 't2' }))
          && /已经合并进正文/.test(RW.versionLineOf({ merged: true }))
          && RW.versionLineOf({}) === '',
        JSON.stringify([
          RW.versionLineOf({ previewBaseUpdatedAt: 't1', chapterUpdatedAt: 't1' }).slice(0, 12),
          RW.versionLineOf({ previewBaseUpdatedAt: 't1', chapterUpdatedAt: 't2' }).slice(0, 12),
          RW.versionLineOf({ merged: true }).slice(0, 12),
          RW.versionLineOf({}),
        ]));

      // 接线（跑真实函数）：审计结果里的子条件真的会被挑出来交给工作区
      const savedAudit = P.state.qualityAudit;
      P.state.qualityAudit = {
        revision: { issues: [
          { issue_id: 'R-0004', final: 'PARTIAL', verdict_declared: 'PASS', verdict_derived: true, acceptance_checks: [{ key: 'hero_relief_visible', kind: 'soft', status: 'FAIL' }] },
          { issue_id: 'R-0001', final: 'PASS', acceptance_checks: [] },
        ] },
      };
      const mapped = P.revisionAuditChecksForWorkspace();
      P.state.qualityAudit = savedAudit;
      check('QC-63 工作区模型真的从审计结果取子条件（空子条件的条目被跳过，不做无意义占位）',
        mapped.length === 1 && mapped[0].issue_id === 'R-0004'
          && mapped[0].acceptance_checks.length === 1
          && mapped[0].verdict_declared === 'PASS' && mapped[0].verdict_derived === true,
        JSON.stringify(mapped));
    }

    check('QC-59 只勾 4 条时分母是 4（未勾的两条不进统计，也不被算成漏修）',
      c.selected === 4 && ident.total === 4 && ident.balanced === true
        && ident.pass === 1 && ident.fail === 2 && ident.unverified === 1,
      JSON.stringify({ c, ident }));
  }

  // 真页面装载守卫（2026-10-18 实测踩中过）：app.js 用 globalThis.NovelXxx 取的每个纯函数模块，
  // 都必须在 index.html 里有对应 script 标签。缺一个时界面不会报错，只会**静默少一块功能**
  //（这次少的是运行记录恢复与质量档案/趋势），而当时的测试因为自己手动加载模块，绿着。
  const indexHtmlSrc = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
  const pageScripts = new Set([...indexHtmlSrc.matchAll(/<script src="\/([^"]+)"/g)].map((m) => m[1]));
  const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  const referenced = new Set();
  for (const m of src.matchAll(/globalThis\.Novel([A-Za-z0-9]+)/g)) {
    const file = `${kebab(m[1])}.js`;
    if (fs.existsSync(path.join(repoRoot, 'public', file))) referenced.add(file);
  }
  const missingScripts = [...referenced].filter((f) => !pageScripts.has(f)).sort();
  check('QC-51 app.js 用到的每个前端模块都在 index.html 里真的有 script 标签（缺了会静默少功能）',
    missingScripts.length === 0 && referenced.size >= 12,
    JSON.stringify({ missing: missingScripts, checked: referenced.size }));

  // 存档落库：真的调 POST /chapter_versions，标题带槽位标记，同一份内容不重复存
  const versionPosts2 = [];
  const prevApi = sandbox.api;
  sandbox.api = async (p, o = {}) => {
    if (String(p).includes('/chapter_versions')) { versionPosts2.push(o && o.body); return { id: 100 + versionPosts2.length, created_at: 't' }; }
    return { ok: true };
  };
  const archCtx = { chapterId: 1, article: '审稿前原文' };
  const arch1 = await P.archiveReviewVersions(archCtx, { article: '审稿前原文', text: '未复验候选', verified: false });
  const arch2 = await P.archiveReviewVersions(archCtx, { article: '审稿前原文', text: '未复验候选', verified: false });
  const arch3 = await P.archiveReviewVersions(archCtx, { article: '审稿前原文', text: '已复验候选', verified: true });
  sandbox.api = prevApi;
  const titles2 = versionPosts2.map((b) => String(b && b.title || ''));
  check('QC-52 存档真的写进历史版本：审稿前原文 + 对应候选各一条，标题带槽位标记；同一内容重复调用不再写',
    arch1.saved === 2 && arch2.saved === 0 && arch2.skipped === 2
      && titles2.some((t) => /审稿前原文/.test(t))
      && titles2.some((t) => /未语义复验/.test(t))
      && titles2.some((t) => /已语义复验/.test(t))
      && !titles2.slice(0, 2).some((t) => /已语义复验/.test(t))
      && arch3.saved === 1,
    JSON.stringify({ titles: titles2, first: arch1.saved, again: arch2.saved, verified: arch3.saved }));
  sandbox.localStorage.removeItem(AR_KEY);

  // 收尾：把工作区状态还给后续用例（这里只是内存桩，不写库）
  P.state.pendingRevisionClosure = prevClosure;
  P.state.revisionSemanticRunning = null;
  if (P.state.revisionSemanticTimer) { clearInterval(P.state.revisionSemanticTimer); P.state.revisionSemanticTimer = null; }
}

// ── P0 合并保护（2026-10-22）：普通合并不再静默覆盖 ────────────────────────────
// 这一组故意**驱动真实函数**（mergeReviewDiff + 冲突框 + 明确覆盖），而不是 grep 代码：
// 要证明的性质是"库里正文在预览之后变过时，一个 adopt 请求都不会发出去"，
// 以及"作者确认覆盖时请求体里真的带着二次确认与冲突声明"。这两件事只有跑起来才算证据。
{
  const CL = sandbox.NovelRevisionClosure;
  const RPL = sandbox.NovelRevisionPlan;
  const tick = (n = 6) => new Promise((resolve) => { let i = 0; const step = () => (++i >= n ? resolve() : setTimeout(step, 0)); step(); });

  // (1) 纯判据：四个裁决各走一次
  const gOk = CL.mergeGateOf({ currentHash: 'h-now', currentFingerprint: 'fnv1a:11:5', baseFingerprint: 'fnv1a:11:5' });
  const gStale = CL.mergeGateOf({ currentHash: 'h-now', currentFingerprint: 'fnv1a:22:9', baseFingerprint: 'fnv1a:11:5' });
  const gUnread = CL.mergeGateOf({ unreadable: true, baseFingerprint: 'fnv1a:11:5' });
  const gVerif = CL.mergeGateOf({ currentHash: 'h', currentFingerprint: 'f', baseFingerprint: 'f', candidateHash: 'c2', verifiedCandidateHash: 'c1' });
  const gReverify = CL.mergeGateOf({ currentHash: 'h', currentFingerprint: 'f', baseFingerprint: 'f', candidateHash: 'c', requiresReverify: true });
  check('MG-01 门禁四态：一致→OK；正文变过→BASE_STALE；读不到→BASE_UNREADABLE；候选变了→VERIFICATION_STALE；重算未复验→NEEDS_REVERIFY',
    gOk.verdict === 'OK' && gStale.verdict === 'BASE_STALE' && gUnread.verdict === 'BASE_UNREADABLE'
      && gVerif.verdict === 'VERIFICATION_STALE' && gReverify.verdict === 'NEEDS_REVERIFY',
    JSON.stringify([gOk.verdict, gStale.verdict, gUnread.verdict, gVerif.verdict, gReverify.verdict]));

  // (2) 请求体：普通合并只带基线；明确覆盖才带二次确认 + "基线已变"声明
  const bodyNormal = CL.mergeAdoptPayloadOf({ currentHash: 'h-now', candidateHash: 'c1', verifiedCandidateHash: 'c1', unresolvedIssueIds: ['R-0005', 'R-0005', 'R-0006'] });
  const bodyForce = CL.mergeAdoptPayloadOf({ mode: 'explicit_force', currentHash: 'h-now', candidateHash: 'c1', unresolvedIssueIds: ['R-0006'] });
  check('MG-02 普通合并的请求体不含 force_ack/base_conflict（覆盖必须显式声明，不能被顺手带上）',
    bodyNormal.mode === 'normal' && !('force_ack' in bodyNormal.expected) && !('base_conflict' in bodyNormal.expected)
      && bodyNormal.expected.content_hash === 'h-now' && bodyNormal.expected.verified_candidate_hash === 'c1');
  check('MG-03 明确覆盖必须同时带 force_ack 与 base_conflict，未通过条目去重后随请求上报',
    bodyForce.mode === 'explicit_force' && bodyForce.expected.force_ack === CL.FORCE_ACK
      && bodyForce.expected.base_conflict === 'BASE_CHANGED_SINCE_PREVIEW'
      && JSON.stringify(bodyNormal.unresolved_issue_ids) === JSON.stringify(['R-0005', 'R-0006']),
    JSON.stringify({ force: bodyForce.expected, ids: bodyNormal.unresolved_issue_ids }));

  // (3) 重算候选：锚点还在→出候选；锚点对不上→整体失败并指出是哪条（不产出半成品）
  const patches = [
    { issue: 'R-0005', start: 0, end: 2, original: '甲甲', replacement: '乙' },
    { issue: 'R-0006', start: 3, end: 5, original: '丙丙', replacement: '丁' },
  ];
  const rebOk = RPL.rebaseCandidate('甲甲X丙丙', patches);
  const rebBad = RPL.rebaseCandidate('甲甲X丙丁', patches);
  check('MG-04 重放：锚点都在→得到新候选；锚点错位→ANCHOR_MISMATCH 且列出对不上的 issue，不返回半成品文本',
    rebOk.ok === true && rebOk.text === '乙X丁' && rebOk.applied === 2
      && rebBad.ok === false && rebBad.reason === 'ANCHOR_MISMATCH'
      && rebBad.failed.length === 1 && rebBad.failed[0].issue === 'R-0006' && rebBad.text === undefined,
    JSON.stringify({ ok: rebOk, bad: rebBad }));

  // (4) 未通过条目台账：只有明确通过才算已解决
  check('MG-05 未通过条目台账只认「明确通过」，partial/unresolved/awaiting 全部算欠账',
    (() => {
      const ids = P.unresolvedIssueIdsOf({
        rows: [
          { issue_id: 'R-0001', final_status: 'ISSUE_VERIFIED' },
          { issue_id: 'R-0005', final_status: 'PARTIAL' },
          { issue_id: 'R-0006', final_status: 'UNRESOLVED' },
          { issue_id: 'R-0003', final_status: 'AWAITING_SEMANTIC' },
        ],
      }, null);
      return JSON.stringify(ids) === JSON.stringify(['R-0005', 'R-0006', 'R-0003']);
    })());

  // (5) 真跑一次普通合并：库里正文已变 → 停在冲突框，一个 adopt 都不发，候选不丢
  {
    const saved = {
      workId: P.state.workId, currentChapterId: P.state.currentChapterId,
      chapters: P.state.chapters, pendingReviewDiff: P.state.pendingReviewDiff,
      pendingMergeConflict: P.state.pendingMergeConflict,
    };
    const calls = [];
    const realApi = sandbox.api;
    sandbox.api = async (path, opts = {}) => {
      const p = String(path);
      calls.push({ path: p, body: (opts && opts.body) || null });
      if (/^\/chapters\/\d+/.test(p)) return { id: 9901, content: '<p>库里已经改成这一版了</p>', content_hash: 'HASH-NOW-1', updated_at: 'T-NOW-1' };
      if (p === '/novel/adopt') return { ok: true, adopt: { legacy: { events: 0, memories: 0 }, unresolved_issue_ids: ['R-0005'], forced_overwrite: false, chapter_updated_at: 'T-NEXT' } };
      if (p === '/novel/proposals') return { proposals: [] };
      return {};
    };
    P.state.workId = 9900;
    P.state.currentChapterId = 9901;
    P.state.chapters = [{ id: 9901, title: '合并测试章', content: '<p>库里已经改成这一版了</p>' }];
    P.state.pendingReviewDiff = {
      newText: '候选：旧稿上的修稿结果',
      oldText: '旧稿正文',
      chapterId: 9901,
      // 预览时绑定的指纹与"库里现在"不同 —— 正是本次要拦的那个场景。
      baseFingerprint: 'fnv1a:deadbeef:4',
      patches: [], coverage: [], proposalIds: [], proposalRefs: [],
      operationKey: 'merge-9901-p0test',
      verifiedContentHash: '', unresolvedIssueIds: ['R-0005', 'R-0006'],
    };
    const run = P.mergeReviewDiff();
    await tick(8);
    const dialogOpen = Boolean(P.state.pendingMergeConflict);
    await P.handleAction('merge-conflict-cancel');
    await run;
    check('MG-06 基线变过时普通合并只弹冲突框，绝不发 adopt（一个字节都不写）',
      dialogOpen && !calls.some((c) => c.path === '/novel/adopt'),
      JSON.stringify({ dialog: dialogOpen, calls: calls.map((c) => c.path) }));
    check('MG-07 被拒绝的合并不消费候选（作者还能再点一次/看差异）',
      P.state.pendingReviewDiff && P.state.pendingReviewDiff.operationKey === 'merge-9901-p0test');

    // (6) 作者确认覆盖 → 请求体真的带二次确认；成功后候选才被消费
    calls.length = 0;
    await P.mergeReviewDiff({ forceMode: true });
    const adoptCall = calls.find((c) => c.path === '/novel/adopt');
    const ab = (adoptCall && adoptCall.body) || {};
    check('MG-08 明确覆盖的 adopt 请求带 mode=explicit_force + force_ack + base_conflict，且仍带刚读到的基线（CAS 不放弃）',
      ab.mode === 'explicit_force' && ab.expected && ab.expected.force_ack === CL.FORCE_ACK
        && ab.expected.base_conflict === 'BASE_CHANGED_SINCE_PREVIEW'
        && ab.expected.content_hash === 'HASH-NOW-1'
        && ab.expected.candidate_hash === P.contentHashOf('候选：旧稿上的修稿结果')
        && JSON.stringify(ab.unresolved_issue_ids) === JSON.stringify(['R-0005', 'R-0006']),
      JSON.stringify(ab).slice(0, 400));
    check('MG-09 覆盖写入成功后候选才被消费（失败路径见 MG-10）', P.state.pendingReviewDiff === null);

    // (7) 采纳失败 → 不许显示成功，候选必须还在（MERGE-08）
    calls.length = 0;
    sandbox.api = async (path, opts = {}) => {
      const p = String(path);
      calls.push({ path: p, body: (opts && opts.body) || null });
      if (/^\/chapters\/\d+/.test(p)) return { id: 9901, content: '<p>库里已经改成这一版了</p>', content_hash: 'HASH-NOW-1', updated_at: 'T-NOW-1' };
      if (p === '/novel/adopt') { const err = new Error('采纳失败（已整体回滚，未写入任何内容）：模拟服务端拒绝'); err.status = 409; throw err; }
      return {};
    };
    P.state.pendingReviewDiff = {
      newText: '候选：旧稿上的修稿结果', oldText: '旧稿正文', chapterId: 9901,
      baseFingerprint: 'fnv1a:deadbeef:4', patches: [], coverage: [], proposalIds: [], proposalRefs: [],
      operationKey: 'merge-9901-p0fail', verifiedContentHash: '', unresolvedIssueIds: [],
    };
    let threw = null;
    await P.mergeReviewDiff({ forceMode: true }).catch((e) => { threw = e; });
    check('MG-10 adopt 被拒时既不抛穿也不清候选、不刷新界面（正文未被改动是事实，候选仍可重试）',
      !threw && Boolean(P.state.pendingReviewDiff) && P.state.pendingReviewDiff.operationKey === 'merge-9901-p0fail');

    sandbox.api = realApi;
    P.state.workId = saved.workId;
    P.state.currentChapterId = saved.currentChapterId;
    P.state.chapters = saved.chapters;
    P.state.pendingReviewDiff = saved.pendingReviewDiff;
    P.state.pendingMergeConflict = saved.pendingMergeConflict;
  }
}

// ==================== T12/B2：一键成书「钱包相关」前端不变量 ====================
/**
 * 为什么单独补这两条：`#ocbv-budget-ack-block` 的展开与「改金额 → 旧勾选立刻失效」是**花钱**的
 * 不变量，但它们此前在 frontend-test / ci-offline-checks / test-one-click-book 里全 absent——
 * 坏掉不会有任何测试变红。这里按真实事件路径驱动：把输入事件交给视图自己绑的监听器，
 * 断言的是视图写回 DOM 的结果（hidden / checked / 金额文本），不是源码里有没有几行字。
 */
{
  const viewSrcB2 = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const inputListeners = new Set();
  const clickListeners = new Set();
  // 只实现这一步真正会读到的元素；视图内部统一走 $('#id')。
  const els = {
    '#ocbv-auto-budget': { id: 'ocbv-auto-budget', value: '2', dataset: {} },
    '#ocbv-budget-ack-block': { hidden: true },
    '#ocbv-budget-ack': { checked: false },
    '#ocbv-budget-ack-amount': { textContent: '' },
  };
  const rootStub = {
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener: (type, fn) => { if (type === 'input') inputListeners.add(fn); if (type === 'click') clickListeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'input') inputListeners.delete(fn); if (type === 'click') clickListeners.delete(fn); },
    querySelector: (sel) => els[sel] || null,
    querySelectorAll: () => [],
  };
  const viewCtxB2 = vm.createContext({
    window: null,
    document: {
      querySelector: (sel) => els[sel] || null, querySelectorAll: () => [],
      addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    AbortSignal: { timeout: () => undefined },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  viewCtxB2.window = viewCtxB2;
  let loadErr = null;
  try { new vm.Script(viewSrcB2, { filename: 'one-click-book-view.js' }).runInContext(viewCtxB2, { timeout: 10000 }); } catch (e) { loadErr = e; }
  const wizardB2 = {
    wizard_id: 'wiz-wallet-b2', mode: 'new', current_step: 'automation',
    budget_cap_cny: 2, hard_cap_cny: 100,
    data: { basis: { total_chapters: 2 }, automation: { budget_cny: 2, api_call_limit: 20 } },
  };
  viewCtxB2.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizardB2.wizard_id : null);
  viewCtxB2.fetch = async (url) => {
    const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    if (String(url).endsWith('/work-options')) return json({ works: [], configs: [] });
    return json({ ok: true, wizard: wizardB2 });
  };
  const viewB2 = viewCtxB2.OneClickBookView;
  let renderErr = null;
  try { viewB2.render(rootStub, {}); } catch (e) { renderErr = e; }
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fireInput = (value) => {
    els['#ocbv-auto-budget'].value = String(value);
    for (const fn of inputListeners) fn({ target: els['#ocbv-auto-budget'] });
  };
  // ① 填到「当前生效上限 + 1」→ 金额级确认块必须出现，且金额文本跟着变
  fireInput(3);
  check('AD-P16 费用上限填到 cap+1 → 金额级确认块当场出现（#ocbv-budget-ack-block 不再 hidden）',
    !loadErr && !renderErr && inputListeners.size > 0
      && els['#ocbv-budget-ack-block'].hidden === false
      && String(els['#ocbv-budget-ack-amount'].textContent) === '3',
    loadErr ? String(loadErr.message) : `hidden=${els['#ocbv-budget-ack-block'].hidden} amount=${els['#ocbv-budget-ack-amount'].textContent} listeners=${inputListeners.size}`);
  // ② 勾选确认后把金额改掉 → 旧勾选必须立刻失效（否则"确认 3 元、实际按 4 元花"）
  els['#ocbv-budget-ack'].checked = true;
  fireInput(4);
  check('AD-P17 勾选金额级确认后改动金额 → 勾选立即失效（checked 回到 false）',
    els['#ocbv-budget-ack'].checked === false
      && els['#ocbv-budget-ack-block'].hidden === false
      && String(els['#ocbv-budget-ack-amount'].textContent) === '4',
    `checked=${els['#ocbv-budget-ack'].checked} amount=${els['#ocbv-budget-ack-amount'].textContent}`);
  // 改回上限内：确认块收起（不给作者留一个"看起来还要确认"的空壳）
  fireInput(2);
  check('AD-P18 金额改回生效上限内 → 确认块收起且勾选清空',
    els['#ocbv-budget-ack-block'].hidden === true && els['#ocbv-budget-ack'].checked === false,
    `hidden=${els['#ocbv-budget-ack-block'].hidden} checked=${els['#ocbv-budget-ack'].checked}`);
  try { viewB2.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
  // ③ T5b 新增的三个入口必须都在（否则作者没有入口：占位确认 / 生成章节计划 / >40 章只读表）。
  // 这三条是"入口存在性"，与上面的行为断言互补：行为断言防"坏了没红"，这里防"入口被删了没红"。
  check('AD-P19 新前端三个入口仍在：占位确认勾选 / 按剧情线生成章节计划 / >40 章只读表（且紧凑模式不发 chapters）',
    /id="ocbv-accept-placeholder"/.test(viewSrcB2)
      && /data-ocbv="plan-chapters"/.test(viewSrcB2)
      && /class="ocbv-readonly-table"/.test(viewSrcB2)
      && /delete out\.chapters/.test(viewSrcB2),
    JSON.stringify({
      ack: /id="ocbv-accept-placeholder"/.test(viewSrcB2),
      plan: /data-ocbv="plan-chapters"/.test(viewSrcB2),
      table: /class="ocbv-readonly-table"/.test(viewSrcB2),
      compact: /delete out\.chapters/.test(viewSrcB2),
    }));
}

// ==================== T12/B3：占位章 409 → 给「去剧情步骤」跳转按钮 ====================
/**
 * 为什么还要这一条：PLACEHOLDER_CHAPTERS_NOT_ACKED 的提示只告诉作者"请先在剧情步骤生成章节计划"，
 * 但确认页在向导最后一步，作者得自己回到步骤条里找「剧情线与大纲」。这里按真实事件路径驱动：
 * 确认返回 409 → 错误提示里出现跳转按钮 → 点它真的切到剧情步骤，并把这条过期提示清掉。
 */
{
  const src = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const listeners = new Set();
  const rootStub = {
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn) },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const wizardFixture = {
    wizard_id: 'wiz-ph-jump', mode: 'new', current_step: 'confirm',
    data: { plot: { chapters: [{ index: 1 }, { index: 2 }] } },
    estimate: {
      consent_hash: 'h', status: 'known', chapters: 2,
      calls: { p50: 1, p90: 2, max: 3 },
      tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
      cost_micros: {}, cost_cny: {},
      price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
      placeholder_chapters: { missing: 2, total: 2, sample: [1, 2] },
      warnings: [], uncertainty: [],
    },
  };
  const viewCtx = vm.createContext({
    window: null,
    document: {
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    AbortSignal: { timeout: () => undefined },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  viewCtx.window = viewCtx;
  new vm.Script(src, { filename: 'one-click-book-view.js' }).runInContext(viewCtx, { timeout: 10000 });
  const view = viewCtx.OneClickBookView;
  viewCtx.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizardFixture.wizard_id : null);
  viewCtx.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/work-options')) return { ok: true, status: 200, text: async () => JSON.stringify({ works: [], configs: [] }) };
    if (u.endsWith(`/wizard/${wizardFixture.wizard_id}`) && (opts.method || 'GET') === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ wizard: wizardFixture }) };
    if (u.endsWith(`/wizard/${wizardFixture.wizard_id}/confirm`)) {
      return {
        ok: false, status: 409,
        text: async () => JSON.stringify({
          error: '2 章没有「本章目标」（共 2 章）：请先在剧情步骤生成章节计划，或显式接受按占位章节浓缩',
          code: 'PLACEHOLDER_CHAPTERS_NOT_ACKED', detail: { missing_count: 2, total: 2, sample: [1, 2] },
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };
  view.render(rootStub, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  const clickWith = async (attrs, dataset = {}) => {
    const evt = { target: { closest: () => ({ getAttribute: (a) => attrs[a] ?? null, dataset }) } };
    for (const fn of listeners) await fn(evt);
  };
  await clickWith({ 'data-ocbv': 'confirm-run' });
  const afterErr = rootStub.innerHTML;
  check('AD-P20 确认返回 PLACEHOLDER_CHAPTERS_NOT_ACKED → 错误提示里出现「去剧情步骤」跳转按钮',
    /PLACEHOLDER_CHAPTERS_NOT_ACKED/.test(afterErr)
      && /data-ocbv="goto-step-name"/.test(afterErr)
      && /data-step-name="plot"/.test(afterErr)
      && /去剧情步骤生成章节计划/.test(afterErr),
    afterErr.slice(0, 400));
  const titleBefore = view._state.stepIndex;
  await clickWith({ 'data-ocbv': 'goto-step-name' }, { stepName: 'plot' });
  check('AD-P21 点跳转按钮真的切到剧情步骤（stepIndex=4），并且过期错误提示被清掉',
    titleBefore === 7 && view._state.stepIndex === 4
      && view._state.notice === null
      && /data-ocbv="plan-chapters"/.test(rootStub.innerHTML),
    JSON.stringify({ before: titleBefore, after: view._state.stepIndex, notice: view._state.notice }));
  try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
}

// ==================== T12/B4：已有作品预检「去补齐」跳到主界面设置位置 ====================
/**
 * 为什么还要这一条：已有作品向导只有 work/preflight/style/automation/confirm 五步，
 * 预检里的 角色/设定/大纲/故事状态 不在向导步骤里——旧实现 gotoStepByName 找不到就静默不做任何事。
 * 现在按真实事件路径驱动：渲染预检项 → 点「去补齐：角色与关系」→ 调 window.NovelStudioOpenSetting(workId, 'characters')。
 */
{
  const src = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const listeners = new Set();
  const rootStub = {
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn) },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const opened = [];
  const wizardFixture = {
    wizard_id: 'wiz-existing-jump', mode: 'existing', work_id: 7, current_step: 'preflight',
    data: {},
    preflight: {
      summary: { total: 2, passed: 1, warnings: 1, blocking: 0 },
      verdict: 'WARN', warning_ids: ['settings.knowledge'], blocking_ids: [],
      items: [
        { id: 'settings.relations', group: 'settings', label: '人物关系', status: 'PASS', severity: 'info', message: '7 条关系', suggestion: '补人物关系', jump: 'characters' },
        { id: 'settings.knowledge', group: 'settings', label: '角色知识边界', status: 'WARNING', severity: 'medium', message: '没有角色知识边界', suggestion: '为关键角色登记', jump: 'characters' },
        { id: 'story.events', group: 'story', label: '事件时间线', status: 'PASS', severity: 'info', message: '68 条事件', suggestion: '', jump: 'story-state' },
      ],
    },
  };
  const viewCtx = vm.createContext({
    window: null,
    document: {
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    AbortSignal: { timeout: () => undefined },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  viewCtx.window = viewCtx;
  viewCtx.window.NovelStudioOpenSetting = async (workId, target) => { opened.push([workId, target]); return true };
  new vm.Script(src, { filename: 'one-click-book-view.js' }).runInContext(viewCtx, { timeout: 10000 });
  const view = viewCtx.OneClickBookView;
  viewCtx.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizardFixture.wizard_id : null);
  viewCtx.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/work-options')) return { ok: true, status: 200, text: async () => JSON.stringify({ works: [], configs: [] }) };
    if (u.endsWith(`/wizard/${wizardFixture.wizard_id}`) && (opts.method || 'GET') === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ wizard: wizardFixture }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };
  view.render(rootStub, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  const html = rootStub.innerHTML;
  check('AD-P22 已有作品预检项全部带「去补齐」按钮（事件时间线也在内），标签与设置位置对得上',
    /data-ocbv="goto-step-name"[^>]*data-step-name="characters">去补齐：角色与关系/.test(html)
      && /data-ocbv="goto-step-name"[^>]*data-step-name="story-state">去补齐：故事状态与披露/.test(html),
    html.slice(0, 300));
  const evt = { target: { closest: () => ({ getAttribute: (a) => ({ 'data-ocbv': 'goto-step-name' })[a] ?? null, dataset: { stepName: 'characters' } }) } };
  for (const fn of listeners) await fn(evt);
  check('AD-P23 点「去补齐：角色与关系」真的调用主界面跳转桥（workId + characters），不再静默无反应',
    opened.length === 1 && opened[0][0] === 7 && opened[0][1] === 'characters',
    JSON.stringify(opened));
  // 桥必须在 app.js 里真的接管视图给出的每一个目标，否则视图点了仍然没反应。
  const appSrcForBridge = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
  const bridgeStart = appSrcForBridge.indexOf('window.NovelStudioOpenSetting');
  const bridgeEnd = appSrcForBridge.indexOf('// ---------- helpers ----------', bridgeStart);
  const bridgeSrc = bridgeStart >= 0 && bridgeEnd > bridgeStart ? appSrcForBridge.slice(bridgeStart, bridgeEnd) : '';
  const bridgeKeys = ['work-info', 'outline', 'detail', 'terms', 'characters', 'memory', 'st', 'story-state', 'temporal-settings', 'ai', 'writing', 'works'];
  const notHandled = bridgeKeys.filter((k) => !new RegExp(`['"]${k}['"]`).test(bridgeSrc));
  check('AD-P24 视图每个设置目标都被 app.js 的跳转桥接管（不会点了没反应）',
    !!bridgeSrc && notHandled.length === 0,
    JSON.stringify({ bridge: !!bridgeSrc, notHandled }));
  try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
}

// ==================== T12/B5：已有作品占位章节：勾选必须真的发 accept_placeholder_chapters + 跳转去细纲 ====================
/**
 * 为什么还要这一条：确认页的占位复选框在 renderAll() 之后被重新 querySelector 读到的是
 * 重画后的**未勾选**元素，导致「我接受占位后还是提示错误（409）」。这里按真实点击路径驱动：
 * 勾着复选框点「最终确认并开始成书」→ 请求体必须带 accept_placeholder_chapters:true；
 * 同时已有作品模式（没有剧情步骤）要给出「去细纲填写本章目标」跳转按钮，点了调跳转桥 detail。
 */
{
  const src = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const listeners = new Set();
  const els = { '#ocbv-accept-placeholder': { id: 'ocbv-accept-placeholder', checked: true } };
  const rootStub = {
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn) },
    querySelector: (sel) => els[sel] || null,
    querySelectorAll: () => [],
  };
  const opened = [];
  const bodies = [];
  const wizardFixture = {
    wizard_id: 'wiz-ph-existing', mode: 'existing', work_id: 57, current_step: 'confirm',
    data: {},
    estimate: {
      consent_hash: 'h', status: 'known', chapters: 2,
      calls: { p50: 1, p90: 2, max: 3 },
      tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
      cost_micros: {}, cost_cny: {},
      price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
      placeholder_chapters: { missing: 2, total: 2, sample: [1, 2] },
      warnings: [], uncertainty: [],
    },
  };
  const viewCtx = vm.createContext({
    window: null,
    document: {
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    AbortSignal: { timeout: () => undefined },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  viewCtx.window = viewCtx;
  viewCtx.window.NovelStudioOpenSetting = async (workId, target) => { opened.push([workId, target]); return true };
  new vm.Script(src, { filename: 'one-click-book-view.js' }).runInContext(viewCtx, { timeout: 10000 });
  const view = viewCtx.OneClickBookView;
  viewCtx.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizardFixture.wizard_id : null);
  viewCtx.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/work-options')) return { ok: true, status: 200, text: async () => JSON.stringify({ works: [], configs: [] }) };
    if (u.endsWith(`/wizard/${wizardFixture.wizard_id}`) && (opts.method || 'GET') === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ wizard: wizardFixture }) };
    if (u.endsWith(`/wizard/${wizardFixture.wizard_id}/confirm`)) {
      bodies.push(opts.body ? JSON.parse(opts.body) : null);
      return { ok: true, status: 201, text: async () => JSON.stringify({ ok: true, created: true, run: { run_id: 'run-ph', status: 'COMPLETED', chapters_total: 2, work_id: 57 } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };
  view.render(rootStub, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  const html = rootStub.innerHTML;
  check('AD-P25 已有作品占位提示带「去细纲填写本章目标」按钮（不是没有跳转）',
    /data-ocbv="goto-step-name"[^>]*data-step-name="detail">去细纲填写本章目标/.test(html),
    html.slice(0, 400));
  const clickWith = async (attrs, dataset = {}) => {
    const evt = { target: { closest: () => ({ getAttribute: (a) => attrs[a] ?? null, dataset }) } };
    for (const fn of listeners) await fn(evt);
  };
  await clickWith({ 'data-ocbv': 'goto-step-name' }, { stepName: 'detail' });
  check('AD-P26 点「去细纲填写本章目标」调到主界面细纲（workId + detail）',
    opened.length === 1 && opened[0][0] === 57 && opened[0][1] === 'detail',
    JSON.stringify(opened));
  await clickWith({ 'data-ocbv': 'confirm-run' });
  check('AD-P27 勾选占位确认后点最终确认 → 请求体真的带 accept_placeholder_chapters:true（不再 409）',
    bodies.length === 1 && bodies[0] && bodies[0].accept_placeholder_chapters === true && bodies[0].confirmed === true,
    JSON.stringify(bodies));
  try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
}

// ==================== T12/B6：重试后 SSE 不从头重放（界面不能拨回第 1 章） ====================
{
  const src = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const rootStub = {
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
  };
  const sse = [];
  class FakeEventSource { constructor(url) { this.url = url; this.closed = false; sse.push(this) } close() { this.closed = true } }
  const runFixture = {
    ok: true,
    run: { run_id: 'run-live', status: 'RUNNING', stage: 'PROSE_GENERATION', chapters_total: 10, chapters_done: 3, current_chapter_id: 203, updated_at: new Date().toISOString() },
    progress: { percent: 30, chapters_done: 3, chapters_total: 10, current_step: '第 4 章：生成正文', cost: {} },
    usage: {}, can: { pause: true, resume: false, cancel: true, retry: false },
    latest_seq: 500,
    events: [{ seq: 500, type: 'stage', status: 'RUNNING', stage: 'CONTINUITY_CHECK', chapter_id: 203, chapters_done: 3, percent: 30, step: '第 4 章：生成正文', created_at: '2026-12-20T16:30:06.045Z', payload: { message: '第 4 章：连续性通过' } }],
  };
  const viewCtx = vm.createContext({
    window: null,
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }) },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    AbortSignal: { timeout: () => undefined },
    EventSource: FakeEventSource,
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  viewCtx.window = viewCtx;
  new vm.Script(src, { filename: 'one-click-book-view.js' }).runInContext(viewCtx, { timeout: 10000 });
  const view = viewCtx.OneClickBookView;
  viewCtx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? 'run-live' : null);
  viewCtx.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/work-options')) return { ok: true, status: 200, text: async () => JSON.stringify({ works: [], configs: [] }) };
    if (u.endsWith('/runs/run-live')) return { ok: true, status: 200, text: async () => JSON.stringify(runFixture) };
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };
  view.render(rootStub, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  check('AD-P28 恢复/重试的 SSE 用服务端 latest_seq 续传（不从第 1 章的历史事件重放）',
    sse.length === 1 && /last_event_id=500/.test(sse[0].url),
    sse[0] && sse[0].url);
  check('AD-P28b GET 详情事件（message 在 payload 里）在事件日志显示消息文本，不只显示 stage 名',
    String(rootStub.innerHTML).includes('第 4 章：连续性通过'),
    '事件日志未渲染 payload.message');
  // 旧事件（seq 小于游标，且是第 1 章的）绝不能把进度拨回去
  sse[0].onmessage({ data: JSON.stringify({ seq: 300, type: 'delta', status: 'RUNNING', stage: 'PROSE_GENERATION', chapter_id: 201, chapters_done: 1, chapters_total: 10, percent: 10, step: '第 1 章：生成正文' }) });
  check('AD-P29 重放里的旧事件被忽略：当前章/已完成章数/进度不倒退到第 1 章',
    view._state.run.current_chapter_id === 203 && view._state.detail.progress.percent === 30 && view._state.events.length === 1,
    JSON.stringify({ ch: view._state.run.current_chapter_id, pct: view._state.detail.progress.percent, n: view._state.events.length }));
  sse[0].onmessage({ data: JSON.stringify({ seq: 501, type: 'stage', status: 'RUNNING', stage: 'PROSE_GENERATION', chapter_id: 204, chapters_done: 4, chapters_total: 10, percent: 40, step: '第 5 章：生成正文' }) });
  check('AD-P30 新事件正常推进（seq 501 当前章 204 / 40%）',
    view._state.run.current_chapter_id === 204 && view._state.detail.progress.percent === 40,
    JSON.stringify({ ch: view._state.run.current_chapter_id, pct: view._state.detail.progress.percent }));
  sse[0].onmessage({ data: JSON.stringify({ seq: 502, type: 'stage', status: 'RUNNING', stage: 'CONTINUITY_CHECK', chapter_id: 204, chapters_done: 4, percent: 40, message: '第 4 章：连续性通过', created_at: '2026-12-20T16:30:06.045Z' }) });
  check('AD-P30b SSE 事件保留服务端 created_at（不用浏览器接收时刻冒充事件时间）',
    view._state.events[0].created_at === '2026-12-20T16:30:06.045Z' && view._state.events[0].message === '第 4 章：连续性通过',
    JSON.stringify({ at: view._state.events[0].created_at, msg: view._state.events[0].message }));
  try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
}

// ==================== T12/B7：批量删除章节按钮 + 行为 ====================
{
  const appSrc = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
  check('AD-P31 批量删除章节入口与确认按钮存在（大纲页/写作台 + 弹窗）',
    /data-action="batch-delete-chapters"/.test(appSrc) && /data-action="batch-delete-confirm"/.test(appSrc) && /class="batch-del-check"/.test(appSrc));
  const saved = {
    openModal: sandbox.openModal, api: sandbox.api, toast: sandbox.toast, confirm: sandbox.confirm,
    loadWorkData: sandbox.loadWorkData, render: sandbox.render, closeModal: sandbox.closeModal, flushSave: sandbox.flushSave,
  };
  const modalBody = { title: '', body: '', footer: '' };
  const calls = []; const toasts = [];
  sandbox.openModal = (o) => { modalBody.title = o.title; modalBody.body = o.body; modalBody.footer = o.footer; };
  sandbox.confirm = () => true;
  sandbox.api = async (url, opts = {}) => { calls.push([String(url), opts.method || 'GET']); return { ok: true }; };
  sandbox.toast = (msg, kind) => toasts.push({ msg, kind });
  sandbox.loadWorkData = async () => {};
  sandbox.render = async () => {};
  sandbox.closeModal = () => {};
  sandbox.flushSave = async () => {};
  const savedState = { workId: P.state.workId, chapters: P.state.chapters, currentChapterId: P.state.currentChapterId };
  P.state.workId = 1;
  P.state.chapters = [{ id: 11, title: '第一章' }, { id: 12, title: '第二章' }, { id: 13, title: '第三章' }];
  P.state.currentChapterId = 12;
  P.openBatchDeleteChaptersModal();
  check('AD-P32 批量删除弹窗列出全部章节（含勾选框/全选/范围）',
    /class="batch-del-check"/.test(modalBody.body) && /3\. 第三章/.test(modalBody.body) && /batch-del-select-all/.test(modalBody.body) && /batch-del-select-range/.test(modalBody.body),
    modalBody.body.slice(0, 200));
  const deleted = await P.batchDeleteSelectedChapters([11, 12]);
  check('AD-P33 批量删除真的逐个 DELETE、当前章被删后清空并刷新数据、提示删除数',
    deleted === 2
      && calls.filter((c) => c[1] === 'DELETE').length === 2
      && calls.some((c) => c[0] === '/chapters/11') && calls.some((c) => c[0] === '/chapters/12')
      && P.state.currentChapterId === null
      && /已删除 2 章/.test(toasts.map((t) => t.msg).join('|')),
    JSON.stringify({ deleted, calls, current: P.state.currentChapterId, toasts }));
  Object.assign(sandbox, saved);
  P.state.workId = savedState.workId;
  P.state.chapters = savedState.chapters;
  P.state.currentChapterId = savedState.currentChapterId;
}

// ==================== T6：一键成书自动修复界面与文案（方案 §四 / CONTRACT §5） ====================
/**
 * 真实渲染 public/one-click-book-view.js：用最小 vm 上下文 + fetch 桩驱动「运行页 / 完成页 / 向导」，
 * 断言的是写进 DOM 的文案（门禁行、状态提案行、失败提示、自动修复记录、完成页结论与章节项），
 * 同时钉住旧运行（无 auto_fix 字段 / T5 默认 null/''/[]）仍显示旧文案、不得写成"已自动修复"。
 */
{
  const viewSrcT6 = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  class FakeEventSourceT6 { constructor(url) { this.url = url; this.closed = false; } close() { this.closed = true; } }
  const jsonRespT6 = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const makeViewCtxT6 = () => {
    const ctx = vm.createContext({
      window: null,
      document: {
        querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => jsonRespT6({}),
      AbortSignal: { timeout: () => undefined },
      EventSource: FakeEventSourceT6,
      console, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    ctx.window = ctx;
    new vm.Script(viewSrcT6, { filename: 'one-click-book-view.js' }).runInContext(ctx, { timeout: 10000 });
    return ctx;
  };
  const makeRootT6 = () => ({
    dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
  });
  const renderRunT6 = async (detail) => {
    const ctx = makeViewCtxT6();
    const runId = detail.run.run_id;
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null);
    ctx.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/work-options')) return jsonRespT6({ works: [], configs: [] });
      if (u.endsWith(`/runs/${runId}`)) return jsonRespT6(detail);
      return jsonRespT6({});
    };
    const root = makeRootT6();
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const html = root.innerHTML;
    try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
    return html;
  };
  const renderCompleteT6 = async (preview) => {
    const ctx = makeViewCtxT6();
    const runId = preview.run_id || 'run-t6-complete';
    const run = { run_id: runId, status: 'COMPLETED', work_id: preview.work_id || 1, chapters_total: preview.chapters.length };
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null);
    ctx.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/work-options')) return jsonRespT6({ works: [], configs: [] });
      if (u.endsWith('/preview')) return jsonRespT6(preview);
      if (u.endsWith(`/runs/${runId}`)) return jsonRespT6({ ok: true, run, events: [], steps: [], decisions: [], progress: {}, usage: {} });
      return jsonRespT6({});
    };
    const root = makeRootT6();
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const html = root.innerHTML;
    try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
    return html;
  };
  const renderWizardT6 = async (wizard) => {
    const ctx = makeViewCtxT6();
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizard.wizard_id : null);
    ctx.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/work-options')) return jsonRespT6({ works: [], configs: [] });
      if (u.endsWith(`/wizard/${wizard.wizard_id}`)) return jsonRespT6({ wizard });
      return jsonRespT6({});
    };
    const root = makeRootT6();
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const html = root.innerHTML;
    try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ }
    return html;
  };
  const gateRowT6 = (html, title) => {
    const marker = `<code>${title}</code>`;
    const start = html.indexOf(marker);
    if (start < 0) return '';
    const end = html.indexOf('</div>', start);
    return end > start ? html.slice(start, end) : html.slice(start, start + 600);
  };
  const noticeT6 = (html, marker) => {
    const at = html.indexOf(marker);
    if (at < 0) return '';
    const start = html.lastIndexOf('<div', at);
    const end = html.indexOf('</div>', at);
    return end > at ? html.slice(start, end) : html.slice(start, start + 800);
  };
  const autoFixCardT6 = (html) => {
    const marker = '<h3>自动修复记录</h3>';
    const start = html.indexOf(marker);
    if (start < 0) return '';
    const end = html.indexOf('</section>', start);
    return end > start ? html.slice(start, end) : html.slice(start, start + 1200);
  };
  const baseRunT6 = (over = {}) => ({
    ok: true,
    run: {
      run_id: 'run-t6', status: 'RUNNING', stage: 'PROSE_GENERATION', work_id: 57,
      current_chapter_id: 521, chapters_total: 3, chapters_done: 1, updated_at: new Date().toISOString(),
      ...(over.run || {}),
    },
    progress: { percent: 33, chapters_done: 1, chapters_total: 3, current_step: '', cost: {} },
    usage: {},
    can: { pause: true, resume: false, cancel: true, retry: false, ...(over.can || {}) },
    latest_seq: 0, events: [],
    steps: over.steps || [],
    decisions: over.decisions || [],
    ...(over.auto_fix_log !== undefined ? { auto_fix_log: over.auto_fix_log } : {}),
  });

  // ① 已自动修复：attempts>0, remaining 空, exception 空
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z', detail: { ok: true, issues: [] } },
        { step: 'COMMIT', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:04Z', detail: { receipt_key: 'rcpt-1', applied_proposals: ['e1'], text_sha256: 'abc', stored_sha256: 'def',
          auto_fix: { attempts: 1, dsh_attempts: 0, resolved_codes: ['OVERSHOOTS_TARGET', 'DIALOGUE_HEAVY', 'REDLINE_HITS', 'TIC_OVERUSE'], remaining_codes: [], exception_codes: [] },
          quality_exception: '', style_exception_codes: [] } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-01 已自动修复：门禁行显示「已自动修复 X 条 / 修复 N 次」与「自动修复后通过」（不再显示旧文案）',
      /gate-pass">已自动修复 4 条 \/ 修复 1 次/.test(row)
        && /自动修复后通过/.test(row)
        && !/已核验通过（/.test(row),
      row.slice(0, 300));
  }

  // ② 仍未通过（QUALITY_CHECK FAILED 或 run.failure_code）
  {
    const html = await renderRunT6(baseRunT6({
      run: { status: 'BLOCKED', failure_code: 'QUALITY_GATE_FAILED', failure_message: '质量门禁未通过：仍有 1 条阻断问题' },
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'FAILED', started_at: '2026-12-17T00:00:02Z',
          detail: { ok: false, reason: '质量门禁未通过', issues: [{ code: 'DIALOGUE_OVERLOAD', severity: 'major', message: '对话段落占比 80%（上限 72%）' }] } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-02 仍未通过（阻塞）：QUALITY_CHECK 失败时门禁行不显示成通过',
      /gate-fail">仍未通过（阻塞）/.test(row) && !/已核验通过/.test(row),
      row.slice(0, 300));
  }

  // ③ 带风格例外：未完全修复·带风格例外提交（codes）
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z', detail: { ok: true, issues: [] } },
        { step: 'COMMIT', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:04Z', detail: { receipt_key: 'rcpt-2', applied_proposals: [], text_sha256: 'abc', stored_sha256: 'def',
          auto_fix: { attempts: 2, dsh_attempts: 1, resolved_codes: ['OVERSHOOTS_TARGET'], remaining_codes: [], exception_codes: ['DIALOGUE_OVERLOAD'] },
          quality_exception: 'style_only', style_exception_codes: ['DIALOGUE_OVERLOAD'] } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-03 带风格例外：门禁行显示「未完全修复·带风格例外提交（codes）」',
      row.includes('未完全修复·带风格例外提交（DIALOGUE_OVERLOAD）') && !/gate-pass/.test(row),
      row.slice(0, 300));
  }

  // ④ 残留轻微项：remaining_codes 非空
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z',
          detail: { ok: true, issues: [{ code: 'TIC_OVERUSE', severity: 'minor', message: '惯性词「看了一眼」本章 4 次' }, { code: 'REDLINE_HITS', severity: 'minor', message: '红线命中 1 处' }] } },
        { step: 'COMMIT', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:04Z', detail: { receipt_key: 'rcpt-3', applied_proposals: [], text_sha256: 'abc', stored_sha256: 'def',
          auto_fix: { attempts: 1, dsh_attempts: 0, resolved_codes: ['OVERSHOOTS_TARGET'], remaining_codes: ['TIC_OVERUSE', 'REDLINE_HITS'], exception_codes: [] },
          quality_exception: '', style_exception_codes: [] } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-04 残留轻微项：门禁行显示「残留 N 条轻微项（已尝试自动修复）」且 note 写出残留码',
      row.includes('残留 2 条轻微项（已尝试自动修复）') && /残留码[^<]*TIC_OVERUSE/.test(row) && /REDLINE_HITS/.test(row),
      row.slice(0, 300));
  }

  // ⑤ 旧运行无 auto_fix 字段兼容旧文案（不得写成已自动修复）
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z', detail: { ok: true,
          issues: [
            { code: 'OVERSHOOTS_TARGET', severity: 'minor', message: '字数 5112，超过目标区间' },
            { code: 'DIALOGUE_HEAVY', severity: 'minor', message: '对话占比 58.3%' },
            { code: 'REDLINE_HITS', severity: 'minor', message: '红线命中 1 处' },
            { code: 'TIC_OVERUSE', severity: 'minor', message: '惯性词 4 次' },
          ] } },
        { step: 'COMMIT', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:04Z', detail: { receipt_key: 'rcpt-old', applied_proposals: [], text_sha256: 'abc', stored_sha256: 'def' } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-05 旧运行兼容：无 auto_fix 字段仍显示「已核验通过（N 条问题）」，不写成已自动修复',
      row.includes('gate-pass">已核验通过') && row.includes('（4 条问题）') && !/已自动修复/.test(row),
      row.slice(0, 300));
  }

  // ⑥ 状态提案 DONE：合并前后条数 + 纠正次数
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'STATE_PROPOSALS', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:03Z',
          detail: { events_count: 9, before_events: 11, after_events: 9, corrections: 1, proposal_correction_used: true, proposal_correction_calls: 1, calls: 2,
            pending: [], authorized: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'] } },
      ],
    }));
    const row = gateRowT6(html, '状态提案');
    check('T6-UI-06 状态提案 DONE 行显示合并前后条数与纠正次数',
      row.includes('合并前 11 条 → 合并后 9 条') && /纠正 1 次/.test(row) && /9 条随正文入账/.test(row),
      row.slice(0, 300));
  }

  // ⑦ 状态提案 FAILED：错误码 + 原因 + 纠正尝试
  {
    const html = await renderRunT6(baseRunT6({
      run: { status: 'BLOCKED', failure_code: 'STATE_PROPOSAL_TOO_LARGE', failure_message: '状态提案首次 11 条，上限 10，纠正 1 次后仍超限（不作静默裁剪）' },
      steps: [
        { step: 'STATE_PROPOSALS', chapter_id: 521, status: 'FAILED', started_at: '2026-12-17T00:00:03Z',
          detail: { error_code: 'STATE_PROPOSAL_TOO_LARGE', reason: 'TOO_MANY_EVENTS', error: '状态提案首次 11 条，上限 10，纠正 1 次后仍超限（不作静默裁剪）',
            events_count: 11, max_events: 10, corrections: 1, calls: 2, proposal_correction_used: true } },
      ],
    }));
    const row = gateRowT6(html, '状态提案');
    check('T6-UI-07 状态提案 FAILED 行显示错误码、原因与纠正尝试/调用次数',
      row.includes('失败（STATE_PROPOSAL_TOO_LARGE）')
        && /原因：TOO_MANY_EVENTS/.test(row)
        && /实际 11 条 \/ 上限 10 条/.test(row)
        && /纠正尝试 1 次 \/ 调用 2 次/.test(row),
      row.slice(0, 360));
  }

  // ⑧ 旧运行无 STATE_PROPOSALS 步骤：按 run.failure_code / failure_message 展示。
  // 2026-12-19（CR-31 明确新行为）：此用例里 QUALITY_CHECK 是 DONE + ok:true（质量检查本身已通过），
  // 真正的阻塞来自状态提案阶段 → 质量行必须回落为「已核验通过」并注明阻塞来自其他阶段，
  // 不再把非质量阶段的阻塞错误归因成「仍未通过（阻塞）」（旧断言正是被 CR-31 判为误报的那种写法）。
  {
    const html = await renderRunT6(baseRunT6({
      run: { status: 'BLOCKED', failure_code: 'STATE_PROPOSAL_TOO_LARGE', failure_message: '状态提案首次 15 条，上限 14，纠正 1 次后仍超限（不作静默裁剪）' },
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z', detail: { ok: true, issues: [] } },
      ],
    }));
    const propRow = gateRowT6(html, '状态提案');
    const qualityRow = gateRowT6(html, '质量检查');
    check('T6-UI-08 旧运行无提案 step：按 failure_code/failure_message 展示失败原因；质量行不把非质量阻塞误报成质量未通过',
      propRow.includes('失败（STATE_PROPOSAL_TOO_LARGE）')
        && /失败原因：状态提案首次 15 条，上限 14/.test(propRow)
        && /gate-pass">已核验通过/.test(qualityRow)
        && !/仍未通过（阻塞）/.test(qualityRow)
        && qualityRow.includes('运行阻塞于 STATE_PROPOSAL_TOO_LARGE')
        && qualityRow.includes('与质量检查无关'),
      JSON.stringify({ propRow: propRow.slice(0, 240), qualityRow: qualityRow.slice(0, 260) }));
  }

  // ⑧b 2026-12-19（CR-31）：非质量阶段失败（预算）且质量检查尚未开始 → 质量行不得显示「仍未通过（阻塞）」
  {
    const html = await renderRunT6(baseRunT6({
      run: { status: 'BLOCKED', failure_code: 'BUDGET_REACHED', failure_message: '已达预算上限' },
      steps: [],
    }));
    const qualityRow = gateRowT6(html, '质量检查');
    check('T6-UI-21 非质量阶段阻塞（BUDGET_REACHED）且质量检查未开始：质量行回落「未开始」并注明阻塞原因，不误报成质量未通过',
      /gate-pending">未开始/.test(qualityRow)
        && !/仍未通过（阻塞）/.test(qualityRow)
        && qualityRow.includes('运行阻塞于 BUDGET_REACHED')
        && qualityRow.includes('质量检查未完成'),
      qualityRow.slice(0, 260));
  }

  // ⑧c 2026-12-19（P3-06）：attempts=0 的残留轻微项（如 sourced-only 红线未触发自动修复）不得写「已尝试自动修复」
  {
    const html = await renderRunT6(baseRunT6({
      steps: [
        { step: 'QUALITY_CHECK', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:02Z',
          detail: { ok: true, issues: [{ code: 'REDLINE_HITS', severity: 'minor', message: '红线命中 1 处' }] } },
        { step: 'COMMIT', chapter_id: 521, status: 'DONE', started_at: '2026-12-17T00:00:04Z', detail: { receipt_key: 'rcpt-p306', applied_proposals: [], text_sha256: 'abc', stored_sha256: 'def',
          auto_fix: { attempts: 0, dsh_attempts: 0, resolved_codes: [], remaining_codes: ['REDLINE_HITS'], exception_codes: [] },
          quality_exception: '', style_exception_codes: [] } },
      ],
    }));
    const row = gateRowT6(html, '质量检查');
    check('T6-UI-22 attempts=0 的残留轻微项显示「未触发自动修复」（不再谎称已尝试自动修复）',
      row.includes('残留 1 条轻微项（未触发自动修复）')
        && !row.includes('已尝试自动修复')
        && /REDLINE_HITS/.test(row)
        && /修复尝试 0 次/.test(row),
      row.slice(0, 300));
  }

  // ⑨ 失败提示：预算/次数类不提示「修复后重试」
  {
    const bad = [];
    for (const code of ['BUDGET_REACHED', 'BUDGET_EXCEEDED', 'API_CALL_LIMIT_REACHED', 'COST_UNVERIFIABLE']) {
      const html = await renderRunT6(baseRunT6({
        run: { status: 'BLOCKED', failure_code: code, failure_message: '模拟阻塞原因' },
      }));
      const notice = noticeT6(html, '失败阶段：');
      if (!notice || /修复后/.test(notice) || /已完成步骤不会重复付费/.test(notice) || !/上限/.test(notice) || !/取消/.test(notice)) {
        bad.push({ code, notice: notice.slice(0, 260) });
      }
    }
    check('T6-UI-09 失败提示：预算/次数类（4 个码）不提示「修复后重试」，提示调整上限或取消',
      bad.length === 0, JSON.stringify(bad));
  }

  // ⑩ 失败提示：状态提案超限/非法说明重试会重新抽取并计费
  {
    const bad = [];
    for (const code of ['STATE_PROPOSAL_TOO_LARGE', 'STATE_PROPOSAL_INVALID']) {
      const html = await renderRunT6(baseRunT6({
        run: { status: 'BLOCKED', failure_code: code, failure_message: '状态提案失败原因' },
      }));
      const notice = noticeT6(html, '失败阶段：');
      if (!notice || !notice.includes('重试会重新抽取状态提案并可能产生新的调用') || /已完成步骤不会重复付费/.test(notice)) {
        bad.push({ code, notice: notice.slice(0, 260) });
      }
    }
    check('T6-UI-10 失败提示：STATE_PROPOSAL_TOO_LARGE/INVALID 如实说明重试会重新抽取状态提案并可能产生新调用',
      bad.length === 0, JSON.stringify(bad));
  }

  // ⑪ 失败提示：通用文案改为「已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）」
  {
    const html = await renderRunT6(baseRunT6({
      run: { status: 'BLOCKED', failure_code: 'QUALITY_GATE_FAILED', failure_message: '质量门禁未通过' },
    }));
    const notice = noticeT6(html, '失败阶段：');
    check('T6-UI-11 失败提示：通用文案改为「已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）」',
      notice.includes('已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）')
        && !/已完成步骤不会重复付费/.test(notice),
      notice.slice(0, 360));
  }

  // ⑫ 自动修复记录（来自 detail.auto_fix_log）+ 不泄露 prompt/正文/密钥
  {
    const html = await renderRunT6(baseRunT6({
      auto_fix_log: [
        { decision: 'DSH_REPAIR_REQUESTED', chapter_id: 521, reason: 'prose_repair：OVERSHOOTS_TARGET', created_at: '2026-12-17T00:00:02Z', prompt: 'SECRET_PROMPT_123', content: '秘密正文内容', api_key: 'sk-secret' },
        { decision: 'QUALITY_ADVISORY_REPAIR_APPLIED', chapter_id: 521, reason: '已自动修复 4 条', created_at: '2026-12-17T00:00:03Z' },
      ],
    }));
    const card = autoFixCardT6(html);
    check('T6-UI-12 自动修复记录卡渲染 auto_fix_log 的 decision/chapter_id/reason，且不泄露 prompt/正文/密钥',
      card.includes('DSH_REPAIR_REQUESTED') && card.includes('QUALITY_ADVISORY_REPAIR_APPLIED')
        && /章节 521/.test(card) && card.includes('prose_repair：OVERSHOOTS_TARGET') && card.includes('已自动修复 4 条')
        && !card.includes('SECRET_PROMPT_123') && !card.includes('秘密正文内容') && !card.includes('sk-secret'),
      card.slice(0, 400));
  }

  // ⑬ 自动修复记录：无 auto_fix_log 时从 detail.decisions 按同一组决策码过滤派生；无记录显示「无自动修复记录」
  {
    const html = await renderRunT6(baseRunT6({
      decisions: [
        { decision: 'DSH_REPAIR_APPLIED', chapter_id: 521, reason: 'DSH 正文修复成功', prompt: 'SECRET_PROMPT_456', content: '秘密正文' },
        { decision: 'STATE_PROPOSAL_CORRECTION_RETRY', chapter_id: 521, reason: '首次 11 条，上限 10' },
        { decision: 'COMMIT_WITH_STYLE_EXCEPTION', chapter_id: 521, reason: 'style_only: DIALOGUE_OVERLOAD' },
        { decision: 'AUTHORIZED', chapter_id: 521, reason: '无关决策不应出现在自动修复记录' },
      ],
    }));
    const card = autoFixCardT6(html);
    const emptyHtml = await renderRunT6(baseRunT6({ decisions: [] }));
    const emptyCard = autoFixCardT6(emptyHtml);
    check('T6-UI-13 自动修复记录：从 decisions 按决策码过滤派生，只渲染摘要字段，无记录显示「无自动修复记录」',
      card.includes('DSH_REPAIR_APPLIED') && card.includes('STATE_PROPOSAL_CORRECTION_RETRY')
        && card.includes('COMMIT_WITH_STYLE_EXCEPTION') && card.includes('DSH 正文修复成功')
        && card.includes('首次 11 条，上限 10') && card.includes('style_only: DIALOGUE_OVERLOAD')
        && !card.includes('无关决策不应出现') && !card.includes('AUTHORIZED')
        && !card.includes('SECRET_PROMPT_456') && !card.includes('秘密正文')
        && emptyCard.includes('无自动修复记录'),
      JSON.stringify({ card: card.slice(0, 360), empty: emptyCard.slice(0, 200) }));
  }

  // ⑭ 自动化说明 / 确认页补充 DSH 子进程说明
  {
    const autoHtml = await renderWizardT6({
      wizard_id: 'wiz-t6-automation', mode: 'new', current_step: 'automation',
      budget_cap_cny: 2, hard_cap_cny: 100,
      data: { style: { auto_repair: true }, automation: { budget_cny: 2, max_repairs_per_chapter: 2, api_call_limit: 120 } },
    });
    const confirmHtml = await renderWizardT6({
      wizard_id: 'wiz-t6-confirm', mode: 'new', current_step: 'confirm', data: {},
      estimate: {
        consent_hash: 'h', status: 'known', chapters: 1,
        calls: { p50: 1, p90: 2, max: 3 },
        tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
        cost_micros: {}, cost_cny: {},
        price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
        warnings: [], uncertainty: [],
      },
    });
    const phrase = '可能调用本地 DSH 子进程，usage 不可得、实际费用未知';
    check('T6-UI-14 自动化说明与确认页都写明「可能调用本地 DSH 子进程，usage 不可得、实际费用未知」',
      autoHtml.includes(phrase) && confirmHtml.includes(phrase),
      JSON.stringify({ automation: autoHtml.includes(phrase), confirm: confirmHtml.includes(phrase) }));
  }

  // ⑮ 完成页：章节项显示已自动修复（auto_fix：attempts/resolved_codes/remaining_codes/exception_codes）
  {
    const html = await renderCompleteT6({
      ok: true, run_id: 'run-t6-complete-fixed', work_id: 57, title: '测试作品', status: 'COMPLETED',
      chapters: [
        { chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 1900, content: '正文', issues: [],
          auto_fix: { attempts: 1, dsh_attempts: 0, resolved_codes: ['OVERSHOOTS_TARGET', 'DIALOGUE_HEAVY'], remaining_codes: [], exception_codes: [] },
          quality_exception: '', style_exception_codes: [] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
      summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 1900 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
    });
    check('T6-UI-15 完成页章节项带 auto_fix 时显示「已自动修复 X 条 / 修复 N 次」',
      html.includes('已自动修复 2 条 / 修复 1 次') && /ocbv-status ok">已自动修复 2 条 \/ 修复 1 次/.test(html),
      html.slice(0, 600));
  }

  // ⑯ 完成页：remaining_codes 非空时不得显示「全部通过」，显示残留轻微项
  {
    const html = await renderCompleteT6({
      ok: true, run_id: 'run-t6-complete-remaining', work_id: 57, title: '测试作品', status: 'COMPLETED',
      chapters: [
        { chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 1900, content: '正文', issues: [],
          auto_fix: { attempts: 1, dsh_attempts: 0, resolved_codes: ['OVERSHOOTS_TARGET'], remaining_codes: ['TIC_OVERUSE'], exception_codes: [] },
          quality_exception: '', style_exception_codes: [] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
      summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 1900 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
    });
    check('T6-UI-16 完成页：remaining_codes 非空显示「残留 1 条轻微项」且不显示「全部通过」',
      !/全部通过/.test(html)
        && html.includes('残留 1 条轻微项')
        && /1 章有残留轻微项/.test(html)
        && html.includes('TIC_OVERUSE')
        && !/本次运行没有残留问题/.test(html),
      html.slice(0, 700));
  }

  // ⑰ 完成页：quality_exception / style_exception_codes 显示「N 章带风格例外提交」与章节项状态
  {
    const html = await renderCompleteT6({
      ok: true, run_id: 'run-t6-complete-exception', work_id: 57, title: '测试作品', status: 'COMPLETED',
      chapters: [
        { chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 1900, content: '正文', issues: [],
          auto_fix: { attempts: 2, dsh_attempts: 1, resolved_codes: ['OVERSHOOTS_TARGET'], remaining_codes: [], exception_codes: ['DIALOGUE_OVERLOAD'] },
          quality_exception: 'style_only', style_exception_codes: ['DIALOGUE_OVERLOAD'] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
      summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 1900 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
    });
    check('T6-UI-17 完成页：带风格例外显示「1 章带风格例外提交」与章节项「带风格例外提交」，不显示全部通过',
      html.includes('1 章带风格例外提交')
        && html.includes('带风格例外提交（DIALOGUE_OVERLOAD）')
        && !/全部通过/.test(html),
      html.slice(0, 700));
  }

  // ⑱ 完成页：旧运行无新字段（含 T5 默认 null/''/[]）保持旧文案
  {
    const oldHtml = await renderCompleteT6({
      ok: true, run_id: 'run-t6-complete-old', work_id: 57, title: '测试作品', status: 'COMPLETED',
      chapters: [
        { chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 3047, content: '正文',
          issues: [{ code: 'TIC_OVERUSE', severity: 'minor', message: '惯性词「看了一眼」本章 4 次（上限建议 1 次）' }],
          auto_fix: null, quality_exception: '', style_exception_codes: [] },
        { chapter_id: 522, index: 2, title: '第 2 章', status: 'COMMITTED', is_formal: true, chars: 2020, content: '正文', issues: [] },
        { chapter_id: 523, index: 3, title: '第 3 章', status: 'COMMITTED', is_formal: true, chars: 2773, content: '正文',
          issues: [{ code: 'DIALOGUE_OVERLOAD', severity: 'minor', message: '对话段落占比 74%（上限 72%）' }],
          auto_fix: null, quality_exception: '', style_exception_codes: [] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [521, 522, 523] }],
      summary: { chapters_total: 3, committed: 3, draft_only: 0, skipped: 0, pending: 0, chars: 7840 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
    });
    const cleanHtml = await renderCompleteT6({
      ok: true, run_id: 'run-t6-complete-oldclean', work_id: 57, title: '测试作品', status: 'COMPLETED',
      chapters: [
        { chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 2000, content: '正文', issues: [],
          auto_fix: null, quality_exception: '', style_exception_codes: [] },
      ],
      volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
      summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 2000 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
    });
    check('T6-UI-18 完成页旧运行兼容：无新字段保持「2 章有残留问题」旧文案，不出现已自动修复/例外/残留徽标；干净旧运行仍显示全部通过',
      oldHtml.includes('2 章有残留问题') && oldHtml.includes('第 1 章、第 3 章')
        && oldHtml.includes('惯性词「看了一眼」本章 4 次（上限建议 1 次）')
        && !/已自动修复/.test(oldHtml) && !/带风格例外提交/.test(oldHtml) && !/残留轻微项/.test(oldHtml)
        && cleanHtml.includes('全部通过')
        && cleanHtml.includes('本次运行没有残留问题：已提交章节的质检全部通过。')
        && !/已自动修复/.test(cleanHtml) && !/带风格例外提交/.test(cleanHtml) && !/残留轻微项/.test(cleanHtml),
      JSON.stringify({ old: oldHtml.slice(0, 500), clean: cleanHtml.slice(0, 300) }));
  }

  // ⑲ 自动修复记录卡片：默认收起，带「展开 / 收起」按钮（长跑积累上百条时不再把运行页拉得很长）
  {
    const detail = baseRunT6({
      auto_fix_log: [
        { decision: 'DSH_REPAIR_REQUESTED', chapter_id: 521, reason: 'prose_repair：OVERSHOOTS_TARGET', created_at: '2026-12-17T00:00:02Z' },
        { decision: 'QUALITY_ADVISORY_REPAIR_APPLIED', chapter_id: 521, reason: '已自动修复 4 条', created_at: '2026-12-17T00:00:03Z' },
      ],
    })
    const ctx = makeViewCtxT6()
    const runId = detail.run.run_id
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null)
    ctx.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith('/work-options')) return jsonRespT6({ works: [], configs: [] })
      if (u.endsWith(`/runs/${runId}`)) return jsonRespT6(detail)
      return jsonRespT6({})
    }
    const listeners = new Set()
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn) },
      removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn) },
      querySelector: () => null, querySelectorAll: () => [],
    }
    const view = ctx.OneClickBookView
    view.render(root, {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    const clickToggle = async () => {
      for (const fn of listeners) {
        await fn({ target: { closest: () => ({ getAttribute: (a) => (a === 'data-ocbv' ? 'toggle-autofix' : null), dataset: {} }) } })
      }
    }
    const initialCard = autoFixCardT6(root.innerHTML)
    check('T6-UI-19a 自动修复记录默认收起：显示「展开自动修复记录（N 条）」按钮与收起提示，记录表隐藏（display:none）',
      initialCard.includes('data-ocbv="toggle-autofix"')
        && initialCard.includes('展开自动修复记录（2 条）')
        && initialCard.includes('自动修复记录已收起')
        && /<div class="ocbv-table" style="display:none">/.test(initialCard)
        && !/aria-expanded="true"/.test(initialCard),
      initialCard.slice(0, 500))
    await clickToggle()
    const openedCard = autoFixCardT6(root.innerHTML)
    check('T6-UI-19b 点「展开」后显示全部记录与「收起」按钮，记录表不再隐藏',
      view._state.autoFixOpen === true
        && openedCard.includes('收起自动修复记录（2 条）')
        && openedCard.includes('aria-expanded="true"')
        && /<div class="ocbv-table">/.test(openedCard)
        && !/<div class="ocbv-table" style="display:none">/.test(openedCard)
        && openedCard.includes('DSH_REPAIR_REQUESTED') && openedCard.includes('QUALITY_ADVISORY_REPAIR_APPLIED'),
      openedCard.slice(0, 500))
    await clickToggle()
    const collapsedAgain = autoFixCardT6(root.innerHTML)
    check('T6-UI-19c 再点「收起」回到收起态：记录表重新隐藏、按钮回到「展开」，记录仍在 DOM 中',
      view._state.autoFixOpen === false
        && collapsedAgain.includes('展开自动修复记录（2 条）')
        && /<div class="ocbv-table" style="display:none">/.test(collapsedAgain)
        && collapsedAgain.includes('DSH_REPAIR_REQUESTED'),
      collapsedAgain.slice(0, 400))
    try { view.destroy() } catch { /* 桩里没有可清理的定时器 */ }
  }

  // ⑳ 完成页逃生口：已提交章节被删 → 0 已提交（EXPORT_READY 仍占作品锁）时不能显示「全部通过」，
  //    必须给出「取消该运行并返回入口」，否则运行既导不出（NO_COMMITTED_CHAPTERS）也取消不了，整部作品卡死。
  {
    const runId = 'run-t6-orphan'
    const detail = {
      ok: true,
      run: { run_id: runId, status: 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57, current_chapter_id: 711, chapters_total: 1, chapters_done: 1, updated_at: new Date().toISOString() },
      progress: { percent: 98, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
      usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
      latest_seq: 0, events: [], steps: [], decisions: [],
    }
    const preview = {
      ok: true, run_id: runId, work_id: 57, title: '测试作品', status: 'EXPORT_READY',
      chapters: [{
        chapter_id: 711, title: '第一章', index: 1, status: 'MISSING', is_formal: false, content: '', chars: 0, issues: [],
        message: '章节已不存在于作品库', auto_fix: null, quality_exception: '', style_exception_codes: [],
      }],
      volumes: [], summary: { chapters_total: 1, committed: 0, draft_only: 0, skipped: 0, pending: 0, chars: 0 },
      formal_notice: '只有 status=COMMITTED 的章节是正式交付内容；DRAFT_ONLY 只是候选草稿。',
    }
    const calls = []
    const removedKeys = []
    const ctx = makeViewCtxT6()
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null)
    ctx.localStorage.removeItem = (key) => { removedKeys.push(key) }
    ctx.fetch = async (url, opts = {}) => {
      const u = String(url)
      calls.push([(opts.method || 'GET'), u])
      if (u.endsWith('/work-options')) return jsonRespT6({ works: [], configs: [] })
      if (u.endsWith(`/runs/${runId}/preview`)) return jsonRespT6(preview)
      if (u.endsWith(`/runs/${runId}/cancel`)) return jsonRespT6({ ok: true, run: { ...detail.run, status: 'CANCELLED' } })
      if (u.endsWith(`/runs/${runId}`)) return jsonRespT6(detail)
      return jsonRespT6({})
    }
    const listeners = new Set()
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (type === 'click') listeners.add(fn) },
      removeEventListener: (type, fn) => { if (type === 'click') listeners.delete(fn) },
      querySelector: () => null, querySelectorAll: () => [],
    }
    const view = ctx.OneClickBookView
    view.render(root, {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    const clickAction = async (action) => {
      for (const fn of listeners) {
        await fn({ target: { closest: () => ({ getAttribute: (a) => (a === 'data-ocbv' ? action : null), dataset: {} }) } })
      }
    }
    await clickAction('to-complete')
    const completeHtml = root.innerHTML
    check('T6-UI-20a 完成页 0 已提交章节：不显示「全部通过」，明确提示无已提交章节并提供「取消该运行并返回入口」',
      completeHtml.includes('无已提交章节')
        && !completeHtml.includes('全部通过')
        && completeHtml.includes('本次运行没有已提交章节')
        && completeHtml.includes('data-ocbv="cancel-and-home"'),
      completeHtml.slice(0, 500))
    await clickAction('cancel-and-home')
    check('T6-UI-20b 点「取消该运行并返回入口」：真的 POST /cancel、清掉本地 run 并回到入口（作品锁释放）',
      calls.some(([m, u]) => m === 'POST' && u.endsWith(`/runs/${runId}/cancel`))
        && view._state.screen === 'landing'
        && view._state.run === null
        && removedKeys.includes('ns_ocb_run_id')
        && String((view._state.notice && view._state.notice.text) || '').includes('已取消该运行'),
      JSON.stringify({ calls: calls.slice(-4), screen: view._state.screen, removedKeys, notice: view._state.notice }))
    try { view.destroy() } catch { /* 桩里没有可清理的定时器 */ }
  }
}

// ==================== T4：整书一致性审读完成页 + 向导开关（任务书 §C / §五.4） ====================
/**
 * 真实渲染 public/one-click-book-view.js（vm + 最小 DOM 桩 + fetch 桩；零付费、零真实服务），
 * 断言写进 DOM 的文案与真实请求：
 * - 五态（not_requested / done / failed / skipped / stale）如实显示，绝不出现「通过」误导；
 * - 阻断项显示两侧章节引文与 why、理由输入（去空白 2–500 字）与「作者已知并保留」；
 * - 理由门槛：空 / <2 字 / >500 字不提交、不发 ack 请求；≥2 字提交并刷新 UI；重复确认不重复 POST；
 * - 非阻断提示级（minor / hypothesis）集中显示、不挡导出；
 * - 导出 409 两种 code（EXPORT_AUTHOR_DECISION_REQUIRED / EXPORT_BOOK_AUDIT_STALE）带 detail 的可读展示；
 * - 导出区说明包含审读阻断确认；向导开关默认关、提交显式布尔 book_audit_enabled（勾选 true / 取消 false）。
 */
{
  const viewSrcT4 = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
  const jsonOkT4 = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const jsonErrT4 = (status, data) => ({ ok: false, status, text: async () => JSON.stringify(data) });
  const makeCtxT4 = () => {
    const ctx = vm.createContext({
      window: null,
      document: {
        querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => jsonOkT4({}),
      AbortSignal: { timeout: () => undefined },
      console, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    ctx.window = ctx;
    new vm.Script(viewSrcT4, { filename: 'one-click-book-view.js' }).runInContext(ctx, { timeout: 10000 });
    return ctx;
  };
  const auditCardT4 = (html) => {
    const s = String(html);
    const at = s.indexOf('id="ocbv-book-audit"');
    if (at < 0) return '';
    const start = s.lastIndexOf('<section', at);
    const end = s.indexOf('</section>', at);
    const from = start < 0 ? at : start;
    return end > at ? s.slice(from, end) : s.slice(from, from + 5000);
  };
  const exportCardT4 = (html) => {
    const s = String(html);
    const at = s.indexOf('id="ocbv-export-card"');
    if (at < 0) return '';
    const start = s.lastIndexOf('<section', at);
    const end = s.indexOf('</section>', at);
    const from = start < 0 ? at : start;
    return end > at ? s.slice(from, end) : s.slice(from, from + 5000);
  };
  const topNoticeT4 = (html) => {
    const m = /<div class="ocbv-notice [a-z]+">([\s\S]*?)<\/div>/.exec(String(html));
    return m ? m[1] : '';
  };
  // 冻结 DTO 的 book_audit 视图样本（requested/status/summary/audit_hash/content_hash/findings/
  // dropped_count/truncated/counts）。counts 默认按 findings 计算，可被 over.counts 覆盖。
  const baseAuditT4 = (over = {}) => {
    const findings = over.findings || [];
    // v2 阻断公式：(confirmed || action==='author_decide') && (blocker|major)
    const blocking = findings.filter((f) => f.blocking === true || ((f.confirmed === true || f.action === 'author_decide') && (f.severity === 'blocker' || f.severity === 'major')));
    const counts = {
      blocker: findings.filter((f) => f.severity === 'blocker').length,
      major: findings.filter((f) => f.severity === 'major').length,
      minor: findings.filter((f) => f.severity === 'minor').length,
      total: findings.length,
      blocking: blocking.length,
      acknowledged: blocking.filter((f) => f.acknowledged === true).length,
      unacknowledged_blockers: blocking.filter((f) => f.acknowledged !== true).length,
      ...(over.counts || {}),
    };
    return {
      requested: over.requested === undefined ? true : over.requested,
      status: over.status || 'done',
      summary: over.summary === undefined ? '整书审读摘要：三楔账、拓扑、名字字数等跨章冲突' : over.summary,
      audit_hash: over.audit_hash || 'audit-hash-1',
      content_hash: over.content_hash || 'content-hash-1',
      ...(over.model_verdict !== undefined ? { model_verdict: over.model_verdict } : {}),
      ...(over.issue_without_findings === true ? { issue_without_findings: true } : {}),
      findings,
      dropped_count: over.dropped_count || 0,
      truncated: over.truncated === true,
      counts,
    };
  };
  const blockingFindingT4 = (over = {}) => ({
    id: 'BA-1', severity: 'blocker', confidence: 'confirmed', topic: '三楔账错位',
    summary: '第五章拔出的顶梁楔在第七、八章又被写成未动的第三根',
    why: '同一根楔子不可能既被带走又仍嵌在顶梁上',
    evidence: [
      { chapter_id: 501, chapter_index: 4, chapter_title: '第四章 粮道', quote: '底下、侧面、顶梁各一根' },
      { chapter_id: 505, chapter_index: 5, chapter_title: '第五章 三楔', quote: '顶梁楔整根脱出' },
    ],
    blocking: true, confirmed: true, acknowledged: false, ack_note: '', acknowledged_at: '',
    ...over,
  });
  // 完成页 harness：localStorage 记着 run_id → boot 拉 /runs/:id（含 book_audit）与 /preview → 进完成页。
  const makeCompleteHarnessT4 = async (opts = {}) => {
    const runId = opts.runId || 'run-t4-audit';
    const calls = [];
    const els = {};
    const listeners = { click: new Set(), input: new Set() };
    const state = {
      detail: {
        ok: true,
        run: {
          run_id: runId, status: opts.runStatus || 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57,
          chapters_total: 1, chapters_done: 1, updated_at: new Date().toISOString(), ...(opts.run || {}),
        },
        progress: { percent: 100, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
        usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
        latest_seq: 0, events: [], steps: [], decisions: [],
        ...(opts.storyStateSummary !== undefined ? { story_state_summary: opts.storyStateSummary } : {}),
        ...(opts.factLedgerSummary !== undefined ? { fact_ledger_summary: opts.factLedgerSummary } : {}),
        ...(opts.detailExtra || {}),
        ...(opts.bookAudit !== undefined ? { book_audit: opts.bookAudit } : {}),
      },
      preview: {
        ok: true, run_id: runId, work_id: 57, title: '测试作品', status: opts.runStatus || 'EXPORT_READY',
        chapters: opts.chapters || [{
          chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 1900, content: '正文', issues: [],
          auto_fix: null, quality_exception: '', style_exception_codes: [],
        }],
        volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
        summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 1900 },
        formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
      },
    };
    const ctx = makeCtxT4();
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null);
    ctx.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String((init && init.method) || 'GET').toUpperCase();
      let body = null;
      try { body = init && init.body ? JSON.parse(init.body) : null; } catch (_) { body = null; }
      calls.push({ method, url: u, body });
      if (u.endsWith('/work-options')) return jsonOkT4({ works: [], configs: [] });
      if (u.endsWith(`/runs/${runId}/preview`)) return jsonOkT4(state.preview);
      if (u.endsWith(`/runs/${runId}/book-audit/ack`) && method === 'POST') {
        if (opts.ackError) {
          if (opts.ackError.refreshedDetail) state.detail = opts.ackError.refreshedDetail;
          const ae = opts.ackError;
          return jsonErrT4(ae.status || 400, { error: ae.error || '确认被拒', code: ae.code, ...(ae.detail ? { detail: ae.detail } : {}) });
        }
        if (opts.ackResponse) return jsonOkT4(opts.ackResponse(body, state));
        const ba = state.detail.book_audit ? JSON.parse(JSON.stringify(state.detail.book_audit)) : null;
        const f = ba && Array.isArray(ba.findings) ? ba.findings.find((x) => String(x.id) === String(body && body.finding_id)) : null;
        if (f) {
          f.acknowledged = true;
          f.ack_note = String((body && body.note) || '').trim();
          f.acknowledged_at = '2026-12-21T07:00:00.000Z';
        }
        if (ba) {
          const bl = (ba.findings || []).filter((x) => x.blocking === true || ((x.confirmed === true || x.action === 'author_decide') && (x.severity === 'blocker' || x.severity === 'major')));
          ba.counts = {
            ...(ba.counts || {}),
            acknowledged: bl.filter((x) => x.acknowledged === true).length,
            unacknowledged_blockers: bl.filter((x) => x.acknowledged !== true).length,
          };
        }
        state.detail = { ...state.detail, book_audit: ba };
        return jsonOkT4({
          ok: true, finding_id: body && body.finding_id,
          ack_note: String((body && body.note) || '').trim(),
          acknowledged_at: '2026-12-21T07:00:00.000Z', book_audit: ba,
        });
      }
      if (u.endsWith(`/runs/${runId}/book-audit/decision`) && method === 'POST') {
        if (opts.decisionError) {
          const de = typeof opts.decisionError === 'function' ? opts.decisionError(body, state) : opts.decisionError;
          if (de) {
            if (de.refreshedDetail) state.detail = de.refreshedDetail;
            return jsonErrT4(de.status || 400, { error: de.error || '作者决定被拒', code: de.code, ...(de.detail ? { detail: de.detail } : {}) });
          }
        }
        if (opts.decisionResponse) return jsonOkT4(opts.decisionResponse(body, state));
        const ba = state.detail.book_audit ? JSON.parse(JSON.stringify(state.detail.book_audit)) : baseAuditT4({ findings: [] });
        const f = Array.isArray(ba.findings) ? ba.findings.find((x) => String(x.id) === String(body && body.finding_id)) : null;
        if (!f) return jsonErrT4(404, { error: '审读发现不存在', code: 'BOOK_AUDIT_FINDING_NOT_FOUND' });
        f.decision = {
          decision: String(body && body.decision || ''),
          ...(body && body.option_id ? { option_id: String(body.option_id) } : {}),
          note: String((body && body.note) || '').trim(),
          at: '2026-12-21T08:00:00.000Z',
        };
        state.detail = { ...state.detail, book_audit: ba };
        return jsonOkT4({ ok: true, finding_id: body && body.finding_id, decision: f.decision, book_audit: ba });
      }
      if (u.endsWith(`/runs/${runId}/book-audit/repair`) && method === 'POST') {
        if (opts.repairError) {
          const re = typeof opts.repairError === 'function' ? opts.repairError(body, state) : opts.repairError;
          if (re) {
            if (re.refreshedDetail) state.detail = re.refreshedDetail;
            if (re.refreshedPreview) state.preview = re.refreshedPreview;
            return jsonErrT4(re.status || 422, { error: re.error || '局部修订被拒', code: re.code, ...(re.detail ? { detail: re.detail } : {}) });
          }
        }
        if (body && body.plan === true) {
          if (opts.repairPlanResponse) return jsonOkT4(opts.repairPlanResponse(body, state));
          const f = state.detail.book_audit && Array.isArray(state.detail.book_audit.findings)
            ? state.detail.book_audit.findings.find((x) => String(x.id) === String(body.finding_id)) : null;
          const ev = f && Array.isArray(f.evidence) ? f.evidence.find((e) => Number(e.chapter_id) === Number(body.chapter_id)) : null;
          const spec = Array.isArray(body.patches) ? body.patches[0] : {};
          const payload = {
            schema_version: 2,
            snapshot_id: `${Number(body.chapter_id)}@sha256:preview`,
            base_hash: 'sha256:preview-base',
            patches: [{
              patch_id: `p-${body.finding_id}-1`, group_id: `g-${body.finding_id}-1`, issue_ids: [String(body.finding_id)],
              span_id: `ba-${body.finding_id}-t1`, op: spec.op === 'delete' ? 'delete' : 'replace',
              original: String(spec.original || (ev && ev.quote) || ''),
              replacement: spec.op === 'delete' ? '' : String(spec.replacement || ''),
              reason: '作者确认局部修订',
            }],
          };
          return jsonOkT4({
            ok: true, plan: true, finding_id: body.finding_id, chapter_id: body.chapter_id, payload,
            updated_text: '修订后的正文预览（尚未写库）',
            gates: { numbers: { ok: true, preserved: true }, must_keep: { ok: true }, do_not_add: { ok: true }, safety: { ok: true, verified: true } },
            before_sha256: 'before-sha-1', after_sha256: 'after-sha-1',
            receipt: { protocol_version: 2, kind: 'BOOK_AUDIT_REPAIR', stored_sha256: 'stored-sha-1' },
          });
        }
        if (opts.repairApplyResponse) return jsonOkT4(opts.repairApplyResponse(body, state));
        const ba = state.detail.book_audit ? JSON.parse(JSON.stringify(state.detail.book_audit)) : {};
        ba.status = 'stale';
        ba.summary = '局部修订后正文已变化（审读过期）';
        state.detail = { ...state.detail, book_audit: ba };
        if (opts.previewAfterRepair) state.preview = opts.previewAfterRepair;
        return jsonOkT4({
          ok: true, applied: true, finding_id: body.finding_id, chapter_id: body.chapter_id,
          updated_text: '修订后的正文', receipt: { protocol_version: 2, kind: 'BOOK_AUDIT_REPAIR', stored_sha256: 'stored-sha-1' }, book_audit: ba,
        });
      }
      if (u.endsWith(`/runs/${runId}/book-audit/reaudit`) && method === 'POST') {
        if (opts.reauditNetworkError) throw new Error(opts.reauditNetworkError);
        if (opts.reauditError) {
          const rerr = typeof opts.reauditError === 'function' ? opts.reauditError(body, state) : opts.reauditError;
          return jsonErrT4(rerr.status || 409, { error: rerr.error || '重新审读被拒', code: rerr.code, ...(rerr.detail ? { detail: rerr.detail } : {}) });
        }
        if (opts.reauditResponse) return jsonOkT4(opts.reauditResponse(body, state));
        // 异步授权：POST 立即返回（run 状态保持 EXPORT_READY，不切到 RUNNING）；完成/失败由
        // GET /runs/:id 的 events 里 book_audit_reaudit_finished 事件承载。
        const acceptedDetail = {
          ...state.detail,
          book_audit: baseAuditT4({ requested: true, status: 'stale', findings: [], summary: '重新审读已授权，等待完成' }),
        };
        state.detail = acceptedDetail;
        if (opts.reauditDoneDetail) {
          const done = JSON.parse(JSON.stringify(opts.reauditDoneDetail));
          done.events = Array.isArray(done.events) && done.events.length
            ? done.events
            : [{ seq: 9001, type: 'book_audit_reaudit_finished', payload: { outcome: 'done', code: '', authorization_decision_id: 1 } }];
          done.latest_seq = Math.max(Number(done.latest_seq) || 0, ...done.events.map((e) => Number(e.seq) || 0));
          state.reauditPending = done;
        }
        return jsonOkT4({ ok: true, reaudit_authorized: true, reaudit_started: true, engine_reaudit: true, async: true, run: acceptedDetail.run, book_audit: acceptedDetail.book_audit });
      }
      if (u.endsWith(`/runs/${runId}/fact-ledger/decide`) && method === 'POST') {
        const list = Array.isArray(state.detail.fact_ledger_pending) ? state.detail.fact_ledger_pending : [];
        const idx = list.findIndex((e) => e && e.id === body.entry_id && Number(e.chapter_id) === Number(body.chapter_id) && String((e.evidence && e.evidence.quote) || '') === String(body.evidence_quote || ''));
        if (idx < 0) return jsonErrT4(404, { error: '事实账本条目不存在', code: 'FACT_LEDGER_ENTRY_NOT_FOUND' });
        if (body.action !== 'confirm' && body.action !== 'reject') return jsonErrT4(404, { error: '未知动作', code: 'FACT_LEDGER_ACTION_INVALID' });
        const pending = list.filter((_, i) => i !== idx);
        state.detail = {
          ...state.detail,
          fact_ledger_pending: pending,
          fact_ledger_live: { ...(state.detail.fact_ledger_live || {}), pending_author: pending.length },
        };
        return jsonOkT4({ ok: true, action: body.action, status: body.action === 'confirm' ? 'effective' : 'superseded', counts: state.detail.fact_ledger_live });
      }
      if (u.endsWith(`/runs/${runId}/export`) && method === 'POST') {
        if (opts.exportError) {
          const ee = typeof opts.exportError === 'function' ? opts.exportError(body, state) : opts.exportError;
          if (ee) {
            if (ee.refreshedAudit) state.detail = { ...state.detail, book_audit: ee.refreshedAudit };
            if (ee.refreshedDetail) state.detail = ee.refreshedDetail;
            return jsonErrT4(ee.status || 409, { error: ee.error || '导出被拒', code: ee.code, ...(ee.detail ? { detail: ee.detail } : {}) });
          }
        }
        if (opts.exportSuccess && typeof opts.exportSuccess === 'function') return jsonOkT4(opts.exportSuccess(body, state));
        return jsonOkT4(opts.exportSuccess || { ok: true, formats: [{ format: 'md', path: 'C:/tmp/book.md', sha256: 'abc', bytes: 10 }] });
      }
      if (u.endsWith(`/runs/${runId}`) && method === 'GET') {
        if (state.reauditPending) {
          state.detail = state.reauditPending;
          state.reauditPending = null;
          return jsonOkT4(state.detail);
        }
        return jsonOkT4(state.detail);
      }
      return jsonOkT4({});
    };
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (listeners[type]) listeners[type].add(fn); },
      removeEventListener: (type, fn) => { if (listeners[type]) listeners[type].delete(fn); },
      querySelector: (sel) => els[sel] || null,
      querySelectorAll: (sel) => (sel === '.ocbv-format' ? [{ value: 'md', checked: true }, { value: 'txt', checked: true }] : []),
    };
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const clickAction = async (action, data = {}) => {
      for (const fn of listeners.click) {
        await fn({ target: { closest: () => ({ getAttribute: (a) => (a === 'data-ocbv' ? action : null), dataset: data }) } });
      }
    };
    const fireInput = (el) => { for (const fn of listeners.input) fn({ target: el }); };
    const destroy = () => { try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ } };
    return { ctx, root, view, state, els, calls, clickAction, fireInput, destroy, runId };
  };
  const automationWizardT4 = (automation = {}) => ({
    wizard_id: 'wiz-t4-audit', mode: 'new', current_step: 'automation',
    budget_cap_cny: 2, hard_cap_cny: 100,
    data: { style: { auto_repair: true }, automation: { budget_cny: 2, max_repairs_per_chapter: 2, api_call_limit: 120, ...automation } },
  });
  const makeWizardHarnessT4 = async (wizard) => {
    const calls = [];
    const els = {};
    const listeners = { click: new Set(), input: new Set() };
    const state = { wizard };
    const ctx = makeCtxT4();
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_wizard_id' ? wizard.wizard_id : null);
    ctx.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String((init && init.method) || 'GET').toUpperCase();
      let body = null;
      try { body = init && init.body ? JSON.parse(init.body) : null; } catch (_) { body = null; }
      calls.push({ method, url: u, body });
      if (u.endsWith('/work-options')) return jsonOkT4({ works: [], configs: [] });
      if (u.endsWith(`/wizard/${wizard.wizard_id}/step`) && method === 'POST') {
        return jsonOkT4({ ok: true, wizard: { ...state.wizard, data: { ...(state.wizard.data || {}), [body.step]: body.data } }, warnings: [] });
      }
      if (u.endsWith(`/wizard/${wizard.wizard_id}/estimate`) && method === 'POST') {
        return jsonOkT4({
          ok: true,
          estimate: {
            consent_hash: 'h', status: 'known', chapters: 1,
            calls: { p50: 2, p90: 2, max: 2 },
            tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
            cost_micros: {}, cost_cny: {},
            price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
            warnings: [], uncertainty: [],
          },
          consent: { hash: 'h' }, warnings: [], placeholder_chapters: null, pre_run_usage: null,
        });
      }
      if (u.endsWith(`/wizard/${wizard.wizard_id}`) && method === 'GET') return jsonOkT4({ ok: true, wizard: state.wizard });
      return jsonOkT4({});
    };
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (listeners[type]) listeners[type].add(fn); },
      removeEventListener: (type, fn) => { if (listeners[type]) listeners[type].delete(fn); },
      querySelector: (sel) => els[sel] || null,
      querySelectorAll: () => [],
    };
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const clickAction = async (action, data = {}) => {
      for (const fn of listeners.click) {
        await fn({ target: { closest: () => ({ getAttribute: (a) => (a === 'data-ocbv' ? action : null), dataset: data }) } });
      }
    };
    const destroy = () => { try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ } };
    return { ctx, root, view, state, els, calls, clickAction, destroy };
  };

  // ① not_requested（含旧运行没有 book_audit 字段）：未启用，不出现「通过」误导
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }) });
    const card = auditCardT4(h.root.innerHTML);
    const legacy = await makeCompleteHarnessT4({});
    const legacyCard = auditCardT4(legacy.root.innerHTML);
    check('T4-UI-01 未启用态（not_requested 及旧运行无 book_audit）：显示「未启用」与未检查说明，不出现「通过」误导',
      card.includes('id="ocbv-book-audit"')
        && /id="ocbv-book-audit-status">未启用</.test(card)
        && card.includes('未启用整书一致性审读')
        && card.includes('未启用不阻断导出')
        && card.includes('未启用不等于已检查')
        && !card.includes('通过')
        && legacyCard.includes('未启用整书一致性审读')
        && !legacyCard.includes('通过')
        && legacy.root.innerHTML.includes('成书完成摘要'),
      card.slice(0, 360));
    h.destroy(); legacy.destroy();
  }

  // ② done 且 0 条阻断：只说「未发现需阻断的跨章冲突」，不夸大成全文没问题
  {
    const tipOnly = {
      id: 'BA-9', severity: 'minor', confidence: 'hypothesis', topic: '称谓混用', summary: '纸签与时辰印口径混用', why: '可能有意，只作提示',
      evidence: [
        { chapter_id: 501, chapter_index: 4, chapter_title: '第四章 粮道', quote: '三枚时辰印' },
        { chapter_id: 506, chapter_index: 6, chapter_title: '第六章 欠几枚', quote: '子时纸签当印' },
      ],
      blocking: false, confirmed: false, acknowledged: false, ack_note: '', acknowledged_at: '',
    };
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [tipOnly] }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-02 完成态（done）无阻断：显示「未发现需阻断的跨章冲突」+ 不保证召回，绝不写「通过」',
      /id="ocbv-book-audit-status">完成</.test(card)
        && card.includes('未发现需阻断的跨章冲突')
        && card.includes('不保证召回全部问题')
        && card.includes('不能当作对全文的全面检查')
        && !card.includes('通过')
        && !card.includes('审读通过')
        && !card.includes('全部通过'),
      card.slice(0, 420));
    h.destroy();
  }

  // ③ failed：如实告警、不显示通过、无可确认按钮
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ status: 'failed', findings: [], summary: 'MODEL_CALL_FAILED', requested: true }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-03 失败态（failed）：如实显示「失败」与不阻断但记录说明，不出现「通过」误导，无可确认按钮',
      /class="ocbv-status bad" id="ocbv-book-audit-status">失败</.test(card)
        && card.includes('审读失败')
        && card.includes('不要把失败当作已检查')
        && card.includes('不阻断导出')
        && card.includes('会如实记录在导出清单里')
        && !card.includes('通过')
        && !card.includes('data-ocbv="ack-finding"'),
      card.slice(0, 380));
    h.destroy();
  }

  // ④ skipped：含 60000 字符 TOO_LARGE 语义
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ status: 'skipped', findings: [], summary: 'TOO_LARGE：正文 61234 字符超过 60000 上限，未调用模型', requested: true }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-04 跳过态（skipped）：如实显示「跳过」、60000 字符上限 TOO_LARGE 与不截断不调用，不出现「通过」误导',
      /class="ocbv-status warn" id="ocbv-book-audit-status">跳过</.test(card)
        && card.includes('审读被跳过')
        && card.includes('60000')
        && card.includes('TOO_LARGE')
        && card.includes('超限不截断')
        && card.includes('不要把跳过当作已检查')
        && !card.includes('data-ocbv="ack-finding"')
        && !card.includes('通过'),
      card.slice(0, 380));
    h.destroy();
  }

  // ⑤ stale：过期 + 导出会被拒 EXPORT_BOOK_AUDIT_STALE；旧发现只读、不可确认
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ status: 'stale', findings: [blockingFindingT4()], summary: '审读完成后正文又被改动' }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-05 过期态（stale）：如实显示「过期」、导出会被拒（正文被改先 EXPORT_HASH_MISMATCH / 章节集合变化 EXPORT_BOOK_AUDIT_STALE）；旧发现只读不可确认，不出现「通过」',
      /class="ocbv-status bad" id="ocbv-book-audit-status">过期</.test(card)
        && card.includes('审读已过期')
        && card.includes('导出会被拒')
        && card.includes('EXPORT_HASH_MISMATCH')
        && card.includes('EXPORT_BOOK_AUDIT_STALE')
        && card.includes('正文被改动时先触发 EXPORT_HASH_MISMATCH')
        && card.includes('已提交章节集合变化时触发 EXPORT_BOOK_AUDIT_STALE')
        && card.includes('旧发现仅供回看，不能用于确认')
        && card.includes('已失效')
        && !card.includes('data-ocbv="ack-finding"')
        && !card.includes('通过'),
      card.slice(0, 480));
    h.destroy();
  }

  // ⑥ 阻断项：两侧章节引文 + why + 理由输入 + 按钮；动态文本全部 esc 转义
  {
    const b1 = blockingFindingT4({
      topic: '三楔<strong>账错位</strong>',
      why: '同一根楔子不可能既被带走<又>仍嵌在顶梁上',
    });
    const tip = {
      id: 'BA-2', severity: 'minor', confidence: 'confirmed', topic: '称谓混用', summary: '纸签与时辰印口径混用', why: '可能有意，只作提示',
      evidence: [
        { chapter_id: 506, chapter_index: 6, chapter_title: '第六章 欠几枚', quote: '子时纸签当印' },
        { chapter_id: 509, chapter_index: 9, chapter_title: '第九章 清点', quote: '欠两枚' },
      ],
      blocking: false, confirmed: true, acknowledged: false, ack_note: '', acknowledged_at: '',
    };
    const hyp = {
      id: 'BA-3', severity: 'major', confidence: 'hypothesis', topic: '六至八章叠压', summary: '六至八章像两版叠压', why: '若是两稿应合并',
      evidence: [
        { chapter_id: 506, chapter_index: 6, chapter_title: '第六章 欠几枚', quote: '你欠几枚' },
        { chapter_id: 508, chapter_index: 8, chapter_title: '第八章 再入粮道', quote: '你欠几枚' },
      ],
      blocking: false, confirmed: false, acknowledged: false, ack_note: '', acknowledged_at: '',
    };
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b1, tip, hyp] }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-06 阻断项逐条显示：id/严重度/why/两侧章节题名与引文 + 理由输入与「作者已知并保留」按钮；动态文本全部转义',
      card.includes('id="ocbv-audit-finding-BA-1"')
        && card.includes('<code>BA-1</code>')
        && card.includes('三楔&lt;strong&gt;账错位&lt;/strong&gt;')
        && !card.includes('<strong>账错位</strong>')
        && card.includes('同一根楔子不可能既被带走&lt;又&gt;仍嵌在顶梁上')
        && card.includes('第 4 章 · 第四章 粮道')
        && card.includes('底下、侧面、顶梁各一根')
        && card.includes('第 5 章 · 第五章 三楔')
        && card.includes('顶梁楔整根脱出')
        && card.includes('id="ocbv-audit-note-BA-1"')
        && card.includes('data-audit-note="BA-1"')
        && card.includes('data-ocbv="ack-finding"')
        && card.includes('data-finding-id="BA-1"')
        && card.includes('作者已知并保留')
        && card.includes('2–500 字')
        && card.includes('有 1 条阻断项尚未由作者确认')
        && card.includes('EXPORT_AUTHOR_DECISION_REQUIRED'),
      card.slice(card.indexOf('id="ocbv-audit-finding-BA-1"'), card.indexOf('id="ocbv-audit-finding-BA-1"') + 900));
    const hint = /<div class="ocbv-notice bad" id="ocbv-export-audit-hint">([\s\S]*?)<\/div>/.exec(h.root.innerHTML);
    check('T4-UI-07 非阻断提示级（minor / hypothesis）集中在「提示级发现」下、不逐个给确认按钮；导出区提示的是真正未确认的阻断项',
      card.includes('id="ocbv-audit-advisory"')
        && card.includes('提示级发现（2 条，不阻断导出）')
        && card.includes('不阻断导出，无需逐条确认')
        && card.includes('<code>BA-2</code>') && card.includes('<code>BA-3</code>')
        && card.includes('六至八章像两版叠压')
        && !card.includes('data-finding-id="BA-2"')
        && !card.includes('data-finding-id="BA-3"')
        && !!hint && hint[1].includes('还有 1 条整书审读阻断项'),
      card.slice(card.indexOf('id="ocbv-audit-advisory"'), card.indexOf('id="ocbv-audit-advisory"') + 360));
    h.destroy();
    // 只有非阻断提示（0 条阻断）时：导出区没有任何「将被拒」提示，导出按钮保持可用（不挡导出）
    const h2 = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [tip, hyp] }) });
    const card2 = auditCardT4(h2.root.innerHTML);
    const exp2 = exportCardT4(h2.root.innerHTML);
    check('T4-UI-08 只有提示级发现（0 条阻断）时：不出现阻断提示，导出按钮保持可用（不挡导出）',
      card2.includes('提示级发现（2 条，不阻断导出）')
        && card2.includes('未发现需阻断的跨章冲突')
        && !h2.root.innerHTML.includes('id="ocbv-export-audit-hint"')
        && !h2.root.innerHTML.includes('EXPORT_AUTHOR_DECISION_REQUIRED')
        && /data-ocbv="export"(?![^>]*disabled)/.test(exp2)
        && !/disabled[^>]*data-ocbv="export"/.test(exp2),
      exp2.slice(0, 520));
    h2.destroy();
  }

  // ⑦ dropped_count / truncated 如实提示
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [blockingFindingT4()], dropped_count: 3, truncated: true }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-09 剔除与截断如实提示：剔除 N 条不合格候选发现（证据不足/引文未逐字命中/跨范围章节） / 发现超上限被截断',
      card.includes('已剔除 3 条不合格候选发现')
        && card.includes('证据不足、引文未逐字命中或跨范围章节')
        && !card.includes('不合格证据')
        && card.includes('发现超上限被截断')
        && card.includes('只列出前 1 条'),
      card.slice(0, 520));
    h.destroy();
  }

  // ⑧ 理由门槛：空理由 / 1 字 / 501 字都不发请求、不标记已确认
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }) });
    const ackPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/runs/${h.runId}/book-audit/ack`));
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '   ' };
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    const noticeEmpty = topNoticeT4(h.root.innerHTML);
    check('T4-UI-10 空理由拒绝：不发 ack 请求、不标记已确认、给出 2–500 字提示',
      ackPosts().length === 0
        && h.view._state.detail.book_audit.findings[0].acknowledged === false
        && h.view._state.detail.book_audit.counts.acknowledged === 0
        && noticeEmpty.includes('2–500 字')
        && noticeEmpty.includes('不会提交确认'),
      JSON.stringify({ posts: ackPosts().length, notice: noticeEmpty.slice(0, 160), acked: h.view._state.detail.book_audit.findings[0].acknowledged }));
    h.els['#ocbv-audit-note-BA-1'].value = '好';
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    check('T4-UI-11 理由不足 2 字（去首尾空白后 1 字）不提交：不发请求并提示门槛',
      ackPosts().length === 0
        && h.view._state.detail.book_audit.findings[0].acknowledged === false
        && topNoticeT4(h.root.innerHTML).includes('不足 2 字'),
      JSON.stringify({ posts: ackPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.els['#ocbv-audit-note-BA-1'].value = '字'.repeat(501);
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    check('T4-UI-12 理由超过 500 字不提交：不发请求并提示过长（当前 501 字）',
      ackPosts().length === 0
        && h.view._state.detail.book_audit.findings[0].acknowledged === false
        && topNoticeT4(h.root.innerHTML).includes('过长')
        && topNoticeT4(h.root.innerHTML).includes('501 字'),
      JSON.stringify({ posts: ackPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.destroy();
  }

  // ⑨ 理由 ≥2 字：提交 ack（trim 后 note）、用返回的 book_audit 刷新 UI、已确认禁重复提交
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }) });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '  作者决定保留原有三楔设定  ' };
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    const ackPosts = h.calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/runs/${h.runId}/book-audit/ack`));
    const card = auditCardT4(h.root.innerHTML);
    const notice = topNoticeT4(h.root.innerHTML);
    const after = h.view._state.detail.book_audit;
    check('T4-UI-13 理由 ≥2 字：POST /runs/:id/book-audit/ack（finding_id + trim 后 note），用返回 book_audit 刷新并显示已确认理由/时间',
      ackPosts.length === 1
        && ackPosts[0].body.finding_id === 'BA-1'
        && ackPosts[0].body.note === '作者决定保留原有三楔设定'
        && after.findings[0].acknowledged === true
        && after.findings[0].ack_note === '作者决定保留原有三楔设定'
        && after.counts.acknowledged === 1
        && after.counts.unacknowledged_blockers === 0
        && card.includes('已确认（作者已知并保留）')
        && card.includes('作者决定保留原有三楔设定')
        && card.includes('确认时间 2026-12-21T07:00:00.000Z')
        && card.includes('1 条阻断项已全部由作者确认')
        && card.includes('class="ocbv-check-row ok"')
        && notice.includes('已记录「作者已知并保留」'),
      JSON.stringify({ posts: ackPosts.map((c) => c.body), notice: notice.slice(0, 140), acked: after.findings[0].acknowledged }));
    check('T4-UI-14 已确认项显示已确认理由/时间并禁用重复提交（按钮 disabled、输入框移除、导出区不再提示将被拒）',
      !card.includes('id="ocbv-audit-note-BA-1"')
        && /<button[^>]*data-ocbv="ack-finding"[^>]*data-finding-id="BA-1"[^>]*disabled/.test(card)
        && !/<button[^>]*data-ocbv="ack-finding"[^>]*data-finding-id="BA-1"(?![^>]*disabled)/.test(card)
        && !h.root.innerHTML.includes('id="ocbv-export-audit-hint"'),
      card.slice(card.indexOf('id="ocbv-audit-finding-BA-1"'), card.indexOf('id="ocbv-audit-finding-BA-1"') + 700));
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    check('T4-UI-15 已确认的发现再次触发确认：不重复 POST，提示已确认过',
      ackPosts.length === 1
        && h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/book-audit/ack')).length === 1
        && topNoticeT4(h.root.innerHTML).includes('已确认过'),
      JSON.stringify({ posts: h.calls.filter((c) => c.method === 'POST').map((c) => c.url), notice: topNoticeT4(h.root.innerHTML).slice(0, 140) }));
    h.destroy();
  }

  // ⑩ ack 失败：400 保留草稿并展示 code；409 BOOK_AUDIT_STALE 刷新为「过期」
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }),
      ackError: { status: 400, code: 'BOOK_AUDIT_NOTE_INVALID', error: '理由去首尾空白后需 2–500 字' },
    });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '作者坚持保留三楔账设定' };
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    const notice = topNoticeT4(h.root.innerHTML);
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-16 ack 被拒（BOOK_AUDIT_NOTE_INVALID）：展示服务端错误与 code，不标记已确认，理由草稿保留在重渲染后的输入框',
      notice.includes('BOOK_AUDIT_NOTE_INVALID')
        && notice.includes('理由草稿已保留')
        && h.view._state.detail.book_audit.findings[0].acknowledged === false
        && card.includes('id="ocbv-audit-note-BA-1"')
        && card.includes('>作者坚持保留三楔账设定</textarea>'),
      JSON.stringify({ notice: notice.slice(0, 200), hasDraft: card.includes('作者坚持保留三楔账设定') }));
    h.destroy();
  }
  {
    const runId = 'run-t4-ack-stale';
    const staleAudit = baseAuditT4({ status: 'stale', findings: [blockingFindingT4()], summary: '审读完成后正文又被改动' });
    const staleDetail = {
      ok: true,
      run: { run_id: runId, status: 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57, chapters_total: 1, chapters_done: 1, updated_at: new Date().toISOString() },
      progress: { percent: 100, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
      usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
      latest_seq: 0, events: [], steps: [], decisions: [], book_audit: staleAudit,
    };
    const h = await makeCompleteHarnessT4({
      runId,
      bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }),
      ackError: { status: 409, code: 'BOOK_AUDIT_STALE', error: '整书审读已过期：正文在审读后被改动', refreshedDetail: staleDetail },
    });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '作者坚持保留三楔账设定' };
    await h.clickAction('ack-finding', { findingId: 'BA-1' });
    const notice = topNoticeT4(h.root.innerHTML);
    const card = auditCardT4(h.root.innerHTML);
    const getDetailCalls = h.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/runs/${runId}`)).length;
    check('T4-UI-17 ack 遇到 BOOK_AUDIT_STALE：展示 code、重新拉取详情并如实显示「过期」，不标记已确认',
      notice.includes('BOOK_AUDIT_STALE')
        && !!h.view._state.error && h.view._state.error.code === 'BOOK_AUDIT_STALE'
        && getDetailCalls >= 2
        && h.view._state.detail.book_audit.status === 'stale'
        && /id="ocbv-book-audit-status">过期</.test(card)
        && h.view._state.detail.book_audit.findings[0].acknowledged === false
        && !card.includes('data-ocbv="ack-finding"'),
      JSON.stringify({ notice: notice.slice(0, 180), getDetailCalls, status: h.view._state.detail.book_audit.status }));
    h.destroy();
  }

  // ⑪ 导出 409 EXPORT_AUTHOR_DECISION_REQUIRED：剩余阻断数 + detail.findings 摘要 + 指向审读区
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }),
      exportError: {
        status: 409,
        code: 'EXPORT_AUTHOR_DECISION_REQUIRED',
        error: '导出前门禁未通过：还有阻断项待作者确认',
        detail: {
          findings: [
            { id: 'BA-1', severity: 'blocker', summary: '第五章拔出的顶梁楔在第七、八章又被写成未动的第三根', why: '同一根楔子不可能既被带走又仍嵌在顶梁上', evidence: [{ chapter_id: 505, chapter_index: 5, chapter_title: '第五章 三楔', quote: '顶梁楔整根脱出' }] },
            { id: 'BA-4', severity: 'major', summary: '第三间办公室与粮道拓扑相冲', why: '同一扇门不可能同时通向两处', evidence: [{ chapter_id: 506, chapter_index: 6, chapter_title: '第六章 欠几枚', quote: '侧身挤出来' }] },
          ],
          counts: { blocker: 1, major: 1, minor: 0, total: 2, blocking: 2, acknowledged: 0, unacknowledged_blockers: 2 },
        },
      },
    });
    await h.clickAction('export');
    const notice = topNoticeT4(h.root.innerHTML);
    check('T4-UI-18 导出 409 EXPORT_AUTHOR_DECISION_REQUIRED：提示剩余阻断数 + detail.findings 摘要 + 指向审读区（不吞成通用错误）',
      h.calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/runs/${h.runId}/export`)).length === 1
        && notice.includes('EXPORT_AUTHOR_DECISION_REQUIRED')
        && notice.includes('还有 2 条整书审读阻断项待作者确认')
        && notice.includes('BA-1（blocker）：第五章拔出的顶梁楔在第七、八章又被写成未动的第三根')
        && notice.includes('BA-4（major）：第三间办公室与粮道拓扑相冲')
        && h.root.innerHTML.includes('查看整书一致性审读区')
        && /data-ocbv="goto-audit"/.test(h.root.innerHTML)
        && !!h.view._state.error && h.view._state.error.code === 'EXPORT_AUTHOR_DECISION_REQUIRED'
        && h.view._state.screen === 'complete',
      JSON.stringify({ notice: notice.slice(0, 280), screen: h.view._state.screen, err: h.view._state.error }));
    await h.clickAction('goto-audit');
    check('T4-UI-19 导出 409 提示的「查看审读区」按钮可点（goto-audit 不抛错、停留在完成页）',
      h.view._state.screen === 'complete' && h.view._state.error.code === 'EXPORT_AUTHOR_DECISION_REQUIRED',
      h.view._state.screen);
    h.destroy();
  }

  // ⑫ 导出 409 EXPORT_BOOK_AUDIT_STALE：提示过期，刷新后审读区如实显示「过期」
  {
    const runId = 'run-t4-export-stale';
    const staleAudit = baseAuditT4({ status: 'stale', findings: [blockingFindingT4()], summary: '审读完成后正文又被改动' });
    const h = await makeCompleteHarnessT4({
      runId,
      bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }),
      exportError: {
        status: 409,
        code: 'EXPORT_BOOK_AUDIT_STALE',
        error: '整书审读已过期：正文在审读后被改动，哈希不符',
        refreshedAudit: staleAudit,
      },
    });
    await h.clickAction('export');
    const notice = topNoticeT4(h.root.innerHTML);
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-20 导出 409 EXPORT_BOOK_AUDIT_STALE：提示审读已过期（内容哈希不符）与 code、区分先命中 EXPORT_HASH_MISMATCH，刷新后审读区如实显示「过期」，不出现「通过」',
      h.calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/runs/${runId}/export`)).length === 1
        && notice.includes('EXPORT_BOOK_AUDIT_STALE')
        && notice.includes('整书审读已过期')
        && notice.includes('内容哈希不符')
        && notice.includes('EXPORT_HASH_MISMATCH')
        && !!h.view._state.error && h.view._state.error.code === 'EXPORT_BOOK_AUDIT_STALE'
        && /id="ocbv-book-audit-status">过期</.test(card)
        && card.includes('导出会被拒')
        && card.includes('EXPORT_HASH_MISMATCH')
        && card.includes('EXPORT_BOOK_AUDIT_STALE')
        && !card.includes('通过'),
      JSON.stringify({ notice: notice.slice(0, 220), status: h.view._state.detail.book_audit.status }));
    h.destroy();
  }

  // ⑬ 导出区说明：含整书审读阻断确认 + 失败/跳过/未启用不阻断但如实记录
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [blockingFindingT4()] }) });
    const exp = exportCardT4(h.root.innerHTML);
    check('T4-UI-21 导出区说明更新：导出前检查含「整书审读阻断项是否已由作者逐条确认（作者已知并保留）」，并说明失败/跳过/未启用不阻断但如实记录在清单',
      exp.includes('导出前会检查：只含已提交章节、逐章 hash、密钥扫描、连续性硬冲突、整书审读阻断项是否已由作者逐条确认（作者已知并保留）')
        && exp.includes('整书审读失败 / 跳过 / 未启用不阻断导出，但会如实记录在导出清单里')
        && exp.includes('id="ocbv-export-audit-hint"')
        && exp.includes('还有 1 条整书审读阻断项未由作者确认')
        && /data-ocbv="export"/.test(exp),
      exp.slice(0, 520));
    h.destroy();
  }

  // ⑭ 向导开关：默认关、说明含固定短语、显式布尔提交（勾选 true / 取消 false，取消能清掉已存的 true）
  {
    const h = await makeWizardHarnessT4(automationWizardT4());
    const html = h.root.innerHTML;
    check('T4-UI-22 向导开关默认关：automation 步骤有「整书一致性审读（完成后多一次调用，只报告不自动改文）」复选框且未勾选',
      html.includes('id="ocbv-auto-book-audit"')
        && !/id="ocbv-auto-book-audit"[^>]*checked/.test(html)
        && html.includes('整书一致性审读（完成后多一次调用，只报告不自动改文）')
        && html.includes('完成后多一次调用，只报告不自动改文，也不替作者选正典'),
      html.slice(Math.max(0, html.indexOf('ocbv-auto-book-audit') - 160), html.indexOf('ocbv-auto-book-audit') + 240));
    h.destroy();
  }
  {
    const h = await makeWizardHarnessT4(automationWizardT4({ book_audit_enabled: true }));
    const html = h.root.innerHTML;
    check('T4-UI-23 向导回显：已保存 book_audit_enabled:true 时复选框为勾选状态',
      /id="ocbv-auto-book-audit"[^>]*checked/.test(html),
      html.slice(Math.max(0, html.indexOf('ocbv-auto-book-audit') - 120), html.indexOf('ocbv-auto-book-audit') + 140));
    h.destroy();
  }
  {
    const h = await makeWizardHarnessT4(automationWizardT4());
    h.els['#ocbv-auto-book-audit'] = { id: 'ocbv-auto-book-audit', checked: false };
    await h.clickAction('next-step');
    const stepPost = h.calls.find((c) => c.method === 'POST' && c.url.endsWith('/step'));
    const automation = stepPost && stepPost.body && stepPost.body.data ? stepPost.body.data : null;
    check('T4-UI-24 向导不勾选：保存 automation 显式提交 book_audit_enabled:false（不提交 true），可覆盖清掉已存的 true',
      !!stepPost
        && stepPost.body.step === 'automation'
        && automation !== null
        && Object.prototype.hasOwnProperty.call(automation, 'book_audit_enabled')
        && automation.book_audit_enabled === false
        && JSON.stringify(automation).includes('"book_audit_enabled":false')
        && !JSON.stringify(automation).includes('"book_audit_enabled":true')
        && Object.prototype.hasOwnProperty.call(automation, 'generate_empty_chapters')
        && automation.budget_cny === 2,
      JSON.stringify(stepPost && stepPost.body && { step: stepPost.body.step, ba: stepPost.body.data && stepPost.body.data.book_audit_enabled, keys: Object.keys((stepPost.body.data) || {}) }));
    h.destroy();
  }
  {
    const h = await makeWizardHarnessT4(automationWizardT4());
    h.els['#ocbv-auto-book-audit'] = { id: 'ocbv-auto-book-audit', checked: true };
    await h.clickAction('next-step');
    const stepPost = h.calls.find((c) => c.method === 'POST' && c.url.endsWith('/step'));
    const automation = stepPost && stepPost.body && stepPost.body.data ? stepPost.body.data : null;
    check('T4-UI-25 向导勾选：保存 automation 时提交 book_audit_enabled:true（布尔 true，不是 false/字符串）',
      !!stepPost
        && automation !== null
        && automation.book_audit_enabled === true
        && JSON.stringify(automation).includes('"book_audit_enabled":true'),
      JSON.stringify(stepPost && stepPost.body && { step: stepPost.body.step, ba: stepPost.body.data && stepPost.body.data.book_audit_enabled }));
    h.destroy();
  }
  {
    const wiz = {
      wizard_id: 'wiz-t4-confirm', mode: 'new', current_step: 'confirm',
      data: { automation: { budget_cny: 2, book_audit_enabled: true } },
      estimate: {
        consent_hash: 'h', status: 'known', chapters: 1,
        calls: { p50: 2, p90: 2, max: 2 },
        tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
        cost_micros: {}, cost_cny: {},
        price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
        warnings: [], uncertainty: [],
      },
    };
    const h = await makeWizardHarnessT4(wiz);
    const html = h.root.innerHTML;
    check('T4-UI-26 确认页提示：开启整书审读时说明估算已含完成后额外 1 次调用（只报告不自动改文）',
      html.includes('已开启整书一致性审读：本次估算已含完成后额外 1 次调用')
        && html.includes('只报告不自动改文')
        && html.includes('作者已知并保留'),
      html.slice(Math.max(0, html.indexOf('已开启整书一致性审读') - 40), html.indexOf('已开启整书一致性审读') + 160));
    h.destroy();
  }

  // ⑮ D1（reviewer T6 major）：运行实时完成（SSE export_ready）必须刷新 run 详情再进完成页。
  // book_audit 只在 GET /runs/:id 里，/preview 不含它；旧实现直接 loadPreview 会让完成页审读区
  // 停在 RUNNING 时的 skipped/failed/not_requested，阻断项引文、理由输入、确认按钮与导出提示全不出现。
  const makeLiveHarnessT4 = async (opts = {}) => {
    const runId = opts.runId || 'run-t4-live';
    const calls = [];
    const sse = [];
    const els = {};
    const listeners = { click: new Set(), input: new Set() };
    let detailGets = 0;
    const runningAudit = opts.runningAudit !== undefined
      ? opts.runningAudit
      : baseAuditT4({ status: 'skipped', findings: [], summary: '运行中尚未执行审读', requested: true });
    const doneAudit = opts.doneAudit || baseAuditT4({ findings: [blockingFindingT4()] });
    const state = {
      running: true,
      detail: () => (state.running
        ? {
          ok: true,
          run: { run_id: runId, status: 'RUNNING', stage: 'BOOK_AUDIT', work_id: 57, chapters_total: 1, chapters_done: 1, current_chapter_id: 501, updated_at: new Date().toISOString() },
          progress: { percent: 97, chapters_done: 1, chapters_total: 1, current_step: '整书审读', cost: {} },
          usage: {}, can: { pause: true, resume: false, cancel: true, retry: false },
          latest_seq: 500, events: [], steps: [], decisions: [],
          ...(opts.detailExtra || {}),
          ...(runningAudit ? { book_audit: runningAudit } : {}),
        }
        : {
          ok: true,
          run: { run_id: runId, status: 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57, chapters_total: 1, chapters_done: 1, current_chapter_id: 501, updated_at: new Date().toISOString() },
          progress: { percent: 100, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
          usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
          latest_seq: 501, events: [], steps: [], decisions: [],
          ...(opts.detailExtra || {}),
          book_audit: doneAudit,
        }),
      preview: {
        ok: true, run_id: runId, work_id: 57, title: '测试作品', status: 'EXPORT_READY',
        chapters: [{
          chapter_id: 521, index: 1, title: '第 1 章', status: 'COMMITTED', is_formal: true, chars: 1900, content: '正文', issues: [],
          auto_fix: null, quality_exception: '', style_exception_codes: [],
        }],
        volumes: [{ volume_id: 1, title: '卷一', chapters: [521] }],
        summary: { chapters_total: 1, committed: 1, draft_only: 0, skipped: 0, pending: 0, chars: 1900 },
        formal_notice: '只有 status=COMMITTED 的章节是正式交付内容。',
      },
    };
    const ctx = makeCtxT4();
    class FakeEventSourceT4 {
      constructor(url) { this.url = url; this.closed = false; sse.push(this); }
      close() { this.closed = true; }
    }
    ctx.EventSource = FakeEventSourceT4;
    ctx.localStorage.getItem = (key) => (key === 'ns_ocb_run_id' ? runId : null);
    ctx.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String((init && init.method) || 'GET').toUpperCase();
      calls.push({ method, url: u });
      if (u.endsWith('/work-options')) return jsonOkT4({ works: [], configs: [] });
      if (u.endsWith(`/runs/${runId}/preview`)) return jsonOkT4(state.preview);
      if (u.endsWith(`/runs/${runId}`) && method === 'GET') {
        detailGets += 1;
        if (opts.failDetailAfterBoot && detailGets >= 2) return jsonErrT4(503, { error: '服务暂时不可用（详情刷新失败）' });
        return jsonOkT4(state.detail());
      }
      return jsonOkT4({});
    };
    const root = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (listeners[type]) listeners[type].add(fn); },
      removeEventListener: (type, fn) => { if (listeners[type]) listeners[type].delete(fn); },
      querySelector: (sel) => els[sel] || null,
      querySelectorAll: () => [],
    };
    const view = ctx.OneClickBookView;
    view.render(root, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const clickAction = async (action, data = {}) => {
      for (const fn of listeners.click) {
        await fn({ target: { closest: () => ({ getAttribute: (a) => (a === 'data-ocbv' ? action : null), dataset: data }) } });
      }
    };
    const destroy = () => { try { view.destroy(); } catch { /* 桩里没有可清理的定时器 */ } };
    return { ctx, root, view, state, calls, sse, clickAction, destroy, runId };
  };

  // ⑮-1 RUNNING（book_audit=skipped）→ 注入 SSE export_ready 帧 → 必须重新 GET /runs/:id 再进完成页
  {
    const h = await makeLiveHarnessT4();
    const bootDetail = h.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`)).length;
    check('T4-UI-27 D1 前置：RUNNING 启动进入运行页并建立 SSE，此时 S.detail.book_audit 还是运行中的 skipped',
      h.view._state.screen === 'run'
        && h.sse.length === 1
        && bootDetail === 1
        && !!h.view._state.detail.book_audit
        && h.view._state.detail.book_audit.status === 'skipped'
        && auditCardT4(h.root.innerHTML) === '',
      JSON.stringify({ screen: h.view._state.screen, sse: h.sse.length, detail: bootDetail, status: h.view._state.detail.book_audit && h.view._state.detail.book_audit.status }));
    // 服务端刚完成（RUNNING → EXPORT_READY），前端 S.detail 仍停在上一次 RUNNING 轮询的旧值
    h.state.running = false;
    const beforeIdx = h.calls.length;
    h.sse[0].onmessage({ data: JSON.stringify({ seq: 501, type: 'export_ready', status: 'EXPORT_READY', stage: 'EXPORT_READY', message: '运行完成：可预览并按格式导出' }) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = h.calls.slice(beforeIdx);
    const detailIdx = after.findIndex((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`));
    const previewIdx = after.findIndex((c) => c.url.endsWith(`/runs/${h.runId}/preview`));
    check('T4-UI-28 D1 SSE export_ready：先重新 GET /runs/:id 再 GET /preview 后进入完成页，S.detail.book_audit 由 skipped 更新为 done',
      h.view._state.screen === 'complete'
        && detailIdx >= 0
        && previewIdx > detailIdx
        && h.view._state.detail.book_audit.status === 'done'
        && h.view._state.run.status === 'EXPORT_READY',
      JSON.stringify({ screen: h.view._state.screen, detailIdx, previewIdx, calls: after.map((c) => c.url), status: h.view._state.detail.book_audit && h.view._state.detail.book_audit.status }));
    const html = h.root.innerHTML;
    const card = auditCardT4(html);
    check('T4-UI-29 D1 SSE 实时完成后完成页审读区直接显示「完成」+ BA-1 两侧引文 + 理由输入框 + ack 按钮 + 导出区未确认提示（不停留旧 skipped）',
      /id="ocbv-book-audit-status">完成</.test(card)
        && card.includes('id="ocbv-audit-finding-BA-1"')
        && card.includes('第 4 章 · 第四章 粮道')
        && card.includes('底下、侧面、顶梁各一根')
        && card.includes('顶梁楔整根脱出')
        && card.includes('id="ocbv-audit-note-BA-1"')
        && card.includes('data-ocbv="ack-finding"')
        && card.includes('data-finding-id="BA-1"')
        && card.includes('作者已知并保留')
        && html.includes('id="ocbv-export-audit-hint"')
        && html.includes('还有 1 条整书审读阻断项未由作者确认')
        && !card.includes('审读被跳过')
        && !card.includes('未启用整书一致性审读')
        && !card.includes('审读失败'),
      card.slice(0, 480));
    h.destroy();
  }

  // ⑮-2 RUNNING 时详情完全没有 book_audit（轮询尚未拿到）→ SSE 完成后同样刷新为 done
  {
    const h = await makeLiveHarnessT4({ runningAudit: null });
    h.state.running = false;
    const beforeIdx = h.calls.length;
    h.sse[0].onmessage({ data: JSON.stringify({ seq: 501, type: 'export_ready', status: 'EXPORT_READY', stage: 'EXPORT_READY' }) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = h.calls.slice(beforeIdx);
    const detailIdx = after.findIndex((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`));
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-30 D1 SSE export_ready（RUNNING 时 book_audit 缺失）：同样先刷新详情，完成页显示 done 而不是默认「未启用」',
      h.view._state.screen === 'complete'
        && detailIdx >= 0
        && h.view._state.detail.book_audit.status === 'done'
        && /id="ocbv-book-audit-status">完成</.test(card)
        && card.includes('id="ocbv-audit-note-BA-1"')
        && !card.includes('未启用整书一致性审读'),
      JSON.stringify({ screen: h.view._state.screen, detailIdx, status: h.view._state.detail.book_audit && h.view._state.detail.book_audit.status }));
    h.destroy();
  }

  // ⑮-3 to-complete 点击路径同样刷新详情
  {
    const h = await makeLiveHarnessT4();
    h.state.running = false; // 服务端已完成，但 S.detail 还是 RUNNING 旧值
    const detailBefore = h.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`)).length;
    const previewBefore = h.calls.filter((c) => c.url.endsWith(`/runs/${h.runId}/preview`)).length;
    await h.clickAction('to-complete');
    const detailAfter = h.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`)).length;
    const previewAfter = h.calls.filter((c) => c.url.endsWith(`/runs/${h.runId}/preview`)).length;
    const html = h.root.innerHTML;
    const card = auditCardT4(html);
    check('T4-UI-31 to-complete 点击路径：同样先重新 GET /runs/:id 再拉 preview，完成页审读区显示最新 done 与阻断项确认控件',
      h.view._state.screen === 'complete'
        && detailAfter === detailBefore + 1
        && previewAfter === previewBefore + 1
        && h.view._state.detail.book_audit.status === 'done'
        && /id="ocbv-book-audit-status">完成</.test(card)
        && card.includes('id="ocbv-audit-note-BA-1"')
        && card.includes('data-ocbv="ack-finding"')
        && card.includes('顶梁楔整根脱出')
        && html.includes('id="ocbv-export-audit-hint"'),
      JSON.stringify({ screen: h.view._state.screen, detailBefore, detailAfter, previewBefore, previewAfter, status: h.view._state.detail.book_audit && h.view._state.detail.book_audit.status }));
    h.destroy();
  }

  // ⑮-4 详情刷新失败兜底：不阻断进入完成页（仍拉 preview 并渲染完成页，保留旧 book_audit）
  {
    const h = await makeLiveHarnessT4({ failDetailAfterBoot: true });
    h.state.running = false;
    const beforeIdx = h.calls.length;
    h.sse[0].onmessage({ data: JSON.stringify({ seq: 501, type: 'export_ready', status: 'EXPORT_READY', stage: 'EXPORT_READY' }) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = h.calls.slice(beforeIdx);
    const detailIdx = after.findIndex((c) => c.method === 'GET' && c.url.endsWith(`/runs/${h.runId}`));
    const previewIdx = after.findIndex((c) => c.url.endsWith(`/runs/${h.runId}/preview`));
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-32 D1 详情刷新失败兜底：不阻断进入完成页（仍拉 preview 并渲染完成页，保留旧 book_audit 并如实显示「跳过」）',
      h.view._state.screen === 'complete'
        && detailIdx >= 0
        && previewIdx > detailIdx
        && h.view._state.detail.book_audit.status === 'skipped'
        && /id="ocbv-book-audit-status">跳过</.test(card)
        && h.root.innerHTML.includes('成书完成摘要'),
      JSON.stringify({ screen: h.view._state.screen, detailIdx, previewIdx, status: h.view._state.detail.book_audit && h.view._state.detail.book_audit.status, calls: after.map((c) => c.url) }));
    h.destroy();
  }

  // ⑯ P0-4 v2：未启用 ≠ 已检查 / author_decide 决策字段展示 / v2 阻断公式 / weak / issue_without_findings
  {
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }) });
    const card = auditCardT4(h.root.innerHTML);
    const exp = exportCardT4(h.root.innerHTML);
    check('T4-UI-33 未启用态明确写出「未启用 ≠ 已检查」（保留既有“未启用不等于已检查”），不出现「通过」误导、导出区无阻断提示',
      /id="ocbv-book-audit-status">未启用</.test(card)
        && card.includes('未启用 ≠ 已检查')
        && card.includes('未启用不等于已检查')
        && !card.includes('通过')
        && !h.root.innerHTML.includes('id="ocbv-export-audit-hint"')
        && /data-ocbv="export"(?![^>]*disabled)/.test(exp),
      card.slice(0, 360));
    h.destroy();
  }
  {
    const b = blockingFindingT4({
      action: 'author_decide', scope: 'cross_chapter',
      suggested_action: '先由作者选定三楔口径',
      author_question: '三根原楔<究竟>在哪三个位置？',
      options: ['以前五章为准', '以后段为准<script>alert(1)</script>', '新增第四根规则'],
      acceptance: '每根楔子的位置与持有人无歧义',
      must_keep: ['三根原始配置'],
      do_not_add: ['未经确认的第四根楔子'],
    });
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b] }) });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-34 author_decide 发现展示：问题+选项+验收/保留/禁增项+建议方向（全部转义）；理由输入与 ack 仍可用；P1 决策/选方案/局部修订入口已呈现',
      card.includes('id="ocbv-audit-finding-BA-1"')
        && card.includes('需作者选口径')
        && card.includes('data-audit-question="BA-1"')
        && card.includes('需作者定口径：三根原楔&lt;究竟&gt;在哪三个位置？')
        && !card.includes('三根原楔<究竟>在哪三个位置')
        && card.includes('data-audit-option="1"')
        && card.includes('data-audit-option="3"')
        && card.includes('以前五章为准')
        && card.includes('以后段为准&lt;script&gt;alert(1)&lt;/script&gt;')
        && !card.includes('<script>alert(1)</script>')
        && card.includes('验收判据：每根楔子的位置与持有人无歧义')
        && card.includes('必须保留：三根原始配置')
        && card.includes('不得新增：未经确认的第四根楔子')
        && card.includes('建议处理方向（不是改文文本）：先由作者选定三楔口径')
        && card.includes('不会自动按方案改文或替作者选正典')
        && card.includes('id="ocbv-audit-decision-BA-1"')
        && card.includes('id="ocbv-audit-option-select-BA-1"')
        && card.includes('data-ocbv="audit-decide-option"')
        && card.includes('data-ocbv="audit-decide-keep"')
        && card.includes('id="ocbv-audit-repair-BA-1"')
        && card.includes('data-ocbv="audit-repair-preview"')
        && card.includes('id="ocbv-audit-note-BA-1"')
        && card.includes('data-ocbv="ack-finding"')
        && card.includes('作者已知并保留'),
      card.slice(card.indexOf('id="ocbv-audit-finding-BA-1"'), card.indexOf('id="ocbv-audit-finding-BA-1"') + 1600));
    h.destroy();
  }
  {
    const hypBlock = {
      id: 'BA-2', severity: 'major', confidence: 'hypothesis', action: 'author_decide', scope: 'intra_chapter',
      topic: '称谓口径未定义', summary: '同一件东西一会儿叫纸签一会儿叫印', why: '称谓与规则口径未定义，需作者选定',
      evidence: [
        { chapter_id: 503, chapter_index: 3, chapter_title: '第三章 时辰印', quote: '三枚时辰印，他手里只有子时这一枚' },
        { chapter_id: 503, chapter_index: 3, chapter_title: '第三章 时辰印', quote: '子时纸签上写着时辰' },
      ],
      confirmed: false, weak: true, acknowledged: false, ack_note: '', acknowledged_at: '',
    };
    const minorDecide = {
      id: 'BA-3', severity: 'minor', confidence: 'confirmed', action: 'author_decide', scope: 'cross_chapter',
      topic: '称谓混用（提示级）', summary: '称法轻微混用', why: '仅作提示',
      evidence: [
        { chapter_id: 503, chapter_index: 3, chapter_title: '第三章 时辰印', quote: '三枚时辰印，他手里只有子时这一枚' },
        { chapter_id: 506, chapter_index: 6, chapter_title: '第六章 欠几枚', quote: '子时纸签当印清点' },
      ],
      confirmed: true, blocking: false, weak: false, acknowledged: false, ack_note: '', acknowledged_at: '',
    };
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [hypBlock, minorDecide] }) });
    const card = auditCardT4(h.root.innerHTML);
    const hint = /<div class="ocbv-notice bad" id="ocbv-export-audit-hint">([\s\S]*?)<\/div>/.exec(h.root.innerHTML);
    check('T4-UI-35 v2 阻断公式前端一致：author_decide 的 major+hypothesis（无 blocking 标记）按阻断项展示；minor+author_decide 仍只算提示；weak/intra 标签可见',
      card.includes('id="ocbv-audit-finding-BA-2"')
        && card.includes('单章内矛盾')
        && card.includes('需作者选口径')
        && card.includes('证据较弱')
        && card.includes('不能仅凭它认定为已验证冲突')
        && card.includes('有 1 条阻断项尚未由作者确认')
        && !!hint && hint[1].includes('还有 1 条整书审读阻断项')
        && card.includes('提示级发现（1 条，不阻断导出）')
        && !card.includes('data-finding-id="BA-3"'),
      card.slice(card.indexOf('id="ocbv-audit-finding-BA-2"'), card.indexOf('id="ocbv-audit-finding-BA-2"') + 1000));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ findings: [], dropped_count: 2, issue_without_findings: true, model_verdict: 'issues', summary: '疑似存在跨章冲突' }),
    });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-36 模型说 issues 但候选全剔除（issue_without_findings）：显示审读告警、明示“这不等于未发现问题”，不得静默说“未发现”/“通过”',
      /id="ocbv-book-audit-status">完成</.test(card)
        && card.includes('审读告警')
        && card.includes('这不等于未发现问题')
        && card.includes('已剔除 2 条')
        && card.includes('模型摘要：疑似存在跨章冲突')
        && !card.includes('未发现需阻断的跨章冲突')
        && !card.includes('通过'),
      card.slice(0, 620));
    h.destroy();
  }
  {
    const confirmWiz = (chapters, words, bookAuditEnabled) => ({
      wizard_id: `wiz-t4-large-${chapters}-${bookAuditEnabled ? 'on' : 'off'}`, mode: 'new', current_step: 'confirm',
      data: { automation: { budget_cny: 2, ...(bookAuditEnabled ? { book_audit_enabled: true } : {}) } },
      estimate: {
        consent_hash: 'h', status: 'known', chapters, words_per_chapter: words,
        calls: { p50: 2, p90: 2, max: 2 },
        tokens: { input: 100, output: 100, reasoning: 0, cache_hit_effect: '无' },
        cost_micros: {}, cost_cny: {},
        price_table_version: 'v', price_table_effective_at: '', model: 'm', channel: 'direct',
        warnings: [], uncertainty: [],
      },
    });
    const hLarge = await makeWizardHarnessT4(confirmWiz(31, 2000, true));
    const htmlLarge = hLarge.root.innerHTML;
    check('T4-UI-37 预估阶段 60k 上限提示：31 章 × 2000 字 → 提示达到/超过 60000 与 TOO_LARGE 跳过、不自动分窗；10 章或未开启审读不提示',
      htmlLarge.includes('id="ocbv-audit-too-large-hint"')
        && htmlLarge.includes('62000')
        && htmlLarge.includes('60000')
        && htmlLarge.includes('TOO_LARGE')
        && htmlLarge.includes('不会自动分窗')
        && htmlLarge.includes('分窗审读需作者显式授权')
        && htmlLarge.includes('不产生审读费用'),
      htmlLarge.slice(Math.max(0, htmlLarge.indexOf('ocbv-audit-too-large-hint') - 60), htmlLarge.indexOf('ocbv-audit-too-large-hint') + 260));
    hLarge.destroy();
    const hSmall = await makeWizardHarnessT4(confirmWiz(10, 2000, true));
    const hOff = await makeWizardHarnessT4(confirmWiz(31, 2000, false));
    check('T4-UI-38 60k 提示边界：10 章 × 2000 字不提示；未开启审读的 31 章也不提示（关闭态无新文案/提示）',
      !hSmall.root.innerHTML.includes('id="ocbv-audit-too-large-hint"')
        && !hOff.root.innerHTML.includes('id="ocbv-audit-too-large-hint"')
        && !hOff.root.innerHTML.includes('TOO_LARGE'),
      JSON.stringify({ small: hSmall.root.innerHTML.includes('ocbv-audit-too-large-hint'), off: hOff.root.innerHTML.includes('ocbv-audit-too-large-hint') }));
    hSmall.destroy(); hOff.destroy();
    const hAuto = await makeWizardHarnessT4(automationWizardT4());
    const htmlAuto = hAuto.root.innerHTML;
    check('T4-UI-39 向导自动化步骤说明写明 60000 字符上限会被跳过（TOO_LARGE）且不自动分窗；默认仍关闭',
      htmlAuto.includes('id="ocbv-auto-book-audit"')
        && !/id="ocbv-auto-book-audit"[^>]*checked/.test(htmlAuto)
        && htmlAuto.includes('60000 字符')
        && htmlAuto.includes('TOO_LARGE')
        && htmlAuto.includes('不会自动分窗')
        && htmlAuto.includes('分窗审读需作者显式授权'),
      htmlAuto.slice(Math.max(0, htmlAuto.indexOf('整书一致性审读（可选，默认关闭）') - 20), htmlAuto.indexOf('整书一致性审读（可选，默认关闭）') + 300));
    hAuto.destroy();
  }

  // ⑰ P1-2：作者决定/选方案/局部修订预览与应用/重新审读/红线 override/story_state+fact_ledger 展示
  {
    const hw = await makeWizardHarnessT4(automationWizardT4());
    const html = hw.root.innerHTML;
    check('T4-UI-40 向导「每章 AI 审稿」文案如实更新（提交前语义复核；major 硬伤会阻断修复），不再写「提交后复审，不阻断」',
      html.includes('每章 AI 审稿（提交前语义复核；major 硬伤会阻断修复）')
        && !html.includes('提交后复审，不阻断'),
      html.slice(Math.max(0, html.indexOf('ocbv-auto-review') - 40), html.indexOf('ocbv-auto-review') + 120));
    hw.destroy();
  }
  {
    const b = blockingFindingT4({ action: 'author_decide', options: ['以第五章为准', '以后段为准'] });
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b] }) });
    const decisionPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/book-audit/decision'));
    // 空理由：不发请求
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '   ' };
    await h.clickAction('audit-decide-keep', { findingId: 'BA-1' });
    check('T4-UI-41 记录保留决定（keep）门槛：空理由不发请求、提示 2–500 字',
      decisionPosts().length === 0 && topNoticeT4(h.root.innerHTML).includes('2–500 字') && topNoticeT4(h.root.innerHTML).includes('不会提交'),
      JSON.stringify({ posts: decisionPosts().length, notice: topNoticeT4(h.root.innerHTML) }));
    // 合法理由 → POST decision keep
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '  作者确认保留现有三楔口径  ' };
    await h.clickAction('audit-decide-keep', { findingId: 'BA-1' });
    const posts = decisionPosts();
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-42 keep 决定：POST /book-audit/decision（finding_id/audit_hash/content_hash/decision=keep/trim 后 note），刷新后显示已决定且导出区不再提示未确认',
      posts.length === 1
        && posts[0].body.finding_id === 'BA-1'
        && posts[0].body.audit_hash === 'audit-hash-1'
        && posts[0].body.content_hash === 'content-hash-1'
        && posts[0].body.decision === 'keep'
        && posts[0].body.note === '作者确认保留现有三楔口径'
        && !('option_id' in posts[0].body)
        && card.includes('已记录作者决定：保留（keep）')
        && card.includes('作者确认保留现有三楔口径')
        && !h.root.innerHTML.includes('id="ocbv-export-audit-hint"')
        && !card.includes('有 1 条阻断项尚未由作者确认'),
      JSON.stringify({ posts: posts.length, body: posts[0] && posts[0].body, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.destroy();
  }
  {
    const b = blockingFindingT4({ action: 'author_decide', options: ['以第五章为准', '以后段为准'] });
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b] }) });
    const decisionPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/book-audit/decision'));
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '按后段口径统一' };
    h.els['#ocbv-audit-option-select-BA-1'] = { id: 'ocbv-audit-option-select-BA-1', value: '' };
    await h.clickAction('audit-decide-option', { findingId: 'BA-1' });
    check('T4-UI-43 选定方案并记录：未选方案不发请求并提示先选定方案',
      decisionPosts().length === 0 && topNoticeT4(h.root.innerHTML).includes('请先在下拉框选定一个方案'),
      JSON.stringify({ posts: decisionPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.els['#ocbv-audit-option-select-BA-1'].value = 'opt-2';
    await h.clickAction('audit-decide-option', { findingId: 'BA-1' });
    const posts = decisionPosts();
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-44 选定方案并记录：POST decision=author_decision 带 option_id=opt-2 与理由，视图显示已选方案（opt-2）」',
      posts.length === 1
        && posts[0].body.decision === 'author_decision'
        && posts[0].body.option_id === 'opt-2'
        && posts[0].body.note === '按后段口径统一'
        && card.includes('已记录作者决定：选定口径（author_decision）')
        && card.includes('方案 opt-2（以后段为准）')
        && !h.root.innerHTML.includes('id="ocbv-export-audit-hint"'),
      JSON.stringify({ body: posts[0] && posts[0].body, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.destroy();
  }
  {
    const b = blockingFindingT4({
      action: 'auto_fix', options: [],
      evidence: [
        { chapter_id: 501, chapter_index: 4, chapter_title: '第四章 粮道', quote: '间隔比上一章听到的短。' },
        { chapter_id: 505, chapter_index: 5, chapter_title: '第五章 三楔', quote: '顶梁楔整根脱出。' },
      ],
    });
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b] }) });
    const repairPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/book-audit/repair'));
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '删去元叙述并保持原意' };
    h.els['#ocbv-audit-repair-target-BA-1'] = { id: 'ocbv-audit-repair-target-BA-1', value: '501:0' };
    h.els['#ocbv-audit-repair-replacement-BA-1'] = { id: 'ocbv-audit-repair-replacement-BA-1', value: '   ' };
    h.els['#ocbv-audit-repair-delete-BA-1'] = { id: 'ocbv-audit-repair-delete-BA-1', checked: false };
    await h.clickAction('audit-repair-preview', { findingId: 'BA-1' });
    check('T4-UI-45 局部修订预览门槛：未填替换文本且未勾删除 → 不发请求并提示',
      repairPosts().length === 0 && topNoticeT4(h.root.innerHTML).includes('替换文本'),
      JSON.stringify({ posts: repairPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.els['#ocbv-audit-repair-replacement-BA-1'].value = '间隔比上一章听到的短。';
    await h.clickAction('audit-repair-preview', { findingId: 'BA-1' });
    check('T4-UI-46 局部修订预览门槛：替换文本与原文相同 → 不发请求并提示无需修订',
      repairPosts().length === 0 && topNoticeT4(h.root.innerHTML).includes('替换文本与原文相同'),
      JSON.stringify({ posts: repairPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.els['#ocbv-audit-repair-replacement-BA-1'].value = '间隔比先前听到的短。';
    await h.clickAction('audit-repair-preview', { findingId: 'BA-1' });
    const posts = repairPosts();
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-47 局部修订预览：POST repair plan:true（只带 finding/chapter/hashes + 目标原句与替换），不写库；显示原句→新句+复核摘要+确认/取消按钮',
      posts.length === 1
        && posts[0].body.plan === true
        && posts[0].body.finding_id === 'BA-1'
        && posts[0].body.chapter_id === 501
        && posts[0].body.audit_hash === 'audit-hash-1'
        && posts[0].body.content_hash === 'content-hash-1'
        && Array.isArray(posts[0].body.patches)
        && posts[0].body.patches[0].original === '间隔比上一章听到的短。'
        && posts[0].body.patches[0].op === 'replace'
        && posts[0].body.patches[0].replacement === '间隔比先前听到的短。'
        && card.includes('修订预览（尚未写库）')
        && card.includes('原句「间隔比上一章听到的短。」')
        && card.includes('「间隔比先前听到的短。」')
        && card.includes('数字保持')
        && card.includes('安全门禁 已核验')
        && card.includes('data-ocbv="audit-repair-apply"')
        && card.includes('data-ocbv="audit-repair-cancel"'),
      JSON.stringify({ posts: posts.length, body: posts[0] && posts[0].body, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    await h.clickAction('audit-repair-cancel', { findingId: 'BA-1' });
    const cardAfterCancel = auditCardT4(h.root.innerHTML);
    check('T4-UI-48 取消预览：清除预览区块（保留目标/替换草稿）、不写库、不发应用请求',
      !cardAfterCancel.includes('修订预览（尚未写库）')
        && !cardAfterCancel.includes('data-ocbv="audit-repair-apply"')
        && repairPosts().length === 1
        && topNoticeT4(h.root.innerHTML).includes('已取消修订预览')
        && cardAfterCancel.includes('data-ocbv="audit-repair-preview"'),
      JSON.stringify({ posts: repairPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.destroy();
  }
  {
    const b = blockingFindingT4({
      action: 'auto_fix', options: [],
      evidence: [{ chapter_id: 501, chapter_index: 4, chapter_title: '第四章 粮道', quote: '间隔比上一章听到的短。' }],
    });
    const h = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ findings: [b] }) });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '删去元叙述并保持原意' };
    h.els['#ocbv-audit-repair-target-BA-1'] = { id: 'ocbv-audit-repair-target-BA-1', value: '501:0' };
    h.els['#ocbv-audit-repair-replacement-BA-1'] = { id: 'ocbv-audit-repair-replacement-BA-1', value: '间隔比先前听到的短。' };
    h.els['#ocbv-audit-repair-delete-BA-1'] = { id: 'ocbv-audit-repair-delete-BA-1', checked: false };
    await h.clickAction('audit-repair-preview', { findingId: 'BA-1' });
    await h.clickAction('audit-repair-apply', { findingId: 'BA-1' });
    const posts = h.calls.filter((c) => c.method === 'POST');
    const decIdx = posts.findIndex((c) => c.url.endsWith('/book-audit/decision'));
    const repIdx = posts.findIndex((c) => c.url.endsWith('/book-audit/repair') && c.body && c.body.plan === false);
    const dec = posts[decIdx];
    const rep = posts[repIdx];
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-49 确认应用修订：先 POST decision=fix（带理由）再 POST repair plan:false 带预览 payload；成功后刷新详情为过期并显示「过期」+ 重新审读入口',
      decIdx >= 0 && repIdx > decIdx
        && dec.body.decision === 'fix'
        && dec.body.note === '删去元叙述并保持原意'
        && !('option_id' in dec.body)
        && rep.body.plan === false
        && rep.body.chapter_id === 501
        && rep.body.patches && rep.body.patches.schema_version === 2
        && rep.body.patches.base_hash === 'sha256:preview-base'
        && h.view._state.detail.book_audit.status === 'stale'
        && /id="ocbv-book-audit-status">过期</.test(card)
        && h.root.innerHTML.includes('id="ocbv-audit-reaudit"')
        && topNoticeT4(h.root.innerHTML).includes('局部修订已应用')
        && !h.root.innerHTML.includes('id="ocbv-audit-repair-BA-1"'),
      JSON.stringify({ decIdx, repIdx, status: h.view._state.detail.book_audit.status, notice: topNoticeT4(h.root.innerHTML).slice(0, 200) }));
    h.destroy();
  }
  {
    const b = blockingFindingT4({
      action: 'auto_fix', options: [],
      evidence: [{ chapter_id: 501, chapter_index: 4, chapter_title: '第四章 粮道', quote: '间隔比上一章听到的短。' }],
    });
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ findings: [b] }),
      repairError: (body) => (body && body.plan === false
        ? { status: 409, code: 'BOOK_AUDIT_REPAIR_CAS_MISMATCH', error: '写库前重读当前章内容 sha256 与 base 不一致（并发修改）：拒绝写库，未改动任何内容' }
        : null),
    });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '删去元叙述并保持原意' };
    h.els['#ocbv-audit-repair-target-BA-1'] = { id: 'ocbv-audit-repair-target-BA-1', value: '501:0' };
    h.els['#ocbv-audit-repair-replacement-BA-1'] = { id: 'ocbv-audit-repair-replacement-BA-1', value: '间隔比先前听到的短。' };
    h.els['#ocbv-audit-repair-delete-BA-1'] = { id: 'ocbv-audit-repair-delete-BA-1', checked: false };
    await h.clickAction('audit-repair-preview', { findingId: 'BA-1' });
    await h.clickAction('audit-repair-apply', { findingId: 'BA-1' });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-50 修订应用遇 CAS 冲突（409）：提示 code 与「未改动正文」、清空失效预览并要求重新预览；不显示已应用；已记录的 fix 决定不算已处理',
      topNoticeT4(h.root.innerHTML).includes('BOOK_AUDIT_REPAIR_CAS_MISMATCH')
        && topNoticeT4(h.root.innerHTML).includes('未改动正文')
        && !card.includes('修订预览（尚未写库）')
        && !topNoticeT4(h.root.innerHTML).includes('局部修订已应用')
        && card.includes('data-ocbv="audit-repair-preview"')
        && card.includes('已记录局部修订决定，但修订尚未应用：不解除导出阻断')
        && !card.includes('阻断项已全部由作者确认'),
      JSON.stringify({ notice: topNoticeT4(h.root.innerHTML).slice(0, 240), hasPending: card.includes('修订尚未应用') }));
    h.destroy();
  }
  {
    const b = blockingFindingT4({ action: 'auto_fix', options: [] });
    const staleDetail = {
      ok: true,
      run: { run_id: 'run-t4-stale-dec', status: 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57, chapters_total: 1, chapters_done: 1, updated_at: new Date().toISOString() },
      progress: { percent: 100, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
      usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
      latest_seq: 0, events: [], steps: [], decisions: [],
      book_audit: baseAuditT4({ status: 'stale', findings: [blockingFindingT4()], summary: '审读完成后正文又被改动' }),
    };
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ findings: [b] }),
      decisionError: { status: 409, code: 'BOOK_AUDIT_STALE', error: '整书审读已过期：正文在审读后被改动', refreshedDetail: staleDetail },
    });
    h.els['#ocbv-audit-note-BA-1'] = { id: 'ocbv-audit-note-BA-1', value: '作者确认保留口径' };
    await h.clickAction('audit-decide-keep', { findingId: 'BA-1' });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-51 作者决定遇 stale（409 BOOK_AUDIT_STALE）：提示 code、刷新详情为「过期」且不把决定标记为已记录',
      topNoticeT4(h.root.innerHTML).includes('BOOK_AUDIT_STALE')
        && h.view._state.detail.book_audit.status === 'stale'
        && /id="ocbv-book-audit-status">过期</.test(card)
        && !card.includes('data-ocbv="ack-finding"')
        && !card.includes('id="ocbv-audit-decision-BA-1"'),
      JSON.stringify({ status: h.view._state.detail.book_audit.status, notice: topNoticeT4(h.root.innerHTML).slice(0, 200) }));
    h.destroy();
  }
  {
    const staleAudit = baseAuditT4({ status: 'stale', findings: [], summary: '局部修订后正文已变化（审读过期）' });
    const doneAudit = baseAuditT4({ status: 'done', findings: [], summary: '重新审读完成：未发现需阻断的跨章冲突' });
    const doneDetail = {
      ok: true,
      run: { run_id: 'run-t4-reaudit', status: 'EXPORT_READY', stage: 'EXPORT_READY', work_id: 57, chapters_total: 1, chapters_done: 1, updated_at: new Date().toISOString() },
      progress: { percent: 100, chapters_done: 1, chapters_total: 1, current_step: '', cost: {} },
      usage: {}, can: { pause: false, resume: false, cancel: true, retry: false, export: true },
      latest_seq: 0, events: [], steps: [], decisions: [],
      book_audit: doneAudit,
    };
    const h = await makeCompleteHarnessT4({ runId: 'run-t4-reaudit', runStatus: 'EXPORT_READY', bookAudit: staleAudit, reauditDoneDetail: doneDetail });
    const card = auditCardT4(h.root.innerHTML);
    check('T4-UI-52 stale 审读：显示重新审读入口 + 费用提示（额外 1 次模型调用、计入预算上限与调用次数上限、不静默计费）且默认不勾选确认',
      card.includes('id="ocbv-audit-reaudit"')
        && card.includes('额外发起 1 次模型调用')
        && card.includes('计入本次运行的预算上限与调用次数上限')
        && card.includes('不会静默计费')
        && card.includes('id="ocbv-audit-reaudit-confirm"')
        && !/id="ocbv-audit-reaudit-confirm"[^>]*checked/.test(card)
        && card.includes('data-ocbv="audit-reaudit"'),
      card.slice(card.indexOf('id="ocbv-audit-reaudit"'), card.indexOf('id="ocbv-audit-reaudit"') + 520));
    const reauditPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/book-audit/reaudit'));
    h.els['#ocbv-audit-reaudit-confirm'] = { id: 'ocbv-audit-reaudit-confirm', checked: false };
    await h.clickAction('audit-reaudit');
    check('T4-UI-53 重新审读未勾选确认：不发 POST 并提示需先确认',
      reauditPosts().length === 0 && topNoticeT4(h.root.innerHTML).includes('勾选确认') && topNoticeT4(h.root.innerHTML).includes('可能产生费用'),
      JSON.stringify({ posts: reauditPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 180) }));
    h.els['#ocbv-audit-reaudit-confirm'].checked = true;
    await h.clickAction('audit-reaudit');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const posts = reauditPosts();
    check('T4-UI-54 重新审读已确认：POST /book-audit/reaudit {confirmed:true}，轮询到完成后完成页显示新审读「完成」并提示需重新表态',
      posts.length === 1
        && posts[0].body.confirmed === true
        && h.view._state.detail.book_audit.status === 'done'
        && /id="ocbv-book-audit-status">完成</.test(auditCardT4(h.root.innerHTML))
        && topNoticeT4(h.root.innerHTML).includes('重新审读完成'),
      JSON.stringify({ posts: posts.length, status: h.view._state.detail.book_audit.status, notice: topNoticeT4(h.root.innerHTML).slice(0, 200) }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      runId: 'run-t4-reaudit-err',
      runStatus: 'EXPORT_READY',
      bookAudit: baseAuditT4({ status: 'stale', findings: [], summary: '审读过期' }),
      reauditError: { status: 409, code: 'BUDGET_REACHED', error: '预算不足：已占用 ¥2.00 / 上限 ¥2.00，下一次调用预计 ¥0.08（已暂停）' },
    });
    h.els['#ocbv-audit-reaudit-confirm'] = { id: 'ocbv-audit-reaudit-confirm', checked: true };
    await h.clickAction('audit-reaudit');
    check('T4-UI-55 重新审读超预算（409 BUDGET_REACHED）：如实提示 code 与「未发起授权、未产生新费用」，不当作已审读',
      topNoticeT4(h.root.innerHTML).includes('BUDGET_REACHED')
        && topNoticeT4(h.root.innerHTML).includes('未发起重新审读授权')
        && !topNoticeT4(h.root.innerHTML).includes('重新审读完成')
        && h.view._state.detail.book_audit.status === 'stale',
      JSON.stringify({ notice: topNoticeT4(h.root.innerHTML).slice(0, 220), status: h.view._state.detail.book_audit.status }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      runId: 'run-t4-reaudit-timeout',
      runStatus: 'EXPORT_READY',
      bookAudit: baseAuditT4({ status: 'stale', findings: [], summary: '审读过期' }),
      reauditNetworkError: 'The operation was aborted due to timeout',
    });
    h.els['#ocbv-audit-reaudit-confirm'] = { id: 'ocbv-audit-reaudit-confirm', checked: true };
    await h.clickAction('audit-reaudit');
    const notice = topNoticeT4(h.root.innerHTML);
    check('T4-UI-55b 重新审读请求超时/断网（无 HTTP 响应）：不得声称未授权/未计费；提示无法确认并刷新状态',
      notice.includes('超时或网络中断')
        && notice.includes('无法确认服务端是否已发起重新审读或产生费用')
        && !notice.includes('未发起重新审读授权、未产生新费用')
        && h.view._state.error && h.view._state.error.code === 'REAUDIT_REQUEST_FAILED'
        && h.calls.filter((c) => c.method === 'GET' && c.url.endsWith('/runs/run-t4-reaudit-timeout')).length >= 2,
      JSON.stringify({ notice: notice.slice(0, 240), err: h.view._state.error }));
    h.destroy();
  }
  {
    const redlineDetail = {
      total: 5, legacy_total: 3, sourced_total: 2, threshold: 3,
      hits: [{ pattern: '嘴角', kind: 'word', count: 3, sourced: false }, { pattern: 'em-dash', kind: 'format', count: 2, sourced: true }],
    };
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }),
      exportError: (body) => {
        if (body && body.redline_override) {
          if (body.redline_override.confirmed === true && String(body.redline_override.reason || '').trim().length >= 2) return null;
        }
        return { status: 409, code: 'EXPORT_REDLINE_BLOCKED', error: '导出被拒绝：legacy 红线命中 3 处（阈值 ≥3）；sourced 红线 2 处仅提示', detail: redlineDetail };
      },
      exportSuccess: (body) => ({
        ok: true,
        formats: [{ format: 'md', path: 'C:/tmp/book.md', sha256: 'abc', bytes: 10 }],
        ...(body && body.redline_override ? { redline_override: { confirmed: true, reason: String(body.redline_override.reason || '').trim(), legacy_total: 3, sourced_total: 2, total: 5 } } : {}),
      }),
    });
    await h.clickAction('export');
    const exp = exportCardT4(h.root.innerHTML);
    const firstExport = h.calls.find((c) => c.method === 'POST' && c.url.endsWith('/export'));
    check('T4-UI-56 导出 409 EXPORT_REDLINE_BLOCKED：显示分项计数/hits + 显式覆盖入口（二次确认+理由），不默认勾选；普通导出请求不带任何 override/force 字段',
      exp.includes('id="ocbv-redline-override"')
        && exp.includes('legacy 红线 3 处')
        && exp.includes('sourced 红线 2 处')
        && exp.includes('嘴角')
        && exp.includes('id="ocbv-redline-override-confirm"')
        && !/id="ocbv-redline-override-confirm"[^>]*checked/.test(exp)
        && exp.includes('id="ocbv-redline-override-reason"')
        && exp.includes('data-ocbv="export-redline-override"')
        && topNoticeT4(h.root.innerHTML).includes('EXPORT_REDLINE_BLOCKED')
        && firstExport && !('redline_override' in firstExport.body) && !('force' in firstExport.body) && !('override' in firstExport.body) && !('skip_redline' in firstExport.body),
      JSON.stringify({ body: firstExport && firstExport.body, notice: topNoticeT4(h.root.innerHTML).slice(0, 200) }));
    const exportPosts = () => h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/export'));
    h.els['#ocbv-redline-override-confirm'] = { id: 'ocbv-redline-override-confirm', checked: false };
    h.els['#ocbv-redline-override-reason'] = { id: 'ocbv-redline-override-reason', value: '作者确认保留这些红线命中（风格需要）' };
    await h.clickAction('export-redline-override');
    check('T4-UI-57 红线覆盖未二次确认：不发请求并提示勾选确认',
      exportPosts().length === 1 && topNoticeT4(h.root.innerHTML).includes('勾选确认'),
      JSON.stringify({ posts: exportPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 180) }));
    h.els['#ocbv-redline-override-confirm'].checked = true;
    h.els['#ocbv-redline-override-reason'].value = '   ';
    await h.clickAction('export-redline-override');
    check('T4-UI-58 红线覆盖理由不足 2 字：不发请求并提示 2–500 字',
      exportPosts().length === 1 && topNoticeT4(h.root.innerHTML).includes('2–500 字'),
      JSON.stringify({ posts: exportPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 180) }));
    h.els['#ocbv-redline-override-reason'].value = '字'.repeat(501);
    await h.clickAction('export-redline-override');
    check('T4-UI-59 红线覆盖理由超 500 字：不发请求并提示当前 501 字',
      exportPosts().length === 1 && topNoticeT4(h.root.innerHTML).includes('501 字'),
      JSON.stringify({ posts: exportPosts().length, notice: topNoticeT4(h.root.innerHTML).slice(0, 180) }));
    h.els['#ocbv-redline-override-reason'].value = '  作者确认保留 legacy 红线命中（风格需要）  ';
    await h.clickAction('export-redline-override');
    const posts = exportPosts();
    const lastBody = posts[posts.length - 1] && posts[posts.length - 1].body;
    check('T4-UI-60 红线显式覆盖提交：只追加 redline_override{confirmed:true, reason(trim)}（不发送 force/override/skip_redline）；成功提示已留痕且覆盖入口收起',
      posts.length === 2
        && lastBody.confirmed === true
        && Array.isArray(lastBody.formats) && lastBody.formats.includes('md')
        && lastBody.redline_override && lastBody.redline_override.confirmed === true
        && lastBody.redline_override.reason === '作者确认保留 legacy 红线命中（风格需要）'
        && !('force' in lastBody) && !('override' in lastBody) && !('skip_redline' in lastBody)
        && topNoticeT4(h.root.innerHTML).includes('已记录显式红线覆盖')
        && !exportCardT4(h.root.innerHTML).includes('id="ocbv-redline-override"'),
      JSON.stringify({ body: lastBody, notice: topNoticeT4(h.root.innerHTML).slice(0, 200) }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }),
      exportError: (body) => (body && body.redline_override
        ? { status: 400, code: 'EXPORT_OVERRIDE_INVALID', error: '强制导出请求无效：覆盖理由过短', detail: { reason_code: 'OVERRIDE_REASON_TOO_SHORT' } }
        : { status: 409, code: 'EXPORT_REDLINE_BLOCKED', error: '导出被拒绝：legacy 红线命中 3 处', detail: { total: 3, legacy_total: 3, sourced_total: 0, threshold: 3, hits: [] } }),
    });
    await h.clickAction('export');
    h.els['#ocbv-redline-override-confirm'] = { id: 'ocbv-redline-override-confirm', checked: true };
    h.els['#ocbv-redline-override-reason'] = { id: 'ocbv-redline-override-reason', value: '理由太短' };
    await h.clickAction('export-redline-override');
    const exp = exportCardT4(h.root.innerHTML);
    check('T4-UI-61 覆盖请求被 400 EXPORT_OVERRIDE_INVALID 拒绝：显示 code+reason_code，不把覆盖记为成功，覆盖入口与理由草稿保留',
      topNoticeT4(h.root.innerHTML).includes('EXPORT_OVERRIDE_INVALID')
        && topNoticeT4(h.root.innerHTML).includes('OVERRIDE_REASON_TOO_SHORT')
        && !topNoticeT4(h.root.innerHTML).includes('已记录显式红线覆盖')
        && exp.includes('id="ocbv-redline-override"')
        && exp.includes('理由太短'),
      JSON.stringify({ notice: topNoticeT4(h.root.innerHTML).slice(0, 220), hasBlock: exp.includes('id="ocbv-redline-override"') }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }),
      exportError: (body) => (body && body.redline_override
        ? { status: 409, code: 'EXPORT_CONTINUITY_BLOCKED', error: '导出被拒绝：存在未解决的连续性硬冲突', detail: { chapters: [521] } }
        : { status: 409, code: 'EXPORT_REDLINE_BLOCKED', error: '导出被拒绝：legacy 红线命中 3 处', detail: { total: 3, legacy_total: 3, sourced_total: 0, threshold: 3, hits: [] } }),
    });
    await h.clickAction('export');
    h.els['#ocbv-redline-override-confirm'] = { id: 'ocbv-redline-override-confirm', checked: true };
    h.els['#ocbv-redline-override-reason'] = { id: 'ocbv-redline-override-reason', value: '作者确认保留 legacy 红线命中' };
    await h.clickAction('export-redline-override');
    check('T4-UI-62 覆盖不会跳过其它门禁：覆盖导出仍撞连续性硬冲突（409 EXPORT_CONTINUITY_BLOCKED）时如实提示、不显示覆盖成功、收起覆盖入口',
      topNoticeT4(h.root.innerHTML).includes('EXPORT_CONTINUITY_BLOCKED')
        && topNoticeT4(h.root.innerHTML).includes('不会跳过')
        && !topNoticeT4(h.root.innerHTML).includes('已记录显式红线覆盖')
        && !exportCardT4(h.root.innerHTML).includes('id="ocbv-redline-override"'),
      JSON.stringify({ notice: topNoticeT4(h.root.innerHTML).slice(0, 240) }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }),
      storyStateSummary: { status: 'pending', warnings: ['story_state: pending（10 个绑定待作者确认）'] },
      factLedgerSummary: { pending_author: 3, entries: 12 },
    });
    const html = h.root.innerHTML;
    check('T4-UI-63 完成页明示 story_state: pending 与 fact_ledger pending_author 计数（不阻断导出、不替作者确认 state/binding）',
      html.includes('id="ocbv-story-state-notice"')
        && html.includes('story_state）：pending')
        && html.includes('不阻断导出')
        && html.includes('不会替作者确认任何时态/状态绑定')
        && html.includes('story_state: pending')
        && html.includes('id="ocbv-fact-ledger-notice"')
        && html.includes('有 3 条 pending_author 待作者确认')
        && html.includes('不会自动替作者确认'),
      html.slice(Math.max(0, html.indexOf('id="ocbv-story-state-notice"') - 40), html.indexOf('id="ocbv-story-state-notice"') + 420));
    h.destroy();
    const live = await makeLiveHarnessT4({
      detailExtra: {
        story_state_summary: { status: 'failed', warnings: ['章前状态不可用'] },
        fact_ledger_summary: { pending_author: 2, entries: 5 },
      },
    });
    const runHtml = live.root.innerHTML;
    check('T4-UI-64 运行页同样明示 story_state: failed 与 fact_ledger pending_author（只展示、不阻断）',
      live.view._state.screen === 'run'
        && runHtml.includes('id="ocbv-story-state-notice"')
        && runHtml.includes('story_state）：failed')
        && runHtml.includes('章前状态不可用')
        && runHtml.includes('id="ocbv-fact-ledger-notice"')
        && runHtml.includes('有 2 条 pending_author 待作者确认'),
      JSON.stringify({ screen: live.view._state.screen, hasStory: runHtml.includes('ocbv-story-state-notice'), hasLedger: runHtml.includes('ocbv-fact-ledger-notice') }));
    live.destroy();
    const plain = await makeCompleteHarnessT4({ bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }) });
    check('T4-UI-65 旧运行缺 story_state_summary/fact_ledger_summary 时不渲染一致性摘要（不凭空误报）',
      !plain.root.innerHTML.includes('id="ocbv-story-state-notice"')
        && !plain.root.innerHTML.includes('id="ocbv-fact-ledger-notice"'),
      'legacy detail');
    plain.destroy();
  }
  {
    const pending = [
      {
        id: 'fl:item:铁楔:count', kind: 'item', subject: '铁楔', attribute: 'count', value: 2,
        chapter_id: 501, evidence: { quote: '三根铁楔。', offset: 0 }, status: 'pending_author',
        current_effective: [{ value: 3, chapter_id: 501 }],
      },
      {
        id: 'fl:item:铁楔:holder', kind: 'item', subject: '铁楔', attribute: 'holder', value: '林川',
        chapter_id: 501, evidence: { quote: '三根铁楔。', offset: 0 }, status: 'pending_author',
        current_effective: [],
      },
    ];
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({ requested: false, status: 'not_requested', findings: [], summary: '' }),
      factLedgerSummary: { pending_author: 2, entries: 3 },
      detailExtra: {
        fact_ledger_live: { entries: 3, effective: 1, pending_author: 2, superseded: 0 },
        fact_ledger_pending: pending,
        fact_ledger_pending_truncated: false,
      },
    });
    const before = h.root.innerHTML;
    check('T4-UI-66 事实账本 pending_author：完成页展示可展开明细（主体/属性/值/证据/当前生效对照）与确认/拒绝按钮',
      before.includes('id="ocbv-fact-ledger-pending"')
        && before.includes('fl:item:铁楔:count')
        && before.includes('铁楔·count = 2')
        && before.includes('三根铁楔。')
        && before.includes('当前生效对照：3（第 501 章）')
        && before.includes('data-ocbv="fact-ledger-confirm"')
        && before.includes('data-ocbv="fact-ledger-reject"')
        && before.includes('有 2 条 pending_author 待作者确认'),
      before.slice(Math.max(0, before.indexOf('id="ocbv-fact-ledger-pending"') - 80), before.indexOf('id="ocbv-fact-ledger-pending"') + 300));
    await h.clickAction('fact-ledger-confirm', { entryIndex: '0' });
    const confirmCalls = h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/fact-ledger/decide'));
    check('T4-UI-67 确认采用：POST /fact-ledger/decide（entry_id/chapter_id/evidence_quote/value/action=confirm），刷新后待确认明细减少',
      confirmCalls.length === 1
        && confirmCalls[0].body.entry_id === 'fl:item:铁楔:count'
        && confirmCalls[0].body.chapter_id === 501
        && confirmCalls[0].body.evidence_quote === '三根铁楔。'
        && confirmCalls[0].body.value === 2
        && confirmCalls[0].body.action === 'confirm'
        && topNoticeT4(h.root.innerHTML).includes('已确认采用事实')
        && h.view._state.detail.fact_ledger_pending.length === 1
        && h.root.innerHTML.includes('有 1 条 pending_author 待作者确认')
        && !h.root.innerHTML.includes('fl:item:铁楔:count'),
      JSON.stringify({ body: confirmCalls[0] && confirmCalls[0].body, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    await h.clickAction('fact-ledger-reject', { entryIndex: '0' });
    const allCalls = h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/fact-ledger/decide'));
    check('T4-UI-68 拒绝待确认事实：POST action=reject，刷新后无 pending_author 明细且提示保留历史',
      allCalls.length === 2
        && allCalls[1].body.entry_id === 'fl:item:铁楔:holder'
        && allCalls[1].body.action === 'reject'
        && topNoticeT4(h.root.innerHTML).includes('已拒绝待确认事实')
        && h.view._state.detail.fact_ledger_pending.length === 0
        && h.root.innerHTML.includes('无 pending_author 待作者确认')
        && !h.root.innerHTML.includes('id="ocbv-fact-ledger-pending"'),
      JSON.stringify({ all: allCalls.length, notice: topNoticeT4(h.root.innerHTML).slice(0, 160) }));
    h.destroy();
  }
  {
    const h = await makeCompleteHarnessT4({
      bookAudit: baseAuditT4({
        status: 'reaudit_in_progress', summary: '重新审读进行中：结果尚未产生', findings: [],
      }),
    });
    const html = h.root.innerHTML;
    const card = auditCardT4(html);
    check('T4-UI-71 reaudit_in_progress：显示「重新审读中」与导出暂停提示，不显示失败/通过或旧发现操作',
      /id="ocbv-book-audit-status">重新审读中</.test(card)
        && card.includes('尚未形成新的审读结论')
        && card.includes('EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS')
        && !card.includes('审读失败')
        && !card.includes('作者已知并保留')
        && html.includes('id="ocbv-export-audit-hint"')
        && html.includes('整书重新审读正在进行中'),
      JSON.stringify({ status: card.slice(0, 220), hint: html.includes('ocbv-export-audit-hint') }));
    h.destroy();
  }
  {
    const pending = [{
      id: 'fl:item:铁楔:count', kind: 'item', subject: '铁楔', attribute: 'count', value: 2,
      chapter_id: 501, evidence: { quote: '三根铁楔。', offset: 0 }, status: 'pending_author',
      current_effective: [{ value: 3, chapter_id: 501 }],
    }];
    const live = await makeLiveHarnessT4({
      detailExtra: {
        fact_ledger_summary: { pending_author: 1, entries: 3 },
        fact_ledger_live: { entries: 3, effective: 1, pending_author: 1, conflicts: 1, superseded: 1 },
        fact_ledger_pending: pending,
        fact_ledger_pending_truncated: false,
      },
    });
    const runHtml = live.root.innerHTML;
    check('T4-UI-69 运行中事实账本只展示 pending 明细：确认/拒绝按钮禁用并提示结束后处理，不显示可操作假象',
      live.view._state.screen === 'run'
        && runHtml.includes('id="ocbv-fact-ledger-pending"')
        && runHtml.includes('fl:item:铁楔:count')
        && /data-ocbv="fact-ledger-confirm"[^>]*disabled/.test(runHtml)
        && /data-ocbv="fact-ledger-reject"[^>]*disabled/.test(runHtml)
        && runHtml.includes('运行尚未结束：这里只展示待确认事实')
        && runHtml.includes('导出准备/已完成'),
      JSON.stringify({ screen: live.view._state.screen, hasPending: runHtml.includes('id="ocbv-fact-ledger-pending"') }));
    await live.clickAction('fact-ledger-confirm', { entryIndex: '0' });
    check('T4-UI-70 运行中强行触发事实账本确认：前端守卫直接拒绝，不发 POST /fact-ledger/decide',
      live.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/fact-ledger/decide')).length === 0
        && topNoticeT4(live.root.innerHTML).includes('需等待运行进入「导出准备/已完成」'),
      JSON.stringify({ calls: live.calls.filter((c) => c.method === 'POST').map((c) => c.url), notice: topNoticeT4(live.root.innerHTML).slice(0, 160) }));
    live.destroy();
  }
}

// ==================== 2026-12-18：AI 生成细纲必须看本作大纲与设定 ====================
{
  // 作者报障：「AI 生成细纲」不看本小说的大纲和设定。旧实现把 loadAIContext 的结果直接丢掉，
  // 只发章节标题/摘要/现有细纲；且上下文按写作台当前章装配，不是细纲页选中的章节。
  // 这里用真实 API 桩驱动 aiFillChapterDetail，断言：① 按选定章节（3）取 /ai_context 且
  // 不覆盖写作台当前章（2）的缓存；② 发给 /ai/outline 的消息同时包含故事基石（核心概念/主题/
  // 三幕/冲突）、服务端装配的设置/剧情线上下文、目标章与邻章摘要；③ 返回的 8 字段填入草稿。
  const hadBoard = Object.prototype.hasOwnProperty.call(containers, '#board-content')
  const savedBoard = containers['#board-content']
  if (!hadBoard) containers['#board-content'] = mkEl('board-content')
  const saved = {
    work: P.state.work, chapters: P.state.chapters, volumes: P.state.volumes, current: P.state.currentChapterId,
    detailId: P.state.detailChapterId, draft: P.state.detailDraft, draftId: P.state.detailDraftChapterId,
    apiConfigs: P.state.apiConfigs, api: sandbox.api, toast: sandbox.toast, aiContext: P.state.aiContext,
  }
  const calls = []
  const toasts = []
  P.state.volumes = [{ id: 1, title: '第一卷 · 雨夜' }]
  P.state.work = { id: 9, title: '裂隙之书', outline_json: JSON.stringify({
    concept: '一个少年为了找回失踪的姐姐，必须潜入时间裂隙',
    theme: '成长不是变强而是学会选择',
    acts: [{ label: '第一幕 · 开端', pct: '25%', beats: [{ name: '钩子', text: '姐姐在雨夜失踪' }] }],
    conflict: { external: '与守门人对抗', internal: '害怕再次失去', interwoven: '每次开裂隙都要牺牲一段记忆' },
  }) }
  P.state.chapters = [
    { id: 2, position: 1, title: '第一章 雨夜', summary: '姐姐在雨夜失踪', detail_json: JSON.stringify({ core_event: '雨夜失踪', hook: '怀表停在零点' }) },
    { id: 3, position: 2, title: '第二章 裂隙', summary: '少年发现时间裂隙', detail_json: '{}', volume_id: 1 },
    { id: 4, position: 3, title: '第三章 守门人', summary: '守门人现身', detail_json: '{}' },
  ]
  P.state.currentChapterId = 2 // 写作台停在第一章
  P.state.detailChapterId = 3  // 细纲页选中第二章
  P.state.detailDraft = null; P.state.detailDraftChapterId = null
  P.state.apiConfigs = [{ id: 1, api_key: 'k', model: 'deepseek-flash' }]
  P.state.aiContext = null
  sandbox.toast = (msg) => { toasts.push(String(msg)) }
  sandbox.api = async (p, o = {}) => {
    const u = String(p); calls.push([u, o])
    if (u.includes('/ai_context')) return { assembled: '【世界观】时间裂隙每开启一次都会吞噬一段记忆。\n【剧情线】主线：找回姐姐。', context_manifest: [], context_stats: {} }
    if (u.endsWith('/ai/outline')) return { reply: JSON.stringify({ core_event: '少年在雨夜发现时间裂隙', goal: '查清姐姐失踪真相', conflict: '守门人阻拦', turn: '裂隙反噬', reveal: '姐姐留下的信号', foreshadow: '旧怀表', emotion: '恐惧中带着期待', hook: '裂隙里传来姐姐的声音' }) }
    if (u.endsWith('/chapters/3')) return { id: 3, title: '第二章 裂隙' }
    return {}
  }
  await P.aiFillChapterDetail(3)
  const ctxCalls = calls.filter(([u]) => u.includes('/ai_context')).map(([u]) => u)
  const outlineCall = calls.find(([u]) => u.endsWith('/ai/outline'))
  const sent = JSON.stringify((outlineCall && outlineCall[1] && outlineCall[1].body && outlineCall[1].body.messages) || [])
  check('AI-DETAIL-1 AI 生成细纲按细纲页选中的章节装配上下文（不是写作台当前章，也不覆盖当前章缓存）',
    ctxCalls.some((u) => /chapter_id=3(&|$)/.test(u)) && !ctxCalls.some((u) => /chapter_id=2(&|$)/.test(u))
      && P.state.aiContext === null,
    JSON.stringify({ ctxCalls, aiContextTouched: P.state.aiContext !== null }))
  check('AI-DETAIL-2 细纲请求包含本作故事基石（概念/主题/三幕/冲突）、服务端装配的设定/剧情线与邻章信息',
    sent.includes('潜入时间裂隙') && sent.includes('成长不是变强而是学会选择')
      && sent.includes('姐姐在雨夜失踪') && sent.includes('每次开裂隙都要牺牲一段记忆')
      && sent.includes('时间裂隙每开启一次都会吞噬一段记忆')
      && sent.includes('第二章 裂隙') && sent.includes('第一章 雨夜') && sent.includes('第三章 守门人')
      && sent.includes('第一卷 · 雨夜') && sent.includes('怀表停在零点'),
    JSON.stringify({ calls: calls.map(([u]) => u), toasts, sent: sent.slice(0, 300) }))
  check('AI-DETAIL-3 模型返回的 8 个细纲字段填入草稿并给出成功提示',
    !!P.state.detailDraft && P.state.detailDraft.core_event === '少年在雨夜发现时间裂隙'
      && P.state.detailDraft.hook === '裂隙里传来姐姐的声音'
      && P.state.detailDraft.goal === '查清姐姐失踪真相'
      && toasts.some((t) => t.includes('AI 细纲已填入')),
    JSON.stringify({ draft: P.state.detailDraft, toasts }))
  // 恢复
  Object.assign(P.state, {
    work: saved.work, chapters: saved.chapters, volumes: saved.volumes, currentChapterId: saved.current,
    detailChapterId: saved.detailId, detailDraft: saved.draft, detailDraftChapterId: saved.draftId,
    apiConfigs: saved.apiConfigs, aiContext: saved.aiContext,
  })
  sandbox.api = saved.api; sandbox.toast = saved.toast
  if (hadBoard) containers['#board-content'] = savedBoard
  else delete containers['#board-content']
}

// ==================== 2026-12-19（G2）：AI 设定修改 / 审阅 / 重生成 / 题材设置 / 红线格式 ====================
{
  // 1) 策略源与兜底同步（防两侧漂移；P0-4b 已逐条比对，这里钉新增规则语义）
  const snap = writingPolicySnapshot();
  const rule = (id) => snap.rules.find((r) => r.id === id) || {};
  check('G2-CANON-1 策略版本递增且新规则就位（有功能闲笔/支线/玩梗/伏笔；world_boundary 改为可补全）',
    snap.version === '2026-12-19.1' && P.WRITING_POLICY_FALLBACK_VERSION === '2026-12-19.1'
      && /有功能的闲笔/.test(rule('allow_human_slack').text || '') && /不设字数或次数配额/.test(rule('allow_human_slack').text || '')
      && /玩梗/.test(rule('protect_human_slack').text || '') && /未闭合的伏笔/.test(rule('protect_human_slack').text || '')
      && /可补全/.test(rule('diag_world_boundary').text || '') && /不要自行判为硬冲突/.test(rule('diag_world_boundary').text || '')
      && !!rule('allow_subplot_touches').scopes?.includes('blueprint') && !!rule('allow_meme_teasing') && !!rule('allow_optional_foreshadow'),
    JSON.stringify({ v: snap.version, ids: snap.rules.map((r) => r.id).filter((id) => /slack|subplot|meme|foreshadow|world_boundary/.test(id)) }));
  const memSrc = fs.readFileSync(path.join(repoRoot, 'ai', 'memory-compress-prompt.mjs'), 'utf8');
  check('G2-CANON-2 记忆压缩提示词以设定库为准（不再"只允许提到这些角色"）',
    /以当前设定库与角色表为准/.test(memSrc) && !/只允许提到这些角色/.test(memSrc));

  // 2) 提示词口径：题材边界 / 叙事手感 / 草稿正典 / 反馈；旧绝对禁令移除
  {
    const savedCtx = P.state.aiContext;
    P.state.aiContext = {
      assembled: '【装配正文】主角林昭。',
      genre_contract: { genre: 'urban', world_mode: 'realistic', source: 'manual', allowed: ['日常'], forbidden: ['超自然', '系统'], block: '题材边界块XYZ：现实都市，禁止超自然。' },
      narrative_blocks: { genre: '题材块G', rhythm: '节奏块R：允许有功能的闲笔，不设配额。', threads: '支线块T：可带 0-1 个触点。', foreshadow: '伏笔块F：自然埋 0-2 条。' },
      canon_feedback: ['上次反馈：别乱加超能力']
    };
    const prose = P.buildAIWritingProsePrompt('续写本章', { scene_goal: '开场', new_foreshadow: '旧怀表', side_touches: '食堂闲聊' }, 2000, {
      canonChangeSet: { id: 9, summary: '成文前概述', items: [{ id: 1, op: 'add', target: 'character', name: '新同学', before_json: '{}', after_json: '{"name":"新同学"}', reason: '蓝图中出现', evidence: '情节点一' }] }
    });
    check('G2-CANON-3 成文提示词带题材边界/叙事手感/草稿正典/反馈，并保留可选的 new_foreshadow/side_touches',
      prose.includes('【题材边界（唯一内容硬门禁）】') && prose.includes('题材边界块XYZ')
        && prose.includes('节奏块R') && prose.includes('支线块T') && prose.includes('伏笔块F')
        && prose.includes('上次反馈：别乱加超能力') && prose.includes('本次草稿设定变更（草稿正典')
        && prose.includes('新同学') && prose.includes('以本块为准')
        && prose.includes('旧怀表') && prose.includes('食堂闲聊'),
      prose.slice(0, 200));
    check('G2-CANON-4 成文提示词移除旧绝对禁令（未登记不许写/先停下报告/不要注水），保留章界与不得为凑字数重复',
      !/不得引入未登记的具名角色/.test(prose) && !/不得新增未登记的具名角色/.test(prose)
        && !/若出现未登记的具名角色\/地点\/妖兽，先停下/.test(prose) && !/不要注水/.test(prose)
        && /不得提前写后续章目标/.test(prose) && /不得为凑字数重复水内容/.test(prose)
        && /题材边界内允许新增角色\/地点\/设定\/伏笔/.test(prose),
      JSON.stringify({ old1: /不得引入未登记的具名角色/.test(prose), old2: /先停下/.test(prose) }));
    const bp = P.buildAIWritingBlueprintPrompt('续写本章', [], 2000, true);
    check('G2-CANON-5 蓝图提示词允许题材内自由补全、含可选字段与题材/叙事块（不含旧"未登记不许写"）',
      bp.includes('题材边界块XYZ') && bp.includes('节奏块R') && bp.includes('"new_foreshadow"') && bp.includes('"side_touches"')
        && !/不得引入未登记的具名角色/.test(bp) && /题材边界内可自由补全新角色/.test(bp),
      bp.slice(bp.indexOf('【题材边界'), bp.indexOf('【题材边界') + 80));
    const review = P.buildAIReviewPrompt('正文');
    check('G2-CANON-6 审稿提示词硬伤口径改为草稿正典/题材边界冲突，并保护有功能闲笔/玩梗/支线/未闭合伏笔',
      review.includes('硬伤口径（2026-12-19）') && review.includes('与本次草稿正典或题材边界冲突')
        && review.includes('题材内新增角色/地点/设定/伏笔不算硬伤')
        && review.includes('保护有功能的闲笔、玩梗、搞笑、腹黑、支线触点与未闭合伏笔')
        && review.includes('题材边界块XYZ') && review.includes('节奏块R'),
      review.slice(review.indexOf('硬伤口径'), review.indexOf('硬伤口径') + 80));
    const q = P.buildAIWriteQualityPrompt('正文', { scene_goal: '开场' });
    const rep = P.buildAIWriteRepairPrompt('正文', ['硬伤一'], { scene_goal: '开场' }, 2000);
    check('G2-CANON-7 质检/修复提示词不再把"未登记实体"当硬伤，且修稿不得新增事实/设定、保护闲笔',
      q.includes('与本次草稿正典或题材边界冲突') && !/新增未登记的具名角色/.test(q)
        && rep.includes('不得新增正文与设定里没有的事实或设定') && rep.includes('不要把有功能的闲笔、玩梗、搞笑、腹黑、支线触点、未闭合伏笔当成低质量冗余删掉')
        && rep.includes('题材边界块XYZ'),
      JSON.stringify({ q: q.includes('未登记实体'), rep: rep.length }));
    P.state.aiContext = savedCtx;
  }

  // 3) 设定修改输出解析 / 提示词协议
  {
    const ok = P.parseCanonChangeOutput('{"summary":"概述","changes":[{"op":"add","target":"character","name":"甲","data":{"name":"甲"},"reason":"r","evidence":"e"}]}');
    const bad = P.parseCanonChangeOutput('这不是 JSON');
    const missing = P.parseCanonChangeOutput('{"summary":"只有摘要"}');
    const arr = P.parseCanonChangeOutput('[1,2]');
    check('G2-CANON-8 设定修改输出解析：合法 JSON 取 changes；非 JSON/缺 changes/数组均判失败',
      ok.ok && ok.summary === '概述' && ok.changes.length === 1 && ok.changes[0].name === '甲'
        && !bad.ok && bad.error === 'not_json_object' && !missing.ok && missing.error === 'missing_changes' && !arr.ok,
      JSON.stringify({ ok: ok.ok, bad: bad.error, missing: missing.error, arr: arr.error }));
    const prePrompt = P.buildAICanonChangePrompt({ phase: 'pre', initial: '用户请求X', blueprint: { scene_goal: '目标Y', plot_points: '点Z' } });
    const postPrompt = P.buildAICanonChangePrompt({ phase: 'post', article: '正文内容Q', changeSet: { id: 3, items: [{ id: 1, op: 'add', target: 'term', name: '词条A', after_json: '{"title":"词条A"}' }] } });
    check('G2-CANON-9 成文前判断提示词含上下文/题材叙事块/反馈/蓝图/用户请求/协议与题材内全权',
      prePrompt.includes('成文前设定修改判断') && prePrompt.includes('已确认的本章蓝图') && prePrompt.includes('目标Y')
        && prePrompt.includes('用户请求X') && prePrompt.includes('"changes"') && prePrompt.includes('题材内你可以自由新增/修改/删除/回收')
        && prePrompt.includes('输出协议') && prePrompt.includes('题材边界'),
      prePrompt.slice(0, 120));
    check('G2-CANON-10 成文后提取提示词含正文/草稿设定/只记录正文真的发生的',
      postPrompt.includes('成文后设定提取') && postPrompt.includes('正文内容Q') && postPrompt.includes('词条A')
        && postPrompt.includes('只记录正文里**实际发生/实际写出**的设定变化') && postPrompt.includes('changes: []'),
      postPrompt.slice(postPrompt.indexOf('提取要求'), postPrompt.indexOf('提取要求') + 80));
  }

  // 4) 结果面板 / 决策收集 / 采纳 body
  {
    const emptyHtml = P.canonChangeSetPanelHtml({ id: 1, items: [] }, {});
    const degradedHtml = P.canonChangeSetPanelHtml({ id: 1, items: [] }, { canonJudgeDegraded: true, canonExtractDegraded: true });
    const panelHtml = P.canonChangeSetPanelHtml({
      id: 9, summary: '概述S', items: [{
        id: 701, seq: 1, op: 'update', target: 'character', name: '林昭',
        before_json: '{"status":"存活"}', after_json: '{"status":"受伤"}', reason: '正文受伤', evidence: '他捂着伤口', author_action: '', author_note: ''
      }]
    }, {});
    check('G2-CANON-11 设定修改面板：空变更集不显示空面板；降级时如实提示；有 items 时逐条显示 op/target/前后/原因/依据与决策控件',
      emptyHtml === '' && degradedHtml.includes('本次未能判断设定修改') && degradedHtml.includes('成文后的设定提取未完成')
        && panelHtml.includes('AI 设定修改（1 项）') && panelHtml.includes('修改') && panelHtml.includes('角色') && panelHtml.includes('林昭')
        && panelHtml.includes('修改前：') && panelHtml.includes('修改后：') && panelHtml.includes('原因：正文受伤') && panelHtml.includes('依据：他捂着伤口')
        && panelHtml.includes('data-canon-action') && panelHtml.includes('data-canon-value') && panelHtml.includes('data-canon-note')
        && panelHtml.includes('接受并采纳正文') && panelHtml.includes('按我的设定重新成书'),
      panelHtml.slice(0, 160));
    // CR-10：remove 项界面不提供“编辑后接受”（服务端会 400 EDIT_NOT_SUPPORTED）。
    const removePanelHtml = P.canonChangeSetPanelHtml({
      id: 9, summary: '删除角色', items: [{
        id: 702, seq: 1, op: 'remove', target: 'character', name: '旧角色',
        before_json: '{"name":"旧角色"}', after_json: '{"name":"旧角色","archived":1}', reason: '已退场',
      }]
    }, {});
    check('G2-CANON-11b CR-10 删除项不提供“编辑后接受”，编辑框禁用并提示改用拒绝',
      !removePanelHtml.includes('value="edit"') && removePanelHtml.includes('value="accept"')
        && removePanelHtml.includes('value="reject"') && removePanelHtml.includes('删除项不支持编辑')
        && /data-canon-value[^>]*disabled/.test(removePanelHtml),
      removePanelHtml.slice(0, 200));

    const savedArticle = P.state.pendingAIArticle;
    const savedQA = sandbox.document.querySelectorAll;
    P.state.pendingAIArticle = { canonChangeSet: { id: 5, items: [{ id: 11, op: 'add', target: 'term', after_json: '{"title":"词条"}' }] } };
    sandbox.document.querySelectorAll = () => [];
    const defaultSel = P.captureCanonSelection();
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '11' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'edit' }, '[data-canon-note]': { value: '作者备注' }, '[data-canon-value]': { value: '{"title":"改后词条"}' } }[s])
    }] : []);
    const editSel = P.captureCanonSelection();
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '11' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'edit' }, '[data-canon-note]': { value: '' }, '[data-canon-value]': { value: '{bad json' } }[s])
    }] : []);
    const badSel = P.captureCanonSelection();
    sandbox.document.querySelectorAll = savedQA;
    P.state.pendingAIArticle = savedArticle;
    check('G2-CANON-12 决策收集：默认接受；编辑值解析为对象并带备注；非法 JSON 明确报错（不关窗不丢输入）',
      defaultSel.ok && defaultSel.changeSetId === 5 && defaultSel.decisions.length === 1 && defaultSel.decisions[0].action === 'accept'
        && editSel.ok && editSel.decisions[0].action === 'edit' && editSel.decisions[0].value.title === '改后词条' && editSel.decisions[0].note === '作者备注'
        && !badSel.ok && /不是合法 JSON/.test(badSel.error),
      JSON.stringify({ def: defaultSel, edit: editSel, bad: badSel.error }));

    // adopt body：带设定决策时追加 canon_change_set_id / canon_decisions；不带时旧 body 形状不变
    const savedApi = sandbox.api; const savedFlush = sandbox.flushEditorSaves; const savedToast = sandbox.toast;
    const adoptBodies = [];
    sandbox.api = async (p, o = {}) => {
      const u = String(p);
      if (u.includes('/novel/adopt')) { adoptBodies.push(o.body); return { ok: true, adopt: { legacy: { events: 0, memories: 0 }, chapter_updated_at: 'v1' } }; }
      if (/\/chapters\/107/.test(u)) return { id: 107, content_hash: 'h1', updated_at: 'v1' };
      if (u.includes('/novel/draft')) return { ok: true };
      return { ok: true };
    };
    sandbox.flushEditorSaves = async () => {};
    sandbox.toast = () => {};
    const savedWorkId = P.state.workId; const savedChapterId = P.state.currentChapterId;
    P.state.workId = 1; P.state.currentChapterId = 107;
    let adoptErr = '';
    try {
      await P.adoptEditorContentImpl({ targetChapterId: 107, html: '<p>正文甲</p>', selectionIds: [], canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'edit', value: { name: '作者定' }, note: '备注' }] });
      await P.adoptEditorContentImpl({ targetChapterId: 107, html: '<p>正文乙</p>', selectionIds: [], adoptKind: 'review_merge' });
    } catch (e) { adoptErr = String(e && e.message); }
    P.state.workId = savedWorkId; P.state.currentChapterId = savedChapterId;
    sandbox.api = savedApi; sandbox.flushEditorSaves = savedFlush; sandbox.toast = savedToast;
    check('G2-CANON-13 adopt 携带 canon_change_set_id/canon_decisions（operation_key 每次新生成）；不带时旧 body 形状不变',
      !adoptErr && adoptBodies.length === 2
        && adoptBodies[0].canon_change_set_id === 77 && Array.isArray(adoptBodies[0].canon_decisions) && adoptBodies[0].canon_decisions[0].action === 'edit'
        && adoptBodies[0].canon_decisions[0].value.name === '作者定' && adoptBodies[0].canon_decisions[0].note === '备注'
        && !!adoptBodies[0].operation_key && adoptBodies[1].operation_key !== adoptBodies[0].operation_key
        && !('canon_change_set_id' in adoptBodies[1]) && !('canon_decisions' in adoptBodies[1]),
      adoptErr || JSON.stringify(adoptBodies.map((b) => ({ id: b.canon_change_set_id, key: b.operation_key }))));

    // 结果弹窗面板渲染 + 按钮（只在有 changeSet items 时出现「按我的设定重新成书」）
    sandbox.api = async () => ({ ok: true });
    sandbox.toast = () => {};
    const savedModalHtml = containers['#modal-root'].innerHTML;
    containers['#modal-root'].innerHTML = '';
    const p1 = sandbox.showAIWritingResult('正文A', null, null, 2000, null, { chapterId: 107, canonChangeSet: { id: 9, items: [{ id: 701, op: 'update', target: 'character', name: '林昭', before_json: '{"status":"存活"}', after_json: '{"status":"受伤"}', reason: '受伤', evidence: '引文' }] } });
    const html1 = String(containers['#modal-root'].innerHTML);
    P.closeModal(); await p1;
    containers['#modal-root'].innerHTML = '';
    const p2 = sandbox.showAIWritingResult('正文B', null, null, 2000, null, { chapterId: 107, canonChangeSet: { id: 9, items: [] } });
    const html2 = String(containers['#modal-root'].innerHTML);
    P.closeModal(); await p2;
    P.state.aiContext && (P.state.aiContext = P.state.aiContext);
    check('G2-CANON-14 结果弹窗：有变更时显示「AI 设定修改（N 项）」与「按我的设定重新成书」；空变更集不显示空面板/按钮',
      html1.includes('AI 设定修改（1 项）') && html1.includes('data-action="ai-writing-revise-canon"')
        && html1.includes('林昭') && html1.includes('修改前：') && html1.includes('修改后：')
        && !html2.includes('AI 设定修改（') && !html2.includes('data-action="ai-writing-revise-canon"'),
      JSON.stringify({ h1: html1.includes('AI 设定修改（1 项）'), h2: html2.includes('AI 设定修改（') }));
    sandbox.api = savedApi; sandbox.toast = savedToast;
    containers['#modal-root'].innerHTML = savedModalHtml;
  }

  // 5) 红线格式适配
  {
    const row = P.redlineRowHtml({ kind: 'format', pattern: 'format:para_dash', note: '格式说明', source: 'https://example.com/a', source_refs: ['S1'], enabled: true });
    check('G2-CANON-15 红线 kind 支持 format（AI 味格式），保留来源与未知字段（data-r-raw），旧类型兼容',
      P.redlineKindLabel('format') === 'AI 味格式' && P.redlineKindLabel('word') === '慎用词' && P.redlineKindLabel('regex') === '句式模式'
        && row.includes('value="format" selected') && row.includes('AI 味格式') && row.includes('data-r-source')
        && row.includes('https://example.com/a') && row.includes('data-r-raw') && row.includes('S1')
        && P.redlineSourceOf({ source_refs: ['a', 'b'] }) === 'a、b' && P.redlineSourceOf({}) === ''
        && P.redlineSourceOf({ sources: [{ id: 's1', url: 'https://example.com/s1', title: '来源一' }] }) === 'https://example.com/s1',
      row.slice(0, 160));
    // 收集时保留界面未编辑的字段（sourced/catalog_key/source_refs/sources 等）：保存 PUT 不丢来源关联。
    const fakeRow = {
      dataset: { rRaw: JSON.stringify({ kind: 'format', pattern: 'format:para_dash', sourced: true, catalog_key: 'k1', source_refs: ['s1'], sources: [{ id: 's1', url: 'https://example.com/s1' }], catalog_version: '1.0.0' }) },
      querySelector: (s) => ({
        '[data-r-kind]': { value: 'format' }, '[data-r-pattern]': { value: 'format:para_dash' },
        '[data-r-note]': { value: '格式说明' }, '[data-r-exceptions]': { value: '' },
        '[data-r-source]': { value: '' }, '[data-r-enabled]': { checked: true }
      }[s])
    };
    const savedRedlineBox = containers['#redline-rows'];
    containers['#redline-rows'] = { querySelectorAll: () => [fakeRow] };
    const collected = P.collectRedlineRows();
    if (savedRedlineBox === undefined) delete containers['#redline-rows']; else containers['#redline-rows'] = savedRedlineBox;
    check('G2-CANON-15b 保存红线时保留 sourced/catalog_key/source_refs/sources 等服务端字段（不因界面未编辑而丢）',
      collected.length === 1 && collected[0].kind === 'format' && collected[0].sourced === true
        && collected[0].catalog_key === 'k1' && collected[0].source_refs[0] === 's1'
        && collected[0].sources[0].url === 'https://example.com/s1' && collected[0].catalog_version === '1.0.0',
      JSON.stringify(collected));
    const fmtHit = P.buildRedlineScanText({ total: 1, hits: [{ kind: 'format', pattern: 'format:para_dash', note: '', count: 1 }] });
    const scanHtml = sandbox.redlineScanSummaryHtml ? sandbox.redlineScanSummaryHtml({ enabled: true, total: 1, hits: [{ kind: 'format', note: '格式说明', count: 2 }] }) : '';
    check('G2-CANON-16 红线命中展示新 kind 不出现 undefined（扫描文本标出 AI 味格式；缺字段有占位）',
      fmtHit.includes('AI 味格式') && fmtHit.includes('format:para_dash') && !fmtHit.includes('undefined')
        && scanHtml.includes('AI 味格式') && !scanHtml.includes('undefined'),
      JSON.stringify({ fmtHit, scanHtml }));
  }

  // 6) 题材/手感设置入口（GET/PUT /novel/genre_contract）
  {
    const savedApi = sandbox.api; const savedToast = sandbox.toast; const savedWorkId = P.state.workId; const savedChapter = P.state.currentChapterId; const savedCtx = P.state.aiContext;
    const calls = [];
    P.state.workId = 2; P.state.currentChapterId = 107; P.state.aiContext = { assembled: 'ctx' };
    sandbox.api = async (p, o = {}) => {
      calls.push({ p: String(p), o });
      if (String(p).includes('/novel/genre_contract') && (o.method || 'GET') === 'GET') {
        return { ok: true, contract: { genre: 'urban', world_mode: 'realistic', source: 'manual', tone: { humor: 'light', meme: 'off', teasing: 'medium', slack: 'high' }, block: '题材边界块ABC' }, feedback: [] };
      }
      if (String(p).includes('/ai_context')) return { assembled: 'ctx', context_manifest: [], context_stats: { truncatedLayers: 0 } };
      return { ok: true };
    };
    sandbox.toast = () => {};
    containers['#modal-root'].innerHTML = '';
    let openErr = '';
    try { await P.handleAction('open-genre-settings', { dataset: { action: 'open-genre-settings' } }); } catch (e) { openErr = e.message; }
    const modalHtml = String(containers['#modal-root'].innerHTML);
    check('G2-CANON-17 题材与手感弹窗读取 GET /novel/genre_contract 并渲染 genre/world_mode/四类 tone 控件',
      !openErr && calls.some((c) => c.p.includes('/novel/genre_contract?work_id=2'))
        && modalHtml.includes('genre-contract-genre') && modalHtml.includes('genre-contract-world-mode')
        && modalHtml.includes('genre-contract-tone-humor') && modalHtml.includes('genre-contract-tone-meme')
        && modalHtml.includes('genre-contract-tone-teasing') && modalHtml.includes('genre-contract-tone-slack')
        && modalHtml.includes('save-genre-settings') && modalHtml.includes('题材边界块ABC'),
      openErr || modalHtml.slice(0, 120));
    // 保存：注册假控件（El 桩不解析 innerHTML）
    const els = [
      mkEl('genre-contract-genre', 'input'), mkEl('genre-contract-world-mode', 'select'),
      mkEl('genre-contract-tone-humor', 'select'), mkEl('genre-contract-tone-meme', 'select'),
      mkEl('genre-contract-tone-teasing', 'select'), mkEl('genre-contract-tone-slack', 'select')
    ];
    els[0].value = 'xuanhuan'; els[1].value = 'high_fantasy';
    els[2].value = 'medium'; els[3].value = 'high'; els[4].value = 'light'; els[5].value = 'off';
    let saveErr = '';
    try { await P.handleAction('save-genre-settings', { dataset: { action: 'save-genre-settings' } }); } catch (e) { saveErr = e.message; }
    const put = calls.find((c) => c.p === '/novel/genre_contract' && c.o && c.o.method === 'PUT');
    const ctxRefresh = calls.find((c) => c.p.includes('/ai_context') && c.p.includes('stage=draft'));
    els.forEach((el, i) => { const id = ['genre-contract-genre', 'genre-contract-world-mode', 'genre-contract-tone-humor', 'genre-contract-tone-meme', 'genre-contract-tone-teasing', 'genre-contract-tone-slack'][i]; registered.delete('#' + id); });
    P.state.workId = savedWorkId; P.state.currentChapterId = savedChapter; P.state.aiContext = savedCtx;
    sandbox.api = savedApi; sandbox.toast = savedToast;
    check('G2-CANON-18 保存题材/手感：PUT 带 genre/world_mode/四类 tone，保存后刷新上下文（stage=draft）',
      !saveErr && !!put && put.o.body.work_id === 2 && put.o.body.genre === 'xuanhuan' && put.o.body.world_mode === 'high_fantasy'
        && put.o.body.tone.humor === 'medium' && put.o.body.tone.meme === 'high' && put.o.body.tone.teasing === 'light' && put.o.body.tone.slack === 'off'
        && !!ctxRefresh,
      saveErr || JSON.stringify({ put: put && put.o.body, refresh: !!ctxRefresh }));
  }

  // 7) 手动 AI 写作链路：成文前判断 → 建 change set → 成文 → 成文后提取 PATCH → 审阅 → revise 重生成
  {
    const saved = {
      api: sandbox.api, toast: sandbox.toast, directAIWrite: sandbox.directAIWrite, streamAIDirectWrite: sandbox.streamAIDirectWrite,
      verifyAIDraft: sandbox.verifyAIDraft, runHarnessJob: sandbox.runHarnessJob, showBlueprintConfirm: sandbox.showBlueprintConfirm,
      showAIWritingResult: sandbox.showAIWritingResult, applyAIWritingArticle: sandbox.applyAIWritingArticle,
      showAITaskProgress: sandbox.showAITaskProgress, reportClientLog: sandbox.reportClientLog,
      workId: P.state.workId, work: P.state.work, currentChapterId: P.state.currentChapterId, chapters: P.state.chapters,
      apiConfigs: P.state.apiConfigs, activeConfigId: P.state.activeConfigId, aiContext: P.state.aiContext,
      aiTaskRunning: P.state.aiTaskRunning, aiWritePipelineRunning: P.state.aiWritePipelineRunning
    };
    const prevEditor = containers['#editor-content'];
    const editor = mkEl('editor-content', 'div');
    editor.innerHTML = '<p>原文</p>'; editor.dataset = { chapterId: '107' };
    containers['#editor-content'] = editor;
    P.state.workId = 2; P.state.work = { id: 2, title: '测试作品' }; P.state.currentChapterId = 107;
    P.state.chapters = [{ id: 107, title: '第107章', target_words: 2500, content: '<p>原文</p>' }];
    P.state.aiContext = null; P.state.aiTaskRunning = false; P.state.aiWritePipelineRunning = false;
    P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
    P.state.activeConfigId = 1;
    const toasts = []; sandbox.toast = (m) => { toasts.push(String(m)); };
    sandbox.reportClientLog = () => {};
    sandbox.showAITaskProgress = () => ({ note() {}, close() {}, track: () => () => {}, runCancel() {}, update() {}, setCancel() {} });

    const directPrompts = [];
    const preJson = { summary: '成文前概述', changes: [{ op: 'add', target: 'character', name: '新同学', data: { name: '新同学', status: '普通学生' }, reason: '蓝图中出现新同学', evidence: '蓝图情节点一' }] };
    const postJson = { summary: '成文后概述', changes: [{ op: 'update', target: 'character', name: '主角', data: { name: '主角', status: '受伤' }, reason: '正文写了受伤', evidence: '他捂着伤口' }] };
    const bp = { scene_goal: '雨夜摊牌', plot_points: '对峙', conflicts: '旧账', character_changes: '主角动摇', hook: '门外有人', references: '', new_foreshadow: '旧怀表', side_touches: '食堂闲聊' };
    sandbox.directAIWrite = async (messages) => {
      const prompt = String((messages && messages[0] && messages[0].content) || '');
      directPrompts.push(prompt);
      if (prompt.includes('成文前设定修改判断')) return JSON.stringify(preJson);
      if (prompt.includes('成文后设定提取')) return JSON.stringify(postJson);
      if (prompt.includes('第一行必须严格是【蓝图】')) return `【蓝图】\n${JSON.stringify(bp)}`;
      return '';
    };
    let confirmBp = null;
    sandbox.showBlueprintConfirm = async (b) => { confirmBp = { ...b }; return { ...b, skip: false, target_words: 2500 }; };
    const prosePrompts = [];
    const proseTexts = ['正文A：他捂着伤口走出门。', '正文B：按作者设定重写的正文。'];
    let proseIdx = 0;
    sandbox.streamAIDirectWrite = async (body) => {
      prosePrompts.push(String((body && body.messages && body.messages[0] && body.messages[0].content) || ''));
      const text = proseTexts[Math.min(proseIdx, proseTexts.length - 1)]; proseIdx += 1;
      return { text, via: 'direct', scan: { enabled: true, total: 0, hits: [] }, proposals: null, usage: null };
    };
    sandbox.runHarnessJob = async () => ({ output: '' });
    sandbox.verifyAIDraft = async () => ({ pass: true, verdict: 'pass', issues: [], deferred: [], beats: [], blocked: false });
    const apiCalls = [];
    const ctxStub = {
      assembled: '【装配正文】主角林昭。',
      genre_contract: { genre: 'urban', world_mode: 'realistic', block: '题材边界块XYZ', allowed: ['日常'], forbidden: ['超自然'], source: 'manual' },
      narrative_blocks: { rhythm: '节奏块R', threads: '支线块T', foreshadow: '伏笔块F' },
      canon_feedback: ['上次反馈：别乱加超能力'],
      context_manifest: [], context_stats: { truncatedLayers: 0 }
    };
    sandbox.api = async (p, o = {}) => {
      const u = String(p); const method = String((o && o.method) || 'GET').toUpperCase();
      apiCalls.push({ u, method, body: o && o.body });
      if (u.includes('/ai_context')) return ctxStub;
      if (u.includes('/novel/chapter_blueprint')) return { ok: true };
      if (u === '/novel/canon/change-sets' && method === 'POST') {
        return { ok: true, change_set: { id: 77, status: 'draft', revision: 1, summary: preJson.summary, items: [{ id: 701, seq: 1, op: 'add', target: 'character', name: '新同学', before_json: '{}', after_json: JSON.stringify(preJson.changes[0].data), reason: '蓝图中出现新同学', evidence: '蓝图情节点一' }] } };
      }
      if (u === '/novel/canon/change-sets/77' && method === 'PATCH') {
        return { ok: true, change_set: { id: 77, status: 'draft', revision: 1, summary: postJson.summary, items: [
          { id: 701, seq: 1, op: 'add', target: 'character', name: '新同学', before_json: '{}', after_json: JSON.stringify(preJson.changes[0].data), reason: '蓝图中出现新同学', evidence: '蓝图情节点一' },
          { id: 702, seq: 2, op: 'update', target: 'character', name: '主角', before_json: '{}', after_json: JSON.stringify(postJson.changes[0].data), reason: '正文写了受伤', evidence: '他捂着伤口' }
        ] } };
      }
      if (u === '/novel/canon/change-sets/77/revise' && method === 'POST') {
        return { ok: true, change_set: { id: 78, status: 'draft', revision: 2, summary: '作者修订', items: [
          { id: 801, seq: 1, op: 'add', target: 'character', name: '新同学（作者定）', before_json: '{}', after_json: '{"name":"新同学（作者定）"}', reason: '作者编辑', evidence: '蓝图情节点一' },
          { id: 802, seq: 2, op: 'update', target: 'character', name: '主角', before_json: '{}', after_json: JSON.stringify(postJson.changes[0].data), reason: '正文写了受伤', evidence: '他捂着伤口' }
        ] }, feedback: [{ action: 'edit', target: 'character', author_note: '改成这样', author_value: { name: '新同学（作者定）' } }] };
      }
      if (u === '/novel/canon/change-sets/78' && method === 'PATCH') {
        return { ok: true, change_set: { id: 78, status: 'draft', revision: 2, summary: '作者修订', items: [
          { id: 801, seq: 1, op: 'add', target: 'character', name: '新同学（作者定）', before_json: '{}', after_json: '{"name":"新同学（作者定）"}', reason: '作者编辑', evidence: '蓝图情节点一' }
        ] } };
      }
      if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
      if (u.includes('/ai/eval')) return { ok: true };
      return { ok: true };
    };
    const resultCalls = [];
    sandbox.showAIWritingResult = async (article, scan, proposals, target, jobId, meta) => {
      resultCalls.push({ article, meta });
      if (resultCalls.length === 1) {
        P.state.pendingCanonRevise = {
          changeSetId: Number(meta.canonChangeSet && meta.canonChangeSet.id),
          decisions: [{ item_id: 701, action: 'edit', value: { name: '新同学（作者定）' }, note: '改成这样' }],
          note: '整体备注'
        };
        return 'revise_canon';
      }
      return 'replace';
    };
    const applied = [];
    sandbox.applyAIWritingArticle = async (...a) => { applied.push(a); };
    let flowErr = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { flowErr = e.message; }

    const preJudgePrompt = directPrompts.find((x) => x.includes('成文前设定修改判断')) || '';
    const postJudgePrompts = directPrompts.filter((x) => x.includes('成文后设定提取'));
    const createCall = apiCalls.find((c) => c.u === '/novel/canon/change-sets' && c.method === 'POST');
    const patch77 = apiCalls.find((c) => c.u === '/novel/canon/change-sets/77' && c.method === 'PATCH');
    const reviseCall = apiCalls.find((c) => c.u === '/novel/canon/change-sets/77/revise');
    check('G2-CANON-19 蓝图确认后调用一次成文前设定修改判断（含上下文/题材/叙事块/反馈/蓝图/请求，协议 JSON）',
      !flowErr && directPrompts.filter((x) => x.includes('成文前设定修改判断')).length === 1
        && preJudgePrompt.includes('题材边界块XYZ') && preJudgePrompt.includes('节奏块R')
        && preJudgePrompt.includes('上次反馈：别乱加超能力') && preJudgePrompt.includes('已确认的本章蓝图')
        && preJudgePrompt.includes('雨夜摊牌') && preJudgePrompt.includes('续写本章')
        && preJudgePrompt.includes('"changes"') && preJudgePrompt.includes('题材内你可以自由新增/修改/删除/回收'),
      flowErr || preJudgePrompt.slice(0, 100));
    check('G2-CANON-20 蓝图可选字段 new_foreshadow/side_touches 经解析与确认保留',
      !!confirmBp && confirmBp.new_foreshadow === '旧怀表' && confirmBp.side_touches === '食堂闲聊',
      JSON.stringify({ nf: confirmBp && confirmBp.new_foreshadow, st: confirmBp && confirmBp.side_touches }));
    check('G2-CANON-21 创建 manual change set（带成文前 changes），成文提示词按草稿正典写且带题材/叙事/反馈',
      !!createCall && createCall.body.mode === 'manual' && createCall.body.work_id === 2 && createCall.body.chapter_id === 107
        && createCall.body.summary === '成文前概述' && createCall.body.changes[0].name === '新同学'
        && prosePrompts.length >= 1
        && prosePrompts[0].includes('本次草稿设定变更（草稿正典') && prosePrompts[0].includes('新同学')
        && prosePrompts[0].includes('题材边界块XYZ') && prosePrompts[0].includes('节奏块R') && prosePrompts[0].includes('支线块T') && prosePrompts[0].includes('伏笔块F')
        && prosePrompts[0].includes('上次反馈：别乱加超能力') && prosePrompts[0].includes('旧怀表') && prosePrompts[0].includes('食堂闲聊'),
      JSON.stringify({ create: createCall && createCall.body && createCall.body.summary, prose: prosePrompts[0] && prosePrompts[0].slice(0, 60) }));
    check('G2-CANON-22 成文后调用设定提取（输入正文+题材+当前变更集），PATCH append_changes 追加且面板 meta 带完整 change_set',
      postJudgePrompts.length >= 1 && postJudgePrompts[0].includes('正文A：他捂着伤口走出门。') && postJudgePrompts[0].includes('新同学')
        && !!patch77 && patch77.body.append_changes[0].name === '主角' && patch77.body.append_changes[0].data.status === '受伤'
        && resultCalls.length === 2 && resultCalls[0].meta.canonChangeSet && resultCalls[0].meta.canonChangeSet.id === 77
        && resultCalls[0].meta.canonChangeSet.items.length === 2 && resultCalls[0].meta.canonJudgeDegraded === false && resultCalls[0].meta.canonExtractDegraded === false,
      JSON.stringify({ post: postJudgePrompts.length, patch: patch77 && patch77.body, rc: resultCalls.length, cs: resultCalls[0] && resultCalls[0].meta.canonChangeSet && resultCalls[0].meta.canonChangeSet.id }));
    check('G2-CANON-23 「按我的设定重新成书」：revise 带决策/编辑值/备注 → 用新 items + 反馈重生成正文（不重走蓝图确认）→ 再次弹出审阅',
      !!reviseCall && reviseCall.body.decisions[0].item_id === 701 && reviseCall.body.decisions[0].action === 'edit'
        && reviseCall.body.decisions[0].value.name === '新同学（作者定）' && reviseCall.body.decisions[0].note === '改成这样'
        && reviseCall.body.note === '整体备注'
        && prosePrompts.length === 2 && prosePrompts[1].includes('新同学（作者定）')
        && prosePrompts[1].includes('作者对 AI 设定修改的反馈') && prosePrompts[1].includes('改成这样')
        && resultCalls.length === 2 && resultCalls[1].meta.canonChangeSet && resultCalls[1].meta.canonChangeSet.id === 78
        && applied.length === 1 && applied[0][0] === 'replace' && applied[0][1] === '正文B：按作者设定重写的正文。',
      JSON.stringify({ revise: reviseCall && reviseCall.body, proseCount: prosePrompts.length, applied: applied.length, rc: resultCalls.length }));

    // 降级路径：判断/提取失败不阻断成文，但如实提示
    const saved2 = {
      directAIWrite: sandbox.directAIWrite, streamAIDirectWrite: sandbox.streamAIDirectWrite,
      verifyAIDraft: sandbox.verifyAIDraft, showBlueprintConfirm: sandbox.showBlueprintConfirm,
      showAIWritingResult: sandbox.showAIWritingResult, applyAIWritingArticle: sandbox.applyAIWritingArticle,
      api: sandbox.api, toast: sandbox.toast
    };
    sandbox.showBlueprintConfirm = async (b) => ({ ...b, skip: false, target_words: 2000 });
    sandbox.streamAIDirectWrite = async () => ({ text: '降级正文。', via: 'direct', scan: { enabled: true, total: 0, hits: [] }, proposals: null, usage: null });
    sandbox.verifyAIDraft = async () => ({ pass: true, verdict: 'pass', issues: [], deferred: [], beats: [], blocked: false });
    const runDegrade = async (mode) => {
      const toasts2 = [];
      const results = [];
      const applied2 = [];
      sandbox.toast = (m) => { toasts2.push(String(m)); };
      sandbox.directAIWrite = async (messages) => {
        const prompt = String((messages && messages[0] && messages[0].content) || '');
        if (prompt.includes('第一行必须严格是【蓝图】')) return `【蓝图】\n${JSON.stringify({ scene_goal: '目标', plot_points: '点' })}`;
        if (mode === 'judge_fail') return '这不是 JSON';
        // create_fail：成文前判断成功（随后建集 404），成文后提取失败
        if (prompt.includes('成文前设定修改判断')) return JSON.stringify(preJson);
        return '这不是 JSON';
      };
      sandbox.api = async (p, o = {}) => {
        const u = String(p);
        if (u.includes('/ai_context')) return ctxStub;
        if (u.includes('/novel/canon/change-sets')) { const e = new Error('canon 接口不可用'); e.status = 404; throw e; }
        if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
        return { ok: true };
      };
      sandbox.showAIWritingResult = async (article, scan, proposals, target, jobId, meta) => { results.push(meta); return 'insert'; };
      sandbox.applyAIWritingArticle = async (...a) => { applied2.push(a); };
      let err = '';
      try { await P.performToolbarAIWrite('续写本章'); } catch (e) { err = e.message; }
      return { toasts: toasts2, results, applied: applied2, err };
    };
    const degJudge = await runDegrade('judge_fail');
    check('G2-CANON-24 成文前判断失败不阻断成文：toast 如实提示「本次未能判断设定修改」，面板 meta 标记降级',
      !degJudge.err && degJudge.results.length === 1 && degJudge.applied.length === 1
        && degJudge.toasts.some((t) => t.includes('本次未能判断设定修改'))
        && degJudge.toasts.some((t) => t.includes('成文后设定提取未能完成'))
        && degJudge.results[0].canonChangeSet === null && degJudge.results[0].canonJudgeDegraded === true && degJudge.results[0].canonExtractDegraded === true,
      degJudge.err || JSON.stringify({ toasts: degJudge.toasts, meta: degJudge.results[0] && { j: degJudge.results[0].canonJudgeDegraded, e: degJudge.results[0].canonExtractDegraded } }));
    const degCreate = await runDegrade('create_fail');
    check('G2-CANON-25 建集失败/成文后提取失败不阻断成文：如实提示"设定修改草稿未能保存/提取未完成"，不伪造 change_set',
      !degCreate.err && degCreate.results.length === 1 && degCreate.applied.length === 1
        && degCreate.toasts.some((t) => t.includes('设定修改草稿未能保存到设定库'))
        && degCreate.toasts.some((t) => t.includes('成文后设定提取未能完成'))
        && degCreate.results[0].canonChangeSet === null && degCreate.results[0].canonJudgeDegraded === false && degCreate.results[0].canonExtractDegraded === true,
      degCreate.err || JSON.stringify({ toasts: degCreate.toasts, meta: degCreate.results[0] && { j: degCreate.results[0].canonJudgeDegraded, e: degCreate.results[0].canonExtractDegraded } }));

    // 恢复
    sandbox.api = saved.api; sandbox.toast = saved.toast; sandbox.directAIWrite = saved.directAIWrite;
    sandbox.streamAIDirectWrite = saved.streamAIDirectWrite; sandbox.verifyAIDraft = saved.verifyAIDraft;
    sandbox.runHarnessJob = saved.runHarnessJob; sandbox.showBlueprintConfirm = saved.showBlueprintConfirm;
    sandbox.showAIWritingResult = saved.showAIWritingResult; sandbox.applyAIWritingArticle = saved.applyAIWritingArticle;
    sandbox.showAITaskProgress = saved.showAITaskProgress; sandbox.reportClientLog = saved.reportClientLog;
    sandbox.toast = saved.toast;
    P.state.workId = saved.workId; P.state.work = saved.work; P.state.currentChapterId = saved.currentChapterId;
    P.state.chapters = saved.chapters; P.state.apiConfigs = saved.apiConfigs; P.state.activeConfigId = saved.activeConfigId;
    P.state.aiContext = saved.aiContext; P.state.aiTaskRunning = saved.aiTaskRunning; P.state.aiWritePipelineRunning = saved.aiWritePipelineRunning;
    if (prevEditor === undefined) delete containers['#editor-content']; else containers['#editor-content'] = prevEditor;
  }
}

// ==================== 2026-12-19（task-2）：前端状态机 / 提示词 / canon 决策 / 归档角色 补修断言 ====================
// 对应代码审查报告 CR-04/05/06/20/27/28/29/31/32/13（前端部分）、P3-06/10/13。
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const savedGlobal = {
    api: sandbox.api, toast: sandbox.toast, directAIWrite: sandbox.directAIWrite, streamAIDirectWrite: sandbox.streamAIDirectWrite,
    verifyAIDraft: sandbox.verifyAIDraft, runHarnessJob: sandbox.runHarnessJob, showBlueprintConfirm: sandbox.showBlueprintConfirm,
    showAIWritingResult: sandbox.showAIWritingResult, applyAIWritingArticle: sandbox.applyAIWritingArticle,
    showAITaskProgress: sandbox.showAITaskProgress, reportClientLog: sandbox.reportClientLog,
    askAIQuestion: sandbox.askAIQuestion, openModal: sandbox.openModal, closeModal: sandbox.closeModal,
    flushEditorSaves: sandbox.flushEditorSaves, render: sandbox.render, confirm: sandbox.confirm,
  };
  const savedState = {
    workId: P.state.workId, work: P.state.work, currentChapterId: P.state.currentChapterId, chapters: P.state.chapters,
    apiConfigs: P.state.apiConfigs, activeConfigId: P.state.activeConfigId, aiContext: P.state.aiContext,
    aiTaskRunning: P.state.aiTaskRunning, aiWritePipelineRunning: P.state.aiWritePipelineRunning,
    pendingAIFinal: P.state.pendingAIFinal, pendingAIArticle: P.state.pendingAIArticle, pendingCanonSelection: P.state.pendingCanonSelection,
    pendingCanonRevise: P.state.pendingCanonRevise, pendingReviewDiff: P.state.pendingReviewDiff,
    pendingProposalSelection: P.state.pendingProposalSelection, pendingReview: P.state.pendingReview,
    activeCanonDraft: P.state.activeCanonDraft, showArchivedCharacters: P.state.showArchivedCharacters,
    characters: P.state.characters, relations: P.state.relations, plotlines: P.state.plotlines,
    plotlineCharacters: P.state.plotlineCharacters, currentCharacterId: P.state.currentCharacterId,
  };
  const prevEditor = containers['#editor-content'];
  const editor = mkEl('editor-content', 'div');
  editor.innerHTML = '<p>原文</p>';
  editor.dataset = { chapterId: '107' };
  containers['#editor-content'] = editor;
  const stopBar = mkEl('ai-write-stop-bar', 'div');
  stopBar.hidden = true;

  const baseCtxStub = {
    assembled: '【装配正文】主角林昭。',
    genre_contract: { genre: 'urban', world_mode: 'realistic', block: '题材边界块XYZ', allowed: ['日常'], forbidden: ['超自然'], source: 'manual' },
    narrative_blocks: { rhythm: '节奏块R', threads: '支线块T', foreshadow: '伏笔块F' },
    canon_feedback: [], context_manifest: [], context_stats: { truncatedLayers: 0 }
  };
  const bpStub = { scene_goal: '雨夜摊牌', plot_points: '对峙', conflicts: '旧账', character_changes: '主角动摇', hook: '门外有人', references: '' };
  const preJson = { summary: '成文前概述', changes: [{ op: 'add', target: 'character', name: '新同学', data: { name: '新同学', status: '普通学生' }, reason: '蓝图', evidence: '点一' }] };
  const postJson = { summary: '成文后概述', changes: [{ op: 'update', target: 'character', name: '主角', data: { name: '主角', status: '受伤' }, reason: '受伤', evidence: '他捂着伤口' }] };

  const csFor = (id) => {
    const rev = Number(id) > 77 ? Number(id) - 76 : 1;
    return {
      id, status: 'draft', revision: rev, summary: rev > 1 ? '作者修订' : preJson.summary,
      items: rev > 1
        ? [
          { id: id * 10 + 1, seq: 1, op: 'add', target: 'character', name: '新同学（作者定）', before_json: '{}', after_json: '{"name":"新同学（作者定）"}', reason: '作者编辑', evidence: '点一' },
          { id: id * 10 + 2, seq: 2, op: 'update', target: 'character', name: '主角', before_json: '{}', after_json: JSON.stringify(postJson.changes[0].data), reason: '受伤', evidence: '他捂着伤口' }
        ]
        : [
          { id: 701, seq: 1, op: 'add', target: 'character', name: '新同学', before_json: '{}', after_json: JSON.stringify(preJson.changes[0].data), reason: '蓝图', evidence: '点一' },
          { id: 702, seq: 2, op: 'update', target: 'character', name: '主角', before_json: '{}', after_json: JSON.stringify(postJson.changes[0].data), reason: '受伤', evidence: '他捂着伤口' }
        ]
    };
  };

  // 启动一次「已确认蓝图 → 设定判断 → 建集 → 成文 → 质检 → 提取 → 结果弹窗」的完整手动管线所需桩。
  const setupPipeline = (opts = {}) => {
    const rec = { toasts: [], evalPosts: [], api: [], applies: [], results: [], discards: [], revises: [], adopts: [] };
    P.state.workId = 2; P.state.work = { id: 2, title: '第2部' };
    P.state.currentChapterId = 107;
    P.state.chapters = [{ id: 107, title: '第107章', target_words: 2500, content: '<p>原文</p>' }];
    P.state.aiContext = { ...baseCtxStub };
    P.state.aiTaskRunning = false; P.state.aiWritePipelineRunning = false;
    P.state.apiConfigs = [{ id: 1, api_key: 'sk-test', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', temperature: 0.8, max_tokens: 4096 }];
    P.state.activeConfigId = 1;
    P.state.pendingAIFinal = null; P.state.pendingAIArticle = null; P.state.pendingCanonSelection = null;
    P.state.pendingCanonRevise = null; P.state.pendingReviewDiff = null; P.state.pendingProposalSelection = null;
    P.state.pendingReview = null; P.state.activeCanonDraft = null;
    stopBar.hidden = true;
    sandbox.toast = (m) => rec.toasts.push(String(m));
    sandbox.reportClientLog = () => {};
    sandbox.openModal = savedGlobal.openModal;
    sandbox.closeModal = savedGlobal.closeModal;
    sandbox.showAITaskProgress = () => ({ note() {}, close() {}, track: () => () => {}, runCancel() {}, update() {}, setCancel() {} });
    sandbox.directAIWrite = opts.directAIWrite || (async (messages) => {
      const prompt = String((messages && messages[0] && messages[0].content) || '');
      if (prompt.includes('第一行必须严格是【蓝图】')) return `【蓝图】\n${JSON.stringify(bpStub)}`;
      if (prompt.includes('成文前设定修改判断')) return JSON.stringify(preJson);
      if (prompt.includes('成文后设定提取')) return JSON.stringify(postJson);
      return '';
    });
    sandbox.streamAIDirectWrite = async () => ({ text: '正文A：他捂着伤口走出门。', via: 'direct', scan: { enabled: true, total: 0, hits: [] }, proposals: null, usage: null });
    sandbox.verifyAIDraft = async () => ({ pass: true, verdict: 'pass', issues: [], deferred: [], beats: [], blocked: false });
    sandbox.showBlueprintConfirm = async (b) => ({ ...b, skip: false, target_words: 2500 });
    sandbox.runHarnessJob = async () => ({ output: '' });
    sandbox.askAIQuestion = async () => ({ type: 'skip' });
    sandbox.applyAIWritingArticle = async (...a) => { rec.applies.push(a); if (opts.applyImpl) return opts.applyImpl(...a); };
    sandbox.showAIWritingResult = opts.useRealResult
      ? savedGlobal.showAIWritingResult
      : (async (article, scan, proposals, target, jobId, meta) => {
        rec.results.push({ article, meta });
        return opts.resultModes ? opts.resultModes[Math.min(rec.results.length - 1, opts.resultModes.length - 1)] : 'replace';
      });
    sandbox.api = async (url, o = {}) => {
      const u = String(url); const method = String((o && o.method) || 'GET').toUpperCase();
      rec.api.push({ u, method, body: o && o.body });
      if (u.includes('/ai_context')) return { ...baseCtxStub };
      if (u.includes('/chapters/107')) return { id: 107, content: '<p>原文</p>', content_hash: 'H1', updated_at: 'T1' };
      if (u.includes('/novel/chapter_blueprint')) return { ok: true };
      if (u === '/novel/canon/change-sets' && method === 'POST') return { ok: true, change_set: csFor(77) };
      let m = /^\/novel\/canon\/change-sets\/(\d+)$/.exec(u);
      if (m && method === 'PATCH') return { ok: true, change_set: csFor(Number(m[1])) };
      m = /^\/novel\/canon\/change-sets\/(\d+)\/revise$/.exec(u);
      if (m && method === 'POST') {
        rec.revises.push({ id: Number(m[1]), body: o.body });
        if (opts.reviseFailOnce && rec.revises.length === 1) { const e = new Error('模拟修订失败'); e.status = 500; throw e; }
        const newId = Number(m[1]) + 1;
        return { ok: true, change_set: csFor(newId), feedback: [{ action: 'note', target: 'character', author_note: '作者备注', author_value: { name: '新同学（作者定）' } }] };
      }
      m = /^\/novel\/canon\/change-sets\/(\d+)\/discard$/.exec(u);
      if (m && method === 'POST') { rec.discards.push(Number(m[1])); return { ok: true }; }
      if (u.includes('/novel/adopt')) { rec.adopts.push(o.body); return { ok: true, adopt: { legacy: { events: 0, memories: 0 }, chapter_updated_at: 'v2' } }; }
      if (u.includes('/novel/review') && method === 'PUT') return { ok: true, review_id: 1, findings_accepted: 0, findings_rejected: 0, findings_shape_defects: 0, findings_state: 'empty', quote_base: {} };
      if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
      if (u.includes('/novel/continuity_guard')) return { ok: true, findings: [] };
      if (u.includes('/ai/eval')) { rec.evalPosts.push(o.body); return { ok: true }; }
      if (u.includes('/novel/draft')) return { ok: true };
      return { ok: true };
    };
    return rec;
  };

  // ---------- CR-04：结果弹窗打开时点「停止本次写作」→ 取消收口、互斥释放、停止条隐藏、后续 apply 被拒 ----------
  {
    const rec = setupPipeline({ useRealResult: true });
    containers['#modal-root'].innerHTML = '';
    const p = P.performToolbarAIWrite('续写本章');
    let opened = false;
    for (let i = 0; i < 200 && !opened; i += 1) {
      await sleep(10);
      opened = String(containers['#modal-root'].innerHTML).includes('AI 写作结果');
    }
    const runningBefore = P.state.aiWritePipelineRunning === true && stopBar.hidden === false && typeof P.state.pendingAIFinal === 'function';
    const pendingBefore = P.state.pendingAIFinal;
    await P.handleAction('ai-write-stop', { dataset: { action: 'ai-write-stop' } }, {});
    let settled = 'pending';
    await Promise.race([p.then(() => { settled = 'resolved'; }), sleep(1200).then(() => { settled = 'timeout'; })]);
    // 取消之后即使再点「替换当前正文」，也不得再采纳已取消的正文/设定
    await P.handleAction('ai-writing-replace', { dataset: { action: 'ai-writing-replace' } }, {});
    await sleep(30);
    check('CR-04 结果弹窗打开时「停止本次写作」：Promise 以取消收口、互斥释放、停止条隐藏、草稿清理、已取消稿不能再被采纳',
      opened && runningBefore && !!pendingBefore && settled === 'resolved'
        && P.state.aiWritePipelineRunning === false && stopBar.hidden === true
        && P.state.pendingAIFinal === null && P.state.activeCanonDraft === null
        && rec.discards.includes(77) && rec.adopts.length === 0 && rec.applies.length === 0
        && rec.toasts.some((t) => t.includes('已取消 AI 写作')),
      JSON.stringify({ opened, runningBefore, settled, running: P.state.aiWritePipelineRunning, barHidden: stopBar.hidden, pending: P.state.pendingAIFinal === null, discards: rec.discards, adopts: rec.adopts.length, applies: rec.applies.length, toasts: rec.toasts.slice(-3) }));
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- CR-05 + CR-06：先审稿再应用 → 结果 Promise 收口/互斥释放；审稿 prompt 注入草稿正典与决策 ----------
  {
    const rec = setupPipeline({ useRealResult: true });
    const reviewJobs = [];
    sandbox.runHarnessJob = async (job, label) => {
      reviewJobs.push({ job, label });
      return { output: JSON.stringify({ summary: '总评', issues: ['问题一'], strengths: [], deferred: [] }), job_id: 'job-rev-1' };
    };
    containers['#modal-root'].innerHTML = '';
    const p = P.performToolbarAIWrite('续写本章');
    let opened = false;
    for (let i = 0; i < 200 && !opened; i += 1) {
      await sleep(10);
      opened = String(containers['#modal-root'].innerHTML).includes('AI 写作结果');
    }
    const savedQSA = sandbox.document.querySelectorAll;
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '701' },
      querySelector: (s) => ({
        '[data-canon-action]': { value: 'edit' },
        '[data-canon-note]': { value: '改成这样' },
        '[data-canon-value]': { value: '{"name":"新同学（作者定）"}' }
      }[s])
    }] : []);
    await P.handleAction('ai-writing-review', { dataset: { action: 'ai-writing-review' } }, {});
    sandbox.document.querySelectorAll = savedQSA;
    let settled = 'pending';
    await Promise.race([p.then(() => { settled = 'resolved'; }), sleep(1200).then(() => { settled = 'timeout'; })]);
    const afterPipeline = {
      running: P.state.aiWritePipelineRunning, barHidden: stopBar.hidden, activeDraft: P.state.activeCanonDraft,
      pendingFinal: P.state.pendingAIFinal, selection: P.state.pendingCanonSelection,
    };
    // 等审稿流程跑完（它是 fire-and-forget 异步继续的）
    let reviewDone = false;
    for (let i = 0; i < 200 && !reviewDone; i += 1) {
      await sleep(10);
      reviewDone = !!(P.state.pendingReview && P.state.pendingReview.review);
    }
    const reviewPrompt = String((reviewJobs[0] && reviewJobs[0].job && reviewJobs[0].job.prompt) || '');
    const reviewInfo = P.state.pendingReview && P.state.pendingReview.info;
    check('CR-05/NR-10 「先审稿再应用」resolve 结果 Promise：互斥释放、停止条隐藏、activeCanonDraft 清空；设定决策随 info 显式透传、不留全局残留',
      opened && settled === 'resolved'
        && afterPipeline.running === false && afterPipeline.barHidden === true && afterPipeline.activeDraft === null
        && afterPipeline.pendingFinal === null
        // NR-10：不再把选择放进全局 pendingCanonSelection（生命周期泄漏源）；审稿链靠 info 里的 canonChangeSet/canonDecisions 透传
        && afterPipeline.selection === null
        && rec.discards.length === 0,
      JSON.stringify({ opened, settled, ...afterPipeline, discards: rec.discards }));
    check('CR-06 审稿 prompt 注入本次草稿正典（含作者决策/备注）；审稿 info 与 pendingReview 带同一份决策',
      reviewDone && reviewPrompt.includes('本次草稿设定变更（草稿正典，审稿以此为准')
        && reviewPrompt.includes('新同学') && reviewPrompt.includes('作者改为') && reviewPrompt.includes('作者备注：改成这样')
        && reviewPrompt.includes('本块是草稿正典：审稿以它为准')
        && !!reviewInfo && reviewInfo.canonChangeSet && reviewInfo.canonChangeSet.id === 77
        && Array.isArray(reviewInfo.canonDecisions) && reviewInfo.canonDecisions[0].item_id === 701 && reviewInfo.canonDecisions[0].action === 'edit',
      JSON.stringify({ reviewDone, hasBlock: reviewPrompt.includes('本次草稿设定变更（草稿正典，审稿以此为准'), hasNote: reviewPrompt.includes('作者备注：改成这样'), jobs: reviewJobs.length }));
    containers['#modal-root'].innerHTML = '';
    P.state.pendingReview = null;
  }

  // ---------- CR-06：审稿/修稿 prompt 正负路径（无草稿正典的旧路径不受影响） ----------
  {
    const cs = { id: 9, summary: '成文前概述', items: [{ id: 1, op: 'add', target: 'character', name: '新同学', before_json: '{}', after_json: '{"name":"新同学"}', reason: '蓝图中出现', evidence: '情节点一' }] };
    const decisions = [{ item_id: 1, action: 'edit', value: { name: '新同学（作者定）' }, note: '改成这样' }];
    const reviewWith = P.buildAIReviewPrompt('正文', '', '', 0, { canonChangeSet: cs, canonDecisions: decisions });
    const reviewWithout = P.buildAIReviewPrompt('正文');
    const revWith = P.buildAIRevisionPrompt('正文', ['问题一'], { canonChangeSet: cs, canonDecisions: decisions });
    const revWithout = P.buildAIRevisionPrompt('正文', ['问题一']);
    const patchWith = P.buildAIRevisionPatchPrompt('正文', ['问题一'], { canonChangeSet: cs, canonDecisions: decisions });
    const patchWithout = P.buildAIRevisionPatchPrompt('正文', ['问题一']);
    check('CR-06 审稿/修稿提示词注入本次草稿正典与作者决策（正路径）；旧路径（无草稿正典）不注入且保留原文案（负路径）',
      reviewWith.includes('本次草稿设定变更（草稿正典，审稿以此为准') && reviewWith.includes('新同学')
        && reviewWith.includes('作者改为') && reviewWith.includes('作者备注：改成这样') && reviewWith.includes('审稿以它为准')
        && !reviewWithout.includes('本次草稿设定变更（草稿正典')
        && revWith.includes('本次草稿设定变更（草稿正典，修稿以此为准') && revWith.includes('修稿以本次草稿正典为准')
        && revWith.includes('不得新增草稿正典没有的设定或事实') && revWith.includes('作者备注：改成这样')
        && !revWith.includes('修稿不得新增正文与设定里没有的事实或设定')
        && revWithout.includes('修稿不得新增正文与设定里没有的事实或设定') && !revWithout.includes('本次草稿设定变更（草稿正典')
        && patchWith.includes('本次草稿设定变更（草稿正典，修稿以此为准') && patchWith.includes('修稿以本次草稿正典为准')
        && patchWith.includes('作者备注：改成这样')
        && patchWithout.includes('修稿不得新增正文与设定里没有的事实或设定') && !patchWithout.includes('本次草稿设定变更（草稿正典'),
      JSON.stringify({ rw: reviewWith.includes('草稿正典，审稿以此为准'), ro: reviewWithout.includes('草稿正典'), vw: revWith.includes('以本次草稿正典为准'), vo: revWithout.includes('不得新增正文与设定'), pw: patchWith.includes('作者备注：改成这样'), po: patchWithout.includes('草稿正典') }));
  }

  // ---------- CR-20：手动链路题材块不重复（genre_contract 与 narrative_blocks.genre 只保留一份） ----------
  {
    const savedCtx20 = P.state.aiContext;
    P.state.aiContext = {
      assembled: '【装配正文】主角林昭。',
      genre_contract: { genre: 'urban', world_mode: 'realistic', source: 'manual', block: '题材契约块ABC', allowed: ['日常'], forbidden: ['超自然'] },
      narrative_blocks: { genre: '题材契约块ABC', rhythm: '节奏块R', threads: '支线T', foreshadow: '伏笔F' },
      canon_feedback: [], context_manifest: [], context_stats: { truncatedLayers: 0 }
    };
    const prose20 = P.buildAIWritingProsePrompt('续写', { scene_goal: '目标' }, 2000);
    const review20 = P.buildAIReviewPrompt('正文');
    const canon20 = P.buildAICanonChangePrompt({ phase: 'pre', initial: '续写', blueprint: { scene_goal: '目标' } });
    const countProse = (prose20.match(/题材契约块ABC/g) || []).length;
    const countReview = (review20.match(/题材契约块ABC/g) || []).length;
    const countCanon = (canon20.match(/题材契约块ABC/g) || []).length;
    P.state.aiContext = {
      assembled: '上下文', genre_contract: null,
      narrative_blocks: { genre: '旧服务端题材块G', rhythm: '节奏R2' },
      canon_feedback: [], context_manifest: [], context_stats: { truncatedLayers: 0 }
    };
    const proseOld = P.buildAIWritingProsePrompt('续写', { scene_goal: '目标' }, 2000);
    const reviewOld = P.buildAIReviewPrompt('正文');
    P.state.aiContext = savedCtx20;
    check('CR-20 题材块不重复：genre_contract 与 narrative_blocks.genre 同时存在时三个手动 prompt 都只出现一次；只有 narrative.genre 时仍保留兜底',
      countProse === 1 && countReview === 1 && countCanon === 1
        && prose20.includes('节奏块R') && prose20.includes('支线T') && prose20.includes('伏笔F')
        && proseOld.includes('旧服务端题材块G') && reviewOld.includes('旧服务端题材块G') && !proseOld.includes('【题材边界（唯一内容硬门禁）】\n题材边界块'),
      JSON.stringify({ countProse, countReview, countCanon, oldFallback: proseOld.includes('旧服务端题材块G') }));
  }

  // ---------- CR-28：accept+note 改发 note；草稿正典块输出 author_note ----------
  {
    const savedArticle = P.state.pendingAIArticle;
    const savedQA = sandbox.document.querySelectorAll;
    P.state.pendingAIArticle = { canonChangeSet: { id: 5, items: [{ id: 11, op: 'add', target: 'term', after_json: '{"title":"词条"}' }] } };
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '11' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'accept' }, '[data-canon-note]': { value: '保留这个设定' }, '[data-canon-value]': { value: '{}' } }[s])
    }] : []);
    const acceptNote = P.captureCanonSelection();
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '11' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'accept' }, '[data-canon-note]': { value: '' }, '[data-canon-value]': { value: '{}' } }[s])
    }] : []);
    const acceptPlain = P.captureCanonSelection();
    sandbox.document.querySelectorAll = savedQA;
    P.state.pendingAIArticle = savedArticle;
    const cs = { id: 5, items: [{ id: 11, op: 'add', target: 'term', name: '词条', after_json: '{"title":"词条"}' }] };
    const blockWithNote = P.canonChangeBlockText({ ...cs, items: [{ ...cs.items[0], author_note: '作者备注存库' }] });
    const blockNoNote = P.canonChangeBlockText(cs);
    check('CR-28 「接受 + 备注」改发 action=note（后端才写 setting_feedback）；无备注仍发 accept；草稿正典块输出 author_note',
      acceptNote.ok && acceptNote.decisions[0].action === 'note' && acceptNote.decisions[0].note === '保留这个设定'
        && acceptPlain.ok && acceptPlain.decisions[0].action === 'accept' && !('note' in acceptPlain.decisions[0])
        && blockWithNote.includes('作者备注：作者备注存库') && !blockNoNote.includes('作者备注：'),
      JSON.stringify({ note: acceptNote.decisions[0], plain: acceptPlain.decisions[0], withNote: blockWithNote.includes('作者备注：作者备注存库'), noNote: blockNoNote.includes('作者备注：') }));
  }

  // ---------- CR-27：审稿差异里「撤销一处」后保留 canonChangeSetId/canonDecisions（与入账提案选择） ----------
  {
    const article = '第一段：陈默走进雨里。\n\n第二段：他站着没动。';
    const at = (s) => ({ start: article.indexOf(s), end: article.indexOf(s) + s.length });
    const p1 = '第一段：陈默走进雨里。';
    const p2 = '第二段：他站着没动。';
    const patches = [
      { issue: 1, op: 'replace', anchor: p1, revised: '第一段：陈默撑着伞走进雨里。', ...at(p1) },
      { issue: 2, op: 'replace', anchor: p2, revised: '第二段：他把伞收了。', ...at(p2) }
    ];
    const coverage = [{ issue_id: '1', status: 'patched' }, { issue_id: '2', status: 'patched' }];
    const savedSel = P.state.pendingCanonSelection;
    const savedDiff = P.state.pendingReviewDiff;
    const savedChapter = P.state.currentChapterId;
    const savedChapters = P.state.chapters;
    const savedOpen = sandbox.openModal;
    P.state.currentChapterId = 108;
    P.state.chapters = [{ id: 108, title: '第108章' }];
    P.state.pendingReviewDiff = null;
    P.state.pendingCanonSelection = { changeSetId: 77, decisions: [{ item_id: 701, action: 'note', note: '备注甲' }], chapterId: 108 };
    P.state.pendingProposalSelection = { workId: 2, ids: [71], refs: ['event:71'] };
    sandbox.openModal = () => {};
    // NR-10：设定决策必须显式透传（不再从全局 pendingCanonSelection 兜底捡取）。
    P.showReviewDiff(article, article.replace(p1, '第一段：陈默撑着伞走进雨里。'), {
      chapterId: 108, applied: 1, patches, coverage, proposalIds: [71], proposalRefs: ['event:71'],
      canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '备注甲' }],
    });
    sandbox.openModal = savedOpen;
    const before = P.state.pendingReviewDiff || {};
    await P.handleAction('diff-drop-issue', { dataset: { issue: '1' } }, {});
    const after = P.state.pendingReviewDiff || {};
    check('CR-27 「撤销一处」重建预览后保留 canonChangeSetId/canonDecisions 与入账提案选择（合并采纳仍带 canon）',
      before.canonChangeSetId === 77 && Array.isArray(before.canonDecisions) && before.canonDecisions[0].note === '备注甲'
        && after.canonChangeSetId === 77 && Array.isArray(after.canonDecisions)
        && after.canonDecisions[0] && after.canonDecisions[0].item_id === 701 && after.canonDecisions[0].note === '备注甲'
        && Array.isArray(after.proposalRefs) && after.proposalRefs.join(',') === 'event:71',
      JSON.stringify({ before: { id: before.canonChangeSetId, dec: before.canonDecisions }, after: { id: after.canonChangeSetId, dec: after.canonDecisions, refs: after.proposalRefs } }));
    // 负路径：没有草稿正典的旧审稿差异 → 不伪造 canon
    P.closeModal();
    P.state.pendingReviewDiff = null;
    P.state.pendingCanonSelection = null;
    sandbox.openModal = () => {};
    P.showReviewDiff('甲。', '乙。', { chapterId: 108 });
    sandbox.openModal = savedOpen;
    check('CR-27b 没有草稿正典的旧审稿路径：重建/首建预览的 canonChangeSetId 仍为 null（不伪造、不串用）',
      P.state.pendingReviewDiff && P.state.pendingReviewDiff.canonChangeSetId === null
        && Array.isArray(P.state.pendingReviewDiff.canonDecisions) && P.state.pendingReviewDiff.canonDecisions.length === 0,
      JSON.stringify({ id: P.state.pendingReviewDiff && P.state.pendingReviewDiff.canonChangeSetId }));
    P.closeModal();
    P.state.pendingReviewDiff = savedDiff;
    P.state.pendingCanonSelection = savedSel;
    P.state.currentChapterId = savedChapter;
    P.state.chapters = savedChapters;
    P.state.pendingProposalSelection = null;
  }

  // ---------- CR-29：revise 失败重开结果弹窗（保留草稿与重试入口）→ 重试成功 → 重新成文 → 采纳 ----------
  {
    const rec = setupPipeline();
    sandbox.showAIWritingResult = async (article, scan, proposals, target, jobId, meta) => {
      rec.results.push({ article, meta });
      const idx = rec.results.length;
      if (idx <= 2) {
        P.state.pendingCanonRevise = {
          changeSetId: Number(meta.canonChangeSet && meta.canonChangeSet.id),
          decisions: [{ item_id: 701, action: 'edit', value: { name: '新同学（作者定）' }, note: '改成这样' }],
          note: '整体备注'
        };
        return 'revise_canon';
      }
      return 'replace';
    };
    sandbox.api = (() => {
      const base = sandbox.api;
      return async (url, o = {}) => {
        const u = String(url);
        if (/\/revise$/.test(u) && rec.revises.length === 0) {
          rec.api.push({ u, method: 'POST', body: o && o.body });
          rec.revises.push({ id: 77, body: o && o.body });
          const e = new Error('模拟修订失败'); e.status = 500; throw e;
        }
        return base(url, o);
      };
    })();
    let flowErr = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { flowErr = e.message; }
    check('CR-29 revise 失败后重开结果弹窗（保留草稿与重试入口）：重试成功→按新 items 重新成文→再次审阅→采纳',
      !flowErr && rec.results.length === 3
        && rec.results[0].meta.canonChangeSet && rec.results[0].meta.canonChangeSet.id === 77 && rec.results[0].meta.reopen !== true
        && rec.results[1].meta.reopen === true && rec.results[1].meta.canonChangeSet && rec.results[1].meta.canonChangeSet.id === 77
        && rec.results[2].meta.canonChangeSet && rec.results[2].meta.canonChangeSet.id === 78 && rec.results[2].meta.reopen !== true
        && rec.revises.length === 2 && rec.revises[0].body && rec.revises[0].body.note === '整体备注'
        && rec.applies.length === 1 && rec.applies[0][0] === 'replace' && rec.applies[0][1] === '正文A：他捂着伤口走出门。'
        && rec.discards.length === 0
        && rec.toasts.some((t) => t.includes('当前草稿仍在，可重试'))
        && P.state.aiWritePipelineRunning === false && stopBar.hidden === true,
      flowErr || JSON.stringify({ results: rec.results.map((r) => ({ id: r.meta.canonChangeSet && r.meta.canonChangeSet.id, reopen: r.meta.reopen === true })), revises: rec.revises.length, applies: rec.applies.length, discards: rec.discards, toasts: rec.toasts.slice(0, 3) }));
  }

  // ---------- P3-13：第 6 轮达上限时不再调用 revise（且结果弹窗不再提供按我的设定重新成书） ----------
  {
    const rec = setupPipeline();
    sandbox.showAIWritingResult = async (article, scan, proposals, target, jobId, meta) => {
      rec.results.push({ article, meta });
      const idx = rec.results.length;
      if (idx <= 6) {
        const first = (meta.canonChangeSet && meta.canonChangeSet.items && meta.canonChangeSet.items[0]) || { id: 0 };
        P.state.pendingCanonRevise = { changeSetId: Number(meta.canonChangeSet && meta.canonChangeSet.id), decisions: [{ item_id: Number(first.id) || 0, action: 'accept' }], note: '' };
        return 'revise_canon';
      }
      return 'replace';
    };
    let flowErr = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { flowErr = e.message; }
    const roundMetas = rec.results.map((r) => r.meta);
    check('P3-13 第 6 轮达上限时不再调用 revise：只重开结果弹窗（标记上限）并允许直接采纳',
      !flowErr && rec.results.length === 7
        && rec.revises.length === 5
        && roundMetas.slice(0, 5).every((m) => m.canonReviseLimitReached === false)
        && roundMetas[5].canonReviseLimitReached === true
        && roundMetas[6].canonReviseLimitReached === true && roundMetas[6].reopen === true
        && rec.revises.every((r) => r.id >= 77 && r.id <= 82)
        && rec.applies.length === 1 && rec.applies[0][0] === 'replace'
        && rec.discards.length === 0
        && rec.toasts.some((t) => t.includes('已达上限（6 轮）'))
        && P.state.aiWritePipelineRunning === false && stopBar.hidden === true,
      flowErr || JSON.stringify({ results: rec.results.length, revises: rec.revises.map((r) => r.id), limitFlags: roundMetas.map((m) => m.canonReviseLimitReached === true), applies: rec.applies.length, toasts: rec.toasts.slice(-2) }));
    // 负/正对照：第 6 轮结果弹窗 HTML 不再渲染「按我的设定重新成书」按钮，其余轮次仍渲染
    containers['#modal-root'].innerHTML = '';
    sandbox.showAIWritingResult = savedGlobal.showAIWritingResult;
    const lastRound = roundMetas[5];
    const pLast = savedGlobal.showAIWritingResult('正文', null, null, 2000, null, { chapterId: 107, canonChangeSet: lastRound.canonChangeSet, canonReviseLimitReached: true });
    const htmlLimit = String(containers['#modal-root'].innerHTML);
    P.closeModal(); await pLast;
    const pNormal = savedGlobal.showAIWritingResult('正文', null, null, 2000, null, { chapterId: 107, canonChangeSet: lastRound.canonChangeSet });
    const htmlNormal = String(containers['#modal-root'].innerHTML);
    P.closeModal(); await pNormal;
    check('P3-13b 达上限的结果弹窗不渲染「按我的设定重新成书」并给出上限说明；未达上限时按钮照旧出现',
      !htmlLimit.includes('data-action="ai-writing-revise-canon"') && htmlLimit.includes('已达 6 轮重新成书上限')
        && htmlNormal.includes('data-action="ai-writing-revise-canon"') && !htmlNormal.includes('已达 6 轮重新成书上限'),
      JSON.stringify({ limitBtn: htmlLimit.includes('ai-writing-revise-canon'), normalBtn: htmlNormal.includes('ai-writing-revise-canon') }));
  }

  // ---------- CR-32：三处 mode==='regenerate'（成文/canon 路径、跳过蓝图路径、兜底路径）在互斥释放后真的发起新一轮 ----------
  const runRegenerateRoute = async (route) => {
    const rec = setupPipeline({
      directAIWrite: route === 'canon'
        ? undefined
        : (async () => (route === 'final' ? '这是直接成文的正文。' : '【成文】')),
    });
    sandbox.showAIWritingResult = async (article, scan, proposals, target, jobId, meta) => {
      rec.results.push({ article, meta });
      // 第二轮（重新生成后的新管线）作者取消：null 必须是真的 null（不是字符串 'null'）。
      return rec.results.length === 1 ? 'regenerate' : null;
    };
    let err = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { err = e.message; }
    return { rec, err };
  };
  {
    const results = [];
    for (const route of ['canon', 'final', 'fallback']) {
      // eslint-disable-next-line no-await-in-loop
      const { rec, err } = await runRegenerateRoute(route);
      results.push({
        route, err,
        resultCount: rec.results.length,
        busyToast: rec.toasts.some((t) => t.includes('本次写作还在进行中')),
        applies: rec.applies.length,
        running: P.state.aiWritePipelineRunning,
        barHidden: stopBar.hidden,
        discards: rec.discards.slice(),
      });
    }
    check('CR-32 「重新生成」在 finally 释放互斥后生效：三条结果路径都真的发起第二轮（不再 toast「本次写作还在进行中」）',
      results.every((r) => !r.err && r.resultCount === 2 && !r.busyToast && r.applies === 0 && r.running === false && r.barHidden === true)
        && results[0].discards.includes(77),
      JSON.stringify(results));
  }

  // ---------- CR-29：adopt 失败保留 pendingCanonSelection（重试入口）；成功才消费 ----------
  {
    const rec = setupPipeline();
    sandbox.flushEditorSaves = async () => {};
    sandbox.toast = (m) => rec.toasts.push(String(m));
    const savedApiReal = sandbox.api;
    // 失败：adopt 抛非 409 普通错误 → 编辑器还原、决策保留
    let adoptMode = 'fail';
    sandbox.api = async (url, o = {}) => {
      const u = String(url);
      rec.api.push({ u, method: String(o && o.method || 'GET').toUpperCase(), body: o && o.body });
      if (u.includes('/novel/adopt')) {
        if (adoptMode === 'fail') { const e = new Error('服务端拒绝：模拟写入失败'); e.status = 500; throw e; }
        rec.adopts.push(o.body); return { ok: true, adopt: { legacy: { events: 0, memories: 0 }, chapter_updated_at: 'v2' } };
      }
      if (u.includes('/chapters/107')) return { id: 107, content: '<p>原文</p>', content_hash: 'H1', updated_at: 'T1' };
      if (u.includes('/novel/draft')) return { ok: true };
      if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
      return { ok: true };
    };
    P.state.pendingCanonSelection = { changeSetId: 77, decisions: [{ item_id: 701, action: 'note', note: '保留备注' }] };
    let failErr = '';
    try { await P.applyAIWritingArticle('append', '<p>新正文段落。</p>', 107); } catch (e) { failErr = e.message; }
    const afterFail = P.state.pendingCanonSelection;
    let successErr = '';
    adoptMode = 'ok';
    try { await P.applyAIWritingArticle('append', '<p>新正文段落。</p>', 107); } catch (e) { successErr = e.message; }
    const afterSuccess = P.state.pendingCanonSelection;
    sandbox.api = savedApiReal;
    check('CR-29 adopt 失败保留 pendingCanonSelection（决策不丢、草稿可重试）；采纳成功才消费并随 adopt 原子携带 canon',
      !failErr && afterFail && afterFail.changeSetId === 77 && afterFail.decisions[0].note === '保留备注'
        && !successErr && afterSuccess === null
        && rec.adopts.length === 1 && rec.adopts[0].canon_change_set_id === 77
        && Array.isArray(rec.adopts[0].canon_decisions) && rec.adopts[0].canon_decisions[0].action === 'note' && rec.adopts[0].canon_decisions[0].note === '保留备注',
      JSON.stringify({ failErr, successErr, afterFail: afterFail && { id: afterFail.changeSetId }, afterSuccess, adopts: rec.adopts.map((a) => ({ id: a.canon_change_set_id, dec: a.canon_decisions })) }));
  }

  // ---------- P3-13：revise_canon / review 埋点单列 channel（不再混记成 closed） ----------
  {
    const savedApiEval = sandbox.api;
    const evalPosts = [];
    sandbox.api = async (p, o = {}) => { if (String(p) === '/ai/eval') { evalPosts.push(o.body); return {}; } return { ok: true }; };
    containers['#modal-root'].innerHTML = '';
    const p1 = savedGlobal.showAIWritingResult('正文', null, null, 2000, null, { chapterId: 107, canonChangeSet: { id: 77, items: [{ id: 701, op: 'add', target: 'term', after_json: '{"title":"词条"}' }] } });
    P.state.pendingAIFinal('revise_canon');
    await p1;
    containers['#modal-root'].innerHTML = '';
    const p2 = savedGlobal.showAIWritingResult('正文', null, null, 2000, null, { chapterId: 107 });
    P.state.pendingAIFinal('review');
    await p2;
    containers['#modal-root'].innerHTML = '';
    const p3 = savedGlobal.showAIWritingResult('正文', null, null, 2000, null, { chapterId: 107 });
    P.closeModal();
    await p3;
    sandbox.api = savedApiEval;
    const ch = evalPosts.filter((e) => e.action !== 'generate').map((e) => `${e.action}/${e.channel}`);
    check('P3-13 埋点单列去向：revise_canon 记 discard/revise_canon、审稿记 discard/review、关窗才记 discard/closed',
      ch.includes('discard/revise_canon') && ch.includes('discard/review') && ch.includes('discard/closed')
        && ch.filter((x) => x === 'discard/closed').length === 1,
      JSON.stringify(ch));
  }

  // ---------- P3-13：批量删除弹窗单章勾选也刷新「已选 N 章」 ----------
  {
    const countEl = mkEl('batch-del-count', 'span');
    const savedQSA = sandbox.document.querySelectorAll;
    const checks = [{ checked: true, dataset: { id: '11' } }, { checked: true, dataset: { id: '12' } }, { checked: false, dataset: { id: '13' } }];
    sandbox.document.querySelectorAll = (sel) => (sel === '.batch-del-check:checked' ? checks.filter((c) => c.checked) : []);
    const listeners = docListeners.get('change') || [];
    let err = '';
    try {
      for (const fn of listeners) await fn({ target: { matches: (sel) => sel === '.batch-del-check', id: '', value: '' } });
    } catch (e) { err = e.message; }
    sandbox.document.querySelectorAll = savedQSA;
    check('P3-13 批量删除弹窗中单独勾选章节时「已选 N 章」同步刷新（change 事件委托）',
      !err && countEl.textContent === '已选 2 章',
      err || String(countEl.textContent));
    registered.delete('#batch-del-count');
  }

  // ---------- P3-10：红线来源输入框只回显/提交用户 source；目录派生来源只作 placeholder 提示 ----------
  {
    const rowDerived = P.redlineRowHtml({ kind: 'word', pattern: '轻轻', note: '', enabled: true, sources: [{ id: 's1', url: 'https://example.com/s1' }] });
    const rowUser = P.redlineRowHtml({ kind: 'word', pattern: '自定义', enabled: true, source: '作者自己的来源', source_refs: ['S1'] });
    const savedBox = containers['#redline-rows'];
    const mkRow = (raw, sourceVal) => ({
      dataset: { rRaw: JSON.stringify(raw) },
      querySelector: (s) => ({
        '[data-r-kind]': { value: raw.kind }, '[data-r-pattern]': { value: raw.pattern },
        '[data-r-note]': { value: raw.note || '' }, '[data-r-exceptions]': { value: '' },
        '[data-r-source]': { value: sourceVal }, '[data-r-enabled]': { checked: true }
      }[s])
    });
    containers['#redline-rows'] = { querySelectorAll: () => [mkRow({ kind: 'word', pattern: '轻轻', source_refs: ['S1'], sources: [{ id: 's1', url: 'https://example.com/s1' }], sourced: true, catalog_key: 'k1' }, '')] };
    const collectedBlank = P.collectRedlineRows();
    containers['#redline-rows'] = { querySelectorAll: () => [mkRow({ kind: 'word', pattern: '自定义', source_refs: ['S1'] }, '作者自己的来源')] };
    const collectedUser = P.collectRedlineRows();
    if (savedBox === undefined) delete containers['#redline-rows']; else containers['#redline-rows'] = savedBox;
    const derivedValue = (rowDerived.match(/data-r-source[^>]*value="([^"]*)"/) || [])[1] || '';
    check('P3-10 红线来源输入框 value 不含目录派生来源（只在 placeholder 提示）；保存只发送用户填写的 out.source',
      derivedValue === '' && /placeholder="[^"]*目录来源[^"]*https:\/\/example\.com\/s1/.test(rowDerived)
        && /value="作者自己的来源"/.test(rowUser)
        && collectedBlank.length === 1 && !('source' in collectedBlank[0]) && collectedBlank[0].catalog_key === 'k1'
        && collectedUser.length === 1 && collectedUser[0].source === '作者自己的来源',
      JSON.stringify({ derivedValue, userValue: (rowUser.match(/data-r-source[^>]*value="([^"]*)"/) || [])[1], blank: collectedBlank[0], user: collectedUser[0] }));
  }

  // ---------- CR-13（前端）：归档角色默认隐藏；展开后带「已归档」；详情给恢复入口；恢复发 PUT archived=0 ----------
  {
    const content = mkEl('characters-content', 'div');
    P.state.characters = [
      { id: 1, name: '活跃角色甲', identity: '主角', archived: 0 },
      { id: 2, name: '归档角色乙', identity: '旧配角', archived: 1 }
    ];
    P.state.relations = []; P.state.plotlineCharacters = []; P.state.plotlines = [];
    P.state.currentCharacterId = 1;
    P.state.showArchivedCharacters = false;
    await P.renderCharacters(content);
    const htmlDefault = String(content.innerHTML);
    P.state.showArchivedCharacters = true;
    await P.renderCharacters(content);
    const htmlWithArchived = String(content.innerHTML);
    P.state.currentCharacterId = 2;
    await P.renderCharacters(content);
    const htmlSelectedArchived = String(content.innerHTML);
    const calls = []; const toastMsgs = [];
    const savedApiC = sandbox.api; const savedToastC = sandbox.toast; const savedRenderC = sandbox.render;
    sandbox.api = async (url, o = {}) => { calls.push({ url: String(url), method: String(o.method || 'GET'), body: o.body }); return { id: 2, name: '归档角色乙', archived: 0, identity: '旧配角' }; };
    sandbox.toast = (m) => toastMsgs.push(String(m));
    sandbox.render = async () => {};
    let restoreErr = '';
    try { await P.handleAction('restore-character', { dataset: { id: '2' } }, {}); } catch (e) { restoreErr = e.message; }
    sandbox.api = savedApiC; sandbox.toast = savedToastC; sandbox.render = savedRenderC;
    const restored = P.state.characters.find((c) => Number(c.id) === 2);
    check('CR-13 角色页归档展示/过滤：默认隐藏归档角色、展开后带「已归档」标记；归档角色详情给恢复入口，恢复发 PUT archived=0',
      !htmlDefault.includes('归档角色乙') && htmlDefault.includes('活跃角色甲') && htmlDefault.includes('显示已归档（1）')
        && htmlWithArchived.includes('归档角色乙') && htmlWithArchived.includes('已归档')
        && htmlSelectedArchived.includes('恢复角色') && htmlSelectedArchived.includes('该角色已归档')
        && !restoreErr && calls.some((c) => c.url === '/characters/2' && c.method === 'PUT' && c.body && c.body.archived === 0)
        && restored && Number(restored.archived) === 0 && toastMsgs.some((t) => t.includes('已恢复角色')),
      restoreErr || JSON.stringify({ def: htmlDefault.includes('归档角色乙'), withA: htmlWithArchived.includes('归档角色乙'), restoreBtn: htmlSelectedArchived.includes('恢复角色'), calls: calls.map((c) => `${c.method} ${c.url}`), restored: restored && restored.archived }));
    P.state.showArchivedCharacters = false;
  }

  // ---------- NR-10：放弃「先审稿再应用」后设定选择不残留；普通审稿差异不带旧 canon ----------
  {
    const rec = setupPipeline({ useRealResult: true });
    sandbox.runHarnessJob = async () => ({ output: JSON.stringify({ summary: '总评', issues: ['问题一'], strengths: [], deferred: [] }), job_id: 'job-rev-nr10' });
    containers['#modal-root'].innerHTML = '';
    const px = P.performToolbarAIWrite('续写本章');
    let opened = false;
    for (let i = 0; i < 300 && !opened; i += 1) { await sleep(10); opened = String(containers['#modal-root'].innerHTML).includes('AI 写作结果'); }
    const savedQSA = sandbox.document.querySelectorAll;
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '701' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'accept' }, '[data-canon-note]': { value: '' }, '[data-canon-value]': { value: '{}' } }[s]),
    }] : []);
    await P.handleAction('ai-writing-review', { dataset: { action: 'ai-writing-review' } }, {});
    sandbox.document.querySelectorAll = savedQSA;
    await Promise.race([px, sleep(1500)]);
    let reviewDone = false;
    for (let i = 0; i < 300 && !reviewDone; i += 1) { await sleep(10); reviewDone = !!(P.state.pendingReview && P.state.pendingReview.review); }
    const selAfter = P.state.pendingCanonSelection;
    P.closeModal(); // 作者放弃审稿（关掉审稿报告弹窗）
    await sleep(20);
    const abandonedDraftDiscarded = rec.discards.includes(77) && P.state.reviewReportAbandon === null;
    const savedOpenN10 = sandbox.openModal;
    sandbox.openModal = () => {};
    P.showReviewDiff('普通审稿原文。', '普通审稿改后。', { chapterId: 107 });
    sandbox.openModal = savedOpenN10;
    const leaked = P.state.pendingReviewDiff ? P.state.pendingReviewDiff.canonChangeSetId : 'none';
    check('NR-10/N-07 放弃 AI 草稿审稿后：pendingCanonSelection 不残留、对应设定草稿被 discard、之后同章普通审稿差异预览不带旧 canon 变更集',
      reviewDone && !selAfter && leaked === null && abandonedDraftDiscarded,
      JSON.stringify({ opened, reviewDone, selAfter: !!selAfter, leaked, discards: rec.discards, abandonFlag: P.state.reviewReportAbandon }));
    P.closeModal(); P.state.pendingReviewDiff = null; P.state.pendingReview = null; containers['#modal-root'].innerHTML = '';
  }

  // ---------- NR-10：adopt 失败还原的设定选择带章号，且不被其他章节的差异预览捡走 ----------
  {
    setupPipeline();
    sandbox.flushEditorSaves = async () => {};
    const savedApiN10 = sandbox.api;
    sandbox.api = async (url, o = {}) => {
      const u = String(url);
      if (u.includes('/novel/adopt')) { const e = new Error('模拟写入失败'); e.status = 500; throw e; }
      if (u.includes('/chapters/107')) return { id: 107, content: '<p>原文</p>', content_hash: 'H1', updated_at: 'T1' };
      if (u.includes('/novel/draft')) return { ok: true };
      if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
      return { ok: true };
    };
    P.state.currentChapterId = 107;
    P.state.pendingCanonSelection = { changeSetId: 77, decisions: [{ item_id: 701, action: 'note', note: '保留备注' }] };
    await P.applyAIWritingArticle('append', '<p>新正文段落。</p>', 107);
    sandbox.api = savedApiN10;
    const restored = P.state.pendingCanonSelection;
    const savedOpenN10b = sandbox.openModal;
    sandbox.openModal = () => {};
    P.showReviewDiff('另一章原文。', '另一章改后。', { chapterId: 999 });
    sandbox.openModal = savedOpenN10b;
    const diffN10 = P.state.pendingReviewDiff || {};
    check('NR-10 adopt 失败还原的设定选择带章号（107），且不会被另一章（999）的差异预览捡走',
      !!restored && restored.changeSetId === 77 && Number(restored.chapterId) === 107
        && Number(diffN10.chapterId) === 999 && diffN10.canonChangeSetId === null,
      JSON.stringify({ restored: restored && { id: restored.changeSetId, ch: restored.chapterId }, diffChapter: diffN10.chapterId, diffCanon: diffN10.canonChangeSetId }));
    P.closeModal(); P.state.pendingReviewDiff = null; P.state.pendingCanonSelection = null; P.state.currentChapterId = 107;
  }

  // ---------- NR-10：结果弹窗期间切到非写作视图点替换（正文未写入）→ 清理设定草稿与残留选择 ----------
  {
    const rec = setupPipeline({ applyImpl: (...a) => P.applyAIWritingArticle(...a) });
    sandbox.flushEditorSaves = async () => {};
    const realEditorN10 = containers['#editor-content'];
    sandbox.showAIWritingResult = async (a, s, p, t, j, m) => {
      rec.results.push({ meta: m });
      P.state.pendingCanonSelection = { ok: true, changeSetId: 77, decisions: [{ item_id: 701, action: 'accept' }] };
      delete containers['#editor-content']; // 模拟切到总览/设定视图
      registered.delete('#editor-content');
      return 'replace';
    };
    containers['#modal-root'].innerHTML = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (_) { /* 早退不抛也应清理 */ }
    containers['#editor-content'] = realEditorN10;
    registered.set('#editor-content', realEditorN10);
    const selLeft = P.state.pendingCanonSelection;
    check('NR-10 非写作视图点替换（正文未写入）：设定草稿被清理、不残留 pendingCanonSelection',
      rec.applies.length === 1 && rec.applies[0][0] === 'replace' && rec.discards.includes(77) && !selLeft,
      JSON.stringify({ applies: rec.applies.length, discards: rec.discards, selectionLeft: selLeft && selLeft.changeSetId }));
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- N-07：adopt 失败重开结果弹窗（真实重试入口）+ 取消丢弃草稿 / 面板回填设定决策 ----------
  {
    // ① 面板回填：adopt 失败重开后，作者上次的 accept/reject/edit + 编辑值 + 备注必须回填进逐条控件
    const csN07 = csFor(77);
    const htmlPrefill = P.canonChangeSetPanelHtml(csN07, {
      canonDecisions: [
        { item_id: 701, action: 'edit', value: { name: '新同学（作者定）' }, note: '改成这样' },
        { item_id: 702, action: 'reject', note: '不要这条' },
      ],
    });
    check('N-07 canonChangeSetPanelHtml 按上次决策回填：edit 选中并回填编辑值、reject 选中、备注保留',
      /<option value="edit" selected>/.test(htmlPrefill)
        && htmlPrefill.includes('新同学（作者定）')
        && /<option value="reject" selected>/.test(htmlPrefill)
        && htmlPrefill.includes('value="改成这样"') && htmlPrefill.includes('value="不要这条"'),
      JSON.stringify({ editSelected: /<option value="edit" selected>/.test(htmlPrefill), rejectSelected: /<option value="reject" selected>/.test(htmlPrefill), hasValue: htmlPrefill.includes('新同学（作者定）'), hasNote: htmlPrefill.includes('value="改成这样"') }));
  }
  {
    // ② 管线：adopt 失败 → 不 return 丢弃草稿，而是重开同一结果弹窗（带上次设定决策）；
    //    作者关掉重开的弹窗 → 草稿被 discard、全局选择不残留。
    let applyCalls = 0;
    const rec = setupPipeline({
      resultModes: ['replace', null],
      applyImpl: () => {
        applyCalls += 1;
        // 模拟 applyAIWritingArticle 失败时还原的设定决策（带章号）
        P.state.pendingCanonSelection = {
          changeSetId: 77,
          decisions: [{ item_id: 701, action: 'edit', value: { name: '新同学（作者定）' }, note: '改成这样' }],
          chapterId: 107,
        };
        return { applied: false, reason: 'adopt_failed' };
      },
    });
    containers['#modal-root'].innerHTML = '';
    let errN07 = '';
    try { await P.performToolbarAIWrite('续写本章'); } catch (e) { errN07 = e.message; }
    const reopened = rec.results.length === 2 && rec.results[1].meta && rec.results[1].meta.reopen === true
      && Number(rec.results[1].meta.canonChangeSet && rec.results[1].meta.canonChangeSet.id) === 77;
    check('N-07 adopt 失败重开同一结果弹窗作为真实重试入口（reopen=true、同一设定草稿）；关闭后 discard 草稿且不残留 pendingCanonSelection',
      !errN07 && applyCalls === 1 && reopened && rec.discards.includes(77)
        && P.state.pendingCanonSelection === null && P.state.reviewReportAbandon === null
        && P.state.aiWritePipelineRunning === false && stopBar.hidden === true,
      JSON.stringify({ errN07, applyCalls, resultCount: rec.results.length, reopen: rec.results[1] && rec.results[1].meta && rec.results[1].meta.reopen, discards: rec.discards, selLeft: !!P.state.pendingCanonSelection }));
    containers['#modal-root'].innerHTML = '';
  }
  {
    // ③ closeModal 的放弃审稿钩子：叠加弹窗关闭不误触发；根弹窗关闭才 discard
    const rec = setupPipeline();
    P.state.reviewReportAbandon = { changeSetId: 77 };
    containers['#modal-root'].innerHTML = '<div class="modal-backdrop"></div>';
    P.state.currentModal = { title: '审稿报告', body: '', footer: '' };
    P.state.modalStack = [{ title: '对照视图', body: '', footer: '' }];
    P.closeModal(); // 关闭叠加层 → 回到报告，不得 discard
    await sleep(20);
    const keptHook = P.state.reviewReportAbandon && P.state.reviewReportAbandon.changeSetId === 77 && !rec.discards.includes(77);
    P.state.currentModal = { title: '审稿报告', body: '', footer: '' };
    P.closeModal(); // 关闭报告本身 → discard
    await sleep(20);
    check('N-07 closeModal 放弃审稿钩子：关闭叠加弹窗不误删草稿；关闭审稿报告本身才 discard 对应设定草稿',
      keptHook && rec.discards.includes(77) && P.state.reviewReportAbandon === null,
      JSON.stringify({ keptHook, discards: rec.discards, hookLeft: P.state.reviewReportAbandon }));
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- R4-08：先审稿再应用 → 按清单修稿之后，放弃预览 / 修稿失败的 canon 草稿清理 ----------
  {
    // ① 差异预览点「放弃修改」（closeModal 根关闭）→ 随候选保留的设定草稿 discard
    // R5-04：这里必须走真实 openModal —— 桩掉它会抹掉「关掉的是差异预览弹窗」这个身份
    // （kind='diff-preview'），测到的就只是"无条件 closeModal 都 discard"，掩盖了无关弹窗误伤（见下方 R5-04）。
    const rec = setupPipeline();
    P.state.currentModal = null; P.state.modalStack = [];
    containers['#modal-root'].innerHTML = '';
    P.showReviewDiff('原文一段。', '改后一段。', { chapterId: 107, canonChangeSetId: 77, canonDecisions: [] });
    const diffModalKind = P.state.currentModal && P.state.currentModal.kind;
    const beforeClose = P.state.pendingReviewDiff && Number(P.state.pendingReviewDiff.canonChangeSetId) === 77;
    P.closeModal();
    await sleep(20);
    check('R4-08 差异预览关闭（非合并）→ discard 关联设定草稿 77，并清空 pendingReviewDiff',
      diffModalKind === 'diff-preview' && beforeClose && rec.discards.includes(77) && P.state.pendingReviewDiff === null,
      JSON.stringify({ diffModalKind, beforeClose, discards: rec.discards, diffLeft: !!P.state.pendingReviewDiff }));
    containers['#modal-root'].innerHTML = '';
  }
  {
    // ② 合并冲突框/重放路径用 keepReviewCanon 保留候选：不得提前 discard；之后再真正放弃才 discard
    // R5-04：同样走真实 openModal，并断言 keepReviewCanon 关窗后候选本身仍在（旧实现会把它清掉，靠 closeMergeDialog 手工保回来）。
    const rec = setupPipeline();
    P.state.currentModal = null; P.state.modalStack = [];
    containers['#modal-root'].innerHTML = '';
    P.showReviewDiff('原文一段。', '改后一段。', { chapterId: 107, canonChangeSetId: 77, canonDecisions: [] });
    const savedPending = P.state.pendingReviewDiff;
    P.closeModal({ keepReviewCanon: true });
    await sleep(20);
    const kept = !rec.discards.includes(77) && P.state.pendingReviewDiff === savedPending;
    // 之后再真正关闭差异预览（重新打开 → 点放弃修改/✕）：此时才 discard
    P.showReviewDiff('原文一段。', '改后一段。', { chapterId: 107, canonChangeSetId: 77, canonDecisions: [] });
    P.closeModal();
    await sleep(20);
    check('R4-08 closeModal({keepReviewCanon:true})（合并冲突框/重放）不 discard 设定草稿；真正关闭预览才 discard',
      kept && rec.discards.includes(77) && P.state.pendingReviewDiff === null,
      JSON.stringify({ kept, discards: rec.discards, diffLeft: !!P.state.pendingReviewDiff }));
    containers['#modal-root'].innerHTML = '';
  }
  {
    // ③ refineByChecklist 修稿请求失败/取消出口 → discard 设定草稿（不再只 toast 留下孤儿 draft）
    const rec = setupPipeline();
    P.state.aiTaskRunning = false;
    P.state.longTextSettings = { request_chars: 200000, output_reserve_chars: 1000, protocol_chars: 100, max_segment_chars: 120000, min_segment_chars: 100 };
    const savedQsa40 = sandbox.document.querySelectorAll;
    const savedHarness40 = sandbox.runHarnessJob;
    const savedToast40 = sandbox.toast;
    const toasts40 = [];
    sandbox.toast = (m) => { toasts40.push(String(m)); rec.toasts.push(String(m)); };
    sandbox.document.querySelectorAll = () => [{ dataset: { reviewIssue: '0' } }];
    sandbox.runHarnessJob = async () => { throw new Error('模拟修稿请求失败'); };
    const article40 = '第一段：陈默走进雨里。\n\n第二段：他站着没动。';
    P.state.pendingReview = {
      info: { article: article40, chapterId: 107, canonChangeSet: { id: 77, items: [] } },
      review: { review_id: 6001, issues: ['把「第二段：他站着没动。」改掉'] },
    };
    containers['#modal-root'].innerHTML = '';
    await P.refineByChecklist();
    sandbox.document.querySelectorAll = savedQsa40;
    sandbox.runHarnessJob = savedHarness40;
    sandbox.toast = savedToast40;
    check('R4-08 refineByChecklist 修稿失败出口 → discard 关联设定草稿 77（失败也收口，不留孤儿 draft）',
      rec.discards.includes(77) && toasts40.some((t) => t.includes('修稿失败')),
      JSON.stringify({ discards: rec.discards, toasts: toasts40.slice(-2) }));
    P.state.pendingReview = null;
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- R5-04：审稿工作区/差异预览关闭的生命周期（closeModal 不得误伤待合并候选） ----------
  {
    const savedR504 = {
      pendingRevisionClosure: P.state.pendingRevisionClosure,
      pendingReviewDiff: P.state.pendingReviewDiff,
      pendingReview: P.state.pendingReview,
      reviewWorkspace: P.state.reviewWorkspace,
      view: P.state.view,
      currentModal: P.state.currentModal,
      modalStack: P.state.modalStack,
      modalBaseline: P.state.modalBaseline,
      modalProtected: P.state.modalProtected,
      pendingCanonSelection: P.state.pendingCanonSelection,
      pendingCanonRevise: P.state.pendingCanonRevise,
      reviewReportAbandon: P.state.reviewReportAbandon,
      sidebarCollapsed: P.state.sidebarCollapsed,
      editorLayout: P.state.editorLayout,
    };
    const savedRenderR504 = sandbox.render;
    const savedFlagR504 = sandbox.localStorage.getItem('ns_review_workspace_v124');
    const savedHashR504 = sandbox.location.hash;
    const runStoreR504 = sandbox.NovelRevisionRunStore;
    const runRawR504 = sandbox.localStorage.getItem(runStoreR504.storageKey(2, 107));
    const runIdxR504 = sandbox.localStorage.getItem(runStoreR504.indexKey(2, 107));
    const makeCtxR504 = (canonId) => ({
      article: '原文正文',
      patched: { text: '改后正文', applied: [] },
      chapterId: 107,
      selectedIssueIds: ['B01'],
      diffArgs: {
        oldText: '原文正文', newText: '改后正文', chapterId: 107, checklist: 1,
        ...(canonId > 0 ? { canonChangeSetId: canonId, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }] } : {}),
      },
      finalized: {
        status: 'AWAITING_SEMANTIC',
        rows: [{ issue_id: 'B01', final_status: 'AWAITING_SEMANTIC', title: '问题一', patch_count: 1 }],
        findings: [{ id: 'B01', title: '问题一', evidence: [{ role: 'candidate_edit', quote: '原文' }] }],
        closure: null,
      },
      findings: [{ id: 'B01', title: '问题一', evidence: [{ role: 'candidate_edit', quote: '原文' }] }],
      semanticRuns: 0,
      canonChangeSet: canonId > 0 ? { id: canonId } : null,
      canonDecisions: canonId > 0 ? [{ item_id: 701, action: 'note', note: '保留' }] : [],
    });
    // 真实点击路径：带 data-close-modal 的 ✕ /「关闭」由 app.js 全局 click 委托统一走 closeModal()。
    const clickDataCloseModal = async () => {
      for (const fn of (docListeners.get('click') || [])) {
        try { await fn({ target: { closest: (sel) => (sel === '[data-close-modal]' ? {} : null) } }); } catch (_) { /* 无关监听器 */ }
      }
    };

    // A. 默认工作区（review_workspace_v124 默认开）持有 pendingReviewDiff：开关无关弹窗不得清候选/不得 discard
    {
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', true);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      containers['#modal-root'].innerHTML = '';
      const wsOpened = P.openReviewWorkspace(P.state.pendingRevisionClosure.diffArgs);
      await sleep(20);
      const held = P.state.pendingReviewDiff;
      const heldBefore = Boolean(held) && Number(held.canonChangeSetId) === 77 && !rec.discards.includes(77);

      // ① 「作品级质量规则档案」弹窗 → 真实 data-close-modal 关闭（等价点「关闭」/✕）
      P.openQualityProfileModal();
      const qpOpened = !!(P.state.currentModal && String(P.state.currentModal.title || '').includes('质量规则档案'));
      await clickDataCloseModal();
      await sleep(20);
      const keptAfterQuality = P.state.pendingReviewDiff === held && !rec.discards.includes(77);

      // ② 工作区底栏「修稿存档 · 查看/回退」（review-archive-history）→ 打开历史版本面板 → 真实关闭
      await P.handleAction('review-archive-history', { dataset: { chapter: '107' } }, {});
      const archiveOpened = !!(P.state.currentModal && String(P.state.currentModal.title || '').includes('历史保存记录'));
      await clickDataCloseModal();
      await sleep(20);
      const keptAfterArchive = P.state.pendingReviewDiff === held && !rec.discards.includes(77);

      // ③ 任意其他带 data-close-modal 的弹窗 → 真实关闭
      P.openModal({ title: '无关提示', body: '只是看一眼', footer: '<button class="btn" data-close-modal>关闭</button>' });
      await clickDataCloseModal();
      await sleep(20);
      const keptAfterOther = P.state.pendingReviewDiff === held && !rec.discards.includes(77);

      check('R5-04 工作区持有待合并候选时，打开/关闭无关弹窗（质量档案/修稿存档/任意 data-close-modal）不得清 pendingReviewDiff、不得 discard 设定草稿',
        wsOpened && heldBefore && qpOpened && keptAfterQuality && archiveOpened && keptAfterArchive && keptAfterOther && !rec.discards.includes(77),
        JSON.stringify({ wsOpened, heldBefore, qpOpened, keptAfterQuality, archiveOpened, keptAfterArchive, keptAfterOther, discards: rec.discards, diffLeft: !!P.state.pendingReviewDiff, view: P.state.view }));

      // ④ 返回写作台（保留候选语义）：不删候选、不 discard；review-open 能重新打开且仍带同一草稿 77
      await P.reviewWorkspaceBack();
      await sleep(20);
      const backKept = P.state.view === 'writing' && P.state.pendingReviewDiff === held && !rec.discards.includes(77);
      await P.handleAction('review-open', { dataset: { action: 'review-open' } }, {});
      await sleep(20);
      const reopened = P.state.pendingReviewDiff;
      const reopenKept = P.state.view === 'review' && !!reopened && reopened !== held
        && Number(reopened.canonChangeSetId) === 77 && !rec.discards.includes(77);
      check('R5-04 工作区「返回写作台」保留候选（不清 pendingReviewDiff/不 discard），随后 review-open 重开仍可用同一设定草稿继续合并',
        backKept && reopenKept,
        JSON.stringify({ backKept, reopenKept, view: P.state.view, diffLeft: !!P.state.pendingReviewDiff, discards: rec.discards }));
      P.closeModal(); // 工作区里没有差异预览弹窗，closeModal 不得动候选（再确认一次）
      await sleep(10);
      const closeWithNoModalKept = P.state.pendingReviewDiff === reopened && !rec.discards.includes(77);
      check('R5-04 工作区路径下没有差异预览弹窗在屏时调用 closeModal() 不得把候选当"被放弃"清掉',
        closeWithNoModalKept,
        JSON.stringify({ closeWithNoModalKept, diffLeft: !!P.state.pendingReviewDiff, currentModal: P.state.currentModal && P.state.currentModal.kind, discards: rec.discards }));
      containers['#modal-root'].innerHTML = '';
    }

    // B. 旧弹窗模式：只有真实关闭差异预览弹窗（kind='diff-preview'）才 discard，并同步清理 diffArgs/运行上下文/本地恢复记录里的 canon 引用
    {
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', false);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      // 让"刷新后恢复运行记录"这条链有可核对的底稿（restore 会按当前章正文重算底稿指纹）
      P.state.chapters = [{ id: 107, title: '第107章', target_words: 2500, content: '原文正文' }];
      containers['#modal-root'].innerHTML = '';
      P.revisionRunStoreClear(107);
      runStoreR504.save(sandbox.localStorage, runStoreR504.serialize({
        runId: 'run-r504', workId: 2, chapterId: 107,
        baseHash: P.textFingerprint('原文正文'), candidateText: '改后正文',
        patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'AWAITING_SEMANTIC', rows: [],
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }], at: '2026-12-20T00:00:00Z',
      }));
      const viaOldModal = P.presentRevisionResult(P.state.pendingRevisionClosure.diffArgs);
      const oldKind = P.state.currentModal && P.state.currentModal.kind;
      const oldPendingBefore = !!(P.state.pendingReviewDiff && Number(P.state.pendingReviewDiff.canonChangeSetId) === 77);
      P.closeModal(); // 等价点「放弃修改」/✕：真正关闭差异预览弹窗
      await sleep(30);
      const recAfter = P.revisionRunStoreLoad(107);
      const ctxNow = P.state.pendingRevisionClosure;
      const diffArgsCleared = !!(ctxNow && ctxNow.diffArgs) && ctxNow.diffArgs.canonChangeSetId == null
        && Array.isArray(ctxNow.diffArgs.canonDecisions) && ctxNow.diffArgs.canonDecisions.length === 0;
      const ctxCanonCleared = !!ctxNow && ctxNow.canonChangeSet == null
        && (!Array.isArray(ctxNow.canonDecisions) || ctxNow.canonDecisions.length === 0);
      const runStoreCleared = !!recAfter && Number(recAfter.canon_change_set_id) === 0
        && Array.isArray(recAfter.canon_decisions) && recAfter.canon_decisions.length === 0;
      check('R5-04 旧弹窗模式：真正关闭差异预览（kind=diff-preview）才 discard 草稿 77、清空 pendingReviewDiff，并清掉 diffArgs/上下文/本地运行记录里的 canon 引用（刷新恢复不复活已丢弃草稿）',
        viaOldModal === false && oldKind === 'diff-preview' && oldPendingBefore
          && rec.discards.includes(77) && P.state.pendingReviewDiff === null
          && diffArgsCleared && ctxCanonCleared && runStoreCleared,
        JSON.stringify({ viaOldModal, oldKind, oldPendingBefore, discards: rec.discards, diffLeft: !!P.state.pendingReviewDiff, diffArgsCleared, ctxCanonCleared, runStoreCleared, storeId: recAfter && recAfter.canon_change_set_id }));

      // 刷新收口：清空内存态 → 从被清理过的本地运行记录恢复（等价刷新页面后点「恢复」/命中深链接）
      // → 恢复出来的 diffArgs 与 prime 出来的候选都不得再带已丢弃的 canon 77。
      P.state.pendingRevisionClosure = null;
      P.state.pendingReviewDiff = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      let restoreErr = '';
      let restoreOk = false;
      try { restoreOk = await P.reviewWorkspaceRestoreRun(); } catch (e) { restoreErr = e && e.message ? e.message : String(e); }
      await sleep(20);
      const restoredCtx = P.state.pendingRevisionClosure || {};
      const restoredDiffArgs = restoredCtx.diffArgs || {};
      const restoredPending = P.state.pendingReviewDiff || {};
      const refreshRestoreClean = !restoreErr && restoreOk === false /* 旧弹窗模式 → presentRevisionResult 返回 false */
        && String(restoredDiffArgs.newText || '') === '改后正文'
        && restoredDiffArgs.canonChangeSetId == null
        && (!Array.isArray(restoredDiffArgs.canonDecisions) || restoredDiffArgs.canonDecisions.length === 0)
        && restoredPending.canonChangeSetId === null
        && (!Array.isArray(restoredPending.canonDecisions) || restoredPending.canonDecisions.length === 0)
        && !rec.discards.slice(1).length;
      check('R5-04 刷新收口：放弃后从本地运行记录恢复，diffArgs 与重开候选仍不带已丢弃的 canonChangeSetId/canonDecisions（恢复不会复活旧 id）',
        refreshRestoreClean,
        restoreErr || JSON.stringify({ restoreOk, diff: { text: restoredDiffArgs.newText, id: restoredDiffArgs.canonChangeSetId, dec: (restoredDiffArgs.canonDecisions || []).length }, pending: { id: restoredPending.canonChangeSetId, dec: (restoredPending.canonDecisions || []).length }, discards: rec.discards }));
      P.closeModal(); // 关掉恢复打开的差异预览（无 canon 引用 → 不应再 discard）
      await sleep(20);

      // 放弃后经由 review-open 重开（旧弹窗模式与工作区模式两条入口）都不得再带旧 canon
      await P.handleAction('review-open', { dataset: { action: 'review-open' } }, {});
      await sleep(20);
      const reopenedOld = P.state.pendingReviewDiff || {};
      const reopenedOldClean = String(reopenedOld.newText || '') === '改后正文'
        && reopenedOld.chapterId === 107 && reopenedOld.canonChangeSetId === null
        && Array.isArray(reopenedOld.canonDecisions) && reopenedOld.canonDecisions.length === 0;
      P.closeModal(); // 关闭重开的差异预览（已无 canon 引用，不应再 discard）
      await sleep(20);
      const discardsAfterReopen = rec.discards.length;
      P.setRevisionFeature('review_workspace_v124', true);
      await P.handleAction('review-open', { dataset: { action: 'review-open' } }, {});
      await sleep(20);
      const reopenedWs = P.state.pendingReviewDiff || {};
      const reopenedWsClean = P.state.view === 'review' && String(reopenedWs.newText || '') === '改后正文'
        && reopenedWs.canonChangeSetId === null
        && Array.isArray(reopenedWs.canonDecisions) && reopenedWs.canonDecisions.length === 0;
      check('R5-04 放弃差异预览后 review-open/重开（旧弹窗与工作区两条入口）不再把旧 canonChangeSetId/canonDecisions 带进候选（adopt 不会带已丢弃草稿 id）',
        reopenedOldClean && discardsAfterReopen === rec.discards.length && reopenedWsClean,
        JSON.stringify({ old: { text: reopenedOld.newText, id: reopenedOld.canonChangeSetId, dec: (reopenedOld.canonDecisions || []).length }, ws: { view: P.state.view, text: reopenedWs.newText, id: reopenedWs.canonChangeSetId, dec: (reopenedWs.canonDecisions || []).length }, discardsAfterReopen, discards: rec.discards }));
      containers['#modal-root'].innerHTML = '';
    }

    // C. 新一轮覆盖 / 刷新 / 清理收口：旧候选被新候选覆盖时旧草稿要 discard；刷新可恢复的旧记录不盲目 discard
    {
      // C1：工作区旧候选（第107章，草稿 77）被新一轮同章候选（草稿 78）覆盖：
      //     新轮次 persistRevisionRun 覆盖本地记录 → presentRevisionResult 覆盖 pendingReviewDiff。
      //     旧草稿必须 discard 恰一次，旧引用不残留，新候选完整保留自己的草稿 78。
      //     上一个子用例留下的本地记录先清掉（在新建 rec 之前，避免它的收口 discard 混进本用例计数）。
      P.revisionRunStoreClear(107);
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', true);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      containers['#modal-root'].innerHTML = '';
      runStoreR504.save(sandbox.localStorage, runStoreR504.serialize({
        runId: 'run-old-77', workId: 2, chapterId: 107,
        baseHash: P.textFingerprint('原文正文'), candidateText: '改后正文',
        patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'AWAITING_SEMANTIC', rows: [],
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '旧决策' }], at: '2026-12-20T00:00:00Z',
      }));
      const openedOldC1 = P.openReviewWorkspace(P.state.pendingRevisionClosure.diffArgs);
      await sleep(20);
      const oldPending77C1 = !!(P.state.pendingReviewDiff && Number(P.state.pendingReviewDiff.canonChangeSetId) === 77);
      const newCtx78 = makeCtxR504(78);
      newCtx78.diffArgs.newText = '二轮改后正文';
      newCtx78.patched = { text: '二轮改后正文', applied: [] };
      newCtx78.diffArgs.canonDecisions = [{ item_id: 702, action: 'edit', note: '新决策' }];
      newCtx78.canonDecisions = [{ item_id: 702, action: 'edit', note: '新决策' }];
      P.state.pendingRevisionClosure = newCtx78;
      const savedNewC1 = P.revisionRunStoreSave(newCtx78, newCtx78.finalized);
      const openedNewC1 = P.presentRevisionResult(newCtx78.diffArgs);
      await sleep(30);
      const pendingNewC1 = P.state.pendingReviewDiff || {};
      const recAfterC1 = P.revisionRunStoreLoad(107);
      const c1Ok = openedOldC1 && oldPending77C1 && !!(savedNewC1 && savedNewC1.ok) && openedNewC1 === true
        && JSON.stringify(rec.discards) === JSON.stringify([77])
        && Number(pendingNewC1.canonChangeSetId) === 78
        && Array.isArray(pendingNewC1.canonDecisions) && pendingNewC1.canonDecisions[0] && pendingNewC1.canonDecisions[0].note === '新决策'
        && Number(pendingNewC1.chapterId) === 107 && String(pendingNewC1.newText) === '二轮改后正文'
        && newCtx78.diffArgs.canonChangeSetId === 78 && !!(newCtx78.canonChangeSet && newCtx78.canonChangeSet.id === 78)
        && !!recAfterC1 && Number(recAfterC1.canon_change_set_id) === 78
        && Array.isArray(recAfterC1.canon_decisions) && recAfterC1.canon_decisions[0] && recAfterC1.canon_decisions[0].note === '新决策';
      check('R5-04 新一轮覆盖（同章）：旧候选（草稿 77）被新候选（草稿 78）覆盖 → 旧草稿 discard 恰一次、旧引用不残留，新候选与本地记录保留自己的草稿 78',
        c1Ok,
        JSON.stringify({ openedOldC1, oldPending77C1, savedNewOk: !!(savedNewC1 && savedNewC1.ok), openedNewC1, discards: rec.discards, pendingCanon: pendingNewC1.canonChangeSetId, newCtxCanon: newCtx78.diffArgs.canonChangeSetId, recCanon: recAfterC1 && recAfterC1.canon_change_set_id, recDec: recAfterC1 && recAfterC1.canon_decisions && recAfterC1.canon_decisions[0] }));
      containers['#modal-root'].innerHTML = '';
    }
    {
      // C2：跨章覆盖：旧候选（第107章，草稿 77）被另一章的新候选（无 canon）覆盖
      P.revisionRunStoreClear(107); // 先清掉 C1 留下的记录（在新建 rec 之前，避免其收口 discard 混入本用例计数）
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', true);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      P.state.chapters = [{ id: 107, title: '第107章' }, { id: 108, title: '第108章' }];
      containers['#modal-root'].innerHTML = '';
      runStoreR504.save(sandbox.localStorage, runStoreR504.serialize({
        runId: 'run-old-77', workId: 2, chapterId: 107,
        baseHash: P.textFingerprint('原文正文'), candidateText: '改后正文',
        patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'AWAITING_SEMANTIC', rows: [],
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '旧决策' }], at: '2026-12-20T00:00:00Z',
      }));
      const openedOldC2 = P.openReviewWorkspace(P.state.pendingRevisionClosure.diffArgs);
      await sleep(20);
      const oldPending77C2 = !!(P.state.pendingReviewDiff && Number(P.state.pendingReviewDiff.canonChangeSetId) === 77);
      const newArgs108 = { oldText: '第108章原文', newText: '第108章改后正文', chapterId: 108 };
      const newCtx108 = {
        article: '第108章原文', patched: { text: '第108章改后正文', applied: [] }, chapterId: 108,
        selectedIssueIds: [], diffArgs: newArgs108,
        finalized: { status: 'AWAITING_SEMANTIC', rows: [], findings: [], closure: null },
        findings: [], semanticRuns: 0, canonChangeSet: null, canonDecisions: [],
      };
      P.state.pendingRevisionClosure = newCtx108;
      const openedNewC2 = P.presentRevisionResult(newArgs108);
      await sleep(30);
      const pendingNewC2 = P.state.pendingReviewDiff || {};
      const recOld107 = P.revisionRunStoreLoad(107);
      const c2Ok = openedOldC2 && oldPending77C2 && openedNewC2 === true
        && JSON.stringify(rec.discards) === JSON.stringify([77])
        && Number(pendingNewC2.chapterId) === 108 && pendingNewC2.canonChangeSetId === null
        && Array.isArray(pendingNewC2.canonDecisions) && pendingNewC2.canonDecisions.length === 0
        && String(pendingNewC2.newText) === '第108章改后正文'
        && !!recOld107 && String(recOld107.candidate_text) === '改后正文'
        && Number(recOld107.canon_change_set_id) === 0
        && Array.isArray(recOld107.canon_decisions) && recOld107.canon_decisions.length === 0;
      check('R5-04 新一轮覆盖（跨章）：旧候选（第107章，草稿 77）被另一章无 canon 新候选覆盖 → 旧草稿 discard，旧章本地记录的 canon 引用清零（候选本身保留），新候选 canon=null 正常',
        c2Ok,
        JSON.stringify({ openedOldC2, oldPending77C2, openedNewC2, discards: rec.discards, newChapter: pendingNewC2.chapterId, newCanon: pendingNewC2.canonChangeSetId, oldRec: recOld107 && { canon: recOld107.canon_change_set_id, dec: (recOld107.canon_decisions || []).length, candidate: recOld107.candidate_text } }));
      containers['#modal-root'].innerHTML = '';
    }
    {
      // C3：反向守卫——同 id 重建（撤销一处/复验重开）与「同章新候选无显式 canon 沿用旧候选」都不得误 discard
      P.revisionRunStoreClear(107);
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', true);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      containers['#modal-root'].innerHTML = '';
      P.openReviewWorkspace(P.state.pendingRevisionClosure.diffArgs);
      await sleep(20);
      const firstPendingC3 = P.state.pendingReviewDiff;
      const rebuiltSame = P.openReviewWorkspace({
        oldText: '原文正文', newText: '改后正文（重建）', chapterId: 107,
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }],
      });
      await sleep(20);
      const pendingRebuilt = P.state.pendingReviewDiff || {};
      const noDiscardOnRebuild = rec.discards.length === 0 && rebuiltSame === true
        && Number(pendingRebuilt.canonChangeSetId) === 77 && String(pendingRebuilt.newText) === '改后正文（重建）';
      const inheritedNew = P.openReviewWorkspace({ oldText: '原文正文', newText: '改后正文（同章无显式 canon）', chapterId: 107 });
      await sleep(20);
      const pendingInherited = P.state.pendingReviewDiff || {};
      const inheritKept = inheritedNew === true && rec.discards.length === 0
        && Number(pendingInherited.canonChangeSetId) === 77
        && Array.isArray(pendingInherited.canonDecisions) && pendingInherited.canonDecisions.length === 1
        && pendingInherited.canonDecisions[0].note === '保留';
      check('R5-04 新一轮覆盖的反向守卫：同 id 重建（撤销一处/复验重开）与同章无 canon 新候选沿用旧候选草稿时都不得误 discard',
        !!firstPendingC3 && noDiscardOnRebuild && inheritKept,
        JSON.stringify({ discards: rec.discards, rebuiltCanon: pendingRebuilt.canonChangeSetId, inheritedCanon: pendingInherited.canonChangeSetId }));
      containers['#modal-root'].innerHTML = '';
    }
    {
      // C4：刷新收口——本地记录仍可恢复旧候选时保留草稿（恢复不 discard）；仅当记录被新轮次成功覆盖才 discard
      P.revisionRunStoreClear(107);
      const rec = setupPipeline();
      P.setRevisionFeature('review_workspace_v124', true);
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = null;
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      P.state.chapters = [{ id: 107, title: '第107章', target_words: 2500, content: '原文正文' }];
      containers['#modal-root'].innerHTML = '';
      runStoreR504.save(sandbox.localStorage, runStoreR504.serialize({
        runId: 'run-refresh-77', workId: 2, chapterId: 107,
        baseHash: P.textFingerprint('原文正文'), candidateText: '改后正文',
        patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'AWAITING_SEMANTIC', rows: [],
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }], at: '2026-12-20T00:00:00Z',
      }));
      let restoredOkC4 = false;
      try { restoredOkC4 = await P.reviewWorkspaceRestoreRun(); } catch (_) { restoredOkC4 = false; }
      await sleep(20);
      const restoredPendingC4 = P.state.pendingReviewDiff || {};
      const refreshKept = restoredOkC4 === true && Number(restoredPendingC4.canonChangeSetId) === 77
        && rec.discards.length === 0;
      const refreshDiscardsC4 = rec.discards.slice(); // 刷新恢复当下的 discard 记录（后面覆盖轮次会再追加）
      // 再模拟一次刷新（内存态清空、旧记录 77 仍在），开新一轮（草稿 78）
      P.state.pendingRevisionClosure = null;
      P.state.pendingReviewDiff = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      const newCtx78C4 = makeCtxR504(78);
      // ① 落盘失败：旧记录仍可恢复 → 不得 discard 旧草稿
      const realSetItem = sandbox.localStorage.setItem;
      let failOnce = 0;
      sandbox.localStorage.setItem = function (k, v) {
        if (String(k).includes('ns_revision_run:2:107') && failOnce === 0) { failOnce += 1; throw new Error('模拟配额不足'); }
        return realSetItem.call(this, k, v);
      };
      const saveFailC4 = P.revisionRunStoreSave(newCtx78C4, newCtx78C4.finalized);
      sandbox.localStorage.setItem = realSetItem;
      const recStillOld = P.revisionRunStoreLoad(107);
      const failKept = !!(saveFailC4 && saveFailC4.ok !== true) && rec.discards.length === 0
        && !!recStillOld && Number(recStillOld.canon_change_set_id) === 77;
      // ② 落盘成功覆盖旧记录：旧候选不再可恢复 → discard 旧草稿 77，新记录带 78
      const saveOkC4 = P.revisionRunStoreSave(newCtx78C4, newCtx78C4.finalized);
      P.presentRevisionResult(newCtx78C4.diffArgs);
      await sleep(30);
      const recNowC4 = P.revisionRunStoreLoad(107);
      const pendingNowC4 = P.state.pendingReviewDiff || {};
      const overwriteSettled = !!(saveOkC4 && saveOkC4.ok) && JSON.stringify(rec.discards) === JSON.stringify([77])
        && !!recNowC4 && Number(recNowC4.canon_change_set_id) === 78
        && Number(pendingNowC4.canonChangeSetId) === 78;
      check('R5-04 刷新收口：本地运行记录仍可恢复旧候选时保留草稿（恢复不 discard）；仅当新轮次覆盖记录成功（落盘失败则保留旧记录）才 discard 旧草稿 77',
        refreshKept && failKept && overwriteSettled,
        JSON.stringify({ restoredOkC4, refreshDiscards: refreshDiscardsC4, refreshRestoredCanon: restoredPendingC4.canonChangeSetId, saveFailOk: saveFailC4 && saveFailC4.ok, failOnce, failKept, saveOk: saveOkC4 && saveOkC4.ok, overwriteSettled, discards: rec.discards, recCanon: recNowC4 && recNowC4.canon_change_set_id, pendingCanon: pendingNowC4.canonChangeSetId }));
      containers['#modal-root'].innerHTML = '';
    }
    {
      // C5：清理收口——本地运行记录被清掉（内存里没有候选在消费该草稿）→ 旧草稿 discard + 上下文旧引用清零
      P.revisionRunStoreClear(107); // 先清掉 C4 留下的记录（在新建 rec 之前，避免其收口 discard 混入本用例计数）
      const rec = setupPipeline();
      sandbox.render = async () => {};
      P.state.pendingRevisionClosure = makeCtxR504(77);
      P.state.pendingReviewDiff = null;
      P.state.pendingReview = null;
      P.state.reviewWorkspace = null;
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.view = 'writing';
      containers['#modal-root'].innerHTML = '';
      runStoreR504.save(sandbox.localStorage, runStoreR504.serialize({
        runId: 'run-clear-77', workId: 2, chapterId: 107,
        baseHash: P.textFingerprint('原文正文'), candidateText: '改后正文',
        patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'AWAITING_SEMANTIC', rows: [],
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }], at: '2026-12-20T00:00:00Z',
      }));
      const clearedC5 = P.revisionRunStoreClear(107);
      await sleep(20);
      const ctxAfterC5 = P.state.pendingRevisionClosure || {};
      const ctxRefsClearedC5 = (!ctxAfterC5.diffArgs || ctxAfterC5.diffArgs.canonChangeSetId == null)
        && ctxAfterC5.canonChangeSet == null
        && (!Array.isArray(ctxAfterC5.canonDecisions) || ctxAfterC5.canonDecisions.length === 0);
      check('R5-04 清理收口：本地运行记录被清掉（无内存候选消费该草稿）→ 旧草稿 77 discard，上下文里的旧 canon 引用一并清零',
        clearedC5 === true && P.revisionRunStoreLoad(107) === null
          && JSON.stringify(rec.discards) === JSON.stringify([77]) && ctxRefsClearedC5,
        JSON.stringify({ clearedC5, recLeft: P.revisionRunStoreLoad(107), discards: rec.discards, ctxRefsClearedC5, diffArgsCanon: ctxAfterC5.diffArgs && ctxAfterC5.diffArgs.canonChangeSetId }));
      containers['#modal-root'].innerHTML = '';
    }

    // D. 合并冲突框 / 明确覆盖确认被 ✕ / Esc 关闭时，等着的 Promise 必须收口（不得悬挂）
    {
      const rec = setupPipeline();
      P.state.currentModal = null;
      P.state.modalStack = [];
      P.state.modalBaseline = null;
      containers['#modal-root'].innerHTML = '';
      P.state.pendingReviewDiff = {
        newText: '候选正文', oldText: '原文正文', chapterId: 107,
        canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '保留' }],
        patches: [], coverage: [], proposalIds: [], proposalRefs: [], operationKey: 'merge-r504-close',
        verifiedContentHash: '', unresolvedIssueIds: [],
      };
      const pendingKeptRef = P.state.pendingReviewDiff;
      const gate = {
        verdict: 'BASE_STALE', reasons: ['BASE_CHANGED_SINCE_PREVIEW'], currentHash: 'H1',
        candidateHash: P.contentHashOf('候选正文'), currentText: '库里已改', updatedAt: 'T2',
      };
      const conflictP = P.showMergeConflictDialog({ gate, pending: pendingKeptRef, chapterId: 107 });
      const conflictOpened = !!(P.state.pendingMergeConflict && P.state.currentModal
        && String(P.state.currentModal.title || '').includes('被改过'));
      P.closeModal(); // 等价于点 ✕ / Esc：不是差异预览弹窗，候选不得被消费
      const conflictChoice = await Promise.race([conflictP, sleep(80).then(() => 'timeout')]);
      const conflictSettled = conflictChoice === 'cancel' && P.state.pendingMergeConflict === null
        && P.state.pendingReviewDiff === pendingKeptRef && Number(pendingKeptRef.canonChangeSetId) === 77
        && rec.discards.length === 0;
      const forceP = P.showForceOverwriteConfirm({ gate, chapterId: 107 });
      const forceOpened = !!(P.state.pendingMergeForce && P.state.currentModal
        && String(P.state.currentModal.title || '').includes('替换当前正文'));
      P.closeModal(); // 等价于点 ✕ / Esc
      const forceChoice = await Promise.race([forceP, sleep(80).then(() => 'timeout')]);
      const forceSettled = forceChoice === false && P.state.pendingMergeForce === null
        && P.state.pendingReviewDiff === pendingKeptRef && rec.discards.length === 0;
      check('R5-04 合并冲突框/明确覆盖确认被 ✕/Esc 关闭（closeModal）时 Promise 以"取消"收口（不悬挂），且保留待合并候选、不 discard 设定草稿',
        conflictOpened && conflictSettled && forceOpened && forceSettled,
        JSON.stringify({ conflictOpened, conflictChoice, conflictSettled, forceOpened, forceChoice, forceSettled, discards: rec.discards, pendingLeft: !!P.state.pendingReviewDiff, pendingConflict: !!P.state.pendingMergeConflict, pendingForce: !!P.state.pendingMergeForce }));
      containers['#modal-root'].innerHTML = '';
    }

    // 恢复
    if (savedFlagR504 == null) sandbox.localStorage.removeItem('ns_review_workspace_v124');
    else sandbox.localStorage.setItem('ns_review_workspace_v124', savedFlagR504);
    if (runRawR504 == null) sandbox.localStorage.removeItem(runStoreR504.storageKey(2, 107));
    else sandbox.localStorage.setItem(runStoreR504.storageKey(2, 107), runRawR504);
    if (runIdxR504 == null) sandbox.localStorage.removeItem(runStoreR504.indexKey(2, 107));
    else sandbox.localStorage.setItem(runStoreR504.indexKey(2, 107), runIdxR504);
    sandbox.location.hash = savedHashR504;
    sandbox.render = savedRenderR504;
    Object.assign(P.state, savedR504);
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- NR-11：流式断流回退 harness 成功后取消，落草稿不得用陈旧 partial 覆盖完整稿 ----------
  {
    const rec = setupPipeline({ useRealResult: true });
    const partial = '半截旧稿内容。'.repeat(60);
    sandbox.streamAIDirectWrite = async () => { const e = new Error('流式断流'); e.partialText = partial; throw e; };
    sandbox.runHarnessJob = async () => ({ output: '完整正文：他推开门，雨声灌进来。'.repeat(60) });
    containers['#modal-root'].innerHTML = '';
    const px = P.performToolbarAIWrite('续写本章');
    let opened = false;
    for (let i = 0; i < 300 && !opened; i += 1) { await sleep(10); opened = String(containers['#modal-root'].innerHTML).includes('AI 写作结果'); }
    await P.handleAction('ai-write-stop', { dataset: { action: 'ai-write-stop' } }, {});
    await Promise.race([px, sleep(1500)]);
    await sleep(80);
    const posts = rec.api
      .filter((x) => x.u.includes('/novel/draft') && x.body && typeof x.body.content === 'string' && x.body.content.length > 0)
      .map((x) => String(x.body.content));
    const last = posts[posts.length - 1] || '';
    check('NR-11 流式断流回退 harness 成功 → 结果弹窗取消：/novel/draft 最后一次写入是完整稿，不被陈旧 partial 覆盖',
      opened && posts.length >= 1 && last !== partial && last.startsWith('完整正文'),
      JSON.stringify({ opened, posts: posts.map((d) => d.length), lastHead: last.slice(0, 12), partialLen: partial.length }));
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- NR-19：质检修复提示词与草稿正典口径一致 + repair_full 透传作者 decisions ----------
  {
    const cs = { id: 9, items: [{ id: 1, op: 'add', target: 'character', name: '新同学', after_json: '{"name":"新同学"}' }] };
    const decisions = [{ item_id: 1, action: 'note', note: '保留新同学' }];
    const repairWith = P.buildAIWriteRepairPrompt('正文内容', ['与草稿正典冲突'], { scene_goal: '目标' }, 2000, { canonChangeSet: cs, canonDecisions: decisions });
    const repairWithout = P.buildAIWriteRepairPrompt('正文内容', ['与草稿正典冲突'], { scene_goal: '目标' }, 2000, {});
    const meta = P.longTextKindMeta('repair_full', { issues: ['与草稿正典冲突'], blueprint: { scene_goal: '目标' }, targetWords: 2000, canonChangeSet: cs, canonDecisions: decisions });
    const probeText = String((meta && typeof meta.probe === 'function' ? meta.probe('正文内容') : []).map((m) => m && m.content).join('\n'));
    check('NR-19 质检修复提示词：有草稿正典时改用「以草稿正典为准」口径（不再与固定禁令自相矛盾）并透传作者决策；repair_full 同口径；无正典保持旧禁令',
      repairWith.includes('本次草稿设定变更（草稿正典') && repairWith.includes('以本次草稿正典为准')
        && !repairWith.includes('不得新增正文与设定里没有的事实或设定')
        && repairWith.includes('作者备注：保留新同学')
        && repairWithout.includes('不得新增正文与设定里没有的事实或设定')
        && !repairWithout.includes('本次草稿设定变更（草稿正典') && !repairWithout.includes('修稿只修下面列出的问题：以本次草稿正典为准')
        && probeText.includes('本次草稿设定变更（草稿正典') && probeText.includes('以本次草稿正典为准') && probeText.includes('作者备注：保留新同学')
        && !probeText.includes('不得新增正文与设定里没有的事实或设定'),
      JSON.stringify({ withBlock: repairWith.includes('本次草稿设定变更（草稿正典'), withFixedBan: repairWith.includes('不得新增正文与设定里没有的事实或设定'), probeHasNote: probeText.includes('作者备注：保留新同学'), without: repairWithout.includes('不得新增正文与设定里没有的事实或设定') }));
  }

  // ---------- NR-20：按已保存蓝图生成 → 重新生成：仍沿用该蓝图，不重新规划/不重复弹蓝图确认 ----------
  {
    const rec = setupPipeline();
    let confirmCalls = 0;
    sandbox.showBlueprintConfirm = async (b) => { confirmCalls += 1; return { ...b, skip: false, target_words: 2500 }; };
    sandbox.showAIWritingResult = async (a, s, p, t, j, m) => { rec.results.push({ meta: m }); return rec.results.length === 1 ? 'regenerate' : null; };
    let errE = '';
    try { await P.performToolbarAIWrite(null, { blueprint: bpStub }); } catch (e) { errE = e.message; }
    check('NR-20 按已保存蓝图生成→重新生成：第二轮仍沿用已保存蓝图（蓝图确认只弹 1 次、不重新规划）',
      confirmCalls === 1 && rec.results.length === 2,
      JSON.stringify({ confirmCalls, rounds: rec.results.length, err: errE }));
    containers['#modal-root'].innerHTML = '';
  }

  // ---------- NR-21：修订后重开弹窗的备注回填不被重复提交为 action:note ----------
  {
    const savedArticleN21 = P.state.pendingAIArticle;
    const savedQSA = sandbox.document.querySelectorAll;
    P.state.pendingAIArticle = { canonChangeSet: { id: 78, items: [{ id: 12, op: 'add', target: 'character', name: '新同学', author_action: 'note', author_note: '保留这个设定', after_json: '{"name":"新同学"}' }] } };
    const modalHtmlN21 = P.canonChangeSetPanelHtml(P.state.pendingAIArticle.canonChangeSet);
    sandbox.document.querySelectorAll = (sel, noteOverride) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '12' },
      querySelector: (s) => ({
        '[data-canon-action]': { value: 'accept' },
        '[data-canon-note]': { value: (/data-canon-note[^>]*value="([^"]*)"/.exec(modalHtmlN21) || [])[1] || '' },
        '[data-canon-value]': { value: '{}' }
      }[s])
    }] : []);
    const selUnchanged = P.captureCanonSelection();
    sandbox.document.querySelectorAll = (sel) => (sel === '[data-canon-item]' ? [{
      dataset: { itemId: '12' },
      querySelector: (s) => ({ '[data-canon-action]': { value: 'accept' }, '[data-canon-note]': { value: '保留这个设定（改过）' }, '[data-canon-value]': { value: '{}' } }[s])
    }] : []);
    const selChanged = P.captureCanonSelection();
    sandbox.document.querySelectorAll = savedQSA;
    P.state.pendingAIArticle = savedArticleN21;
    check('NR-21 修订后重开的备注未改动时提交 accept（不重复发 action:note 写第二条反馈）；备注被改过仍发 action:note',
      /data-canon-note[^>]*value="保留这个设定"/.test(modalHtmlN21)
        && selUnchanged.ok && selUnchanged.decisions[0].action === 'accept' && !('note' in selUnchanged.decisions[0])
        && selChanged.ok && selChanged.decisions[0].action === 'note' && selChanged.decisions[0].note === '保留这个设定（改过）',
      JSON.stringify({ unchanged: selUnchanged.decisions[0], changed: selChanged.decisions[0] }));
  }

  // ---------- NR-22：修稿运行记录持久化 canon 选择并向后兼容旧记录 ----------
  {
    const S = sandbox.NovelRevisionRunStore;
    const recNew = S.serialize({
      runId: 'r1', workId: 2, chapterId: 107, reviewId: 5, baseHash: 'H1', candidateText: '候选正文',
      patches: [], semanticByIssue: {}, semanticRuns: 0, status: 'VERIFIED_CANDIDATE', rows: [], at: '2026-12-20T00:00:00Z',
      canonChangeSetId: 77, canonDecisions: [{ item_id: 701, action: 'note', note: '备注甲' }],
    });
    const restoredNew = S.restore(recNew, { currentText: '同一正文', hashOf: () => 'H1' });
    const legacyRec = { ...recNew };
    delete legacyRec.canon_change_set_id; delete legacyRec.canon_decisions;
    const restoredOld = S.restore(legacyRec, { currentText: '同一正文', hashOf: () => 'H1' });
    // 走 P.revisionRunStoreSave：ctx.canonChangeSet/canonDecisions 必须写进本地记录
    P.state.workId = 2; P.state.work = { id: 2, title: '第2部' };
    const ctx22 = {
      patched: { text: '候选正文', applied: [] }, chapterId: 107, reviewId: 5, semanticByIssue: {}, semanticRuns: 0,
      canonChangeSet: { id: 77 }, canonDecisions: [{ item_id: 701, action: 'note', note: '备注甲' }],
    };
    P.revisionRunStoreClear(107);
    P.revisionRunStoreSave(ctx22, { candidate: { original_hash: 'H1' }, status: 'VERIFIED_CANDIDATE', rows: [] });
    const loaded22 = P.revisionRunStoreLoad(107);
    check('NR-22 修稿运行记录持久化 canonChangeSetId/canonDecisions（刷新恢复仍带 canon），旧记录缺字段按 0/[] 兼容',
      recNew.canon_change_set_id === 77 && Array.isArray(recNew.canon_decisions) && recNew.canon_decisions[0].note === '备注甲'
        && restoredNew.ok && restoredNew.canonChangeSetId === 77 && restoredNew.canonDecisions[0].item_id === 701
        && restoredOld.ok && restoredOld.canonChangeSetId === 0 && Array.isArray(restoredOld.canonDecisions) && restoredOld.canonDecisions.length === 0
        && loaded22 && Number(loaded22.canon_change_set_id) === 77 && Array.isArray(loaded22.canon_decisions) && loaded22.canon_decisions[0].note === '备注甲',
      JSON.stringify({ newId: recNew.canon_change_set_id, restoredId: restoredNew.canonChangeSetId, oldId: restoredOld.canonChangeSetId, loadedId: loaded22 && loaded22.canon_change_set_id }));
    P.revisionRunStoreClear(107);
  }

  // ---------- 恢复全局/状态 ----------
  Object.assign(P.state, savedState);
  Object.assign(sandbox, savedGlobal);
  if (prevEditor === undefined) delete containers['#editor-content']; else containers['#editor-content'] = prevEditor;
  containers['#modal-root'].innerHTML = '';
  stopBar.hidden = true;
}

// ============================================================================
// NS-005 / NS-030 / NS-031 / NS-034 / NS-037 / NS-044 整改回归
// 全部离线：本地假服务端（内存行）、延迟触发慢响应、静态文件检查；不连任何真实实例。
// ============================================================================
{
  const savedFe = {
    api: sandbox.api, fetch: sandbox.fetch, toast: sandbox.toast, confirm: sandbox.confirm,
    downloadExport: sandbox.downloadExport, sanitize: sandbox.sanitizeEditorHtml,
    runHarness: sandbox.runHarnessJob, loadWorkData: sandbox.loadWorkData, render: sandbox.render,
    refreshProposalBadge: sandbox.refreshProposalBadge, reportClientLog: sandbox.reportClientLog,
    directAIWrite: sandbox.directAIWrite, aiContextTruncated: sandbox.aiContextTruncated,
    workId: P.state.workId, loadedWorkId: P.state.loadedWorkId, work: P.state.work, view: P.state.view,
    chapters: P.state.chapters, currentChapterId: P.state.currentChapterId, works: P.state.works,
    workMeta: new Map(P.state.workMeta), editorLayout: P.state.editorLayout,
    worksQuery: P.state.worksQuery, demoStatusLoaded: P.state.demoStatusLoaded, demoStatus: P.state.demoStatus,
    content: containers['#content'], editorContent: containers['#editor-content'],
    editorTitle: containers['#editor-title'], editorStatus: containers['#editor-status'],
    recovery: containers['#chapter-recovery'], draft: P.state.chapterDraft, review: P.state.chapterReview,
    jobs: P.state.chapterJobs, bps: P.state.chapterBlueprints
  };
  const waitTick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  // 测试桩的 DOMParser 解析不出节点 → 真实 sanitizeEditorHtml 会返回空串；与 F3 同一处理：用身份消毒
  sandbox.sanitizeEditorHtml = (h) => String(h == null ? '' : h);

  const resetSaveState = () => {
    clearTimeout(P.state.editorSaveTimer); P.state.editorSaveTimer = null;
    clearTimeout(P.state.editorSaveRetryTimer); P.state.editorSaveRetryTimer = null;
    P.state.editorSaveRetryStep = 0;
    P.state.editorComposing = false;
    P.state.editorSaveSnapshot = null;
    P.state.editorPendingByChapter = new Map();
    P.state.editorSaveInFlight = new Map();
    P.state.editorInFlightMeta = new Map();
    P.state.editorConflictByChapter = new Map();
    P.state.editorFailedByChapter = new Map();
    P.state.editorEmptyBlockedByChapter = new Map();
    P.state.editorConflictSnapshot = null;
    P.state.editorSaveFailedSnapshot = null;
    P.state.editorEmptyBlocked = null;
    P.state.editorMirrorConflict = null;
    P.state.editorMirrorFailed = null;
    P.state.editorMirrorEmpty = null;
    P.state.editorLastSavedChapter = 0;
    P.state.editorLastSavedGen = 0;
    P.state.editorLocalDrafts = new Map();
    P.state.editorLocalDraftsLoaded = true;
    P.state.editorUnsavedNoticeKey = '';
    try { sandbox.localStorage.removeItem('ns_editor_drafts_v1'); } catch (_) {}
  };
  const mkEnv = (rows, activeId = rows[0].id) => {
    P.state.workId = 77;
    P.state.chapters = rows.map((r) => ({ ...r }));
    P.state.currentChapterId = activeId;
    const editor = mkEl('editor-content', 'div');
    editor.dataset.chapterId = String(activeId);
    const activeRow = rows.find((r) => r.id === activeId);
    editor.innerHTML = activeRow ? activeRow.content : '';
    const titleEl = mkEl('editor-title', 'input'); titleEl.value = activeRow ? activeRow.title : '';
    const status = mkEl('editor-status', 'div');
    const rec = mkEl('chapter-recovery', 'div');
    containers['#editor-content'] = editor; containers['#editor-title'] = titleEl;
    containers['#editor-status'] = status; containers['#chapter-recovery'] = rec;
    return { editor, titleEl, status, rec };
  };
  const mkServer = (initialRows = []) => {
    const rows = new Map(initialRows.map((r) => [r.id, { ...r }]));
    const calls = [];
    const srv = { rows, calls, failMode: { put: null } };
    let ver = 0;
    srv.api = async (p, o = {}) => {
      const url = String(p);
      const method = (o.method || 'GET').toUpperCase();
      const body = o.body ? (typeof o.body === 'string' ? JSON.parse(o.body) : o.body) : undefined;
      calls.push({ url, method, body });
      if (url === '/chapter_versions' && method === 'POST') return { id: ++ver, created_at: 'T' };
      if (url.startsWith('/chapter_versions?')) return [];
      if (url.startsWith('/novel/draft')) return { draft: null };
      if (url.startsWith('/novel/review')) return { review: null };
      if (url.startsWith('/harness/recoverable')) return { jobs: [] };
      if (url.startsWith('/novel/chapter_blueprints')) return { blueprints: [], limit: 2 };
      const m = url.match(/^\/chapters\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        const row = rows.get(id);
        if (method === 'PUT') {
          if (srv.failMode.put) {
            const outcome = await srv.failMode.put({ id, body, row, rows, calls });
            if (outcome && outcome.error) throw outcome.error;
          }
          if (!row) { const e = new Error('Not found'); e.status = 404; throw e; }
          row.content = String(body.content);
          row.title = body.title || row.title;
          row.summary = body.summary !== undefined ? body.summary : row.summary;
          row.updated_at = 'srv-' + (++ver);
          return { ...row };
        }
        return { ...(row || {}), content_hash: 'h-' + ((rows.get(id) && rows.get(id).updated_at) || '') };
      }
      return { ok: true };
    };
    return srv;
  };
  const putCalls = (srv) => srv.calls.filter((c) => c.method === 'PUT' && /^\/chapters\/\d+$/.test(c.url));

  // ---------- NS-005-A：409 后继续输入 → 自动恢复写最新稿；刷新读回第二笔 ----------
  {
    resetSaveState();
    const srv = mkServer([
      { id: 101, work_id: 77, title: '甲章', content: '<p>旧稿</p>', summary: '', updated_at: 'v0' },
      { id: 102, work_id: 77, title: '乙章', content: '<p>乙旧</p>', summary: '', updated_at: 'b0' }
    ]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor, status } = mkEnv([...srv.rows.values()], 101);
    srv.failMode.put = async ({ id, row }) => {
      if (id === 101 && !srv.bumped) {
        srv.bumped = true;
        row.updated_at = 'v-remote'; row.content = '<p>远端新稿</p>';
        return { error: Object.assign(new Error('内容已在其他窗口被修改'), { status: 409 }) };
      }
      return null;
    };
    editor.innerHTML = '<p>第一笔</p>';
    P.scheduleSave();
    await waitTick(880);
    check('NS5-1a 409 进入冲突态并显示“以本地为准/以服务端为准”（本地稿保留）',
      P.state.editorConflictByChapter.has(101) && String(P.state.editorConflictSnapshot?.content || '').includes('第一笔')
        && String(status.innerHTML).includes('以本地为准') && String(status.innerHTML).includes('以服务端为准'));
    // 409 后继续输入第二笔
    editor.innerHTML = '<p>第一笔第二笔</p>';
    P.scheduleSave();
    const pendingAfterType = P.pendingEditorSnapshotFor(101);
    check('NS5-1b 409 后继续输入：冲突操作栏不被输入冲掉，最新代次快照包含第二笔，状态不显示“已自动保存”',
      String(status.innerHTML).includes('以本地为准') && String(status.innerHTML).includes('字')
        && String(pendingAfterType?.content || '').includes('第二笔')
        && !String(status.innerHTML).includes('已自动保存'));
    await P.retryUnsavedEditorSaves();
    const hist = srv.calls.find((c) => c.url === '/chapter_versions' && c.method === 'POST');
    const puts = putCalls(srv);
    check('NS5-1c 自动恢复：先把服务端版本存进历史，再用最新基线写入最新稿（第二笔）',
      String(hist?.body?.content || '').includes('远端新稿')
        && String(srv.rows.get(101).content).includes('第二笔')
        && String(puts[puts.length - 1].body._if_updated_at) === 'v-remote'
        && !P.state.editorConflictByChapter.has(101) && !P.hasUnsavedEditorWork()
        && String(status.innerHTML).includes('已自动保存'));
    // 刷新后从服务端读回第二笔
    P.state.chapters = [{ ...srv.rows.get(101) }, { ...srv.rows.get(102) }];
    editor.innerHTML = P.editorDraftHtmlFor(P.state.chapters[0]);
    check('NS5-1d 刷新后服务端已保存最新稿（能读回第二笔）', String(editor.innerHTML).includes('第二笔'));
    resetSaveState();
  }

  // ---------- NS-005-B：503 / 断网，无新输入也会自动重试并真正发出请求 ----------
  {
    resetSaveState();
    const srv = mkServer([{ id: 111, work_id: 77, title: '断网章', content: '<p>旧</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor, status } = mkEnv([...srv.rows.values()], 111);
    let attempts = 0;
    srv.failMode.put = async () => {
      attempts += 1;
      if (attempts === 1) { const e = new Error('Failed to fetch'); e.status = 0; return { error: e }; }
      if (attempts === 2) { const e = new Error('服务暂不可用'); e.status = 503; return { error: e }; }
      return null;
    };
    editor.innerHTML = '<p>断网期间写的稿</p>';
    const snap = P.captureActiveEditorSnapshot();
    P.state.editorSaveSnapshot = null;
    const first = await P.saveChapterSnapshot(snap);
    check('NS5-2a 断网保存失败：失败按章记录、稿子保留、离开提醒存在、状态非已保存',
      first === false && P.state.editorFailedByChapter.has(111)
        && String(P.state.editorSaveFailedSnapshot?.content || '').includes('断网期间写的稿')
        && P.hasUnsavedEditorWork() && P.shouldWarnBeforeUnload()
        && !String(status.innerHTML).includes('已自动保存'));
    await P.retryUnsavedEditorSaves();
    check('NS5-2b 无新输入也会重试（503 仍失败时继续留稿，不误报已保存）',
      attempts === 2 && P.state.editorFailedByChapter.has(111) && P.hasUnsavedEditorWork()
        && String(srv.rows.get(111).content) === '<p>旧</p>');
    await P.retryUnsavedEditorSaves();
    check('NS5-2c 恢复后重试成功落库并清除失败态',
      attempts === 3 && String(srv.rows.get(111).content).includes('断网期间写的稿')
        && !P.state.editorFailedByChapter.has(111) && !P.hasUnsavedEditorWork()
        && !P.shouldWarnBeforeUnload() && String(status.innerHTML).includes('已自动保存'));
    resetSaveState();
  }

  // ---------- NS-005-C：慢响应倒序（旧响应不清除新稿） ----------
  {
    resetSaveState();
    const srv = mkServer([{ id: 121, work_id: 77, title: '慢章', content: '<p>旧</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor, status } = mkEnv([...srv.rows.values()], 121);
    let release = null;
    const gate = new Promise((r) => { release = r; });
    let n = 0;
    srv.failMode.put = async () => { n += 1; if (n === 1) await gate; return null; };
    editor.innerHTML = '<p>慢稿A</p>';
    const snapA = P.captureActiveEditorSnapshot();
    P.state.editorSaveSnapshot = null;
    const pA = P.saveChapterSnapshot(snapA);
    await waitTick(15);
    editor.innerHTML = '<p>新稿B</p>';
    P.scheduleSave();
    check('NS5-3a 响应未回时继续输入：状态保持“保存中/编辑中”，不显示已自动保存',
      !String(status.innerHTML).includes('已自动保存'));
    release();
    const okA = await pA;
    const pendingB = P.pendingEditorSnapshotFor(121);
    check('NS5-3b 旧请求成功后不得清掉更新代次的新稿：B 仍在待存，状态仍不显示已保存',
      okA === true && String(srv.rows.get(121).content).includes('慢稿A')
        && P.state.editorSaveSnapshot && String(P.state.editorSaveSnapshot.content).includes('新稿B')
        && P.hasUnsavedEditorWork() && !String(status.innerHTML).includes('已自动保存')
        && String(pendingB?.content || '').includes('新稿B'));
    await P.flushEditorSaves();
    const puts = putCalls(srv);
    check('NS5-3c 随后把最新稿 B 续写落库（用 A 成功后的新基线，不再 409）并显示已保存',
      n >= 2 && String(srv.rows.get(121).content).includes('新稿B')
        && String(puts[puts.length - 1].body._if_updated_at) !== 'v0'
        && !P.hasUnsavedEditorWork() && String(status.innerHTML).includes('已自动保存'),
      JSON.stringify({ n, db: srv.rows.get(121).content, puts: puts.map((p) => p.body._if_updated_at), unsaved: P.hasUnsavedEditorWork(), status: status.innerHTML, failed: [...P.state.editorFailedByChapter.keys()], conflict: [...P.state.editorConflictByChapter.keys()], inflight: [...P.state.editorSaveInFlight.keys()], snap: !!P.state.editorSaveSnapshot, pending: [...P.state.editorPendingByChapter.keys()] }));
    resetSaveState();
  }

  // ---------- NS-005-D：切章隔离（乙章成功不丢甲章失败稿） ----------
  {
    resetSaveState();
    const srv = mkServer([
      { id: 131, work_id: 77, title: '甲章', content: '<p>甲旧</p>', summary: '', updated_at: 'v0' },
      { id: 132, work_id: 77, title: '乙章', content: '<p>乙旧</p>', summary: '', updated_at: 'b0' }
    ]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor, titleEl, status } = mkEnv([...srv.rows.values()], 131);
    srv.failMode.put = async ({ id }) => {
      if (id === 131 && !srv.failedOnce) { srv.failedOnce = true; const e = new Error('服务暂不可用'); e.status = 503; return { error: e }; }
      return null;
    };
    editor.innerHTML = '<p>甲失败稿</p>';
    const snapA = P.captureActiveEditorSnapshot();
    P.state.editorSaveSnapshot = null;
    const okA = await P.saveChapterSnapshot(snapA);
    // 切到乙章并成功保存
    editor.dataset.chapterId = '132'; titleEl.value = '乙章'; editor.innerHTML = '<p>乙成功稿</p>';
    P.state.currentChapterId = 132;
    const snapB = P.captureActiveEditorSnapshot();
    P.state.editorSaveSnapshot = null;
    const okB = await P.saveChapterSnapshot(snapB);
    check('NS5-4a 切章后乙章保存成功：甲章的失败态仍在（跨章隔离，不被乙章成功清空）',
      okA === false && okB === true && P.state.editorFailedByChapter.has(131)
        && Number(P.state.editorSaveFailedSnapshot?.id) === 131
        && P.hasUnsavedEditorWork() && P.shouldWarnBeforeUnload()
        && String(status.innerHTML).includes('已自动保存'));
    const rowA = P.state.chapters.find((c) => c.id === 131);
    check('NS5-4b 切回甲章仍显示未落盘的最新稿（不是数据库旧稿）',
      String(P.editorDraftHtmlFor(rowA)).includes('甲失败稿'));
    await P.retryUnsavedEditorSaves();
    check('NS5-4c 重试恢复甲章并全部落盘', String(srv.rows.get(131).content).includes('甲失败稿')
      && !P.state.editorFailedByChapter.has(131) && !P.hasUnsavedEditorWork());
    resetSaveState();
  }

  // ---------- NS-005-E：两章同时失败都能恢复 ----------
  {
    resetSaveState();
    const srv = mkServer([
      { id: 141, work_id: 77, title: '一', content: '<p>旧一</p>', summary: '', updated_at: 'v0' },
      { id: 142, work_id: 77, title: '二', content: '<p>旧二</p>', summary: '', updated_at: 'v0' }
    ]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor } = mkEnv([...srv.rows.values()], 141);
    srv.failMode.put = async () => ({ error: Object.assign(new Error('服务暂不可用'), { status: 503 }) });
    editor.innerHTML = '<p>一章失败稿</p>';
    const s1 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(s1);
    editor.dataset.chapterId = '142'; editor.innerHTML = '<p>二章失败稿</p>'; P.state.currentChapterId = 142;
    const s2 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(s2);
    const bothFailed = P.state.editorFailedByChapter.size === 2 && P.hasUnsavedEditorWork() && P.shouldWarnBeforeUnload();
    srv.failMode.put = null;
    await P.retryUnsavedEditorSaves();
    check('NS5-5 两章同时失败：都留稿并提醒离开；一次重试后两章都恢复落库',
      bothFailed && String(srv.rows.get(141).content).includes('一章失败稿')
        && String(srv.rows.get(142).content).includes('二章失败稿')
        && P.state.editorFailedByChapter.size === 0 && !P.hasUnsavedEditorWork() && !P.shouldWarnBeforeUnload());
    resetSaveState();
  }

  // ---------- NS-005-F：显式“以本地为准”（带冲突后新输入）与“以服务端为准”仍有效 ----------
  {
    resetSaveState();
    const srv = mkServer([{ id: 151, work_id: 77, title: '冲突章', content: '<p>旧</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor, status } = mkEnv([...srv.rows.values()], 151);
    srv.failMode.put = async ({ body, row }) => {
      if (!srv.bumped) { srv.bumped = true; row.updated_at = 'v-remote'; row.content = '<p>远端稿</p>'; const e = new Error('冲突'); e.status = 409; return { error: e }; }
      if (String(body._if_updated_at) !== String(row.updated_at)) { const e = new Error('冲突'); e.status = 409; return { error: e }; }
      return null;
    };
    editor.innerHTML = '<p>冲突旧本地稿</p>';
    const snap1 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(snap1);
    editor.innerHTML = '<p>冲突后最新本地稿</p>';
    P.scheduleSave();
    const okLocal = await P.resolveEditorConflict('local', 151);
    check('NS5-6a 显式“以本地为准”写的是冲突后继续输入的最新稿（不是旧冲突快照）',
      okLocal === true && String(srv.rows.get(151).content).includes('冲突后最新本地稿')
        && !P.state.editorConflictByChapter.has(151) && !P.hasUnsavedEditorWork()
        && String(status.innerHTML).includes('采用本地版本'));
    // 再来一次冲突，这次选服务端
    P.state.chapters[0].updated_at = 'stale-client';
    editor.innerHTML = '<p>将被放弃的本地稿</p>';
    const snap2 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(snap2);
    const hadConflict = P.state.editorConflictByChapter.has(151);
    const okServer = await P.resolveEditorConflict('server', 151);
    check('NS5-6b 显式“以服务端为准”加载服务端版本并清除待存/冲突',
      hadConflict && okServer === true && String(editor.innerHTML).includes('冲突后最新本地稿')
        && !P.state.editorConflictByChapter.has(151) && !P.hasUnsavedEditorWork()
        && String(status.innerHTML).includes('已采用服务端版本'));
    resetSaveState();
  }

  // ---------- NS-005-G：超时/刷新后的本地草稿恢复（复用 localStorage 备份，作者显式恢复） ----------
  {
    resetSaveState();
    const srv = mkServer([{ id: 161, work_id: 77, title: '刷新章', content: '<p>服务器旧稿</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv.api; sandbox.toast = () => {};
    const { editor } = mkEnv([...srv.rows.values()], 161);
    srv.failMode.put = async () => ({ error: Object.assign(new Error('服务暂不可用'), { status: 503 }) });
    editor.innerHTML = '<p>刷新前未保存的草稿</p>';
    const snap = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(snap);
    let draftRaw = {};
    try { draftRaw = JSON.parse(sandbox.localStorage.getItem('ns_editor_drafts_v1') || '{}'); } catch (_) {}
    check('NS5-7a 未保存稿写入本地草稿备份（按 作品:章节）', String(draftRaw['77:161']?.content || '').includes('刷新前未保存的草稿'));
    // 模拟页面刷新：内存里的保存状态全部丢失（localStorage 与服务端保留）
    P.state.editorSaveSnapshot = null; P.state.editorPendingByChapter = new Map(); P.state.editorSaveInFlight = new Map();
    P.state.editorInFlightMeta = new Map(); P.state.editorConflictByChapter = new Map(); P.state.editorFailedByChapter = new Map();
    P.state.editorEmptyBlockedByChapter = new Map(); P.state.editorConflictSnapshot = null;
    P.state.editorSaveFailedSnapshot = null; P.state.editorEmptyBlocked = null;
    P.state.editorMirrorConflict = null; P.state.editorMirrorFailed = null; P.state.editorMirrorEmpty = null;
    P.state.editorLocalDrafts = new Map(); P.state.editorLocalDraftsLoaded = false;
    P.state.chapters = [{ ...srv.rows.get(161) }];
    editor.innerHTML = srv.rows.get(161).content;
    srv.failMode.put = null;
    check('NS5-7b 刷新后编辑器先显示服务端旧稿，但恢复条给出“恢复本地草稿”入口',
      String(editor.innerHTML).includes('服务器旧稿')
        && String(P.recoveryBarHtml(P.state.chapters[0])).includes('restore-local-draft'));
    await P.restoreLocalDraftForChapter(161);
    check('NS5-7c 显式恢复本地草稿后立即落库，并清理本地草稿与未保存态',
      String(srv.rows.get(161).content).includes('刷新前未保存的草稿')
        && String(editor.innerHTML).includes('刷新前未保存的草稿')
        && !P.hasUnsavedEditorWork()
        && !String(sandbox.localStorage.getItem('ns_editor_drafts_v1') || '').includes('刷新前未保存的草稿'));
    resetSaveState();
  }

  // ---------- NS-044：导出等待目标代次保存完成；失败/冲突明示，不静默下载旧稿 ----------
  {
    resetSaveState();
    const srv = mkServer([
      { id: 171, work_id: 77, title: '导出甲', content: '<p>旧稿甲</p>', summary: '', updated_at: 'v0' },
      { id: 172, work_id: 77, title: '导出乙', content: '<p>旧稿乙</p>', summary: '', updated_at: 'b0' }
    ]);
    sandbox.api = srv.api;
    const toasts = []; const confirms = []; let downloads = []; let confirmAnswer = false;
    sandbox.toast = (m) => toasts.push(String(m));
    sandbox.confirm = (m) => { confirms.push(String(m)); return confirmAnswer; };
    sandbox.downloadExport = async (p, name) => { downloads.push({ p, name, db: [...srv.rows.values()].map((r) => r.content).join('|') }); return true; };
    const { editor, status } = mkEnv([...srv.rows.values()], 171);
    // ① 编辑后立即导出本章：慢保存 —— 必须等落库才下载
    let release = null; const gate = new Promise((r) => { release = r; });
    let putN = 0;
    srv.failMode.put = async ({ id }) => { putN += 1; if (id === 171 && putN === 1) await gate; return null; };
    editor.innerHTML = '<p>这次新写的段落</p>';
    const pExp = P.exportSavedDownload('/export/txt?chapter_id=171', '导出甲.txt', { chapterIds: [171], scopeLabel: '本章 TXT 导出' });
    await waitTick(20);
    const notYet = downloads.length === 0 && !String(status.innerHTML).includes('已自动保存');
    release();
    const r1 = await pExp;
    check('NS44-1 编辑后立即导出本章：等待目标代次保存完成才下载，下载时库里已含新段落',
      notYet && r1 === true && downloads.length === 1 && downloads[0].p === '/export/txt?chapter_id=171'
        && String(downloads[0].db).includes('这次新写的段落'));
    // ② 保存失败：取消＝不下载、明确提示；显式选择已保存版本＝带标注文件名且未存稿保留
    downloads = []; toasts.length = 0; confirms.length = 0;
    srv.failMode.put = async () => ({ error: Object.assign(new Error('服务暂不可用'), { status: 503 }) });
    editor.innerHTML = '<p>失败但未保存的新段落</p>';
    confirmAnswer = false;
    const r2 = await P.exportSavedDownload('/export/txt?chapter_id=171', '导出甲.txt', { chapterIds: [171], scopeLabel: '本章 TXT 导出' });
    check('NS44-2 保存失败时导出不静默下载旧稿（取消路径）：明确提示未保存，下载 0 次',
      r2 === false && downloads.length === 0 && confirms.length === 1 && /未保存|保存失败/.test(confirms[0])
        && toasts.some((t) => t.includes('已取消导出')) && P.hasUnsavedEditorWork());
    confirmAnswer = true;
    const r3 = await P.exportSavedDownload('/export/txt?chapter_id=171', '导出甲.txt', { chapterIds: [171], scopeLabel: '本章 TXT 导出' });
    check('NS44-3 显式选择已保存版本：文件名标注“已保存版本”，界面提示与文件相符，未存稿仍保留',
      r3 === true && downloads.length === 1 && downloads[0].name === '导出甲_已保存版本.txt'
        && toasts.some((t) => t.includes('已保存的版本') && t.includes('不含本次未保存'))
        && P.hasUnsavedEditorWork() && String(srv.rows.get(171).content).includes('这次新写的段落')
        && !String(srv.rows.get(171).content).includes('失败但未保存') && !String(downloads[0].db).includes('失败但未保存'),
      JSON.stringify({ r3, downloads, toasts: toasts.slice(-4), unsaved: P.hasUnsavedEditorWork(), db: srv.rows.get(171).content }));
    // ③ 整书 MD 遇到另一章有未保存失败稿：也不能静默下载旧稿
    downloads = []; confirms.length = 0;
    editor.dataset.chapterId = '172'; editor.innerHTML = '<p>乙章未保存</p>'; P.state.currentChapterId = 172;
    const s2 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(s2); // 503 失败，留在失败表
    editor.dataset.chapterId = '171'; editor.innerHTML = srv.rows.get(171).content; P.state.currentChapterId = 171;
    confirmAnswer = false;
    const r4 = await P.exportSavedDownload('/export/md?work_id=77', '整书.md', { scopeLabel: '整书 MD 导出' });
    check('NS44-4 整书 MD 导出等待整书范围：任一未保存失败章都会阻止静默下载并明示原因',
      r4 === false && downloads.length === 0 && confirms.length === 1
        && /整书 MD 导出/.test(confirms[0]) && /导出乙/.test(confirms[0]) && toasts.some((t) => t.includes('已取消导出')));
    // ④ 冲突也明示（不静默下载旧稿）
    resetSaveState();
    const srv2 = mkServer([{ id: 173, work_id: 77, title: '冲突导出章', content: '<p>旧</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv2.api;
    srv2.failMode.put = async ({ row }) => {
      if (!srv2.bumped) { srv2.bumped = true; row.updated_at = 'v-remote'; row.content = '<p>远端</p>'; const e = new Error('冲突'); e.status = 409; return { error: e }; }
      return null;
    };
    const env2 = mkEnv([...srv2.rows.values()], 173);
    env2.editor.innerHTML = '<p>冲突本地稿</p>';
    const s3 = P.captureActiveEditorSnapshot(); P.state.editorSaveSnapshot = null;
    await P.saveChapterSnapshot(s3);
    downloads = []; confirms.length = 0; confirmAnswer = false;
    const r5 = P.exportSavedDownload('/export/txt?work_id=77', '书.txt', { scopeLabel: '整书 TXT 导出' });
    // 导出前会先尝试一次保存（仍 409），随后明确提示冲突
    const r5v = await r5;
    check('NS44-5 冲突时导出明确提示“保存冲突”并默认取消，不下载旧稿',
      r5v === false && downloads.length === 0 && confirms.length === 1 && /保存冲突/.test(confirms[0])
        && P.state.editorConflictByChapter.has(173));
    // ⑤ 无变更对照：不打扰（不弹确认），直接进入下载
    resetSaveState();
    const srv3 = mkServer([{ id: 174, work_id: 77, title: '无变更章', content: '<p>干净稿</p>', summary: '', updated_at: 'v0' }]);
    sandbox.api = srv3.api;
    const env3 = mkEnv([...srv3.rows.values()], 174);
    downloads = []; confirms.length = 0;
    const r6 = await P.exportSavedDownload('/export/txt?chapter_id=174', '无变更章.txt', { chapterIds: [174], scopeLabel: '本章 TXT 导出' });
    check('NS44-6 无变更对照：不弹确认、直接下载', r6 === true && downloads.length === 1 && confirms.length === 0);
    resetSaveState();
  }

  // ---------- NS-037：批量生成写回带版本基线 + 空章约束；冲突不覆盖人工稿、不报整批成功 ----------
  {
    resetSaveState();
    const called = []; const toasts = [];
    P.state.workId = 88;
    P.state.work = { id: 88, title: '批量测试书', default_chapter_words: 8 };
    P.state.currentChapterId = 201;
    P.state.chapters = [
      { id: 201, work_id: 88, title: '空章一', content: '', target_words: 8 },
      { id: 202, work_id: 88, title: '空章二', content: '', target_words: 8 }
    ];
    const ed = mkEl('editor-content', 'div'); ed.dataset.chapterId = '201'; ed.innerHTML = '';
    containers['#editor-content'] = ed;
    sandbox.toast = (m) => toasts.push(String(m));
    sandbox.aiContextTruncated = () => true;
    sandbox.directAIWrite = async () => '';
    sandbox.api = async (url, opts = {}) => {
      const u = String(url); const body = opts.body;
      called.push({ u, body });
      if (u.includes('/novel/empty_chapters')) {
        return { ok: true, work_id: 88, chapters: [
          { id: 201, title: '空章一', summary: '', position: 1, updated_at: 'e1' },
          { id: 202, title: '空章二', summary: '', position: 2, updated_at: 'e2' }
        ] };
      }
      if (u.includes('/novel/scan')) return { ok: true, total: 0, hits: [] };
      if (u === '/novel/chapter_save') {
        if (Number(body.chapter_id) === 201) {
          const e = new Error('写入已回滚：章节在排队后已被人工保存或修改');
          e.status = 409; e.code = 'CHAPTER_WRITE_CONFLICT'; e.conflict = true; e.chapter_id = 201;
          e.candidate_draft_id = 88; e.current = { updated_at: 'manual-1', content: '<p>人工稿</p>' };
          throw e;
        }
        return { ok: true, chapter_id: Number(body.chapter_id), version_id: 5 };
      }
      return { ok: true };
    };
    sandbox.runHarnessJob = async (body) => {
      const prompt = String((body && body.prompt) || '');
      if (prompt.includes('【蓝图】') && prompt.includes('批量自动模式')) return { output: '【蓝图】{"scene_goal":"开场","target_words":8}' };
      return { output: '【成文】AI 生成的正文。' };
    };
    sandbox.loadWorkData = async () => {};
    sandbox.render = async () => {};
    sandbox.refreshProposalBadge = async () => {};
    sandbox.reportClientLog = () => {};
    await P.batchGenerateChapters(2);
    const saves = called.filter((c) => c.u === '/novel/chapter_save').map((c) => c.body);
    check('NS37-1 批量写回每章带选中时的 expected_updated_at 与 require_empty:true',
      saves.length === 2 && saves[0].chapter_id === 201 && saves[0].expected_updated_at === 'e1' && saves[0].require_empty === true
        && saves[1].chapter_id === 202 && saves[1].expected_updated_at === 'e2' && saves[1].require_empty === true,
      JSON.stringify(saves.map((b) => ({ c: b.chapter_id, u: b.expected_updated_at, r: b.require_empty }))));
    check('NS37-2 冲突章不中断整批：后一章照常写回，冲突提示说明人工稿保留且 AI 候选另存为草稿',
      toasts.some((t) => t.includes('空章一') && t.includes('未写回') && t.includes('人工稿保留') && t.includes('草稿'))
        && toasts.some((t) => t.includes('第 2/2 章已写入：空章二')));
    const finalToast = toasts[toasts.length - 1] || '';
    check('NS37-3 收尾不伪报整批成功：如实报出成功 1 章 + 冲突未写回 1 章，并指引草稿/提案入口',
      finalToast.includes('1 章已写入正文') && finalToast.includes('1 章因冲突未写回') && !finalToast.includes('2 章已写入正文')
        && finalToast.includes('待确认提案') && finalToast.includes('草稿'),
      finalToast);
    resetSaveState();
  }

  // ---------- NS-030：书架走轻量投影，不拉章节正文；失败不回退拉正文；更新即时刷新 ----------
  {
    resetSaveState();
    const works = [{ id: 1, title: '书甲' }, { id: 2, title: '书乙' }];
    const urls = [];
    let metaItems = [
      { work_id: 1, chapters: 80, words: 123456, recent_id: 11, recent_title: '第八章', recent_updated_at: '2026-12-24T10:00:00Z', revision: 'r1' },
      { work_id: 2, chapters: 3, words: 300, recent_id: 22, recent_title: '第三章', recent_updated_at: '2026-12-24T09:00:00Z', revision: 'r2' }
    ];
    sandbox.api = async (p) => {
      const u = String(p); urls.push(u);
      if (u === '/works') return works;
      if (u.startsWith('/works/meta')) return { ok: true, items: metaItems };
      if (u === '/demo/status') return { exists: false };
      return { ok: true };
    };
    P.state.works = []; P.state.workMeta = new Map(); P.state.worksQuery = '';
    P.state.demoStatusLoaded = true; P.state.demoStatus = null;
    containers['#content'] = containers['#content'] || mkEl('content', 'main');
    await P.renderWorks();
    const html1 = String(containers['#content'].innerHTML);
    check('NS30-1 书架统计走 /works/meta 一次轻量请求，不调用 /chapters?work_id 拉正文',
      urls.includes('/works/meta?ids=1,2') && !urls.some((u) => /\/chapters\?work_id=/.test(u))
        && P.state.workMeta.get(1).chapters === 80 && P.state.workMeta.get(1).words === 123456
        && P.state.workMeta.get(1).recentTitle === '第八章' && P.state.workMeta.get(1).revision === 'r1'
        && html1.includes('我的作品') && html1.includes('书甲') && html1.includes('第八章'),
      JSON.stringify(urls));
    // 修订号变化 → 书架重新渲染时立即可见新统计
    metaItems = metaItems.map((it) => (it.work_id === 1 ? { ...it, words: 222222, revision: 'r1b' } : it));
    await P.renderWorks();
    check('NS30-2 统计更新（修订号变化）后书架即时刷新字数',
      P.state.workMeta.get(1).words === 222222 && String(containers['#content'].innerHTML).includes('222,222'));
    // 端点不可用（旧服务端 404）→ 显示信息暂不可用，绝不回退拉正文
    urls.length = 0;
    sandbox.api = async (p) => {
      const u = String(p); urls.push(u);
      if (u === '/works') return works;
      if (u.startsWith('/works/meta')) { const e = new Error('API not found'); e.status = 404; throw e; }
      if (u === '/demo/status') return { exists: false };
      return { ok: true };
    };
    P.state.workMeta = new Map();
    await P.renderWorks();
    const html2 = String(containers['#content'].innerHTML);
    check('NS30-3 端点不可用时显示“信息暂不可用”，仍不请求章节正文',
      P.state.workMeta.get(1).status === 'error' && html2.includes('信息暂不可用')
        && !urls.some((u) => /\/chapters\?work_id=/.test(u)), JSON.stringify(urls));
    // 单作品入口同样走投影
    urls.length = 0;
    sandbox.api = async (p) => {
      const u = String(p); urls.push(u);
      if (u.startsWith('/works/meta')) return { ok: true, items: [{ work_id: 2, chapters: 3, words: 300, recent_id: 22, recent_title: '第三章', revision: 'r2' }] };
      return { ok: true };
    };
    P.state.workMeta = new Map();
    const one = await P.loadWorkMeta(2, { force: true });
    check('NS30-4 loadWorkMeta 单作品入口复用同一投影端点（不拉 /chapters）',
      urls[0] === '/works/meta?ids=2' && one.chapters === 3 && !urls.some((u) => /\/chapters/.test(u)));
    P.state.works = savedFe.works;
  }

  // ---------- NS-031：窄屏布局（样式 + 大纲抽屉动作；桌面偏好保留） ----------
  {
    const appSrcNs = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
    const cssSrcNs = fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8');
    check('NS31-1 写作台提供窄屏大纲/参考开合入口与处理分支',
      /data-action="toggle-writing-panel"[^>]*data-panel="outline"/.test(appSrcNs)
        && /data-action="toggle-writing-panel"[^>]*data-panel="reference"/.test(appSrcNs)
        && appSrcNs.includes("case 'toggle-writing-panel'"));
    const narrowBlock = (cssSrcNs.match(/@media \(max-width: 760px\)\s*\{[\s\S]*?\n\}/) || [''])[0];
    check('NS31-2 窄屏媒体查询：双栏默认隐藏大纲/参考列、编辑面板占满可用宽度、状态栏可换行',
      /\.writing-layout \.panel-outline,\s*\n?\s*\.writing-layout \.panel-reference \{ display: none; \}/.test(narrowBlock)
        && /\.writing-layout \.panel-editor \{[\s\S]*?width: 100%/.test(narrowBlock)
        && /\.editor-status \{[^}]*flex-wrap: wrap/.test(narrowBlock)
        && /\.writing-layout\.narrow-outline-open \.panel-outline/.test(narrowBlock));
    const layout = mkEl('writing-layout', 'div'); containers['#writing-layout'] = layout;
    await P.handleAction('toggle-writing-panel', { dataset: { action: 'toggle-writing-panel', panel: 'outline' } });
    const openedOutline = layout.classList.contains('narrow-outline-open');
    await P.handleAction('toggle-writing-panel', { dataset: { action: 'toggle-writing-panel', panel: 'reference' } });
    const switchedRef = layout.classList.contains('narrow-ref-open') && !layout.classList.contains('narrow-outline-open');
    await P.handleAction('toggle-writing-panel', { dataset: { action: 'toggle-writing-panel', panel: 'reference' } });
    const closedRef = !layout.classList.contains('narrow-ref-open');
    check('NS31-3 大纲/参考抽屉开合动作互斥且可收起，不改 state.editorLayout（桌面偏好保留）',
      openedOutline && switchedRef && closedRef && P.state.editorLayout === savedFe.editorLayout);
    delete containers['#writing-layout'];
    const pref0 = 'three';
    sandbox.localStorage.setItem('ns_editor_layout', pref0);
    P.state.editorLayout = pref0;
    check('NS31-4 窄屏逻辑不覆盖桌面偏好 ns_editor_layout', sandbox.localStorage.getItem('ns_editor_layout') === 'three');
    sandbox.localStorage.removeItem('ns_editor_layout');
    P.state.editorLayout = savedFe.editorLayout;
  }

  // ---------- NS-034：首屏主题初始化外链脚本 + CSP 不削弱 ----------
  {
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
    const inlineScripts = [...indexHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi)];
    const bootIdx = indexHtml.indexOf('<script src="/theme-boot.js"></script>');
    const cssIdx = indexHtml.indexOf('href="/styles.css"');
    check('NS34-1 首屏主题初始化改为样式前加载的同源外部脚本，页面无内联脚本',
      inlineScripts.length === 0 && bootIdx >= 0 && cssIdx > bootIdx);
    const serverSrcNs = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');
    check('NS34-2 服务端 CSP 仍为 script-src \'self\'（无 unsafe-inline，未削弱）',
      serverSrcNs.includes('"script-src \'self\'"') && !/script-src[^"\n]*unsafe-inline/.test(serverSrcNs));
    const bootSrc = fs.readFileSync(path.join(repoRoot, 'public', 'theme-boot.js'), 'utf8');
    const runBoot = ({ saved, savedThrows = false, dark = false, mmThrows = false }) => {
      const docEl = { dataset: {} };
      const ctxB = vm.createContext({
        document: { documentElement: docEl },
        window: { matchMedia: () => { if (mmThrows) throw new Error('no mm'); return { matches: !!dark }; } },
        localStorage: { getItem: () => { if (savedThrows) throw new Error('denied'); return saved; } }
      });
      new vm.Script(bootSrc, { filename: 'theme-boot.js' }).runInContext(ctxB);
      return docEl.dataset.theme;
    };
    const cases = {
      savedDark: runBoot({ saved: 'dark', dark: false }),
      savedLight: runBoot({ saved: 'light', dark: true }),
      systemDark: runBoot({ saved: null, dark: true }),
      systemLight: runBoot({ saved: null, dark: false }),
      storageUnreadableSystemDark: runBoot({ savedThrows: true, dark: true }),
      storageUnreadableSystemLight: runBoot({ savedThrows: true, dark: false }),
      garbageFallsToSystem: runBoot({ saved: 'bogus', dark: true }),
      allUnreadable: runBoot({ savedThrows: true, dark: true, mmThrows: true })
    };
    check('NS34-3 明暗/系统偏好/存储不可读的首载主题都正确',
      cases.savedDark === 'dark' && cases.savedLight === 'light' && cases.systemDark === 'dark'
        && cases.systemLight === 'light' && cases.storageUnreadableSystemDark === 'dark'
        && cases.storageUnreadableSystemLight === 'light' && cases.garbageFallsToSystem === 'dark'
        && cases.allUnreadable === 'light', JSON.stringify(cases));
  }

  // ---------- 选书前拦截进行中的一键成书任务（提醒 + 关闭任务按钮）----------
  {
    const viewSrcAct = fs.readFileSync(path.join(repoRoot, 'public', 'one-click-book-view.js'), 'utf8');
    const jsonRespAct = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    const callsAct = [];
    let activeRunAct = {
      run_id: 'run-active-1', status: 'EXPORT_READY', stage: 'FINAL_REVIEW',
      chapters_done: 1, chapters_total: 3, can_cancel: true,
    };
    const workOptionsAct = () => ({
      works: [{
        work_id: 7, title: '进行中之书', volumes: 1, chapters: 3, with_content: 1, characters: 1,
        world_entries: 0, plotlines: 0, open_foreshadows: 0, story_state_enabled: true,
        ai_route: { ok: true, config_name: 'fake', model: 'fake-model' },
        active_run: activeRunAct,
      }],
      configs: [], pricing: { version: 'p', effective_at: '', source: 'test', note: '' },
      channels: {},
    });
    const listenersAct = new Set();
    const rootAct = {
      dataset: {}, classList: { contains: () => true, add() {} }, innerHTML: '',
      addEventListener: (type, fn) => { if (type === 'click') listenersAct.add(fn); },
      removeEventListener: (type, fn) => { if (type === 'click') listenersAct.delete(fn); },
      querySelector: () => null, querySelectorAll: () => [],
    };
    const ctxAct = vm.createContext({
      window: null,
      document: {
        querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async (url, opts = {}) => {
        const u = String(url); const m = String(opts.method || 'GET');
        callsAct.push({ m, u });
        if (u.endsWith('/work-options')) return jsonRespAct(workOptionsAct());
        if (u.endsWith('/runs/run-active-1/cancel') && m === 'POST') {
          activeRunAct = null;
          return jsonRespAct({ ok: true, run: { run_id: 'run-active-1', status: 'CANCELLED' } });
        }
        if (u.endsWith('/wizard') && m === 'POST') {
          return jsonRespAct({ wizard: { wizard_id: 'wiz-after-close', mode: 'existing', work_id: 7, data: {}, current_step: 'preflight' } });
        }
        if (u.endsWith('/wizard/wiz-after-close/preflight') && m === 'POST') {
          return jsonRespAct({
            preflight: { verdict: 'PASS', summary: { passed: 1, warnings: 0, blocking: 0 }, items: [], warning_ids: [], blocking_ids: [] },
            wizard: { wizard_id: 'wiz-after-close', mode: 'existing', work_id: 7, data: {}, current_step: 'preflight',
              preflight: { verdict: 'PASS', summary: { passed: 1, warnings: 0, blocking: 0 }, items: [], warning_ids: [], blocking_ids: [] } },
          });
        }
        return jsonRespAct({});
      },
      AbortSignal: { timeout: () => undefined },
      console, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    ctxAct.window = ctxAct;
    let errAct = null;
    try { new vm.Script(viewSrcAct, { filename: 'one-click-book-view.js' }).runInContext(ctxAct, { timeout: 10000 }); } catch (e) { errAct = e; }
    const viewAct = ctxAct.OneClickBookView;
    const clickAct = async (action, dataset = {}) => {
      const el = { getAttribute: (name) => (name === 'data-ocbv' ? action : null), dataset };
      for (const fn of [...listenersAct]) await fn({ target: { closest: () => el } });
    };
    const tickAct = () => new Promise((resolve) => setTimeout(resolve, 0));
    let htmlPick = '', htmlClose = '', htmlAfter = '';
    let wizardCallsAtPick = 0;
    if (viewAct && !errAct) {
      viewAct.render(rootAct, {});
      await tickAct();
      await clickAct('pick-work', { workId: '7' });
      htmlPick = rootAct.innerHTML;
      wizardCallsAtPick = callsAct.filter((c) => c.m === 'POST' && c.u.endsWith('/wizard')).length;
      await clickAct('close-active-run', { runId: 'run-active-1', workId: '7' });
      htmlClose = rootAct.innerHTML;
      await clickAct('pick-work', { workId: '7' });
      htmlAfter = rootAct.innerHTML;
    }
    const cancelCalls = callsAct.filter((c) => c.m === 'POST' && c.u.endsWith('/runs/run-active-1/cancel'));
    check('ACT-1 点选有进行中任务的作品：先显示提醒与关闭任务按钮，不创建向导',
      !errAct && htmlPick.includes('有进行中的一键成书任务')
        && htmlPick.includes('run-active-1')
        && htmlPick.includes('data-ocbv="close-active-run"')
        && htmlPick.includes('关闭该任务')
        && wizardCallsAtPick === 0,
      errAct ? String(errAct.message) : `wizardCalls=${wizardCallsAtPick} hasConflict=${htmlPick.includes('ocbv-active-run-conflict')}`);
    check('ACT-2 点击关闭任务：调用取消接口释放作品后恢复入口，并允许重新选书进入向导',
      !errAct && cancelCalls.length === 1
        && htmlClose.includes('已关闭该任务并释放作品')
        && !htmlClose.includes('id="ocbv-active-run-conflict"')
        && callsAct.some((c) => c.m === 'POST' && c.u.endsWith('/wizard'))
        && !htmlAfter.includes('id="ocbv-active-run-conflict"'),
      errAct ? String(errAct.message) : `cancelCalls=${cancelCalls.length} afterConflict=${htmlAfter.includes('ocbv-active-run-conflict')}`);
    if (viewAct) { try { viewAct.destroy(); } catch { /* 忽略桩清理失败 */ } }
  }

  // ---------- 恢复现场 ----------
  clearTimeout(P.state.editorSaveTimer); P.state.editorSaveTimer = null;
  clearTimeout(P.state.editorSaveRetryTimer); P.state.editorSaveRetryTimer = null;
  resetSaveState();
  sandbox.api = savedFe.api; sandbox.fetch = savedFe.fetch; sandbox.toast = savedFe.toast; sandbox.confirm = savedFe.confirm;
  sandbox.downloadExport = savedFe.downloadExport; sandbox.sanitizeEditorHtml = savedFe.sanitize;
  sandbox.runHarnessJob = savedFe.runHarness; sandbox.loadWorkData = savedFe.loadWorkData; sandbox.render = savedFe.render;
  sandbox.refreshProposalBadge = savedFe.refreshProposalBadge; sandbox.reportClientLog = savedFe.reportClientLog;
  sandbox.directAIWrite = savedFe.directAIWrite; sandbox.aiContextTruncated = savedFe.aiContextTruncated;
  P.state.workId = savedFe.workId; P.state.loadedWorkId = savedFe.loadedWorkId; P.state.work = savedFe.work;
  P.state.view = savedFe.view; P.state.chapters = savedFe.chapters; P.state.currentChapterId = savedFe.currentChapterId;
  P.state.works = savedFe.works; P.state.workMeta = savedFe.workMeta; P.state.editorLayout = savedFe.editorLayout;
  P.state.worksQuery = savedFe.worksQuery; P.state.demoStatusLoaded = savedFe.demoStatusLoaded; P.state.demoStatus = savedFe.demoStatus;
  P.state.chapterDraft = savedFe.draft; P.state.chapterReview = savedFe.review; P.state.chapterJobs = savedFe.jobs;
  P.state.chapterBlueprints = savedFe.bps;
  for (const [key, old] of [['#content', savedFe.content], ['#editor-content', savedFe.editorContent], ['#editor-title', savedFe.editorTitle],
    ['#editor-status', savedFe.editorStatus], ['#chapter-recovery', savedFe.recovery]]) {
    if (old) containers[key] = old; else delete containers[key];
  }
}

console.log(`\n=== ${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'} ===`);
process.exit(failures ? 1 : 0);
