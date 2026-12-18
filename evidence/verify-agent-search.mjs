// Compare the helper and JS engines on the subset of expressions they share.
// Optional arguments point at an alternate source tree and binary distribution.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
const source = path.resolve(process.argv[2] || repo), tools = path.resolve(process.argv[3] || source);
const scratch = path.join(repo, '.scratch/search-verify');
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(path.join(scratch, 'case-'));
for (const name of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR']) fs.mkdirSync(process.env[name] = path.join(folder, name));
const root = path.join(folder, 'Sample project');
const load = (base, name) => import(pathToFileURL(path.join(base, 'src/core/tools', name + '.js')));
const { runTool } = await load(source, 'index');
const { resolveBinaries } = await load(tools, 'binaries');
const binaries = resolveBinaries();
assert.ok(binaries.rg && binaries.fd, 'requires existing rg and fd binaries');
const bundled = Object.entries(binaries).every(([name, file]) =>
  fs.realpathSync(file) === path.join(fs.realpathSync(tools), 'tools/bin', name + (process.platform === 'win32' ? '.exe' : '')));
if (process.argv[4] === '--bundled') assert.ok(bundled, 'expected both search binaries inside the bundle');
const put = (file, value) => {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, value);
};
const digest = createHash('sha256');
let count = 0, differences = 0;
const backends = {};
async function check(tool, args) {
  const call = binaries => runTool(tool, args, { root, binaries, allow: [tool] });
  const a = await call(binaries), b = await call({});
  const backend = a.details.backend ?? 'unknown';
  backends[backend] = (backends[backend] ?? 0) + 1;
  count++;
  if (a.content !== b.content || a.isError || b.isError || a.details.truncated !== b.details.truncated) {
    let at = 0;
    while (at < a.content.length && a.content[at] === b.content[at]) at++;
    const sample = r => r.content.slice(Math.max(at - 25, 0), at + 95);
    if (++differences <= 12) console.error(JSON.stringify({ tool, args, at, a: sample(a), b: sample(b) }));
  }
  digest.update(JSON.stringify([tool, args, a.content, a.isError, a.details.truncated]));
}

try {
  put('.gitignore', '.build/\n*.old\n/src/excluded.swift\n');
  const dirs = ['', 'src/', 'src/lib/', 'src/[id]/', 'docs/', '.build/checkout/'];
  const names = ['Alpha.swift', 'Beta+Ext.swift', 'Notes.txt', 'Hidden.old', 'Æsir.swift', 'Caps.SWIFT', 'empty', 'file with spaces.swift'];
  const lines = ['hello', 'α target name 😀', 'TARGET', 'same', 'target', '', 'ice', 'target', 'read (target)', 'ß'.repeat(650) + 'target', 'end'];
  let id = 0;
  for (const dir of dirs) {
    for (const file of names) {
      const n = id++ % lines.length;
      const eol = id % 2 ? '\r\n' : '\n';
      const text = lines.slice(n).concat(lines.slice(0, n)).join(eol) + (id % 3 ? eol : '');
      const encoding = id % 9 === 0 ? 'utf16le' : 'utf8';
      const bytes = Buffer.from((id % 4 === 0 || encoding === 'utf16le' ? '\ufeff' : '') + text, encoding);
      put(dir + file, file === 'empty' ? '' : bytes);
    }
  }
  put('src/excluded.swift', 'target\n');
  put('node_modules/local/Skip.swift', 'target\n');
  put('.git', 'gitdir: target\n');
  const patterns = [
    { pattern: 'target' }, { pattern: 'TARGET', ignoreCase: true }, { pattern: '^end$' }, { pattern: '^$' },
    { pattern: '(target)', literal: true }, { pattern: 'missing' }, { pattern: 'α' }, { pattern: '😀' },
    { pattern: '^(same|hello|ice)$' }, { pattern: 'read .*' }, { pattern: 't.rget' }, { pattern: 'name|TARGET' },
  ];
  for (const dir of ['.', 'src', 'src/lib']) {
    for (const pattern of patterns) {
      for (const context of [0, 1, 3]) for (const limit of [1, 5, 90]) await check('grep', { ...pattern, path: dir, context, limit });
    }
    for (const glob of ['*.swift', '!*.swift', './*.swift', '!docs', '!lib/', '**/*.swift', 'lib/*.swift', '*.old']) {
      for (const context of [0, 2]) await check('grep', { path: dir, glob, context, pattern: 'target' });
    }
    for (const pattern of ['*', '*.swift', '**/*.swift', 'lib/*', 'src/**/*.swift', '*.{txt,swift}', '?.txt', '[Aa]*', '*old', '*lib']) {
      for (const limit of [1, 3, 500]) await check('find', { path: dir, pattern, limit });
    }
  }
  console.log(JSON.stringify({ count, differences, backends, bundled, digest: digest.digest('hex') }));
  assert.equal(count, 462);
  assert.equal(differences, 0);
} finally { fs.rmSync(folder, { recursive: true, force: true }); }
