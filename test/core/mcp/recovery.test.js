import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scratch, canRunScripts } from './setup.js';

for (const backend of ['sqlite', 'dbos']) for (const point of ['during', 'between', 'after']) {
  const dbos = backend === 'dbos', url = process.env.SCRANTON_TEST_DBOS_URL;
  const skip = !canRunScripts || dbos && !url && 'Disposable PostgreSQL required';
  test(backend + ' · kill the workflow host ' + point + ' MCP calls and recover without duplicates', { skip }, async t => {
    const { dir, env, requests } = await scratch(t);
    const run = phase => spawnSync(process.execPath, [path.join(import.meta.dirname, 'recovery-child.js'), dir, phase, point], {
      cwd: dir, env: { ...env, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', ...(dbos && { SCRANTON_TEST_DBOS_URL: url }) },
      encoding: 'utf8', timeout: dbos ? 30000 : 8000,
    });
    const first = run('crash');
    assert.equal(first.status, 77, first.stdout + first.stderr);
    const second = run('recover');
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal((await requests()).filter(r => r.method === 'tools/call').length, 1);
    const { tool } = JSON.parse(second.stdout);
    const outcomes = (await fs.readFile(path.join(dir, 'ends.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    if (point === 'during') {
      assert.match(tool.content, /outcome unknown/i);
      assert.ok(outcomes.some(e => e.step === 'tool:0:0:mcp:0' && e.uncertain));
    } else if (point === 'between') {
      assert.match(tool.content, /not sent/i);
      assert.doesNotMatch(tool.content, /outcome unknown/i);
    } else {
      assert.equal(tool.content, 'Script completed\n10');
      assert.equal(tool.isError, false);
    }
  });
}
