// 32-connection audit: prove server-side that the configured connection
// count is real simultaneous transfers of distinct ranges (not cosmetic
// rows), that honest fallbacks report one connection, and that the
// server behaviours which used to cap or kill a 32-connection download
// (HEAD without Accept-Ranges, short range responses, 429 without
// Retry-After, a stalled segment) now complete with exact bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DownloadEngine } from '../core/engine.mjs';
import { probe, watchedChunks } from '../core/http.mjs';

const MiB = 1024 * 1024;
const sha = b => createHash('sha256').update(b).digest('hex');

function makeData(size, seed = 987654321) {
  const buf = Buffer.alloc(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i += 4) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    buf.writeUInt32LE(x, i);
  }
  return buf;
}

async function until(fn, ms = 30000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting for download');
    await delay(20);
  }
}

// Range-capable test server that counts concurrent transfers server-side:
// maxActive = simultaneous range responses being served, maxSockets =
// simultaneous TCP connections. A barrier can hold the first N range
// responses until all N have arrived, proving true simultaneity.
function makeServer(data, opts = {}) {
  const stats = { active: 0, maxActive: 0, sockets: 0, maxSockets: 0, rangeGets: [], bytesServed: 0, plainGets: 0, heads: 0, rejected: 0 };
  let barrierWaiters = [], barrierDone = false;
  const handler = async (req, res) => {
    if (opts.redirect && req.url === '/redir') { res.writeHead(302, { location: '/file.bin' }); return res.end(); }
    if (req.method === 'HEAD') {
      stats.heads++;
      const headers = { 'content-length': data.length, etag: '"conn32-1"' };
      if (opts.acceptRangesNone) headers['accept-ranges'] = 'none';
      else if (!opts.noAcceptRanges && !opts.noRange) headers['accept-ranges'] = 'bytes';
      res.writeHead(200, headers);
      return res.end();
    }
    const range = req.headers.range && /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    if (!range || opts.noRange || opts.ignoreRange) {
      stats.plainGets++;
      res.writeHead(200, { 'content-length': data.length, etag: '"conn32-1"', ...(opts.noRange ? {} : { 'accept-ranges': 'bytes' }) });
      return stream(res, data, 0, data.length - 1, opts, stats);
    }
    let [, start, end] = range.map(Number);
    stats.rangeGets.push([start, end]);
    stats.active++;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    let released = false;
    const release = () => { if (!released) { released = true; stats.active--; } };
    res.on('close', release);
    if (opts.onRange && opts.onRange(start, end, req, res, data, stats)) return;
    if (opts.capacity && stats.active > opts.capacity) {
      stats.rejected++;
      const headers = {};
      if (opts.retryAfter !== undefined) headers['retry-after'] = String(opts.retryAfter);
      res.writeHead(429, headers);
      return res.end();
    }
    if (opts.shortRange) end = Math.min(end, start + opts.shortRange - 1);
    res.writeHead(206, { 'accept-ranges': 'bytes', etag: '"conn32-1"',
      'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
    // Barrier holds segment-sized range responses (not the one-byte
    // probe verification GET) until all of them have arrived.
    if (opts.barrier && !barrierDone && end > start) {
      await new Promise(resolve => {
        barrierWaiters.push(resolve);
        if (barrierWaiters.length >= opts.barrier) { barrierDone = true; const waiters = barrierWaiters; barrierWaiters = []; waiters.forEach(r => r()); }
        setTimeout(resolve, 5000);
      });
    }
    await stream(res, data, start, end, opts, stats);
    release();
  };
  const server = opts.tls ? https.createServer(opts.tls, handler) : http.createServer(handler);
  server.on('connection', socket => {
    stats.sockets++;
    stats.maxSockets = Math.max(stats.maxSockets, stats.sockets);
    socket.on('close', () => stats.sockets--);
  });
  // HTTPS sockets surface as secureConnection, not connection.
  server.on('secureConnection', socket => {
    stats.sockets++;
    stats.maxSockets = Math.max(stats.maxSockets, stats.sockets);
    socket.on('close', () => stats.sockets--);
  });
  return { server, stats };
}

async function stream(res, data, start, end, opts, stats) {
  const chunk = opts.chunk || 65536;
  const intervalMs = typeof opts.intervalMs === 'function' ? opts.intervalMs(start) : (opts.intervalMs || 0);
  let offset = start;
  while (offset <= end) {
    if (res.destroyed || res.writableEnded) return;
    const untilByte = Math.min(end + 1, offset + chunk);
    const slice = data.subarray(offset, untilByte);
    stats.bytesServed += slice.length;
    if (!res.write(slice)) await new Promise(resolve => res.once('drain', resolve));
    offset = untilByte;
    if (intervalMs) await delay(intervalMs);
  }
  res.end();
}

async function fixture(t, { size, serverOpts = {}, settings = {}, engineOpts = {} }) {
  const data = makeData(size);
  const { server, stats } = makeServer(data, serverOpts);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-conn32-'));
  const engine = await new DownloadEngine({ dataDirectory: path.join(root, 'state'),
    downloadDirectory: path.join(root, 'dl'), tickMs: 40, allowPrivateHosts: true, ...engineOpts }).init();
  await engine.updateSettings({ connections: 32, ...settings });
  t.after(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const scheme = serverOpts.tls ? 'https' : 'http';
  return { data, stats, engine, root, url: `${scheme}://127.0.0.1:${server.address().port}${serverOpts.path || '/file.bin'}` };
}

async function download(t, options) {
  const f = await fixture(t, options);
  const started = Date.now();
  const [id] = await f.engine.add({ url: f.url });
  const d = f.engine.downloads[0];
  await until(() => ['complete', 'error'].includes(d.status), 60000);
  assert.equal(d.status, 'complete', d.error);
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data), 'downloaded bytes must hash identically');
  return { ...f, d, id, elapsedMs: Date.now() - started };
}

test('connections setting accepts 32 and rejects more; agents impose no socket cap', async t => {
  const f = await fixture(t, { size: MiB });
  assert.equal(f.engine.settings.connections, 32);
  assert.throws(() => f.engine.updateSettings({ connections: 33 }, false), /Invalid connections/);
  assert.equal(http.globalAgent.maxSockets, Infinity);
  assert.equal(https.globalAgent.maxSockets, Infinity);
});

test('64MiB with connections=32 runs 32 simultaneous distinct range transfers', async t => {
  const { d, stats, engine } = await download(t, { size: 64 * MiB,
    serverOpts: { barrier: 32, chunk: 65536, intervalMs: 3 } });
  assert.equal(stats.maxActive, 32, 'server must see 32 range responses in flight at once');
  assert.ok(stats.maxSockets >= 32, `server saw ${stats.maxSockets} simultaneous sockets`);
  assert.equal(stats.rangeGets.length, 32);
  assert.equal(new Set(stats.rangeGets.map(r => r.join('-'))).size, 32, 'each connection transfers a distinct range');
  assert.equal(stats.bytesServed, 64 * MiB, 'every byte served exactly once');
  assert.equal(d.connections, 32);
  const rows = engine.snapshot().downloads[0].connectionsProgress;
  assert.equal(rows.length, 32);
  assert.equal(rows.reduce((n, r) => n + r.downloaded, 0), 64 * MiB, 'row bytes are real');
  assert.ok(rows.every(r => r.downloaded === r.total && r.status === 'complete'));
});

test('small file uses honestly fewer connections', async t => {
  const { d, stats, engine } = await download(t, { size: 2 * MiB, serverOpts: { intervalMs: 2 } });
  assert.equal(d.connections, 4);
  assert.equal(engine.snapshot().downloads[0].connectionsProgress.length, 4);
  assert.ok(stats.maxActive <= 4 && stats.maxActive >= 2, `maxActive ${stats.maxActive}`);
  assert.equal(stats.rangeGets.length, 4);
});

test('no-range server reports one honest connection', async t => {
  const { d, stats, engine } = await download(t, { size: 8 * MiB, serverOpts: { noRange: true, intervalMs: 1 } });
  assert.equal(d.connections, 1);
  assert.equal(engine.snapshot().downloads[0].connectionsProgress.length, 1);
  assert.equal(stats.rangeGets.length, 0);
});

test('HEAD omitting Accept-Ranges no longer caps a range-capable server at one connection', async t => {
  const { d, stats } = await download(t, { size: 16 * MiB,
    serverOpts: { noAcceptRanges: true, barrier: 32, intervalMs: 2 } });
  assert.equal(d.connections, 32);
  assert.equal(stats.maxActive, 32);
  assert.ok(stats.rangeGets.length >= 32);
});

test('probe verifies range support only when HEAD leaves it unproven', async t => {
  const data = makeData(4 * MiB);
  const cases = [
    [{ noAcceptRanges: true }, true, 'ranges proven by verification GET'],
    [{ noRange: true }, false, 'range ignored by GET'],
    [{ acceptRangesNone: true }, false, 'explicit none respected']
  ];
  for (const [serverOpts, ranges, label] of cases) {
    const { server, stats } = makeServer(data, serverOpts);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
    const info = await probe(`http://127.0.0.1:${server.address().port}/file.bin`, {},
      new AbortController().signal, { allowPrivateHosts: true });
    assert.equal(info.ranges, ranges, label);
    assert.equal(info.total, data.length, label);
    if (serverOpts.acceptRangesNone) assert.equal(stats.plainGets + stats.rangeGets.length, 0, 'no verification GET for explicit none');
  }
});

test('server capping each range response still completes over 32 connections', async t => {
  const { d, stats } = await download(t, { size: 16 * MiB,
    serverOpts: { shortRange: 256 * 1024, intervalMs: 1 } });
  assert.equal(d.connections, 32);
  assert.ok(stats.rangeGets.length > 32, 'short ranges are continued with follow-up requests');
  assert.equal(stats.bytesServed, 16 * MiB);
});

test('connection-limiting server without Retry-After completes instead of failing', async t => {
  const { d, stats } = await download(t, { size: 16 * MiB,
    serverOpts: { capacity: 4, intervalMs: 2 } });
  assert.ok(stats.rejected > 0, 'fixture must reject excess connections');
  assert.ok(stats.maxActive <= 4 + 28, 'rejected requests are counted until their sockets close');
  assert.equal(d.connections, 1, 'after the capacity restart the count is honestly one');
});

test('one segment capacity-rejected twice falls back to a single range', async t => {
  const size = 16 * MiB, segmentStart = size / 32;
  let rejections = 0;
  const { d } = await download(t, { size, serverOpts: { intervalMs: 1,
    onRange(start, end, req, res) {
      if (start === segmentStart && rejections < 2) {
        rejections++;
        res.writeHead(429, { 'retry-after': '0' });
        res.end();
        return true;
      }
      return false;
    } } });
  assert.equal(rejections, 2, 'initial attempt and coordinator retry both rejected');
  assert.equal(d.connections, 1);
});

test('pause/resume with 32 segments does not re-download completed segments', async t => {
  const f = await fixture(t, { size: 64 * MiB, serverOpts: { chunk: 65536, intervalMs: 6 } });
  const [id] = await f.engine.add({ url: f.url });
  const d = f.engine.downloads[0];
  const segmentDone = s => s.downloaded === s.end - s.start + 1;
  await until(() => d.segments.filter(segmentDone).length >= 4 && d.downloaded > 8 * MiB);
  const completedRanges = d.segments.filter(segmentDone).map(s => `${s.start}-${s.end}`);
  assert.ok(completedRanges.length >= 4);
  await f.engine.action(id, 'pause');
  assert.equal(d.status, 'paused');
  const requestsAtPause = f.stats.rangeGets.length;
  await f.engine.action(id, 'resume');
  await until(() => ['complete', 'error'].includes(d.status), 60000);
  assert.equal(d.status, 'complete', d.error);
  assert.equal(sha(await fs.readFile(d.path)), sha(f.data));
  const resumed = f.stats.rangeGets.slice(requestsAtPause).map(r => r.join('-'));
  for (const range of completedRanges) assert.ok(!resumed.includes(range), `completed segment ${range} re-downloaded`);
  assert.ok(f.stats.bytesServed < f.data.length * 1.1, `served ratio ${f.stats.bytesServed / f.data.length}`);
  assert.equal(d.connections, 32);
});

test('a segment whose body stalls is retried and completes', async t => {
  const size = 16 * MiB, segmentStart = size / 32;
  let stalled = false;
  const { d, stats, elapsedMs } = await download(t, { size,
    engineOpts: { inactivityTimeoutMs: 500 },
    serverOpts: { intervalMs: 1, onRange(start, end, req, res, data, serverStats) {
      if (!stalled && start === segmentStart) {
        stalled = true;
        res.writeHead(206, { 'accept-ranges': 'bytes', etag: '"conn32-1"',
          'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
        res.flushHeaders();
        serverStats.bytesServed += 1000;
        res.write(data.subarray(start, start + 1000));
        return true; // then silence: the watchdog must fire and retry
      }
      return false;
    } } });
  assert.ok(stalled);
  assert.ok(elapsedMs < 10000, `stall recovery took ${elapsedMs}ms`);
  assert.ok(stats.rangeGets.some(([start]) => start === segmentStart + 1000), 'retry resumes from bytes on disk');
  assert.equal(d.connections, 32);
});

test('a segment whose headers never arrive is retried and completes', async t => {
  const size = 16 * MiB, segmentStart = size / 32;
  let held = false;
  const { elapsedMs } = await download(t, { size,
    engineOpts: { socketTimeoutMs: 500 },
    serverOpts: { intervalMs: 1, onRange(start) {
      if (!held && start === segmentStart) { held = true; return true; } // accept, never respond
      return false;
    } } });
  assert.ok(held);
  assert.ok(elapsedMs < 10000, `header-stall recovery took ${elapsedMs}ms`);
});

test('a segment socket destroyed mid-transfer is retried and completes', async t => {
  const size = 16 * MiB, segmentStart = size / 32;
  let destroyed = false;
  await download(t, { size, serverOpts: { intervalMs: 2, onRange(start, end, req, res, data, serverStats) {
    if (!destroyed && start === segmentStart) {
      destroyed = true;
      res.writeHead(206, { 'accept-ranges': 'bytes', etag: '"conn32-1"',
        'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
      serverStats.bytesServed += 1000;
      res.write(data.subarray(start, start + 1000), () => setTimeout(() => res.destroy(), 20));
      return true;
    }
    return false;
  } } });
  assert.ok(destroyed);
});

test('redirects are followed per segment with full concurrency', async t => {
  const { d, stats } = await download(t, { size: 16 * MiB,
    serverOpts: { redirect: true, path: '/redir', barrier: 32, intervalMs: 2 } });
  assert.equal(d.connections, 32);
  assert.equal(stats.maxActive, 32);
  assert.equal(new Set(stats.rangeGets.map(r => r.join('-'))).size, 32);
});

test('speed limit paces aggregate rate without serializing connections', async t => {
  const { d, stats, elapsedMs } = await download(t, { size: 8 * MiB,
    settings: { speedLimitKbps: 2048 }, serverOpts: { intervalMs: 0 } });
  assert.equal(d.connections, 16);
  assert.ok(stats.maxSockets >= 16, `server saw ${stats.maxSockets} simultaneous sockets under the limit`);
  assert.ok(elapsedMs >= 3400, `8MiB at 2048Kbps must take ~4s, took ${elapsedMs}ms`);
  assert.ok(elapsedMs < 15000, `took ${elapsedMs}ms`);
});

test('watchdog minimum-rate guard tags stalls and can be disabled for speed limits', async () => {
  async function* dribble() {
    for (let i = 0; i < 10; i++) { await delay(30); yield Buffer.alloc(100); }
  }
  await assert.rejects(
    (async () => { for await (const chunk of watchedChunks(dribble(), { timeoutMs: 5000, minRateWindowMs: 100, minRateBytes: 10000 })) void chunk; })(),
    error => error.stalled === true && /too slowly/.test(error.message));
  let received = 0;
  for await (const chunk of watchedChunks(dribble(), { timeoutMs: 5000, minRateWindowMs: 100, minRateBytes: 0 })) received += chunk.length;
  assert.equal(received, 1000);
});

test('HTTPS downloads run 32 simultaneous range transfers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-conn32-tls-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const exec = promisify(execFile);
  try {
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(root, 'key.pem'),
      '-out', path.join(root, 'cert.pem'), '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1'], { timeout: 30000 });
  } catch {
    t.skip('openssl unavailable');
    return;
  }
  const data = makeData(16 * MiB);
  const tls = { key: await fs.readFile(path.join(root, 'key.pem')), cert: await fs.readFile(path.join(root, 'cert.pem')) };
  const { server, stats } = makeServer(data, { tls, barrier: 32, intervalMs: 2 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const engineUrl = pathToFileURL(path.resolve('core/engine.mjs')).href;
  const script = `
    import { DownloadEngine } from ${JSON.stringify(engineUrl)};
    import { createHash } from 'node:crypto';
    import { promises as fs } from 'node:fs';
    const engine = await new DownloadEngine({ dataDirectory: ${JSON.stringify(path.join(root, 'state'))},
      downloadDirectory: ${JSON.stringify(path.join(root, 'dl'))}, tickMs: 40, allowPrivateHosts: true }).init();
    await engine.updateSettings({ connections: 32 });
    await engine.add({ url: ${JSON.stringify(`https://127.0.0.1:${server.address().port}/file.bin`)} });
    const d = engine.downloads[0];
    const deadline = Date.now() + 60000;
    while (!['complete', 'error'].includes(d.status) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    const hash = d.path ? createHash('sha256').update(await fs.readFile(d.path)).digest('hex') : null;
    console.log(JSON.stringify({ status: d.status, error: d.error, connections: d.connections, hash }));
    await engine.close();
  `;
  const scriptPath = path.join(root, 'child.mjs');
  await fs.writeFile(scriptPath, script);
  const { stdout } = await exec(process.execPath, [scriptPath],
    { timeout: 90000, env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(root, 'cert.pem') } });
  const result = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(result.status, 'complete', result.error);
  assert.equal(result.connections, 32);
  assert.equal(result.hash, sha(data));
  assert.equal(stats.maxActive, 32, 'server must see 32 simultaneous HTTPS range responses');
});
