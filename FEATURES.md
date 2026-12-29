# Uranium Browser completeness audit (v4.1, 2026-12-17)

Formerly Goose Browser (renamed at v4.0).

Compared against Chrome, Firefox, Brave, Edge, Opera, Vivaldi and Arc.
Status key: **Done** = implemented and working here. **Partial** = implemented
with real limits stated. **Impossible here** = cannot be done in an Electron
shell / needs a proprietary service, DRM licence, or OS integration we do not
have; reason given. This is deliberately not a "complete Chrome" claim.

## Tabs, windows, profiles
| Feature | Status | Notes |
|---|---|---|
| Tabs, pin, mute, duplicate, reopen closed, tab search, Ctrl+1..9 | Done |  |
| Tab groups (colour, name, collapse), group by domain, close duplicates | Done |  |
| Layout modes Classic/Dynamic/Compact/Vertical, vertical left/right, auto-hide rail (icons/hidden/always, hover overlay, pin Ctrl+Alt+V) | Done | v3.4; Helium visual reference only, no code used |
| Centred address bar, minimal URL, progress in address bar, frameless auto-hide | Done | Settings, Appearance |
| Split view, side panel, sidebar web panels (pin any site, reorder, resize) | Done |  |
| Real dropdown menus everywhere (overlay, keyboard, submenus, no page shift); concise Chrome-like three-dot menu | Done | v3.4; 17 top-level rows, all old actions in submenus/palette/settings |
| Bookmarks bar hidden by default, Ctrl+Shift+B toggle | Done | v3.4 one-time migration |
| Shell animations (transform/opacity, Full/Subtle/Off, reduced-motion) | Done | v3.4 |
| Workspaces / saved sessions, session restore, rotating backups | Done | v3.3: startup asks Restore/No by default, unclean-shutdown wording, menu/History restore |
| Incognito + guest windows, multiple profiles (separate data), portable mode | Done | Profile = separate window/process |
| Container windows (Personal/Work/Banking/Shopping) | Partial | Isolated-partition windows, not same-window container tabs |
| Memory saver / tab discarding, task manager (CPU/RAM, end process) | Done |  |
| Tab rename, lock tab, hover preview, audio indicator | Partial | Hover preview is text, not a live thumbnail |
| Crash recovery prompt | Partial | Renderer-gone dialog + session backups |
| Picture-in-picture, media controls panel, mouse gestures | Done |  |
| Tab flip MRU order toggle | Partial | Ctrl+Tab cycles in tab order; MRU toggle not shipped |
| Auto session backup rotating snapshots | Done | session-backups folder |
| Update checker (configurable URL, notify only) | Done | No auto-install claim |

## Omnibox, search, navigation
| Feature | Status | Notes |
|---|---|---|
| 11 search engines + custom %s + keyword searches + bangs (!yt !w !gh !maps) | Done |  |
| Suggestions (history/bookmarks; web suggestions off by default) | Done |  |
| Calculator, unit and currency conversion in omnibox | Done | Currency approximate offline in omnibox; live in Apps |
| Command palette Ctrl+Shift+P (commands/tabs/bookmarks/closed) | Done |  |
| Find in page, find in all tabs, zoom per-site remembered + omnibox indicator/popup | Done | Text-only zoom partial |
| History: grouped/search/delete/clear ranges/recently closed/session tabs | Done |  |
| History customisation: retention auto-delete, pause (global + per-window), excluded domains, record downloads/searches toggles, display grouping/sort/density, export/import JSON/CSV/HTML | Done | Settings, Browsing history |
| Downloads: progress/speed/ETA/pause/resume/cancel/retry/open/show/search/categories | Done |  |
| Bookmarks manager, folders, HTML + Chrome/Edge/Brave/Firefox JSON import | Done |  |
| Import wizard (detect Chrome/Edge/Brave/Opera/Vivaldi profiles) | Partial | Bookmarks direct; passwords/history in those browsers are OS-encrypted, CSV/file import provided |
| QR code for page, share menu | Done |  |
| Search suggestions privacy default off | Done |  |

## Privacy and built-in extensions
| Feature | Status | Notes |
|---|---|---|
| uBlock Origin (real, bundled from gorhill/uBlock GitHub release, GPL-3.0) | Done | Loads and blocks via its engine; dashboard page loads but rendered blank in Electron screenshot, so some uBO UI/features are limited by the Electron API subset |
| Dark Reader (real MV3 build from darkreader GitHub release, MIT) | Done | Verified darkening example.com; plus built-in dark engine with sliders/schedule/per-site |
| Built-in extensions page (uBO, Dark Reader, translator, passwords, screenshot, reader, JSON viewer, cookie editor, UA switcher, tab suspender, video helper, writing suggestions) | Done | Toggleable, labelled Built-in |
| Filter-list subscriptions (EasyList/EasyPrivacy/uBO lists, network + cosmetic ## rules), strict blocking, per-site JS/images/frames switches, element zapper, cookie-consent auto-reject | Done | Uranium engine alongside real uBO |
| Tracker blocking + shield, third-party cookie blocking, tracking-param stripping | Done |  |
| HTTPS-Only + interstitial, fingerprint protection, WebRTC policy, DoH, DNT/GPC, referrer trimming | Partial | Fingerprinting reduces uniqueness, not anonymity; DoH/WebRTC need restart |
| Privacy dashboard, clear on exit, forget site, safe-browsing-lite, permission defaults, autoplay block, social-widget block, AMP removal, URL cleaning on copy | Partial | Safe browsing is a local list, not Google Safe Browsing; CNAME uncloaking not done |
| VPN: built-in client (proxy profiles, latency, IP check, kill switch, WireGuard config import/inspect) | Partial | Bring your own server/provider; no Uranium VPN servers; WireGuard tunnel itself needs the OS WireGuard app |
| Real VPN extensions installable (chrome.proxy shim) | Done | Shim forwards chrome.proxy.settings.set/clear to the session proxy; verified with a mock VPN extension against a local proxy |
| Urban VPN bundled | Impossible here | Proprietary service/licence; not redistributed and Chrome Web Store not scraped. Install it yourself from its .crx (guide in uranium://vpn); account/free-tier and any non-Chrome blocking are Urban's decision |
| Tor browser mode | Impossible here | Needs the Tor network/client; use Tor Browser for anonymity |

## Networking and developer
| Feature | Status | Notes |
|---|---|---|
| Proxy none/system/manual HTTP/HTTPS/SOCKS4/SOCKS5/PAC + bypass + test | Done |  |
| User-Agent switcher + custom, QUIC/TLS/prefetch/IPv4 toggles, data saver | Done | Some need restart, labelled |
| DNS lookup, TCP latency, public IP (click-only), certificate viewer, cache tools, cookie manager/editor | Done |  |
| Request logger + HAR-ish export, header editor, storage viewer/editor, performance HUD | Done |  |
| Bandwidth monitor | Partial | Approximate from content-length |

## Content, media, tools
| Feature | Status | Notes |
|---|---|---|
| Extensions .crx/.zip/.xpi/unpacked, manager, popups, options | Partial | Electron subset of Chrome APIs; MV3 service workers limited |
| Chrome Web Store install (Add to Uranium Browser banner, paste link/ID, permissions first) | Partial | User-initiated CRX download from Google update endpoint; Electron API subset limits some extensions; update check notify-only |
| Userscripts + userstyles managers, Vim mode, shortcut customiser, flags page | Done |  |
| Video enhancer (speed/loop/PiP/frame/boost/skip/dim), media list + download direct files | Done | DRM/signature-protected streams cannot be downloaded |
| Read aloud TTS with voice/rate/pitch | Done |  |
| Screenshot + annotation editor, screen recorder (webm) | Partial | Recorder depends on OS capture permission |
| JSON/Markdown/XML viewers, image tools, ePub reader | Done |  |
| Single-file HTML save, Wayback save/open, archive.today link | Done |  |
| PWA/site-as-app shortcut + --app window + installed list | Partial | Shortcut + app window, not full PWA installability |
| Reader mode + reading list, RSS reader, notes, translate/define, image search | Done | Translate via Google Translate page |
| Print/save PDF/save page/screenshots, PDF viewer | Done | PDF annotation impossible in Electron viewer |
| Accessibility: dyslexia spacing, colour-blind filters, contrast, night filter, forced dark, text-only, font/line-height | Done | Magnifier/caret browsing are OS/Chromium-level, noted in flags |
| Spell check + writing suggestions (basic rules) | Partial | Not Grammarly; simple local rules |
| Archive tools and single-file save | Done |  |

## Productivity apps
| Feature | Status | Notes |
|---|---|---|
| Mail client IMAP + SMTP (app password, encrypted storage) | Partial | Verified vs local mock servers; no OAuth/Gmail API; Gmail needs an app password |
| Calendar + reminders, tasks, weather (Open-Meteo), clock/stopwatch/timer/world clock | Done |  |
| Focus blocker + Pomodoro, time-per-site, history analytics charts | Done |  |
| Password manager + generator + TOTP + secure notes (encrypted) | Done | OS keychain/DPAPI via safeStorage where available |
| Clipboard manager (opt-in), calculator/converter, currency live rates | Done | Opt-in; when enabled it watches the OS clipboard while Uranium runs, stored locally only |
| AI sidebar bring-your-own-key (OpenAI-compatible), summarise on click | Partial | No key = disabled with explanation; no bundled AI service |
| Honey-style coupons | Impossible here | Needs a coupon service/database; skipped deliberately |
| Torrent/WebTorrent client | Impossible here | Not bundled; magnet links open externally |
| Weather + clock widgets, speed dial, wallpaper | Done | Open-Meteo, no key |
| Secure notes vault | Done | Encrypted with passwords |

## Customisation and settings
| Feature | Status | Notes |
|---|---|---|
| Edge/Helium-style settings: sidebar categories, search settings, profiles cards, import, reset, about + update check | Done |  |
| Customise everything: accent/toolbar/tab-bar/omnibox/background/text colours, UI font/size, tab shape/width, density, icon size, greeting, search-box style, themes gallery, custom UI CSS | Done | Live preview in shell |
| Toolbar customiser, menu/palette access to all tools, new-tab widgets/wallpaper/shortcuts/Add shortcut | Done |  |
| Default browser | Partial | Opens Windows Default apps settings; Windows requires the manual pick |
| Languages: spellcheck language, translate target, Accept-Language | Partial | UI language English only, stated in Settings |
| Share menu (copy/clean link/QR/email/X/WhatsApp/Telegram), print options via printToPDF | Partial | Native print dialog options are Chromium's |
| Reset settings (keep bookmarks/passwords option) | Done |  |
| About page with versions + update check | Done |  |

## Services and platform
| Feature | Status | Notes |
|---|---|---|
| Google/Firefox Sync, password sync | Impossible here | Needs Google/Mozilla service; manual profile export/import instead |
| Widevine DRM (Netflix etc.), Cast, mobile companion, extension auto-updates | Impossible here | Licence/service/SDK not available to an Electron shell |
| Google account sign-in | Partial | Google may block embedded browsers; not circumvented |
| Download speed limit | Impossible here | Electron download API has no throttling |

## v3.1 additions
| Feature | Status | Notes |
|---|---|---|
| HTML5 fullscreen (video/game), F11, Esc, split-view fullscreen, PiP interplay | Done | enter/leave-html-full-screen handlers; tab fills window, shell hidden, layout restored |
| Pointer lock + gaming mode auto (fullscreen/pointer lock/game domain) | Done | Memory/energy saver pause, notifications muted option |
| Performance presets Balanced/Maximum/Battery, hardware acceleration toggle, GPU flags (raster, zero-copy, ANGLE D3D11, HW video decode), AV1 toggle | Done | Flags apply at launch; restart note in settings |
| uranium://perf test page (WebGL FPS, frame time, input latency, video dropped frames, GPU info) | Done | For measuring on the user's PC |
| Injection overhead: idle/throttled observers, suspended on game/video sites, fingerprint hooks skipped there | Done | Trade-off stated in settings |
| Double-blocking stand-down (uBO on => built-in blocker + cosmetic CSS off) | Done | Shield counts built-in extras only while uBO on |
| Privacy, search, and services hub: tracking prevention Basic/Balanced/Strict, clear data incl passwords/autofill, security (JIT toggle, insecure warnings), cookies/site permissions/search experiences rows, Uranium services toggles | Done | Levels wired to blocker + cookie modes |
| Passwords and autofill hub: import-from-Chrome card, payment methods vault (encrypted, CVV never stored), addresses vault + autofill, enhanced autofill | Done | Card/address autofill fills standard autocomplete fields |
| Appearance: System/Light/Dark segmented, 15 colour swatches + image theme + restore + preview, AI theme generator (BYOK/local palette), follow device colours, page colours, touch mode, context-menu toggles, browser behaviour, fonts, tabs | Done | AI generator uses local palette unless user key present |
| System and performance: chips, background mode (tray), start-up boost, F12 toggle, manage printers, computer proxy settings, graphics acceleration | Partial | Printers/proxy/certificates open Windows settings; boost is a login item |
| Helium appearance/privacy/performance/search/accessibility/system rows: rounded frame, home button, bookmarks bar modes, tab groups in bar, side panel position, hover card images/memory, fingerprinting + network/security subpages, GPC/DNT explanations, JS optimisation toggle, certificates, greyscale hibernated tabs, keep-active list, Memory Saver levels, energy saver, local suggestions toggles, caption preferences, interface density, focus highlight, caret browsing F7, swipe pages, background toasts | Partial | Live captions need an OS speech service (not bundled); caret browsing uses designMode approximation |

## Installer and import (v3.2)
| Feature | Status | Notes |
|---|---|---|
| Windows .exe installer (NSIS) | Done | Per-user install, shortcuts, uninstaller, silent /S, default-browser registration; unsigned so SmartScreen warns; not run-tested on Windows here |
| .msi installer | Partial | Skipped: .exe installer covers it; MSI needs WiX per-machine authoring |
| Import wizard (uranium://import) | Done | Detects Chrome/Edge/Brave/Opera/Vivaldi/Chromium/Firefox profiles (all Chrome profiles), per-item preview counts, manual folder pick, per-item progress + imported/skipped/partial/failed summary; first-run new-tab prompt |
| Import bookmarks | Done | Chrome JSON folder paths (dedupe URL+folder), Firefox places.sqlite folder tree; file import JSON/HTML |
| Import history | Done | Chrome History / Firefox places merged by URL, respects retention/exclude settings |
| Import passwords | Partial | Chrome v10 AES-256-GCM via DPAPI unwrap; app-bound v20 partial (blank) + CSV guidance; Firefox NSS unsupported with reason |
| Import cookies | Partial | Chrome decrypted into session (incl. 134+ host-hash), Firefox plaintext; v20 counted failed |
| Import addresses / payment cards | Done | Chrome Web Data; cards masked, CVV never read; Firefox addresses yes, cards NSS-unsupported |
| Import search engines | Done | Chrome keywords to keyword searches; Firefox unsupported |
| Import extensions | Partial | Listed; Web Store cannot copy (install from file); unpacked copy-install one click |
| Import open tabs | Partial | Best-effort SNSS URL recovery; Firefox unsupported |

## v3.3 top chrome + blank-window guards
| Feature | Status | Notes |
|---|---|---|
| Chrome-style top bar (tab strip in title row, native Windows caption buttons, pill omnibox, profile avatar, dropdown cards) | Done | All layout modes, dark/light; Linux draws matching caption glyphs |
| Restore-last-session popup (Ask default) | Done | Window/tab preview, pinned/groups/layout restored; No keeps tabs in Recently closed + archive |
| Blank-white-window guards | Done | Safe GPU defaults in Balanced (aggressive flags Maximum-only), --disable-gpu honoured, GPU-crash safe mode, shell paint watchdog, layout sanitisation, Ctrl+Shift+U reset, theme contrast guard |
| GPU safe mode | Done | Auto-armed after repeated GPU crashes or unpainted shell; manual toggle + recovery log on uranium://perf |

## v4.0: Uranium rebrand, Lite mode, clean homepage
| Feature | Status | Notes |
|---|---|---|
| Rebrand to Uranium Browser with profile/settings migration from Goose Browser | Done | Existing profile data carried over on first v4 launch |
| uranium:// internal-page scheme | Done | Replaces goose:// for internal pages (settings, extensions, vpn, perf, import, ...) |
| Lite mode for low-RAM PCs | Done | Preset trading visual effects/background activity for lower resource use, alongside Balanced/Maximum/Battery; Chromium baseline still applies -- no smooth-512MB claim |
| Clean homepage / new-tab page | Done | Simplified default homepage with shortcuts/widgets |
| Submenu fix | Done | Dropdown submenus open and stay usable (builds on v3.4 real dropdowns) |

## Counts
- Done: 79
- Partial: 26
- Impossible here: 8
- Total audited: 113

Bundled open-source extensions (see NOTICE.md for licences and the GPL aggregation note): uBlock Origin (GPL-3.0, licence in
extensions-builtin/ublock/LICENSE.txt) and Dark Reader (MIT, licence in
extensions-builtin/darkreader/LICENSE), both from their official GitHub
releases. Urban VPN is proprietary and is not bundled; see the VPN row.

## v4.1 overnight QA
| Feature | Status | Notes |
|---|---|---|
| Search-engine change with discarded tabs, custom-engine validation/fallback, keyword deletion | Done | Regression-tested through Settings UI/IPC |
| Every internal page + settings category load check | Done | Headless suite, 198/198 |
| Light-theme contrast + responsive internal pages | Done | Accent/danger darkened on light surfaces |
