import { request, probe, validUrl } from './http.mjs';

// Google Drive share links are not file URLs:
//   drive.google.com/file/d/<id>/view   -> an HTML viewer page
//   drive.google.com/open?id=<id>       -> an HTML viewer page
//   docs.google.com/uc?id=<id>          -> redirect to usercontent
//   drive.usercontent.google.com/download?id=<id>&export=download
//       -> for large files an HTML "virus scan warning" page whose
//          form carries confirm=t plus a per-request uuid; only
//          submitting that form serves the file (with byte ranges
//          and the real filename in Content-Disposition).
// A bare confirm=t without the uuid is not enough (verified live
// 2026-12-30), and a private file redirects to the Google sign-in
// page unless the request carries the signed-in browser's cookies
// (captured by the extension from the browser download it caught).
// This module resolves any Drive file URL to the direct download
// URL engine-side, so pasted links and captured browser downloads
// both work. The confirmed URL (with its uuid) is used only for
// the current run: the stored download keeps the original Drive
// URL, so a resume re-derives a fresh confirmed URL instead of
// depending on an expiring token.

const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com']);
const FILE_ID = /^[\w-]{10,128}$/;

export function driveFileId(value, extraHosts = []) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  if (!DRIVE_HOSTS.has(host) && !extraHosts.includes(host)) return null;
  const path = /^\/file\/d\/([\w-]+)(?:\/|$)/.exec(url.pathname);
  if (path) return FILE_ID.test(path[1]) ? path[1] : null;
  if (['/open', '/uc', '/download'].includes(url.pathname)) {
    const id = url.searchParams.get('id');
    if (id && FILE_ID.test(id)) return id;
  }
  return null;
}

// The direct download endpoint for a file id. authuser/resourcekey
// from the original link are preserved (multi-account and
// resource-key-protected shares need them); confirm/uuid are added
// by the interstitial flow below, never guessed.
export function driveDirectUrl(value, { extraHosts = [], directBase = 'https://drive.usercontent.google.com/download' } = {}) {
  const id = driveFileId(value, extraHosts);
  if (!id) return null;
  const original = new URL(value);
  const direct = new URL(directBase);
  direct.searchParams.set('id', id);
  direct.searchParams.set('export', 'download');
  for (const key of ['authuser', 'resourcekey']) {
    const kept = original.searchParams.get(key);
    if (kept) direct.searchParams.set(key, kept);
  }
  return direct.href;
}

const decodeEntities = text => String(text)
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// The virus-scan warning page carries one GET form whose hidden
// inputs (id, export, authuser, confirm, uuid) are the real
// download address. Parse exactly that form; the action must stay
// on a Drive host (or a test host) so a crafted page cannot send
// the engine, with the user's Google cookies, somewhere else.
export function parseDriveConfirmForm(html, pageUrl, extraHosts = []) {
  const form = /<form\b[^>]*\baction="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i.exec(String(html || ''));
  if (!form) return null;
  let action;
  try { action = new URL(decodeEntities(form[1]), pageUrl); } catch { return null; }
  const host = action.hostname.toLowerCase();
  if (!DRIVE_HOSTS.has(host) && !extraHosts.includes(host)) return null;
  const fields = {};
  for (const input of form[2].matchAll(/<input\b[^>]*>/gi)) {
    const tag = input[0];
    if (!/\btype="hidden"/i.test(tag)) continue;
    const name = /\bname="([^"]+)"/i.exec(tag)?.[1];
    const value = /\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? '';
    if (name) fields[name] = decodeEntities(value);
  }
  if (!fields.id || !FILE_ID.test(fields.id) || fields.export !== 'download' || !fields.confirm) return null;
  for (const [name, value] of Object.entries(fields)) action.searchParams.set(name, value);
  return action.href;
}

// What an HTML answer from Drive actually means, so the user gets
// the real reason instead of a saved web page or a bare HTTP error.
export function classifyDriveHtml(html, finalUrl = '') {
  const text = String(html || '');
  if (/accounts\.google\.com/i.test(finalUrl) || /<title>[^<]*sign in/i.test(text) ||
      /request access|you need access|ask for access/i.test(text)) return 'signin';
  if (/quota exceeded|too many users have viewed or downloaded/i.test(text)) return 'quota';
  if (/virus scan warning|download anyway/i.test(text)) return 'confirm';
  if (/not found|doesn'?t exist|no longer available|in the trash/i.test(text)) return 'notfound';
  return null;
}

export const driveHtmlError = kind => new Error(
  kind === 'quota'
    ? 'Google Drive says this file\'s download quota is exceeded (too many downloads recently). Try again later, or download it from the Drive page in the browser.'
    : kind === 'notfound'
      ? 'Google Drive says this file does not exist or is no longer available. Check the link and try again.'
      : 'Google Drive needs a signed-in account with access to this file. Open the Drive link in the browser, sign in, and start the download from there so ST Download Manager can capture it.');

const isHtml = headers => /(?:text\/html|application\/xhtml)/i.test(String(headers?.['content-type'] || ''));

async function readCapped(response, cap, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > cap) { response.destroy(); break; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Probe the direct URL; when Drive answers with the virus-scan
// interstitial, read that page, submit its form exactly once, and
// probe the confirmed URL. Returns { url, info } where url is the
// address segment requests must use for this run.
export async function resolveDriveDownload(value, headers, signal, {
  allowPrivateHosts = false, extraHosts = [], directBase,
} = {}) {
  const direct = driveDirectUrl(value, { extraHosts, directBase });
  if (!direct) return null;
  // A captured browser download may already carry confirm+uuid;
  // honour those first instead of minting a fresh interstitial.
  const original = new URL(value);
  const candidates = [];
  if (original.searchParams.get('confirm')) {
    const kept = new URL(direct);
    for (const key of ['confirm', 'uuid']) {
      const keptValue = original.searchParams.get(key);
      if (keptValue) kept.searchParams.set(key, keptValue);
    }
    candidates.push(kept.href);
  }
  candidates.push(direct);

  let lastHtml = null;
  for (const candidate of candidates) {
    let info;
    try {
      info = await probe(candidate, headers, signal, { allowPrivateHosts });
    } catch (error) {
      if (signal?.aborted) throw error;
      // A private file refuses the probe outright (401/403) when no
      // signed-in cookie came with it.
      if (/HTTP (?:401|403)\b/.test(error.message)) throw driveHtmlError('signin');
      throw error;
    }
    if (!isHtml(info.headers)) return { url: candidate, info };
    lastHtml = { candidate, info };
    // Read the interstitial itself to find the confirm form (or the
    // real reason: quota, sign-in, deleted file).
    const page = await request(validUrl(candidate), {
      headers, signal, allowPrivateHosts, socketTimeoutMs: 30000,
    });
    const html = await readCapped(page, 2 * 1024 * 1024, signal);
    const confirmed = parseDriveConfirmForm(html, page.finalUrl || candidate, extraHosts);
    if (confirmed && confirmed !== candidate) {
      let confirmedInfo;
      try {
        confirmedInfo = await probe(confirmed, headers, signal, { allowPrivateHosts });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (/HTTP (?:401|403)\b/.test(error.message)) throw driveHtmlError('signin');
        throw error;
      }
      if (!isHtml(confirmedInfo.headers)) return { url: confirmed, info: confirmedInfo };
      // Still HTML after confirming: classify that page below.
      const again = await request(validUrl(confirmed), {
        headers, signal, allowPrivateHosts, socketTimeoutMs: 30000,
      });
      const againHtml = await readCapped(again, 2 * 1024 * 1024, signal);
      throw driveHtmlError(classifyDriveHtml(againHtml, again.finalUrl) || 'signin');
    }
    const kind = classifyDriveHtml(html, page.finalUrl);
    if (kind && kind !== 'confirm') throw driveHtmlError(kind);
    // A confirm page whose form we could not parse: fall through to
    // the next candidate, then fail clearly below.
  }
  throw driveHtmlError(lastHtml ? 'signin' : 'signin');
}
