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
contextBridge.exposeInMainWorld('downloader', Object.freeze(api));
