/**
 * 从提示词 Markdown 中提取带 `<!-- file: xxx.mjs -->` 标记的可运行参考模块。
 *
 * 为什么要有提取脚本而不是手抄：
 *   1. 参考实现是**执行规格**，手抄会引入与文档不一致的漂移（这正是本任务要修的那类问题）；
 *   2. 文档声称"46 项测试 + 五章演示通过"，只有从同一份 Markdown 提取再跑，才能证明这个声称
 *      针对的是当前这份文档，而不是别处的某份副本。
 *
 * 用法：node extract_examples.mjs <PROMPT.md> <OUTPUT_DIRECTORY>
 * 拒绝非空目标目录，避免覆盖已有代码；模块名集合必须与文档声明的 10 个完全一致。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

if (process.argv.length !== 4) {
  console.error('Usage: node extract_examples.mjs PROMPT.md OUTPUT_DIRECTORY')
  process.exit(2)
}

const source = readFileSync(process.argv[2], 'utf8')
const destination = resolve(process.argv[3])
const pattern = /<!-- file: ([A-Za-z0-9_.-]+\.mjs) -->\r?\n```(?:js|javascript)\r?\n([\s\S]*?)\r?\n```/g
const blocks = [...source.matchAll(pattern)].map((m) => ({ name: m[1], code: m[2] }))
const expected = new Set([
  'source-probe.mjs', 'integrity.mjs', 'integrity.test.mjs',
  'request-budget.mjs', 'request-budget.test.mjs',
  'strict-report.mjs', 'strict-report.test.mjs',
  'atomic-commit.mjs', 'atomic-commit.test.mjs', 'demo.mjs',
])
const names = blocks.map((b) => b.name)
const unique = new Set(names)
if (names.length !== unique.size || names.length !== expected.size
  || [...expected].some((n) => !unique.has(n))) {
  console.error('Missing, duplicated or unexpected runnable module markers:', names)
  process.exit(2)
}
if (existsSync(destination)
  && (!statSync(destination).isDirectory() || readdirSync(destination).length > 0)) {
  console.error('Choose a new or empty output directory')
  process.exit(2)
}
mkdirSync(destination, { recursive: true })
for (const { name, code } of blocks) writeFileSync(resolve(destination, name), `${code}\n`, 'utf8')
console.log(`Extracted ${blocks.length} modules into ${destination}`)
