
// Shared helpers (top-level so both the app and the IPC handlers can use them).
const nodeFs = require('node:fs');
const nodeFsPromises = require('node:fs/promises');
const nodeCrypto = require('node:crypto');
const { spawn: spawnProcess } = require('node:child_process');

const YTDLP_STDOUT_MAX_BYTES = 8 * 1024 * 1024; // H4: stdout cap
const YTDLP_STDERR_MAX_BYTES = 1024 * 1024;
const HASH_ALGORITHMS = new Set(['sha256', 'sha1', 'md5']); // C3 allowlist

// H4: only public http(s) video URLs reach yt-dlp.
function validateVideoUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || '')); } catch { throw new Error('Enter a valid video address.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Video addresses must begin with http:// or https://.');
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
    || host === '::1' || host === '::' || /^fe[89ab]/.test(host) || /^f[cd]/.test(host)
    || /^::ffff:(127\.|10\.|192\.168\.|169\.254\.)/.test(host)
    || /^(127|10|0)\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    || /^192\.0\.[02]\./.test(host) || /^198\.(1[89]|51)\./.test(host)
    || /^203\.0\.113\./.test(host) || /^(22[4-9]|23\d|24\d|25[0-5])\./.test(host)) {
    throw new Error('Video addresses must be public web addresses.');
  }
  return parsed.toString();
}

function ytDlpExecutable(app) {
  if (process.platform === 'win32') {
    const base = app.isPackaged ? nodeFs.existsSync(require('node:path').join(process.resourcesPath, 'tools')) ? require('node:path').join(process.resourcesPath, 'tools') : require('node:path').join(__dirname, '..', 'tools') : require('node:path').join(__dirname, '..', 'tools');
    return require('node:path').join(base, 'yt-dlp.exe');
  }
  return 'yt-dlp'; // macOS/Linux: the yt-dlp binary on PATH (M15: no .exe assumed).
}

// H4: run yt-dlp once with a timeout, a stdout cap, and the real error surfaced.
function runYtDlpJson(executable, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), settled = false;
    let proc;
    try { proc = spawnProcess(executable, args, { windowsHide: true }); }
    catch (error) { reject(new Error(`Could not start yt-dlp: ${error.message}`)); return; }
    const timer = setTimeout(() => { if (!settled) { settled = true; try { proc.kill('SIGKILL'); } catch {} reject(new Error('yt-dlp timed out.')); } }, timeoutMs);
    proc.stdout.on('data', chunk => {
      if (settled) return;
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length > YTDLP_STDOUT_MAX_BYTES) { settled = true; clearTimeout(timer); try { proc.kill('SIGKILL'); } catch {} reject(new Error('yt-dlp returned more data than expected.')); }
    });
    proc.stderr.on('data', chunk => { if (stderr.length < YTDLP_STDERR_MAX_BYTES) stderr = Buffer.concat([stderr, chunk.subarray(0, YTDLP_STDERR_MAX_BYTES - stderr.length)]); });
    proc.on('error', error => { if (settled) return; settled = true; clearTimeout(timer); reject(new Error(`Could not start yt-dlp: ${error.message}`)); });
    proc.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) { reject(new Error(stderr.toString('utf8').trim() || `yt-dlp exited with code ${code}.`)); return; }
      try { resolve(JSON.parse(stdout.toString('utf8'))); }
      catch { reject(new Error('yt-dlp returned data that could not be read.')); }
    });
  });
}

// M9: recover a corrupt downloads.json from its backup before the engine loads it.
// Returns { recovered, reset }: reset means both files were unusable and the
// corrupt file was quarantined so the app can start with an empty history.
function validHistoryShape(raw) {
  try {
    const state = JSON.parse(raw);
    return Boolean(state && typeof state === 'object' && !Array.isArray(state)
      && Array.isArray(state.downloads)
      && (!state.settings || (typeof state.settings === 'object' && !Array.isArray(state.settings))));
  } catch { return false; }
}
async function recoverDownloadHistory(dataDirectory) {
  const statePath = require('node:path').join(dataDirectory, 'downloads.json');
  const backupPath = `${statePath}.bak`;
  let raw;
  try { raw = await nodeFsPromises.readFile(statePath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { recovered: false, reset: false };
    // Unreadable state file: fall through to backup/quarantine below.
    raw = null;
  }
  if (raw !== null && validHistoryShape(raw)) {
    // Refresh the backup only from a valid, non-empty history: a valid but
    // empty file must not destroy a good backup.
    const downloads = JSON.parse(raw).downloads;
    if (downloads.length) await nodeFsPromises.copyFile(statePath, backupPath).catch(() => {});
    return { recovered: false, reset: false };
  }
  try {
    const backup = await nodeFsPromises.readFile(backupPath, 'utf8');
    if (validHistoryShape(backup)) {
      await nodeFsPromises.copyFile(backupPath, statePath);
      return { recovered: true, reset: false };
    }
  } catch { /* Backup is missing or corrupt too; quarantine below. */ }
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  await nodeFsPromises.rename(statePath, `${statePath}.corrupt-${stamp}`).catch(() => {});
  return { recovered: false, reset: true };
}

const path = require('node:path');
const {showProgress,needsCloseChoice,shouldCancelReviewOnClose}=require('./progress-window.cjs');

if (process.argv.includes('--native-host')) {
  require('../integration/native-host.cjs').runNativeHost();
} else {
  const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Tray, Menu, nativeImage, Notification } = require('electron');
  app.setName('ST Download Manager');
  // M9: history/settings live in the OS user-data folder (AppData on Windows),
  // not in a dot-folder under the home directory.
  const sharedDataDirectory = app.getPath('userData');
  require('node:fs').mkdirSync(sharedDataDirectory, {recursive:true});
  const locked = app.requestSingleInstanceLock();
  let window, engine, bridge, tray, quitting = false;
  const progressWindows = new Map();
  const progressWindowSizes = new WeakMap();
  if (!locked) app.quit();
  else {
    app.on('second-instance', (_event, argv) => { if (!argv.includes('--browser-download')) { window?.show(); window?.focus(); } });
    app.whenReady().then(async () => {
      // Themed in-app message dialogs: every main-process popup is shown
      // by the renderer (queued until it is ready) instead of a native
      // OS box. Only the fatal could-not-start error below stays native,
      // because then no window/renderer may exist to draw anything.
      const messageDialogs = require('./message-dialog.cjs').createMessageDialogService({
        ipcMain,
        getMainWindow: () => window,
        resolveWindow: event => [window, ...progressWindows.values()]
          .find(w => w && !w.isDestroyed() && event.senderFrame === w.webContents.mainFrame) || null
      });
      const showMessage = (options, targetWindow) => messageDialogs.show(options, targetWindow);
      const showError = (title, message) => { showMessage({ type: 'error', title, message, buttons: ['OK'], defaultId: 0, cancelId: 0 }).catch(() => {}); };
      const fs = require('node:fs/promises');
      const history = path.join(sharedDataDirectory, 'downloads.json');
      try {
        await fs.copyFile(path.join(app.getPath('appData'), 'ST Download Manager', 'downloads.json'), history, require('node:fs').constants.COPYFILE_EXCL);
      } catch (error) { if (!['ENOENT','EEXIST'].includes(error.code)) throw error; }
      // One-time migration from the old home-folder location, then M9 recovery.
      try {
        await fs.copyFile(path.join(app.getPath('home'), '.ST Download Manager', 'downloads.json'), history, require('node:fs').constants.COPYFILE_EXCL);
      } catch (error) { if (!['ENOENT','EEXIST'].includes(error.code)) throw error; }
      let historyRecovery = { recovered: false, reset: false };
      try { historyRecovery = await recoverDownloadHistory(sharedDataDirectory); }
      catch (error) { showError('Download history could not be read', error.message); }
      if (historyRecovery.reset) showError('Download history was damaged', 'The saved download list was damaged and could not be repaired, so it was quarantined and the app started with an empty list. Your downloaded files were not touched.');
      const { DownloadEngine } = await import('../core/engine.mjs');
      const { startBridge } = await import('../core/bridge.mjs');
      engine = await new DownloadEngine({ dataDirectory: app.getPath('userData'), downloadDirectory: app.getPath('downloads') }).init();
      let desktopReady;
      const readyForDownloads = new Promise(resolve => { desktopReady = resolve; });
      try { bridge = await startBridge(engine, { dataDirectory: app.getPath('userData'), version: app.getVersion(), onDownload: async payload => {
        await readyForDownloads;
        const reviewOnly = payload.startNow !== true && engine.settings.confirmBrowserDownloads;
        const ids = await engine.add({ ...payload, reviewOnly, reuseActive: true });
        await handlers.openProgress({ id: ids[0] });
        return ids;
      } }); }
      catch (error) { showError('Browser connection unavailable', error.message); }
      const root = path.join(__dirname, '..');
      const appIconPath = path.join(root, 'assets', 'app-icon.png');
      let integrationRoot = app.isPackaged ? path.join(sharedDataDirectory, 'BrowserIntegration') : root;
      let integrationError = '';
      let connectedBrowsers = [], connectionError = '', integrationDialogOpen = false;
      // Browser integration must never block startup (v0.1.7 crashed for every
      // Windows user when prepareNativeHost threw). Any failure here degrades
      // integration only; the app still opens and downloads still work.
      const integrationSetup = await require('./browser-registration.cjs').attemptIntegrationSetup(async () => {
      if (app.isPackaged) {
        const fs = require('node:fs/promises');
        await fs.mkdir(integrationRoot, { recursive: true });
        // Extensions must be real files on disk, not paths inside the application's ASAR.
        await require('./resource-copy.cjs').updateExtensionFolder(path.join(process.resourcesPath, 'browser', 'extension'), path.join(integrationRoot, 'extension'));
        await fs.cp(path.join(process.resourcesPath, 'browser', 'integration'), path.join(integrationRoot, 'integration'), {
          recursive: true,
          // The native launcher may be running this very startup. Windows locks
          // executable files: do not overwrite an already identical connector.
          filter: require('./resource-copy.cjs').copyIfChanged
        });
        const quoteBatch = value => String(value).replaceAll('%', '%%');
        await fs.writeFile(path.join(integrationRoot, 'integration', 'native-host.cmd'),
          `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${quoteBatch(app.getPath('exe'))}" "%~dp0native-host.cjs"\r\n`);
      }
      // Use the bundled runtime even in development; browsers need not inherit Node's PATH.
      if (!app.isPackaged) {
        const fs = require('node:fs/promises');
        await fs.writeFile(path.join(integrationRoot, 'integration', 'native-host.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${app.getPath('exe').replaceAll('%', '%%')}" "%~dp0native-host.cjs"\r\n`);
      }
      await require('./browser-registration.cjs').prepareNativeHost(integrationRoot, app.getPath('exe'));
      // Keep the browser intent in the launch configuration as well as the
      // connector. This lets an upgraded desktop repair an older connector
      // before that connector has been replaced on disk.
      await require('node:fs/promises').writeFile(path.join(integrationRoot, 'integration', 'desktop-launch.json'), JSON.stringify({executable:app.getPath('exe'),version:app.getVersion(),bridgeConfigPath:path.join(sharedDataDirectory,'bridge.json'),args:app.isPackaged ? ['--browser-download'] : [root,'--browser-download']}));
      });
      if (!integrationSetup.ok) {
        integrationError = integrationSetup.error; connectionError = integrationError;
        showMessage({ type: 'warning', title: 'Browser integration unavailable', message: 'ST Download Manager started, but browser integration could not be set up.', detail: `${integrationError}\n\nDownloads in the app still work. You can retry from Browser Integration.`, buttons: ['OK'], defaultId: 0, cancelId: 0 }).catch(() => {});
      }
      let connectPromise = null;
      const connectBrowsers = () => {
        // Single-flight: renderer poll + main poll + dialog open must not
        // run concurrent scans writing the same native-host manifests.
        if (!connectPromise) {
          connectPromise = (async () => {
            try {
              connectedBrowsers = await require('./browser-registration.cjs').connectInstalledBrowsers({ dataDirectory: app.getPath('userData'), integrationRoot });
              const scanErrors = connectedBrowsers.errors || [];
              connectionError = [integrationError, ...scanErrors.map(e => `${e.browser}: ${e.error}`)].filter(Boolean).join(' ');
            } catch (error) { connectionError = integrationError ? `${integrationError} ${error.message}` : error.message; }
          })().finally(() => { connectPromise = null; });
        }
        return connectPromise;
      };
      await connectBrowsers();
      // H10: only poll installed browsers while the integration dialog is open;
      // the renderer reports that state via downloader:integrationActive.
      const browserScan = setInterval(() => { if (integrationDialogOpen) connectBrowsers(); }, 15000);
      browserScan.unref();
      const integration = async () => { await connectBrowsers(); return integrationInfo(); };
      const integrationInfo = () => ({ port: bridge?.port || null, connectedBrowsers, connectionError, extensionName: 'ST Download Manager Integration', extensionVersion: app.getVersion(), extensionPath: path.join(integrationRoot, 'extension'), integrationPath: path.join(integrationRoot, 'integration'), packaged: app.isPackaged, executable: app.getPath('exe') });
      const snapshot = () => ({ ...engine.snapshot(), version: app.getVersion(), integration: integrationInfo() });
      // One updater only — the safe hand-rolled controller in
      // desktop/updater.cjs (no electron-updater path exists).
      const { createSafeUpdateController } = require('./updater.cjs');
      const updateController = createSafeUpdateController({ app, messageBox: options => showMessage(options), shell, spawn: require('node:child_process').spawn, activeDownloadCount: () => engine.downloads.filter(d => ['downloading', 'connecting'].includes(d.status)).length, notify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show(); } });
      const { powerSaveBlocker } = require('electron');
      let activeSleepBlockerId = null;
      let preventSleepWanted = false;
      // The blocker runs only while a download is actually active, matching
      // the "Prevent PC from sleeping during downloads" label.
      const updateSleepBlocker = () => {
        const active = engine.downloads.some(d => ['downloading', 'connecting', 'assembling'].includes(d.status));
        if (preventSleepWanted && active && activeSleepBlockerId === null) activeSleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        if ((!preventSleepWanted || !active) && activeSleepBlockerId !== null) { powerSaveBlocker.stop(activeSleepBlockerId); activeSleepBlockerId = null; }
      };
      // C3: accept a bare path string or { filePath }; the resolved file must
      // belong to a download in this app or sit inside its download folder.
      const resolveDownloadFile = data => {
        const filePath = typeof data === 'string' ? data : data?.filePath;
        if (typeof filePath !== 'string' || !filePath) throw new Error('Choose a downloaded file first.');
        const resolved = path.resolve(filePath);
        const roots = [engine.settings.defaultDirectory, app.getPath('downloads')].filter(Boolean).map(p => path.resolve(p));
        const known = engine.downloads.some(d => (d.path && path.resolve(d.path) === resolved) || (d.directory && path.resolve(d.directory) === path.dirname(resolved)));
        const inside = roots.some(root => resolved === root || resolved.startsWith(root + path.sep));
        if (!known && !inside) throw new Error('That file is outside the download folder.');
        if (!nodeFs.existsSync(resolved) || !nodeFs.statSync(resolved).isFile()) throw new Error('File not found on disk.');
        return resolved;
      };
      const handlers = {
        snapshot,
        openProgress: async ({id}) => {
          const d=engine.downloads.find(d=>d.id===id); if(!d)throw new Error('Download not found.');
          if(progressWindows.has(id)){showProgress(progressWindows.get(id), { focus: false });return;}
          const progress=new BrowserWindow({width:580,height:500,minWidth:540,minHeight:460,title:d.filename,icon:appIconPath,backgroundColor:'#0f172a',autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
          progress.setMenu(null);progressWindows.set(id,progress);progressWindowSizes.set(progress,{expanded:{width:580,height:500}});
          if(d.status==='complete'){progress.setMinimumSize(470,270);progress.setSize(480,280);progress.setTitle('Download complete');}
          progress.on('closed',()=>progressWindows.delete(id));
          progress.on('close',event=>{
            if(progress.__closeApproved)return;
            const current=engine.downloads.find(item=>item.id===id);
            if(shouldCancelReviewOnClose(current)){
              // Closing an unstarted confirmation dismisses the review.
              engine.action(id,'remove').catch(()=>{});
              return;
            }
            if(!needsCloseChoice(current))return;
            event.preventDefault();
            showMessage({type:'question',title:'Close download window?',message:'This download is not finished.',detail:'Keep downloading in the background, cancel the download, or stay in this window?',buttons:['Keep downloading','Cancel download','Stay'],defaultId:0,cancelId:2},progress).then(async result=>{
              if(result.response===2)return;
              if(result.response===1)await engine.action(id,'cancel').catch(()=>{});
              progress.__closeApproved=true;
              progress.close();
            }).catch(()=>{});
          });
          progress.webContents.setWindowOpenHandler(()=>({action:'deny'}));
          progress.webContents.on('will-navigate',event=>event.preventDefault());
          await progress.loadFile(path.join(root,'renderer','index.html'),{query:{progress:id}});
          showProgress(progress, { focus: true });
        },
        // C1+C2+H7: returns a structured result; the renderer renders the
        // three states distinctly (update / up to date / could-not-check).
        checkForUpdates: async () => updateController.check({ manual: true }),
        installUpdateNow: async ({ downloadUrl, fileName } = {}) => updateController.installUpdate({ downloadUrl, fileName, onProgress: (received, total) => { if (window && !window.isDestroyed()) window.webContents.send('downloader:update-progress', { received, total }); } }),
        integrationActive: async ({ open } = {}) => {
          integrationDialogOpen = open === true;
          if (integrationDialogOpen) { try { await connectBrowsers(); } catch (error) { connectionError = error.message; } }
          return { open: integrationDialogOpen };
        },
      add: data => engine.add(data),
        review: data => engine.reviewDownload(data),
        action: async ({ id, action }) => {
          const d = engine.downloads.find(d => d.id === id);
          if (!d) throw new Error('Download not found.');
          if (action === 'open') {
            if (d.status !== 'complete' || !d.path) throw new Error('This download has not finished.');
            // Opening a potentially executable file always requires an explicit user action.
            const result = await shell.openPath(d.path); if (result) throw new Error(result);
          } else if (action === 'openWith') {
            if (process.platform !== 'win32') throw new Error('“Open with” is only available on Windows.');
            if (d.status !== 'complete' || !d.path) throw new Error('This download has not finished.');
            await new Promise((resolve,reject)=>require('node:child_process').execFile(path.join(process.env.SystemRoot||'C:\\Windows','System32','OpenWith.exe'),[d.path],{windowsHide:true},error=>error?reject(new Error('No application was chosen to open this file.')):resolve()));
          } else if (action === 'reveal') {
            if (d.path && nodeFs.existsSync(d.path)) shell.showItemInFolder(d.path);
            else if (d.directory && nodeFs.existsSync(d.directory)) { const error = await shell.openPath(d.directory); if (error) throw new Error(error); }
            else throw new Error('The downloaded file and its folder were not found on disk.');
          }
          else return engine.action(id, action);

        },
        // C3: open / reveal / checksum. The file must be a real download of this
        // app (or inside its download folder) — never an arbitrary path.
        openFile: async data => { const resolved = resolveDownloadFile(data); const error = await shell.openPath(resolved); if (error) throw new Error(error); return true; },
        revealFile: async data => { const resolved = resolveDownloadFile(data); shell.showItemInFolder(resolved); return true; },
        computeHash: async data => {
          const filePath = typeof data === 'string' ? data : data?.filePath;
          const algorithm = typeof data === 'object' && data ? data.algorithm : undefined;
          if (!HASH_ALGORITHMS.has(algorithm || 'sha256')) throw new Error('Choose sha256, sha1, or md5.');
          const resolved = resolveDownloadFile(filePath);
          return new Promise((resolve, reject) => {
            const hash = nodeCrypto.createHash(algorithm || 'sha256');
            const stream = nodeFs.createReadStream(resolved);
            stream.on('data', chunk => hash.update(chunk));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', reject);
          });
        },
        // H4: yt-dlp lookups, sender-checked by the ipcMain loop below.
        fetchResolutions: async videoUrl => {
          const url = validateVideoUrl(videoUrl);
          const data = await runYtDlpJson(ytDlpExecutable(app), ['--dump-single-json', '--no-playlist', url], { timeoutMs: 30000 });
          const formats = [{ id: 'audio', label: 'Audio Only (MP3)', isAudio: true }];
          const seen = new Set();
          const heights = [...new Set((data.formats || []).map(f => f.height || 0).filter(h => h >= 144))].sort((a, b) => b - a);
          for (const h of heights) {
            if (!seen.has(h)) { seen.add(h); formats.push({ id: `height:${h}`, label: `${h}p Video`, isAudio: false }); }
          }
          return { ok: true, title: data.title, formats };
        },
        fetchPlaylist: async playlistUrl => {
          const url = validateVideoUrl(playlistUrl);
          const data = await runYtDlpJson(ytDlpExecutable(app), ['--flat-playlist', '--dump-single-json', url], { timeoutMs: 60000 });
          const items = [];
          (data.entries || []).forEach((e, idx) => {
            if (e && (e.url || e.id)) {
              const vUrl = e.url ? (e.url.startsWith('http') ? e.url : `https://www.youtube.com/watch?v=${e.url}`) : (`https://www.youtube.com/watch?v=${e.id}`);
              items.push({ index: idx + 1, title: e.title || (`Video #${idx + 1}`), url: vUrl });
            }
          });
          return { ok: true, title: data.title || 'YouTube Playlist', items };
        },
        // H8: prevent-sleep, wired from the Options dialog via preload.
        powerManagement: data => {
          preventSleepWanted = Boolean(typeof data === 'object' && data ? data.preventSleep : undefined);
          updateSleepBlocker();
          return { active: activeSleepBlockerId !== null };
        },
        settings: async data => {
          const result = await engine.updateSettings(data);
          if (data && typeof data.startWithWindows === 'boolean' && app.isPackaged) {
            try { app.setLoginItemSettings({ openAtLogin: data.startWithWindows }); } catch { /* unsupported platform */ }
          }
          return result;
        },
        chooseDirectory: async (_data, senderWindow) => {
          const result = await dialog.showOpenDialog(senderWindow || window, { properties: ['openDirectory', 'createDirectory'] });
          return result.canceled ? null : result.filePaths[0];
        },
        clipboard: () => clipboard.readText(),
        integration
      };
      handlers.registerBrowser = data => require('./browser-registration.cjs').registerBrowser(data, { dataDirectory: app.getPath('userData'), integrationRoot });
      handlers.browserSetup = async ({ action, browser } = {}) => {
        if (action === 'open') return require('./browser-setup.cjs').openExtensions(browser);
        if (action === 'copy') { clipboard.writeText(path.join(integrationRoot, 'extension')); return; }
        if (action === 'folder') {
          const error = await shell.openPath(path.join(integrationRoot, 'extension'));
          if (error) throw new Error(error);
          return;
        }
        throw new Error('Unknown browser setup action.');
      };
      for (const [name, handler] of Object.entries(handlers))
ipcMain.handle(`downloader:${name}`, (event, data) => {
        if (![window,...progressWindows.values()].some(w=>!w.isDestroyed()&&event.senderFrame===w.webContents.mainFrame)) throw new Error('Untrusted renderer.');
        return handler(data, BrowserWindow.fromWebContents(event.sender));
      });
      ipcMain.handle('downloader:closeProgress',event=>{for(const progress of progressWindows.values())if(event.senderFrame===progress.webContents.mainFrame){progress.close();break;}});
      ipcMain.handle('downloader:resizeProgress',(event,{expanded}={})=>{for(const progress of progressWindows.values())if(event.senderFrame===progress.webContents.mainFrame){const remembered=progressWindowSizes.get(progress)||{expanded:{width:580,height:500}},[width,height]=progress.getSize();if(expanded){progress.setMinimumSize(540,440);progress.setSize(Math.max(540,remembered.expanded.width),Math.max(440,remembered.expanded.height),true);}else{if(height>360)remembered.expanded={width,height};progressWindowSizes.set(progress,remembered);progress.setMinimumSize(540,325);progress.setSize(Math.max(540,width),340,true);}return;}});
      window = new BrowserWindow({ show: !process.argv.includes('--browser-download'), width: 805, height: 465, minWidth: 760, minHeight: 450,
        title: 'ST Download Manager', icon: appIconPath, backgroundColor: '#0f172a', autoHideMenuBar: false,
        webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      await window.loadFile(path.join(root, 'renderer', 'index.html'));
      desktopReady();
      const command = name => () => window.webContents.send('downloader:command', name);
      const dismissBrowserIntegration = () => {
        if (!window.isDestroyed()) window.webContents.send('downloader:command', 'dismissBrowserIntegration');
      };
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'Tasks', submenu: [ { label: 'Add new download…', accelerator: 'CmdOrCtrl+N', click: command('add') }, { label: 'Add batch download from clipboard', click: command('paste') }, { type: 'separator' },
          { label: 'Export', submenu: [{ label: 'To text file…', click: async () => {
            const result = await dialog.showSaveDialog(window, { defaultPath: 'downloads.txt', filters: [{ name: 'URL list', extensions: ['txt'] }] });
            if (result.canceled) return;
            try { await require('node:fs/promises').writeFile(result.filePath, engine.downloads.map(d => d.url).join('\r\n'), 'utf8'); } catch (e) { showError('Could not export downloads', e.message); }
          } }] },
          { label: 'Import', submenu: [{ label: 'From text file…', click: async () => {
            const result = await dialog.showOpenDialog(window, { filters: [{ name: 'URL list', extensions: ['txt'] }], properties: ['openFile'] });
            if (result.canceled) return;
            try {
              const fs = require('node:fs/promises');
              if ((await fs.stat(result.filePaths[0])).size > 2 * 1024 * 1024) throw new Error('URL list must be smaller than 2 MiB.');
              const urls = (await fs.readFile(result.filePaths[0], 'utf8')).split(/\r?\n/).map(u => u.trim()).filter(Boolean);
              await engine.add({ urls, queueOnly: true });
              await showMessage({ type: 'info', title: 'Import downloads', message: `Imported ${urls.length} downloads.`, detail: 'The imported downloads are paused. Select Start Queue to begin.', buttons: ['OK'], defaultId: 0, cancelId: 0 });
            } catch (e) { showError('Could not import downloads', e.message); }
          } }] },
          { type: 'separator' }, { label: 'Exit', click: () => app.quit() } ] },
        { label: 'File', submenu: [ { label: 'Download properties…', click: command('details') }, { label: 'Remove selected', accelerator: 'Delete', click: command('remove') }, { label: 'Remove completed downloads', click: command('removeCompleted') } ] },
        { label: 'Downloads', submenu: [ { label: 'Pause all', click: command('pauseAll') }, { label: 'Stop all', click: command('stopAll') }, { type: 'separator' }, { label: 'Delete all completed', click: command('removeCompleted') }, { type: 'separator' }, { label: 'Find', accelerator: 'CmdOrCtrl+F', click: command('find') }, { type: 'separator' }, { label: 'Scheduler…', click: command('scheduler') }, { label: 'Start queue', click: command('resumeAll') }, { label: 'Stop queue', click: command('pauseAll') }, { label: 'Speed limiter…', click: command('settings') }, { type: 'separator' }, { label: 'Options…', click: command('settings') } ] },
        { label: 'View', submenu: [ { label: 'All downloads', click: command('all') }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' } ] },
                    { label: "Help", submenu: [
          { label: "Check for updates…", click: command("checkUpdates") },
          { type: "separator" },
          { label: "Browser integration…", click: command("integration") },
          { label: "About ST Download Manager", click: command("about") }
        ] }
      ]));      const broadcastSnapshot = () => {
        const snap = snapshot();
        if (window && !window.isDestroyed()) {
          window.webContents.send('downloader:change', snap);
        }
        for (const prog of progressWindows.values()) {
          if (prog && !prog.isDestroyed()) {
            prog.webContents.send('downloader:change', snap);
          }
        }
      };

      updateController.start?.();

      engine.on('change', () => {
        updateSleepBlocker();
        broadcastSnapshot();
      });
      if (engine.settings.startWithWindows && app.isPackaged) {
        try { app.setLoginItemSettings({ openAtLogin: true }); } catch { /* unsupported platform */ }
      }
      if (process.argv.includes('--browser-setup')) {
        window.show();
        window.webContents.send('downloader:command', 'integration');
      }

      engine.on('complete', d => {
        const progress=progressWindows.get(d.id);
        if(progress&&!progress.isDestroyed()){if (engine.settings && engine.settings.hideCompletionDialog === true) {
          progress.close();
        } else {
          progress.setMinimumSize(460, 260);
          progress.setSize(480, 270);
          progress.center();
          progress.setTitle('Download complete');
        }}
        if (engine.settings.notifyOnComplete && Notification.isSupported()) new Notification({ title: 'Download complete', body: d.filename }).show();
        if (engine.settings.revealOnComplete && d.path) shell.showItemInFolder(d.path);
      });
      const icon = nativeImage.createFromPath(appIconPath).resize({width:16,height:16});
      tray = new Tray(icon);
      tray.setToolTip('ST Download Manager');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Show downloads', click: () => window.show() }, { label: 'Quit', click: () => app.quit() }]));
      tray.on('double-click', () => window.show());
      window.on('minimize', dismissBrowserIntegration);
      window.on('close', event => { if (!quitting) { event.preventDefault(); dismissBrowserIntegration(); window.hide(); } });
      app.on('activate', () => window.show());
    }).catch(error => { /* Fatal startup failure: no window/renderer may exist to draw the themed dialog, and the app is quitting — this is the only native error box left. */ dialog.showErrorBox('ST Download Manager could not start', error.stack || error.message); quitting = true; app.quit(); });
    app.on('before-quit', event => {
      if (quitting) return;
      event.preventDefault(); quitting = true;
      Promise.resolve().then(() => bridge?.close()).then(() => engine?.close()).catch(error => process.stderr.write(`${error.message}\n`)).finally(() => app.quit());
    });
  }
}

