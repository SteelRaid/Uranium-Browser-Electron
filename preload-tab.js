// Tab preload.
// - Internal pages (uranium://, goose:// alias, legacy file://) get the
//   gooseInternal API (also exposed as uraniumInternal); web pages never do.
// - Web pages: login-form detection for the password manager + autofill.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (['file:', 'uranium:', 'goose:'].includes(location.protocol)) {
  const internalApi = {
    data: () => ipcRenderer.invoke('internal:data'),
    action: (action, arg) => ipcRenderer.invoke('internal:action', action, arg),
    navigate: (url, newTab) => ipcRenderer.send('internal:navigate', url, !!newTab),
    clearHistory: () => ipcRenderer.send('history:clear'),
    openDownload: (p) => ipcRenderer.send('download:open', p),
    showDownload: (p) => ipcRenderer.send('download:show', p),
    setSettings: (patch) => ipcRenderer.send('settings:set', patch),
    downloadControl: (id, action) => ipcRenderer.send('download:control', id, action),
    filePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
  };
  contextBridge.exposeInMainWorld('gooseInternal', internalApi);
  contextBridge.exposeInMainWorld('uraniumInternal', internalApi);
} else if (/^https?:$/.test(location.protocol)) {
  // Mouse gestures: hold right button and drag. Left=back, Right=forward,
  // Up=reload, Down=new tab, Down-Right=close tab, Up-Down=top/bottom scroll
  // via L-shaped paths. Main process suppresses the context menu after one.
  let gesture = null;
  document.addEventListener('mousedown', (e) => {
    if (e.button === 2) gesture = { x: e.clientX, y: e.clientY, dirs: [] };
  }, true);
  document.addEventListener('mousemove', (e) => {
    if (!gesture || !(e.buttons & 2)) return;
    const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y;
    if (Math.abs(dx) < 24 && Math.abs(dy) < 24) return;
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'R' : 'L') : (dy > 0 ? 'D' : 'U');
    if (gesture.dirs[gesture.dirs.length - 1] !== dir) gesture.dirs.push(dir);
    gesture.x = e.clientX; gesture.y = e.clientY;
  }, true);
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 2 || !gesture) return;
    const path = gesture.dirs.join('');
    gesture = null;
    const map = { L: 'back', R: 'forward', U: 'reload', D: 'new-tab', DR: 'close-tab', UD: 'bottom', DU: 'top' };
    if (map[path]) ipcRenderer.send('gesture', map[path]);
  }, true);
  document.addEventListener('contextmenu', (e) => {
    // If a gesture path was drawn, main also suppresses; this covers timing.
    if (gesture && gesture.dirs.length) e.preventDefault();
  }, true);
  // Detect login form submits and offer to save (main process decides/prompt).
  const findCredentials = (form) => {
    const pw = form.querySelector('input[type="password"]');
    if (!pw || !pw.value) return null;
    const inputs = [...form.querySelectorAll('input')];
    const user = inputs.find(i =>
      /email|user|login|name/i.test(i.name + i.id + i.autocomplete) &&
      ['text', 'email', 'tel', ''].includes(i.type)) ||
      inputs[inputs.indexOf(pw) - 1];
    return {
      origin: location.origin,
      username: user ? user.value : '',
      password: pw.value,
    };
  };
  document.addEventListener('submit', (e) => {
    const cred = e.target && findCredentials(e.target);
    if (cred) ipcRenderer.send('password:candidate', cred);
  }, true);
  // Also catch SPA logins: button click near a filled password field.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('button, input[type="submit"]');
    if (!btn) return;
    const form = btn.closest('form') || document;
    const cred = findCredentials(form === document ? { querySelector: (s) => document.querySelector(s), querySelectorAll: (s) => document.querySelectorAll(s) } : form);
    if (cred) ipcRenderer.send('password:candidate', cred);
  }, true);

  // Pointer lock (FPS games): report to main so gaming mode + memory
  // saver protection engage. Request unadjusted movement where the
  // page asks for it; Chromium handles raw input from there.
  // Swipe between pages: horizontal wheel (trackpad) -> back/forward.
  let swipeAt = 0;
  window.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) > 60 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 2 &&
        Date.now() - swipeAt > 800 && !document.pointerLockElement &&
        !document.fullscreenElement) {
      swipeAt = Date.now();
      ipcRenderer.send('gesture', e.deltaX > 0 ? 'swipe-forward' : 'swipe-back');
    }
  }, { passive: true });
  document.addEventListener('pointerlockchange', () => {
    ipcRenderer.send('pointer-lock', !!document.pointerLockElement);
  }, true);
  ipcRenderer.on('autofill-fields', (_e, fields) => {
    const setVal = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    let filled = 0;
    for (const [autocomplete, value] of Object.entries(fields || {})) {
      if (!value) continue;
      const el = document.querySelector('input[autocomplete="' + autocomplete + '"]') ||
        document.querySelector('input[name*="' + autocomplete.replace('cc-', '') + '" i]');
      if (el) { setVal(el, value); filled++; }
    }
    ipcRenderer.send('autofill-fields-result', filled);
  });
  ipcRenderer.on('autofill', (_e, { username, password }) => {
    const fill = () => {
      const pw = document.querySelector('input[type="password"]');
      if (!pw) return false;
      const form = pw.closest('form') || document;
      const inputs = [...form.querySelectorAll('input')];
      const user = inputs.find(i =>
        /email|user|login|name/i.test(i.name + i.id + i.autocomplete) &&
        ['text', 'email', 'tel', ''].includes(i.type));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if (user && username) setVal(user, username);
      setVal(pw, password);
      return true;
    };
    if (!fill()) {
      let tries = 0;
      const iv = setInterval(() => { if (fill() || ++tries > 10) clearInterval(iv); }, 500);
    }
  });
}
