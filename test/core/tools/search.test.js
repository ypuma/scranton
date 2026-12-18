import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runTool } from '../../../src/core/tools/index.js';
import { resolveBinaries } from '../../../src/core/tools/binaries.js';

const scratch = path.resolve('.scratch/tools-tests');
fs.mkdirSync(scratch, { recursive: true });
function fixture(t, binaries = {}) {
  const parent = fs.mkdtempSync(path.join(scratch, 'search-')), root = path.join(parent, 'Example Project');
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = name => path.join(root, name);
  const put = (name, value = 'probe') => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), value);
  };
  const call = (name, args, extra) => runTool(name, args, { root, allow: [name], binaries, ...extra });
  return { root, file, put, call };
}
async function ok(pending) {
  const result = await pending;
  assert.equal(result.isError, false, result.content);
  return result.content;
}
const local = resolveBinaries();
const backends = [['worker', {}], ['helper', local]];
for (const [mode, binaries] of backends) {
  const check = (name, body) => test(mode + ' | ' + name, { skip: mode === 'helper' && (!local.rg || !local.fd) && 'requires rg and fd' }, t => body(fixture(t, binaries), t));

  check('a targeted Swift glob skips ignored checkouts and includes a matching ignored file', async ({ put, call }) => {
    put('.gitignore', '.build/\nGenerated.swift\n');
    put('.build/checkouts/Dependency.swift');
    put('Generated.swift');
    put('Source.swift');
    put('.git', 'gitdir: probe');
    put('node_modules/wrong.swift');
    assert.equal(await ok(call('grep', { pattern: 'probe', glob: '*.swift' })), 'Generated.swift:1: probe\nSource.swift:1: probe');
    assert.equal(await ok(call('grep', { pattern: 'probe' })), 'Source.swift:1: probe');
  });

  check('an ignored parent outside the project cannot hide a valid result', async ({ put, call }) => {
    put('../.gitignore', 'outside.txt\n');
    put('.gitignore', '/src/drop.txt\n*.old\n');
    put('src/.gitignore', '!keep.old\n');
    put('src/keep.old'); put('src/drop.txt'); put('src/outside.txt'); put('src/test.old');
    for (const dir of ['.', 'src']) {
      const prefix = dir === '.' ? 'src/' : '';
      assert.equal(await ok(call('find', { pattern: '*.{old,txt}', path: dir })), prefix + 'keep.old\n' + prefix + 'outside.txt');
      assert.equal(await ok(call('grep', { pattern: 'probe', path: dir })), prefix + 'keep.old:1: probe\n' + prefix + 'outside.txt:1: probe');
    }
  });

  check('multiple in-scope ignore files apply to subdirectory searches', async ({ put, call }) => {
    put('.gitignore', 'sub/lib/drop.swift\n*.txt\n');
    put('sub/.gitignore', 'lib/internals.swift\n!lib/keep.txt\n');
    for (const name of ['drop.swift', 'main.swift', 'internals.swift', 'extra.txt', 'keep.txt']) put('sub/lib/' + name);
    assert.equal(await ok(call('find', { pattern: '*', path: 'sub/lib' })), 'keep.txt\nmain.swift');
    assert.equal(await ok(call('grep', { pattern: 'probe', path: 'sub/lib' })), 'keep.txt:1: probe\nmain.swift:1: probe');
  });

  check('limit selects the same directory-first traversal on paths sharing a prefix', async ({ put, call }) => {
    put('Foo/A.swift'); put('Foo+Ext.swift'); put('Foo-B.swift');
    const text = await ok(call('grep', { pattern: 'probe', limit: 1 }));
    assert.match(text, /^Foo\/A.swift:1: probe\n\n\[1 matches/);
  });

  check('UTF-8 and UTF-16 BOMs are decoded before binary detection or anchors', async ({ put, call }) => {
    put('A.strings', '\ufeffprobe');
    put('B.strings', Buffer.from('\ufeffprobe', 'utf16le'));
    put('C.strings', Buffer.from('\ufeffprobe', 'utf16le').swap16());
    put('D.strings', Buffer.from('\0probe'));
    const output = await ok(call('grep', { pattern: '^probe$' }));
    assert.equal(output, 'A.strings:1: probe\nB.strings:1: probe\nC.strings:1: probe');
  });

  check('a clipped line retains the match after multibyte text', async ({ put, call }) => {
    put('long', '☕😀'.repeat(25000) + 'target' + 'z'.repeat(200) + '\nnext\n');
    const result = await call('grep', { pattern: 'target', context: 1 }, { limits: { grepMaxLineLength: 80 } });
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /^long:1: .*target.*truncated.*\nlong-2- next/);
    assert.equal(result.content.isWellFormed(), true);
    assert.doesNotMatch(result.content, /\ufffd/);
    assert.equal(result.details.truncated, true);
    assert.ok(result.content.length < 320);
  });

  check('truncation with a small row budget keeps the matching line in view', async ({ put, call }) => {
    put('example', 'prefix\n'.repeat(50) + 'probe\n' + 'more\n'.repeat(50));
    const result = await call('grep', { pattern: 'probe', context: 40 }, { limits: { maxLines: 5 } });
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /example:51: probe/);
    assert.equal(result.details.truncated, true);
    assert.doesNotMatch(result.content, /ctx\.limits/);
  });

  check('unsafe entries and ownership markers cannot turn into phantom search results', async ({ put, call, file }, t) => {
    if (process.platform === 'win32') return t.skip('requires POSIX filenames');
    put('part\nghost.js');
    put('line\r');
    put('slash\\ghost.js');
    put('real.js');
    fs.symlinkSync('real.js', file('alias.js'));
    put('.scranton-sandbox-owned');
    assert.equal(await ok(call('find', { pattern: '*' })), 'real.js');
    assert.equal(await ok(call('grep', { pattern: 'probe' })), 'real.js:1: probe');
    assert.equal(await ok(call('ls', {})), 'real.js');
  });

  check('a symlink at the scope ignore file cannot import outside exclusions', async ({ put, call, file }, t) => {
    if (process.platform === 'win32') return t.skip('requires link creation');
    put('../rules', 'visible.txt\n'); put('visible.txt');
    fs.symlinkSync('../rules', file('.gitignore'));
    for (const [name, pattern] of [['grep', 'probe'], ['find', '*.txt']]) {
      const result = await call(name, { pattern });
      assert.match(result.content, /visible.txt/);
      assert.doesNotMatch(result.content, /No matches found|No files found/);
    }
  });

  check('a positive glob applies only inside the requested subtree', async ({ put, call }) => {
    put('.gitignore', 'folder/src/*.ts\n');
    put('folder/src/ignored.ts'); put('folder/src/ignored.js'); put('src/outside.ts');
    assert.equal(await ok(call('grep', { path: 'folder', pattern: 'probe', glob: 'src/*.ts' })), 'src/ignored.ts:1: probe');
  });

  check('explicit grep on a FIFO is rejected before opening it', async ({ call, file }, t) => {
    if (process.platform === 'win32') return t.skip('requires POSIX FIFOs');
    const fifo = file('pipe');
    execFileSync('mkfifo', [fifo]);
    // Keep an old implementation from hanging on a blocking open.
    const release = setInterval(() => {
      try { fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch {}
    }, 100);
    try {
      const result = await call('grep', { pattern: 'probe', path: 'pipe' });
      assert.equal(result.isError, true);
      assert.match(result.content, /regular file/i);
    } finally { clearInterval(release); }
  });

  check('a search cannot apply ignore rules from above an outside grant', async ({ file, put, call }) => {
    put('../.gitignore', '*.swift\n'); put('../allowed/visible.swift'); put('../allowed/secret.txt');
    put('../allowed/.gitignore', '*.txt\n');
    const dir = file('../allowed');
    const grant = { extraRoots: [{ path: dir, mode: 'read' }] };
    assert.equal(await ok(call('grep', { path: dir, pattern: 'probe' }, grant)), 'visible.swift:1: probe');
    assert.equal(await ok(call('find', { path: dir, pattern: '*.*', limit: 5 }, grant)), '.gitignore\nvisible.swift');
  });
}

test('a time-limited worker retains earlier matches and reports incomplete results', async t => {
  const { put, call } = fixture(t);
  put('A.txt', 'aa');
  put('B.txt', 'a'.repeat(100000) + '!');
  const result = await call('grep', { pattern: '(a+)+$' }, { limits: { grepTimeoutMs: 400 } });
  assert.equal(result.isError, true);
  assert.match(result.content, /A\.txt:1: aa[\s\S]*incomplete/i);
  assert.doesNotMatch(result.content, /No matches/);
  assert.equal(result.details.incomplete, true);
});

test('one invalid ignore rule cannot discard valid rules and matching files', async t => {
  const { put, call } = fixture(t);
  put('.gitignore', '[z-a]\n*.old\n');
  put('A.txt'); put('hidden.old');
  const result = await call('grep', { pattern: 'probe' });
  assert.match(result.content, /A\.txt:1: probe/);
  assert.doesNotMatch(result.content, /hidden\.old/);
  assert.equal(result.isError, true);
  assert.equal(result.details.incomplete, true);
});

test('a long fallback find can be cancelled during traversal', async t => {
  const { call, put } = fixture(t);
  for (let i = 0; i < 1500; i++) put('Files/' + i + '.c');
  const controller = new AbortController();
  const task = call('find', { pattern: '*.c' }, { signal: controller.signal });
  controller.abort();
  const result = await task;
  assert.equal(result.isError, true);
  assert.match(result.content, /aborted/i);
});

test('an injected finder must not return a path outside the selected subdirectory', async t => {
  const { file, put, call } = fixture(t);
  put('src/a.txt'); put('elsewhere/decoy.txt');
  const spawn = (_file, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      const end = args.includes('--print0') ? '\0' : '\n';
      child.stdout.end([file('src/a.txt'), file('elsewhere/decoy.txt'), file('src/unknown.txt'), ''].join(end));
      child.emit('close', 0);
    });
    return child;
  };
  assert.equal(await ok(call('find', { pattern: '*.txt', path: 'src' }, { spawn, binaries: { fd: 'injected' } })), 'a.txt');
});

for (const [mode, binaries] of backends) {
  const check = (name, body) => test(mode + ' | ' + name, { skip: mode === 'helper' && (!local.rg || !local.fd) && 'requires rg and fd' }, t => body(fixture(t, binaries), t));
  check('line anchors work with CRLF files', async ({ put, call }) => {
    put('main.c', 'probe\r\nnext\r\n');
    assert.equal(await ok(call('grep', { pattern: '^probe$' })), 'main.c:1: probe');
  });
  check('negative matching directory globs prune descendants', async ({ put, call }) => {
    put('dist/input.js'); put('src/input.js');
    for (const glob of ['!dist', '!dist/', '!./dist', '!dist/**']) {
      assert.equal(await ok(call('grep', { pattern: 'probe', glob })), 'src/input.js:1: probe', glob);
    }
  });
  check('targeting a dependency deliberately works without including it in a root search', async ({ put, call }) => {
    put('.gitignore', '*.old\n');
    put('node_modules/demo/a.js');
    assert.equal(await ok(call('grep', { pattern: 'probe', path: 'node_modules/demo' })), 'a.js:1: probe');
    assert.equal(await ok(call('grep', { pattern: 'probe' })), 'No matches found');
    assert.equal(await ok(call('find', { pattern: '*', path: 'node_modules/demo' })), 'a.js');
  });
  check('global ignore rules in an isolated HOME cannot affect project results', async ({ file, put, call }) => {
    put('../fixture-home/.config/git/ignore', '*.txt');
    put('../fixture-home/.config/fd/ignore', '*.swift');
    put('A.txt'); put('B.swift');
    const env = { ...process.env, HOME: file('../fixture-home'), XDG_CONFIG_HOME: file('../fixture-home/.config') };
    assert.equal(await ok(call('find', { pattern: '*' }, { env })), 'A.txt\nB.swift');
    assert.equal(await ok(call('grep', { pattern: 'probe' }, { env })), 'A.txt:1: probe\nB.swift:1: probe');
  });
  check('a match across chunks keeps surrounding Unicode intact and the following line survives', async ({ put, call }) => {
    put('log', '🐦'.repeat(65535) + 'OKneedle' + 'ά'.repeat(80000) + '\nnext needle\n');
    const result = await call('grep', { pattern: 'needle', literal: true });
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /^log:1: .*🐦OKneedleά.*\nlog:2: next needle/);
    assert.equal(result.content.isWellFormed(), true);
    assert.doesNotMatch(result.content, /\ufffd/);
  });
}

test('a project-relative path glob keeps the rg dialect under literal directory metacharacters', { skip: !local.rg }, async t => {
  const { put, call } = fixture(t, local);
  put('.gitignore', '*.old\n');
  put('app/[id]/lib/input.ts', 'PROBE');
  put('app/[id]/main.ts', 'probe');
  for (const [glob, text] of [['lib/*.ts', 'lib/input.ts:1: PROBE'], ['./lib/*.ts', 'lib/input.ts:1: PROBE'], ['!lib/*.ts', 'main.ts:1: probe']]) {
    const result = await call('grep', { path: 'app/[id]', pattern: '(?i)probe', glob });
    assert.equal(result.content, text);
    assert.equal(result.details.backend, 'rg');
  }
});

for (const name of ['A.log', 'Z.log']) test('a late binary warning in ' + name + ' preserves all other matches', { skip: !local.rg }, async t => {
  const { put, call } = fixture(t, local);
  put(name, 'probe\n' + 'x'.repeat(145000) + '\n\0');
  put('B.txt');
  const result = await call('grep', { pattern: 'probe' });
  assert.match(result.content, /B\.txt:1: probe/);
  assert.match(result.content, /incomplete.*binary/i);
  assert.equal(result.isError, true);
  assert.equal(result.details.incomplete, true);
});

test('a split binary notice before a unicode path cannot obscure that path', async t => {
  const { put, call } = fixture(t);
  put('α.c');
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      const bytes = Buffer.from('./bin: binary file matches (found "\\0" byte around offset 2)\n./α.c\0' + '1:1:probe\n');
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
      child.stdout.end(); child.emit('close', 0);
    });
    return child;
  };
  const result = await call('grep', { pattern: 'probe' }, { spawn, binaries: { rg: 'synthetic' } });
  assert.match(result.content, /α\.c:1: probe/);
  assert.equal(result.details.incomplete, true);
});

test('existing entries use the same path permissions, link and grant checks as direct tool reads', async t => {
  const { root, file, put } = fixture(t);
  const { resolveToolPath, existingEntry } = await import('../../../src/core/tools/path.js');
  put('src/a.js'); put('../allowed/extra'); put('../allowed/private/secret');
  const paths = ['src/a.js', '../allowed/extra', '../allowed/private/secret'];
  if (process.platform !== 'win32') {
    fs.symlinkSync('src', file('alias'), 'dir');
    fs.symlinkSync('a.js', file('src/linked.js'));
    fs.symlinkSync('../allowed', file('jump'), 'dir');
    paths.push('alias/a.js', 'src/linked.js', 'jump/extra');
  }
  for (const grants of [[], [{ path: file('../allowed'), mode: 'read' }], [{ path: file('../allowed/extra'), mode: 'read' }]]) {
    const ctx = { root, extraRoots: grants, protectedRoots: [{ category: 'credentials', path: file('../allowed/private') }] };
    for (const name of paths) {
      let allowed = true;
      try { resolveToolPath(ctx, file(name)); } catch { allowed = false; }
      if (allowed) assert.ok(existingEntry(ctx, file(name)).isFile());
      else assert.throws(() => existingEntry(ctx, file(name)), /escapes|Link\/reparse/);
    }
  }
});

test('worker sniffs a large sparse binary before allocating for its contents', { skip: process.platform === 'win32' }, async t => {
  const { put, file, call } = fixture(t);
  put('A.txt', 'evidence');
  put('B.bin', '');
  fs.truncateSync(file('B.bin'), 3 * 1024 ** 3);
  assert.equal(await ok(call('grep', { pattern: 'evidence' })), 'A.txt:1: evidence');
});

test('worker keeps valid later lines when one regex line is too large, and handles a literal across it', async t => {
  const { put, call } = fixture(t);
  put('long', 'a'.repeat(5 * 1024 ** 2) + 'target\nfinal target');
  const regex = await call('grep', { pattern: 't.rget' });
  assert.equal(regex.details.incomplete, true);
  assert.equal(regex.isError, true);
  assert.match(regex.content, /^long:2: final target[\s\S]*incomplete/i);
  const fixed = await call('grep', { pattern: 'target', literal: true });
  assert.equal(fixed.isError, false);
  assert.match(fixed.content, /^long:1: .*target.*\nlong:2: final target/);
});

for (const status of [0, 1]) test('a finder reporting an unreadable folder keeps results and marks them incomplete, exit ' + status, async t => {
  const { put, call } = fixture(t);
  put('A.js'); put('B.js');
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end('./B.js\0./A.js\0');
      child.stderr.end('folder unavailable');
      child.emit('close', status);
    });
    return child;
  };
  const result = await call('find', { pattern: '*.js' }, { spawn, binaries: { fd: 'synthetic' } });
  assert.equal(result.isError, true);
  assert.match(result.content, /^A.js\nB.js[\s\S]*incomplete/i);
  assert.equal(result.details.incomplete, true);
});

for (const mode of ['helper', 'worker']) test(mode + ' | a restricted subdirectory cannot silently disappear from find', {
  skip: process.platform === 'win32' || process.getuid?.() === 0 || mode === 'helper' && !local.fd,
}, async t => {
  const { file, put, call } = fixture(t, mode === 'helper' ? local : {});
  put('a.js'); put('hidden/example.js');
  fs.chmodSync(file('hidden'), 0);
  try {
    const result = await call('find', { pattern: '*.js' });
    assert.equal(result.isError, true);
    assert.match(result.content, /^a\.js[\s\S]*incomplete/i);
    assert.equal(result.details.incomplete, true);
  } finally { fs.chmodSync(file('hidden'), 0o700); }
});

test('long but valid globs with repeated groups complete even for a near miss', t => {
  // A subprocess deadline also catches a future synchronous regression.
  const source = new URL('../../../src/core/tools/glob.js', import.meta.url).href;
  const program = [
    'import { globMatcher } from ' + JSON.stringify(source) + ';',
    'import assert from "node:assert/strict";',
    'for (const p of ["*a".repeat(12), "{a,aa}".repeat(30)]) {',
    '  const match = globMatcher(p + ".js");',
    '  assert.equal(match("a".repeat(48) + ".js"), true);',
    '  assert.equal(match("a".repeat(48) + ".ts"), false);',
    '}',
    'assert.ok(globMatcher("{".repeat(12000) + "*.swift" + "}".repeat(12000))("View.swift"));',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', program], { timeout: 2000, stdio: 'pipe' });
});

test('glob syntax composes without changing the existing UTF-16 and path rules', async () => {
  const { globMatcher } = await import('../../../src/core/tools/glob.js');
  for (const [pattern, name, yes] of [
    ['**/a*/b?.[!x]', 'a/b2.c', true], ['**/a*/b?.[!x]', 'a/b2.x', false],
    ['src/**/{a,{b,c}}.ts', 'src/core/c.ts', true], ['foo**', 'foo/bar', true],
    ['*', 'a/b', true], ['**/x', 'xxx', false], ['**/x', '/x', true],
    ['??', '🙂', true], ['?', '🙂', false], ['{x,}y', 'y', true],
    ['Ö.[ä]', 'Ö.ä', true], ['Α?', 'Αβ', true], ['[a/b]', '/', false],
    ['.\\**\\*.swift', 'Folder\\View.swift', true], ['a*b', 'a/b', false],
  ]) assert.equal(globMatcher(pattern)(name), yes, pattern + ' on ' + name);
  assert.equal(globMatcher('*.txt', { basename: false })('a/b.txt'), false);
  assert.equal(globMatcher('ö.[ß]', { nocase: true })('Ö.ß'), true);
  assert.throws(() => globMatcher('[z-a]'));
  assert.throws(() => globMatcher('*.{md,txt'), /unclosed brace/);
});

test('fallback find publishes a usable sample before the final sorted results', async t => {
  const { root, put } = fixture(t);
  put('b.txt'); put('a.txt');
  const { Worker } = await import('node:worker_threads');
  const worker = new Worker(new URL('../../../src/core/tools/search-worker.js', import.meta.url), {
    workerData: { args: { pattern: '*.txt' }, tool: 'find', ctx: { root }, scope: { base: root, parents: [] } },
  });
  const messages = [];
  worker.on('message', value => messages.push(value));
  await new Promise((resolve, reject) => worker.once('exit', resolve).once('error', reject));
  assert.match(messages[0].partial?.content ?? '', /^[ab]\.txt/);
  assert.equal(messages.at(-1).result.content, 'a.txt\nb.txt');
});

test('a complex filename pattern runs off-thread even with a helper available', async t => {
  const { put, call } = fixture(t);
  const name = 'x'.repeat(48) + '.txt';
  put(name);
  let spawns = 0;
  const result = await call('find', { pattern: '*x'.repeat(24) + '.txt' }, {
    binaries: { fd: 'injected' }, spawn() { spawns++; throw Error('unexpected main-thread search'); },
  });
  assert.equal(spawns, 0);
  assert.equal(result.isError, false);
  assert.equal(result.details.backend, 'worker');
  assert.equal(result.content, name);
});
