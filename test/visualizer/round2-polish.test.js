// The buffered drawer surfaces: spacing and wrapping without changing their height, actions or form contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');
const css = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector) => {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].trim() === selector);
  assert.ok(found, selector);
  return found[2];
};

test('buffered drawers: token insets, wrapped prose, one scrolling body and persistent head/foot', () => {
  // every drawer and the board sheet are Astryx Drawers and Dialogs now (islands): no older drawer head is left
  assert.doesNotMatch(css, /\.drawer-head\b|\.sheet\b/);
  // the sign-in address wraps anywhere in the Accounts island, never by breaking every letter apart
  const accounts = readFileSync(new URL('../../visualizer/src/accounts/accounts-drawer.jsx', import.meta.url), 'utf8');
  const theme = readFileSync(new URL('../../visualizer/src/app.css', import.meta.url), 'utf8');
  assert.match(accounts, /<Code id="login-url"/);
  assert.match(theme, /#login-url\s*\{[^}]*overflow-wrap: anywhere/);
  assert.doesNotMatch(accounts, /break-all/);
  // Navigation labels may still be compact: the sidebar island gives each row its full text as a title
  const sidebar = readFileSync(new URL('../../visualizer/src/nav/sidebar.jsx', import.meta.url), 'utf8');
  assert.match(sidebar, /<SideNavItem label=\{p\.name\} title=\{p\.workspace \? `\$\{p\.name\}\\n\$\{p\.workspace\}` : p\.name\}/);
  assert.match(sidebar, /<SideNavItem label=\{c\.title\} [^\n]*\n\s+title=\{`\$\{c\.title\} · /);
});

test('Accounts discloses only provider guidance, not stored-credential security information or live controls', () => {
  const html = read('index.html');
  const drawer = readFileSync(new URL('../../visualizer/src/accounts/accounts-drawer.jsx', import.meta.url), 'utf8');
  const view = drawer.slice(drawer.indexOf('function AccountsFooter'));
  const help = view.match(/<Collapsible trigger=\{<Text type="supporting">Supported accounts and providers<\/Text>\} defaultIsOpen=\{false\}>([\s\S]*?)<\/Collapsible>/)?.[1];
  assert.ok(help, 'the secondary introduction folds, closed at first');
  assert.match(help, /Claude Pro or Max subscription/);
  assert.doesNotMatch(help, /<(?:TextInput|Selector|Button|CheckboxInput)\b|role="(?:status|alert)"/);
  const visible = view.replace(/<Collapsible\b[\s\S]*?<\/Collapsible>/g, '');
  assert.match(visible, /Sign-ins and API keys are stored with Scranton's credentials on this computer\. Saved secrets stay hidden\./);
  assert.doesNotMatch(help, /credential|secret/i);
  for (const id of ['accounts-error', 'accounts-status', 'accounts-list']) assert.ok(visible.includes(`id="${id}"`), id);
  for (const part of ['<Login ', '<KeyForm ', '<ProviderForm ']) assert.ok(visible.includes(part), `${part} is never folded`);
  assert.match(drawer, /id="login-code-input"/);
  assert.match(drawer, /id="key-input"/);
  assert.match(drawer, /id="provider-panel"/);
  // the request keeps its five rows in the New run island
  const run = readFileSync(new URL('../../visualizer/src/run/run-drawer.jsx', import.meta.url), 'utf8');
  assert.match(run, /<TextArea id="f-request"[^>]*rows=\{rows\}/);
  assert.match(run, /<RequestField [^>]*rows=\{5\} label="Request"/);
});

test('pipeline badge shares the status rules, with the old loud-pill override kept off badges', () => {
  // the pipeline view is an island: its run pill is a status badge with the tone of its status
  assert.match(readFileSync(new URL('../../visualizer/src/pipeline/pipeline-view.jsx', import.meta.url), 'utf8'), /<span className="pill badge" id="pv-status" data-status=\{line\.status\} data-tone=\{s\.tone\}/);
  assert.ok(rule('.pill:not(.badge)[data-loud="true"]'));
  assert.doesNotMatch(css, /(?:^|\n)\.pill\[data-loud="true"\]/);
});
