import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// v0.1.14 Task A: every popup the app draws must match the software UI.
// No native confirm/alert/prompt in the renderer and no native
// message/error boxes in the main process — except the one fatal
// could-not-start box, where no window/renderer may exist to draw the
// themed dialog and the app is quitting. OS surfaces that cannot be
// themed (folder/file pickers, tray + application menus, Windows
// notifications, the Windows Open-with chooser) are not message boxes
// and stay as they are.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

async function shippedFiles(dir) {
  const out = [];
  for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await shippedFiles(rel));
    else if (/\.(?:js|cjs|mjs|html)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(rel);
  }
  return out;
}

test('no native popup call sites remain in shipped code (one fatal allowlist)', async () => {
  const files = [
    ...await shippedFiles('renderer'),
    ...await shippedFiles('desktop'),
    ...await shippedFiles('extension'),
    ...await shippedFiles('core'),
    'integration/native-host.cjs'
  ];
  // confirmDialog / promptPlaylistVideos / showMessageDialog must not match.
  const nativePopup = /(?<![\w$.])(?:window\s*\.\s*)?(?:alert|confirm|prompt)\s*\(|\.\s*showMessageBox\s*\(|\.\s*showErrorBox\s*\(/;
  const offenders = [];
  let fatalAllowlisted = 0;
  for (const rel of files) {
    const lines = (await fs.readFile(path.join(root, rel), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      if (!nativePopup.test(line)) return;
      if (rel === 'desktop/main.cjs' && line.includes("showErrorBox('ST Download Manager could not start'")) {
        fatalAllowlisted++;
        return;
      }
      offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `native popups remain:\n${offenders.join('\n')}`);
  assert.equal(fatalAllowlisted, 1, 'exactly the fatal could-not-start error box is allowlisted');
});

test('themed message dialog markup reuses the existing dialog classes', async () => {
  const html = await fs.readFile(path.join(root, 'renderer/index.html'), 'utf8');
  assert.match(html, /<dialog id="message-dialog" class="message-dialog"/);
  assert.match(html, /class="dialog-title"><strong id="message-dialog-title"/);
  assert.match(html, /class="dialog-body message-dialog-body"/);
  assert.match(html, /class="dialog-footer message-dialog-footer" id="message-dialog-footer"/);
  const app = await fs.readFile(path.join(root, 'renderer/app.js'), 'utf8');
  assert.match(app, /window\.confirmDialog = async/);
  assert.match(app, /window\.showMessageDialog = showMessageDialog/);
  // Row context menu is themed with the UI variables, not a fixed dark box.
  assert.ok(!app.includes('#1e1e1e') && !app.includes('#0078d4'), 'context menu must not hardcode a dark surface');
  assert.match(app, /download-context-menu/);
  const css = await fs.readFile(path.join(root, 'renderer/styles.css'), 'utf8');
  assert.match(css, /\.download-context-menu \{[^}]*background: var\(--bg-window\)/);
  assert.match(css, /\.message-dialog-message \{[^}]*color: var\(--text-main\)/);
});

/* ---------- main-process IPC dialog service ---------- */

function fakeWindow() {
  const listeners = new Map();
  const contents = {
    sent: [],
    mainFrame: {},
    isDestroyed: () => false,
    send(channel, payload) { this.sent.push({ channel, payload }); },
    once(name, fn) { listeners.set(name, fn); },
    on(name, fn) { listeners.set(name, fn); },
    emit(name) { listeners.get(name)?.(); }
  };
  return {
    webContents: contents,
    visible: true,
    shown: 0,
    isDestroyed: () => false,
    isVisible() { return this.visible; },
    show() { this.visible = true; this.shown++; },
    focus() {},
    once(name, fn) { listeners.set(`win:${name}`, fn); },
    emitClosed() { listeners.get('win:closed')?.(); }
  };
}

function makeService(mainWindow) {
  const { createMessageDialogService } = require('../desktop/message-dialog.cjs');
  const handlers = {};
  const ipcMain = {
    handle: (channel, fn) => { handlers[channel] = fn; },
    on: (channel, fn) => { handlers[channel] = fn; }
  };
  const service = createMessageDialogService({
    ipcMain,
    getMainWindow: () => mainWindow,
    resolveWindow: event => event.window || null
  });
  const ready = win => handlers['downloader:message-dialog-ready']({ window: win, sender: win.webContents });
  const answer = (win, id, response) =>
    handlers['downloader:message-dialog-result']({ sender: win.webContents }, { id, response });
  return { service, ready, answer };
}

test('startup messages queue until the main renderer is ready, then flush in order', async () => {
  const main = fakeWindow();
  const { service, ready, answer } = makeService(main);
  const first = service.show({ type: 'error', title: 'Download history was damaged', message: 'x', buttons: ['OK'] });
  const second = service.show({ type: 'warning', title: 'Browser integration unavailable', message: 'y', buttons: ['OK'] });
  assert.equal(main.webContents.sent.length, 0, 'nothing sent before a renderer exists');
  await ready(main);
  assert.equal(main.webContents.sent.length, 2, 'both queued messages flushed');
  assert.equal(main.webContents.sent[0].payload.options.title, 'Download history was damaged');
  answer(main, main.webContents.sent[0].payload.id, 0);
  answer(main, main.webContents.sent[1].payload.id, 0);
  assert.deepEqual(await first, { response: 0 });
  assert.deepEqual(await second, { response: 0 });
});

test('progress-window close choice is delivered to that window; a dead renderer answers Stay', async () => {
  const main = fakeWindow();
  const progress = fakeWindow();
  const { service, ready, answer } = makeService(main);
  await ready(main);
  await ready(progress);
  const choice = service.show(
    { type: 'question', title: 'Close download window?', message: 'This download is not finished.', buttons: ['Keep downloading', 'Cancel download', 'Stay'], defaultId: 0, cancelId: 2 },
    progress
  );
  assert.equal(main.webContents.sent.length, 0, 'main window is not asked');
  assert.equal(progress.webContents.sent.length, 1, 'progress window is asked');
  // A result from the wrong sender is ignored.
  answer(main, progress.webContents.sent[0].payload.id, 1);
  answer(progress, progress.webContents.sent[0].payload.id, 2);
  assert.deepEqual(await choice, { response: 2 });

  // Renderer destroyed before answering: safe default, never a hang.
  const orphaned = service.show(
    { type: 'question', title: 'Close download window?', message: 'x', buttons: ['Keep downloading', 'Cancel download', 'Stay'], defaultId: 0, cancelId: 2 },
    progress
  );
  progress.webContents.emit('destroyed');
  assert.deepEqual(await orphaned, { response: 2 }, 'destroyed renderer resolves to Stay');
});

test('a dialog for a hidden (tray) main window surfaces the window instead of waiting unseen', async () => {
  const main = fakeWindow();
  main.visible = false;
  const { service, ready, answer } = makeService(main);
  await ready(main);
  const prompt = service.show({ type: 'info', title: 'Update available', message: 'x', buttons: ['Download update', 'Later'], defaultId: 0, cancelId: 1 });
  assert.equal(main.shown, 1, 'hidden window is shown for the updater prompt');
  answer(main, main.webContents.sent[0].payload.id, 1);
  assert.deepEqual(await prompt, { response: 1 });
});

test('updater prompts go through the injected in-app messageBox', async () => {
  const { createSafeUpdateController } = require('../desktop/updater.cjs');
  const seen = [];
  const controller = createSafeUpdateController({
    app: { isPackaged: true, getVersion: () => '0.1.13', getPath: () => '/tmp', quit() {} },
    messageBox: async options => { seen.push(options); return { response: options.cancelId }; },
    spawn: () => ({ unref() {} }),
    fetchImpl: async () => { throw new Error('offline'); }
  });
  await controller.promptForAvailableUpdate({ tag: 'v0.1.14' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].title, 'Update available');
  assert.deepEqual(seen[0].buttons, ['Download update', 'Later']);
  assert.equal(seen[0].cancelId, 1, 'Later is the safe/cancel choice');
});
