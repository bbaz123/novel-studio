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
  }
  let root = null
  let boundRoot = null
  let evtSource = null
  let pollTimer = null
  let renderTimer = null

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

  function rememberWizard(id) { try { localStorage.setItem(LS_WIZ, id) } catch (_) {} }
  function rememberRun(id) { try { localStorage.setItem(LS_RUN, id) } catch (_) {} }
  function forgetAll() { try { localStorage.removeItem(LS_WIZ); localStorage.removeItem(LS_RUN) } catch (_) {} }

  function cleanup() {
    if (evtSource) { try { evtSource.close() } catch (_) {} evtSource = null }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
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

  // ── 启动 / 恢复 ─────────────────────────────────────────────────────────
  async function boot() {
    S.busy = true
    renderAll()
    try {
      S.workOptions = await api('GET', '/work-options')
      S.workId = S.workId || null
      let runId = null
      let wizardId = null
      try { runId = localStorage.getItem(LS_RUN) } catch (_) {}
      try { wizardId = localStorage.getItem(LS_WIZ) } catch (_) {}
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
          return
        } catch (e) {
          if (e.status !== 404) throw e
          try { localStorage.removeItem(LS_RUN) } catch (_) {}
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
          setScreen('wizard')
          notice('已恢复上次向导：设置已保存在服务端', 'success')
          return
        } catch (e) {
          if (e.status !== 404) throw e
          try { localStorage.removeItem(LS_WIZ) } catch (_) {}
        }
      }
      setScreen('landing')
    } catch (e) {
      fail(e)
      setScreen('landing')
    } finally {
      S.busy = false
      renderAll()
    }
  }

  function setScreen(screen) { S.screen = screen }

  function stepsOf() { return S.wizard && S.wizard.mode === 'existing' ? EXISTING_STEPS : NEW_STEPS }

  async function loadWorkOptions() { S.workOptions = await api('GET', '/work-options') }

  // ── 渲染骨架 ───────────────────────────────────────────────────────────
  function renderAll() {
    if (!root) return
    if (!root.classList.contains('ocbv')) root.classList.add('ocbv')
    const body = S.screen === 'landing' ? renderLanding()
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
          </div>
        </header>
        ${S.notice ? `<div class="ocbv-notice ${esc(S.notice.kind)}">${esc(S.notice.text)}${S.notice.action ? ` <button class="btn small secondary" data-ocbv="${esc(S.notice.action.ocbv)}"${S.notice.action.stepName ? ` data-step-name="${esc(S.notice.action.stepName)}"` : ''}>${esc(S.notice.action.label)}</button>` : ''}</div>` : ''}
        <main class="ocbv-main">${body}</main>
      </div>`
    bindAll()
  }

  function renderLanding() {
    const works = (S.workOptions && S.workOptions.works) || []
    const channels = (S.workOptions && S.workOptions.channels) || {}
    const configs = (S.workOptions && S.workOptions.configs) || []
    const usableConfigs = configs.filter((c) => c.usable)
    const currentWork = S.workId ? works.find((w) => w.work_id === Number(S.workId)) : null
    return `
      <section class="ocbv-card">
        <h2>1. 作品通道</h2>
        <p class="ocbv-muted">新建作品从零开始；已有作品先做确定性完整性检测，再补齐缺失项。</p>
        ${currentWork ? `
          <div class="ocbv-notice info">当前作品：<strong>${esc(currentWork.title)}</strong>（#${currentWork.work_id}）
            <button class="btn small primary" data-ocbv="pick-work" data-work-id="${currentWork.work_id}">用当前作品开始（先做检测）</button>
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
                ${works.map((w) => `
                  <button class="ocbv-work" data-ocbv="pick-work" data-work-id="${w.work_id}">
                    <span class="ocbv-work-title">${esc(w.title)} <em>#${w.work_id}</em></span>
                    <span class="ocbv-work-meta">${w.volumes} 卷 · ${w.chapters} 章（正文 ${w.with_content}） · ${w.characters} 角色 · ${w.world_entries} 设定 · ${w.plotlines} 剧情线 · 未闭合伏笔 ${w.open_foreshadows}</span>
                    <span class="ocbv-work-meta">${w.story_state_enabled ? '故事状态已启用' : '故事状态未启用'} · ${w.ai_route && w.ai_route.ok ? `路由：${esc(w.ai_route.config_name || '')} / ${esc(w.ai_route.model || '')}` : `无可用路由（${esc((w.ai_route && w.ai_route.reason) || 'NO_ROUTE')}）`}</span>
                  </button>`).join('')}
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
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-review" ${a.review_enabled ? 'checked' : ''}> 每章 AI 审稿（提交后复审，不阻断）</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-pause" ${on(a.pause_near_budget, true) ? 'checked' : ''}> 接近预算上限时自动暂停</label>
        <label class="ocbv-check"><input type="checkbox" id="ocbv-auto-export" ${on(a.enter_export_ready, true) ? 'checked' : ''}> 门禁通过后进入导出准备</label>
      </div>
      <div class="ocbv-grid3">
        ${fieldText('ocbv-auto-range-from', '只生成章节范围：从', a.chapter_range ? a.chapter_range.from : '', 'type="number" min="1" max="500"')}
        ${fieldText('ocbv-auto-range-to', '到（含）', a.chapter_range ? a.chapter_range.to : '', 'type="number" min="1" max="500"')}
        ${fieldText('ocbv-auto-repairs', '每章最大修复次数', a.max_repairs_per_chapter ?? 2, 'type="number" min="0" max="5"')}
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
      <p class="ocbv-muted">这些选择会形成服务端可验证的 run-scoped 授权（带 hash）；确认后浏览器再改也无效。</p>
      <p class="ocbv-muted">自动修复与状态提案纠错可能调用本地 DSH 子进程，usage 不可得、实际费用未知；这类调用同样占用每章修复次数与调用次数上限，并受费用上限约束。</p>
      <p class="ocbv-muted">当前单次上限 ${esc(cap)} 元（来源：${esc(S.wizard && S.wizard.budget_cap_source_label || '默认值')}），硬上限 ${esc(hard)} 元：填超过当前上限的数字会要求「金额级确认」，改上限本身请到 AI 设置页。</p>`
  }

  function formWorkSelect() {
    const works = (S.workOptions && S.workOptions.works) || []
    return `<div class="ocbv-work-list">${works.map((w) => `
      <button class="ocbv-work ${S.wizard && S.wizard.work_id === w.work_id ? 'active' : ''}" data-ocbv="choose-work" data-work-id="${w.work_id}">
        <span class="ocbv-work-title">${esc(w.title)} <em>#${w.work_id}</em></span>
        <span class="ocbv-work-meta">${w.volumes} 卷 · ${w.chapters} 章（正文 ${w.with_content}） · ${w.characters} 角色 · ${w.world_entries} 设定 · ${w.plotlines} 剧情线 · 未闭合伏笔 ${w.open_foreshadows}</span>
        <span class="ocbv-work-meta">${w.story_state_enabled ? '故事状态已启用' : '故事状态未启用'} · ${w.ai_route && w.ai_route.ok ? 'AI 路由可用' : '无 AI 路由'}</span>
      </button>`).join('')}</div>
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
    const groupHtml = groups.map(([key, label]) => {
      const list = items.filter((i) => i.group === key)
      if (!list.length) return ''
      return `<h3>${esc(label)}</h3>
        <div class="ocbv-checks">${list.map((i) => `
          <div class="ocbv-check-row ${i.status === 'BLOCK' ? 'bad' : i.status === 'WARNING' ? 'warn' : 'ok'}">
            <div class="ocbv-check-title">${statusChip(i.status)} <strong>${esc(i.label)}</strong><span class="ocbv-muted">${esc(i.severity || '')}${i.est_calls ? ` · 预计 ${i.est_calls} 次调用` : ''}${i.needs_confirm ? ' · 需确认' : ''}</span></div>
            <div>${esc(i.message || '')}</div>
            ${i.suggestion ? `<div class="ocbv-muted">建议：${esc(i.suggestion)}</div>` : ''}
            <div class="ocbv-check-actions">
              ${i.fill && !String(i.fill.kind).startsWith('suggest_') ? `<button class="btn small secondary" data-ocbv="fill" data-action="${esc(i.fill.kind)}">${esc(i.fill.label)}</button>` : ''}
              ${i.fill && String(i.fill.kind).startsWith('suggest_') ? `<button class="btn small secondary" data-ocbv="suggest" data-kind="${esc(String(i.fill.kind).replace('suggest_', ''))}">${esc(i.fill.label)}</button>` : ''}
              ${i.jump ? `<button class="btn small ghost" data-ocbv="goto-step-name" data-step-name="${esc(i.jump)}">去补齐：${esc(jumpTitle(i.jump))}</button>` : ''}
            </div>
          </div>`).join('')}</div>`
    }).join('')
    const verdictText = pre.verdict === 'BLOCK' ? '存在阻塞项：不补齐不能开始' : pre.verdict === 'WARN' ? '存在警告项：可以继续，但需要显式接受风险' : '全部通过'
    return `
      <div class="ocbv-summary-line">
        <strong>${esc(verdictText)}</strong>
        <span class="ocbv-muted">通过 ${pre.summary.passed} · 警告 ${pre.summary.warnings} · 阻塞 ${pre.summary.blocking} · 预计补齐调用 ${pre.estimate_calls_for_fills ?? 0} 次</span>
      </div>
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
          <section class="ocbv-card">
            <div class="ocbv-run-head">
              <div>
                <h2>${esc(d0.work_title || (run.plan && run.plan.title) || '运行 ' + run.run_id)}</h2>
                <span class="ocbv-muted">状态：<code>${esc(run.status)}</code> · 阶段：${esc(stage || '-')} · 运行 ${esc(run.run_id)} · 作品 #${esc(run.work_id)}</span>
              </div>
              <div class="ocbv-run-actions">
                <button class="btn small secondary" data-ocbv="pause" ${canPause ? '' : 'disabled title="当前状态不可暂停"'}>暂停</button>
                <button class="btn small secondary" data-ocbv="resume" ${canResume ? '' : 'disabled'}>恢复</button>
                <button class="btn small secondary" data-ocbv="cancel" ${canCancel ? '' : 'disabled'}>取消</button>
                <button class="btn small secondary" data-ocbv="retry" ${canRetry ? '' : 'disabled'}>重试</button>
              </div>
            </div>
            ${ended ? `<div class="ocbv-notice ${run.status === 'FAILED' ? 'bad' : 'warn'}">该运行已结束（<code>${esc(run.status)}</code>）：已提交 ${esc(prog.chapters_done ?? 0)} / ${esc(prog.chapters_total ?? 0)} 章，已结束的运行不能再暂停或恢复。<br>要再写一轮请点右上角「返回入口」重新发起；已提交的章节不会丢。</div>` : ''}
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
              <span>第 ${esc(prog.chapters_done ?? 0)} / ${esc(prog.chapters_total ?? 0)} 章</span>
              <span>当前章：${esc(run.current_chapter_id ?? '-')}</span>
              <span>${esc(prog.current_step || '')}</span>
            </div>
            ${run.failure_code ? `<div class="ocbv-notice bad">失败阶段：${esc(run.stage || '')} · 失败章节：${esc(run.current_chapter_id ?? '-')} · 原因 ${esc(run.failure_code)}：${esc(run.failure_message || '')}<br>下一步：${esc(failureNextStepOf(run))}</div>` : ''}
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
            <p class="ocbv-muted">最近状态消息：${esc((S.events[0] && (S.events[0].message || S.events[0].type)) || prog.current_step || '-')}</p>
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

  function renderEvents() {
    return S.events.slice(0, 120).map((e) => `<div class="ocbv-event">
      <code>${esc(e.type || 'event')}</code>
      <span>${esc(e.message || e.stage || '')}</span>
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

      <section class="ocbv-card">
        <h2>导出</h2>
        <p class="ocbv-muted">导出前会检查：只含已提交章节、逐章 hash、密钥扫描、连续性硬冲突。不自动上传远端。</p>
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
    if (!el || el.id !== 'ocbv-auto-budget') return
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
      if (action === 'home') { cleanup(); S.screen = 'landing'; S.run = null; S.detail = null; S.preview = null; S.exportResult = null; S.autoFixOpen = false; renderAll(); return }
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
        S.run = null; S.detail = null; S.preview = null; S.events = []; S.exportResult = null; S.error = null; S.autoFixOpen = false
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
      if (action === 'scan-preflight') { await scanPreflight(); return }
      if (action === 'back-to-automation') { S.stepIndex = stepsOf().indexOf('automation'); renderAll(); return }
      if (action === 'confirm-run') { await confirmRun(); return }
      if (action === 'pause') { await runControl('pause'); return }
      if (action === 'resume') { await runControl('resume'); return }
      if (action === 'cancel') { await runControl('cancel'); return }
      if (action === 'retry') { await runControl('retry'); return }
      if (action === 'to-complete') { await loadPreview(); S.screen = 'complete'; renderAll(); return }
      if (action === 'refresh-preview') { await loadPreview(); renderAll(); return }
      if (action === 'export') { await exportRun(); return }
      if (action === 'back-to-work') {
        const writing = document.querySelector('#sidebar-nav button[data-view="writing"]');
        const works = document.querySelector('#sidebar-nav button[data-view="works"]');
        if (writing && writing.offsetParent !== null) writing.click();
        else if (works) works.click();
        return;
      }
    } catch (e) {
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
    const r = await api('POST', `/wizard/${S.wizard.wizard_id}/step`, { step: 'work', work_id: workId })
    S.wizard = r.wizard
    S.stepIndex = stepsOf().indexOf('preflight')
    await scanPreflight()
  }

  async function scanPreflight() {
    if (!S.wizard) return
    S.busy = true
    notice('正在执行确定性完整性检测…')
    renderAll()
    try {
      const r = await api('POST', `/wizard/${S.wizard.wizard_id}/preflight`, undefined, { timeout: 120000 })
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
        if (['EXPORT_READY', 'COMPLETED'].includes(data.status)) { cleanup(); loadPreview().then(() => { S.screen = 'complete'; renderAll() }).catch(() => {}) }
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
          for (const e of d.events) if (!known.has(e.event_id)) S.events.push(e)
          S.events.sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
          if (S.events.length > 400) S.events.length = 400
        }
        scheduleRender()
        if (['EXPORT_READY', 'COMPLETED'].includes(d.run.status)) {
          cleanup()
          await loadPreview()
          S.screen = 'complete'
          renderAll()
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

  async function exportRun() {
    const formats = $$('.ocbv-format').filter((c) => c.checked).map((c) => c.value)
    if (!formats.length) { notice('请至少选择一种导出格式', 'error'); renderAll(); return }
    S.busy = true
    notice('正在执行导出前门禁与格式写出…')
    renderAll()
    try {
      const r = await api('POST', `/runs/${encodeURIComponent(S.run.run_id)}/export`, { confirmed: true, formats }, { timeout: 180000 })
      S.exportResult = r
      notice(`导出完成：${(r.formats || []).map((f) => f.format).join(' / ')}`, 'success')
      try { const d = await api('GET', `/runs/${encodeURIComponent(S.run.run_id)}`); S.run = d.run; S.detail = d } catch (_) {}
      await loadPreview()
      S.screen = 'complete'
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
