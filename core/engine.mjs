
import ffmpegPath from 'ffmpeg-static';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { validUrl, cleanHeaders, request, probe, transientStatus, retryAfter, watchedChunks, INACTIVITY_TIMEOUT_MS } from './http.mjs';
import { parseContentHash, verifyFileHash } from './integrity.mjs';
import { resolveHls, scopedHeaders } from './hls.mjs';
import { youtubeUrl, downloadYoutube } from './youtube.mjs';
import {streamProgress} from './stream-progress.mjs';
import {downloadSabr,normalizeSabrSession} from './sabr.mjs';
import { GofileSession, gofileContentId } from './gofile.mjs';
import { driveFileId, resolveDriveDownload } from './drive.mjs';

// M6: no single download may claim more than 1 TiB. Anything larger is a
// corrupt/malicious Content-Length, not a real file for this app.
export const MAX_DOWNLOAD_BYTES = 1024 ** 4;
// M7: a per-origin one-connection limit lives at most this long after the
// server's last Retry-After; success lifts it immediately (see run()).
const CONNECTION_LIMIT_TTL_MS = 60_000;

const TRANSIENT = new Set(['downloading', 'probing', 'assembling']);
const CATEGORY = { Video: /\.(mp4|webm|mkv|mov|avi|m4v)$/i, Audio: /\.(mp3|m4a|aac|flac|ogg|wav)$/i, Archives: /\.(zip|7z|rar|tar|gz|iso)$/i, Documents: /\.(pdf|docx?|xlsx?|pptx?|txt|csv|epub)$/i, Programs: /\.(exe|msi|msix)$/i };
export function safeFilename(value) {
  let name = path.win32.basename(String(value || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (name.length > 180) {
    const extension = path.win32.extname(name);
    if (extension && extension.length < 180) {
      const basename = name.slice(0, -extension.length).slice(0, 180 - extension.length).replace(/[. ]+$/, '');
      name = basename + extension;
    } else name = name.slice(0, 180).replace(/[. ]+$/, '');
  }
  if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `download_${name || 'file'}`;
  return name;
}
function suggestedName(url, disposition) {
  const utf = /filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition || '');
  const plain = /filename="([^"]+)"|filename=([^;]+)/i.exec(disposition || '');
  const extended = (utf?.[1] || utf?.[2] || '').trim().match(/^UTF-8'[^']*'(.*)$/i)?.[1];
  const candidates = [
    extended === undefined ? null : () => decodeURIComponent(extended),
    plain ? () => (plain[1] || plain[2]).trim() : null,
    () => decodeURIComponent(new URL(url).pathname.split('/').pop())
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { const name = candidate(); if (name) return safeFilename(name); } catch { /* Try the standard fallback. */ }
  }
  return 'download';
}
const categoryFor = name => Object.entries(CATEGORY).find(([, re]) => re.test(name))?.[0] || 'Other';
// Marks a transfer failure that another attempt cannot fix, or the wait the server asked for.
const failure = (message, retryable = false, retryDelay = null, httpStatus = null) =>
  Object.assign(new Error(message), { retryable, retryDelay, httpStatus });
// M7: 429/503 are capacity signals ("too many connections / too fast"),
// with or without a Retry-After -- many connection-limiting servers omit
// the header, and treating those rejections as ordinary transient errors
// made every segment retry in place until one exhausted its attempts and
// failed the whole download. A 403 is a permanent refusal (bad auth,
// geo-block, range not supported) -- it must never be mistaken for "too
// many connections", and a capacity limit is lifted on success or expiry.
const connectionLimitFailure = error => [429, 503].includes(error?.httpStatus);
// How long to wait before the capacity retry/restart: the longest
// Retry-After the server asked for, or a short default pause when it
// sent none, so its connection slots can clear first.
const capacityDelay = failures => {
  const requested = failures.map(r => r.reason.retryDelay).filter(Number.isFinite);
  return requested.length ? Math.max(...requested) : 500;
};
// A file-host link that needs a session the engine does not have
// (the Gofile case, a private Google Drive file) redirects to an
// HTML landing or sign-in page. Saving that page under the file's
// name and calling it complete is a fake success -- it happened
// with extensionless names too (Google's sign-in page saved as
// "identifier", "identifier.htm", "identifier.bin"), so the guard
// covers every expected name that is not itself an HTML file.
// Only a genuine .html/.htm download is unaffected.
const htmlLanding = (contentType, filename) =>
  /(?:text\/html|application\/xhtml)/i.test(String(contentType || '')) &&
  !/\.(?:html?|xhtml)$/i.test(String(filename || ''));
const htmlLandingError = filename => failure(
  `The server returned a web page instead of ${filename}. The link may need a sign-in or a fresh download link from the site; open it in the browser and try again.`);
const signInError = () => failure(
  'This file needs a signed-in account with access to it (the server sent a sign-in page instead of the file). Open the link in the browser, sign in, and start the download from there so ST Download Manager can capture it, or share the file as anyone-with-the-link.');
const isSignInUrl = value => {
  try { return new URL(value).hostname.toLowerCase() === 'accounts.google.com'; }
  catch { return false; }
};

export class DownloadEngine extends EventEmitter {
  constructor({ dataDirectory, downloadDirectory, tickMs = 500, allowPrivateHosts = false, inactivityTimeoutMs = INACTIVITY_TIMEOUT_MS, socketTimeoutMs = null, gofileOptions = {}, driveOptions = {} }) {
    super();
    this.allowPrivateHosts = allowPrivateHosts;
    this.inactivityTimeoutMs = Number.isFinite(inactivityTimeoutMs) && inactivityTimeoutMs > 0 ? inactivityTimeoutMs : INACTIVITY_TIMEOUT_MS;
    this.socketTimeoutMs = Number.isFinite(socketTimeoutMs) && socketTimeoutMs > 0 ? socketTimeoutMs : null;
    this.dataDirectory = dataDirectory;
    this.statePath = path.join(dataDirectory, 'downloads.json');
    this.partsDirectory = path.join(dataDirectory, 'parts');
    this.settings = { defaultDirectory: downloadDirectory, maxConcurrent: 3, connections: 8, speedLimitKbps: 0, categoryDirectories: {}, notifyOnComplete: true, revealOnComplete: false, confirmBrowserDownloads: true, startWithWindows: true };
    this.downloads = [];
    this.jobs = new Map();
    this.persistChain = Promise.resolve();
    this.tickMs = tickMs;
    this.closing = false;
    this.rateTail = Promise.resolve();
    this.rateNext = 0;
    this.originConnectionLimits = new Map();
    // Memory-only Gofile guest session (see core/gofile.mjs). The
    // token is never written into download state, so a Gofile
    // download resumes after a restart by re-authorizing.
    this.gofile = new GofileSession({ allowPrivateHosts, ...gofileOptions });
    this.driveOptions = driveOptions;
  }
  async init() {
    await fs.mkdir(this.dataDirectory, { recursive: true });
    await fs.mkdir(this.partsDirectory, { recursive: true });
    let rawState = null;
    try { rawState = await fs.readFile(this.statePath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(`Could not load download history: ${error.message}`); }
    if (rawState !== null) {
      let state = null;
      try { state = JSON.parse(rawState); } catch { state = null; }
      if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray(state.downloads)
        || (state.settings !== undefined && (typeof state.settings !== 'object' || Array.isArray(state.settings)))) {
        // Corrupt or wrong-shape history must not brick startup: restore
        // the backup, else start empty and keep the corrupt file aside.
        let restored = null;
        try {
          const backup = JSON.parse(await fs.readFile(`${this.statePath}.bak`, 'utf8'));
          if (backup && Array.isArray(backup.downloads)) restored = backup;
        } catch { /* no usable backup */ }
        if (restored) {
          state = restored;
          await fs.copyFile(`${this.statePath}.bak`, this.statePath).catch(() => {});
        } else {
          const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
          await fs.rename(this.statePath, `${this.statePath}.corrupt-${stamp}`).catch(() => {});
          state = { downloads: [], settings: {} };
        }
      }
      try {
      this.updateSettings(state.settings || {}, false);
      this.downloads = (state.downloads || []).map(d => ({ ...d, status: TRANSIENT.has(d.status) ? 'paused' : d.status, speed: 0 }));
      // H2: after a restart the SABR session and the auth headers are gone
      // by design (they are never written to disk -- see persist()). A
      // download that depended on them cannot resume: say so explicitly
      // instead of retrying the bare URL and failing with a confusing 403.
      // The user must re-add it from the browser, which captures a fresh
      // session / fresh credentials.
      for (const d of this.downloads) {
        if (['complete', 'cancelled'].includes(d.status)) continue;
        if (d.sabrSessionLost) {
          d.status = 'error';
          d.resumable = false;
          d.error = 'This YouTube download cannot resume after a restart: its streaming session was not saved. Re-add it from the browser to download it again.';
        } else if (d.authHeadersLost &&
            !gofileContentId(d.url, this.gofile.extraHosts) &&
            !driveFileId(d.url, this.driveOptions.extraHosts || [])) {
          // Gofile / Google Drive links re-derive their session and
          // direct URL from the stored link, so they stay resumable.
          d.status = 'error';
          d.resumable = false;
          d.error = 'This download cannot resume after a restart: its saved sign-in headers were not stored. Re-add it from the browser to download it again.';
        }
      }
      } catch (error) { throw new Error(`Could not load download history: ${error.message}`); }
    }
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref();
    this.tick();
    return this;
  }
  snapshot() {
    return { downloads: this.downloads.map(({ segments, headers, validator, sabr, ...d }) => ({ ...d,
      streamProgress: d.kind==='hls'?streamProgress(segments||[]):undefined,
      connectionsProgress: (segments || []).map(s => ({ start: s.start, end: s.end, downloaded: s.downloaded,
        total: s.end === null ? null : s.end - s.start + 1,
        status: s.done || (s.end !== null && s.downloaded === s.end - s.start + 1) ? 'complete' : d.status })) })), settings: { ...this.settings } };
  }
  async persist() {
    // H2: headers (cookies / authorization) and the SABR session
    // (requestBody, poToken, streaming config) are never written to disk.
    // Instead a non-sensitive flag records that a restart cannot resume
    // the download, so init() can declare it non-resumable explicitly.
    const content = JSON.stringify({ version: 1, settings: this.settings, downloads: this.downloads.map(d => ({ ...d, headers: undefined, sabr: undefined,
      sabrSessionLost: (d.sabrSessionLost || d.sabr) ? true : undefined,
      authHeadersLost: (d.authHeadersLost || d.headers?.cookie || d.headers?.authorization || d.headers?.referer || d.headers?.origin) ? true : undefined })) }, null, 2);
    this.persistChain = this.persistChain.catch(() => {}).then(async () => {
      const temp = `${this.statePath}.tmp`;
      await fs.mkdir(path.dirname(this.statePath), { recursive: true });
      const handle = await fs.open(temp, 'w', 0o600);
      try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
      await fs.rename(temp, this.statePath);
      // Keep a recovery copy of every good state write.
      await fs.copyFile(this.statePath, `${this.statePath}.bak`).catch(() => {});
    });
    return this.persistChain;
  }
  changed() { this.emit('change', this.snapshot()); }
  updateSettings(patch, save = true) {
    if (!patch || typeof patch !== 'object') throw new Error('Invalid settings.');
    const next = { ...this.settings };
    for (const [key, max] of [['maxConcurrent', 16], ['connections', 32], ['speedLimitKbps', 1048576]]) {
      if (patch[key] !== undefined) {
        const n = Number(patch[key]);
        if (!Number.isInteger(n) || n < (key === 'speedLimitKbps' ? 0 : 1) || n > max) throw new Error(`Invalid ${key}.`);
        next[key] = n;
      }
    }
    if (patch.defaultDirectory !== undefined) {
      if (typeof patch.defaultDirectory !== 'string' || !path.isAbsolute(patch.defaultDirectory)) throw new Error('Choose an absolute download folder.');
      next.defaultDirectory = path.resolve(patch.defaultDirectory);
    }
    if (patch.categoryDirectories !== undefined) {
      if (!patch.categoryDirectories || typeof patch.categoryDirectories !== 'object' || Array.isArray(patch.categoryDirectories)) throw new Error('Invalid category folders.');
      next.categoryDirectories = {};
      for (const [category, folder] of Object.entries(patch.categoryDirectories)) {
        if (![...Object.keys(CATEGORY), 'Other'].includes(category) || typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Invalid category folder.');
        next.categoryDirectories[category] = path.resolve(folder);
      }
    }
    for (const key of ['notifyOnComplete', 'revealOnComplete', 'confirmBrowserDownloads', 'hideCompletionDialog', 'startWithWindows']) if (patch[key] !== undefined) { if (typeof patch[key] !== 'boolean') throw new Error(`Invalid ${key}.`); next[key] = patch[key]; }
    if (next.speedLimitKbps !== this.settings.speedLimitKbps) this.rateNext = 0;
    this.settings = next;
    if (save) return this.persist().then(() => { this.changed(); this.tick(); return this.snapshot(); });
  }
  async add({ urls, url, audioUrl, outputFormat, youtubeFormat, sabr, filename, scheduledAt, referer, headers, directory, category, description, queueOnly = false, reviewOnly = false, reuseActive = false } = {}) {
    const source = urls || (url ? [url] : []);
    if (!Array.isArray(source) || !source.length || source.length > 500) throw new Error('Add between 1 and 500 download URLs.');
    const normalized = source.map(validUrl);
    if(youtubeFormat!==undefined&&(!/^(?:audio(?::[\w-]+)?|height:\d{3,4}|[\w-]+(?:\+[\w-]+)?)$/.test(youtubeFormat)||youtubeFormat.length>80||normalized.some(u=>!youtubeUrl(u))))throw new Error('Invalid YouTube format.');
    if(outputFormat!==undefined&&!['mp4','mp3'].includes(outputFormat))throw new Error('Invalid output format.');
    const sabrSession=sabr===undefined?undefined:normalizeSabrSession(sabr);
    if(sabrSession&&normalized.length!==1)throw new Error('A SABR session requires exactly one YouTube stream.');
    const audio = audioUrl ? validUrl(audioUrl) : undefined;
    if (audio && normalized.length !== 1) throw new Error('A separate audio track requires exactly one video.');
    const when = scheduledAt ? new Date(scheduledAt).getTime() : null;
    if (when !== null && !Number.isFinite(when)) throw new Error('Invalid scheduled time.');
    if (normalized.some(u => /\.mpd(?:[?#]|$)/i.test(u))) throw new Error('DASH streams need a muxing engine; direct files and non-encrypted HLS VOD are supported.');
    if (directory !== undefined && (typeof directory !== 'string' || !path.isAbsolute(directory))) throw new Error('Choose an absolute save folder.');
    if (category !== undefined && ![...Object.keys(CATEGORY), 'Other'].includes(category)) throw new Error('Invalid category.');
    if (description !== undefined && (typeof description !== 'string' || description.length > 4096)) throw new Error('Description is too long.');
    if(reuseActive && normalized.length===1){
      const existing=this.downloads.find(d=>!['complete','cancelled','error'].includes(d.status) && d.outputFormat===outputFormat &&
        (sabrSession ? d.sabr?.videoId===sabrSession.videoId && d.sabr?.videoItag===sabrSession.videoItag && d.sabr?.audioItag===sabrSession.audioItag : !d.sabr && d.url===normalized[0] && d.audioUrl===audio && d.youtubeFormat===youtubeFormat));
      if(existing)return [existing.id];
    }
    const added = normalized.map(u => {
      const name = safeFilename(filename || suggestedName(u));
      const selectedCategory = category || categoryFor(name);
      return { id: randomUUID(), url: u, audioUrl: audio, outputFormat, youtubeFormat, sabr:sabrSession, filename: name, explicitFilename: Boolean(filename), category: selectedCategory, explicitCategory: Boolean(category), description: description || '',
        status: queueOnly || reviewOnly ? 'paused' : when && when > Date.now() ? 'scheduled' : 'queued', needsReview: reviewOnly, scheduledAt: when ? new Date(when).toISOString() : null,
        downloaded: 0, total: null, speed: 0, connections: 0, error: null, path: null,
        directory: directory || this.settings.categoryDirectories[selectedCategory] || this.settings.defaultDirectory, createdAt: new Date().toISOString(), segments: [], validator: null,
        headers: cleanHeaders({ ...headers, ...(referer ? { referer } : {}) }) };
    });
    this.downloads.push(...added);
    await this.persist();
    this.changed(); this.tick();
    return added.map(d => d.id);
  }
  async reviewDownload({ id, filename, directory, category, description = '', queueOnly = false, scheduledAt, youtubeFormat, outputFormat } = {}) {
    const d = this.downloads.find(d => d.id === id);
    if (!d?.needsReview || this.jobs.has(id)) throw new Error('This download is not waiting for confirmation.');
    if (directory !== undefined && (typeof directory !== 'string' || !path.isAbsolute(directory))) throw new Error('Choose an absolute save folder.');
    if (category !== undefined && ![...Object.keys(CATEGORY), 'Other'].includes(category)) throw new Error('Invalid category.');
    if (typeof description !== 'string' || description.length > 4096) throw new Error('Description is too long.');
    const when = scheduledAt ? new Date(scheduledAt).getTime() : null;
    if (when !== null && !Number.isFinite(when)) throw new Error('Invalid scheduled time.');
    if (youtubeFormat !== undefined) {
      if (!/^(?:audio(?::[\w-]+)?|height:\d{3,4}|[\w-]+(?:\+[\w-]+)?)$/.test(youtubeFormat) || youtubeFormat.length > 80) throw new Error('Invalid YouTube format.');
      d.youtubeFormat = youtubeFormat;
    }
    if (outputFormat !== undefined) {
      if (!['mp4', 'mp3'].includes(outputFormat)) throw new Error('Invalid output format.');
      d.outputFormat = outputFormat;
    }
    if (filename) { d.explicitFilename ||= filename !== d.filename; d.filename = safeFilename(filename); }
    if (category) { d.category = category; d.explicitCategory = true; }
    if (directory) d.directory = path.resolve(directory);
    d.description = description; d.needsReview = false; d.scheduledAt = when ? new Date(when).toISOString() : null;
    d.status = queueOnly ? 'paused' : when && when > Date.now() ? 'scheduled' : 'queued';
    await this.persist(); this.changed(); this.tick();
    return [d.id];
  }
  async action(id, action) {
    const d = this.downloads.find(d => d.id === id);
    if (!d) throw new Error('Download not found.');
    if (!['pause', 'resume', 'retry', 'cancel', 'remove', 'deleteFile', 'redownload'].includes(action)) throw new Error('Unknown download action.');
    if (['pause', 'cancel', 'remove', 'deleteFile', 'redownload'].includes(action)) {
      const job = this.jobs.get(id);
      if (job) { job.controller.abort(); await job.promise; }
      if (action === 'pause' && d.status !== 'complete') d.status = 'paused';
      if (action === 'cancel' && d.status !== 'complete') { d.status = 'cancelled'; d.needsReview = false; }
      if (action === 'redownload') {
        d.status = 'queued'; d.downloaded = 0; d.error = null; d.scheduledAt = null;
        if (d.path) await fs.rm(d.path, { force: true }).catch(() => {});
      }
      if (action === 'remove' || action === 'deleteFile') {
        if (action === 'deleteFile' && d.path) {
          await fs.rm(d.path, { force: true }).catch(() => {});
        }
        this.downloads = this.downloads.filter(x => x.id !== id);
      }
      if (action !== 'pause') { await fs.rm(path.join(this.partsDirectory, id), { recursive: true, force: true }); d.segments = []; if (d.status !== 'complete') d.downloaded = 0; }
    } else {
      if (d.needsReview) throw new Error('Confirm this browser download in Download File Info first.');
      if (this.jobs.has(id) || d.status === 'complete') return;
      d.error = null; d.status = 'queued'; d.scheduledAt = null;
    }
    d.speed = 0;
    await this.persist(); this.changed(); this.tick();
  }
  tick() {
    if (this.closing) return;
    for (const d of this.downloads) {
      if (d.status === 'scheduled' && new Date(d.scheduledAt).getTime() <= Date.now()) d.status = 'queued';
      if (d.status === 'queued' && !this.jobs.has(d.id) && this.jobs.size < this.settings.maxConcurrent) {
        const controller = new AbortController();
        const job = { controller, promise: null };
        this.jobs.set(d.id, job);
        job.promise = this.run(d, controller.signal).catch(error => {
          d.status = controller.signal.aborted ? 'paused' : 'error';
          d.error = controller.signal.aborted ? null : error.message;
        }).finally(async () => {
          d.speed = 0;
          // Keep the job owned until all cleanup and its final checkpoint finish.
          try { await this.persist(); } catch (error) { d.status = 'error'; d.error = `History checkpoint failed: ${error.message}`; }
          this.jobs.delete(d.id); if (!this.jobs.size) this.rateNext = 0; this.changed(); this.tick();
        });
      }
    }
  }
  // Chunk stream with the stall watchdog. When the user set a speed
  // limit it is shared by every connection, so the watchdog's
  // minimum-rate guard is disabled: a slow per-connection rate is then
  // the user's own setting, not a stalled server, and must not fail
  // the download minutes in.
  watched(response, signal) {
    return watchedChunks(response, { signal, timeoutMs: this.inactivityTimeoutMs,
      minRateBytes: this.settings.speedLimitKbps ? 0 : undefined });
  }
  // Socket inactivity budget for a transfer request. Without a speed
  // limit it is the plain 30s stall timeout. With one, reads are paced
  // by the shared limiter: at a low limit split across many connections
  // a single connection may legitimately sit idle between chunks for
  // longer than 30s, and the plain timeout would keep killing and
  // retrying healthy connections. Scale the budget to the worst pacing
  // gap (a large chunk's worth of the shared limit), bounded.
  socketTimeoutFor(parallelism = 1) {
    if (this.socketTimeoutMs) return this.socketTimeoutMs;
    const limit = this.settings.speedLimitKbps;
    if (!limit) return 30000;
    const gapMs = 2 * 262144 * Math.max(1, parallelism) * 1000 / (limit * 1024);
    return Math.round(Math.min(600000, Math.max(30000, gapMs)));
  }
  async throttle(bytes, signal) {
    if (!this.settings.speedLimitKbps) return;
    const wait = Math.max(0, this.rateNext - Date.now());
    this.rateNext = Math.max(Date.now(), this.rateNext) + bytes * 1000 / (this.settings.speedLimitKbps * 1024);
    if (wait) await delay(wait, undefined, { signal });
  }
  async run(d, signal) {
    d.status = 'probing'; d.error = null; d.notice = null; this.changed();
    // H2: a download whose session / auth headers were lost across a
    // restart must not silently retry the bare URL (403). Fail with the
    // explicit message set by init(); the user re-adds it from the browser.
    if (d.sabrSessionLost) throw new Error('This YouTube download cannot resume after a restart: its streaming session was not saved. Re-add it from the browser to download it again.');
    // Gofile and Google Drive downloads re-derive their session /
    // direct URL from the stored link, so lost captured headers do
    // not dead-end them (a private Drive file then fails with the
    // clear sign-in message from core/drive.mjs).
    const rederivable = Boolean(gofileContentId(d.url, this.gofile.extraHosts) ||
      driveFileId(d.url, this.driveOptions.extraHosts || []));
    if (d.authHeadersLost && !rederivable) throw new Error('This download cannot resume after a restart: its saved sign-in headers were not stored. Re-add it from the browser to download it again.');
    if(d.sabr){await this.runSabr(d,cleanHeaders(d.headers),signal);return;}
    if(youtubeUrl(d.url)) {
      const dir=path.join(this.partsDirectory,d.id);await fs.mkdir(dir,{recursive:true});
      d.kind='youtube';d.resumable=true;d.connections=1;
      const result=await downloadYoutube({url:d.url,formatKey:d.youtubeFormat,directory:dir,signal,speedLimitKbps:this.settings.speedLimitKbps?Math.max(1,Math.floor(this.settings.speedLimitKbps/Math.max(1,this.jobs.size))):0,onMetadata:choice=>{d.filename=safeFilename(choice.title+'.'+choice.outputFormat);d.duration=choice.duration;this.changed();},onProgress:p=>{Object.assign(d,p);d.segments=[{start:0,end:p.total?p.total-1:null,downloaded:p.downloaded}];this.changed();}});
      d.filename=safeFilename(result.choice.title+'.'+result.choice.outputFormat);
      d.duration=result.choice.duration;d.category=result.choice.outputFormat==='mp3'?'Audio':'Video';
      d.total=d.downloaded=result.size;d.estimated=false;
      d.segments=[{start:0,end:result.size-1,downloaded:result.size,done:true}];
      await this.assemble(d,dir,signal,[result.output],true);return;
    }
    let headers = cleanHeaders(d.headers);
    if (/\.m3u8(?:[?#]|$)/i.test(d.url)) { await this.runHls(d, headers, signal); return; }
    if(d.audioUrl){await this.runPairedTracks(d,headers,signal);return;}
    // Gofile storage links redirect to an HTML landing page until a
    // guest session has authorized the content (core/gofile.mjs).
    // The authorized cookie lives only in this local headers object:
    // d.headers is untouched, so nothing secret is persisted and a
    // resume re-authorizes from scratch.
    const isGofile = Boolean(gofileContentId(d.url, this.gofile.extraHosts));
    if (isGofile) headers = await this.gofile.authorize(d.url, headers, signal);
    // Google Drive share/view links are HTML pages; resolve them to
    // the direct usercontent download (confirm form included) and
    // use that address for this run's segment requests. d.url keeps
    // the original Drive link so a resume re-derives a fresh
    // confirmed URL instead of trusting an expiring uuid.
    const isDrive = Boolean(driveFileId(d.url, this.driveOptions.extraHosts || []));
    let effectiveUrl = d.url;
    let info;
    if (isDrive) {
      const resolved = await resolveDriveDownload(d.url, headers, signal,
        { allowPrivateHosts: this.allowPrivateHosts, ...this.driveOptions });
      effectiveUrl = resolved.url;
      info = resolved.info;
    } else {
      try {
        info = await probe(d.url, headers, signal, { allowPrivateHosts: this.allowPrivateHosts });
      } catch (error) {
        if (!isGofile || signal.aborted || !/HTTP (?:401|403)\b/.test(error.message)) throw error;
        headers = await this.gofile.authorize(d.url, cleanHeaders(d.headers), signal, { force: true });
        info = await probe(d.url, headers, signal, { allowPrivateHosts: this.allowPrivateHosts });
      }
      if (isSignInUrl(info.url)) throw signInError();
      // Judge the HTML guard by the name the file will actually
      // get (Content-Disposition), so a genuine page.html download
      // whose link had no extension still works.
      const expectedName = d.explicitFilename ? d.filename
        : suggestedName(info.url, info.headers['content-disposition']);
      if (htmlLanding(info.headers['content-type'], expectedName)) {
        if (!isGofile) throw htmlLandingError(expectedName);
        // The session was not honoured (expired token, rotated secret):
        // establish a fresh one and probe exactly once more.
        headers = await this.gofile.authorize(d.url, cleanHeaders(d.headers), signal, { force: true });
        info = await probe(d.url, headers, signal, { allowPrivateHosts: this.allowPrivateHosts });
        if (htmlLanding(info.headers['content-type'], expectedName)) throw htmlLandingError(expectedName);
      }
    }
    const mime = String(info.headers['content-type'] || '');
    if (/mpegurl/i.test(mime)) { await this.runHls(d, headers, signal); return; }
    if (/dash\+xml/i.test(mime)) throw new Error('DASH streams need a muxing engine, which is not included yet.');
    // M6: refuse absurd sizes before any byte is written, and refuse a
    // file that cannot fit on the destination disk.
    if (info.total !== null && info.total > MAX_DOWNLOAD_BYTES) throw new Error(`Server claims a file of ${info.total} bytes, which exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`);
    if (info.total !== null) await this.assertFreeSpace(d.directory, info.total);
    // C7: remember a server hash (Content-MD5 / x-goog-hash) for the final
    // integrity check in assemble().
    d.expectedHash = parseContentHash(info.headers);
    if (!d.explicitFilename) { d.filename = suggestedName(info.url, info.headers['content-disposition']); if (!d.explicitCategory) d.category = categoryFor(d.filename); }
    const dir = path.join(this.partsDirectory, d.id);
    await fs.mkdir(dir, { recursive: true });
    // Resume only when both resource identity and range support can be established.
    if (!info.ranges || !info.validator || d.validator !== info.validator || d.total !== info.total) {
      if (d.segments.some(s => s.downloaded > 0)) d.notice = `${!info.ranges ? 'The server does not support resuming'
        : !info.validator ? 'The server does not identify the file version' : 'The file changed on the server'}; restarted from the beginning.`;
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      d.segments = [];
    }
    d.total = info.total; d.validator = info.validator;
    d.resumable = Boolean(info.ranges && info.validator);
    const origin = new URL(info.url).origin;
    // M7: an expired one-connection limit is forgotten before it is read.
    const savedLimit = this.originConnectionLimits.get(origin);
    if (savedLimit && savedLimit.expiresAt <= Date.now()) this.originConnectionLimits.delete(origin);
    const liveLimit = this.originConnectionLimits.get(origin);
    const connectionLimit = Math.min(this.settings.connections, liveLimit ? liveLimit.limit : this.settings.connections);
    const count = info.ranges && info.total > 1024 * 1024 ? Math.min(connectionLimit, Math.ceil(info.total / (512 * 1024))) : 1;
    if (!d.segments.length) {
      d.segments = Array.from({ length: count }, (_, i) => ({ start: info.total === null ? 0 : Math.floor(info.total * i / count),
        end: info.total === null ? null : Math.floor(info.total * (i + 1) / count) - 1, downloaded: 0 }));
    }
    for (let i = 0; i < d.segments.length; i++) {
      let size = 0;
      try { size = (await fs.stat(path.join(dir, `${i}.part`))).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const s = d.segments[i];
      if (s.end !== null && size > s.end - s.start + 1) throw new Error('Partial file is larger than its segment. Remove and re-add this download.');
      s.downloaded = size;
    }
    d.downloaded = d.segments.reduce((n, s) => n + s.downloaded, 0);
    d.connections = d.segments.length; d.status = 'downloading'; await this.persist(); this.changed();
    let lastBytes = d.downloaded, lastAt = Date.now();
    const progress = setInterval(() => {
      const now = Date.now(); d.speed = (d.downloaded - lastBytes) * 1000 / (now - lastAt);
      lastBytes = d.downloaded; lastAt = now; this.changed();
    }, this.tickMs);
    const workerControllers = d.segments.map(() => new AbortController());
    const successfulRanges = new Set();
    const capacityFailedSegments = new Set();
    const nonzeroRangeRejections = new Set();
    let fallbackResponse = null, fallbackIndex = -1, retryWithoutRange = false;
    try {
      const outcomes = await Promise.allSettled(d.segments.map(async (segment, i) => {
        const expected = segment.end === null ? null : segment.end - segment.start + 1;
        const alreadyComplete = expected !== null && segment.downloaded === expected;
        try {
          const result = await this.transfer(d, info, segment, path.join(dir, `${i}.part`), headers,
            AbortSignal.any([signal, workerControllers[i].signal]), effectiveUrl, true);
          if (result?.fallbackResponse) {
            if (fallbackResponse) result.fallbackResponse.destroy();
            else {
              fallbackResponse = result.fallbackResponse;
              fallbackIndex = i;
              workerControllers.forEach((controller, index) => { if (index !== i) controller.abort(); });
            }
          } else if (result?.retryWithoutRange) {
            if (segment.start === 0) {
              retryWithoutRange = true;
              workerControllers.forEach((controller, index) => { if (index !== i) controller.abort(); });
            } else nonzeroRangeRejections.add(i);
          } else if (!alreadyComplete) successfulRanges.add(i);
        } catch (error) {
          // A mixed round of valid ranges and capacity-style rejections can be
          // retried safely after the other workers finish. Do not turn those
          // rejections into sibling AbortErrors before the coordinator sees them.
          if (d.segments.length > 1 && connectionLimitFailure(error)) { capacityFailedSegments.add(i); throw error; }
          // Do not abort the worker whose full 200 response is being consumed.
          if (fallbackIndex >= 0) {
            workerControllers.forEach((controller, index) => {
              if (index !== i && index !== fallbackIndex) controller.abort();
            });
          } else {
            // Keep the first request alive in case it returns a full 200 fallback.
            const preserveFirst = i > 0 && !retryWithoutRange;
            workerControllers.forEach((controller, index) => {
              if (index !== i && !(preserveFirst && index === 0)) controller.abort();
            });
          }
          throw error;
        }
      }));
      if (fallbackResponse) {
        await this.downloadUnranged(d, dir, headers, signal, fallbackResponse, effectiveUrl);
      } else {
        const transferFailures = outcomes.filter(r => r.status === 'rejected');
        const capacityFailuresOnly = transferFailures.every(r => connectionLimitFailure(r.reason));
        const zeroSegment = d.segments.findIndex(segment => segment.start === 0);
        const validRangeSucceeded = successfulRanges.size > 0;
        const zeroRangeSucceeded = successfulRanges.has(zeroSegment);
        const hasAdaptiveFailure = transferFailures.length > 0 || nonzeroRangeRejections.size > 0;
        // M7: restart as one connection when the server signalled capacity
        // trouble -- whether some ranges succeeded or every segment was
        // refused. Waiting out the requested delay first keeps the
        // download cancellable while the server recovers, instead of
        // failing instantly on a transient limit.
        const allSegmentsFailedCapacity = transferFailures.length > 0 &&
          transferFailures.length === d.segments.length && capacityFailuresOnly;
        const restartSingleRange = hasAdaptiveFailure && capacityFailuresOnly &&
          (nonzeroRangeRejections.size > 0 ? zeroRangeSucceeded : (validRangeSucceeded || allSegmentsFailedCapacity));
        if (retryWithoutRange) {
          await this.downloadUnranged(d, dir, headers, signal, null, effectiveUrl);
        } else if (restartSingleRange && capacityFailedSegments.size === 1 && transferFailures.length === 1) {
          // M7: a single segment hit the capacity limit while the rest
          // succeeded -- retry just that segment after the requested delay
          // instead of restarting the whole file as one range. When the
          // server sent no Retry-After, a short default pause lets its
          // connection slots clear before the retry.
          const requestedDelay = capacityDelay(transferFailures);
          if (requestedDelay) await delay(requestedDelay, undefined, { signal });
          signal.throwIfAborted();
          const i = [...capacityFailedSegments][0];
          try {
            const result = await this.transfer(d, info, d.segments[i], path.join(dir, `${i}.part`), headers, signal, effectiveUrl, true);
            if (result?.fallbackResponse || result?.retryWithoutRange) {
              await this.downloadUnranged(d, dir, headers, signal, result.fallbackResponse ?? null, effectiveUrl);
            }
          } catch (error) {
            // The lone retry hit the capacity limit again: fall back to
            // the one-connection restart instead of failing a download
            // that a single range can finish.
            if (!connectionLimitFailure(error)) throw error;
            const retryDelay = Number.isFinite(error.retryDelay) ? error.retryDelay : 500;
            if (retryDelay) await delay(retryDelay, undefined, { signal });
            signal.throwIfAborted();
            await this.downloadSingleRanged(d, info, dir, headers, signal, effectiveUrl);
            this.originConnectionLimits.set(origin, { limit: 1, expiresAt: Date.now() + Math.max(retryDelay, CONNECTION_LIMIT_TTL_MS) });
          }
        } else if (restartSingleRange) {
          const requestedDelay = capacityDelay(transferFailures);
          if (requestedDelay) await delay(requestedDelay, undefined, { signal });
          signal.throwIfAborted();
          await this.downloadSingleRanged(d, info, dir, headers, signal, effectiveUrl);
          // M7: the one-connection limit is time-boxed, not permanent.
          this.originConnectionLimits.set(origin, { limit: 1, expiresAt: Date.now() + Math.max(requestedDelay, CONNECTION_LIMIT_TTL_MS) });
        } else if (nonzeroRangeRejections.size > 0) {
          await this.downloadUnranged(d, dir, headers, signal, null, effectiveUrl);
        } else {
          const transferFailure = transferFailures.find(r => r.reason.name !== 'AbortError') || transferFailures[0];
          if (transferFailure) throw transferFailure.reason;
        }
      }
    } finally { clearInterval(progress); }
    await this.assemble(d, dir, signal);
    // M7: a completed download proves the origin can take full
    // concurrency again -- lift the one-connection limit on success.
    this.originConnectionLimits.delete(origin);
  }
  // M2/M6: fail before writing when the destination disk cannot hold the
  // download. statfs may be unavailable on some platforms; then the
  // assemble() size check is the remaining guard.
  async assertFreeSpace(directory, neededBytes) {
    if (typeof fs.statfs !== 'function') return; // platform without statfs
    try {
      await fs.mkdir(directory, { recursive: true });
      const stats = await fs.statfs(directory);
      const free = BigInt(stats.bavail) * BigInt(stats.bsize);
      if (free < BigInt(neededBytes)) {
        throw new Error(`Not enough free disk space in ${directory}: need ${neededBytes} bytes, only ${free} bytes available.`);
      }
    } catch (error) {
      if (error.code === 'ENOSYS' || error.code === 'ENOENT') return;
      throw error;
    }
  }
  async downloadSingleRanged(d, info, dir, headers, signal, url = d.url) {
    signal.throwIfAborted();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const segment = { start: 0, end: info.total - 1, downloaded: 0 };
    d.segments = [segment];
    d.downloaded = 0;
    d.connections = 1;
    await this.persist();
    this.changed();
    const result = await this.transfer(d, info, segment, path.join(dir, '0.part'), headers, signal, url, true);
    if (result?.fallbackResponse || result?.retryWithoutRange) {
      await this.downloadUnranged(d, dir, headers, signal, result.fallbackResponse, url);
    }
  }
  async downloadUnranged(d, dir, headers, signal, response, url) {
    if (!response) response = await request(url, { headers, signal, allowPrivateHosts: this.allowPrivateHosts, socketTimeoutMs: this.socketTimeoutFor(1) });
    if (response.statusCode !== 200) {
      const status = response.statusCode;
      response.destroy();
      throw failure(`Server returned HTTP ${status} when retrying without byte ranges.`);
    }
    // A range request answered with a full HTML page is a landing
    // page (session lost mid-download), not the file: never save it
    // under the file's name. Retrying re-authorizes from scratch.
    if (isSignInUrl(response.finalUrl)) {
      response.destroy();
      throw signInError();
    }
    if (htmlLanding(response.headers['content-type'], d.filename)) {
      response.destroy();
      throw htmlLandingError(d.filename);
    }
    const encoding = response.headers['content-encoding'];
    if (encoding && encoding !== 'identity') {
      response.destroy();
      throw failure('Server ignored identity encoding; refusing to save a potentially corrupt file.');
    }
    const rawLength = response.headers['content-length'];
    const parsedLength = rawLength !== undefined && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    const expected = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;
    // M6: refuse an absurd advertised size before writing anything.
    if (expected !== null && expected > MAX_DOWNLOAD_BYTES) {
      response.destroy();
      throw failure(`Server claims a file of ${expected} bytes, which exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`);
    }
    if (expected !== null && d.directory) {
      try { await this.assertFreeSpace(d.directory, expected); }
      catch (error) { response.destroy(); throw error; }
    }
    // C7: a hash on the fallback response is checked in assemble().
    d.expectedHash = parseContentHash(response.headers) || d.expectedHash;

    const file = path.join(dir, '0.part');
    const segment = { start: 0, end: expected !== null && expected > 0 ? expected - 1 : null, downloaded: 0 };
    let received = 0, out;
    try {
      // Keep response cleanup active even if directory reset/open fails (for example EPERM).
      // A full response replaces every partial range; never concatenate stale segments.
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      d.segments = [segment];
      d.connections = 1;
      d.total = expected;
      d.downloaded = 0;
      d.validator = null;
      d.resumable = false;
      d.status = 'downloading';
      out = await fs.open(file, 'w');
      await this.persist();
      this.changed();
      for await (const chunk of this.watched(response, signal)) {
        signal.throwIfAborted();
        if (expected !== null && received + chunk.length > expected) throw failure('Server sent more bytes than advertised.');
        if (received + chunk.length > MAX_DOWNLOAD_BYTES) throw failure(`Download exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`);
        await this.throttle(chunk.length, signal);
        // H3: out.write() appends; writeFile() would replace the file
        // on every chunk and keep only the last one.
        await out.write(chunk);
        received += chunk.length;
        segment.downloaded = received;
        d.downloaded = received;
      }
      if (expected !== null && received !== expected) throw failure('Connection ended before the full file finished.');
      await out.sync();
    } finally {
      try { if (out) await out.close(); } finally { response.destroy(); }
    }
    d.total = received;
    segment.end = received > 0 ? received - 1 : null;
    await this.persist();
    this.changed();
  }
  async assemble(d, dir, signal, files = d.segments.map((_,i) => path.join(dir, `${i}.part`)), converted = false) {
    signal.throwIfAborted();
    d.status = 'assembling'; d.speed = 0; this.changed();
    if(d.outputFormat&&!converted){
      const {convertMedia}=await import('./mux.mjs');
      const output=await convertMedia(dir,files,d.outputFormat,signal);
      d.filename=safeFilename(d.filename.replace(/\.[^.]+$/,'')+'.'+d.outputFormat);
      if(!d.explicitCategory)d.category=d.outputFormat==='mp3'?'Audio':'Video';
      // The converted file legitimately differs in size from the source:
      // the source total/hash no longer apply to it.
      d.total=null; d.expectedHash=null;
      return this.assemble(d,dir,signal,[output],true);
    }
    // C7: the parts must add up to the advertised total before anything
    // is published. A wrong byte count with the right shape used to be
    // called complete.
    let partsBytes = 0;
    for (const file of files) {
      const stat = await fs.stat(file);
      partsBytes += stat.size;
    }
    if (d.total !== null && d.total !== undefined && partsBytes !== d.total) {
      throw new Error(`Downloaded parts total ${partsBytes} bytes but the server advertised ${d.total} bytes. The download is incomplete or corrupt.`);
    }
    // M2: the destination disk must hold the assembled file.
    await this.assertFreeSpace(d.directory, partsBytes);
    await fs.mkdir(d.directory, { recursive: true });
    // Assemble into a short-suffixed temporary file in the same directory,
    // fsync it, then claim the final name by renaming. The final name is
    // never created empty first, so a crash mid-assemble leaves no
    // 0-byte file under the real name; a name collision retries with the
    // next " (n)" suffix instead of overwriting a user file.
    const tempDestination = path.join(d.directory, `.st-${d.id.slice(0, 8)}.tmp`);
    await fs.rm(tempDestination, { force: true });
    let complete = false, out;
    try {
      out = await fs.open(tempDestination, 'wx');
      let written = 0;
      for (const file of files) {
        const input = await fs.open(file, 'r');
        try {
          for await (const chunk of input.createReadStream()) { signal.throwIfAborted(); await out.write(chunk); written += chunk.length; }
        } finally { await input.close(); }
      }
      if (written !== partsBytes) throw new Error(`Assembled ${written} bytes but the parts contain ${partsBytes} bytes.`);
      await out.sync();
      await out.close(); out = null;
      // C7: when the server published a hash, the assembled bytes must
      // match it before the file is given its final name.
      if (d.expectedHash) await verifyFileHash(tempDestination, d.expectedHash);
      let destination = null;
      for (let n = 0; n < 10000 && !destination; n++) {
        const ext = path.extname(d.filename), base = path.basename(d.filename, ext);
        const candidate = path.join(d.directory, n ? `${base} (${n})${ext}` : d.filename);
        try { await fs.link(tempDestination, candidate); destination = candidate; }
        catch (e) {
          if (e.code === 'EEXIST') continue;
          // Filesystems without hard links: fall back to rename when free.
          try { await fs.stat(candidate); continue; } catch { await fs.rename(tempDestination, candidate); destination = candidate; }
        }
      }
      if (!destination) throw new Error('Could not choose a free output filename.');
      await fs.unlink(tempDestination).catch(() => {});
      d.path = destination;
      complete = true;
      // The measured size is the honest total (HLS never had one).
      d.total = written; d.downloaded = written;
    } finally {
      if (out) await out.close().catch(() => {});
      if (!complete) await fs.unlink(tempDestination).catch(() => {});
    }
    const destination = d.path; d.filename = path.basename(destination); d.status = 'complete';
    d.completedAt = new Date().toISOString();
    await this.persist();
    try { await fs.rm(dir, { recursive: true, force: true }); }
    catch (error) { d.cleanupError = `Downloaded file is complete; temporary segments could not be removed: ${error.message}`; }
    this.emit('complete', { ...d });
  }
  async runHls(d, headers, signal) {
    const plan = await resolveHls(d.url, headers, signal, 0, d.url, { allowPrivateHosts: this.allowPrivateHosts });
    if (d.audioUrl) plan.audio = await resolveHls(d.audioUrl, scopedHeaders(headers, d.url, d.audioUrl), signal, 0, d.audioUrl, { allowPrivateHosts: this.allowPrivateHosts });
    const videoCount = plan.urls.length;
    if (plan.audio) { plan.urls.push(...plan.audio.urls); plan.identity += ':' + plan.audio.identity; plan.extension = '.mp4'; }
    const dir = path.join(this.partsDirectory, d.id);
    if (d.playlistIdentity !== plan.identity) {
      await fs.rm(dir, { recursive: true, force: true }); d.segments = [];
    }
    await fs.mkdir(dir, { recursive: true });
    d.playlistIdentity = plan.identity; d.duration = plan.duration; d.resumable = true; d.kind = 'hls';
    if (!d.explicitFilename && !d.hlsFilenameResolved) { d.filename = safeFilename(d.filename.replace(/\.(m3u8|mpd)$/i, '') + plan.extension); d.hlsFilenameResolved = true; }
    if (!d.explicitCategory) d.category = 'Video';
    d.total = null; d.downloaded = 0;
    // C6: a .part file is "done" only when its size matches the expected
    // content-length recorded for that segment. A truncated segment left
    // by an interrupted run is re-downloaded, never trusted. Segments
    // without a recorded expectation (from before this fix) are also
    // re-downloaded rather than assumed complete.
    const previous = new Map((d.segments || []).map(s => [s.url, s]));
    d.segments = await Promise.all(plan.urls.map(async (url, i) => {
      let size = 0;
      try { size = (await fs.stat(path.join(dir, `${i}.part`))).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const expected = previous.get(url)?.expected ?? null;
      const done = expected !== null && size === expected;
      d.downloaded += done ? size : 0;
      return { url, start: 0, end: null, downloaded: done ? size : 0, done, expected };
    }));
    d.connections = Math.min(this.settings.connections, d.segments.length);
    d.status = 'downloading'; await this.persist(); this.changed();
    let index = 0, lastBytes = d.downloaded, lastTime = Date.now();
    const progress = setInterval(() => { const now = Date.now(); d.speed = (d.downloaded - lastBytes) * 1000 / Math.max(1, now - lastTime); lastBytes = d.downloaded; lastTime = now; this.changed(); }, this.tickMs);
    const siblings = new AbortController(), groupSignal = AbortSignal.any([signal, siblings.signal]);
    const worker = async () => {
      while (index < d.segments.length) {
        groupSignal.throwIfAborted();
        const i = index++, segment = d.segments[i];
        if (segment.done) continue;
        const temp = path.join(dir, `${i}.receiving`);
        for (let attempt = 0; attempt < 4; attempt++) {
          d.downloaded -= segment.downloaded; segment.downloaded = 0;
          const out = await fs.open(temp, 'w'); let response;
          try {
            response = await request(segment.url, { headers: scopedHeaders(headers, plan.source, segment.url), signal: groupSignal, allowPrivateHosts: this.allowPrivateHosts, socketTimeoutMs: this.socketTimeoutFor(d.connections) });
            if (response.statusCode !== 200) throw new Error(`HLS segment returned HTTP ${response.statusCode}.`);
            const segEncoding = response.headers['content-encoding'];
            if (segEncoding && segEncoding !== 'identity') throw Object.assign(new Error('Server sent a compressed HLS segment; refusing to save it as video.'), { retryable: false });
            const expected = Number(response.headers['content-length']);
            // C6: record the expected size as soon as the server states
            // it, so a later resume can tell a complete segment from a
            // truncated one. Persisted with the segment (see persist()).
            if (Number.isSafeInteger(expected) && expected >= 0) segment.expected = expected;
            for await (const chunk of this.watched(response, groupSignal)) { groupSignal.throwIfAborted(); if (d.downloaded + chunk.length > MAX_DOWNLOAD_BYTES) throw Object.assign(new Error(`Download exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`), { retryable: false }); await this.throttle(chunk.length, groupSignal); await out.write(chunk); segment.downloaded += chunk.length; d.downloaded += chunk.length; }
            if (Number.isFinite(expected) && expected !== segment.downloaded) throw new Error('Incomplete HLS segment.');
            await out.sync(); await out.close();
            await fs.rename(temp, path.join(dir, `${i}.part`)); segment.done = true;
            await this.persist(); break;
          } catch (error) {
            await out.close();
            // A stall is not transient: retrying would just wait out
            // another full inactivity budget on a dead stream.
            if (groupSignal.aborted) throw groupSignal.reason ?? error;
            if (attempt === 3 || error.retryable === false) throw error;
            await delay(250 * 2 ** attempt, undefined, { signal: groupSignal });
          } finally { response?.destroy(); }
        }
      }
    };
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: d.connections }, () => worker().catch(error => { siblings.abort(); throw error; })));
      const error = outcomes.find(o => o.status === 'rejected' && o.reason.name !== 'AbortError') || outcomes.find(o => o.status === 'rejected');
      if (error) throw error.reason;
    } finally { clearInterval(progress); }
    // C6: never disguise the downloaded byte count as the total size.
    // d.total stays null for HLS; assemble() measures the real file and
    // records it as the total once the bytes are actually on disk.
    if (plan.audio) {
      d.status = 'assembling'; d.speed = 0; this.changed();
      const { muxTracks } = await import('./mux.mjs');
      const combined = await muxTracks(dir, videoCount, plan.urls.length, signal);
      d.filename = safeFilename(d.filename.replace(/\.[^.]+$/, '') + '.mp4');
      await this.assemble(d, dir, signal, [combined], d.outputFormat === 'mp4');
    } else await this.assemble(d, dir, signal);
  }
  async runPairedTracks(d,headers,signal) {
    const urls=[d.url,d.audioUrl];
    const trackHeaders=urls.map(url=>scopedHeaders(headers,d.url,url));
    const infos=await Promise.all(urls.map((url,i)=>probe(url,trackHeaders[i],signal,{ allowPrivateHosts: this.allowPrivateHosts })));
    const dir=path.join(this.partsDirectory,d.id);await fs.mkdir(dir,{recursive:true});
    // Direct adaptive tracks are separate files; concatenating them corrupts MP4.
    d.kind='paired';d.downloaded=0;d.total=infos.every(i=>i.total!==null)?infos.reduce((n,i)=>n+i.total,0):null;
    // M6: refuse an absurd combined size before writing.
    if (d.total !== null && d.total > MAX_DOWNLOAD_BYTES) throw new Error(`Paired tracks claim ${d.total} bytes, which exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`);
    if (d.total !== null) await this.assertFreeSpace(d.directory, d.total);
    // M3: resume the tracks instead of wiping them. A part file is kept
    // only when the server still supports ranges, still identifies the
    // same file version, and the bytes on disk fit inside the track.
    const previousValidators = Array.isArray(d.pairedValidators) ? d.pairedValidators : null;
    d.pairedValidators = infos.map(i => i.validator || null);
    const rangesOk = infos.every(i => i.ranges && i.validator);
    const validatorsMatch = !previousValidators || previousValidators.every((v, i) => v === infos[i].validator);
    d.resumable = Boolean(rangesOk && validatorsMatch);
    d.segments = await Promise.all(infos.map(async (info, i) => {
      const file = path.join(dir, i + '.part');
      const expected = info.total === null ? null : info.total;
      let kept = 0;
      if (d.resumable && expected !== null) {
        try {
          const size = (await fs.stat(file)).size;
          if (size > 0 && size <= expected) kept = size;
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      if (!kept) await fs.writeFile(file, Buffer.alloc(0));
      d.downloaded += kept;
      return { start: 0, end: info.total === null ? null : info.total - 1, downloaded: kept };
    }));
    d.status='downloading';d.connections=2;await this.persist();this.changed();
    let last=0,at=Date.now();const timer=setInterval(()=>{const now=Date.now();d.speed=(d.downloaded-last)*1000/Math.max(1,now-at);last=d.downloaded;at=now;this.changed();},this.tickMs);
    const siblings=new AbortController(),group=AbortSignal.any([signal,siblings.signal]);
    try {
      const outcomes=await Promise.allSettled(urls.map(async(url,i)=>{try{
        const file=path.join(dir,i+'.part');
        // M3: the part file is NOT truncated here -- runPairedTracks
        // above already kept resumable bytes (or emptied the file when
        // resuming was impossible). transfer() continues from
        // segment.downloaded when the server supports ranges.
        await this.transfer(d,infos[i],d.segments[i],file,trackHeaders[i],group,url);
      }catch(error){siblings.abort();throw error;}}));
      const failed=outcomes.find(o=>o.status==='rejected'&&o.reason.name!=='AbortError')||outcomes.find(o=>o.status==='rejected');if(failed)throw failed.reason;
    } finally {clearInterval(timer);}
    signal.throwIfAborted();d.status='assembling';d.speed=0;this.changed();
    const {muxTracks}=await import('./mux.mjs');const combined=await muxTracks(dir,1,2,signal);
    d.total=d.downloaded=(await fs.stat(combined)).size;
    await this.assemble(d,dir,signal,[combined],true);
  }
  async runSabr(d,headers,signal) {
    const dir=path.join(this.partsDirectory,d.id);
    // M4: never wipe the parts directory at the start. A retry must keep
    // whatever already downloaded; only tracks that are still incomplete
    // are fetched again (see the pass loop below).
    await fs.mkdir(dir,{recursive:true});
    d.kind='sabr';d.resumable=false;d.downloaded=0;
    const selected=normalizeSabrSession(d.sabr), hasVideo=selected.videoItag!==undefined;
    const picked=selected.formats.filter(f=>f.itag===selected.audioItag||f.itag===selected.videoItag);
    d.total=picked.every(f=>Number(f.contentLength)>0)?picked.reduce((sum,f)=>sum+Number(f.contentLength),0):null;
    // M6: refuse an absurd advertised total before downloading.
    if (d.total !== null && d.total > MAX_DOWNLOAD_BYTES) throw new Error(`SABR tracks claim ${d.total} bytes, which exceeds the ${MAX_DOWNLOAD_BYTES}-byte download limit.`);
    d.segments=picked.map(f=>({start:0,end:Number(f.contentLength)>0?Number(f.contentLength)-1:null,downloaded:0}));
    d.connections=picked.length;d.status='downloading';await this.persist();this.changed();
    // A track whose part file already holds exactly its advertised size
    // is complete and is not fetched again.
    const trackComplete = async (file, expected) => {
      if (!Number.isSafeInteger(expected) || expected <= 0) return false;
      try { return (await fs.stat(file)).size === expected; } catch { return false; }
    };
    const videoPath=path.join(dir,'0.part'), audioPath=path.join(dir,hasVideo?'1.part':'0.part');
    const videoLength=hasVideo?Number(picked.find(f=>f.itag===selected.videoItag)?.contentLength):0;
    const audioLength=Number(picked.find(f=>f.itag===selected.audioItag)?.contentLength);
    let networkDownloaded=0,last=0,at=Date.now();const timer=setInterval(()=>{const now=Date.now();d.speed=(networkDownloaded-last)*1000/Math.max(1,now-at);last=networkDownloaded;at=now;this.changed();},this.tickMs);
    let result;
    try{
      // M4: retry the still-missing tracks (up to 3 passes) with
      // backoff. A pass that finishes one track leaves it on disk, so
      // the next pass only fetches the other one: audio-only when the
      // video is already complete, and a full pass with the finished
      // audio written to a throwaway file when only the video is missing
      // (the SABR protocol has no video-only mode).
      let lastError = null;
      for (let pass = 0; pass < 3; pass++) {
        signal.throwIfAborted();
        const videoDone = !hasVideo || await trackComplete(videoPath, videoLength);
        const audioDone = await trackComplete(audioPath, audioLength);
        for (let i = 0; i < d.segments.length; i++) {
          const file = hasVideo ? (picked[i].itag === selected.videoItag ? videoPath : audioPath) : audioPath;
          const expected = Number(picked[i].contentLength);
          // A partial track is re-downloaded from the start on the next
          // pass (the SABR stream always starts at byte 0), so only a
          // fully complete track keeps its byte count.
          d.segments[i].downloaded = (await trackComplete(file, expected)) ? expected : 0;
        }
        d.downloaded = d.segments.reduce((n, s) => n + s.downloaded, 0);
        if (videoDone && audioDone) break;
        const audioOnly = videoDone && !audioDone;
        const discardAudioPath = path.join(dir, 'audio.discard');
        // A partial pass reports only its own tracks' total; only a pass
        // covering every track may refresh d.total.
        const fullPass = !audioOnly && !(audioDone && hasVideo);
        try {
          result = await downloadSabr({ session: audioOnly ? { ...selected, videoItag: undefined } : selected,
            headers, videoPath, audioPath: audioOnly ? audioPath : (audioDone && hasVideo ? discardAudioPath : audioPath),
            signal, throttle: bytes => this.throttle(bytes, signal),
            onProgress: progress => {
              if (fullPass && progress.total !== null) d.total = progress.total;
              networkDownloaded = progress.networkDownloaded;
              for (let i = 0; i < d.segments.length; i++) {
                const itag = picked[i].itag;
                const done = hasVideo ? (itag === selected.videoItag ? videoDone : audioDone) : audioDone;
                d.segments[i].downloaded = done ? Number(picked[i].contentLength) : (progress.tracks[itag] || 0);
              }
              d.downloaded = d.segments.reduce((n, s) => n + s.downloaded, 0);
            } });
          lastError = null;
        } catch (error) {
          lastError = error;
          await fs.rm(discardAudioPath, { force: true }).catch(() => {});
          if (signal.aborted || error.retryable === false || pass === 2) throw error;
          await delay(1000 * 2 ** pass, undefined, { signal });
          continue;
        }
        await fs.rm(discardAudioPath, { force: true }).catch(() => {});
        if (lastError) throw lastError;
        // A pass that "succeeded" with short tracks must not mux a
        // truncated file: verify completeness, retry the missing track.
        const videoNowDone = !hasVideo || await trackComplete(videoPath, videoLength);
        const audioNowDone = await trackComplete(audioPath, audioLength);
        const sizeKnown = (!hasVideo || videoLength > 0) && audioLength > 0;
        if (sizeKnown && !(videoNowDone && audioNowDone)) {
          if (pass === 2) throw new Error('YouTube sent incomplete tracks; the download could not be completed. Re-add it from the browser to try again.');
          await delay(1000 * 2 ** pass, undefined, { signal });
          continue;
        }
        break;
      }
      if (lastError) throw lastError;
      // Both tracks may already have been complete before any pass ran.
      if (!result) result = {};
    }finally{clearInterval(timer);}
    signal.throwIfAborted();d.status='assembling';d.speed=0;d.duration=result.duration||undefined;this.changed();
    let output;
    if(hasVideo){const {muxTracks}=await import('./mux.mjs');output=await muxTracks(dir,1,2,signal);}
    else{const {convertMedia}=await import('./mux.mjs');output=await convertMedia(dir,[path.join(dir,'0.part')],'mp3',signal);}
    d.total=d.downloaded=(await fs.stat(output)).size;d.segments=[{start:0,end:d.total-1,downloaded:d.total,done:true}];
    await this.assemble(d,dir,signal,[output],true);
  }
  async transfer(d, info, segment, file, headers, signal, url=d.url, allowUnrangedFallback=false) {
    const expected = segment.end === null ? null : segment.end - segment.start + 1;
    if (expected !== null && segment.downloaded === expected) { await fs.appendFile(file, Buffer.alloc(0)); return; }
    // `attempt` counts failures (four tries, as before). A response that
    // ends cleanly after making progress -- a server capping each range
    // response shorter than requested is allowed to do that -- simply
    // continues with a fresh request for the remainder instead of
    // consuming a failure attempt; the continuation cap bounds a server
    // that dribbles a few bytes per request.
    let attempt = 0, continuations = 0;
    const maxContinuations = expected === null ? 0 : Math.ceil(expected / 16384) + 16;
    while (true) {
      signal.throwIfAborted();
      const before = segment.downloaded;
      try {
        let ranged = info.ranges && info.total !== null;
        if (!ranged && segment.downloaded) { d.downloaded -= segment.downloaded; segment.downloaded = 0; await fs.writeFile(file, Buffer.alloc(0)); }
        const start = segment.start + segment.downloaded;
        const h = { ...headers };
        if (ranged) { h.Range = `bytes=${start}-${segment.end}`; if (info.validator) h['If-Range'] = info.validator; }
        const response = await request(url, { headers: h, signal, allowPrivateHosts: this.allowPrivateHosts, socketTimeoutMs: this.socketTimeoutFor(d.segments.length) });
        if (allowUnrangedFallback && ranged && response.statusCode === 200) {
          // If-Range can legitimately turn a range request into a full 200 response.
          // Keep this response body and restart as one non-range transfer. Only the
          // direct-file caller opts in; paired tracks keep their existing failure.
          return { fallbackResponse: response };
        }
        if (allowUnrangedFallback && ranged && response.statusCode === 416) {
          response.destroy();
          return { retryWithoutRange: true };
        }
        if ((ranged && response.statusCode !== 206) || (!ranged && response.statusCode !== 200)) {
          const status = response.statusCode; response.destroy();
          throw failure(`Server returned HTTP ${status}${ranged ? ' instead of a byte range' : ''}.`, transientStatus(status),
            status === 429 || status === 503 ? retryAfter(response.headers['retry-after']) : null, status);
        }
        if (ranged && response.statusCode === 206) {
          // The range must start exactly where requested and stay inside
          // the segment, but it may end early: servers are allowed to
          // cap a range response, and the loop then requests the rest.
          // A "*" total is accepted; the segment end still bounds it.
          const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers['content-range'] || '');
          if (!match || Number(match[1]) !== start || Number(match[2]) < start || Number(match[2]) > segment.end ||
              (match[3] !== '*' && Number(match[3]) !== info.total)) { response.destroy(); throw failure('Server returned an inconsistent byte range.'); }
        }
        if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') { response.destroy(); throw failure('Server ignored identity encoding; refusing to save corrupt ranges.'); }
        if (isSignInUrl(response.finalUrl)) { response.destroy(); throw signInError(); }
        if (htmlLanding(response.headers['content-type'], d.filename)) { response.destroy(); throw htmlLandingError(d.filename); }
        const out = await fs.open(file, 'a');
        try {
          for await (const chunk of this.watched(response, signal)) {
            signal.throwIfAborted();
            if (expected !== null && segment.downloaded + chunk.length > expected) throw new Error('Server sent more bytes than requested.');
            await this.throttle(chunk.length, signal);
            await out.write(chunk); segment.downloaded += chunk.length; d.downloaded += chunk.length;
          }
          await out.sync();
        } finally { await out.close(); response.destroy(); }
        if (expected === null || segment.downloaded === expected) return;
        if (segment.downloaded > before && continuations < maxContinuations) { continuations++; continue; }
        throw new Error('Connection ended before the segment finished.');
      } catch (error) {
        // An abort mid-body surfaces as a plain "aborted" stream error;
        // normalize it so coordinators can tell sibling aborts apart
        // from the real failure that caused them.
        if (signal.aborted) throw signal.reason ?? error;
        // A stalled segment retries from the bytes already on disk
        // instead of failing the whole download; other permanent
        // failures still surface immediately.
        if (error.retryable === false && !error.stalled) throw error;
        // Never shorten the server's requested cooldown. Long waits release
        // the active job instead of consuming a download slot indefinitely.
        if (error.retryDelay > 60000) throw failure('The server requested a longer cooldown. Retry after ' + Math.ceil(error.retryDelay / 1000) + ' seconds. Partial data has been kept.');
        // M7: capacity signals (429/503) are not retried here when the
        // direct-file coordinator is running sibling segments -- they
        // propagate to it, which restarts once as a single connection
        // (or retries just the one failed segment) after the delay. A
        // lone segment (and paired tracks, which have no coordinator
        // restart) keeps its own delayed retry.
        if (allowUnrangedFallback && d.segments.length > 1 && connectionLimitFailure(error)) throw error;
        if (attempt === 3) throw error;
        await delay(error.retryDelay ?? 250 * 2 ** attempt, undefined, { signal });
        attempt++;
      }
    }
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.shutdown();
    return this.closePromise;
  }
  async shutdown() {
    this.closing = true; clearInterval(this.timer);
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(j => j.promise));
    await this.persist();
  }
}
