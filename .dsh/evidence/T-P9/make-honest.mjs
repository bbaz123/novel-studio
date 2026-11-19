#!/usr/bin/env node
/**
 * 诊断用：把原 mutation 脚本改造成“诚实版”，用于验证原门禁是否假绿。
 * 不改仓库内任何文件，只生成 .dsh/evidence/T-P9/mutation-honest.mjs 并单独运行。
 *
 * 修复点（仅用于取证，不写入产品代码）：
 *   1) 探针里的 import("C:\\...") 改为 file:// URL（原写法在 Windows 必然 ERR_UNSUPPORTED_ESM_URL_SCHEME）；
 *   2) 变异体不再只复制单文件到 tmp，而是把 ai/ 整体复制到临时目录，保留相对 import；
 *   3) REPO / 输出路径可用环境变量指向 worktree 与证据目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const WT = path.join(REPO, '.dsh/worktrees/ocb-plan-ad9f75c12fbb')
const SRC = path.join(WT, 'scripts/one-click-book-mutation.mjs')
const OUT = path.join(HERE, 'mutation-honest.mjs')

let text = fs.readFileSync(SRC, 'utf8')
const before = text

text = text.replace("import path from 'node:path'", "import path from 'node:path'\nimport { pathToFileURL } from 'node:url'")
text = text.replace("const REPO = process.cwd()", "const REPO = process.env.OCB_REPO ?? process.cwd()")
text = text.replace(
  "const OUT = path.join(REPO, 'reports/quality-gates-mutation.json')",
  "const OUT = process.env.OCB_MUT_OUT ? path.resolve(process.env.OCB_MUT_OUT) : path.join(REPO, 'reports/quality-gates-mutation.json')",
)
text = text.replace(
  "  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-mut-'))\n  const target = path.join(dir, path.basename(moduleFile))\n  fs.writeFileSync(target, moduleSource.replace(mutant.find, mutant.replace))",
  "  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocb-mut-'))\n  fs.cpSync(path.join(REPO, 'ai'), path.join(dir, 'ai'), { recursive: true })\n  const target = path.join(dir, 'ai', path.relative(path.join(REPO, 'ai'), moduleFile))\n  fs.writeFileSync(target, moduleSource.replace(mutant.find, mutant.replace))",
)
text = text.replace(
  "  const probe = mutant.probe\n    .replaceAll('__CORE__', JSON.stringify(CORE))\n    .replaceAll(JSON.stringify(CORE), JSON.stringify(target))\n    .replaceAll(JSON.stringify(moduleFile), JSON.stringify(target))\n    .replaceAll('__MODULE__', JSON.stringify(target))",
  "  const targetUrl = JSON.stringify(pathToFileURL(target).href)\n  const probe = mutant.probe\n    .replaceAll('__CORE__', targetUrl)\n    .replaceAll('__MODULE__', targetUrl)",
)

const checks = {
  url_import: text.includes('pathToFileURL'),
  repo_env: text.includes('process.env.OCB_REPO'),
  out_env: text.includes('process.env.OCB_MUT_OUT'),
  copy_ai: text.includes("fs.cpSync(path.join(REPO, 'ai')"),
  probe_url: text.includes('const targetUrl'),
  changed: text !== before,
}
fs.writeFileSync(OUT, text)
console.log(JSON.stringify({ ok: Object.values(checks).every(Boolean), checks, out: OUT }, null, 1))
process.exit(Object.values(checks).every(Boolean) ? 0 : 1)
