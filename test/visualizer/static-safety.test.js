// The dashboard runs under a strict CSP (script-src 'self'; style-src 'self') in the browser and the desktop shell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PUBLIC = fileURLToPath(new URL('../../visualizer/public/', import.meta.url));
const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const js = Object.fromEntries(readdirSync(path.join(PUBLIC, 'js')).map((f) => [f, readFileSync(path.join(PUBLIC, 'js', f), 'utf8')]));

test('index.html has no inline script, style or event handler', () => {
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(m[1], /\bsrc=/, 'every script is an external file');
    assert.equal(m[2].trim(), '', 'no inline script body');
  }
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
});

test('modules that render messages and lanes never parse HTML', () => {
  assert.ok(Object.keys(js).length > 15, 'the scan reads every module in js/');
  const parses = /\.(innerHTML|outerHTML)\s*\+?=(?!=)|insertAdjacentHTML|setHTMLUnsafe|parseHTMLUnsafe|createContextualFragment|DOMParser|document\.write/;
  for (const sink of ['a.innerHTML = s', 'a.innerHTML += s', 'a.outerHTML=s', 'a.outerHTML += s', "a.insertAdjacentHTML('beforeend', s)",
    'a.setHTMLUnsafe(s)', 'Document.parseHTMLUnsafe(s)', 'range.createContextualFragment(s)', 'new DOMParser()', 'document.write(s)', 'document.writeln(s)']) {
    assert.match(sink, parses, `the scan catches ${sink}`);
  }
  assert.doesNotMatch('if (a.innerHTML === s) {}', parses, 'a comparison is no parse');
  for (const [f, text] of Object.entries(js)) assert.doesNotMatch(text, parses, f);
  for (const [f, text] of Object.entries(js)) assert.doesNotMatch(text, /\beval\(|new Function\(/, f);

  // the HTML properties may not appear in code at all, so no spelling of the assignment gets past the scan
  const names = /\b(innerHTML|outerHTML|srcdoc)\b/;
  for (const sink of ['Object.assign(el, { innerHTML })', "Object.assign(el, { innerHTML: s })", "el['innerHTML'] = s", 'el["outerHTML"]=s',
    'frame.srcdoc = s', "frame.setAttribute('srcdoc', s)", 'const { innerHTML } = el', 'Reflect.set(el, `innerHTML`, s)']) {
    assert.match(sink, names, `the scan catches ${sink}`);
  }
  const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.equal(code('a(); // innerHTML\n/* srcdoc */ b();'), 'a(); \n b();', 'comments are stripped');
  assert.equal(code("fetch('http://x/y')"), "fetch('http://x/y')", 'a URL is no comment');
  for (const [f, text] of Object.entries(js)) assert.doesNotMatch(code(text), names, f);
});

test('every element id the scripts look up exists exactly once in index.html', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dupes, []);
  const wanted = new Set();
  for (const text of Object.values(js)) for (const m of text.matchAll(/\$\('([a-z0-9-]+)'\)/g)) wanted.add(m[1]);
  assert.ok(wanted.size > 40, `only ${wanted.size} lookups found - is the scan still reading the modules?`);
  // an island draws its elements itself; their ids are in its source (visualizer/src/)
  const src = path.join(PUBLIC, '..', 'src');
  const drawn = new Set(readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.jsx'))
    .flatMap((f) => [...readFileSync(path.join(src, f), 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  const missing = [...wanted].filter((id) => !ids.includes(id) && !drawn.has(id));
  assert.deepEqual(missing, []);
});

// One unclosed :is( or [ in a selector makes the browser drop every rule after it, and the page loses its look
// while each test that reads one rule still passes; pruning a selector list once split one inside its parentheses.
// A variable that is not defined drops the whole declaration without a word (a border that never shows): every
// var(--x) an island uses names a token of the theme or of Astryx, or one of the page's own spacing tokens that
// place a panel in the older column.
test('every CSS variable the islands use is defined', () => {
  const src = path.join(PUBLIC, '..', 'src');
  const defined = new Set();
  const sheets = [path.join(src, 'themes', 'scranton', 'scranton.css'), path.join(PUBLIC, '..', 'node_modules', '@astryxdesign', 'core', 'dist', 'astryx.css')];
  if (!sheets.every((f) => existsSync(f))) return;
  for (const f of sheets) for (const m of readFileSync(f, 'utf8').matchAll(/(--[a-z0-9-]+)\s*:/g)) defined.add(m[1]);
  const page = new Set(['--gutter', '--s3', '--read']);
  const bad = [];
  for (const f of readdirSync(src, { recursive: true }).filter((x) => x.endsWith('.jsx'))) {
    for (const m of readFileSync(path.join(src, f), 'utf8').matchAll(/var\((--[a-z0-9-]+)/g)) if (!defined.has(m[1]) && !page.has(m[1])) bad.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual(bad, []);
});

test('every selector of styles.css closes its parentheses and brackets', () => {
  const css = readFileSync(path.join(PUBLIC, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length));
  const bad = [];
  for (const m of css.matchAll(/([^{};]+)\{/g)) {
    const pre = m[1];
    if (pre.split('(').length !== pre.split(')').length || pre.split('[').length !== pre.split(']').length) bad.push(pre.trim().slice(0, 80));
  }
  assert.deepEqual(bad, []);
  assert.equal(css.split('{').length, css.split('}').length, 'every block closes');
});

test('the message composer and run form keep their bounds and labels', () => {
  // the Messages composer is an island (one view for both steering composers): bounded, labelled, a polite news line
  const steer = readFileSync(path.join(PUBLIC, '..', 'src', 'chat', 'steer-composer.jsx'), 'utf8');
  assert.match(steer, /<TextArea id=\{ids\.text\} label="Message" isLabelHidden [^\n]*htmlMaxLength=\{16000\}/);
  assert.match(steer, /<Selector id=\{ids\.to\} label="To"/);
  // its news line is drawn by the activity panel island, outside the tab panels
  assert.match(readFileSync(path.join(PUBLIC, '..', 'src', 'activity-panel', 'activity-panel.jsx'), 'utf8'), /<SteerStatus store=\{stores\.chat\.composer\} \/>/);
  // the New run drawer is an island drawn from its stores: Scranton's own sandbox is the default of both forms (the
  // Pipeline checks keep their own choice, pipeline-native-sandbox-contract section 7); Docker and the host are picked
  const form = readFileSync(path.join(PUBLIC, 'js', 'run-form-store.js'), 'utf8');
  const pipe = readFileSync(path.join(PUBLIC, 'js', 'pipeline-form-store.js'), 'utf8');
  const view = readFileSync(path.join(PUBLIC, '..', 'src', 'run', 'run-drawer.jsx'), 'utf8');
  assert.match(form, /parallel: '', sandbox: 'scranton', trusted: false,/, 'the Scranton sandbox is the default');
  assert.match(pipe, /const pick = sandboxPick \?\? 'scranton';/, 'pf-scranton: the Scranton sandbox is the default');
  assert.match(form, /approvalTimeout: '600'/);
  assert.match(view, /<TextInput id="f-approve-timeout" label="Wait up to"[\s\S]*?maxLength=\{5\}/);
  // the approval island draws nothing without a call or a pending decision warning
  assert.match(readFileSync(path.join(PUBLIC, '..', 'src', 'approvals', 'approvals.jsx'), 'utf8'), /if \(!s\.cards\.length && !s\.notices\?\.length\) return null;/, 'the approval cards start hidden');
  // the acknowledgement of the host is shown with the host, and never given by the page: a chat that already ran on
  // the host has it ticked by the drawer (trust.js), a new one does not
  assert.match(view, /\{s\.trust && \(\n\s+<CheckboxInput id="f-trusted"/);
  assert.match(view, /<CheckboxInput id="pf-trust" label="I accept that the checks run model-written code on this computer without OS isolation"/);
});

test('sign-in controls start hidden, keep their bounds and announce progress', () => {
  // the Accounts handle is part of the top bar's store; the view bar shows it with the run controls once /api/auth answered
  const topbar = js['topbar-store.js'];
  assert.match(topbar, /accounts: \{ shown: false, /, 'the Accounts handle waits for /api/auth');
  assert.match(js['viewbar.js'], /viewbar\.set\('accounts', \{ shown: t\.actions\.shown && t\.accounts\.shown,/, 'it lives with the run controls');
  assert.match(js['viewbar-store.js'], /accounts: \{ shown: false,/);
  assert.match(html, /<section id="run-island" aria-label="New run"><\/section>/, 'the New run drawer, its model fields included, is an island');
  // the drawer is an island (visualizer/src/accounts/); the island tests check its fields and live regions
  assert.match(html, /<section id="accounts-island" aria-label="Accounts"><\/section>/);
  // the page shows the sign-in address but never opens or links it
  const drawer = readFileSync(path.join(PUBLIC, '..', 'src', 'accounts', 'accounts-drawer.jsx'), 'utf8');
  for (const [f, text] of [['accounts-panel.js', js['accounts-panel.js']], ['accounts-store.js', js['accounts-store.js']], ['accounts-drawer.jsx', drawer]]) {
    assert.doesNotMatch(text, /window\.open|location\.(href|assign)|\.href\s*=|createElement\('a'\)|<a\b|<Link\b|href=/, f);
  }
});
