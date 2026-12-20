/**
 * 有来源可追溯的 AI 味红线目录（2026-12-19，v2026-12-19.1）。
 *
 * 数据来源：`ai/editing/ai-flavor-corpus.json`（由 web_search + web_fetch 实际检索得到；
 * 每条来源保存 URL、状态、摘录，见 docs/ai-flavor-redline-sources.md）。
 * 本文件**不凭模型记忆新增条目**；新增词句必须先在 corpus.json 写来源与摘录，再在此登记规则。
 *
 * 对外契约（与 2026-12-19 接口契约 §6 对齐）：
 *   · `AI_FLAVOR_REDLINE_VERSION`：如 '2026-12-19.1'；
 *   · `SOURCED_AI_FLAVOR_REDLINES`：数组，条目字段
 *       key / kind（word|phrase|regex|format）/ pattern / note / exceptions / source_refs / introduced_in；
 *   · `AI_FLAVOR_CORPUS`：corpus.json 的对象（sources + redlines + search 关键词）；
 *   · `matchAiFlavorRule(rule, text)`：纯函数，按 kind 匹配并返回 [{ index, sample, length }]。
 *     word / phrase 用字面 indexOf；regex 用 `new RegExp(pattern, 'g')`（无 flags 参数）；
 *     format 走 `format:<id>` + ai-flavor-formats.mjs 的 runAiFlavorFormat。
 *     exceptions 语义与 server.js scanAgainstRedlines 一致：word/phrase 命中位置附近重叠即豁免，
 *     regex 命中串包含豁免词即跳过。
 *
 * 服务端接入（由 G1 完成，本文件不改 server.js）：
 *   · 把 SOURCED_AI_FLAVOR_REDLINES 映射成 writing_redlines 行时，新增 kind='format'；
 *     pattern 原样存 `format:<id>`；
 *   · 扫描器遇到 kind==='format' 时调用 runAiFlavorFormat(pattern, text) 取得位置/片段；
 *     其余 kind 沿用既有逻辑，可用 matchAiFlavorRule 作为参考实现。
 */

import { readFileSync } from 'node:fs';
import { runAiFlavorFormat } from './ai-flavor-formats.mjs';

function loadCorpus() {
  const url = new URL('./ai-flavor-corpus.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

export const AI_FLAVOR_CORPUS = loadCorpus();
export const AI_FLAVOR_REDLINE_VERSION = AI_FLAVOR_CORPUS.version;
export const SOURCED_AI_FLAVOR_REDLINES = AI_FLAVOR_CORPUS.redlines;
export const AI_FLAVOR_REDLINE_KINDS = Object.freeze(['word', 'phrase', 'regex', 'format']);

/** 按 id 找来源；找不到返回 null。 */
export function findAiFlavorSource(sourceId) {
  return AI_FLAVOR_CORPUS.sources.find((s) => s && s.id === sourceId) || null;
}

/**
 * 用一条规则扫描文本，返回命中数组 [{ index, sample, length }]。
 * 纯函数、零模型；语义问题不在此判断。
 */
export function matchAiFlavorRule(rule, text) {
  const src = text == null ? '' : String(text);
  if (!rule || !src) return [];
  const pattern = rule.pattern == null ? '' : String(rule.pattern);
  if (!pattern) return [];
  const exceptions = Array.isArray(rule.exceptions)
    ? rule.exceptions.filter((s) => typeof s === 'string' && s.length > 0)
    : [];

  if (rule.kind === 'format') {
    // 与 server.js scanAgainstRedlines 的 format 分支同口径：sample 含任一豁免词即跳过（P3-11）。
    return runAiFlavorFormat(pattern, src)
      .filter((h) => h && h.sample && !exceptions.some((e) => String(h.sample).includes(e)));
  }

  if (rule.kind === 'regex') {
    let re;
    try { re = new RegExp(pattern, 'g'); } catch (_) { return []; }
    const hits = [];
    for (const m of src.matchAll(re)) {
      if (!m[0]) continue;
      if (exceptions.some((e) => m[0].includes(e))) continue;
      hits.push({ index: m.index, sample: m[0], length: m[0].length });
    }
    return hits;
  }

  if (rule.kind === 'word' || rule.kind === 'phrase') {
    const hits = [];
    let idx = -1;
    while ((idx = src.indexOf(pattern, idx + 1)) !== -1) {
      // 与 server.js scanAgainstRedlines 保持一致：命中位置与豁免词重叠时跳过。
      const exempt = exceptions.some((e) => {
        const start = Math.max(0, idx - e.length + 1);
        const end = Math.min(src.length, idx + pattern.length + e.length - 1);
        return src.slice(start, end).includes(e);
      });
      if (exempt) continue;
      hits.push({ index: idx, sample: pattern, length: pattern.length });
    }
    return hits;
  }

  return [];
}
