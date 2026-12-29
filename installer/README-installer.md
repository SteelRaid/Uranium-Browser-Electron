# Uranium Browser Windows installer

`dist/UraniumBrowser-Setup.exe` is a real NSIS installer for Windows 10/11
(64-bit). It is the recommended way to install Uranium Browser; the portable
`dist/UraniumBrowser-windows-x64.zip` remains available for USB-stick use.

## Installing (for users)

1. Download `UraniumBrowser-Setup.exe` and double-click it.
2. **SmartScreen warning:** the installer is not code-signed (signing needs
   a paid certificate), so Windows may say "Windows protected your PC" with
   an unknown publisher. Click **More info -> Run anyway**. This is normal
   for unsigned open-source builds; only do it if you got the file from a
   source you trust.
3. Follow the wizard: welcome, licence, install location, progress, finish.
   - Default location: `%LOCALAPPDATA%\Programs\UraniumBrowser`
     (per-user install - **no administrator password needed**).
   - You can pick another folder. Protected folders such as
     `C:\Program Files` need administrator rights: Setup will tell you and
     let you choose a different folder, or close Setup and run it as
     administrator for an all-users-style location. Note the registration
     (shortcuts, default-browser entry) is still per-user (HKCU) either way.
   - The finish page has checkboxes to **run Uranium Browser now** and to
     **create a desktop shortcut** (both on by default).
   - A Start Menu folder **Uranium Browser** is always created, containing
     the app and its uninstaller.
4. Upgrading: just run a newer Setup over the top. It reuses the previous
   install folder and keeps your profile, bookmarks and settings. Close
   Uranium Browser first; Setup will prompt if it is still running.

### Make Uranium Browser your default browser

The installer registers Uranium Browser with Windows (http/https links and
.htm/.html files), but Windows 10/11 does not let any installer make itself
the default - you must confirm it:

**Settings > Apps > Default apps > search "Uranium Browser" > set it for
HTTP, HTTPS, .htm and .html** (on Windows 10: Settings > Apps > Default
apps > Web browser > Uranium Browser).

### Uninstalling

Settings > Apps > Installed apps > Uranium Browser > Uninstall, or Start
Menu > Uranium Browser > Uninstall Uranium Browser. The uninstaller removes the
program files, shortcuts and all registration it created. It then asks
whether to also delete your user data (`%APPDATA%\Uranium Browser` -
bookmarks, history, passwords, settings, extensions); the default answer
is **No**, so a later reinstall picks up where you left off.

### Silent install / uninstall (scripts, deployment)

```bat
UraniumBrowser-Setup.exe /S
UraniumBrowser-Setup.exe /S /D=C:\path\to\UraniumBrowser
"%LOCALAPPDATA%\Programs\UraniumBrowser\Uninstall.exe" /S
```

`/D=` must be the last argument and must not be quoted. Silent uninstall
always keeps user data. Silent install creates the Start Menu shortcuts
but not the desktop shortcut. Exit code 2 means Setup refused to run
(Uranium Browser still running, target folder not writable, or a drive root
given as the install folder).

## What the installer writes (all per-user, HKCU)

- Files under the chosen install folder, plus `Uninstall.exe` there.
- Start Menu folder `Uranium Browser` (app + uninstaller shortcuts);
  optional desktop shortcut.
- `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\UraniumBrowser`
  (display name/version/publisher, install location, uninstall and quiet
  uninstall strings, icon, estimated size, NoModify/NoRepair).
- `HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\UraniumBrowser.exe`
- Default-browser registration:
  - `HKCU\Software\Classes\UraniumBrowserHTML` (open command `"%1"`, icon),
    plus `OpenWithProgids` entries under `.htm` / `.html`.
  - `HKCU\Software\Clients\StartMenuInternet\UraniumBrowser\Capabilities`
    (application name/description/icon, URL associations http + https,
    file associations .htm + .html).
  - `HKCU\Software\RegisteredApplications` value `UraniumBrowser` pointing
    at that Capabilities key.
- It never touches the protected `UserChoice` keys and never forces
  itself as default.

The uninstaller removes exactly the above. User data is only deleted if
you explicitly say yes at its prompt.

## Building the installer (for developers)

Prerequisites: NSIS 3 (`makensis`), Python 3 with Pillow (only to
regenerate the icon/bitmaps), and a current Windows payload in
`dist/UraniumBrowser-win32-x64/` (Electron win32 runtime with the app in
`resources/app`).

```sh
cd goose-chrome
# 1. Refresh the payload app from source
APP=dist/UraniumBrowser-win32-x64/resources/app
cp main.js renderer.js index.html style.css icons.js inject.js mail.js \
   blocklist.js preload-shell.js preload-tab.js package.json icon.png \
   README.md FEATURES.md "$APP/"
for d in pages vendor extensions-builtin; do
  rsync -a --delete "$d/" "$APP/$d/"
done

# 2. Regenerate icon + wizard bitmaps from icon.png (only when it changes)
python3 installer/make-assets.py

# 3. Build the installer -> dist/UraniumBrowser-Setup.exe
makensis installer/uranium-browser.nsi
```

The version is the `VERSION` define at the top of
`installer/uranium-browser.nsi`; keep it in sync with `package.json`, or
override per build: `makensis -DVERSION=3.3.0 installer/uranium-browser.nsi`.

Notes:

- LZMA solid compression; the ~400 MB payload compresses to roughly the
  size of the portable zip. Building takes a few minutes.
- `INSTALL.txt` (the portable-zip readme inside the payload folder) is
  excluded from the installer.
- There is no `.msi`: NSIS `.exe` covers per-user install, silent mode and
  default-browser registration; an MSI would need WiX and per-machine
  authoring for no user-visible gain.
- The installer and `UraniumBrowser.exe` are unsigned. Signing both with an
  Authenticode certificate is the only way to remove the SmartScreen
  warning; the NSIS script needs no changes for that (sign the output,
  and ideally sign `Uninstall.exe` via a `!finalize` step).

## Files in this directory

- `uranium-browser.nsi` - the installer script (MUI2 wizard).
- `LICENCE.txt` - licence page text: MIT for Uranium Browser, plus notices
  for Electron/Chromium, uBlock Origin (GPL-3.0), Dark Reader (MIT) and
  the bundled QR library (MIT).
- `uranium-browser.ico` - multi-size icon (16-256 px) generated from
  `../icon.png`.
- `welcome.bmp` / `header.bmp` - wizard branding bitmaps.
- `make-assets.py` - regenerates the .ico and bitmaps from `../icon.png`.
- `README-installer.md` - this file.
