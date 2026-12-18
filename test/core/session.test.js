import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { tempDir } from './helpers.js';
import { runCli, SHORT_HELP, HELP } from '../../src/core/cli.js';
import { createSession, interpret, tokenize, SessionUsageError, matchRole, modelRoles, roleRows, modelRows, thinkingRows, registryRunConfig } from '../../src/core/session.js';
import { cmdPipeline, pipelineModels } from '../../src/core/pipeline-cli.js';
import { loadConfig, PACKAGE_ROOT } from '../../src/core/config.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { Orchestrator } from '../../src/core/orchestrator.js';

const SCRATCH = '.scratch/session/tmp';
const modelsEnv = Object.fromEntries(['MICHAEL', 'DWIGHT', 'ANGELA'].flatMap((role) => [[`SCRANTON_${role}_PROVIDER`, 'openai'], [`SCRANTON_${role}_MODEL`, 'test-model']]));
const NO_RUNTIME = 'No bundled or development Pipeline runtime found';

function fixture(t) {
  const dir = tempDir(t, 'session-', SCRATCH), ws = path.join(dir, 'ws'), data = path.join(dir, 'data');
  fs.mkdirSync(ws);
  return { dir, ws, data };
}

function fakeUi() {
  const ui = { notices: [], runs: [], outside: [], cleared: 0,
    notice(text) { ui.notices.push(text); },
    async run(argv) { ui.runs.push(argv); return 0; },
    async interactive(argv) { ui.outside.push(argv); return 0; },
    clear() { ui.cleared++; } };
  return ui;
}

// Never the real credential store: the model list is always injected.
const noAccounts = async () => ({ providers: [], automatic: null });
const PROVIDERS = [{ id: 'openai', label: 'OpenAI', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: true }, { id: 'gpt-mini', name: 'GPT Mini', reasoning: false }] },
  { id: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-x', name: 'Claude X', reasoning: true }] }];
const someAccounts = async () => ({ providers: PROVIDERS, automatic: { provider: 'openai', model: 'gpt-6.2-sol' } });

function open(f, { values = {}, pipeline = true, listModels = noAccounts, ...rest } = {}) {
  return createSession({ values: { data: f.data, workspace: f.ws, ...values }, env: {}, cwd: f.dir, pipelineCheck: () => (pipeline ? null : NO_RUNTIME), listModels, ...rest });
}

test('no arguments without a terminal still prints the short help and opens no session', async (t) => {
  const f = fixture(t);
  let out = '';
  const stream = { isTTY: false, write(s) { out += s; } };
  const stdin = new PassThrough(); stdin.isTTY = true;
  assert.equal(await runCli([], { stdout: stream, stderr: stream, stdin, env: {}, cwd: f.dir }), 0);
  assert.equal(out, SHORT_HELP);
  assert.equal(stdin.listenerCount('keypress'), 0);
  assert.equal(fs.existsSync(f.data), false);
});

test('help topics ignore the bare session usage line', async () => {
  let out = '';
  const stream = { isTTY: false, write(s) { out += s; } };
  assert.match(HELP, /^ {2}scranton \[--workspace DIR/m);
  assert.match(SHORT_HELP, /^ {2}scranton {3,}In a terminal: chat with the agents/m);
  assert.equal(await runCli(['help', 'nothing'], { stdout: stream, stderr: stream, env: {} }), 2);
  const list = /Commands: (.*); or:/.exec(out)[1].split(', ');
  assert.ok(list.includes('run') && list.includes('pipeline'));
  assert.ok(list.every((name) => /^[a-z][\w-]*$/.test(name)), list.join(','));
  out = '';
  assert.equal(await runCli(['help', 'run'], { stdout: stream, stderr: stream, env: {} }), 0);
  assert.match(out, /^Usage:\n {2}scranton run "<request>"/);
  assert.doesNotMatch(out, /interactive session/);
});

test('session options: others are usage errors, before any screen is opened', async (t) => {
  const f = fixture(t);
  for (const [argv, pattern] of [[['--gates', 'angela'], /--gates belongs on scranton run or scranton pipeline/], [['--yes'], /--yes belongs/],
    [['--workspace', f.ws, '--project', 'abc'], /not both/], [['--data', f.data, '--workspace', f.ws, '--chat', 'abc'], /--chat needs a project/],
    [['--workspace', path.join(f.dir, 'missing')], /Workspace not found/]]) {
    let out = '', err = '';
    const stdout = { isTTY: true, write(s) { out += s; } }, stderr = { isTTY: true, write(s) { err += s; } };
    const stdin = new PassThrough(); stdin.isTTY = true;
    assert.equal(await runCli(argv, { stdout, stderr, stdin, env: {}, cwd: f.dir }), 2, argv.join(' '));
    assert.match(err, pattern);
    assert.equal(out, '', 'no alternate screen was entered');
  }
  assert.equal(fs.existsSync(f.data), false, 'nothing was registered');
  assert.doesNotThrow(() => open(f, { values: { ascii: true } }));
});

test('interpret: answers while running, commands, messages, empty input', () => {
  assert.deepEqual(interpret('/help', { running: true }), { kind: 'answer', text: '/help' });
  assert.deepEqual(interpret('/help'), { kind: 'command', text: '/help' });
  assert.deepEqual(interpret('  \n '), { kind: 'empty' });
  assert.deepEqual(interpret('--fix it'), { kind: 'message', text: '--fix it' });
});

test('the first message registers the folder and creates the chat; the second reuses it', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const s = open(f);
  assert.equal(fs.existsSync(f.data), false, 'opening registers nothing');
  assert.equal(s.state.project, null);
  assert.equal(s.state.engine, 'auto');
  assert.match(s.welcome().map(([t]) => t).join('\n'), /first message registers this folder/);
  await s.submit('Fix the add function', ui);
  await s.submit('Now add a test', ui);
  const registry = createProjectRegistry({ dataDir: f.data });
  const [project] = registry.listProjects();
  assert.equal(project.workspace, fs.realpathSync(f.ws));
  const chats = registry.listChats(project.id);
  assert.equal(chats.length, 1);
  assert.equal(chats[0].engine, 'pipeline');
  assert.equal(chats[0].title, 'Fix the add function');
  const scope = ['--data', path.resolve(f.data), '--project', project.id, '--chat', chats[0].id];
  assert.deepEqual(ui.runs, [['pipeline', ...scope, '--', 'Fix the add function'], ['pipeline', ...scope, '--', 'Now add a test']]);
  assert.match(ui.notices.join('\n'), /^Registered .* as project /m);
  assert.equal(s.resumeLine(), `scranton --project ${project.id} --chat ${chats[0].id} --data '${path.resolve(f.data)}'`);
});

test('Team without a Pipeline runtime; /new, /pipeline and /team', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  const s = open(f, { pipeline: false });
  assert.equal(s.state.engine, 'team');
  assert.match(s.routeHint('Update the help'), /Team.*unavailable/);
  assert.equal(s.routeHint('/status'), null);
  assert.match(s.welcome().map(([t]) => t).join('\n'), /Team, because the Pipeline runtime is not available \(No bundled or development Pipeline runtime found\); \/pipeline is unavailable\./);
  await s.submit('one', ui);
  await s.submit('/pipeline', ui);
  await s.submit('/new', ui);
  await s.submit('two', ui);
  assert.match(ui.notices.join('\n'), /The Pipeline is not available/);
  const chats = registry.listChats(project.id);
  assert.equal(chats.length, 2);
  assert.ok(chats.every((c) => c.engine === undefined));
  assert.deepEqual(ui.runs.map((argv) => [argv[0], argv[6], argv.at(-1)]), [['run', chats.find((c) => c.title === 'one').id, 'one'], ['run', chats.find((c) => c.title === 'two').id, 'two']]);

  const ui2 = fakeUi(), s2 = open(f);
  await s2.submit('pipe one', ui2);
  await s2.submit('/team', ui2);
  assert.match(s2.routeHint('Update the help'), /Team.*\/team/);
  await s2.submit('team one', ui2);
  await s2.submit('/model dev openai/gpt-x', ui2);
  await s2.submit('/pipeline', ui2);
  assert.match(s2.routeHint('Use separate agents'), /Pipeline.*\/pipeline/);
  await s2.submit('pipe two', ui2);
  await s2.submit('/auto', ui2);
  await s2.submit('Split the migration into milestones', ui2);
  await s2.submit('Fix the failing parser test', ui2);
  assert.deepEqual(ui2.runs.map((argv) => argv[0]), ['pipeline', 'run', 'pipeline', 'run', 'pipeline']);
  for (const argv of ui2.runs) assert.ok(!argv.includes('--model'), 'turns never carry --model; roles keep saved models');
  assert.equal(ui2.runs[2][7], '--');
  assert.equal(new Set(ui2.runs.map((argv) => argv[6])).size, 1, 'automatic and manual switches continue the same chat');
});

test('terminal hints and launches respect engine commands in one conversation', async t => {
  const f = fixture(t), ui = fakeUi(), session = open(f);
  for (const [prompt, engine] of [
    ['Use Team mode for these changes.', 'Team'],
    ['Fix the layout in Team mode.', 'Pipeline'],
    ['Bitte den Team-Modus aktivieren.', 'Team'],
    ['Wie aktiviere ich den Team-Modus?', 'Pipeline'],
  ]) {
    assert.ok(session.routeHint(prompt).startsWith(engine + ' · '));
    await session.submit(prompt, ui);
    const args = ui.runs.at(-1);
    assert.equal(args[0], engine === 'Team' ? 'run' : 'pipeline');
    assert.equal(args.at(-1), prompt);
  }
  assert.equal(ui.runs.length, 4);
  assert.equal(new Set(ui.runs.map(args => args[6])).size, 1);
});

test('auto --explain predicts the route without creating project data or starting a run', async t => {
  const f = fixture(t);
  let output = '';
  const stream = { write: value => { output += value; } };
  const env = { ...modelsEnv, SCRANTON_CREDENTIALS_DIR: process.env.SCRANTON_CREDENTIALS_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]) };
  const cli = (...args) => {
    output = '';
    return runCli(['auto', '--data', f.data, '--explain', ...args], { cwd: f.ws, env, stdin: { isTTY: false }, stdout: stream, stderr: stream });
  };
  assert.equal(await cli('Fix a parser'), 0, output);
  assert.match(output, /Pipeline.*default/i);
  for (const [prompt, engine] of [
    ['Run this on Team: update the parser.', 'team'],
    ['Team-Modus an. Repariere die Suche.', 'team'],
    ['Use the Team mode button in the toolbar.', 'pipeline'],
  ]) {
    assert.equal(await cli('--json', prompt), 0, output);
    assert.equal(JSON.parse(output).engine, engine);
  }
  assert.equal(await cli('--json', 'Run a security audit'), 0, output);
  assert.deepEqual(JSON.parse(output), { engine: 'team', reason: 'The request mentions a security audit.' });
  env.SCRANTON_PIPELINE_COMMAND = JSON.stringify([path.join(f.dir, 'missing')]);
  assert.equal(await cli('Update the parser'), 0, output);
  assert.match(output, /Team.*Pipeline is unavailable/);
  assert.equal(await cli('--yes', 'Fix it'), 2);
  assert.ok(!fs.existsSync(f.data));
  assert.deepEqual(fs.readdirSync(f.ws), []);
});

test('one-shot auto routes a Team request into an existing Pipeline chat and retains Pipeline approvals on the next prompt', async t => {
  const f = fixture(t);
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'Parser', workspace: f.ws });
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const scope = ['--data', f.data, '--project', project.id, '--chat', chat.id];
  const env = { ...modelsEnv, SCRANTON_CREDENTIALS_DIR: process.env.SCRANTON_CREDENTIALS_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]) };
  let output = '';
  const stream = { write: value => { output += value; } };
  const io = { cwd: f.dir, env, stdin: { isTTY: false }, stdout: stream, stderr: stream };
  t.mock.method(Orchestrator.prototype, 'run', async () => ({ status: 'success', cleanupComplete: true }));
  assert.equal(await runCli(['auto', ...scope, '--', 'Split the migration into milestones'], io), 0, output);
  assert.match(output, /Selected Team.*milestones/);
  assert.match(output, /continue: scranton auto/);
  assert.equal(registry.getChat(project.id, chat.id).mixed, true);
  output = '';
  assert.equal(await runCli(['auto', ...scope, '--', 'Fix the parser test'], io), 2);
  assert.match(output, /Selected Pipeline.*default/);
  assert.match(output, /without a terminal, pass --yes/);
  assert.equal(registry.listChats(project.id).length, 1);
});

test('/resume by prefix follows the chat engine; /chats marks the open one', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  const team = registry.createChat(project.id, { title: 'Old team chat' });
  const s = open(f);
  await s.submit(`/resume ${team.id.slice(0, 6)}`, ui);
  assert.equal(s.state.engine, 'team');
  await s.submit('/chats', ui);
  await s.submit('continue it', ui);
  await s.submit('/resume', ui);
  await s.submit('/resume zzzz', ui);
  const said = ui.notices.join('\n');
  assert.match(said, /Continuing Old team chat \(.*, Team\)/);
  assert.match(said, new RegExp(`\\* ${team.id} {2}team`));
  assert.deepEqual(ui.runs, [['pipeline', '--data', path.resolve(f.data), '--project', project.id, '--chat', team.id, '--', 'continue it']]);
  assert.match(said, /Usage: \/resume <id>/);
  assert.match(said, /No chat in this project starts with "zzzz"/);
  assert.equal(registry.listChats(project.id).length, 1);
  const resumed = createSession({ values: { data: f.data, project: project.id, chat: team.id }, env: {}, cwd: f.dir, pipelineCheck: () => null, listModels: noAccounts });
  assert.equal(resumed.state.engine, 'team');
  assert.equal(resumed.state.folder, project.workspace);
});

test('a session makes a pending project goal discoverable without taking over the open chat', async t => {
  const f = fixture(t), ui = fakeUi(), registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'Reports', workspace: f.ws });
  const chat = registry.createChat(project.id, { title: 'Regular chat', engine: 'pipeline' });
  const goal = registry.createChat(project.id, { title: 'CSV' }, 'Fix CSV\nexport');
  registry.claimGoal(project.id, goal.id, null, 'earlier');
  registry.finishGoalAttempt(project.id, goal.id, { runId: 'earlier', status: 'partial' });
  const session = open(f, { values: { chat: chat.id } });
  const welcome = () => session.welcome().map(([line]) => line).join('\n');
  assert.match(welcome(), /Goal \(paused\).*Fix CSV export.*\/goal status/);
  await session.submit('/status', ui);
  await session.submit('/chats', ui);
  assert.match(ui.notices.join('\n'), /Goal \(paused\).*\/goal status/);
  assert.match(ui.notices.join('\n'), /goal +.*CSV/);
  assert.equal(session.state.chat.id, chat.id);
  assert.equal(ui.runs.length, 0);
  registry.abandonGoal(project.id, goal.id);
  assert.doesNotMatch(welcome(), /\/goal status/);
  assert.equal(session.goalStatusLine(), null);
});

test('a message that starts with dashes reaches the command as text', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const s = open(f, { pipeline: false });
  await s.submit('--help is broken, fix it', ui);
  const [argv] = ui.runs;
  assert.deepEqual(argv.slice(-2), ['--', '--help is broken, fix it']);
  const requests = [];
  t.mock.method(Orchestrator.prototype, 'run', async (request) => { requests.push(request); return { status: 'success', cleanupComplete: true }; });
  let out = '';
  const stream = { isTTY: false, write(x) { out += x; } };
  assert.equal(await runCli(argv, { stdout: stream, stderr: stream, env: { ...modelsEnv, SCRANTON_SESSION: '1' }, cwd: f.dir }), 0, out);
  assert.deepEqual(requests, ['--help is broken, fix it']);
  // Pipeline argv: it parses, and the text arrives as the task (the command then stops at its terminal check).
  out = '';
  const pipelineArgv = ['pipeline', ...argv.slice(1, 7), '--model', 'openai/x', '--', '--yes --patch'];
  assert.equal(await runCli(pipelineArgv, { stdout: stream, stderr: stream, stdin: { isTTY: false }, env: {}, cwd: f.dir }), 2);
  assert.match(out, /without a terminal, pass --yes/);
});

test('passthrough commands get this project and chat unless given; sign-in commands run outside; unknown ones run nothing', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const s = open(f);
  await s.submit('/skills status', ui);
  assert.match(ui.notices.join('\n'), /\/skills needs a project\. This folder has none yet; the first message registers it\./);
  await s.submit('go', ui);
  for (const line of ['/skills status --project other', '/context show', '/context budget --percent 20', '/dreaming status --json',
    '/agent set-model dwight --provider openai --model "gpt x"', '/agent michael "do it"', '/frobnicate now', '/doctor', '/projects list', '/login claude', '/provider remove x'])
    await s.submit(line, ui);
  const registry = createProjectRegistry({ dataDir: f.data });
  const [project] = registry.listProjects(), [chat] = registry.listChats(project.id);
  const scope = ['--data', path.resolve(f.data), '--project', project.id];
  assert.deepEqual(ui.runs.slice(1), [
    ['skills', 'status', '--project', 'other'],
    ['context', 'show', ...scope, '--chat', chat.id],
    ['context', 'budget', '--percent', '20', ...scope],
    ['dreaming', 'status', '--json', ...scope],
    ['agent', 'set-model', 'dwight', '--provider', 'openai', '--model', 'gpt x', '--data', f.data],
    ['doctor', ...scope],
    ['projects', 'list', '--data', path.resolve(f.data)]
  ]);
  assert.deepEqual(ui.outside, [['login', 'claude'], ['provider', 'remove', 'x']]);
  assert.match(ui.notices.join('\n'), /Unknown command \/frobnicate\. \/help lists the commands\./);
  assert.match(ui.notices.join('\n'), /Use \/agent set-model <id>/);
});

test('session settings and diagnostics use the selected registry and workspace, including before the first run', async t => {
  const f = fixture(t);
  const session = open(f);
  // The launching folder can be unrelated to the selected workspace.
  fs.writeFileSync(path.join(f.dir, 'scranton.config.json'), '{"pi":{}}');
  const env = { SCRANTON_SESSION: '1', PATH: process.env.PATH, SCRANTON_ISOLATION_ROOT: path.join(f.dir, 'iso'),
    SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(f.dir, 'pi') };
  let output = '';
  const stream = { write: text => { output += text; } };
  const ui = { notice: assert.fail, async run(argv) {
    output = '';
    const code = await runCli(argv, { cwd: f.dir, env, stdout: stream, stderr: stream, stdin: { isTTY: false } });
    if (argv[0] !== 'doctor') assert.equal(code, 0, output);
  } };
  await session.submit('/agent set-model dwight --provider openai --model gpt-6.2-sol', ui);
  const config = () => registryRunConfig({ dataDir: f.data, env });
  assert.equal(config().agents.dwight.model, 'gpt-6.2-sol');
  await session.submit('/agents', ui);
  assert.match(output, /dwight .*openai\/gpt-6.2-sol .*settings/);
  await session.submit('/doctor', ui);
  assert.ok(output.includes('workspace writable: ' + f.ws), output);
  assert.ok(output.includes('data writable: ' + f.data), output);
  assert.equal(fs.existsSync(path.join(f.data, 'projects.json')), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'hive')), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'workspace')), false);
  await session.submit('/agent remove-model dwight', ui);
  assert.equal(config().agents.dwight.model, null);
});

test('a session doctor checks the registered project root and honors an explicit Hive', async t => {
  const f = fixture(t);
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'Root', workspace: f.ws });
  const sub = path.join(f.ws, 'sub');
  fs.mkdirSync(sub);
  const session = open(f, { values: { workspace: sub } });
  const ui = fakeUi();
  for (const command of ['/doctor', '/doctor --hive other', '/agents --hive other', '/agents --data other'])
    await session.submit(command, ui);
  assert.deepEqual(ui.runs, [
    ['doctor', '--data', f.data, '--project', project.id],
    ['doctor', '--hive', 'other'], ['agents', '--hive', 'other'], ['agents', '--data', 'other']
  ]);
  let output = '';
  const stream = { write: text => { output += text; } };
  await runCli(ui.runs[0], { cwd: sub, env: { PATH: process.env.PATH, SCRANTON_ISOLATION_ROOT: path.join(f.dir, 'iso'),
    SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(f.dir, 'pi') },
    stdout: stream, stderr: stream, stdin: { isTTY: false } });
  assert.ok(output.split('\n').includes('[ ok ] workspace writable: ' + project.workspace), output);
  assert.deepEqual(registry.listChats(project.id), []);
});

test('over-long messages, /undo, /status, /clear and /exit', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const s = open(f);
  await s.submit('x'.repeat(32769), ui);
  await s.submit('/undo', ui);
  await s.submit('real', ui);
  await s.submit('/undo', ui);
  await s.submit('/status', ui);
  await s.submit('/clear', ui);
  assert.equal(await s.submit('/exit', ui), 'exit');
  assert.equal(await s.submit('/quit', ui), 'exit');
  const said = ui.notices.join('\n');
  assert.match(said, /32769 characters; the limit is 32768/);
  assert.match(said, /No chat is open, so there is nothing to undo/);
  assert.match(said, /\/undo restores Team runs only/);
  assert.match(said, /Engine {3}Pipeline/);
  assert.equal(ui.runs.length, 1);
  assert.equal(ui.cleared, 1);

  const team = open(f, { pipeline: false }), ui2 = fakeUi();
  await team.submit('team work', ui2);
  await team.submit('/undo', ui2);
  assert.deepEqual(ui2.runs[1].slice(0, 1), ['undo']);
  assert.deepEqual(ui2.runs[1].slice(-2), ['--chat', ui2.runs[0][6]]);
});

test('tokenize keeps quoted arguments together', () => {
  assert.deepEqual(tokenize(`a "b c" 'd "e"' f\\g "h\\"i" ""`), ['a', 'b c', 'd "e"', 'f\\g', 'h"i', '']);
  assert.throws(() => tokenize('"open'), SessionUsageError);
});

test('SCRANTON_SESSION=1 drops only the continue line of a Registry run', async (t) => {
  const f = fixture(t);
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  t.mock.method(Orchestrator.prototype, 'run', async () => ({ status: 'success', cleanupComplete: true }));
  const outputs = [];
  for (const session of [false, true]) {
    let err = '';
    const stderr = { isTTY: false, write(s) { err += s; } };
    assert.equal(await runCli(['run', '--data', f.data, '--project', project.id, 'goal'], { stdout: { write() {} }, stderr, env: { ...modelsEnv, ...(session ? { SCRANTON_SESSION: '1' } : {}) }, cwd: f.dir }), 0, err);
    outputs.push(err);
  }
  assert.match(outputs[0], /^Project: .*; chat: .*; continue: scranton run "<request>" --data .* --project .* --chat .*\n/m);
  assert.doesNotMatch(outputs[1], /continue: scranton run/);
  const strip = (s) => s.replace(/^Project: .*continue: .*\n/m, '').replace(/[a-f0-9-]{36}/g, 'ID').replace(/\d+(\.\d+)? ?(ms|s)\b/g, 'T');
  assert.equal(strip(outputs[1]), strip(outputs[0]));
});

test('a session leaves setup details out of the conversation and keeps file change results', async (t) => {
  const f = fixture(t);
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  const supervisor = () => ({
    async detect() { return { checks: [], setup: [] }; },
    async start() { return { ok: true, runId: 'abcdef123456' }; },
    async inspect() { return { status: { status: 'succeeded', artifacts: {} }, live: false, events: [], lastSeq: 0, usage: { calls: 1, input: 1, output: 1, cost: null } }; },
    artifact() { return { content: JSON.stringify({ changed_files: ['a.py'] }) }; },
    async action() { return { ok: true }; },
    async close() {}
  });
  const outputs = [];
  for (const session of [false, true]) {
    let text = '';
    const stream = { write(s) { text += s; } };
    const code = await cmdPipeline('Fix it', { yes: true, model: 'openai/x', project: project.id }, { dataDir: f.data, agents: {} },
      { stdout: stream, stderr: stream, stdin: { isTTY: false }, env: session ? { SCRANTON_SESSION: '1' } : {}, cwd: f.dir, supervisorFactory: supervisor, pollMs: 1 });
    assert.equal(code, 0, text);
    outputs.push(text.replace(/Duration: .*\n/, 'Duration\n').split('\n'));
  }
  const removed = outputs[0].filter((line) => !outputs[1].includes(line));
  assert.equal(removed.length, 5, removed.join('\n'));
  assert.match(removed[0], /^Pipeline in /);
  assert.match(removed[1], /^Models: /);
  assert.match(removed[2], /^Checks: /);
  assert.match(removed[3], /^Project: .*; chat: .*; run: abcdef123456$/);
  assert.match(removed[4], /^Continue: scranton pipeline "<task>" --data .* --project .* --chat .*$/);
  assert.deepEqual(outputs[0].filter((line) => !removed.includes(line)), outputs[1]);
});

test('a Team run in the session ends with "Undo: /undo", and /undo without --run restores that same run', async (t) => {
  const f = fixture(t);
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  const env = { PATH: process.env.PATH, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_DETERMINISTIC: '1',
    SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(f.dir, 'pi'), SCRANTON_ISOLATION_ROOT: path.join(f.dir, 'iso') };
  const ws2 = path.join(f.dir, 'ws2'); fs.mkdirSync(ws2);
  const other = registry.addProject({ name: 'calc2', workspace: ws2 });
  const run = async (extraEnv, chat, target = project) => {
    let text = '';
    const stream = { isTTY: false, write(s) { text += s; } };
    const code = await runCli(['run', '--data', f.data, '--project', target.id, ...(chat ? ['--chat', chat] : []), '--', 'Build a tiny todo CLI'], { stdout: stream, stderr: stream, stdin: { isTTY: false }, env: { ...env, ...extraEnv }, cwd: f.dir });
    assert.equal(code, 0, text);
    return text;
  };
  const plain = await run({});
  assert.match(plain, /^Undo: scranton undo --data .* --project .* --chat .* --run run-[\w-]+$/m);
  // A fresh workspace, so this run changes files and keeps a restore point too.
  const chat = registry.createChat(other.id, { title: 'session chat' });
  const inSession = await run({ SCRANTON_SESSION: '1' }, chat.id, other);
  assert.match(inSession, /^Undo: \/undo$/m);
  assert.doesNotMatch(inSession, /^Undo: scranton undo/m);
  const runId = /Run (run-[\w-]+) started/.exec(inSession)[1];
  let undo = '';
  const stream = { isTTY: false, write(s) { undo += s; } };
  assert.equal(await runCli(['undo', '--data', f.data, '--project', other.id, '--chat', chat.id], { stdout: stream, stderr: stream, env: { ...env, SCRANTON_SESSION: '1' }, cwd: f.dir }), 0, undo);
  assert.match(undo, new RegExp(`^Undo run: ${runId}$`, 'm'));
});

// ---- Per-role models

/** A config loader over a scratch settings dir, with optional pins as env/config sources would set them. */
function scratchConfig(f, pins = {}) {
  return () => {
    const config = loadConfig({ cwd: PACKAGE_ROOT, env: {}, flags: { data: f.data }, validateWorkflow: false });
    for (const [id, source] of Object.entries(pins)) {
      config.agents[id].modelSetting = { value: { provider: 'pinned', model: 'model' }, source, pinned: true };
      config.agents[id].provider = 'pinned'; config.agents[id].model = 'model';
    }
    return config;
  };
}

test('model rows: saved, Automatic with and without an account, and pinned roles', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.data, { recursive: true });
  fs.writeFileSync(path.join(f.data, 'agents.json'), JSON.stringify({ v: 1, agents: { dwight: { model: { provider: 'anthropic', model: 'claude-x' }, thinking: 'high' } } }));
  const withAccount = await open(f, { listModels: someAccounts, loadRunConfig: scratchConfig(f, { hank: 'env' }) }).modelChoices();
  const rows = roleRows(withAccount);
  assert.deepEqual(rows.map((r) => r.label), ['All roles', 'Planner', 'Developer', 'Code Reviewer', 'Security Auditor', 'QA Tester', 'Assistant']);
  assert.deepEqual(rows.map((r) => r.uses), ['Pipeline · Team', 'Pipeline: plan · Team', 'Pipeline: implement · Team', 'Team', 'Team', 'Pipeline: review · Team', 'Task chats']);
  assert.equal(rows[1].current, 'Automatic (now openai/gpt-6.2-sol)');
  assert.equal(rows[2].current, 'anthropic/claude-x, thinking high');
  assert.equal(rows[4].note, 'pinned by the environment');
  assert.equal(rows[4].pinned, true);
  const none = await open(f, { loadRunConfig: scratchConfig(f) }).modelChoices();
  assert.equal(roleRows(none)[1].current, 'Automatic (no account signed in)');
  assert.equal(none.signedIn, false);
  assert.deepEqual(modelRows(none).map((r) => r.label), ['Automatic']);
  assert.deepEqual(modelRows(withAccount).map((r) => r.label), ['Automatic', 'openai/gpt-6.2-sol', 'openai/gpt-mini', 'anthropic/claude-x']);
  assert.deepEqual(modelRows(withAccount, 'MINI').map((r) => r.label), ['openai/gpt-mini']);
  assert.deepEqual(modelRows(withAccount, 'claude x').map((r) => r.label), ['anthropic/claude-x'], 'the name matches too');
  assert.deepEqual(thinkingRows().map((r) => r.label), ['Default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('roles match by id, name and prefix; ambiguous, unknown and "reviewer" list the roles', (t) => {
  const f = fixture(t);
  const roles = modelRoles(scratchConfig(f)());
  for (const [text, id] of [['dwight', 'dwight'], ['Developer', 'dwight'], ['dev', 'dwight'], ['qa', 'angela'], ['QA Tester', 'angela'], ['planner', 'michael'], ['code reviewer', 'oscar'], ['sec', 'hank']])
    assert.equal(matchRole(roles, text).role?.id, id, text);
  // Built-in roles start with distinct letters; a custom gate can make a prefix ambiguous.
  const withCustom = [...roles, { id: 'docs', name: 'Docs Checker', step: null }];
  assert.match(matchRole(withCustom, 'd').error, /^Ambiguous role "d"\. Roles: michael \(Planner; Pipeline plan\), dwight \(Developer; Pipeline implement\), .*docs \(Docs Checker\); or all\.$/);
  assert.equal(matchRole(withCustom, 'dev').role.id, 'dwight');
  assert.match(matchRole(roles, 'reviewer').error, /^Unknown role "reviewer"\. .*angela \(QA Tester; Pipeline review\)/);
  assert.match(matchRole(roles, 'nobody').error, /^Unknown role/);
});

test('applying a model, auto, a thinking level and "all" with a pinned role skipped; a failed save leaves the others', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const saves = [];
  const s = open(f, { loadRunConfig: scratchConfig(f, { hank: 'config' }), saveAgentSetting: (config, id, patch) => { saves.push([id, patch]); } });
  await s.submit('/model dev openai/gpt-6.2-sol high', ui);
  await s.submit('/model qa auto', ui);
  await s.submit('/model planner anthropic/claude-x default', ui);
  await s.submit('/model all openai/gpt-mini', ui);
  await s.submit('/model sec openai/gpt-mini', ui);
  await s.submit('/model dev openai/gpt-x extreme', ui);
  await s.submit('/model dev nonsense', ui);
  assert.deepEqual(saves.slice(0, 3), [['dwight', { model: { provider: 'openai', model: 'gpt-6.2-sol' }, thinking: 'high' }], ['angela', { model: null }], ['michael', { model: { provider: 'anthropic', model: 'claude-x' }, thinking: null }]]);
  assert.deepEqual(saves.slice(3).map(([id]) => id), ['michael', 'dwight', 'oscar', 'angela', 'pam'], 'all skips the pinned Security Auditor');
  assert.equal(saves.length, 8, 'pinned, invalid thinking and bad usage save nothing');
  const said = ui.notices.join('\n');
  assert.match(said, /^Developer now uses openai\/gpt-6\.2-sol, thinking high\. Saved; applies from the next run in both engines\.$/m);
  assert.match(said, /^QA Tester now uses Automatic\. Saved;/m);
  assert.match(said, /^Planner now uses anthropic\/claude-x, thinking default\./m);
  assert.match(said, /^Planner, Developer, Code Reviewer, QA Tester, Assistant now use openai\/gpt-mini\. Saved; applies from the next run in both engines\.$/m);
  assert.match(said, /^Skipped pinned: Security Auditor \(pinned by scranton\.config\.json\)\.$/m);
  assert.match(said, /^Security Auditor \(pinned by scranton\.config\.json\): change it where it is set; nothing was saved\.$/m);
  assert.match(said, /^Thinking must be one of: off, minimal/m);
  assert.match(said, /^Usage: \/model <role\|all>/m);

  const ui2 = fakeUi(), saved = [];
  const failing = open(f, { loadRunConfig: scratchConfig(f), saveAgentSetting: (config, id, patch) => { if (id === 'oscar') throw Object.assign(new Error('disk full'), { status: 500 }); saved.push(id); } });
  await failing.submit('/model all openai/gpt-mini', ui2);
  assert.deepEqual(saved, ['michael', 'dwight', 'hank', 'angela', 'pam']);
  assert.match(ui2.notices.join('\n'), /Code Reviewer: not saved: disk full/);
});

test('/model text form through the real pieces: both engines read the saved per-role models', async (t) => {
  const f = fixture(t), ui = fakeUi();
  const s = open(f);
  await s.submit('/model Developer anthropic/claude-x high', ui);
  await s.submit('/model planner openai/gpt-6.2-sol', ui);
  const config = registryRunConfig({ env: {}, dataDir: f.data });
  assert.equal(config.settingsDir, path.resolve(f.data));
  assert.deepEqual([config.agents.dwight.provider, config.agents.dwight.model, config.agents.dwight.thinking], ['anthropic', 'claude-x', 'high']);
  assert.deepEqual([config.agents.michael.provider, config.agents.michael.model, config.agents.michael.thinking], ['openai', 'gpt-6.2-sol', null]);
  // The config a Registry `run` loads (runCli) sees the same settings.
  const runConfig = loadConfig({ cwd: PACKAGE_ROOT, env: {}, flags: { data: path.resolve(f.data) } });
  assert.equal(runConfig.agents.dwight.model, 'claude-x');
  const auth = { listAccounts: async () => [{ id: 'openai', status: 'signed_in', kind: 'oauth' }], close: async () => {} };
  const models = await pipelineModels({ config, env: {}, auth });
  assert.deepEqual(models.planner, { provider: 'openai', model: 'gpt-6.2-sol' });
  assert.deepEqual(models.implementer, { provider: 'anthropic', model: 'claude-x', thinking: 'high' });
  assert.equal(config.agents.angela.model, null, 'the QA Tester stays Automatic');
  assert.equal(models.reviewer.provider, 'openai');
  await s.submit('/status', ui);
  assert.match(ui.notices.join('\n'), /^ {2}Developer {10}Pipeline: implement · Team +anthropic\/claude-x, thinking high$/m);
  assert.match(ui.notices.join('\n'), /^ {2}QA Tester {10}Pipeline: review · Team +Automatic \(no account signed in\)$/m);
});

test('an open session notices repairs, rechecks manual choices and keeps one chat through switches', async t => {
  const f = fixture(t), ui = fakeUi();
  let reason = 'repair needed', checks = 0;
  const s = open(f, { pipelineCheck() { checks++; return reason; } });
  await s.submit('Implement this feature', ui);
  const chat = s.state.chat.id;
  assert.equal(s.state.engine, 'team');
  reason = null;
  await s.submit('Implement this feature', ui);
  assert.equal(s.state.engine, 'pipeline');
  assert.equal(s.state.unavailable, null);
  await s.submit('/pipeline', ui);
  reason = 'missing engine';
  await s.submit('Update the help', ui);
  assert.match(ui.notices.at(-1), /missing engine/);
  assert.equal(ui.runs.length, 2, 'never silently substitute Team for an explicit choice');
  assert.equal(s.state.unavailable, reason);
  reason = null;
  await s.submit('Update the help', ui);
  assert.equal(s.state.chat.id, chat);
  assert.deepEqual(ui.runs.map(argv => argv[0]), ['run', 'pipeline', 'pipeline']);
  await s.submit('/team', ui);
  const last = checks;
  await s.submit('Implement a feature', ui);
  assert.equal(checks, last);
  await s.submit('/auto', ui);
  reason = 'missing engine';
  await s.submit('/new', ui);
  assert.equal(s.state.unavailable, reason);
  assert.equal(s.state.engine, 'team');
  reason = null;
  await s.submit('/pipeline', ui);
  assert.equal(s.state.unavailable, null);
  assert.equal(s.state.engine, 'pipeline');
});
