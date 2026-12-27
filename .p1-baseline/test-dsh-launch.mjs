#!/usr/bin/env node
/**
 * test-dsh-launch.mjs —— `resolveDshLaunch` 的**启动路径选择**（纯函数部分）离线断言。
 *
 * 背景（零计费实测）：`scripts.dsh` 的 `node --import tsx/esm apps/cli/src/bin.ts` 会让
 * **每个任务现场转译一遍 TypeScript**，冷启动 12.6 秒；同一仓库已构建的 `apps/cli/lib/bin.js`
 * 只要 1.9 秒。两条路径组合出的配置 `--dump-config` **逐字相同**（各 398 行、0 差异），
 * 所以改用产物是纯收益。但"用产物"有一个真实风险：**改了源码没重建** → 悄悄跑一份旧 dsh。
 * 这个文件钉的就是那条防陈旧判据（以及"推不出对应关系就别猜"）。
 *
 * 用法：node .p1-baseline/test-dsh-launch.mjs
 */
import path from 'node:path';
import { builtCounterpartOf, shouldUseBuiltEntry, harnessFailureMessage } from '../harness.js';
import { readableErrorMessage } from '../logger.js';

let passed = 0;
const failures = [];
const check = (name, cond, detail = '') => {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
};
// 断言助手自检（本项目 F7 的教训：助手写错会让条件根本不被求值，于是恒判通过）。
{
  const probe = [];
  const fakeCheck = (n, c) => { if (!c) probe.push(n); };
  fakeCheck('自检', false);
  if (probe.length !== 1) { console.log('FAIL  断言助手自检：假条件没有计入失败'); process.exit(1); }
}

// ---------- 1) 源码入口 → 预构建产物的推导 ----------
// ⚠️ 比较要用 path.normalize：推导内部走 path.join，它会按平台把分隔符归一
//    （首版断言写死了正斜杠，于是在 Windows 上假失败 —— 是测试的期望错了，不是实现错了）。
// ⚠️ 2026-09-26 第二次踩同一个坑的反面：这条断言又**写死了 Windows 反斜杠**，
//    于是在 ubuntu 格假失败（CI run 36244414602）。原因：正则 `[\\/]` 虽然同时接受两种分隔符，
//    但 `String.match` 不做平台归一——在 Linux 上 `C:\r\...` 里的反斜杠只是普通字符，
//    匹配不上 `src` 目录段，推导就只能返回 null。**修法是把输入按本机原生分隔符构造**，
//    于是同一条语义在两个平台上都被真正断言到（而不是靠写死某个平台的路径）。
{
  const norm = (p) => (p === null ? null : path.normalize(p));
  // 用 path.join 构造"原生分隔符"的输入与期望，两平台语义等价、各自成立。
  const winSrc = path.join('C:', 'r', 'apps', 'cli', 'src', 'bin.ts');
  const winBuilt = path.join('C:', 'r', 'apps', 'cli', 'lib', 'bin.js');
  check('1a 原生分隔符输入 → 对应产物（Windows 反斜杠 / Linux 正斜杠各自成立）',
    norm(builtCounterpartOf(winSrc)) === norm(winBuilt),
    `${builtCounterpartOf(winSrc)} (输入 ${winSrc})`);
  check('1b POSIX 输入同样能推出对应产物（分隔符按平台归一）',
    norm(builtCounterpartOf('/r/apps/cli/src/bin.ts')) === norm('/r/apps/cli/lib/bin.js'),
    String(builtCounterpartOf('/r/apps/cli/src/bin.ts')));
  check('1c .tsx 也认',
    norm(builtCounterpartOf('/r/apps/cli/src/main.tsx')) === norm('/r/apps/cli/lib/main.js'),
    String(builtCounterpartOf('/r/apps/cli/src/main.tsx')));
  check('1d 推不出对应关系时返回 null（宁可不换，也不猜路径）',
    builtCounterpartOf('/r/apps/cli/bin.ts') === null && builtCounterpartOf('/r/apps/cli/src/sub/bin.ts') === null,
    JSON.stringify([builtCounterpartOf('/r/apps/cli/bin.ts'), builtCounterpartOf('/r/apps/cli/src/sub/bin.ts')]));

  // ⚠️ 本机只有 Windows，跑不到 Linux 那一格。这里用 path.posix 走一遍**同一个推导函数**，
  //    把"另一平台会怎么表现"也钉住——否则 ubuntu 格的红灯只能等 CI 告诉我们。
  //    实测到的真实机制（不是猜的）：正则 `[\\/]` **能**匹配反斜杠（前一段被 (.*) 吃掉），
  //    所以 POSIX 下 `C:\r\apps\cli\src\bin.ts` 会推出 `C:\r\apps\cli/lib/bin.js`——
  //    一个**混合分隔符**的路径；它与纯 POSIX 写的期望做 path.normalize 比较时并不相等。
  //    所以"必须按本机原生分隔符构造输入/期望"是硬要求，而不是风格偏好。
  const posixJoin = (p) => {
    const m = String(p || '').match(/^(.*)[\\/]src[\\/]([^\\/]+)\.tsx?$/);
    return m ? path.posix.join(m[1], 'lib', `${m[2]}.js`) : null;
  };
  check('1e [跨平台模拟] 正斜杠输入在 POSIX 语义下推出规范路径',
    posixJoin('/r/apps/cli/src/bin.ts') === '/r/apps/cli/lib/bin.js', String(posixJoin('/r/apps/cli/src/bin.ts')));
  check('1f [跨平台模拟] 反斜杠输入在 POSIX 下产出**混合分隔符**路径（故不能用它当跨平台输入）',
    posixJoin('C:\\r\\apps\\cli\\src\\bin.ts') === 'C:\\r\\apps\\cli/lib/bin.js',
    String(posixJoin('C:\\r\\apps\\cli\\src\\bin.ts')));
  check('1g [跨平台模拟] 该混合路径与 POSIX 期望**不相等**（这正是 1a 曾假失败的原因）',
    posixJoin('C:\\r\\apps\\cli\\src\\bin.ts') !== '/r/apps/cli/lib/bin.js',
    `${posixJoin('C:\\r\\apps\\cli\\src\\bin.ts')} !== /r/apps/cli/lib/bin.js`);
}

// ---------- 2) 该不该用产物的真值表 ----------
{
  const T = 1_700_000_000_000;
  check('2a 产物存在且不比源码旧 → 用产物',
    shouldUseBuiltEntry({ builtExists: true, builtMtime: T, srcNewestMtime: T - 1000 }).use === true);
  check('2b 产物不存在 → 走源码',
    shouldUseBuiltEntry({ builtExists: false, builtMtime: NaN, srcNewestMtime: T }).use === false);
  // ★ 这条是防陈旧的核心：改了源码没重建时必须回退，否则会悄悄跑一份旧 dsh。
  const stale = shouldUseBuiltEntry({ builtExists: true, builtMtime: T, srcNewestMtime: T + 1000 });
  check('2c 源码比产物新（改了没重建）→ 回退源码，并说明原因',
    stale.use === false && /没重建/.test(stale.why), stale.why);
  check('2d 时间戳拿不到时**不**换（宁可慢，也不换成不确定的）',
    shouldUseBuiltEntry({ builtExists: true, builtMtime: NaN, srcNewestMtime: T }).use === false
      && shouldUseBuiltEntry({ builtExists: true, builtMtime: T, srcNewestMtime: NaN }).use === false);
  check('2e 显式强制 source → 即使产物可用也走源码',
    shouldUseBuiltEntry({ builtExists: true, builtMtime: T, srcNewestMtime: T, forced: 'source' }).use === false);
  check('2f 显式强制 built → 产物在就用（给"我就想跑产物"留出口）',
    shouldUseBuiltEntry({ builtExists: true, builtMtime: T, srcNewestMtime: T + 9999, forced: 'built' }).use === true);
  check('2g 强制 built 但产物不存在 → 仍然回退（强制不能凭空造出产物）',
    shouldUseBuiltEntry({ builtExists: false, builtMtime: NaN, srcNewestMtime: T, forced: 'built' }).use === false);
}

// ---------- 3) 启动失败的可读消息（2026-12-13 真实崩溃报告） ----------
// 事故原文：dsh 仓库根 node_modules 被清空 → 每个任务都以 ERR_MODULE_NOT_FOUND 崩溃。
// 作者在「AI 报错历史」里只看到 `node:internal/modules/package_json_reader:301`
// —— 崩溃报告的**首行是源码定位**，不是原因；真正的原因在 `Error [CODE]: …` 那一行。
{
  const stderr = `node:internal/modules/package_json_reader:301
  throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);
  ^

Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-app-boot' imported from C:\\r\\apps\\cli\\lib\\bin.js
    at Object.getPackageJSONURL (node:internal/modules/package_json_reader:301:9)
    at packageResolve (node:internal/modules/esm/resolve:768:81)
`;
  const repoDir = path.join('C:', 'r');
  const msg = harnessFailureMessage(stderr, 1, repoDir);

  check('3a 崩溃报告的源码定位行不得被当成错误消息（事故原文）',
    msg !== 'node:internal/modules/package_json_reader:301' && !/^node:internal\//.test(msg), msg);
  check('3b 消息必须包含真实原因：找不到哪个包',
    /@deepseek-ai\/dsh-app-boot/.test(msg), msg);
  check('3c 依赖缺失必须给出可照抄的修复动作（pnpm install + 仓库目录）',
    /pnpm install/.test(msg) && msg.includes(repoDir), msg);

  // ★ 阴性对照：不是"依赖缺失"的失败，绝不能硬套一句"去装依赖"，
  //   否则真正的模型/插件故障会被一句误导性的安装指引掩盖。
  const plainStderr = 'TypeError: Cannot read properties of undefined (reading \'id\')\n    at run (C:\\r\\harness.js:12:9)\n';
  const plainMsg = harnessFailureMessage(plainStderr, 3, repoDir);
  check('3d [阴性对照] 非依赖缺失的失败原样回显，不出现 pnpm install',
    plainMsg === 'TypeError: Cannot read properties of undefined (reading \'id\')' && !/pnpm install/.test(plainMsg),
    plainMsg);

  // 普通一句人话（无 "Error:" 前缀）行为不变——这条钉住"不要把正常错误也改道"。
  check('3e 普通人话消息原样返回（不回显栈帧、不截断）',
    readableErrorMessage('Cannot connect to the provider: 401 unauthorized', 'fallback')
      === 'Cannot connect to the provider: 401 unauthorized');
  // 只有一行源码定位时退回旧行为（宁可给一句粗糙定位，也不能返回 fallback 把线索清零）。
  check('3f 只剩源码定位行时退回它，不退化成 fallback',
    readableErrorMessage('node:internal/modules/package_json_reader:301', 'fallback')
      === 'node:internal/modules/package_json_reader:301');

  // 2026-12-13 第二起真实故障：dsh 侧存的 DeepSeek Key 被判无效。
  // 写作任务用的是**专用 home**（~/.dsh-novel），与作者以为的 ~/.dsh 不是同一份 key，
  // 所以消息必须点出"哪一份文件"，否则他会去改错地方。
  const authStderr = 'dsh: AUTH: Authentication Fails, Your api key: ****3bce is invalid (request_id: 955db32f)\n';
  const novelHome = path.join('C:', 'Users', 'someone', '.dsh-novel');
  const authMsg = harnessFailureMessage(authStderr, 1, repoDir, novelHome);
  check('3g Key 失效时指出真正存 key 的那份文件（专用 home 的 .credentials.yaml）',
    /AUTH: Authentication Fails/.test(authMsg) && authMsg.includes(path.join(novelHome, '.credentials.yaml'))
      && /DEEPSEEK_API_KEY/.test(authMsg), authMsg);
  check('3h [阴性对照] 非 AUTH 的模型报错不得套用 key 指引',
    !/credentials\.yaml/.test(harnessFailureMessage('Rate limit reached for model\n', 1, repoDir, novelHome)));
  check('3i 依赖缺失与 key 失效是两条不同的指引（互不串味）',
    /pnpm install/.test(harnessFailureMessage(stderr, 1, repoDir, novelHome))
      && !/credentials\.yaml/.test(harnessFailureMessage(stderr, 1, repoDir, novelHome)));

  // 2026-12-24 实测：profile 文件不可写时子进程只把 `node:fs:2483` 当首行，真正原因是
  // `Error: EPERM: operation not permitted, open '...cordis.yml'`。可读错误必须给真正原因，
  // 不能让作者看到一行无动作线索的源码定位。
  const epermStderr = `node:fs:2483
    return binding.writeFileUtf8(
                   ^
Error: EPERM: operation not permitted, open 'C:\\Users\\someone\\.dsh-novel\\profiles\\novel\\cordis.yml'
    at writeFileSync (node:fs:2483:20)
    at prepareProfile (file:///C:/r/profile-boot.js:188:2)
`;
  const epermMsg = harnessFailureMessage(epermStderr, 1, repoDir, novelHome);
  check('3j node:fs 源码定位行不得盖住后面的 EPERM 原因',
    epermMsg.includes('EPERM') && epermMsg.includes('cordis.yml') && epermMsg !== 'node:fs:2483', epermMsg);
}

console.log(`\n=== ${failures.length ? failures.length + ' FAILURES' : 'ALL PASS'} ===  （通过 ${passed} 条）`);
console.log(`
变异锚点（改坏实现应让对应断言变红）：
  · shouldUseBuiltEntry 去掉 "srcNewestMtime > builtMtime" 这条 → 2c 变红（陈旧构建会被静默使用）
  · builtCounterpartOf 把正则放宽成任意 .ts                          → 1d 变红（会去猜一个不存在的路径）
  · readableErrorMessage 退回"取第一个非栈帧行"                        → 3a/3b 变红（崩溃报告又只剩源码定位）
  · harnessFailureMessage 无条件加"去装依赖"                           → 3d 变红（真实故障被误导性指引掩盖）`);
if (failures.length) process.exit(1);
