// ST Download Manager — update handling.
// Single source of truth for the release repository (C2/H6): every updater
// path in this app reads REPO from here, never a hardcoded owner/repo.
// The live path is the safe hand-rolled controller below
// (createSafeUpdateController): https-only, redirect/size limits, semver
// comparison (no downgrades), safe asset filenames, and SHA-256 verification
// against the release's SHA256SUMS.txt — fail-closed when the checksum file
// or the asset entry is missing. There is no electron-updater path.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = 'swaptechbd/ST-Download-Manager';
const BRAND = 'ST Download Manager';
const SETUP_ASSET_NAME = 'ST.Download.Manager-Setup.exe';
const SUMS_ASSET_NAME = 'SHA256SUMS.txt';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;
const MAX_SUMS_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15000;
const LAUNCH_CHECK_DELAY_MS = 20000;

function noPublishedRelease(error) {
  const message = error?.message || String(error || '');
  return /unable to find latest version on github/i.test(message) || (/releases\/latest/i.test(message) && /(?:HTTPError:\s*)?(?:404|406)\b/i.test(message));
}

function friendlyUpdateError(error) {
  const message = error?.message || String(error || '');
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|offline|fetch failed/i.test(message)) return 'Could not reach GitHub Releases. Check your internet connection and try again.';
  if (/timed out/i.test(message)) return 'The update check timed out. Check your internet connection and try again.';
  const http = /HTTP\s+(\d{3})/i.exec(message);
  if (http) return `GitHub Releases returned HTTP ${http[1]}. Please try again later.`;
  return 'GitHub Releases returned an unexpected response. Please try again later.';
}

// --- semver comparison (no downgrades: only a strictly newer version counts) ---
function parseVersion(value) {
  const clean = String(value || '').trim().replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(clean);
  if (!match) return null;
  return [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)];
}
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1; }
  return 0;
}
function isNewerVersion(remote, current) { return compareVersions(remote, current) > 0; }

// --- safe asset filenames: no separators, no "..", must be a plain .exe name ---
function sanitizeAssetName(name) {
  if (typeof name !== 'string') return null;
  const base = name.trim();
  if (!base || base !== path.win32.basename(base) || base !== path.posix.basename(base)) return null;
  if (base.includes('/') || base.includes('\\') || base.includes('..')) return null;
  if (!/\.exe$/i.test(base) || base.length > 200) return null;
  return base;
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m) map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

// GitHub renames spaces in uploaded asset names to dots, while older
// SHA256SUMS.txt files listed the local (spaced) file name. Treat names that
// differ only by spaces/dots as the same file so those releases still verify;
// the hash itself must still match exactly (fail-closed below).
function normalizeAssetName(name) {
  return String(name || '').trim().toLowerCase().replace(/[\s.]+/g, '.');
}
function lookupSha256(sums, name) {
  if (sums.has(name)) return sums.get(name);
  const wanted = normalizeAssetName(name);
  for (const [entry, hash] of sums) {
    if (normalizeAssetName(entry) === wanted) return hash;
  }
  return undefined;
}
function isSetupAsset(asset) {
  return Boolean(asset?.name && /setup/i.test(asset.name) && /\.exe$/i.test(asset.name) && asset.browser_download_url);
}
function selectSetupAsset(assets) {
  return (Array.isArray(assets) ? assets : []).find(isSetupAsset) || null;
}

function currentVersionOf(app) {
  try { return String(app.getVersion() || '').replace(/^v/i, '').trim(); } catch { return ''; }
}

// Fetch with redirect + size limits, https-only. Returns {status, headers, body(Buffer)}.
async function fetchLimited(url, { maxBytes, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== 'https:') throw new Error('Update downloads must use https.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(current, { headers: { 'User-Agent': BRAND, Accept: 'application/vnd.github.v3+json' }, signal: controller.signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString();
        continue;
      }
      if (!res.ok) throw new Error(`GitHub Releases responded with HTTP ${res.status}`);
      const length = Number(res.headers.get('content-length'));
      if (Number.isFinite(length) && length > maxBytes) throw new Error('The update file is larger than expected.');
      // The abort timer stays armed until the body is fully read: a CDN
      // that stalls mid-body must time out, not hang the update forever.
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('The update file is larger than expected.');
      return { status: res.status, headers: res.headers, body: buf };
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('The update check timed out.');
      throw error;
    } finally { clearTimeout(timer); }
  }
  throw new Error('Too many redirects while checking for updates.');
}

// The update check must never depend on the GitHub API: its unauthenticated
// rate limit (60/hour/IP) made "Check for Updates" fail with a misleading
// "unexpected response" after a few checks. github.com/<repo>/releases/latest
// redirects (302) to .../releases/tag/<tag> with no API quota involved, and
// the release asset names are deterministic, so the Setup + SHA256SUMS URLs
// are built from the tag alone. No api.github.com request is made at all.
function parseReleaseTag(location, base = `https://github.com/${REPO}/releases/latest`) {
  let url;
  try { url = new URL(String(location || ''), base); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
  const match = new RegExp(`^/${REPO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/releases/tag/([^/]+)/?$`, 'i').exec(url.pathname);
  if (!match) return null;
  let tag;
  try { tag = decodeURIComponent(match[1]).trim(); } catch { return null; }
  return parseVersion(tag) ? tag : null;
}
function releaseFromTag(tag) {
  const downloadBase = `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}`;
  return {
    tag,
    version: tag.replace(/^v/i, '').trim(),
    htmlUrl: `https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`,
    exeAsset: { name: SETUP_ASSET_NAME, browser_download_url: `${downloadBase}/${SETUP_ASSET_NAME}` },
    portableAsset: { name: `ST.Download.Manager-Windows-${tag.replace(/^v/i, '').trim()}.exe`, browser_download_url: `${downloadBase}/ST.Download.Manager-Windows-${tag.replace(/^v/i, '').trim()}.exe` },
    sumsAsset: { name: SUMS_ASSET_NAME, browser_download_url: `${downloadBase}/${SUMS_ASSET_NAME}` }
  };
}
async function fetchLatestRelease({ fetchImpl = fetch } = {}) {
  const latestUrl = `https://github.com/${REPO}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(latestUrl, { headers: { 'User-Agent': BRAND }, signal: controller.signal, redirect: 'manual' });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('The update check timed out.');
    throw error;
  } finally { clearTimeout(timer); }
  const location = res.headers?.get?.('location');
  const tag = parseReleaseTag(location, latestUrl) || parseReleaseTag(res.url, latestUrl);
  if (tag) return releaseFromTag(tag);
  if (!res.ok && !(res.status >= 300 && res.status < 400)) throw new Error(`GitHub Releases responded with HTTP ${res.status}`);
  throw new Error('GitHub Releases returned an unexpected response.');
}

// Download + SHA-256-verify an installer asset. Fail-closed: no SHA256SUMS
// asset, no entry for the file, or a mismatch all abort without installing.
async function downloadVerifiedInstaller({ exeAsset, sumsAsset, tempDirectory, fetchImpl = fetch, onProgress } = {}) {
  const fileName = sanitizeAssetName(exeAsset?.name);
  if (!fileName) throw new Error('This release has no installer to download. Update cancelled.');
  if (!sumsAsset?.browser_download_url) throw new Error('This release has no SHA256SUMS.txt, so the installer cannot be verified. Update cancelled.');
  const sums = parseSha256Sums((await fetchLimited(sumsAsset.browser_download_url, { maxBytes: MAX_SUMS_BYTES, fetchImpl })).body.toString('utf8'));
  const expected = lookupSha256(sums, exeAsset.name);
  if (!expected) throw new Error('SHA256SUMS.txt has no entry for the installer. Update cancelled.');
  // Private per-run directory: a predictable shared temp path let two
  // concurrent installs interleave writes into the file that gets spawned.
  const privateDir = fs.mkdtempSync(path.join(tempDirectory, 'st-update-'));
  const tempPath = path.join(privateDir, fileName);
  const hash = crypto.createHash('sha256');
  let received = 0;
  let current = exeAsset.browser_download_url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== 'https:') throw new Error('Update downloads must use https.');
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), 60000);
    const armIdleTimer = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), 60000); };
    let res;
    try { res = await fetchImpl(current, { headers: { 'User-Agent': BRAND }, signal: controller.signal, redirect: 'manual' }); }
    catch (error) { clearTimeout(timer); if (error?.name === 'AbortError') throw new Error('The update download timed out.'); throw error; }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = new URL(res.headers.get('location'), current).toString(); continue; }
    if (!res.ok) throw new Error(`Failed to download update installer: HTTP ${res.status}`);
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_INSTALLER_BYTES) throw new Error('The update file is larger than expected.');
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tempPath, { flags: 'w', mode: 0o600 });
      const reader = res.body.getReader();
      const pump = async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            received += chunk.length;
            if (received > MAX_INSTALLER_BYTES) { try { await reader.cancel(); } catch {} out.destroy(new Error('The update file is larger than expected.')); return; }
            armIdleTimer();
            hash.update(chunk);
            if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
            onProgress?.(received, length || null);
          }
          out.end(() => resolve());
        } catch (error) { out.destroy(error); reject(error); }
      };
      out.on('error', reject);
      pump().then(() => clearTimeout(timer), error => { clearTimeout(timer); reject(error?.name === 'AbortError' ? new Error('The update download timed out.') : error); });
    });
    const actual = hash.digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))) {
      try { fs.unlinkSync(tempPath); } catch {}
      throw new Error('The downloaded installer failed its SHA-256 check. Update cancelled.');
    }
    return { fileName, tempPath, sha256: actual };
  }
  throw new Error('Too many redirects while downloading the update.');
}

// --- Safe hand-rolled controller (the live path: no electron-updater) ---
// check() never shows a dialog: it returns a structured result and the
// renderer renders the three states distinctly (update / up to date /
// could-not-check, H7). installUpdate() downloads + verifies, then asks
// before restarting into the installer.
function createSafeUpdateController({ app, messageBox: injectedMessageBox, shell, spawn, activeDownloadCount = () => 0, notify = () => {}, fetchImpl = fetch, env = process.env }) {
  let available = null;
  let promptOpen = false;
  let installPromise = null;
  // electron-builder portable runs set these; a portable copy must update
  // to the portable asset, not install the NSIS build and loop forever.
  const isPortable = Boolean(env.PORTABLE_EXECUTABLE_DIR || env.PORTABLE_EXECUTABLE_FILE);
  // Prompts are drawn by the renderer as themed in-app dialogs; main
  // injects that implementation (same { response } contract as the
  // native box). Without one, answer with the safe/cancel choice.
  const messageBox = typeof injectedMessageBox === 'function'
    ? injectedMessageBox
    : async options => ({ response: options?.cancelId ?? ((options?.buttons?.length || 1) - 1) });
  const check = async ({ manual = false } = {}) => {
    const current = currentVersionOf(app);
    if (!app.isPackaged) return { status: 'unavailable', hasUpdate: false, current: `v${current}`, error: 'Update checks run in installed builds.' };
    try {
      const release = await fetchLatestRelease({ fetchImpl });
      const hasUpdate = isNewerVersion(release.version, current);
      available = hasUpdate ? release : null;
      const asset = isPortable ? release.portableAsset : release.exeAsset;
      return { status: 'ok', hasUpdate, latest: release.tag.startsWith('v') ? release.tag : `v${release.version}`, current: `v${current}`, downloadUrl: asset?.browser_download_url || release.htmlUrl, fileName: sanitizeAssetName(asset?.name) || `ST-Download-Manager-${release.tag}.exe`, htmlUrl: release.htmlUrl, portable: isPortable };
    } catch (error) {
      available = null;
      return { status: 'error', hasUpdate: false, current: `v${current}`, error: friendlyUpdateError(error) };
    }
  };
  const installUpdate = (options = {}) => {
    // Single-flight: manual + background prompts must never run two
    // installer downloads at once.
    if (!installPromise) {
      installPromise = installUpdateOnce(options).finally(() => { installPromise = null; });
    }
    return installPromise;
  };
  const installUpdateOnce = async ({ downloadUrl, fileName, onProgress } = {}) => {
    const current = currentVersionOf(app);
    const release = available || await fetchLatestRelease({ fetchImpl }).catch(error => { throw new Error(friendlyUpdateError(error)); });
    if (!isNewerVersion(release.version, current)) throw new Error('No newer version is available.');
    const wantedAsset = isPortable ? release.portableAsset : release.exeAsset;
    const exeAsset = wantedAsset && (!downloadUrl || wantedAsset.browser_download_url === downloadUrl) ? wantedAsset : { name: sanitizeAssetName(fileName) || sanitizeAssetName(wantedAsset?.name), browser_download_url: downloadUrl || wantedAsset?.browser_download_url };
    if (!exeAsset?.browser_download_url) throw new Error('This release has no installer to download.');
    const verified = await downloadVerifiedInstaller({ exeAsset, sumsAsset: release.sumsAsset, tempDirectory: app.getPath('temp'), fetchImpl, onProgress });
    const active = activeDownloadCount();
    const detail = active
      ? `${active} download${active === 1 ? ' is' : 's are'} active. Choose Later to let them finish before restarting.`
      : 'Your download history and settings will be kept.';
    const choice = await messageBox({ type: 'info', title: 'Update ready', message: `${BRAND} ${release.tag} is ready to install.`, detail: `The installer was verified (SHA-256). ${detail}`, buttons: ['Restart and install', 'Later'], defaultId: active ? 1 : 0, cancelId: 1, noLink: true });
    if (choice.response !== 0) { try { fs.unlinkSync(verified.tempPath); } catch {} return { installed: false }; }
    // --updated tells the NSIS wizard this is an in-app update, so it skips
    // the browser-setup page and its elevation prompt.
    const child = spawn(verified.tempPath, isPortable ? [] : ['--updated'], { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      if (typeof child.once !== 'function') { resolve(); return; }
      child.once('error', reject);
      child.once('spawn', resolve);
      setTimeout(resolve, 500).unref?.();
    }).catch(error => { throw new Error(`The installer could not start: ${error.message}`); });
    child.unref?.();
    app.quit();
    return { installed: true };
  };
  const promptForAvailableUpdate = async release => {
    if (promptOpen || !release) return;
    promptOpen = true;
    try {
      const result = await messageBox({ type: 'info', title: 'Update available', message: `${BRAND} ${release.tag} is available.`, detail: 'Download and install it now? The installer is SHA-256 verified before it runs.', buttons: ['Download update', 'Later'], defaultId: 0, cancelId: 1, noLink: true });
      if (result.response === 0) await installUpdate({});
    } catch (error) { notify(`${BRAND} could not update`, friendlyUpdateError(error)); }
    finally { promptOpen = false; }
  };
  const start = () => {
    const runCheck = async () => {
      const result = await check();
      if (result.hasUpdate && available) promptForAvailableUpdate(available);
    };
    // Check shortly after launch too: users who open/close the app daily
    // would otherwise never reach the first 6-hour interval check.
    const launchTimer = setTimeout(runCheck, LAUNCH_CHECK_DELAY_MS);
    launchTimer.unref?.();
    const recurring = setInterval(runCheck, CHECK_INTERVAL_MS);
    recurring.unref?.();
    return () => { clearTimeout(launchTimer); clearInterval(recurring); };
  };
  return { check, installUpdate, start, promptForAvailableUpdate, available: () => available };
}

module.exports = { REPO, BRAND, SETUP_ASSET_NAME, SUMS_ASSET_NAME, CHECK_INTERVAL_MS, LAUNCH_CHECK_DELAY_MS, createSafeUpdateController, compareVersions, isNewerVersion, sanitizeAssetName, parseSha256Sums, normalizeAssetName, lookupSha256, isSetupAsset, selectSetupAsset, parseReleaseTag, releaseFromTag, fetchLatestRelease, downloadVerifiedInstaller, noPublishedRelease, friendlyUpdateError };
