/** 本地渐进增强；不请求业务API、不储存账号/Zone上下文，原生GET和POST始终可用。 */
export const APP_JS = `(() => {
  const root = document.documentElement;
  const themes = ['system', 'light', 'dark'];
  let theme = 'system';
  try { const saved = localStorage.getItem('theme'); if (themes.includes(saved)) theme = saved; } catch {}
  const buttons = document.querySelectorAll('[data-theme-toggle]');
  function applyTheme() {
    if (theme === 'system') delete root.dataset.theme; else root.dataset.theme = theme;
    const label = '主题：' + ({ system: '自动', light: '浅色', dark: '深色' })[theme];
    buttons.forEach(button => { button.textContent = label; button.setAttribute('aria-label', label); });
  }
  applyTheme();
  buttons.forEach(button => button.addEventListener('click', () => {
    theme = themes[(themes.indexOf(theme) + 1) % themes.length];
    try { localStorage.setItem('theme', theme); } catch {}
    applyTheme();
  }));
  const sidebar = document.querySelector('.workspace-sidebar');
  const mobile = matchMedia('(max-width: 760px)');
  function resize() { if (sidebar) sidebar.open = !mobile.matches; }
  resize();
  mobile.addEventListener('change', resize);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && sidebar && mobile.matches && sidebar.open) {
      sidebar.open = false; sidebar.querySelector('summary').focus();
    }
  });
  document.querySelectorAll('[data-account-switch]').forEach(select => {
    select.addEventListener('change', () => select.form.requestSubmit());
    select.form.querySelector('button[type="submit"]')?.remove();
  });
  document.querySelectorAll('form[data-mutation]').forEach(form => form.addEventListener('submit', event => {
    if (form.dataset.submitting === 'true') { event.preventDefault(); return; }
    form.dataset.submitting = 'true';
    form.querySelectorAll('[type="submit"]').forEach(button => button.setAttribute('aria-disabled', 'true'));
  }));
})();`
