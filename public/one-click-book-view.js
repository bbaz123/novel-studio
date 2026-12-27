/* 一键成书 · 独立全屏视图（零构建、无框架）。
 *
 * 为什么独立成文件而不是塞进 app.js：app.js 已经两万多行，而"向导 + 运行 + 完成页"
 * 是一整块可独立维护的界面。这里只通过 window.OneClickBookView.render() 被 app.js 调用，
 * 不反向依赖 app.js 的任何内部状态。
 *
 * 纪律：
 *   · 前端不拼上下文、不拼 prompt、不决定模型——全部由服务端装配与解析；
 *   · 所有状态来自服务端（向导/运行/用量/预览），localStorage 只记"我正在看哪个向导/运行"；
 *   · 进度的百分比直接取服务端事件，不在前端做时间动画。
 */
(function () {
  'use strict'

  const API = '/api/one-click-book'
  const LS_WIZ = 'ns_ocb_wizard_id'
  const LS_RUN = 'ns_ocb_run_id'
  const STEP_TITLES = {
    name: '作品名称', basis: '基础设定', world: '世界观与设定', cast: '角色与关系',
    plot: '剧情线与大纲', style: '文风与编辑规则', automation: '自动托管策略',
    confirm: '预计费用与最终确认', work: '选择作品', preflight: '完整性检测',
  }
  const NEW_STEPS = ['name', 'basis', 'world', 'cast', 'plot', 'style', 'automation', 'confirm']
  const EXISTING_STEPS = ['work', 'preflight', 'style', 'automation', 'confirm']
  // 已有作品向导没有 角色/设定/大纲 等步骤：预检项的 jump 指向主界面的设置位置，
  // 由 app.js 的 window.NovelStudioOpenSetting(workId, target) 切作品 + 切视图/页签。
  const SETTING_TITLES = {
    'work-info': '作品信息', outline: '剧情线与大纲', detail: '细纲', terms: '设定库（题材/分类）',
    characters: '角色与关系', memory: '长期记忆', st: '创作上下文', 'story-state': '故事状态与披露',
    'temporal-settings': '时态引擎设置', ai: 'AI 设置', writing: '写作台', works: '我的作品',
  }
  // 旧版预检保存下来的 jump 值（向导步骤名）在已有作品模式下没有对应步骤，按目标位置兜底。
  const LEGACY_SETTING_ALIAS = { cast: 'characters', plot: 'outline', world: 'st', basis: 'work-info' }
  function jumpTitle(name) { return STEP_TITLES[name] || SETTING_TITLES[name] || name }
  const STAGES = [
    ['CHAPTER_CONTEXT', '上下文'], ['CHAPTER_PREFLIGHT', '预检'], ['BLUEPRINT', '蓝图'],
    ['PROSE_GENERATION', '正文'], ['REDLINE_SCAN', '红线'], ['CONTINUITY_CHECK', '连续性'],
    ['QUALITY_CHECK', '质检'], ['REPAIRING', '修复'], ['STATE_PROPOSAL', '状态提案'], ['CHAPTER_COMMIT', '提交'],
  ]
  const STAGE_RANK = Object.fromEntries(STAGES.map(([id], i) => [id, i]))

  const S = {
    screen: 'landing',
    workId: null,
    workOptions: null,
    wizard: null,
    stepIndex: 0,
    preflight: null,
    estimate: null,
    preRunUsage: null,
    candidates: null,
    run: null,
    detail: null,
    preview: null,
    exportResult: null,
    events: [],
    notice: null,
    error: null,
    busy: false,
    acceptedWarnings: false,
    // 服务端归一化产生的截断提示（如费用上限被夹到服务端上限）。
    // 必须比 notice 活得久：估算会把 notice 覆盖成"估算完成"，警告却要跟着进确认页。
    stepWarnings: null,
    // 服务端 400 时作者刚填的费用金额草稿：保存失败后要把它留在输入框里，
    // 否则"填 10 元 → 要求金额确认 → 表单被打回 2 元"会让作者连数字都要重新敲。
    budgetDraft: null,
    // 「自动修复记录」默认收起：长跑会积累上百条决策摘要，全量铺开会把运行页拉得很长；
    // 收起状态放 S（视图每次 renderAll 会整块替换 innerHTML，原生 <details> 的展开态会被重置）。
    autoFixOpen: false,
    // 最近一次 boot 结果（可复制诊断：当前 screen / wizard_id / run_id / 恢复来源 / 错误）。
    bootDiag: null,
    // 整书审读「作者已知并保留」的理由草稿（按 run_id + finding_id 隔离）：
    // 校验失败或服务端拒绝后 renderAll 会重画输入框，不存草稿会让作者重敲一遍理由。
    auditDrafts: {},
    // P1-2 作者决策 / 局部修订草稿（同样按 run_id:finding_id 隔离）：
    // 选中的方案（opt-N）与「目标引文 + 替换/删除 + 预览结果」在重渲染后保留。
    auditOptionDrafts: {},
    auditRepairDrafts: {},
    // M1 显式红线 override 入口：只有导出 409 EXPORT_REDLINE_BLOCKED 后才出现（不默认勾选/不默认带字段）。
    exportOverride: null,
    // 选书前的进行中任务拦截：{ work_id, work_title, run_id, run }。
    // 非 null 时整屏只显示「有进行中的一键成书任务」+ 关闭任务按钮，不进入向导。
    activeConflict: null,
  }
  let root = null
  let boundRoot = null
  let evtSource = null
  let pollTimer = null
  let renderTimer = null
  let reauditPollTimer = null

  const $ = (sel, scope) => (scope || root || document).querySelector(sel)
  const $$ = (sel, scope) => Array.from((scope || root || document).querySelectorAll(sel))
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const val = (id) => { const el = $('#' + id); return el ? String(el.value || '').trim() : '' }
  const num = (id) => Number(val(id)) || 0
  const checked = (id) => !!(elChecked(id))
  function elChecked(id) { const el = $('#' + id); return el && el.checked }
  const money = (v) => (v === null || v === undefined || v === '' ? '未知' : `¥${v}`)

  async function api(method, path, body, { timeout = 45000 } = {}) {
    const res = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = null }
    if (!res.ok) {
      const err = new Error((data && data.error) || `请求失败（HTTP ${res.status}）`)
      err.code = data && data.code
      err.detail = data && data.detail
      err.status = res.status
      throw err
    }
    return data
  }

  // 剧情线批量操作属于主 API 路由，不在 /api/one-click-book 命名空间。
  // 统一走这一层，服务端缺路由时给作者可理解的提示，而不是抛出 undefined 函数错误。
  async function coreApi(method, path, body, { timeout = 45000 } = {}) {
    const res = await fetch('/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = null }
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || `请求失败（HTTP ${res.status}）`)
      err.code = data && data.code
      err.status = res.status
      throw err
    }
    return data
  }

  async function outlineBatch(workId, action, after) {
    const id = Number(workId) || 0
    if (!id) throw new Error('缺少作品编号，无法处理章节编排')
    if (action === 'bind') {
      const preview = await coreApi('POST', '/plotlines/auto-bind-chapters', { work_id: id, dry_run: true })
      const count = Number(preview?.updated || preview?.chapters || 0)
      if (!count) {
        notice('当前没有需要挂靠的章节，已重新检测。', 'info')
      } else if (window.confirm(`将按现有剧情线顺序挂靠 ${count} 章。已有挂靠不会覆盖，是否应用？`)) {
        await coreApi('POST', '/plotlines/auto-bind-chapters', { work_id: id, dry_run: false, fingerprint: preview.fingerprint })
        notice(`已挂靠 ${count} 章，正在重新检测。`, 'success')
      } else {
        return
      }
    } else {
      const preview = await api('POST', `/works/${encodeURIComponent(id)}/chapter-plan/generate`, { work_id: id, dry_run: true })
      const blocks = Number(preview?.blocks) || 0
      if (!blocks) {
        notice('本次范围没有缺失目标，不会调用模型。', 'info')
      } else if (window.confirm(`本次将分 ${blocks} 批生成章节目标，可能产生模型费用。是否继续？`)) {
        await api('POST', `/works/${encodeURIComponent(id)}/chapter-plan/generate`, {
          work_id: id, dry_run: false, confirmed: true, quote: preview.quote,
        })
        notice('章节目标已生成，正在重新检测。', 'success')
      } else {
        return
      }
    }
    if (typeof after === 'function') await after()
  }

  function rememberWizard(id) { try { localStorage.setItem(LS_WIZ, id) } catch (_) {} }
  function rememberRun(id) { try { localStorage.setItem(LS_RUN, id) } catch (_) {} }
  function forgetAll() { try { localStorage.removeItem(LS_WIZ); localStorage.removeItem(LS_RUN) } catch (_) {} }

  function cleanup() {
    if (evtSource) { try { evtSource.close() } catch (_) {} evtSource = null }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    if (reauditPollTimer) { clearTimeout(reauditPollTimer); reauditPollTimer = null }
  }

  function notice(text, kind, action) { S.notice = text ? { text, kind: kind || 'info', action: action || null } : null }
  // 占位章节（PLACEHOLDER_CHAPTERS_NOT_ACKED）的「去补齐」跳转：
  // 新作品向导有「剧情」步骤（plot）可生成章节计划；已有作品向导没有剧情步骤，
  // 本章目标写在主界面「故事设计 → 细纲」里，就跳到细纲（detail）。
  function placeholderJumpAction() {
    if (!S.wizard) return null
    const steps = stepsOf()
    if (steps.includes('plot')) return { label: '去剧情步骤生成章节计划', ocbv: 'goto-step-name', stepName: 'plot' }
    return { label: '去细纲填写本章目标', ocbv: 'goto-step-name', stepName: 'detail' }
  }
  function fail(e) {
    S.error = { message: e && e.message ? e.message : String(e), code: e && e.code ? e.code : '' }
    notice(S.error.message + (S.error.code ? `（${S.error.code}）` : ''), 'error',
      S.error.code === 'PLACEHOLDER_CHAPTERS_NOT_ACKED' ? placeholderJumpAction() : null)
  }

  // ── 进行中任务拦截（选书前）─────────────────────────────────────────────
  // 真值来自服务端 active_work_id（work-options 的 active_run），不在前端按状态名猜：
  // BLOCKED / PAUSED / EXPORT_READY 都仍占着作品锁，新运行会在最终确认时才报 WORK_RUN_ACTIVE。
  const RUN_STATUS_TEXT = {
    PLAN_READY: '已排队，等待启动', RUNNING: '运行中', PAUSED: '已暂停', BLOCKED: '已阻塞',
    EXPORT_READY: '已到导出准备（尚未结束）', EXPORTING: '导出中',
    CHAPTER_CONTEXT: '运行中（上下文）', BLUEPRINT: '运行中（蓝图）', PROSE_GENERATION: '运行中（正文）',
    REDLINE_SCAN: '运行中（红线）', CONTINUITY_CHECK: '运行中（连续性）', QUALITY_CHECK: '运行中（质检）',
    REPAIRING: '运行中（修复）', STATE_PROPOSAL: '运行中（状态提案）', CHAPTER_COMMIT: '运行中（提交）',
    FINAL_REVIEW: '运行中（最终复核）',
  }
  function runStatusLabel(status) { return RUN_STATUS_TEXT[String(status || '')] || String(status || '进行中') }
  function activeRunOf(work) {
    const run = work && work.active_run
    return run && run.run_id ? run : null
  }
  function conflictFrom(work, run) {
    return {
      work_id: Number((work && work.work_id) || (run && run.work_id) || 0) || 0,
      work_title: (work && work.title) || '',
      run_id: String((run && run.run_id) || ''),
      run: run || {},
    }
  }
  function activeConflictWork() {
    const c = S.activeConflict || {}
    const works = (S.workOptions && S.workOptions.works) || []
    return works.find((w) => Number(w.work_id) === Number(c.work_id)) || null
  }
  function renderActiveRunConflict() {
    const c = S.activeConflict || {}
    const run = c.run || {}
    const runId = String(c.run_id || run.run_id || '')
    const title = c.work_title || (Number(c.work_id) > 0 ? `#${c.work_id}` : '该作品')
    const total = Number(run.chapters_total) || 0
    const done = Number(run.chapters_done) || 0
    const status = String(run.status || '')
    const stage = String(run.stage || '')
    return `<section class="ocbv-card" id="ocbv-active-run-conflict">
      <h2>有进行中的一键成书任务</h2>
      <div class="ocbv-notice bad">作品《${esc(title)}》已有一个进行中的一键成书任务，已停止进入向导。请先关闭它，再重新选择这本书开始成书。</div>
      <div class="ocbv-grid3">
        <div class="ocbv-metric"><span>进行中的任务</span><strong><code>${esc(runId || '未知')}</code></strong></div>
        <div class="ocbv-metric"><span>当前状态</span><strong>${esc(runStatusLabel(status))}</strong>${status ? `<span class="ocbv-muted">${esc(status)}</span>` : ''}</div>
        <div class="ocbv-metric"><span>进度</span><strong>${total > 0 ? `${esc(done)} / ${esc(total)} 章` : '—'}</strong>${stage ? `<span class="ocbv-muted">${esc(stage)}</span>` : ''}</div>
      </div>
      <p class="ocbv-muted">「关闭该任务」会取消这个进行中的运行并释放作品；已提交的章节会保留，不再发起新的付费调用。暂停或阻塞中的任务也要先关闭，才能重新开始成书。</p>
      <div class="ocbv-actions">
        <button class="btn primary" data-ocbv="close-active-run" data-run-id="${esc(runId)}" data-work-id="${esc(c.work_id || '')}" ${S.busy || !runId ? 'disabled' : ''}>关闭该任务（取消运行）</button>
        <button class="btn secondary" data-ocbv="dismiss-conflict">返回入口</button>
      </div>
    </section>`
  }
  async function showConflictFromError(e) {
    const detail = (e && e.detail) || {}
    const workId = Number(detail.work_id) || Number((S.wizard && S.wizard.work_id) || S.workId || 0) || 0
    const existingRunId = String(detail.existing_run_id || '')
    let work = null
    let run = null
    try {
      await loadWorkOptions()
      work = ((S.workOptions && S.workOptions.works) || []).find((w) => Number(w.work_id) === workId) || null
      run = activeRunOf(work)
    } catch (_) { /* 读不到列表时仍用错误里的 run_id 给出关闭入口 */ }
    if (!run && existingRunId) {
      try {
        const d = await api('GET', `/runs/${encodeURIComponent(existingRunId)}`)
        run = (d && d.run) || null
      } catch (_) {}
    }
    if (!run) run = { run_id: existingRunId, status: '' }
    S.activeConflict = conflictFrom(work, { ...run, run_id: run.run_id || existingRunId })
    S.error = null
    notice(null)
    renderAll()
  }
  async function guardWorkHasNoActiveRun(workId) {
    await loadWorkOptions()
    const work = ((S.workOptions && S.workOptions.works) || []).find((w) => Number(w.work_id) === Number(workId))
    const run = activeRunOf(work)
    if (!run) return true
    S.activeConflict = conflictFrom(work, run)
    notice(null)
    renderAll()
    return false
  }

  // ── 启动 / 恢复 ─────────────────────────────────────────────────────────
  async function boot() {
    S.busy = true
    renderAll()
    const diag = {
      started_at: new Date().toISOString(), stored_run_id: '', stored_wizard_id: '',
      result: 'pending', screen: '', wizard_id: '', run_id: '', run_status: '', error: '',
    }
    const finishDiag = (extra = {}) => {
      Object.assign(diag, extra)
      diag.screen = S.screen
      S.bootDiag = { ...diag }
      return S.bootDiag
    }
    try {
      S.workOptions = await api('GET', '/work-options')
      S.workId = S.workId || null
      let runId = null
      let wizardId = null
      try { runId = localStorage.getItem(LS_RUN) } catch (_) {}
      try { wizardId = localStorage.getItem(LS_WIZ) } catch (_) {}
      diag.stored_run_id = runId || ''
      diag.stored_wizard_id = wizardId || ''
      if (runId) {
        try {
          const d = await api('GET', `/runs/${encodeURIComponent(runId)}`)
          S.run = d.run
          S.detail = d
          S.events = d.events || []
          if (d.run.status === 'EXPORT_READY' || d.run.status === 'COMPLETED') {
            await loadPreview()
            setScreen('complete')
          } else {
            setScreen('run')
            attachLive()
          }
          notice('已恢复上次运行（刷新/重启后仍可继续）', 'success')
          finishDiag({ result: 'restored_run', run_id: String(d.run.run_id || runId), run_status: String(d.run.status || '') })
          return
        } catch (e) {
          if (e.status !== 404) throw e
          try { localStorage.removeItem(LS_RUN) } catch (_) {}
          diag.error = `stored run ${runId} 不存在（404），已清除`
        }
      }
      if (wizardId) {
        try {
          const d = await api('GET', `/wizard/${encodeURIComponent(wizardId)}`)
          S.wizard = d.wizard
          const steps = stepsOf()
          const idx = steps.indexOf(S.wizard.current_step)
          S.stepIndex = idx >= 0 ? idx : 0
          S.preflight = S.wizard.preflight || null
          S.estimate = S.wizard.estimate || null
          // 恢复的向导若指向一部仍有进行中任务的作品：先给提醒 + 关闭任务按钮，不直接露出向导流程。
          if (S.wizard.mode === 'existing' && S.wizard.work_id) {
            const work = ((S.workOptions && S.workOptions.works) || []).find((w) => Number(w.work_id) === Number(S.wizard.work_id))
            const active = activeRunOf(work)
            if (active) {
              S.activeConflict = conflictFrom(work, active)
              setScreen('wizard')
              notice(null)
              finishDiag({ result: 'restored_wizard_active_run', wizard_id: String(S.wizard.wizard_id || wizardId), run_id: String(active.run_id || '') })
              return
            }
          }
          setScreen('wizard')
          notice('已恢复上次向导：设置已保存在服务端', 'success')
          finishDiag({ result: 'restored_wizard', wizard_id: String(S.wizard.wizard_id || wizardId) })
          return
        } catch (e) {
          if (e.status !== 404) throw e
          try { localStorage.removeItem(LS_WIZ) } catch (_) {}
          diag.error = `${diag.error ? `${diag.error}；` : ''}stored wizard ${wizardId} 不存在（404），已清除`
        }
      }
      setScreen('landing')
      finishDiag({ result: 'landing' })
    } catch (e) {
      fail(e)
      setScreen('landing')
      finishDiag({ result: 'error', error: String(e?.message || e), error_code: String(e?.code || '') })
    } finally {
      S.busy = false
      renderAll()
    }
  }

  function setScreen(screen) { S.screen = screen }

  /** 可复制的前端状态诊断：只看界面状态与最近一次 boot 结果，不含正文、prompt 或密钥。 */
  function diagText() {
    const run = S.run || (S.detail && S.detail.run) || {}
    let lsRun = ''
    let lsWiz = ''
    try { lsRun = localStorage.getItem(LS_RUN) || '' } catch (_) {}
    try { lsWiz = localStorage.getItem(LS_WIZ) || '' } catch (_) {}
    return JSON.stringify({
      screen: S.screen || '',
      wizard_id: String((S.wizard && S.wizard.wizard_id) || lsWiz || ''),
      run_id: String(run.run_id || lsRun || ''),
      run_status: String(run.status || ''),
      busy: S.busy === true,
      last_error: S.error ? { code: S.error.code || '', message: S.error.message || '' } : null,
      last_boot: S.bootDiag || null,
    }, null, 2)
  }

  function renderDiagBlock() {
    return `<details class="ocbv-details" data-ocbv-diag><summary>状态诊断（可复制）</summary>
      <pre class="ocbv-muted" data-ocbv-diag-text>${esc(diagText())}</pre>
      <button class="btn small secondary" data-ocbv="copy-diag">复制状态诊断</button>
    </details>`
  }

  async function copyDiag() {
    const text = diagText()
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand && document.execCommand('copy')
        document.body.removeChild(ta)
        if (!ok) throw new Error('浏览器不允许写入剪贴板')
      }
      notice('状态诊断已复制到剪贴板（仅界面状态与 boot 结果，不含正文/密钥）', 'success')
    } catch (e) {
      notice(`复制失败：${String(e?.message || e)}——可手动选中「状态诊断」里的文本复制`, 'warn')
    }
    renderAll()
  }

  function stepsOf() { return S.wizard && S.wizard.mode === 'existing' ? EXISTING_STEPS : NEW_STEPS }

  async function loadWorkOptions() { S.workOptions = await api('GET', '/work-options') }

  // ── 渲染骨架 ───────────────────────────────────────────────────────────
  function renderAll() {
    if (!root) return
    if (!root.classList.contains('ocbv')) root.classList.add('ocbv')
    const body = S.activeConflict ? renderActiveRunConflict()
      : S.screen === 'landing' ? renderLanding()
        : S.screen === 'wizard' ? renderWizard()
          : S.screen === 'run' ? renderRun()
            : renderComplete()
    root.innerHTML = `
      <div class="ocbv-shell">
        <header class="ocbv-head">
          <div>
            <div class="ocbv-kicker">NOVEL STUDIO · AUTOPILOT</div>
            <h1>一键成书</h1>
            <p class="ocbv-sub">一次设置、一次授权，逐章完成：上下文 → 蓝图 → 正文 → 质检 → 提案 → 提交。所有硬门禁与预算边界都不跳过。</p>
          </div>
          <div class="ocbv-head-actions">
            ${S.screen !== 'landing' ? '<button class="btn small secondary" data-ocbv="home">← 返回入口</button>' : ''}
            ${S.run ? `<span class="ocbv-chip">运行 ${esc(S.run.run_id)}</span>` : ''}
            <span class="ocbv-chip" id="ocbv-pricing-chip">${esc(S.workOptions && S.workOptions.pricing ? '价格表 ' + S.workOptions.pricing.version : '')}</span>
            <button class="btn small secondary" data-ocbv="copy-diag" title="复制当前 screen / wizard_id / run_id / 最近一次 boot 结果（不含正文或密钥）">复制状态诊断</button>
          </div>
        </header>
        ${S.notice ? `<div class="ocbv-notice ${esc(S.notice.kind)}">${esc(S.notice.text)}${S.notice.action ? ` <button class="btn small secondary" data-ocbv="${esc(S.notice.action.ocbv)}"${S.notice.action.stepName ? ` data-step-name="${esc(S.notice.action.stepName)}"` : ''}>${esc(S.notice.action.label)}</button>` : ''}</div>` : ''}
        <main class="ocbv-main">${body}${renderDiagBlock()}</main>
      </div>`
    bindAll()
  }

  function renderLanding() {
    const works = (S.workOptions && S.workOptions.works) || []
    const channels = (S.workOptions && S.workOptions.channels) || {}
    const configs = (S.workOptions && S.workOptions.configs) || []
    const usableConfigs = configs.filter((c) => c.usable)
    const currentWork = S.workId ? works.find((w) => w.work_id === Number(S.workId)) : null
    const currentActive = currentWork ? activeRunOf(currentWork) : null
    return `
      <section class="ocbv-card">
        <h2>1. 作品通道</h2>
        <p class="ocbv-muted">新建作品从零开始；已有作品先做确定性完整性检测，再补齐缺失项。</p>
        ${currentWork ? `
          <div class="ocbv-notice info">当前作品：<strong>${esc(currentWork.title)}</strong>（#${currentWork.work_id}）
            ${currentActive ? `<span class="ocbv-status warn">有进行中的一键成书任务 · ${esc(currentActive.run_id)}</span>` : ''}
            <button class="btn small primary" data-ocbv="pick-work" data-work-id="${currentWork.work_id}">${currentActive ? '查看并关闭进行中的任务' : '用当前作品开始（先做检测）'}</button>
          </div>` : ''}
        <div class="ocbv-grid2">
          <div class="ocbv-choice" data-ocbv="new-work">
            <strong>新建作品</strong>
            <span>从作品名称开始，逐步填写设定、角色、剧情线与文风；确认前不会创建空作品。</span>
            <button class="btn primary" data-ocbv="new-work">新建作品并开始</button>
          </div>
          <div class="ocbv-choice">
            <strong>已有作品（${works.length}）</strong>
            <span>直接选一部正式作品；先扫描结构/设定/剧情状态，再补齐。</span>
            ${works.length === 0 ? '<p class="ocbv-muted">还没有作品。先新建一个。</p>' : `
              <div class="ocbv-work-list">
                ${works.map((w) => {
                  const ar = activeRunOf(w)
                  return `
                  <button class="ocbv-work" data-ocbv="pick-work" data-work-id="${w.work_id}">
                    <span class="ocbv-work-title">${esc(w.title)} <em>#${w.work_id}</em></span>
                    <span class="ocbv-work-meta">${w.volumes} 卷 · ${w.chapters} 章（正文 ${w.with_content}） · ${w.characters} 角色 · ${w.world_entries} 设定 · ${w.plotlines} 剧情线 · 未闭合伏笔 ${w.open_foreshadows}</span>
                    <span class="ocbv-work-meta">${w.story_state_enabled ? '故事状态已启用' : '故事状态未启用'} · ${w.ai_route && w.ai_route.ok ? `路由：${esc(w.ai_route.config_name || '')} / ${esc(w.ai_route.model || '')}` : `无可用路由（${esc((w.ai_route && w.ai_route.reason) || 'NO_ROUTE')}）`}</span>
                    ${ar ? `<span class="ocbv-work-meta"><span class="ocbv-status warn">有进行中的一键成书任务 · ${esc(ar.run_id)} · ${esc(runStatusLabel(ar.status))}</span></span>` : ''}
                  </button>`
                }).join('')}
              </div>`}
          </div>
        </div>
      </section>

      <section class="ocbv-card">
        <h2>2. AI 执行通道</h2>
        <div class="ocbv-grid3">
          <label class="ocbv-field"><span>通道</span>
            <select id="ocbv-channel">
              <option value="auto">自动选择（按现有模型路由）</option>
              <option value="direct">直连流式</option>
              <option value="harness" ${channels.harness && channels.harness.available ? '' : 'disabled'}>DeepSeek Harness${channels.harness && channels.harness.available ? '' : '（不可用）'}</option>
            </select>
          </label>
          <label class="ocbv-field"><span>API 配置</span>
            <select id="ocbv-config">
              <option value="">自动（用模型路由）</option>
              ${usableConfigs.map((c) => `<option value="${c.id}">${esc(c.name)} · ${esc(c.model)} · ${esc(c.base_url_host || '')}</option>`).join('')}
            </select>
          </label>
          <div class="ocbv-field"><span>说明</span>
            <p class="ocbv-muted">模型 / 推理强度 / 价格全部由服务端配置与策略读取；浏览器不提交 provider 地址或 Key。</p>
          </div>
        </div>
        <p class="ocbv-muted">直连与 Harness 都会复用同一份服务端上下文装配与 usage 记账。Harness 不回传 token usage 时，实际费用会如实显示为未知。</p>
      </section>

      <!-- 启动做成常驻底栏：这是整页唯一的出口，滚到哪都在手边（原来在第 3 节里，要滚到底才看见） -->
      <div class="ocbv-launch-bar">
        <span class="ocbv-launch-sum">向导会逐步保存到服务端；刷新浏览器或重启服务后仍可恢复。</span>
        <span class="grow"></span>
        <button class="btn secondary" data-ocbv="resume-last" ${S.workOptions ? '' : 'disabled'}>恢复上次向导 / 运行</button>
        <button class="btn primary" data-ocbv="new-work">新建作品并开始向导</button>
      </div>`
  }

  function renderWizard() {
    const steps = stepsOf()
    const idx = Math.min(Math.max(0, S.stepIndex), steps.length - 1)
    const step = steps[idx]
    const meta = {
      name: '给作品起名（必填）', basis: '基础设定', world: '世界观与设定', cast: '角色与关系',
      plot: '剧情线与大纲', style: '文风与编辑规则', automation: '自动托管策略',
      confirm: '预计费用与最终确认', work: '选择作品', preflight: '完整性检测',
    }
    const nav = steps.map((s, i) => `
      <button class="ocbv-step ${i === idx ? 'active' : ''} ${i < idx ? 'done' : ''}" data-ocbv="goto-step" data-step-index="${i}" title="${esc(STEP_TITLES[s])}">
        <i>${i + 1}</i><span>${esc(STEP_TITLES[s])}</span>
      </button>`).join('')
    let body = ''
    if (step === 'name') body = formName()
    else if (step === 'basis') body = formBasis()
    else if (step === 'world') body = formWorld()
    else if (step === 'cast') body = formCast()
    else if (step === 'plot') body = formPlot()
    else if (step === 'style') body = formStyle()
    else if (step === 'automation') body = formAutomation()
    else if (step === 'confirm') body = formConfirm()
    else if (step === 'work') body = formWorkSelect()
    else if (step === 'preflight') body = formPreflight()
    return `
      <nav class="ocbv-steps" aria-label="向导步骤">${nav}</nav>
      <section class="ocbv-card">
        <div class="ocbv-step-head">
          <h2>${idx + 1}. ${esc(meta[step] || STEP_TITLES[step])}</h2>
          <span class="ocbv-muted">${esc(STEP_TITLES[step] || '')}</span>
        </div>
        ${step === 'basis' ? '<div class="ocbv-actions ocbv-actions-top"><button class="btn primary" data-ocbv="next-step">保存基础设定并进入下一步</button></div>' : ''}
        ${body}
        <div class="ocbv-actions">
          <button class="btn secondary" data-ocbv="prev-step" ${idx === 0 ? 'disabled' : ''}>上一步</button>
          ${step === 'confirm'
            ? '<button class="btn primary" data-ocbv="confirm-run">最终确认并开始成书</button>'
            : step === 'preflight'
              ? '<button class="btn primary" data-ocbv="scan-preflight">重新检测</button><button class="btn primary" data-ocbv="next-step">下一步</button>'
              : '<button class="btn primary" data-ocbv="next-step">下一步</button>'}
          <button class="btn ghost" data-ocbv="save-exit">保存并退出</button>
        </div>
      </section>`
  }

  // ── 各步骤表单 ─────────────────────────────────────────────────────────
  function d() { return (S.wizard && S.wizard.data) || {} }
  function fieldText(id, label, value, attrs = '') {
    return `<label class="ocbv-field"><span>${esc(label)}</span><input id="${id}" value="${esc(value || '')}" ${attrs}></label>`
  }
  function fieldArea(id, label, value, rows = 3, attrs = '') {
    return `<label class="ocbv-field"><span>${esc(label)}</span><textarea id="${id}" rows="${rows}" ${attrs}>${esc(value || '')}</textarea></label>`
  }

  function formName() {
    const n = d().name || {}
    return `
      <div class="ocbv-grid2">
        ${fieldText('ocbv-name-title', '作品名称（必填）', n.title, 'placeholder="例如：雾城档案" autofocus')}
        ${fieldText('ocbv-name-subtitle', '副标题（可选）', n.subtitle)}
        ${fieldText('ocbv-name-genre', '类型 / 题材', n.genre, 'placeholder="悬疑 / 东方奇幻 / 都市"')}
        ${fieldText('ocbv-name-language', '写作语言', n.language || 'zh-CN')}
        ${fieldText('ocbv-name-audience', '目标读者', n.audience)}
        ${fieldText('ocbv-name-premise', '一句话 premise', n.premise)}
      </div>
      ${fieldArea('ocbv-name-goal', '总体目标（主题 / 主线冲突 / 结局期待）', n.goal, 4)}
      <p class="ocbv-muted">作品名称为空时不会创建作品、不会调用 AI。</p>`
  }

  function formBasis() {
    const b = d().basis || {}
    return `
      <div class="ocbv-grid2">
        ${fieldText('ocbv-basis-era', '世界时代', b.era)}
        ${fieldText('ocbv-basis-geography', '地理空间', b.geography)}
        ${fieldText('ocbv-basis-society', '社会规则', b.society)}
        ${fieldText('ocbv-basis-rules', '超自然 / 科技规则', b.rules)}
        ${fieldText('ocbv-basis-pov', '叙事视角', b.pov, 'placeholder="第三人称限知"')}
        ${fieldText('ocbv-basis-person', '人称', b.person)}
        ${fieldText('ocbv-basis-scale', '故事尺度', b.scale)}
        ${fieldText('ocbv-basis-taboos', '禁止事项', b.taboos)}
        ${fieldText('ocbv-basis-total', '预计总章节数', b.total_chapters ?? 12, 'type="number" min="1" max="500"')}
        ${fieldText('ocbv-basis-volumes', '卷数', b.volumes ?? 1, 'type="number" min="1" max="50"')}
        ${fieldText('ocbv-basis-wmin', '每章最少字数', b.words_min ?? 1800, 'type="number" min="300" max="20000"')}
        ${fieldText('ocbv-basis-wmax', '每章最多字数', b.words_max ?? 2600, 'type="number" min="300" max="20000"')}
      </div>
      <label class="ocbv-check"><input type="checkbox" id="ocbv-basis-variance" ${b.allow_variance !== false ? 'checked' : ''}> 允许章节长度浮动</label>`
  }

  function rowsToHtml(rows, columns, kind) {
    return rows.map((row, i) => `<div class="ocbv-row" data-row="${kind}" data-index="${i}">
      ${columns.map((col) => `<label class="ocbv-field"><span>${esc(col.label)}</span>${col.textarea
        ? `<textarea data-field="${col.key}" rows="${col.rows || 2}">${esc(row[col.key] || '')}</textarea>`
        : `<input data-field="${col.key}" value="${esc(row[col.key] || '')}" ${col.attrs || ''}>`}</label>`).join('')}
      <button class="btn small ghost" data-ocbv="remove-row" data-kind="${kind}" data-index="${i}">移除</button>
    </div>`).join('')
  }
  const WORLD_COLS = [
    { key: 'title', label: '标题' }, { key: 'content', label: '内容', textarea: true, rows: 3 },
    { key: 'keywords', label: '关键词' }, { key: 'priority', label: '优先级', attrs: 'type="number" min="0" max="100"' },
  ]
  const CAST_COLS = [
    { key: 'name', label: '姓名' }, { key: 'aliases', label: '别名' }, { key: 'identity', label: '身份' },
    { key: 'personality', label: '性格', textarea: true, rows: 2 }, { key: 'goal', label: '目标', textarea: true, rows: 2 },
    { key: 'background', label: '背景', textarea: true, rows: 2 }, { key: 'status', label: '当前状态' },
    { key: 'faction', label: '阵营' }, { key: 'knowledge', label: '知道什么', textarea: true, rows: 2 },
    { key: 'must_not_know', label: '不能知道', textarea: true, rows: 2 }, { key: 'relations', label: '关系（A→B:关系）', textarea: true, rows: 2 },
  ]
  const LINE_COLS = [
    { key: 'title', label: '线名' }, { key: 'kind', label: '类型（main/sub）' }, { key: 'goal', label: '目标', textarea: true, rows: 2 },
    { key: 'start', label: '起点' }, { key: 'midpoint', label: '中段转折' }, { key: 'end', label: '终点' },
    { key: 'conflict', label: '关键冲突' }, { key: 'foreshadow', label: '伏笔' }, { key: 'payoff_chapter', label: '计划回收点' },
  ]
  const CHAPTER_COLS = [
    { key: 'index', label: '序号', attrs: 'type="number" min="1"' }, { key: 'title', label: '章节标题' },
    { key: 'goal', label: '本章目标', textarea: true, rows: 2 }, { key: 'must_include', label: '必须发生的情节点', textarea: true, rows: 2 },
    { key: 'hook', label: '章末钩子' }, { key: 'target_words', label: '目标字数', attrs: 'type="number" min="0" max="20000"' },
  ]

  function candidatePanel(kind) {
    if (!S.candidates || S.candidates.kind !== kind) return ''
    const c = S.candidates
    return `<div class="ocbv-candidates">
      <div class="ocbv-candidate-head"><strong>AI 候选（${esc(kind)}）</strong><span class="ocbv-muted">${esc(c.model || '')} · 来源 ${esc(c.source || 'model')} · ${c.usage && c.usage.cost_known ? '费用 ' + money(c.usage.cost_cny) : '费用未知'}</span></div>
      <p class="ocbv-muted">候选**不会**自动写入正典。勾选后点「确认写入」才会进正式作品。</p>
      <pre class="ocbv-json">${esc(JSON.stringify(c.candidates, null, 2))}</pre>
      <button class="btn primary" data-ocbv="apply-candidates" data-kind="${esc(kind)}">确认写入 ${c.candidates.length} 条候选</button>
      <button class="btn ghost" data-ocbv="discard-candidates">放弃候选</button>
    </div>`
  }

  function formWorld() {
    const world = d().world || []
    return `
      <div id="ocbv-world-rows">${rowsToHtml(world, WORLD_COLS, 'world')}</div>
      <button class="btn secondary" data-ocbv="add-row" data-kind="world">+ 添加设定</button>
      <button class="btn secondary" data-ocbv="suggest" data-kind="world" ${S.busy ? 'disabled' : ''}>AI 补全设定（生成候选）</button>
      ${candidatePanel('world')}`
  }

  function formCast() {
    const cast = d().cast || []
    return `
      <div id="ocbv-cast-rows">${rowsToHtml(cast, CAST_COLS, 'cast')}</div>
      <button class="btn secondary" data-ocbv="add-row" data-kind="cast">+ 添加角色</button>
      <button class="btn secondary" data-ocbv="suggest" data-kind="characters" ${S.busy ? 'disabled' : ''}>AI 生成角色候选</button>
      ${candidatePanel('characters')}`
  }

  // 章节计划超过这个条数就改成**只读紧凑表**：240 章的编辑行（每章 6 个输入框）会把 DOM 撑爆，
  // 而且这种大表提交回去等于用"屏幕上的值"整体覆盖服务端计划（浅合并下会把刚生成的 goal 清掉）。
  const PLAN_COMPACT_LIMIT = 40
  // 与服务端 PLAN_BLOCK_SIZE 同一口径（每块 12 章）；只用于"约几次调用"的显示，不参与扣费判断。
  const PLAN_BLOCK_SIZE = 12

  function planGapOf() {
    const plan = (d().plot || {})
    const chapters = Array.isArray(plan.chapters) ? plan.chapters : []
    const total = Math.max(
      Number((d().basis || {}).total_chapters) || 0,
      chapters.length,
    )
    const withGoal = chapters.filter((c) => String(c.goal || '').trim()).length
    const missing = Math.max(0, total - withGoal)
    // 块数按"缺口章数 / 每块章数"估算：真实分块由服务端按剧情线位置算，这里只回答"大概几次调用"。
    const calls = missing > 0 ? Math.ceil(missing / PLAN_BLOCK_SIZE) : 0
    return { total, withGoal, missing, calls, compact: chapters.length > PLAN_COMPACT_LIMIT, chapters }
  }

  function compactChapterTable(chapters) {
    const shown = chapters.slice(0, 20)
    const rows = shown.map((c) => `<tr>
      <td>${esc(c.index)}</td><td>${esc(c.title || '')}</td>
      <td>${esc(String(c.goal || '').slice(0, 60))}</td><td>${esc(c.plotline_title || '')}</td>
    </tr>`).join('')
    return `<div class="ocbv-notice info">章节计划共 <strong>${chapters.length}</strong> 章：为免页面卡顿，这里只读展示前 ${shown.length} 章（完整计划由服务端保管，确认运行时按它执行）。</div>
      <table class="ocbv-readonly-table">
        <thead><tr><th>章号</th><th>标题</th><th>本章目标（截取）</th><th>所属剧情线</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`
  }

  function formPlot() {
    const p = d().plot || {}
    const gap = planGapOf()
    const gapLine = gap.total > 0
      ? `已生成 ${gap.withGoal}/${gap.total} 章的「本章目标」${gap.missing > 0 ? `；还有 ${gap.missing} 章没有目标，运行时按占位章节浓缩（本章边界与越界拦截对它们不生效）` : ''}`
      : '还没有章节数：先在上面「预计总章节数」填好，再生成章节计划。'
    const planButton = `<button class="btn primary" data-ocbv="plan-chapters" ${(S.busy || !gap.total) ? 'disabled' : ''}>${gap.calls > 0 ? `按剧情线生成章节计划（约 ${gap.calls} 次调用）` : '章节计划已齐（重新生成请点 force 走 API）'}</button>`
    const chapterBlock = gap.compact
      ? compactChapterTable(gap.chapters)
      : `<div id="ocbv-chapter-rows">${rowsToHtml(p.chapters || [], CHAPTER_COLS, 'chapters')}</div>
         <button class="btn secondary" data-ocbv="add-row" data-kind="chapters">+ 添加章节</button>`
    return `
      <h3>剧情线</h3>
      <div id="ocbv-line-rows">${rowsToHtml(p.lines || [], LINE_COLS, 'lines')}</div>
      <button class="btn secondary" data-ocbv="add-row" data-kind="lines">+ 添加剧情线</button>
      <h3>章节大纲</h3>
      <div class="ocbv-notice ${gap.missing > 0 ? 'warn' : 'info'}">${esc(gapLine)}</div>
      <div class="ocbv-actions">${planButton}</div>
      ${chapterBlock}
      <button class="btn secondary" data-ocbv="suggest" data-kind="plotlines" ${S.busy ? 'disabled' : ''}>AI 生成剧情线候选</button>
      <button class="btn secondary" data-ocbv="suggest" data-kind="outline" ${S.busy ? 'disabled' : ''}>AI 生成章节大纲候选</button>
      ${candidatePanel('plotlines')}${candidatePanel('outline')}`
  }

  function formStyle() {
    const st = d().style || {}
    return `
      <div class="ocbv-grid2">
        ${fieldText('ocbv-style-narrative', '叙事风格', st.narrative_style)}
        ${fieldText('ocbv-style-syntax', '句式', st.syntax)}
        ${fieldText('ocbv-style-dialogue', '对话比例', st.dialogue_ratio, 'placeholder="30%"')}
        ${fieldText('ocbv-style-pace', '节奏', st.pace)}
        ${fieldText('ocbv-style-keep', '需要保留的作者特征', st.keep_features)}
        ${fieldText('ocbv-style-banned-ai', '禁止的 AI 腔表达', st.banned_ai_phrases, 'placeholder="逗号分隔"')}
        ${fieldText('ocbv-style-banned-words', '禁止的词汇', st.banned_words, 'placeholder="逗号分隔"')}
        ${fieldText('ocbv-style-positive', '正向文风', st.style_positive)}
      </div>
      ${fieldArea('ocbv-style-samples', '作者样文（只作风格证据，不进事实）', st.samples, 4)}
      ${fieldArea('ocbv-style-intent', '作者意图', st.author_intent, 3)}
      ${S.wizard && S.wizard.mode === 'existing'
        ? '<p class="ocbv-muted">已有作品：未填写的项沿用作品现有设置；填写的项用于本次运行的提示词与红线约束，不回写作品设置（避免向导顺手改掉作者已调好的文风）。</p>'
        : '<p class="ocbv-muted">新作品：这些设置会在最终确认时写入正式作品（正向文风 / 红线 / 样文 / 作者意图）。</p>'}
      <div class="ocbv-grid3">
        <label class="ocbv-check"><input type="checkbox" id="ocbv-style-review" ${st.auto_review ? 'checked' : ''}> 启用 AI 审稿（额外调用）</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-style-repair" ${st.auto_repair !== false ? 'checked' : ''}> 启用自动修复</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-style-partial" ${st.allow_partial_rewrite !== false ? 'checked' : ''}> 允许局部重写</label>
      </div>`
  }

  function formAutomation() {
    const a = d().automation || {}
    const on = (v, dflt) => (v === undefined ? dflt : v)
    // 上限必须取服务端真值（wizardView.budget_cap_cny），不能写死：旧版输入框是 max="10000"，
    // 作者填 10 元保存后被服务端静默截成 2 元，界面上看不出任何变化（2026-12-13 实测）。
    const cap = Number(S.wizard && S.wizard.budget_cap_cny) > 0 ? Number(S.wizard.budget_cap_cny) : 2
    // 硬上限（100 元，代码常量）：输入框的上界必须是它而不是当前上限——
    // 否则作者根本填不出"大于当前上限"的数字，金额级确认这条路径就永远走不到。
    const hard = Number(S.wizard && S.wizard.hard_cap_cny) > 0 ? Number(S.wizard.hard_cap_cny) : 100
    // 上一次保存被打回（400）时用草稿值回显，避免作者重填。
    const draftCny = S.budgetDraft && Number(S.budgetDraft.cny) > 0 ? Number(S.budgetDraft.cny) : null
    const signedCny = draftCny !== null ? draftCny : (Number(a.budget_cny) > 0 ? Number(a.budget_cny) : 2)
    // 超过当前生效上限 → 必须当场展开金额级确认块（勾了才允许放大）。
    const overCap = signedCny > cap
    const ackChecked = overCap && S.budgetDraft ? S.budgetDraft.ack === true : false
    // 已保存的值高于当前生效上限（上限被调小过、或是别的窗口改过）：如实说明它会被怎么对待，
    // 而不是像旧版那样写死一句"会按上限截断"——现在取决于有没有金额级确认。
    const staleBudget = Number(a.budget_cny) > cap
      ? `<div class="ocbv-notice warn">当前保存的费用上限 ${esc(a.budget_cny)} 元高于现在的生效上限 ${esc(cap)} 元${a.budget_ack_cny ? `（已有 ${esc(a.budget_ack_cny)} 元的金额级确认）` : '（没有对应的金额级确认：会被按生效上限执行）'}。</div>`
      : ''
    const saveWarnings = (S.stepWarnings || []).map((w) => `<div class="ocbv-notice warn">${esc(w)}</div>`).join('')
    return `
      <div class="ocbv-grid3">
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-empty" ${on(a.generate_empty_chapters, true) ? 'checked' : ''}> 自动生成全部空章节</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-skip" ${on(a.skip_existing_content, true) ? 'checked' : ''}> 跳过已有正文</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-overwrite" ${a.overwrite_existing_content ? 'checked' : ''}> 允许覆盖已有正文</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-propose-events" ${on(a.auto_propose_events, true) ? 'checked' : ''}> 自动生成事件提案</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-commit-events" ${a.auto_commit_events ? 'checked' : ''}> 自动提交事件提案（进正典）</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-propose-memory" ${on(a.auto_propose_memory, true) ? 'checked' : ''}> 自动生成记忆提案</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-commit-memory" ${a.auto_commit_memory ? 'checked' : ''}> 自动提交记忆提案（进正典）</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-repair" ${on(a.auto_repair, true) ? 'checked' : ''}> 允许自动修复</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-review" ${a.review_enabled ? 'checked' : ''}> 每章 AI 审稿（提交前语义复核；major 硬伤会阻断修复）</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-pause" ${on(a.pause_near_budget, true) ? 'checked' : ''}> 接近预算上限时自动暂停</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-export" ${on(a.enter_export_ready, true) ? 'checked' : ''}> 门禁通过后进入导出准备</label>
        <!-- 整书一致性审读：默认关闭；collectCurrentStep 显式提交 book_audit_enabled（勾选 true / 取消 false）——
             服务端 automation 是浅合并，显式 false 才能清掉已保存的 true；只有 true 才进 consent flags / 估算。 -->
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-book-audit" ${a.book_audit_enabled ? 'checked' : ''}> 整书一致性审读（完成后多一次调用，只报告不自动改文）</label>
      </div>
      <div class="ocbv-grid3">
        ${fieldText('ocbv-auto-range-from', '只生成章节范围：从', a.chapter_range ? a.chapter_range.from : '', 'type="number" min="1" max="500"')}
        ${fieldText('ocbv-auto-range-to', '到（含）', a.chapter_range ? a.chapter_range.to : '', 'type="number" min="1" max="500"')}
        ${fieldText('ocbv-auto-repairs', '每章最大修复次数', a.max_repairs_per_chapter ?? 1, 'type="number" min="0" max="5"')}
        ${fieldText('ocbv-auto-calls', 'API 调用次数上限', a.api_call_limit ?? 120, 'type="number" min="1" max="10000"')}
        ${fieldText('ocbv-auto-budget', `费用上限（元；当前上限 ${cap} 元，最大可确认放大到 ${hard} 元）`, signedCny, `type="number" min="0.01" max="${hard}" step="0.01"`)}
        ${fieldText('ocbv-auto-words', '每章目标字数提示', a.words_hint ?? 2000, 'type="number" min="300" max="20000"')}
      </div>
      ${staleBudget}
      <div id="ocbv-budget-ack-block" class="ocbv-notice warn"${overCap ? '' : ' hidden'}>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-budget-ack" ${ackChecked ? 'checked' : ''}>
          我确认：把这次的单次费用上限增大到 <b id="ocbv-budget-ack-amount">${overCap ? esc(signedCny) : ''}</b> 元，花到 ${overCap ? esc(signedCny) : '它'} 元就自动暂停。</label>
        <div class="ocbv-muted">这次确认只对「这一个金额」有效：改数字要重新确认；长期放宽请到「AI 设置页 → 一键成书 · 单次费用上限」。</div>
      </div>
      ${saveWarnings}
      ${fieldArea('ocbv-auto-notes', '备注（会写进运行记录）', a.notes, 2)}
      <p class="ocbv-muted">题材内 AI 全权修改设定、角色、伏笔并自动入账（可回滚）；仅题材边界不可越过。</p>
      <p class="ocbv-muted">整书一致性审读（可选，默认关闭）：开启后完成后多一次调用，只报告不自动改文，也不替作者选正典；跨章或单章内可举证的冲突会列为发现，其中 (confirmed 或作者需选口径) 的 blocker/major 阻断项须由作者逐条选方案或填写理由确认后才能导出；审读失败 / 跳过 / 未启用不阻断导出，但会如实记录在导出清单里；正文合计超过 60000 字符（约 30 章 × 2000 字）时本次审读会被跳过（TOO_LARGE），不调用模型、不产生费用，也不会自动分窗（分窗审读需作者显式授权）。</p>
      <p class="ocbv-muted">这些选择会形成服务端可验证的 run-scoped 授权（带 hash）；确认后浏览器再改也无效。</p>
      <p class="ocbv-muted">自动修复与状态提案纠错可能调用本地 DSH 子进程，usage 不可得、实际费用未知；这类调用同样占用每章修复次数与调用次数上限，并受费用上限约束。</p>
      <p class="ocbv-muted">当前单次上限 ${esc(cap)} 元（来源：${esc(S.wizard && S.wizard.budget_cap_source_label || '默认值')}），硬上限 ${esc(hard)} 元：填超过当前上限的数字会要求「金额级确认」，改上限本身请到 AI 设置页。</p>`
  }

  function formWorkSelect() {
    const works = (S.workOptions && S.workOptions.works) || []
    return `<div class="ocbv-work-list">${works.map((w) => {
      const ar = activeRunOf(w)
      return `
      <button class="ocbv-work ${S.wizard && S.wizard.work_id === w.work_id ? 'active' : ''}" data-ocbv="choose-work" data-work-id="${w.work_id}">
        <span class="ocbv-work-title">${esc(w.title)} <em>#${w.work_id}</em></span>
        <span class="ocbv-work-meta">${w.volumes} 卷 · ${w.chapters} 章（正文 ${w.with_content}） · ${w.characters} 角色 · ${w.world_entries} 设定 · ${w.plotlines} 剧情线 · 未闭合伏笔 ${w.open_foreshadows}</span>
        <span class="ocbv-work-meta">${w.story_state_enabled ? '故事状态已启用' : '故事状态未启用'} · ${w.ai_route && w.ai_route.ok ? 'AI 路由可用' : '无 AI 路由'}</span>
        ${ar ? `<span class="ocbv-work-meta"><span class="ocbv-status warn">有进行中的一键成书任务 · ${esc(ar.run_id)} · ${esc(runStatusLabel(ar.status))}</span></span>` : ''}
      </button>`
    }).join('')}</div>
      <p class="ocbv-muted">选择后先做完整性检测；检测通过或显式接受风险后才允许开始。</p>`
  }

  function statusChip(status) {
    const map = { PASS: 'ok', WARNING: 'warn', BLOCK: 'bad' }
    const label = { PASS: '通过', WARNING: '警告', BLOCK: '阻塞' }
    return `<span class="ocbv-status ${map[status] || ''}">${label[status] || status}</span>`
  }

  function formPreflight() {
    // 向导记录里 preflight 的默认值是空对象 {}，不是 null。只判断真值会把 {} 当成
    // 「已扫描」，随后读 pre.summary.passed 直接抛 TypeError，整步渲染崩掉（点了作品没反应）。
    // 判据与服务端 preflightDigest 保持一致：必须有 summary 且 items 是数组才算有效摘要。
    const raw = S.preflight || (S.wizard && S.wizard.preflight)
    const pre = raw && raw.summary && Array.isArray(raw.items) ? raw : null
    if (!pre) {
      return `<p class="ocbv-muted">还没有扫描结果。</p>
        <button class="btn primary" data-ocbv="scan-preflight">开始完整性检测</button>`
    }
    const items = pre.items
    const groups = [['metadata', '基础信息'], ['structure', '结构'], ['settings', '设定'], ['story', '剧情与故事状态'], ['ai', 'AI 与工具'], ['plan', '计划']]
    const renderCheckItem = (i) => `
      <div class="ocbv-check-row ${i.status === 'BLOCK' ? 'bad' : i.status === 'WARNING' ? 'warn' : 'ok'}">
        <div class="ocbv-check-title">${statusChip(i.status)} <strong>${esc(i.label)}</strong><span class="ocbv-muted">${esc(i.severity || '')}${i.est_calls ? ` · 预计 ${i.est_calls} 次调用` : ''}${i.needs_confirm ? ' · 需确认' : ''}</span></div>
        <div>${esc(i.message || '')}</div>
        ${i.suggestion ? `<div class="ocbv-muted">建议：${esc(i.suggestion)}</div>` : ''}
        <div class="ocbv-check-actions">
          ${i.fill && !String(i.fill.kind).startsWith('suggest_') ? `<button class="btn small secondary" data-ocbv="fill" data-action="${esc(i.fill.kind)}">${esc(i.fill.label)}</button>` : ''}
          ${i.fill && String(i.fill.kind).startsWith('suggest_') ? `<button class="btn small secondary" data-ocbv="suggest" data-kind="${esc(String(i.fill.kind).replace('suggest_', ''))}">${esc(i.fill.label)}</button>` : ''}
          ${i.jump ? `<button class="btn small ghost" data-ocbv="goto-step-name" data-step-name="${esc(i.jump)}">去补齐：${esc(jumpTitle(i.jump))}</button>` : ''}
        </div>
      </div>`
    // 预检首先回答“现在能不能开始”和“我该先做什么”。通过项保留在页面中，默认收起，
    // 避免 30 多条绿色结果把真正的阻塞项推到屏幕下方。
    const groupHtml = groups.map(([key, label]) => {
      const list = items.filter((i) => i.group === key)
      if (!list.length) return ''
      const attention = list.filter((i) => i.status !== 'PASS')
      const passed = list.filter((i) => i.status === 'PASS')
      return `<section class="ocbv-check-group">
        <h3>${esc(label)} <span class="ocbv-group-count">${attention.length ? `待处理 ${attention.length}` : `全部通过 ${passed.length}`}</span></h3>
        ${attention.length ? `<div class="ocbv-checks">${attention.map(renderCheckItem).join('')}</div>` : '<p class="ocbv-muted ocbv-group-clear">这一组没有需要处理的项目。</p>'}
        ${passed.length ? `<details class="ocbv-pass-details"><summary>查看已通过项目（${passed.length}）</summary><div class="ocbv-checks">${passed.map(renderCheckItem).join('')}</div></details>` : ''}
      </section>`
    }).join('')
    const verdictText = pre.verdict === 'BLOCK' ? '存在阻塞项：不补齐不能开始' : pre.verdict === 'WARN' ? '存在警告项：可以继续，但需要显式接受风险' : '全部通过'
    return `
      <div class="ocbv-summary-line">
        <strong>${esc(verdictText)}</strong>
        <span class="ocbv-muted">通过 ${pre.summary.passed} · 警告 ${pre.summary.warnings} · 阻塞 ${pre.summary.blocking} · 预计补齐调用 ${pre.estimate_calls_for_fills ?? 0} 次</span>
      </div>
      ${pre.outline ? `<section class="ocbv-outline-alert ${pre.outline.ok?'ready':'blocked'}">
        <div class="ocbv-outline-alert-head"><strong>${pre.outline.ok?'章节编排已就绪':'还不能开始写作'}</strong><span class="ocbv-status ${pre.outline.ok?'ok':'bad'}">${pre.outline.ok?'已准备':'需要补齐'}</span></div>
        <p class="ocbv-outline-lead">${pre.outline.ok ? '本次范围内的章节已经有挂靠和目标，可以进入下一步。' : '先处理下面的编排缺口，处理完再重新检测。不会因为反复打开页面而产生模型调用。'}</p>
        <p>${pre.outline.lines} 条剧情线 · 已挂靠 ${pre.outline.bound}/${pre.outline.total} · 有目标 ${pre.outline.goals}/${pre.outline.total}</p>
        ${(pre.outline.problems || []).map(msg=>`<p class="ocbv-outline-problem">${esc(msg)}</p>`).join('')}
        ${(pre.outline.cautions || []).map(msg=>`<p class="ocbv-outline-caution">建议核对 · ${esc(msg)}</p>`).join('')}
        <div class="ocbv-outline-actions">
          <button class="btn primary" data-ocbv="outline-detail">批量生成并审核本章目标</button>
          <button class="btn secondary" data-ocbv="outline-bind">平均分配剧情线</button>
          <button class="btn small ghost" data-ocbv="outline-arc">${pre.outline.mode==='arc'?'改为逐章目标':'使用弧线摘要推导目标'}</button>
        </div>
        ${pre.outline.mode==='arc'?'<p class="ocbv-muted">当前使用弧线模式：没有逐章目标时，会使用所属剧情线的阶段摘要。</p>':''}
      </section>` : ''}
      ${pre.verdict === 'WARN' ? (() => {
        const accepted = new Set((((S.wizard && S.wizard.data) || {}).accepted_warning_ids || []).map(String))
        const allAccepted = (pre.warning_ids || []).length > 0 && (pre.warning_ids || []).every((id) => accepted.has(String(id)))
        return `<label class="ocbv-check"><input type="checkbox" id="ocbv-accept-warnings" ${allAccepted ? 'checked' : ''}> 我了解这些警告并接受风险（仍会保留风险记录）</label>`
      })() : ''}
      ${groupHtml}
      ${candidatePanel('world')}${candidatePanel('terms')}${candidatePanel('characters')}${candidatePanel('plotlines')}${candidatePanel('outline')}`
  }

  function formConfirm() {
    const est = S.estimate || (S.wizard && S.wizard.estimate)
    if (!est) {
      return `<p class="ocbv-muted">请先在「自动托管策略」点「下一步」，让服务端估算费用。</p>
        <button class="btn secondary" data-ocbv="back-to-automation">回到托管策略</button>`
    }
    const cost = est.cost_micros || {}
    const costText = (v) => (v === null || v === undefined ? '未知' : '¥' + est.cost_cny[v])
    return `
      <div class="ocbv-grid3">
        <div class="ocbv-metric"><span>预计章节</span><strong>${esc(est.chapters)}</strong></div>
        <div class="ocbv-metric"><span>预计调用（P50/P90/最大）</span><strong>${est.calls.p50} / ${est.calls.p90} / ${est.calls.max}</strong></div>
        <div class="ocbv-metric"><span>预计输入 token</span><strong>${est.tokens.input.toLocaleString()}</strong></div>
        <div class="ocbv-metric"><span>预计输出 token</span><strong>${est.tokens.output.toLocaleString()}</strong></div>
        <div class="ocbv-metric"><span>预计 reasoning token</span><strong>${est.tokens.reasoning.toLocaleString()}</strong></div>
        <div class="ocbv-metric"><span>缓存命中影响</span><strong class="ocbv-small">${esc(est.tokens.cache_hit_effect)}</strong></div>
        <div class="ocbv-metric"><span>P50 费用</span><strong>${costText('p50')}</strong></div>
        <div class="ocbv-metric"><span>P90 费用</span><strong>${costText('p90')}</strong></div>
        <div class="ocbv-metric"><span>最大可能费用</span><strong>${costText('max')}</strong></div>
        <div class="ocbv-metric"><span>价格表</span><strong>${esc(est.price_table_version || 'unknown')}</strong><span class="ocbv-muted">${esc(est.price_table_effective_at || '')}</span></div>
        <div class="ocbv-metric"><span>模型 / 通道</span><strong>${esc(est.model || '')}<br><span class="ocbv-muted">${esc(est.channel || '')}</span></strong></div>
        <div class="ocbv-metric"><span>预算上限</span><strong>${esc((d().automation || {}).budget_cny ?? 2)} 元</strong></div>
      </div>
      ${est.status === 'unknown' ? `<div class="ocbv-notice warn">当前价格表没有该模型价格：实际费用将显示为「未知」。<label class="ocbv-check"><input type="checkbox" id="ocbv-accept-unpriced"> 我接受费用无法核实并继续（仍受调用次数上限约束）</label></div>` : ''}
      ${(d().automation || {}).book_audit_enabled ? `<div class="ocbv-notice info">已开启整书一致性审读：本次估算已含完成后额外 1 次调用（只报告不自动改文，不替作者选正典）；审读阻断项须由作者逐条确认（作者已知并保留）后才能导出。</div>` : ''}
      ${(() => {
        // 长书 60k 上限提示（与 book-audit.mjs BOOK_AUDIT_MAX_CHARS=60000 同口径）：按估算的章数 × 每章目标字数判断；
        // 超限时审读会被跳过（TOO_LARGE），不调用模型、不计费、不自动分窗。关闭审读时不显示。
        const auto = d().automation || {}
        if (!auto.book_audit_enabled) return ''
        const estChapters = Number(est.chapters) || 0
        const estWords = Number(est.words_per_chapter) || 2000
        const projected = estChapters * estWords
        if (!(projected >= 60000)) return ''
        return `<div class="ocbv-notice warn" id="ocbv-audit-too-large-hint">整书审读预计会被跳过：预计正文约 ${esc(projected)} 字符（${esc(estChapters)} 章 × 每章 ${esc(estWords)} 字）达到或超过 60000 字符上限；若实际正文超过上限，审读会被跳过（TOO_LARGE），开启也不会调用模型、不产生审读费用；不会自动分窗（分窗审读需作者显式授权，当前版本未提供）。</div>`
      })()}
      ${(() => {
        // 占位章确认：没有本章目标的章会按占位浓缩（P3.1 本章边界与 P4 越界拦截对它们不生效）。
        // 服务端会 409 PLACEHOLDER_CHAPTERS_NOT_ACKED，所以这里必须给出可勾的入口，否则作者无路可走。
        const ph = est.placeholder_chapters || null
        if (!ph || Number(ph.missing) <= 0) return ''
        const sample = (ph.sample || []).slice(0, 10).join('、')
        const jumpAction = placeholderJumpAction()
        const jumpPlot = jumpAction
          ? ` <button class="btn small secondary" data-ocbv="goto-step-name" data-step-name="${esc(jumpAction.stepName)}">${esc(jumpAction.label)}</button>`
          : ''
        return `<div class="ocbv-notice warn">${esc(ph.missing)} 章没有「本章目标」（共 ${esc(ph.total)} 章）：这些章会按占位章节浓缩。<label class="ocbv-check"><input type="checkbox" id="ocbv-accept-placeholder"> 我接受按占位章节浓缩${sample ? `（示例章号：${esc(sample)}）` : ''}</label>${jumpPlot}</div>`
      })()}
      ${S.preRunUsage && S.preRunUsage.calls > 0 ? `<div class="ocbv-notice info">向导阶段已发生 ${S.preRunUsage.calls} 次 AI 候选生成调用（${S.preRunUsage.actual_cost_cny === null ? '费用未知' : '¥' + S.preRunUsage.actual_cost_cny}），与下面的运行预估分开计。</div>` : ''}
      <div class="ocbv-notice warn">自动修复/状态提案纠错可能调用本地 DSH 子进程，usage 不可得、实际费用未知；仍受费用上限与调用次数上限约束。</div>
      <div class="ocbv-notice info">题材内 AI 全权修改设定、角色、伏笔并自动入账（可回滚）；仅题材边界不可越过（自动生效，无需逐章确认）。</div>
      ${(est.warnings || []).map((w) => `<div class="ocbv-notice warn">${esc(w)}</div>`).join('')}
      ${(S.stepWarnings || []).map((w) => `<div class="ocbv-notice warn">${esc(w)}</div>`).join('')}
      <div class="ocbv-notice info">只有点击「最终确认并开始成书」才会创建运行并开始付费生成。授权 hash：<code>${esc((est.consent_hash || '').slice(0, 16))}…</code></div>
      <details class="ocbv-details"><summary>估算不确定性的来源</summary><ul>${(est.uncertainty || []).map((u) => `<li>${esc(u)}</li>`).join('')}</ul></details>`
  }

  // ── 运行中 ─────────────────────────────────────────────────────────────
  /**
   * 门禁与提交证据（anti-drift P2）：把"检查到底做成没有"如实显示出来。
   *
   * 为什么要单独一块：进度条只说明"跑到第几章"，它无法回答"这一章的连续性检查真的做了吗"。
   * 旧界面在连续性守卫不可用时显示"通过"、在提案非法时显示"没有新状态"——作者无从发现。
   * 现在状态词由服务端步骤落库值决定：DONE→已核验，FAILED→发现冲突，UNKNOWN→尚未完成核验，
   * 其它（PENDING/RUNNING/SKIPPED）如实显示原值，绝不默认成"通过"。
   */
  // 自动修复相关的稳定决策码前缀（与 service.runDetail 的 auto_fix_log 同一组过滤口径）。
  // 旧响应没有 auto_fix_log 时从 detail.decisions 派生；只提取白名单字段，
  // prompt / 正文 / 密钥等即使混进 decisions 也不会被渲染出来。
  const AUTO_FIX_DECISION_PREFIXES = [
    'QUALITY_ADVISORY_REPAIR_', 'QUALITY_REPAIR_', 'DSH_REPAIR_',
    'STATE_PROPOSAL_CORRECTION_', 'STATE_PROPOSAL_UNDECLARED_FIELDS_',
    'COMMIT_WITH_STYLE_EXCEPTION',
  ]
  function isAutoFixDecision(decision) {
    const d = String(decision || '')
    return AUTO_FIX_DECISION_PREFIXES.some((p) => d.indexOf(p) === 0)
  }
  function truncateText(s, max) {
    const t = String(s === null || s === undefined ? '' : s)
    return t.length > max ? `${t.slice(0, max)}…` : t
  }
  function normalizeAutoFixLogItem(item) {
    if (!item || typeof item !== 'object') return null
    const decision = String(item.decision || '')
    if (!decision) return null
    const chapterId = item.chapter_id === null || item.chapter_id === undefined || item.chapter_id === '' ? null : item.chapter_id
    return { decision, chapter_id: chapterId, reason: String(item.reason || ''), created_at: String(item.created_at || '') }
  }
  function autoFixLogOf(detail) {
    const source = detail || {}
    const raw = Array.isArray(source.auto_fix_log) ? source.auto_fix_log : null
    if (raw && raw.length) return raw.map(normalizeAutoFixLogItem).filter(Boolean)
    const decisions = Array.isArray(source.decisions) ? source.decisions : []
    const derived = decisions.filter((d) => d && isAutoFixDecision(d.decision)).map(normalizeAutoFixLogItem).filter(Boolean)
    if (derived.length) return derived
    return raw ? raw.map(normalizeAutoFixLogItem).filter(Boolean) : []
  }
  function renderAutoFixLogCard(detail) {
    const rows = autoFixLogOf(detail)
    const shown = rows.slice(0, 100)
    const open = S.autoFixOpen === true
    // 默认收起：只显示一行摘要 + 「展开」按钮；展开后才有「收起」按钮。
    // 记录始终留在 DOM 里（收起时用 inline display:none，而不是不渲染）——
    // 这样切屏/重渲染的瞬间状态不丢，也不会因为收起就让审计信息从响应里消失。
    const toggle = shown.length
      ? `<button class="btn small secondary" data-ocbv="toggle-autofix" aria-expanded="${open ? 'true' : 'false'}">${open ? '收起' : '展开'}自动修复记录（${shown.length} 条）</button>`
      : ''
    return `
      <section class="ocbv-card">
        <div class="ocbv-run-head">
          <h3>自动修复记录</h3>
          ${toggle}
        </div>
        ${shown.length ? `${open ? '' : `<p class="ocbv-muted">自动修复记录已收起（共 ${shown.length} 条）：点上面「展开」查看决策码 / 章节 / 原因，不含 prompt、正文或密钥。</p>`}<div class="ocbv-table"${open ? '' : ' style="display:none"'}>${shown.map((r) => `<div class="ocbv-export-row">
          <code>${esc(r.decision)}</code>
          <span>${r.chapter_id === null ? '章节 -' : `章节 ${esc(r.chapter_id)}`}</span>
          <span class="ocbv-muted">${esc(truncateText(r.reason, 160))}${r.created_at ? ` · ${esc(r.created_at)}` : ''}</span>
        </div>`).join('')}</div>` : '<p class="ocbv-muted">无自动修复记录</p>'}
        <p class="ocbv-muted">只展示结构化决策摘要（决策码 / 章节 / 原因），不包含 prompt、正文或密钥。</p>
      </section>`
  }

  // 逐章复审遗留 minor：完成页从 preview.chapters[].review_findings 取，运行页从 detail.steps 的
  // AI_REVIEW 步骤明细取（两处同一过滤口径：minor、未被升级为 major、引文核验未失败）。
  function reviewMinorsOfChapter(chapter) {
    const list = Array.isArray(chapter && chapter.review_findings) ? chapter.review_findings : []
    return list.filter((f) => f && String(f.severity || 'minor') === 'minor'
      && f.verified !== false && f.fact_conflict_promoted !== true)
  }
  function reviewMinorsOfDetail(detail) {
    const steps = Array.isArray(detail && detail.steps) ? detail.steps : []
    const out = []
    for (const s of steps) {
      if (!s || s.step !== 'AI_REVIEW' || s.status !== 'DONE') continue
      const findings = s.detail && Array.isArray(s.detail.findings) ? s.detail.findings : []
      const chapterIndex = Number(s.detail && s.detail.chapter_index) || Number(s.chapter_id) || 0
      for (const f of findings) {
        if (!f || String(f.severity || 'minor') !== 'minor') continue
        if (f.verified === false || f.fact_conflict_promoted === true) continue
        out.push({
          chapter_id: s.chapter_id, chapter_index: chapterIndex,
          quote: String(f.quote || ''), issue: String(f.issue || ''), impact: String(f.impact || ''),
        })
      }
    }
    return out
  }
  function reviewMinorRowsHtml(rows) {
    return rows.map((r) => `<div class="ocbv-export-row">
      <code>${esc(r.chapterLabel || `第 ${r.chapterIndex} 章`)}</code>
      <span>${esc(truncateText(r.issue, 200))}${r.quote ? ` <span class="ocbv-muted">「${esc(truncateText(r.quote, 60))}」</span>` : ''}</span>
      <span class="ocbv-status warn">minor</span>
    </div>`).join('')
  }
  function renderReviewMinorCard(detail) {
    const rows = reviewMinorsOfDetail(detail).map((r) => ({ ...r, chapterLabel: `章节 ${r.chapter_id}` }))
    if (!rows.length) return ''
    return `<section class="ocbv-card">
      <h3>逐章复审遗留 minor（不阻断）</h3>
      <p class="ocbv-muted">逐章 AI 复审标为 minor 且未被宿主升级为阻断项的意见（${rows.length} 条）。它们没有进入阻断修复，仅供作者复核。</p>
      <div class="ocbv-table">${reviewMinorRowsHtml(rows.slice(0, 100))}</div>
    </section>`
  }

  // 修复历史（PROSE_GENERATION 步骤明细 repair_history）：每轮修复的输入/输出字数、是否改写、
  // 修前问题码与修后剩余问题码。只展示结构化摘要，不含 prompt 或整章正文。
  function renderRepairHistoryCard(detail) {
    const steps = Array.isArray(detail && detail.steps) ? detail.steps : []
    const rows = []
    for (const s of steps) {
      if (!s || s.step !== 'PROSE_GENERATION') continue
      const hist = s.detail && Array.isArray(s.detail.repair_history) ? s.detail.repair_history : []
      for (const h of hist) if (h && typeof h === 'object') rows.push({ chapter_id: s.chapter_id, ...h })
    }
    if (!rows.length) return ''
    return `<section class="ocbv-card">
      <h3>修复历史（每次改了什么 / 还剩什么）</h3>
      <p class="ocbv-muted">共 ${rows.length} 次修复；「已改写」表示修复后正文哈希真的变了；「剩余问题」是该轮复验后仍存在的问题码。</p>
      <div class="ocbv-table">${rows.slice(-50).map((h) => {
        const scope = h.scope === 'advisory' ? '建议修复' : '阻断修复'
        const executor = h.executor === 'dsh' ? 'DSH' : '模型'
        const before = Number(h.before_chars) || 0
        const after = Number(h.after_chars) || 0
        const issueCodes = Array.isArray(h.issue_codes) ? h.issue_codes.filter(Boolean) : []
        const remaining = Array.isArray(h.remaining_codes) ? h.remaining_codes.filter(Boolean) : []
        const reverted = h.reverted === true ? ' · 已回滚' : ''
        return `<div class="ocbv-export-row">
          <code>章节 ${esc(h.chapter_id)} · 第 ${esc(h.attempt)} 次 ${esc(scope)}</code>
          <span>${esc(executor)} · ${h.changed === true ? '已改写' : '未改写'} ${before}→${after} 字${esc(reverted)}</span>
          <span class="ocbv-muted">修前：${esc(issueCodes.join('、') || '-')} · 剩余：${esc(remaining.join('、') || '无')}</span>
        </div>`
      }).join('')}</div>
    </section>`
  }

  // 质量门禁行的展示优先级（方案 §四.1 / CONTRACT §5）：
  // 带风格例外 → 残留轻微项 → 已自动修复 → 通过；未提交且有失败码时一律不显示通过；
  // 旧运行没有 auto_fix 字段时保持旧文案（已核验通过（N 条问题）），绝不写成"已自动修复"。
  function qualityGateRowOf(step, run, commitStep, fallbackView) {
    const runObj = run || {}
    const qualityDetail = (step && step.detail) || {}
    const issues = Array.isArray(qualityDetail.issues) ? qualityDetail.issues : null
    const issuesCount = issues ? issues.length : 0
    const legacyExtra = step && issues
      ? `（${issuesCount} 条问题${qualityDetail.ok === false ? '，未全部通过' : ''}）`
      : ''
    const commitDone = !!(commitStep && commitStep.status === 'DONE')
    const commitDetail = (commitStep && commitStep.detail) || {}
    const autoFix = (commitDone && commitDetail.auto_fix && typeof commitDetail.auto_fix === 'object') ? commitDetail.auto_fix : null
    // 兼容只写了风格例外字段、尚无 auto_fix 对象的新 COMMIT detail：带风格例外同样不能显示成通过。
    const styleOnlyFlag = commitDone && (commitDetail.quality_exception === 'style_only'
      || (Array.isArray(commitDetail.style_exception_codes) && commitDetail.style_exception_codes.filter(Boolean).length > 0))
    if (autoFix || styleOnlyFlag) {
      const af = autoFix || {}
      const attempts = Number(af.attempts) || 0
      const resolved = Array.isArray(af.resolved_codes) ? af.resolved_codes.filter(Boolean) : []
      const remaining = Array.isArray(af.remaining_codes) ? af.remaining_codes.filter(Boolean) : []
      const autoException = Array.isArray(af.exception_codes) ? af.exception_codes.filter(Boolean) : []
      const styleCodes = Array.isArray(commitDetail.style_exception_codes) ? commitDetail.style_exception_codes.filter(Boolean) : []
      const exceptionCodes = autoException.length ? autoException : styleCodes
      if (exceptionCodes.length || commitDetail.quality_exception === 'style_only') {
        const codeText = exceptionCodes.length ? exceptionCodes.join('、') : 'style_only'
        return {
          title: '质量检查', cls: 'pending',
          label: `未完全修复·带风格例外提交（${codeText}）`,
          note: `带风格例外提交：${codeText}${attempts > 0 ? ` · 修复尝试 ${attempts} 次` : ''}`,
        }
      }
      if (remaining.length) {
        // 2026-12-19（P3-06）：sourced-only 红线被排除在建议修复触发之外（attempts 可能为 0），
        // 仍计入 remaining_codes 时不能写成「已尝试自动修复」——按 attempts 是否真的发生来措辞。
        return {
          title: '质量检查', cls: 'pending',
          label: attempts > 0
            ? `残留 ${remaining.length} 条轻微项（已尝试自动修复）`
            : `残留 ${remaining.length} 条轻微项（未触发自动修复）`,
          note: `残留码：${remaining.join('、')}${attempts > 0 ? ` · 修复 ${attempts} 次` : ' · 未触发自动修复（修复尝试 0 次）'}`,
        }
      }
      if (attempts > 0 && resolved.length) {
        return {
          title: '质量检查', cls: 'pass',
          label: `已自动修复 ${resolved.length} 条 / 修复 ${attempts} 次`,
          note: `自动修复后通过${resolved.length ? `（已解决：${resolved.join('、')}）` : ''}${issuesCount ? ` · 残留问题 ${issuesCount} 条` : ''}`,
        }
      }
      return {
        title: '质量检查', cls: 'pass',
        label: attempts > 0 ? '自动修复后通过' : '已核验通过',
        note: `${attempts > 0 ? `自动修复后通过（修复 ${attempts} 次）` : ''}${legacyExtra}`,
      }
    }
    const failureCode = String(runObj.failure_code || '')
    const qualityStepFailed = !!(step && (step.status === 'FAILED' || (step.status === 'DONE' && qualityDetail.ok === false)))
    if (qualityStepFailed) {
      return {
        title: '质量检查', cls: 'fail', label: '仍未通过（阻塞）',
        note: `${String(qualityDetail.reason || '')}${legacyExtra}`,
      }
    }
    if (!commitDone && failureCode !== '') {
      // 2026-12-19（CR-31）：只有质量/修复阶段的失败码才把阻塞归因给质量门；
      // 预算/提案/上下文等非质量阶段失败时，质量行必须回落（未开始/已通过），
      // 并注明真实阻塞阶段——不能让作者以为要去重跑/修质量（旧实现一律显示「仍未通过（阻塞）」）。
      if (/^(QUALITY_|REPAIR)/.test(failureCode)) {
        return {
          title: '质量检查', cls: 'fail', label: '仍未通过（阻塞）',
          note: `运行阻塞于 ${failureCode}${qualityDetail.reason ? `：${String(qualityDetail.reason)}` : ''}${legacyExtra}`,
        }
      }
      return {
        title: '质量检查', label: fallbackView.label, cls: fallbackView.cls,
        note: `运行阻塞于 ${failureCode}（${step ? '与质量检查无关' : '质量检查未完成'}）${fallbackView.reason ? `：${fallbackView.reason}` : ''}${legacyExtra}`,
      }
    }
    return {
      title: '质量检查', label: fallbackView.label, cls: fallbackView.cls,
      note: `${fallbackView.reason}${legacyExtra}`,
    }
  }

  // 状态提案行：DONE 展示合并前后条数与纠正次数；FAILED 展示错误码/原因与纠正尝试；
  // 旧运行没有 STATE_PROPOSALS 步骤时，按 run.failure_code / failure_message 给出失败原因。
  function stateProposalRowOf(propStep, run) {
    const runObj = run || {}
    if (!propStep) {
      const code = String(runObj.failure_code || '')
      if (code.indexOf('STATE_PROPOSAL_') === 0 || code.indexOf('PROPOSAL_') === 0) {
        return {
          title: '状态提案', label: `失败（${code}）`, cls: 'fail',
          note: `失败原因：${truncateText(runObj.failure_message || '', 240)}`,
        }
      }
      return null
    }
    const pd = propStep.detail || {}
    if (propStep.status === 'FAILED') {
      const errorCode = String(pd.error_code || '')
      const reason = String(pd.reason || '')
      const errText = String(pd.error || '')
      const corrections = Number(pd.corrections) || (pd.proposal_correction_used ? 1 : 0)
      const callsRaw = Number(pd.calls)
      const calls = Number.isFinite(callsRaw) ? callsRaw : 0
      const notes = []
      if (reason) notes.push(`原因：${reason}`)
      if (errText && errText !== reason) notes.push(truncateText(errText, 200))
      if (pd.events_count !== undefined && pd.events_count !== null) {
        notes.push(`实际 ${Number(pd.events_count) || 0} 条${pd.max_events !== undefined && pd.max_events !== null ? ` / 上限 ${Number(pd.max_events) || 0} 条` : ''}`)
      }
      notes.push(`纠正尝试 ${corrections} 次 / 调用 ${calls} 次`)
      return {
        title: '状态提案', label: `失败（${errorCode || '未知错误'}）`, cls: 'fail',
        note: notes.join(' · '),
      }
    }
    if (propStep.status === 'DONE') {
      const pending = Array.isArray(pd.pending) ? pd.pending.length : 0
      const authorized = Array.isArray(pd.authorized) ? pd.authorized.length : 0
      const eventsCount = Number(pd.events_count) || 0
      const canonCount = Number(pd.canon_changes_count) || 0
      const notes = []
      if (pd.events_count !== undefined && pd.events_count !== null) notes.push(`提案 ${eventsCount} 条`)
      if (canonCount > 0) notes.push(`设定变更 ${canonCount} 条（题材内自动入账）`)
      if (pd.before_events !== undefined && pd.before_events !== null && pd.after_events !== undefined && pd.after_events !== null) {
        notes.push(`合并前 ${Number(pd.before_events) || 0} 条 → 合并后 ${Number(pd.after_events) || 0} 条`)
      }
      const corrections = Number(pd.corrections) || 0
      if (corrections > 0 || pd.proposal_correction_used === true) {
        const corrCalls = Number(pd.proposal_correction_calls)
        notes.push(`纠正 ${corrections > 0 ? corrections : 1} 次${Number.isFinite(corrCalls) && corrCalls > 0 ? `（${corrCalls} 次调用）` : ''}`)
      }
      if (authorized > 0) notes.push('与正文同一事务提交')
      return {
        title: '状态提案',
        label: pending ? `${pending} 条待作者确认` : (authorized ? `${authorized} 条随正文入账` : (eventsCount > 0 ? `${eventsCount} 条状态提案` : (canonCount > 0 ? `设定变更 ${canonCount} 条` : '没有新状态'))),
        cls: pending ? 'pending' : 'pass',
        note: notes.join(' · '),
      }
    }
    const pending = Array.isArray(pd.pending) ? pd.pending.length : 0
    const authorized = Array.isArray(pd.authorized) ? pd.authorized.length : 0
    const label = propStep.status === 'SKIPPED' ? '已跳过（不算通过）'
      : propStep.status === 'UNKNOWN' ? '尚未完成核验'
        : pending ? `${pending} 条待作者确认` : (authorized ? `${authorized} 条随正文入账` : '进行中')
    return { title: '状态提案', label, cls: 'pending', note: String(pd.reason || pd.skipped_reason || '') }
  }

  // 失败提示的可执行下一步：预算/次数类不给"修复后重试"；状态提案失败如实说明重试会重新抽取并计费。
  function failureNextStepOf(run) {
    const code = String((run && run.failure_code) || '')
    if (code === 'OUTLINE_STAGE_MISMATCH' && run.stage === 'BLUEPRINT') {
      return '先核对本章剧情线与目标。编排正确可按原计划重试，可能计费。改过目标或挂靠请取消本次运行，在「已有作品」重新检测并确认。'
    }
    if (['OUTLINE_STAGE_MISMATCH','NEEDS_OUTLINE_PLAN','OUTLINE_BINDING_MISSING'].includes(code)) {
      return run.stage === 'STATE_PROPOSALS'
        ? '状态提案不得增删剧情线。重试会重新抽取，可能计费。'
        : '核对章节顺序和挂靠。请在「已有作品」向导重新检测并确认修改，重试不会更新已确认的计划。'
    }
    if (['BUDGET_REACHED', 'BUDGET_EXCEEDED', 'API_CALL_LIMIT_REACHED', 'COST_UNVERIFIABLE'].includes(code)) {
      return '这是预算/调用次数上限导致的阻塞：请到「自动托管策略」调整费用上限或 API 调用次数上限，或取消本次运行（直接重试不会提高上限）。'
    }
    if (code === 'STATE_PROPOSAL_TOO_LARGE' || code === 'STATE_PROPOSAL_INVALID' || code.indexOf('STATE_PROPOSAL_') === 0) {
      return '重试会重新抽取状态提案并可能产生新的调用（会重新调用并计费）；请确认后再重试。'
    }
    return '已完成步骤不重跑；阻塞步骤重试可能产生新调用（会重新调用并计费）。'
  }

  function gateRowsOf(detail) {
    const steps = Array.isArray(detail && detail.steps) ? detail.steps : []
    const run = (detail && detail.run) || {}
    const chapterId = Number(run.current_chapter_id) || null
    const ofStep = (name) => steps.filter((s) => s.step === name && (chapterId ? Number(s.chapter_id) === chapterId : true))
      .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')))[0] || null
    const gateLabel = (step, kind) => {
      if (!step) return { label: '未开始', cls: 'pending', reason: '' }
      // SKIPPED 单独处理：它不是 stale（"正文变过、要重核"），也不是 pass。
      // 它表示这一步**被跳过**——对关键检查来说等于没核验，所以既不显示绿、也不显示"需重新核验"，
      // 而是明说"已跳过（不算通过）"，让作者知道这一项没有结论。
      if (step.status === 'SKIPPED') {
        return { label: '已跳过（不算通过）', cls: 'pending', reason: String(step.detail?.reason || step.detail?.skipped_reason || '') }
      }
      //  旧记录（三态改造之前写入的步骤）没有 `detail.status`：
      // 那时"检查没做成"也会写 DONE，所以 DONE 本身不足以证明核验过。
      // 只对**需要三态**的检查（连续性/红线）这样处理；确定性质量检查按 `detail.ok` 判。
      const needsTriState = kind === 'tri'
      const legacy = !step.detail || (needsTriState ? step.detail.status === undefined : step.detail.ok === undefined)
      if (step.status === 'DONE' && legacy) {
        return { label: '旧记录（未带三态，不算通过）', cls: 'pending', reason: '该步骤写入时还没有三态记录；如需确认请重跑本章' }
      }
      const QS = (typeof NovelQualityStrict !== 'undefined' && NovelQualityStrict) ? NovelQualityStrict : null
      const map = { DONE: 'pass', FAILED: 'fail', UNKNOWN: 'unknown' }
      // 服务端只写这四种状态；未知状态一律按 pending 显示，绝不猜成 pass。
      const status = map[step.status] || 'pending'
      const view = QS ? QS.gatePresentation(status, '') : { label: status === 'pass' ? '已核验通过' : '尚未完成核验' }
      return { label: view.label, cls: status, reason: String(step.detail?.reason || step.detail?.skipped_reason || '') }
    }
    const rows = []
    const commitStep = ofStep('COMMIT')
    for (const [name, title, kind] of [
      ['CONTINUITY_CHECK', '连续性检查', 'tri'], ['QUALITY_CHECK', '质量检查', 'ok'], ['REDLINE_SCAN', '红线扫描', 'tri'],
    ]) {
      const step = ofStep(name)
      const v = gateLabel(step, kind)
      if (name === 'QUALITY_CHECK') {
        rows.push(qualityGateRowOf(step, run, commitStep, v))
        continue
      }
      rows.push({ title, label: v.label, cls: v.cls, note: v.reason })
    }
    const ctxStep = ofStep('CONTEXT')
    if (ctxStep) {
      const req = Number(ctxStep.detail?.mandatory_required) || 0
      const over = Array.isArray(ctxStep.detail?.mandatory_oversized) ? ctxStep.detail.mandatory_oversized.length : 0
      rows.push({
        title: '必达约束', label: req ? `逐条送达 ${req} 条` : '本章无硬约束条目', cls: req ? 'pass' : 'pending',
        note: over ? `${over} 条超长条目已降级/阻断（见决策账本）` : '',
      })
    }
    const propStep = ofStep('STATE_PROPOSALS')
    const propRow = stateProposalRowOf(propStep, run)
    if (propRow) rows.push(propRow)
    if (commitStep && commitStep.status === 'DONE') {
      const applied = Array.isArray(commitStep.detail?.applied_proposals) ? commitStep.detail.applied_proposals.length : 0
      // 回执是"正文/状态/游标同事务"的唯一证据（ocb_commits）。旧版本提交没有 `receipt_key`，
      // 那时正文与提案是两个事务——不能因为步骤是 DONE 就显示"已入账"。
      const hasReceipt = String(commitStep.detail?.receipt_key || '') !== ''
      rows.push({
        title: '提交回执',
        label: hasReceipt ? (commitStep.detail?.replayed ? '回放（未重复写入）' : '已入账') : '旧提交（无回执）',
        cls: hasReceipt ? 'pass' : 'pending',
        note: hasReceipt
          ? `${applied} 条状态 · 正文 ${String(commitStep.detail?.text_sha256 || commitStep.output_hash || '').slice(0, 12)}… · 存储 ${String(commitStep.detail?.stored_sha256 || '').slice(0, 12)}…`
          : '这次提交发生在回执改造之前（或走了旧路径）：无法证明正文与已授权状态同事务落地',
      })
    }
    // 设定变更组（新链路）：从步骤明细收集 change_set_id / 条数；旧运行没有这些字段 → 不显示此行。
    // 这里是"最小展示"：作者在运行详情里能看出本章有没有随正文自动入账的设定修改。
    const canonIds = new Set()
    let canonItems = 0
    let canonCommitted = false
    for (const s of steps) {
      const rawId = s.detail?.change_set_id ?? s.detail?.canon_change_set_id
      const id = Number(rawId) || 0
      if (id > 0) canonIds.add(id)
      const count = Number(s.detail?.canon_changes_count) || 0
      if (count > 0) canonItems += count
      if (s.step === 'COMMIT' && s.status === 'DONE' && Number(s.detail?.canon_change_set_id) > 0) canonCommitted = true
    }
    if (canonIds.size > 0 || canonItems > 0) {
      rows.push({
        title: '设定变更',
        label: canonIds.size > 0 ? `随章入账 ${canonIds.size} 组` : `已登记 ${canonItems} 条`,
        cls: canonCommitted ? 'pass' : 'pending',
        note: '题材内 AI 全权修改设定、角色、伏笔并自动入账（可回滚）；仅题材边界不可越过',
      })
    }
    return rows
  }

  function renderGateSummary(detail) {
    const rows = gateRowsOf(detail)
    if (!rows.length) return ''
    return `
      <section class="ocbv-card">
        <h3>门禁与提交证据</h3>
        <p class="ocbv-muted">状态来自服务端步骤记录：只有「已核验通过」才等于可以自动提交；「尚未完成核验」不算通过；「带风格例外提交」「残留轻微项」如实标出，不等于已完全修复。</p>
        <div class="ocbv-table">${rows.map((r) => `<div class="ocbv-export-row">
          <code>${esc(r.title)}</code>
          <span class="gate-${esc(r.cls)}">${esc(r.label)}</span>
          <span class="ocbv-muted">${esc(r.note || '')}</span>
        </div>`).join('')}</div>
      </section>`
  }

  function renderRun() {
    const d0 = S.detail || {}
    const run = S.run || (d0.run) || {}
    const prog = d0.progress || {}
    const usage = d0.usage || {}
    const cost = prog.cost || {}
    const chapter = run.plan?.chapters?.find(c=>Number(c.chapter_id)===Number(run.current_chapter_id))
    const currentLabel = chapter ? `第 ${chapter.index} 章（ID ${chapter.chapter_id}）` : run.current_chapter_id ? 'ID '+run.current_chapter_id : '-'
    const stageBlocked = run.failure_code==='OUTLINE_STAGE_MISMATCH' && run.stage==='BLUEPRINT'
    const line = (d0.stages || []).find(s=>s.id===chapter?.plotline_id && chapter.index>=s.from && chapter.index<=s.to)
    // 旧版只留了总错误码。保留原事件，面板不把历史通用建议当作作者编排错误的证据。
    const failureText = stageBlocked && /要么点「重试」/.test(run.failure_message || '')
      ? '旧版记录没有区分模型漏填编号、写错阶段或改动剧情线。请先核对上方编排。'
      : run.failure_message || ''
    const percent = Math.max(0, Math.min(100, Number(prog.percent) || 0))
    const stage = String(run.stage || prog.stage || '')
    const currentRank = STAGE_RANK[stage] ?? (stage === 'FINAL_REVIEW' ? 9 : stage === 'EXPORT_READY' ? 10 : -1)
    const terminal = ['BLOCKED', 'FAILED', 'CANCELLED', 'PAUSED'].includes(run.status)
    // 按钮一律以服务端返回的 can 为准；没有 can 时按"只有活动态才可暂停"退回。
    // 历史事故：面板缓存了旧 run（显示 PROSE_GENERATION），点暂停被服务端回 NOT_PAUSABLE，
    // 作者看到的是"1% 还在跑、却暂停不了"。按钮必须反映真实状态，而不是渲染时的旧快照。
    const can = (d0.can && typeof d0.can === 'object') ? d0.can : null
    const activeStatuses = ['PLAN_READY', 'CONTEXT', 'BLUEPRINT', 'PROSE_GENERATION', 'REPAIRING', 'QUALITY_CHECK', 'STATE_PROPOSAL', 'COMMIT', 'RUNNING', 'EXPORTING']
    const canPause = can ? !!can.pause : activeStatuses.includes(run.status)
    const canResume = can ? !!can.resume : run.status === 'PAUSED'
    const canCancel = can ? !!can.cancel : !['COMPLETED', 'CANCELLED'].includes(run.status)
    const canRetry = can ? !!can.retry : ['BLOCKED', 'FAILED'].includes(run.status)
    const ended = ['COMPLETED', 'CANCELLED', 'FAILED'].includes(run.status)
    return `
      <div class="ocbv-run-grid">
        <div class="ocbv-run-col">
          <section class="ocbv-card ocbv-run-overview">
            <div class="ocbv-run-head">
              <div>
                <h2>${esc(d0.work_title || (run.plan && run.plan.title) || '运行 ' + run.run_id)}</h2>
                <span class="ocbv-muted">状态：<code>${esc(run.status)}</code> · 阶段：${esc(stage || '-')} · 运行 ${esc(run.run_id)} · 作品 #${esc(run.work_id)}</span>
              </div>
              <div class="ocbv-run-actions">
                <button class="btn small secondary" data-ocbv="pause" ${canPause ? '' : 'disabled title="当前状态不可暂停"'}>暂停</button>
                <button class="btn small secondary" data-ocbv="resume" ${canResume ? '' : 'disabled'}>恢复</button>
                <button class="btn small secondary" data-ocbv="cancel" ${canCancel ? '' : 'disabled'}>取消</button>
                <button class="btn small secondary" data-ocbv="retry" ${canRetry ? '' : 'disabled'}>${stageBlocked?'按原计划重试（可能计费）':'重试'}</button>
              </div>
            </div>
            <div class="ocbv-run-summary" aria-label="运行摘要">
              <div><span>当前进度</span><strong>${esc(currentLabel)}</strong></div>
              <div><span>正在处理</span><strong>${esc(STAGES.find(([id]) => id === stage)?.[1] || stage || '等待启动')}</strong></div>
              <div><span>下一步</span><strong>${esc(stageBlocked ? '先核对编排，再重试' : (run.status === 'PAUSED' ? '点击恢复运行' : run.status === 'BLOCKED' ? '查看阻塞原因' : '继续等待当前步骤'))}</strong></div>
            </div>
            ${ended ? `<div class="ocbv-notice ${run.status === 'FAILED' ? 'bad' : 'warn'}">该运行已结束（<code>${esc(run.status)}</code>）：已提交 ${esc(prog.chapters_done ?? 0)} / ${esc(prog.chapters_total ?? 0)} 章，已结束的运行不能再暂停或恢复。<br>要再写一轮请点右上角「返回入口」重新发起；已提交的章节不会丢。</div>` : ''}
  ${renderConsistencyNotices(d0)}
            ${(() => {
              const t = run.updated_at ? Date.parse(run.updated_at) : 0
              const mins = t ? Math.floor((Date.now() - t) / 60000) : 0
              return (!ended && canPause && mins >= 3)
                ? `<div class="ocbv-notice warn">面板数据已 ${mins} 分钟没更新，可能不是真实进度：先点右上「刷新」核对，再决定是否暂停/取消。</div>`
                : ''
            })()}
            <div class="ocbv-progress"><div style="width:${percent}%"></div></div>
            <div class="ocbv-progress-line">
              <strong>${percent}%</strong>
              <span>已完成 ${esc(prog.chapters_done ?? 0)} / ${esc(prog.chapters_total ?? 0)} 章</span>
              <span>当前章：${esc(currentLabel)}</span>
              <span>${stageBlocked?'蓝图未通过，正文尚未生成':esc(prog.current_step || '')}</span>
            </div>
            ${(d0.stages || []).map(s=>`<label style="display:inline-flex;align-items:center;gap:6px;margin:6px">${esc(s.title)} ${s.done}/${s.total} <progress style="width:84px" value="${s.done}" max="${s.total}"></progress></label>`).join('')}
            ${stageBlocked && chapter ? `<div class="ocbv-notice info">
              <strong>本次确认的编排</strong><br>
              ${esc(line?.title || '剧情线')} #${esc(chapter.plotline_id ?? '未挂靠')}${line?' · 第 '+esc(line.from)+'–'+esc(line.to)+' 章':''}<br>
              本章目标：${esc(chapter.goal || (run.plan.outline_mode==='arc'?'根据阶段摘要推导':'未填写'))}
            </div>` : ''}
            ${run.failure_code ? `<div class="ocbv-notice bad">失败阶段：${esc(run.stage || '')} · 失败章节：${esc(currentLabel)} · 原因 ${esc(run.failure_code)}：${esc(failureText)}<br>下一步：${esc(failureNextStepOf(run))}</div>` : ''}
            ${run.status === 'PAUSED' ? '<div class="ocbv-notice warn">已暂停：在安全断点停止。点「恢复」继续。</div>' : ''}
          </section>

          <section class="ocbv-card">
            <h3>阶段时间线</h3>
            <div class="ocbv-timeline">${STAGES.map(([id, label], i) => `
              <div class="ocbv-tl ${i === currentRank ? 'active' : i < currentRank ? 'done' : ''}">
                <i>${i + 1}</i><span>${esc(label)}</span>
              </div>`).join('')}</div>
          </section>
        </div>

        <div class="ocbv-run-col">
          <section class="ocbv-card">
            <h3>事件日志</h3>
            <p class="ocbv-muted">最近状态消息：${esc((S.events[0] && (eventMessageOf(S.events[0]) || S.events[0].type)) || prog.current_step || '-')}</p>
            <details class="ocbv-details" open><summary>展开事件日志（${S.events.length}）</summary>
              <div class="ocbv-events">${renderEvents()}</div>
            </details>
            <div class="ocbv-actions">
              ${run.status === 'EXPORT_READY' || run.status === 'COMPLETED' ? '<button class="btn primary" data-ocbv="to-complete">进入完成页</button>' : ''}
            </div>
          </section>
        </div>

        <div class="ocbv-run-col">
          ${renderGateSummary(d0)}
          ${renderAutoFixLogCard(d0)}
          ${renderReviewMinorCard(d0)}
          ${renderRepairHistoryCard(d0)}

          <section class="ocbv-card">
            <h3>用量与费用</h3>
            <div class="ocbv-grid3">
              <div class="ocbv-metric"><span>API 调用</span><strong>${esc(usage.calls ?? 0)}</strong><span class="ocbv-muted">成功 ${esc(usage.succeeded ?? 0)} · 失败 ${esc(usage.failed ?? 0)} · 重试 ${esc(usage.retried ?? 0)}</span></div>
              <div class="ocbv-metric"><span>输入 token</span><strong>${Number(usage.prompt_tokens || 0).toLocaleString()}</strong></div>
              <div class="ocbv-metric"><span>输出 token</span><strong>${Number(usage.completion_tokens || 0).toLocaleString()}</strong></div>
              <div class="ocbv-metric"><span>推理 token</span><strong>${Number(usage.reasoning_tokens || 0).toLocaleString()}</strong></div>
              <div class="ocbv-metric"><span>缓存命中 token</span><strong>${Number(usage.prompt_cache_hit_tokens || 0).toLocaleString()}</strong></div>
              <div class="ocbv-metric"><span>预计 / 实际费用</span><strong>${money(cost.estimated_cny)} / ${money(cost.actual_cny)}</strong><span class="ocbv-muted">已占用 ${money(cost.spent_cny)} / 预算 ${money(cost.budget_cny)}</span></div>
            </div>
            ${cost.status === 'unknown' ? `<div class="ocbv-notice warn">实际费用未知：${esc(cost.unknown_reason || '未知原因')}（不会当成 0）</div>` : ''}
            <details class="ocbv-details"><summary>逐次调用账本</summary>
              <div class="ocbv-table">${renderUsageCalls(d0.usage && d0.usage.calls)}</div>
            </details>
          </section>
        </div>
      </div>`
  }

  function renderUsageCalls(calls) {
    const rows = Array.isArray(calls) ? calls : []
    if (!rows.length) return '<p class="ocbv-muted">暂无调用记录</p>'
    return rows.slice(0, 200).map((call) => `<div class="ocbv-export-row">
      <code>${esc(call.stage || 'call')}</code>
      <span>${esc(call.model || call.provider || '')} · ${esc(call.channel || '')} · ${esc(call.success === false ? '失败' : '完成')}</span>
      <span class="ocbv-muted">${esc(call.total_tokens ?? 0)} tokens · ${esc(call.actual_cost_cny ?? call.estimated_cost_cny ?? '未知')} · ${esc(call.duration_ms ?? 0)}ms</span>
    </div>`).join('')
  }

  /**
   * 事件摘要文本：SSE 帧来自 payload 展开（message 在顶层），GET /runs/:id 的事件把
   * message 放在 payload 对象里（eventRowDto）。只读顶层 message 会让详情加载的事件
   * 只显示 stage 名（如 QUALITY_CHECK），与实际事件内容对不上。
   */
  function eventMessageOf(e) {
    if (!e || typeof e !== 'object') return ''
    if (e.message) return String(e.message)
    const p = e.payload && typeof e.payload === 'object' ? e.payload : null
    return p && p.message ? String(p.message) : ''
  }

  function renderEvents() {
    return S.events.slice(0, 120).map((e) => `<div class="ocbv-event">
      <code>${esc(e.type || 'event')}</code>
      <span>${esc(eventMessageOf(e) || e.stage || '')}</span>
      <em>${esc(e.created_at || '')}</em>
    </div>`).join('') || '<p class="ocbv-muted">暂无事件</p>'
  }

  // ── 完成页 ─────────────────────────────────────────────────────────────
  // 完成页章节项的自动修复状态：带风格例外 → 残留轻微项 → 已自动修复；
  // 旧运行没有 auto_fix / quality_exception / style_exception_codes（或 T5 补的默认 null/''/[]）→ 不显示徽标、保持旧文案。
  function chapterFixInfoOf(chapter) {
    const c = chapter || {}
    const af = (c.auto_fix && typeof c.auto_fix === 'object') ? c.auto_fix : null
    const autoException = af && Array.isArray(af.exception_codes) ? af.exception_codes.filter(Boolean) : []
    const styleCodes = Array.isArray(c.style_exception_codes) ? c.style_exception_codes.filter(Boolean) : []
    const exceptionCodes = autoException.length ? autoException : styleCodes
    const hasException = exceptionCodes.length > 0 || c.quality_exception === 'style_only'
    const remaining = af && Array.isArray(af.remaining_codes) ? af.remaining_codes.filter(Boolean) : []
    const resolved = af && Array.isArray(af.resolved_codes) ? af.resolved_codes.filter(Boolean) : []
    const attempts = Number(af && af.attempts) || 0
    const dshAttempts = Number(af && af.dsh_attempts) || 0
    let status = ''
    let label = ''
    let cls = ''
    if (hasException) {
      status = 'exception'; cls = 'warn'
      label = `带风格例外提交${exceptionCodes.length ? `（${exceptionCodes.join('、')}）` : ''}`
    } else if (remaining.length) {
      status = 'remaining'; cls = 'warn'
      label = `残留 ${remaining.length} 条轻微项`
    } else if (af && (attempts > 0 || resolved.length > 0 || dshAttempts > 0)) {
      status = 'fixed'; cls = 'ok'
      label = resolved.length && attempts > 0 ? `已自动修复 ${resolved.length} 条 / 修复 ${attempts} 次`
        : resolved.length ? `已自动修复 ${resolved.length} 条`
          : `已自动修复（修复 ${attempts} 次）`
    }
    return { af, attempts, resolved, remaining, exceptionCodes, hasException, status, label, cls }
  }

  // ── 整书一致性审读（完成页） ─────────────────────────────────────────────
  // 冻结 DTO：GET /runs/:id 的 detail.book_audit（requested / status / summary / audit_hash /
  // content_hash / findings[] / dropped_count / truncated / counts）。五态一律如实显示：
  // failed / skipped / not_requested / stale 绝不显示为「通过」；done 且 0 条阻断也只能说
  // 「未发现需阻断的跨章冲突」——审读是模型辅助发现，不保证召回，界面不得把它夸大成
  // 对全文的全面检查。本区文案与检查刻意不使用「通过」字样，避免与真实门禁状态混淆。
  const BOOK_AUDIT_STATUS = {
    not_requested: { label: '未启用', cls: '' },
    done: { label: '完成', cls: 'ok' },
    failed: { label: '失败', cls: 'bad' },
    skipped: { label: '跳过', cls: 'warn' },
    stale: { label: '过期', cls: 'bad' },
    reaudit_in_progress: { label: '重新审读中', cls: 'warn' },
  }
  function bookAuditOf(detail) {
    const ba = detail && detail.book_audit
    return ba && typeof ba === 'object' ? ba : null
  }
  function normalizeBookAuditView(raw) {
    const ba = raw && typeof raw === 'object' ? raw : {}
    const findings = Array.isArray(ba.findings) ? ba.findings.filter((f) => f && typeof f === 'object') : []
    let status = String(ba.status || '')
    if (!BOOK_AUDIT_STATUS[status]) status = ba.requested === true ? 'failed' : 'not_requested'
    // 未开启的 run 不可能有审读结论：requested=false 却带其它状态时以未启用为准。
    if (ba.requested === false && status !== 'not_requested') status = 'not_requested'
    const dropped = Number(ba.dropped_count)
    return {
      requested: ba.requested === true,
      status,
      summary: String(ba.summary || ''),
      audit_hash: String(ba.audit_hash || ''),
      content_hash: String(ba.content_hash || ''),
      // 审读诚实性告警（v2 契约）：模型说 issues 但没有任何存活 finding 时不得当作“未发现”。
      model_verdict: String(ba.model_verdict || ''),
      issue_without_findings: ba.issue_without_findings === true,
      findings,
      dropped_count: Number.isFinite(dropped) && dropped > 0 ? Math.floor(dropped) : 0,
      truncated: ba.truncated === true,
      counts: ba.counts && typeof ba.counts === 'object' ? ba.counts : null,
    }
  }
  // 与 v2 冻结契约一致：blocking=true 或 ((confirmed || action==='author_decide') && (blocker|major)) 才阻断；
  // confirmed && minor、非 confirmed 且非 author_decide 只算提示（集中显示、不挡导出、无需逐条确认）。
  function isBlockingAuditFinding(f) {
    if (!f || typeof f !== 'object') return false
    const sev = String(f.severity || '')
    const blocking = (f.confirmed === true || f.action === 'author_decide') && (sev === 'blocker' || sev === 'major')
    return f.blocking === true || blocking
  }
  function auditFindingsOf(ba) {
    return ba && Array.isArray(ba.findings) ? ba.findings.filter((f) => f && typeof f === 'object') : []
  }
  function auditCountsOf(ba, findings) {
    const list = findings || auditFindingsOf(ba)
    const blocking = list.filter(isBlockingAuditFinding)
    const computed = {
      blocker: list.filter((f) => String(f.severity || '') === 'blocker').length,
      major: list.filter((f) => String(f.severity || '') === 'major').length,
      minor: list.filter((f) => String(f.severity || '') === 'minor').length,
      total: list.length,
      blocking: blocking.length,
      acknowledged: list.filter((f) => f.acknowledged === true).length,
      unacknowledged_blockers: blocking.filter((f) => f.acknowledged !== true).length,
    }
    const src = ba && ba.counts && typeof ba.counts === 'object' ? ba.counts : {}
    const pick = (k) => (Number.isFinite(Number(src[k])) ? Math.max(0, Number(src[k])) : computed[k])
    return {
      blocker: pick('blocker'), major: pick('major'), minor: pick('minor'), total: pick('total'),
      blocking: pick('blocking'), acknowledged: pick('acknowledged'), unacknowledged_blockers: pick('unacknowledged_blockers'),
    }
  }
  function auditSafeId(id) {
    return String(id === null || id === undefined ? '' : id).replace(/[^A-Za-z0-9_-]/g, '_')
  }
  function auditNoteIdOf(findingId) { return 'ocbv-audit-note-' + auditSafeId(findingId) }
  function auditAckIdOf(findingId) { return 'ocbv-audit-ack-' + auditSafeId(findingId) }
  function auditFindingDomIdOf(findingId) { return 'ocbv-audit-finding-' + auditSafeId(findingId) }
  function auditDraftKeyOf(findingId) {
    const runId = (S.run && S.run.run_id) || (S.detail && S.detail.run && S.detail.run.run_id) || ''
    return `${runId}:${String(findingId === null || findingId === undefined ? '' : findingId)}`
  }
  function auditDraftOf(findingId) {
    const drafts = S.auditDrafts && typeof S.auditDrafts === 'object' ? S.auditDrafts : {}
    const v = drafts[auditDraftKeyOf(findingId)]
    return typeof v === 'string' ? v : ''
  }
  function auditChapterLabelOf(ev) {
    const title = String((ev && ev.chapter_title) || '').trim()
    const idx = ev && ev.chapter_index
    const hasIdx = idx !== null && idx !== undefined && idx !== '' && Number.isFinite(Number(idx))
    if (hasIdx) return title ? `第 ${Number(idx)} 章 · ${title}` : `第 ${Number(idx)} 章`
    if (title) return title
    const cid = ev && ev.chapter_id
    return cid !== undefined && cid !== null && cid !== '' ? `章节 #${cid}` : '未知章节'
  }
  function renderAuditEvidence(evidence) {
    const list = Array.isArray(evidence) ? evidence.filter((e) => e && typeof e === 'object') : []
    if (!list.length) return '<p class="ocbv-muted">（该发现没有引用章节引文）</p>'
    return `<div class="ocbv-table">${list.map((ev) => `<div class="ocbv-audit-evidence">
      <div class="ocbv-muted"><strong>${esc(auditChapterLabelOf(ev))}</strong>${ev.chapter_id !== undefined && ev.chapter_id !== null && ev.chapter_id !== '' ? ` <span>· 章节 #${esc(ev.chapter_id)}</span>` : ''}</div>
      <div class="ocbv-prose">${esc(ev.quote || '')}</div>
    </div>`).join('')}</div>`
  }
  // v2 审读发现的可选作者决策字段（action/scope/weak/author_question/options/acceptance/must_keep/
  // do_not_add/suggested_action）：不是补丁/替换文本。P0 只做准备好的展示结构（问题+选项+验收/保护项，
  // 理由输入沿用既有 ack 文本框）；按方案局部修订与 decision 端点在 P1 接入，当前不假装提交入口可用。
  function renderAuditFindingMeta(f) {
    const parts = []
    const scope = String(f.scope || '')
    if (scope === 'intra_chapter') parts.push('<span class="ocbv-status">单章内矛盾</span>')
    else if (scope === 'cross_chapter') parts.push('<span class="ocbv-status">跨章冲突</span>')
    if (f.action === 'author_decide') parts.push('<span class="ocbv-status warn">需作者选口径</span>')
    else if (f.action === 'auto_fix') parts.push('<span class="ocbv-status">可机械局部修订</span>')
    if (f.weak === true) parts.push('<span class="ocbv-status warn">证据较弱</span>')
    return parts.length ? `<div class="ocbv-check-title">${parts.join(' ')}</div>` : ''
  }
  function renderAuditDecisionPrep(f) {
    const question = String(f.author_question || '').trim()
    const options = Array.isArray(f.options) ? f.options.map((o) => String(o === null || o === undefined ? '' : o).trim()).filter(Boolean) : []
    const acceptance = String(f.acceptance || '').trim()
    const suggested = String(f.suggested_action || '').trim()
    const mustKeep = Array.isArray(f.must_keep) ? f.must_keep.map((x) => String(x === null || x === undefined ? '' : x).trim()).filter(Boolean) : []
    const doNotAdd = Array.isArray(f.do_not_add) ? f.do_not_add.map((x) => String(x === null || x === undefined ? '' : x).trim()).filter(Boolean) : []
    if (!question && !options.length && !acceptance && !mustKeep.length && !doNotAdd.length && !suggested) return ''
    const rows = []
    if (suggested) rows.push(`<div class="ocbv-muted">建议处理方向（不是改文文本）：${esc(suggested)}</div>`)
    if (question) rows.push(`<div class="ocbv-notice warn" data-audit-question="${esc(String(f.id || ''))}">需作者定口径：${esc(question)}</div>`)
    if (options.length) {
      rows.push(`<div class="ocbv-muted">可选方案（作者选定后记录为决定；局部修订不会自动按方案改文，需作者在下方显式填写并确认）：</div>
        <ol class="ocbv-audit-options">${options.map((opt, index) => `<li data-audit-option="${index + 1}">${esc(opt)}</li>`).join('')}</ol>`)
    }
    if (acceptance) rows.push(`<div class="ocbv-muted">验收判据：${esc(acceptance)}</div>`)
    if (mustKeep.length) rows.push(`<div class="ocbv-muted">必须保留：${mustKeep.map((x) => esc(x)).join('；')}</div>`)
    if (doNotAdd.length) rows.push(`<div class="ocbv-muted">不得新增：${doNotAdd.map((x) => esc(x)).join('；')}</div>`)
    if (f.action === 'author_decide') {
      rows.push('<div class="ocbv-muted">这是 author_decide 类发现：阻断时须由作者选定口径或填写保留理由；不会自动按方案改文或替作者选正典。</div>')
    }
    return rows.join('')
  }
  function renderAuditWeakHint(f) {
    if (!f || f.weak !== true) return ''
    return '<div class="ocbv-notice warn">证据较弱：引文过短（不足 8 字）、在正文多处出现或重复引用，不能仅凭它认定为已验证冲突；请人工复核。</div>'
  }
  // ── P1-2 作者决定 / 选方案 / 局部修订（完成页） ─────────────────────────────
  // 契约：
  //   · POST /runs/:id/book-audit/decision  {finding_id, audit_hash, content_hash, decision, option_id?, note}
  //   · POST /runs/:id/book-audit/repair    {finding_id, chapter_id, audit_hash, content_hash, plan, patches}
  //   · POST /runs/:id/book-audit/reaudit   {confirmed:true}
  // 导出前：blocking 发现必须 acknowledged 或 decision ∈ {keep, fix, author_decision}（defer 不算解除）。
  function auditDecisionSatisfied(f) {
    if (!f || typeof f !== 'object') return false
    if (f.acknowledged === true) return true
    const d = f.decision && typeof f.decision === 'object' ? f.decision : null
    if (!d) return false
    const dv = String(d.decision || '')
    if (dv === 'author_decision') return String(d.option_id || '') !== ''
    if (dv === 'keep') return true
    // fix 只是"修复意向"：必须真的有该 finding 的成功局部修订回执（repair_applied=true）才算处理。
    // 未应用/应用失败时导出阻断必须保留（服务端同口径，见 bookAuditDecisionSatisfied）。
    if (dv === 'fix') return f.repair_applied === true
    return false
  }
  function auditDecisionLabelOf(d) {
    const dv = String((d && d.decision) || '')
    if (dv === 'keep') return '保留（keep）'
    if (dv === 'fix') return '局部修订（fix）'
    if (dv === 'defer') return '暂缓（defer）'
    if (dv === 'author_decision') return '选定口径（author_decision）'
    return dv || '未知'
  }
  function auditOptionDraftOf(findingId) {
    const drafts = S.auditOptionDrafts && typeof S.auditOptionDrafts === 'object' ? S.auditOptionDrafts : {}
    const v = drafts[auditDraftKeyOf(findingId)]
    return typeof v === 'string' ? v : ''
  }
  function auditOptionsOf(f) {
    return Array.isArray(f && f.options) ? f.options.map((o) => String(o === null || o === undefined ? '' : o).trim()).filter(Boolean) : []
  }
  function auditRepairDraftStoredOf(findingId) {
    const drafts = S.auditRepairDrafts && typeof S.auditRepairDrafts === 'object' ? S.auditRepairDrafts : {}
    return { targetKey: '', replacement: '', deleteMode: false, preview: null, ...(drafts[auditDraftKeyOf(findingId)] || {}) }
  }
  function auditRepairDraftOf(findingId) {
    const cur = auditRepairDraftStoredOf(findingId)
    const safe = auditSafeId(findingId)
    const targetEl = $('#ocbv-audit-repair-target-' + safe)
    if (targetEl) cur.targetKey = String(targetEl.value || '')
    const replEl = $('#ocbv-audit-repair-replacement-' + safe)
    if (replEl) cur.replacement = String(replEl.value || '')
    const delEl = $('#ocbv-audit-repair-delete-' + safe)
    if (delEl) cur.deleteMode = delEl.checked === true
    return cur
  }
  function auditOptionValueOf(findingId) {
    const el = $('#ocbv-audit-option-select-' + auditSafeId(findingId))
    return el ? String(el.value || '') : auditOptionDraftOf(findingId)
  }
  function auditGateSummaryOf(preview) {
    const g = preview && preview.gates && typeof preview.gates === 'object' ? preview.gates : null
    if (!g) return '未提供复核明细'
    const parts = []
    const num = g.numbers && typeof g.numbers === 'object' ? g.numbers : null
    parts.push(num ? `数字${num.ok === true ? '保持' : '变化（会被拦截）'}` : '数字未核对')
    const mk = g.must_keep && typeof g.must_keep === 'object' ? g.must_keep : null
    parts.push(mk ? `must_keep ${mk.ok === true ? '保留' : '被破坏'}` : 'must_keep 未核对')
    const dna = g.do_not_add && typeof g.do_not_add === 'object' ? g.do_not_add : null
    parts.push(dna ? `do_not_add ${dna.ok === true ? '未新增' : '被新增'}` : 'do_not_add 未核对')
    const safety = g.safety && typeof g.safety === 'object' ? g.safety : null
    parts.push(`安全门禁 ${safety && safety.ok === true ? '已核验' : '未通过'}`)
    return parts.join(' · ')
  }
  function renderAuditDecisionStatus(f) {
    const d = f && f.decision && typeof f.decision === 'object' ? f.decision : null
    if (!d) return ''
    const satisfied = auditDecisionSatisfied({ ...f, acknowledged: false })
    const opts = auditOptionsOf(f)
    let optionLabel = String(d.option_id || '')
    const m = /^opt-(\d+)$/.exec(optionLabel)
    if (m && opts[Number(m[1]) - 1]) optionLabel = `opt-${m[1]}（${opts[Number(m[1]) - 1]}）`
    const tone = satisfied ? 'success' : 'warn'
    const pendingFix = String(d.decision || '') === 'fix' && f.repair_applied !== true
    const hint = satisfied ? '' : (pendingFix
      ? '（已记录局部修订决定，但修订尚未应用：不解除导出阻断，请完成应用后重新审读）'
      : '（暂缓不解除导出阻断，仍需选定方案/保留或局部修订）')
    return `<div class="ocbv-notice ${tone}">已记录作者决定：${esc(auditDecisionLabelOf(d))}${optionLabel ? ` · 方案 ${esc(optionLabel)}` : ''} · 理由：${esc(d.note || '')}${d.at ? ` · 时间 ${esc(d.at)}` : ''}${hint}</div>`
  }
  function renderAuditDecisionControls(f, id, canAct) {
    if (!canAct) return ''
    const opts = auditOptionsOf(f)
    const selected = auditOptionDraftOf(id)
    const optionControl = opts.length
      ? `<label class="ocbv-field"><span>选定方案（author_decide 类须选方案；也可只填理由保留）</span>
          <select id="ocbv-audit-option-select-${esc(auditSafeId(id))}" data-audit-option-select="${esc(id)}">
            <option value="">（未选择方案）</option>
            ${opts.map((o, i) => `<option value="opt-${i + 1}"${selected === `opt-${i + 1}` ? ' selected' : ''}>方案 ${i + 1}：${esc(o)}</option>`).join('')}
          </select></label>
        <div class="ocbv-check-actions">
          <button class="btn small secondary" data-ocbv="audit-decide-option" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>选定方案并记录（不计费）</button>
        </div>`
      : ''
    return `<div class="ocbv-audit-decision" id="ocbv-audit-decision-${esc(auditSafeId(id))}">
      ${optionControl}
      <div class="ocbv-check-actions">
        <button class="btn small secondary" data-ocbv="audit-decide-keep" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>记录保留决定（keep，不计费）</button>
      </div>
      <div class="ocbv-muted">作者决定与理由写入决策账本（不计费、不改正文）。导出前每条阻断项须已「作者已知并保留」或已决定（keep / author_decision 选定方案；fix 仅是修复意向，需局部修订成功应用；defer 不解除阻断）。</div>
    </div>`
  }
  function renderAuditRepairControls(f, id, canAct, runId) {
    if (!canAct) return ''
    const evidence = (Array.isArray(f && f.evidence) ? f.evidence : [])
      .map((ev, index) => ({ ev, index }))
      .filter((x) => x.ev && Number(x.ev.chapter_id) > 0 && String(x.ev.quote || '').trim())
    if (!evidence.length) return ''
    const draft = auditRepairDraftStoredOf(id)
    const preview = draft.preview && typeof draft.preview === 'object' ? draft.preview : null
    const targetKeyDefault = draft.targetKey || `${evidence[0].ev.chapter_id}:${evidence[0].index}`
    const targetOptions = evidence.map(({ ev, index }) => {
      const key = `${Number(ev.chapter_id)}:${index}`
      const label = `${auditChapterLabelOf(ev)} · ${String(ev.quote || '').slice(0, 40)}${String(ev.quote || '').length > 40 ? '…' : ''}`
      return `<option value="${esc(key)}"${key === targetKeyDefault ? ' selected' : ''}>${esc(label)}</option>`
    }).join('')
    const previewHtml = preview
      ? `<div class="ocbv-notice info" id="ocbv-audit-repair-preview-${esc(auditSafeId(id))}">
          修订预览（尚未写库）：章节 #${esc(preview.chapter_id)} · op=${esc(preview.op || '')}；原句「${esc(preview.original || '')}」→ ${preview.op === 'delete' ? '（删除该段引文）' : `「${esc(preview.replacement || '')}」`}。
          复核：${esc(auditGateSummaryOf(preview))}。确认应用时会再次做 CAS 校验；若正文已变化会被拒绝（BOOK_AUDIT_REPAIR_CAS_MISMATCH / BOOK_AUDIT_REPAIR_HASH_MISMATCH）。
        </div>`
      : ''
    return `<div class="ocbv-audit-repair" id="ocbv-audit-repair-${esc(auditSafeId(id))}">
      <h4>局部修订（作者显式操作；不整章重写、不自动选正典）</h4>
      <p class="ocbv-muted">三步：选择目标引文并填写替换/删除 → 预览（只校验不写库）→ 确认应用。只改所选逐字引文这一段；数字变化、must_keep 被破坏、do_not_add 被新增或安全/红线/连续性/质量门禁不过都会被拒绝；写库前会重读正文做 CAS。</p>
      ${previewHtml}
      <label class="ocbv-field"><span>修订目标（只能选本发现的逐字引文；同章唯一出现才可授权）</span>
        <select id="ocbv-audit-repair-target-${esc(auditSafeId(id))}" data-audit-repair-target="${esc(id)}">${targetOptions}</select>
      </label>
      <label class="ocbv-check"><input type="checkbox" id="ocbv-audit-repair-delete-${esc(auditSafeId(id))}" data-audit-repair-delete="${esc(id)}"${draft.deleteMode ? ' checked' : ''}> 删除所选引文（op=delete，replacement 为空）</label>
      <label class="ocbv-field"><span>替换文本（op=replace；只填这一段引文改后的文字，不是整章重写）</span>
        <textarea id="ocbv-audit-repair-replacement-${esc(auditSafeId(id))}" data-audit-repair-replacement="${esc(id)}" rows="2" placeholder="例如：间隔比先前听到的短。">${esc(draft.replacement || '')}</textarea>
      </label>
      <div class="ocbv-check-actions">
        <button class="btn small secondary" data-ocbv="audit-repair-preview" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>预览修订（不写库）</button>
        ${preview ? `<button class="btn small primary" data-ocbv="audit-repair-apply" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>确认应用修订</button>
        <button class="btn small secondary" data-ocbv="audit-repair-cancel" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>取消预览</button>` : ''}
      </div>
      <div class="ocbv-muted">确认应用前会先以当前理由/方案记录「局部修订（fix）」决定（需 2–500 字理由；author_decide 类须先选定方案）。修订后审读查询自然变为「过期」，需重新审读并重新表态后才能导出。</div>
    </div>`
  }
  function renderAuditReauditControls(ba, runStatus) {
    if (!['stale', 'failed'].includes(ba.status)) return ''
    if (!['EXPORT_READY', 'COMPLETED'].includes(runStatus)) return ''
    return `<div class="ocbv-audit-reaudit" id="ocbv-audit-reaudit">
      <h3>重新审读（作者显式确认）</h3>
      <div class="ocbv-notice warn">重新审读会额外发起 1 次模型调用，计入本次运行的预算上限与调用次数上限（可能产生费用）；预算/次数不足会被服务端拒绝（不会静默计费）。新结果会替换当前审读记录，旧确认/决定随旧内容哈希失效，需重新表态。</div>
      <label class="ocbv-check"><input type="checkbox" id="ocbv-audit-reaudit-confirm"> 我确认额外发起 1 次模型调用（计入预算与调用次数，可能产生费用）</label>
      <div class="ocbv-check-actions"><button class="btn small primary" data-ocbv="audit-reaudit" ${S.busy ? 'disabled' : ''}>重新审读（额外 1 次调用）</button></div>
    </div>`
  }
  function renderAuditBlockingFinding(f, opts) {
    const options = opts || {}
    const id = String(f.id === null || f.id === undefined ? '' : f.id)
    const sev = String(f.severity || '')
    const conf = String(f.confidence || '')
    const acked = f.acknowledged === true
    const canAck = options.canAck === true && !acked && id !== ''
    const sevCls = sev === 'blocker' ? 'bad' : 'warn'
    const metaHtml = renderAuditFindingMeta(f)
    const prepHtml = renderAuditDecisionPrep(f)
    const weakHtml = renderAuditWeakHint(f)
    const head = `<div class="ocbv-check-title">
        <code>${esc(id || 'BA-?')}</code>
        <span class="ocbv-status ${sevCls}">${esc(sev || 'unknown')}</span>
        ${conf ? `<span class="ocbv-muted">${esc(conf)}</span>` : ''}
        ${f.topic ? `<strong>${esc(f.topic)}</strong>` : ''}
        ${acked ? '<span class="ocbv-status ok">已确认（作者已知并保留）</span>' : '<span class="ocbv-status bad">待作者确认</span>'}
      </div>
      ${metaHtml}
      <div>${esc(f.summary || '')}</div>
      ${f.why ? `<div class="ocbv-muted">原因：${esc(f.why)}</div>` : ''}
      <div class="ocbv-muted">两侧章节引文：</div>
      ${renderAuditEvidence(f.evidence)}
      ${prepHtml}
      ${weakHtml}`
    if (acked) {
      return `<div class="ocbv-check-row ${acked ? 'ok' : 'bad'}" id="${esc(auditFindingDomIdOf(id))}">
        ${head}
        <div class="ocbv-notice success">已确认（作者已知并保留）：${esc(f.ack_note || '')}${f.acknowledged_at ? ` · 确认时间 ${esc(f.acknowledged_at)}` : ''}</div>
        <button class="btn small secondary" id="${esc(auditAckIdOf(id))}" data-ocbv="ack-finding" data-finding-id="${esc(id)}" disabled>已确认（不可重复提交）</button>
      </div>`
    }
    const ackControls = canAck
      ? `<label class="ocbv-field"><span>作者理由（去首尾空白后 2–500 字；author_decide 类须写明所选口径或保留理由）</span>
          <textarea id="${esc(auditNoteIdOf(id))}" data-audit-note="${esc(id)}" rows="2" placeholder="写明你已知此冲突并决定保留 / 接受的理由（2–500 字）">${esc(auditDraftOf(id))}</textarea></label>
        <div class="ocbv-check-actions">
          <button class="btn small primary" id="${esc(auditAckIdOf(id))}" data-ocbv="ack-finding" data-finding-id="${esc(id)}" ${S.busy ? 'disabled' : ''}>作者已知并保留</button>
        </div>`
      : '<p class="ocbv-muted">当前状态不能提交作者确认（仅「导出准备」或「已完成」且审读未过期时可确认）。</p>'
    const decisionHtml = canAck ? renderAuditDecisionStatus(f) : ''
    const decisionControls = renderAuditDecisionControls(f, id, canAck)
    const repairControls = renderAuditRepairControls(f, id, canAck)
    return `<div class="ocbv-check-row ${acked ? 'ok' : 'bad'}" id="${esc(auditFindingDomIdOf(id))}">
      ${head}
      ${decisionHtml}
      ${ackControls}
      ${decisionControls}
      ${repairControls}
    </div>`
  }
  function renderAuditAdvisoryItem(f) {
    const id = String(f.id === null || f.id === undefined ? '' : f.id)
    const sev = String(f.severity || '')
    const conf = String(f.confidence || '')
    return `<div class="ocbv-check-row warn">
      <div class="ocbv-check-title">
        <code>${esc(id || 'BA-?')}</code>
        <span class="ocbv-status warn">${esc(sev || 'unknown')}</span>
        ${conf ? `<span class="ocbv-muted">${esc(conf)}</span>` : ''}
        ${f.topic ? `<strong>${esc(f.topic)}</strong>` : ''}
        <span class="ocbv-status">仅提示</span>
      </div>
      ${renderAuditFindingMeta(f)}
      <div>${esc(f.summary || '')}</div>
      ${f.why ? `<div class="ocbv-muted">原因：${esc(f.why)}</div>` : ''}
      ${renderAuditEvidence(f.evidence)}
      ${renderAuditDecisionPrep(f)}
      ${renderAuditWeakHint(f)}
    </div>`
  }
  function renderAuditStaleItem(f) {
    const id = String(f.id === null || f.id === undefined ? '' : f.id)
    const sev = String(f.severity || '')
    const conf = String(f.confidence || '')
    return `<div class="ocbv-check-row warn">
      <div class="ocbv-check-title">
        <code>${esc(id || 'BA-?')}</code>
        <span class="ocbv-status ${sev === 'blocker' || sev === 'major' ? 'bad' : 'warn'}">${esc(sev || 'unknown')}</span>
        ${conf ? `<span class="ocbv-muted">${esc(conf)}</span>` : ''}
        ${f.topic ? `<strong>${esc(f.topic)}</strong>` : ''}
        <span class="ocbv-status">已失效</span>
      </div>
      ${renderAuditFindingMeta(f)}
      <div>${esc(f.summary || '')}</div>
      ${f.why ? `<div class="ocbv-muted">原因：${esc(f.why)}</div>` : ''}
      ${renderAuditEvidence(f.evidence)}
      ${renderAuditDecisionPrep(f)}
      ${renderAuditWeakHint(f)}
    </div>`
  }
  function renderBookAuditCard(detail, run) {
    const ba = normalizeBookAuditView(bookAuditOf(detail))
    const st = BOOK_AUDIT_STATUS[ba.status] || BOOK_AUDIT_STATUS.not_requested
    const findings = ba.findings
    const counts = auditCountsOf({ ...ba, findings }, findings)
    const blocking = findings.filter(isBlockingAuditFinding)
    const advisory = findings.filter((f) => !isBlockingAuditFinding(f))
    const unacked = blocking.filter((f) => !auditDecisionSatisfied(f))
    const handledCount = blocking.length - unacked.length
    const runStatus = String((run && run.status) || '')
    const canAck = ['EXPORT_READY', 'COMPLETED'].includes(runStatus)
    const countsLine = `<div class="ocbv-table"><div class="ocbv-export-row">
        <code>计数</code>
        <span>共 ${esc(counts.total)} 条发现（blocker ${esc(counts.blocker)} · major ${esc(counts.major)} · minor ${esc(counts.minor)}）</span>
        <span class="ocbv-muted">阻断项 ${esc(counts.blocking)} · 已确认/已决定 ${esc(handledCount)} · 未确认 ${esc(unacked.length)}</span>
      </div></div>`
    const summaryLine = ba.summary ? `<p class="ocbv-muted">审读摘要：${esc(ba.summary)}</p>` : ''
    const droppedNotice = ba.dropped_count > 0
      ? `<div class="ocbv-notice warn">已剔除 ${esc(ba.dropped_count)} 条不合格候选发现（证据不足、引文未逐字命中或跨范围章节），未计入上述发现。</div>`
      : ''
    const truncatedNotice = ba.truncated
      ? `<div class="ocbv-notice warn">发现超上限被截断：只列出前 ${esc(findings.length)} 条，其余未列出。</div>`
      : ''
    let noticeHtml = ''
    let body = ''
    if (ba.status === 'not_requested') {
      noticeHtml = '<div class="ocbv-notice info">未启用整书一致性审读：本次运行没有检查跨章冲突（默认关闭，可在向导「自动托管策略」勾选开启）。未启用不阻断导出，但会如实记录在导出清单里；未启用不等于已检查（未启用 ≠ 已检查）。</div>'
    } else if (ba.status === 'failed') {
      noticeHtml = `<div class="ocbv-notice bad">审读失败：本次没有形成可用的整书审读结论（失败不阻断导出，但会如实记录在导出清单里）。不要把失败当作已检查，也不代表没有跨章冲突。${ba.summary ? `原因：${esc(ba.summary)}` : ''}</div>`
    } else if (ba.status === 'skipped') {
      noticeHtml = `<div class="ocbv-notice warn">审读被跳过：未调用模型（例如正文超过 60000 字符上限 TOO_LARGE，超限不截断、不调用）。跳过不阻断导出，但会如实记录在导出清单里；不要把跳过当作已检查。${ba.summary ? `说明：${esc(ba.summary)}` : ''}</div>`
    } else if (ba.status === 'stale') {
      noticeHtml = '<div class="ocbv-notice bad">审读已过期：审读完成后正文又被改动（内容哈希不符），本次审读结论失效。导出会被拒：正文被改动时先触发 EXPORT_HASH_MISMATCH，已提交章节集合变化时触发 EXPORT_BOOK_AUDIT_STALE。旧发现仅供回看，不能用于确认。</div>'
    } else if (ba.status === 'reaudit_in_progress') {
      noticeHtml = '<div class="ocbv-notice warn">重新审读进行中：尚未形成新的审读结论。进行中导出会被暂时拒绝（EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS）；请等待审读完成或失败后再查看结果并导出。</div>'
    } else if (ba.issue_without_findings) {
      // 模型说 issues 但候选全被剔除/为空：不得静默说“未发现”，也不得当成通过。
      const droppedHint = ba.dropped_count > 0 ? `（已剔除 ${esc(ba.dropped_count)} 条证据核验不合格的候选）` : ''
      noticeHtml = `<div class="ocbv-notice warn">审读告警：模型判定存在问题（verdict=issues），但没有任何逐字证据核验合格的发现${droppedHint}——没有可确认的发现；这不等于未发现问题。请人工复核，或重新运行审读。${ba.summary ? `模型摘要：${esc(ba.summary)}` : ''}</div>`
    } else if (!blocking.length) {
      noticeHtml = '<div class="ocbv-notice info">审读完成：未发现需阻断的跨章冲突。审读是模型辅助发现，不保证召回全部问题，不能当作对全文的全面检查。</div>'
    } else if (unacked.length) {
      noticeHtml = `<div class="ocbv-notice bad">审读完成：有 ${esc(unacked.length)} 条阻断项尚未由作者确认，导出会被拒（EXPORT_AUTHOR_DECISION_REQUIRED）。请在下方逐条填写理由并点「作者已知并保留」，或选定方案（author_decide 类）或做局部修订（fix 决定需修订成功应用后才算处理，应用后需重新审读）；确认/决定只记录作者表态，不会自动改正文。</div>`
    } else {
      noticeHtml = `<div class="ocbv-notice success">审读完成：${esc(blocking.length)} 条阻断项已全部由作者确认（作者已知并保留或已记录决定），导出时会在清单里留痕。</div>`
    }
    if (ba.status === 'done') {
      const blockingHtml = blocking.length
        ? `<h3>阻断项（${esc(blocking.length)} 条，须逐条由作者确认或决定）</h3>${blocking.map((f) => renderAuditBlockingFinding(f, { canAck })).join('')}`
        : ''
      const advisoryHtml = advisory.length
        ? `<details class="ocbv-details" id="ocbv-audit-advisory"><summary>提示级发现（${esc(advisory.length)} 条，不阻断导出）</summary>
            <p class="ocbv-muted">以下为 minor 或 hypothesis 级提示：集中列出供参考，不阻断导出，无需逐条确认。</p>
            ${advisory.map(renderAuditAdvisoryItem).join('')}
          </details>`
        : ''
      body = `${summaryLine}${countsLine}${droppedNotice}${truncatedNotice}${blockingHtml}${advisoryHtml}`
    } else if (ba.status === 'stale') {
      const staleList = findings.length
        ? `<details class="ocbv-details"><summary>过期审读的旧发现（${esc(findings.length)} 条，已失效，不可确认）</summary>
            ${summaryLine}${countsLine}${droppedNotice}${truncatedNotice}
            ${findings.map(renderAuditStaleItem).join('')}
          </details>`
        : ''
      body = `${staleList}${renderAuditReauditControls(ba, runStatus)}`
    } else if (ba.status === 'failed') {
      body = renderAuditReauditControls(ba, runStatus)
    }
    return `<section class="ocbv-card" id="ocbv-book-audit">
      <div class="ocbv-run-head">
        <h2>整书一致性审读</h2>
        <div><span class="ocbv-status ${esc(st.cls)}" id="ocbv-book-audit-status">${esc(st.label)}</span></div>
      </div>
      ${noticeHtml}
      ${body}
      <p class="ocbv-muted">整书审读为可选（默认关闭），只在开启时于全部章节提交后额外调用一次模型：只报告跨章或单章内可举证的冲突（含需作者定口径的称谓/规则问题），不自动改文、不替作者选正典；仅 (confirmed 或 author_decide) 且 blocker/major 的发现阻断导出，须由作者逐条选方案/填写理由保留或做作者显式确认的局部修订后才能导出。局部修订只改 finding 引文锚定的片段、绝不整章重写；修订后审读过期，需作者显式确认并重新审读（额外 1 次调用，计入预算/次数）。</p>
    </section>`
  }
  // 导出区的审读门禁提示：有未确认阻断项 / 已过期时如实说明导出会被拒，但不禁用导出按钮——
  // 门禁判定以服务端为准，这样作者点导出能拿到 EXPORT_AUTHOR_DECISION_REQUIRED / EXPORT_BOOK_AUDIT_STALE
  // 的真实明细，而不是前端替服务端把按钮藏起来。
  function renderExportAuditHint(detail, run) {
    const ba = normalizeBookAuditView(bookAuditOf(detail))
    if (ba.status === 'stale') {
      return '<div class="ocbv-notice bad" id="ocbv-export-audit-hint">整书审读已过期（审读完成后正文又被改动）：导出会被拒——正文被改动先触发 EXPORT_HASH_MISMATCH，已提交章节集合变化触发 EXPORT_BOOK_AUDIT_STALE；请在审读区做作者显式确认的「重新审读」（额外 1 次调用，计入预算/次数）后再导出。</div>'
    }
    if (ba.status === 'reaudit_in_progress') {
      return '<div class="ocbv-notice warn" id="ocbv-export-audit-hint">整书重新审读正在进行中：完成前导出会被拒绝（EXPORT_BOOK_AUDIT_REAUDIT_IN_PROGRESS），请等待审读结束后再导出。</div>'
    }
    if (ba.status !== 'done') return ''
    const unacked = ba.findings.filter(isBlockingAuditFinding).filter((f) => !auditDecisionSatisfied(f))
    if (!unacked.length) return ''
    return `<div class="ocbv-notice bad" id="ocbv-export-audit-hint">还有 ${esc(unacked.length)} 条整书审读阻断项未由作者确认：点击导出会被拒（EXPORT_AUTHOR_DECISION_REQUIRED），请先在本页「整书一致性审读」区逐条填写理由并点「作者已知并保留」（或选定方案/做局部修订）。</div>`
  }

  // M5/M2 一致性摘要（story_state / fact_ledger）：不阻断导出，只如实展示/记录。
  // 字段来自 GET /runs/:id 的 story_state_summary / fact_ledger_summary（旧运行没有这些字段 → 不渲染）。
  function renderConsistencyNotices(detail) {
    const d = detail && typeof detail === 'object' ? detail : {}
    const ss = d.story_state_summary && typeof d.story_state_summary === 'object' ? d.story_state_summary : null
    const fl = d.fact_ledger_summary && typeof d.fact_ledger_summary === 'object' ? d.fact_ledger_summary : null
    const rows = []
    if (ss) {
      const st = String(ss.status || 'unknown')
      const warn = ['empty', 'pending', 'failed'].includes(st)
      const tone = st === 'failed' ? 'bad' : st==='pending' ? 'warn' : 'info'
      const base = warn
        ? `故事状态（story_state）：${st}——本次没有可用的已确认状态事实；不阻断导出，也不会替作者确认任何时态/状态绑定。`
        : `故事状态（story_state）：${st}。`
      const warnings = Array.isArray(ss.warnings) && ss.warnings.length ? ` ${ss.warnings.slice(0, 3).map((x) => String(x)).join('；')}` : ''
      rows.push(`<div class="ocbv-notice ${tone}" id="ocbv-story-state-notice">${esc(base + warnings + (st==='empty' && d.run?.failure_code==='OUTLINE_STAGE_MISMATCH' ? ' 故事状态为空不会触发阶段校验失败。' : ''))}</div>`)
    }
    if (fl) {
      const live = d.fact_ledger_live && typeof d.fact_ledger_live === 'object' && Number(d.fact_ledger_live.entries) > 0
        ? d.fact_ledger_live : null
      const pendingList = Array.isArray(d.fact_ledger_pending)
        ? d.fact_ledger_pending.filter((x) => x && typeof x === 'object') : []
      // 有实时账本（已存在条目）时以实时计数为准（作者确认/拒绝后立即更新）；否则沿用回执摘要。
      const pending = live ? Math.max(0, Number(live.pending_author) || 0) : Math.max(0, Number(fl.pending_author) || 0)
      const entries = live ? Number(live.entries) : Number(fl.entries)
      const extra = Number.isFinite(entries) && entries >= 0 ? `（事实账本条目约 ${entries} 条）` : ''
      const text = pending > 0
        ? `事实账本（fact_ledger）：有 ${pending} 条 pending_author 待作者确认${extra}——不阻断导出，也不会自动替作者确认或静默覆盖正典；可在下方确认采用或拒绝。`
        : `事实账本（fact_ledger）：无 pending_author 待作者确认${extra}。`
      let pendingHtml = ''
      if (pending > 0 && pendingList.length) {
        const runStatus = String((d.run && d.run.status) || '')
        const canDecideLedger = ['EXPORT_READY', 'COMPLETED'].includes(runStatus)
        const rowsHtml = pendingList.map((e, idx) => {
          const valText = JSON.stringify(e.value === undefined ? null : e.value)
          const effList = Array.isArray(e.current_effective) ? e.current_effective : []
          const effText = effList.length
            ? effList.map((x) => `${JSON.stringify(x && x.value)}（第 ${x && x.chapter_id} 章）`).join('；')
            : ''
          const chapterId = Number(e.chapter_id) || 0
          return `<div class="ocbv-export-row" id="ocbv-fact-ledger-entry-${idx}">
            <code>${esc(e.id || '')}</code>
            <span>${esc(String(e.subject || ''))}·${esc(String(e.attribute || ''))} = ${esc(valText)} <span class="ocbv-muted">（第 ${esc(chapterId)} 章）</span></span>
            <span class="ocbv-muted">引文：${esc(String((e.evidence && e.evidence.quote) || '').slice(0, 120))}</span>
            <span class="ocbv-muted">当前生效对照：${esc(effText || '无（该实体当前没有 effective 值）')}</span>
            <button class="btn small primary" data-ocbv="fact-ledger-confirm" data-entry-index="${idx}" ${S.busy || !canDecideLedger ? 'disabled' : ''}>确认采用</button>
            <button class="btn small secondary" data-ocbv="fact-ledger-reject" data-entry-index="${idx}" ${S.busy || !canDecideLedger ? 'disabled' : ''}>拒绝</button>
          </div>`
        }).join('')
        pendingHtml = `<details class="ocbv-details" id="ocbv-fact-ledger-pending" open>
          <summary>待作者确认的事实（${esc(pending)} 条；只含 pending_author，不生效、不注入后续正文）</summary>
          <p class="ocbv-muted">确认采用：新值成为该实体当前生效值，同实体旧 effective 值标为 superseded（保留历史）；拒绝：本条目标为 superseded（保留历史）。状态变更写入决策/事件留痕，不会自动确认时态/状态绑定。</p>
          ${canDecideLedger ? '' : '<p class="ocbv-muted">运行尚未结束：这里只展示待确认事实；待运行进入「导出准备/已完成」后才能确认或拒绝，避免后续章节提交覆盖作者决定。</p>'}
          <div class="ocbv-table">${rowsHtml}</div>
          ${d.fact_ledger_pending_truncated === true ? '<p class="ocbv-muted">待确认条目超过 100 条，仅显示前 100 条；其余可通过 GET /runs/:id/fact-ledger 查看。</p>' : ''}
        </details>`
      } else if (pending > 0) {
        pendingHtml = '<div class="ocbv-muted">待确认条目明细暂不可用（账本表为空或读取失败）；可稍后点「刷新预览」再试。</div>'
      }
      rows.push(`<div class="ocbv-notice ${pending > 0 ? 'warn' : 'info'}" id="ocbv-fact-ledger-notice">${esc(text)}${pendingHtml}</div>`)
    }
    return rows.join('')
  }

  // M1 显式红线 override 入口：只有导出 409 EXPORT_REDLINE_BLOCKED 后才出现；只发 redline_override 字段，
  // 绝不发送 force/override/skip_redline 等未授权字段；不会跳过 hash/密钥/连续性/审读门禁。
  function renderRedlineOverrideSection() {
    const ov = S.exportOverride && typeof S.exportOverride === 'object' ? S.exportOverride : null
    if (!ov) return ''
    const detail = ov.detail && typeof ov.detail === 'object' ? ov.detail : {}
    const legacy = Number(detail.legacy_total) || 0
    const sourced = Number(detail.sourced_total) || 0
    const total = Number(detail.total) || (legacy + sourced)
    const threshold = Number(detail.threshold) || 3
    const hits = Array.isArray(detail.hits) ? detail.hits.slice(0, 10) : []
    const hitsHtml = hits.length
      ? `<div class="ocbv-table">${hits.map((h) => `<div class="ocbv-export-row"><code>${esc(h.pattern || '')}</code><span>${esc(h.kind || '')}</span><span class="ocbv-muted">${esc(h.count ?? '')} 次 · ${h.sourced === true ? 'sourced（仅提示）' : 'legacy（阻断）'}</span></div>`).join('')}</div>`
      : ''
    return `<div class="ocbv-notice bad" id="ocbv-redline-override">
      <h3>显式覆盖红线门禁（仅在确认保留这些命中时）</h3>
      <p>导出被拒（EXPORT_REDLINE_BLOCKED）：legacy 红线 ${esc(legacy)} 处（阈值 ≥${esc(threshold)} 阻断）；sourced 红线 ${esc(sourced)} 处（仅提示，不阻断）；合计 ${esc(total)} 处。</p>
      ${hitsHtml}
      <p class="ocbv-muted">覆盖只越过「legacy≥${esc(threshold)}」红线门禁；<strong>不会</strong>跳过 hash、密钥、连续性、整书审读门禁，也不会改动正文/正典。覆盖会写入决策账本（EXPORT_REDLINE_OVERRIDDEN）与导出清单（含理由）。</p>
      <label class="ocbv-check"><input type="checkbox" id="ocbv-redline-override-confirm" ${ov.confirmed === true ? 'checked' : ''}> 我确认知晓并愿意保留这些 legacy 红线命中，仍要导出</label>
      <label class="ocbv-field"><span>覆盖理由（去首尾空白后 2–500 字；会写入导出清单）</span>
        <textarea id="ocbv-redline-override-reason" rows="2" placeholder="写明为什么确认保留这些 legacy 红线命中（2–500 字）">${esc(ov.reason || '')}</textarea></label>
      <div class="ocbv-check-actions">
        <button class="btn small primary" data-ocbv="export-redline-override" ${S.busy ? 'disabled' : ''}>显式覆盖并导出</button>
        <button class="btn small secondary" data-ocbv="refresh-preview" ${S.busy ? 'disabled' : ''}>刷新预览</button>
      </div>
    </div>`
  }

  function renderComplete() {
    const preview = S.preview
    if (!preview) return '<section class="ocbv-card"><p class="ocbv-muted">正在加载预览…</p></section>'
    // 结论卡只给计数是不够的：作者看到"2 章有残留问题"却点不到是哪两章、改什么。
    // 章节级明细由 renderQualityIssues 单独成卡，这里只保留计数与章号索引。
    const issueChapters = preview.chapters.filter((c) => Array.isArray(c.issues) && c.issues.length)
    const issueTotal = issueChapters.reduce((n, c) => n + c.issues.length, 0)
    const exceptionChapters = preview.chapters.filter((c) => chapterFixInfoOf(c).hasException)
    const remainingOnlyChapters = preview.chapters.filter((c) => {
      const info = chapterFixInfoOf(c)
      return info.remaining.length > 0 && !info.hasException
    })
    const flaggedChapters = preview.chapters.filter((c) => {
      const info = chapterFixInfoOf(c)
      return (Array.isArray(c.issues) && c.issues.length > 0) || info.hasException || info.remaining.length > 0
    })
    // 带例外/残留时不得显示「全部通过」；旧运行（无 auto_fix 字段、无例外、无残留）仍按旧口径显示。
    const conclusionParts = []
    if (exceptionChapters.length) conclusionParts.push(`${exceptionChapters.length} 章带风格例外提交`)
    if (issueChapters.length) conclusionParts.push(`${issueChapters.length} 章有残留问题`)
    if (remainingOnlyChapters.length && !issueChapters.length) conclusionParts.push(`${remainingOnlyChapters.length} 章有残留轻微项`)
    const ok = preview.chapters.filter((c) => c.is_formal).length
    // 没有任何已提交章节时不能写「全部通过」：多数是提交过的章节之后被删除（preview 里该章为 MISSING），
    // 导出会 409 NO_COMMITTED_CHAPTERS。必须如实说"无已提交章节"并给可执行的恢复入口。
    const conclusionText = conclusionParts.length ? conclusionParts.join('；') : (ok === 0 ? '无已提交章节' : '全部通过')
    const hasMissingChapters = preview.chapters.some((c) => c.status === 'MISSING')
    const formats = S.exportResult ? S.exportResult.formats || [] : []
    const unsupported = S.exportResult ? S.exportResult.unsupported || [] : []
    const active = (S.run && S.run.status) || ''
    const completeRun = S.run || (S.detail && S.detail.run) || {}
    const finishedAt = S.run && S.run.finished_at ? S.run.finished_at : ''
    return `
      <section class="ocbv-card">
        <h2>成书完成摘要</h2>
        <div class="ocbv-grid3">
          <div class="ocbv-metric"><span>作品 / work_id</span><strong>${esc(preview.title)}<br><span class="ocbv-muted">#${esc(preview.work_id)}</span></strong></div>
          <div class="ocbv-metric"><span>run_id</span><strong class="ocbv-small">${esc(preview.run_id)}</strong></div>
          <div class="ocbv-metric"><span>完成时间</span><strong class="ocbv-small">${esc(finishedAt || '未完成')}</strong></div>
          <div class="ocbv-metric"><span>卷 / 章</span><strong>${preview.volumes.length} 卷 / ${preview.chapters.length} 章</strong></div>
          <div class="ocbv-metric"><span>已提交章节</span><strong>${ok}</strong></div>
          <div class="ocbv-metric"><span>总字数</span><strong>${preview.summary.chars.toLocaleString()}</strong></div>
          <div class="ocbv-metric"><span>质检结论</span><strong>${esc(conclusionText)}</strong>${flaggedChapters.length ? `<span class="ocbv-muted">${flaggedChapters.map((c) => `第 ${c.index} 章`).join('、')}</span>` : ''}</div>
          <div class="ocbv-metric"><span>连续性 / 红线</span><strong>${S.run && S.run.failure_code ? esc(S.run.failure_code) : '未见硬冲突'}</strong></div>
          <div class="ocbv-metric"><span>未解决问题</span><strong>${issueTotal}</strong></div>
        </div>
        ${active === 'EXPORT_READY' ? '<div class="ocbv-notice info">运行已到导出准备。导出动作需要你在下面明确选择格式后才会执行。</div>' : ''}
        ${ok === 0 ? `<div class="ocbv-notice bad">本次运行没有已提交章节${hasMissingChapters ? '（提交过的章节已不在作品库中，可能已被删除）' : ''}：不能导出空文件。${active === 'EXPORT_READY' ? '该运行仍占用着本作品的发起锁，先取消它才能重新发起新运行。 <button class="btn small secondary" data-ocbv="cancel-and-home">取消该运行并返回入口</button>' : ''}</div>` : ''}
      </section>

      ${renderConsistencyNotices(S.detail)}
      ${renderBookAuditCard(S.detail, completeRun)}

      ${renderQualityIssues(preview.chapters)}

      <section class="ocbv-card">
        <h2>预览（只含已提交章节）</h2>
        <p class="ocbv-muted">${esc(preview.formal_notice || '')}</p>
        ${preview.chapters.map((c) => {
          const fixInfo = chapterFixInfoOf(c)
          const fixBadge = fixInfo.label ? ` <span class="ocbv-status ${fixInfo.cls}">${esc(fixInfo.label)}</span>` : ''
          return `
          <details class="ocbv-details" ${c.is_formal ? '' : 'disabled'}>
            <summary>${c.index}. ${esc(c.title)} <span class="ocbv-status ${c.is_formal ? 'ok' : c.status === 'SKIPPED' ? 'warn' : 'bad'}">${c.is_formal ? '已提交' : c.status === 'SKIPPED' ? '跳过' : c.status === 'DRAFT_ONLY' ? '仅候选草稿' : '未生成'}</span>${fixBadge} <span class="ocbv-muted">${c.chars} 字</span></summary>
            ${c.is_formal ? `<div class="ocbv-prose">${esc(c.content)}</div>` : `<p class="ocbv-muted">${esc(c.message || '没有可预览的正式正文')}</p>`}
          </details>`
        }).join('')}
      </section>

      <section class="ocbv-card" id="ocbv-export-card">
        <h2>导出</h2>
        <p class="ocbv-muted">导出前会检查：只含已提交章节、逐章 hash、密钥扫描、连续性硬冲突、整书审读阻断项是否已由作者逐条确认（作者已知并保留）。整书审读失败 / 跳过 / 未启用不阻断导出，但会如实记录在导出清单里。不自动上传远端。</p>
        ${renderExportAuditHint(S.detail, completeRun)}
        ${renderRedlineOverrideSection()}
        <div class="ocbv-grid2">
          ${['md:Markdown', 'txt:TXT', 'docx:DOCX', 'epub:EPUB', 'pdf:PDF'].map((x) => {
            const [k, label] = x.split(':')
            return `<label class="ocbv-check"><input type="checkbox" class="ocbv-format" value="${k}" ${k === 'pdf' ? '' : 'checked'}> 导出 ${label}</label>`
          }).join('')}
        </div>
        <div class="ocbv-actions">
          <button class="btn primary" data-ocbv="export">按所选格式导出</button>
          <button class="btn secondary" data-ocbv="refresh-preview">刷新预览</button>
          <button class="btn secondary" data-ocbv="back-to-work">返回作品</button>
          ${active === 'EXPORT_READY' ? '<button class="btn secondary" data-ocbv="cancel-and-home">取消该运行并返回入口</button>' : ''}
        </div>
        ${formats.length ? `<h3>已生成产物</h3><div class="ocbv-table">${formats.map((f) => `<div class="ocbv-export-row"><code>${esc(f.format || '')}</code><span>${esc(f.path || '')}</span><span class="ocbv-muted">sha256 ${esc((f.sha256 || '').slice(0, 16))}… · ${esc(f.bytes ?? '')} 字节</span></div>`).join('')}</div>` : ''}
        ${unsupported.length ? `<div class="ocbv-notice warn">${unsupported.map((u) => `不支持 ${esc(u.kind)}：缺少 ${esc(u.missing || '')}；${esc(u.why || u.reason || '')}`).join('<br>')}</div>` : ''}
        ${S.exportResult && S.exportResult.manifest_path ? `<p class="ocbv-muted">交付清单：<code>${esc(S.exportResult.manifest_path)}</code> · 交付 hash <code>${esc((S.exportResult.deliverable_hash || '').slice(0, 20))}…</code></p>` : ''}
      </section>`
  }

  // 完成页「哪章有问题」。质检判据的 message 本身就写着改法（"上限建议 1 次""应改为引入新问题/代价"），
  // 所以这里不另起一套建议：原样列出判据文本，只额外标出严重度。major/critical 说明该章按门禁本不该
  // 提交，必须让作者自己复核，不能和 minor 混成一句"不影响交付"。
  function renderQualityIssues(chapters) {
    const list = Array.isArray(chapters) ? chapters : []
    const withIssues = list.filter((c) => Array.isArray(c.issues) && c.issues.length)
    const fixFlagged = list.filter((c) => {
      const info = chapterFixInfoOf(c)
      return info.hasException || info.remaining.length > 0
    })
    // 逐章复审遗留 minor：质检门禁之外的意见，单独列出（不阻断交付，也不混进质检问题计数）。
    const reviewMinorRows = []
    for (const c of list) {
      for (const f of reviewMinorsOfChapter(c)) {
        reviewMinorRows.push({
          chapterLabel: `第 ${c.index} 章`, chapterIndex: c.index, quote: f.quote, issue: f.issue, impact: f.impact,
        })
      }
    }
    const reviewMinorHtml = reviewMinorRows.length
      ? `<h3>逐章复审遗留 minor（不阻断）</h3>
        <p class="ocbv-muted">逐章 AI 复审标为 minor 且未被宿主升级为阻断项的意见共 ${reviewMinorRows.length} 条：它们没有进入阻断修复，仅供作者复核。</p>
        <div class="ocbv-table">${reviewMinorRowsHtml(reviewMinorRows.slice(0, 100))}</div>`
      : ''
    if (!withIssues.length && !fixFlagged.length) {
      // 没有任何已提交章节时不能说"已提交章节的质检全部通过"（0 章通过 = 没有结论）：
      // 典型场景是提交过的章节之后被删除（MISSING），必须如实说无法给质检结论。
      const formal = list.filter((c) => c && c.is_formal)
      if (!formal.length) {
        const missing = list.filter((c) => c && c.status === 'MISSING').length
        return `<section class="ocbv-card">
          <h2>残留问题与修改建议</h2>
          <div class="ocbv-notice warn">本次运行没有已提交章节${missing ? `（${missing} 章已不在作品库中，可能已被删除）` : ''}：无法给出质检结论。</div>
        </section>`
      }
      return `<section class="ocbv-card">
        <h2>残留问题与修改建议</h2>
        <div class="ocbv-notice success">本次运行没有残留问题：已提交章节的质检全部通过。</div>
        ${reviewMinorHtml}
      </section>`
    }
    const sevOf = (issue) => String(issue.severity || 'unknown')
    const clsOf = (sev) => (sev === 'major' || sev === 'critical' ? 'bad' : 'warn')
    const total = withIssues.reduce((n, c) => n + c.issues.length, 0)
    const hasBlocking = withIssues.some((c) => c.issues.some((i) => clsOf(sevOf(i)) === 'bad'))
    const issueChapterHtml = withIssues.map((c) => {
      const worst = c.issues.some((i) => clsOf(sevOf(i)) === 'bad') ? 'bad' : 'warn'
      const info = chapterFixInfoOf(c)
      const fixBadge = info.label ? ` <span class="ocbv-status ${info.cls}">${esc(info.label)}</span>` : ''
      return `
        <details class="ocbv-details" open>
          <summary>${c.index}. ${esc(c.title)} <span class="ocbv-status ${worst}">${c.issues.length} 条</span>${fixBadge}${c.is_formal ? '' : ' <span class="ocbv-muted">（未提交）</span>'}</summary>
          <div class="ocbv-table">${c.issues.map((i) => `<div class="ocbv-export-row">
            <code>${esc(i.code || 'ISSUE')}</code>
            <span>${esc(i.message || '')}</span>
            <span class="ocbv-status ${clsOf(sevOf(i))}">${esc(sevOf(i))}</span>
          </div>`).join('')}</div>
        </details>`
    }).join('')
    // 有些章节没有 issues 明细，但 auto_fix.remaining_codes / exception_codes 如实标出了残留或例外，
    // 也必须在这里展示，不能落进上面的「全部通过」文案。
    const flaggedWithoutIssues = fixFlagged.filter((c) => !(Array.isArray(c.issues) && c.issues.length))
    const fixOnlyHtml = flaggedWithoutIssues.map((c) => {
      const info = chapterFixInfoOf(c)
      const rows = []
      if (info.hasException) {
        rows.push(`<div class="ocbv-export-row"><code>EXCEPTION_CODES</code><span>${esc(info.exceptionCodes.length ? info.exceptionCodes.join('、') : 'style_only')}</span><span class="ocbv-status warn">带风格例外提交</span></div>`)
      }
      if (info.remaining.length) {
        rows.push(`<div class="ocbv-export-row"><code>REMAINING_CODES</code><span>${esc(info.remaining.join('、'))}</span><span class="ocbv-status warn">残留 ${info.remaining.length} 条轻微项</span></div>`)
      }
      return `
        <details class="ocbv-details" open>
          <summary>${c.index}. ${esc(c.title)}${info.label ? ` <span class="ocbv-status ${info.cls}">${esc(info.label)}</span>` : ''}${c.is_formal ? '' : ' <span class="ocbv-muted">（未提交）</span>'}</summary>
          <div class="ocbv-table">${rows.join('')}</div>
        </details>`
    }).join('')
    const intro = withIssues.length
      ? `${withIssues.length} 章共 ${total} 条。按章列出：左侧是判据代码，「问题」一栏是判据原文——括号里的上限/应改为就是修改方向，右侧是严重度。`
      : `${flaggedWithoutIssues.length} 章没有 issues 明细，但自动修复状态带有残留轻微项或风格例外：如实列出，未完全修复不等于质检通过。`
    const bottom = hasBlocking
      ? '其中含 major/critical 级问题：该章按门禁本不该提交，请回作品页复核正文后再决定是否重跑。'
      : (fixFlagged.length
        ? '以上残留/例外如实列出：自动修复后仍存在的轻微项或风格例外仍属于未完全修复；要动手改就点下面「返回作品」，打开对应章节按上面的方向手改。'
        : '以上都是 minor 级残留，不阻断交付；要动手改就点下面「返回作品」，打开对应章节按上面的方向手改。')
    return `<section class="ocbv-card">
      <h2>残留问题与修改建议</h2>
      <p class="ocbv-muted">${intro}</p>
      ${issueChapterHtml}${fixOnlyHtml}
      ${reviewMinorHtml}
      <p class="ocbv-muted">${bottom}</p>
    </section>`
  }

  // ── 事件绑定 ───────────────────────────────────────────────────────────
  function bindAll() {
    if (!root || boundRoot === root) return
    if (boundRoot) {
      boundRoot.removeEventListener('click', onClick)
      boundRoot.removeEventListener('input', onInput)
    }
    root.addEventListener('click', onClick)
    root.addEventListener('input', onInput)
    boundRoot = root
  }

  /**
   * 费用上限输入时的即时反馈：超过当前生效上限就展开金额级确认块，且**改数字立刻让旧勾选失效**。
   * 为什么要这么紧：确认确认的是"这一笔金额"，不是"允许随便多大"——
   * 勾了 10 元之后把数字改成 50 元还能直接保存，等于确认形同虚设。
   */
  function onInput(ev) {
    const el = ev && ev.target
    if (!el) return
    // 整书审读理由草稿：每次输入都记下来，校验失败/重渲染后不丢作者已写的理由。
    const auditNoteFor = typeof el.getAttribute === 'function' ? el.getAttribute('data-audit-note') : null
    if (auditNoteFor) {
      S.auditDrafts = S.auditDrafts && typeof S.auditDrafts === 'object' ? S.auditDrafts : {}
      S.auditDrafts[auditDraftKeyOf(auditNoteFor)] = String(el.value || '')
      return
    }
    // P1-2 作者决策 / 局部修订草稿（重渲染后不丢已选方案与替换文本）。
    const attr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : null)
    const optionFor = attr('data-audit-option-select')
    if (optionFor) {
      S.auditOptionDrafts = S.auditOptionDrafts && typeof S.auditOptionDrafts === 'object' ? S.auditOptionDrafts : {}
      S.auditOptionDrafts[auditDraftKeyOf(optionFor)] = String(el.value || '')
      return
    }
    const repairFor = attr('data-audit-repair-target') || attr('data-audit-repair-replacement') || attr('data-audit-repair-delete')
    if (repairFor) {
      S.auditRepairDrafts = S.auditRepairDrafts && typeof S.auditRepairDrafts === 'object' ? S.auditRepairDrafts : {}
      const key = auditDraftKeyOf(repairFor)
      const cur = { targetKey: '', replacement: '', deleteMode: false, preview: null, ...(S.auditRepairDrafts[key] || {}) }
      if (attr('data-audit-repair-target')) cur.targetKey = String(el.value || '')
      if (attr('data-audit-repair-replacement')) cur.replacement = String(el.value || '')
      if (attr('data-audit-repair-delete')) cur.deleteMode = el.checked === true
      S.auditRepairDrafts[key] = cur
      return
    }
    if (el.id === 'ocbv-redline-override-reason') {
      if (S.exportOverride && typeof S.exportOverride === 'object') S.exportOverride.reason = String(el.value || '')
      return
    }
    if (el.id !== 'ocbv-auto-budget') return
    syncBudgetAckBlock()
  }

  function syncBudgetAckBlock() {
    const input = $('#ocbv-auto-budget')
    const block = $('#ocbv-budget-ack-block')
    if (!input || !block) return
    const cap = Number(S.wizard && S.wizard.budget_cap_cny) > 0 ? Number(S.wizard.budget_cap_cny) : 2
    const v = Number(input.value)
    const over = Number.isFinite(v) && v > 0 && v > cap
    block.hidden = !over
    const amount = $('#ocbv-budget-ack-amount')
    if (amount) amount.textContent = over ? String(v) : ''
    const ack = $('#ocbv-budget-ack')
    if (ack) {
      // 金额变了 → 之前那次勾选不再代表这个金额，必须重新勾。
      if (!over || String(input.dataset.ackFor || '') !== String(v)) ack.checked = false
    }
    if (over) input.dataset.ackFor = String(v)
    else delete input.dataset.ackFor
  }

  async function onClick(ev) {
    const el = ev.target.closest('[data-ocbv]')
    if (!el) return
    const action = el.getAttribute('data-ocbv')
    try {
      if (action === 'copy-diag') { await copyDiag(); return }
      if (action === 'home') {
        cleanup(); S.activeConflict = null; S.screen = 'landing'; S.run = null; S.detail = null; S.preview = null; S.exportResult = null; S.autoFixOpen = false; S.auditDrafts = {}; S.auditOptionDrafts = {}; S.auditRepairDrafts = {}; S.exportOverride = null
        // 回入口时刷新作品列表：否则运行期间占用的 active_run 标记不会出现，作者点书仍要走到确认才报错。
        try { await loadWorkOptions() } catch (_) {}
        renderAll(); return
      }
      if (action === 'close-active-run') { await closeActiveRun(el.dataset.runId, el.dataset.workId); return }
      if (action === 'dismiss-conflict') { S.activeConflict = null; S.screen = 'landing'; renderAll(); return }
      if (action === 'toggle-autofix') { S.autoFixOpen = !S.autoFixOpen; renderAll(); return }
      if (action === 'cancel-and-home') {
        // 完成页的逃生口：EXPORT_READY 运行仍占着作品的 active_work_id（新运行会被 WORK_RUN_ACTIVE 拒绝）；
        // 若已提交章节被删（导出 409 NO_COMMITTED_CHAPTERS）旧版本既不能导出也不能取消，整部作品锁死。
        // 这里先调服务端取消（非终态才允许；已是终态会 409 —— 忽略并照样回入口），再清掉本地运行并回入口。
        const cancelId = S.run && S.run.run_id
        let cancelled = false
        if (cancelId) {
          try {
            const r = await api('POST', `/runs/${encodeURIComponent(cancelId)}/cancel`)
            cancelled = true
            if (r && r.run) S.run = r.run
          } catch (_) { /* 已是终态（COMPLETED/CANCELLED/FAILED）时取消会被拒：不阻断返回入口 */ }
        }
        cleanup()
        try { localStorage.removeItem(LS_RUN) } catch (_) {}
        S.run = null; S.detail = null; S.preview = null; S.events = []; S.exportResult = null; S.error = null; S.autoFixOpen = false; S.auditDrafts = {}; S.auditOptionDrafts = {}; S.auditRepairDrafts = {}
        S.screen = 'landing'
        notice(cancelled ? '已取消该运行：作品已释放，可以回入口重新发起新运行' : '已返回入口：可以重新发起新运行', 'success')
        renderAll()
        return
      }
      if (action === 'new-work') { await startNewWizard(); return }
      if (action === 'pick-work') { await startExistingWizard(Number(el.dataset.workId)); return }
      if (action === 'choose-work') { await chooseWork(Number(el.dataset.workId)); return }
      if (action === 'resume-last') { await boot(); return }
      if (action === 'save-exit') { cleanup(); S.wizard = null; S.run = null; S.stepWarnings = null; S.screen = 'landing'; notice('已保存并退出：下次可从这里恢复', 'success'); renderAll(); return }
      if (action === 'goto-step') { await saveCurrentStep(); S.stepIndex = Number(el.dataset.stepIndex) || 0; renderAll(); return }
      if (action === 'prev-step') { await saveCurrentStep(); S.stepIndex = Math.max(0, S.stepIndex - 1); renderAll(); return }
      if (action === 'next-step') { await nextStep(); return }
      if (action === 'goto-step-name') {
        const hadAction = !!(S.notice && S.notice.action)
        const stayed = await jumpToTarget(el.dataset.stepName)
        if (stayed && hadAction) { notice(null); renderAll() }
        return
      }
      if (action === 'add-row') { addRow(el.dataset.kind); return }
      if (action === 'remove-row') { removeRow(el.dataset.kind, Number(el.dataset.index)); return }
      if (action === 'suggest') { await suggestCandidates(el.dataset.kind); return }
      if (action === 'plan-chapters') { await planChapters(); return }
      if (action === 'apply-candidates') { await applyCandidates(el.dataset.kind); return }
      if (action === 'discard-candidates') { S.candidates = null; renderAll(); return }
      if (action === 'fill') { await fillAction(el.dataset.action); return }
      if (action==='outline-bind' || action==='outline-detail') {
        try {
          await outlineBatch(S.wizard.work_id, action==='outline-bind'?'bind':'detail', () => scanPreflight())
        } catch (e) {
          fail(e)
          renderAll()
        }
        return
      }
      if (action==='outline-arc') { await scanPreflight(S.preflight?.outline?.mode==='arc'?'detail':'arc'); return }
      if (action === 'scan-preflight') { await scanPreflight(); return }
      if (action === 'back-to-automation') { S.stepIndex = stepsOf().indexOf('automation'); renderAll(); return }
      if (action === 'confirm-run') { await confirmRun(); return }
      if (action === 'pause') { await runControl('pause'); return }
      if (action === 'resume') { await runControl('resume'); return }
      if (action === 'cancel') { await runControl('cancel'); return }
      if (action === 'retry') { await runControl('retry'); return }
      if (action === 'to-complete') { await enterCompletePage(); return }
      if (action === 'refresh-preview') {
        // 同时刷新运行详情：审读视图（detail.book_audit）来自 GET /runs/:id，只拉 preview 不会更新审读状态。
        await refreshRunQuiet()
        await loadPreview()
        renderAll()
        return
      }
      if (action === 'ack-finding') { await ackBookAuditFinding(el.dataset && el.dataset.findingId ? el.dataset.findingId : ''); return }
      if (action === 'audit-decide-keep') { await decideBookAuditFinding(el.dataset && el.dataset.findingId ? el.dataset.findingId : '', 'keep'); return }
      if (action === 'audit-decide-option') { await decideBookAuditFinding(el.dataset && el.dataset.findingId ? el.dataset.findingId : '', 'author_decision'); return }
      if (action === 'audit-repair-preview') { await previewBookAuditRepair(el.dataset && el.dataset.findingId ? el.dataset.findingId : ''); return }
      if (action === 'audit-repair-cancel') { cancelBookAuditRepairPreview(el.dataset && el.dataset.findingId ? el.dataset.findingId : ''); return }
      if (action === 'audit-repair-apply') { await applyBookAuditRepairPreview(el.dataset && el.dataset.findingId ? el.dataset.findingId : ''); return }
      if (action === 'audit-reaudit') { await reauditBookAudit(); return }
      if (action === 'fact-ledger-confirm') { await decideFactLedgerEntryUi('confirm', Number(el.dataset && el.dataset.entryIndex)); return }
      if (action === 'fact-ledger-reject') { await decideFactLedgerEntryUi('reject', Number(el.dataset && el.dataset.entryIndex)); return }
      if (action === 'goto-audit') {
        // 导出 409 的提示按钮：滚到审读区（DOM 桩里没有 scrollIntoView 时静默跳过）。
        const auditCard = $('#ocbv-book-audit')
        if (auditCard && typeof auditCard.scrollIntoView === 'function') {
          try { auditCard.scrollIntoView({ behavior: 'smooth', block: 'start' }) } catch (_) {}
        }
        return
      }
      if (action === 'export') { await exportRun(); return }
      if (action === 'export-redline-override') { await exportWithRedlineOverride(); return }
      if (action === 'back-to-work') {
        const writing = document.querySelector('#sidebar-nav button[data-view="writing"]');
        const works = document.querySelector('#sidebar-nav button[data-view="works"]');
        if (writing && writing.offsetParent !== null) writing.click();
        else if (works) works.click();
        return;
      }
    } catch (e) {
      if (e && e.code === 'WORK_RUN_ACTIVE') {
        try { await showConflictFromError(e) } catch (err2) { fail(err2); renderAll() }
        return
      }
      fail(e)
      renderAll()
    }
  }

  function collectRows(kind) {
    const container = kind === 'world' ? '#ocbv-world-rows' : kind === 'cast' ? '#ocbv-cast-rows' : kind === 'lines' ? '#ocbv-line-rows' : '#ocbv-chapter-rows'
    const rows = []
    $$(container + ' .ocbv-row').forEach((row) => {
      const item = {}
      $$('[data-field]', row).forEach((input) => { item[input.dataset.field] = input.value })
      rows.push(item)
    })
    return rows
  }

  function collectCurrentStep() {
    const steps = stepsOf()
    const step = steps[S.stepIndex]
    if (step === 'name') {
      return { title: val('ocbv-name-title'), subtitle: val('ocbv-name-subtitle'), genre: val('ocbv-name-genre'), language: val('ocbv-name-language'), audience: val('ocbv-name-audience'), premise: val('ocbv-name-premise'), goal: val('ocbv-name-goal') }
    }
    if (step === 'basis') {
      return {
        era: val('ocbv-basis-era'), geography: val('ocbv-basis-geography'), society: val('ocbv-basis-society'),
        rules: val('ocbv-basis-rules'), taboos: val('ocbv-basis-taboos'), pov: val('ocbv-basis-pov'),
        person: val('ocbv-basis-person'), scale: val('ocbv-basis-scale'),
        total_chapters: num('ocbv-basis-total'), volumes: num('ocbv-basis-volumes'),
        words_min: num('ocbv-basis-wmin'), words_max: num('ocbv-basis-wmax'),
        allow_variance: checked('ocbv-basis-variance'),
      }
    }
    if (step === 'world') return { entries: collectRows('world') }
    if (step === 'cast') return { entries: collectRows('cast') }
    if (step === 'plot') {
      const out = { lines: collectRows('lines'), chapters: collectRows('chapters'), volumes: [] }
      // 紧凑只读模式（>40 章）**不发 chapters**：浅合并下 `chapters: []` 会把服务端刚生成的
      // 两百多条计划一次清空。删掉这个键 = "这一步没有编辑章节计划"。
      const planChapters = (((S.wizard && S.wizard.data) || {}).plot || {}).chapters
      if (Array.isArray(planChapters) && planChapters.length > PLAN_COMPACT_LIMIT) delete out.chapters
      return out
    }
    if (step === 'style') {
      return {
        narrative_style: val('ocbv-style-narrative'), syntax: val('ocbv-style-syntax'),
        dialogue_ratio: val('ocbv-style-dialogue'), pace: val('ocbv-style-pace'),
        keep_features: val('ocbv-style-keep'), banned_ai_phrases: val('ocbv-style-banned-ai'),
        banned_words: val('ocbv-style-banned-words'), style_positive: val('ocbv-style-positive'),
        samples: val('ocbv-style-samples'), author_intent: val('ocbv-style-intent'),
        auto_review: checked('ocbv-style-review'), auto_repair: checked('ocbv-style-repair'),
        allow_partial_rewrite: checked('ocbv-style-partial'),
      }
    }
    if (step === 'automation') {
      const from = num('ocbv-auto-range-from')
      const to = num('ocbv-auto-range-to')
      const budgetCny = Number(val('ocbv-auto-budget') || 2)
      const out = {
        generate_empty_chapters: checked('ocbv-auto-empty'),
        skip_existing_content: checked('ocbv-auto-skip'),
        overwrite_existing_content: checked('ocbv-auto-overwrite'),
        auto_propose_events: checked('ocbv-auto-propose-events'),
        auto_commit_events: checked('ocbv-auto-commit-events'),
        auto_propose_memory: checked('ocbv-auto-propose-memory'),
        auto_commit_memory: checked('ocbv-auto-commit-memory'),
        auto_repair: checked('ocbv-auto-repair'),
        // 每章审稿此前只能靠 API 传 automation.review_enabled，界面上没有开关 →
        // 作者勾不到、引擎也不执行（2026-11-23 审计）。补上勾选项，语义与估算里的 review 调用一致。
        review_enabled: checked('ocbv-auto-review'),
        pause_near_budget: checked('ocbv-auto-pause'),
        enter_export_ready: checked('ocbv-auto-export'),
        max_repairs_per_chapter: num('ocbv-auto-repairs'),
        api_call_limit: num('ocbv-auto-calls'),
        budget_cny: budgetCny,
        words_hint: num('ocbv-auto-words'),
        notes: val('ocbv-auto-notes'),
        chapter_range: from > 0 && to > 0 ? { from, to } : null,
      }
      // 金额级确认：**只有勾了确认框才带**，而且带的就是输入框里那个金额。
      // 没勾却填了更大的数，服务端会 400 BUDGET_ACK_REQUIRED（不静默截断）。
      const ackEl = $('#ocbv-budget-ack')
      if (ackEl && ackEl.checked && budgetCny > 0) out.budget_ack_cny = budgetCny
      // 整书一致性审读：显式布尔——无论勾选与否都提交 book_audit_enabled（勾选 true / 取消 false）。
      // 为什么不再「不勾选就不写键」：服务端 mergeStepData 对 automation 是浅合并
      // （{...data.automation, ...patch}），缺键无法清除已保存的 true；显式 false 才能让作者真正关闭。
      // 服务端 normalizeAutomation 只在 true 时才写 normalized / consent flags，所以 false 与旧数据
      // 无键的 consent 形状 / hash / 估算不变（由 T3 保证）。
      out.book_audit_enabled = checked('ocbv-auto-book-audit') === true
      return out
    }
    return {}
  }

  async function saveCurrentStep() {
    if (!S.wizard) return
    const steps = stepsOf()
    const step = steps[S.stepIndex]
    if (!step || step === 'confirm' || step === 'preflight' || step === 'work') return
    const data = collectCurrentStep()
    let r
    try {
      r = await api('POST', `/wizard/${S.wizard.wizard_id}/step`, { step, data })
    } catch (e) {
      // 400 的**原因原文**必须留在当前步骤里（stepWarnings 已有渲染位），而不是只在 toast 里闪一下：
      // 作者要照着这句话决定"勾金额级确认"还是"把金额调回上限内"。
      S.stepWarnings = [String(e && e.message ? e.message : e)]
      // 费用上限的草稿一并留住：保存被打回时不能让作者重填金额（否则改完还得再敲一遍数字）。
      if (step === 'automation') {
        S.budgetDraft = { cny: Number(data.budget_cny) || 0, ack: data.budget_ack_cny !== undefined }
      }
      throw e
    }
    S.budgetDraft = null
    S.wizard = r.wizard
    // 服务端会归一化值（费用上限按上限截断等），归一化结果与作者输入不一致时必须说出来：
    // 旧版什么都不提示，作者填 10 元、界面上仍是 2 元，看起来就像"改了没生效"。
    const warn = (Array.isArray(r.warnings) ? r.warnings : []).filter((w) => w && w.message)
    S.stepWarnings = warn.length ? warn.map((w) => String(w.message)) : null
  }

  async function nextStep() {
    const steps = stepsOf()
    const step = steps[S.stepIndex]
    if (step === 'name') {
      const data = collectCurrentStep()
      if (!String(data.title || '').trim()) { notice('请先填写作品名称（名称为空不会创建作品、也不会调用 AI）', 'error'); renderAll(); return }
    }
    if (step === 'preflight') {
      const pre = S.preflight || (S.wizard && S.wizard.preflight)
      if (!pre) { notice('请先执行完整性检测', 'error'); renderAll(); return }
      if (pre.verdict === 'BLOCK') { notice('仍有阻塞项：请按建议补齐后重新检测', 'error'); renderAll(); return }
      const accept = $('#ocbv-accept-warnings')
      if (pre.verdict === 'WARN' && !(accept && accept.checked)) {
        notice('存在警告项：请勾选「我了解这些警告并接受风险」再继续', 'error'); renderAll(); return
      }
      S.acceptedWarnings = !!(accept && accept.checked)
      if (accept && accept.checked) {
        S.wizard = (await api('POST', `/wizard/${S.wizard.wizard_id}/step`, { step: 'preflight', data: { accepted_warning_ids: pre.warning_ids || [] } })).wizard
      }
    }
    if (step !== 'preflight') await saveCurrentStep()
    if (step === 'automation') {
      await estimateCurrent()
      S.stepIndex = steps.indexOf('confirm')
      renderAll()
      return
    }
    if (step === 'style' && S.wizard && S.wizard.mode === 'new') {
      // 新作品：文风之后进入自动托管策略
      S.stepIndex = Math.min(steps.length - 1, S.stepIndex + 1)
      renderAll()
      return
    }
    S.stepIndex = Math.min(steps.length - 1, S.stepIndex + 1)
    if (steps[S.stepIndex] === 'preflight' && !(S.preflight || (S.wizard && S.wizard.preflight))) {
      await scanPreflight()
    }
    renderAll()
  }

  async function gotoStepByName(name) {
    const steps = stepsOf()
    const idx = steps.indexOf(name)
    if (idx < 0) return
    await saveCurrentStep()
    S.stepIndex = idx
    renderAll()
  }

  /**
   * 预检项「去补齐」的跳转：
   * - 目标在当前向导步骤里（新作品向导的 name/basis/world/cast/plot/style 等）→ 切向导步骤；
   * - 否则按主界面设置位置（角色/设定库/大纲/细纲/长期记忆/故事状态/AI 设置…）交给 app.js 的
   *   window.NovelStudioOpenSetting 切作品 + 切视图/页签（已有作品向导没有 角色/设定 这些步骤）。
   * 返回 true 表示仍停留在向导里（调用方据此清理过期提示）。
   */
  async function jumpToTarget(name) {
    const steps = stepsOf()
    if (steps.includes(name)) { await gotoStepByName(name); return true }
    const target = SETTING_TITLES[name] ? name : (LEGACY_SETTING_ALIAS[name] || '')
    if (!target) { notice(`没有可跳转的设置位置：${name}`, 'warn'); renderAll(); return true }
    const open = (typeof window !== 'undefined' && typeof window.NovelStudioOpenSetting === 'function') ? window.NovelStudioOpenSetting : null
    if (!open) { notice('设置页入口不可用：请刷新页面后重试', 'error'); renderAll(); return true }
    const workId = Number((S.wizard && S.wizard.work_id) || S.workId) || 0
    const ok = await open(workId, target)
    if (ok === false) { notice('没有找到对应的设置位置', 'warn'); renderAll(); return true }
    return false
  }

  async function startNewWizard() {
    const channel = val('ocbv-channel') || 'auto'
    const configId = val('ocbv-config')
    const r = await api('POST', '/wizard', { mode: 'new', channel, config_id: configId ? Number(configId) : null })
    S.wizard = r.wizard
    S.stepIndex = 0
    S.preflight = null
    S.estimate = null
    S.preRunUsage = null
    S.acceptedWarnings = false
    S.stepWarnings = null
    S.candidates = null
    rememberWizard(S.wizard.wizard_id)
    notice('向导已创建：设置会逐步保存到服务端', 'success')
    S.screen = 'wizard'
    renderAll()
  }

  async function startExistingWizard(workId) {
    // 选书即预检：该作品还有进行中的一键成书任务时，不入向导、不发 POST /wizard，先给提醒 + 关闭任务按钮。
    if (!(await guardWorkHasNoActiveRun(workId))) return
    const channel = val('ocbv-channel') || 'auto'
    const configId = val('ocbv-config')
    const r = await api('POST', '/wizard', { mode: 'existing', work_id: workId, channel, config_id: configId ? Number(configId) : null })
    S.wizard = r.wizard
    S.workId = workId
    S.preflight = null
    S.estimate = null
    S.preRunUsage = null
    S.acceptedWarnings = false
    S.stepWarnings = null
    S.candidates = null
    rememberWizard(S.wizard.wizard_id)
    S.screen = 'wizard'
    // 已有作品：选作品这一步在创建向导时已经完成，直接进入确定性完整性检测。
    const steps = stepsOf()
    S.stepIndex = Math.max(0, steps.indexOf('preflight'))
    renderAll()
    await scanPreflight()
    notice('已选择作品：完整性检测完成，按阻塞/警告逐项补齐即可', 'success')
  }

  async function chooseWork(workId) {
    if (!(await guardWorkHasNoActiveRun(workId))) return
    const r = await api('POST', `/wizard/${S.wizard.wizard_id}/step`, { step: 'work', work_id: workId })
    S.wizard = r.wizard
    S.stepIndex = stepsOf().indexOf('preflight')
    await scanPreflight()
  }

  async function closeActiveRun(runId, workId) {
    const id = String(runId || (S.activeConflict && S.activeConflict.run_id) || '')
    if (!id) return
    S.busy = true
    notice('正在关闭该任务…')
    renderAll()
    let closed = false
    try {
      await api('POST', `/runs/${encodeURIComponent(id)}/cancel`)
      closed = true
    } catch (e) {
      // 已经终态 / 已被别处关闭：以服务端刷新后的 active_run 为准，确实释放了就当作已关闭；
      // 否则把错误如实抛给作者（不能假装关闭成功）。
      try {
        await loadWorkOptions()
        const work = activeConflictWork() || ((S.workOptions && S.workOptions.works) || []).find((w) => Number(w.work_id) === Number(workId))
        closed = !activeRunOf(work)
      } catch (_) { closed = false }
      if (!closed) { S.busy = false; throw e }
    }
    S.busy = false
    if (closed) {
      let lsRun = ''
      try { lsRun = localStorage.getItem(LS_RUN) || '' } catch (_) {}
      if (lsRun === id) { try { localStorage.removeItem(LS_RUN) } catch (_) {} }
      // 先本地清除占用标记：即使随后的 work-options 刷新失败，入口也不会继续显示"进行中"。
      const staleWorkId = Number((S.activeConflict && S.activeConflict.work_id) || workId) || 0
      for (const w of ((S.workOptions && S.workOptions.works) || [])) {
        if ((Number(w.work_id) === staleWorkId || Number(w.work_id) === Number(workId)) && w.active_run && String(w.active_run.run_id || '') === id) w.active_run = null
      }
      S.activeConflict = null
      if (S.run && String(S.run.run_id || '') === id) { cleanup(); S.run = null; S.detail = null; S.preview = null; S.events = [] }
      notice('已关闭该任务并释放作品：可以重新选择这本书开始一键成书', 'success')
    }
    try { await loadWorkOptions() } catch (_) {}
    renderAll()
  }

  async function scanPreflight(mode = S.preflight?.outline?.mode || 'milestone') {
    if (!S.wizard) return
    S.busy = true
    notice('正在执行确定性完整性检测…')
    renderAll()
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/preflight`, {outline_mode:mode}, { timeout: 120000 })
      S.preflight = r.preflight
      S.wizard = r.wizard
      notice(r.preflight.verdict === 'BLOCK' ? '检测完成：存在阻塞项' : r.preflight.verdict === 'WARN' ? '检测完成：存在警告项' : '检测完成：全部通过', r.preflight.verdict === 'BLOCK' ? 'error' : r.preflight.verdict === 'WARN' ? 'warn' : 'success')
    } finally { S.busy = false }
    renderAll()
  }

  async function estimateCurrent() {
    const data = normalizeLocalData()
    const r = await api('POST', `/wizard/${S.wizard.wizard_id}/estimate`, { data }, { timeout: 60000 })
    // placeholder_chapters 是引擎侧「缺口」口径：确认页据此显示占位确认勾选。
    S.estimate = { ...r.estimate, consent_hash: r.consent.hash, warnings: r.warnings || [], placeholder_chapters: r.placeholder_chapters || null }
    S.preRunUsage = r.pre_run_usage || null
    S.wizard = (await api('GET', `/wizard/${S.wizard.wizard_id}`)).wizard
    notice('估算完成：只有点击最终确认才会开始付费生成', 'info')
  }

  function normalizeLocalData() {
    // 把当前步骤的编辑先合并进本地数据，保证估算用的是"屏幕上的值"。
    const data = JSON.parse(JSON.stringify((S.wizard && S.wizard.data) || {}))
    const steps = stepsOf()
    const step = steps[S.stepIndex]
    if (step && step !== 'confirm' && step !== 'preflight' && step !== 'work') data[step] = collectCurrentStep()
    return data
  }

  async function confirmRun() {
    if (!S.estimate || !S.estimate.consent_hash) { notice('请先生成费用估算', 'error'); renderAll(); return }
    const acceptUnpriced = $('#ocbv-accept-unpriced')
    const acceptWarnings = $('#ocbv-accept-warnings')
    // 必须在 renderAll() **之前**读：renderAll 会用模板重画确认页，复选框是全新的未勾选元素。
    // 之前这里在 renderAll 之后重新 querySelector，导致 author 勾了占位确认也永远不发 accept_placeholder_chapters。
    const acceptPlaceholder = $('#ocbv-accept-placeholder')
    const acceptPlaceholderChapters = !!(acceptPlaceholder && acceptPlaceholder.checked)
    S.busy = true
    notice('正在创建运行…')
    renderAll()
    try {
      const body = {
        confirmed: true,
        consent_hash: S.estimate.consent_hash,
        // 警告接受在预检步骤勾选；确认页不再重复要求。服务端仍会校验 preflight 的 warning 集合。
        accept_warnings: !!(S.acceptedWarnings || (acceptWarnings && acceptWarnings.checked)),
        accept_unpriced: !!(acceptUnpriced && acceptUnpriced.checked),
        // 占位章确认：只有勾了才发（服务端 409 的出路）。不勾却带占位章 → 服务端如实拒绝。
        ...(acceptPlaceholderChapters ? { accept_placeholder_chapters: true } : {}),
      }
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/confirm`, body, { timeout: 120000 })
      S.run = r.run
      S.detail = { run: r.run, progress: { percent: 0, chapters_done: 0, chapters_total: r.run.chapters_total }, usage: {}, events: [] }
      S.events = []
      rememberRun(r.run.run_id)
      S.screen = 'run'
      notice(r.created ? '运行已创建：开始逐章执行（可在事件日志里看真实进度）' : '该向导已确认过：恢复到既有运行', 'success')
      renderAll()
      attachLive()
    } finally { S.busy = false }
  }

  // ── 运行控制 / 实时事件 ────────────────────────────────────────────────
  async function attachLive() {
    if (!S.run) return
    cleanup()
    const runId = S.run.run_id
    // 终态运行不要开实时流：服务端会从头回放历史事件，回放帧会把面板一路拖回
    // "1% 第1章 生成中"（2026-11-24 实测：CANCELLED 的运行在面板上显示成 9%、第 4 章）。
    if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(S.run.status)) { renderAll(); return }
    // 从当前已知最大 seq 之后订阅，避免把整段历史再放一遍。
    // latest_seq 来自服务端（比本地 S.events 可靠：事件列表可能只带最近 200 条）。
    const maxSeq = Math.max(
      Number(S.detail && S.detail.latest_seq) || 0,
      (S.events || []).reduce((m, e) => Math.max(m, Number(e.seq || 0)), 0),
    )
    let liveLastSeq = maxSeq
    evtSource = new EventSource(`${API}/runs/${encodeURIComponent(runId)}/events?last_event_id=${maxSeq}`)
    evtSource.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data)
        const seq = Number(data.seq || 0)
        // 只接受更新的事件：SSE 重连/重放里的旧事件不能把进度与当前章拨回第 1 章
        // （重试后一旦 maxSeq 算小了，旧事件重放会让面板看起来像从第 1 章重新开始）。
        if (seq > 0 && seq <= liveLastSeq) return
        if (seq > 0) liveLastSeq = seq
        S.events.unshift({ ...data, type: data.type || 'event', created_at: data.created_at || new Date().toISOString() })
        if (S.events.length > 400) S.events.length = 400
        if (data.status) S.run.status = data.status
        if (data.stage) S.run.stage = data.stage
        if (data.chapter_id !== undefined) S.run.current_chapter_id = data.chapter_id
        if (data.chapters_done !== undefined) S.run.chapters_done = data.chapters_done
        if (data.chapters_total !== undefined) S.run.chapters_total = data.chapters_total
        S.detail = S.detail || {}
        S.detail.progress = {
          ...(S.detail.progress || {}),
          percent: data.percent, chapters_done: data.chapters_done, chapters_total: data.chapters_total,
          current_step: data.step, cost: data.cost,
        }
        if (data.usage) {
          S.detail.usage = {
            ...(S.detail.usage || {}),
            calls: data.api_calls, prompt_tokens: data.usage.prompt_tokens, completion_tokens: data.usage.completion_tokens,
            reasoning_tokens: data.usage.reasoning_tokens, prompt_cache_hit_tokens: data.usage.prompt_cache_hit_tokens,
          }
        }
        if (data.type === 'end') return
        scheduleRender()
        if (['EXPORT_READY', 'COMPLETED'].includes(data.status)) {
          cleanup()
          // 运行实时完成：先刷新详情（book_audit）再进完成页。失败时保留运行页并重画最新 run 状态
          // （运行页的「进入完成页」按钮可重试），同时显式 catch 掉拒绝，不留未处理的 promise 错误。
          enterCompletePage().catch((err) => {
            try { console.warn('进入完成页失败：', err) } catch (_) {}
            renderAll()
          })
        }
      } catch (_) { /* 心跳/坏帧忽略 */ }
    }
    evtSource.onerror = () => { /* EventSource 会自动重连；这里不关闭 */ }
    // 轮询降级 + 状态校准（SSE 断线时仍能看到进度）
    pollTimer = setInterval(async () => {
      if (!S.run) return
      try {
        const d = await api('GET', `/runs/${encodeURIComponent(runId)}`)
        S.run = d.run
        S.detail = d
        if (Array.isArray(d.events) && d.events.length) {
          const known = new Set(S.events.map((e) => e.event_id))
          for (const e of d.events) {
            if (!known.has(e.event_id)) S.events.push(e)
            // 轮询先拿到的 seq 也要推进续传游标：否则 SSE 稍后把同一批事件再发一遍，
            // 事件日志里同一事件出现两次（详情格式无 message + SSE 格式有 message）。
            const seq = Number(e.seq || 0)
            if (seq > liveLastSeq) liveLastSeq = seq
          }
          S.events.sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
          if (S.events.length > 400) S.events.length = 400
        }
        scheduleRender()
        if (['EXPORT_READY', 'COMPLETED'].includes(d.run.status)) {
          cleanup()
          // 轮询看到完成同样走统一入口：再取一次最新详情（book_audit 可能刚写进步骤）+ preview。
          try {
            await enterCompletePage()
          } catch (err) {
            try { console.warn('进入完成页失败：', err) } catch (_) {}
            renderAll()
          }
        }
      } catch (_) { /* 服务重启期间忽略 */ }
    }, 3000)
  }

  function scheduleRender() {
    if (renderTimer) return
    renderTimer = setTimeout(() => {
      renderTimer = null
      if (S.screen === 'run' || S.screen === 'complete') renderAll()
    }, 250)
  }

  async function runControl(action) {
    if (!S.run) return
    // 先用服务端 can 挡一次：状态不允许时不要发请求，而是把面板刷新成真实状态。
    const can = (S.detail && S.detail.can) || null
    if (can && can[action] === false) {
      await refreshRunQuiet()
      notice(`${action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : action === 'cancel' ? '取消' : '重试'}不可用：该运行当前是 ${(S.run && S.run.status) || '未知状态'}（面板状态已刷新）`, 'warn')
      renderAll()
      return
    }
    if (action==='retry' && S.run.failure_code==='OUTLINE_STAGE_MISMATCH' &&
        !window.confirm('重试将沿用已确认的计划，可能再次调用模型并计费。若要使用编辑后的细纲或挂靠，请先取消旧运行并重新检测。继续按原计划重试吗？')) return
    S.busy = true
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(S.run.run_id)}/${action}`)
      if (r.run) S.run = r.run
      notice(
        action === 'pause' ? '暂停请求已接受：会在安全断点停下'
          : action === 'resume' ? '已恢复运行'
            : action === 'cancel' ? '已取消：已提交章节保留'
              : `已重试：从断点继续，已完成步骤不重跑；阻塞步骤重试会重新调用并可能计费${r.repair_budget_reset ? '（该章修复预算已重置）' : ''}`,
        'success',
      )
    } finally {
      S.busy = false
      try {
        const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`)
        S.run = d.run; S.detail = d
        if (Array.isArray(d.events)) S.events = d.events.slice().sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
      } catch (_) {}
      renderAll()
      attachLive()
    }
  }

  /**
   * 静默刷新当前运行详情。
   * 用途：面板缓存了旧 run（显示"1% 生成中"）但服务端早已结束，任何控制按钮点下去都会被拒；
   * 先把真实状态拉回来，再让作者看到能做什么。
   */
  async function refreshRunQuiet() {
    if (!S.run || !S.run.run_id) return
    try {
      const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`)
      S.run = d.run
      S.detail = d
      if (Array.isArray(d.events)) S.events = d.events.slice().sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
    } catch (_) { /* 刷新失败时保留原面板，不覆盖 */ }
  }

  async function loadPreview() {    if (!S.run) return
    const p = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}/preview`)
    S.preview = p
  }

  /**
   * 进入完成页的唯一入口：先刷新 run 详情（含 book_audit 审读视图），再拉 preview，
   * 最后切完成页并渲染。
   *
   * 为什么不能只 loadPreview：book_audit 只在 GET /runs/:id（S.detail.book_audit）里，
   * /preview 不含它。运行实时完成（SSE 收到 export_ready 帧）时 S.detail 还停在上一次
   * 轮询的旧值（RUNNING 时 book_audit 可能是 skipped / failed / not_requested），直接进
   * 完成页会把审读区渲染成过期状态：阻断项引文、理由输入、「作者已知并保留」按钮和导出区
   * 未确认提示都不出现，必须再点「刷新预览」或导出撞 409 才恢复。
   *
   * 失败兜底：详情刷新失败不阻断进入完成页（保留现有 S.detail 继续拉 preview）；
   * preview 失败不吞掉——向上抛出，由调用方提示或保留运行页上的重试入口。
   */
  async function enterCompletePage() {
    if (!S.run || !S.run.run_id) return
    try {
      const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`)
      if (d && d.run) S.run = d.run
      if (d) S.detail = d
      if (d && Array.isArray(d.events)) S.events = d.events.slice().sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
    } catch (_) { /* 详情刷新失败：保留旧 S.detail 继续进入完成页，不把作者挡在运行页 */ }
    await loadPreview()
    S.screen = 'complete'
    renderAll()
  }

  /**
   * 「作者已知并保留」：对一条阻断性审读发现提交理由并写决策账本。
   *
   * 为什么前端先做 2–500 字门槛：服务端同样会拒（400 BOOK_AUDIT_NOTE_INVALID），
   * 但作者不该为一个空理由/一个字的理由先发一次请求再等错误；不满足门槛直接提示、不发请求。
   * 确认只表示「作者已知并保留/接受」，不改正文、不替作者选正典。
   */
  async function ackBookAuditFinding(findingId) {
    const runId = S.run && S.run.run_id
    const fid = String(findingId === null || findingId === undefined ? '' : findingId)
    if (!runId || !fid) { notice('缺少要确认的审读发现编号（页面可能已过期，请刷新预览）', 'error'); renderAll(); return }
    const ba = normalizeBookAuditView(bookAuditOf(S.detail))
    const finding = ba.findings.find((f) => String(f.id) === fid)
    if (!finding) { notice(`审读发现 ${fid} 不存在：页面状态可能已过期，请点「刷新预览」后重试`, 'error'); renderAll(); return }
    if (!isBlockingAuditFinding(finding)) { notice(`发现 ${fid} 是提示级发现（非阻断项）：无需逐条确认，也不挡导出`, 'warn'); renderAll(); return }
    if (finding.acknowledged === true) { notice(`发现 ${fid} 已确认过（作者已知并保留）：不会重复提交`, 'warn'); renderAll(); return }
    if (ba.status !== 'done') {
      notice(`当前整书审读状态为「${(BOOK_AUDIT_STATUS[ba.status] || BOOK_AUDIT_STATUS.not_requested).label}」：不能提交作者确认（需审读完成且正文未改动）`, 'error')
      renderAll()
      return
    }
    const runStatus = String((S.run && S.run.status) || '')
    if (!['EXPORT_READY', 'COMPLETED'].includes(runStatus)) {
      notice(`当前运行状态为 ${runStatus || '未知'}：仅「导出准备」或「已完成」可提交作者确认（NOT_EXPORT_READY）`, 'error')
      renderAll()
      return
    }
    const noteEl = $('#' + auditNoteIdOf(finding.id))
    const rawNote = noteEl ? String(noteEl.value || '') : ''
    const note = rawNote.trim()
    const key = auditDraftKeyOf(finding.id)
    S.auditDrafts = S.auditDrafts && typeof S.auditDrafts === 'object' ? S.auditDrafts : {}
    if (rawNote) S.auditDrafts[key] = rawNote
    if (note.length < 2) {
      notice('请填写「作者已知并保留」的理由（去首尾空白后 2–500 字）：当前不足 2 字，不会提交确认', 'error')
      renderAll()
      return
    }
    if (note.length > 500) {
      notice(`「作者已知并保留」的理由过长：去首尾空白后需 2–500 字（当前 ${note.length} 字），不会提交确认`, 'error')
      renderAll()
      return
    }
    S.busy = true
    renderAll()
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/ack`, { finding_id: String(finding.id), note }, { timeout: 45000 })
      if (r && r.book_audit && typeof r.book_audit === 'object') {
        // 冻结契约：ack 成功返回刷新后的完整视图，直接用它替换 S.detail.book_audit 并重渲染。
        S.detail = S.detail && typeof S.detail === 'object' ? S.detail : {}
        S.detail.book_audit = r.book_audit
      } else {
        // 兜底：响应缺 book_audit 时本地标这一条，并拉最新详情校准。
        finding.acknowledged = true
        finding.ack_note = r && r.ack_note !== undefined ? String(r.ack_note) : note
        finding.acknowledged_at = r && r.acknowledged_at ? String(r.acknowledged_at) : ''
        await refreshRunQuiet()
      }
      delete S.auditDrafts[key]
      notice(`已记录「作者已知并保留」：${String((r && r.finding_id) || finding.id)}（确认只表示已知并保留，不改正文；导出时会在清单里留痕）`, 'success')
    } catch (e) {
      if (e && e.code === 'BOOK_AUDIT_STALE') {
        S.error = { message: e.message ? String(e.message) : '审读已过期', code: 'BOOK_AUDIT_STALE' }
        notice(`${e.message ? String(e.message) : '整书审读已过期'}（BOOK_AUDIT_STALE）：审读完成后正文又被改动，本次确认被拒；已尝试刷新审读状态。`, 'error')
        await refreshRunQuiet()
      } else {
        fail(e)
        if (e && ['BOOK_AUDIT_NOTE_INVALID', 'BOOK_AUDIT_FINDING_NOT_FOUND', 'NOT_EXPORT_READY'].includes(String(e.code || ''))) {
          notice(`${e.message ? String(e.message) : '作者确认被拒'}（${e.code}）：未记录确认，理由草稿已保留。`, 'error')
        }
      }
    } finally {
      S.busy = false
      renderAll()
    }
  }

  // ── P1-2 作者决定 / 选方案 / 局部修订 / 重新审读 ───────────────────────────
  function setBookAuditFromResponse(r) {
    if (r && r.book_audit && typeof r.book_audit === 'object') {
      S.detail = S.detail && typeof S.detail === 'object' ? S.detail : {}
      S.detail.book_audit = r.book_audit
      return true
    }
    return false
  }
  function auditActionContext(findingId, { requireBlocking = true } = {}) {
    const runId = (S.run && S.run.run_id) || (S.detail && S.detail.run && S.detail.run.run_id) || ''
    const fid = String(findingId === null || findingId === undefined ? '' : findingId)
    if (!runId || !fid) { notice('缺少要处理的审读发现编号（页面可能已过期，请刷新预览）', 'error'); renderAll(); return null }
    const ba = normalizeBookAuditView(bookAuditOf(S.detail))
    const finding = ba.findings.find((f) => String(f.id) === fid)
    if (!finding) { notice(`审读发现 ${fid} 不存在：页面状态可能已过期，请点「刷新预览」后重试`, 'error'); renderAll(); return null }
    if (requireBlocking && !isBlockingAuditFinding(finding)) { notice(`发现 ${fid} 是提示级发现（非阻断项）：无需逐项处理，也不挡导出`, 'warn'); renderAll(); return null }
    if (ba.status === 'stale') { notice('整书审读已过期：审读完成后正文又被改动（内容哈希不符），旧发现不能用于确认/决定/修订；请先按作者显式确认重新审读或刷新', 'error'); renderAll(); return null }
    if (ba.status !== 'done') { notice(`当前整书审读状态为「${(BOOK_AUDIT_STATUS[ba.status] || BOOK_AUDIT_STATUS.not_requested).label}」：不能提交作者决定/修订（需审读完成且正文未改动）`, 'error'); renderAll(); return null }
    const runStatus = String((S.run && S.run.status) || (S.detail && S.detail.run && S.detail.run.status) || '')
    if (!['EXPORT_READY', 'COMPLETED'].includes(runStatus)) { notice(`当前运行状态为 ${runStatus || '未知'}：仅「导出准备」或「已完成」可提交作者决定/修订（NOT_EXPORT_READY）`, 'error'); renderAll(); return null }
    return { runId, fid, ba, finding, runStatus }
  }
  function readAuditNoteForAction(fid) {
    const noteEl = $('#' + auditNoteIdOf(fid))
    const raw = noteEl ? String(noteEl.value || '') : auditDraftOf(fid)
    const note = raw.trim()
    S.auditDrafts = S.auditDrafts && typeof S.auditDrafts === 'object' ? S.auditDrafts : {}
    if (raw) S.auditDrafts[auditDraftKeyOf(fid)] = raw
    return note
  }
  function validateAuditNoteForAction(note, label) {
    if (note.length < 2) {
      notice(`请填写${label}的理由（去首尾空白后 2–500 字）：当前不足 2 字，不会提交`, 'error')
      renderAll()
      return false
    }
    if (note.length > 500) {
      notice(`${label}的理由过长：去首尾空白后需 2–500 字（当前 ${note.length} 字），不会提交`, 'error')
      renderAll()
      return false
    }
    return true
  }
  function normalizeAuditOptionId(finding, raw) {
    const opts = auditOptionsOf(finding)
    const v = String(raw === null || raw === undefined ? '' : raw).trim()
    if (!opts.length) return { ok: v === '' || v === 'opt-0', option_id: '' }
    const m = /^opt-(\d+)$/.exec(v) || /^(\d+)$/.exec(v)
    if (!m) return { ok: false, option_id: '' }
    const n = Number(m[1])
    if (!Number.isInteger(n) || n < 1 || n > opts.length) return { ok: false, option_id: '' }
    return { ok: true, option_id: `opt-${n}` }
  }
  function auditRepairErrorDetailOf(e) {
    const detail = e && e.detail && typeof e.detail === 'object' ? e.detail : null
    if (!detail) return ''
    const parts = []
    if (Array.isArray(detail.errors)) for (const x of detail.errors.slice(0, 3)) { const t = x && (x.message || x.code); if (t) parts.push(String(t)) }
    if (Array.isArray(detail.blocked)) for (const x of detail.blocked.slice(0, 3)) { const t = x && (x.reason || x.code || x.message); if (t) parts.push(String(t)) }
    if (Array.isArray(detail.unresolved)) for (const x of detail.unresolved.slice(0, 2)) { const t = x && (x.reason || x.code || x.message); if (t) parts.push(String(t)) }
    return [...new Set(parts)].join('；').slice(0, 400)
  }
  function auditRepairDraftEnsureKey(fid) {
    S.auditRepairDrafts = S.auditRepairDrafts && typeof S.auditRepairDrafts === 'object' ? S.auditRepairDrafts : {}
    return auditDraftKeyOf(fid)
  }

  async function decideBookAuditFinding(findingId, kind) {
    const ctx = auditActionContext(findingId)
    if (!ctx) return
    const { runId, fid, ba, finding } = ctx
    const note = readAuditNoteForAction(fid)
    if (!validateAuditNoteForAction(note, kind === 'keep' ? '记录保留决定' : '选定方案并记录')) return
    const decision = kind === 'keep' ? 'keep' : 'author_decision'
    let optionId = ''
    if (decision === 'author_decision') {
      const opts = auditOptionsOf(finding)
      if (!opts.length) { notice(`发现 ${fid} 没有可选方案：不能记录 author_decision（可填写理由保留或做局部修订）`, 'error'); renderAll(); return }
      const picked = normalizeAuditOptionId(finding, auditOptionValueOf(fid))
      if (!picked.ok) { notice('请先在下拉框选定一个方案（方案 1..N）再记录口径决定：未提交', 'error'); renderAll(); return }
      optionId = picked.option_id
    }
    S.busy = true
    renderAll()
    try {
      const body = { finding_id: fid, audit_hash: ba.audit_hash, content_hash: ba.content_hash, decision, ...(optionId ? { option_id: optionId } : {}), note }
      const r = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/decision`, body, { timeout: 45000 })
      if (!setBookAuditFromResponse(r)) await refreshRunQuiet()
      if (r && r.run) S.run = r.run
      delete S.auditDrafts[auditDraftKeyOf(fid)]
      notice(`已记录作者决定（${decision}${optionId ? ` · ${optionId}` : ''}）：${fid}（不计费、不改正文；导出时会在清单里留痕）`, 'success')
    } catch (e) {
      if (e && e.code === 'BOOK_AUDIT_STALE') {
        S.error = { message: e.message ? String(e.message) : '审读已过期', code: 'BOOK_AUDIT_STALE' }
        notice(`${e.message ? String(e.message) : '整书审读已过期'}（BOOK_AUDIT_STALE）：本次决定被拒；已尝试刷新审读状态。`, 'error')
        await refreshRunQuiet()
      } else {
        fail(e)
        notice(`${e && e.message ? e.message : '作者决定被拒'}（${e && e.code ? e.code : 'ERROR'}）：未记录决定，理由/方案草稿已保留。`, 'error')
      }
    } finally {
      S.busy = false
      renderAll()
    }
  }

  function cancelBookAuditRepairPreview(findingId) {
    const fid = String(findingId === null || findingId === undefined ? '' : findingId)
    if (!fid) return
    const key = auditRepairDraftEnsureKey(fid)
    S.auditRepairDrafts[key] = { ...auditRepairDraftOf(fid), preview: null }
    notice('已取消修订预览（未改动任何正文）', 'info')
    renderAll()
  }

  function readAuditRepairTarget(finding, draft) {
    const evidence = Array.isArray(finding && finding.evidence) ? finding.evidence : []
    const eligible = evidence.map((ev, index) => ({ ev, index }))
      .filter((x) => x.ev && Number(x.ev.chapter_id) > 0 && String(x.ev.quote || '').trim())
    if (!eligible.length) return null
    let picked = null
    const m = /^(\d+):(\d+)$/.exec(String((draft && draft.targetKey) || ''))
    if (m) {
      const ch = Number(m[1])
      const idx = Number(m[2])
      picked = eligible.find((x) => x.index === idx && Number(x.ev.chapter_id) === ch) || null
    }
    return picked || eligible[0]
  }

  async function previewBookAuditRepair(findingId) {
    const ctx = auditActionContext(findingId)
    if (!ctx) return
    const { runId, fid, ba, finding } = ctx
    const note = readAuditNoteForAction(fid)
    if (!validateAuditNoteForAction(note, '局部修订')) return
    const draft = auditRepairDraftOf(fid)
    const picked = readAuditRepairTarget(finding, draft)
    if (!picked) { notice(`发现 ${fid} 没有可锚定的逐字引文（需在已提交章节内）：不能做局部修订`, 'error'); renderAll(); return }
    const chapterId = Number(picked.ev.chapter_id)
    const original = String(picked.ev.quote || '')
    const deleteMode = draft.deleteMode === true
    const replacement = deleteMode ? '' : String(draft.replacement || '')
    if (!deleteMode) {
      if (!replacement.trim()) { notice('请填写替换文本，或勾选「删除所选引文」后再预览修订（未提交）', 'error'); renderAll(); return }
      if (replacement.trim() === original.trim()) { notice('替换文本与原文相同：无需修订（未提交）', 'error'); renderAll(); return }
    }
    const key = auditRepairDraftEnsureKey(fid)
    S.auditRepairDrafts[key] = {
      ...draft, targetKey: `${chapterId}:${picked.index}`,
      replacement: deleteMode ? '' : replacement, deleteMode, preview: draft.preview || null,
    }
    S.busy = true
    renderAll()
    try {
      const patches = [{ original, op: deleteMode ? 'delete' : 'replace', replacement: deleteMode ? '' : replacement }]
      const r = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/repair`, {
        finding_id: fid, chapter_id: chapterId, audit_hash: ba.audit_hash, content_hash: ba.content_hash, plan: true, patches,
      }, { timeout: 60000 })
      if (!r || r.ok !== true) throw new Error('修订预览未通过校验')
      const cur = auditRepairDraftStoredOf(fid)
      S.auditRepairDrafts[key] = {
        ...cur, targetKey: `${chapterId}:${picked.index}`, replacement: deleteMode ? '' : replacement, deleteMode,
        preview: {
          finding_id: fid, chapter_id: chapterId, original, op: deleteMode ? 'delete' : 'replace',
          replacement: deleteMode ? '' : replacement, payload: r.payload || null,
          updated_text: String(r.updated_text || ''), gates: r.gates || null,
          before_sha256: String(r.before_sha256 || ''), after_sha256: String(r.after_sha256 || ''), receipt: r.receipt || null,
        },
      }
      notice('修订预览已生成（尚未写库）：核对预览与复核结果后点「确认应用修订」，或点「取消预览」', 'success')
    } catch (e) {
      const cur = auditRepairDraftStoredOf(fid)
      S.auditRepairDrafts[key] = { ...cur, preview: null }
      const code = e && e.code ? String(e.code) : ''
      S.error = { message: e && e.message ? String(e.message) : '局部修订预览被拒', code }
      if (['BOOK_AUDIT_STALE', 'BOOK_AUDIT_REPAIR_HASH_MISMATCH', 'BOOK_AUDIT_REPAIR_CAS_MISMATCH'].includes(code)) {
        notice(`${e && e.message ? e.message : '局部修订预览被拒'}（${code}）：已刷新审读状态；请重新预览（不会猜测套用旧补丁）`, 'error')
        try { await refreshRunQuiet() } catch (_) {}
        try { await loadPreview() } catch (_) {}
      } else {
        const extra = auditRepairErrorDetailOf(e)
        notice(`${e && e.message ? e.message : '局部修订预览被拒'}（${code || 'ERROR'}）${extra ? `：${extra}` : ''}——未写库，草稿已保留`, 'error')
      }
    } finally {
      S.busy = false
      renderAll()
    }
  }

  async function applyBookAuditRepairPreview(findingId) {
    const ctx = auditActionContext(findingId)
    if (!ctx) return
    const { runId, fid, ba, finding } = ctx
    const note = readAuditNoteForAction(fid)
    if (!validateAuditNoteForAction(note, '局部修订')) return
    const draft = auditRepairDraftOf(fid)
    const preview = draft.preview && typeof draft.preview === 'object' ? draft.preview : null
    if (!preview || !preview.payload) { notice('还没有可应用的修订预览：请先点「预览修订」并核对结果', 'error'); renderAll(); return }
    const opts = auditOptionsOf(finding)
    let optionId = ''
    if (finding.action === 'author_decide' && opts.length) {
      const picked = normalizeAuditOptionId(finding, auditOptionValueOf(fid))
      if (!picked.ok) { notice('author_decide 类发现须先在上方选定方案（opt-N）再确认局部修订：未提交任何改动', 'error'); renderAll(); return }
      optionId = picked.option_id
    } else if (opts.length) {
      const picked = normalizeAuditOptionId(finding, auditOptionValueOf(fid))
      if (picked.ok) optionId = picked.option_id
    }
    const key = auditRepairDraftEnsureKey(fid)
    let applying = false
    S.busy = true
    renderAll()
    try {
      // 1) 先记录「局部修订（fix）」决定：repair 只接受 fix / author_decision
      const decBody = { finding_id: fid, audit_hash: ba.audit_hash, content_hash: ba.content_hash, decision: 'fix', ...(optionId ? { option_id: optionId } : {}), note }
      const dr = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/decision`, decBody, { timeout: 45000 })
      setBookAuditFromResponse(dr)
      // 2) 应用已预览的 PatchV2（带预览时的 snapshot_id/base_hash；正文已变会被 HASH_MISMATCH/CAS 拒绝）
      applying = true
      const r = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/repair`, {
        finding_id: fid, chapter_id: Number(preview.chapter_id), audit_hash: ba.audit_hash, content_hash: ba.content_hash,
        plan: false, patches: preview.payload,
      }, { timeout: 60000 })
      delete S.auditRepairDrafts[key]
      delete S.auditDrafts[key]
      if (!setBookAuditFromResponse(r)) { /* 仍会 refreshRunQuiet */ }
      try { await refreshRunQuiet() } catch (_) {}
      try { await loadPreview() } catch (_) {}
      notice(`局部修订已应用（${fid} · 章节 #${preview.chapter_id}）：只改了授权引文片段，其余逐字未变；审读结果为过期，请做作者显式确认的「重新审读」并重新表态后再导出`, 'success')
    } catch (e) {
      const code = e && e.code ? String(e.code) : ''
      S.error = { message: e && e.message ? String(e.message) : '局部修订被拒', code }
      if (!applying) {
        // 决定记录失败：预览保留，修正后可重试
        notice(`${e && e.message ? e.message : '作者决定被拒'}（${code || 'ERROR'}）：未记录 fix 决定，修订预览保留，未改动正文`, 'error')
      } else {
        const cur = auditRepairDraftStoredOf(fid)
        S.auditRepairDrafts[key] = { ...cur, preview: null }
        // 第一步 fix 决定已记录，但第二步修订未成功应用：fix 不算已处理，导出阻断仍保留。
        const fixPending = '（fix 决定已记录但修订未应用，不解除导出阻断）'
        if (['BOOK_AUDIT_STALE', 'BOOK_AUDIT_REPAIR_HASH_MISMATCH', 'BOOK_AUDIT_REPAIR_CAS_MISMATCH'].includes(code)) {
          notice(`${e && e.message ? e.message : '局部修订被拒'}（${code}）：预览已失效（正文可能已被修改），未改动正文；已刷新页面状态，请重新预览${fixPending}`, 'error')
          try { await refreshRunQuiet() } catch (_) {}
          try { await loadPreview() } catch (_) {}
        } else {
          const extra = auditRepairErrorDetailOf(e)
          notice(`${e && e.message ? e.message : '局部修订被拒'}（${code || 'ERROR'}）${extra ? `：${extra}` : ''}——未改动正文；预览已清空，草稿已保留${fixPending}`, 'error')
        }
      }
    } finally {
      S.busy = false
      renderAll()
    }
  }

  // 事实账本 pending_author 作者出口：确认采用（effective，旧 effective 标 superseded）/ 拒绝（superseded）。
  async function decideFactLedgerEntryUi(op, index) {
    const runId = (S.run && S.run.run_id) || (S.detail && S.detail.run && S.detail.run.run_id) || ''
    const runStatus = String((S.run && S.run.status) || (S.detail && S.detail.run && S.detail.run.status) || '')
    if (!['EXPORT_READY', 'COMPLETED'].includes(runStatus)) {
      notice(`当前运行状态为 ${runStatus || '未知'}：需等待运行进入「导出准备/已完成」后才能确认或拒绝事实账本条目`, 'error')
      renderAll()
      return
    }
    const pending = S.detail && Array.isArray(S.detail.fact_ledger_pending) ? S.detail.fact_ledger_pending : []
    const entry = Number.isInteger(index) && index >= 0 ? pending[index] : null
    if (!runId || !entry) {
      notice('事实账本待确认条目不存在（页面可能已过期，请点「刷新预览」后重试）', 'error')
      renderAll()
      return
    }
    S.busy = true
    renderAll()
    try {
      await api('POST', `/runs/${encodeURIComponent(runId)}/fact-ledger/decide`, {
        entry_id: entry.id,
        chapter_id: Number(entry.chapter_id),
        evidence_quote: String((entry.evidence && entry.evidence.quote) || ''),
        value: entry.value,
        action: op,
      }, { timeout: 45000 })
      notice(op === 'confirm'
        ? `已确认采用事实：${String(entry.subject || '')}·${String(entry.attribute || '')}（同实体旧生效值标为 superseded；不会自动确认时态/状态绑定）`
        : `已拒绝待确认事实：${String(entry.subject || '')}·${String(entry.attribute || '')}（标记 superseded，保留历史）`, 'success')
      try { await refreshRunQuiet() } catch (_) {}
    } catch (e) {
      const code = e && e.code ? String(e.code) : ''
      S.error = { message: e && e.message ? String(e.message) : '事实账本处理被拒', code }
      notice(`${e && e.message ? e.message : '事实账本处理被拒'}（${code || 'ERROR'}）：未修改事实账本状态`, 'error')
    } finally {
      S.busy = false
      renderAll()
    }
  }

  // 重新审读完成/后台失败的观测游标：GET /runs/:id 返回最近 200 条事件，取当时最大 seq 作为基线，
  // 只认 seq 更大的新事件，避免把上一次 reaudit 的旧 finished 事件当成本次结果。
  function reauditSettledEventOf(events, afterSeq) {
    const minSeq = Number(afterSeq) || 0
    for (const e of Array.isArray(events) ? events : []) {
      if (!e || Number(e.seq || 0) <= minSeq) continue
      if (e.type === 'book_audit_reaudit_finished') return e
      if (e.type === 'warning' && e.payload && e.payload.reaudit_background_error === true) return e
    }
    return null
  }
  function reauditEventBaselineOf(detail) {
    const d = detail && typeof detail === 'object' ? detail : {}
    let baseline = Number(d.latest_seq) || 0
    for (const e of Array.isArray(d.events) ? d.events : []) {
      if (!e) continue
      if (e.type === 'book_audit_reaudit_finished'
        || (e.type === 'warning' && e.payload && e.payload.reaudit_background_error === true)) {
        baseline = Math.max(baseline, Number(e.seq) || 0)
      } else {
        baseline = Math.max(baseline, Number(e.seq) || 0)
      }
    }
    return baseline
  }

  async function pollAuditReauditUntilSettled(runId, afterSeq = 0) {
    // 真实模型调用上限 30 分钟：每 1s 轮询一次（约 30 分钟上限），不再用 250ms×60（15s）提前放弃。
    return await new Promise((resolve) => {
      let attempts = 0
      const tick = async () => {
        reauditPollTimer = null
        attempts += 1
        try {
          const d = await api('GET', `/runs/${encodeURIComponent(runId)}`, undefined, { timeout: 20000 })
          if (d && d.run) S.run = d.run
          if (d) S.detail = d
          if (d && Array.isArray(d.events)) S.events = d.events.slice().sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
          const finished = reauditSettledEventOf(d && d.events, afterSeq)
          if (finished) {
            const ba = normalizeBookAuditView(bookAuditOf(d))
            renderAll()
            const payload = finished.payload && typeof finished.payload === 'object' ? finished.payload : {}
            resolve({
              status: ba.status,
              run_status: String((d.run && d.run.status) || ''),
              outcome: String(payload.outcome || (finished.type === 'warning' ? 'failed' : '')),
              code: String(payload.code || ''),
            })
            return
          }
        } catch (_) { /* 单次轮询失败继续重试 */ }
        if (attempts >= 1800) { renderAll(); resolve(null); return }
        reauditPollTimer = setTimeout(tick, 1000)
      }
      tick()
    })
  }

  async function reauditBookAudit() {
    const runId = (S.run && S.run.run_id) || (S.detail && S.detail.run && S.detail.run.run_id) || ''
    if (!runId) { notice('缺少运行编号，无法重新审读', 'error'); renderAll(); return }
    const confirmEl = $('#ocbv-audit-reaudit-confirm')
    if (!(confirmEl && confirmEl.checked === true)) {
      notice('请先勾选确认：重新审读会额外发起 1 次模型调用并计入预算/调用次数（可能产生费用）', 'error')
      renderAll()
      return
    }
    const ba = normalizeBookAuditView(bookAuditOf(S.detail))
    if (!['stale', 'failed'].includes(ba.status)) {
      notice(`当前整书审读状态为「${(BOOK_AUDIT_STATUS[ba.status] || BOOK_AUDIT_STATUS.not_requested).label}」：只有「过期」或「失败」可重新审读`, 'warn')
      renderAll()
      return
    }
    const runStatus = String((S.run && S.run.status) || (S.detail && S.detail.run && S.detail.run.status) || '')
    if (!['EXPORT_READY', 'COMPLETED'].includes(runStatus)) {
      notice(`当前运行状态为 ${runStatus || '未知'}：仅「导出准备」或「已完成」可重新审读（NOT_EXPORT_READY）`, 'error')
      renderAll()
      return
    }
    const baselineSeq = reauditEventBaselineOf(S.detail)
    S.busy = true
    notice('正在提交重新审读授权（不计费；实际审读会额外 1 次模型调用）…')
    renderAll()
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(runId)}/book-audit/reaudit`, { confirmed: true }, { timeout: 45000 })
      if (r && r.run) S.run = r.run
      setBookAuditFromResponse(r)
      notice('已授权重新审读（额外 1 次调用，计入预算/次数）：正在重新审读…')
      S.busy = false
      renderAll()
      const settled = await pollAuditReauditUntilSettled(runId, baselineSeq)
      if (settled) {
        try { await loadPreview() } catch (_) {}
        if (settled.status === 'done') {
          notice('重新审读完成：请查看新的审读结果并重新表态（旧的确认/决定已随旧内容哈希失效）', 'success')
        } else if (settled.status === 'failed' || settled.outcome === 'failed' || settled.outcome === 'rejected') {
          notice(`重新审读失败（${settled.code || 'BOOK_AUDIT_REAUDIT_FAILED'}）：不会当作已检查（详见审读区说明）；可稍后再显式确认重新审读`, 'warn')
        } else {
          notice(`重新审读结束，当前状态：${(BOOK_AUDIT_STATUS[settled.status] || { label: settled.status }).label}`, 'warn')
        }
      } else {
        notice('重新审读仍在进行：可稍后点「刷新预览」查看结果', 'info')
      }
    } catch (e) {
      const code = e && e.code ? String(e.code) : ''
      const hasServerResponse = !!(e && Number(e.status) >= 400)
      S.error = { message: e && e.message ? String(e.message) : (hasServerResponse ? '重新审读被拒' : '重新审读请求超时或网络中断'), code: code || (hasServerResponse ? '' : 'REAUDIT_REQUEST_FAILED') }
      if (hasServerResponse) {
        // 服务端明确拒绝（4xx/5xx）：重新审读 POST 的校验都在写授权之前，未发起调用、未计费。
        notice(`${e && e.message ? e.message : '重新审读被拒'}（${code || 'ERROR'}）：服务端拒绝，未发起重新审读授权、未产生新费用`, 'error')
      } else {
        // 超时/断网不等于服务端没执行：此时服务端可能已写授权并完成/进行中计费模型调用。
        notice('重新审读请求超时或网络中断：无法确认服务端是否已发起重新审读或产生费用；请刷新查看运行状态与审读事件，若仍在进行请勿重复点击', 'warn')
        try { await refreshRunQuiet() } catch (_) {}
      }
    } finally {
      S.busy = false
      renderAll()
    }
  }

  /**
   * 导出被拒时的可读提示：两种审读门禁 409 必须带 code 与可读 detail，不能吞成通用错误。
   * EXPORT_AUTHOR_DECISION_REQUIRED：提示还剩几条阻断项待作者确认 + 列出摘要 + 指向审读区；
   * EXPORT_BOOK_AUDIT_STALE：提示审读已过期（已提交章节集合/内容哈希与审读时不一致；
   *   正文被改动的场景通常先在逐章 hash 校验处命中 EXPORT_HASH_MISMATCH）。
   * 返回 null 表示不是这两种门禁错误（交给通用 fail 处理）。
   */
  function exportAuditBlockedOf(e) {
    const code = e && e.code ? String(e.code) : ''
    if (code !== 'EXPORT_AUTHOR_DECISION_REQUIRED' && code !== 'EXPORT_BOOK_AUDIT_STALE') return null
    const serverMsg = e && e.message ? String(e.message) : ''
    const action = { label: '查看整书一致性审读区', ocbv: 'goto-audit' }
    if (code === 'EXPORT_BOOK_AUDIT_STALE') {
      return {
        text: `导出被拒（EXPORT_BOOK_AUDIT_STALE）：整书审读已过期——当前已提交章节集合/正文与审读时的内容哈希不符（正文被改动通常先触发 EXPORT_HASH_MISMATCH），审读结论失效。${serverMsg ? `服务端说明：${serverMsg}。` : ''}请重新发起运行并开启整书审读后再导出。`,
        action,
      }
    }
    const detail = e && e.detail && typeof e.detail === 'object' ? e.detail : {}
    const dFindings = Array.isArray(detail.findings) ? detail.findings.filter((f) => f && typeof f === 'object') : []
    const dCounts = detail.counts && typeof detail.counts === 'object' ? detail.counts : {}
    const pendingRaw = Number(dCounts.unacknowledged_blockers)
    const pending = Number.isFinite(pendingRaw) && pendingRaw >= 0 ? pendingRaw : dFindings.length
    const items = dFindings.slice(0, 5).map((f) => `${f.id || '?'}${f.severity ? `（${f.severity}）` : ''}${f.summary ? `：${f.summary}` : ''}`)
    const more = dFindings.length > items.length ? ` 等 ${dFindings.length} 条` : ''
    return {
      text: `导出被拒（EXPORT_AUTHOR_DECISION_REQUIRED）：还有 ${pending} 条整书审读阻断项待作者确认${items.length ? `：${items.join('；')}${more}` : ''}。${serverMsg ? `服务端说明：${serverMsg}。` : ''}请到本页「整书一致性审读」区逐条填写理由并点「作者已知并保留」，确认后再导出。`,
      action,
    }
  }

  async function exportRun() {
    const formats = $$('.ocbv-format').filter((c) => c.checked).map((c) => c.value)
    if (!formats.length) { notice('请至少选择一种导出格式', 'error'); renderAll(); return }
    S.busy = true
    S.exportOverride = null
    notice('正在执行导出前门禁与格式写出…')
    renderAll()
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(S.run.run_id)}/export`, { confirmed: true, formats }, { timeout: 180000 })
      S.exportResult = r
      S.exportOverride = null
      notice(`导出完成：${(r.formats || []).map((f) => f.format).join(' / ')}`, 'success')
      try { const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`); S.run = d.run; S.detail = d } catch (_) {}
      await loadPreview()
      S.screen = 'complete'
    } catch (e) {
      const code = e && e.code ? String(e.code) : ''
      if (code === 'EXPORT_REDLINE_BLOCKED') {
        const detail = e && e.detail && typeof e.detail === 'object' ? e.detail : {}
        const ov = {
          detail: {
            total: Number(detail.total) || 0,
            legacy_total: Number(detail.legacy_total) || 0,
            sourced_total: Number(detail.sourced_total) || 0,
            threshold: Number(detail.threshold) || 3,
            hits: Array.isArray(detail.hits) ? detail.hits.slice(0, 10) : [],
          },
          formats,
          reason: S.exportOverride && S.exportOverride.reason ? S.exportOverride.reason : '',
          confirmed: false,
        }
        S.exportOverride = ov
        S.error = { message: e && e.message ? String(e.message) : '导出被拒', code: 'EXPORT_REDLINE_BLOCKED' }
        notice(`导出被拒（EXPORT_REDLINE_BLOCKED）：legacy 红线 ${ov.detail.legacy_total} 处达到阻断阈值（≥${ov.detail.threshold}），sourced ${ov.detail.sourced_total} 处仅提示。如确认保留这些命中，请在导出区下方勾选确认并填写 2–500 字理由后点「显式覆盖并导出」（不会跳过 hash/密钥/连续性/审读门禁）。`, 'error')
        await refreshRunQuiet()
        return
      }
      const blocked = exportAuditBlockedOf(e)
      if (!blocked) throw e
      // 保留结构化错误（code/detail）并给出可读提示；不把 409 吞成「请求失败」。
      S.error = { message: e && e.message ? String(e.message) : '导出被拒', code }
      notice(blocked.text, 'error', blocked.action)
      // 拉起最新详情：审读状态/阻断项计数可能已在服务端变化（例如已被改成 stale）。
      await refreshRunQuiet()
    } finally { S.busy = false; renderAll() }
  }

  // M1 显式红线 override：只有作者二次确认 + 2–500 字理由才发送 redline_override；
  // 绝不发送 force/override/skip_redline；失败不写覆盖决策（服务端保证），前端保留草稿可修正。
  async function exportWithRedlineOverride() {
    const ov = S.exportOverride && typeof S.exportOverride === 'object' ? S.exportOverride : null
    if (!ov) { notice('没有待确认的红线覆盖请求：请先点「按所选格式导出」触发门禁', 'error'); renderAll(); return }
    const confirmEl = $('#ocbv-redline-override-confirm')
    if (!(confirmEl && confirmEl.checked === true)) { notice('请先勾选确认：我确认知晓并愿意保留这些 legacy 红线命中', 'error'); renderAll(); return }
    const reasonEl = $('#ocbv-redline-override-reason')
    const rawReason = reasonEl ? String(reasonEl.value || '') : String(ov.reason || '')
    const reason = rawReason.trim()
    ov.reason = rawReason
    if (reason.length < 2) { notice('请填写覆盖理由（去首尾空白后 2–500 字）：当前不足 2 字，不会提交覆盖', 'error'); renderAll(); return }
    if (reason.length > 500) { notice(`覆盖理由过长：去首尾空白后需 2–500 字（当前 ${reason.length} 字），不会提交覆盖`, 'error'); renderAll(); return }
    const formats = Array.isArray(ov.formats) && ov.formats.length ? ov.formats : $$('.ocbv-format').filter((c) => c.checked).map((c) => c.value)
    if (!formats.length) { notice('请至少选择一种导出格式', 'error'); renderAll(); return }
    S.busy = true
    renderAll()
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(S.run.run_id)}/export`, { confirmed: true, formats, redline_override: { confirmed: true, reason } }, { timeout: 180000 })
      S.exportResult = r
      S.exportOverride = null
      if (r && r.redline_override) notice(`导出完成（已记录显式红线覆盖：legacy ${r.redline_override.legacy_total ?? ''} 处；理由已写入导出清单与决策账本）`, 'success')
      else notice(`导出完成：${(r.formats || []).map((f) => f.format).join(' / ')}`, 'success')
      try { const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`); S.run = d.run; S.detail = d } catch (_) {}
      await loadPreview()
      S.screen = 'complete'
    } catch (e) {
      const code = e && e.code ? String(e.code) : ''
      const detail = e && e.detail && typeof e.detail === 'object' ? e.detail : {}
      S.error = { message: e && e.message ? String(e.message) : '导出被拒', code }
      if (code === 'EXPORT_OVERRIDE_INVALID') {
        notice(`强制导出请求无效（EXPORT_OVERRIDE_INVALID · ${detail.reason_code || 'OVERRIDE_INVALID'}）：${e && e.message ? e.message : ''}；未放行、未写覆盖决策，草稿已保留。`, 'error')
      } else if (code === 'EXPORT_REDLINE_BLOCKED') {
        ov.detail = {
          total: Number(detail.total) || 0, legacy_total: Number(detail.legacy_total) || 0,
          sourced_total: Number(detail.sourced_total) || 0, threshold: Number(detail.threshold) || 3,
          hits: Array.isArray(detail.hits) ? detail.hits.slice(0, 10) : [],
        }
        notice('导出仍被拒（EXPORT_REDLINE_BLOCKED）：红线命中计数可能已变化，请核对最新明细后再确认覆盖。', 'error')
        await refreshRunQuiet()
      } else if (exportAuditBlockedOf(e)) {
        const blocked = exportAuditBlockedOf(e)
        notice(blocked.text, 'error', blocked.action)
        S.exportOverride = null
        await refreshRunQuiet()
      } else {
        fail(e)
        notice(`${e && e.message ? e.message : '导出被拒'}（${code || 'ERROR'}）：红线覆盖不会跳过 hash/密钥/连续性/审读门禁；请先处理该门禁。`, 'error')
        S.exportOverride = null
        await refreshRunQuiet()
      }
    } finally { S.busy = false; renderAll() }
  }

  // ── 候选 / 补齐 ────────────────────────────────────────────────────────
  async function suggestCandidates(kind) {
    if (!S.wizard) return
    S.busy = true
    notice(`正在让模型生成 ${kind} 候选（一次付费调用，候选不会自动入正典）…`)
    renderAll()
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/suggest`, { kind }, { timeout: 120000 })
      S.candidates = { ...r, kind }
      notice(`候选已生成：${r.candidates.length} 条，请核对后确认写入`, 'success')
    } finally { S.busy = false; renderAll() }
  }

  /**
   * 按剧情线逐块生成章节计划（真实付费调用）。
   *
   * 为什么不用 window.confirm：按钮文案已经写明「约 X 次调用」，确认口径与页面其它付费按钮一致；
   * 在无头 DOM 桩里 confirm 不可依赖（会让点击路径直接断掉）。
   * 服务端只补缺（force=false），所以"再点一次"不会重复付费。
   */
  async function planChapters() {
    if (!S.wizard) return
    S.busy = true
    S.stepWarnings = null
    notice('正在按剧情线生成章节计划：逐块调用，块多时会需要一会儿…')
    renderAll()
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/plan-chapters`, { force: false }, { timeout: 240000 })
      if (r.wizard) S.wizard = r.wizard
      const errs = Array.isArray(r.errors) ? r.errors : []
      const cost = r.usage && r.usage.cost_known ? `¥${r.usage.cost_cny}` : '费用未知'
      const missing = Array.isArray(r.missing) ? r.missing.length : 0
      notice(r.calls === 0
        ? '章节计划已齐：本次没有发起调用（不重复付费）'
        : `章节计划已生成（${r.calls} 次调用 / ${cost}）；仍有 ${missing} 章缺本章目标`, errs.length || missing ? 'warn' : 'success')
      // 部分块失败要留在页面上（toast 会消失），否则作者会以为整批都成了。
      if (errs.length) S.stepWarnings = errs.map((x) => `块 ${x.block} 生成失败：${x.error}`)
    } finally { S.busy = false; renderAll() }
  }

  async function applyCandidates(kind) {
    if (!S.candidates || S.candidates.kind !== kind) return
    S.busy = true
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/apply-candidates`, { kind, candidates: S.candidates.candidates, confirmed: true })
      S.candidates = null
      if (r.wizard) S.wizard = r.wizard
      notice(r.message || '候选已写入正式作品', 'success')
      if (S.wizard && S.wizard.mode === 'existing') { await scanPreflight() }
    } finally { S.busy = false; renderAll() }
  }

  async function fillAction(action) {
    S.busy = true
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/fill`, { action, confirmed: String(action).startsWith('apply_') })
      notice(r.message || '补齐动作已完成', 'success')
      if (S.wizard && S.wizard.mode === 'existing') await scanPreflight()
    } finally { S.busy = false; renderAll() }
  }

  // ── 动态行 ─────────────────────────────────────────────────────────────
  function addRow(kind) {
    const defaults = kind === 'world' ? { title: '', content: '', keywords: '', priority: 50 }
      : kind === 'cast' ? { name: '', aliases: '', identity: '', personality: '', goal: '', background: '', status: '', faction: '', knowledge: '', must_not_know: '', relations: '' }
        : kind === 'lines' ? { title: '', kind: 'main', goal: '', start: '', midpoint: '', end: '', conflict: '', foreshadow: '', payoff_chapter: '' }
          : { index: '', title: '', goal: '', must_include: '', hook: '', target_words: 600 }
    const container = kind === 'world' ? '#ocbv-world-rows' : kind === 'cast' ? '#ocbv-cast-rows' : kind === 'lines' ? '#ocbv-line-rows' : '#ocbv-chapter-rows'
    const cols = kind === 'world' ? WORLD_COLS : kind === 'cast' ? CAST_COLS : kind === 'lines' ? LINE_COLS : CHAPTER_COLS
    const wrap = $(container)
    if (!wrap) return
    wrap.insertAdjacentHTML('beforeend', rowsToHtml([defaults], cols, kind))
  }

  function removeRow(kind, index) {
    const container = kind === 'world' ? '#ocbv-world-rows' : kind === 'cast' ? '#ocbv-cast-rows' : kind === 'lines' ? '#ocbv-line-rows' : '#ocbv-chapter-rows'
    const rows = $$(container + ' .ocbv-row')
    if (rows[index]) rows[index].remove()
  }

  // ── 对外入口 ───────────────────────────────────────────────────────────
  function render(container, ctx) {
    root = container
    ctx = ctx || {}
    cleanup()
    S.workId = ctx.workId || S.workId || null
    // 已进入作品时，入口默认选中该作品（仍需作者自己点选/预检）
    boot()
  }

  function destroy() {
    cleanup()
    // 两个监听都必须摘掉：留着 input 会把上一份 root 的勾选状态带进下一次挂载。
    if (boundRoot) {
      boundRoot.removeEventListener('click', onClick)
      boundRoot.removeEventListener('input', onInput)
      boundRoot = null
    }
    root = null
  }

  window.OneClickBookView = { render, destroy, _state: S }
})()
