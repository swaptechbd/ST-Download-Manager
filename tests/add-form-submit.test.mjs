import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Regression test for the v0.1.12 "chosenFormat is not defined" breakage:
// the YouTube-picker fix read/wrote an undeclared `chosenFormat` variable in
// the add-form submit handler, so EVERY normal (non-YouTube) download start
// threw a ReferenceError and nothing downloaded. The suite never exercised
// this handler. Here we extract the real handler from renderer/app.js and
// execute it in strict mode with stubbed DOM/IPC, for each user flow.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadSubmitHandler() {
  const app = await fs.readFile(path.join(root, 'renderer/app.js'), 'utf8');
  const start = app.indexOf("$('#add-form').addEventListener('submit',");
  assert.ok(start >= 0, 'add-form submit handler not found');
  const endMarker = "$('#choose-directory').addEventListener";
  const end = app.indexOf(endMarker, start);
  assert.ok(end > start, 'add-form submit handler end not found');
  const registration = app.slice(start, end).trim();
  assert.ok(registration.endsWith('});'), 'unexpected handler shape');
  // Turn `$('#add-form').addEventListener('submit', async event => {...});`
  // into a plain async function we can call with a fake event.
  const fnSource = registration
    .replace("$('#add-form').addEventListener('submit',", '')
    .replace(/\}\);\s*$/, '}');
  const factory = new Function(
    '$', 'window', 'document', 'expandWildcards', 'rememberInput', 'state',
    'call', 'pendingReviewId', 'setView', 'refresh', 'progressMode',
    'selectDownload', 'showDetails', 'renderDetails', 'showDialog', 'messageOf',
    `'use strict'; return (${fnSource});`,
  );
  return factory;
}

function makeHarness(factory, overrides = {}) {
  const elements = new Map();
  const el = (selector) => {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: '', hidden: false, disabled: false, checked: false,
        textContent: '', readOnly: false,
        close() { this.closed = true; },
        classList: { add() {}, remove() {} },
      });
    }
    return elements.get(selector);
  };
  const calls = [];
  const windowStub = {
    promptPlaylistVideos: async () => overrides.playlistResult ?? null,
    promptVideoQuality: async () => overrides.qualityResult ?? null,
    checkDuplicateDownload: () => overrides.duplicate ?? false,
    confirmDialog: async () => overrides.confirmResult ?? true,
    validateFilename: () => null,
  };
  const handler = factory(
    el,
    windowStub,
    { body: { classList: { add() {}, remove() {} } } },
    (text) => text.split('\n'),
    { checked: false, disabled: true },
    { settings: { categoryDirectories: {}, defaultDirectory: '' }, downloads: [] },
    async (command, data) => {
      calls.push({ command, data });
      if (command === 'add' || command === 'review') return ['download-1'];
      return {};
    },
    overrides.pendingReviewId ?? null,
    () => {},
    async () => {},
    false,
    () => {},
    () => {},
    () => {},
    () => {},
    (error) => String(error?.message || error),
  );
  const submit = async (url) => {
    el('#download-urls').value = url;
    el('#download-category').value = '';
    await handler({ preventDefault() {}, submitter: { dataset: {} } });
    return { calls, error: el('#add-error') };
  };
  return { submit, calls, el };
}

test('normal (non-YouTube) download starts: no chosenFormat ReferenceError', async () => {
  const factory = await loadSubmitHandler();
  const { submit } = makeHarness(factory);
  const { calls, error } = await submit('https://example.com/movie.mkv');
  assert.equal(error.hidden, true, `add-error shown: ${error.textContent}`);
  const add = calls.find((c) => c.command === 'add');
  assert.ok(add, `expected an add call, got ${JSON.stringify(calls)}`);
  assert.deepEqual(add.data.urls, ['https://example.com/movie.mkv']);
  assert.equal(add.data.youtubeFormat, undefined);
  assert.equal(add.data.outputFormat, undefined);
});

test('browser-intercepted review download starts via review call', async () => {
  const factory = await loadSubmitHandler();
  const { submit } = makeHarness(factory, { pendingReviewId: 'review-1' });
  const { calls, error } = await submit('https://cdn.example.com/file.mkv');
  assert.equal(error.hidden, true, `add-error shown: ${error.textContent}`);
  const review = calls.find((c) => c.command === 'review');
  assert.ok(review, `expected a review call, got ${JSON.stringify(calls)}`);
  assert.equal(review.data.id, 'review-1');
  assert.equal(review.data.youtubeFormat, undefined);
});

test('YouTube quality choice flows into youtubeFormat', async () => {
  const factory = await loadSubmitHandler();
  const { submit } = makeHarness(factory, {
    qualityResult: { format: 'height:720', isAudio: false },
  });
  const { calls, error } = await submit('https://www.youtube.com/watch?v=abc123');
  assert.equal(error.hidden, true, `add-error shown: ${error.textContent}`);
  const add = calls.find((c) => c.command === 'add');
  assert.ok(add);
  assert.equal(add.data.youtubeFormat, 'height:720');
});

test('YouTube audio choice sets audio format and mp3 output', async () => {
  const factory = await loadSubmitHandler();
  const { submit } = makeHarness(factory, {
    qualityResult: { format: null, isAudio: true },
  });
  const { calls } = await submit('https://youtu.be/abc123');
  const add = calls.find((c) => c.command === 'add');
  assert.ok(add);
  assert.equal(add.data.youtubeFormat, 'audio');
  assert.equal(add.data.outputFormat, 'mp3');
});

test('playlist choice expands urls and carries the format', async () => {
  const factory = await loadSubmitHandler();
  const { submit } = makeHarness(factory, {
    playlistResult: {
      urls: ['https://www.youtube.com/watch?v=one', 'https://www.youtube.com/watch?v=two'],
      format: 'height:480',
      isAudio: false,
    },
  });
  const { calls, error } = await submit('https://www.youtube.com/playlist?list=PL123');
  assert.equal(error.hidden, true, `add-error shown: ${error.textContent}`);
  const add = calls.find((c) => c.command === 'add');
  assert.ok(add);
  assert.deepEqual(add.data.urls, [
    'https://www.youtube.com/watch?v=one',
    'https://www.youtube.com/watch?v=two',
  ]);
  assert.equal(add.data.youtubeFormat, 'height:480');
});

test('duplicate confirm: cancel adds nothing, OK adds again', async () => {
  const factory = await loadSubmitHandler();
  const cancelled = makeHarness(factory, { duplicate: true, confirmResult: false });
  const first = await cancelled.submit('https://example.com/movie.mkv');
  assert.equal(first.calls.find((c) => c.command === 'add'), undefined);

  const confirmed = makeHarness(factory, { duplicate: true, confirmResult: true });
  const second = await confirmed.submit('https://example.com/movie.mkv');
  assert.ok(second.calls.find((c) => c.command === 'add'));
});

test('a YouTube choice does not leak into the next normal download', async () => {
  const factory = await loadSubmitHandler();
  const yt = makeHarness(factory, { qualityResult: { format: 'height:1080', isAudio: false } });
  await yt.submit('https://www.youtube.com/watch?v=abc123');
  const normal = makeHarness(factory);
  const { calls, error } = await normal.submit('https://example.com/movie.mkv');
  assert.equal(error.hidden, true, `add-error shown: ${error.textContent}`);
  const add = calls.find((c) => c.command === 'add');
  assert.ok(add);
  assert.equal(add.data.youtubeFormat, undefined);
});

test('duplicate check does not match the intercepted review item against itself', async () => {
  const app = await fs.readFile(path.join(root, 'renderer/app.js'), 'utf8');
  const start = app.indexOf('window.checkDuplicateDownload = function');
  assert.ok(start >= 0);
  const end = app.indexOf('\n  };', start);
  const fnSource = app.slice(start, end + 5);
  const load = (downloads, pendingReviewId) => {
    const windowStub = {};
    new Function('window', 'state', 'pendingReviewId', `'use strict'; ${fnSource}`)(
      windowStub, { downloads }, pendingReviewId,
    );
    return windowStub.checkDuplicateDownload;
  };
  const reviewItem = { id: 'review-1', url: 'https://cdn.example.com/movie.mkv', filename: 'movie.mkv', needsReview: true };
  // Starting the intercepted download itself: not a duplicate.
  assert.equal(load([reviewItem], 'review-1')('https://cdn.example.com/movie.mkv', 'movie.mkv'), false);
  // A genuinely separate existing download with the same URL: duplicate.
  assert.equal(load([reviewItem, { id: 'old-1', url: 'https://cdn.example.com/movie.mkv', filename: 'movie.mkv' }], 'review-1')('https://cdn.example.com/movie.mkv', ''), true);
  // Normal add with no review pending: duplicate still detected.
  assert.equal(load([{ id: 'old-1', url: 'https://example.com/a.zip', filename: 'a.zip' }], null)('https://example.com/a.zip', ''), true);
  assert.equal(load([], null)('https://example.com/a.zip', ''), false);
});
