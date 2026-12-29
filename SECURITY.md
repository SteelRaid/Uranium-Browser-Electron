# Security policy

## Supported versions

Only the latest release is supported with security fixes. Uranium is
a small project; there are no long-term-support branches.

| Version | Supported |
|---|---|
| 4.0.x (latest) | Yes |
| 3.4 and earlier (Goose Browser) | No -- please upgrade |

## Reporting a vulnerability

Please do not report security vulnerabilities in public issues.

Preferred: use GitHub's private vulnerability reporting for this
repository (the "Report a vulnerability" option under the Security
tab), if enabled. If that is not available, open a minimal public
issue saying only that you have a security report and asking a
maintainer to contact you -- without technical details -- and wait for
a private channel.

Include, privately: the affected version, your operating system,
steps to reproduce, and the impact you believe it has. A proof of
concept is welcome; please do not access other people's data or
accounts while testing.

You can expect an acknowledgement as soon as a maintainer is able;
this is a volunteer project, so please allow reasonable time before
public disclosure, and coordinate disclosure timing with the
maintainers.

## Scope notes

- Uranium is an Electron shell. Vulnerabilities in Chromium or
  Electron themselves should also be reported upstream
  (https://www.chromium.org/Home/chromium-security/reporting-security-bugs/
  and https://github.com/electron/electron/security); updating the
  pinned Electron version is how such fixes reach Uranium.
- Bundled uBlock Origin and Dark Reader are unmodified upstream
  releases; report issues in them to their own projects
  (see NOTICE.md), unless the issue is in how Uranium loads them.
- Builds are currently unsigned; always download from the official
  GitHub Releases page and verify the published SHA-256 hash when one
  is provided. A SmartScreen warning alone is expected for unsigned
  builds and is not itself a vulnerability report.
- Known, documented limits (extension API subset, no Widevine, Google
  sign-in possibly blocked, uBlock Origin dashboard blank in Electron)
  are listed in FEATURES.md and are not security vulnerabilities.
