const { contextBridge, ipcRenderer } = require('electron');
const api = {};
for (const name of ['snapshot', 'add', 'review', 'action', 'settings', 'chooseDirectory', 'clipboard', 'integration', 'integrationActive', 'browserSetup', 'registerBrowser','openProgress','closeProgress','resizeProgress', 'openFile', 'revealFile', 'computeHash', 'fetchResolutions', 'fetchPlaylist', 'checkForUpdates', 'installUpdateNow', 'powerManagement']) api[name] = data => ipcRenderer.invoke(`downloader:${name}`, data);
api.subscribe = callback => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on('downloader:change', listener);
  return () => ipcRenderer.removeListener('downloader:change', listener);
};
api.onUpdateProgress = callback => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on('downloader:update-progress', listener);
  return () => ipcRenderer.removeListener('downloader:update-progress', listener);
};
api.onCommand = callback => {
  const listener = (_event, command) => callback(command);
  ipcRenderer.on('downloader:command', listener);
  return () => ipcRenderer.removeListener('downloader:command', listener);
};
// Themed in-app message dialogs: the main process asks this window to
// show a dialog (startup errors, close choice, updater prompts) and the
// chosen button index is sent back. messageDialogReady flushes any
// messages that were queued before this renderer existed.
api.onMessageDialog = callback => {
  const listener = async (_event, payload) => {
    let response;
    try { response = await callback(payload?.options || {}); }
    catch { response = payload?.options?.cancelId ?? 0; }
    ipcRenderer.send('downloader:message-dialog-result', { id: payload?.id, response });
  };
  ipcRenderer.on('downloader:message-dialog', listener);
  return () => ipcRenderer.removeListener('downloader:message-dialog', listener);
};
api.messageDialogReady = () => ipcRenderer.invoke('downloader:message-dialog-ready');
contextBridge.exposeInMainWorld('downloader', Object.freeze(api));
