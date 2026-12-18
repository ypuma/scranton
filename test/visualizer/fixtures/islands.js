// Renders Astryx islands (visualizer/src/) in a happy-dom document under node:test. An island module is bundled on
// first use, as build.mjs bundles it, but with its CSS left out; page modules it imports as /js/<name> stay the
// files in visualizer/public/js/, so a test and the island share one instance of each.
import { after } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const visualizer = path.join(root, 'visualizer');
const modules = path.join(visualizer, 'node_modules');
const out = path.join(root, '.scratch', 'visualizer-tests');

// the tools come from `npm run ui:install`; without them every island test is skipped with this reason
export const islandsSkip = !existsSync(path.join(modules, 'happy-dom')) && 'Run npm run ui:install first';

let registered = null;
// the fake DOMs (fake-dom.js, tree-dom.js) replace globalThis.document; an island test after one in the same file
// gets happy-dom's back
let happyDocument = null;
async function dom() {
  registered ??= (async () => {
    const { GlobalRegistrator } = await import(pathToFileURL(path.join(modules, '@happy-dom/global-registrator/lib/index.js')).href);
    GlobalRegistrator.register({ url: 'http://127.0.0.1:1725/', width: 1440, height: 900 });
    happyDocument = globalThis.document;
    // happy-dom creates a finished promise for every animation, even if nobody
    // reads it. Observe that specific rejection when a component cancels it.
    const animation = window.Animation?.prototype;
    if (animation?.cancel) {
      const cancel = animation.cancel;
      animation.cancel = function () {
        this.finished.catch(error => { if (error.name !== 'AbortError') throw error; });
        return cancel.call(this);
      };
    }
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    // React's scheduler posts through a MessageChannel; a Node port that listens keeps the test file running
    const Native = globalThis.MessageChannel;
    globalThis.MessageChannel = window.MessageChannel = class {
      constructor() {
        const channel = new Native();
        for (const port of [channel.port1, channel.port2]) {
          let handler = null;
          Object.defineProperty(port, 'onmessage', {
            get: () => handler,
            set(fn) {
              if (handler) port.removeEventListener('message', handler);
              handler = fn;
              if (fn) port.addEventListener('message', fn);
              port.start?.();
              port.unref?.();
            },
          });
        }
        return channel;
      }
    };
    // the page's timers would keep the test file running
    after(() => { window.happyDOM?.abort(); });
  })();
  return registered;
}

const bundles = new Map();
async function bundle(entry) {
  if (!bundles.has(entry)) {
    bundles.set(entry, (async () => {
      const esbuild = await import(pathToFileURL(path.join(modules, 'esbuild/lib/main.js')).href);
      await mkdir(out, { recursive: true });
      // one file per process: the test files run side by side and may bundle the same entry at once
      const file = path.join(out, `${entry.replace(/[\\/]/g, '__')}.${process.pid}.mjs`);
      after(() => rm(file, { force: true }));
      await esbuild.build({
        // React's act comes from the same bundle: a second React would not see the island's updates
        absWorkingDir: visualizer, outfile: file, bundle: true, format: 'esm',
        stdin: { contents: `export * from './src/${entry}';\nexport { act, createElement as h } from 'react';\nexport { mountIsland } from './src/islands.jsx';\n`, resolveDir: visualizer, loader: 'js' },
        platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'error',
        plugins: [{ name: 'page-modules', setup(b) {
          b.onResolve({ filter: /^\/js\// }, (a) => ({ path: pathToFileURL(path.join(visualizer, 'public', a.path)).href, external: true }));
        } }],
      });
      return import(pathToFileURL(file).href);
    })());
  }
  return bundles.get(entry);
}

// -> the island module's exports, and React's act
export async function loadIsland(entry) {
  await dom();
  if (globalThis.document !== happyDocument) globalThis.document = happyDocument;
  return bundle(entry);
}

// a fresh host for one island, removed by the next call
export function host(id = 'island') {
  document.getElementById(id)?.remove();
  const el = document.createElement('section');
  el.id = id;
  document.body.append(el);
  return el;
}

export const byId = (id) => document.getElementById(id);

// Never hand a DOM node to assert.equal or deepEqual: to print a failure, assert walks the whole happy-dom graph
// (custom inspection off) until the heap runs out, which took the shell that ran the tests down with it.
export function assertSameNode(actual, expected, message) {
  if (actual === expected) return;
  const name = (n) => (n?.nodeType === 1 ? `<${n.localName}${n.id ? `#${n.id}` : ''}>` : String(n?.nodeName ?? n));
  throw new Error(`${message}: ${name(actual)} is not ${name(expected)}`);
}
export const buttonNamed = (scope, name) => [...scope.querySelectorAll('button')].find((b) => b.textContent.trim() === name || b.getAttribute('aria-label') === name);

// What a test asks of an element by its id, the same for a plain element and an Astryx control: an element the
// island does not render reads as hidden and empty; disabled covers aria-disabled; checked reads the inner input.
export function view(id) {
  const el = document.getElementById(id);
  if (!el) return { missing: true, hidden: true, textContent: '', disabled: undefined, checked: undefined, tone: '', value: undefined };
  const input = el.matches('input, textarea, select') ? el : el.querySelector('input, textarea, select');
  return {
    el,
    input,
    hidden: Boolean(el.closest('[hidden]')),
    textContent: el.textContent,
    disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' || input?.disabled === true,
    checked: input?.checked,
    value: input?.value,
    tone: el.dataset.tone ?? '',
  };
}
