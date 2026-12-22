const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Minimal background-worker harness for the IDM-style direct-interception
// messages (interceptDownload / allowBrowserDownload) and their interplay
// with the downloads.onCreated fallback.
function harness({ initialData = {}, nativeError } = {}) {
  const events = {}, nativeRequests = [], downloadCalls = [];
  const event = name => ({ addListener(fn) { events[name] = fn; } });
  const data = structuredClone(initialData), downloads = new Map();
  const storage = {
    async get(key) {
      if (Array.isArray(key)) return structuredClone(Object.fromEntries(key.map(k => [k, data[k]])));
      return structuredClone({ [key]: data[key] });
    },
    async set(value) { Object.assign(data, structuredClone(value)); },
    async remove(key) { delete data[key]; }
  };
  const browser = {
    runtime: {
      id: 'extension-id', getManifest: () => ({ version: '0.1.15' }),
      onMessage: event('message'), onInstalled: event('installed'), onStartup: event('startup'),
      reload() {},
      async sendNativeMessage(host, payload) {
        nativeRequests.push(structuredClone(payload));
        if (nativeError) return { ok: false, error: nativeError };
        return { ok: true, desktopVersion: '0.1.15' };
      }
    },
    storage: { session: storage, local: storage },
    webRequest: { onHeadersReceived: event('response'), onBeforeRequest: event('beforeRequest'), onBeforeSendHeaders: event('requestHeaders') },
    tabs: { onRemoved: event('removed'), onUpdated: event('updated'), sendMessage: async () => ({ ok: true }) },
    contextMenus: { onClicked: event('context'), async removeAll() {}, create() {} },
    downloads: { onCreated: event('download') },
    action: { async setBadgeText() {} }
  };
  Object.assign(browser.downloads, {
    async pause(id) { downloadCalls.push(['pause', id]); },
    async resume(id) { downloadCalls.push(['resume', id]); },
    async cancel(id) { downloadCalls.push(['cancel', id]); downloads.delete(id); },
    async search({ id }) { return downloads.has(id) ? [structuredClone(downloads.get(id))] : []; }
  });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), {
    browser, URL, URLSearchParams, Uint8Array, setTimeout, setInterval: () => 0,
    Date, btoa: v => Buffer.from(v, 'binary').toString('base64'),
    youtubeMedia: require('./youtube-media.js')
  });
  return {
    events, data, nativeRequests, downloadCalls,
    request(message, sender) {
      return new Promise(resolve => {
        const accepted = events.message(message, sender, resolve);
        if (accepted !== true) resolve(undefined);
      });
    },
    async createDownload(item) {
      const value = { state: 'in_progress', tabId: -1, filename: '', referrer: '', ...item };
      downloads.set(value.id, value);
      await events.download(structuredClone(value));
    }
  };
}
const sender = { id: 'extension-id', tab: { id: 5, url: 'https://example.com/page' } };

test('interceptDownload hands the clicked file straight to the desktop with referer, filename and same-origin cookie', async () => {
  const h = harness();
  // The page load itself carried the login cookie for this origin; the
  // click happens before any request for the file URL exists.
  h.events.requestHeaders({ tabId: 5, url: 'https://cdn.example.com/page', requestHeaders: [{ name: 'Cookie', value: 'session=abc' }] });
  h.events.requestHeaders({ tabId: 5, url: 'https://other.example.com/page', requestHeaders: [{ name: 'Cookie', value: 'nope=x' }] });
  const result = await h.request(
    { action: 'interceptDownload', item: { url: 'https://cdn.example.com/movie.mkv', filename: 'movie.mkv', referer: 'https://example.com/page' } },
    sender);
  assert.equal(result.ok, true);
  assert.equal(h.nativeRequests.length, 1);
  assert.equal(h.nativeRequests[0].action, 'download');
  assert.equal(h.nativeRequests[0].url, 'https://cdn.example.com/movie.mkv');
  assert.equal(h.nativeRequests[0].filename, 'movie.mkv');
  assert.equal(h.nativeRequests[0].referer, 'https://example.com/page');
  assert.equal(h.nativeRequests[0].requestHeaders.cookie, 'session=abc');
});

test('interceptDownload failure answers fallback so the browser keeps the download', async () => {
  const h = harness({ nativeError: 'The desktop app did not accept this download.' });
  const result = await h.request(
    { action: 'interceptDownload', item: { url: 'https://example.com/movie.mkv', filename: 'movie.mkv', referer: 'https://example.com/page' } },
    sender);
  assert.equal(result.ok, false);
  assert.equal(result.fallback, true);
  assert.ok(h.data.lastError);
});

test('interceptDownload respects the OFF setting, incognito and .crx without touching the desktop', async () => {
  const off = harness({ initialData: { interceptDownloads: false, interceptDownloadsUserSet: true } });
  const item = { url: 'https://example.com/movie.mkv', filename: 'movie.mkv', referer: 'https://example.com/page' };
  assert.equal((await off.request({ action: 'interceptDownload', item }, sender)).fallback, true);
  assert.equal(off.nativeRequests.length, 0);

  const h = harness();
  const incognito = { id: 'extension-id', tab: { id: 6, url: 'https://example.com/page', incognito: true } };
  assert.equal((await h.request({ action: 'interceptDownload', item }, incognito)).fallback, true);
  assert.equal((await h.request({ action: 'interceptDownload', item: { ...item, url: 'https://example.com/ext.crx' } }, sender)).fallback, true);
  assert.equal(h.nativeRequests.length, 0);
});

test('allowBrowserDownload stops the onCreated fallback from grabbing an intentional browser download', async () => {
  const h = harness();
  await h.request({ action: 'allowBrowserDownload', url: 'https://example.com/movie.mkv' }, sender);
  await h.createDownload({ id: 1, tabId: 5, url: 'https://example.com/movie.mkv', filename: 'movie.mkv' });
  assert.equal(h.nativeRequests.length, 0);
  assert.deepEqual(h.downloadCalls, []);
  // The allowance is one-shot: a later, separate browser download of the
  // same URL is handed over by the fallback as before.
  await h.createDownload({ id: 2, tabId: 5, url: 'https://example.com/movie.mkv', filename: 'movie.mkv' });
  assert.equal(h.nativeRequests.length, 1);
  assert.deepEqual(h.downloadCalls, [['pause', 2], ['cancel', 2]]);
});

test('opaque attachment downloads still use the onCreated pause-handoff-cancel fallback', async () => {
  const h = harness();
  await h.createDownload({ id: 3, tabId: 5, url: 'https://example.com/get?id=42', finalUrl: 'https://example.com/get?id=42', filename: 'movie.mkv', referrer: 'https://example.com/page' });
  assert.equal(h.nativeRequests.length, 1);
  assert.equal(h.nativeRequests[0].filename, 'movie.mkv');
  assert.deepEqual(h.downloadCalls, [['pause', 3], ['cancel', 3]]);
});

test('repeated interceptDownload for the same file shares one handoff', async () => {
  const h = harness();
  const item = { url: 'https://example.com/movie.mkv', filename: 'movie.mkv', referer: 'https://example.com/page' };
  const [a, b] = await Promise.all([
    h.request({ action: 'interceptDownload', item }, sender),
    h.request({ action: 'interceptDownload', item }, sender)
  ]);
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.equal(h.nativeRequests.length, 1);
});
