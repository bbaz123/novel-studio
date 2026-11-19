/*
 * 一键成书入口兼容层。
 *
 * 一键成书已经接入 app.js 的独立全屏向导（one-click-book-view.js）。这里不再
 * 创建第二个浮动面板：旧面板调用的是离线 job API，会让作者在同一页看到两套
 * 状态机，而且两个入口的进度互不相认。保留这个文件是为了兼容旧版页面缓存；
 * 旧 API 仍由服务端保留，但新页面只把快捷键转到唯一的全屏入口。
 */
(function () {
  'use strict'

  function openCanonicalView() {
    const button = document.querySelector('[data-view="one-click-book"]')
    if (button) button.click()
  }

  function install() {
    // 旧版本可能在热刷新时留下节点，清掉它们，避免与全屏视图重叠。
    document.getElementById('ocb-toggle')?.remove()
    document.getElementById('ocb-panel')?.remove()
    if (document.documentElement.dataset.ocbShortcutBound === '1') return
    document.documentElement.dataset.ocbShortcutBound = '1'
    document.addEventListener('keydown', (event) => {
      if (event.altKey && (event.key === 'b' || event.key === 'B')) {
        const target = event.target
        if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
        event.preventDefault()
        openCanonicalView()
      }
    })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install)
  else install()
})()
