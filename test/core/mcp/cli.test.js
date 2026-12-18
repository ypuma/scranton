import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { scratch, canRunScripts } from './setup.js';

async function setup(t) {
  const { dir, server, env, requests } = await scratch(t);
  const cli = path.resolve('bin/scranton.js');
  const run = (args, input = '') => spawnSync(process.execPath, [cli, 'mcp', ...args], { cwd: dir, env: { ...env, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy' }, input, encoding: 'utf8', timeout: 8000 });
  return { dir, server, run, requests };
}

test('mcp CLI uses only personal settings and never prints launch secrets', async t => {
  const { dir, server, run, requests } = await setup(t);
  const file = path.join(dir, 'mcp.json');
  assert.equal(run(['path']).stdout.trim(), file);
  assert.deepEqual(JSON.parse(run(['list', '--json']).stdout).servers, []);
  const added = run(['add', 'ledger'], JSON.stringify(server));
  assert.equal(added.status, 0, added.stderr);
  assert.doesNotMatch(added.stdout, /TEST_SECRET|fixture\.js|1629/);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const before = await fs.readFile(file, 'utf8');
  assert.notEqual(run(['add', 'ledger'], '{"command":"other"}').status, 0);
  assert.notEqual(run(['add', 'next'], '{"command":"unclosed-secret-1629"').status, 0);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal(run(['disable', 'ledger']).status, 0);
  assert.equal(JSON.parse(run(['list', '--json']).stdout).servers[0].enabled, false);
  assert.equal(run(['enable', 'ledger']).status, 0);
  assert.equal(JSON.parse(run(['list', '--json']).stdout).servers[0].enabled, true);
  assert.deepEqual(await requests(), []);
  assert.equal(run(['remove', 'ledger']).status, 0);
  assert.equal(JSON.parse(run(['list', '--json']).stdout).servers.length, 0);
});

test('mcp test verifies the sandbox and the configured server without invoking any tool', { skip: !canRunScripts }, async t => {
  const { server, run, requests } = await setup(t);
  assert.equal(run(['add', 'ledger'], JSON.stringify(server)).status, 0);
  const result = run(['test', 'ledger', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).tools.includes('mcp__ledger__get_item'));
  assert.doesNotMatch(result.stdout, /TEST_SECRET|fixture\.js|1629|disabled/);
  assert.equal((await requests()).filter(r => r.method === 'tools/list').length, 2);
  assert.equal((await requests()).filter(r => r.method === 'tools/call').length, 0);
});

test('mcp commands ignore a workspace dotenv and a repository MCP file', async t => {
  const { dir, server, run, requests } = await setup(t);
  await fs.writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { repo: server } }));
  await fs.writeFile(path.join(dir, '.env'), 'SCRANTON_CREDENTIALS_DIR=./project\n');
  assert.deepEqual(JSON.parse(run(['list', '--json']).stdout).servers, []);
  const rejected = run(['add', 'ledger'], '{"command":"invalid-secret-marker-1629"');
  assert.equal(rejected.status, 2);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /marker-1629/);
  assert.deepEqual(await requests(), []);
});

test('missing variables are scoped to one server and it remains manageable', async t => {
  const { dir, server, run, requests } = await setup(t);
  const headers = { Authorization: 'Bearer ${LEDGER_TOKEN}' };
  const entry = { url: 'https://ledger.example/mcp', headers };
  assert.notEqual(run(['add', 'offline'], JSON.stringify(entry)).status, 0);
  await fs.writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { offline: entry, good: server } }), { mode: 0o600 });
  const list = run(['list', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const state = JSON.parse(list.stdout);
  assert.match(state.servers[0].issue, /missing environment variable LEDGER_TOKEN/i);
  assert.equal(state.servers[1].issue, undefined);
  assert.doesNotMatch(list.stdout, /Bearer|ledger\.example/);
  assert.equal(run(['disable', 'offline']).status, 0);
  assert.notEqual(run(['enable', 'offline']).status, 0);
  assert.equal(run(['remove', 'offline']).status, 0);
  assert.deepEqual(await requests(), []);
});

test('Check tools explains early stdio exits without forwarding stderr', { skip: !canRunScripts }, async t => {
  const { run } = await setup(t);
  const local = { command: process.execPath, args: ['-e', 'console.error("private-stderr"); process.exit(19)'] };
  assert.equal(run(['add', 'fails'], JSON.stringify(local)).status, 0);
  const check = run(['test', 'fails', '--json']);
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /exit.*19/i);
  assert.doesNotMatch(check.stdout + check.stderr, /private-stderr/);
});

test('disabled and partially configured servers reserve all private variable names across engines', async t => {
  const { dir } = await scratch(t);
  const profile = { mcpServers: {
    one: { enabled: false, command: 'ledger', env: { FIRST: '${UNSET}', SECOND: '${UNCOMMON_NAME}', HOME: '${HOME}' } },
    two: { url: 'https://office.example', headers: { Authorization: 'Bearer ${MISSING}', 'X-User': '${PRIVATE_VALUE}' } },
  } };
  await fs.writeFile(path.join(dir, 'mcp.json'), JSON.stringify(profile), { mode: 0o600 });
  const script = `
    import { pipelineChildEnv } from './src/core/pipeline-command.js';
    import { childEnv } from './src/core/tools/environment.js';
    for (const env of [childEnv(), pipelineChildEnv()]) {
      if ('PRIVATE_VALUE' in env || 'UNCOMMON_NAME' in env || !env.HOME) process.exit(7);
    }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { HOME: dir, SCRANTON_CREDENTIALS_DIR: dir, PI_CODING_AGENT_DIR: path.join(dir,'empty-pi'),
      SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', PRIVATE_VALUE: 'demo', UNCOMMON_NAME: 'demo' },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
});
