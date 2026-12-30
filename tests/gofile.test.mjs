// Gofile storage links: without an authorized guest session the
// storage host 302-redirects to an HTML landing page, so the engine
// used to receive a web page instead of the file. These tests stand
// up a mock Gofile (accounts + website-token script + contents +
// storage) and prove the engine authorizes first, downloads the real
// bytes over ranges, refreshes a stale session once, never persists
// the token, and never saves an HTML page under a binary name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DownloadEngine } from '../core/engine.mjs';
import { gofileContentId } from '../core/gofile.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');

async function until(fn, ms = 30000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting for download');
    await delay(20);
  }
}

test('gofileContentId recognizes storage download links only', () => {
  assert.equal(
    gofileContentId('https://store-eu-par-12.gofile.io/download/web/d39019cb-9b16-45c6-b060-06460da6b293/RexPlayer-Setup.exe'),
    'd39019cb-9b16-45c6-b060-06460da6b293');
  assert.equal(gofileContentId('https://gofile.io/d/abc123'), null);
  assert.equal(gofileContentId('https://example.com/download/web/abc/file.exe'), null);
  assert.equal(gofileContentId('https://store.gofile.io.evil.example/download/web/abc/file.exe'), null);
});

// Mock Gofile. With badFirstToken, the first guest token authorizes
// contents but the storage host still redirects to the landing page
// (stale session), so the engine must refresh once and succeed.
async function gofileFixture(t, { badFirstToken = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-gofile-test-'));
  const data = randomBytes(3 * 1024 * 1024 + 37);
  const contentId = 'd39019cb-9b16-45c6-b060-06460da6b293';
  const stats = { accounts: 0, contents: 0, wt: 0, rangeGets: 0, landingHits: 0 };
  const authorized = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/accounts') {
      stats.accounts++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', data: { token: `guest-token-${stats.accounts}` } }));
    }
    if (url.pathname === '/wt.js') {
      stats.wt++;
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end("function generateWT(token) { return 'a'.repeat(64); }");
    }
    if (url.pathname === `/contents/${contentId}`) {
      stats.contents++;
      const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      if (!token || req.headers['x-website-token'] !== 'a'.repeat(64)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error-notPremium', data: {} }));
      }
      authorized.add(token);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', data: {
        id: contentId, name: 'file.exe', type: 'file', size: data.length, canAccess: true,
        link: `http://127.0.0.1:${server.address().port}/download/web/${contentId}/file.exe`,
      } }));
    }
    if (url.pathname === `/d/${contentId}`) {
      stats.landingHits++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': 79 });
      return res.end('<a href="https://gofile.io/">landing</a>'.padEnd(79, ' '));
    }
    if (url.pathname === `/download/web/${contentId}/file.exe`) {
      const token = /(?:^|;\s*)accountToken=([^;]+)/.exec(req.headers.cookie || '')?.[1];
      const honoured = token && authorized.has(token) && !(badFirstToken && token === 'guest-token-1');
      if (!honoured) {
        res.writeHead(302, { location: `/d/${contentId}`, 'content-type': 'text/html; charset=utf-8' });
        return res.end('<a>redirect</a>');
      }
      let start = 0, end = data.length - 1;
      const headers = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream',
        'last-modified': 'Wed, 30 Dec 2026 08:52:09 GMT' };
      if (req.headers.range) {
        [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range).map(Number);
        stats.rangeGets++;
        res.statusCode = 206;
        headers['content-range'] = `bytes ${start}-${end}/${data.length}`;
      }
      headers['content-length'] = end - start + 1;
      res.writeHead(res.statusCode, headers);
      return res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = await new DownloadEngine({
    dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'downloads'),
    tickMs: 30, allowPrivateHosts: true,
    gofileOptions: { apiBase: `http://127.0.0.1:${port}`, wtUrl: `http://127.0.0.1:${port}/wt.js`, extraHosts: ['127.0.0.1'] },
  }).init();
  engine.updateSettings({ connections: 4 }, false);
  t.after(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  return { engine, data, stats, root, url: `http://127.0.0.1:${port}/download/web/${contentId}/file.exe` };
}

test('gofile storage link authorizes a guest session and downloads the real file', async t => {
  const f = await gofileFixture(t);
  await f.engine.add({ url: f.url });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
  assert.equal(f.stats.accounts, 1);
  assert.equal(f.stats.contents, 1);
  assert.ok(f.stats.rangeGets >= 4, `expected ranged segments, got ${f.stats.rangeGets}`);
  assert.equal(f.stats.landingHits, 0, 'authorized probe must never land on the HTML page');
  // The guest token is memory-only: not in persisted state, not in the
  // snapshot the renderer sees, and the download is not marked
  // non-resumable for lost auth headers.
  const state = await fs.readFile(path.join(f.root, 'state', 'downloads.json'), 'utf8');
  assert.ok(!state.includes('guest-token'), 'token must never be persisted');
  assert.ok(!JSON.stringify(f.engine.snapshot()).includes('guest-token'));
  assert.notEqual(d.authHeadersLost, true);
});

test('gofile session that still lands on HTML is refreshed once and succeeds', async t => {
  const f = await gofileFixture(t, { badFirstToken: true });
  await f.engine.add({ url: f.url });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error || '');
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
  assert.equal(f.stats.accounts, 2, 'stale session must be replaced exactly once');
  assert.ok(f.stats.landingHits >= 1, 'first probe should have hit the landing page');
});

test('an HTML page is never saved under a binary filename', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-html-guard-test-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': 79 });
    res.end(req.method === 'HEAD' ? undefined : '<html>landing</html>'.padEnd(79, ' '));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const engine = await new DownloadEngine({
    dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'downloads'),
    tickMs: 30, allowPrivateHosts: true,
  }).init();
  t.after(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  await engine.add({ url: `http://127.0.0.1:${server.address().port}/file.exe` });
  const d = engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'error');
  assert.match(d.error, /web page instead of file\.exe/);
  const files = await fs.readdir(path.join(root, 'downloads')).catch(() => []);
  assert.deepEqual(files, [], 'no HTML file may be published as file.exe');
});
