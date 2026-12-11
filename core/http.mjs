import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// How long a transfer may go without receiving any bytes before it is
// treated as stalled (M5). Chunk loops reset this budget on every chunk.
export const INACTIVITY_TIMEOUT_MS = 120000;

export function validUrl(value) {
  if (typeof value !== 'string' || value.length > 16384) throw new Error('Invalid download URL.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS downloads are supported.');
  if (url.username || url.password) throw new Error('Use request headers for authentication, not credentials in URLs.');
  return url.href;
}

// --- H1: SSRF guard -------------------------------------------------------
// A download URL may point anywhere on the public internet, but never at
// loopback, private (RFC 1918), link-local or otherwise non-routable
// addresses: a crafted playlist / redirect / page must not be able to make
// the app probe localhost services or cloud metadata endpoints
// (169.254.169.254). Every request -- including every redirect hop -- goes
// through assertPublicUrl() below. Local test servers opt in explicitly
// with { allowPrivateHosts: true }; production callers never pass it.
function ipv4Parts(ip) { return ip.split('.').map(Number); }
function isPrivateIpv4(ip) {
  const [a, b] = ipv4Parts(ip);
  if (a === 10 || a === 127 || (a === 169 && b === 254) || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  return false;
}
export function isPrivateAddress(ip) {
  if (typeof ip !== 'string' || !ip) return false;
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique-local
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIpv4(mapped[1]);
    return false;
  }
  return false;
}

export async function assertPublicUrl(value, { allowPrivateHosts = false, signal } = {}) {
  const url = new URL(validUrl(value));
  if (allowPrivateHosts) return url.href;
  const hostname = url.hostname;
  let addresses;
  if (net.isIP(hostname)) {
    addresses = [{ address: hostname }];
  } else {
    try {
      addresses = await dnsLookup(hostname, { all: true, verbatim: true, signal });
    } catch (error) {
      // Fail closed: an unresolvable host must not be fetched through a
      // fallback path that skips the address check.
      throw new Error(`Cannot resolve host ${hostname}: ${error.message}`);
    }
  }
  if (!addresses?.length) throw new Error(`Cannot resolve host ${hostname}.`);
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`Refusing to connect to a private or loopback address (${hostname}).`);
    }
  }
  return url.href;
}

// --- M5: inactivity watchdog ---------------------------------------------
// Yields chunks from a response stream, but fails if no chunk arrives
// within timeoutMs. A server that dribbles one byte every 29 seconds must
// not hold a download slot forever.
export async function* watchedChunks(stream, { signal, timeoutMs = INACTIVITY_TIMEOUT_MS } = {}) {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      signal?.throwIfAborted();
      let timer;
      const timeout = new Promise((_, reject) => {
        // The watchdog timer must stay ref'd: it is the only thing that can
        // settle the race when the stream stalls forever, and an unref'd
        // timer lets the event loop drain first (node:test then cancels
        // the test with "event loop has already resolved"). It is cleared
        // on every chunk, so it never leaks.
        timer = setTimeout(() => reject(Object.assign(new Error(`Transfer stalled: no data received for ${Math.round(timeoutMs / 1000)} seconds.`), { retryable: false })), timeoutMs);
      });
      let result;
      try {
        result = await Promise.race([iterator.next(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) return;
      yield result.value;
    }
  } finally {
    // Fire-and-forget: a stalled iterator may never settle its return(),
    // and the callers destroy the underlying response themselves.
    iterator.return?.().catch(() => {});
  }
}

export function cleanHeaders(input = {}) {
  const headers = { 'user-agent': 'AwesomeDownloader/0.1', 'accept-encoding': 'identity' };
  const allowed = new Set(['referer', 'cookie', 'authorization', 'origin', 'user-agent', 'accept']);
  for (const [key, value] of Object.entries(input)) {
    if (allowed.has(key.toLowerCase()) && typeof value === 'string' && value.length <= 32768 && !/[\r\n]/.test(value)) headers[key.toLowerCase()] = value;
  }
  return headers;
}

export async function request(url, { method = 'GET', headers = {}, signal, redirects = 0, allowPrivateHosts = false } = {}) {
  url = await assertPublicUrl(url, { allowPrivateHosts, signal });
  if (redirects > 10) throw new Error('Too many redirects.');
  const response = await new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, { method, headers, signal }, resolve);
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Connection timed out.')));
    req.end();
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
    response.resume();
    const target = validUrl(new URL(response.headers.location, url).href);
    const forwarded = { ...headers };
    if (new URL(target).origin !== new URL(url).origin) {
      delete forwarded.authorization;
      delete forwarded.cookie;
      delete forwarded.origin;
      // A Referer can contain private page paths or query parameters. Never
      // disclose the originating page to a different origin during redirects.
      delete forwarded.referer;
    }
    // The redirect target is re-validated (SSRF) by the recursive call.
    return request(target, { method, headers: forwarded, signal, redirects: redirects + 1, allowPrivateHosts });
  }
  response.finalUrl = url;
  return response;
}

export async function probe(url, headers, signal, { allowPrivateHosts = false } = {}) {
  let response = await requestWithRetry(url, { method: 'HEAD', headers, signal, allowPrivateHosts });
  const headStatus = response.statusCode;
  const headInfo = { status: response.statusCode, headers: response.headers, url: response.finalUrl };
  // Some download endpoints (including Google Drive) report a misleading
  // zero length for HEAD while returning the real file to GET. Probe those
  // endpoints with a bounded range request before treating the file as empty.
  const headLength = Number(response.headers['content-length']);
  const headReportsEmpty = Number.isSafeInteger(headLength) && headLength === 0;
  const headHasMetadata = !headReportsEmpty && (response.headers['content-length'] ||
    response.headers['content-range'] || response.headers['accept-ranges'] === 'bytes');
  if (![200, 206].includes(response.statusCode) || !headHasMetadata) {
    response.resume();
    response = await requestWithRetry(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal, allowPrivateHosts });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const confirmedEmpty = [200, 206].includes(headStatus) && headReportsEmpty && response.statusCode === 416 &&
        /^bytes \*\/0$/.test(response.headers['content-range'] || '');
      response.destroy();
      if (confirmedEmpty) return probeInfo(headInfo, false);
      const status = headStatus >= 400 ? headStatus : response.statusCode;
      throw new Error(`Server returned HTTP ${status}.`);
    }
  }
  const info = { status: response.statusCode, headers: response.headers, url: response.finalUrl };
  response.destroy();
  if (info.status < 200 || info.status >= 300) throw new Error(`Server returned HTTP ${info.status}.`);
  return probeInfo(info);
}

function probeInfo(info, ranges = info.headers['accept-ranges'] === 'bytes' || info.status === 206) {
  const range = /^bytes \d+-\d+\/(\d+)$/.exec(info.headers['content-range'] || '');
  const total = range ? Number(range[1]) : Number(info.headers['content-length']);
  return { ...info, total: Number.isSafeInteger(total) && total >= 0 ? total : null,
    ranges,
    validator: info.headers.etag && !info.headers.etag.startsWith('W/') ? info.headers.etag : info.headers['last-modified'] || null };
}

// Candidates for retrying the same GET; session/URL recovery is a separate concern.
export const transientStatus = status => status === 408 || status === 429 || (status >= 500 && status <= 599 && ![501, 505].includes(status));

// Preserve the requested cooldown; the caller decides whether to wait or stop.
export function retryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value.trim()) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

async function requestWithRetry(url, options) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await request(url, options);
    if (!transientStatus(response.statusCode)) return response;

    const status = response.statusCode;
    const wait = retryAfter(response.headers['retry-after']);
    response.destroy();
    if (wait > 60000) {
      throw new Error(`The server requested a longer cooldown. Retry after ${Math.ceil(wait / 1000)} seconds.`);
    }
    if (attempt === 3) throw new Error(`Server returned HTTP ${status} after 4 probe attempts.`);
    await delay(wait ?? 250 * 2 ** attempt, undefined, { signal: options.signal });
  }
}

