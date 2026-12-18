// Run with the matching Node executable, optionally passing the .app bundle.
// Every approval targets a new scripted demo. No user project or model is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

assert.equal(process.platform, 'darwin');
const repo = path.resolve(import.meta.dirname, '..');
const bundle = process.argv[2] && fs.realpathSync(process.argv[2]);
if (bundle) assert.equal(fs.realpathSync(process.execPath), path.join(bundle, 'Contents/MacOS/scranton-node'));
const root = bundle ? path.join(bundle, 'Contents/Resources/app') : repo;
const parent = path.join(repo, '.scratch/pipeline');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(path.join(parent, 'verify-seatbelt-'));
for (const key of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR']) {
  fs.mkdirSync(process.env[key] = path.join(folder, key));
}
delete process.env.SCRANTON_PIPELINE_COMMAND;
const { probePipelineNative, execPipeline, resolvePipelineCommand } =
  await import(pathToFileURL(path.join(root, 'src/core/pipeline-command.js')));
const { allocationTargets } = await import(pathToFileURL(path.join(root, 'src/core/pipeline-allocations.js')));
const { commitRemoval, finishRemoval } = await import(pathToFileURL(path.join(root, 'src/core/removal.js')));
const spec = resolvePipelineCommand();
assert.equal(spec.source, bundle ? 'bundled' : 'dev');
const capability = await probePipelineNative(spec);
console.log(JSON.stringify({ runner: spec.source, platform: process.platform, arch: process.arch, capability }));
assert.equal(capability.platform, 'darwin');

async function invoke(...args) {
  const { code, value, error } = await execPipeline(spec, args, { timeoutMs: 90000 });
  assert.equal(error, null);
  assert.ok(['succeeded', 'awaiting_approval'].includes(value?.status), JSON.stringify({ code, failure: value?.failure }));
  assert.equal(value.sandbox.backend, 'seatbelt');
  assert.equal(value.sandbox.isolated, true);
  assert.equal(value.sandbox.check_network, 'none');
  return value;
}

// Deliberately independent of the Python script and the engine's diff.
function fixture(parallel) {
  const files = {
    'calculator.py': 'def add(a, b):\n    return a - b\n',
    'test_calculator.py': 'import unittest\nfrom calculator import add\n\nclass Addition(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n',
  };
  if (parallel) {
    files['multiplier.py'] = 'def multiply(a, b):\n    return a + b\n';
    files['test_multiplier.py'] = 'import unittest\nfrom multiplier import multiply\n\nclass Multiplication(unittest.TestCase):\n    def test_multiply(self):\n        self.assertEqual(multiply(2, 3), 6)\n';
  }
  return files;
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function exactSource(run, scenario, delivered) {
  const dir = path.join(run, 'demo-source');
  const originals = fixture(scenario === 'parallel');
  const expected = { ...originals };
  if (delivered) {
    expected['calculator.py'] = 'def add(a, b):\n    return a + b\n';
    if (scenario === 'parallel') expected['multiplier.py'] = 'def multiply(a, b):\n    return a * b\n';
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(expected).sort());
  for (const [file, text] of Object.entries(expected)) {
    const target = path.join(dir, file);
    assert.ok(fs.lstatSync(target).isFile());
    assert.deepEqual(fs.readFileSync(target), Buffer.from(text));
  }
  const journal = path.join(run, 'delivery/apply-journal.json');
  const intents = path.join(run, 'delivery/apply-journal.intents');
  if (!delivered) {
    assert.ok(!fs.existsSync(journal) && !fs.existsSync(intents));
    return [];
  }
  const receipt = JSON.parse(fs.readFileSync(journal, 'utf8'));
  const changes = Object.keys(expected).filter(file => expected[file] !== originals[file]).sort();
  assert.equal(receipt.state, 'complete');
  assert.match(receipt.commit_key, /^[0-9a-f]{64}$/);
  assert.equal(receipt.identity.source, fs.realpathSync(dir));
  assert.deepEqual(receipt.identity.files, Object.fromEntries(changes.map(file =>
    [file, { action: 'M', before: sha(originals[file]), after: sha(expected[file]) }])));
  const entries = fs.readFileSync(intents, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.map(row => row[1]).sort(), changes);
  for (const [token, file, version] of entries) {
    assert.equal(token, receipt.token);
    const stat = fs.statSync(path.join(dir, file));
    assert.deepEqual(version.slice(0, 3), [stat.dev, stat.ino, stat.size]);
    assert.equal(receipt.modes[file], stat.mode & 0o777);
  }
  return changes;
}

let cases = 0;
try {
  for (const mode of ['low', 'strict']) {
    const native = capability.modes[mode];
    assert.ok(native.available && native.backend === 'seatbelt' && native.checkNetwork === 'none');
    assert.equal(native.setupNetworkAllowed, mode === 'low');
    const runs = path.join(folder, mode, 'projects/p1/chats/c1/pipeline/runs');
    const workspaces = path.join(folder, mode, 'workspaces');
    for (const scenario of ['basic', 'replan', 'parallel', 'evidence', 'answer']) {
      const start = performance.now(), gates = [];
      let status = await invoke('demo', '--run-root', runs, '--workspace-root', workspaces,
        '--conversation', '--delivery', 'apply', '--sandbox', 'scranton', '--windows-mode', mode, '--scenario', scenario);
      assert.match(status.run_id, /^[0-9a-f]{12}$/);
      const run = path.join(runs, status.run_id);
      while (status.pending) {
        const { gate, digest } = status.pending;
        assert.ok(gates.length < 5);
        exactSource(run, scenario, false);
        gates.push(gate);
        status = await invoke('resume', '--run-dir', run, '--gate', gate, '--digest', digest, '--decision', 'approve');
      }
      assert.equal(status.status, 'succeeded');
      assert.equal(status.sandbox.windows_mode, mode);
      assert.deepEqual(gates, scenario === 'answer' ? [] : scenario === 'replan' ? ['plan', 'plan', 'delivery'] : ['plan', 'delivery']);
      const applied = exactSource(run, scenario, scenario !== 'answer');
      const reply = JSON.parse(fs.readFileSync(path.join(run, 'delivery/reply.json'), 'utf8'));
      assert.equal(reply.kind, scenario === 'answer' ? 'answer' : 'result');
      if (scenario !== 'answer') {
        const report = fs.readFileSync(path.join(run, 'delivery/report.md'), 'utf8');
        assert.match(report, /macOS Seatbelt runs checks offline/);
        assert.doesNotMatch(report, /Windows (?:AppContainer|Low integrity)/);
      }
      assert.ok(!fs.readdirSync(path.join(run, 'native-control')).some(f => f.startsWith('call-')));
      const ms = Math.round(performance.now() - start);
      const workspace = path.join(workspaces, status.run_id);
      const candidates = () => allocationTargets(run, workspaces, workspaces, status.run_id);
      const owned = candidates();
      assert.equal(owned.length, 2);
      assert.ok(owned.every(target => !target.retain));
      assert.deepEqual(fs.readdirSync(path.join(run, 'allocations')), ['main.json']);
      // Cross-language proof. A copy at the same path does not inherit the
      // original's authority, even with an otherwise identical marker.
      fs.renameSync(workspace, workspace + '-own');
      fs.cpSync(workspace + '-own', workspace, { recursive: true });
      assert.ok(candidates().every(target => target.retain));
      assert.throws(() => commitRemoval(folder, [], owned, () => {}, () => false), /verify/);
      fs.rmSync(workspace, { recursive: true });
      fs.renameSync(workspace + '-own', workspace);
      const plan = commitRemoval(folder, [], candidates(), () => {}, () => true);
      assert.equal(await finishRemoval(plan, false), undefined);
      assert.equal(fs.existsSync(workspace), false);
      assert.ok(!fs.readdirSync(workspaces).length);
      cases++;
      console.log(JSON.stringify({ mode, scenario, gates, applied, reply: reply.kind, ms, verifiedCleanup: true }));
    }
  }
  assert.equal(cases, 10);
} finally { fs.rmSync(folder, { recursive: true, force: true }); }
