# Third-party notices

Uranium Browser's own code is licensed under the MIT licence (see
[LICENSE](LICENSE)). It is built on, and ships with, the third-party
components below. Each component remains under its own licence; nothing
here relicenses them.

## Electron and Chromium

- Electron 45.8.2 (Chromium 156) — BSD-3-Clause.
  Upstream: https://github.com/electron/electron
  Chromium: https://www.chromium.org/ (BSD-3-Clause and other licences
  for parts of the tree; see the licence files shipped with Electron,
  `LICENSE` and `LICENSES.chromium.html`, in release builds).
- Uranium is a browser shell written against Electron's APIs. It is not
  a fork of Chromium and does not modify Chromium source.

## Bundled extensions

These are unmodified upstream releases, kept in their own folders and
loaded as separate extensions. They are aggregated with Uranium, not
merged into its codebase: no Uranium code is derived from them, and no
code of theirs is copied into Uranium's source files.

### uBlock Origin 1.77.4 — GPL-3.0

- Folder: `extensions-builtin/ublock/`
- Licence text: `extensions-builtin/ublock/LICENSE.txt`
  (GNU General Public License, version 3)
- Upstream source: https://github.com/gorhill/uBlock
- Copyright remains with its authors (Raymond Hill and contributors).

Because uBlock Origin is a separate program distributed alongside
Uranium (mere aggregation), its GPL-3.0 terms apply to uBlock Origin
itself and do not change the MIT licence of Uranium's own code. If you
redistribute a build that includes uBlock Origin, you must comply with
GPL-3.0 for that component, including keeping its licence text and
making its corresponding source available (the upstream link above is
where the unmodified source lives). You may also simply delete the
`extensions-builtin/ublock/` folder, or disable the extension in
`uranium://extensions`; Uranium's built-in tracker blocking continues
to work without it.

### Dark Reader 4.9.137 — MIT

- Folder: `extensions-builtin/darkreader/`
- Licence text: `extensions-builtin/darkreader/LICENSE`
  (MIT, Copyright (c) Dark Reader Ltd.)
- Upstream source: https://github.com/darkreader/darkreader
- You may delete `extensions-builtin/darkreader/` or disable it in
  `uranium://extensions`; Uranium also has its own built-in dark mode.

## Vendored library

### qrcode-generator — MIT

- Files: `vendor/qrcode.js`, `vendor/qrcode_UTF8.js`
- QR Code Generator for JavaScript, Copyright (c) 2009 Kazuhiko Arase,
  licensed under the MIT licence (notice in the file header).
  Upstream: http://www.d-project.com/
- "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.
  Used locally to draw QR codes for the current page; no network calls.

## Fonts and icons

- No font files are bundled. The UI uses system font stacks
  (for example "Segoe UI", Roboto, Arial, and system monospace fonts),
  so rendering uses fonts already licensed on your operating system.
- UI icons in `icons.js` are hand-written inline SVG stroke icons
  (24x24 viewBox, currentColor), drawn in a Lucide-style idiom for this
  project. No icon font or third-party icon pack is bundled. If you
  believe any individual path matches a third-party icon too closely,
  open an issue and it will be redrawn.

## Not bundled

- Urban VPN (and every other commercial VPN extension) is proprietary
  and is **not** included, copied, or redistributed with Uranium.
  Uranium provides a `chrome.proxy` compatibility shim so users can
  install a VPN extension they obtained themselves from its vendor;
  see the VPN notes in [FEATURES.md](FEATURES.md).
- No Google, Microsoft, Mozilla, or Brave code, branding, or services
  are included. Chrome/Firefox are mentioned only to describe
  compatibility and data import.

## Trademarks

Uranium Browser is an independent open-source project. It is not
affiliated with or endorsed by Google, the Chromium project, Electron,
uBlock Origin, Dark Reader, or any VPN provider. All product names
mentioned are trademarks of their respective owners.
