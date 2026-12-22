import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(root, rel), 'utf8');
// ST_CSS_PATH lets us prove this test FAILS on the v0.1.11 stylesheet:
//   git show <v0.1.11>:renderer/styles.css > /tmp/old.css
//   ST_CSS_PATH=/tmp/old.css node --test tests/theme-contrast.test.mjs
const readCss = () => process.env.ST_CSS_PATH
  ? fs.readFile(process.env.ST_CSS_PATH, 'utf8')
  : read('renderer/styles.css');

/* ---------- colour helpers ---------- */
function luminance(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const [r, g, b] = h.match(/../g).map((v) => {
    const c = parseInt(v, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/* ---------- real cascade: specificity + !important + source order ----------
   The v0.1.11 test only checked that a dark rule existed. It passed while
   `.connections-table tbody tr:nth-child(even) td` (specificity 0,2,3)
   beat `html[data-theme="dark"] .connections-table td` (0,2,2), leaving
   white rows with near-white text. This engine computes the actual winner. */
function parseRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let order = 0;
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((s) => s.trim()).filter(Boolean);
    const decls = [];
    for (const part of match[2].split(';')) {
      const i = part.indexOf(':');
      if (i < 0) continue;
      const prop = part.slice(0, i).trim().toLowerCase();
      let value = part.slice(i + 1).trim();
      const important = /!important\s*$/.test(value);
      if (important) value = value.replace(/!important\s*$/, '').trim();
      if (prop) decls.push({ prop, value, important });
    }
    for (const selector of selectors) rules.push({ selector, decls, order: order++ });
  }
  return rules;
}
function specificity(selector) {
  let a = 0, b = 0, c = 0;
  const s = selector.replace(/:not\(([^)]*)\)/g, ' $1 ');
  a += (s.match(/#[\w-]+/g) || []).length;
  b += (s.match(/\.[\w-]+/g) || []).length;
  b += (s.match(/\[[^\]]+\]/g) || []).length;
  b += (s.match(/:(?!:)[a-z-]+(\([^)]*\))?/gi) || []).length;
  c += (s.match(/::[a-z-]+/gi) || []).length;
  const noIds = s.replace(/#[\w-]+/g, ' ').replace(/\.[\w-]+/g, ' ')
    .replace(/\[[^\]]+\]/g, ' ').replace(/::?[a-z-]+(\([^)]*\))?/gi, ' ');
  c += noIds.split(/[\s>+~]+/).filter((t) => /^[a-z][\w-]*$/i.test(t)).length;
  return [a, b, c];
}
const cmpSpec = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];

// Element descriptor: {tag, id, classes:[], attrs:{}, pseudos:[]}
function matchCompound(compound, el) {
  if (/::/.test(compound)) return false; // pseudo-elements are not the element
  const nots = [...compound.matchAll(/:not\(([^)]*)\)/g)].map((m) => m[1]);
  for (const n of nots) if (matchCompound(n, el)) return false;
  const s = compound.replace(/:not\([^)]*\)/g, '');
  const tag = /^[a-z][\w-]*/i.exec(s)?.[0];
  if (tag && tag.toLowerCase() !== el.tag) return false;
  for (const m of s.matchAll(/#([\w-]+)/g)) if (el.id !== m[1]) return false;
  for (const m of s.matchAll(/\.([\w-]+)/g)) if (!el.classes.includes(m[1])) return false;
  for (const m of s.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    if (!(m[1] in el.attrs)) return false;
    if (m[2] !== undefined && el.attrs[m[1]] !== m[2]) return false;
  }
  for (const m of s.matchAll(/:([a-z-]+)(?:\(([^)]*)\))?/gi)) {
    const name = m[2] ? `${m[1]}(${m[2]})` : m[1];
    if (!el.pseudos.includes(name)) return false;
  }
  return true;
}
function matches(selector, chain) {
  const compounds = selector.split(/\s+/).filter(Boolean);
  if (!matchCompound(compounds[compounds.length - 1], chain[chain.length - 1])) return false;
  let ci = chain.length - 2;
  for (let si = compounds.length - 2; si >= 0; si--) {
    let found = false;
    while (ci >= 0) {
      if (matchCompound(compounds[si], chain[ci])) { found = true; ci--; break; }
      ci--;
    }
    if (!found) return false;
  }
  return true;
}
function winner(rules, chain, prop) {
  let best = null;
  for (const rule of rules) {
    if (!matches(rule.selector, chain)) continue;
    for (const decl of rule.decls) {
      const props = decl.prop === 'background' ? ['background', 'background-color'] : [decl.prop];
      if (!props.includes(prop)) continue;
      const cand = { ...decl, spec: specificity(rule.selector), order: rule.order, selector: rule.selector };
      if (!best
        || (cand.important && !best.important)
        || (cand.important === best.important
          && (cmpSpec(cand.spec, best.spec) > 0
            || (cmpSpec(cand.spec, best.spec) === 0 && cand.order >= best.order)))) best = cand;
    }
  }
  return best;
}
function customProps(rules, theme) {
  const chain = [el('html', { attrs: theme === 'dark' ? { 'data-theme': 'dark' } : {}, pseudos: ['root'] })];
  const vars = {};
  for (const rule of rules) {
    if (!matches(rule.selector, chain)) continue;
    for (const decl of rule.decls) if (decl.prop.startsWith('--')) {
      const prev = vars[decl.prop];
      const cand = { value: decl.value, spec: specificity(rule.selector), order: rule.order };
      if (!prev || cmpSpec(cand.spec, prev.spec) > 0
        || (cmpSpec(cand.spec, prev.spec) === 0 && cand.order >= prev.order)) vars[decl.prop] = cand;
    }
  }
  return Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v.value]));
}
function resolve(value, vars) {
  let v = value;
  for (let i = 0; i < 5; i++) {
    const m = /var\((--[\w-]+)\)/.exec(v);
    if (!m) break;
    v = v.replace(m[0], vars[m[1]] ?? '');
  }
  return v.trim();
}
const el = (tag, o = {}) => ({
  tag, id: o.id || '', classes: o.classes || [], attrs: o.attrs || {}, pseudos: o.pseudos || []
});
function effective(rules, vars, chain, prop, inherited) {
  for (let depth = chain.length; depth >= 1; depth--) {
    const w = winner(rules, chain.slice(0, depth), prop);
    if (!w) continue;
    const value = resolve(w.value, vars);
    if (prop === 'background-color' && (value === 'transparent' || value === 'none')) continue;
    return { value, selector: w.selector };
  }
  return { value: inherited, selector: '(inherited/default)' };
}
function hexOf(value) {
  const m = /#[0-9a-f]{3,6}\b/i.exec(value || '');
  return m ? m[0] : null;
}

/* ---------- scenarios: every surface, both themes ---------- */
function scenarios(theme) {
  const html = el('html', { attrs: theme === 'dark' ? { 'data-theme': 'dark' } : {}, pseudos: ['root'] });
  const body = el('body');
  const progBody = el('body', { classes: ['progress-window'] });
  const dlg = el('dialog', { attrs: { open: '' } });
  const connTable = [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }),
    el('div', { classes: ['dialog-body'] }), el('div', { id: 'connection-details' }),
    el('div', { classes: ['connections-scroll'] }), el('table', { classes: ['connections-table'] })];
  const mainTable = [html, body, el('div', { classes: ['app-shell'] }),
    el('div', { classes: ['work-area'] }), el('main', { classes: ['main-pane'] }),
    el('div', { classes: ['table-scroll'] }), el('table', { classes: ['downloads-table'] })];
  const S = (name, chain) => ({ name, chain });
  return [
    S('body text', [html, body]),
    S('toolbar tool', [html, body, el('div', { classes: ['toolbar'] }), el('button', { classes: ['tool'] })]),
    S('toolbar tool hover', [html, body, el('div', { classes: ['toolbar'] }), el('button', { classes: ['tool'], pseudos: ['hover'] })]),
    S('sidebar heading', [html, body, el('aside', { classes: ['categories'] }), el('div', { classes: ['pane-heading'] })]),
    S('tree item', [html, body, el('aside', { classes: ['categories'] }), el('button', { classes: ['tree-item'] })]),
    S('tree item hover', [html, body, el('aside', { classes: ['categories'] }), el('button', { classes: ['tree-item'], pseudos: ['hover'] })]),
    S('tree item selected', [html, body, el('aside', { classes: ['categories'] }), el('button', { classes: ['tree-item', 'selected'] })]),
    S('downloads header', [...mainTable, el('thead'), el('tr'), el('th')]),
    S('downloads cell', [...mainTable, el('tbody'), el('tr', { classes: ['download-row'] }), el('td')]),
    S('downloads cell hover', [...mainTable, el('tbody'), el('tr', { classes: ['download-row'], pseudos: ['hover'] }), el('td')]),
    S('downloads cell selected', [...mainTable, el('tbody'), el('tr', { classes: ['download-row', 'selected'] }), el('td')]),
    S('status completed', [...mainTable, el('tbody'), el('tr', { classes: ['download-row'] }), el('td', { classes: ['row-status', 'completed'] })]),
    S('status downloading', [...mainTable, el('tbody'), el('tr', { classes: ['download-row'] }), el('td', { classes: ['row-status', 'downloading'] })]),
    S('status failed', [...mainTable, el('tbody'), el('tr', { classes: ['download-row'] }), el('td', { classes: ['row-status', 'failed'] })]),
    S('empty state', [...mainTable.slice(0, -1), el('div', { classes: ['empty-state'] })]),
    S('search input', [html, body, el('div', { classes: ['list-search'] }), el('input')]),
    S('status bar', [html, body, el('footer', { classes: ['status-bar'] })]),
    S('status summary', [html, body, el('footer', { classes: ['status-bar'] }), el('span', { id: 'status-summary' })]),
    S('dialog', [html, body, dlg]),
    S('dialog title', [html, body, dlg, el('div', { classes: ['dialog-title'] }), el('strong')]),
    S('dialog footer', [html, body, dlg, el('div', { classes: ['dialog-footer'] })]),
    S('dialog label', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('div', { classes: ['form-line'] }), el('label')]),
    S('field help', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('p', { classes: ['field-help'] })]),
    S('form error', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('p', { classes: ['form-error'] })]),
    S('input', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('input')]),
    S('select', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('select')]),
    S('textarea', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('textarea')]),
    S('button', [html, body, dlg, el('div', { classes: ['dialog-footer'] }), el('button', { classes: ['button'] })]),
    S('button hover', [html, body, dlg, el('div', { classes: ['dialog-footer'] }), el('button', { classes: ['button'], pseudos: ['hover'] })]),
    S('primary button', [html, body, dlg, el('div', { classes: ['dialog-footer'] }), el('button', { classes: ['button', 'primary'] })]),
    S('primary button hover', [html, body, dlg, el('div', { classes: ['dialog-footer'] }), el('button', { classes: ['button', 'primary'], pseudos: ['hover'] })]),
    S('close button hover', [html, body, dlg, el('div', { classes: ['dialog-title'] }), el('button', { classes: ['close-button'], pseudos: ['hover'] })]),
    S('details dt', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('dl', { classes: ['details-content'] }), el('dt')]),
    S('details dd', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('dl', { classes: ['details-content'] }), el('dd')]),
    S('transfer source', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body'] }), el('p', { classes: ['transfer-source'] })]),
    S('dialog tab', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body'] }), el('div', { classes: ['dialog-tabs'] }), el('button')]),
    S('dialog tab active', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body'] }), el('div', { classes: ['dialog-tabs'] }), el('button', { classes: ['active-tab'] })]),
    S('connections header', [...connTable, el('thead'), el('tr'), el('th')]),
    S('connections odd row', [...connTable, el('tbody'), el('tr', { pseudos: ['nth-child(odd)'] }), el('td')]),
    S('connections even row', [...connTable, el('tbody'), el('tr', { pseudos: ['nth-child(even)'] }), el('td')]),
    S('connection caption', [html, progBody, el('dialog', { id: 'details-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body'] }), el('p', { classes: ['connection-caption'] })]),
    S('completed panel', [html, progBody, el('dialog', { id: 'details-dialog', classes: ['is-complete'], attrs: { open: '' } }), el('section', { classes: ['completed-panel'] })]),
    S('completed summary', [html, progBody, el('dialog', { id: 'details-dialog', classes: ['is-complete'], attrs: { open: '' } }), el('section', { classes: ['completed-panel'] }), el('div', { classes: ['completed-summary'] })]),
    S('completed field input', [html, progBody, el('dialog', { id: 'details-dialog', classes: ['is-complete'], attrs: { open: '' } }), el('section', { classes: ['completed-panel'] }), el('label', { classes: ['completed-field'] }), el('input')]),
    S('review dialog', [html, el('body', { classes: ['review-window'] }), el('dialog', { id: 'add-dialog', attrs: { open: '' } })]),
    S('review footer', [html, el('body', { classes: ['review-window'] }), el('dialog', { id: 'add-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-footer'] })]),
    S('playlist dialog', [html, body, el('dialog', { id: 'st-playlist-dlg', attrs: { open: '' } })]),
    S('scheduled item', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('div', { classes: ['scheduled-list'] }), el('div', { classes: ['scheduled-item'] })]),
    S('notification toast', [html, body, el('div', { classes: ['notification'], id: 'toast' })]),
    S('theme toggle', [html, body, el('button', { id: 'st-theme-toggle' })]),
    S('setup steps', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('ol', { classes: ['setup-steps'] }), el('li')]),
    S('code', [html, body, dlg, el('div', { classes: ['dialog-body'] }), el('code')]),
    S('message dialog', [html, body, el('dialog', { id: 'message-dialog', classes: ['message-dialog'], attrs: { open: '' } })]),
    S('message dialog text', [html, body, el('dialog', { id: 'message-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body', 'message-dialog-body'] }), el('div', { classes: ['message-dialog-text'] }), el('p', { classes: ['message-dialog-message'] })]),
    S('message dialog detail', [html, body, el('dialog', { id: 'message-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body', 'message-dialog-body'] }), el('div', { classes: ['message-dialog-text'] }), el('p', { classes: ['message-dialog-detail'] })]),
    S('message dialog error icon', [html, body, el('dialog', { id: 'message-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body', 'message-dialog-body'] }), el('span', { classes: ['message-dialog-icon'], attrs: { 'data-type': 'error' } })]),
    S('message dialog question icon', [html, body, el('dialog', { id: 'message-dialog', attrs: { open: '' } }), el('div', { classes: ['dialog-body', 'message-dialog-body'] }), el('span', { classes: ['message-dialog-icon'], attrs: { 'data-type': 'question' } })]),
    S('context menu', [html, body, el('div', { classes: ['download-context-menu'] })]),
    S('context menu item', [html, body, el('div', { classes: ['download-context-menu'] }), el('div', { classes: ['context-menu-item'] })]),
    S('context menu item hover', [html, body, el('div', { classes: ['download-context-menu'] }), el('div', { classes: ['context-menu-item'], pseudos: ['hover'] })])
  ];
}

for (const theme of ['light', 'dark']) {
  test(`${theme} theme: every surface wins the real cascade with contrast >= 4.5`, async () => {
    const rules = parseRules(await readCss());
    const vars = customProps(rules, theme);
    const failures = [];
    for (const { name, chain } of scenarios(theme)) {
      const bg = effective(rules, vars, chain, 'background-color', theme === 'dark' ? '#0f172a' : '#ffffff');
      const fg = effective(rules, vars, chain, 'color', theme === 'dark' ? '#f1f5f9' : '#0f172a');
      const bgHex = hexOf(bg.value);
      const fgHex = hexOf(fg.value);
      if (!bgHex || !fgHex) { failures.push(`${name}: unresolved bg=${bg.value} fg=${fg.value}`); continue; }
      const ratio = contrast(fgHex, bgHex);
      if (ratio < 4.5) {
        failures.push(`${name}: ${fgHex} (${fg.selector}) on ${bgHex} (${bg.selector}) = ${ratio.toFixed(2)} < 4.5`);
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
  });
}

test('toast, marquee and theme toggle are actually positioned (not below the fold)', async () => {
  const rules = parseRules(await readCss());
  const vars = customProps(rules, 'dark');
  const html = el('html', { attrs: { 'data-theme': 'dark' }, pseudos: ['root'] });
  const body = el('body');
  for (const [name, chain] of [
    ['notification', [html, body, el('div', { classes: ['notification'] })]],
    ['selection-rectangle', [html, body, el('div', { classes: ['selection-rectangle'] })]],
    ['st-theme-toggle', [html, body, el('button', { id: 'st-theme-toggle' })]]
  ]) {
    const pos = effective(rules, vars, chain, 'position', 'static');
    assert.ok(['fixed', 'absolute'].includes(pos.value),
      `${name} position must be fixed/absolute, got ${pos.value} (${pos.selector})`);
  }
});

test('renderer inline styles use theme variables, not fixed unreadable pairs', async () => {
  for (const rel of ['renderer/app.js', 'renderer/index.html']) {
    const src = await read(rel);
    assert.ok(!/color:\s*#(61afef|aaa|aaaaaa)\b/i.test(src),
      `${rel} hardcodes light text that is unreadable on a light surface`);
    assert.ok(!/background:\s*#e0f2fe/i.test(src),
      `${rel} hardcodes a light badge surface without a dark counterpart`);
    assert.ok(!/background\s*=\s*'#16a34a'/.test(src),
      `${rel} hardcodes a green button whose white text contrast is < 4.5`);
  }
});

test('extension popup supports dark scheme with readable text in both schemes', async () => {
  const css = await read('extension/popup.css');
  assert.match(css, /@media \(prefers-color-scheme:dark\)/);
  const dark = /@media \(prefers-color-scheme:dark\)\s*\{([\s\S]*?)\n\}/.exec(css)[1];
  const light = css.split('@media')[0];
  for (const [name, block] of [['light', light], ['dark', dark]]) {
    const get = (v) => new RegExp(`${v}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)[1];
    for (const fg of ['--text', '--muted', '--accent']) {
      assert.ok(contrast(get(fg), get('--bg')) >= 4.5,
        `popup ${name} ${fg} on --bg contrast ${contrast(get(fg), get('--bg')).toFixed(2)} < 4.5`);
    }
    assert.ok(contrast(get('--surface-text'), get('--surface')) >= 4.5,
      `popup ${name} button text contrast < 4.5`);
  }
});
