# Contributing to Uranium Browser

Thanks for helping. Uranium is a small open-source Electron browser
shell; contributions of code, bug reports, documentation, and testing
on real hardware (especially low-RAM Windows PCs and varied GPUs) are
all valuable.

## Before you start

- Read [FEATURES.md](FEATURES.md). It is an honest audit: features are
  marked Done, Partial, or Impossible here, with reasons. If your idea
  is already listed as Impossible (Google Sync, Web Store one-click,
  Widevine, Cast, bundled proprietary VPNs, Tor mode), a pull request
  cannot change that without the missing service or licence -- but
  improving a Partial row is very welcome.
- Check existing issues to avoid duplicates.
- For security problems, do not open a public issue; follow
  [SECURITY.md](SECURITY.md).

## Development setup

Requires Node.js and npm. Electron is pinned in `package.json`.

```sh
git clone <this-repository-url>
cd uranium-browser
npm install
npm start
```

Run the headless test suite before and after your change:

```sh
npm test
```

Please state the test result (pass count) in your pull request, and
say plainly what you could not test -- for example "headless Linux
only, not run on Windows" is useful information, not a failure.

## Guidelines

- Keep the shell fast and light: prefer transform/opacity animations,
  avoid idle CPU work, throttle page injection, and respect Lite mode
  and reduced-motion settings. Low-RAM machines are a target, not an
  afterthought.
- No emojis in the UI or docs; use the SVG icon set in `icons.js`.
- Be honest in UI copy and docs: do not add claims the code cannot
  back up (speed, memory, privacy, or compatibility superlatives).
- Do not bundle proprietary software or scrape extension stores.
  Third-party code needs a compatible licence, its licence text kept
  in place, and an entry in [NOTICE.md](NOTICE.md). Note that uBlock
  Origin is GPL-3.0 and kept as a separate component; do not copy its
  code into Uranium's MIT-licensed source.
- Never commit profiles, user data, passwords, tokens, `.env` files,
  build output, or release archives. `.gitignore` covers the common
  cases; check `git status` before committing.
- Match the existing code style of the file you are editing. Small,
  focused pull requests are easier to review than large mixed ones.
- If you change behaviour, update FEATURES.md (and CHANGELOG.md under
  Unreleased) in the same pull request, and recount the audit totals
  if you add or change rows.

## Reporting bugs

Use the bug report template. Include your Uranium version, operating
system, RAM/GPU if it is a performance or rendering issue, steps to
reproduce, and what you expected. Screenshots help a lot. For blank
window or GPU problems, mention whether GPU safe mode or the recovery
shortcut helped, and include `uranium://perf` numbers if you have them.

## Licence of contributions

By contributing, you agree that your contribution is licensed under
the MIT licence (see [LICENSE](LICENSE)), except for third-party
components you add with their own licences as described above.
