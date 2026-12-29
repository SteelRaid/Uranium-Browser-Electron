# Changelog

All notable changes to Uranium Browser (formerly Goose Browser) are
recorded here. Versions before 4.0 were released under the Goose
Browser name; summaries below are condensed from the release notes of
the time.

## [Unreleased]

## [4.1.1] - 2026-12-20

Engine-only update, no functional changes.

### Changed
- Electron 45.7.0 to 45.8.2 (Chromium 156.0.8078.129 to
  156.0.8078.159), picking up the upstream Chromium security fixes
  in that release.
- QA: full headless suite re-run on the new engine; 198/198 tests
  pass.

## [4.1.0] - 2026-12-17

Overnight QA + polish release.

### Fixed
- Search-engine change silently failing when a discarded tab existed
  (null-view dereference in tab IPC dropped `settings:set`).
- Custom search engine with an empty/invalid template producing an
  empty search URL; now validated, `{searchTerms}` converted, bare
  domains accepted, and invalid templates safely fall back to
  DuckDuckGo. Homepage placeholder names the selected engine.
- Keyword searches: deleting a default keyword now really deletes it,
  digit-leading keywords work, bangs honour remapped keywords, and
  all `%s` placeholders are filled.
- Search suggestions now go to the selected engine only (engines
  without a known endpoint get none); local history/bookmark
  suggestion toggles are honoured.
- Audit P0s: mail account save from Tools UI (payload key mismatch),
  extension Remove button no-op, focus-blocker schedule ignored,
  bookmarks bar "only on new tab" never showing, card/address autofill
  and AI summarise unreachable, duplicate download/permission handlers
  in second windows, Ctrl+H/Ctrl+J with page focus, update-check
  version compare, dead toggles (swipe, home-button URL, side-panel
  left, weather/update services, built-in feature toggles, wallpaper).
- GUI: light accent/danger/uranium contrast in shell and dropdown,
  contrast guard threshold 4.5 and body-level variables, fullscreen
  overlay hide selectors, panel tab wrapping, on-accent text tokens.
- Lightweight: background/restored tabs are lazy (no renderer until
  activated), background tabs throttle timers/rAF (active/game/video
  tab never throttled), zap/consent polling active-tab only and timers
  cleared on tab close/discard, discard idle clock starts when you
  leave a tab.
- Light-theme accent/danger contrast, focus-visible outlines,
  responsive internal/settings layouts, stray CSS brace removed.

### Changed
- Lightweight: site-time tracking 5s to 15s and focused-window only,
  clipboard watcher 3s to 5s, built-in extension manifests cached.
- QA: every internal page and every settings category exercised in
  the headless suite; 198/198 tests pass.

## [4.0.0] - 2026-12-17

First open-source release, and the rename from Goose Browser to
Uranium Browser.

### Added
- Lite mode for low-RAM PCs: a preset that trades visual effects and
  background activity for lower resource use, alongside the Balanced /
  Maximum / Battery performance presets.
- Clean homepage / new-tab page.
- `uranium://` internal-page scheme.
- Open-source project files: MIT LICENSE, NOTICE.md (third-party
  licences, including uBlock Origin GPL-3.0 aggregation), CONTRIBUTING,
  CODE_OF_CONDUCT, SECURITY, issue/PR templates, .gitignore.

### Changed
- Renamed Goose Browser to Uranium Browser, with existing profile and
  settings migrated automatically on first launch.
- Documentation rewritten for public release with evidence-based
  claims and an explicit honest-limits table. No "fastest browser" or
  smooth-512MB-RAM claims: Electron/Chromium cannot back them.

### Fixed
- Dropdown submenu behaviour (submenus open reliably and stay usable).

### Known limits
- No Google/Firefox Sync, no Chrome Web Store one-click installs, no
  Widevine DRM, no Cast, no mobile companion.
- Extension API is an Electron subset; uBlock Origin's blocking works
  but its dashboard renders blank in Electron.
- Builds are unsigned (SmartScreen warns) and have not been
  run-tested on every Windows GPU. See FEATURES.md for the full audit
  (79 Done / 26 Partial / 8 Impossible of 113 at v4.0).

## [3.4.0] - 2026-12-17 (as Goose Browser)

- Bookmarks bar hidden by default (Ctrl+Shift+B to show).
- Real overlay dropdown menus everywhere; concise Chrome-like
  three-dot menu (17 top-level rows, everything else in submenus,
  command palette, or settings).
- Vertical tabs auto-hide to an icon rail with hover-expand.
- Lightweight transform/opacity shell animations (Full/Subtle/Off,
  reduced-motion) and a speed pass. 169/169 headless tests passing.

## [3.3.0] - 2026-12-17 (as Goose Browser)

- Startup asks "Restore last windows?" instead of auto-reopening the
  last session; No keeps tabs in Recently closed.
- Chrome-style top bar polish across layout modes, dark and light.
- Blank-white-window guards: safe GPU defaults, GPU-crash safe mode,
  shell paint watchdog, theme contrast guard, Ctrl+Shift+U reset.

## [3.2.0] - 2026-12-17 (as Goose Browser)

- Windows NSIS installer (per-user, shortcuts, uninstaller,
  default-browser registration; unsigned).
- Import wizard for Chrome/Edge/Brave/Opera/Vivaldi/Chromium/Firefox:
  bookmarks, history, passwords, cookies, addresses, payment cards,
  search engines, open tabs, with per-item result reporting.

## [3.1.0] - 2026-12-17 (as Goose Browser)

- HTML5 fullscreen, pointer lock, and gaming mode.
- Performance presets, GPU flags, and the `goose://perf` measurement
  page (now `uranium://perf`).
- Passwords/autofill hub with payment and address vaults; privacy,
  search, and services settings hubs; appearance customisation.

## [3.0.0] - 2026-12 (as Goose Browser)

- Mega pack: built-in extensions page with real uBlock Origin and
  Dark Reader bundled, mail/calendar/apps, customisation, themes,
  workspaces, split view, sidebar panels, and the FEATURES.md audit.

## [2.1.0] - 2026-12 (as Goose Browser)

- Privacy pack: tracker blocking and shield, third-party cookie
  blocking, HTTPS-Only, fingerprint protection, DoH, privacy
  dashboard; networking page (proxy, DNS, user-agent).

## [2.0.0] - 2026-12 (as Goose Browser)

- Tabs/groups, omnibox with multiple search engines, extensions from
  file, password manager, bookmarks/history, reader mode, downloads,
  incognito, and settings, on Electron/Chromium.
