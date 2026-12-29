# Uranium Browser

A Chrome-like desktop browser shell on the Chromium engine (Electron
45.8.2 / Chromium 156), built to stay usable on modest hardware and to be
honest about what it can and cannot do. Formerly Goose Browser; renamed
at v4.0, with existing profile data migrated automatically.

Uranium is not a Chromium fork and does not claim to be the fastest
browser on the internet or to run smoothly in 512 MB of RAM -- Electron
makes both claims untrue for any app built on it, including this one.
What it does do: keep the shell lightweight (transform/opacity
animations, idle-throttled page injection, tab discarding, a Lite mode
for low-RAM PCs), bundle real privacy tools instead of imitations, and
publish an audited feature list with the gaps stated plainly. See
[FEATURES.md](FEATURES.md) for the full Done / Partial / Impossible
audit.

## Screenshots

From v3.4, the last Goose-branded release; the v4.0 interface is the
same shell with the new name, a cleaner homepage, and Lite mode.
Fresh v4 screenshots will replace these.

| Concise three-dot menu | Shield dropdown |
|---|---|
| ![Menu dropdown](v34-menu-dropdown.png) | ![Shield dropdown](v34-shield-dropdown.png) |
| Vertical tabs, collapsed rail | Vertical tabs, hover-expanded |
| ![Vertical rail collapsed](v34-rail-collapsed.png) | ![Vertical rail expanded](v34-rail-expanded.png) |
| Submenus | No bookmarks bar by default |
| ![Submenu](v34-submenu.png) | ![No bookmarks bar](v34-no-bookmarks-bar.png) |

More screenshots (`v2-*.png`, `v21-*.png`, `v3-*.png`, `v31-*.png`,
`v32-*.png`, `v33-*.png`) are in the repository root.

## Features

### Tabs and windows
- Tabs with pin, mute, duplicate, reopen-closed, tab search, Ctrl+1..9
- Tab groups (colour, name, collapse), group by domain, close duplicates
- Layout modes: Classic / Dynamic / Compact / Vertical; vertical tabs
  auto-hide to an icon rail and hover-expand over the page
- Real overlay dropdown menus everywhere (keyboard navigable, submenus,
  no page shift) and a concise Chrome-like three-dot menu
- Bookmarks bar hidden by default (Ctrl+Shift+B brings it back)
- Split view, side panel, sidebar web panels, picture-in-picture
- Workspaces and saved sessions; startup asks before restoring the
  last session instead of silently reopening it
- Incognito and guest windows, multiple profiles, container windows,
  portable mode
- Memory saver / tab discarding and a task manager (CPU/RAM per tab)
- Lightweight shell animations (Full / Subtle / Off, reduced-motion
  respected)

### Navigation and search
- 11 search engines plus custom `%s` engines, keyword searches, and
  bangs (`!yt`, `!w`, `!gh`, `!maps`); changeable default engine
- Omnibox suggestions from history/bookmarks (web suggestions off by
  default), calculator and unit/currency conversion, command palette
  (Ctrl+Shift+P)
- History with grouping, search, retention auto-delete, pause,
  excluded domains, and JSON/CSV/HTML export/import
- Downloads with progress, speed/ETA, pause/resume/cancel/retry
- Bookmarks manager with folders and HTML/JSON import
- Import wizard for Chrome, Edge, Brave, Opera, Vivaldi, Chromium, and
  Firefox profiles: bookmarks, history, passwords, cookies, addresses,
  payment cards (masked; CVV never read), search engines, open tabs --
  with per-item imported/skipped/partial/failed reporting where a
  source browser encrypts its data
- Clean homepage / new-tab page with shortcuts, widgets, and wallpaper

### Privacy
- Real **uBlock Origin 1.77.4** bundled (GPL-3.0, separate component;
  see [NOTICE.md](NOTICE.md)) and real **Dark Reader 4.9.137** (MIT)
- Built-in tracker blocking with a shield counter, filter-list
  subscriptions (EasyList/EasyPrivacy/uBO lists, cosmetic rules),
  strict blocking, element zapper, cookie-consent auto-reject
- Third-party cookie blocking, tracking-parameter stripping,
  HTTPS-Only mode, fingerprint protection, WebRTC policy, DNS-over-
  HTTPS, Do Not Track / Global Privacy Control, referrer trimming
- Privacy dashboard, clear-on-exit, forget-site, local safe-browsing
  list, per-site permission defaults, autoplay and social-widget
  blocking
- Fingerprinting protection reduces uniqueness; it is not anonymity,
  and Uranium is not a Tor browser

### Extensions and VPN
- Install Chrome/Firefox extension packages (`.crx`, `.zip`, `.xpi`,
  unpacked folder) with a manager, popups, and options pages.
  Electron exposes a subset of Chrome's extension APIs, so some
  extensions will only partly work; MV3 service workers are limited
- A `chrome.proxy` compatibility shim forwards proxy settings to the
  session, so real VPN extensions you install yourself can route
  traffic. Urban VPN and other commercial VPNs are proprietary and are
  **not** bundled or redistributed; install the vendor's own extension
  file and see `uranium://vpn` for the guide
- Built-in proxy profiles (HTTP/HTTPS/SOCKS4/SOCKS5/PAC), latency and
  IP checks, and WireGuard config import/inspect (the tunnel itself
  needs the OS WireGuard app; Uranium runs no VPN servers)

### Passwords, payments, addresses
- Encrypted password manager with generator, TOTP, and secure notes
  (OS keychain / Windows DPAPI via Electron `safeStorage` where
  available)
- Payment-methods vault (encrypted; CVV is never stored) and an
  addresses vault, with autofill for standard autocomplete fields
- Clipboard manager (opt-in, in-browser copies only)

### Built-in apps and tools
- Mail client (IMAP + SMTP; app passwords, encrypted storage --
  verified against local mock servers, Gmail needs an app password)
- Calendar with reminders, tasks, weather (Open-Meteo, no key),
  clock/stopwatch/timer/world clock
- Reader mode and reading list, RSS reader, notes, translate/define,
  screenshot with annotation, JSON/Markdown/XML viewers, ePub reader,
  single-file HTML save, Wayback save/open
- Userscripts and userstyles managers, Vim mode, shortcut customiser,
  flags page, performance HUD, request logger, cookie manager/editor,
  DNS lookup, certificate viewer, QR code for the current page
- Settings with sidebar categories and search, themes, custom colours,
  toolbar customiser, custom UI CSS, and a `uranium://perf` page
  (WebGL FPS, frame time, input latency, dropped frames, GPU info) so
  performance claims can be measured on your own machine

### Lite mode (new in v4.0)
For low-RAM PCs: a preset that trades visual effects and background
activity for lower resource use, alongside the existing Balanced /
Maximum / Battery performance presets, tab discarding, and memory
saver. Honest expectation-setting: Chromium itself is heavy, and no
Electron browser runs smoothly in 512 MB of RAM. Lite mode makes
Uranium lighter than its own default settings on a 2 GB-class machine;
it cannot repeal Chromium's baseline footprint. Measure on your PC
with `uranium://perf` and the built-in task manager.

## Install

### Windows portable (recommended download)
1. Download the portable Windows zip from the GitHub Releases page.
2. Unzip it and keep the folder together.
3. Run `UraniumBrowser.exe` inside the folder.

Builds are currently **unsigned**, so Windows SmartScreen may show
"Windows protected your PC". If you downloaded the zip from this
project's official Releases page, click **More info**, then
**Run anyway**. Only do this for downloads you trust; check the
release notes for the published SHA-256 hash and verify it if you can.

An NSIS installer build has existed in earlier versions; check the
Releases page for what is attached to the current version. The
installer, when provided, is also unsigned and gets the same
SmartScreen prompt.

### Linux
Unpack the Linux tarball from Releases if one is attached, then run
`./uranium-browser` (add `--no-sandbox` only if your system refuses
the sandbox). Linux builds are less tested than Windows builds.

### Build from source
Requires Node.js and npm. Electron is pinned in `package.json`.

```sh
git clone <this-repository-url>
cd uranium-browser
npm install
npm start
```

Run the headless test suite:

```sh
npm test
```

The suite (169+ checks at v3.4, growing with v4) runs headless and
covers tabs, extensions, privacy blocking, import, vaults, menus, and
internal pages. Headless tests are not a substitute for testing on
real Windows hardware and GPUs; see the limits table.

## Honest limits

| Limit | Why |
|---|---|
| No Google Sync / Firefox Sync, no password sync | Needs Google/Mozilla services; manual profile export/import instead |
| No Chrome Web Store one-click installs | Google restricts it to Chrome; install extensions from file |
| No Widevine DRM, Cast, or mobile companion | Licence/service/SDK not available to an Electron shell; some streaming sites may refuse playback |
| Extension API is a subset | Electron exposes part of Chrome's APIs; MV3 service workers are limited, and uBlock Origin's dashboard renders blank in Electron even though its blocking engine works |
| Google sign-in may be blocked | Google may refuse sign-in inside embedded browsers; Uranium does not circumvent this |
| Unsigned builds | No code-signing certificate yet, so SmartScreen warns on Windows |
| Not run-tested on every Windows GPU | Tested headless and on limited hardware; GPU safe mode and recovery shortcuts exist for blank-window cases |
| Memory and speed | Chromium is heavy. Lite mode and tab discarding help on low-RAM PCs, but smooth 512 MB operation and "fastest browser" claims would be false, so they are not made |
| No Tor mode, no bundled VPN, no coupon/torrent client | Each needs a network, service, or proprietary component that is not bundled; see FEATURES.md |
| UI language | English only for now (spellcheck/translate languages are configurable) |
| Download speed limit | Electron's download API has no throttling |

## Licence

Uranium Browser's own code is MIT licensed; see [LICENSE](LICENSE).
Bundled third-party components keep their own licences -- notably
uBlock Origin (GPL-3.0, kept as a separate, removable component in
`extensions-builtin/ublock/`, licence text included, upstream source
linked) and Dark Reader (MIT). Full details, including Electron/
Chromium (BSD-3-Clause) and qrcode-generator (MIT), are in
[NOTICE.md](NOTICE.md).

## Contributing

Bug reports, feature requests, and pull requests are welcome. Start
with [CONTRIBUTING.md](CONTRIBUTING.md), check
[FEATURES.md](FEATURES.md) before proposing a feature (it may already
be audited as Partial or Impossible, with the reason), and please
report security issues as described in [SECURITY.md](SECURITY.md)
rather than in a public issue. Be decent to each other:
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Version history is in [CHANGELOG.md](CHANGELOG.md).
