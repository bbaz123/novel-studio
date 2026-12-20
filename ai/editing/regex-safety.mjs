/**
 * ai/editing/regex-safety.mjs —— 作者自定义正则的灾难性回溯静态检查（2026-12-19 审查 CR-30）。
 *
 * 为什么需要它：红线允许作者自定义 regex，而扫描在服务主线程同步执行。仅用
 * `/(....[+*{])...[+*{]/` 的直线启发式会被 `(a|a?)+$`、`(a|aa)+$` 这类形态绕过
 * （实测 22 个 a 即耗时数秒）。这里做轻量结构分析：量词包裹「内部已有量词」或
 * 「选择分支」的组一律拒绝；配合扫描端对自定义正则的短文本上限，避免主线程被拖死。
 *
 * 只做保守拒绝，不试图证明正则安全：正常业务规则（逐字词、短枚举、固定窗口）不受影响；
 * 目录里已人工审计的 sourced 规则不经过这个入口（server 只在保存时校验）。
 */

/** 自定义正则允许扫描的最大文本长度（sourced 目录规则仍走 100 万字符上限）。 */
export const CUSTOM_REGEX_TEXT_MAX_CHARS = 20000;

/** 校验正则语法（并返回失败原因）。 */
export function compileRedlineRegex(pattern) {
  try {
    new RegExp(String(pattern), 'g');
    return { ok: true, reason: '' };
  } catch (e) {
    return { ok: false, reason: `非法正则：${e && e.message ? e.message : e}` };
  }
}

/**
 * 用栈扫描模式的结构：拒绝「被量词包裹且组内含量词/选择分支」的正则。
 * 字符类 `[...]` 与转义 `\x` 内的符号不参与结构判断；不解析 lookbehind 复杂语义，
 * 只把它当作普通分组（保守处理）。
 * @returns {{ok:boolean, reason:string}}
 */
export function checkRedlineRegexSafety(pattern) {
  const src = String(pattern ?? '');
  if (!src.trim()) return { ok: false, reason: '正则不能为空' };
  if (src.length > 500) return { ok: false, reason: `正则过长（上限 500 字符，当前 ${src.length}）` };
  const compiled = compileRedlineRegex(src);
  if (!compiled.ok) return compiled;

  const stack = [{ hasQuantifier: false, hasAlternation: false }];
  // 返回 { len, max }：max 是外层量词最多重复次数（Infinity 表示无界）。
  // `?` / `{0,1}` / `{1}` 只“可选/固定一次”，不构成重复回溯，不能和 `+`/`*` 混为一谈。
  const quantifierAt = (i) => {
    const ch = src[i];
    if (ch === '*' || ch === '+') return { len: 1, max: Infinity };
    if (ch === '?') return { len: 1, max: 1 };
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
      if (m) {
        if (m[2] === undefined) return { len: m[0].length, max: Number(m[1]) };
        if (m[2] === '') return { len: m[0].length, max: Infinity };
        return { len: m[0].length, max: Number(m[2]) };
      }
    }
    return { len: 0, max: 0 };
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === ']') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      i += 1;
      continue;
    }
    if (ch === '|') {
      stack[stack.length - 1].hasAlternation = true;
      i += 1;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop() || { hasQuantifier: false, hasAlternation: false };
      const q = quantifierAt(i + 1);
      if (q.max > 1 && (frame.hasQuantifier || frame.hasAlternation)) {
        return {
          ok: false,
          reason: frame.hasAlternation
            ? '正则中存在被重复量词包裹的选择分支（如 (a|aa)+），可能触发灾难性回溯，请改写为无歧义的分支或拆分规则'
            : '正则中存在重复量词包裹的量词组（如 (a+)+），可能触发灾难性回溯，请简化',
        };
      }
      // 组本身被重复量词修饰，或组内含变量结构：父级也含“量词/变量内容”，供外层再次被重复量词包裹时拒绝。
      const parent = stack[stack.length - 1];
      if (parent && (q.max > 1 || frame.hasQuantifier || frame.hasAlternation)) parent.hasQuantifier = true;
      i += 1 + q.len;
      continue;
    }
    const q = quantifierAt(i);
    if (q.len > 0) {
      if (q.max > 1) stack[stack.length - 1].hasQuantifier = true;
      i += q.len;
      continue;
    }
    i += 1;
  }
  return { ok: true, reason: '' };
}
