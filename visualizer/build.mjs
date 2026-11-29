// Bundles the React/Astryx sources in src/ into public/app/, the only part of this package Scranton serves.
// Run from the repository root with `npm run ui:build`; `--watch` rebuilds on change.
//
// The page runs under a strict CSP (style-src 'self'), and until every panel is ported the Astryx islands share
// the page with the older UI in public/js/ and public/styles.css. Two things follow:
// - The root <Theme> marks <html> with data-astryx-theme so its tokens reach layers outside an island. Core's reset
//   and the theme's prose rules (both in @layer reset) would then restyle the whole page, so they are scoped to
//   the islands themselves (the elements a <Theme> renders), and the older UI keeps its look.
// - Core's Layer adds its slide rules as a <style> element, which the CSP refuses. They are written to
//   app/layer-slide.css instead, and index.html links that file under the id Core looks for first.
import * as esbuild from 'esbuild';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'public', 'app');
const watch = process.argv.includes('--watch');

const ISLAND = '[data-astryx-theme]:not(:root)';

const scopedReset = {
  name: 'scoped-reset',
  setup(build) {
    build.onLoad({ filter: /[\\/]@astryxdesign[\\/]core[\\/].*reset\.css$/ }, async (args) => {
      const css = await readFile(args.path, 'utf8');
      const start = css.indexOf('@layer reset {');
      const end = css.lastIndexOf('}');
      if (start < 0 || end < start) throw new Error(`scoped-reset: no "@layer reset { ... }" block in ${args.path}`);
      const body = css.slice(start + '@layer reset {'.length, end);
      return { contents: `${css.slice(0, start)}@layer reset {\n@scope (${ISLAND}) {${body}}\n}\n`, loader: 'css' };
    });
    build.onLoad({ filter: /[\\/]src[\\/]themes[\\/][a-z0-9-]+[\\/][a-z0-9-]+\.css$/ }, async (args) => {
      const css = await readFile(args.path, 'utf8');
      let found = 0;
      const scoped = css.replace(/(@layer reset \{\s*@scope \(\[data-astryx-theme="[a-z0-9-]+"\])\)/g, (m, open) => (found++, `${open}:not(:root))`));
      if (/@layer reset \{/.test(css) && !found) throw new Error(`scoped-reset: unknown prose block shape in ${args.path}`);
      return { contents: scoped, loader: 'css' };
    });
  },
};

async function writeSlideRules() {
  const core = path.join(here, 'node_modules', '@astryxdesign', 'core', 'dist', 'Layer', 'layerSlideRules.js');
  const { slideRulesCss, SLIDE_RULES_ID } = await import(pathToFileURL(core).href);
  if (SLIDE_RULES_ID !== 'astryx-layer-slide-rules') throw new Error(`Core now looks for #${SLIDE_RULES_ID}; update index.html`);
  await writeFile(path.join(out, 'layer-slide.css'), slideRulesCss());
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await writeSlideRules();

const options = {
  absWorkingDir: here,
  entryPoints: { app: 'src/main.jsx' },
  outdir: out,
  bundle: true,
  format: 'esm',
  target: ['es2022', 'safari17'],
  jsx: 'automatic',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  legalComments: 'none',
  metafile: true,
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  // shared with the page's own modules: one instance in the browser, see src/main.jsx
  external: ['/js/*'],
  plugins: [scopedReset],
  logLevel: 'info',
};

const MIT = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

// The packages the bundle holds, with their license texts, for app:prepare's license inventory (licenses.json).
// Some MIT packages publish no license file; their text is the MIT license with the copyright line of their own
// source headers, marked generated.
async function writeLicenses(metafile) {
  const inputs = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const m = input.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (m) inputs.set(m[1], [...(inputs.get(m[1]) ?? []), path.join(here, input)]);
  }
  const packages = [];
  for (const [name, sources] of [...inputs].sort(([a], [b]) => a.localeCompare(b))) {
    const dir = path.join(here, 'node_modules', name);
    const { version, license } = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    const texts = (await readdir(dir)).filter((f) => /^(?:licen[cs]e|notice|copying)(?:\.[a-z]+)?$/i.test(f)).sort();
    const files = [];
    const place = async (text, bytes) => {
      const file = `licenses/${name}/${text}`;
      await mkdir(path.dirname(path.join(out, file)), { recursive: true });
      await writeFile(path.join(out, file), bytes);
      files.push(file);
    };
    for (const text of texts) await place(text, await readFile(path.join(dir, text)));
    let generated = false;
    if (!texts.length) {
      let copyright;
      const own = (await readdir(dir, { recursive: true })).filter((f) => /\.(?:js|mjs|css|ts|flow)$/.test(f)).sort().map((f) => path.join(dir, f));
      for (const source of [...sources, ...own]) {
        copyright = (await readFile(source, 'utf8')).match(/Copyright \(c\)[^\n*]*/)?.[0].trim();
        if (copyright) break;
      }
      if (license !== 'MIT' || !copyright) throw new Error(`${name} ships no license text; add one before bundling it`);
      await place('LICENSE', MIT(copyright));
      generated = true;
    }
    packages.push({ name, version, license, files, ...(generated && { generated: 'MIT text with the copyright line of the package source; the npm package has no license file' }) });
  }
  await writeFile(path.join(out, 'licenses.json'), JSON.stringify({ packages }, null, 2) + '\n');
}

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  const { metafile } = await esbuild.build(options);
  await writeLicenses(metafile);
}
