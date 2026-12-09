#!/usr/bin/env node
/**
 * test-provision.mjs —— 插件内置化的离线断言（零计费；只写临时 HOME，绝不碰作者真实 profile）。
 *
 * 覆盖：只读状态形状 / 安装后 ready（干净 profile 的正向证据）/ 幂等 dry-run 不落盘 /
 * "缺什么"的纯函数三分支。
 * 真正的安装动作由工坊的「一键安装」触发（CT 里用 dry_run 断言端点形状）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecks, REPO_ROOT } from '../../tests/narrative-repair/harness.mjs';
import { auditPluginStatus, ensureAuditPluginInstalled, missingAuditDependencies, PLUGIN_NAME, PLUGIN_SOURCE_DIR } from '../../ai/quality-auditor/provision.mjs';

/**
 * 干净环境（CI / 干净 checkout）没有作者的 `~/.dsh` novel profile，而"装了没有"是本测试的
 * 被测对象之一。**自带一个临时 HOME**，用产品自己的安装器把插件装进去：
 * 断言仍然照着真实安装结果走（不把"本机没装"藏进 SKIP），也绝不读写作者真实 profile。
 */
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-qa-provision-home-'));
const cleanupHome = () => {
  // 先摘链接再删目录：junction 指向仓库源码，删目录时不能让它顺着链接走。
  try { fs.unlinkSync(path.join(HOME, '.dsh', 'profiles', 'node_modules', PLUGIN_NAME)); } catch { /* 不存在 */ }
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
};
process.on('exit', cleanupHome); // 先注册再安装：安装失败也不会把临时 HOME 留在磁盘上
{
  const profileDir = path.join(HOME, '.dsh', 'profiles', 'novel');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'novel', private: true, dependencies: {}, dsh: { profile: { bundles: [] } },
  }, null, 4) + '\n', 'utf8');
  process.env.HOME = HOME;
  process.env.USERPROFILE = HOME;
  const installed = ensureAuditPluginInstalled();
  if (!installed.ok || installed.status?.ready !== true) {
    console.error(`✗ 临时 profile 安装失败：${installed.error || JSON.stringify(installed.status)}`);
    process.exit(2);
  }
}

const { check, finish } = createChecks();
const before = auditPluginStatus();

check('PV-01', '只读状态包含源码/版本/每个 home 的 dep+bundle+link 事实',
  before.name === PLUGIN_NAME && typeof before.version === 'string'
    && before.source_dir === PLUGIN_SOURCE_DIR && before.source_exists === true
    && Array.isArray(before.installs) && before.installs.every((i) => 'dep_points_here' in i && 'bundle_listed' in i && 'link_ok' in i && 'ready' in i),
  JSON.stringify({ name: before.name, v: before.version, installs: before.installs.length }));

check('PV-02', 'status 与"源码是否存在"一致（缺失时 ready 必为 false）',
  before.source_exists === true ? true : before.ready === false);

const backupsBefore = (() => {
  let n = 0;
  for (const i of before.installs) {
    try { n += fs.readdirSync(path.dirname(i.pkg_path)).filter((f) => f.startsWith('.quality-auditor-backup-')).length; } catch (_) { /* 无 */ }
  }
  return n;
})();
const dry = ensureAuditPluginInstalled({ dryRun: true });
const backupsAfter = (() => {
  let n = 0;
  for (const i of before.installs) {
    try { n += fs.readdirSync(path.dirname(i.pkg_path)).filter((f) => f.startsWith('.quality-auditor-backup-')).length; } catch (_) { /* 无 */ }
  }
  return n;
})();
check('PV-03', 'dry-run 不写盘：不新增备份、状态不变',
  dry.ok === true && dry.dry_run === true && backupsAfter === backupsBefore && auditPluginStatus().ready === before.ready,
  JSON.stringify({ changed: dry.changed, backupsBefore, backupsAfter }));

check('PV-04', '"缺什么"：dsh 未就绪 / 插件源码缺失 / 未安装 三分支各自给出可执行提示',
  (() => {
    const a = missingAuditDependencies({ pluginStatus: before, dshReady: false });
    const b = missingAuditDependencies({ pluginStatus: { source_exists: false, installed_anywhere: false }, dshReady: true });
    const c = missingAuditDependencies({ pluginStatus: { source_exists: true, installed_anywhere: false }, dshReady: true });
    // 第四分支用**合成状态**：这一条测的是"全都就绪时不该报缺"，不是"这台机器恰好装了"。
    // 用本机真实状态会让干净 CI 恒红（R2-01），而那不是本函数的语义。
    const d = missingAuditDependencies({ pluginStatus: { source_exists: true, installed_anywhere: true }, dshReady: true });
    return a.some((i) => i.code === 'DSH_NOT_READY' && i.url)
      && b.some((i) => i.code === 'AUDIT_PLUGIN_SOURCE_MISSING')
      && c.some((i) => i.code === 'AUDIT_PLUGIN_NOT_INSTALLED' && i.action === 'install_audit_plugin' && i.cmd.includes('install.mjs'))
      && d.length === 0;
  })(),
  JSON.stringify({ dshReady: before.ready, installs: before.installs.length }));

check('PV-05', '仓库内的插件源码与 package 元数据齐全（内置化的前提）',
  fs.existsSync(path.join(REPO_ROOT, 'harness-plugins', PLUGIN_NAME, 'package.json'))
    && fs.existsSync(path.join(REPO_ROOT, 'harness-plugins', PLUGIN_NAME, 'lib', 'index.js'))
    && fs.existsSync(path.join(REPO_ROOT, 'harness-plugins', PLUGIN_NAME, 'scripts', 'install.mjs')));

// 干净 profile 上的**正向**证据：安装器真的能把这份源码装到 ready（三个条件同时成立）。
// 没有它，PV-03 的"状态不变"在空 installs 上会退化成恒真。
check('PV-06', '干净 profile 上安装后 ready=true（干净 CI 也能自证安装链路）',
  before.ready === true && before.installs.some((i) => i.ready && i.dep_points_here && i.bundle_listed && i.link_ok),
  JSON.stringify({ ready: before.ready, installs: before.installs.map((i) => ({ ready: i.ready, dep: i.dep_points_here, bundle: i.bundle_listed, link: i.link_ok })) }));

finish('审计插件内置化');
