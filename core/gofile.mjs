import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { request, validUrl } from './http.mjs';

// Gofile storage links (store-*.gofile.io/download/web/<id>/<name>) do
// not serve the file to a bare request: without an authorized account
// session they 302-redirect to the https://gofile.io/d/<id> landing
// page, so a download manager following the redirect receives an HTML
// page instead of the file. The browser flow that makes the same link
// work is: a guest (or signed-in) account token exists as the
// accountToken cookie on .gofile.io, and the download page first calls
// GET api.gofile.io/contents/<id> with that token plus a website token
// (X-Website-Token, produced by gofile.io/js/wt.obf.js from the user
// agent, language, account token and a rotating secret). Only after
// that contents call does the storage host honour the cookie and serve
// byte ranges. This module reproduces that flow engine-side so both
// click-intercepted and manually pasted Gofile links download.
//
// The token lives in memory only: it is never persisted, logged, or
// shown in the UI, and a resumed download simply re-authorizes.

const GOFILE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const GOFILE_LANGUAGE = 'en-GB';
const AUTHORIZED_TTL_MS = 30 * 60 * 1000;
// The website-token secret rotates server-side and retired secrets stop
// being accepted, so the generator script is re-fetched regularly
// instead of being baked in or cached for the life of the process.
const WT_CODE_TTL_MS = 60 * 60 * 1000;

export function gofileContentId(value, extraHosts = []) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const isGofile = host === 'gofile.io' || host.endsWith('.gofile.io') || extraHosts.includes(host);
  if (!isGofile) return null;
  const match = /^\/download\/(?:web|direct)\/([^/]+)\//.exec(url.pathname);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

function cookieToken(cookie) {
  const match = /(?:^|;\s*)accountToken=([^;]+)/.exec(cookie || '');
  return match ? match[1].trim() : null;
}

function withAccountToken(cookie, token) {
  const parts = String(cookie || '').split(';').map(part => part.trim()).filter(Boolean)
    .filter(part => !/^accountToken=/i.test(part));
  parts.push(`accountToken=${token}`);
  return parts.join('; ');
}

async function readBody(response, cap, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > cap) { response.destroy(); throw new Error('Gofile response was unexpectedly large.'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class GofileSession {
  constructor({ allowPrivateHosts = false, apiBase = 'https://api.gofile.io',
    wtUrl = 'https://gofile.io/js/wt.obf.js', extraHosts = [] } = {}) {
    this.allowPrivateHosts = allowPrivateHosts;
    this.apiBase = apiBase.replace(/\/$/, '');
    this.wtUrl = wtUrl;
    this.extraHosts = extraHosts;
    this.token = null;
    this.tokenPromise = null;
    this.wtCode = null;
    this.wtCodeAt = 0;
    this.authorized = new Map(); // contentId -> { token, at }
  }

  invalidate() {
    this.token = null;
    this.tokenPromise = null;
    this.authorized.clear();
  }

  // The Gofile API intermittently drops connections; a small bounded
  // retry keeps one dropped socket from failing the whole download.
  async apiRequest(url, { method = 'GET', headers = {}, body, signal } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await request(validUrl(url), {
          method,
          headers: { 'user-agent': GOFILE_UA, 'accept-encoding': 'identity', ...headers },
          body, signal, allowPrivateHosts: this.allowPrivateHosts, socketTimeoutMs: 30000,
        });
        if (response.statusCode >= 500 || response.statusCode === 429) {
          response.destroy();
          lastError = new Error(`Gofile server returned HTTP ${response.statusCode}.`);
        } else {
          return response;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
      }
      if (attempt < 2) await delay(500 * (attempt + 1), undefined, { signal });
    }
    throw lastError || new Error('Gofile request failed.');
  }

  async apiJson(url, options = {}) {
    const response = await this.apiRequest(url, options);
    const text = (await readBody(response, 1024 * 1024, options.signal)).toString('utf8');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* handled below */ }
    if (response.statusCode < 200 || response.statusCode >= 300 || parsed?.status !== 'ok') {
      const detail = parsed?.status && parsed.status !== 'ok' ? ` (${parsed.status})` : '';
      throw Object.assign(new Error(`Gofile authorization failed: HTTP ${response.statusCode}${detail}.`),
        { httpStatus: response.statusCode, apiStatus: parsed?.status || null });
    }
    return parsed.data;
  }

  async mintGuestToken(signal) {
    if (!this.tokenPromise) {
      this.tokenPromise = this.apiJson(`${this.apiBase}/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}', signal,
      }).then(data => {
        if (typeof data?.token !== 'string' || !data.token) throw new Error('Gofile did not return an account token.');
        this.token = data.token;
        return this.token;
      }).finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  async websiteToken(token, signal, forceFreshCode = false) {
    if (forceFreshCode || !this.wtCode || Date.now() - this.wtCodeAt > WT_CODE_TTL_MS) {
      const response = await this.apiRequest(this.wtUrl, { signal });
      if (response.statusCode !== 200) {
        response.destroy();
        throw new Error(`Gofile website-token script returned HTTP ${response.statusCode}.`);
      }
      this.wtCode = (await readBody(response, 512 * 1024, signal)).toString('utf8');
      this.wtCodeAt = Date.now();
    }
    // The generator is Gofile's own obfuscated script. It runs in a vm
    // context whose only global is a navigator stub (user agent +
    // language, which the token is bound to): no process, require,
    // console, timers, or network, string/wasm code generation off,
    // and a hard timeout. Only a 64-hex result is accepted.
    const context = { navigator: { userAgent: GOFILE_UA, language: GOFILE_LANGUAGE } };
    context.globalThis = context;
    vm.createContext(context, { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext(this.wtCode, context, { timeout: 5000 });
    if (typeof context.generateWT !== 'function') throw new Error('Gofile website-token generator was not recognized.');
    const wt = context.generateWT(token);
    if (typeof wt !== 'string' || !/^[0-9a-f]{64}$/i.test(wt)) throw new Error('Gofile website token was not recognized.');
    return wt;
  }

  async authorizeContent(contentId, token, signal, forceFreshCode = false) {
    const wt = await this.websiteToken(token, signal, forceFreshCode);
    const query = new URLSearchParams({ page: '1', pageSize: '100', sortField: 'name', sortDirection: '1' });
    const data = await this.apiJson(`${this.apiBase}/contents/${encodeURIComponent(contentId)}?${query}`, {
      headers: { authorization: `Bearer ${token}`, 'x-website-token': wt, 'x-bl': GOFILE_LANGUAGE },
      signal,
    });
    if (data?.canAccess === false) {
      throw new Error('Gofile says this file cannot be accessed with a guest session (it may need a password or a premium account). Open the Gofile page in the browser and download it from there.');
    }
    this.authorized.set(contentId, { token, at: Date.now() });
    return data;
  }

  // Returns headers that make the storage host serve the file. With
  // force, any cached token/authorization is dropped and a fresh guest
  // session is established (the recovery path when a probe still lands
  // on the HTML page or is refused).
  async authorize(url, headers, signal, { force = false } = {}) {
    const contentId = gofileContentId(url, this.extraHosts);
    if (!contentId) return headers;
    if (force) this.invalidate();
    const existingToken = force ? null : cookieToken(headers.cookie);
    let token = existingToken || this.token || await this.mintGuestToken(signal);
    const cached = this.authorized.get(contentId);
    if (!force && cached?.token === token && Date.now() - cached.at < AUTHORIZED_TTL_MS) {
      return this.downloadHeaders(headers, token);
    }
    try {
      await this.authorizeContent(contentId, token, signal, force);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A stale browser/cached token (or a rotated website-token
      // secret) must not dead-end the download: mint a fresh guest
      // session, re-fetch the generator, and try exactly once more.
      this.invalidate();
      this.wtCode = null;
      token = await this.mintGuestToken(signal);
      await this.authorizeContent(contentId, token, signal, true);
    }
    return this.downloadHeaders(headers, token);
  }

  downloadHeaders(headers, token) {
    return {
      ...headers,
      // The website token is bound to this user agent, and the storage
      // host checks the session against it; keep them consistent.
      'user-agent': GOFILE_UA,
      cookie: withAccountToken(headers.cookie, token),
      referer: headers.referer || 'https://gofile.io/',
    };
  }
}
