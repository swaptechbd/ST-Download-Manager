/* Downloads require extension UI messages; page player metadata is bounded and sanitized. */
if(typeof importScripts==='function') importScripts('hls.js','youtube-media.js');
const api = globalThis.browser || chrome;
// H14: every native message carries the extension version so the desktop can
// reject a mismatched pairing instead of silently mishandling new fields.
const EXTENSION_VERSION = api.runtime.getManifest?.().version || '0.1.18';
// M22: one friendly desktop-missing message everywhere (popup, context menu,
// in-page menu) instead of the raw "native messaging host not found" error.
const DESKTOP_NOT_FOUND = 'ST Download Manager desktop app was not found. Open ST Download Manager → Browser Integration → Refresh browsers, then reload this extension and the page.';
function friendlyError(message) { return /native messaging host not found/i.test(message || '') ? DESKTOP_NOT_FOUND : message; }
const HOST = 'com.swaptech.stdownloadmanager';
const CACHE_KEY = 'mediaByTab';
const SABR_KEY = 'sabrByTab';
let serial = Promise.resolve();
// H13: chrome.storage.session persists to disk (LevelDB), so a captured SABR
// request body is NOT memory-only. It is bounded (≤256 KB, one per tab),
// expires after 15 minutes, and is cleared on tab close/navigation — see
// sabrCapture() and clearSabrCapture(). The in-memory copy in
// youtubeSabrObserved dies with the service worker.
const SABR_TTL_MS = 15*60*1000;
const now = () => Date.now();
// H12: request headers are sensitive (Cookie/Authorization). They are kept in
// worker memory only, never in storage. A header is retained long-term only
// for a URL already identified as media/downloadable (see isMediaCandidate);
// every other request's headers live at most 30 s in pendingHeaders so a
// browser download created for that URL can still be promoted (see
// promoteHeaders). Retained authorization is dropped after 60 s unused and
// the whole entry after 5 minutes (see pruneHeaderStores).
const HEADER_AUTH_TTL_MS = 60*1000, HEADER_ENTRY_TTL_MS = 5*60*1000, HEADER_PENDING_TTL_MS = 30*1000;
const requestContext = new Map();
const pendingHeaders = new Map();
// Direct click interception happens before any request for the file URL,
// so there is no captured Cookie header for that exact URL. The page's
// own same-origin requests (starting with the page load) already carry
// the login cookie, and webRequest already sees it; keep just that
// cookie per tab+origin, memory only, same 5-minute TTL as
// requestContext, so an authenticated same-site download link still
// works when handed straight to the desktop. (The `cookies` permission
// is deliberately NOT requested: adding a permission disables the
// already-installed extension until the user re-accepts it, which
// would break auto-capture entirely on update — verified in Chromium.)
const originCookies = new Map();
const mediaSeen = new Map();
const MEDIA_URL_PATTERN = /\.(mp4|webm|mov|m4v|mp3|m4a|ogg|wav|m3u8|mpd|m4s|ts|aac|flac)(?:[?#]|$)/i;
function isMediaCandidate(tabId, url) {
  if (MEDIA_URL_PATTERN.test(url)) return true;
  try { const u = new URL(url); if ((u.hostname === 'googlevideo.com' || u.hostname.endsWith('.googlevideo.com')) && u.pathname === '/videoplayback') return true; } catch {}
  return mediaSeen.get(tabId)?.has(url) || false;
}
function noteMediaUrl(tabId, url) {
  let seen = mediaSeen.get(tabId);
  if (!seen) { seen = new Set(); mediaSeen.set(tabId, seen); if (mediaSeen.size > 50) mediaSeen.delete(mediaSeen.keys().next().value); }
  seen.add(url); if (seen.size > 100) seen.delete(seen.keys().next().value);
  promoteHeaders(tabId, url);
}
function storeHeaderEntry(map, tabId, url, entry) {
  let tab = map.get(tabId);
  if (!tab) { tab = new Map(); map.set(tabId, tab); if (map.size > 50) map.delete(map.keys().next().value); }
  tab.set(url, entry); if (tab.size > 100) tab.delete(tab.keys().next().value);
}
function promoteHeaders(tabId, url) {
  const entry = pendingHeaders.get(tabId)?.get(url);
  if (!entry) return;
  if (entry.stripAuthorizationOnPromote && !isMediaCandidate(tabId, url)) {
    const { authorization, ...rest } = entry.headers;
    storeHeaderEntry(requestContext, tabId, url, { ...entry, headers: rest });
  } else storeHeaderEntry(requestContext, tabId, url, entry);
}
function pruneHeaderStores() {
  const t = now();
  for (const [tabId, origins] of originCookies) {
    for (const [origin, entry] of origins) if (t - entry.at > HEADER_ENTRY_TTL_MS) origins.delete(origin);
    if (!origins.size) originCookies.delete(tabId);
  }
  for (const [tabId, tab] of pendingHeaders) {
    for (const [url, entry] of tab) if (t - entry.at > HEADER_PENDING_TTL_MS) tab.delete(url);
    if (!tab.size) pendingHeaders.delete(tabId);
  }
  for (const [tabId, tab] of requestContext) {
    for (const [url, entry] of tab) {
      if (t - entry.at > HEADER_ENTRY_TTL_MS) { tab.delete(url); continue; }
      if (t - entry.at > HEADER_AUTH_TTL_MS) delete entry.headers.authorization;
    }
    if (!tab.size) requestContext.delete(tabId);
  }
}
function clearHeaderStores(tabId) { requestContext.delete(tabId); pendingHeaders.delete(tabId); mediaSeen.delete(tabId); originCookies.delete(tabId); }
if (typeof setInterval === 'function') setInterval(pruneHeaderStores, 60 * 1000);
const youtubePlayers=new Map(), youtubeObserved=new Map(), youtubeSabrObserved=new Map(), youtubeSabrSeed=new Map();
function rememberSabrCapture(tabId,seed){
  const entry={url:seed.url,requestBody:seed.requestBody,capturedAt:now()};
  youtubeSabrObserved.set(tabId,entry);
  if(youtubeSabrObserved.size>50)youtubeSabrObserved.delete(youtubeSabrObserved.keys().next().value);
  updateSession(SABR_KEY,map=>{map[tabId]=entry;}).catch(()=>{});
}
async function sabrCapture(tabId){
  const live=youtubeSabrObserved.get(tabId);
  if(live){
    if(now()-live.capturedAt>SABR_TTL_MS){clearSabrCapture(tabId);return undefined;}
    return live;
  }
  await serial;
  try{
    const data=await api.storage.session.get(SABR_KEY),stored=data[SABR_KEY]?.[tabId];
    if(stored&&typeof stored.url==='string'&&typeof stored.requestBody==='string'){
      if(typeof stored.capturedAt!=='number'||now()-stored.capturedAt>SABR_TTL_MS){
        updateSession(SABR_KEY,map=>{delete map[tabId];}).catch(()=>{});
        return undefined;
      }
      const capture={...stored,tabId};youtubeSabrObserved.set(tabId,capture);return capture;
    }
  }catch{}
}
function clearSabrCapture(tabId){
  youtubeSabrObserved.delete(tabId);
  for(const [id,seed] of youtubeSabrSeed)if(seed.tabId===tabId)youtubeSabrSeed.delete(id);
  updateSession(SABR_KEY,map=>{delete map[tabId];}).catch(()=>{});
}
function bytesBase64(bytes){let binary='';const view=new Uint8Array(bytes);for(let i=0;i<view.length;i+=8192)binary+=String.fromCharCode(...view.subarray(i,i+8192));return btoa(binary);}
api.webRequest.onBeforeRequest?.addListener(details=>{
  const url=globalThis.youtubeMedia?.sabrUrl(details.url), raw=details.requestBody?.raw;
  if(!url||details.tabId<0||!Array.isArray(raw)||!raw.length)return;
  let size=0;for(const part of raw){if(!part.bytes)return;size+=part.bytes.byteLength;}if(!size||size>262144)return;
  const bytes=new Uint8Array(size);let offset=0;for(const part of raw){bytes.set(new Uint8Array(part.bytes),offset);offset+=part.bytes.byteLength;}
  youtubeSabrSeed.set(details.requestId,{tabId:details.tabId,url,requestBody:bytesBase64(bytes)});
  if(youtubeSabrSeed.size>100)youtubeSabrSeed.delete(youtubeSabrSeed.keys().next().value);
},{urls:['https://*.googlevideo.com/videoplayback*','https://googlevideo.com/videoplayback*']},['requestBody']);
function rememberRequest(details) {
  if(details.tabId<0 || !httpUrl(details.url))return;
  pruneHeaderStores();
  const headers={};
  for(const h of details.requestHeaders||[]) {
    const name=h.name.toLowerCase();
    if(['cookie','authorization','user-agent','referer','origin'].includes(name)&&typeof h.value==='string'&&h.value.length<=16384&&!/[\r\n]/.test(h.value))headers[name]=h.value;
  }
  if(!Object.keys(headers).length)return;
  if(headers.cookie){
    try {
      const origin=new URL(details.url).origin;
      let origins=originCookies.get(details.tabId);
      if(!origins){origins=new Map();originCookies.set(details.tabId,origins);if(originCookies.size>50)originCookies.delete(originCookies.keys().next().value);}
      origins.set(origin,{cookie:headers.cookie,at:now()});
      if(origins.size>50)origins.delete(origins.keys().next().value);
    } catch {}
  }
  const entry={headers,at:now()};
  storeHeaderEntry(pendingHeaders,details.tabId,details.url,entry);
  if(isMediaCandidate(details.tabId,details.url))storeHeaderEntry(requestContext,details.tabId,details.url,entry);
  else if(headers.authorization){
    // Non-media authorization is never retained beyond the 30 s pending
    // window, and promotion to long-term storage strips it (see below).
    entry.stripAuthorizationOnPromote=true;
  }
}
// Chromium (which now also defines `browser`) withholds Cookie and Referer unless extraHeaders is requested; Firefox has no such option.
api.webRequest.onBeforeSendHeaders?.addListener(rememberRequest,{urls:['http://*/*','https://*/*']},['requestHeaders',...(api.webRequest.OnBeforeSendHeadersOptions?.EXTRA_HEADERS?['extraHeaders']:[])]);
function httpUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : null; } catch { return null; }
}
function unsupported(url, mime = '') { return /\.mpd(?:[?#]|$)/i.test(url) || /dash\+xml/i.test(mime); }
function isFragment(url) { return /\.(m4s|ts|aac)(?:[?#]|$)/i.test(url) || /\/init[^/]*\.mp4(?:[?#]|$)/i.test(url); }
const hlsSeen=new Map(); let hlsActive=0;
async function discoverHls(tabId,url) {
  if(tabId<0 || hlsActive>=8)return;
  let seen=hlsSeen.get(tabId);if(!seen){seen=new Set();hlsSeen.set(tabId,seen);if(hlsSeen.size>50)hlsSeen.delete(hlsSeen.keys().next().value);}
  if(seen.has(url)||seen.size>=20)return;seen.add(url);hlsActive++;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
  try {
    // L8: manifests that need auth/referer failed silently with
    // credentials:'omit'. Send the page's cookies and the captured referer
    // for this manifest URL; fall back to 'omit' if that request fails.
    const headerEntry=requestContext.get(tabId)?.get(url)||pendingHeaders.get(tabId)?.get(url);
    const referer=headerEntry?.headers?.referer;
    let response;
    try {
      response=await fetch(url,{signal:controller.signal,credentials:'include',referrer:referer||undefined});
    } catch {
      response=await fetch(url,{signal:controller.signal,credentials:'omit'});
    }
    if(!response.ok)throw new Error('Manifest fetch failed.');
    const reader=response.body.getReader();let size=0;const chunks=[];
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>1048576){await reader.cancel();throw new Error('Manifest too large.');}chunks.push(value);}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    const variants=globalThis.parseHlsMaster(new TextDecoder().decode(bytes),response.url||url);
    let title='';try{title=(await api.tabs.get(tabId)).title||'';}catch{}
    if(hlsSeen.get(tabId)===seen)await remember(tabId,variants.map(item=>({...item,title})));
  } catch { seen.delete(url); /* a failed manifest fetch may succeed later (e.g. after login) */ } finally {clearTimeout(timer);hlsActive--;}
}
// Self-update: the desktop app overwrites the extension folder it shipped
// (BrowserIntegration/extension) on every start. If the desktop is newer
// than this running copy, reload once so the browser picks up the new files
// — the user never has to reload/remove/load-unpacked manually. The attempt
// is remembered per desktop version, so if the files did not actually change
// (e.g. a store install, or another folder) it never reload-loops.
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}
async function maybeReloadForDesktop(desktopVersion, { deferMs = 0 } = {}) {
  try {
    if (!desktopVersion || compareVersions(desktopVersion, EXTENSION_VERSION) <= 0) {
      if (desktopVersion) await api.storage.local.remove('extensionReloadAttemptedFor').catch(() => {});
      return false;
    }
    const { extensionReloadAttemptedFor } = await api.storage.local.get('extensionReloadAttemptedFor');
    if (extensionReloadAttemptedFor === desktopVersion) return false;
    await api.storage.local.set({ extensionReloadAttemptedFor: desktopVersion });
    // After a download handoff the caller still has to cancel the browser
    // download; reloading immediately could strand it paused. Defer briefly.
    if (deferMs > 0 && typeof setTimeout === 'function') setTimeout(() => api.runtime.reload(), deferMs);
    else api.runtime.reload();
    return true;
  } catch { return false; }
}
async function checkDesktopVersion() {
  try { const result = await nativeSend({ action: 'ping' }); await maybeReloadForDesktop(result?.desktopVersion); }
  catch { /* Desktop not installed/running yet — nothing to update to. */ }
}
function nativeSend(payload) {
  // H14: extensionVersion rides on every native message.
  const message={...payload,extensionVersion:EXTENSION_VERSION};
  return new Promise((resolve, reject) => {
    // Chrome callbacks retain useful runtime.lastError diagnostics.
    const accept = result => { if (payload.action !== 'ping') maybeReloadForDesktop(result?.desktopVersion, { deferMs: 1500 }); return result; };
    if (!globalThis.browser) chrome.runtime.sendNativeMessage(HOST, message, result => {
      if (chrome.runtime.lastError) reject(new Error(friendlyError(chrome.runtime.lastError.message)));
      else if (!result?.ok) reject(new Error(friendlyError(result?.error) || 'The desktop app did not accept this download.'));
      else resolve(accept(result));
    });
    else browser.runtime.sendNativeMessage(HOST, message).then(result => result?.ok ? resolve(accept(result)) : reject(new Error(friendlyError(result?.error) || 'Desktop rejected download.')), error => reject(new Error(friendlyError(error?.message) || String(error))));
  });
}
async function enqueue(item, tabId, extraHeaders) {
  let sabr;
  if(item.sabrSelection){
    const player=youtubePlayers.get(tabId), selection=item.sabrSelection;
    const videoItag=selection.videoItag===undefined?undefined:Number(selection.videoItag), audioItag=Number(selection.audioItag);
    if(!player||!Number.isSafeInteger(audioItag)||audioItag<=0||videoItag!==undefined&&(!Number.isSafeInteger(videoItag)||videoItag<=0))throw new Error('The captured YouTube session expired. Reopen the menu.');
    const audio=player.formats.find(f=>f.itag===audioItag&&/^audio\/mp4/i.test(f.mimeType));
    const video=videoItag===undefined?undefined:player.formats.find(f=>f.itag===videoItag&&/^video\/mp4/i.test(f.mimeType));
    const captured=await sabrCapture(tabId);
    if(!captured)throw new Error('Play this YouTube video briefly so its streaming session can be captured, then try again.');
    const serverAbrStreamingUrl=captured.url;
    if(!audio||videoItag!==undefined&&!video||!globalThis.youtubeMedia.sabrUrl(serverAbrStreamingUrl)||!player.ustreamerConfig)throw new Error('The captured YouTube SABR session is incomplete. Play the video briefly and reopen the menu.');
    // Native messaging is limited to 1 MiB. The desktop only needs the two
    // selected tracks, not every format advertised by YouTube's player.
    sabr={videoId:player.videoId,serverAbrStreamingUrl,videoPlaybackUstreamerConfig:player.ustreamerConfig,clientInfo:{clientName:player.clientName,clientVersion:player.clientVersion},formats:[video,audio].filter(Boolean),videoItag,audioItag,requestBody:captured.requestBody};
  }
  const url = httpUrl(sabr?.serverAbrStreamingUrl||item.url);
  if (!url) throw new Error('Only direct HTTP and HTTPS links are supported.');
  if (unsupported(url, item.mime) || item.unsupported) throw new Error(item.reason || 'DASH streams are unsupported.');
  pruneHeaderStores();
  const captured=requestContext.get(tabId)?.get(url)?.headers;
  // Direct click interception happens before any request exists, so the
  // captured-header store has nothing for that URL; the caller may supply
  // headers it looked up itself (the Cookie header for exactly that URL).
  // Captured headers from a real request win where both exist.
  const requestHeaders=(captured||extraHeaders)?{...extraHeaders,...captured}:undefined;
  return nativeSend({action: 'download', url, youtubeFormat:item.youtubeFormat, sabr, startNow:item.startNow===true, audioUrl:httpUrl(item.audioUrl)||undefined, outputFormat:item.outputFormat, filename: item.filename, referer: httpUrl(requestHeaders?.referer || item.referer) || undefined,requestHeaders});
}
function updateSession(key,change) {
  const next = serial.then(async () => {
    const data = await api.storage.session.get(key);
    const map = data[key] || {};
    await change(map);
    // Bound total tracked tabs as well as each tab's results.
    const keys = Object.keys(map);
    keys.slice(0, Math.max(0, keys.length - 50)).forEach(entry => delete map[entry]);
    await api.storage.session.set({[key]: map});
  });
  serial = next.catch(() => {});
  return next;
}
const updateCache=change=>updateSession(CACHE_KEY,change);
async function remember(tabId, items) {
  if (tabId < 0) return;
  await updateCache(map => {
    const prior = map[tabId] || [];
    for (const item of items.slice(0, 100)) {
      const url = httpUrl(item.url);
      if (!url || isFragment(url)) continue;
      noteMediaUrl(tabId, url);
      const value={url, mime: String(item.mime || '').slice(0, 100), title: String(item.title || '').slice(0, 180), quality:String(item.quality||'').slice(0,40),bitrate:Number(item.bitrate)||0,format:String(item.format||'').slice(0,20),separateAudio:!!item.separateAudio,reason:String(item.reason||'').slice(0,180),unsupported: unsupported(url, item.mime)||!!item.unsupported};
      value.audioUrl=httpUrl(item.audioUrl)||undefined;
      // L7: an invalid audioUrl must warn, not silently become undefined —
      // otherwise a video downloads without audio and nobody knows why.
      if(item.audioUrl&&!value.audioUrl)value.audioWarning='The separate audio link for this video was invalid and was ignored.';
      value.codecs=String(item.codecs||'').slice(0,200);
      value.masterUrl=httpUrl(item.masterUrl)||undefined;
      const existing=prior.findIndex(v=>v.url===url);
      if(existing>=0){const previous=prior[existing];if(previous.format==='HLS'&&!item.format){if(value.title)previous.title=value.title;continue;}prior[existing]={...previous,...value,audioUrl:value.audioUrl||previous.audioUrl,audioWarning:value.audioWarning||undefined,codecs:value.codecs||previous.codecs,masterUrl:value.masterUrl||previous.masterUrl,title:value.title||previous.title,quality:value.quality||previous.quality,bitrate:value.bitrate||previous.bitrate,format:value.format||previous.format,separateAudio:value.separateAudio||previous.separateAudio,unsupported:value.unsupported||previous.unsupported,reason:value.reason||previous.reason};continue;}
      prior.push(value);
    }
    map[tabId] = prior.slice(-100);
  });
}
api.webRequest.onHeadersReceived.addListener(details => {
  const mime = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
  const captured=globalThis.youtubeMedia?.mediaUrl(details.url);
  const capturedSabr=globalThis.youtubeMedia?.sabrUrl(details.url);
  if(capturedSabr && details.tabId>=0 && [200,206].includes(details.statusCode)){
    const seed=youtubeSabrSeed.get(details.requestId);
    if(seed?.tabId===details.tabId&&seed.url===capturedSabr)rememberSabrCapture(details.tabId,seed);
    youtubeSabrSeed.delete(details.requestId);
  }
  if(captured && details.tabId>=0 && [200,206].includes(details.statusCode) && /^(video|audio)\//i.test(mime)) {
    const urls=youtubeObserved.get(details.tabId)||[];
    if(!urls.includes(captured))urls.unshift(captured);
    youtubeObserved.set(details.tabId,urls.slice(0,100));
    if(youtubeObserved.size>50)youtubeObserved.delete(youtubeObserved.keys().next().value);
    noteMediaUrl(details.tabId,captured);
  }
  if (details.type === 'media' || /^(video|audio)\//i.test(mime) || unsupported(details.url, mime)) {
    remember(details.tabId, [{url: details.url, mime}]).catch(() => {});
  }
  if(/\.m3u8(?:[?#]|$)/i.test(details.url)||/mpegurl/i.test(mime))discoverHls(details.tabId,details.url);
}, {urls: ['http://*/*', 'https://*/*']}, ['responseHeaders']);
api.tabs.onRemoved.addListener(tabId => {youtubePlayers.delete(tabId);youtubeObserved.delete(tabId);clearSabrCapture(tabId);clearHeaderStores(tabId);hlsSeen.delete(tabId);updateCache(map => { delete map[tabId]; }).catch(() => {});});
api.tabs.onUpdated.addListener((tabId, change) => { if (change.status === 'loading') {youtubePlayers.delete(tabId);youtubeObserved.delete(tabId);clearSabrCapture(tabId);clearHeaderStores(tabId);hlsSeen.delete(tabId);
  // L12: the OK/! badge belongs to the old page — clear it when navigation starts.
  api.action.setBadgeText?.({tabId, text: ''})?.catch?.(()=>{});
  updateCache(map => { delete map[tabId]; }).catch(() => {});} });
// Browser downloads are caught by default (IDM-style): a download manager
// that silently lets the browser download is broken from the user's seat.
// Older builds auto-wrote intercept off on install, so a stored
// false alone does not mean the user chose off — only the popup toggle sets
// interceptDownloadsUserSet. Migration: not user-set -> intercept ON.
async function ensureInterceptDefault() {
  try {
    const current=await api.storage.local.get(['interceptDownloads','interceptDownloadsUserSet']);
    if(!current.interceptDownloadsUserSet && current.interceptDownloads!==true){
      // Re-read: a popup toggle during the await above must win.
      const again=await api.storage.local.get(['interceptDownloadsUserSet']);
      if(!again.interceptDownloadsUserSet)await api.storage.local.set({interceptDownloads:true});
    }
  } catch {}
}
ensureInterceptDefault();
api.runtime.onStartup?.addListener(() => { checkDesktopVersion(); ensureInterceptDefault(); });
// One definition of the intercept setting, used by the click path and the
// downloads.onCreated fallback alike: ON unless the user explicitly
// toggled it off in the popup.
function interceptEnabledFrom(settings) {
  return settings?.interceptDownloadsUserSet ? settings.interceptDownloads===true : true;
}
async function interceptEnabled() {
  try { return interceptEnabledFrom(await api.storage.local.get(['interceptDownloads','interceptDownloadsUserSet'])); }
  catch { return true; }
}
// Browser downloads the user/extension deliberately let through (intercept
// setting OFF re-trigger, or the fallback after a failed direct handoff)
// must not be grabbed again by the onCreated fallback. Short-lived,
// per tab+URL, memory only.
const allowedBrowserDownloads=new Map();
function allowBrowserDownload(tabId, url) {
  const t=now();
  for (const [key, expiry] of allowedBrowserDownloads) if (expiry<=t) allowedBrowserDownloads.delete(key);
  if (allowedBrowserDownloads.size>100) allowedBrowserDownloads.delete(allowedBrowserDownloads.keys().next().value);
  allowedBrowserDownloads.set(tabId+'\n'+url, t+30000);
}
function browserDownloadAllowed(tabId, url) {
  const key=tabId+'\n'+url, expiry=allowedBrowserDownloads.get(key);
  if (!expiry) return false;
  allowedBrowserDownloads.delete(key);
  return expiry>now();
}
// A click is intercepted before any request is made, so there are no
// captured Cookie headers for the file URL yet. Reuse the cookie the
// page's own same-origin requests already carried (see originCookies),
// through the same requestHeaders channel captured headers use. A
// cross-origin file host the browser has not contacted yet has no
// captured cookie; those links are normally token-signed. Never
// logged, never stored.
function cookieHeaderFor(url, tabId) {
  pruneHeaderStores();
  try { return originCookies.get(tabId)?.get(new URL(url).origin)?.cookie; }
  catch { return undefined; }
}
api.runtime.onInstalled.addListener(async () => {
  checkDesktopVersion();
  try {
    await ensureInterceptDefault();
    await api.contextMenus.removeAll();
    api.contextMenus.create({id: 'st-download-link', title: 'Download with ST Download Manager', contexts: ['link', 'video', 'audio']});
    api.contextMenus.create({id: 'st-download-page', title: 'Find downloadable links on this page', contexts: ['page']});
  } catch (error) { await api.storage.local.set({lastError: error.message}); }
});
api.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (info.menuItemId === 'st-download-page') { await api.tabs.sendMessage(tab.id, {action: 'collectLinks'}, {frameId: 0}); await api.action.setBadgeText({tabId: tab.id, text: 'LINK'}); return; }
    await enqueue({url: info.linkUrl || info.srcUrl, referer: tab?.url},tab?.id);
    await api.action.setBadgeText({tabId: tab.id, text: 'OK'});
  } catch (e) {
    await api.storage.local.set({lastError: friendlyError(e.message)});
    if (tab?.id) await api.action.setBadgeText({tabId: tab.id, text: '!'});
  }
});
// Labelled YouTube choices for one watch/shorts page: SABR selections from
// the captured player first; if nothing was captured, ask the desktop for its
// formats list (L10 — the native host + bridge already support the 'formats'
// action, the extension just never sent it). Returns {ok, items, notice?}.
async function youtubeChoices(tabId, tabUrl, {desktopFormats = false} = {}) {
  let page;
  try { page = new URL(tabUrl || 'https://invalid.local'); } catch { return {ok: true, items: []}; }
  if (!['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(page.hostname)) return {ok: true, items: []};
  const id = page.searchParams.get('v') || /^\/shorts\/([\w-]{11})/.exec(page.pathname)?.[1];
  if (!/^[\w-]{11}$/.test(id || '')) return {ok: true, items: []};
  await api.tabs.sendMessage(tabId, {action: 'refreshPlayer'}).catch(() => {});
  const player = youtubePlayers.get(tabId);
  if (player?.videoId === id) {
    const capture = player.sabr ? await sabrCapture(tabId) : undefined;
    const active = {...player, sabrUrl: capture?.url || player.sabrUrl};
    let items = globalThis.youtubeMedia.choices(active, youtubeObserved.get(tabId) || []);
    if (!capture && items.some(item => item.sabrSelection)) {
      items = items.filter(item => !item.sabrSelection);
      if (!items.length) return {ok: true, items, notice: 'Play this video for a few seconds so its streaming session can be captured, then reopen this menu.'};
    }
    return {ok: true, items};
  }
  if (!desktopFormats) return {ok: true, items: []};
  const watchUrl = 'https://www.youtube.com/watch?v=' + id;
  try {
    const found = await nativeSend({action: 'formats', url: watchUrl});
    const items = (found?.items || []).filter(item => item && typeof item.url === 'string').map(item => ({
      url: httpUrl(item.url) || watchUrl, provider: 'youtube',
      youtubeFormat: typeof item.youtubeFormat === 'string' ? item.youtubeFormat.slice(0, 80) : undefined,
      format: String(item.format || 'MP4').slice(0, 20), outputFormat: item.outputFormat,
      quality: String(item.quality || '').slice(0, 40), audioState: String(item.audioState || '').slice(0, 40),
      title: String(item.title || 'YouTube video').slice(0, 180), bitrate: Number(item.bitrate) || 0
    }));
    return {ok: true, items};
  } catch {
    return {ok: true, items: [], notice: 'No YouTube formats captured yet. Play the video briefly, then reopen this menu. If the desktop app is not running, start it first.'};
  }
}
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id) return false;
  const task = async () => {
    if(message.action==='playerResponse' && sender.tab) {
      const page=new URL(sender.url || sender.tab.url || 'https://invalid.local');
      if(!['www.youtube.com','youtube.com','m.youtube.com'].includes(page.hostname))throw new Error('Invalid player source.');
      const data=message.data;
      if(!data || !Array.isArray(data.formats) || data.formats.length>150)throw new Error('Invalid player data.');
      const clean=globalThis.youtubeMedia.sanitizePlayer(data);
      if(clean){
        const previous=youtubePlayers.get(sender.tab.id);
        if(previous&&previous.videoId!==clean.videoId){clearSabrCapture(sender.tab.id);youtubeObserved.delete(sender.tab.id);}
        youtubePlayers.set(sender.tab.id,clean);if(youtubePlayers.size>50)youtubePlayers.delete(youtubePlayers.keys().next().value);
      }
      return {ok:true};
    }
    if (message.action === 'remember' && sender.tab) { await remember(sender.tab.id, message.items || []); return {ok: true}; }
    if (message.action === 'download') {
      const tabId=sender.tab?.id ?? message.tabId;
      return enqueue({...message.item, referer: sender.tab?.url || message.item?.referer},tabId);
    }
    if (message.action === 'allowBrowserDownload' && sender.tab) {
      const url=httpUrl(message.url);
      if (url) allowBrowserDownload(sender.tab.id, url);
      return {ok:true};
    }
    if (message.action === 'interceptDownload' && sender.tab) {
      // IDM-style direct interception: the click was stopped in the page
      // before the browser created any download. Hand it straight to
      // the desktop; on any failure answer ok:false so the content
      // script lets the browser download it instead — never lost.
      const item=message.item||{}, url=httpUrl(item.url);
      if (!url || /\.crx(?:[?#]|$)/i.test(url) || sender.tab.incognito || !(await interceptEnabled())) {
        return {ok:false, fallback:true, error:'Direct interception is off for this download.'};
      }
      try {
        const cookie=cookieHeaderFor(url, sender.tab.id);
        const result=await sharedHandoff(url,{filename:typeof item.filename==='string'?item.filename.split(/[\\/]/).pop():undefined,referer:httpUrl(item.referer)||sender.tab.url},sender.tab.id,cookie?{cookie}:undefined);
        await api.action.setBadgeText({tabId:sender.tab.id,text:'OK'}).catch(()=>{});
        return result;
      } catch (error) {
        await api.storage.local.set({lastError:friendlyError(error.message)}).catch(()=>{});
        await api.action.setBadgeText({tabId:sender.tab.id,text:'!'}).catch(()=>{});
        return {ok:false, fallback:true, error:friendlyError(error.message)};
      }
    }
    if (message.action === 'list' && !sender.tab) {
      checkDesktopVersion();
      await serial;
      const data = await api.storage.session.get(CACHE_KEY);
      return {ok: true, items: data[CACHE_KEY]?.[message.tabId] || []};
    }
    if (message.action === 'listForTab' && !sender.tab) {
      checkDesktopVersion();
      // M19: the popup asks for a tab's YouTube choices the same way the
      // in-page menu does, so it shows labelled SABR formats, not raw URLs.
      await serial;
      return youtubeChoices(message.tabId, message.tabUrl, {desktopFormats: true});
    }
    if (message.action === 'listForFrame' && sender.tab) {
      const page=new URL(sender.tab.url||'https://invalid.local');
      if(['www.youtube.com','youtube.com','m.youtube.com'].includes(page.hostname)) {
        return youtubeChoices(sender.tab.id, sender.tab.url);
      }
      await serial;
      const data = await api.storage.session.get(CACHE_KEY);
      let items=(data[CACHE_KEY]?.[sender.tab.id] || []).filter(item => item.unsupported || item.format==='HLS' || /^(video|audio)\//i.test(item.mime) || /\.(m3u8|mp4|webm|mov|m4v|mp3|m4a|ogg|wav)(?:[?#]|$)/i.test(item.url));
      // M18: only the clicked video/frame's media, not the whole tab. The
      // content script sends the video's own URLs (and its HLS master URL,
      // which matches variants through masterUrl).
      const wanted=new Set([...(message.urls||[]), message.url].filter(Boolean));
      if(wanted.size)items=items.filter(item=>wanted.has(item.url)||(item.masterUrl&&wanted.has(item.masterUrl)));
      return {ok:true, items};
    }
    throw new Error('Unsupported extension request.');
  };
  task().then(respond, error => respond({ok: false, error: error.message}));
  return true;
});
const pendingHandoffs=new Map();
function sharedHandoff(url,item,tabId,extraHeaders){
  const filename=item.filename?.split(/[\\/]/).pop() || undefined;
  const key=JSON.stringify([tabId,item.referer||item.referrer||'',url,filename||'']);
  let pending=pendingHandoffs.get(key);if(pending)return pending;
  pending=enqueue({url,filename,referer:item.referer||item.referrer},tabId,extraHeaders).finally(()=>pendingHandoffs.delete(key));
  pendingHandoffs.set(key,pending);pending.catch(()=>{});return pending;
}
api.downloads.onCreated.addListener(async item => {
  const url=item.finalUrl||item.url;
  let paused=false,accepted=false;
  try {
    const settings = await api.storage.local.get(['interceptDownloads','interceptDownloadsUserSet']);
    // Default ON unless the user explicitly toggled it off in the popup;
    // a legacy auto-written false (no userSet flag) still intercepts.
    const interceptDownloads = interceptEnabledFrom(settings);
    if (!interceptDownloads || !httpUrl(url) || item.state==='complete' || item.state==='interrupted' || item.byExtensionId===api.runtime.id) return;
    // Deliberately let through by the click interceptor (setting OFF
    // re-trigger or failed direct handoff): the browser owns this one.
    if (browserDownloadAllowed(item.tabId, item.url) || browserDownloadAllowed(item.tabId, url)) return;
    // Private-window downloads must stay private: never send their URL or
    // captured headers to the desktop history. Extension packages (.crx)
    // are installs the browser must finish itself.
    if (item.incognito || /\.crx(?:[?#]|$)/i.test(url)) return;
    // This URL is now known to be downloadable, so its captured headers may
    // be retained for the handoff (H12).
    promoteHeaders(item.tabId, url);
    // Redirects (Google Drive's usercontent endpoint above all)
    // make finalUrl differ from the requested URL, and the captured
    // sign-in cookie lives under the requested one. Promote and
    // forward those headers too, or the desktop receives a Drive
    // link it cannot open.
    if (item.url && item.url !== url) promoteHeaders(item.tabId, item.url);
    const originalHeaders = item.url && item.url !== url
      ? (requestContext.get(item.tabId)?.get(item.url)?.headers ||
         pendingHeaders.get(item.tabId)?.get(item.url)?.headers)
      : undefined;
    // IDM's observed ownership model: pause during handoff, resume on failure.
    try { await api.downloads.pause(item.id); paused=true; }
    catch {
      // Pause can fail if the download already finished; only hand off a
      // download that is still running, otherwise the file would duplicate.
      const current = await api.downloads.search?.({id:item.id}).catch(() => []) || [];
      if (current[0]?.state==='complete') return;
    }
    await sharedHandoff(url,item,item.tabId,originalHeaders);accepted=true;
    try { await api.downloads.cancel(item.id); }
    catch { await api.downloads.cancel(item.id); }
  } catch (e) {
    // Never strand a paused browser download: if cancel failed after the
    // desktop accepted, resume the browser copy (a duplicate file is
    // recoverable; a forever-paused download is not).
    if(paused)await api.downloads.resume(item.id).catch(()=>{});
    await api.storage.local.set({lastError:accepted?`The browser download could not be canceled and was resumed; ST Download Manager also continues the transfer: ${friendlyError(e.message)}`:`Browser download was kept: ${friendlyError(e.message)}`});
  }
});
