// 首屏主题初始化：必须在样式表之前同步加载（index.html 的 head 里），
// 否则会先闪一帧默认主题。放在外链文件而不是内联脚本，是为了满足 CSP `script-src 'self'`。
(function () {
  var mode = '';
  try {
    var saved = localStorage.getItem('ns_theme');
    if (saved === 'light' || saved === 'dark') mode = saved;
  } catch (_) {
    // 存储不可读（隐私模式 / 被禁用）仍应尊重系统偏好，不能直接落回浅色
  }
  if (!mode) {
    try {
      mode = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (_) {
      mode = 'light';
    }
  }
  document.documentElement.dataset.theme = mode;
})();
