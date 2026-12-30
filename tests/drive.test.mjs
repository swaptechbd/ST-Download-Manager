// Google Drive links: share/view URLs are HTML pages, the direct
// usercontent endpoint serves a virus-scan confirm form for large
// files (confirm=t alone is not enough; the form's uuid is
// required), private files redirect to sign-in, and quota-exceeded
// files answer an HTML error page. These tests stand up a mock
// Drive and prove the engine resolves view/usercontent links to
// the real file over ranges, uses the Content-Disposition name,
// forwards a captured sign-in cookie, resumes after a restart by
// re-deriving the direct URL, and never saves HTML as the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DownloadEngine } from '../core/engine.mjs';
import { driveFileId, driveDirectUrl, parseDriveConfirmForm, classifyDriveHtml } from '../core/drive.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const ID = '1dfvZFyZ3W8-2tUkSH4Vuak2erJEta2RE';
const PRIVATE_ID = 'privateFileId1234567890';
const QUOTA_ID = 'quotaFileId12345678901';

async function until(fn, ms = 30000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting for download');
    await delay(20);
  }
}

test('driveFileId recognizes Drive file URL forms only', () => {
  assert.equal(driveFileId(`https://drive.google.com/file/d/${ID}/view?usp=drivesdk`), ID);
  assert.equal(driveFileId(`https://drive.google.com/open?id=${ID}`), ID);
  assert.equal(driveFileId(`https://docs.google.com/uc?id=${ID}&export=download`), ID);
  assert.equal(driveFileId(`https://drive.usercontent.google.com/download?id=${ID}&export=download&authuser=0`), ID);
  assert.equal(driveFileId('https://drive.google.com/drive/folders/15uNXeRBIhVvZJIhL4yTw4IsStMhUaaxl'), null);
  assert.equal(driveFileId(`https://drive.google.com.evil.example/file/d/${ID}/view`), null);
  assert.equal(driveFileId('https://example.com/file/d/abcdefghij/view'), null);
  assert.equal(
    driveDirectUrl(`https://drive.google.com/file/d/${ID}/view?usp=drivesdk&authuser=2`),
    `https://drive.usercontent.google.com/download?id=${ID}&export=download&authuser=2`);
});

test('confirm form parsing stays on Drive hosts and classifyDriveHtml names the reason', () => {
  const html = '<form id="download-form" action="https://drive.usercontent.google.com/download" method="get">' +
    `<input type="hidden" name="id" value="${ID}"><input type="hidden" name="export" value="download">` +
    '<input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="abc-123"></form>';
  assert.equal(parseDriveConfirmForm(html, 'https://drive.usercontent.google.com/download'),
    `https://drive.usercontent.google.com/download?id=${ID}&export=download&confirm=t&uuid=abc-123`);
  assert.equal(parseDriveConfirmForm(html.replace('drive.usercontent.google.com', 'evil.example'),
    'https://drive.usercontent.google.com/download'), null);
  assert.equal(classifyDriveHtml('<title>Google Drive - Quota exceeded</title>'), 'quota');
  assert.equal(classifyDriveHtml('<title>Sign in - Google Accounts</title>'), 'signin');
  assert.equal(classifyDriveHtml('<title>Google Drive - Virus scan warning</title>'), 'confirm');
});

// Mock Drive. The file endpoint mirrors the real one: HEAD reports
// a misleading zero length, a bare download request gets the
// virus-scan form, confirm=t without uuid gets it again, and only
// confirm+uuid serves ranged bytes with the real filename.
async function driveFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-drive-test-'));
  const data = randomBytes(3 * 1024 * 1024 + 37);
  const stats = { confirmPages: 0, rangeGets: 0, cookieSeen: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const port = server.address().port;
    if (/^\/file\/d\/[\w-]+\/view$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? undefined : '<html><title>Drive viewer</title></html>');
    }
    if (url.pathname === '/signin') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? undefined : '<html><title>Sign in - Google Accounts</title></html>');
    }
    if (url.pathname === '/download') {
      const id = url.searchParams.get('id');
      if (id === QUOTA_ID) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(req.method === 'HEAD' ? undefined :
          '<html><title>Google Drive - Quota exceeded</title><p>Too many users have viewed or downloaded this file recently.</p></html>');
      }
      const signedIn = /(?:^|;\s*)session=ok(?:;|$)/.test(req.headers.cookie || '');
      if (signedIn) stats.cookieSeen++;
      if (id === PRIVATE_ID && !signedIn) {
        res.writeHead(302, { location: '/signin', 'content-type': 'text/html; charset=utf-8' });
        return res.end();
      }
      if (url.searchParams.get('confirm') !== 't' || url.searchParams.get('uuid') !== 'test-uuid-123') {
        stats.confirmPages++;
        const form = '<html><head><title>Google Drive - Virus scan warning</title></head><body>' +
          `<form id="download-form" action="http://127.0.0.1:${port}/download" method="get">` +
          '<input type="submit" value="Download anyway"/>' +
          `<input type="hidden" name="id" value="${id}">` +
          '<input type="hidden" name="export" value="download">' +
          '<input type="hidden" name="authuser" value="0">' +
          '<input type="hidden" name="confirm" value="t">' +
          '<input type="hidden" name="uuid" value="test-uuid-123">' +
          '</form></body></html>';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(form) });
        return res.end(req.method === 'HEAD' ? undefined : form);
      }
      const headers = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="RexPlayer-Setup.7z.001"',
        'last-modified': 'Wed, 30 Dec 2026 08:52:09 GMT' };
      if (req.method === 'HEAD') {
        // Real Drive reports a misleading zero length on HEAD.
        res.writeHead(200, { ...headers, 'content-length': 0 });
        return res.end();
      }
      let start = 0, end = data.length - 1;
      if (req.headers.range) {
        [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range).map(Number);
        stats.rangeGets++;
        res.statusCode = 206;
        headers['content-range'] = `bytes ${start}-${end}/${data.length}`;
      }
      headers['content-length'] = end - start + 1;
      res.writeHead(res.statusCode, headers);
      return res.end(data.subarray(start, end + 1));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const makeEngine = () => new DownloadEngine({
    dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'downloads'),
    tickMs: 30, allowPrivateHosts: true,
    driveOptions: { extraHosts: ['127.0.0.1'], directBase: `http://127.0.0.1:${port}/download` },
  }).init();
  const engine = await makeEngine();
  engine.updateSettings({ connections: 4 }, false);
  t.after(async () => {
    await engine.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  return { engine, makeEngine, data, stats, root, port };
}

test('drive view link resolves through the confirm form and downloads the real file', async t => {
  const f = await driveFixture(t);
  await f.engine.add({ url: `http://127.0.0.1:${f.port}/file/d/${ID}/view?usp=drivesdk` });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(d.filename, 'RexPlayer-Setup.7z.001', 'filename must come from Content-Disposition');
  assert.equal(d.total, f.data.length);
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
  assert.ok(f.stats.confirmPages >= 1, 'virus-scan interstitial must be handled');
  assert.ok(f.stats.rangeGets >= 4, `expected ranged segments, got ${f.stats.rangeGets}`);
  // The stored URL stays the original Drive link; the expiring
  // confirm uuid is never persisted.
  const state = await fs.readFile(path.join(f.root, 'state', 'downloads.json'), 'utf8');
  assert.ok(state.includes(`/file/d/${ID}/view`), 'original Drive link is what persists');
  assert.ok(!state.includes('test-uuid-123'), 'confirm uuid must never be persisted');
});

test('drive usercontent link with a captured sign-in cookie downloads a private file', async t => {
  const f = await driveFixture(t);
  await f.engine.add({
    url: `http://127.0.0.1:${f.port}/download?id=${PRIVATE_ID}&export=download&authuser=0`,
    filename: 'RexPlayer-Setup.7z.001',
    headers: { cookie: 'session=ok' },
  });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
  assert.ok(f.stats.cookieSeen >= 1, 'captured cookie must reach Drive');
});

test('private drive file without sign-in fails clearly and saves nothing', async t => {
  const f = await driveFixture(t);
  await f.engine.add({ url: `http://127.0.0.1:${f.port}/file/d/${PRIVATE_ID}/view` });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'error');
  assert.match(d.error, /signed-in account with access/);
  const files = await fs.readdir(path.join(f.root, 'downloads')).catch(() => []);
  assert.deepEqual(files, [], 'no HTML page may be published as the file');
});

test('quota-exceeded drive file fails with the quota reason', async t => {
  const f = await driveFixture(t);
  await f.engine.add({ url: `http://127.0.0.1:${f.port}/download?id=${QUOTA_ID}&export=download` });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'error');
  assert.match(d.error, /quota is exceeded/);
});

test('drive download resumes after a restart by re-deriving the direct URL', async t => {
  const f = await driveFixture(t);
  await f.engine.add({
    url: `http://127.0.0.1:${f.port}/file/d/${ID}/view?usp=drivesdk`,
    headers: { cookie: 'session=ok', referer: 'https://drive.google.com/' },
    queueOnly: true,
  });
  const id = f.engine.downloads[0].id;
  await f.engine.close();
  // Restart: captured headers are gone by design, but a Drive link
  // re-derives everything it needs from the stored URL.
  const engine2 = await f.makeEngine();
  t.after(() => engine2.close().catch(() => {}));
  const d = engine2.downloads.find(x => x.id === id);
  assert.ok(d, 'download survives restart');
  assert.notEqual(d.status, 'error', d.error || '');
  engine2.updateSettings({ connections: 4 }, false);
  await engine2.action(id, 'resume');
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
});

test('private drive usercontent link without sign-in fails clearly and saves nothing', async t => {
  const f = await driveFixture(t);
  await f.engine.add({ url: `http://127.0.0.1:${f.port}/download?id=${PRIVATE_ID}&export=download&authuser=0` });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'error');
  assert.match(d.error, /signed-in account with access/);
  const files = await fs.readdir(path.join(f.root, 'downloads')).catch(() => []);
  assert.deepEqual(files, []);
});

// The user's exact symptom: Google's sign-in page saved as
// "identifier" / "identifier.htm" / "identifier.bin" because the
// derived filename had no binary extension for the old guard.
test('sign-in HTML is never saved under an extensionless name', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-signin-guard-'));
  const page = '<html><head><base href="https://accounts.google.com/v3/signin/identifierview"></head><body>Sign in</body></html>';
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v3/signin/identifier')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(page) });
      return res.end(req.method === 'HEAD' ? undefined : page);
    }
    res.writeHead(302, { location: '/v3/signin/identifier?continue=download' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const engine = await new DownloadEngine({
    dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'downloads'),
    tickMs: 30, allowPrivateHosts: true,
  }).init();
  t.after(async () => {
    await engine.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  await engine.add({ url: `http://127.0.0.1:${server.address().port}/download?id=whatever` });
  const d = engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'error');
  assert.match(d.error, /web page instead of identifier/);
  const files = await fs.readdir(path.join(root, 'downloads')).catch(() => []);
  assert.deepEqual(files, [], 'sign-in page must not be published under any name');
});

test('a genuine HTML file download still works', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-html-ok-'));
  const page = '<html><body>real page</body></html>';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(page),
      'content-disposition': 'attachment; filename="page.html"' });
    res.end(req.method === 'HEAD' ? undefined : page);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const engine = await new DownloadEngine({
    dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'downloads'),
    tickMs: 30, allowPrivateHosts: true,
  }).init();
  t.after(async () => {
    await engine.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  await engine.add({ url: `http://127.0.0.1:${server.address().port}/get?id=1` });
  const d = engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(await fs.readFile(d.path, 'utf8'), page);
});
