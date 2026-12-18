import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';

// Parse static imports without running a CLI, child adapter or worker entry point.
// Worker URLs and import() are separate edges in the agent version test.
if (process.argv[2] === '--graph') {
  const root = new URL('../../', import.meta.url);
  const shared = new URL('visualizer/public/js/', root).href;
  const done = new Set(), stack = new Set(), cycles = [], entries = new Set();
  const relative = url => url.slice(root.href.length);

  function visit(file) {
    if (done.has(file)) return;
    if (stack.has(file)) {
      const chain = [...stack];
      cycles.push([...chain.slice(chain.indexOf(file)), file].map(relative));
      return;
    }
    const browser = file.startsWith(shared);
    stack.add(file);
    const parsed = new vm.SourceTextModule(fs.readFileSync(new URL(file), 'utf8'), { identifier: file });
    const specifiers = parsed.moduleRequests?.map(request => request.specifier) ?? parsed.dependencySpecifiers;
    for (const specifier of specifiers) {
      if (browser) assert.ok(specifier.startsWith('.'), relative(file) + ' cannot use host imports');
      if (!specifier.startsWith('.')) continue;
      const dependency = new URL(specifier, file).href;
      assert.ok(dependency.startsWith(root.href), relative(file) + ' imports outside the package');
      if (browser) assert.ok(dependency.startsWith(shared), relative(file) + ' imports private code');
      if (!browser && dependency.startsWith(shared)) entries.add(dependency);
      if (dependency.endsWith('.js') || dependency.endsWith('.mjs')) visit(dependency);
    }
    stack.delete(file);
    done.add(file);
  }

  for (const dir of ['src/', 'tools/']) {
    const base = new URL(dir, root);
    for (const name of fs.readdirSync(base, { recursive: true })) {
      if (/\.(?:mjs|js)$/.test(name)) visit(new URL(name.split(path.sep).join('/'), base).href);
    }
  }
  assert.deepEqual(cycles, [], 'Static module cycles');
  // The actual shared modules must also load without any browser globals.
  for (const file of entries) await import(file);
  console.log(JSON.stringify({ visited: done.size, entries: entries.size }));
} else {
  test('host code has no static import cycles and public helpers load without a DOM', () => {
    const args = ['--experimental-vm-modules', fileURLToPath(import.meta.url), '--graph'];
    const graph = JSON.parse(execFileSync(process.execPath, args, { stdio: 'pipe', encoding: 'utf8' }));
    assert.ok(graph.visited && graph.entries);
  });
}
