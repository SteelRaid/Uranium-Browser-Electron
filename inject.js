// Uranium Browser v3 page-injection builder. Main process calls
// buildInjectScript(v3, url) on dom-ready; returns a JS string executed in
// the page main world. Everything is guarded so re-injection is harmless.
'use strict';

function matchPattern(pattern, url) {
  if (!pattern || pattern === '*') return true;
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try { return new RegExp('^' + esc + '$', 'i').test(url); } catch { return false; }
}

function buildInjectScript(v3, url) {
  const styles = (v3.userstyles || []).filter(s => s.enabled !== false && matchPattern(s.match, url));
  const scripts = (v3.userscripts || []).filter(s => s.enabled !== false && matchPattern(s.match, url));
  let host = '';
  try { host = new URL(url).hostname; } catch { /* ignore */ }
  const zap = (v3.zapRules || {})[host] || [];
  const cfg = {
    consent: v3.consentAuto !== false,
    vim: !!v3.vimMode,
    video: v3.videoEnhancer !== false,
    hud: !!v3.perfHud,
    a11y: v3.a11y || {},
    forcedDark: (v3.forcedDarkSites || []).includes(host),
    textOnly: !!v3.textOnlyMode,
    darkMode: (() => { const d = v3.darkMode || {};
      let on = !!d.enabled || (d.sites || []).includes(host);
      if (d.schedule) { const h = new Date().getHours();
        on = d.startHour <= d.endHour ? (h >= d.startHour && h < d.endHour)
          : (h >= d.startHour || h < d.endHour); }
      return on ? d : null; })(),
    // Cosmetic CSS only when real uBlock is OFF; with uBO on, applying
    // thousands of selectors ourselves too is pure overhead (double blocking).
    cosmetic: (v3.builtin && v3.builtin.ublock === false)
      ? (v3.cosmeticSelectors || []).slice(0, 4000) : [],
    writing: !v3.builtin || v3.builtin.writing !== false,
  };
  const css = styles.map(s => s.css).join('\n') +
    (cfg.cosmetic.length ? '\n' + cfg.cosmetic.join(',') + '{display:none !important}' : '') +
    (zap.length ? '\n' + zap.map(sel => sel + '{display:none !important}').join('\n') : '');
  const userJs = scripts.map(s =>
    'try{(function(){' + s.code + '\n})()}catch(e){console.error("userscript",e)}').join('\n');

  return `(() => {
  const CFG = ${JSON.stringify(cfg)};
  const CSS = ${JSON.stringify(css)};
  if (CSS && !document.getElementById('goose-user-css')) {
    const st = document.createElement('style'); st.id = 'goose-user-css';
    st.textContent = CSS; (document.head || document.documentElement).appendChild(st);
  }
  ${userJs}
  if (window.__gooseV3) { if (window.__gooseV3.refresh) window.__gooseV3.refresh(); return; }
  const G = window.__gooseV3 = { consentClicked: 0 };

  // ---- cookie consent auto-reject ----
  const REJECT = ['reject all','reject','decline','only necessary','necessary only',
    'essential only','refuse','deny','disagree','continue without accepting','no thanks'];
  const BANNERS = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],' +
    '[id*="gdpr" i],[class*="gdpr" i],[aria-label*="cookie" i]';
  function consentSweep() {
    if (!CFG.consent) return;
    document.querySelectorAll(BANNERS).forEach(box => {
      const btns = box.querySelectorAll('button,a,[role="button"],input[type="button"]');
      for (const b of btns) {
        const txt = (b.innerText || b.value || '').trim().toLowerCase();
        if (REJECT.some(r => txt === r || txt.startsWith(r + ' ') || txt.endsWith(' ' + r))) {
          b.click(); G.consentClicked++;
          document.title = document.title; // marker for tests via __gooseV3
          return;
        }
      }
    });
  }

  // ---- element zapper ----
  function cssPath(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let sel = node.tagName.toLowerCase();
      if (node.className && typeof node.className === 'string') {
        const cls = node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2);
        if (cls.length) sel += '.' + cls.map(c => CSS.escape(c)).join('.');
      }
      const parent = node.parentElement;
      if (parent) {
        const sibs = [...parent.children].filter(c => c.tagName === node.tagName);
        if (sibs.length > 1) sel += ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')';
      }
      parts.unshift(sel);
      if (node.id) { parts[0] = '#' + CSS.escape(node.id); break; }
      node = parent;
    }
    return parts.join(' > ');
  }
  G.startZapper = () => {
    const bar = document.createElement('div');
    bar.textContent = 'Zapper: click an element to hide it on this site. Esc cancels.';
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#8ab4f8;color:#111;' +
      'font:14px sans-serif;padding:8px;text-align:center';
    document.body.appendChild(bar);
    let last = null;
    const over = (e) => {
      if (last) last.style.outline = '';
      last = e.target; if (last !== bar) last.style.outline = '2px solid #f28b82';
    };
    const cleanup = () => {
      document.removeEventListener('mouseover', over, true);
      document.removeEventListener('click', click, true);
      document.removeEventListener('keydown', key, true);
      if (last) last.style.outline = '';
      bar.remove();
    };
    const click = (e) => {
      e.preventDefault(); e.stopPropagation();
      const sel = cssPath(e.target);
      e.target.style.display = 'none';
      window.__gooseZapResult = sel;
      if (window.__gooseReportZap) window.__gooseReportZap(sel);
      cleanup();
    };
    const key = (e) => { if (e.key === 'Escape') cleanup(); };
    document.addEventListener('mouseover', over, true);
    document.addEventListener('click', click, true);
    document.addEventListener('keydown', key, true);
  };

  // ---- vim mode ----
  if (CFG.vim) {
    let pendingG = false, hints = null;
    const typing = () => {
      const a = document.activeElement;
      return a && (/INPUT|TEXTAREA|SELECT/.test(a.tagName) || a.isContentEditable);
    };
    const showHints = () => {
      clearHints();
      const links = [...document.querySelectorAll('a[href],button')]
        .filter(el => { const r = el.getBoundingClientRect();
          return r.width > 0 && r.bottom > 0 && r.top < innerHeight; }).slice(0, 60);
      hints = document.createElement('div');
      const chars = 'asdfghjklqwertyuiopzxcvbnm';
      links.forEach((el, i) => {
        const r = el.getBoundingClientRect();
        const tag = document.createElement('span');
        tag.textContent = chars[i % chars.length] + (i >= chars.length ? Math.floor(i / chars.length) : '');
        tag.dataset.idx = i;
        tag.style.cssText = 'position:fixed;z-index:2147483647;background:#fdd663;color:#111;' +
          'font:bold 12px monospace;padding:1px 4px;border-radius:3px;left:' + r.left + 'px;top:' + r.top + 'px';
        hints.appendChild(tag);
      });
      hints._links = links; hints._buf = '';
      document.body.appendChild(hints);
    };
    const clearHints = () => { if (hints) { hints.remove(); hints = null; } };
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (hints) {
        e.preventDefault();
        if (e.key === 'Escape') { clearHints(); return; }
        hints._buf += e.key.toLowerCase();
        const chars = 'asdfghjklqwertyuiopzxcvbnm';
        const matches = [...hints.children].filter(t => t.textContent.startsWith(hints._buf));
        if (matches.length === 1 && matches[0].textContent === hints._buf) {
          const el = hints._links[Number(matches[0].dataset.idx)];
          clearHints(); el.click();
        } else if (!matches.length) clearHints();
        return;
      }
      if (typing()) return;
      const step = 60;
      if (e.key === 'j') scrollBy(0, step);
      else if (e.key === 'k') scrollBy(0, -step);
      else if (e.key === 'h') scrollBy(-step, 0);
      else if (e.key === 'l') scrollBy(step, 0);
      else if (e.key === 'd') scrollBy(0, innerHeight / 2);
      else if (e.key === 'u') scrollBy(0, -innerHeight / 2);
      else if (e.key === 'G') scrollTo(0, document.body.scrollHeight);
      else if (e.key === 'g') {
        if (pendingG) { scrollTo(0, 0); pendingG = false; }
        else { pendingG = true; setTimeout(() => pendingG = false, 600); }
      }
      else if (e.key === 'f') { e.preventDefault(); showHints(); }
      else return;
      if (e.key !== 'g') pendingG = false;
    }, true);
  }

  // ---- accessibility / display filters ----
  function applyA11y() {
    const a = CFG.a11y || {};
    const filters = [];
    if (a.colorBlind && a.colorBlind !== 'none') filters.push('url(#goose-cb-' + a.colorBlind + ')');
    if (a.nightFilter) filters.push('sepia(' + (a.nightFilter / 200) + ') brightness(' + (1 - a.nightFilter / 400) + ')');
    if (a.highContrast) filters.push('contrast(1.4)');
    if (CFG.forcedDark) filters.push('invert(1) hue-rotate(180deg)');
    const dm = CFG.darkMode;
    if (dm) {
      if (dm.mode === 'filter') filters.push('invert(1) hue-rotate(180deg)');
      filters.push('brightness(' + ((dm.brightness || 100) / 100) + ')');
      filters.push('contrast(' + ((dm.contrast || 100) / 100) + ')');
      if (dm.sepia) filters.push('sepia(' + (dm.sepia / 100) + ')');
    }
    document.documentElement.style.filter = filters.join(' ');
    if (a.colorBlind && a.colorBlind !== 'none' && !document.getElementById('goose-cb-svg')) {
      const mats = {
        protanopia: '0.567 0.433 0 0 0  0.558 0.442 0 0 0  0 0.242 0.758 0 0  0 0 0 1 0',
        deuteranopia: '0.625 0.375 0 0 0  0.7 0.3 0 0 0  0 0.3 0.7 0 0  0 0 0 1 0',
        tritanopia: '0.95 0.05 0 0 0  0 0.433 0.567 0 0  0 0.475 0.525 0 0  0 0 0 1 0',
        grayscale: '0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0 0 0 1 0',
      };
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = 'goose-cb-svg';
      svg.setAttribute('style', 'position:absolute;width:0;height:0');
      svg.innerHTML = Object.entries(mats).map(([k, m]) =>
        '<filter id="goose-cb-' + k + '"><feColorMatrix type="matrix" values="' + m + '"/></filter>').join('');
      document.body.appendChild(svg);
    }
    let css = '';
    if (a.dyslexia) css += '*{font-family:"Comic Sans MS","OpenDyslexic",Verdana,sans-serif !important;' +
      'letter-spacing:.08em !important;word-spacing:.15em !important;line-height:1.7 !important}';
    if (a.lineHeight) css += 'p,li,div{line-height:' + a.lineHeight + ' !important}';
    if (CFG.textOnly) css += 'img,video,canvas,svg,iframe{display:none !important}';
    if (CFG.forcedDark) css += 'img,video{filter:invert(1) hue-rotate(180deg)}';
    if (dm && dm.mode !== 'filter') {
      css += 'html{background:#111418 !important}body{background:#111418 !important;color:#e8eaed !important}' +
        'div,section,article,header,footer,main,nav,aside,table,tr,td,th,ul,ol,li,p,span,h1,h2,h3,h4,h5,h6' +
        '{background-color:transparent !important;color:#e8eaed !important;border-color:#3c4043 !important}' +
        'a{color:#8ab4f8 !important}input,textarea,select{background:#20242a !important;color:#e8eaed !important}';
      if (dm.mode === 'filter') css += 'img,video{filter:invert(1) hue-rotate(180deg)}';
    }
    if (dm && dm.mode === 'filter') css += 'img,video{filter:invert(1) hue-rotate(180deg)}';
    if (css) {
      let st = document.getElementById('goose-a11y-css');
      if (!st) { st = document.createElement('style'); st.id = 'goose-a11y-css'; document.head.appendChild(st); }
      st.textContent = css;
    }
  }

  // ---- writing suggestions (basic rules) ----
  G.writingCheck = (text) => {
    const out = [];
    if (/\\s{2,}/.test(text)) out.push('Double space found');
    if (/(^|[.!?]\\s+)[a-z]/.test(text)) out.push('Capitalise the start of a sentence');
    if (/\\b(\\w+)\\s+\\1\\b/i.test(text)) out.push('Repeated word found');
    if (/\\bi\\b/.test(text)) out.push('Capitalise "I"');
    if (!/[.!?]$/.test(text.trim()) && text.trim().length > 20) out.push('Missing end punctuation');
    return out;
  };
  if (CFG.writing) document.addEventListener('input', (e) => {
    const el = e.target;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text'))) {
      const tips = G.writingCheck(el.value || '');
      el.title = tips.length ? 'Writing: ' + tips.join('; ') : '';
    }
  }, true);

  // ---- video enhancer ----
  function enhanceVideos() {
    if (!CFG.video) return;
    document.querySelectorAll('video').forEach(v => {
      if (v.__gooseEnhanced) return;
      v.__gooseEnhanced = true;
      const bar = document.createElement('div');
      bar.className = 'goose-video-bar';
      bar.style.cssText = 'display:flex;gap:6px;align-items:center;background:#202124;color:#e8eaed;' +
        'font:12px sans-serif;padding:5px 8px;border-radius:6px;margin:4px 0;flex-wrap:wrap';
      const mk = (label, fn, title) => {
        const b = document.createElement('button');
        b.textContent = label; b.title = title || label;
        b.style.cssText = 'background:#3c4043;color:#e8eaed;border:0;border-radius:4px;padding:3px 8px;cursor:pointer';
        b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); fn(b); };
        bar.appendChild(b); return b;
      };
      const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3];
      mk('Speed 1x', (b) => {
        const i = speeds.indexOf(v.playbackRate);
        v.playbackRate = speeds[(i + 1) % speeds.length];
        b.textContent = 'Speed ' + v.playbackRate + 'x';
      }, 'Cycle playback speed');
      mk('-10s', () => { v.currentTime = Math.max(0, v.currentTime - 10); });
      mk('+10s', () => { v.currentTime += 10; });
      mk('Loop', (b) => { v.loop = !v.loop; b.style.background = v.loop ? '#8ab4f8' : '#3c4043'; });
      mk('PiP', () => { if (document.pictureInPictureElement) document.exitPictureInPicture();
        else v.requestPictureInPicture && v.requestPictureInPicture().catch(() => {}); });
      mk('Frame', () => {
        const c = document.createElement('canvas');
        c.width = v.videoWidth; c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0);
        const a = document.createElement('a');
        a.href = c.toDataURL('image/png'); a.download = 'frame.png'; a.click();
      }, 'Save current frame as PNG');
      mk('Boost', (b) => {
        try {
          if (!v.__gooseGain) {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const src = ctx.createMediaElementSource(v);
            const gain = ctx.createGain(); gain.gain.value = 1;
            src.connect(gain); gain.connect(ctx.destination);
            v.__gooseGain = gain;
          }
          const g = v.__gooseGain;
          g.gain.value = g.gain.value >= 3 ? 1 : g.gain.value + 0.5;
          b.textContent = 'Boost ' + g.gain.value.toFixed(1) + 'x';
        } catch (e) { b.textContent = 'Boost n/a'; }
      }, 'Audio boost beyond 100%');
      mk('Dim', () => {
        let dim = document.getElementById('goose-dim');
        if (dim) { dim.remove(); return; }
        dim = document.createElement('div'); dim.id = 'goose-dim';
        dim.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:2147483646;pointer-events:none';
        document.body.appendChild(dim);
        v.style.position = 'relative'; v.style.zIndex = '2147483647';
        bar.style.position = 'relative'; bar.style.zIndex = '2147483647';
      }, 'Theatre dim mode');
      if (v.parentNode) v.parentNode.insertBefore(bar, v.nextSibling);
    });
  }
  G.mediaList = () => [...document.querySelectorAll('video,audio')].map(m => ({
    tag: m.tagName.toLowerCase(), src: m.currentSrc || m.src || '',
    duration: m.duration || 0, paused: m.paused,
  })).concat([...document.querySelectorAll('a[href]')]
    .filter(a => /\\.(mp4|webm|mp3|ogg|wav|m4a)(\\?|$)/i.test(a.href))
    .map(a => ({ tag: 'link', src: a.href, duration: 0, paused: true })));

  // ---- read aloud ----
  G.tts = (text, opts) => {
    opts = opts || {};
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (opts.rate) u.rate = opts.rate;
    if (opts.pitch) u.pitch = opts.pitch;
    if (opts.voice) {
      const v = speechSynthesis.getVoices().find(x => x.name === opts.voice);
      if (v) u.voice = v;
    }
    speechSynthesis.speak(u);
    return speechSynthesis.getVoices().map(v => v.name);
  };
  G.ttsStop = () => speechSynthesis.cancel();

  // ---- JSON / Markdown / XML viewers ----
  function viewerShell(title) {
    document.body.innerHTML = '';
    document.body.style.cssText = 'background:#202124;color:#e8eaed;font:14px/1.6 system-ui,sans-serif;margin:0;padding:24px';
    const h = document.createElement('h2'); h.textContent = title;
    h.style.cssText = 'font-weight:500;margin:0 0 16px';
    document.body.appendChild(h);
    const box = document.createElement('div'); document.body.appendChild(box);
    return box;
  }
  function jsonTree(val, depth) {
    if (val === null || typeof val !== 'object') {
      const s = document.createElement('span');
      s.textContent = JSON.stringify(val);
      s.style.color = typeof val === 'string' ? '#81c995' : typeof val === 'number' ? '#fdd663' : '#f28b82';
      return s;
    }
    const det = document.createElement('details');
    det.open = depth < 2;
    const sum = document.createElement('summary');
    const isArr = Array.isArray(val);
    sum.textContent = (isArr ? 'Array(' + val.length + ')' : 'Object(' + Object.keys(val).length + ')');
    sum.style.cursor = 'pointer'; sum.style.color = '#8ab4f8';
    det.appendChild(sum);
    const inner = document.createElement('div');
    inner.style.cssText = 'margin-left:18px;border-left:1px solid #3c4043;padding-left:10px';
    for (const [k, v] of Object.entries(val)) {
      const row = document.createElement('div');
      const key = document.createElement('span');
      key.textContent = k + ': '; key.style.color = '#c58af9';
      row.append(key, jsonTree(v, depth + 1));
      inner.appendChild(row);
    }
    det.appendChild(inner);
    return det;
  }
  function tryViewers() {
    const ct = document.contentType || '';
    const raw = document.body ? document.body.innerText : '';
    if (!raw || raw.length > 3000000) return;
    if (/json/.test(ct) || (/^\\s*[{[]/.test(raw) && /\\.json(\\?|$)/.test(location.href))) {
      try {
        const data = JSON.parse(raw);
        const box = viewerShell('JSON viewer — ' + location.href);
        box.appendChild(jsonTree(data, 0));
        G.viewer = 'json';
        return;
      } catch { /* not json */ }
    }
    if (/\\.md(\\?|$)/i.test(location.href) || /markdown/.test(ct)) {
      const box = viewerShell('Markdown — ' + location.href);
      const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      let html = escHtml(raw)
        .replace(/^###### (.*)$/gm, '<h6>$1</h6>').replace(/^##### (.*)$/gm, '<h5>$1</h5>')
        .replace(/^#### (.*)$/gm, '<h4>$1</h4>').replace(/^### (.*)$/gm, '<h3>$1</h3>')
        .replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h1>$1</h1>')
        .replace(/\\*\\*([^*]+)\\*\\*/g, '<b>$1</b>').replace(/\\*([^*]+)\\*/g, '<i>$1</i>')
        .replace(/\\x60([^\\x60]+)\\x60/g, '<code>$1</code>')
        .replace(/\\[([^\\]]+)\\]\\((https?:[^)]+)\\)/g, '<a href="$2" style="color:#8ab4f8">$1</a>')
        .replace(/^[-*] (.*)$/gm, '<li>$1</li>').replace(/^> (.*)$/gm, '<blockquote>$1</blockquote>')
        .replace(/^---+$/gm, '<hr>').replace(/\\n\\n/g, '<br><br>');
      box.innerHTML = html;
      G.viewer = 'markdown';
      return;
    }
    if (/xml/.test(ct) && !/html/.test(ct)) {
      const box = viewerShell('XML viewer — ' + location.href);
      const pre = document.createElement('pre');
      pre.style.whiteSpace = 'pre-wrap';
      pre.textContent = raw.replace(/></g, '>\\n<');
      box.appendChild(pre);
      G.viewer = 'xml';
    }
  }

  // ---- performance HUD ----
  if (CFG.hud) {
    const hud = document.createElement('div');
    hud.id = 'goose-hud';
    hud.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;background:rgba(0,0,0,.75);' +
      'color:#81c995;font:12px monospace;padding:6px 9px;border-radius:6px;pointer-events:none';
    document.body.appendChild(hud);
    let frames = 0, last = performance.now();
    const tick = (now) => {
      frames++;
      if (now - last >= 1000) {
        const nav = performance.getEntriesByType('navigation')[0];
        hud.textContent = frames + ' fps | load ' +
          (nav ? Math.round(nav.loadEventEnd) + 'ms' : '?') + ' | resources ' +
          performance.getEntriesByType('resource').length;
        frames = 0; last = now;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  G.refresh = () => { consentSweep(); enhanceVideos(); applyA11y(); };
  const start = () => {
    tryViewers();
    // Idle-time cosmetic work: consent sweeps and video-bar injection
    // must not compete with first paint / video decode / game frames.
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
    idle(() => { consentSweep(); enhanceVideos(); });
    setTimeout(() => idle(consentSweep), 2500);
    applyA11y();
    if (CFG.video) {
      // Throttled observer: SPA video pages mutate constantly; running
      // querySelectorAll('video') per mutation was a frame tax.
      let queued = false;
      const obs = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        setTimeout(() => { queued = false; enhanceVideos(); }, 1200);
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => obs.disconnect(), 60000);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})()`;
}

module.exports = { buildInjectScript, matchPattern };
