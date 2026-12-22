(() => {
  // IDM-style direct interception: a click on a direct file-download link
  // is stopped here, before the browser creates any download, and handed
  // straight to ST Download Manager through the background worker. Runs
  // in every frame with the existing content script (document_idle):
  // adding a new content-script entry or a new permission would make
  // Chrome disable the already-installed extension on update until the
  // user re-accepts it — verified in Chromium — so the manifest shape
  // must not change. A click before document_idle (page still loading)
  // keeps the old fallback behaviour. Anything this script does not classify as a
  // direct file link keeps the existing behaviour: the browser starts
  // and downloads.onCreated hands it over (pause → handoff → cancel).
  const api = globalThis.browser || chrome;
  // Private-window downloads must stay private: never intercept them.
  try { if (api.extension?.inIncognitoContext) return; } catch { /* not fatal */ }
  const classify = globalThis.stDownloadLinks?.classifyDownloadLink;
  if (typeof classify !== 'function') return;

  // Setting semantics match the background worker: intercept is ON unless
  // the user explicitly toggled it off in the popup (interceptDownloads
  // false AND interceptDownloadsUserSet true). Until the first storage
  // read resolves the state is unknown (null): a downloadable click in
  // that brief window is held, then either handed over (ON) or
  // re-triggered untouched (OFF), so neither the user's OFF choice nor a
  // fast first click is ever overridden.
  let interceptEnabled = null;
  const applySettings = settings => {
    interceptEnabled = settings?.interceptDownloadsUserSet
      ? settings.interceptDownloads === true
      : true;
  };
  try {
    api.storage.local.get(['interceptDownloads', 'interceptDownloadsUserSet'])
      .then(applySettings, () => { interceptEnabled = true; });
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (!('interceptDownloads' in changes) && !('interceptDownloadsUserSet' in changes)) return;
      api.storage.local.get(['interceptDownloads', 'interceptDownloadsUserSet'])
        .then(applySettings, () => {});
    });
  } catch { interceptEnabled = true; }

  // Anchors we deliberately let through (setting OFF re-trigger, or the
  // browser fallback after a failed handoff). One pass each.
  const bypass = new WeakSet();
  // Repeated/double clicks on the same file while a handoff is in flight
  // must not enqueue twice.
  const inFlight = new Map();

  async function send(message) {
    // sendMessage can throw synchronously after an extension reload.
    return api.runtime.sendMessage(message);
  }

  function letBrowserDownload(anchor, url) {
    // Tell the background worker this browser download is intentional
    // (setting OFF, or desktop handoff failed) so the onCreated fallback
    // does not immediately try to hand it over again. Best effort: if
    // the message fails, the fallback still protects the download.
    send({ action: 'allowBrowserDownload', url }).catch(() => {});
    bypass.add(anchor);
    anchor.click();
  }

  async function handOff(anchor, target) {
    const key = target.url + '\n' + (target.filename || '');
    if (inFlight.has(key)) return;
    inFlight.set(key, true);
    try {
      const response = await send({
        action: 'interceptDownload',
        item: { url: target.url, filename: target.filename, referer: location.href }
      });
      if (response?.ok) return;
      // Desktop not running / rejected: the download must not be lost.
      letBrowserDownload(anchor, target.url);
    } catch {
      letBrowserDownload(anchor, target.url);
    } finally {
      // Brief guard against double-click duplicates; a deliberate later
      // re-click of the same link still works.
      setTimeout(() => inFlight.delete(key), 1500);
    }
  }

  document.addEventListener('click', event => {
    // Only the plain primary click (and keyboard Enter, button 0) is
    // intercepted. Ctrl/Cmd/Shift/Alt and middle/right clicks keep the
    // user's explicit new-tab/new-window intent; a browser download
    // created that way is still caught by the onCreated fallback.
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (event.defaultPrevented) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor || bypass.has(anchor)) return;
    // Same-page anchors and non-http(s) schemes are never downloads.
    const href = anchor.getAttribute('href') || '';
    if (!href || href.startsWith('#')) return;
    const target = classify({
      href: anchor.href,
      download: anchor.hasAttribute('download') ? anchor.getAttribute('download') : null,
      pageUrl: location.href
    });
    if (!target) return;
    if (interceptEnabled === false) return; // user turned intercept OFF
    event.preventDefault();
    event.stopPropagation();
    if (interceptEnabled === true) { handOff(anchor, target); return; }
    // Setting not loaded yet: hold the click until it is known.
    const wait = () => {
      if (interceptEnabled === null) { setTimeout(wait, 10); return; }
      if (interceptEnabled) handOff(anchor, target);
      else letBrowserDownload(anchor, target.url);
    };
    wait();
  }, true);
})();
