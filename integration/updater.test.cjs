const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createUpdateController } = require('../desktop/updater.cjs');

function harness({ packaged = true, active = 0, responses = [] } = {}) {
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => { updater.checked = (updater.checked || 0) + 1; };
  updater.downloadUpdate = async () => { updater.downloaded = (updater.downloaded || 0) + 1; };
  const boxes = [], notifications = [];
  const dialog = { showMessageBox: async (...args) => { boxes.push(args.at(-1)); return { response: responses.shift() ?? 1 }; } };
  let installed = 0;
  const controller = createUpdateController({ autoUpdater: updater, app: { isPackaged: packaged, getVersion: () => '0.1.1' }, dialog, getWindow: () => ({ isDestroyed: () => false, isVisible: () => true }), activeDownloadCount: () => active, notify: (title, body, click) => notifications.push({ title, body, click }), installUpdate: async () => { installed += 1; } });
  return { updater, boxes, notifications, controller, installed: () => installed };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('manual check reports when the installed version is current', async () => {
  const h = harness();
  await h.controller.check({ manual: true });
  h.updater.emit('update-not-available', { version: '0.1.1' });
  await settle();
  assert.equal(h.updater.checked, 1);
  assert.equal(h.boxes.at(-1).title, 'No updates available');
});
test('automatic current-version checks stay silent', async () => {
  const h = harness();
  await h.controller.check();
  h.updater.emit('update-not-available', { version: '0.1.1' });
  await settle();
  assert.equal(h.updater.checked, 1);
  assert.equal(h.boxes.length, 0);
});
test('automatic missing-release checks stay silent', async () => {
  const h = harness();
  await h.controller.check();
  h.updater.emit('error', new Error('Unable to find latest version on GitHub (https://github.com/Ahmadkhattak1/awesome-downloader/releases/latest): HTTPError: 406'));
  await settle();
  assert.equal(h.boxes.length, 0);
});
test('the updater schedules silent background checks every six hours', () => {
  const originalInterval = global.setInterval;
  const scheduled = [];
  global.setInterval = (callback, delay) => {
    scheduled.push({ callback, delay });
    return { unref() {} };
  };
  try {
    const h = harness();
    h.controller.start();
    assert.equal(h.updater.checked, undefined);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 6 * 60 * 60 * 1000);
  } finally { global.setInterval = originalInterval; }
});
test('a background update uses a notification instead of a dialog', async () => {
  const h = harness();
  await h.controller.check();
  h.updater.emit('update-available', { version: '0.1.2' });
  await settle();
  assert.equal(h.boxes.length, 0);
  assert.equal(h.notifications.length, 1);
});
test('missing GitHub production release is treated as up to date without raw response data', async () => {
  const h = harness();
  await h.controller.check({ manual: true });
  h.updater.emit('error', new Error('Unable to find latest version on GitHub (https://github.com/Ahmadkhattak1/awesome-downloader/releases/latest), please ensure a production release exists: HTTPError: 406\nHeaders: secret-noisy-response'));
  await settle();
  assert.equal(h.boxes.at(-1).title, 'No updates available');
  assert.doesNotMatch(h.boxes.at(-1).detail, /Headers|secret/i);
});
test('real update errors show a short safe explanation', async () => {
  const h = harness();
  await h.controller.check({ manual: true });
  h.updater.emit('error', new Error('ETIMEDOUT with a very long internal response'));
  await settle();
  assert.equal(h.boxes.at(-1).title, 'Could not check for updates');
  assert.match(h.boxes.at(-1).detail, /internet connection/i);
  assert.doesNotMatch(h.boxes.at(-1).detail, /internal response/i);
});
test('available update downloads only after explicit approval', async () => {
  const h = harness({ responses: [0] });
  await h.controller.check({ manual: true });
  h.updater.emit('update-available', { version: '0.1.2' });
  await settle();
  assert.equal(h.boxes.at(-1).title, 'Update available');
  assert.equal(h.updater.downloaded, 1);
});
test('ready update defaults to Later while downloads are active', async () => {
  const h = harness({ active: 2, responses: [1] });
  h.updater.emit('update-downloaded', { version: '0.1.2' });
  await settle();
  assert.equal(h.boxes.at(-1).defaultId, 1);
  assert.match(h.boxes.at(-1).detail, /2 downloads are active/);
  assert.equal(h.installed(), 0);
});
test('development build never contacts GitHub', async () => {
  const h = harness({ packaged: false });
  await h.controller.check({ manual: true });
  assert.equal(h.updater.checked, undefined);
  assert.equal(h.boxes.at(-1).title, 'Updates are unavailable in development');
});

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { selectSetupAsset, lookupSha256, parseSha256Sums, fetchLatestRelease, downloadVerifiedInstaller } = require('../desktop/updater.cjs');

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

test('fetchLatestRelease picks Setup even when portable is listed first', async () => {
  const payload = JSON.stringify({ tag_name: 'v0.1.10', html_url: 'https://example.com/release', assets: [
    { name: 'ST.Download.Manager-Windows-0.1.10.exe', browser_download_url: 'https://example.com/portable' },
    { name: 'ST.Download.Manager-Setup.exe', browser_download_url: 'https://example.com/setup' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/sums' }
  ] });
  const release = await fetchLatestRelease({ fetchImpl: async () => fakeResponse(payload) });
  assert.equal(release.exeAsset.name, 'ST.Download.Manager-Setup.exe');
  assert.equal(release.sumsAsset.name, 'SHA256SUMS.txt');
});

test('downloadVerifiedInstaller verifies dotted asset against spaced sums entry and rejects portable/mismatch', async t => {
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
  await assert.rejects(
    downloadVerifiedInstaller({ exeAsset: { name: 'ST.Download.Manager-Windows-0.1.10.exe', browser_download_url: 'https://example.com/portable' }, sumsAsset, tempDirectory: dir, fetchImpl }),
    /no Setup installer/);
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
