/**
 * ai/editing/regex-safety.mjs —— 作者自定义正则的灾难性回溯静态检查（2026-12-19 审查 CR-30 / 第二轮 NR-09 / 第四轮 R4-04、R4-05）。
 *
 * 为什么需要它：红线允许作者自定义 regex，而扫描在服务主线程同步执行。仅用
 * `/(....[+*{])...[+*{]/` 的直线启发式会被 `(a|a?)+$`、`(a|aa)+$` 这类形态绕过；
 * 第一版结构检查又漏掉了 `a?a?a?…b`（连续可选）、`a*a*a*a*a*c`（连续无界量词）、
 * `(a+)\1+b`（反向引用）与 `(a?){25}a{25}`（可选组被重复量词包裹）——
 * 实测 20 个 a 已约 1.5s、2000 个 a >4s，20k 文本上限挡不住主线程卡死。
 *
 * 这里做保守的结构分析，拦截这些形态：
 *   1) 被重复量词（`* + {m,n}`）包裹、且组内含量词/选择分支/可选量词的组（`(a|aa)+`、`(a+)+`、`(a?){25}`）；
 *   2) 同层相邻、且边界可能匹配同一字符的可变原子（中间没有必须消费的字符）：
 *      `a?a?…b`（有界分支因子相乘超过阈值）、`a*a*a*c` / `\d+\d+` / `.*.*`（两个以上无界重叠）；
 *      **R4-04**：选择分支长度不等或首字符相交的分组（`(a|aa)(a|aa)…`）按分支数计入组合因子——
 *      只有能证明分支首字符集合两两不相交的枚举（`(?:而且|并且)`、`(?:眼中|眼底|眸中)`）才是稳定原子；
 *      **R5-01**：固定同长不再单独作为因子 1 的依据——`(a|a)+`、`(?:ab|ab)+`、`(?:ab|a.)+` 同长但分支重叠/重复，
 *      字符类按精确码元区间判交（`[a-z]` 与 `[m]` 实际相交），歧义分支被重复量词包裹一律拒绝；嵌套组内的
 *      歧义结构不受包裹量词 `{1}` 影响，一律向上传播；ES2025 内联修饰组 `(?ims-ims:...)` 被正确解析，
 *      ignoreCase 作用域内大小写不再可区分（`(?i:a|A)+`），首字符互斥与边界重叠一律保守按「可能重叠」处理；
 *      **R4-05**：`(?:^|\n)`、`(?:#+\s*)?` 这类锚点/固定前缀分组不因字符样本与 `\s*` 有交集就被当成
 *      「连续无界量词乘积」拒绝——边界重叠只看前一原子的**末字符**与后一原子的**首字符**；
 *      有界原子（`{0,30}`）乘的是有限因子，只有「两个及以上无界重叠」或「有界因子乘积超阈值」才拒绝；
 *   3) 反向引用（`\1`..`\9`、`\k<name>`）；
 *   4) 组内被重复量词包裹的固定重复（`{1,2}` 这种区间量词同样视为量词）。
 *
 * 只做保守拒绝，不试图证明正则安全：正常业务规则（逐字词、短枚举、固定窗口、`[ \t]*` 之类单个量词）不受影响；
 * 目录里已人工审计的 sourced 规则不经过保存入口（扫描时仍会复验一遍，缓存结果）。
 * 服务端扫描端另把作者自定义正则的扫描文本上限压到 CUSTOM_REGEX_TEXT_MAX_CHARS（=4000）作为深度防御。
 */

/** 自定义正则允许扫描的最大文本长度（sourced 目录规则仍走 100 万字符上限）。 */
export const CUSTOM_REGEX_TEXT_MAX_CHARS = 4000;

/** 校验正则语法（并返回失败原因）。 */
export function compileRedlineRegex(pattern) {
  try {
    new RegExp(String(pattern), 'g');
    return { ok: true, reason: '' };
  } catch (e) {
    return { ok: false, reason: `非法正则：${e && e.message ? e.message : e}` };
  }
}

/** 相邻可变原子的有界组合因子上限：有界小量词（如 着?[^…]{0,12}）乘积小，不误伤。 */
const MAX_QUANTIFIED_BRANCHES = 500;
/** 因子乘积封顶，避免深嵌套时溢出成 NaN。 */
const FACTOR_CAP = 1e9;

const ESCAPE_CLASS_SAMPLES = Object.freeze({
  d: ['0', '9'], D: ['a', ' '], w: ['a', '0', '_'], W: [' ', '!'],
  s: [' ', '\t', '\n'], S: ['a', '0'],
});

function classTester(raw) {
  try {
    const re = new RegExp(`^(?:${raw})$`);
    return (ch) => re.test(ch);
  } catch (_) {
    return () => true;
  }
}

/** 从字符类/转义类源码里取若干代表字符（用于判断两个原子是否可能匹配同一个字符）。 */
function sampleCharsOfClass(raw) {
  const src = String(raw || '');
  if (src.length === 2 && src[0] === '\\' && ESCAPE_CLASS_SAMPLES[src[1]]) return ESCAPE_CLASS_SAMPLES[src[1]];
  const inner = src.startsWith('[') && src.endsWith(']') ? src.slice(1, -1) : src;
  const out = [];
  let i = 0;
  while (i < inner.length && out.length < 24) {
    const ch = inner[i];
    if (ch === '\\') {
      const next = inner[i + 1];
      if (next && ESCAPE_CLASS_SAMPLES[next]) { out.push(...ESCAPE_CLASS_SAMPLES[next]); i += 2; continue; }
      if (next) { out.push(next); i += 2; continue; }
      break;
    }
    if (ch === '^' && i === 0) { i += 1; continue; }
    if (inner[i + 1] === '-' && i + 2 < inner.length) {
      out.push(ch, inner[i + 2]);
      i += 3;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.length ? out : [' '];
}

// ── 字符类精确码元区间（R5-01）────────────────────────────────────────────────
// 为什么不能用 sampleCharsOfClass 的端点样本判两个字符类是否相交：`[a-z]` 的样本是 a/z，与 `[m]` 的样本
// 没有交集，但两者实际共享 m；据此判定分支互斥会把 `(?:[a-z]|[m])+b` 当成稳定枚举放行，实际仍指数回溯。
// 这里把字符类（含 \d/\w/\s 及其补集、\xHH、\uHHHH、否定类）解析为 UTF-16 码元区间集合，
// 只有能证明交集为空才认为两个字符类不相交；任何无法精确建模的语法返回 null，按「可能重叠」保守处理。
const CLASS_ESCAPE_RANGES = (() => {
  const digit = [[0x30, 0x39]];
  const word = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
  // JS \s 的码元集合（ES2016 起不再含 U+180E）
  const space = [
    [0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680],
    [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f],
    [0x3000, 0x3000], [0xfeff, 0xfeff],
  ];
  const complement = (ranges) => {
    const out = [];
    let next = 0;
    for (const [lo, hi] of ranges) {
      if (lo > next) out.push([next, lo - 1]);
      next = Math.max(next, hi + 1);
    }
    if (next <= 0xffff) out.push([next, 0xffff]);
    return out;
  };
  return {
    d: digit, D: complement(digit),
    w: word, W: complement(word),
    s: space, S: complement(space),
  };
})();

/** 规范化码元区间：排序并合并相邻/重叠区间。 */
function normalizeClassRanges(ranges) {
  if (!ranges.length) return [];
  const sorted = ranges.map(([lo, hi]) => [lo, hi]).sort((a, b) => a[0] - b[0]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur[0] <= last[1] + 1) last[1] = Math.max(last[1], cur[1]);
    else out.push(cur.slice());
  }
  return out;
}

/** 对 0..0xFFFF 的码元全集取补集（字符类里的 `[^…]`）。 */
function negateClassRanges(normalized) {
  const out = [];
  let next = 0;
  for (const [lo, hi] of normalized) {
    if (lo > next) out.push([next, lo - 1]);
    next = Math.max(next, hi + 1);
  }
  if (next <= 0xffff) out.push([next, 0xffff]);
  return out;
}

/** 解析字符类内部的一个 token；返回 null 表示语法无法精确建模。 */
function parseClassToken(inner, i) {
  const ch = inner[i];
  if (ch === '\\') {
    const esc = inner[i + 1];
    if (esc === undefined) return null;
    if (CLASS_ESCAPE_RANGES[esc]) return { token: { type: 'set', ranges: CLASS_ESCAPE_RANGES[esc] }, next: i + 2 };
    const simple = { n: 0x0a, r: 0x0d, t: 0x09, f: 0x0c, v: 0x0b, b: 0x08 }[esc];
    if (simple !== undefined) return { token: { type: 'char', cp: simple }, next: i + 2 };
    if (esc === '0') {
      const after = inner[i + 2];
      if (after >= '0' && after <= '9') return null;
      return { token: { type: 'char', cp: 0 }, next: i + 2 };
    }
    if (esc >= '1' && esc <= '9') return null; // 无 u 模式下的旧式八进制/数字转义，不精确建模
    if (esc === 'x') {
      const hex = inner.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      return { token: { type: 'char', cp: parseInt(hex, 16) }, next: i + 4 };
    }
    if (esc === 'u') {
      if (inner[i + 2] === '{') {
        const close = inner.indexOf('}', i + 3);
        if (close < 0) return null;
        const hex = inner.slice(i + 3, close);
        if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
        const cp = parseInt(hex, 16);
        if (cp > 0xffff) return null;
        return { token: { type: 'char', cp }, next: close + 1 };
      }
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      return { token: { type: 'char', cp: parseInt(hex, 16) }, next: i + 6 };
    }
    if (esc === 'c') {
      const ctl = inner[i + 2];
      if (!ctl || !/^[a-zA-Z]$/.test(ctl)) return null;
      return { token: { type: 'char', cp: ctl.toUpperCase().charCodeAt(0) % 32 }, next: i + 3 };
    }
    if (esc === 'p' || esc === 'P' || esc === 'k') return null;
    return { token: { type: 'char', cp: inner.charCodeAt(i + 1) }, next: i + 2 };
  }
  const cp = inner.charCodeAt(i);
  if (cp >= 0xd800 && cp <= 0xdfff) return null; // 代理对字面量：字符类按码元比较，保守不精确建模
  return { token: { type: 'char', cp }, next: i + 1 };
}

/** 把字符类/转义类源码解析为码元区间集合；无法精确建模时返回 null。 */
function parseCharClassIntervals(raw) {
  const src = String(raw || '');
  if (!src) return null;
  if (!src.startsWith('[') || !src.endsWith(']')) {
    if (src.length === 2 && src[0] === '\\' && CLASS_ESCAPE_RANGES[src[1]]) {
      return CLASS_ESCAPE_RANGES[src[1]].map(([lo, hi]) => [lo, hi]);
    }
    return null;
  }
  let inner = src.slice(1, -1);
  let negate = false;
  if (inner[0] === '^') { negate = true; inner = inner.slice(1); }
  if (!inner) return negate ? [[0, 0xffff]] : [];
  const ranges = [];
  let i = 0;
  while (i < inner.length) {
    const first = parseClassToken(inner, i);
    if (!first) return null;
    i = first.next;
    if (inner[i] === '-' && i + 1 < inner.length) {
      const second = parseClassToken(inner, i + 1);
      if (!second) return null;
      if (first.token.type !== 'char' || second.token.type !== 'char') return null;
      if (second.token.cp < first.token.cp) return null;
      ranges.push([first.token.cp, second.token.cp]);
      i = second.next;
      continue;
    }
    if (first.token.type === 'set') ranges.push(...first.token.ranges);
    else ranges.push([first.token.cp, first.token.cp]);
  }
  const normalized = normalizeClassRanges(ranges);
  return negate ? negateClassRanges(normalized) : normalized;
}

function rangesOverlap(a, b) {
  if (!a || !b) return true;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i][1] < b[j][0]) i += 1;
    else if (b[j][1] < a[i][0]) j += 1;
    else return true;
  }
  return false;
}

function rangesContain(ranges, cp) {
  if (!ranges) return true;
  for (const [lo, hi] of ranges) {
    if (cp >= lo && cp <= hi) return true;
    if (lo > cp) break;
  }
  return false;
}

const addChars = (target, chars) => {
  for (const ch of Array.isArray(chars) ? chars : []) {
    if (!target.includes(ch)) target.push(ch);
  }
  return target;
};
const capMul = (a, b) => {
  if (a === Infinity || b === Infinity) return Infinity;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return FACTOR_CAP;
  return Math.min(FACTOR_CAP, a * b);
};
const addLen = (a, b) => (a === Infinity || b === Infinity ? Infinity : a + b);

/**
 * R6-01：把边界描述（literal / class / group）展开成精确的字符集合片元。
 * 为什么不能只看 `chars` 样本：`(?:[a-z]|0)` 的末字符样本只有 a/z/0，丢掉 [a-z] 的区间后，
 * 后续 `m+` 与它实际重叠（m ∈ [a-z]）会被判成不重叠，连续无界量词漏检；
 * 任何无法精确描述的描述都按 any（可能重叠）保守处理。
 */
const descriptorPartsOf = (desc) => {
  if (!desc || desc.any) return [{ kind: 'any' }];
  if (desc.kind === 'literal') return [{ kind: 'literal', ch: desc.ch, ignoreCase: Boolean(desc.ignoreCase) }];
  if (desc.kind === 'class') {
    return [{ kind: 'class', test: desc.test, intervals: desc.intervals || null, ignoreCase: Boolean(desc.ignoreCase) }];
  }
  if (desc.kind === 'group') {
    return Array.isArray(desc.parts) && desc.parts.length ? desc.parts : [{ kind: 'any' }];
  }
  return [{ kind: 'any' }];
};

/**
 * 两个边界原子（前一个的末字符描述 × 后一个的首字符描述）是否可能匹配同一字符。
 * 与旧实现「整组所有字符」不同：分组只有首/末可能参与边界歧义，组内字符不算。
 * R6-01：边界重叠改用与分支互斥同一套精确片元（literal / 字符类码元区间），不再退回样本字符。
 */
const atomOverlap = (a, b) => {
  if (!a || !b) return false;
  return partSetsOverlap(descriptorPartsOf(a), descriptorPartsOf(b));
};

/** 把两个可能的末字符/首字符描述并成一个（可空原子可能不消费，前一个原子的末字符仍可能撞上下一个）。 */
const mergeDescriptors = (a, b) => {
  if (!a) return b || null;
  if (!b) return a || null;
  if (a.any || b.any) {
    return { kind: 'group', chars: [], any: true, parts: [], ignoreCase: Boolean(a.ignoreCase || b.ignoreCase) };
  }
  // R6-01：字符类必须保留精确区间（经 parts 传递），只合并样本字符会让后续 `atomOverlap` 丢掉区间。
  const parts = [];
  for (const part of [...descriptorPartsOf(a), ...descriptorPartsOf(b)]) {
    if (!part || part.kind === 'any') {
      return { kind: 'group', chars: [], any: true, parts: [], ignoreCase: Boolean(a.ignoreCase || b.ignoreCase) };
    }
    parts.push(part);
  }
  const chars = [];
  const collect = (d) => {
    if (!d) return;
    if (d.kind === 'literal') addChars(chars, [d.ch]);
    else addChars(chars, d.chars || []);
  };
  collect(a); collect(b);
  return { kind: 'group', chars, any: false, parts, ignoreCase: Boolean(a.ignoreCase || b.ignoreCase) };
};

const literalAtom = (ch, ignoreCase = false) => {
  const atom = { kind: 'literal', ch, chars: [ch], any: false, ignoreCase: Boolean(ignoreCase) };
  atom.first = atom; atom.last = atom;
  return atom;
};
const classAtom = (raw, test, ignoreCase = false) => {
  const atom = {
    kind: 'class', raw, test,
    chars: sampleCharsOfClass(raw),
    intervals: parseCharClassIntervals(raw),
    any: false,
    ignoreCase: Boolean(ignoreCase),
  };
  atom.first = atom; atom.last = atom;
  return atom;
};
const anyAtom = (kind) => {
  const atom = { kind, chars: [], any: true };
  atom.first = atom; atom.last = atom;
  return atom;
};

// ── 首字符精确描述（R5-01）──────────────────────────────────────────────────
// 分支互斥证明需要「可能匹配的集合真的不相交」：literal 是单字符，class 用精确区间，
// any 代表通配/无法建模（永远视为可能重叠）。
const firstPartsOf = (desc) => {
  if (!desc || desc.any) return [{ kind: 'any' }];
  if (desc.kind === 'literal') return [{ kind: 'literal', ch: desc.ch, ignoreCase: Boolean(desc.ignoreCase) }];
  if (desc.kind === 'class') {
    return [{ kind: 'class', test: desc.test, intervals: desc.intervals, ignoreCase: Boolean(desc.ignoreCase) }];
  }
  if (desc.kind === 'group') {
    return Array.isArray(desc.parts) && desc.parts.length ? desc.parts : [{ kind: 'any' }];
  }
  return [{ kind: 'any' }];
};
const partMatchesChar = (part, ch) => {
  if (!part) return true;
  if (part.kind === 'any') return true;
  if (part.kind === 'literal') return part.ch === ch;
  if (part.kind === 'class') {
    const cp = ch.codePointAt(0);
    if (part.intervals) return rangesContain(part.intervals, cp);
    return part.test ? Boolean(part.test(ch)) : true;
  }
  return true;
};
/** 两个首字符片元是否可能匹配同一字符；只有能证明不相交时才返回 false。 */
const partOverlap = (p, q) => {
  if (!p || !q) return true;
  // ignoreCase 作用域内首字符集合不再可证明互斥（a 与 A、[a-z] 与 [M] 均可能撞字），保守按可能重叠。
  if (p.ignoreCase || q.ignoreCase) return true;
  if (p.kind === 'literal' && q.kind === 'literal') return p.ch === q.ch;
  if (p.kind === 'literal') return partMatchesChar(q, p.ch);
  if (q.kind === 'literal') return partMatchesChar(p, q.ch);
  if (p.kind === 'class' && q.kind === 'class') {
    if (p.intervals && q.intervals) return rangesOverlap(p.intervals, q.intervals);
    return true; // 字符类无法精确建模时按可能重叠处理
  }
  return true;
};
/** 两组首字符片元只要有一对可能重叠，就不能证明分支互斥。 */
const partSetsOverlap = (left, right) => {
  if (!left.length || !right.length) return true;
  for (const a of left) {
    for (const b of right) {
      if (partOverlap(a, b)) return true;
    }
  }
  return false;
};

const emptyFrame = (ignoreCase = false) => ({
  hasQuantifier: false, hasAlternation: false, hasOptional: false,
  // 当前作用域是否忽略大小写（由 `(?i:...)` / `(?-i:...)` 等 ES2025 内联修饰组继承/切换）
  ignoreCase: Boolean(ignoreCase),
  // 组内可能匹配到的全部字符样本（供外层把本组当原子时做边界重叠；不再区分首/末）
  chars: [], any: false, branchCount: 1, assertion: false,
  // 本层「连续可变原子」运行态：runUnbounded = 连续无界重叠原子个数；
  // runBounded = 连续有界组合因子乘积（选择分支 × 长度选择数）。
  runLast: null, runUnbounded: 0, runBounded: 1,
  // 整组内所有可变原子的有界因子乘积（供外层把本组当原子时使用）。
  boundedFactor: 1,
  // 当前分支累积：min/max 消费长度、首字符集合（样本 + 可精确比较的片元）、末字符描述。
  curMin: 0, curMax: 0, curFirst: [], curFirstParts: [], curFirstAny: false, curLast: null,
  branches: [],
});

/** 把一个原子可能匹配到的字符样本记进当前分组的 frame（供外层边界重叠做保守判断）。 */
const recordAtomInFrame = (frame, atom) => {
  if (!frame || !atom) return;
  if (atom.kind === 'literal') { addChars(frame.chars, [atom.ch]); return; }
  if (atom.kind === 'dot' || atom.kind === 'other') { frame.any = true; return; }
  if (atom.kind === 'class') {
    const raw = String(atom.raw || '');
    if (raw.startsWith('[^')) frame.any = true;
    addChars(frame.chars, atom.chars || []);
    return;
  }
  if (atom.kind === 'group') {
    if (atom.any) frame.any = true;
    addChars(frame.chars, atom.chars || []);
  }
};

/** 结束当前分支：把累积的长度/首字符/末字符存进 frame.branches，并重置分支累积。 */
const finishBranch = (frame) => {
  frame.branches.push({
    minLen: frame.curMin,
    maxLen: frame.curMax,
    firstChars: frame.curFirst.slice(),
    firstParts: frame.curFirstParts.slice(),
    firstAny: frame.curFirstAny,
    last: frame.curLast,
    nullable: frame.curMin === 0,
  });
  frame.curMin = 0;
  frame.curMax = 0;
  frame.curFirst = [];
  frame.curFirstParts = [];
  frame.curFirstAny = false;
  frame.curLast = null;
};

/** 把一个原子（连同其量词后的 min/max 长度）计入当前分支。 */
const recordBranchAtom = (frame, atom, minLen, maxLen) => {
  if (maxLen > 0) {
    // 前缀可能为空（curMin===0）时，这个原子的首字符才是整条分支的首字符。
    if (frame.curMin === 0) {
      const first = atom.first || atom;
      if (first.any) frame.curFirstAny = true;
      else {
        addChars(frame.curFirst, first.chars || []);
        frame.curFirstParts.push(...firstPartsOf(first));
      }
    }
    const last = atom.last || atom;
    if (minLen === 0 && frame.curLast) frame.curLast = mergeDescriptors(frame.curLast, last);
    else frame.curLast = last;
  }
  frame.curMin = addLen(frame.curMin, minLen);
  frame.curMax = addLen(frame.curMax, maxLen);
};

/**
 * 用栈扫描模式的结构：拒绝嵌套量词 / 重复选择分支 / 可选组被重复 / 重叠的连续可变原子 / 反向引用。
 * 字符类 `[...]` 与转义 `\x` 内的符号不参与结构判断；lookbehind 当普通分组（保守处理）。
 * @returns {{ok:boolean, reason:string}}
 */
export function checkRedlineRegexSafety(pattern) {
  const src = String(pattern ?? '');
  if (!src.trim()) return { ok: false, reason: '正则不能为空' };
  if (src.length > 500) return { ok: false, reason: `正则过长（上限 500 字符，当前 ${src.length}）` };
  const compiled = compileRedlineRegex(src);
  if (!compiled.ok) return compiled;

  const stack = [emptyFrame()];
  // 量词信息：min/max 是重复次数范围（Infinity 表示无界）；optional 仅用于「组内变量结构」判定
  // （`?` 与 {m,n} 记为 true，* 与 + 不是 optional 而是 hasQuantifier）。
  const quantifierAt = (i) => {
    const ch = src[i];
    if (ch === '*') return { len: 1, min: 0, max: Infinity, optional: false };
    if (ch === '+') return { len: 1, min: 1, max: Infinity, optional: false };
    if (ch === '?') return { len: 1, min: 0, max: 1, optional: true };
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
      if (m) {
        const min = Number(m[1]);
        if (m[2] === undefined) return { len: m[0].length, min, max: min, optional: min === 0 };
        if (m[2] === '') return { len: m[0].length, min, max: Infinity, optional: min === 0 };
        const max = Number(m[2]);
        return { len: m[0].length, min, max, optional: min === 0 || min < max };
      }
    }
    return { len: 0, min: 1, max: 1, optional: false };
  };
  // 量词后紧跟 `?` 是惰性修饰（不是新的可选量词），一并消费。
  const readQuantifier = (i) => {
    const q = quantifierAt(i);
    if (q.len > 0 && src[i + q.len] === '?') return { ...q, len: q.len + 1 };
    return q;
  };
  const consecutiveError = {
    ok: false,
    reason: '正则中存在连续且可能匹配同一字符的量化/可选原子（如 a?a?…b 或 a*a*a*c），可能触发灾难性回溯，请改写为无歧义的单次量词或拆分规则',
  };
  const resetRun = (frame) => { frame.runLast = null; frame.runUnbounded = 0; frame.runBounded = 1; };

  /**
   * 把一个（已附带量词的）原子应用到当前层级的 frame；返回 null 表示通过、否则返回拒绝结果。
   * baseMin/baseMax/baseFactor：原子本身（分组）的消费长度与内部组合因子；简单原子为 1/1/1。
   */
  const applyAtom = (frame, atom, q, { baseMin = 1, baseMax = 1, baseFactor = 1 } = {}) => {
    const minLen = q.min === 0 ? 0 : baseMin * q.min;
    const maxLen = (q.max === 0 || baseMax === 0) ? 0
      : ((q.max === Infinity || baseMax === Infinity) ? Infinity : baseMax * q.max);
    const unbounded = maxLen === Infinity;
    let factor = baseFactor;
    if (q.max !== Infinity && (q.min < q.max || q.min === 0)) {
      const choices = q.min === 0 && q.max === 1 ? 2 : Math.max(2, q.max - q.min + 1);
      factor = capMul(factor, choices);
    }
    frame.boundedFactor = capMul(frame.boundedFactor, factor);

    if (q.len > 0) {
      if (q.max > 1) frame.hasQuantifier = true;
      if (q.optional) frame.hasOptional = true;
    }

    const variable = unbounded || minLen !== maxLen || factor > 1 || minLen === 0;
    if (variable) {
      const prevLast = frame.runLast;
      const overlap = prevLast ? atomOverlap(prevLast, atom.first || atom) : false;
      const addUnbounded = unbounded ? 1 : 0;
      if (prevLast && overlap) {
        frame.runUnbounded += addUnbounded;
        frame.runBounded = capMul(frame.runBounded, factor);
        if (frame.runUnbounded >= 2 || frame.runBounded > MAX_QUANTIFIED_BRANCHES) return consecutiveError;
      } else {
        frame.runUnbounded = addUnbounded;
        frame.runBounded = factor;
      }
      // 可空原子可能一个字符都不消费：它之后的下一个原子仍可能撞上前一个原子的末字符。
      if (minLen === 0 && prevLast) frame.runLast = mergeDescriptors(prevLast, atom.last || atom);
      else frame.runLast = atom.last || atom;
    } else {
      resetRun(frame);
    }
    recordBranchAtom(frame, atom, minLen, maxLen);
    return null;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === undefined) return { ok: false, reason: '正则以未完成的转义结尾' };
      if (next >= '1' && next <= '9') {
        return { ok: false, reason: '正则含反向引用（\\1 等），可能触发灾难性回溯，请改写为不使用反向引用的规则' };
      }
      if (next === 'k' && src[i + 2] === '<') {
        return { ok: false, reason: '正则含命名反向引用（\\k<…>），可能触发灾难性回溯，请改写为不使用反向引用的规则' };
      }
      const frame = stack[stack.length - 1];
      const ignoreCase = frame.ignoreCase;
      let consumed = 2;
      let atom = anyAtom('other');
      if (next === 'x') { consumed = 4; atom = literalAtom(String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16) || 0), ignoreCase); }
      else if (next === 'u') {
        consumed = src[i + 2] === '{' ? (src.indexOf('}', i + 2) >= 0 ? src.indexOf('}', i + 2) - i + 1 : src.length - i) : 6;
        atom = anyAtom('other');
      } else if (next === 'c') consumed = 3;
      else if (next === 'p' || next === 'P') consumed = src[i + 2] === '{' ? (src.indexOf('}', i + 2) >= 0 ? src.indexOf('}', i + 2) - i + 1 : src.length - i) : 2;
      else if (ESCAPE_CLASS_SAMPLES[next]) atom = classAtom(`\\${next}`, classTester(`\\${next}`), ignoreCase);
      else if (next === 'b' || next === 'B' || next === 'n' || next === 'r' || next === 't' || next === 'f' || next === 'v' || next === '0') {
        atom = (next === 'b' || next === 'B') ? null : literalAtom({ n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', 0: '\0' }[next], ignoreCase);
      } else atom = literalAtom(next, ignoreCase);
      const zeroWidth = next === 'b' || next === 'B';
      i += Math.min(consumed, src.length - i);
      if (zeroWidth || !atom) { resetRun(frame); continue; }
      recordAtomInFrame(frame, atom);
      const q = readQuantifier(i);
      const bad = applyAtom(frame, atom, q);
      if (bad) return bad;
      i += q.len;
      continue;
    }
    if (ch === '[') {
      const start = i;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === ']') { i += 1; break; }
        i += 1;
      }
      const raw = src.slice(start, i);
      const frame = stack[stack.length - 1];
      const atom = classAtom(raw, classTester(raw), frame.ignoreCase);
      recordAtomInFrame(frame, atom);
      const q = readQuantifier(i);
      const bad = applyAtom(frame, atom, q);
      if (bad) return bad;
      i += q.len;
      continue;
    }
    if (ch === '(') {
      // 组前缀： (?: (?= (?! (?<= (?<! (?<name> 与 ES2025 内联修饰组 (?ims-ims:...
      const parentIgnoreCase = stack[stack.length - 1].ignoreCase;
      let prefix = 1;
      let assertion = false;
      let nextIgnoreCase = parentIgnoreCase;
      if (src[i + 1] === '?') {
        if (src[i + 2] === ':' || src[i + 2] === '=' || src[i + 2] === '!') {
          prefix = 3;
          assertion = src[i + 2] === '=' || src[i + 2] === '!';
        } else if (src[i + 2] === '<' && (src[i + 3] === '=' || src[i + 3] === '!')) {
          prefix = 4;
          assertion = true;
        } else if (src[i + 2] === '<') {
          const close = src.indexOf('>', i + 3);
          prefix = close >= 0 ? close - i + 1 : 3;
        } else {
          // R5-01：ES2025 修饰组 `(?ims-ims:...)`（Node v24 支持）。不能只跳过前缀：`i` 打开后
          // 大小写不再可区分，必须把 ignoreCase 作用域带进组帧，供首字符互斥与边界重叠保守判定；
          // `-i` 关闭、未提及则继承外层。`(?i)` 无冒号在 JS 中非法（compileRedlineRegex 已拒绝），
          // 其余未知的 `(?...` 语法保守拒绝，避免未来语法被当字面量绕过。
          const mod = /^\(\?([ims]*)(?:-([ims]*))?:/.exec(src.slice(i));
          const enable = mod ? mod[1] : '';
          const disable = mod && mod[2] ? mod[2] : '';
          if (mod && (enable.length > 0 || disable.length > 0)) {
            prefix = mod[0].length;
            if (enable.includes('i')) nextIgnoreCase = true;
            else if (disable.includes('i')) nextIgnoreCase = false;
          } else {
            return {
              ok: false,
              reason: '正则包含无法识别或不受支持的分组语法（(?...），无法验证其回溯风险，请改写为标准分组或内联修饰组 (?i:...)',
            };
          }
        }
      }
      const groupFrame = emptyFrame(nextIgnoreCase);
      groupFrame.assertion = assertion;
      stack.push(groupFrame);
      i += prefix;
      continue;
    }
    if (ch === '|') {
      const frame = stack[stack.length - 1];
      finishBranch(frame);
      frame.hasAlternation = true;
      frame.branchCount += 1;
      resetRun(frame);
      i += 1;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop() || emptyFrame();
      const parent = stack[stack.length - 1] || emptyFrame();
      const q = readQuantifier(i + 1);
      if (frame.assertion) {
        // 零宽断言不消费字符：打断父级「连续可变原子」计数，也不参与边界重叠。
        resetRun(parent);
        i += 1 + q.len;
        continue;
      }
      finishBranch(frame);
      const branches = frame.branches;
      let minLen = Infinity;
      let maxLen = 0;
      const groupFirst = [];
      const groupFirstParts = [];
      let groupFirstAny = false;
      let groupLast = null;
      let anyConsume = false;
      for (const b of branches) {
        minLen = Math.min(minLen, b.minLen);
        maxLen = Math.max(maxLen, b.maxLen);
        if (b.maxLen > 0) {
          anyConsume = true;
          if (b.firstAny) groupFirstAny = true;
          else {
            addChars(groupFirst, b.firstChars);
            if (b.firstParts && b.firstParts.length) groupFirstParts.push(...b.firstParts);
            else groupFirstAny = true; // 首字符不可精确描述时按通配保守处理
          }
          groupLast = mergeDescriptors(groupLast, b.last);
        }
      }
      if (!anyConsume) { minLen = 0; maxLen = 0; }
      if (minLen === Infinity) minLen = 0;

      // 选择分支歧义因子（R4-04 / R5-01）：只有能证明各分支首字符集合两两不相交时，枚举才是稳定原子（因子 1）。
      // R5-01：不能只看「固定同长」——(a|a)、(?:ab|ab)、(?:ab|a.) 都同长却重叠/重复/包含首字符，被重复量词
      // 包裹时每个位置仍有多种切分，照样指数回溯；字符类必须按精确码元区间判交（[a-z] 与 [m] 端点样本不相交
      // 但实际相交）。无法证明互斥（首字符重叠、可空、含通配/未建模字符类）的分支按歧义分支计入因子，
      // 被重复量词包裹时拒绝；`(?:而且|并且)` 这类真正互斥的枚举仍按因子 1，不会被目录误伤。
      let altFactor = 1;
      if (branches.length > 1) {
        let disjoint = branches.every((b) => b.minLen > 0 && !b.nullable && !b.firstAny
          && Array.isArray(b.firstParts) && b.firstParts.length > 0);
        if (disjoint) {
          for (let x = 0; x < branches.length && disjoint; x += 1) {
            for (let y = x + 1; y < branches.length; y += 1) {
              if (partSetsOverlap(branches[x].firstParts, branches[y].firstParts)) { disjoint = false; break; }
            }
          }
        }
        if (!disjoint) altFactor = Math.max(2, branches.length);
      }
      const groupFactor = capMul(frame.boundedFactor, altFactor);
      const groupAtom = {
        kind: 'group',
        chars: frame.chars.slice(),
        any: frame.any,
        first: {
          kind: 'group',
          chars: groupFirst,
          any: groupFirstAny,
          parts: groupFirstParts,
          ignoreCase: groupFirstParts.some((p) => p && p.ignoreCase),
        },
        last: groupLast || { kind: 'group', chars: [], any: false },
      };
      const groupVariable = frame.hasQuantifier || frame.hasAlternation || frame.hasOptional;
      // R5-02：稳定枚举被重复量词包裹（如 `(?:……|——)+`、`(a|b)+`）是确定性消费、不会指数回溯，
      // 不应按 `(a|aa)+` / `(a+)+` 一律拒绝；只有含内部量词、可空结构或歧义分支的重复组才拒绝。
      const stableAlternation = frame.hasAlternation && !frame.hasQuantifier && !frame.hasOptional && altFactor === 1;
      const repeatingVariable = q.len > 0 && q.max > 1
        && (frame.hasQuantifier || frame.hasOptional || (frame.hasAlternation && !stableAlternation));
      if (repeatingVariable) {
        return {
          ok: false,
          reason: frame.hasAlternation
            ? '正则中存在被重复量词包裹的选择分支（如 (a|aa)+），可能触发灾难性回溯，请改写为无歧义的分支或拆分规则'
            : '正则中存在重复量词包裹的量词组（如 (a+)+ / (a?){25}），可能触发灾难性回溯，请简化',
        };
      }
      const bad = applyAtom(parent, groupAtom, q, { baseMin: minLen, baseMax: maxLen, baseFactor: groupFactor });
      if (bad) return bad;
      recordAtomInFrame(parent, groupAtom);
      if (groupVariable) {
        // 组内含变量/歧义结构时，父级也视为含变量结构（供外层再次被重复量词包裹时拒绝）。
        // R5-01：原先只在 q.len <= 0 时传播，漏掉了 `(?:...){1}` 这类 q.len>0 但 q.max===1 的包裹，
        // 使 `(?:(?:a|a){1}b)+` 被当成无变量组放行；传播不再以 q.len 为门槛。
        parent.hasQuantifier = true;
      }
      i += 1 + q.len;
      continue;
    }
    if (ch === '^' || ch === '$') {
      resetRun(stack[stack.length - 1]);
      i += 1;
      continue;
    }
    // 普通字符或 `.`
    const frame = stack[stack.length - 1];
    const atom = ch === '.' ? anyAtom('dot') : literalAtom(ch, frame.ignoreCase);
    i += 1;
    recordAtomInFrame(frame, atom);
    const q = readQuantifier(i);
    const bad = applyAtom(frame, atom, q);
    if (bad) return bad;
    i += q.len;
  }
  return { ok: true, reason: '' };
}
