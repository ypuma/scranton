import '../isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { childEnv, launch } from '../../../src/core/tools/process.js';
import { pipelineChildEnv } from '../../../src/core/pipeline-command.js';

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/child-environment.json', import.meta.url)));
const all = Object.fromEntries([...fixture.keep, ...fixture.drop].map(name => [name, 'fixture']));

test('tool launch and Pipeline strip ambient credentials and retain Git identity', () => {
  const clean = childEnv(all);
  assert.deepEqual(Object.keys(clean), fixture.keep);
  assert.deepEqual(childEnv(clean), clean);
  const credentials = resolve('.scratch/pipeline/fixtures/keys');
  const prepared = pipelineChildEnv({ ...all, SCRANTON_CREDENTIALS_DIR: credentials, SCRANTON_SANDBOX_HELPER: 'helper' });
  assert.equal(prepared.SCRANTON_CREDENTIALS_DIR, credentials);
  assert.equal(prepared.SCRANTON_SANDBOX_HELPER, 'helper');
  assert.deepEqual(Object.keys(prepared).filter(name => !name.startsWith('SCRANTON_')), fixture.keep);
  for (const name of fixture.drop) if (name !== 'SCRANTON_CREDENTIALS_DIR') assert.equal(prepared[name], undefined, name);
});

const python = resolve('.scratch/pipeline/venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
test('Team launches read same-size Python edits even when their timestamp is unchanged', { skip: !fs.existsSync(python) }, async t => {
  const parent = resolve('.scratch/pipeline/fixtures');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(join(parent, 'same-second-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture_value.py');
  const env = { ...process.env, PYTHONPYCACHEPREFIX: join(dir, 'cache') };
  delete env.PYTHONDONTWRITEBYTECODE;
  async function check(value) {
    fs.writeFileSync(file, 'value = ' + value + '\n');
    fs.utimesSync(file, 1700000000, 1700000000);
    let output = '';
    const result = await launch(python, ['-c', 'from fixture_value import value; print(value)'], { env }, {
      cwd: dir, onStdout: data => { output += data; }, onStderr: data => { output += data; },
    });
    assert.equal(result.code, 0, output);
    return output.trim();
  }
  assert.equal(await check(1), '1');
  assert.equal(await check(2), '2');
});
