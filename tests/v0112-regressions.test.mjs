import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPrivateAddress } from '../core/http.mjs';
import { scopedHeaders } from '../core/hls.mjs';
import { DownloadEngine } from '../core/engine.mjs';

test('SSRF table: mapped/documentation/benchmark/multicast addresses are private', () => {
  for (const ip of ['::ffff:7f00:1', '::ffff:127.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '198.18.0.1', '198.19.255.1', '224.0.0.1', '240.0.0.1', '255.255.255.255', '192.0.0.1',
    '2002:7f00::1', '169.254.169.254', '100.64.0.1', 'fe80::1', 'fd00::1', '::1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('HLS cross-origin headers strip referer as well as credentials', () => {
  const out = scopedHeaders({ cookie: 'a', authorization: 'b', origin: 'o', referer: 'r', 'user-agent': 'ua' },
    'https://example.com/list.m3u8', 'https://cdn.other.net/seg.ts');
  assert.deepEqual(out, { 'user-agent': 'ua' });
});

async function tempEngine(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-v0112-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const engine = new DownloadEngine({ dataDirectory: path.join(dir, 'data'), downloadDirectory: path.join(dir, 'dl'), allowPrivateHosts: true });
  await engine.init();
  t.after(() => engine.close());
  return { engine, dir };
}
const waitFor = async (fn, ms = 15000) => {
  const start = Date.now();
  while (Date.now() - start < ms) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('timed out waiting');
};

test('corrupt downloads.json restores backup instead of bricking startup', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-corrupt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  await fs.mkdir(data, { recursive: true });
  const good = { version: 1, settings: {}, downloads: [{ id: 'x1', url: 'https://example.com/a.zip', filename: 'a.zip', status: 'complete', segments: [] }] };
  await fs.writeFile(path.join(data, 'downloads.json'), '{"downloads":"x"');
  await fs.writeFile(path.join(data, 'downloads.json.bak'), JSON.stringify(good));
  const engine = new DownloadEngine({ dataDirectory: data, downloadDirectory: dir });
  await engine.init();
  assert.equal(engine.downloads.length, 1);
  assert.equal(engine.downloads[0].id, 'x1');
  await engine.close();
});

test('gzip HLS segment is refused, never saved as complete video', async t => {
  const segment = zlib.gzipSync(Buffer.alloc(5000, 7));
  const server = http.createServer((req, res) => {
    if (req.url === '/list.m3u8') { res.end('#EXTM3U\n#EXTINF:5,\nseg.ts\n#EXT-X-ENDLIST\n'); }
    else { res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': segment.length }); res.end(segment); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { engine } = await tempEngine(t);
  await engine.add({ urls: [`http://127.0.0.1:${server.address().port}/list.m3u8`] });
  const done = await waitFor(() => ['error', 'complete'].includes(engine.downloads[0].status) && engine.downloads[0]);
  assert.equal(done.status, 'error');
  assert.match(done.error, /compressed HLS segment/);
});

test('youtube height/audio selectors pass validation; junk is rejected', async t => {
  const { engine } = await tempEngine(t);
  const [id] = await engine.add({ urls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], youtubeFormat: 'height:720', reviewOnly: true });
  assert.equal(engine.downloads[0].youtubeFormat, 'height:720');
  await engine.reviewDownload({ id, youtubeFormat: 'audio', outputFormat: 'mp3', queueOnly: true });
  assert.equal(engine.downloads[0].youtubeFormat, 'audio');
  assert.equal(engine.downloads[0].outputFormat, 'mp3');
  await assert.rejects(engine.add({ urls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], youtubeFormat: 'bestvideo+bestaudio/best' }), /Invalid YouTube format/);
});
