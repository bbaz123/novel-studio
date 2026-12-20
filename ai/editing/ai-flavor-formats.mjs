/**
 * AI 味格式 / 排版检测器（2026-12-19）。
 *
 * 只实现**来源明确描述且能用规则确定性判断**的格式；语义判断类线索
 * （如“每段结尾强行升华”“总分总结构”）不在这里伪装成确定性规则，
 * 只写在 docs/ai-flavor-redline-sources.md 的语义线索清单里。
 *
 * 对外契约：
 *   · `AI_FLAVOR_FORMATS`：id → { id, description, run(text) }；
 *   · `runAiFlavorFormat(pattern, text)`：pattern 形如 `format:<id>`，
 *     返回 [{ index, sample, length }]（index 为原文位置，sample 为原文切片）。
 *   · 未知 / 非法 pattern 返回 []（不抛错，便于扫描器逐条调用）；
 *     是否属于合法 format 由测试与红线目录校验。
 *
 * 纪律：正则不使用嵌套量词；输入先按行扫描，避免回溯爆炸。
 */

function asText(text) {
  return text == null ? '' : String(text);
}

function trimStartOffset(raw) {
  const m = /^[\s\u3000]*/.exec(raw);
  return m ? m[0].length : 0;
}

/** 按行切分并带上原文偏移；空字符串返回 []。 */
function lineEntries(text) {
  const lines = [];
  if (!text) return lines;
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      lines.push({ start, end: text.length, raw: text.slice(start) });
      break;
    }
    lines.push({ start, end: nl, raw: text.slice(start, nl) });
    start = nl + 1;
  }
  return lines;
}

/** 去掉行首的引用符号 / 标题井号 / 列表符号 / 加粗开头，用来判断表情符号是否位于行首装饰位。 */
function stripLineDecor(raw) {
  let s = raw.replace(/^[\s\u3000]+/, '');
  s = s.replace(/^(?:>\s*)+/, '');
  s = s.replace(/^#{1,6}\s+/, '');
  s = s.replace(/^[-*+]\s+/, '');
  s = s.replace(/^\d+[.)]\s+/, '');
  s = s.replace(/^\*\*/, '');
  return s;
}

const BULLET_LINE_RE = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\S/;
const INLINE_HEADER_RE = /^\s*(?:>\s*)*[-*+]\s+\*\*[^*\n]+?[:：]\*\*\s*/;
const HEADING_RE = /^\s*(?:>\s*)*(#{1,6})\s+(.+?)\s*$/;

/** `format:markdown-bold`：纯文本里残留的 **加粗** 标记。 */
function runMarkdownBold(text) {
  const hits = [];
  const re = /\*\*[^*\n]+\*\*/g;
  for (const m of text.matchAll(re)) {
    hits.push({ index: m.index, sample: m[0], length: m[0].length });
  }
  return hits;
}

/**
 * `format:markdown-bullet-list`：Markdown 项目符号 / 编号列表。
 * 连续列表行合并为一个块（小说正文里出现列表本身已是异常线索）；单个列表行也算一块。
 */
function runMarkdownBulletList(text) {
  const lines = lineEntries(text);
  const hits = [];
  let blockStart = -1;
  let blockEnd = -1;
  const flush = () => {
    if (blockStart === -1) return;
    const sample = text.slice(blockStart, blockEnd);
    hits.push({ index: blockStart, sample, length: sample.length });
    blockStart = -1;
    blockEnd = -1;
  };
  for (const line of lines) {
    if (BULLET_LINE_RE.test(line.raw)) {
      const off = trimStartOffset(line.raw);
      if (blockStart === -1) blockStart = line.start + off;
      blockEnd = line.end;
    } else {
      flush();
    }
  }
  flush();
  return hits;
}

/** `format:inline-header-list`：`- **标题：** 内容` 形式的行内标题列表。 */
function runInlineHeaderList(text) {
  const hits = [];
  for (const line of lineEntries(text)) {
    if (!INLINE_HEADER_RE.test(line.raw)) continue;
    const off = trimStartOffset(line.raw);
    const sample = line.raw.slice(off).replace(/\s+$/, '');
    hits.push({ index: line.start + off, sample, length: sample.length });
  }
  return hits;
}

const SMALL_TITLE_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'for', 'so', 'yet',
  'of', 'in', 'on', 'at', 'to', 'from', 'by', 'with', 'as', 'per', 'via',
]);

/** Title Case 判据（供 Markdown 标题与无 `#` 的冒号标题共用）。 */
function isTitleCaseText(rawText) {
  const text = String(rawText ?? '').replace(/[*_`#]/g, ' ').trim();
  const tokens = text.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
  if (tokens.length < 3) return false;
  const major = tokens.filter((w, i) => !(i > 0 && SMALL_TITLE_WORDS.has(w.toLowerCase())));
  if (major.length < 2) return false;
  const capitalized = major.filter((w) => /^[A-Z]/.test(w)).length;
  return capitalized >= 2 && capitalized / major.length >= 0.75;
}

const COLON_TITLE_RE = /^\s*(?:>\s*)*[^:\n:：]+[:：]\s*\S/;
// NR-13：无 `#` 的冒号分支只认「标题式」行——排除含引号的对白/引语、句末带标点的句子，
// 并要求冒号左侧本身是 Title Case 短语（`He said` / `One rule` / `The sign read` 都不是）。
const QUOTE_MARKS_RE = /["“”「」『』]/;
const SENTENCE_END_RE = /[.!?。！？…,，;；:：]\s*$/;

/** 冒号左侧是否像标题短语（英文词为主、实词 ≥75% 首字母大写）。 */
function colonHeadLeftOk(raw) {
  const idx = raw.search(/[:：]/);
  if (idx < 0) return false;
  const text = raw.slice(0, idx).replace(/[*_`#]/g, ' ').trim();
  const tokens = text.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
  if (!tokens.length) return false;
  const major = tokens.filter((w, i) => !(i > 0 && SMALL_TITLE_WORDS.has(w.toLowerCase())));
  const capitalized = major.filter((w) => /^[A-Z]/.test(w)).length;
  return capitalized >= Math.ceil(major.length * 0.75);
}

/**
 * `format:title-case-heading`：章节标题使用 Title Case。
 * 判定：标题至少 3 个英文词，去除首词与虚词后的实词 ≥2 个，其中 ≥75% 首字母大写。
 * 例：`## Strategic Negotiations And Global Partnerships` 命中；
 *     `## Strategic negotiations and global partnerships` 不命中；
 * 来源 S26 的无 `#` 冒号标题（`Global Context: Critical Mineral Demand`）同样命中（CR-22）；
 * NR-13：普通英文对白/冒号句（`He said: "Yes, I Am."`、`One rule: Never Look Back.`）不再误报。
 */
function runTitleCaseHeading(text) {
  const hits = [];
  for (const line of lineEntries(text)) {
    const m = HEADING_RE.exec(line.raw);
    let candidate = '';
    if (m) {
      candidate = m[2];
    } else if (COLON_TITLE_RE.test(line.raw) && !BULLET_LINE_RE.test(line.raw)
      && !QUOTE_MARKS_RE.test(line.raw) && !SENTENCE_END_RE.test(line.raw)
      && colonHeadLeftOk(line.raw)) {
      // 无 `#` 的冒号标题：整行参与判断；纯正文句子/对白因左侧非标题式、含引号或句末标点而不会命中。
      candidate = line.raw;
    } else {
      continue;
    }
    if (!isTitleCaseText(candidate)) continue;
    const off = trimStartOffset(line.raw);
    const sample = line.raw.slice(off).replace(/\s+$/, '');
    hits.push({ index: line.start + off, sample, length: sample.length });
  }
  return hits;
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const EMOJI_START_RE = /^\p{Extended_Pictographic}/u;

/**
 * `format:emoji-decorated-line`：行首 / 标题 / 列表项后出现装饰性表情符号。
 * 覆盖普通行首 emoji、标题中任意位置 emoji、列表项（含行内标题式 `- **标题：** 🚀`）emoji（CR-22）。
 */
function runEmojiDecoratedLine(text) {
  const hits = [];
  for (const line of lineEntries(text)) {
    const raw = line.raw;
    const decoratedStart = EMOJI_START_RE.test(stripLineDecor(raw));
    let decorated = decoratedStart;
    if (!decorated && HEADING_RE.test(raw)) {
      // 标题里的装饰 emoji 通常不在行首（`## 第一章 🚀 启程`）。
      decorated = EMOJI_RE.test(raw);
    } else if (!decorated && BULLET_LINE_RE.test(raw)) {
      const afterBullet = raw.replace(/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+/, '');
      const inline = /^\*\*[^*\n]+?[:：]\*\*\s*([\s\S]*)$/.exec(afterBullet);
      decorated = EMOJI_RE.test(inline ? inline[1] : afterBullet);
    }
    if (!decorated) continue;
    const off = trimStartOffset(raw);
    const sample = raw.slice(off).replace(/\s+$/, '');
    hits.push({ index: line.start + off, sample, length: sample.length });
  }
  return hits;
}

/**
 * `format:em-dash-overuse`：长破折号（—— 记 1 次；— 记 1 次；-- 记 1 次）全文 ≥3 次时返回全部出现位置。
 * 阈值为 3+ 来自 clickhouse-docs 的 AI tells 目录；注意 2026 年多项来源指出该线索随模型版本漂移，
 * 只作弱线索，必须结合上下文，不能当作者身份证据。
 */
function runEmDashOveruse(text) {
  const re = /(?:——|—|(?<!-)--(?!-))/g;
  const matches = [...text.matchAll(re)];
  if (matches.length < 3) return [];
  return matches.map((m) => ({ index: m.index, sample: m[0], length: m[0].length }));
}

/**
 * `format:ordinal-sequence-cn`：“首先……其次……最后……”按顺序同现。
 * 从“首先”往后 200 字内找“其次”，再从“其次”往后 200 字内找“最后”；
 * 不跨段落限制之外强行猜测语义，命中只表示结构线索。
 */
function runOrdinalSequenceCn(text) {
  const hits = [];
  let from = 0;
  while (from < text.length) {
    const i = text.indexOf('首先', from);
    if (i === -1) break;
    const second = text.indexOf('其次', i + 2);
    if (second === -1 || second - i > 200) { from = i + 2; continue; }
    const last = text.indexOf('最后', second + 2);
    if (last === -1 || last - second > 200) { from = i + 2; continue; }
    const end = last + 2;
    const sample = text.slice(i, end);
    hits.push({ index: i, sample, length: sample.length });
    from = end;
  }
  return hits;
}

/**
 * `format:list-of-three-en`：英文三项并列 `A, B, and C` / `A, B and C`。
 * 来源：Ascending Tricolon (Rule of Three)、Pangram Triads、humanizer、British Council Lists of three。
 * 只匹配恰好三项；两项并列不命中；人类写作也会用三项并列，只作线索。
 */
function runListOfThreeEn(text) {
  const hits = [];
  // 只匹配恰好三项（CR-22 / NR-14）：
  //  · 前面不能紧邻 `, `——避免从 `apples, bananas, oranges, and pears` 中间截出后三项；
  //  · 第二/第三项允许可选冠词（`a map, a compass, and a flashlight` / `pens, paper and a notebook`），
  //    旧实现把冠词当"半截第三项"排除，导致合法三项并列漏报；
  //  · 第三项后不得紧跟 `,` 或 ` and `——避免 `A, B and C and D` / 四项并列误报前三项。
  const word = "[A-Za-z][A-Za-z'’\\-]*";
  const article = "(?:(?:a|an|the)\\s+)?";
  const re = new RegExp(
    `(?<!,\\s)\\b${word},\\s+${article}${word}(?:,\\s+and\\s+|\\s+and\\s+)${article}${word}\\b(?!\\s*(?:,|\\band\\b))`,
    'g',
  );
  for (const m of text.matchAll(re)) {
    hits.push({ index: m.index, sample: m[0], length: m[0].length });
  }
  return hits;
}

export const AI_FLAVOR_FORMATS = Object.freeze({
  'markdown-bold': Object.freeze({
    id: 'markdown-bold',
    description: '纯文本中残留的 Markdown 加粗标记 **…**',
    run: runMarkdownBold,
  }),
  'markdown-bullet-list': Object.freeze({
    id: 'markdown-bullet-list',
    description: 'Markdown 项目符号 / 编号列表（连续列表行合并为一块）',
    run: runMarkdownBulletList,
  }),
  'inline-header-list': Object.freeze({
    id: 'inline-header-list',
    description: '行内标题式竖排列表（- **标题：** 内容）',
    run: runInlineHeaderList,
  }),
  'title-case-heading': Object.freeze({
    id: 'title-case-heading',
    description: 'Markdown 章节标题 Title Case（主要单词首字母大写）',
    run: runTitleCaseHeading,
  }),
  'emoji-decorated-line': Object.freeze({
    id: 'emoji-decorated-line',
    description: '行首 / 标题 / 列表项后装饰表情符号',
    run: runEmojiDecoratedLine,
  }),
  'em-dash-overuse': Object.freeze({
    id: 'em-dash-overuse',
    description: '长破折号全文 ≥3 次（弱线索，模型版本间会漂移）',
    run: runEmDashOveruse,
  }),
  'ordinal-sequence-cn': Object.freeze({
    id: 'ordinal-sequence-cn',
    description: '“首先……其次……最后……”按序在 200 字窗口内同现',
    run: runOrdinalSequenceCn,
  }),
  'list-of-three-en': Object.freeze({
    id: 'list-of-three-en',
    description: '英文三项并列（A, B, and C / A, B and C）',
    run: runListOfThreeEn,
  }),
});

/**
 * 执行一个 format 红线模式。
 * @param {string} pattern 形如 `format:<id>`
 * @param {string} text 待扫描文本
 * @returns {{index:number, sample:string, length:number}[]}
 */
export function runAiFlavorFormat(pattern, text) {
  const src = asText(text);
  if (!src) return [];
  const m = /^format:([a-z0-9-]+)$/.exec(String(pattern == null ? '' : pattern).trim());
  if (!m) return [];
  const format = AI_FLAVOR_FORMATS[m[1]];
  if (!format || typeof format.run !== 'function') return [];
  const rawHits = format.run(src) || [];
  const hits = [];
  for (const h of rawHits) {
    if (!h || !Number.isInteger(h.index) || h.index < 0 || h.index >= src.length) continue;
    if (!Number.isInteger(h.length) || h.length <= 0) continue;
    hits.push({
      index: h.index,
      sample: src.slice(h.index, h.index + h.length),
      length: h.length,
    });
  }
  hits.sort((a, b) => a.index - b.index || a.length - b.length);
  return hits;
}
