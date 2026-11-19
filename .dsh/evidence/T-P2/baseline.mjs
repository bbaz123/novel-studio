#!/usr/bin/env node
/**
 * P2 建立正式隔离 worktree 并冻结基线（零模型调用）。
 * - 清理 P0 探测 worktree；
 * - 在 .dsh/worktrees/ocb-plan-ad9f75c12fbb 建立 detached worktree；
 * - 记录 HEAD / tree hash / 主工作区产品文件状态 / worktree 清单；
 * - 写 .dsh/baseline.json、.dsh/checkpoints/T-P2/baseline.json、本目录证据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const RUN = 'ocb-plan-ad9f75c12fbb'
const WT_REL = `.dsh/worktrees/${RUN}`
const WT = path.join(REPO, WT_REL)
const git = (args, cwd = REPO) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

const log = []
function step(name, fn) {
  try {
    const value = fn()
    log.push({ step: name, ok: true, value })
    return value
  } catch (error) {
    log.push({ step: name, ok: false, error: String(error?.stderr || error?.message || error) })
    return null
  }
}

// 清理 P0 探测 worktree（如果还在）
if (fs.existsSync(path.join(REPO, '.dsh/worktrees/p0-probe'))) {
  step('remove_probe_worktree', () => git(['worktree', 'remove', '--force', '.dsh/worktrees/p0-probe']))
}

const existed = fs.existsSync(WT)
if (!existed) {
  const head = git(['rev-parse', 'HEAD'])
  step('worktree_add', () => git(['worktree', 'add', '--detach', WT_REL, head]))
}

const head = git(['rev-parse', 'HEAD'])
const tree = git(['rev-parse', 'HEAD^{tree}'])
const branch = git(['branch', '--show-current'])
const status = git(['status', '--porcelain=v1'])
const worktreeList = git(['worktree', 'list'])
const wtHead = git(['rev-parse', 'HEAD'], WT)
const wtFiles = ['AGENTS.md', 'ai/one-click-book/core.mjs', 'scripts/test-one-click-book.mjs', 'book-project/.job/state.json', 'docs/one-click-book/task-contract.json']
const wtVisible = Object.fromEntries(wtFiles.map((rel) => [rel, fs.existsSync(path.join(WT, rel))]))
const productStatus = status.split('\n').filter((line) => line.trim() !== '' && !line.includes(' .dsh/'))

const base = {
  plan_id: 'plan-ad9f75c12fbb',
  generated_at: new Date().toISOString(),
  repo: REPO,
  branch,
  head,
  tree,
  worktree: { relative: WT_REL, absolute: WT, existed_before: existed, head: wtHead, visible: wtVisible, list: worktreeList.split('\n') },
  main_workspace: {
    porcelain: status === '' ? [] : status.split('\n'),
    product_paths_changed: productStatus,
    note: productStatus.length === 0 ? '产品文件零改动；.dsh/** 为本方案的证据/基线写入（allowed_paths 内）' : '有产品文件改动，见 product_paths_changed',
  },
  log,
  ok: wtHead === head && Object.values(wtVisible).every(Boolean) && productStatus.length === 0,
}
fs.writeFileSync(path.join(REPO, '.dsh/baseline.json'), JSON.stringify(base, null, 2) + '\n')
fs.mkdirSync(path.join(REPO, '.dsh/checkpoints/T-P2'), { recursive: true })
fs.writeFileSync(path.join(REPO, '.dsh/checkpoints/T-P2/baseline.json'), JSON.stringify({ schema_version: '1.0.0', kind: 'P2_BASELINE', ...base }, null, 2) + '\n')
fs.writeFileSync(path.join(HERE, 'baseline-evidence.json'), JSON.stringify(base, null, 2) + '\n')
console.log(JSON.stringify({ ok: base.ok, head, tree, branch, worktreeHead: wtHead, visible: wtVisible, productChanged: productStatus, log }, null, 1))
process.exit(base.ok ? 0 : 1)
