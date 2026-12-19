const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REPO, selectSetupAsset, lookupSha256, parseSha256Sums, parseReleaseTag, releaseFromTag, fetchLatestRelease, downloadVerifiedInstaller, friendlyUpdateError, createSafeUpdateController } = require('../desktop/updater.cjs');

function fakeResponse(body, contentType = 'application/json') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    ok: true, status: 200,
    headers: { get: name => name.toLowerCase() === 'content-length' ? String(buf.length) : contentType },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    body: { getReader: () => { let sent = false; return { read: async () => sent ? { done: true } : (sent = true, { done: false, value: buf }), cancel: async () => {} }; } }
  };
}

test('updater selects the Setup installer, never the portable exe', () => {
  const assets = [
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/SHA256SUMS.txt' },
    { name: 'ST.Download.Manager-Windows-0.1.10.exe', browser_download_url: 'https://example.com/portable' },
    { name: 'ST.Download.Manager-Setup.exe', browser_download_url: 'https://example.com/setup' }
  ];
  assert.equal(selectSetupAsset(assets).name, 'ST.Download.Manager-Setup.exe');
  assert.equal(selectSetupAsset(assets.slice(0, 2)), null);
});

test('SHA256SUMS lookup matches spaced and dotted names, hash still exact', () => {
  const hash = 'a'.repeat(64);
  const sums = parseSha256Sums(`${hash}  ST Download Manager-Setup.exe\n`);
  assert.equal(lookupSha256(sums, 'ST.Download.Manager-Setup.exe'), hash);
  assert.equal(lookupSha256(sums, 'ST Download Manager-Setup.exe'), hash);
  assert.equal(lookupSha256(sums, 'ST.Download.Manager-Windows-0.1.10.exe'), undefined);
});

test('fetchLatestRelease uses the releases/latest redirect, never the GitHub API', async () => {
  assert.equal(REPO, 'swaptechbd/ST-Download-Manager');
  const requested = [];
  const release = await fetchLatestRelease({ fetchImpl: async (url, options) => {
    requested.push(url);
    assert.equal(options.redirect, 'manual');
    return {
      ok: false, status: 302,
      headers: { get: name => name.toLowerCase() === 'location'
        ? 'https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.11' : null }
    };
  } });
  assert.deepEqual(requested, ['https://github.com/swaptechbd/ST-Download-Manager/releases/latest']);
  assert.ok(!requested.some(url => url.includes('api.github.com')), 'update check must not call the rate-limited GitHub API');
  assert.equal(release.tag, 'v0.1.11');
  assert.equal(release.version, '0.1.11');
  assert.equal(release.exeAsset.name, 'ST.Download.Manager-Setup.exe');
  assert.equal(release.exeAsset.browser_download_url,
    'https://github.com/swaptechbd/ST-Download-Manager/releases/download/v0.1.11/ST.Download.Manager-Setup.exe');
  assert.equal(release.sumsAsset.browser_download_url,
    'https://github.com/swaptechbd/ST-Download-Manager/releases/download/v0.1.11/SHA256SUMS.txt');
});

test('parseReleaseTag only accepts this repo release tags', () => {
  assert.equal(parseReleaseTag('https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.11'), 'v0.1.11');
  assert.equal(parseReleaseTag('https://github.com/other/ST-Download-Manager/releases/tag/v9.9.9'), null);
  assert.equal(parseReleaseTag('https://example.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.11'), null);
  assert.equal(parseReleaseTag('https://github.com/swaptechbd/ST-Download-Manager/releases/tag/not-a-version'), null);
  assert.equal(releaseFromTag('v0.1.11').exeAsset.name, 'ST.Download.Manager-Setup.exe');
});

test('update check errors are honest and never mention a rate limit', async () => {
  await assert.rejects(
    fetchLatestRelease({ fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null } }) }),
    /HTTP 503/);
  assert.match(friendlyUpdateError(new Error('GitHub Releases responded with HTTP 503')), /HTTP 503/);
  assert.doesNotMatch(friendlyUpdateError(new Error('GitHub Releases responded with HTTP 403')), /rate limit/i);
  assert.match(friendlyUpdateError(new Error('fetch failed')), /internet connection/i);
});

test('downloadVerifiedInstaller verifies dotted asset against spaced sums entry and rejects mismatch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-updater-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installer = Buffer.from('fake installer bytes');
  const hash = crypto.createHash('sha256').update(installer).digest('hex');
  const sumsAsset = { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/sums' };
  const setupAsset = { name: 'ST.Download.Manager-Setup.exe', browser_download_url: 'https://example.com/setup' };
  const fetchImpl = async url => url.endsWith('/sums')
    ? fakeResponse(`${hash}  ST Download Manager-Setup.exe\n`, 'text/plain')
    : fakeResponse(installer, 'application/octet-stream');
  const verified = await downloadVerifiedInstaller({ exeAsset: setupAsset, sumsAsset, tempDirectory: dir, fetchImpl });
  assert.equal(verified.sha256, hash);
  assert.equal(fs.readFileSync(verified.tempPath).equals(installer), true);
  // Portable asset is a legitimate update target for portable runs, but
  // only when its own sums entry verifies.
  const portableFetch = async url => url.endsWith('/sums')
    ? fakeResponse(`${hash}  ST.Download.Manager-Windows-0.1.12.exe\n`, 'text/plain')
    : fakeResponse(installer, 'application/octet-stream');
  const portable = await downloadVerifiedInstaller({ exeAsset: { name: 'ST.Download.Manager-Windows-0.1.12.exe', browser_download_url: 'https://example.com/portable' }, sumsAsset, tempDirectory: dir, fetchImpl: portableFetch });
  assert.equal(portable.sha256, hash);
  assert.ok(portable.tempPath.includes('st-update-'), 'installer lands in a private temp directory');
  const badFetch = async url => url.endsWith('/sums')
    ? fakeResponse(`${'b'.repeat(64)}  ST.Download.Manager-Setup.exe\n`, 'text/plain')
    : fakeResponse(installer, 'application/octet-stream');
  await assert.rejects(
    downloadVerifiedInstaller({ exeAsset: setupAsset, sumsAsset, tempDirectory: dir, fetchImpl: badFetch }),
    /failed its SHA-256 check/);
});

test('legacy v0.1.8 updater logic succeeds against the v0.1.10 release naming', () => {
  // v0.1.8 code: exeAsset = first .exe in GitHub API order (alphabetical),
  // expected = sums.get(exeAsset.name) exact match. The v0.1.10 asset names
  // and SHA256SUMS entries must satisfy that old logic, or the user on
  // v0.1.8 can never auto-update.
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const setupName = pkg.build.nsis.artifactName;
  const portableName = pkg.build.portable.artifactName.replace('${version}', pkg.version);
  assert.ok(!setupName.includes(' ') && !portableName.includes(' '), 'artifact names must be dotted, no spaces');
  const assetNames = ['SHA256SUMS.txt', setupName, portableName].sort();
  const firstExe = assetNames.find(name => /\.exe$/i.test(name));
  assert.equal(firstExe, setupName, 'first .exe alphabetically must be the Setup installer');
  const hash = 'c'.repeat(64);
  const sums = parseSha256Sums(`${hash}  ${setupName}\n${'d'.repeat(64)}  ${portableName}\n`);
  assert.equal(sums.get(firstExe), hash, 'exact-name sums lookup must hit for the old updater');
});

test('safe controller: up-to-date check is ok, not an error', async () => {
  const controller = createSafeUpdateController({
    app: { isPackaged: true, getVersion: () => '0.1.11', getPath: () => os.tmpdir(), quit() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    spawn: () => ({ unref() {} }),
    fetchImpl: async () => ({
      ok: false, status: 302,
      headers: { get: name => name.toLowerCase() === 'location'
        ? 'https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.11' : null }
    })
  });
  const result = await controller.check({ manual: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.hasUpdate, false);
  assert.equal(result.latest, 'v0.1.11');
});

test('safe controller: in-app update downloads, verifies, installs without the browser', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-inapp-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installer = Buffer.from('fake setup installer bytes');
  const hash = crypto.createHash('sha256').update(installer).digest('hex');
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    if (url.endsWith('/releases/latest')) return {
      ok: false, status: 302,
      headers: { get: name => name.toLowerCase() === 'location'
        ? 'https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.11' : null }
    };
    if (url.endsWith('/SHA256SUMS.txt')) return fakeResponse(`${hash}  ST.Download.Manager-Setup.exe\n`, 'text/plain');
    if (url.endsWith('/ST.Download.Manager-Setup.exe')) return fakeResponse(installer, 'application/octet-stream');
    throw new Error(`unexpected URL ${url}`);
  };
  let spawned = null, quit = false;
  const progress = [];
  const controller = createSafeUpdateController({
    app: { isPackaged: true, getVersion: () => '0.1.10', getPath: () => dir, quit: () => { quit = true; } },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getWindow: () => ({ isDestroyed: () => false }),
    spawn: (file, args, options) => { spawned = { file, args, options }; return { unref() {} }; },
    fetchImpl
  });
  const check = await controller.check({ manual: true });
  assert.equal(check.hasUpdate, true);
  assert.equal(check.latest, 'v0.1.11');
  const result = await controller.installUpdate({ onProgress: (received, total) => progress.push([received, total]) });
  assert.equal(result.installed, true);
  assert.equal(quit, true);
  assert.ok(spawned.file.endsWith('ST.Download.Manager-Setup.exe'));
  assert.deepEqual(spawned.args, ['--updated'], 'NSIS update mode flag is passed');
  assert.equal(fs.readFileSync(spawned.file).equals(installer), true);
  assert.ok(progress.length >= 1 && progress.at(-1)[0] === installer.length, 'download progress is reported in-app');
  assert.ok(!requested.some(url => url.includes('api.github.com')), 'no GitHub API request in the whole update flow');
});

test('safe controller: launch check scheduled, install single-flight, spawn error does not quit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-updater2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installer = Buffer.from('fake setup bytes');
  const hash = crypto.createHash('sha256').update(installer).digest('hex');
  let fetches = 0;
  const fetchImpl = async url => {
    fetches++;
    if (url.endsWith('/releases/latest')) return { ok: false, status: 302, headers: { get: n => n.toLowerCase() === 'location' ? 'https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.12' : null } };
    if (url.endsWith('/SHA256SUMS.txt')) return fakeResponse(`${hash}  ST.Download.Manager-Setup.exe\n`, 'text/plain');
    return fakeResponse(installer, 'application/octet-stream');
  };
  const { EventEmitter } = require('node:events');
  let quit = false;
  const controller = createSafeUpdateController({
    app: { isPackaged: true, getVersion: () => '0.1.11', getPath: () => dir, quit: () => { quit = true; } },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getWindow: () => ({ isDestroyed: () => false }),
    spawn: () => { const child = new EventEmitter(); child.unref = () => {}; process.nextTick(() => child.emit('error', new Error('blocked'))); return child; },
    fetchImpl, env: {}
  });
  // start() schedules a launch check (20s) plus the 6-hour interval.
  const timers = [];
  const realTimeout = global.setTimeout, realInterval = global.setInterval;
  global.setTimeout = (cb, ms) => { timers.push(['timeout', ms]); return { unref() {} }; };
  global.setInterval = (cb, ms) => { timers.push(['interval', ms]); return { unref() {} }; };
  try { controller.start(); } finally { global.setTimeout = realTimeout; global.setInterval = realInterval; }
  assert.deepEqual(timers, [['timeout', 20000], ['interval', 6 * 60 * 60 * 1000]]);
  await controller.check({ manual: true });
  const before = fetches;
  const [a, b] = await Promise.allSettled([controller.installUpdate({}), controller.installUpdate({})]);
  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'rejected');
  assert.match(String(a.reason.message), /could not start/);
  assert.equal(quit, false, 'app must not quit when the installer fails to start');
  assert.ok(fetches - before <= 3, 'concurrent installs share one download');
});

test('safe controller: portable run updates with the portable exe, no NSIS args', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-portable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installer = Buffer.from('portable bytes');
  const hash = crypto.createHash('sha256').update(installer).digest('hex');
  const fetchImpl = async url => {
    if (url.endsWith('/releases/latest')) return { ok: false, status: 302, headers: { get: n => n.toLowerCase() === 'location' ? 'https://github.com/swaptechbd/ST-Download-Manager/releases/tag/v0.1.12' : null } };
    if (url.endsWith('/SHA256SUMS.txt')) return fakeResponse(`${hash}  ST.Download.Manager-Windows-0.1.12.exe\n`, 'text/plain');
    if (url.endsWith('/ST.Download.Manager-Windows-0.1.12.exe')) return fakeResponse(installer, 'application/octet-stream');
    throw new Error(`unexpected ${url}`);
  };
  let spawned = null;
  const controller = createSafeUpdateController({
    app: { isPackaged: true, getVersion: () => '0.1.11', getPath: () => dir, quit() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getWindow: () => ({ isDestroyed: () => false }),
    spawn: (file, args) => { spawned = { file, args }; return { unref() {} }; },
    fetchImpl, env: { PORTABLE_EXECUTABLE_DIR: 'C:\\Portable' }
  });
  const check = await controller.check({ manual: true });
  assert.equal(check.portable, true);
  await controller.installUpdate({});
  assert.ok(spawned.file.endsWith('ST.Download.Manager-Windows-0.1.12.exe'));
  assert.deepEqual(spawned.args, []);
});
