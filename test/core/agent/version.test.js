// Parse the exact inputs of the replay fingerprint. The child parses imports
// without executing production modules, worker scripts or provider code.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

if (process.argv[2] === '--dependencies') {
  const sources = new Map();
  const original = fs.readFile;
  const { agentAppVersion } = await import('../../../src/core/agent/index.js');
  fs.readFile = async (path, ...args) => {
    const data = await original(path, ...args);
    sources.set(pathToFileURL(path).href, String(data));
    return data;
  };
  try { await agentAppVersion(); } finally { fs.readFile = original; }

  const core = new URL('../../../src/core/', import.meta.url);
  const required = new Map([['agent/index.js', 'entrypoint'], ['sandbox.js', 'sandbox factory']]);
  for (const [file, text] of sources) {
    if (!file.endsWith('.js')) continue;
    const parsed = new vm.SourceTextModule(text, { identifier: file });
    const specifiers = parsed.moduleRequests?.map(request => request.specifier) ?? [...parsed.dependencySpecifiers];
    // Literal lazy adapters and worker URLs aren't static module requests.
    for (const match of text.matchAll(/\b(?:import|new URL)\(\s*['"](\.[^'"]+\.(?:js|json))['"]/g)) specifiers.push(match[1]);
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const target = new URL(specifier, file).href;
      assert.ok(target.startsWith(core.href), 'Unversioned source outside core: ' + target);
      required.set(target.slice(core.href.length), file.slice(core.href.length));
    }
  }
  for (const file of ['llm/models.json', 'durable/dbos.js', 'tools/search-worker.js']) assert.ok(required.has(file), file);
  const missing = [...required].filter(([file]) => !sources.has(new URL(file, core).href));
  assert.deepEqual(missing, [], 'Replay fingerprint omits a dependency and its importer');
} else {
  test('agent replay version includes local imports, lazy database adapters, worker code and model catalogues', () => {
    execFileSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), '--dependencies'], { stdio: 'pipe' });
  });
}
