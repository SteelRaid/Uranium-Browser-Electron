; Uranium Browser - Windows installer (NSIS 3, MUI2)
; =====================================================================
; Per-user install by default: no administrator rights required.
;   Default location : %LOCALAPPDATA%\Programs\UraniumBrowser
;   Registry         : HKCU only (uninstall entry, App Paths, and
;                      default-browser registration - see below)
;   Silent install   : UraniumBrowser-Setup.exe /S [/D=C:\path\to\dir]
;                      (/D must be the last argument, unquoted)
;   Silent uninstall : Uninstall.exe /S   (keeps user data)
;
; Build (from the goose-chrome directory, payload must be current):
;   makensis installer/uranium-browser.nsi
; Version comes from package.json; keep the define below in sync, or
; override at build time:  makensis -DVERSION=4.0.0 installer/uranium-browser.nsi
;
; Default-browser registration: this installer registers Uranium Browser
; under HKCU\Software\Clients\StartMenuInternet + RegisteredApplications
; with http/https URL associations and .htm/.html file associations
; (ProgId UraniumBrowserHTML). Windows 10/11 deliberately does NOT let an
; installer make itself the default: the user must confirm in
; Settings > Apps > Default apps. The protected UserChoice keys are
; never touched.
;
; The installer is unsigned (no code-signing certificate), so Windows
; SmartScreen will warn on first run. That is expected; see
; installer/README-installer.md.

Unicode True

!ifndef VERSION
  !define VERSION "4.0.0"          ; keep in sync with ../package.json
!endif
!define APPNAME "Uranium Browser"
!define APPNAME_NOSPACE "UraniumBrowser"
!define PUBLISHER "Uranium Browser contributors"
!define EXENAME "UraniumBrowser.exe"
!define PROGID "UraniumBrowserHTML"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPNAME_NOSPACE}"
!define PAYLOAD "..\dist\UraniumBrowser-win32-x64"

Name "${APPNAME}"
Caption "${APPNAME} ${VERSION} Setup"
OutFile "..\dist\UraniumBrowser-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\${APPNAME_NOSPACE}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
BrandingText "${APPNAME} ${VERSION} - per-user install, no admin required"
ShowInstDetails show
ShowUninstDetails show

; Version information shown in Explorer > Properties > Details
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}.0"
VIAddVersionKey "FileDescription" "${APPNAME} Setup"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "MIT License - see LICENCE.txt"
VIAddVersionKey "OriginalFilename" "UraniumBrowser-Setup.exe"
VIAddVersionKey "InternalName" "UraniumBrowser-Setup"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

; ---------------------------------------------------------------------
; Interface
; ---------------------------------------------------------------------
!define MUI_ICON "uranium-browser.ico"
!define MUI_UNICON "uranium-browser.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "header.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "header.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "welcome.bmp"
!define MUI_ABORTWARNING
!define MUI_ABORTWARNING_TEXT "Quit ${APPNAME} Setup? Nothing will be installed."

!define MUI_WELCOMEPAGE_TITLE "Welcome to ${APPNAME} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "This wizard installs ${APPNAME} for your Windows user account only. No administrator password is needed.$\r$\n$\r$\n${APPNAME} is a fast, private, Chrome-like browser built on the Chromium engine (via Electron), with built-in uBlock Origin and Dark Reader, extensions, privacy and networking controls, and no account or tracking.$\r$\n$\r$\nYour existing profile, bookmarks and settings are kept when upgrading.$\r$\n$\r$\nClick Next to continue."

!define MUI_LICENSEPAGE_TEXT_TOP "Please review the licence and third-party notices before installing ${APPNAME}."
!define MUI_LICENSEPAGE_BUTTON "I Agree"

!define MUI_DIRECTORYPAGE_TEXT_TOP "Setup will install ${APPNAME} in the folder below. The default is a per-user folder, so no administrator rights are needed. If you choose a protected folder such as Program Files, run Setup as administrator instead. Click Install to begin."
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryLeave

; Finish page: Run checkbox + desktop-shortcut checkbox (the MUI2
; "show readme" checkbox is repurposed to create the shortcut).
!define MUI_FINISHPAGE_TITLE "${APPNAME} is installed"
!define MUI_FINISHPAGE_TEXT "Setup has finished installing ${APPNAME} ${VERSION}.$\r$\n$\r$\nMake it your default browser: open Windows Settings > Apps > Default apps, search for ${APPNAME}, and set it for HTTP, HTTPS, .htm and .html. Windows requires you to confirm this yourself - no installer is allowed to set it for you.$\r$\n$\r$\nClick Finish to close Setup."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_RUN_TEXT "Run ${APPNAME} now"
!define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\resources\app\README.md"
!define MUI_FINISHPAGE_SHOWREADME_TEXT "Create a desktop shortcut"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"

; ---------------------------------------------------------------------
; Pages
; ---------------------------------------------------------------------
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "LICENCE.txt"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

; Uninstaller finish page gets its own wording.
!ifdef MUI_FINISHPAGE_TITLE
  !undef MUI_FINISHPAGE_TITLE
!endif
!ifdef MUI_FINISHPAGE_TEXT
  !undef MUI_FINISHPAGE_TEXT
!endif
!define MUI_FINISHPAGE_TITLE "${APPNAME} has been removed"
!define MUI_FINISHPAGE_TEXT "${APPNAME} and its shortcuts and registration have been removed from this user account.$\r$\n$\r$\nIf ${APPNAME} was your default browser, pick a new one in Windows Settings > Apps > Default apps.$\r$\n$\r$\nClick Finish to close."

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; ---------------------------------------------------------------------
; Helpers
; ---------------------------------------------------------------------

; Refuse to install over a running copy (its files are locked) and give
; a clear way out. Also fires when the folder is not writable, e.g. a
; Program Files install attempted without administrator rights.
!macro CheckNotRunning
  CheckRunningLoop:
    IfFileExists "$INSTDIR\${EXENAME}" 0 CheckRunningDone
    ClearErrors
    FileOpen $R9 "$INSTDIR\${EXENAME}" a
    ${If} ${Errors}
      ${If} ${Silent}
        DetailPrint "${APPNAME} is running or $INSTDIR is not writable. Aborting."
        SetErrorLevel 2
        Quit
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${APPNAME} appears to be running, or its install folder is not writable.$\r$\n$\r$\nClose all ${APPNAME} windows, then click Retry. If you previously installed into Program Files, run Setup as administrator instead." \
        IDRETRY CheckRunningLoop
      SetErrorLevel 2
      Quit
    ${EndIf}
    FileClose $R9
  CheckRunningDone:
!macroend

Function .onInit
  SetShellVarContext current
FunctionEnd

; Keep the Next button disabled for obviously unsafe locations.
Function .onVerifyInstDir
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3                       ; drive root, e.g. C: plus backslash
    Abort
  ${EndIf}
  ${If} $INSTDIR == $WINDIR
  ${OrIf} $INSTDIR == $PROGRAMFILES
  ${OrIf} $INSTDIR == $PROGRAMFILES64
  ${OrIf} $INSTDIR == $LOCALAPPDATA
  ${OrIf} $INSTDIR == $APPDATA
    Abort
  ${EndIf}
FunctionEnd

; Directory page: fail gracefully (stay on the page, explain) when the
; chosen folder cannot be written without administrator rights.
Function DirectoryLeave
  CreateDirectory "$INSTDIR"
  ClearErrors
  FileOpen $0 "$INSTDIR\.uranium-write-test" w
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "Setup cannot write to:$\r$\n$INSTDIR$\r$\n$\r$\nThat folder needs administrator rights. Either pick a per-user folder (the default is $LOCALAPPDATA\Programs\${APPNAME_NOSPACE}), or close Setup and run it as administrator."
    Abort
  ${EndIf}
  FileClose $0
  Delete "$INSTDIR\.uranium-write-test"
FunctionEnd

Function CreateDesktopShortcut
  CreateShortcut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${EXENAME}" "" \
    "$INSTDIR\${EXENAME}" 0
FunctionEnd

; ---------------------------------------------------------------------
; Install
; ---------------------------------------------------------------------
Section "Install" SecMain
  SetShellVarContext current

  ; Silent installs skip the directory page; re-check the target here.
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3
    DetailPrint "Refusing to install into a drive root: $INSTDIR"
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro CheckNotRunning

  SetOutPath "$INSTDIR"
  ; Whole Electron payload. INSTALL.txt is the portable-zip readme and
  ; would be misleading here, so it is excluded.
  File /r /x "INSTALL.txt" "${PAYLOAD}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; --- Shortcuts: Start Menu folder (app + uninstaller) -------------
  CreateDirectory "$SMPROGRAMS\${APPNAME}"
  CreateShortcut "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk" \
    "$INSTDIR\${EXENAME}" "" "$INSTDIR\${EXENAME}" 0
  CreateShortcut "$SMPROGRAMS\${APPNAME}\Uninstall ${APPNAME}.lnk" \
    "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0

  ; --- Uninstall entry (Settings > Apps / Control Panel) ------------
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXENAME},0"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0

  ; --- App Paths (Run dialog / ShellExecute by name) ----------------
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${EXENAME}" \
    "" "$INSTDIR\${EXENAME}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${EXENAME}" \
    "Path" "$INSTDIR"

  ; --- Default-browser registration (per-user, HKCU) ----------------
  ; ProgId for HTML documents and http/https URLs.
  WriteRegStr HKCU "Software\Classes\${PROGID}" "" "${APPNAME} HTML Document"
  WriteRegStr HKCU "Software\Classes\${PROGID}\DefaultIcon" "" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "Software\Classes\${PROGID}\shell\open\command" "" \
    '"$INSTDIR\${EXENAME}" "%1"'
  WriteRegStr HKCU "Software\Classes\${PROGID}\shell\open" "FriendlyAppName" "${APPNAME}"
  ; Offer Uranium in "Open with" for .htm/.html without forcing a default.
  WriteRegStr HKCU "Software\Classes\.htm\OpenWithProgids" "${PROGID}" ""
  WriteRegStr HKCU "Software\Classes\.html\OpenWithProgids" "${PROGID}" ""

  ; StartMenuInternet client + Capabilities (what Default apps reads).
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}" \
    "" "${APPNAME}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\DefaultIcon" \
    "" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\shell\open\command" \
    "" '"$INSTDIR\${EXENAME}"'
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities" \
    "ApplicationName" "${APPNAME}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities" \
    "ApplicationDescription" "A fast, private, Chrome-like browser on the Chromium engine, with built-in uBlock Origin and Dark Reader."
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities" \
    "ApplicationIcon" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities\URLAssociations" \
    "http" "${PROGID}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities\URLAssociations" \
    "https" "${PROGID}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities\FileAssociations" \
    ".htm" "${PROGID}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities\FileAssociations" \
    ".html" "${PROGID}"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities\StartMenu" \
    "StartMenuInternet" "${APPNAME_NOSPACE}"

  ; RegisteredApplications points Windows at the Capabilities key.
  WriteRegStr HKCU "Software\RegisteredApplications" "${APPNAME_NOSPACE}" \
    "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}\Capabilities"

  DetailPrint "${APPNAME} ${VERSION} installed to $INSTDIR"
  DetailPrint "To make it the default browser: Settings > Apps > Default apps > ${APPNAME}."
SectionEnd

; ---------------------------------------------------------------------
; Uninstall
; ---------------------------------------------------------------------
Function un.onInit
  SetShellVarContext current
  !insertmacro CheckNotRunning
FunctionEnd

Section "Uninstall"
  SetShellVarContext current

  ; Shortcuts
  Delete "$DESKTOP\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}\Uninstall ${APPNAME}.lnk"
  RMDir "$SMPROGRAMS\${APPNAME}"

  ; Registry: everything the installer wrote, nothing else.
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${EXENAME}"
  DeleteRegKey HKCU "Software\Classes\${PROGID}"
  DeleteRegValue HKCU "Software\Classes\.htm\OpenWithProgids" "${PROGID}"
  DeleteRegValue HKCU "Software\Classes\.html\OpenWithProgids" "${PROGID}"
  DeleteRegKey HKCU "Software\Clients\StartMenuInternet\${APPNAME_NOSPACE}"
  DeleteRegValue HKCU "Software\RegisteredApplications" "${APPNAME_NOSPACE}"

  ; Install folder. Guard against a bogus $INSTDIR (drive root or a
  ; folder that does not look like a Uranium install) before any
  ; recursive delete.
  StrLen $0 "$INSTDIR"
  ${If} $0 > 3
  ${AndIf} ${FileExists} "$INSTDIR\${EXENAME}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\app\package.json"
    RMDir /r "$INSTDIR"
  ${Else}
    DetailPrint "Skipping folder removal: $INSTDIR does not look like a ${APPNAME} install."
    Delete "$INSTDIR\Uninstall.exe"
  ${EndIf}

  ; User data: ask, default No. Silent uninstall always keeps it.
  ; Electron userData for this app is %APPDATA%\Uranium Browser
  ; (app.setName in main.js); %APPDATA%\goose-chrome is the package-name
  ; fallback, removed too when the user opts in.
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
      "Also delete your ${APPNAME} user data?$\r$\n$\r$\n$APPDATA\${APPNAME}$\r$\n$\r$\nThis removes bookmarks, history, passwords, settings and extensions. Choose No to keep it for a future reinstall." \
      IDNO KeepUserData
    RMDir /r "$APPDATA\${APPNAME}"
    RMDir /r "$APPDATA\goose-chrome"
    RMDir /r "$APPDATA\Goose Browser"
    KeepUserData:
  ${EndIf}
SectionEnd
