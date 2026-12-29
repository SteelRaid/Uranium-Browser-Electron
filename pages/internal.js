// Shared helpers for internal pages. Requires ../icons.js loaded first.
const nav = (url, newTab) => window.gooseInternal && gooseInternal.navigate(url, !!newTab);
function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function esc(s) { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }
function faviconFor(url) {
  try { return 'https://www.google.com/s2/favicons?domain=' + new URL(url).hostname + '&sz=32'; }
  catch { return ''; }
}
function applyTheme(settings) {
  if (!settings) return;
  const light = settings.theme === 'light' ||
    (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
  document.body.classList.toggle('light', light);
  document.documentElement.style.setProperty('--accent',
    light && (!settings.accent || settings.accent.toLowerCase() === '#8ab4f8')
      ? '#1769c2' : (settings.accent || '#8ab4f8'));
}
// Fill [data-icon] placeholders: <span data-icon="star" data-size="20"></span>
function paintIcons(root) {
  (root || document).querySelectorAll('[data-icon]').forEach(el => {
    el.innerHTML = icon(el.dataset.icon, Number(el.dataset.size || 18), el.dataset.filled === '1');
  });
}
document.addEventListener('DOMContentLoaded', () => paintIcons());
