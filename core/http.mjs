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
  const [a, b, c] = ipv4Parts(ip);
  if (a === 10 || a === 127 || (a === 169 && b === 254) || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a >= 224) return true; // multicast, reserved, 255.255.255.255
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
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (lower.startsWith('2002:')) { // 6to4 embeds an IPv4 address
      const parts = lower.split(':');
      const hi = parseInt(parts[1] || '0', 16);
      if (isPrivateIpv4(`${hi >> 8}.${hi & 255}.0.0`)) return true;
    }
    if (lower.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix
    if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0:')) return true; // documentation / Teredo
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }
  return false;
}

export async function resolvePublicUrl(value, { allowPrivateHosts = false, signal } = {}) {
  const url = new URL(validUrl(value));
  if (allowPrivateHosts) return { href: url.href, addresses: null };
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(hostname)) {
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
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
  return { href: url.href, addresses };
}
export async function assertPublicUrl(value, options = {}) {
  return (await resolvePublicUrl(value, options)).href;
}

// --- M5: inactivity watchdog ---------------------------------------------
// Yields chunks from a response stream, but fails if no chunk arrives
// within timeoutMs. A server that dribbles one byte every 29 seconds must
// not hold a download slot forever.
export async function* watchedChunks(stream, { signal, timeoutMs = INACTIVITY_TIMEOUT_MS, minRateWindowMs = 300000, minRateBytes = 300 * 1024 } = {}) {
  const iterator = stream[Symbol.asyncIterator]();
  // Minimum-rate guard: a server dribbling a few bytes just under the
  // inactivity timeout must not hold a slot forever. Below ~1 KiB/s over
  // a rolling 5-minute window the transfer is treated as stalled.
  // Callers pass minRateBytes: 0 when the user set a speed limit: the
  // limit is shared by every connection, so a per-connection rate below
  // the guard can be exactly what the user asked for, not a stall.
  // Stall errors carry `stalled: true` so a ranged transfer can retry
  // just its segment (resuming from the bytes already on disk) instead
  // of failing the whole download; retryable stays false for callers
  // whose retry would restart from byte zero.
  let windowStart = Date.now(), windowBytes = 0;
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
        timer = setTimeout(() => reject(Object.assign(new Error(`Transfer stalled: no data received for ${Math.round(timeoutMs / 1000)} seconds.`), { retryable: false, stalled: true })), timeoutMs);
      });
      let result;
      try {
        result = await Promise.race([iterator.next(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) return;
      windowBytes += result.value.length || 0;
      const now = Date.now();
      if (minRateBytes > 0 && now - windowStart >= minRateWindowMs) {
        if (windowBytes < minRateBytes) throw Object.assign(new Error('Transfer stalled: the server is sending data too slowly to finish.'), { retryable: false, stalled: true });
        windowStart = now; windowBytes = 0;
      }
      yield result.value;
    }
  } finally {
    // Fire-and-forget: a stalled iterator may never settle its return(),
    // and the callers destroy the underlying response themselves.
    iterator.return?.().catch(() => {});
  }
}

export function cleanHeaders(input = {}) {
  const headers = { 'user-agent': 'STDownloadManager/0.1', 'accept-encoding': 'identity' };
  const allowed = new Set(['referer', 'cookie', 'authorization', 'origin', 'user-agent', 'accept']);
  for (const [key, value] of Object.entries(input)) {
    if (allowed.has(key.toLowerCase()) && typeof value === 'string' && value.length <= 32768 && !/[\r\n]/.test(value)) headers[key.toLowerCase()] = value;
  }
  return headers;
}

export async function request(url, { method = 'GET', headers = {}, body, signal, redirects = 0, allowPrivateHosts = false, socketTimeoutMs = 30000 } = {}) {
  const resolved = await resolvePublicUrl(url, { allowPrivateHosts, signal });
  url = resolved.href;
  if (redirects > 10) throw new Error('Too many redirects.');
  // DNS pinning: connect to exactly the addresses that passed the SSRF
  // check (custom lookup), so a rebinding second resolution cannot swap
  // in a private address. Host header and TLS SNI still use the hostname.
  const lookup = resolved.addresses ? (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    const list = resolved.addresses.map(a => ({ address: a.address, family: a.family || net.isIP(a.address) }));
    if (options?.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  } : undefined;
  if (body !== undefined && !Object.keys(headers).some(key => key.toLowerCase() === 'content-length')) {
    headers = { ...headers, 'content-length': Buffer.byteLength(body) };
  }
  const response = await new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, { method, headers, signal, lookup, servername: new URL(url).hostname }, resolve);
    req.on('error', reject);
    // Socket inactivity timeout: covers a server that accepts the
    // connection but never sends headers, and a body that stops
    // mid-transfer. Callers pacing reads with a speed limit pass a
    // longer budget (see DownloadEngine.socketTimeoutFor).
    if (socketTimeoutMs > 0) req.setTimeout(socketTimeoutMs, () => req.destroy(new Error('Connection timed out.')));
    req.end(body);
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
    // 303 (and 301/302 for POST) convert to a bodyless GET; other
    // redirects keep method and body. The redirect target is
    // re-validated (SSRF) by the recursive call.
    const toGet = response.statusCode === 303 || ([301, 302].includes(response.statusCode) && method === 'POST');
    if (toGet) { delete forwarded['content-length']; delete forwarded['content-type']; }
    return request(target, { method: toGet ? 'GET' : method, headers: forwarded, body: toGet ? undefined : body, signal, redirects: redirects + 1, allowPrivateHosts, socketTimeoutMs });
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
  // A HEAD that omits Accept-Ranges (or the length) does not prove the
  // server cannot do byte ranges: many servers support ranges on GET
  // without advertising them on HEAD, and trusting the HEAD alone would
  // silently cap the download at one connection. Verify with a bounded
  // one-byte range GET. An explicit "accept-ranges: none" with a known
  // length is respected without the extra request. Any failure of the
  // verification request falls back to the HEAD facts (single
  // connection) instead of failing a download the HEAD said was fine;
  // the transfer itself will surface a real error if there is one.
  const headTotal = /^bytes \d+-\d+\/(\d+)$/.exec(info.headers['content-range'] || '')?.[1] ?? info.headers['content-length'];
  const headTotalKnown = headTotal !== undefined && /^\d+$/.test(headTotal) && Number(headTotal) > 0;
  const acceptRanges = info.headers['accept-ranges'];
  const headUsable = [200, 206].includes(headStatus) && headHasMetadata;
  if (headUsable && info.status === 200 && (acceptRanges === undefined || !headTotalKnown) && !headReportsEmpty) {
    try {
      const check = await requestWithRetry(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal, allowPrivateHosts });
      const checkInfo = { status: check.statusCode, headers: check.headers, url: check.finalUrl };
      check.destroy();
      if (check.statusCode === 206) {
        const range = /^bytes 0-\d+\/(\d+)$/.exec(check.headers['content-range'] || '');
        if (range && Number(range[1]) > 0) {
          // Range support proven. Total and validator come from the GET;
          // filename/type metadata the GET omitted stays from the HEAD.
          const merged = { ...info.headers, ...check.headers, 'content-length': range[1] };
          if (!check.headers['content-disposition'] && info.headers['content-disposition']) merged['content-disposition'] = info.headers['content-disposition'];
          if (!check.headers['content-type'] && info.headers['content-type']) merged['content-type'] = info.headers['content-type'];
          return probeInfo({ status: 206, headers: merged, url: checkInfo.url }, true);
        }
      } else if (check.statusCode === 200) {
        // The server ignored the range: one honest connection. Prefer
        // the HEAD length; the GET length is the fallback when the HEAD
        // never stated one.
        const getLength = check.headers['content-length'];
        const headersOut = headTotalKnown || !/^\d+$/.test(getLength || '')
          ? info.headers : { ...info.headers, 'content-length': getLength };
        return probeInfo({ ...info, headers: headersOut }, false);
      }
      // Any other status: fall through to the HEAD facts below.
    } catch (error) {
      if (signal?.aborted) throw error;
      // Fall through to the HEAD facts below.
    }
  }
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

