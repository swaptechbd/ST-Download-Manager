// Regression tests for the core-engine fixes (audit 2026-12-11):
// C5 mux fake-video fallback, C6 HLS truncated resume, C7 integrity,
// H1 SSRF, H2 SABR/auth restart, H3 writeFile->write, M1 SABR throttle,
// M2 atomic assemble, M3 paired resume, M5 stall watchdog, M6 size cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { DownloadEngine, MAX_DOWNLOAD_BYTES } from '../core/engine.mjs';
import { muxTracks } from '../core/mux.mjs';
import { request, assertPublicUrl, isPrivateAddress, watchedChunks } from '../core/http.mjs';
import { parseContentHash, hashFile, verifyFileHash } from '../core/integrity.mjs';
import { writeReadable } from '../core/sabr.mjs';

const runFfmpeg = promisify(execFile);
const digest = b => createHash('sha256').update(b).digest('hex');

async function until(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() > deadline) throw new Error('Timed out waiting for test state.'); await delay(15); }
}

async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-dm-core-fix-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function localEngine(root, t, tickMs = 30) {
  return new DownloadEngine({ dataDirectory: path.join(root, 'state'), downloadDirectory: path.join(root, 'downloads'), tickMs, allowPrivateHosts: true }).init()
    .then(engine => { t.after(() => engine.close()); return engine; });
}

// --- C5 ------------------------------------------------------------------
test('C5: mux failure throws the ffmpeg error and leaves no fake video', async t => {
  const root = await tempRoot(t);
  const dir = path.join(root, 'parts');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '0.part'), randomBytes(1024));
  await fs.writeFile(path.join(dir, '1.part'), randomBytes(1024));
  await assert.rejects(muxTracks(dir, 1, 2, new AbortController().signal));
  await assert.rejects(fs.stat(path.join(dir, 'combined.mp4')), { code: 'ENOENT' });
});

// --- C6 ------------------------------------------------------------------
test('C6: a truncated HLS segment is re-downloaded instead of trusted', async t => {
  const root = await tempRoot(t);
  const pieces = Array.from({ length: 6 }, (_, i) => Buffer.alloc(256 * 1024, i + 1));
  const server = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720\n/video.m3u8');
    if (req.url === '/video.m3u8') return res.end('#EXTM3U\n' + pieces.map((_, i) => `#EXTINF:5,\n/${i}.ts`).join('\n') + '\n#EXT-X-ENDLIST');
    const index = Number.parseInt(req.url.slice(1));
    if (!pieces[index]) { res.writeHead(404); return res.end(); }
    res.setHeader('content-length', pieces[index].length);
    res.end(pieces[index]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const engine = await localEngine(root, t, 20);
  await engine.updateSettings({ connections: 2 });
  const [id] = await engine.add({ url: `http://127.0.0.1:${server.address().port}/master.m3u8` });
  const d = engine.downloads[0];
  await until(() => d.segments.some(s => s.done));
  await engine.action(id, 'pause');
  assert.equal(d.status, 'paused');
  const doneIndex = d.segments.findIndex(s => s.done);
  assert.ok(doneIndex >= 0, 'at least one segment must have completed before the pause');
  assert.equal(d.segments[doneIndex].expected, pieces[doneIndex].length, 'completed segments must record their expected size');
  // Simulate the old corruption: a 1-byte stump where a full segment was.
  await fs.writeFile(path.join(root, 'state', 'parts', id, `${doneIndex}.part`), Buffer.alloc(1));
  await engine.action(id, 'resume');
  await until(() => ['complete', 'error'].includes(d.status));
  assert.equal(d.status, 'complete', d.error);
  assert.deepEqual(await fs.readFile(d.path), Buffer.concat(pieces));
});

// --- C7 ------------------------------------------------------------------
test('C7: content hash headers are parsed and files are verified', async t => {
  const root = await tempRoot(t);
  const body = Buffer.from('hello integrity');
  const md5b64 = createHash('md5').update(body).digest('base64');
  const md5hex = createHash('md5').update(body).digest('hex');
  assert.deepEqual(parseContentHash({ 'content-md5': md5b64 }), { algorithm: 'md5', value: md5hex });
  assert.deepEqual(parseContentHash({ 'x-goog-hash': `crc32c=AAAA,md5=${md5b64}` }), { algorithm: 'md5', value: md5hex });
  assert.equal(parseContentHash({}), null);
  assert.equal(parseContentHash({ 'content-md5': 'not-base64!!' }), null);
  const file = path.join(root, 'f.bin');
  await fs.writeFile(file, body);
  assert.equal(await hashFile(file, 'md5'), md5hex);
  assert.equal(await hashFile(file, 'sha256'), createHash('sha256').update(body).digest('hex'));
  await verifyFileHash(file, { algorithm: 'md5', value: md5hex });
  await assert.rejects(verifyFileHash(file, { algorithm: 'md5', value: '00'.repeat(16) }), /Integrity check failed/);
});

test('C7+M2: assemble rejects a part-size mismatch and publishes nothing', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  const dir = path.join(root, 'parts');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '0.part'), Buffer.from('abc'));
  const d = { id: 'assemble-mismatch', filename: 'x.bin', directory: path.join(root, 'downloads'), total: 999, segments: [{ start: 0, end: 2, downloaded: 3 }], expectedHash: null };
  await assert.rejects(engine.assemble(d, dir, new AbortController().signal), /advertised 999 bytes/);
  const leftovers = await fs.readdir(path.join(root, 'downloads')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e));
  assert.deepEqual(leftovers, []);
});

test('C7+M2: assemble rejects a hash mismatch and leaves no temp file', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  const dir = path.join(root, 'parts');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '0.part'), Buffer.from('abc'));
  const d = { id: 'assemble-hash', filename: 'x.bin', directory: path.join(root, 'downloads'), total: 3, segments: [{ start: 0, end: 2, downloaded: 3 }], expectedHash: { algorithm: 'md5', value: '00'.repeat(16) } };
  await assert.rejects(engine.assemble(d, dir, new AbortController().signal), /Integrity check failed/);
  const leftovers = await fs.readdir(path.join(root, 'downloads')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e));
  assert.deepEqual(leftovers, []);
});

test('M2: assemble is atomic -- measured total, no temp files left behind', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  const dir = path.join(root, 'parts');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '0.part'), Buffer.from('abc'));
  await fs.writeFile(path.join(dir, '1.part'), Buffer.from('defg'));
  const d = { id: 'assemble-atomic', filename: 'x.bin', directory: path.join(root, 'downloads'), total: null, segments: [{ downloaded: 3 }, { downloaded: 4 }], expectedHash: null };
  await engine.assemble(d, dir, new AbortController().signal);
  assert.equal(d.status, 'complete');
  assert.equal(d.total, 7, 'an unknown total must be the measured size, not a guess');
  assert.equal(await fs.readFile(d.path, 'utf8'), 'abcdefg');
  const leftovers = await fs.readdir(path.join(root, 'downloads'));
  assert.deepEqual(leftovers, ['x.bin']);
});

// --- H1 ------------------------------------------------------------------
test('H1: loopback, private and link-local addresses are refused', () => {
  for (const ip of ['127.0.0.1', '127.5.6.7', '10.0.0.9', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('H1: requests to private hosts are blocked unless explicitly allowed', async t => {
  await assert.rejects(assertPublicUrl('http://10.0.0.5/file'), /private or loopback/);
  await assert.rejects(assertPublicUrl('http://192.168.1.1/file'), /private or loopback/);
  await assert.rejects(assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /private or loopback/);
  await assert.rejects(assertPublicUrl('http://localhost/file'), /private or loopback|Cannot resolve host/);
  assert.equal(await assertPublicUrl('http://10.0.0.5/file', { allowPrivateHosts: true }), 'http://10.0.0.5/file');

  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-length': '2' }); res.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/file`;
  await assert.rejects(request(url, { signal: AbortSignal.timeout(5000) }), /private or loopback/);
  const response = await request(url, { signal: AbortSignal.timeout(5000), allowPrivateHosts: true });
  assert.equal(response.statusCode, 200);
  response.destroy();
});

// --- H2 ------------------------------------------------------------------
const SABR_SESSION = { videoId: 'wLdZWyLOJCI', serverAbrStreamingUrl: 'https://r1.googlevideo.com/videoplayback?sabr=1', videoPlaybackUstreamerConfig: 'AQID', audioItag: 140, videoItag: 137, formats: [
  { itag: 137, mimeType: 'video/mp4', qualityLabel: '1080p' },
  { itag: 140, mimeType: 'audio/mp4', audioQuality: 'AUDIO_QUALITY_MEDIUM' }] };

test('H2: SABR sessions are never written to disk; restart declares them non-resumable', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  await engine.add({ url: SABR_SESSION.serverAbrStreamingUrl, sabr: SABR_SESSION, outputFormat: 'mp4', queueOnly: true });
  const saved = await fs.readFile(path.join(root, 'state', 'downloads.json'), 'utf8');
  assert.doesNotMatch(saved, /AQID/, 'the streaming config must not reach disk');
  assert.match(saved, /"sabrSessionLost": true/);
  await engine.close();
  const restored = await new DownloadEngine({ dataDirectory: path.join(root, 'state'), downloadDirectory: path.join(root, 'downloads') }).init();
  t.after(() => restored.close());
  const d = restored.downloads[0];
  assert.equal(d.sabr, undefined);
  assert.equal(d.status, 'error');
  assert.equal(d.resumable, false);
  assert.match(d.error, /cannot resume after a restart/);
});

test('H2: auth headers are never written to disk; restart declares the download non-resumable', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  await engine.add({ url: 'https://example.com/file.bin', queueOnly: true, headers: { cookie: 'session=private-fixture', authorization: 'Bearer private-fixture' } });
  const saved = await fs.readFile(path.join(root, 'state', 'downloads.json'), 'utf8');
  assert.doesNotMatch(saved, /private-fixture/);
  assert.match(saved, /"authHeadersLost": true/);
  await engine.close();
  const restored = await new DownloadEngine({ dataDirectory: path.join(root, 'state'), downloadDirectory: path.join(root, 'downloads') }).init();
  t.after(() => restored.close());
  const d = restored.downloads[0];
  assert.equal(d.status, 'error');
  assert.equal(d.resumable, false);
  assert.match(d.error, /cannot resume after a restart/);
});

// --- H3 ------------------------------------------------------------------
test('H3: multi-chunk unranged downloads keep every chunk', async t => {
  const root = await tempRoot(t);
  const engine = await localEngine(root, t);
  const dir = path.join(root, 'parts');
  await fs.mkdir(dir, { recursive: true });
  const response = Readable.from([Buffer.from('aaa'), Buffer.from('bb'), Buffer.from('cccc')]);
  response.statusCode = 200;
  response.headers = { 'content-length': '9' };
  const d = { segments: [], directory: path.join(root, 'downloads') };
  await engine.downloadUnranged(d, dir, {}, new AbortController().signal, response, 'http://example.test/file');
  assert.equal(await fs.readFile(path.join(dir, '0.part'), 'utf8'), 'aaabbcccc');
  assert.equal(d.downloaded, 9);
  assert.equal(d.total, 9);
});

test('H3+M1: SABR writer keeps every chunk and honours the speed throttle', async t => {
  const root = await tempRoot(t);
  const file = path.join(root, 'sabr.part');
  const seen = [];
  const stream = Readable.toWeb(Readable.from([Buffer.from('one'), Buffer.from('two'), Buffer.from('three')]));
  await writeReadable(stream, file, new AbortController().signal, () => {}, { throttle: async bytes => { seen.push(bytes); } });
  assert.equal(await fs.readFile(file, 'utf8'), 'onetwothree');
  assert.deepEqual(seen, [3, 3, 5]);
});

// --- M3 ------------------------------------------------------------------
test('M3: paired tracks resume from kept part files instead of restarting', async t => {
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-dm-paired-'));
  const videoPath = path.join(mediaDir, 'video.mp4'), audioPath = path.join(mediaDir, 'audio.m4a');
  await runFfmpeg(ffmpegPath, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=5:size=320x240:rate=10', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', videoPath]);
  await runFfmpeg(ffmpegPath, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:a', 'aac', audioPath]);
  const video = await fs.readFile(videoPath), audio = await fs.readFile(audioPath);
  const root = await tempRoot(t);
  const rangesAfterResume = [];
  let resumed = false;
  const serve = (body, tag) => (req, res) => {
    res.setHeader('etag', tag);
    res.setHeader('accept-ranges', 'bytes');
    if (req.method === 'HEAD') { res.setHeader('content-length', body.length); return res.end(); }
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) { res.statusCode = 403; return res.end('Range header required'); }
    const start = Number(match[1]), end = Number(match[2]);
    if (resumed) rangesAfterResume.push(start);
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${body.length}`);
    res.setHeader('content-length', end - start + 1);
    let offset = start;
    const interval = setInterval(() => {
      if (offset > end) { clearInterval(interval); res.end(); return; }
      const chunk = body.subarray(offset, Math.min(end + 1, offset + 4096));
      offset += chunk.length;
      res.write(chunk);
    }, 20);
    res.on('close', () => clearInterval(interval));
  };
  const videoServer = http.createServer(serve(video, '"pair-video-1"'));
  const audioServer = http.createServer(serve(audio, '"pair-audio-1"'));
  for (const server of [videoServer, audioServer]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const server of [videoServer, audioServer]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await fs.rm(mediaDir, { recursive: true, force: true });
  });
  const engine = await localEngine(root, t, 20);
  const [id] = await engine.add({ url: `http://127.0.0.1:${videoServer.address().port}/video.mp4`, audioUrl: `http://127.0.0.1:${audioServer.address().port}/audio.m4a` });
  const d = engine.downloads[0];
  await until(() => d.downloaded > 5000);
  await engine.action(id, 'pause');
  assert.equal(d.status, 'paused');
  const videoPart = await fs.stat(path.join(root, 'state', 'parts', id, '0.part'));
  const audioPart = await fs.stat(path.join(root, 'state', 'parts', id, '1.part'));
  assert.ok(videoPart.size > 0 && audioPart.size > 0, 'partial tracks must exist before the resume');
  resumed = true;
  await engine.action(id, 'resume');
  await until(() => ['complete', 'error'].includes(d.status), 20000);
  assert.equal(d.status, 'complete', d.error);
  assert.equal(d.segments[0].downloaded, video.length);
  assert.equal(d.segments[1].downloaded, audio.length);
  assert.ok(rangesAfterResume.some(start => start > 0), 'the resumed transfer must request a non-zero range, not restart from byte 0');
  await runFfmpeg(ffmpegPath, ['-nostdin', '-v', 'error', '-i', d.path, '-f', 'null', '-']);
});

// --- M5 ------------------------------------------------------------------
test('M5: a stalled chunk stream fails instead of hanging forever', async t => {
  async function* stalled() {
    yield Buffer.from('a');
    await new Promise(() => {}); // never yields again
  }
  const seen = [];
  await assert.rejects(
    (async () => { for await (const chunk of watchedChunks(stalled(), { timeoutMs: 50 })) seen.push(chunk); })(),
    /stalled/
  );
  assert.deepEqual(seen, [Buffer.from('a')]);

  async function* healthy() { yield Buffer.from('x'); yield Buffer.from('yz'); }
  const out = [];
  for await (const chunk of watchedChunks(healthy(), { timeoutMs: 5000 })) out.push(chunk);
  assert.deepEqual(Buffer.concat(out), Buffer.from('xyz'));
});

// --- M6 ------------------------------------------------------------------
test('M6: an absurd Content-Length is refused before any byte is written', async t => {
  const root = await tempRoot(t);
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(MAX_DOWNLOAD_BYTES + 1), 'accept-ranges': 'bytes', etag: '"huge-1"' });
      return res.end();
    }
    res.writeHead(416);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const engine = await localEngine(root, t);
  await engine.add({ url: `http://127.0.0.1:${server.address().port}/huge.bin` });
  const d = engine.downloads[0];
  await until(() => d.status === 'error');
  assert.match(d.error, /exceeds the .* download limit/);
  assert.equal(d.path, null);
  const leftovers = await fs.readdir(path.join(root, 'downloads')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e));
  assert.deepEqual(leftovers, []);
});

// DIAGNOSTIC (temporary): if this file's process is still alive after
// 45s, dump active handles so a CI exit-hang names its culprit.
setTimeout(() => {
  console.error('ACTIVE HANDLES', process._getActiveHandles().map(h => h.constructor.name + (h._connectionKey ? ':' + h._connectionKey : '') + (h._idleTimeout ? ':timeout=' + h._idleTimeout : '')));
  console.error('ACTIVE REQUESTS', process._getActiveRequests().map(r => r.constructor.name));
}, 45000).unref();
