// Real Scranton orchestrator, SQLite, HTTP approvals, native isolation and stdio transport.
// Only the language model and MCP service are local fixtures. Never open a user profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { desktopEnv } from './mac-bundle.mjs';

const linux = process.platform === 'linux';
assert.ok(linux || process.platform === 'darwin', 'Code Mode requires Linux or macOS');
if (process.argv[2]) assert.equal(process.platform, 'darwin', 'Bundle verification requires macOS');
const repo = path.resolve(import.meta.dirname, '..');
const app = process.argv[2] && fs.realpathSync(process.argv[2]);
if (app) assert.equal(fs.realpathSync(process.execPath), path.join(app, 'Contents/MacOS/scranton-node'));
const root = app ? path.join(app, 'Contents/Resources/app') : repo;
const parent = path.join(repo, '.scratch/code-mode');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(path.join(parent, 'v-'));
for (const name of Object.keys(process.env)) delete process.env[name];
const dirs = { HOME: 'home', SCRANTON_CREDENTIALS_DIR: 'creds', PI_CODING_AGENT_DIR: 'pi', TMPDIR: 'tmp', SCRANTON_ISOLATION_ROOT: 'i' };
for (const [name, dir] of Object.entries(dirs)) {
  fs.mkdirSync(process.env[name] = path.join(folder, dir), { mode: 0o700 });
}
Object.assign(process.env, {
  TMP: process.env.TMPDIR, TEMP: process.env.TMPDIR,
  ...(linux ? { PATH: path.dirname(fs.realpathSync(process.execPath)) + ':/usr/bin:/bin' } : desktopEnv(app || repo, process.env.HOME)),
  LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  MCP_FIXTURE_KEY: 'DEMO_PRIVATE_HEADER_2194',
});
if (!app) delete process.env.SCRANTON_SANDBOX_HELPER;
const source = file => import(pathToFileURL(path.join(root, 'src', file + '.js')));
const { loadConfig } = await source('core/config');
const { Orchestrator } = await source('core/orchestrator');
const { createScriptedProvider, getModel } = await source('core/llm/index');
const { startAgent, shutdownAgentRuntimes } = await source('core/agent/index');
const { startVisualizerServer } = await source('server/visualizer-server');
const workspace = path.join(folder, 'workspace'), hiveDir = path.join(folder, 'state');
const wire = path.join(folder, 'calls.jsonl');
fs.mkdirSync(workspace);
const settings = { mcpServers: { 'sales-db': { command: process.execPath, args: [path.join(repo, 'test/core/mcp/fixture.js'), wire],
  env: { TEST_SECRET: '${MCP_FIXTURE_KEY}' }, tools: ['get-item'] } } };
fs.writeFileSync(path.join(process.env.SCRANTON_CREDENTIALS_DIR, 'mcp.json'), JSON.stringify(settings), { mode: 0o600 });
fs.writeFileSync(path.join(workspace, '.mcp.json'), '{"mcpServers":{"project":{"command":"untrusted-local-fake"}}}');
const tool = (id, code) => ({ id, name: 'codemode', arguments: { code } });
const request = `
  const rows = await Promise.all([1, 2, 3].map(async id => {
    try { return (await tools.mcp__sales_db__get_item({id})).structuredContent; }
    catch (e) { return { denied: /denied/.test(e.message) }; }
  }));
  store('sum',rows.reduce((n,r) => n + (r.amount || 0), 0));
  return { denied: rows[1].denied, concurrent: rows.some(r => r.overlap === 2), secretMasked: rows[0].env === '[redacted]' };`;
const turns = [
  { toolCalls: [tool('search', 'return (await searchTools("ledger")).map(t=>t.name)')] },
  { toolCalls: [tool('calculate', request)] },
  { toolCalls: [tool('summary', 'return load("sum")')] },
  { text: 'Sum is 40. [TASK_COMPLETE]' },
];
async function verify(role, network) {
  const events = [], seen = new Set(), answers = [];
  let deniedDecision;
  const enabled = network !== 'none';
  const config = loadConfig({ cwd: folder, env: {}, fileConfig: {
    workspace, hiveDir, execution: { sandbox: { mode: 'scranton', network } },
    approvals: { tools: [], timeoutSeconds: 8 }, agentTimeoutMinutes: 1,
  } });
  const provider = createScriptedProvider(enabled ? turns : [{ text: 'Offline. [TASK_COMPLETE]' }]);
  const orchestrator = new Orchestrator({ config, noPlan: true, onBreaker: 'abort', listener: e => events.push(e),
    startRunner(options) {
      assert.equal(options.agentId, role);
      assert.ok(options.sandbox);
      assert.equal(Boolean(options.mcp), enabled);
      return startAgent({ ...options, model: getModel('openai', 'gpt-4o'), llm: provider });
    },
  });
  orchestrator.standaloneAgent = role;
  const server = await startVisualizerServer({ hiveDir, publicDir: path.join(root, 'visualizer/public'), port: 0, control: { workspace, auth: { close() {} } } });
  const http = body => fetch(server.url + '/api/approvals', {
    headers: { 'x-scranton-client': '1', 'content-type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
  });
  const start = performance.now();
  let finished = false;
  const task = orchestrator.run('Use MCP to total the approved records.').finally(() => { finished = true; });
  try {
    while (!finished && performance.now() - start < 15000) {
      await sleep(20);
      if (!enabled || !fs.existsSync(path.join(hiveDir, 'dbos.sqlite'))) continue;
      const response = await http();
      assert.equal(response.status, 200);
      for (const card of (await response.json()).approvals) {
        const { step, workflowId, callId, args, mcp } = card;
        if (seen.has(step)) continue;
        seen.add(step);
        assert.equal(step, 'tool:1:0:mcp:' + answers.length);
        assert.equal(mcp.server, 'sales-db');
        assert.equal(mcp.tool, 'get-item');
        assert.deepEqual(args, { id: answers.length + 1 });
        const approved = args.id !== 2;
        const verdict = { step, workflowId, callId, approved };
        const wrong = await http({ ...verdict, step: 'tool:1:0' });
        assert.equal(wrong.status, 404, 'An approval for the parent step must be rejected');
        if (!approved) deniedDecision = verdict;
        const decision = await http(verdict);
        assert.equal(decision.status, 202);
        answers.push(approved);
      }
    }
    const result = await task;
    assert.equal(result.status, 'success', result.summary);
    const tools = provider.calls[0].context.tools;
    assert.equal(tools.filter(t => t.name === 'codemode').length, enabled ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(tools), /mcp__sales_db__get_item|untrusted-local-fake|ledger entry/);
    const elapsedMs = Math.round(performance.now() - start);
    if (!enabled) return { role, network, advertised: false, elapsedMs };
    assert.deepEqual(answers, [true, false, true]);
    const stale = await http({ ...deniedDecision, approved: true });
    assert.equal(stale.status, 404, 'A completed denial must not be reversible');
    const messages = provider.calls.at(-1).context.messages.filter(m => m.role === 'toolResult');
    assert.equal(messages.length, 3);
    assert.equal(messages[0].content, 'Script completed\n["mcp__sales_db__get_item"]');
    assert.equal(messages[1].content, 'Script completed\n{"denied":true,"concurrent":true,"secretMasked":true}');
    assert.equal(messages[2].content, 'Script completed\n40');
    const nested = events.filter(e => e.type === 'agent_tool' && e.parentToolCallId);
    assert.equal(nested.length, 3);
    const statuses = nested.map(event => events.find(e => e.toolResult?.toolCallId === event.toolCallId)?.toolResult?.outcome);
    assert.deepEqual(statuses, ['ok', 'denied', 'ok']);
    assert.doesNotMatch(JSON.stringify([events, messages]), /DEMO_PRIVATE_HEADER|large-data-|fixture\.js/);
    return { role, network, elapsedMs, modelToolsAdded: 1, outcomes: statuses,
      intermediateTextBytes: Buffer.byteLength('large-data-'.repeat(5000)) * 2,
      scriptOutputBytes: messages.reduce((total, m) => total + Buffer.byteLength(m.content), 0) };
  } finally {
    if (!finished) orchestrator.abort('verification stopped');
    await task.catch(() => {});
    await server.close();
  }
}

try {
  if (linux) {
    const { verifyIsolation } = await source('core/code-mode/runner');
    assert.ok(await verifyIsolation(), 'Linux Code Mode requires working bubblewrap isolation');
  }
  const results = [];
  let serverCalls = 0;
  for (const [role, network] of [['pam', 'allow'], ['dwight', 'allow'], ['dwight', 'none']]) {
    const result = await verify(role, network);
    const requests = fs.readFileSync(wire, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const calls = requests.filter(r => r.method === 'tools/call');
    const ids = calls.slice(serverCalls).map(c => c.params.arguments.id).sort();
    assert.deepEqual(ids, network === 'allow' ? [1, 3] : [], role + ' sent unexpected MCP requests');
    results.push({ ...result, serverIds: ids });
    serverCalls = calls.length;
  }
  assert.equal(serverCalls, 4);
  console.log(JSON.stringify({ root, node: process.version, platform: process.platform, arch: process.arch,
    transport: 'stdio', scripted: true, results, serverCalls }));
} finally {
  await shutdownAgentRuntimes();
  fs.rmSync(folder, { recursive: true, force: true });
}
