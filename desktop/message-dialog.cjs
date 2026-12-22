// In-app message dialogs for the main process.
//
// Every main-process popup (startup errors, browser-integration warning,
// progress-window close choice, import/export results, updater prompts)
// is shown by the renderer as a themed dialog instead of a native OS box.
// This service routes a request to the right window over IPC and resolves
// with the same { response } contract the native dialog used:
//
//   show(options)                 -> main window
//   show(options, progressWindow) -> that progress window
//
// Messages raised before any renderer exists (history recovery, bridge
// start, integration setup all run before the window is created) are
// queued and flushed once the main renderer signals it is ready. If the
// target renderer is destroyed, reloads, or crashes before answering,
// the promise resolves with cancelId (the safe choice: Stay / Later /
// Cancel), so a window close can never hang waiting for a dead renderer.
function createMessageDialogService({ ipcMain, getMainWindow, resolveWindow }) {
  const readyContents = new Set();
  const pending = new Map(); // id -> entry awaiting a renderer answer
  const queued = []; // entries waiting for their renderer to be ready
  let nextId = 1;

  const normalize = options => {
    const buttons = Array.isArray(options?.buttons) && options.buttons.length
      ? options.buttons.map(String) : ['OK'];
    const clampId = (value, fallback) =>
      Number.isInteger(value) && value >= 0 && value < buttons.length ? value : fallback;
    return {
      type: ['error', 'warning', 'question', 'info'].includes(options?.type) ? options.type : 'info',
      title: String(options?.title || 'ST Download Manager'),
      message: String(options?.message || ''),
      detail: options?.detail ? String(options.detail) : '',
      buttons,
      defaultId: clampId(options?.defaultId, 0),
      cancelId: clampId(options?.cancelId, buttons.length - 1)
    };
  };

  function settle(entry, response) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.id) pending.delete(entry.id);
    const queueIndex = queued.indexOf(entry);
    if (queueIndex >= 0) queued.splice(queueIndex, 1);
    entry.resolve({ response });
  }

  function deliver(entry, win) {
    const contents = win?.webContents;
    if (!win || win.isDestroyed?.() || !contents || contents.isDestroyed?.()) {
      settle(entry, entry.options.cancelId);
      return;
    }
    entry.id = nextId++;
    entry.contents = contents;
    pending.set(entry.id, entry);
    // A native box is visible even when the app sits in the tray; an
    // in-app dialog in a hidden window would never be seen (and an
    // updater prompt would wait forever), so surface the window first.
    try {
      if (win.isVisible && !win.isVisible()) { win.show(); win.focus?.(); }
      contents.send('downloader:message-dialog', { id: entry.id, options: entry.options });
    } catch {
      settle(entry, entry.options.cancelId);
    }
  }

  function tryDeliver(entry) {
    const target = entry.targetWindow || getMainWindow?.();
    if (!target) return false;
    if (target.isDestroyed?.()) { settle(entry, entry.options.cancelId); return true; }
    if (!readyContents.has(target.webContents)) return false;
    deliver(entry, target);
    return true;
  }

  function show(options, targetWindow = null) {
    return new Promise(resolve => {
      const entry = { options: normalize(options), targetWindow, resolve, settled: false, id: null, contents: null };
      if (targetWindow?.isDestroyed?.()) { settle(entry, entry.options.cancelId); return; }
      if (!tryDeliver(entry)) {
        queued.push(entry);
        // If the target window goes away while queued, answer safely
        // instead of waiting forever (progress-window close choice).
        targetWindow?.once?.('closed', () => settle(entry, entry.options.cancelId));
      }
    });
  }

  // Renderer handshake: the preload registers its message handler, then
  // invokes this so queued startup messages can flush into that window.
  ipcMain.handle('downloader:message-dialog-ready', event => {
    const win = resolveWindow(event);
    if (!win) throw new Error('Untrusted renderer.');
    const contents = win.webContents;
    if (!readyContents.has(contents)) {
      readyContents.add(contents);
      const gone = () => {
        readyContents.delete(contents);
        for (const entry of [...pending.values()]) {
          if (entry.contents === contents) settle(entry, entry.options.cancelId);
        }
      };
      contents.once?.('destroyed', gone);
      contents.on?.('render-process-gone', gone);
      contents.on?.('did-start-loading', () => { if (readyContents.has(contents)) gone(); });
    }
    for (const entry of [...queued]) tryDeliver(entry);
    return true;
  });

  ipcMain.on('downloader:message-dialog-result', (event, payload) => {
    const entry = pending.get(payload?.id);
    if (!entry || entry.contents !== event.sender) return;
    const response = Number.isInteger(payload.response)
      && payload.response >= 0 && payload.response < entry.options.buttons.length
      ? payload.response : entry.options.cancelId;
    settle(entry, response);
  });

  return { show };
}

module.exports = { createMessageDialogService };
