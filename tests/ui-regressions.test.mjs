import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(root, rel), 'utf8');

test('checksum tab panel is a sibling of the other tab panels, not nested', async () => {
  const html = await read('renderer/index.html');
  const completion = html.indexOf('id="completion-panel"');
  const checksum = html.indexOf('id="checksum-panel"');
  assert.ok(completion >= 0 && checksum > completion);
  // The completion panel must close before the checksum panel opens;
  // nesting meant clicking Checksum hid its own parent and showed nothing.
  const between = html.slice(completion, checksum);
  assert.match(between, /<\/div>\s*<div $/,
    'completion-panel must be closed before checksum-panel opens');
  const app = await read('renderer/app.js');
  assert.match(app, /for \(const tab of \['status','speed','completion','checksum'\]\)/,
    'setDetailTab must switch the checksum tab too');
});

test('auto category values exist in the category select', async () => {
  const html = await read('renderer/index.html');
  const options = [...html.matchAll(/<select id="download-category">([\s\S]*?)<\/select>/g)][0][1];
  const values = [...options.matchAll(/<option(?: value="([^"]*)")?>([^<]*)<\/option>/g)]
    .map((m) => m[1] ?? m[2]);
  const app = await read('renderer/app.js');
  const assigned = [...app.matchAll(/\$\('#download-category'\)\.value = '([^']+)'/g)].map((m) => m[1]);
  assert.ok(assigned.length >= 5);
  for (const value of assigned) {
    assert.ok(values.includes(value),
      `auto category '${value}' is not one of the select options ${values.join(', ')}`);
  }
});

test('wildcard ranges keep direction and cap at 100 addresses', async () => {
  const app = await read('renderer/app.js');
  const fn = /function expandWildcards\(text\) \{([\s\S]*?)\n\}/.exec(app)[1];
  const expandWildcards = new Function('text', fn);
  assert.deepEqual(expandWildcards('https://x.test/f[3-1].zip'),
    ['https://x.test/f3.zip', 'https://x.test/f2.zip', 'https://x.test/f1.zip']);
  assert.deepEqual(expandWildcards('https://x.test/f[01-03].zip'),
    ['https://x.test/f01.zip', 'https://x.test/f02.zip', 'https://x.test/f03.zip']);
  assert.equal(expandWildcards('https://x.test/f[1-500].zip').length, 100);
});

test('product name is ST Download Manager on every visible surface', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.productName, 'ST Download Manager');
  assert.equal(pkg.build.productName, 'ST Download Manager');
  assert.equal(pkg.build.nsis.shortcutName, 'ST Download Manager');
  assert.equal(pkg.build.nsis.artifactName, 'ST.Download.Manager-Setup.exe');
  for (const rel of ['extension/manifest.json', 'extension/manifest.firefox.json']) {
    const manifest = JSON.parse(await read(rel));
    assert.equal(manifest.name, 'ST Download Manager Integration', rel);
    assert.match(manifest.description, /ST Download Manager/);
  }
  for (const rel of ['renderer/index.html', 'renderer/app.js', 'extension/popup.html',
    'extension/background.js', 'PRIVACY.md', 'docs/INSTALL.md', 'README.md']) {
    const src = await read(rel);
    assert.ok(!/awesome/i.test(src), `${rel} still shows the old product name`);
  }
  const helper = await read('build/browser-setup-helper.nsi');
  assert.match(helper, /Software\\STDownloadManager\\BrowserSetupOwners/);
  assert.match(helper, /STDownloadManagerOwned/);
});
