# Changelog

All notable changes to ST Download Manager are documented here.
Version numbers follow `package.json` (the single source of truth).

## [0.1.18] — 2026-12-30

Progress window details toggle fixed. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **Hide details really hides:** clicking "Hide details" in the
  progress window now removes the connections box completely.
  It used to stay in the layout and peek at the bottom of the
  shrunken window, reachable by scrolling, because the flex rule
  outranked the hidden rule. Show details brings it back fully.
- Everything else is unchanged, including the Google Drive and
  Gofile fixes from v0.1.17/v0.1.16.

## [0.1.17] — 2026-12-30

Google Drive links download properly. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **Google Drive links work:** a `drive.google.com/file/d/…/view`
  share link, an `open?id=` / `uc?id=` link, or a
  `drive.usercontent.google.com/download` link now resolves to the
  real file instead of the HTML viewer page. The engine follows
  Drive's virus-scan confirm form (confirm + uuid) for large files,
  takes the real filename from Content-Disposition, and downloads
  over byte ranges with the usual connections. Pasted links and
  browser-captured downloads both work; a captured sign-in cookie
  is forwarded even when Drive redirects to a different host, so
  private files the user can open in the browser download too.
- **Clear Drive errors:** a private file without access, a
  quota-exceeded file, and a deleted file now fail with the real
  reason instead of saving an HTML page as the file. The HTML
  guard now covers extensionless names too, so Google's sign-in
  page can never be saved as `identifier`, `identifier.htm` or
  `identifier.bin` again; a genuine `.html` download still works.
- **Resume re-derives:** the stored download keeps the original
  Drive link, so resuming after a restart mints a fresh confirmed
  URL instead of depending on an expiring token.
- Everything else is unchanged: Gofile links, themed popups, true
  32-connection downloads, IDM-style direct interception, in-app
  auto update.

## [0.1.16] — 2026-12-30

Gofile links download properly. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **Gofile storage links work:** a `store-*.gofile.io/download/web/…`
  link no longer lands on Gofile's HTML page. The engine establishes
  the same guest session the browser download page uses (guest account
  token, website token, contents authorization) and then downloads
  the real file over byte ranges — for click-intercepted and manually
  pasted links alike. The token lives in memory only, is never saved
  or shown, and a resumed download re-authorizes by itself. A stale
  session is refreshed once automatically.
- **No fake completions:** when a server answers an HTML web page
  instead of the expected binary file, the download now fails with a
  clear message instead of saving the page under the file's name and
  reporting success.
- Everything else is unchanged: themed popups, true 32-connection
  downloads, IDM-style direct interception, in-app auto update.

## [0.1.15] — 2026-12-22

IDM-style direct interception. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **Browser download no longer starts first:** clicking a direct
  file-download link (movie, zip, exe, pdf, …), a link with a
  `download` attribute, or a link whose query string names the file is
  now stopped in the page before the browser creates any download and
  handed straight to ST Download Manager. Proven in real Chromium
  with the unpacked extension: no browser download is created and the
  browser never requests the file.
- **Nothing is ever lost:** links the extension cannot know about in
  advance (POST-generated files, opaque attachment URLs, blob/JS
  downloads) keep the previous pause → handoff → cancel fallback, and
  if the desktop app is not running or rejects a directly intercepted
  click, the browser downloads the file itself instead.
- Normal page links, images, Ctrl/Cmd/Shift/middle clicks, incognito
  windows and `.crx` packages are never intercepted; turning the
  popup's intercept toggle off restores plain browser downloads.
- Authenticated same-site direct links keep working: the login cookie
  the page's own requests already carried is sent through the same
  header channel captured request headers already used (memory only,
  never logged or stored). No new permission is requested, so the
  installed extension updates in place without being disabled.

## [0.1.14] — 2026-12-22

Two changes only: popups match the software UI, and 32-connection
downloads are truly working on more servers. Everything else unchanged.
Name unchanged everywhere: **ST Download Manager**, extension
**ST Download Manager Integration**.

- **Every popup matches the software UI:** duplicate, remove, delete-file
  and remove-completed confirms, history/browser-integration/import/export
  messages, the progress-window close choice, updater prompts and the row
  context menu are now drawn in-app with the app's own theme (dark and
  light) instead of ordinary native popups. Same texts, same OK/Cancel,
  Esc and Enter behaviour. Only the operating system's own surfaces stay
  native: folder/file pickers, tray menu, Windows notifications and the
  fatal could-not-start error if no window can be created.
- **32 connections, proven and hardened:** a local range server counting
  connections server-side confirms 32 simultaneous range transfers with a
  correct file hash. Fixes for servers where 32 silently dropped to 1 or
  failed: HEAD without `Accept-Ranges` (range support now verified with a
  1-byte request), servers capping each range response, connection-limit
  429/503 without Retry-After, and stalled/dribbling segments (retried
  from bytes on disk; a low speed limit no longer kills healthy paced
  connections). The connection count shown is always the real one.
- **Regression tests:** themed-popup inventory test (no native popup call
  sites remain outside the fatal-startup exception) and a 17-test
  server-side concurrency suite; the new tests fail on the old code for
  the server behaviours fixed above.

## [0.1.13] — 2026-12-19

Urgent regression fix for 0.1.12. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **Downloads start again:** 0.1.12's YouTube-picker change read an
  undeclared `chosenFormat` variable on every Download File Info submit, so
  normal downloads failed with "chosenFormat is not defined" and never
  started. It is now declared and reset on each submit, so a YouTube
  quality/audio choice also cannot leak into a later normal download.
- **No more self-duplicate prompt:** a browser-intercepted download being
  reviewed counted as a duplicate of itself and asked "Add it again
  anyway?" before starting. The item under review is now excluded from the
  duplicate check; genuinely separate duplicates still ask.
- **Regression tests:** the real add-form submit handler is now executed in
  the test suite for normal, review, YouTube, playlist, duplicate and
  no-leak flows (fails on the 0.1.12 code with the exact error), and a
  no-undef scan over renderer/extension/desktop/core is clean.

## [0.1.12] — 2026-12-19

Total bug-fix release after a full A-to-Z audit. Name unchanged everywhere:
**ST Download Manager**, extension **ST Download Manager Integration**.

- **White rows truly fixed:** the dark-theme connections table even rows were
  white with near-white text because the light zebra rule outranked the dark
  rule in the real CSS cascade. Fixed by specificity, and the theme test now
  computes the actual cascade winner (it fails on the 0.1.11 CSS). Every
  surface was audited in both themes: contrast, hover/selected states, toast,
  marquee, theme toggle, dialogs, quality picker, extension popup.
- **UI bugs:** checksum tab now opens; category folders append instead of
  replacing the save folder; Archives auto-category works; wildcard ranges
  keep direction and cap at 100; hash button cannot double-run; playlist and
  quality dialogs no longer hang on Esc; progress window no longer steals
  focus in the background and asks before closing an unfinished download;
  extended settings load from every entry point.
- **YouTube picker works:** the chosen quality/audio is now actually passed
  to the engine (`height:<h>` / `audio` selectors), including review downloads.
- **Engine:** direct MP3 conversion no longer fails its own size check; gzip
  HLS segments/playlists are refused instead of saved as video; SABR short
  tracks are rechecked and retried, redirects stay on googlevideo.com; SSRF
  ranges completed with DNS pinning; size caps apply to unknown-length
  bodies; ffmpeg honours cancel with a timeout; corrupt history restores
  from backup instead of bricking startup; no empty file under the final
  name; speed limit is shared across YouTube jobs.
- **Extension/native host:** live extension IDs always win over tombstones
  (native-host "forbidden" cannot recur that way); failed browser-cancel
  resumes the browser copy; same-URL different-name downloads both arrive;
  invalid bridge files fall through; one browser's failure no longer blocks
  the rest; Opera GX supported; extension version handshake enforced;
  incognito and .crx downloads are never intercepted; HLS choices stay
  visible with reasons; authorization retention tightened.
- **Updater:** launch check added; single-flight installs into a private
  temp folder; portable builds update with the portable exe; NSIS gets
  `--updated`; a failed installer start no longer quits the app; body-stall
  timeouts; the dead electron-updater path is removed.
- **Packaging:** release is drafted, assets uploaded, then published, so the
  updater never sees a latest tag with missing files; yt-dlp hash in
  THIRD-PARTY.md matches the shipped binary and CI asserts it; duplicate
  packaged copies removed; version bump covers every copy.

## [0.1.11] — 2026-12-12

- **Dark theme text is readable everywhere:** the connections table in the
  progress window kept a hardcoded white background while dark-theme text is
  near-white, so the rows were white-on-white. Every surface that hardcoded
  a light background (connections table, completed panel, progress track,
  dialogs, inputs, buttons, main table, status bar and more) now has a dark
  counterpart with contrast-checked text, inline styles use theme variables,
  and the extension popup follows the system dark scheme. Light theme is
  unchanged in look, with explicit dark text on the connections table.
- **Check for Updates always works, in-app:** the update check no longer
  uses the GitHub API, whose unauthenticated rate limit made it fail with
  "GitHub Releases returned an unexpected response" after a few checks. It
  now reads the latest tag from the `releases/latest` redirect on
  github.com (no API quota involved) and builds the deterministic Setup and
  `SHA256SUMS.txt` URLs from the tag. The repository address is
  `swaptechbd/ST-Download-Manager` everywhere. Updating downloads the Setup
  installer inside the app with progress shown, verifies its SHA-256
  (fail-closed), then installs — no manual download from the browser.

## [0.1.10] — 2026-12-12

- **Browser downloads are actually caught (native-host "forbidden" fixed):**
  Chrome and Opera share one native-host manifest, but it was pruned after
  each browser's scan — an Opera folder without the extension wiped Chrome's
  extension ID from `allowed_origins`, so Chrome answered "Access to the
  specified native messaging host is forbidden" and kept the download in the
  browser even though the dialog said "Chrome connected". The shared manifest
  is now synced once to the union of Chrome+Opera extension IDs, and an ID is
  only removed on positive proof (uninstall tombstone or a positively
  identified old-name extension) — an inconclusive scan never removes access.
  Custom profile folder names are scanned too, truncated profile manifests
  still auto-match, and the dialog now shows the registered extension ID and
  version it verified in the final manifest. Intercept stays ON by default:
  browser download → pause → native host → desktop bridge → browser download
  cancelled; it only resumes in the browser if the desktop rejects it.
- **Auto-update works:** release artifacts are now named with dots
  (`ST.Download.Manager-Setup.exe`, `ST.Download.Manager-Windows-<version>.exe`)
  so `SHA256SUMS.txt` entries match the GitHub asset names exactly — before,
  GitHub renamed spaces to dots on upload and the updater's exact-name lookup
  failed with "SHA256SUMS.txt has no entry for the installer". The updater now
  selects the Setup installer explicitly (never the portable exe), tolerates
  spaced/dotted checksum names for older releases, and still fails closed on
  a hash mismatch. The Setup exe also sorts before the portable exe, so even
  the old v0.1.8 updater (first `.exe` + exact checksum name) can auto-update
  to this release.

## [0.1.9] — 2026-12-12

- **Browser downloads are caught automatically:** interception is now ON by
  default, like a download manager should be. Older builds silently wrote
  `interceptDownloads:false` on install, so downloads started in the browser
  even though the app said "Chrome connected". Existing users who never
  toggled the popup checkbox are migrated to ON; only an explicit popup
  opt-out (`interceptDownloadsUserSet`) keeps downloads in the browser.
  The popup hint and the Browser integration dialog now say this plainly.
  Handoff is unchanged: pause, desktop accepts, then cancel — and resume
  in the browser if the desktop rejects.

## [0.1.8] — 2026-12-12

Hotfix: v0.1.7 would not start on Windows.

- **Startup crash fixed:** `NativeHostLauncher.cs` was checked out with CRLF
  line endings on Windows, so its SHA-256 no longer matched the shipped LF
  hash and `prepareNativeHost` threw before the window opened. The source is
  now pinned to LF in `.gitattributes`, the hash check normalizes line
  endings, and CI compiles and ships a prebuilt `native-host.exe` so no
  runtime compile is needed.
- **Native host can reach the desktop again:** the app writes `bridge.json`
  in its userData folder, but the native host looked for it under
  `~/.ST Download Manager`, so extension downloads never reached the running
  app. The app now records the exact bridge path in `desktop-launch.json`
  and the native host tries that, then `%APPDATA%`, then the legacy folder.
- **Integration failure no longer blocks startup:** if browser-integration
  setup fails for any reason, the app still opens with a warning and
  downloads keep working; integration stays degraded until it succeeds.
- **Existing extension auto-matches:** if "ST Download Manager Integration"
  is already installed in Chrome/Edge/Brave/Firefox (any version, any
  folder), the app recognizes it by identity and registers it with the
  native host automatically — no need to load it again. The app also
  overwrites its extension folder with the new version's files on start,
  and the extension reloads itself once when it sees a newer desktop, so
  an already-installed extension updates itself to match. An older extension
  under a different name is never matched; remove that one first.
- **Extension identity:** the extension is "ST Download Manager Integration"
  v0.1.8 everywhere; remaining old-name references in the installer, docs and
  user-agent are renamed. Remove any older extension with a different name
  from your browser, then load the included extension folder again.

## [0.1.7] — 2026-12-11

Security and reliability release. Every issue found in the full A-Z audit
of v0.1.6 is fixed.

### Security

- **Updater verified (C1, C2):** one updater only, driven by
  `desktop/updater.cjs`. Updates are downloaded over HTTPS only (max
  5 redirects, 512 MB cap), the file name is validated against path
  traversal, and the installer is checked against the release's published
  `SHA256SUMS.txt` — a missing or mismatched checksum aborts the update.
  Downgrades are rejected by semver comparison. All update sources now
  point at `codewithriyad/ST-Download-Manager`.
- **No fake video on mux failure (C5):** the `lavfi` blue-frame fallback
  is removed. If remux and re-encode both fail, the real ffmpeg error is
  thrown and partial output is deleted.
- **Download integrity (C7):** `assemble()` verifies part sizes add up to
  the expected total, and server-provided `Content-MD5` / `x-goog-hash`
  values are checked when present.
- **HLS resume (C6):** each segment's expected size is recorded; a
  truncated segment is re-downloaded instead of being treated as done.
- **SSRF protection (H1):** download, HLS and SABR URLs are resolved and
  loopback / private / CGNAT / link-local / IPv6-ULA hosts are blocked,
  on every redirect.
- **yt-dlp hardened (H4, H5):** video URLs must be public http(s), with a
  timeout, a stdout cap, and the real error surfaced. The
  `--no-check-certificates` helper is deleted.
- **HTML injection (H9):** release and playlist titles are inserted with
  `textContent`/DOM, not `innerHTML`.
- **Extension credentials (H12, H13):** headers are kept only for
  media/downloadable URLs, and SABR session bodies stay in worker memory.
- **Browser registration (H15, H16):** unpacked-extension detection no
  longer trusts a name/string alone — an unpacked copy only counts when
  its background script is byte-identical to the shipped one. The
  extension's native host is now `com.swaptech.stdownloadmanager`
  (it was `com.awesome.downloader`, which the desktop never registered,
  so native messages could not reach the desktop at all).
  `allowed_origins` is rewritten on every rescan to exactly the
  extensions currently installed, and the manual
  `register-native-host.ps1` script writes the same host name, the same
  AppData location and exactly one origin.

### Fixed

- **Broken buttons (C3, C4):** Open / Open-folder / Checksum now have
  real IPC handlers (path confined to the download folder, algorithm
  allowlist `sha256|sha1|md5`); "Open extensions page" works via the new
  `openExtensions()` in `browser-setup.cjs`.
- **Firefox identity (C8):** one canonical add-on ID,
  `st-download-manager@swaptechbd.com`, shared by the Firefox manifest,
  the desktop registration code and its test — Firefox discovery now
  works.
- **Updater honesty (H7):** a failed update check reports "could not
  check for updates" instead of claiming "up to date".
- **Resume after restart (H2):** SABR/auth downloads that cannot survive
  a restart are marked non-resumable instead of silently failing with 403.
- **Chunk writes (H3):** `downloadUnranged()` and SABR use `out.write()`
  per chunk (was `writeFile()`), with a multi-chunk regression test.
- **Speed limit (M1):** the global throttle now applies to SABR too.
- **Atomic assembly (M2):** downloads assemble to a temp file with
  `fsync` + rename, with a free-space check first.
- **Paired resume (M3), SABR retry (M4):** paired tracks resume from
  their ranges; SABR no longer wipes its parts directory and retries.
- **Stall watchdog (M5):** 120 s inactivity watchdog on transfers; the
  YouTube path now has a 2 h timeout instead of none. The watchdog
  timers are ref'd (not `unref`'d): an unref'd timer let the event loop
  drain before a stalled stream could fail, which cancelled the M5/M6
  tests on Windows CI — a stalled transfer now deterministically fails
  instead of hanging or being cancelled.
- **Size cap (M6):** 1 TiB hard cap plus free-space checks.
- **403 handling (M7):** only 429/503 with `Retry-After` count as a
  capacity signal; the connection limit now expires after 60 s.
  Capacity failures propagate to the coordinator instead of being
  retried silently per segment: several failures restart the download
  once as a single connection after the requested delay, a single
  failed segment is retried on its own, and a server that refuses
  every segment waits out the delay (still cancellable) before the
  single-connection restart. Long cooldowns (> 60 s) still stop
  immediately with the requested wait time.
- **History checkpoint (M9):** `persist()` creates its directory
  first, so shutting down after the data folder was removed no longer
  crashes.
- **Duplicate downloads (M8):** the duplicate check is wired into the
  add form; wildcard expansion runs on submit.
- **Corrupt history (M9):** a corrupt `downloads.json` recovers from
  `.bak`, or is quarantined; data lives in the OS app-data folder with
  migration from the old `~/.ST Download Manager` location.
- **File names (M10):** validated (illegal characters, reserved names,
  trailing dot/space, length).
- **Scheduler (M11):** Start Queue no longer starts scheduled items.
- **Dark theme (M13):** real `[data-theme="dark"]` rules in `styles.css`.
- **Categories (M14):** "Audio" everywhere.
- **Settings that did nothing (H8):** prevent-sleep, completion chime and
  the video-quality picker are wired through preload → IPC → engine;
  auto-shutdown, auto-cleanup, verify-integrity and show-completed were
  removed from the UI instead of pretending to work.
- **Extension defaults and detection (M16–M22, L7–L12):** intercept is
  off by default everywhere; live/encrypted HLS is labelled, not offered
  as downloadable; "download this video" shows only that video's media;
  the popup shows labelled SABR formats like the in-page menu; VP9/AV1/
  WebM and non-default audio tracks are included; errors are friendly
  and consistent.
- **Registration robustness (H10, H11):** the 15 s poll runs only while
  the integration dialog is open; native-host and Firefox manifest files
  are verified before registry writes; `.bak` files are pruned to the
  newest 3; `NativeHostLauncher.cs` is hash-checked before compiling.

### Release / docs / CI

- One version everywhere (H6, R8): `0.1.7` in `package.json`,
  `package-lock.json` and both extension manifests; `npm run bump`
  (`update_version.py`) now updates all of them and fails loudly.
- README download link fixed (R1) — it pointed at a broken
  `Swap Tech/...` URL for a 5-versions-old tag; it now points directly
  at the v0.1.7 installer.
- Documentation rebranded (R6): `INSTALL.md`, `PRIVACY.md`,
  `CHROME-WEB-STORE.md` and `integration/README.md` no longer say
  "Awesome Downloader"; contributor issue links point at the real repo.
- `appId` is now `com.swaptech.stdownloadmanager` (R10); the duplicate
  unreferenced `bin/yt-dlp.exe` (23 MB) is removed — runtime uses
  `tools/yt-dlp.exe`; test files (`*.test.cjs`) no longer ship inside
  the packaged app. Dead scripts `change_credits.py` and
  `rename_project.py` and the stray empty `node` /
  `st-download-manager@0.1.0` entries are deleted (R9).
- CI (R3, R4, R5): the build workflow runs `npm ci` and `npm test`
  before building and no longer uploads artifacts from failed builds;
  the release workflow verifies the tag matches `package.json`, builds
  the NSIS installer and the portable executable, and publishes both
  with a combined `SHA256SUMS.txt`.
- Builds are unsigned (no code-signing certificate); the installer
  states this in the README.

## [0.1.6] — 2026-12-05

- Windows installer (NSIS) with SHA-256 checksum file.
- Extension / desktop version sync fixes; Windows tests green.
