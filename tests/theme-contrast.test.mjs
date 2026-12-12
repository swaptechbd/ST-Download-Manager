import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(root, rel), 'utf8');

function luminance(hex) {
  const [r, g, b] = hex.replace('#', '').match(/../g).map((v) => {
    const c = parseInt(v, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
// Last declaration wins, mirroring the cascade for equal-specificity rules
// appended in the dark-theme section.
function darkRule(css, selector, property) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`html\\[data-theme="dark"\\][^{]*${escaped}[^{]*\\{([^}]*)\\}`, 'g');
  let value = null;
  for (const match of css.matchAll(re)) {
    const decl = new RegExp(`${property}\\s*:\\s*([^;!]+)`).exec(match[1]);
    if (decl) value = decl[1].trim();
  }
  return value;
}

test('dark connections table: dark background, readable text (no white-on-white)', async () => {
  const css = await read('renderer/styles.css');
  const scrollBg = darkRule(css, '.connections-scroll', 'background');
  assert.ok(scrollBg, 'dark .connections-scroll background override is required');
  assert.ok(luminance(scrollBg) < 0.05, `connections-scroll dark bg ${scrollBg} must be dark`);
  const tdColor = darkRule(css, '.connections-table td', 'color');
  assert.ok(tdColor, 'dark .connections-table td color override is required');
  const textHex = tdColor === 'var(--text-main)' ? '#f1f5f9' : tdColor;
  assert.ok(contrast(textHex, scrollBg) >= 4.5,
    `td text ${textHex} on ${scrollBg} contrast ${contrast(textHex, scrollBg).toFixed(2)} < 4.5`);
  const thBg = darkRule(css, '.connections-table th', 'background');
  assert.ok(thBg && luminance(thBg) < 0.05, 'dark connections header must be dark');
});

test('dark completed panel and progress surfaces are not hardcoded white', async () => {
  const css = await read('renderer/styles.css');
  for (const selector of ['.completed-panel', '.connections-scroll']) {
    const bg = darkRule(css, selector, 'background');
    assert.ok(bg && !/^#(fff|ffffff|f8fafc|f1f5f9)$/i.test(bg),
      `${selector} needs a dark background override, got ${bg}`);
  }
  const progressBg = darkRule(css, 'progress', 'background');
  assert.ok(progressBg && luminance(progressBg) < 0.2, 'dark progress track must not be light');
});

test('renderer inline styles use theme variables, not fixed dark-on-dark text', async () => {
  for (const rel of ['renderer/app.js', 'renderer/index.html']) {
    const src = await read(rel);
    assert.ok(!/color:\s*#(0f172a|475569|64748b|334155)\b/i.test(src),
      `${rel} still hardcodes dark text that is unreadable in dark theme`);
    assert.ok(!/background:\s*#(ffffff|f8fafc|f0f9ff)\b/i.test(src),
      `${rel} still hardcodes a light surface without a dark counterpart`);
  }
});

test('extension popup supports dark scheme with readable text', async () => {
  const css = await read('extension/popup.css');
  assert.match(css, /@media \(prefers-color-scheme:dark\)/);
  const dark = /@media \(prefers-color-scheme:dark\)\s*\{([\s\S]*?)\n\}/.exec(css)[1];
  const bg = /--bg:\s*(#[0-9a-f]{6})/i.exec(dark)[1];
  const text = /--text:\s*(#[0-9a-f]{6})/i.exec(dark)[1];
  assert.ok(contrast(text, bg) >= 4.5, `popup dark contrast ${contrast(text, bg).toFixed(2)} < 4.5`);
});

test('dark theme: no main surface keeps a hardcoded light background', async () => {
  const css = await read('renderer/styles.css');
  const surfaces = [
    '.tree-item:hover', 'thead', '.download-row:hover td', '.list-search input',
    '.status-bar', 'dialog[open]', '.dialog-title', '.dialog-footer',
    '.button:hover', 'body.progress-window', 'body.review-window #add-dialog',
    'body.progress-window #details-dialog', '.details-content', 'progress',
    '.connections-scroll', '.connections-table th', '.connections-table td',
    '.completed-panel', '.completed-summary', '.completed-field input', '#st-playlist-dlg'
  ];
  for (const selector of surfaces) {
    const bg = darkRule(css, selector, 'background');
    if (!bg || bg === 'transparent' || bg.startsWith('rgba(')) continue;
    const hex = bg.startsWith('var(')
      ? { 'var(--bg-window)': '#1e293b', 'var(--bg-sidebar)': '#16213a', 'var(--bg-app)': '#0f172a' }[bg]
      : bg;
    assert.ok(hex && /^#[0-9a-f]{6}$/i.test(hex), `${selector} dark background ${bg} must resolve to a dark hex`);
    assert.ok(luminance(hex) < 0.1, `${selector} dark background ${bg} is too light`);
    assert.ok(contrast('#f1f5f9', hex) >= 4.5, `${selector} dark text contrast on ${bg} < 4.5`);
  }
});

test('light theme: connections table text is dark on light', async () => {
  const css = await read('renderer/styles.css');
  assert.match(css, /\.connections-table td \{[^}]*background: #ffffff !important;[^}]*color: #0f172a !important;/s);
  assert.ok(contrast('#0f172a', '#ffffff') >= 4.5);
  assert.ok(contrast('#0f172a', '#f8fafc') >= 4.5);
});
