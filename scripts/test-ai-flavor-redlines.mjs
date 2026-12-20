#!/usr/bin/env node
/**
 * test-ai-flavor-redlines.mjs —— 有来源可追溯的 AI 味红线目录离线测试（零模型、零网络，2026-12-19）。
 *
 * 覆盖：
 *   A. corpus.json 与导出一致性、来源条目完整性、检索关键词、状态统计、来源数 ≥10；
 *   B. 每条红线结构合法：key 唯一 / kind 合法 / source_refs 指向存在的来源 / quote 非空 /
 *      format 指向已实现 id / regex 可编译且不触发 server.js 的嵌套量词启发式；
 *   C. 来源正例：每条规则至少在一个被引用来源的 quote/extra_quotes 中真实命中
 *      （word/phrase：字面出现；regex：匹配来源摘录；format：格式函数命中来源摘录）；
 *   D. 正常句负例：每条规则都有对应负例句且不命中；
 *   E. exceptions 豁免生效（如“一丝不苟”不触发“一丝”）；
 *   F. format 函数单测：8 个格式的正例/负例/边界（破折号阈值、先其次后顺序与窗口、列表分块、Title Case 等）；
 *   G. 统计来源数与 kind 分布并打印。
 *
 * 用法: node scripts/test-ai-flavor-redlines.mjs
 * 失败退出码非 0。
 */
import { readFileSync } from 'node:fs';
import {
  AI_FLAVOR_REDLINE_VERSION,
  AI_FLAVOR_REDLINE_KINDS,
  SOURCED_AI_FLAVOR_REDLINES,
  AI_FLAVOR_CORPUS,
  findAiFlavorSource,
  matchAiFlavorRule,
} from '../ai/editing/ai-flavor-redlines.mjs';
import { AI_FLAVOR_FORMATS, runAiFlavorFormat } from '../ai/editing/ai-flavor-formats.mjs';

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push(name); console.log(`  ✗ ${name}${detail ? '  — ' + detail : ''}`); }
};

const rawCorpus = JSON.parse(
  readFileSync(new URL('../ai/editing/ai-flavor-corpus.json', import.meta.url), 'utf8'),
);
const REDLINES = SOURCED_AI_FLAVOR_REDLINES;
const SOURCES = AI_FLAVOR_CORPUS.sources;
const sourceById = new Map(SOURCES.map((s) => [s.id, s]));

const sourceTextsOf = (rule) => {
  const texts = [];
  for (const id of rule.source_refs || []) {
    const s = sourceById.get(id);
    if (!s) continue;
    if (typeof s.quote === 'string') texts.push(s.quote);
    if (Array.isArray(s.extra_quotes)) {
      for (const q of s.extra_quotes) if (typeof q === 'string') texts.push(q);
    }
  }
  return texts;
};

// 正常句负例（每条规则对应一句，均不命中本规则）。
const N = {
  N1: '他推开门，屋里没有人，只有窗台上那只搪瓷杯还冒着热气。',
  N2: '她把钥匙放在桌上，说明天再过来拿。',
  N3: '雨停了，巷子里的积水映着路灯。',
  N4: '楼下的小卖部关了门，卷帘门上贴着一张褪色的通知。',
  N5: '他把伞靠在墙边，蹲下来系鞋带。',
  N6: '火车到站的时候，站台上只剩下两个打瞌睡的清洁工。',
  N7: '母亲在电话里问他晚饭吃了没有。',
  N8: '那天下午，他把旧书一本一本装进纸箱。',
  N9: '风从窗缝里钻进来，吹得纸角动了动。',
  N10: '陈默把信折好，塞回信封里，没有再说别的。',
  N11: '灶上的水开了，壶盖被顶得嗒嗒响。',
  N12: '她翻了翻日历，发现下周三是清明。',
  N13: '老板把账本合上，说这个月就这样吧。',
  N14: '门外传来脚步声，停了一下，又走远了。',
  N15: '他沿着河堤走了很久，直到对岸的灯一盏盏亮起来。',
  N16: '桌上的面已经坨了，他扒拉了两口就放下筷子。',
  N17: '她在公交站等了二十分钟，车来了却没上去。',
  N18: '院子里的桂花落了一地，没人去扫。',
  N19: '他把电视声音调小，听清了对门在吵架。',
  N20: '仓库的铁门生了锈，推开时吱呀一声。',
  N21: '她数了数零钱，还差三块。',
  N22: '老师把试卷发下来，教室里静了一会儿。',
  N23: '他咬了咬牙，把申请表单塞进了包里。',
  N24: '手机震了两下，是快递驿站发来的取件码。',
  N25: '巷口的修车摊支起来了，师傅正给轮胎打气。',
  N26: '奶奶把晒好的被子抱进屋，拍了两下。',
  N27: '他查了查余额，把购物车里的东西删掉两样。',
  N28: '楼道的感应灯坏了，她摸黑上了三楼。',
  N29: '窗外有辆洒水车慢慢开过去，音乐响了一路。',
  N30: '她把剩菜装进保鲜盒，放进冰箱最下层。',
};

const NEGATIVES = {
  zh_word_fangfu: N.N1,
  zh_word_weiyi: N.N9,
  zh_word_huanhuan: N.N15,
  zh_word_bujin: N.N3,
  zh_word_yisi: N.N10,
  zh_word_yimo: N.N13,
  zh_word_qingqing: N.N2,
  zh_word_dandan: N.N5,
  zh_word_wanru: N.N16,
  zh_word_wannuo: N.N18,
  zh_word_youyu: N.N20,
  zh_word_yingrulian: N.N14,
  zh_word_xinzhongandao: N.N22,
  zh_word_anzisicun: N.N24,
  zh_phrase_shenxixiyikouqi: N.N25,
  zh_phrase_querdainzhideshi: N.N27,
  zh_word_buzijuzhu: N.N28,
  zh_word_qingbuzijin: N.N30,
  zh_word_zuijiaoweiyang: N.N8,
  zh_phrase_lianseyibian: N.N4,
  zh_phrase_shenxingyidun: N.N6,
  zh_word_muguangruju: N.N7,
  zh_word_muguangshenshui: N.N11,
  zh_phrase_chenshendao: N.N12,
  zh_phrase_zuijiaogouqi: N.N17,
  zh_phrase_yanzhongshanguo: N.N19,
  zh_phrase_zhijiefanbai: N.N21,
  zh_phrase_xintiaolouleiyipai: N.N23,
  zh_word_xinzhongyidong: N.N26,
  zh_phrase_kongqizhongmimanzhe: N.N29,
  zh_phrase_kongqifangfuguning: N.N1,
  zh_phrase_congzheyikeqi: N.N2,
  zh_word_funeng: N.N3,
  zh_word_shengeng: N.N4,
  zh_word_jujiao: N.N5,
  zh_word_zhuli: N.N6,
  zh_word_dazao: N.N7,
  zh_word_yinling: N.N8,
  zh_word_quanfangwei: N.N9,
  zh_word_duoweidu: N.N10,
  zh_word_yizhanshi: N.N11,
  zh_word_bihuan: N.N12,
  zh_word_zhuashou: N.N13,
  zh_phrase_dicengluoji: N.N14,
  zh_phrase_dingcengsheji: N.N15,
  zh_word_jiangbenzenxiao: N.N16,
  zh_word_tizhizengxiao: N.N17,
  zh_word_shuzhihua: N.N18,
  zh_phrase_jinxingtantao: N.N19,
  zh_phrase_zhankaifenxi: N.N20,
  zh_phrase_zhidezhuyideshi: N.N21,
  zh_phrase_zhideyitideshi: N.N22,
  zh_phrase_zongshangsuoshu: N.N23,
  zh_phrase_zongeryanzhi: N.N24,
  zh_phrase_youcikjian: N.N25,
  zh_phrase_zheshiyizhe: N.N26,
  zh_phrase_zongdeshuolai: N.N27,
  zh_phrase_budebushuo: N.N28,
  zh_phrase_buyanyueryu: N.N29,
  zh_phrase_haowuyiwen: N.N30,
  zh_phrase_suizhekejifeisufazhan: N.N1,
  zh_phrase_weilaikeqi: N.N2,
  zh_phrase_shimuyidai: N.N3,
  zh_phrase_lairifangchang: N.N4,
  zh_regex_bushi_ershi: '这不是他的错，他也没打算解释。',
  zh_regex_bushi_ershi_gengshi: '这不是他的错，他也没打算解释。',
  zh_regex_buzhishi_gengshi: '他不只是迟到，还没带作业。',
  zh_regex_bujin_erqie_geng: '他不仅带了伞，还多带了一件外套。',
  zh_regex_shuzi_coupai: '桌上放着三个苹果。',
  zh_regex_kuaisijiedeshidai: '在这个安静的夜晚，巷子里没有一个人。',
  zh_regex_fangfo_yiban: '他仿佛没听见，继续往前走。',
  zh_regex_yanzhong_shanguo: '他眼中只有那盏还亮着的灯。',
  zh_regex_sanfa_qixi: '厨房里飘出一股葱花味。',
  zh_regex_shijian_jingzhi: '时间停在了六点一刻。',
  zh_regex_luozhen_kewen: '屋里只剩下挂钟走针的声音。',
  zh_regex_xinzhong_yongqi: '他心里有点发慌，没敢抬头。',
  zh_phrase_yizhongshuobuqing: N.N5,
  zh_phrase_fangfo_wusheng: N.N14,
  zh_phrase_xiangshi_shuogei: '她低声嘀咕了一句，转身走了。',
  zh_regex_shishishang: '这件事事实上并不复杂。',
  en_regex_delve: 'They walked along the river and watched the boats.',
  en_regex_tapestry: 'She hung the curtains and swept the floor.',
  en_regex_underscore: 'The report sits on the desk until Monday.',
  en_regex_underscore_importance: 'The report sits on the desk until Monday.',
  en_regex_pivotal: 'The bakery opens at six and sells out by noon.',
  en_regex_intricate: 'He fixed the leaking tap with a new washer.',
  en_regex_meticulous: 'She wiped the table with a damp cloth.',
  en_regex_showcase: 'They keep the bicycles in the garage.',
  en_regex_vibrant: 'The paint on the fence is peeling.',
  en_regex_testament: 'He wrote the address on the back of an envelope.',
  en_phrase_plays_pivotal_role: 'She answered the phone before the second ring.',
  en_regex_provides_valuable_insights: 'The book has a map of the old town.',
  en_regex_highlights_importance: 'We moved the chairs into the shade.',
  en_regex_in_the_realm_of: 'The keys are in the kitchen drawer.',
  en_regex_in_the_landscape_of: 'The cows grazed on the far side of the hill.',
  en_regex_navigate_landscape: 'The trail follows the creek for about a mile.',
  en_regex_rich_tapestry: 'The soup tasted better the next day.',
  en_regex_align_with: 'The shelf is level now.',
  en_regex_deep_dive: 'He filled the kettle and put it on the stove.',
  en_regex_furthermore: 'The bus was late because of the snow.',
  en_regex_additionally: 'I left my keys on the kitchen counter.',
  en_regex_not_just_but: 'Not every plan works the first time.',
  en_regex_not_merely_its: 'The shop closes at six on weekdays.',
  en_regex_is_not_just_a_it_is: 'This is just a note for myself.',
  en_regex_less_like_more_like: 'The coffee tasted bitter, so he added milk.',
  en_regex_not_simply: 'The answer is easy to check.',
  en_regex_matters_because: 'Prices change when the season turns.',
  en_regex_without_sacrificing: 'They finished the hike without stopping for long.',
  en_regex_single_most: 'The tallest tree in the yard is an oak.',
  en_regex_absolutely_essential: 'The room was cold, so we closed the window.',
  en_regex_it_is_important_to_note: 'It is a small room with one window.',
  en_regex_it_is_worth_noting: 'The old clock on the wall stopped at noon.',
  en_regex_in_conclusion: 'In winter, the lake freezes over.',
  en_regex_serves_as_testament: 'He left his boots by the door.',
  en_regex_i_hope_this_helps: 'She keeps a notebook of recipes.',
  en_regex_certainly_heres: 'The train left the station at eight.',
  en_regex_youre_absolutely_right: 'You left your coat in the car.',
  en_regex_let_me_know_if_youd_like: 'Tell me when you get home.',
  en_regex_future_looks_bright: 'The market opens at dawn on Saturdays.',
  en_regex_exciting_times_lie_ahead: 'They painted the fence green last summer.',
  en_regex_crucial_to_note_that: 'Do we need to bring chairs to the picnic?',
  en_regex_in_todays_fast_paced_world: 'My aunt sends a card every December.',
  fmt_markdown_bold: '他把钥匙忘在桌上了。',
  fmt_markdown_bullet_list: '他把钥匙忘在桌上了。',
  fmt_inline_header_list: '他把钥匙忘在桌上了。',
  fmt_title_case_heading: '## The old house on the hill',
  fmt_emoji_decorated_line: '他推开门，屋里很安静。',
  fmt_em_dash_overuse: '他顿了顿，说：“你走吧。”——只说了这一句。',
  fmt_ordinal_sequence_cn: '首先，我们先看第一步。最后再说结论。',
  fmt_list_of_three_en: 'She bought apples and oranges.',
};

// 单源条目清单（供文档/报告核对，不要求测试失败）。
const singleSource = REDLINES.filter((r) => (r.source_refs || []).length === 1).map((r) => r.key);

// ══════════════════ A. corpus 与来源 ══════════════════
console.log('【A. corpus.json 与来源完整性】');
{
  ok('A1 版本号形如 YYYY-MM-DD.N，corpus 与导出常量一致',
    /^\d{4}-\d{2}-\d{2}\.\d+$/.test(AI_FLAVOR_REDLINE_VERSION)
      && rawCorpus.version === AI_FLAVOR_REDLINE_VERSION);
  ok('A2 红线目录与 corpus.json 是同一份数据（redlines 深比较一致）',
    JSON.stringify(REDLINES) === JSON.stringify(rawCorpus.redlines)
      && SOURCED_AI_FLAVOR_REDLINES === AI_FLAVOR_CORPUS.redlines);
  ok('A3 来源条目「来自 corpus」：导出 corpus 与文件逐项一致',
    JSON.stringify(AI_FLAVOR_CORPUS.sources) === JSON.stringify(rawCorpus.sources)
      && SOURCES.length === rawCorpus.sources.length);

  const ids = SOURCES.map((s) => s.id);
  const urls = SOURCES.map((s) => s.url);
  const allowedStatus = new Set(['page_fetched', 'snippet_only', 'blocked']);
  ok('A4 来源 id 唯一、URL 唯一、字段齐全（标题/站点/URL/状态/日期/摘录）',
    new Set(ids).size === ids.length
      && new Set(urls).size === urls.length
      && SOURCES.every((s) => s && s.id && s.title && s.site && /^https?:\/\//.test(s.url || '')
        && allowedStatus.has(s.status) && /^\d{4}-\d{2}-\d{2}$/.test(s.retrieved_at || '')
        && typeof s.quote === 'string' && s.quote.trim().length > 0),
    JSON.stringify(SOURCES.filter((s) => !(s && s.id && s.title && s.site && /^https?:\/\//.test(s.url || '')
      && allowedStatus.has(s.status) && /^\d{4}-\d{2}-\d{2}$/.test(s.retrieved_at || '')
      && typeof s.quote === 'string' && s.quote.trim().length > 0)).map((s) => s.id)));
  ok('A5 来源数量 ≥ 10（目标 ≥10 个独立公开来源）', SOURCES.length >= 10, `实际 ${SOURCES.length}`);
  ok('A6 至少 8 个来源为 page_fetched（有实际抓取原文），其余如实标注 snippet_only / blocked',
    SOURCES.filter((s) => s.status === 'page_fetched').length >= 8,
    `page_fetched=${SOURCES.filter((s) => s.status === 'page_fetched').length}`);
  ok('A7 存在 extra_quotes 的来源，摘录均为非空字符串',
    SOURCES.every((s) => !Array.isArray(s.extra_quotes)
      || s.extra_quotes.every((q) => typeof q === 'string' && q.trim().length > 0)));
  ok('A8 检索关键词 ≥10 条且同时含中英文检索',
    Array.isArray(rawCorpus.search?.keywords) && rawCorpus.search.keywords.length >= 10
      && rawCorpus.search.keywords.some((k) => /[\u4e00-\u9fff]/.test(k))
      && rawCorpus.search.keywords.some((k) => /[A-Za-z]/.test(k)));
  ok('A9 检索日期与摘录日期存在（2026-12-19）',
    rawCorpus.retrieved_at === '2026-12-19'
      && SOURCES.every((s) => s.retrieved_at === '2026-12-19'));
}

// ══════════════════ B. 红线结构 ══════════════════
console.log('【B. 红线结构合法性（每条 key/kind/pattern/source_refs/quote）】');
const NESTED_QUANTIFIER_RE = /\([^)]*[+*{][^)]*\)\s*[+*{]/;
const bad = {
  key: [], kind: [], pattern: [], note: [], exceptions: [], refs: [], refsMissing: [], quoteEmpty: [],
  formatPattern: [], regexCompile: [], nestedQuantifier: [],
};
{
  const seen = new Set();
  for (const r of REDLINES) {
    if (!r || typeof r.key !== 'string' || !r.key.trim()) bad.key.push(r);
    else if (seen.has(r.key)) bad.key.push(`dup:${r.key}`);
    else seen.add(r.key);
    if (!AI_FLAVOR_REDLINE_KINDS.includes(r.kind)) bad.kind.push(r.key);
    if (typeof r.pattern !== 'string' || !r.pattern.trim()) bad.pattern.push(r.key);
    if (typeof r.note !== 'string' || !r.note.trim()) bad.note.push(r.key);
    if (!Array.isArray(r.exceptions) || r.exceptions.some((e) => typeof e !== 'string')) bad.exceptions.push(r.key);
    if (!Array.isArray(r.source_refs) || r.source_refs.length === 0) bad.refs.push(r.key);
    else {
      for (const id of r.source_refs) {
        const s = sourceById.get(id);
        if (!s) { bad.refsMissing.push(`${r.key}->${id}`); continue; }
        if (typeof s.quote !== 'string' || !s.quote.trim()) bad.quoteEmpty.push(`${r.key}->${id}`);
      }
    }
    if (r.kind === 'format') {
      const m = /^format:([a-z0-9-]+)$/.exec(r.pattern || '');
      if (!m || !AI_FLAVOR_FORMATS[m[1]]) bad.formatPattern.push(`${r.key}:${r.pattern}`);
    }
    if (r.kind === 'regex') {
      if ((r.pattern || '').length > 500) bad.regexCompile.push(`${r.key}:too-long`);
      else {
        try { new RegExp(r.pattern, 'g'); } catch (e) { bad.regexCompile.push(`${r.key}:${e.message}`); }
      }
      if (NESTED_QUANTIFIER_RE.test(r.pattern || '')) bad.nestedQuantifier.push(r.key);
    }
  }
  ok('B1 key 非空且唯一', bad.key.length === 0, JSON.stringify(bad.key.slice(0, 5)));
  ok('B2 kind 均为 word/phrase/regex/format', bad.kind.length === 0, bad.kind.join(','));
  ok('B3 pattern 非空、note 解释为什么/线索强度', bad.pattern.length === 0 && bad.note.length === 0);
  ok('B4 exceptions 为字符串数组', bad.exceptions.length === 0, bad.exceptions.join(','));
  ok('B5 每条规则都有 source_refs 且至少 1 个', bad.refs.length === 0, bad.refs.join(','));
  ok('B6 source_refs 中的来源 id 均存在', bad.refsMissing.length === 0, bad.refsMissing.slice(0, 5).join(','));
  ok('B7 被引用来源的 quote 非空', bad.quoteEmpty.length === 0, bad.quoteEmpty.slice(0, 5).join(','));
  ok('B8 每条规则 introduced_in 等于当前版本号',
    REDLINES.every((r) => r.introduced_in === AI_FLAVOR_REDLINE_VERSION));
  ok('B9 format 规则的 pattern 均形如 format:<id> 且 id 已在 AI_FLAVOR_FORMATS 实现',
    bad.formatPattern.length === 0, bad.formatPattern.join(','));
  ok('B10 regex 均可编译且不包含嵌套量词（server.js 启发式）/ 长度 ≤500',
    bad.regexCompile.length === 0 && bad.nestedQuantifier.length === 0,
    [...bad.regexCompile, ...bad.nestedQuantifier].slice(0, 5).join(','));
  ok('B11 每条规则都有负例句映射（NEGATIVES 覆盖全部 key）',
    REDLINES.every((r) => typeof NEGATIVES[r.key] === 'string' && NEGATIVES[r.key].trim().length > 0),
    REDLINES.filter((r) => !NEGATIVES[r.key]).map((r) => r.key).slice(0, 5).join(','));
}

// ══════════════════ C/D/E. 来源正例、负例、豁免 ══════════════════
console.log('【C. 来源正例：每条规则在被引用来源摘录中真实命中】');
{
  const provenanceMiss = [];
  const structureMiss = [];
  for (const r of REDLINES) {
    const texts = sourceTextsOf(r);
    let hit = null;
    for (const t of texts) {
      const hits = matchAiFlavorRule(r, t);
      if (hits.length > 0) {
        hit = { text: t, hits };
        break;
      }
    }
    if (!hit) { provenanceMiss.push(r.key); continue; }
    const h = hit.hits[0];
    const valid = Number.isInteger(h.index) && h.index >= 0 && Number.isInteger(h.length) && h.length > 0
      && typeof h.sample === 'string' && hit.text.slice(h.index, h.index + h.length) === h.sample;
    if (!valid) structureMiss.push(r.key);
  }
  ok('C1 每条规则至少在一个被引用来源的 quote/extra_quotes 中命中（来源正例，无凭记忆条目）',
    provenanceMiss.length === 0, provenanceMiss.join(','));
  ok('C2 来源正例命中结构合法：index 为原文位置、length>0、sample 等于原文切片',
    structureMiss.length === 0, structureMiss.join(','));
  // 字面规则额外做严格包含校验（quote 或 extra 中确实出现该字面 pattern）。
  const literalMiss = REDLINES
    .filter((r) => r.kind === 'word' || r.kind === 'phrase')
    .filter((r) => !sourceTextsOf(r).some((t) => t.includes(r.pattern)));
  ok('C3 word/phrase 规则的 pattern 字面确实出现在被引用来源摘录中',
    literalMiss.length === 0, literalMiss.map((r) => r.key).join(','));
  const multiSource = REDLINES.filter((r) => (r.source_refs || []).length >= 2).length;
  console.log(`  ℹ 交叉来源（≥2 个来源）规则 ${multiSource} 条，单源规则 ${singleSource.length} 条`);
}

console.log('【D. 正常句负例：每条规则都不误伤正常句】');
{
  const falsePositives = [];
  for (const r of REDLINES) {
    const neg = NEGATIVES[r.key];
    if (typeof neg !== 'string') { falsePositives.push(`${r.key}(无负例)`); continue; }
    const hits = matchAiFlavorRule(r, neg);
    if (hits.length > 0) falsePositives.push(`${r.key}:${JSON.stringify(hits[0])}`);
  }
  ok('D1 所有规则在各自正常句负例上均 0 命中', falsePositives.length === 0, falsePositives.slice(0, 8).join(' | '));
  // CR-22 / NR-15：事实上按段首判据——段首（含行首列表/引号标记）命中；句中与对白中的引号词不误伤。
  const rShi = REDLINES.find((x) => x.key === 'zh_regex_shishishang');
  ok('D2 “事实上”段首命中（含来源摘录的引号词条写法）；句中与对白中的“事实上”不误伤',
    matchAiFlavorRuleREDLINE('zh_regex_shishishang', '事实上他并不清楚。').length === 1
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '第一段。\n事实上，他错了。').length === 1
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '他说：“事实上，我早就知道。”').length === 0
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '这件事事实上并不复杂。').length === 0
      // NR-15：句中 / 对白里被引号括起的「事实上」不再命中（旧分支 事实上(?=["“]) 会误报）
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '他说"事实上"这句话很常见。').length === 0
      // 与来源 S22 摘录一致：行首的 ❌ / 引号标记 + “事实上” 仍命中；行首的「事实上」也命中
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '❌ "事实上"作为段落开头').length === 1
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '“事实上”作为段落开头是 AI 腔。').length === 1
      && matchAiFlavorRuleREDLINE('zh_regex_shishishang', '事实上“他早就知道了”，只是没说。').length === 1
      && rShi && !/事实上\(\?=/.test(rShi.pattern));
}

console.log('【E. exceptions 豁免生效】');
{
  ok('E1 “一丝”豁免“一丝不苟”：正常句不命中，普通“一丝”仍命中',
    matchAiFlavorRuleREDLINE('zh_word_yisi', '他一丝不苟地擦着桌子。').length === 0
      && matchAiFlavorRuleREDLINE('zh_word_yisi', '她眼里闪过一丝慌乱。').length > 0);
  // P3-11：format 分支与 server 扫描同口径——sample 含豁免词即跳过。
  const fmtRule = { kind: 'format', pattern: 'format:markdown-bold', exceptions: ['**豁免**'] };
  ok('E2 format 规则同样应用 exceptions（sample 含豁免词不命中，其它加粗仍命中）',
    matchAiFlavorRule(fmtRule, '正文里出现 **豁免** 标记。').length === 0
      && matchAiFlavorRule(fmtRule, '正文里出现 **普通加粗** 标记。').length === 1);
}

function matchAiFlavorRuleREDLINE(key, text) {
  const r = REDLINES.find((x) => x.key === key);
  return r ? matchAiFlavorRule(r, text) : [];
}

// ══════════════════ F. format 函数单测 ══════════════════
console.log('【F. format 函数单测（runAiFlavorFormat）】');
{
  const sourceQuote = (id, index = 0) => {
    const s = findAiFlavorSource(id);
    return index === 0 ? s.quote : s.extra_quotes[index - 1];
  };
  const isHitShape = (text, hits) => Array.isArray(hits) && hits.every((h) =>
    Number.isInteger(h.index) && Number.isInteger(h.length) && h.length > 0
      && h.index >= 0 && h.index < text.length
      && h.sample === text.slice(h.index, h.index + h.length));

  ok('F1 AI_FLAVOR_FORMATS 导出全部 8 个实现，每个都有 run 函数',
    Object.keys(AI_FLAVOR_FORMATS).length === 8
      && Object.values(AI_FLAVOR_FORMATS).every((f) => f && typeof f.run === 'function'));
  ok('F2 未知 / 非法 pattern 返回 []，空文本返回 []',
    runAiFlavorFormat('format:nope', '**x**').length === 0
      && runAiFlavorFormat('markdown-bold', '**x**').length === 0
      && runAiFlavorFormat('format:markdown-bold', '').length === 0
      && runAiFlavorFormat(null, '**x**').length === 0);

  const boldSrc = sourceQuote('S06', 4); // **OKRs ...** 等
  const boldHits = runAiFlavorFormat('format:markdown-bold', boldSrc);
  ok('F3 markdown-bold：来源摘录命中且切片正确；普通句不命中',
    boldHits.length >= 3 && isHitShape(boldSrc, boldHits)
      && runAiFlavorFormat('format:markdown-bold', '他把钥匙忘在桌上了。').length === 0);

  const bulletOne = sourceQuote('S06', 5); // - **User Experience:** ...
  const bulletBlock = '- **User Experience:** 界面更顺了。\n- **Performance:** 加载更快了。\n- **Security:** 支持加密。';
  const bulletHits = runAiFlavorFormat('format:markdown-bullet-list', bulletBlock);
  ok('F4 markdown-bullet-list：多行块合并为 1 个命中；单行来源也命中；普通句不命中',
    bulletHits.length === 1 && bulletHits[0].sample === bulletBlock
      && runAiFlavorFormat('format:markdown-bullet-list', bulletOne).length === 1
      && runAiFlavorFormat('format:markdown-bullet-list', '他把钥匙忘在桌上了。').length === 0);

  const inlineHits = runAiFlavorFormat('format:inline-header-list', bulletOne);
  ok('F5 inline-header-list：来源 `- **标题：** 内容` 命中；普通句不命中',
    inlineHits.length === 1 && inlineHits[0].sample.startsWith('- **User Experience:**')
      && runAiFlavorFormat('format:inline-header-list', '他把钥匙忘在桌上了。').length === 0);

  const titleSrc = sourceQuote('S06', 6); // ## Strategic Negotiations And Global Partnerships
  ok('F6 title-case-heading：来源 Title Case 标题（含无 # 冒号标题）命中；正常句式/中文标题/对白冒号句不误伤',
    runAiFlavorFormat('format:title-case-heading', titleSrc).length === 1
      && runAiFlavorFormat('format:title-case-heading', 'Global Context: Critical Mineral Demand').length === 1
      && runAiFlavorFormat('format:title-case-heading', 'High-Stakes Deals: Glencore, China, and Russia').length === 1
      && runAiFlavorFormat('format:title-case-heading', 'Chapter One: The Beginning Of It All').length === 1
      && runAiFlavorFormat('format:title-case-heading', 'Note: This Is Important').length === 1
      && runAiFlavorFormat('format:title-case-heading', 'He said: The meeting Starts At Noon').length === 0
      // NR-13：普通英文对白 / 冒号句不再误报
      && runAiFlavorFormat('format:title-case-heading', 'He said: "Yes, I Am."').length === 0
      && runAiFlavorFormat('format:title-case-heading', 'She whispered: "The Door Is Open."').length === 0
      && runAiFlavorFormat('format:title-case-heading', 'He replied: "Of Course I Will."').length === 0
      && runAiFlavorFormat('format:title-case-heading', 'One rule: Never Look Back.').length === 0
      && runAiFlavorFormat('format:title-case-heading', 'Then he wrote: "All Is Lost"').length === 0
      && runAiFlavorFormat('format:title-case-heading', '她轻声说：Good Night My Love').length === 0
      && runAiFlavorFormat('format:title-case-heading', 'The sign read: No Entry Without Permission').length === 0
      && runAiFlavorFormat('format:title-case-heading', '## Strategic negotiations and global partnerships').length === 0
      && runAiFlavorFormat('format:title-case-heading', '## 第一章 归来').length === 0
      && runAiFlavorFormat('format:title-case-heading', '## The old house on the hill').length === 0);

  const emojiSrc = sourceQuote('S06', 7); // 🚀 **Launch Phase:** ...
  ok('F7 emoji-decorated-line：行首 emoji 来源命中；标题/行内标题列表中的装饰 emoji 命中；普通句不命中',
    runAiFlavorFormat('format:emoji-decorated-line', emojiSrc).length === 1
      && runAiFlavorFormat('format:emoji-decorated-line', '## 第一章 🚀 启程').length === 1
      && runAiFlavorFormat('format:emoji-decorated-line', '- **标题：** 🚀 启动').length === 1
      && runAiFlavorFormat('format:emoji-decorated-line', '他推开门，屋里很安静。').length === 0
      && runAiFlavorFormat('format:emoji-decorated-line', '他推开门，笑了一下 🚀。').length === 0);

  const emDashSrc = sourceQuote('S06', 3); // 3 个长破折号的 Before 例句
  const emDashHits = runAiFlavorFormat('format:em-dash-overuse', emDashSrc);
  ok('F8 em-dash-overuse：来源例句 3 个长破折号命中 3 次；2 次不命中；中文 —— 按 1 次计；-- 与 --- 区分',
    emDashHits.length === 3 && emDashHits.every((h) => h.sample === '—') && isHitShape(emDashSrc, emDashHits)
      && runAiFlavorFormat('format:em-dash-overuse', 'A—B—C').length === 0
      && runAiFlavorFormat('format:em-dash-overuse', '他说——算了——走吧——随你').length === 3
      && runAiFlavorFormat('format:em-dash-overuse', 'a -- b -- c -- d').length === 3
      && runAiFlavorFormat('format:em-dash-overuse', 'a --- b --- c --- d').length === 0);

  const ordSrc = sourceQuote('S07', 7); // 首先，要明确目标；其次，要制定计划；最后，要坚决执行。...
  const ordHits = runAiFlavorFormat('format:ordinal-sequence-cn', ordSrc);
  ok('F9 ordinal-sequence-cn：来源例句按序命中；缺“其次”/逆序/超 200 字窗口不命中',
    ordHits.length === 1 && ordHits[0].sample.startsWith('首先，要明确目标') && isHitShape(ordSrc, ordHits)
      && runAiFlavorFormat('format:ordinal-sequence-cn', '首先，我们先看第一步。最后再说结论。').length === 0
      && runAiFlavorFormat('format:ordinal-sequence-cn', '最后才明白，首先要冷静，其次要吃饭。').length === 0
      && runAiFlavorFormat('format:ordinal-sequence-cn', '首先' + '啊'.repeat(201) + '其次最后').length === 0);

  const triadSrc = sourceQuote('S27', 2); // - "I honed my skills in coding, collaboration, and problem-solving."
  const triadHits = runAiFlavorFormat('format:list-of-three-en', triadSrc);
  ok('F10 list-of-three-en：来源三项并列命中；两项/四项并列不误伤；第三项带冠词的合法三项并列命中（NR-14）',
    triadHits.length === 1 && triadHits[0].sample === 'coding, collaboration, and problem-solving'
      && runAiFlavorFormat('format:list-of-three-en', 'She bought apples and oranges.').length === 0
      && runAiFlavorFormat('format:list-of-three-en', 'She bought apples, bananas, oranges, and pears.').length === 0
      && runAiFlavorFormat('format:list-of-three-en', 'She bought apples, bananas, oranges and pears.').length === 0
      && runAiFlavorFormat('format:list-of-three-en', 'She bought apples, bananas, and oranges, and pears.').length === 0
      && runAiFlavorFormat('format:list-of-three-en', 'I need pens, paper and a notebook.').length === 1
      && runAiFlavorFormat('format:list-of-three-en', 'She packed a map, a compass, and a flashlight.').length === 1
      && runAiFlavorFormat('format:list-of-three-en', 'the sun, the moon, and the stars rose overhead.').length === 1
      && runAiFlavorFormat('format:list-of-three-en', 'She bought apples, bananas and oranges and pears.').length === 0);

  // 所有 format 规则都有来源命中（C1 已覆盖，这里额外显式验证每个 format 至少命中一个来源。
  const fmtRules = REDLINES.filter((r) => r.kind === 'format');
  const fmtMiss = fmtRules.filter((r) => !sourceTextsOf(r).some((t) => runAiFlavorFormat(r.pattern, t).length > 0));
  ok('F11 全部 format 红线至少命中一个被引用来源的摘录（仅对来源明确描述的格式实现）',
    fmtMiss.length === 0, fmtMiss.map((r) => r.key).join(','));
}

// ══════════════════ G. 统计与报告 ══════════════════
console.log('【G. 统计】');
{
  const kindCounts = {};
  for (const r of REDLINES) kindCounts[r.kind] = (kindCounts[r.kind] || 0) + 1;
  const statusCounts = {};
  for (const s of SOURCES) statusCounts[s.status] = (statusCounts[s.status] || 0) + 1;
  const domains = new Set(SOURCES.map((s) => {
    try { return new URL(s.url).hostname.toLowerCase(); } catch (_) { return 'invalid'; }
  }));
  console.log(`  来源条目：${SOURCES.length}（独立 URL ${new Set(SOURCES.map((s) => s.url)).size}，独立域名 ${domains.size}）`);
  console.log(`  来源状态：${JSON.stringify(statusCounts)}`);
  console.log(`  红线总数：${REDLINES.length}；kind 分布：${JSON.stringify(kindCounts)}`);
  console.log(`  交叉来源规则：${REDLINES.filter((r) => r.source_refs.length >= 2).length}；单源规则：${singleSource.length}`);
  console.log(`  版本：${AI_FLAVOR_REDLINE_VERSION}；检索日期：${rawCorpus.retrieved_at}`);
  ok('G1 来源数 ≥10 且四个 kind 均有规则',
    SOURCES.length >= 10 && REDLINES.length > 0 && ['word', 'phrase', 'regex', 'format'].every((k) => kindCounts[k] > 0));
  ok('G2 每个 format 红线可被 runAiFlavorFormat 调用（不抛错）',
    REDLINES.filter((r) => r.kind === 'format').every((r) => {
      try { return Array.isArray(runAiFlavorFormat(r.pattern, '测试文本')); } catch (_) { return false; }
    }));
}

console.log('\n' + '─'.repeat(46));
console.log(`AI 味红线目录测试：通过 ${pass} / 失败 ${fails.length}`);
if (fails.length) { for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
