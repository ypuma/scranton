// The Astryx islands (visualizer/src/, bundled into public/app/) share the page with the older UI until every
// panel is ported: the older UI must keep its look and the bundle must live under the page's CSP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { provide, island } from '../../visualizer/public/js/islands.js';

const PUBLIC = fileURLToPath(new URL('../../visualizer/public/', import.meta.url));
const SRC = fileURLToPath(new URL('../../visualizer/src/', import.meta.url));
const read = (file) => readFileSync(path.join(PUBLIC, file), 'utf8');
const ORDER = '@layer reset, legacy, astryx-base, astryx-theme;';
const built = existsSync(path.join(PUBLIC, 'app', 'app.css'));
const needsBuild = { skip: !built && 'Run npm run ui:install and npm run ui:build first' };

test('index.html loads the older sheet first, then the bundle, and Core finds its slide rules by id', () => {
  const html = read('index.html');
  const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at('<link rel="stylesheet" href="styles.css">') < at('<link rel="stylesheet" href="app/app.css">'));
  // Core's Layer looks for this id before it would add a <style> element, which the CSP refuses
  at('<link rel="stylesheet" href="app/layer-slide.css" id="astryx-layer-slide-rules">');
  assert.ok(at('<script type="module" src="js/main.js"></script>') < at('<script type="module" src="app/app.js"></script>'));
});

test('the older sheet is one legacy layer below every Astryx layer, in the order the bundle declares too', () => {
  const css = read('styles.css');
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(code.trimStart().startsWith(`${ORDER}\n@layer legacy {`), 'the order statement comes before any rule');
  let depth = 0, closed = -1;
  const body = code.slice(code.indexOf('@layer legacy {') + '@layer legacy '.length);
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') depth++;
    else if (body[i] === '}' && --depth === 0) { closed = i; break; }
  }
  assert.equal(body.slice(closed + 1).trim(), '', 'every rule sits inside the legacy layer');
  assert.ok(readFileSync(path.join(SRC, 'app.css'), 'utf8').includes(ORDER), 'app.css opens with the same order');
});

test('the island bridge hands a module what the bundle provides, before or after it asks', async () => {
  const early = island('test-early');
  provide('test-early', 1);
  assert.equal(await early, 1);
  provide('test-late', 2);
  assert.equal(await island('test-late'), 2);
});

test('the bundle keeps Astryx resets to the islands and needs no inline style or eval', needsBuild, () => {
  const css = read('app/app.css');
  assert.ok(css.startsWith(ORDER.replace(/, /g, ',')), 'the bundle states the page order first');
  const scopes = [...css.matchAll(/@layer reset\{@scope\(([^)]*\))\)/g)].map((m) => m[1]);
  assert.ok(scopes.length >= 2, `Core's reset and the theme prose are found (${scopes.length})`);
  for (const root of scopes) assert.match(root, /:not\(:root\)$/, `a reset rooted at <html> would restyle the older UI: ${root}`);
  const js = read('app/app.js');
  assert.doesNotMatch(js, /\beval\(|new Function\(/);
  assert.match(js, /from"\/js\/islands\.js"/, 'the bridge stays one module shared with the page');
  assert.ok(read('app/layer-slide.css').length > 1000, 'the slide rules are written out');
});

test('every package inside the bundle has a license text', needsBuild, () => {
  const { packages } = JSON.parse(read('app/licenses.json'));
  assert.ok(packages.some((p) => p.name === 'react') && packages.some((p) => p.name === '@astryxdesign/core'));
  for (const p of packages) {
    assert.ok(p.files.length > 0, p.name);
    for (const file of p.files) assert.ok(read(`app/${file}`).trim(), file);
  }
});

test('island tests never hand a DOM node to assert.equal or deepEqual', () => {
  // assert prints a failure by walking the whole happy-dom graph, which runs the heap out; assertSameNode instead
  const dir = fileURLToPath(new URL('./', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.test.js') && readFileSync(path.join(dir, f), 'utf8').includes('fixtures/islands.js'));
  assert.ok(files.length >= 4, `island tests found: ${files.join(', ')}`);
  const node = /assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual)\(\s*(?:document\.activeElement|[^,()]*\.el\b(?!\.)|[^,()]*\.(?:input|el)\s*,)/;
  for (const f of files) assert.doesNotMatch(readFileSync(path.join(dir, f), 'utf8'), node, f);
});
