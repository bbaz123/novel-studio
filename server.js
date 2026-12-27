import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { db, withTransaction, inTransaction, migrationDiagnostics, MIGRATIONS, applyPendingMigrations } from './db.js';
// 附加 schema 的正式入口（与 db.js 启动同一口径）：备份还原的隔离副本与目标库都动态调用，
// 不在这里硬编码 ocb/canon 的列清单——模块后续补列（如 ocb 的 COLUMN_PATCHES）自动跟上。
import { ensureAutopilotSchema } from './ai/one-click-book/autopilot/schema.mjs';
import { ensureCanonSchema } from './ai/canon/schema.mjs';
import { isHarnessAvailable, isHarnessBuilt, runHarnessTaskWithProgress, modelSwitchLoad, harnessRuntimeInfo, setHarnessRepoOverride, looksLikeDshRepo, bootstrapHarnessSettings, dshSettingsPath, readDshCredential, writeDshCredential, buildIsolatedRepairPatch, probeDshRepairHealth, DSH_PROFILE } from './harness.js';
import { readZip } from './zip-reader.mjs';
import * as ImportGuard from './ai/import/guard.mjs';
import { htmlToPlain, plainText, plainTextHead, plainTextTail } from './text-utils.js';
import { notifyChange, getSemanticRecall, getLibraryRecall, libraryEnabled, semanticSearchMerge, semanticEnabled, ovEffectiveEnabled, setAppSetting, getAppSetting, syncWorkFull, removeWorkFromMemory, autoIndexExistingWorks, workDir, flushDebouncedSync, rebuildWorkMemory, replayWorkProjection, listProjectionAudit } from './openviking-sync.js';
import { revalidateRecallPayload } from './ai/openviking/recall-meta.mjs';
import { SHARED_LIBRARY_ROOT, checkLibraryShape } from './ai/library/library-roots.mjs';
import { LIBRARY_RECALL } from './ai/library/library-recall.mjs';
import { LIBRARY_INGEST } from './ai/library/library-doc.mjs';
import { scanLibraryDir, planLibraryImport, LIBRARY_INGEST_VERSION, LIBRARY_IGNORE_DIRS } from './ai/library/library-ingest.mjs';
import * as LibraryStore from './ai/library/store.mjs';
// A/C/D/E 方向驱动检索 + 索引层化（2026-09-29）：
//   · direction.mjs       —— 方向规范化/哈希/缓存键/外部版本串（四条路径的唯一口径）
//   · retrieval-stats.mjs —— 「资料召回次数」与「索引查询次数」分开记账（集成点③）
//   · library-index.mjs   —— D：知识库专用候选索引（词法候选只做发现，不放行）
//   · novel-index/*       —— E：资产索引 + 确定性检索计划（先汇总、后装配，集成点②）
import { normalizeDirection, directionHashOf, normalizeLibraryRecallPhase, normalizeDirectionSource, normalizeRequestId, directionAuditOf, contextCacheKeyOf, contextExternalVersionStringOf } from './ai/direction.mjs';
import { createRetrievalAccumulator, mergeLibraryStats, mergePlanStats, finalizeRetrievalStats } from './ai/retrieval-stats.mjs';
import * as LibraryIndex from './ai/library/library-index.mjs';
import * as NovelIndexStore from './ai/novel-index/store.mjs';
import { planAndExecute as runRetrievalPlan } from './ai/novel-index/plan.mjs';
import { layerContribution, recallHitContribution, omittedRecallContribution, dshContribution, dshBundleRuleEntries, buildContributionRecord, recordContributions, latestContributions, listContributions, findDuplicateLayer } from './ai/context/contributions.mjs';
import { editingRuleCatalog, resolveEditingSelection, editingSelectionToSettings, buildEditingRuleBlock } from './ai/editing/rules.mjs';
import { scanEditing, STORY_SHAPE_RULE_IDS } from './ai/editing/scan.mjs';
// 作者自定义正则的灾难性回溯静态检查（CR-30）与自定义规则的短文本扫描上限。
import { checkRedlineRegexSafety, CUSTOM_REGEX_TEXT_MAX_CHARS } from './ai/editing/regex-safety.mjs';
// AI 味检测与改写复核（2026-12-16）：只做确定性结果的整理与前后对照，不调模型、不写库。
import { buildDetection as buildAiFlavorDetection, compareDetections as compareAiFlavorDetections } from './ai/editing/ai-flavor.mjs';
// 版本化红线目录（T15 / 2026-12-19）：legacy 28 条 + G6 有来源 130 条合并成唯一目录；
// server.js 的种子、listRedlines 来源信息、风格契约渲染、扫描器都从这里取，避免两份清单漂移。
import {
  REDLINE_CATALOG_VERSION, LEGACY_DEFAULT_REDLINES, REDLINE_CATALOG, catalogEntryFor, legacyEntryFor,
  sourceDetailsOf, provenanceOf, isValidFormatPattern, KNOWN_FORMAT_IDS, formatDisplayLabel,
} from './ai/editing/redline-catalog.mjs';
// format 红线的执行器（与 G6 ai-flavor-formats.mjs 同一份实现；扫描与保存校验共用）。
import { runAiFlavorFormat } from './ai/editing/ai-flavor-formats.mjs';
// E03：审稿报告的结构化与**引用核验**（复用 E04 的判定，不另写一套）。
import { structureReviewReport, resolveReviewQuoteBase } from './ai/editing/narrative-review.mjs';
// 2026-10-23：审稿底本指纹（`base_hash` 与修稿快照同算法；另存 sha256 强摘要）。
// 唯一实现放在 review-hash.mjs，服务端与离线断言共用，避免"两份哈希算法漂移"。
import { resolveBaseHash, derivedBaseHash } from './ai/editing/review-hash.mjs';
// E04：叙事诊断的**确定性候选层**（复用 scanEditing 的统计，不复制它的判据）。
import { narrativeCandidateSignals } from './ai/editing/narrative-scan.mjs';
// R09：作者样文 → 结构化文风档案 → 三级作者意图。样文是**数据不是事实**：
// 本模块只写作者样文/档案/意图三张表，绝不写 story_facts / story_events / character_knowledge。
import * as AuthorStyle from './ai/style/store.mjs';
import * as BranchSandbox from './ai/branch/sandbox.mjs';
import * as BranchStore from './ai/branch/store.mjs';
import { STYLE_PROFILE_VERSION, METRIC_NOTES, SAMPLE_LIMITS, INTENT_TIERS, INTENT_PRIORITY, mergeIntents, buildIntentBlock, buildStyleEvidence, buildAuthorIntentLayer, isProfileStale, sampleSetHash } from './ai/style/author-profile.mjs';
import { ovClient, pendingQueueLength, reloadOpenVikingClient, setOpenVikingWorkshopConfig, getOpenVikingWorkshopConfig, openVikingConfigInfo, writeGlobalOpenVikingConfig, resolveOpenVikingConfig, DATA_DIR } from './openviking.js';
import { assemble as assembleContext, totalBudgetOf, GATED_LAYER_IDS, renderOutlinePlotline, renderPlanScopedOutline, buildCharacterArcBlock } from './ai/context/assembler.mjs';
import { LAYERS as CONTEXT_LAYER_SPEC, capOf as contextCapOf, capOfId, entityCapOfId, recallGapReason } from './ai/context/layers.mjs';
// 确定性故事状态内核（novel-writing 插件阶段 · PHASE 1–14）。
// ⚠ 全部为**门控**接入：作品开关（story_state_config.enabled）关闭时，下面用到的
// 每一个函数都不会被调用——未开启的作品在上下文装配、预算与生成路径上与接入前完全一致。
import * as StoryState from './ai/story-state/index.mjs';
// v1.2.2 P1-1：词条不可变版本（世界观的"按哪一版判定"必须可追溯）。
import { createEntryVersioning } from './ai/story-state/entry-versioning.mjs';
// 词条版本化实例：只读写 world_entries / world_entry_versions，不触碰正文与时态状态。
const EntryVersioning = createEntryVersioning({ db });
// v1.2.2 P1-2：道具状态链（每次迁移带本章正文逐字证据；没有证据拒绝登记）。
import { createPropChain } from './ai/story-state/prop-chain.mjs';
const PropChain = createPropChain({ db });
// v1.2.2 P1-3：审稿 deferred → 待确认伏笔候选（纯函数，去重/上限在模块里）。
import { planAutoRegistrations, normalizeForeshadowSummary } from './ai/story-state/foreshadow-autoregister.mjs';
// 作者审批记录（2026-09-27，R02.2）：把"作者同意"变成服务端可校验的执行边界。
import * as Approvals from './ai/story-state/approval.mjs';
import * as ImportRebuild from './ai/import/rebuild.mjs';
// T3：全下游失效 + 隐性因果复核（只分析，不生成正文；见 ai/repair/analyzer.mjs）。
import * as TemporalRepair from './ai/repair/analyzer.mjs';
import * as TemporalRepairRunner from './ai/repair/runner.mjs';
import * as RebuildStore from './ai/import/rebuild-store.mjs';
import { createContextCache } from './ai/context/cache.mjs';
import { sha16, stableStringify } from './ai/story-state/hash.mjs';
import { checkCompression, checkNoInvention, inventionVerdict, mustKeepEntities, partitionByAppearance, agentMemoryUpdateVerdict, needsAgentMemoryGuard, AGENT_GUARD_MARKER } from './ai/memory-compress-guard.mjs';
// S03：时态四用例（保存确认/提案确认/分析/状态查询）的**用例判据**已抽到 server/services/。
// 这一层不碰 HTTP、不 import db.js，也不启动任何东西；路由层只负责把结论写成响应。
import { confirmEvents, confirmProposalGroup, analyzeChapterUseCase, queryStoryState, makeTemporalDeps } from './server/services/temporal-services.mjs';
// S10：模型路由（按作品 + 用途）—— 取代"第一个有 key 的配置"的隐式选择。
import * as ModelBroker from './ai/model-broker/routing.mjs';
// R05（F12-A）：HTTP 响应与请求体读取抽到单一所有者；调用签名保持不变。
import { sendJSON, sendError, readBody, readBodyOrError, MAX_BODY_BYTES } from './ai/http/respond.mjs';
import { drainRequestBody } from './ai/http/respond.mjs';
// P11：严格的正整数/可空解析；LIKE 转义（P15 的转义口径与它同源）。
import { parsePositiveInteger as parsePosInt, likeContainsPattern } from './ai/http/validation.mjs';
// P04：写请求来源校验（Origin 协议+主机+端口 / Host 精确比较），纯函数、可离线单测。
import { checkWriteOrigin, checkTargetHost, isLocalHostname } from './ai/http/origin.mjs';
// NS-025/027：AI 传输共享判据（错误分类决定是否回退、响应结构/正文校验）。
import { classifyProviderError, makeProviderError, extractCompletionContent, hasProviderError } from './ai/http/ai-transport.mjs';
// NS-012：插件通道三态分类（author / agent / invalid）。
import { classifyAgentChannel as classifyAgentChannelPure } from './ai/http/agent-channel.mjs';
// P16：provider 地址的信任边界（纯函数，可离线断言）。
import { validateProviderBaseUrl, assertModelChannelProvider, checkAgentMessages } from './ai/provider-url.mjs';
// 一键成书（方案 P8）：Job 生命周期与产物清单由独立模块持有，这里只做协议入口。
import { handleOneClickBookAPI, ocbRoot } from './ai/one-click-book/http.mjs';
// 一键成书 · AI 模式（autopilot）：向导 / 运行 / SSE / 用量 / 预览 / 导出。
// 与旧离线端点并存；本组依赖全部用注入方式复用现有 callAIStream / buildNovelContext 等原语。
import * as OcbCore from './ai/one-click-book/core.mjs';
// 导出写出器：只按作者选择的格式构建。**不要**为了省事一上来就调 exportAllFormats——
// 它会无条件尝试 PDF（本机没装 Edge 时会卡在进程探测上），而"没选 PDF"时那一步本来就不该发生。
import { buildDocx as ocbBuildDocx } from './ai/one-click-book/export/docx.mjs';
import { buildEpub as ocbBuildEpub } from './ai/one-click-book/export/epub.mjs';
import { buildPrintHtml as ocbBuildPrintHtml, renderPdf as ocbRenderPdf, isPdfUnavailableError as ocbIsPdfUnavailableError } from './ai/one-click-book/export/pdf.mjs';
// TXT 成书走导出总入口的同一章题规则（F016）：章题独占一行、正文开头重复章题只去一行，
// 不再无条件拼 `第 N 章 ${title}`（题名本身是“第 N 章”时会叠成“第 N 章 第 N 章”）。
import { buildTxtBook as ocbBuildTxtBook } from './ai/one-click-book/export/index.mjs';
import { AutopilotStore as OcbAutopilotStore } from './ai/one-click-book/autopilot/store.mjs';
import {
  createAutopilotService as createOcbAutopilotService,
  // 一键成书的单次费用上限：三层优先级（设置页注入 → 环境变量 → 默认 2 元）的注入点在本文件，
  // 因为只有这里能读 app_settings。wizard.mjs 刻意不 import db（保持纯函数、可离线断言）；
  // 注入函数经 service.mjs 转发，避免新增一条 server.js → wizard.mjs 的生产依赖边。
  setBudgetCapCny, budgetCapInfo, BUDGET_CAP_SOURCE_LABEL, HARD_CAP_CNY,
} from './ai/one-click-book/autopilot/service.mjs';
// anti-drift：把"必须送达的约束"与"正文/状态同事务提交"接进真实调用链。
// 这些模块都是纯函数，不碰数据库；SQL 与事务仍由本文件里的既有原语提供。
import { buildMandatoryItems, buildMandatoryBlock, mandatoryDeliveryProblems, MANDATORY_BLOCK_MAX_CHARS } from './ai/context/mandatory.mjs';
// 提交端的门禁复核（结构判据）；质检报告的"严格 judge"在浏览器侧用同一份规则的
// public/quality-strict.js（无构建步骤，不能 ESM import），两边由离线用例对拍防漂移。
import { assertCommitGate, styleExceptionCovers } from './ai/quality/strict-report.mjs';
import { commitChapterAtomically } from './ai/one-click-book/autopilot/commit.mjs';
// Phase 2（P0-1 接线）：事实账本持久化（M3 冻结接口：同步 DB API；commit 事务内 replace，上下文/引擎读取 load）。
import { loadLedgerEntries, replaceLedgerEntries } from './ai/one-click-book/autopilot/fact-ledger-store.mjs';
// 状态提案限额常量的单一来源（T2 起由 engine.mjs 导出）：宿主端校验与引擎解析必须用同一个数字，
// 否则会出现「解析放行、宿主静默裁剪」的漂移（旧宿主 slice 8 / 500 / 300 / 4000 的根因）。
import {
  STATE_PROPOSAL_MAX_EVENTS_CAP,
  STATE_PROPOSAL_MAX_MEMORY_CHARS,
  STATE_PROPOSAL_MAX_SUMMARY_CHARS,
  STATE_PROPOSAL_MAX_NOTE_CHARS,
} from './ai/one-click-book/autopilot/engine.mjs';
// R01：真实 SDK 子进程通道（默认关闭；未设 NOVELSTUDIO_SDK_ROUTE 时行为与改造前逐字一致）。
import { runSdkAnalysis, routeShapeFor } from './ai/runtime/sdk-route.mjs';
import { recordIntent as recordAnalysisIntent } from './ai/jobs/queue-store.mjs';
import { createDispatcher, reconcileOnStart } from './ai/jobs/dispatcher.mjs';
// P12：投影 outbox 的租约/认领/排空判据（可离线单测）。
import { createProjectionOutbox, drainUntilIdle } from './server/services/projection-outbox.mjs';
import { buildCompressionPrompt } from './ai/memory-compress-prompt.mjs';
import { editDistance } from './ai/edit-distance.mjs';
// 题材边界与设定变更集（2026-12-19，G1）：题材契约（唯一内容硬门禁）/ 变更项校验 / 变更集存储。
// 题材边界只能由作者设置；AI 在题材内的设定修改走 change set 通道（adopt / OCB commit 同事务应用）。
import { normalizeGenreInput, resolveWorkContract } from './ai/genre/contract.mjs';
import { createCanonStore } from './ai/canon/store.mjs';
import { normalizeChanges as normalizeCanonChanges, normalizeDecisions as normalizeCanonDecisions, buildChangesBlock, adaptAiCanonChanges, suggestWorldEntryKeywords, normalizeCharacterName, characterNameBase, characterNameQuotedAliases } from './ai/canon/changes.mjs';
// 2026-09-22 报告 · 第 1 步：审稿前的**零 token 确定性连续性预检**。
// 检查项与阈值立场写在 ai/continuity-guard.mjs 的文件头；这里只做接线与存储。
import { findingKey, computePlotlineHealth, resolvePlotlineStallThreshold } from './ai/continuity-guard.mjs';
import { computeContinuityGuard, CONTINUITY_EXEMPTIONS_PREFIX, CONTINUITY_THRESHOLDS_PREFIX } from './ai/continuity-guard-source.mjs';
// M13 试点：本轮新增的剧情线/人物弧端点抽出的独立路由模块（见 server/routes/plotline-routes.mjs）。
import { createPlotlineRoutes } from './server/routes/plotline-routes.mjs';
import { createOutlineBindingRoutes } from './server/routes/outline-binding-routes.mjs';
import { MODELS, EFFORTS, resolveModel, normalizeModel, normalizeEffort, effortForTier, LONG_AI_TIMEOUT_MS, policySnapshot } from './ai/policy.mjs';
import { writingPolicyPayload } from './ai/writing/compile.mjs';
// 审稿契约 v3（review.v3）：issue/finding 的**唯一稳定身份**。服务端与浏览器加载同一份实现
// （浏览器侧是 /review-contract.js 别名到本文件；见 serveStatic 的 REVIEW_CONTRACT_ALIAS）。
import * as ReviewContract from './ai/editing/review-contract.mjs';
// 质量审计（dsh-novel-quality-auditor）：独立路由模块，自带 token 通道与体积上限。
import { handleQualityAuditRoutes } from './ai/quality-auditor/routes.mjs';
import { recoverInterruptedRuns } from './ai/quality-auditor/store.mjs';
import { auditPluginStatus, ensureAuditPluginInstalled, missingAuditDependencies, activeProfileName as auditProfileName } from './ai/quality-auditor/provision.mjs';
import { log, initLogger, timed, timedAsync, queryLogs, clearLogs, flushLogs, readableErrorMessage, redactText, sanitizeLogContext, SLOW_REQUEST_MS, REMOTE_LAYERS } from './logger.js';
import {
  traceRequest, traceFn, traceEvent, traceAI, bumpTool, prepareTraced,
  startTracing, stopTracing, pingTracing, checkStaleTracing, traceState, traceNow, traceClockDomain,
  beginOperation, finishOperation, attachClientNodes, sweepIdleOperations,
  listOperations, getOperation, listToolCalls, sessionSummary,
  subscribeStream, listSessions, readSession, purgeSessions,
  flushTraceFile, traceConfigInfo, DEBUG_DIR,
  // S04：后台分析要接回"登记意图那一刻"的追踪上下文（等价于旧 setTimeout 的 ALS 继承）。
  currentTraceStore, runWithTraceStore,
} from './debug-trace.js';
// NS-007 残余：跨整库还原的进程内代次围栏（后台异步/延时任务在还原提交后不得再写库）。
import {
  activeTaskGeneration, assertRestoreGenerationCurrent, beginRestoreGeneration, currentRestoreGeneration,
  fenceDatabase, isRestoreFencedError, isRestoreGenerationCurrent, runInRestoreGeneration,
} from './ai/story-state/temporal/restore-fence.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
// 端口校验（P07，2026-10-18）：只接受 1–65535 的整数，非法值**明确报错退出**，不静默回退。
// 旧行为 `Number(env) || 3737` 会把 PORT='abc' 悄悄变成 3737，而下发给 dsh 子进程的
// NOVELSTUDIO_BASE_URL 仍按原字符串拼——两边指向不同实例，排查成本极高。
const PORT = (() => {
  const raw = process.env.PORT;
  if (raw === undefined || String(raw).trim() === '') return 3737;
  const text = String(raw).trim();
  if (!/^[0-9]+$/.test(text)) {
    console.error(`[Novel Studio] 非法端口 PORT=${raw}：必须是 1–65535 的整数。`);
    process.exit(1);
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`[Novel Studio] 非法端口 PORT=${raw}：必须是 1–65535 的整数。`);
    process.exit(1);
  }
  return n;
})();

// ── 修稿质量闭环（v1.2.1 P0-7/P0-9）──────────────────────────────────────────
// 三种模式：
//   off         —— 关闭新路径：不接收回执、状态接口如实返回 enabled:'off'
//   diagnostics —— 默认：允许回执与只读状态查询，但**不开放**自动二次复修
//   full        —— 允许自动二次复修（仍需作者一次性写回审批，本端点不碰正文）
// 为什么默认不是 full：自动多轮复修会产生真实费用，且"修不修得动"需要作者在场判断；
// 先把"每条问题到底怎么了"变成可读的事实，再决定是否让它自动跑。
const REVISION_CLOSURE_MODE = (() => {
  const raw = String(process.env.NOVELSTUDIO_REVISION_CLOSURE || '').trim().toLowerCase();
  return ['off', 'diagnostics', 'full'].includes(raw) ? raw : 'diagnostics';
})();
// 回执只是元数据，但仍要有上限：避免把整章正文/日志塞进选择记录。
const MAX_CLOSURE_JSON = 64 * 1024;

// P07：健康（进程活着）/ 就绪（可提供完整服务）分离。未就绪时写请求一律 503，
// 避免"看起来在运行"的半初始化服务把数据写进未迁移的库。
const readinessState = {  ready: false,
  reason: 'initializing',
  started_at: new Date().toISOString(),
  checks: { database: false, dispatcher: false, projections: false },
};
let serviceReady = false;
function readinessChecks() {
  let diag = { failures: [{ id: 'db', message: '迁移状态不可读' }], applied: 0 };
  try { diag = migrationDiagnostics(); } catch (_) { /* 保持不可读即未就绪 */ }
  return {
    database: { ok: diag.failures.length === 0, migrations_applied: diag.applied, failures: diag.failures },
    dispatcher: { ok: readinessState.checks.dispatcher === true },
    projections: { ok: readinessState.checks.projections === true },
  };
}
function markServiceReady() {
  const diag = migrationDiagnostics();
  if (diag.failures.length) {
    throw new Error(`迁移未完成（${diag.failures.map((f) => f.id).join(', ')}），拒绝进入可写状态`);
  }
  readinessState.checks = { database: true, dispatcher: true, projections: true };
  readinessState.ready = true;
  readinessState.reason = '';
  serviceReady = true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json'
};


// ── 整库备份 / 还原（P1-01）───────────────────────────────────────────────
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
function sha256File(file) {
  const h = createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}
function createDatabaseBackup(label = 'manual') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const safe = String(label || 'manual').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'manual';
  const target = path.join(BACKUP_DIR, `novel-${safe}-${Date.now()}-${randomBytes(6).toString('hex')}.db`);
  const escaped = target.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  const check = validateSqliteFile(target);
  if (!check.ok) { try { fs.unlinkSync(target); } catch (_) {} throw new Error(`备份完整性校验失败：${check.error}`); }
  const stat = fs.statSync(target);
  return { path: target, size: stat.size, sha256: sha256File(target), integrity: 'ok', created_at: new Date().toISOString() };
}
function validateSqliteFile(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, error: '备份文件不存在' };
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size < 100) return { ok: false, error: '备份文件大小异常' };
  // 以独立只读进程校验，避免把待恢复库附加进当前连接污染工作事务。
  try {
    const probe = new DatabaseSync(file, { readOnly: true });
    const row = probe.prepare('PRAGMA quick_check').get();
    probe.close();
    return String(row?.quick_check || '').toLowerCase() === 'ok' ? { ok: true, size: stat.size, sha256: sha256File(file) } : { ok: false, error: 'quick_check 未通过' };
  } catch (e) { return { ok: false, error: `备份不是可用 SQLite 数据库：${e.message}` }; }
}
// 备份结构里在 v1.3.2 之后才「整表追加」的表：旧版备份没有它们是正常的（还原后为空表）；
// 其余当前表一旦缺席即判结构损坏——版本识别只认迁移账本，不凭「缺了哪列」去猜。
const RESTORE_ADDITIVE_TABLES = new Set(['setting_change_sets', 'setting_change_items', 'setting_feedback', 'ocb_fact_ledger']);

// 关键同书关系：外键只保证对象存在，不保证归属同一作品。备份校验与还原后复核共用这张表。
const RESTORE_SAME_WORK_REFS = [
  ['chapters', 'volume_id', 'volumes'],
  ['chapters', 'plotline_id', 'plotlines'],
  ['chapters', 'parent_id', 'chapters'],
  ['plotline_characters', 'plotline_id', 'plotlines'],
  ['plotline_characters', 'character_id', 'characters'],
  ['character_relations', 'from_character_id', 'characters'],
  ['character_relations', 'to_character_id', 'characters'],
  ['terms', 'category_id', 'categories'],
  ['chapter_blueprints', 'chapter_id', 'chapters'],
  ['world_entry_versions', 'entry_id', 'world_entries'],
  ['story_events', 'chapter_id', 'chapters'],
  ['plotline_events', 'plotline_id', 'plotlines'],
  ['plotline_events', 'event_id', 'story_events'],
  ['character_arcs', 'character_id', 'characters'],
  ['character_arcs', 'chapter_id', 'chapters'],
  ['character_arcs', 'evidence_event_id', 'story_events'],
  ['story_state_events', 'chapter_id', 'chapters'],
  ['story_chapter_revisions', 'chapter_id', 'chapters'],
  ['story_chapter_bindings', 'chapter_id', 'chapters'],
  ['chapter_contracts', 'chapter_id', 'chapters'],
  ['story_analysis_tasks', 'chapter_id', 'chapters'],
  ['story_repair_runs', 'root_chapter_id', 'chapters'],
  ['story_repair_steps', 'chapter_id', 'chapters'],
  ['chapter_reviews', 'chapter_id', 'chapters'],
  ['revision_selections', 'chapter_id', 'chapters'],
  ['story_timeline_entries', 'chapter_id', 'chapters'],
  ['story_facts', 'chapter_id', 'chapters'],
  ['story_state_proposals', 'chapter_id', 'chapters'],
  ['story_snapshots', 'chapter_id', 'chapters'],
  ['story_validations', 'chapter_id', 'chapters'],
  ['chapter_state_snapshots', 'chapter_id', 'chapters'],
  ['story_prop_states', 'chapter_id', 'chapters'],
  ['setting_change_sets', 'chapter_id', 'chapters'],
  ['setting_change_items', 'change_set_id', 'setting_change_sets'],
];

function tableColumnsOf(conn, table) {
  return conn.prepare(`PRAGMA table_info("${String(table).replace(/"/g, '""')}")`).all().map((c) => String(c.name));
}

/** 关键同书关系 + 章节父子环检查（只读；返回问题描述数组，空数组 = 通过）。 */
function collectCrossWorkProblems(conn) {
  const problems = [];
  const tables = new Set(conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)));
  const colCache = new Map();
  const colsOf = (table) => {
    if (!colCache.has(table)) colCache.set(table, tables.has(table) ? tableColumnsOf(conn, table) : []);
    return colCache.get(table);
  };
  for (const [child, fkCol, parent] of RESTORE_SAME_WORK_REFS) {
    if (!colsOf(child).includes(fkCol) || !colsOf(child).includes('work_id')) continue;
    if (!colsOf(parent).includes('work_id') || !colsOf(parent).includes('id')) continue;
    try {
      const qf = `"${fkCol}"`;
      const rows = conn.prepare(`SELECT c.rowid AS rid, c."work_id" AS cw, c.${qf} AS fk FROM "${child}" c JOIN "${parent}" p ON p.id = c.${qf} WHERE c.${qf} IS NOT NULL AND (c."work_id" IS NULL OR p."work_id" IS NULL OR c."work_id" <> p."work_id") LIMIT 5`).all();
      for (const r of rows) problems.push(`${child}.${fkCol} 跨作品/归属不一致（rowid ${r.rid}：work_id=${r.cw}，引用 ${parent}#${r.fk}）`);
    } catch (e) { problems.push(`${child}.${fkCol} 同书校验无法完成：${e.message}`); }
  }
  if (colsOf('chapters').includes('parent_id')) {
    try {
      const rows = conn.prepare('SELECT id, parent_id FROM chapters').all();
      const parentOf = new Map(rows.map((r) => [Number(r.id), r.parent_id == null ? null : Number(r.parent_id)]));
      const state = new Map(); // 1 = 在当前上溯路径里，2 = 已确认无环
      for (const id of parentOf.keys()) {
        if (state.get(id) === 2) continue;
        const path = [];
        let cur = id;
        while (cur !== null && parentOf.has(cur)) {
          if (state.get(cur) === 1) { problems.push(`章节父子关系存在循环（chapter #${cur}）`); break; }
          if (state.get(cur) === 2) break;
          state.set(cur, 1); path.push(cur);
          cur = parentOf.get(cur);
        }
        for (const p of path) state.set(p, 2);
      }
    } catch (e) { problems.push(`章节父子环检查无法完成：${e.message}`); }
  }
  return problems;
}

/**
 * 还原前在「隔离副本」上完成版本识别、正式迁移与结构/外键/同书校验。
 * 原备份只读不动；副本仅在成功时删除，失败时保留供排障（路径挂在错误上）。
 */
function prepareRestoreSource(file) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const staging = path.join(BACKUP_DIR, `.restore-staging-${Date.now()}-${randomBytes(6).toString('hex')}.db`);
  fs.copyFileSync(file, staging);
  const fail = (msg) => { const e = new Error(msg); e.restore_staging = staging; throw e; };
  let probe = null;
  try {
    probe = new DatabaseSync(staging);
    // 1) 版本识别只认迁移账本（schema_migrations）：不看「缺了哪列」猜版本。
    const ledgerExists = !!probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    if (!ledgerExists) fail('备份缺少 schema_migrations 迁移账本，无法识别数据库版本（已拒绝还原）');
    const appliedRows = probe.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((r) => String(r.id));
    const knownIds = MIGRATIONS.map((_, i) => `m${String(i + 1).padStart(3, '0')}`);
    const knownSet = new Set(knownIds);
    const unknown = appliedRows.filter((id) => !knownSet.has(id));
    if (unknown.length) fail(`备份来自不受支持的数据库版本（迁移账本含当前版本不认识的记录：${unknown.slice(0, 3).join('、')}），已拒绝还原`);
    for (let i = 0; i < appliedRows.length; i += 1) {
      if (appliedRows[i] !== knownIds[i]) fail(`备份迁移账本不连续（缺少 ${knownIds[i] || '?'} 却已有 ${appliedRows[i]}），无法确认备份版本，已拒绝还原`);
    }
    if (appliedRows.length > knownIds.length) fail('备份迁移账本超出当前版本支持范围，已拒绝还原');
    const pending = knownIds.length - appliedRows.length;
    if (pending > 0) {
      const failures = applyPendingMigrations(probe);
      if (failures.length) fail(`备份结构迁移失败（${failures.map((f) => `${f.id}：${f.message}`).join('；')}），已拒绝还原`);
    }
    // 1b) 复用模块自身的附加 schema 迁移（ocb 的建表/补列 COLUMN_PATCHES、canon 建表）：
    // 旧备份缺的是这些「模块后来补的列」时在这里幂等补齐，而不是靠白名单放行缺列。
    // 非模块补丁列的真正缺失（如 works.description、ocb_runs.status）仍会在下一步结构校验被拒。
    try {
      ensureAutopilotSchema(probe);
      ensureCanonSchema(probe);
    } catch (e) {
      fail(`备份附加 schema 迁移失败（${e.message}），已拒绝还原`);
    }
    // 2) 迁移后复核物理完整性
    const qc = probe.prepare('PRAGMA quick_check').get();
    if (String(qc?.quick_check || '').toLowerCase() !== 'ok') fail('备份 quick_check 未通过');
    // 3) 结构校验：当前库每张表、每一列都必须能在（迁移后的）备份里找到；
    //    只有「当前版本新增的整表」（RESTORE_ADDITIVE_TABLES）允许在旧备份中缺席。
    const tableQuery = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'library_index_fts' AND name NOT LIKE 'library_index_fts_%'";
    const targetTables = db.prepare(tableQuery).all().map((r) => String(r.name));
    const srcTables = new Set(probe.prepare(tableQuery).all().map((r) => String(r.name)));
    for (const table of targetTables) {
      if (!srcTables.has(table)) {
        if (RESTORE_ADDITIVE_TABLES.has(table)) continue;
        fail(`备份缺少数据表 ${table}（结构损坏或不受支持的版本），已拒绝还原`);
      }
      const srcCols = new Set(tableColumnsOf(probe, table));
      const missing = tableColumnsOf(db, table).filter((c) => !srcCols.has(c));
      if (missing.length) fail(`备份结构缺少列 ${table}.${missing.slice(0, 3).join('、')}（结构损坏或不受支持的版本），已拒绝还原`);
    }
    // 4) 外键 + 关键同书关系（提交前在只读语义的源副本上先验）
    const fkRows = probe.prepare('PRAGMA foreign_key_check').all();
    if (fkRows.length) {
      const sample = fkRows.slice(0, 3).map((r) => `${r.table || ''}#${r.rowid ?? ''}→${r.parent || ''}`).join('、');
      fail(`备份外键校验失败（${fkRows.length} 条异常：${sample}），已拒绝还原`);
    }
    const cross = collectCrossWorkProblems(probe);
    if (cross.length) fail(`备份跨作品/归属关系异常（${cross.slice(0, 3).join('；')}），已拒绝还原`);
    return { staging, migrations_applied: pending, from_migrations: appliedRows.length };
  } catch (e) {
    if (e && e.restore_staging) throw e;
    const err = new Error(e?.message || String(e));
    err.restore_staging = staging;
    throw err;
  } finally {
    try { probe?.close(); } catch (_) {}
  }
}

function restoreDatabaseFrom(file) {
  if (inTransaction()) throw new Error('当前有未结事务，无法还原');
  const checked = validateSqliteFile(file);
  if (!checked.ok) throw new Error(checked.error);
  // 目标库补齐模块自增 schema（与启动同一口径、幂等）：保证随后读取的「目标列集合」
  // 包含 ocb/canon 最新列，新表的空数据也随下面的逐表替换保持 schema 完整。
  try {
    ensureAutopilotSchema(db);
    ensureCanonSchema(db);
  } catch (e) {
    throw new Error(`目标库附加 schema 准备失败（当前库未替换）：${e.message}`);
  }
  const prepared = prepareRestoreSource(file);
  const staging = prepared.staging;
  const escaped = String(staging).replace(/'/g, "''");
  let fkWasOn = true;
  try { fkWasOn = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1; } catch (_) { fkWasOn = true; }
  // FTS5 的 shadow tables（*_data、*_idx 等）由虚拟表自己维护，不能直接 DELETE/INSERT；
  // 业务表逐表替换，全文索引的 tokens 从备份的 library_index_fts 还原（不能沿用还原前的旧索引）。
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'library_index_fts' AND name NOT LIKE 'library_index_fts_%'").all().map((r) => String(r.name));
  let safety;
  try {
    safety = createDatabaseBackup('pre-restore');
  } catch (e) {
    try { fs.rmSync(staging, { force: true }); } catch (_) {}
    throw new Error(`还原前安全副本创建失败（当前库未替换）：${e.message}`);
  }
  let attached = false;
  let stateSynced = false;
  const resyncMemoryFromDb = () => {
    try { contextCache.invalidateAll(); } catch (_) {}
    try { applyOcbBudgetCap(); } catch (_) {}
  };
  // NS-007 残余：目标表替换前递增还原代次；旧代次后台任务在写库检查处失效并放弃。
  // 失败时 rollback() 把代次恢复为旧值，旧任务与当前状态保持一致（还原失败不影响旧代次）。
  const restoreFence = beginRestoreGeneration();
  let fenceCommitted = false;
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec(`ATTACH DATABASE '${escaped}' AS restore_src;`);
    attached = true;
    withTx(() => {
      const srcTables = new Set(db.prepare("SELECT name FROM restore_src.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'library_index_fts' AND name NOT LIKE 'library_index_fts_%'").all().map((r) => String(r.name)));
      for (const table of tables) {
        const q = `"${String(table).replace(/"/g, '""')}"`;
        db.exec(`DELETE FROM ${q};`);
        if (!srcTables.has(table)) continue; // 旧版备份没有的新增表：清空后保留当前 schema
        const cols = tableColumnsOf(db, table);
        if (!cols.length) continue;
        const list = cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',');
        db.exec(`INSERT INTO ${q} (${list}) SELECT ${list} FROM restore_src.${q};`);
      }
      // 全文索引与主索引表同属备份内容：跟随备份一起替换；
      // 备份没有 FTS 表时用还原后的 library_index 行重建 tokens（口径与 library-index.mjs 相同）。
      const ftsTarget = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'library_index_fts'").get();
      if (ftsTarget) {
        db.exec('DELETE FROM library_index_fts');
        const ftsSource = !!db.prepare("SELECT 1 FROM restore_src.sqlite_master WHERE name = 'library_index_fts'").get();
        if (ftsSource) {
          db.exec('INSERT INTO library_index_fts (tokens, doc_id) SELECT tokens, doc_id FROM restore_src.library_index_fts');
        } else {
          const ins = db.prepare('INSERT INTO library_index_fts (tokens, doc_id) VALUES (?, ?)');
          const rows = db.prepare('SELECT doc_id, title, summary, keywords, head_text FROM library_index').all();
          for (const r of rows) {
            const tokens = [...new Set(LibraryIndex.tokenizeForIndex([r.title, r.summary, r.keywords, r.head_text].join('\n')))].slice(0, LibraryIndex.LIBRARY_INDEX.ftsMaxTokens);
            ins.run(tokens.join(' '), Number(r.doc_id));
          }
        }
      }
      // PRAGMA foreign_keys 重新开启不会追溯检查既有行：提交前必须主动复查。
      const fkRows = db.prepare('PRAGMA foreign_key_check').all();
      if (fkRows.length) throw new Error(`目标库外键校验失败（${fkRows.length} 条异常）`);
      const cross = collectCrossWorkProblems(db);
      if (cross.length) throw new Error(`目标库跨作品/归属关系异常（${cross.slice(0, 3).join('；')}）`);
      // 上下文缓存 / 一键成书预算注入随数据替换一起重建（NS-007）。放在事务里：
      // 同步失败则回滚数据；提交失败时 catch 按旧库重新同步，不留下半套内存状态。
      contextCache.invalidateAll();
      applyOcbBudgetCap();
      stateSynced = true;
    });
    restoreFence.commit();
    fenceCommitted = true;
    try {
      db.exec('DETACH DATABASE restore_src;');
      attached = false;
    } catch (e) {
      // 数据事务已经提交，分离校验库失败不能把还原误报成"未替换"（也不得回滚代次）。
      log({ level: 'warn', layer: 'server', kind: 'restore_detach_failed', message: `还原后分离校验库失败：${e.message}` });
    }
  } catch (e) {
    if (!fenceCommitted) restoreFence.rollback();
    if (attached) { try { db.exec('DETACH DATABASE restore_src;'); } catch (_) {} }
    if (stateSynced) resyncMemoryFromDb();
    throw new Error(`还原失败（当前库未替换）：${e.message}`);
  } finally {
    try { db.exec(`PRAGMA foreign_keys = ${fkWasOn ? 'ON' : 'OFF'};`); } catch (_) {}
  }
  // 还原成功：清掉旧代次的定时器/内存运行态、重置 outbox/队列遗留 running 任务，再放行新代次。
  try { resetRuntimeAfterRestore(); } catch (e) {
    log({ level: 'warn', layer: 'server', kind: 'restore_runtime_reset_failed', message: `还原后后台状态清理失败：${e.message}` });
  }
  try { fs.rmSync(staging, { force: true }); } catch (_) {}
  return { ok: true, restored_from: file, safety_backup: safety, integrity: 'ok', size: checked.size, sha256: checked.sha256, migrations_applied: prepared.migrations_applied };
}

// ── 模型侧写入的审批边界（2026-09-27，R02.2）──────────────────────────────────
// 通道区分不使用任何客户端自报的"我已获授权"布尔（那没有效力），而是看**请求来源通道**：
//   · 作者界面（浏览器同源）→ 不带 X-Novel-Agent 标记 → 按既有语义放行（作者本人就是授权）；
//   · dsh 插件工具（模型侧）→ 带 `X-Novel-Agent: 1` → 写入必须引用一条作者创建的、仍有效的审批。
// 审批的创建端点反过来**拒绝**带该标记的请求，模型无法给自己发审批。
const AGENT_HEADER = 'x-novel-agent';
const AGENT_CAPABILITY_HEADER = 'x-novel-agent-token';
// 每个宿主进程独立的能力令牌：模型子进程由宿主注入，不能仅靠固定布尔头声明身份。
const AGENT_CAPABILITY_TOKEN = randomBytes(32).toString('hex');
process.env.NOVELSTUDIO_AGENT_TOKEN = AGENT_CAPABILITY_TOKEN;
// 保留旧插件兼容：固定头仍可将请求归入“模型通道”，但宿主发起的正式插件请求同时带随机令牌。
// 新代码不得把固定头当作“已获授权”；审批仍是所有模型写入的第二道门。
// 固定布尔头默认不再构成模型身份；仅为旧版离线 fixture 显式打开兼容开关。
// 正式宿主/插件路径必须使用随机 capability token。
const ALLOW_LEGACY_AGENT_HEADER = process.env.NOVELSTUDIO_ALLOW_LEGACY_AGENT_HEADER === '1';

/**
 * 插件/模型通道的三态身份分类（NS-012）：
 *   author  —— 未声明任何插件身份头 → 普通作者请求，走既有作者分支；
 *   agent   —— 能力令牌校验通过（或显式开启的旧夹具开关下 `X-Novel-Agent: 1`）；
 *   invalid —— 声明了插件身份但令牌缺失/错误/过期 → 必须直接拒绝，绝不落入作者分支。
 */
function classifyAgentChannel(req) {
  return classifyAgentChannelPure(req, {
    capabilityToken: AGENT_CAPABILITY_TOKEN,
    allowLegacy: ALLOW_LEGACY_AGENT_HEADER,
  });
}
function isAgentRequest(req) {
  return classifyAgentChannel(req).channel === 'agent';
}

// 宿主级配置/进程控制没有“模型提案”语义，必须是作者通道；未知/模型通道一律拒绝。
// 统一入口供所有宿主副作用路由复用，避免只给少数端点打补丁。
function requireAuthorChannel(req, label = '该操作') {
  const channel = classifyAgentChannel(req);
  if (channel.channel === 'invalid') return { ok: false, status: channel.status || 403, message: channel.message, code: channel.code };
  if (channel.channel === 'agent') return { ok: false, status: 403, message: `${label}只能由作者通道执行` };
  return { ok: true };
}

/**
 * 模型侧写入的统一前置：要求 approval_id 且校验/消费必须发生在调用方的事务里。
 * @returns {{ok:true, approval:object}|{ok:false, status:number, message:string}}
 */
function guardAgentWrite(req, { op, workId, chapterId = null, baselineHash = '', binding = {}, approvalId = '', consume = true }) {
  const channel = classifyAgentChannel(req);
  if (channel.channel === 'invalid') return { ok: false, status: channel.status || 403, message: channel.message };
  if (channel.channel === 'author') return { ok: true, approval: null, author: true };
  const id = String(approvalId || '').trim();
  if (!id) {
    return {
      ok: false, status: 403,
      message: `模型侧写入需要作者审批：请作者在工坊界面确认后生成一次性审批（op=${op}），再带 approval_id 重试。模型不能自行创建审批。`,
    };
  }
  const verdict = consume
    ? Approvals.consumeApproval(id, { op, workId, chapterId, baselineHash, binding, by: 'agent' })
    : (() => {
        const row = Approvals.getApproval(id);
        if (!row) return { ok: false, code: 'not_found', reason: '审批记录不存在' };
        if (row.status === 'active' && String(row.expires_at) <= new Date().toISOString()) {
          // 过期标记必须**提交**：这里在调用方事务之外（guard 先于 withTx/applyProposal 执行），
          // 否则"消费失败 → 事务回滚"会把 expired 状态字一起回滚，作者界面永远看到 active。
          Approvals.expireStaleApprovals();
          return { ok: false, code: 'expired', reason: `审批已于 ${row.expires_at} 过期，请作者重新确认` };
        }
        if (row.status !== 'active') return { ok: false, code: row.status, reason: `审批状态为 ${row.status}` };
        if (Number(row.work_id) !== Number(workId)) return { ok: false, code: 'work_mismatch', reason: '审批属于另一部作品' };
        if (String(row.op) !== String(op)) return { ok: false, code: 'op_mismatch', reason: `审批用于 ${row.op}` };
        // 绑定预检：换章 / 越界提案 / 换快照在**开工之前**就拒绝（原来只查 status/work/op，
        // 绑定不符要等事务内消费时才炸，接口按"逐项结果"返回 200，调用方容易误读成成功）。
        let want = {};
        try { want = JSON.parse(row.binding_json || '{}'); } catch { want = {}; }
        const problem = Approvals.checkBinding(String(row.op), want, binding || {});
        if (problem) return { ok: false, code: 'binding_mismatch', reason: problem };
        return { ok: true, approval: row };
      })();
  if (!verdict.ok) return { ok: false, status: 403, message: `审批校验未通过（${verdict.code}）：${verdict.reason}` };
  return { ok: true, approval: verdict.approval };
}

// 宿主侧事务包装（R03 的原子采纳与 R02.2 的"消费与写入同生共死"共用）。
// 实现放在 db.js：故事状态内核（store.mjs）也要用同一个深度裁决，嵌套用 SAVEPOINT。
function withTx(fn) {
  return withTransaction(fn);
}

// ---------- 投影 outbox（R03）────────────────────────────────────────────
// 「正文/状态提交」与「事务外副作用（OpenViking 同步 / Embedding）」之间的持久化边界：
// 记录与正文写在**同一个 SQLite 事务**里；提交后才由 worker 执行外部调用。进程若在
// commit 与投影之间崩溃，重启只凭 projection_outbox 就能恢复——而不是"提交后再 enqueue 一次"。
function enqueueProjectionInTx(workId, { chapterId = null, kind = 'ov_work_sync', payload = {}, dedupKey = '' } = {}) {
  const info = prepare(`INSERT OR IGNORE INTO projection_outbox (work_id, chapter_id, kind, dedup_key, payload_json) VALUES (?, ?, ?, ?, ?)`)
    .run(Number(workId) || 0, chapterId ? Number(chapterId) : null, String(kind || ''), String(dedupKey || ''), JSON.stringify(payload || {}));
  let id = Number(info.lastInsertRowid) || 0;
  if (Number(info.changes) !== 1 && dedupKey) {
    id = Number(prepare('SELECT id FROM projection_outbox WHERE dedup_key = ?').get(String(dedupKey))?.id) || 0;
  }
  return { id, created: Number(info.changes) === 1 };
}

function projectionRowPublic(r) {
  if (!r) return null;
  let payload = {};
  try { payload = JSON.parse(r.payload_json || '{}'); } catch (_) { payload = {}; }
  return {
    id: r.id, work_id: r.work_id, chapter_id: r.chapter_id, kind: r.kind,
    status: r.status, attempts: r.attempts, last_error: r.last_error,
    payload, created_at: r.created_at, updated_at: r.updated_at,
  };
}

function listProjections({ workId = 0, status = '', limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (workId) { where.push('work_id = ?'); args.push(Number(workId)); }
  if (status) { where.push('status = ?'); args.push(String(status)); }
  const rows = prepare(`SELECT * FROM projection_outbox ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`)
    .all(...args, Math.min(200, Math.max(1, Number(limit) || 50)));
  return rows.map(projectionRowPublic);
}

// P12：outbox 的「租约 / 原子认领 / token 校验 / 连续排空」判据抽到独立模块，
// 以便用 in-memory SQLite 离线证明（server.js 里只能靠真外部服务间接观察）。
const PROJECTION_WORKER_TOKEN = `w_${randomBytes(12).toString('hex')}`;
const PROJECTION_LEASE_MS = Math.max(5_000, Number(process.env.NOVELSTUDIO_PROJECTION_LEASE_MS) || 60_000);
const projectionOutbox = createProjectionOutbox({ db: fenceDatabase(db, 'projection_outbox.db'), workerToken: PROJECTION_WORKER_TOKEN, leaseMs: PROJECTION_LEASE_MS });
function projectionSummary(workId = 0) { return projectionOutbox.summary(workId); }

let projectionDrainRunning = false;
let projectionDrainToken = 0;

/** 执行一条投影（外部副作用）：目前只有 syncWorkFull 一种 kind。 */
async function runProjection(row) {
  const taskGeneration = activeTaskGeneration();
  assertRestoreGenerationCurrent(taskGeneration, 'projection_outbox.run');
  if (row.kind !== 'ov_work_sync') throw new Error(`未知投影类型：${row.kind}`);
  const outcome = await syncWorkFull(Number(row.work_id));
  // 旧代次投影在还原提交后不得把结果写回（外部同步完成也视为过期结果）。
  assertRestoreGenerationCurrent(taskGeneration, 'projection_outbox.run');
  // syncWorkFull 用 ok:false 表达"没同步成功"（如集成被禁用 / 服务端不可达），不抛异常——
  // 这里必须把它当失败：把 skipped 记成 done 就是"假成功"，正是本任务书禁止的。
  if (outcome && outcome.ok === false) throw new Error(outcome.reason || '投影未完成');
}

/** 事务外的 worker：只根据持久化状态推进，失败保留 failed + last_error（可见、可 retry）。 */
async function drainProjectionOutbox({ limit = 5, budgetMs = 0 } = {}) {
  if (projectionDrainRunning) return { skipped: true, drained: 0 };
  projectionDrainRunning = true;
  const token = ++projectionDrainToken;
  const taskGeneration = activeTaskGeneration();
  try {
    return await runInRestoreGeneration(taskGeneration, () => projectionOutbox.drain({ run: runProjection, limit, budgetMs }));
  } catch (e) {
    if (isRestoreFencedError(e)) return { skipped: true, fenced: true, drained: 0 };
    throw e;
  } finally {
    if (projectionDrainToken === token) projectionDrainRunning = false;
  }
}

/** P12：连续分批排空，直到「无 pending / 时间预算用尽 / 某批没有推进（外部失败退避）」。 */
async function drainProjectionsUntilIdle({ budgetMs = 20_000, batch = 25 } = {}) {
  if (projectionDrainRunning) return { skipped: true, drained: 0 };
  projectionDrainRunning = true;
  const token = ++projectionDrainToken;
  const taskGeneration = activeTaskGeneration();
  try {
    return await runInRestoreGeneration(taskGeneration, () => drainUntilIdle(projectionOutbox, { run: runProjection, budgetMs, batch }));
  } catch (e) {
    if (isRestoreFencedError(e)) return { skipped: true, fenced: true, drained: 0 };
    throw e;
  } finally {
    if (projectionDrainToken === token) projectionDrainRunning = false;
  }
}

const recoverStaleProjections = () => projectionOutbox.recoverStale();

// P12：持续 drain。只在有 pending 时动手，且每 60s 一次——既不会忙循环，也不会让
// "一次只排 5 条"的旧行为把 50/100 条的队列永远留在 pending。
setInterval(() => {
  try {
    if (projectionSummary().pending > 0) drainProjectionsUntilIdle({ budgetMs: 10000 }).catch(() => { /* 下个周期再试 */ });
  } catch (_) { /* 统计失败不影响服务 */ }
}, 60_000).unref();

/** 把 failed 复位为 pending（作者界面的「恢复投影」入口 / 重启后的恢复路径）。 */
function retryFailedProjections({ workId = 0, id = 0 } = {}) {
  if (id) {
    const info = prepare(`UPDATE projection_outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'failed'`).run(now(), Number(id));
    return { reset: Number(info.changes) || 0 };
  }
  const info = workId
    ? prepare(`UPDATE projection_outbox SET status = 'pending', updated_at = ? WHERE status = 'failed' AND work_id = ?`).run(now(), Number(workId))
    : prepare(`UPDATE projection_outbox SET status = 'pending', updated_at = ? WHERE status = 'failed'`).run(now());
  return { reset: Number(info.changes) || 0 };
}

// 写请求的跨源防护（P04，2026-10-18）：**完整 Origin（协议+主机+端口）** 与 Host 双重校验。
// 旧实现只比 hostname，于是同机不同端口的页面（5173 开发服务器等）可以直接作为作者写库。
// 判据本体在 ai/http/origin.mjs（纯函数、可离线单测），这里只把请求与监听端口传进去。
function checkLocalRequest(req) {
  return checkWriteOrigin({ method: req.method, headers: req.headers }, { port: PORT });
}
function isLocalRequest(req) {
  return checkLocalRequest(req).ok;
}
// 拒绝请求前有界丢弃未读请求体：否则客户端还在写 body 时先收到 ECONNRESET，
// 看不到明确的 403 JSON 响应。超过预算或卡住则放弃，并让响应层关闭连接。
async function discardUnreadBody(req, { maxBytes = 1_000_000, idleMs = 1000, maxMs = 2000 } = {}) {
  if (!req || req.complete || req.readableEnded) return true;
  const len = Number((req.headers && req.headers['content-length']) || 0);
  if (!(len > 0) && (req.headers && req.headers['transfer-encoding']) === undefined) return true;
  try {
    return await drainRequestBody(req, { budget: maxBytes, idleMs, maxMs });
  } catch (_) {
    return false;
  }
}


// ── 作者决策类路由的权限矩阵（2026-10-18，P03）────────────────────────────────
// 为什么需要这张表：此前「apply 要审批、reject 不要审批」「正典写入要审批、改判定规则却
// 不审批」同时存在——模型的拒绝、红线编辑、豁免、蓝图删除都能绕过作者边界。这些操作没有
// 可绑定的审批对象（不是"某条提案/某个快照"），所以不给模型留审批旁路：模型通道一律 403，
// 作者通道（浏览器同源）行为不变。表放在路由分派之前统一执行，避免只在某个分支里检查。
const AUTHOR_ONLY_WRITES = [
  { resource: 'novel', label: '写作红线编辑', method: 'PUT', seg2: 'redlines' },
  { resource: 'novel', label: '连续性豁免/恢复', method: 'POST', seg2: 'continuity_exemption' },
  { resource: 'novel', label: '连续性阈值编辑', method: 'POST', seg2: 'continuity_thresholds' },
  { resource: 'novel', label: '旧提案拒绝', method: 'POST', seg2: 'proposals', seg3: 'reject' },
  { resource: 'novel', label: '状态提案拒绝', method: 'POST', seg2: 'state', seg3: 'proposals', seg4: 'reject' },
  { resource: 'novel', label: '章节蓝图保存', method: 'PUT', seg2: 'chapter_blueprint' },
  { resource: 'novel', label: '章节蓝图删除', method: 'DELETE', seg2: 'chapter_blueprints' },
  { resource: 'novel', label: '审稿提示关闭', method: 'POST', seg2: 'review', seg3: 'dismiss' },
  { resource: 'novel', label: '审稿确认清单', method: 'PUT', seg2: 'review', seg3: 'checklist' },
  // v1.2.1 质量闭环：回执是作者侧观测数据（不属于模型可写的决策类），仍按作者通道限制。
  { resource: 'novel', label: '修稿闭环回执', method: 'POST', seg2: 'revision', seg3: 'closure-receipt' },
  // v1.2.2 P1-1：词条回滚是正典决策，模型通道不得直接做。
  { resource: 'novel', label: '词条版本回滚', method: 'POST', seg2: 'world_entries', seg3: 'rollback' },
  // v1.2.2 P1-2：道具状态登记会进入验收判据，属于作者/内核写入口。
  { resource: 'novel', label: '道具状态登记', method: 'POST', seg2: 'prop_chain' },
  { resource: 'novel', label: '生成稿关闭', method: 'POST', seg2: 'draft', seg3: 'dismiss' },
  { resource: 'story_memory', label: '长期记忆回滚', method: 'POST', seg2: 'rollback' },
];
// 只匹配「资源 + 方法 + 路径段」；seg3/seg4 缺省表示不约束该层。
// 说明：`state/proposals/apply` 故意**不在**这张表里——它有自己的单条 + 审批 + 事务边界。
function authorOnlyWriteOf(resource, segments, method) {
  for (const rule of AUTHOR_ONLY_WRITES) {
    if (rule.resource !== resource || rule.method !== method || rule.seg2 !== segments[2]) continue;
    if (rule.seg3 && rule.seg3 !== segments[3]) continue;
    if (rule.seg4 && rule.seg4 !== segments[4]) continue;
    return rule;
  }
  return null;
}

// ── M9：修稿复验回执（作者侧复验结论的**服务端**落点）──────────────────────────
// 目的：把"这版候选复验过没有"从**客户端自报**变成服务端可核对的记录。
// 零迁移：落 app_settings 的 revision_verified:<work>:<chapter>，覆盖式只留最近一次。
const REVISION_VERIFIED_PREFIX = 'revision_verified:';
const revisionVerifiedKey = (workId, chapterId) => `${REVISION_VERIFIED_PREFIX}${Number(workId)}:${Number(chapterId)}`;
function readRevisionVerifiedReceipt(workId, chapterId) {
  try {
    const raw = getAppSettingDb(revisionVerifiedKey(workId, chapterId), '');
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function getPath(req) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  return {
    pathname: decodeURIComponent(url.pathname),
    query: Object.fromEntries(url.searchParams.entries())
  };
}

// NS-003：路径 ID 只认规范十进制正整数（不带前导 0 / 符号 / 科学计数 / 十六进制 / 空白）；
// 超安全整数范围同样拒绝，避免 Number 精度损失把两个不同 ID 落到同一个值上。
function parseId(str) {
  if (typeof str !== 'string' || !/^[1-9][0-9]*$/.test(str)) return null;
  return parsePosInt(str);
}

/**
 * 严格正整数解析（P11）：唯一实现见 ai/http/validation.mjs（可离线断言）。
 * 拒绝 NaN / Infinity / 小数 / 负数 / 空串 / 科学计数法 / 夹带非数字字符——这些在旧写法里
 * 会被 `Number()` 静默转换（`'12abc'` → NaN 被当作"没有过滤条件"），于是 GET 退化成全库查询。
 */
function parsePositiveInt(value) {
  return parsePosInt(value);
}

function now() {
  return new Date().toISOString();
}

// 预编译语句缓存：相同 SQL 只 prepare 一次，减少重复解析开销，提升请求速度。
// debug-trace 的 prepareTraced 只包住「语句方法的调用」并记录 SQL 操作类型/表名/行数/耗时，
// 不记录绑定值（B 选项：不记正文）。未录制时包装层直接走原语句，零额外开销。
const stmtCache = new Map();
const STMT_CACHE_MAX = 500; // 动态 IN 列表会按占位符数量生成不同 SQL，需上限防止无限增长
const prepare = prepareTraced(function prepareStatement(sql) {
  let stmt = stmtCache.get(sql);
  if (!stmt) {
    // 🐞 运行追踪的分层机制：语句「准备」属于高频、低信息量的动作（缓存命中时几乎零耗时，
    // 一次操作可能发生上百次），逐条记节点只会淹没业务链路。因此这里只累计次数与总耗时
    // （bumpTool），配合真正逐条记录的 SQL 执行节点（prepareTraced），得到
    // 「主干逐条 + 高频聚合」的分层视图。未录制时 bumpTool 第一行即返回。
    const t0 = performance.now();
    if (stmtCache.size >= STMT_CACHE_MAX) stmtCache.clear();
    stmt = db.prepare(sql);
    stmtCache.set(sql, stmt);
    bumpTool(`prepare 语句（缓存未命中）`, performance.now() - t0);
  } else {
    bumpTool('prepare 语句（缓存命中）', 0);
  }
  return stmt;
});

// ---------- 上下文装配缓存（v0.8.0 性能优化） ----------
// 所有写操作都会经 touchWork() 递增版本号，使缓存整体失效（单用户本地应用，全局失效足够）；
// 缓存只作用于 buildNovelContext 的（work, chapter, mode）结果，命中时跳过全部 SQL 装配。
//
// ⚠️ P2 曾补上 120 秒时间上界：版本号**只在写操作时前进**，而装配结果里有一层的可用性
// 与「写」无关——语义召回层。建索引完成、OpenViking 重新上线，都不会触发写操作，
// 于是「索引还没建完时算出的 no-hits」会被无限期缓存。
// 实证（P1 发现 F4）：同一个请求在重启实例前后分别返回 23,275 / 24,738 字，
// 召回层从「不存在」变成「存在」。
//
// 决策 D8-#7：那个 TTL 是**靠猜**（任意改动后最多陈旧 2 分钟）。而"索引完成"其实有明确的
// 可观测信号——`syncWorkFull` 成功后会写 `ov_indexed_at:<workId>`。现在把它纳入缓存版本：
// 索引一完成，相关缓存**立刻**失效；TTL 退回纯兜底（默认 10 分钟），只防"没人通知我们"。
// 实现见 ai/context/cache.mjs（独立模块，可离线单测，含阴性对照）。
const CONTEXT_CACHE_TTL_MS = Number(process.env.NOVELSTUDIO_CONTEXT_CACHE_TTL_MS) > 0
  ? Number(process.env.NOVELSTUDIO_CONTEXT_CACHE_TTL_MS)
  : 600000;

const contextCache = createContextCache({
  ttlMs: CONTEXT_CACHE_TTL_MS,
  // 外部可观测状态：影响装配结果、但不在进程内 dataVersion 里的外部状态。
  //   集成点①（2026-09-29）：除记忆库索引时间戳外，**资料索引与小说资产索引的版本号和
  //   schema 版本**也必须进入这里——否则「索引重建 / schema 升级后仍命中旧缓存」。
  //   版本读取都是单行主键查询（不重扫知识库）；新开关默认关闭时版本恒为常量，行为与基线一致。
  // 读不到（表缺失/异常）时退化为空串——即纯进程内版本，不会把功能整体打挂。
  externalVersionOf: (workId) => {
    try {
      const li = LibraryIndex.libraryIndexVersionInfo();
      const base = contextExternalVersionStringOf({
        ovIndexedAt: getAppSettingDb(`ov_indexed_at:${workId}`, ''),
        libraryIndexVersion: li.version,
        libraryIndexSchema: li.schema,
        novelIndexVersion: NovelIndexStore.novelIndexVersion(Number(workId) || 0),
        novelIndexSchema: NovelIndexStore.NOVEL_INDEX_SCHEMA_VERSION,
      });
      // T5：时态状态版本（提交/绑定/事件/修订/信任/依赖/开关）也进外部版本串——
      // 任一状态推进（正文保存、更正、重建、切换）都会立刻失效上下文缓存，不会读到陈旧状态。
      let temporal = '';
      try { temporal = StoryState.Temporal.temporalVersionOf(Number(workId) || 0); } catch (_) { temporal = ''; }
      return temporal ? `${base}|${temporal}` : base;
    } catch { return ''; }
  },
});

const cacheGetContext = (key, workId) => contextCache.get(key, workId);
const cacheSetContext = (key, ctx, workId) => contextCache.set(key, ctx, workId);

// T5：上下文装配的可选时态参数（章前/章后 boundary、commit、worldline、视角 POV）。
// 归一化后只接受显式合法值；全部默认时返回空串 → 缓存键与旧版逐字节相同（审计兼容）。
function temporalContextParamsOf(query = {}) {
  const boundaryRaw = asString(query.boundary, '');
  const boundary = boundaryRaw === 'before' || boundaryRaw === 'after' ? boundaryRaw : '';
  const commitId = Number(query.commit_id) > 0 ? Number(query.commit_id) : null;
  const wlRaw = query.worldline_id === undefined || query.worldline_id === null ? '' : String(query.worldline_id).trim();
  const worldlineId = wlRaw === '' ? null : (Number.isFinite(Number(wlRaw)) ? Number(wlRaw) : null);
  const perspective = asString(query.perspective, '') === 'character' ? 'character' : 'author';
  const povCharacterId = Number(query.pov_character_id) > 0 ? Number(query.pov_character_id) : null;
  return { boundary, commitId, worldlineId, perspective, povCharacterId };
}
function isDefaultTemporalParams(p) {
  return !p.boundary && !p.commitId && p.worldlineId === null && p.perspective === 'author' && !p.povCharacterId;
}
// 未启用时态引擎的作品永不附加后缀（缓存行为与基线一致）；默认参数同样不附加。
function temporalCacheSuffixOf(workId, params) {
  let enabled = false;
  try { enabled = Number(workId) > 0 && StoryState.Temporal.isTemporalEnabled(Number(workId)); } catch (_) { enabled = false; }
  if (!enabled || isDefaultTemporalParams(params)) return '';
  return `:tmp:${params.boundary || '-'}:${params.commitId || '-'}:${params.worldlineId === null ? '-' : params.worldlineId}:${params.perspective}:${params.povCharacterId || '-'}`;
}
// M10：视角模式会改变 assembled（author 档多一条硬规则行）→ 必须进缓存键，否则
// "先看 author 再看 character"会命中同一份缓存，把 author 文本当成 character 的装配结果。
// 默认 author 不追加后缀：既有作品的缓存键与改动前逐字节相同。
function perspectiveCacheSuffixOf(perspective) {
  return perspective === 'character' ? '|pov=character' : '';
}
// T5（AC-32）：工具查询的可选时态过滤——仅当作品启用引擎且显式给出 chapter_id 才生效；
// 未启用/未给 chapter_id 时返回 null，接口保持旧行为（响应不多字段、逐字节兼容）。
// 默认 boundary=after（“截至该章”含本章）；可用 boundary=before 显式查询章前。
function temporalToolCursorOf(workId, source = {}) {
  const chapterId = Number(source.chapter_id) > 0 ? Number(source.chapter_id) : null;
  if (!workId || !chapterId) return null;
  let enabled = false;
  try { enabled = StoryState.Temporal.isTemporalEnabled(Number(workId)); } catch (_) { return null; }
  if (!enabled) return null;
  const params = temporalContextParamsOf(source);
  try {
    const cursor = StoryState.Temporal.resolveContextCursor({
      workId: Number(workId), chapterId,
      mode: asString(source.mode, 'full'),
      boundary: params.boundary || 'after',
      commitId: params.commitId,
      worldlineId: params.worldlineId,
      perspective: params.perspective,
      povCharacterId: params.povCharacterId,
    });
    if (!cursor || cursor.enabled === false || cursor.ok === false) return null;
    return cursor;
  } catch (_) { return null; }
}
function temporalToolFilterMetaOf(cursor, hidden) {
  return {
    enabled: true, engine: 'temporal',
    chapter_id: cursor.chapter_id, boundary: cursor.boundary,
    last_visible_index: cursor.lastVisibleIndex, hidden,
    trusted: cursor.trusted, verified_through: cursor.verifiedThrough,
  };
}

function touchWork(workId) {
  // D8-#7：进程内数据变更 → 整体作废缓存（外部状态那部分由 cache.mjs 自行比对）。
  contextCache.invalidateAll();
  try {
    prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now(), workId);
  } catch (e) {
    log({ level: 'warn', layer: 'db', kind: 'db_error', message: `更新作品 updated_at 失败（work ${workId}）：${e.message}` });
  }
}

// ── 题材契约 / 设定变更集 / 叙事块（2026-12-19，G1 接线）─────────────────────────
// 变更集存储复用宿主的同一个 db/prepare/now 与**深度感知事务原语**（嵌套走 SAVEPOINT）：
// adopt / OCB commit 在自己的 withTx 里直接调 canonStore.applyChangeSetTx，不会二次 BEGIN。
const canonStore = createCanonStore({ db, prepare, now, withTx: (fn) => withTransaction(fn) });

/** 作品题材契约（不自动写库：缺字段按文本推断，GET 只读返回）。作品不存在返回 null。 */
function genreContractOfWork(workId) {
  const work = prepare('SELECT * FROM works WHERE id = ?').get(Number(workId));
  return work ? resolveWorkContract(work) : null;
}

/**
 * 叙事块（G4 模块）的懒加载：ai/narrative/index.mjs 尚未落盘或加载失败时降级为空块，
 * **绝不让 server 启动/上下文端点因为它崩掉**。`genre` 块由本文件按题材契约单独生成。
 */
let narrativeModule = null;
async function loadNarrativeModule() {
  if (narrativeModule) return narrativeModule;
  const file = path.join(__dirname, 'ai', 'narrative', 'index.mjs');
  try {
    if (!fs.existsSync(file)) return null;
    const mod = await import('./ai/narrative/index.mjs');
    if (mod && typeof mod.buildNarrativeBlocks === 'function') {
      narrativeModule = mod;
      return mod;
    }
    return null;
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'narrative_module_unavailable', message: `叙事模块加载失败，narrative_blocks 按空块降级：${e.message}` });
    return null;
  }
}

function emptyNarrativeBlocks(genreBlock = '') {
  return { genre: String(genreBlock || ''), rhythm: '', threads: '', foreshadow: '' };
}

/**
 * 生成 narrative_blocks = {genre, rhythm, threads, foreshadow}（契约 §3）。
 * 纯字符串拼装、不动 assembled / 层预算；G4 模块不可用时 rhythm/threads/foreshadow 为空串。
 */
async function buildNarrativeBlocksFor({ workId, chapterId = null, work = null, contract = null, planChapters = null, openForeshadows = null, temporalCursor = null }) {
  const row = work || prepare('SELECT * FROM works WHERE id = ?').get(Number(workId));
  const genreBlock = contract ? String(contract.block || '') : (row ? resolveWorkContract(row).block : '');
  const empty = emptyNarrativeBlocks(genreBlock);
  if (!row) return empty;
  const mod = await loadNarrativeModule();
  if (!mod) return empty;
  try {
    const plotlines = prepare('SELECT * FROM plotlines WHERE work_id = ? ORDER BY position ASC, id ASC').all(Number(workId));
    // 只查「有没有正文」布尔值，不把全书章节正文读进内存（CR-26）；threads.mjs 消费 has_content。
    // NR-18：空 HTML 壳（<p></p> / <p><br></p> / &nbsp;）不算正文——旧 SQL 只 TRIM(content)，
    // 把空壳章判成有正文会改变支线 lastTouched 推断。这里只取前 4000 字符作探针（有界），
    // 按与 text-utils 同一份 htmlToPlain 剥标签后判空；超过 4000 字符的长章按原口径为有正文。
    const chapterRows = prepare(`
      SELECT id, work_id, volume_id, plotline_id, title, summary, position,
        SUBSTR(COALESCE(content, ''), 1, 4000) AS content_probe,
        LENGTH(COALESCE(content, '')) AS content_length
      FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC
    `).all(Number(workId));
    const chapters = chapterRows.map(({ content_probe: probe, content_length: length, ...rest }) => {
      const raw = String(probe || '').replace(/<[^>]*$/, '');
      const plain = plainText(raw);
      return { ...rest, has_content: plain.length > 0 || Number(length) > 4000 ? 1 : 0 };
    });
    // 调用方（buildNovelContext）已按当前时态游标过滤过 openForeshadows 时直接复用；
    // 否则自己查，并在有游标时过滤——未来章节的伏笔不得注入上下文（CR-24）。
    let effectiveOpenForeshadows;
    if (Array.isArray(openForeshadows)) {
      effectiveOpenForeshadows = openForeshadows;
    } else {
      const rawOpen = prepare(`
        SELECT id, chapter_id, kind, summary, payload, foreshadow_status, resolves_event_id, created_at
        FROM story_events WHERE work_id = ? AND kind = 'foreshadow'
          AND COALESCE(foreshadow_status, '') NOT IN ('resolved', 'dropped')
        ORDER BY id ASC
      `).all(Number(workId));
      if (temporalCursor && temporalCursor.enabled && temporalCursor.ok !== false) {
        effectiveOpenForeshadows = StoryState.Temporal.filterRowsByCursor(rawOpen, temporalCursor, {
          chapterIdOf: (e) => e.chapter_id, label: 'foreshadow',
        }).kept;
      } else {
        effectiveOpenForeshadows = rawOpen;
      }
    }
    const out = mod.buildNarrativeBlocks({
      work: { ...row, genre_contract: contract || resolveWorkContract(row) },
      plotlines, chapters,
      currentChapterId: chapterId ? Number(chapterId) : null,
      planChapters: Array.isArray(planChapters) ? planChapters : [],
      openForeshadows: effectiveOpenForeshadows,
      // 契约块已作为 narrative_blocks.genre 顶层返回；不再附进 rhythm 末尾，避免同一块在提示词里重复。
    });
    return {
      genre: genreBlock,
      rhythm: String(out?.rhythm || ''),
      threads: String(out?.threads || ''),
      foreshadow: String(out?.foreshadow || ''),
    };
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'narrative_blocks_failed', message: `叙事块生成失败（work ${workId}）：${e.message}；按空块降级` });
    return empty;
  }
}

/** 变更集路由的统一错误出口：只把 CanonError 转成 4xx（带机器可判 code/errors）；其它错误交回外层 500。 */
function canonRouteError(res, e) {
  if (e && e.name === 'CanonError') {
    return sendError(res, Number(e.status) || 400, e.message || '设定变更失败', {
      code: e.code || 'CANON_ERROR',
      ...(Array.isArray(e.errors) ? { errors: e.errors } : {}),
      ...(e.detail ? { detail: e.detail } : {}),
    });
  }
  throw e;
}

/** 变更集 impact 之后通知 OpenViking 增量同步（按 target 映射到既有资源类型；失败不影响主流程）。 */
function notifyCanonTargets(workId, changeSet) {
  const items = Array.isArray(changeSet?.items) ? changeSet.items : [];
  const seen = new Set();
  const resourceOf = (target) => ({
    character: 'characters', character_relation: 'relations', world_entry: 'world_entries', term: 'terms',
    plotline: 'plotlines', foreshadow: 'events', story_event: 'events', story_memory: 'story_memory',
  }[target] || '');
  for (const item of items) {
    const resource = resourceOf(item.target);
    if (!resource) continue;
    const entityId = Number(item.applied_entity_id || item.target_id) || null;
    const key = `${resource}:${entityId || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try { notifyChange(resource, { workId: Number(workId), id: entityId || Number(workId) }); } catch (_) { /* 同步是旁路 */ }
  }
}

function getAppSettingDb(key, fallback = '') {
  const row = prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

function setAppSettingDb(key, value) {
  prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// ---------- 工坊内工具设置（AI 设置页填写的三样东西） ----------
// 存 app_settings（本机 SQLite），启动时与每次保存时注入到对应模块：
//   ov_endpoint / ov_api_key → openviking.js 的凭证链第 2 层
//   dsh_repo                 → harness.js 的 dsh 仓库解析链第 2 层
// 为什么要"注入"而不是让那些模块自己读库：openviking.js / harness.js 都刻意不 import db
// （保持可离线单测、导入零副作用）。这里就是唯一的接线点——两处都在同一处集中，
// 避免"改了一处、另一处忘了读"。
const SETTING_OV_ENDPOINT = 'ov_endpoint';
const SETTING_OV_API_KEY = 'ov_api_key';
const SETTING_DSH_REPO = 'dsh_repo';
// 一键成书的单次费用上限（元）。来源优先级：本设置 → 环境变量 NOVELSTUDIO_OCB_BUDGET_CAP_CNY → 默认 2。
// 为什么也落 app_settings：环境变量只能靠重启进程改变，而设置页改完必须**立即生效**
// （作者点「保存并生效」后回到向导就该看到新上限），所以只能由进程内的注入点接住。
const SETTING_OCB_BUDGET_CAP = 'ocb_budget_cap_cny';

/**
 * 把「AI 设置页」里保存的单次费用上限注入 wizard.mjs。
 * 空值/非法值 = 清除注入（回落环境变量或默认 2 元），不是报错——设置被清掉时不能让上限卡住。
 */
function applyOcbBudgetCap() {
  const raw = getAppSettingDb(SETTING_OCB_BUDGET_CAP, '');
  const injected = setBudgetCapCny(raw === '' ? null : raw);
  return { ...budgetCapInfo(), stored: injected };
}

function applyWorkshopToolSettings() {
  const ov = setOpenVikingWorkshopConfig({
    endpoint: getAppSetting(SETTING_OV_ENDPOINT, ''),
    apiKey: getAppSetting(SETTING_OV_API_KEY, '')
  });
  const dshRepo = setHarnessRepoOverride(getAppSetting(SETTING_DSH_REPO, ''));
  // 凭证变了就必须重建客户端：否则界面显示"已保存"，真实请求还打旧地址/用旧 Key。
  const cfg = reloadOpenVikingClient();
  return { ov, dshRepo, endpoint: cfg.endpoint, endpoint_source: cfg.endpointSource };
}

// 插件安装位置检测：**从磁盘派生**，不写死路径假设。
// 实测布局：<dsh home>/profiles/<profile>/node_modules/novel-writing（junction → 本仓库）。
// 同时看专用 home（决策 B：~/.dsh-novel）与共享 home（~/.dsh，GUI 用）。
//
// ⚠️ home / profile 一律取自传入的 harnessRuntimeInfo()，不在这里另算一套、也不 import
// DSH_PROFILE/taskHomeInfo：两处各算一次必然分叉（而且第一版就踩了「用了没导入的符号」——
// node --check 只查语法，这类运行时引用错误只有真跑才会暴露）。
function detectPluginInstall(runtime = {}) {
  const pluginDir = path.join(__dirname, 'harness-plugins', 'novel-writing');
  const profile = runtime.profile || 'novel';
  let sourceReal = '';
  try { sourceReal = fs.realpathSync(pluginDir); } catch { /* 缺源码时下面 exists=false */ }
  const homes = [];
  const taskHome = (runtime.task_home && runtime.task_home.path) || '';
  for (const h of [taskHome, path.join(os.homedir(), '.dsh')]) {
    if (h && !homes.includes(h)) homes.push(h);
  }
  const installs = homes.map((home) => {
    const link = path.join(home, 'profiles', profile, 'node_modules', 'novel-writing');
    let exists = false;
    let pointsHere = false;
    let isLink = false;
    try {
      if (fs.existsSync(link)) {
        exists = true;
        const st = fs.lstatSync(link);
        // ⚠️ 只认**真正的链接**（Windows 上 junction 也走 isSymbolicLink 之外的分支，
        // 由下面的 points_here 用 realpath 比较来判"指向本仓库"）。
        // 曾经的写法是 `st.isSymbolicLink() || Boolean(st.isDirectory())` ——
        // 任何目录都为真，字段恒 true、语义失效（2026-09-18 第四轮重审抓到）。
        isLink = st.isSymbolicLink();
        pointsHere = Boolean(sourceReal) && fs.realpathSync(link).toLowerCase() === sourceReal.toLowerCase();
      }
    } catch { /* 读不到按未安装处理 */ }
    return { home, profile, path: link, exists, points_here: pointsHere, is_link: isLink };
  });
  const guiPreset = path.join(os.homedir(), '.dsh', '.agent-presets', 'novel-writing');
  return {
    dir: pluginDir,
    exists: fs.existsSync(path.join(pluginDir, 'package.json')),
    installs,
    installed: installs.some((i) => i.exists && i.points_here),
    gui_preset: { path: guiPreset, exists: fs.existsSync(guiPreset) }
  };
}

// 本机目录白名单：前端只能按**枚举键**请求打开，不能传路径——
// 传路径就等于给页面一个"打开任意位置"的接口，没必要也不该有。
function openFolderTargets() {
  return {
    dsh_repo: { label: 'dsh 仓库', dir: harnessRuntimeInfo().dir },
    plugin: { label: '创作插件源码', dir: path.join(__dirname, 'harness-plugins', 'novel-writing') },
    data: { label: '数据目录', dir: DATA_DIR },
    logs: { label: '日志目录', dir: path.join(DATA_DIR, 'logs') }
  };
}

// 在系统文件管理器里打开一个本机目录（Windows: explorer / macOS: open / Linux: xdg-open）。
// 等子进程的 'spawn' 事件再回报成功：否则"调用了 spawn"会被当成"真的打开了"——
// 而 spawn 失败（EPERM / 找不到命令 / 路径不存在）是异步报错，直接 return ok 就是一句谎。
async function openFolderInFileManager(dir) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const child = spawn(cmd, [dir], { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (e) => done({ ok: false, cmd, error: e.message }));
      child.once('spawn', () => { child.unref(); done({ ok: true, cmd }); });
      setTimeout(() => done({ ok: false, cmd, error: '启动文件管理器超时（没有收到确认）' }), 3000);
    } catch (e) {
      done({ ok: false, cmd, error: e.message });
    }
  });
}

// OpenViking 地址归一化与校验。
// 小白最可能填的是「127.0.0.1:1933」这种没有协议的写法——直接存下来会变成一条
// 用不了的地址，而卡片只会显示"服务未响应"，看不出是自己少写了 http://。
// 所以：缺协议就补 http://，补完仍不是合法 URL 就明确拒绝（不写入）。
function normalizeOvEndpoint(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: true, value: '' }; // 空 = 清除，回到下层
  const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: `地址格式不正确：${text}（示例：http://127.0.0.1:1933）` };
  }
  if (!url.hostname) return { ok: false, error: `地址缺少主机名：${text}` };
  const host = String(url.hostname || '').toLowerCase();
  // OpenViking 会接收章节正文；默认只允许本机回环，避免把整部作品误发到私网/公网。
  if (!isLocalHostname(host)) {
    return { ok: false, error: 'OpenViking 地址只能使用本机回环地址（127.0.0.1、localhost 或 ::1）；作品正文不会发送到远端主机' };
  }
  return { ok: true, value: withScheme.replace(/\/+$/, '') };
}

// OpenViking 状态（AI 设置页「OpenViking 记忆库」卡的数据源）。
// 与 GET /api/novel/semantic 同源同口径：healthy / pending / 开关都取自同一批函数。
// 注：这里**总是探测一次**（ovClient.health()，4s 上限）。此前留了个 `probe=false` 参数，
// 但仓库里两个调用点都用默认值 —— 死参数会让下一个人以为存在"不探测的轻量查询"这条路
// （2026-09-18 第四轮重审删掉）。
async function openVikingStatusPayload() {
  const info = openVikingConfigInfo();
  const workshop = getOpenVikingWorkshopConfig();
  const healthy = await ovClient.health();
  return {
    ok: true,
    endpoint: info.endpoint,
    endpoint_source: info.endpoint_source,
    endpoint_source_label: info.endpoint_source_label,
    api_key_source: info.api_key_source,
    api_key_source_label: info.api_key_source_label,
    has_api_key: info.has_api_key,
    config_paths: info.config_paths,
    // 工坊内已保存的值：地址明文（本就是作者自己填的），Key 只回掩码。
    workshop: { endpoint: workshop.endpoint, api_key_mask: maskApiKey(workshop.apiKey), has_api_key: Boolean(workshop.apiKey) },
    semantic: { setting_enabled: semanticEnabled(), effective_enabled: ovEffectiveEnabled() },
    healthy,
    pending: pendingQueueLength(),
    work_root: workDir(0).replace(/\/0$/, '')
  };
}

// ---------- 通用 CRUD ----------
// 集中管理各资源的表名、字段、排序和默认值，避免多个地方重复定义。
const RESOURCE_CONFIG = {
  // 2026-12-19：works 追加题材字段（genre/world_mode/tone_json/genre_source），供通用 CRUD 写入；
  // 作者设置题材边界走专用 PUT /api/novel/genre_contract（那里会规范化 + 记录 genre_source='manual'）。
  works: { table: 'works', order: 'id DESC', fields: ['title', 'description', 'author_note', 'default_chapter_words', 'total_chapters', 'story_structure', 'narrative_pov', 'style_positive', 'outline_json', 'genre', 'world_mode', 'tone_json', 'genre_source'], defaults: { description: '', author_note: '', default_chapter_words: 2000, total_chapters: 0, story_structure: '', narrative_pov: '', style_positive: '', outline_json: '', genre: '', world_mode: '', tone_json: '{}', genre_source: '' } },
  volumes: { table: 'volumes', order: 'position ASC, id ASC', fields: ['work_id', 'title', 'summary', 'position'], defaults: { summary: '', position: 0 } },
  plotlines: { table: 'plotlines', order: 'position ASC, id ASC', fields: ['work_id', 'title', 'kind', 'summary', 'position'], defaults: { summary: '', position: 0 } },
  chapters: { table: 'chapters', order: 'position ASC, id ASC', fields: ['work_id', 'volume_id', 'plotline_id', 'parent_id', 'title', 'summary', 'content', 'author_note', 'blueprint_json', 'detail_json', 'target_words', 'context_character_ids', 'position'], defaults: { summary: '', content: '', author_note: '', blueprint_json: '', detail_json: '', target_words: 0, context_character_ids: '', position: 0 } },
  categories: { table: 'categories', order: 'position ASC, id ASC', fields: ['work_id', 'name', 'color', 'position'], defaults: { color: '#6366f1', position: 0 } },
  terms: { table: 'terms', order: 'updated_at DESC, id DESC', fields: ['work_id', 'category_id', 'title', 'content', 'tags'], defaults: { content: '', tags: '' } },
  // archived：角色删除采用归档（archived=1，可恢复）；通用 CRUD 可读写该列，canon remove 写它。
  characters: { table: 'characters', order: 'name ASC', fields: ['work_id', 'name', 'identity', 'appearance', 'personality', 'background', 'status', 'avatar_color', 'mes_example', 'tags', 'system_prompt', 'aliases', 'archived'], defaults: { identity: '', appearance: '', personality: '', background: '', status: '', avatar_color: '#8b5cf6', mes_example: '', tags: '', system_prompt: '', aliases: '', archived: 0 } },
  relations: { table: 'character_relations', order: 'id ASC', fields: ['work_id', 'from_character_id', 'to_character_id', 'relation', 'description'], defaults: { relation: '', description: '' } },
  plotline_characters: { table: 'plotline_characters', order: 'id ASC', fields: ['work_id', 'plotline_id', 'character_id', 'status', 'notes'], defaults: { status: '', notes: '' } },
  world_entries: { table: 'world_entries', order: 'position ASC, id ASC', fields: ['work_id', 'title', 'content', 'keywords', 'is_pinned', 'priority', 'position'], defaults: { content: '', keywords: '', is_pinned: 0, priority: 50, position: 0 } },
  creation_tasks: { table: 'creation_tasks', order: 'id DESC', fields: ['work_id', 'prompt', 'status', 'stages_json', 'result_json', 'error'], defaults: { prompt: '', status: 'running', stages_json: '{}', result_json: '{}', error: '' } },
  api_configs: { table: 'api_configs', order: 'id ASC', fields: ['name', 'base_url', 'api_key', 'model', 'temperature', 'max_tokens'], defaults: { base_url: 'https://api.deepseek.com', api_key: '', model: MODELS.fast, temperature: 0.8, max_tokens: 4096 } }
};

const NUMERIC_FIELDS = new Set([
  'work_id', 'volume_id', 'plotline_id', 'parent_id', 'category_id',
  'from_character_id', 'to_character_id', 'character_id', 'position',
  'is_pinned', 'priority', 'temperature', 'max_tokens',
  'default_chapter_words', 'total_chapters', 'target_words'
]);

function getList(resource, where) {
  const cfg = RESOURCE_CONFIG[resource];
  if (!cfg) return null;
  const keys = Object.keys(where);
  const sql = keys.length
    ? `SELECT * FROM ${cfg.table} WHERE ${keys.map((k) => `${k} = ?`).join(' AND ')} ORDER BY ${cfg.order}`
    : `SELECT * FROM ${cfg.table} ORDER BY ${cfg.order}`;
  return prepare(sql).all(...keys.map((k) => where[k]));
}

// 表实际列名（PRAGMA 一次，按表缓存）。用途：把「这个过滤参数在这一张表里根本不存在」变成干净的 400，
// 而不是让 SQLite 的 `no such column: xxx` 原样回给客户端（作者看不懂，而且泄露库结构）。
// ⚠ 只做「列存在性」判断，不改变任何现有可用过滤的语义。
const TABLE_COLUMNS = new Map();
function tableHasColumn(resource, field) {
  const cfg = RESOURCE_CONFIG[resource];
  if (!cfg) return false;
  let cols = TABLE_COLUMNS.get(cfg.table);
  if (!cols) {
    cols = new Set(prepare(`PRAGMA table_info(${cfg.table})`).all().map((c) => String(c.name)));
    TABLE_COLUMNS.set(cfg.table, cols);
  }
  return cols.has(field);
}

function coerceValue(resource, field, value) {
  if (value !== undefined && value !== null) return value;
  const defaults = RESOURCE_CONFIG[resource]?.defaults || {};
  return field in defaults ? defaults[field] : null;
}

// 新建与更新的取值语义必须分开：新建可以把缺省/空值落成默认值，更新里出现的
// chapters.content 只能是字符串——否则 null 会被 coerceValue 换成新建默认的 ''，
// 绕过空正文护栏与快照/时态判定（NS-001：三条保护路径各自判 typeof === 'string'）。
function normalizeValue(resource, field, value, { forInsert = true } = {}) {
  let v;
  if (forInsert) {
    v = coerceValue(resource, field, value);
  } else if (resource === 'chapters' && field === 'content') {
    if (typeof value !== 'string') {
      const err = new Error('正文 content 必须是字符串（省略 content 才表示保持原值；不支持 null/数字/对象）');
      err.code = 'INVALID_CONTENT_TYPE';
      throw err;
    }
    v = value;
  } else if (value === undefined || value === null) {
    const defaults = RESOURCE_CONFIG[resource]?.defaults || {};
    v = field in defaults ? defaults[field] : null;
  } else {
    v = value;
  }
  if (resource === 'api_configs' && field === 'model') {
    v = normalizeModel(v);
  }
  if (NUMERIC_FIELDS.has(field)) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return v;
}

/**
 * 章节父子环写侧校验（NS-009）：把 parent_id 指向某章时沿候选父链上溯——
 * 命中自身/后代（会成环）或撞上一个既有的旧环，一律拒绝。
 * 调用发生在通用 CRUD 的 withTx 事务内，与随后的 INSERT/UPDATE 同生共死。
 */
function assertChapterParentAcyclic(chapterId, parentId) {
  const selfId = chapterId === null || chapterId === undefined ? null : Number(chapterId);
  const nid = Number(parentId);
  if (!Number.isInteger(nid) || nid <= 0) throw new Error('父章节 id 必须是正整数');
  if (selfId !== null && nid === selfId) throw new Error('章节不能把自己的 id 设为父章节');
  const visited = new Set();
  let cursor = nid;
  while (cursor !== null && cursor !== undefined) {
    if (visited.has(cursor)) throw new Error('章节父子关系已存在循环，拒绝写入');
    if (selfId !== null && cursor === selfId) throw new Error('章节父子关系不能形成循环（不能挂到自己的后代下）');
    visited.add(cursor);
    if (visited.size > 10000) throw new Error('章节父子链过深，拒绝写入');
    const row = prepare('SELECT parent_id FROM chapters WHERE id = ?').get(cursor);
    if (!row) break;
    cursor = row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id);
  }
}

// 跨作品引用一致性校验：引用 id 必须存在且与目标 work_id 同作品，防止把 A 作品的数据写进 B 作品。
function validateOwnership(resource, data) {
  const wid = Number(data.work_id) || null;
  const check = (table, id, label) => {
    if (id === undefined || id === null || id === '') return;
    const nid = Number(id);
    // P11：以前这里对非法数字 `return`（静默跳过）——于是 volume_id='abc' 会以 NULL 落库，
    // 跨作品/不存在的外键也只在恰好能转成整数时才被检查。现在"给了但不是正整数"直接 400。
    if (!Number.isInteger(nid) || nid <= 0) throw new Error(`${label} id 必须是正整数`);
    const row = prepare(`SELECT work_id FROM ${table} WHERE id = ?`).get(nid);
    if (!row) throw new Error(`${label}不存在`);
    if (wid !== null && Number(row.work_id) !== wid) throw new Error(`${label}不属于该作品`);
  };
  if (resource === 'chapters') {
    check('volumes', data.volume_id, '卷');
    check('plotlines', data.plotline_id, '剧情线');
    check('chapters', data.parent_id, '父章节');
  } else if (resource === 'plotline_characters') {
    check('plotlines', data.plotline_id, '剧情线');
    check('characters', data.character_id, '角色');
  } else if (resource === 'relations') {
    check('characters', data.from_character_id, '角色A');
    check('characters', data.to_character_id, '角色B');
  } else if (resource === 'terms') {
    check('categories', data.category_id, '分类');
  }
}

// API Key 掩码（NS-023）：短凭证整体隐藏，不保留任何原始字符；长值只露末尾 4 位用于辨识。
// 旧实现 9/10 位时前 6 + 后 4 覆盖了全部字符，等于明文回显；且 11 位以上也暴露了前 6 位。
const MASK_PREFIX = '••••••…';
function maskApiKey(key) {
  const k = String(key ?? '');
  if (!k) return '';
  if (k.length <= 16) return MASK_PREFIX;
  return `${MASK_PREFIX}${k.slice(-4)}`;
}

function insertRow(resource, data) {
  const cfg = RESOURCE_CONFIG[resource];
  if (!cfg) return null;
  // D4：作品名称必填（后端兜底，前端同样拦截）
  if (resource === 'works' && !String(data.title ?? '').trim()) {
    throw new Error('作品名称不能为空');
  }
  validateOwnership(resource, data);
  if (resource === 'chapters' && data.parent_id !== undefined && data.parent_id !== null && data.parent_id !== '') {
    assertChapterParentAcyclic(null, data.parent_id);
  }
  const values = cfg.fields.map((f) => normalizeValue(resource, f, data[f], { forInsert: true }));
  const sql = `INSERT INTO ${cfg.table} (${cfg.fields.join(',')}) VALUES (${cfg.fields.map(() => '?').join(',')})`;
  const info = prepare(sql).run(...values);
  return Number(info.lastInsertRowid);
}

function updateRow(resource, id, data) {
  const cfg = RESOURCE_CONFIG[resource];
  if (!cfg) return null;
  // D4：编辑作品时也不允许把标题清空
  if (resource === 'works' && data.title !== undefined && !String(data.title ?? '').trim()) {
    throw new Error('作品名称不能为空');
  }
  // NS-001：content 出现时必须为字符串（缺字段才表示保持原值）。
  if (resource === 'chapters' && data.content !== undefined && typeof data.content !== 'string') {
    const err = new Error('正文 content 必须是字符串（省略 content 才表示保持原值；不支持 null/数字/对象）');
    err.code = 'INVALID_CONTENT_TYPE';
    throw err;
  }
  const present = cfg.fields.filter((f) => data[f] !== undefined);
  // api_configs 的 api_key 传 null 表示「不修改」（掩码回显场景：用户未改动 key 时前端传 null）。
  if (resource === 'api_configs' && data.api_key === null) {
    const idx = present.indexOf('api_key');
    if (idx >= 0) present.splice(idx, 1);
  }
  const isWorkless = resource === 'works' || resource === 'api_configs';
  const existing = prepare(`SELECT * FROM ${cfg.table} WHERE id = ?`).get(id);
  if (!existing) return 0;
  if (present.length === 0) {
    const err = new Error('请求体没有可更新的字段（空更新）');
    err.code = 'EMPTY_UPDATE';
    throw err;
  }
  // NS-002：通用更新禁止隐式换书——只改子章/父章/卷的 work_id 会让旧引用留在另一本书，
  // 删除原书时经外键/级联波及他人的书。原值（或不传）允许；迁移应走专用事务流程。
  if (!isWorkless && data.work_id !== undefined) {
    const nextWid = Number(data.work_id);
    if (!Number.isInteger(nextWid) || nextWid <= 0) throw new Error('work_id 必须是正整数');
    if (nextWid !== Number(existing.work_id)) {
      const err = new Error('不允许通过通用更新改变作品归属（禁止跨书挂接）');
      err.code = 'CROSS_WORK_REASSIGN';
      throw err;
    }
  }
  const baseWorkId = isWorkless ? null : Number(existing.work_id) || null;
  // 引用校验必须基于「旧行 + 本次改动」合并后的最终行：只看显式给出的字段会漏掉
  // 只改归属 id 而旧引用仍留在另一本书的情况（NS-002）。
  validateOwnership(resource, { ...existing, ...data, work_id: baseWorkId });
  // NS-009：只在确实改动父章节时查环；合法同书移动（位置/卷/父章）照常放行。
  if (resource === 'chapters' && data.parent_id !== undefined && data.parent_id !== null && data.parent_id !== '') {
    assertChapterParentAcyclic(id, data.parent_id);
  }
  // P1-01：章节通用 PUT 同时推进 updated_at，使前端 _if_updated_at 乐观锁的锁值随每次保存前进；
  // 否则锁基准值永远相等，双窗口并发保存会静默覆盖（后写覆盖先写）而不是触发 409。
  const touchUpdatedAt = resource === 'chapters';
  const sql = `UPDATE ${cfg.table} SET ${present.map((f) => `${f} = ?`).join(', ')}${touchUpdatedAt ? ', updated_at = ?' : ''} WHERE id = ?`;
  const info = prepare(sql).run(
    ...present.map((f) => normalizeValue(resource, f, data[f], { forInsert: false })),
    ...(touchUpdatedAt ? [now()] : []),
    id
  );
  return Number(info.changes);
}

function deleteRow(resource, id) {
  const cfg = RESOURCE_CONFIG[resource];
  if (!cfg) return false;
  const info = prepare(`DELETE FROM ${cfg.table} WHERE id = ?`).run(id);
  return Number(info.changes) > 0;
}

// ---------- search ----------
// 多关键词检索：全部关键词 AND 匹配；标题/名称命中权重最高（×3），标签/身份次之（×2），
// 内容命中兜底；按得分排序取前 20，片段围绕最早命中的关键词截取。
//
// P15（2026-10-18）：
//   ① LIKE 里的 `%`/`_`/`\` 必须转义（配 `ESCAPE '\'`）——旧实现把用户输入直接拼进 `%…%`，
//      "100%" 会被当成通配符，搜出全部记录；
//   ② 候选集**先按相关度排序再截断**。旧实现是裸 `LIMIT 200`（无 ORDER BY）：表里第 201 行
//      以后的高分记录永远进不了候选集，这正是"高相关结果被前 200 条挤掉"的根因。
//      排序表达式与下方 scoreRow 同权（只用于决定谁进入候选集；跨表全局 Top20 仍在 JS 里做）。
function search(q, workId) {
  const empty = { terms: [], chapters: [], characters: [], plotlines: [], world_entries: [], relations: [] };
  if (!q) return empty;
  const keywords = String(q).toLowerCase().split(/\s+/).map((k) => k.trim()).filter(Boolean).slice(0, 5);
  if (!keywords.length) return empty;
  const CANDIDATE_LIMIT = Math.max(200, Math.min(20000, Number(process.env.NOVELSTUDIO_SEARCH_CANDIDATE_LIMIT) || 2000));

  const queryRows = (table, fields, extra = '') => {
    const conds = keywords.map(() => `(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(' OR ')})`).join(' AND ');
    const whereParams = keywords.flatMap((k) => fields.map(() => likeContainsPattern(k)));
    const scoreExpr = keywords.map(() => fields.map((f, i) => {
      const w = i === 0 ? 3 : 1;
      return `(CASE WHEN lower(${f}) = ? THEN ${300 * w} WHEN substr(lower(${f}),1,length(?)) = ? THEN ${150 * w} ELSE ${20 * w} END)`;
    }).join(' + ')).join(' + ');
    const scoreParams = keywords.flatMap((k) => fields.flatMap(() => [k, k, k]));
    const args = [...whereParams];
    if (workId) args.push(workId);
    args.push(...scoreParams, CANDIDATE_LIMIT);
    const sql = `SELECT * FROM ${table} WHERE ${conds}${workId ? ' AND work_id = ?' : ''}${extra}`
      + ` ORDER BY (${scoreExpr}) DESC, id ASC LIMIT ?`;
    return prepare(sql).all(...args);
  };

  // 字段权重：名称/标题 ×3，标签/身份 ×2，其它 ×1；全词相等 > 前缀 > 包含。
  const scoreRow = (row, fields) => {
    let score = 0;
    for (const k of keywords) {
      for (const f of fields) {
        const v = String(row[f] || '').toLowerCase();
        if (!v) continue;
        if (v === k) score += 100 * (f === fields[0] ? 3 : 1);
        else if (v.startsWith(k)) score += 50 * (f === fields[0] ? 3 : 1);
        else if (v.includes(k)) score += 10 * (f === fields[0] ? 3 : 1);
      }
    }
    return score;
  };

  // 在纯文本里找所有关键词中最早出现的位置，围绕它截片段（多关键词时能定位到最相关的词）。
  const snippetAny = (text, fallback = '') => {
    const plain = plainText(text);
    if (!plain) return fallback ? plainText(fallback).slice(0, 60) : '';
    let best = -1; let bestLen = 0;
    for (const k of keywords) {
      const idx = plain.toLowerCase().indexOf(k);
      if (idx >= 0 && (best < 0 || idx < best)) { best = idx; bestLen = k.length; }
    }
    if (best < 0) return plain.slice(0, 60);
    const start = Math.max(0, best - 30);
    const len = Math.min(80, Math.max(30, bestLen + 40));
    return (start > 0 ? '…' : '') + plain.slice(start, start + len) + (start + len < plain.length ? '…' : '');
  };

  const rank = (rows, fields, sortKey) => rows
    .map((r) => ({ row: r, score: scoreRow(r, fields) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || String(a.row[sortKey] || '').localeCompare(String(b.row[sortKey] || ''), 'zh'))
    .slice(0, 20)
    .map((x) => x.row);

  const terms = rank(
    queryRows('terms', ['title', 'tags', 'substr(content,1,2000)']).map((t) => ({ ...t, type: 'term' })),
    ['title', 'tags', 'content'], 'title'
  ).map((t) => ({ ...t, snippet: snippetAny(t.content) }));

  const chapters = rank(
    queryRows('chapters', ['title', 'summary', 'substr(content,1,4000)', 'substr(blueprint_json,1,3000)']).map((c) => ({ ...c, type: 'chapter' })),
    ['title', 'summary', 'content', 'blueprint_json'], 'title'
  ).map((c) => ({ ...c, snippet: snippetAny(c.content, c.summary) }));

  // NR-12：归档角色不是活跃实体，搜索默认不命中（仍可在设定库按归档筛选查看）。
  const characters = rank(
    queryRows('characters', ['name', 'identity', 'personality', 'background', 'status'], ' AND COALESCE(archived, 0) = 0').map((c) => ({ ...c, type: 'character' })),
    ['name', 'identity', 'personality', 'background', 'status'], 'name'
  );

  const plotlines = rank(
    queryRows('plotlines', ['title', 'summary']).map((p) => ({ ...p, type: 'plotline' })),
    ['title', 'summary'], 'title'
  ).map((p) => ({ ...p, snippet: snippetAny(p.summary) }));

  // P3：人物关系此前不在检索范围内——而「人物关系」层会把描述截到 160 字，裁掉却查不回。
  // 关系行只存角色 id，这里补上双方姓名，检索结果才对模型可读。
  const charNames = new Map();
  if (workId) {
    for (const c of prepare('SELECT id, name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0').all(workId)) charNames.set(c.id, c.name);
  }
  const relations = rank(
    queryRows('character_relations', ['relation', 'substr(description,1,2000)']).map((r) => ({
      ...r, type: 'relation',
      from_name: charNames.get(r.from_character_id) || `#${r.from_character_id}`,
      to_name: charNames.get(r.to_character_id) || `#${r.to_character_id}`
    })),
    ['relation', 'description'], 'relation'
  ).map((r) => ({ ...r, snippet: snippetAny(r.description) }));

  // P3：世界观词条此前**不在检索范围内**——而「激活的世界观设定」层是单次被裁最多的层
  // （压力数据实测单次裁掉 15,359 字）。裁剪掉却查不回，直接违反契约 I4。
  const worldEntries = rank(
    queryRows('world_entries', ['title', 'keywords', 'substr(content,1,2000)']).map((w) => ({ ...w, type: 'world_entry' })),
    ['title', 'keywords', 'content'], 'title'
  ).map((w) => ({ ...w, snippet: snippetAny(w.content) }));

  return { terms, chapters, characters, plotlines, world_entries: worldEntries, relations };
}

// 🐞 运行追踪：给关键词检索加函数级节点（耗时归因到具体函数，而不是只看 SQL 层）。
search = traceFn('search（关键词检索）', search, { kind: 'db', slowMs: 200 });

// ---------- AI ----------
function chatCompletionsUrl(baseUrl) {
  let base = String(baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  // 归一化：剥离可能存在的 /v1 与 /chat/completions 尾缀，再统一加回，保证拼接幂等，
  // 避免「base 以 /chat/completions 结尾时回退得到 .../chat/completions/v1/chat/completions」这类畸形地址。
  base = base.replace(/(\/v1)?\/chat\/completions$/i, '').replace(/\/v1$/i, '');
  return `${base}/chat/completions`;
}

// 模型名、已知模型表、思考强度白名单与归一化函数**全部来自 ai/policy.mjs**（P4 单点策略表）。
// 本文件不再自行定义这些取值——历史上它们在前端/后端/harness.js 各有一份，且注释与实现已经漂移。
// 这里保留同名局部绑定只是为了不动既有调用点；要改分工，改 policy.mjs。
const QUALITY_AI_MODEL = resolveModel('quality');
const DEEPSEEK_REASONING_EFFORTS = new Set(EFFORTS);
const normalizeReasoningEffort = normalizeEffort;

// 思考控制字段只有 DeepSeek 官方端点认。第三方 OpenAI 兼容服务可能因未知字段直接 400，
// 因此对自定义 base_url 不下发（模型名仍照常转发），避免把用户的第三方配置打挂。
function isDeepSeekEndpoint(baseUrl) {
  try {
    const host = new URL(String(baseUrl || 'https://api.deepseek.com')).hostname.toLowerCase();
    return host === 'deepseek.com' || host.endsWith('.deepseek.com');
  } catch (_) {
    return false;
  }
}

// 把归一化后的强度翻译成 OpenAI 格式请求体。注意设置层与线上格式取值不同：
// 强度用 reasoning_effort（low/high/max），关闭思考用 thinking.type=disabled
// —— `off` 并不是合法的 reasoning_effort 值（依据：DeepSeek API 文档《思考模式》）。
// 思考模式默认开启且 effort 默认 high，因此不传即为默认强度。
function applyReasoningEffort(body, effort) {
  if (effort === 'off') body.thinking = { type: 'disabled' };
  else if (effort) body.reasoning_effort = effort;
  return body;
}

// 单次输出上限的**默认值**：以前非法/缺失的 max_tokens 会回落到 39 万（模型上下文窗口大小），
// 等于把"上下文长度"当"单次输出上限"去请求——既贵，又让思考 token 把正文挤成截断稿。
// 默认给 8192；调用方显式传值仍按下面的 MAX_SANE_OUTPUT_TOKENS 截顶，安全语义不变。
const DEFAULT_OUTPUT_TOKENS = 8192;
// 单次输出上限的**硬顶**：模型的上下文窗口有 39 万 token，不等于应该请求 39 万输出。
// 历史事故：api_configs.max_tokens 被填成 393216，于是所有未显式传值的调用都在请求 39 万输出
// （思考 token 与正文共用预算 → 正文被挤成截断稿，且单次计费上限被抬到无意义的高度）。
// 这里把"能请求"与"该请求"分开：任何来源的 max_tokens 都先按 32768 截顶。
const MAX_SANE_OUTPUT_TOKENS = 32768;
// 直连单次请求的超时（思考模式 + 大 max_tokens 可能耗时较长，放宽避免中途 abort）。
// ⚠️ 它必须与 ai/policy.mjs 的 LONG_AI_TIMEOUT_MS **同源**：前端的直连长生成就是按
// longAiTimeout() 在等的（public/app.js 的 directAIWrite / runPipelineStage）。
// 若这里写死 30 分钟而策略表被调大，直连路径会在旧上限处静默 abort，
// 报错形态（AbortError）看起来像网络故障 —— 2026-09-18 第四轮重审把这条也收回单点。
const AI_REQUEST_TIMEOUT_MS = LONG_AI_TIMEOUT_MS;

// Host Contract 版本：插件阶段的稳定宿主契约（见 docs/host-contract.md 与 docs/host-contract.v1.json）。
// 为什么要有它：插件要能**在运行时**判断自己面对的是哪一版宿主契约，而不是靠"应该没变"的假设。
// 版本变化必须走主体变更流程（质量门 + 行为门 + 兼容门），不是随手加个字段；
// 三处（本常量 / fixture / 文档）由 .p1-baseline/test-host-contract.mjs 互锁，漂移会报红。
// 1.0.0 → 1.1.0：附加式扩展（门控层 story_state + 10 张新表 + 17 条状态端点 + 8 个插件工具）。
// 旧字段语义、预算常量、层顺序与默认生成路径**均未改变**——逐字节基线 50/50 复验过。
// 1.13.0 → 1.14.0：附加式（T2 保存接线）——新增作者侧 /api/novel/state/proposal-groups（本章统一提案组）、
// /proposal-groups/:id/apply（作者一次确认，原子）、/api/novel/state/analyze（作者显式分析）与 /state/correct（手工更正命令化）；
// 插件工具/端点面不变；未开启 temporal_enabled 的作品零写入。
// 1.14.0 → 1.15.0：附加式（T3 全下游复核）——新增作者侧 GET/POST /api/novel/state/impact
// （影响报告 / 显式全下游复核；确认根事实后自动触发 analyze 运行，未开启自动分析的作品不触发）；
// 只分析与标记、不生成正文；插件工具/端点面不变，无新表。
// 1.15.0 → 1.16.0：附加式（T4 按钮驱动逐章重建）——新增作者侧 GET /api/novel/state/repair 与
// POST /api/novel/state/repair/{start,resume,cancel,apply,revert}；启动/应用各消费一次性作者审批
// （repair_run_start / repair_run_apply），候选只进工作线，apply 才原子切换正式正文并可 revert；
// 插件工具/端点面不变，无新表。
// 1.16.0 → 1.17.0：附加式（T5 时态上下文全链路）——GET /api/novel/context 与 GET /api/ai_context
// 新增可选参数 boundary / commit_id / worldline_id / perspective / pov_character_id（默认值与原行为逐字节一致），
// 响应新增 additive 字段 temporal_context；GET /api/novel/events、GET /api/novel/foreshadows、
// POST /api/novel/consistency、GET /api/search 在显式给出 chapter_id 时按同一时态游标过滤并附 temporal_filter；
// 时态状态版本进入上下文缓存外部版本串（状态推进即失效缓存）；未开启 temporal_enabled 的作品零变化。
// 1.17.0 → 1.18.0：附加式（T6 独立导航与章末状态面板）——新增作者侧只读 GET /api/novel/state/revision
// （候选修订预览：归属校验、找不到 404、不写任何状态）；前端五组页面拆为独立路由（rules/style/story-state/
// branch/rebuild，旧键 st 保留兼容别名），章末状态面板位于正文编辑区之外（不进正文导出 / 字数统计），
// 影响与逐章重建界面全部走真实 API + 一次性作者审批；插件工具/端点面不变，无新表。
// 1.18.0 → 1.19.0：附加式（T7 存量重建与迁移门禁）——新增作者侧 GET /api/novel/state/backfill（只读进度：
// 迁移状态 / 逐章状态机 / 预算 / bootstrap 候选）与 POST /api/novel/state/backfill/{step,confirm}、
// POST /api/novel/state/backfill/bootstrap/{plan,decide}（step 冻结修订并返回抽取请求或登记候选，不调用模型；
// confirm / bootstrap 是作者动作，模型侧 403；确认前不写任何正式状态）。PUT /api/novel/state/temporal 启用
// 改为迁移门禁（缺表/缺索引 → 503，不吞错误继续跑），启用即登记迁移版本，响应新增 migration 与首次启用的
// enable_scope（预算 + 待重建范围）；未开启作品不触发额外模型调用、旧上下文不变；插件工具/端点面不变，无新表。
const HOST_CONTRACT_VERSION = '1.25.0';

// 非流式 AI 响应的字节上限（P09，2026-10-18）。
// 旧实现直接 `await resp.text()`：provider 返回异常大响应（或错误页）时，进程会把整段
// 读进内存。上限按现有最大合法输出留足余量（默认 8MB），可用环境变量覆盖以便现场调整。
const MAX_AI_RESPONSE_BYTES = Math.max(
  256 * 1024,
  Number(process.env.NOVELSTUDIO_MAX_AI_RESPONSE_BYTES) || 8 * 1024 * 1024
);

/**
 * 读取非流式 AI 响应，按字节限额；超限立即中止并抛 `AI_RESPONSE_TOO_LARGE`。
 * 同时覆盖两类对端：声明了 Content-Length 的（立即拒绝，不读 body）与 chunked（边读边计）。
 */
async function readAIResponseText(resp, maxBytes = MAX_AI_RESPONSE_BYTES) {
  const tooLarge = (received) => {
    const err = new Error(`AI 响应过大（${received} 字节 > 上限 ${maxBytes} 字节），已中止读取`);
    err.code = 'AI_RESPONSE_TOO_LARGE';
    err.status = 502;
    return err;
  };
  const declared = Number(resp.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    try { await resp.body?.cancel(); } catch (_) { /* 已关闭 */ }
    throw tooLarge(declared);
  }
  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge(Buffer.byteLength(text, 'utf8'));
    return text;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        try { await reader.cancel(); } catch (_) { /* 已中止 */ }
        throw tooLarge(received);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_) { /* 已释放 */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

// 调用 OpenAI 兼容的 Chat Completions 接口，带超时与 URL 自动回退。
async function callAI(config, messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('AI 请求缺少 messages 数组');
  }
  for (const m of messages) {
    if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
      throw new Error('messages 格式错误：每个消息必须包含 role 和 content');
    }
  }
  // P16：URL 与凭证位置的信任边界（作者配置了非法地址 → 400，而不是把 key 发出去）。
  const providerCheck = validateProviderBaseUrl(config.base_url || 'https://api.deepseek.com');
  if (!providerCheck.ok) {
    const err = new Error(providerCheck.reason);
    err.status = 400;
    throw err;
  }
  const base = String(config.base_url || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const rawMaxTokens = options.max_tokens ?? config.max_tokens ?? 4096;
  const maxTokens = Number.isFinite(Number(rawMaxTokens))
    ? Math.min(Math.max(1, Math.floor(Number(rawMaxTokens))), MAX_SANE_OUTPUT_TOKENS)
    : DEFAULT_OUTPUT_TOKENS;
  const body = {
    model: normalizeModel(config.model || MODELS.fast),
    messages,
    temperature: options.temperature ?? config.temperature ?? 0.8,
    max_tokens: maxTokens,
    stream: false
  };
  // 按需下发思考强度；未指定时沿 DeepSeek 默认（开启，effort=high）。
  const effort = normalizeReasoningEffort(options.reasoning_effort);
  if (effort && isDeepSeekEndpoint(config.base_url)) applyReasoningEffort(body, effort);

  const doPost = async (url) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), AI_REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.api_key}`
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        // P16：不跟随重定向——provider 不能把 Authorization 转发到另一个主机。
        redirect: 'error'
      });
      const text = await readAIResponseText(resp);
      let data = null;
      let parsedJson = false;
      try { data = JSON.parse(text); parsedJson = true; } catch { data = null; }
      if (!resp.ok) {
        // 错误分类统一走共享分类器（NS-027）：Model not found 等业务错误不得触发备用 URL 重发。
        // 非 JSON 错误页不回显 HTML 原文，只给出类别与 HTTP 状态（NS-025）。
        const classified = parsedJson
          ? classifyProviderError({ status: resp.status, data, fallbackEligible: true })
          : classifyProviderError({ status: resp.status, message: `提供商返回了非 JSON 错误响应（HTTP ${resp.status}）`, fallbackEligible: true });
        const err = makeProviderError(classified, { status: resp.status || 502, url });
        err.detail = parsedJson ? data : null;
        throw err;
      }
      if (!parsedJson) {
        const err = makeProviderError({
          kind: 'invalid_response', code: 'AI_INVALID_RESPONSE', fallbackAllowed: false,
          detail: `提供商返回的不是合法 JSON（HTTP ${resp.status}，可能是代理页/登录页/HTML）`,
        }, { status: 502, url });
        throw err;
      }
      if (hasProviderError(data)) {
        const classified = classifyProviderError({ status: 200, data, fallbackEligible: false });
        const err = makeProviderError(classified, { status: 502, url });
        err.detail = data;
        throw err;
      }
      const completion = extractCompletionContent(data);
      if (!completion.ok) {
        const err = makeProviderError(completion, { status: 502, url });
        err.detail = data;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timeout);
    }
  };

  const primary = chatCompletionsUrl(base);
  let okModel = body.model;
  const doPostTraced = async (url) => {
    // ⚠️ t0 必须用 traceNow()（追踪专用单调时钟）。曾经这里写 Date.now()，
    // 与 debug-trace 的 hrtime 基准相减得到 -1.787e12ms 的负数耗时。
    const t0 = traceNow();
    try {
      const data = await doPost(url);
      // Token 采集：之前只取 content，provider 返回的 usage 被整个丢弃；
      // 这里把它挂到运行追踪的 AI 节点上（直连通道是唯一能拿到 usage 的通道）。
      okModel = data?.model || okModel;
      traceAI('callAI', {
        t0, usage: data?.usage || null, model: okModel, endpoint: url, stream: false,
        messageStats: messages.map((m) => ({ role: m.role, chars: typeof m.content === 'string' ? m.content.length : 0 })),
        result: data?.choices?.[0]?.message?.content ?? data
      });
      return data;
    } catch (e) {
      traceAI('callAI', { t0, usage: null, model: okModel, endpoint: url, stream: false, status: 'error', error: e });
      throw e;
    }
  };
  try {
    return await doPostTraced(primary);
  } catch (e) {
    // 归一化出另一种路径形态：/v1/chat/completions ↔ /chat/completions
    const alt = /\/v1\/chat\/completions$/i.test(primary)
      ? primary.replace(/\/v1\/chat\/completions$/i, '/chat/completions')
      : primary.replace(/\/chat\/completions$/i, '/v1/chat/completions');
    if (alt === primary) throw e;
    // 只有共享分类器判定为“明确路径不兼容”的错误才允许有界回退一次。
    if (!e || e.fallbackAllowed !== true) throw e;
    traceEvent('note', 'callAI URL 回退重试', { code: { file: 'server.js', line: null, func: 'callAI' }, urls: [primary, alt] });
    try {
      return await doPostTraced(alt);
    } catch (e2) {
      if (e2 && typeof e2 === 'object') { e2.attempts = [primary, alt]; e2.fallback_attempted = true; }
      throw e2;
    }
  }
}

// 流式调用 OpenAI 兼容 Chat Completions（SSE）：边生成边回调 onDelta(delta, fullText)。
// 返回完整拼接文本；与 callAI 共用 URL 形态回退；客户端断开由调用方通过 options.signal 中止。
async function callAIStream(config, messages, options = {}, onDelta) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('AI 请求缺少 messages 数组');
  }
  for (const m of messages) {
    if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
      throw new Error('messages 格式错误：每个消息必须包含 role 和 content');
    }
  }
  const base = String(config.base_url || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const rawMaxTokens = options.max_tokens ?? config.max_tokens ?? 4096;
  const maxTokens = Number.isFinite(Number(rawMaxTokens))
    ? Math.min(Math.max(1, Math.floor(Number(rawMaxTokens))), MAX_SANE_OUTPUT_TOKENS)
    : DEFAULT_OUTPUT_TOKENS;
  const body = {
    model: normalizeModel(config.model || MODELS.fast),
    messages,
    temperature: options.temperature ?? config.temperature ?? 0.8,
    max_tokens: maxTokens,
    stream: true,
    // Token 采集：OpenAI 兼容的流式接口默认不回 usage，需要显式索取（最后一个 chunk 带 usage、choices 为空）。
    // 只对官方 DeepSeek 端点下发，避免第三方兼容网关因未知字段拒绝整个写作请求。
    ...(isDeepSeekEndpoint(config.base_url) ? { stream_options: { include_usage: true } } : {})
  };
  // 流式成文是质量最敏感的路径，同样按需下发思考强度。
  const effort = normalizeReasoningEffort(options.reasoning_effort);
  if (effort && isDeepSeekEndpoint(config.base_url)) applyReasoningEffort(body, effort);

  let streamUsage = null; // 流式最后一个 chunk 带回的 usage（Token 采集用）
  let finishReason = null; // 上游 choices[0].finish_reason；缺失保持 null，绝不推断成 stop
  let finishObserved = false;
  let streamTerminatedNormally = false; // 收到 [DONE] 才算传输正常结束
  const streamModel = body.model;
  // 未完成帧（单行）上限：避免对端持续发送无换行数据把缓冲撑爆（NS-026）。
  const MAX_STREAM_LINE_CHARS = Math.min(MAX_AI_RESPONSE_BYTES, 1024 * 1024);

  const doStream = async (url) => {
    const controller = new AbortController();
    // 🧠 "模型正在思考"每个流只报一次：DeepSeek 的思考是以 `delta.reasoning_content` 分片下发的，
    // 此前这些帧被整个忽略 —— 于是长时间思考期间客户端一帧都收不到，界面上看起来就是卡死。
    // 只上报"进入思考"这一个相位，**不转发思考内容本身**（不外泄推理过程，也不增加传输量）。
    //
    // 2026-10-02 补充：只报一次还不够 —— 实测成文轮的首字延迟 25s（思考 4362 tokens），
    // 这 25 秒里进度卡停在"模型正在思考…"一动不动，看起来仍然是卡死。现在在思考期间
    // **按秒数下发心跳**（同样不转发思考内容，只带"已思考 N 秒 / 思考了 M 字"这种规模量），
    // 让作者能看出任务在推进。心跳只在思考阶段存在，首个正文 delta 到达即自行停止。
    let thinkingNotified = false;
    let thinkingStartedAt = 0;
    let reasoningChars = 0;
    let thinkingHeartbeat = null;
    const timeout = setTimeout(() => controller.abort(), AI_REQUEST_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    if (options.signal) options.signal.addEventListener('abort', onAbort);
    let full = '';
    let fullBytes = 0;
    let totalBytes = 0;
    let outputReceived = false;
    let streamError = null; // 一旦成立（提供商 error/损坏帧/超限/截断）不得被后续 stop 或 [DONE] 洗掉
    let usageNotified = false;
    const notifyUsage = () => {
      if (usageNotified) return;
      usageNotified = true;
      if (streamUsage && typeof options.onUsage === 'function') options.onUsage(streamUsage);
    };
    const failStream = (spec) => { if (!streamError) streamError = spec; };
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.api_key}`
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        // P16：流式通道同样不跟随重定向（凭证不能经 302 转发到别的主机）。
        redirect: 'error'
      });
      if (!resp.ok || !resp.body) {
        if (resp.ok && !resp.body) {
          throw makeProviderError({
            kind: 'invalid_response', code: 'AI_INVALID_RESPONSE', fallbackAllowed: false,
            detail: `提供商返回了空响应体（HTTP ${resp.status}）`,
          }, { status: 502, url });
        }
        // NS-026：错误页也按与非流路径等价的字节上限读取，不再用无界 resp.text()。
        let text = '';
        try {
          text = await readAIResponseText(resp, MAX_AI_RESPONSE_BYTES);
        } catch (readErr) {
          if (readErr && readErr.code === 'AI_RESPONSE_TOO_LARGE') {
            throw makeProviderError({
              kind: 'response_too_large', code: 'AI_RESPONSE_TOO_LARGE', fallbackAllowed: false,
              detail: readErr.message || 'AI 错误响应过大，已中止读取',
            }, { status: 502, url });
          }
          const classified = classifyProviderError({
            status: resp.status,
            message: `读取提供商错误响应失败：${String(readErr?.message || readErr || '')}`,
            fallbackEligible: true,
          });
          throw makeProviderError(classified, { status: resp.status || 502, url });
        }
        let data = null;
        let parsed = false;
        try { data = JSON.parse(text); parsed = true; } catch { data = null; }
        const classified = parsed
          ? classifyProviderError({ status: resp.status, data, fallbackEligible: true })
          : classifyProviderError({ status: resp.status, message: `提供商返回了非 JSON 错误响应（HTTP ${resp.status}）`, fallbackEligible: true });
        const err = makeProviderError(classified, { status: resp.status || 502, url });
        err.detail = parsed ? data : null;
        throw err;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let pendingEvent = '';
      const processLine = (rawLine) => {
        const line = String(rawLine || '').replace(/\r$/, '');
        const trimmed = line.trim();
        if (!trimmed) { pendingEvent = ''; return false; }
        if (/^event\s*:/i.test(line)) {
          pendingEvent = line.slice(line.indexOf(':') + 1).trim().toLowerCase();
          return false;
        }
        if (!line.startsWith('data:')) return false;
        const payload = line.slice(5).trim();
        if (!payload) return false;
        if (payload === '[DONE]') { streamTerminatedNormally = true; pendingEvent = ''; return false; }
        const isErrorEvent = pendingEvent === 'error';
        pendingEvent = '';
        let evt;
        try { evt = JSON.parse(payload); } catch (_) {
          // NS-019：不可解析的数据帧是协议错误，不能静默丢弃后让 stop 把残稿洗成正常完成。
          if (isErrorEvent) {
            failStream({ kind: 'provider_error', code: 'AI_STREAM_PROVIDER_ERROR', detail: `提供商流式错误事件：${payload.slice(0, 300)}` });
          } else {
            failStream({ kind: 'malformed_frame', code: 'AI_STREAM_MALFORMED_FRAME', detail: '提供商流式数据帧损坏（不是合法 JSON），内容可能缺段' });
          }
          return false;
        }
        if (!evt || typeof evt !== 'object' || Array.isArray(evt)) {
          failStream({ kind: 'malformed_frame', code: 'AI_STREAM_MALFORMED_FRAME', detail: '提供商流式数据帧格式不合法，内容可能缺段' });
          return false;
        }
        if (hasProviderError(evt) || isErrorEvent) {
          if (isErrorEvent && !hasProviderError(evt)) {
            const detail = String(evt.message || evt.detail || '提供商在流式响应中返回了 error 事件').slice(0, 600);
            failStream({ kind: 'provider_error', code: 'AI_STREAM_PROVIDER_ERROR', detail });
          } else {
            const classified = classifyProviderError({ status: 200, data: evt, fallbackEligible: false });
            failStream({
              kind: classified.kind,
              code: classified.code === 'AI_PROVIDER_ERROR' ? 'AI_STREAM_PROVIDER_ERROR' : classified.code,
              detail: classified.detail || '提供商在流式响应中返回了错误事件',
            });
          }
        }
        // 终止原因：只记录上游真实给出的值；兼容端点缺字段时保持 null。
        const fr = evt?.choices?.[0]?.finish_reason;
        if (typeof fr === 'string' && fr !== '') { finishReason = fr; finishObserved = true; }
        // Token 采集：流式的 usage 出现在最后一个 chunk（choices 为空），此前被整个丢弃。
        if (evt?.usage) streamUsage = evt.usage;
        // 思考相位：这一帧带 reasoning_content 且还没报过就报一次（内容本身不转发）。
        const reasoning = evt?.choices?.[0]?.delta?.reasoning_content;
        if (typeof reasoning === 'string' && reasoning) {
          reasoningChars += reasoning.length;
          if (!thinkingNotified) {
            thinkingNotified = true;
            thinkingStartedAt = Date.now();
            if (typeof options.onThinking === 'function') options.onThinking({ reasoning_chars: reasoningChars });
            // 思考期心跳：每 2.5 秒一次，只带"已思考多久 / 思考了多少字"。
            // unref 保证它绝不会把进程吊住；首个正文 delta 到达时立刻清除（正文期间不再刷这条）。
            thinkingHeartbeat = setInterval(() => {
              if (typeof options.onThinkingTick === 'function') {
                options.onThinkingTick({ elapsed_ms: Date.now() - thinkingStartedAt, reasoning_chars: reasoningChars });
              }
            }, 2500);
            if (typeof thinkingHeartbeat.unref === 'function') thinkingHeartbeat.unref();
          }
        }
        const delta = evt?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          if (thinkingHeartbeat) { clearInterval(thinkingHeartbeat); thinkingHeartbeat = null; }
          const deltaBytes = Buffer.byteLength(delta, 'utf8');
          if (fullBytes + deltaBytes > MAX_AI_RESPONSE_BYTES) {
            failStream({
              kind: 'response_too_large', code: 'AI_RESPONSE_TOO_LARGE',
              detail: `AI 流式正文过大（超过上限 ${MAX_AI_RESPONSE_BYTES} 字节），已中止读取`,
            });
            return true;
          }
          fullBytes += deltaBytes;
          full += delta;
          outputReceived = true;
          if (typeof onDelta === 'function') onDelta(delta, full);
        }
        return false;
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_AI_RESPONSE_BYTES) {
            failStream({
              kind: 'response_too_large', code: 'AI_RESPONSE_TOO_LARGE',
              detail: `AI 流式响应过大（超过上限 ${MAX_AI_RESPONSE_BYTES} 字节），已中止读取`,
            });
            try { await reader.cancel(); } catch (_) { /* 已中止 */ }
            break;
          }
          buf += decoder.decode(value, { stream: true });
          if (buf.length > MAX_STREAM_LINE_CHARS) {
            failStream({
              kind: 'malformed_frame', code: 'AI_STREAM_FRAME_TOO_LARGE',
              detail: `流式未完成帧过长（超过上限 ${MAX_STREAM_LINE_CHARS} 字符），已中止读取`,
            });
            try { await reader.cancel(); } catch (_) { /* 已中止 */ }
            break;
          }
          let nl;
          let shouldAbort = false;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (processLine(line)) { shouldAbort = true; break; }
          }
          if (shouldAbort) {
            try { await reader.cancel(); } catch (_) { /* 已中止 */ }
            break;
          }
        }
      } catch (readErr) {
        if (options.signal?.aborted) {
          notifyUsage();
          throw readErr; // 客户端主动中止：不做 URL 回退
        }
        // NS-019：连接异常终止（非正常 EOF）记作流中断，保留已收到的片段与已知用量。
        failStream({
          kind: 'stream_interrupted', code: 'AI_STREAM_INTERRUPTED',
          detail: `流式响应读取中断：${String(readErr?.message || readErr || '连接异常终止')}`,
        });
      }
      try { buf += decoder.decode(); } catch (_) { /* 忽略 */ }
      if (!streamError && buf.trim()) processLine(buf);
      if (!streamError && !streamTerminatedNormally) {
        // 未收到 [DONE] 就结束：即便之前见过 finish_reason=stop，也属于不完整流（NS-019）。
        failStream({
          kind: 'stream_truncated', code: 'AI_STREAM_TRUNCATED',
          detail: finishObserved
            ? `提供商流在 [DONE] 之前异常结束（finish_reason=${finishReason}，响应不完整）`
            : '提供商流异常结束（未收到 [DONE]，响应可能被截断）',
        });
      }
      notifyUsage();
      if (streamError) {
        const err = makeProviderError({
          kind: streamError.kind, code: streamError.code, detail: streamError.detail,
          fallbackAllowed: streamError.fallbackAllowed === true,
        }, { status: streamError.status || 502, url });
        err.partialText = full;
        err.usage = streamUsage;
        err.outputReceived = outputReceived;
        err.finishReason = finishReason;
        err.terminatedNormally = streamTerminatedNormally;
        throw err;
      }
      // 用量回传：调用方（成文流式端点）要把 usage 随 done 一起下发。
      // 其中 prompt_cache_hit_tokens 是"前缀缓存到底命不命中"的**唯一**实测来源，
      // reasoning_tokens 直接回答"思考吃掉了多少输出预算"——两者都不回传就永远测不了。
      if (typeof options.onFinish === 'function') {
        options.onFinish({
          finish_reason: finishReason,
          finish_reason_observed: finishObserved,
          requested_max_tokens: maxTokens,
          stream_terminated_normally: streamTerminatedNormally,
        });
      }
      return full;
    } finally {
      try { notifyUsage(); } catch (_) { /* 忽略 */ }
      clearTimeout(timeout);
      // 思考期心跳必须在这里兜底清除：正常路径由首个正文 delta 清掉，
      // 但"全程只思考不给正文"或抛错/中断时不会走到那一行。
      if (thinkingHeartbeat) { clearInterval(thinkingHeartbeat); thinkingHeartbeat = null; }
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    }
  };

  const primary = chatCompletionsUrl(base);
  const doStreamTraced = async (url) => {
    // 同 doPostTraced：追踪耗时基准只能取 traceNow()。
    const t0 = traceNow();
    try {
      const full = await doStream(url);
      traceAI('callAIStream', {
        t0, usage: streamUsage, model: streamModel, endpoint: url, stream: true,
        messageStats: messages.map((m) => ({ role: m.role, chars: typeof m.content === 'string' ? m.content.length : 0 })),
        result: full,
        usage_unavailable_reason: streamUsage ? null : 'provider 未回 usage（非官方 DeepSeek 端点或流式未带 usage chunk）'
      });
      return full;
    } catch (e) {
      traceAI('callAIStream', { t0, usage: null, model: streamModel, endpoint: url, stream: true, status: 'error', error: e });
      throw e;
    }
  };
  try {
    return await doStreamTraced(primary);
  } catch (e) {
    if (options.signal?.aborted) throw e; // 客户端主动断开：不做 URL 回退重试
    const alt = /\/v1\/chat\/completions$/i.test(primary)
      ? primary.replace(/\/v1\/chat\/completions$/i, '/chat/completions')
      : primary.replace(/\/chat\/completions$/i, '/v1/chat/completions');
    if (alt === primary) throw e;
    // 共享分类器：只有明确路径不兼容、且尚未收到任何输出时才允许回退一次。
    if (!e || e.fallbackAllowed !== true || e.outputReceived === true) throw e;
    traceEvent('note', 'callAIStream URL 回退重试', { code: { file: 'server.js', line: null, func: 'callAIStream' }, urls: [primary, alt] });
    try {
      return await doStreamTraced(alt);
    } catch (e2) {
      if (e2 && typeof e2 === 'object') { e2.attempts = [primary, alt]; e2.fallback_attempted = true; }
      throw e2;
    }
  }
}

// POST /api/ai/write_stream：SSE 流式直连成文（质量优先模式）。
// 边生成边下发 delta 事件，结束下发 done 事件（含全文 + 确定性红线扫描报告，与 harness 通道同源）。
// 客户端断开自动中止上游请求。
async function handleAIWriteStream(req, res, body, config) {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return sendError(res, 400, '缺少 messages');
  if (body.model) config.model = normalizeModel(body.model);
  const workId = Number(body.work_id) || null;
  const upstream = new AbortController();
  const onClose = () => upstream.abort();
  res.on('close', onClose);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const send = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* 客户端已断开 */ }
  };
  let full = '';
  // 用量（含缓存命中与思考 token）：随 done 一起下发，让客户端能把"这一轮把预算花在哪了"
  // 记进成文耗时账本。**纯附加字段**，老客户端忽略即可。
  let usage = null;
  let finish = null;
  try {
    const text = await callAIStream(config, messages, {
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      reasoning_effort: body.reasoning_effort,
      signal: upstream.signal,
      onUsage: (u) => { usage = u; },
      onFinish: (f) => { finish = f; },
      // 思考相位随流下发：客户端据此把"已 0 字"换成"模型正在思考…"。
      // 纯附加信号（老客户端忽略即可），不改任何生成参数。
      onThinking: (info) => send({ phase: 'thinking', reasoning_chars: Number(info && info.reasoning_chars) || 0 }),
      // 思考期心跳（每 2.5s）：只带"已思考 N 秒 / 思考 M 字"，让进度卡在首字到来之前也在动。
      // 同样不转发思考内容；老客户端收到未知 phase 也只是忽略。
      onThinkingTick: (info) => send({
        phase: 'thinking',
        heartbeat: true,
        elapsed_ms: Number(info && info.elapsed_ms) || 0,
        reasoning_chars: Number(info && info.reasoning_chars) || 0
      })
    }, (delta, acc) => {
      full = acc;
      send({ delta });
    });
    let scan = null;
    if (body.scan !== false && workId) {
      const redlineRows = listRedlines(workId);
      const hits = scanAgainstRedlines(redlineRows, text);
      scan = { enabled: redlineRows.length > 0, total: hits.reduce((s, h) => s + h.count, 0), hits: hits.slice(0, 50) };
    }
    const fr = finish && finish.finish_reason != null ? String(finish.finish_reason) : null;
    const generationStatus = upstream.signal.aborted ? 'USER_CANCELLED'
      : !String(text || '').trim() ? 'EMPTY_OUTPUT'
        : fr === 'length' ? 'OUTPUT_LIMIT_REACHED'
          : fr === 'content_filter' ? 'PROVIDER_BLOCKED'
            : (fr === 'stop' || fr === 'end_turn') ? 'PROVIDER_STOP'
              : 'UNKNOWN_TERMINATION';
    send({
      done: true, text, scan, usage,
      finish_reason: fr,
      finish_reason_observed: !!(finish && finish.finish_reason_observed),
      requested_max_tokens: finish ? finish.requested_max_tokens : null,
      stream_terminated_normally: !!(finish && finish.stream_terminated_normally),
      generation_status: generationStatus,
    });
  } catch (e) {
    if (upstream.signal.aborted) {
      log({ level: 'warn', layer: 'ai', kind: 'ai_stream_aborted', message: '流式直连已被客户端中止' });
    } else {
      logAIError('write_stream', e, '/api/ai/write_stream');
      // NS-019/026：唯一终态是 error 帧（不再补 done）；保留已收到的可恢复片段与已知用量，
      // 客户端/自动写作不得把残稿当完整稿采纳。
      const partial = typeof e?.partialText === 'string' ? e.partialText : full;
      const knownUsage = usage || e?.usage || null;
      send({
        error: readableErrorMessage(e),
        code: e?.code || 'AI_STREAM_ERROR',
        ...(e?.kind ? { reason: e.kind } : {}),
        incomplete: true,
        partial_text: partial,
        usage: knownUsage,
        finish_reason: finish && finish.finish_reason != null ? String(finish.finish_reason) : (e?.finishReason ?? null),
        generation_status: 'STREAM_ERROR',
      });
    }
  } finally {
    res.off('close', onClose);
    try { res.end(); } catch { /* 忽略 */ }
  }
}

function getConfigFromBody(body) {
  const cfg = (() => {
    if (body.config_id !== undefined && body.config_id !== null && body.config_id !== '') {
      const id = Number(body.config_id);
      if (!Number.isInteger(id) || id <= 0) {
        const err = new Error('API 配置不存在或非法');
        err.status = 400;
        throw err;
      }
      const row = prepare('SELECT * FROM api_configs WHERE id = ?').get(id);
      if (!row) {
        const err = new Error('API 配置不存在');
        err.status = 400;
        throw err;
      }
      return row;
    }
    return {
      base_url: body.base_url || 'https://api.deepseek.com',
      api_key: body.api_key || '',
      model: body.model || MODELS.fast,
      temperature: body.temperature ?? 0.8,
      max_tokens: body.max_tokens ?? 4096
    };
  })();
  // P16：作者自己填的地址也要过协议/凭证位置校验（http/https、不得内嵌账号密码）。
  const checked = validateProviderBaseUrl(cfg.base_url);
  if (!checked.ok) {
    const err = new Error(checked.reason);
    err.status = 400;
    throw err;
  }
  return cfg;
}

// ---------- AI error history ----------
// D3/D16：message 只保留一行可读错误（readableErrorMessage 见 logger.js，与 harness.js 共用）；
// 与统一日志库（app_logs）合并，30 分钟窗口内同 action + 同 message 去重。

function logAIError(action, error, endpoint = '') {
  log({
    level: 'error', layer: 'ai', kind: 'ai_error',
    message: readableErrorMessage(error),
    error,
    context: {
      action: action || 'unknown',
      endpoint: endpoint || '',
      error_code: String(error?.status || error?.detail?.error?.code || error?.code || '').slice(0, 200)
    },
    dedupMs: 30 * 60 * 1000
  });
}

function listAIErrors() {
  return prepare(`
    SELECT id, ts, message, stack, context
    FROM app_logs
    WHERE kind = 'ai_error'
    ORDER BY ts DESC, id DESC
    LIMIT 5
  `).all().map((row) => {
    let ctx = {};
    try { ctx = JSON.parse(row.context || '{}'); } catch (_) { /* 上下文损坏按空处理 */ }
    ctx = sanitizeLogContext(ctx, { maxChars: 8000 });
    return {
      id: row.id,
      action: ctx.action || '',
      message: redactText(row.message).slice(0, 4000),
      error_code: ctx.error_code || '',
      stack: redactText(row.stack).slice(0, 16000),
      endpoint: redactText(ctx.endpoint || ''),
      created_at: row.ts
    };
  });
}

// 编辑器正文一律是 HTML；任何"纯文本进正文"的路径都必须先转段落，否则换行会被 HTML 折叠。
// 导入走 textToHtml()，AI 写回走前端 textToParagraphsHtml()，两条都做了这件事。
function looksLikeHtml(text) {
  const s = String(text || '');
  return /<\/?(p|br|div|h[1-6]|blockquote|ul|ol|li|b|strong|i|em|u|span|a)\b[^>]*>/i.test(s);
}

/**
 * 纯文本 → 编辑器 HTML（段落 <p>）；已经是 HTML 的原样返回（不重复包装）。
 *
 * 为什么必须做（2026-10-01 实测）：AI 成文的草稿是以**纯文本**（`\n\n` 分段）落库的，
 * 而 `restoreChapterDraft` 把草稿原文直接 POST 给 `/novel/chapter_save`，
 * 于是正文被写成一段没有任何 `<p>` 的长文本 —— 浏览器把 147 处段落分隔全部折叠成空格，
 * 编辑器里看起来"取回后没有重新排版"。同一章的 AI 结果应用路径（走 `textToParagraphsHtml`）
 * 却排版正常，差别就来自这一处缺失的转换。
 *
 * @param {string} text 纯文本或 HTML
 * @returns {string} 编辑器可直接渲染的 HTML
 */
function contentToEditorHtml(text) {
  const s = String(text || '');
  if (!s.trim()) return '';
  if (looksLikeHtml(s)) return s;
  return textToHtml(s);
}

// ── 空正文覆盖护栏（2026-10-02 事故驱动；唯一权威的那一道）────────────────────
// 事故形状（已取证）：第三章 #121 原本 3982 字，某次写入把它整章写成了 `<div><br></div>`。
// 客户端**当时也有**一道"编辑器为空则暂停保存"的护栏，但它判据是内存里的 `state.chapters[].content`：
//   ① 那一份内存稿一旦被刷新成空（例如已经发生过一次空写），护栏就永久失效，还会继续放行；
//   ② 它只看得见编辑器自动保存（PUT /chapters/:id）这一条通道，另外两条真正在写正文的通道
//      （POST /novel/chapter_save、POST /novel/adopt）它根本管不到。
// 结论：判据必须放在**服务端每一个会写正文章节的入口**上，并且以**库里的现正文**为准，
// 而不是以任何一份客户端状态为准 —— 客户端状态可以是空的、过期的或属于另一章。
//
// 语义（刻意保守，理由见下）：
//   · "空"= 去掉全部 HTML 标签后没有任何非空白字符（`<p><br></p>`、`<div>&nbsp;</div>` 都算空）；
//   · "有正文"= 现正文的可读字符数 ≥ EMPTY_OVERWRITE_MIN_CHARS。
//     **可读字符数**（汉字/字母/数字）而不是"去空白后的长度"：只有标点、空行、零宽字符的稿子
//     救不回来，不该再用它们把真正的正文挡在门外。
//   · 触发时**拒绝写入**并返回带 `code: 'EMPTY_OVERWRITE_BLOCKED'` 的 409，调用方据此
//     引导作者显式确认；`confirm_empty: true` 才放行（清空章节重写是合法操作，但不该是默认行为）。
//   · 为什么宁可得罪"我就是要清空"的少数场景，也不放行：误清空的代价是整章正文，
//     而误拦一次的全部代价是作者多按一次「确认清空」——两者不对称，判据就必须偏向不写。
//   · 只挡"有→无"（正文被抹掉）。空→空、无→有、有→有 一律照原样放行，正常写作路径零变化。
const EMPTY_OVERWRITE_MIN_CHARS = 50;
const EMPTY_OVERWRITE_CODE = 'EMPTY_OVERWRITE_BLOCKED';
/** 去标签后的可读字符数（与编辑器字数口径同源：汉字/字母/数字，不含标点与空白）。 */
function readableChars(text) {
  return (String(text == null ? '' : text).match(/[\p{Script=Han}\p{L}\p{N}]/gu) || []).length;
}
/** 正文是否"空"：去掉全部标签后没有可读字符（也未提供 confirm_empty）。 */
function isBlankBody(html) {
  return readableChars(plainText(html)) === 0;
}
/**
 * 写入前的空正文裁决。`confirmEmpty` 为真时直接放行（作者已显式确认）。
 * @returns {null|{status:number, message:string, code:string, current_chars:number}} null = 放行
 */
function checkEmptyOverwrite(currentContent, nextContent, { confirmEmpty = false, what = '本章正文' } = {}) {
  if (confirmEmpty) return null;
  const current = readableChars(plainText(currentContent));
  if (current < EMPTY_OVERWRITE_MIN_CHARS) return null;
  if (!isBlankBody(nextContent)) return null;
  return {
    status: 409,
    code: EMPTY_OVERWRITE_CODE,
    current_chars: current,
    message: `${what}现有 ${current} 字，这次写入的内容是空的——已拒绝，未改动任何内容。`
      + `（若编辑器确实被清空：用「历史版本 / 取回生成稿」找回原稿；确实要清空本章请显式确认后再保存）`,
  };
}

/**
 * 把一行**草稿版本**的 content 归一化为编辑器 HTML。
 * 写入、读取、以及表结构演进时都走这里 —— 三处各写一份必然漂移，
 * 而漂移的后果正是这次缺陷：写进去是纯文本、取回时没有任何一处转段落。
 */
function normalizeDraftRow(row) {
  if (!row) return row;
  return { ...row, content: contentToEditorHtml(row.content) };
}

/**
 * 「这看起来是写作规划（蓝图），不是章节正文」的判据（2026-10-04）。
 *
 * 为什么必须由**服务端**兜这一道：草稿有三个写入通道（长任务产出回填 / finalize 回填 /
 * 界面直接 POST /novel/draft），而"这是不是正文"的判断此前只做在前端成文轮那一处
 * （`detectNonProseOutput`）。于是计划轮的蓝图文本可以作为**生成稿草稿**落库，
 * 恢复条上就出现「有未应用的生成稿（1589 字）」——点开一看是一段【蓝图】JSON。
 * 作者 2026-10-04 据此报障（"这个是蓝图，不是正文"），而同类事故 2026-10-01 已经发生过一次。
 *
 * 判据保守：只认过程头【蓝图】/【规划】开头，或 JSON 里出现 ≥3 个蓝图专有字段名。
 * 正常正文里出现"场景目标"这类词不会命中（要同时满足多字段名）。
 */
const BLUEPRINT_FIELD_NAMES = ['scene_goal', 'plot_points', 'conflicts', 'character_changes', 'hook', 'references'];
function looksLikeBlueprintText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const plain = plainText(raw);
  if (/^\s*【\s*(蓝图|规划|写作规划)\s*】/.test(plain)) return true;
  const hits = BLUEPRINT_FIELD_NAMES.filter((k) => raw.includes(k)).length;
  return hits >= 3;
}

// ---------- chapter manual save versions ----------
/**
 * @param {'manual'|'draft'} [kind] manual=手动保存/覆盖前备份的历史版本；draft=AI 生成稿草稿。
 *   草稿与历史版本同表但分区，列表与清理都按 kind 隔离，互不挤占。
 */
function saveChapterVersion(chapterId, title, summary, content, kind = 'manual') {
  // 草稿是**纯文本来源**（AI 成文正文、中断时的半章片段），落库即转成编辑器 HTML：
  // 取回草稿会直接写进正文，若这里存的是裸文本，正文就会丢掉全部段落结构。
  const stored = kind === 'draft' ? contentToEditorHtml(content) : asString(content);
  // draft_applied 显式写 0：新草稿一律是"还没进正文"，只有正文真被写入后才标记
  //（见 markDraftsApplied；不依赖建表默认值，避免迁移顺序影响语义）。
  const info = prepare(`
    INSERT INTO chapter_save_versions (chapter_id, title, summary, content, created_at, kind, draft_applied)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(chapterId, asString(title), asString(summary), stored, now(), kind === 'draft' ? 'draft' : 'manual');
  pruneChapterVersions(chapterId);
  return normalizeDraftRow(prepare('SELECT * FROM chapter_save_versions WHERE id = ?').get(Number(info.lastInsertRowid)));
}

function listChapterVersions(chapterId) {
  return prepare(`
    SELECT id, chapter_id, title, summary, content, created_at
    FROM chapter_save_versions
    WHERE chapter_id = ? AND kind = 'manual'
    ORDER BY created_at DESC, id DESC
    LIMIT 10
  `).all(chapterId);
}

/**
 * 最近一份"还没进正文"、并且**没被作者关掉**的 AI 生成稿草稿（关闭结果弹窗后仍可取回）。
 * 为什么这里要排除 draft_dismissed：作者一旦选「关闭」，这一版就不该再出现在恢复条上
 * ——界面上没有第二个出口，若这里仍返回它，"关闭"就变成了一句空话（反复提示 = 没关掉）。
 */
function getLatestDraft(chapterId) {
  const row = prepare(`
    SELECT id, chapter_id, title, content, created_at
    FROM chapter_save_versions
    WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 AND draft_dismissed = 0
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(chapterId);
  if (!row) return null;
  // 归一化在**读**这一侧也做一遍：本轮修复之前落库的草稿存的是纯文本（没有 <p>），
  // 不回放归一化的话，那些历史草稿取回正文后依然是一整段（旧数据不该逼作者手工重排）。
  const normalized = normalizeDraftRow(row);
  if (normalized.content !== row.content) {
    // 顺手把旧行**真正**修好（替换同一行，不新增版本、不挤占草稿分区）：
    // 只在"存的确实是纯文本"时发生一次，之后这行的读取不再依赖归一化。
    try {
      prepare('UPDATE chapter_save_versions SET content = ? WHERE id = ?').run(normalized.content, row.id);
    } catch (_) { /* 自愈失败不影响本次返回：本次返回的已经是归一化内容 */ }
  }
  return { ...normalized, chars: plainText(row.content).length };
}

/**
 * 把某章"还没进正文"的草稿标记为已应用（2026-10-02）。
 * 调用时机：正文真正被写入该章之后（采纳事务内 / 取回生成稿成功后）。
 * 为什么是标记而不是删除：草稿是历史记录的一部分（作者可能还想回看那一版），
 * 但"已进正文的稿子"不能再被当成「未应用的生成稿」反复提示。
 *
 * 两种模式（差别只在"哪些更早的草稿也算被消费过"）：
 *   · mode='one'（默认）：只标指定的这一份。适用于"取回生成稿"这种明确只消费一份的动作。
 *   · mode='up-to'：标 **早于等于** 这一份的所有未应用草稿。适用于采纳 ——
 *     作者采纳的是最新那一版，此前那些更早、从未采纳的稿子代表的是"已经被后一版取代的中间态"。
 *     若只标最新一份，下一份更早的旧稿会立刻顶上来变成"有未应用的生成稿"，
 *     于是作者刚采纳完就看到一条几周前的旧草稿（实测撞到：采纳 id=42 后弹出 id=10）。
 *     这不叫保守，叫误导 —— 提示只有"确实还有一版没进正文"时才有意义。
 * 不传 ids 时先取该章最新一份未应用草稿作为目标；没有则不做任何事。
 * 返回被标记的行数（0 表示本来就没有可标记的草稿）。
 */
function markDraftsApplied(chapterId, ids = null, { mode = 'one' } = {}) {
  const cid = Number(chapterId) || 0;
  if (!cid) return 0;
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => n > 0);
  if (!list.length) {
    const latest = prepare(`SELECT id FROM chapter_save_versions WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 ORDER BY created_at DESC, id DESC LIMIT 1`).get(cid);
    if (!latest) return 0;
    list.push(Number(latest.id));
  }
  const marks = list.map(() => '?').join(',');
  const sql = mode === 'up-to'
    ? `UPDATE chapter_save_versions SET draft_applied = 1 WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 AND id <= ?`
    : `UPDATE chapter_save_versions SET draft_applied = 1 WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 AND id IN (${marks})`;
  const args = mode === 'up-to' ? [cid, Math.max(...list)] : [cid, ...list];
  const info = prepare(sql).run(...args);
  return Number(info.changes) || 0;
}

/**
 * 作者「关闭」一份生成稿（2026-10-04）：只是**不再提示**，不删除内容、不改正文。
 *
 * 为什么要有这个动作：恢复条上的「有未应用的生成稿」只有「取回 / 预览」两个出口，
 * 作者明确不想要这一版时无处可点，那条提示就永远挂在编辑器上方（实测报障）。
 *
 * 为什么只标记不删除（与 markDraftsApplied 同一取舍）：内容删除是不可逆的，
 * 而"关闭"这个动作的语义是**关于提示的**，不是关于内容的；误点一次不该让几万字的产出消失。
 * 关闭后 getLatestDraft 不再返回它 → 恢复条不再显示；该行仍留在版本表里。
 *
 * 只作用于一章里的**这一份**：更早的草稿不动（作者可能正想回退到那一版，
 * 静默替他把旧版也一起关掉会误伤）。真正更新的草稿（id 更大）自然也不受影响。
 *
 * 传入 draft_id 时只关那一份；不传则关"当前显示的那一份"（最新未应用未关闭的草稿）。
 * 已关闭过的行不会被重复计数（幂等），返回被标记的行数（0 = 没有可关的草稿）。
 */
function dismissDraft(chapterId, draftId = 0) {
  const cid = Number(chapterId) || 0;
  if (!cid) return 0;
  const did = Number(draftId) || 0;
  const info = did
    ? prepare(`
        UPDATE chapter_save_versions SET draft_dismissed = 1
        WHERE chapter_id = ? AND kind = 'draft' AND draft_dismissed = 0 AND id = ?
      `).run(cid, did)
    : prepare(`
        UPDATE chapter_save_versions SET draft_dismissed = 1
        WHERE chapter_id = ? AND kind = 'draft' AND draft_dismissed = 0 AND id = (
          SELECT id FROM chapter_save_versions
          WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 AND draft_dismissed = 0
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        )
      `).run(cid, cid);
  return Number(info.changes) || 0;
}

// ---------- 章节蓝图历史（每章最多两份）----------
// 表结构与契约见 db.js 的 chapter_blueprints 注释。这里只有读写原语，供三条写入路径
//（PUT /novel/chapter_blueprint、剧情沙盘采纳、正文写回后的清理）与两条查询路径复用。
//
// 三条必须维持的不变量：
//   ① 同一章的 chapter_blueprints 最多 BLUEPRINT_HISTORY_LIMIT 份；
//   ② chapters.blueprint_json 恒等于该章**最新那一份**蓝图（没有则空串）—— 本章上下文层、
//      检索索引（server.js queryRows('chapters', …, blueprint_json)）、一致性核对读的都是它，
//      镜像一旦不同步，就变成"界面删了、模型还看得见"；
//   ③ 插入/裁剪与镜像更新在同一事务里完成。
const BLUEPRINT_HISTORY_LIMIT = 2;

/** 把该章最新一份蓝图镜像回 chapters.blueprint_json / target_words（供既有链路继续读）。 */
function mirrorChapterBlueprint(chapterId) {
  const latest = prepare('SELECT blueprint_json, target_words FROM chapter_blueprints WHERE chapter_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(chapterId);
  // ⚠️ 刻意不推进 updated_at：它是编辑器保存的乐观锁基线（_if_updated_at 比的就是它），
  // 动蓝图不该让作者手里那份还没落盘的正文凭空撞 409。
  prepare('UPDATE chapters SET blueprint_json = ?, target_words = ? WHERE id = ?')
    .run(latest?.blueprint_json || '', Number(latest?.target_words) || 0, chapterId);
  return latest || null;
}

function blueprintRowToClient(row) {
  let blueprint = {};
  try { blueprint = JSON.parse(row.blueprint_json || '{}') || {}; } catch (_) { blueprint = {}; }
  return {
    id: Number(row.id),
    chapter_id: Number(row.chapter_id),
    blueprint,
    target_words: Number(row.target_words) || 0,
    created_at: row.created_at
  };
}

function listChapterBlueprints(chapterId) {
  return prepare(`
    SELECT id, chapter_id, blueprint_json, target_words, created_at
    FROM chapter_blueprints WHERE chapter_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(chapterId).map(blueprintRowToClient);
}

/**
 * 保存一份蓝图：插新行 → 超出上限丢最旧 → 镜像最新那一份。
 * 为什么"每次保存都插新行"而不是就地改：作者反复点「AI 写作 / 重新规划」时，上一版必须能回退
 * （这正是"每章保存两份"的用途）；上限靠下面的裁剪守住，不靠覆盖。
 */
function saveChapterBlueprint(chapterId, workId, blueprint, targetWords = 0) {
  return withTransaction(() => {
    const ts = now();
    const info = prepare(`
      INSERT INTO chapter_blueprints (chapter_id, work_id, blueprint_json, target_words, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(chapterId, workId || null, JSON.stringify(blueprint), Number(targetWords) || 0, ts, ts);
    prepare(`
      DELETE FROM chapter_blueprints WHERE chapter_id = ? AND id NOT IN (
        SELECT id FROM chapter_blueprints WHERE chapter_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
      )
    `).run(chapterId, chapterId, BLUEPRINT_HISTORY_LIMIT);
    const latest = mirrorChapterBlueprint(chapterId);
    const count = Number(prepare('SELECT COUNT(*) AS n FROM chapter_blueprints WHERE chapter_id = ?').get(chapterId)?.n) || 0;
    return {
      id: Number(info.lastInsertRowid),
      count,
      blueprint,
      target_words: Number(latest?.target_words) || 0
    };
  });
}

/**
 * 删除该章蓝图：给 blueprint_id 只删那一份，否则整章全删；删完把镜像收敛到"新的最新一份"。
 * 返回删除之后的列表（前端直接照真值重画，不自己猜）。
 */
function deleteChapterBlueprints(chapterId, blueprintId = 0) {
  return withTransaction(() => {
    const bid = Number(blueprintId) || 0;
    if (bid) prepare('DELETE FROM chapter_blueprints WHERE chapter_id = ? AND id = ?').run(chapterId, bid);
    else prepare('DELETE FROM chapter_blueprints WHERE chapter_id = ?').run(chapterId);
    mirrorChapterBlueprint(chapterId);
    return listChapterBlueprints(chapterId);
  });
}

/**
 * 正文（AI 生成的正文）落进本章之后，本章蓝图已完成使命：整章蓝图记录与镜像一起清空。
 *
 * 触发点只有两个 —— POST /novel/chapter_save（应用生成稿 / 审稿合并 / 批量生成写回）与
 * POST /novel/adopt（整次采纳），两者都在自己的事务里调用本函数，因此不会出现"正文换了、
 * 蓝图还留着"的半套状态。
 *
 * ⚠️ 刻意**不**绑 PUT /chapters/:id（编辑器自动保存）：作者在正文里手打一个字就会清掉他刚确认的
 * 那份蓝图，而那份蓝图正是他接下来要让 AI 按它成文的东西（作者 2026-10-06 明确：只在正文生成时删）。
 *
 * 返回删掉的行数（0 = 这一章本来就没有蓝图）。
 */
function clearChapterBlueprints(chapterId) {
  const info = prepare('DELETE FROM chapter_blueprints WHERE chapter_id = ?').run(chapterId);
  // 镜像同样清空：检索索引（server.js:996）读的就是这一列，不清它等于"库里删了、模型还看得见"。
  prepare('UPDATE chapters SET blueprint_json = ? WHERE id = ?').run('', chapterId);
  return Number(info.changes) || 0;
}

// 自动快照的节流：编辑器每次停手都会 PUT（800ms 防抖），若不节流，一小时写作会产出
// 上百份整章副本，把历史版本面板冲垮、库也白胖一圈。策略（P1-04）：
//   · 距上一份 auto 快照 ≥ AUTO_SNAPSHOT_MIN_GAP_MS 才留新的一份（同窗口内的连续保存共享同一份兜底）；
//   · auto 分区独立保留 20 份（比 manual/draft 宽，因为它承担"手滑兜底"而非"里程碑"）。
// 为什么不把间隔调得更小（例如 30 秒）：**快照存的是"覆盖前"的那一版正文**。
// 因此只要窗口内发生过一次保存，窗口内后续的破坏性编辑仍有一份可回滚的前置版本；
// 调小间隔并不会增加"可回滚到的时间点跨度"，只会成比例放大写入量与 prune 频率。
// （若将来实测发现"想回滚的那一版恰好被节流合并掉"，再调小这个常量即可。）
// 为什么用 app_settings 而不是新表：它已经是现成的 key-value 存储，且这条状态是纯运维性数据。
const AUTO_SNAPSHOT_MIN_GAP_MS = 90 * 1000;
const AUTO_SNAPSHOT_MIN_KEEP = 20;
/**
 * 这个窗口里还能不能再留一份 auto 快照（**只读**，不推进节流标记）。
 *
 * 为什么拆成"只看"与"记账"两步（2026-10-02）：旧实现是**一个**函数先写时间戳再返回 true，
 * 而它被调用在写入事务内部 —— 事务一旦回滚（时态锁冲突、唯一约束、磁盘错误…），
 * 这份"兜底已经留过了"的记账却不会跟着回滚：接下来 90 秒里作者的手改**没有任何快照兜底**，
 * 而界面/日志里看不出这件事（安全网被静默吃掉一次）。
 */
function autoSnapshotAllowed(chapterId) {
  try {
    const key = `auto_snapshot_at:${Number(chapterId)}`;
    const last = Date.parse(String(getAppSettingDb(key, '') || ''));
    return !(Number.isFinite(last) && Date.now() - last < AUTO_SNAPSHOT_MIN_GAP_MS);
  } catch (_) {
    return true;   // 节流状态读写失败时宁可多留一份，也不要静默丢掉兜底能力
  }
}
/** 记账：一份 auto 快照**真的**落库之后才推进节流窗口（失败只影响节流精度，不影响写入）。 */
function markAutoSnapshotTaken(chapterId) {
  try { setAppSettingDb(`auto_snapshot_at:${Number(chapterId)}`, now()); } catch (_) { /* 见上：宁可多留一份 */ }
}

function pruneChapterVersions(chapterId) {
  // 三个分区各自保留：草稿不能把历史版本挤掉，反之亦然（auto 见上面的常量说明）。
  prepare(`
    DELETE FROM chapter_save_versions
    WHERE chapter_id = ? AND kind = 'manual'
      AND id NOT IN (
        SELECT id FROM chapter_save_versions
        WHERE chapter_id = ? AND kind = 'manual'
        ORDER BY created_at DESC, id DESC
        LIMIT 10
      )
  `).run(chapterId, chapterId);
  prepare(`
    DELETE FROM chapter_save_versions
    WHERE chapter_id = ? AND kind = 'draft'
      AND id NOT IN (
        SELECT id FROM chapter_save_versions
        WHERE chapter_id = ? AND kind = 'draft'
        ORDER BY created_at DESC, id DESC
        LIMIT 10
      )
  `).run(chapterId, chapterId);
  prepare(`
    DELETE FROM chapter_save_versions
    WHERE chapter_id = ? AND kind = 'auto'
      AND id NOT IN (
        SELECT id FROM chapter_save_versions
        WHERE chapter_id = ? AND kind = 'auto'
        ORDER BY created_at DESC, id DESC
        LIMIT ${AUTO_SNAPSHOT_MIN_KEEP}
      )
  `).run(chapterId, chapterId);
}

// ---------- AI 上下文（角色卡 / 世界观 / 作者注） ----------
// 简单去掉 HTML 标签，用于关键词匹配。
// ---------- AI 效果埋点（P5） ----------
// 契约里的结构化不变量只能回答「预算有没有超、内容能不能查回」，
// 回答不了「**上下文质量到底有没有变好**」。后者只能靠作者的真实行为信号：
// 一次成文用不用得上（采纳率）、采纳前改了多少（编辑距离）、送进去多少字（上下文成本）。
// 这张表刻意只记行为与规模，不记正文内容——避免把作品文本复制进一张分析表。
function recordAIEval({ workId, chapterId, action, channel, model, charsIn, charsOut, ms, editDistance, draftKey } = {}) {
  try {
    prepare(`
      INSERT INTO ai_eval_events (work_id, chapter_id, action, channel, model, chars_in, chars_out, ms, edit_distance, draft_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(workId) || null,
      Number(chapterId) || null,
      asString(action, 'generate') || 'generate',
      asString(channel, ''),
      asString(model, ''),
      Math.max(0, Math.round(Number(charsIn) || 0)),
      Math.max(0, Math.round(Number(charsOut) || 0)),
      Math.max(0, Math.round(Number(ms) || 0)),
      Number.isFinite(Number(editDistance)) && editDistance !== null && editDistance !== '' ? Math.max(0, Math.round(Number(editDistance))) : null,
      asString(draftKey, ''),
      now()
    );
    return true;
  } catch (e) {
    // 埋点失败绝不能影响创作：只记一条日志。
    log({ level: 'warn', layer: 'ai', kind: 'eval_record_failed', message: `AI 埋点写入失败：${e.message}`, error: e, dedupMs: 60000 });
    return false;
  }
}

/**
 * 编辑距离的测量点：**作者改动章节后保存**时（PUT /api/chapters/:id）。
 *
 * 为什么不在采纳那一刻量：结果弹窗里的正文是只读预览（`ai-apply-preview`），
 * 采纳写回正文必然等于草稿 → 恒为 0、没有信息量。真正有信息量的是"作者接着改了多少"。
 *
 * 草稿文本不从埋点表取——埋点表刻意**不记正文内容**。草稿本来就在
 * `chapter_save_versions(kind='draft')` 里（生成时就落了库），这里直接读它。
 *
 * 配对规则（都是刻意的、可解释的近似）：
 *   - 取该章节**最近一条尚未测量**的 `adopt` 行；
 *   - 只与**不晚于该采纳**的最近一份草稿配对（避免配到下一次生成的草稿）；
 *   - 测一次就写回 `edit_distance`，之后再次保存不会重复测量。
 *
 * 失败一律静默（与埋点同一条纪律：分析指标绝不能影响创作）。
 *
 * @returns {{distance:number, method:string}|null}
 */
function measureAdoptEditDistance(chapterId, finalContent) {
  try {
    const cid = Number(chapterId);
    if (!cid) return null;
    const finalText = plainText(finalContent);
    if (!finalText) return null;

    const pending = prepare(`
      SELECT id, created_at FROM ai_eval_events
      WHERE chapter_id = ? AND action = 'adopt' AND edit_distance IS NULL
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(cid);
    if (!pending) return null;

    const draft = prepare(`
      SELECT content, created_at FROM chapter_save_versions
      WHERE chapter_id = ? AND kind = 'draft' AND created_at <= ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(cid, pending.created_at);
    if (!draft || !String(draft.content || '').trim()) return null;

    const draftText = plainText(draft.content);
    if (!draftText) return null;

    const { distance, method } = editDistance(draftText, finalText);
    prepare('UPDATE ai_eval_events SET edit_distance = ? WHERE id = ?').run(distance, pending.id);
    log({
      level: 'info', layer: 'ai', kind: 'edit_distance_measured',
      message: `编辑距离已测量：${distance} 字（${method}）`,
      context: { chapter_id: cid, eval_id: pending.id, draft_chars: draftText.length, final_chars: finalText.length, method }
    });
    return { distance, method };
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'edit_distance_failed', message: `编辑距离测量失败：${e.message}`, error: e, dedupMs: 60000 });
    return null;
  }
}

/**
 * 删作品时连带清理它的 AI 埋点（决策 D6·C-①）。
 *
 * 为什么需要显式删：`ai_eval_events` 建表时 `work_id` / `chapter_id` 写的是裸 INTEGER，
 * 没有外键、也就没有级联——而库里其它二十余张作品域表全都是 `REFERENCES works(id) ON DELETE CASCADE`。
 * 于是删作品后埋点行会留下：任何作品视角都够不到，而**全局聚合**（`/api/ai/eval` 不带 work_id）
 * 会把它们算进采纳率与平均编辑距离 → 指标被已不存在的作品带偏，且表无界增长。
 *
 * SQLite 不支持给已有表补外键（`ALTER TABLE` 做不到），所以这里用显式 DELETE，
 * 与"重建表迁移"相比无需动 schema、可回滚。
 *
 * ⚠️ 调用时机：必须在 `deleteRow('works', id)` **之前**——章节随作品级联删除后，
 * `chapter_id IN (SELECT ... FROM chapters ...)` 就查不到任何东西了。
 *
 * @returns {number} 实际删掉的行数（失败静默返回 0：埋点清理绝不能挡住删作品）
 */
function purgeEvalEventsOfWork(workId) {
  try {
    const r = prepare(`
      DELETE FROM ai_eval_events
      WHERE work_id = ?
         OR chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)
    `).run(workId, workId);
    const n = Number(r.changes) || 0;
    if (n) log({ level: 'info', layer: 'ai', kind: 'eval_purged', message: `删除作品时连带清理 AI 埋点 ${n} 行`, context: { work_id: workId } });
    return n;
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'eval_purge_failed', message: `AI 埋点清理失败（已忽略，不影响删除）：${e.message}`, error: e, dedupMs: 60000 });
    return 0;
  }
}

function summarizeAIEval(workId) {
  const where = workId ? 'WHERE work_id = ?' : '';
  const args = workId ? [workId] : [];
  const agg = prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN action = 'generate' THEN 1 ELSE 0 END) AS generations,
      SUM(CASE WHEN action = 'adopt'    THEN 1 ELSE 0 END) AS adopts,
      SUM(CASE WHEN action = 'discard'  THEN 1 ELSE 0 END) AS discards,
      AVG(CASE WHEN action = 'generate' THEN chars_in  END) AS avg_chars_in,
      AVG(CASE WHEN action = 'generate' THEN chars_out END) AS avg_chars_out,
      AVG(CASE WHEN action = 'generate' THEN ms        END) AS avg_ms,
      AVG(CASE WHEN action = 'adopt'    THEN edit_distance END) AS avg_edit_distance
    FROM ai_eval_events ${where}
  `).get(...args);
  const generations = Number(agg.generations) || 0;
  const adopts = Number(agg.adopts) || 0;
  const round = (v) => (v == null ? null : Math.round(Number(v)));
  return {
    work_id: workId || null,
    total: Number(agg.total) || 0,
    generations,
    adopts,
    discards: Number(agg.discards) || 0,
    // 采纳率 = 采纳次数 / 生成次数。null 表示样本不足，不要用 0 假装有结论。
    adoption_rate: generations ? Number((adopts / generations).toFixed(3)) : null,
    avg_chars_in: round(agg.avg_chars_in),
    avg_chars_out: round(agg.avg_chars_out),
    avg_ms: round(agg.avg_ms),
    avg_edit_distance: round(agg.avg_edit_distance),
    note: '采纳率与编辑距离用于横向比较上下文质量的改动；样本少时不要下结论。'
  };
}

// HTML → 单行纯文本（搜索片段、字数口径用）。
// D5（2026-09-18）：实现**收敛到 text-utils.js 的 htmlToPlain**，这里只在它之上压平空白。
// 2026-09-24：plainText / plainTextHead / plainTextTail 三个函数的**本体**也搬进了 text-utils.js
// ——记忆压缩提示词的组装需要同一份实现（ai/memory-compress-prompt.mjs），而在本文件里
// 再抄一份正是上面那句注释一直在防的漂移。这里改为从 text-utils.js 导入，调用点一个没动。

// 获取作品的长期记忆摘要。
// 记忆行（含 id，供上下文溯源用）。分两层是为了**不新增查询**：`getStoryMemory` 返回文本，
// 需要溯源时用 `getStoryMemoryRow` 拿整行——两者共用同一条语句，不额外打库。
function getStoryMemoryRow(workId) {
  return prepare('SELECT id, summary FROM story_memories WHERE work_id = ?').get(workId) || null;
}
function getStoryMemory(workId) {
  return getStoryMemoryRow(workId)?.summary || '';
}

function listStoryMemorySegments(workId, throughChapter = Infinity) {
  const rows = prepare(`SELECT * FROM story_memory_segments WHERE work_id = ? AND from_chapter <= ? ORDER BY from_chapter ASC, to_chapter ASC, id ASC`)
    .all(Number(workId), Number.isFinite(Number(throughChapter)) ? Number(throughChapter) : 2147483647);
  return rows.map((r) => {
    let source = [];
    try { source = JSON.parse(r.source_chapter_ids || '[]'); } catch (_) {}
    return { id: r.id, work_id: r.work_id, from_chapter: r.from_chapter, to_chapter: r.to_chapter, summary: r.summary, revision: r.revision, source_chapter_ids: source, created_at: r.created_at, updated_at: r.updated_at };
  });
}

function ensureMemorySegment(workId, fromChapter, toChapter, summary, sourceChapterIds = []) {
  const from = Math.max(0, Number(fromChapter) || 0);
  const to = Math.max(from, Number(toChapter) || from);
  const text = asString(summary, '');
  if (!text.trim()) return null;
  const ids = JSON.stringify(Array.from(new Set((Array.isArray(sourceChapterIds) ? sourceChapterIds : []).map(Number).filter((n) => n > 0))));
  prepare(`INSERT INTO story_memory_segments (work_id, from_chapter, to_chapter, summary, revision, source_chapter_ids, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(work_id, from_chapter, to_chapter) DO UPDATE SET summary = excluded.summary, revision = story_memory_segments.revision + 1, source_chapter_ids = excluded.source_chapter_ids, updated_at = excluded.updated_at`)
    .run(Number(workId), from, to, text, ids, now(), now());
  return listStoryMemorySegments(workId).find((r) => r.from_chapter === from && r.to_chapter === to) || null;
}

// 将一次性旧摘要拆成可追溯的十章窗口。摘要没有结构化章标记时按文本比例切片，
// 仍保留旧 summary 作为完整兼容源；新写入不会再把全部记忆塞进单一 cap。
function ensureMemorySegmentsFromSummary(workId, summary) {
  const chapters = prepare('SELECT id, position FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(Number(workId));
  if (!chapters.length || !String(summary || '').trim()) return [];
  const windows = [];
  for (let i = 0; i < chapters.length; i += 20) windows.push(chapters.slice(i, i + 20));
  const text = String(summary);
  // 没有章节标记的短摘要无法可靠地平均归属到全书。保守地放在开头窗口，
  // 避免一条五字摘要被复制成多个“看似覆盖全书”的空洞分段。
  const structured = /(?:EVENT_CHAPTER_|第\s*\d+\s*章)/i.test(text);
  if (!structured) {
    const target = text.length > 1200 ? windows[windows.length - 1] : windows[0];
    const from = Math.max(0, (Number(target[0].position) || 1) - 1);
    const to = Math.max(from, (Number(target[target.length - 1].position) || target.length) - 1);
    return [ensureMemorySegment(workId, from, to, text, target.map((c) => c.id))].filter(Boolean);
  }
  const size = Math.max(1, Math.ceil(text.length / windows.length));
  return windows.map((win, i) => ensureMemorySegment(
    workId,
    Math.max(0, (Number(win[0].position) || i * 20) - 1),
    Math.max(0, (Number(win[win.length - 1].position) || i * 20 + win.length) - 1),
    text.slice(i * size, i === windows.length - 1 ? undefined : (i + 1) * size),
    win.map((c) => c.id),
  )).filter(Boolean);
}

// 长期记忆超过该字数时标记 needs_compression，提示创作上下文里让 AI 优先压缩。
const MEMORY_COMPRESS_HINT = 1200;
// D8-#3：自动压缩的开关键（app_settings）。**默认关闭**——打开会真的产生 API 费用：
// 实测单次压缩模型产出 5.6k~22k 字（含推理，同样计费）。约束是"付费调用需先取得许可"。
const MEMORY_AUTO_COMPRESS_KEY = 'memory_auto_compress';
// 每个作品最多保留的历史版本数：超出自动剪除最旧的，防止 memory_versions 无限膨胀。
const MEMORY_VERSION_KEEP = 200;

// 保存作品的长期记忆摘要（git 式：每次变更自动写入 memory_versions 快照，可回滚）。
// 兼容旧调用 saveStoryMemory(workId, summary)；新调用可传 { source, note }。
function saveStoryMemory(workId, summary, opts = {}) {
  assertRestoreGenerationCurrent(undefined, 'memory.saveStoryMemory');
  summary = asString(summary);
  const prev = getStoryMemory(workId);
  if (prev === summary && summary !== '') {
    return { unchanged: true, work_id: workId, summary };
  }
  const source = asString(opts.source, 'manual') || 'manual';
  const note = asString(opts.note, '');
  const tx = opts.tx === true;
  // 事务体：写当前摘要 + 版本快照 + 版本保留策略。深度感知事务（可嵌在宿主事务里）。
  const run = () => {
    prepare(`
      INSERT INTO story_memories (work_id, summary, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(work_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at
    `).run(workId, summary, now());
    const info = prepare(`
      INSERT INTO memory_versions (work_id, summary, source, note, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(workId, summary, source, note, now());
    // 版本保留策略：只留最近 MEMORY_VERSION_KEEP 个，最旧的多余版本剪除。
    prepare(`
      DELETE FROM memory_versions
      WHERE work_id = ? AND id NOT IN (
        SELECT id FROM memory_versions WHERE work_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(workId, workId, MEMORY_VERSION_KEEP);
    return {
      ok: true, work_id: workId, summary, version_id: Number(info.lastInsertRowid), source,
      needs_compression: summary.length > MEMORY_COMPRESS_HINT
    };
  };
  if (tx) return run();
  const result = withTransaction(run);
  touchWork(workId);
  return result;
}



// 实体清单压缩（`compactEntityLinesWithinBudget`）与逐行压缩（`compactLinesWithinBudget`）
// 已随记忆压缩提示词一起搬进 ai/memory-compress-prompt.mjs——它们只有那一个调用方，
// 而那一整段提示词的组装现在由该模块负责（见下方 compressStoryMemory）。


// 自动压缩作品内容为长期记忆摘要。
async function compressStoryMemory(workId, onChunk, signal) {
  // 捕获压缩开始时的还原代次：模型等待期间若库被还原，旧摘要不得写入还原后的库。
  const taskGeneration = activeTaskGeneration();
  const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
  if (!work) throw new Error('作品不存在');

  // 章节正文**完整**读取：出场判定必须覆盖全文，只看头尾会漏掉长章节中段首次出现的实体，
  // 从而把它排除在零损失护栏之外。该读取仅发生在显式记忆压缩/护栏路径，不进常规生成上下文。
  const chapters = prepare(`SELECT title, summary, content
    FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC`).all(workId);
  const characters = prepare('SELECT name, identity, personality, status FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
  const worlds = prepare('SELECT title, content FROM world_entries WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);

  // 作品规模（正文总字数）：护栏的字数下限按它分档（2026-09-20 用户规格）。
  // 从已读入的行求和，不额外查库。
  const chapterChars = chapters.reduce((n, c) => n + String(c.content || '').length, 0);

  const chapterText = chapters.map((c) => `【${c.title}】${c.summary || ''} ${plainText(c.content || '')}`).join('\n');

  // 决策 D8-#3（用户 2026-09-16 规格）：按"**在章节里出现过没有**"把角色分成两侧。
  // 实测作品 #2：角色表 23 个，章节里真正出现过的只有 5 个。
  // 旧做法拿整张表当"必须保留"，等于一边把 18 个没出场的人喂给模型、一边罚它写出来——
  // 既造成假阳性，又与"没出现的一个都不许出现"冲突。
  // 现在：**只把出场过的喂进提示词**，未出场的一律不提；护栏两侧各自核对。
  const cast = partitionByAppearance({ characters, worldEntries: worlds, chapterText });
  const appearedNames = new Set(cast.appearedChars.map((c) => c.name));
  const appearedWorldTitles = new Set(cast.appearedWorlds.map((w) => w.title));
  const characterText = characters.filter((c) => appearedNames.has(c.name))
    .map((c) => `【${c.name}】${c.identity || ''} ${c.personality || ''} ${c.status || ''}`).join('\n');
  const worldText = worlds.filter((w) => appearedWorldTitles.has(w.title))
    .map((w) => `【${w.title}】${w.content}`).join('\n');

  // ⚠️ 2026-09-24 修掉的真实缺陷（质量回归，不是重构）：下面这段原先引用
  // `c.content_head` / `c.content_tail` 两个**已经不存在的查询别名**——2026-09-21 把
  // 出场判定改成读整章正文时删掉了那两个 `substr(...) AS ...`，而提示词里的引用留在原地。
  // 后果是静默的：`undefined` 让「最近章节尾部」那一段**永远是空的**（只剩三个标题），
  // 缺摘要的章节在"全部章节摘要"里也只剩标题。而提示词开头写着"后为最近章节尾部"。
  // 压缩器于是只能靠摘要工作，可摘要对**正在写的新章**往往还是空的——最新剧情最可能被漏掉，
  // 且摘要读起来照样通顺、不会报错。
  // 现在整段组装搬进 ai/memory-compress-prompt.mjs：纯函数、离线可断言，
  // `.p1-baseline/test-memory-compress-prompt.mjs` 直接检查"最近几章的正文确实进了提示词"。
  const prompt = buildCompressionPrompt({ work, chapters, characterText, worldText });

  // 记忆压缩是「读得多、写得少」的摘要任务。
  // 质量优先：产出的长期记忆会喂给之后**每一章**的上下文，质量影响是累积的。
  // 2026-09-18 起"质量优先"由**思考强度**表达（模型与快档同为 V4.1 Flash，见 ai/policy.mjs 文件头）；
  // 此前这里刻意不指定强度、沿用 ~/.dsh/settings.yaml 全局设置——那在换模型之后就不再成立，
  // 因为"更贵的模型"这个质量信号已经没有了。
  // D8-#4：带进度上报（此前用无 onChunk 的入口，进了作业设施 tail 也是空的）；
  // 并透传 abort signal，否则作业的"取消"到不了子进程（会一直 running）。
  const output = await runHarnessTaskWithProgress(
    prompt,
    {
      timeout: LONG_AI_TIMEOUT_MS,
      model: QUALITY_AI_MODEL,
      reasoningEffort: effortForTier('quality') || undefined,
      signal
    },
    typeof onChunk === 'function' ? onChunk : undefined);

  if (!isRestoreGenerationCurrent(taskGeneration)) {
    const err = new Error('还原代次已失效：旧代次的记忆压缩结果已放弃（未落库）');
    err.code = 'RESTORE_FENCED';
    err.status = 409;
    throw err;
  }

  // D8-#3：零损失护栏（**两侧**）。压缩是**有损**操作，而长期记忆会喂给之后每一章——
  // 丢一个角色或一条世界观，摘要读起来照样通顺，**不会报错**，是最难发现的一类损失。
  //   完整性：出场过的（主角+配角）一个都不许丢；且**字数下限随作品规模自适应**
  //           （2026-09-20 用户规格：长篇不能因为"名字都还在"就判为零损失——
  //            100 字摘要能把名字写全却丢光剧情线程/伏笔/角色状态）；
  //   无中生有：从未出场的**一个都不许冒出来**（用户 2026-09-16 规格）。
  const guard = checkCompression({
    compressed: output,
    mustKeep: mustKeepEntities({ characters: cast.appearedChars, worldEntries: cast.appearedWorlds }),
    // 规模从**已读入内存的章节行**求和，不额外查库（正文总字数决定下限档位）。
    storyChars: chapterChars,
  });
  const invention = checkNoInvention({
    compressed: output,
    mustNotMention: cast.absentChars.map((c) => c.name),
  });
  // 决策（用户 2026-09-16）：完整性**硬失败**（出场的一个都不许丢）；
  // "无中生有"**默认放行**——用户给的规格里"根据剧情需要出现"是允许，
  // 而"剧情需不需要"机器判不了。放行不等于不管：如实记日志（供事后核对），
  // 需要严格时用 NOVELSTUDIO_COMPRESS_STRICT_NO_INVENTION=1 改回拒绝。
  const inventionAction = inventionVerdict(invention.invented);
  if (!guard.ok || inventionAction === 'reject') {
    const reasons = [...guard.reasons, ...(inventionAction === 'reject' ? invention.reasons : [])];
    log({
      level: 'warn', layer: 'ai', kind: 'memory_compress_rejected',
      message: `记忆压缩被零损失护栏拒绝，**未落库**：${reasons.join('；')}`,
      context: {
        work_id: workId, length: guard.length,
        missing: guard.missing.slice(0, 20), invented: invention.invented.slice(0, 20),
        checked: guard.checked, absent_checked: invention.checked,
      }
    });
    const err = new Error(`压缩结果未通过零损失护栏（${reasons.join('；')}），已放弃本次压缩以免污染长期记忆。可重试。`);
    err.code = 'MEMORY_COMPRESS_GUARD';
    throw err;
  }
  if (inventionAction === 'allow') {
    // 放行但要留痕：这一类越界会被喂给之后每一章，看不见就等于没法事后发现。
    log({
      level: 'warn', layer: 'ai', kind: 'memory_compress_invented_allowed',
      message: `压缩结果提到了 ${invention.invented.length} 个未出场角色，按既定策略**放行**（未拦落库）`,
      context: { work_id: workId, invented: invention.invented.slice(0, 20), absent_checked: invention.checked }
    });
  }
  log({
    level: 'info', layer: 'ai', kind: 'memory_compress_ok',
    message: `记忆压缩通过零损失护栏（${guard.length} 字；出场实体 ${guard.checked} 个全保留，未出场 ${invention.checked} 个中 ${invention.invented.length} 个被提及但按策略放行）`,
    context: { work_id: workId, length: guard.length, checked: guard.checked, absent_checked: invention.checked, invented_count: invention.invented.length }
  });
  saveStoryMemory(workId, output, { source: 'compress' });
  return output;
}

// 🐞 运行追踪：长期记忆压缩是长任务（内含 AI 调用），单独成节点便于归因耗时。
compressStoryMemory = traceFn('compressStoryMemory（压缩长期记忆）', compressStoryMemory, { kind: 'fn', slowMs: 3000 });

// ---------- 模型自压缩的零损失护栏（D8-#3 续 · 2026-09-18）----------
// 上面那条护栏只保护**服务端自动压缩**。而插件人设教的恰恰是「模型自行把旧摘要+进展
// 压缩成 ≤800 字，再调 novel_memory_update 交上来」——**那条路此前没有护栏**：
// 模型丢掉一个角色照样静默落库，而这段记忆会喂给之后每一章，且摘要读起来照样通顺。
// 现在两条路共用同一份判据（`agentMemoryUpdateVerdict` 在 ai/memory-compress-guard.mjs），
// 靠工具显式标记来源（`guard:'agent'`）区分——**作者在界面手改不带标记，不受影响**。
// 判据读取章节正文做确定性出场扫描：只发生在模型自压缩写回时，不进 AI 计费路径。
function agentMemoryGuardOf(workId, summary) {
  const chapters = prepare(`SELECT title, summary, content
    FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC`).all(workId);
  const characters = prepare('SELECT name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
  const worldEntries = prepare('SELECT title FROM world_entries WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  const chapterText = chapters.map((c) => `【${c.title}】${c.summary || ''} ${plainText(c.content || '')}`).join('\n');
  // 作品规模一并传入：字数下限按它自适应（2026-09-20）。
  // 正文已在内存里，这里只是求和，不额外查库（实测 120 章规模下整条路径 ~8.7ms）。
  const storyChars = chapters.reduce((n, c) => n + String(c.content || '').length, 0);
  return agentMemoryUpdateVerdict({ characters, worldEntries, chapterText, summary, storyChars });
}

// ---------- 出场角色选择（评分制 · v0.8.0） ----------
// 解决旧实现的三个遗漏源：①兜底只取“按名字前 8”与剧情无关；②名字子串误命中、漏别名；
// ③新章节正文为空时只能靠标题/摘要碰运气。评分维度：剧情线关联 > 正文/摘要命中次数 >
// 蓝图·作者注·最近事件提及 > 最近章节摘要出场 > 人物关系网；兜底改为“最近出场优先”。
const SCENE_CHAR_CAP = 16;        // 出场角色卡数量上限
const SCENE_FALLBACK_COUNT = 8;   // 无命中信号时的兜底数量（最近出场优先，其次名字序）

// 名称出现次数统计：多字名称直接计数；单字 CJK 名称要求左右邻居不是 CJK 字符，
// 避免“云”命中“云彩/李云”这类子串误命中。别名与正式名同样处理。
function countNameHits(name, corpus) {
  const n = String(name || '');
  if (!n) return 0;
  const lower = n.toLowerCase();
  let count = 0;
  let idx = corpus.indexOf(lower);
  if (n.length >= 2) {
    while (idx !== -1) { count += 1; idx = corpus.indexOf(lower, idx + lower.length); }
    return count;
  }
  const isCJK = (ch) => /[\u3400-\u9FFF\uF900-\uFAFF]/.test(ch);
  while (idx !== -1) {
    const before = idx > 0 ? corpus[idx - 1] : '';
    const after = idx + 1 < corpus.length ? corpus[idx + 1] : '';
    if (!(isCJK(before) || isCJK(after))) count += 1;
    idx = corpus.indexOf(lower, idx + 1);
  }
  return count;
}

function namesOfCharacter(c) {
  return [c.name, ...String(c.aliases || '').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)];
}

// P1-1：同一作品里跨 run 残留的同一角色多张卡（如「 辰舟」/「辰舟」、「娄七娘（掌灯人…）」/「娄七娘」、
// 「子鼠（…“啮夜”…）」/「啮夜」）会同时被 sceneCast 选中，角色状态互相打架。
// 只按「规范化核心名 + 名字括号里的引号别名」归并（不做描述/外观相似度猜测，同名不同人不误伤）；
// 保留更新时间/主键更新的那张卡（本 run 新卡优先），旧卡从本次出场阵容剔除。
function sceneCastIdentityKeys(c) {
  const keys = new Set();
  const core = characterNameBase(c && c.name);
  if (core) keys.add(core);
  for (const q of characterNameQuotedAliases(c && c.name)) keys.add(q);
  return [...keys];
}
function dedupeSceneCastCharacters(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ranked = list.map((c, index) => ({
    c, index,
    ts: String((c && (c.updated_at || c.created_at)) || ''),
    id: Number(c && c.id) || 0,
  })).sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0) || b.id - a.id || a.index - b.index);
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const item of ranked) {
    const keys = sceneCastIdentityKeys(item.c);
    if (keys.some((k) => seen.has(k))) {
      dropped.push({
        id: Number(item.c && item.c.id) || 0,
        name: String((item.c && item.c.name) || ''),
        reason: 'duplicate_identity',
      });
      continue;
    }
    for (const k of keys) seen.add(k);
    kept.push(item);
  }
  // 保持调用方传入的原始顺序（评分顺序/名字序不应被这里的按时间排序改变）。
  kept.sort((a, b) => a.index - b.index);
  return { kept: kept.map((x) => x.c), dropped };
}

// 评分制选择出场角色：返回 { sceneCharacters（按得分降序，含兜底）, scores: Map }。
// opts：{ plotlineId, corpus, extraTexts, recentSummaries }
function selectSceneCharacters(workId, opts = {}) {
  // T5：允许调用方传入「已按游标过滤」的角色行（启用时态引擎时默认只带已登记角色）。
  // 默认只取未归档角色（archived=1 = 已归档，可恢复；不参与出场选择）。
  const rawCharacters = Array.isArray(opts.characters) ? opts.characters : prepare('SELECT * FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
  // 归档角色不进出场候选（调用方传入的已过滤列表也再挡一次，避免绕过）；同名跨 run 重复卡按规范化身份归并。
  const activeCharacters = rawCharacters.filter((c) => Number(c && c.archived || 0) !== 1);
  const characterDedupe = dedupeSceneCastCharacters(activeCharacters);
  const all = characterDedupe.kept;
  const scores = new Map();
  const add = (id, pts) => scores.set(id, (scores.get(id) || 0) + pts);
  const hitsOf = (c, text) => namesOfCharacter(c).reduce((sum, nm) => sum + countNameHits(nm, text), 0);

  // 1) 剧情线关联（最强信号）
  if (opts.plotlineId) {
    const rows = prepare('SELECT character_id FROM plotline_characters WHERE plotline_id = ? ORDER BY id ASC').all(opts.plotlineId);
    rows.forEach((r) => add(Number(r.character_id), 100));
  }
  // 1b) 作者在「上下文预览」面板手动强制带入的角色（章节级覆盖，最高优先）
  for (const id of opts.forceIds || []) add(Number(id), 1000);

  const corpus = String(opts.corpus || '').toLowerCase();
  const extraCorpus = String((opts.extraTexts || []).join(' ')).toLowerCase();
  const recentCorpus = String((opts.recentSummaries || []).join(' ')).toLowerCase();

  for (const c of all) {
    // 2) 正文/摘要命中：每命中 +12，封顶 60
    const mainHits = hitsOf(c, corpus);
    if (mainHits > 0) add(c.id, Math.min(mainHits * 12, 60));
    // 3) 蓝图/作者注/最近事件提及：每命中 +10，封顶 40
    const extraHits = hitsOf(c, extraCorpus);
    if (extraHits > 0) add(c.id, Math.min(extraHits * 10, 40));
    // 4) 最近章节摘要出场：每章 +8，封顶 24
    const recentHits = hitsOf(c, recentCorpus);
    if (recentHits > 0) add(c.id, Math.min(recentHits * 8, 24));
  }

  // 5) 关系网：与已有信号角色（剧情线/正文命中/蓝图提及，≥10 分）有直接关系的角色 +5/条，封顶 20
  const signaled = new Set([...scores.keys()].filter((id) => (scores.get(id) || 0) >= 10));
  if (signaled.size) {
    const relations = prepare('SELECT from_character_id, to_character_id FROM character_relations WHERE work_id = ?').all(workId);
    const linkCount = new Map();
    for (const r of relations) {
      if (signaled.has(r.from_character_id) && !signaled.has(r.to_character_id)) {
        linkCount.set(r.to_character_id, (linkCount.get(r.to_character_id) || 0) + 1);
      }
      if (signaled.has(r.to_character_id) && !signaled.has(r.from_character_id)) {
        linkCount.set(r.from_character_id, (linkCount.get(r.from_character_id) || 0) + 1);
      }
    }
    for (const [id, n] of linkCount) add(id, Math.min(n * 5, 20));
  }

  const ranked = all
    .map((c) => ({ c, s: scores.get(c.id) || 0 }))
    .sort((a, b) => b.s - a.s || String(a.c.name).localeCompare(String(b.c.name), 'zh'));

  const chosen = ranked.filter((r) => r.s > 0);
  if (chosen.length < SCENE_FALLBACK_COUNT) {
    const rest = ranked.filter((r) => r.s <= 0);
    chosen.push(...rest.slice(0, SCENE_FALLBACK_COUNT - chosen.length));
  }
  return { sceneCharacters: chosen.slice(0, SCENE_CHAR_CAP).map((r) => r.c), scores, deduped: characterDedupe.dropped };
}

// 出场角色卡构建：逐卡截断、核心字段保底，避免“整层头部盲截”把靠后的角色整卡切掉。
// 长字段（背景/对话示例/系统提示/外貌/标签）分级压缩；即使预算耗尽，每张卡的名字/
// 身份/性格/当前状态核心信息必保。
// ⚠️ `cap` 刻意**不给默认值**：它的单点在 `layers.mjs` 的 `entityCap`，
// 调用方一律用 `entityCapOfId('characters')` 取值。早先这里写着 `cap = 4000`，
// 与调用处的 `4000`、规格里的 `entityCap: 4000` 构成三份拷贝。
function buildCharacterCards(chars, cap) {
  if (!Number.isFinite(cap)) throw new Error('buildCharacterCards 需要显式的实体上限（见 layers.mjs 的 entityCapOfId）');
  const FIELD_LABELS = [
    ['background', '背景', [500, 300, 150, 80, 0]],
    ['mes_example', '对话示例（学习其口吻）', [400, 200, 100, 0]],
    ['system_prompt', '角色系统提示', [400, 200, 100, 0]],
    ['appearance', '外貌', [400, 200, 100, 0]],
    ['tags', '标签', [200, 100, 0]]
  ];
  const coreOf = (c) => [
    `【${c.name}】`,
    c.identity ? `身份：${c.identity}` : '',
    c.personality ? `性格：${c.personality}` : '',
    c.status ? `当前状态：${c.status}` : ''
  ].filter(Boolean).join('\n');
  const cardOf = (c, level) => {
    const parts = [coreOf(c)];
    for (const [field, label, limits] of FIELD_LABELS) {
      const lim = limits[Math.min(level, limits.length - 1)];
      const v = String(c[field] || '').trim();
      if (lim > 0 && v) parts.push(`${label}：${v.slice(0, lim)}`);
    }
    return parts.join('\n');
  };
  const maxLevel = Math.max(...FIELD_LABELS.map(([, , limits]) => limits.length)) - 1;
  let level = 0;
  let text = chars.map((c) => cardOf(c, 0)).join('\n\n');
  while (text.length > cap && level < maxLevel) {
    level += 1;
    text = chars.map((c) => cardOf(c, level)).join('\n\n');
  }
  // 极端兜底：所有长字段已丢弃仍超限时，逐卡按均分预算截断（核心信息尽量保留）。
  if (text.length > cap && chars.length) {
    // 最后一级只移除可选长字段，绝不对整张卡做 slice，避免把靠后的角色核心信息切掉。
    const coreText = chars.map((c) => coreOf(c)).join('\n\n');
    if (coreText.length <= cap) {
      const optionalBudget = cap - coreText.length;
      const perOptional = Math.floor(optionalBudget / chars.length);
      let extra = optionalBudget - perOptional * chars.length;
      text = chars.map((c) => {
        const optional = FIELD_LABELS.map(([field, label]) => {
          const v = String(c[field] || '').trim();
          return v ? `${label}：${v}` : '';
        }).filter(Boolean).join('\n');
        const take = perOptional + (extra-- > 0 ? 1 : 0);
        return `${coreOf(c)}${take > 0 && optional ? `\n${optional.slice(0, take)}` : ''}`;
      }).join('\n\n');
    } else {
      // 核心字段本身已超实体预算：保留完整核心信息，让装配器通过 overflow 显式报告，
      // 不把人物身份/性格/状态静默截断成不可用的半句话。
      text = coreText;
    }
  }
  return level > 0 ? `${text}\n…（角色卡层超预算：长字段已分级压缩，每张卡核心信息完整）` : text;
}

// 世界观词条统一筛选：固定(pinned)优先 + 关键词命中，按 priority 降序限量 30。
// buildAIContext（UI 预览）与 buildNovelContext（创作内核）共用，避免两套规则分叉。
function pickWorldEntries(workId, corpus) {
  const rows = prepare('SELECT * FROM world_entries WHERE work_id = ? ORDER BY is_pinned DESC, priority DESC, position ASC, id ASC').all(workId);
  const corpusText = String(corpus || '').toLowerCase();
  const out = [];
  for (const entry of rows) {
    if (out.length >= 30) break;
    const pinned = Number(entry.is_pinned) === 1;
    let matched = pinned;
    if (!matched) {
      let keywords = String(entry.keywords || '').split(/[,，、\s]+/).map((k) => k.trim().toLowerCase()).filter(Boolean);
      // P1-1：历史数据里 OCB 自动入典的 world_entry 可能 keywords 为空（#64–#72 实测一条未命中）。
      // 读取时按与写入同一份确定性规则从标题/内容补关键词，让已入库的规则/物件也能命中后续 prompt。
      if (!keywords.length) {
        const derived = suggestWorldEntryKeywords({ title: entry.title, content: entry.content });
        keywords = derived ? derived.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean) : [];
        const titleText = String(entry.title || '').trim().toLowerCase();
        if (titleText.length >= 2) keywords.push(titleText);
      }
      matched = keywords.some((k) => corpusText.includes(k));
    }
    if (matched) out.push(entry);
  }
  return out;
}

// 设定词条筛选：与世界观词条同源思路，但 terms 表没有 pinned/priority，
// 因此用「关键词命中权重 + 最近更新优先」作为稳定排序，保证最近归档的
// 稀缺度/属性/素材库等写作约束在相关章节装配时优先可见。
function pickTerms(workId, corpus) {
  const rows = prepare('SELECT * FROM terms WHERE work_id = ? ORDER BY updated_at DESC, id DESC').all(workId);
  const corpusLower = String(corpus || '').toLowerCase();
  const tokens = corpusLower
    .split(/[\s,，、。；;！？?：“”"'‘’（）()/\\]+/)
    .map((k) => k.trim())
    .filter((k) => k.length >= 2)
    .slice(0, 60);
  const scored = rows.map((t, idx) => {
    const title = String(t.title || '').toLowerCase();
    const tags = String(t.tags || '').toLowerCase();
    const content = String(t.content || '').slice(0, 800).toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (title.includes(token)) score += 3;
      if (tags.includes(token)) score += 2;
      if (content.includes(token)) score += 1;
    }
    // 标题含「体系/素材库」的词条是跨章写作约束（稀缺度、属性分类、收力素材），
    // 视为 pinned 等价物置顶，避免被关键词命中权重挤到 cap 之外。
    if (/体系|素材库|写作标准/.test(title)) score += 8;
    if (idx < 6) score += 1; // 最近更新的词条视为当前写作约束的候选，避免全量不可见
    return { t, score };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.t.id - b.t.id)
    .slice(0, 12)
    .map((x) => x.t);
}

// 根据章节自动组装 AI 上下文：相关角色卡、激活的世界观词条、作者注。
function buildAIContext(chapterId) {
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
  if (!chapter) return null;
  const work = prepare('SELECT * FROM works WHERE id = ?').get(chapter.work_id);
  if (!work) return null;

  const allChap = prepare('SELECT id, title, summary, position FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(work.id);
  const pos = allChap.findIndex((c) => c.id === chapter.id);
  const prevChapRow = pos > 0 ? allChap[pos - 1] : null;

  // 固定词条始终激活；关键词词条在标题/摘要/正文中匹配到关键词时激活。
  const corpus = [chapter.title, chapter.summary, plainTextHead(chapter.content, 3000), work.description].join(' ').toLowerCase();

  // 出场角色：评分制选择（剧情线关联 > 正文/摘要命中 > 蓝图/作者注/最近事件 > 最近章节摘要 > 关系网），
  // 兜底为“最近出场优先”，不再“按名字前 8”；新章节正文为空时蓝图/作者注里的角色也能命中。
  let blueprint = null;
  try { blueprint = JSON.parse(chapter.blueprint_json || '{}'); } catch (_) { blueprint = null; }
  const recentEvents = listStoryEvents(work.id, 12);
  // 未闭合伏笔：与创作内核（buildNovelContext）同源——kind=foreshadow 且未 resolved/dropped；
  // 直连成文不再有 novel_consistency 工具兜底，必须内联进 AI 上下文（质量优先模式）。
  const openForeshadows = listStoryEvents(work.id, 200)
    .filter((e) => e.kind === 'foreshadow' && e.foreshadow_status !== 'resolved' && e.foreshadow_status !== 'dropped')
    .slice(0, 20);
  const forcedIds = String(chapter.context_character_ids || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const { sceneCharacters: characters } = selectSceneCharacters(work.id, {
    plotlineId: chapter.plotline_id,
    corpus,
    forceIds: forcedIds,
    extraTexts: [chapter.author_note, work.author_note, JSON.stringify(blueprint || {}), recentEvents.map((e) => e.summary).join(' ')],
    recentSummaries: [...allChap.slice(Math.max(0, pos - 3), pos).map((c) => c.summary || ''), chapter.summary || '']
  });

  const worldEntries = pickWorldEntries(work.id, corpus);
  const termEntries = pickTerms(work.id, corpus);

  const charNames = characters.map((c) => c.name).join('、');
  const replaceVars = (text = '') => String(text)
    .replace(/\{title\}/g, chapter.title || '')
    .replace(/\{work\}/g, work.title || '')
    .replace(/\{characters\}/g, charNames)
    .replace(/\{summary\}/g, chapter.summary || '');

  // 创作内核增强：前文衔接尾巴、最近事件、写作红线（供提示词注入/界面预览）
  let storyTail = '';
  if (prevChapRow) {
    const pc = prepare('SELECT content FROM chapters WHERE id = ?').get(prevChapRow.id);
    if (pc) storyTail = plainTextTail(pc.content || '', 1200);
  }
  if (!storyTail) storyTail = plainTextTail(chapter.content || '', 1200);
  const redlineRows = listRedlines(work.id);
  const targetWords = (Number(chapter.target_words) > 0 ? Number(chapter.target_words) : 0)
    || Number(work.default_chapter_words) || 2000;
  // 题材契约 / 反馈（2026-12-19，additive）：只读附加字段，不进 assembled、不改层预算。
  const genreContract = resolveWorkContract(work);
  let canonFeedback = [];
  try { canonFeedback = canonStore.recentFeedbackText(work.id, 20); } catch (_) { canonFeedback = []; }
  const visibleMemorySegments = listStoryMemorySegments(work.id, pos);
  const visibleStoryMemory = visibleMemorySegments.map((segment) => `【记忆段 ${segment.from_chapter + 1}-${segment.to_chapter + 1}章】${segment.summary}`).join('\n');

  return {
    _chapter: chapter, // 内部字段：供 /api/ai_context 复用原始章节行做语义召回，返回前删除
    work: {
      id: work.id, title: work.title,
      default_chapter_words: Number(work.default_chapter_words) || 2000,
      total_chapters: Number(work.total_chapters) || 0,
      story_structure: work.story_structure || '',
      narrative_pov: work.narrative_pov || '',
      style_positive: work.style_positive || ''
    },
    chapter: { id: chapter.id, title: chapter.title, summary: chapter.summary, blueprint, target_words: targetWords },
    prev_chapter: prevChapRow ? { id: prevChapRow.id, title: prevChapRow.title } : null,
    characters,
    world_entries: worldEntries,
    terms: termEntries,
    story_memory: visibleStoryMemory,
    story_tail: storyTail,
    recent_events: recentEvents.map((e) => ({ kind: e.kind, summary: e.summary, chapter_id: e.chapter_id, created_at: e.created_at })),
    open_foreshadows: openForeshadows.map((e) => ({ id: e.id, summary: e.summary, chapter_id: e.chapter_id, resolves_event_id: e.resolves_event_id })),
    redlines: redlineRows.map((r) => ({ kind: r.kind, pattern: r.pattern, note: r.note, exceptions: Array.isArray(r.exceptions) ? r.exceptions : [] })),
    style_contract: renderStyleContract(redlineRows, work.style_positive || ''),
    work_author_note: replaceVars(work.author_note || ''),
    chapter_author_note: replaceVars(chapter.author_note || ''),
    // 2026-12-19（additive，契约 §3）：题材契约 / 叙事块 / 作者反馈。
    // 同步版本无法 await 动态 import：narrative_blocks 的 rhythm/threads/foreshadow 先留空，
    // /api/ai_context 会用 buildNovelContext 的完整结果覆盖（同一份 work/chapter）。
    genre_contract: genreContract,
    narrative_blocks: emptyNarrativeBlocks(genreContract.block),
    canon_feedback: canonFeedback
  };
}

// 🐞 运行追踪：出场角色选择与 UI 预览版上下文装配的函数级节点。
// 这两处是「AI 到底带了什么进上下文」的关键路径，耗时与规模都值得单独看。
selectSceneCharacters = traceFn('selectSceneCharacters（选出场角色）', selectSceneCharacters, { kind: 'fn', slowMs: 200 });
buildAIContext = traceFn('buildAIContext（UI 预览上下文）', buildAIContext, { kind: 'fn', slowMs: 300 });

// ---------- 创作内核：写作红线 / 事件账本 / 记忆版本 / 场景上下文 ----------
// 供 dsh 创作插件与后续 UI 调用；生成前取上下文、生成后扫描红线、落事件与记忆快照。

// 默认红线种子来自版本化目录（ai/editing/redline-catalog.mjs：legacy 28 条 + G6 有来源 130 条）。
// 不再在 server.js 里另抄一份 DEFAULT_REDLINES —— 两份清单必然漂移。
// legacy 的 kind/pattern/note 文案与顺序由目录原样保留。
const DEFAULT_REDLINES = LEGACY_DEFAULT_REDLINES;

const VALID_REDLINE_KINDS = new Set(['word', 'phrase', 'regex', 'format']);

function insertCatalogRedlineRow(stmt, entry) {
  stmt.run(
    null, entry.kind, entry.pattern, entry.note || '', JSON.stringify(Array.isArray(entry.exceptions) ? entry.exceptions : []),
    1, entry.key, REDLINE_CATALOG_VERSION,
  );
}

/**
 * 首次启动 / 目录升级时写入红线种子（work_id 为空 = 全局默认）。
 *
 * 规则（T15）：
 *   · 全新库（未 seeded 且全局行为 0）：seed **全部目录规则**（legacy + sourced，共 158 行），
 *     每行写 catalog_key / catalog_version；记录 app_settings `redlines_seeded=1`、
 *     `redlines_catalog_version=目录版本`；
 *   · 旧库升级（已有全局行，或 seeded=1 但 `redlines_catalog_version` 缺失/落后）：**只追加**
 *     目录里的 sourced 新条目；不覆盖/不删除作者自定义与作品级覆盖、不重新启用已关闭项、
 *     不重复插入（按 catalog_key 与 kind+pattern 双重判重）；与 legacy 默认同 kind+pattern 的
 *     sourced 条目在升级时跳过——历史已被作者删除的旧默认不得复活；
 *   · 作者清空/删除全局默认后不得因重启复活：`redlines_catalog_version` 已等于当前版本时直接返回；
 *     即使版本落后，只要 seeded=1 且全局行为 0（作者清空了全部全局默认）也只记版本、不灌回。
 */
/**
 * 目录规则修订同步（NR-15）：同一 catalog_key 的 pattern 在目录里被修正（版本号不变）时，
 * 把旧库里「仍带该 catalog_key、kind 一致、pattern 仍是旧版本」的全局行同步为新 pattern。
 * 作者改过 pattern 的行在保存时 catalog_key 会被清空（CR-23），不会被这里覆盖。
 */
function syncCatalogRedlinePatterns() {
  try {
    const rows = prepare("SELECT id, kind, pattern, catalog_key FROM writing_redlines WHERE work_id IS NULL AND catalog_key IS NOT NULL AND catalog_key <> ''").all();
    if (!rows.length) return;
    const byKey = new Map(REDLINE_CATALOG.map((e) => [e.key, e]));
    const update = prepare('UPDATE writing_redlines SET pattern = ? WHERE id = ?');
    for (const row of rows) {
      const entry = byKey.get(String(row.catalog_key || ''));
      if (!entry || entry.kind !== row.kind || entry.pattern === row.pattern) continue;
      update.run(entry.pattern, Number(row.id));
    }
  } catch (e) {
    log({ level: 'warn', layer: 'app', kind: 'redline_catalog_sync_failed', message: `红线目录修订同步失败：${e.message}` });
  }
}

function seedRedlinesIfEmpty() {
  syncCatalogRedlinePatterns();
  const seeded = getAppSettingDb('redlines_seeded', '') === '1';
  const seededVersion = getAppSettingDb('redlines_catalog_version', '');
  if (seeded && seededVersion === REDLINE_CATALOG_VERSION) return;
  const globalCount = Number(prepare('SELECT COUNT(*) AS c FROM writing_redlines WHERE work_id IS NULL').get().c) || 0;
  const insertStmt = prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled, catalog_key, catalog_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  if (!seeded && globalCount === 0) {
    // 新库：seed 全部目录规则（legacy + sourced）。
    withTransaction(() => {
      for (const entry of REDLINE_CATALOG) insertCatalogRedlineRow(insertStmt, entry);
      setAppSettingDb('redlines_seeded', '1');
      setAppSettingDb('redlines_catalog_version', REDLINE_CATALOG_VERSION);
    });
    return;
  }
  // 作者清空/删光全局默认：尊重作者选择，不因升级把默认灌回来（只记版本，防以后重复判断）。
  if (seeded && globalCount === 0) {
    setAppSettingDb('redlines_catalog_version', REDLINE_CATALOG_VERSION);
    return;
  }
  // 旧库升级：只追加 sourced 新条目。
  const existingRows = prepare('SELECT kind, pattern, catalog_key FROM writing_redlines WHERE work_id IS NULL').all();
  const existingKindPattern = new Set(existingRows.map((r) => `${r.kind}:${r.pattern}`));
  const existingKeys = new Set(existingRows.map((r) => String(r.catalog_key || '')).filter(Boolean));
  // P3-05：目录有版本时，只追加「比已灌入版本更新」的条目。
  // 这样作者删掉的旧版 sourced 条目在下次升级时不会被当作“缺失”重新灌回；
  // seededVersion 为空（pre-T15 旧库）时仍按旧行为补齐全部 sourced 条目。
  const versionRank = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})\.(\d+)$/.exec(String(v || '').trim());
    if (!m) return null;
    return Number(m[1]) * 100000000 + Number(m[2]) * 1000000 + Number(m[3]) * 10000 + Number(m[4]);
  };
  const seedRank = versionRank(seededVersion);
  const introducedAfterSeed = (entry) => {
    if (!seededVersion || seedRank === null) return true;
    const r = versionRank(entry.introduced_in);
    // 无法解析 introduced_in 的目录项保守按“新条目”处理，保持旧行为不丢条目。
    return r === null ? true : r > seedRank;
  };
  const toAdd = REDLINE_CATALOG.filter((entry) => entry.sourced
    && introducedAfterSeed(entry)
    && !existingKeys.has(entry.key)
    && !existingKindPattern.has(`${entry.kind}:${entry.pattern}`)
    // 与 legacy 默认同 kind+pattern：即使旧行已被作者删除也不再补回（历史已删除的旧默认不恢复）。
    && !legacyEntryFor(entry.kind, entry.pattern));
  withTransaction(() => {
    for (const entry of toAdd) {
      // 双保险：重复启动/并发场景下按 (kind, pattern) 再查一次，绝不重复插入。
      const dup = prepare('SELECT id FROM writing_redlines WHERE work_id IS NULL AND kind = ? AND pattern = ? LIMIT 1').get(entry.kind, entry.pattern);
      if (dup) continue;
      insertCatalogRedlineRow(insertStmt, entry);
    }
    setAppSettingDb('redlines_seeded', '1');
    setAppSettingDb('redlines_catalog_version', REDLINE_CATALOG_VERSION);
  });
}

// 读取红线：全局默认 + 作品级覆盖（作品级存在时优先于同名全局项）。
// 解析红线条目的豁免词清单（JSON 数组字符串 → 字符串数组）。
function parseRedlineExceptions(row) {
  try {
    const arr = JSON.parse(String(row.exceptions || '[]'));
    return Array.isArray(arr) ? arr.map((s) => String(s).trim()).filter(Boolean).slice(0, 20) : [];
  } catch (_) { return []; }
}

/** 给一条红线行附上目录来源信息（catalog_key / sourced / source_refs / sources）。 */
function decorateRedlineRow(row) {
  const prov = provenanceOf(row.kind, row.pattern, row.catalog_key);
  return {
    ...row,
    exceptions: parseRedlineExceptions(row),
    catalog_key: prov.catalog_key,
    sourced: prov.sourced,
    source_refs: prov.source_refs,
    sources: prov.sources,
  };
}

function listRedlines(workId) {
  const globalRows = prepare('SELECT * FROM writing_redlines WHERE work_id IS NULL ORDER BY id ASC').all();
  const workRows = workId ? prepare('SELECT * FROM writing_redlines WHERE work_id = ? ORDER BY id ASC').all(workId) : [];
  // 同一 kind+pattern 在新库里可能同时有 legacy 与 sourced 两行（目录全量 seed）：
  // legacy 优先——保持 legacy 的既有文案与门禁级别不变；来源明细仍可从目录按 key 查询。
  // 作品级覆盖行按 kind+pattern 覆盖全局（旧语义）；作者自定义行不带 catalog_key 时按 kind+pattern 关联目录。
  const byKey = new Map();
  for (const r of globalRows) {
    if (!Number(r.enabled)) continue;
    const key = `${r.kind}:${r.pattern}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, r); continue; }
    const prevSourced = provenanceOf(prev.kind, prev.pattern, prev.catalog_key).sourced;
    const nextSourced = provenanceOf(r.kind, r.pattern, r.catalog_key).sourced;
    if (prevSourced && !nextSourced) { byKey.set(key, r); continue; }
    if (!prevSourced && nextSourced) continue;
    byKey.set(key, r);
  }
  for (const r of workRows) {
    const key = `${r.kind}:${r.pattern}`;
    if (Number(r.enabled)) byKey.set(key, r);
    else byKey.delete(key);
  }
  return [...byKey.values()].map(decorateRedlineRow);
}

// 全量替换某一 scope 的红线（workId 为空则替换全局默认）。
// 校验：类型白名单（含 format）、模式非空、长度上限（防病态正则）、regex 可编译、
// format 必须是 `format:<已知 id>`（未知 id 直接拒绝，避免存进去却永远扫不到——比静默接受更诚实）。
// 目录元数据：提交了 catalog_key 且属于目录则保留；否则按 kind+pattern 从目录推导
//（作品级覆盖行不要求带 key 也能识别 sourced）。作者自定义条目（目录里没有）key/版本留空。
function replaceRedlines(workId, entries) {
  if (!Array.isArray(entries)) throw new Error('entries 必须是数组');
  const MAX_PATTERN = 500;
  const normalized = [];
  for (const e of entries) {
    const kind = asString(e.kind, 'phrase');
    if (!VALID_REDLINE_KINDS.has(kind)) throw new Error(`未知红线类型：${kind}`);
    // NR-17：所有 kind 保存前统一 trim——format 校验/扫描器/目录查找都按 trim 后的文本匹配，
    // 旧实现把首尾空格原样存库，导致 format 校验虽过但目录查找（catalog_key）丢来源、word 规则按字面空格不命中。
    const pattern = asString(e.pattern, '').trim();
    if (!pattern) throw new Error('红线模式不能为空');
    if (pattern.length > MAX_PATTERN) throw new Error(`红线模式过长（上限 ${MAX_PATTERN} 字符）`);
    if (kind === 'regex') {
      // CR-30：用结构检查替换原先只认简单嵌套量词的直线启发式；同时覆盖 (a|a?)+ / (a|aa)+ 等形态；
      // NR-09：追加连续重叠量词（a?a?…b / a*a*a*c）与反向引用（\1）拦截。
      const safety = checkRedlineRegexSafety(pattern);
      if (!safety.ok) throw new Error(safety.reason);
    }
    if (kind === 'format' && !isValidFormatPattern(pattern)) {
      throw new Error(`未知 AI 味格式：${pattern.slice(0, 80)}（可选：${KNOWN_FORMAT_IDS.join(' / ')}）`);
    }
    const exceptions = Array.isArray(e.exceptions)
      ? e.exceptions.map((s) => asString(s, '').trim()).filter(Boolean).slice(0, 20)
      : [];
    if (exceptions.some((s) => s.length > 100)) throw new Error('豁免词过长（单个上限 100 字符）');
    const rawCatalogKey = asString(e.catalog_key, '');
    // CR-23：kind/pattern 与旧 key 不一致时 catalogEntryFor 会回落/返回 null，旧来源不再沿用。
    const entry = catalogEntryFor(kind, pattern, rawCatalogKey);
    // P3-10：作者填写的来源/说明链接随行持久化（上限 1000 字，防止异常大字段）。
    const source = asString(e.source, '').trim().slice(0, 1000);
    normalized.push({
      kind, pattern,
      note: asString(e.note, ''),
      exceptions,
      enabled: e.enabled === false ? 0 : 1,
      catalogKey: entry ? entry.key : '',
      catalogVersion: entry ? REDLINE_CATALOG_VERSION : '',
      source,
    });
  }
  withTransaction(() => {
    prepare('DELETE FROM writing_redlines WHERE work_id IS ?').run(workId ?? null);
    const stmt = prepare('INSERT INTO writing_redlines (work_id, kind, pattern, note, exceptions, enabled, catalog_key, catalog_version, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const e of normalized) {
      stmt.run(workId ?? null, e.kind, e.pattern, e.note, JSON.stringify(e.exceptions), e.enabled, e.catalogKey, e.catalogVersion, e.source);
    }
  });
  return listRedlines(workId);
}

// ── 风格红线契约渲染（T15：sourced 规则紧凑分组，legacy 保持旧逐行+note）────────────
const REDLINE_KIND_NAMES = { word: '慎用词', phrase: '慎用句式', regex: '句式模式', format: 'AI 味格式' };
const REDLINE_SOURCED_KIND_ORDER = ['word', 'phrase', 'regex', 'format'];
const STYLE_CONTRACT_TARGET_CHARS = 3800;

function redlineKindName(kind) {
  return REDLINE_KIND_NAMES[kind] || '慎用句式';
}

/** 红线在契约文本里的显示形式：format 用短标签（如「长破折号滥用」），其余用 pattern 本身。 */
function redlineDisplayPattern(row) {
  const pattern = String(row.pattern || '');
  return row.kind === 'format' ? formatDisplayLabel(pattern) : pattern;
}

/**
 * sourced 规则 → 按 kind 分组的短行（只放 pattern，不含 note/来源）。
 * 超过预算时可传 maxPerLine / onePerKind 继续压缩：每组保底留 1 条代表，并标注「共 N 条」。
 */
function buildSourcedRedlineLines(sourcedRows, { onePerKind = false, maxPerLine = 0 } = {}) {
  const groups = new Map();
  for (const r of sourcedRows) {
    const kind = String(r.kind || 'phrase');
    const text = redlineDisplayPattern(r);
    if (!text) continue;
    const list = groups.get(kind) || [];
    if (!list.includes(text)) list.push(text);
    groups.set(kind, list);
  }
  const kinds = [...REDLINE_SOURCED_KIND_ORDER, ...[...groups.keys()].filter((k) => !REDLINE_SOURCED_KIND_ORDER.includes(k))];
  const lines = [];
  for (const kind of kinds) {
    const all = groups.get(kind);
    if (!all || !all.length) continue;
    const label = redlineKindName(kind);
    const total = all.length;
    let items = onePerKind ? all.slice(0, 1) : all.slice();
    if (maxPerLine > 0) {
      const build = (list) => `- [${label}] ${list.join('、')}${list.length < total ? `…（共 ${total} 条）` : ''}`;
      if (build(items).length > maxPerLine) {
        const kept = [];
        for (const it of all) {
          const cand = [...kept, it];
          if (kept.length > 0 && build(cand).length > maxPerLine) break;
          kept.push(it);
          if (build(kept).length > maxPerLine) break;
        }
        items = kept.length ? kept : all.slice(0, 1);
      }
    }
    lines.push(`- [${label}] ${items.join('、')}${items.length < total ? `…（共 ${total} 条）` : ''}`);
  }
  return lines;
}

// 把红线渲染成给模型看的“写作风格契约”文本；stylePositive 为作品级正向风格要求。
// T15：目录新增 130 条 sourced 规则后，若全带 note 会超过红线层 4000 字 cap：
//   · legacy 行保持旧格式（逐行 + 豁免 + note）——现有文案/行为不变；
//   · sourced 行按 kind 分组压缩成一行（只放 pattern/短标签，不含 note 与来源）；
//   · 总输出目标 ≤ 3800 字（保留正向风格）；仍超时优先继续压缩 sourced 组（保底每组 1 条代表）。
function renderStyleContract(rows, stylePositive = '') {
  const enabled = rows.filter((r) => Number(r.enabled));
  const legacyRows = enabled.filter((r) => !r.sourced);
  const sourcedRows = enabled.filter((r) => r.sourced);
  const legacyLines = legacyRows.map((r) => {
    const kindName = redlineKindName(r.kind);
    const exceptions = Array.isArray(r.exceptions) && r.exceptions.length ? `（豁免：${r.exceptions.join('、')}）` : '';
    return `- [${kindName}] ${r.pattern}${exceptions}${r.note ? `（${r.note}）` : ''}`;
  });
  const header = '【写作风格红线 · 反 AI 腔】请在写作时主动避免以下词句；若确需使用，每次出现前先问自己是否有更具体、更有画面感的写法：';
  const positive = String(stylePositive || '').trim();
  const assemble = (sourcedLines) => {
    const redlineLines = [...legacyLines, ...sourcedLines];
    const parts = [];
    if (redlineLines.length) parts.push([header, ...redlineLines].join('\n'));
    if (positive) parts.push(`【正向风格要求】本作品的风格追求（请主动体现，而非仅仅避免红线）：\n${positive}`);
    return parts.length ? parts.join('\n\n') : '（未启用任何红线规则）';
  };
  if (!sourcedRows.length) return assemble([]);
  let out = assemble(buildSourcedRedlineLines(sourcedRows));
  if (out.length <= STYLE_CONTRACT_TARGET_CHARS) return out;
  for (const opts of [{ maxPerLine: 600 }, { maxPerLine: 320 }, { maxPerLine: 180 }, { maxPerLine: 100 }, { onePerKind: true }]) {
    out = assemble(buildSourcedRedlineLines(sourcedRows, opts));
    if (out.length <= STYLE_CONTRACT_TARGET_CHARS) return out;
  }
  return out;
}

// 在文本中确定性扫描红线命中（用于生成后自查）。
// opts.skip_dialogue=true 时先剥掉引号内对话再扫：角色台词的口语词不应按叙述标准误杀。
// T15：支持 kind='format'（走 G6 runAiFlavorFormat 的确定性执行器），并给每条命中附 `sourced`：
//   · legacy 命中 sourced:false（保持旧结构字段 kind/pattern/note/count/sample 兼容）；
//   · 目录 sourced / 作者 format 等命中的 sourced:true（OCB 门禁据此只把它当建议级）。
// exceptions 对 format 的 sample 同样生效（sample 包含任一豁免词即跳过）。
// NR-09：旧库已存的作者自定义正则可能未经过新版本结构检查（a?a?…b / a*a*a*c / 反向引用）。
// 扫描时按 pattern 复验并缓存结果；不安全的正则直接跳过扫描并记录一次日志——绝不让主线程被拖死。
const redlineRegexSafetyCache = new Map();
function redlineRegexScanSafe(pattern) {
  if (redlineRegexSafetyCache.has(pattern)) return redlineRegexSafetyCache.get(pattern);
  const res = checkRedlineRegexSafety(pattern);
  redlineRegexSafetyCache.set(pattern, res.ok);
  if (!res.ok) {
    try {
      log({ level: 'warn', layer: 'app', kind: 'redline_regex_skipped', message: `红线正则未通过结构安全检查，已跳过扫描：${res.reason}（pattern=${String(pattern).slice(0, 120)}）` });
    } catch (_) { /* 日志失败不影响扫描 */ }
  }
  return res.ok;
}

function scanAgainstRedlines(rows, text, opts = {}) {
  const hits = [];
  // 扫描文本长度上限：防病态正则叠加超长输入导致的灾难性回溯阻塞事件循环。
  const source = String(text || '').slice(0, 1000000);
  if (!source) return hits;
  const clean = opts.skip_dialogue === true
    ? source.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|『[^』]*』/g, '')
    : source;
  if (!clean) return hits;
  for (const r of rows) {
    if (!Number(r.enabled)) continue;
    const pattern = String(r.pattern || '');
    if (!pattern || pattern.length > 500) continue; // 超长/异常模式跳过（防病态正则）
    const exceptions = Array.isArray(r.exceptions)
      ? r.exceptions.map((s) => String(s || '')).filter((s) => s.length > 0 && s.length <= 100)
      : [];
    // 行上有 sourced 布尔就用它（listRedlines 已解析）；手工构造的行（测试/旧调用）按目录补充解析。
    const sourced = typeof r.sourced === 'boolean'
      ? r.sourced
      : Boolean(provenanceOf(r.kind, pattern, r.catalog_key).sourced);
    let count = 0;
    let sample = '';
    try {
      if (r.kind === 'format') {
        // AI 味格式（Markdown 残留 / 列表 / 破折号滥用 / 三点并列…）：未知 id 返回 []（count=0，不抛错）。
        const found = runAiFlavorFormat(pattern, clean)
          .filter((h) => h && h.sample && !exceptions.some((e) => String(h.sample).includes(e)));
        count = found.length;
        sample = String(found[0]?.sample || '').slice(0, 240);
      } else if (r.kind === 'regex') {
        // NR-09：扫描前复验结构安全（缓存）——旧库病态规则跳过并记录，不把主线程卡死。
        if (!redlineRegexScanSafe(pattern)) continue;
        // CR-30：目录里人工审计过的 sourced 正则可扫到 100 万字符上限；
        // 作者自定义正则只扫前 CUSTOM_REGEX_TEXT_MAX_CHARS（4000）字符，配合结构安全校验降低主线程卡死风险。
        const scanText = sourced ? clean : clean.slice(0, CUSTOM_REGEX_TEXT_MAX_CHARS);
        const re = new RegExp(pattern, 'g');
        const found = (scanText.match(re) || []).filter((m) => !exceptions.some((e) => m.includes(e)));
        count = found.length;
        sample = found[0] || '';
      } else {
        let idx = -1;
        while ((idx = clean.indexOf(pattern, idx + 1)) !== -1) {
          // 豁免：命中位置与某个豁免词重叠时跳过（“眸 → 眼眸/回眸/眸色”这类整词豁免）。
          const exempt = exceptions.some((e) => {
            const start = Math.max(0, idx - e.length + 1);
            const end = Math.min(clean.length, idx + pattern.length + e.length - 1);
            return clean.slice(start, end).includes(e);
          });
          if (exempt) continue;
          count += 1;
          if (!sample) sample = clean.slice(Math.max(0, idx - 14), idx + pattern.length + 14);
        }
      }
    } catch (_) { /* 非法正则/格式跳过 */ }
    if (count > 0) {
      hits.push({ kind: r.kind, pattern, note: r.note || '', count, sample: sample || '', sourced });
    }
  }
  return hits.sort((a, b) => b.count - a.count);
}

// 🐞 运行追踪：红线扫描可能跑大量正则（正文越长越慢），单独成节点便于识别卡顿来源。
scanAgainstRedlines = traceFn('scanAgainstRedlines（写作红线扫描）', scanAgainstRedlines, { kind: 'fn', slowMs: 150 });

// ---------- 确定性连续性预检：豁免与阈值的存储（2026-09-22 报告 · 第 1 步）----------
// 两样都落 `app_settings`（key-value，零迁移、零 schema 改动）：
//   continuity_exemptions:<workId> → {"character:67": {"reason": "…", "at": "…"}}
//   continuity_thresholds:<workId> → {"plotlineStallChapters": 4, "systemMentionMax": 15}
// ⚠️ 存成对象而不是数组：豁免要能带上"为什么"，将来界面/导出要看得到判定的依据。
// ⚠️ 解析失败一律退回空对象：**坏配置不该让预检整个不可用**（宁可少一条豁免，也不要报错挡住写作）。
function readWorkScopedSetting(prefix, workId) {
  try {
    const raw = JSON.parse(getAppSettingDb(`${prefix}${Number(workId)}`, '{}'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    log({ level: 'warn', layer: 'app', kind: 'continuity_setting_parse_failed', message: `解析 ${prefix}${workId} 失败：${e.message}` });
    return {};
  }
}
function getContinuityExemptions(workId) { return readWorkScopedSetting(CONTINUITY_EXEMPTIONS_PREFIX, workId); }
function setContinuityExemptions(workId, map) {
  setAppSettingDb(`${CONTINUITY_EXEMPTIONS_PREFIX}${Number(workId)}`, JSON.stringify(map && typeof map === 'object' ? map : {}));
}
function getContinuityThresholds(workId) { return readWorkScopedSetting(CONTINUITY_THRESHOLDS_PREFIX, workId); }
// 阈值与豁免**必须成对**：豁免（作者判定"这条是故意的"）一直有写入口，阈值却只有读——
// 而 `docs/continuity-guard.md` 与 `docs/pending-decisions.md` 都告诉作者
// "改 continuity_thresholds:<workId> 就行，**不需要改代码**"。文档承诺了、产品没有入口，
// 于是"改口径"实际只剩手工改 SQLite 一条路（2026-10-08 审计发现的唯一确诊死开关）。
// 只白名单判据真正消费的两个键，且只接受 >0 的整数——与 `ai/continuity-guard.mjs` 的
// "Number(x) > 0 才算覆盖、否则回默认"同一口径，避免存进一个永远不生效的值。
const CONTINUITY_THRESHOLD_KEYS = ['plotlineStallChapters', 'systemMentionMax'];
function setContinuityThresholds(workId, input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const clean = {};
  for (const key of CONTINUITY_THRESHOLD_KEYS) {
    const n = Number(src[key]);
    if (Number.isFinite(n) && n > 0) clean[key] = Math.round(n);
  }
  setAppSettingDb(`${CONTINUITY_THRESHOLDS_PREFIX}${Number(workId)}`, JSON.stringify(clean));
  return clean;
}

// 预检模块要的是"两个查询函数"（不 import db，保持可离线单测）；这里就是唯一接线点。
// 签名与 node:sqlite 的 prepare().all/get 一致，于是脚本侧能直接塞只读连接的同名函数。
const CONTINUITY_GUARD_DEPS = {
  all: (sql, ...params) => prepare(sql).all(...params),
  get: (sql, ...params) => prepare(sql).get(...params),
};

// ---------- 故事事件账本 ----------
// 入账一条事件；支持伏笔状态与回收关联、按 dedup_key 幂等去重。
function addStoryEvent(workId, {
  chapterId,
  kind = 'event',
  summary = '',
  payload = {},
  foreshadowStatus = '',
  resolvesEventId = null,
  dedupKey = '',
  tx = false
}) {
  const summaryText = asString(summary, '');
  const key = asString(dedupKey, '');
  // 事务体：查重 → 写入 → 伏笔回收。事务原语用 db.js 的深度感知版本（嵌套走 SAVEPOINT），
  // 因此本函数可以在宿主事务里被 settleProposalsInTx 直接调用。
  const run = () => {
    // 查重移入事务内，配合 (work_id, dedup_key) 唯一索引兜底并发竞态。
    if (key) {
      const dup = prepare('SELECT id FROM story_events WHERE work_id = ? AND dedup_key = ? LIMIT 1').get(workId, key);
      if (dup) return { id: Number(dup.id), duplicate: true };
    }
    if (resolvesEventId) {
      const target = prepare('SELECT id, kind FROM story_events WHERE id = ? AND work_id = ?').get(Number(resolvesEventId), workId);
      if (!target) throw new Error('回收目标事件不存在或不属于该作品');
      if (target.kind !== 'foreshadow') throw new Error('回收目标不是伏笔事件');
    }
    const info = prepare(`
      INSERT INTO story_events (work_id, chapter_id, kind, summary, payload, foreshadow_status, resolves_event_id, dedup_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workId, chapterId || null, asString(kind, 'event'), summaryText, JSON.stringify(payload || {}),
      asString(foreshadowStatus, kind === 'foreshadow' ? 'open' : ''),
      resolvesEventId ? Number(resolvesEventId) : null, key, now());
    if (resolvesEventId && kind === 'event') {
      // 回收伏笔：把被回收的伏笔标记为 resolved，并回链到本事件。
      prepare('UPDATE story_events SET foreshadow_status = ? WHERE id = ? AND work_id = ?')
        .run('resolved', Number(resolvesEventId), workId);
    }
    return { id: Number(info.lastInsertRowid), duplicate: false };
  };
  if (tx) return run();
  let result;
  try {
    result = withTransaction(run);
  } catch (e) {
    if (key && /UNIQUE constraint failed/i.test(String(e?.message || ''))) {
      const dup = prepare('SELECT id FROM story_events WHERE work_id = ? AND dedup_key = ? LIMIT 1').get(workId, key);
      if (dup) return { id: Number(dup.id), duplicate: true };
    }
    throw e;
  }
  if (!result.duplicate) touchWork(workId);
  return result;
}

/** 统一 story_events.created_at 为 ISO：旧 canon 写入落成 SQLite 的 'YYYY-MM-DD HH:MM:SS'（空格），
 * 与 JS ISO（'...T...Z'）混排时字符串比较会整批错位（' ' < 'T'）。读到即归一，写时也统一。 */
function isoEventCreatedAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)) {
    const replaced = raw.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
    return /(Z|[+-]\d\d:?\d\d)$/.test(replaced) ? replaced : `${replaced}Z`;
  }
  return raw;
}

/** 历史空格格式 created_at 一次性归一为 ISO（按作品或全库；幂等，只改格式不改时刻）。 */
function normalizeStoryEventTimestamps(workId = null) {
  const glob = "created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'";
  const isoExpr = `substr(created_at, 1, 10) || 'T' || substr(created_at, 12) || CASE WHEN substr(created_at, 12) LIKE '%Z' THEN '' ELSE 'Z' END`;
  const w = Number(workId);
  if (Number.isSafeInteger(w) && w > 0) {
    const info = prepare(`UPDATE story_events SET created_at = ${isoExpr} WHERE work_id = ? AND ${glob}`).run(w);
    return Number(info.changes) || 0;
  }
  const info = prepare(`UPDATE story_events SET created_at = ${isoExpr} WHERE ${glob}`).run();
  return Number(info.changes) || 0;
}

function mapStoryEventRow(e) {
  let payload = {};
  try { payload = JSON.parse(e.payload || '{}'); } catch (_) {}
  return {
    id: e.id, chapter_id: e.chapter_id, kind: e.kind, summary: e.summary, payload,
    foreshadow_status: e.foreshadow_status || (e.kind === 'foreshadow' ? 'open' : ''),
    resolves_event_id: e.resolves_event_id,
    created_at: isoEventCreatedAt(e.created_at),
  };
}

function listStoryEvents(workId, limit = 40) {
  return prepare(`
    SELECT * FROM story_events WHERE work_id = ?
    ORDER BY julianday(created_at) DESC, id DESC LIMIT ?
  `).all(workId, limit).map(mapStoryEventRow);
}

/** 全量未闭合伏笔（不截在"最近 N 条事件"里：开篇承诺如 ch1 #2103/#2104 不能被窗口挤掉）。 */
function listOpenForeshadowEvents(workId, limit = 240) {
  return prepare(`
    SELECT * FROM story_events
    WHERE work_id = ? AND kind = 'foreshadow'
      AND COALESCE(foreshadow_status, '') NOT IN ('resolved', 'dropped')
    ORDER BY julianday(created_at) DESC, id DESC LIMIT ?
  `).all(Number(workId) || 0, Number(limit) || 240).map(mapStoryEventRow);
}

// ── P1-1：上下文事件/伏笔窗口（按实体/规则保留关键事实账，不再是"最近 N 条"）────────────
const RULE_FACT_KEYWORDS = [
  '规则', '规矩', '必须', '不得', '禁止', '不能', '只有', '一旦', '承诺', '约定', '欠', '誓言',
  '代价', '后果', '退半尺', '合拢', '钉回', '拔出', '楔子', '铁楔', '时辰印', '纸签', '裂缝', '禁忌', '倒序',
];
function eventRuleScore(summary) {
  const text = String(summary || '');
  let hits = 0;
  for (const kw of RULE_FACT_KEYWORDS) if (text.includes(kw)) hits += 1;
  return Math.min(hits, 4) * 8;
}
function contextFocusTerms(text, { max = 180 } = {}) {
  const clean = String(text || '').toLowerCase();
  const terms = new Set();
  for (const m of clean.matchAll(/[“"「『《]([^”"」』》]{2,12})[”"」』》]/g)) {
    const t = m[1].trim();
    if (t) terms.add(t);
  }
  for (const run of clean.match(/[\u3400-\u9fff]{2,}/g) || []) {
    for (let n = 2; n <= 3; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const g = run.slice(i, i + n);
        if (/^[的了是在有和与及之把被从到对于而或等中里上下可会要就都也还又再很更最其该此这那他她它们吗呢吧啊呀哦嗯]+$/.test(g)) continue;
        terms.add(g);
        if (terms.size >= max) return [...terms];
      }
    }
  }
  return [...terms];
}
/** 事件层选条（limit 30）：保留最近 12 条 + 剩余名额按「未闭合承诺 / 规则句 / 与本章材料相关」打分补齐；按原时间序输出。 */
function selectContextEvents({ events = [], limit = 30, focusTerms = [] } = {}) {
  const list = Array.isArray(events) ? events : [];
  if (list.length <= limit) return list.slice();
  const recent = list.slice(0, Math.min(12, limit));
  const recentIds = new Set(recent.map((e) => e.id));
  const focus = new Set(focusTerms);
  const scored = list.slice(recent.length).map((e, order) => {
    const summary = String(e.summary || '');
    let score = 0;
    if (String(e.kind || '') === 'foreshadow' && e.foreshadow_status !== 'resolved' && e.foreshadow_status !== 'dropped') score += 30;
    score += eventRuleScore(summary);
    if (focus.size) {
      let hit = 0;
      for (const term of focus) { if (summary.includes(term)) { hit += 1; if (hit >= 2) break; } }
      score += hit * 18;
    }
    return { e, order, score };
  }).filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit - recent.length)
    .map((x) => x.e);
  const chosen = [...recent, ...scored];
  const chosenIds = new Set(chosen.map((e) => e.id));
  if (chosen.length < limit) {
    for (const e of list) {
      if (chosenIds.has(e.id)) continue;
      chosen.push(e);
      chosenIds.add(e.id);
      if (chosen.length >= limit) break;
    }
  }
  const orderIndex = new Map(list.map((e, i) => [e.id, i]));
  return chosen.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0)).slice(0, limit);
}
/** 伏笔层选条（limit 20）：最近一半 + 最早一半（开篇承诺），不足时用未选中的补足；保持传入顺序（最新在前）。 */
function selectOpenForeshadowEvents({ events = [], limit = 20 } = {}) {
  const list = Array.isArray(events) ? events : [];
  if (list.length <= limit) return list.slice();
  const half = Math.floor(limit / 2);
  const picked = [];
  const seen = new Set();
  const add = (e) => { if (!seen.has(e.id) && picked.length < limit) { seen.add(e.id); picked.push(e); } };
  for (const e of list.slice(0, half)) add(e);
  for (const e of list.slice(-(limit - half))) add(e);
  for (const e of list) { if (picked.length >= limit) break; add(e); }
  const orderIndex = new Map(list.map((e, i) => [e.id, i]));
  return picked.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));
}

// ---------- 入账提案（headless 生成任务先提案、作者确认后入账） ----------
function listProposals(workId) {
  const events = prepare('SELECT * FROM story_event_proposals WHERE work_id = ? AND status = ? ORDER BY id ASC')
    .all(workId, 'pending').map((p) => ({ type: 'event', ...p, payload: safeParseJSON(p.payload) }));
  const memories = prepare('SELECT * FROM story_memory_proposals WHERE work_id = ? AND status = ? ORDER BY id ASC')
    .all(workId, 'pending').map((p) => ({ type: 'memory', ...p }));
  return [...events, ...memories];
}

function addEventProposal(workId, fields) {
  const info = prepare(`
    INSERT INTO story_event_proposals (work_id, chapter_id, kind, summary, payload, foreshadow_status, resolves_event_id, dedup_key, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(workId, fields.chapterId || null, asString(fields.kind, 'event'), asString(fields.summary, ''),
    JSON.stringify(fields.payload || {}), asString(fields.foreshadowStatus, fields.kind === 'foreshadow' ? 'open' : ''),
    fields.resolvesEventId ? Number(fields.resolvesEventId) : null, asString(fields.dedupKey, ''), asString(fields.note, ''));
  return { proposed: true, proposal_id: Number(info.lastInsertRowid) };
}

function addMemoryProposal(workId, { summary, delta, note, guard }) {
  const info = prepare(`
    INSERT INTO story_memory_proposals (work_id, summary, delta, note, guard, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `).run(workId, asString(summary, ''), asString(delta, ''), asString(note, ''), asString(guard, ''));
  return { proposed: true, proposal_id: Number(info.lastInsertRowid) };
}

// 采纳/拒绝提案：all=true 时处理该作品全部 pending 提案；否则按 refs（带类型）/ ids（裸数字）指定。
function settleProposals(workId, { ids, refs, all, action, onConsumeApproval = null }) {
  return withTx(() => settleProposalsInTx(workId, { ids, refs, all, action, onConsumeApproval }));
}

/**
 * 提案引用的规范形式：`{ type: 'event' | 'memory' | 'auto', id }`（2026-10-06）。
 *
 * 为什么必须有类型：事件提案与长期记忆提案是**两张表、各自独立的 id 序列**，都从 1 开始。
 * 只给裸数字时，"提案 #1"在两表里是两条不同的行；服务端拿一个裸 id 列表去两张表各查一遍，
 * 就把作者根本没勾的那几条一起卷了进来。
 *
 * 2026-10-06 事故（本函数存在的理由）：作者在结果弹窗里勾了 13 条事件提案（界面送出的裸 id
 * 去重后 13 个），记忆表的同号提案 #1、#2 也被命中并参与入账 —— #1 被零损失护栏拦下、
 * #2 用 delta 合成摘要后写入，于是计数变成"达标 14/13"这种自相矛盾的值，
 * 下面 adopt 的整次回滚被触发，**正文一个字都没写进去**。
 *
 * 解析规则：
 *   · 'event:12' / { type:'event', id:12 }   → 只认事件表第 12 行
 *   · 'memory:12' / { type:'memory', id:12 } → 只认记忆表第 12 行
 *   · 裸 12（旧客户端）→ 标记为 'auto'，由 proposalRowOfRef **事件优先**解析成唯一一行，
 *     不再扩散到另一张表的同号行。
 *   · `refs` 是数组时**以 refs 为准**，不再与裸 ids 求并集 —— 否则"记忆 #1"配上裸 id 1
 *     （auto 解析到事件 #1）会同时命中两行，等于又替作者多勾了一条。
 */
function normalizeProposalRefs(refs, ids) {
  const typed = Array.isArray(refs);
  const source = typed ? refs : (Array.isArray(ids) ? ids : []);
  const out = [];
  const seen = new Set();
  const push = (type, id) => {
    const n = Number(id) || 0;
    if (!n) return;
    const t = type === 'memory' ? 'memory' : (type === 'event' ? 'event' : 'auto');
    const key = `${t}:${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type: t, id: n });
  };
  for (const r of source) {
    if (typeof r === 'string') {
      const m = /^\s*(event|memory)\s*:\s*(\d+)\s*$/i.exec(r);
      if (m) push(m[1].toLowerCase(), m[2]);
      else push('auto', r);
      continue;
    }
    if (r && typeof r === 'object') { push(r.type, r.id); continue; }
    push('auto', r);
  }
  return out;
}

/**
 * 把一条提案引用解析成"哪张表的哪一行"，预检与入账共用同一个解析点。
 * type='auto'（旧客户端的裸 id）按**事件优先**取，只取一行 —— 与旧代码的取值顺序一致。
 */
function proposalRowOfRef(workId, ref) {
  const type = ref && ref.type;
  const id = Number(ref && ref.id) || 0;
  if (!id) return null;
  const eventRow = () => prepare(`SELECT *, 'event' AS source_table FROM story_event_proposals WHERE id = ? AND work_id = ?`).get(id, workId);
  const memoryRow = () => prepare(`SELECT *, 'memory' AS source_table FROM story_memory_proposals WHERE id = ? AND work_id = ?`).get(id, workId);
  if (type === 'memory') return memoryRow();
  if (type === 'event') return eventRow();
  return eventRow() || memoryRow();
}

function settleProposalsInTx(workId, { ids, refs, all, action, onConsumeApproval = null }) {
  const mark = (table, id) => prepare(`UPDATE ${table} SET status = ? WHERE id = ? AND work_id = ? AND status = 'pending'`).run(action, id, workId);
  const applied = { events: 0, memories: 0 };
  const rejected = { events: 0, memories: 0 };
  const guardFailed = [];
  let eventRows = [];
  let memoryRows = [];
  // 请求的引用条数（去重后）。调用方用它做完整性判据："每一条都要有明确结局"。
  const wantRefs = all ? [] : normalizeProposalRefs(refs, ids);
  if (all) {
    eventRows = prepare(`SELECT * FROM story_event_proposals WHERE work_id = ? AND status = 'pending' ORDER BY id ASC`).all(workId);
    memoryRows = prepare(`SELECT * FROM story_memory_proposals WHERE work_id = ? AND status = 'pending' ORDER BY id ASC`).all(workId);
  } else {
    // 逐条按**带类型的引用**取行：一张表只认属于它的那一条（见 normalizeProposalRefs 的说明）。
    // 取不到行（不存在 / 不属于该作品）不在这里报错 —— 调用方按"请求数 vs 实际处理数"的
    // 完整性判据发现它，而不是在这里吞掉。
    for (const ref of wantRefs) {
      const row = proposalRowOfRef(workId, ref);
      if (!row) continue;
      if (row.source_table === 'memory') memoryRows.push(row);
      else eventRows.push(row);
    }
    eventRows.sort((a, b) => Number(a.id) - Number(b.id));
    memoryRows.sort((a, b) => Number(a.id) - Number(b.id));
  }
  // R02.2 修复：审批消费必须发生在**任何写入之前**。审批基线是提案行的内容指纹
  // （legacyProposalHash 含 status 字段），而下面的 mark() 会把 status 从 pending 改成 apply/reject；
  // 若先写后消费，读回的指纹必然与审批时不同 → 任何带审批的旧提案采纳都会被判 baseline_mismatch
  // （隔离 HTTP 边界测试 H10 实测）。消费与写入仍在同一事务：写入失败整次回滚，审批退回未消费可重试。
  if (typeof onConsumeApproval === 'function') onConsumeApproval({ workId, action });
  for (const p of eventRows) {
    if (action === 'apply') {
      addStoryEvent(workId, {
        chapterId: p.chapter_id, kind: p.kind, summary: p.summary,
        payload: safeParseJSON(p.payload), foreshadowStatus: p.foreshadow_status,
        resolvesEventId: p.resolves_event_id, dedupKey: p.dedup_key, tx: true
      });
      applied.events += 1;
    } else {
      rejected.events += 1;
    }
    mark('story_event_proposals', p.id);
  }
  for (const p of memoryRows) {
    if (action === 'apply') {
      let summary = asString(p.summary, '');
      if (!summary && p.delta) summary = mergeMemoryDraft(getStoryMemory(workId), p.delta);
      if (summary.trim()) {
        // AI 自压缩提案在作者点「采纳」时仍需过同一零损失护栏——提案先落库只是延迟作者确认，
        // 不应成为绕过实体完整性检查的路径。
        // ⚠️ 判据必须是**提案自己带的来源标记**（`guard`，创建时落库、读取时取回），
        // 而不是"凡是带 summary 的提案"：普通/历史提案没有这个标记，它们的采纳语义
        // 由作者自己负责，机器判据不得替作者改判（否则短提案会被护栏当成"记忆过短"直接拒掉）。
        if (p.guard === AGENT_GUARD_MARKER && String(p.summary || '').trim()) {
          const verdict = agentMemoryGuardOf(workId, summary);
          if (!verdict.ok) {
            guardFailed.push({
              proposal_id: p.id,
              reasons: verdict.reasons,
              missing: verdict.guard.missing.slice(0, 20),
              invented: verdict.invention.invented.slice(0, 20),
            });
            continue; // 保留 pending，作者可修正后再次采纳
          }
        }
        saveStoryMemory(workId, summary, { source: 'proposal', note: p.note || '作者确认的 AI 提案', tx: true });
        // 自动采纳的章节增量保留章节边界，避免把刚写到后段的事实回灌到早期章节。
        const chapterMatch = String(p.note || '').match(/chapter\s+(\d+)/i);
        if (chapterMatch) {
          const chapterIndex = Number(chapterMatch[1]);
          if (Number.isInteger(chapterIndex) && chapterIndex > 0) {
            const source = prepare('SELECT id FROM chapters WHERE work_id = ? AND position = ? LIMIT 1').get(workId, chapterIndex);
            ensureMemorySegment(workId, chapterIndex - 1, chapterIndex - 1, p.delta || p.summary, source ? [source.id] : []);
          }
        }
        applied.memories += 1;
      } else {
        rejected.memories += 1; // 空提案按拒绝处理，避免把长期记忆覆盖为空串
      }
    } else {
      rejected.memories += 1;
    }
    mark('story_memory_proposals', p.id);
  }
  // selected = 本次**请求**的引用条数（all 时为实际待处理的 pending 行数）。
  // 调用方据此判断"每一条都有明确结局"：applied + rejected + guard_failed === selected。
  return {
    ok: true, work_id: workId, action, applied, rejected,
    selected: all ? (eventRows.length + memoryRows.length) : wantRefs.length,
    guard_failed: guardFailed, pending: listProposals(workId).length,
  };
}

function safeParseJSON(text) {
  try { return JSON.parse(text || '{}'); } catch (_) { return {}; }
}

// ---------- 记忆版本 ----------
function listMemoryVersions(workId) {
  return prepare('SELECT id, work_id, summary, source, note, created_at FROM memory_versions WHERE work_id = ? ORDER BY created_at DESC, id DESC LIMIT 100').all(workId);
}

// 回滚到指定版本：把该版本写回当前生效摘要，并记一条 rollback 快照。
// P02：版本归属校验与回滚写在同一事务里——先查后写若分开，版本在两次查询之间被剪除
// （MEMORY_VERSION_KEEP 保留策略会删最旧版本）就会带着一个不存在的版本继续写。
function rollbackMemory(versionId, { expectedWorkId = null } = {}) {
  return withTransaction(() => {
    const version = prepare('SELECT * FROM memory_versions WHERE id = ?').get(versionId);
    if (!version) {
      const err = new Error('记忆版本不存在');
      err.code = 'MEMORY_VERSION_NOT_FOUND';
      throw err;
    }
    if (expectedWorkId !== null && Number(version.work_id) !== Number(expectedWorkId)) {
      const err = new Error('该记忆版本不属于指定作品');
      err.code = 'MEMORY_VERSION_WORK_MISMATCH';
      throw err;
    }
    const result = saveStoryMemory(version.work_id, version.summary, { source: 'rollback', note: `回滚到版本 #${version.id}` });
    const version_id = result.version_id
      ?? (prepare('SELECT MAX(id) AS id FROM memory_versions WHERE work_id = ?').get(version.work_id)?.id ?? null);
    return { ok: true, work_id: version.work_id, summary: result.summary, version_id };
  });
}

// ---------- 场景化创作上下文（ST 式装配） ----------
// mode: full（默认，整章代写/分析）| continuation（接龙，重视前文尾巴）| fragment（片段补写）
// 注：语义召回的缺口判据 `recallGapReason` 住在 ai/context/layers.mjs（内核单点，
// 可离线单测），这里只消费它——三处使用点（装配 + 两个响应端点）必须同源。

/**
 * R04：宿主侧的召回**再校验**（不信任生产方过滤结果）。
 * 与 openviking-sync.js 共用 ai/openviking/recall-meta.mjs 的同一实现：
 *   · 不在作品命名空间 / 形状不明 / 候选内容 / 未来章节 → 拒绝进入 assembled；
 *   · 章节 id 解析不到 position（索引残留）→ 同样拒绝（fail-closed）。
 * 被拦下的条目写 warning 日志（含 code/uri），让"为什么这轮没召回到"可归因。
 */
function revalidateRecallForHost(recall, workId, chapter) {
  if (!recall || recall.status !== 'ok' || !Array.isArray(recall.hits) || !recall.hits.length) return recall;
  let chapterOrderById = new Map();
  let currentChapterOrder = null;
  let archivedCharacterIds = new Set();
  try {
    // 位次口径 = position ASC, id ASC 的排名（position 全为 0 的旧数据也能给出正确先后）。
    chapterOrderById = new Map(
      prepare('SELECT id FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId)
        .map((r, i) => [String(r.id), i])
    );
    if (chapter) {
      const v = chapterOrderById.get(String(chapter.id));
      currentChapterOrder = v === undefined ? null : v;
    }
    // N-08：宿主再校验同样排除已归档角色卡（与生产方同一实现，不信任本层过滤结果）。
    archivedCharacterIds = new Set(
      prepare('SELECT id FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 1').all(workId)
        .map((r) => String(r.id))
    );
  } catch { /* 读不到章节/角色表：只影响对应命中的放行，按 fail-closed 处理 */ }
  const rev = revalidateRecallPayload(recall, {
    workUri: workDir(workId),
    currentChapterOrder,
    chapterOrderById,
    archivedCharacterIds,
  });
  if (rev.dropped.length) {
    log({
      level: 'warn', layer: 'ai', kind: 'recall_host_revalidate_blocked',
      message: `宿主再校验拦下 ${rev.dropped.length} 条召回（未进入请求）`,
      context: { work_id: workId, chapter_id: chapter ? chapter.id : null, dropped: rev.dropped.slice(0, 10) }
    });
  }
  return rev.payload;
}

/**
 * 共享资料库（library）层的宿主再校验：与 recall 再校验同一实现，ctx.allowLibrary=true
 * 只放行资料根内的条目（canon 记 'reference'，永不 canon）；被拦下的写 warning 日志。
 */
function revalidateLibraryForHost(library, workId) {
  if (!library || library.status !== 'ok' || !Array.isArray(library.hits) || !library.hits.length) return library;
  const rev = revalidateRecallPayload(library, { allowLibrary: true, libraryWorkId: String(workId) });
  if (rev.dropped.length) {
    log({
      level: 'warn', layer: 'ai', kind: 'library_host_revalidate_blocked',
      message: `宿主再校验拦下 ${rev.dropped.length} 条资料条目（未进入请求）`,
      context: { work_id: workId, dropped: rev.dropped.slice(0, 10) }
    });
  }
  return rev.payload;
}

/**
 * 本次上下文**装配**的标识（request_id）。
 *
 * 与 context_id 的分工要说清楚，否则两者都会被误读：
 *   context_id  = **内容**的稳定哈希：同一份上下文永远得到同一个 id（可复现、可对照、可回归）
 *   request_id  = **这一次装配**的身份：同一份内容被装配两次会得到两个 id
 *
 * ⚠️ 已知语义边界：装配结果有缓存（`ai/context/cache.mjs`），**缓存命中时 request_id 会被沿用**
 * —— 内容确实来自那一次装配，所以这不是错误，但它意味着 request_id **不能**当作 HTTP 请求 id 用。
 * 按 HTTP 请求关联请用追踪层的 opId（`X-Trace-Op`，见 debug-trace.js）。
 */
let contextRequestSeq = 0;
function newContextRequestId() {
  contextRequestSeq = (contextRequestSeq + 1) % 1e6;
  return `ctx-${Date.now().toString(36)}-${contextRequestSeq.toString(36)}`;
}

/** 词典字段拆名（别名/关键词）：与 StoryState 的拆分口径一致，按常见中英分隔符切分、有界。 */
function splitIndexNames(v) {
  const s = String(v || '');
  return s ? s.split(/[、,，;；\/|\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 12) : [];
}

/**
 * E4：检索计划用的实体词典（确定性；只用既有正典名称/别名/关键词/剧情线标题，不调用模型）。
 * 每个来源都有上限，避免大作品把词典撑成新的全量扫描面；抽取端另有 maxEntitiesPerKind 上限。
 */
function buildNovelIndexDictionary(workId, allCharacters) {
  const dict = [];
  for (const c of (allCharacters || []).slice(0, 200)) {
    dict.push({ kind: 'character', name: c.name, aliases: splitIndexNames(c.aliases) });
  }
  try {
    const locs = prepare("SELECT id, canonical_name FROM story_entities WHERE work_id = ? AND kind = 'location' AND status = 'active' LIMIT 200").all(workId);
    const aliasById = new Map();
    if (locs.length) {
      const rows = prepare(`SELECT entity_id, alias FROM story_entity_aliases WHERE entity_id IN (${locs.map(() => '?').join(',')})`).all(...locs.map((l) => l.id));
      for (const a of rows) {
        if (!a.alias) continue;
        const list = aliasById.get(a.entity_id) || [];
        list.push(String(a.alias));
        aliasById.set(a.entity_id, list);
      }
    }
    for (const l of locs) if (l.canonical_name) dict.push({ kind: 'location', name: l.canonical_name, aliases: aliasById.get(l.id) || [] });
  } catch (_) { /* 实体表缺失时降级为只用角色/主题词典 */ }
  try {
    const topics = [];
    for (const w of prepare('SELECT title, keywords FROM world_entries WHERE work_id = ? LIMIT 200').all(workId)) {
      if (w.title) topics.push(String(w.title));
      topics.push(...splitIndexNames(w.keywords));
    }
    for (const p of prepare('SELECT title FROM plotlines WHERE work_id = ? LIMIT 200').all(workId)) if (p.title) topics.push(String(p.title));
    for (const t of [...new Set(topics)].slice(0, 300)) dict.push({ kind: 'topic', name: t, aliases: [] });
  } catch (_) { /* 同上 */ }
  return dict;
}

/**
 * 可被调用方显式跳过的上下文层（白名单）。
 *
 * 为什么是白名单而不是"任意 omit"：上下文层是契约（layers.mjs 是单一来源，清单/预算/审计
 * 都按它算）。做成通用开关，等于给这条参数开了一个静默绕过契约的后门。
 *
 * 两组真实需求，都由作者 2026-10-04 提出：
 *   · 第一轮（`blueprint`）：点「AI 写作」要求**重新规划**时，上一版蓝图（层标题
 *     「本章蓝图（写作必须遵守）」）会让模型复述旧计划 —— 作者原话"我都点了重新生成，
 *     怎么还在讲旧蓝图"。
 *   · 第二轮（`scene`/`memory`/`events`/`foreshadows`/`recall`）：作者决定把每次 AI 写作
 *     当作**重写本章** —— 本章既有记录（章节摘要、长期记忆、事件账本、未闭合伏笔、
 *     本作章节的语义召回）一概不看，只保留作品简介/角色卡/世界观/词条/大纲与剧情线；
 *     逐层实测证据见 docs/blueprint-regenerate-20261004.md。
 *
 * 注意：`work`/`outline`/`characters`/`world`/`terms`/`redlines`/`edit_rules`/`library`
 * 不在白名单里 —— 它们是"这本书的设定与资料"，不是"前面发生过什么"，砍掉会让新稿与全书脱节。
 */
const OMITTABLE_LAYERS = new Set(['blueprint', 'scene', 'memory', 'events', 'foreshadows', 'recall']);

/** `omit_layers=blueprint` → ['blueprint']；未知值一律忽略（不报错、不静默扩权）。 */
function normalizeOmitLayers(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => OMITTABLE_LAYERS.has(s));
}

/**
 * 跳过层进缓存键（默认无 → 键与旧版逐字节相同）。
 * ⚠️ 必须进键：规划轮（无蓝图层）与成文轮（带蓝图层）的 assembled 文本不同，
 * 不进键就会互相误命中——作者会拿到"上一轮的上下文"，而这正是本轮要修的东西。
 */
function omitLayersCacheSuffix(layers) {
  return Array.isArray(layers) && layers.length ? `|omit=${[...layers].sort().join('+')}` : '';
}

/**
 * 阶段白名单（E02，2026-10-08）：`stage=draft|verify_style|rewrite`。
 * 未知值一律忽略（返回 ''，不报错、不静默扩权）——与 `omit_layers` 同一姿态。
 * 阶段只影响**有阶段变体**的编辑能力（ai/editing/rules.mjs 的 stage_rules）；
 * 不传时装配器逐字沿用旧行为。
 */
const EDIT_STAGES = new Set(['draft', 'verify_style', 'rewrite']);
function normalizeStage(value) {
  const s = String(value || '').trim();
  return EDIT_STAGES.has(s) ? s : '';
}
/** 阶段必须进缓存键：同一章 draft 与 verify_style 的规则块不同，不进键会互相误命中。 */
function stageCacheSuffix(stage) {
  return stage ? `|stage=${stage}` : '';
}

async function buildNovelContext(workId, chapterId, mode = 'full', contextOpts = {}) {
  const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
  if (!work) return null;

  // A/C/D/E：方向与召回阶段只在这里规范化一次（口径见 ai/direction.mjs，前端有镜像实现）。
  // direction 是**检索数据**：只影响资料召回与 D/E 索引候选发现，不改变正典查询。
  const direction = normalizeDirection(contextOpts.direction);
  const libraryRecallPhase = normalizeLibraryRecallPhase(contextOpts.libraryRecallPhase);
  const directionSource = normalizeDirectionSource(contextOpts.directionSource);
  // 集成点③：本次装配的检索账本——「资料召回次数」与「索引查询次数」分开累加，收口为 additive 字段。
  const retrievalAcc = createRetrievalAccumulator({
    phase: libraryRecallPhase,
    direction: directionAuditOf(direction, directionSource),
    requestId: normalizeRequestId(contextOpts.requestId),
  });

  const allChapters = prepare('SELECT id, work_id, volume_id, plotline_id, parent_id, title, summary, author_note, blueprint_json, target_words, context_character_ids, position, created_at, updated_at FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  const volumes = prepare('SELECT * FROM volumes WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  const plotlines = prepare('SELECT * FROM plotlines WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  // 归档角色（characters.archived=1，角色删除走归档而非物理删除）不再进入出场候选/关系网：
  // 归档即"退场但可恢复"，把它当活跃角色注入会让 AI 继续写死人/已退场的人。
  const allCharacters = prepare('SELECT * FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
  const nameById = new Map(allCharacters.map((c) => [c.id, c.name]));

  let chapter = null;
  let chapterIndex = -1;
  if (chapterId) {
    chapterIndex = allChapters.findIndex((c) => c.id === Number(chapterId));
    chapter = chapterIndex >= 0 ? allChapters[chapterIndex] : prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) || null;
    // 防串作品：chapterId 属于其它作品时视为未指定章节。
    if (chapter && chapter.work_id !== workId) { chapter = null; chapterIndex = -1; }
  }
  const prevChapter = chapterIndex > 0 ? allChapters[chapterIndex - 1] : null;
  const nextChapter = chapterIndex >= 0 && chapterIndex < allChapters.length - 1 ? allChapters[chapterIndex + 1] : null;
  if (chapter && !chapter.content) {
    const full = prepare('SELECT content FROM chapters WHERE id = ?').get(chapter.id);
    chapter = { ...chapter, content: full?.content || '' };
  }

  // ── T5：统一时态游标（唯一权威状态来源；未启用作品 cursor=null，走原路径）────────
  // 写新章只用章前；续写用已采纳前缀（stateAt 在 pending 处停止）；重写时本章旧稿只作
  // 「待修订材料」。同一 cursor 同时约束：角色当前值/关系/剧情线/事件/伏笔/知识/披露/
  // 作者计划/记忆/召回 —— 任一来源都不得夹带未来章节或未确认的内容。
  const temporalEnabled = StoryState.Temporal.isTemporalEnabled(workId);
  let cursor = null;
  if (temporalEnabled) {
    cursor = StoryState.Temporal.resolveContextCursor({
      workId,
      chapterId: chapter ? chapter.id : null,
      mode,
      boundary: contextOpts.boundary,
      commitId: contextOpts.commitId,
      worldlineId: contextOpts.worldlineId,
      perspective: contextOpts.perspective,
      povCharacterId: contextOpts.povCharacterId,
      hasContent: !!(chapter && String(chapter.content || '').trim()),
    });
    if (cursor && cursor.ok === false) {
      log({ level: 'warn', layer: 'ai', kind: 'temporal_cursor_blocked', message: `时态游标不可用（work ${workId}）：${cursor.reason || ''}`, context: { work_id: workId, chapter_id: chapter ? chapter.id : null } });
    }
    if (cursor && cursor.degraded) {
      log({ level: 'error', layer: 'ai', kind: 'temporal_cursor_degraded', message: `时态游标降级（work ${workId}）：${cursor.reason || ''}`, context: { work_id: workId, chapter_id: chapter ? chapter.id : null } });
    }
  }
  const cursorUsable = !!(cursor && cursor.enabled && cursor.ok !== false);
  const cursorNote = cursorUsable ? StoryState.Temporal.cursorNoteOf(cursor) : '';
  const withCursorNote = (note) => (cursorUsable ? `${note ? `${note}｜` : ''}${cursorNote}` : note);

  // 出场角色：评分制选择（剧情线关联 > 正文/摘要命中 > 蓝图/作者注/最近事件 > 最近章节摘要 > 关系网）；
  // 兜底改为“最近出场优先”而非“按名字前 8”；角色卡逐卡构建、核心字段保底（见 buildCharacterCards）。
  let blueprint = null;
  try { blueprint = JSON.parse(chapter?.blueprint_json || '{}'); } catch (_) { blueprint = null; }
  // P1-1：corpus（pickWorldEntries / pickTerms / 角色命中共用）补入本章蓝图与 run.plan 的本章目标。
  // 旧 corpus 只有作品名/简介 + 章节标题/摘要/已写正文 + 上一章标题/摘要；新章正文与摘要都为空时，
  // 自动入典的规则/物件关键词几乎永不命中（#64–#72 实测整批未注入）。
  const planChapterList = Array.isArray(contextOpts.chapterPlan?.chapters) ? contextOpts.chapterPlan.chapters : [];
  const currentPlanEntry = chapter && planChapterList.length
    ? (planChapterList.find((p) => Number(p?.chapter_id) === Number(chapter.id))
       || planChapterList.find((p) => Number(p?.index) === chapterIndex + 1)
       || null)
    : null;
  const planFocusText = currentPlanEntry
    ? [currentPlanEntry.goal, currentPlanEntry.must_include, currentPlanEntry.hook, currentPlanEntry.title]
        .filter((v) => v !== undefined && v !== null && String(v).trim())
        .map((v) => String(v)).join(' ')
    : '';
  const corpus = [
    work.title, work.description,
    chapter?.title || '', chapter?.summary || '', plainTextHead(chapter?.content || '', 3000),
    prevChapter?.title || '', prevChapter?.summary || '',
    blueprint ? JSON.stringify(blueprint) : '',
    planFocusText
  ].join(' ').toLowerCase();

  const allEventsRaw = listStoryEvents(workId, 500);
  // T5：事件账本按 cursor 过滤 —— 未来章 / 无章节归属的旧事件不进历史事实层。
  const eventsFiltered = cursorUsable
    ? StoryState.Temporal.filterRowsByCursor(allEventsRaw, cursor, { chapterIdOf: (e) => e.chapter_id, label: 'story_event' })
    : { kept: allEventsRaw, dropped: [], hidden: 0 };
  const allEvents = eventsFiltered.kept;
  const recentSummaries = [
    ...allChapters.slice(Math.max(0, chapterIndex - 3), chapterIndex).map((c) => c.summary || ''),
    chapter?.summary || ''
  ];
  const forcedIds = String(chapter?.context_character_ids || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  // 出场阵容（AC-37）：启用游标时默认只带「已登记 / 本章材料提及 / 作者强制」的角色；
  // 未来才登记的名字与状态默认不注入。
  const castPlanCorpus = [
    chapter?.title || '', chapter?.summary || '', chapter?.author_note || '',
    JSON.stringify(blueprint || {}), chapter?.content ? plainTextHead(chapter.content, 800) : '',
    planFocusText
  ].join(' ').toLowerCase();
  const castSource = cursorUsable
    ? StoryState.Temporal.sceneCastOf(cursor, allCharacters, {
        forceIds: forcedIds,
        isMentioned: (c) => namesOfCharacter(c).some((nm) => countNameHits(nm, castPlanCorpus) > 0),
      })
    : { kept: allCharacters, dropped: [], hidden: 0 };
  const { sceneCharacters, deduped: sceneCharactersDeduped } = selectSceneCharacters(workId, {
    plotlineId: chapter?.plotline_id || null,
    corpus,
    forceIds: forcedIds,
    characters: castSource.kept,
    extraTexts: [
      chapter?.author_note || '', work.author_note || '',
      JSON.stringify(blueprint || {}),
      allEvents.slice(0, 30).map((e) => e.summary).join(' ')
    ],
    recentSummaries
  });
  // 角色当前值：启用游标时由时态状态覆盖；**未登记 ≠ 角色无状态**——旧实现把未登记角色的 status
  // 清空，模型只能瞎猜（run 57 全部 10 章角色 status 为空）。现在保留角色卡旧值并标注来源待确认，
  // 不冒充已确认时态事实，也不静默丢信息。
  const charOverlay = cursorUsable ? StoryState.Temporal.characterOverlayOf(cursor) : null;
  const sceneCharactersShown = charOverlay
    ? sceneCharacters.map((c) => {
        const st = charOverlay.get(String(c.name));
        if (!st) {
          const legacyStatus = String(c.status || '').trim();
          return legacyStatus
            ? { ...c, status: `${legacyStatus}（角色卡旧值；时态状态未登记，待确认）`, status_source: 'character_card_unconfirmed' }
            : { ...c, status_source: 'unregistered' };
        }
        const parts = [];
        if (st.status) parts.push(st.status);
        else if (st.alive === true) parts.push('存活');
        else if (st.alive === false) parts.push('已故');
        if (st.condition && st.condition !== st.status) parts.push(st.condition);
        if (st.location && st.location !== st.status) parts.push(st.location);
        return { ...c, status: parts.join(' / '), status_source: 'temporal' };
      })
    : sceneCharacters;
  const charCardsText = buildCharacterCards(sceneCharactersShown, entityCapOfId('characters'));

  // 人物关系（仅出场角色之间）：启用游标时改用「截至本章」的时态关系（旧字段只是最新值投影）。
  const sceneIdList = sceneCharacters.map((c) => c.id);
  const relations = sceneIdList.length > 1
    ? prepare(`
        SELECT * FROM character_relations WHERE work_id = ? AND
        from_character_id IN (${sceneIdList.map(() => '?').join(',')}) AND to_character_id IN (${sceneIdList.map(() => '?').join(',')})
      `).all(workId, ...sceneIdList, ...sceneIdList)
    : [];
  const temporalRelations = cursorUsable
    ? StoryState.Temporal.relationsForNames(cursor, sceneIdList.map((id) => nameById.get(id))).rows
    : null;
  const relationsText = temporalRelations
    ? temporalRelations.map((r) => `${r.from} —${r.relation || '关系'}→ ${r.to}${r.description ? `（${r.description.slice(0, 160)}）` : ''}`).join('\n')
    : (relations.length
        ? relations.map((r) => `${nameById.get(r.from_character_id) || '?'} —${r.relation || '关系'}→ ${nameById.get(r.to_character_id) || '?'}${r.description ? `（${r.description.slice(0, 160)}）` : ''}`).join('\n')
        : '');
  const relationsForResponse = temporalRelations
    ? temporalRelations.map((r) => ({ from: r.from, to: r.to, relation: r.relation, description: r.description }))
    : relations.map((r) => ({ from: nameById.get(r.from_character_id) || null, to: nameById.get(r.to_character_id) || null, relation: r.relation, description: r.description }));

  // 世界观词条：固定(pinned)优先 + 关键词命中，按 priority 降序限量截断（与 UI 预览共用 pickWorldEntries）。
  const worldEntries = pickWorldEntries(workId, corpus);
  // P2-04（2026-12-09）：世界层与必达层会同时包含**置顶**条目，逐字重复发两份
  //（world cap 3000 + 必达 cap 12000 各算一次预算），也让"这段字在请求里出现过"不再可信。
  // 真正的去重在必达层构建之后决定：只有**真的送出去的**条目才从世界层摘掉，
  // 超长降级 / 空条目仍留在世界层可见。
  const worldEntriesTextOf = (list) => list.map((w) => `【${w.title}】${String(w.content || '').slice(0, 600)}`).join('\n');
  let worldLayerEntries = worldEntries;

  // 设定词条：与世界观同源的分层约束。terms 没有 pinned/priority，按「命中权重 + 最近更新」排序；
  // 每条截 300 字，层 cap 由 layers.mjs 的 terms 层统一核算。
  const termEntries = pickTerms(workId, corpus);
  const termEntriesText = termEntries.map((t) => `【${t.title}】${String(t.content || '').slice(0, 300)}`).join('\n');

  const worldNote = cursorUsable ? withCursorNote('设定资料（作品级，非历史事实）') : '';
  const termsNote = cursorUsable ? withCursorNote('设定资料（作品级，非历史事实）') : '';

  // 大纲层：卷 + 剧情线 + 章节标题/摘要（长作品只给前 30 + 最近 40，中间省略计数）
  const outlineLines = [];
  for (const v of volumes) outlineLines.push(`【卷】${v.title}${v.summary ? `：${v.summary.slice(0, 200)}` : ''}`);
  // M2b：剧情线 → 事件关联（作者侧编排，见 POST /api/novel/plotline_event）。
  // 没有任何关联的作品：map 为空 → renderOutlinePlotline 不追加任何字 → 本层文本与接入前逐字节一致。
  // 关联行由 SQL 的 position 排序，摘要取 event 本身的那一句（不引入第二条事实来源）。
  const plotlineEventRows = prepare(`
    SELECT pe.plotline_id, pe.event_id, pe.role, pe.position, e.summary
    FROM plotline_events pe JOIN story_events e ON e.id = pe.event_id
    WHERE pe.work_id = ?
    ORDER BY pe.plotline_id ASC, pe.position ASC, pe.event_id ASC, pe.role ASC
  `).all(workId);
  const plotlineEventsByPlotline = new Map();
  for (const row of plotlineEventRows) {
    const key = Number(row.plotline_id);
    const list = plotlineEventsByPlotline.get(key) || [];
    list.push(row);
    plotlineEventsByPlotline.set(key, list);
  }
  const temporalPlotlines = cursorUsable ? StoryState.Temporal.plotlineStatesOf(cursor) : null;
  for (const p of plotlines) {
    // 模板与「无关联时逐字节一致」的判据都在 assembler.mjs（可离线单测）；这里只负责取数。
    outlineLines.push(renderOutlinePlotline(p, {
      temporal: !!temporalPlotlines,
      state: temporalPlotlines ? (temporalPlotlines.get(String(p.title)) || temporalPlotlines.get(String(p.id)) || null) : null,
      digest: plotlineEventsByPlotline.get(Number(p.id)) || null,
    }));
  }
  const total = allChapters.length;
  const skip = total > 70 ? total - 40 : -1;
  const shown = allChapters.filter((c, i) => skip < 0 || i < 30 || i >= skip || c.id === chapter?.id);
  if (skip >= 0) outlineLines.push(`（中间 ${total - 70} 章已省略，仅列最近进展）`);
  // 说明句放在章节列表**之前**：层是按 cap 从头部截断的（见长期记忆层的同源教训），
  // 挂在末尾必然先被 2800 字预算切掉，模型永远看不见这条规则。
  if (chapterIndex >= 0) outlineLines.push('（大纲中标注【未来章·禁止写入】的条目仅用于避免矛盾，不得提前写入正文）');
  if (cursorUsable) outlineLines.push(`（时态游标：截至第${cursor.index + 1}节${cursor.boundary === 'before' ? '章前' : '章后'}｜已发生章节为事实；带【未来章·禁止写入】的条目是后续计划，不得当作已发生事实）`);
  for (const c of shown) {
    const marker = c.id === chapter?.id ? '★' : '';
    const future = chapterIndex >= 0 && allChapters.indexOf(c) > chapterIndex;
    const prefix = future ? '【未来章·禁止写入】' : '';
    outlineLines.push(`${prefix}第${c.position + 1}节${marker} ${c.title}${c.summary ? `：${c.summary.slice(0, 120)}` : ''}`);
  }
  // P3.4（T5b）：一键成书带章计划时**收窄**大纲层——只给本章所属剧情线摘要 + ±1 章 + 其余章计数。
  // 判据是"调用方有没有传 chapterPlan"，**且本章必须能定位到章节行**（chapterIndex ≥ 0）：
  // 定位不到时收窄文本会没有章行、"其余 N 章"退化成全量，而 sourceIds 又只能回落旧 shown——
  // 文本与溯源就对不上了（C2）。这种情况直接走旧路径。
  // 不传 chapterPlan（普通写作/其它端点/旧 run）时完全走原路径，大纲层输出与**旧版本逐字节相同**
  // （由 scripts/test-one-click-book-ai-http.mjs 的冻结 sha256 基线守着；基线常量由 `git show HEAD:`
  //  的旧实现实际跑出来，不是拿当前实现自证）。
  const scopedPlan = contextOpts.chapterPlan && typeof contextOpts.chapterPlan === 'object' && chapterIndex >= 0
    ? contextOpts.chapterPlan
    : null;
  const outlineText = scopedPlan
    ? renderPlanScopedOutline({
      volumes,
      plotlines,
      chapters: allChapters,
      chapterPlan: scopedPlan,
      // 章下标由本函数按 chapterId 反查得到（chapterIndex），调用方不需要知道 DB 位置。
      currentIndex: chapterIndex,
      // 章→线的归属优先用计划章条带来的 plotline_id；计划没有时回落到章自己的 plotline_id。
      currentPlotlineId: scopedPlan.currentPlotlineId ?? (chapterIndex >= 0 ? (allChapters[chapterIndex]?.plotline_id ?? null) : null),
      // 关联事件摘要沿用旧层的同一份数据（同源，不另取一次）。
      digestOf: (p) => plotlineEventsByPlotline.get(Number(p && p.id)) || null,
    })
    : outlineLines.join('\n');
  // 溯源：大纲层实际列出了哪些章（>70 章时中间会被省略，清单要如实反映"列了哪些"，
  // 否则"这层缺了第 40 章"会被误读成数据丢失，而不是既定的省略策略）。
  // 收窄模式下列的是 ±1 章（window 固定 1，与 renderPlanScopedOutline 的默认值一致）。
  const shownChapterIds = scopedPlan && chapterIndex >= 0
    ? allChapters.slice(Math.max(0, chapterIndex - 1), Math.min(allChapters.length, chapterIndex + 2)).map((c) => c.id)
    : shown.map((c) => c.id);

  const memoryRow = getStoryMemoryRow(workId);
  const memorySegments = chapterIndex >= 0 ? listStoryMemorySegments(workId, chapterIndex) : listStoryMemorySegments(workId);
  const segmentedMemory = memorySegments.map((s) => `【记忆段 ${s.from_chapter + 1}-${s.to_chapter + 1}章】${s.summary}`).join('\n');
  // 分段摘要优先进入上下文，旧 summary 作为兼容兜底；两者都保留可追溯来源。
  // 有明确章节游标时，不再用整本旧摘要兜底。没有可见分段就表示当前章节没有
  // 可安全引用的长期记忆，避免后文手工替换的摘要泄露到开头章节。
  const storyMemory = segmentedMemory || (chapterIndex >= 0 ? '' : (memoryRow?.summary || ''));
  const memoryRowId = memoryRow ? memoryRow.id : null;
  // T5：没有章节归属的全书摘要不进历史事实层（可在界面只读查看，或经存量重建后使用）。
  const memoryPolicy = StoryState.Temporal.memoryLayerPolicyOf(cursor);
  // P1-1：事件窗口不再只是“最近 30 条”——按实体/规则保留关键事实账（未回收承诺、规则句、与本章材料相关的旧事实），
  // 最近 12 条固定保留；焦点词来自本章标题/摘要/蓝图/run.plan 目标/出场角色/命中世界词条（同一份材料，不另取数）。
  const eventFocusTerms = contextFocusTerms([
    chapter?.title || '', chapter?.summary || '', chapter?.author_note || '',
    blueprint ? JSON.stringify(blueprint) : '', planFocusText,
    ...sceneCharacters.flatMap((c) => namesOfCharacter(c)),
    ...worldEntries.slice(0, 16).map((w) => `${w.title || ''} ${w.keywords || ''}`),
  ].join(' '));
  const events = selectContextEvents({ events: allEvents, limit: 30, focusTerms: eventFocusTerms });
  const eventsText = events.length
    ? events.map((e, i) => `${events.length - i}. [${e.kind}] ${e.summary.slice(0, 200)}`).join('\n')
    : '（暂无事件账本记录）';
  // 未闭合伏笔：从全量未闭合伏笔里优先保留「最早的开篇承诺 + 最近的伏笔」，不再只取 allEvents 最近 20 条。
  // T5：同样遵守时态游标（未来章节的伏笔不得注入）；同时作为 consistency 的核对依据。
  const rawOpenForeshadows = listOpenForeshadowEvents(workId, 240);
  const openForeshadowsFiltered = cursorUsable
    ? StoryState.Temporal.filterRowsByCursor(rawOpenForeshadows, cursor, { chapterIdOf: (e) => e.chapter_id, label: 'foreshadow' })
    : { kept: rawOpenForeshadows, dropped: [], hidden: 0 };
  const openForeshadows = selectOpenForeshadowEvents({ events: openForeshadowsFiltered.kept, limit: 20 });
  const foreshadowText = openForeshadows.length
    ? openForeshadows.map((e) => `#${e.id} ${e.summary.slice(0, 160)}${e.resolves_event_id ? `（已被 #${e.resolves_event_id} 回收）` : ''}`).join('\n')
    : '';

  // 前文尾巴：接龙模式取当前章节尾部；新章节/片段取上一章尾部。
  // 4000 = `story_tail` 在 continuation 模式下的 cap（capContinuation），从规格取而不是另写一份。
  const currentTail = chapter ? plainTextTail(chapter.content || '', capOfId('story_tail', 'continuation')) : '';
  const prevFullRow = prevChapter ? prepare('SELECT content FROM chapters WHERE id = ?').get(prevChapter.id) : null;
  const prevTailText = prevFullRow ? plainTextTail(prevFullRow.content || '', 1500) : '';
  let storyTail = '';
  // `storyTailSource` 只记录"这段衔接来自哪一章的正文"，取值与下面的文本逻辑**同一处**决定，
  // 不另写一份判断（两份判断必然漂移）。文本本身一字未改。
  let storyTailSource = null;
  if (mode === 'continuation') {
    storyTail = currentTail;
    if (currentTail && chapter) storyTailSource = { id: chapter.id, which: '本章已写部分' };
  } else if (mode === 'fragment') {
    storyTail = currentTail || prevTailText;
    if (currentTail && chapter) storyTailSource = { id: chapter.id, which: '本章已写部分' };
    else if (prevTailText && prevChapter) storyTailSource = { id: prevChapter.id, which: '上一章尾部' };
  } else {
    storyTail = prevTailText || (currentTail ? currentTail.slice(-1500) : '');
    if (prevTailText && prevChapter) storyTailSource = { id: prevChapter.id, which: '上一章尾部' };
    else if (currentTail && chapter) storyTailSource = { id: chapter.id, which: '本章已写部分' };
  }
  if (!storyTail) {
    storyTail = prevTailText || (chapter ? plainTextTail(chapter.content || '', 800) : '');
    if (prevTailText && prevChapter) storyTailSource = { id: prevChapter.id, which: '上一章尾部（兜底）' };
    else if (storyTail && chapter) storyTailSource = { id: chapter.id, which: '本章已写部分（兜底）' };
  }
  // T5：重写（full）时本章旧稿只作「待修订材料」，不冒充新世界线的既发生事实。
  if (cursorUsable && mode === 'full' && storyTailSource && chapter && storyTailSource.id === chapter.id) {
    storyTailSource = { id: chapter.id, which: '本章旧稿（待修订材料：不得作为新世界线事实）' };
  }

  const redlines = listRedlines(workId);
  const styleContract = renderStyleContract(redlines, work.style_positive || '');

  // ── M10：POV 视角模式（默认 author，不改默认值）──────────────────────────────
  // author = 不按角色知识过滤（现状）。这不是"已经隔离好了"，而是"根本没过滤"；模型看不见
  // 这层事实，就会把作者知道的设定顺手写成角色知道的。所以 author 档必须在上下文里加一条
  // 硬规则。真正的强制过滤要作者显式指定 POV 人物（perspective=character），缺人物/缺披露
  // 数据时不能自动降级猜测——那会误伤既有作品的生成质量。
  // character POV 的过滤能力来自时态引擎（knowledge/disclosure 视图）。引擎未启用时没有任何
  // 过滤，若仍标成 character 就是"声称按角色知识过滤了、实际没有"——比 author 档更危险。
  // 因此这里如实降级为 author，并把"为什么降级"写进日志与 envelope。
  const perspectiveRequested = contextOpts.perspective === 'character';
  const perspectiveMode = perspectiveRequested && cursorUsable ? 'character' : 'author';
  if (perspectiveRequested && !cursorUsable) {
    log({ level: 'warn', layer: 'ai', kind: 'perspective_requires_temporal', message: `请求了 character 视角但时态引擎未启用（work ${workId}）：已按 author 装配，不做角色知识过滤`, context: { work_id: workId, chapter_id: chapter ? chapter.id : null } });
  }
  const perspectiveRule = perspectiveMode === 'author'
    ? '【视角硬约束】本次以作者视角装配，未按角色知识过滤；生成正文时不得让角色知道其不知道的事实。'
    : '';

  // ── M11：必达条目（本章 active 契约 + 置顶世界观）→ 独立必达层（红线之前）──────
  // 与 OCB 路径共用 ai/context/mandatory.mjs（同一判据源），手工写作不再"只有 OCB 有必达保证"。
  // 没有契约/pinned 条目时这一层**不存在**：层数/顺序/预算与接入前逐字节一致。
  let mandatoryLayer = null;
  // OCB 路径会在提示词里单独放一份必达区块（buildBlueprint/Prose/RepairPrompt），宿主这一层
  // 再放一份就是同一份硬约束被发两遍。该调用方显式传 omitMandatoryLayer，由引擎负责逐条校验。
  if (chapter && contextOpts.omitMandatoryLayer !== true) {
    try {
      const contractRow = StoryState.readContract(Number(chapter.id));
      const contractActive = !!contractRow && String(contractRow.status || 'active') === 'active';
      // 读不出 ≠ 里面没有：active 契约的原始 JSON 损坏时，`readContract` 的 safeParse 会把它
      // 折成 `{}`，normalize 后得到 0 条必达——这与"作者没写契约"无法区分。OCB 路径会阻断，
      // 手工路径也必须阻断，否则一张坏契约就能让本章在不带硬约束的情况下生成。
      if (contractActive) {
        const corrupt = contractJsonCorruptOf(contractRow);
        if (corrupt) {
          const err = new Error(`本章契约 JSON 损坏（${corrupt}）：无法确认必达约束；请修复契约后重试`);
          err.code = 'MANDATORY_CONTEXT_INCOMPLETE';
          err.detail = { reasons: ['CONTRACT_JSON_CORRUPT'], ids: [] };
          throw err;
        }
      }
      // 其它构建失败（表缺失 / 读库异常）仍按"没有必达层"记 warn 继续；阻断只针对
      // "读到一张损坏的 active 契约"这种能明确判断的情况。
      const normalized = contractActive ? StoryState.normalizeContract(contractRow).contract : null;
      const pinned = prepare(`
        SELECT id, title, content FROM world_entries
        WHERE work_id = ? AND is_pinned = 1
        ORDER BY position ASC, id ASC
      `).all(workId);
      if (normalized || pinned.length) {
        const built = buildMandatoryItems({
          contract: normalized,
          contractHash: contractActive ? String(contractRow.contract_hash || '') : '',
          worldEntries: pinned,
          chapterId: Number(chapter.id),
        });
        const block = buildMandatoryBlock(built.items);
        // 必达层**不能**只截前 12,000 字：层 cap 是从头部截断的，后面的条目会静默消失。
        // 超量/超长/空条目与区块超限都在这里 fail-closed；OCB 引擎有同一判据的等价阻断。
        const problems = mandatoryDeliveryProblems(built, block);
        if (problems.blocked) {
          const err = new Error(
            `必达约束无法完整送达（${problems.reasons.join('/')}）：${built.items.length} 条、区块 ${block.chars} 字`
            + `（上限 ${MANDATORY_BLOCK_MAX_CHARS} 字）`
            + `${problems.ids.length ? `；问题条目：${problems.ids.slice(0, 10).join('、')}` : ''}。`
            + '请拆分或缩短硬约束后重试。'
          );
          err.code = 'MANDATORY_CONTEXT_INCOMPLETE';
          err.detail = {
            reasons: problems.reasons, ids: problems.ids,
            items: built.items.length, block_chars: block.chars, block_max: MANDATORY_BLOCK_MAX_CHARS,
          };
          throw err;
        }
        if (block.text) {
          mandatoryLayer = {
            id: 'mandatory',
            label: '必达条目（本章契约 / 钉死的设定）',
            kind: 'fixed',
            // 与 MANDATORY_BLOCK_MAX_CHARS 对齐：硬约束不允许被层 cap 截成半条。
            cap: MANDATORY_BLOCK_MAX_CHARS,
            // P2-02（2026-12-09）：这一层**计入本次总预算**。它不在 LAYERS 里，因此不参与
            // computeFloor 的静态核算；若也不计入预算，就是"层 cap 12,000 从预算外塞进来"，
            // 富作品 + 长契约必然突破 TOTAL_BUDGET，I1 只能靠 C4 记一条 warn 收场。
            countsInBudget: true,
            text: block.text,
            // 溯源：静态那一半（来源表 / 时间视角 / 为什么需要它）在 layers.mjs 的
            // PROVENANCE.mandatory；这里给数据那一半——本次到底送出了哪几条。
            sourceIds: built.items.map((i) => i.id),
            scores: null,
            note: `条目 ${built.items.length} 条｜超长 ${built.oversized.length} 条｜超量丢弃 ${(built.dropped_by_count || []).length} 条`,
            // 进 manifest：审计要能回答"这一章到底有几条必达、哪几条被丢/超长"。
            mandatory: {
              items: built.items.map((i) => i.id),
              dropped: built.dropped_by_count || [],
              oversized: built.oversized.map((o) => o.id),
            },
          };
        }
      }
    } catch (e) {
      // 装不下是**阻断**，不能被"读契约失败不阻断"的兜底吞掉。
      if (e && e.code === 'MANDATORY_CONTEXT_INCOMPLETE') throw e;
      log({ level: 'warn', layer: 'ai', kind: 'mandatory_build_failed', message: `必达条目构建失败（work ${workId} chapter ${chapter.id}）：${e.message}`, context: { work_id: workId, chapter_id: chapter.id } });
    }
  }

  // P2-04：必达层已经逐条送达的置顶条目，从世界层摘掉（只摘真送出去的那些）。
  // 判定依据是必达层自己写的审计摘要（`mandatory.items` = 真正进了区块的条目 id），
  // 因此降级成"标题+硬截断"的条目、以及空条目，仍原样留在世界层里。
  if (mandatoryLayer && Array.isArray(mandatoryLayer.mandatory?.items)) {
    const PREFIX = 'world.pinned.';
    const deliveredPinned = new Set(mandatoryLayer.mandatory.items
      .filter((id) => String(id).startsWith(PREFIX))
      .map((id) => Number(String(id).slice(PREFIX.length)))
      .filter((n) => Number.isFinite(n)));
    if (deliveredPinned.size) {
      const before = worldLayerEntries.length;
      worldLayerEntries = worldEntries.filter((w) => !deliveredPinned.has(Number(w.id)));
      mandatoryLayer.dedupe_note = `世界层去掉 ${before - worldLayerEntries.length} 条与必达层重复的置顶条目`;
    }
  }

  // 分层预算：渲染 / 每层 cap / 总预算收敛 / 裁剪清单统一由 ai/context/assembler.mjs 负责。
  // 本函数只负责「取数」——把每一层的正文准备好，层的 cap 与 kind 一律从 layers.mjs 读。
  const rawMemoryLength = String(memoryRow?.summary || '').length;
  const needsCompression = Math.max(storyMemory.length, rawMemoryLength) > MEMORY_COMPRESS_HINT;

  const memoryBody = storyMemory
    // ⚠️ 压缩提示必须放在**正文开头**：层是按 cap 从**头部**截断的，而长期记忆会随章节无界增长
    //（`mergeMemoryDraft` 新事件置顶、只拼接不压缩）。提示若挂在末尾，记忆越长越会被自己截掉——
    // 恰恰在最该提示压缩的时候提示消失。实测：work#16 记忆 9063 字、cap 2200 → 末尾提示被切掉，
    // 层内只剩截断提示（见 docs/p5-memory-eval-verification.md §四·3）。
    ? `${needsCompression ? `（⚠ 记忆已 ${storyMemory.length} 字，超过 ${MEMORY_COMPRESS_HINT} 字压缩提示线，收尾时请优先用 novel_memory_update 压缩合并）\n` : ''}${storyMemory}`
    : (needsCompression
      ? `（⚠ 记忆已 ${rawMemoryLength} 字，超过 ${MEMORY_COMPRESS_HINT} 字压缩提示线，收尾时请优先用 novel_memory_update 压缩合并）`
      : '（无，可建议压缩一次）');

  const sceneBody = chapter
    ? `第${chapter.position + 1}节 ${chapter.title}${chapter.summary ? `\n大纲摘要：${chapter.summary}` : ''}${chapter.author_note ? `\n作者注：${chapter.author_note}` : ''}`
    : '（未指定具体章节）';

  // 本章蓝图（章节写作的常驻锚点）与目标字数：蓝图落库后随上下文带入，生成与核对都以其为准。
  const BLUEPRINT_LABELS = [
    ['scene_goal', '场景目标'], ['plot_points', '情节点'], ['conflicts', '冲突与转折'],
    ['character_changes', '出场角色状态变化'], ['hook', '下一章钩子'], ['references', '参考设定']
  ];
  const blueprintText = blueprint && Object.keys(blueprint).length
    ? BLUEPRINT_LABELS
        .map(([key, label]) => [label, String(blueprint[key] || '')])
        .filter(([, v]) => v.trim())
        .map(([label, v]) => `${label}：${v.slice(0, 600)}`).join('\n')
    : '';
  const targetWords = (Number(chapter?.target_words) > 0 ? Number(chapter.target_words) : 0)
    || Number(work.default_chapter_words) || 2000;

  // 作品级写作配置：总章数/故事结构/叙事视角（有配置时进入上下文，约束大纲与蓝图生成）。
  const workConfigText = [
    Number(work.total_chapters) > 0 ? `总章数：${Number(work.total_chapters)}` : '',
    work.story_structure ? `故事结构：${work.story_structure}` : '',
    work.narrative_pov ? `叙事视角：${work.narrative_pov}` : '',
    `每章目标字数：${targetWords} 字`
  ].filter(Boolean).join('｜');

  // OpenViking 语义召回层：以当前写作场景（章节/蓝图/最近事件）为查询，从共享记忆库的
  // 作品子树召回相关片段（旧章正文、设定词条、角色卡、事件等），弥补固定分层漏掉的信息；
  // OpenViking 不可用时静默跳过，不阻塞写作。
  let semanticRecall = null;
  try {
    semanticRecall = await getSemanticRecall(workId, chapter || null);
  } catch (_) {
    semanticRecall = { enabled: true, status: 'error', query: '', hits: [] };
  }
  // R04：宿主对召回结果**再校验**一次（不信任生产方已过滤——服务端过滤不是唯一防线）。
  // 跨书 / 未来章节 / 候选内容 / 布局不明的条目在这里同样进不来；被拦下的写 warning 日志。
  semanticRecall = revalidateRecallForHost(semanticRecall, workId, chapter || null);
  // T5：召回遵守同一 cursor —— 未来章节、以及「本章有未确认新正文」时的旧索引内容不得回灌。
  let recallCursorDropped = 0;
  if (cursorUsable) {
    const recallCursorFilter = StoryState.Temporal.filterRecallPayloadForCursor(semanticRecall, cursor);
    semanticRecall = recallCursorFilter.payload;
    recallCursorDropped = recallCursorFilter.dropped.length;
  }
  // ── 门控层：共享资料库（library）─────────────────────────────────────────
  // 作品显式打开 library_enabled:<workId> 才构造（与 story_state/edit_rules 同口径：
  // 未开启的作品连调用都不会发生 → assembled/manifest 逐字节不变）。
  // 资料条目由同一套来源闸门校验（canon 记 'reference'，永不 canon）；期望有却没拿到时
  // **不插缺口占位层**——状态与原因在响应字段 library_recall 与日志里可见（有意区别于 recall）。
  let libraryRecall = null;
  if (libraryEnabled(workId)) {
    try {
      // C2/C4：direction 只用于资料召回（及 D 索引候选发现）；defer 阶段不查库、不写缓存。
      libraryRecall = await getLibraryRecall(workId, chapter || null, { direction, libraryRecallPhase });
    } catch (_) {
      libraryRecall = { enabled: true, status: 'error', query: '', hits: [] };
    }
    libraryRecall = revalidateLibraryForHost(libraryRecall, workId);
    // 集成点③：资料召回统计单独合并（stats.searches 由 getLibraryRecall 记录）。
    mergeLibraryStats(retrievalAcc, libraryRecall.stats);
  }

  // ── E4：确定性检索计划（无模型参与；默认关闭）─────────────────────────────
  // 纪律（集成点②）：计划的所有索引查询**全部 await 汇总完成之后**，结果才被交给装配使用；
  // 它只用于「取哪些资产 id」与审计，**不作为一个新层直接塞进上下文**，也不与装配并行。
  // 默认关闭（novel_index_enabled=0）或没有方向时这一段完全不执行 → 与基线一致。
  let retrievalPlanMeta = null;
  if (direction && libraryRecallPhase !== 'defer' && NovelIndexStore.novelIndexEnabled()) {
    try {
      NovelIndexStore.ensureWorkIndex(workId);
      const dictionary = buildNovelIndexDictionary(workId, allCharacters);
      const chapterSignals = [chapter?.title || '', chapter?.summary || '', blueprintText].filter(Boolean).join('\n');
      const exec = await runRetrievalPlan({
        workId,
        chapterId: chapter?.id || null,
        direction,
        chapterSignals,
        dictionary,
        index: NovelIndexStore,
        versions: { schema: NovelIndexStore.NOVEL_INDEX_SCHEMA_VERSION, version: NovelIndexStore.novelIndexVersion(workId) },
      });
      mergePlanStats(retrievalAcc, exec.stats);
      const a = exec.assets || {};
      retrievalPlanMeta = {
        plan_id: exec.plan?.plan_id || exec.stats?.plan_id || '',
        status: exec.status || 'unknown',
        partial: Boolean(exec.partial),
        queries: Array.isArray(exec.plan?.queries) ? exec.plan.queries.length : 0,
        by_index: exec.stats?.by_index || {},
        matched: a.matched || null,
        assets_count: {
          character_ids: (a.character_ids || []).length,
          event_ids: (a.event_ids || []).length,
          foreshadow_ids: (a.foreshadow_ids || []).length,
          world_ids: (a.world_ids || []).length,
          relation_ids: (a.relation_ids || []).length,
          location_ids: (a.location_ids || []).length,
          thread_ids: (a.thread_ids || []).length,
        },
        timings_ms: Number(exec.stats?.timings_ms) || 0,
        cached: Number(exec.stats?.cached) || 0,
        note: '计划结果只用于候选定位与审计；本版不改变既有层内容（E5：assembled 不增）',
      };
    } catch (e) {
      // 计划失败不阻断写作：索引查询结果本来就不是装配的唯一来源，回退既有读取方式。
      log({ level: 'warn', layer: 'ai', kind: 'retrieval_plan_failed', message: `检索计划执行失败（work ${workId}）：${e.message}` });
      retrievalPlanMeta = { plan_id: '', status: 'error', partial: true, queries: 0, by_index: {}, matched: null, assets_count: null, timings_ms: 0, cached: 0, note: '计划失败：已回退既有读取方式' };
    }
  }
  // 决策 D8-#5：召回层不可用时**不得静默消失**。
  // 旧行为：status !== 'ok' 时 recallLayer = null，该层直接不存在 —— 模型不知道自己本该
  // 有一层召回，作者也看不出来（只有 API 响应里的 semantic_recall.status 留了痕）。
  // 现在：**期望有召回却没拿到**时发一层**显式占位**，把"缺了什么、为什么缺、怎么自己取回"
  // 写进上下文。这与 I4「凡裁剪必可查回」是同一条纪律：不允许静默丢信息。
  // 判据与两个响应端点同源（recallGapReason，模块级）。
  const recallGap = recallGapReason(semanticRecall);
  const recallGapText = recallGap
    ? `（本次未能取到「相关记忆检索」结果：${recallGap}。`
      + '需要旧章正文、设定词条或角色卡的原文时，请用 novel_lookup（其余）或 novel_memory_read（长期记忆）'
      + '主动查回；不要因为上面的分层里没写，就当作该设定不存在。）'
    : '';
  const recallLayer = semanticRecall && semanticRecall.status === 'ok' && semanticRecall.text
    ? { label: '相关记忆检索（语义召回）', text: semanticRecall.text, cap: 1400 }
    : null;

  // mode=settings：设定类生成（角色/世界观/词条/剧情线等）专用轻量装配——
  // 这类任务不需要「当前这一章写到哪了」，跳过当前场景/本章蓝图/前文衔接三层。
  // 注意：旧注释写的「三层合计最多省 ~6,700 字/轮」是三层 **cap 之和**，不是实际节省；
  // 实际节省取决于这三层当时的真实长度，可能远小于上限。
  const isSettingsMode = mode === 'settings';
  // 规划轮的上下文：作者点「AI 写作」要求**重新规划**时，不把上一版蓝图喂进去
  //（2026-10-04 作者报障：改了前文 / 对上一版蓝图不满意再点一次，AI 仍按旧蓝图写）。
  // 为什么必须在这一层挡：`blueprint` 那一层的标题是「本章蓝图（写作必须遵守）」，
  // 在"重新规划"的轮次里它与任务直接矛盾，模型会照着复述旧计划。
  // 只在显式传 omitLayers 时生效（默认行为逐字节不变）；白名单见 OMITTABLE_LAYERS。
  const omitLayerIds = new Set(Array.isArray(contextOpts.omitLayers) ? contextOpts.omitLayers : []);
  const specById = new Map(CONTEXT_LAYER_SPEC.map((l) => [l.id, l]));
  // 按 spec 的 id 组装一层：cap 与 kind 一律取自 layers.mjs（单一来源），
  // 这里只负责把该层的正文准备好。
  // `meta` 是**与数据相关的那一半溯源**（这次到底用了哪几行 / 检索命中的分数分布）。
  // 静态的那一半（来源表、时间视角、为什么需要它）在 layers.mjs 的 PROVENANCE 里，
  // 由装配器按 id 合并进清单——两半都不手写进清单，避免清单与实际取数漂移。
  const L = (id, text, meta = {}) => {
    const spec = specById.get(id);
    if (!spec) throw new Error(`未知的上下文层 id：${id}（layers.mjs 与 buildNovelContext 不同步）`);
    return {
      id, label: spec.label, kind: spec.kind, text, cap: contextCapOf(spec, mode),
      sourceIds: Array.isArray(meta.sourceIds) ? meta.sourceIds : null,
      scores: meta.scores || null,
      note: meta.note || '',
    };
  };
  const recallScores = (semanticRecall && Array.isArray(semanticRecall.hits) && semanticRecall.hits.length)
    ? {
        hits: semanticRecall.hits.length,
        min: Math.min(...semanticRecall.hits.map((h) => Number(h.score) || 0)),
        max: Math.max(...semanticRecall.hits.map((h) => Number(h.score) || 0)),
      }
    : null;
  const libraryScores = (libraryRecall && Array.isArray(libraryRecall.hits) && libraryRecall.hits.length)
    ? {
        hits: libraryRecall.hits.length,
        min: Math.min(...libraryRecall.hits.map((h) => Number(h.score) || 0)),
        max: Math.max(...libraryRecall.hits.map((h) => Number(h.score) || 0)),
      }
    : null;
  // ── 门控层：确定性故事状态 ────────────────────────────────────────────────
  // 只有作品显式打开开关时才构造。关闭时 storyStateLayer 为 null，下面一层都不会多——
  // 这是「机制生效≠强制接入」在代码里的落点，也是逐字节基线能保持 50/50 的原因。
  // ── 门控层：编辑规则（R07）────────────────────────────────────────────────
  // 与 story_state 同款：默认关闭（edit_rules_enabled 默认 '0'），关闭时这一层**根本不存在**，
  // 旧作品的 assembled / manifest 与它出现之前逐字节一致；打开后规则块进入请求，并在
  // R05 贡献记录里以 layer:edit_rules + 内容 hash 留痕（"真的进了请求"可核对）。
  let editRulesLayer = null;
  let editRulesMeta = null;
  try {
    const selection = resolveEditingSelection({
      edit_rules_enabled: getAppSetting('edit_rules_enabled', '0'),
      edit_tier: getAppSetting('edit_tier', 'light'),
      edit_abilities: getAppSetting('edit_abilities', ''),
      edit_genre: getAppSetting('edit_genre', 'general'),
    });
    // 阶段化（E02）：装配器知道本次请求的真实阶段（`contextOpts.stage` / `contextOpts.task`）时，
    // 规则块按阶段编译；两个都没传时逐字沿用旧行为（task='write'、无阶段）。
    if (selection.enabled) {
      const block = buildEditingRuleBlock(selection, {
        task: String((contextOpts && contextOpts.task) || 'write'),
        stage: String((contextOpts && contextOpts.stage) || ''),
      });
      if (block.text) {
        editRulesLayer = L('edit_rules', block.text, {
          sourceIds: block.sources.map((s) => s.id),
          // 阶段为空时 note 与接入前逐字一致（默认路径不许漂移）；有阶段时把阶段与变体写进去。
          note: `规则块 v${block.version}｜hash ${block.hash.slice(0, 12)}｜档位 ${block.tier}｜题材 ${block.genre}｜能力 ${block.sources.filter((s) => s.kind === 'ability').length} 项`
            + (block.stage ? `｜阶段 ${block.stage}` : ''),
        });
      }
      editRulesMeta = {
        version: block.version, hash: block.hash, tier: block.tier, genre: block.genre,
        task: block.task, stage: block.stage, decisions: block.decisions, sources: block.sources,
        // 审计摘要随层一起落库：证实"这一阶段进了哪些规则"，无需读正文。
        audit: block.audit,
      };
    }
  } catch (e) {
    // 规则层构建失败不能把生成路径打挂：记 warning，按"这一层没有数据"继续。
    log({ level: 'warn', layer: 'ai', kind: 'edit_rules_error', message: `编辑规则层构建失败（work ${workId}）：${e.message}`, context: { work_id: workId } });
  }
  let storyStateLayer = null;
  let storyStateMeta = null;
  if (cursorUsable) {
    // T5：启用作品上 story_state 层改由 temporal provider 提供（章前/章后同一 cursor）；
    // 旧内核不再重复注入同一字段（权威来源唯一）。
    const builtTemporalState = StoryState.Temporal.buildTemporalStoryStateLayer({ cursor });
    if (builtTemporalState.text || StoryState.isEnabled(workId)) {
      storyStateLayer = L('story_state', builtTemporalState.text || '【故事状态】当前暂无已确认的状态事实；不得把候选内容当作正典。', {
        note: withCursorNote(`时态状态引擎（角色 ${builtTemporalState.meta.counts.characters}｜关系 ${builtTemporalState.meta.counts.relations}｜剧情线 ${builtTemporalState.meta.counts.plotlines}｜伏笔 ${builtTemporalState.meta.counts.foreshadows}）`),
      });
    }
    storyStateMeta = builtTemporalState.meta;
  } else if (chapter) {
    try {
      const comp = StoryState.compositionOf(workId, chapter.id);
      if (comp) {
        const built = StoryState.storyStateLayerOf(comp);
        if (built && (built.text || StoryState.isEnabled(workId))) {
          storyStateLayer = L('story_state', built.text || '【故事状态】当前暂无已确认的状态事实；不得把候选内容当作正典。', {
            sourceIds: comp.timelineView.visible.slice(0, 20).map((t) => t.id).filter((x) => x !== null),
            note: `正典 ${built.meta.canon_count} 条｜时间线可见 ${built.meta.timeline_visible} 条｜伏笔 ${JSON.stringify(built.meta.foreshadows)}`,
          });
        }
        storyStateMeta = { ...built.meta, blocks: built.blocks, injection: built.injection, truncated: built.truncated };
      }
    } catch (e) {
      // 状态读不出来**不能**把整条生成路径打挂：记一条 warning，按「这一层没有数据」继续。
      log({ level: 'warn', layer: 'ai', kind: 'story_state_error', message: `故事状态层构建失败（work ${workId} chapter ${chapter.id}）：${e.message}`, context: { work_id: workId, chapter_id: chapter.id } });
    }
  }

  // ── M4：已达成的人物弧里程碑 → 只追加到门控的 story_state 层 ─────────────────
  // 判据（仅 achieved、仅截至本章、每人 ≤2 条、每条 ≤60 字、总长 ≤400）都在 assembler.mjs
  // 的 buildCharacterArcBlock 纯函数里（可离线断言：planned / 未来章不注入是阴性验收）；
  // 这里只取数与调用。挂在 story_state 层是因为它本身就是门控的——未开启的作品连这条查询
  // 都不做，层文本逐字节不变（纯函数无数据时返回空串，不追加一个字符）。
  if (storyStateLayer) {
    const arcCurrentIndex = chapter ? Number(chapter.position) : (cursorUsable ? Number(cursor.index) : null);
    const characterArcRows = prepare(`
      SELECT a.id, a.character_id, a.milestone, a.phase, a.chapter_index, c.name AS character_name
      FROM character_arcs a
      LEFT JOIN characters c ON c.id = a.character_id
      WHERE a.work_id = ?
      ORDER BY a.chapter_index ASC, a.id ASC
    `).all(workId);
    const arcBlock = buildCharacterArcBlock(characterArcRows, {
      currentChapterIndex: arcCurrentIndex,
      // 「每个出场角色」：只在本次场景阵容里注入，不把全书角色的里程碑都塞进来。
      characterIds: sceneIdList,
    });
    // 人物弧必须是"层头"而不是"层尾"：装配器按 cap 从头部截断，挂在末尾时长篇里几乎必丢。
    if (arcBlock) storyStateLayer = { ...storyStateLayer, text: `${arcBlock}\n${storyStateLayer.text}` };
  }

  // R09 门控层：作者意图 + 文风证据。默认关闭——作品里没有作者意图、也没有启用样文时这一层是 null，
  // 被下面的 filter(Boolean) 直接滤掉：层数/顺序/预算与接入前逐字节一致。
  let authorIntentLayer = null;
  let authorIntentMeta = null;
  try {
    const intents = AuthorStyle.listIntents(workId, chapter ? chapter.id : 0);
    const samples = AuthorStyle.listSamples(workId).filter((s) => s.enabled);
    const hasData = intents.some((x) => String(x.text || '').trim()) || samples.length > 0;
    if (hasData) {
      const current = AuthorStyle.getProfile(workId);
      const built = buildAuthorIntentLayer({
        intents, samples, profile: current ? current.profile : null,
        intentChars: 1600, evidenceChars: 1400,
      });
      if (built.text) {
        authorIntentLayer = L('author_intent', built.text, {
          sourceIds: built.source_ids,
          note: `意图 ${built.counts.intents} 条｜启用样文 ${built.counts.samples} 篇｜档案 ${current && !built.stale ? `hash ${String(current.profile_hash || '').slice(0, 12)}` : (built.stale ? '已过期（不采用旧数字）' : '未分析')}｜优先级：故事约束/编辑保真 > 本章契约 > 作者意图 > 通用编辑规则`,
        });
      }
      authorIntentMeta = {
        intents: built.counts.intents, samples: built.counts.samples,
        profile_hash: current && !built.stale ? current.profile_hash : null,
        profile_stale: built.stale, profile_available: !!current,
        conflicts: built.conflicts.map((c) => ({ long_term_id: c.long_term_id, other_tier: c.other_tier, other_id: c.other_id, reason: c.reason })),
        truncated: built.truncated,
        layer_chars: built.text.length,
      };
    }
  } catch (e) {
    // 意图层构建失败不能把生成路径打挂：记 warning，按「这一层没有数据」继续。
    log({ level: 'warn', layer: 'ai', kind: 'author_intent_error', message: `作者意图层构建失败（work ${workId}）：${e.message}`, context: { work_id: workId } });
  }

  // 「重写本章」跳层（2026-10-04 作者决定）：见 OMITTABLE_LAYERS 的说明。
  // 写法统一为 `...(omitLayerIds.has(x) ? [] : [L(x, …)])`：不传该参数时数组内容与顺序逐字节不变。
  const layers = [
    L('work', `${work.title}${work.description ? `\n${work.description.slice(0, 600)}` : ''}\n${workConfigText}`, { sourceIds: [work.id] }),
    L('outline', outlineText, {
      sourceIds: shownChapterIds,
      // 收窄模式要留下可审计的说明：作者看到"大纲层只列了 3 章"时，必须能回答"为什么"。
      note: scopedPlan ? `按章收窄：本章所属剧情线摘要 + ±1 章${cursorUsable ? `｜${cursorNote}` : ''}` : (cursorUsable ? cursorNote : ''),
    }),
    memoryPolicy.included && !omitLayerIds.has('memory')
      ? L('memory', memoryBody, { sourceIds: memoryRowId ? [memoryRowId] : null, note: storyMemory ? `${storyMemory.length} 字` : '无记忆' })
      : null,
    omitLayerIds.has('recall')
      ? null
      : (recallLayer
        ? L('recall', recallLayer.text, {
            sourceIds: (semanticRecall.hits || []).map((h) => h.uri).filter(Boolean),
            scores: recallScores,
            note: cursorUsable ? withCursorNote('score 口径 = 相关度百分比（0-100）') : 'score 口径 = 相关度百分比（0-100）',
          })
        : (recallGapText ? L('recall', recallGapText, { note: cursorUsable ? withCursorNote(`缺口占位：${recallGap}`) : `缺口占位：${recallGap}` }) : null)),
    (libraryRecall && libraryRecall.status === 'ok' && libraryRecall.text)
      ? L('library', libraryRecall.text, {
          sourceIds: (libraryRecall.hits || []).map((h) => h.uri).filter(Boolean),
          scores: libraryScores,
          note: cursorUsable ? withCursorNote('资料非本书事实；score 口径 = 相关度百分比（0-100）') : '资料非本书事实；score 口径 = 相关度百分比（0-100）',
        })
      : null,
    ...(omitLayerIds.has('events') ? [] : [L('events', eventsText, { sourceIds: events.map((e) => e.id), note: cursorUsable ? withCursorNote(`事件账本（${events.length} 条）`) : '' })]),
    ...(omitLayerIds.has('foreshadows') ? [] : [L('foreshadows', foreshadowText, { sourceIds: openForeshadows.map((e) => e.id), note: cursorUsable ? withCursorNote(`未闭合伏笔（${openForeshadows.length} 条）`) : '' })]),
    ...(isSettingsMode ? [] : [
      ...(omitLayerIds.has('scene') ? [] : [L('scene', sceneBody, { sourceIds: chapter ? [chapter.id] : null, note: cursorUsable ? cursorNote : '' })]),
      // 规划轮（omitLayers 含 blueprint）跳过这一层：见上面 omitLayerIds 的说明。
      // 不传该参数时数组与顺序完全不变（与接入前逐字节一致）。
      ...(omitLayerIds.has('blueprint') ? [] : [
        L('blueprint', blueprintText || '（暂无蓝图，可在工坊里用「AI 写作」自动生成，或直接成文）', { sourceIds: chapter && blueprintText ? [chapter.id] : null, note: cursorUsable ? cursorNote : '' }),
      ]),
      L('story_tail', storyTail, { sourceIds: storyTailSource ? [storyTailSource.id] : null, note: storyTailSource ? `${storyTailSource.which}（${storyTail.length} 字）` : '' }),
    ]),
    L('characters', charCardsText, {
      sourceIds: sceneIdList,
      note: cursorUsable
        ? withCursorNote(`已登记/本章材料提及/作者强制（未登记角色不注入：${castSource.hidden} 个）`)
        : '',
    }),
    relationsText ? L('relations', relationsText, { sourceIds: temporalRelations ? null : relations.map((r) => r.id), note: cursorUsable ? withCursorNote(`截至本章的人物关系（${(temporalRelations || relations).length} 条）`) : '' }) : null,
    L('world', worldEntriesTextOf(worldLayerEntries), { sourceIds: worldLayerEntries.map((w) => w.id), note: worldNote }),
    termEntriesText ? L('terms', termEntriesText, { sourceIds: termEntries.map((t) => t.id), note: termsNote }) : null,
    // 门控层：未开启的作品这里是 null，被 filter(Boolean) 直接滤掉——层数、顺序、预算都不变。
    storyStateLayer,
    // R07 门控层：编辑规则（默认关闭，见上方 editRulesLayer 的构建）
    editRulesLayer,
    // R09 门控层：作者意图与文风证据（默认关闭，见上方 authorIntentLayer 的构建）
    authorIntentLayer,
    // M11 必达层：只在有 active 契约或 pinned 条目时存在（红线之前）。
    mandatoryLayer,
    // M10：author 档在红线层开头插一条视角硬规则（head 优先，不会被层 cap 从尾部截掉）。
    L('redlines', perspectiveRule ? `${perspectiveRule}\n${styleContract}` : styleContract, { sourceIds: redlines.map((r) => r.id) }),
  ].filter(Boolean);

  // ── M1b：总预算按本次**实际推进**的门控层裁决 ────────────────────────────────
  // 判据在 assembler.mjs 的 totalBudgetOf（单一来源，与 computeFloor 自洽）：
  // 零门控层 → settings 19,000（不给不存在的层预留 3,000 字正文额度）；任一在场 → settings 22,000；
  // 非 settings 恒 26,000。这里从**最终层数组**数门控层，而不是另读一遍开关——
  // 开关与层是否真的建出来是两回事（如 story_state 需要章节/游标、author_intent 需要数据），
  // 只有层数组能回答"这次到底有没有它"。
  const enabledGatedIds = layers.map((l) => l.id).filter((id) => GATED_LAYER_IDS.includes(id));
  const contextTotalBudget = totalBudgetOf(mode, enabledGatedIds);

  // R05：来源感知去重（默认**关闭**——旧作品既有生成行为不变）。
  // 打开 ov_recall_dedup 后，与宿主层逐字重复的召回条目从上下文里去掉；关闭时只在贡献记录里标注。
  let recallDedup = { applied: false, duplicates: [] };
  // 去重前的命中原件：打开去重后从 hits 里被移除的条目，仍要在贡献记录里留档（省下了什么、为什么省）。
  let recallHitsBeforeDedup = [];
  {
    const recallLayerRef = layers.find((l) => l && l.id === 'recall');
    if (recallLayerRef && semanticRecall && semanticRecall.status === 'ok' && Array.isArray(semanticRecall.hits) && semanticRecall.hits.length) {
      const hostLayers = layers.filter((l) => l && l.id !== 'recall' && l.text);
      // 记忆层可能在门控/时态分支中被替换为占位文本；贡献去重仍应以实际进入
      // 请求的长期记忆原文作为比较基准，避免 OV 重复内容漏标。
      if (storyMemory && !hostLayers.some((l) => l.id === 'memory' && String(l.text).includes(String(storyMemory).slice(0, 40)))) {
        hostLayers.push({ id: 'memory', text: storyMemory });
      }
      const keptHits = [];
      const dupHits = [];
      recallHitsBeforeDedup = semanticRecall.hits.slice();
      for (const h of semanticRecall.hits) {
        // OpenViking chapter文档通常带 `# 标题` 行，而宿主 memory 层带
        // `【记忆段 …】` 前缀；去掉这些结构标签后再比较正文，避免同一内容因
        // 来源包装不同而漏掉重复判定。
        const comparable = String(h.text || '').replace(/^\s*#.*(?:\r?\n|$)/, '').replace(/^\s*【记忆段[^】]*】/u, '').trim();
        const hostLayerId = findDuplicateLayer(comparable, hostLayers);
        if (hostLayerId) {
          dupHits.push({ uri: h.uri, rel: (h.source_meta && h.source_meta.rel) || '', code: 'duplicate_of_host_layer', reason: `与宿主层「${hostLayerId}」逐字重复（来源感知去重）`, host_layer: hostLayerId });
          continue;
        }
        keptHits.push(h);
      }
      if (dupHits.length) {
        const dedupOn = getAppSetting('ov_recall_dedup', '0') === '1';
        // 即使开关关闭也要保留重复判定，供贡献记录写入 duplicate_of/marked；
        // applied 只表示是否从最终上下文中实际移除。
        recallDedup = { applied: dedupOn, duplicates: dupHits };
        if (dedupOn) {
          semanticRecall = {
            ...semanticRecall,
            hits: keptHits,
            text: keptHits.map((i) => `【${i.label}】（相关度 ${i.score}%）\n${i.text}`).join('\n\n'),
            omitted: [...(Array.isArray(semanticRecall.omitted) ? semanticRecall.omitted : []), ...dupHits],
          };
          if (!keptHits.length) semanticRecall.status = 'filtered';
          recallLayerRef.text = keptHits.length
            ? semanticRecall.text
            : `（本次未能取到可用的「相关记忆检索」结果：${recallGapReason(semanticRecall) || '召回内容与宿主层重复，已按来源感知去重省略'}。）`;
        }
      }
    }
  }

  // ── 提示词注入遥测（2026-10-08 接线）─────────────────────────────────────
  // `annotateLayers` / `summarizeInjection` 此前零调用点：模块头声明的三条防护里，
  // 实际生效的只有 `scanInjection`，而且**只扫 story_state 一层**。这里把检测器接到
  // **全部层**上，但**只记录、不改一个字节**——围栏（`wrapAsData`）会改写每一个请求，
  // 属"改冻结装配"，仍按 OBS-06 待定，本批不碰。
  // 用副本计算：即便 `annotateLayers` 返回的是新对象，也不让组装结果受任何影响。
  // ⚠️ 必须走门面 `StoryState.*`：本文件只有 `import * as StoryState`，没有这两个函数的
  // 顶层绑定——写成裸名会是 ReferenceError，而它发生在装配路径上，后果是**整个上下文
  // 端点都不返回 assembled**（本批接线时真踩过一次，被 test-story-state-api 的 S1c 抓住）。
  {
    const scanned = StoryState.summarizeInjection(StoryState.annotateLayers(
      layers.filter((l) => l && l.text).map((l) => ({ id: l.id, text: l.text }))
    ));
    if (scanned.flag_total > 0) {
      log({
        level: scanned.high_total > 0 ? 'warn' : 'info',
        layer: 'ai', kind: 'prompt_injection_scan',
        message: `上下文命中 ${scanned.flag_total} 条指令式文本模式（高危 ${scanned.high_total}）：`
          + scanned.layers_with_flags.map((l) => `${l.id}(${l.total})`).join('、'),
        context: { work_id: workId, chapter_id: chapter ? chapter.id : null, layers: scanned.layers_with_flags },
      });
    }
  }

  // 装配：渲染 + 每层 cap + 总预算收敛（弹性层按 FLEX_ORDER 逐档压缩，零损失层绝不参与），
  // 并产出裁剪清单。总预算的「可执行下限」由 layers.mjs 的 computeFloor() 自动核算，
  // 不再靠注释里的手算数字（历史失误 1：预算常量不核算可执行下限）。
  const {
    text: assembled,
    manifest: contextManifest,
    overflow: contextOverflow,
    stats: contextStats,
    integrity: contextIntegrity,
    envelope: contextEnvelope,
  } = assembleContext(layers, {
    mode,
    // M1b（2026-12-06）：此前**不传** totalBudget，装配器就永远吃 settings=22,000 这一档，
    // 零门控层的作品也替四个门控层空出 3,000 字。现在按本次实际推进的门控层决定；
    // 装配器对同一份层数组另有同源兜底（assemble 的默认值），两边都从 GATED_LAYER_IDS 派生。
    totalBudget: contextTotalBudget,
    workId,
    chapterId: chapter ? chapter.id : null,
    requestId: contextOpts.requestId || newContextRequestId(),
    // P1-07：截断提示语里的"可用 X 工具查回"只在**真的有工具**的通道上成立。
    // 直连通道（/api/ai/*）的请求体没有 tools，模型调不了任何工具；而 assembled 是两条
    // 通道共用的同一段文本。调用方按通道传 toolsAvailable:false 时，装配器改为如实写
    // "被截掉的部分当前没有查回路径（已知缺口）"，不再指示模型去调一个不存在的工具。
    toolsAvailable: contextOpts.toolsAvailable !== false,
    // M10：只在调用方显式给出时进信封（默认 author 也传，便于界面/审计看见"这次没按角色过滤"）。
    // 只在提供时写入 → Host Contract 1.23.0 的 envelope 字段清单不变（契约测试直接调 assemble 不传它）。
    perspectiveMode,
  });

  // 完整性不合格**必须响亮**：否则"有清单"会变成一种装饰。
  // 刻意**不**在这里拦截生成——拦截会改变真实用户可观察行为，属产品决策，不由本轮自行决定；
  // 这里做的是"留下可归因的记录"，并由响应字段把结论交给界面与验收工具。
  if (contextIntegrity.status !== 'PASS') {
    const level = contextIntegrity.status === 'FAIL' ? 'error' : 'warn';
    log({
      level, layer: 'ai', kind: 'context_integrity',
      message: `上下文完整性 ${contextIntegrity.status}（第 ${contextIntegrity.failed.length} 项失败 / 第 ${contextIntegrity.warned.length} 项告警）：`
        + contextIntegrity.checks.filter((c) => !c.ok).map((c) => `${c.id} ${c.detail}`).join('；'),
      context: {
        work_id: workId,
        chapter_id: chapter ? chapter.id : null,
        mode,
        context_id: contextEnvelope.contextId,
        request_id: contextEnvelope.requestId,
        failed: contextIntegrity.failed,
        warned: contextIntegrity.warned,
      }
    });
  }

  // ── R05：运行时上下文贡献记录（附加式观测）──────────────────────────────
  // 只记**结构**：来源 / 规则版本或层 id / 内容 hash / 长度（char）/ 去重标识 / 使用或省略原因。
  // 不记正文、不记 Prompt、不记密钥；不改 assembled、不改预算、不改层顺序。
  const contributionChapterId = chapter ? chapter.id : null;
  {
    const entries = [
      ...contextManifest.map((m) => {
        const layerRef = layers.find((l) => l && l.id === m.id);
        return layerContribution(m, { workId, chapterId: contributionChapterId, mode, text: layerRef ? layerRef.text : '' });
      }),
      ...((semanticRecall && Array.isArray(semanticRecall.hits)) ? semanticRecall.hits : []).map((h) => recallHitContribution(h, {
        workId, chapterId: contributionChapterId, dedupAction: recallDedup.applied ? 'dropped' : 'off',
      })),
      ...((semanticRecall && Array.isArray(semanticRecall.omitted)) ? semanticRecall.omitted : []).map((o) => omittedRecallContribution(o, { workId, chapterId: contributionChapterId })),
      // 被来源感知去重**实际省略**的召回（仅在作者打开去重开关时发生）：记 used=false + 重复来源 + 原因，
      // 让"省下了多少字、为什么省"可核对，而不是从记录里无声消失。
      ...(recallDedup.applied ? recallHitsBeforeDedup
        .filter((h) => recallDedup.duplicates.some((d) => d.uri === h.uri))
        .map((h) => {
          const dup = recallDedup.duplicates.find((d) => d.uri === h.uri) || {};
          const e = recallHitContribution(h, { workId, chapterId: contributionChapterId, dedupAction: 'dropped' });
          e.used = false;
          e.duplicate_of = `layer:${dup.host_layer || ''}`;
          e.omitted_reason = dup.reason || '与宿主层同源内容重复（来源感知去重）';
          return e;
        }) : []),
    ];
    // 与宿主层重复的召回：标注 duplicate_of（默认只标注不删除；打开去重时它已被排除在 hits 之外）。
    for (const dup of recallDedup.duplicates) {
      const e = entries.find((x) => x.dedup_id === `ov:${dup.uri}`);
      if (e) {
        e.duplicate_of = `layer:${dup.host_layer}`;
        if (!e.omitted_reason) e.omitted_reason = dup.reason;
        e.dedup_action = recallDedup.applied ? 'dropped' : 'marked';
      }
    }
    const contributionRecord = recordContributions(buildContributionRecord({
      workId, chapterId: contributionChapterId, mode,
      requestId: contextEnvelope.requestId, contextId: contextEnvelope.contextId,
      manifest: contextManifest, stats: contextStats, entries, overflow: contextOverflow,
    }));
    if (contributionRecord) {
      log({
        level: 'info', layer: 'ai', kind: 'context_contributions',
        message: `上下文贡献记录：${contributionRecord.layer_count} 层 / ${contributionRecord.length} 字（预算 ${contributionRecord.budget}）`
          + `；来源 ${contributionRecord.entries.length} 条，其中未使用 ${contributionRecord.entries.filter((e) => !e.used).length} 条`,
        context: {
          work_id: workId, chapter_id: contributionChapterId, mode,
          context_id: contextEnvelope.contextId, request_id: contextEnvelope.requestId,
          // 只记结构（来源 id / hash / 长度 / 使用与省略原因），不记正文与 Prompt。
          sources: contributionRecord.entries.map((e) => ({
            source: e.source, id: e.rule_id, hash: e.content_hash ? e.content_hash.slice(0, 12) : '',
            chars: e.chars, used: e.used,
            reason: e.omitted_reason || undefined, dup_of: e.duplicate_of || undefined,
          })),
          over_budget: contributionRecord.over_budget,
        }
      });
    }
  }

  // 题材契约 / 叙事块 / 作者反馈（2026-12-19，additive，契约 §3）：只追加顶层字段，
  // **不进 assembled、不改层预算**；叙事块来自 G4 模块（缺失则空块降级，不影响装配结果）。
  let genreContract = null;
  try { genreContract = resolveWorkContract(work); } catch (_) { genreContract = null; }
  let canonFeedback = [];
  try { canonFeedback = canonStore.recentFeedbackText(workId, 20); } catch (_) { canonFeedback = []; }
  const narrativeBlocks = await buildNarrativeBlocksFor({
    workId,
    chapterId: chapter ? chapter.id : null,
    work,
    contract: genreContract,
    planChapters: contextOpts.chapterPlan?.chapters || contextOpts.planChapters || null,
    // 复用本函数已算好的时态过滤结果：未来章节/未确认内容不得经叙事块泄漏（CR-24）。
    openForeshadows,
    temporalCursor: cursorUsable ? cursor : null,
  });

  return {
    ok: true,
    mode,
    work: { id: work.id, title: work.title, default_chapter_words: Number(work.default_chapter_words) || 2000, total_chapters: Number(work.total_chapters) || 0, story_structure: work.story_structure, narrative_pov: work.narrative_pov, style_positive: work.style_positive || '' },
    chapter: chapter ? { id: chapter.id, title: chapter.title, summary: chapter.summary, position: chapter.position, volume_id: chapter.volume_id, plotline_id: chapter.plotline_id, blueprint, target_words: targetWords } : null,
    prev_chapter: prevChapter ? { id: prevChapter.id, title: prevChapter.title } : null,
    next_chapter: nextChapter ? { id: nextChapter.id, title: nextChapter.title } : null,
    story_memory: storyMemory,
    needs_compression: needsCompression,
    events,
    open_foreshadows: openForeshadows.map((e) => ({ id: e.id, summary: e.summary, chapter_id: e.chapter_id, resolves_event_id: e.resolves_event_id })),
    scene_characters: sceneCharactersShown.map((c) => ({ id: c.id, name: c.name, identity: c.identity, status: c.status, aliases: c.aliases || '', forced: forcedIds.includes(c.id), ...(c.status_source ? { status_source: c.status_source } : {}) })),
    scene_character_ids: sceneIdList,
    world_entries: worldEntries.map((w) => ({ id: w.id, title: w.title, pinned: Number(w.is_pinned) === 1, priority: Number(w.priority ?? 50), keywords: w.keywords, content_preview: String(w.content || '').slice(0, 600) })),
    terms: termEntries.map((t) => ({ id: t.id, title: t.title, category_id: t.category_id, tags: t.tags, content_preview: String(t.content || '').slice(0, 300) })),
    relations: relationsForResponse,
    redlines: redlines.map((r) => ({ kind: r.kind, pattern: r.pattern, note: r.note })),
    style_contract: styleContract,
    semantic_recall: semanticRecall ? {
      enabled: semanticRecall.enabled,
      status: semanticRecall.status,
      // D8-#5：本轮是否构成"期望有召回却没拿到"，以及上下文里插了什么占位说明。
      // 界面可以据此如实提示作者，而不是让缺口只存在于 API 的一个 status 字段里。
      gap: Boolean(recallGap),
      gap_reason: recallGap,
      hits: semanticRecall.hits || [],
      // R04：被来源校验拦下的条目（code + uri + reason）——"为什么这轮没召回它"必须可归因。
      omitted: semanticRecall.omitted || []
    } : { enabled: false, status: 'unknown', gap: false, gap_reason: '', hits: [] },
    library_recall: libraryRecall ? {
      enabled: libraryRecall.enabled,
      status: libraryRecall.status,
      // 被来源校验拦下的条目（code + uri + reason）：为什么这轮没召回资料必须可归因。
      hits: libraryRecall.hits || [],
      omitted: libraryRecall.omitted || [],
      // D4（additive）：资料索引辅助的审计摘要（候选数/扩展词数/耗时/状态）。
      // 候选清单、keywords、summary 一律不在这里返回，更不会进入模型输入。
      index_assist: libraryRecall.index_assist || null
    } : { enabled: false, status: 'unknown', hits: [] },
    assembled,
    // P2 新增（additive，旧消费方不受影响）：
    //   context_manifest  逐层裁剪清单——零损失审计的依据（每层原始长 / 采用长 / 占用 / 被裁字数）
    //   context_overflow  压到下限仍超预算时的显式标记（契约 I1：不静默超限）
    //   context_stats     装配统计（预算 / 实际长度 / 截断层数 / 被裁总字数 / 收缩步数）
    context_manifest: contextManifest,
    context_overflow: contextOverflow,
    context_stats: contextStats,
    // 2026-09-24 新增（additive）：
    //   context_id        内容哈希（同一份上下文永远同一个 id → 可复现、可对照）
    //   context_request_id 这一次调用的身份（"界面上这份上下文是哪次调用发出去的"）
    //   context_integrity PASS / WARNING / FAIL —— 清单与真正发出去的文字是否自洽
    //   context_envelope  身份 + 预算 + selected / trimmed / excluded（清单的信封）
    context_id: contextEnvelope.contextId,
    context_request_id: contextEnvelope.requestId,
    context_integrity: contextIntegrity,
    context_envelope: contextEnvelope,
    // 门控字段（additive）：作品未打开「确定性故事状态」开关时恒为 null，
    // 既有消费方读到的 JSON 与接入前一致（多一个 null 字段，语义无变化）。
    story_state: storyStateMeta,
    // T5（additive）：本次装配的时态游标与来源过滤审计（未启用作品恒为 null）。
    temporal_context: cursorUsable ? {
      enabled: true, engine: 'temporal',
      cursor: {
        work_id: workId, chapter_id: chapter ? chapter.id : null, boundary: cursor.boundary,
        commit_id: cursor.commitId, order_version_id: cursor.orderVersionId, worldline_id: cursor.worldlineId,
        perspective: cursor.perspective, pov_character_id: cursor.povCharacterId,
        index: cursor.index, last_visible_index: cursor.lastVisibleIndex, pending_on_boundary: cursor.pendingOnBoundary,
      },
      scope: { trusted: cursor.trusted, verified_through: cursor.verifiedThrough, validity: cursor.validity, stop: cursor.stop, state_content_hash: cursor.stateContentHash },
      filtered: {
        events_hidden: eventsFiltered.hidden,
        cast_hidden: castSource.hidden,
        cast_duplicates_hidden: Array.isArray(sceneCharactersDeduped) ? sceneCharactersDeduped.length : 0,
        relations_from_temporal: temporalRelations ? temporalRelations.length : 0,
        recall_future_hidden: recallCursorDropped,
      },
      memory_layer: { included: memoryPolicy.included, reason: memoryPolicy.reason, chars: storyMemory.length },
    } : (temporalEnabled ? { enabled: true, ok: false, reason: cursor ? cursor.reason || '' : '游标不可用' } : null),
    // R07：编辑规则层元信息（关闭时为 null，与 story_state 同口径）。R05 贡献记录里另有 layer:edit_rules 条目。
    edit_rules: editRulesMeta,
    // R09：作者意图层元信息（没有数据时为 null，与 story_state/edit_rules 同口径）。
    // conflicts 非空 = 本章/阶段意图可能抵消长期硬约束，界面必须提示作者裁决，而不是自动取舍。
    author_intent: authorIntentMeta,
    // A/C/D/E（additive）：本次装配的检索审计。
    // ⚠️ 两个计数在结构上就是两组字段（集成点③），任何消费方不得把它们合并成一个「调用次数」：
    //   retrieval_stats.library_recall.searches = 真实资料召回次数
    //   retrieval_stats.index_queries.total    = 索引查询次数（含资料索引与资产索引）
    // retrieval_plan 只记录计划摘要与匹配统计；它不是新的上下文层，不参与 assembled。
    retrieval_stats: finalizeRetrievalStats(retrievalAcc),
    retrieval_plan: retrievalPlanMeta,
    // 2026-12-19（additive，契约 §3）：题材契约 / 叙事块 / 作者反馈。
    // 题材边界只能由作者设置；这三块只读附加，消费方（OCB 引擎 / 手动链路）用于提示词。
    genre_contract: genreContract,
    narrative_blocks: narrativeBlocks,
    canon_feedback: canonFeedback
  };
}

// 🐞 运行追踪：创作内核的上下文装配是最重的一段（分层预算 + 语义召回 + 缓存），单列节点。
buildNovelContext = traceFn('buildNovelContext（创作上下文装配）', buildNovelContext, { kind: 'fn', slowMs: 500 });

// 记忆增量更新辅助：在“已有摘要”基础上合并一段“本批次进展”，返回新的摘要文本。
// 只负责文本拼接约定，真正的语义压缩由模型完成；本函数供插件生成可写入的 summary。
function mergeMemoryDraft(prevSummary, deltaEventsText) {
  const base = (prevSummary || '').trim();
  const delta = (deltaEventsText || '').trim();
  if (!delta) return base;
  if (!base) return delta;
  // 新事件置顶、旧摘要压缩保留——模型侧负责进一步精简，这里只做安全合并。
  return `${delta}\n\n【此前进度】${base}`;
}

// ---------- 章节审稿（审稿→确认清单→修稿→差异合并） ----------
/**
 * @param {object} report 结构化审稿报告
 * @param {{ rawText?: string, status?: string }} [extra]
 *   rawText：AI 返回的无法解析的原文。宁可存原文也不丢 —— 一轮审稿要等好几分钟，
 *   因为 JSON 里多一个引号就整份丢弃，是 2026-09-14 真实事故的根因。
 */
/**
 * 修稿选择记录（E03）：写入"这一次修稿的输入快照"。
 * 与 chapter_reviews.checklist_json 的区别：那边是**当前勾选状态**（会被覆盖），
 * 这边是**每次发起修稿的选择**，用于复核与"补丁越权"判定。
 */
function saveRevisionSelection(workId, chapterId, payload = {}) {
  const ids = Array.isArray(payload.selectedIssueIds) ? payload.selectedIssueIds.map((x) => String(x)) : [];
  const closureJson = payload.closure && typeof payload.closure === 'object'
    ? JSON.stringify(payload.closure).slice(0, MAX_CLOSURE_JSON) : '';
  const info = prepare(`
    INSERT INTO revision_selections
      (work_id, chapter_id, review_id, snapshot_id, base_hash, selection_hash, plan_hash, selected_issue_ids_json, source, closure_json, review_hash, evidence_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(workId) || 0, Number(chapterId) || 0,
    Number(payload.reviewId) || null,
    asString(payload.snapshotId, '').slice(0, 200),
    asString(payload.baseHash, '').slice(0, 200),
    asString(payload.selectionHash, '').slice(0, 200),
    asString(payload.planHash, '').slice(0, 200),
    JSON.stringify(ids).slice(0, 20000),
    asString(payload.source, 'ui').slice(0, 40),
    closureJson,
    asString(payload.reviewHash, '').slice(0, 200),
    asString(payload.evidenceStatus, '').slice(0, 40),
  );
  // 每章只保留最近 20 次选择记录（与审稿保留 10 份同一思路：可复核，但不成垃圾场）。
  prepare(`
    DELETE FROM revision_selections WHERE chapter_id = ? AND id NOT IN (
      SELECT id FROM revision_selections WHERE chapter_id = ? ORDER BY id DESC LIMIT 20
    )
  `).run(Number(chapterId) || 0, Number(chapterId) || 0);
  return Number(info.lastInsertRowid) || 0;
}

function latestRevisionSelection(chapterId) {
  const row = prepare('SELECT * FROM revision_selections WHERE chapter_id = ? ORDER BY id DESC LIMIT 1').get(Number(chapterId) || 0);
  if (!row) return null;
  let ids = [];
  try { const parsed = JSON.parse(row.selected_issue_ids_json || '[]'); ids = Array.isArray(parsed) ? parsed.map((x) => String(x)) : []; } catch (_) { ids = []; }
  const closure = parseClosureJson(row.closure_json);
  return {
    id: row.id, work_id: row.work_id, chapter_id: row.chapter_id, review_id: row.review_id || null,
    snapshot_id: row.snapshot_id || '', base_hash: row.base_hash || '',
    selection_hash: row.selection_hash || '', plan_hash: row.plan_hash || '',
    selected_issue_ids: ids, source: row.source || '', created_at: row.created_at || '',
    closure,
    review_hash: row.review_hash || '',
    evidence_status: row.evidence_status || '',
  };
}

/**
 * 回执解析：只接受对象；坏 JSON 如实返回 null（不抛错、也不假装"没有回执"是"已通过"）。
 * 为什么单独抽出来：`latestRevisionSelection` 与状态接口都要读它，两处各写一遍必然漂移。
 */
function parseClosureJson(raw) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_) { return null; }
}

/**
 * 修稿闭环回执（v1.2.1 P0-7）：只把 closure 摘要**附加到本章最近一次选择记录**。
 *
 * 边界（刻意写死）：
 *   · 不改勾选集合、不改章节正文、不新增选择记录 —— 回执是"这一轮修稿的事实"，不是新授权；
 *   · 没有选择记录时如实 404：回执不能凭空创建一次修稿；
 *   · 只更新最新一行，历史记录保持原样（可复核、不被覆盖）。
 */
function saveRevisionClosureReceipt(workId, chapterId, closureJson) {
  const row = prepare('SELECT id, work_id FROM revision_selections WHERE chapter_id = ? ORDER BY id DESC LIMIT 1')
    .get(Number(chapterId) || 0);
  if (!row) return null;
  if (Number(workId) && Number(workId) !== Number(row.work_id)) return null;
  prepare('UPDATE revision_selections SET closure_json = ? WHERE id = ?')
    .run(String(closureJson || '').slice(0, MAX_CLOSURE_JSON), row.id);
  return { id: row.id, work_id: row.work_id };
}

function saveReview(workId, chapterId, report, extra = {}) {
  const payload = report && typeof report === 'object' ? { ...report } : {};
  const rawText = asString(extra.rawText, '').slice(0, 200000);
  if (rawText && !asString(payload.raw_text, '')) payload.raw_text = rawText;
  const status = ['parsed', 'raw'].includes(extra.status) ? extra.status : (rawText ? 'raw' : 'parsed');
  const json = JSON.stringify(payload);
  const info = prepare(`
    INSERT INTO chapter_reviews (work_id, chapter_id, report_json, checklist_json, status)
    VALUES (?, ?, ?, '{}', ?)
  `).run(workId, chapterId, json, status);
  const reviewId = Number(info.lastInsertRowid);
  // 归一化视图与原始 payload **分列保存**：原始输出是审计证据，永不被覆盖；
  // 归一化结果带稳定 issue 身份，供勾选/修稿/终验使用。LEGACY-<review_id>-<n> 需要真实 id，
  // 所以必须"先插入拿 id，再回写归一化列"（同一连接、同一事务语义内）。
  const normalized = normalizeStoredReviewReport(payload, reviewId);
  try {
    prepare(`UPDATE chapter_reviews
      SET normalized_report_json = ?, normalization_version = ?, normalization_warnings_json = ?,
          schema_version = ?, review_hash = ?
      WHERE id = ?`).run(
      JSON.stringify(normalized).slice(0, 400000),
      Number(normalized.normalization_version) || 0,
      JSON.stringify(normalized.normalization_warnings || []).slice(0, 20000),
      String(normalized.schema_version || ''),
      String(normalized.review_hash || ''),
      reviewId,
    );
  } catch (e) {
    // 回写失败不丢弃审稿：报告本身仍在 report_json 里，读取时会惰性重新归一化。
    log({ level: 'warn', layer: 'server', kind: 'review_normalize_write_failed', message: `审稿归一化视图回写失败（读取时将重算）：${e.message}` });
  }
  // 每个章节只保留最近 10 份审稿
  prepare(`
    DELETE FROM chapter_reviews WHERE chapter_id = ? AND id NOT IN (
      SELECT id FROM chapter_reviews WHERE chapter_id = ? ORDER BY id DESC LIMIT 10
    )
  `).run(chapterId, chapterId);
  // v1.2.2 P1-3：审稿 deferred 里的"疑似伏笔"自动登记为**待确认候选**（不写事件账本）。
  // 失败不阻断审稿落库：登记是"别忘"的辅助，报告本身才是作者要看的产物。
  try { autoRegisterForeshadowProposals(workId, chapterId, normalized); } catch (_) { /* 不阻断审稿 */ }
  return reviewId;
}

/**
 * 把审稿 deferred 中的疑似伏笔登记成 pending 提案（作者确认后才成为事件）。
 * 幂等：同 work + 同归一化摘要只登记一次（同时对照既有事件与既有提案）。
 */
function autoRegisterForeshadowProposals(workId, chapterId, report) {
  if (String(process.env.NOVELSTUDIO_FORESHADOW_AUTOREGISTER || '1') === '0') return { created: 0, disabled: true };
  const deferred = Array.isArray(report && report.deferred) ? report.deferred : [];
  if (!deferred.length) return { created: 0 };
  const existingKeys = prepare('SELECT dedup_key FROM story_event_proposals WHERE work_id = ?').all(workId)
    .map((r) => String(r.dedup_key || ''));
  const existingSummaries = prepare("SELECT summary FROM story_events WHERE work_id = ? AND kind = 'foreshadow'").all(workId)
    .map((r) => normalizeForeshadowSummary(r.summary));
  const plan = planAutoRegistrations({ workId, chapterId, deferred, existingKeys, existingSummaries });
  if (!plan.candidates.length) return { created: 0, skipped: plan.skipped };
  const insert = prepare(`INSERT INTO story_event_proposals
    (work_id, chapter_id, kind, summary, payload, foreshadow_status, dedup_key, note, status)
    VALUES (?, ?, 'foreshadow', ?, '{}', 'open', ?, ?, 'pending')`);
  let created = 0;
  for (const candidate of plan.candidates) {
    insert.run(workId, chapterId, candidate.summary, candidate.dedup_key, candidate.note);
    created += 1;
  }
  return { created, skipped: plan.skipped };
}

// 审稿报告解析（服务端侧）：严格 JSON 失败时逐字段抢救。
// 必须与前端 extractReviewFromText 同源同义：一轮审稿要跑几分钟，模型返回的 JSON
// 里只要多一个引号，严格解析就会失败、整份报告作废（2026-09-14 真实事故）。
function salvageJSONString(src, key) {
  const at = String(src).indexOf(`"${key}"`);
  if (at < 0) return '';
  let i = src.indexOf(':', at) + 1;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (src[i] !== '"') return '';
  i += 1;
  let out = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1];
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
      i += 2;
      continue;
    }
    if (c === '"') {
      const rest = src.slice(i + 1).replace(/^[\s,]+/, '');
      if (rest.startsWith('}') || rest.startsWith(']') || /^"[A-Za-z_]+"\s*:/.test(rest)) break;
      if (src[i + 1] === '"') { i += 1; continue; }
      out += c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out.trim().replace(/["']+$/, '');
}

function salvageJSONList(src, key) {
  const at = String(src).indexOf(`"${key}"`);
  if (at < 0) return [];
  const open = src.indexOf('[', at);
  if (open < 0) return [];
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '[') depth += 1;
    else if (src[i] === ']') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  const body = src.slice(open + 1, end < 0 ? src.length : end);
  const out = [];
  let cursor = 0;
  for (;;) {
    const t = body.indexOf('"text"', cursor);
    if (t < 0) break;
    const val = salvageJSONString(body.slice(Math.max(0, t - 1)), 'text');
    if (val && !out.includes(val)) out.push(val);
    cursor = t + 6;
  }
  return out;
}

/** 把 AI 的审稿输出变成 { summary, issues, strengths }；救不回来时返回 null。 */
function parseReviewText(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const slice = s.slice(start, end + 1);
    let obj = null;
    try { obj = JSON.parse(slice); } catch (_) {
      try { obj = JSON.parse(slice.replace(/"\s*,\s*"/g, '","').replace(/"\s*,\s*([}\]])/g, '"$1')); } catch (_) { obj = null; }
    }
    if (obj && (asString(obj.summary, '').trim() || Array.isArray(obj.issues))) {
      // ⚠️ 2026-10-21：旧实现在这里把 issues 拍平成字符串（丢掉了 issue.id），
      //   与前端 parseReviewText 同一个断链。服务端回填路径现在也产出 review.v3。
      return ReviewContract.normalizeReviewReport(obj, { stage: 'strict' });
    }
  }
  const body = start >= 0 ? s.slice(start) : s;
  const salvaged = {
    summary: salvageJSONString(body, 'summary'),
    issues: salvageJSONList(body, 'issues'),
    strengths: salvageJSONList(body, 'strengths'),
    deferred: salvageJSONList(body, 'deferred'),
  };
  return (salvaged.summary || salvaged.issues.length)
    ? ReviewContract.normalizeReviewReport(salvaged, { stage: 'salvaged' })
    : null;
}

/**
 * 把任意来源的审稿报告收敛到**可存储的**结构。
 *
 * 三个来源必须都走这里，否则身份链会在不同入口处分叉：
 *   ① 前端 PUT /novel/review 提交的 report（可能已是 review.v3）；
 *   ② 长任务回填路径 `parseReviewText()` 的产出（review.v3）；
 *   ③ 数据库里的**存量** report_json（无 schema_version / 只有字符串 issues）。
 * 对 ③ 只做惰性迁移：原始 payload 一个字节都不覆盖，归一化结果写入 normalized_report_json。
 */
function normalizeStoredReviewReport(report, reviewId) {
  // 判据只有一份：实现在 public/review-contract.js（UMD），这里只是按服务端调用习惯转一次。
  return ReviewContract.normalizeStoredReviewReport(report, reviewId);
}

function getLatestReview(chapterId) {  const row = prepare('SELECT * FROM chapter_reviews WHERE chapter_id = ? ORDER BY id DESC LIMIT 1').get(chapterId);
  if (!row) return null;
  let rawReport = {}; let checklist = {};
  try { rawReport = JSON.parse(row.report_json || '{}'); } catch (_) {}
  try { checklist = JSON.parse(row.checklist_json || '{}'); } catch (_) {}
  // §1.3.7 惰性归一化：读旧报告时生成 review.v3（或 review.legacy），**不覆盖 report_json**。
  // 首次读取把归一化视图补写进 normalized_report_json，之后直接复用（避免每次读取都重算 hash）。
  let report = null;
  try { report = JSON.parse(row.normalized_report_json || 'null'); } catch (_) { report = null; }
  if (!report || typeof report !== 'object' || !report.schema_version) {
    report = normalizeStoredReviewReport(rawReport, row.id);
    try {
      prepare(`UPDATE chapter_reviews
        SET normalized_report_json = ?, normalization_version = ?, normalization_warnings_json = ?,
            schema_version = ?, review_hash = ?
        WHERE id = ?`).run(
        JSON.stringify(report).slice(0, 400000),
        Number(report.normalization_version) || 0,
        JSON.stringify(report.normalization_warnings || []).slice(0, 20000),
        String(report.schema_version || ''),
        String(report.review_hash || ''),
        row.id,
      );
    } catch (_) { /* 回写失败不阻断读取：内存里的归一化结果仍可用 */ }
  }
  // raw_text 属于原始 payload（归一化报告可能不带它），界面回看要用。
  if (!report.raw_text && rawReport.raw_text) report.raw_text = rawReport.raw_text;
  if (!report.base_text && rawReport.base_text) report.base_text = rawReport.base_text;
  // 2026-10-23：归一化视图只保 `base_hash`，指纹的其余字段在 raw payload 里。
  // 不回填就会在第二次读取时丢掉 `base_sha256/alg/source`，让"底本身份"看起来只有半套。
  for (const k of ['base_hash', 'base_hash_alg', 'base_sha256', 'base_hash_source', 'base_hash_computed']) {
    if (!report[k] && rawReport[k]) report[k] = rawReport[k];
  }
  return {
    id: row.id, chapter_id: row.chapter_id, report, checklist, status: row.status,
    created_at: row.created_at, dismissed: Number(row.dismissed) || 0,
    schema_version: report.schema_version || '', review_hash: report.review_hash || '',
  };
}

/**
 * 审稿记录 → 界面要的形状（GET /novel/review 与关闭动作共用一份）。
 * 为什么抽出来：两处各写一份必然漂移，而漂移的后果是"关闭后界面拿到的形状和平时不一样"。
 */
function reviewForClient(review) {
  if (!review) return null;
  const report = review.report || {};
  return {
    ...review,
    // 让界面不必自己判断可信度：解析成功与否、能否直接走「按清单修稿」。
    parsed: !!(asString(report.summary, '').trim() || asArray(report.issues).length),
    issue_count: asArray(report.issues).length,
    strength_count: asArray(report.strengths).length,
    // 待后续核验的疑点（疑似伏笔/未知设定）：只计数、不进"问题"这类必答项。
    deferred_count: asArray(report.deferred).length,
    // 原文可能高达 200KB，回看列表不需要全量——只带预览，完整原文仍在库里可查。
    raw_text: asString(report.raw_text, '').slice(0, 20000),
    // review.v3 身份链：界面据此决定"能不能进入按清单修稿"、显示哪条缺证据。
    schema_version: asString(report.schema_version, ''),
    evidence_status: asString(report.evidence_status, ''),
    integrity: report.integrity && typeof report.integrity === 'object' ? report.integrity : null,
    review_hash: asString(report.review_hash, ''),
    link_mode: asString(report.link_mode, ''),
    // 2026-10-23：底本指纹。老报告没存 hash 时**只在回包里派生**（state=derived），
    // 不重写历史行；缺底本时如实 state=missing，界面不得把它读成"与当前正文一致"。
    ...derivedBaseHash(report),
  };
}

/**
 * 作者「关闭」上次审稿那条提示（2026-10-04）：只标记 dismissed，不删除审稿记录、不改正文。
 *
 * 与草稿/任务两处关闭同一取向：这个动作是关于**提示**的，不是关于内容的。
 * 删除报告是不可逆的，而误点"关闭"应当是便宜的；报告留在 chapter_reviews 里，
 * GET /novel/review 照常返回（带 dismissed=1），只有恢复条那一条不再显示。
 *
 * 只关"当前这一份"：传 review_id 时只关它，不传则关该章最新那一份（幂等，返回改动行数）。
 */
function dismissReview(chapterId, reviewId = 0) {
  const cid = Number(chapterId) || 0;
  if (!cid) return 0;
  const rid = Number(reviewId) || 0;
  const info = rid
    ? prepare(`UPDATE chapter_reviews SET dismissed = 1 WHERE chapter_id = ? AND dismissed = 0 AND id = ?`).run(cid, rid)
    : prepare(`
        UPDATE chapter_reviews SET dismissed = 1
        WHERE chapter_id = ? AND dismissed = 0 AND id = (
          SELECT id FROM chapter_reviews WHERE chapter_id = ? ORDER BY id DESC LIMIT 1
        )
      `).run(cid, cid);
  return Number(info.changes) || 0;
}

function setReviewChecklist(reviewId, checklist) {
  const row = prepare('SELECT * FROM chapter_reviews WHERE id = ?').get(reviewId);
  if (!row) return null;
  const json = JSON.stringify(checklist && typeof checklist === 'object' ? checklist : {});
  prepare('UPDATE chapter_reviews SET checklist_json = ?, status = ? WHERE id = ?').run(json, 'confirmed', reviewId);
  return Number(reviewId);
}

// ---------- 导入：TXT/Markdown/EPUB → 新建作品自动拆章 ----------
const CHAPTER_HEAD_RE = /^\s*(?:第\s*[0-9一二三四五六七八九十百千零两]+\s*[章回节卷部集]|(?:Chapter|CHAPTER)\s+\d+|序章|楔子|尾声|终章|番外)(?:[：:、\s]+.*)?$/;
// 普通 Markdown 的章级标题：不含「卷/部/集」，避免把自产格式的卷头误认成章题。
const GENERIC_MD_CHAPTER_HEAD_RE = /^\s*(?:第\s*[0-9一二三四五六七八九十百千零两]+\s*[章回节]|(?:Chapter|CHAPTER)\s+\d+|序章|楔子|尾声|终章|番外)(?:[：:、\s]+.*)?$/;
const MD_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/;
const MD_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TXT_VOLUME_LINE_RE = /^【卷】.*$/;
const TXT_CHAPTER_LINE_RE = /^【([^【】]+)】\s*$/;
const TXT_SUMMARY_LINE_RE = /^（摘要：[\s\S]*）\s*$/;

function mdHeadingOf(line) {
  const m = MD_HEADING_RE.exec(line);
  if (!m) return null;
  const text = m[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level: m[1].length, text };
}

// 代码块内的 `#`/`##` 是正文，不是标题（普通 Markdown 与自产格式共用）。
function scanMarkdownFences(lines) {
  const inFence = new Array(lines.length).fill(false);
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const m = MD_FENCE_RE.exec(lines[i]);
    if (!fence) {
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        fence = { ch: m[1][0], len: m[1].length };
        inFence[i] = true;
      }
      continue;
    }
    inFence[i] = true;
    if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === '') fence = null;
  }
  return inFence;
}

// 自产整书 TXT：书名行、可选「简介：」、`【卷】卷名`、`【章题】`、可选「（摘要：…）」。
function parseOwnTxtDocument(lines) {
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first < 0) return null;
  const title = lines[first].trim();
  if (TXT_VOLUME_LINE_RE.test(title) || TXT_CHAPTER_LINE_RE.test(title)) return null;
  let firstBracket = -1;
  let inDesc = false;
  let sawChapterBracket = false;
  for (let i = first + 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t) continue;
    if (TXT_VOLUME_LINE_RE.test(t)) { if (firstBracket < 0) firstBracket = i; continue; }
    const cm = TXT_CHAPTER_LINE_RE.exec(t);
    if (cm) {
      if (firstBracket < 0) firstBracket = i;
      if (cm[1].trim() !== '卷') sawChapterBracket = true;
      continue;
    }
    if (firstBracket >= 0) continue;
    if (/^简介：/.test(t)) { inDesc = true; continue; }
    if (inDesc) continue;
    return null; // 第一个结构行之前出现普通正文/旧式章头 → 不是自产 TXT 格式
  }
  if (!sawChapterBracket) return null;
  const chapters = [];
  let cur = null;
  let expectSummary = false;
  for (let i = first + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const t = line.trim();
    if (TXT_VOLUME_LINE_RE.test(t)) continue;
    const cm = TXT_CHAPTER_LINE_RE.exec(t);
    if (cm) {
      if (cm[1].trim() === '卷') continue;
      cur = { title: cm[1].trim(), lines: [] };
      chapters.push(cur);
      expectSummary = true;
      continue;
    }
    if (!cur) continue;
    if (expectSummary && !t) continue;
    if (expectSummary) {
      if (TXT_SUMMARY_LINE_RE.test(t)) { expectSummary = false; continue; }
      expectSummary = false;
    }
    cur.lines.push(line);
  }
  if (!chapters.length) return null;
  return { title, chapters: chapters.map((c) => ({ title: c.title, content: c.lines.join('\n').trim() })) };
}

// 自产整书 Markdown：`# 书名` + 可选 `## 卷名` + `### 章题` + 可选 `> 摘要`。
// 与普通 Markdown（## 可能是章题、### 是章内小节）区分：## 下面直接是 ### 而不是正文。
function looksLikeOwnMarkdown(lines, inFence, headings) {
  const firstNonEmpty = lines.findIndex((l) => l.trim() !== '');
  if (firstNonEmpty < 0) return false;
  const lead = headings.find((h) => h.i === firstNonEmpty);
  if (!lead || lead.level !== 1) return false;
  const rest = headings.filter((h) => h.i !== firstNonEmpty);
  if (rest.some((h) => h.level === 1)) return false;
  if (!rest.some((h) => h.level === 3)) return false;
  const h2 = rest.filter((h) => h.level === 2);
  if (h2.some((h) => GENERIC_MD_CHAPTER_HEAD_RE.test(h.text))) return false;
  const headingAt = new Map(headings.map((h) => [h.i, h]));
  for (const vol of h2) {
    let next = vol.i + 1;
    while (next < lines.length && !lines[next].trim()) next += 1;
    const nextHead = headingAt.get(next);
    if (!nextHead || nextHead.level < 3) return false;
  }
  return true;
}

function parseOwnMarkdownDocument(lines, inFence, headings) {
  const firstNonEmpty = lines.findIndex((l) => l.trim() !== '');
  const title = headings.find((h) => h.i === firstNonEmpty)?.text || '';
  const headingAt = new Map(headings.map((h) => [h.i, h]));
  const chapters = [];
  let cur = null;
  let expectSummary = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (i === firstNonEmpty) continue;
    if (inFence[i]) { if (cur) cur.lines.push(lines[i]); continue; }
    const h = headingAt.get(i);
    if (h) {
      if (h.level === 1) continue;
      if (h.level === 2) { cur = null; continue; }
      if (h.level === 3) {
        cur = { title: h.text, lines: [] };
        chapters.push(cur);
        expectSummary = true;
        continue;
      }
      if (cur) cur.lines.push(lines[i]);
      continue;
    }
    if (!cur) continue;
    if (expectSummary && !lines[i].trim()) continue;
    if (expectSummary) {
      if (/^>\s?/.test(lines[i])) { expectSummary = false; continue; }
      expectSummary = false;
    }
    cur.lines.push(lines[i]);
  }
  return { title, chapters: chapters.map((c) => ({ title: c.title, content: c.lines.join('\n').trim() })) };
}

function parseGenericMarkdownDocument(lines, inFence) {
  const headingAt = new Map();
  const heads = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const h = mdHeadingOf(lines[i]);
    if (!h) continue;
    headingAt.set(i, h);
    if (h.level <= 2) heads.push({ i, ...h });
  }
  if (!heads.length) return null;
  const firstNonEmpty = lines.findIndex((l) => l.trim() !== '');
  const lvl1 = heads.filter((h) => h.level === 1);
  const lvl2 = heads.filter((h) => h.level === 2);
  const leadTitle = heads[0].level === 1 && heads[0].i === firstNonEmpty;
  let chapterLevels;
  let title = '';
  if (leadTitle && lvl1.length === 1 && lvl2.length > 0 && !GENERIC_MD_CHAPTER_HEAD_RE.test(heads[0].text)) {
    // 单个开头 `#` 是书名（不是章回标记），`##` 是章题（`###` 及更深留在正文）。
    title = heads[0].text;
    chapterLevels = new Set([2]);
  } else if (lvl1.length > 0 && lvl2.length === 0) {
    chapterLevels = new Set([1]);
  } else {
    // 多个 `#` 或 `#` 与 `##` 混用：都按章题处理（代表样本 `# 第一章` / `## 第二章`）。
    chapterLevels = new Set([1, 2]);
  }
  const titleIdx = title ? heads[0].i : -1;
  const chapters = [];
  let cur = null;
  const preamble = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i === titleIdx) continue;
    const h = headingAt.get(i);
    if (h && h.level <= 2 && chapterLevels.has(h.level)) {
      cur = { title: h.text, lines: [] };
      chapters.push(cur);
      continue;
    }
    if (cur) cur.lines.push(lines[i]);
    else preamble.push(lines[i]);
  }
  if (!chapters.length) return null;
  const pre = preamble.join('\n').trim();
  if (pre) chapters[0].lines.unshift(pre);
  return { title, chapters: chapters.map((c) => ({ title: c.title, content: c.lines.join('\n').trim() })) };
}

function parseLegacyTextDocument(lines) {
  const chapters = [];
  let current = null;
  const preamble = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= 60 && CHAPTER_HEAD_RE.test(trimmed)) {
      if (current) chapters.push(current);
      current = { title: trimmed, lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) chapters.push(current);
  const pre = preamble.join('\n').trim();
  if (pre) {
    if (chapters.length) chapters[0].lines.unshift(pre);
    else return [{ title: '第一章', content: pre }];
  }
  return chapters.map((c) => ({ title: c.title, content: c.lines.join('\n').trim() })).filter((c) => c.content || c.title);
}

function parseTextDocument(text) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const ownTxt = parseOwnTxtDocument(lines);
  if (ownTxt) return ownTxt;
  const inFence = scanMarkdownFences(lines);
  const headings = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const h = mdHeadingOf(lines[i]);
    if (h) headings.push({ i, ...h });
  }
  if (headings.length) {
    if (looksLikeOwnMarkdown(lines, inFence, headings)) {
      const parsed = parseOwnMarkdownDocument(lines, inFence, headings);
      if (parsed.chapters.length) return parsed;
    }
    const generic = parseGenericMarkdownDocument(lines, inFence);
    if (generic && generic.chapters.length) return generic;
  }
  return { title: '', chapters: parseLegacyTextDocument(lines) };
}

function splitTextIntoCapters(text) {
  return parseTextDocument(text).chapters;
}

// 🐞 运行追踪：导入拆章（大文件、正则密集）单独成节点。
splitTextIntoCapters = traceFn('splitTextIntoCapters（导入拆章）', splitTextIntoCapters, { kind: 'fn', slowMs: 300 });

// 纯文本 → 编辑器 HTML（段落 <p>）。
function textToHtml(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`)
    .join('');
}

// EPUB → { title, chapters: [{title, content}] }（零依赖 zip 读取）。
// 单遍解码：`&amp;lt;` 只还原成字面 `&lt;`，不会二次解码成 `<`（重复导入导出不增加转义层次）。
function xmlDecode(s = '') {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return String(s).replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (m, hex, dec, name) => {
    if (hex) { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return m; } }
    if (dec) { try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return m; } }
    return Object.prototype.hasOwnProperty.call(named, name) ? named[name] : m;
  });
}

// 媒体类型为 XHTML/HTML/SVG 的 spine 项才算正文章节；
// NCX、EPUB3 导航文档（properties="nav"）和图片/样式等非正文资源按 EPUB 规则跳过。
function isEpubBodyItem(item) {
  const href = String(item?.href || '').split('#')[0].split('?')[0];
  const ext = (href.match(/\.([a-zA-Z0-9]+)$/)?.[1] || '').toLowerCase();
  const mt = String(item?.mediaType || '').split(';')[0].trim().toLowerCase();
  if (item?.properties?.has('nav')) return false;
  if (!mt) return ['xhtml', 'html', 'htm', 'svg'].includes(ext);
  return mt === 'application/xhtml+xml' || mt === 'text/html' || mt === 'image/svg+xml';
}

function extractEpubChapter(html, index) {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  // 排除 head（其中的 <title> 不是正文）；没有 <body> 时退回去掉 head 的文档其余部分。
  let bodyHtml = bodyMatch ? bodyMatch[1] : String(html).replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i, '');
  const cleanTitle = (inner) => xmlDecode(String(inner).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  // 仅当标题节点位于正文最前面时，才确认它是章题并从正文剥离（避免把章内小标题当章题删掉）。
  const lead = /^\s*<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(bodyHtml);
  let title = '';
  if (lead) {
    title = cleanTitle(lead[2]);
    bodyHtml = bodyHtml.slice(0, lead.index) + bodyHtml.slice(lead.index + lead[0].length);
  } else {
    const any = /<h([12])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(bodyHtml);
    if (any) title = cleanTitle(any[2]);
  }
  const content = htmlToPlain(bodyHtml).trim();
  return { title: title || `第 ${index} 节`, content };
}

function parseEpub(buffer) {
  const entries = readZip(buffer);
  const rawContainer = entries.get('META-INF/container.xml');
  if (!rawContainer) throw new Error('EPUB 缺少 META-INF/container.xml');
  // R12：EPUB 内部按严格 UTF-8 解码（非法编码安全失败，不猜编码）；路径一律解析后再判越界。
  const containerText = ImportGuard.decodeTextStrict(rawContainer, { label: 'EPUB container.xml', maxChars: 64 * 1024 });
  const rootPath = ImportGuard.resolveArchivePath('', xmlDecode(containerText.match(/full-path=["']([^"']+)["']/)?.[1] || '').trim(), { label: 'EPUB opf 路径' });
  if (!rootPath) throw new Error('EPUB 无法定位 opf 文件');
  const rawOpf = entries.get(rootPath);
  if (!rawOpf) throw new Error('EPUB 缺少 opf 文件');
  const opf = ImportGuard.decodeTextStrict(rawOpf, { label: 'EPUB opf', maxChars: ImportGuard.IMPORT_LIMITS.max_document_chars });
  const rawTitle = opf.match(/<(?:[\w.-]+:)?dc:title\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?dc:title\s*>/i)?.[1] ?? '';
  const title = xmlDecode(rawTitle.replace(/<[^>]*>/g, '')).trim() || '导入的 EPUB';
  // 兼容命名空间（<opf:item>）与属性任意顺序：分别捕获 id/href/idref 再组装。
  const attrOf = (tag, name) => tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1];
  const manifest = new Map();
  for (const m of opf.matchAll(/<[\w:.-]*\bitem\b[^>]*\/?>/gi)) {
    const id = attrOf(m[0], 'id');
    const href = attrOf(m[0], 'href');
    if (!id || !href) continue;
    manifest.set(id, {
      href: xmlDecode(href),
      mediaType: attrOf(m[0], 'media-type') || '',
      properties: new Set(String(attrOf(m[0], 'properties') || '').split(/\s+/).filter(Boolean)),
    });
  }
  const spine = [];
  for (const m of opf.matchAll(/<[\w:.-]*\bitemref\b[^>]*\/?>/gi)) {
    const idref = attrOf(m[0], 'idref');
    if (!idref) throw new Error('EPUB spine itemref 缺少 idref');
    const item = manifest.get(idref);
    if (!item) throw new Error(`EPUB spine 的 idref 无法解析：${idref}`);
    spine.push({ item, linear: !/^\s*no\s*$/i.test(attrOf(m[0], 'linear') || '') });
  }
  if (!spine.length) throw new Error('EPUB spine 为空');
  const opfDir = rootPath.includes('/') ? rootPath.slice(0, rootPath.lastIndexOf('/') + 1) : '';
  const chapters = [];
  for (const { item, linear } of spine) {
    if (!isEpubBodyItem(item)) continue; // 非正文资源（导航/NCX/封面图等）
    let rel = item.href;
    try { rel = decodeURIComponent(rel); } catch (_) { /* 保留原样 */ }
    const full = ImportGuard.resolveArchivePath(opfDir, rel, { label: 'EPUB 正文路径' });
    const rawHtml = entries.get(full);
    // 线性阅读顺序里的正文文件缺失 → 必须失败（不能静默漏章后仍报告导入成功）。
    if (!rawHtml) throw new Error(`EPUB 缺失正文文件：${full}（spine 顺序第 ${chapters.length + 1} 节）`);
    if (!linear) continue; // linear="no" 是阅读系统可跳过的附加资源，不进入主线章序
    const html = ImportGuard.decodeTextStrict(rawHtml, { label: `EPUB 正文（${full}）`, maxChars: ImportGuard.IMPORT_LIMITS.max_document_chars });
    const ch = extractEpubChapter(html, chapters.length + 1);
    if (!ch.content) continue;
    chapters.push(ch);
  }
  if (!chapters.length) throw new Error('EPUB 未解析出任何章节内容');
  return { title, chapters };
}

function importWorkFromChapters(title, chapters, description = '') {
  db.exec('BEGIN');
  try {
    const workId = insertRow('works', { title: title.trim() || '导入的作品', description });
    chapters.forEach((ch, i) => {
      const html = textToHtml(ch.content);
      const chapterId = insertRow('chapters', {
        work_id: workId,
        title: String(ch.title || `第 ${i + 1} 章`).slice(0, 80),
        summary: '',
        content: html,
        position: i
      });
      // T2（W6）：导入的每一章都记录不可变修订（origin=import），供状态引擎按章重建。
      afterTemporalContentSave(workId, chapterId, html, 'import');
    });
    db.exec('COMMIT');
    return workId;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------- 导出：整书 TXT / 整书 Markdown / 单章 TXT ----------
// 整书按唯一阅读顺序（listOrder：卷 position,id → 卷内根章 position,id → 未分卷根章 → 场景子树）投影；
// 卷头按卷 ID 边界输出（同名不同卷各一次）。单章导出仍走 buildChapterExport，不经过这里。
function buildWorkExport(workId, fmt) {
  const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
  if (!work) return null;
  const volumes = prepare('SELECT * FROM volumes WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  const chapters = prepare('SELECT * FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
  const volumeById = new Map(volumes.map((v) => [Number(v.id), v]));
  const chapterById = new Map(chapters.map((c) => [Number(c.id), c]));
  const order = StoryState.Temporal.listOrder(workId);
  const orderedIds = [];
  const seenIds = new Set();
  const pushId = (chapterId) => {
    const id = Number(chapterId);
    if (seenIds.has(id) || !chapterById.has(id)) return;
    seenIds.add(id);
    orderedIds.push(id);
  };
  for (const rootId of order.chapters) {
    pushId(rootId);
    for (const sceneId of (order.scenes[String(rootId)] || [])) pushId(sceneId);
  }
  for (const c of chapters) pushId(c.id); // 异常残留（不可达根/坏环）兜底：每章仍只出现一次
  const volumeIdOf = (chapter, depth = 0) => {
    if (!chapter || depth > 64) return null;
    const own = chapter.volume_id === null || chapter.volume_id === undefined ? null : Number(chapter.volume_id);
    if (own !== null && volumeById.has(own)) return own;
    const pid = chapter.parent_id === null || chapter.parent_id === undefined ? null : Number(chapter.parent_id);
    if (pid === null) return null;
    return volumeIdOf(chapterById.get(pid), depth + 1);
  };
  const lines = [];
  if (fmt === 'md') {
    lines.push(`# ${work.title}`, '');
    if (work.description) lines.push(`> ${work.description}`, '');
    let lastVolId = null;
    for (const id of orderedIds) {
      const c = chapterById.get(id);
      if (!c) continue;
      const vid = volumeIdOf(c);
      const vol = vid !== null ? volumeById.get(vid) : null;
      if (vol && vid !== lastVolId) { lines.push('', `## ${vol.title}`, ''); lastVolId = vid; }
      lines.push(`### ${c.title}`, '');
      if (c.summary) lines.push(`> ${c.summary}`, '');
      const plain = htmlToPlain(c.content || '');
      if (plain) lines.push(plain, '');
    }
  } else {
    lines.push(`${work.title}`, work.description ? `简介：${work.description}` : '', '');
    let lastVolId = null;
    for (const id of orderedIds) {
      const c = chapterById.get(id);
      if (!c) continue;
      const vid = volumeIdOf(c);
      const vol = vid !== null ? volumeById.get(vid) : null;
      if (vol && vid !== lastVolId) { lines.push('', `【卷】${vol.title}`, ''); lastVolId = vid; }
      lines.push(`【${c.title}】`, '');
      if (c.summary) lines.push(`（摘要：${c.summary}）`, '');
      const plain = htmlToPlain(c.content || '');
      if (plain) lines.push(plain, '');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function buildChapterExport(chapterId) {
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
  if (!chapter) return null;
  const work = prepare('SELECT title FROM works WHERE id = ?').get(chapter.work_id);
  const lines = [`${work?.title || ''} · ${chapter.title}`, ''];
  if (chapter.summary) lines.push(`（摘要：${chapter.summary}）`, '');
  lines.push(htmlToPlain(chapter.content || ''));
  return lines.join('\n').trim() + '\n';
}

// ---------- 示例小说一键导入（演示数据 demo-data.json） ----------
// 与脚本版 demo/seed-demo.js 等价，走数据库直写；UI 入口在“我的作品”页。
const DEMO_TITLE = '雾都缝匠';
let _demoData = null;

function demoDataJson() {
  if (_demoData === null) {
    try {
      _demoData = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo-data.json'), 'utf8'));
    } catch (e) {
      _demoData = { err: `${e && e.code ? e.code + ': ' : ''}${(e && e.message) || e}` }; // 文件缺失/损坏时给出可读错误
    }
  }
  return _demoData;
}

function demoFindWork(title) {
  return prepare('SELECT id FROM works WHERE title = ?').get(title) || null;
}

function deleteDemoWork(title) {
  const row = demoFindWork(title);
  if (!row) return false;
  deleteRow('works', row.id);
  return true;
}

// 导入示例作品；force=true 时先删除同名作品再重建。
function installDemo(force) {
  const data = demoDataJson();
  if (!data) throw new Error('缺少演示数据文件 demo-data.json（请与 server.js 放在同一目录）');
  if (data.err) throw new Error(`演示数据读取失败：${data.err}`);
  const title = asString(data.work.title, DEMO_TITLE);
  if (demoFindWork(title)) {
    if (!force) throw new Error(`示例《${title}》已存在；如需覆盖请用重新导入`);
    deleteDemoWork(title);
  }

  const idMap = { volume: new Map(), plotline: new Map(), category: new Map(), character: new Map(), chapter: new Map() };

  db.exec('BEGIN');
  try {
    const workId = insertRow('works', { title, description: asString(data.work.description), author_note: asString(data.work.author_note) });

    (data.volumes || []).forEach((v, i) => {
      idMap.volume.set(v.title, insertRow('volumes', { work_id: workId, title: asString(v.title, `卷${i + 1}`), summary: asString(v.summary), position: i }));
    });
    (data.plotlines || []).forEach((p, i) => {
      const rawTitle = asString(p.title, `线${i + 1}`);
      const title = stripPlotlinePrefix(rawTitle);
      const id = insertRow('plotlines', { work_id: workId, title, kind: p.kind === 'side' ? 'side' : 'main', summary: asString(p.summary), position: i });
      idMap.plotline.set(rawTitle, id);
      idMap.plotline.set(title, id);
    });
    (data.categories || []).forEach((c, i) => {
      idMap.category.set(c.name, insertRow('categories', { work_id: workId, name: asString(c.name, `分类${i + 1}`), color: asString(c.color, '#6366f1'), position: i }));
    });
    (data.terms || []).forEach((t) => {
      insertRow('terms', { work_id: workId, category_id: idMap.category.get(t.category) ?? null, title: asString(t.title, '词条'), content: asString(t.content), tags: asString(t.tags) });
    });
    (data.characters || []).forEach((c) => {
      idMap.character.set(c.name, insertRow('characters', {
        work_id: workId, name: asString(c.name, '角色'),
        identity: asString(c.identity), appearance: asString(c.appearance), personality: asString(c.personality),
        background: asString(c.background), status: asString(c.status), avatar_color: asString(c.avatar_color, '#8b5cf6'),
        mes_example: asString(c.mes_example), tags: asString(c.tags), system_prompt: asString(c.system_prompt), aliases: asString(c.aliases)
      }));
    });
    (data.relations || []).forEach((r) => {
      const fromId = idMap.character.get(r.from);
      const toId = idMap.character.get(r.to);
      if (!fromId || !toId) return;
      insertRow('relations', { work_id: workId, from_character_id: fromId, to_character_id: toId, relation: asString(r.relation), description: asString(r.description) });
    });
    (data.worldEntries || []).forEach((w, i) => {
      insertRow('world_entries', { work_id: workId, title: asString(w.title, `设定${i + 1}`), content: asString(w.content), keywords: asString(w.keywords), is_pinned: Number(w.is_pinned) ? 1 : 0, priority: Number(w.priority) || 50, position: i });
    });
    (data.plotlineCharacters || []).forEach((pc) => {
      const cId = idMap.character.get(pc.character);
      const pId = idMap.plotline.get(pc.plotline);
      if (!cId || !pId) return;
      insertRow('plotline_characters', { work_id: workId, plotline_id: pId, character_id: cId, status: asString(pc.status), notes: asString(pc.notes) });
    });
    (data.chapters || []).forEach((ch, i) => {
      const html = textToHtml(ch.content);
      const id = insertRow('chapters', {
        work_id: workId,
        volume_id: idMap.volume.get(ch.volume) ?? null,
        plotline_id: idMap.plotline.get(ch.plotline) ?? null,
        parent_id: null,
        title: asString(ch.title, `第${i + 1}节`),
        summary: asString(ch.summary),
        content: html,
        position: i
      });
      // T2（W7）：示例作品与导入同口径（origin=demo）。
      afterTemporalContentSave(workId, id, html, 'demo');
      idMap.chapter.set(ch.title, id);
    });
    // 长期记忆与事件账本一并纳入同一事务（tx:true），任一步失败整体回滚，
    // 避免「作品已建但无记忆/事件」的半成品状态。
    let eventCount = 0;
    if (data.memory && asString(data.memory.summary)) {
      saveStoryMemory(workId, asString(data.memory.summary), { source: asString(data.memory.source, 'manual') || 'manual', note: asString(data.memory.note, '示例导入'), tx: true });
    }
    (data.events || []).forEach((e) => {
      addStoryEvent(workId, { chapterId: idMap.chapter.get(e.chapter) ?? null, kind: asString(e.kind, 'event'), summary: asString(e.summary), payload: e.payload || {}, tx: true });
      eventCount += 1;
    });

    db.exec('COMMIT');
    touchWork(workId);

    return {
      work_id: workId, title,
      counts: {
        volumes: (data.volumes || []).length,
        plotlines: (data.plotlines || []).length,
        categories: (data.categories || []).length,
        terms: (data.terms || []).length,
        characters: (data.characters || []).length,
        world_entries: (data.worldEntries || []).length,
        chapters: (data.chapters || []).length,
        events: eventCount
      }
    };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* 事务可能未开始 */ }
    throw e;
  }
}

// 🐞 运行追踪：示例导入会一次性写数百行数据，单列节点便于看清初始化耗时。
installDemo = traceFn('installDemo（导入示例小说）', installDemo, { kind: 'fn', slowMs: 500 });

// ---------- AI auto-create novel ----------
function extractJSON(text) {
  if (!text) throw new Error('AI 没有返回内容');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return JSON.parse(fenced[1].trim());
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
  return JSON.parse(text.trim());
}

function asString(v, fallback = '') {
  return v === undefined || v === null ? fallback : String(v).trim();
}

// D5：剧情线标题前缀剥离（“主线：/支线：”由界面按 kind 显示，存储时不带前缀，避免“主线：主线：…”）
function stripPlotlinePrefix(title) {
  return String(title || '').replace(/^(?:主线|支线)\s*[:：]\s*/, '').trim();
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

function resolveRef(ref, names, idMap) {
  if (ref === undefined || ref === null || ref === '') return null;
  if (typeof ref === 'number') {
    const name = names[ref];
    return name ? (idMap.get(name) ?? null) : null;
  }
  return idMap.get(String(ref).trim()) ?? null;
}

const NOVEL_GENERATION_SYSTEM_PROMPT = `你是一位资深小说设定生成器。用户会给你一段关于小说的描述，你需要帮他把这段描述完善成一本轻量小说的完整设定，并自动填充各栏目。

要求：
- 轻量快速规模：角色 3-6 个，设定词条 5-10 条，章节 3-8 个，剧情线 1-3 条。
- 如果用户提供的信息不足，可以合理补全，但不要和用户明显冲突；确实没有的内容可以省略或留空。
- 正文草稿：只在第一个章节的 content 字段里写一段 500-800 字左右的正文种子草稿；其他章节 content 留空字符串。（正式整章 2000 字以上请使用工坊内的「AI 写作」生成。）
- 只输出一个 JSON 对象，不要输出任何解释、不要 Markdown 代码块。

JSON 结构：
{
  "title": "作品名",
  "description": "作品简介",
  "volumes": [{ "title": "卷名", "summary": "卷简介" }],
  "plotlines": [{ "title": "剧情线名", "kind": "main 或 side", "summary": "简介" }],
  "categories": [{ "name": "分类名", "color": "#16进制颜色" }],
  "terms": [{ "title": "词条名", "category": "分类名或空", "content": "详细介绍", "tags": "逗号分隔标签" }],
  "characters": [{ "name": "姓名", "identity": "身份", "appearance": "外貌", "personality": "性格", "background": "背景", "status": "当前状态" }],
  "relations": [{ "from": "角色名A", "to": "角色名B", "relation": "关系", "description": "描述" }],
  "chapters": [{ "title": "章节名", "summary": "大纲摘要", "volume": "卷名或空", "plotline": "剧情线名或空", "content": "正文草稿" }],
  "plotline_characters": [{ "character": "角色名", "plotline": "剧情线名", "status": "在该剧情线中的状态", "notes": "备注" }]
}`;

// AI 自动创建小说主流程：调用模型 → 解析 JSON → 事务写入数据库。
async function generateNovelFromPrompt(prompt, config) {
  if (!prompt || !prompt.trim()) throw new Error('请输入一段小说描述');
  const messages = [
    { role: 'system', content: NOVEL_GENERATION_SYSTEM_PROMPT },
    { role: 'user', content: prompt.trim() }
  ];

  let data;
  try {
    const ai = await callAI(config, messages, { temperature: 0.7, max_tokens: DEFAULT_OUTPUT_TOKENS });
    data = extractJSON(ai?.choices?.[0]?.message?.content || '');
  } catch (e) {
    // 仅对网络/超时/解析类错误重试一次；认证（401）等确定性错误直接抛出，避免浪费一次付费调用。
    const retryable = !e.status || e.status >= 500 || /timeout|abort|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed|JSON|没有返回内容/i.test(String(e?.message || ''));
    if (!retryable) throw e;
    const retryMessages = [
      { role: 'system', content: NOVEL_GENERATION_SYSTEM_PROMPT + '\n\n请严格只输出 JSON，不要包含 ```json 标记，不要输出任何其他文字。' },
      { role: 'user', content: `请根据以下描述生成小说设定 JSON：\n\n${prompt.trim()}` }
    ];
    const ai = await callAI(config, retryMessages, { temperature: 0.3, max_tokens: DEFAULT_OUTPUT_TOKENS });
    data = extractJSON(ai?.choices?.[0]?.message?.content || '');
  }

  return createNovelFromData(data, {
    kind: 'recorded', source: 'novel_generate_prompt', provider: 'api_config',
    model: String((config && config.model) || ''),
    context_version: 'novel-generate-v1', context_hash: sha16(prompt.trim()),
    read_set: ['author_prompt'], retrieved: [],
    contract: { system_prompt: 'NOVEL_GENERATION_SYSTEM_PROMPT' },
    at: new Date().toISOString(),
  });
}

// 把 AI 产出的简介整理成适合卡片展示的短摘要（D4：避免整篇 Markdown 存入 description）。
function shortDescription(text = '') {
  const plain = String(text)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const first = plain.find((p) => p.length > 0) || '';
  return first.length > 160 ? first.slice(0, 160) + '…' : first;
}

// 把 AI 返回的小说设定 JSON 写入数据库。
function createNovelFromData(data, generation = null) {
  const title = asString(data.title, '未命名作品');
  const description = shortDescription(asString(data.description, ''));

  db.exec('BEGIN');
  try {
    const workId = insertRow('works', { title, description });

    // 分类
    const categories = asArray(data.categories);
    const categoryIdByName = new Map();
    const categoryNames = [];
    categories.forEach((c, i) => {
      const name = asString(c.name, `分类${i + 1}`);
      const id = insertRow('categories', { work_id: workId, name, color: asString(c.color, '#6366f1'), position: i });
      categoryIdByName.set(name, id);
      categoryNames.push(name);
    });

    // 卷
    const volumes = asArray(data.volumes);
    const volumeIdByName = new Map();
    const volumeNames = [];
    volumes.forEach((v, i) => {
      const name = asString(v.title, `第${i + 1}卷`);
      const id = insertRow('volumes', { work_id: workId, title: name, summary: asString(v.summary), position: i });
      volumeIdByName.set(name, id);
      volumeNames.push(name);
    });

    // 剧情线
    const plotlines = asArray(data.plotlines);
    const plotlineIdByName = new Map();
    const plotlineNames = [];
    plotlines.forEach((p, i) => {
      const name = asString(p.title, `剧情线${i + 1}`);
      const kind = asString(p.kind) === 'side' ? 'side' : 'main';
      const id = insertRow('plotlines', { work_id: workId, title: stripPlotlinePrefix(name), kind, summary: asString(p.summary), position: i });
      plotlineIdByName.set(name, id);
      plotlineNames.push(name);
    });

    // 角色
    const characters = asArray(data.characters);
    const charIdByName = new Map();
    const charNames = [];
    characters.forEach((c, i) => {
      const name = asString(c.name, `角色${i + 1}`);
      const id = insertRow('characters', {
        work_id: workId,
        name,
        identity: asString(c.identity),
        appearance: asString(c.appearance),
        personality: asString(c.personality),
        background: asString(c.background),
        status: asString(c.status),
        avatar_color: '#8b5cf6',
        aliases: asString(c.aliases)
      });
      charIdByName.set(name, id);
      charNames.push(name);
    });

    // 设定词条
    const terms = asArray(data.terms);
    terms.forEach((t, i) => {
      const titleText = asString(t.title, `词条${i + 1}`);
      const catRef = resolveRef(t.category, categoryNames, categoryIdByName);
      insertRow('terms', {
        work_id: workId,
        category_id: catRef,
        title: titleText,
        content: asString(t.content),
        tags: asString(t.tags)
      });
    });

    // 章节/场景
    const chapters = asArray(data.chapters);
    chapters.forEach((ch, i) => {
      const titleText = asString(ch.title, `第${i + 1}章`);
      const volRef = resolveRef(ch.volume, volumeNames, volumeIdByName);
      const plRef = resolveRef(ch.plotline, plotlineNames, plotlineIdByName);
      const contentText = asString(ch.content);
      const chapterId = insertRow('chapters', {
        work_id: workId,
        volume_id: volRef,
        plotline_id: plRef,
        parent_id: null,
        title: titleText,
        summary: asString(ch.summary),
        content: contentText,
        position: i
      });
      // T2（W8）：AI 生成整本的章节落库同样记录修订（origin=ai_generate）。
      // T3：同时记录不可变 generation provenance（当初给模型的提示词哈希/通道/契约）。
      afterTemporalContentSave(workId, chapterId, contentText, 'ai_generate', generation);
    });

    // 人物关系
    const relations = asArray(data.relations);
    relations.forEach((r) => {
      const fromId = resolveRef(r.from, charNames, charIdByName);
      const toId = resolveRef(r.to, charNames, charIdByName);
      if (!fromId || !toId) return;
      insertRow('relations', {
        work_id: workId,
        from_character_id: fromId,
        to_character_id: toId,
        relation: asString(r.relation),
        description: asString(r.description)
      });
    });

    // 剧情线级角色状态
    const plotlineCharacters = asArray(data.plotline_characters);
    plotlineCharacters.forEach((pc) => {
      const charId = resolveRef(pc.character, charNames, charIdByName);
      const plId = resolveRef(pc.plotline, plotlineNames, plotlineIdByName);
      if (!charId || !plId) return;
      insertRow('plotline_characters', {
        work_id: workId,
        plotline_id: plId,
        character_id: charId,
        status: asString(pc.status),
        notes: asString(pc.notes)
      });
    });

    db.exec('COMMIT');
    return { work_id: workId, title };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// 通过 DeepSeek Harness 生成完整小说并写入数据库。
// reasoningEffort：调用方（/harness/job 的命名任务）按档位下发；**必须继续往下透传**，
// 否则模型档位合并后质量档就失去了唯一的补偿信号（2026-09-18 重审抓到的缺陷）。
async function generateNovelFromHarness(prompt, model, onChunk, signal, reasoningEffort) {
  if (!prompt || !prompt.trim()) throw new Error('请输入一段小说描述');
  const task = `${NOVEL_GENERATION_SYSTEM_PROMPT}\n\n请根据以下描述生成小说设定 JSON：\n\n${prompt.trim()}`;
  // D8-#4：改用**带进度**的入口并把 chunk 转给调用方。
  // 此前用的是 runHarnessTask（无 onChunk）——即便任务进了作业设施，tail 也永远是空的，
  // 界面同样看不到进展。任务能被观测的前提是执行路径真的把过程吐出来。
  // ⚠️ 还要把 abort `signal` 透下去：作业设施的取消是"abort → 子进程被杀 → 抛
  // HARNESS_CANCELLED"，不透传的话取消按钮点了也没用（作业会一直 running）。
  const output = await runHarnessTaskWithProgress(
    task,
    { timeout: LONG_AI_TIMEOUT_MS, model: model || undefined, reasoningEffort: reasoningEffort || undefined, signal },
    typeof onChunk === 'function' ? onChunk : undefined);
  const data = extractJSON(output);
  return createNovelFromData(data, {
    kind: 'recorded', source: 'harness_novel_generate', provider: 'dsh_harness',
    model: String(model || ''),
    context_version: 'novel-generate-v1', context_hash: sha16(task),
    read_set: ['author_prompt', 'harness_task'], retrieved: [],
    contract: { system_prompt: 'NOVEL_GENERATION_SYSTEM_PROMPT' },
    at: new Date().toISOString(),
  });
}

// ---------- Harness 任务队列（D1：AI 任务进度） ----------
// POST /harness/run 立即入队返回 job_id，任务在后台执行；
// 前端轮询 GET /harness/job?id= 获取状态、耗时与最近输出。
// D7：任务支持取消（POST /harness/cancel），杀掉 dsh 子进程树后状态置为 cancelled。
const harnessJobs = new Map(); // jobId -> { id, status, started_at, finished_at, output, scan, proposals, error, tail }

// ---------- harness 并发闸门（唯一入口）----------
// 闸门的意图是「防止刷出大量 dsh 子进程拖垮机器」。但此前只有 /harness/run 走作业设施、
// 被计数；另有两条路由**不建 job、直接**跑 harness（经 withHarnessSlot 占位），此前完全绕过闸门：
//   · POST /harness/generate_novel
//   · POST /story_memory/compress
// 现在它们也要占一个槽位（directHarnessRuns 计数）；闸门值抽成常量，不再在两处各写一个 2。
const HARNESS_CONCURRENCY = 2;
let directHarnessRuns = 0; // 不走作业设施、直接跑 harness 的在途请求数

/** 当前 harness 负载 = 排队/运行中的作业数 + 直接跑的在途数。 */
function harnessLoad() {
  const jobCount = [...harnessJobs.values()].filter((j) => j.status === 'queued' || j.status === 'running').length;
  return jobCount + directHarnessRuns;
}

/**
 * 占用一个并发槽位执行 fn；无空位时抛 429。
 * 检查与自增之间没有 await，单线程下即为原子操作。
 */
async function withHarnessSlot(fn) {
  if (harnessLoad() >= HARNESS_CONCURRENCY) {
    const err = new Error(`已有任务运行中，请稍后再试（并发上限 ${HARNESS_CONCURRENCY}）`);
    err.status = 429;
    throw err;
  }
  directHarnessRuns += 1;
  try {
    return await fn();
  } finally {
    directHarnessRuns -= 1;
  }
}

// ---------- 长任务落库（「刷新/重启后续接」的地基） ----------
// 内存里的 harnessJobs 一重启就没了，而一次成文/审稿要跑几分钟。
// 这里把 id/归属/状态/产出持久化，使「刷新页面」甚至「重启服务」后
// 仍能看见任务是否在跑、并把已完成的结果取回来应用。
function persistHarnessJob(job) {
  // 旧代次（还原前）作业的收尾结果不得写入还原后的库。
  if (job && job.generation !== undefined && !isRestoreGenerationCurrent(job.generation)) return;
  try {
    prepare(`
      INSERT INTO harness_jobs (id, work_id, chapter_id, kind, stage, status, output, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        output = excluded.output,
        error = excluded.error,
        stage = excluded.stage,
        updated_at = excluded.updated_at
    `).run(
      job.id,
      job.workId || null,
      job.chapterId || null,
      job.kind || 'harness',
      job.stage || '',
      job.status || 'queued',
      // 只在完成时存产出：中途不存半截正文，避免"半个章节"被当成结果应用
      job.status === 'done' ? String(job.output || '') : (job.status === 'failed' || job.status === 'timeout' ? String(job.output || '') : ''),
      job.error ? String(job.error).slice(0, 4000) : '',
      job.created_at || now(),
      now()
    );
    // 行数上限：每条 done 任务都带着整章正文（可达数万字符），表会无限增长。
    // 只保留最近 100 条；更早的任务即使被清掉，产出早已通过草稿/审稿表归档。
    prepare(`
      DELETE FROM harness_jobs WHERE id NOT IN (
        SELECT id FROM harness_jobs ORDER BY updated_at DESC LIMIT 100
      )
    `).run();
  } catch (e) {
    log({ level: 'warn', layer: 'server', kind: 'harness_job_persist_failed', message: `长任务落库失败：${e.message}` });
  }
}

/** 标记任务产出已被应用：恢复条不再把它当「结果待应用」展示。 */
function markHarnessJobApplied(jobId) {
  try {
    prepare(`
      UPDATE harness_jobs SET kind = kind || ':applied', updated_at = ?
      WHERE id = ? AND kind NOT LIKE '%:applied'
    `).run(now(), String(jobId));
  } catch (_) { /* 标记失败只影响恢复条显示 */ }
}

/**
 * 判定一条已完成任务的产出"是不是蓝图"（2026-10-06）。
 *
 * 为什么必须判：蓝图轮与成文轮共用同一条 AI 写作管线，落库时都带 kind='prose'，于是恢复条把
 * 一份【蓝图】JSON 显示成「AI 写作：已完成，结果待应用 · 产出 N 字符」，还给出「取回结果并应用」
 * —— 点一下就把蓝图写进正文（2026-10-01 与 2026-10-04 两次真实事故的同一根因）。
 * 现在蓝图轮自己带 kind='blueprint'；这里额外兜住**历史遗留**记录（那些行早就落库了）。
 *
 * 判据刻意收窄（与前端识别蓝图 JSON 的口径一致）：只认过程头，或正文里绝不会出现的
 * 蓝图专有字段名（≥2 个才算，避免散文里偶然出现一个词就误判）。
 */
function looksLikeBlueprintOutput(head) {
  const s = String(head || '').trimStart();
  if (/^【\s*(蓝图|规划|写作规划)\s*】/.test(s)) return true;
  const hits = ['scene_goal', 'plot_points', 'conflicts', 'character_changes', 'hook', 'references']
    .filter((k) => s.includes(`"${k}"`));
  return hits.length >= 2;
}

/** 可续接的长任务：运行中的 + 最近完成但还没被应用的。 */
function listRecoverableJobs(workId) {
  const rows = prepare(`
    SELECT id, work_id, chapter_id, kind, stage, status, error, updated_at,
           CASE WHEN status = 'done' THEN 1 ELSE 0 END AS has_output,
           length(output) AS output_chars,
           substr(output, 1, 400) AS output_head
    FROM harness_jobs
    WHERE (? IS NULL OR work_id = ?)
      AND kind NOT LIKE '%:applied'
      AND (status IN ('queued', 'running') OR (status = 'done' AND length(output) > 0)
           OR status IN ('failed', 'timeout', 'cancelled'))
    ORDER BY updated_at DESC
    LIMIT 20
  `).all(workId ?? null, workId ?? null);
  // 服务重启后内存里没有的任务标成 interrupted：进程已经没了，任务不可能还在跑。
  return rows.map((r) => {
    const live = harnessJobs.get(r.id);
    const status = live ? live.status : ((r.status === 'queued' || r.status === 'running') ? 'interrupted' : r.status);
    return {
      id: r.id,
      work_id: r.work_id,
      chapter_id: r.chapter_id,
      kind: r.kind,
      stage: r.stage,
      status,
      // ⚠️ 只有真正还在排队/运行中的任务才能「接回进度」。
      // 旧实现 `resumable: !!live` 把任何仍在内存里的任务（包括已完成/已失败的）
      // 都标成可续接，前端会对 done 任务显示「接回进度」按钮。
      resumable: !!live && (live.status === 'queued' || live.status === 'running'),
      has_output: r.has_output === 1,
      output_chars: r.output_chars || 0,
      // 前端据此把这一行标成「📐 蓝图」，并且**不提供**「取回结果并应用」——
      // 蓝图不是正文，它的正当用法是在「已保存蓝图」块里按它成文。
      is_blueprint: r.status === 'done' && looksLikeBlueprintOutput(r.output_head),
      error: r.error || '',
      updated_at: r.updated_at
    };
  });
}

/** 取回一条长任务：内存里有就优先用内存（进度最新），否则回落到库里的产出。 */
function getRecoverableJob(jobId) {
  const live = harnessJobs.get(String(jobId));
  if (live) {
    return {
      id: live.id, status: live.status, kind: live.kind || 'harness', stage: live.stage || '',
      chapter_id: live.chapterId || null, work_id: live.workId || null,
      elapsed_ms: live.started_at ? (live.finished_at || Date.now()) - live.started_at : 0,
      tail: live.tail.slice(-600),
      output: live.status === 'done' ? (live.output || '') : '',
      error: live.error || '', resumable: live.status === 'queued' || live.status === 'running',
      // 与 /harness/recoverable 同一口径：蓝图轮不是「成文产出」（旧行只能按内容判定）。
      is_blueprint: looksLikeBlueprintOutput(live.output || ''),
      restart_lost: false
    };
  }
  const row = prepare('SELECT * FROM harness_jobs WHERE id = ?').get(String(jobId));
  if (!row) return null;
  return {
    id: row.id,
    // 服务重启后库里仍是 running 的任务：进程已不在，如实报告为 interrupted
    status: (row.status === 'queued' || row.status === 'running') ? 'interrupted' : row.status,
    kind: row.kind || 'harness',
    stage: row.stage || '',
    chapter_id: row.chapter_id,
    work_id: row.work_id,
    elapsed_ms: 0,
    tail: '',
    output: row.status === 'done' ? (row.output || '') : '',
    error: row.error || '',
    resumable: false,
    is_blueprint: row.status === 'done' && looksLikeBlueprintOutput(row.output || ''),
    restart_lost: row.status === 'queued' || row.status === 'running'
  };
}

// ── R05：DSH 侧规则贡献（最终请求证据的插件部分）─────────────────────────────
// 记录「这次 harness 请求会加载哪一版小说规则」：persona / patch / 工具面清单的 hash 与长度。
// 只读 bundle 的声明文件；不读会话内容、不记正文、不记密钥。规则文件改动后 hash 自然变化，
// 于是"实际发出去的请求用了哪一版规则"可对照（而不是只检查 dump-config）。
let dshBundleCache = { at: 0, entries: [] };
function dshRuleSources() {
  const now = Date.now();
  if (now - dshBundleCache.at < 5000 && dshBundleCache.entries.length) return dshBundleCache.entries;
  const base = path.join(__dirname, 'harness-plugins', 'novel-writing');
  const entries = dshBundleRuleEntries(base); // 单点：与记录模块共用同一读取实现
  dshBundleCache = { at: now, entries };
  return entries;
}

/** 记录一次 DSH 请求的规则贡献（结构化日志 + 环形缓冲；不记录会话正文）。 */
function recordDshRequestContributions({ workId = null, chapterId = null, session = '', kind = 'harness' } = {}) {
  const entries = dshRuleSources().map((e) => dshContribution({ ...e, workId: Number(workId) || 0, chapterId: Number(chapterId) || null, session, kind: 'rules' }));
  const record = recordContributions(buildContributionRecord({
    workId: Number(workId) || 0, chapterId: Number(chapterId) || null, mode: 'harness_request',
    session, manifest: [], stats: {}, entries,
  }));
  log({
    level: 'info', layer: 'ai', kind: 'dsh_rules_contributions',
    message: `DSH 请求规则贡献：${entries.length} 个规则来源（${kind}）`,
    context: {
      work_id: Number(workId) || 0, chapter_id: Number(chapterId) || null, session,
      rules: entries.map((e) => ({ id: e.rule_id, version: e.rule_version, hash: e.content_hash.slice(0, 12), chars: e.chars })),
    }
  });
  return record;
}

function createHarnessJob(prompt, options) {
  const jobId = crypto.randomUUID();
  const job = {
    id: jobId,
    status: 'queued',
    started_at: null,
    finished_at: null,
    output: null,
    // D8-#4：**结构化**产出（生成小说 / 记忆压缩这类服务端命名任务的结果对象）。
    // 自由提示词任务（/harness/run）的产出是正文，走 output；两者刻意分开，
    // 免得把 JSON 当正文喂给红线扫描、或把正文塞进 result 让前端多一层判断。
    result: null,
    scan: null,
    proposals: null,
    error: null,
    tail: '',
    // 归属与语义：供「后台继续 / 刷新后续接」认出这是哪一章的哪一步任务
    workId: options?.workId || null,
    chapterId: Number(options?.chapterId) || null,
    kind: options?.kind || 'harness',
    stage: String(options?.stage || '').slice(0, 120),
    // 决策 D4：模型槽位状态（'' | 'waiting' | 'running'）。界面据此显示"等待模型槽位"，
    // 而不是把"在队列里等"显示成"运行中"。
    model_slot: '',
    model_waiters: 0,
    created_at: now(),
    abort: new AbortController(),
    cancelRequested: false,
    generation: currentRestoreGeneration()
  };
  const jobGeneration = job.generation;
  harnessJobs.set(jobId, job);
  persistHarnessJob(job);
  // 清理：只保留最近 30 个任务，防止长时间运行内存增长。
  // 优先淘汰终态任务；若无终态任务，先 abort 最旧的运行中任务再淘汰，避免其「消失」却继续运行。
  if (harnessJobs.size > 30) {
    let evicted = null;
    for (const j of harnessJobs.values()) {
      if (['done', 'failed', 'cancelled', 'timeout'].includes(j.status)) { evicted = j; break; }
    }
    if (!evicted) {
      evicted = harnessJobs.values().next().value;
      try { evicted?.abort?.abort(); } catch (_) { /* 忽略 */ }
    }
    if (evicted) harnessJobs.delete(evicted.id);
  }
  runInRestoreGeneration(jobGeneration, async () => {
    job.status = 'running';
    job.started_at = Date.now();
    persistHarnessJob(job);
    // 决策 D4：把「等待模型槽位」如实反映到作业上。
    // ⚠️ 这里原先写着「前端本来就用 job.stage 显示进度，无需改前端」——**那句是错的**：
    // 实时轮询路径（public/app.js 的 pollHarnessJob）只喂 job.tail，从不读 job.stage，
    // 所以排队期间界面一片静止。现在双写：
    //   stage      —— 给人看的文案（也会存进可恢复任务列表）；
    //   model_slot —— 给前端做结构化判断（'' | 'waiting' | 'running'），别去正则匹配中文。
    const onPhase = (phase, info) => {
      if (phase === 'waiting-model') {
        job.model_slot = 'waiting';
        job.model_waiters = Number(info?.waiters) || 1;
        if (!job.stage) {
          const ahead = Math.max(0, job.model_waiters - 1);
          job.stage = ahead > 0 ? `等待模型槽位（前面还有 ${ahead} 个任务）` : '等待模型槽位';
        }
      } else if (phase === 'running') {
        job.model_slot = 'running';
        job.model_waiters = 0;
        if (job.stage.startsWith('等待模型槽位')) job.stage = '';
      }
      persistHarnessJob(job);
    };
    const onChunk = (chunk) => {
      job.tail = (job.tail + chunk).slice(-2000);
    };
    try {
      let output;
      if (typeof options.runner === 'function') {
        // D8-#4：**自带运行体**的作业（生成小说 / 记忆压缩）。
        // 它们此前在 HTTP 请求里同步跑完，只有并发槽位、没有作业记录——
        // 于是界面没有进度、不能取消、刷新就丢、也不进「可恢复任务」列表。
        // 运行体自行负责进度上报（onChunk），产出放进 job.result。
        job.result = await options.runner({ signal: job.abort.signal, onPhase, onChunk, job });
        output = typeof job.result === 'string' ? job.result : '';
      } else {
        output = await runHarnessTaskWithProgress(prompt, {
          ...options,
          signal: job.abort.signal,
          onPhase,
        }, onChunk);
      }
      if (!isRestoreGenerationCurrent(jobGeneration)) return;
      job.status = 'done';
      job.output = output;
      if (typeof options.runner === 'function') {
        // 命名任务的产出是结构化对象，不是正文：跳过红线扫描与提案收集
        // （拿 JSON 去扫反 AI 腔只会产生噪声命中；提案归属由运行体自己决定）。
      } else {
        // 生成后确定性红线扫描（反 AI 腔自检），随结果一起返回，不阻塞正文。
        const redlineRows = listRedlines(Number(options.workId) || null);
        const scanHits = scanAgainstRedlines(redlineRows, output);
        job.scan = { enabled: redlineRows.length > 0, total: scanHits.reduce((s, h) => s + h.count, 0), hits: scanHits.slice(0, 50) };
        // 提案模式收尾：把 AI 在本次任务里提交的事件/记忆提案一并带回，供作者确认。
        if (options.workId) job.proposals = listProposals(Number(options.workId));
      }
    } catch (e) {
      if (!isRestoreGenerationCurrent(jobGeneration) || isRestoreFencedError(e)) return;
      job.status = e.code === 'HARNESS_TIMEOUT' ? 'timeout'
        : (e.code === 'HARNESS_CANCELLED' || job.cancelRequested) ? 'cancelled'
        : 'failed';
      job.error = job.status === 'cancelled' ? '任务已取消' : readableErrorMessage(e);
      job.tail = (job.tail + (e.stdoutTail || '')).slice(-2000);
      if (job.status !== 'cancelled') logAIError(options.action || 'harness', e, '/api/harness/run');
    } finally {
      if (isRestoreGenerationCurrent(jobGeneration)) {
        job.finished_at = Date.now();
        // 终态落库：刷新页面/重启服务后仍能取回产出或得知任务已失败。
        persistHarnessJob(job);
      }
    }
  }).catch(() => { /* 后台任务异常不影响 HTTP 层 */ });
  return job;
}

/**
 * D8-#3：记忆自动压缩（**默认关闭**）。
 *
 * 为什么默认关闭：它会真的产生 API 费用——2026-09-16 两次真实调用实测，
 * 任务是"生成不超过 800 字的摘要"，模型实际产出 5.6k~22k 字（差额是推理输出，**同样计费**）。
 * 用户的既有约束是「付费调用需先取得许可」，所以这里默认 '0'：不打开就一个字节都不花。
 *
 * 打开之后的行为：章节正文落盘时检查长期记忆长度，超过阈值就**建一个压缩作业**
 * （走作业设施：有进度、可取消、失败可见、进「可恢复任务」），而不是在请求里同步跑完。
 * 压缩结果仍要过零损失护栏，不通过就拒绝落库。
 *
 * @returns {object|null} 建出来的作业；未触发时返回 null
 */
function memoryAutoCompressEnabled() {
  try { return getAppSettingDb(MEMORY_AUTO_COMPRESS_KEY, '0') === '1'; } catch { return false; }
}

// ── T2：时态故事状态 · 保存后处理与自动分析调度 ─────────────────────────────
// 所有正文写入口在**写入的同一个事务里**调用 afterTemporalContentSave：
//   · 内容真的变化 → 不可变 revision + pending 保存提案（旧提案被取代）；
//   · 未开启 temporal_enabled 的作品立即返回 enabled:false，零写入；
//   · 模型调用不在保存请求里发生：这里只把分析排进后台（防抖 + 同章去重），保存不等待模型。
const TEMPORAL_ANALYSIS_DEBOUNCE_MS = 800;
// S04：持久化意图的**最长等待上限** —— trailing 防抖允许被后续保存一直往后推，
// 但不得超过这个上限（否则作者持续敲字就能无限推迟分析，F02 的另一半）。
// 取 30s：既容纳"一口气连打一段"的合并窗口，又保证最长 30 秒内一定会分析到当前修订。
const TEMPORAL_ANALYSIS_MAX_WAIT_MS = 30_000;
/**
 * S04：task.id → 该意图**登记时**的追踪上下文。
 *
 * 为什么需要它：改造前"保存后自动分析"是在保存请求里排的 `setTimeout`，
 * 异步链因此继承了那次请求的 ALS 上下文，`traceAI('callAI')` 能落进追踪；
 * 改成持久化队列后执行发生在启动时的 `setInterval` 里，没有上下文 → 追踪里不再有 callAI
 *（tests/temporal/16 的 G3c）。这里把上下文按"意图"记住、执行时进去，
 * 与旧行为**语义等价**：同一批工作仍归属它原本那次请求，而不是伪造一个新来源。
 * 纯调试用途的进程内映射：进程重启后丢失是可接受的（旧 setTimeout 同样随进程消失）。
 */
const temporalTraceStores = new Map();
const TEMPORAL_TRACE_STORES_MAX = 200;

/**
 * 后台分析用的 API 配置 —— **按「作品 + 用途」路由**（S10，修 F04）。
 *
 * 旧实现是 `WHERE api_key <> '' ORDER BY id ASC LIMIT 1`：**第一个有 key 的配置就是答案**。
 * 后果是这个选择与作品/任务无关、无法解释、也无法按书指定。
 * 现在走 `resolveRoute(db, {workId, purpose:'analysis'})`：
 *   作品级路由 → 全局路由 → **NO_ROUTE**（不再隐式挑一条）。
 * 返回 null 时上层会如实记 `not_run`（保存路径完全不依赖模型 —— "无模型仍可保存"）。
 */
function temporalAnalysisConfig(workId = 0) {
  try {
    const r = ModelBroker.resolveRoute(db, { workId: Number(workId) || 0, purpose: 'analysis' });
    if (!r.ok) return null;
    return r.config || null;
  } catch {
    return null;
  }
}

/** 组装注入给 analyzeChapter 的模型适配器（真实生产通道 = 既有 callAI；测试可注入本地 stub）。 */
function temporalAnalysisGenerate(workId = 0) {
  const config = temporalAnalysisConfig(workId);
  if (!config) return null;

  /**
   * R01：SDK 路由准入（默认关闭）。
   *
   * 判据集中在 `ModelBroker.sdkRouteDecision()`（可单测），这里只负责取参数：
   * 开关环境变量、用途、路由形状、预算（本阶段没有预算表 → 不传，即"未配置"）、能力等级。
   * 未满足时返回 `ok:false`，下面直接走原 callAI —— **一次模型调用都还没发生**，所以回退是安全的。
   */
  const sdkDecision = (() => {
    try {
      return ModelBroker.sdkRouteDecision({
        requested: ModelBroker.sdkRouteFlag(process.env[ModelBroker.SDK_ROUTE_FLAG_ENV]),
        purpose: 'analysis',
        route: routeShapeFor(config),
        capability: 'proposal',
      });
    } catch {
      return { ok: false, reason: 'SDK_ROUTE_DECISION_THREW' };
    }
  })();

  const generate = async ({ system, user, model }) => {
    if (sdkDecision.ok) {
      // 真实子进程通道。返回 used:false 表示"一次调用都没发出"（可安全回退）；
      // used:true 但没拿到文本，则**不回退**——已经发过的请求重发就是二次计费。
      const sdk = await runSdkAnalysis({
        decision: sdkDecision,
        config,
        workId,
        taskId: `analysis:${Number(workId) || 0}`,
        system, user,
        model: model || config.model,
        dshHome: path.dirname(dshSettingsPath()),
        repoRoot: path.dirname(fileURLToPath(import.meta.url)),
      });
      if (sdk.used) return sdk.text;
    }
    const data = await callAI(
      { ...config, model: model || config.model },
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { temperature: 0.2, max_tokens: 4096 }
    );
    return data?.choices?.[0]?.message?.content ?? '';
  };
  generate.provider = 'api_config';
  generate.model = String(config.model || '');
  return generate;
}

/** 保存后处理（所有正文写入口统一调用；异常向上抛，与正文写入同事务回滚）。 */
function afterTemporalContentSave(workId, chapterId, contentHtml, originKind, generation = null) {
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) return null;
  const result = StoryState.Temporal.recordContentSave({
    workId: w, chapterId: c, contentHtml,
    // generation：当初实际给模型的生成来源（有则记录，没有就是 unknown——不伪造）。
    origin: { kind: String(originKind || 'save'), ...(generation ? { extra: { generation } } : {}) },
  });
  // [S04-WIRING] 保存事务内只写**意图**；执行由 dispatcher 在事务外领取（F01/F03）。
  // 无条件登记（含开关关闭时）：那次分析由 analyzeChapter 如实记 not_run。
  // ⚠️ 防抖必须显式传**生产值**（《修复文件》§7.1 点名的"800ms 旧值 vs 15s 队列默认值"）：
  // 队列默认 debounce 是 15s，而改造前的生产值 `TEMPORAL_ANALYSIS_DEBOUNCE_MS` 是 800ms。
  // 不显式传就会让"保存后自动分析"慢近 20 倍 —— 表现为追踪/log 还没来得及记录分析就已经断言，
  //（tests/temporal/16 的 G3c：追踪里找不到 callAI 节点）。
  if (result && result.enabled && result.recorded) {
    try {
      const intent = recordAnalysisIntent(db, {
        workId: w, chapterId: c, kind: 'analysis',
        revisionId: result.revision && result.revision.id ? String(result.revision.id) : '',
        nowMs: Date.now(),
        debounceMs: TEMPORAL_ANALYSIS_DEBOUNCE_MS,
        maxWaitMs: TEMPORAL_ANALYSIS_MAX_WAIT_MS,
      });
      // 记下"登记意图这一刻"的追踪上下文，供 dispatcher 执行时接回（见 temporalTraceStores 注释）。
      const store = currentTraceStore();
      if (store && intent && intent.task && intent.task.id) {
        temporalTraceStores.set(intent.task.id, store);
        if (temporalTraceStores.size > TEMPORAL_TRACE_STORES_MAX) {
          // 只保留最近的若干条（纯调试用途，淘汰最旧的即可，不影响功能）。
          const oldest = temporalTraceStores.keys().next();
          if (!oldest.done) temporalTraceStores.delete(oldest.value);
        }
      }
    } catch (e) {
      log({ level: 'warn', layer: 'ai', kind: 'analysis_intent_failed', message: `登记分析意图失败：${(e && e.message) || e}`, context: { work_id: w, chapter_id: c } });
    }
  }
  return result;
}


// S04：进程内调度器（temporalAnalysisQueue + scheduleTemporalAnalysis）已**移除**。
// 它正是 F01/F02/F03 的病灶：重启即丢意图、只按第一次保存计时、定时副作用落在保存链路里。
// 现在由 `afterTemporalContentSave` 在事务内写意图，`startTemporalDispatcher` 在事务外领取执行。

/** 立即执行一次本章分析（后台调度与 POST /api/novel/state/analyze 共用）。 */
async function runTemporalAnalysis(workId, chapterId, { force = false } = {}) {
  const taskGeneration = activeTaskGeneration();
  return runInRestoreGeneration(taskGeneration, async () => {
    const generate = temporalAnalysisGenerate(workId);
    const result = await StoryState.Temporal.analyzeChapter({
      workId, chapterId,
      generate,
      provider: generate ? 'api_config' : 'none',
      model: generate ? String(generate.model || '') : '',
      force,
    });
    // 还原已提交：旧代次结果被围栏放弃，不再广播变更（避免触发基于旧结果的通知）。
    if (!isRestoreGenerationCurrent(taskGeneration) || result?.status === 'fenced') {
      return result?.status === 'fenced' ? result : { ok: false, status: 'fenced', work_id: Number(workId), chapter_id: Number(chapterId), ran: false, reason: '还原代次已失效：旧分析结果已放弃' };
    }
    notifyChange('story_state', { workId: Number(workId), id: Number(chapterId) });
    return result;
  });
}

/** S04：启动分析任务调度（持久化队列执行侧）。先 reconciliation，再事务外领取。 */
let temporalDispatchTimer = null;
function startTemporalDispatcher() {
  if (temporalDispatchTimer) return temporalDispatchTimer;
  try { reconcileOnStart(db, { now: Date.now }); } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'analysis_reconcile_failed', message: `reconciliation 失败：${(e && e.message) || e}` });
  }
  const dispatcher = createDispatcher({
    db: fenceDatabase(db, 'temporal_dispatcher.db'),
    owner: `server-${process.pid}`,
    log: (entry) => log({ level: entry.level || 'info', layer: 'ai', kind: entry.kind || 'job', message: entry.message, context: entry.context }),
    // S04：执行时接回"登记意图那一刻"的追踪上下文（等价于旧 setTimeout 的 ALS 继承），
    // 否则后台分析里的 traceAI('callAI') 会因为拿不到上下文而直接返回（G3c）。
    // 用完即删：上下文只属于这一轮执行，避免映射无限增长或串到其它任务上。
    runAnalysis: (task) => runWithTraceStore(temporalTraceStores.get(task.id), () => {
      try {
        return runTemporalAnalysis(task.work_id, task.chapter_id, { force: false });
      } finally {
        temporalTraceStores.delete(task.id);
      }
    }),
    runImpact: (task) => runWithTraceStore(temporalTraceStores.get(task.id), () => {
      try {
        return runTemporalImpact(task.work_id, task.chapter_id, { refresh: false });
      } finally {
        temporalTraceStores.delete(task.id);
      }
    }),
  });
  temporalDispatchTimer = setInterval(() => {
    // 每次 tick 绑定当时代次：若还原在 tick 中途提交，旧代次的领取/回写都会被围栏拒绝。
    const taskGeneration = currentRestoreGeneration();
    runInRestoreGeneration(taskGeneration, () => dispatcher.drain({ max: 5, rearmDelayMs: 800 })).catch((e) => {
      if (isRestoreFencedError(e)) return;
      log({ level: 'warn', layer: 'ai', kind: 'analysis_dispatch_failed', message: `派发失败：${(e && e.message) || e}` });
    });
  }, 500);
  if (typeof temporalDispatchTimer.unref === 'function') temporalDispatchTimer.unref();
  return temporalDispatchTimer;
}

// ── T3：全下游失效复核（只分析与标记；不得生成后文修订稿）────────────────────
const TEMPORAL_IMPACT_DEBOUNCE_MS = 1200;
const temporalImpactQueue = new Map();

/** 立即执行一次全下游复核（确认后自动触发与作者显式入口共用）。 */
async function runTemporalImpact(workId, chapterId, { refresh = false } = {}) {
  const taskGeneration = activeTaskGeneration();
  return runInRestoreGeneration(taskGeneration, async () => {
    const generate = temporalAnalysisGenerate();
    const result = await TemporalRepair.runImpactAnalysis({
      workId, rootChapterId: chapterId, generate,
      provider: generate ? 'api_config' : 'none',
      model: generate ? String(generate.model || '') : '',
      refresh,
    });
    if (!isRestoreGenerationCurrent(taskGeneration)) {
      return { ok: false, status: 'fenced', work_id: Number(workId), root_chapter_id: Number(chapterId), reason: '还原代次已失效：旧下游复核结果已放弃' };
    }
    if (result && result.ok && !result.reused) notifyChange('story_state', { workId: Number(workId), id: Number(chapterId) });
    return result;
  });
}

/** 确认根事实后的下游复核：防抖 + 同章去重；未开启自动分析的作品不自动消耗模型。 */
function scheduleTemporalImpact(workId, chapterId, { delayMs = TEMPORAL_IMPACT_DEBOUNCE_MS } = {}) {
  const w = Number(workId) || 0;
  const c = Number(chapterId) || 0;
  if (!w || !c) return null;
  try {
    if (!StoryState.Temporal.isTemporalEnabled(w)) return null;
    // 与「保存后自动提取」共用同一开关：关闭自动模型分析的作品不因确认而自动发起复核。
    if (!StoryState.Temporal.getTemporalConfig(w).auto_analysis) return null;
  } catch { return null; }
  const key = `${w}:${c}`;
  if (temporalImpactQueue.has(key)) return temporalImpactQueue.get(key);
  const scheduleGeneration = activeTaskGeneration();
  const timer = setTimeout(() => {
    temporalImpactQueue.delete(key);
    // 定时器归属创建时的代次：等待期间若还原已提交，回调直接失效不启动复核。
    if (!isRestoreGenerationCurrent(scheduleGeneration)) return;
    runInRestoreGeneration(scheduleGeneration, () => runTemporalImpact(w, c)).catch((e) => {
      if (isRestoreFencedError(e)) return;
      log({ level: 'warn', layer: 'ai', kind: 'temporal_impact_failed', message: `确认后的下游复核失败：${(e && e.message) || e}`, context: { work_id: w, chapter_id: c } });
    });
  }, Math.max(0, Number(delayMs) || 0));
  if (typeof timer.unref === 'function') timer.unref();
  temporalImpactQueue.set(key, timer);
  return timer;
}

/**
 * ── P1-12：章序变化必须触发下游失效 ─────────────────────────────────────────────
 * 背景（审计发现）：`earliestOrderDifference`（`ai/story-state/temporal/impact.mjs:154`）
 * 与 `markDownstreamStale`（`:145`）都已实现，但**没有任何生产调用点**——`ensureOrderVersion`
 * 只在保存/确认时被调用，重排后新提交引用新章序，而所有下游 binding 仍是 `valid`、
 * 覆盖表照旧复制，于是 40 章之后的状态与历史**静默错位**，作者看不到任何告警。
 *
 * 这里把两者接起来，并刻意做成"**只在章序真的变了**才动"：
 *   · 写前取一次现有章序版本核心（`before`，未开启时态的作品返回 null → 整段零开销）；
 *   · 写后 `ensureOrderVersion(force)` 落/取新章序版本（顺序没变时它会复用旧行，幂等）；
 *   · 两段章序逐位比较，只有存在差异才 `markDownstreamStale({reason:'order_changed'})`，
 *     并返回最早差异章的指纹供调用方记录日志。
 * 这样"普通正文保存"不会误标 stale（阴性对照见 tests/temporal/03/08 的断言）。
 */
function captureOrderState(workId) {
  const w = Number(workId) || 0;
  if (!w) return null;
  try {
    if (!StoryState.Temporal.isTemporalEnabled(w)) return null;
    const latest = StoryState.Temporal.latestOrderVersion(w);
    const order = StoryState.Temporal.listOrder(w);
    if (Array.isArray(order.diagnostics) && order.diagnostics.length) {
      log({
        level: 'warn', layer: 'ai', kind: 'order_capture_diagnostics',
        message: `章序快照发现异常（work ${w}）：${order.diagnostics.slice(0, 3).map((d) => d.code).join(',')}`,
        context: { work_id: w, diagnostics: order.diagnostics.slice(0, 8) },
      });
    }
    const scenes = {};
    for (const [k, ids] of Object.entries(order.scenes || {})) scenes[k] = Array.isArray(ids) ? ids.slice() : [];
    return {
      workId: w,
      chapters: Array.isArray(order.chapters) ? order.chapters.slice() : [],
      scenes,
      version_id: latest ? String(latest.id || '') : '',
    };
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'order_capture_failed', message: `章序快照失败（work ${w}）：${e.message}`, context: { work_id: w } });
    return null;
  }
}

/** 两套章序快照的最早差异：根章序列在前，其次才是场景子树重排（场景归到其根章的位次）。 */
function earliestOrderSnapshotDifference(before, next) {
  const oldChapters = Array.isArray(before && before.chapters) ? before.chapters : [];
  const newChapters = Array.isArray(next && next.chapters) ? next.chapters : [];
  const rootDiff = StoryState.Temporal.earliestOrderDifference(oldChapters, newChapters);
  const oldScenes = (before && before.scenes) || {};
  const newScenes = (next && next.scenes) || {};
  let sceneIndex = -1;
  for (let i = 0; i < newChapters.length; i += 1) {
    const key = String(newChapters[i]);
    const a = Array.isArray(oldScenes[key]) ? oldScenes[key] : [];
    const b = Array.isArray(newScenes[key]) ? newScenes[key] : [];
    let differs = a.length !== b.length;
    if (!differs) for (let j = 0; j < a.length; j += 1) if (Number(a[j]) !== Number(b[j])) { differs = true; break; }
    if (differs) { sceneIndex = i; break; }
  }
  if (rootDiff && (sceneIndex < 0 || rootDiff.index <= sceneIndex)) {
    return { ...rootDiff, kind: 'chapter' };
  }
  if (sceneIndex >= 0) {
    return {
      index: sceneIndex,
      chapter_id: Number(newChapters[sceneIndex]),
      old_chapter_id: Number(newChapters[sceneIndex]),
      new_chapter_id: Number(newChapters[sceneIndex]),
      kind: 'scene',
    };
  }
  return null;
}

function applyOrderChangeInvalidation(before, { source = 'crud' } = {}) {
  if (!before || !before.workId) return { changed: false, reason: 'not_captured' };
  const w = before.workId;
  try {
    const next = StoryState.Temporal.listOrder(w);
    const after = Array.isArray(next.chapters) ? next.chapters.slice() : [];
    const diff = earliestOrderSnapshotDifference(before, { chapters: after, scenes: next.scenes || {} });
    const nextVersion = withTx(() => {
      // 非 force：顺序未变时复用既有版本（不重复建行、不刷新版本时间）；变了才落新版本。
      const created = StoryState.Temporal.ensureOrderVersion(w);
      if (!diff) return { created, marked: null, synced: null };
      // HEAD 提交也必须指向新章序版本（否则 stateAt/上下文仍按旧章序定位章节，与当前目录分叉）。
      // ensureMainCommit 在章序版本落后时建立只更新 order_version_id 的同步提交并继承绑定清单。
      const synced = StoryState.Temporal.ensureMainCommit(w);
      // 差异点（含）起的章节都可能换了前置集合：例如卷删除后某章移到最前，它原先依赖的后文事实必须失效。
      // invalidationPlan 的 fromIndex 是「从 fromIndex+1 起失效」，所以把 fromChapterId 定位到差异点的前一位；
      // 差异在第 0 位时传 0，表示从章序最开头起全部纳入失效。
      const fromChapterId = diff.index > 0 ? Number(after[diff.index - 1]) : 0;
      const marked = StoryState.Temporal.markDownstreamStale({
        workId: w,
        fromChapterId,
        reason: 'order_changed',
        orderChapters: after,
      });
      return { created, marked, synced };
    });
    const created = nextVersion.created;
    const marked = nextVersion.marked;
    if (!diff) return { changed: false, reason: 'order_same', version_id: String(created && created.id || '') };
    // 计数口径：`markDownstreamStale` 的实际返回是 `{...plan, applied}`，
    // 变更条数在 `applied.changed`（这里做一次兼容归一，避免日志出现 undefined）。
    const changedCount = Number(
      (marked && marked.applied && marked.applied.changed)
      ?? (marked && marked.changed)
      ?? 0
    ) || 0;
    log({
      level: 'info', layer: 'ai', kind: 'order_changed_invalidation',
      message: `章序变化（${source}）：从第 ${diff.index + 1} 位起为 #${diff.chapter_id}（${diff.kind === 'scene' ? '场景重排' : '根章顺序'}），已标记下游失效 ${changedCount} 项`,
      context: {
        work_id: w, source, at_index: diff.index, chapter_id: diff.chapter_id,
        old_chapter_id: diff.old_chapter_id, new_chapter_id: diff.new_chapter_id,
        kind: diff.kind, changed: changedCount, order_version_id: String(created && created.id || ''),
      },
    });
    return {
      changed: true, reason: 'order_changed', version_id: String(created && created.id || ''),
      at_index: diff.index, chapter_id: diff.chapter_id, kind: diff.kind, invalidated: changedCount,
    };
  } catch (e) {
    log({ level: 'warn', layer: 'ai', kind: 'order_invalidation_failed', message: `章序失效标记失败（work ${w}）：${e.message}`, context: { work_id: w, source } });
    return { changed: false, reason: `error:${e.message}` };
  }
}

/**
 * AC-44 旧入口互锁：时态引擎已开启的作品，角色状态 / 人物关系 / 剧情线状态的直接修改
 * 必须携带 chapter_id（生效位置），统一转换为 author_correction 命令；否则拒绝。
 * 未开启作品（默认）直接放行——旧语义完全不变。
 */
function temporalLegacyStateWrite(resource, old, body) {
  const workId = Number(old && old.work_id) || 0;
  if (!workId || !StoryState.Temporal.isTemporalEnabled(workId)) return null;
  const changed = (field) => body[field] !== undefined && String(body[field] ?? '') !== String(old[field] ?? '');
  let corrections = [];
  if (resource === 'characters') {
    if (!changed('status')) return null;
    corrections = [{ kind: 'character', entity_id: String(old.name || ''), predicate: 'status', value: body.status }];
  } else if (resource === 'relations') {
    if (!changed('relation') && !changed('description')) return null;
    const rows = prepare('SELECT id, name FROM characters WHERE id IN (?, ?)').all(old.from_character_id, old.to_character_id);
    const nameOf = (cid) => String((rows.find((r) => Number(r.id) === Number(cid)) || {}).name || '');
    const from = nameOf(old.from_character_id);
    const to = nameOf(old.to_character_id);
    if (!from || !to) return { blocked: true, message: '关系状态更正失败：找不到关系两端的角色名' };
    corrections = [{
      kind: 'relation', from, to,
      label: body.relation !== undefined ? String(body.relation) : String(old.relation || ''),
      ...(body.description !== undefined ? { description: String(body.description) } : {}),
    }];
  } else if (resource === 'plotlines') {
    if (!changed('summary')) return null;
    corrections = [{ kind: 'plotline', entity_id: String(old.title || ''), predicate: 'summary', value: body.summary }];
  } else {
    return null;
  }
  const chapterId = Number(body.chapter_id) || 0;
  if (!chapterId) {
    return { blocked: true, message: '该作品已开启时态故事状态：状态类字段不能直接改旧字段；请携带 chapter_id 指明生效位置（统一更正命令）' };
  }
  const result = StoryState.Temporal.correctAuthorState({ workId, chapterId, corrections, note: '旧入口统一命令化（AC-44）' });
  if (!result || result.ok !== true) {
    return { blocked: true, message: `状态更正未生效：${(result && (result.reason || result.decision)) || '未知原因'}` };
  }
  return { applied: true, binding_id: result.binding_id };
}
function maybeAutoCompressMemory(workId) {
  if (!memoryAutoCompressEnabled()) return null;
  const wid = Number(workId);
  if (!wid) return null;
  try {
    const row = prepare('SELECT summary FROM story_memories WHERE work_id = ? ORDER BY id DESC LIMIT 1').get(wid);
    const summary = String(row?.summary || '');
    if (summary.length <= MEMORY_COMPRESS_HINT) return null;
    // 同一作品已有压缩在跑就不再建：否则每保存一章都会叠一个作业上去。
    for (const j of harnessJobs.values()) {
      if (j.kind === 'compress' && Number(j.workId) === wid && (j.status === 'queued' || j.status === 'running')) {
        return null;
      }
    }
    const job = createHarnessJob('', {
      action: 'compress', kind: 'compress', stage: '自动压缩长期记忆',
      workId: wid, timeout: LONG_AI_TIMEOUT_MS,
      runner: ({ onChunk, signal }) => compressStoryMemory(wid, onChunk, signal).then((s) => ({ summary: s })),
    });
    log({
      level: 'info', layer: 'ai', kind: 'memory_auto_compress_started',
      message: `长期记忆 ${summary.length} 字超过阈值 ${MEMORY_COMPRESS_HINT}，已自动建压缩作业`,
      context: { work_id: wid, job_id: job.id, summary_chars: summary.length }
    });
    return job;
  } catch (e) {
    // 自动压缩失败绝不能影响章节保存本身——它只是锦上添花。
    log({ level: 'warn', layer: 'ai', kind: 'memory_auto_compress_failed', message: `自动压缩未能启动：${e.message}` });
    return null;
  }
}

// ── M13 试点：剧情线/人物弧端点已抽到 server/routes/plotline-routes.mjs ──────────
// 依赖只注入一次；模块内不 import server.js，也不持有可写全局状态（SQL 全走注入的 prepare）。
// 清单外还注入了三个必要原语：readBody（保持「403 先于 body 解析」的顺序）、touchWork
//（写后作废上下文缓存）、plainText（「该章已有正文」判定）——缺任一个都无法行为等价。
const plotlineRoutes = createPlotlineRoutes({
  prepare,
  sendJSON,
  sendError,
  parsePositiveInt,
  isAgentRequest,
  readBody,
  withTransaction,
  getContinuityThresholds,
  resolvePlotlineStallThreshold,
  computePlotlineHealth,
  touchWork,
  plainText,
  // M12：摘要 vs 已确认状态对比（沿用 server.js 既有的 StoryState.Temporal.* 引用方式）
  resolveContextCursor: StoryState.Temporal.resolveContextCursor,
  plotlineStatesOf: StoryState.Temporal.plotlineStatesOf,
});

const outlineBindingRoutes = createOutlineBindingRoutes({
  prepare,
  sendJSON,
  sendError,
  readBody,
  withTransaction,
  parsePositiveInt,
  touchWork,
  isAgentRequest,
});

// ---------- 路由入口 ----------// 统一处理 /api 下的请求：搜索、统计、AI、历史版本、关闭服务、通用 CRUD。
/**
 * 本章契约的原始 JSON 是否损坏（`readContract` 的 safeParse 会把坏 JSON 折成 `{}`，
 * 那与"空契约"在数据层长得一模一样——**读不出来 ≠ 里面没有**）。
 * 返回错误消息或 null；OCB 与手工路径共用，避免两条路径对同一数据的 fail-closed 语义漂移。
 *
 * ⚠ 必须是**顶层函数**：`handleAPI` 内部的 `saveChapterContractWithImpact` 也在用它，
 * 而 `ocbAutopilotBuildContext` 在 `handleAPI` 之外——放到函数内部会让后者 ReferenceError。
 */
function contractJsonCorruptOf(contractRow) {
  if (!contractRow) return null;
  try {
    const rawRow = prepare('SELECT contract_json FROM chapter_contracts WHERE id = ?').get(Number(contractRow.id));
    if (!rawRow) return null;
    JSON.parse(String(rawRow.contract_json || '{}'));
    return null;
  } catch (e) {
    return String(e.message || e);
  }
}

async function handleAPI(req, res, pathname, query) {
  const method = req.method;
  const segments = pathname.split('/').filter(Boolean);
  const resource = segments[1];
  const id = segments[2] ? parseId(segments[2]) : null;

  // NS-012：声明了插件身份但认证失败的请求必须直接拒绝，绝不能落进作者分支。
  const agentChannel = classifyAgentChannel(req);
  if (agentChannel.channel === 'invalid') {
    const drained = await discardUnreadBody(req);
    if (!drained) res.setHeader('Connection', 'close');
    return sendError(res, agentChannel.status || 403, agentChannel.message, { code: agentChannel.code });
  }

  // NS-032 / NS-041：写请求统一在最外层判定 Origin（协议+主机+实际监听端口）；
  // 放在所有路由分派之前，质量审计等独立模块的写入口也走同一份判据。
  // 非写方法在这里不拦（GET/HEAD 的目标 Host 已由 http.createServer 最外层统一校验）。
  const originCheck = checkLocalRequest(req);
  if (!originCheck.ok) {
    const drained = await discardUnreadBody(req);
    if (!drained) res.setHeader('Connection', 'close');
    return sendError(res, 403, `跨源写请求被拒绝：${originCheck.reason || '来源校验未通过'}`, {
      code: originCheck.code || 'FORBIDDEN_WRITE_ORIGIN',
    });
  }

  // P07：健康（进程活着）/ 就绪（可提供完整服务）分离。这两个端点不参与追踪、不要求就绪。
  if (resource === 'health' && segments.length === 2 && method === 'GET') {
    return sendJSON(res, 200, {
      ok: true, service: 'novel-studio', pid: process.pid, port: PORT,
      ready: serviceReady, uptime_s: Math.round(process.uptime()),
    });
  }
  if (resource === 'readiness' && segments.length === 2 && method === 'GET') {
    return sendJSON(res, serviceReady ? 200 : 503, {
      ok: serviceReady, ready: serviceReady, port: PORT,
      reason: readinessState.reason || '', checks: readinessChecks(),
    });
  }
  // 未就绪期间的写请求一律 503：半初始化的服务不能改数据。
  if (!serviceReady && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return sendError(res, 503, `服务尚未就绪（${readinessState.reason || 'initializing'}）：写操作已暂时拒绝，请稍后重试`);
  }

  // ── 质量审计（dsh-novel-quality-auditor，方案 §7）────────────────────────────
  // 独立模块处理：作者通道（创建/状态/启动/取消/校验/合并）与 DSH token 通道
  // （manifest/resources/submissions）。放在最前面是因为它有自己的鉴权与错误码，
  // 不能落进后面"作者/模型"那套副作用的判断里。
  if (resource === 'novel' && segments[2] === 'quality-audits') {
    const handled = await handleQualityAuditRoutes(req, res, segments.slice(2), query, method);
    if (handled) return;
  }

  // 宿主副作用路由集中 fail-closed：这些接口没有“模型提案”语义，
  // 不能因遗漏某个分支而把 X-Novel-Agent 请求当作作者操作放行。
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

  // ── 一键成书（离线确定性实现，方案 P8）─────────────────────────────────────
  // 写操作要求作者通道：面板只应被本机同源页面驱动，避免任意脚本替作者创建 job。
  if (resource === 'one-click-book') {
    if (mutating) {
      const author = requireAuthorChannel(req, '一键成书');
      if (!author.ok) return sendError(res, author.status, author.message);
      // 跨源写请求一律拒绝（与其它写路径同一条边界）。旧离线端点也走这里，
      // 因此"只加作者通道、漏掉 Origin/Host 检查"的历史缺口在本轮一并补齐。
      if (!isLocalRequest(req)) return sendError(res, 403, '跨源请求被拒绝：写操作仅允许本机工坊页面发起');
    }
    // AI 模式（autopilot）先接管新路径；不认识的路径返回 false，继续走旧离线端点。
    // ⚠️ 不能只看返回值：sendJSON 返回 undefined，若只判返回值会**再走一遍旧路由器**，
    // 造成同一请求写两次响应（实测日志 "Cannot write headers after they are sent"）。
    const handledByAutopilot = await autopilot.handle(req, res, segments.slice(2), query, method);
    if (handledByAutopilot || res.headersSent || res.writableEnded) return;
    await handleOneClickBookAPI(req, res, segments.slice(2), query, method);
    return;
  }

  const authorOnlyHostMutation = mutating && (
    resource === 'debug' || resource === 'demo' || resource === 'import' ||
    resource === 'chapter_versions' || resource === 'shutdown' || resource === 'backup' ||
    resource === 'harness' ||
    (resource === 'logs' && method === 'DELETE') ||
    (resource === 'env' && ['open_folder', 'dsh_repo'].includes(segments[2]))
  );
  if (authorOnlyHostMutation) {
    const author = requireAuthorChannel(req, '宿主操作');
    if (!author.ok) return sendError(res, author.status, author.message);
  }

  // 跨源写请求一律拒绝（浏览器页面防护；同源 UI 与无 Origin 的工具调用不受影响）
  if (!isLocalRequest(req)) {
    return sendError(res, 403, '跨源请求被拒绝：写操作仅允许本机工坊页面发起');
  }

  // P03：作者决策类路由的权限矩阵。放在路由分派之前——不能只在 apply 分支检查，
  // 否则 reject / 红线 / 豁免 / 蓝图 / 审稿这些旁路仍然对模型敞开（本轮之前正是如此）。
  const authorOnly = authorOnlyWriteOf(resource, segments, method);
  if (authorOnly) {
    const author = requireAuthorChannel(req, authorOnly.label);
    if (!author.ok) return sendError(res, author.status, author.message);
  }

  // ---------- 🐞 运行追踪（调试录制） ----------
  // 本组接口自身不参与追踪（debug-trace 的 isExcludedPath 排除 /api/debug），
  // 否则「查看追踪」这个动作会不断产生新的追踪数据。
  if (resource === 'debug') {
    const action = segments[2];
    if (method === 'GET' && action === 'state') {
      return sendJSON(res, 200, { ok: true, state: traceState(), config: traceConfigInfo() });
    }
    if (method === 'POST' && action === 'start') {
      // P05：请求体解析失败必须中止——旧写法 `.catch(() => ({}))` 会把畸形 JSON 当成
      // 空对象继续执行，于是"请求失败"与"追踪已开启"可以同时发生。
      const parsed = await readBodyOrError(req, res);
      if (!parsed.ok) return;
      const body = parsed.body;
      const out = startTracing({ from: body?.from || 'ui', work_id: body?.work_id ?? null });
      log({ level: 'info', layer: 'server', kind: 'trace_start', message: `运行追踪已开启（会话 ${out.session_id}）`, context: { session_id: out.session_id } });
      return sendJSON(res, 200, out);
    }
    if (method === 'POST' && action === 'stop') {
      const out = stopTracing('user');
      log({ level: 'info', layer: 'server', kind: 'trace_stop', message: `运行追踪已停止（会话 ${out.session_id || ''}）`, context: { summary: out.summary || null } });
      return sendJSON(res, 200, out);
    }
    if (method === 'POST' && action === 'ping') {
      pingTracing();
      return sendJSON(res, 200, { ok: true, ...traceState() });
    }
    if (method === 'POST' && action === 'op') {
      // 前端上报一次操作的客户端节点、渲染结果与 toast（第 9 题：调用时间 + 代码 + 代码响应）。
      const parsed = await readBodyOrError(req, res);
      if (!parsed.ok) return;
      const body = parsed.body;
      const opId = String(body.op_id || '');
      if (!opId) return sendError(res, 400, '缺少 op_id');
      const before = getOperation(opId, { withNodes: false });
      // force：录制刚停止时前端仍可能上报收尾数据，允许补建记录，避免丢掉前端调用链。
      beginOperation(opId, body.title || '前端操作', { source: 'client', force: true });
      const attached = body.nodes ? attachClientNodes(opId, body.nodes) : null;
      // 幂等保护：同一次操作重复上报（例如停录瞬间在途请求的收尾）不得重复收尾，
      // 否则会把已经结束的操作重新标成 running/done 并多写一条 op-end。
      const alreadySettled = before && before.summary && before.summary.status !== 'running';
      const summary = alreadySettled
        ? before.summary
        : finishOperation(opId, { status: body.status, render: body.render, toast: body.toast });
      return sendJSON(res, 200, { ok: true, attached, summary, deduped: !!alreadySettled });
    }
    if (method === 'GET' && action === 'ops') {
      return sendJSON(res, 200, { ok: true, ops: listOperations(), tools: listToolCalls(), summary: sessionSummary() });
    }
    if (method === 'GET' && action === 'op') {
      const opId = String(query.op_id || '');
      const live = opId ? getOperation(opId) : null;
      if (live) return sendJSON(res, 200, { ok: true, source: 'live', ...live });
      // 不在内存中（已停止录制或已被淘汰）→ 回退到会话文件
      const file = String(query.file || '');
      const session = file ? readSession(file) : null;
      const found = session ? session.ops.find((o) => o.opId === opId) : null;
      if (!found) return sendError(res, 404, '未找到该操作记录');
      return sendJSON(res, 200, { ok: true, source: 'file', file: session.file, summary: found.summary, nodes: found.nodes });
    }
    if (method === 'GET' && action === 'sessions') {
      return sendJSON(res, 200, { ok: true, sessions: listSessions(), dir: DEBUG_DIR });
    }
    if (method === 'GET' && action === 'session') {
      const session = readSession(String(query.file || ''), { nodeLimit: Number(query.node_limit) || 0 });
      if (!session) return sendError(res, 404, '未找到该录制文件');
      return sendJSON(res, 200, { ok: true, ...session });
    }
    if (method === 'DELETE' && action === 'purge') {
      const out = purgeSessions();
      return sendJSON(res, 200, { ok: out.ok !== false, ...out });
    }
    if (method === 'GET' && action === 'stream') {
      // SSE 实时推送录制中的节点流（未录制时也保持连接，便于前端一次连接用到底）。
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const send = (batch) => {
        if (res.destroyed) return;
        for (const item of batch) {
          try {
            res.write(`data: ${JSON.stringify(item)}\n\n`);
          } catch (_) { /* 客户端已断开 */ }
        }
      };
      const unsubscribe = subscribeStream(send);
      res.write(`data: ${JSON.stringify({ type: 'hello', state: traceState() })}\n\n`);
      const beat = setInterval(() => {
        if (res.destroyed) return;
        try {
          res.write(': ping\n\n');
        } catch (_) { /* 忽略 */ }
      }, 20000);
      if (typeof beat.unref === 'function') beat.unref();
      const cleanup = () => {
        clearInterval(beat);
        unsubscribe();
      };
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }
    return sendError(res, 404, `未知的调试接口：${action || ''}`);
  }

  if (resource === 'search' && method === 'GET') {
    // P11：非法 work_id 不再退化成"全库检索"。给了就必须是正整数。
    let workId = null;
    if (query.work_id !== undefined && String(query.work_id).trim() !== '') {
      workId = parsePositiveInt(query.work_id);
      if (workId === null) return sendError(res, 400, 'work_id 必须是正整数');
    }
    const base = timed('server', '关键词检索（search）', () => search(query.q || '', workId), SLOW_REQUEST_MS);
    // 关键词检索 + OpenViking 语义检索合并返回（novel_lookup 与全局搜索共用）。
    const semantic = await timedAsync('sync', 'OpenViking 语义检索（semanticSearchMerge）', () => semanticSearchMerge(query.q || '', workId), 1000);
    // T5（AC-32）：可选 chapter_id —— 启用作品上把检索结果同样收进「截至该章」的时态边界：
    // 章节桶按章序过滤；角色/剧情线/关系桶改用「截至本章」的时态登记与状态；语义命中按 URI 里的章节号过滤。
    const cursor = workId ? temporalToolCursorOf(workId, query) : null;
    if (!cursor) return sendJSON(res, 200, { ...base, semantic });
    let chaptersHidden = 0;
    const chaptersKept = [];
    for (const c of base.chapters || []) {
      const idx = cursor.orderIndexById.get(String(c.id));
      if (idx === undefined || cursor.lastVisibleIndex < 0 || idx > cursor.lastVisibleIndex) chaptersHidden += 1;
      else chaptersKept.push(c);
    }
    const knownNames = StoryState.Temporal.knownCharacterNamesOf(cursor);
    const overlay = StoryState.Temporal.characterOverlayOf(cursor);
    let charsHidden = 0;
    const charsKept = [];
    for (const c of base.characters || []) {
      if (!knownNames.has(String(c.name))) { charsHidden += 1; continue; }
      const st = overlay.get(String(c.name));
      const parts = st ? [
        st.status || (st.alive === true ? '存活' : st.alive === false ? '已故' : ''),
        st.condition, st.location,
      ].filter(Boolean) : [];
      charsKept.push({ ...c, status: parts.join(' / '), status_source: 'temporal' });
    }
    const plotStates = StoryState.Temporal.plotlineStatesOf(cursor);
    let plotlinesHidden = 0;
    const plotlinesKept = [];
    for (const p of base.plotlines || []) {
      const st = plotStates.get(String(p.id));
      if (!st) { plotlinesHidden += 1; continue; }
      plotlinesKept.push({ ...p, summary: '', state: String(st.state || ''), summary_source: 'temporal' });
    }
    const relTemporal = StoryState.Temporal.relationsForNames(cursor, [...knownNames]);
    const relByKey = new Map(relTemporal.rows.map((r) => [`${r.from}|${r.to}`, r]));
    let relationsHidden = 0;
    const relationsKept = [];
    for (const r of base.relations || []) {
      const key = `${r.from_name}|${r.to_name}`;
      const t = relByKey.get(key);
      if (!t) { relationsHidden += 1; continue; }
      relationsKept.push({ ...r, relation: t.relation || r.relation, description: t.description, description_source: 'temporal' });
    }
    // 语义命中：URI 形如 <workDir>/chapters/<id>.md —— 按章序过滤未来章与未确认索引残留。
    let semanticHidden = 0;
    let semanticOut = semantic;
    if (semantic && Array.isArray(semantic.hits) && semantic.hits.length) {
      const kept = [];
      for (const hit of semantic.hits) {
        const m = String(hit.uri || '').match(/\/chapters\/(\d+)\.md$/);
        if (!m) { kept.push(hit); continue; }
        const idx = cursor.orderIndexById.get(String(m[1]));
        const future = idx === undefined || cursor.lastVisibleIndex < 0 || idx > cursor.lastVisibleIndex;
        const stale = cursor.pendingOnBoundary && String(m[1]) === String(cursor.chapter_id);
        if (future || stale) { semanticHidden += 1; continue; }
        kept.push(hit);
      }
      if (semanticHidden) semanticOut = { ...semantic, hits: kept, temporal_filtered: { kind: 'search', dropped: semanticHidden } };
    }
    return sendJSON(res, 200, {
      ...base,
      chapters: chaptersKept, characters: charsKept, plotlines: plotlinesKept, relations: relationsKept,
      semantic: semanticOut,
      temporal_filter: {
        ...temporalToolFilterMetaOf(cursor, chaptersHidden + charsHidden + plotlinesHidden + relationsHidden),
        chapters_hidden: chaptersHidden, characters_hidden: charsHidden,
        plotlines_hidden: plotlinesHidden, relations_hidden: relationsHidden,
        semantic_hidden: semanticHidden,
        note: 'terms/world_entries 为作品级设定（无章节归属），未按章过滤',
      },
    });
  }

  if (resource === 'stats' && method === 'GET') {
    const workId = query.work_id ? Number(query.work_id) : null;
    const stats = {};
    for (const [key, table] of Object.entries({
      chapters: 'chapters', terms: 'terms', characters: 'characters',
      plotlines: 'plotlines', volumes: 'volumes'
    })) {
      const row = workId
        ? prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE work_id = ?`).get(workId)
        : prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
      stats[key] = row.c;
    }
    return sendJSON(res, 200, stats);
  }

  // 示例小说演示数据：一键导入/删除（UI 在“我的作品”页）
  if (resource === 'demo' && method === 'GET' && segments[2] === 'status') {
    const row = demoFindWork(DEMO_TITLE);
    return sendJSON(res, 200, { ok: true, exists: !!row, title: DEMO_TITLE, work_id: row ? row.id : null });
  }
  if (resource === 'demo' && method === 'POST' && segments[2] === 'install') {
    const body = await readBody(req);
    try {
      const result = installDemo(body.force === true);
      const demo = demoFindWork(DEMO_TITLE);
      if (demo) syncWorkFull(demo.id).then(() => {}).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `示例作品同步失败：${e.message}` }));
      return sendJSON(res, 201, { ok: true, ...result });
    } catch (e) {
      const status = /已存在|重新导入/.test(e.message) ? 409 : 500;
      return sendError(res, status, e.message);
    }
  }
  if (resource === 'demo' && method === 'POST' && segments[2] === 'remove') {
    const demo = demoFindWork(DEMO_TITLE);
    const removed = deleteDemoWork(DEMO_TITLE);
    if (removed && demo) removeWorkFromMemory(demo.id).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `示例作品目录移除失败：${e.message}` }));
    return sendJSON(res, 200, { ok: true, removed });
  }

  // R12：导入后「分析并重建创作状态」（可选流程；抽取由调用方按批执行，宿主不做模型调用）。
  // 必须放在 /api/import 的 POST 之前：否则 rebuild 子路径会被「导入文件」处理器抢走。
  if (resource === 'import' && segments[2] === 'rebuild') {
    const handled = await handleImportRebuildRoute({ segments, method, query, req, res });
    if (handled !== false) return handled;
    return sendError(res, 404, '未知的重建接口（可用：plan / status / record / confirm / cancel）');
  }

  // 导入：TXT/Markdown 文本 或 EPUB（base64），新建作品并自动拆章。
  // R12：导入文件是**不可信输入**——先过 ai/import/guard.mjs 的安全校验（大小/编码/路径/压缩比/symlink），
  // 再解析（不联网、不执行脚本、不解压到磁盘），最后在**单个事务**里写入（失败不产生半导入状态）。
  if (resource === 'import' && method === 'POST' && !segments[2]) { // 子路径（rebuild/…）上面已处理
    const body = await readBody(req);
    let title = asString(body.title, '');
    let chapters = [];
    const audit = { guard_version: ImportGuard.IMPORT_GUARD_VERSION };
    try {
      // NS-024：类型错误不得被 String() 强转成垃圾正文（null/对象/数字 → 400，无写入）。
      if (body.base64 !== undefined && typeof body.base64 !== 'string') {
        return sendError(res, 400, 'base64 必须是字符串');
      }
      if (body.text !== undefined && typeof body.text !== 'string') {
        return sendError(res, 400, 'text 必须是字符串');
      }
      if (body.base64) {
        const b64 = body.base64;
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
          return sendError(res, 400, '文件不是有效的 base64/EPUB');
        }
        const bin = Buffer.from(b64, 'base64');
        if (bin.length > ImportGuard.IMPORT_LIMITS.max_file_bytes) {
          return sendError(res, 413, `EPUB 文件过大（上限 ${Math.round(ImportGuard.IMPORT_LIMITS.max_file_bytes / 1024 / 1024)}MB）`);
        }
        const epub = parseEpub(bin);
        title = title || epub.title;
        chapters = epub.chapters;
        audit.format = 'epub';
        audit.bytes = bin.length;
      } else if (body.text !== undefined) {
        const text = ImportGuard.assertImportText(body.text);
        const parsed = parseTextDocument(text);
        chapters = parsed.chapters;
        if (!title && parsed.title) title = parsed.title;
        audit.format = 'text';
        audit.chars = text.length;
      } else {
        return sendError(res, 400, '缺少 text 或 base64');
      }
      const stats = ImportGuard.assertChapters(chapters);
      audit.chapters = stats.chapters;
      audit.chars = stats.chars;
    } catch (e) {
      return sendError(res, 400, `解析失败：${e.message}`);
    }
    const safeTitle = title.slice(0, ImportGuard.IMPORT_LIMITS.max_title_chars);
    try {
      const workId = importWorkFromChapters(safeTitle, chapters, '由导入文件创建');
      syncWorkFull(workId).then(() => {}).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `导入作品同步失败（work ${workId}）：${e.message}` }));
      return sendJSON(res, 201, { ok: true, work_id: workId, title: safeTitle || '导入的作品', chapters: chapters.length, guard: audit });
    } catch (e) {
      const status = /作品名称不能为空/.test(e.message) ? 400 : 500;
      return sendError(res, status, `写入失败：${e.message}`);
    }
  }

  // R12：导入安全判据（只读）——把「拦什么、按什么口径拦」暴露成可审计的口径表。
  if (resource === 'import' && method === 'GET' && segments[2] === 'guard') {
    return sendJSON(res, 200, { ok: true, version: ImportGuard.IMPORT_GUARD_VERSION, limits: ImportGuard.IMPORT_LIMITS, rules: ImportGuard.IMPORT_RULES });
  }

  // 导出：整书 TXT / 整书 Markdown / 单章 TXT（浏览器直接下载）。
  if (resource === 'export' && method === 'GET') {
    const fmt = segments[2];
    const workId = Number(query.work_id) || null;
    const chapterId = Number(query.chapter_id) || null;
    let text = null;
    let fileName = 'novel.txt';
    if (fmt === 'txt' && workId) {
      text = timed('server', '整书 TXT 导出（buildWorkExport）', () => buildWorkExport(workId, 'txt'), SLOW_REQUEST_MS);
      const work = prepare('SELECT title FROM works WHERE id = ?').get(workId);
      if (work) fileName = `${work.title || 'novel'}.txt`;
    } else if (fmt === 'md' && workId) {
      text = timed('server', '整书 Markdown 导出（buildWorkExport）', () => buildWorkExport(workId, 'md'), SLOW_REQUEST_MS);
      const work = prepare('SELECT title FROM works WHERE id = ?').get(workId);
      if (work) fileName = `${work.title || 'novel'}.md`;
    } else if (fmt === 'txt' && chapterId) {
      text = timed('server', '单章 TXT 导出（buildChapterExport）', () => buildChapterExport(chapterId), SLOW_REQUEST_MS);
      const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
      if (chapter) fileName = `${chapter.title || 'chapter'}.txt`;
    }
    if (text === null) return sendError(res, 404, '导出对象不存在或格式不支持');
    const encoded = encodeURIComponent(fileName).replace(/['()]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store'
    });
    res.end(text);
    return;
  }

  // AI 上下文：角色卡 / 世界观 / 作者注（+ OpenViking 语义召回层）
  //
  // P2 起，**提示词里实际使用的那段文本**不再由前端拼装，而是走与 /api/novel/context
  // 完全相同的唯一装配器（ai/context/assembler.mjs，经 buildNovelContext）。
  // 原因（契约 I5/I6）：前端 aiContextBlock 的拼装没有任何预算——压力数据下同一章
  // 它喂进去约 7.4 万字，而受预算约束的路径只有 2.4 万字；两条路径渲染同一份数据
  // 却差 3 倍，是上下文质量最大的结构性缺口。
  //
  // buildAIContext 的结构化字段继续返回：界面的「上下文预览」面板仍在用它（需要更细的字段）。
  if (resource === 'ai_context' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const ctx = timed('server', 'AI 上下文装配（buildAIContext）', () => buildAIContext(chapterId), SLOW_REQUEST_MS);
    if (!ctx) return sendError(res, 404, '章节不存在');
    // 语义召回随 AI 上下文一起注入正文写作提示词；复用 buildAIContext 已加载的章节行，避免二次查询。
    // 先调用一次把召回微缓存焐热，随后的 buildNovelContext 会命中同一个键。
    let recall = { enabled: false, status: 'disabled', hits: [] };
    try {
      recall = await getSemanticRecall(ctx.work.id, ctx._chapter || null);
    } catch (_) { /* 召回失败不阻塞 */ }
    recall = revalidateRecallForHost(recall, ctx.work.id, ctx._chapter || null);
    const workId = ctx.work.id;
    delete ctx._chapter; // 内部字段不外泄给前端

    // C4：方向参数进入两条装配端点（GET 用 URLSearchParams 编码；direction 上限 400 码点）。
    // 方向只影响资料召回与索引候选发现，不改变正典查询。
    const direction = normalizeDirection(query.direction);
    const libraryRecallPhase = normalizeLibraryRecallPhase(query.library_recall_phase);
    const directionSource = normalizeDirectionSource(query.direction_source);
    const requestId = normalizeRequestId(query.request_id);

    // 预算内的分层装配：与 /api/novel/context 共用同一份缓存与实现（契约 I5/I6）。
    // 缓存键含 phase + direction 哈希（无方向且 default 时与旧键逐字节相同）——
    // 两条端点因此共享同一份缓存，不会各召回一次（C3 约束）。
    // T5：与 /api/novel/context 完全相同的时态参数与缓存后缀规则（两条端点共享缓存，不串线/不串视角）。
    const temporalParams = temporalContextParamsOf(query);
    // P1-07：与 /api/novel/context 同口径的通道能力参数（默认有工具；tools=0 表示直连通道）。
    const noTools = String(query.tools || '') === '0';
    // 规划轮跳层（2026-10-04）：omit_layers=blueprint 表示"这一轮是在重新规划"。
    const omitLayers = normalizeOmitLayers(query.omit_layers);
    // 阶段（E02）：draft / verify_style / rewrite —— 决定编辑能力注入哪一版文本。
    const stage = normalizeStage(query.stage);
    const cacheKey = contextCacheKeyOf({ workId, chapterId, mode: 'full', phase: libraryRecallPhase, directionHash: directionHashOf(direction) })
      + temporalCacheSuffixOf(workId, temporalParams)
      + perspectiveCacheSuffixOf(temporalParams.perspective)
      + (noTools ? '|notools' : '')
      + omitLayersCacheSuffix(omitLayers)
      + stageCacheSuffix(stage);
    let budgeted = cacheGetContext(cacheKey, workId);
    if (budgeted === undefined) {
      budgeted = await buildNovelContext(workId, chapterId, 'full', {
        direction, directionSource, libraryRecallPhase, requestId,
        toolsAvailable: !noTools,
        omitLayers,
        stage,
        boundary: temporalParams.boundary || undefined,
        commitId: temporalParams.commitId || undefined,
        worldlineId: temporalParams.worldlineId === null ? undefined : temporalParams.worldlineId,
        perspective: temporalParams.perspective,
        povCharacterId: temporalParams.povCharacterId || undefined,
      });
      if (budgeted) cacheSetContext(cacheKey, budgeted, workId);
    }

    return sendJSON(res, 200, {
      ...ctx,
      semantic_recall: {
        enabled: recall.enabled,
        status: recall.status,
        // D8-#5：与 buildNovelContext 同源（recallGapReason）——界面看到的缺口判定必须与
        // 实际插进提示词的占位一致，否则会出现"界面说正常、模型却收到了缺口说明"。
        gap: Boolean(recallGapReason(recall)),
        gap_reason: recallGapReason(recall),
        hits: recall.hits || [],
        omitted: recall.omitted || []
      },
      // 与 /api/novel/context 同源（buildNovelContext 的 additive 字段原样转发）。
      library_recall: budgeted ? budgeted.library_recall : { enabled: false, status: 'unknown', hits: [] },
      // A/C/D/E（additive）：检索审计与计划摘要（旧消费方可忽略；计数口径见 buildNovelContext）。
      retrieval_stats: budgeted ? budgeted.retrieval_stats : null,
      retrieval_plan: budgeted ? budgeted.retrieval_plan : null,
      // 提示词使用的分层文本（前端 aiContextBlock 直接采用它），以及配套的裁剪清单
      assembled: budgeted ? budgeted.assembled : '',
      context_manifest: budgeted ? budgeted.context_manifest : [],
      context_overflow: budgeted ? budgeted.context_overflow : null,
      context_stats: budgeted ? budgeted.context_stats : null,
      // 与 /api/novel/context 同源（同一次装配）：主成文路径也要能回答
      // "这份上下文是哪一次调用、完整性如何"。
      context_id: budgeted ? budgeted.context_id : '',
      context_request_id: budgeted ? budgeted.context_request_id : '',
      context_integrity: budgeted ? budgeted.context_integrity : null,
      context_envelope: budgeted ? budgeted.context_envelope : null,
      // E02（2026-10-09，additive）：直连通道也要能回答"这一轮注入了哪一版编辑规则"
      // （阶段/hash/来源）。少了它，直连与 Harness 的"同阶段等价"只能靠读源码判断，
      // 而两条通道各自算一份规则块正是 E02 要防的漂移。
      edit_rules: budgeted ? budgeted.edit_rules : null,
      // 2026-12-19（additive，契约 §3）：题材契约 / 叙事块 / 作者反馈。
      // 取自同一次分层装配结果（与 /api/novel/context 同源）；不进 assembled、不改层预算。
      genre_contract: budgeted ? budgeted.genre_contract : ctx.genre_contract,
      narrative_blocks: budgeted ? budgeted.narrative_blocks : ctx.narrative_blocks,
      canon_feedback: budgeted ? budgeted.canon_feedback : ctx.canon_feedback
    });
  }

  // 长期记忆 / 故事摘要
  if (resource === 'story_memory' && method === 'POST' && segments[2] === 'compress') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    try {
      const summary = await withHarnessSlot(() => compressStoryMemory(workId));
      notifyChange('story_memory', { workId, id: workId });
      return sendJSON(res, 200, { ok: true, summary });
    } catch (e) {
      const status = e.status === 429 ? 429 : (e.code === 'RESTORE_FENCED' ? 409 : (/作品不存在/.test(e.message) ? 404 : 502));
      return sendError(res, status, e.message);
    }
  }
  if (resource === 'story_memory' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (segments[2] === 'versions') {
      return sendJSON(res, 200, { work_id: workId, versions: listMemoryVersions(workId) });
    }
    const through = Number(query.through_chapter_index);
    const hasThrough = Number.isFinite(through);
    const pendingRows = prepare("SELECT summary, delta, note FROM story_memory_proposals WHERE work_id = ? AND status = 'pending' ORDER BY id ASC").all(workId);
    const pendingText = pendingRows
      .filter((row) => {
        if (!hasThrough) return true;
        const match = String(row.note || '').match(/chapter\s+(\d+)/i);
        return match && Number(match[1]) <= through + 1;
      })
      .map((row) => asString(row.delta || row.summary, '').trim())
      .filter(Boolean);
    const baseSummary = getStoryMemory(workId);
    const degraded = process.env.NOVELSTUDIO_OV_DISABLED === '1' || !ovEffectiveEnabled(workId);
    const visibleSegments = listStoryMemorySegments(workId, through);
    const scopedBase = hasThrough ? visibleSegments.map((segment) => segment.summary).filter(Boolean).join('\n') : baseSummary;
    const summary = pendingText.length
      ? [scopedBase, ...pendingText].filter(Boolean).join('\n')
      : scopedBase;
    return sendJSON(res, 200, {
      work_id: workId, summary, pending: pendingText.length > 0 || degraded,
      segments: visibleSegments,
      degraded,
    });
  }
  if (resource === 'story_memory' && method === 'POST' && segments[2] === 'rollback') {
    // P02：回滚会**直接替换正式记忆**，没有"提案"语义，因此只允许作者通道。
    // 权限矩阵里已登记同一条规则；这里再显式判一次，避免以后调整表时漏掉这条直接写入。
    const author = requireAuthorChannel(req, '长期记忆回滚');
    if (!author.ok) return sendError(res, author.status, author.message);
    const body = await readBody(req);
    const versionId = parsePositiveInt(body.version_id);
    if (versionId === null) return sendError(res, 400, 'version_id 必须是正整数');
    const declaredWork = body.work_id ?? query.work_id;
    const expectedWorkId = declaredWork === undefined || declaredWork === null || declaredWork === ''
      ? null : parsePositiveInt(declaredWork);
    if (expectedWorkId === null && declaredWork !== undefined && declaredWork !== null && declaredWork !== '') {
      return sendError(res, 400, 'work_id 必须是正整数');
    }
    try {
      // 版本归属校验 + 记忆恢复 + 版本记录新增都在同一个事务里（TOCTOU 也一并关掉）。
      const result = withTx(() => rollbackMemory(versionId, { expectedWorkId }));
      notifyChange('story_memory', { workId: result.work_id, id: result.work_id });
      return sendJSON(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendError(res, e.code === 'MEMORY_VERSION_NOT_FOUND' ? 404 : 400, e.message);
    }
  }
  if (resource === 'story_memory' && method === 'PUT') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    // headless 生成任务先落提案（作者确认后写入并留版本快照）。
    // P1-09：与 /api/novel/events 同一纪律——**模型通道强制提案**，不接受插件自报 proposed=false。
    const agentChannel = isAgentRequest(req);
    if (body.proposed === true || agentChannel) {
      const result = addMemoryProposal(workId, {
        summary: asString(body.summary, ''),
        delta: asString(body.delta, ''),
        note: agentChannel && body.proposed !== true
          ? '模型通道：服务端强制落提案（不接受插件自报的 proposed=false）'
          : asString(body.note, 'dsh 创作插件提案'),
        // 来源标记必须随提案落库：作者点「采纳」时再判闸，靠的就是这个字段。
        // 不带标记的调用方（作者/历史路径）落空串，采纳时按普通提案处理。
        guard: asString(body.guard, '')
      });
      return sendJSON(res, 200, { ok: true, ...result, work_id: workId, forced_proposal: agentChannel && body.proposed !== true });
    }
    // summary 直接提交；或 delta 增量：与当前摘要做安全拼接（语义压缩由调用方模型完成）。
    let summary = asString(body.summary, '');
    if (!summary && body.delta) {
      summary = mergeMemoryDraft(getStoryMemory(workId), asString(body.delta, ''));
    }
    // D8-#3 续：**模型自压缩**也走同一零损失护栏。判据是纯函数（needsAgentMemoryGuard），
    // 语义为「工具显式标记来源 + 传了 summary」；作者手改、delta 追加不在本防区。
    // 提案路径（`proposed:true`）在此**不设闸**——提案先落库、不碰正式账本，闸设在
    // `settleProposals` 的作者采纳那一刻，且只对带 `guard` 标记的提案生效。
    if (needsAgentMemoryGuard(body)) {
      const verdict = agentMemoryGuardOf(workId, summary);
      if (!verdict.ok) {
        log({
          level: 'warn', layer: 'ai', kind: 'memory_update_guard_rejected',
          message: `模型提交的长期记忆未通过零损失护栏，**未落库**：${verdict.reasons.join('；')}`,
          context: {
            work_id: workId, length: verdict.guard.length,
            missing: verdict.guard.missing.slice(0, 20),
            invented: verdict.invention.invented.slice(0, 20),
            checked: verdict.guard.checked
          }
        });
        // 409 而不是 400：这不是请求格式错，而是内容没过**可修正**的质量闸——
        // 错误文本必须带上缺失名单与逃生口，模型才能在一轮内改好（多花一轮就是成本）。
        return sendError(res, 409,
          `长期记忆未通过零损失护栏（未落库）：${verdict.reasons.join('；')}。`
          + '请把上述出场角色/世界观词条补回摘要后重交一次；若确实装不下，改传 delta（安全追加，不会丢人）。');
      }
      if (verdict.inventionAction === 'allow') {
        log({
          level: 'warn', layer: 'ai', kind: 'memory_update_invented_allowed',
          message: `模型提交的长期记忆提到了 ${verdict.invention.invented.length} 个未出场角色，按既定策略**放行**（未拦落库）`,
          context: { work_id: workId, invented: verdict.invention.invented.slice(0, 20) }
        });
      }
    }
    const result = saveStoryMemory(workId, summary, {
      source: body.source || 'manual',
      note: body.note || ''
    });
    // 记忆段按十章窗口登记，旧 summary 仍是兼容总览；段记录带来源章 id，便于回查。
    try {
      // 作者直接替换整份摘要时，旧分段不再代表当前文本。清空后按新摘要重新登记，
      // 防止早期章节继续看到后来才写入的全书摘要。
      if (body.summary && body.proposed !== true && !agentChannel) {
        prepare('DELETE FROM story_memory_segments WHERE work_id = ?').run(workId);
      }
      ensureMemorySegmentsFromSummary(workId, summary);
    } catch (e) { log({ level: 'warn', layer: 'db', kind: 'memory_segment_failed', message: `长期记忆分段登记失败：${e.message}` }); }
    notifyChange('story_memory', { workId, id: workId });
    return sendJSON(res, 200, {
      ...result, work_id: workId,
      memory_status: { pending: true, degraded: process.env.NOVELSTUDIO_OV_DISABLED === '1' || !ovEffectiveEnabled(workId) },
    });
  }


/**
 * 确定性故事状态内核的路由处理器（PHASE 1–14 的宿主侧接口）。
 *
 * 为什么单独抽成函数：主路由已经很长，把 17 条端点塞进去会让「哪里是宿主、哪里是插件面」
 * 不可读。这里集中处理 `/api/novel/story_state`（开关与总览）与 `/api/novel/state/*`
 * （状态读写、预检、校验、契约、提案、快照、回滚、质量）。
 *
 * 三条纪律（与插件侧一致）：
 *   ① 所有写入都返回**明确结论**（applied / stale / rejected / error），不用异常表达业务结果；
 *   ② 提案应用是**单事务**（陈旧检查 → 快照 → ops → 标记），失败整体回滚；
 *   ③ 开关关闭时读接口返回 `enabled:false` 与空状态，`enabled:true` 由作者显式打开——
 *      不因为"机制实现了"就把任何作品接进来。
 */
/**
 * R12：导入后「分析并重建创作状态」的路由处理器（可选流程；不强制付费分析）。
 *
 * 分工（这是本流程的关键设计）：
 *   - 宿主负责：批次规划与基线指纹、进度与状态、结果记录（schema/证据校验 → 候选草稿）、
 *     作者确认（逐批短事务写入既有提案设施）、取消与恢复。
 *   - **模型抽取由调用方按批执行**（作者界面 / 工具 / 脚本），本处理器不做任何模型调用——
 *     因此「规划 / 进度 / 记录 / 确认 / 取消」全链路可离线跑通，默认零计费。
 * 五条端点：plan / status / record / confirm / cancel（均在 /api/import/rebuild/* 下）。
 */
async function handleImportRebuildRoute({ segments, method, query, req, res }) {
  const leaf = segments[3] || '';
  const workIdOf = (v) => Number(v) || 0;
  const plainChapters = (workId) => RebuildStore.chaptersOfWork(workId)
    .map((c) => ({ ...c, content: htmlToPlain(c.content) }));

  // 当前批次与库里基线的比对（GET 只算不改；plan/record/confirm 才写库）。
  const computeStates = (run, batches, plan) => {
    const prev = batches.map((b) => ({ batch_index: b.batch_index, baseline_hash: b.baseline_hash, chapter_hashes: b.chapter_hashes, status: b.status }));
    const states = ImportRebuild.compareBatches(prev, plan);
    const byIndex = new Map(batches.map((b) => [Number(b.batch_index), b]));
    const out = plan.map((p) => {
      const b = byIndex.get(Number(p.index)) || null;
      const st = states.get(p.index) || { state: 'pending', reason: '' };
      const dbStatus = b ? b.status : 'missing';
      // 库里已是 confirmed 但基线不匹配 → 依然报 stale（正文/配置变了，确认过的结果也不再可信）。
      const state = (dbStatus === 'confirmed' && st.state === 'reuse') ? 'reuse' : st.state;
      return {
        batch_index: p.index, chapter_ids: p.chapter_ids, chapter_indexes: p.chapter_indexes,
        chars: p.chars, baseline_hash: p.baseline_hash,
        db_status: dbStatus, state,
        reason: st.reason,
        result_hash: b ? b.result_hash : '', attempts: b ? b.attempts : 0,
        proposals: b ? b.proposals.length : 0, proposal_ids: b ? b.proposal_ids : [],
        error: b ? b.error : '',
      };
    });
    const counts = { reuse: 0, stale: 0, pending: 0 };
    for (const x of out) counts[x.state] = (counts[x.state] || 0) + 1;
    return { batches: out, counts };
  };

  // ── 状态（只读，可审计）────────────────────────────────────────────────
  if (method === 'GET' && leaf === 'status') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const run = query.run_id ? RebuildStore.getRun(Number(query.run_id)) : RebuildStore.latestRunFor(workId);
    if (!run) return sendJSON(res, 200, { ok: true, work_id: workId, run: null, batches: [], progress: null, rules: ImportRebuild.REBUILD_RULES, limits: ImportRebuild.REBUILD_LIMITS });
    if (Number(run.work_id) !== Number(workId)) return sendError(res, 400, 'run 不属于该作品');
    const chapters = plainChapters(workId);
    const plan = ImportRebuild.planBatches(chapters, { batchSize: run.batch_size, route: run.route, extractorVersion: run.extractor_version, schemaVersion: run.schema_version, categories: run.categories });
    const states = computeStates(run, RebuildStore.listBatches(run.id), plan);
    return sendJSON(res, 200, {
      ok: true, work_id: workId, run,
      batches: states.batches, counts: states.counts,
      progress: RebuildStore.progressOf(run.id),
      categories: ImportRebuild.REBUILD_CATEGORIES,
      rules: ImportRebuild.REBUILD_RULES, limits: ImportRebuild.REBUILD_LIMITS,
      extractor_version: ImportRebuild.REBUILD_EXTRACTOR_VERSION, schema_version: ImportRebuild.REBUILD_SCHEMA_VERSION,
    });
  }

  // ── 规划 / 恢复 ─────────────────────────────────────────────────────────
  if (method === 'POST' && leaf === 'plan') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!RebuildStore.workExists(workId)) return sendError(res, 404, '作品不存在');
    const chapters = plainChapters(workId);
    if (!chapters.length) return sendError(res, 400, '作品里没有章节，无可重建内容');
    const resumeRun = body.run_id ? RebuildStore.getRun(Number(body.run_id)) : null;
    if (body.run_id && !resumeRun) return sendError(res, 404, '重建运行不存在');
    if (resumeRun && Number(resumeRun.work_id) !== Number(workId)) return sendError(res, 400, 'run 不属于该作品');

    const route = resumeRun ? resumeRun.route : ImportRebuild.normalizeRoute({ model: asString(body.model, ''), reasoning_effort: asString(body.reasoning_effort, '') });
    const categories = resumeRun ? resumeRun.categories : (Array.isArray(body.categories) && body.categories.length ? body.categories : ImportRebuild.REBUILD_CATEGORY_KEYS);
    const batchSize = resumeRun ? resumeRun.batch_size : (Number(body.batch_size) || ImportRebuild.REBUILD_LIMITS.max_chapters_per_batch);
    const plan = ImportRebuild.planBatches(chapters, { batchSize, route, categories });

    let run = resumeRun;
    if (!run) {
      run = RebuildStore.createRun({
        workId, status: 'planned', route,
        extractorVersion: ImportRebuild.REBUILD_EXTRACTOR_VERSION, schemaVersion: ImportRebuild.REBUILD_SCHEMA_VERSION,
        categories, batchSize: Math.min(Number(batchSize) || ImportRebuild.REBUILD_LIMITS.max_chapters_per_batch, ImportRebuild.REBUILD_LIMITS.max_chapters_per_batch),
        note: asString(body.note, ''), createdBy: 'author',
      });
      for (const b of plan) {
        RebuildStore.createBatch({ runId: run.id, workId, index: b.index, chapterIds: b.chapter_ids, chapterIndexes: b.chapter_indexes, chapterHashes: b.chapter_hashes, chars: b.chars, baseline: b.baseline, baselineHash: b.baseline_hash });
      }
    } else {
      // 恢复：新出现的批次补建；已存在但基线不匹配的标 stale（旧结果保留，可阅读、不可复用）。
      const existing = RebuildStore.listBatches(run.id);
      const byIndex = new Map(existing.map((b) => [Number(b.batch_index), b]));
      for (const b of plan) {
        const row = byIndex.get(Number(b.index));
        if (!row) {
          RebuildStore.createBatch({ runId: run.id, workId, index: b.index, chapterIds: b.chapter_ids, chapterIndexes: b.chapter_indexes, chapterHashes: b.chapter_hashes, chars: b.chars, baseline: b.baseline, baselineHash: b.baseline_hash });
          continue;
        }
        const sameSources = row.chapter_hashes.length === b.chapter_hashes.length && row.chapter_hashes.every((h, i) => h === b.chapter_hashes[i]);
        if (row.baseline_hash !== b.baseline_hash || !sameSources) {
          if (row.status !== 'pending' || row.result_json) RebuildStore.setBatchStatus(row.id, 'stale', { error: '基线变化：正文或抽取配置已改变，旧结果须重跑' });
        }
      }
      if (run.status === 'cancelled') run = RebuildStore.setRunStatus(run.id, 'planned', '由作者恢复');
    }

    const states = computeStates(run, RebuildStore.listBatches(run.id), plan);
    const orphan = RebuildStore.listBatches(run.id).filter((b) => b.batch_index >= plan.length).length;
    log({ level: 'info', layer: 'server', kind: 'import_rebuild_plan', message: `导入重建已规划：run ${run.id}，批次 ${plan.length}（复用 ${states.counts.reuse} / 过期 ${states.counts.stale} / 待跑 ${states.counts.pending}）`, context: { work_id: workId, run_id: run.id, batches: plan.length, counts: states.counts } });
    return sendJSON(res, 201, {
      ok: true, work_id: workId, run, batches: states.batches, counts: states.counts,
      orphan_batches: orphan,
      progress: RebuildStore.progressOf(run.id),
      categories: ImportRebuild.REBUILD_CATEGORIES,
      limits: ImportRebuild.REBUILD_LIMITS, rules: ImportRebuild.REBUILD_RULES,
      note: '抽取由调用方按批执行：挑 state=pending/stale 的批次逐批跑，再用 record 记录结果；不要整本一次请求。',
    });
  }

  // ── 记录一批抽取结果（校验 + 候选草稿；无模型调用）────────────────────
  if (method === 'POST' && leaf === 'record') {
    const body = await readBody(req);
    const runId = Number(body.run_id) || 0;
    const batchIndex = Number(body.batch_index);
    if (!runId || !Number.isFinite(batchIndex)) return sendError(res, 400, '缺少 run_id 或 batch_index');
    const run = RebuildStore.getRun(runId);
    if (!run) return sendError(res, 404, '重建运行不存在');
    const batch = RebuildStore.getBatchByIndex(runId, batchIndex);
    if (!batch) return sendError(res, 404, `批次 ${batchIndex} 不存在`);
    if (run.status === 'cancelled' || run.status === 'confirmed') return sendError(res, 409, `运行已 ${run.status}：不能再记录结果`);

    // 记录前必须复核基线：正文/配置变了就拒绝把结果记进旧批次（否则会留下"看起来已完成"的脏批次）。
    const chapters = plainChapters(run.work_id);
    const plan = ImportRebuild.planBatches(chapters, { batchSize: run.batch_size, route: run.route, extractorVersion: run.extractor_version, schemaVersion: run.schema_version, categories: run.categories });
    const current = plan[batchIndex];
    const sameSources = current && batch.chapter_hashes.length === current.chapter_hashes.length && batch.chapter_hashes.every((h, i) => h === current.chapter_hashes[i]);
    if (!current || !sameSources || batch.baseline_hash !== current.baseline_hash) {
      RebuildStore.setBatchStatus(batch.id, 'stale', { error: '基线变化：本次结果按当前正文/配置重算，不能记入旧批次' });
      return sendError(res, 409, `批次 ${batchIndex} 的基线已变化（正文或抽取配置改变）：请重新 plan 后再抽取`);
    }

    const chapterTexts = {};
    for (const cid of batch.chapter_ids) {
      const row = RebuildStore.chapterById(run.work_id, cid);
      chapterTexts[cid] = row ? htmlToPlain(row.content) : '';
    }
    const validated = ImportRebuild.validateExtraction(body.result !== undefined ? body.result : body.raw, { chapterTexts, chapterIds: batch.chapter_ids });
    const attempts = batch.attempts + 1;
    if (!validated.ok) {
      const summary = validated.errors.slice(0, 3).map((e) => `${e.code}@${e.index}: ${e.message}`).join('；');
      const failed = attempts >= ImportRebuild.REBUILD_LIMITS.max_attempts;
      RebuildStore.setBatchStatus(batch.id, failed ? 'failed' : 'pending', { error: summary, attempts });
      return sendError(res, 400, `抽取结果未通过校验（第 ${attempts}/${ImportRebuild.REBUILD_LIMITS.max_attempts} 次）${failed ? '，已达上限标记失败' : ''}：${summary}`);
    }
    const mapped = ImportRebuild.extractionToProposals(validated, { workId: run.work_id, batch: current });
    const resultHash = ImportRebuild.resultHashOf({ items: validated.items, upstream: body.result_hash || '' });
    const saved = RebuildStore.recordBatch(batch.id, { result: { items: validated.items, stats: validated.stats, upstream_hash: asString(body.result_hash, '') }, resultHash, proposals: mapped.proposals, status: 'extracted', attempts });
    if (run.status === 'planned') RebuildStore.setRunStatus(run.id, 'running');
    return sendJSON(res, 201, {
      ok: true, run_id: run.id, batch_index: batchIndex,
      status: saved.status, result_hash: resultHash,
      stats: validated.stats, proposals: mapped.proposals.length, skipped: mapped.skipped,
      note: `候选已记录（未写入任何正式状态）：${mapped.proposals.length} 条提案草稿待作者确认。`,
    });
  }

  // ── 作者确认（逐批短事务写提案；抽取/合并不在事务里）──────────────────
  if (method === 'POST' && leaf === 'confirm') {
    if (isAgentRequest(req)) return sendError(res, 403, '重建结果的确认只能由作者发起（模型侧不能确认自己的抽取）');
    const body = await readBody(req);
    const runId = Number(body.run_id) || 0;
    const run = RebuildStore.getRun(runId);
    if (!run) return sendError(res, 404, '重建运行不存在');
    if (run.status === 'cancelled') return sendError(res, 409, '运行已取消：先 plan（带 run_id）恢复再确认');
    const want = Array.isArray(body.batch_indexes) && body.batch_indexes.length ? new Set(body.batch_indexes.map(Number)) : null;
    const chapters = plainChapters(run.work_id);
    const plan = ImportRebuild.planBatches(chapters, { batchSize: run.batch_size, route: run.route, extractorVersion: run.extractor_version, schemaVersion: run.schema_version, categories: run.categories });
    const byIndex = new Map(plan.map((p) => [Number(p.index), p]));
    const results = [];
    let applied = 0, stale = 0, skipped = 0, proposalsCreated = 0;
    for (const batch of RebuildStore.listBatches(run.id)) {
      if (want && !want.has(Number(batch.batch_index))) continue;
      if (batch.status === 'confirmed') { results.push({ batch_index: batch.batch_index, verdict: 'already_confirmed', proposal_ids: batch.proposal_ids }); skipped += 1; continue; }
      if (batch.status !== 'extracted') { results.push({ batch_index: batch.batch_index, verdict: 'not_recorded', status: batch.status }); skipped += 1; continue; }
      const current = byIndex.get(Number(batch.batch_index));
      const sameSources = current && batch.chapter_hashes.length === current.chapter_hashes.length && batch.chapter_hashes.every((h, i) => h === current.chapter_hashes[i]);
      if (!current || !sameSources || batch.baseline_hash !== current.baseline_hash) {
        RebuildStore.setBatchStatus(batch.id, 'stale', { error: '确认时复核发现基线变化：结果作废须重跑' });
        results.push({ batch_index: batch.batch_index, verdict: 'stale', reason: '基线变化（正文或抽取配置改变）' });
        stale += 1; continue;
      }
      // 逐批短事务 = 一个「确认单元」：登记提案 + **批量原子应用**（全批只做一次基线核对）。
      // 为什么不是逐条 apply：同批候选来自同一基线快照，逐条应用会让后一条被判 stale；
      // 为什么整批回滚：拒绝/失败不得留下半套正式状态（提案也不会残留）。
      if (!batch.proposals.length) {
        RebuildStore.setBatchStatus(batch.id, 'confirmed');
        results.push({ batch_index: batch.batch_index, verdict: 'confirmed', proposal_ids: [], note: '本批没有候选（空批：只登记完成，不写任何状态）' });
        applied += 1;
        continue;
      }
      let verdict = null;
      try {
        verdict = StoryState.transaction(() => {
          const state = StoryState.readState(run.work_id, { chapterId: batch.chapter_ids[0] ?? null });
          const created = batch.proposals.map((draft) => StoryState.createProposal(StoryState.buildProposal({
            workId: run.work_id, chapterId: draft.chapter_id, kind: draft.kind, payload: draft.payload,
            state, contextHash: draft.dedup_key, note: draft.note, dedupKey: draft.dedup_key,
          })).id);
          const batchApply = StoryState.applyProposalsBatch(created);
          if (!batchApply.ok) {
            const err = new Error(batchApply.reason || '批量应用失败');
            err.verdict = batchApply;
            throw err; // 整批回滚：状态不动、提案不留（不留半套）
          }
          RebuildStore.setBatchProposalIds(batch.id, created);
          RebuildStore.setBatchStatus(batch.id, 'confirmed');
          return { ids: created, apply: batchApply };
        });
      } catch (e) {
        const why = e && e.verdict ? e.verdict.decision : 'error';
        log({ level: 'error', layer: 'server', kind: 'import_rebuild_confirm', message: `批次 ${batch.batch_index} 确认失败（${why}）：${e.message}`, error: e });
        if (why === 'stale') stale += 1;
        results.push({ batch_index: batch.batch_index, verdict: why === 'stale' ? 'stale' : 'error', reason: e.message });
        continue;
      }
      proposalsCreated += verdict.ids.length;
      results.push({ batch_index: batch.batch_index, verdict: 'confirmed', proposal_ids: verdict.ids, applied_ops: verdict.apply.ops, snapshot_id: verdict.apply.snapshot_id });
      applied += 1;
    }
    const batches = RebuildStore.listBatches(run.id);
    const allConfirmed = batches.length > 0 && batches.every((b) => b.status === 'confirmed');
    if (allConfirmed) RebuildStore.setRunStatus(run.id, 'confirmed');
    // 成功后走既有同步器；装配器是否注入重建成果取决于作品是否开启了确定性故事状态——
    // 未开启时不得宣称「已完整重建上下文」。
    let synced = false;
    try { const out = await syncWorkFull(run.work_id); synced = !!(out && out.ok !== false); } catch (e) { log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `重建后同步失败（work ${run.work_id}）：${e.message}` }); }
    const enabled = StoryState.isEnabled(run.work_id);
    touchWork(run.work_id);
    return sendJSON(res, 200, {
      ok: true, run: RebuildStore.getRun(run.id),
      results, applied, stale, skipped, proposals_created: proposalsCreated,
      progress: RebuildStore.progressOf(run.id),
      rebuild_complete: allConfirmed,
      assembled: {
        story_state_enabled: enabled,
        context_ready: allConfirmed && enabled,
        synced,
        note: allConfirmed
          ? (enabled ? '全部批次已确认；故事状态层已随装配写入可续写上下文。' : '全部批次已确认，但该作品未开启确定性故事状态：提案已登记，装配器暂不注入（打开开关后即生效）。')
          : '仍有未确认/过期的批次：不得宣称已完整重建（状态端点可查看剩余批次）。',
      },
    });
  }

  // ── 取消（保留已记录结果；恢复用 plan + run_id）────────────────────────
  if (method === 'POST' && leaf === 'cancel') {
    const body = await readBody(req);
    const runId = Number(body.run_id) || 0;
    const run = RebuildStore.getRun(runId);
    if (!run) return sendError(res, 404, '重建运行不存在');
    const saved = RebuildStore.setRunStatus(run.id, 'cancelled', asString(body.note, '') || null);
    return sendJSON(res, 200, { ok: true, run: saved, progress: RebuildStore.progressOf(run.id), note: '已取消：已记录的批次结果保留，恢复时用 plan 带 run_id 继续（基线不一致的批次会标 stale）。' });
  }

  return false;
}
/**
 * D3（2026-10-16 修）：把时态内核的 **HEAD 冲突** 映射成可判的 409，而不是通用 500。
 *
 * 修改前：`HEAD_CAS_MISMATCH` 在 `server.js` 里**零匹配**——`applyChapterEvents` / `confirmBinding`
 * 在并发确认（或世界线 HEAD 已被别处推进）时会抛出该错误，一路冒到通用错误出口变成 **500**。
 * 界面因此无法区分"你的输入已过时、刷新重试即可"与"服务端炸了"，只会盲目重试。
 *
 * 这里与 `checkEmptyOverwrite` 的既有做法对齐：给调用方一个**机器可判的 code**，
 * 并把内核算出来的 `current`（现在真正的 HEAD）一起带上，让界面能直接展示差异。
 * @returns {true} 已写响应（调用方应立即 return）；无冲突时写回并返回 false 由调用方继续。
 */
function sendTemporalConflictOrThrow(res, err) {
  if (!err || err.code !== 'HEAD_CAS_MISMATCH') throw err;
  sendError(res, 409,
    '世界线 HEAD 已被其它确认推进：这次确认基于过时的 HEAD，未改动任何状态。请刷新后重试。',
    {
      code: 'HEAD_CAS_MISMATCH',
      current_head: err.current === undefined ? null : err.current,
      expected_head: err.expected === undefined ? null : err.expected,
    });
  return true;
}
/**
 * S03：给 `server/services/temporal-services.mjs` 注入它需要的依赖。
 *
 * 为什么用工厂而不是模块级单例：注入的 `prepare` 是 server.js 里那一套（含它的
 * 语句缓存与数据库句柄），而服务模块本身**不 import db.js** —— 这样
 * "import 领域模块不会打开数据库 / 启动服务"就是结构上の事实，而不是靠纪律维持。
 */
function temporalDeps() {
  return makeTemporalDeps({ prepare, temporal: StoryState.Temporal });
}
/**
 * M6：保存本章契约，并在**同一事务**里作废受影响的下游绑定。
 *
 * 旧缺陷：`StoryState.saveContract` 只把旧契约置 `superseded`，`story_chapter_bindings`
 * （validity=valid/stale）与 `story_validations` 不会跟着失效 —— 改了契约，之前基于旧契约
 * 「通过」的绑定仍然被当成有效证据，等于换了题却沿用旧答案。
 *
 * 判据：只有**契约内容真的变了**（contract_hash 变化）才作废。同内容重复保存会生成新版本号
 * （saveContract 不按内容去重），但绑定针对的是同一份契约内容，不作废。
 * 只处理 `contract_ref_json` 能解析出 hash 的 valid 绑定：空 ref / 解析失败 / 指向别的契约的
 * 一律不动（避免误伤手工与历史数据）。`story_validations` 只读计数、不改（是否重跑由作者决定）。
 */
function contractRefHashOf(row) {
  try {
    const ref = JSON.parse(String((row && row.contract_ref_json) || '{}'));
    if (!ref || typeof ref !== 'object') return '';
    return String(ref.contract_hash || ref.hash || '');
  } catch { return ''; }
}

function saveChapterContractWithImpact(workId, chapterId, contractInput, { note = '' } = {}) {
  const before = StoryState.readContract(Number(chapterId));
  const beforeHash = before ? String(before.contract_hash || '') : '';
  const out = withTx(() => {
    const saved = StoryState.saveContract(workId, chapterId, contractInput, { note });
    let staled = 0;
    const afterHash = String(saved.contract_hash || '');
    if (beforeHash && afterHash && beforeHash !== afterHash) {
      const rows = prepare(`
        SELECT id, contract_ref_json FROM story_chapter_bindings
        WHERE work_id = ? AND chapter_id = ? AND validity = 'valid'
      `).all(Number(workId), Number(chapterId));
      for (const row of rows) {
        // 空 ref / 损坏 ref / 指向别的契约：不猜、不误伤（要求里点名的边界）。
        if (contractRefHashOf(row) !== beforeHash) continue;
        prepare(`UPDATE story_chapter_bindings SET validity = 'stale' WHERE id = ?`).run(row.id);
        staled += 1;
      }
    }
    const v = prepare('SELECT COUNT(*) AS n FROM story_validations WHERE work_id = ? AND chapter_id = ?')
      .get(Number(workId), Number(chapterId));
    return { saved, staled, validations: Number(v && v.n) || 0 };
  });
  return {
    saved: out.saved,
    impact: {
      before_hash: beforeHash,
      after_hash: String(out.saved.contract_hash || ''),
      staled_bindings: out.staled,
      validations: out.validations,
    },
  };
}

async function handleStoryStateRoute({ segments, method, query, req, res }) {
  const sub = segments[2];
  const leaf = segments[3] || '';
  const leaf2 = segments[4] || '';
  const workIdOf = (v) => Number(v) || 0;

  // ── 开关与总览 ────────────────────────────────────────────────────────────
  // ⚠️ `&& !leaf` 是必须的：本路由段还有更具体的子路径（`/story_state/contract` 等），
  // 它们由下方 `leaf === 'contract'` 的分支处理。少了这个条件，`sub === 'story_state'`
  // 会**吞掉所有子路径**——实测后果是「本章契约」的读写端点全部不可达：
  // PUT 实际改的是总开关（响应里是 story_state 总览），GET 也回总览，
  // 于是 chapter_contracts 永远是空表，story_state 层的「本章契约」块永远不出现。
  if (sub === 'story_state' && !leaf && method === 'GET') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const work = prepare('SELECT id FROM works WHERE id = ?').get(workId);
    if (!work) return sendError(res, 404, '作品不存在');
    return sendJSON(res, 200, {
      ok: true,
      ...StoryState.summaryOf(workId),
      phases: StoryState.PHASES,
      foreshadow_states: StoryState.FORESHADOW_STATES,
      conflict_levels: StoryState.CONFLICT_LEVELS,
      priority_bands: StoryState.PRIORITY_BANDS,
      kernel_version: StoryState.STORY_STATE_VERSION,
    });
  }
  if (sub === 'story_state' && !leaf && method === 'PUT') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const work = prepare('SELECT id FROM works WHERE id = ?').get(workId);
    if (!work) return sendError(res, 404, '作品不存在');
    // ⚠️ 局部请求不得把开关**关掉**：旧实现是 `body.enabled === true || === 1 || === '1'`，
    // 于是任何**没提 enabled** 的 PUT（例如只带 note 的调用、或只切 temporal 三开关的调用）
    // 都被判成 false 并真的写库 —— 一个只读意图的调用把作品的故事状态静默关了。
    // 现在：`enabled` 未出现在 body 里 = 不改这一项；显式给 false 才是关。
    const enabledGiven = Object.prototype.hasOwnProperty.call(body, 'enabled');
    const enabled = enabledGiven
      ? (body.enabled === true || body.enabled === 1 || body.enabled === '1')
      : null;
    const saved = enabled === null
      ? { work_id: workId, enabled: (StoryState.configOf(workId) || { enabled: false }).enabled }
      : StoryState.setEnabled(workId, enabled, asString(body.note, ''));
    // 开关一变，装配结果必须失效——否则界面会继续用旧上下文（含/不含 story_state 层）。
    touchWork(workId);
    notifyChange('novel_context', { workId, id: workId });
    return sendJSON(res, 200, { ok: true, ...saved, summary: StoryState.summaryOf(workId) });
  }

  // ── 本章契约（读 / 写）──────────────────────────────────────────────────────
  // ⚠️ P1-06 根因之二：契约端点挂在 `story_state` 前缀下（见下方 `/api/novel/state/contract` 的
  // 同一批分支），但下面这一行守卫 `if (sub !== 'state') return false;` 会把 **story_state 的
  // 全部子路径**挡掉 —— 于是 `/api/novel/story_state/contract` 恒 404（实测），
  // 而 chapter_contracts 永远是空表、story_state 层的「本章契约」块永远不出现。
  // 现在把契约分支提到守卫**之前**，并让 story_state 也走这一批需要具体 leaf 的分支。
  if (method === 'GET' && leaf === 'contract' && (sub === 'state' || sub === 'story_state')) {
    const chapterId = Number(query.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const contract = StoryState.readContract(chapterId);
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, contract,
      versions: StoryState.listContractVersions(chapterId),
      fields: StoryState.CONTRACT_FIELDS,
    });
  }
  if (method === 'PUT' && leaf === 'contract' && (sub === 'state' || sub === 'story_state')) {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch) return sendError(res, 404, '章节不存在');
    const workId = workIdOf(body.work_id) || Number(ch.work_id);
    const outcome = saveChapterContractWithImpact(workId, chapterId, body.contract || body, { note: asString(body.note, '') });
    touchWork(workId);
    return sendJSON(res, 200, { ok: true, ...outcome.saved, impact: outcome.impact });
  }

  if (sub !== 'state') return false;

  // ── 时态故事状态（T1–T8）：总览 / 历史查询 / 章节面板 / 作者确认 ─────────────
  // 这里是重构新增的**唯一权威状态来源**（不可变修订 + 已认可事件 + 提交清单 + 章序版本）。
  // 三条纪律：① 写操作拒绝模型通道（X-Novel-Agent → 403）；② 未开启 temporal_enabled 的作品
  // 立即返回 enabled:false 且不写一行；③ 历史查询必须指明「截至哪一章」，禁止用最新状态冒充历史。
  if (leaf === 'temporal') {
    const temporal = StoryState.Temporal;
    if (method === 'GET') {
      const workId = workIdOf(query.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      return sendJSON(res, 200, temporal.temporalOverview(workId, { commitLimit: Math.min(Number(query.limit) || 10, 50) }));
    }
    if (method === 'PUT') {
      if (isAgentRequest(req)) return sendError(res, 403, '时态状态开关是作者决定：不接受 X-Novel-Agent（模型不能自行开启/关闭状态引擎）');
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const flag = (v) => v === undefined ? undefined : (v === true || v === 1 || v === '1');
      // 迁移门禁：表 **或索引** 缺失一律拒绝开启（不吞错误继续跑）。
      const migration = temporal.migrationStatus();
      if (flag(body.temporal_enabled) === true && !migration.ok) {
        return sendError(res, 503, '时态故事状态引擎缺少必要表/索引：'
          + migration.missing_tables.concat(migration.missing_indexes).join(', ') + '（迁移未完成前不允许开启）');
      }
      const beforeConfig = temporal.getTemporalConfig(workId);
      temporal.setTemporalConfig(workId, {
        temporal_enabled: flag(body.temporal_enabled),
        auto_analysis_enabled: flag(body.auto_analysis_enabled),
        repair_enabled: flag(body.repair_enabled),
      }, asString(body.note, ''));
      // 启用即登记迁移版本（仅在 schema 齐备时写入；不齐备时 recordMigration 会响亮失败）。
      // 响应里给**登记后**的状态：applied=true 才代表这次启用已经完成迁移登记。
      const migrationApplied = migration.ok ? temporal.recordMigration({ note: `enable:${workId}` }) : migration;
      touchWork(workId);
      notifyChange('novel_context', { workId, id: workId });
      const overview = temporal.temporalOverview(workId);
      // 启用时告知预算与待重建范围（旧作品默认不启用自动模型分析）。
      const enableScope = (overview.config && overview.config.enabled && !beforeConfig.enabled)
        ? temporal.enableScope({ workId }) : null;
      return sendJSON(res, 200, { ok: true, ...overview, migration: migrationApplied, enable_scope: enableScope });
    }
    return sendError(res, 405, 'temporal 只支持 GET / PUT');
  }
  if (method === 'GET' && leaf === 'at') {
    const workId = workIdOf(query.work_id);
    const chapterId = Number(query.chapter_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id（历史查询必须指明截至哪一章）');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    const view = StoryState.Temporal.stateAtChapter({
      workId, chapterId,
      boundary: query.boundary === 'before' ? 'before' : 'after',
      commitId: query.commit_id ? String(query.commit_id) : null,
      worldlineId: query.worldline_id ? Number(query.worldline_id) : null,
    });
    return sendJSON(res, 200, { work_id: workId, chapter_id: chapterId, boundary: query.boundary === 'before' ? 'before' : 'after', ...view });
  }
  if (method === 'GET' && leaf === 'panel') {
    const workId = workIdOf(query.work_id);
    const chapterId = Number(query.chapter_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    const view = StoryState.Temporal.chapterPanel({
      workId, chapterId,
      boundary: query.boundary === 'before' ? 'before' : 'after',
      includeFull: query.full === '1' || query.include_full === '1',
    });
    return sendJSON(res, 200, view);
  }
  // T6：候选修订只读预览（作者界面的候选预览 / 正文 diff 用；只读，不写一行）。
  // 归属校验：修订必须属于该作品；跨作品 / 不存在一律 404。引擎未开启的作品也可以读
  // （历史修订是既有事实，读它不推进任何状态）。
  if (method === 'GET' && leaf === 'revision') {
    const workId = workIdOf(query.work_id);
    const revisionId = String(query.revision_id || query.id || '');
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!revisionId) return sendError(res, 400, '缺少 revision_id');
    const row = prepare('SELECT * FROM story_chapter_revisions WHERE id = ?').get(revisionId);
    if (!row || Number(row.work_id) !== workId) return sendError(res, 404, '修订不存在或不属于该作品');
    return sendJSON(res, 200, {
      ok: true, work_id: workId,
      revision: {
        id: row.id, chapter_id: row.chapter_id, content_html: row.content_html,
        text_hash: row.text_hash, created_at: row.created_at,
        origin: (() => { try { return JSON.parse(row.origin_json); } catch { return {}; } })(),
      },
    });
  }
  // ── T7：存量重建（逐章按序）与 bootstrap 候选 ──────────────────────────────
  // 分工：step 只冻结修订 + 记候选（抽取结果由调用方按批提供，本处理器不调用模型）；
  //       confirm / bootstrap 决定是**作者**动作（模型侧 403），确认前不写任何正式状态。
  if (leaf === 'backfill') {
    const temporal = StoryState.Temporal;
    // GET /api/novel/state/backfill?work_id → 进度（计划 + 预算 + 候选）
    if (method === 'GET' && !leaf2) {
      const workId = workIdOf(query.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const status = temporal.backfillStatus({ workId });
      if (status.ok === false) return sendJSON(res, 200, { ...status, work_id: workId });
      return sendJSON(res, 200, { ok: true, ...status, limit_applied: Math.min(Number(query.limit) || 0, 500) });
    }
    // POST /api/novel/state/backfill/step { work_id, chapter_id, result?, provider?, model? }
    if (method === 'POST' && leaf2 === 'step') {
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      const chapterId = Number(body.chapter_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
      const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
      if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
      const out = temporal.backfillStep({
        workId, chapterId,
        result: body.result === undefined ? null : body.result,
        provider: asString(body.provider, 'author_ui'),
        model: asString(body.model, ''),
        inputHash: asString(body.input_hash, ''),
      });
      return sendJSON(res, out.ok ? 200 : 409, { work_id: workId, chapter_id: chapterId, ...out });
    }
    // POST /api/novel/state/backfill/confirm { work_id, chapter_id } → 作者逐章确认
    if (method === 'POST' && leaf2 === 'confirm') {
      if (isAgentRequest(req)) return sendError(res, 403, '存量重建的确认只能由作者发起：模型侧不能确认自己的抽取');
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      const chapterId = Number(body.chapter_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
      const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
      if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
      const out = temporal.confirmBackfillChapter({
        workId, chapterId,
        bindingId: asString(body.binding_id, '') || null,
        note: asString(body.note, ''),
      });
      return sendJSON(res, out.ok ? 200 : 409, { work_id: workId, chapter_id: chapterId, ...out });
    }
    // POST /api/novel/state/backfill/bootstrap/plan → 扫描旧字段建立（幂等）待确认候选
    if (method === 'POST' && leaf2 === 'bootstrap' && segments[5] === 'plan') {
      if (isAgentRequest(req)) return sendError(res, 403, 'bootstrap 候选的登记只能由作者发起');
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const out = temporal.planBootstrapCandidates({ workId });
      return sendJSON(res, out.ok ? 201 : 409, { work_id: workId, ...out });
    }
    // POST /api/novel/state/backfill/bootstrap/decide { work_id, candidate_id, decision, effective, chapter_id? }
    if (method === 'POST' && leaf2 === 'bootstrap' && segments[5] === 'decide') {
      if (isAgentRequest(req)) return sendError(res, 403, 'bootstrap 候选的决定只能由作者发起（模型不能把旧字段升级为正史）');
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      const candidateId = asString(body.candidate_id, '');
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!candidateId) return sendError(res, 400, '缺少 candidate_id');
      const out = temporal.decideBootstrapCandidate({
        workId, candidateId,
        decision: asString(body.decision, 'confirm') === 'reject' ? 'reject' : 'confirm',
        effective: asString(body.effective, 'opening') === 'chapter' ? 'chapter' : 'opening',
        chapterId: Number(body.chapter_id) || null,
        note: asString(body.note, ''),
      });
      return sendJSON(res, out.ok ? 200 : 409, { work_id: workId, ...out });
    }
    return sendError(res, 405, 'backfill 只支持 GET / 以及 POST step|confirm|bootstrap/plan|bootstrap/decide');
  }
  if (method === 'POST' && leaf === 'confirm') {
    const body = await readBody(req);
    // S03：判据与内核调用都在 server/services/temporal-services.mjs；这里只做 HTTP 映射。
    // onKernelError 把 D3 的 HEAD 冲突映射成 409 —— 状态码是 HTTP 语义，留在路由层。
    const svc = confirmEvents(temporalDeps(), {
      workId: body.work_id, chapterId: body.chapter_id,
      events: Array.isArray(body.events) ? body.events : [],
      source: asString(body.source, '') || 'author_confirm',
      expectedHead: body.expected_head,
      contentHtml: body.content_html === undefined ? null : body.content_html,
      modelRequest: isAgentRequest(req),
      onKernelError: (e) => (sendTemporalConflictOrThrow(res, e) ? true : null),
    });
    if (!svc.ok) return sendError(res, svc.status, svc.message, svc.code ? { code: svc.code } : null);
    if (svc.handedToRoute) return undefined;
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || 0;
    const result = svc.result;
    if (result.ok) {
      touchWork(workId);
      notifyChange('events', { workId, id: chapterId });
      // T3：新事实确认后自动触发全下游复核（只分析；未开启自动分析的作品不触发）。
      scheduleTemporalImpact(workId, chapterId);
    }
    return sendJSON(res, 200, result);
  }

  // ── 保存提案：列表 / 作者一次确认 / 显式分析 / 手工更正（T2）────────────────
  // 边界：这些入口全部是作者动作；X-Novel-Agent（模型通道）一律 403，模型不能确认自己的抽取。
  // 命名刻意与旧内核的 /state/proposals（确定性事实提案）区分：这是时态引擎的**保存提案组**。
  if (method === 'GET' && leaf === 'proposal-groups') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
    const chapterId = query.chapter_id ? Number(query.chapter_id) : null;
    if (chapterId) {
      const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
      if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    }
    return sendJSON(res, 200, StoryState.Temporal.listProposalGroups({
      workId, chapterId, limit: Math.min(Number(query.limit) || 20, 100),
    }));
  }
  if (method === 'POST' && leaf === 'proposal-groups' && leaf2 && segments[5] === 'apply') {
    const body = await readBody(req);
    // S03：判据与内核调用都在服务层；onKernelError 把 D3 的 HEAD 冲突映射成 409（HTTP 语义留在路由层）。
    const svc = confirmProposalGroup(temporalDeps(), {
      workId: body.work_id, chapterId: body.chapter_id,
      bindingId: leaf2,
      events: body.events, eventIds: body.event_ids,
      approvalId: body.approval_id,
      expectedHead: body.expected_head,
      modelRequest: isAgentRequest(req),
      onKernelError: (e) => (sendTemporalConflictOrThrow(res, e) ? true : null),
    });
    if (!svc.ok) return sendError(res, svc.status, svc.message, svc.code ? { code: svc.code } : null);
    if (svc.handedToRoute) return undefined;
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || 0;
    const result = svc.result;
    if (result.ok) {
      touchWork(workId);
      notifyChange('story_state', { workId, id: chapterId });
      notifyChange('events', { workId, id: chapterId });
      // T3：作者确认后自动触发全下游复核（只分析；未开启自动分析的作品不触发）。
      scheduleTemporalImpact(workId, chapterId);
    }
    return sendJSON(res, 200, result);
  }
  if (method === 'POST' && leaf === 'analyze') {
    if (isAgentRequest(req)) return sendError(res, 403, '状态分析由作者发起：模型侧不能自行触发抽取（该请求带 X-Novel-Agent 标记）');
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    const result = await runTemporalAnalysis(workId, chapterId, { force: true });
    if (result && result.ok) notifyChange('story_state', { workId, id: chapterId });
    return sendJSON(res, 200, result);
  }
  // T3：全下游影响分析与逐章复核（只分析；GET 读报告，POST 由作者显式发起/刷新）。
  if (leaf === 'impact') {
    const workId = workIdOf(method === 'GET' ? query.work_id : undefined);
    if (method === 'GET') {
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      if (query.run_id) {
        const view = TemporalRepair.impactRunView({ workId, runId: String(query.run_id) });
        if (!view.ok) return sendError(res, 404, view.reason || '运行不存在');
        return sendJSON(res, 200, view);
      }
      return sendJSON(res, 200, { ok: true, work_id: workId, runs: TemporalRepair.listImpactRuns({ workId, limit: Math.min(Number(query.limit) || 10, 50) }) });
    }
    if (method === 'POST') {
      if (isAgentRequest(req)) return sendError(res, 403, '影响分析由作者发起：模型侧不能自行触发复核（该请求带 X-Novel-Agent 标记）');
      const body = await readBody(req);
      const postWorkId = workIdOf(body.work_id);
      const chapterId = Number(body.chapter_id) || Number(body.root_chapter_id) || 0;
      if (!postWorkId) return sendError(res, 400, '缺少 work_id');
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id（根章节）');
      const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
      if (!ch || Number(ch.work_id) !== postWorkId) return sendError(res, 404, '章节不存在或不属于该作品');
      const result = await runTemporalImpact(postWorkId, chapterId, { refresh: body.refresh === true || body.refresh === 1 });
      return sendJSON(res, 200, result);
    }
    return sendError(res, 405, 'impact 只支持 GET / POST');
  }
  // T4：按钮驱动的逐章候选重建（启动/查看/恢复/取消/应用/撤销）。
  // 边界：全部是作者动作（模型侧 403）；候选只进 repair 工作线，只有 apply 才原子切换正式正文。
  if (leaf === 'repair') {
    const runHooks = { saveChapterVersion, enqueueProjectionInTx };
    if (method === 'GET') {
      const workId = workIdOf(query.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      if (query.run_id) {
        const view = TemporalRepairRunner.repairRunView({ workId, runId: String(query.run_id) });
        if (!view.ok) return sendError(res, 404, view.reason || '运行不存在');
        return sendJSON(res, 200, view);
      }
      return sendJSON(res, 200, TemporalRepairRunner.listRepairRuns({ workId, limit: Math.min(Number(query.limit) || 10, 50) }));
    }
    if (method === 'POST') {
      if (isAgentRequest(req)) return sendError(res, 403, '逐章重建只能由作者发起：模型侧不能自行启动/应用重建（该请求带 X-Novel-Agent 标记）');
      const action = String(segments[4] || '').toLowerCase();
      const body = await readBody(req);
      const workId = workIdOf(body.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      if (action === 'start') {
        const rootChapterId = Number(body.root_chapter_id) || 0;
        if (!rootChapterId) return sendError(res, 400, '缺少 root_chapter_id（根章节）');
        const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(rootChapterId);
        if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '根章节不存在或不属于该作品');
        const generate = temporalAnalysisGenerate();
        const result = await TemporalRepairRunner.startRepairRun({
          workId, rootChapterId, approvalId: body.approval_id ? String(body.approval_id) : '',
          chapterIds: Array.isArray(body.chapter_ids) ? body.chapter_ids : null,
          generate, provider: generate ? 'api_config' : 'none', model: generate ? String(generate.model || '') : '',
          policy: body.policy && typeof body.policy === 'object' ? body.policy : {},
          owner: `repair:${Date.now()}`, hooks: runHooks,
        });
        if (result.ok && !result.reused) {
          touchWork(workId);
          notifyChange('story_state', { workId, id: rootChapterId });
        }
        return sendJSON(res, result.ok ? 200 : (result.decision === 'rejected' ? 403 : 409), result);
      }
      if (action === 'resume') {
        const runId = asString(body.run_id, '');
        if (!runId) return sendError(res, 400, '缺少 run_id');
        const generate = temporalAnalysisGenerate();
        const result = await TemporalRepairRunner.resumeRepairRun({
          workId, runId, generate, provider: generate ? 'api_config' : 'none', model: generate ? String(generate.model || '') : '',
          hooks: runHooks,
          extendCalls: Number(body.extend_calls) || 0, extendTokens: Number(body.extend_tokens) || 0, extendSeconds: Number(body.extend_seconds) || 0,
        });
        if (result.ok) notifyChange('story_state', { workId, id: runId });
        return sendJSON(res, result.ok ? 200 : 409, result);
      }
      if (action === 'cancel') {
        const runId = asString(body.run_id, '');
        if (!runId) return sendError(res, 400, '缺少 run_id');
        const result = TemporalRepairRunner.cancelRepairRun({ workId, runId, by: 'author' });
        if (result.ok) notifyChange('story_state', { workId, id: runId });
        return sendJSON(res, result.ok ? 200 : 409, result);
      }
      if (action === 'apply') {
        const runId = asString(body.run_id, '');
        if (!runId) return sendError(res, 400, '缺少 run_id');
        const result = TemporalRepairRunner.applyRepairRun({
          workId, runId, approvalId: body.approval_id ? String(body.approval_id) : '', by: 'author', hooks: runHooks,
        });
        if (result.ok) {
          touchWork(workId);
          notifyChange('story_state', { workId, id: runId });
          notifyChange('chapters', { workId, id: null });
        }
        const status = result.ok ? 200 : (result.rejected === 'cas_conflict' || result.rejected === 'stale' ? 409 : 403);
        return sendJSON(res, status, result);
      }
      if (action === 'revert') {
        const runId = asString(body.run_id, '');
        if (!runId) return sendError(res, 400, '缺少 run_id');
        const result = TemporalRepairRunner.revertRepairRun({ workId, runId, by: 'author', hooks: runHooks });
        if (result.ok) {
          touchWork(workId);
          notifyChange('story_state', { workId, id: runId });
          notifyChange('chapters', { workId, id: null });
        }
        return sendJSON(res, result.ok ? 200 : (result.rejected === 'cas_conflict' ? 409 : 400), result);
      }
      return sendError(res, 404, '未知的 repair 动作（start / resume / cancel / apply / revert）');
    }
    return sendError(res, 405, 'repair 只支持 GET / POST');
  }
  if (method === 'POST' && leaf === 'correct') {
    if (isAgentRequest(req)) return sendError(res, 403, '手工更正只能由作者发起：模型侧必须走提案/审批通道');
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id（更正必须指明生效位置）');
    const corrections = Array.isArray(body.corrections) ? body.corrections : [];
    if (!corrections.length) return sendError(res, 400, 'corrections 不能为空');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch || Number(ch.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    const result = StoryState.Temporal.correctAuthorState({ workId, chapterId, corrections, note: asString(body.note, ''), approvalId: body.approval_id ? String(body.approval_id) : null });
    if (result.ok) {
      touchWork(workId);
      notifyChange('story_state', { workId, id: chapterId });
      notifyChange('events', { workId, id: chapterId });
      // T3：作者更正也是事实变动：同样自动触发全下游复核（只分析）。
      scheduleTemporalImpact(workId, chapterId);
    }
    return sendJSON(res, 200, result);
  }

  // ── 只读：状态明细 ────────────────────────────────────────────────────────
  if (method === 'GET' && leaf === 'timeline') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const entries = StoryState.readTimeline(workId);
    const cursor = StoryState.cursorOf({ chapterIndex: query.chapter_id ? StoryState.chapterIndexOf(Number(query.chapter_id)) : 0 });
    const view = StoryState.buildTimelineView(entries, cursor);
    return sendJSON(res, 200, { ok: true, work_id: workId, cursor, entries, visible: view.visible.map((e) => e.id), conflicts: view.conflicts });
  }
  // 只读事实清单：supersede / merge / split 这类操作**必须**按 id 指认既有事实，
  // 而此前没有任何端点能把 fact id 交出来——插件只能凭猜。第五步联合回归发现并补上。
  if (method === 'GET' && leaf === 'facts') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const facts = StoryState.readFacts(workId);
    const chapterId = Number(query.chapter_id) || null;
    const cursor = StoryState.cursorOf({ chapterIndex: chapterId ? StoryState.chapterIndexOf(chapterId) : 0, chapter_id: chapterId });
    const projection = StoryState.projectCanon(facts, cursor);
    return sendJSON(res, 200, {
      ok: true, work_id: workId, chapter_id: chapterId, cursor,
      facts,
      visible_ids: projection.canon.map((f) => f.id),
      planned_ids: projection.planned.map((f) => f.id),
      future_ids: projection.future.map((f) => f.id),
      note: 'effective_from/to 与 chapter_index 都是 0 基下标（0 = 第一章）；展示给作者/模型时必须 +1。',
    });
  }
  if (method === 'GET' && leaf === 'entities') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const entities = StoryState.readEntities(workId);
    const aliases = entities.flatMap((e) => (e.aliases || []).map((a) => ({ ...a, entity_id: e.id })));
    const built = StoryState.buildAliasIndex(entities, aliases);
    return sendJSON(res, 200, { ok: true, work_id: workId, entities, conflicts: StoryState.detectEntityConflicts(entities, aliases) });
  }
  if (method === 'GET' && leaf === 'knowledge') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const rows = StoryState.readKnowledge(workId);
    const chapterId = Number(query.chapter_id) || null;
    const cursor = StoryState.cursorOf({ chapterIndex: chapterId ? StoryState.chapterIndexOf(chapterId) : 0 });
    const filtered = query.character_id ? rows.filter((k) => String(k.character_id) === String(query.character_id)) : rows;
    return sendJSON(res, 200, {
      ok: true, work_id: workId, cursor, knowledge: filtered,
      scopes: StoryState.KNOWLEDGE_SCOPES, states: StoryState.KNOWLEDGE_STATES,
      by_character: query.character_id ? StoryState.knowledgeOf(rows, Number(query.character_id), cursor) : null,
    });
  }
  // ── R10：作者真相 / 读者已披露 / 各角色掌握（**只读派生**，不新增表、不写行、不缓存）──
  // 复用既有 story_facts / character_knowledge / chapters；章节重排/回滚/retcon/删除后必然重算，
  // 响应里的 fingerprint 可核对"这一份是不是按当前数据重算出来的"。
  if (method === 'GET' && leaf === 'disclosure') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const chapterId = Number(query.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id（披露判断必须以具体章节为时点，不能笼统说"读者知道"）');
    const row = prepare('SELECT id, work_id, title, content FROM chapters WHERE id = ?').get(chapterId);
    if (!row || Number(row.work_id) !== workId) return sendError(res, 404, '章节不存在或不属于该作品');
    const { ordered } = StoryState.chapterIndexMap(workId);
    const chapterRows = prepare('SELECT id, title, content, position FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
    const chapters = chapterRows.map((c) => ({
      id: c.id, title: c.title, index: ordered.indexOf(Number(c.id)),
      written: !!htmlToPlain(c.content || '').trim(),
    }));
    const at = chapters.findIndex((c) => Number(c.id) === chapterId);
    const cursor = StoryState.cursorOf({
      chapterIndex: at >= 0 ? at : 0,
      sceneIndex: query.scene !== undefined && query.scene !== '' ? Number(query.scene) : null,
      chapterId,
    });
    const view = StoryState.deriveDisclosure({
      facts: StoryState.readFacts(workId),
      knowledge: StoryState.readKnowledge(workId),
      chapters,
      // NR-12：披露视图只按活跃角色派生；归档角色不再出现。
      characters: prepare('SELECT id, name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY id ASC').all(workId),
      cursor,
      character_id: query.character_id ? Number(query.character_id) : null,
    });
    return sendJSON(res, 200, {
      ok: true, work_id: workId, chapter_id: chapterId,
      chapter_title: row.title, state_enabled: StoryState.isEnabled(workId), ...view,
    });
  }
  if (method === 'GET' && leaf === 'foreshadows') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const chapterId = Number(query.chapter_id) || null;
    // 查询时点同样按权威章序（卷→根章→场景）解析；查不到该章时显式标记，避免被当作第 0 章放行未来回收。
    const cursorInfo = chapterId ? StoryState.authoritativeChapterIndex(workId, chapterId) : { found: true, chapter_index: 0, scene_index: null };
    const cursor = {
      ...StoryState.cursorOf({ chapterIndex: cursorInfo.found ? cursorInfo.chapter_index : 0, sceneIndex: cursorInfo.scene_index, chapterId }),
      ...(cursorInfo.found ? {} : { chapter_unresolved: true }),
    };
    const { items, eventsById } = StoryState.readForeshadows(workId);
    const derived = StoryState.deriveForeshadows(items, { cursor, eventsById });
    return sendJSON(res, 200, {
      ok: true, work_id: workId, cursor, states: StoryState.FORESHADOW_STATES,
      by_state: derived.byState, items: derived.items,
      problems: StoryState.foreshadowProblems(derived),
      note: '派生视图：宿主的 foreshadow_status（open/resolved/dropped）语义与端点未变，这里只是叠加推进度与逾期判定。',
    });
  }
  if (method === 'GET' && leaf === 'snapshots') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    return sendJSON(res, 200, { ok: true, work_id: workId, snapshots: StoryState.listSnapshots(workId, Number(query.limit) || 20) });
  }
  if (method === 'GET' && leaf === 'validations') {
    const chapterId = Number(query.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    return sendJSON(res, 200, { ok: true, chapter_id: chapterId, validations: StoryState.listValidations(chapterId, query.phase || null) });
  }
  if (method === 'GET' && leaf === 'contract') {
    const chapterId = Number(query.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const contract = StoryState.readContract(chapterId);
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, contract,
      versions: StoryState.listContractVersions(chapterId),
      fields: StoryState.CONTRACT_FIELDS,
    });
  }

  // ── 契约写入 ──────────────────────────────────────────────────────────────
  if (method === 'PUT' && leaf === 'contract') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id) || 0;
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!ch) return sendError(res, 404, '章节不存在');
    const workId = workIdOf(body.work_id) || Number(ch.work_id);
    const outcome = saveChapterContractWithImpact(workId, chapterId, body.contract || body, { note: asString(body.note, '') });
    touchWork(workId);
    return sendJSON(res, 200, { ok: true, ...outcome.saved, impact: outcome.impact });
  }

  // ── 写前预检（只读；persist=true 才落记录）────────────────────────────────
  if (method === 'POST' && leaf === 'preflight') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || null;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!StoryState.isEnabled(workId)) {
      return sendJSON(res, 200, {
        ok: true, enabled: false, work_id: workId, chapter_id: chapterId,
        risks: [], blocking: false, summary: { counts: {}, total: 0 },
        note: '该作品未开启确定性故事状态，预检未运行（开关关闭时不产生任何额外计算）。',
      });
    }
    const comp = StoryState.compositionOf(workId, chapterId);
    const result = StoryState.preflightOf(comp);
    let validationId = null;
    if (body.persist === true && comp) {
      validationId = StoryState.saveValidation({
        workId, chapterId, phase: 'preflight',
        contractHash: comp.contract ? comp.contract.contract_hash : '',
        stateHashValue: StoryState.stateHash(workId, { chapterId }),
        result,
      }).id;
    }
    return sendJSON(res, 200, { ok: true, enabled: true, work_id: workId, chapter_id: chapterId, validation_id: validationId, ...result });
  }

  // ── 写后校验（只读；persist=true 才落记录）───────────────────────────────
  if (method === 'POST' && leaf === 'validate') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || null;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const draft = typeof body.draft === 'string' ? body.draft : '';
    if (!StoryState.isEnabled(workId)) {
      return sendJSON(res, 200, {
        ok: true, enabled: false, work_id: workId, chapter_id: chapterId,
        passed: null, checks: [], summary: { total: 0, pass: 0, fail: 0, unknown: 0 },
        note: '该作品未开启确定性故事状态，写后校验未运行。',
      });
    }
    const comp = StoryState.compositionOf(workId, chapterId);
    const result = StoryState.validateOf(comp, draft, {
      stateChanges: Array.isArray(body.state_changes) ? body.state_changes : [],
      styleHits: Array.isArray(body.style_hits) ? body.style_hits : [],
    });
    let validationId = null;
    if (body.persist === true && comp) {
      validationId = StoryState.saveValidation({
        workId, chapterId, phase: 'post',
        contractHash: comp.contract ? comp.contract.contract_hash : '',
        stateHashValue: StoryState.stateHash(workId, { chapterId }),
        result: { passed: result.passed, counts: result.counts, summary: result.summary, checks: result.checks, conflicts: result.conflicts },
      }).id;
    }
    return sendJSON(res, 200, { ok: true, enabled: true, work_id: workId, chapter_id: chapterId, validation_id: validationId, ...result });
  }

  // ── 质量指标（描述性，不驱动任何改写）───────────────────────────────────
  if (method === 'POST' && leaf === 'quality') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || null;
    const draft = typeof body.draft === 'string' ? body.draft : '';
    if (!workId) return sendError(res, 400, '缺少 work_id');
    let dna = null;
    if (body.with_dna !== false) {
      const samples = prepare('SELECT content FROM chapters WHERE work_id = ? AND length(content) > 200 ORDER BY position DESC LIMIT 20')
        .all(workId).map((r) => r.content);
      dna = StoryState.buildStyleDna(samples).dna;
    }
    const measurement = StoryState.measureStyle(draft);
    const point = StoryState.qualityPoint({
      measurement, dna, hits: Array.isArray(body.style_hits) ? body.style_hits : [],
      chapterId, at: new Date().toISOString(),
      tokens: { in: Number(body.tokens_in) || 0, out: Number(body.tokens_out) || 0 },
      latencyMs: Number(body.latency_ms) || 0,
    });
    return sendJSON(res, 200, { ok: true, work_id: workId, measurement, style_dna: dna, point });
  }

  // ── 提案 ──────────────────────────────────────────────────────────────────
  if (method === 'GET' && leaf === 'proposals') {
    const workId = workIdOf(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    return sendJSON(res, 200, {
      ok: true, work_id: workId,
      proposals: StoryState.listProposals(workId, { state: query.state || null, limit: Number(query.limit) || 50 }),
      states: StoryState.PROPOSAL_STATES,
      kinds: Object.entries(StoryState.PROPOSAL_KINDS).map(([k, v]) => ({ kind: k, table: v.table, label: v.label, destructive: !!v.destructive })),
    });
  }
  if (method === 'POST' && leaf === 'proposals' && !leaf2) {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    const chapterId = Number(body.chapter_id) || null;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!StoryState.isEnabled(workId)) return sendError(res, 400, '该作品未开启确定性故事状态（先在 /api/novel/story_state 打开开关）');
    const kind = asString(body.kind, '');
    if (!StoryState.isKnownKind(kind)) {
      return sendError(res, 400, `kind 必须是以下之一：${Object.keys(StoryState.PROPOSAL_KINDS).join('/')}`);
    }
    const state = StoryState.readState(workId, { chapterId });
    const proposal = StoryState.buildProposal({
      workId, chapterId, kind, payload: body.payload || {},
      state,
      contextHash: asString(body.context_hash, ''),
      contractHash: (StoryState.readContract(chapterId) || {}).contract_hash || '',
      note: asString(body.note, ''), dedupKey: asString(body.dedup_key, ''),
    });
    const { id } = StoryState.createProposal(proposal);
    return sendJSON(res, 201, {
      ok: true, id, work_id: workId, chapter_id: chapterId, kind,
      base_state_hash: proposal.base_state_hash,
      requires_author: proposal.requires_author === 1,
      note: '提案已登记（未写入任何状态）。复核后用 /api/novel/state/proposals/apply 应用。',
    });
  }
  if (method === 'POST' && leaf === 'proposals' && (leaf2 === 'review' || leaf2 === 'apply' || leaf2 === 'reject')) {
    const body = await readBody(req);
    if (leaf2 === 'reject') {
      const verdict = StoryState.rejectProposal(Number(body.id) || 0, asString(body.note, ''));
      if (!verdict.ok) return sendError(res, 404, verdict.reason);
      return sendJSON(res, 200, { ok: true, ...verdict });
    }
    if (leaf2 === 'review') {
      const verdict = StoryState.review(Number(body.id) || 0, { chapterId: Number(body.chapter_id) || null });
      if (verdict.decision === 'not_found') return sendError(res, 404, verdict.reason);
      return sendJSON(res, 200, { ok: !!verdict.ok, ...verdict, plan_ops: verdict.plan ? verdict.plan.ops.length : 0 });
    }
    // apply：支持单条 / 多条 / 全部待定
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => n > 0)
      : (Number(body.id) > 0 ? [Number(body.id)] : []);
    let targets = ids;
    const workId = workIdOf(body.work_id);
    if (body.all === true) {
      if (!workId) return sendError(res, 400, 'all=true 时需要 work_id');
      targets = StoryState.listProposals(workId, { state: 'pending', limit: 200 }).map((p) => p.id);
    }
    if (!targets.length) return sendError(res, 400, '需要 id / ids / all 之一');
    // R02.2：模型侧（X-Novel-Agent）一次只允许应用**一条**提案，且必须引用作者为该提案
    // （精确到 id 与内容版本哈希）创建的审批；审批消费在 applyProposal 的同一事务内完成。
    let agentApprovalId = '';
    if (isAgentRequest(req)) {
      if (targets.length !== 1) {
        return sendError(res, 403, '模型侧一次只能应用一条状态提案（请作者逐条授权；批量应用请由作者在界面完成）');
      }
      const p = StoryState.getProposal(targets[0]);
      if (!p) return sendError(res, 404, `提案 #${targets[0]} 不存在`);
      const guard = guardAgentWrite(req, {
        op: 'state_proposal_apply', workId: Number(p.work_id) || Number(workId) || 0, chapterId: p.chapter_id ?? null,
        baselineHash: Approvals.proposalsBaselineHash([p]),
        binding: { proposals: [targets[0]], hashes: { [String(targets[0])]: Approvals.proposalHash(p) } },
        approvalId: body.approval_id, consume: false,
      });
      if (!guard.ok) return sendError(res, guard.status, guard.message);
      agentApprovalId = guard.approval.id;
    }
    const results = targets.map((id) => {
      if (!agentApprovalId) return StoryState.applyProposal(id);
      const p = StoryState.getProposal(id);
      return StoryState.applyProposal(id, {
        onBeforeCommit: () => {
          const verdict = Approvals.consumeApproval(agentApprovalId, {
            op: 'state_proposal_apply', workId: Number(p.work_id) || Number(workId) || 0, chapterId: p.chapter_id ?? null,
            baselineHash: Approvals.proposalsBaselineHash([p]),
            binding: { proposals: [id], hashes: { [String(id)]: Approvals.proposalHash(p) } },
            by: 'agent',
          });
          if (!verdict.ok) throw new Error(`审批消费失败（${verdict.code}）：${verdict.reason}`);
        },
      });
    });
    const applied = results.filter((r) => r.ok).length;
    const stale = results.filter((r) => r.decision === 'stale').length;
    // ⚠ 状态一改，上下文缓存必须失效：缓存键是 (work, chapter, mode)，它**不含状态哈希**，
    // 于是"应用提案之后界面仍显示旧上下文"是真实会发生的事（本轮的端到端测试抓到过一次：
    // 回滚后新增事实仍出现在上下文里）。所以按提案归属的作品逐个作废，不靠调用方传 work_id。
    const touched = new Set();
    for (const r of results) {
      const wid = Number(r.work_id) || Number(workId) || 0;
      if (wid > 0 && !touched.has(wid)) { touched.add(wid); touchWork(wid); }
    }
    if (applied) notifyChange('events', { workId: Number(workId) || 0, id: Number(workId) || 0 });
    return sendJSON(res, 200, { ok: results.every((r) => r.ok), applied, stale, results });
  }

  // ── 快照 / 回滚 ───────────────────────────────────────────────────────────
  if (method === 'POST' && leaf === 'snapshot') {
    const body = await readBody(req);
    const workId = workIdOf(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const snap = StoryState.createSnapshot(workId, {
      reason: asString(body.reason, '手动快照'), label: asString(body.label, ''),
      chapterId: Number(body.chapter_id) || null,
    });
    return sendJSON(res, 201, { ok: true, work_id: workId, ...snap });
  }
  if (method === 'POST' && leaf === 'rollback') {
    const body = await readBody(req);
    const snapshotId = Number(body.snapshot_id) || 0;
    if (!snapshotId) return sendError(res, 400, '缺少 snapshot_id');
    // R02.2：回滚是破坏性状态操作，模型侧必须引用作者为**这个快照**创建的一次性审批；
    // 消费与回滚在同一事务（onBeforeCommit）里完成。
    let agentApprovalId = '';
    if (isAgentRequest(req)) {
      const snap = StoryState.getSnapshot(snapshotId);
      if (!snap) return sendError(res, 404, `快照 #${snapshotId} 不存在`);
      const guard = guardAgentWrite(req, {
        op: 'state_rollback', workId: Number(snap.work_id) || 0, chapterId: snap.chapter_id ?? null,
        baselineHash: String(snap.state_hash || ''), binding: { snapshot_id: snapshotId },
        approvalId: body.approval_id, consume: false,
      });
      if (!guard.ok) return sendError(res, guard.status, guard.message);
      agentApprovalId = guard.approval.id;
    }
    const verdict = agentApprovalId
      ? StoryState.rollbackToSnapshot(snapshotId, {
          onBeforeCommit: ({ workId }) => {
            const snap = StoryState.getSnapshot(snapshotId);
            const consume = Approvals.consumeApproval(agentApprovalId, {
              op: 'state_rollback', workId, chapterId: snap ? snap.chapter_id ?? null : null,
              baselineHash: String(snap && snap.state_hash || ''), binding: { snapshot_id: snapshotId }, by: 'agent',
            });
            if (!consume.ok) throw new Error(`审批消费失败（${consume.code}）：${consume.reason}`);
          },
        })
      : StoryState.rollbackToSnapshot(snapshotId);
    if (!verdict.ok) return sendError(res, verdict.reason.includes('不存在') ? 404 : 400, verdict.reason);
    // 同上：回滚改的是状态，缓存必须跟着失效，否则作者会看到"回滚了但没变"。
    if (Number(verdict.work_id) > 0) { touchWork(Number(verdict.work_id)); notifyChange('events', { workId: Number(verdict.work_id) }); }
    return sendJSON(res, 200, { ok: true, ...verdict });
  }

  return false;
}

  // ---------- Novel Studio 创作内核（供 dsh 插件 / 后台自动化调用） ----------
  if (resource === 'novel' && segments[2] === 'ping' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, service: 'novel-studio', engine: 'novel-core', port: PORT, host_contract: HOST_CONTRACT_VERSION });
  }
  // 确定性故事状态（门控）：开关与总览在 /api/novel/story_state，状态读写在 /api/novel/state/*。
  // ── M6：契约变更影响预览（作者侧只读）────────────────────────────────────────
  // 回答"现在改这章契约，会让多少仍被当作有效证据的下游失效"，不写库。
  // 判定：valid 且 contract_ref 里的 hash 等于当前 active 契约 hash 的绑定才算受影响；
  // 其余绑定（stale/pending/空 ref/指向旧契约）只计数、不计入失效。
  if (resource === 'novel' && segments[2] === 'chapter_contract' && segments[3] === 'impact' && method === 'GET') {
    if (isAgentRequest(req)) return sendError(res, 403, '契约影响预览是作者侧只读视图：不接受 X-Novel-Agent（模型不能自行读取契约与下游绑定）');
    const workId = parsePositiveInt(query.work_id);
    if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
    if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, `作品不存在（work_id=${workId}）`);
    const chapterId = parsePositiveInt(query.chapter_id);
    if (chapterId === null) return sendError(res, 400, '缺少 chapter_id（正整数）');
    const chapter = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!chapter) return sendError(res, 404, `章节不存在（chapter_id=${chapterId}）`);
    if (Number(chapter.work_id) !== workId) return sendError(res, 400, `章节 ${chapterId} 不属于作品 ${workId}（它属于作品 ${chapter.work_id}）`);
    const latest = StoryState.readContract(chapterId);
    // 只认 active：留一个 superseded 的最新行（手工改库可能出现）时，不冒充"当前契约"。
    const contract = latest && String(latest.status || 'active') === 'active'
      ? { id: Number(latest.id), version: Number(latest.version), contract_hash: String(latest.contract_hash || ''), status: 'active' }
      : null;
    const activeHash = contract ? contract.contract_hash : '';
    const validBindings = [];
    let otherBindings = 0;
    for (const b of prepare(`
      SELECT id, validity, contract_ref_json, created_at FROM story_chapter_bindings
      WHERE work_id = ? AND chapter_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(workId, chapterId)) {
      const refHash = String(b.validity) === 'valid' ? contractRefHashOf(b) : '';
      if (refHash && activeHash && refHash === activeHash) {
        validBindings.push({ id: String(b.id), validity: 'valid', contract_hash: refHash, created_at: b.created_at });
        continue;
      }
      otherBindings += 1;
    }
    const v = prepare('SELECT COUNT(*) AS n FROM story_validations WHERE work_id = ? AND chapter_id = ?').get(workId, chapterId);
    return sendJSON(res, 200, {
      ok: true, work_id: workId, chapter_id: chapterId,
      contract,
      affected: { valid_bindings: validBindings, other_bindings: otherBindings, validations: Number(v && v.n) || 0 },
    });
  }
  if (resource === 'novel' && (segments[2] === 'story_state' || segments[2] === 'state')) {
    const handled = await handleStoryStateRoute({ segments, method, query, req, res });
    if (handled !== false) return handled;
  }
  // ---------- 题材契约（G1，2026-12-19）：题材边界是唯一内容硬门禁 ----------
  // GET 只读：缺字段时推断但**不自动写库**（返回 inferred 标记）；PUT 只能作者通道
  //（模型/向导不得改题材边界本身）。改完 touchWork：上下文缓存里的 genre_contract / narrative_blocks 必须失效。
  if (resource === 'novel' && segments[2] === 'genre_contract') {
    if (method === 'GET') {
      const workId = parsePositiveInt(query.work_id);
      if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
      const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
      if (!work) return sendError(res, 404, '作品不存在');
      const contract = resolveWorkContract(work);
      return sendJSON(res, 200, {
        ok: true, contract,
        feedback: canonStore.recentFeedbackText(workId, 20),
        feedback_rows: canonStore.listFeedback({ workId, limit: 20 }),
      });
    }
    if (method === 'PUT') {
      const author = requireAuthorChannel(req, '题材边界设置');
      if (!author.ok) return sendError(res, author.status, author.message);
      const body = await readBody(req);
      const workId = parsePositiveInt(body.work_id);
      if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
      const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
      if (!work) return sendError(res, 404, '作品不存在');
      if (!['genre', 'world_mode', 'tone'].some((k) => body[k] !== undefined)) {
        return sendError(res, 400, '没有可保存的题材设置（需要 genre / world_mode / tone 至少一项）');
      }
      const normalized = normalizeGenreInput(body);
      if (!normalized.ok) {
        return sendError(res, 400, `题材设置校验失败：${normalized.errors.map((e) => e.message).join('；')}`, {
          code: 'GENRE_INPUT_INVALID', errors: normalized.errors,
        });
      }
      const value = normalized.value;
      const nextGenre = value.genre !== undefined ? value.genre : String(work.genre || '');
      const nextWorld = value.world_mode !== undefined ? value.world_mode : String(work.world_mode || '');
      const nextTone = value.tone !== undefined ? JSON.stringify(value.tone) : String(work.tone_json || '{}');
      // genre_source 固定 manual：作者经 PUT 设置的题材边界，来源就是作者手动。
      prepare('UPDATE works SET genre = ?, world_mode = ?, tone_json = ?, genre_source = ?, updated_at = ? WHERE id = ?')
        .run(nextGenre, nextWorld, nextTone, 'manual', now(), workId);
      touchWork(workId);
      try { notifyChange('works', { workId, id: workId }); } catch (_) { /* 同步是旁路 */ }
      const updated = prepare('SELECT * FROM works WHERE id = ?').get(workId);
      return sendJSON(res, 200, {
        ok: true, contract: resolveWorkContract(updated),
        feedback: canonStore.recentFeedbackText(workId, 20),
        feedback_rows: canonStore.listFeedback({ workId, limit: 20 }),
      });
    }
    return sendError(res, 405, 'Method not allowed');
  }
  // ---------- 设定变更集（G1，2026-12-19）：change set 通道 ----------
  // 写接口一律作者通道（模型侧不能直接写/应用；模型只通过 AI 输出 → 宿主 stage/append 落 draft）。
  // 读接口（GET change-sets / feedback）不限制通道。所有写操作成功后 touchWork 让上下文缓存失效。
  if (resource === 'novel' && segments[2] === 'canon') {
    if (segments[3] === 'feedback' && method === 'GET') {
      const workId = parsePositiveInt(query.work_id);
      if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const limitRaw = Number(query.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.trunc(limitRaw)) : 50;
      return sendJSON(res, 200, { ok: true, feedback: canonStore.listFeedback({ workId, limit }) });
    }
    if (segments[3] === 'change-sets') {
      const setId = segments[4] === undefined ? null : parseId(segments[4]);
      const action = segments[5] || '';
      if (segments[4] === undefined) {
        if (method === 'GET') {
          const workId = parsePositiveInt(query.work_id);
          if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
          if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
          let chapterId = null;
          if (query.chapter_id !== undefined && query.chapter_id !== '') {
            chapterId = parsePositiveInt(query.chapter_id);
            if (chapterId === null) return sendError(res, 400, 'chapter_id 必须是正整数');
          }
          // CR-26：默认只返回最近 200 组（按 id DESC）；可用 limit 显式调整（1–500）。
          // 旧调用方不传 limit 时仍拿最新一组优先的列表；长跑作品不再把全部 before/after 大 JSON 一次吐出。
          const limitRaw = Number(query.limit);
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.trunc(limitRaw)) : 200;
          const changeSets = canonStore.listChangeSets({ workId, chapterId, status: asString(query.status, ''), limit });
          return sendJSON(res, 200, { ok: true, change_sets: changeSets, limit });
        }
        if (method === 'POST') {
          const author = requireAuthorChannel(req, '设定变更');
          if (!author.ok) return sendError(res, author.status, author.message);
          const body = await readBody(req);
          const workId = parsePositiveInt(body.work_id);
          if (workId === null) return sendError(res, 400, '缺少 work_id（正整数）');
          if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
          let chapterId = null;
          if (body.chapter_id !== undefined && body.chapter_id !== null && body.chapter_id !== '') {
            chapterId = parsePositiveInt(body.chapter_id);
            if (chapterId === null) return sendError(res, 400, 'chapter_id 必须是正整数');
          }
          try {
            const created = canonStore.createChangeSet({
              workId, chapterId,
              mode: asString(body.mode, 'manual') || 'manual',
              runId: asString(body.run_id, ''),
              summary: body.summary !== undefined ? asString(body.summary, '') : undefined,
              changes: body.changes,
              sourceTextSha: asString(body.source_text_sha, ''),
              sourceText: typeof body.source_text === 'string' ? body.source_text : '',
            });
            return sendJSON(res, 200, { ok: true, change_set: created.change_set });
          } catch (e) { return canonRouteError(res, e); }
        }
        return sendError(res, 405, 'Method not allowed');
      }
      if (segments[4] !== undefined && setId === null) return sendError(res, 404, '变更集 id 必须是正整数');
      if (setId !== null && action === '') {
        if (method === 'GET') {
          const changeSet = canonStore.getChangeSet(setId);
          if (!changeSet) return sendError(res, 404, `设定变更集 #${setId} 不存在`);
          return sendJSON(res, 200, { ok: true, change_set: changeSet });
        }
        if (method === 'PATCH') {
          const author = requireAuthorChannel(req, '设定变更');
          if (!author.ok) return sendError(res, author.status, author.message);
          const body = await readBody(req);
          try {
            const appended = canonStore.appendChanges(setId, {
              append_changes: body.append_changes !== undefined ? body.append_changes : body.changes,
              summary: body.summary,
              source_text_sha: body.source_text_sha,
              source_text: typeof body.source_text === 'string' ? body.source_text : '',
            });
            return sendJSON(res, 200, { ok: true, change_set: appended.change_set });
          } catch (e) { return canonRouteError(res, e); }
        }
        return sendError(res, 405, 'Method not allowed');
      }
      if (setId !== null && ['revise', 'apply', 'discard', 'revert'].includes(action) && method === 'POST') {
        const author = requireAuthorChannel(req, '设定变更');
        if (!author.ok) return sendError(res, author.status, author.message);
        const body = await readBody(req);
        try {
          if (action === 'revise') {
            const result = canonStore.revise(setId, { decisions: body.decisions, note: body.note });
            const wid = Number(result.change_set?.work_id) || 0;
            if (wid) touchWork(wid);
            return sendJSON(res, 200, result);
          }
          if (action === 'apply') {
            // 应用与决策记录同一事务：withTx 是深度感知事务原语，失败整次回滚。
            const result = withTx(() => applyCanonChangeSetTxWithIso(setId, {
              decisions: body.decisions,
              workId: body.work_id !== undefined && body.work_id !== null && body.work_id !== '' ? body.work_id : undefined,
            }));
            const wid = Number(result.change_set?.work_id) || 0;
            if (wid) {
              touchWork(wid);
              notifyCanonTargets(wid, result.change_set);
            }
            return sendJSON(res, 200, result);
          }
          if (action === 'discard') {
            const result = canonStore.discardChangeSet(setId, { workId: body.work_id });
            return sendJSON(res, 200, { ok: true, change_set: result.change_set });
          }
          // revert
          const result = canonStore.revertChangeSet(setId, { workId: body.work_id });
          const wid = Number(result.change_set?.work_id) || 0;
          if (wid) {
            touchWork(wid);
            notifyCanonTargets(wid, result.change_set);
          }
          return sendJSON(res, 200, result);
        } catch (e) { return canonRouteError(res, e); }
      }
      return sendError(res, 404, '未知的设定变更集操作');
    }
    return sendError(res, 404, 'API not found');
  }
  // ---------- 作者审批（R02.2）：模型侧写入的执行边界 ----------
  // 创建/撤销**拒绝模型通道**（X-Novel-Agent），只有作者界面能产生审批；查询两种通道都可读。
  if (resource === 'novel' && segments[2] === 'approvals') {
    if (method === 'GET') {
      const workId = Number(query.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      return sendJSON(res, 200, {
        ok: true,
        ops: Approvals.APPROVAL_OPS,
        approvals: Approvals.listApprovals(workId, { status: asString(query.status, 'active') || 'active', limit: Number(query.limit) || 50 }),
      });
    }
    if (method === 'POST' && (segments[3] === undefined || segments[3] === '')) {
      if (isAgentRequest(req)) return sendError(res, 403, '审批不能由模型侧创建：请作者在工坊界面确认（该请求带 X-Novel-Agent 标记）');
      const body = await readBody(req);
      const workId = Number(body.work_id);
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const op = asString(body.op, '');
      if (!Approvals.APPROVAL_OPS.includes(op)) return sendError(res, 400, `op 必须是 ${Approvals.APPROVAL_OPS.join(' / ')}`);
      let chapterId = Number(body.chapter_id) || null;
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => n > 0) : [];
      if ((op === 'chapter_save' || op === 'state_proposal_apply' || op === 'proposal_apply') && !chapterId && op === 'chapter_save') {
        return sendError(res, 400, 'chapter_save 审批需要 chapter_id');
      }
      // 基线与绑定一律由**服务端**计算，不接受客户端自报（客户端说谎没有意义）。
      let baselineHash = '';
      const binding = {};
      if (op === 'chapter_save') {
        const chapter = prepare('SELECT id, work_id, content FROM chapters WHERE id = ?').get(chapterId);
        if (!chapter) return sendError(res, 404, '章节不存在');
        if (Number(chapter.work_id) !== workId) return sendError(res, 400, '章节不属于该作品');
        baselineHash = Approvals.chapterBaselineHash(chapter.content);
        binding.chapter_id = chapterId;
      }
      if (op === 'state_proposal_apply' || op === 'proposal_apply') {
        if (!ids.length) return sendError(res, 400, '该操作的审批需要 ids（要授权的提案集合）');
        const rows = [];
        if (op === 'state_proposal_apply') {
          if (!StoryState.isEnabled(workId)) return sendError(res, 400, '该作品未开启确定性故事状态');
          for (const id of ids) {
            const r = StoryState.getProposal(id);
            if (!r) return sendError(res, 404, `提案 #${id} 不存在`);
            if (Number(r.work_id) !== workId) return sendError(res, 400, `提案 #${id} 不属于该作品`);
            rows.push(r);
          }
          baselineHash = Approvals.proposalsBaselineHash(rows);
        } else {
          for (const id of ids) {
            const r = prepare('SELECT *, \'event\' AS source_table FROM story_event_proposals WHERE id = ? AND work_id = ?').get(id, workId)
              || prepare('SELECT *, \'memory\' AS source_table FROM story_memory_proposals WHERE id = ? AND work_id = ?').get(id, workId);
            if (!r) return sendError(res, 404, `提案 #${id} 不存在或不属于该作品`);
            rows.push(r);
          }
          baselineHash = Approvals.legacyProposalsBaselineHash(rows);
        }
        binding.proposals = ids;
        binding.hashes = Object.fromEntries(rows.map((r) => [String(r.id), op === 'state_proposal_apply' ? Approvals.proposalHash(r) : Approvals.legacyProposalHash(r)]));
      }
      if (op === 'state_rollback') {
        const snapshotId = Number(body.snapshot_id) || 0;
        if (!snapshotId) return sendError(res, 400, 'state_rollback 审批需要 snapshot_id');
        const snap = StoryState.getSnapshot(snapshotId);
        if (!snap) return sendError(res, 404, '快照不存在');
        if (Number(snap.work_id) !== workId) return sendError(res, 400, '快照不属于该作品');
        baselineHash = String(snap.state_hash || '');
        binding.snapshot_id = snapshotId;
      }
      // P01：伏笔状态是一次性审批的合法 op，但此前创建分支**没有写绑定**，
      // 于是 checkBinding 永远拿到空 event_id → 带审批也永远失败（整条授权链是死的）。
      // 绑定由服务端从真实存储计算：事件必须存在、属于该作品、且是伏笔。
      if (op === 'foreshadow_status') {
        const eventId = parsePositiveInt(body.event_id);
        const target = asString(body.status, '');
        if (eventId === null) return sendError(res, 400, 'foreshadow_status 审批需要 event_id（正整数）');
        if (!['open', 'resolved', 'dropped'].includes(target)) return sendError(res, 400, 'foreshadow_status 审批需要 status（open/resolved/dropped）');
        const ev = prepare('SELECT id, work_id, kind FROM story_events WHERE id = ?').get(eventId);
        if (!ev || String(ev.kind) !== 'foreshadow') return sendError(res, 404, '伏笔不存在');
        if (Number(ev.work_id) !== workId) return sendError(res, 400, '伏笔不属于该作品');
        binding.event_id = eventId;
        binding.status = target;
      }
      // 时态引擎（T2/T4）：一次性作者授权精确绑定到「某个提案组 / 某组更正 / 某次重建运行」；
      // 基线与绑定一律由服务端从真实存储计算，客户端自报无效。
      if (op === 'temporal_apply') {
        const bindingId = asString(body.binding_id, '');
        if (!bindingId) return sendError(res, 400, 'temporal_apply 审批需要 binding_id（要授权的提案组）');
        const info = StoryState.Temporal.proposalPayloadHash({ workId, chapterId, bindingId });
        if (!info.ok) return sendError(res, 404, info.reason || '提案组不存在');
        if (!chapterId) chapterId = info.chapter_id;
        baselineHash = String(info.payload_hash || '');
        binding.binding_id = info.binding_id;
        binding.revision_id = info.revision_id;
        binding.payload_hash = info.payload_hash;
      }
      if (op === 'temporal_correction') {
        const corrections = Array.isArray(body.corrections) ? body.corrections : [];
        if (!chapterId) return sendError(res, 400, 'temporal_correction 审批需要 chapter_id（更正生效位置）');
        if (!corrections.length) return sendError(res, 400, 'temporal_correction 审批需要 corrections');
        baselineHash = StoryState.Temporal.correctionsHashOf(corrections);
        binding.chapter_id = chapterId;
        binding.corrections_hash = baselineHash;
      }
      if (op === 'repair_run_start') {
        const rootChapterId = Number(body.root_chapter_id) || 0;
        if (!rootChapterId) return sendError(res, 400, 'repair_run_start 审批需要 root_chapter_id（根章节）');
        const info = TemporalRepairRunner.repairStartBinding({ workId, rootChapterId, chapterIds: Array.isArray(body.chapter_ids) ? body.chapter_ids : null });
        if (!info.ok) return sendError(res, 400, info.reason || '无法计算重建范围');
        baselineHash = String(info.baseline_hash || '');
        binding.root_chapter_id = info.binding.root_chapter_id;
        binding.base_commit_id = info.binding.base_commit_id;
        binding.scope_hash = info.binding.scope_hash;
      }
      if (op === 'repair_run_apply') {
        const runId = asString(body.run_id, '');
        if (!runId) return sendError(res, 400, 'repair_run_apply 审批需要 run_id');
        const info = TemporalRepairRunner.repairApplyBinding({ workId, runId });
        if (!info.ok) return sendError(res, 404, info.reason || '重建运行不存在');
        if (!info.ready) return sendError(res, 409, `重建运行尚未就绪（${info.run_status}）：请先完成候选重建`);
        baselineHash = String(info.baseline_hash || '');
        binding.run_id = String(info.run_id);
        binding.manifest_hash = String(info.manifest_hash || '');
      }
      const row = Approvals.createApproval({
        workId, chapterId, op, baselineHash, binding,
        note: asString(body.note, ''), ttlMs: Number(body.ttl_ms) || undefined,
      });
      return sendJSON(res, 201, {
        ok: true, ...row,
        note: '一次性审批已创建。模型侧（X-Novel-Agent）引用 approval id 才能执行该写入；消费即失效。',
      });
    }
    if (method === 'POST' && segments[3] === 'revoke') {
      if (isAgentRequest(req)) return sendError(res, 403, '审批撤销只能由作者界面发起');
      const body = await readBody(req);
      const verdict = Approvals.revokeApproval(asString(body.id, ''), { by: 'author' });
      if (!verdict.ok) return sendError(res, 404, '审批不存在或已被消费/撤销');
      return sendJSON(res, 200, { ok: true, id: verdict.id, status: 'revoked' });
    }
  }
  // ---------- 整次采纳：正文 + 选中提案，一个事务（R03） ----------
  // 历史缺陷形状：前端先 chapter_save、再另发一次 proposals/apply —— 两次 fetch 之间没有任何
  // 原子性保证（旧实现还有"未 await / 先关弹窗再读勾选集合"）。这里把"一次采纳"做成宿主边界：
  // 同一 SQLite 事务里校验基线 → 应用状态提案 → 旧提案入账 → 写正文与历史版本 → 落投影 outbox。
  if (resource === 'novel' && segments[2] === 'adopt' && method === 'POST') {
    if (isAgentRequest(req)) {
      return sendError(res, 403, '采纳是作者界面动作：模型侧请走 chapter_save / state 提案的单条审批通道（整次采纳不接受 X-Novel-Agent）');
    }
    const body = await readBody(req);
    const workId = Number(body.work_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
    const chapterId = Number(body.chapter_id) || null;
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (chapterId && !chapter) return sendError(res, 404, '章节不存在');
    if (chapter && Number(chapter.work_id) !== workId) return sendError(res, 400, '章节不属于该作品');
    const contentProvided = typeof body.content === 'string' && body.content.trim() !== '';
    if (!contentProvided && !chapterId) return sendError(res, 400, 'adopt 需要 content（新正文）或 chapter_id 之一');
    const dedupe = (list) => [...new Set(list)];
    const stateSel = dedupe((Array.isArray(body.state_proposal_ids) ? body.state_proposal_ids : []).map(Number).filter((n) => n > 0));
    // 2026-10-06：旧提案引用**带类型**（'event:1' / {type,id}），不再用裸 id 去两张表各查一遍。
    // 传了 refs 就以 refs 为准（旧客户端的 legacy_proposal_ids 仍被接受，按"事件优先"解析成唯一一行）。
    const legacyRefs = normalizeProposalRefs(body.legacy_proposal_refs, body.legacy_proposal_ids);
    const legacySel = dedupe(legacyRefs.map((r) => r.id));
    const expected = body.expected && typeof body.expected === 'object' ? body.expected : {};
    const opKey = asString(body.operation_key, '').trim();
    if (opKey.length < 8) return sendError(res, 400, '缺少 operation_key（整次采纳的幂等键，至少 8 个字符）');
    // ── P0 合并保护（2026-10-22）──────────────────────────────────────────────
    // 事故形状：修稿候选是"几分钟前"的整章重写，作者在差异预览之后又改过正文，
    // 点「合并到正文」时旧实现只写一条 review_merge_overwrite 警告就照样整篇覆盖。
    // 覆盖本身可回退（旧稿进历史版本），但"作者以为只是合并"与"作者知道自己要覆盖"是两回事，
    // 所以这里把作者意图显式化，由服务端在事务内裁决：
    //   · normal（默认）：基线不一致 → 409 REVISION_BASE_STALE，一个字节都不写；
    //   · explicit_force：作者在「明确覆盖」框里二次确认过 → 允许写，但必须留痕（审计日志 + 旧稿历史版本）。
    // force_ack 不是安全边界（本地应用无法证明点击者是谁），它的作用是让"顺手点合并"与
    // "确认覆盖"在协议层就是两个不同的请求 —— 少一个字段就覆盖不了。
    const FORCE_ACK = 'confirmed-by-author';
    const adoptMode = asString(body.mode, '') === 'explicit_force' ? 'explicit_force' : 'normal';
    const forceAck = asString(expected.force_ack ?? body.force_ack, '');
    // 未通过的条目编号随采纳一起记录：合并部分候选**不等于**这些条目已修复，
    // 事后排查必须能从采纳记录里看到"当时还欠哪几条"。
    const unresolvedIssueIds = [...new Set((Array.isArray(body.unresolved_issue_ids) ? body.unresolved_issue_ids : [])
      .map((s) => asString(s, '').trim()).filter(Boolean))].slice(0, 100);
    // ── 设定变更集（2026-12-19，契约 §3）：可选字段 ──────────────────────────────
    // 旧请求不传 canon_change_set_id / canon_decisions 时：norm、payloadHash、事务内容、响应形状
    // 全部与改造前逐字节一致（幂等键不能因为加了新字段而漂移，否则旧 operation_key 重放会 409）。
    let canonChangeSetId = null;
    const canonIdRaw = body.canon_change_set_id;
    if (canonIdRaw !== undefined && canonIdRaw !== null && canonIdRaw !== '') {
      canonChangeSetId = parsePositiveInt(canonIdRaw);
      if (canonChangeSetId === null) return sendError(res, 400, 'canon_change_set_id 必须是正整数');
    }
    let canonDecisions = [];
    if (body.canon_decisions !== undefined && body.canon_decisions !== null) {
      if (!Array.isArray(body.canon_decisions)) return sendError(res, 400, 'canon_decisions 必须是数组');
      const normDec = normalizeCanonDecisions(body.canon_decisions);
      if (!normDec.ok) {
        return sendError(res, 400, `canon_decisions 校验失败：${normDec.errors.map((x) => x.message).join('；')}`, {
          code: 'CANON_DECISION_INVALID', errors: normDec.errors,
        });
      }
      canonDecisions = normDec.decisions;
      if (canonDecisions.length && canonChangeSetId === null) {
        return sendError(res, 400, 'canon_decisions 需要同时提供 canon_change_set_id');
      }
    }
    if (adoptMode === 'explicit_force' && forceAck !== FORCE_ACK) {
      return sendError(res, 409, '明确强制覆盖需要作者二次确认（force_ack 缺失）：普通合并不会覆盖基线已变的正文，请走「明确覆盖」入口', {
        code: 'REVISION_FORCE_NOT_CONFIRMED',
      });
    }
    // 候选一致性：验收跑在 H1 上、要合并的却是 H2 → 旧结论不能拿来给新候选背书（§4.3 规则 2）。
    // 两边都是客户端算的同族指纹（contentHashOf），这里只做"是不是同一份"的比较。
    const candidateHashWant = asString(expected.candidate_hash, '');
    const verifiedCandidateHash = asString(expected.verified_candidate_hash, '');
    if (candidateHashWant && verifiedCandidateHash && candidateHashWant !== verifiedCandidateHash) {
      return sendError(res, 409, '要合并的候选与通过验收的候选不是同一份（hash 不一致）：请重新复验这份候选后再合并', {
        code: 'REVISION_VERIFICATION_STALE',
      });
    }
    // ── M9：复验闸移到服务端 ──────────────────────────────────────────────────
    // 旧缺陷：是否复验全由前端决定——两个 hash 都是客户端传的，跳过复验照样能合并。
    // 现在：只要这次合并**声明了候选指纹**（expected.candidate_hash），就必须有服务端回执。
    // 为什么以"声明了候选指纹"为触发条件：AI 采纳 / OCB 等路径本来就没有"复验候选"这一步，
    // 把闸套到它们身上会误伤真实工作流；只有修稿合并会带候选指纹。
    // 判定优先级：回执里存了 content_hash（复验时给了正文）→ 必须等于 sha16(body.content)，
    // 这是服务端能自证的一版；否则退回"回执候选指纹 == 本次声明的候选指纹"的最小证据。
    // 明确覆盖通道（explicit_force + force_ack）不受影响：作者自己承担覆盖风险，且审计会记录。
    const forceChannel = adoptMode === 'explicit_force' && forceAck === FORCE_ACK;
    // 2026-12-09（作者授权，P2-01 收口）：「已复验才可合并」改为**服务端强制**，且触发条件不再
    // 依赖客户端带不带 `expected.candidate_hash`——少带一个字段就整条闸门消失的洞已经堵上。
    // 判定：只要这次采纳声明 `adopt_kind === 'review_merge'`（修稿/旧审稿/补丁合并通道），
    // 就必须有服务端复验回执；`explicit_force`（作者在冲突框二次确认的明确覆盖）不受影响，
    // 因为它本就是"作者自担风险的出口"，且审计与会话内留痕仍在。
    // 旧审稿/补丁路径以前没有复验结论 → 现在会被 409 `REVISION_NOT_VERIFIED` 挡回，
    // 这是**有意变更**（作者 2026-12-09 决定）：先复验再合并，或走明确覆盖。
    // AI 采纳（adopt_kind 为 ai_result 等）与编辑器直接采纳没有"复验候选"这一步，不受影响。
    const reviewMergeChannel = asString(body.adopt_kind, '') === 'review_merge';
    if (contentProvided && !forceChannel && (candidateHashWant || reviewMergeChannel)) {
      const serverContentHash = sha16(String(body.content));
      const receipt = readRevisionVerifiedReceipt(workId, chapterId);
      const receiptContentHash = receipt ? asString(receipt.content_hash, '') : '';
      const receiptCandidateHash = receipt ? asString(receipt.candidate_hash, '') : '';
      // R2-06：回执的 verdict 也参与判定。旧回执都是 app.js 写的 VERIFIED_CANDIDATE；
      // 若历史数据里出现了别的结论，它不该让这份候选通过合并闸。
      const receiptVerdictOk = Boolean(receipt) && receipt.verdict === 'VERIFIED_CANDIDATE';
      const verified = receiptVerdictOk && (
        (receiptContentHash && receiptContentHash === serverContentHash)
        || (!receiptContentHash && receiptCandidateHash && receiptCandidateHash === candidateHashWant)
      );
      if (!verified) {
        return sendError(res, 409, '这份候选还没有服务端复验回执（或回执对应的是另一版）：请先复验这份候选，或走「明确覆盖」入口（会在历史版本与审计里留痕）', {
          code: 'REVISION_NOT_VERIFIED',
        });
      }
    }
    const norm = {
      work_id: workId,
      chapter_id: chapterId,
      content_hash: contentProvided ? sha16(String(body.content)) : '',
      title: contentProvided && body.title !== undefined ? asString(body.title, '') : '',
      summary: contentProvided && body.summary !== undefined ? asString(body.summary, '') : '',
      state_proposal_ids: stateSel,
      legacy_proposal_ids: legacySel,
      // 幂等键要把"作者勾的到底是哪几行"也钉进去：光有裸 id 时，event:1 与 memory:1 的
      // 指纹会一样，同一个 operation_key 配不同选择会被误判成"原样重放"。
      legacy_proposal_refs: legacyRefs.map((r) => `${r.type}:${r.id}`),
      // 幂等指纹必须覆盖"这次采纳是什么意图"：同一个 key 换个 mode 重放，
      // 语义已经从"合并"变成"覆盖"，不能当成原样重放（否则审计里会缺这一次覆盖）。
      mode: adoptMode,
      unresolved_issue_ids: unresolvedIssueIds,
      expected: {
        content_hash: asString(expected.content_hash, ''),
        candidate_hash: candidateHashWant,
        verified_candidate_hash: verifiedCandidateHash,
        force_ack: forceAck,
        base_conflict: asString(expected.base_conflict, ''),
        // P1-10：并发基线的**第二形态**。`content_hash` 要求调用方拿到服务端正文原文才能算，
        // 而前端手里就有章节行的 `updated_at`（编辑保存的乐观锁 `_if_updated_at` 用的也是它）。
        // 两者取其一即可表达"我这次采纳基于哪一版正文"；都没给才表示调用方不作并发校验。
        updated_at: asString(expected.updated_at ?? body._if_updated_at, ''),
        state_hashes: expected.state_hashes && typeof expected.state_hashes === 'object' ? expected.state_hashes : {},
        legacy_hashes: expected.legacy_hashes && typeof expected.legacy_hashes === 'object' ? expected.legacy_hashes : {},
      },
    };
    // 只有带了 canon 字段才进幂等指纹：旧请求的 payloadHash 与改造前逐字节相同。
    if (canonChangeSetId !== null) {
      norm.canon_change_set_id = canonChangeSetId;
      if (canonDecisions.length) {
        norm.canon_decisions = canonDecisions.map((d) => ({
          item_id: d.item_id,
          action: d.action,
          value: d.value === undefined ? null : d.value,
          note: d.note || '',
        }));
      }
    }
    const payloadHash = sha16(stableStringify(norm));
    const prior = prepare('SELECT * FROM adoption_operations WHERE idempotency_key = ?').get(opKey);
    if (prior) {
      if (String(prior.payload_hash) !== payloadHash) {
        return sendError(res, 409, '同一 operation_key 提交了不同内容（幂等键冲突）：原样重放返回原结果；要改内容请换新的 operation_key');
      }
      let saved = {};
      try { saved = JSON.parse(prior.result_json || '{}'); } catch (_) { saved = {}; }
      return sendJSON(res, 200, { ok: true, replayed: true, ...saved });
    }
    // 事务外预检（快速失败；真正的裁决在事务内重做一遍）
    const stateHashes = {};
    for (const id of stateSel) {
      const p = StoryState.getProposal(id);
      if (!p) return sendError(res, 404, `状态提案 #${id} 不存在`);
      if (Number(p.work_id) !== workId) return sendError(res, 400, `状态提案 #${id} 不属于该作品`);
      if (String(p.state) !== 'pending') return sendError(res, 409, `状态提案 #${id} 当前状态为 ${p.state}，不能应用（请刷新后重新选择）`);
      stateHashes[String(id)] = Approvals.proposalHash(p);
    }
    const legacyHashes = {};
    for (const ref of legacyRefs) {
      const r = proposalRowOfRef(workId, ref);
      const label = ref.type === 'memory' ? '长期记忆提案' : '提案';
      if (!r) return sendError(res, 404, `${label} #${ref.id} 不存在或不属于该作品`);
      if (String(r.status) !== 'pending') return sendError(res, 409, `提案 #${ref.id} 已处理过（状态 ${r.status}）`);
      // 两套键都记：带类型的键给新客户端，裸 id 键保持旧客户端的 legacy_hashes 口径可用
      //（有同号时以"事件优先"为准，因为裸 id 本身就是这么解析的）。
      legacyHashes[`${ref.type}:${ref.id}`] = Approvals.legacyProposalHash(r);
      if (legacyHashes[String(ref.id)] === undefined) legacyHashes[String(ref.id)] = Approvals.legacyProposalHash(r);
    }
    if (stateSel.length && !StoryState.isEnabled(workId)) return sendError(res, 400, '该作品未开启确定性故事状态，不能采纳状态提案');
    for (const [id, wantHash] of Object.entries(expected.state_hashes || {})) {
      if (wantHash && stateHashes[String(id)] && wantHash !== stateHashes[String(id)]) {
        return sendError(res, 409, `状态提案 #${id} 的内容在界面确认后发生了变化，请重新审阅后再采纳`);
      }
    }
    for (const [id, wantHash] of Object.entries(expected.legacy_hashes || {})) {
      if (wantHash && legacyHashes[String(id)] && wantHash !== legacyHashes[String(id)]) {
        return sendError(res, 409, `提案 #${id} 的内容在界面确认后发生了变化，请重新审阅后再采纳`);
      }
    }
    // 设定变更集预检（快速失败；真正的裁决在事务内 applyChangeSetTx 里重做一遍）。
    if (canonChangeSetId !== null) {
      const preSet = canonStore.getChangeSet(canonChangeSetId);
      if (!preSet) return sendError(res, 404, `设定变更集 #${canonChangeSetId} 不存在`);
      if (Number(preSet.work_id) !== workId) return sendError(res, 400, `设定变更集 #${canonChangeSetId} 不属于该作品`);
      if (preSet.chapter_id && chapterId && Number(preSet.chapter_id) !== Number(chapterId)) {
        return sendError(res, 400, `设定变更集 #${canonChangeSetId} 属于第 ${preSet.chapter_id} 章，与本次采纳章节（#${chapterId}）不一致`);
      }
      if (preSet.status === 'discarded') return sendError(res, 409, `设定变更集 #${canonChangeSetId} 已丢弃，不能应用`);
      if (preSet.status === 'superseded') return sendError(res, 409, `设定变更集 #${canonChangeSetId} 已被新修订取代，不能应用；请应用最新变更集`);
      const setItemIds = new Set((preSet.items || []).map((it) => Number(it.id)));
      for (const d of canonDecisions) {
        if (!setItemIds.has(Number(d.item_id))) {
          return sendError(res, 400, `canon_decisions 里的变更项 #${d.item_id} 不属于设定变更集 #${canonChangeSetId}`, { code: 'CANON_ITEM_NOT_FOUND' });
        }
      }
    }
    let result;
    try {
      result = withTx(() => {
        const freshChapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
        if (chapterId && !freshChapter) throw new Error('章节在采纳过程中被删除');
        const contentHashBefore = freshChapter ? Approvals.chapterBaselineHash(freshChapter.content) : '';
        // P0（2026-10-22）：基线闸门从"提示"升格为"事务内拒绝"。
        // 必须先算：这是唯一一处能同时看到"提交方认为的基线"与"库里现在的基线"的地方，
        // 而且它在 withTx 内 —— 拒绝时不会留下半套状态（正文/历史版本/提案/outbox 都没动）。
        let forcedOverwrite = false;
        if (contentProvided && chapterId && expected.content_hash && expected.content_hash !== contentHashBefore) {
          const err = new Error(adoptMode === 'explicit_force'
            // 明确覆盖仍然要求"客户端刚读到的基线"就是库里这一版：否则作者确认的是 A 版、
            // 覆盖掉的却是 B 版 —— 那不是他点的那个动作，宁可让他重来一次。
            ? '你确认覆盖之后正文又变了（基线 hash 不一致）：为避免覆盖掉你还没看过的内容，本次未写入；请重新点一次合并'
            : '本章正文在你预览之后被改过（基线 hash 不一致）：普通合并不会覆盖它。'
              + '请先查看差异或在当前正文上重算候选；确需用这份旧候选替换，请走「明确覆盖」并二次确认');
          err.status = 409;
          err.code = adoptMode === 'explicit_force' ? 'REVISION_BASE_CHANGED_AGAIN' : 'REVISION_BASE_STALE';
          throw err;
        }
        // 只有"要写正文的采纳"才有覆盖这回事：只入账提案的采纳不该被要求声明基线冲突。
        if (adoptMode === 'explicit_force' && contentProvided && chapterId) {
          // 作者声明"我知道正文在预览之后变过，仍要用这份候选替换"。缺这句就不许覆盖 ——
          // 让"顺手点合并"与"确认覆盖"在协议层就是两个请求。
          if (asString(expected.base_conflict, '') !== 'BASE_CHANGED_SINCE_PREVIEW') {
            const err = new Error('明确覆盖需要声明"基线已变"（base_conflict 缺失）：本次未写入');
            err.status = 409;
            err.code = 'REVISION_FORCE_NOT_CONFIRMED';
            throw err;
          }
          forcedOverwrite = true;
        }
        // P1-10：`expected.updated_at` 是并发基线的**第二形态**（见上面 norm.expected 的字段注释）。
        // 旧实现只认 content_hash，而 AI 采纳这条路径从不传它 —— 于是这道闸门**恒不成立**：
        // 两个窗口（或一窗 + 一次 AI 采纳）同时提交时，后提交者静默覆盖先提交者。
        // 旧稿仍会进历史版本（所以不是不可逆），但这不该发生，且作者不会收到任何提示。
        //
        // 2026-10-02 事故修正（本轮）：改成**只有确实存在并发覆盖风险时才拒绝**。
        //   · content_hash 是正文的**内容基线**：调用方先取一次权威基线再提交，只要这期间
        //     没有别人的写入落地，hash 必然一致 —— 于是本页自己的保存（点"替换当前正文"时
        //     applyAIReply 先 manualSaveChapter、再采纳）只会推进 updated_at，不会改变内容，
        //     不再被误判成"其它窗口改过"而把整次采纳回滚。
        //   · 真并发（别人写入且内容确实变了）仍被上一道 hash 闸门拦下 —— 保护没有被削弱。
        //   · 未带 content_hash 的老客户端保持原 temporal 判据（updated_at），语义不变。
        // 判据顺序有意如此：先认内容，再退回时间戳；两者都在事务内用**重读后的行**比对。
        // explicit_force 不走这条：作者已经在冲突框里确认过"要覆盖当前这一版"，
        // 再用时间戳把他拦住只会变成"确认了也进不去"（而内容基线那一道在 force 下仍然生效）。
        if (adoptMode !== 'explicit_force' && contentProvided && chapterId && !expected.content_hash && expected.updated_at && freshChapter
            && String(freshChapter.updated_at) !== String(expected.updated_at)) {
          throw new Error('本章正文在本页保存之后版本已推进（很可能就是本页上一次自动保存，版本标记已过期），为避免覆盖更新的内容已拒绝采纳；请直接重试这次采纳');
        }
        // 1) 状态提案：内核自带的陈旧检查会拒绝 stale 项（这里直接让整次采纳回滚）
        const stateApplied = [];
        for (const id of stateSel) {
          const fresh = StoryState.getProposal(id);
          if (!fresh) throw new Error(`状态提案 #${id} 不存在`);
          if (Number(fresh.work_id) !== workId) throw new Error(`状态提案 #${id} 不属于该作品`);
          if (String(fresh.state) !== 'pending') throw new Error(`状态提案 #${id} 状态为 ${fresh.state}，不能应用`);
          if (stateHashes[String(id)] && Approvals.proposalHash(fresh) !== stateHashes[String(id)]) {
            throw new Error(`状态提案 #${id} 在采纳过程中被修改，请重新审阅`);
          }
          const r = StoryState.applyProposal(id);
          if (!r || r.ok !== true) throw new Error(`状态提案 #${id} 未应用：${(r && (r.reason || r.decision)) || '未知原因'}`);
          stateApplied.push({ proposal_id: id, snapshot_id: r.snapshot_id, state_hash_after: r.state_hash_after });
        }
        // 2) 旧提案（事件/长期记忆）：按**作者实际勾选的带类型引用**入账。
        //
        // 2026-10-06 两处口径修正（作者要求：护栏不得挡住正文写入）：
        //   · 完整性判据从"落地条数 === 勾选条数"改成"**每一条引用都有明确结局**"。
        //     旧判据把 applied 当成受理解，而空提案（summary/delta 都空）本来是走 rejected 的、
        //     却照样被 mark 成已处理 —— 于是它的计数永远凑不齐，与护栏拦下叠加后一起把整次采纳回滚。
        //   · 被零损失护栏拦下的记忆提案**不再回滚本次采纳**：它留在 pending 待作者修正，
        //     原因如实回包（legacy.guard_failed）。长期记忆的实体完整性仍不许静默破坏，
        //     但"这条记忆提案没进账"不该连累与它无关的正文。
        // 仍会让整次回滚的只剩真正的完整性失败：引用指向的行取不到、或状态已不是 pending。
        let legacyApplied = { events: 0, memories: 0 };
        let legacyGuardFailed = [];
        if (legacyRefs.length) {
          const settled = settleProposalsInTx(workId, { refs: legacyRefs, action: 'apply' });
          legacyGuardFailed = Array.isArray(settled.guard_failed) ? settled.guard_failed : [];
          const a = settled.applied || {};
          const r = settled.rejected || {};
          const accounted = Number(a.events || 0) + Number(a.memories || 0)
            + Number(r.events || 0) + Number(r.memories || 0) + legacyGuardFailed.length;
          const wanted = Number(settled.selected || 0);
          if (accounted !== wanted) {
            throw new Error(`旧提案未全部处理（已处理 ${accounted}/${wanted}）——已整次回滚`);
          }
          legacyApplied = { events: Number(a.events || 0), memories: Number(a.memories || 0) };
        }
        // 3) 正文（旧稿进历史版本）
        let contentVersionId = null;
        let contentHashAfter = contentHashBefore;
        let draftAppliedId = null;
        if (contentProvided && freshChapter) {
          const content = String(body.content);
          // 空正文覆盖护栏（同 checkEmptyOverwrite）：采纳这条通道同样能整章覆盖正文，
          // 而它此前只看 `body.content.trim() !== ''` —— 一串标签同样能通过。
          // 采纳不接受 confirm_empty（没有"采纳一版空稿"这种正当意图）。
          const block = checkEmptyOverwrite(freshChapter.content, content, { what: '本章正文' });
          if (block) {
            const err = new Error(block.message);
            err.status = block.status;
            err.code = block.code;
            throw err;
          }
          const title = body.title !== undefined ? asString(body.title, freshChapter.title) : freshChapter.title;
          const summary = body.summary !== undefined ? asString(body.summary, freshChapter.summary) : freshChapter.summary;
          const v = saveChapterVersion(chapterId, freshChapter.title, freshChapter.summary, freshChapter.content);
          prepare('UPDATE chapters SET title = ?, summary = ?, content = ?, updated_at = ? WHERE id = ?')
            .run(title, summary, content, now(), chapterId);
          // T2（W4）：整次采纳的正文与状态提案在同一事务里，修订记录也必须在其中。
          afterTemporalContentSave(workId, chapterId, content, 'adopt');
          // 正文由 AI 生成并落进本章 → 本章蓝图整章清空（与 chapter_save 同一条规则，
          // 见 clearChapterBlueprints 的说明）。同一事务：半边成功会留下"正文换了、蓝图还在"。
          clearChapterBlueprints(chapterId);
          contentVersionId = Number(v.id);
          contentHashAfter = Approvals.chapterBaselineHash(content);
          // 3b) 本次采纳消费掉的生成稿草稿：同一事务里标记为已应用（2026-10-02）。
          // mode='up-to'：连更早的未应用草稿一起标 —— 作者采纳的是最新那一版，更早那些
          // 已被它取代；只标最新一份的话，下一份几周前的旧稿会立刻顶上来变成
          // 「有未应用的生成稿」（实测撞到）。真正更新的草稿（id 更大）不受影响。
          // 放在正文事务内：正文写成功而标记失败会留下"已进正文却仍提示未应用"的假象。
          const latestDraft = prepare(`SELECT id FROM chapter_save_versions WHERE chapter_id = ? AND kind = 'draft' AND draft_applied = 0 ORDER BY created_at DESC, id DESC LIMIT 1`).get(chapterId);
          if (latestDraft) draftAppliedId = markDraftsApplied(chapterId, [Number(latestDraft.id)], { mode: 'up-to' }) ? Number(latestDraft.id) : null;
        }
        // 3c) 设定变更集（可选）：与正文/提案同一事务应用；失败抛错 → 整次采纳回滚（正文也不会写）。
        // 已在 applied 的变更集按幂等返回（重放/重复采纳不会二次应用）；rejected 项跳过不应用。
        let canonApplied = null;
        if (canonChangeSetId !== null) {
          const canonResult = applyCanonChangeSetTxWithIso(canonChangeSetId, { workId, decisions: canonDecisions, chapterId });
          canonApplied = {
            change_set_id: Number(canonResult.change_set?.id) || canonChangeSetId,
            revision: Number(canonResult.change_set?.revision) || 0,
            status: canonResult.change_set?.status || 'applied',
            applied: canonResult.applied || [],
            skipped: canonResult.skipped || [],
            feedback: canonResult.feedback || [],
            idempotent: canonResult.idempotent === true,
          };
        }
        // 4) 投影 outbox（与正文同一事务；外部调用在提交后由 worker 执行）
        const projections = [];
        if (contentProvided || stateApplied.length || legacyRefs.length || canonChangeSetId !== null) {
          const proj = enqueueProjectionInTx(workId, {
            chapterId, kind: 'ov_work_sync', dedupKey: `adopt:${opKey}`,
            payload: { reason: 'adopt', operation_key: opKey, chapter_id: chapterId, adopt_kind: asString(body.adopt_kind, '') },
          });
          if (proj.id) projections.push(proj.id);
        }
        const out = {
          ok: true,
          adopt: {
            operation_key: opKey, work_id: workId, chapter_id: chapterId,
            adopt_kind: asString(body.adopt_kind, ''),
            content_version_id: contentVersionId,
            content_hash_before: contentHashBefore, content_hash_after: contentHashAfter,
            // 本次采纳消费掉的生成稿草稿 id（null = 本来就没有待应用草稿）：
            // 让界面能据此刷新「取回生成稿」提示，而不是等下次整页刷新才发现状态已变。
            draft_applied_id: draftAppliedId,
            state_proposals: stateApplied,
            // guard_failed：被零损失护栏拦下的记忆提案（**已保留 pending**，可修正后再采纳）。
            // 它不再是整次采纳的失败原因 —— 正文照常写入，这里如实把原因交给界面。
            legacy: { ...legacyApplied, guard_failed: legacyGuardFailed },
            projection_ids: projections, replayed: false,
            // P0 审计面：这次采纳到底是"合并"还是"覆盖"、覆盖时基线是什么、当时还欠哪几条。
            // 界面据此显示「带未通过项采用」的实情，事后也能只凭采纳记录复盘（不用翻客户端日志）。
            mode: adoptMode,
            forced_overwrite: forcedOverwrite,
            base_hash_at_force: forcedOverwrite ? contentHashBefore : '',
            verified_candidate_hash: verifiedCandidateHash,
            unresolved_issue_ids: unresolvedIssueIds,
            // 只有本次请求带了 canon_change_set_id 才出现该字段（旧请求响应形状不变）。
            ...(canonApplied ? { canon: canonApplied } : {}),
          },
        };
        // 覆盖必须留一条**服务端**的审计事件：客户端的 review_merge_overwrite 只是"准备覆盖"的证据，
        // 这一条才是"这次覆盖真的提交了"（能区分"警告过"与"写成了"）。
        //
        // 为什么直接 INSERT app_logs 而不走 log()：log() 对非 error 级别是**内存缓冲 + 1 秒后批量落库**，
        // 于是「审计行」既不在本事务里（回滚也删不掉它 → 会留下"覆盖发生过"的假记录），
        // 又可能在一秒内崩溃时丢掉（那正是最需要它的时刻）。审计要的是确定性，不是低开销。
        if (forcedOverwrite) {
          prepare(`INSERT INTO app_logs (ts, layer, level, kind, message, context, dedup_key)
                   VALUES (?, 'server', 'warn', 'adopt_force_overwrite', ?, ?, ?)`).run(
            now(),
            `[整次采纳] 作者明确覆盖：第 ${chapterId} 章正文在候选之后变过，仍按二次确认写入（覆盖前那一版已存进历史版本）`,
            stableStringify({
              work_id: workId, chapter_id: chapterId, operation_key: opKey,
              adopt_kind: asString(body.adopt_kind, ''),
              content_hash_before: contentHashBefore, content_hash_after: contentHashAfter,
              content_version_id: contentVersionId,
              unresolved_issue_ids: unresolvedIssueIds,
              force_ack: forceAck,
            }),
            `adopt_force_overwrite|${opKey}`,
          );
        }
        prepare(`INSERT INTO adoption_operations (idempotency_key, payload_hash, work_id, chapter_id, result_json)
                 VALUES (?, ?, ?, ?, ?)`).run(opKey, payloadHash, workId, chapterId || 0, stableStringify(out));
        return out;
      });
    } catch (e) {
      return sendError(res, Number(e.status) || 409, `采纳失败（已整体回滚，未写入任何内容）：${e.message}`, e.code ? { code: e.code } : null);
    }
    touchWork(workId);
    notifyChange('chapters', { workId, id: chapterId || 0 });
    if (legacyRefs.length) notifyChange('events', { workId, id: workId });
    if (result.adopt && result.adopt.canon) {
      try { notifyCanonTargets(workId, canonStore.getChangeSet(Number(result.adopt.canon.change_set_id))); } catch (_) { /* 同步是旁路 */ }
    }
    maybeAutoCompressMemory(workId);
    drainProjectionOutbox().catch(() => { /* 失败保留 failed，界面可见可重试 */ });
    // 把提交后的真实版本标记随回包下发（2026-10-02）：界面用它更新本地章节行，
    // 后续的编辑保存乐观锁（_if_updated_at）才不会拿一个过期值去写。
    // 纯附加字段，老客户端忽略即可。
    if (contentProvided && chapterId) {
      const written = prepare('SELECT updated_at FROM chapters WHERE id = ?').get(chapterId);
      if (written) result.adopt.chapter_updated_at = String(written.updated_at || '');
    }
    return sendJSON(res, 200, result);
  }
  // 投影状态 / 恢复入口（R03/R04）：不是第二个调度器，只是 outbox 的查看与 retry。
  if (resource === 'novel' && segments[2] === 'projections') {
    if (method === 'GET') {
      const workId = Number(query.work_id) || 0;
      // R04：破坏性投影操作的审计（待删除集合 / 范围证明 / 结果）。
      if (segments[3] === 'audit') {
        if (!workId) return sendError(res, 400, '缺少 work_id');
        return sendJSON(res, 200, { ok: true, work_id: workId, audit: listProjectionAudit(workId, Number(query.limit) || 50) });
      }
      return sendJSON(res, 200, {
        ok: true, summary: projectionSummary(workId),
        projections: listProjections({ workId, status: asString(query.status, ''), limit: Number(query.limit) || 50 }),
      });
    }
    if (method === 'POST' && segments[3] === 'retry') {
      const body = await readBody(req);
      const reset = retryFailedProjections({ workId: Number(body.work_id) || 0, id: Number(body.id) || 0 });
      const drained = await drainProjectionOutbox();
      return sendJSON(res, 200, { ok: true, reset: reset.reset, ...drained });
    }
    // R04 replay：按**当前正式版本**重新投递投影（不删既有记忆；服务不可用时留在 pending）。
    if (method === 'POST' && segments[3] === 'replay') {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const out = replayWorkProjection(workId, { reason: asString(body.reason, 'manual_replay') });
      if (!out.ok) return sendError(res, out.code === 'not_found' ? 404 : 409, out.reason || '重放未执行');
      drainProjectionOutbox().catch(() => { /* 失败留在 outbox，界面可见可重试 */ });
      return sendJSON(res, 200, out);
    }
    // R04 rebuild：范围证明（dry-run 默认）→ 作者显式确认后才执行删除+重建。
    // 目标资源归属由 planRebuild 逐条证明（命名空间内 + 形状符合已知同步布局）；
    // 证明不了就拒绝执行，绝不"先删再重建"。
    if (method === 'POST' && segments[3] === 'rebuild') {
      if (isAgentRequest(req)) return sendError(res, 403, '重建/删除派生资源是作者界面动作（不接受 X-Novel-Agent），防止模型自批破坏性操作');
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const dryRun = body.dry_run === true || body.confirm !== true;
      const out = await rebuildWorkMemory(workId, { dryRun });
      if (!out.ok) return sendError(res, out.code === 'not_found' ? 404 : 409, out.reason || out.code || '重建未执行');
      return sendJSON(res, 200, out);
    }
  }
  // R05：运行时上下文贡献记录（只读；默认日志只记结构，不记正文/密钥）。
  // R07：编辑规则（三档编辑 / 七项能力 / 题材档）。
  // 读取开放（目录 + 当前选择 + 规则块）；**写入只接受作者界面**（拒绝 X-Novel-Agent）——
  // "哪些规则进入请求"是作者意图，模型无权自行开关规则。
  {
    const editingSettings = () => ({
      edit_rules_enabled: getAppSetting('edit_rules_enabled', '0'),
      edit_tier: getAppSetting('edit_tier', 'light'),
      edit_abilities: getAppSetting('edit_abilities', ''),
      edit_genre: getAppSetting('edit_genre', 'general'),
    });
    const editRulesState = (task = 'write', stage = '') => {
      const selection = resolveEditingSelection(editingSettings());
      return { selection, block: buildEditingRuleBlock(selection, { task, stage: String(stage || '') }) };
    };
    if (resource === 'novel' && segments[2] === 'editing' && segments[3] === 'rules' && method === 'GET') {
      // 阶段（E02）：`?stage=draft|verify_style|rewrite` 只影响**有阶段变体**的能力；
      // 不传 stage 时逐字沿用旧行为。界面与测试据此核对"同一能力在不同阶段拿到不同文本"。
      const { selection, block } = editRulesState(asString(query.task, 'write'), asString(query.stage, ''));
      return sendJSON(res, 200, { ok: true, selection, block });
    }
    if (resource === 'novel' && segments[2] === 'editing' && segments[3] === 'scan' && method === 'POST') {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const chapterId = Number(body.chapter_id) || 0;
      const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
      if (chapterId && (!chapter || Number(chapter.work_id) !== workId)) return sendError(res, 404, '章节不存在或不属于该作品');
      const { selection } = editRulesState('review');
      // 只扫描**作者已启用**的能力；显式传 abilities 也不能越权打开未启用的能力（白名单求交）。
      const requested = Array.isArray(body.abilities) ? body.abilities.map((x) => String(x)) : selection.abilities;
      const abilities = requested.filter((id) => selection.abilities.includes(id));
      const text = typeof body.text === 'string' && body.text.trim() ? body.text : htmlToPlain((chapter && chapter.content) || '');
      const characters = prepare('SELECT id, name, personality, mes_example FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
      const foreshadows = prepare("SELECT id, summary, foreshadow_status FROM story_events WHERE work_id = ? AND kind = 'foreshadow' ORDER BY id ASC").all(workId)
        .map((f) => ({ ...f, status: f.foreshadow_status }));
      const out = scanEditing(text, { abilities, genre: selection.genre, task: 'review', characters, foreshadows });
      // E04（2026-10-09）：面向功能的叙事诊断 —— **确定性候选层**随扫描一起返回。
      // 只在作者启用 `story-shape` 时产出（与 scan 的能力门控同口径）；语义审稿**没有**在这里跑，
      // 所以永远带 `semantic_status:'not_run'`：界面不得据此显示"叙事诊断完成"。
      const narrative = abilities.includes('story-shape')
        ? narrativeCandidateSignals(text, { characters, genre: selection.genre })
        : null;
      return sendJSON(res, 200, {
        ok: true,
        work_id: workId, chapter_id: chapterId || null,
        selection: { ...selection, abilities },
        ...out,
        ...(narrative ? { narrative } : {}),
        // 无论有没有候选都明确口径：这一层是确定性候选，不是"诊断结论"。
        narrative_status: narrative ? narrative.semantic_status : 'not_requested',
      });
    }
    // ── AI 味检测与改写复核（2026-12-16，插件工具 novel_ai_flavor）─────────────
    // 只读、确定性、零模型调用、不写库：把 ① 红线词句 ② 作者已启用的确定性编辑诊断
    // ③ 与能力开关无关的结构测量合在一起，并附「机器判不了、必须由模型逐条判断」的语义清单。
    // 规则开关仍只由作者控制：这里只读取现有 selection，不接受请求体覆盖 abilities；
    // 不改写正文——改完要入库仍走作者审批 + /api/novel/chapter_save。
    if (resource === 'novel' && segments[2] === 'ai_flavor' && method === 'POST') {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
      if (!work) return sendError(res, 404, '作品不存在');
      const chapterId = Number(body.chapter_id) || 0;
      const chapter = chapterId ? prepare('SELECT id, work_id, content FROM chapters WHERE id = ?').get(chapterId) : null;
      if (chapterId && (!chapter || Number(chapter.work_id) !== workId)) return sendError(res, 404, '章节不存在或不属于该作品');
      if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') return sendError(res, 400, 'text 必须是字符串');
      if (body.compare_text !== undefined && body.compare_text !== null && typeof body.compare_text !== 'string') return sendError(res, 400, 'compare_text 必须是字符串');
      const inputText = typeof body.text === 'string' && body.text.trim() ? body.text : htmlToPlain((chapter && chapter.content) || '');
      if (!inputText.trim()) return sendError(res, 400, '缺少 text（也未提供带正文的 chapter_id）');
      const compareText = typeof body.compare_text === 'string' ? body.compare_text : '';
      const skipDialogue = body.skip_dialogue === true;
      const { selection } = editRulesState('review');
      // 归档角色（archived=1）不再参与活跃实体扫描/诊断（CR-13）。
      const characters = prepare('SELECT id, name, personality, mes_example FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY name ASC').all(workId);
      const foreshadows = prepare("SELECT id, summary, foreshadow_status FROM story_events WHERE work_id = ? AND kind = 'foreshadow' ORDER BY id ASC").all(workId)
        .map((f) => ({ ...f, status: f.foreshadow_status }));
      // 题材 id 走统一解析（P3-04：原先只 SELECT id,title，genre 恒为 general）。
      const diagnosisGenre = resolveWorkContract(work).genre_id || 'general';
      const hasStoryShape = selection.abilities.includes('story-shape');
      const scanAbilities = hasStoryShape ? selection.abilities : [...selection.abilities, 'story-shape'];
      const detect = (text) => {
        const redlineHits = scanAgainstRedlines(listRedlines(workId), text, { skip_dialogue: skipDialogue });
        // 一次 scanEditing 同时服务：用户选中的编辑诊断 + 结构测量 + 叙事候选/风格诊断（CR-26）。
        // 未启用 story-shape 时，从用户可见 findings 中剔除它，保持原有能力门控语义。
        const fullScan = scanEditing(text, { abilities: scanAbilities, genre: selection.genre, task: 'review', characters, foreshadows });
        const scanned = hasStoryShape ? fullScan : {
          ...fullScan,
          findings: fullScan.findings.filter((f) => !STORY_SHAPE_RULE_IDS.includes(f.rule_id)),
          skipped: [...(Array.isArray(fullScan.skipped) ? fullScan.skipped : []), { id: 'story-shape', reason: 'disabled' }],
        };
        const narrative = hasStoryShape
          ? narrativeCandidateSignals(text, { characters, genre: selection.genre, scan: fullScan })
          : null;
        const diagnosis = narrativeStyleDiagnosis(text, {
          characters: characters.map((c) => ({ id: c.id, name: c.name })),
          genre: diagnosisGenre,
          scanned: fullScan,
        });
        return buildAiFlavorDetection({ text, redlineHits, editing: scanned, diagnosis, narrative });
      };
      const detection = detect(inputText);
      const payload = {
        ok: true,
        work_id: workId,
        chapter_id: chapterId || null,
        source: typeof body.text === 'string' && body.text.trim() ? 'text' : 'chapter',
        selection: { enabled: selection.enabled, tier: selection.tier, genre: selection.genre, abilities: [...selection.abilities] },
        detection,
      };
      if (compareText.trim()) {
        const revised = detect(compareText);
        payload.revised = revised;
        payload.comparison = compareAiFlavorDetections(detection, revised);
      }
      return sendJSON(res, 200, payload);
    }
    if (resource === 'novel' && segments[2] === 'editing' && method === 'GET') {
      const { selection, block } = editRulesState(asString(query.task, 'write'), asString(query.stage, ''));
      return sendJSON(res, 200, { ok: true, catalog: editingRuleCatalog(), selection, block });
    }
    if (resource === 'novel' && segments[2] === 'editing' && method === 'PUT') {
      if (isAgentRequest(req)) return sendError(res, 403, '编辑规则开关是作者意图：不接受 X-Novel-Agent（模型不能自行开启/关闭规则）');
      const body = await readBody(req);
      const stored = editingSelectionToSettings(body);
      setAppSetting('edit_rules_enabled', stored.edit_rules_enabled);
      setAppSetting('edit_tier', stored.edit_tier);
      setAppSetting('edit_abilities', stored.edit_abilities);
      setAppSetting('edit_genre', stored.edit_genre);
      // 设置改动影响所有作品的装配结果：整体作废进程内缓存（与 touchWork 同口径，但不改 updated_at）。
      contextCache.invalidateAll();
      const { selection, block } = editRulesState(asString(body.task, 'write'), asString(body.stage, ''));
      return sendJSON(res, 200, { ok: true, saved: stored, selection, block });
    }
  }
  // ── 共享资料库（library）─────────────────────────────────────────────
  // 资料是作者**显式导入**的参考材料（跨作品共享），不是本书事实：登记表与记忆库都不构成正典。
  // 读操作（status/search/doc）对模型开放（novel_library 工具用它查回被预算截断的原文）；
  // 写操作（导入/删除/开关）与 rebuild 同口径：拒绝 X-Novel-Agent——模型不能读本机任意目录、
  // 不能自行把资料层打开、也不能从共享资料库里删东西。Origin/Host 校验沿用全局 write 校验。
  if (resource === 'novel' && segments[2] === 'library') {
    const agent = isAgentRequest(req);
    const action = segments[3] || 'status';

    if (method === 'GET' && action === 'status') {
      const workId = Number(query.work_id) || 0;
      const docs = LibraryStore.listDocs({ status: 'active' });
      return sendJSON(res, 200, {
        ok: true,
        root: SHARED_LIBRARY_ROOT,
        work_id: workId || null,
        enabled: workId ? libraryEnabled(workId) : null,
        ov: {
          disabled: process.env.NOVELSTUDIO_OV_DISABLED === '1',
          semantic_enabled: semanticEnabled(),
          connected: Boolean(ovClient.connected),
          pending_ops: pendingQueueLength(),
        },
        index: { key: 'ov_indexed_at:library', last_indexed_at: getAppSetting('ov_indexed_at:library', '') },
        summary: LibraryStore.summary(),
        docs: docs.map((d) => ({ id: d.id, category: d.category, slug: d.slug, title: d.title, chars: d.chars, bytes: d.bytes, est_chunks: d.est_chunks, status: d.status, indexed_at: d.indexed_at, source_path: d.source_path })),
        ingest: {
          version: LIBRARY_INGEST_VERSION,
          exts: [...LIBRARY_INGEST.exts],
          max_file_bytes: LIBRARY_INGEST.maxFileBytes,
          max_files: LIBRARY_INGEST.maxFiles,
          ignore_dirs: [...LIBRARY_IGNORE_DIRS],
          symlink: '不跟随（文件与目录都跳过）',
        },
      });
    }

    if (method === 'GET' && action === 'search') {
      const q = String(query.q || '').trim();
      const category = String(query.category || '').trim();
      const limit = Math.min(Math.max(Number(query.limit) || 6, 1), 20);
      const docs = LibraryStore.listDocs({ status: 'active', category });
      if (!q) {
        return sendJSON(res, 200, {
          ok: true, q: '', category, mode: 'list', total: docs.length,
          hits: docs.slice(0, limit).map((d) => ({ id: d.id, category: d.category, slug: d.slug, title: d.title || d.slug, chars: d.chars, uri: d.uri })),
        });
      }
      let hits = [];
      let mode = 'keyword';
      if (ovEffectiveEnabled()) {
        const raw = await ovClient.find(q, { targetUri: SHARED_LIBRARY_ROOT, limit: limit + 4, scoreThreshold: 0.25, timeoutMs: 6000 }).catch(() => []);
        if (raw.length) {
          mode = 'semantic';
          const byUri = new Map(docs.map((d) => [d.uri, d]));
          for (const h of raw) {
            if (hits.length >= limit) break;
            const d = byUri.get(h.uri);
            // 查回只认登记表 + 形状闸门：未登记的条目（含 OV 伴随文件）与形状不合者一律不返回。
            if (!d || !checkLibraryShape(d.rel).ok) continue;
            hits.push({ id: d.id, category: d.category, slug: d.slug, title: d.title || d.slug, score: Math.round((Number(h.score) || 0) * 100), abstract: String(h.abstract || '').slice(0, 200), uri: d.uri });
          }
        }
      }
      if (!hits.length) {
        mode = 'keyword';
        const needle = q.toLowerCase();
        hits = docs.filter((d) => `${d.title} ${d.slug} ${d.category} ${d.source_path}`.toLowerCase().includes(needle))
          .slice(0, limit).map((d) => ({ id: d.id, category: d.category, slug: d.slug, title: d.title || d.slug, uri: d.uri }));
      }
      return sendJSON(res, 200, { ok: true, q, category, mode, total: docs.length, hits });
    }

    if (method === 'GET' && action === 'doc') {
      const docId = Number(query.id) || 0;
      const doc = docId ? LibraryStore.getDoc(docId) : null;
      if (!doc || doc.status !== 'active') return sendError(res, 404, '资料不存在或已被移除');
      const shape = checkLibraryShape(doc.rel);
      if (!shape.ok) return sendError(res, 409, `资料形状不合（${shape.reason}），拒绝读回`);
      const offset = Math.max(Number(query.offset) || 0, 0);
      const limit = Math.min(Math.max(Number(query.limit) || LIBRARY_RECALL.readLines, 1), 200);
      let text = '';
      if (ovEffectiveEnabled()) {
        const r = await ovClient.readContent(doc.uri, { offset, limit, timeoutMs: 8000 }).catch(() => ({ ok: false, text: '' }));
        text = r.ok ? r.text : '';
      }
      return sendJSON(res, 200, {
        ok: true,
        doc: { id: doc.id, uri: doc.uri, rel: doc.rel, category: doc.category, slug: doc.slug, title: doc.title, total_chars: doc.chars, total_bytes: doc.bytes, status: doc.status, indexed_at: doc.indexed_at },
        text,
      });
    }

    if (method === 'PUT' && action === 'enabled') {
      if (agent) return sendError(res, 403, '资料库开关是作者意图：不接受 X-Novel-Agent（模型不能自行把资料层打开/关闭）');
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
      const enabled = body.enabled === true || String(body.enabled) === '1';
      setAppSetting(`library_enabled:${workId}`, enabled ? '1' : '0');
      // 开关改变该作品的装配结果：整体作废进程内缓存（与编辑规则同口径）。
      contextCache.invalidateAll();
      return sendJSON(res, 200, { ok: true, work_id: workId, enabled });
    }

    const runImportPlan = (dir) => {
      const scan = scanLibraryDir(dir);
      if (!scan.ok) return { ok: false, error: scan.error };
      return { ok: true, scan, plan: planLibraryImport(scan, LibraryStore.docByUriMap()) };
    };

    if (method === 'POST' && action === 'import' && segments[4] !== 'confirm') {
      if (agent) return sendError(res, 403, '资料导入会读取本机目录：不接受 X-Novel-Agent（模型不能读本机任意目录）');
      const body = await readBody(req);
      const dir = String(body.dir || '').trim();
      if (!dir) return sendError(res, 400, '缺少 dir（要扫描的资料目录）');
      const out = runImportPlan(dir);
      if (!out.ok) return sendError(res, 400, out.error);
      // 默认 dry-run：这个端点**从不写入**；执行走 POST /api/novel/library/import/confirm。
      return sendJSON(res, 200, { ok: true, dry_run: true, dir: out.plan.dir, items: out.plan.items, skipped: out.plan.skipped, truncated: out.plan.truncated, summary: out.plan.summary, rules: out.plan.rules });
    }

    if (method === 'POST' && action === 'import' && segments[4] === 'confirm') {
      if (agent) return sendError(res, 403, '资料导入会读取本机目录：不接受 X-Novel-Agent（模型不能读本机任意目录）');
      const body = await readBody(req);
      const dir = String(body.dir || '').trim();
      if (!dir) return sendError(res, 400, '缺少 dir（要扫描的资料目录）');
      const out = runImportPlan(dir);
      if (!out.ok) return sendError(res, 400, out.error);
      const { scan, plan } = out;
      if (!ovEffectiveEnabled()) return sendError(res, 409, '记忆库不可用（离线或总闸关闭）：未写入任何资料');
      const texts = new Map(scan.entries.map((e) => [e.rel_path, e.text]));
      const written = []; const failed = [];
      const indexedAt = new Date().toISOString();
      for (const it of plan.items) {
        if (it.action !== 'add' && it.action !== 'update') continue;
        const text = texts.get(it.rel_path);
        if (!text) { failed.push({ rel: it.rel, uri: it.uri, error: '扫描结果缺少正文（目录在计划后变化？请重新 dry-run）' }); continue; }
        const r = await ovClient.write(it.uri, text, { wait: false, timeoutMs: 30000 }).catch((e) => ({ ok: false, error: { message: e.message } }));
        if (!r.ok) { failed.push({ rel: it.rel, uri: it.uri, error: (r.error && r.error.message) || '写入失败' }); continue; }
        const saved = LibraryStore.upsertDoc({
          uri: it.uri, rel: it.rel, category: it.category, slug: it.slug, title: it.title,
          sha256: it.sha256, bytes: it.bytes, chars: it.chars, est_chunks: it.est_chunks,
          source_path: it.source_path, status: 'active', indexed_at: indexedAt,
        });
        // D3：确认导入时同步维护专用索引（只有 sha256 变化的条目才会走到这里）。
        // 索引是**派生数据**：写入失败只记日志，不得导致资料导入整体失败（允许后续 rebuild 修复）。
        try {
          if (saved && saved.ok && saved.doc) {
            const up = LibraryIndex.upsertEntry({
              docId: saved.doc.id, uri: it.uri, sha256: it.sha256,
              title: it.title, category: it.category, text,
            });
            if (!up || up.ok === false) {
              log({ level: 'warn', layer: 'ai', kind: 'library_index_write_failed', message: `资料索引写入失败（${it.rel}）：${(up && (up.status || up.error)) || 'unknown'}` });
            }
          }
        } catch (e) {
          log({ level: 'warn', layer: 'ai', kind: 'library_index_write_failed', message: `资料索引写入异常（${it.rel}）：${e.message}` });
        }
        written.push({ rel: it.rel, uri: it.uri, action: it.action, chars: it.chars });
      }
      if (written.length) setAppSetting('ov_indexed_at:library', indexedAt);
      contextCache.invalidateAll();
      return sendJSON(res, 200, {
        ok: failed.length === 0, executed: true, dir: plan.dir,
        written, failed, skipped: plan.skipped,
        summary: { ...plan.summary, written: written.length, failed: failed.length },
        index: { key: 'ov_indexed_at:library', at: written.length ? indexedAt : getAppSetting('ov_indexed_at:library', ''), wait: false, note: '异步索引：写后约 30 秒内可被召回（P0 实测 wait:true 阻塞 28.9s）' },
      });
    }

    if (method === 'DELETE' && action === 'doc' && segments[4]) {
      if (agent) return sendError(res, 403, '资料删除是作者动作：不接受 X-Novel-Agent（模型不能从共享资料库里删东西）');
      const docId = Number(segments[4]) || 0;
      const doc = docId ? LibraryStore.getDoc(docId) : null;
      if (!doc) return sendError(res, 404, '资料不存在');
      const confirm = query.confirm === '1' || query.confirm === 'true';
      if (!confirm) {
        LibraryStore.setStatus(doc.id, 'marked_missing');
        contextCache.invalidateAll();
        return sendJSON(res, 200, { ok: true, marked_missing: true, doc: { id: doc.id, status: 'marked_missing' }, hint: '默认只标记缺失；确认删除请带 confirm=1（会同时从记忆库删除该文件并删登记行）' });
      }
      const shape = checkLibraryShape(doc.rel);
      if (!shape.ok) return sendError(res, 409, `资料形状不合（${shape.reason}），拒绝执行删除（请手工处理该文件）`);
      if (!ovEffectiveEnabled()) return sendError(res, 409, '记忆库不可用（离线或总闸关闭）：删除未执行（登记行保留）');
      const rm = await ovClient.remove(doc.uri, { timeoutMs: 20000 }).catch((e) => ({ ok: false, error: { message: e.message } }));
      if (!rm.ok) return sendError(res, 409, `记忆库删除失败，登记行保留：${(rm.error && rm.error.message) || ''}`);
      LibraryStore.deleteDoc(doc.id);
      // D3：资料删除同步删除索引记录（失败不阻断删除本身；重建会再次兜底清理）。
      try { LibraryIndex.removeEntry(doc.id); } catch (e) { log({ level: 'warn', layer: 'ai', kind: 'library_index_write_failed', message: `资料索引删除失败（doc ${doc.id}）：${e.message}` }); }
      contextCache.invalidateAll();
      return sendJSON(res, 200, { ok: true, removed: doc.uri, id: doc.id });
    }

    // D5：资料索引的显式开关与重建（默认关闭；开关/重建是作者动作，模型侧 403）。
    // 词法候选只用于「候选发现与查询扩展」；语义阈值 0.40 / top-4 / 300 字 / 1200 字一律不放宽。
    if (action === 'index') {
      if (method === 'GET') {
        return sendJSON(res, 200, {
          ok: true,
          enabled: LibraryIndex.libraryIndexEnabled(),
          version: LibraryIndex.libraryIndexVersionInfo(),
          stats: LibraryIndex.indexStats(),
          note: '词法索引仅用于候选发现与查询扩展；候选/关键词/摘要不会进入模型上下文。',
        });
      }
      if (agent) return sendError(res, 403, '索引开关/重建是作者动作：不接受 X-Novel-Agent');
      if (method === 'PUT' && segments[4] === 'enabled') {
        const body = await readBody(req);
        const enabled = body.enabled === true || String(body.enabled) === '1';
        LibraryIndex.setLibraryIndexEnabled(enabled);
        contextCache.invalidateAll();
        return sendJSON(res, 200, { ok: true, enabled: LibraryIndex.libraryIndexEnabled(), version: LibraryIndex.libraryIndexVersionInfo() });
      }
      if (method === 'POST' && segments[4] === 'rebuild') {
        const docs = LibraryStore.listDocs({ status: 'active' });
        const out = LibraryIndex.rebuildFromRegistry(docs, { readText: (d) => LibraryIndex.readSourceText(d.source_path) });
        contextCache.invalidateAll();
        return sendJSON(res, 200, { ok: out.ok, ...out, version: LibraryIndex.libraryIndexVersionInfo() });
      }
      return sendError(res, 404, '未知的索引操作（可用 GET 状态 / PUT enabled / POST rebuild）');
    }

    return sendError(res, 404, '未知的资料库操作');
  }
  // ── E：小说资产索引（Novel Index Layer）的显式开关与重建 ────────────────────
  // 与资料索引同口径：默认关闭（novel_index_enabled=0）；开关/重建是作者动作，模型侧一律 403。
  // 索引是派生数据（单向来自正典表）、重建幂等；关闭时装配路径与基线一致。
  if (resource === 'novel' && segments[2] === 'novel_index') {
    const agent = isAgentRequest(req);
    if (method === 'GET') {
      const workId = Number(query.work_id) || 0;
      return sendJSON(res, 200, {
        ok: true,
        enabled: NovelIndexStore.novelIndexEnabled(),
        work_id: workId || null,
        version: workId ? NovelIndexStore.novelIndexVersion(workId) : null,
        version_key: workId ? NovelIndexStore.novelIndexVersionKey(workId) : null,
        schema: NovelIndexStore.NOVEL_INDEX_SCHEMA_VERSION,
        stats: NovelIndexStore.indexQueryStats(),
        tiers: {
          wired: ['character', 'event', 'foreshadow'],
          structure_only: ['world', 'relation', 'location', 'thread'],
          reserved: ['item', 'chapter', 'style', 'knowledge'],
        },
        note: '所有 E 类索引默认关闭；开启后仅执行「先定位后读取」的候选定位与审计，索引结果不作为新层注入。',
      });
    }
    if (agent) return sendError(res, 403, '索引开关/重建是作者动作：不接受 X-Novel-Agent');
    if (method === 'PUT') {
      const body = await readBody(req);
      const enabled = body.enabled === true || String(body.enabled) === '1';
      NovelIndexStore.setNovelIndexEnabled(enabled);
      contextCache.invalidateAll();
      return sendJSON(res, 200, { ok: true, enabled: NovelIndexStore.novelIndexEnabled() });
    }
    if (method === 'POST' && segments[3] === 'rebuild') {
      const workId = Number(query.work_id) || Number(segments[4]) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const out = NovelIndexStore.rebuildWorkIndex(workId);
      contextCache.invalidateAll();
      return sendJSON(res, 200, { ok: out.ok, ...out, version_key: NovelIndexStore.novelIndexVersionKey(workId) });
    }
    return sendError(res, 404, '未知的小说索引操作（GET 状态 / PUT 开关 / POST rebuild）');
  }
  // ── R09：作者样文 / 文风档案 / 三级作者意图（作者侧写、模型侧读）────────────────
  // 边界：样文与档案是**风格证据**，不是本书事实；模型侧（X-Novel-Agent）不能写样文/档案/意图，
  // 只能读（避免"模型给自己注入风格证据"这条后门）。
  if (resource === 'novel' && segments[2] === 'style' && segments[3] === 'samples') {
    const agent = isAgentRequest(req);
    if (method === 'GET') {
      const workId = Number(query.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      return sendJSON(res, 200, { ok: true, work_id: workId, ...AuthorStyle.samplesSummary(workId) });
    }
    if (agent) return sendError(res, 403, '作者样文是作者侧数据：不接受 X-Novel-Agent（模型不能给自己注入风格证据）');
    if (method === 'POST' || method === 'PUT') {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const out = method === 'POST'
        ? AuthorStyle.createSample(workId, body, asString(body.source, 'author'))
        : AuthorStyle.updateSample(workId, Number(body.id), body);
      if (!out.ok) return sendError(res, method === 'PUT' ? 404 : 400, out.errors.join('；'));
      // 样文变更会改变 author_intent 门控层的存在与内容：必须让上下文缓存失效（与 touchWork 同口径）。
      touchWork(workId);
      return sendJSON(res, 200, { ok: true, work_id: workId, sample: out.sample, ...AuthorStyle.samplesSummary(workId) });
    }
    if (method === 'DELETE') {
      const workId = Number(query.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const out = AuthorStyle.deleteSample(workId, Number(query.id));
      if (!out.ok) return sendError(res, 404, '样文不存在或不属于该作品');
      touchWork(workId);
      return sendJSON(res, 200, { ok: true, work_id: workId, ...AuthorStyle.samplesSummary(workId) });
    }
  }
  if (resource === 'novel' && segments[2] === 'style' && segments[3] === 'profile') {
    if (method === 'GET') {
      const workId = Number(query.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const current = AuthorStyle.getProfile(workId);
      // stale 只按**启用**样文判定：停用的样文不参与档案的集合 hash（否则一停用就误报过期）。
      const enabledSamples = AuthorStyle.listSamples(workId).filter((s) => s.enabled);
      return sendJSON(res, 200, {
        ok: true, work_id: workId,
        profile: current ? current.profile : null,
        profile_hash: current ? current.profile_hash : null,
        sample_set_hash: current ? current.sample_set_hash : sampleSetHash(enabledSamples),
        analysis_version: current ? current.analysis_version : STYLE_PROFILE_VERSION,
        semantic_status: current ? current.semantic_status : 'not_run',
        // 样文增删改 / 档案版本变化 → 旧档案必须标 stale（不沿用失效数字）。
        stale: current ? isProfileStale(current.profile, enabledSamples) : true,
        notes: METRIC_NOTES, limits: SAMPLE_LIMITS,
      });
    }
    if (method === 'POST') {
      if (isAgentRequest(req)) return sendError(res, 403, '文风分析是作者侧操作：模型不能写作者档案');
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const out = AuthorStyle.analyzeAndSave(workId, { keep: body.keep, avoid: body.avoid });
      if (!out.ok) return sendError(res, 400, out.errors.join('；'));
      // 档案变化会让上一份装配结果里的文风证据过期：作废缓存，下一次装配重算。
      touchWork(workId);
      return sendJSON(res, 200, {
        ok: true, work_id: workId, profile: out.profile, profile_hash: out.profile_hash,
        sample_set_hash: out.sample_set_hash, semantic_status: out.semantic_status,
        replaced_previous: out.replaced_previous, notes: METRIC_NOTES,
      });
    }
  }
  if (resource === 'novel' && segments[2] === 'author_intent') {
    if (method === 'GET') {
      const workId = Number(query.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const chapterId = Number(query.chapter_id) || 0;
      const intents = AuthorStyle.listIntents(workId, chapterId);
      // 查回路径（契约 I4）：意图与样文证据在装配时会被预算裁剪，这里给出**未裁剪**的原文与统计。
      const samples = AuthorStyle.listSamples(workId).filter((s) => s.enabled);
      const current = AuthorStyle.getProfile(workId);
      const stale = current ? isProfileStale(current.profile, samples) : false;
      const evidence = buildStyleEvidence({ samples, profile: stale ? null : (current ? current.profile : null), maxChars: 6000 });
      return sendJSON(res, 200, {
        ok: true, work_id: workId, chapter_id: chapterId, intents,
        merged: mergeIntents(intents), tiers: INTENT_TIERS, priority: INTENT_PRIORITY,
        block: buildIntentBlock(intents),
        samples: samples.map((s) => ({ id: s.id, title: s.title, chars: s.chars, content_hash: s.content_hash })),
        profile: current ? current.profile : null,
        profile_hash: current ? current.profile_hash : null,
        profile_stale: stale,
        evidence: { text: evidence.text, chars: evidence.chars, truncated: evidence.truncated, sample_ids: evidence.sample_ids },
        limits: SAMPLE_LIMITS,
      });
    }
    if (method === 'PUT') {
      if (isAgentRequest(req)) return sendError(res, 403, '作者意图是作者侧数据：不接受 X-Novel-Agent');
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const tier = asString(body.tier, '');
      if (!INTENT_TIERS.some((t) => t.id === tier)) return sendError(res, 400, `未知意图层级：${tier}（允许：${INTENT_TIERS.map((t) => t.id).join('/')}）`);
      const text = asString(body.text, '');
      if (text.length > 2000) return sendError(res, 400, '单条意图超过 2000 字上限；请在长期方向/阶段重点/本章意图里各自说清，不要粘贴长文');
      const chapterId = Number(body.chapter_id) || 0;
      if (chapterId && !AuthorStyle.chapterOfWork(workId, chapterId)) return sendError(res, 404, '章节不存在或不属于该作品');
      const saved = AuthorStyle.putIntent(workId, chapterId, tier, text, body.hard === true);
      const intents = AuthorStyle.listIntents(workId, chapterId);
      touchWork(workId);
      return sendJSON(res, 200, { ok: true, work_id: workId, chapter_id: chapterId, saved, intents, merged: mergeIntents(intents) });
    }
    if (method === 'DELETE') {
      if (isAgentRequest(req)) return sendError(res, 403, '作者意图是作者侧数据：不接受 X-Novel-Agent');
      const workId = Number(query.work_id) || 0;
      const chapterId = Number(query.chapter_id) || 0;
      if (!workId || !AuthorStyle.workExists(workId)) return sendError(res, 404, '作品不存在');
      const out = AuthorStyle.deleteIntent(workId, chapterId, asString(query.tier, ''));
      if (!out.ok) return sendError(res, 404, '该层级的意图不存在');
      touchWork(workId);
      return sendJSON(res, 200, { ok: true, work_id: workId, chapter_id: chapterId });
    }
  }
  // ── R11：剧情分支沙盘（候选不是本书事实；采纳只形成蓝图与契约建议）────────────────
  // 边界：
  //   · 候选保存在 branch_* 两张新表里：不进上下文层、不进 story_facts / 事件 / 角色知识，
  //     也不触发 OV 同步（"候选进了 DSH 会话历史" ≠ 获准成为书籍记忆事实）。
  //   · 角色行动理由必须受该角色当前可行动知识约束（复用 R10 披露派生视图，无缓存重算）；
  //     作者真相允许用来评估全局后果，但不得变成角色依据；未来计划不得冒充已发生。
  //   · 采纳/丢弃/取消/恢复是作者决定（模型侧 403）：采纳只写章节蓝图 + 契约建议；正文/事实/角色状态不动。
  if (resource === 'novel' && segments[2] === 'branch') {
    const leaf = segments[3];
    // 与 GET /api/novel/state/disclosure 同源：按当前章时点重算披露视图（无缓存）。
    const branchDisclosure = (workId, chapterId, scene) => {
      const row = prepare('SELECT id, work_id, title FROM chapters WHERE id = ?').get(Number(chapterId));
      if (!row || Number(row.work_id) !== Number(workId)) return null;
      const { ordered } = StoryState.chapterIndexMap(workId);
      const chapterRows = prepare('SELECT id, title, content, position FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
      const chapters = chapterRows.map((c) => ({
        id: c.id, title: c.title, index: ordered.indexOf(Number(c.id)),
        written: !!htmlToPlain(c.content || '').trim(),
      }));
      const at = chapters.findIndex((c) => Number(c.id) === Number(chapterId));
      const cursor = StoryState.cursorOf({
        chapterIndex: at >= 0 ? at : 0,
        sceneIndex: scene === undefined || scene === null || scene === '' ? null : Number(scene),
        chapterId: Number(chapterId),
      });
      const view = StoryState.deriveDisclosure({
        facts: StoryState.readFacts(workId),
        knowledge: StoryState.readKnowledge(workId),
        chapters,
        // NR-12：分支沙盘的披露视图同样只读活跃角色。
        characters: prepare('SELECT id, name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0 ORDER BY id ASC').all(workId),
        cursor,
      });
      return { chapter: row, cursor, view };
    };
    const branchDeps = (workId, chapterId, ctx) => {
      const contentRow = prepare('SELECT content FROM chapters WHERE id = ?').get(Number(chapterId));
      const contract = StoryState.readContract(chapterId);
      const intents = AuthorStyle.listIntents(workId, chapterId)
        .map((x) => ({ tier: x.tier, chapter_id: x.chapter_id, text: x.text, hard: x.hard }));
      return BranchSandbox.buildSandboxDeps({
        work_id: workId, chapter_id: chapterId, chapter_index: ctx.cursor.chapter_index,
        state_hash: StoryState.stateHash(workId),
        content_hash: sha16(htmlToPlain((contentRow && contentRow.content) || '')),
        contract_hash: (contract && contract.contract_hash) || '',
        intent_hash: sha16(stableStringify(intents)),
        disclosure_fingerprint: ctx.view.fingerprint,
      });
    };
    const branchWithCurrentStale = (candidate, deps) => {
      const stale = BranchSandbox.isSandboxStale(candidate.deps, deps);
      return { ...BranchSandbox.summarizeCandidate(candidate), stale_now: stale.stale, stale_changed: stale.changed };
    };

    if (leaf === 'sandboxes' && method === 'GET') {
      const workId = Number(query.work_id) || 0;
      if (!workId || !BranchStore.workExists(workId)) return sendError(res, 404, '作品不存在');
      const chapterId = Number(query.chapter_id) || null;
      const sandboxes = BranchStore.listSandboxes(workId, chapterId).map((sb) => ({ ...sb, progress: BranchStore.sandboxProgress(sb) }));
      return sendJSON(res, 200, {
        ok: true, work_id: workId, chapter_id: chapterId, sandboxes,
        limits: BranchSandbox.SANDBOX_LIMITS,
        note: '沙盘运行可取消/恢复：取消后已产出的候选仍可阅读；恢复只继续未完成槽位，不重跑已完成候选。',
      });
    }
    if (leaf === 'sandboxes' && method === 'POST' && !segments[4]) {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId || !BranchStore.workExists(workId)) return sendError(res, 404, '作品不存在');
      const chapterId = Number(body.chapter_id) || 0;
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id（沙盘必须以具体章节为时间点）');
      if (!BranchStore.chapterOfWork(workId, chapterId)) return sendError(res, 404, '章节不存在或不属于该作品');
      const requested = Number(body.requested) || 3;
      if (requested < BranchSandbox.SANDBOX_LIMITS.min_candidates || requested > BranchSandbox.SANDBOX_LIMITS.max_candidates) {
        return sendError(res, 400, `requested 必须在 ${BranchSandbox.SANDBOX_LIMITS.min_candidates}—${BranchSandbox.SANDBOX_LIMITS.max_candidates} 之间（不同候选数）`);
      }
      const ctx = branchDisclosure(workId, chapterId, body.scene);
      const deps = branchDeps(workId, chapterId, ctx);
      const createdBy = isAgentRequest(req) ? 'agent' : 'author';
      const sandbox = BranchStore.createSandbox({ workId, chapterId, requested, deps, note: asString(body.note, ''), createdBy });
      return sendJSON(res, 201, {
        ok: true, sandbox: { ...sandbox, created_by: createdBy }, progress: BranchStore.sandboxProgress(sandbox),
        deps, cursor: ctx.view.cursor,
        boundary: {
          candidates_are_facts: false,
          note: '沙盘候选不进上下文层、不进正典事实/事件/角色知识，也不触发记忆同步；采纳只形成蓝图与契约建议。',
        },
      });
    }
    if (leaf === 'sandboxes' && segments[4] && method === 'POST' && ['cancel', 'reopen'].includes(segments[5])) {
      if (isAgentRequest(req)) return sendError(res, 403, '取消/恢复沙盘是作者决定（不接受 X-Novel-Agent）');
      const sandbox = BranchStore.getSandbox(Number(segments[4]));
      if (!sandbox) return sendError(res, 404, '沙盘不存在');
      if (segments[5] === 'cancel') {
        const updated = sandbox.status === 'cancelled' ? sandbox : BranchStore.setSandboxStatus(sandbox.id, 'cancelled');
        return sendJSON(res, 200, { ok: true, sandbox: { ...updated, progress: BranchStore.sandboxProgress(updated) } });
      }
      // reopen：重启恢复——只继续未完成槽位；已产出的候选原样保留（不重跑）。
      const updated = BranchStore.setSandboxStatus(sandbox.id, 'open');
      return sendJSON(res, 200, { ok: true, sandbox: { ...updated, progress: BranchStore.sandboxProgress(updated) }, resume: true });
    }
    if (leaf === 'sandboxes' && segments[4] && method === 'GET') {
      const sandbox = BranchStore.getSandbox(Number(segments[4]));
      if (!sandbox) return sendError(res, 404, '沙盘不存在');
      const candidates = BranchStore.listCandidates({ workId: sandbox.work_id, sandboxId: sandbox.id, limit: 50 });
      return sendJSON(res, 200, { ok: true, sandbox, progress: BranchStore.sandboxProgress(sandbox), candidates: candidates.map(BranchSandbox.summarizeCandidate) });
    }

    if (leaf === 'candidates' && method === 'GET' && !segments[4]) {
      const workId = Number(query.work_id) || 0;
      if (!workId || !BranchStore.workExists(workId)) return sendError(res, 404, '作品不存在');
      const chapterId = Number(query.chapter_id) || null;
      const status = ['candidate', 'adopted', 'discarded'].includes(asString(query.status, '')) ? asString(query.status, '') : null;
      const candidates = BranchStore.listCandidates({ workId, chapterId, status, sandboxId: Number(query.sandbox_id) || null, limit: Number(query.limit) || 100 });
      let current = null;
      if (chapterId) {
        const ctx = branchDisclosure(workId, chapterId, query.scene);
        if (ctx) current = branchDeps(workId, chapterId, ctx);
      }
      return sendJSON(res, 200, {
        ok: true, work_id: workId, chapter_id: chapterId, status,
        candidates: candidates.map((c) => (current ? branchWithCurrentStale(c, current) : BranchSandbox.summarizeCandidate(c))),
        current_deps: current,
        limits: BranchSandbox.SANDBOX_LIMITS,
        note: 'stale_now 表示保存候选时的依赖基线（状态/正文/契约/作者意图/披露指纹）与现在不一致：旧候选仍可阅读，重新采纳必须先复核或重新生成。',
      });
    }
    if (leaf === 'candidates' && method === 'POST' && !segments[4]) {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId || !BranchStore.workExists(workId)) return sendError(res, 404, '作品不存在');
      const chapterId = Number(body.chapter_id) || 0;
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id（沙盘必须以具体章节为时间点）');
      if (!BranchStore.chapterOfWork(workId, chapterId)) return sendError(res, 404, '章节不存在或不属于该作品');
      const incoming = Array.isArray(body.candidates) ? body.candidates : [];
      if (!incoming.length) return sendError(res, 400, '缺少 candidates（一次提交 2—5 个不同方向）');
      if (incoming.length > BranchSandbox.SANDBOX_LIMITS.max_candidates) {
        return sendError(res, 400, `一次最多提交 ${BranchSandbox.SANDBOX_LIMITS.max_candidates} 个候选，收到 ${incoming.length} 个`);
      }
      const shapes = incoming.map((c, i) => BranchSandbox.validateCandidateShape(c, { index: i }));
      const shapeErrors = [];
      shapes.forEach((s, i) => { for (const e of s.errors) shapeErrors.push(`候选 ${i + 1}：${e}`); });
      if (shapeErrors.length) return sendError(res, 400, shapeErrors.join('；'));
      const normalized = shapes.map((s) => s.candidate);
      const ctx = branchDisclosure(workId, chapterId, body.scene);
      const knowledge = normalized.map((c) => BranchSandbox.validateKnowledgeConstraints(c, ctx.view));
      const kviolations = [];
      knowledge.forEach((k, i) => { for (const v of k.violations) kviolations.push(`候选 ${i + 1}：${v.reason}`); });
      if (kviolations.length) return sendError(res, 422, kviolations.join('；'));
      const currentDeps = branchDeps(workId, chapterId, ctx);
      let sandbox = null;
      if (body.sandbox_id) {
        sandbox = BranchStore.getSandbox(Number(body.sandbox_id));
        if (!sandbox || Number(sandbox.work_id) !== workId) return sendError(res, 404, '沙盘不存在或不属于该作品');
        if (sandbox.chapter_id && Number(sandbox.chapter_id) !== chapterId) return sendError(res, 409, '沙盘属于另一章：不能把候选写进其它章节的沙盘');
        if (sandbox.status === 'cancelled') return sendError(res, 409, '沙盘已取消：不能再往里加候选（可新建一个沙盘）');
        if (sandbox.deps && sandbox.deps.hash && sandbox.deps.hash !== currentDeps.hash) {
          const stale = BranchSandbox.isSandboxStale(sandbox.deps, currentDeps);
          return sendError(res, 409, `沙盘的依赖基线已变化（${stale.changed.join('、')}）：不把新候选混进旧基线；请新建沙盘（旧候选仍可阅读）`);
        }
      }
      // 恢复追加：沙盘里已经有候选时，允许一次只补最后 1 个槽位（否则一次提交 2—5 个不同方向）。
      const existing = sandbox
        ? BranchStore.listCandidates({ workId, sandboxId: sandbox.id, limit: 200 }).filter((c) => c.status !== 'discarded')
        : [];
      const minNeeded = existing.length >= 1 ? 1 : BranchSandbox.SANDBOX_LIMITS.min_candidates;
      if (normalized.length < minNeeded) return sendError(res, 400, `候选数量不足：至少 ${minNeeded} 个（沙盘里已有候选时可只补最后一个槽位）`);
      const distinct = normalized.length >= 2
        ? BranchSandbox.checkDistinctness(normalized)
        : { ok: true, errors: [], report: [], threshold: BranchSandbox.SANDBOX_LIMITS.max_similarity_to_count_as_distinct };
      if (!distinct.ok) return sendError(res, 400, distinct.errors.join('；'));
      if (normalized.length === 1 && existing.length) {
        const against = BranchSandbox.checkDistinctAgainst(normalized[0], existing);
        if (!against.ok) return sendError(res, 400, against.errors.join('；'));
      }
      const createdBy = isAgentRequest(req) ? 'agent' : 'author';
      if (!sandbox) {
        sandbox = BranchStore.createSandbox({ workId, chapterId, requested: incoming.length, deps: currentDeps, note: asString(body.note, ''), createdBy });
      }
      const deps = sandbox.deps && sandbox.deps.hash ? sandbox.deps : currentDeps;
      // 先整批查重（与沙盘已有候选 + 本批互相之间）：不留"写了一半"的候选。
      const universe = [...existing];
      const planned = [];
      for (let i = 0; i < normalized.length; i++) {
        const dup = universe.find((c) => (c.core_key || BranchSandbox.normalizeActionKey(c.core_action)) === normalized[i].core_key);
        if (dup) return sendError(res, 409, `候选 ${i + 1} 与已有候选 #${dup.id} 的核心行动规范化后相同：没有实质差异，仅改写措辞不算多个候选（整批未写入）`);
        planned.push({ ...normalized[i], cursor: ctx.view.cursor, knowledge_status: knowledge[i].status, knowledge_warnings: knowledge[i].warnings });
        universe.push({ id: null, title: normalized[i].title, core_action: normalized[i].core_action, conflict: normalized[i].conflict, core_key: normalized[i].core_key, conflict_key: normalized[i].conflict_key });
      }
      const created = [];
      for (let i = 0; i < planned.length; i++) {
        const pairs = distinct.report.filter((r) => r.a === i || r.b === i);
        created.push(BranchStore.createCandidate({
          workId, sandboxId: sandbox.id, chapterId, ordinal: i + 1,
          candidate: planned[i],
          deps, distinct: { pairs, threshold: distinct.threshold }, createdBy,
        }));
      }
      let progress = BranchStore.sandboxProgress(sandbox);
      if (progress.complete && sandbox.status === 'open') {
        BranchStore.setSandboxStatus(sandbox.id, 'complete');
        progress = BranchStore.sandboxProgress(BranchStore.getSandbox(sandbox.id));
      }
      return sendJSON(res, 201, {
        ok: true, work_id: workId, chapter_id: chapterId,
        sandbox: { ...BranchStore.getSandbox(sandbox.id), progress },
        progress,
        candidates: created.map(BranchSandbox.summarizeCandidate),
        distinctness: distinct.report,
        knowledge: knowledge.map((k, i) => ({ index: i, status: k.status, warnings: k.warnings })),
        deps,
        boundary: { candidates_are_facts: false, wrote_context_layer: false, wrote_story_facts: false, triggered_memory_sync: false },
      });
    }
    if (leaf === 'candidates' && segments[4] && method === 'GET') {
      const candidate = BranchStore.getCandidate(Number(segments[4]));
      if (!candidate) return sendError(res, 404, '候选不存在');
      const ctx = branchDisclosure(candidate.work_id, candidate.chapter_id, query.scene);
      const current = ctx ? branchDeps(candidate.work_id, candidate.chapter_id, ctx) : null;
      const stale = current ? BranchSandbox.isSandboxStale(candidate.deps, current) : { stale: false, changed: [] };
      return sendJSON(res, 200, {
        ok: true, candidate: { ...candidate, stale_now: stale.stale, stale_changed: stale.changed },
        current_deps: current,
        adoption_plan: BranchSandbox.buildAdoptionPlan(candidate, { chapterTitle: (ctx && ctx.chapter.title) || '' }),
        boundary: {
          candidates_are_facts: false,
          note: '候选与采纳计划都不进上下文层与正典；采纳由作者执行，只写章节蓝图与契约建议。',
        },
      });
    }
    if (leaf === 'candidates' && segments[4] && method === 'POST' && segments[5] === 'adopt') {
      if (isAgentRequest(req)) return sendError(res, 403, '采纳剧情候选是作者决定（不接受 X-Novel-Agent）：模型可以提出候选，但不能替作者采纳');
      const candidate = BranchStore.getCandidate(Number(segments[4]));
      if (!candidate) return sendError(res, 404, '候选不存在');
      if (candidate.status === 'discarded') return sendError(res, 409, '候选已被丢弃：不能采纳（可重新生成）');
      const chapter = BranchStore.chapterOfWork(candidate.work_id, candidate.chapter_id);
      if (!chapter) return sendError(res, 404, '候选对应的章节不存在');
      const body = await readBody(req);
      if (candidate.status === 'adopted') return sendJSON(res, 200, { ok: true, candidate_id: candidate.id, already_adopted: true, adopted: candidate.adopted });
      const ctx = branchDisclosure(candidate.work_id, candidate.chapter_id, body.scene);
      const current = branchDeps(candidate.work_id, candidate.chapter_id, ctx);
      const stale = BranchSandbox.isSandboxStale(candidate.deps, current);
      if (stale.stale && body.recheck !== true) {
        return sendError(res, 409, `依赖基线已变化（${stale.changed.join('、')}）：旧候选仍可阅读，但重新采纳必须先复核或重新生成（确认已按新基线复核请传 recheck:true）`);
      }
      const plan = BranchSandbox.buildAdoptionPlan(candidate, { chapterTitle: chapter.title });
      let blueprintWritten = false;
      if (body.blueprint !== false) {
        // 2026-10-06：沙盘采纳写的也是蓝图，必须走同一条"每章最多两份 + 镜像"的保存路径，
        // 否则这里会成为绕过上限的旁路（直接 UPDATE 一列 = 永远只有一份、且不记历史）。
        saveChapterBlueprint(candidate.chapter_id, candidate.work_id, plan.blueprint, 0);
        blueprintWritten = true;
      }
      let contract = null;
      if (body.apply_contract === true) {
        contract = StoryState.saveContract(candidate.work_id, candidate.chapter_id, plan.contract_suggestion, { note: `采纳剧情候选 #${candidate.id}（沙盘）` });
      }
      const adopted = {
        adopted_at: now(), stale_at_adopt: stale.stale, rechecked: body.recheck === true,
        blueprint_written: blueprintWritten,
        contract_written: !!contract,
        contract_suggestion: plan.contract_suggestion,
        never_touched: plan.never_touched,
        disclaimer: plan.disclaimer,
      };
      const updated = BranchStore.updateCandidate(candidate.id, { status: 'adopted', adopted, stale: false });
      touchWork(candidate.work_id);
      return sendJSON(res, 200, {
        ok: true, candidate_id: candidate.id,
        blueprint: plan.blueprint, blueprint_written: blueprintWritten,
        contract: contract ? { version: contract.version, contract_hash: contract.contract_hash } : null,
        contract_suggestion: plan.contract_suggestion,
        disclaimer: plan.disclaimer, never_touched: plan.never_touched,
        stale_check: { ...stale, rechecked: body.recheck === true },
        candidate: updated,
      });
    }
    if (leaf === 'candidates' && segments[4] && method === 'POST' && segments[5] === 'discard') {
      if (isAgentRequest(req)) return sendError(res, 403, '丢弃剧情候选是作者决定（不接受 X-Novel-Agent）');
      const candidate = BranchStore.getCandidate(Number(segments[4]));
      if (!candidate) return sendError(res, 404, '候选不存在');
      const updated = BranchStore.updateCandidate(candidate.id, { status: 'discarded' });
      return sendJSON(res, 200, { ok: true, candidate_id: candidate.id, candidate: BranchSandbox.summarizeCandidate(updated) });
    }
    if (leaf === 'compare' && method === 'POST') {
      const body = await readBody(req);
      const workId = Number(body.work_id) || 0;
      if (!workId) return sendError(res, 400, '缺少 work_id');
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
      if (ids.length < 2) return sendError(res, 400, '比较至少需要 2 个候选 id');
      const rows = ids.map((id) => BranchStore.getCandidate(id));
      if (rows.some((r) => !r) || rows.some((r) => Number(r.work_id) !== workId)) return sendError(res, 404, '候选不存在或不属于该作品');
      const comparisons = [];
      for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) comparisons.push(BranchSandbox.compareCandidates(rows[i], rows[j]));
      return sendJSON(res, 200, {
        ok: true, work_id: workId,
        candidates: rows.map(BranchSandbox.summarizeCandidate),
        comparisons,
        note: '只并列差异，不替作者打分或排序；未采纳的候选不是本书事实。',
      });
    }
    return sendError(res, 404, '未知的沙盘操作');
  }
  if (resource === 'novel' && segments[2] === 'context' && segments[3] === 'contributions' && method === 'GET') {
    if (asString(query.all, '') === '1') {
      return sendJSON(res, 200, { ok: true, unit: 'char', records: listContributions(Number(query.limit) || 20) });
    }
    const workId = Number(query.work_id) || 0;
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const record = latestContributions({ workId, chapterId: Number(query.chapter_id) || null });
    if (!record) return sendError(res, 404, '还没有这个作品/章节的上下文贡献记录（先装配一次上下文）');
    return sendJSON(res, 200, { ok: true, unit: 'char', record });
  }
  if (resource === 'novel' && segments[2] === 'context' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const chapterId = Number(query.chapter_id) || null;
    const mode = asString(query.mode, 'full');
    // C4：方向参数（可选）。direction 只影响资料召回与索引候选发现；phase 见 ai/direction.mjs。
    const direction = normalizeDirection(query.direction);
    const libraryRecallPhase = normalizeLibraryRecallPhase(query.library_recall_phase);
    const directionSource = normalizeDirectionSource(query.direction_source);
    const requestId = normalizeRequestId(query.request_id);
    // 装配结果缓存：进程内写操作（touchWork）整体作废；记忆库/索引完成由外部版本触发失效。
    // 缓存键含 phase + direction 哈希；无方向且 default 时与旧键逐字节相同（审计兼容）。
    // T5：可选时态参数（boundary/commit/worldline/perspective/pov）——默认参数时缓存键与旧版逐字节相同。
    const temporalParams = temporalContextParamsOf(query);
    // P1-07：通道能力进缓存键 —— 有工具与无工具两条通道产出的 assembled 截断提示语不同，
    // 不进键就会互相误命中（作者先点直连再走慢通道时，会拿到"没有查回路径"的旧文本）。
    // 默认（未显式传 tools=0）与旧键逐字节相同，避免影响既有缓存行为。
    const noTools = String(query.tools || '') === '0';
    // 规划轮跳层（2026-10-04）：与 /api/ai_context 同口径、同缓存后缀。
    const omitLayers = normalizeOmitLayers(query.omit_layers);
    const stage = normalizeStage(query.stage);
    const cacheKey = contextCacheKeyOf({ workId, chapterId, mode, phase: libraryRecallPhase, directionHash: directionHashOf(direction) })
      + temporalCacheSuffixOf(workId, temporalParams)
      + perspectiveCacheSuffixOf(temporalParams.perspective)
      + (noTools ? '|notools' : '')
      + omitLayersCacheSuffix(omitLayers)
      + stageCacheSuffix(stage);
    let ctx = cacheGetContext(cacheKey, workId);
    if (ctx === undefined) {
      ctx = await buildNovelContext(workId, chapterId, mode, {
        direction, directionSource, libraryRecallPhase, requestId,
        toolsAvailable: !noTools,
        omitLayers,
        stage,
        boundary: temporalParams.boundary || undefined,
        commitId: temporalParams.commitId || undefined,
        worldlineId: temporalParams.worldlineId === null ? undefined : temporalParams.worldlineId,
        perspective: temporalParams.perspective,
        povCharacterId: temporalParams.povCharacterId || undefined,
      });
      if (ctx) cacheSetContext(cacheKey, ctx, workId);
    }
    if (!ctx) return sendError(res, 404, '作品不存在');
    return sendJSON(res, 200, ctx);
  }
  if (resource === 'novel' && segments[2] === 'semantic' && method === 'GET') {
    const healthy = await ovClient.health();
    return sendJSON(res, 200, {
      ok: true,
      enabled: ovEffectiveEnabled(),
      setting_enabled: semanticEnabled(),
      healthy,
      base: workDir(0).replace(/\/0$/, ''),
      pending: pendingQueueLength(),
      dedup_recall: getAppSetting('ov_recall_dedup', '0') === '1'
    });
  }
  if (resource === 'novel' && segments[2] === 'semantic' && method === 'PUT') {
    const author = requireAuthorChannel(req, '语义检索开关');
    if (!author.ok) return sendError(res, author.status, author.message);
    const body = await readBody(req);
    const enabled = body.enabled !== false;
    setAppSetting('ov_semantic_enabled', enabled ? '1' : '0');
    // R05：来源感知去重默认关闭（保持旧作品既有行为不变）；只有作者显式打开才影响请求内容。
    if (body.dedup_recall !== undefined) {
      setAppSetting('ov_recall_dedup', body.dedup_recall === true || String(body.dedup_recall) === '1' ? '1' : '0');
    }
    return sendJSON(res, 200, { ok: true, enabled, dedup_recall: getAppSetting('ov_recall_dedup', '0') === '1' });
  }
  // D8-#3：记忆自动压缩开关。默认关闭；打开后章节落盘时超过阈值即自动建压缩作业。
  // 与 novel/semantic 同构（GET 读状态、PUT 改状态），界面可直接接这两个端点。
  if (resource === 'novel' && segments[2] === 'memory_auto_compress' && method === 'GET') {
    let lastJob = null;
    for (const j of harnessJobs.values()) {
      if (j.kind === 'compress' && (!lastJob || (j.created_at || '') > (lastJob.created_at || ''))) lastJob = j;
    }
    return sendJSON(res, 200, {
      ok: true,
      enabled: memoryAutoCompressEnabled(),
      threshold: MEMORY_COMPRESS_HINT,
      // 上次压缩作业的状态：让作者能判断"自动压缩到底跑没跑、成没成"，
      // 而不是只能从日志里翻（护栏拒绝时尤其需要可见）。
      last_job: lastJob ? { id: lastJob.id, status: lastJob.status, error: lastJob.error || null, created_at: lastJob.created_at } : null,
    });
  }
  if (resource === 'novel' && segments[2] === 'memory_auto_compress' && method === 'PUT') {
    const author = requireAuthorChannel(req, '自动压缩开关');
    if (!author.ok) return sendError(res, author.status, author.message);
    const body = await readBody(req);
    const enabled = body.enabled === true || body.enabled === '1';
    setAppSetting(MEMORY_AUTO_COMPRESS_KEY, enabled ? '1' : '0');
    return sendJSON(res, 200, { ok: true, enabled, threshold: MEMORY_COMPRESS_HINT });
  }
  if (resource === 'novel' && segments[2] === 'semantic_index' && method === 'POST') {
    const author = requireAuthorChannel(req, '语义索引重建');
    if (!author.ok) return sendError(res, author.status, author.message);
    const body = await readBody(req);
    if (!ovEffectiveEnabled()) return sendError(res, 400, '语义集成未启用（请先在上下文页签打开开关）');
    const workId = Number(body.work_id) || null;
    const healthy = await ovClient.health();
    if (!healthy) return sendError(res, 503, 'OpenViking 服务器不可用，无法建索引');
    const targets = workId
      ? [workId]
      : prepare('SELECT id FROM works ORDER BY id ASC').all().map((w) => w.id);
    for (const wid of targets) {
      syncWorkFull(wid).then(() => {}).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `重建索引失败（work ${wid}）：${e.message}` }));
    }
    return sendJSON(res, 202, { ok: true, scheduled: targets.length, message: '索引任务已排队（异步向量化，需要一些时间）' });
  }
  // ---------- 🧠 OpenViking 记忆库：界面里填、填完即生效 ----------
  // 与上面的 novel/semantic 同属记忆库集成，读写同一批 app_settings。
  // 纪律：凭证的优先级阶梯**只在 openviking.js 定义一次**，这里的"来源"标签直接取
  // 该链的输出，不另算一套（两套口径必然分叉，然后界面开始说谎）。
  if (resource === 'novel' && segments[2] === 'openviking' && segments[3] === undefined) {
    if (method === 'GET') {
      return sendJSON(res, 200, await openVikingStatusPayload());
    }
    if (method === 'PUT') {
      const author = requireAuthorChannel(req, 'OpenViking 配置');
      if (!author.ok) return sendError(res, author.status, author.message);
      const body = await readBody(req);
      const applied = [];
      // endpoint：字段出现即视为作者的明确意图（空串=清除，回到配置文件/默认值）。
      if (typeof body.endpoint === 'string') {
        const norm = normalizeOvEndpoint(body.endpoint);
        if (!norm.ok) return sendError(res, 400, norm.error);
        setAppSetting(SETTING_OV_ENDPOINT, norm.value);
        applied.push('endpoint');
      }
      // api_key：**空串不等于清除**——表单里留空更可能是"不改动"。
      // 清除必须显式带 clear_api_key:true（界面上是一个独立按钮）。
      // 这类"空值语义"含混过一次就会静默清掉作者的 Key，所以把契约写死在这里与界面两边。
      if (typeof body.api_key === 'string' && body.api_key.trim()) {
        setAppSetting(SETTING_OV_API_KEY, body.api_key.trim());
        applied.push('api_key');
      } else if (body.clear_api_key === true) {
        setAppSetting(SETTING_OV_API_KEY, '');
        applied.push('clear_api_key');
      }
      const appliedNow = applyWorkshopToolSettings();
      log({
        level: 'info', layer: 'openviking', kind: 'ov_config_saved',
        message: `OpenViking 设置已更新（${applied.join('、') || '无字段变更'}）`,
        context: { applied, endpoint_source: appliedNow.endpoint_source }
      });
      const payload = await openVikingStatusPayload();
      return sendJSON(res, 200, { ...payload, applied });
    }
    return sendError(res, 405, 'Method not allowed');
  }
  // ---------- 一键成书 · 单次费用上限（AI 设置页的唯一入口）----------
  // 目标：作者不碰文件系统、不重启服务、不改系统环境变量，就能把上限从 2 元改成 10 元，
  // 并且"这个上限是哪来的"在接口里一眼可见（来源：设置页 / 环境变量 / 默认值）。
  // 硬上限 100 元是代码常量，不通过接口暴露成可改值；这里只接受 [0.01, 100] 两位小数。
  if (resource === 'novel' && segments[2] === 'ocb-budget' && segments[3] === undefined) {
    if (method === 'GET') {
      const info = applyOcbBudgetCap();
      return sendJSON(res, 200, {
        ok: true,
        ...info,
        budget_cap_source_label: BUDGET_CAP_SOURCE_LABEL[info.budget_cap_source] || info.budget_cap_source,
        // 环境变量当前读到的值（只做展示：设置页存在时它不生效，作者要能看见这一点）。
        env_cap_cny: (() => {
          const n = Number(process.env.NOVELSTUDIO_OCB_BUDGET_CAP_CNY);
          return Number.isFinite(n) && n > 0 ? n : null;
        })(),
      });
    }
    if (method === 'PUT') {
      const author = requireAuthorChannel(req, '一键成书预算上限');
      if (!author.ok) return sendError(res, author.status, author.message);
      const body = await readBody(req);
      const before = applyOcbBudgetCap();
      // clear:true 与「给一个数字」是两种明确意图。空值不清除（表单留空更可能是"没填"），
      // 否则一次误保存就会把作者的设置静默抹掉——与 OpenViking Key 的"空串不等于清除"同一口径。
      if (body && body.clear === true) {
        setAppSettingDb(SETTING_OCB_BUDGET_CAP, '');
        const after = applyOcbBudgetCap();
        log({
          level: 'info', layer: 'server', kind: 'ocb_budget_cap_saved',
          message: `一键成书单次费用上限已恢复默认：${before.budget_cap_cny} 元 → ${after.budget_cap_cny} 元（来源：${BUDGET_CAP_SOURCE_LABEL[after.budget_cap_source] || after.budget_cap_source}）`,
          context: { old_cny: before.budget_cap_cny, new_cny: after.budget_cap_cny, source: after.budget_cap_source, cleared: true },
        });
        return sendJSON(res, 200, {
          ok: true, cleared: true, ...after,
          budget_cap_source_label: BUDGET_CAP_SOURCE_LABEL[after.budget_cap_source] || after.budget_cap_source,
        });
      }
      const rawValue = body && (body.cap_cny !== undefined ? body.cap_cny : body.budget_cap_cny);
      if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
        return sendError(res, 400, '缺少 cap_cny：请给出 0.01–100 之间的金额（或带 clear:true 恢复默认 2 元）', { code: 'CAP_VALUE_REQUIRED' });
      }
      const num = Number(rawValue);
      if (!Number.isFinite(num)) {
        return sendError(res, 400, `cap_cny 不是有效数字：${String(rawValue).slice(0, 40)}`, { code: 'CAP_VALUE_INVALID' });
      }
      if (num > HARD_CAP_CNY) {
        return sendError(res, 400, `单次费用上限最多 ${HARD_CAP_CNY} 元（这是代码里的硬上限，不能通过设置放大）`, { code: 'CAP_ABOVE_HARD_LIMIT', detail: { hard_cap_cny: HARD_CAP_CNY, requested: num } });
      }
      if (num < 0.01) {
        return sendError(res, 400, '单次费用上限至少 0.01 元（填 0 等于禁止任何付费调用）', { code: 'CAP_BELOW_MINIMUM', detail: { min_cny: 0.01, requested: num } });
      }
      // 两位小数：微元只有 6 位精度，但界面上填 3 位小数一定是误操作，直接拦掉比"帮作者取整"更诚实。
      const rounded = Math.round(num * 100) / 100;
      if (Math.abs(num - rounded) > 1e-9) {
        return sendError(res, 400, `单次费用上限最多两位小数（收到 ${num}）`, { code: 'CAP_TOO_MANY_DECIMALS', detail: { requested: num } });
      }
      setAppSettingDb(SETTING_OCB_BUDGET_CAP, String(rounded));
      const after = applyOcbBudgetCap();
      log({
        level: 'info', layer: 'server', kind: 'ocb_budget_cap_saved',
        message: `一键成书单次费用上限已更新：${before.budget_cap_cny} 元 → ${after.budget_cap_cny} 元（来源：${BUDGET_CAP_SOURCE_LABEL[after.budget_cap_source] || after.budget_cap_source}）`,
        context: { old_cny: before.budget_cap_cny, new_cny: after.budget_cap_cny, source: after.budget_cap_source },
      });
      return sendJSON(res, 200, {
        ok: true, applied: after.budget_cap_cny, previous: before.budget_cap_cny, ...after,
        budget_cap_source_label: BUDGET_CAP_SOURCE_LABEL[after.budget_cap_source] || after.budget_cap_source,
      });
    }
    return sendError(res, 405, 'Method not allowed');
  }
  // 一键把当前生效凭证写进 ~/.openviking/ovcli.conf，让 dsh 侧（GUI 会话 / 写作任务）共用同一套。
  if (resource === 'novel' && segments[2] === 'openviking' && segments[3] === 'global_config' && method === 'POST') {
    const author = requireAuthorChannel(req, 'OpenViking 全局配置');
    if (!author.ok) return sendError(res, author.status, author.message);
    const cfg = resolveOpenVikingConfig();
    if (!cfg.endpoint && !cfg.apiKey) return sendError(res, 400, '当前没有可写入的 OpenViking 地址或 Key');
    const out = writeGlobalOpenVikingConfig({ endpoint: cfg.endpoint, apiKey: cfg.apiKey });
    if (!out.ok) return sendError(res, 500, out.error || '写入全局配置失败');
    log({
      level: out.changed.length ? 'info' : 'warn', layer: 'openviking', kind: 'ov_global_config',
      message: `全局 ovcli.conf ${out.changed.length ? '已更新：' + out.changed.join('、') : '无需改动'}`,
      context: { path: out.path, backup: out.backup }
    });
    return sendJSON(res, 200, {
      ...out,
      // 如实说明这一步影响谁：工坊自己的连接顺序里"工坊内设置"优先于该文件，
      // 所以写它不会改变工坊当前状态，改的是 dsh 侧读到的凭证。
      note: '工坊自己的连接不受影响（工坊内设置优先于该文件）；这一步是给 dsh 侧（GUI 会话 / 写作任务）用的。'
    });
  }

  // ---------- 🛠 环境自检：AI 设置页「工具与环境清单」卡的数据源 ----------
  // 每一项都必须**真去磁盘/网络看**，不能凭"文档里写了"就当装好了。
  if (resource === 'env' && segments[2] === 'tools' && method === 'GET') {
    const dsh = harnessRuntimeInfo();
    const ov = openVikingConfigInfo();
    const plugin = detectPluginInstall(dsh);
    // 审计插件与 dsh 版本/启动方式：作者最常问的两件事——"装了没"和"到底跑的是哪个 dsh"。
    const auditPlugin = auditPluginStatus();
    const binEnv = String(process.env.NOVELSTUDIO_DSH_BIN || '').trim();
    const versionOfPackage = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || ''; } catch { return ''; } };
    const launcher = binEnv
      ? { kind: 'bin', path: binEnv, version: versionOfPackage(path.join(path.dirname(binEnv), '..')) }
      : { kind: 'repo', path: dsh.dir, version: versionOfPackage(dsh.dir) };
    return sendJSON(res, 200, {
      ok: true,
      node: {
        version: process.version,
        // 能力探测优于版本比较：服务此刻能跑起来，本身就证明 node:sqlite 可用。
        sqlite_ok: true,
        note: '服务已成功启动 ⇒ 当前 Node 的 node:sqlite 可用（本项目实际门槛 22.13+）'
      },
      server: { port: Number(PORT), pid: process.pid, data_dir: DATA_DIR, log_dir: path.join(DATA_DIR, 'logs') },
      dsh: {
        dir: dsh.dir, source: dsh.source, found: dsh.found, built: dsh.built,
        // "找到了 package.json" 与 "这确实是 dsh 仓库" 分开报：界面据此提示作者别填错目录。
        looks_like_dsh: dsh.looks_like_dsh,
        checked: dsh.checked, override: dsh.override,
        profile: dsh.profile, settings_file: dsh.settings_file, task_home: dsh.task_home,
        // 写作任务的模型 Key 现状（只有掩码）：界面据此显示"已配置 ****abcd / 未配置"。
        credential: dshTaskCredentialStatus(),
        plugin,
        version: launcher.version,
        launcher,
        plugins: {
          novelWriting: plugin,
          qualityAuditor: auditPlugin,
        },
        // 前端"缺依赖"弹窗直接消费这个列表（后端与前端同一份判断）。
        missing_dependencies: missingAuditDependencies({
          pluginStatus: auditPlugin,
          dshReady: Boolean(dsh.found && dsh.looks_like_dsh !== false),
        }),
      },
      openviking: {
        endpoint: ov.endpoint, endpoint_source: ov.endpoint_source, endpoint_source_label: ov.endpoint_source_label,
        api_key_source: ov.api_key_source, api_key_source_label: ov.api_key_source_label, has_api_key: ov.has_api_key,
        config_paths: ov.config_paths,
        setting_enabled: semanticEnabled(), effective_enabled: ovEffectiveEnabled(),
        pending: pendingQueueLength()
      }
    });
  }
  // 打开本机目录（参数是枚举键，不是路径）。dry_run=true 只回显将要打开的目录，不真的打开——
  // 自动化测试用它覆盖成功路径，而不必在验证时弹出资源管理器窗口。
  if (resource === 'env' && segments[2] === 'open_folder' && method === 'POST') {
    const author = requireAuthorChannel(req, '打开宿主目录');
    if (!author.ok) return sendError(res, author.status, author.message);
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body;
    const key = String(body.target || '');
    const targets = openFolderTargets();
    if (!Object.prototype.hasOwnProperty.call(targets, key)) {
      return sendError(res, 400, `未知的目录标识：${key || '(空)'}（可选：${Object.keys(targets).join(' / ')}）`);
    }
    const item = targets[key];
    if (!item.dir || !fs.existsSync(item.dir)) return sendError(res, 404, `目录不存在：${item.dir}`);
    if (body.dry_run === true) return sendJSON(res, 200, { ok: true, target: key, label: item.label, dir: item.dir, opened: false, dry_run: true });
    const out = await openFolderInFileManager(item.dir);
    if (!out.ok) return sendError(res, 500, `调用 ${out.cmd} 失败：${out.error || '未知错误'}`);
    return sendJSON(res, 200, { ok: true, target: key, label: item.label, dir: item.dir, opened: true });
  }
  // 一键安装审计插件（AI 设置页依赖卡）：与 CLI install.mjs 共用 provision 实现。
  // 只在作者点按钮时写 profile；dry_run 只报告将改什么（CO-08）。
  if (resource === 'env' && segments[2] === 'plugins' && segments[3] === 'install' && method === 'POST') {
    const author = requireAuthorChannel(req, '安装审计插件');
    if (!author.ok) return sendError(res, author.status, author.message);
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body || {};
    const name = String(body.name || 'quality-auditor');
    if (name !== 'quality-auditor' && name !== 'dsh-novel-quality-auditor') {
      return sendError(res, 400, `未知插件：${name}（当前只支持 quality-auditor）`);
    }
    const before = auditPluginStatus();
    const out = ensureAuditPluginInstalled({ dryRun: body.dry_run === true });
    if (!out.ok) return sendError(res, 500, out.error || '安装失败');
    const after = auditPluginStatus();
    log({
      level: 'info', layer: 'server', kind: 'audit_plugin_install',
      message: `审计插件安装${body.dry_run === true ? '（dry-run）' : ''}：changed=${out.changed.length}，ready=${after.ready}`,
      context: { profile: auditProfileName(), changed: out.changed, dry_run: body.dry_run === true }
    });
    return sendJSON(res, 200, {
      ok: true, name: after.name, dry_run: body.dry_run === true,
      changed: out.changed, before_ready: before.ready, ready: after.ready,
      installs: after.installs,
    });
  }

  // 写作任务用的 DeepSeek Key：它住在**写作任务实际使用的 DSH home** 的 `.credentials.yaml` 里，
// 跟本页「API 配置」那把是两份东西（2026-12-13 作者就被这一点坑过一次：改了一把、任务读另一把）。
// 这里只做三件事：算清"到底读哪份文件"、把现状报出去（只报掩码）、写进去（先备份再原子替换）。
// ⚠️ home 一律取自 harnessRuntimeInfo().task_home（与界面显示同一份），不在这里另算一套。
function dshTaskCredentialStatus() {
  const info = harnessRuntimeInfo();
  const th = info.task_home || {};
  const dedicated = String(th.home || '');
  // 专用 home 不可用时，子进程继承启动器的 DSH_HOME（都不可用才落到 ~/.dsh）——
  // 与 harnessChildEnv() 的决策一致，否则界面会指错文件。
  const fallback = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
  const home = dedicated || fallback;
  const cred = readDshCredential(home);
  return {
    ...cred,
    home,
    dedicated_home: Boolean(dedicated),
    note: dedicated ? '' : `专用 home 不可用，写作任务会退回共享 home：${home}`
  };
}

// 写作任务的 DeepSeek Key：读现状（只回掩码）/ 写入（先备份再原子替换）。
// 与「API 配置」那把 Key 是两份东西——这条端点存在的理由就是让作者不必再手改 YAML。
if (resource === 'env' && segments[2] === 'dsh_credential' && method === 'GET') {
  const cred = dshTaskCredentialStatus();
  return sendJSON(res, 200, { ok: true, credential: cred });
}
if (resource === 'env' && segments[2] === 'dsh_credential' && method === 'PUT') {
  const author = requireAuthorChannel(req, '写作任务 Key 配置');
  if (!author.ok) return sendError(res, author.status, author.message);
  const parsed = await readBodyOrError(req, res);
  if (!parsed.ok) return;
  const body = parsed.body || {};
  if (typeof body.api_key !== 'string') return sendError(res, 400, '缺少 api_key 字段');
  const home = dshTaskCredentialStatus().home;
  const out = writeDshCredential(home, body.api_key);
  if (!out.ok) return sendError(res, 400, out.error || '写入失败');
  const cred = dshTaskCredentialStatus();
  // 只记路径与掩码：Key 明文既不进日志、也不回给前端（前端只需知道"已配置 + 尾号"）。
  log({
    level: 'info', layer: 'harness', kind: 'dsh_credential_saved',
    message: `写作任务的 DeepSeek Key 已更新（${out.changed ? '已写入' : '内容相同，未改动'}）：${out.path}`,
    context: { path: out.path, backup: out.backup || '', mask: out.mask, home, dedicated_home: cred.dedicated_home }
  });
  return sendJSON(res, 200, { ok: true, changed: out.changed, backup: out.backup || '', credential: cred });
}

// 填 dsh 仓库路径（AI 设置页「本地创作内核」卡）。与 OpenViking 卡同构：存设置 → 立即注入 → 复检。
if (resource === 'env' && segments[2] === 'dsh_repo' && method === 'PUT') {
    const author = requireAuthorChannel(req, 'dsh 仓库配置');
    if (!author.ok) return sendError(res, author.status, author.message);
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body;
    if (typeof body.dir !== 'string') return sendError(res, 400, '缺少 dir 字段');
    const dir = body.dir.trim();
    // 填了就必须真的像个 dsh 仓库：只校验 package.json 会把误填（例如填成工坊自己）放进去，
    // 之后每个任务都失败在"未找到 dsh 启动方式"，而界面显示"已保存"。
    if (dir && !looksLikeDshRepo(dir)) {
      return sendError(res, 400, `这个目录不像 dsh 仓库：${dir}（需要 package.json，并且有 apps/cli 或 packages/ 或 package.json 的 scripts.dsh）`);
    }
    setAppSetting(SETTING_DSH_REPO, dir);
    setHarnessRepoOverride(dir);
    const info = harnessRuntimeInfo();
    log({
      level: 'info', layer: 'harness', kind: 'dsh_repo_saved',
      message: `dsh 仓库路径已更新：${dir || '(清空，回到自动探测)'}`,
      context: { dir, source: info.source, found: info.found, looks_like_dsh: info.looks_like_dsh }
    });
    return sendJSON(res, 200, { ok: true, applied: dir, dsh: { dir: info.dir, source: info.source, found: info.found, looks_like_dsh: info.looks_like_dsh, built: info.built, checked: info.checked } });
  }
  if (resource === 'novel' && segments[2] === 'redlines' && method === 'GET') {
    const workId = Number(query.work_id) || null;
    // 正向风格契约（style_positive）与红线同属“写作风格红线”这一层：装配侧本来就是
    // `renderStyleContract(redlines, work.style_positive)`（见 buildAIContext 的 style_contract）。
    // 但本端点此前只回红线，于是 novel_style_contract 工具查回的契约比上下文里那份少一半
    // （节奏比例/系统出场次数/爽点控制都在 style_positive 里），ai/context/layers.mjs 因此
    // 记了一条风格层缺口。这里补齐：查回路径与装配路径同源。
    const stylePositive = workId
      ? asString(prepare('SELECT style_positive FROM works WHERE id = ?').get(workId)?.style_positive, '')
      : '';
    return sendJSON(res, 200, { work_id: workId, redlines: listRedlines(workId), style_positive: stylePositive });
  }
  if (resource === 'novel' && segments[2] === 'redlines' && method === 'PUT') {
    const body = await readBody(req);
    const workId = Number(body.work_id) || null;
    try {
      const redlines = replaceRedlines(workId, body.entries || []);
      touchWork(workId); // 全局红线（workId 为空）同样影响所有作品的上下文缓存，需整体失效
      return sendJSON(res, 200, { ok: true, work_id: workId, redlines });
    } catch (e) {
      return sendError(res, 400, e.message);
    }
  }
  if (resource === 'novel' && segments[2] === 'scan' && method === 'POST') {
    const body = await readBody(req);
    const workId = Number(body.work_id) || null;
    const hits = scanAgainstRedlines(listRedlines(workId), asString(body.text, ''), { skip_dialogue: body.skip_dialogue === true });
    return sendJSON(res, 200, { ok: true, work_id: workId, total: hits.reduce((s, h) => s + h.count, 0), hits });
  }
  // ── 确定性连续性预检（2026-09-22 报告 · 第 1 步）────────────────────────────
  // 零 token、只读：把角色卡时点 / 系统出场频率 / 篇幅口径 / 剧情线推进这四件事直接算出来。
  // 为什么放在审稿旁边：审稿是**付费且慢**的一步，机器能判定的先判掉，
  // 剩下的判断再交给 AI（findings 会作为审稿的起始上下文，见 public/app.js 的 buildContinuityGuardText）。
  if (resource === 'novel' && segments[2] === 'continuity_guard' && method === 'POST') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const chapterId = Number(body.chapter_id) || null;
    // text 省略/为空 → 用库里这一章的正文（成文弹窗传草稿，审稿传待审正文）
    const text = body.text === undefined || body.text === null ? null : String(body.text);
    const exemptions = getContinuityExemptions(workId);
    const computed = computeContinuityGuard(CONTINUITY_GUARD_DEPS, {
      workId, chapterId, text,
      thresholds: getContinuityThresholds(workId),
      exemptions: Object.keys(exemptions),
    });
    if (!computed.ok) return sendError(res, 404, computed.reason || '无法装配预检输入');
    // key 由服务端算好随 finding 下发：键的定义只在 ai/continuity-guard.mjs 一处，
    // 前端不重复实现（本仓库的老教训：同一判据两处实现必然漂移）。
    return sendJSON(res, 200, {
      ok: true, work_id: workId, chapter_id: chapterId,
      findings: computed.result.findings.map((f) => ({ ...f, key: findingKey(f) })),
      exempted: computed.result.exempted.map((f) => ({ ...f, key: findingKey(f) })),
      summary: computed.result.summary,
      checked: computed.result.checked,
    });
  }
  // 豁免：把某条 finding 记成「这是故意的」，以后不再报。
  // ⚠️ 键 = category:entity_id，**不含措辞、不含章节**（照 Novel-OS 的 Finding.key）：
  //    检查改进措辞、或同一矛盾换个章节再出现时，作者做过的判定不会悄悄复活。
  if (resource === 'novel' && segments[2] === 'continuity_exemption' && method === 'POST') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const key = asString(body.key, '').slice(0, 120).trim();
    if (!key) return sendError(res, 400, '缺少 key');
    const map = getContinuityExemptions(workId);
    if (body.action === 'restore') delete map[key];
    else map[key] = { reason: asString(body.reason, '').slice(0, 200), at: now() };
    setContinuityExemptions(workId, map);
    return sendJSON(res, 200, { ok: true, work_id: workId, action: body.action === 'restore' ? 'restore' : 'exempt', key, keys: Object.keys(map) });
  }
  // 阈值：与豁免同口径（作者口径，模型通道一律 403）。读路径不新增——`continuity_guard`
  // 的响应里已经带 `thresholds`（作者界面因此本来就能看到当前值），这里只补上写入口。
  if (resource === 'novel' && segments[2] === 'continuity_thresholds' && method === 'POST') {
    if (isAgentRequest(req)) return sendError(res, 403, '连续性阈值是作者口径：不接受 X-Novel-Agent（模型不能自行改判据）');
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    // 只回传清洗后的实际落库值：让调用方看得见"哪些键被丢了、为什么"，
    // 而不是回一个假的 ok 让它以为设置生效了。
    return sendJSON(res, 200, { ok: true, work_id: workId, thresholds: setContinuityThresholds(workId, body.thresholds) });
  }
  if (resource === 'novel' && segments[2] === 'events' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const limit = Number(query.limit) || 40;
    // T5（AC-32）：可选 chapter_id —— 启用作品上按「截至该章」的时态游标过滤（未来章事件不下发）。
    const cursor = temporalToolCursorOf(workId, query);
    if (cursor) {
      const filtered = StoryState.Temporal.filterRowsByCursor(listStoryEvents(workId, 500), cursor, { chapterIdOf: (e) => e.chapter_id, label: 'story_event' });
      return sendJSON(res, 200, {
        work_id: workId, events: filtered.kept.slice(0, limit),
        temporal_filter: temporalToolFilterMetaOf(cursor, filtered.hidden),
      });
    }
    return sendJSON(res, 200, { work_id: workId, events: listStoryEvents(workId, limit) });
  }
  if (resource === 'novel' && segments[2] === 'events' && method === 'POST') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    // 写事件前校验作品存在，避免外键违约冒泡为 500（非法输入应返回 4xx）。
    const work = prepare('SELECT id FROM works WHERE id = ?').get(workId);
    if (!work) return sendError(res, 404, '作品不存在');
    const fields = {
      chapterId: Number(body.chapter_id) || null,
      kind: asString(body.kind, 'event'),
      summary: asString(body.summary, ''),
      payload: body.payload || {},
      foreshadowStatus: asString(body.foreshadow_status, ''),
      resolvesEventId: Number(body.resolves_event_id) || null,
      dedupKey: asString(body.dedup_key, '')
    };
    if (!fields.summary.trim()) return sendError(res, 400, '缺少 summary');
    if (fields.chapterId) {
      const ch = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(fields.chapterId);
      if (!ch) return sendError(res, 400, '章节不存在');
      if (Number(ch.work_id) !== workId) return sendError(res, 400, '章节不属于该作品');
    }
    // headless 生成任务（NOVELSTUDIO_PROPOSE_MODE=1）先落提案，作者在工坊界面确认后入账。
    // ── P1-09：模型通道**一律**走提案，不再由插件端自报 ──────────────────────────
    // 旧实现把"要不要走提案"的决定权交给了**插件端环境变量**：`novel-tools.mjs` 按
    // `NOVELSTUDIO_PROPOSE_MODE === '1'` 自己决定 `proposed: true/false`，而全仓只有
    // `POST /api/harness/run` 注入过这个变量（`POST /api/harness/job` 的命名任务没有）。
    // 于是一个未注入该变量的 dsh 进程调用 `novel_event_add` 时，事件**直接入账**，
    // 既没有作者审批、也不留提案记录（审计上不可见）——这与 `server.js:173-177` 自己写下的
    // 纪律"模型侧写入必须引用作者创建的、仍有效的审批"直接矛盾。
    // 现在：服务端按请求通道裁决（`isAgentRequest`）。作者通道行为不变；模型通道强制提案。
    const agentChannel = isAgentRequest(req);
    if (body.proposed === true || agentChannel) {
      const note = agentChannel && body.proposed !== true
        ? '模型通道：服务端强制落提案（不接受插件自报的 proposed=false）'
        : asString(body.note, 'dsh 创作插件提案');
      const result = addEventProposal(workId, { ...fields, note });
      return sendJSON(res, 201, { ok: true, ...result, work_id: workId, forced_proposal: agentChannel && body.proposed !== true });
    }
    const result = addStoryEvent(workId, fields);
    notifyChange('events', { workId, id: workId });
    return sendJSON(res, 201, { ok: true, id: result.id, duplicate: result.duplicate, work_id: workId });
  }
  // ── M13 试点：剧情线/人物弧端点委派（实现在 server/routes/plotline-routes.mjs）──
  // 原来这些内联分支就排在这里：委派点不动，旧链路的先后顺序因此逐字节不变。
  // 模块按 (method, segments) 精确判定归属；返回 false 表示不归它管，继续走下面的旧分支。
  if (await plotlineRoutes.handle({ req, res, method, segments, query })) return;
  if (await outlineBindingRoutes.handle({ req, res, method, segments, query })) return;

  if (resource === 'novel' && segments[2] === 'foreshadows' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const status = asString(query.status, 'open');
    const all = listStoryEvents(workId, 500).filter((e) => e.kind === 'foreshadow');
    // T5（AC-32）：可选 chapter_id —— 启用作品上同样按「截至该章」过滤（未来章伏笔不下发）。
    const cursor = temporalToolCursorOf(workId, query);
    const filtered = cursor
      ? StoryState.Temporal.filterRowsByCursor(all, cursor, { chapterIdOf: (e) => e.chapter_id, label: 'foreshadow' })
      : { kept: all, dropped: [], hidden: 0 };
    const rows = status === 'all' ? filtered.kept : filtered.kept.filter((e) => e.foreshadow_status !== 'resolved' && e.foreshadow_status !== 'dropped');
    return sendJSON(res, 200, {
      ok: true, work_id: workId, status, foreshadows: rows,
      ...(cursor ? { temporal_filter: temporalToolFilterMetaOf(cursor, filtered.hidden) } : {}),
    });
  }
  if (resource === 'novel' && segments[2] === 'foreshadows' && segments[3] && segments[4] === 'status' && method === 'POST') {
    const body = await readBody(req);
    const id = parsePositiveInt(segments[3]);
    if (id === null) return sendError(res, 404, '伏笔不存在');
    const status = asString(body.status, '');
    if (!['open', 'resolved', 'dropped'].includes(status)) return sendError(res, 400, 'status 必须是 open/resolved/dropped');
    const row = prepare('SELECT * FROM story_events WHERE id = ? AND kind = ?').get(id, 'foreshadow');
    if (!row) return sendError(res, 404, '伏笔不存在');
    // P01：**所有只读业务校验都必须早于任何写入（包括审批消费）**。
    // 旧实现先消费审批、再改状态、最后才校验 resolves_event_id，于是"接口 404"与
    // "状态已改 / 审批已被吃掉"可以同时成立——失败留下了部分副作用。
    let resolveId = null;
    if (status === 'resolved' && body.resolves_event_id !== undefined && body.resolves_event_id !== null && body.resolves_event_id !== '') {
      resolveId = parsePositiveInt(body.resolves_event_id);
      if (resolveId === null) return sendError(res, 400, 'resolves_event_id 必须是正整数');
      if (resolveId === id) return sendError(res, 400, '伏笔不能回收自己');
      const target = prepare('SELECT id, work_id FROM story_events WHERE id = ?').get(resolveId);
      if (!target) return sendError(res, 404, '回收事件不存在');
      if (Number(target.work_id) !== Number(row.work_id)) return sendError(res, 400, '回收事件不属于该作品');
    }
    // P1-09：模型通道必须持作者的一次性审批，精确绑定 (event_id, status)。
    // 这里只做**不消费**的预检；消费与写入放进同一个事务（见下）。
    const guard = guardAgentWrite(req, {
      op: 'foreshadow_status',
      workId: row.work_id,
      binding: { event_id: id, status },
      approvalId: body.approval_id,
      consume: false,
    });
    if (!guard.ok) return sendError(res, guard.status, guard.message);
    try {
      withTx(() => {
        if (guard.approval) {
          const verdict = Approvals.consumeApproval(guard.approval.id, {
            op: 'foreshadow_status', workId: row.work_id, binding: { event_id: id, status }, by: 'agent',
          });
          if (!verdict.ok) {
            const err = new Error(`审批消费失败（${verdict.code}）：${verdict.reason}`);
            err.status = 403;
            throw err;
          }
        }
        // 当前状态条件更新（P01 第 5 步）：同一伏笔的相邻请求不得互相覆盖。
        // 值没变时（重复提交同一结果）视为幂等，不报错——界面重复点按不应变成冲突。
        //
        // ⚠️ 2026-10-18（插件冒烟实测）：`story_events.foreshadow_status` 的**存储默认值是空串**，
        //    而空串在业务语义里就是 open（见 db.js 的列注释与 ai/story-state/foreshadow.mjs）。
        //    旧写法 `COALESCE(foreshadow_status,'open')` 只把 NULL 当 open，于是"新建且没显式写状态"
        //    的伏笔第一次更新必然 0 行 → 被误判成并发冲突（409），把一次合法操作说成冲突。
        //    现按**存储语义**归一：'' 与 'open' 是同一个当前状态；SQL 里用 CASE 显式表达，
        //    不依赖 COALESCE 对空串的默认行为。
        const currentStatus = String(row.foreshadow_status == null ? '' : row.foreshadow_status).trim() || 'open';
        const info = prepare(`UPDATE story_events SET foreshadow_status = ?
          WHERE id = ?
            AND (CASE WHEN COALESCE(foreshadow_status, '') IN ('', 'open') THEN 'open' ELSE foreshadow_status END) = ?`)
          .run(status, id, currentStatus);
        if (Number(info.changes) !== 1) {
          const nowRow = prepare('SELECT foreshadow_status, resolves_event_id FROM story_events WHERE id = ?').get(id);
          const same = String(nowRow?.foreshadow_status || 'open') === status
            && (resolveId === null || Number(nowRow?.resolves_event_id) === resolveId);
          if (!same) {
            const err = new Error('伏笔状态已被并发修改，请刷新后重试');
            err.status = 409;
            err.code = 'FORESHADOW_CONFLICT';
            throw err;
          }
        }
        if (resolveId !== null) {
          prepare('UPDATE story_events SET resolves_event_id = ? WHERE id = ?').run(resolveId, id);
        }
      });
    } catch (e) {
      return sendError(res, Number(e.status) || 500, e.message);
    }
    touchWork(row.work_id);
    notifyChange('events', { workId: row.work_id, id: row.work_id });
    return sendJSON(res, 200, { ok: true, id, foreshadow_status: status, agent_approved: !guard.author });
  }
  if (resource === 'novel' && segments[2] === 'proposals' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    return sendJSON(res, 200, { ok: true, work_id: workId, proposals: listProposals(workId) });
  }
  if (resource === 'novel' && segments[2] === 'proposals' && method === 'POST' && (segments[3] === 'apply' || segments[3] === 'reject')) {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    // R02.2：模型侧应用旧提案（事件/长期记忆）同样需要作者的一次性审批，且一次一条。
    let agentConsume = null;
    if (isAgentRequest(req) && segments[3] === 'apply') {
      if (body.all === true) return sendError(res, 403, '模型侧不允许 all=true 批量应用（请作者在界面确认）');
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => n > 0) : (Number(body.id) > 0 ? [Number(body.id)] : []);
      if (ids.length !== 1) return sendError(res, 403, '模型侧一次只能应用一条提案（请作者逐条授权）');
      const row = prepare(`SELECT *, 'event' AS source_table FROM story_event_proposals WHERE id = ? AND work_id = ?`).get(ids[0], workId)
        || prepare(`SELECT *, 'memory' AS source_table FROM story_memory_proposals WHERE id = ? AND work_id = ?`).get(ids[0], workId);
      if (!row) return sendError(res, 404, `提案 #${ids[0]} 不存在或不属于该作品`);
      const guard = guardAgentWrite(req, {
        op: 'proposal_apply', workId, chapterId: row.chapter_id || null,
        baselineHash: Approvals.legacyProposalsBaselineHash([row]),
        binding: { proposals: [ids[0]], hashes: { [String(ids[0])]: Approvals.legacyProposalHash(row) } },
        approvalId: body.approval_id, consume: false,
      });
      if (!guard.ok) return sendError(res, guard.status, guard.message);
      agentConsume = () => {
        const fresh = prepare(`SELECT *, 'event' AS source_table FROM story_event_proposals WHERE id = ? AND work_id = ?`).get(ids[0], workId)
          || prepare(`SELECT *, 'memory' AS source_table FROM story_memory_proposals WHERE id = ? AND work_id = ?`).get(ids[0], workId);
        const verdict = Approvals.consumeApproval(guard.approval.id, {
          op: 'proposal_apply', workId, chapterId: row.chapter_id || null,
          baselineHash: Approvals.legacyProposalsBaselineHash([fresh || row]),
          binding: { proposals: [ids[0]], hashes: { [String(ids[0])]: Approvals.legacyProposalHash(fresh || row) } },
          by: 'agent',
        });
        if (!verdict.ok) throw new Error(`审批消费失败（${verdict.code}）：${verdict.reason}`);
      };
    }
    let result;
    try {
      // 单条 id 与 ids 都接受：旧路由只读 body.ids，于是带 `id` 的调用被静默当成"没有要处理的提案"，
      // 返回 200 + applied:0 —— 属于任务书禁止的"悄悄跳过还提示成功"（本轮隔离探针实测）。
      // 2026-10-06：接受带类型的 refs（'event:12' / {type,id}）。裸 ids 与两张表同号时，
      // 旧实现会把作者没勾的那几条一起卷进来；见 normalizeProposalRefs。
      result = settleProposals(workId, {
        refs: Array.isArray(body.refs) ? body.refs : (Array.isArray(body.legacy_proposal_refs) ? body.legacy_proposal_refs : undefined),
        ids: Array.isArray(body.ids) ? body.ids : (Number(body.id) > 0 ? [Number(body.id)] : undefined),
        all: body.all === true, action: segments[3], onConsumeApproval: agentConsume,
      });
    } catch (e) {
      return sendError(res, 403, `批量应用已回滚：${e.message}`);
    }
    if (segments[3] === 'apply' && result?.applied && (result.applied.events > 0 || result.applied.memories > 0)) {
      notifyChange('events', { workId, id: workId });
      notifyChange('story_memory', { workId, id: workId });
    }
    // apply / reject 都会改变提案/事件/记忆状态，必须让上下文缓存失效（CR-26）。
    touchWork(workId);
    return sendJSON(res, 200, result);
  }
  if (resource === 'novel' && segments[2] === 'consistency' && method === 'POST') {
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
    if (!work) return sendError(res, 404, '作品不存在');
    const text = asString(body.text, '');
    // 确定性装配核对清单：AI 逐项对照 text 判断，报告冲突即可。
    // T5（AC-32）：可选 chapter_id —— 启用作品上按「截至该章」过滤（未来章事件/伏笔不进核对清单）。
    const cursor = temporalToolCursorOf(workId, body);
    const allEventsRaw = listStoryEvents(workId, 500);
    const eventsFiltered = cursor
      ? StoryState.Temporal.filterRowsByCursor(allEventsRaw, cursor, { chapterIdOf: (e) => e.chapter_id, label: 'story_event' })
      : { kept: allEventsRaw, dropped: [], hidden: 0 };
    const allEvents = eventsFiltered.kept;
    const openForeshadows = allEvents
      .filter((e) => e.kind === 'foreshadow' && e.foreshadow_status !== 'resolved' && e.foreshadow_status !== 'dropped')
      .map((e) => ({ id: e.id, summary: e.summary, chapter_id: e.chapter_id }));
    const recentEvents = allEvents.slice(0, 30).map((e) => ({ id: e.id, kind: e.kind, summary: e.summary, foreshadow_status: e.foreshadow_status }));
    // 出场角色按名字/别名整词命中；每个角色附上与它相关的最近事件，
    // 供 AI 判断“角色卡当前状态是否已被最近事件改变”（状态过时检测的依据）。
    const allCharRows = prepare('SELECT * FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0').all(workId);
    const charOverlayForCheck = cursor ? StoryState.Temporal.characterOverlayOf(cursor) : null;
    const presentCharacters = allCharRows
      .filter((c) => c.name && namesOfCharacter(c).some((nm) => countNameHits(nm, text) > 0))
      .map((c) => {
        // T5：启用游标时改为「截至本章」的时态状态——未登记 = 空（不回落可能来自未来章的旧最新值）。
        let status = c.status;
        if (charOverlayForCheck) {
          const st = charOverlayForCheck.get(String(c.name));
          if (!st) status = '';
          else {
            const parts = [];
            if (st.status) parts.push(st.status);
            else if (st.alive === true) parts.push('存活');
            else if (st.alive === false) parts.push('已故');
            if (st.condition && st.condition !== st.status) parts.push(st.condition);
            if (st.location && st.location !== st.status) parts.push(st.location);
            status = parts.join(' / ');
          }
        }
        return {
          id: c.id, name: c.name, identity: c.identity, status,
          ...(charOverlayForCheck ? { status_source: 'temporal' } : {}),
          related_events: recentEvents.filter((e) => namesOfCharacter(c).some((nm) => countNameHits(nm, e.summary) > 0)).slice(0, 5)
        };
      });
    const scan = scanAgainstRedlines(listRedlines(workId), text);
    const memory = getStoryMemory(workId);
    // T5：没有章节归属的全书摘要不进「历史事实层」（核对清单即事实层）——仅启用时态的作品上生效。
    const memoryForChecklist = cursor ? '' : memory;
    // 2026-09-21：新增两项，供 novel_consistency 做“本章边界 / 系统人格 / 未登记命名实体”自检。
    // registered_names 让模型能自己发现“我造了个设定库里没有的名字”，比事后靠人去抓早一步——
    // 第 5 章实测：工坊 AI 新造了郑涛（C级·铁骨）、裂背獴、裂缝事件统计，设定库里一个都没有。
    const registeredNames = {
      characters: prepare('SELECT name FROM characters WHERE work_id = ? AND COALESCE(archived, 0) = 0').all(workId).map((c) => c.name).filter(Boolean),
      world_entries: prepare('SELECT title FROM world_entries WHERE work_id = ?').all(workId).map((w) => w.title).filter(Boolean),
      terms: prepare('SELECT title FROM terms WHERE work_id = ?').all(workId).map((t) => t.title).filter(Boolean),
    };
    const checklist = {
      open_foreshadows: openForeshadows,
      present_characters: presentCharacters,
      recent_events: recentEvents,
      story_memory: memoryForChecklist,
      style_positive: asString(work?.style_positive, ''),
      registered_names: registeredNames,
      style_scan: { total: scan.reduce((s, h) => s + h.count, 0), hits: scan.slice(0, 20) },
      // 2026-10-08（第五批）：叙事结构诊断 —— **只追加字段**，现有字段与输出契约不变。
      // 与 style_scan 的区别：style_scan 数的是"红线词命中几次"，这个字段回答的是
      // "本章的**结构**有没有机械化"（同形流程在第几段、时间锚点几个、谁在当布景、镜头词有没有越界）。
      style_diagnosis: narrativeStyleDiagnosis(text, {
        characters: allCharRows.map((c) => ({ id: c.id, name: c.name })),
        genre: String(work?.genre || 'general'),
      }),
    };
    if (cursor) {
      checklist.story_memory_note = '启用时态引擎：无章节归属的全书摘要不进核对清单（可只读查看，或经存量重建后再用）';
    }
    return sendJSON(res, 200, {
      ok: true, work_id: workId,
      checklist,
      ...(cursor ? { temporal_filter: temporalToolFilterMetaOf(cursor, eventsFiltered.hidden) } : {}),
    });
  }
  // 章节蓝图保存（写作前规划 → 落库 → 随上下文带入 → 一致性核对锚点）。
  // 2026-10-06：改走「每章最多两份」的历史表（作者要求）——每次保存插一条新记录、超限丢最旧，
  // chapters.blueprint_json 保留为"最新那一份"的镜像。请求体与返回字段保持向后兼容（只追加）。
  if (resource === 'novel' && segments[2] === 'chapter_blueprint' && method === 'PUT') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const raw = body.blueprint && typeof body.blueprint === 'object' ? body.blueprint : {};
    const BLUEPRINT_KEYS = ['scene_goal', 'plot_points', 'conflicts', 'character_changes', 'hook', 'references'];
    const blueprint = {};
    for (const key of BLUEPRINT_KEYS) {
      blueprint[key] = asString(raw[key], '').slice(0, 2000);
    }
    if (!Object.values(blueprint).some((v) => v)) return sendError(res, 400, '蓝图内容不能为空');
    const targetWords = Number(body.target_words) || 0;
    const saved = saveChapterBlueprint(
      chapterId,
      chapter.work_id,
      blueprint,
      targetWords > 0 ? Math.min(Math.max(1, Math.floor(targetWords)), 20000) : 0
    );
    touchWork(chapter.work_id);
    const work = prepare('SELECT default_chapter_words FROM works WHERE id = ?').get(chapter.work_id);
    const effective = targetWords > 0 ? targetWords : (Number(work?.default_chapter_words) || 2000);
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, blueprint, target_words: effective,
      blueprint_id: saved.id, saved_count: saved.count, limit: BLUEPRINT_HISTORY_LIMIT
    });
  }
  // 已保存的章节蓝图列表（编辑器上方「已保存蓝图」块读它；最新一份在前）。
  if (resource === 'novel' && segments[2] === 'chapter_blueprints' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    if (!prepare('SELECT id FROM chapters WHERE id = ?').get(chapterId)) return sendError(res, 404, '章节不存在');
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, limit: BLUEPRINT_HISTORY_LIMIT,
      blueprints: listChapterBlueprints(chapterId)
    });
  }
  // 删除一份（带 blueprint_id）或整章蓝图（不带）—— 作者点「已保存蓝图」那一行的「删除」。
  // 返回删除之后的**真值**列表：界面直接照它重画，不自己猜"还剩几份 / 最新是哪一份"。
  if (resource === 'novel' && segments[2] === 'chapter_blueprints' && method === 'DELETE') {
    // P05：畸形请求体不得静默变成 `{}` 然后执行删除。
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body;
    const chapterId = Number(body.chapter_id) || Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const chapter = prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId);
    if (!chapter) return sendError(res, 404, '章节不存在');
    const before = listChapterBlueprints(chapterId).length;
    const blueprints = deleteChapterBlueprints(chapterId, Number(body.blueprint_id) || 0);
    touchWork(chapter.work_id);
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, limit: BLUEPRINT_HISTORY_LIMIT,
      deleted: Math.max(0, before - blueprints.length), blueprints
    });
  }
  // 章节审稿：保存报告 / 读取最新 / 提交确认清单
  if (resource === 'novel' && segments[2] === 'review' && method === 'PUT' && !segments[3]) {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const report = body.report && typeof body.report === 'object' ? body.report : {};
    const rawText = asString(body.raw_text, '');
    // E03：把审稿报告结构化并**核验引用**（结构化输入才有；只有行文本时逐字沿用旧行为）。
    // 引用不合规的条目进 rejected（带理由）——不静默丢弃，作者能在报告里看见为什么被拒收。
    //
    // ⚠️ 2026-10-21（六项审稿漏修根因之一）：这里原来固定拿 `htmlToPlain(chapter.content)`
    //    （**当前库里的正文**）当核验底本。可审稿是对着**当时那篇正文**做的，报告已经把它存进
    //    `base_text`。两者一旦不是同一份（编辑器里有未保存改动、R08 草稿链、或修稿已合并回正文），
    //    每条引文都会被判"找不到"→ 全部 finding 被拒收 → 修稿器拿不到任何逐字证据。
    //    真实数据可证：review#29 的 base_text（3941 字）含全部引文，而当前章节（3697 字）已不含
    //    「四行字」；落库时按后者核验，于是 6 条全部 rejected、findings=[]。
    //    纪律：**核验必须用被审正文**；底本不是"现在库里的正文"时如实记来源，不更换底本。
    const chapterText = htmlToPlain((chapter && chapter.content) || '');
    const reviewedBaseText = asString(body.base_text, '') || asString(report && report.base_text, '');
    const quoteBase = resolveReviewQuoteBase({ reviewedText: reviewedBaseText, chapterText });
    // 2026-10-23（现场：review#32 的 base_hash 为空）：保存审稿时必须把"审的是哪一版底本"写下来。
    // 口径与修稿计划一致（fnv1a32+len，前端无法同步 sha256），另存 sha256 作强摘要。
    // 调用方显式给了 hash 就保留，但**算出来不一致要留痕**（不静默二选一）。
    const baseHashes = resolveBaseHash({ provided: asString(body.base_hash, ''), quoteBaseText: quoteBase ? quoteBase.text : '' });
    const structured = structureReviewReport(report, {
      text: quoteBase.text,
      quoteBase,
      baseHash: baseHashes.base_hash,
      baseHashSource: baseHashes.source,
      snapshotId: asString(body.snapshot_id, ''),
    });
    // 指纹与来源随报告一起落库：老报告没有这些字段时按"缺失"读，而不是假装一致。
    structured.base_hash = baseHashes.base_hash;
    structured.base_hash_alg = baseHashes.base_hash_alg;
    structured.base_sha256 = baseHashes.base_sha256;
    structured.base_hash_source = baseHashes.source;
    structured.base_hash_mismatch = baseHashes.base_hash_mismatch === true;
    structured.base_hash_computed = baseHashes.base_hash_computed || '';
    structured.quote_base_source = quoteBase ? quoteBase.source : '';
    // 2026-10-18（报障）：把"AI 审稿时实际看到的那篇正文"随报告存下。修稿流程中断/刷新后，
    // 前端可以拿它继续修稿，而不是因为"当前章节正文取不到"就报"没有正文"。
    // 只存正文快照（优先调用方传入，退回本章当前纯文本），不存模型原始输出。
    const baseText = asString(body.base_text, '') || asString(report && report.base_text, '') || chapterText;
    if (baseText) structured.base_text = baseText.slice(0, 400000);
    // 有原文兜底时不再拒绝：报告解析失败也必须留下可回看的证据。
    if (!asString(structured.summary, '').trim() && !asArray(structured.issues).length && !rawText.trim()) {
      return sendError(res, 400, '审稿报告不能为空');
    }
    const reviewId = saveReview(chapter.work_id, chapterId, structured, {
      rawText,
      status: body.status === 'raw' || (!asString(structured.summary, '').trim() && !asArray(structured.issues).length) ? 'raw' : 'parsed'
    });
    // v1.2.2 P1-3：用**原始报告**的 deferred 自动登记（结构化结果可能不携带 deferred，不能拿它做唯一来源）。
    try { autoRegisterForeshadowProposals(chapter.work_id, chapterId, report); } catch (_) { /* 不阻断审稿 */ }
    return sendJSON(res, 201, {
      ok: true,
      review_id: reviewId,
      status: rawText && !asString(structured.summary, '').trim() ? 'raw' : 'parsed',
      structure: structured.structure,
      // 'empty' = 模型按结构化口径回答但一条 findings 都没有（修稿侧将没有逐字证据）。
      findings_state: structured.findings_state || '',
      findings_accepted: structured.counts ? structured.counts.accepted : 0,
      findings_rejected: structured.rejected ? structured.rejected.length : 0,
      // 形状缺陷（缺 kind/suggested_action 等）：条目被保留但降级为待核验，必须让作者看见。
      findings_shape_defects: structured.shape_defect_count || 0,
      // 引文是拿哪份正文核验的：reviewed=被审正文快照 / chapter=当前库正文 / empty=没有底本。
      // chapter_empty 与 differs_from_chapter 分开：库内正文为空时没有"是否有差异"可比，
      // 但"库里的正文是空的"必须让界面与作者看见（否则会读成"与正文一致"）。
      quote_base: quoteBase ? {
        source: quoteBase.source,
        differs_from_chapter: quoteBase.differs_from_chapter === true,
        chapter_empty: quoteBase.chapter_empty === true,
      } : null,
      // 拒收理由逐条给出（作者与测试都能核对"不是我漏了，而是引用没通过"）。
      rejected: structured.rejected || [],
      // E01 §5.2：报告自洽性（strengths 与 issues/正文不能互相否认）。随 report_json 一起落库，
      // 因此无需迁移即可回看；"待校准"只表示同一份报告里出现了互相否认的绝对断言。
      consistency: structured.consistency || null,
      consistency_conflicts: structured.consistency ? structured.consistency.conflicts.length : 0,
      // advisories 是"建议核对"（字面话题重叠，**不是**矛盾结论），因此与 conflicts **分开计数**，
      // 不得合并进 consistency_conflicts（那会把建议说成结论）。
      consistency_advisories: structured.consistency && Array.isArray(structured.consistency.advisories)
        ? structured.consistency.advisories.length : 0,
      // 2026-10-23：底本指纹随回执返回（界面/修稿可据此判定"审的是不是当前这一版"）。
      base_hash: structured.base_hash || '',
      base_hash_alg: structured.base_hash_alg || '',
      base_sha256: structured.base_sha256 || '',
      base_hash_source: structured.base_hash_source || '',
      base_hash_mismatch: structured.base_hash_mismatch === true,
    });
  }
  // ── E03：修稿选择记录（独立于"当前勾选状态"，用于复核与补丁越权判定） ──
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'selection' && method === 'PUT') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const ids = asArray(body.selected_issue_ids);
    if (!ids.length) return sendError(res, 400, 'selected_issue_ids 不能为空（没有选择就没有修稿依据）');
    // ⚠️ P0（2026-10-21）：**服务端**也要做一次映射完整性检查。
    //   前端可能被旧缓存/第三方调用绕过；"付费修稿之前必须拒绝 mismatch"不能只靠界面自觉。
    let reviewHash = asString(body.review_hash, '');
    let evidenceStatus = asString(body.evidence_status, '');
    if (body.review_id) {
      const rid = Number(body.review_id);
      const row = prepare('SELECT * FROM chapter_reviews WHERE id = ?').get(rid);
      if (row) {
        let rep = null;
        try { rep = JSON.parse(row.normalized_report_json || 'null'); } catch (_) { rep = null; }
        if (!rep || typeof rep !== 'object' || !rep.schema_version) {
          let rawRep = {};
          try { rawRep = JSON.parse(row.report_json || '{}'); } catch (_) { rawRep = {}; }
          rep = normalizeStoredReviewReport(rawRep, row.id);
        }
        const mapping = ReviewContract.assertSelectionMappable(rep, ids);
        if (!mapping.ok) {
          return sendJSON(res, 409, {
            ok: false, error: '选择与审稿报告的身份链不一致，已拒绝创建修稿选择记录',
            code: mapping.code, missing: mapping.missing,
          });
        }
        const persistedHash = asString(rep.review_hash, '');
        const claimedHash = asString(body.review_hash, '');
        if (claimedHash && persistedHash && claimedHash !== persistedHash) {
          return sendJSON(res, 409, {
            ok: false, error: '审稿报告在勾选之后被改写（review_hash 不一致），旧选择不成立',
            code: 'REVIEW_HASH_MISMATCH', expected: persistedHash,
          });
        }
        reviewHash = persistedHash || reviewHash;
        evidenceStatus = asString(rep.evidence_status, '') || evidenceStatus;
      } else {
        // 存量调用方会把 review_id 当**元数据**传（历史上不校验存在性，隔离测试也这么用）。
        // 找不到报告时没有可比对的真值 → 不伪造 409；如实记 evidence_status=unknown，
        // 由"报告存在时必须映射通过"这条强路径负责真正的 fail-closed。
        evidenceStatus = evidenceStatus || 'unknown';
        log({
          level: 'warn', layer: 'server', kind: 'revision_selection_review_missing',
          message: `修稿选择记录引用的审稿 #${rid} 不存在：已按元数据接受（不伪造映射校验通过）`,
          dedupMs: 60 * 1000,
        });
      }
    }
    const selectionId = saveRevisionSelection(chapter.work_id, chapterId, {
      reviewId: body.review_id, snapshotId: body.snapshot_id, baseHash: body.base_hash,
      selectionHash: body.selection_hash, planHash: body.plan_hash,
      selectedIssueIds: ids, source: body.source,
      reviewHash, evidenceStatus,
    });
    return sendJSON(res, 201, {
      ok: true, selection_id: selectionId, selected: ids.length,
      review_hash: reviewHash, evidence_status: evidenceStatus,
    });
  }
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'selection' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const sel = latestRevisionSelection(chapterId);
    return sendJSON(res, 200, { ok: true, selection: sel });
  }
  // ── v1.2.2 P1-1：词条版本历史（只读）与回滚（作者通道）────────────────────
  if (resource === 'novel' && segments[2] === 'world_entries' && segments[3] === 'versions' && method === 'GET') {
    const entryId = parsePositiveInt(query.entry_id);
    if (entryId === null) return sendError(res, 400, 'entry_id 必须是正整数');
    const data = EntryVersioning.list(entryId);
    if (!data) return sendError(res, 404, '词条不存在');
    return sendJSON(res, 200, { ok: true, ...data });
  }
  if (resource === 'novel' && segments[2] === 'world_entries' && segments[3] === 'rollback' && method === 'POST') {
    const body = await readBody(req);
    const entryId = parsePositiveInt(body.entry_id);
    const version = parsePositiveInt(body.version);
    if (entryId === null || version === null) return sendError(res, 400, 'entry_id / version 必须是正整数');
    const result = withTx(() => EntryVersioning.rollback(entryId, version, { note: String(body.note || '作者回滚') }));
    if (!result.ok) {
      if (result.code === 'ENTRY_NOT_FOUND') return sendError(res, 404, '词条不存在');
      if (result.code === 'VERSION_NOT_FOUND') return sendError(res, 404, '该词条没有这个版本');
      return sendError(res, 400, result.code);
    }
    const list = EntryVersioning.list(entryId);
    return sendJSON(res, 200, { ok: true, ...result, current_version: list.current_version, versions: list.versions });
  }
  // ── v1.2.2 P1-2：道具状态链（只读查询 + 作者登记；证据必须逐字来自本章正文）──
  if (resource === 'novel' && segments[2] === 'prop_chain' && method === 'GET') {
    const workId = parsePositiveInt(query.work_id);
    const propKey = String(query.prop_key || '').trim();
    if (workId === null) return sendError(res, 400, '缺少 work_id');
    if (!propKey) return sendError(res, 400, '缺少 prop_key');
    const rows = PropChain.chain(workId, propKey);
    return sendJSON(res, 200, {
      ok: true, work_id: workId, prop_key: propKey, chain: rows,
      latest: rows.length ? rows[rows.length - 1] : null,
    });
  }
  if (resource === 'novel' && segments[2] === 'prop_chain' && method === 'POST') {
    const body = await readBody(req);
    const chapterId = parsePositiveInt(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== Number(chapter.work_id)) return sendError(res, 400, '章节不属于该作品');
    const result = PropChain.record({
      workId: chapter.work_id, chapterId,
      propKey: body.prop_key, propName: body.prop_name, state: body.state,
      evidenceQuote: body.evidence_quote,
      // 证据核验用**纯文本**（章节存储是 HTML）：拿 HTML 去比对会让合法证据永远找不到。
      chapterText: htmlToPlain(chapter.content || ''),
      source: body.source || 'author',
    });
    if (!result.ok) return sendError(res, 400, `${result.reason}（${result.code}）`);
    return sendJSON(res, 201, { ok: true, ...result, work_id: chapter.work_id, chapter_id: chapterId });
  }
  // ── M9：登记本次复验回执（作者侧；模型通道 403）────────────────────────────
  // 这是"服务端知道的最强证据"：给了候选正文（content）就存 sha16(正文)——与合并时服务端
  // 自己算的 hash 同口径；否则只存客户端候选指纹（合并闸退回"两份指纹相同"的最小证据）。
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'verified' && method === 'POST') {
    if (isAgentRequest(req)) return sendError(res, 403, '复验回执是作者侧结论：不接受 X-Novel-Agent（模型不能替作者说"这版验过了"）');
    const body = await readBody(req);
    const workId = Number(body.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return sendError(res, 404, '作品不存在');
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT id, work_id FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(chapter.work_id) !== workId) return sendError(res, 400, '章节不属于该作品');
    const candidateHash = asString(body.candidate_hash, '');
    if (!candidateHash) return sendError(res, 400, '缺少 candidate_hash');
    const verdict = asString(body.verdict, '');
    if (!verdict) return sendError(res, 400, '缺少 verdict');
    // R2-06：这张回执的语义只有一个——"这版候选已经复验通过"。接受任意 verdict 会让
    // 闸门字段与回执字段各说各话（写 NONE 也能让 adopt 通过）。本地作者通道不构成越权，
    // 但判据不允许自相矛盾：写入与消费都必须看到 VERIFIED_CANDIDATE。
    if (verdict !== 'VERIFIED_CANDIDATE') {
      return sendError(res, 400, `复验回执只接受 verdict=VERIFIED_CANDIDATE（收到 ${verdict}）：其它结论不构成"可以合并"的证据`, {
        code: 'REVISION_RECEIPT_VERDICT_INVALID',
      });
    }
    const content = typeof body.content === 'string' ? body.content : '';
    const receipt = {
      candidate_hash: candidateHash,
      content_hash: content ? sha16(content) : '',
      verdict,
      review_id: Number(body.review_id) || null,
      at: now(),
    };
    setAppSettingDb(revisionVerifiedKey(workId, chapterId), JSON.stringify(receipt));
    return sendJSON(res, 200, { ok: true, work_id: workId, chapter_id: chapterId, receipt });
  }
  // ── v1.2.1 质量闭环：回执（只附加到最近一次选择记录，不能改正文/勾选）──────
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'closure-receipt' && method === 'POST') {
    if (REVISION_CLOSURE_MODE === 'off') {
      return sendError(res, 409, '修稿闭环回执已关闭（NOVELSTUDIO_REVISION_CLOSURE=off）');
    }
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const closure = body.closure;
    if (!closure || typeof closure !== 'object' || Array.isArray(closure)) return sendError(res, 400, 'closure 必须是对象');
    const json = JSON.stringify(closure);
    if (json.length > MAX_CLOSURE_JSON) {
      return sendError(res, 413, `closure 过大（>${MAX_CLOSURE_JSON} 字节）：只上报摘要，不要塞正文/日志`);
    }
    const saved = saveRevisionClosureReceipt(chapter.work_id, chapterId, json);
    if (!saved) return sendError(res, 404, '这一章还没有修稿选择记录：回执不能凭空创建一次修稿');
    return sendJSON(res, 200, { ok: true, selection_id: saved.id, closure_version: Number(closure.closure_version) || null, mode: REVISION_CLOSURE_MODE });
  }
  // ── v1.2.1 质量闭环：只读状态（DSH/插件/界面读"这次到底修好了几条"）────────
  // 只读是硬边界：不触发复修、不写库、不调用模型，也不返回作者未提交的正文。
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'closure' && segments[4] === 'status' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
    if (!chapter) return sendError(res, 404, '章节不存在');
    const sel = latestRevisionSelection(chapterId);
    return sendJSON(res, 200, {
      ok: true,
      closure: {
        enabled: REVISION_CLOSURE_MODE,
        // v1.2.4：回执契约从 v2 升到 v3（多了 stage/覆盖完备性/run/next_action）。
        // 这里必须**跟着回执走**，否则外围（DSH 协调器、插件）会按 v2 解读 v3 回执，
        // 把"候选已验证但未入库"读成别的状态。没有回执时仍报 2（旧客户端兼容）。
        contract_version: Math.max(2, Number(sel && sel.closure && sel.closure.closure_version) || 2),
        chapter_id: chapterId,
        work_id: chapter.work_id,
        selection_id: sel ? sel.id : null,
        selection: sel,
        receipt: sel ? sel.closure : null,
        read_only: true,
        generated_at: new Date().toISOString(),
      },
    });
  }
  // E06：模型诊断 / 人工复判 / 结构指标 三类证据的**对照数据**（只读；比例由界面按样本量守卫决定是否显示）。
  if (resource === 'novel' && segments[2] === 'revision' && segments[3] === 'comparison' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    const parseJson = (s) => { try { const v = JSON.parse(s || ''); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; } };
    const checklistCounts = (raw) => {
      const vals = Object.values(parseJson(raw) || {});
      return {
        confirmed: vals.filter((v) => v === 'confirmed' || v === true).length,
        ignored: vals.filter((v) => v === 'ignored' || v === false).length,
      };
    };
    const reviews = prepare('SELECT id, report_json, checklist_json, status, created_at FROM chapter_reviews WHERE chapter_id = ? ORDER BY id DESC LIMIT 10').all(chapterId);
    const reportShapes = reviews.map((r) => ({ id: r.id, created_at: r.created_at, ...checklistCounts(r.checklist_json) }));
    const confirmed = reportShapes.reduce((n, r) => n + r.confirmed, 0);
    const ignored = reportShapes.reduce((n, r) => n + r.ignored, 0);
    const latestReport = reviews[0] ? parseJson(reviews[0].report_json) : null;
    const selections = prepare('SELECT id, created_at, selected_issue_ids_json FROM revision_selections WHERE chapter_id = ? ORDER BY id DESC LIMIT 20').all(chapterId);
    const latestSel = selections[0] ? { id: selections[0].id, created_at: selections[0].created_at } : null;
    let structure = null;
    try {
      const sig = narrativeCandidateSignals(htmlToPlain(chapter.content || ''), {});
      structure = {
        paragraphs: sig.measured.paragraphs,
        chars: sig.measured.chars,
        dialogue_ratio: sig.measured.dialogue_ratio,
        narrative_candidates: sig.candidates.length,
        insufficient_data: sig.insufficient_data.length,
        style_shape: sig.measured.style_shape,
      };
    } catch (_) { structure = null; }
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId,
      model: {
        reviews: reviews.length,
        latest: latestReport ? {
          id: reviews[0].id, status: reviews[0].status, created_at: reviews[0].created_at,
          structure: asString(latestReport.structure, '') || 'unknown',
          issues: asArray(latestReport.issues).length,
          findings: Array.isArray(latestReport.findings) ? latestReport.findings.length : 0,
          findings_rejected: Array.isArray(latestReport.rejected) ? latestReport.rejected.length : 0,
          deferred: asArray(latestReport.deferred).length,
        } : null,
        report_shapes: reportShapes,
      },
      human: {
        reviews_with_checklist: reportShapes.filter((r) => r.confirmed + r.ignored > 0).length,
        confirmed, ignored,
        selections: selections.length,
        latest_selection: latestSel,
      },
      structure,
      // 比例能不能看由界面按样本量守卫决定：这里只给原始计数，避免两处各写一份阈值。
      sample_inputs: { reviews: reviews.length, runs: selections.length },
    });
  }

  if (resource === 'novel' && segments[2] === 'review' && method === 'GET') {    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    const review = getLatestReview(chapterId);
    if (!review) return sendJSON(res, 200, { ok: true, review: null });
    return sendJSON(res, 200, { ok: true, review: reviewForClient(review) });
  }
  // 关闭「上次审稿」那条提示（2026-10-04）：作者点了恢复条上的「关闭」。
  // 只标记不删除：审稿报告仍可查（GET /novel/review 照常返回，带 dismissed=1），正文不动。
  // 返回 review = 关闭之后的**真值**（同一份记录，dismissed=1），让界面直接照它刷新那一条。
  if (resource === 'novel' && segments[2] === 'review' && segments[3] === 'dismiss' && method === 'POST') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    if (!prepare('SELECT id FROM chapters WHERE id = ?').get(chapterId)) return sendError(res, 404, '章节不存在');
    const dismissed = dismissReview(chapterId, Number(body.review_id) || 0);
    return sendJSON(res, 200, { ok: true, dismissed, review: reviewForClient(getLatestReview(chapterId)) });
  }

  // 长任务产出回填：刷新页面或重启服务后，前端拿回输出再交给这里解析落地，
  // 保证「任务跑完了」和「结果存下来了」不依赖页面是否还开着。
  if (resource === 'novel' && segments[2] === 'finalize' && method === 'POST') {
    const body = await readBody(req);
    const kind = String(body.kind || '');
    const chapterId = Number(body.chapter_id) || null;
    const output = asString(body.output, '');
    const jobId = String(body.job_id || '');
    if (!kind) return sendError(res, 400, '缺少 kind');
    if (!output.trim()) return sendError(res, 400, '缺少 output');
    if (kind === 'review') {
      if (!chapterId) return sendError(res, 400, '审稿回填缺少 chapter_id');
      const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
      if (!chapter) return sendError(res, 404, '章节不存在');
      const parsed = parseReviewText(output);
      const report = parsed || { summary: '', issues: [], strengths: [] };
      // 2026-10-18：回填路径也存底稿快照（用本章当前纯文本；正文为空时留空，不编造）。
      // 这样"接回进度"后即使前端 info.article 丢了，修稿仍能拿到当时那篇正文。
      const fallbackText = htmlToPlain(chapter.content || '');
      if (fallbackText && !report.base_text) report.base_text = fallbackText.slice(0, 400000);
      const reviewId = saveReview(chapter.work_id, chapterId, report, {
        rawText: parsed ? '' : output.slice(0, 200000),
        status: parsed ? 'parsed' : 'raw'
      });
      // v1.2.2 P1-3：长任务回填的审稿同样自动登记 deferred 里的疑似伏笔（幂等）。
      try { autoRegisterForeshadowProposals(chapter.work_id, chapterId, report); } catch (_) { /* 不阻断审稿 */ }
      if (jobId) markHarnessJobApplied(jobId);
      return sendJSON(res, 201, { ok: true, review_id: reviewId, parsed: !!parsed, issue_count: parsed ? parsed.issues.length : 0 });
    }
    // 成文类产出：落成章节草稿，由界面「取回生成稿」应用，绝不自动覆盖正文。
    if (!chapterId) return sendError(res, 400, '成文回填缺少 chapter_id');
    const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
    if (!chapter) return sendError(res, 404, '章节不存在');
    // 规划不是稿子（2026-10-04）：蓝图/规划文本不得落成「生成稿草稿」——
    // 否则恢复条会显示"有未应用的生成稿（N 字）"，点开却是【蓝图】JSON。
    if (looksLikeBlueprintText(output)) {
      return sendError(res, 400, '这是写作规划（蓝图），不是章节正文：已拒绝存成生成稿（正文未被改动）');
    }
    const version = saveChapterVersion(chapterId, chapter.title, '', output, 'draft');
    if (jobId) markHarnessJobApplied(jobId);
    return sendJSON(res, 201, { ok: true, kind, draft_id: Number(version.id), chars: plainText(output).length });
  }

  // 生成稿草稿：AI 成文结果在结果弹窗出现时即落库，关闭弹窗不再等于丢失。
  // ⚠️ `!segments[3]` 是必需的路由条件：/novel/draft/consume 也是 POST，
  // 少了它就会被这条更宽的匹配先接走（2026-10-02 实测撞到：consume 报"草稿内容为空"）。
  if (resource === 'novel' && segments[2] === 'draft' && !segments[3] && method === 'POST') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const content = asString(body.content, '');
    if (!plainText(content).trim()) return sendError(res, 400, '草稿内容为空');
    // 同上：界面这条通道也要挡（它的调用方可能没做这层判断）。
    if (looksLikeBlueprintText(content)) {
      return sendError(res, 400, '这是写作规划（蓝图），不是章节正文：已拒绝存成生成稿（正文未被改动）');
    }
    const version = saveChapterVersion(chapterId, chapter.title, '', content, 'draft');
    return sendJSON(res, 201, { ok: true, draft_id: Number(version.id), chars: plainText(content).length });
  }
  if (resource === 'novel' && segments[2] === 'draft' && method === 'GET') {
    const chapterId = Number(query.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    return sendJSON(res, 200, { ok: true, draft: getLatestDraft(chapterId) });
  }
  // 草稿消费标记（2026-10-02）：正文确实被写入该章之后，把这份生成稿标记为"已应用"，
  // 「取回生成稿」/恢复条不再把已经进正文的稿子当成未应用反复提示。
  // 只标记不删除（草稿仍留在版本表可查）；带 draft_id 时只标那一份，否则标最新那一份。
  if (resource === 'novel' && segments[2] === 'draft' && segments[3] === 'consume' && method === 'POST') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    if (!prepare('SELECT id FROM chapters WHERE id = ?').get(chapterId)) return sendError(res, 404, '章节不存在');
    const draftId = Number(body.draft_id) || 0;
    // 取回生成稿只消费它自己那一份（mode='one'）。
    const applied = markDraftsApplied(chapterId, draftId ? [draftId] : null);
    return sendJSON(res, 200, { ok: true, applied, draft: getLatestDraft(chapterId) });
  }
  // 关闭一份生成稿（2026-10-04）：作者点了恢复条上的「关闭」，这一版以后不再提示。
  // 只标记不删除；不动正文、不碰编辑器，也不影响之后新生成的草稿（那是新的一行，照常提示）。
  // 返回 draft = 关闭之后**还剩的**那一份（可能是一份更早的未应用草稿，也可能为 null），
  // 让界面直接按真值刷新那一条，而不是自己猜。
  if (resource === 'novel' && segments[2] === 'draft' && segments[3] === 'dismiss' && method === 'POST') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
    if (!prepare('SELECT id FROM chapters WHERE id = ?').get(chapterId)) return sendError(res, 404, '章节不存在');
    const dismissed = dismissDraft(chapterId, Number(body.draft_id) || 0);
    return sendJSON(res, 200, { ok: true, dismissed, draft: getLatestDraft(chapterId) });
  }
  if (resource === 'novel' && segments[2] === 'review' && segments[3] === 'checklist' && method === 'PUT') {
    const body = await readBody(req);
    const reviewId = Number(body.review_id);
    if (!reviewId) return sendError(res, 400, '缺少 review_id');
    const id = setReviewChecklist(reviewId, body.checklist || {});
    if (id === null) return sendError(res, 404, '审稿不存在');
    return sendJSON(res, 200, { ok: true, review_id: id });
  }
  // 批量生成辅助：列出尚无正文的顶层章节（按顺序）
  if (resource === 'novel' && segments[2] === 'empty_chapters' && method === 'GET') {
    const workId = Number(query.work_id);
    if (!workId) return sendError(res, 400, '缺少 work_id');
    // NS-037：每行带 updated_at 作为「选定目标时的正文版本」基线，批量写回时随
    // expected_updated_at 一起提交，由 chapter_save 在同一写事务里复核。
    const rows = prepare(`
      SELECT id, title, summary, position, updated_at FROM chapters
      WHERE work_id = ? AND (content IS NULL OR content = '') AND parent_id IS NULL
      ORDER BY position ASC, id ASC
    `).all(workId);
    return sendJSON(res, 200, { ok: true, work_id: workId, chapters: rows });
  }
  if (resource === 'novel' && segments[2] === 'chapter_save' && method === 'POST') {
    const body = await readBody(req);
    const chapterId = Number(body.chapter_id);
    const chapter = chapterId ? prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId) : null;
    if (!chapter) return sendError(res, 404, '章节不存在');
    if (Number(body.work_id) && Number(body.work_id) !== chapter.work_id) return sendError(res, 400, '章节不属于该作品');
    const content = asString(body.content, '');
    // ⚠️ 路由层的"缺少 content"判据不能用 `!content.trim()`（2026-10-02 复核）：
    // 编辑器被清空时发来的正是 `<p><br></p>` 这类"只有标签、没有一个可读字符"的正文 ——
    // 它 trim 后非空，于是畅通无阻地一路走到写入；而真正空到没有字节的请求反而在这里被挡。
    // 现在只挡"连字节都没有"的请求；"空正文该不该落库"交给下面的空正文护栏裁决
    //（它才看得见库里现正文有多少字），避免两处各有一套"什么算空"的口径。
    if (content === '' && readableChars(content) === 0) return sendError(res, 400, '缺少 content');
    // R02.2：模型侧写入（X-Novel-Agent）必须引用作者创建的、绑定到**该章当前正文基线**的
    // 一次性审批；作者界面（同源浏览器）不带该标记，语义与之前完全一致。
    const guard = guardAgentWrite(req, {
      op: 'chapter_save', workId: chapter.work_id, chapterId,
      baselineHash: Approvals.chapterBaselineHash(chapter.content),
      binding: { chapter_id: chapterId }, approvalId: body.approval_id,
      consume: false, // 真正的消费放进写入事务（见下）
    });
    if (!guard.ok) return sendError(res, guard.status, guard.message);
    const title = body.title !== undefined ? asString(body.title, chapter.title) : chapter.title;
    const summary = body.summary !== undefined ? asString(body.summary, chapter.summary) : chapter.summary;
    // 空正文覆盖护栏（见 checkEmptyOverwrite）：本通道此前只挡 trim 后为空串的请求，
    // 而 `<div><br></div>` 这类"看着有标签、其实一个字都没有"的正文能一路写进库 —— 事故正是这个形状。
    // `confirm_empty` 只在本通道被显式读取（通用 PUT 会把它从写入字段里剔掉）。
    const confirmEmpty = body.confirm_empty === true;
    // NS-037：批量生成的写回保护（可选字段，其他调用方不传时语义完全不变）——
    //   expected_updated_at：选定目标时记录的章节正文版本（empty_chapters 返回的 updated_at）
    //   require_empty：true 时要求写回事务内该章仍为空章（content IS NULL OR content = ''）
    // 任一不满足即冲突：正文/修订/派生状态都不写，人工稿保持不变（候选另存为 draft）。
    const expectedUpdatedAt = body.expected_updated_at !== undefined && body.expected_updated_at !== null
      ? String(body.expected_updated_at) : null;
    const requireEmpty = body.require_empty === true;
    const hasWriteGuard = expectedUpdatedAt !== null || requireEmpty;
    // 旧稿先入历史版本（可恢复），再覆盖正文；消费审批与两次写入同一事务、失败整体回滚。
    let version;
    try {
      version = withTx(() => {
        if (hasWriteGuard) {
          const current = prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
          if (!current) {
            const err = new Error('章节不存在');
            err.status = 404;
            throw err;
          }
          const stampChanged = expectedUpdatedAt !== null && String(current.updated_at || '') !== expectedUpdatedAt;
          const stillEmpty = current.content === null || current.content === undefined || current.content === '';
          const filled = requireEmpty && !stillEmpty;
          if (stampChanged || filled) {
            const err = new Error(stampChanged
              ? '章节在排队后已被修改：AI 结果未写回（人工稿保持不变，AI 候选已另存为草稿）'
              : '章节在排队后已有正文：AI 结果未写回（人工稿保持不变，AI 候选已另存为草稿）');
            err.status = 409;
            err.code = 'CHAPTER_WRITE_CONFLICT';
            err.conflict = true;
            err.currentRow = current;
            throw err;
          }
        }
        // 护栏放在消费审批**之前**：被拦下的请求不该吃掉一次性审批（作者确认后可以原样重试）。
        const block = checkEmptyOverwrite(chapter.content, content, { confirmEmpty });
        if (block) {
          const err = new Error(block.message);
          err.status = block.status;
          err.code = block.code;
          throw err;
        }
        if (guard.approval) {
          const verdict = Approvals.consumeApproval(guard.approval.id, {
            op: 'chapter_save', workId: chapter.work_id, chapterId,
            baselineHash: Approvals.chapterBaselineHash(chapter.content),
            binding: { chapter_id: chapterId }, by: 'agent',
          });
          if (!verdict.ok) throw new Error(`审批消费失败（${verdict.code}）：${verdict.reason}`);
        }
        const v = saveChapterVersion(chapterId, chapter.title, chapter.summary, chapter.content);
        prepare('UPDATE chapters SET title = ?, summary = ?, content = ?, updated_at = ? WHERE id = ?')
          .run(title, summary, content, now(), chapterId);
        // T2（W3）：AI 写回 / 审稿合并 / 草稿取回 / 批量生成写回 —— 与正文同一事务记录修订。
        afterTemporalContentSave(chapter.work_id, chapterId, content, 'agent_write_back');
        // 本章正文已由 AI 生成并落库 → 本章蓝图完成使命，整章清空（作者 2026-10-06 要求：
        // 「当正文生成的时候，自动删除当前章节的所有蓝图」）。
        // 放同一事务里：不能出现"正文换了、蓝图还留着被下一章规划读到"的半套状态。
        clearChapterBlueprints(chapterId);
        return v;
      });
    } catch (e) {
      // NS-037：版本冲突——人工稿、历史版本、时态修订与派生状态保持原样（整个写事务已回滚，
      // 审批未被消费、蓝图未被清空）；把本次 AI 候选另存为一份 draft 版本，返回冲突上下文，
      // 让作者可以找回/比较候选，而不是用 AI 结果覆盖排队后人工保存的手稿。
      if (e && e.code === 'CHAPTER_WRITE_CONFLICT') {
        let candidateDraftId = null;
        try {
          const saved = withTx(() => saveChapterVersion(chapterId, chapter.title, '', content, 'draft'));
          candidateDraftId = Number(saved && saved.id) || null;
        } catch (_) { /* 候选草稿保存失败不改变「未写回」的冲突结论 */ }
        const cur = e.currentRow || {};
        return sendError(res, 409, e.message, {
          code: 'CHAPTER_WRITE_CONFLICT',
          conflict: true,
          chapter_id: chapterId,
          current: {
            updated_at: String(cur.updated_at || ''),
            content: String(cur.content ?? ''),
            content_hash: Approvals.chapterBaselineHash(cur.content ?? ''),
            title: String(cur.title || ''),
            summary: String(cur.summary || ''),
          },
          candidate_draft_id: candidateDraftId,
        });
      }
      // 空正文护栏的拒绝要带上 code（客户端据此给"找回原稿 / 显式清空"两条出路），
      // 其余失败仍是"写入已回滚：<原因>"。e.status 存在时以它为准（409 而不是 403）。
      return sendError(res, Number(e.status) || 403, `写入已回滚：${e.message}`, e.code ? { code: e.code } : null);
    }
    touchWork(chapter.work_id);
    notifyChange('chapters', { workId: chapter.work_id, id: chapterId });
    // D8（2026-09-18 收口）：这条路（审稿合并 / 批量生成写回 / 草稿取回）同样在写正文，
    // 此前**不触发**记忆自动压缩，只有 PUT /api/chapters/:id 触发 —— 与 3194 附近注释
    // 「章节正文落盘时检查长期记忆长度」的口径不符。压缩本身默认关闭，这里是空操作。
    maybeAutoCompressMemory(chapter.work_id);
    const hits = scanAgainstRedlines(listRedlines(chapter.work_id), plainText(content));
    return sendJSON(res, 200, {
      ok: true, chapter_id: chapterId, version_id: Number(version.id),
      scan: { total: hits.reduce((s, h) => s + h.count, 0), hits: hits.slice(0, 20) }
    });
  }

  // DeepSeek Harness 桥接
  if (resource === 'harness' && method === 'GET' && segments[2] === 'status') {
    return sendJSON(res, 200, {
      ok: true,
      available: isHarnessAvailable(),
      built: isHarnessBuilt(),
      // 决策 D4：模型切换互斥的当前负载。服务端允许 2 个作业，但请求了模型/强度的任务会串行，
      // 这里把真实排队情况暴露出来，而不是让调用方从"运行中"猜。
      model_load: modelSwitchLoad(),
      concurrency: HARNESS_CONCURRENCY
    });
  }

  // D1：AI 任务进度。POST /harness/run 立即返回 job_id，任务在后台执行；
  // 前端通过 GET /harness/job?id= 轮询状态（阶段/耗时/最近输出），解决「界面静止 10 分钟」的问题。

  // D8-#4：**服务端命名任务**的作业入口（把两条"同步旁路"并进作业设施）。
  //
  // 与 /harness/run 的分工：run 跑的是**自由提示词**（产出是正文，走 job.output）；
  // 这里跑的是**服务端已命名的任务**（生成小说 / 记忆压缩），产出是结构化对象，走 job.result。
  //
  // 此前这两条在 HTTP 请求里同步跑完（只占并发槽位）：没有作业记录 → 界面没有进度、
  // 不能取消、刷新页面就丢、也不进「可恢复任务」列表。现在它们与其它任务同构。
  if (resource === 'harness' && method === 'POST' && segments[2] === 'job') {
    const body = await readBody(req);
    const kind = String(body.kind || '').trim();
    if (harnessLoad() >= HARNESS_CONCURRENCY) return sendError(res, 429, `已有任务运行中，请稍后再试（并发上限 ${HARNESS_CONCURRENCY}）`);
    const timeout = Math.min(Math.max(1000, Math.floor(Number(body.timeout) || LONG_AI_TIMEOUT_MS)), 60 * 60 * 1000);
    // 思考强度：与 /harness/run 同一套校验与透传。
    // ⚠️ 2026-09-18 重审抓到的缺陷：本入口**没有读 body.reasoning_effort**，而前端
    //    「AI 自动创建小说」是按质量档发 `reasoning_effort:'high'` 的（policyEffortForTier('quality')）——
    //    字段到了这里被静默丢掉，于是"质量优先"退化成"和快档一模一样"。
    //    模型档位合并成同一个名字之后，强度就是质量档**唯一**的补偿信号，丢它等于没有质量档。
    const reasoningEffort = normalizeReasoningEffort(body.reasoning_effort);
    if (body.reasoning_effort && !reasoningEffort) {
      return sendError(res, 400, `非法思考强度：仅允许 ${[...DEEPSEEK_REASONING_EFFORTS].join(' / ')}`);
    }

    // 每种命名任务只声明"怎么跑"和"跑完长什么样"，作业设施本身不动。
    const NAMED_TASKS = {
      'generate_novel': {
        label: 'AI 自动创建小说',
        workId: null,
        runner: ({ onChunk, signal }) => generateNovelFromHarness(String(body.prompt || '').trim(), body.model || undefined, onChunk, signal, reasoningEffort || undefined),
      },
      'compress': {
        label: '压缩长期记忆',
        workId: Number(body.work_id) || null,
        runner: ({ onChunk, signal }) => compressStoryMemory(Number(body.work_id), onChunk, signal).then((summary) => ({ summary })),
      },
    };
    const spec = NAMED_TASKS[kind];
    if (!spec) return sendError(res, 400, `未知的命名任务：${kind || '(空)'}（可选：${Object.keys(NAMED_TASKS).join(' / ')}）`);
    if (kind === 'generate_novel' && !String(body.prompt || '').trim()) return sendError(res, 400, '缺少 prompt');
    if (kind === 'compress' && !spec.workId) return sendError(res, 400, '缺少 work_id');

    const job = createHarnessJob('', {
      timeout,
      model: body.model || undefined,
      reasoningEffort: reasoningEffort || undefined,
      action: kind,
      kind,
      stage: spec.label,
      workId: spec.workId,
      runner: spec.runner,
    });
    return sendJSON(res, 202, { ok: true, job_id: job.id, status: job.status, kind: job.kind, stage: job.stage });
  }

  if (resource === 'harness' && method === 'POST' && segments[2] === 'run') {
    const body = await readBody(req);
    if (!body.prompt || !String(body.prompt).trim()) return sendError(res, 400, '缺少 prompt');
    const env = {
      NOVELSTUDIO_BASE_URL: `http://127.0.0.1:${PORT}`,
      // 提案模式：headless 生成任务里 AI 的事件/记忆入账先落提案，
      // 由作者在工坊界面确认后写入，避免 AI 自作主张污染真实账本。
      NOVELSTUDIO_PROPOSE_MODE: '1'
    };
    if (body.work_id) env.NOVELSTUDIO_WORK_ID = String(body.work_id);
    if (body.chapter_id) env.NOVELSTUDIO_CHAPTER_ID = String(body.chapter_id);
    if (body.mode) env.NOVELSTUDIO_MODE = String(body.mode);
    // 并发上限：同时最多 HARNESS_CONCURRENCY 个运行中/排队任务，防止刷出大量 dsh 子进程拖垮机器。
    // 负载 = 作业设施里的排队/运行中 + 直接跑 harness 的在途请求（两条旁路也算）。
    if (harnessLoad() >= HARNESS_CONCURRENCY) return sendError(res, 429, `已有任务运行中，请稍后再试（并发上限 ${HARNESS_CONCURRENCY}）`);
    // 超时钳制：1s ~ 60min，拒绝近乎无限的后台任务。
    const timeout = Math.min(Math.max(1000, Math.floor(Number(body.timeout) || LONG_AI_TIMEOUT_MS)), 60 * 60 * 1000);
    // 思考强度：非法值在入队前就 400，避免任务排到队才在 dsh 子进程里失败。
    const reasoningEffort = normalizeReasoningEffort(body.reasoning_effort);
    if (body.reasoning_effort && !reasoningEffort) {
      return sendError(res, 400, `非法思考强度：仅允许 ${[...DEEPSEEK_REASONING_EFFORTS].join(' / ')}`);
    }
    const job = createHarnessJob(String(body.prompt).trim(), {
      timeout,
      model: body.model || undefined,
      reasoningEffort: reasoningEffort || undefined,
      env,
      action: body.action || 'harness',
      workId: Number(body.work_id) || null,
      // 归属与语义：让「刷新/重启后续接」知道这是哪一章的哪一步任务。
      chapterId: Number(body.chapter_id) || null,
      kind: String(body.kind || body.action || 'harness').slice(0, 40),
      stage: String(body.stage || '').slice(0, 120)
    });
    // R05：把「这次请求会加载哪一版小说规则」记进运行时贡献记录（hash 可对照）。
    recordDshRequestContributions({
      workId: Number(body.work_id) || null, chapterId: Number(body.chapter_id) || null,
      session: String(body.session || ''), kind: String(body.kind || body.action || 'harness'),
    });
    return sendJSON(res, 202, { ok: true, job_id: job.id, status: job.status, kind: job.kind, stage: job.stage });
  }

  // 「后台继续 / 刷新后续接」：列出本作品还没收尾（或已完成但可能没用上）的长任务。
  if (resource === 'harness' && method === 'GET' && segments[2] === 'recoverable') {
    const workId = query.work_id ? Number(query.work_id) : null;
    const chapterId = query.chapter_id ? Number(query.chapter_id) : null;
    let jobs = listRecoverableJobs(workId);
    if (chapterId) jobs = jobs.filter((j) => Number(j.chapter_id) === chapterId || j.chapter_id === null);
    return sendJSON(res, 200, { ok: true, jobs });
  }

  // 取回一条长任务（含产出）。刷新页面或重启服务后仍可用。
  if (resource === 'harness' && method === 'GET' && segments[2] === 'recovered') {
    const job = getRecoverableJob(String(query.id || ''));
    if (!job) return sendError(res, 404, '任务记录不存在');
    return sendJSON(res, 200, { ok: true, job });
  }

  // 标记任务产出已被应用（成文弹窗打开 / 审稿报告展示 / 修稿差异预览之后调用）。
  // 作用：恢复条不再把这条任务当「已完成，结果待应用」重复提示。
  if (resource === 'harness' && method === 'POST' && segments[2] === 'mark_applied') {
    // P05：畸形请求体不得被当成"某个任务已应用"继续写状态。
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body;
    const jobId = String(body.job_id || '');
    if (!jobId) return sendError(res, 400, '缺少 job_id');
    markHarnessJobApplied(jobId);
    return sendJSON(res, 200, { ok: true });
  }

  if (resource === 'harness' && method === 'GET' && segments[2] === 'job') {
    const jobId = query.id || segments[3];
    const job = harnessJobs.get(String(jobId));
    if (!job) return sendError(res, 404, '任务不存在或已过期（服务重启后旧任务会丢失）');
    return sendJSON(res, 200, {
      ok: true,
      id: job.id,
      status: job.status,
      kind: job.kind || 'harness',
      stage: job.stage || '',
      // 决策 D4：排队状态必须能被前端**结构化**读到。此前只回 stage 文案，
      // 而实时轮询根本不显示 stage，于是"在等槽位"与"运行中"在界面上无法区分。
      model_slot: job.model_slot || '',
      model_waiters: Number(job.model_waiters) || 0,
      chapter_id: job.chapterId || null,
      work_id: job.workId || null,
      elapsed_ms: job.started_at ? (job.finished_at || Date.now()) - job.started_at : 0,
      tail: job.tail.slice(-600),
      output: job.status === 'done' ? job.output : null,
      // D8-#4：命名任务的结构化产出（生成小说 → {title, work_id, …}；压缩 → {summary}）。
      // 与 output 分开：前端不必猜"这次任务的产出是正文还是对象"。
      result: job.status === 'done' ? (job.result ?? null) : null,
      scan: job.status === 'done' ? job.scan : null,
      proposals: job.status === 'done' ? job.proposals : null,
      error: job.error
    });
  }

  // D7：取消正在运行的 harness 任务（杀掉 dsh 子进程树，状态置为 cancelled）
  if (resource === 'harness' && method === 'POST' && segments[2] === 'cancel') {
    const body = await readBody(req);
    const job = harnessJobs.get(String(body.job_id || ''));
    if (!job) return sendError(res, 404, '任务不存在或已结束');
    if (job.status === 'queued' || job.status === 'running') {
      job.cancelRequested = true;
      persistHarnessJob(job);
      try { job.abort?.abort(); } catch (_) { /* 忽略 */ }
      return sendJSON(res, 200, { ok: true, id: job.id, status: 'cancelling' });
    }
    return sendJSON(res, 200, { ok: true, id: job.id, status: job.status });
  }
  if (resource === 'harness' && method === 'POST' && segments[2] === 'generate_novel') {
    const body = await readBody(req);
    try {
      // 同步跑 harness 的路由也要占并发槽位（此前完全绕过闸门）。
      // 与 /harness/job 同口径：思考强度按档位透传（本路由是旧同步入口，界面已不走它，
      // 但"同一个功能两个入口给出不同的质量档"本身就是缺陷 —— 统一在这里补齐）。
      const effort = normalizeReasoningEffort(body.reasoning_effort) || undefined;
      const result = await withHarnessSlot(() => generateNovelFromHarness(body.prompt, body.model, undefined, undefined, effort));
      return sendJSON(res, 200, { ok: true, ...result });
    } catch (e) {
      // 429 是闸门拒绝，不是 AI 调用失败——不该混进 AI 错误日志。
      if (e.status === 429) return sendError(res, 429, e.message);
      logAIError('generate_novel', e, '/api/harness/generate_novel');
      return sendError(res, 502, e.message);
    }
  }
  if (resource === 'harness' && method === 'POST' && segments[2] === 'stop') {
    // headless 模式每次任务独立进程，无常驻进程可停止；明确返回未实现，避免「成功」假象。
    return sendError(res, 501, 'Harness 常驻停止接口未实现');
  }

  // AI error history
  if (resource === 'ai_errors' && method === 'GET') {
    return sendJSON(res, 200, listAIErrors());
  }

  // ---------- 统一日志系统 ----------
  // GET  查询（可按 level/layer/kind/q 筛选，before_id 翻页）；返回 entries + 统计。
  // POST 远端上报（浏览器前端 / dsh 插件进程）；DELETE 清空。
  if (resource === 'logs' && method === 'GET') {
    const result = queryLogs({
      level: query.level || '',
      layer: query.layer || '',
      kind: query.kind || '',
      q: query.q || '',
      limit: query.limit ? Number(query.limit) : 100,
      beforeId: query.before_id ? Number(query.before_id) : null
    });
    return sendJSON(res, 200, result);
  }
  if (resource === 'logs' && method === 'POST') {
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    const body = parsed.body;
    const layer = String(body.layer || '');
    if (!REMOTE_LAYERS.includes(layer)) {
      return sendError(res, 400, '远端上报仅允许 frontend / plugin 层级');
    }
    const message = String(body.message || '').trim();
    if (!message) return sendError(res, 400, '缺少 message');
    try {
      // NS-013：原始结构化 context 交给 logger 先脱敏再限长；这里不再提前 JSON.stringify 成
      // preview（那会丢失字段名，导致超长 context 里的敏感字段绕过按名脱敏）。
      log({
        remote: true,
        level: ['error', 'warn', 'slow', 'info'].includes(body.level) ? body.level : 'error',
        layer,
        kind: String(body.kind || 'remote_error').slice(0, 40),
        message,
        code_file: String(body.code_file || ''),
        code_line: Number.isInteger(Number(body.code_line)) ? Number(body.code_line) : undefined,
        code_func: String(body.code_func || ''),
        stack: String(body.stack || ''),
        context: (body.context && typeof body.context === 'object') ? body.context : {}
      });
      flushLogs(); // 上报后立即落盘，保证冒烟测试/崩溃排查能立刻读到
    } catch (_) { /* 日志处理失败不阻断主请求 */ }
    return sendJSON(res, 201, { ok: true });
  }
  if (resource === 'logs' && method === 'DELETE') {
    clearLogs();
    return sendJSON(res, 200, { ok: true });
  }

  // Chapter manual save versions
  if (resource === 'chapter_versions') {
    if (method === 'GET' && !id) {
      const chapterId = Number(query.chapter_id);
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
      return sendJSON(res, 200, listChapterVersions(chapterId));
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const chapterId = Number(body.chapter_id);
      if (!chapterId) return sendError(res, 400, '缺少 chapter_id');
      if (!prepare('SELECT id FROM chapters WHERE id = ?').get(chapterId)) return sendError(res, 404, '章节不存在');
      const row = saveChapterVersion(chapterId, body.title, body.summary, body.content);
      return sendJSON(res, 201, row);
    }
    if (method === 'POST' && id && segments[2] && segments[3] === 'restore') {
      const body = await readBody(req);
      const version = prepare('SELECT * FROM chapter_save_versions WHERE id = ?').get(id);
      if (!version) return sendError(res, 404, '历史版本不存在');
      const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(version.chapter_id);
      if (!chapter) return sendError(res, 404, '章节不存在');
      db.exec('BEGIN');
      try {
        if (body.backup_current !== false) {
          saveChapterVersion(chapter.id, chapter.title, chapter.summary, chapter.content);
        }
        prepare('UPDATE chapters SET title = ?, summary = ?, content = ? WHERE id = ?').run(
          version.title || chapter.title,
          version.summary || '',
          version.content || '',
          chapter.id
        );
        // ⚠️ 这里**不推进 updated_at**，而编辑保存的乐观锁（PUT 的 `_if_updated_at`）正是比它 ——
        // 于是"恢复历史版本之后，第一次自动保存必然 409"（客户端注释里记的同一形状）。
        // 现在推进它：恢复确实换掉了正文，版本标记就该跟着走，客户端再同步一次基线即可对上。
        prepare('UPDATE chapters SET updated_at = ? WHERE id = ?').run(now(), chapter.id);
        // T2（W5）：恢复历史版本同样是正文事实变化。
        afterTemporalContentSave(chapter.work_id, chapter.id, version.content || '', 'restore');
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      const updated = prepare('SELECT * FROM chapters WHERE id = ?').get(chapter.id);
      touchWork(chapter.work_id);
      notifyChange('chapters', { workId: chapter.work_id, id: chapter.id });
      return sendJSON(res, 200, { ok: true, chapter: updated });
    }
    return sendError(res, 405, 'Method not allowed');
  }

  // Graceful shutdown: release port and stop the Node process
  if (resource === 'shutdown' && method === 'POST') {
    const author = requireAuthorChannel(req, '关闭服务');
    if (!author.ok) return sendError(res, author.status, author.message);
    sendJSON(res, 200, { ok: true, message: '服务正在关闭' });
    setTimeout(async () => {
      // R2-03：界面「关闭服务」是正常退出路径，必须与 SIGTERM 走同一段退出冲刷；
      // 旧实现直接 server.close → exit，最后 15 秒的防抖同步/章节 tombstone 会丢。
      try { await flushBeforeExit(); } catch (_) { /* 冲刷失败不阻塞退出（内部已记日志） */ }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    }, 80);
    return;
  }

  // 应用内整库备份/还原：只允许作者通道；还原前先校验待恢复库并制作当前库安全副本。
  if (resource === 'backup' && method === 'POST' && !segments[2]) {
    const author = requireAuthorChannel(req, '整库备份');
    if (!author.ok) return sendError(res, author.status, author.message);
    // P05：备份是**最具破坏性可见后果**的副作用之一：畸形 JSON 绝不能被吞成 `{}` 再执行 VACUUM。
    const parsed = await readBodyOrError(req, res);
    if (!parsed.ok) return;
    try { return sendJSON(res, 201, { ok: true, backup: createDatabaseBackup(parsed.body.label || 'manual') }); }
    catch (e) { return sendError(res, 500, `备份失败：${e.message}`); }
  }
  if (resource === 'backup' && method === 'POST' && segments.length === 3 && segments[2] === 'restore') {
    const author = requireAuthorChannel(req, '整库还原');
    if (!author.ok) return sendError(res, author.status, author.message);
    const body = await readBody(req);
    const file = String(body.path || '').trim();
    if (!file || !path.isAbsolute(file)) return sendError(res, 400, '还原必须提供绝对备份路径');
    try {
      // OpenViking 防抖/在途同步先在旧库上落定（有上限），避免旧快照在库被替换后继续向外落盘。
      const cap = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 15000);
        if (typeof timer.unref === 'function') timer.unref();
      });
      await Promise.race([flushDebouncedSync().then(() => true).catch(() => false), cap]);
      return sendJSON(res, 200, restoreDatabaseFrom(file));
    }
    catch (e) { return sendError(res, 400, `还原拒绝：${e.message}`); }
  }

  // AI endpoints
  // AI 效果埋点（P5）：POST 记一条行为信号；GET 取聚合（采纳率 / 编辑距离 / 上下文成本）。
  if (resource === 'ai' && segments[2] === 'eval') {
    if (method === 'POST') {
      const body = await readBody(req);
      const ok = recordAIEval({
        workId: body.work_id, chapterId: body.chapter_id, action: body.action,
        channel: body.channel, model: body.model, charsIn: body.chars_in, charsOut: body.chars_out,
        ms: body.ms, editDistance: body.edit_distance, draftKey: body.draft_key
      });
      return sendJSON(res, 200, { ok });
    }
    if (method === 'GET') {
      return sendJSON(res, 200, { ok: true, ...summarizeAIEval(Number(query.work_id) || null) });
    }
    return sendError(res, 405, 'Method not allowed');
  }
  // AI 策略快照（P4）：前端据此把散落的模型字面量换成档位查询，取得与后端同一份策略。
  // 必须放在下面 /api/ai/* 的 POST 分支之前——它是 GET。
  if (resource === 'ai' && segments[2] === 'policy' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, ...policySnapshot() });
  }
  // 写作策略快照（去 AI 味 P0）：规则的**单点真源**在 ai/writing/policy.mjs。
  // 前端据此渲染蓝图/成文/诊断提示里的偏好与诊断项，不再各自硬编码配额文本。
  if (resource === 'ai' && segments[2] === 'writing-policy' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, ...writingPolicyPayload() });
  }
  if (resource === 'ai' && segments[2]) {
    const action = segments[2];
    if (method !== 'POST') return sendError(res, 405, 'Method not allowed');
    let body;
    try { body = await readBody(req); } catch (e) {
      const code = e && e.code;
      const status = code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      if (status === 413 && e?.body_fully_drained !== true) res.setHeader('Connection', 'close');
      return sendError(res, status,
        code === 'INVALID_JSON' ? '请求体不是合法 JSON'
          : code === 'INVALID_BODY_TYPE' ? '请求体必须是 JSON 对象'
            : ((e && e.message) || '请求体读取失败'),
        code ? { code } : null);
    }
    // P16：模型通道不得自带 provider 地址/凭证——只能复用作者保存的 config_id；
    // 消息条数与总字节也设上限，避免一次请求把整部作品与费用一起放大。
    if (isAgentRequest(req)) {
      const providerGuard = assertModelChannelProvider(body);
      if (!providerGuard.ok) return sendError(res, 403, providerGuard.reason);
      if (body.config_id === undefined || body.config_id === null || String(body.config_id).trim() === '') {
        return sendError(res, 403, '模型通道请求 AI 时必须使用作者配置的 config_id（不能内联地址或凭证）');
      }
      const msgCheck = checkAgentMessages(body.messages);
      if (!msgCheck.ok) return sendError(res, 403, msgCheck.reason);
    }
    try {
      const config = getConfigFromBody(body);
      if (!config.api_key) return sendError(res, 400, '请先填写 API Key');
      // 允许请求级覆盖模型（工作台阶段等需要按策略选择 flash/pro）
      if (body.model) config.model = normalizeModel(body.model);
      if (action === 'generate_novel') {
        const result = await generateNovelFromPrompt(body.prompt, config);
        return sendJSON(res, 200, { ok: true, ...result });
      }
      if (action === 'test') {
        const data = await callAI(config, [{ role: 'user', content: '请只回复：连接成功' }], {
          temperature: 0.1,
          max_tokens: 16
        });
        // NS-025：没有有效正文不得伪造"连接成功"；callAI 已做结构/正文校验，这里再兜底一次。
        const checked = extractCompletionContent(data);
        if (!checked.ok) throw makeProviderError(checked, { status: 502 });
        return sendJSON(res, 200, {
          ok: true, reply: checked.content,
          finish_reason: checked.finishReason,
          raw: data,
        });
      }
      // 流式直连成文：SSE 边生成边下发，结束后带确定性红线扫描报告（质量优先模式）。
      if (action === 'write_stream') {
        return handleAIWriteStream(req, res, body, config);
      }
      const messages = body.messages;
      if (!Array.isArray(messages) || messages.length === 0) return sendError(res, 400, '缺少 messages');
      if (action === 'write' || action === 'personality' || action === 'outline' || action === 'chat' || action === 'polish' || action === 'expand' || action === 'pipeline') {
        const data = await callAI(config, messages, { temperature: body.temperature, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort });
        const checked = extractCompletionContent(data);
        if (!checked.ok) throw makeProviderError(checked, { status: 502 });
        return sendJSON(res, 200, { ok: true, reply: checked.content, raw: data });
      }
      return sendError(res, 404, 'Unknown AI action');
    } catch (e) {
      logAIError(action, e, `/api/ai/${action}`);
      const extra = e && e.code ? { code: e.code, ...(e.kind ? { reason: e.kind } : {}) } : null;
      return sendError(res, e.status || 502, e.message || 'AI request failed', extra);
    }
  }

  // NS-030：书架轻量统计投影（只读）。按请求的作品一次聚合「章节数 / 字数 / 最近章 / 不透明 revision」，
  // 响应绝不包含正文 content；revision 由章节数、最大 updated_at、字数与逐章内容哈希聚合而成，
  // 任何章节增删改都会让它变化，前端可据此刷新书架缓存。
  // 必须放在通用 CRUD 之前：`/api/works/meta` 的第三段不是数字 id，不能落进 `/api/works/:id`。
  if (resource === 'works' && segments.length === 3 && segments[2] === 'meta') {
    if (method !== 'GET') return sendError(res, 405, 'Method not allowed');
    let workIds;
    if (query.ids === undefined) {
      workIds = prepare('SELECT id FROM works ORDER BY id DESC').all().map((r) => Number(r.id));
    } else {
      const raw = String(query.ids);
      const parts = raw === '' ? [] : raw.split(',');
      workIds = [];
      for (const part of parts) {
        const wid = parsePosInt(part);
        if (wid === null) return sendError(res, 400, 'ids 必须是严格正整数列表（逗号分隔）；省略 ids 才表示全部作品', { code: 'INVALID_IDS' });
        if (!workIds.includes(wid)) workIds.push(wid);
      }
      if (!workIds.length) return sendError(res, 400, 'ids 不能为空；省略 ids 才表示全部作品', { code: 'INVALID_IDS' });
    }
    const existsStmt = prepare('SELECT 1 AS ok FROM works WHERE id = ?');
    const chaptersStmt = prepare('SELECT id, title, content, updated_at, created_at FROM chapters WHERE work_id = ? ORDER BY position ASC, id ASC');
    const items = [];
    for (const wid of workIds) {
      if (!existsStmt.get(wid)) continue;
      const rows = chaptersStmt.all(wid);
      let words = 0;
      let maxUpdated = '';
      let recent = null;
      const contentHash = createHash('sha256');
      for (const c of rows) {
        const content = String(c.content ?? '');
        // 与前端 wordCount 同口径：剥标签后的纯文本，去掉全部空白字符后按字符计数（只读，绝不外传 content）。
        words += plainText(content).replace(/\s/g, '').length;
        const upd = String(c.updated_at || '');
        const cre = String(c.created_at || '');
        if (!maxUpdated || upd > maxUpdated) maxUpdated = upd;
        if (!recent) recent = c;
        else {
          const ru = String(recent.updated_at || ''), rc = String(recent.created_at || '');
          if (upd > ru || (upd === ru && (cre > rc || (cre === rc && Number(c.id) > Number(recent.id))))) recent = c;
        }
        contentHash.update(`${Number(c.id)}\x1f${upd}\x1f${String(c.title || '')}\x1f${content}\x1e`);
      }
      const revision = `r1-${createHash('sha256').update(`${rows.length}|${maxUpdated}|${words}|${contentHash.digest('hex')}`).digest('hex').slice(0, 20)}`;
      items.push({
        work_id: wid,
        chapters: rows.length,
        words,
        recent_id: recent ? Number(recent.id) : null,
        recent_title: recent ? String(recent.title || '') : '',
        recent_updated_at: recent ? String(recent.updated_at || '') : '',
        revision,
      });
    }
    return sendJSON(res, 200, { ok: true, items });
  }

  // Generic CRUD for listed resources
  const crudResources = new Set([
    'works', 'volumes', 'plotlines', 'chapters', 'categories', 'terms',
    'characters', 'relations', 'plotline_characters', 'world_entries', 'creation_tasks', 'api_configs'
  ]);
  if (crudResources.has(resource)) {
    // NS-003：通用路由必须精确消费完整路径，其他形状默认拒绝（404/405，且无任何写/清理副作用）：
    //   /api/<resource>      → 只允许 GET(列表) / POST(创建)
    //   /api/<resource>/<id> → 只允许 GET(详情) / PUT(更新) / DELETE(删除)
    // 多余尾段（如 /api/works/3/unrelated）、非规范或超范围 id（02 / 2e0 / 0x1 / 12abc）一律 404。
    if (segments.length > 3) return sendError(res, 404, 'Not found');
    const isItemPath = segments.length === 3;
    const isCollectionPath = segments.length === 2;
    if (isItemPath && id === null) return sendError(res, 404, 'Not found');
    if (isItemPath && !['GET', 'PUT', 'DELETE'].includes(method)) return sendError(res, 405, 'Method not allowed');
    if (isCollectionPath && !['GET', 'POST'].includes(method)) return sendError(res, 405, 'Method not allowed');
    const maskRow = (row) => (resource === 'api_configs' && row ? { ...row, api_key: maskApiKey(row.api_key) } : row);
    try {
      if (method === 'GET' && isCollectionPath) {
        const where = {};
        const unsupported = [];
        for (const key of ['work_id', 'volume_id', 'plotline_id', 'parent_id', 'category_id', 'character_id', 'from_character_id', 'to_character_id']) {
          if (query[key] === undefined) continue;
          // 不是这一张表的列就不能当过滤条件（第五步联合回归实测：/api/works?work_id=5
          // 曾把 `no such column: work_id` 原样回给客户端）。
          if (!tableHasColumn(resource, key)) { unsupported.push(key); continue; }
          // NS-003：过滤 id 只认严格正整数——旧 Number() 会把 '1e0'/'0x1' 当 1、把非法文本当
          // NaN 静默返回 200 空集；现在非法过滤明确 400。
          const filterId = parsePosInt(query[key]);
          if (filterId === null) return sendError(res, 400, `非法的过滤参数：${key} 必须是正整数`, { code: 'INVALID_FILTER' });
          where[key] = filterId;
        }
        if (unsupported.length) return sendError(res, 400, `不支持的过滤参数：${unsupported.join(', ')}`);
        const rows = getList(resource, where) || [];
        return sendJSON(res, 200, resource === 'api_configs' ? rows.map(maskRow) : rows);
      }
      if (method === 'GET' && isItemPath) {
        const row = prepare(`SELECT * FROM ${resource === 'relations' ? 'character_relations' : resource} WHERE id = ?`).get(id);
        if (!row) return sendError(res, 404, 'Not found');
        // 单章读取附带**权威内容基线**（2026-10-02）：采纳（/novel/adopt）的并发判据需要
        // "我这一版正文的内容指纹"，而该指纹的口径是服务端存库的原始 content（见
        // Approvals.chapterBaselineHash）。让客户端自己算必然与这个口径漂移，所以由服务端给。
        // 纯附加字段：老客户端忽略即可，读取语义不变。
        if (resource === 'chapters') return sendJSON(res, 200, { ...maskRow(row), content_hash: Approvals.chapterBaselineHash(row.content) });
        return sendJSON(res, 200, maskRow(row));
      }
      if (method === 'POST' && isCollectionPath) {
        if (isAgentRequest(req)) return sendError(res, 403, '通用资源写入只能由作者通道执行；模型请使用受审批保护的专用工具');
        const body = await readBody(req);
        // ── P1-11：通用 CRUD 的写入必须与它触发的派生写入同事务 ────────────────────
        // 旧实现的矛盾：`server.js:4625` 的注释声称"所有正文写入口在写入的同一个事务里调用
        // afterTemporalContentSave"，但这条最常用的路径（通用 CRUD）根本没有事务包裹，
        // `updateRow`/`insertRow` 走 SQLite autocommit。后果不是"少写一行"，而是**状态劈叉**：
        // 正文已提交、而 revision/pending 绑定回滚（例如 TEMPORAL_SCHEMA_MISSING 或
        // 事件修订不匹配），请求返回失败但字已经存进库；更糟的是缺了 pending 绑定之后，
        // 默认查询不会在这一章停住（history.mjs 的 pending 停止逻辑），旧的 valid 状态
        // 会继续充当"最新" —— 之后所有基于该章的推断都是错位的，而界面毫无提示。
        // 因此：写入 + 派生记录放进同一个事务；通知/同步/埋点留在事务**提交之后**。
        // P1-12：章序变化检测的"写前快照"（非 chapters/volumes 资源、未开启时态的作品都会拿到 null）。
        const orderBefore = (resource === 'chapters' || resource === 'volumes')
          ? captureOrderState(Number(body.work_id) || 0) : null;
        const wrote = withTx(() => {
          const newId = insertRow(resource, body);
          // v1.2.2 P1-1：词条新建即 v1（历史与当前同一事务；失败一起回滚）。
          if (resource === 'world_entries' && newId) EntryVersioning.snapshot(newId, { note: 'create', source: 'create' });
          if (body.work_id) touchWork(body.work_id);
          if (resource === 'works') {
            touchWork(newId);
            // P1-04：新作品默认接入 Story State；存量作品没有此行，仍保持旧行为，
            // 由作者在故事状态页显式开启并执行回填。
            StoryState.setEnabled(newId, true, '新作品默认开启（可由作者关闭）');
          }
          const row = prepare(`SELECT * FROM ${resource === 'relations' ? 'character_relations' : resource} WHERE id = ?`).get(newId);
          // T2（W9）：通用 CRUD 新建章节也可能**带正文**（前端「创作工作台成果」流程即如此）。
          // 与其它入口同一后处理：内容非空才建 revision + pending 提案（origin=chapter_create）。
          if (resource === 'chapters' && typeof body.content === 'string' && body.content.trim()) {
            afterTemporalContentSave((row && row.work_id) || Number(body.work_id) || 0, newId, body.content, 'chapter_create');
          }
          return { newId, row };
        });
        const newId = wrote.newId;
        const row = wrote.row;
        // P1-12：新建章节可能改变章序（新章排在末尾/父章下），写后比较并标记下游失效。
        if (orderBefore) applyOrderChangeInvalidation(orderBefore, { source: resource === 'volumes' ? 'volume_create' : 'chapter_create' });
        // OpenViking 增量同步：新建作品触发全量建索引，其余资源防抖后重写对应文件。
        if (resource === 'works') {
          syncWorkFull(newId).then(() => {}).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `新作品同步失败（work ${newId}）：${e.message}` }));
        } else if (resource !== 'plotline_characters') {
          const wid = (row?.work_id ?? Number(body.work_id)) || null;
          if (wid) notifyChange(resource, { workId: wid, id: newId });
        } else if (row?.work_id) {
          // plotline_characters 影响出场角色选择，需失效上下文缓存（无对应记忆库渲染器，故不 notifyChange）。
          touchWork(row.work_id);
        }
        return sendJSON(res, 201, maskRow(row));
      }
      if (method === 'PUT' && isItemPath) {
        if (isAgentRequest(req)) return sendError(res, 403, '通用资源写入只能由作者通道执行；模型请使用受审批保护的专用工具');
        const body = await readBody(req);
        const old = prepare(`SELECT * FROM ${resource === 'relations' ? 'character_relations' : resource} WHERE id = ?`).get(id);
        // NS-001：更新里出现 content 必须是字符串。null/数字/对象直接 400，且在任何写入、快照或
        // 护栏判断之前拒绝——旧实现把它交给 coerceValue 换成新建默认的 ''，护栏/快照/时态三条
        // 「typeof === 'string'」保护同时失效，正文与历史一起被清掉。
        if (resource === 'chapters' && body.content !== undefined && typeof body.content !== 'string') {
          return sendError(res, 400, '正文 content 必须是字符串（省略 content 才表示保持原值；不支持 null/数字/对象）', { code: 'INVALID_CONTENT_TYPE' });
        }
        // 乐观锁：编辑保存携带读取时的 updated_at，冲突返回 409（前端提示刷新）。
        if (resource === 'chapters' && body._if_updated_at !== undefined) {
          if (old && String(old.updated_at) !== String(body._if_updated_at)) {
            return sendError(res, 409, '内容已在其他窗口被修改，请刷新后重试');
          }
        }
        // 空正文覆盖护栏（唯一权威的一道，见 checkEmptyOverwrite 上方长注释）：
        // 编辑器自动保存这条通道此前完全不受保护 —— 一次误触/一次状态错位就能把整章清成
        // 空白并静默落库，而旧稿只留在历史版本里。这里以**库里的现正文**为准拒绝。
        // `confirm_empty` 是作者显式确认（客户端在"确实要清空本章"时才会带上）。
        if (resource === 'chapters' && old && typeof body.content === 'string') {
          const block = checkEmptyOverwrite(old.content, body.content, { confirmEmpty: body.confirm_empty === true });
          if (block) return sendError(res, block.status, block.message, { code: block.code });
        }
        if (old) {
          const lock = temporalLegacyStateWrite(resource, old, body);
          if (lock && lock.blocked) return sendError(res, 409, lock.message);
        }
        // P1-11：见上面 POST 分支的长注释 —— 正文写入必须与 revision/pending 同事务。
        // 这里额外覆盖 P1-04：内容变化时顺手留一份 `kind='auto'` 的历史版本，
        // 让"作者自己的手改"和 AI 改动一样可回滚（旧实现只有显式保存通道才建版本）。
        const contentChanged = resource === 'chapters'
          && old && typeof body.content === 'string' && body.content !== old.content;
        // P1-12：只对可能改变章序的 chapters / volumes 写入取写前快照。
        // 卷的改名/简介不改章序（不取快照、不重算）；只有 position / work_id 变化才可能移动卷。
        const orderRelevant = Boolean(old?.work_id) && (
          (resource === 'chapters'
            && (body.position !== undefined || body.volume_id !== undefined || body.parent_id !== undefined || body.work_id !== undefined))
          || (resource === 'volumes' && (body.position !== undefined || body.work_id !== undefined))
        );
        const orderBefore = orderRelevant ? captureOrderState(old.work_id) : null;
        const putResult = withTx(() => {
          const changes = updateRow(resource, id, body);
          if (changes === 0) return { notFound: true };
          // v1.2.2 P1-1：词条每次保存 = 新版本（追加式，不覆盖历史；同一事务内完成）。
          if (resource === 'world_entries') EntryVersioning.bumpAndSnapshot(id, { note: 'update', source: 'update' });
          // NS-001 / 前序补证 B：作者显式确认清空时，清空前的旧正文是最新一版、也是唯一能从历史
          // 找回的一版——不受 90 秒自动快照节流限制（节流窗口内先存第二版再确认清空，旧实现
          // 只保留了第一版）。写入的内容、护栏判定、快照来源与 updateRow 使用的都是同一份
          // 已校验 body.content。
          const forceSnapshot = contentChanged && body.confirm_empty === true;
          if (contentChanged && (forceSnapshot || autoSnapshotAllowed(id))) {
            saveChapterVersion(id, old.title, old.summary, old.content, 'auto');
            pruneChapterVersions(id);
            // 记账放在**真的插进去之后**：事务回滚（时态锁/唯一约束…）不该吃掉这个 90 秒的兜底窗口。
            markAutoSnapshotTaken(id);
          }
          // T2（W1/W2）：编辑器自动保存 / 手动保存都经过这里；正文变化才记录修订并排队分析。
          if (resource === 'chapters' && old?.work_id && typeof body.content === 'string' && body.content !== old.content) {
            afterTemporalContentSave(old.work_id, Number(id), body.content, 'editor_save');
          }
          if (old?.work_id) touchWork(old.work_id);
          if (body.work_id) touchWork(body.work_id);
          if (resource === 'works') touchWork(Number(id));
          const row = prepare(`SELECT * FROM ${resource === 'relations' ? 'character_relations' : resource} WHERE id = ?`).get(id);
          return { row };
        });
        if (putResult.notFound) return sendError(res, 404, 'Not found');
        const row = putResult.row;
        // P1-12：写后比较章序；只有真的变了才标下游失效（普通正文保存不受影响）。
        if (orderBefore) applyOrderChangeInvalidation(orderBefore, { source: resource === 'volumes' ? 'volume_update' : 'chapter_update' });
        // P5 埋点：章节正文落盘是「AI 草稿 → 作者最终正文」的测量点（见函数注释）。
        // 只在正文真的被写时尝试；没有待测量的采纳行时它是空操作。
        // 放在事务提交之后：埋点本身不是正文的一部分，不该因为它失败把正文一起回滚。
        if (resource === 'chapters' && typeof body.content === 'string' && body.content.trim()) {
          measureAdoptEditDistance(id, body.content);
          // D8-#3：记忆自动压缩的触发点（**默认关闭**，见 maybeAutoCompressMemory）。
          // 放在正文落盘之后：此时长期记忆的输入（本章正文）才是最新的。
          if (old?.work_id) maybeAutoCompressMemory(old.work_id);
        }
        const wid = resource === 'works'
          ? Number(id)
          : ((old?.work_id ?? row?.work_id ?? Number(body.work_id)) || null);
        if (wid && resource !== 'plotline_characters') {
          notifyChange(resource, { workId: wid, id: resource === 'works' ? Number(id) : id });
        } else if (wid) {
          touchWork(wid);
        }
        return sendJSON(res, 200, maskRow(row));
      }
      if (method === 'DELETE' && isItemPath) {
        if (isAgentRequest(req)) return sendError(res, 403, '通用资源写入只能由作者通道执行；模型请使用受审批保护的专用工具');
        const old = prepare(`SELECT * FROM ${resource === 'relations' ? 'character_relations' : resource} WHERE id = ?`).get(id);
        // P5 埋点的连带清理（决策 D6·C-①）：`ai_eval_events` 的 work_id/chapter_id 是**裸列**，
        // 没有像其它二十余张作品域表那样写 `ON DELETE CASCADE`。不显式删就会留下孤儿行：
        // 谁也够不到它们，而 `GET /api/ai/eval`（不带 work_id）会把它们算进全局聚合，把指标带偏。
        // ⚠️ 必须在 deleteRow **之前**删：章节随作品级联消失后，就再也解析不出 chapter_id 了。
        if (resource === 'works') purgeEvalEventsOfWork(Number(id));
        // P1-12：删章同样改变章序（其后的章节位次整体前移）；删卷会把卷内章改为未分卷并排到卷后，也要检测。
        const orderBefore = (resource === 'chapters' || resource === 'volumes') && old?.work_id
          ? captureOrderState(old.work_id) : null;
        const removed = deleteRow(resource, id);
        if (!removed) return sendError(res, 404, 'Not found');
        if (orderBefore) applyOrderChangeInvalidation(orderBefore, { source: resource === 'volumes' ? 'volume_delete' : 'chapter_delete' });
        if (old?.work_id) touchWork(old.work_id);
        if (resource === 'works') touchWork(Number(id));
        // OpenViking 增量同步：删除作品 → 整目录移除；其余资源 → 删除对应文件。
        if (resource === 'works') {
          removeWorkFromMemory(Number(id)).catch((e) => log({ level: 'warn', layer: 'sync', kind: 'sync_error', message: `作品目录移除失败（work ${id}）：${e.message}` }));
        } else if (old?.work_id && resource !== 'plotline_characters') {
          notifyChange(resource, { workId: old.work_id, id, deleted: true });
        } else if (old?.work_id) {
          touchWork(old.work_id);
        }
        return sendJSON(res, 200, { ok: true });
      }
      return sendError(res, 405, 'Method not allowed');
    } catch (e) {
      // 请求体类错误不能被一视同仁地降级成 400：`readBody` 用 err.code 区分
      // 「体积超限(PAYLOAD_TOO_LARGE)」与「JSON 畸形(INVALID_JSON)」，
      // 而这里此前把两者都写成 400 —— 于是一个 38MB 的请求体（上限 36MB）在
      // **通用 CRUD 路径**上得到的是"400 请求体不是合法 JSON"式的误导（实测 B4 失败项），
      // 客户端据此会去查 JSON 语法而不是去查体积。修：按 code 映射状态码，未知错误仍是 400。
      const status = e && e.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      // 请求体没读完才必须关闭连接（残留字节会让 413 发不回去）；已经 drain 到 end 的越限
      // 请求是干净的，保持连接可用，否则客户端可能在上传收尾瞬间只看到连接重置（B14b/B14c）。
      if (status === 413 && e?.body_fully_drained !== true) res.setHeader('Connection', 'close');
      // 机器可判错误码原样透传（NS-024 空更新 / NS-001 非字符串正文 / NS-002 跨书改归属）。
      const knownCodes = ['EMPTY_UPDATE', 'INVALID_CONTENT_TYPE', 'CROSS_WORK_REASSIGN'];
      const extra = e && knownCodes.includes(e.code) ? { code: e.code } : null;
      return sendError(res, status, e && e.code === 'INVALID_JSON' ? '请求体不是合法 JSON' : (e && e.message) || '请求体读取失败', extra);
    }
  }

  return sendError(res, 404, 'API not found');
}

function serveStatic(req, res, pathname) {
  // 静态资源的统一安全响应头（P2-10）。缺它们不会立刻出事，但会放大任何一处 XSS 的后果
  // （没有 CSP 就没有第二道防线），也允许本机其它页面用 iframe 嵌套工坊。
  // CSP 说明：脚本与样式全部来自本机同源静态文件（零依赖、无 CDN），因此 default-src 'self'
  // 就够；'unsafe-inline' 只开放给 style（styles.css 之外仍有少量内联 style 属性），
  // 不开放给 script —— 这一点很关键：项目把 HTML 消毒交给 sanitizeEditorHtml，
  // CSP 是它的兜底，而不是替代品。
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  let filePath;
  // 审稿契约 v3 的**唯一实现**在 ai/editing/review-contract.mjs（服务端/测试直接 import 它）。
  // 浏览器没有构建步骤，所以这里把同一个文件按 JS 静态资源提供；前端 <script src="/review-contract.js">
  // 加载的就是这一份，不存在"服务端一份判据、浏览器另一份"的漂移面。
  // ⚠️ 用**别名表**而不是再加一条字面量路径分支：F12 静态度量把"手写 if 链路由"
  //   当作要收敛的债务，每加一处静态根就会让它变多。表驱动不会（根仍是唯一那一处）。
  // ⚠️ 不能把 /review-contract.js 别名到 ai/editing/review-contract.mjs：那是 **ESM 入口**
  //   （含 export 与顶层 await），浏览器按经典脚本解析会 SyntaxError，window.NovelReviewContract
  //   永远不出现 → app.js 走 REVIEW_CONTRACT_UNAVAILABLE 并把「按确认清单修稿」禁用。
  //   UMD 实现在 public/review-contract.js，静态路径本来就正确，无需别名。
  let staticBase = publicDir;
  if (pathname === '/') {
    filePath = path.join(publicDir, 'index.html');
  } else {
    filePath = path.join(publicDir, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  }
  const relative = path.relative(staticBase, filePath);
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      // 前端没有构建步骤：不改缓存策略，改完 public/*.js 在 Electron 里可能一直吃旧副本
      //（2026-11-24 实测：面板一直显示早已结束的运行，因为浏览器仍跑旧 JS）。
      // 静态资源一律 no-cache（仍允许 304 复用），保证下一次刷新就能拿到新代码。
      if (req.method === 'HEAD') {
        // HEAD 只回头，不能 pipe 文件体（否则 chunked 终止字节会被 HTTP 客户端判为响应后垃圾数据）。
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache, must-revalidate',
          'Content-Length': String(stat.size),
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache, must-revalidate',
      });
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => { try { res.destroy(); } catch (_) { /* 忽略 */ } });
      res.on('error', () => { stream.destroy(); });
      stream.pipe(res);
    } else {
      // SPA fallback: send index.html for non-file paths
      fs.readFile(path.join(publicDir, 'index.html'), (err2, html) => {
        if (err2) {
          res.writeHead(404);
          res.end('Not found');
        } else {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache, must-revalidate',
            'Content-Length': String(Buffer.byteLength(html)),
          });
          res.end(req.method === 'HEAD' ? undefined : html);
        }
      });
    }
  });
}

// 首次启动写入默认红线清单（幂等）
seedRedlinesIfEmpty();

// 质量审计重启恢复（CT-10）：上一个进程拉起的 DSH 已随进程消失，租约失效的 run 标成 INTERRUPTED，
// 让作者可以安全重跑，而不是永远卡在 RUNNING 让人以为"还在跑"。
try {
  const recovered = recoverInterruptedRuns();
  if (recovered) {
    log({ level: 'warn', layer: 'server', kind: 'quality_audit_recovered', message: `质量审计：${recovered} 个中断的 run 已标为 INTERRUPTED（可安全重跑）` });
  }
} catch (e) {
  log({ level: 'warn', layer: 'server', kind: 'quality_audit_recovery_failed', message: `质量审计重启恢复失败：${e && e.message ? e.message : e}` });
}

// 把作者在 AI 设置页填过的工具配置注入到对应模块（OpenViking 凭证 / dsh 仓库路径）。
// 必须在服务开始接请求之前执行：否则重启后第一次 AI 任务会用到旧路径或旧凭证，
// 而界面显示的是已保存的新值——"看起来生效、实际没生效"正是要避免的形态。
{
  const applied = applyWorkshopToolSettings();
  const ovFrom = applied.ov.endpoint || applied.ov.apiKey ? '工坊内设置' : '配置文件/环境变量';
  log({
    level: 'info', layer: 'server', kind: 'workshop_tool_settings',
    message: `工具配置已加载（OpenViking 凭证来源：${ovFrom}；dsh 仓库覆盖：${applied.dshRepo || '未设置'}）`,
    context: { ov_endpoint_source: applied.endpoint_source, dsh_repo: applied.dshRepo }
  });
}

// 一键成书的单次费用上限同样必须在接请求前注入：否则重启后向导显示的还是默认 2 元，
// 而设置页里明明写着 10 —— "看起来生效、实际没生效"正是要避免的形态。
{
  const cap = applyOcbBudgetCap();
  log({
    level: 'info', layer: 'server', kind: 'ocb_budget_cap_loaded',
    message: `一键成书单次费用上限：${cap.budget_cap_cny} 元（来源：${BUDGET_CAP_SOURCE_LABEL[cap.budget_cap_source] || cap.budget_cap_source}；硬上限 ${HARD_CAP_CNY} 元）`,
    context: { cap_cny: cap.budget_cap_cny, source: cap.budget_cap_source, hard_cap_cny: HARD_CAP_CNY }
  });
}

/**
 * 退出前冲刷（SIGINT/SIGTERM 与「关闭服务」路由共用）。
 *
 * 15s 上限：OpenViking 慢/不可用时不能把进程关死；失败项已进持久化队列，下次启动会重放。
 * 为什么必须抽成函数：`/api/shutdown` 走的是 `server.close → process.exit`，**不经过**
 * SIGTERM 处理器；不复用同一段冲刷，作者点「关闭服务」就会丢掉最后 15 秒的防抖同步与
 * 章节 tombstone（R2-03：界面关闭是正常退出路径，不是异常退出）。
 */
async function flushBeforeExit() {
  const cap = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15000);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    const finished = await Promise.race([flushDebouncedSync().then(() => true), cap]);
    if (!finished) {
      // 不谎报"已同步"：正文以 SQLite 为准，OpenViking 投影可能落后到下次全量同步。
      log({
        level: 'warn', layer: 'sync', kind: 'shutdown_flush_timeout',
        message: '退出冲刷超过 15s：部分章节同步未完成；正文已落库，OpenViking 投影可能落后，下次章节变更会重新全量同步',
      });
    }
  } finally {
    // 无论同步是否超时/抛错，追踪文件与缓冲日志都要冲刷（它们记录的是本进程的实际请求/告警）。
    flushTraceFile();
    flushLogs();
  }
}

// 日志系统初始化：注入 SQLite、迁移旧 AI 错误、安装进程兜底与卡顿监测、启动保留策略。
initLogger(db, { onExit: flushBeforeExit });

// 追踪时钟自检：确认「单调时钟」与「Unix 纪元时钟」确实是两个域。
// 若某天两者差值落到 0 附近，说明 nowMs() 的实现被换成了 Date.now()，
// 此时所有以 hrtime 为基准的历史注释与判据都要重新审一遍 —— 提前吵一声，别等数据失真后才发现。
{
  const clock = traceClockDomain();
  if (Math.abs(clock.drift_ms) < 1000) {
    log({
      level: 'error', layer: 'server', kind: 'trace_clock_suspect',
      message: '追踪时钟自检异常：单调时钟与 Unix 纪元时钟几乎重合，nowMs() 可能已被改成 Date.now()',
      context: clock
    });
  } else {
    log({
      level: 'info', layer: 'server', kind: 'trace_clock_ok',
      message: `追踪时钟自检通过（单调与纪元相差 ${Math.round(Math.abs(clock.drift_ms) / 86400000)} 天）`,
      context: clock
    });
  }
}

// 调试录制期间定期检查前端心跳：页面被关闭后自动停止录制，避免「忘关」长期开着。
// 超时 90s（前端 10s ping 的 9 倍）：浏览器把后台标签页定时器节流到约 1 次/分钟，
// 余量太小会把「切到别的标签页」误判成「页面已关闭」。
setInterval(() => {
  try {
    checkStaleTracing(90000);
  } catch (_) { /* 自检失败不影响服务 */ }
}, 15000).unref();

// 空闲收尾：把响应已回完、但前端从未显式结束的服务端操作关掉。
// 没有这一步，这类操作会一直挂在 running，耗时被算到「停录那一刻」（30ms 的检索记成 546469ms）。
// 间隔取 200ms：收尾精度 ≈ 宽限期(1200ms) + 一个 tick，比 15s 心跳高两个数量级，
// 又远低于真实业务操作（秒级～分钟级）的时长，不会把长任务误判成已结束。
// 循环本身极轻：录制未开启时函数第一行即返回。
setInterval(() => {
  try {
    sweepIdleOperations();
  } catch (_) { /* 收尾失败不影响服务 */ }
}, 200).unref();

/**
 * 叙事结构诊断（2026-10-08 第五批）：把"结构层机械感"从**能力文本**变成**可定位的事实**。
 *
 * 为什么单独做（而不是直接复用 /api/novel/editing/scan 的 abilities 输出）：
 *   · 那个端点只扫描**作者已启用**的能力；结构判据在默认状态下是关闭的，于是这里会永远返回空；
 *   · 而"本章有几段同形流程、在哪几段"是一个**描述性事实**，与作者开没开某个能力无关
 *     （与 scanned.promise / scanned.style_shape 同一条纪律）。
 * 因此这里显式打开 story-shape 跑一次，把结果**只报告**出去：不返回"应当改成什么"。
 * 解释句 / 否定式解释两项刻意留 `null` —— 它们需要语义判断，由 novel_consistency 的清单项
 * 交给模型回答，机器不越权（这正是本仓库一直坚持的确定性 / 语义分工）。
 *
 * ⚠️ 必须定义在模块作用域（不是某个 handler 块内部）：它同时被 consistency 端点使用，
 * 放在 handler 里会变成非法嵌套（第一次改就是这么错的）。
 */
function narrativeStyleDiagnosis(text, { characters = [], genre = 'general', scanned = null } = {}) {
  // 调用方已用含 story-shape 的能力集扫过同一文本时直接复用（CR-26），否则补跑一次。
  const scan = scanned && typeof scanned === 'object' && scanned.scanned && Array.isArray(scanned.findings)
    ? scanned
    : scanEditing(String(text || ''), { abilities: ['story-shape'], genre, task: 'review', characters });
  const pick = (id) => scan.findings
    .filter((f) => f.rule_id === id)
    .map((f) => ({ paragraph: f.paragraph, message: f.message, excerpt: f.excerpt }));
  const ss = scan.scanned.style_shape || {};
  return {
    // 与能力开关无关的测量值：界面/工具可以直接显示，不需要作者先开能力。
    measurements: {
      timeline_anchors: (ss.timeline && ss.timeline.anchors) || [],
      timeline_period_count: (ss.timeline && ss.timeline.period_count) || 0,
      process_shape_clusters: ss.process_shapes || [],
      crowd_reaction_paragraphs: ss.crowd_reactions || [],
      camera: ss.camera || { total: 0, outside_media: [] },
      pov: ss.pov || null,
    },
    repeated_mechanism: pick('deterministic:process-shape-repeat'),
    functional_redundancy: pick('deterministic:crowd-function-repeat'),
    timeline_density: pick('deterministic:timeline-density'),
    camera_narration: pick('deterministic:camera-outside-media'),
    over_explanation: null,
    negative_explanation: null,
    note: '本字段只报结构事实与位置（同形流程 / 时间锚点 / 匿名群众反应 / 非转播上下文的分镜词），'
      + '不返回"应当改成什么"；解释句与否定式解释需要语义判断，不在确定性层。',
  };
}

// ── 一键成书 · AI 模式（autopilot）的宿主侧依赖 ────────────────────────────
// 为什么把实现放在 server.js 而不是 ai/ 里：这些能力（callAIStream / buildNovelContext /
// saveChapterVersion / 提案与连续性判据）本来就住在宿主，autopilot 只通过依赖注入使用它们。
// 这样引擎在离线测试里可以换成 fake，生产路径却**只有一份**模型客户端与上下文装配器。
const ocbAutopilotStore = new OcbAutopilotStore(db);

/** 解析本次运行该用哪个 api_config（不把 key 返回给任何事件/响应）。 */
function ocbAutopilotResolveConfig(run) {
  if (run?.config_id) {
    // NS-004：显式选中的配置必须直达所选服务。配置被删除/失效时报错，绝不回落到默认写作路由——
    // 否则请求会发给作者没有选中的服务，而账本仍记着所选配置。
    const row = prepare('SELECT * FROM api_configs WHERE id = ?').get(Number(run.config_id));
    if (!row) {
      const err = new Error(`选中的 API 配置 #${Number(run.config_id)} 不存在（可能已被删除）：拒绝回落到默认路由`);
      err.code = 'CONFIG_NOT_FOUND';
      throw err;
    }
    return row;
  }
  try {
    const route = ModelBroker.resolveRoute(db, { workId: Number(run?.work_id) || 0, purpose: 'writing' });
    if (route && route.ok && route.config) return route.config;
  } catch (_) { /* 路由缺失时按"没有配置"处理 */ }
  return null;
}

async function ocbAutopilotCallModel(args) {
  if (args?.run?.channel === 'harness') return ocbAutopilotCallHarness(args);
  return ocbAutopilotCallDirect(args);
}

async function ocbAutopilotCallDirect({ run, chapterId, prompt, system, maxTokens, signal, onDelta, reasoningEffort, temperature }) {
  const config = ocbAutopilotResolveConfig(run);
  if (!config) {
    const err = new Error('没有可用的 AI 配置：请先在 AI 设置里配置模型，或为写作用途设置路由');
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  if (run?.config_id !== null && run?.config_id !== undefined && run?.config_id !== '') {
    // 显式配置必须在出站前证明可用（有 key 或本地回环）；否则零出站直接报错。
    const usable = String(config.api_key || '').trim() !== ''
      || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(String(config.base_url || ''));
    if (!usable) {
      const err = new Error(`选中的配置「${config.name || config.id}」没有 API Key（且不是本地回环地址）：拒绝发起请求`);
      err.code = 'CONFIG_NO_KEY';
      throw err;
    }
  }
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || '') });
  const model = normalizeModel(run.model || config.model || MODELS.fast);
  let usage = null;
  let finish = null;
  const t0 = Date.now();
  const text = await callAIStream({ ...config, model }, messages, {
    max_tokens: Number(maxTokens) || 4096,
    temperature: temperature !== null && temperature !== undefined && Number.isFinite(Number(temperature)) ? Number(temperature) : 0.85,
    // 结构类阶段（蓝图/状态提案）由引擎显式降为 off，避免思考 token 吃掉输出预算；
    // prose/repair 不传，沿用本次运行质量档（high）。
    reasoning_effort: reasoningEffort || run.reasoning_effort || undefined,
    signal,
    onUsage: (u) => { usage = u; },
    onFinish: (f) => { finish = f; },
  }, (delta, acc) => { if (typeof onDelta === 'function') onDelta(delta, acc); });
  return {
    text,
    usage,
    finish_reason: finish && finish.finish_reason != null ? String(finish.finish_reason) : null,
    model,
    channel: 'direct',
    provider: String(config.name || ''),
    duration_ms: Date.now() - t0,
    chapter_id: chapterId,
  };
}

/**
 * Harness 通道：走现有 dsh 子进程与 novel-writing 插件，**不另造队列**。
 * 工具循环的 token 用量 dsh 不回传，因此 usage 记为「未知」（绝不当 0）；
 * 预算按调用前的字符估算做保守预占，完成页会如实显示"实际费用未知"。
 */
async function ocbAutopilotCallHarness({ run, chapterId, prompt, system, signal, reasoningEffort }) {
  if (!isHarnessAvailable()) {
    const err = new Error('DeepSeek Harness 不可用：请先安装/配置 dsh，或切回直连通道');
    err.code = 'HARNESS_UNAVAILABLE';
    throw err;
  }
  const fullPrompt = system ? `${system}\n\n${prompt}` : String(prompt || '');
  const t0 = Date.now();
  const env = {
    NOVELSTUDIO_BASE_URL: `http://127.0.0.1:${PORT}`,
    NOVELSTUDIO_PROPOSE_MODE: '1',
  };
  if (run.work_id) env.NOVELSTUDIO_WORK_ID = String(run.work_id);
  if (chapterId) env.NOVELSTUDIO_CHAPTER_ID = String(chapterId);
  const text = await runHarnessTaskWithProgress(fullPrompt, {
    model: run.model || undefined,
    reasoningEffort: reasoningEffort || run.reasoning_effort || undefined,
    timeout: LONG_AI_TIMEOUT_MS,
    signal,
    workId: run.work_id,
    chapterId,
    env,
  });
  return {
    text: String(text || ''),
    usage: null,
    finish_reason: null,
    model: String(run.model || ''),
    channel: 'harness',
    provider: 'dsh (novel-writing)',
    duration_ms: Date.now() - t0,
    chapter_id: chapterId,
  };
}

/**
 * 运行时 DSH 只读修复通道（T4）：
 * 复用 `runHarnessTaskWithProgress` 调一次 dsh headless，但**不**复用写作任务那套工具面：
 *   · 每任务一份隔离只读 taskPatch（禁用 tool-fs/tool-fs-search/openviking-memory-runtime/
 *     novel-quality-auditor，system-prompt 覆盖为只读修复角色）；
 *   · 临时空目录当 cwd（用后清理），子进程看不到仓库源码；
 *   · 占一个 harness 并发槽位（槽满立刻 HARNESS_BUSY，不排队等待——调用方同轮回退模型修复）；
 *   · env 保留 harnessChildEnv 继承来的 NOVELSTUDIO_AGENT_TOKEN，但**不**设 NOVELSTUDIO_PROPOSE_MODE。
 *
 * 为什么 usage 固定为 null：dsh headless 不回传 token 用量，引擎据此按基准模型保守估算并记
 * `usage_available=0`（「实际费用未知」），绝不伪造成 0。宿主只负责执行调用，不在这里写库。
 */
async function ocbAutopilotCallDshRepair({ run, chapterId, prompt, system, signal, repairKind, reasoningEffort } = {}) {
  if (process.env.NOVELSTUDIO_OCB_DSH_REPAIR === '0') {
    const err = new Error('运行时 DSH 修复通道已关闭（NOVELSTUDIO_OCB_DSH_REPAIR=0）');
    err.code = 'DSH_REPAIR_DISABLED';
    throw err;
  }
  let available = false;
  try { available = isHarnessAvailable(); } catch { available = false; }
  if (!available) {
    const err = new Error('运行时 DSH 修复不可用：未找到本地 DeepSeek Harness');
    err.code = 'HARNESS_UNAVAILABLE';
    throw err;
  }
  // 槽位满时**不等待、不排队**：引擎需要在本轮内尽快决定是否回退模型修复。
  if (harnessLoad() >= HARNESS_CONCURRENCY) {
    const err = new Error(`Harness 并发已满（上限 ${HARNESS_CONCURRENCY}），本次不走 DSH 修复`);
    err.code = 'HARNESS_BUSY';
    throw err;
  }
  return withHarnessSlot(async () => {
    const t0 = Date.now();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novelstudio-dsh-repair-'));
    try {
      // 保留 NOVELSTUDIO_AGENT_TOKEN：harnessChildEnv 以 process.env 为底、options.env 覆盖其上，
      // 这里不写该键，因此子进程仍拿到作者通道令牌（不会被服务端误判成作者直连）。
      const env = {
        NOVELSTUDIO_BASE_URL: `http://127.0.0.1:${PORT}`,
        NOVELSTUDIO_WORK_ID: String(run?.work_id ?? ''),
        NOVELSTUDIO_CHAPTER_ID: String(chapterId ?? ''),
        NOVELSTUDIO_MODE: 'repair',
      };
      const fullPrompt = system ? `${system}\n\n${prompt}` : String(prompt || '');
      const text = await runHarnessTaskWithProgress(fullPrompt, {
        model: run?.model || undefined,
        // CR-17：调用方显式指定的思考强度（如 JSON 提案纠正的 'off'）优先于 run 级默认值；
        // 否则 high 思考会与 JSON 输出共用预算导致截断。maxTokens 由 dsh headless CLI 决定，
        // runHarnessTaskWithProgress 没有该参数，这里不伪装转发；预算预占仍按引擎传入值计算。
        reasoningEffort: reasoningEffort || run?.reasoning_effort || undefined,
        timeout: LONG_AI_TIMEOUT_MS,
        signal,
        workId: run?.work_id,
        chapterId,
        env,
        profile: DSH_PROFILE,
        cwd: tempDir,
        taskPatch: buildIsolatedRepairPatch(),
      });
      return {
        text: String(text || ''),
        usage: null,
        finish_reason: null,
        model: String(run?.model || ''),
        channel: 'dsh',
        provider: 'dsh (readonly repair)',
        duration_ms: Date.now() - t0,
        repair_kind: repairKind,
      };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        log({ level: 'warn', layer: 'ai', kind: 'ocb_dsh_repair_cleanup_failed', message: `运行时 DSH 修复临时目录清理失败：${e.message}` });
      }
    }
  });
}

/** OCB 状态层告警落账（同 run+章节只记一次，避免重试刷屏）：决策账本 + warning 事件。 */
function recordOcbStoryStateWarning(run, chapterId, diag) {
  const runId = String(run?.run_id || '');
  if (!runId || !diag || diag.status === 'ok' || diag.status === 'disabled') return;
  const chId = Number(chapterId) || null;
  try {
    const decisions = ocbAutopilotStore.listDecisions(runId) || [];
    const exists = decisions.some((d) => d.decision === 'STORY_STATE_UNAVAILABLE' && Number(d.chapter_id) === Number(chId));
    if (exists) return;
    const summary = String(diag.summary || `story_state: ${diag.status}`);
    ocbAutopilotStore.addDecision({
      runId, chapterId: chId, decision: 'STORY_STATE_UNAVAILABLE',
      reason: `上下文装配发现状态层不可用：${summary}`,
      automationScope: 'one_run', evidenceRefs: [`chapter:${Number(chId) || 0}`, `story_state:${diag.status}`],
    });
    ocbAutopilotStore.appendEvent(runId, {
      type: 'warning', status: String(run?.status || ''), stage: 'CHAPTER_CONTEXT',
      payload: {
        chapter_id: chId, code: 'STORY_STATE_UNAVAILABLE', story_state: diag.status,
        message: summary,
        analysis_failed: Number(diag.analysis_failed) || 0,
        pending_bindings: Number(diag.facts?.pending_bindings) || 0,
        valid_bindings: Number(diag.facts?.valid_bindings) || 0,
        trusted: diag.trusted === true,
      },
    });
  } catch (_) { /* 告警留痕失败不阻断装配 */ }
}

/** OCB 状态层诊断（空/待确认/失败时给出可展示的 story_state 状态与告警；不影响既有返回字段）。 */
function ocbStoryStateDiagnosisOf({ run, workId, chapterId }) {
  const out = { story_state_status: null, warnings: [] };
  try {
    const diag = StoryState.Temporal.storyStateDiagnosis({ workId, chapterId: Number(chapterId) });
    out.story_state_status = diag;
    if (diag && diag.enabled && diag.status !== 'ok' && diag.status !== 'disabled') {
      out.warnings = Array.isArray(diag.warnings) && diag.warnings.length ? diag.warnings.slice() : [`story_state: ${diag.status}`];
      log({
        level: 'warn', layer: 'ai', kind: 'ocb_story_state_unavailable',
        message: `一键成书上下文：${out.warnings[0]}（run ${run?.run_id || ''} chapter ${chapterId}）`,
        context: {
          run_id: run?.run_id || '', work_id: workId, chapter_id: Number(chapterId),
          story_state_status: diag.status, summary: diag.summary, facts: diag.facts,
        },
      });
      recordOcbStoryStateWarning(run, chapterId, diag);
    }
  } catch (e) {
    const text = `story_state: unknown（诊断失败：${String((e && e.message) || e)}）`;
    out.warnings = [text];
    out.story_state_status = { enabled: true, status: 'unknown', summary: text, warnings: [text] };
    log({ level: 'warn', layer: 'ai', kind: 'ocb_story_state_diagnosis_failed', message: `一键成书状态层诊断失败（run ${run?.run_id || ''} chapter ${chapterId}）：${e.message}` });
  }
  return out;
}

/** 复用服务端唯一装配器：一次装配 → assembled / manifest / context_id / integrity。 */
async function ocbAutopilotBuildContext({ run, chapterId }) {
  const workId = Number(run.work_id) || 0;
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!chapter) {
    const err = new Error('章节不存在');
    err.code = 'CHAPTER_NOT_FOUND';
    throw err;
  }
  if (Number(chapter.work_id) !== workId) {
    const err = new Error('跨作品章节读取被拒绝：章节不属于本次运行的作品');
    err.code = 'CROSS_WORK_CHAPTER';
    throw err;
  }
  // P0-2/P1-1：run.plan 能定位到本章时就把章计划交给装配器做大纲层收窄——**不再要求本章有 goal**。
  // 旧逻辑无 goal 章退回 240 章全量 outline（实测 ch3–10 goal 全空 → 大纲层被从尾部截断、模型看不到本章边界）；
  // 收窄后只给本章所属剧情线 + ±1 章，没有 goal 时 renderPlanScopedOutline 回落到章摘要。
  const planChapters = Array.isArray(run.plan?.chapters) ? run.plan.chapters : [];
  const planEntry = planChapters.find((c) => Number(c?.chapter_id) === Number(chapterId)) || null;
  const chapterPlan = planEntry
    ? {
      chapters: planChapters,
      // currentIndex 由 buildNovelContext 按 chapterId 反查（这里只传章号口径的 plan 条目）。
      currentPlotlineId: Number(planEntry?.plotline_id) || null,
    }
    : null;
  let stageInfo = null;
  if (chapterPlan && Number(planEntry?.plotline_id) > 0) {
    const line = prepare('SELECT id, title, summary FROM plotlines WHERE id = ? AND work_id = ?').get(Number(planEntry.plotline_id), workId);
    const stageChapters = planChapters.filter(c => Number(c?.plotline_id) === Number(planEntry.plotline_id));
    if (line && stageChapters.length) {
      stageInfo = {
        id: Number(line.id), title: String(line.title || ''),
        from: Math.min(...stageChapters.map(c => Number(c.index) || 0).filter(Boolean)),
        to: Math.max(...stageChapters.map(c => Number(c.index) || 0).filter(Boolean)),
        goal: String(line.summary || '').trim(),
        strict: true,
        diagnostic: 'ok',
      };
    }
  }
  const built = await buildNovelContext(workId, Number(chapterId), 'full', {
    requestId: `ocb:${run.run_id}:${chapterId}`.slice(0, 120),
    toolsAvailable: run.channel === 'harness',
    // 引擎在 blueprint/prose/repair 三个 prompt 顶部各放一份必达区块并逐条校验送达；
    // 宿主再造一个 mandatory 层就是同一份硬约束被发两遍（挤占 12,000 字预算）。
    omitMandatoryLayer: true,
    ...(chapterPlan ? { chapterPlan } : {}),
  });
  if (!built || !String(built.assembled || '').trim()) {
    const err = new Error('上下文装配失败：装配器没有返回 assembled');
    err.code = 'CONTEXT_EMPTY';
    throw err;
  }
  const work = prepare('SELECT * FROM works WHERE id = ?').get(workId);
  const targetWords = Number(chapter.target_words) > 0
    ? Number(chapter.target_words)
    : (Number(work && work.default_chapter_words) || 2000);
  const manifest = Array.isArray(built.context_manifest) ? built.context_manifest : [];
  const sources = [];
  for (const layer of manifest) {
    // assembler 输出的是 sourceId（单数，数组）；旧代码读 layer.sourceIds → CONTEXT 明细的 sources 恒空。
    const layerSources = Array.isArray(layer.sourceId) ? layer.sourceId
      : (Array.isArray(layer.sourceIds) ? layer.sourceIds : []);
    for (const id of layerSources) {
      if (id !== null && id !== undefined && sources.length < 200) sources.push(String(id));
    }
  }
  // 逐层来源/截断审计（与 manifest 同源）：回答"哪层哪条进了上下文、哪层被截"。
  const layerSourcesAudit = manifest.map((m) => {
    const ids = Array.isArray(m.sourceId) ? m.sourceId : (Array.isArray(m.sourceIds) ? m.sourceIds : []);
    return {
      id: m.id,
      sourceIds: ids.map((x) => (x === null || x === undefined ? null : String(x))),
      bodyLength: Number.isFinite(Number(m.bodyLength)) ? Number(m.bodyLength) : null,
      emitted: Number.isFinite(Number(m.emitted)) ? Number(m.emitted) : null,
      dropped: Number.isFinite(Number(m.dropped)) ? Number(m.dropped) : null,
      truncated: m.truncated === true || m.shrunk === true,
    };
  });
  // ── 必达约束（anti-drift P1）──
  // 来源只取**权威状态**：本章生效契约 + 置顶世界观条目。它们是"作者定了就必须遵守"的东西，
  // 而不是召回/摘要出来的候选内容。装配到此为止；是否真的送达由引擎在最终 prompt 上逐条校验。
  //
  // ⚠ 契约状态：`readContract` 取的是 version 最大的一行，**不看 status**。
  // `saveContract` 会把旧版置为 `superseded`，但调用方也可能显式存成别的状态；
  // 只有 `active` 才允许被当作硬约束——把已失效的契约当必达，会让作者改了契约之后
  // 反而被旧条目卡住，且理由（"按旧契约"）在界面上看不出来。
  let mandatoryInfo = { items: [], oversized: [], empty_items: [], overflow: false, contract_hash: '', contract_version: 0, contract_status: 'none' };
  try {
    const contractRow = StoryState.readContract(Number(chapterId));
    const contractStatus = contractRow ? String(contractRow.status || 'active') : 'none';
    const contractActive = contractStatus === 'active';
    // ⚠ 契约 JSON 损坏时 `readContract` 会 safeParse 成 `{}`（status 仍是 active）——
    // "解析失败"和"契约本来就是空"在数据层长得一模一样，但前者是 **fail-open**：
    // 会得到 0 条必达约束且完全没有错误。所以这里按原始文本自己再判一次，
    // 损坏就把它变成 `error`，由引擎在 CONTEXT 停下（历史教训：读不出来 ≠ 里面没有）。
    // 与手工路径共用同一个"原始 JSON 是否损坏"判据（contractJsonCorruptOf），
    // 避免 OCB fail-closed、手工路径却把坏契约折成 0 条的两套语义。
    const contractCorrupt = contractJsonCorruptOf(contractRow);
    if (contractCorrupt) {
      // 用 error 字段交给引擎阻断；这里**不**继续按"零契约"走，也不提前 return，
      // 让函数只有"返回值那一个出口"（否则 error/正常两条路径容易分叉）。
      mandatoryInfo = {
        items: [], oversized: [], empty_items: [], overflow: false,
        error: `CONTRACT_JSON_CORRUPT:${contractCorrupt}`,
        contract_hash: '', contract_version: 0, contract_status: 'corrupt',
      };
      log({
        level: 'error', layer: 'ai', kind: 'contract_json_corrupt',
        message: `本章契约 JSON 无法解析（work ${workId} chapter ${chapterId}）：按"读不出来"处理，不当作"没有契约"`,
        context: { contract_id: Number(contractRow.id), error: contractCorrupt.slice(0, 200) },
      });
    } else {
      let normalized = null;
      if (contractActive) {
        const n = StoryState.normalizeContract(contractRow);
        normalized = n.contract;
      }
      // 置顶条目**不在这里截断**：数量上限由 buildMandatoryItems 判定并回报 dropped ids，
      // 让引擎能在调用前停下。早先的 `LIMIT 40` 会让第 41 条起静默消失，与"超限必须点名叫停"相反。
      const pinned = prepare(`
        SELECT id, title, content FROM world_entries
        WHERE work_id = ? AND is_pinned = 1
        ORDER BY position ASC, id ASC
      `).all(workId);
      const builtMandatory = buildMandatoryItems({
        contract: normalized,
        contractHash: contractActive ? String(contractRow.contract_hash || '') : '',
        worldEntries: pinned,
        chapterId: Number(chapterId),
      });
      mandatoryInfo = {
        items: builtMandatory.items,
        oversized: builtMandatory.oversized,
        // 没有文字的契约条目（只给了 entity_id/event_id）：引擎据此阻断，而不是当它不存在。
        empty_items: builtMandatory.empty_items || [],
        overflow: builtMandatory.overflow || false,
        dropped_by_count: builtMandatory.dropped_by_count || [],
        contract_hash: contractActive ? String(contractRow.contract_hash || '') : '',
        contract_version: contractActive ? Number(contractRow.version) || 0 : 0,
        // 审计要能回答"这一章为什么没有契约条目"：none=没有契约，superseded/其它=有但未生效。
        contract_status: contractStatus,
      };
    }
  } catch (e) {
    // 读契约本身抛错（表缺失/连接异常）：同样是"不知道有哪些约束"，交给引擎阻断；
    // 只记一条 error 日志便于归因，不在这里决定"是否继续"。
    log({ level: 'error', layer: 'ai', kind: 'mandatory_build_failed', message: `必达条目构建失败（work ${workId} chapter ${chapterId}）：${e.message}` });
    mandatoryInfo = { items: [], oversized: [], empty_items: [], overflow: false, error: String(e.message || e), contract_status: 'error' };
  }
  const storyStateDiag = ocbStoryStateDiagnosisOf({ run, workId, chapterId });
  let assembledText = String(built.assembled || '')
  // 阶段模式的叙事块也可能列出“可触达支线”。这些内容适合作者的全书视图，
  // 不能随蓝图一并送入当前章，否则会把后续剧情线的摘要提前泄露给模型。
  const sanitizeFuturePlotlineText = (value) => {
    if (typeof value === 'string') {
      let out = value
      if (stageInfo?.id) {
        for (const row of prepare("SELECT summary FROM plotlines WHERE work_id = ? AND id <> ? AND TRIM(summary) <> ''").all(workId, stageInfo.id)) {
          const summary = String(row.summary || '').trim()
          if (summary) out = out.split(summary).join('')
        }
      }
      return out
    }
    if (Array.isArray(value)) return value.map(sanitizeFuturePlotlineText)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeFuturePlotlineText(item)]))
    }
    return value
  }
  if (stageInfo?.id) {
    // 阶段模式只把当前剧情线摘要送进蓝图上下文。整本大纲仍可供作者查看，
    // 但未来阶段摘要不能进入本章模型提示，否则会把后文事实提前泄露。
    const otherSummaries = prepare("SELECT summary FROM plotlines WHERE work_id = ? AND id <> ? AND TRIM(summary) <> ''").all(workId, stageInfo.id)
    for (const row of otherSummaries) {
      const summary = String(row.summary || '').trim()
      if (summary) {
        const escaped = summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        assembledText = assembledText.replace(new RegExp(escaped + '[^\n]*', 'g'), '')
      }
    }
  }
  const stageText = stageInfo?.goal
    ? `\n\n【当前阶段：${stageInfo.title || '剧情线'} · 第 ${stageInfo.from}–${stageInfo.to}章】\n${stageInfo.goal}`
    : ''
  const workCore = (() => {
    try {
      const raw = JSON.parse(String(prepare('SELECT outline_json FROM works WHERE id = ?').get(workId)?.outline_json || '{}'))
      const parts = [raw.concept, raw.theme, raw.premise].map(x => String(x || '').trim()).filter(Boolean)
      return parts.length ? `\n\n【作品核心】\n${parts.join('\n')}` : ''
    } catch { return '' }
  })()
  const memoryText = (() => {
    const memory = String(getStoryMemory(workId) || '').trim()
    return memory ? `\n\n【长期记忆】\n${memory}` : ''
  })()
  return {
    text: assembledText + workCore + memoryText + stageText,
    context_id: String(built.context_id || ''),
    manifest: manifest.map((m) => {
      const bodyLength = Number.isFinite(Number(m.bodyLength))
        ? Number(m.bodyLength)
        : (m.original_chars ?? m.originalChars ?? null);
      const emitted = Number.isFinite(Number(m.emitted))
        ? Number(m.emitted)
        : (m.adopted_chars ?? m.adoptedChars ?? null);
      const dropped = Number.isFinite(Number(m.dropped))
        ? Number(m.dropped)
        : (Number.isFinite(Number(m.trimmed_chars)) ? Number(m.trimmed_chars)
          : (Number.isFinite(Number(bodyLength)) && Number.isFinite(Number(emitted)) ? Math.max(0, Number(bodyLength) - Number(emitted)) : 0));
      const truncated = m.truncated === true || m.shrunk === true || Number(dropped) > 0;
      const sourceId = Array.isArray(m.sourceId) ? m.sourceId : (Array.isArray(m.sourceIds) ? m.sourceIds : []);
      return {
        id: m.id,
        // 兼容旧字段名（既有消费方按 original_chars/adopted_chars/trimmed_chars 读）
        original_chars: bodyLength,
        adopted_chars: emitted,
        trimmed_chars: dropped,
        // assembler 真实字段名：让 ocb_steps.CONTEXT 能回答"哪层哪条进了上下文、哪层被截"
        bodyLength, emitted, dropped, truncated,
        trimmed: truncated,
        shrunk: m.shrunk === true,
        sourceId,
        sourceIds: sourceId,
        retrieval: m.retrieval || null,
      };
    }),
    integrity: built.context_integrity || null,
    envelope: built.context_envelope || null,
    sources,
    layer_sources: layerSourcesAudit,
    warnings: storyStateDiag.warnings,
    story_state_status: storyStateDiag.story_state_status,
    mandatory: mandatoryInfo,
    target_words: targetWords,
    ...(stageInfo ? { stage_info: stageInfo } : {}),
    volume_id: chapter.volume_id === null ? null : Number(chapter.volume_id),
    // 2026-12-19（契约 §3/§8）：题材契约 / 叙事块 / 作者反馈（G3 引擎在提示词里显式使用）。
    // 与 buildNovelContext 同源；叙事模块不可用时 narrative_blocks 仍含 genre 块、其余为空串。
    genre_contract: built.genre_contract || null,
    narrative_blocks: sanitizeFuturePlotlineText(built.narrative_blocks || emptyNarrativeBlocks(built.genre_contract?.block || '')),
    canon_feedback: sanitizeFuturePlotlineText(Array.isArray(built.canon_feedback) ? built.canon_feedback : []),
  };
}

function ocbAutopilotScanRedlines({ run, text }) {
  const rows = listRedlines(Number(run.work_id) || null);
  const hits = scanAgainstRedlines(rows, String(text || ''));
  return { enabled: rows.length > 0, total: hits.reduce((sum, h) => sum + (Number(h.count) || 0), 0), hits };
}

/** 连续性预检：与 /api/novel/continuity_guard 同一份确定性实现与同一份作者阈值/豁免。 */
function ocbAutopilotContinuityCheck({ run, chapterId, text }) {
  try {
    const workId = Number(run.work_id) || 0;
    const computed = computeContinuityGuard(CONTINUITY_GUARD_DEPS, {
      workId,
      chapterId: Number(chapterId),
      text: String(text || ''),
      thresholds: getContinuityThresholds(workId),
      exemptions: Object.keys(getContinuityExemptions(workId)),
    });
    if (!computed || computed.ok === false) {
      // 守卫不可用时**不能**返回 ok:true：旧实现把"算不出来"报成"通过"，
      // 引擎据此照样提交，于是关键检查缺失时章节仍然进了正典。
      // 现在给三态里的 unknown + 完整原因，由引擎停在安全检查点（保留草稿、不提交）。
      return {
        status: 'unknown', ok: false, findings: [], checked: [],
        skipped_reason: String(computed?.reason || 'INPUT_UNAVAILABLE'),
      };
    }
    const findings = (computed.result.findings || []).map((f) => ({
      code: String(f.category || f.code || 'continuity'),
      severity: String(f.severity || 'warning'),
      message: String(f.message || f.detail || f.note || f.category || ''),
      chapter: f.chapter ?? null,
      // 引擎据此把连续性告警（如 chapter_length_over 的 upper 上限）纳入长度验收；
      // 丢掉 evidence 等于让修复端看不到真实上限，只能盲改。
      evidence: f.evidence || null,
    }));
    const critical = findings.filter((f) => f.severity === 'critical').length;
    const checked = computed.result.checked || [];
    return {
      status: critical === 0 ? 'pass' : 'fail',
      ok: critical === 0,
      findings, checked,
      summary: computed.result.summary || null,
      // 真实跑过的检查项必须如实列出：旧 ok:true 无法证明"检查真的做了"。
      required_checks: ['continuity'],
    };
  } catch (e) {
    // 预检本身抛异常同样不是"通过"。
    return {
      status: 'unknown', ok: false, findings: [], checked: [],
      skipped_reason: `CONTINUITY_GUARD_ERROR:${e.message}`,
    };
  }
}

function ocbAutopilotChapterMeta({ run, chapterId }) {
  const chapter = prepare('SELECT id, work_id, title, content, blueprint_json, target_words, position FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!chapter || Number(chapter.work_id) !== Number(run.work_id)) {
    const err = new Error('章节不存在或不属于本次运行的作品');
    err.code = 'CROSS_WORK_CHAPTER';
    throw err;
  }
  return {
    chapter_id: Number(chapter.id),
    title: chapter.title,
    has_content: String(chapter.content || '').trim() !== '',
    blueprint_json: chapter.blueprint_json || '',
    target_words: Number(chapter.target_words) || 0,
    // 提交时的 CAS 依据：运行开始时看到的正文指纹（空正文 = sha256('')）。
    content_sha256: OcbCore.sha256(String(chapter.content || '')),
    position: Number(chapter.position) || 0,
  };
}

function ocbAutopilotSaveDraft({ run, chapterId, text }) {
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!chapter || Number(chapter.work_id) !== Number(run.work_id)) {
    const err = new Error('跨作品草稿写入被拒绝');
    err.code = 'CROSS_WORK_CHAPTER';
    throw err;
  }
  const version = saveChapterVersion(Number(chapterId), chapter.title, '', String(text || ''), 'draft');
  // NS-038：随草稿返回生成时的源正文指纹，供引擎把基线与草稿一起持久化（恢复时 CAS 用原基线）。
  return {
    draft_id: Number(version.id) || null,
    source_content_sha256: OcbCore.sha256(String(chapter.content || '')),
  };
}

function ocbAutopilotReadDraft({ draftId }) {
  const row = prepare('SELECT * FROM chapter_save_versions WHERE id = ?').get(Number(draftId));
  if (!row) return null;
  // 保留段落边界（htmlToPlain 而非 plainText）：恢复后要重新过同一套段落/篇幅门禁。
  return { text: htmlToPlain(row.content || '') };
}

function ocbAutopilotSaveBlueprint({ run, chapterId, blueprint, targetWords }) {
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!chapter || Number(chapter.work_id) !== Number(run.work_id)) {
    const err = new Error('跨作品蓝图写入被拒绝');
    err.code = 'CROSS_WORK_CHAPTER';
    throw err;
  }
  saveChapterBlueprint(Number(chapterId), Number(run.work_id), blueprint, Number(targetWords) || 0);
  return { ok: true };
}

/**
 * 章提交（anti-drift P0-3）：正文、获授权状态、章节游标、提交回执**同一事务**落地。
 *
 * 为什么必须一起：旧顺序是「settle 提案（事务 A）→ 提交正文（事务 B）」。两个事务之间崩溃，
 * 正典里已经有"某件事发生了"，正文却停在旧稿；下一章按正典继续写，于是从这一章开始漂移。
 * 现在由 `commit.mjs` 编排、本函数提供**同步**适配器（同一个 db 连接、同一个 withTx）：
 *   · 回执先查后写：同 key 同内容 → 回放；同 key 不同内容 → 明确冲突；
 *   · 事务内重读正文做 CAS：作者并发编辑会让本次提交失败，而不是被覆盖；
 *   · 提案守卫拒绝 / 应用数与授权数不一致 / 游标推进 0 行 → 整个事务回滚，正文也不会写。
 */
function ocbAutopilotCommitChapter({
  run, chapterId, chapterNumber, text, gates,
  expected_content_sha256, consent_hash, context_id, context_sha256, contract_revision,
  proposals, draft_id, expected_cursor, canon_change_set_id, canonChangeSetId,
  fact_ledger,
}) {
  const chapter = prepare('SELECT * FROM chapters WHERE id = ?').get(Number(chapterId));
  if (!chapter || Number(chapter.work_id) !== Number(run.work_id)) {
    const err = new Error('跨作品章节提交被拒绝');
    err.code = 'CROSS_WORK_CHAPTER';
    throw err;
  }
  const plain = String(text || '');
  const html = contentToEditorHtml(plain);
  if (!html.trim()) {
    const err = new Error('拒绝提交空正文');
    err.code = 'EMPTY_COMMIT';
    throw err;
  }
  const storedSha = OcbCore.sha256(html);
  const textSha = OcbCore.sha256(plain);
  const key = `${run.run_id}:chapter:${Number(chapterId)}`;
  // 可选的设定变更集（契约 §8）：0/缺省 = 旧命令（不传该字段，commit.mjs 的 digest 逐字节不变）。
  const canonIdRaw = canon_change_set_id !== undefined && canon_change_set_id !== null && canon_change_set_id !== ''
    ? Number(canon_change_set_id) : Number(canonChangeSetId || 0);
  const canonId = Number.isSafeInteger(canonIdRaw) && canonIdRaw > 0 ? canonIdRaw : 0;
  const proposalRefs = (Array.isArray(proposals) ? proposals : [])
    .map((p) => ({ type: p.type === 'memory' ? 'memory' : 'event', id: Number(p.id) }))
    .filter((p) => p.id > 0);
  const command = {
    key,
    run_id: String(run.run_id),
    work_id: Number(run.work_id),
    chapter_id: Number(chapterId),
    chapter_number: Number(chapterNumber) || 0,
    text: plain,
    text_sha256: textSha,
    stored_html_sha256: storedSha,
    html,
    context_id: String(context_id || ''),
    context_sha256: String(context_sha256 || ''),
    contract_revision: String(contract_revision || ''),
    consent_hash: String(consent_hash || run.consent_hash || ''),
    request_sha256: OcbCore.sha256(stableStringify({
      stage: 'COMMIT', chapter_id: Number(chapterId), text_sha256: textSha, context_id: String(context_id || ''),
    })),
    expected: { content_sha256: String(expected_content_sha256 || '') },
    // 游标 CAS 的期望旧值：由引擎在**章节开始时**读取 run.chapters_done 传入。
    // 没有它就不推进（见 advanceCursor），避免写出无人校验的进度。
    expected_cursor: Number(expected_cursor),
    gates: gates || null,
    proposals: proposalRefs,
    draft_id: Number(draft_id) || 0,
    // 只有非空才写入命令：旧命令（没有设定变更集）的 canonical/digest 逐字节不变。
    ...(canonId > 0 ? { canon_change_set_id: canonId } : {}),
    // Phase 2（P0-1）：事实账本随正文提交命令传入（仅存在时；缺省=旧命令，digest/回执不变）。
    ...(fact_ledger ? { fact_ledger } : {}),
  };
  // 授权以**已持久化的本次运行 consent** 为准，不采信调用方传进来的布尔值。
  const persistedRun = ocbAutopilotStore.getRun(run.run_id) || run;
  const allowEvents = persistedRun?.consent?.flags?.auto_commit_events === true;
  const allowMemory = persistedRun?.consent?.flags?.auto_commit_memory === true;
  const deps = {
    withTx: (fn) => withTx(fn),
    loadReceipt: (k) => ocbAutopilotStore.loadCommitReceipt(k),
    saveReceipt: (receipt) => { ocbAutopilotStore.saveCommitReceipt(receipt); return 1; },
    readChapterHead: (c) => {
      const row = prepare('SELECT content FROM chapters WHERE id = ?').get(Number(c.chapter_id));
      return { exists: !!row, content_sha256: OcbCore.sha256(String(row?.content || '')) };
    },
    // 服务端复核门禁：不信任 payload 的 PASS，核对"检查的是不是这份正文 + 必需项是否真跑过"。
    //
    // 为什么必须在这里再算一遍：`gates` 是引擎/客户端传进来的**普通对象**，任何人都能构造
    // `{status:'pass'}`。如果直接采信，就等于把"是否允许写正典"的权限交给了调用方。
    // 这里用三类硬证据复核：
    //   · 正文哈希：门禁绑定的是不是**将要提交的这份**正文（防止"检查 A、提交 B"）；
    //   · 必需检查齐备：四项都要在 `required_checks` 里（防止只跑一项就声称全绿）；
    //   · 归一后状态为 pass：`ok:true` 这种旧形状不算（normalizeLegacyGate 在严格判据里）。
    // 连续性与"风格例外"另有更细的判据，放在下面两段——它们属于业务语义，不是结构判据。
    validateGates: (c) => {
      const g = c.gates || {};
      const base = assertCommitGate({
        text: c.text,
        textSha256: c.text_sha256,
        gate: g,
        requiredChecks: ['redlines', 'continuity', 'quality', 'context'],
      });
      if (!base.ok) return false;
      // 红线扫描必须真的跑过：`total` 不是数字说明引擎没接线/没给结果（旧写法会伪造 0 并记 DONE）。
      // 红线命中本身是警告级，不在这里判"通过与否"，但没有扫描结果就不允许提交。
      if (!Number.isFinite(Number(g.redlines && g.redlines.total))) return false;
      // 上下文必须对得上：提交用的 context_id 要和命令里的同一个，防止"装配了 A、提交时声称 B"。
      if (String(g.context && g.context.context_id || '') !== String(c.context_id || '')) return false;
      const continuity = g.continuity || {};
      // 连续性门禁必须是**显式 pass**：unknown（守卫没跑起来）与 fail（有证据的冲突）
      // 都不允许提交。这条与引擎侧校验同源，服务端不依赖引擎"已经拦过"。
      if (continuity.status !== 'pass') return false;
      const quality = g.quality || {};
      if (quality.ok !== true) {
        // 仅"只剩风格类问题"的带标记提交可以过；correctness 类必须继续阻塞。
        // 判据（全部逐项）在 ai/quality/strict-report.mjs 的 styleExceptionCovers 里：
        // ① 例外标记存在；② 阻断项全部带 tier:'style'；③ 例外码集合与当前问题**双向相等**。
        if (g.quality_exception !== 'style_only') return false;
        if (!styleExceptionCovers({ issues: quality.issues, declaredCodes: g.style_exception_codes })) return false;
      }
      return true;
    },
    authorizeProposals: (c) => {
      const allowed = c.proposals.filter((p) => (p.type === 'event' ? allowEvents : allowMemory));
      // 请求里有未获授权的提案 → 不得先提交正文（状态必须与正文一起入账或一起留 pending）。
      return { allowed, pending_required: c.proposals.length - allowed.length };
    },
    writeChapter: (c) => {
      const block = checkEmptyOverwrite(chapter.content, c.html, { confirmEmpty: false });
      if (block) {
        const err = new Error(block.message);
        err.status = block.status;
        err.code = block.code;
        throw err;
      }
      const version = saveChapterVersion(Number(c.chapter_id), chapter.title, chapter.summary, chapter.content);
      prepare('UPDATE chapters SET content = ?, updated_at = ? WHERE id = ?').run(c.html, now(), Number(c.chapter_id));
      afterTemporalContentSave(Number(c.work_id), Number(c.chapter_id), c.html, 'one_click_book');
      // 草稿标记只标**本次被提交的那一份**（若引擎没给 draft_id，才退回"最新未应用"）。
      // 只标最新会让更早的修复稿永远挂在"有未应用的生成稿"；标错别人的稿则更糟。
      const committedDraftId = Number(c.draft_id) || 0;
      markDraftsApplied(Number(c.chapter_id), committedDraftId ? [committedDraftId] : null, { mode: 'up-to' });
      touchWork(Number(c.work_id));
      // 投影 outbox 与正文同事务入队：索引/同步失败不回滚已提交正文，但也不会丢投影。
      enqueueProjectionInTx(Number(c.work_id), {
        chapterId: Number(c.chapter_id), kind: 'ov_work_sync',
        payload: { run_id: c.run_id, chapter_id: Number(c.chapter_id), text_sha256: c.text_sha256 },
        dedupKey: `ocb-commit:${c.key}`,
      });
      // ⚠ 哈希必须回读**数据库里实际存下来的**内容再算。
      // 直接对 c.html 求哈希等于自己跟自己比：commit.mjs 的 `STORED_HASH_MISMATCH` 永远不会触发，
      // "实际保存的 HTML 与审核时一致"也就没有证据（触发器/规范化/并发写入都会让两者不同）。
      const stored = prepare('SELECT content FROM chapters WHERE id = ?').get(Number(c.chapter_id));
      return {
        version_id: Number(version && version.id) || 0,
        stored_html_sha256: OcbCore.sha256(String(stored && stored.content || '')),
      };
    },
    applyProposals: (c, allowed) => {
      if (!allowed.length) return { applied: 0, rejected: 0, selected: 0, guard_failed: [] };
      const result = settleProposalsInTx(Number(c.work_id), { refs: allowed, action: 'apply' });
      // settle 的 applied 是分事件/记忆的对象；比较时求和，不把对象当数字。
      const appliedCount = (Number(result?.applied?.events) || 0) + (Number(result?.applied?.memories) || 0);
      const rejectedCount = (Number(result?.rejected?.events) || 0) + (Number(result?.rejected?.memories) || 0);
      return {
        applied: appliedCount, rejected: rejectedCount, selected: Number(result?.selected) || 0,
        guard_failed: Array.isArray(result?.guard_failed) ? result.guard_failed : [],
        pending: Number(result?.pending) || 0,
      };
    },
    // 设定变更集随正文/提案同事务应用（2026-12-19，契约 §8）：commit.mjs 在 withTx 内调用。
    // 失败抛错（CanonError）→ commit.mjs 的 withTx 回滚整章提交（正文/版本/提案/游标都不落）。
    applyCanonChangeSet: (c, canonIdArg) => {
      const id = Number(canonIdArg || c.canon_change_set_id) || 0;
      if (!id) {
        const err = new Error('提交命令缺少 canon_change_set_id');
        err.code = 'CANON_CHANGE_SET_ID_MISSING';
        throw err;
      }
      const applied = applyCanonChangeSetTxWithIso(id, {
        workId: Number(c.work_id), chapterId: Number(c.chapter_id),
      });
      return {
        ok: true,
        change_set_id: id,
        change_set: applied.change_set || null,
        applied: applied.applied || [],
        skipped: applied.skipped || [],
        idempotent: applied.idempotent === true,
        revision: Number(applied.change_set?.revision) || 0,
        status: applied.change_set?.status || 'applied',
      };
    },
    // Phase 2（P0-1）：事实账本随正文同事务落库（M3 的 replaceLedgerEntries 在 db.isTransaction===true 时直接执行）。
    // 失败抛错（FactLedgerError / SQLite）→ commit.mjs 的 withTx 回滚整章提交（正文/提案/canon/游标都不落）。
    // 只写 ocb_fact_ledger：不碰 story_prop_states / story_facts / 时态 binding（绝不自动确认）。
    applyFactLedger: (c) => {
      const entries = Array.isArray(c.fact_ledger && c.fact_ledger.entries) ? c.fact_ledger.entries : [];
      const r = replaceLedgerEntries(db, { workId: Number(c.work_id), runId: String(c.run_id), entries });
      return { ok: true, count: Number.isFinite(Number(r && r.inserted)) ? Number(r.inserted) : entries.length };
    },
    advanceCursor: (c) => {
      // 章节游标 = `ocb_runs.chapters_done`（**已提交章数**，不是计划章序：跳过的章不增加它）。
      // 必须按旧值做 CAS 再 +1：
      //   · 用 `chapters_done = 期望旧值` 作为条件 → 0 行说明游标已被别处推进，本次提交作废；
      //   · 只 +1，而不是 `MAX(chapters_done, chapter_number)`——后者在"前面几章按授权跳过"时
      //     会把游标一次性顶到章序（例如跳过 2 章后提交第 3 章 → 3），进度百分比与剩余量全错。
      const expected = Number(c.expected_cursor);
      if (!Number.isSafeInteger(expected) || expected < 0) {
        // 没有期望值就不做"假装 CAS"的推进：宁可让提交失败，也不写一个无人校验的游标。
        const err = new Error('提交命令缺少 expected_cursor：拒绝无 CAS 的游标推进');
        err.code = 'CURSOR_EXPECTED_MISSING';
        throw err;
      }
      const info = prepare(`
        UPDATE ocb_runs
        SET chapters_done = chapters_done + 1, current_chapter_id = ?, updated_at = ?
        WHERE run_id = ? AND chapters_done = ? AND status NOT IN ('CANCELLED','FAILED','COMPLETED')
      `).run(Number(c.chapter_id), now(), String(c.run_id), expected);
      return Number(info.changes) || 0;
    },
    // P1-1：状态层告警快照随回执留痕（commit.mjs 的可选同步适配器；未开启/正常时不写该字段）。
    storyStateNotice: () => {
      try {
        const diag = StoryState.Temporal.storyStateDiagnosis({ workId: Number(run.work_id) || 0, chapterId: Number(chapterId) || null });
        if (!diag || !diag.enabled || diag.status === 'ok' || diag.status === 'disabled') return null;
        return {
          status: diag.status,
          summary: diag.summary || '',
          warnings: Array.isArray(diag.warnings) ? diag.warnings.slice(0, 4) : [],
          analysis_failed: Number(diag.analysis_failed) || 0,
          pending_bindings: Number(diag.facts?.pending_bindings) || 0,
          valid_bindings: Number(diag.facts?.valid_bindings) || 0,
          trusted: diag.trusted === true,
        };
      } catch (e) {
        return { status: 'unknown', summary: `状态层诊断失败：${String((e && e.message) || e)}`, warnings: [] };
      }
    },
    afterCommit: () => {
      notifyChange('chapters', { workId: Number(run.work_id), id: Number(chapterId) });
    },
  };
  const result = commitChapterAtomically(command, deps);
  // 提交后的旁路（压缩 / 通知重试）不属于事务：失败只记录，不回滚已提交正文。
  try { maybeAutoCompressMemory(Number(run.work_id)); } catch (_) { /* 压缩是旁路，不阻断提交 */ }
  if (canonId > 0) {
    try {
      const committedSet = canonStore.getChangeSet(canonId);
      if (committedSet) notifyCanonTargets(Number(run.work_id), committedSet);
    } catch (_) { /* 同步是旁路 */ }
  }
  // Phase 2（P0-1）：事实账本摘要（回执 detail.fact_ledger；缺省/未传时为 null）。
  const factLedgerSummary = result.fact_ledger || result.receipt?.detail?.fact_ledger || null;
  // 账本有 pending_author 条目时在运行账本留可见告警（不阻断、不自动确认；同章只记一次）：
  // 运行页/完成页/导出清单由 M4 在 service.mjs 透传（见 handoff 请求）。
  if (factLedgerSummary && Number(factLedgerSummary.pending) > 0) {
    try {
      const decisions = ocbAutopilotStore.listDecisions(String(run.run_id)) || [];
      const exists = decisions.some((d) => d.decision === 'FACT_LEDGER_PENDING_AUTHOR' && Number(d.chapter_id) === Number(chapterId));
      if (!exists) {
        ocbAutopilotStore.addDecision({
          runId: String(run.run_id), chapterId: Number(chapterId) || null,
          decision: 'FACT_LEDGER_PENDING_AUTHOR',
          reason: `事实账本有 ${Number(factLedgerSummary.pending)} 条待作者确认（pending_author；不阻断、不自动确认）`,
          automationScope: 'one_run', evidenceRefs: [`chapter:${Number(chapterId) || 0}`],
        });
      }
    } catch (_) { /* 告警留痕失败不阻断提交 */ }
  }
  return {
    sha256: textSha,
    stored_sha256: storedSha,
    version_id: Number(result.receipt?.detail?.version_id) || null,
    replayed: !!result.replayed,
    notification: result.notification,
    receipt: result.receipt,
    gates: { quality_ok: gates?.quality?.ok === true, continuity_status: gates?.continuity?.status || '' },
    // P1-1：状态层告警快照（回执 detail.story_state；未开启/正常时为 null）。
    story_state: result.story_state || result.receipt?.detail?.story_state || null,
    // Phase 2（P0-1）：事实账本摘要（entries/effective/pending/conflicts/applied；未传账本时为 null）。
    fact_ledger: factLedgerSummary,
    // 契约 §8：返回本次随正文应用的设定变更集 id（没有则为 null）。
    canon_change_set_id: canonId > 0 ? canonId : null,
    ...(canonId > 0 ? { canon: result.canon || null } : {}),
  };
}

/**
 * 事件提案落 pending（自动提交只在 run-scoped 授权下、走既有 settleProposals）。
 *
 * 不静默裁剪：旧写法 `.slice(0, 8)` 会把超限事件无声丢掉（引擎放宽到 10–20 条后尤其致命：
 * 第 517–520 章每章恰好 8 条即与此吻合），summary/note 也被静默截断。现在超限/空字段一律抛错，
 * 由引擎做一轮有界合并纠正或停下暴露协议漂移——绝不裁剪。
 */
function ocbAutopilotProposeEvents({ run, chapterId, events, maxEvents }) {
  const list = Array.isArray(events) ? events : [];
  const cap = Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : STATE_PROPOSAL_MAX_EVENTS_CAP;
  if (list.length > cap) {
    const err = new Error(`状态提案事件 ${list.length} 条，超过上限 ${cap}：不做静默裁剪`);
    err.code = 'STATE_PROPOSAL_TOO_LARGE';
    err.detail = { reason: 'TOO_MANY_EVENTS', count: list.length, max: cap };
    throw err;
  }
  // 整批校验与写入同事务：第 N 条格式非法时，前 N-1 条已插入的 pending 提案必须一起回滚，
  // 否则引擎进入失败重抽后会留下这一批半截提案，与 R5-05 的过期待确认项同源。
  return withTx(() => {
    const refs = [];
    const allowedKinds = new Set(['event', 'foreshadow', 'relationship', 'state']);
    for (let index = 0; index < list.length; index += 1) {
      const e = list[index];
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        const err = new Error(`状态提案第 ${index + 1} 条不是对象`);
        err.code = 'STATE_PROPOSAL_INVALID';
        err.detail = { reason: 'EVENT_NOT_OBJECT', index };
        throw err;
      }
      const summary = String(e.summary || '').replace(/\s+/g, ' ').trim();
      if (!summary) {
        const err = new Error(`状态提案第 ${index + 1} 条缺少非空 summary`);
        err.code = 'STATE_PROPOSAL_INVALID';
        err.detail = { reason: 'EMPTY_SUMMARY', index };
        throw err;
      }
      if (summary.length > STATE_PROPOSAL_MAX_SUMMARY_CHARS) {
        const err = new Error(`状态提案第 ${index + 1} 条 summary ${summary.length} 字，超过上限 ${STATE_PROPOSAL_MAX_SUMMARY_CHARS}：不做静默裁剪`);
        err.code = 'STATE_PROPOSAL_TOO_LARGE';
        err.detail = { reason: 'SUMMARY_TOO_LONG', index, chars: summary.length, max: STATE_PROPOSAL_MAX_SUMMARY_CHARS };
        throw err;
      }
      // note 归一化口径与 summary 一致（折叠空白 + trim），长度按归一化后的值判断并抛错。
      const note = (typeof e.note === 'string' ? e.note : String(e.note ?? '')).replace(/\s+/g, ' ').trim();
      if (note.length > STATE_PROPOSAL_MAX_NOTE_CHARS) {
        const err = new Error(`状态提案第 ${index + 1} 条 note ${note.length} 字，超过上限 ${STATE_PROPOSAL_MAX_NOTE_CHARS}：不做静默裁剪`);
        err.code = 'STATE_PROPOSAL_TOO_LARGE';
        err.detail = { reason: 'NOTE_TOO_LONG', index, chars: note.length, max: STATE_PROPOSAL_MAX_NOTE_CHARS };
        throw err;
      }
      const kind = allowedKinds.has(e.kind) ? e.kind : 'event';
      const dedup = `ocb:${run.run_id}:${chapterId}:${OcbCore.sha256(`${kind}:${summary}`).slice(0, 16)}`;
      // 崩溃恢复/重试可能回到同一阶段：同 dedup_key 的**待确认**提案已存在就不再插一条。
      // R5-05：必须带 status='pending' —— 上次失败被 reject 的旧行不能被复用来当本轮 refs
      // （否则重抽同摘要事件会拿到已拒绝行：作者看不到、commit 却会引用它，审计自相矛盾）。
      const existing = prepare("SELECT id FROM story_event_proposals WHERE work_id = ? AND dedup_key = ? AND status = 'pending' LIMIT 1")
        .get(Number(run.work_id), dedup);
      if (existing) { refs.push({ type: 'event', id: Number(existing.id) }); continue; }
      const created = addEventProposal(Number(run.work_id), {
        chapterId: Number(chapterId), kind, summary,
        payload: { source: 'one_click_book', run_id: run.run_id, note },
        foreshadowStatus: e.foreshadow_status || (kind === 'foreshadow' ? 'open' : ''),
        dedupKey: dedup,
        note: `one-click-book run ${run.run_id}`,
      });
      if (created && created.proposal_id) refs.push({ type: 'event', id: created.proposal_id });
    }
    return refs;
  });
}

/**
 * 单章记忆提案：**只产生增量（delta）**，不产生"替换全书摘要"的 summary。
 *
 * 旧实现把这一章的摘要传成 `summary`；settle 时 `saveStoryMemory(workId, summary)` 直接覆盖长期记忆，
 * 于是第 30 章一入账，前 29 章的事实就从长期摘要里消失（正文没变，上下文却少了东西）。
 * 现在传 `delta`，由 `settleProposalsInTx` 走 `mergeMemoryDraft(现有摘要, delta)` 合并：
 * 新事实置顶、旧进展保留。全书压缩仍走既有 novel_memory_update / 自动压缩通道，不在这里做。
 */
function ocbAutopilotProposeMemory({ run, chapterId, delta, summary }) {
  // 兼容旧调用（summary=章节摘要）：语义仍然是增量，所以两者都只进 delta 列。
  // 不 slice(0, 4000)：超限就是协议放不下，抛错交给引擎有界纠正/阻断，绝不静默截掉记忆事实。
  const text = String(delta || summary || '').trim();
  if (!text) return null;
  if (text.length > STATE_PROPOSAL_MAX_MEMORY_CHARS) {
    const err = new Error(`状态记忆提案 ${text.length} 字，超过上限 ${STATE_PROPOSAL_MAX_MEMORY_CHARS}：不做静默裁剪`);
    err.code = 'STATE_PROPOSAL_TOO_LARGE';
    err.detail = { reason: 'MEMORY_TOO_LONG', chars: text.length, max: STATE_PROPOSAL_MAX_MEMORY_CHARS };
    throw err;
  }
  const note = `one-click-book run ${run.run_id} · chapter ${chapterId}`;
  // 同一次运行/同一章的恢复重跑不重复开记忆提案（note 是运行内稳定标识）。
  const existing = prepare('SELECT id FROM story_memory_proposals WHERE work_id = ? AND note = ? AND status = ? LIMIT 1')
    .get(Number(run.work_id), note, 'pending');
  if (existing) return { type: 'memory', id: Number(existing.id) };
  const created = addMemoryProposal(Number(run.work_id), {
    summary: '', delta: text,
    note,
  });
  return created && created.proposal_id ? { type: 'memory', id: created.proposal_id } : null;
}

/**
 * R5-05：拒绝引擎在失败章节里创建、但尚未随正文提交的待确认提案（只动 status='pending' 的行，幂等）。
 * 与作者手动拒绝保持同一终态（status='reject'），不物理删除，保留审计记录。
 */
function ocbAutopilotRejectPendingProposals({ run, chapterId, refs, reason = '' }) {
  const workId = Number(run && run.work_id) || 0;
  if (!workId) {
    const err = new Error('rejectPendingProposals 缺少 run.work_id');
    err.code = 'WORK_ID_REQUIRED';
    throw err;
  }
  const list = normalizeProposalRefs(refs, null).filter((r) => r.type === 'event' || r.type === 'memory');
  if (!list.length) return { selected: 0, rejected: 0, events: 0, memories: 0, chapter_id: Number(chapterId) || null, reason: String(reason || '') };
  return withTx(() => {
    let events = 0;
    let memories = 0;
    for (const ref of list) {
      if (ref.type === 'event') {
        const info = prepare("UPDATE story_event_proposals SET status = 'reject' WHERE id = ? AND work_id = ? AND status = 'pending'")
          .run(ref.id, workId);
        events += Number(info.changes) || 0;
      } else {
        const info = prepare("UPDATE story_memory_proposals SET status = 'reject' WHERE id = ? AND work_id = ? AND status = 'pending'")
          .run(ref.id, workId);
        memories += Number(info.changes) || 0;
      }
    }
    return {
      selected: list.length, rejected: events + memories, events, memories,
      chapter_id: Number(chapterId) || null, reason: String(reason || ''),
    };
  });
}

function ocbAutopilotSettleProposals({ run, chapterId, refs, allowEvents, allowMemory }) {
  const list = (Array.isArray(refs) ? refs : []).filter((r) => (
    (r.type === 'event' && allowEvents) || (r.type === 'memory' && allowMemory)
  ));
  if (!list.length) return { ok: true, applied: 0, rejected: 0, selected: 0, note: '没有获得授权的提案' };
  const result = settleProposals(Number(run.work_id), { refs: list, action: 'apply' });
  // 零损失/知识边界等护栏拒绝时，提案会保留 pending：这不是"已提交"，必须让运行停住。
  if (Array.isArray(result.guard_failed) && result.guard_failed.length > 0) {
    const err = new Error(`提案被护栏拦下 ${result.guard_failed.length} 条：${result.guard_failed.map((g) => `#${g.proposal_id}`).join('、')}`);
    err.code = 'PROPOSAL_GUARD_FAILED';
    err.detail = { guard_failed: result.guard_failed, pending: result.pending };
    throw err;
  }
  return { ...result, chapter_id: Number(chapterId) };
}

/**
 * CR-16：OCB 的 stage/append 幂等辅助。
 * 崩溃窗口里外部副作用（建集/追加）可能已成功而步骤明细尚未落库；重试时宿主必须能识别：
 *   · stage 按 (work_id, chapter_id, run_id, mode='one_click_book', status='draft') 复用同一草稿集；
 *   · append 先按引擎传入的 idempotencyKey 查幂等映射，再按规范化变更内容与已有 items 去重。
 */
function findOcbDraftChangeSet(workId, chapterIdNum, runId) {
  const expectedRun = String(runId || '');
  try {
    const list = canonStore.listChangeSets({ workId, chapterId: chapterIdNum, status: 'draft' });
    return list.find((s) => s
      && String(s.mode || '') === 'one_click_book'
      && String(s.run_id || '') === expectedRun
      && ((s.chapter_id === null || s.chapter_id === undefined)
        ? chapterIdNum === null
        : Number(s.chapter_id) === Number(chapterIdNum))) || null;
  } catch (_) {
    return null;
  }
}

function canonIdemKeyOf(prefix, key) {
  const k = asString(key, '').trim();
  return k ? `${prefix}${k.slice(0, 500)}` : '';
}

function canonIdemLookupSetId(key) {
  if (!key) return 0;
  try {
    const raw = getAppSettingDb(key, '');
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    return Number(parsed && parsed.change_set_id) || 0;
  } catch (_) {
    return 0;
  }
}

function canonIdemRemember(key, changeSetId) {
  if (!key || !(Number(changeSetId) > 0)) return;
  try {
    setAppSettingDb(key, JSON.stringify({ change_set_id: Number(changeSetId), at: now() }));
  } catch (_) { /* 幂等映射写失败不阻断主流程：内容去重/按 run+chapter 复用仍兜底 */ }
}

/** 一条已存在的变更项是否已经覆盖了本次规范化变更（用于追加去重，忽略 reason/evidence 与输出顺序）。 */
function canonItemCoversChange(item, change) {
  if (!item || !change || typeof item !== 'object' || typeof change !== 'object') return false;
  if (String(item.op) !== String(change.op) || String(item.target) !== String(change.target)) return false;
  const changeId = Number(change.id) || 0;
  if (changeId > 0) {
    const ids = [Number(item.target_id) || 0, Number(item.applied_entity_id) || 0].filter((n) => n > 0);
    if (!ids.includes(changeId)) return false;
  }
  if (change.name && item.name && String(item.name) !== String(change.name)) return false;
  const lookup = change.lookup && typeof change.lookup === 'object' && !Array.isArray(change.lookup) ? change.lookup : {};
  const itemLookup = item.lookup && typeof item.lookup === 'object' && !Array.isArray(item.lookup) ? item.lookup : {};
  for (const [k, v] of Object.entries(lookup)) {
    if (v === undefined || v === null || v === '') continue;
    if (stableStringify(itemLookup[k]) !== stableStringify(v)) return false;
  }
  const data = change.data && typeof change.data === 'object' && !Array.isArray(change.data) ? change.data : {};
  const after = item.effective_after && typeof item.effective_after === 'object'
    ? item.effective_after
    : (item.after && typeof item.after === 'object' ? item.after : {});
  let compared = 0;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(after, k)) continue; // 定位字段（如 data.character）不落 after，由 lookup/name 比较
    compared += 1;
    if (stableStringify(after[k]) !== stableStringify(v)) return false;
  }
  // 有数据字段却一个都对不上 after（例如字段名被 store 改写）时保守判不覆盖，宁可诚实追加也不误吞变更。
  if (Object.keys(data).filter((k) => data[k] !== undefined).length > 0 && compared === 0
    && !['remove', 'resolve'].includes(String(change.op))) {
    // add character 的 data.name 会进 after；只有全部字段都是定位别名时才会走到这里，按同名同 op 视为同一条。
    return false;
  }
  return true;
}

// ── 一键成书 · AI canon_changes 宿主侧规范化（根因修复：模型不提供可信数据库主键）──────────
const OCB_CANON_TARGET_TABLE = {
  character: 'characters', character_relation: 'character_relations', character_knowledge: 'character_knowledge',
  world_entry: 'world_entries', term: 'terms', plotline: 'plotlines',
  foreshadow: 'story_events', story_event: 'story_events', story_memory: 'story_memories',
};

/** 该主键是否真实存在于本作品（foreshadow 还必须 kind=foreshadow）；查询失败按不存在处理。 */
function canonEntityExistsInWork(workId, target, id) {
  const t = String(target || '');
  const table = OCB_CANON_TARGET_TABLE[t];
  const n = Number(id);
  if (!table || !Number.isSafeInteger(n) || n <= 0) return false;
  try {
    if (t === 'foreshadow') {
      return !!prepare("SELECT id FROM story_events WHERE id = ? AND work_id = ? AND kind = 'foreshadow'").get(n, Number(workId));
    }
    return !!prepare(`SELECT id FROM ${table} WHERE id = ? AND work_id = ?`).get(n, Number(workId));
  } catch (_) { return false; }
}

/** 把宿主修正过的 AI 设定变更记入日志与决策账本（非静默）。 */
function recordOcbCanonRepairs(run, chapterId, phase, repairs) {
  if (!Array.isArray(repairs) || !repairs.length) return;
  const codes = Array.from(new Set(repairs.map((r) => r.code)));
  const detail = repairs.map((r) => `#${r.index + 1} ${r.code}${r.detail ? `(${r.detail})` : ''}`).join('；');
  try {
    log({ level: 'info', layer: 'ai', kind: 'ocb_canon_normalized', message: `一键成书设定变更宿主规范化 ${repairs.length} 处（${codes.join('、')}）`, context: { run_id: run?.run_id || '', chapter_id: Number(chapterId) || 0, phase, repairs } });
  } catch (_) { /* 日志失败不阻断 */ }
  try {
    if (run?.run_id && ocbAutopilotStore && typeof ocbAutopilotStore.addDecision === 'function') {
      ocbAutopilotStore.addDecision({
        runId: String(run.run_id), chapterId: Number(chapterId) || null, decision: 'CANON_CHANGES_NORMALIZED',
        reason: `宿主规范化 AI 设定变更 ${repairs.length} 处（${codes.join('、')}）：${detail}`,
        automationScope: 'one_run', evidenceRefs: [`chapter:${Number(chapterId) || 0}`],
      });
    }
  } catch (_) { /* 决策留痕失败不阻断主流程 */ }
  // target/形状归一的专项审计记录：可回溯「模型写了什么、宿主归一成什么」。
  const normalized = repairs.filter((r) => r && (r.code === 'CANON_TARGET_NORMALIZED' || r.code === 'CANON_SHAPE_NORMALIZED'))
  if (!normalized.length) return
  try {
    if (run?.run_id && ocbAutopilotStore && typeof ocbAutopilotStore.addDecision === 'function') {
      const detail = normalized.map((r) => `#${Number(r.index) + 1} ${r.code}${r.detail ? `(${r.detail})` : ''}`).join('；')
      ocbAutopilotStore.addDecision({
        runId: String(run.run_id), chapterId: Number(chapterId) || null, decision: 'CANON_TARGET_NORMALIZED',
        reason: `宿主归一 AI 设定变更 target/形状 ${normalized.length} 处：${detail}`,
        automationScope: 'one_run',
        evidenceRefs: [`chapter:${Number(chapterId) || 0}`, ...normalized.map((r) => `normalize:${Number(r.index) + 1}:${r.code}`)],
      })
    }
  } catch (_) { /* 审计留痕失败不阻断主流程 */ }
}

/** 本作品既有角色（含归档）：供 AI add character 合并到可证明同一的既有角色（只读）。 */
function existingCharactersForCanon(workId) {
  try {
    return prepare('SELECT id, name, aliases, archived FROM characters WHERE work_id = ? ORDER BY id ASC').all(Number(workId) || 0);
  } catch (_) { return []; }
}

function prepareOcbAiCanonChanges(run, chapterId, phase, changes) {
  const workId = Number(run?.work_id) || 0;
  const adapted = adaptAiCanonChanges(changes, {
    existsEntity: (target, id) => canonEntityExistsInWork(workId, target, id),
    existingCharacters: existingCharactersForCanon(workId),
  });
  if (adapted.repairs.length) recordOcbCanonRepairs(run, chapterId, phase, adapted.repairs);
  return adapted.changes;
}

/**
 * canon 应用 + story_events.created_at 归一（幂等）：canon store 插入事件时走表默认 datetime('now')（空格格式），
 * 与 server 写入的 JS ISO（'T'/'Z'）混排会让字符串排序错位；应用成功后把该作品的旧格式行改成 ISO。
 * 不改变已应用结果；格式修复失败只记日志，不回滚 canon 变更。
 */
function applyCanonChangeSetTxWithIso(setId, ctx) {
  const result = canonStore.applyChangeSetTx(setId, ctx);
  try { normalizeStoryEventTimestamps(Number(ctx && ctx.workId) || null); } catch (_) { /* 时间格式修复失败不影响已应用结果 */ }
  return result;
}

/**
 * 一键成书 · 蓝图阶段草稿设定变更（契约 §8）：changes 归一化 → 创建 one_click_book 模式的 draft
 * change set（run_id + chapter_id），返回 `{change_set_id, items, block}`。
 * 校验失败必须抛错（不得静默丢弃）：引擎会把它上抛为运行阻塞，正文不会在设定未登记时成文。
 * CR-16：同一 run/chapter 的 draft 已存在（上次 stage 成功但步骤明细未落）时复用，避免孤儿 draft。
 */
function ocbAutopilotStageCanonChanges({ run, chapterId, changes, phase = 'pre', changesHash = '', idempotencyKey = '' }) {
  const workId = Number(run?.work_id) || 0;
  if (!workId) {
    const err = new Error('stageCanonChanges 缺少 run.work_id');
    err.code = 'CANON_WORK_REQUIRED';
    throw err;
  }
  // 模型给的是“语义意图”：章节归属/数据库主键由宿主按当前章与自然键确定（不再因模型猜 chapter_id/主键而整章阻塞）
  const preparedChanges = prepareOcbAiCanonChanges(run, chapterId, phase, changes);
  const norm = normalizeCanonChanges(preparedChanges);
  if (!norm.ok) {
    const err = new Error(`设定变更校验失败：${norm.errors.map((e) => e.message).join('；')}`);
    err.code = 'CANON_CHANGES_INVALID';
    err.detail = { errors: norm.errors };
    throw err;
  }
  if (!norm.changes.length) return { change_set_id: 0, change_set: null, items: [], block: '', phase };
  const chapterIdNum = Number(chapterId) > 0 ? Number(chapterId) : null;
  const runId = String(run?.run_id || '');
  const idemKey = canonIdemKeyOf('ocb_canon_idem:', idempotencyKey);
  const existingDraft = findOcbDraftChangeSet(workId, chapterIdNum, runId);
  if (existingDraft) {
    canonIdemRemember(idemKey, existingDraft.id);
    return {
      change_set_id: existingDraft.id,
      change_set: existingDraft,
      items: existingDraft.items || [],
      block: buildChangesBlock(norm.changes),
      phase,
      reused: true,
    };
  }
  const created = canonStore.createChangeSet({
    workId,
    chapterId: chapterIdNum,
    mode: 'one_click_book',
    runId,
    summary: norm.summary || (phase === 'pre' ? '本章蓝图草稿设定变更' : '本章设定变更'),
    changes: norm.changes,
  });
  const changeSet = created.change_set;
  if (!changeSet || !(Number(changeSet.id) > 0)) {
    // 引擎据此阻断本章（契约：change_set_id 必须是有效正整数，否则 CANON_STAGE_INVALID）。
    const err = new Error('stageCanonChanges 未返回有效的 change_set_id');
    err.code = 'CANON_STAGE_INVALID';
    throw err;
  }
  canonIdemRemember(idemKey, changeSet.id);
  return {
    change_set_id: changeSet.id,
    change_set: changeSet,
    items: changeSet.items || [],
    block: buildChangesBlock(norm.changes),
    phase,
  };
}

/**
 * 一键成书 · 成文后设定变更追加（契约 §8）：追加到同一 change set；changeSetId 为空/不可追加时新建。
 * 空 changes 是合法 no-op（不新建空 set）。校验失败抛错（不静默丢弃）。
 * CR-16 幂等：同一 idempotencyKey 已成功追加过 → 直接返回原 change set；
 * 即使没有幂等映射（上次在写映射前崩溃），也按规范化内容与已有 items 去重，避免重复入账。
 */
function ocbAutopilotAppendCanonChanges({ run, chapterId, changeSetId, change_set_id, changes, phase = 'post', changesHash = '', idempotencyKey = '' }) {
  const workId = Number(run?.work_id) || 0;
  if (!workId) {
    const err = new Error('appendCanonChanges 缺少 run.work_id');
    err.code = 'CANON_WORK_REQUIRED';
    throw err;
  }
  const preparedChanges = prepareOcbAiCanonChanges(run, chapterId, phase, changes === undefined ? [] : changes);
  const norm = normalizeCanonChanges(preparedChanges);
  if (!norm.ok) {
    const err = new Error(`设定变更校验失败：${norm.errors.map((e) => e.message).join('；')}`);
    err.code = 'CANON_CHANGES_INVALID';
    err.detail = { errors: norm.errors };
    throw err;
  }
  const runId = String(run?.run_id || '');
  const chapterIdNum = Number(chapterId) > 0 ? Number(chapterId) : null;
  const idemKey = canonIdemKeyOf('ocb_canon_idem:', idempotencyKey);
  let setId = Number(changeSetId ?? change_set_id ?? 0) || 0;
  let createdNew = false;
  // ① 幂等键映射：上一轮已经成功追加/建集（可能步骤明细没来得及落）→ 复用原集合，不重复写入。
  if (idemKey) {
    const mappedId = canonIdemLookupSetId(idemKey);
    if (mappedId > 0) {
      const mapped = canonStore.getChangeSet(mappedId);
      if (mapped && Number(mapped.work_id) === workId) {
        return {
          change_set_id: mapped.id, change_set: mapped, items: mapped.items || [],
          block: buildChangesBlock(norm.changes), appended: 0, created: false, skipped: true, duplicate: true, phase,
        };
      }
    }
  }
  if (!norm.changes.length) {
    const existing = setId > 0 ? canonStore.getChangeSet(setId) : null;
    return { change_set_id: setId, change_set: existing, items: [], block: '', appended: 0, skipped: true, created: false };
  }
  if (setId > 0) {
    const existing = canonStore.getChangeSet(setId);
    if (existing && Number(existing.work_id) !== workId) {
      const err = new Error(`设定变更集 #${setId} 不属于作品 #${workId}：拒绝跨作品追加`);
      err.code = 'CANON_CHANGE_SET_WORK_MISMATCH';
      err.status = 400;
      throw err;
    }
    // 已 applied/discarded 的组不能再追加 → 新建一个 draft（调用方拿到新 id 并在提交时用新 id）。
    if (!existing || !['draft', 'superseded'].includes(String(existing.status))) setId = 0;
  }
  // ② 没有给目标集合（或原集合不可追加）：优先复用本 run/chapter 已有的 draft，
  // 避免「append 副作用已成功但步骤明细未落」时再建一个同章孤儿 draft。
  if (!setId) {
    const existingDraft = findOcbDraftChangeSet(workId, chapterIdNum, runId);
    if (existingDraft) setId = Number(existingDraft.id) || 0;
  }
  // ③ 内容去重：同一批规范化变更已在集合里（按 op/target/定位/data 比对，忽略 reason/evidence）则不再追加。
  let remainingChanges = norm.changes;
  if (setId > 0) {
    const existing = canonStore.getChangeSet(setId);
    if (existing) {
      const items = Array.isArray(existing.items) ? existing.items : [];
      remainingChanges = norm.changes.filter((change) => !items.some((it) => canonItemCoversChange(it, change)));
      if (!remainingChanges.length) {
        canonIdemRemember(idemKey, setId);
        return {
          change_set_id: setId, change_set: existing, items, block: buildChangesBlock(norm.changes),
          appended: 0, deduped: norm.changes.length, created: false, skipped: true, duplicate: true, phase,
        };
      }
    }
  }
  let changeSet;
  if (setId > 0) {
    const res = canonStore.appendChanges(setId, { append_changes: remainingChanges });
    changeSet = res.change_set;
  } else {
    const res = canonStore.createChangeSet({
      workId, chapterId: chapterIdNum, mode: 'one_click_book', runId,
      summary: norm.summary || '本章设定变更', changes: remainingChanges,
    });
    changeSet = res.change_set;
    createdNew = true;
  }
  canonIdemRemember(idemKey, changeSet.id);
  const allItems = Array.isArray(changeSet.items) ? changeSet.items : [];
  return {
    change_set_id: changeSet.id,
    change_set: changeSet,
    items: allItems.slice(-remainingChanges.length),
    block: buildChangesBlock(norm.changes),
    appended: remainingChanges.length,
    deduped: norm.changes.length - remainingChanges.length,
    created: createdNew,
    phase,
  };
}

/**
 * 导出：只接受已提交章节；写 md/txt 并复用现有 docx/epub/pdf 写出器。
 * 每种产物都校验结构（非空 + 魔数），并写入带 sha256 的 manifest。
 */
async function ocbAutopilotExportBook({ run, title, chapters, formats, gates = null }) {
  const bookDir = path.join(ocbRoot(), 'ai-runs', String(run.run_id));
  fs.mkdirSync(path.join(bookDir, 'export'), { recursive: true });
  const mdChapters = (chapters || []).map((c) => ({ id: c.id, title: c.title, text: c.text }));
  const markdown = OcbCore.buildMarkdown({ title, chapters: mdChapters });
  const candidateSha = OcbCore.sha256(markdown);
  const records = [];
  const unsupported = [];
  const writeOne = (format, rel, buffer, producer, toolVersion) => {
    const abs = path.join(bookDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buffer);
    const bytes = Buffer.byteLength(buffer);
    let formatOk = bytes > 0;
    if (format === 'docx' || format === 'epub') formatOk = formatOk && buffer.slice(0, 2).toString('latin1') === 'PK';
    if (format === 'pdf') formatOk = formatOk && buffer.slice(0, 4).toString('latin1') === '%PDF';
    records.push({
      format, path: abs, sha256: OcbCore.sha256(buffer), producer, tool_version: toolVersion,
      format_ok: formatOk, bytes,
    });
  };
  if (formats.includes('md')) writeOne('md', 'export/book.md', Buffer.from(markdown, 'utf8'), 'novel-studio-core', 'ocb-markdown-v1');
  if (formats.includes('txt')) {
    // 唯一章题规则由 export/chapter-headings.mjs 负责（与 MD/DOCX/EPUB/PDF 同题）：
    // 已有章回标记原样用、普通题名补 `第 N 章`、正文开头重复章题只去一行；TXT 章题独占一行不叠加。
    const txt = ocbBuildTxtBook({ title, chapters: mdChapters });
    writeOne('txt', 'export/book.txt', Buffer.from(txt, 'utf8'), 'novel-studio-core', 'ocb-txt-v1');
  }
  if (formats.includes('docx')) {
    const buffer = ocbBuildDocx({ title, chapters: mdChapters, language: 'zh-CN' });
    writeOne('docx', 'export/book.docx', buffer, 'zero-dep-ooxml', 'novel-studio/one-click-book docx v1');
  }
  if (formats.includes('epub')) {
    const buffer = ocbBuildEpub({ title, chapters: mdChapters, language: 'zh-CN' });
    writeOne('epub', 'export/book.epub', buffer, 'zero-dep-epub', 'novel-studio/one-click-book epub v1');
  }
  if (formats.includes('pdf')) {
    try {
      const pdf = ocbRenderPdf({
        html: ocbBuildPrintHtml({ title, chapters: mdChapters, language: 'zh-CN' }),
        workDir: path.join(bookDir, '.job/pdf-work'), title,
      });
      writeOne('pdf', 'export/book.pdf', pdf.buffer, 'edge-headless-print', pdf.tool_version);
    } catch (error) {
      // PDF 是“视 Edge 能力”的可选格式：缺失/被关闭/启动失败/超时/输出非法都记 unsupported 并如实写原因，
      // 不连累 md/txt/docx/epub，也绝不创建空 PDF 或把这次导出说成全部成功。
      if (!ocbIsPdfUnavailableError(error)) throw error;
      // 明确记"不支持 + 缺什么 + 为什么"：不创建空文件、不把这次导出标成成功。
      unsupported.push({
        kind: 'pdf', reason: 'PDF_UNAVAILABLE',
        code: String(error?.code || 'UNSUPPORTED_EXPORT'),
        missing: '本机 Microsoft Edge 无头打印（或已被 NOVELSTUDIO_DISABLE_PDF=1 关闭，或启动失败/超时/输出非法）',
        why: `${error.message}：没有创建空文件，已跳过 PDF（其它格式不受影响），请安装/修复 Edge，或改用其它格式`,
      });
    }
  }
  // 部分重导出（如只重导 PDF）：同正文（candidate_sha256 一致）且磁盘文件仍在、哈希仍匹配的
  // 既有格式记录并入本次清单；本次请求的格式以新结果为准（失败则移除旧记录，不虚报）。
  // 正文已变（candidate_sha256 不同）时旧产物对不上当前正文 → 不合并，只记本次批量。
  const manifestPath = path.join(bookDir, 'manifest/export-manifest.json');
  let previous = null;
  try {
    if (fs.existsSync(manifestPath)) {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (raw && typeof raw === 'object' && raw.run_id === run.run_id && raw.candidate_sha256 === candidateSha && Array.isArray(raw.formats)) {
        previous = raw;
      }
    }
  } catch (_) { previous = null; }
  const requestedSet = new Set(formats);
  const mergedFormats = records.map((r) => ({
    format: r.format, path: r.path, sha256: r.sha256, producer: r.producer,
    tool_version: r.tool_version, format_ok: r.format_ok, bytes: r.bytes,
  }));
  const keptPreviousFormats = [];
  const droppedPreviousFormats = [];
  for (const old of (previous ? previous.formats : [])) {
    const fmt = String(old?.format || '');
    if (!fmt || requestedSet.has(fmt)) continue;
    if (mergedFormats.some((r) => r.format === fmt)) continue;
    const abs = path.isAbsolute(String(old.path || '')) ? String(old.path) : path.join(bookDir, String(old.path || ''));
    try {
      if (!fs.existsSync(abs)) { droppedPreviousFormats.push(`${fmt}:file_missing`); continue; }
      const buf = fs.readFileSync(abs);
      if (OcbCore.sha256(buf) !== String(old.sha256 || '')) { droppedPreviousFormats.push(`${fmt}:sha_mismatch`); continue; }
      mergedFormats.push({ ...old, format: fmt, path: abs, bytes: Buffer.byteLength(buf) });
      keptPreviousFormats.push(fmt);
    } catch (_) { droppedPreviousFormats.push(`${fmt}:unreadable`); }
  }
  mergedFormats.sort((a, b) => String(a.format).localeCompare(String(b.format)));
  const deliverableHash = OcbCore.sha256(mergedFormats.map((r) => `${r.format}:${r.sha256}`).sort().join('\n'));
  // 旧清单里未被本次请求覆盖、且本次仍没有产物的 unsupported 记录保留（如之前 PDF 不支持、这次只重导 MD）。
  const mergedUnsupported = [
    ...unsupported,
    ...((previous && Array.isArray(previous.unsupported) ? previous.unsupported : [])
      .filter((u) => u && !requestedSet.has(String(u.kind || '')) && !mergedFormats.some((r) => r.format === String(u.kind || '')))),
  ];
  const manifest = {
    schema_version: '1.0.0',
    run_id: run.run_id,
    work_id: run.work_id,
    title,
    created_at: new Date().toISOString(),
    producer: 'novel-studio/one-click-book/autopilot',
    tool_version: 'ocb-ai-export-v1',
    candidate_sha256: candidateSha,
    deliverable_hash: deliverableHash,
    gates: gates || null,
    formats: mergedFormats,
    unsupported: mergedUnsupported,
    // 本次导出请求的格式（批量口径）与从旧清单合并保留的格式：清单与实际文件始终一致、来源可辨。
    batch_formats: formats.slice(),
    merged_previous_formats: keptPreviousFormats,
    ...(droppedPreviousFormats.length ? { dropped_previous_formats: droppedPreviousFormats } : {}),
  };
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return {
    formats: mergedFormats, unsupported: mergedUnsupported, manifest_path: manifestPath,
    deliverable_hash: deliverableHash, candidate_sha256: candidateSha,
    batch_formats: formats.slice(), produced_formats: records.map((r) => r.format),
    merged_previous_formats: keptPreviousFormats,
  };
}

const autopilot = createOcbAutopilotService({
  db, withTx,
  store: ocbAutopilotStore,
  logger: (level, kind, message, context) => log({ level: level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'info', layer: 'ai', kind, message, context }),
  deps: {
    priceTable: () => ocbAutopilotStore.getPriceTable(),
    resolveRoute: (args) => ModelBroker.resolveRoute(db, args),
    getConfig: (id) => prepare('SELECT * FROM api_configs WHERE id = ?').get(Number(id)) || null,
    modelForConfig: (config) => normalizeModel(config?.model || MODELS.fast),
    reasoningEffortFor: () => effortForTier('quality') || '',
    harnessAvailable: () => { try { return isHarnessAvailable(); } catch { return false; } },
    /**
     * 新作品落库后的宿主后处理：通知界面刷新，并异步建 OpenViking 索引。
     * 索引失败不阻断建书（语义召回是可降级能力），但必须留日志。
     */
    afterWorkCreated: (workId) => {
      try { notifyChange('works', { workId: Number(workId), id: Number(workId) }); } catch (_) { /* 通知失败不影响建书 */ }
      try {
        syncWorkFull(Number(workId)).then(() => {}).catch((e) => {
          log({ level: 'warn', layer: 'sync', kind: 'ocb_sync_error', message: `新建作品索引失败（work ${workId}）：${e.message}`, context: { work_id: Number(workId) } });
        });
      } catch (e) {
        log({ level: 'warn', layer: 'sync', kind: 'ocb_sync_error', message: `新建作品索引启动失败（work ${workId}）：${e.message}`, context: { work_id: Number(workId) } });
      }
    },
    callModel: ocbAutopilotCallModel,
    // 运行时 DSH 只读修复通道（T4）：与 callModel 形状对齐，usage 恒 null（dsh 不回传 token）。
    // 开关=0 时不注入：引擎据此完全跳过 DSH 尝试（不写失败 usage、不预占预算、不记 DSH_REPAIR_FAILED），
    // 而不是先按“DSH 可用”发起尝试再抛 DSH_REPAIR_DISABLED（CR-18）。
    ...(process.env.NOVELSTUDIO_OCB_DSH_REPAIR === '0' ? {} : { callDshRepair: ocbAutopilotCallDshRepair }),
    // 付费运行开始前做一次 DSH profile 可写性/可启动性探测：不可用则整轮禁用 DSH 修复（走模型回退），
    // 不再每章尝试失败。探测零计费、不启动 dsh、不产生 usage。
    probeDshRepair: () => probeDshRepairHealth(),
    buildContext: ocbAutopilotBuildContext,
    scanRedlines: ocbAutopilotScanRedlines,
    continuityCheck: ocbAutopilotContinuityCheck,
    saveDraft: ocbAutopilotSaveDraft,
    readDraft: ocbAutopilotReadDraft,
    saveBlueprint: ocbAutopilotSaveBlueprint,
    getChapterMeta: ocbAutopilotChapterMeta,
    workTitle: (workId) => prepare('SELECT title FROM works WHERE id = ?').get(Number(workId))?.title || '',
    commitChapter: ocbAutopilotCommitChapter,
    /**
     * Phase 3（P1-2 BOOK_AUDIT_REPAIR）：service.mjs 在局部修订事务内改写 chapters.content 并写回执后
     * 回调本钩子（content 为已存库的 storedHtml）。按 server 既有写正文路径补齐旁路：
     *   ① 时态修订 + pending 绑定 + 分析意图（afterTemporalContentSave；同事务内加入当前事务）；
     *   ② 上下文缓存失效 + works.updated_at 推进（touchWork 内 contextCache.invalidateAll）；
     *   ③ 界面章节变更通知（notifyChange('chapters', { workId, id })）；
     *   ④ 历史版本裁剪回既有上限（pruneChapterVersions）。
     * 钩子由 service 在写库之后调用且服务端已 try/catch：任一步失败只记日志、绝不抛回
     * （不能因为旁路失败把已完成的局部修订回滚；时态/裁剪失败下次保存自愈）。
     */
    afterChapterContentSave: ({ workId, chapterId, content, source } = {}) => {
      const w = Number(workId) || 0;
      const c = Number(chapterId) || 0;
      if (!w || !c) return;
      const origin = String(source || 'book_audit_repair');
      try {
        afterTemporalContentSave(w, c, String(content || ''), 'book_audit_repair');
      } catch (e) {
        log({ level: 'warn', layer: 'ai', kind: 'after_chapter_content_save_temporal_failed', message: `局部修订后时态旁路失败（work ${w} chapter ${c} source ${origin}）：${e.message}`, context: { work_id: w, chapter_id: c, source: origin } });
      }
      try { touchWork(w); } catch (e) {
        log({ level: 'warn', layer: 'ai', kind: 'after_chapter_content_save_touch_failed', message: `局部修订后上下文缓存失效失败（work ${w} chapter ${c}）：${e.message}`, context: { work_id: w, chapter_id: c } });
      }
      try { notifyChange('chapters', { workId: w, id: c }); } catch (e) {
        log({ level: 'warn', layer: 'ai', kind: 'after_chapter_content_save_notify_failed', message: `局部修订后章节变更通知失败（work ${w} chapter ${c}）：${e.message}`, context: { work_id: w, chapter_id: c } });
      }
      try { pruneChapterVersions(c); } catch (e) {
        log({ level: 'warn', layer: 'ai', kind: 'after_chapter_content_save_prune_failed', message: `局部修订后历史版本裁剪失败（chapter ${c}）：${e.message}`, context: { work_id: w, chapter_id: c } });
      }
    },
    // Phase 2（P0-1）：引擎每章开始读取本 run 既有事实账本（按 work_id + run_id 隔离；缺省=空账本旧行为）。
    loadFactLedger: ({ workId, runId }) => loadLedgerEntries(db, { workId: Number(workId), runId: String(runId || '') }),
    // 题材内 AI 全权改设定（契约 §8）：蓝图阶段 stage（draft 变更集）+ 成文后 append（追加同一组）。
    stageCanonChanges: ocbAutopilotStageCanonChanges,
    appendCanonChanges: ocbAutopilotAppendCanonChanges,
    proposeEvents: ocbAutopilotProposeEvents,
    proposeMemory: ocbAutopilotProposeMemory,
    rejectPendingProposals: ocbAutopilotRejectPendingProposals,
    settleProposals: ocbAutopilotSettleProposals,
    looksLikeBlueprint: (text) => looksLikeBlueprintText(text),
    /**
     * 一键成书的每章复审落库：走工坊既有 `saveReview`，作者在「审稿工作区」能看到 same 份结论。
     * 只写 chapter_reviews（审稿是证据，不改正文、不动正典）。
     */
    saveReview: ({ run, chapterId, chapterIndex, verdict, severity, summary, findings }) => {
      const workId = Number(run.work_id)
      const idx = Number(chapterIndex) || 0
      const report = {
        schema_version: 'finding.v2',
        kind: 'one_click_book_review',
        verdict, severity, summary,
        chapter_index: idx,
        run_id: run.run_id,
        findings: (Array.isArray(findings) ? findings : []).map((f, i) => ({
          id: `OCB-${idx}-${i + 1}`,
          severity: f.severity === 'major' ? 'high' : 'medium',
          category: 'ai_tell',
          quote: String(f.quote || ''),
          issue: String(f.issue || ''),
          impact: String(f.impact || ''),
          ruleId: String(f.rule_id || ''),
          span: f.span && Number.isFinite(Number(f.span.start)) && Number.isFinite(Number(f.span.end))
            ? { start: Number(f.span.start), end: Number(f.span.end) } : null,
          suggestion: '',
          evidence: { source: 'one_click_book', run_id: run.run_id, chapter_index: idx },
        })),
      }
      const reviewId = saveReview(workId, Number(chapterId), report, { status: 'parsed' })
      return { review_id: reviewId }
    },
    plainText: (html) => htmlToPlain(html),
    rawContent: (chapterId) => prepare('SELECT content FROM chapters WHERE id = ?').get(Number(chapterId))?.content || '',
    scanSecrets: (text) => OcbCore.scanSecrets(text),
    exportBook: ocbAutopilotExportBook,
  },
});

/** NS-007：还原成功后的旧代次运行态清理（只清理内存/重置遗留租约，不改写备份数据内容）。 */
function resetRuntimeAfterRestore() {
  // 1) 时态防抖复核定时器 / 调试追踪映射：旧代次待执行回调一律作废
  try {
    for (const timer of temporalImpactQueue.values()) clearTimeout(timer);
    temporalImpactQueue.clear();
    temporalTraceStores.clear();
  } catch (_) {}
  // 2) 持久化分析队列：恢复库中 running 的租约属于旧进程/旧代次，强制过期后按既有保守策略回收
  //    （not_sent → queued；sent → unknown 不自动重发，避免重复计费）。
  try {
    const expired = prepare("UPDATE story_analysis_tasks SET lease_expires_at_ms = 1 WHERE status = 'running' AND lease_expires_at_ms > 0").run();
    if (Number(expired.changes) > 0) reconcileOnStart(db, { now: Date.now });
  } catch (e) {
    log({ level: 'warn', layer: 'server', kind: 'restore_analysis_reconcile_failed', message: `还原后分析队列回收失败：${e.message}` });
  }
  // 3) 一键成书：中止旧代次引擎任务（含重新审读）并清空内存运行态
  try { autopilot?.engine?.abortAll?.('restore'); } catch (e) {
    log({ level: 'warn', layer: 'server', kind: 'restore_autopilot_abort_failed', message: `还原后中止一键成书任务失败：${e.message}` });
  }
  // 4) harness 后台作业：中止旧代次并清空内存映射（旧作业收尾由 job.generation 围栏拒绝持久化）
  try {
    for (const job of harnessJobs.values()) {
      try { job.abort?.abort?.('restore'); } catch (_) {}
    }
    harnessJobs.clear();
  } catch (_) {}
  // 5) 投影 outbox：复位 drain 锁；恢复库中 running 行是旧进程认领的，统一收回 pending 以便新代次重新排空
  try {
    projectionDrainToken += 1;
    projectionDrainRunning = false;
    prepare("UPDATE projection_outbox SET status = 'pending', worker_token = '', lease_expires_at = '', updated_at = ? WHERE status = 'running'").run(now());
  } catch (e) {
    log({ level: 'warn', layer: 'server', kind: 'restore_projection_reset_failed', message: `还原后投影队列复位失败：${e.message}` });
  }
  // 6) 缓存/预算再对齐恢复库
  try { contextCache.invalidateAll(); } catch (_) {}
  try { applyOcbBudgetCap(); } catch (_) {}
}

const server = http.createServer(async (req, res) => {
  // NS-041：最外层统一校验目标 Host 与实际监听端口（覆盖 API/静态、GET/HEAD/所有写方法）。
  // 必须在 URL 解析与任何业务处理器之前拒绝非法目标，响应不含任何作品/配置数据。
  const targetHost = checkTargetHost({ method: req.method, headers: req.headers }, { port: PORT });
  if (!targetHost.ok) {
    const drained = await discardUnreadBody(req);
    if (!res.destroyed && !res.headersSent) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(drained ? {} : { 'Connection': 'close' }),
      });
      res.end(JSON.stringify({ error: `目标 Host 不被允许：${targetHost.reason || '校验未通过'}`, code: targetHost.code }));
    }
    return;
  }
  const startedAt = performance.now();
  let pathname = '';
  let query = {};
  try {
    ({ pathname, query } = getPath(req));
  } catch (e) {
    log({
      level: 'warn', layer: 'server', kind: 'http_bad_url',
      message: `URL 解析失败：${String(e?.message || e)}`,
      error: e,
      context: { method: req.method, url: String(req.url || '').slice(0, 500) }
    });
    if (!res.destroyed && !res.headersSent) sendError(res, 400, '请求地址不合法');
    return;
  }
  try {
    if (pathname.startsWith('/api/')) {
      // traceRequest：录制中为本次请求建立追踪上下文，让整条 await 链归属同一个用户操作；
      // 未录制或被排除的路径（/api/debug、/api/logs 等）直接执行，走原路径零开销。
      await traceRequest(req, res, () => handleAPI(req, res, pathname, query));
    } else {
      serveStatic(req, res, pathname);
    }
  } catch (e) {
    // 统一错误日志：记录发生时间/层级/代码位置/文件地址（logger 自动解析调用栈）。
    log({
      level: 'error', layer: 'server', kind: 'http_error',
      message: `接口异常：${String(e?.message || e)}`,
      error: e,
      context: { method: req.method, path: pathname, query: String(req.url || '').slice(0, 500) }
    });
    if (!res.destroyed && !res.headersSent) {
      const status = e?.code === 'PAYLOAD_TOO_LARGE' ? 413
        : e?.code === 'INVALID_JSON' ? 400
        // 必达约束装不下是**请求内容冲突**（作者数据问题），不是服务端内部错误；
        // 409 让界面能显示"拆规则/超量"的补救动作，而不是一个笼统的 500。
        : e?.code === 'MANDATORY_CONTEXT_INCOMPLETE' ? 409
        : 500;
      if (status === 413 && e?.body_fully_drained !== true) res.setHeader('Connection', 'close'); // 请求体没读完：明确关闭，不复用
      sendError(res, status, e?.message, e?.code === 'MANDATORY_CONTEXT_INCOMPLETE'
        ? { code: e.code, detail: e.detail || null }
        : null);
    }
  } finally {
    // 慢请求监测：API 耗时超标记 slow 日志（“不流畅”的可归因记录）。
    // N-07：AI 通道（直连 /ai/ 与慢通道 /harness）天然秒级起步，用更高阈值避免「慢请求」刷屏。
    const aiLike = pathname.startsWith('/api/ai/') || pathname.startsWith('/api/harness');
    const slowMs = aiLike ? 10000 : SLOW_REQUEST_MS;
    const ms = performance.now() - startedAt;
    if (pathname.startsWith('/api/') && pathname !== '/api/logs' && ms > slowMs) {
      log({
        level: 'slow', layer: 'server', kind: 'slow_request',
        message: `${req.method} ${pathname} 耗时 ${Math.round(ms)}ms（阈值 ${slowMs}ms）`,
        context: { method: req.method, path: pathname, duration_ms: Math.round(ms) },
        dedupMs: 60 * 1000
      });
    }
  }
});

// P07：监听错误必须给出可分辨的原因并非零退出；不能留下"正在运行"的误导日志。
server.on('error', (e) => {
  const code = String((e && e.code) || '');
  if (code === 'EADDRINUSE') {
    console.error(`[Novel Studio] 端口 ${PORT} 已被其它程序占用（EADDRINUSE）：请关闭占用者或设置 PORT 换一个端口。`);
  } else if (code === 'EACCES') {
    console.error(`[Novel Studio] 无权监听端口 ${PORT}（EACCES）：请换一个 >=1024 的端口，或改用有权限的账户。`);
  } else {
    console.error(`[Novel Studio] 监听失败（${code || '未知错误'}）：${(e && e.message) || e}`);
  }
  console.error('[Novel Studio] 服务未启动，未进入可写状态。');
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  // 初始化顺序（P07）：迁移自检 → 宿主配置回收 → 记忆索引 → 时态 dispatcher → 投影恢复，
  // 任何一步失败都不进入 ready；ready 之前写请求是 503（见 handleAPI 顶部）。
  try {
    bootstrapHarnessSettings();
    // P1-1：历史 story_events.created_at 空格格式（canon 写入走 SQLite datetime('now')）统一为 ISO，
    // 避免与 JS ISO 混排导致字符串排序整批错位。幂等、只改格式不改时刻；失败只记日志，不阻止启动。
    try {
      const fixed = normalizeStoryEventTimestamps(null);
      if (fixed > 0) log({ level: 'info', layer: 'db', kind: 'story_events_timestamp_normalized', message: `story_events.created_at 历史空格格式归一为 ISO：${fixed} 行` });
    } catch (e) {
      log({ level: 'warn', layer: 'db', kind: 'story_events_timestamp_normalize_failed', message: `story_events.created_at 归一失败：${e.message}` });
    }
    // 启动后异步把尚未索引的作品导入 OpenViking 共享记忆库（语义召回开启时）。
    autoIndexExistingWorks();
    startTemporalDispatcher(); // [S04-WIRING] 先 reconciliation，再事务外领取
    // R03/P12：重启恢复——上次进程在"采纳已提交、投影还没执行"之间退出时，记录仍在 outbox 里。
    // 先把租约过期的 running 收回 pending（崩溃恢复），再连续分批排空直到无 pending / 预算用尽。
    const recovered = recoverStaleProjections();
    if (recovered) {
      log({ level: 'warn', layer: 'sync', kind: 'projection_recovered_stale', message: `重启收回 ${recovered} 条租约过期的 running 投影（已重新排队）` });
    }
    if (projectionSummary().pending > 0) {
      drainProjectionsUntilIdle({ budgetMs: 20000 }).then((r) => {
        if (r.drained) log({ level: 'info', layer: 'sync', kind: 'projection_recovered', message: `启动恢复投影 ${r.drained} 条（${r.stopped} / pending ${r.pending} / failed ${r.failed}）` });
      }).catch(() => { /* 保持 failed，界面可见可重试 */ });
    }
    if (process.env.NOVELSTUDIO_HOLD_READY === '1') {
      // 仅供离线测试：停在"未就绪"状态，用来观察写请求 503 与 readiness 503 的真实行为。
      readinessState.reason = 'held-for-test';
      console.log('[Novel Studio] NOVELSTUDIO_HOLD_READY=1：停在未就绪状态（仅离线测试使用）');
    } else {
      markServiceReady();
      console.log(`Novel Studio is running at http://localhost:${PORT}（ready）`);
    }
    // 一键成书 · AI 模式：服务重启后继续未完成的运行。
    // 只恢复「活动态」；PAUSED 保持暂停（作者没说继续就不能自己跑），BLOCKED/FAILED 等作者重试。
    try {
      const resumed = autopilot.recover();
      if (resumed.resumed.length) {
        log({
          level: 'warn', layer: 'ai', kind: 'ocb_ai_recovered',
          message: `服务重启：恢复 ${resumed.resumed.length} 个未完成的一键成书运行`,
          context: { runs: resumed.resumed.slice(0, 20) },
        });
      }
    } catch (e) {
      // 恢复失败不能把服务拖进未就绪：如实记录，界面会显示该 run 的断点状态。
      log({ level: 'error', layer: 'ai', kind: 'ocb_ai_recover_failed', message: `一键成书恢复失败：${e.message}` });
    }
  } catch (e) {
    console.error(`[Novel Studio] 启动初始化失败，服务不会进入可写状态：${(e && e.message) || e}`);
    process.exit(1);
  }
});
