// Uranium Browser v2 shell UI: tabs, omnibox + suggestions, bookmarks bar,
// grouped menu, side panel, banners, find, QR, status bar. SVG icons only.
const $ = (id) => document.getElementById(id);
let state = { tabs: [], activeId: null, bookmarks: [], settings: {}, downloads: [], extensions: [], recentlyClosed: [], readingList: [] };
let addressFocused = false;
let panelOpen = false;
let panelTab = 'bookmarks';
let suggestions = [];
let suggSel = -1;
let suggTimer = null;
// v3.4 perf: render() runs on every state push; rebuilding tabs/bookmarks/
// extension buttons/sidebar DOM each time was shell jank. Cache signatures
// and skip unchanged sections.
const renderCache = {};
const seenTabIds = new Set();
function sigChanged(key, sig) {
  if (renderCache[key] === sig) return false;
  renderCache[key] = sig;
  return true;
}

const activeTab = () => state.tabs.find(t => t.id === state.activeId);
const faviconFor = (url) => {
  try { return 'https://www.google.com/s2/favicons?domain=' + new URL(url).hostname + '&sz=32'; }
  catch { return ''; }
};

function layoutMode() {
  const v3 = state.v3 || {};
  if (state.settings && state.settings.verticalTabs) return 'vertical';
  if (v3.layoutMode) return v3.layoutMode;
  return 'classic';
}
function reportHeight() {
  const v3 = state.v3 || {};
  const st = state.settings || {};
  const fs = !!(state.htmlFullscreen || state.windowFullscreen);
  document.body.classList.toggle('html-fullscreen', fs);
  document.body.classList.toggle('gaming', !!state.gamingMode);
  document.body.classList.toggle('touch', st.touchMode === 'on');
  document.body.classList.toggle('rounded-frame', !!st.roundedFrame);
  document.body.classList.toggle('density-compact', st.interfaceDensity === 'compact');
  document.body.classList.toggle('density-comfortable', st.interfaceDensity === 'comfortable');
  document.body.classList.toggle('focus-highlight', !!st.focusHighlight);
  document.body.classList.toggle('panel-left', st.sidePanelPosition === 'left');
  document.body.classList.toggle('energy-saver', !!st.energySaver);
  document.body.classList.toggle('lite-mode', !!st.liteMode);
  document.body.classList.toggle('grey-hibernated', st.differentiateHibernated !== false);
  if (fs) { goose.chromeHeight({ h: 0, left: 0, right: 0 }); return; }
  const mode = layoutMode();
  const vertical = mode === 'vertical';
  document.body.classList.toggle('vertical', vertical);
  document.body.classList.toggle('layout-compact', mode === 'compact');
  document.body.classList.toggle('layout-dynamic', mode === 'dynamic');
  document.body.classList.toggle('vertical-right', vertical && v3.verticalSide === 'right');
  const railMode = v3.verticalAutoHide ||
    (v3.autoExpandTabs ? 'icons' : 'always');
  document.body.classList.toggle('auto-expand', vertical && railMode !== 'always');
  document.body.classList.toggle('rail-icons', vertical && railMode === 'icons');
  document.body.classList.toggle('rail-hidden', vertical && railMode === 'hidden');
  document.body.classList.toggle('rail-always', vertical && railMode === 'always');
  document.body.classList.toggle('reduced-motion', !!st.reducedMotion);
  document.body.classList.toggle('anim-off',
    st.animations === 'off' || !!st.reducedMotion);
  document.body.classList.toggle('anim-subtle', st.animations === 'subtle');
  document.body.classList.toggle('centred-address', !!v3.centredAddress);
  const frameless = !!v3.frameless && !v3.alwaysTopbar;
  document.body.classList.toggle('frameless', frameless);
  if (vertical) {
    const top = $('toolbar').offsetHeight +
      ($('bookmarksbar').classList.contains('hidden') ? 0 : $('bookmarksbar').offsetHeight) +
      ($('banner').classList.contains('hidden') ? 0 : $('banner').offsetHeight);
    const colW = railMode === 'always' ? 228 : railMode === 'hidden' ? 10 : 56;
    if (v3.verticalSide === 'right') goose.chromeHeight({ h: top, left: 0, right: colW });
    else goose.chromeHeight({ h: top, left: colW, right: 0 });
  } else if (frameless && !document.body.classList.contains('chrome-shown')) {
    goose.chromeHeight({ h: 6, left: 0, right: 0 });
  } else {
    goose.chromeHeight({ h: $('chrome').offsetHeight, left: 0, right: 0 });
  }
}
let overlayReserveReq = 0;
let restoreReserve = 0;
function applyReserve() {
  goose.overlayReserve(Math.max(overlayReserveReq, restoreReserve));
}
function setReserve(h) { overlayReserveReq = h; applyReserve(); }

// Static toolbar icons
function paintStaticIcons() {
  $('newtab').innerHTML = icon('plus', 18);
  $('tabsearch-btn').innerHTML = icon('chevron-down', 16);
  $('back').innerHTML = icon('arrow-left', 18);
  $('forward').innerHTML = icon('arrow-right', 18);
  $('reload').innerHTML = icon('rotate-cw', 17);
  $('home').innerHTML = icon('home', 17);
  $('reader-btn').innerHTML = icon('book-open', 16);
  $('reading-btn').innerHTML = icon('bookmark', 16);
  $('downloads-btn').innerHTML = icon('download', 18);
  $('panel-btn').innerHTML = icon('panel-right', 18);
  $('menu-btn').innerHTML = icon('more-vertical', 18);
  $('extensions-btn').innerHTML = icon('puzzle', 18);
  $('win-min').innerHTML = icon('minus', 15);
  $('win-max').innerHTML = icon('square', 13);
  $('win-close').innerHTML = icon('x', 16);
  $('restore-icon').innerHTML = icon('history', 20);
  const railPin = $('rail-pin');
  if (railPin) railPin.innerHTML = icon('pin', 16) + '<span>Pin rail</span>';
  const railWs = $('rail-workspaces');
  if (railWs) railWs.innerHTML = icon('layers', 16) + '<span>Workspaces</span>';
  const railProf = $('rail-profile');
  if (railProf) railProf.innerHTML = icon('user', 16) + '<span>Profile</span>';
  $('restore-dismiss').innerHTML = icon('x', 15);
  $('findprev').innerHTML = icon('chevron-up', 15);
  $('findnext').innerHTML = icon('chevron-down', 15);
  $('findclose').innerHTML = icon('x', 15);
  $('panel-close').innerHTML = icon('x', 16);
  document.querySelectorAll('.panel-tab').forEach(b => {
    const map = { bookmarks: ['star', 'Bookmarks'], history: ['history', 'History'], reading: ['bookmark', 'Reading list'], notes: ['note', 'Notes'], media: ['play', 'Media'] };
    const [ic, lb] = map[b.dataset.panel];
    b.innerHTML = icon(ic, 15) + '<span>' + lb + '</span>';
  });
}

function render() {
  document.body.classList.toggle('win-overlay',
    state.platform === 'win32' || state.platform === 'darwin');
  document.body.classList.toggle('custom-controls',
    !(state.platform === 'win32' || state.platform === 'darwin'));
  const profBtn = $('profile-btn');
  if (profBtn) {
    const name = state.profileName || 'Default';
    profBtn.title = 'Profile: ' + name;
    profBtn.innerHTML = name === 'Default' || name === 'Guest'
      ? icon('uranium', 17)
      : '<span class="avatar-initial"></span>';
    const init = profBtn.querySelector('.avatar-initial');
    if (init) init.textContent = name.slice(0, 1).toUpperCase();
  }
  const maxBtn = $('win-max');
  if (maxBtn) {
    maxBtn.innerHTML = icon(state.isMaximized ? 'restore-window' : 'square', 13);
    maxBtn.title = state.isMaximized ? 'Restore down' : 'Maximize';
  }
  const homeBtn = $('home');
  if (homeBtn) homeBtn.style.display = (state.settings && state.settings.homeButton === false) ? 'none' : '';
  // Theme
  const theme = state.settings.theme || 'dark';
  const light = theme === 'light' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
  document.body.classList.toggle('light', light && !state.incognito);
  document.body.classList.toggle('incognito', !!state.incognito);
  const accent = state.settings.accent;
  document.documentElement.style.setProperty('--accent',
    light && (!accent || accent.toLowerCase() === '#8ab4f8') ? '#1769c2' : (accent || '#8ab4f8'));

  // Container chip
  document.body.classList.toggle('has-container', !!state.container);
  let chip = $('container-chip');
  if (!chip) {
    chip = document.createElement('span');
    chip.id = 'container-chip';
    $('tabstrip').prepend(chip);
  }
  if (state.container) {
    chip.style.background = state.container.color;
    chip.innerHTML = icon('layers', 14);
    const cs = document.createElement('span');
    cs.textContent = state.container.name;
    chip.appendChild(cs);
    chip.title = 'Isolated container: separate cookies and storage';
  }

  // Tabs (pinned first, group chips before each group's first tab)
  const tabsSig = JSON.stringify([state.activeId, state.groups,
    state.tabs.map(t => [t.id, t.title, t.url, t.favicon, t.loading,
      t.pinned, t.audible, t.muted, t.discarded, t.groupId, t.locked])]);
  if (sigChanged('tabs', tabsSig)) {
  const tabsEl = $('tabs');
  tabsEl.innerHTML = '';
  const ordered = [...state.tabs].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  const groupsById = new Map((state.groups || []).map(g => [g.id, g]));
  const seenGroups = new Set();
  for (const t of ordered) {
    const group = t.groupId ? groupsById.get(t.groupId) : null;
    if (group && !seenGroups.has(group.id)) {
      seenGroups.add(group.id);
      const chipEl = document.createElement('button');
      chipEl.className = 'group-chip';
      chipEl.style.background = group.color;
      const count = ordered.filter(x => x.groupId === group.id).length;
      chipEl.innerHTML = icon(group.collapsed ? 'chevron-down' : 'chevron-up', 13);
      const gn = document.createElement('span'); gn.textContent = group.name;
      const gc = document.createElement('span'); gc.className = 'n'; gc.textContent = count;
      chipEl.append(gn, gc);
      chipEl.title = group.name + ' tab group — click to ' + (group.collapsed ? 'expand' : 'collapse') + ', right-click for options';
      chipEl.onclick = () => goose.groupToggle(group.id);
      chipEl.oncontextmenu = (e) => {
        e.preventDefault();
        const r = chipEl.getBoundingClientRect();
        goose.groupContext(group.id, { x: r.left, y: r.top, w: r.width, h: r.height });
      };
      tabsEl.appendChild(chipEl);
    }
    if (group && group.collapsed && t.id !== state.activeId) continue;
    const el = document.createElement('div');
    el.className = 'tab' + (t.id === state.activeId ? ' active' : '') + (t.pinned ? ' pinned' : '') +
      (t.discarded ? ' discarded' : '');
    if (!seenTabIds.has(t.id)) {
      seenTabIds.add(t.id);
      if (seenTabIds.size > 1) el.classList.add('tab-enter');
    }
    el.title = t.title + '\n' + t.url;
    if (t.loading) {
      const s = document.createElement('div'); s.className = 'spinner'; el.appendChild(s);
    } else if (t.favicon) {
      const img = document.createElement('img'); img.className = 'fav'; img.src = t.favicon;
      img.onerror = () => { img.outerHTML = '<span class="fav-fallback">' + icon('globe', 15) + '</span>'; };
      el.appendChild(img);
    } else {
      const s = document.createElement('span'); s.className = 'fav-fallback';
      s.innerHTML = icon(t.url.startsWith('uranium://') ? 'uranium' : 'globe', 15);
      el.appendChild(s);
    }
    if (group) {
      const dot = document.createElement('span');
      dot.className = 'group-dot';
      dot.style.background = group.color;
      el.appendChild(dot);
    }
    const ttl = document.createElement('span');
    ttl.className = 'ttl'; ttl.textContent = t.title || 'New Tab';
    el.appendChild(ttl);
    if (t.audible || t.muted) {
      const aud = document.createElement('button');
      aud.className = 'aud' + (t.audible && !t.muted ? ' playing' : '');
      aud.innerHTML = icon(t.muted ? 'volume-x' : 'volume', 14);
      aud.title = t.muted ? 'Unmute tab' : 'Mute tab';
      aud.onclick = (e) => { e.stopPropagation(); goose.muteTab(t.id); };
      el.appendChild(aud);
    }
    const close = document.createElement('button');
    close.className = 'close'; close.innerHTML = icon('x', 13); close.title = 'Close tab (Ctrl+W)';
    close.onclick = (e) => {
      e.stopPropagation();
      const off = state.settings.animations === 'off' ||
        state.settings.reducedMotion;
      if (off) { goose.closeTab(t.id); return; }
      el.classList.add('tab-closing');
      setTimeout(() => goose.closeTab(t.id), 130);
    };
    el.appendChild(close);
    if (t.locked) {
      const lk = document.createElement('span');
      lk.className = 'lock-ic'; lk.innerHTML = icon('lock', 12); lk.title = 'Locked tab';
      el.appendChild(lk);
    }
    el.onmouseenter = () => {
      const prev = $('tab-preview');
      const r = el.getBoundingClientRect();
      prev.innerHTML = '<div class="tp-title"></div><div class="tp-url"></div>';
      prev.querySelector('.tp-title').textContent = t.title || 'New Tab';
      prev.querySelector('.tp-url').textContent = t.url +
        (t.discarded ? ' (discarded, reloads on open)' : '') +
        (t.audible ? ' (playing audio)' : '');
      prev.style.left = Math.max(8, Math.min(innerWidth - 270, r.left)) + 'px';
      prev.style.top = (r.bottom + 6) + 'px';
      prev.classList.remove('hidden');
    };
    el.onmouseleave = () => $('tab-preview').classList.add('hidden');
    el.onclick = () => goose.activateTab(t.id);
    el.onauxclick = (e) => { if (e.button === 1) goose.closeTab(t.id); };
    el.oncontextmenu = (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      openTabDropdown(t, { x: r.left, y: r.top, w: r.width, h: r.height });
    };
    tabsEl.appendChild(el);
  }
  }

  const t = activeTab();
  $('back').disabled = !t || !t.canGoBack;
  $('forward').disabled = !t || !t.canGoForward;
  if (sigChanged('reloadIcon', !!(t && t.loading))) {
    $('reload').innerHTML = icon(t && t.loading ? 'x' : 'rotate-cw', 17);
  }
  $('reload').title = t && t.loading ? 'Stop loading' : 'Reload (Ctrl+R)';
  if (sigChanged('starIcon', !!(t && t.bookmarked))) {
    $('star').innerHTML = icon('star', 16, !!(t && t.bookmarked));
  }
  $('star').classList.toggle('on', !!(t && t.bookmarked));
  if (sigChanged('readingIcon', !!(t && t.inReadingList))) {
    $('reading-btn').innerHTML = icon('bookmark', 16, !!(t && t.inReadingList));
  }
  $('reading-btn').classList.toggle('on', !!(t && t.inReadingList));
  if (t && !addressFocused) {
    let shown = t.url.startsWith('uranium://') ? '' : t.url;
    if (state.v3 && state.v3.minimalUrl && /^https?:/.test(shown)) {
      try { shown = new URL(shown).hostname; } catch { /* keep */ }
    }
    $('address').value = shown;
  }
  const zoomBtn = $('zoom-btn');
  if (zoomBtn) {
    const z = t ? Math.round((t.zoom || 1) * 100) : 100;
    zoomBtn.textContent = z + '%';
    zoomBtn.style.display = z === 100 ? 'none' : '';
    zoomBtn.title = 'Zoom ' + z + '% — click to adjust (remembered per site)';
  }
  let omniProgress = document.getElementById('omnibox-progress');
  const showProgress = t && t.loading && state.v3 && state.v3.progressInAddress !== false;
  if (showProgress && !omniProgress) {
    omniProgress = document.createElement('div');
    omniProgress.id = 'omnibox-progress';
    $('omnibox').appendChild(omniProgress);
  } else if (!showProgress && omniProgress) omniProgress.remove();
  const url = t ? t.url : '';
  const lock = $('lock');
  const lockKind = url.startsWith('https://') ? 'https'
    : url.startsWith('http://') ? 'http' : 'internal';
  if (sigChanged('lock', lockKind + state.incognito)) {
  if (url.startsWith('https://')) { lock.innerHTML = icon('lock', 14); lock.className = 'secure'; lock.title = 'Secure connection (HTTPS)'; }
  else if (url.startsWith('http://')) { lock.innerHTML = icon('lock-open', 14); lock.className = 'insecure'; lock.title = 'Not secure (HTTP)'; }
  else { lock.innerHTML = icon('uranium', 15); lock.className = ''; lock.title = state.incognito ? 'Incognito window' : 'Uranium Browser page'; }
  }
  $('progress').classList.toggle('hidden', !(t && t.loading));
  const engines = { duckduckgo: 'DuckDuckGo', google: 'Google', bing: 'Bing', brave: 'Brave',
    startpage: 'Startpage', ecosia: 'Ecosia', yandex: 'Yandex', baidu: 'Baidu', kagi: 'Kagi',
    mojeek: 'Mojeek', yahoo: 'Yahoo', custom: state.settings.customEngineName || 'Custom' };
  $('address').placeholder = 'Search ' + (engines[state.settings.searchEngine] || 'DuckDuckGo') + ' or type a URL';

  // Privacy shield button + count
  const shield = $('shield-btn');
  const isWeb = /^https?:/.test(url);
  shield.style.display = isWeb ? 'flex' : 'none';
  shield.className = t && t.privacyOff ? 'off' : '';
  shield.innerHTML = icon(t && t.privacyOff ? 'shield' : 'shield-check', 16) +
    (t && t.blocked > 0 && !t.privacyOff ? '<span class="count">' + t.blocked + '</span>' : '');
  shield.title = t && t.privacyOff
    ? 'Privacy protections OFF for this site — click for details'
    : 'Privacy shield: ' + (t ? t.blocked : 0) + ' trackers blocked on this page';
  // (shield innerHTML set above is cheap; count changes are coalesced in main)

  // Extension toolbar buttons
  const extEl = $('ext-buttons');
  const extSig = JSON.stringify((state.extensions || [])
    .filter(x => x.hasAction && x.loadedId).map(x => x.key));
  if (sigChanged('extButtons', extSig)) {
  extEl.innerHTML = '';
  for (const e of (state.extensions || []).filter(x => x.hasAction && x.loadedId)) {
    const b = document.createElement('button');
    b.className = 'ext-btn';
    b.title = e.actionTitle || e.name;
    b.innerHTML = e.icon ? '<img src="' + e.icon + '" alt="">' : icon('puzzle', 17);
    b.onclick = () => goose.extensionPopup(e.key);
    extEl.appendChild(b);
  }
  }

  // Downloads badge
  const dlActive = (state.downloads || []).some(d => d.state === 'progressing');
  if (sigChanged('dlBadge', dlActive)) {
    $('downloads-btn').innerHTML = icon('download', 18) + (dlActive ? '<span class="badge"></span>' : '');
  }

  // Bookmarks bar
  const bar = $('bookmarksbar');
  const at = activeTab();
  const barMode = state.settings.bookmarksBarMode || (state.settings.bookmarksBar === false ? 'never' : 'always');
  const showBar = barMode === 'always' ||
    (barMode === 'newtab' && at && /(?:goose|uranium):\/\/newtab/.test(at.url || ''));
  bar.classList.toggle('hidden', !showBar);
  if (showBar && sigChanged('bookmarksBar',
      JSON.stringify(state.bookmarks.map(b => [b.url, b.title])))) {
  bar.innerHTML = '';
  for (const b of state.bookmarks) {
    const el = document.createElement('button');
    el.className = 'bm'; el.title = b.url;
    const img = document.createElement('img');
    img.src = faviconFor(b.url); img.onerror = () => img.remove();
    const s = document.createElement('span'); s.className = 'lbl'; s.textContent = b.title || b.url;
    const x = document.createElement('span'); x.className = 'x'; x.innerHTML = icon('x', 11); x.title = 'Remove bookmark';
    x.onclick = (e) => { e.stopPropagation(); goose.removeBookmark(b.url); };
    el.append(img, s, x);
    el.onclick = () => goose.go(b.url);
    el.onauxclick = (e) => { if (e.button === 1) goose.newTab(b.url); };
    bar.appendChild(el);
  }
  if (!state.bookmarks.length && showBar) {
    const hint = document.createElement('span');
    hint.className = 'bm-hint';
    hint.innerHTML = icon('star', 13) + 'Bookmarks appear here — star a page to bookmark it';
    bar.appendChild(hint);
  }
  }

  applyV3Shell();
  renderRestoreCard();
  renderBanner();
  if (panelOpen) renderPanel();
  renderToast();
  if (openDropdownKind === 'shield') refreshShieldDropdown();

  // Status bar (link hover preview)
  const sb = $('statusbar');
  if (state.statusUrl) { sb.textContent = state.statusUrl; sb.classList.remove('hidden'); }
  else sb.classList.add('hidden');

  reportHeight();
}

function renderRestoreCard() {
  const card = $('restore-card');
  const prompt = state.restorePrompt;
  if (!prompt) {
    if (!card.classList.contains('hidden')) {
      card.classList.add('hidden');
      restoreReserve = 0;
      applyReserve();
    }
    return;
  }
  $('restore-title').textContent = prompt.unclean
    ? "Uranium Browser didn't shut down correctly"
    : 'Restore last session?';
  const winTxt = prompt.windowCount > 1
    ? prompt.windowCount + ' windows, ' : '';
  $('restore-sub').textContent = prompt.unclean
    ? 'Restore the ' + winTxt + prompt.tabCount + ' tab' +
      (prompt.tabCount === 1 ? '' : 's') + ' you had open?'
    : 'You had ' + winTxt + prompt.tabCount + ' tab' +
      (prompt.tabCount === 1 ? '' : 's') + ' open last time.';
  const list = $('restore-tabs');
  list.innerHTML = '';
  for (const t of prompt.tabs) {
    const row = document.createElement('div');
    row.className = 'restore-tab';
    const img = document.createElement('img');
    img.src = t.favicon || faviconFor(t.url);
    img.onerror = () => { img.outerHTML = '<span class="restore-fav">' + icon('globe', 14) + '</span>'; };
    const grow = document.createElement('div');
    grow.className = 'grow';
    const tt = document.createElement('div'); tt.className = 't';
    tt.textContent = t.title || t.url;
    const uu = document.createElement('div'); uu.className = 'u';
    uu.textContent = t.url;
    grow.append(tt, uu);
    row.append(img, grow);
    if (t.pinned) {
      const pin = document.createElement('span');
      pin.className = 'restore-pin';
      pin.innerHTML = icon('pin', 13);
      pin.title = 'Pinned tab';
      row.appendChild(pin);
    }
    list.appendChild(row);
  }
  if (prompt.moreCount > 0) {
    const more = document.createElement('div');
    more.className = 'restore-more';
    more.textContent = 'and ' + prompt.moreCount + ' more tab' +
      (prompt.moreCount === 1 ? '' : 's');
    list.appendChild(more);
  }
  const vertical = layoutMode() === 'vertical';
  const top = vertical
    ? $('toolbar').getBoundingClientRect().bottom + 8
    : $('chrome').offsetHeight + 8;
  card.style.top = top + 'px';
  card.classList.remove('hidden');
  restoreReserve = card.offsetHeight + 24;
  applyReserve();
}

const dismissedWebStore = new Set();
function renderBanner() {
  const banner = $('banner');
  if (state.pendingPassword) {
    const p = state.pendingPassword;
    banner.innerHTML = icon('key', 18) +
      '<span class="grow">Save password for <b></b>' + (p.username ? ' (<span></span>)' : '') + '?</span>';
    banner.querySelector('b').textContent = p.origin.replace(/^https?:\/\//, '');
    if (p.username) banner.querySelector('span span').textContent = p.username;
    const save = document.createElement('button'); save.className = 'btn primary'; save.textContent = 'Save';
    save.onclick = () => goose.passwordDecision(true);
    const no = document.createElement('button'); no.className = 'btn'; no.textContent = 'Not now';
    no.onclick = () => goose.passwordDecision(false);
    banner.append(save, no);
    banner.classList.remove('hidden');
  } else if (state.pendingPermission) {
    const p = state.pendingPermission;
    const names = { media: 'use your camera/microphone', geolocation: 'know your location',
      notifications: 'send notifications', midi: 'use MIDI devices', 'clipboard-read': 'read your clipboard' };
    banner.innerHTML = icon('shield', 18) + '<span class="grow"><b></b> wants to ' +
      (names[p.permission] || ('use: ' + p.permission)) + '</span>';
    banner.querySelector('b').textContent = p.origin.replace(/^https?:\/\//, '');
    const allow = document.createElement('button'); allow.className = 'btn primary'; allow.textContent = 'Allow';
    allow.onclick = () => goose.permissionDecision(p.id, true, true);
    const block = document.createElement('button'); block.className = 'btn'; block.textContent = 'Block';
    block.onclick = () => goose.permissionDecision(p.id, false, true);
    banner.append(allow, block);
    banner.classList.remove('hidden');
  } else if (state.activeWebStore && !state.activeWebStore.installed &&
      !dismissedWebStore.has(state.activeWebStore.id)) {
    const ws = state.activeWebStore;
    banner.innerHTML = icon('puzzle', 18) +
      '<span class="grow">Add this extension to Uranium Browser? ' +
      'You will see its permissions before anything is installed. ' +
      'Some Chrome extensions partly or fully will not work here.</span>';
    const add = document.createElement('button');
    add.className = 'btn primary'; add.id = 'webstore-add';
    add.textContent = 'Add to Uranium Browser';
    add.onclick = async () => {
      add.disabled = true; add.textContent = 'Downloading...';
      try {
        const res = await goose.webStoreInstall(ws.id);
        if (res && res.ok) {
          add.textContent = 'Installed ' + res.name +
            (res.error ? ' (load error, see Extensions)' : '');
        } else if (res && res.canceled) {
          add.disabled = false; add.textContent = 'Add to Uranium Browser';
        } else {
          add.disabled = false;
          add.textContent = 'Failed: ' + ((res && res.error) || 'unknown error');
        }
      } catch (e) {
        add.disabled = false; add.textContent = 'Failed: ' + e.message;
      }
    };
    const no = document.createElement('button');
    no.className = 'btn'; no.textContent = 'Not now';
    no.onclick = () => { dismissedWebStore.add(ws.id); renderBanner(); reportHeight(); };
    banner.append(add, no);
    banner.classList.remove('hidden');
  } else if (state.liteNotice) {
    banner.innerHTML = icon('gauge', 18) +
      '<span class="grow"><b>Lite Mode is on</b> because this PC has about ' +
      (state.totalRamGB || '?') + ' GB of RAM. It reduces tab memory, ' +
      'animation and background work. Turn it off any time in ' +
      'Settings &gt; System and performance.</span>';
    const keep = document.createElement('button');
    keep.className = 'btn primary'; keep.textContent = 'Keep Lite Mode';
    keep.onclick = () => goose.setSettings({ liteAutoNotice: false });
    const off = document.createElement('button');
    off.className = 'btn'; off.textContent = 'Turn off';
    off.onclick = () => goose.setSettings({ liteMode: false });
    banner.append(keep, off);
    banner.classList.remove('hidden');
  } else if (state.settings && state.settings.extensionUpdateNotice) {
    banner.innerHTML = icon('puzzle', 18) + '<span class="grow"></span>';
    banner.querySelector('.grow').textContent =
      state.settings.extensionUpdateNotice;
    const open = document.createElement('button');
    open.className = 'btn primary'; open.textContent = 'Open Extensions';
    open.onclick = () => {
      goose.setSettings({ extensionUpdateNotice: '' });
      goose.go('uranium://extensions');
    };
    const dismiss = document.createElement('button');
    dismiss.className = 'btn'; dismiss.textContent = 'Dismiss';
    dismiss.onclick = () =>
      goose.setSettings({ extensionUpdateNotice: '' });
    banner.append(open, dismiss);
    banner.classList.remove('hidden');
  } else banner.classList.add('hidden');
}

function renderToast() {
  const dl = state.downloads && state.downloads[0];
  const toast = $('dltoast');
  if (dl && (dl.state === 'progressing' || dl.state === 'paused' || Date.now() - dl.time < 8000)) {
    const pct = dl.total > 0 ? Math.round(dl.received / dl.total * 100) : 0;
    toast.innerHTML = '';
    const label = document.createElement('div');
    label.style.display = 'flex'; label.style.alignItems = 'center'; label.style.gap = '8px';
    label.innerHTML = icon(dl.state === 'completed' ? 'check' : 'download', 15);
    const txt = document.createElement('span');
    txt.textContent = (dl.state === 'completed' ? 'Downloaded ' : dl.state === 'paused' ? 'Paused ' : 'Downloading ') +
      dl.filename + (dl.state === 'progressing' && dl.total > 0 ? ' — ' + pct + '%' : '');
    label.appendChild(txt);
    toast.appendChild(label);
    if (dl.state === 'progressing') {
      const barEl = document.createElement('div'); barEl.className = 'bar';
      const fill = document.createElement('div'); fill.className = 'fill'; fill.style.width = pct + '%';
      barEl.appendChild(fill); toast.appendChild(barEl);
    }
    toast.classList.remove('hidden');
    toast.onclick = () => { if (dl.state === 'completed') goose.openDownload(dl.path); else goose.go('uranium://downloads'); };
  } else toast.classList.add('hidden');
}

// ---------- side panel ----------
function renderPanel() {
  document.querySelectorAll('.panel-tab').forEach(b =>
    b.classList.toggle('on', b.dataset.panel === panelTab));
  const notesEl = $('panel-notes');
  const isNotes = panelTab === 'notes';
  notesEl.classList.toggle('hidden', !isNotes);
  $('panel-list').classList.toggle('hidden', isNotes);
  $('panel-search').classList.toggle('hidden', isNotes || panelTab === 'media');
  if (isNotes && document.activeElement !== notesEl) {
    notesEl.value = (state.notes && state.notes[0] && state.notes[0].text) || '';
  }
  if (!panelOpen || isNotes) return;
  const list = $('panel-list');
  if (panelTab === 'media') {
    list.innerHTML = '';
    const mediaTabs = state.tabs.filter(t => t.audible || t.muted);
    if (!mediaTabs.length) {
      const d = document.createElement('div');
      d.className = 'panel-empty';
      d.textContent = 'No tabs are playing audio right now. Tabs with sound appear here with mute and picture-in-picture controls.';
      list.appendChild(d);
      return;
    }
    for (const t of mediaTabs) {
      const el = document.createElement('div');
      el.className = 'panel-item';
      el.innerHTML = icon(t.muted ? 'volume-x' : 'volume', 17);
      const grow = document.createElement('div'); grow.className = 'grow';
      const tt = document.createElement('div'); tt.className = 't'; tt.textContent = t.title;
      const uu = document.createElement('div'); uu.className = 'u'; uu.textContent = t.url;
      grow.append(tt, uu);
      const mute = document.createElement('button');
      mute.className = 'btn'; mute.textContent = t.muted ? 'Unmute' : 'Mute';
      mute.onclick = (e) => { e.stopPropagation(); goose.muteTab(t.id); };
      const pip = document.createElement('button');
      pip.className = 'btn'; pip.textContent = 'PiP';
      pip.onclick = (e) => { e.stopPropagation(); goose.activateTab(t.id); setTimeout(() => goose.pip(), 300); };
      el.append(grow, mute, pip);
      el.onclick = () => goose.activateTab(t.id);
      list.appendChild(el);
    }
    return;
  }
  const q = ($('panel-search').value || '').toLowerCase();
  list.innerHTML = '';
  let items = [];
  if (panelTab === 'bookmarks') {
    items = state.bookmarks.map(b => ({ title: b.title, url: b.url, sub: b.folder ? b.folder + ' · ' + b.url : b.url }));
  } else if (panelTab === 'reading') {
    items = (state.readingList || []).map(r => ({ title: r.title, url: r.url, sub: r.url }));
  } else {
    // History is not in shell state; panel shows bookmarks-style recent from recently closed + hint.
    items = (state.recentlyClosed || []).map(r => ({ title: r.title, url: r.url, sub: 'Recently closed · ' + r.url }));
  }
  items = items.filter(i => (i.title + i.url).toLowerCase().includes(q));
  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'panel-empty';
    d.textContent = panelTab === 'history'
      ? 'Recently closed tabs appear here. Full history: Menu, then History.'
      : 'Nothing here yet.';
    list.appendChild(d);
    return;
  }
  for (const i of items) {
    const el = document.createElement('div');
    el.className = 'panel-item';
    const img = document.createElement('img');
    img.src = faviconFor(i.url); img.onerror = () => img.remove();
    const grow = document.createElement('div'); grow.className = 'grow';
    const t = document.createElement('div'); t.className = 't'; t.textContent = i.title || i.url;
    const u = document.createElement('div'); u.className = 'u'; u.textContent = i.sub;
    grow.append(t, u);
    el.append(img, grow);
    el.onclick = () => goose.go(i.url);
    el.onauxclick = (e) => { if (e.button === 1) goose.newTab(i.url); };
    list.appendChild(el);
  }
}
function setPanel(open, tab) {
  panelOpen = open;
  if (tab) panelTab = tab;
  $('sidepanel').classList.toggle('hidden', !open);
  goose.panel(open, 330);
  renderPanel();
}

// ---------- privacy shield + prompt (overlay dropdowns, v3.4) ----------
let promptCallback = null;
function showPrompt(title, initial, cb) {
  promptCallback = cb;
  const esc = (x) => String(x || '').replace(/[<>&"]/g, '');
  openDropdownKind = 'prompt';
  dropdownAnchorEl = $('menu-btn');
  goose.dropdownOpen({ kind: 'prompt',
    anchor: { x: innerWidth / 2 - 180, y: 70, w: 360, h: 0 },
    align: 'left', submenuSide: 'right', ...dropdownTheme(),
    width: 360, height: 190, focusInput: true,
    html: '<div class="panel"><h3>' + esc(title) + '</h3></div>' +
      '<input id="dd-prompt-input" class="dd-input" type="text" data-live ' +
      'value="' + esc(initial) + '">' +
      '<div class="panel"><div class="actions" style="justify-content:flex-end">' +
      '<button class="btn" data-act="prompt-cancel">Cancel</button>' +
      '<button class="btn" data-act="prompt-ok" data-enter ' +
      'data-input="dd-prompt-input">OK</button></div></div>' });
}

// ---------- real dropdown menus (v3.4) ----------
// All toolbar menus are true dropdowns in an overlay view above the page:
// instant open, no layout shift, keyboard navigable, submenus fly out.
// The three-dot menu matches Chrome's concise structure; everything else
// lives in submenus, the command palette, settings or shortcuts.
let openDropdownKind = null;
let dropdownAnchorEl = null;

function dropdownTheme() {
  const theme = state.settings.theme || 'dark';
  const light = theme === 'light' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
  return { light: light && !state.incognito,
    animations: state.settings.animations || 'full',
    reducedMotion: !!state.settings.reducedMotion,
    accent: (state.v3 && state.v3.customise && state.v3.customise.accent) ||
      state.settings.accent || '#8ab4f8' };
}
function anchorRect(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
function openDropdown(kind, anchorEl, model) {
  if (openDropdownKind === kind && dropdownAnchorEl === anchorEl) {
    closeDropdownShell();
    return false;
  }
  openDropdownKind = kind;
  dropdownAnchorEl = anchorEl;
  goose.dropdownOpen({ kind,
    anchor: anchorEl ? anchorRect(anchorEl) : model.anchor,
    align: 'right', submenuSide: 'left', ...dropdownTheme(), ...model });
  return true;
}
function closeDropdownShell() {
  openDropdownKind = null;
  dropdownAnchorEl = null;
  goose.dropdownClose();
}
function closeOverlays() {
  closeDropdownShell();
  $('suggestions').classList.add('hidden');
  setReserve(0);
}
function openOverlay(el, reserve) {
  // Legacy shell overlays (restore card etc.) no longer reserve page
  // space for menus; kept for prompt/palette fallbacks.
  closeOverlays();
  el.classList.remove('hidden');
  setReserve(reserve || 0);
}

const item = (act, iconName, label, kbd, extra) =>
  ({ act, icon: iconName, label, kbd: kbd || '', ...(extra || {}) });
const sub = (iconName, label, submenu, extra) =>
  ({ icon: iconName, label, submenu, submenuWidth: 300, ...(extra || {}) });
const SEP = { sep: true };

function mainMenuModel() {
  const t = activeTab();
  const zoomPct = Math.round(((t && t.zoom) || state.settings.zoom || 1) * 100) + '%';
  const barMode = state.settings.bookmarksBarMode ||
    (state.settings.bookmarksBar === false ? 'never' : 'always');
  const layout = layoutMode();
  const historySub = [];
  if (state.archivedSession || state.restorePrompt) {
    historySub.push(item('restore-session', 'history', 'Restore last session'));
  }
  for (const r of (state.recentlyClosed || []).slice(0, 6)) {
    historySub.push(item('open-url:' + r.url, 'globe',
      (r.title || r.url).slice(0, 42)));
  }
  if (historySub.length) historySub.push(SEP);
  historySub.push(item('history', 'history', 'History', 'Ctrl+H'));
  historySub.push(item('clear-data', 'trash', 'Clear browsing data...', 'Ctrl+Shift+Del'));

  const workspaceSub = (state.workspaces || []).map(w =>
    item('workspace-open:' + w.name, 'layers', w.name, w.count + ' tabs'));

  return [
    item('newtab', 'plus', 'New tab', 'Ctrl+T'),
    item('newwindow', 'external', 'New window', 'Ctrl+N'),
    item('incognito', 'eye-off', 'New incognito window', 'Ctrl+Shift+N'),
    SEP,
    sub('history', 'History', historySub),
    item('downloads', 'download', 'Downloads', 'Ctrl+J'),
    sub('star', 'Bookmarks and lists', [
      item('bookmarks', 'star', 'Bookmark manager'),
      item('reading', 'bookmark', 'Reading list'),
      item('bookmarksbar', 'list', 'Show bookmarks bar', 'Ctrl+Shift+B',
        { check: barMode !== 'never', keepOpen: true }),
      item('import', 'upload', 'Import bookmarks and settings...'),
    ]),
    sub('layers', 'Tab groups', [
      item('new-group', 'layers', 'New group for this tab'),
      item('group-by-domain', 'layers', 'Group tabs by domain'),
      item('close-duplicates', 'copy', 'Close duplicate tabs'),
      SEP,
      item('workspace-save', 'save', 'Save tabs as workspace...'),
      ...workspaceSub,
      SEP,
      sub('layers', 'New container window', [
        item('container-personal', 'layers', 'Personal'),
        item('container-work', 'layers', 'Work'),
        item('container-banking', 'layers', 'Banking'),
        item('container-shopping', 'layers', 'Shopping'),
      ]),
      item('guest', 'user', 'Guest window'),
    ]),
    SEP,
    { zoom: zoomPct },
    item('print', 'printer', 'Print...', 'Ctrl+P'),
    sub('share', 'Save and share', [
      item('savepage', 'save', 'Save page as...', 'Ctrl+S'),
      item('pdf', 'file-text', 'Save as PDF'),
      item('single-file', 'save', 'Save single-file page'),
      item('screenshot', 'camera', 'Page screenshot'),
      item('fullscreenshot', 'camera', 'Full-page screenshot'),
      SEP,
      item('share', 'share', 'Share this page'),
      item('qr', 'qr', 'QR code for this page'),
      item('install-app', 'external', 'Install site as app'),
      item('download-all', 'download', 'Download all media on page'),
    ]),
    sub('search', 'Find and edit', [
      item('find', 'search', 'Find in page', 'Ctrl+F'),
      item('find-all', 'search', 'Find in all tabs'),
      item('translate', 'languages', 'Translate page'),
      item('reader', 'book-open', 'Reader mode'),
      item('tts', 'volume', 'Read aloud'),
      item('zap', 'zap', 'Zap element on this page'),
    ]),
    SEP,
    sub('puzzle', 'Extensions', [
      item('webstore', 'puzzle', 'Get extensions from Chrome Web Store'),
      item('extensions', 'puzzle', 'Manage extensions'),
      item('darkreader', 'moon', 'Dark Reader'),
      item('adblock', 'shield', 'Block trackers/ads', '',
        { check: !!state.settings.adblock, keepOpen: true }),
    ]),
    sub('wand', 'More tools', [
      item('devtools', 'code', 'Developer tools', 'Ctrl+Shift+I'),
      item('viewsource', 'code', 'View page source'),
      item('dev', 'terminal', 'Task manager and request log'),
      item('perf', 'gauge', 'Performance test'),
      item('lite-mode', 'gauge', 'Lite Mode (low-RAM PCs)', '',
        { check: !!state.settings.liteMode }),
      item('palette', 'terminal', 'Command palette', 'Ctrl+Shift+P'),
      SEP,
      item('privacy', 'shield-check', 'Privacy dashboard'),
      item('network', 'wifi', 'Network and DNS'),
      item('vpn', 'shield', 'VPN'),
      item('passwords', 'key', 'Passwords and autofill'),
      SEP,
      item('apps', 'calendar', 'Apps (calendar, tasks, weather)'),
      item('tools', 'wand', 'Tools (mail, AI, viewers)'),
      item('scripts', 'code', 'Userscripts and userstyles'),
      item('rss', 'rss', 'RSS reader'),
      item('notes', 'note', 'Notes panel'),
      item('media', 'play', 'Media controls'),
      item('panel', 'panel-right', 'Side panel'),
      SEP,
      item('split', 'columns', 'Split view'),
      item('pip', 'pip', 'Picture-in-picture video'),
      sub('layout', 'Layout', [
        item('layout:classic', 'layout', 'Classic', '', { check: layout === 'classic' }),
        item('layout:compact', 'layout', 'Compact', '', { check: layout === 'compact' }),
        item('layout:dynamic', 'layout', 'Dynamic', '', { check: layout === 'dynamic' }),
        item('layout:vertical', 'columns', 'Vertical tabs', '',
          { check: layout === 'vertical' }),
        item('vertical', 'columns', 'Toggle vertical tabs', '',
          { check: !!state.settings.verticalTabs }),
        item('reset-layout', 'layout', 'Reset layout (show toolbars)', 'Ctrl+Shift+U'),
      ]),
      item('customize', 'palette', 'Customise everything'),
      item('profiles', 'user', 'Profiles and web apps'),
      item('flags', 'settings', 'Flags and accessibility'),
    ]),
    SEP,
    item('clear-data', 'trash', 'Delete browsing data...'),
    item('settings', 'settings', 'Settings'),
    sub('info', 'Help', [
      item('shortcuts', 'keyboard', 'Keyboard shortcuts'),
      item('perf', 'gauge', 'Performance test'),
      item('about', 'info', 'About Uranium Browser'),
    ]),
    SEP,
    item('exit', 'x', 'Exit'),
  ];
}
function buildMenu() { return mainMenuModel(); }
function openMainMenu() {
  openDropdown('menu', $('menu-btn'), { items: mainMenuModel(), width: 320 });
}

function openProfileDropdown() {
  const name = state.profileName || 'Default';
  openDropdown('profile', $('profile-btn'), { width: 320, items: [
    { header: name + ' profile' },
    item('profiles', 'user', 'Manage profiles'),
    item('guest', 'eye', 'Open guest window'),
    item('import', 'upload', 'Import Chrome data...'),
    SEP,
    item('passwords', 'key', 'Passwords and autofill'),
    item('settings', 'settings', 'Settings'),
  ] });
}

function openExtensionsDropdown() {
  const exts = state.extensions || [];
  const items = [{ header: 'Extensions' }];
  if (!exts.length) {
    items.push(item('extensions', 'puzzle', 'No extensions yet — add one'));
  }
  for (const e of exts.slice(0, 10)) {
    items.push({ act: 'ext-popup:' + e.key, icon: 'puzzle',
      img: e.icon || undefined, label: e.name,
      sub: e.loadedId ? (e.hasAction ? 'Click to open' : 'Running') : 'Not loaded',
      disabled: !e.loadedId });
  }
  items.push(SEP);
  items.push(item('extensions', 'settings', 'Manage extensions'));
  openDropdown('extensions', $('extensions-btn'), { items, width: 320 });
}

function openDownloadsDropdown() {
  const dls = state.downloads || [];
  const items = [{ header: 'Downloads' }];
  if (!dls.length) items.push({ header: 'No downloads yet' });
  for (const d of dls.slice(0, 6)) {
    const pct = d.total > 0 ? Math.round(d.received / d.total * 100) : 0;
    items.push({ act: d.state === 'completed' ? 'dl-open:' + d.path : 'downloads',
      icon: 'download', label: d.filename,
      sub: d.state === 'progressing' ? 'Downloading — ' + pct + '%'
        : d.state === 'paused' ? 'Paused' : d.state });
  }
  items.push(SEP);
  items.push(item('downloads', 'list', 'Downloads manager', 'Ctrl+J'));
  openDropdown('downloads', $('downloads-btn'), { items, width: 340 });
}

function openPanelDropdown() {
  openDropdown('panel', $('panel-btn'), { width: 280, items: [
    { header: 'Side panel' },
    item('panel:bookmarks', 'star', 'Bookmarks'),
    item('panel:history', 'history', 'History'),
    item('panel:reading', 'bookmark', 'Reading list'),
    item('panel:notes', 'note', 'Notes'),
    item('panel:media', 'play', 'Media controls'),
    SEP,
    item('panel:close', 'x', 'Close side panel'),
  ] });
}

function shieldModel() {
  const t = activeTab();
  if (!t) return null;
  let host = '', origin = '';
  try { const u = new URL(t.url); host = u.hostname; origin = u.origin; } catch { /* internal */ }
  const s = state.settings;
  const esc = (x) => String(x).replace(/[<>&"]/g, '');
  const toggle = (act, checked) =>
    '<label class="switch"><input type="checkbox" data-toggle="' + act + '"' +
    (checked ? ' checked' : '') + '><span class="track"></span></label>';
  const row = (label, hint, control) =>
    '<div class="row"><span class="grow">' + label +
    (hint ? '<span class="hint">' + hint + '</span>' : '') + '</span>' +
    control + '</div>';
  let html = '<div class="panel"><h3>' +
    icon(t.privacyOff ? 'shield' : 'shield-check', 20) + esc(host || t.url) + '</h3>' +
    '<div class="muted">' + (t.url.startsWith('https://')
      ? 'Secure connection (HTTPS).'
      : 'Not secure (HTTP). HTTPS-Only mode is ' + (s.httpsOnly ? 'on' : 'off') + '.') +
    '</div>' +
    row('Trackers and ads blocked', null,
      '<b>' + (t.blocked || 0) + '</b>') +
    (t.blockedDomains && t.blockedDomains.length
      ? '<div class="domains">' + esc(t.blockedDomains.join(', ')) + '</div>' : '') +
    row('Privacy protections for this site',
      t.privacyOff ? 'Off here: blocking and fingerprint protection paused'
        : 'On: blocking, cookie and fingerprint protection',
      toggle('shield-privacy', !t.privacyOff)) +
    row('Block JavaScript on this site', 'Reloads the page',
      toggle('shield-js', (s.jsBlockedSites || []).includes(host))) +
    row('Block images on this site', 'Data saver here; reloads the page',
      toggle('shield-images', (s.imageBlockedSites || []).includes(host))) +
    '<div class="actions">' +
    '<button class="btn" data-act="shield-forget">' + icon('trash', 14) + 'Forget this site</button>' +
    '<button class="btn" data-act="privacy">' + icon('shield', 14) + 'Privacy</button>' +
    '<button class="btn" data-act="network">' + icon('wifi', 14) + 'Network</button>' +
    (t.feedUrl ? '<button class="btn" data-act="rss">' + icon('rss', 14) + 'RSS feed</button>' : '') +
    '</div></div>';
  return { width: 360, height: 430, html, _host: host, _origin: origin };
}
let shieldHost = '';
let shieldOrigin = '';
let shieldRefreshTimer = null;
function openShieldDropdown() {
  const m = shieldModel();
  if (!m) return;
  shieldHost = m._host; shieldOrigin = m._origin;
  const { _host, _origin, ...pub } = m;
  openDropdown('shield', $('shield-btn'),
    { ...pub, align: 'left', submenuSide: 'right' });
}
function refreshShieldDropdown() {
  clearTimeout(shieldRefreshTimer);
  shieldRefreshTimer = setTimeout(() => {
    if (openDropdownKind !== 'shield') return;
    const m = shieldModel();
    if (!m) return;
    shieldHost = m._host; shieldOrigin = m._origin;
    const { _host, _origin, ...pub } = m;
    goose.dropdownOpen({ kind: 'shield', anchor: anchorRect($('shield-btn')),
      align: 'left', submenuSide: 'right', ...dropdownTheme(), ...pub });
  }, 200);
}

function openTabDropdown(t, rect) {
  const groups = state.groups || [];
  openDropdown('tab', null, {
    anchor: rect, align: 'left', submenuSide: 'right', width: 300,
    items: [
      item('newtab', 'plus', 'New tab'),
      item('tab-duplicate:' + t.id, 'copy', 'Duplicate tab'),
      SEP,
      item('tab-pin:' + t.id, 'pin', t.pinned ? 'Unpin tab' : 'Pin tab'),
      item('tab-mute:' + t.id, t.muted ? 'volume' : 'volume-x',
        t.muted ? 'Unmute tab' : 'Mute tab'),
      item('tab-split:' + t.id, 'columns', 'Open in split view'),
      sub('layers', 'Add tab to group', [
        item('tab-new-group:' + t.id, 'plus', 'New group'),
        ...groups.map(g => item('tab-group:' + t.id + ':' + g.id, 'layers',
          g.name, '', { check: t.groupId === g.id })),
        ...(t.groupId ? [item('tab-ungroup:' + t.id, 'x', 'Remove from group')] : []),
      ]),
      sub('layers', 'Open in container', ['Personal', 'Work', 'Banking', 'Shopping']
        .map(c => item('tab-container:' + t.id + ':' + c, 'layers', c))),
      item('tab-discard:' + t.id, 'moon', 'Discard tab (free memory)', '',
        { disabled: t.id === state.activeId || !!t.discarded }),
      SEP,
      item('tab-reload:' + t.id, 'rotate-cw', 'Reload tab'),
      item('tab-close:' + t.id, 'x', 'Close tab'),
      item('tab-close-others:' + t.id, 'x', 'Close other tabs'),
      item('reopen', 'history', 'Reopen closed tab', 'Ctrl+Shift+T'),
      SEP,
      item('tab-rename:' + t.id, 'note', 'Rename tab...'),
      item('tab-lock:' + t.id, 'lock',
        t.locked ? 'Unlock tab' : 'Lock tab (confirm close)'),
      item('close-duplicates', 'copy', 'Close duplicate tabs'),
      item('group-by-domain', 'layers', 'Group tabs by domain'),
    ],
  });
  dropdownAnchorEl = 'tab:' + t.id;
}

let railOpenTimer = null;
function railModeNow() {
  const v3 = state.v3 || {};
  return v3.verticalAutoHide || (v3.autoExpandTabs ? 'icons' : 'always');
}
function scheduleRailOpen() {
  if (railOpenTimer || openDropdownKind === 'rail') return;
  railOpenTimer = setTimeout(() => {
    railOpenTimer = null;
    openRailOverlay();
  }, 70);
}
function openRailOverlay() {
  if (layoutMode() !== 'vertical') return;
  const v3 = state.v3 || {};
  const right = v3.verticalSide === 'right';
  const groupsById = new Map((state.groups || []).map(g => [g.id, g]));
  const ordered = [...state.tabs]
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  const items = [{ header: 'Tabs' }];
  for (const t of ordered) {
    const g = t.groupId ? groupsById.get(t.groupId) : null;
    items.push({
      act: 'rail-tab:' + t.id,
      closeAct: 'rail-close:' + t.id,
      icon: t.url.startsWith('uranium://') ? 'uranium' : 'globe',
      img: t.favicon || undefined,
      label: t.title || 'New Tab',
      sub: (g ? g.name + ' · ' : '') +
        (t.audible ? 'Playing audio · ' : '') + t.url,
      dot: g ? g.color : undefined,
      active: t.id === state.activeId,
    });
  }
  items.push(SEP);
  items.push(item('newtab', 'plus', 'New tab', 'Ctrl+T'));
  items.push(item('rail-search', 'search', 'Search tabs'));
  items.push(item('rail-pin', 'pin',
    railModeNow() === 'always' ? 'Unpin rail (auto-hide)' : 'Pin rail open',
    'Ctrl+Alt+V'));
  items.push(item('profiles', 'user',
    'Profile: ' + (state.profileName || 'Default')));
  const toolbarH = $('toolbar').offsetHeight;
  openDropdownKind = 'rail';
  dropdownAnchorEl = $('tabstrip');
  goose.dropdownOpen({ kind: 'rail',
    anchor: { x: right ? innerWidth - 264 : 0, y: toolbarH, w: 264, h: 0 },
    align: 'left', submenuSide: right ? 'left' : 'right',
    leaveClose: true, animate: right ? 'right' : 'left',
    reducedMotion: !!state.settings.reducedMotion,
    ...dropdownTheme(), width: 252, items });
}
function toggleRailPin() {
  const next = railModeNow() === 'always' ? 'icons' : 'always';
  goose.v3send('vertical-autohide', next);
  if (next === 'always') closeDropdownShell();
}

const menuActions = {
  newtab: () => goose.newTab(),
  newwindow: () => goose.newWindow(),
  incognito: () => goose.incognitoWindow(),
  history: () => goose.go('uranium://history'),
  'restore-session': () => goose.restoreLastSession(),
  downloads: () => goose.go('uranium://downloads'),
  bookmarks: () => goose.go('uranium://bookmarks'),
  reading: () => goose.go('uranium://reading-list'),
  passwords: () => goose.go('uranium://passwords'),
  extensions: () => goose.go('uranium://extensions'),
  webstore: () => goose.go('https://chromewebstore.google.com/'),
  'lite-mode': () => goose.setSettings(
    { liteMode: !state.settings.liteMode }),
  privacy: () => goose.go('uranium://privacy'),
  network: () => goose.go('uranium://network'),
  'container-personal': () => goose.containerWindow('Personal'),
  'container-work': () => goose.containerWindow('Work'),
  'container-banking': () => goose.containerWindow('Banking'),
  'container-shopping': () => goose.containerWindow('Shopping'),
  'workspace-save': () => showPrompt('Save current tabs as workspace', 'Workspace ' + ((state.workspaces || []).length + 1),
    (name) => { if (name) goose.workspaceSave(name); }),
  rss: () => {
    const t = activeTab();
    goose.go('uranium://rss' + (t && t.feedUrl ? '?url=' + encodeURIComponent(t.feedUrl) : ''));
  },
  notes: () => setPanel(true, 'notes'),
  media: () => setPanel(true, 'media'),
  fullscreenshot: () => goose.fullScreenshot(),
  vertical: () => goose.setSettings({ verticalTabs: !state.settings.verticalTabs }),
  find: () => openFind(),
  print: () => goose.print(),
  pdf: () => goose.pdf(),
  savepage: () => goose.savePage(),
  screenshot: () => goose.screenshot(),
  qr: () => showQR(),
  translate: () => goose.translate(),
  pip: () => goose.pip(),
  reader: () => goose.reader(),
  split: () => goose.splitTab(),
  zoomin: () => goose.setZoom((state.settings.zoom || 1) + 0.1),
  zoomout: () => goose.setZoom((state.settings.zoom || 1) - 0.1),
  zoomreset: () => goose.setZoom(1),
  bookmarksbar: () => {
    const show = (state.settings.bookmarksBarMode || 'never') === 'never';
    goose.setSettings({ bookmarksBarMode: show ? 'always' : 'never',
      bookmarksBar: show });
  },
  adblock: () => goose.setSettings({ adblock: !state.settings.adblock }),
  panel: () => setPanel(!panelOpen),
  'reset-layout': () => { document.body.classList.add('chrome-shown'); goose.resetLayout(); },
  viewsource: () => goose.viewSource(),
  devtools: () => goose.devtools(),
  shortcuts: () => goose.go('uranium://shortcuts'),
  settings: () => goose.go('uranium://settings'),
  palette: () => openPalette(),
  apps: () => goose.go('uranium://apps'),
  tools: () => goose.go('uranium://tools'),
  scripts: () => goose.go('uranium://scripts'),
  dev: () => goose.go('uranium://dev'),
  profiles: () => goose.go('uranium://profiles'),
  customize: () => goose.go('uranium://customize'),
  vpn: () => goose.go('uranium://vpn'),
  darkreader: () => goose.go('uranium://darkreader'),
  flags: () => goose.go('uranium://flags'),
  zap: () => goose.v3send('zap'),
  tts: () => goose.v3send('tts'),
  share: () => goose.v3send('share'),
  'single-file': () => goose.v3send('single-file'),
  'download-all': () => goose.v3send('download-all-media'),
  'install-app': () => goose.v3send('install-webapp'),
  guest: () => goose.v3send('guest-window'),
  import: () => goose.go('uranium://import'),
  'clear-data': () => goose.go('uranium://privacy'),
  perf: () => goose.go('uranium://perf'),
  about: () => goose.go('uranium://settings#about'),
  exit: () => goose.quitApp(),
  reopen: () => goose.reopenTab(),
  'new-group': () => { if (state.activeId) goose.tabAction(state.activeId, 'new-group'); },
  'group-by-domain': () => goose.v3send('group-by-domain'),
  'close-duplicates': () => goose.v3send('close-duplicates'),
  'find-all': () => showPrompt('Find in all tabs', '',
    (q) => { if (q) goose.v3send('find-all-tabs', q); }),
  zoomfullscreen: () => goose.v3send('window-fullscreen'),
};

function handleDropdownAction({ kind, act, value }) {
  if (!act) return;
  if (act === '__live') {
    if (kind === 'palette') renderPaletteDropdown(value);
    else if (kind === 'tabsearch') renderTabSearchDropdown(value);
    return;
  }
  if (act === '__key') {
    if (kind === 'palette') paletteKey(value);
    return;
  }
  if (act.startsWith('rail-tab:')) {
    goose.activateTab(Number(act.slice(9)));
    return;
  }
  if (act.startsWith('rail-close:')) {
    goose.closeTab(Number(act.slice(11)));
    setTimeout(() => { if (openDropdownKind === 'rail') openRailOverlay(); }, 250);
    return;
  }
  if (act === 'rail-pin') { toggleRailPin(); return; }
  if (act === 'rail-search') {
    openDropdownKind = 'tabsearch';
    dropdownAnchorEl = $('tabsearch-btn');
    renderTabSearchDropdown('');
    return;
  }
  if (act.startsWith('open-url:')) { goose.newTab(act.slice(9)); return; }
  if (act.startsWith('workspace-open:')) {
    goose.workspaceOpen(act.slice('workspace-open:'.length)); return;
  }
  if (act.startsWith('layout:')) {
    const mode = act.slice(7);
    goose.v3send('layout-mode', mode);
    goose.setSettings({ verticalTabs: mode === 'vertical' });
    return;
  }
  if (act.startsWith('ext-popup:')) { goose.extensionPopup(act.slice(10)); return; }
  if (act.startsWith('dl-open:')) { goose.openDownload(act.slice(8)); return; }
  if (act.startsWith('panel:')) {
    const p = act.slice(6);
    if (p === 'close') setPanel(false); else setPanel(true, p);
    return;
  }
  if (act.startsWith('sugg:')) {
    const s = suggestions[Number(act.slice(5))];
    if (s) pickSuggestion(s);
    return;
  }
  if (act.startsWith('palette:')) {
    const it = paletteItems[Number(act.slice(8))];
    if (it) it.fn();
    return;
  }
  if (act.startsWith('tabsearch:')) {
    const parts = act.split(':');
    if (parts[1] === 'tab') goose.activateTab(Number(parts[2]));
    else goose.newTab(decodeURIComponent(parts.slice(2).join(':')));
    return;
  }
  if (act === 'prompt-ok') {
    const cb = promptCallback; promptCallback = null;
    if (cb) cb(String(value || '').trim());
    return;
  }
  if (act === 'prompt-cancel') { promptCallback = null; return; }
  if (act === 'qr-close') return;
  if (act === 'shield-privacy') { goose.privacySiteOff(shieldHost, !value); return; }
  if (act === 'shield-js' || act === 'shield-images') {
    const key = act === 'shield-js' ? 'jsBlockedSites' : 'imageBlockedSites';
    const list = new Set(state.settings[key] || []);
    if (value) list.add(shieldHost); else list.delete(shieldHost);
    goose.setSettings({ [key]: [...list] });
    goose.reload();
    return;
  }
  if (act === 'shield-forget') { goose.forgetSite(shieldOrigin); return; }
  const tabMatch = act.match(/^tab-([a-z-]+):(\d+)(?::(.+))?$/);
  if (tabMatch) {
    const [, what, idStr, arg] = tabMatch;
    const id = Number(idStr);
    const t = state.tabs.find(x => x.id === id);
    if (what === 'duplicate') goose.duplicateTab(id);
    else if (what === 'pin') goose.pinTab(id);
    else if (what === 'mute') goose.muteTab(id);
    else if (what === 'split') goose.splitTab(id);
    else if (what === 'close') goose.closeTab(id);
    else if (what === 'reload') { goose.activateTab(id); goose.reload(); }
    else if (what === 'rename') {
      showPrompt('Rename tab', t ? t.title : '', (name) => {
        if (name) { goose.activateTab(id); goose.v3send('rename-tab', name); }
      });
    }
    else if (what === 'new-group') goose.tabAction(id, 'new-group');
    else if (what === 'group') goose.tabAction(id, 'group-assign', arg);
    else if (what === 'ungroup') goose.tabAction(id, 'group-remove');
    else if (what === 'container') goose.tabAction(id, 'container', arg);
    else if (what === 'discard') goose.tabAction(id, 'discard');
    else if (what === 'close-others') goose.tabAction(id, 'close-others');
    else if (what === 'lock') goose.tabAction(id, 'lock');
    return;
  }
  if (menuActions[act]) {
    menuActions[act]();
    // Keep-open toggles: refresh checkmarks in place.
    if ((act === 'adblock' || act === 'bookmarksbar') &&
        openDropdownKind === 'menu') {
      setTimeout(() => {
        if (openDropdownKind === 'menu') {
          goose.dropdownOpen({ kind: 'menu', anchor: anchorRect($('menu-btn')),
            align: 'right', submenuSide: 'left', ...dropdownTheme(),
            items: mainMenuModel(), width: 320 });
        }
      }, 250);
    }
    if (act.startsWith('zoom') && openDropdownKind === 'menu') {
      setTimeout(() => {
        if (openDropdownKind === 'menu') {
          goose.dropdownOpen({ kind: 'menu', anchor: anchorRect($('menu-btn')),
            align: 'right', submenuSide: 'left', ...dropdownTheme(),
            items: mainMenuModel(), width: 320 });
        }
      }, 200);
    }
  }
}
if (goose.onDropdownAction) goose.onDropdownAction(handleDropdownAction);
if (goose.onDropdownClosed) goose.onDropdownClosed((kind) => {
  if (openDropdownKind === kind) {
    openDropdownKind = null;
    dropdownAnchorEl = null;
  }
});

let qrLibPromise = null;
function loadQrLib() {
  if (window.qrcode) return Promise.resolve();
  if (!qrLibPromise) {
    const load = (src) => new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src; el.onload = resolve; el.onerror = reject;
      document.head.appendChild(el);
    });
    qrLibPromise = load('vendor/qrcode.js')
      .then(() => load('vendor/qrcode_UTF8.js'));
  }
  return qrLibPromise;
}
async function showQR() {
  const t = activeTab();
  if (!t || !/^https?:/.test(t.url)) return;
  try {
    await loadQrLib();
    if (window.qrcode && qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs['UTF-8']) {
      qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
    }
    const qr = qrcode(0, 'M');
    qr.addData(t.url);
    qr.make();
    const canvas = $('qr-canvas');
    const ctx2d = canvas.getContext('2d');
    const count = qr.getModuleCount();
    const cell = Math.floor(204 / count);
    const size = cell * count;
    canvas.width = size + 16; canvas.height = size + 16;
    ctx2d.fillStyle = '#ffffff'; ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    ctx2d.fillStyle = '#202124';
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) ctx2d.fillRect(8 + c * cell, 8 + r * cell, cell, cell);
    }
    const esc = (x) => String(x).replace(/[<>&"]/g, '');
    openDropdownKind = 'qr';
    dropdownAnchorEl = $('menu-btn');
    goose.dropdownOpen({ kind: 'qr', anchor: anchorRect($('menu-btn')),
      align: 'right', submenuSide: 'left', ...dropdownTheme(),
      width: 300, height: 360,
      html: '<div class="panel" style="text-align:center"><h3 ' +
        'style="justify-content:center">Share this page</h3>' +
        '<img src="' + canvas.toDataURL() + '" width="220" height="220" ' +
        'style="border-radius:8px;margin:8px 0">' +
        '<div class="muted" style="word-break:break-all">' + esc(t.url) +
        '</div><div class="actions" style="justify-content:center">' +
        '<button class="btn" data-act="qr-close">Close</button></div></div>' });
  } catch (e) { console.error('qr', e); }
}

// ---------- suggestions (overlay dropdown, no page shift) ----------
function renderSuggestions() {
  if (!suggestions.length) {
    if (openDropdownKind === 'suggestions') closeDropdownShell();
    return;
  }
  const omni = $('omnibox').getBoundingClientRect();
  openDropdownKind = 'suggestions';
  dropdownAnchorEl = $('omnibox');
  goose.dropdownOpen({ kind: 'suggestions',
    anchor: { x: omni.left, y: omni.top, w: omni.width, h: omni.height },
    align: 'left', submenuSide: 'right', focus: false,
    ...dropdownTheme(), width: Math.round(omni.width), sel: suggSel,
    items: suggestions.map((s, i) => ({
      act: 'sugg:' + i,
      icon: s.type === 'bookmark' ? 'star'
        : s.type === 'history' ? 'history' : 'search',
      label: s.title, sub: s.type === 'search' ? '' : s.url,
    })) });
}
function pickSuggestion(s) {
  suggestions = []; suggSel = -1;
  closeDropdownShell();
  goose.go(s.url);
  $('address').blur();
}

// ---------- tab search (overlay dropdown) ----------
function renderTabSearchDropdown(qRaw) {
  const q = (qRaw || '').toLowerCase();
  const esc = (x) => String(x || '').replace(/[<>&"]/g, '');
  const items = [{ header: 'Open tabs' }];
  for (const t of state.tabs) {
    if ((t.title + t.url).toLowerCase().includes(q)) {
      items.push({ act: 'tabsearch:tab:' + t.id, icon: 'globe',
        label: t.title || 'New Tab', sub: t.url });
    }
  }
  const closed = (state.recentlyClosed || [])
    .filter(r => (r.title + r.url).toLowerCase().includes(q));
  if (closed.length) {
    items.push({ header: 'Recently closed' });
    for (const r of closed) {
      items.push({ act: 'tabsearch:closed:' + encodeURIComponent(r.url),
        icon: 'history', label: r.title || r.url, sub: r.url });
    }
  }
  goose.dropdownOpen({ kind: 'tabsearch',
    anchor: anchorRect($('tabsearch-btn')), align: 'left',
    submenuSide: 'right', ...dropdownTheme(), width: 380,
    focusInput: true, headerHtml:
      '<input class="dd-input" type="text" data-live ' +
      'placeholder="Search tabs" value="' + esc(qRaw || '') + '">',
    items });
}
function renderTabSearch() { renderTabSearchDropdown(''); }

// ---------- wiring ----------
goose.onState((s) => { state = s; render(); });
goose.onShortcut((k) => {
  if (k === 'show-chrome') {
    document.body.classList.add('chrome-shown');
    reportHeight();
  }
  else if (k === 'hide-chrome') {
    document.body.classList.remove('chrome-shown');
    reportHeight();
  }
  else if (k === 'rail-toggle') {
    if (layoutMode() === 'vertical') {
      if (openDropdownKind === 'rail') toggleRailPin();
      else if (railModeNow() === 'always') toggleRailPin();
      else openRailOverlay();
    }
  }
  else if (k === 'rail-reveal') openRailOverlay();
  else if (k === 'l') focusAddress();
  else if (k === 'f') openFind();
  else if (k === 'clear-data') goose.go('uranium://privacy');
  else if (k === 'palette') openPalette();
  else if (k === 'qr') showQR();
  else if (k.startsWith('rename-tab:')) {
    const id = Number(k.slice('rename-tab:'.length));
    const t = state.tabs.find(x => x.id === id);
    showPrompt('Rename tab', t ? t.title : '', (name) => {
      if (name) { goose.activateTab(id); goose.v3send('rename-tab', name); }
    });
  }
  else if (k.startsWith('rename-group:')) {
    const gid = k.slice('rename-group:'.length);
    const g = (state.groups || []).find(x => x.id === gid);
    showPrompt('Rename tab group', g ? g.name : '', (name) => { if (name) goose.groupRename(gid, name); });
  }
});
goose.onFindResult((r) => { $('findcount').textContent = r.total ? r.active + '/' + r.total : '0/0'; });

function focusAddress() { $('address').focus(); $('address').select(); }
function openFind() { $('findbar').classList.remove('hidden'); $('findinput').focus(); $('findinput').select(); }
function closeFind() { $('findbar').classList.add('hidden'); goose.findStop(); }

$('newtab').onclick = () => goose.newTab();
$('back').onclick = () => goose.back();
$('forward').onclick = () => goose.forward();
$('reload').onclick = () => { const t = activeTab(); if (t && t.loading) goose.stop(); else goose.reload(); };
$('home').onclick = () => goose.home();
$('star').onclick = () => goose.toggleBookmark();
$('reading-btn').onclick = () => goose.toggleReading();
$('reader-btn').onclick = () => goose.reader();
$('downloads-btn').onclick = (e) => { e.stopPropagation(); openDownloadsDropdown(); };
$('panel-btn').onclick = (e) => { e.stopPropagation(); openPanelDropdown(); };
$('panel-close').onclick = () => setPanel(false);
document.querySelectorAll('.panel-tab').forEach(b => {
  b.onclick = () => { panelTab = b.dataset.panel; renderPanel(); };
});
$('panel-search').addEventListener('input', renderPanel);
let notesTimer = null;
$('panel-notes').addEventListener('input', (e) => {
  clearTimeout(notesTimer);
  const text = e.target.value;
  notesTimer = setTimeout(() => goose.setNotes(text), 400);
});
$('shield-btn').onclick = (e) => { e.stopPropagation(); openShieldDropdown(); };
// Prompt is an overlay dropdown now (showPrompt); legacy DOM unused.

const addr = $('address');
addr.addEventListener('focus', () => { addressFocused = true; addr.select(); });
addr.addEventListener('blur', () => {
  addressFocused = false;
  setTimeout(() => { suggestions = []; renderSuggestions(); render(); }, 120);
});
addr.addEventListener('input', () => {
  clearTimeout(suggTimer);
  const q = addr.value.trim();
  if (!q) { suggestions = []; renderSuggestions(); return; }
  suggTimer = setTimeout(async () => {
    if (!addressFocused) return;
    suggestions = await goose.suggest(q).catch(() => []);
    suggSel = -1;
    renderSuggestions();
  }, 140);
});
addr.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && suggestions.length) {
    e.preventDefault(); suggSel = Math.min(suggestions.length - 1, suggSel + 1); renderSuggestions();
  } else if (e.key === 'ArrowUp' && suggestions.length) {
    e.preventDefault(); suggSel = Math.max(-1, suggSel - 1); renderSuggestions();
  } else if (e.key === 'Enter') {
    if (suggSel >= 0 && suggestions[suggSel]) pickSuggestion(suggestions[suggSel]);
    else { goose.go(addr.value); suggestions = []; renderSuggestions(); addr.blur(); }
  } else if (e.key === 'Escape') { suggestions = []; renderSuggestions(); addr.blur(); render(); }
});

$('menu-btn').onclick = (e) => { e.stopPropagation(); openMainMenu(); };
$('rail-pin').onclick = (e) => { e.stopPropagation(); toggleRailPin(); };
$('rail-profile').onclick = (e) => { e.stopPropagation(); openProfileDropdown(); };
$('rail-workspaces').onclick = (e) => {
  e.stopPropagation();
  const items = [{ header: 'Workspaces' },
    item('workspace-save', 'save', 'Save tabs as workspace...'),
    ...(state.workspaces || []).map(w =>
      item('workspace-open:' + w.name, 'layers', w.name, w.count + ' tabs'))];
  openDropdown('workspaces', $('rail-workspaces'), { items, width: 300,
    align: (state.v3 && state.v3.verticalSide === 'right') ? 'right' : 'left',
    submenuSide: 'right' });
};
$('tabstrip').addEventListener('mouseenter', () => {
  if (layoutMode() === 'vertical' && railModeNow() !== 'always' &&
      openDropdownKind !== 'rail') scheduleRailOpen();
});
$('tabstrip').addEventListener('mouseleave', () => {
  clearTimeout(railOpenTimer);
  railOpenTimer = null;
});
$('tabsearch-btn').onclick = (e) => {
  e.stopPropagation();
  if (openDropdownKind === 'tabsearch') closeDropdownShell();
  else { openDropdownKind = 'tabsearch'; dropdownAnchorEl = $('tabsearch-btn'); renderTabSearchDropdown(''); }
};
$('extensions-btn').onclick = (e) => { e.stopPropagation(); openExtensionsDropdown(); };
$('profile-btn').onclick = (e) => { e.stopPropagation(); openProfileDropdown(); };
$('win-min').onclick = () => goose.winMinimize();
$('win-max').onclick = () => goose.winMaximizeToggle();
$('win-close').onclick = () => goose.winClose();
$('restore-yes').onclick = () => goose.restoreDecision(true);
$('restore-no').onclick = () => goose.restoreDecision(false);
$('restore-dismiss').onclick = () => goose.restoreDecision(false);
document.addEventListener('click', (e) => {
  // Any shell click outside a dropdown anchor closes the dropdown.
  if (openDropdownKind && openDropdownKind !== 'suggestions' &&
      dropdownAnchorEl && dropdownAnchorEl.contains &&
      !dropdownAnchorEl.contains(e.target)) {
    closeDropdownShell();
  }
});

$('findinput').addEventListener('input', (e) => goose.findStart(e.target.value));
$('findinput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') goose.findNext(e.target.value, !e.shiftKey);
  else if (e.key === 'Escape') closeFind();
});
$('findnext').onclick = () => goose.findNext($('findinput').value, true);
$('findprev').onclick = () => goose.findNext($('findinput').value, false);
$('findclose').onclick = closeFind;

document.addEventListener('keydown', (e) => {
  if (e.key === 'F11') return; // handled in main for page focus; shell: ignore
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) {
    if (e.key === 'Escape') {
      closeOverlays();
      document.body.classList.add('chrome-shown');
      reportHeight();
    }
    return;
  }
  if (e.shiftKey && e.key.toLowerCase() === 'u') {
    e.preventDefault();
    document.body.classList.add('chrome-shown');
    goose.resetLayout();
    return;
  }
  const k = e.key.toLowerCase();
  if (e.shiftKey && k === 'p') { e.preventDefault(); openPalette(); return; }
  if (e.shiftKey && k === 'b') { e.preventDefault(); menuActions.bookmarksbar(); return; }
  if (e.altKey && k === 'v') {
    e.preventDefault();
    if (layoutMode() === 'vertical') {
      if (openDropdownKind === 'rail' || railModeNow() === 'always') toggleRailPin();
      else openRailOverlay();
    }
    return;
  }
  if (!e.shiftKey && k === 'h') { e.preventDefault(); goose.go('uranium://history'); return; }
  if (!e.shiftKey && k === 'j') { e.preventDefault(); goose.go('uranium://downloads'); return; }
  const actions = {
    t: () => (e.shiftKey ? goose.reopenTab() : goose.newTab()),
    w: () => { if (state.activeId) goose.closeTab(state.activeId); },
    n: () => (e.shiftKey ? goose.incognitoWindow() : goose.newWindow()),
    l: focusAddress,
    r: () => goose.reload(),
    f: openFind,
    d: () => goose.toggleBookmark(),
    p: () => goose.print(),
    s: () => goose.savePage(),
  };
  if (actions[k]) { e.preventDefault(); actions[k](); }
  else if (/^[1-9]$/.test(k)) {
    e.preventDefault();
    const ids = state.tabs.map(t => t.id);
    goose.activateTab(k === '9' ? ids[ids.length - 1] : ids[Number(k) - 1]);
  } else if (k === 'tab') {
    e.preventDefault();
    const ids = state.tabs.map(t => t.id);
    const i = ids.indexOf(state.activeId);
    goose.activateTab(ids[(i + (e.shiftKey ? -1 : 1) + ids.length) % ids.length]);
  }
});

window.addEventListener('resize', reportHeight);
paintStaticIcons();
reportHeight();


// ---------- v3 shell features ----------
const THEME_PRESETS = ['midnight', 'ocean', 'forest', 'sunset', 'grape', 'rose', 'mono', 'paper'];
let sidebarRailOpen = false;
let paletteItems = [];
let paletteSel = 0;

// Contrast guard: no theme/customise combination may paint light text on
// a light shell (or dark on dark). If the chosen surfaces clash with the
// text colour, flip the foreground set to the readable side.
function parseColour(c) {
  if (!c) return null;
  c = String(c).trim();
  let m = c.match(/^#([0-9a-f]{6})$/i);
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
  m = c.match(/^#([0-9a-f]{3})$/i);
  if (m) return m[1].split('').map(ch => parseInt(ch + ch, 16));
  m = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}
function luminance(rgb) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
}
function contrastRatio(a, b) {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
function applyContrastGuard(cust) {
  const rootStyle = document.body.style; // body-level vars win over body.light definitions
  const cs = getComputedStyle(document.body);
  const surfaces = [cust.toolbar, cust.tabbar, cust.omnibox, cust.background]
    .map(parseColour).filter(Boolean);
  const surface = surfaces[0] ||
    parseColour(cs.getPropertyValue('--bg3')) || [53, 54, 58];
  const text = parseColour(cust.text) ||
    parseColour(cs.getPropertyValue('--fg')) || [232, 234, 237];
  const worst = Math.min(...[surface, ...surfaces].map(sfc => contrastRatio(text, sfc)));
  const lightSurface = luminance(surface) > 0.35;
  if (worst < 4.5) {
    if (lightSurface) {
      rootStyle.setProperty('--fg', '#202124');
      rootStyle.setProperty('--fg2', '#3c4043');
      rootStyle.setProperty('--fg3', '#5f6368');
      rootStyle.setProperty('--border', '#c9ccd1');
      rootStyle.setProperty('--tab-hover', 'rgba(60,64,67,.09)');
      rootStyle.setProperty('--btn-hover', 'rgba(60,64,67,.10)');
      rootStyle.setProperty('--hairline', 'rgba(60,64,67,.18)');
      rootStyle.setProperty('--cust-text', '#202124');
    } else {
      rootStyle.setProperty('--fg', '#e8eaed');
      rootStyle.setProperty('--fg2', '#bdc1c6');
      rootStyle.setProperty('--fg3', '#9aa0a6');
      rootStyle.setProperty('--border', '#5f6368');
      rootStyle.setProperty('--tab-hover', 'rgba(232,234,237,.09)');
      rootStyle.setProperty('--btn-hover', 'rgba(232,234,237,.10)');
      rootStyle.setProperty('--hairline', 'rgba(232,234,237,.16)');
      rootStyle.setProperty('--cust-text', '#e8eaed');
    }
  } else {
    for (const v of ['--fg', '--fg2', '--fg3', '--border', '--tab-hover',
        '--btn-hover', '--hairline']) rootStyle.removeProperty(v);
    if (!cust.text) rootStyle.removeProperty('--cust-text');
  }
  const accent = parseColour(cust.accent || state.settings.accent || '#8ab4f8');
  if (accent) {
    rootStyle.setProperty('--on-accent',
      contrastRatio(accent, [32, 33, 36]) >= contrastRatio(accent, [255, 255, 255])
        ? '#202124' : '#ffffff');
  }
}
function applyV3Shell() {
  const v3 = state.v3 || {};
  const at0 = activeTab();
  const v3Sig = JSON.stringify([v3, state.settings.theme,
    state.settings.accent, !!(at0 && /^https?:/.test(at0.url || '')),
    state.sidebar && state.sidebar.url, sidebarRailOpen]);
  if (!sigChanged('v3shell', v3Sig)) return;
  for (const name of THEME_PRESETS) {
    document.body.classList.toggle('theme-' + name, v3.themePreset === name && name !== 'midnight');
  }
  const cust = v3.customise || {};
  const rootStyle = document.documentElement.style;
  const setVar = (name, value) => { if (value) rootStyle.setProperty(name, value); };
  setVar('--accent', cust.accent);
  setVar('--cust-toolbar', cust.toolbar);
  setVar('--cust-tabbar', cust.tabbar);
  setVar('--cust-omnibox', cust.omnibox);
  setVar('--cust-bg', cust.background);
  setVar('--cust-text', cust.text);
  if (cust.tabWidth) setVar('--cust-tab-width', cust.tabWidth + 'px');
  if (cust.iconSize) setVar('--cust-icon-size', cust.iconSize + 'px');
  if (cust.fontSizeUI) setVar('--cust-font-size', cust.fontSizeUI + 'px');
  if (cust.fontFamily) document.body.style.fontFamily = cust.fontFamily;
  applyContrastGuard(cust);
  document.body.classList.toggle('tab-square', cust.tabShape === 'square');
  document.body.classList.toggle('density-compact', cust.density === 'compact');
  let style = document.getElementById('goose-custom-ui-css');
  if (v3.customUiCss) {
    if (!style) {
      style = document.createElement('style');
      style.id = 'goose-custom-ui-css';
      document.head.appendChild(style);
    }
    if (style.textContent !== v3.customUiCss) style.textContent = v3.customUiCss;
  } else if (style) style.remove();
  const tb = v3.toolbarButtons || {};
  const map = { reader: 'reader-btn', reading: 'reading-btn', star: 'star',
    downloads: 'downloads-btn', panel: 'panel-btn', shield: 'shield-btn' };
  const at = activeTab();
  const isWeb = !!(at && /^https?:/.test(at.url || ''));
  for (const [key, id] of Object.entries(map)) {
    const el = $(id);
    if (el && key !== 'shield') {
      el.style.display = (tb[key] === false ||
        ((key === 'reader' || key === 'reading') && !isWeb)) ? 'none' : '';
    }
  }
  if (tb.shield === false) $('shield-btn').style.display = 'none';
  renderSidebarRail();
}

function renderSidebarRail() {
  const rail = $('sidebar-rail');
  const railSig = JSON.stringify([sidebarRailOpen,
    (state.v3 && state.v3.sidebarPanels) || [],
    state.sidebar && state.sidebar.url]);
  if (!sigChanged('sidebarRail', railSig)) {
    rail.classList.toggle('hidden', !sidebarRailOpen);
    return;
  }
  const panels = (state.v3 && state.v3.sidebarPanels) || [];
  rail.classList.toggle('hidden', !sidebarRailOpen);
  rail.innerHTML = '';
  for (const panel of panels) {
    const b = document.createElement('button');
    b.title = panel.name + ' — ' + panel.url;
    if (state.sidebar && state.sidebar.url === panel.url) b.className = 'on';
    const img = document.createElement('img');
    img.src = faviconFor(panel.url);
    img.onerror = () => { b.innerHTML = icon('globe', 18); };
    b.appendChild(img);
    b.onclick = () => {
      if (state.sidebar && state.sidebar.url === panel.url) goose.v3sidebarClose();
      else goose.v3sidebar(panel);
    };
    rail.appendChild(b);
  }
  const add = document.createElement('button');
  add.title = 'Manage sidebar panels';
  add.innerHTML = icon('plus', 18);
  add.onclick = () => goose.go('uranium://customize');
  rail.appendChild(add);
  const close = document.createElement('button');
  close.title = 'Close sidebar';
  close.innerHTML = icon('x', 18);
  close.onclick = () => { sidebarRailOpen = false; goose.v3sidebarClose(); renderSidebarRail(); };
  rail.appendChild(close);
}

// Command palette: commands + tabs + bookmarks + recently closed.
const COMMANDS = [
  ['New tab', 'plus', () => goose.newTab()],
  ['New window', 'external', () => goose.newWindow()],
  ['Incognito window', 'eye-off', () => goose.incognitoWindow()],
  ['Guest window', 'user', () => goose.v3send('guest-window')],
  ['Command palette', 'terminal', () => openPalette()],
  ['History', 'history', () => goose.go('uranium://history')],
  ['Downloads', 'download', () => goose.go('uranium://downloads')],
  ['Bookmarks manager', 'star', () => goose.go('uranium://bookmarks')],
  ['Extensions', 'puzzle', () => goose.go('uranium://extensions')],
  ['Privacy dashboard', 'shield-check', () => goose.go('uranium://privacy')],
  ['Network and DNS', 'wifi', () => goose.go('uranium://network')],
  ['Apps: calendar, tasks, weather, focus', 'calendar', () => goose.go('uranium://apps')],
  ['Tools: mail, AI, viewers, recorder', 'wand', () => goose.go('uranium://tools')],
  ['Userscripts and userstyles', 'code', () => goose.go('uranium://scripts')],
  ['Developer tools panel', 'terminal', () => goose.go('uranium://dev')],
  ['Profiles', 'user', () => goose.go('uranium://profiles')],
  ['Customise everything', 'palette', () => goose.go('uranium://customize')],
  ['VPN', 'shield', () => goose.go('uranium://vpn')],
  ['Dark Reader', 'moon', () => goose.go('uranium://darkreader')],
  ['History settings', 'history', () => goose.go('uranium://settings#history')],
  ['Flags and accessibility', 'settings', () => goose.go('uranium://flags')],
  ['Settings', 'settings', () => goose.go('uranium://settings')],
  ['Zap element on this page', 'zap', () => goose.v3send('zap')],
  ['Read aloud', 'volume', () => goose.v3send('tts')],
  ['Stop reading aloud', 'volume-x', () => goose.v3send('tts-stop')],
  ['Save single-file page', 'save', () => goose.v3send('single-file')],
  ['Download all media on page', 'download', () => goose.v3send('download-all-media')],
  ['Install site as app', 'external', () => goose.v3send('install-webapp')],
  ['Group tabs by domain', 'layers', () => goose.v3send('group-by-domain')],
  ['Close duplicate tabs', 'copy', () => goose.v3send('close-duplicates')],
  ['Share this page', 'share', () => goose.v3send('share')],
  ['Reader mode', 'book-open', () => goose.reader()],
  ['Split view', 'columns', () => goose.splitTab()],
  ['Screenshot', 'camera', () => goose.screenshot()],
  ['Full-page screenshot', 'camera', () => goose.fullScreenshot()],
  ['Print', 'printer', () => goose.print()],
  ['Save as PDF', 'file-text', () => goose.pdf()],
  ['Find in all tabs', 'search', () => showPrompt('Find in all tabs', '',
    (q) => { if (q) goose.v3send('find-all-tabs', q); })],
];
function fuzzyScore(q, text) {
  q = q.toLowerCase(); text = text.toLowerCase();
  if (!q) return 1;
  if (text.includes(q)) return 100 - text.indexOf(q);
  let score = 0, ti = 0;
  for (const ch of q) {
    const found = text.indexOf(ch, ti);
    if (found === -1) return -1;
    score += 10 - Math.min(9, found - ti);
    ti = found + 1;
  }
  return score;
}
let paletteQuery = '';
function openPalette() {
  paletteSel = 0;
  paletteQuery = '';
  openDropdownKind = 'palette';
  dropdownAnchorEl = $('menu-btn');
  renderPaletteDropdown('');
}
function closePalette() { closeDropdownShell(); }
function paletteKey(key) {
  if (key === 'ArrowDown') {
    paletteSel = Math.min(paletteItems.length - 1, paletteSel + 1);
    renderPaletteDropdown(paletteQuery);
  } else if (key === 'ArrowUp') {
    paletteSel = Math.max(0, paletteSel - 1);
    renderPaletteDropdown(paletteQuery);
  } else if (key === 'Enter') {
    const it = paletteItems[paletteSel];
    if (it) { closeDropdownShell(); it.fn(); }
  }
}
function renderPaletteDropdown(q) {
  paletteQuery = q || '';
  const items = [];
  for (const [label, ic, fn] of COMMANDS) {
    const score = fuzzyScore(paletteQuery, label);
    if (score >= 0) items.push({ label, ic, kind: 'command', score, fn });
  }
  for (const t of state.tabs) {
    const score = fuzzyScore(paletteQuery, t.title + ' ' + t.url);
    if (score >= 0) items.push({ label: t.title, sub: t.url, ic: 'globe',
      kind: 'tab', score: score - 5, fn: () => goose.activateTab(t.id) });
  }
  for (const b of state.bookmarks || []) {
    const score = fuzzyScore(paletteQuery, b.title + ' ' + b.url);
    if (score >= 0) items.push({ label: b.title, sub: b.url, ic: 'star',
      kind: 'bookmark', score: score - 10, fn: () => goose.go(b.url) });
  }
  for (const r of state.recentlyClosed || []) {
    const score = fuzzyScore(paletteQuery, r.title + ' ' + r.url);
    if (score >= 0) items.push({ label: r.title, sub: r.url, ic: 'history',
      kind: 'closed', score: score - 15, fn: () => goose.newTab(r.url) });
  }
  paletteItems = items.sort((a, b) => b.score - a.score).slice(0, 14);
  paletteSel = Math.min(paletteSel, Math.max(0, paletteItems.length - 1));
  const esc = (x) => String(x || '').replace(/[<>&"]/g, '');
  goose.dropdownOpen({ kind: 'palette',
    anchor: { x: Math.round(innerWidth / 2 - 300), y: 60, w: 600, h: 0 },
    align: 'left', submenuSide: 'right', ...dropdownTheme(),
    width: 600, focusInput: true, sel: paletteSel,
    headerHtml: '<input class="dd-input" type="text" data-live ' +
      'placeholder="Type a command, tab, bookmark or history item" value="' +
      esc(paletteQuery) + '">',
    items: paletteItems.length
      ? paletteItems.map((it, i) => ({ act: 'palette:' + i, icon: it.ic,
          label: it.label, sub: it.sub || it.kind }))
      : [{ header: 'No matches' }] });
}
function renderPalette(q) { renderPaletteDropdown(q); }
$('sidebar-btn').innerHTML = icon('panel-right', 18);
$('sidebar-btn').onclick = () => {
  sidebarRailOpen = !sidebarRailOpen;
  if (!sidebarRailOpen) goose.v3sidebarClose();
  renderSidebarRail();
};
if (goose.onFindAll) goose.onFindAll((hits) => {
  if (!hits.length) { alert('No matches in open tabs.'); return; }
  const lines = hits.map(h => h.title + ': ' + h.count + ' match(es)');
  alert('Find in all tabs\n\n' + lines.join('\n'));
});

// Layout interactions: frameless reveal, auto-expand hover, zoom popup.
document.addEventListener('mousemove', (e) => {
  const v3 = state.v3 || {};
  if (v3.frameless && !v3.alwaysTopbar) {
    const shown = e.clientY < 90;
    if (shown !== document.body.classList.contains('chrome-shown')) {
      document.body.classList.toggle('chrome-shown', shown);
      reportHeight();
    }
  }
  if (layoutMode() === 'vertical' &&
      (v3.verticalAutoHide || 'icons') !== 'always' &&
      openDropdownKind !== 'rail') {
    const right = v3.verticalSide === 'right';
    const edge = (v3.verticalAutoHide === 'hidden') ? 10 : 56;
    const near = right ? e.clientX > innerWidth - edge : e.clientX < edge;
    if (near) scheduleRailOpen();
  }
});
$('zoom-btn').onclick = (e) => {
  e.stopPropagation();
  const t = activeTab();
  const z = Math.round(((t && t.zoom) || 1) * 100);
  openDropdown('zoom', $('zoom-btn'), { width: 300, items: [
    { zoom: z + '%' },
    item('zoomreset', 'rotate-ccw', 'Reset zoom', 'Ctrl+0'),
    item('zoomfullscreen', 'maximize', 'Full screen', 'F11'),
  ] });
};
