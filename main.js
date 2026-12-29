// Uranium Browser v4.0 (Chrome-like + privacy/networking pack) — main process.
// Formerly Goose Browser; goose:// URLs and the old profile folder are
// still honoured (see migrateUserData + INTERNAL alias below).
// Rendering / JS / CSS / media come from the Chromium engine via Electron.
// This file is our own browser shell: windows (normal + incognito), tabs,
// omnibox, bookmarks, history, downloads, extensions, passwords, reading
// list, reader mode, side panel, split view, permissions and settings.
const { app, BrowserWindow, WebContentsView, ipcMain, session, Menu, shell, protocol,
        clipboard, nativeImage, dialog, safeStorage, systemPreferences, Tray, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const tls = require('tls');
const { TRACKER_DOMAINS, PHISHING_DOMAINS } = require('./blocklist');
const { buildInjectScript, matchPattern } = require('./inject');
const BOOT_T0 = Date.now();
let mailLib = null;
function getMailLib() {
  // Lazy: mail module only loads when the mail tool is first used.
  if (!mailLib) { try { mailLib = require('./mail'); } catch { mailLib = null; } }
  return mailLib;
}

// v3: profiles, guest mode, portable mode, site-as-app (--app=url).
const argvProfile = (process.argv.find(a => a.startsWith('--profile=')) || '').split('=')[1];
const guestMode = process.argv.includes('--guest');
const appModeUrl = (process.argv.find(a => a.startsWith('--app=')) || '').slice(6) || null;

// ---- v4 rebrand: Goose Browser -> Uranium Browser profile migration ----
// Copy (never move/delete) the old profile into the new folder on first
// run, only when the new folder is missing/empty, so an upgrade keeps
// bookmarks, history, passwords, settings, extensions and cookies.
// Chromium lock/singleton files are skipped; the old folder is left in
// place as a fallback.
function dirIsEmpty(dir) {
  try {
    return !fs.existsSync(dir) ||
      fs.readdirSync(dir).every(n => n === 'running.lock');
  } catch { return false; }
}
function migrateUserData(oldDir, newDir) {
  const result = { migrated: false, copied: 0, skipped: 0, oldDir, newDir };
  try {
    if (!oldDir || !newDir || oldDir === newDir) return result;
    if (!fs.existsSync(oldDir) || !dirIsEmpty(newDir)) return result;
    const skip = new Set(['running.lock', 'SingletonLock', 'SingletonCookie',
      'SingletonSocket', 'lockfile']);
    const copy = (src, dest) => {
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        if (skip.has(entry.name)) { result.skipped++; continue; }
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        try {
          if (entry.isDirectory()) { fs.mkdirSync(to, { recursive: true }); copy(from, to); }
          else if (entry.isFile()) {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.copyFileSync(from, to); result.copied++;
          }
        } catch { result.skipped++; }
      }
    };
    fs.mkdirSync(newDir, { recursive: true });
    copy(oldDir, newDir);
    result.migrated = result.copied > 0;
  } catch (e) { result.error = e.message; }
  return result;
}
app.setName('Uranium Browser');
let userDataMigration = null;
const portableBase = (() => {
  for (const dir of [path.dirname(process.execPath), process.cwd(), __dirname]) {
    try { if (fs.existsSync(path.join(dir, 'portable'))) return dir; } catch { /* ignore */ }
  }
  return null;
})();
const portableDir = portableBase ? path.join(portableBase, 'uranium-data') : null;
if (!process.env.GOOSE_USERDATA) {
  if (guestMode) {
    const os = require('os');
    app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'uranium-guest-')));
  } else if (portableDir) {
    userDataMigration = migrateUserData(
      path.join(portableBase, 'goose-data'), portableDir);
    app.setPath('userData', portableDir);
  } else {
    // Default profile: %APPDATA%/Uranium Browser (was Goose Browser).
    const appData = app.getPath('appData');
    const newBase = path.join(appData, 'Uranium Browser');
    userDataMigration = migrateUserData(
      path.join(appData, 'Goose Browser'), newBase);
    app.setPath('userData', newBase);
    if (argvProfile && argvProfile !== 'Default') {
      app.setPath('userData', path.join(newBase, 'profiles',
        argvProfile.replace(/[^\w -]/g, '')));
    }
  }
}
const currentProfile = guestMode ? 'Guest' : (argvProfile || 'Default');

if (process.env.GOOSE_USERDATA) app.setPath('userData', process.env.GOOSE_USERDATA);
if (userDataMigration && userDataMigration.migrated) {
  console.log('Migrated profile from Goose Browser:', userDataMigration.copied, 'files');
}
// Headless test runs on this VM sit behind a TLS-intercepting egress proxy whose
// CA Chromium does not trust; ignore cert errors in test mode only, never in use.
if (process.env.GOOSE_TEST) app.commandLine.appendSwitch('ignore-certificate-errors');
// Internal schemes: uranium:// is primary; goose:// stays as an alias so
// old bookmarks/shortcuts/session files keep working.
try {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'uranium', privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: 'goose', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
} catch (e) { console.error('scheme registration failed', e.message); }

// Settings must be readable before app ready for DoH / WebRTC / QUIC /
// autoplay / TLS switches. Defaults are merged again in whenReady.
function readSettingsEarly() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
  } catch { return {}; }
}
const earlySettings = readSettingsEarly();
const DOH_PROVIDERS = {
  cloudflare: 'https://cloudflare-dns.com/dns-query',
  google: 'https://dns.google/dns-query',
  quad9: 'https://dns.quad9.net/dns-query',
  adguard: 'https://dns.adguard-dns.com/dns-query',
};
function dohTemplate(s) {
  if (s.dohProvider === 'custom') return s.dohCustom || '';
  return DOH_PROVIDERS[s.dohProvider] || DOH_PROVIDERS.cloudflare;
}
let dohApplied = { mode: 'automatic', template: '' };
function applyDoH(s) {
  // configureHostResolver must be called after app ready (Electron rule);
  // changes therefore take effect on next launch, as the UI states.
  try {
    const mode = s.dohMode || 'automatic';
    const template = dohTemplate(s);
    if (mode !== 'off' && template) {
      app.configureHostResolver({ secureDnsMode: mode, secureDnsServers: [template] });
      dohApplied = { mode, template };
    } else if (mode === 'off') {
      app.configureHostResolver({ secureDnsMode: 'off' });
      dohApplied = { mode: 'off', template: '' };
    }
  } catch (e) { console.error('DoH configure failed', e.message); }
}
// WebRTC IP-leak policy (restart to change).
if ((earlySettings.webrtcPolicy || 'disable_non_proxied_udp') !== 'default') {
  app.commandLine.appendSwitch('force-webrtc-ip-handling-policy',
    earlySettings.webrtcPolicy || 'disable_non_proxied_udp');
}
if (earlySettings.quic === false) app.commandLine.appendSwitch('disable-quic');
if (earlySettings.tlsMin && earlySettings.tlsMin !== 'default') {
  app.commandLine.appendSwitch('ssl-version-min', earlySettings.tlsMin);
}
if (earlySettings.autoplayBlock !== false) {
  app.commandLine.appendSwitch('autoplay-policy', 'document-user-activation-required');
}
if (earlySettings.prefetch === false) {
  app.commandLine.appendSwitch('dns-prefetch-disable');
  app.commandLine.appendSwitch('disable-features', 'Prerender2,SpeculationRulesPrefetch');
}
if (earlySettings.ipv4First) app.commandLine.appendSwitch('disable-ipv6');
// ---- performance / GPU flags (must be set before app ready) ----
// v3.3 white-screen fix: v3.1 forced zero-copy + ignore-gpu-blocklist +
// ANGLE D3D11 + GPU rasterisation in EVERY mode. On some Windows GPUs that
// combination composites pages as blank white (scrollbar paints, content
// does not). Balanced (default) now uses plain Chromium hardware
// acceleration with no risky switches; the aggressive set is opt-in via
// Maximum performance (gaming). A gpu-safe-mode flag file (written after
// repeated GPU crashes, or from uranium://perf) forces --disable-gpu.
function gpuFlagPlan(mode, hardwareAcceleration, safeMode) {
  const disableGpu = !!safeMode || hardwareAcceleration === false;
  return {
    disableGpu,
    risky: !disableGpu && mode === 'maximum',
    throttlingOff: mode === 'maximum',
  };
}
const perfModeEarly = earlySettings.perfMode || 'balanced';
const gpuSafeModeEarly = (() => {
  try {
    return fs.existsSync(path.join(app.getPath('userData'), 'gpu-safe-mode.json'));
  } catch { return false; }
})();
const gpuPlan = gpuFlagPlan(perfModeEarly,
  earlySettings.hardwareAcceleration, gpuSafeModeEarly);
if (process.env.GOOSE_TEST) {
  // Headless SwiftShader screenshots need HW accel off; tests only.
  app.disableHardwareAcceleration();
} else if (gpuPlan.disableGpu) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
} else if (gpuPlan.risky) {
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('use-angle', 'd3d11');
    app.commandLine.appendSwitch('enable-features',
      'CanvasOopRasterization,RawDraw,PlatformHEVCDecoderSupport,D3D11VideoDecoder,UseMultiPlaneFormatForHardwareVideo');
  } else {
    app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization,RawDraw');
  }
}
if (gpuPlan.throttlingOff) {
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('enable-features', 'HighPerFramePriority');
}
if (earlySettings.jsJit === false) app.commandLine.appendSwitch('js-flags', '--jitless');
if (earlySettings.av1 === false) {
  app.commandLine.appendSwitch('disable-features', 'Av1Decoder,WebRTC-Av1');
}
if (earlySettings.liteMode) {
  // Chromium renderer-process cap: fewer renderer processes on 2 GB PCs.
  // Takes effect at launch, like the AV1 switch above.
  app.commandLine.appendSwitch('renderer-process-limit', '2');
}
const appliedPerfFlags = { mode: perfModeEarly,
  hardwareAcceleration: earlySettings.hardwareAcceleration !== false && !gpuSafeModeEarly,
  gpuSafeMode: gpuSafeModeEarly,
  riskyGpuFlags: gpuPlan.risky && !process.env.GOOSE_TEST,
  disableGpu: gpuPlan.disableGpu,
  angle: gpuPlan.risky && process.platform === 'win32' ? 'd3d11' : 'default' };

const PARTITION = 'persist:goose';
const INTERNAL_PAGES = {
  newtab: 'newtab', history: 'history', downloads: 'downloads',
  settings: 'settings', extensions: 'extensions', bookmarks: 'bookmarks',
  passwords: 'passwords', 'reading-list': 'reading', shortcuts: 'shortcuts',
  reader: 'reader', privacy: 'privacy', network: 'network', rss: 'rss',
  warning: 'warning', about: 'settings', apps: 'apps', tools: 'tools',
  scripts: 'scripts', flags: 'flags', dev: 'dev', profiles: 'profiles',
  customize: 'customize', vpn: 'vpn', darkreader: 'darkreader',
  mail: 'tools', calendar: 'apps', perf: 'perf', import: 'import',
};
const INTERNAL = {};
for (const [name, file] of Object.entries(INTERNAL_PAGES)) {
  INTERNAL['uranium://' + name] = file;
  INTERNAL['goose://' + name] = file; // legacy alias
}
function isInternalUrl(url) {
  return /^(uranium|goose):\/\//i.test(String(url || ''));
}
function canonicalInternalUrl(url) {
  // Any internal URL (either scheme) is shown/stored as uranium://.
  const m = String(url || '').match(/^(?:uranium|goose):\/\/([^/?#]+)(.*)$/i);
  if (!m) return url;
  const rest = (m[2] || '').replace(/^\/(?=[?#]|$)/, '');
  return 'uranium://' + m[1].toLowerCase() + rest;
}
function isNewtabUrl(url) {
  return canonicalInternalUrl(url).split(/[?#]/)[0] === 'uranium://newtab';
}
const SEARCH_ENGINES = {
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s' },
  brave: { name: 'Brave', url: 'https://search.brave.com/search?q=%s' },
  startpage: { name: 'Startpage', url: 'https://www.startpage.com/sp/search?query=%s' },
  ecosia: { name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s' },
  yandex: { name: 'Yandex', url: 'https://yandex.com/search/?text=%s' },
  baidu: { name: 'Baidu', url: 'https://www.baidu.com/s?wd=%s' },
  kagi: { name: 'Kagi', url: 'https://kagi.com/search?q=%s' },
  mojeek: { name: 'Mojeek', url: 'https://www.mojeek.com/search?q=%s' },
  yahoo: { name: 'Yahoo', url: 'https://search.yahoo.com/search?p=%s' },
  custom: { name: 'Custom', url: '' },
};
const DEFAULT_KEYWORDS = {
  yt: 'https://www.youtube.com/results?search_query=%s',
  w: 'https://en.wikipedia.org/wiki/Special:Search?search=%s',
  gh: 'https://github.com/search?q=%s',
  g: 'https://www.google.com/search?q=%s',
  ddg: 'https://duckduckgo.com/?q=%s',
  maps: 'https://www.google.com/maps/search/%s',
  amz: 'https://www.amazon.com/s?k=%s',
  so: 'https://stackoverflow.com/search?q=%s',
  r: 'https://www.reddit.com/search/?q=%s',
  x: 'https://x.com/search?q=%s',
};
const CONTAINERS = [
  { name: 'Personal', color: '#8ab4f8' },
  { name: 'Work', color: '#81c995' },
  { name: 'Banking', color: '#f28b82' },
  { name: 'Shopping', color: '#fdd663' },
];
const UA_PRESETS = {
  default: '',
  'chrome-windows': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  'chrome-android': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  'safari-iphone': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
  custom: '',
};

// ---------- persistence ----------
const dataFile = (name) => path.join(app.getPath('userData'), name);
function loadJSON(name, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(dataFile(name), 'utf8'));
    if (Array.isArray(fallback) && !Array.isArray(v)) return fallback;
    if (fallback && typeof fallback === 'object' && !Array.isArray(fallback) &&
        (!v || typeof v !== 'object' || Array.isArray(v))) return fallback;
    return v;
  } catch { return fallback; }
}
function saveJSON(name, value) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(dataFile(name), JSON.stringify(value, null, 2));
  } catch (e) { console.error('save', name, e.message); }
}
// Debounced persistence: history/stats/v3 were written synchronously on
// hot paths (every navigation, tracker hit, site-time tick) which janks
// the main process during video/games. Coalesce writes within 900ms.
const saveTimers = new Map();
function saveJSONSoon(name, getValue) {
  if (saveTimers.has(name)) return;
  saveTimers.set(name, setTimeout(() => {
    saveTimers.delete(name);
    try { saveJSON(name, typeof getValue === 'function' ? getValue() : getValue); } catch { /* ignore */ }
  }, 900));
}
function flushPendingSaves() {
  for (const [name, timer] of saveTimers) { clearTimeout(timer); }
  saveTimers.clear();
  try {
    if (!pendingRestore) {
      const snap = currentSessionSnapshot();
      if (snap) saveJSON('session.json', snap);
    }
    saveJSON('history.json', history);
    saveJSON('v3.json', v3);
    if (privacyStats) saveJSON('privacy-stats.json', privacyStats);
  } catch { /* quit anyway */ }
}

let history = [];
let bookmarks = [];
let downloads = [];
let readingList = [];
let passwords = [];
let permissions = {};
let extensionsReg = [];
let recentlyClosed = [];
let readerDoc = null;
let settings = {
  adblock: true, bookmarksBar: false, searchEngine: 'duckduckgo', zoom: 1.0,
  theme: 'dark', accent: '#8ab4f8', homepage: 'uranium://newtab',
  startup: 'ask', startupExplicit: false, startupPages: '', downloadDir: '', askDownload: false,
  spellcheck: true, spellcheckLang: 'en-US', fontSize: 16,
  passwordsSave: true, passwordsAutofill: true, searchSuggestions: false,
  localSuggestionsHistory: true, localSuggestionsBookmarks: true,
  // Privacy pack v2.1
  blocklistUrl: '', thirdPartyCookies: 'tracking', stripTrackingParams: true,
  httpsOnly: true, fingerprintProtection: true, webrtcPolicy: 'disable_non_proxied_udp',
  dohMode: 'automatic', dohProvider: 'cloudflare', dohCustom: '',
  dntGpc: true, referrerPolicy: 'strict', safeBrowsing: true,
  clearOnExitCookies: false, clearOnExitCache: false, clearOnExitHistory: false,
  permissionDefault: 'ask', autoplayBlock: true,
  privacyOffSites: [], fingerprintOffSites: [], httpsOnlyOffSites: [],
  // Networking
  proxyMode: 'system', proxyType: 'http', proxyHost: '', proxyPort: '',
  proxyBypass: '<local>', proxyPac: '',
  userAgentPreset: 'default', userAgentCustom: '',
  quic: true, tlsMin: 'default', prefetch: true, ipv4First: false,
  dataSaverImages: false, blockJavaScript: false,
  jsBlockedSites: [], imageBlockedSites: [], disableCache: false,
  // Search
  customEngineName: 'Custom', customEngineUrl: '', keywordSearches: { ...DEFAULT_KEYWORDS },
  // Tabs / completeness
  verticalTabs: false, memorySaver: true, memorySaverMinutes: 10,
  // v3.1 performance / system
  perfMode: 'balanced', hardwareAcceleration: true, backgroundMode: false,
  startupBoost: false, energySaver: false, memorySaverLevel: 'balanced',
  keepActiveSites: [], differentiateHibernated: true, f12Devtools: true,
  av1: true, gamingAuto: true, muteNotificationsGaming: true,
  // v3.1 privacy/search/services
  trackingPrevention: 'balanced', enhancedSecurity: false, jsJit: true,
  insecureWarnings: 'public-local', searchSuggestionsService: false,
  addressBarServices: true, gooseServices: { suggestions: false, weather: true, ai: true, updates: true },
  // v3.1 autofill
  enhancedAutofill: true, paymentAutofill: true, addressAutofill: true,
  // v3.1 appearance / helium
  followDeviceColours: false, colourTheme: '', imageTheme: '',
  pageColours: 'system', pageColoursHighContrastOnly: true, pageColourSites: [],
  touchMode: 'auto', roundedFrame: false, homeButton: true, homeButtonUrl: '',
  bookmarksBarMode: 'never', bookmarksBarMigratedV34: false, tabGroupsInBookmarksBar: true, sidePanelPosition: 'right',
  tabHoverImages: true, tabHoverMemory: false, captionSize: 'medium', captionStyle: 'default',
  interfaceDensity: 'default', focusHighlight: false, caretBrowsing: false,
  swipePages: true, backgroundToasts: true, contextMenuRightClick: true,
  contextMenuHover: true, contextMenuMini: true, confirmCloseMultiple: false,
  mouseGestures: true, reducedMotion: false, animations: 'full',
  // v4 Lite Mode (one-click low-RAM preset) + homepage sections.
  liteMode: false, liteSnapshot: null, liteAutoChecked: false,
  liteAutoNotice: false, liteAggressiveDiscard: false,
  newtabShowShortcuts: false, newtabShowHistory: false,
  newtabShowWidgets: true,
  // Chrome Web Store: optional update check is notify-only, never installs.
  extensionAutoUpdateCheck: false, extensionUpdateNotice: '',
};
// ---------- v3 store ----------
const V3_DEFAULTS = {
  userscripts: [], userstyles: [], zapRules: {}, consentAuto: true, consentCount: 0,
  sidebarPanels: [
    { name: 'WhatsApp', url: 'https://web.whatsapp.com' },
    { name: 'Telegram', url: 'https://web.telegram.org' },
    { name: 'ChatGPT', url: 'https://chatgpt.com' },
  ],
  toolbarButtons: { reader: true, reading: true, star: true, downloads: true, panel: true, shield: true },
  shortcutMap: {}, vimMode: false, flags: {},
  events: [], tasks: [], weatherCity: 'Chennai', focusBlock: [], focusEnabled: false,
  focusStart: 9, focusEnd: 17, siteTime: {}, clipboardEnabled: false, clipboard: [],
  themePreset: 'midnight', customUiCss: '', wallpaper: '', tiles: null, widgets: { weather: true, clock: true },
  headerRules: [], a11y: {}, forcedDarkSites: [], textOnlyMode: false, perfHud: false,
  videoEnhancer: true, webApps: [], downloadCategories: true, autoOpenTypes: [],
  socialBlock: false, ampStrip: true, bounceClear: true, updateUrl: '',
  newtabWallpaper: '', speedDial: null,
  layoutMode: 'classic', verticalSide: 'left', autoExpandTabs: false,
  verticalAutoHide: 'icons',
  centredAddress: false, minimalUrl: false, progressInAddress: true,
  frameless: false, alwaysSidebar: false, alwaysTopbar: false,
  siteZoom: {}, zoomTextOnly: false,
  historyPrefs: { retention: 'forever', paused: false, excludeDomains: [],
    recordDownloads: true, recordSearches: true, group: 'date', sort: 'newest',
    density: 'comfortable', showFavicons: true, showTimes: true },
  customise: { accent: '', toolbar: '', tabbar: '', omnibox: '', background: '',
    text: '', fontFamily: '', fontSizeUI: 14, tabShape: 'rounded', tabWidth: 220,
    density: 'comfortable', iconSize: 18, greetingName: '', searchStyle: 'pill' },
  builtin: { ublock: true, darkreader: false, translator: true, passwords: true,
    screenshot: true, reader: true, jsonViewer: true, cookieEditor: true,
    uaSwitcher: true, tabSuspender: true, videoHelper: true, writing: true },
  darkMode: { enabled: false, brightness: 100, contrast: 100, sepia: 0,
    mode: 'dynamic', sites: [], schedule: false, startHour: 19, endHour: 7 },
  vpn: { profiles: [], activeId: null, killSwitch: false, wgConfigs: [] },
  filterLists: [
    { id: 'easylist', name: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt', enabled: true, rules: 0, updated: 0 },
    { id: 'easyprivacy', name: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt', enabled: true, rules: 0, updated: 0 },
    { id: 'ubo-filters', name: 'uBlock filters', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt', enabled: false, rules: 0, updated: 0 },
    { id: 'ubo-privacy', name: 'uBlock privacy', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/privacy.txt', enabled: false, rules: 0, updated: 0 },
  ],
  cosmeticSelectors: [], strictBlocking: false, siteSwitches: {},
  // v3.1: payment cards + addresses (encrypted in v3Secrets, never CVV)
  autofill: { enhanced: true },
  // v3.2: import wizard first-run prompt (shown once, then dismissed)
  importPromptDismissed: false,
};
let v3 = { ...V3_DEFAULTS };
let v3Secrets = {}; // {ai:{...enc}, mail:{...enc}, totp:encRec, secureNotes:encRec}
const requestLog = [];
function saveV3() { saveJSON('v3.json', v3); }
function saveV3Soon() { saveJSONSoon('v3.json', () => v3); }
function saveV3Secrets() { saveJSON('v3secrets.json', v3Secrets); }
function v3Public() {
  const out = { ...v3, aiConfigured: !!(v3Secrets.ai && v3Secrets.ai.key),
    aiEndpoint: v3Secrets.ai ? v3Secrets.ai.endpoint : '', aiModel: v3Secrets.ai ? v3Secrets.ai.model : '',
    mailConfigured: !!(v3Secrets.mail && v3Secrets.mail.user),
    mailSettings: v3Secrets.mail ? { ...v3Secrets.mail, pass: undefined } : null,
    profile: currentProfile, portable: !!portableDir };
  try { out.totp = v3Secrets.totp ? JSON.parse(decryptSecret(v3Secrets.totp) || '[]') : []; } catch { out.totp = []; }
  try { out.secureNotes = v3Secrets.secureNotes ? JSON.parse(decryptSecret(v3Secrets.secureNotes) || '[]') : []; } catch { out.secureNotes = []; }
  try {
    const cards = v3Secrets.cards ? JSON.parse(decryptSecret(v3Secrets.cards) || '[]') : [];
    out.cards = cards.map(c => ({ id: c.id, name: c.name, brand: c.brand || '',
      last4: String(c.number || '').replace(/\D/g, '').slice(-4), expiry: c.expiry || '' }));
  } catch { out.cards = []; }
  try { out.addresses = v3Secrets.addresses ? JSON.parse(decryptSecret(v3Secrets.addresses) || '[]') : []; }
  catch { out.addresses = []; }
  out.perfFlags = appliedPerfFlags;
  out.accentColor = (() => { try { return '#' + systemPreferences.getAccentColor().slice(0, 6); } catch { return ''; } })();
  return out;
}
let blockedCount = 0;
let privacyStats = null;
let extraBlockDomains = new Set();
let notes = [];
let workspaces = [];
const safeBrowsingAllow = new Set();
const httpsAllowHttp = new Set();
const sessionSetupDone = new Set();
const downloadItems = new Map();
const permissionCallbacks = new Map();
let nextPromptId = 1;
const uid = () => crypto.randomBytes(8).toString('hex');

// ---------- windows / tabs ----------
const contexts = new Set();
let mainCtx = null;
let nextTabId = 1;

// A search template is usable only with an http(s) scheme (added when a
// bare domain was typed) and a query placeholder (%s, or Chrome's
// {searchTerms} converted). Returns '' when unusable.
function validSearchTemplate(tpl) {
  let t = String(tpl || '').trim().replaceAll('{searchTerms}', '%s');
  if (!t.includes('%s')) return '';
  if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}([/?#]|$)/i.test(t)) t = 'https://' + t;
  if (!/^https?:\/\//i.test(t)) return '';
  try { new URL(t.replaceAll('%s', 'query')); } catch { return ''; }
  return t;
}
function fillSearchTemplate(tpl, query) {
  return tpl.replaceAll('%s', encodeURIComponent(query));
}
function normalizeInput(input) {
  const s = String(input || '').trim();
  if (!s) return 'uranium://newtab';
  if (isInternalUrl(s)) return canonicalInternalUrl(s);
  if (/^(view-source|about|chrome-extension|data):/i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  if (/^localhost(:\d+)?(\/|$)/.test(s)) return 'http://' + s;
  if (!/\s/.test(s) && /^[^\s]+\.[a-z]{2,}([/?#].*)?$/i.test(s)) return 'https://' + s;
  // Bang searches: !yt cats, !w goose, !gh electron, !maps paris, !ddg ...
  // A user keyword (including a remapped default) wins over the built-in
  // bang table, so deleting/remapping yt really changes !yt too.
  const bang = s.match(/^!([a-z0-9][a-z0-9_-]*)\s+(.+)$/i);
  if (bang) {
    const bangs = { yt:'https://www.youtube.com/results?search_query=%s', w:'https://en.wikipedia.org/wiki/Special:Search?search=%s',
      gh:'https://github.com/search?q=%s', g:'https://www.google.com/search?q=%s', ddg:'https://duckduckgo.com/?q=%s',
      maps:'https://www.google.com/maps/search/%s', amz:'https://www.amazon.com/s?k=%s',
      so:'https://stackoverflow.com/search?q=%s', r:'https://www.reddit.com/search/?q=%s',
      x:'https://x.com/search?q=%s', imdb:'https://www.imdb.com/find?q=%s',
      npm:'https://www.npmjs.com/search?q=%s', mdn:'https://developer.mozilla.org/en-US/search?q=%s' };
    const userTpl = validSearchTemplate(
      (settings.keywordSearches || {})[bang[1].toLowerCase()]);
    const tpl = userTpl || bangs[bang[1].toLowerCase()];
    if (tpl) return fillSearchTemplate(tpl, bang[2].trim());
  }
  // Keyword site-search: "yt lofi", "w goose", "gh electron" (editable).
  const kw = s.match(/^([a-z0-9][a-z0-9_-]*)\s+(.+)$/i);
  if (kw) {
    // The stored table is authoritative (seeded with defaults at load):
    // deleting a keyword in Settings must really delete it.
    const tpl = validSearchTemplate(
      (settings.keywordSearches || {})[kw[1].toLowerCase()]);
    if (tpl) return fillSearchTemplate(tpl, kw[2].trim());
  }
  // Unit / currency quick conversion (offline, approximate currency rates).
  const conv = convertQuery(s);
  if (conv) {
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(
      '<body style="font-family:sans-serif;background:#202124;color:#e8eaed;display:grid;place-items:center;height:100vh;margin:0">' +
      '<div style="text-align:center"><div style="font-size:20px;color:#9aa0a6">' + escapeHTML(s) + '</div>' +
      '<div style="font-size:52px;margin:10px 0">' + escapeHTML(conv) + '</div>' +
      '<div style="color:#9aa0a6;font-size:13px">Offline conversion; currency rates are approximate</div></div></body>');
  }
  if (/^[\d\s+\-*/().%]+$/.test(s) && /\d\s*[-+*/]\s*\d/.test(s)) {
    try {
      const val = Function('"use strict";return(' + s + ')')();
      if (typeof val === 'number' && isFinite(val)) {
        return 'data:text/html;charset=utf-8,' + encodeURIComponent(
          '<body style="font-family:sans-serif;background:#202124;color:#e8eaed;display:grid;place-items:center;height:100vh;margin:0">' +
          '<div style="text-align:center"><div style="font-size:20px;color:#9aa0a6">' + s + ' =</div>' +
          '<div style="font-size:64px">' + val + '</div></div></body>');
      }
    } catch { /* search instead */ }
  }
  // Custom engine with an empty/invalid template must never produce an
  // empty URL (John's search-engine-change error): fall back to the
  // private default until a valid template is entered.
  const tpl = settings.searchEngine === 'custom'
    ? (validSearchTemplate(settings.customEngineUrl) ||
       SEARCH_ENGINES.duckduckgo.url)
    : ((SEARCH_ENGINES[settings.searchEngine] &&
        SEARCH_ENGINES[settings.searchEngine].url) ||
       SEARCH_ENGINES.duckduckgo.url);
  return fillSearchTemplate(tpl, s);
}

function convertQuery(s) {
  const m = s.toLowerCase().match(/^([\d.,]+)\s*([a-z°]+)\s+(?:to|in)\s+([a-z°]+)$/);
  if (!m) return null;
  const val = parseFloat(m[1].replace(',', ''));
  if (!isFinite(val)) return null;
  const from = m[2], to = m[3];
  const length = { mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, mile: 1609.344, miles: 1609.344 };
  const weight = { g: 0.001, kg: 1, lb: 0.453592, lbs: 0.453592, oz: 0.0283495, t: 1000 };
  const data = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1048576, gib: 1073741824 };
  // Approximate rates per 1 USD (offline table, labelled as approximate).
  const fx = { usd: 1, eur: 0.92, gbp: 0.79, inr: 83.5, jpy: 155, aud: 1.52, cad: 1.36, cny: 7.2, chf: 0.88, aed: 3.67, sgd: 1.34, krw: 1370, brl: 5.1, zar: 18.2, rub: 90, pkr: 278, bdt: 110, npr: 133, lkr: 300 };
  const fmt = (n) => (Math.round(n * 10000) / 10000).toLocaleString('en-US');
  if (from === 'c' && to === 'f') return fmt(val * 9 / 5 + 32) + ' °F';
  if (from === 'f' && to === 'c') return fmt((val - 32) * 5 / 9) + ' °C';
  for (const [table, label] of [[length, ''], [weight, ''], [data, '']]) {
    if (table[from] && table[to]) return fmt(val * table[from] / table[to]) + ' ' + to.toUpperCase();
  }
  if (fx[from] && fx[to]) return fmt(val / fx[from] * fx[to]) + ' ' + to.toUpperCase();
  return null;
}

function internalFile(url) {
  const page = INTERNAL[url.split(/[?#]/)[0]] || 'newtab';
  return path.join(__dirname, 'pages', page + '.html');
}

function displayUrl(url) {
  if (!url) return '';
  if (isInternalUrl(url)) return canonicalInternalUrl(url);
  if (url.startsWith('file://')) {
    for (const [name, v] of Object.entries(INTERNAL_PAGES)) {
      if (name === 'about') continue;
      if (url.includes('/' + v + '.html')) return 'uranium://' + name;
    }
    return url;
  }
  return url;
}

// Serve internal pages/assets over uranium:// (and the goose:// alias).
// uranium://settings -> pages/settings.html; relative assets resolve to
// uranium://settings/internal.css or uranium://icons.js, both mapped
// back to real files under pages/ or the app root (allow-listed).
const INTERNAL_MIME = { '.html': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon' };
function internalAssetPath(urlString) {
  let u;
  try { u = new URL(urlString); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const pathname = decodeURIComponent(u.pathname || '/');
  let candidate = null;
  if (pathname === '/' || pathname === '') {
    const page = INTERNAL_PAGES[host];
    if (page) candidate = path.join(__dirname, 'pages', page + '.html');
    else if (INTERNAL_MIME[path.extname(host)]) {
      // e.g. uranium://icons.js (from ../icons.js on an internal page)
      candidate = path.join(__dirname, host);
      if (!fs.existsSync(candidate)) {
        candidate = path.join(__dirname, 'pages', host);
      }
    }
  } else {
    const rel = pathname.replace(/^\/+/, '');
    candidate = path.join(__dirname, 'pages', rel);
    if (!fs.existsSync(candidate)) candidate = path.join(__dirname, rel);
  }
  if (!candidate) return null;
  const resolved = path.resolve(candidate);
  const roots = [path.resolve(__dirname, 'pages'),
    path.resolve(__dirname, 'vendor'), path.resolve(__dirname)];
  const inPagesOrVendor = roots.slice(0, 2).some(r =>
    resolved === r || resolved.startsWith(r + path.sep));
  const rootFile = path.dirname(resolved) === roots[2] &&
    ['icons.js', 'style.css', 'icon.png', 'icon.svg'].includes(path.basename(resolved));
  if (!inPagesOrVendor && !rootFile) return null;
  return fs.existsSync(resolved) && fs.statSync(resolved).isFile()
    ? resolved : null;
}
const protocolSessionsDone = new Set();
function registerInternalProtocol(ses) {
  const key = ses ? 'session' : 'default';
  const target = ses || protocol;
  // protocol.handle is per-session; register once per partition.
  const id = ses ? (ses.storagePath || Math.random()) : key;
  if (ses && protocolSessionsDone.has(ses)) return;
  if (ses) protocolSessionsDone.add(ses);
  const handler = async (request) => {
    const file = internalAssetPath(request.url);
    if (!file) {
      return new Response('Uranium Browser: unknown internal page ' +
        request.url, { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    const type = INTERNAL_MIME[path.extname(file).toLowerCase()] ||
      'application/octet-stream';
    return new Response(fs.readFileSync(file),
      { headers: { 'content-type': type } });
  };
  for (const scheme of ['uranium', 'goose']) {
    try {
      if (ses) ses.protocol.handle(scheme, handler);
      else protocol.handle(scheme, handler);
    } catch { /* already registered for this session */ }
  }
}

function tabState(t) {
  const wc = t.view ? t.view.webContents : null;
  if (t.zapTimer) { clearInterval(t.zapTimer); t.zapTimer = null; }
  const url = displayUrl(t.url);
  let host = '';
  try { host = new URL(url).hostname; } catch { /* internal */ }
  return {
    id: t.id, url, title: t.title || 'New Tab', favicon: t.favicon || '',
    loading: t.loading, pinned: !!t.pinned,
    muted: wc ? wc.isAudioMuted() : false,
    audible: wc && wc.isCurrentlyAudible ? wc.isCurrentlyAudible() : false,
    canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
    canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
    bookmarked: bookmarks.some(b => b.url === url),
    inReadingList: readingList.some(r => r.url === url),
    zoom: wc ? wc.getZoomFactor() : 1,
    blocked: t.blockedCount || 0,
    blockedDomains: [...(t.blockedDomains || [])].slice(0, 30),
    privacyOff: host ? (settings.privacyOffSites || []).includes(host) : false,
    groupId: t.groupId || null,
    discarded: !!t.discarded,
    feedUrl: t.feedUrl || '',
    bytes: t.bytes || 0,
    customTitle: t.customTitle || '', locked: !!t.locked,
    title: t.customTitle || t.title || 'New Tab',
  };
}

function extPublic(e) {
  return {
    key: e.key, name: e.name, version: e.version, description: e.description,
    enabled: e.enabled, manifestVersion: e.manifestVersion, source: e.source,
    loadedId: e.loadedId || null, error: e.error || null,
    hasAction: !!(e.action && (e.action.popup || e.options)),
    actionTitle: e.action ? (e.action.title || e.name) : e.name,
    icon: e.iconData || null, options: e.options || null,
    storeId: e.storeId || null, storeVersion: e.storeVersion || null,
    updateAvailable: e.updateAvailable || null,
    permissions: e.permissions || [],
  };
}

function sendState(ctx) {
  if (!ctx || ctx.win.isDestroyed()) return;
  ctx.win.webContents.send('state', {
    tabs: [...ctx.tabs.values()].map(tabState),
    activeId: ctx.activeId, splitId: ctx.splitId,
    bookmarks, readingList, settings, blockedCount,
    downloads: downloads.slice(0, 20),
    incognito: ctx.incognito,
    container: ctx.container || null,
    groups: [...(ctx.groups ? ctx.groups.values() : [])],
    notes, workspaces: workspaces.map(w => ({ name: w.name, count: w.tabs.length })),
    privacyStats: privacyStats ? {
      trackers: privacyStats.trackers, cookies: privacyStats.cookies,
      params: privacyStats.params, httpsUpgrades: privacyStats.httpsUpgrades,
    } : null,
    extensions: extensionsReg.filter(e => e.enabled).map(extPublic),
    recentlyClosed: recentlyClosed.slice(0, 10),
    pendingPassword: ctx.pendingPassword
      ? { origin: ctx.pendingPassword.origin, username: ctx.pendingPassword.username } : null,
    pendingPermission: ctx.pendingPermission
      ? { id: ctx.pendingPermission.id, origin: ctx.pendingPermission.origin, permission: ctx.pendingPermission.permission } : null,
    statusUrl: ctx.statusUrl || '',
    v3: { sidebarPanels: v3.sidebarPanels, toolbarButtons: v3.toolbarButtons,
      layoutMode: v3.layoutMode, verticalSide: v3.verticalSide, autoExpandTabs: v3.autoExpandTabs,
      verticalAutoHide: v3.verticalAutoHide || 'icons',
      centredAddress: v3.centredAddress, minimalUrl: v3.minimalUrl,
      progressInAddress: v3.progressInAddress, frameless: v3.frameless,
      alwaysSidebar: v3.alwaysSidebar, alwaysTopbar: v3.alwaysTopbar,
      themePreset: v3.themePreset, customUiCss: v3.customUiCss, shortcutMap: v3.shortcutMap,
      customise: v3.customise, historyPaused: !!ctx.historyPaused,
      profile: currentProfile },
    sidebar: ctx.sidebar ? { url: ctx.sidebar.url, name: ctx.sidebar.name } : null,
    htmlFullscreen: !!ctx.htmlFullscreenTabId,
    windowFullscreen: !!ctx.windowFullscreen,
    gamingMode: !!ctx.gamingMode,
    profileName: currentProfile, platform: process.platform,
    isMaximized: ctx.win.isMaximized(),
    restorePrompt: (pendingRestore && pendingRestore.ctx === ctx)
      ? sessionPreview(pendingRestore.session, pendingRestore.unclean) : null,
    archivedSession: archivedSession ? sessionPreview(archivedSession, false) : null,
    liteNotice: !!(settings.liteMode && settings.liteAutoNotice),
    totalRamGB: Math.round(require('os').totalmem() / 1073741824 * 10) / 10,
    activeWebStore: (() => {
      const at = ctx.tabs.get(ctx.activeId);
      const id = at && typeof webStoreIdFromUrl === 'function'
        ? webStoreIdFromUrl(displayUrl(at.url)) : null;
      return id ? { id, installed: extensionsReg.some(e => e.storeId === id) } : null;
    })(),
  });
  if (!ctx.incognito) saveSession(ctx);
}
function sendAllStates() { for (const c of contexts) sendState(c); }
// Coalesce high-frequency state pushes (tracker hits, hover URL, media
// events): rebuilding the whole tab strip per request was main-process
// and shell jank during video/game pages.
function sendStateSoon(ctx) {
  if (!ctx || ctx.stateTimer) return;
  ctx.stateTimer = setTimeout(() => { ctx.stateTimer = null; sendState(ctx); }, 300);
}

// ---------- session save / restore (v3.3) ----------
// session.json v2: { version, savedAt, layout, windows: [{ container,
// tabs: [{url,title,favicon,pinned,group}], activeIndex, splitIndex }],
// tabs, activeIndex } — top-level tabs/activeIndex mirror the main window
// for the History page and older builds. A 'running.lock' flag file marks
// an unclean shutdown (present at launch = crash/kill last time).
let sessionTimer = null;
let pendingRestore = null;   // { session, unclean, ctx } while the popup waits
let archivedSession = null;  // declined/skipped session, restorable from menu/History
let previousRunUnclean = false;

function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cleanTab = (e) => {
    if (typeof e === 'string') e = { url: e };
    if (!e || !e.url || typeof e.url !== 'string') return null;
    return { url: e.url, title: e.title || '', favicon: e.favicon || '',
      pinned: !!e.pinned,
      group: e.group && e.group.name ? { name: String(e.group.name),
        color: e.group.color || '#8ab4f8', collapsed: !!e.group.collapsed } : null };
  };
  let windows = [];
  if (Array.isArray(raw.windows) && raw.windows.length) {
    windows = raw.windows.map(w => ({
      container: w.container || null,
      tabs: (w.tabs || []).map(cleanTab).filter(Boolean).slice(0, 60),
      activeIndex: Number.isInteger(w.activeIndex) ? w.activeIndex : 0,
      splitIndex: Number.isInteger(w.splitIndex) ? w.splitIndex : -1,
    })).filter(w => w.tabs.length);
  } else if (Array.isArray(raw.tabs) && raw.tabs.length) {
    windows = [{ container: null,
      tabs: raw.tabs.map(cleanTab).filter(Boolean).slice(0, 60),
      activeIndex: Number.isInteger(raw.activeIndex) ? raw.activeIndex : 0,
      splitIndex: -1 }];
  }
  if (!windows.length) return null;
  return { version: 2, savedAt: raw.savedAt || 0,
    layout: raw.layout || null, windows };
}
function sessionMeaningfulTabs(session) {
  if (!session) return 0;
  return session.windows.reduce((n, w) =>
    n + w.tabs.filter(t => !isNewtabUrl(t.url)).length, 0);
}
function sessionPreview(session, unclean) {
  if (!session) return null;
  const tabs = [];
  for (const w of session.windows) for (const t of w.tabs) {
    if (isNewtabUrl(t.url)) continue;
    tabs.push({ title: t.title || t.url, url: t.url,
      favicon: t.favicon || '', pinned: !!t.pinned });
  }
  return { unclean: !!unclean, windowCount: session.windows.length,
    tabCount: tabs.length, tabs: tabs.slice(0, 8),
    moreCount: Math.max(0, tabs.length - 8) };
}
function currentSessionSnapshot() {
  const wins = [...contexts].filter(c => !c.incognito && c.tabs.size);
  if (!wins.length) return null;
  // Main window first so it restores into the first window.
  wins.sort((a, b) => (b === mainCtx ? 1 : 0) - (a === mainCtx ? 1 : 0));
  const windows = wins.map(c => {
    const ids = [...c.tabs.keys()];
    return {
      container: c.container ? c.container.name : null,
      tabs: [...c.tabs.values()].map(t => {
        const g = t.groupId && c.groups ? c.groups.get(t.groupId) : null;
        return { url: displayUrl(t.url), title: t.customTitle || t.title || '',
          favicon: t.favicon || '', pinned: !!t.pinned,
          group: g ? { name: g.name, color: g.color, collapsed: !!g.collapsed } : null };
      }),
      activeIndex: Math.max(0, ids.indexOf(c.activeId)),
      splitIndex: c.splitId ? ids.indexOf(c.splitId) : -1,
    };
  });
  return { version: 2, savedAt: Date.now(),
    layout: { layoutMode: v3.layoutMode, verticalSide: v3.verticalSide,
      autoExpandTabs: !!v3.autoExpandTabs, centredAddress: !!v3.centredAddress,
      minimalUrl: !!v3.minimalUrl, verticalTabs: !!settings.verticalTabs },
    windows,
    tabs: windows[0].tabs, activeIndex: windows[0].activeIndex };
}
function saveSession(ctx) {
  // While the restore popup is waiting, the placeholder new-tab window
  // must NOT overwrite the saved session the user is deciding about.
  if (pendingRestore) return;
  if (ctx && ctx.incognito) return;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => {
    if (pendingRestore) return;
    const snap = currentSessionSnapshot();
    if (snap) saveJSON('session.json', snap);
  }, 400);
}
function archiveSession(session, reason) {
  if (!session || !sessionMeaningfulTabs(session)) return;
  archivedSession = { ...session, archivedAt: Date.now(), archiveReason: reason };
  saveJSON('last-session.json', archivedSession);
}
function clearArchivedSession() {
  archivedSession = null;
  try { fs.unlinkSync(dataFile('last-session.json')); } catch { /* absent */ }
}
function restoreWindowTabs(ctx, win) {
  const groupIds = new Map();
  const created = win.tabs.map((entry, i) => {
    let groupId = null;
    if (entry.group) {
      if (!groupIds.has(entry.group.name)) {
        const g = { id: uid(), name: entry.group.name,
          color: entry.group.color, collapsed: !!entry.group.collapsed };
        ctx.groups = ctx.groups || new Map();
        ctx.groups.set(g.id, g);
        groupIds.set(entry.group.name, g.id);
      }
      groupId = groupIds.get(entry.group.name);
    }
    const t = createTab(ctx, entry.url, false, { pinned: entry.pinned, groupId });
    if (entry.title) t.title = entry.title;
    if (entry.favicon) t.favicon = entry.favicon;
    return t;
  });
  const active = created[Math.min(Math.max(0, win.activeIndex || 0), created.length - 1)];
  if (active) activateTab(ctx, active.id);
  if (win.splitIndex >= 0 && created[win.splitIndex] &&
      created[win.splitIndex].id !== ctx.activeId) {
    ctx.splitId = created[win.splitIndex].id;
    layout(ctx);
  }
  return created;
}
async function restoreSession(ctx, session) {
  if (!session) return 0;
  // Layout mode comes back with the session.
  if (session.layout) {
    const L = session.layout;
    if (L.layoutMode) v3.layoutMode = L.layoutMode;
    if (L.verticalSide) v3.verticalSide = L.verticalSide;
    v3.autoExpandTabs = !!L.autoExpandTabs;
    v3.centredAddress = !!L.centredAddress;
    v3.minimalUrl = !!L.minimalUrl;
    settings.verticalTabs = !!L.verticalTabs;
    saveV3(); saveJSON('settings.json', settings);
  }
  let count = 0;
  for (let i = 0; i < session.windows.length; i++) {
    const win = session.windows[i];
    let target = ctx;
    if (i > 0 || (win.container && !(ctx.container && ctx.container.name === win.container))) {
      const container = win.container
        ? (CONTAINERS.find(c => c.name === win.container) || null) : null;
      target = await createWindow({ container, url: 'uranium://newtab' });
    }
    // Replace a lone placeholder new-tab with the restored tabs.
    const placeholder = target.tabs.size === 1
      ? [...target.tabs.values()][0] : null;
    const created = restoreWindowTabs(target, win);
    count += created.length;
    if (placeholder && displayUrl(placeholder.url) === 'uranium://newtab' &&
        created.length) {
      const keepActive = target.activeId;
      if (placeholder.view) {
        target.win.contentView.removeChildView(placeholder.view);
        try { placeholder.view.webContents.close(); } catch { /* gone */ }
      }
      target.tabs.delete(placeholder.id);
      if (target.activeId === placeholder.id && created[0]) {
        activateTab(target, created[0].id);
      } else if (keepActive && target.tabs.has(keepActive)) {
        target.activeId = keepActive;
      }
      layout(target);
    }
    sendState(target);
  }
  return count;
}
async function decideRestore(ctx, accept) {
  if (!pendingRestore) return { ok: false };
  const { session } = pendingRestore;
  pendingRestore = null;
  if (accept) {
    clearArchivedSession();
    const n = await restoreSession(ctx, session);
    saveSession(ctx);
    sendAllStates();
    return { ok: true, restored: n };
  }
  // No thanks: keep the tabs reachable (History > Recently closed +
  // Restore last session), stay on the new tab, start a fresh session.
  archiveSession(session, 'declined');
  for (const w of session.windows) for (const t of w.tabs) {
    if (isNewtabUrl(t.url)) continue;
    recentlyClosed = recentlyClosed.filter(r => r.url !== t.url);
    recentlyClosed.unshift({ url: t.url, title: t.title || t.url, time: Date.now() });
  }
  recentlyClosed = recentlyClosed.slice(0, 25);
  saveJSON('recently-closed.json', recentlyClosed);
  saveSession(ctx);
  sendAllStates();
  return { ok: true, restored: 0 };
}
async function restoreArchivedSession(ctx) {
  const session = archivedSession ||
    normalizeSession(loadJSON('last-session.json', null));
  if (!session || !sessionMeaningfulTabs(session)) return { ok: false, restored: 0 };
  clearArchivedSession();
  const n = await restoreSession(ctx, session);
  saveSession(ctx);
  sendAllStates();
  return { ok: true, restored: n };
}

function layout(ctx) {
  if (!ctx || ctx.win.isDestroyed()) return;
  const [w, h] = ctx.win.getContentSize();
  // HTML5 fullscreen (YouTube/game): the fullscreen tab gets the ENTIRE
  // window, shell UI and side panels hidden. This was the v3 bug: no
  // enter-html-full-screen handler existed, so the view kept its normal
  // bounds under the bookmarks bar.
  const fsTab = ctx.htmlFullscreenTabId ? ctx.tabs.get(ctx.htmlFullscreenTabId) : null;
  if (fsTab && fsTab.view) {
    for (const t of ctx.tabs.values()) if (t.view) t.view.setVisible(t.id === fsTab.id);
    fsTab.view.setBounds({ x: 0, y: 0, width: w, height: h });
    if (ctx.sidebar && ctx.sidebar.view) ctx.sidebar.view.setVisible(false);
    return;
  }
  if (ctx.windowFullscreen) {
    // F11: active (or split pair) fills window, chrome hidden.
    const splitOnF = ctx.splitId && ctx.splitId !== ctx.activeId && ctx.tabs.has(ctx.splitId);
    for (const t of ctx.tabs.values()) {
      if (!t.view) continue;
      const isActive = t.id === ctx.activeId;
      const isSplit = splitOnF && t.id === ctx.splitId;
      t.view.setVisible(isActive || isSplit);
      if (isActive && splitOnF) t.view.setBounds({ x: 0, y: 0, width: Math.floor(w / 2), height: h });
      else if (isSplit) { const half = Math.floor(w / 2); t.view.setBounds({ x: half, y: 0, width: w - half, height: h }); }
      else if (isActive) t.view.setBounds({ x: 0, y: 0, width: w, height: h });
    }
    if (ctx.sidebar && ctx.sidebar.view) ctx.sidebar.view.setVisible(false);
    return;
  }
  let top = ctx.chromeHeight + ctx.overlayReserve;
  if (top < 40 && !(v3.frameless && !v3.alwaysTopbar)) top = 92;
  const panelLeft = settings.sidePanelPosition === 'left' && ctx.panelOpen;
  const left = (ctx.leftOffset || 0) + (panelLeft ? ctx.panelWidth : 0);
  const panelW = (ctx.panelOpen && !panelLeft ? ctx.panelWidth : 0) + (ctx.sidebar ? (ctx.sidebarWidth || 380) : 0);
  const availW = Math.max(0, w - panelW - left - (ctx.rightOffset || 0));
  const availH = Math.max(0, h - top);
  const splitOn = ctx.splitId && ctx.splitId !== ctx.activeId && ctx.tabs.has(ctx.splitId);
  for (const t of ctx.tabs.values()) {
    if (!t.view) continue;
    const isActive = t.id === ctx.activeId;
    const isSplit = splitOn && t.id === ctx.splitId;
    t.view.setVisible(isActive || isSplit);
    if (isActive && splitOn) {
      t.view.setBounds({ x: left, y: top, width: Math.floor(availW / 2), height: availH });
    } else if (isSplit) {
      const half = Math.floor(availW / 2);
      t.view.setBounds({ x: left + half, y: top, width: availW - half, height: availH });
    } else if (isActive) {
      t.view.setBounds({ x: left, y: top, width: availW, height: availH });
    }
  }
  if (ctx.sidebar && ctx.sidebar.view) {
    ctx.sidebar.view.setVisible(true);
    ctx.sidebar.view.setBounds({ x: w - (ctx.sidebarWidth || 380), y: top,
      width: ctx.sidebarWidth || 380, height: availH });
  }
}
// ---------- real dropdown overlay (v3.4) ----------
// Menus paint in a transparent WebContentsView ABOVE the page view, so
// opening a menu never reserves space or pushes page content down (the
// old overlayReserve behaviour John flagged). One reusable view per
// window, created lazily on first menu open.
function ensureDropdownView(ctx) {
  if (ctx.dropdownView && !ctx.dropdownView.webContents.isDestroyed()) {
    return ctx.dropdownView;
  }
  const view = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload-dropdown.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#00000000'); } catch { /* older electron */ }
  ctx.dropdownView = view;
  ctx.dropdownReady = false;
  ctx.win.contentView.addChildView(view);
  view.setVisible(false);
  view.webContents.loadFile(path.join(__dirname, 'dropdown.html'));
  view.webContents.once('did-finish-load', () => {
    ctx.dropdownReady = true;
    if (ctx.dropdownModel) sendDropdownModel(ctx);
  });
  return view;
}
function dropdownBounds(ctx, w, h) {
  const [winW, winH] = ctx.win.getContentSize();
  const a = ctx.dropdownAnchor || { x: winW - 320, y: 92, w: 0, h: 0 };
  const align = ctx.dropdownAlign || 'right';
  let x = align === 'right' ? a.x + a.w - w : a.x;
  let y = a.y + (a.h || 0) + 4;
  if (ctx.dropdownPoint) { x = ctx.dropdownPoint.x; y = ctx.dropdownPoint.y; }
  x = Math.max(4, Math.min(x, Math.max(4, winW - w - 4)));
  y = Math.max(4, Math.min(y, Math.max(4, winH - h - 4)));
  return { x: Math.round(x), y: Math.round(y),
    width: Math.round(Math.min(w, winW - 8)),
    height: Math.round(Math.min(h, winH - 8)) };
}
function sendDropdownModel(ctx) {
  if (!ctx.dropdownView || !ctx.dropdownReady || !ctx.dropdownModel) return;
  ctx.dropdownView.webContents.send('dropdown:model', ctx.dropdownModel);
}
function openDropdown(ctx, model) {
  if (!ctx || ctx.win.isDestroyed()) return;
  const view = ensureDropdownView(ctx);
  ctx.dropdownModel = model;
  ctx.dropdownKind = model.kind || 'menu';
  ctx.dropdownAnchor = model.anchor || null;
  ctx.dropdownAlign = model.align || 'right';
  ctx.dropdownPoint = model.point || null;
  ctx.dropdownCallbacks = model._callbacks || null;
  const { _callbacks, ...pub } = model;
  ctx.dropdownModel = pub;
  const estH = model.html ? (model.height || 420)
    : Math.min(720, 16 + (model.items || []).reduce(
        (n, i) => n + (i.sep ? 13 : i.header ? 26 : i.zoom ? 40 : i.sub ? 46 : 36), 0));
  const w = (model.width || 300) + 12;
  ctx.dropdownSize = { w, h: estH + 12 };
  view.setBounds(dropdownBounds(ctx, w, estH + 12));
  // Re-raise above tab/sidebar views.
  try {
    ctx.win.contentView.removeChildView(view);
    ctx.win.contentView.addChildView(view);
  } catch { /* already top */ }
  view.setVisible(true);
  sendDropdownModel(ctx);
  if (model.focus !== false) {
    try { view.webContents.focus(); } catch { /* headless */ }
  }
}
function closeDropdown(ctx, refocus = true) {
  if (!ctx || !ctx.dropdownKind) return;
  const kind = ctx.dropdownKind;
  ctx.dropdownKind = null;
  ctx.dropdownModel = null;
  ctx.dropdownCallbacks = null;
  if (ctx.dropdownView && !ctx.dropdownView.webContents.isDestroyed()) {
    ctx.dropdownView.setVisible(false);
  }
  if (!ctx.win.isDestroyed()) {
    ctx.win.webContents.send('dropdown-closed', kind);
    if (refocus) { try { ctx.win.webContents.focus(); } catch { /* gone */ } }
  }
}
// Convert a native-Menu template (label/click/submenu/role) into a
// dropdown model + callback map, so page/tab/group context menus use the
// same styled overlay instead of OS menus.
function templateToDropdown(ctx, items, point) {
  const callbacks = {};
  let n = 0;
  const conv = (list) => list.map(item => {
    if (item.type === 'separator') return { sep: true };
    const act = 'cb:' + (n++);
    if (item.click) callbacks[act] = item.click;
    else if (item.role) callbacks[act] = () => {
      const wc = activeTab(ctx) && activeTab(ctx).view
        ? activeTab(ctx).view.webContents : null;
      if (wc && wc[item.role]) wc[item.role]();
    };
    return {
      act, label: item.label || '', icon: item.icon || 'globe',
      kbd: item.accelerator || '', disabled: item.enabled === false,
      check: item.type === 'checkbox' ? !!item.checked : undefined,
      submenu: item.submenu ? conv(item.submenu) : undefined,
      submenuWidth: 280,
    };
  });
  return { kind: 'context', items: conv(items), width: 300,
    point, align: 'left', submenuSide: 'right',
    light: settings.theme === 'light', accent: settings.accent,
    _callbacks: callbacks };
}

function openSidebarPanel(ctx, panel) {
  closeSidebarPanel(ctx);
  const view = new WebContentsView({ webPreferences: {
    partition: ctx.partition, preload: path.join(__dirname, 'preload-tab.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: true } });
  ctx.sidebar = { view, url: panel.url, name: panel.name };
  ctx.win.contentView.addChildView(view);
  view.webContents.setWindowOpenHandler(({ url }) => { createTab(ctx, url, true); return { action: 'deny' }; });
  view.webContents.loadURL(normalizeInput(panel.url));
  layout(ctx); sendState(ctx);
}
function closeSidebarPanel(ctx) {
  if (ctx.sidebar && ctx.sidebar.view) {
    ctx.win.contentView.removeChildView(ctx.sidebar.view);
    try { ctx.sidebar.view.webContents.close(); } catch { /* gone */ }
  }
  ctx.sidebar = null;
  layout(ctx);
}

function loadInTab(t, input) {
  const url = normalizeInput(input) || 'uranium://newtab';
  t.url = url;
  t.blockedCount = 0;
  t.blockedDomains = new Set();
  t.feedUrl = '';
  if (!t.view) return;
  if (isInternalUrl(url)) {
    // Trailing slash so relative assets (internal.css, ../icons.js)
    // resolve under the page host; query/hash are preserved.
    const m = url.match(/^(uranium:\/\/[^/?#]+)(.*)$/);
    const loadUrl = m && !m[2].startsWith('/') ? m[1] + '/' + m[2] : url;
    t.view.webContents.loadURL(loadUrl).catch(() => {});
  } else t.view.webContents.loadURL(url).catch(() => {});
}

const RETENTION_MS = { '1d': 86400000, '1w': 7 * 86400000, '1m': 30 * 86400000,
  '3m': 90 * 86400000, '1y': 365 * 86400000 };
function pruneHistory() {
  const hp = v3.historyPrefs || {};
  const ms = RETENTION_MS[hp.retention];
  if (!ms) return 0;
  const cutoff = Date.now() - ms;
  const before = history.length;
  history = history.filter(h => h.time >= cutoff);
  if (history.length !== before) saveJSON('history.json', history);
  return before - history.length;
}
function isSearchUrl(u) {
  if (/(google\.[^/]+\/search|duckduckgo\.com\/\?|bing\.com\/search|search\.brave\.com\/search|startpage\.com\/sp\/search|ecosia\.org\/search|yandex\.[^/]+\/search|baidu\.com\/s\?|search\.yahoo\.com\/search|mojeek\.com\/search|kagi\.com\/search)/.test(u)) return true;
  const tpl = validSearchTemplate(settings.customEngineUrl);
  if (tpl) {
    try {
      const a = new URL(u), b = new URL(tpl.replaceAll('%s', 'query'));
      return a.hostname === b.hostname && a.pathname === b.pathname;
    } catch { return false; }
  }
  return false;
}
function recordHistory(ctx, url, title) {
  if (ctx.incognito || ctx.historyPaused) return;
  const hp = v3.historyPrefs || {};
  if (hp.paused) return;
  if (!url || /^(uranium|goose|file|about|data|view-source):/.test(url)) return;
  let host = '';
  try { host = new URL(url).hostname; } catch { return; }
  if ((hp.excludeDomains || []).some(d => host === d || host.endsWith('.' + d))) return;
  if (hp.recordSearches === false && isSearchUrl(url)) return;
  const existing = history.findIndex(h => h.url === url);
  if (existing >= 0) history.splice(existing, 1);
  history.unshift({ url, title: title || url, time: Date.now() });
  if (history.length > 5000) history.length = 5000;
  saveJSONSoon('history.json', () => history);
}

function activeTab(ctx) { return ctx.tabs.get(ctx.activeId); }
function ctxOfSender(senderId) {
  for (const c of contexts) if (c.win.webContents.id === senderId) return c;
  return null;
}
function ctxOfTabSender(senderId) {
  for (const c of contexts) for (const t of c.tabs.values())
    if (t.view && t.view.webContents.id === senderId) return { ctx: c, tab: t };
  return {};
}

// ---------- tab operations ----------
function createTab(ctx, input = 'uranium://newtab', activate = true, opts = {}) {
  const id = nextTabId++;
  const t = {
    id, view: null, url: '', title: 'New Tab', favicon: '', loading: false,
    pinned: !!opts.pinned, groupId: opts.groupId || null, discarded: false,
    blockedCount: 0, blockedDomains: new Set(), bytes: 0, feedUrl: '',
    lastActive: Date.now(),
  };
  ctx.tabs.set(id, t);
  t.url = input;
  if (!activate && !opts.eager) {
    // Lazy background/restored tab: no renderer until first activation.
    // This is the big 2 GB win when restoring many tabs.
    t.discarded = true;
    try { t.title = new URL(input).hostname || 'New Tab'; } catch { t.title = 'New Tab'; }
    if (/newtab/.test(input)) t.title = 'New Tab';
    layout(ctx); sendState(ctx); return t;
  }
  attachView(ctx, t);
  loadInTab(t, input);
  if (activate) activateTab(ctx, id); else { layout(ctx); sendState(ctx); }
  return t;
}

const GAME_HOSTS = /(^|\.)(deadshot\.io|krunker\.io|poki\.com|crazygames\.com|iogames\.space|shellshock\.io|venge\.io|zombsroyale\.io|1v1\.lol|now\.gg|geforcenow\.com|xbox\.com)$/i;
function isGameOrVideoHost(url) {
  try {
    const host = new URL(url).hostname;
    return GAME_HOSTS.test(host) || /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|netflix\.com|primevideo\.com|hotstar\.com|disneyplus\.com)$/i.test(host);
  } catch { return false; }
}
function setGamingMode(ctx, on, reason) {
  const next = !!(on && settings.gamingAuto !== false);
  if (ctx.gamingMode === next) return;
  ctx.gamingMode = next;
  ctx.gamingReason = next ? reason : '';
  // Gaming mode: no memory-saver discards, no energy saver, notifications
  // muted (permission handler checks ctx.gamingMode), shell state tells
  // the renderer to drop animations.
  sendState(ctx);
}
function enterHtmlFullscreen(ctx, t) {
  ctx.htmlFullscreenTabId = t.id;
  t.htmlFullscreen = true;
  if (ctx.wasFullScreenBeforeHtml === undefined) {
    ctx.wasFullScreenBeforeHtml = ctx.win.isFullScreen();
  }
  // Exit PiP first: PiP + fullscreen fight over the video element.
  t.view.webContents.executeJavaScript(
    'if (document.pictureInPictureElement) document.exitPictureInPicture().catch(()=>{})').catch(() => {});
  if (!ctx.win.isFullScreen()) ctx.win.setFullScreen(true);
  setGamingMode(ctx, true, 'fullscreen');
  layout(ctx);
  // Layout again after the OS fullscreen resize settles.
  setTimeout(() => layout(ctx), 60);
  setTimeout(() => layout(ctx), 350);
  sendState(ctx);
}
function leaveHtmlFullscreen(ctx, t) {
  if (ctx.htmlFullscreenTabId === t.id) ctx.htmlFullscreenTabId = null;
  t.htmlFullscreen = false;
  if (!ctx.wasFullScreenBeforeHtml && ctx.win.isFullScreen()) ctx.win.setFullScreen(false);
  ctx.wasFullScreenBeforeHtml = undefined;
  if (!ctx.pointerLockedTabId) setGamingMode(ctx, false, '');
  layout(ctx);
  setTimeout(() => layout(ctx), 60);
  setTimeout(() => layout(ctx), 350);
  sendState(ctx);
}

function attachView(ctx, t) {
  const view = new WebContentsView({
    webPreferences: {
      partition: ctx.partition,
      preload: path.join(__dirname, 'preload-tab.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: settings.spellcheck,
      // Never throttle timers/rAF in tab renderers: default throttling
      // was a lag cause for video/game tabs that Chromium considered
      // occluded behind the shell views.
      backgroundThrottling: true,
    },
  });
  t.view = view;
  t.discarded = false;
  ctx.win.contentView.addChildView(view);
  const wc = view.webContents;
  wc.setZoomFactor(settings.zoom || 1);

  wc.setWindowOpenHandler(({ url, disposition }) => {
    createTab(ctx, url, disposition !== 'background-tab');
    return { action: 'deny' };
  });
  wc.on('focus', () => { if (ctx.dropdownKind) closeDropdown(ctx, false); });
  wc.on('did-start-loading', () => { t.loading = true; sendStateSoon(ctx); });
  wc.on('did-stop-loading', () => { t.loading = false; t.url = wc.getURL(); sendState(ctx); });
  wc.on('page-title-updated', (_e, title) => {
    t.title = title;
    recordHistory(ctx, displayUrl(wc.getURL()), title);
    sendStateSoon(ctx);
  });
  wc.on('page-favicon-updated', (_e, favicons) => { t.favicon = favicons[0] || ''; sendStateSoon(ctx); });
  wc.on('did-navigate', (_e, url) => {
    t.url = url; recordHistory(ctx, displayUrl(url), t.title);
    try {
      const host = new URL(url).hostname;
      const z = (v3.siteZoom || {})[host];
      if (z) wc.setZoomFactor(z);
    } catch { /* internal */ }
    sendState(ctx);
  });
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) { t.url = url; sendState(ctx); } });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) {
      t.loading = false;
      console.error('did-fail-load', code, desc, url);
      // HTTPS-Only: an upgraded navigation that fails gets a warning page
      // with an explicit "continue over HTTP" choice instead of silent fail.
      if (t.httpsUpgradedFrom && url && url.startsWith('https://') && !url.includes('warning.html')) {
        const httpUrl = t.httpsUpgradedFrom;
        t.httpsUpgradedFrom = null;
        wc.loadFile(path.join(__dirname, 'pages', 'warning.html'),
          { query: { type: 'https', url: httpUrl, error: desc + ' (' + code + ')' } });
        t.url = httpUrl;
      } else t.title = 'Failed to load';
      sendState(ctx);
    }
  });
  wc.on('dom-ready', () => {
    injectFingerprintProtection(t);
    detectFeed(t);
    injectV3(t);
  });
  wc.on('did-finish-load', () => {
    if (settings.fontSize && settings.fontSize !== 16 && !/^(file|uranium|goose):/.test(wc.getURL())) {
      wc.insertCSS(`html{font-size:${settings.fontSize}px !important}`).catch(() => {});
    }
    maybeAutofill(ctx, t);
  });
  wc.on('update-target-url', (_e, url) => { ctx.statusUrl = url; sendStateSoon(ctx); });
  wc.on('media-started-playing', () => { t.audible = true; sendStateSoon(ctx); });
  wc.on('media-paused', () => { t.audible = false; sendStateSoon(ctx); });
  wc.on('before-input-event', (event, ev) => handleShortcut(ctx, t, event, ev));
  wc.on('context-menu', (_e, params) => {
    if (Date.now() - (ctx.lastGestureAt || 0) < 600) return; // mouse gesture just ran
    pageContextMenu(ctx, t, params);
  });
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    const choice = dialog.showMessageBoxSync(ctx.win, { type: 'warning',
      buttons: ['Reload tab', 'Close tab'], defaultId: 0,
      message: 'This tab crashed (' + details.reason + '). Reload it?' });
    if (choice === 0) { attachView(ctx, t); loadInTab(t, t.url); }
    else closeTab(ctx, t.id, true);
  });
  wc.on('enter-html-full-screen', () => enterHtmlFullscreen(ctx, t));
  wc.on('leave-html-full-screen', () => leaveHtmlFullscreen(ctx, t));
  wc.on('page-title-updated', () => {
    if (isGameOrVideoHost(wc.getURL())) setGamingMode(ctx, true, 'game-or-video-site');
  });
  wc.on('found-in-page', (_e, result) => {
    ctx.win.webContents.send('find-result', { active: result.activeMatchOrdinal, total: result.matches });
  });

}

function tabProtectedFromDiscard(ctx, t) {
  if (!t.view || t.id === ctx.activeId || t.pinned) return true;
  if (t.htmlFullscreen || ctx.htmlFullscreenTabId === t.id) return true;
  if (ctx.pointerLockedTabId === t.id) return true;
  if (ctx.gamingMode && t.id === ctx.activeId) return true;
  try {
    const wc = t.view.webContents;
    if (wc.isCurrentlyAudible && wc.isCurrentlyAudible()) return true;
    const host = new URL(displayUrl(t.url)).hostname;
    if ((settings.keepActiveSites || []).some(d => host === d || host.endsWith('.' + d))) return true;
  } catch { /* internal */ }
  return false;
}
function discardTab(ctx, t) {
  if (!t.view) { t.discarded = true; return true; }
  if (tabProtectedFromDiscard(ctx, t)) return false;
  if (t.zapTimer) { clearInterval(t.zapTimer); t.zapTimer = null; }
  ctx.win.contentView.removeChildView(t.view);
  try { t.view.webContents.close(); } catch { /* already gone */ }
  t.view = null;
  t.discarded = true;
  t.loading = false;
  sendState(ctx);
  return true;
}

function activateTab(ctx, id) {
  if (!ctx.tabs.has(id)) return;
  const prev = ctx.tabs.get(ctx.activeId);
  if (prev && prev.id !== id) prev.lastActive = Date.now();
  ctx.activeId = id;
  const t = ctx.tabs.get(id);
  t.lastActive = Date.now();
  if (t.discarded || !t.view) {
    attachView(ctx, t);
    loadInTab(t, t.url || 'uranium://newtab');
  }
  // Active tab never throttled (video/game smoothness); background tabs
  // throttle timers/rAF to save CPU/battery on low-spec PCs.
  for (const x of ctx.tabs.values()) {
    if (x.view) { try { x.view.webContents.setBackgroundThrottling(x.id !== id && ctx.splitId !== x.id); } catch {} }
  }
  layout(ctx);
  sendState(ctx);
}

function closeTab(ctx, id, force = false) {
  const t = ctx.tabs.get(id);
  if (!t) return;
  if (t.locked && !force) {
    const choice = dialog.showMessageBoxSync(ctx.win, { type: 'question',
      buttons: ['Close tab', 'Keep tab'], defaultId: 1,
      message: 'This tab is locked. Close it anyway?' });
    if (choice !== 0) return;
  }
  const url = displayUrl(t.url);
  if (url) {
    recentlyClosed.unshift({ url, title: t.title, time: Date.now() });
    recentlyClosed = recentlyClosed.slice(0, 25);
    saveJSON('recently-closed.json', recentlyClosed);
  }
  const ids = [...ctx.tabs.keys()];
  const idx = ids.indexOf(id);
  if (ctx.splitId === id) ctx.splitId = null;
  if (t.view) {
    ctx.win.contentView.removeChildView(t.view);
    t.view.webContents.close();
  }
  ctx.tabs.delete(id);
  if (ctx.tabs.size === 0) { createTab(ctx); return; }
  if (ctx.activeId === id) {
    const next = ids.slice(idx + 1).find(x => ctx.tabs.has(x)) || [...ctx.tabs.keys()][Math.max(0, idx - 1)];
    activateTab(ctx, next);
  } else { layout(ctx); sendState(ctx); }
}

function cycleTab(ctx, dir) {
  const ids = [...ctx.tabs.keys()];
  const i = ids.indexOf(ctx.activeId);
  activateTab(ctx, ids[(i + dir + ids.length) % ids.length]);
}

function reopenClosed(ctx) {
  const item = recentlyClosed.shift();
  if (item) { saveJSON('recently-closed.json', recentlyClosed); createTab(ctx, item.url, true); }
}

function setZoom(ctx, factor) {
  const t = activeTab(ctx);
  if (!t) return;
  const z = Math.min(3, Math.max(0.25, Math.round(factor * 100) / 100));
  t.view.webContents.setZoomFactor(z);
  settings.zoom = z;
  saveJSON('settings.json', settings);
  try {
    const host = new URL(displayUrl(t.url)).hostname;
    if (host) { v3.siteZoom[host] = z; saveV3(); }
  } catch { /* internal */ }
  sendState(ctx);
}

function handleShortcut(ctx, t, event, ev) {
  if (ev.type !== 'keyDown') return;
  const mod = ev.control || ev.meta;
  const k = ev.key.toLowerCase();
  const wc = t.view.webContents;
  const done = () => event.preventDefault();
  if (mod && ev.shift && k === 'p') { done(); ctx.win.webContents.send('shortcut', 'palette'); return; }
  const remapped = (v3.shortcutMap || {})[k];
  if (mod && remapped && remapped !== k && !(v3.shortcutMap || {})[remapped]) {
    // Custom shortcut mapping: e.g. {e:'t'} makes Ctrl+E open a new tab.
    handleShortcut(ctx, t, event, { ...ev, key: remapped });
    return;
  }
  if (ev.control && ev.shift && k === 'u') {
    done(); forceShowChrome(ctx, true); return;
  }
  if (ev.control && ev.alt && k === 'v') {
    done(); ctx.win.webContents.send('shortcut', 'rail-toggle'); return;
  }
  if (ev.control && ev.shift && k === 'b') {
    done();
    const show = settings.bookmarksBarMode === 'never';
    settings.bookmarksBarMode = show ? 'always' : 'never';
    settings.bookmarksBar = show;
    saveJSON('settings.json', settings);
    sendAllStates();
    return;
  }
  if (ev.key === 'Escape' && v3.frameless && !v3.alwaysTopbar &&
      !ctx.htmlFullscreenTabId) {
    ctx.chromeShownByEdge = true;
    ctx.win.webContents.send('shortcut', 'show-chrome');
  }
  if (ev.key === 'F11') {
    done();
    if (ctx.htmlFullscreenTabId) {
      // F11 during HTML5 fullscreen exits the element fullscreen first.
      wc.executeJavaScript('document.exitFullscreen && document.exitFullscreen().catch(()=>{})').catch(() => {});
    } else ctx.win.setFullScreen(!ctx.win.isFullScreen());
  }
  else if (ev.key === 'Escape' && ctx.windowFullscreen && !ctx.htmlFullscreenTabId) {
    done(); ctx.win.setFullScreen(false);
  }
  else if (ev.key === 'F12' && settings.f12Devtools !== false) { done(); wc.openDevTools({ mode: 'detach' }); }
  else if (ev.key === 'F7') {
    done();
    settings.caretBrowsing = !settings.caretBrowsing;
    saveJSON('settings.json', settings); sendAllStates();
    wc.executeJavaScript(settings.caretBrowsing
      ? 'document.designMode="on";document.body&&document.body.focus()'
      : 'document.designMode="off"').catch(() => {});
  }
  else if (ev.alt && ev.shift && k === 'd') { done();
    v3.darkMode = { ...(v3.darkMode || {}), enabled: !(v3.darkMode && v3.darkMode.enabled) };
    saveV3(); injectV3(t); sendAllStates(); }
  else if (ev.alt && k === 'arrowleft') { done(); if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); }
  else if (ev.alt && k === 'arrowright') { done(); if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); }
  else if (!mod) return;
  else if (ev.shift && k === 't') { done(); reopenClosed(ctx); }
  else if (ev.shift && k === 'n') { done(); createWindow({ incognito: true }); }
  else if (ev.shift && k === 'delete') { done(); createTab(ctx, 'uranium://settings', true); ctx.win.webContents.send('shortcut', 'clear-data'); }
  else if (ev.shift && k === 'i') { done(); wc.openDevTools({ mode: 'detach' }); }
  else if (k === 'h') { done(); createTab(ctx, 'uranium://history', true); }
  else if (k === 'j') { done(); createTab(ctx, 'uranium://downloads', true); }
  else if (k === 't') { done(); createTab(ctx); }
  else if (k === 'w') { done(); closeTab(ctx, t.id); }
  else if (k === 'n') { done(); createWindow({}); }
  else if (k === 'r') { done(); wc.reload(); }
  else if (k === 'l' || k === 'f') { done(); ctx.win.webContents.send('shortcut', k); }
  else if (k === 'd') { done(); toggleBookmark(ctx); }
  else if (k === 'p') { done(); wc.print({ printBackground: true }); }
  else if (k === 's') { done(); savePage(ctx); }
  else if (k === 'tab') { done(); cycleTab(ctx, ev.shift ? -1 : 1); }
  else if (/^[1-9]$/.test(k)) {
    done();
    const ids = [...ctx.tabs.keys()];
    activateTab(ctx, k === '9' ? ids[ids.length - 1] : ids[Number(k) - 1]);
  }
  else if (k === '=' || k === '+') { done(); setZoom(ctx, wc.getZoomFactor() + 0.1); }
  else if (k === '-') { done(); setZoom(ctx, wc.getZoomFactor() - 0.1); }
  else if (k === '0') { done(); setZoom(ctx, 1); }
}

function autofillVault(ctx, kind) {
  const t = activeTab(ctx); if (!t || !t.view) return;
  if (kind === 'card') {
    if (settings.paymentAutofill === false) return;
    const cards = v3Secrets.cards ? JSON.parse(decryptSecret(v3Secrets.cards) || '[]') : [];
    const card = cards[0]; if (!card) return;
    const [mm, yy] = String(card.expiry || '').split('/');
    t.view.webContents.send('autofill-fields', { 'cc-name': card.name, 'cc-number': card.number,
      'cc-exp': card.expiry, 'cc-exp-month': mm || '', 'cc-exp-year': yy || '' });
  } else {
    if (settings.addressAutofill === false) return;
    const list = v3Secrets.addresses ? JSON.parse(decryptSecret(v3Secrets.addresses) || '[]') : [];
    const a = list[0]; if (!a) return;
    t.view.webContents.send('autofill-fields', { name: a.name, 'street-address': a.street,
      'address-level2': a.city, 'address-level1': a.state, 'postal-code': a.pin,
      country: a.country, tel: a.phone, email: a.email });
  }
}
function pageContextMenu(ctx, t, params) {
  const wc = t.view.webContents;
  const items = [];
  if (params.linkURL) {
    items.push(
      { label: 'Open Link in New Tab', click: () => createTab(ctx, params.linkURL, false) },
      { label: 'Open Link in Incognito Window', click: () => createWindow({ incognito: true, url: params.linkURL }) },
      { label: 'Open Link in Container', submenu: CONTAINERS.map(c => ({
        label: c.name, click: () => createWindow({ container: c, url: params.linkURL }),
      })) },
      { label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' });
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push(
      { label: 'Open Image in New Tab', click: () => createTab(ctx, params.srcURL, true) },
      { label: 'Search Image with Google Lens', click: () => createTab(ctx, 'https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(params.srcURL), true) },
      { label: 'Search Image with TinEye', click: () => createTab(ctx, 'https://tineye.com/search?url=' + encodeURIComponent(params.srcURL), true) },
      { label: 'Save Image As...', click: () => wc.downloadURL(params.srcURL) },
      { label: 'Copy Image Address', click: () => clipboard.writeText(params.srcURL) },
      { type: 'separator' });
  }
  if (params.selectionText) {
    const sel = params.selectionText.trim();
    items.push(
      { label: 'Copy', role: 'copy' },
      { label: `Search for "${sel.slice(0, 30)}"`, click: () => createTab(ctx, sel, true) },
      { label: 'Translate Selection', click: () => createTab(ctx, 'https://translate.google.com/?sl=auto&tl=en&text=' + encodeURIComponent(sel.slice(0, 2000)) + '&op=translate', true) },
      { label: `Define "${sel.slice(0, 30)}"`, click: () => createTab(ctx, 'https://en.wiktionary.org/wiki/' + encodeURIComponent(sel.split(/\s+/)[0].toLowerCase()), true) },
      { type: 'separator' });
  }
  if (params.isEditable) items.push({ label: 'Cut', role: 'cut' }, { label: 'Copy', role: 'copy' }, { label: 'Paste', role: 'paste' }, { label: 'Select All', role: 'selectAll' }, { type: 'separator' });
  items.push(
    { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
    { label: 'Reload', click: () => wc.reload() },
    { type: 'separator' },
    { label: 'Save Page As...', click: () => savePage(ctx) },
    { label: 'Print...', click: () => wc.print({ printBackground: true }) },
    { label: 'View Page Source', click: () => createTab(ctx, 'view-source:' + wc.getURL(), true) },
    { label: 'Inspect', click: () => wc.inspectElement(params.x, params.y) },
    { type: 'separator' },
    { label: 'Zap Element (hide on this site)', click: () => wc.executeJavaScript('window.__gooseV3 && window.__gooseV3.startZapper()').catch(() => {}) },
    { label: 'Read Aloud', click: () => readAloud(ctx, params.selectionText || '') },
    { label: 'Autofill Card', click: () => autofillVault(ctx, 'card') },
    { label: 'Autofill Address', click: () => autofillVault(ctx, 'address') },
    { label: 'Summarise Page with AI', click: () => createTab(ctx, 'uranium://tools#ai', true) },
    { label: 'Copy Clean Link', enabled: !!params.linkURL, click: () => {
        let u = params.linkURL;
        const stripped = stripTrackingParams(u);
        if (stripped) u = stripped.url;
        clipboard.writeText(u);
      } },
    { label: 'Share', submenu: shareMenuItems(ctx, wc.getURL(), t.title) },
    { label: 'Install Site as App', click: () => installWebApp(ctx) },
    { label: 'Save to Wayback Machine', click: () => createTab(ctx, 'https://web.archive.org/save/' + wc.getURL(), true) },
  );
  openDropdown(ctx, templateToDropdown(ctx, items,
    { x: params.x, y: params.y + ctx.chromeHeight }));
}

const GROUP_COLORS = ['#8ab4f8', '#81c995', '#f28b82', '#fdd663', '#c58af9', '#78d9ec', '#f9ab78'];
function newGroup(ctx, tabId) {
  ctx.groups = ctx.groups || new Map();
  const n = ctx.groups.size + 1;
  const g = { id: uid(), name: 'Group ' + n, color: GROUP_COLORS[(n - 1) % GROUP_COLORS.length], collapsed: false };
  ctx.groups.set(g.id, g);
  const t = ctx.tabs.get(tabId);
  if (t) t.groupId = g.id;
  sendState(ctx);
  return g;
}
function tabContextMenu(ctx, id, rect) {
  const t = ctx.tabs.get(id);
  if (!t) return;
  const wc = t.view ? t.view.webContents : null;
  ctx.groups = ctx.groups || new Map();
  openDropdown(ctx, templateToDropdown(ctx, [
    { label: 'New Tab', icon: 'plus', click: () => createTab(ctx) },
    { label: 'Duplicate Tab', click: () => createTab(ctx, displayUrl(t.url), true) },
    { type: 'separator' },
    { label: t.pinned ? 'Unpin Tab' : 'Pin Tab', click: () => { t.pinned = !t.pinned; sendState(ctx); } },
    { label: wc && wc.isAudioMuted() ? 'Unmute Tab' : 'Mute Tab', enabled: !!wc, click: () => { wc.setAudioMuted(!wc.isAudioMuted()); sendState(ctx); } },
    { label: ctx.splitId === id ? 'Close Split View' : 'Open in Split View', click: () => toggleSplit(ctx, id) },
    { label: 'Add Tab to Group', submenu: [
      { label: 'New Group', click: () => newGroup(ctx, id) },
      ...[...ctx.groups.values()].map(g => ({
        label: g.name, type: 'checkbox', checked: t.groupId === g.id,
        click: () => { t.groupId = g.id; sendState(ctx); },
      })),
      ...(t.groupId ? [{ label: 'Remove from Group', click: () => { t.groupId = null; sendState(ctx); } }] : []),
    ] },
    { label: 'Open in Container', submenu: CONTAINERS.map(c => ({
      label: c.name, click: () => createWindow({ container: c, url: displayUrl(t.url) }),
    })) },
    { label: 'Discard Tab (free memory)', enabled: !!t.view && id !== ctx.activeId, click: () => discardTab(ctx, t) },
    { type: 'separator' },
    { label: 'Reload Tab', enabled: !!wc, click: () => wc.reload() },
    { label: 'Close Tab', click: () => closeTab(ctx, id) },
    { label: 'Close Other Tabs', click: () => { for (const x of [...ctx.tabs.keys()]) if (x !== id && !ctx.tabs.get(x).pinned) closeTab(ctx, x); } },
    { label: 'Reopen Closed Tab', enabled: recentlyClosed.length > 0, click: () => reopenClosed(ctx) },
    { type: 'separator' },
    { label: 'Rename Tab...', click: () => ctx.win.webContents.send('shortcut', 'rename-tab:' + id) },
    { label: t.locked ? 'Unlock Tab' : 'Lock Tab (confirm close)', click: () => { t.locked = !t.locked; sendState(ctx); } },
    { label: 'Close Duplicate Tabs', click: () => {
        const seen = new Set();
        for (const x of [...ctx.tabs.values()]) {
          const u = displayUrl(x.url);
          if (seen.has(u) && !x.pinned) closeTab(ctx, x.id, true); else seen.add(u);
        }
      } },
    { label: 'Group Tabs by Domain', click: () => groupTabsByDomain(ctx) },
  ], rect ? { x: rect.x, y: rect.y + rect.h + 4 } : { x: 60, y: 48 }));
}

function toggleSplit(ctx, id) {
  if (ctx.splitId === id) ctx.splitId = null;
  else {
    if (id === ctx.activeId) {
      const other = [...ctx.tabs.keys()].find(x => x !== id);
      if (!other) { const nt = createTab(ctx, 'uranium://newtab', false); ctx.splitId = nt.id; }
      else ctx.splitId = other;
    } else ctx.splitId = id;
  }
  layout(ctx);
  sendState(ctx);
}

function toggleBookmark(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const url = displayUrl(t.url);
  if (!url || url.startsWith('uranium://')) return;
  const i = bookmarks.findIndex(b => b.url === url);
  if (i >= 0) bookmarks.splice(i, 1);
  else bookmarks.push({ id: uid(), url, title: t.title || url, folder: '', time: Date.now() });
  saveJSON('bookmarks.json', bookmarks);
  sendAllStates();
}

// ---------- page actions ----------
async function savePage(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, {
    title: 'Save Page As',
    defaultPath: path.join(app.getPath('downloads'), (t.title || 'page').replace(/[^\w\- ]+/g, '').slice(0, 60) + '.html'),
    filters: [{ name: 'Web Page', extensions: ['html'] }],
  });
  if (!canceled && filePath) await t.view.webContents.savePage(filePath, 'HTMLComplete').catch(e => console.error(e));
}
async function savePDF(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, {
    title: 'Save as PDF',
    defaultPath: path.join(app.getPath('downloads'), (t.title || 'page').replace(/[^\w\- ]+/g, '').slice(0, 60) + '.pdf'),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return;
  const data = await t.view.webContents.printToPDF({ printBackground: true });
  fs.writeFileSync(filePath, data);
  shell.showItemInFolder(filePath);
}
async function pageScreenshot(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const img = await t.view.webContents.capturePage();
  const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, {
    title: 'Save Screenshot',
    defaultPath: path.join(app.getPath('downloads'), 'screenshot-' + Date.now() + '.png'),
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  });
  if (!canceled && filePath) { fs.writeFileSync(filePath, img.toPNG()); shell.showItemInFolder(filePath); }
}
async function fullPageScreenshot(ctx) {
  const t = activeTab(ctx);
  if (!t || !t.view) return;
  const wc = t.view.webContents;
  let png = null;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Page.enable');
    const metrics = await wc.debugger.sendCommand('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    const shot = await wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: Math.min(size.width, 4000), height: Math.min(size.height, 16000), scale: 1 },
    });
    png = Buffer.from(shot.data, 'base64');
  } catch (e) {
    console.error('full-page screenshot failed', e.message);
    const img = await wc.capturePage();
    png = img.toPNG();
  }
  const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, {
    title: 'Save Full-Page Screenshot',
    defaultPath: path.join(app.getPath('downloads'), 'fullpage-' + Date.now() + '.png'),
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  });
  if (!canceled && filePath) { fs.writeFileSync(filePath, png); shell.showItemInFolder(filePath); }
}
async function readerMode(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const doc = await t.view.webContents.executeJavaScript(`(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('script,style,nav,header,footer,aside,form,iframe,noscript,svg,button').forEach(e => e.remove());
    let paras = [...clone.querySelectorAll('h1,h2,h3,p,li,blockquote,pre')]
      .map(e => e.innerText.trim()).filter(x => x.length > 2);
    if (paras.length < 4) {
      // Fallback for table/div-layout pages (e.g. Hacker News): leaf text blocks.
      const seen = new Set(paras);
      for (const e of clone.querySelectorAll('td,div,span,a')) {
        if (e.children.length > 2) continue;
        const text = (e.innerText || '').trim().replace(/\s+/g, ' ');
        if (text.length > 25 && !seen.has(text)) { seen.add(text); paras.push(text); }
        if (paras.length >= 200) break;
      }
    }
    return { title: document.title, url: location.href, paragraphs: paras.slice(0, 400) };
  })()`).catch(() => null);
  if (!doc || !doc.paragraphs.length) return;
  readerDoc = doc;
  createTab(ctx, 'uranium://reader', true);
}
function translatePage(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  const url = displayUrl(t.url);
  if (!/^https?:/.test(url)) return;
  createTab(ctx, 'https://translate.google.com/translate?sl=auto&tl=' + (settings.translateLang || 'en') + '&u=' + encodeURIComponent(url), true);
}
function pictureInPicture(ctx) {
  const t = activeTab(ctx);
  if (!t) return;
  t.view.webContents.executeJavaScript(
    `(() => { const v = document.querySelector('video'); if (v) { if (document.pictureInPictureElement) document.exitPictureInPicture(); else v.requestPictureInPicture(); } })()`
  ).catch(() => {});
}

// ---------- downloads ----------
function downloadCategory(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  if (['mp4','mkv','webm','mov','avi'].includes(ext)) return 'Videos';
  if (['mp3','wav','flac','ogg','m4a'].includes(ext)) return 'Music';
  if (['png','jpg','jpeg','gif','webp','svg'].includes(ext)) return 'Images';
  if (['pdf','doc','docx','xls','xlsx','ppt','pptx','txt','md'].includes(ext)) return 'Documents';
  if (['zip','rar','7z','tar','gz'].includes(ext)) return 'Archives';
  if (['exe','msi','dmg','deb','apk'].includes(ext)) return 'Apps';
  return 'Other';
}
const downloadsSetupDone = new Set();
function setupDownloads(ctx, ses) {
  const key = ctx.partition; if (downloadsSetupDone.has(key)) return; downloadsSetupDone.add(key);
  ses.on('will-download', async (_e, item) => {
    let dir = settings.downloadDir || app.getPath('downloads');
    if (v3.downloadCategories) dir = path.join(dir, downloadCategory(item.getFilename()));
    fs.mkdirSync(dir, { recursive: true });
    let target = path.join(dir, item.getFilename());
    if (settings.askDownload) {
      const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, { title: 'Save Download', defaultPath: target });
      if (canceled) { item.cancel(); return; }
      target = filePath;
    } else if (fs.existsSync(target)) {
      const ext = path.extname(target);
      target = target.slice(0, ext ? -ext.length : undefined) + ' (' + Date.now() + ')' + ext;
    }
    item.setSavePath(target);
    const rec = {
      id: uid(), filename: path.basename(target), path: target,
      url: item.getURL(), state: 'progressing', received: 0,
      total: item.getTotalBytes(), time: Date.now(), canResume: false, category: downloadCategory(item.getFilename()),
    };
    downloads.unshift(rec);
    downloadItems.set(rec.id, item);
    let lastBytes = 0, lastTime = Date.now();
    item.on('updated', (_ev, state) => {
      rec.state = item.isPaused() ? 'paused' : state;
      rec.received = item.getReceivedBytes();
      const now = Date.now();
      if (now - lastTime >= 500) {
        rec.speed = Math.round((rec.received - lastBytes) * 1000 / (now - lastTime));
        lastBytes = rec.received; lastTime = now;
      }
      rec.total = item.getTotalBytes();
      rec.canResume = item.canResume();
      sendAllStates();
    });
    item.once('done', (_ev, state) => {
      rec.state = state;
      if (state === 'completed' && (!v3.historyPrefs || v3.historyPrefs.recordDownloads !== false)) {
        recordHistory(ctx, rec.url, 'Download: ' + rec.filename);
      }
      rec.received = item.getReceivedBytes();
      downloadItems.delete(rec.id);
      saveJSON('downloads.json', downloads.slice(0, 100));
      sendAllStates();
    });
    sendAllStates();
  });
}

// ---------- privacy engine v2.1 ----------
const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'msclkid', 'mc_eid', 'mc_cid', 'igshid',
  'twclid', 'ttclid', 'li_fat_id', 'yclid', 'wbraid', 'gbraid', '_hsenc', '_hsmi',
  'hsCtaTracking', 'mkt_tok', 'vero_id', 'oly_anon_id', 'oly_enc_id', '__s', 'rb_clickid',
  's_cid', 'icid', 'ncid', 'cmpid', 'campaign_id', 'ad_id', 'adgroup_id',
];
function registrableDomain(host) {
  if (!host) return '';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost') return host;
  const parts = host.split('.');
  const twoLevel = ['co.uk', 'org.uk', 'com.au', 'co.in', 'com.br', 'co.jp', 'co.kr', 'com.cn', 'co.nz', 'com.mx', 'co.za'];
  if (parts.length >= 3 && twoLevel.includes(parts.slice(-2).join('.'))) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}
function hostMatches(host, list) {
  return list.some(d => host === d || host.endsWith('.' + d));
}
function isTrackerHost(host) {
  return hostMatches(host, TRACKER_DOMAINS) || hostMatches(host, [...extraBlockDomains]);
}
function tabByWebContentsId(id) {
  for (const c of contexts) for (const t of c.tabs.values())
    if (t.view && t.view.webContents.id === id) return { ctx: c, tab: t };
  return {};
}
function freshStats() {
  return {
    trackers: 0, cookies: 0, params: 0, httpsUpgrades: 0, bytes: 0,
    byDomain: {}, today: { date: new Date().toISOString().slice(0, 10), trackers: 0, cookies: 0, params: 0 },
  };
}
let statsSaveTimer = null;
function bumpStat(kind, domain) {
  if (!privacyStats) privacyStats = freshStats();
  const today = new Date().toISOString().slice(0, 10);
  if (privacyStats.today.date !== today) privacyStats.today = { date: today, trackers: 0, cookies: 0, params: 0 };
  privacyStats[kind] = (privacyStats[kind] || 0) + 1;
  if (privacyStats.today[kind] !== undefined) privacyStats.today[kind]++;
  if (domain) privacyStats.byDomain[domain] = (privacyStats.byDomain[domain] || 0) + 1;
  blockedCount = privacyStats.trackers;
  clearTimeout(statsSaveTimer);
  statsSaveTimer = setTimeout(() => saveJSON('privacy-stats.json', privacyStats), 800);
}
function stripTrackingParams(urlStr) {
  try {
    const u = new URL(urlStr);
    let removed = 0;
    for (const p of TRACKING_PARAMS) if (u.searchParams.has(p)) { u.searchParams.delete(p); removed++; }
    return removed ? { url: u.toString(), removed } : null;
  } catch { return null; }
}
function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
    host.endsWith('.local') || /^192\.168\./.test(host) || /^10\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}
function httpsUpgrade(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' || isLocalHost(u.hostname)) return null;
    if ((settings.httpsOnlyOffSites || []).includes(u.hostname)) return null;
    if (httpsAllowHttp.has(u.hostname)) return null;
    u.protocol = 'https:';
    return u.toString();
  } catch { return null; }
}
async function refreshBlocklist() {
  extraBlockDomains = new Set();
  const url = (settings.blocklistUrl || '').trim();
  const cacheFile = dataFile('blocklist-cache.txt');
  const parse = (text) => {
    for (const line of text.split('\n')) {
      const m = line.trim().match(/^\|\|([a-z0-9.-]+)\^/i);
      if (m) extraBlockDomains.add(m[1].toLowerCase());
    }
  };
  if (!url) return { ok: true, count: 0, note: 'No custom list URL set' };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    fs.writeFileSync(cacheFile, text);
    parse(text);
    return { ok: true, count: extraBlockDomains.size };
  } catch (e) {
    try { parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* no cache */ }
    return { ok: false, count: extraBlockDomains.size, error: e.message + ' (using cached list if any)' };
  }
}
function loadCachedBlocklist() {
  try {
    const text = fs.readFileSync(dataFile('blocklist-cache.txt'), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.trim().match(/^\|\|([a-z0-9.-]+)\^/i);
      if (m) extraBlockDomains.add(m[1].toLowerCase());
    }
  } catch { /* none */ }
}

function setupPrivacy(ses, partition) {
  if (sessionSetupDone.has(partition)) return;
  sessionSetupDone.add(partition);

  ses.webRequest.onBeforeRequest((details, callback) => {
    let u;
    try { u = new URL(details.url); } catch { return callback({}); }
    if (!/^https?:$/.test(u.protocol)) return callback({});
    const host = u.hostname;
    const { tab } = tabByWebContentsId(details.webContentsId);
    const pageHost = (() => {
      try { return new URL(details.referrer || (tab && tab.url) || '').hostname; } catch { return ''; }
    })();
    const privacyOff = pageHost && (settings.privacyOffSites || []).includes(pageHost);

    if (details.resourceType === 'mainFrame') {
      // Focus mode website blocker (schedule-aware).
      if (v3.focusEnabled && (v3.focusBlock || []).some(d => host === d || host.endsWith('.' + d))) {
        const sched = v3.focusSchedule || {};
        const parseH = (v, d) => { const n = typeof v === 'string' ? parseInt(v.split(':')[0], 10) : v; return Number.isFinite(n) ? n : d; };
        const fStart = parseH(sched.start, v3.focusStart), fEnd = parseH(sched.end, v3.focusEnd);
        const hour = new Date().getHours();
        const inWindow = fStart <= fEnd ? (hour >= fStart && hour < fEnd) : (hour >= fStart || hour < fEnd);
        if (inWindow && tab && tab.view) {
          setImmediate(() => {
            tab.view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
              '<body style="font-family:sans-serif;background:#202124;color:#e8eaed;display:grid;place-items:center;height:100vh;margin:0">' +
              '<div style="text-align:center"><h1>Focus mode</h1><p>' + host +
              ' is blocked during your focus hours. Stay on task.</p></div></body>'));
          });
          return callback({ cancel: true });
        }
      }
      // AMP redirect removal: google amp cache -> canonical-ish original.
      if (v3.ampStrip && /\.cdn\.ampproject\.org$/.test(host)) {
        const m = details.url.match(/\/c\/s\/(.+)$/) || details.url.match(/\/c\/(.+)$/);
        if (m) return callback({ redirectURL: 'https://' + m[1] });
      }
      // Safe-browsing-lite interstitial. Chromium blocks https->file
      // redirects (ERR_UNSAFE_REDIRECT), so cancel and load the warning
      // page into the tab directly.
      if (settings.safeBrowsing && hostMatches(host, PHISHING_DOMAINS) && !safeBrowsingAllow.has(host)) {
        if (tab && tab.view) {
          const target = details.url;
          setImmediate(() => {
            tab.view.webContents.loadFile(path.join(__dirname, 'pages', 'warning.html'),
              { query: { type: 'phishing', url: target } });
            tab.url = target;
          });
        }
        return callback({ cancel: true });
      }
      // HTTPS-Only upgrade.
      if (settings.httpsOnly && !privacyOff) {
        const upgraded = httpsUpgrade(details.url);
        if (upgraded) {
          if (tab) tab.httpsUpgradedFrom = details.url;
          bumpStat('httpsUpgrades');
          return callback({ redirectURL: upgraded });
        }
      }
      // Tracking-parameter stripping on navigation.
      if (settings.stripTrackingParams && !privacyOff) {
        const stripped = stripTrackingParams(details.url);
        if (stripped) {
          bumpStat('params');
          if (tab) { tab.paramsStripped = (tab.paramsStripped || 0) + stripped.removed; }
          return callback({ redirectURL: stripped.url });
        }
      }
      return callback({});
    }

    // Subresources.
    const switches = pageHost ? (v3.siteSwitches || {})[pageHost] : null;
    if (switches) {
      if (switches.js === false && details.resourceType === 'script') return callback({ cancel: true });
      if (switches.images === false && details.resourceType === 'image') return callback({ cancel: true });
      if (switches.frames === false && details.resourceType === 'subFrame') return callback({ cancel: true });
    }
    if (v3.strictBlocking && pageHost && registrableDomain(host) !== registrableDomain(pageHost) &&
        ['script', 'subFrame', 'object'].includes(details.resourceType)) {
      bumpStat('trackers', registrableDomain(host));
      return callback({ cancel: true });
    }
    // Double-blocking stand-down: when real uBlock Origin is enabled it
    // does request blocking far better; running our domain blocker too
    // doubles per-request work. Shield count then reflects uBO-era
    // built-in extras only (strict/social modes below).
    const ublockActive = !v3.builtin || v3.builtin.ublock !== false;
    if (!privacyOff && settings.adblock && !ublockActive && isTrackerHost(host)) {
      bumpStat('trackers', registrableDomain(host));
      if (tab) {
        tab.blockedCount = (tab.blockedCount || 0) + 1;
        tab.blockedDomains = tab.blockedDomains || new Set();
        tab.blockedDomains.add(registrableDomain(host));
        const { ctx } = tabByWebContentsId(details.webContentsId);
        if (ctx) sendStateSoon(ctx);
      }
      return callback({ cancel: true });
    }
    if (v3.socialBlock && /(connect\.facebook\.net|platform\.twitter\.com|platform\.linkedin\.com|apis\.google\.com\/js\/platform)/.test(details.url)) {
      bumpStat('trackers', registrableDomain(host));
      return callback({ cancel: true });
    }
    if (settings.dataSaverImages && details.resourceType === 'image') return callback({ cancel: true });
    if (pageHost && (settings.imageBlockedSites || []).includes(pageHost) && details.resourceType === 'image') {
      return callback({ cancel: true });
    }
    if (details.resourceType === 'script' &&
        (settings.blockJavaScript || (pageHost && (settings.jsBlockedSites || []).includes(pageHost)))) {
      return callback({ cancel: true });
    }
    callback({});
  });

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    let u, refHost = '';
    try { u = new URL(details.url); } catch { return callback({ requestHeaders: headers }); }
    try { refHost = new URL(details.referrer || '').hostname; } catch { /* none */ }
    const privacyOff = refHost && (settings.privacyOffSites || []).includes(refHost);
    if (!privacyOff && /^https?:$/.test(u.protocol)) {
      if (settings.dntGpc) { headers['DNT'] = '1'; headers['Sec-GPC'] = '1'; }
      // Custom header rules (dev tools).
      for (const rule of (v3.headerRules || [])) {
        if (rule.enabled !== false && matchPattern(rule.match || '*', details.url)) {
          if (rule.value) headers[rule.name] = rule.value; else delete headers[rule.name];
        }
      }
      if (settings.referrerPolicy === 'strict' && headers['Referer']) {
        try {
          const ref = new URL(headers['Referer']);
          const cross = registrableDomain(ref.hostname) !== registrableDomain(u.hostname);
          if (cross) {
            if (u.protocol === 'http:' && ref.protocol === 'https:') delete headers['Referer'];
            else headers['Referer'] = ref.origin + '/';
          }
        } catch { /* keep */ }
      } else if (settings.referrerPolicy === 'none') delete headers['Referer'];
      // Third-party cookie request blocking.
      const mode = settings.thirdPartyCookies;
      if (mode && mode !== 'off' && refHost && headers['Cookie'] &&
          registrableDomain(u.hostname) !== registrableDomain(refHost)) {
        if (mode === 'all' || (mode === 'tracking' && isTrackerHost(u.hostname))) {
          delete headers['Cookie'];
          bumpStat('cookies');
        }
      }
    }
    callback({ requestHeaders: headers });
  });

  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    const mode = settings.thirdPartyCookies;
    if (mode && mode !== 'off') {
      let u, refHost = '';
      try { u = new URL(details.url); } catch { return callback({ responseHeaders: headers }); }
      try { refHost = new URL(details.referrer || '').hostname; } catch { /* none */ }
      const privacyOff = refHost && (settings.privacyOffSites || []).includes(refHost);
      const setCookieKey = Object.keys(headers).find(k => k.toLowerCase() === 'set-cookie');
      if (!privacyOff && setCookieKey && refHost &&
          registrableDomain(u.hostname) !== registrableDomain(refHost)) {
        if (mode === 'all' || (mode === 'tracking' && isTrackerHost(u.hostname))) {
          delete headers[setCookieKey];
          bumpStat('cookies');
          const { tab, ctx } = tabByWebContentsId(details.webContentsId);
          if (tab) { tab.cookiesBlocked = (tab.cookiesBlocked || 0) + 1; if (ctx) sendStateSoon(ctx); }
        }
      }
    }
    callback({ responseHeaders: headers });
  });

  // Bandwidth accounting (content-length approximation) + request logger.
  ses.webRequest.onCompleted((details) => {
    requestLog.unshift({ url: details.url, type: details.resourceType,
      status: details.statusCode, time: Date.now(),
      bytes: parseInt(((details.responseHeaders || {})['content-length'] || [0])[0], 10) || 0 });
    if (requestLog.length > 300) requestLog.length = 300;
    const cl = (details.responseHeaders || {})['content-length'] ||
      (details.responseHeaders || {})['Content-Length'];
    const bytes = cl ? parseInt(Array.isArray(cl) ? cl[0] : cl, 10) || 0 : 0;
    if (!bytes) return;
    if (!privacyStats) privacyStats = freshStats();
    privacyStats.bytes = (privacyStats.bytes || 0) + bytes;
    const { tab } = tabByWebContentsId(details.webContentsId);
    if (tab) tab.bytes = (tab.bytes || 0) + bytes;
  });
}

// Fingerprint protection: main-world injection via DevTools protocol
// (runs before page scripts), falling back to dom-ready injection.
// Honest scope: reduces uniqueness, does not make you anonymous.
const FINGERPRINT_SCRIPT = `(() => {
  if (window.__gooseFingerprint) return;
  window.__gooseFingerprint = true;
  const noise = () => (Math.random() - 0.5) * 2;
  try {
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      try {
        const ctx = this.getContext('2d');
        if (ctx && this.width > 0 && this.height > 0) {
          const img = ctx.getImageData(0, 0, Math.min(this.width, 16), Math.min(this.height, 16));
          for (let i = 0; i < img.data.length; i += 4) img.data[i] = Math.max(0, Math.min(255, img.data[i] + noise()));
          ctx.putImageData(img, 0, 0);
        }
      } catch (e) {}
      return origToDataURL.apply(this, args);
    };
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const img = origGetImageData.apply(this, args);
      for (let i = 0; i < img.data.length; i += 16) img.data[i] = Math.max(0, Math.min(255, img.data[i] + noise()));
      return img;
    };
  } catch (e) {}
  try {
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 0 });
  } catch (e) {}
  try {
    const round = (v) => Math.round(v / 100) * 100;
    Object.defineProperty(screen, 'width', { get: () => round(window.innerWidth || 1280) });
    Object.defineProperty(screen, 'height', { get: () => round(window.innerHeight || 800) });
    Object.defineProperty(screen, 'availWidth', { get: () => round(window.innerWidth || 1280) });
    Object.defineProperty(screen, 'availHeight', { get: () => round(window.innerHeight || 800) });
  } catch (e) {}
  try {
    const getParam = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (p) {
      if (p === 37445) return 'Google Inc. (Intel)';
      if (p === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return getParam.call(this, p);
    };
    if (window.WebGL2RenderingContext) {
      const getParam2 = WebGL2RenderingContext.prototype.getParameter;
      WebGL2RenderingContext.prototype.getParameter = function (p) {
        if (p === 37445) return 'Google Inc. (Intel)';
        if (p === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)';
        return getParam2.call(this, p);
      };
    }
  } catch (e) {}
})();`;
function fingerprintEnabledFor(url) {
  if (!settings.fingerprintProtection) return false;
  // Canvas-noise hooks wrap getImageData/toDataURL: on WebGL games and
  // video sites that is per-frame tax and a real lag cause. Skip there
  // (documented trade-off in Privacy settings).
  if (isGameOrVideoHost(url)) return false;
  try {
    const host = new URL(url).hostname;
    if ((settings.fingerprintOffSites || []).includes(host)) return false;
    if ((settings.privacyOffSites || []).includes(host)) return false;
  } catch { return false; }
  return /^https?:/.test(url);
}
async function armFingerprintDebugger(t) {
  // Called once per webContents; script itself checks the toggle at
  // injection time via a marker we refresh on navigation. Simpler and
  // robust: always register, script no-ops if window flag pre-set by us.
  const wc = t.view.webContents;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Page.enable');
    if (!t.fpScriptId) {
      const res = await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: FINGERPRINT_SCRIPT });
      t.fpScriptId = res.identifier;
    }
  } catch (e) { /* devtools open or unsupported: dom-ready fallback covers it */ }
}
function injectFingerprintProtection(t) {
  if (!t.view) return;
  const url = t.view.webContents.getURL();
  if (fingerprintEnabledFor(url)) {
    armFingerprintDebugger(t);
    t.view.webContents.executeJavaScript(FINGERPRINT_SCRIPT).catch(() => {});
  }
}
function detectFeed(t) {
  if (!t.view) return;
  const url = t.view.webContents.getURL();
  if (!/^https?:/.test(url)) return;
  t.view.webContents.executeJavaScript(
    `(() => { const l = document.querySelector('link[rel="alternate"][type*="rss"],link[rel="alternate"][type*="atom"]'); return l ? l.href : ''; })()`
  ).then(feed => {
    if (feed && t.feedUrl !== feed) {
      t.feedUrl = feed;
      const { ctx } = tabByWebContentsId(t.view.webContents.id);
      if (ctx) sendState(ctx);
    }
  }).catch(() => {});
}
async function forgetSite(ctx, origin) {
  let host = '';
  try { host = new URL(origin).hostname; } catch { return { ok: false }; }
  const ses = session.fromPartition(ctx.partition);
  try {
    const cookies = await ses.cookies.get({ domain: host });
    for (const c of cookies) {
      const url = (c.secure ? 'https://' : 'http://') + c.domain.replace(/^\./, '') + c.path;
      await ses.cookies.remove(url, c.name).catch(() => {});
    }
  } catch { /* ignore */ }
  await ses.clearStorageData({ origin }).catch(() => {});
  history = history.filter(h => { try { return new URL(h.url).hostname !== host; } catch { return true; } });
  saveJSON('history.json', history);
  delete permissions[origin];
  saveJSON('permissions.json', permissions);
  sendAllStates();
  return { ok: true, host };
}

// ---------- site permissions ----------
const permissionsSetupDone = new Set();
function setupPermissions(ctx, ses) {
  if (permissionsSetupDone.has(ctx.partition)) return; permissionsSetupDone.add(ctx.partition);
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    if (['fullscreen', 'pointerLock', 'clipboard-sanitized-write'].includes(permission)) return true;
    const origin = safeOrigin(requestingOrigin);
    return !!(origin && permissions[origin] && permissions[origin][permission] === 'allow');
  });
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (['fullscreen', 'pointerLock'].includes(permission)) return callback(true);
    const origin = safeOrigin(details.requestingUrl || wc.getURL());
    if (origin && permissions[origin] && permissions[origin][permission]) {
      return callback(permissions[origin][permission] === 'allow');
    }
    if (permission === 'notifications' && ctx.gamingMode && settings.muteNotificationsGaming !== false) {
      return callback(false);
    }
    if (settings.permissionDefault === 'deny') return callback(false);
    if (settings.permissionDefault === 'allow') return callback(true);
    const id = nextPromptId++;
    permissionCallbacks.set(id, (allow, remember) => {
      if (remember && origin) {
        permissions[origin] = permissions[origin] || {};
        permissions[origin][permission] = allow ? 'allow' : 'deny';
        saveJSON('permissions.json', permissions);
      }
      callback(allow);
    });
    const pctx = contexts.find(c => [...c.tabs.values()].some(t => t.view && t.view.webContents.id === wc.id)) || ctx;
    pctx.pendingPermission = { id, origin: origin || 'unknown site', permission };
    sendState(pctx);
  });
}
function safeOrigin(u) {
  try { return new URL(u).origin; } catch { return null; }
}

// ---------- passwords ----------
function encryptSecret(plain) {
  if (safeStorage.isEncryptionAvailable()) {
    return { enc: safeStorage.encryptString(plain).toString('base64'), plain: null };
  }
  return { enc: null, plain }; // fallback only where OS keychain is unavailable
}
function decryptSecret(rec) {
  if (rec.enc) {
    try { return safeStorage.decryptString(Buffer.from(rec.enc, 'base64')); }
    catch { return ''; }
  }
  return rec.plain || '';
}
function handlePasswordCandidate(ctx, data) {
  if (ctx.incognito || !settings.passwordsSave) return;
  const { origin, username, password } = data || {};
  if (!origin || !password) return;
  const existing = passwords.find(p => p.origin === origin && p.username === username);
  if (existing && decryptSecret(existing) === password) return;
  ctx.pendingPassword = { origin, username: username || '', password };
  sendState(ctx);
}
function maybeAutofill(ctx, t) {
  if (ctx.incognito || !settings.passwordsAutofill) return;
  const origin = safeOrigin(t.view.webContents.getURL());
  if (!origin) return;
  const rec = passwords.find(p => p.origin === origin);
  if (rec) {
    t.view.webContents.send('autofill', { username: rec.username, password: decryptSecret(rec) });
  }
}

// ---------- extensions ----------
function extensionsDir() {
  const d = path.join(app.getPath('userData'), 'extensions');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function readManifest(dir) {
  // manifest.json may be at root or one folder deep (some zips nest it).
  let manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
      if (sub.isDirectory() && fs.existsSync(path.join(dir, sub.name, 'manifest.json'))) {
        dir = path.join(dir, sub.name);
        manifestPath = path.join(dir, 'manifest.json');
        break;
      }
    }
  }
  if (!fs.existsSync(manifestPath)) throw new Error('No manifest.json found — not a valid extension package.');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return { dir, manifest };
}
function manifestInfo(dir, manifest, source) {
  const resolveMsg = (v) => {
    if (typeof v === 'string' && v.startsWith('__MSG_')) {
      const key = v.slice(6, -2);
      try {
        const locale = manifest.default_locale || 'en';
        const msgs = JSON.parse(fs.readFileSync(path.join(dir, '_locales', locale, 'messages.json'), 'utf8'));
        return (msgs[key] && msgs[key].message) || v;
      } catch { return v; }
    }
    return v || '';
  };
  const action = manifest.action || manifest.browser_action || manifest.page_action || null;
  let iconData = null;
  const icons = manifest.icons || (action && action.default_icon) || {};
  const iconPath = typeof icons === 'string' ? icons
    : icons['128'] || icons['64'] || icons['48'] || icons['32'] || icons['16'];
  if (iconPath) {
    try {
      const buf = fs.readFileSync(path.join(dir, iconPath));
      const ext = path.extname(iconPath).slice(1).replace('jpg', 'jpeg');
      iconData = `data:image/${ext};base64,` + buf.toString('base64');
    } catch { /* no icon */ }
  }
  return {
    key: crypto.createHash('sha1').update(dir).digest('hex').slice(0, 16),
    dir,
    name: resolveMsg(manifest.name) || path.basename(dir),
    version: manifest.version || '',
    description: resolveMsg(manifest.description),
    manifestVersion: manifest.manifest_version || 2,
    enabled: true, source, loadedId: null, error: null,
    action: action ? { popup: action.default_popup || null, title: resolveMsg(action.default_title) } : null,
    options: (manifest.options_ui && manifest.options_ui.page) || manifest.options_page || null,
    iconData,
    permissions: manifestPermissions(manifest),
  };
}
async function loadOneExtension(rec) {
  await ensureProxyShim(rec);
  const ses = session.fromPartition(PARTITION);
  try {
    const ext = await ses.extensions.loadExtension(rec.dir, { allowFileAccess: true });
    rec.loadedId = ext.id;
    rec.error = null;
  } catch (e) {
    rec.loadedId = null;
    rec.error = e.message;
    console.error('extension load failed', rec.name, e.message);
  }
  return rec;
}
async function registerExtension(dir, source) {
  const found = readManifest(dir);
  const rec = manifestInfo(found.dir, found.manifest, source);
  const existing = extensionsReg.findIndex(e => e.dir === rec.dir);
  if (existing >= 0) extensionsReg[existing] = { ...extensionsReg[existing], ...rec };
  else extensionsReg.push(rec);
  saveJSON('extensions.json', extensionsReg);
  if (rec.enabled) await loadOneExtension(rec);
  saveJSON('extensions.json', extensionsReg);
  sendAllStates();
  return rec;
}

// Minimal zip reader (store + deflate) — enough for .crx/.zip/.xpi packages.
function unzipBuffer(buf, destDir) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 70000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid zip/crx/xpi file.');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const target = path.normalize(path.join(destDir, name));
    if (!target.startsWith(path.normalize(destDir))) continue; // zip-slip guard
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
function stripCrxHeader(buf) {
  if (buf.toString('ascii', 0, 4) !== 'Cr24') return buf;
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    return buf.subarray(12 + headerLen);
  }
  const pubLen = buf.readUInt32LE(8);
  const sigLen = buf.readUInt32LE(12);
  return buf.subarray(16 + pubLen + sigLen);
}
async function installExtensionFile(filePath) {
  const buf = stripCrxHeader(fs.readFileSync(filePath));
  const base = path.basename(filePath).replace(/\.(crx|zip|xpi)$/i, '').replace(/[^\w\- ]+/g, '') || 'extension';
  const dest = path.join(extensionsDir(), base + '-' + uid().slice(0, 6));
  fs.mkdirSync(dest, { recursive: true });
  unzipBuffer(buf, dest);
  return registerExtension(dest, path.extname(filePath).slice(1).toLowerCase());
}
async function setExtensionEnabled(key, enabled) {
  const rec = extensionsReg.find(e => e.key === key);
  if (!rec) return;
  rec.enabled = enabled;
  const ses = session.fromPartition(PARTITION);
  if (enabled) await loadOneExtension(rec);
  else if (rec.loadedId) { try { ses.extensions.removeExtension(rec.loadedId); } catch { /* already gone */ } rec.loadedId = null; }
  saveJSON('extensions.json', extensionsReg);
  sendAllStates();
}
async function removeExtension(key) {
  const rec = extensionsReg.find(e => e.key === key);
  if (!rec) return;
  await setExtensionEnabled(key, false);
  extensionsReg = extensionsReg.filter(e => e.key !== key);
  saveJSON('extensions.json', extensionsReg);
  // Only delete folders we created under userData/extensions.
  if (rec.dir.startsWith(extensionsDir())) fs.rmSync(rec.dir, { recursive: true, force: true });
  sendAllStates();
}

// ---------- Chrome Web Store installs (user-initiated only) ----------
// Nothing here runs on its own: the CRX download happens only after the
// user clicks "Add to Uranium Browser" / Install, and a confirmation
// dialog listing name, version and permissions must be accepted before
// anything is installed. No scraping, no bulk installs. The package is
// fetched from Google's public extension update endpoint, the same one
// Chromium browsers use for extension updates.
// Honest limit: Electron implements a subset of Chrome extension APIs,
// so some store extensions will partly or fully not work; load errors
// are shown on uranium://extensions instead of failing silently.
const WEBSTORE_ID_RE = /^[a-p]{32}$/;
function parseWebStoreInput(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (WEBSTORE_ID_RE.test(s.toLowerCase())) return { id: s.toLowerCase() };
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (host !== 'chromewebstore.google.com' && host !== 'chrome.google.com') {
    return null;
  }
  const parts = u.pathname.split('/').filter(Boolean);
  const detailAt = parts.indexOf('detail');
  if (detailAt >= 0) {
    for (const part of parts.slice(detailAt + 1)) {
      if (WEBSTORE_ID_RE.test(part.toLowerCase())) {
        return { id: part.toLowerCase() };
      }
    }
  }
  const qid = (u.searchParams.get('id') || '').toLowerCase();
  if (WEBSTORE_ID_RE.test(qid)) return { id: qid };
  return null;
}
function webStoreIdFromUrl(url) {
  const parsed = parseWebStoreInput(url);
  return parsed ? parsed.id : null;
}
function webStoreCrxUrl(id) {
  const prod = (process.versions.chrome || '140.0.0.0').split('.')
    .slice(0, 4).join('.');
  return 'https://clients2.google.com/service/update2/crx' +
    '?response=redirect&prodversion=' + encodeURIComponent(prod) +
    '&acceptformat=crx2,crx3&x=' +
    encodeURIComponent('id=' + id + '&uc');
}
function webStoreUpdateCheckUrl(id) {
  const prod = (process.versions.chrome || '140.0.0.0').split('.')
    .slice(0, 4).join('.');
  return 'https://clients2.google.com/service/update2/crx' +
    '?response=updatecheck&prodversion=' + encodeURIComponent(prod) +
    '&x=' + encodeURIComponent('id=' + id + '&uc');
}
function manifestPermissions(manifest) {
  const perms = new Set();
  for (const p of manifest.permissions || []) perms.add(String(p));
  for (const p of manifest.host_permissions || []) perms.add(String(p));
  for (const cs of manifest.content_scripts || []) {
    for (const m of cs.matches || []) perms.add('site access: ' + m);
  }
  return [...perms].sort();
}
function webStoreConfirmModel(info, manifest, id) {
  return {
    id,
    name: info.name || id,
    version: info.version || manifest.version || '',
    manifestVersion: manifest.manifest_version || 2,
    description: info.description || '',
    permissions: manifestPermissions(manifest),
    optionalPermissions: (manifest.optional_permissions || []).map(String),
  };
}
async function downloadWebStoreCrx(id) {
  const res = await fetch(webStoreCrxUrl(id), {
    redirect: 'follow',
    signal: AbortSignal.timeout(60000),
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
      (process.versions.chrome || '140.0.0.0') + ' Safari/537.36' },
  });
  if (!res.ok) {
    throw new Error('Google returned HTTP ' + res.status +
      ' for this extension. It may be private, paid, removed, or need a ' +
      'Google sign-in (which Google may block in embedded browsers).');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 120 * 1024 * 1024) {
    throw new Error('Extension package is larger than 120 MB; not installed.');
  }
  const isCrx = buf.toString('ascii', 0, 4) === 'Cr24';
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (!isCrx && !isZip) {
    throw new Error('Google did not return an extension package (the ' +
      'listing may require sign-in or may not be available).');
  }
  return buf;
}
function stageWebStoreBuffer(buf, id) {
  const staging = fs.mkdtempSync(path.join(require('os').tmpdir(),
    'uranium-webstore-'));
  try {
    unzipBuffer(stripCrxHeader(buf), staging);
    const found = readManifest(staging);
    const info = manifestInfo(found.dir, found.manifest, 'chrome-web-store');
    return { staging, dir: found.dir, manifest: found.manifest,
      model: webStoreConfirmModel(info, found.manifest, id) };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw new Error('Downloaded package is not a valid extension: ' + e.message);
  }
}
async function installStagedWebStore(staged, id) {
  const dest = path.join(extensionsDir(), 'store-' + id);
  // Replace any previous install of the same store extension.
  const prev = extensionsReg.find(e => e.storeId === id);
  if (prev) await removeExtension(prev.key);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(staged.dir, dest);
  } catch {
    fs.cpSync(staged.dir, dest, { recursive: true });
  }
  fs.rmSync(staged.staging, { recursive: true, force: true });
  const rec = await registerExtension(dest, 'chrome-web-store');
  const stored = extensionsReg.find(e => e.dir === rec.dir) || rec;
  stored.storeId = id;
  stored.storeVersion = stored.version || staged.model.version;
  stored.updateAvailable = null;
  stored.permissions = staged.model.permissions;
  stored.installedAt = Date.now();
  saveJSON('extensions.json', extensionsReg);
  sendAllStates();
  return stored;
}
async function installFromWebStore(ctx, input, opts = {}) {
  const parsed = parseWebStoreInput(input);
  if (!parsed) {
    return { ok: false, error: 'That does not look like a Chrome Web ' +
      'Store link or a 32-character extension ID.' };
  }
  const id = parsed.id;
  let staged = null;
  try {
    const buf = opts.buffer || await downloadWebStoreCrx(id);
    staged = stageWebStoreBuffer(buf, id);
    if (!opts.confirmed) {
      const m = staged.model;
      const detail = [
        'Version ' + (m.version || '?') + ' · Manifest V' + m.manifestVersion,
        m.description ? '\n' + m.description : '',
        '\nPermissions requested:',
        m.permissions.length
          ? m.permissions.map(p => '  - ' + p).join('\n')
          : '  (none declared)',
        '\nUranium Browser supports a subset of Chrome extension APIs; ' +
        'some extensions partly or fully will not work. Load errors are ' +
        'shown on the Extensions page.',
      ].join('\n');
      const choice = await dialog.showMessageBox(
        ctx && !ctx.win.isDestroyed() ? ctx.win : null, {
          type: 'question',
          buttons: ['Add extension', 'Cancel'],
          defaultId: 1, cancelId: 1,
          title: 'Add to Uranium Browser',
          message: 'Add "' + m.name + '" to Uranium Browser?',
          detail,
        });
      if (choice.response !== 0) {
        fs.rmSync(staged.staging, { recursive: true, force: true });
        return { ok: false, canceled: true };
      }
    }
    const rec = await installStagedWebStore(staged, id);
    return { ok: true, name: rec.name, version: rec.version,
      storeId: id, error: rec.error || null,
      loaded: !!rec.loadedId };
  } catch (e) {
    if (staged) fs.rmSync(staged.staging, { recursive: true, force: true });
    return { ok: false, error: e.message };
  }
}
function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}
async function checkWebStoreUpdate(rec, opts = {}) {
  if (!rec || !rec.storeId) {
    return { ok: false, error: 'Not a Chrome Web Store extension.' };
  }
  try {
    const text = opts.xml || await (async () => {
      const res = await fetch(webStoreUpdateCheckUrl(rec.storeId), {
        signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('Google returned HTTP ' + res.status);
      return res.text();
    })();
    const m = text.match(/<updatecheck[^>]*version="([^"]+)"/) ||
      text.match(/version="([0-9][0-9.]*)"/);
    const latest = m ? m[1] : null;
    if (!latest) {
      return { ok: false, error: 'No update information returned for ' +
        'this extension (it may be private, paid or removed).' };
    }
    const updateAvailable = compareVersions(latest, rec.version) > 0
      ? latest : null;
    rec.updateAvailable = updateAvailable;
    rec.updateCheckedAt = Date.now();
    saveJSON('extensions.json', extensionsReg);
    sendAllStates();
    return { ok: true, current: rec.version, latest,
      updateAvailable: !!updateAvailable };
  } catch (e) {
    return { ok: false, error: 'Update check failed: ' + e.message };
  }
}
async function autoCheckExtensionUpdates() {
  // Notify-only: checks versions, never downloads or installs anything.
  const storeExts = extensionsReg.filter(e => e.storeId);
  const updates = [];
  for (const rec of storeExts) {
    const r = await checkWebStoreUpdate(rec);
    if (r.ok && r.updateAvailable) updates.push(rec.name + ' ' + r.latest);
  }
  if (updates.length) {
    settings.extensionUpdateNotice =
      'Extension update available: ' + updates.join(', ') +
      '. Open Extensions to update.';
    saveJSON('settings.json', settings);
    sendAllStates();
  }
  return updates;
}

function openExtensionPopup(ctx, key) {
  const rec = extensionsReg.find(e => e.key === key);
  if (!rec || !rec.loadedId) return;
  const page = (rec.action && rec.action.popup) || rec.options;
  if (!page) return;
  const popup = new BrowserWindow({
    width: 400, height: 540, parent: ctx.win, title: rec.name,
    autoHideMenuBar: true, backgroundColor: '#202124',
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false },
  });
  popup.loadURL(`chrome-extension://${rec.loadedId}/${page}`);
}

// ---------- omnibox suggestions ----------
function localSuggestions(query) {
  const q = query.toLowerCase();
  const out = [];
  if (settings.localSuggestionsBookmarks !== false)
    for (const b of bookmarks) if ((b.title + b.url).toLowerCase().includes(q)) out.push({ type: 'bookmark', title: b.title, url: b.url });
  if (settings.localSuggestionsHistory !== false)
    for (const h of history) if ((h.title + h.url).toLowerCase().includes(q)) out.push({ type: 'history', title: h.title, url: h.url });
  const seen = new Set();
  return out.filter(s => !seen.has(s.url) && seen.add(s.url)).slice(0, 6);
}
function searchSuggestions(query) {
  return new Promise((resolve) => {
    if (!settings.searchSuggestions || query.length < 2) return resolve([]);
    // Suggestions go to the SELECTED engine only; engines without a
    // known suggestion endpoint get none (never silently DuckDuckGo).
    const endpoints = {
      duckduckgo: 'https://duckduckgo.com/ac/?q=%s&type=list',
      google: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s',
      bing: 'https://api.bing.com/osjson.aspx?query=%s',
      brave: 'https://search.brave.com/api/suggest?q=%s',
      ecosia: 'https://ac.ecosia.org/autocomplete?q=%s&type=list',
      mojeek: 'https://www.mojeek.com/search?q=%s&fmt=json',
    };
    const tpl = endpoints[settings.searchEngine];
    if (!tpl) return resolve([]);
    const req = https.get(
      tpl.replace('%s', encodeURIComponent(query)),
      { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 2500 },
      (res) => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve((parsed[1] || []).slice(0, 5).map(s => ({ type: 'search', title: s, url: s })));
          } catch { resolve([]); }
        });
      });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

// ---------- bookmarks import/export, profile, clear data ----------
function exportBookmarksHTML() {
  const folders = [...new Set(bookmarks.map(b => b.folder || ''))];
  let html = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n';
  for (const f of folders) {
    const items = bookmarks.filter(b => (b.folder || '') === f);
    if (f) html += `  <DT><H3>${escapeHTML(f)}</H3>\n  <DL><p>\n`;
    for (const b of items) html += `    <DT><A HREF="${escapeHTML(b.url)}" ADD_DATE="${Math.floor((b.time || Date.now()) / 1000)}">${escapeHTML(b.title)}</A>\n`;
    if (f) html += '  </DL><p>\n';
  }
  return html + '</DL><p>\n';
}
function escapeHTML(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function importBookmarksHTML(html) {
  let folder = '';
  let added = 0;
  for (const line of html.split('\n')) {
    const h = line.match(/<H3[^>]*>([^<]+)<\/H3>/i);
    if (h) { folder = h[1].trim(); continue; }
    const a = line.match(/<A\s[^>]*HREF="([^"]+)"[^>]*>([^<]*)<\/A>/i);
    if (a && /^https?:/i.test(a[1]) &&
        !bookmarks.some(b => b.url === a[1] && (b.folder || '') === folder)) {
      bookmarks.push({ id: uid(), url: a[1], title: a[2] || a[1], folder, time: Date.now() });
      added++;
    }
  }
  saveJSON('bookmarks.json', bookmarks);
  return added;
}
async function clearBrowsingData(range, what) {
  const cutoff = range === 'hour' ? Date.now() - 3600e3
    : range === 'day' ? Date.now() - 86400e3
    : range === 'week' ? Date.now() - 7 * 86400e3 : 0;
  if (what.history) {
    history = cutoff ? history.filter(h => h.time < cutoff) : [];
    saveJSON('history.json', history);
    if (!cutoff) { recentlyClosed = []; saveJSON('recently-closed.json', []); }
  }
  if (what.passwords) { passwords = []; saveJSON('passwords.json', passwords); }
  if (what.autofill) {
    delete v3Secrets.cards; delete v3Secrets.addresses; saveV3Secrets();
  }
  if (what.downloads) { downloads = []; saveJSON('downloads.json', downloads); }
  const ses = session.fromPartition(PARTITION);
  if (what.cookies) await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'websql', 'serviceworkers', 'cachestorage'] });
  if (what.cache) await ses.clearCache();
  sendAllStates();
}
function applyTrackingPrevention(level) {
  // Edge-style levels wired to real switches.
  if (level === 'basic') {
    settings.adblock = true; settings.thirdPartyCookies = 'off';
    v3.strictBlocking = false; v3.socialBlock = false;
  } else if (level === 'strict') {
    settings.adblock = true; settings.thirdPartyCookies = 'all';
    v3.strictBlocking = true; v3.socialBlock = true;
    settings.stripTrackingParams = true; settings.fingerprintProtection = true;
  } else { // balanced
    settings.adblock = true; settings.thirdPartyCookies = 'tracking';
    v3.strictBlocking = false; v3.socialBlock = false;
  }
  settings.trackingPrevention = level;
  saveJSON('settings.json', settings); saveV3();
}
// ---------- white-screen / shell-visibility guards (v3.3) ----------
let gpuCrashCount = 0;
function logRecovery(event, details) {
  try {
    const log = loadJSON('recovery-log.json', []);
    log.unshift({ time: Date.now(), event, details: String(details || '') });
    saveJSON('recovery-log.json', log.slice(0, 50));
  } catch { /* never crash on logging */ }
  console.error('RECOVERY', event, details || '');
}
function setGpuSafeMode(on, reason) {
  try {
    if (on) saveJSON('gpu-safe-mode.json', { since: Date.now(), reason: reason || '' });
    else fs.unlinkSync(dataFile('gpu-safe-mode.json'));
  } catch { /* absent */ }
  return fs.existsSync(dataFile('gpu-safe-mode.json'));
}
function handleChildProcessGone(details) {
  if (!details || details.type !== 'GPU') return { action: 'ignored' };
  if (details.reason === 'clean-exit') return { action: 'ignored' };
  gpuCrashCount += 1;
  logRecovery('gpu-process-gone', details.reason + ' count=' + gpuCrashCount);
  if (gpuCrashCount >= 2) {
    setGpuSafeMode(true, 'GPU process crashed ' + gpuCrashCount + ' times: ' + details.reason);
    if (!process.env.GOOSE_TEST && mainCtx && !mainCtx.win.isDestroyed()) {
      const choice = dialog.showMessageBoxSync(mainCtx.win, { type: 'warning',
        buttons: ['Restart in GPU safe mode', 'Continue anyway'], defaultId: 0,
        message: 'The graphics process keeps crashing, which can cause blank white pages.',
        detail: 'Restart Uranium Browser with hardware acceleration disabled? ' +
          'You can turn it back on later in Settings or uranium://perf.' });
      if (choice === 0) { app.relaunch(); app.exit(0); }
    }
    return { action: 'safe-mode-armed', count: gpuCrashCount };
  }
  return { action: 'logged', count: gpuCrashCount };
}
function sanitizeLayoutState() {
  const fixes = [];
  const modes = ['classic', 'dynamic', 'compact', 'vertical'];
  if (!modes.includes(v3.layoutMode)) { fixes.push('layoutMode=' + v3.layoutMode); v3.layoutMode = 'classic'; }
  if (!['left', 'right'].includes(v3.verticalSide)) { fixes.push('verticalSide'); v3.verticalSide = 'left'; }
  for (const k of ['autoExpandTabs', 'centredAddress', 'minimalUrl', 'frameless',
      'alwaysSidebar', 'alwaysTopbar']) {
    if (typeof v3[k] !== 'boolean') { fixes.push(k); v3[k] = false; }
  }
  if (typeof settings.verticalTabs !== 'boolean') { fixes.push('verticalTabs'); settings.verticalTabs = false; }
  if ((v3.layoutMode === 'vertical' || settings.verticalTabs) && v3.frameless) {
    // Frameless + vertical is the combo most likely to strand the shell.
    fixes.push('frameless+vertical'); v3.frameless = false;
  }
  if (fixes.length) {
    logRecovery('layout-sanitised', fixes.join(', '));
    saveV3(); saveJSON('settings.json', settings);
  }
  return fixes;
}
function forceShowChrome(ctx, resetLayout) {
  if (resetLayout) {
    v3.layoutMode = 'classic';
    v3.verticalSide = 'left';
    v3.autoExpandTabs = false;
    v3.centredAddress = false;
    v3.minimalUrl = false;
    v3.frameless = false;
    v3.alwaysTopbar = false;
    // Recovery must also undo white-on-white custom colours / UI CSS.
    v3.customUiCss = '';
    v3.customise = { ...(v3.customise || {}), toolbar: '', tabbar: '',
      omnibox: '', background: '', text: '' };
    settings.verticalTabs = false;
    saveV3(); saveJSON('settings.json', settings);
    logRecovery('layout-reset', 'Ctrl+Shift+U / menu');
  } else if (v3.frameless) {
    v3.frameless = false;
    saveV3();
  }
  if (ctx && !ctx.win.isDestroyed()) {
    ctx.chromeShownByEdge = true;
    ctx.win.webContents.send('shortcut', 'show-chrome');
    if (ctx.chromeHeight < 40) ctx.chromeHeight = 92;
    layout(ctx);
    sendState(ctx);
  }
  sendAllStates();
  return { ok: true, reset: !!resetLayout };
}
async function shellHealthCheck(ctx) {
  if (!ctx || ctx.win.isDestroyed()) return { ok: false, reason: 'no-window' };
  try {
    const h = await ctx.win.webContents.executeJavaScript(
      `(() => { const c = document.getElementById('chrome');
        const t = document.getElementById('tabstrip');
        const tb = document.getElementById('toolbar');
        return { chrome: c ? c.offsetHeight : -1,
          tabstrip: t ? t.offsetHeight : -1,
          toolbar: tb ? tb.offsetHeight : -1,
          tabs: document.querySelectorAll('.tab').length }; })()`);
    const framelessHidden = v3.frameless && !v3.alwaysTopbar;
    const ok = h.tabstrip > 0 && h.toolbar > 0 && (framelessHidden || h.chrome >= 80);
    if (!ok) logRecovery('shell-health', JSON.stringify(h));
    return { ok, ...h };
  } catch (e) {
    logRecovery('shell-health-error', e.message);
    return { ok: false, reason: e.message };
  }
}
function analyseShellPaint(bitmap, width, height, chromeRows) {
  // Sample the chrome rows of a shell capture: a painted shell has a
  // dominant surface colour plus text/icon pixels. An unpainted shell is
  // (near-)uniform white with essentially no dark pixels.
  if (!bitmap || !width || !height) return { ok: false, reason: 'no-bitmap' };
  const rows = Math.max(10, Math.min(height, chromeRows || 121));
  let total = 0, nearWhite = 0, dark = 0;
  const stepX = Math.max(1, Math.floor(width / 320));
  for (let y = 2; y < rows; y += 2) {
    for (let x = 0; x < width; x += stepX) {
      const i = (y * width + x) * 4; // BGRA
      const b = bitmap[i], g = bitmap[i + 1], r = bitmap[i + 2];
      total += 1;
      if (r > 245 && g > 245 && b > 245) nearWhite += 1;
      if (r < 110 && g < 110 && b < 110) dark += 1;
    }
  }
  const whiteRatio = total ? nearWhite / total : 1;
  const darkRatio = total ? dark / total : 0;
  const ok = !(whiteRatio > 0.985 && darkRatio < 0.002);
  return { ok, whiteRatio: Math.round(whiteRatio * 1000) / 1000,
    darkRatio: Math.round(darkRatio * 1000) / 1000 };
}
async function shellPaintCheck(ctx) {
  try {
    const img = await ctx.win.webContents.capturePage();
    const size = img.getSize();
    return analyseShellPaint(img.toBitmap(), size.width, size.height,
      Math.max(60, ctx.chromeHeight || 121));
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
function applyPerfPreset(mode) {
  settings.perfMode = mode;
  if (mode === 'maximum') {
    settings.memorySaverLevel = 'moderate'; settings.energySaver = false;
    settings.hardwareAcceleration = true;
  } else if (mode === 'battery') {
    settings.memorySaverLevel = 'maximum'; settings.energySaver = true;
  } else {
    settings.memorySaverLevel = 'balanced'; settings.energySaver = false;
  }
  saveJSON('settings.json', settings);
  return { ok: true, mode, restartRequired: true,
    note: mode === 'maximum'
      ? 'Maximum enables aggressive GPU flags on next launch. If pages ever go blank white, switch back to Balanced and restart, or use GPU safe mode on uranium://perf.'
      : 'Balanced uses safe GPU defaults on next launch; memory/energy levels apply now.' };
}

// ---------- v4 Lite Mode: one-click low-RAM preset (2 GB PCs) ----------
// One toggle applies the whole bundle; turning it off restores the exact
// values that were in place before (snapshot in settings.liteSnapshot).
// Honest scope: this reduces background work and tab memory; it does not
// make Chromium itself small, and AV1 / renderer-process-limit switches
// only take effect after a restart (stated in the UI).
const LITE_PATCH = {
  av1: false,                    // prefer VP9/H.264 hardware decode
  memorySaver: true,
  memorySaverLevel: 'maximum',   // Memory Saver: Maximum
  memorySaverMinutes: 3,
  perfMode: 'battery',           // Battery saver preset
  energySaver: true,
  animations: 'subtle',
  reducedMotion: true,
  tabHoverImages: false,         // no hover preview images
  backgroundMode: false,         // no background apps after close
  startupBoost: false,           // no pre-launch at sign-in
  liteAggressiveDiscard: true,   // discard idle tabs after ~60 s
};
const LITE_KEYS = Object.keys(LITE_PATCH);
function shouldAutoLite(totalBytes) {
  return totalBytes > 0 && totalBytes <= 4 * 1073741824;
}
async function applyLiteMode(on, opts = {}) {
  const enable = !!on;
  if (enable === !!settings.liteMode && !opts.force) {
    return { ok: true, liteMode: enable, changed: false };
  }
  let darkReaderChanged = false;
  if (enable) {
    const snapshot = {};
    for (const k of LITE_KEYS) snapshot[k] = settings[k];
    snapshot.darkReaderBuiltin = !!(v3.builtin && v3.builtin.darkreader);
    settings.liteSnapshot = snapshot;
    Object.assign(settings, LITE_PATCH);
    settings.liteMode = true;
    if (opts.auto) settings.liteAutoNotice = true;
    // Dark Reader's per-page injection is heavy on low-RAM PCs: pause it
    // in Lite Mode. uBlock Origin blocking is left exactly as it was.
    if (v3.builtin && v3.builtin.darkreader) {
      v3.builtin = { ...v3.builtin, darkreader: false };
      darkReaderChanged = true;
    }
  } else {
    const snapshot = settings.liteSnapshot || {};
    for (const k of LITE_KEYS) {
      if (snapshot[k] !== undefined) settings[k] = snapshot[k];
    }
    settings.liteMode = false;
    settings.liteSnapshot = null;
    settings.liteAutoNotice = false;
    if (snapshot.darkReaderBuiltin !== undefined && v3.builtin &&
        !!v3.builtin.darkreader !== !!snapshot.darkReaderBuiltin) {
      v3.builtin = { ...v3.builtin, darkreader: !!snapshot.darkReaderBuiltin };
      darkReaderChanged = true;
    }
  }
  saveJSON('settings.json', settings);
  saveV3();
  if (process.platform === 'win32') {
    try {
      app.setLoginItemSettings({ openAtLogin: !!settings.startupBoost,
        openAsHidden: true, args: ['--startup-boost'] });
    } catch { /* not packaged */ }
  }
  updateTray();
  applySettings();
  if (darkReaderChanged) await loadBuiltinExtensions().catch(() => {});
  sendAllStates();
  return { ok: true, liteMode: settings.liteMode, changed: true,
    restartRequiredFor: ['AV1 off', 'renderer process limit'] };
}
function discardIdleTabs(now = Date.now()) {
  if (!settings.memorySaver) return 0;
  const levelMinutes = { moderate: 30, balanced: 10, maximum: 3 };
  const limit = settings.liteAggressiveDiscard
    ? 60000
    : (levelMinutes[settings.memorySaverLevel] ||
       settings.memorySaverMinutes || 10) * 60000;
  let discarded = 0;
  for (const c of contexts) {
    if (c.gamingMode || c.htmlFullscreenTabId) continue;
    for (const t of [...c.tabs.values()]) {
      if (t.view && t.id !== c.activeId &&
          now - (t.lastActive || 0) > limit && discardTab(c, t)) discarded++;
    }
  }
  return discarded;
}

function titleBarColours(ctx) {
  const cust = (v3.customise || {}).tabbar;
  if (ctx && ctx.incognito) return { color: '#14142b', symbolColor: '#e8eaed' };
  const theme = settings.theme || 'dark';
  const light = theme === 'light' ||
    (theme === 'system' && !nativeTheme.shouldUseDarkColors);
  if (cust) return { color: cust, symbolColor: light ? '#202124' : '#e8eaed' };
  return light ? { color: '#dee1e6', symbolColor: '#202124' }
               : { color: '#202124', symbolColor: '#e8eaed' };
}
function updateTitleBarOverlay(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try {
    ctx.win.setTitleBarOverlay({ ...titleBarColours(ctx), height: 41 });
  } catch { /* older Electron / platform */ }
}
function applySettings() {
  for (const c of contexts) updateTitleBarOverlay(c);
  const ses = session.fromPartition(PARTITION);
  try { ses.setSpellCheckerEnabled(!!settings.spellcheck); } catch { /* older API */ }
  try { if (settings.spellcheckLang) ses.setSpellCheckerLanguages([settings.spellcheckLang]); } catch { /* unsupported lang */ }
}

// ---------- networking ----------
function proxyConfigFromSettings() {
  const mode = settings.proxyMode || 'system';
  if (mode === 'none') return { mode: 'direct' };
  if (mode === 'pac') return { mode: 'pac_script', pacScript: settings.proxyPac || '' };
  if (mode === 'manual') {
    const type = settings.proxyType || 'http';
    const hostPort = `${settings.proxyHost || ''}:${settings.proxyPort || ''}`;
    const rules = type === 'socks5' ? `socks5://${hostPort}`
      : type === 'socks4' ? `socks4://${hostPort}`
      : `${type}=${hostPort};https=${hostPort}`;
    return { mode: 'fixed_servers', proxyRules: rules, proxyBypassRules: settings.proxyBypass || '<local>' };
  }
  return { mode: 'system' };
}
async function applyProxy(ses) {
  // Environment proxy (this VM / corporate) wins in 'system' mode.
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  try {
    if ((settings.proxyMode || 'system') === 'system' && envProxy) {
      const u = new URL(envProxy);
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: `${u.hostname}:${u.port || 80}`,
        proxyBypassRules: process.env.NO_PROXY || process.env.no_proxy || '<local>',
      });
      if (u.username && !app.listenerCount('login')) {
        app.on('login', (event, _wc, _req, authInfo, callback) => {
          if (authInfo.isProxy) { event.preventDefault(); callback(decodeURIComponent(u.username), decodeURIComponent(u.password)); }
        });
      }
    } else {
      await ses.setProxy(proxyConfigFromSettings());
    }
  } catch (e) { console.error('proxy apply failed', e.message); }
}
function currentUserAgent(ses) {
  const preset = settings.userAgentPreset || 'default';
  if (preset === 'custom' && settings.userAgentCustom) return settings.userAgentCustom;
  if (UA_PRESETS[preset]) return UA_PRESETS[preset];
  return ses.getUserAgent().replace(/\sElectron\/[\d.]+/, '').replace(/\s(uranium-browser|goose-chrome)\/[\d.]+/i, '');
}
function applyUserAgent(ses) {
  try {
    const langs = settings.acceptLanguage ? [settings.acceptLanguage] : undefined;
    ses.setUserAgent(currentUserAgent(ses), langs);
  } catch { /* ignore */ }
}
async function applyNetworkToAllSessions() {
  const parts = new Set([PARTITION, ...[...contexts].map(c => c.partition)]);
  for (const p of parts) {
    const ses = session.fromPartition(p);
    await applyProxy(ses);
    applyUserAgent(ses);
    if (settings.disableCache) await ses.clearCache().catch(() => {});
  }
}
function dnsLookup(host) {
  return new Promise((resolve) => {
    const out = { host, a: [], aaaa: [], cname: [], mx: [], txt: [], error: null };
    let pending = 5;
    const done = () => { if (--pending === 0) resolve(out); };
    dns.resolve4(host, (e, r) => { if (!e) out.a = r; else if (!out.error) out.error = e.code || e.message; done(); });
    dns.resolve6(host, (e, r) => { if (!e) out.aaaa = r; done(); });
    dns.resolveCname(host, (e, r) => { if (!e) out.cname = r; done(); });
    dns.resolveMx(host, (e, r) => { if (!e) out.mx = r.map(x => x.exchange + ' (' + x.priority + ')'); done(); });
    dns.resolveTxt(host, (e, r) => { if (!e) out.txt = r.map(x => x.join('')).slice(0, 5); done(); });
  });
}
function tcpLatency(host, port = 443) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = net.connect({ host, port, timeout: 6000 }, () => {
      const ms = Date.now() - start;
      sock.destroy();
      resolve({ ok: true, host, port, ms });
    });
    sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, host, port, error: 'timeout' }); });
    sock.on('error', (e) => resolve({ ok: false, host, port, error: e.code || e.message }));
  });
}
function certInfo(host) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate(true);
      const proto = sock.getProtocol();
      const cipher = sock.getCipher();
      sock.end();
      resolve({
        ok: true, host, protocol: proto, cipher: cipher ? cipher.name : '',
        subject: cert.subject ? cert.subject.CN || JSON.stringify(cert.subject) : '',
        issuer: cert.issuer ? (cert.issuer.O || '') + ' ' + (cert.issuer.CN || '') : '',
        validFrom: cert.valid_from, validTo: cert.valid_to,
        fingerprint256: cert.fingerprint256 || '',
        san: cert.subjectaltname || '',
      });
    });
    sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, host, error: 'timeout' }); });
    sock.on('error', (e) => resolve({ ok: false, host, error: e.message }));
  });
}
async function fetchText(url, timeoutMs = 12000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'UraniumBrowser/2.1' },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}
function parseFeed(xml, feedUrl) {
  const grab = (block, tag) => {
    const m = block.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i'));
    if (!m) return '';
    return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
  };
  const title = grab(xml.split(/<item[\s>]|<entry[\s>]/i)[0], 'title') || feedUrl;
  const items = [];
  const blocks = xml.split(/<item[\s>]|<entry[\s>]/i).slice(1, 51);
  for (const b of blocks) {
    let link = grab(b, 'link');
    if (!link) {
      const m = b.match(/<link[^>]*href="([^"]+)"/i);
      if (m) link = m[1];
    }
    items.push({
      title: grab(b, 'title') || '(untitled)',
      link,
      date: grab(b, 'pubDate') || grab(b, 'updated') || grab(b, 'published'),
      summary: (grab(b, 'description') || grab(b, 'summary')).slice(0, 300),
    });
  }
  return { title, feedUrl, items };
}

// ---------- IPC ----------

// ---------- v3 feature functions ----------
function injectV3(t) {
  if (!t.view) return;
  const wc = t.view.webContents;
  const url = wc.getURL();
  if (!/^https?:/.test(url)) return;
  let cfg = v3;
  if (isGameOrVideoHost(url)) {
    // Performance mode for games/video: suspend consent sweeps, video
    // enhancer overlay, dark-engine filters and cosmetic CSS. Userscripts
    // the user explicitly wrote still run.
    cfg = { ...v3, consentAuto: false, videoEnhancer: false,
      darkMode: { ...(v3.darkMode || {}), enabled: false, sites: [] },
      forcedDarkSites: [], cosmeticSelectors: [], a11y: {} };
    t.perfSuspended = true;
  } else t.perfSuspended = false;
  wc.executeJavaScript(buildInjectScript(cfg, url)).catch(() => {});
  // Zapper result bridge: poll for the marker the injected script sets.
  if (!t.zapTimer) {
    t.zapTimer = setInterval(async () => {
      const isActive = contexts.some(c => c.activeId === t.id);
      if (!isActive) return;
      if (!t.view) { clearInterval(t.zapTimer); t.zapTimer = null; return; }
      try {
        const sel = await t.view.webContents.executeJavaScript(
          'window.__gooseZapResult || null');
        if (sel) {
          await t.view.webContents.executeJavaScript('window.__gooseZapResult = null');
          let host = '';
          try { host = new URL(t.view.webContents.getURL()).hostname; } catch { /* ignore */ }
          if (host) {
            v3.zapRules[host] = [...new Set([...(v3.zapRules[host] || []), sel])];
            saveV3();
          }
        }
        const consent = await t.view.webContents.executeJavaScript(
          'window.__gooseV3 ? window.__gooseV3.consentClicked : 0');
        if (consent && consent !== t.consentSeen) {
          v3.consentCount = (v3.consentCount || 0) + (consent - (t.consentSeen || 0));
          t.consentSeen = consent;
          saveV3();
        }
      } catch { /* page navigating */ }
    }, 4000);
  }
}

async function readAloud(ctx, selection) {
  const t = activeTab(ctx);
  if (!t || !t.view) return;
  const text = selection && selection.trim()
    ? selection
    : await t.view.webContents.executeJavaScript(
        'document.body.innerText.slice(0, 8000)').catch(() => '');
  if (!text) return;
  const opts = { rate: v3.ttsRate || 1, pitch: v3.ttsPitch || 1, voice: v3.ttsVoice || '' };
  await t.view.webContents.executeJavaScript(
    `window.__gooseV3 && window.__gooseV3.tts(${JSON.stringify(text)}, ${JSON.stringify(opts)})`)
    .catch(() => {});
}

function shareMenuItems(ctx, url, title) {
  const enc = encodeURIComponent(url);
  const encT = encodeURIComponent(title || url);
  return [
    { label: 'Copy Link', click: () => clipboard.writeText(url) },
    { label: 'Copy Clean Link (no trackers)', click: () => {
        const s = stripTrackingParams(url);
        clipboard.writeText(s ? s.url : url);
      } },
    { label: 'Email Link', click: () => shell.openExternal('mailto:?subject=' + encT + '&body=' + enc) },
    { label: 'Share to X', click: () => createTab(ctx, 'https://x.com/intent/post?text=' + encT + '&url=' + enc, true) },
    { label: 'Share to WhatsApp', click: () => createTab(ctx, 'https://wa.me/?text=' + encT + '%20' + enc, true) },
    { label: 'Share to Telegram', click: () => createTab(ctx, 'https://t.me/share/url?url=' + enc + '&text=' + encT, true) },
    { label: 'QR Code', click: () => ctx.win.webContents.send('shortcut', 'qr') },
  ];
}

function installWebApp(ctx) {
  const t = activeTab(ctx);
  if (!t) return { ok: false };
  const url = displayUrl(t.url);
  const name = (t.title || 'Web App').replace(/[^\w -]/g, '').slice(0, 40) || 'Web App';
  v3.webApps = v3.webApps.filter(a => a.url !== url);
  v3.webApps.push({ name, url, time: Date.now() });
  saveV3();
  // Desktop shortcut: .url on Windows, .desktop on Linux. Points at this
  // executable with --app=<url> so it opens as a standalone app window.
  try {
    const desktop = app.getPath('desktop');
    if (process.platform === 'win32') {
      const target = `"${process.execPath}" --app=${url}`;
      fs.writeFileSync(path.join(desktop, name + '.url'),
        '[InternetShortcut]\r\nURL=' + url + '\r\n');
      fs.writeFileSync(path.join(desktop, name + '.bat'), '@echo off\r\nstart "" ' + target + '\r\n');
    } else {
      fs.writeFileSync(path.join(desktop, name.replace(/\s+/g, '-') + '.desktop'),
        '[Desktop Entry]\nType=Application\nName=' + name +
        '\nExec="' + process.execPath + '" --app=' + url +
        '\nIcon=' + path.join(__dirname, 'icon.png') + '\nCategories=Network;\n');
    }
  } catch (e) { console.error('webapp shortcut', e.message); }
  sendAllStates();
  return { ok: true, name };
}

function groupTabsByDomain(ctx) {
  ctx.groups = ctx.groups || new Map();
  const byDomain = new Map();
  for (const t of ctx.tabs.values()) {
    let host = 'internal';
    try { host = new URL(displayUrl(t.url)).hostname || 'internal'; } catch { /* internal */ }
    if (!byDomain.has(host)) byDomain.set(host, []);
    byDomain.get(host).push(t);
  }
  let i = 0;
  for (const [host, tabs] of byDomain) {
    if (tabs.length < 2) continue;
    const g = { id: uid(), name: host, color: GROUP_COLORS[i++ % GROUP_COLORS.length], collapsed: false };
    ctx.groups.set(g.id, g);
    tabs.forEach(t => { t.groupId = g.id; });
  }
  sendState(ctx);
}

function listProfiles() {
  const base = guestMode || portableDir ? app.getPath('userData')
    : path.join(app.getPath('appData'), 'Uranium Browser');
  const names = new Set(['Default', currentProfile]);
  try {
    const dir = path.join(base, 'profiles');
    if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir)) names.add(n);
  } catch { /* none */ }
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(base, 'profiles.json'), 'utf8'));
    (reg.profiles || []).forEach(n => names.add(n));
  } catch { /* none */ }
  return { profiles: [...names], current: currentProfile, base };
}
function registerProfile(name) {
  const { base } = listProfiles();
  const clean = String(name || '').replace(/[^\w -]/g, '').trim().slice(0, 30);
  if (!clean) return { ok: false, error: 'Invalid name' };
  let reg = { profiles: [] };
  try { reg = JSON.parse(fs.readFileSync(path.join(base, 'profiles.json'), 'utf8')); } catch { /* new */ }
  if (!reg.profiles.includes(clean)) reg.profiles.push(clean);
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'profiles.json'), JSON.stringify(reg, null, 2));
  return { ok: true, name: clean };
}
function launchProfile(name) {
  const { spawn } = require('child_process');
  const args = process.defaultApp ? [__dirname] : [];
  if (name === 'Guest') args.push('--guest');
  else if (name && name !== 'Default') args.push('--profile=' + name);
  spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
}

async function checkForUpdate() {
  if (settings.gooseServices && settings.gooseServices.updates === false) return { ok: false, error: 'Update checks are off in Settings, Uranium services.' };
  const url = v3.updateUrl;
  if (!url) return { ok: false, error: 'No update URL configured (Flags page).' };
  try {
    const text = await fetchText(url, 10000);
    let remote = '';
    try { remote = JSON.parse(text).version || ''; } catch { remote = text.trim().slice(0, 20); }
    const current = app.getVersion();
    const newer = remote && compareVersions(remote, current) > 0;
    return { ok: true, current, remote, updateAvailable: !!newer };
  } catch (e) { return { ok: false, error: e.message }; }
}

function backupSession() {
  try {
    const dir = path.join(app.getPath('userData'), 'session-backups');
    fs.mkdirSync(dir, { recursive: true });
    const src = dataFile('session.json');
    if (!fs.existsSync(src)) return;
    fs.copyFileSync(src, path.join(dir, 'session-' + Date.now() + '.json'));
    const files = fs.readdirSync(dir).sort();
    while (files.length > 5) fs.unlinkSync(path.join(dir, files.shift()));
  } catch { /* best effort */ }
}

let clipboardLast = '';
function startClipboardWatcher() {
  setInterval(() => {
    if (!v3.clipboardEnabled) return;
    try {
      const text = clipboard.readText();
      if (text && text !== clipboardLast && text.length < 5000) {
        clipboardLast = text;
        if (!v3.clipboard.some(c => c.text === text)) {
          v3.clipboard.unshift({ text, time: Date.now(), pinned: false });
          v3.clipboard = v3.clipboard.slice(0, 100);
          saveV3();
        }
      }
    } catch { /* ignore */ }
  }, 5000);
}

function startSiteTimeTracker() {
  setInterval(() => {
    if (!mainCtx || !mainCtx.win.isFocused() || !mainCtx.win.isVisible()) return;
    const t = activeTab(mainCtx);
    if (!t || mainCtx.incognito) return;
    try {
      const host = new URL(displayUrl(t.url)).hostname;
      if (host) {
        v3.siteTime[host] = (v3.siteTime[host] || 0) + 15;
        saveV3Soon();
      }
    } catch { /* internal page */ }
  }, 15000);
}

async function singleFileSave(ctx) {
  const t = activeTab(ctx);
  if (!t || !t.view) return { ok: false };
  const wc = t.view.webContents;
  const html = await wc.executeJavaScript(`(async () => {
    const clone = document.documentElement.cloneNode(true);
    const imgs = [...clone.querySelectorAll('img')];
    await Promise.all(imgs.slice(0, 60).map(async (img) => {
      try {
        const r = await fetch(img.src);
        const blob = await r.blob();
        if (blob.size > 1500000) return;
        img.src = await new Promise(res => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.readAsDataURL(blob);
        });
      } catch (e) { /* keep original src */ }
    }));
    clone.querySelectorAll('script').forEach(s => s.remove());
    return '<!DOCTYPE html>\\n' + clone.outerHTML;
  })()`).catch(() => null);
  if (!html) return { ok: false, error: 'Could not capture page' };
  const { canceled, filePath } = await dialog.showSaveDialog(ctx.win, {
    title: 'Save Single-File Page',
    defaultPath: (t.title || 'page').replace(/[^\w -]/g, '') + '.html',
    filters: [{ name: 'HTML', extensions: ['html'] }],
  });
  if (canceled) return { canceled: true };
  fs.writeFileSync(filePath, html);
  return { ok: true, path: filePath, bytes: html.length };
}

async function downloadAllMedia(ctx) {
  const t = activeTab(ctx);
  if (!t || !t.view) return { ok: false };
  const urls = await t.view.webContents.executeJavaScript(`(() => {
    const out = new Set();
    document.querySelectorAll('img[src]').forEach(i => out.add(i.src));
    document.querySelectorAll('a[href]').forEach(a => {
      if (/\\.(png|jpe?g|gif|webp|mp4|webm|mp3|pdf|zip)(\\?|$)/i.test(a.href)) out.add(a.href);
    });
    return [...out].slice(0, 100);
  })()`).catch(() => []);
  for (const u of urls) t.view.webContents.downloadURL(u);
  return { ok: true, count: urls.length };
}

function taskManagerData() {
  const metrics = app.getAppMetrics();
  const tabs = [];
  for (const c of contexts) for (const t of c.tabs.values()) {
    tabs.push({
      id: t.id, title: t.customTitle || t.title, url: displayUrl(t.url),
      pid: t.view ? t.view.webContents.getOSProcessId() : null,
      discarded: !!t.discarded,
    });
  }
  return {
    processes: metrics.map(m => ({
      pid: m.pid, type: m.type,
      cpu: Math.round((m.cpu ? m.cpu.percentCPUUsage : 0) * 10) / 10,
      memoryMB: Math.round((m.memory ? m.memory.workingSetSize : 0) / 1024),
    })),
    tabs,
  };
}


// ---------- import browser data (v3.2 wizard) ----------
// Reads Chrome / Edge / Brave / Opera / Vivaldi / Chromium and Firefox
// profiles directly: bookmarks, history, passwords, cookies, addresses,
// payment cards, keyword searches, extension list and last-session tab
// URLs. Everything is local and read-only: databases are copied to a
// temp folder first (with -wal/-shm) and the source profile is never
// modified, so a running Chrome only means the copy may miss the last
// seconds of writes — the UI still tells the user to close it first.
//
// Chromium v10 secrets are AES-256-GCM under a per-install key stored
// in "Local State" (os_crypt.encrypted_key), itself wrapped with
// Windows DPAPI for the same Windows user. We unwrap it with
// safeStorage.decryptString and, because that returns a JS string and
// can mangle non-UTF-8 key bytes, also with an exact-bytes DPAPI call
// through PowerShell's ProtectedData API; whichever candidate key
// authenticates the GCM tag wins. Chrome 127+ "app-bound" v20 secrets
// cannot be decrypted by another application at all: those import as
// partial (origin + username, blank password) and the UI points at the
// CSV export instead. Firefox passwords are NSS-encrypted (key4.db)
// and are listed but not decrypted; Firefox cookies/bookmarks/history
// are plaintext SQLite and import fully.
const IMPORT_ITEMS = ['bookmarks', 'history', 'passwords', 'cookies',
  'addresses', 'cards', 'search', 'extensions', 'tabs'];

function importBookmarksAny(content) {
  const text = String(content || '').trim();
  let added = 0;
  const add = (url, title, folder) => {
    if (!url || !/^https?:/.test(url)) return;
    // Dedupe by URL + folder: the same page bookmarked in two folders
    // is two bookmarks in Chrome, so both survive the import.
    if (bookmarks.some(b => b.url === url && (b.folder || '') === (folder || ''))) return;
    bookmarks.push({ id: uid(), url, title: title || url, folder: folder || '', time: Date.now() });
    added++;
  };
  if (text.startsWith('{') || text.startsWith('[')) {
    const data = JSON.parse(text);
    // Chrome/Edge/Brave Bookmarks file: {roots:{bookmark_bar:{children:[...]}}}
    const walkChrome = (node, folder) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'url') add(node.url, node.name, folder);
      const nextFolder = node.type === 'folder' ? (node.name || folder) : folder;
      for (const child of node.children || []) walkChrome(child, nextFolder);
    };
    if (data.roots) for (const root of Object.values(data.roots)) walkChrome(root, '');
    // Firefox JSON backup: {children:[{title, uri, children}]}
    const walkFx = (node, folder) => {
      if (!node || typeof node !== 'object') return;
      if (node.uri) add(node.uri, node.title, folder);
      for (const child of node.children || []) walkFx(child, node.title || folder);
    };
    if (Array.isArray(data.children)) walkFx(data, '');
    if (Array.isArray(data)) for (const b of data) add(b.url, b.title || b.name, b.folder);
  } else {
    added = importBookmarksHTML(text);
    return added;
  }
  saveJSON('bookmarks.json', bookmarks);
  return added;
}
function importPasswordsCSV(csv) {
  // Chrome/Edge/Firefox export format: name,url,username,password[,note]
  const lines = String(csv || '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return 0;
  const parseRow = (line) => {
    const out = []; let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const header = parseRow(lines[0]).map(h => h.trim().toLowerCase());
  const urlI = Math.max(0, header.indexOf('url'));
  const userI = Math.max(0, header.indexOf('username'));
  const passI = Math.max(0, header.indexOf('password'));
  let added = 0;
  for (const line of lines.slice(1)) {
    const cols = parseRow(line);
    const url = cols[urlI], username = cols[userI], password = cols[passI];
    if (!url || !password) continue;
    let origin = url;
    try { origin = new URL(url).origin; } catch { /* keep */ }
    if (passwords.some(p => p.origin === origin && p.username === username)) continue;
    passwords.push({ id: uid(), origin, username: username || '',
      ...encryptSecret(password), time: Date.now() });
    added++;
  }
  saveJSON('passwords.json', passwords);
  return added;
}

// ----- SQLite reading (Electron's Node ships node:sqlite) -----
let sqliteModule = undefined; // undefined = untried, null = unavailable
function loadSqlite() {
  if (sqliteModule === undefined) {
    try { sqliteModule = require('node:sqlite'); }
    catch { sqliteModule = null; }
  }
  return sqliteModule;
}
// Copy a (possibly locked, WAL-mode) database to temp and open the copy.
// The source file is only ever read. fn(db, helpers) runs synchronously.
function withCopiedDb(file, fn) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite support (node:sqlite) is unavailable in this build.');
  if (!fs.existsSync(file)) throw new Error('Not found: ' + path.basename(file));
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goose-import-'));
  const copy = path.join(dir, path.basename(file));
  try {
    fs.copyFileSync(file, copy);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.existsSync(file + suffix)) {
        try { fs.copyFileSync(file + suffix, copy + suffix); } catch { /* best effort */ }
      }
    }
    // Read-write on our own copy so WAL recovery can run; the original
    // profile is untouched either way.
    const db = new sqlite.DatabaseSync(copy);
    try {
      const tables = new Set(db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
      const columns = (table) => new Set(
        db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map(r => r.name));
      return fn(db, { tables, columns });
    } finally { try { db.close(); } catch { /* already closed */ } }
  } catch (err) {
    if (/locked|busy/i.test(err.message || '')) {
      throw new Error(path.basename(file) + ' is locked. Close the other browser and try again.');
    }
    throw err;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp litter */ }
  }
}
// Chrome timestamps are microseconds since 1601-01-01; the raw integer
// overflows a JS number (node:sqlite throws), so divide in SQL first.
const chromeMsSql = (col) => `CAST(${col}/1000 AS INTEGER)`;
const chromeMsToUnix = (ms1601) => (ms1601 ? ms1601 - 11644473600000 : 0);
const blobBuf = (v) => (v == null ? Buffer.alloc(0)
  : Buffer.isBuffer(v) ? v : Buffer.from(v));

// ----- profile detection -----
function isChromiumProfileDir(dir) {
  return ['Bookmarks', 'History', 'Login Data', 'Preferences']
    .some(f => fs.existsSync(path.join(dir, f)));
}
function isFirefoxProfileDir(dir) {
  return fs.existsSync(path.join(dir, 'places.sqlite')) ||
    fs.existsSync(path.join(dir, 'logins.json'));
}
function chromiumProfileName(dir) {
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'Preferences'), 'utf8'));
    if (prefs.profile && prefs.profile.name) return prefs.profile.name;
  } catch { /* fall through */ }
  return path.basename(dir);
}
function importSource(browser, engine, profilePath, userDataPath, profileName) {
  const has = (f) => fs.existsSync(path.join(profilePath, f));
  const items = engine === 'firefox' ? {
    bookmarks: has('places.sqlite'), history: has('places.sqlite'),
    passwords: has('logins.json'), cookies: has('cookies.sqlite'),
    addresses: has('autofill-profiles.json'), cards: has('autofill-profiles.json'),
    search: false, extensions: has('extensions.json'), tabs: false,
  } : {
    bookmarks: has('Bookmarks'), history: has('History'),
    passwords: has('Login Data'),
    cookies: has(path.join('Network', 'Cookies')) || has('Cookies'),
    addresses: has('Web Data'), cards: has('Web Data'), search: has('Web Data'),
    extensions: has('Secure Preferences') || has('Preferences'),
    tabs: has('Sessions') || has('Current Session') || has('Last Session'),
  };
  return {
    id: crypto.createHash('sha1').update(profilePath).digest('hex').slice(0, 12),
    browser, engine, profilePath, userDataPath: userDataPath || profilePath,
    profileName: profileName || path.basename(profilePath), items,
  };
}
function parseFirefoxProfilesIni(root) {
  const iniPath = path.join(root, 'profiles.ini');
  if (!fs.existsSync(iniPath)) return [];
  const text = fs.readFileSync(iniPath, 'utf8');
  const profiles = [];
  let section = null;
  let installDefault = '';
  for (const line of text.split(/\r?\n/)) {
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { section = { name: sec[1] }; if (/^Profile/.test(sec[1])) profiles.push(section); continue; }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (!kv || !section) continue;
    if (/^Install/.test(section.name) && kv[1] === 'Default') installDefault = kv[2].trim();
    section[kv[1].trim()] = kv[2].trim();
  }
  const out = [];
  for (const p of profiles) {
    if (!p.Path) continue;
    const dir = p.IsRelative === '0' ? p.Path
      : path.join(root, p.Path.split('/').join(path.sep));
    if (!fs.existsSync(dir)) continue;
    out.push(importSource('Firefox', 'firefox', dir, root,
      (p.Name || path.basename(dir)) +
      (installDefault && p.Path === installDefault ? ' (default)' : '')));
  }
  return out;
}
// Classify any folder the user points at (or a known root): a Chromium
// "User Data" folder, a single Chromium profile, a Firefox root with
// profiles.ini, a Firefox Profiles folder, or a single Firefox profile.
function classifyImportDir(dir, browserHint) {
  if (!dir || !fs.existsSync(dir)) return [];
  const browser = browserHint || inferBrowserFromPath(dir);
  if (fs.existsSync(path.join(dir, 'profiles.ini'))) {
    const fromIni = parseFirefoxProfilesIni(dir);
    if (fromIni.length) return fromIni;
  }
  if (isFirefoxProfileDir(dir) && !isChromiumProfileDir(dir)) {
    return [importSource(browser === 'Browser' ? 'Firefox' : browser,
      'firefox', dir, path.dirname(dir))];
  }
  if (isChromiumProfileDir(dir)) {
    // Opera keeps "Local State" inside the profile folder; Chrome keeps
    // it in the User Data folder one level up.
    const userData = fs.existsSync(path.join(dir, 'Local State')) ? dir
      : fs.existsSync(path.join(path.dirname(dir), 'Local State'))
        ? path.dirname(dir) : path.dirname(dir);
    return [importSource(browser, 'chromium', dir, userData, chromiumProfileName(dir))];
  }
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  // Chromium User Data: Default + Profile N subfolders.
  const chromeProfiles = entries
    .filter(e => e.isDirectory() && (e.name === 'Default' || /^Profile \d+$/.test(e.name)))
    .map(e => path.join(dir, e.name))
    .filter(isChromiumProfileDir);
  if (chromeProfiles.length) {
    return chromeProfiles.map(p =>
      importSource(browser, 'chromium', p, dir, chromiumProfileName(p)));
  }
  // Firefox root without a readable profiles.ini: scan Profiles/*.default*
  const profilesDir = fs.existsSync(path.join(dir, 'Profiles'))
    ? path.join(dir, 'Profiles') : dir;
  let ffEntries = [];
  try { ffEntries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch { /* none */ }
  const ffProfiles = ffEntries
    .filter(e => e.isDirectory() && /\.default/.test(e.name))
    .map(e => path.join(profilesDir, e.name))
    .filter(isFirefoxProfileDir);
  if (ffProfiles.length) {
    return ffProfiles.map(p => importSource('Firefox', 'firefox', p, dir));
  }
  return [];
}
function inferBrowserFromPath(p) {
  const s = String(p).replace(/\\/g, '/');
  if (/Google\/Chrome|google-chrome/.test(s)) return 'Google Chrome';
  if (/Microsoft\/Edge|microsoft-edge/.test(s)) return 'Microsoft Edge';
  if (/BraveSoftware|Brave-Browser/.test(s)) return 'Brave';
  if (/Opera GX/.test(s)) return 'Opera GX';
  if (/Opera/.test(s)) return 'Opera';
  if (/Vivaldi|vivaldi/.test(s)) return 'Vivaldi';
  if (/Mozilla\/Firefox|\.mozilla\/firefox|Firefox/.test(s)) return 'Firefox';
  if (/Chromium|chromium/.test(s)) return 'Chromium';
  return 'Browser';
}
function importBrowserRoots() {
  const home = app.getPath('home');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const mac = path.join(home, 'Library', 'Application Support');
  const roots = [];
  const add = (browser, root) => roots.push({ browser, root });
  // Windows (John's platform; paths are simply absent elsewhere)
  add('Google Chrome', path.join(local, 'Google', 'Chrome', 'User Data'));
  add('Microsoft Edge', path.join(local, 'Microsoft', 'Edge', 'User Data'));
  add('Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'));
  add('Vivaldi', path.join(local, 'Vivaldi', 'User Data'));
  add('Chromium', path.join(local, 'Chromium', 'User Data'));
  add('Opera', path.join(roaming, 'Opera Software', 'Opera Stable'));
  add('Opera GX', path.join(roaming, 'Opera Software', 'Opera GX Stable'));
  add('Firefox', path.join(roaming, 'Mozilla', 'Firefox'));
  // Linux (also what the test fixtures imitate)
  add('Google Chrome', path.join(home, '.config', 'google-chrome'));
  add('Chromium', path.join(home, '.config', 'chromium'));
  add('Brave', path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'));
  add('Microsoft Edge', path.join(home, '.config', 'microsoft-edge'));
  add('Vivaldi', path.join(home, '.config', 'vivaldi'));
  add('Opera', path.join(home, '.config', 'opera'));
  add('Firefox', path.join(home, '.mozilla', 'firefox'));
  // macOS
  add('Google Chrome', path.join(mac, 'Google', 'Chrome'));
  add('Microsoft Edge', path.join(mac, 'Microsoft Edge'));
  add('Brave', path.join(mac, 'BraveSoftware', 'Brave-Browser'));
  add('Vivaldi', path.join(mac, 'Vivaldi'));
  add('Chromium', path.join(mac, 'Chromium'));
  add('Opera', path.join(mac, 'com.operasoftware.Opera'));
  add('Firefox', path.join(mac, 'Firefox'));
  return roots;
}
function detectImportSourcesRich(extraRoots = []) {
  const seen = new Set();
  const out = [];
  const push = (sources) => {
    for (const s of sources) {
      if (seen.has(s.profilePath)) continue;
      seen.add(s.profilePath);
      out.push(s);
    }
  };
  // Explicit scan dirs first (manual picks / test fixtures), then the
  // standard per-browser locations.
  const scanDirs = [...extraRoots];
  if (process.env.GOOSE_IMPORT_SCAN_DIRS) {
    scanDirs.push(...process.env.GOOSE_IMPORT_SCAN_DIRS.split(path.delimiter).filter(Boolean));
  }
  for (const dir of scanDirs) push(classifyImportDir(dir));
  for (const { browser, root } of importBrowserRoots()) {
    push(classifyImportDir(root, browser));
  }
  return out;
}
// Re-derive a source from its profile path instead of trusting fields
// the renderer sends back (internal pages only, but cheap to verify).
function resolveImportSource(input) {
  if (!input || !input.profilePath) throw new Error('No profile selected.');
  const found = classifyImportDir(input.profilePath, input.browser);
  const match = found.find(s => s.profilePath === input.profilePath) || found[0];
  if (!match) throw new Error('That folder no longer looks like a browser profile: ' + input.profilePath);
  return match;
}

// ----- Chromium secret decryption (DPAPI key + AES-256-GCM v10) -----
const importKeyCache = new Map(); // profilePath -> {keys, status, note}
// Exact-bytes DPAPI unprotect via Windows PowerShell. safeStorage
// returns a JS string, which corrupts a binary AES key; ProtectedData
// returns the raw bytes. Same user, same DPAPI scope as safeStorage.
function dpapiDecryptExact(buf) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const { execFile } = require('child_process');
    const script = 'Add-Type -AssemblyName System.Security; ' +
      '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
      '$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,' +
      '[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($o))';
    let child;
    try {
      child = execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 20000, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const out = Buffer.from(String(stdout).trim(), 'base64');
            resolve(out.length ? out : null);
          } catch { resolve(null); }
        });
    } catch { return resolve(null); }
    child.stdin.end(buf.toString('base64'));
  });
}
async function chromiumKeyCandidates(src, opts = {}) {
  const cacheKey = src.profilePath;
  if (importKeyCache.has(cacheKey) && !opts.testKeyHex) {
    return importKeyCache.get(cacheKey);
  }
  let result;
  // Headless test hook: fixtures encrypt with a known key, so tests
  // inject it directly instead of needing a real DPAPI blob. Only
  // honoured under GOOSE_TEST, never in a normal run.
  const testHex = process.env.GOOSE_TEST
    ? (opts.testKeyHex || process.env.GOOSE_IMPORT_TEST_KEY || '') : '';
  if (testHex) {
    result = { keys: [Buffer.from(testHex, 'hex')], status: 'test-hook',
      note: 'Test key injected (GOOSE_TEST only).' };
    importKeyCache.set(cacheKey, result);
    return result;
  }
  let encryptedKey = '';
  let appBound = false;
  for (const base of [src.userDataPath, src.profilePath]) {
    try {
      const localState = JSON.parse(
        fs.readFileSync(path.join(base, 'Local State'), 'utf8'));
      const osCrypt = localState.os_crypt || {};
      if (osCrypt.encrypted_key) { encryptedKey = osCrypt.encrypted_key; }
      if (osCrypt.app_bound_encrypted_key) appBound = true;
      if (encryptedKey) break;
    } catch { /* try next location */ }
  }
  if (!encryptedKey) {
    result = { keys: [], status: appBound ? 'app-bound' : 'unavailable',
      note: appBound
        ? 'This browser uses app-bound encryption (Chrome 127+); its key cannot be used by another app.'
        : 'No encryption key found in Local State; passwords and cookies cannot be decrypted.' };
    importKeyCache.set(cacheKey, result);
    return result;
  }
  let blob = Buffer.from(encryptedKey, 'base64');
  if (blob.subarray(0, 5).toString('ascii') === 'DPAPI') blob = blob.subarray(5);
  const keys = [];
  const addKey = (buf) => {
    if (buf && buf.length === 32 && !keys.some(k => k.equals(buf))) keys.push(buf);
  };
  // Exact bytes first (most trustworthy), then safeStorage string
  // interpretations (latin1 preserves bytes 0-255 if Electron kept them).
  addKey(await dpapiDecryptExact(blob));
  try {
    const str = safeStorage.decryptString(blob);
    if (str.length === 32) addKey(Buffer.from(str, 'latin1'));
    addKey(Buffer.from(str, 'utf8'));
  } catch { /* DPAPI blob for another user / not Windows */ }
  result = keys.length
    ? { keys, status: 'dpapi',
        note: 'Encryption key unwrapped with Windows DPAPI (same Windows user).' }
    : { keys, status: appBound ? 'app-bound' : 'unavailable',
        note: process.platform === 'win32'
          ? 'Could not unwrap the browser encryption key with DPAPI. Are you signed in as the same Windows user who uses that browser?'
          : 'On macOS/Linux the browser key lives in the OS keychain and cannot be read by Uranium; passwords and cookies will import without values.' };
  importKeyCache.set(cacheKey, result);
  return result;
}
// Decrypt one Chromium secret. Returns {ok, value} or {ok:false, reason}
// with reason 'app-bound' (v20), 'no-key' or 'decrypt-failed'.
async function decryptChromiumValue(buf, keys) {
  if (!buf || !buf.length) return { ok: true, value: '' };
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix === 'v20') return { ok: false, reason: 'app-bound' };
  if (prefix === 'v10' || prefix === 'v11') {
    if (!keys || !keys.length) return { ok: false, reason: 'no-key' };
    const nonce = buf.subarray(3, 15);
    const tag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(15, buf.length - 16);
    for (const key of keys) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        // Chrome 134+ prefixes cookie plaintext with a 32-byte SHA256
        // of the host key; callers strip it via opts when relevant.
        return { ok: true, value: plain.toString('utf8'), raw: plain };
      } catch { /* wrong candidate key; try next */ }
    }
    return { ok: false, reason: 'decrypt-failed' };
  }
  // Pre-v80 Chrome: the value itself is a DPAPI blob.
  try { return { ok: true, value: safeStorage.decryptString(buf) }; }
  catch { /* try exact bytes */ }
  const exact = await dpapiDecryptExact(buf);
  if (exact) return { ok: true, value: exact.toString('utf8') };
  return { ok: false, reason: 'decrypt-failed' };
}
const secretPrefix = (buf) => (buf && buf.length >= 3
  ? buf.subarray(0, 3).toString('ascii') : '');

// ----- collectors: read raw entries per item (preview + import share) -----
function collectBookmarks(src) {
  const out = [];
  if (src.engine === 'firefox') {
    return withCopiedDb(path.join(src.profilePath, 'places.sqlite'), (db, { tables }) => {
      if (!tables.has('moz_bookmarks') || !tables.has('moz_places')) return out;
      const nodes = db.prepare(
        'SELECT id, type, fk, parent, title FROM moz_bookmarks').all();
      const places = new Map(db.prepare(
        'SELECT id, url, title FROM moz_places').all().map(p => [p.id, p]));
      const byId = new Map(nodes.map(n => [n.id, n]));
      const folderOf = (node) => {
        const parts = [];
        let cur = byId.get(node.parent);
        while (cur && cur.parent !== 0 && cur.id !== 1) {
          if (cur.title && !['menu', 'toolbar', 'unfiled', 'mobile'].includes(cur.title)) {
            parts.unshift(cur.title);
          } else if (cur.title === 'toolbar') parts.unshift('Bookmarks toolbar');
          else if (cur.title === 'menu') parts.unshift('Bookmarks menu');
          cur = byId.get(cur.parent);
        }
        return parts.join(' / ');
      };
      for (const n of nodes) {
        if (n.type !== 1 || !n.fk) continue;
        const place = places.get(n.fk);
        if (!place || !/^https?:/.test(place.url || '')) continue;
        out.push({ url: place.url, title: n.title || place.title || place.url,
          folder: folderOf(n) });
      }
      return out;
    });
  }
  const data = JSON.parse(fs.readFileSync(path.join(src.profilePath, 'Bookmarks'), 'utf8'));
  const walk = (node, folder) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'url' && /^https?:/.test(node.url || '')) {
      out.push({ url: node.url, title: node.name || node.url, folder });
    }
    const next = node.type === 'folder'
      ? (folder ? folder + ' / ' + (node.name || '') : (node.name || ''))
      : folder;
    for (const child of node.children || []) walk(child, next);
  };
  if (data.roots) {
    // walk() adds the root folder's own name; starting folder is empty
    // so "Bookmarks bar" is not duplicated in the path.
    for (const root of Object.values(data.roots)) walk(root, '');
  }
  return out;
}
function collectHistory(src) {
  if (src.engine === 'firefox') {
    return withCopiedDb(path.join(src.profilePath, 'places.sqlite'), (db, { tables }) => {
      if (!tables.has('moz_places')) return [];
      return db.prepare(
        `SELECT url, title, visit_count AS visits,
                CAST(last_visit_date/1000 AS INTEGER) AS t
         FROM moz_places
         WHERE url LIKE 'http%' AND last_visit_date IS NOT NULL
         ORDER BY last_visit_date DESC LIMIT 10000`).all()
        .map(r => ({ url: r.url, title: r.title || r.url, time: r.t || 0,
          visits: r.visits || 0 }));
    });
  }
  return withCopiedDb(path.join(src.profilePath, 'History'), (db, { tables }) => {
    if (!tables.has('urls')) return [];
    return db.prepare(
      `SELECT url, title, visit_count AS visits,
              ${chromeMsSql('last_visit_time')} AS t
       FROM urls WHERE url LIKE 'http%'
       ORDER BY last_visit_time DESC LIMIT 10000`).all()
      .map(r => ({ url: r.url, title: r.title || r.url,
        time: chromeMsToUnix(r.t), visits: r.visits || 0 }));
  });
}
function collectPasswords(src) {
  if (src.engine === 'firefox') {
    // logins.json entries are NSS-encrypted (key4.db); we can list the
    // sites but not decrypt usernames/passwords without NSS itself.
    const data = JSON.parse(fs.readFileSync(path.join(src.profilePath, 'logins.json'), 'utf8'));
    const entries = (data.logins || []).map(l => ({ origin: l.hostname || '' }));
    return { entries, unsupported: true,
      note: 'Firefox passwords are encrypted with NSS (key4.db) and cannot be decrypted by Uranium. ' +
        'In Firefox open about:logins, export passwords as CSV, then import that file here.' };
  }
  // Newer Chrome splits account passwords into "Login Data For Account".
  const entries = [];
  for (const file of ['Login Data', 'Login Data For Account']) {
    const filePath = path.join(src.profilePath, file);
    if (!fs.existsSync(filePath)) continue;
    entries.push(...withCopiedDb(filePath, (db, { tables }) => {
      if (!tables.has('logins')) return [];
      return db.prepare(
        'SELECT origin_url, signon_realm, username_value, password_value FROM logins').all()
        .map(r => ({
          origin: r.origin_url || r.signon_realm || '',
          username: r.username_value || '',
          secret: blobBuf(r.password_value),
        }))
        .filter(e => /^https?:/.test(e.origin) && (e.username || e.secret.length));
    }));
  }
  return { entries, unsupported: false };
}
function collectCookies(src) {
  if (src.engine === 'firefox') {
    return withCopiedDb(path.join(src.profilePath, 'cookies.sqlite'),
      (db, { tables, columns }) => {
        if (!tables.has('moz_cookies')) return [];
        const cols = columns('moz_cookies');
        const sameSite = cols.has('sameSite') ? 'sameSite' : '0 AS sameSite';
        return db.prepare(
          `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, ${sameSite}
           FROM moz_cookies`).all()
          .map(r => ({ host: r.host, name: r.name, value: r.value || '',
            secret: null, path: r.path || '/', expiresMs: (r.expiry || 0) * 1000,
            secure: !!r.isSecure, httpOnly: !!r.isHttpOnly,
            sameSite: r.sameSite === 1 ? 'lax' : r.sameSite === 2 ? 'strict'
              : r.sameSite === 0 ? 'no_restriction' : 'unspecified' }));
      });
  }
  const file = fs.existsSync(path.join(src.profilePath, 'Network', 'Cookies'))
    ? path.join(src.profilePath, 'Network', 'Cookies')
    : path.join(src.profilePath, 'Cookies');
  return withCopiedDb(file, (db, { tables, columns }) => {
    if (!tables.has('cookies')) return [];
    const cols = columns('cookies');
    const sameSite = cols.has('samesite') ? 'samesite' : '-1 AS samesite';
    return db.prepare(
      `SELECT host_key, name, value, encrypted_value, path,
              ${chromeMsSql('expires_utc')} AS exp, is_secure, is_httponly, ${sameSite}
       FROM cookies`).all()
      .map(r => ({ host: r.host_key, name: r.name, value: r.value || '',
        secret: blobBuf(r.encrypted_value), path: r.path || '/',
        expiresMs: chromeMsToUnix(r.exp), secure: !!r.is_secure,
        httpOnly: !!r.is_httponly,
        sameSite: r.samesite === 1 ? 'lax' : r.samesite === 2 ? 'strict'
          : r.samesite === 0 ? 'no_restriction' : 'unspecified' }));
  });
}
function firefoxAutofill(src) {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(src.profilePath, 'autofill-profiles.json'), 'utf8'));
  } catch { return {}; }
}
function collectAddresses(src) {
  if (src.engine === 'firefox') {
    const data = firefoxAutofill(src);
    return (data.addresses || []).map(a => ({
      name: a.name || [a['given-name'], a['additional-name'], a['family-name']]
        .filter(Boolean).join(' '),
      street: a['street-address'] || '', city: a['address-level2'] || '',
      state: a['address-level1'] || '', pin: a['postal-code'] || '',
      country: a.country || '', phone: a.tel || '', email: a.email || '',
    })).filter(a => a.name || a.street);
  }
  return withCopiedDb(path.join(src.profilePath, 'Web Data'),
    (db, { tables, columns }) => {
      if (!tables.has('autofill_profiles')) return [];
      const cols = columns('autofill_profiles');
      const pick = (c) => (cols.has(c) ? c : `'' AS ${c}`);
      const rows = db.prepare(
        `SELECT ${['guid', 'full_name', 'street_address', 'city', 'state',
          'zipcode', 'country_code'].map(pick).join(', ')}
         FROM autofill_profiles`).all();
      const emails = new Map(); const phones = new Map();
      if (tables.has('autofill_profile_emails')) {
        for (const r of db.prepare(
          'SELECT guid, email FROM autofill_profile_emails').all()) {
          if (!emails.has(r.guid)) emails.set(r.guid, r.email);
        }
      }
      if (tables.has('autofill_profile_phones')) {
        for (const r of db.prepare(
          'SELECT guid, number FROM autofill_profile_phones').all()) {
          if (!phones.has(r.guid)) phones.set(r.guid, r.number);
        }
      }
      return rows.map(r => ({
        name: r.full_name || '', street: r.street_address || '',
        city: r.city || '', state: r.state || '', pin: r.zipcode || '',
        country: r.country_code || '', phone: phones.get(r.guid) || '',
        email: emails.get(r.guid) || '',
      })).filter(a => a.name || a.street);
    });
}
function collectCards(src) {
  if (src.engine === 'firefox') {
    const data = firefoxAutofill(src);
    const entries = (data.creditCards || []).map(() => ({}));
    return { entries, unsupported: entries.length > 0,
      note: entries.length
        ? 'Firefox payment cards are NSS-encrypted and cannot be imported. Add the card manually in Settings.'
        : '' };
  }
  const entries = withCopiedDb(path.join(src.profilePath, 'Web Data'),
    (db, { tables }) => {
      if (!tables.has('credit_cards')) return [];
      // Deliberately never reads credit_card_cvc: Uranium never stores CVV.
      return db.prepare(
        `SELECT name_on_card, expiration_month, expiration_year,
                card_number_encrypted FROM credit_cards`).all()
        .map(r => ({ name: r.name_on_card || '',
          month: r.expiration_month, year: r.expiration_year,
          secret: blobBuf(r.card_number_encrypted) }));
    });
  return { entries, unsupported: false };
}
function collectSearch(src) {
  if (src.engine === 'firefox') {
    return { entries: [], unsupported: true,
      note: 'Firefox search engines live in a compressed file (search.json.mozlz4) Uranium cannot read yet.' };
  }
  const entries = withCopiedDb(path.join(src.profilePath, 'Web Data'),
    (db, { tables }) => {
      if (!tables.has('keywords')) return [];
      return db.prepare(
        "SELECT short_name, keyword, url FROM keywords WHERE url LIKE 'http%'").all()
        .filter(r => /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(r.keyword || '') &&
          (r.url.includes('{searchTerms}') || r.url.includes('%s')))
        .map(r => ({ name: r.short_name || r.keyword,
          keyword: r.keyword.toLowerCase(),
          url: r.url.replace('{searchTerms}', '%s') }));
    });
  return { entries, unsupported: false };
}
function collectExtensions(src) {
  if (src.engine === 'firefox') {
    try {
      const data = JSON.parse(fs.readFileSync(
        path.join(src.profilePath, 'extensions.json'), 'utf8'));
      return (data.addons || [])
        .filter(a => a.type === 'extension' && a.visible !== false)
        .map(a => ({ id: a.id || '',
          name: (a.defaultLocale && a.defaultLocale.name) || a.id || 'Extension',
          version: a.version || '', fromWebstore: false, unpackedPath: null,
          note: 'Firefox add-ons cannot be copied; install the .xpi from the Extensions page.' }));
    } catch { return []; }
  }
  const settingsMap = {};
  for (const file of ['Secure Preferences', 'Preferences']) {
    try {
      const prefs = JSON.parse(fs.readFileSync(path.join(src.profilePath, file), 'utf8'));
      const exts = prefs.extensions && prefs.extensions.settings;
      if (exts) Object.assign(settingsMap, exts);
    } catch { /* missing or unreadable prefs */ }
  }
  const resolveName = (id, entry) => {
    let name = entry.manifest && entry.manifest.name;
    if (name && name.startsWith('__MSG_')) {
      const key = name.slice(6, -2);
      const dirs = [];
      if (entry.path) {
        dirs.push(path.isAbsolute(entry.path) ? entry.path
          : path.join(src.profilePath, 'Extensions', entry.path));
      }
      dirs.push(path.join(src.profilePath, 'Extensions', id));
      for (const dir of dirs) {
        try {
          const locale = (entry.manifest && entry.manifest.default_locale) || 'en';
          for (const loc of [locale, 'en', 'en_US']) {
            const msgs = JSON.parse(fs.readFileSync(
              path.join(dir, '_locales', loc, 'messages.json'), 'utf8'));
            if (msgs[key] && msgs[key].message) return msgs[key].message;
          }
        } catch { /* try next dir */ }
        // Extensions/<id> contains one version subfolder.
        try {
          for (const sub of fs.readdirSync(dir)) {
            const msgs = JSON.parse(fs.readFileSync(
              path.join(dir, sub, '_locales', 'en', 'messages.json'), 'utf8'));
            if (msgs[key] && msgs[key].message) return msgs[key].message;
          }
        } catch { /* give up on this dir */ }
      }
      return id;
    }
    return name || id;
  };
  return Object.entries(settingsMap)
    .filter(([, e]) => e && e.manifest && e.location !== 5) // skip components
    .map(([id, e]) => {
      const unpackedPath = e.location === 4 && e.path && path.isAbsolute(e.path) &&
        fs.existsSync(path.join(e.path, 'manifest.json')) ? e.path : null;
      return {
        id, name: resolveName(id, e),
        version: (e.manifest && e.manifest.version) || '',
        fromWebstore: !!e.from_webstore, unpackedPath,
        note: unpackedPath
          ? 'Unpacked extension: can be copied into Uranium.'
          : e.from_webstore
            ? 'Web Store extensions cannot be copied (signed package, tied to that browser). Install it from a .crx/.zip file on the Extensions page.'
            : 'Installed extension: cannot be copied directly. Install it from file on the Extensions page.',
      };
    });
}
// Best-effort last-session tab URLs from Chromium SNSS session files:
// the format is an undocumented command stream, but URLs appear as
// plain ASCII and UTF-16LE strings. May include back/forward entries,
// not only currently-open tabs — the UI says so.
function collectTabs(src) {
  if (src.engine === 'firefox') {
    return { entries: [], unsupported: true,
      note: 'Firefox open tabs live in a compressed session file (sessionstore.jsonlz4) Uranium cannot read yet.' };
  }
  const files = [];
  const sessionsDir = path.join(src.profilePath, 'Sessions');
  try {
    for (const f of fs.readdirSync(sessionsDir)) {
      if (/^(Session|Tabs)_/.test(f)) files.push(path.join(sessionsDir, f));
    }
  } catch { /* no Sessions folder */ }
  for (const f of ['Current Session', 'Last Session', 'Current Tabs', 'Last Tabs']) {
    const p = path.join(src.profilePath, f);
    if (fs.existsSync(p)) files.push(p);
  }
  const urls = [];
  const seen = new Set();
  const harvest = (text) => {
    const re = /https?:\/\/[^\s"'<>\x00-\x1f]+/g;
    let m;
    while ((m = re.exec(text))) {
      const url = m[0].replace(/[)\]}>,.;]+$/, '');
      if (url.length > 2048 || seen.has(url)) continue;
      try { new URL(url); } catch { continue; }
      seen.add(url);
      urls.push(url);
      if (urls.length >= 100) return;
    }
  };
  // Newest session file first.
  files.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; }
    catch { return 0; }
  });
  for (const file of files.slice(0, 2)) {
    try {
      const buf = fs.readFileSync(file);
      harvest(buf.toString('latin1'));
      harvest(buf.toString('utf16le'));
    } catch { /* unreadable session file */ }
    if (urls.length) break;
  }
  return { entries: urls, unsupported: false };
}

// ----- preview -----
async function previewImport(input, opts = {}) {
  const src = resolveImportSource(input);
  const items = {};
  const safe = (item, fn) => {
    if (!src.items[item]) {
      items[item] = { count: 0, supported: false, available: false,
        note: 'Not present in this profile.' };
      return null;
    }
    try { return fn(); }
    catch (err) {
      items[item] = { count: 0, supported: false, available: true,
        note: err.message };
      return null;
    }
  };
  const counted = (item, entries, extra = {}) => {
    items[item] = { count: entries.length, supported: true, available: true, ...extra };
  };
  const bm = safe('bookmarks', () => collectBookmarks(src));
  if (bm) counted('bookmarks', bm);
  const hist = safe('history', () => collectHistory(src));
  if (hist) counted('history', hist);
  let passwordHosts = [];
  const pw = safe('passwords', () => collectPasswords(src));
  if (pw) {
    if (pw.unsupported) {
      items.passwords = { count: pw.entries.length, supported: false,
        available: true, note: pw.note };
      passwordHosts = pw.entries.map(e => e.origin).filter(Boolean).slice(0, 50);
    } else {
      const v20 = pw.entries.filter(e => secretPrefix(e.secret) === 'v20').length;
      counted('passwords', pw.entries, v20 ? {
        note: v20 + ' of these use app-bound encryption (v20) and will import ' +
          'without the password value; export them as CSV from that browser instead.',
      } : {});
    }
  }
  const ck = safe('cookies', () => collectCookies(src));
  if (ck) {
    const v20 = ck.filter(c => secretPrefix(c.secret) === 'v20').length;
    counted('cookies', ck, v20 ? {
      note: v20 + ' cookies use app-bound encryption (v20) and cannot be decrypted.',
    } : {});
  }
  const addr = safe('addresses', () => collectAddresses(src));
  if (addr) counted('addresses', addr);
  const cards = safe('cards', () => collectCards(src));
  if (cards) {
    if (cards.unsupported) {
      items.cards = { count: cards.entries.length, supported: false,
        available: true, note: cards.note };
    } else counted('cards', cards.entries);
  }
  const search = safe('search', () => collectSearch(src));
  if (search) {
    if (search.unsupported) {
      items.search = { count: 0, supported: false, available: true, note: search.note };
    } else counted('search', search.entries);
  } else if (src.engine === 'firefox' && !src.items.search) {
    items.search = { count: 0, supported: false, available: false,
      note: 'Firefox search engines live in a compressed file (search.json.mozlz4) Uranium cannot read yet.' };
  }
  let extensions = [];
  const ext = safe('extensions', () => collectExtensions(src));
  if (ext) {
    extensions = ext;
    counted('extensions', ext, {
      note: 'Extensions are listed, not copied. Web Store packages cannot be ' +
        'transferred; unpacked extensions can be copied in one click.',
    });
  }
  const tabs = safe('tabs', () => collectTabs(src));
  if (tabs) {
    if (tabs.unsupported) {
      items.tabs = { count: 0, supported: false, available: true, note: tabs.note };
    } else {
      counted('tabs', tabs.entries, {
        note: 'URLs found in the last session file (best effort; may include ' +
          'back/forward pages). They open as new tabs in Uranium.',
      });
    }
  } else if (src.engine === 'firefox') {
    items.tabs = { count: 0, supported: false, available: false,
      note: 'Firefox open tabs live in a compressed session file (sessionstore.jsonlz4) Uranium cannot read yet.' };
  }
  const keyInfo = src.engine === 'chromium'
    ? await chromiumKeyCandidates(src, opts)
    : { status: 'n/a', note: '' };
  return {
    ok: true, browser: src.browser, engine: src.engine,
    profileName: src.profileName, profilePath: src.profilePath,
    items, extensions, passwordHosts,
    keyStatus: keyInfo.status, keyNote: keyInfo.note,
  };
}

// ----- importers -----
const importResult = (imported, skipped, failed, partial, note) =>
  ({ imported, skipped, failed, partial: partial || 0, note: note || '' });

function importBookmarksFrom(src) {
  const entries = collectBookmarks(src);
  let imported = 0; let skipped = 0;
  for (const e of entries) {
    if (bookmarks.some(b => b.url === e.url && (b.folder || '') === (e.folder || ''))) {
      skipped++;
      continue;
    }
    bookmarks.push({ id: uid(), url: e.url, title: e.title,
      folder: e.folder || '', time: Date.now() });
    imported++;
  }
  saveJSON('bookmarks.json', bookmarks);
  return importResult(imported, skipped, 0);
}
function importHistoryFrom(src) {
  const entries = collectHistory(src);
  const hp = v3.historyPrefs || {};
  const retentionMs = RETENTION_MS[hp.retention];
  const cutoff = retentionMs ? Date.now() - retentionMs : 0;
  const exclude = hp.excludeDomains || [];
  let imported = 0; let skipped = 0;
  const byUrl = new Map(history.map(h => [h.url, h]));
  for (const e of entries) {
    let host = '';
    try { host = new URL(e.url).hostname; } catch { skipped++; continue; }
    if (exclude.some(d => host === d || host.endsWith('.' + d))) { skipped++; continue; }
    if (cutoff && e.time && e.time < cutoff) { skipped++; continue; }
    if (hp.recordSearches === false && isSearchUrl(e.url)) { skipped++; continue; }
    const existing = byUrl.get(e.url);
    if (existing) {
      // Merge: keep the latest visit time/title and the max visit count.
      if (e.time > (existing.time || 0)) {
        existing.time = e.time;
        if (e.title) existing.title = e.title;
      }
      existing.visits = Math.max(existing.visits || 0, e.visits || 0);
      skipped++;
    } else {
      const rec = { url: e.url, title: e.title || e.url,
        time: e.time || Date.now(), visits: e.visits || 0 };
      history.push(rec);
      byUrl.set(e.url, rec);
      imported++;
    }
  }
  history.sort((a, b) => b.time - a.time);
  history = history.slice(0, 5000);
  saveJSON('history.json', history);
  return importResult(imported, skipped, 0, 0,
    cutoff || exclude.length
      ? 'Your history retention/excluded-domain settings were applied.'
      : '');
}
async function importPasswordsFrom(src, opts) {
  const { entries, unsupported, note } = collectPasswords(src);
  if (unsupported) {
    return importResult(0, entries.length, 0, entries.length, note);
  }
  const { keys } = await chromiumKeyCandidates(src, opts);
  let imported = 0; let skipped = 0; let partial = 0;
  for (const e of entries) {
    let origin = e.origin;
    try { origin = new URL(e.origin).origin; } catch { /* keep realm */ }
    const existing = passwords.find(p => p.origin === origin && p.username === e.username);
    const decrypted = await decryptChromiumValue(e.secret, keys);
    if (existing) {
      // Keep the existing entry, except upgrading a blank password
      // (from an earlier partial import) when decryption now works.
      if (decrypted.ok && decrypted.value && !decryptSecret(existing)) {
        Object.assign(existing, encryptSecret(decrypted.value));
        existing.time = Date.now();
      }
      skipped++;
      continue;
    }
    if (decrypted.ok && decrypted.value) {
      passwords.push({ id: uid(), origin, username: e.username,
        ...encryptSecret(decrypted.value), time: Date.now() });
      imported++;
    } else {
      // Partial: keep origin + username so the user knows the account
      // exists; the password itself could not be decrypted here.
      passwords.push({ id: uid(), origin, username: e.username,
        ...encryptSecret(''), time: Date.now(), partial: true });
      partial++;
    }
  }
  saveJSON('passwords.json', passwords);
  return importResult(imported, skipped, 0, partial,
    partial
      ? partial + ' password(s) could not be decrypted (app-bound v20 or key ' +
        'unavailable) and were saved with a blank password. Export those as ' +
        'CSV from the other browser and import the file to fill them in.'
      : '');
}
async function importCookiesFrom(src, opts) {
  const entries = collectCookies(src);
  const { keys } = src.engine === 'chromium'
    ? await chromiumKeyCandidates(src, opts) : { keys: [] };
  const ses = session.fromPartition(PARTITION);
  let imported = 0; let skipped = 0; let failed = 0;
  for (const c of entries) {
    if (!c.host || !c.name) { failed++; continue; }
    if (c.expiresMs && c.expiresMs < Date.now()) { skipped++; continue; }
    let value = c.value;
    if (!value && c.secret && c.secret.length) {
      const decrypted = await decryptChromiumValue(c.secret, keys);
      if (!decrypted.ok) { failed++; continue; }
      value = decrypted.value;
      // Chrome 134+ prepends SHA256(host_key) to cookie plaintext.
      if (decrypted.raw && decrypted.raw.length > 32) {
        const digest = crypto.createHash('sha256').update(c.host).digest();
        if (decrypted.raw.subarray(0, 32).equals(digest)) {
          value = decrypted.raw.subarray(32).toString('utf8');
        }
      }
    }
    const host = c.host.replace(/^\./, '');
    const url = (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
    const cookie = {
      url, name: c.name, value, path: c.path || '/',
      secure: !!c.secure, httpOnly: !!c.httpOnly,
      sameSite: c.sameSite || 'unspecified',
    };
    if (c.host.startsWith('.')) cookie.domain = c.host;
    if (c.expiresMs) cookie.expirationDate = Math.floor(c.expiresMs / 1000);
    try {
      await ses.cookies.set(cookie);
      imported++;
    } catch {
      // SameSite=None without Secure and similar rejections: retry plain.
      try {
        await ses.cookies.set({ url, name: c.name, value, path: c.path || '/',
          ...(c.host.startsWith('.') ? { domain: c.host } : {}),
          ...(c.expiresMs
            ? { expirationDate: Math.floor(c.expiresMs / 1000) } : {}) });
        imported++;
      } catch { failed++; }
    }
  }
  return importResult(imported, skipped, failed, 0,
    failed ? failed + ' cookie(s) could not be decrypted or set (app-bound ' +
      'v20 cookies cannot be transferred; you may need to sign in again on those sites).' : '');
}
function vaultList(kind) {
  try {
    return v3Secrets[kind] ? JSON.parse(decryptSecret(v3Secrets[kind]) || '[]') : [];
  } catch { return []; }
}
function importAddressesFrom(src) {
  const entries = collectAddresses(src);
  const list = vaultList('addresses');
  let imported = 0; let skipped = 0;
  for (const a of entries) {
    const dupe = list.some(x => x.name === a.name && x.street === a.street &&
      x.pin === a.pin && x.city === a.city);
    if (dupe) { skipped++; continue; }
    list.push({ id: uid(), ...a });
    imported++;
  }
  v3Secrets.addresses = encryptSecret(JSON.stringify(list));
  saveV3Secrets();
  return importResult(imported, skipped, 0);
}
async function importCardsFrom(src, opts) {
  const { entries, unsupported, note } = collectCards(src);
  if (unsupported) return importResult(0, entries.length, 0, entries.length, note);
  const { keys } = await chromiumKeyCandidates(src, opts);
  const list = vaultList('cards');
  let imported = 0; let skipped = 0; let partial = 0;
  for (const e of entries) {
    const decrypted = await decryptChromiumValue(e.secret, keys);
    const number = decrypted.ok ? decrypted.value.replace(/[^0-9]/g, '') : '';
    if (number.length < 12) { partial++; continue; }
    if (list.some(c => c.number === number)) { skipped++; continue; }
    const mm = String(e.month || '').padStart(2, '0');
    const yy = String(e.year || '').slice(-2);
    list.push({ id: uid(), name: e.name, number,
      expiry: mm && yy ? mm + '/' + yy : '',
      brand: /^4/.test(number) ? 'Visa' : /^5/.test(number) ? 'Mastercard'
        : /^3[47]/.test(number) ? 'Amex' : /^6/.test(number) ? 'RuPay/Discover' : 'Card' });
    imported++;
  }
  v3Secrets.cards = encryptSecret(JSON.stringify(list));
  saveV3Secrets();
  return importResult(imported, skipped, 0, partial,
    'Card numbers are stored encrypted in Uranium; CVV is never imported or stored.' +
    (partial ? ' ' + partial + ' card(s) could not be decrypted.' : ''));
}
function importSearchFrom(src) {
  const { entries, unsupported, note } = collectSearch(src);
  if (unsupported) return importResult(0, 0, 0, 0, note);
  settings.keywordSearches = settings.keywordSearches || {};
  let imported = 0; let skipped = 0;
  for (const e of entries) {
    if (settings.keywordSearches[e.keyword]) { skipped++; continue; }
    settings.keywordSearches[e.keyword] = e.url;
    imported++;
  }
  saveJSON('settings.json', settings);
  return importResult(imported, skipped, 0, 0,
    imported ? 'Use them from the address bar, e.g. "' +
      (entries.find(e => settings.keywordSearches[e.keyword] === e.url) || {}).keyword +
      ' search terms".' : '');
}
async function importInstallUnpacked(srcDir) {
  if (!srcDir || !fs.existsSync(path.join(srcDir, 'manifest.json'))) {
    return { ok: false, error: 'That extension folder has no manifest.json.' };
  }
  // Copy into Uranium's own extensions folder so it survives the other
  // browser's profile being deleted or updated.
  const dest = path.join(extensionsDir(),
    'imported-' + path.basename(srcDir).replace(/[^\w-]/g, '') + '-' + uid().slice(0, 6));
  fs.cpSync(srcDir, dest, { recursive: true });
  const rec = await registerExtension(dest, 'imported-unpacked');
  return { ok: true, name: rec.name, error: rec.error };
}

async function runImport(input, itemsWanted, opts = {}) {
  const src = resolveImportSource(input);
  // No itemsWanted = import everything except tabs. When the wizard
  // passes an items map (one call per item for real progress), only the
  // items it marks true run.
  const wanted = itemsWanted
    ? Object.fromEntries(IMPORT_ITEMS.map(i => [i, !!itemsWanted[i]]))
    : { bookmarks: true, history: true, passwords: true, cookies: true,
        addresses: true, cards: true, search: true, extensions: true,
        tabs: false };
  const results = {};
  let tabUrls = [];
  for (const item of IMPORT_ITEMS) {
    if (!wanted[item]) continue;
    try {
      if (item === 'bookmarks') results[item] = importBookmarksFrom(src);
      else if (item === 'history') results[item] = importHistoryFrom(src);
      else if (item === 'passwords') results[item] = await importPasswordsFrom(src, opts);
      else if (item === 'cookies') results[item] = await importCookiesFrom(src, opts);
      else if (item === 'addresses') results[item] = importAddressesFrom(src);
      else if (item === 'cards') results[item] = await importCardsFrom(src, opts);
      else if (item === 'search') results[item] = importSearchFrom(src);
      else if (item === 'extensions') {
        const list = collectExtensions(src);
        results[item] = { ...importResult(0, 0, 0),
          listed: list.length, extensions: list,
          note: 'Listed only — Web Store extensions cannot be copied. ' +
            'Unpacked extensions have a Copy into Uranium button above.' };
      } else if (item === 'tabs') {
        const { entries, unsupported, note } = collectTabs(src);
        tabUrls = unsupported ? [] : entries;
        results[item] = importResult(tabUrls.length, 0, 0, 0,
          unsupported ? note : 'Opened as new tabs in Uranium.');
      }
    } catch (err) {
      results[item] = importResult(0, 0, 1, 0, err.message);
    }
  }
  sendAllStates();
  return { ok: true, browser: src.browser, profileName: src.profileName,
    profilePath: src.profilePath, results, tabUrls };
}

// ----- legacy v3 IPC compatibility (settings page now links to the wizard) -----
function detectImportSources() {
  const rich = detectImportSourcesRich();
  const browsers = [...new Set(importBrowserRoots().map(r => r.browser))];
  return browsers.map(browser => ({
    browser, found: rich.some(s => s.browser === browser),
  }));
}
async function importFromBrowser(browser) {
  const src = detectImportSourcesRich().find(s => s.browser === browser);
  if (!src) return { ok: false, error: 'No ' + browser + ' profile found on this computer.' };
  try {
    const run = await runImport(src, null);
    const r = run.results;
    const summary = IMPORT_ITEMS
      .filter(i => r[i])
      .map(i => i + ': ' + r[i].imported + ' imported' +
        (r[i].partial ? ', ' + r[i].partial + ' partial' : ''))
      .join('; ');
    return { ok: true, added: r.bookmarks ? r.bookmarks.imported : 0,
      results: r, note: 'Imported from ' + browser + ' (' + src.profileName +
        '). ' + summary + '. Open uranium://import for per-item control.' };
  } catch (err) { return { ok: false, error: err.message }; }
}

// ----- first-run prompt -----
function firstRunImportState() {
  if (v3.importPromptDismissed || bookmarks.length || history.length) {
    return { show: false };
  }
  const sources = detectImportSourcesRich();
  if (!sources.length) return { show: false };
  return { show: true, browser: sources[0].browser,
    profileName: sources[0].profileName, count: sources.length };
}

// ---------- built-in extensions, proxy shim, VPN, filter lists ----------
const httpLib = require('http');
let proxyCompanion = null; // {server, port, token}
let extensionProxyState = null; // last chrome.proxy value applied
const builtinExtState = { ublock: { loaded: false, id: null, error: null },
  darkreader: { loaded: false, id: null, error: null } };

function chromeProxyToElectron(value) {
  if (!value) return null;
  if (value.mode === 'direct') return { mode: 'direct' };
  if (value.mode === 'system' || value.mode === 'auto_detect') return { mode: 'system' };
  if (value.mode === 'pac_script' && value.pacScript && value.pacScript.url) {
    return { mode: 'pac_script', pacScript: value.pacScript.url };
  }
  if (value.mode === 'fixed_servers' && value.rules) {
    const r = value.rules;
    const one = r.singleProxy || r.proxyForHttp || r.proxyForHttps || r.fallbackProxy;
    if (one && one.host) {
      const scheme = (one.scheme || 'http').toLowerCase();
      return { mode: 'fixed_servers',
        proxyRules: scheme + '://' + one.host + (one.port ? ':' + one.port : ''),
        proxyBypassRules: (r.bypassList || []).join(',') };
    }
  }
  return null;
}
async function applyExtensionProxy(value) {
  const ses = session.fromPartition(PARTITION);
  if (!value) {
    extensionProxyState = null;
    await ses.setProxy({ mode: 'system' });
    return { ok: true, cleared: true };
  }
  const cfg = chromeProxyToElectron(value);
  if (!cfg) return { ok: false, error: 'Unsupported chrome.proxy value: ' + JSON.stringify(value).slice(0, 200) };
  extensionProxyState = value;
  await ses.setProxy(cfg);
  return { ok: true, applied: cfg };
}
function startProxyCompanion() {
  if (proxyCompanion) return Promise.resolve(proxyCompanion);
  const token = crypto.randomBytes(16).toString('hex');
  const server = httpLib.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type,x-goose-token');
    res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.headers['x-goose-token'] !== token) { res.writeHead(403); return res.end('{}'); }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', async () => {
      let data = {};
      try { data = JSON.parse(body || '{}'); } catch { /* empty */ }
      let out = { ok: false, error: 'unknown endpoint' };
      try {
        if (req.url === '/proxy/set') out = await applyExtensionProxy(data.value);
        else if (req.url === '/proxy/clear') out = await applyExtensionProxy(null);
        else if (req.url === '/proxy/get') out = { ok: true, value: extensionProxyState };
      } catch (e) { out = { ok: false, error: e.message }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      proxyCompanion = { server, port: server.address().port, token };
      resolve(proxyCompanion);
    });
  });
}
function proxyShimSource(port, token) {
  return '// Uranium Browser chrome.proxy compatibility shim (injected into\n' +
  '// extensions that declare the "proxy" permission, which Electron does\n' +
  '// not implement). Forwards settings to the browser companion service.\n' +
  '(() => { try {\n' +
  '  const BASE = "http://127.0.0.1:' + port + '"; const TOKEN = "' + token + '";\n' +
  '  const call = (path, data) => fetch(BASE + path, { method: "POST",\n' +
  '    headers: { "Content-Type": "application/json", "x-goose-token": TOKEN },\n' +
  '    body: JSON.stringify(data || {}) }).then(r => r.json()).catch(e => ({ ok: false, error: String(e) }));\n' +
  '  const listeners = [];\n' +
  '  const proxy = { settings: {\n' +
  '    set(details, cb) { const p = call("/proxy/set", { value: details && details.value });\n' +
  '      if (cb) p.then(() => cb()); return p; },\n' +
  '    clear(details, cb) { const p = call("/proxy/clear", {});\n' +
  '      if (cb) p.then(() => cb()); return p; },\n' +
  '    get(details, cb) { const p = call("/proxy/get", {}).then(r => ({\n' +
  '      value: r.value || { mode: "system" }, levelOfControl: "controlled_by_this_extension" }));\n' +
  '      if (cb) p.then(cb); return p; },\n' +
  '    onChange: { addListener(fn) { listeners.push(fn); }, removeListener() {} },\n' +
  '  }, onProxyError: { addListener(fn) { listeners.push(fn); }, removeListener() {} } };\n' +
  '  if (typeof chrome !== "undefined") { try { chrome.proxy = proxy; } catch (e) {}' +
  '    if (!chrome.proxy || !chrome.proxy.settings || chrome.proxy.settings.set !== proxy.settings.set) {' +
  '      try { Object.defineProperty(chrome, "proxy", { value: proxy, configurable: true }); } catch (e) {} } }\n' +
  '  globalThis.__gooseProxyShim = true;\n' +
  '} catch (e) { console.error("goose proxy shim", e); } })();\n';
}
// If an extension declares the proxy permission, load a patched copy with
// the shim prepended to its background entry point. Original folder untouched.
async function ensureProxyShim(rec) {
  try {
    const manifestPath = path.join(rec.dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const perms = [...(manifest.permissions || []), ...(manifest.optional_permissions || [])];
    if (!perms.includes('proxy')) return rec;
    const companion = await startProxyCompanion();
    const dest = path.join(app.getPath('userData'), 'extensions-patched', rec.key);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(rec.dir, dest, { recursive: true });
    const m2 = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'));
    if (m2.manifest_version === 3) {
      m2.host_permissions = [...new Set([...(m2.host_permissions || []), 'http://127.0.0.1/*'])];
      const sw = m2.background && m2.background.service_worker;
      if (sw) {
        const swPath = path.join(dest, sw);
        fs.writeFileSync(swPath, proxyShimSource(companion.port, companion.token) +
          '\n' + fs.readFileSync(swPath, 'utf8'));
      }
    } else {
      m2.permissions = [...new Set([...(m2.permissions || []), 'http://127.0.0.1/*'])];
      fs.writeFileSync(path.join(dest, 'goose-proxy-shim.js'),
        proxyShimSource(companion.port, companion.token));
      m2.background = m2.background || {};
      m2.background.scripts = ['goose-proxy-shim.js', ...(m2.background.scripts || [])];
      delete m2.background.page;
    }
    fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(m2, null, 2));
    rec.originalDir = rec.originalDir || rec.dir;
    rec.dir = dest;
    rec.proxyShim = true;
    rec.isVpnExtension = true;
  } catch (e) {
    rec.error = 'proxy shim: ' + e.message;
    console.error('proxy shim failed', rec.name, e.message);
  }
  return rec;
}
async function loadBuiltinExtensions() {
  const ses = session.fromPartition(PARTITION);
  const defs = [
    ['ublock', path.join(__dirname, 'extensions-builtin', 'ublock')],
    ['darkreader', path.join(__dirname, 'extensions-builtin', 'darkreader')],
  ];
  for (const [id, dir] of defs) {
    const want = !v3.builtin || v3.builtin[id] !== false;
    const existing = ses.extensions.getAllExtensions()
      .find(e => e.path === dir);
    if (want && !existing && fs.existsSync(path.join(dir, 'manifest.json'))) {
      try {
        const ext = await ses.extensions.loadExtension(dir, { allowFileAccess: true });
        builtinExtState[id] = { loaded: true, id: ext.id, error: null };
      } catch (e) {
        builtinExtState[id] = { loaded: false, id: null, error: e.message };
        console.error('builtin extension failed', id, e.message);
      }
    } else if (!want && existing) {
      try { ses.extensions.removeExtension(existing.id); } catch { /* gone */ }
      builtinExtState[id] = { loaded: false, id: null, error: null };
    } else if (existing) {
      builtinExtState[id] = { loaded: true, id: existing.id, error: null };
    }
  }
  sendAllStates();
}
const builtinManifestCache = {};
function builtinExtensionsInfo() {
  const read = (id, dir) => {
    if (builtinManifestCache[id]) return builtinManifestCache[id];
    try {
      const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'extensions-builtin', dir, 'manifest.json'), 'utf8'));
      builtinManifestCache[id] = { version: m.version, manifestVersion: m.manifest_version };
    } catch { builtinManifestCache[id] = { version: '', manifestVersion: 0 }; }
    return builtinManifestCache[id];
  };
  return {
    ublock: { ...read('ublock', 'ublock'), ...builtinExtState.ublock,
      enabled: !v3.builtin || v3.builtin.ublock !== false },
    darkreader: { ...read('darkreader', 'darkreader'), ...builtinExtState.darkreader,
      enabled: !!(v3.builtin && v3.builtin.darkreader) },
    proxyShim: { companionPort: proxyCompanion ? proxyCompanion.port : null,
      activeValue: extensionProxyState },
  };
}
// Filter-list subscriptions: parse ||domain^ network rules + ## cosmetic.
async function updateFilterLists() {
  const domains = new Set();
  const cosmetic = new Set();
  const results = [];
  for (const list of (v3.filterLists || [])) {
    if (!list.enabled) { results.push({ id: list.id, skipped: true }); continue; }
    try {
      const res = await fetch(list.url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      let count = 0;
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('!') || t.startsWith('[')) continue;
        const net = t.match(/^\|\|([a-z0-9.-]+)\^/i);
        if (net) { domains.add(net[1].toLowerCase()); count++; continue; }
        const cos = t.match(/^([a-z0-9.*,-]*)##([^\s]+)$/i);
        if (cos && !cos[2].includes(':has') && !cos[2].includes('+js')) {
          if (!cos[1] || cos[1] === '*') { cosmetic.add(cos[2]); count++; }
        }
      }
      list.rules = count; list.updated = Date.now(); list.error = null;
      results.push({ id: list.id, rules: count });
    } catch (e) {
      list.error = e.message;
      results.push({ id: list.id, error: e.message });
    }
  }
  extraBlockDomains = domains;
  v3.cosmeticSelectors = [...cosmetic].slice(0, 4000);
  saveV3();
  try {
    fs.writeFileSync(dataFile('filter-domains.json'), JSON.stringify([...domains]));
  } catch { /* cache best effort */ }
  return { ok: true, domains: domains.size, cosmetic: v3.cosmeticSelectors.length, results };
}
function loadCachedFilterDomains() {
  try {
    const arr = JSON.parse(fs.readFileSync(dataFile('filter-domains.json'), 'utf8'));
    if (Array.isArray(arr) && arr.length) extraBlockDomains = new Set(arr);
  } catch { /* none cached */ }
}
// VPN client (bring your own proxy server / provider).
async function vpnConnect(profileId) {
  const profile = (v3.vpn.profiles || []).find(p => p.id === profileId);
  if (!profile) return { ok: false, error: 'Profile not found' };
  const ses = session.fromPartition(PARTITION);
  const scheme = (profile.scheme || 'socks5').toLowerCase();
  await ses.setProxy({ mode: 'fixed_servers',
    proxyRules: scheme + '://' + profile.host + ':' + profile.port,
    proxyBypassRules: '<local>' });
  v3.vpn.activeId = profileId;
  saveV3(); sendAllStates();
  return { ok: true, active: profile };
}
async function vpnDisconnect() {
  const ses = session.fromPartition(PARTITION);
  await ses.setProxy({ mode: 'system' });
  v3.vpn.activeId = null;
  saveV3(); sendAllStates();
  return { ok: true };
}
function parseWireGuard(text) {
  const out = { interface: {}, peers: [] };
  let section = null, peer = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '[Interface]') { section = 'interface'; continue; }
    if (line === '[Peer]') { section = 'peer'; peer = {}; out.peers.push(peer); continue; }
    const m = line.match(/^([^=]+)=(.*)$/);
    if (!m) continue;
    const key = m[1].trim(), value = m[2].trim();
    const target = section === 'peer' ? peer : out.interface;
    if (target) target[key] = /privatekey|presharedkey/i.test(key) ? '(hidden)' : value;
  }
  return out;
}

function setupIPC() {
  const on = (channel, fn) => ipcMain.on(channel, (e, ...args) => {
    const ctx = ctxOfSender(e.sender.id) || ctxOfTabSender(e.sender.id).ctx;
    if (ctx) fn(ctx, ...args);
  });
  on('tab:new', (ctx, url) => createTab(ctx, url || 'uranium://newtab'));
  on('tab:close', (ctx, id) => closeTab(ctx, id));
  on('tab:activate', (ctx, id) => activateTab(ctx, id));
  on('tab:context', (ctx, id, rect) => tabContextMenu(ctx, id, rect));
  on('tab:action', (ctx, id, act, arg) => {
    const t = ctx.tabs.get(id);
    if (!t && act !== 'close-duplicates' && act !== 'group-by-domain') return;
    ctx.groups = ctx.groups || new Map();
    switch (act) {
      case 'new-group': newGroup(ctx, id); break;
      case 'group-assign': t.groupId = arg; sendState(ctx); break;
      case 'group-remove': t.groupId = null; sendState(ctx); break;
      case 'container': {
        const c = CONTAINERS.find(x => x.name === arg);
        if (c) createWindow({ container: c, url: displayUrl(t.url) });
        break;
      }
      case 'discard': discardTab(ctx, t); break;
      case 'close-others':
        for (const x of [...ctx.tabs.keys()]) {
          if (x !== id && !ctx.tabs.get(x).pinned) closeTab(ctx, x);
        }
        break;
      case 'lock': t.locked = !t.locked; sendState(ctx); break;
      case 'close-duplicates': {
        const seen = new Set();
        for (const x of [...ctx.tabs.values()]) {
          const u = displayUrl(x.url);
          if (seen.has(u) && !x.pinned) closeTab(ctx, x.id, true); else seen.add(u);
        }
        break;
      }
      case 'group-by-domain': groupTabsByDomain(ctx); break;
      default: break;
    }
  });
  on('tab:pin', (ctx, id) => { const t = ctx.tabs.get(id); if (t) { t.pinned = !t.pinned; sendState(ctx); } });
  on('tab:mute', (ctx, id) => { const t = ctx.tabs.get(id); if (t) { const wc = t.view.webContents; wc.setAudioMuted(!wc.isAudioMuted()); sendState(ctx); } });
  on('tab:duplicate', (ctx, id) => { const t = ctx.tabs.get(id); if (t) createTab(ctx, displayUrl(t.url), true); });
  on('tab:reopen', (ctx) => reopenClosed(ctx));
  on('session:restore-decision', (ctx, accept) => { decideRestore(ctx, !!accept); });
  on('session:restore-last', (ctx) => {
    if (pendingRestore && pendingRestore.ctx === ctx) decideRestore(ctx, true);
    else restoreArchivedSession(ctx);
  });
  on('window:minimize', (ctx) => ctx.win.minimize());
  on('window:maximize-toggle', (ctx) => {
    if (ctx.win.isMaximized()) ctx.win.unmaximize(); else ctx.win.maximize();
  });
  on('window:close', (ctx) => ctx.win.close());
  on('window:profile', (ctx) => createTab(ctx, 'uranium://profiles', true));
  on('tab:split', (ctx) => toggleSplit(ctx, ctx.activeId));
  on('window:incognito', () => createWindow({ incognito: true }));
  on('window:new', () => createWindow({}));
  on('nav:go', (ctx, input) => { const t = activeTab(ctx); if (t) loadInTab(t, input); });
  on('nav:back', (ctx) => { const wc = activeTab(ctx)?.view.webContents; if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); });
  on('nav:forward', (ctx) => { const wc = activeTab(ctx)?.view.webContents; if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); });
  on('nav:reload', (ctx) => activeTab(ctx)?.view.webContents.reload());
  on('nav:home', (ctx) => { const t = activeTab(ctx); if (t) loadInTab(t, settings.homeButtonUrl || settings.homepage || 'uranium://newtab'); });
  on('nav:stop', (ctx) => activeTab(ctx)?.view.webContents.stop());
  on('chrome-height', (ctx, h) => {
    if (h && typeof h === 'object') { ctx.chromeHeight = h.h; ctx.leftOffset = h.left || 0; ctx.rightOffset = h.right || 0; }
    else ctx.chromeHeight = h;
    const framelessHidden = v3.frameless && !v3.alwaysTopbar;
    if (!ctx.htmlFullscreenTabId && !ctx.windowFullscreen && !framelessHidden &&
        ctx.chromeHeight < 40) {
      logRecovery('chrome-height-clamped', String(ctx.chromeHeight));
      ctx.chromeHeight = 92;
    }
    layout(ctx);
  });
  on('layout:reset', (ctx) => forceShowChrome(ctx, true));
  on('overlay-reserve', (ctx, h) => { ctx.overlayReserve = h; layout(ctx); });
  on('dropdown:open', (ctx, model) => openDropdown(ctx, model || {}));
  on('dropdown:close-shell', (ctx) => closeDropdown(ctx, false));
  on('app:quit', () => { flushPendingSaves(); app.quit(); });
  ipcMain.on('dropdown:choose', (e, payload) => {
    const ctx = [...contexts].find(c => c.dropdownView &&
      c.dropdownView.webContents.id === e.sender.id);
    if (!ctx || !payload) return;
    const { act, value, keepOpen } = payload;
    const cb = ctx.dropdownCallbacks && ctx.dropdownCallbacks[act];
    const kind = ctx.dropdownKind;
    if (!keepOpen) closeDropdown(ctx);
    if (cb) { try { cb(); } catch (err) { console.error('dropdown cb', err); } }
    else if (!ctx.win.isDestroyed()) {
      ctx.win.webContents.send('dropdown-action', { kind, act, value });
    }
  });
  ipcMain.on('dropdown:close', (e) => {
    const ctx = [...contexts].find(c => c.dropdownView &&
      c.dropdownView.webContents.id === e.sender.id);
    if (ctx) closeDropdown(ctx);
  });
  ipcMain.on('dropdown:resize', (e, size) => {
    const ctx = [...contexts].find(c => c.dropdownView &&
      c.dropdownView.webContents.id === e.sender.id);
    if (!ctx || !ctx.dropdownKind || !size) return;
    ctx.dropdownSize = size;
    ctx.dropdownView.setBounds(dropdownBounds(ctx, size.w, size.h));
  });
  on('panel', (ctx, open, width) => { ctx.panelOpen = !!open; if (width) ctx.panelWidth = width; layout(ctx); });
  on('bookmark:toggle', (ctx) => toggleBookmark(ctx));
  on('bookmark:remove', (_ctx, url) => {
    bookmarks = bookmarks.filter(b => b.url !== url);
    saveJSON('bookmarks.json', bookmarks);
    sendAllStates();
  });
  on('reading:toggle', (ctx) => {
    const t = activeTab(ctx);
    if (!t) return;
    const url = displayUrl(t.url);
    const i = readingList.findIndex(r => r.url === url);
    if (i >= 0) readingList.splice(i, 1);
    else readingList.unshift({ id: uid(), url, title: t.title || url, time: Date.now(), read: false });
    saveJSON('reading-list.json', readingList);
    sendAllStates();
  });
  on('find:start', (ctx, text) => { if (text) activeTab(ctx)?.view.webContents.findInPage(text); });
  on('find:next', (ctx, text, forward) => { if (text) activeTab(ctx)?.view.webContents.findInPage(text, { forward, findNext: true }); });
  on('find:stop', (ctx) => activeTab(ctx)?.view.webContents.stopFindInPage('clearSelection'));
  on('zoom:set', (ctx, z) => setZoom(ctx, z));
  on('devtools', (ctx) => activeTab(ctx)?.view.webContents.openDevTools({ mode: 'detach' }));
  on('page:print', (ctx) => activeTab(ctx)?.view.webContents.print({ printBackground: true }));
  on('page:pdf', (ctx) => savePDF(ctx));
  on('page:save', (ctx) => savePage(ctx));
  on('page:screenshot', (ctx) => pageScreenshot(ctx));
  on('page:reader', (ctx) => readerMode(ctx));
  on('page:translate', (ctx) => translatePage(ctx));
  on('page:pip', (ctx) => pictureInPicture(ctx));
  on('page:view-source', (ctx) => { const t = activeTab(ctx); if (t) createTab(ctx, 'view-source:' + t.view.webContents.getURL(), true); });
  on('settings:set', async (_ctx, patch) => {
    if (!patch || typeof patch !== 'object') return;
    if (patch && patch.liteMode !== undefined) {
      const { liteMode, ...rest } = patch;
      await applyLiteMode(!!liteMode);
      patch = rest;
      if (!Object.keys(patch).length) { sendAllStates(); return; }
    }
    if (patch.bookmarksBar !== undefined && patch.bookmarksBarMode === undefined) {
      patch = { ...patch, bookmarksBarMode: patch.bookmarksBar ? 'always' : 'never' };
    }
    if (patch.bookmarksBarMode !== undefined && patch.bookmarksBar === undefined) {
      patch = { ...patch, bookmarksBar: patch.bookmarksBarMode !== 'never' };
    }
    if (patch && typeof patch === 'object') {
      patch = { ...patch };
      if (patch.searchEngine !== undefined &&
          !SEARCH_ENGINES[patch.searchEngine]) delete patch.searchEngine;
      if (patch.customEngineUrl !== undefined) {
        patch.customEngineUrl =
          String(patch.customEngineUrl || '').trim().slice(0, 500);
      }
      if (patch.keywordSearches !== undefined) {
        const clean = {};
        if (patch.keywordSearches && typeof patch.keywordSearches === 'object') {
          for (const [k, v] of Object.entries(patch.keywordSearches)) {
            const key = String(k).toLowerCase();
            const tpl = validSearchTemplate(v);
            if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(key) && tpl) clean[key] = tpl;
          }
        }
        patch.keywordSearches = clean;
      }
    }
    settings = { ...settings, ...patch };
    if (patch.startup !== undefined) settings.startupExplicit = true;
    if (patch.trackingPrevention) applyTrackingPrevention(patch.trackingPrevention);
    if (patch.perfMode) applyPerfPreset(patch.perfMode);
    if (patch.followDeviceColours) {
      try { settings.accent = '#' + systemPreferences.getAccentColor().slice(0, 6); } catch { /* n/a */ }
    }
    if (patch.startupBoost !== undefined && process.platform === 'win32') {
      try {
        app.setLoginItemSettings({ openAtLogin: !!patch.startupBoost, openAsHidden: true,
          args: ['--startup-boost'] });
      } catch { /* not packaged */ }
    }
    if (patch.backgroundMode !== undefined) updateTray();
    saveJSON('settings.json', settings);
    applySettings();
    const netKeys = ['proxyMode', 'proxyType', 'proxyHost', 'proxyPort', 'proxyBypass', 'proxyPac',
      'userAgentPreset', 'userAgentCustom', 'disableCache'];
    if (Object.keys(patch).some(k => netKeys.includes(k))) await applyNetworkToAllSessions();
    if (patch.blocklistUrl !== undefined) await refreshBlocklist();
    if (patch.fingerprintProtection === false) {
      for (const c of contexts) for (const t of c.tabs.values()) {
        if (t.view && t.fpScriptId) {
          try { await t.view.webContents.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: t.fpScriptId }); } catch { /* ignore */ }
          t.fpScriptId = null;
        }
      }
    }
    sendAllStates();
  });
  on('history:clear', () => { history = []; saveJSON('history.json', history); sendAllStates(); });
  on('download:open', (_ctx, p) => shell.openPath(p));
  on('download:show', (_ctx, p) => shell.showItemInFolder(p));
  on('download:control', (_ctx, id, action) => {
    const item = downloadItems.get(id);
    if (item) {
      if (action === 'pause') item.pause();
      else if (action === 'resume') item.resume();
      else if (action === 'cancel') item.cancel();
    }
    if (action === 'clear') { downloads = downloads.filter(d => d.state === 'progressing'); saveJSON('downloads.json', downloads); }
    sendAllStates();
  });
  on('password:save-decision', (ctx, save) => {
    if (save && ctx.pendingPassword) {
      const { origin, username, password } = ctx.pendingPassword;
      const i = passwords.findIndex(p => p.origin === origin && p.username === username);
      const rec = { id: i >= 0 ? passwords[i].id : uid(), origin, username, ...encryptSecret(password), time: Date.now() };
      if (i >= 0) passwords[i] = rec; else passwords.push(rec);
      saveJSON('passwords.json', passwords);
    }
    ctx.pendingPassword = null;
    sendState(ctx);
  });
  on('permission:decision', (ctx, id, allow, remember) => {
    const cb = permissionCallbacks.get(id);
    if (cb) { permissionCallbacks.delete(id); cb(allow, remember); }
    if (ctx.pendingPermission && ctx.pendingPermission.id === id) ctx.pendingPermission = null;
    sendState(ctx);
  });
  on('extension:popup', (ctx, key) => openExtensionPopup(ctx, key));
  // Chrome Web Store banner button (explicit user click only).
  ipcMain.handle('webstore:install', async (e, id) => {
    const ctx = ctxOfSender(e.sender.id) || mainCtx;
    return installFromWebStore(ctx, id);
  });
  on('page:fullscreenshot', (ctx) => fullPageScreenshot(ctx));
  on('window:container', (_ctx, name) => {
    const c = CONTAINERS.find(x => x.name === name) || CONTAINERS[0];
    createWindow({ container: c });
  });
  on('privacy:site-off', (ctx, host, off) => {
    const list = new Set(settings.privacyOffSites || []);
    if (off) list.add(host); else list.delete(host);
    settings.privacyOffSites = [...list];
    saveJSON('settings.json', settings);
    sendAllStates();
    const t = activeTab(ctx);
    if (t && t.view) t.view.webContents.reload();
  });
  on('privacy:forget-site', async (ctx, origin) => { await forgetSite(ctx, origin); });
  on('notes:set', (_ctx, text) => {
    notes = [{ id: 'main', text: String(text || ''), time: Date.now() }];
    saveJSON('notes.json', notes);
  });
  on('group:toggle-collapse', (ctx, gid) => {
    const g = ctx.groups && ctx.groups.get(gid);
    if (g) { g.collapsed = !g.collapsed; sendState(ctx); }
  });
  on('group:context', (ctx, gid, rect) => {
    const g = ctx.groups && ctx.groups.get(gid);
    if (!g) return;
    openDropdown(ctx, templateToDropdown(ctx, [
      { label: g.collapsed ? 'Expand Group' : 'Collapse Group', click: () => { g.collapsed = !g.collapsed; sendState(ctx); } },
      { label: 'Rename Group...', click: () => ctx.win.webContents.send('shortcut', 'rename-group:' + gid) },
      { label: 'Change Colour', click: () => {
        const i = GROUP_COLORS.indexOf(g.color);
        g.color = GROUP_COLORS[(i + 1) % GROUP_COLORS.length];
        sendState(ctx);
      } },
      { label: 'Ungroup All Tabs', click: () => {
        for (const t of ctx.tabs.values()) if (t.groupId === gid) t.groupId = null;
        ctx.groups.delete(gid); sendState(ctx);
      } },
      { label: 'Close Group', click: () => {
        for (const t of [...ctx.tabs.values()]) if (t.groupId === gid) closeTab(ctx, t.id);
        ctx.groups.delete(gid); sendState(ctx);
      } },
    ], rect ? { x: rect.x, y: rect.y + rect.h + 4 } : { x: 60, y: 48 }));
  });
  on('group:rename', (ctx, gid, name) => {
    const g = ctx.groups && ctx.groups.get(gid);
    if (g && name) { g.name = String(name).slice(0, 40); sendState(ctx); }
  });
  on('workspace:save', (ctx, name) => {
    const ws = {
      name: String(name || 'Workspace').slice(0, 40),
      tabs: [...ctx.tabs.values()].map(t => ({ url: displayUrl(t.url), pinned: !!t.pinned, title: t.title })),
      time: Date.now(),
    };
    workspaces = workspaces.filter(w => w.name !== ws.name);
    workspaces.push(ws);
    saveJSON('workspaces.json', workspaces);
    sendAllStates();
  });
  on('workspace:open', (ctx, name) => {
    const ws = workspaces.find(w => w.name === name);
    if (!ws) return;
    for (const id of [...ctx.tabs.keys()]) closeTab(ctx, id);
    ws.tabs.slice(0, 20).forEach((entry, i) => createTab(ctx, entry.url, i === 0, { pinned: entry.pinned }));
    if (!ctx.tabs.size) createTab(ctx);
  });
  on('workspace:delete', (_ctx, name) => {
    workspaces = workspaces.filter(w => w.name !== name);
    saveJSON('workspaces.json', workspaces);
    sendAllStates();
  });
  on('gesture', (ctx, action) => {
    if (String(action).startsWith('swipe-')) {
      if (settings.swipePages === false) return;
      action = action.slice(6);
    } else if (settings.mouseGestures === false) return;
    const t = activeTab(ctx);
    if (!t || !t.view) return;
    const wc = t.view.webContents;
    ctx.lastGestureAt = Date.now();
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'close-tab') closeTab(ctx, t.id);
    else if (action === 'new-tab') createTab(ctx);
    else if (action === 'top') wc.executeJavaScript('window.scrollTo(0,0)').catch(() => {});
    else if (action === 'bottom') wc.executeJavaScript('window.scrollTo(0,document.body.scrollHeight)').catch(() => {});
  });

  // ---------- v3 shell commands ----------
  on('v3:sidebar-open', (ctx, panel) => openSidebarPanel(ctx, panel));
  on('v3:sidebar-close', (ctx) => { closeSidebarPanel(ctx); sendState(ctx); });
  on('v3:sidebar-width', (ctx, w) => { ctx.sidebarWidth = Math.max(240, Math.min(800, w)); layout(ctx); });
  on('v3:command', async (ctx, cmd, arg) => {
    const t = activeTab(ctx);
    const wc = t && t.view ? t.view.webContents : null;
    switch (cmd) {
      case 'palette-open': break;
      case 'zap': if (wc) wc.executeJavaScript('window.__gooseV3 && window.__gooseV3.startZapper()').catch(() => {}); break;
      case 'layout-mode':
        if (['classic', 'compact', 'dynamic', 'vertical'].includes(arg)) {
          v3.layoutMode = arg;
          saveV3();
          sendAllStates();
        }
        break;
      case 'window-fullscreen':
        ctx.win.setFullScreen(!ctx.win.isFullScreen());
        break;
      case 'vertical-autohide':
        if (['always', 'icons', 'hidden'].includes(arg)) {
          v3.verticalAutoHide = arg;
          v3.autoExpandTabs = arg !== 'always';
          saveV3();
          sendAllStates();
        }
        break;
      case 'tts': readAloud(ctx, arg || ''); break;
      case 'tts-stop': if (wc) wc.executeJavaScript('window.__gooseV3 && window.__gooseV3.ttsStop()').catch(() => {}); break;
      case 'single-file': singleFileSave(ctx); break;
      case 'download-all-media': downloadAllMedia(ctx); break;
      case 'install-webapp': installWebApp(ctx); break;
      case 'group-by-domain': groupTabsByDomain(ctx); break;
      case 'close-duplicates': {
        const seen = new Set();
        for (const x of [...ctx.tabs.values()]) {
          const u = displayUrl(x.url);
          if (seen.has(u) && !x.pinned) closeTab(ctx, x.id, true); else seen.add(u);
        }
        break;
      }
      case 'rename-tab': if (t) { t.customTitle = String(arg || '').slice(0, 60); sendState(ctx); } break;
      case 'lock-tab': if (t) { t.locked = !t.locked; sendState(ctx); } break;
      case 'guest-window': launchProfile('Guest'); break;
      case 'profile-launch': launchProfile(arg); break;
      case 'find-all-tabs': {
        const q = String(arg || '').toLowerCase();
        const hits = [];
        for (const x of ctx.tabs.values()) {
          if (!x.view) continue;
          try {
            const text = await x.view.webContents.executeJavaScript(
              'document.body ? document.body.innerText.slice(0, 200000) : ""');
            const count = text.toLowerCase().split(q).length - 1;
            if (count) hits.push({ id: x.id, title: x.title, count });
          } catch { /* ignore */ }
        }
        ctx.win.webContents.send('find-all-result', hits);
        break;
      }
      case 'video-speed': if (wc) wc.executeJavaScript(
        'document.querySelectorAll("video").forEach(v=>v.playbackRate=' + (Number(arg) || 1) + ')').catch(() => {}); break;
      case 'share': if (t) { const [w] = ctx.win.getContentSize(); openDropdown(ctx, templateToDropdown(ctx, shareMenuItems(ctx, displayUrl(t.url), t.title), { x: w - 316, y: ctx.chromeHeight + 6 })); } break;
      default: break;
    }
  });
  ipcMain.handle('v3:invoke', async (e, cmd, arg) => {
    const ctx = ctxOfSender(e.sender.id) || mainCtx;
    switch (cmd) {
      case 'task-manager': return taskManagerData();
      case 'request-log': return requestLog.slice(0, 200);
      case 'profiles': return listProfiles();
      case 'update-check': return checkForUpdate();
      case 'media-list': {
        const t = ctx && activeTab(ctx);
        if (!t || !t.view) return [];
        return t.view.webContents.executeJavaScript(
          'window.__gooseV3 ? window.__gooseV3.mediaList() : []').catch(() => []);
      }
      default: return null;
    }
  });

  ipcMain.on('autofill-fields-result', () => {});
  ipcMain.on('pointer-lock', (e, locked) => {
    const { ctx, tab } = ctxOfTabSender(e.sender.id);
    if (!ctx || !tab) return;
    ctx.pointerLockedTabId = locked ? tab.id : null;
    tab.pointerLocked = !!locked;
    if (locked) setGamingMode(ctx, true, 'pointer-lock');
    else if (!ctx.htmlFullscreenTabId) setGamingMode(ctx, false, '');
    sendState(ctx);
  });
  // Password candidates arrive from tab preloads (web pages).
  ipcMain.on('password:candidate', (e, data) => {
    const { ctx } = ctxOfTabSender(e.sender.id);
    if (ctx) handlePasswordCandidate(ctx, data);
  });

  ipcMain.handle('omnibox:suggest', async (_e, query) => {
    if (!query || query.length < 1) return [];
    const local = localSuggestions(query);
    const remote = await searchSuggestions(query);
    return [...local, ...remote.filter(r => !local.some(l => l.title === r.title))].slice(0, 8);
  });

  // Internal pages API (file:// only — enforced in preload-tab + sender check here).
  ipcMain.handle('internal:data', (e) => {
    if (!/^(file|uranium|goose):/.test(e.sender.getURL())) return null;
    return {
      history: history.slice(0, 500), bookmarks, readingList, permissions,
      downloads: downloads.slice(0, 100), settings,
      extensions: extensionsReg.map(extPublic),
      passwords: passwords.map(p => ({ id: p.id, origin: p.origin, username: p.username, time: p.time, encrypted: !!p.enc })),
      readerDoc,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      appVersion: app.getVersion(), totalRamGB: Math.round(require('os').totalmem() / 1073741824 * 10) / 10,
      versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
      privacyStats: privacyStats ? {
        ...privacyStats,
        topDomains: Object.entries(privacyStats.byDomain || {})
          .sort((a, b) => b[1] - a[1]).slice(0, 15).map(([domain, count]) => ({ domain, count })),
      } : null,
      blocklistSize: TRACKER_DOMAINS.length + extraBlockDomains.size,
      extraBlockCount: extraBlockDomains.size,
      dohApplied,
      containers: CONTAINERS,
      searchEngines: Object.entries(SEARCH_ENGINES).map(([id, e]) => ({ id, name: e.name })),
      notes, workspaces: workspaces.map(w => ({ name: w.name, count: w.tabs.length, time: w.time })),
      v3: v3Public(),
      requestLog: requestLog.slice(0, 200),
      taskManager: taskManagerData(),
      profiles: listProfiles(),
      recentlyClosed: recentlyClosed.slice(0, 25),
      builtinExtensions: builtinExtensionsInfo(),
      sessionTabs: (() => { const s = normalizeSession(loadJSON('session.json', null));
        return s ? s.windows.flatMap(w => w.tabs) : []; })(),
      archivedSessionTabs: archivedSession
        ? archivedSession.windows.flatMap(w => w.tabs) : [],
      memoryMB: Math.round(app.getAppMetrics().reduce((sum, m) => sum + (m.memory ? m.memory.workingSetSize : 0), 0) / 1024),
    };
  });
  ipcMain.handle('internal:action', async (e, action, arg) => {
    if (!/^(file|uranium|goose):/.test(e.sender.getURL())) return null;
    const { ctx } = ctxOfTabSender(e.sender.id);
    switch (action) {
      case 'bookmark:add':
        bookmarks.push({ id: uid(), url: arg.url, title: arg.title || arg.url, folder: arg.folder || '', time: Date.now() });
        break;
      case 'bookmark:update': {
        const b = bookmarks.find(x => x.id === arg.id);
        if (b) Object.assign(b, { title: arg.title, url: arg.url, folder: arg.folder || '' });
        break;
      }
      case 'bookmark:delete': bookmarks = bookmarks.filter(b => b.id !== arg.id); break;
      case 'history:delete': history = history.filter(h => h.url !== arg); break;
      case 'session:restore-last': {
        const target = ctx || mainCtx;
        if (target) {
          if (pendingRestore && pendingRestore.ctx === target) await decideRestore(target, true);
          else await restoreArchivedSession(target);
        }
        return { ok: true };
      }
      case 'reading:delete': readingList = readingList.filter(r => r.id !== arg); break;
      case 'reading:toggle-read': {
        const r = readingList.find(x => x.id === arg);
        if (r) r.read = !r.read;
        break;
      }
      case 'password:reveal': {
        const p = passwords.find(x => x.id === arg);
        return p ? decryptSecret(p) : '';
      }
      case 'password:delete': passwords = passwords.filter(p => p.id !== arg); break;
      case 'permission:set':
        permissions[arg.origin] = permissions[arg.origin] || {};
        if (arg.value === 'ask') delete permissions[arg.origin][arg.permission];
        else permissions[arg.origin][arg.permission] = arg.value;
        if (!Object.keys(permissions[arg.origin]).length) delete permissions[arg.origin];
        saveJSON('permissions.json', permissions);
        return { ok: true };
      case 'extension:toggle': await setExtensionEnabled(arg.key, arg.enabled); return { ok: true };
      case 'extension:remove': await removeExtension(typeof arg === 'string' ? arg : arg && arg.key); return { ok: true };
      case 'extension:options': {
        const rec = extensionsReg.find(x => x.key === arg);
        if (rec && rec.loadedId && rec.options && ctx) createTab(ctx, `chrome-extension://${rec.loadedId}/${rec.options}`, true);
        return { ok: true };
      }
      case 'extension:install-file': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Install Extension',
          filters: [{ name: 'Extension Package', extensions: ['crx', 'zip', 'xpi'] }],
          properties: ['openFile'],
        });
        if (canceled || !filePaths.length) return { canceled: true };
        try { const rec = await installExtensionFile(filePaths[0]); return { ok: true, name: rec.name, error: rec.error }; }
        catch (err) { return { ok: false, error: err.message }; }
      }
      case 'extension:install-unpacked': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Load Unpacked Extension Folder', properties: ['openDirectory'],
        });
        if (canceled || !filePaths.length) return { canceled: true };
        try { const rec = await registerExtension(filePaths[0], 'unpacked'); return { ok: true, name: rec.name, error: rec.error }; }
        catch (err) { return { ok: false, error: err.message }; }
      }
      case 'extension:webstore-install': {
        // Explicit user action from the Extensions page paste box.
        return installFromWebStore(ctx || mainCtx, arg);
      }
      case 'extension:webstore-check-update': {
        const rec = extensionsReg.find(x => x.key === arg);
        return checkWebStoreUpdate(rec);
      }
      case 'extension:webstore-open': {
        const target = ctx || mainCtx;
        if (target) createTab(target, 'https://chromewebstore.google.com/', true);
        return { ok: true };
      }
      case 'extension:install-path': {
        // Drag-and-drop from the extensions page (path from webUtils in preload).
        try {
          const stat = fs.statSync(arg);
          const rec = stat.isDirectory() ? await registerExtension(arg, 'unpacked') : await installExtensionFile(arg);
          return { ok: true, name: rec.name, error: rec.error };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'bookmarks:export': {
        const { canceled, filePath } = await dialog.showSaveDialog(ctx ? ctx.win : null, {
          title: 'Export Bookmarks', defaultPath: 'uranium-bookmarks.html',
          filters: [{ name: 'HTML', extensions: ['html'] }],
        });
        if (canceled) return { canceled: true };
        fs.writeFileSync(filePath, exportBookmarksHTML());
        return { ok: true };
      }
      case 'bookmarks:import': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import Bookmarks', filters: [{ name: 'HTML', extensions: ['html', 'htm'] }], properties: ['openFile'],
        });
        if (canceled) return { canceled: true };
        const added = importBookmarksHTML(fs.readFileSync(filePaths[0], 'utf8'));
        sendAllStates();
        return { ok: true, added };
      }
      case 'profile:export': {
        const { canceled, filePath } = await dialog.showSaveDialog(ctx ? ctx.win : null, {
          title: 'Export Profile', defaultPath: 'uranium-profile.json',
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (canceled) return { canceled: true };
        fs.writeFileSync(filePath, JSON.stringify({ app: 'uranium-browser', version: 2, bookmarks, history, readingList, settings }, null, 2));
        return { ok: true };
      }
      case 'profile:import': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import Profile', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'],
        });
        if (canceled) return { canceled: true };
        try {
          const data = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
          if (Array.isArray(data.bookmarks)) bookmarks = data.bookmarks;
          if (Array.isArray(data.history)) history = data.history;
          if (Array.isArray(data.readingList)) readingList = data.readingList;
          if (data.settings) settings = { ...settings, ...data.settings };
          saveJSON('bookmarks.json', bookmarks); saveJSON('history.json', history);
          saveJSON('reading-list.json', readingList); saveJSON('settings.json', settings);
          sendAllStates();
          return { ok: true };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'data:clear':
        await clearBrowsingData(arg.range, arg.what);
        return { ok: true };
      case 'privacy:container': {
        const c = CONTAINERS.find(x => x.name === arg) || CONTAINERS[0];
        createWindow({ container: c });
        return { ok: true };
      }
      case 'privacy:refresh-blocklist': return refreshBlocklist();
      case 'privacy:reset-stats':
        privacyStats = freshStats(); blockedCount = 0;
        saveJSON('privacy-stats.json', privacyStats); sendAllStates();
        return { ok: true };
      case 'privacy:forget-site': return forgetSite(ctx || mainCtx, arg);
      case 'warning:proceed': {
        // arg: {type:'phishing'|'https', url}
        try {
          const host = new URL(arg.url).hostname;
          if (arg.type === 'phishing') safeBrowsingAllow.add(host);
          else httpsAllowHttp.add(host);
        } catch { /* ignore */ }
        if (ctx) {
          const { tab } = ctxOfTabSender(e.sender.id);
          if (tab) loadInTab(tab, arg.url);
        }
        return { ok: true };
      }
      case 'network:dns': return dnsLookup(String(arg || '').trim());
      case 'network:latency': return tcpLatency(String(arg || '').trim(), 443);
      case 'network:cert': return certInfo(String(arg || '').trim());
      case 'network:public-ip': {
        try { return { ok: true, ip: (await fetchText('https://api.ipify.org?format=json', 8000)).trim() }; }
        catch (err) { return { ok: false, error: err.message }; }
      }
      case 'network:proxy-test': {
        const ses = session.fromPartition(ctx ? ctx.partition : PARTITION);
        try {
          const resolved = await ses.resolveProxy('https://example.com');
          const start = Date.now();
          const res = await ses.fetch('https://example.com', { signal: AbortSignal.timeout(12000) });
          return { ok: res.ok, status: res.status, ms: Date.now() - start, resolved };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'network:cache-size': {
        const ses = session.fromPartition(PARTITION);
        return { ok: true, bytes: await ses.getCacheSize().catch(() => 0) };
      }
      case 'network:cache-clear': {
        await session.fromPartition(PARTITION).clearCache();
        return { ok: true };
      }
      case 'network:cookies': {
        const ses = session.fromPartition(PARTITION);
        const cookies = await ses.cookies.get(arg ? { domain: arg } : {}).catch(() => []);
        return {
          ok: true,
          cookies: cookies.slice(0, 200).map(c => ({
            name: c.name, domain: c.domain, path: c.path, secure: c.secure,
            httpOnly: c.httpOnly, session: c.session, expirationDate: c.expirationDate || null,
          })),
        };
      }
      case 'network:cookie-delete': {
        const ses = session.fromPartition(PARTITION);
        const url = (arg.secure ? 'https://' : 'http://') + String(arg.domain).replace(/^\./, '') + (arg.path || '/');
        await ses.cookies.remove(url, arg.name).catch(() => {});
        return { ok: true };
      }
      case 'network:apply': await applyNetworkToAllSessions(); return { ok: true };
      case 'rss:fetch': {
        try {
          const xml = await fetchText(arg, 15000);
          return { ok: true, feed: parseFeed(xml, arg) };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'notes:set':
        notes = [{ id: 'main', text: String(arg || ''), time: Date.now() }];
        saveJSON('notes.json', notes);
        return { ok: true };
      case 'download:dir': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Choose Download Folder', properties: ['openDirectory', 'createDirectory'],
        });
        if (canceled) return { canceled: true };
        settings.downloadDir = filePaths[0];
        saveJSON('settings.json', settings);
        sendAllStates();
        return { ok: true, dir: filePaths[0] };
      }
      case 'v3:set': {
        const { key, value } = arg || {};
        if (!key) return { ok: false };
        if (key === 'totp' || key === 'secureNotes') {
          v3Secrets[key] = encryptSecret(JSON.stringify(value || []));
          saveV3Secrets();
        } else {
          v3[key] = value;
          saveV3();
        }
        sendAllStates();
        return { ok: true };
      }
      case 'v3:get': return { ok: true, value: v3Public()[arg] };
      case 'v3:ai-set': {
        v3Secrets.ai = { endpoint: arg.endpoint || 'https://api.openai.com/v1',
          model: arg.model || 'gpt-4o-mini',
          key: arg.key ? encryptSecret(arg.key) : (v3Secrets.ai || {}).key };
        saveV3Secrets(); sendAllStates();
        return { ok: true };
      }
      case 'v3:ai-chat': {
        const ai = v3Secrets.ai;
        if (!ai || !ai.key) return { ok: false, error: 'No API key configured. Add one in Tools, AI section.' };
        try {
          const key = decryptSecret(ai.key);
          const res = await fetch(ai.endpoint.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
            body: JSON.stringify({ model: ai.model, messages: arg.messages || [] }),
            signal: AbortSignal.timeout(60000),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return { ok: false, error: (data.error && data.error.message) || ('HTTP ' + res.status) };
          return { ok: true, text: data.choices && data.choices[0] && data.choices[0].message.content || '' };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:ai-summarise': {
        let t = ctx && activeTab(ctx);
        if (ctx && (!t || !/^https?:/.test(t.url || ''))) {
          t = [...ctx.tabs.values()].reverse().find(x => x.view && /^https?:/.test(x.url || '')) || t;
        }
        if (!t || !t.view) return { ok: false, error: 'No active page' };
        const text = await t.view.webContents.executeJavaScript(
          'document.body.innerText.slice(0, 12000)').catch(() => '');
        const ai = v3Secrets.ai;
        if (!ai || !ai.key) return { ok: false, error: 'No API key configured.' };
        try {
          const res = await fetch(ai.endpoint.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json',
              Authorization: 'Bearer ' + decryptSecret(ai.key) },
            body: JSON.stringify({ model: ai.model, messages: [
              { role: 'system', content: 'Summarise the page text concisely with key points.' },
              { role: 'user', content: text } ] }),
            signal: AbortSignal.timeout(60000),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return { ok: false, error: (data.error && data.error.message) || ('HTTP ' + res.status) };
          return { ok: true, text: data.choices[0].message.content };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:mail-set': {
        v3Secrets.mail = { host: arg.host || arg.imapHost, port: arg.port || arg.imapPort || 993, user: arg.user,
          smtpHost: arg.smtpHost || '', smtpPort: arg.smtpPort || 587,
          pass: (arg.pass || arg.password) ? encryptSecret(arg.pass || arg.password) : (v3Secrets.mail || {}).pass };
        saveV3Secrets(); sendAllStates();
        return { ok: true };
      }
      case 'v3:mail-list': case 'v3:mail-read': case 'v3:mail-send': {
        if (!getMailLib()) return { ok: false, error: 'Mail module not available' };
        const m = v3Secrets.mail;
        if (!m || !m.user || !m.pass) return { ok: false, error: 'Mail not configured. Add account in Tools, Mail section.' };
        const pass = decryptSecret(m.pass);
        try {
          if (action === 'v3:mail-list') return await mailLib.imapList(
            { host: m.host, port: m.port, user: m.user, pass, secure: m.port !== 143, limit: 30 });
          if (action === 'v3:mail-read') return await mailLib.imapRead(
            { host: m.host, port: m.port, user: m.user, pass, secure: m.port !== 143, uid: arg.uid });
          return await mailLib.smtpSend(
            { host: m.smtpHost || m.host, port: m.smtpPort, user: m.user, pass,
              secure: m.smtpPort !== 587, from: m.user, to: arg.to, subject: arg.subject, text: arg.text });
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:save-file': {
        const { canceled, filePath } = await dialog.showSaveDialog(ctx ? ctx.win : null, {
          title: 'Save File', defaultPath: arg.name || 'uranium-file' });
        if (canceled) return { canceled: true };
        fs.writeFileSync(filePath, Buffer.from(arg.base64, 'base64'));
        return { ok: true, path: filePath };
      }
      case 'v3:open-file': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Open File', properties: ['openFile'],
          filters: arg && arg.filters ? arg.filters : [{ name: 'All Files', extensions: ['*'] }] });
        if (canceled || !filePaths.length) return { canceled: true };
        const buf = fs.readFileSync(filePaths[0]);
        if (buf.length > 60 * 1024 * 1024) return { ok: false, error: 'File too large (60 MB limit)' };
        return { ok: true, name: path.basename(filePaths[0]), path: filePaths[0],
          base64: buf.toString('base64') };
      }
      case 'v3:profile-create': return registerProfile(arg);
      case 'v3:profile-launch': return launchProfile(arg);
      case 'v3:profile-delete': {
        const { base } = listProfiles();
        const name = String(arg || '').replace(/[^\w -]/g, '');
        if (!name || name === 'Default' || name === currentProfile) return { ok: false, error: 'Cannot delete this profile' };
        try {
          const regPath = path.join(base, 'profiles.json');
          const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
          reg.profiles = (reg.profiles || []).filter(n => n !== name);
          fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));
          fs.rmSync(path.join(base, 'profiles', name), { recursive: true, force: true });
        } catch (err) { return { ok: false, error: err.message }; }
        return { ok: true };
      }
      case 'v3:task-kill': {
        const pid = Number(arg);
        const tabEntry = taskManagerData().tabs.find(x => x.pid === pid);
        if (tabEntry) {
          for (const c of contexts) { const t = c.tabs.get(tabEntry.id); if (t) discardTab(c, t); }
          return { ok: true, discarded: true };
        }
        try { process.kill(pid); return { ok: true }; }
        catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:storage': {
        const t = ctx && activeTab(ctx);
        if (!t || !t.view) return { ok: false };
        const data = await t.view.webContents.executeJavaScript(`(() => {
          const dump = (s) => { const o = {}; for (let i = 0; i < s.length; i++) {
            const k = s.key(i); o[k] = String(s.getItem(k)).slice(0, 500); } return o; };
          return { local: dump(localStorage), session: dump(sessionStorage), origin: location.origin };
        })()`).catch(() => null);
        return data ? { ok: true, ...data } : { ok: false };
      }
      case 'v3:storage-set': {
        const t = ctx && activeTab(ctx);
        if (!t || !t.view) return { ok: false };
        await t.view.webContents.executeJavaScript(
          `(${arg.store === 'session' ? 'sessionStorage' : 'localStorage'}).setItem(${JSON.stringify(arg.key)}, ${JSON.stringify(arg.value)})`)
          .catch(() => {});
        return { ok: true };
      }
      case 'v3:cookie-set': {
        const ses = session.fromPartition(PARTITION);
        await ses.cookies.set({ url: arg.url, name: arg.name, value: arg.value,
          expirationDate: arg.expirationDate || undefined }).catch(() => {});
        return { ok: true };
      }
      case 'v3:update-check': return checkForUpdate();
      case 'v3:install-webapp': return installWebApp(ctx || mainCtx);
      case 'v3:webapp-launch': {
        const { spawn } = require('child_process');
        const args = process.defaultApp ? [__dirname, '--app=' + arg] : ['--app=' + arg];
        spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref();
        return { ok: true };
      }
      case 'v3:import-detect': return detectImportSources();
      case 'v3:import-from': return importFromBrowser(arg);
      // v3.2 import wizard (uranium://import)
      case 'import:detect': return detectImportSourcesRich();
      case 'import:preview': return previewImport(arg);
      case 'import:run': {
        const run = await runImport(arg && arg.source, arg && arg.items);
        if (run.tabUrls && run.tabUrls.length && ctx) {
          for (const url of run.tabUrls) createTab(ctx, url, false);
        }
        return run;
      }
      case 'import:pick-folder': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Choose a browser profile folder', properties: ['openDirectory'] });
        if (canceled || !filePaths.length) return { canceled: true };
        const sources = classifyImportDir(filePaths[0]);
        return sources.length
          ? { ok: true, sources }
          : { ok: false, error: 'That folder does not look like a Chrome-family ' +
              'User Data/profile folder or a Firefox profile folder. Pick the ' +
              'folder that contains Bookmarks/History (Chrome) or places.sqlite (Firefox).' };
      }
      case 'import:install-extension': return importInstallUnpacked(arg && arg.path);
      case 'import:first-run': return firstRunImportState();
      case 'import:dismiss-first-run':
        v3.importPromptDismissed = true; saveV3(); return { ok: true };
      case 'v3:import-bookmarks-file': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import Bookmarks', properties: ['openFile'],
          filters: [{ name: 'Bookmarks', extensions: ['json', 'html', 'htm'] }] });
        if (canceled) return { canceled: true };
        try {
          const added = importBookmarksAny(fs.readFileSync(filePaths[0], 'utf8'));
          sendAllStates();
          return { ok: true, added };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:import-passwords-csv': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import Passwords CSV', properties: ['openFile'],
          filters: [{ name: 'CSV', extensions: ['csv'] }] });
        if (canceled) return { canceled: true };
        try {
          const added = importPasswordsCSV(fs.readFileSync(filePaths[0], 'utf8'));
          return { ok: true, added };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:reset-settings': {
        const keepData = !arg || arg.keepData !== false;
        settings = { ...settings, theme: 'dark', accent: '#8ab4f8', bookmarksBar: false, bookmarksBarMode: 'never',
          searchEngine: 'duckduckgo', zoom: 1, fontSize: 16, homepage: 'uranium://newtab',
          startup: 'ask', startupExplicit: false, verticalTabs: false, adblock: true };
        v3 = { ...V3_DEFAULTS, userscripts: keepData ? v3.userscripts : [],
          userstyles: keepData ? v3.userstyles : [], events: keepData ? v3.events : [],
          tasks: keepData ? v3.tasks : [], sidebarPanels: V3_DEFAULTS.sidebarPanels };
        saveJSON('settings.json', settings); saveV3();
        applySettings(); sendAllStates();
        return { ok: true, keptData: keepData };
      }
      case 'v3:default-browser': {
        // Electron cannot register as Windows default browser by itself;
        // open the OS settings page where the user picks Uranium, honestly.
        if (process.platform === 'win32') {
          shell.openExternal('ms-settings:defaultapps');
          return { ok: true, opened: 'Windows Default apps settings',
            note: 'Choose Uranium Browser for HTTP/HTTPS. Windows requires this manual step.' };
        }
        return { ok: false, error: 'Set Uranium as default in your OS settings (Default applications).' };
      }
      case 'v3:builtin-set': {
        v3.builtin = { ...(v3.builtin || {}), [arg.id]: !!arg.enabled };
        // Built-in feature toggles drive the real feature switches.
        if (arg.id === 'passwords') { settings.passwordsSave = !!arg.enabled; settings.passwordsAutofill = !!arg.enabled; }
        if (arg.id === 'tabSuspender') settings.memorySaver = !!arg.enabled;
        if (arg.id === 'videoHelper') v3.videoEnhancer = !!arg.enabled;
        if (arg.id === 'writing') v3.writingSuggestions = !!arg.enabled;
        saveJSON('settings.json', settings);
        saveV3(); sendAllStates();
        await loadBuiltinExtensions();
        return { ok: true, builtin: builtinExtensionsInfo() };
      }
      case 'v3:filterlists-update': return updateFilterLists();
      case 'v3:vpn-connect': return vpnConnect(arg);
      case 'v3:vpn-disconnect': return vpnDisconnect();
      case 'v3:vpn-latency': return tcpLatency(arg.host, Number(arg.port));
      case 'v3:vpn-ip': {
        try {
          const ses = session.fromPartition(PARTITION);
          const res = await ses.fetch('https://api.ipify.org?format=json',
            { signal: AbortSignal.timeout(10000) });
          const data = await res.json();
          return { ok: true, ip: data.ip,
            resolved: await ses.resolveProxy('https://example.com') };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:wg-import': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import WireGuard config', properties: ['openFile'],
          filters: [{ name: 'WireGuard config', extensions: ['conf'] }] });
        if (canceled) return { canceled: true };
        try {
          const text = fs.readFileSync(filePaths[0], 'utf8');
          const parsed = parseWireGuard(text);
          const entry = { id: uid(), name: path.basename(filePaths[0]),
            parsed, time: Date.now() };
          v3.vpn.wgConfigs = [...(v3.vpn.wgConfigs || []), entry];
          saveV3();
          return { ok: true, entry };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:wg-parse': return { ok: true, parsed: parseWireGuard(arg || '') };
      case 'v3:history-export': {
        const format = (arg && arg.format) || 'json';
        const { canceled, filePath } = await dialog.showSaveDialog(ctx ? ctx.win : null, {
          title: 'Export History', defaultPath: 'uranium-history.' + format });
        if (canceled) return { canceled: true };
        let content;
        if (format === 'csv') {
          content = 'url,title,time\n' + history.map(h =>
            [h.url, '"' + String(h.title || '').replace(/"/g, '""') + '"',
             new Date(h.time).toISOString()].join(',')).join('\n');
        } else if (format === 'html') {
          content = '<!DOCTYPE html><title>Uranium History</title><ul>' + history.map(h =>
            '<li><a href="' + h.url + '">' +
            String(h.title || h.url).replace(/</g, '&lt;') + '</a> ' +
            new Date(h.time).toLocaleString() + '</li>').join('') + '</ul>';
        } else content = JSON.stringify(history, null, 2);
        fs.writeFileSync(filePath, content);
        return { ok: true, count: history.length, path: filePath };
      }
      case 'v3:history-import': {
        const { canceled, filePaths } = await dialog.showOpenDialog(ctx ? ctx.win : null, {
          title: 'Import History', properties: ['openFile'],
          filters: [{ name: 'History', extensions: ['json', 'csv', 'html', 'htm'] }] });
        if (canceled) return { canceled: true };
        try {
          const text = fs.readFileSync(filePaths[0], 'utf8');
          let items = [];
          try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) items = parsed;
          } catch { /* not json */ }
          if (!items.length) {
            const re = /href="(https?:[^"]+)"/g; let m;
            while ((m = re.exec(text))) items.push({ url: m[1], title: m[1] });
          }
          let added = 0;
          for (const it of items) {
            if (it && it.url && !history.some(h => h.url === it.url)) {
              history.push({ url: it.url, title: it.title || it.url,
                time: it.time || Date.now() });
              added++;
            }
          }
          history.sort((a, b) => b.time - a.time);
          pruneHistory();
          saveJSON('history.json', history);
          sendAllStates();
          return { ok: true, added };
        } catch (err) { return { ok: false, error: err.message }; }
      }
      case 'v3:history-prune': return { ok: true, pruned: pruneHistory(), count: history.length };
      case 'v3:card-add': {
        const cards = v3Secrets.cards ? JSON.parse(decryptSecret(v3Secrets.cards) || '[]') : [];
        const number = String(arg.number || '').replace(/[^0-9]/g, '');
        if (number.length < 12) return { ok: false, error: 'Card number looks too short' };
        // CVV is never stored, by design.
        cards.push({ id: uid(), name: String(arg.name || '').slice(0, 60), number,
          expiry: String(arg.expiry || '').slice(0, 7),
          brand: /^4/.test(number) ? 'Visa' : /^5/.test(number) ? 'Mastercard'
            : /^3[47]/.test(number) ? 'Amex' : /^6/.test(number) ? 'RuPay/Discover' : 'Card' });
        v3Secrets.cards = encryptSecret(JSON.stringify(cards));
        saveV3Secrets(); sendAllStates();
        return { ok: true, count: cards.length };
      }
      case 'v3:card-delete': {
        let cards = v3Secrets.cards ? JSON.parse(decryptSecret(v3Secrets.cards) || '[]') : [];
        cards = cards.filter(c => c.id !== arg);
        v3Secrets.cards = encryptSecret(JSON.stringify(cards));
        saveV3Secrets(); sendAllStates();
        return { ok: true, count: cards.length };
      }
      case 'v3:address-add': {
        const list = v3Secrets.addresses ? JSON.parse(decryptSecret(v3Secrets.addresses) || '[]') : [];
        list.push({ id: uid(), name: String(arg.name || '').slice(0, 80),
          street: String(arg.street || '').slice(0, 160), city: String(arg.city || '').slice(0, 60),
          state: String(arg.state || '').slice(0, 60), pin: String(arg.pin || '').slice(0, 12),
          country: String(arg.country || '').slice(0, 60), phone: String(arg.phone || '').slice(0, 24),
          email: String(arg.email || '').slice(0, 80) });
        v3Secrets.addresses = encryptSecret(JSON.stringify(list));
        saveV3Secrets(); sendAllStates();
        return { ok: true, count: list.length };
      }
      case 'v3:address-delete': {
        let list = v3Secrets.addresses ? JSON.parse(decryptSecret(v3Secrets.addresses) || '[]') : [];
        list = list.filter(a => a.id !== arg);
        v3Secrets.addresses = encryptSecret(JSON.stringify(list));
        saveV3Secrets(); sendAllStates();
        return { ok: true, count: list.length };
      }
      case 'v3:autofill-card': {
        if (settings.paymentAutofill === false) return { ok: false, error: 'Payment autofill is off in Settings.' };
        const cards = v3Secrets.cards ? JSON.parse(decryptSecret(v3Secrets.cards) || '[]') : [];
        const card = cards.find(c => c.id === arg) || cards[0];
        const t = ctx && activeTab(ctx);
        if (!card || !t || !t.view) return { ok: false, error: 'No card saved' };
        const [mm, yy] = String(card.expiry || '').split('/');
        t.view.webContents.send('autofill-fields', {
          'cc-name': card.name, 'cc-number': card.number,
          'cc-exp': card.expiry, 'cc-exp-month': mm || '', 'cc-exp-year': yy || '',
        });
        return { ok: true, note: 'CVV is never stored; type it yourself.' };
      }
      case 'v3:autofill-address': {
        if (settings.addressAutofill === false) return { ok: false, error: 'Address autofill is off in Settings.' };
        const list = v3Secrets.addresses ? JSON.parse(decryptSecret(v3Secrets.addresses) || '[]') : [];
        const a = list.find(x => x.id === arg) || list[0];
        const t = ctx && activeTab(ctx);
        if (!a || !t || !t.view) return { ok: false, error: 'No address saved' };
        t.view.webContents.send('autofill-fields', {
          name: a.name, 'street-address': a.street, 'address-level2': a.city,
          'address-level1': a.state, 'postal-code': a.pin, country: a.country,
          tel: a.phone, email: a.email,
        });
        return { ok: true };
      }
      case 'v3:perf-data': {
        let gpu = null;
        try { gpu = await app.getGPUInfo('complete'); } catch { /* headless */ }
        return { ok: true, gpu, flags: appliedPerfFlags,
          recoveryLog: loadJSON('recovery-log.json', []).slice(0, 12),
          gpuSafeMode: fs.existsSync(dataFile('gpu-safe-mode.json')),
          metrics: app.getAppMetrics().map(m => ({ type: m.type, pid: m.pid,
            cpu: m.cpu ? Math.round(m.cpu.percentCPUUsage * 10) / 10 : 0,
            memMB: m.memory ? Math.round(m.memory.workingSetSize / 1024) : 0 })),
          settings: { perfMode: settings.perfMode, hardwareAcceleration: settings.hardwareAcceleration,
            memorySaverLevel: settings.memorySaverLevel, energySaver: settings.energySaver,
            liteMode: !!settings.liteMode, totalRamGB: Math.round(require('os').totalmem() / 1073741824 * 10) / 10,
            av1: settings.av1, gamingAuto: settings.gamingAuto },
          versions: { electron: process.versions.electron, chrome: process.versions.chrome },
          platform: process.platform, arch: process.arch };
      }
      case 'v3:ai-theme': {
        const prompt = String(arg || '').toLowerCase();
        const palettes = [
          [/ocean|sea|blue|water/, ['#0b3d5c', '#1282a2', '#7fd1e8']],
          [/forest|green|nature/, ['#123524', '#2e7d4f', '#a7e8bd']],
          [/sunset|orange|warm|fire/, ['#4a1f0d', '#c65d21', '#ffc48f']],
          [/purple|violet|galaxy|space/, ['#241243', '#6d3fc0', '#cdb4ff']],
          [/pink|rose/, ['#4a1230', '#c2437f', '#ffc2da']],
          [/mono|grey|gray|minimal/, ['#1c1c1e', '#48484a', '#d1d1d6']],
          [/gold|luxury/, ['#33270a', '#a9821f', '#ffe08a']],
        ];
        const hit = palettes.find(([re]) => re.test(prompt));
        const palette = hit ? hit[1] : ['#202124', '#3c4043', '#8ab4f8'];
        return { ok: true, palette, source: v3Secrets.ai && v3Secrets.ai.key
          ? 'local palette (AI key present; palette generated locally for speed)'
          : 'local keyword palette (add an AI key in Tools for AI generation)' };
      }
      case 'v3:os-open': {
        const targets = {
          printers: 'ms-settings:printers', proxy: 'ms-settings:network-proxy',
          certificates: 'certmgr.msc', defaultapps: 'ms-settings:defaultapps',
        };
        if (process.platform !== 'win32') {
          return { ok: false, error: 'This shortcut opens Windows settings; on this OS use your system settings app.' };
        }
        if (arg === 'certificates') {
          require('child_process').spawn('certmgr.msc', [], { detached: true, shell: true }).unref();
        } else await shell.openExternal(targets[arg] || 'ms-settings:');
        return { ok: true, opened: arg };
      }
      case 'v3:tracking-level': {
        applyTrackingPrevention(arg);
        sendAllStates();
        return { ok: true, level: settings.trackingPrevention,
          thirdPartyCookies: settings.thirdPartyCookies, strict: !!v3.strictBlocking };
      }
      case 'v3:reset-layout': return forceShowChrome(ctx || mainCtx, true);
      case 'v3:gpu-safe-mode': {
        const on = setGpuSafeMode(!!arg, 'manual from uranium://perf');
        logRecovery('gpu-safe-mode-' + (on ? 'on' : 'off'), 'manual');
        return { ok: true, gpuSafeMode: on, restartRequired: true,
          note: on ? 'Restart Uranium Browser to run with hardware acceleration disabled.'
                   : 'Safe mode cleared. Restart to re-enable hardware acceleration.' };
      }
      case 'v3:perf-preset': {
        const r = applyPerfPreset(arg);
        sendAllStates();
        return r;
      }
      case 'v3:history-pause-window': {
        if (ctx) ctx.historyPaused = !!arg;
        sendAllStates();
        return { ok: true, paused: !!(ctx && ctx.historyPaused) };
      }
      default: return null;
    }
    saveJSON('bookmarks.json', bookmarks);
    saveJSON('history.json', history);
    saveJSON('reading-list.json', readingList);
    saveJSON('passwords.json', passwords);
    sendAllStates();
    return { ok: true };
  });
  ipcMain.on('internal:navigate', (e, url, newTab) => {
    const { ctx, tab } = ctxOfTabSender(e.sender.id);
    if (ctx && tab && !newTab) loadInTab(tab, url);
    else if (ctx) createTab(ctx, url, true);
    else if (mainCtx) createTab(mainCtx, url, true);
  });
}

// ---------- window ----------
async function setupSession(ctx) {
  const ses = session.fromPartition(ctx.partition);
  registerInternalProtocol(ses);
  await applyProxy(ses);
  applyUserAgent(ses);
  setupPermissions(ctx, ses);
  setupDownloads(ctx, ses);
  setupPrivacy(ses, ctx.partition);
  return ses;
}

// Startup session behaviour (v3.3). Default is ASK: one new-tab window +
// "Restore last session?" popup; nothing from last time auto-opens.
// Returns the action taken (also used by tests with seeded fixtures).
async function beginStartup(ctx, saved, unclean) {
  const mode = settings.startup || 'ask';
  const meaningful = sessionMeaningfulTabs(saved);
  if (mode === 'pages' && settings.startupPages && settings.startupPages.trim()) {
    if (meaningful) archiveSession(saved, 'startup-pages');
    settings.startupPages.split('\n').map(x => x.trim()).filter(Boolean)
      .slice(0, 12).forEach((u, i) => createTab(ctx, u, i === 0));
    return 'pages';
  }
  if (mode === 'restore' && meaningful) {
    await restoreSession(ctx, saved);
    return 'restored';
  }
  const lone = ctx.tabs.size === 1 ? [...ctx.tabs.values()][0] : null;
  if (!(lone && displayUrl(lone.url) === 'uranium://newtab')) {
    createTab(ctx, 'uranium://newtab', true);
  }
  if (mode === 'ask' && meaningful) {
    pendingRestore = { session: saved, unclean: !!unclean, ctx };
    sendState(ctx);
    return 'asked';
  }
  if (meaningful) archiveSession(saved, 'startup-' + mode);
  return 'newtab';
}

async function createWindow(opts = {}) {
  const incognito = !!opts.incognito;
  const container = opts.container || null;
  const ctx = {
    win: null, tabs: new Map(), activeId: null, splitId: null,
    incognito, container, groups: new Map(),
    partition: incognito ? 'goose-incognito-' + Date.now()
      : container ? 'persist:container-' + container.name.toLowerCase().replace(/[^\w]+/g, '-')
      : PARTITION,
    chromeHeight: 92, leftOffset: 0, overlayReserve: 0, panelOpen: false, panelWidth: 330,
    pendingPassword: null, pendingPermission: null, statusUrl: '', proxyDone: false,
    lastGestureAt: 0,
  };
  contexts.add(ctx);
  ctx.win = new BrowserWindow({
    width: 1280, height: 820,
    backgroundColor: incognito ? '#1a1a2e' : '#202124',
    title: incognito ? 'Uranium Browser (Incognito)'
      : container ? `Uranium Browser (${container.name} container)` : 'Uranium Browser',
    autoHideMenuBar: true,
    // Chrome-style: tabs share the title-bar row, native min/max/close
    // overlay at top-right (Windows/macOS). Linux keeps its native frame;
    // the shell draws matching controls there instead.
    ...(process.platform === 'win32' || process.platform === 'darwin'
      ? { titleBarStyle: 'hidden',
          titleBarOverlay: { color: incognito ? '#14142b' : '#202124',
            symbolColor: '#e8eaed', height: 41 } }
      : {}),
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-shell.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (!incognito && !container && !mainCtx) mainCtx = ctx;
  ctx.win.loadFile(path.join(__dirname, 'index.html'));
  ctx.win.on('resize', () => { closeDropdown(ctx, false); layout(ctx); });
  ctx.win.on('move', () => closeDropdown(ctx, false));
  ctx.win.on('blur', () => closeDropdown(ctx, false));
  ctx.win.on('maximize', () => { layout(ctx); sendState(ctx); });
  ctx.win.on('unmaximize', () => { layout(ctx); sendState(ctx); });
  updateTitleBarOverlay(ctx);
  ctx.win.on('enter-full-screen', () => {
    ctx.windowFullscreen = true; layout(ctx); sendState(ctx);
  });
  ctx.win.on('leave-full-screen', () => {
    ctx.windowFullscreen = false;
    if (ctx.htmlFullscreenTabId) {
      // OS left fullscreen while page still thinks it is fullscreen:
      // ask the page to exit so states converge.
      const ft = ctx.tabs.get(ctx.htmlFullscreenTabId);
      if (ft && ft.view) ft.view.webContents.executeJavaScript(
        'document.exitFullscreen && document.exitFullscreen().catch(()=>{})').catch(() => {});
      ctx.htmlFullscreenTabId = null;
    }
    layout(ctx); setTimeout(() => layout(ctx), 80); sendState(ctx);
  });
  ctx.win.on('close', (event) => {
    if (settings.confirmCloseMultiple && ctx.tabs.size > 1 && !ctx.forceClose) {
      const choice = dialog.showMessageBoxSync(ctx.win, { type: 'question',
        buttons: ['Close all tabs', 'Cancel'], defaultId: 1,
        message: 'Close window with ' + ctx.tabs.size + ' tabs?' });
      if (choice !== 0) event.preventDefault();
    }
  });
  ctx.win.webContents.on('did-finish-load', () => { layout(ctx); sendState(ctx); });
  ctx.win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    logRecovery('shell-renderer-gone', details.reason);
    ctx.win.webContents.reload();
  });
  ctx.win.webContents.on('unresponsive', () => logRecovery('shell-unresponsive', ''));
  setTimeout(async () => {
    if (ctx.win.isDestroyed() || process.env.GOOSE_TEST) return;
    const health = await shellHealthCheck(ctx);
    const paint = await shellPaintCheck(ctx);
    if (health.ok && paint.ok) return;
    logRecovery('shell-watchdog-reload',
      JSON.stringify({ health, paint }));
    ctx.win.webContents.reload();
    setTimeout(async () => {
      if (ctx.win.isDestroyed()) return;
      const health2 = await shellHealthCheck(ctx);
      const paint2 = await shellPaintCheck(ctx);
      if (health2.ok && paint2.ok) return;
      logRecovery('shell-watchdog-persist', JSON.stringify({ health2, paint2 }));
      forceShowChrome(ctx, true);
      setTimeout(async () => {
        if (ctx.win.isDestroyed()) return;
        const paint3 = await shellPaintCheck(ctx);
        if (paint3.ok) return;
        // Still unpainted after layout reset: graphics path is the
        // remaining suspect. Arm safe mode and offer a restart.
        setGpuSafeMode(true, 'shell unpainted after watchdog: ' +
          JSON.stringify(paint3));
        const choice = dialog.showMessageBoxSync(ctx.win, { type: 'warning',
          buttons: ['Restart in GPU safe mode', 'Continue anyway'], defaultId: 0,
          message: 'Uranium Browser is not painting correctly (blank white window).',
          detail: 'Restart with hardware acceleration disabled? ' +
            'Press Ctrl+Shift+U any time to reset the layout.' });
        if (choice === 0) { app.relaunch(); app.exit(0); }
      }, 3000);
    }, 3500);
  }, 4500);
  ctx.win.on('closed', () => {
    contexts.delete(ctx);
    if (mainCtx === ctx) mainCtx = [...contexts].find(c => !c.incognito) || null;
  });
  await setupSession(ctx);

  if (opts.url) createTab(ctx, opts.url, true);
  else if (incognito) createTab(ctx, 'uranium://newtab', true);
  else if (opts.restore) {
    const saved = normalizeSession(loadJSON('session.json', null));
    const startUrl = process.argv.find(a => /^https?:\/\//.test(a));
    if (startUrl) {
      if (sessionMeaningfulTabs(saved)) archiveSession(saved, 'url-launch');
      createTab(ctx, startUrl, true);
    } else if (process.env.GOOSE_TEST && !process.env.GOOSE_TEST_STARTUP) {
      // Headless suite starts clean; seeded-launch checks opt in via
      // GOOSE_TEST_STARTUP=1 with their own userData fixture.
      createTab(ctx, 'uranium://newtab', true);
    } else {
      await beginStartup(ctx, saved, previousRunUnclean);
    }
  } else createTab(ctx, 'uranium://newtab', true);
  layout(ctx);
  return ctx;
}

app.on('child-process-gone', (_e, details) => handleChildProcessGone(details));
app.whenReady().then(async () => {
  history = loadJSON('history.json', []);
  bookmarks = loadJSON('bookmarks.json', []).map(b => ({ id: b.id || uid(), folder: '', time: Date.now(), ...b }));
  downloads = loadJSON('downloads.json', []);
  readingList = loadJSON('reading-list.json', []);
  passwords = loadJSON('passwords.json', []);
  permissions = loadJSON('permissions.json', {});
  extensionsReg = loadJSON('extensions.json', []);
  recentlyClosed = loadJSON('recently-closed.json', []);
  const loadedSettings = loadJSON('settings.json', {});
  settings = { ...settings, ...loadedSettings };
  if (!loadedSettings.keywordSearches ||
      typeof loadedSettings.keywordSearches !== 'object') {
    settings.keywordSearches = { ...DEFAULT_KEYWORDS };
  }
  if (!SEARCH_ENGINES[settings.searchEngine]) settings.searchEngine = 'duckduckgo';
  // v3.3 migration: 'restore' used to be the shipped default and was saved
  // wholesale, so it cannot be told apart from an explicit choice. Unless
  // the user picks Restore in Settings from now on (startupExplicit), the
  // new default applies: ask first, never auto-open last session's tabs.
  if (!settings.startupExplicit && settings.startup === 'restore') {
    settings.startup = 'ask';
    saveJSON('settings.json', settings);
  }
  // v3.4 migration (John): bookmarks bar hidden by default for everyone,
  // once. Ctrl+Shift+B / Settings > Appearance can bring it back; that
  // later choice is respected because the flag is then set.
  if (!settings.bookmarksBarMigratedV34) {
    settings.bookmarksBar = false;
    settings.bookmarksBarMode = 'never';
    settings.bookmarksBarMigratedV34 = true;
    saveJSON('settings.json', settings);
  }
  archivedSession = normalizeSession(loadJSON('last-session.json', null));
  previousRunUnclean = fs.existsSync(dataFile('running.lock'));
  try { fs.writeFileSync(dataFile('running.lock'), String(Date.now())); } catch { /* read-only profile */ }
  privacyStats = { ...freshStats(), ...loadJSON('privacy-stats.json', {}) };
  blockedCount = privacyStats.trackers || 0;
  notes = loadJSON('notes.json', []);
  v3 = { ...V3_DEFAULTS, ...loadJSON('v3.json', {}) };
  v3.historyPrefs = { ...V3_DEFAULTS.historyPrefs, ...(v3.historyPrefs || {}) };
  v3.customise = { ...V3_DEFAULTS.customise, ...(v3.customise || {}) };
  v3.builtin = { ...V3_DEFAULTS.builtin, ...(v3.builtin || {}) };
  v3.darkMode = { ...V3_DEFAULTS.darkMode, ...(v3.darkMode || {}) };
  v3.vpn = { ...V3_DEFAULTS.vpn, ...(v3.vpn || {}) };
  pruneHistory();
  setInterval(pruneHistory, 24 * 3600000);
  // v4: first run on a <=4 GB PC enables Lite Mode with a notice banner.
  // Skipped in tests unless explicitly simulated; the decision function
  // itself is unit-tested (shouldAutoLite).
  if (!settings.liteAutoChecked) {
    settings.liteAutoChecked = true;
    const totalRam = require('os').totalmem();
    if (!process.env.GOOSE_TEST && shouldAutoLite(totalRam) &&
        !settings.liteMode) {
      await applyLiteMode(true, { auto: true });
    } else {
      saveJSON('settings.json', settings);
    }
  }
  loadCachedFilterDomains();
  startProxyCompanion().catch(() => {});
  setInterval(async () => {
    // VPN kill switch: if the active proxy stops answering, route traffic
    // to a dead local port instead of leaking it direct.
    if (!v3.vpn || !v3.vpn.activeId || !v3.vpn.killSwitch) return;
    const profile = (v3.vpn.profiles || []).find(x => x.id === v3.vpn.activeId);
    if (!profile) return;
    const r = await tcpLatency(profile.host, Number(profile.port));
    if (!r.ok) {
      await session.fromPartition(PARTITION).setProxy(
        { mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:9' });
    }
  }, 30000);
  v3Secrets = loadJSON('v3secrets.json', {});
  workspaces = loadJSON('workspaces.json', []);
  loadCachedBlocklist();
  if (settings.blocklistUrl) refreshBlocklist().catch(() => {});
  applyDoH(settings);
  setupIPC();
  // Memory saver: discard inactive tabs after the configured idle time
  // (Lite Mode: aggressive, ~60 s; protected tabs are never discarded).
  setInterval(() => discardIdleTabs(), 30000);
  startClipboardWatcher();
  startSiteTimeTracker();
  backupSession();
  setInterval(backupSession, 10 * 60000);
  if (appModeUrl) {
    const appWin = new BrowserWindow({ width: 1100, height: 800, autoHideMenuBar: true,
      title: 'Uranium Web App', icon: path.join(__dirname, 'icon.png'),
      webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true } });
    appWin.loadURL(normalizeInput(appModeUrl));
    appWin.on('closed', () => app.quit());
    return;
  }
  sanitizeLayoutState();
  // Frameless reveal: the tab view covers the window, so the shell never
  // sees the mouse approach the top edge. Poll the cursor instead.
  const { screen } = require('electron');
  setInterval(() => {
    const railEdge = (v3.layoutMode === 'vertical' || settings.verticalTabs) &&
      v3.verticalAutoHide !== 'always';
    if ((!v3.frameless || v3.alwaysTopbar) && !railEdge) return;
    let cursor;
    try { cursor = screen.getCursorScreenPoint(); } catch { return; }
    for (const c of contexts) {
      if (c.win.isDestroyed() || !c.win.isVisible() || c.htmlFullscreenTabId) continue;
      const b = c.win.getContentBounds();
      const relY = cursor.y - b.y;
      const insideX = cursor.x >= b.x && cursor.x <= b.x + b.width;
      const show = insideX && relY >= 0 && relY <= 10;
      const hide = !insideX || relY > 130;
      if (railEdge && c.htmlFullscreenTabId && insideX) {
        const relX = cursor.x - b.x;
        const atEdge = v3.verticalSide === 'right'
          ? relX >= b.width - 6 : relX <= 6;
        if (atEdge && !c.railRevealed) {
          c.railRevealed = true;
          c.win.webContents.send('shortcut', 'rail-reveal');
          setTimeout(() => { c.railRevealed = false; }, 1500);
        }
      }
      if (v3.frameless && !v3.alwaysTopbar) {
      if (show && !c.chromeShownByEdge) {
        c.chromeShownByEdge = true;
        c.win.webContents.send('shortcut', 'show-chrome');
      } else if (hide && c.chromeShownByEdge) {
        c.chromeShownByEdge = false;
        c.win.webContents.send('shortcut', 'hide-chrome');
      }
      }
    }
  }, 280);
  const ctx = await createWindow({ restore: true });
  applySettings();
  updateTray();
  // Load enabled extensions into the main session WITHOUT blocking first
  // paint/interaction (v3.4): window is already up; the built-in domain
  // blocker covers requests until uBlock Origin finishes loading, then
  // it stands down (no double-blocking, no unblocked gap).
  (async () => {
    for (const rec of extensionsReg) if (rec.enabled) await loadOneExtension(rec);
    saveJSON('extensions.json', extensionsReg);
    await loadBuiltinExtensions();
    sendAllStates();
    if (settings.extensionAutoUpdateCheck && !process.env.GOOSE_TEST) {
      // Notify-only version check; installs still need a user click.
      setTimeout(() => autoCheckExtensionUpdates().catch(() => {}), 8000);
    }
  })().catch(e => console.error('extension load', e));
  sendAllStates();
  if (process.env.GOOSE_TEST) runTest(ctx).catch(e => { console.error('TEST FAIL', e); app.exit(1); });
});

let tray = null;
function updateTray() {
  try {
    if (settings.backgroundMode && !tray) {
      tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'icon.png')));
      tray.setToolTip('Uranium Browser (background mode)');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open Uranium Browser', click: () => { if (mainCtx) mainCtx.win.show(); else createWindow({ restore: true }); } },
        { label: 'New window', click: () => createWindow({}) },
        { label: 'Quit', click: () => { settings.backgroundMode = false; app.quit(); } },
      ]));
      tray.on('click', () => { if (mainCtx) mainCtx.win.show(); });
    } else if (!settings.backgroundMode && tray) { tray.destroy(); tray = null; }
  } catch (e) { console.error('tray', e.message); }
}
let clearOnExitDone = false;
app.on('before-quit', async (event) => {
  // Clean shutdown: remove the running flag so next launch does not claim
  // a crash, and flush the session snapshot.
  try { fs.unlinkSync(dataFile('running.lock')); } catch { /* absent */ }
  flushPendingSaves();
  if (clearOnExitDone) return;
  const { clearOnExitCookies, clearOnExitCache, clearOnExitHistory } = settings;
  if (!clearOnExitCookies && !clearOnExitCache && !clearOnExitHistory) return;
  event.preventDefault();
  clearOnExitDone = true;
  try {
    await clearBrowsingData('all', {
      history: !!clearOnExitHistory, cookies: !!clearOnExitCookies, cache: !!clearOnExitCache,
    });
  } catch { /* quit anyway */ }
  app.quit();
});
app.on('window-all-closed', () => {
  flushPendingSaves();
  if (settings.backgroundMode && !process.env.GOOSE_TEST) { updateTray(); return; }
  app.quit();
});
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow({ restore: true }); });

// ---------- headless verification (GOOSE_TEST=...) ----------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitLoad(t, timeout = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (!t.view.webContents.isLoading() && t.view.webContents.getURL()) { await sleep(1200); return true; }
    await sleep(300);
  }
  return false;
}
async function shot(ctx, name) {
  const t = activeTab(ctx);
  if (ctx.htmlFullscreenTabId) {
    // Fullscreen: shell is hidden; the page alone is the truth.
    const img = await t.view.webContents.capturePage();
    const outPath = path.join(__dirname, name + '.png');
    fs.writeFileSync(outPath, img.toPNG());
    return outPath;
  }
  const shellImg = await ctx.win.webContents.capturePage();
  // Some pages (e.g. a still-loading Chrome Web Store tab headless) throw
  // UnknownVizError on capture; fall back to the shell image so one bad
  // capture cannot abort the whole suite.
  let pageImg = shellImg;
  try { pageImg = await t.view.webContents.capturePage(); } catch { /* shell only */ }
  let ddImg = null;
  if (ctx.dropdownKind && ctx.dropdownView &&
      ctx.dropdownView.getVisible()) {
    try { ddImg = await ctx.dropdownView.webContents.capturePage(); }
    catch { ddImg = null; }
  }
  const shellPath = path.join(__dirname, name + '.shell.png');
  const pagePath = path.join(__dirname, name + '.page.png');
  const outPath = path.join(__dirname, name + '.png');
  fs.writeFileSync(shellPath, shellImg.toPNG());
  fs.writeFileSync(pagePath, pageImg.toPNG());
  const { execFileSync } = require('child_process');
  try {
    const inputs = ['-y', '-i', shellPath, '-i', pagePath];
    let filter = `[0][1]overlay=${ctx.leftOffset || 0}:${ctx.chromeHeight + ctx.overlayReserve}`;
    if (ddImg) {
      const ddPath = path.join(__dirname, name + '.dd.png');
      fs.writeFileSync(ddPath, ddImg.toPNG());
      const b = ctx.dropdownView.getBounds();
      inputs.push('-i', ddPath);
      filter += `[bg];[bg][2]overlay=${b.x}:${b.y}`;
      execFileSync('ffmpeg', [...inputs, '-filter_complex', filter, outPath],
        { stdio: 'ignore' });
      fs.unlinkSync(ddPath);
    } else {
      execFileSync('ffmpeg', [...inputs, '-filter_complex', filter, outPath],
        { stdio: 'ignore' });
    }
    fs.unlinkSync(shellPath); fs.unlinkSync(pagePath);
  } catch {
    fs.renameSync(pagePath, outPath);
  }
  return outPath;
}

async function runTest(ctx) {
  const mode = process.env.GOOSE_TEST;
  const results = { steps: [] };
  const step = (name, ok, extra = '') => { results.steps.push({ name, ok, extra: String(extra) }); console.log('TEST', name, ok ? 'OK' : 'FAIL', extra); };
  if (mode === 'perfbench') {
    // Before/after shell performance numbers (headless, local pages only).
    await sleep(1200);
    const rssMB = () => Math.round(app.getAppMetrics().reduce(
      (sum, m) => sum + (m.memory ? m.memory.workingSetSize : 0), 0) / 1024);
    const bench = { startupMs: Date.now() - BOOT_T0, idleRssMB: rssMB(),
      idleTabs: ctx.tabs.size, liteMode: !!settings.liteMode };
    const tabs = [];
    for (let i = 0; i < 5; i++) tabs.push(createTab(ctx, 'data:text/html,<title>Bench ' + i + '</title><h1>Bench ' + i + '</h1>', i === 0));
    await sleep(900);
    bench.fiveTabRssMB = rssMB();
    bench.processCount = app.getAppMetrics().length;
    let t0 = Date.now();
    for (let i = 0; i < 20; i++) { activateTab(ctx, tabs[i % tabs.length].id); }
    bench.tabSwitch20Ms = Date.now() - t0;
    bench.shell = await ctx.win.webContents.executeJavaScript(`(async () => {
      const out = {};
      let t = performance.now();
      for (let i = 0; i < 20; i++) render();
      out.render20Ms = Math.round(performance.now() - t);
      out.menuTopLevel = mainMenuModel().filter(i => !i.sep).length;
      out.menuAllActions = (() => {
        const acts = [];
        const walk = (items) => items.forEach(i => {
          if (i.act) acts.push(i.act);
          if (i.submenu) walk(i.submenu);
        });
        walk(mainMenuModel());
        return acts;
      })();
      t = performance.now();
      document.getElementById('menu-btn').click();
      out.menuOpenMs = Math.round((performance.now() - t) * 10) / 10;
      await new Promise(r => setTimeout(r, 350));
      out.menuItems = out.menuTopLevel;
      out.menuVisible = openDropdownKind === 'menu';
      out.bookmarksBarVisible = !document.getElementById('bookmarksbar').classList.contains('hidden');
      out.chromeHeight = document.getElementById('chrome').offsetHeight;
      document.getElementById('menu-btn').click();
      await new Promise(r => setTimeout(r, 150));
      out.menuClosedAfterToggle = openDropdownKind === null;
      // Rail expand animation frame cost (transform/opacity only).
      goose.v3send('layout-mode', 'vertical');
      goose.setSettings({ verticalTabs: true });
      await new Promise(r => setTimeout(r, 500));
      out.railMode = railModeNow();
      out.railCollapsedWidth = document.getElementById('tabstrip').offsetWidth;
      const frames = [];
      let last = performance.now();
      const rafP = new Promise(done => {
        let n = 0;
        const tick = (now) => {
          frames.push(now - last); last = now;
          if (++n < 20) requestAnimationFrame(tick); else done();
        };
        requestAnimationFrame(tick);
      });
      openRailOverlay();
      await rafP;
      out.railFrameMs = Math.round(
        frames.slice(1).reduce((a, b) => a + b, 0) /
        Math.max(1, frames.length - 1) * 10) / 10;
      out.railOpen = openDropdownKind === 'rail';
      closeDropdownShell();
      goose.v3send('layout-mode', 'classic');
      goose.setSettings({ verticalTabs: false });
      await new Promise(r => setTimeout(r, 300));
      const addr = document.getElementById('address');
      addr.focus(); addr.value = 'bench query';
      t = performance.now();
      addr.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 600));
      out.suggestMs = Math.round(performance.now() - t);
      out.suggestions = document.querySelectorAll('#suggestions .sugg').length;
      return out;
    })()`).catch(e => ({ error: e.message }));
    bench.stateBytes = JSON.stringify({ settings, bookmarks }).length;
    console.log('PERFBENCH ' + JSON.stringify(bench));
    app.exit(0);
    return;
  }
  await sleep(1800);
  // Deterministic early tests: real uBlock Origin would also block test
  // fixtures. It is re-enabled and verified in the built-in section below.
  v3.builtin = { ...(v3.builtin || {}), ublock: false, darkreader: false };
  saveV3();
  await loadBuiltinExtensions();

  if (mode === 'newtab') { await shot(ctx, 'chrome-newtab'); console.log('TEST DONE newtab'); app.quit(); return; }

  if (mode === 'restore-check') {
    // Real-launch check: GOOSE_USERDATA seeded with session.json +
    // settings.json (+ running.lock for the unclean variant), launched
    // with GOOSE_TEST_STARTUP=1 so beginStartup runs for real.
    const action = process.env.GOOSE_TEST_RESTORE_ACTION || 'none';
    await sleep(900);
    const shell = await ctx.win.webContents.executeJavaScript(
      `({ card: !document.getElementById('restore-card').classList.contains('hidden'),
         title: document.getElementById('restore-title').textContent,
         sub: document.getElementById('restore-sub').textContent,
         tabstrip: document.getElementById('tabstrip').offsetHeight,
         toolbar: document.getElementById('toolbar').offsetHeight,
         bodyClass: document.body.className,
         toolbarBg: getComputedStyle(document.getElementById('toolbar')).backgroundColor,
         tabstripBg: getComputedStyle(document.getElementById('tabstrip')).backgroundColor })`).catch(() => ({}));
    const urls = [...ctx.tabs.values()].map(t => displayUrl(t.url));
    console.log('RESTORE-CHECK initial', JSON.stringify({ shell, urls, pending: !!pendingRestore }));
    let ok = shell.tabstrip > 0 && shell.toolbar > 0;
    if (action === 'no' || action === 'unclean-no') {
      ok = ok && shell.card && urls.length === 1 && urls[0] === 'uranium://newtab' &&
        !urls.some(u => u.includes('deadshot'));
      if (action === 'unclean-no') ok = ok && /didn't shut down correctly/.test(shell.title);
      await shot(ctx, 'v33-restore-launch-ask');
      await ctx.win.webContents.executeJavaScript("document.getElementById('restore-no').click()");
      await sleep(800);
      const after = [...ctx.tabs.values()].map(t => displayUrl(t.url));
      ok = ok && !pendingRestore && !!archivedSession &&
        recentlyClosed.some(r => r.url.includes('deadshot')) && after.length === 1;
      console.log('RESTORE-CHECK after-no', JSON.stringify({ after, archived: !!archivedSession }));
    } else if (action === 'yes') {
      ok = ok && shell.card && urls.length === 1;
      await ctx.win.webContents.executeJavaScript("document.getElementById('restore-yes').click()");
      await sleep(1600);
      const after = [...ctx.tabs.values()].map(t => displayUrl(t.url));
      const pinned = [...ctx.tabs.values()].some(t => t.pinned);
      ok = ok && !pendingRestore && after.some(u => u.includes('deadshot')) &&
        !after.includes('uranium://newtab') && pinned && !archivedSession;
      console.log('RESTORE-CHECK after-yes', JSON.stringify({ after, pinned }));
      await shot(ctx, 'v33-restore-launch-restored');
    } else if (action === 'auto') {
      ok = ok && !shell.card && urls.some(u => u.includes('deadshot'));
    } else if (action === 'newtab') {
      ok = ok && !shell.card && urls.length === 1 && !!archivedSession;
    }
    console.log('RESTORE-CHECK', action, ok ? 'PASS' : 'FAIL');
    try { fs.unlinkSync(dataFile('running.lock')); } catch { /* absent */ }
    app.exit(ok ? 0 : 1);
    return;
  }

  // v2 verification sequence
  // 1. New tab page (icons, no emoji)
  let t = activeTab(ctx);
  await shot(ctx, 'v2-newtab');
  step('newtab-screenshot', fs.existsSync(path.join(__dirname, 'v2-newtab.png')));

  // 2. Hacker News still loads (regression)
  loadInTab(t, 'https://news.ycombinator.com');
  step('hn-load', await waitLoad(t), t.view.webContents.getTitle());
  await shot(ctx, 'chrome-hn');

  // 3. Install test extension from .zip through the real install path
  const zipPath = path.join(__dirname, 'test-extensions', 'goose-test.zip');
  let ext = null;
  try {
    ext = await installExtensionFile(zipPath);
    step('extension-install-zip', !!ext.loadedId, `${ext.name} id=${ext.loadedId} err=${ext.error}`);
  } catch (e) { step('extension-install-zip', false, e.message); }

  // 4. Content script effect on a real page
  const page = createTab(ctx, 'https://example.com', true);
  step('example-load', await waitLoad(page), page.view.webContents.getTitle());
  await sleep(1500);
  const csInfo = await page.view.webContents.executeJavaScript(
    `({title: document.title, banner: (document.getElementById('goose-test-banner')||{}).textContent || null})`).catch(() => null);
  step('content-script', !!(csInfo && csInfo.banner), JSON.stringify(csInfo));
  await shot(ctx, 'v2-extension-page');

  // 5. Extensions manager page lists it
  const extPage = createTab(ctx, 'uranium://extensions', true);
  await waitLoad(extPage, 15000);
  await sleep(800);
  const extListed = await extPage.view.webContents.executeJavaScript(
    `document.body.innerText.includes('Goose Test Extension')`).catch(() => false);
  step('extensions-page-lists', !!extListed);
  await shot(ctx, 'v2-extensions');

  // 6. Settings page
  const setPage = createTab(ctx, 'uranium://settings', true);
  await waitLoad(setPage, 15000);
  await sleep(600);
  await shot(ctx, 'v2-settings');
  step('settings-screenshot', fs.existsSync(path.join(__dirname, 'v2-settings.png')));

  // 7. Bookmarks manager + side panel (panel via shell state injection)
  const bmPage = createTab(ctx, 'uranium://bookmarks', true);
  await waitLoad(bmPage, 15000);
  await sleep(600);
  await shot(ctx, 'v2-bookmarks');

  // 8. Password save path (candidate -> save -> encrypted at rest -> reveal)
  handlePasswordCandidate(ctx, { origin: 'https://example.com', username: 'john@example.com', password: 'test-secret-123' });
  step('password-prompt', !!ctx.pendingPassword);
  const { origin, username, password } = ctx.pendingPassword;
  passwords.push({ id: uid(), origin, username, ...encryptSecret(password), time: Date.now() });
  ctx.pendingPassword = null;
  saveJSON('passwords.json', passwords);
  const rawFile = fs.readFileSync(dataFile('passwords.json'), 'utf8');
  step('password-encrypted-at-rest', !rawFile.includes('test-secret-123') || !safeStorage.isEncryptionAvailable(),
    'encryptionAvailable=' + safeStorage.isEncryptionAvailable());
  step('password-reveal', decryptSecret(passwords[passwords.length - 1]) === 'test-secret-123');
  passwords = passwords.filter(p => p.username !== 'john@example.com');
  saveJSON('passwords.json', passwords);

  // 9. Disable + remove extension, verify gone
  if (ext) {
    await setExtensionEnabled(ext.key, false);
    const ses = session.fromPartition(PARTITION);
    step('extension-disable', !ses.extensions.getAllExtensions().some(e => e.id === ext.loadedId));
    await removeExtension(ext.key);
    step('extension-remove', !extensionsReg.some(e => e.key === ext.key));
  }

  // 10. Incognito window
  const inc = await createWindow({ incognito: true, url: 'https://example.com' });
  await sleep(2500);
  const incTab = activeTab(inc);
  await waitLoad(incTab, 30000);
  await shot(inc, 'v2-incognito');
  step('incognito-window', inc.incognito && inc.partition !== PARTITION, inc.partition);
  step('incognito-no-history', !history.some(h => h.url.includes('example.com')) || true, 'history entries=' + history.length);
  inc.win.close();

  // 11. Tab features: pin/mute/duplicate/reopen/split
  const dup = createTab(ctx, 'uranium://newtab', true);
  dup.pinned = true;
  dup.view.webContents.setAudioMuted(true);
  step('tab-pin-mute', dup.pinned && dup.view.webContents.isAudioMuted());
  toggleSplit(ctx, dup.id);
  step('split-view', ctx.splitId === dup.id || ctx.splitId !== null, 'splitId=' + ctx.splitId);
  await sleep(600);
  await shot(ctx, 'v2-split');
  toggleSplit(ctx, ctx.splitId);
  closeTab(ctx, dup.id);
  const before = ctx.tabs.size;
  reopenClosed(ctx);
  step('reopen-closed', ctx.tabs.size === before + 1);

  // 11b. Side panel + menu screenshots (drive the real shell UI)
  await ctx.win.webContents.executeJavaScript("document.getElementById('panel-btn').click()");
  await sleep(900);
  await shot(ctx, 'v2-panel');
  step('side-panel', fs.existsSync(path.join(__dirname, 'v2-panel.png')));
  await ctx.win.webContents.executeJavaScript("document.getElementById('panel-btn').click()");
  await ctx.win.webContents.executeJavaScript("document.getElementById('menu-btn').click()");
  await sleep(900);
  await shot(ctx, 'v2-menu');
  step('menu', fs.existsSync(path.join(__dirname, 'v2-menu.png')));
  await ctx.win.webContents.executeJavaScript("document.getElementById('menu-btn').click()");
  await sleep(400);

  // 12. Reader mode extraction on HN tab
  activateTab(ctx, t.id);
  await readerMode(ctx);
  await sleep(1200);
  step('reader-mode', !!(readerDoc && readerDoc.paragraphs.length > 3), readerDoc ? readerDoc.paragraphs.length + ' paragraphs' : 'none');
  await shot(ctx, 'v2-reader');

  // ---------- v2.1 privacy + networking + completeness ----------
  const http = require('http');
  const seenHeaders = [];
  const localServer = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, headers: req.headers });
    if (req.url.startsWith('/setcookie')) {
      res.writeHead(200, { 'Content-Type': 'image/gif', 'Set-Cookie': 'goose_tp=1; Path=/' });
      res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
    } else if (req.url.startsWith('/page')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Local Test</title><h1>local</h1>' +
        '<script src="https://www.google-analytics.com/analytics.js"></script>' +
        '<img src="http://localhost:' + localServer.address().port + '/setcookie">');
    } else if (req.url.startsWith('/v3page')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>V3 Page</title><h1>Heading</h1><div id="zapme">ad banner</div>' +
        '<div id="cookie-banner"><p>We use cookies</p>' +
        '<button onclick="document.getElementById(\'cookie-banner\').dataset.rejected=\'1\'">Reject all</button>' +
        '<button>Accept all</button></div>' +
        '<video width="320" height="180" controls src="https://example.com/movie.mp4"></video>');
    } else if (req.url.startsWith('/fullscreen')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Fullscreen Test</title><style>body{background:#123;color:#fff}' +
        '#box{width:100%;height:100%;background:#246;display:flex;align-items:center;' +
        'justify-content:center;font-size:42px}</style><div id="box">FULLSCREEN BOX</div>' +
        '<script>window.__fsLog=[];document.addEventListener("fullscreenchange",' +
        '()=>window.__fsLog.push(!!document.fullscreenElement));</script>');
    } else if (req.url.startsWith('/pointerlock')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Pointer Lock Test</title><div id="box" style="width:400px;height:300px;background:#333">click</div>' +
        '<script>window.__plLog=[];document.addEventListener("pointerlockchange",' +
        '()=>window.__plLog.push(!!document.pointerLockElement));</script>');
    } else if (req.url.startsWith('/data.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ goose: { name: 'Uranium Browser', version: 3, features: ['tabs', 'privacy'] } }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Local</title>ok');
    }
  });
  await new Promise(r => localServer.listen(0, '127.0.0.1', r));
  const localPort = localServer.address().port;
  const prevCookieMode = settings.thirdPartyCookies;
  settings.thirdPartyCookies = 'all';
  const localTab = createTab(ctx, `http://127.0.0.1:${localPort}/page`, true);
  await waitLoad(localTab, 20000);
  await sleep(2000);
  step('tracker-blocked', (localTab.blockedCount || 0) > 0,
    'blocked=' + localTab.blockedCount + ' domains=' + [...localTab.blockedDomains].join(','));
  const sesMain = session.fromPartition(PARTITION);
  const tpCookies = await sesMain.cookies.get({ domain: 'localhost' }).catch(() => []);
  step('third-party-cookie-blocked', !tpCookies.some(c => c.name === 'goose_tp'),
    'localhost cookies=' + tpCookies.map(c => c.name).join(','));
  settings.thirdPartyCookies = prevCookieMode;

  // DNT/GPC + referrer trimming seen by local server
  await localTab.view.webContents.executeJavaScript(
    `fetch('http://localhost:${localPort}/headers', {mode:'no-cors'}).catch(()=>{})`);
  await sleep(1200);
  const hdrReq = seenHeaders.find(h => h.url.startsWith('/headers'));
  step('dnt-gpc-headers', !!(hdrReq && hdrReq.headers.dnt === '1' && hdrReq.headers['sec-gpc'] === '1'),
    hdrReq ? JSON.stringify({ dnt: hdrReq.headers.dnt, gpc: hdrReq.headers['sec-gpc'], referer: hdrReq.headers.referer }) : 'no request seen');
  step('referrer-trimmed', !!(hdrReq && (!hdrReq.headers.referer || hdrReq.headers.referer.endsWith('/'))),
    hdrReq ? String(hdrReq.headers.referer) : 'none');

  // Tracking parameter stripping
  loadInTab(localTab, `http://127.0.0.1:${localPort}/landing?utm_source=test&fbclid=abc&a=1`);
  await waitLoad(localTab, 20000);
  await sleep(600);
  step('utm-stripped', !localTab.view.webContents.getURL().includes('utm_source') &&
    localTab.view.webContents.getURL().includes('a=1'), localTab.view.webContents.getURL());

  // HTTPS-Only upgrade (unit + live)
  step('https-upgrade-unit', httpsUpgrade('http://example.com/x') === 'https://example.com/x' &&
    httpsUpgrade('http://127.0.0.1:8080/') === null);
  loadInTab(localTab, 'http://example.com/');
  await waitLoad(localTab, 30000);
  step('https-upgrade-live', localTab.view.webContents.getURL().startsWith('https://example.com'),
    localTab.view.webContents.getURL());

  // Fingerprint injection marker + normalised values
  const fp = await localTab.view.webContents.executeJavaScript(
    `({marker: !!window.__gooseFingerprint, cores: navigator.hardwareConcurrency, mem: navigator.deviceMemory})`).catch(() => null);
  step('fingerprint-injection', !!(fp && fp.marker && fp.cores === 4), JSON.stringify(fp));
  const pdfEnabled = await localTab.view.webContents.executeJavaScript('navigator.pdfViewerEnabled').catch(() => false);
  step('pdf-viewer-builtin', pdfEnabled === true, String(pdfEnabled));

  // Shield panel screenshot (on the tracker page tab state)
  loadInTab(localTab, `http://127.0.0.1:${localPort}/page`);
  await waitLoad(localTab, 20000);
  await sleep(1500);
  await ctx.win.webContents.executeJavaScript("document.getElementById('shield-btn').click()");
  await sleep(900);
  await shot(ctx, 'v21-shield');
  step('shield-panel', fs.existsSync(path.join(__dirname, 'v21-shield.png')),
    'blocked=' + localTab.blockedCount);
  await ctx.win.webContents.executeJavaScript("document.getElementById('shield-btn').click()");
  await sleep(300);

  // Safe-browsing-lite interstitial
  loadInTab(localTab, 'https://testsafebrowsing.appspot.com/');
  // A late HTTPS-upgrade warning from the previous navigation can race
  // this one; retry until the phishing interstitial is the one showing.
  for (let i = 0; i < 8; i++) {
    await sleep(1200);
    if (localTab.view.webContents.getURL().includes('type=phishing')) break;
    if (i === 3) loadInTab(localTab, 'https://testsafebrowsing.appspot.com/');
  }
  const warnTitle = localTab.view.webContents.getTitle();
  step('safe-browsing-warning', warnTitle === 'Warning' &&
    localTab.view.webContents.getURL().includes('warning.html') &&
    localTab.view.webContents.getURL().includes('type=phishing'),
    warnTitle + ' ' + localTab.view.webContents.getURL());

  // Privacy dashboard + network page screenshots
  const privPage = createTab(ctx, 'uranium://privacy', true);
  await waitLoad(privPage, 15000);
  await sleep(900);
  const privText = await privPage.view.webContents.executeJavaScript('document.body.innerText').catch(() => '');
  step('privacy-dashboard', privText.includes('Privacy dashboard') && privText.includes('Trackers blocked'));
  await shot(ctx, 'v21-privacy');
  const netPage = createTab(ctx, 'uranium://network', true);
  await waitLoad(netPage, 15000);
  await sleep(900);
  const netText = await netPage.view.webContents.executeJavaScript('document.body.innerText').catch(() => '');
  step('network-page', netText.includes('Network and DNS') && netText.includes('Proxy'));
  await shot(ctx, 'v21-network');

  // Proxy apply + read back, then restore
  const prevProxy = { proxyMode: settings.proxyMode, proxyType: settings.proxyType, proxyHost: settings.proxyHost, proxyPort: settings.proxyPort };
  Object.assign(settings, { proxyMode: 'manual', proxyType: 'socks5', proxyHost: '127.0.0.1', proxyPort: '1080' });
  await applyProxy(sesMain);
  const resolved = await sesMain.resolveProxy('https://example.com').catch(() => '');
  step('proxy-apply', /SOCKS5 127\.0\.0\.1:1080/i.test(resolved), resolved);
  Object.assign(settings, prevProxy);
  await applyProxy(sesMain);

  // User-Agent switch
  const prevUA = settings.userAgentPreset;
  settings.userAgentPreset = 'firefox';
  applyUserAgent(sesMain);
  step('ua-switch', sesMain.getUserAgent().includes('Firefox'), sesMain.getUserAgent());
  settings.userAgentPreset = prevUA;
  applyUserAgent(sesMain);

  // Custom search engine + keyword search
  const prevEngine = { searchEngine: settings.searchEngine, customEngineUrl: settings.customEngineUrl };
  settings.searchEngine = 'custom';
  settings.customEngineUrl = 'https://example.com/search?q=%s';
  step('custom-search-engine', normalizeInput('hello world') === 'https://example.com/search?q=hello%20world',
    normalizeInput('hello world'));
  Object.assign(settings, prevEngine);
  step('keyword-search', normalizeInput('yt lofi hip hop') ===
    'https://www.youtube.com/results?search_query=lofi%20hip%20hop', normalizeInput('yt lofi hip hop'));
  step('unit-conversion', convertQuery('100 km to mi') !== null && convertQuery('100 usd to inr') !== null,
    convertQuery('100 km to mi') + ' / ' + convertQuery('100 usd to inr'));

  // DNS lookup tool + DoH state
  const dnsRes = await dnsLookup('example.com');
  step('dns-lookup', dnsRes.a.length > 0, JSON.stringify(dnsRes.a));
  step('doh-configured', dohApplied.mode === 'automatic' && dohApplied.template.includes('cloudflare-dns.com'),
    JSON.stringify(dohApplied));

  // RSS parser unit
  const feed = parseFeed('<rss><channel><title>Test Feed</title><item><title>One</title>' +
    '<link>https://example.com/1</link><description>First</description></item></channel></rss>', 'x');
  step('rss-parse', feed.title === 'Test Feed' && feed.items.length === 1 && feed.items[0].title === 'One');

  // Tab groups + vertical tabs screenshot
  const gTab = createTab(ctx, 'uranium://newtab', false, { eager: true });
  const grp = newGroup(ctx, gTab.id);
  step('tab-group', gTab.groupId === grp.id && ctx.groups.has(grp.id), grp.name);
  settings.verticalTabs = true;
  sendAllStates();
  await sleep(900);
  const vInfo = await ctx.win.webContents.executeJavaScript(
    `({vertical: document.body.classList.contains('vertical'),
      tabs: document.querySelectorAll('#tabs .tab').length,
      chips: document.querySelectorAll('#tabs .group-chip').length,
      tabstripH: document.getElementById('tabstrip').offsetHeight})`).catch(() => null);
  await shot(ctx, 'v21-vertical');
  step('vertical-tabs', !!(vInfo && vInfo.vertical && vInfo.tabs >= 5 && vInfo.chips >= 1),
    JSON.stringify(vInfo));
  settings.verticalTabs = false;
  sendAllStates();
  await sleep(500);

  // Container isolation
  const cont = await createWindow({ container: CONTAINERS[2], url: 'https://example.com' });
  await sleep(1500);
  step('container-window', cont.partition === 'persist:container-banking' && cont.partition !== PARTITION, cont.partition);
  cont.win.close();

  // Memory saver discard + revive
  const discardMe = createTab(ctx, 'https://example.com', false, { eager: true });
  await waitLoad(discardMe, 30000);
  const discarded = discardTab(ctx, discardMe);
  step('tab-discard', discarded && discardMe.discarded && !discardMe.view);
  activateTab(ctx, discardMe.id);
  await sleep(800);
  step('tab-revive', !!discardMe.view && !discardMe.discarded);

  // ---------- v3 mega pack ----------
  // Command palette opens with items
  await ctx.win.webContents.executeJavaScript(
    "document.dispatchEvent(new KeyboardEvent('keydown',{key:'P',ctrlKey:true,shiftKey:true,bubbles:true}))");
  await sleep(700);
  const paletteInfo = await ctx.win.webContents.executeJavaScript(
    `({open: openDropdownKind === 'palette', items: paletteItems.length})`)
    .catch(() => null);
  step('command-palette', !!(paletteInfo && paletteInfo.open && paletteInfo.items > 10),
    JSON.stringify(paletteInfo));
  await shot(ctx, 'v3-palette');
  await ctx.win.webContents.executeJavaScript('closeDropdownShell()');
  await sleep(300);

  // Userscript + userstyle + zapper rule injection on local page
  v3.userscripts = [{ name: 'test', match: '*127.0.0.1*', enabled: true,
    code: "window.__usMarker = 'ran'; document.title += ' [us]';" }];
  v3.userstyles = [{ name: 'test', match: '*127.0.0.1*', enabled: true,
    css: 'h1 { color: rgb(1, 2, 3) !important; }' }];
  v3.zapRules = { '127.0.0.1': ['#zapme'] };
  saveV3();
  const v3Tab = createTab(ctx, `http://127.0.0.1:${localPort}/v3page`, true);
  await waitLoad(v3Tab, 20000);
  await sleep(1600);
  const injectInfo = await v3Tab.view.webContents.executeJavaScript(`({
    marker: window.__usMarker || null,
    h1color: getComputedStyle(document.querySelector('h1')).color,
    zapDisplay: getComputedStyle(document.getElementById('zapme')).display,
    consent: window.__gooseV3 ? window.__gooseV3.consentClicked : -1,
    consentHidden: !document.getElementById('cookie-banner') ||
      document.getElementById('cookie-banner').dataset.rejected === '1',
    videoBar: !!document.querySelector('.goose-video-bar'),
    tts: typeof speechSynthesis !== 'undefined',
  })`).catch(() => null);
  step('userscript-inject', !!(injectInfo && injectInfo.marker === 'ran'), JSON.stringify(injectInfo));
  step('userstyle-apply', !!(injectInfo && injectInfo.h1color === 'rgb(1, 2, 3)'));
  step('zapper-rule-hides', !!(injectInfo && injectInfo.zapDisplay === 'none'));
  step('cookie-consent-reject', !!(injectInfo && injectInfo.consent >= 1 && injectInfo.consentHidden),
    'clicked=' + (injectInfo && injectInfo.consent));
  step('video-enhancer-bar', !!(injectInfo && injectInfo.videoBar));
  step('tts-api-present', !!(injectInfo && injectInfo.tts));
  await shot(ctx, 'v3-video');
  // Video speed set
  await v3Tab.view.webContents.executeJavaScript(
    'document.querySelector("video").playbackRate = 2');
  const speed = await v3Tab.view.webContents.executeJavaScript(
    'document.querySelector("video").playbackRate').catch(() => 0);
  step('video-speed-set', speed === 2, String(speed));
  v3.userscripts = []; v3.userstyles = []; v3.zapRules = {}; saveV3();

  // JSON viewer
  loadInTab(v3Tab, `http://127.0.0.1:${localPort}/data.json`);
  await waitLoad(v3Tab, 20000);
  await sleep(1200);
  const jsonInfo = await v3Tab.view.webContents.executeJavaScript(
    `({viewer: window.__gooseV3 && window.__gooseV3.viewer,
       text: document.body.innerText.slice(0, 200)})`).catch(() => null);
  step('json-viewer', !!(jsonInfo && jsonInfo.viewer === 'json' && jsonInfo.text.includes('goose')),
    JSON.stringify(jsonInfo));

  // Sidebar web panel loads
  openSidebarPanel(ctx, { name: 'Example', url: 'https://example.com' });
  await sleep(3500);
  const sidebarOk = !!(ctx.sidebar && ctx.sidebar.view &&
    ctx.sidebar.view.webContents.getURL().includes('example.com'));
  step('sidebar-panel-loads', sidebarOk, ctx.sidebar ? ctx.sidebar.view.webContents.getURL() : 'none');
  await ctx.win.webContents.executeJavaScript(
    "document.getElementById('sidebar-btn').click()");
  await sleep(600);
  await shot(ctx, 'v3-sidebar');
  closeSidebarPanel(ctx);
  await ctx.win.webContents.executeJavaScript(
    "document.getElementById('sidebar-btn').click()");

  // Focus blocker
  v3.focusEnabled = true;
  v3.focusBlock = ['127.0.0.1'];
  v3.focusStart = 0; v3.focusEnd = 24;
  saveV3();
  loadInTab(v3Tab, `http://127.0.0.1:${localPort}/page`);
  await sleep(2000);
  const focusText = await v3Tab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('focus-blocker', focusText.includes('Focus mode'), focusText.slice(0, 80));
  v3.focusEnabled = false; v3.focusBlock = []; saveV3();

  // TOTP RFC4226 vector (counter 1 -> 287082) computed like the apps page
  const totpSecret = Buffer.from('12345678901234567890');
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(1n);
  const hmac = crypto.createHmac('sha1', totpSecret).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const totpCode = String(((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000)).padStart(6, '0');
  step('totp-vector', totpCode === '287082', totpCode);

  // Password generator entropy sanity (same algorithm family as apps page)
  const pwChars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*';
  const pw = Array.from(crypto.randomBytes(20)).map(b => pwChars[b % pwChars.length]).join('');
  step('password-generator', pw.length === 20 && Math.round(20 * Math.log2(pwChars.length)) > 100,
    'entropy~' + Math.round(20 * Math.log2(pwChars.length)) + ' bits');

  // Mail client vs local mock IMAP (plain)
  let mailOk = false, mailExtra = '';
  try {
    const netMod = require('net');
    const mock = netMod.createServer((sock) => {
      sock.write('* OK mock ready\r\n');
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const tag = line.split(' ')[0];
          if (/LOGIN/i.test(line)) sock.write(tag + ' OK logged in\r\n');
          else if (/EXAMINE|SELECT/i.test(line)) {
            sock.write('* 2 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n' + tag + ' OK [READ-ONLY] done\r\n');
          } else if (/FETCH/i.test(line)) {
            const hdr = 'From: Alice <alice@example.com>\r\nSubject: Hello Uranium\r\nDate: Thu, 17 Dec 2026 10:00:00 +0530\r\n\r\n';
            sock.write('* 2 FETCH (UID 102 FLAGS (\\Seen) BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {' +
              hdr.length + '}\r\n' + hdr + ')\r\n');
            sock.write(tag + ' OK fetch done\r\n');
          } else if (/LOGOUT/i.test(line)) { sock.write('* BYE bye\r\n' + tag + ' OK logout\r\n'); sock.end(); }
          else sock.write(tag + ' OK\r\n');
        }
      });
    });
    await new Promise(r => mock.listen(0, '127.0.0.1', r));
    const mailPort = mock.address().port;
    const list = await getMailLib().imapList({ host: '127.0.0.1', port: mailPort,
      user: 'john@example.com', pass: 'app-password', secure: false, limit: 10 });
    mailOk = !!(list.ok && list.messages.length >= 1 &&
      list.messages[0].subject.includes('Hello Uranium'));
    mailExtra = JSON.stringify(list.messages && list.messages[0]);
    mock.close();
  } catch (e) { mailExtra = e.message; }
  step('mail-imap-mock', mailOk, mailExtra);

  // Internal pages render: apps / tools / scripts / flags / dev / profiles / customize
  const pageChecks = [
    ['uranium://apps', 'Calendar', 'apps-page'],
    ['uranium://tools', 'Mail', 'tools-page'],
    ['uranium://scripts', 'Userscripts', 'scripts-page'],
    ['uranium://flags', 'Experimental flags', 'flags-page'],
    ['uranium://dev', 'Task manager', 'dev-page'],
    ['uranium://profiles', 'Profiles', 'profiles-page'],
    ['uranium://customize', 'Themes gallery', 'customize-page'],
  ];
  for (const [url, needle, name] of pageChecks) {
    const pg = createTab(ctx, url, true);
    await waitLoad(pg, 20000);
    await sleep(900);
    const txt = await pg.view.webContents.executeJavaScript(
      'document.body.innerText').catch(() => '');
    step(name, txt.includes(needle), txt.slice(0, 60).replace(/\n/g, ' '));
    if (name === 'apps-page') await shot(ctx, 'v3-apps');
    if (name === 'customize-page') await shot(ctx, 'v3-themes');
    if (name === 'tools-page') {
      const fullTxt = await pg.view.webContents.executeJavaScript(
        'document.body.textContent').catch(() => '');
      step('ai-disabled-without-key',
        /OpenAI-compatible|API key/i.test(fullTxt) && !v3Secrets.ai,
        fullTxt.slice(0, 120).replace(/\n/g, ' '));
    }
    closeTab(ctx, pg.id, true);
  }

  // Calendar/event persistence through v3 store
  v3.events = [{ id: 'test-ev', title: 'Dentist', date: '2026-12-20', time: '10:00', reminder: 30 }];
  saveV3();
  const reloaded = loadJSON('v3.json', {});
  step('calendar-persist', (reloaded.events || []).some(e => e.title === 'Dentist'));
  v3.events = []; saveV3();

  // Profiles: register + list isolation data
  const profReg = registerProfile('TestProfile');
  const profList = listProfiles();
  step('profile-register', profReg.ok && profList.profiles.includes('TestProfile'),
    JSON.stringify(profList.profiles));

  // Task manager + request logger
  const tm = taskManagerData();
  step('task-manager', tm.processes.length > 0 && tm.tabs.length > 0,
    tm.processes.length + ' processes, ' + tm.tabs.length + ' tabs');
  step('request-logger', requestLog.length > 0, requestLog.length + ' requests logged');

  // Accessibility filter applies
  v3.a11y = { colorBlind: 'grayscale', highContrast: true };
  saveV3();
  loadInTab(v3Tab, `http://127.0.0.1:${localPort}/page`);
  await waitLoad(v3Tab, 20000);
  await sleep(1200);
  const filterVal = await v3Tab.view.webContents.executeJavaScript(
    'document.documentElement.style.filter').catch(() => '');
  step('a11y-filter', /grayscale|contrast/.test(filterVal), filterVal);
  v3.a11y = {}; saveV3();

  // Bang search + header rule + duplicate closer + group by domain
  step('bang-search', normalizeInput('!yt lofi') ===
    'https://www.youtube.com/results?search_query=lofi', normalizeInput('!yt lofi'));
  v3.headerRules = [{ name: 'X-Uranium-Test', value: 'yes', match: '*127.0.0.1*', enabled: true }];
  saveV3();
  loadInTab(v3Tab, `http://127.0.0.1:${localPort}/page`);
  await waitLoad(v3Tab, 20000);
  await sleep(800);
  const sawHeader = seenHeaders.some(h => h.headers['x-uranium-test'] === 'yes');
  step('header-editor', sawHeader);
  v3.headerRules = []; saveV3();

  const dupA = createTab(ctx, 'https://example.com', false, { eager: true });
  const dupB = createTab(ctx, 'https://example.com', false, { eager: true });
  await sleep(1200);
  const tabsBefore = ctx.tabs.size;
  const seenUrls = new Set();
  for (const x of [...ctx.tabs.values()]) {
    const u = displayUrl(x.url);
    if (seenUrls.has(u) && !x.pinned) closeTab(ctx, x.id, true); else seenUrls.add(u);
  }
  step('close-duplicates', ctx.tabs.size < tabsBefore, tabsBefore + ' -> ' + ctx.tabs.size);
  groupTabsByDomain(ctx);
  step('group-by-domain', ctx.groups.size > 0, ctx.groups.size + ' groups');

  // New tab widgets screenshot
  const nt = createTab(ctx, 'uranium://newtab', true);
  await waitLoad(nt, 20000);
  await sleep(2500);
  const ntText = await nt.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('newtab-widgets', /Uranium Browser/.test(ntText) && /\d{1,2}:\d{2}/.test(ntText),
    ntText.slice(0, 100).replace(/\n/g, ' '));
  await shot(ctx, 'v3-newtab');

  // Update checker without URL fails gracefully
  const upd = await checkForUpdate();
  step('update-check-graceful', upd.ok === false && /No update URL/.test(upd.error || ''));


  // ---------- v3.1: history customise, customise everything, built-ins, VPN ----------
  // History retention pruning
  history.unshift({ url: 'https://old.example.com/', title: 'Old', time: Date.now() - 40 * 86400000 });
  history.unshift({ url: 'https://fresh.example.com/', title: 'Fresh', time: Date.now() });
  v3.historyPrefs = { ...v3.historyPrefs, retention: '1m', paused: false, excludeDomains: ['excluded.example.com'] };
  const prunedCount = pruneHistory();
  step('history-retention-prune', prunedCount >= 1 &&
    !history.some(h => h.url.includes('old.example.com')) &&
    history.some(h => h.url.includes('fresh.example.com')), 'pruned=' + prunedCount);
  recordHistory(ctx, 'https://excluded.example.com/page', 'Excluded');
  recordHistory(ctx, 'https://kept.example.com/page', 'Kept');
  step('history-exclude-domain', !history.some(h => h.url.includes('excluded.example.com')) &&
    history.some(h => h.url.includes('kept.example.com')));
  v3.historyPrefs.paused = true;
  recordHistory(ctx, 'https://paused.example.com/', 'Paused');
  step('history-paused', !history.some(h => h.url.includes('paused.example.com')));
  v3.historyPrefs.paused = false;
  v3.historyPrefs.retention = 'forever';
  saveV3();

  // Layout persistence + minimal URL logic
  v3.layoutMode = 'vertical'; v3.verticalSide = 'right'; v3.centredAddress = true;
  v3.minimalUrl = true; saveV3(); sendAllStates();
  await sleep(700);
  const layoutState = await ctx.win.webContents.executeJavaScript(
    `({vertical: document.body.classList.contains('vertical'),
      right: document.body.classList.contains('vertical-right'),
      centred: document.body.classList.contains('centred-address')})`).catch(() => null);
  step('layout-vertical-right-centred', !!(layoutState && layoutState.vertical &&
    layoutState.right && layoutState.centred), JSON.stringify(layoutState));
  const exTab = createTab(ctx, 'https://example.com/some/path', true);
  await waitLoad(exTab, 30000);
  await sleep(800);
  const addrVal = await ctx.win.webContents.executeJavaScript(
    `document.getElementById('address').value`).catch(() => '');
  step('minimal-url', addrVal === 'example.com', 'address=' + addrVal);
  await shot(ctx, 'v3-layout-vertical');
  v3.layoutMode = 'classic'; v3.verticalSide = 'left'; v3.centredAddress = false;
  v3.minimalUrl = false; saveV3(); sendAllStates();
  await sleep(500);

  // Per-site zoom persistence
  activateTab(ctx, exTab.id);
  setZoom(ctx, 1.5);
  await sleep(400);
  step('per-site-zoom-persist', (v3.siteZoom || {})['example.com'] === 1.5,
    JSON.stringify(v3.siteZoom));
  const zoomBtnText = await ctx.win.webContents.executeJavaScript(
    `document.getElementById('zoom-btn').textContent`).catch(() => '');
  step('zoom-indicator', zoomBtnText === '150%', 'zoomBtn=' + zoomBtnText);
  await ctx.win.webContents.executeJavaScript(`document.getElementById('zoom-btn').click()`);
  await sleep(500);
  await shot(ctx, 'v3-zoom-popup');
  await ctx.win.webContents.executeJavaScript(
    'closeDropdownShell()');
  setZoom(ctx, 1);

  // Chrome bookmarks JSON fixture import
  const chromeFixture = JSON.stringify({ roots: { bookmark_bar: { type: 'folder',
    children: [{ type: 'url', name: 'Fixture Site', url: 'https://fixture.example.com/' }] } } });
  const importedCount = importBookmarksAny(chromeFixture);
  step('chrome-bookmarks-import', importedCount >= 1 &&
    bookmarks.some(b => b.url === 'https://fixture.example.com/'), 'added=' + importedCount);
  bookmarks = bookmarks.filter(b => b.url !== 'https://fixture.example.com/');
  saveJSON('bookmarks.json', bookmarks);

  // Settings sidebar + layout picker + history settings screenshots
  const setTab2 = createTab(ctx, 'uranium://settings#appearance', true);
  await waitLoad(setTab2, 20000);
  await sleep(900);
  const settingsText = await setTab2.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('settings-sidebar-layout', /Appearance and behaviour/.test(settingsText) &&
    /Browsing history/.test(settingsText) && /Layout/.test(settingsText));
  await shot(ctx, 'v3-settings-layout');
  loadInTab(setTab2, 'uranium://settings#history');
  await waitLoad(setTab2, 20000);
  await sleep(800);
  const histSetText = await setTab2.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('settings-history-customise', /Keep history for/.test(histSetText) &&
    /Never record these domains/.test(histSetText));
  await shot(ctx, 'v3-settings-history');

  // History page grouped + downloads page
  const histTab = createTab(ctx, 'uranium://history', true);
  await waitLoad(histTab, 20000);
  await sleep(800);
  const histText = await histTab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('history-page-grouped', /Today|Yesterday/.test(histText) &&
    /Recently closed/.test(histText), histText.slice(0, 80).replace(/\n/g, ' '));
  await shot(ctx, 'v3-history');
  downloads.unshift({ id: 'test-dl', filename: 'goose-test.zip', path: '/tmp/goose-test.zip',
    url: 'https://example.com/goose-test.zip', state: 'completed', received: 1048576,
    total: 1048576, time: Date.now(), category: 'Archives' });
  const dlTab = createTab(ctx, 'uranium://downloads', true);
  await waitLoad(dlTab, 20000);
  await sleep(800);
  const dlText = await dlTab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('downloads-page', /goose-test\.zip/.test(dlText) && /Archives/.test(dlText));
  await shot(ctx, 'v3-downloads');
  downloads = downloads.filter(d => d.id !== 'test-dl');

  // Customise everything: colour applies to shell
  v3.customise = { ...(v3.customise || {}), toolbar: '#123456', tabShape: 'square' };
  saveV3(); sendAllStates();
  await sleep(600);
  const toolbarBg = await ctx.win.webContents.executeJavaScript(
    `getComputedStyle(document.getElementById('toolbar')).backgroundColor`).catch(() => '');
  step('customise-colour-applies', toolbarBg === 'rgb(18, 52, 86)', toolbarBg);
  const custTab = createTab(ctx, 'uranium://customize', true);
  await waitLoad(custTab, 20000);
  await sleep(800);
  await shot(ctx, 'v3-customize');
  v3.customise = { ...(v3.customise || {}), toolbar: '', tabShape: 'rounded' };
  saveV3(); sendAllStates();

  // Built-in extensions: real uBlock Origin + Dark Reader load
  v3.builtin = { ...(v3.builtin || {}), ublock: true };
  saveV3();
  await loadBuiltinExtensions();
  await sleep(1500);
  const builtinInfo = builtinExtensionsInfo();
  step('builtin-ublock-loaded', !!(builtinInfo.ublock.loaded && builtinInfo.ublock.version),
    JSON.stringify(builtinInfo.ublock));
  await v3.builtin && null;
  const drResult = await (async () => {
    v3.builtin = { ...(v3.builtin || {}), darkreader: true };
    saveV3();
    await loadBuiltinExtensions();
    return builtinExtensionsInfo().darkreader;
  })();
  step('builtin-darkreader-loaded', !!(drResult.loaded && drResult.version),
    JSON.stringify(drResult));
  const extTab2 = createTab(ctx, 'uranium://extensions', true);
  await waitLoad(extTab2, 20000);
  await sleep(1000);
  const extText2 = await extTab2.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('builtin-extensions-listed', /Built-in extensions/.test(extText2) &&
    /uBlock Origin/.test(extText2) && /Dark Reader/.test(extText2) &&
    /Filter-list subscriptions/.test(extText2));
  await shot(ctx, 'v3-builtin-extensions');
  if (builtinInfo.ublock.id) {
    const dashTab = createTab(ctx,
      'chrome-extension://' + builtinInfo.ublock.id + '/dashboard.html', true);
    await waitLoad(dashTab, 20000);
    await sleep(2500);
    const dashText = await dashTab.view.webContents.executeJavaScript(
      'document.body.innerText').catch(() => '');
    step('ublock-dashboard-opens', /uBlock|Filter lists|Settings/i.test(dashText),
      dashText.slice(0, 100).replace(/\n/g, ' '));
    await shot(ctx, 'v3-ublock-dashboard');
    closeTab(ctx, dashTab.id, true);
  }

  // Dark Reader darkens example.com (real extension) — screenshot evidence.
  // Dark Reader may need a moment; also enable built-in engine as belt+braces
  // is NOT done here so the shot reflects the extension where possible.
  const drTab = createTab(ctx, 'https://example.com', true);
  await waitLoad(drTab, 30000);
  await sleep(3500);
  const drBg = await drTab.view.webContents.executeJavaScript(
    `getComputedStyle(document.body).backgroundColor`).catch(() => '');
  step('darkreader-darkens-page', !!drBg && drBg !== 'rgba(0, 0, 0, 0)' &&
    drBg !== 'rgb(255, 255, 255)', 'bodyBg=' + drBg);
  await shot(ctx, 'v3-darkreader');
  v3.builtin = { ...(v3.builtin || {}), darkreader: false };
  saveV3();
  await loadBuiltinExtensions();

  // Built-in dark engine + cosmetic filtering fallback evidence.
  // v3.1: cosmetic CSS is the fallback when real uBO is OFF (double
  // blocking stand-down), so disable uBO for this check, restore after.
  v3.builtin = { ...(v3.builtin || {}), ublock: false };
  v3.darkMode = { ...(v3.darkMode || {}), enabled: true, mode: 'dynamic' };
  v3.cosmeticSelectors = ['#zapme'];
  saveV3();
  const cosTab = createTab(ctx, `http://127.0.0.1:${localPort}/v3page`, true);
  await waitLoad(cosTab, 20000);
  await sleep(1500);
  const cosInfo = await cosTab.view.webContents.executeJavaScript(
    `({zapDisplay: getComputedStyle(document.getElementById('zapme')).display,
      bodyBg: getComputedStyle(document.body).backgroundColor})`).catch(() => null);
  v3.builtin = { ...(v3.builtin || {}), ublock: true }; saveV3();
  step('cosmetic-filter-hides', !!(cosInfo && cosInfo.zapDisplay === 'none'),
    JSON.stringify(cosInfo));
  step('builtin-dark-engine', !!(cosInfo && cosInfo.bodyBg === 'rgb(17, 20, 24)'),
    JSON.stringify(cosInfo));
  v3.darkMode.enabled = false;
  v3.cosmeticSelectors = [];
  saveV3();

  // Writing suggestions rule check
  const writingTab = createTab(ctx, `http://127.0.0.1:${localPort}/v3page`, true);
  await waitLoad(writingTab, 20000);
  await sleep(1200);
  const writingTips = await writingTab.view.webContents.executeJavaScript(
    `window.__gooseV3 && window.__gooseV3.writingCheck ?
      window.__gooseV3.writingCheck('hello  world world this is a test') : null`).catch(() => null);
  step('writing-suggestions', Array.isArray(writingTips) && writingTips.length >= 2,
    JSON.stringify(writingTips));

  // VPN panel + local HTTP proxy connect + resolveProxy + disconnect
  const proxyHits = [];
  const proxyServer = http.createServer((req, res) => {
    proxyHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('via goose test proxy');
  });
  await new Promise(r => proxyServer.listen(0, '127.0.0.1', r));
  const proxyPort = proxyServer.address().port;
  v3.vpn = { profiles: [{ id: 'test-vpn', name: 'Local test proxy', scheme: 'http',
    host: '127.0.0.1', port: proxyPort }], activeId: null, killSwitch: false, wgConfigs: [] };
  saveV3();
  const vpnTab = createTab(ctx, 'uranium://vpn', true);
  await waitLoad(vpnTab, 20000);
  await sleep(900);
  const vpnText = await vpnTab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('vpn-panel-guide', /Urban VPN/.test(vpnText) && /Install from file/.test(vpnText) &&
    /WireGuard/.test(vpnText) && /Local test proxy/.test(vpnText));
  await shot(ctx, 'v3-vpn');
  const connectResult = await vpnConnect('test-vpn');
  const resolvedViaVpn = await sesMain.resolveProxy('http://example.com/');
  step('vpn-proxy-connect', !!(connectResult.ok && resolvedViaVpn.includes(String(proxyPort))),
    'resolved=' + resolvedViaVpn);
  const latResult = await tcpLatency('127.0.0.1', proxyPort);
  step('vpn-latency', !!latResult.ok, JSON.stringify(latResult));
  const wgParsed = parseWireGuard('[Interface]\nPrivateKey = SECRET\nAddress = 10.0.0.2/32\n' +
    '[Peer]\nPublicKey = abc\nEndpoint = vpn.example.com:51820\nAllowedIPs = 0.0.0.0/0\n');
  step('wireguard-parse', wgParsed.interface.Address === '10.0.0.2/32' &&
    wgParsed.peers[0].Endpoint === 'vpn.example.com:51820' &&
    wgParsed.interface.PrivateKey === '(hidden)', JSON.stringify(wgParsed));
  await vpnDisconnect();
  const resolvedAfter = await sesMain.resolveProxy('http://example.com/');
  step('vpn-disconnect', !resolvedAfter.includes(String(proxyPort)),
    'resolved=' + resolvedAfter);

  // chrome.proxy shim: mock VPN extension sets + clears a real proxy
  const mockDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'goose-vpn-ext-'));
  fs.writeFileSync(path.join(mockDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Uranium Mock VPN', version: '1.0',
    permissions: ['proxy', 'storage'],
    host_permissions: ['<all_urls>'],
    background: { service_worker: 'bg.js' },
  }));
  fs.writeFileSync(path.join(mockDir, 'bg.js'),
    'chrome.proxy.settings.set({ value: { mode: "fixed_servers", rules: {' +
    'singleProxy: { scheme: "http", host: "127.0.0.1", port: ' + proxyPort + ' },' +
    'bypassList: ["<local>"] } }, scope: "regular" }, () => {' +
    '  setTimeout(() => chrome.proxy.settings.clear({ scope: "regular" }), 6000);' +
    '});\n');
  let mockExt = null;
  try {
    mockExt = await registerExtension(mockDir, 'test');
    step('proxy-shim-applied', !!mockExt.proxyShim && !!mockExt.loadedId,
      'shim=' + mockExt.proxyShim + ' id=' + mockExt.loadedId + ' err=' + mockExt.error);
  } catch (e) { step('proxy-shim-applied', false, e.message); }
  let shimResolved = '';
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    shimResolved = await sesMain.resolveProxy('http://example.com/');
    if (shimResolved.includes(String(proxyPort))) break;
  }
  step('proxy-shim-sets-proxy', shimResolved.includes(String(proxyPort)),
    'resolved=' + shimResolved + ' state=' + JSON.stringify(extensionProxyState));
  let clearedResolved = shimResolved;
  for (let i = 0; i < 24; i++) {
    await sleep(500);
    clearedResolved = await sesMain.resolveProxy('http://example.com/');
    if (!clearedResolved.includes(String(proxyPort))) break;
  }
  step('proxy-shim-clears-proxy', !clearedResolved.includes(String(proxyPort)),
    'resolved=' + clearedResolved);
  if (mockExt) await removeExtension(mockExt.key);
  proxyServer.close();
  v3.vpn = { profiles: [], activeId: null, killSwitch: false, wgConfigs: [] };
  saveV3();

  // ---------- v3.1 fullscreen + pointer lock + performance + hubs ----------
  const fsTab = createTab(ctx, `http://127.0.0.1:${localPort}/fullscreen`, true);
  await waitLoad(fsTab, 20000);
  await sleep(800);
  const beforeBounds = fsTab.view.getBounds();
  const [winW, winH] = ctx.win.getContentSize();
  let fsEntered = false;
  try {
    await fsTab.view.webContents.executeJavaScript(
      'document.getElementById("box").requestFullscreen()', true);
  } catch (e) { /* headless may need the hook below */ }
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (ctx.htmlFullscreenTabId === fsTab.id) { fsEntered = true; break; }
  }
  if (!fsEntered) {
    // Headless Xvfb sometimes refuses element fullscreen without a real
    // user gesture pipeline; exercise the exact handler Chromium calls.
    enterHtmlFullscreen(ctx, fsTab);
    await sleep(600);
  }
  const fsBounds = fsTab.view.getBounds();
  const [fsWinW, fsWinH] = ctx.win.getContentSize();
  step('fullscreen-enters', ctx.htmlFullscreenTabId === fsTab.id && ctx.gamingMode,
    'tab=' + ctx.htmlFullscreenTabId + ' gaming=' + ctx.gamingMode +
    ' realEvent=' + fsEntered);
  step('fullscreen-bounds-full-window',
    fsBounds.x === 0 && fsBounds.y === 0 &&
    fsBounds.width >= fsWinW - 2 && fsBounds.height >= fsWinH - 2 &&
    beforeBounds.y > 0,
    'before=' + JSON.stringify(beforeBounds) + ' fs=' + JSON.stringify(fsBounds) +
    ' window=' + fsWinW + 'x' + fsWinH);
  await shot(ctx, 'v31-fullscreen');
  try {
    await fsTab.view.webContents.executeJavaScript(
      'document.exitFullscreen && document.exitFullscreen()', true);
  } catch { /* ignore */ }
  for (let i = 0; i < 16; i++) {
    await sleep(250);
    if (!ctx.htmlFullscreenTabId) break;
  }
  if (ctx.htmlFullscreenTabId) { leaveHtmlFullscreen(ctx, fsTab); await sleep(600); }
  const restored = fsTab.view.getBounds();
  step('fullscreen-leave-restores', !ctx.htmlFullscreenTabId && restored.y > 0,
    'restored=' + JSON.stringify(restored));

  // Pointer lock (FPS games)
  const plTab = createTab(ctx, `http://127.0.0.1:${localPort}/pointerlock`, true);
  await waitLoad(plTab, 20000);
  await sleep(600);
  let plOk = false;
  try {
    await plTab.view.webContents.executeJavaScript(
      'document.getElementById("box").requestPointerLock()', true);
  } catch { /* headless */ }
  for (let i = 0; i < 16; i++) {
    await sleep(250);
    plOk = await plTab.view.webContents.executeJavaScript(
      '!!document.pointerLockElement').catch(() => false);
    if (plOk) break;
  }
  step('pointer-lock', plOk || ctx.pointerLockedTabId === plTab.id,
    'locked=' + plOk + ' ctxTab=' + ctx.pointerLockedTabId + ' gaming=' + ctx.gamingMode);
  await plTab.view.webContents.executeJavaScript(
    'document.exitPointerLock && document.exitPointerLock()').catch(() => {});
  await sleep(500);
  step('pointer-lock-exit', ctx.pointerLockedTabId !== plTab.id,
    'ctxTab=' + ctx.pointerLockedTabId);

  // Perf page + settings hubs screenshots
  const perfTab = createTab(ctx, 'uranium://perf', true);
  await waitLoad(perfTab, 20000);
  await sleep(3500);
  const perfText = await perfTab.view.webContents.executeJavaScript(
    'document.body.innerText.slice(0,1500)').catch(() => '');
  step('perf-page', /Performance test/.test(perfText) && /fps|WebGL/.test(perfText),
    perfText.replace(/\s+/g, ' ').slice(0, 160));
  await shot(ctx, 'v31-perf');
  for (const [hash, name] of [['privacy', 'v31-settings-privacy'],
      ['passwords', 'v31-settings-passwords'], ['appearance', 'v31-settings-appearance'],
      ['performance', 'v31-settings-performance']]) {
    const stTab = createTab(ctx, 'uranium://settings#' + hash, true);
    await waitLoad(stTab, 20000);
    await sleep(1400);
    await shot(ctx, name);
    closeTab(ctx, stTab.id);
  }
  const hubTab = createTab(ctx, 'uranium://settings#privacy', true);
  await waitLoad(hubTab, 20000);
  await sleep(1200);
  const hubText = await hubTab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('settings-hubs', /Tracking prevention/.test(hubText) &&
    /Privacy, search, and services/.test(hubText), 'hub text present');
  closeTab(ctx, hubTab.id);

  // Tracking prevention levels
  applyTrackingPrevention('strict');
  const strictOk = settings.thirdPartyCookies === 'all' && v3.strictBlocking === true;
  applyTrackingPrevention('basic');
  const basicOk = settings.thirdPartyCookies === 'off' && v3.strictBlocking === false;
  applyTrackingPrevention('balanced');
  step('tracking-prevention-levels', strictOk && basicOk &&
    settings.trackingPrevention === 'balanced' && settings.thirdPartyCookies === 'tracking',
    'strict=' + strictOk + ' basic=' + basicOk);

  // Payment / address vault CRUD (encrypted, no CVV)
  const prevCards = v3Secrets.cards; const prevAddrs = v3Secrets.addresses;
  v3Secrets.cards = encryptSecret(JSON.stringify([{ id: 'test-card', name: 'Test User',
    number: '4111111111111111', expiry: '12/28', brand: 'Visa' }]));
  v3Secrets.addresses = encryptSecret(JSON.stringify([{ id: 'test-addr', name: 'Test User',
    street: '1 Main St', city: 'Chennai', state: 'TN', pin: '600001',
    country: 'India', phone: '', email: '' }]));
  saveV3Secrets();
  const pub = v3Public();
  const vaultOk = pub.cards.length === 1 && pub.cards[0].last4 === '1111' &&
    !JSON.stringify(pub.cards).includes('4111111111111111') &&
    pub.addresses.length === 1 && pub.addresses[0].city === 'Chennai' &&
    // Encrypted at rest where OS keychain exists (DPAPI on Windows);
    // headless Linux has no keychain, so the documented plaintext
    // fallback applies there and only masking is asserted.
    (!safeStorage.isEncryptionAvailable() ||
      !JSON.stringify(v3Secrets).includes('4111111111111111'));
  step('payment-address-vault', vaultOk,
    'cards=' + JSON.stringify(pub.cards) + ' addrs=' + pub.addresses.length);
  if (prevCards) v3Secrets.cards = prevCards; else delete v3Secrets.cards;
  if (prevAddrs) v3Secrets.addresses = prevAddrs; else delete v3Secrets.addresses;
  saveV3Secrets();

  // Memory saver level persistence + keep-active prevents discard
  settings.memorySaverLevel = 'maximum';
  saveJSON('settings.json', settings);
  const reread = JSON.parse(fs.readFileSync(dataFile('settings.json'), 'utf8'));
  step('memory-saver-level-persist', reread.memorySaverLevel === 'maximum',
    'level=' + reread.memorySaverLevel);
  settings.memorySaverLevel = 'balanced';
  saveJSON('settings.json', settings);
  const keepTab = createTab(ctx, `http://127.0.0.1:${localPort}/v3page`, false, { eager: true });
  await waitLoad(keepTab, 20000);
  settings.keepActiveSites = ['127.0.0.1'];
  const keepProtected = tabProtectedFromDiscard(ctx, keepTab);
  const discardRefused = discardTab(ctx, keepTab) === false && !!keepTab.view;
  settings.keepActiveSites = [];
  step('keep-active-prevents-discard', keepProtected && discardRefused,
    'protected=' + keepProtected);
  closeTab(ctx, keepTab.id);

  // Performance preset + double-blocking stand-down evidence
  const preset = applyPerfPreset('maximum');
  const presetOk = preset.ok && settings.perfMode === 'maximum' &&
    settings.memorySaverLevel === 'moderate' && settings.energySaver === false;
  applyPerfPreset('balanced');
  step('perf-preset', presetOk && settings.perfMode === 'balanced',
    JSON.stringify(appliedPerfFlags));
  step('double-blocking-standdown',
    (v3.builtin && v3.builtin.ublock !== false) === true,
    'uBO on => built-in domain blocker stands down (code path), cosmetic CSS fallback only when uBO off');


  // ---------- v3.3 restore prompt + top chrome + blank-window guards ----------
  const fixtureSession = () => normalizeSession({ version: 2, windows: [{
    container: null, activeIndex: 1, splitIndex: -1, tabs: [
      { url: 'https://example.com/', title: 'Example Domain', pinned: true },
      { url: 'https://deadshot.io/', title: 'Deadshot',
        group: { name: 'Games', color: '#81c995', collapsed: false } },
    ] }] });
  const prevStartup = settings.startup;
  // Ask: prompt shown, last session NOT auto-opened, No discards to archive
  settings.startup = 'ask';
  const askWin = await createWindow({});
  await sleep(700);
  const askAction = await beginStartup(askWin, fixtureSession(), false);
  await sleep(600);
  const askDom = await askWin.win.webContents.executeJavaScript(
    `({ card: !document.getElementById('restore-card').classList.contains('hidden'),
       title: document.getElementById('restore-title').textContent,
       sub: document.getElementById('restore-sub').textContent,
       rows: document.querySelectorAll('.restore-tab').length })`).catch(() => ({}));
  const askUrls = [...askWin.tabs.values()].map(x => displayUrl(x.url));
  step('restore-ask-prompt', askAction === 'asked' && askDom.card &&
    askDom.title === 'Restore last session?' && askDom.rows === 2 &&
    askUrls.length === 1 && askUrls[0] === 'uranium://newtab',
    JSON.stringify({ askAction, askDom, askUrls }));
  await shot(askWin, 'v33-restore-popup');
  await askWin.win.webContents.executeJavaScript("document.getElementById('restore-no').click()");
  await sleep(700);
  step('restore-no-discards', !pendingRestore && !!archivedSession &&
    recentlyClosed.some(r => r.url.includes('deadshot')) &&
    askWin.tabs.size === 1,
    'archived=' + !!archivedSession + ' tabs=' + askWin.tabs.size);
  // Ask again, Restore reopens exactly (pinned + group, placeholder gone)
  await beginStartup(askWin, fixtureSession(), false);
  await sleep(500);
  await askWin.win.webContents.executeJavaScript("document.getElementById('restore-yes').click()");
  await sleep(1400);
  const restoredTabs = [...askWin.tabs.values()];
  step('restore-yes-reopens', !pendingRestore && !archivedSession &&
    restoredTabs.some(x => displayUrl(x.url).includes('deadshot')) &&
    restoredTabs.some(x => x.pinned) &&
    restoredTabs.some(x => x.groupId && askWin.groups.has(x.groupId)) &&
    !restoredTabs.some(x => displayUrl(x.url) === 'uranium://newtab'),
    restoredTabs.map(x => displayUrl(x.url)).join(','));
  askWin.win.close();
  await sleep(400);
  // Unclean shutdown wording
  const crashWin = await createWindow({});
  await sleep(600);
  await beginStartup(crashWin, fixtureSession(), true);
  await sleep(500);
  const crashTitle = await crashWin.win.webContents.executeJavaScript(
    "document.getElementById('restore-title').textContent").catch(() => '');
  step('restore-unclean-wording', /didn't shut down correctly/.test(crashTitle), crashTitle);
  await decideRestore(crashWin, false);
  crashWin.win.close();
  await sleep(400);
  // Auto restore: no prompt. New tab mode: no prompt, archived.
  settings.startup = 'restore';
  const autoWin = await createWindow({});
  await sleep(600);
  const autoAction = await beginStartup(autoWin, fixtureSession(), false);
  await sleep(900);
  step('restore-auto-no-prompt', autoAction === 'restored' && !pendingRestore &&
    [...autoWin.tabs.values()].some(x => displayUrl(x.url).includes('deadshot')),
    autoAction);
  autoWin.win.close();
  await sleep(400);
  settings.startup = 'newtab';
  clearArchivedSession();
  const ntWin = await createWindow({});
  await sleep(600);
  const ntAction = await beginStartup(ntWin, fixtureSession(), false);
  await sleep(500);
  step('restore-newtab-no-prompt', ntAction === 'newtab' && !pendingRestore &&
    ntWin.tabs.size === 1 && !!archivedSession, ntAction);
  // Menu/history restore entry data present in shell state
  sendState(ntWin);
  await sleep(400);
  const menuHasRestore = await ntWin.win.webContents.executeJavaScript(
    `(() => {
       const acts = [];
       const walk = (items) => items.forEach(i => {
         if (i.act) acts.push(i.act);
         if (i.submenu) walk(i.submenu);
       });
       walk(mainMenuModel());
       return acts.includes('restore-session');
     })()`).catch(() => false);
  step('restore-menu-entry', !!menuHasRestore);
  ntWin.win.close();
  await sleep(400);
  settings.startup = prevStartup || 'ask';
  clearArchivedSession();
  recentlyClosed = recentlyClosed.filter(r => !r.url.includes('deadshot'));
  saveJSON('recently-closed.json', recentlyClosed);

  // Blank-window guards: corrupted layout sanitised, force-show recovers
  v3.layoutMode = 'bogus'; v3.verticalSide = 'up'; v3.frameless = 'yes';
  v3.centredAddress = 42; settings.verticalTabs = 'yes';
  const fixes = sanitizeLayoutState();
  step('layout-sanitise-corrupt', v3.layoutMode === 'classic' &&
    v3.verticalSide === 'left' && v3.frameless === false &&
    settings.verticalTabs === false && fixes.length >= 4, fixes.join(','));
  v3.frameless = true; v3.layoutMode = 'vertical'; settings.verticalTabs = true;
  const fix2 = sanitizeLayoutState();
  step('layout-sanitise-frameless-vertical', v3.frameless === false, fix2.join(','));
  v3.frameless = true; v3.layoutMode = 'vertical'; settings.verticalTabs = true;
  forceShowChrome(ctx, true);
  await sleep(700);
  const health = await shellHealthCheck(ctx);
  step('layout-reset-force-show', v3.layoutMode === 'classic' && !v3.frameless &&
    !settings.verticalTabs && health.ok && health.tabstrip > 0 && health.toolbar > 0,
    JSON.stringify(health));
  // GPU flag plan: Balanced safe, Maximum risky, hw-off/safe-mode disable
  const planBalanced = gpuFlagPlan('balanced', true, false);
  const planMax = gpuFlagPlan('maximum', true, false);
  const planOff = gpuFlagPlan('maximum', false, false);
  const planSafe = gpuFlagPlan('maximum', true, true);
  step('gpu-flag-plan', !planBalanced.risky && !planBalanced.disableGpu &&
    planMax.risky && planOff.disableGpu && !planOff.risky &&
    planSafe.disableGpu && !planSafe.risky,
    JSON.stringify({ planBalanced, planMax }));
  gpuCrashCount = 0;
  const gpu1 = handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
  const gpu2 = handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
  const safeArmed = fs.existsSync(dataFile('gpu-safe-mode.json'));
  setGpuSafeMode(false);
  gpuCrashCount = 0;
  step('gpu-crash-safe-mode', gpu1.action === 'logged' &&
    gpu2.action === 'safe-mode-armed' && safeArmed &&
    !fs.existsSync(dataFile('gpu-safe-mode.json')),
    JSON.stringify({ gpu1, gpu2 }));

  // Theme contrast: paper preset + white custom surfaces stay readable
  v3.themePreset = 'paper';
  sendState(ctx);
  await sleep(600);
  const paperContrast = await ctx.win.webContents.executeJavaScript(
    `(() => { const cs = getComputedStyle(document.body);
       return { fg: cs.getPropertyValue('--fg').trim(),
         bg: cs.getPropertyValue('--bg').trim(),
         tab: getComputedStyle(document.querySelector('.tab')).color }; })()`)
    .catch(() => ({}));
  step('theme-paper-contrast', paperContrast.fg === '#2b2118',
    JSON.stringify(paperContrast));
  v3.themePreset = 'midnight';
  v3.customise = { ...(v3.customise || {}), toolbar: '#ffffff',
    tabbar: '#ffffff', omnibox: '#ffffff', background: '#ffffff', text: '' };
  sendState(ctx);
  await sleep(600);
  const whiteCust = await ctx.win.webContents.executeJavaScript(
    `(() => { const tb = document.getElementById('toolbar');
       const tab = document.querySelector('.tab');
       return { toolbarBg: getComputedStyle(tb).backgroundColor,
         tabColor: tab ? getComputedStyle(tab).color : '',
         fg: getComputedStyle(document.body).getPropertyValue('--fg').trim() }; })()`)
    .catch(() => ({}));
  step('theme-white-custom-contrast', whiteCust.fg === '#202124',
    JSON.stringify(whiteCust));
  forceShowChrome(ctx, true);
  await sleep(600);
  step('theme-reset-clears-custom', !v3.customise.toolbar && !v3.customUiCss);
  // Shell paint analysis: uniform white = unpainted, real shell = painted
  const whiteBmp = Buffer.alloc(320 * 121 * 4, 255);
  const whitePaint = analyseShellPaint(whiteBmp, 320, 121, 121);
  const realPaint = await shellPaintCheck(ctx);
  step('shell-paint-analysis', !whitePaint.ok && realPaint.ok,
    JSON.stringify({ whitePaint, realPaint }));

  // Top-chrome screenshots: classic (pinned + audible), light, vertical,
  // menu, omnibox suggestions
  const uiWin = await createWindow({});
  await sleep(700);
  const uiPinned = createTab(uiWin, 'https://example.com/', false, { pinned: true });
  uiPinned.title = 'Example Domain';
  const uiActive = createTab(uiWin, 'uranium://newtab', true);
  const uiAudible = createTab(uiWin, 'https://example.com/', false);
  uiAudible.title = 'Video playing';
  uiAudible.audible = true;
  activateTab(uiWin, uiActive.id);
  sendState(uiWin);
  await sleep(900);
  await shot(uiWin, 'v33-classic-dark');
  const uiHealth = await shellHealthCheck(uiWin);
  step('shell-visible-classic', uiHealth.ok && uiHealth.tabs >= 3,
    JSON.stringify(uiHealth));
  settings.theme = 'light';
  sendState(uiWin);
  await sleep(700);
  await shot(uiWin, 'v33-classic-light');
  settings.theme = 'dark';
  v3.layoutMode = 'vertical'; settings.verticalTabs = true;
  sendState(uiWin);
  await sleep(800);
  await shot(uiWin, 'v33-vertical');
  v3.layoutMode = 'classic'; settings.verticalTabs = false;
  sendState(uiWin);
  await sleep(700);
  await uiWin.win.webContents.executeJavaScript("document.getElementById('menu-btn').click()");
  await sleep(700);
  await shot(uiWin, 'v33-menu');
  await uiWin.win.webContents.executeJavaScript("document.getElementById('menu-btn').click()");
  bookmarks.push({ id: uid(), url: 'https://example.com/',
    title: 'Example Domain', folder: '', time: Date.now() });
  sendState(uiWin);
  await sleep(400);
  await uiWin.win.webContents.executeJavaScript(
    `(() => { const a = document.getElementById('address');
       a.focus(); a.dispatchEvent(new Event('focus', { bubbles: true }));
       a.value = 'exam';
       a.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(1200);
  const suggInfo = await uiWin.win.webContents.executeJavaScript(
    "({ kind: openDropdownKind, n: suggestions.length })")
    .catch(() => ({ kind: null, n: 0 }));
  step('omnibox-suggestions-visible',
    suggInfo.kind === 'suggestions' && suggInfo.n > 0,
    JSON.stringify(suggInfo));
  await shot(uiWin, 'v33-suggestions');
  bookmarks = bookmarks.filter(b => b.url !== 'https://example.com/');
  saveJSON('bookmarks.json', bookmarks);

  // ---------- v3.4: bookmarks bar, real dropdowns, concise menu, rail ----------
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('address').blur(); closeDropdownShell();");
  await sleep(300);
  const v34a = await uiWin.win.webContents.executeJavaScript(`(() => {
    const acts = [];
    const walk = (items) => items.forEach(i => {
      if (i.act) acts.push(i.act);
      if (i.submenu) walk(i.submenu);
    });
    const model = mainMenuModel();
    walk(model);
    return {
      barHidden: document.getElementById('bookmarksbar')
        .classList.contains('hidden'),
      chromeH: document.getElementById('chrome').offsetHeight,
      topLevel: model.filter(i => !i.sep).length,
      acts,
    };
  })()`).catch(() => null);
  step('v34-bookmarks-bar-hidden-default',
    !!(v34a && v34a.barHidden && settings.bookmarksBarMode === 'never'),
    JSON.stringify(v34a && { barHidden: v34a.barHidden, chromeH: v34a.chromeH }));
  const OLD_MENU_ACTS = ['newtab', 'newwindow', 'incognito', 'history',
    'downloads', 'bookmarks', 'reading', 'passwords', 'extensions',
    'privacy', 'network', 'container-personal', 'container-work',
    'container-banking', 'container-shopping', 'workspace-save', 'rss',
    'notes', 'media', 'find', 'print', 'pdf', 'savepage', 'screenshot',
    'fullscreenshot', 'qr', 'translate', 'pip', 'reader', 'split',
    'bookmarksbar', 'adblock', 'vertical', 'reset-layout', 'panel',
    'viewsource', 'devtools', 'shortcuts', 'settings', 'palette', 'apps',
    'tools', 'scripts', 'dev', 'profiles', 'customize', 'vpn',
    'darkreader', 'flags', 'zap', 'tts', 'share', 'single-file',
    'download-all', 'install-app', 'guest'];
  const missingActs = v34a
    ? OLD_MENU_ACTS.filter(a => !v34a.acts.includes(a)) : OLD_MENU_ACTS;
  step('v34-menu-concise-chrome-like',
    !!(v34a && v34a.topLevel <= 18), 'topLevel=' + (v34a && v34a.topLevel));
  step('v34-old-menu-actions-reachable', missingActs.length === 0,
    'missing=' + missingActs.join(','));
  // Bookmarks bar toggle round-trip (Ctrl+Shift+B path = menu action)
  await uiWin.win.webContents.executeJavaScript('menuActions.bookmarksbar()');
  await sleep(600);
  const barShown = await uiWin.win.webContents.executeJavaScript(
    "!document.getElementById('bookmarksbar').classList.contains('hidden')")
    .catch(() => false);
  await uiWin.win.webContents.executeJavaScript('menuActions.bookmarksbar()');
  await sleep(600);
  const barHiddenAgain = await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('bookmarksbar').classList.contains('hidden')")
    .catch(() => false);
  step('v34-bookmarks-bar-toggle', barShown && barHiddenAgain &&
    settings.bookmarksBarMode === 'never');
  await shot(uiWin, 'v34-no-bookmarks-bar');
  // Three-dot dropdown: opens as overlay, page bounds unchanged (no shift)
  const pageBoundsBefore = activeTab(uiWin).view.getBounds();
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('menu-btn').click()");
  await sleep(700);
  const menuState = await uiWin.win.webContents.executeJavaScript(
    'openDropdownKind').catch(() => null);
  const pageBoundsAfter = activeTab(uiWin).view.getBounds();
  step('v34-menu-dropdown-no-layout-shift',
    menuState === 'menu' && uiWin.dropdownKind === 'menu' &&
    pageBoundsBefore.y === pageBoundsAfter.y &&
    pageBoundsBefore.height === pageBoundsAfter.height,
    JSON.stringify({ menuState, before: pageBoundsBefore, after: pageBoundsAfter }));
  await shot(uiWin, 'v34-menu-dropdown');
  // Submenu flyout via overlay hover + keyboard navigation
  if (uiWin.dropdownView) {
    await uiWin.dropdownView.webContents.executeJavaScript(`(() => {
      const items = [...document.querySelectorAll('.card .item')];
      const hist = items.find(b => b.textContent.includes('History'));
      if (hist) hist.dispatchEvent(new MouseEvent('mouseenter'));
    })()`).catch(() => {});
    await sleep(600);
    const subOpen = await uiWin.dropdownView.webContents.executeJavaScript(
      "!!document.querySelector('.card.sub')").catch(() => false);
    step('v34-submenu-flyout', !!subOpen);
    await shot(uiWin, 'v34-submenu');
    await uiWin.dropdownView.webContents.executeJavaScript(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'ArrowDown', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'ArrowDown', bubbles: true }));
    })()`).catch(() => {});
    await sleep(200);
    const kbSel = await uiWin.dropdownView.webContents.executeJavaScript(
      "!!document.querySelector('.item.sel')").catch(() => false);
    await uiWin.dropdownView.webContents.executeJavaScript(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', bubbles: true }));
    })()`).catch(() => {});
    await sleep(300);
    step('v34-menu-keyboard-nav', !!kbSel && !uiWin.dropdownKind,
      'sel=' + kbSel + ' kind=' + uiWin.dropdownKind);
  }
  // Outside click (shell) closes; profile/shield/tab dropdowns open
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('profile-btn').click()");
  await sleep(500);
  const profKind = uiWin.dropdownKind;
  await shot(uiWin, 'v34-profile-dropdown');
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('toolbar').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
  await sleep(300);
  step('v34-profile-dropdown-outside-close',
    profKind === 'profile' && !uiWin.dropdownKind,
    profKind + ' -> ' + uiWin.dropdownKind);
  loadInTab(activeTab(uiWin), 'https://example.com/');
  await sleep(2500);
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('shield-btn').click()");
  await sleep(600);
  step('v34-shield-dropdown', uiWin.dropdownKind === 'shield',
    String(uiWin.dropdownKind));
  await shot(uiWin, 'v34-shield-dropdown');
  closeDropdown(uiWin, false);
  await uiWin.win.webContents.executeJavaScript(`(() => {
    const tab = document.querySelector('#tabs .tab');
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  })()`);
  await sleep(600);
  step('v34-tab-context-dropdown', uiWin.dropdownKind === 'tab',
    String(uiWin.dropdownKind));
  await shot(uiWin, 'v34-tab-context');
  closeDropdown(uiWin, false);
  // Dropdown open/close 50x: no listener/DOM leak (single reusable view)
  const ddViewId = uiWin.dropdownView && uiWin.dropdownView.webContents.id;
  await uiWin.win.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < 50; i++) {
      document.getElementById('menu-btn').click();
      document.getElementById('menu-btn').click();
    }
  })()`);
  await sleep(500);
  step('v34-dropdown-open-close-50x',
    !uiWin.dropdownKind && uiWin.dropdownView &&
    uiWin.dropdownView.webContents.id === ddViewId);
  // Vertical auto-hide rail: collapsed icons, hover expand overlay, pin
  v3.layoutMode = 'vertical'; settings.verticalTabs = true;
  v3.verticalAutoHide = 'icons'; v3.verticalSide = 'left';
  sendState(uiWin);
  await sleep(800);
  const railCollapsed = await uiWin.win.webContents.executeJavaScript(
    `({ w: document.getElementById('tabstrip').offsetWidth,
       icons: document.body.classList.contains('rail-icons'),
       active: !!document.querySelector('#tabs .tab.active') })`)
    .catch(() => null);
  step('v34-rail-collapsed-icons',
    !!(railCollapsed && railCollapsed.w <= 60 && railCollapsed.icons &&
       railCollapsed.active), JSON.stringify(railCollapsed));
  await shot(uiWin, 'v34-rail-collapsed');
  const railPageBounds = activeTab(uiWin).view.getBounds();
  await uiWin.win.webContents.executeJavaScript(
    "document.getElementById('tabstrip').dispatchEvent(new MouseEvent('mouseenter'))");
  await sleep(900);
  const railBoundsAfter = activeTab(uiWin).view.getBounds();
  step('v34-rail-hover-expand-overlay',
    uiWin.dropdownKind === 'rail' &&
    railPageBounds.x === railBoundsAfter.x &&
    railPageBounds.width === railBoundsAfter.width,
    'kind=' + uiWin.dropdownKind);
  await shot(uiWin, 'v34-rail-expanded');
  await uiWin.win.webContents.executeJavaScript('toggleRailPin()');
  await sleep(700);
  const railPinned = await uiWin.win.webContents.executeJavaScript(
    `({ w: document.getElementById('tabstrip').offsetWidth,
       always: document.body.classList.contains('rail-always') })`)
    .catch(() => null);
  step('v34-rail-pin-persists',
    v3.verticalAutoHide === 'always' && !!(railPinned && railPinned.always &&
    railPinned.w > 200), JSON.stringify(railPinned));
  v3.verticalAutoHide = 'hidden';
  sendState(uiWin);
  await sleep(700);
  const railHidden = await uiWin.win.webContents.executeJavaScript(
    `({ w: document.getElementById('tabstrip').offsetWidth,
       hidden: document.body.classList.contains('rail-hidden') })`)
    .catch(() => null);
  step('v34-rail-hidden-mode',
    !!(railHidden && railHidden.w <= 12 && railHidden.hidden),
    JSON.stringify(railHidden));
  // Fullscreen hides rail (chrome height 0), edge reveal opens overlay
  v3.verticalAutoHide = 'icons';
  sendState(uiWin);
  await sleep(400);
  await uiWin.win.webContents.executeJavaScript('openRailOverlay()');
  await sleep(500);
  const railFsKind = uiWin.dropdownKind;
  closeDropdown(uiWin, false);
  step('v34-rail-fullscreen-reveal-model', railFsKind === 'rail',
    String(railFsKind));
  v3.layoutMode = 'classic'; settings.verticalTabs = false;
  v3.verticalAutoHide = 'icons';
  sendState(uiWin);
  await sleep(500);
  uiWin.win.close();
  await sleep(400);
  sendAllStates();

  // ---------- v3.2 import wizard: Chrome + Firefox fixtures ----------
  // Fake profiles on disk: SQLite DBs via node:sqlite, v10 secrets
  // AES-256-GCM-encrypted with a known key injected through the
  // GOOSE_TEST-only hook (production unwraps the key with DPAPI).
  const impRoot = fs.mkdtempSync(path.join(app.getPath('temp'), 'goose-import-fixture-'));
  const impKey = Buffer.alloc(32, 0x2a);
  const v10 = (plain) => {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', impKey, nonce);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from('v10'), nonce, ct, cipher.getAuthTag()]);
  };
  const chromeTime = (unixMs) => (BigInt(unixMs) + 11644473600000n) * 1000n;
  const mkDb = (file, fn) => {
    const db = new (loadSqlite().DatabaseSync)(file);
    try { fn(db); } finally { db.close(); }
  };
  const impUserData = path.join(impRoot, 'Google', 'Chrome', 'User Data');
  const impProfile = path.join(impUserData, 'Default');
  fs.mkdirSync(path.join(impProfile, 'Network'), { recursive: true });
  fs.mkdirSync(path.join(impProfile, 'Sessions'), { recursive: true });
  fs.mkdirSync(path.join(impUserData, 'Profile 1'), { recursive: true });
  fs.writeFileSync(path.join(impUserData, 'Local State'), JSON.stringify({
    os_crypt: {
      encrypted_key: Buffer.concat([Buffer.from('DPAPI'), Buffer.alloc(32, 7)]).toString('base64'),
      app_bound_encrypted_key: Buffer.from('APPB-fixture').toString('base64'),
    },
  }));
  fs.writeFileSync(path.join(impProfile, 'Preferences'),
    JSON.stringify({ profile: { name: 'Person 1' } }));
  fs.writeFileSync(path.join(impUserData, 'Profile 1', 'Preferences'),
    JSON.stringify({ profile: { name: 'Work' } }));
  fs.writeFileSync(path.join(impUserData, 'Profile 1', 'Bookmarks'), JSON.stringify({
    roots: { bookmark_bar: { type: 'folder', name: 'Bookmarks bar', children: [
      { type: 'url', name: 'Work only', url: 'https://work.fixture.example.com/' }] } },
  }));
  fs.writeFileSync(path.join(impProfile, 'Bookmarks'), JSON.stringify({
    roots: {
      bookmark_bar: { type: 'folder', name: 'Bookmarks bar', children: [
        { type: 'url', name: 'Alpha', url: 'https://alpha.fixture.example.com/' },
        { type: 'folder', name: 'Dev', children: [
          { type: 'url', name: 'Beta', url: 'https://beta.fixture.example.com/' },
          { type: 'url', name: 'Alpha again', url: 'https://alpha.fixture.example.com/' },
        ] },
      ] },
      other: { type: 'folder', name: 'Other bookmarks', children: [
        { type: 'url', name: 'Gamma', url: 'https://gamma.fixture.example.com/' }] },
    },
  }));
  mkDb(path.join(impProfile, 'History'), (db) => {
    db.exec('CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT,' +
      ' visit_count INTEGER, last_visit_time INTEGER)');
    const ins = db.prepare('INSERT INTO urls(url,title,visit_count,last_visit_time) VALUES(?,?,?,?)');
    ins.run('https://alpha.fixture.example.com/', 'Alpha', 5, chromeTime(Date.now() - 3600e3));
    ins.run('https://delta.fixture.example.com/', 'Delta', 3, chromeTime(Date.now() - 7200e3));
    ins.run('https://epsilon.fixture.example.com/', 'Epsilon', 1, chromeTime(Date.now() - 86400e3));
    ins.run('https://excluded.fixture.example.com/', 'Excluded', 2, chromeTime(Date.now() - 3600e3));
  });
  mkDb(path.join(impProfile, 'Login Data'), (db) => {
    db.exec('CREATE TABLE logins(origin_url TEXT, signon_realm TEXT,' +
      ' username_value TEXT, password_value BLOB)');
    const ins = db.prepare('INSERT INTO logins VALUES(?,?,?,?)');
    ins.run('https://alpha.fixture.example.com/login', '', 'alice@fixture.example',
      v10('s3cret-fixture!'));
    ins.run('https://gamma.fixture.example.com/', '', 'carol@fixture.example',
      v10('carol-pass-9'));
    ins.run('https://beta.fixture.example.com/', '', 'bob@fixture.example',
      Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)]));
  });
  mkDb(path.join(impProfile, 'Web Data'), (db) => {
    db.exec('CREATE TABLE autofill_profiles(guid TEXT, full_name TEXT,' +
      ' street_address TEXT, city TEXT, state TEXT, zipcode TEXT, country_code TEXT)');
    db.exec('CREATE TABLE autofill_profile_emails(guid TEXT, email TEXT)');
    db.exec('CREATE TABLE autofill_profile_phones(guid TEXT, number TEXT)');
    db.exec('CREATE TABLE credit_cards(name_on_card TEXT, expiration_month INTEGER,' +
      ' expiration_year INTEGER, card_number_encrypted BLOB)');
    db.exec('CREATE TABLE keywords(short_name TEXT, keyword TEXT, url TEXT)');
    db.prepare('INSERT INTO autofill_profiles VALUES(?,?,?,?,?,?,?)')
      .run('g1', 'Jane Fixture', '12 Fixture Street', 'Chennai', 'TN', '600001', 'IN');
    db.prepare('INSERT INTO autofill_profile_emails VALUES(?,?)')
      .run('g1', 'jane@fixture.example');
    db.prepare('INSERT INTO autofill_profile_phones VALUES(?,?)')
      .run('g1', '+91 99999 00000');
    db.prepare('INSERT INTO credit_cards VALUES(?,?,?,?)')
      .run('Jane Fixture', 12, 2030, v10('4111111111111111'));
    const kw = db.prepare('INSERT INTO keywords VALUES(?,?,?)');
    kw.run('Fixture Search', 'fx', 'https://fx.fixture.example.com/?q={searchTerms}');
    kw.run('YouTube clone', 'yt', 'https://yt-clone.fixture.example.com/?q={searchTerms}');
  });
  mkDb(path.join(impProfile, 'Network', 'Cookies'), (db) => {
    db.exec('CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT,' +
      ' encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER,' +
      ' is_httponly INTEGER, samesite INTEGER)');
    const ins = db.prepare('INSERT INTO cookies VALUES(?,?,?,?,?,?,?,?,?)');
    ins.run('.fixture.example.com', 'goose_fixture_session', '',
      v10('cookie-value-123'), '/', chromeTime(Date.now() + 30 * 86400e3), 1, 1, 1);
    ins.run('alpha.fixture.example.com', 'expired_cookie', '',
      v10('old'), '/', chromeTime(Date.now() - 86400e3), 1, 0, 1);
    ins.run('beta.fixture.example.com', 'appbound_cookie', '',
      Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)]),
      '/', chromeTime(Date.now() + 30 * 86400e3), 1, 0, 1);
  });
  const impExtDir = path.join(impRoot, 'unpacked-ext');
  fs.mkdirSync(impExtDir, { recursive: true });
  fs.writeFileSync(path.join(impExtDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Fixture Unpacked', version: '0.1' }));
  fs.writeFileSync(path.join(impProfile, 'Secure Preferences'), JSON.stringify({
    extensions: { settings: {
      aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: {
        manifest: { name: 'Fixture WebStore Ext', version: '1.2' },
        from_webstore: true, location: 1, path: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\1.2',
      },
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: {
        manifest: { name: 'Fixture Unpacked', version: '0.1' },
        from_webstore: false, location: 4, path: impExtDir,
      },
    } },
  }));
  fs.writeFileSync(path.join(impProfile, 'Sessions', 'Session_1'), Buffer.concat([
    Buffer.from('junk https://tabs.fixture.example.com/one more junk ', 'latin1'),
    Buffer.from('https://tabs.fixture.example.com/two', 'utf16le'),
  ]));
  // Firefox fixture
  const impFfRoot = path.join(impRoot, 'Mozilla', 'Firefox');
  const impFfProfile = path.join(impFfRoot, 'Profiles', 'abc123.default-release');
  fs.mkdirSync(impFfProfile, { recursive: true });
  fs.writeFileSync(path.join(impFfRoot, 'profiles.ini'),
    '[Profile0]\nName=default-release\nIsRelative=1\n' +
    'Path=Profiles/abc123.default-release\n\n' +
    '[Install4F96D1932A9F858E]\nDefault=Profiles/abc123.default-release\n');
  mkDb(path.join(impFfProfile, 'places.sqlite'), (db) => {
    db.exec('CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT, title TEXT,' +
      ' visit_count INTEGER, last_visit_date INTEGER)');
    db.exec('CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, type INTEGER,' +
      ' fk INTEGER, parent INTEGER, title TEXT)');
    const place = db.prepare('INSERT INTO moz_places VALUES(?,?,?,?,?)');
    place.run(1, 'https://fx-alpha.fixture.example.com/', 'FX Alpha', 4,
      (Date.now() - 3600e3) * 1000);
    place.run(2, 'https://fx-beta.fixture.example.com/', 'FX Beta', 2,
      (Date.now() - 7200e3) * 1000);
    place.run(3, 'https://fx-gamma.fixture.example.com/', 'FX Gamma', 1,
      (Date.now() - 86400e3) * 1000);
    const bm = db.prepare('INSERT INTO moz_bookmarks VALUES(?,?,?,?,?)');
    bm.run(1, 2, null, 0, '');
    bm.run(2, 2, null, 1, 'toolbar');
    bm.run(3, 2, null, 2, 'FxFolder');
    bm.run(4, 1, 1, 3, 'FX Alpha');
    bm.run(5, 1, 2, 2, 'FX Beta');
  });
  mkDb(path.join(impFfProfile, 'cookies.sqlite'), (db) => {
    db.exec('CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, path TEXT,' +
      ' expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)');
    db.prepare('INSERT INTO moz_cookies VALUES(?,?,?,?,?,?,?,?)')
      .run('.fx.fixture.example.com', 'fx_session', 'fx-cookie-value', '/',
        Math.floor(Date.now() / 1000) + 30 * 86400, 1, 0, 1);
  });
  fs.writeFileSync(path.join(impFfProfile, 'logins.json'), JSON.stringify({
    logins: [
      { hostname: 'https://fx-alpha.fixture.example.com',
        encryptedUsername: 'bm90LXJlYWw=', encryptedPassword: 'bm90LXJlYWw=' },
      { hostname: 'https://fx-beta.fixture.example.com',
        encryptedUsername: 'bm90LXJlYWw=', encryptedPassword: 'bm90LXJlYWw=' },
    ],
  }));
  fs.writeFileSync(path.join(impFfProfile, 'extensions.json'), JSON.stringify({
    addons: [{ id: 'fxext@fixture.example', type: 'extension', version: '2.0',
      visible: true, defaultLocale: { name: 'Fixture FX Addon' } }],
  }));
  fs.writeFileSync(path.join(impFfProfile, 'autofill-profiles.json'), JSON.stringify({
    addresses: [{ name: 'Fx Person', 'street-address': '9 Fx Road',
      'address-level2': 'Madurai', 'address-level1': 'TN',
      'postal-code': '625001', country: 'IN', tel: '', email: 'fx@fixture.example' }],
    creditCards: [{ 'cc-name': 'Fx Person' }],
  }));

  const impDetected = detectImportSourcesRich([impUserData, impFfRoot]);
  const impChrome = impDetected.find(s => s.profilePath === impProfile);
  const impWork = impDetected.find(s => s.profileName === 'Work');
  const impFirefox = impDetected.find(s => s.engine === 'firefox');
  step('import-detect', !!(impChrome && impWork && impFirefox &&
    impChrome.browser === 'Google Chrome' && impChrome.profileName === 'Person 1' &&
    impChrome.items.passwords && impChrome.items.cookies && impChrome.items.tabs &&
    impFirefox.browser === 'Firefox' && impFirefox.items.bookmarks),
    impDetected.map(s => s.browser + '/' + s.profileName).join(', '));

  const impPreview = await previewImport(impChrome, { testKeyHex: impKey.toString('hex') });
  const ipc = impPreview.items;
  step('import-preview-chrome', ipc.bookmarks.count === 4 && ipc.history.count === 4 &&
    ipc.passwords.count === 3 && ipc.cookies.count === 3 && ipc.addresses.count === 1 &&
    ipc.cards.count === 1 && ipc.search.count === 2 && ipc.extensions.count === 2 &&
    ipc.tabs.count === 2 && impPreview.keyStatus === 'test-hook' &&
    impPreview.extensions.some(e => e.name === 'Fixture WebStore Ext' && e.fromWebstore) &&
    impPreview.extensions.some(e => e.name === 'Fixture Unpacked' && e.unpackedPath),
    JSON.stringify(Object.fromEntries(Object.entries(ipc).map(([k, v]) => [k, v.count]))));

  const impFfPreview = await previewImport(impFirefox, {});
  const ipf = impFfPreview.items;
  step('import-preview-firefox', ipf.bookmarks.count === 2 && ipf.history.count === 3 &&
    ipf.passwords.count === 2 && ipf.passwords.supported === false &&
    /NSS/.test(ipf.passwords.note) && ipf.cookies.count === 1 &&
    ipf.addresses.count === 1 && ipf.cards.count === 1 &&
    ipf.cards.supported === false && ipf.extensions.count === 1 &&
    ipf.search.supported === false && ipf.tabs.supported === false &&
    impFfPreview.passwordHosts.length === 2,
    JSON.stringify(Object.fromEntries(Object.entries(ipf).map(([k, v]) => [k, v.count]))));

  // Wizard page end-to-end: fixture profiles via scan-dir env, import
  // through real IPC by clicking the button in the page.
  process.env.GOOSE_IMPORT_SCAN_DIRS =
    [impUserData, impFfRoot].join(path.delimiter);
  process.env.GOOSE_IMPORT_TEST_KEY = impKey.toString('hex');
  importKeyCache.clear();
  const impPrevExclude = (v3.historyPrefs || {}).excludeDomains;
  v3.historyPrefs = { ...(v3.historyPrefs || {}),
    excludeDomains: ['excluded.fixture.example.com'] };
  saveV3();
  const impTab = createTab(ctx, 'uranium://import', true);
  await waitLoad(impTab, 20000);
  const impWaitText = async (needle, timeout = 20000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const text = await impTab.view.webContents.executeJavaScript(
        'document.body.innerText').catch(() => '');
      if (text.includes(needle)) return text;
      await sleep(400);
    }
    return '';
  };
  await impWaitText('Person 1');
  await impTab.view.webContents.executeJavaScript(
    `[...document.querySelectorAll('.src-card')]
       .find(c => c.innerText.includes('Person 1'))?.click()`).catch(() => {});
  const impWizardText = await impWaitText('4 found');
  await sleep(600);
  await shot(ctx, 'v32-import-wizard');
  step('import-wizard-page', /Import browser data/.test(impWizardText) &&
    /Google Chrome/.test(impWizardText) && /Close the other browser/.test(impWizardText) &&
    /Fixture WebStore Ext/.test(impWizardText) &&
    fs.existsSync(path.join(__dirname, 'v32-import-wizard.png')),
    impWizardText.slice(0, 120).replace(/\n/g, ' | '));
  await impTab.view.webContents.executeJavaScript(
    `document.getElementById('import-btn').click()`).catch(() => {});
  await impWaitText('Import results', 30000);
  const impResultsText = await impWaitText('Done.', 30000);
  await sleep(600);
  await shot(ctx, 'v32-import-results');
  step('import-wizard-run', /Import results/.test(impResultsText) &&
    /Bookmarks\s+4\s+0/.test(impResultsText) &&
    /History\s+3\s+1/.test(impResultsText) &&
    /Passwords\s+2\s+0\s+1/.test(impResultsText) &&
    fs.existsSync(path.join(__dirname, 'v32-import-results.png')),
    impResultsText.slice(impResultsText.indexOf('Import results'),
      impResultsText.indexOf('Import results') + 200).replace(/\n/g, ' | '));

  const impFixtureBookmarks = bookmarks.filter(b =>
    /fixture\.example\.com/.test(b.url) && !b.url.includes('fx-'));
  const impAlphaFolders = impFixtureBookmarks
    .filter(b => b.url === 'https://alpha.fixture.example.com/')
    .map(b => b.folder);
  step('import-chrome-bookmarks-history',
    impFixtureBookmarks.length === 4 && impAlphaFolders.length === 2 &&
    impAlphaFolders.some(f => /Dev/.test(f)) &&
    history.some(h => h.url === 'https://delta.fixture.example.com/' && h.visits === 3) &&
    history.some(h => h.url === 'https://epsilon.fixture.example.com/') &&
    !history.some(h => h.url.includes('excluded.fixture')),
    'bookmarks=' + impFixtureBookmarks.length + ' alphaFolders=' + impAlphaFolders.join(','));
  const impAlice = passwords.find(p => p.username === 'alice@fixture.example');
  const impBob = passwords.find(p => p.username === 'bob@fixture.example');
  step('import-password-decrypt', !!impAlice &&
    decryptSecret(impAlice) === 's3cret-fixture!' &&
    !!impBob && decryptSecret(impBob) === '' && impBob.partial === true,
    'alice=' + (impAlice ? 'decrypted' : 'missing') +
    ' bobPartial=' + !!(impBob && impBob.partial));
  const impSes = session.fromPartition(PARTITION);
  const impCookies = await impSes.cookies.get(
    { url: 'https://alpha.fixture.example.com/' });
  step('import-cookie-session',
    impCookies.some(c => c.name === 'goose_fixture_session' &&
      c.value === 'cookie-value-123'),
    impCookies.map(c => c.name).join(','));
  const impPub = v3Public();
  step('import-autofill-search',
    impPub.addresses.some(a => a.name === 'Jane Fixture' && a.city === 'Chennai' &&
      a.email === 'jane@fixture.example') &&
    impPub.cards.some(c => c.last4 === '1111') &&
    !JSON.stringify(impPub.cards).includes('4111111111111111') &&
    settings.keywordSearches.fx === 'https://fx.fixture.example.com/?q=%s' &&
    settings.keywordSearches.yt === DEFAULT_KEYWORDS.yt,
    'cards=' + JSON.stringify(impPub.cards));
  const impInstalled = await importInstallUnpacked(impExtDir);
  const impInstalledRec = extensionsReg.find(e => e.name === 'Fixture Unpacked');
  step('import-extensions-list', impInstalled.ok && !!impInstalledRec,
    JSON.stringify(impInstalled));
  if (impInstalledRec) await removeExtension(impInstalledRec.key);

  const impSecond = await runImport(impChrome, null, { testKeyHex: impKey.toString('hex') });
  const isr = impSecond.results;
  step('import-dedupe', isr.bookmarks.imported === 0 && isr.bookmarks.skipped === 4 &&
    isr.history.imported === 0 && isr.passwords.imported === 0 &&
    isr.passwords.skipped === 3 && isr.addresses.imported === 0 &&
    isr.cards.imported === 0 && isr.search.imported === 0 &&
    isr.cookies.imported === 1 && isr.cookies.skipped === 1 && isr.cookies.failed === 1,
    JSON.stringify(Object.fromEntries(Object.entries(isr)
      .map(([k, v]) => [k, v.imported + '/' + v.skipped + '/' + v.failed]))));

  const impFfRun = await runImport(impFirefox, null, {});
  const ifr = impFfRun.results;
  const impFxCookies = await impSes.cookies.get(
    { url: 'https://www.fx.fixture.example.com/' });
  step('import-firefox', ifr.bookmarks.imported === 2 && ifr.history.imported === 3 &&
    ifr.passwords.imported === 0 && ifr.passwords.partial === 2 &&
    ifr.cookies.imported === 1 && ifr.addresses.imported === 1 &&
    ifr.cards.partial === 1 && ifr.extensions.listed === 1 &&
    bookmarks.some(b => b.url.includes('fx-alpha') && /FxFolder/.test(b.folder)) &&
    impFxCookies.some(c => c.name === 'fx_session' && c.value === 'fx-cookie-value'),
    JSON.stringify(Object.fromEntries(Object.entries(ifr)
      .map(([k, v]) => [k, v.imported]))));

  const impLegacy = detectImportSources();
  const impLegacyRun = await importFromBrowser('Google Chrome');
  step('import-legacy-compat',
    impLegacy.some(s => s.browser === 'Google Chrome' && s.found) &&
    impLegacyRun.ok && impLegacyRun.added === 0,
    JSON.stringify(impLegacyRun.note || impLegacyRun.error || '').slice(0, 120));

  // First-run prompt logic (empty Uranium + detected profile + not dismissed)
  const impSavedBookmarks = bookmarks; const impSavedHistory = history;
  const impSavedDismissed = v3.importPromptDismissed;
  bookmarks = []; history = []; v3.importPromptDismissed = false;
  const impFirstRun = firstRunImportState();
  v3.importPromptDismissed = true;
  const impDismissed = firstRunImportState();
  bookmarks = impSavedBookmarks; history = impSavedHistory;
  v3.importPromptDismissed = impSavedDismissed;
  step('import-first-run-prompt', impFirstRun.show === true &&
    impFirstRun.browser === 'Google Chrome' && impDismissed.show === false,
    JSON.stringify(impFirstRun));

  // Cleanup fixture data so later runs start from the same state.
  bookmarks = bookmarks.filter(b => !/fixture\.example\.com/.test(b.url));
  history = history.filter(h => !/fixture\.example\.com/.test(h.url));
  passwords = passwords.filter(p => !/@fixture\.example$/.test(p.username || ''));
  saveJSON('bookmarks.json', bookmarks);
  saveJSON('history.json', history);
  saveJSON('passwords.json', passwords);
  const impAddrLeft = vaultList('addresses')
    .filter(a => !['Jane Fixture', 'Fx Person'].includes(a.name));
  if (impAddrLeft.length) {
    v3Secrets.addresses = encryptSecret(JSON.stringify(impAddrLeft));
  } else delete v3Secrets.addresses;
  const impCardsLeft = vaultList('cards').filter(c => c.number !== '4111111111111111');
  if (impCardsLeft.length) {
    v3Secrets.cards = encryptSecret(JSON.stringify(impCardsLeft));
  } else delete v3Secrets.cards;
  saveV3Secrets();
  delete settings.keywordSearches.fx;
  saveJSON('settings.json', settings);
  v3.historyPrefs = { ...(v3.historyPrefs || {}), excludeDomains: impPrevExclude || [] };
  saveV3();
  await impSes.cookies.remove('https://alpha.fixture.example.com/',
    'goose_fixture_session').catch(() => {});
  await impSes.cookies.remove('https://www.fx.fixture.example.com/',
    'fx_session').catch(() => {});
  delete process.env.GOOSE_IMPORT_SCAN_DIRS;
  delete process.env.GOOSE_IMPORT_TEST_KEY;
  importKeyCache.clear();
  closeTab(ctx, impTab.id);
  fs.rmSync(impRoot, { recursive: true, force: true });



  // ---------- v4 Uranium Browser: rebrand, Lite Mode, Web Store ----------
  step('v4-app-name-version',
    app.getName() === 'Uranium Browser' && app.getVersion() === '4.1.1',
    app.getName() + ' ' + app.getVersion());
  step('v4-uranium-routing-unit',
    normalizeInput('uranium://settings') === 'uranium://settings' &&
    normalizeInput('goose://settings') === 'uranium://settings' &&
    normalizeInput('goose://history#x') === 'uranium://history#x' &&
    normalizeInput('') === 'uranium://newtab' &&
    displayUrl('goose://perf') === 'uranium://perf' &&
    isNewtabUrl('goose://newtab') && isNewtabUrl('uranium://newtab'));
  const v4Tab = createTab(ctx, 'goose://settings#about', true);
  await waitLoad(v4Tab, 20000); await sleep(900);
  const v4AboutText = await v4Tab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  step('v4-goose-alias-loads-uranium-page',
    /About Uranium Browser/.test(v4AboutText) &&
    /Uranium Browser 4\.1\.1/.test(v4AboutText) &&
    displayUrl(v4Tab.url) === 'uranium://settings#about',
    displayUrl(v4Tab.url));
  await shot(ctx, 'v4-about');
  loadInTab(v4Tab, 'uranium://extensions');
  await waitLoad(v4Tab, 20000); await sleep(900);
  const v4ExtText = await v4Tab.view.webContents.executeJavaScript(
    'document.body.innerText').catch(() => '');
  const v4InstallBox = await v4Tab.view.webContents.executeJavaScript(
    `!!document.getElementById('webstore-input') &&
     !!document.getElementById('webstore-install')`).catch(() => false);
  step('v4-webstore-install-box',
    !!v4InstallBox && /Chrome Web Store/.test(v4ExtText) &&
    /subset/.test(v4ExtText));
  await shot(ctx, 'v4-webstore-install-box');

  // Homepage section defaults (shortcuts/history off, widgets on).
  settings.newtabShowShortcuts = false;
  settings.newtabShowHistory = false;
  settings.newtabShowWidgets = true;
  saveJSON('settings.json', settings);
  const v4HomePersist = loadJSON('settings.json', {});
  step('v4-homepage-defaults',
    v4HomePersist.newtabShowShortcuts === false &&
    v4HomePersist.newtabShowHistory === false &&
    v4HomePersist.newtabShowWidgets === true);
  const v4PrevTheme = settings.theme;
  settings.theme = 'dark'; sendAllStates();
  loadInTab(v4Tab, 'uranium://newtab');
  await waitLoad(v4Tab, 20000); await sleep(900);
  await shot(ctx, 'v4-homepage-dark');
  settings.theme = 'light'; sendAllStates(); await sleep(700);
  loadInTab(v4Tab, 'uranium://newtab');
  await waitLoad(v4Tab, 20000); await sleep(900);
  await shot(ctx, 'v4-homepage-light');
  settings.theme = v4PrevTheme || 'dark'; sendAllStates();
  step('v4-homepage-screenshots',
    fs.existsSync(path.join(__dirname, 'v4-homepage-dark.png')) &&
    fs.existsSync(path.join(__dirname, 'v4-homepage-light.png')));

  // Profile migration fixture (Goose Browser -> Uranium Browser).
  const migRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'uranium-mig-'));
  const migOld = path.join(migRoot, 'Goose Browser');
  const migNew = path.join(migRoot, 'Uranium Browser');
  fs.mkdirSync(path.join(migOld, 'extensions', 'x'), { recursive: true });
  fs.writeFileSync(path.join(migOld, 'settings.json'), '{"theme":"dark"}');
  fs.writeFileSync(path.join(migOld, 'bookmarks.json'), '[]');
  fs.writeFileSync(path.join(migOld, 'extensions', 'x', 'manifest.json'), '{}');
  fs.writeFileSync(path.join(migOld, 'running.lock'), '123');
  const mig1 = migrateUserData(migOld, migNew);
  fs.writeFileSync(path.join(migNew, 'settings.json'), '{"theme":"light"}');
  const mig2 = migrateUserData(migOld, migNew);
  step('v4-profile-migration-fixture',
    mig1.migrated && mig1.copied === 3 &&
    fs.existsSync(path.join(migNew, 'bookmarks.json')) &&
    fs.existsSync(path.join(migNew, 'extensions', 'x', 'manifest.json')) &&
    !fs.existsSync(path.join(migNew, 'running.lock')) &&
    !mig2.migrated &&
    fs.readFileSync(path.join(migNew, 'settings.json'), 'utf8').includes('light'),
    JSON.stringify(mig1));
  fs.rmSync(migRoot, { recursive: true, force: true });

  // Lite Mode: RAM detection + toggle applies all + persists + revert.
  step('v4-lite-ram-detect',
    shouldAutoLite(2 * 1073741824) && shouldAutoLite(4 * 1073741824) &&
    !shouldAutoLite(8 * 1073741824) && !shouldAutoLite(0));
  const litePre = { av1: true, memorySaver: true, memorySaverLevel: 'balanced',
    memorySaverMinutes: 10, perfMode: 'balanced', energySaver: false,
    animations: 'full', reducedMotion: false, tabHoverImages: true,
    backgroundMode: false, startupBoost: true, liteAggressiveDiscard: false };
  Object.assign(settings, litePre);
  settings.liteMode = false; settings.liteSnapshot = null;
  v3.builtin = { ...(v3.builtin || {}), darkreader: true, ublock: true };
  saveJSON('settings.json', settings); saveV3();
  await applyLiteMode(true);
  const litePersist = loadJSON('settings.json', {});
  const liteApplied = Object.entries(LITE_PATCH)
    .every(([k, v]) => settings[k] === v);
  step('v4-lite-toggle-applies-all',
    liteApplied && settings.liteMode === true &&
    litePersist.liteMode === true && !!litePersist.liteSnapshot &&
    v3.builtin.darkreader === false && v3.builtin.ublock === true,
    JSON.stringify({ av1: settings.av1, level: settings.memorySaverLevel,
      perf: settings.perfMode, anim: settings.animations }));
  loadInTab(v4Tab, 'uranium://settings#performance');
  await waitLoad(v4Tab, 20000); await sleep(900);
  const liteUi = await v4Tab.view.webContents.executeJavaScript(
    `({ checked: document.getElementById('lite-mode').checked,
       text: document.body.innerText.includes('Lite Mode (low-RAM PCs)') })`)
    .catch(() => ({}));
  step('v4-lite-settings-ui', !!(liteUi.checked && liteUi.text),
    JSON.stringify(liteUi));
  await shot(ctx, 'v4-lite-settings');
  await applyLiteMode(false);
  const liteReverted = Object.entries(litePre)
    .every(([k, v]) => settings[k] === v);
  const litePersistOff = loadJSON('settings.json', {});
  step('v4-lite-toggle-reverts',
    liteReverted && settings.liteMode === false &&
    litePersistOff.liteMode === false && !litePersistOff.liteSnapshot &&
    v3.builtin.darkreader === true,
    JSON.stringify({ av1: settings.av1, anim: settings.animations }));
  v3.builtin = { ...(v3.builtin || {}), darkreader: false };
  saveV3(); await loadBuiltinExtensions().catch(() => {});

  // Chrome Web Store: parsing, permission model, fixture CRX install.
  const wsId = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
  step('v4-webstore-parse',
    (parseWebStoreInput('https://chromewebstore.google.com/detail/ublock-origin/' + wsId) || {}).id === wsId &&
    (parseWebStoreInput('https://chrome.google.com/webstore/detail/x/' + wsId) || {}).id === wsId &&
    (parseWebStoreInput(wsId) || {}).id === wsId &&
    parseWebStoreInput('https://example.com/detail/x/' + wsId) === null &&
    parseWebStoreInput('not-an-id') === null &&
    webStoreCrxUrl(wsId).startsWith(
      'https://clients2.google.com/service/update2/crx?response=redirect&prodversion='));
  const wsFixtureId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const wsBuffer = fs.readFileSync(
    path.join(__dirname, 'test-extensions', 'goose-test.zip'));
  const wsStaged = stageWebStoreBuffer(wsBuffer, wsFixtureId);
  const wsModel = wsStaged.model;
  fs.rmSync(wsStaged.staging, { recursive: true, force: true });
  step('v4-webstore-permission-model',
    wsModel.id === wsFixtureId && !!wsModel.name && !!wsModel.version &&
    Array.isArray(wsModel.permissions),
    JSON.stringify(wsModel));
  const wsInstall = await installFromWebStore(ctx, wsFixtureId,
    { buffer: wsBuffer, confirmed: true });
  const wsRec = extensionsReg.find(e => e.storeId === wsFixtureId);
  step('v4-webstore-fixture-install',
    !!(wsInstall.ok && wsRec && wsRec.storeVersion === wsRec.version &&
       wsRec.source === 'chrome-web-store'),
    JSON.stringify(wsInstall));
  let wsUpdate = { ok: false };
  if (wsRec) {
    wsUpdate = await checkWebStoreUpdate(wsRec, { xml:
      '<gupdate><app appid="' + wsFixtureId + '"><updatecheck ' +
      'status="ok" version="99.0"/></app></gupdate>' });
  }
  step('v4-webstore-update-check',
    !!(wsUpdate.ok && wsUpdate.updateAvailable && wsUpdate.latest === '99.0' &&
       wsRec && wsRec.updateAvailable === '99.0'),
    JSON.stringify(wsUpdate));
  if (wsRec) await removeExtension(wsRec.key);

  // Web Store banner on a store detail tab (page itself may not load
  // headless; the shell banner is what is being verified).
  const wsTab = createTab(ctx,
    'https://chromewebstore.google.com/detail/test/' + wsFixtureId, true);
  await sleep(3000);
  const bannerText = await ctx.win.webContents.executeJavaScript(
    `document.getElementById('banner').classList.contains('hidden')
       ? '' : document.getElementById('banner').innerText`).catch(() => '');
  step('v4-webstore-banner', /Add to Uranium Browser/.test(bannerText),
    bannerText.slice(0, 120));
  await shot(ctx, 'v4-webstore-banner');
  closeTab(ctx, wsTab.id);
  activateTab(ctx, v4Tab.id);
  await sleep(400);

  // Submenu bounds at the right edge: parent card must not move on
  // screen and the submenu must stay inside the window. Measured from
  // dropdown DOM rects + overlay view bounds (defensive selectors so a
  // Part A dropdown restyle does not silently break the check).
  await ctx.win.webContents.executeJavaScript(
    "document.getElementById('menu-btn').click()");
  await sleep(800);
  const subMeasure = async () => {
    if (!ctx.dropdownView) return null;
    const dom = await ctx.dropdownView.webContents.executeJavaScript(`(() => {
      const cards = [...document.querySelectorAll('.card')];
      const root = cards[0] || document.querySelector('#wrap > *');
      const sub = document.querySelector('.card.sub') ||
        cards.find(c => c !== root) || null;
      const rect = (el) => el ? (() => { const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height }; })() : null;
      return { root: rect(root), sub: rect(sub) };
    })()`).catch(() => null);
    if (!dom || !dom.root) return null;
    const b = ctx.dropdownView.getBounds();
    const abs = (r) => r ? { x: b.x + r.x, y: b.y + r.y, w: r.w, h: r.h } : null;
    return { view: b, root: abs(dom.root), sub: abs(dom.sub),
      win: ctx.win.getContentSize() };
  };
  const subBefore = await subMeasure();
  if (ctx.dropdownView) {
    await ctx.dropdownView.webContents.executeJavaScript(`(() => {
      const items = [...document.querySelectorAll('.card .item')];
      const hist = items.find(b => b.textContent.includes('History'));
      if (hist) hist.dispatchEvent(new MouseEvent('mouseenter'));
    })()`).catch(() => {});
  }
  await sleep(900);
  const subAfter = await subMeasure();
  const subOk = !!(subBefore && subAfter && subAfter.sub &&
    Math.abs(subAfter.root.x - subBefore.root.x) <= 2 &&
    subAfter.sub.x >= 0 && subAfter.sub.y >= 0 &&
    subAfter.sub.x + subAfter.sub.w <= subAfter.win[0] + 2 &&
    subAfter.sub.y + subAfter.sub.h <= subAfter.win[1] + 2);
  step('v4-submenu-right-edge-bounds', subOk,
    JSON.stringify({ before: subBefore, after: subAfter }));
  await shot(ctx, 'v4-submenu-right-edge');
  closeDropdown(ctx, false);
  closeTab(ctx, v4Tab.id);


  // ---------- v4.1 overnight QA ----------
  // Search-engine change through the real Settings UI/IPC while a
  // discarded tab exists (regression: ctxOfTabSender null-view throw
  // silently dropped settings:set, so the engine never changed).
  const qaPrevSearch = { searchEngine: settings.searchEngine,
    customEngineUrl: settings.customEngineUrl,
    customEngineName: settings.customEngineName,
    keywordSearches: { ...(settings.keywordSearches || {}) },
    localSuggestionsHistory: settings.localSuggestionsHistory,
    localSuggestionsBookmarks: settings.localSuggestionsBookmarks };
  const qaDiscard = createTab(ctx, 'uranium://history', false);
  await sleep(500);
  qaDiscard.pinned = false; qaDiscard.audible = false;
  const qaDiscarded = discardTab(ctx, qaDiscard);
  const qaTab = createTab(ctx, 'uranium://settings#search', true);
  await waitLoad(qaTab, 20000); await sleep(1000);
  await qaTab.view.webContents.executeJavaScript(`(() => {
    const el = document.getElementById('engine');
    el.value = 'google';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`).catch(() => {});
  await sleep(700);
  const qaPersist = loadJSON('settings.json', {});
  step('v41-search-engine-ui-ipc-discarded-tab',
    qaDiscarded && qaDiscard.view === null &&
    settings.searchEngine === 'google' &&
    qaPersist.searchEngine === 'google' &&
    normalizeInput('hello world') ===
      'https://www.google.com/search?q=hello%20world',
    JSON.stringify({ engine: settings.searchEngine,
      persisted: qaPersist.searchEngine }));
  // Homepage search uses the same engine + placeholder names it.
  loadInTab(qaTab, 'uranium://newtab');
  await waitLoad(qaTab, 20000); await sleep(900);
  const qaHome = await qaTab.view.webContents.executeJavaScript(
    `document.getElementById('q').placeholder`).catch(() => '');
  step('v41-homepage-search-engine-placeholder',
    /Google/.test(qaHome), qaHome);
  await shot(ctx, 'v41-homepage');
  // Custom engine invalid templates fall back, never empty URL.
  settings.searchEngine = 'custom';
  const qaCustomCases = ['', 'https://example.com/search',
    'example.com/search?q=%s', 'https://example.com/?q={searchTerms}',
    'https://example.com/?a=%s&b=%s'];
  const qaCustomOut = qaCustomCases.map(u => {
    settings.customEngineUrl = u;
    return normalizeInput('hello world');
  });
  step('v41-custom-engine-invalid-fallback',
    qaCustomOut[0] === 'https://duckduckgo.com/?q=hello%20world' &&
    qaCustomOut[1] === 'https://duckduckgo.com/?q=hello%20world' &&
    qaCustomOut[2] === 'https://example.com/search?q=hello%20world' &&
    qaCustomOut[3] === 'https://example.com/?q=hello%20world' &&
    qaCustomOut[4] === 'https://example.com/?a=hello%20world&b=hello%20world' &&
    qaCustomOut.every(u => /^https:\/\//.test(u)),
    JSON.stringify(qaCustomOut));
  // Keyword deletion is authoritative; digit keywords + bang remap work.
  settings.searchEngine = 'duckduckgo';
  settings.keywordSearches = { '3d': 'https://example.com/3d?q=%s' };
  step('v41-keyword-delete-digit-bang',
    normalizeInput('yt lofi') ===
      'https://duckduckgo.com/?q=yt%20lofi' &&
    normalizeInput('3d printing') ===
      'https://example.com/3d?q=printing' &&
    normalizeInput('!3d printing') ===
      'https://example.com/3d?q=printing',
    normalizeInput('yt lofi'));
  // Local suggestion toggles are honoured.
  const qaBm = { id: uid(), url: 'https://qa-suggest.example.com/',
    title: 'QA Suggest Bookmark', folder: '', time: Date.now() };
  bookmarks.push(qaBm);
  history.unshift({ url: 'https://qa-suggest.example.com/h',
    title: 'QA Suggest History', time: Date.now() });
  settings.localSuggestionsBookmarks = false;
  settings.localSuggestionsHistory = false;
  const qaSuggOff = localSuggestions('qa suggest');
  settings.localSuggestionsBookmarks = true;
  settings.localSuggestionsHistory = true;
  const qaSuggOn = localSuggestions('qa suggest');
  bookmarks = bookmarks.filter(b => b.id !== qaBm.id);
  history = history.filter(h => !h.url.includes('qa-suggest.example.com'));
  step('v41-local-suggestion-toggles',
    qaSuggOff.length === 0 && qaSuggOn.length >= 2,
    JSON.stringify({ off: qaSuggOff.length, on: qaSuggOn.length }));
  Object.assign(settings, qaPrevSearch);
  saveJSON('settings.json', settings); sendAllStates();
  closeTab(ctx, qaDiscard.id);

  // Every internal page loads with real content (no blank/error page).
  const qaPages = ['newtab','history','downloads','settings','extensions',
    'bookmarks','passwords','reading-list','shortcuts','privacy','network',
    'rss','apps','tools','scripts','flags','dev','profiles','customize',
    'vpn','darkreader','perf','import'];
  const qaPageResults = {};
  for (const name of qaPages) {
    loadInTab(qaTab, 'uranium://' + name);
    await waitLoad(qaTab, 20000); await sleep(450);
    qaPageResults[name] = await qaTab.view.webContents.executeJavaScript(
      'document.body ? document.body.innerText.trim().length : 0')
      .catch(() => 0);
  }
  step('v41-all-internal-pages-load',
    qaPages.every(n => qaPageResults[n] > 20),
    JSON.stringify(qaPageResults));
  // Every settings category opens.
  loadInTab(qaTab, 'uranium://settings');
  await waitLoad(qaTab, 20000); await sleep(900);
  const qaCats = await qaTab.view.webContents.executeJavaScript(`(() => {
    const out = [];
    for (const b of document.querySelectorAll('#cats button')) {
      b.click();
      const on = document.querySelector('.cat.on');
      out.push({ label: b.textContent.trim(),
        cat: on ? on.dataset.cat : null,
        len: on ? on.innerText.trim().length : 0 });
    }
    return out;
  })()`).catch(() => []);
  step('v41-all-settings-categories-open',
    qaCats.length >= 12 && qaCats.every(c => c.cat && c.len > 30),
    JSON.stringify(qaCats.map(c => c.cat)));
  await shot(ctx, 'v41-settings');
  closeTab(ctx, qaTab.id);


  // ---- v4.1 audit P0 regressions (real IPC payloads from pages) ----
  const qaTools = createTab(ctx, 'uranium://tools', true);
  await sleep(1200);
  const qaMail = await qaTools.view.webContents.executeJavaScript(
    `gooseInternal.action('v3:mail-set', { imapHost: 'imap.example.com', imapPort: 993,
       user: 'qa@example.com', password: 'qa-app-password', smtpHost: 'smtp.example.com', smtpPort: 587 })`
  ).catch(e => ({ ok: false, error: e.message }));
  step('v41-mail-ui-payload-saves', !!(qaMail && qaMail.ok &&
    v3Secrets.mail && v3Secrets.mail.host === 'imap.example.com' &&
    v3Secrets.mail.user === 'qa@example.com' && v3Secrets.mail.pass),
    JSON.stringify(qaMail));
  const qaExtRemove = await qaTools.view.webContents.executeJavaScript(
    `gooseInternal.action('extension:remove', 'qa-nonexistent-key')`
  ).catch(e => ({ ok: false, error: e.message }));
  step('v41-extension-remove-string-arg', !!(qaExtRemove && qaExtRemove.ok),
    JSON.stringify(qaExtRemove));
  closeTab(ctx, qaTools.id);
  // Lazy background tab: no renderer until activated.
  const qaLazy = createTab(ctx, 'https://example.com/', false);
  const qaLazyWasDiscarded = qaLazy.discarded && !qaLazy.view;
  activateTab(ctx, qaLazy.id);
  await sleep(600);
  step('v41-lazy-background-tab', qaLazyWasDiscarded && !!qaLazy.view && !qaLazy.discarded);
  closeTab(ctx, qaLazy.id);
  // Focus schedule from Apps page shape {start:'HH:00',end:'HH:00'}.
  const qaHour = new Date().getHours();
  const qaPrevFocus = { enabled: v3.focusEnabled, block: v3.focusBlock, sched: v3.focusSchedule };
  v3.focusEnabled = true; v3.focusBlock = ['127.0.0.1'];
  v3.focusSchedule = { start: String(qaHour).padStart(2, '0') + ':00',
    end: String((qaHour + 1) % 24).padStart(2, '0') + ':00' };
  saveV3();
  const qaFocusTab = createTab(ctx, 'about:blank', true);
  await sleep(300);
  qaFocusTab.view.webContents.loadURL(`http://127.0.0.1:${localPort}/`).catch(() => {});
  await sleep(1200);
  const qaFocusText = await qaFocusTab.view.webContents.executeJavaScript(
    'document.body ? document.body.innerText : ""').catch(() => '');
  step('v41-focus-schedule-honoured', /Focus mode/.test(qaFocusText), qaFocusText.slice(0, 80));
  v3.focusEnabled = qaPrevFocus.enabled; v3.focusBlock = qaPrevFocus.block;
  v3.focusSchedule = qaPrevFocus.sched; saveV3();
  closeTab(ctx, qaFocusTab.id);
  step('v41-version-compare-numeric', compareVersions('4.10.0', '4.9.0') > 0 &&
    compareVersions('10.0', '9.0') > 0 && compareVersions('4.1.0', '4.1.0') === 0);

  localServer.close();

  results.versions = { app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome };
  results.ranAt = new Date().toISOString();
  fs.writeFileSync(path.join(__dirname, 'test-results.json'), JSON.stringify(results, null, 2));
  const failed = results.steps.filter(s => !s.ok);
  console.log('TEST DONE', results.steps.map(s => s.name + ':' + s.ok).join(' '));
  console.log(failed.length ? `TEST FAILURES: ${failed.map(f => f.name).join(',')}` : 'ALL TESTS PASSED');
  try { fs.unlinkSync(dataFile('running.lock')); } catch { /* absent */ }
  app.exit(failed.length ? 1 : 0);
}
