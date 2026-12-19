const api = globalThis.browser || chrome;
let tab, items = [];
const status = document.querySelector('#status');
const list = document.querySelector('#items');
// M22: same friendly desktop-missing message as the background page.
const DESKTOP_NOT_FOUND = 'ST Download Manager desktop app was not found. Open ST Download Manager → Browser Integration → Refresh browsers, then reload this extension and the page.';
function friendlyError(message) { return /native messaging host not found/i.test(message || '') ? DESKTOP_NOT_FOUND : message; }
function isYouTubeWatch(value) {
  try { const u = new URL(value); return ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(u.hostname) && (/^\/watch$/.test(u.pathname) || /^\/shorts\//.test(u.pathname)); } catch { return false; }
}
async function download(item) {
  const result = await api.runtime.sendMessage({action:'download',tabId:tab.id, item:{...item, referer:tab.url}});
  if (!result?.ok) throw new Error(friendlyError(result?.error) || 'Desktop connection failed.');
}
async function refresh() {
  // M19: on YouTube, ask for the tab's labelled choices (SABR formats) the
  // same way the in-page menu does — not the raw googlevideo URLs in the
  // media cache. Everywhere else the cached media list is used.
  const result = await api.runtime.sendMessage(isYouTubeWatch(tab.url) ? {action:'listForTab', tabId:tab.id, tabUrl:tab.url} : {action:'list', tabId:tab.id});
  // L12: a listing failure is an error, never "No media detected yet".
  if (!result?.ok) { status.textContent = friendlyError(result?.error) || 'Could not list media.'; list.textContent = 'Could not list media. Try reopening the popup.'; return; }
  items = result.items || []; list.replaceChildren();
  if (result.notice) status.textContent = result.notice;
  if (!items.length) { list.textContent = 'No media detected yet. Play a video or find page links.'; return; }
  items.forEach((item, index) => {
    const row = document.createElement('div'); row.className='item';
    const check = document.createElement('input'); check.type='checkbox'; check.dataset.index=index; check.disabled=item.unsupported;
    const label = document.createElement('span'); label.textContent=item.title || item.url.split('/').pop().slice(0,80) || 'Media';
    const detail=document.createElement('small'); detail.textContent=[item.format,item.quality,item.codec,item.bitrate?`${Math.round(item.bitrate/1000)} kbps`:'',item.unsupported?(item.reason||'Unsupported DASH stream'):item.url.slice(0,140),item.audioWarning].filter(Boolean).join(' · '); label.append(detail);
    const button=document.createElement('button'); button.textContent='↓'; button.title='Download'; button.disabled=item.unsupported;
    button.onclick=async()=> { try { await download(item); status.textContent='Added to desktop downloader.'; } catch(e) { status.textContent=friendlyError(e.message); } };
    row.append(check,label,button); list.append(row);
  });
}
document.querySelector('#collect').onclick=async()=> { try { await api.tabs.sendMessage(tab.id,{action:'collectLinks'},{frameId:0}); await refresh(); } catch(e) { status.textContent='Reload this web page to enable link detection. '+friendlyError(e.message); } };
document.querySelector('#selected').onclick=async()=> {
  const selected=[...list.querySelectorAll('input:checked')].map(el=>items[Number(el.dataset.index)]);
  if (!selected.length) { status.textContent='Select at least one link.'; return; }
  let added=0;
  for (const item of selected) { try { await download(item); added++; } catch(e) { status.textContent=`Added ${added}/${selected.length}. ${friendlyError(e.message)}`; return; } }
  status.textContent=`Added ${added} downloads.`;
};
document.querySelector('#intercept').onchange=event=>api.storage.local.set({interceptDownloads:event.target.checked,interceptDownloadsUserSet:true});
(async()=> {
  [tab]=await api.tabs.query({active:true,currentWindow:true});
  const settings=await api.storage.local.get(['interceptDownloads','interceptDownloadsUserSet','lastError']);
  document.querySelector('#intercept').checked=settings.interceptDownloadsUserSet?!!settings.interceptDownloads:true;
  status.textContent=settings.lastError || '';
  await api.storage.local.remove('lastError');
  await refresh();
})().catch(e=>{status.textContent=friendlyError(e.message);});
