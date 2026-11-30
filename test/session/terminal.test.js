import '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from '../core/helpers.js';
import { runSession, LEAVE } from '../../src/session/index.js';
import { runCli } from '../../src/core/cli.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { fakeTerminal } from './fake-terminal.js';

const SCRATCH = '.scratch/session/tmp';

function fixture(t) {
  const dir = tempDir(t, 'screen-', SCRATCH), ws = path.join(dir, 'ws'), data = path.join(dir, 'data');
  fs.mkdirSync(ws);
  return { dir, ws, data };
}

function start(f, term, { runCommand, runInteractive, pipeline = true, values = {} } = {}, t) {
  const calls = [];
  t?.after(() => term.stdin.end());
  runCommand ??= async (argv) => { calls.push(argv); return 0; };
  const done = runSession({ values: { data: f.data, workspace: f.ws, ...values }, stdin: term.stdin, stdout: term.stdout, stderr: term.stderr, env: {}, cwd: f.dir,
    runCommand, runInteractive, frameMs: 1, pipelineCheck: () => (pipeline ? null : 'No runtime') });
  return { calls, done };
}

/** A command that prints, asks, waits for an answer line on its stdin, and reports it. */
function asking(log) {
  return async (argv, { stdout, stdin }) => {
    log.push(argv);
    stdout.write('\x1b[1mWorking\x1b[0m on it\n');
    stdout.write('Approve the plan? [y]es, [n]o: ');
    const answer = await new Promise((resolve) => {
      let buffer = '';
      stdin.on('data', (d) => { buffer += d; if (buffer.includes('\n')) resolve(buffer.split('\n')[0]); });
    });
    stdout.write(`Got ${answer}\n`);
    return 0;
  };
}

test('typed keys reach the editor and Enter sends a message to the runner', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const s = start(f, term, {}, t);
  await term.until(/Ask for a change, or type \/help/);
  assert.match(term.screen(), /^Scranton {2}.*ws · none yet|^Scranton {2}.*ws · no project yet/m);
  assert.match(term.screen(), /\/help lists the commands\. Ctrl\+C stops a run, Ctrl\+D exits\./);
  term.type('Fix the parser');
  await term.until(/│ > Fix the parser/);
  term.type('\r');
  await term.until(() => s.calls.length === 1, 'one run');
  await term.until(/^> Fix the parser$/m);
  assert.equal(s.calls[0][0], 'pipeline');
  assert.equal(s.calls[0].at(-1), 'Fix the parser');
  term.type('\x04');
  assert.equal(await s.done, 0);
  assert.ok(term.raw.endsWith(`${LEAVE}Resume this chat: scranton --project ${s.calls[0][4]} --chat ${s.calls[0][6]} --data '${path.resolve(f.data)}'\n`), JSON.stringify(term.raw.slice(-200)));
  assert.equal(term.stdin.isRaw, false);
});

test('a bracketed paste with newlines is one message; a burst without markers is inserted too', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const s = start(f, term, {}, t);
  await term.until(/Ask for a change/);
  term.type('\x1b[200~Fix these:\r- the parser\r- the printer\r\x1b[201~');
  await term.until(/│   - the printer/);
  assert.equal(s.calls.length, 0, 'a paste never submits by itself');
  term.type('\x7f\r');
  await term.until(() => s.calls.length === 1, 'one run');
  assert.equal(s.calls[0].at(-1), 'Fix these:\n- the parser\n- the printer');
  term.type('one\rtwo\rthree');
  await term.until(/│   three/);
  assert.equal(s.calls.length, 1);
  term.type('\r');
  await term.until(() => s.calls.length === 2, 'second run');
  assert.equal(s.calls[1].at(-1), 'one\ntwo\nthree');
  term.type('end \\');
  await term.until(/│ > end \\/);
  term.type('\r');
  await term.until(/│ > end +│\n│ +│/);
  term.type('next\x1b\r');
  term.type('last\r');
  await term.until(() => s.calls.length === 3, 'third run');
  assert.equal(s.calls[2].at(-1), 'end \nnext\nlast');
  term.stdin.end();
  assert.equal(await s.done, 0);
});

test('input while a command runs reaches its stdin, shown once on the prompt line', async (t) => {
  const f = fixture(t), term = fakeTerminal(), log = [];
  const s = start(f, term, { runCommand: asking(log) }, t);
  await term.until(/Ask for a change/);
  term.type('do it\r');
  await term.until(/Approve the plan\? \[y\]es, \[n\]o:$/m);
  assert.match(term.screen(), /Running Pipeline .*Ctrl\+C stops/);
  assert.match(term.screen(), /Answers for the running command go here/);
  term.type('/help\r');
  await term.until(/Got \/help/);
  assert.match(term.screen(), /^Approve the plan\? \[y\]es, \[n\]o: \/help$/m);
  assert.ok(!term.screen().split('\n').includes('/help'), 'the answer is not shown a second time on its own line');
  await term.until(/Ask for a change/);
  assert.equal(log.length, 1, 'slash commands are answers while running');
  term.type('\x03');
  await term.until(/Press Ctrl\+C again or Ctrl\+D to exit/);
  term.type('\x03');
  assert.equal(await s.done, 0);
});

test('Ctrl+C while running emits SIGINT to the command and the session survives', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  let interrupts = 0, release;
  const runCommand = async (argv, { stdout }) => {
    const onSigint = () => { interrupts++; stdout.write(`interrupt ${interrupts}\n`); release(); };
    process.on('SIGINT', onSigint);
    try { await new Promise((resolve) => { release = resolve; }); stdout.write('cleaning up\n'); return 130; }
    finally { process.off('SIGINT', onSigint); }
  };
  const s = start(f, term, { runCommand }, t);
  await term.until(/Ask for a change/);
  term.type('long task\r');
  await term.until(/Running Pipeline/);
  term.type('\x03');
  await term.until(/Stopped\./);
  assert.equal(interrupts, 1);
  assert.match(term.screen(), /interrupt 1\ncleaning up\nStopped\./);
  term.type('next\r');
  await term.until(/^> next$/m);
  await term.until(/Running Pipeline/);
  term.type('\x03');
  await term.until(/interrupt 2/);
  await term.until(/Ask for a change/);
  assert.equal(interrupts, 2);
  term.type('\x04');
  assert.equal(await s.done, 0);
});

test('a throwing command is shown and the prompt comes back; the leave sequence is written after a thrown error', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const s = start(f, term, { runCommand: async () => { throw new Error('exploded'); } }, t);
  await term.until(/Ask for a change/);
  term.type('boom\r');
  await term.until(/scranton: exploded/);
  await term.until(/Ask for a change/);
  term.type('\x04');
  assert.equal(await s.done, 0);

  const term2 = fakeTerminal();
  const failing = runSession({ values: { data: f.data, workspace: f.ws }, stdin: term2.stdin, stdout: term2.stdout, stderr: term2.stderr, env: {}, cwd: f.dir, frameMs: 1, pipelineCheck: () => null,
    runCommand: async () => 0 });
  await term2.until(/Ask for a change/);
  // A broken registry makes the next message throw inside the session itself.
  fs.mkdirSync(f.data, { recursive: true });
  fs.writeFileSync(path.join(f.data, 'projects.json'), '{broken');
  term2.type('hello\r');
  await term2.until(/scranton: Corrupt registry metadata/);
  term2.stdin.end();
  assert.equal(await failing, 0);
  assert.ok(term2.raw.includes(LEAVE));
});

test('PgUp scrolls the transcript, new output keeps the view, PgDn returns', async (t) => {
  const f = fixture(t), term = fakeTerminal({ columns: 80, rows: 16 });
  let release;
  const runCommand = async (argv, { stdout }) => {
    for (let i = 1; i <= 40; i++) stdout.write(`line ${i}\n`);
    await new Promise((resolve) => { release = resolve; });
    stdout.write('line 41\n');
    return 0;
  };
  const s = start(f, term, { runCommand }, t);
  term.type('go\r');
  await term.until(/^line 40$/m);
  term.type('\x1b[5~');
  await term.until(/newer lines below/);
  const view = term.screen().split('\n').filter((l) => /^line \d+$/.test(l));
  release();
  await term.until(/Ask for a change/);
  await term.until(/newer lines below/);
  assert.deepEqual(term.screen().split('\n').filter((l) => /^line \d+$/.test(l)), view, 'the view did not move');
  term.type('\x1b[6~\x1b[6~\x1b[6~');
  await term.until(/^line 41$/m);
  term.type('\x04');
  assert.equal(await s.done, 0);
});

test('sign-in commands leave the screen, run outside and come back after Enter', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const outside = [];
  const s = start(f, term, { runInteractive: async (argv) => { outside.push([argv, term.stdin.isRaw]); return 0; } }, t);
  await term.until(/Ask for a change/);
  term.type('/login claude\r');
  await term.until(() => /Press Enter to return to the session/.test(term.plain), 'the return hint');
  assert.deepEqual(outside, [[['login', 'claude'], false]]);
  term.type('\r');
  await term.until(/\/login done\./);
  assert.equal(term.stdin.isRaw, true);
  term.type('\x04');
  assert.equal(await s.done, 0);
});

test('end to end: the scripted Team run asks the human, answered through the input box, in one chat', async (t) => {
  const f = fixture(t), term = fakeTerminal({ columns: 120, rows: 40 });
  const registry = createProjectRegistry({ dataDir: f.data });
  const project = registry.addProject({ name: 'calc', workspace: f.ws });
  const env = { PATH: process.env.PATH, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'blocked', SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_DETERMINISTIC: '1',
    SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(f.dir, 'pi'), SCRANTON_ISOLATION_ROOT: path.join(f.dir, 'iso'), SCRANTON_SESSION: '1' };
  const codes = [];
  const runCommand = async (argv, streams) => { const code = await runCli(argv, { ...streams, env, cwd: f.dir }); codes.push(code); return code; };
  const s = runSession({ values: { data: f.data, workspace: f.ws }, stdin: term.stdin, stdout: term.stdout, stderr: term.stderr, env, cwd: f.dir, frameMs: 1, runCommand, pipelineCheck: () => 'No runtime' });
  t.after(() => term.stdin.end());
  await term.until(/Ask for a change/);
  term.type('Build a tiny todo CLI\r');
  await term.until(/\[f\] feedback for .*\[a\] abort/);
  await term.until(/^ {3}>$/m);
  term.type('s\r');
  await term.until(/Ask for a change/);
  assert.match(term.screen(), /^ {3}> s$/m, 'the answer is shown on the prompt line');
  assert.ok(!term.screen().split('\n').includes('s'), 'and not again as an echo');
  term.type('Add a done command\r');
  await term.until(/request: {3}Add a done command[^]*\[a\] abort\n {3}>$/m);
  term.type('a\r');
  await term.until(() => codes.length === 2, 'second run');
  await term.until(/Ask for a change/);
  term.type('\x04');
  assert.equal(await s, 0);
  assert.deepEqual(codes, [1, 1], 'a skipped milestone and an abort both end as not fully successful');
  assert.match(term.plain, /Human decided: skip/);
  assert.match(term.plain, /Human decided: abort/);
  const chats = registry.listChats(project.id);
  assert.equal(chats.length, 1);
  const ids = [...new Set([...term.plain.matchAll(/Run (run-[\w-]+) started/g)].map((m) => m[1]))];
  assert.equal(ids.length, 2);
  assert.match(fs.readFileSync(path.join(chats[0].hiveDir, 'events.jsonl'), 'utf8'), new RegExp(ids[1]));
  assert.ok(fs.readdirSync(path.join(chats[0].hiveDir, 'runs')).includes(ids[0]), 'the first run is archived in the same chat');
  assert.match(term.plain, /Run finished/);
  assert.doesNotMatch(term.plain, /continue: scranton run/);
});

test('the terminal is restored when the session itself throws', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  Object.defineProperty(term.stdout, 'rows', { get() { throw new Error('no size'); } });
  await assert.rejects(runSession({ values: { data: f.data, workspace: f.ws }, stdin: term.stdin, stdout: term.stdout, stderr: term.stderr, env: {}, cwd: f.dir, pipelineCheck: () => null }), /no size/);
  assert.ok(term.raw.endsWith(LEAVE));
  assert.equal(term.stdin.isRaw, false);
  assert.equal(process.listenerCount('SIGTERM'), 0);
});

test('Ctrl+\\ quits without waiting while a command does not stop; idle it does nothing', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const exits = [];
  const runCommand = async (argv, { stdout }) => { stdout.write('stuck\n'); return new Promise(() => {}); };
  const ignore = () => {};
  process.on('SIGINT', ignore);
  t.after(() => process.off('SIGINT', ignore));
  const done = runSession({ values: { data: f.data, workspace: f.ws }, stdin: term.stdin, stdout: term.stdout, stderr: term.stderr, env: {}, cwd: f.dir, frameMs: 1,
    pipelineCheck: () => 'No runtime', runCommand, exit: (code) => exits.push(code) });
  t.after(() => term.stdin.end());
  await term.until(/Ask for a change/);
  term.type('\x1c');
  term.type('hang\r');
  await term.until(/^stuck$/m);
  assert.deepEqual(exits, [], 'idle Ctrl+\\ did nothing');
  term.type('\x03');
  await term.until(/Stopping Team .*waiting for it to finish/);
  term.type('\x03');
  await term.until(/Still stopping; Ctrl\+\\ quits without waiting/);
  term.type('\x1c');
  assert.equal(await done, 131);
  assert.deepEqual(exits, [131]);
  const after = term.raw.slice(term.raw.lastIndexOf(LEAVE) + LEAVE.length);
  const registry = createProjectRegistry({ dataDir: f.data });
  const [project] = registry.listProjects(), [chat] = registry.listChats(project.id);
  assert.equal(after, `Quit without waiting for the running command. To inspect a run left behind: scranton recover --data '${path.resolve(f.data)}' --project ${project.id} --chat ${chat.id}\n`);
  assert.equal(term.stdin.isRaw, false);
});

test('an uncaught error restores the terminal before it is printed, then exits 1', async (t) => {
  const f = fixture(t), term = fakeTerminal();
  const order = [], exits = [];
  const write = term.stdout.write;
  term.stdout.write = (chunk) => { order.push(['out', String(chunk)]); return write.call(term.stdout, chunk); };
  const stderr = { isTTY: true, write(s) { order.push(['err', String(s)]); return true; } };
  const before = process.listeners('uncaughtException');
  const done = runSession({ values: { data: f.data, workspace: f.ws }, stdin: term.stdin, stdout: term.stdout, stderr, env: {}, cwd: f.dir, frameMs: 1,
    pipelineCheck: () => null, exit: (code) => exits.push(code) });
  t.after(() => term.stdin.end());
  await term.until(/Ask for a change/);
  const [handler] = process.listeners('uncaughtException').filter((l) => !before.includes(l));
  assert.ok(handler, 'a handler is installed while the session is open');
  handler(new Error('kaboom in a run'));
  assert.equal(await done, 1);
  assert.deepEqual(exits, [1]);
  const leave = order.findIndex(([kind, text]) => kind === 'out' && text.includes(LEAVE));
  const error = order.findIndex(([kind, text]) => kind === 'err' && /scranton: unexpected error: Error: kaboom in a run\n {4}at /.test(text));
  assert.ok(leave >= 0 && error > leave, 'the leave sequence comes first');
  assert.ok(!process.listeners('uncaughtException').includes(handler), 'removed on restore');
  assert.equal(process.listeners('unhandledRejection').filter((l) => l === handler).length, 0);
});

test('/model opens the selector: keys navigate, typing filters, Enter saves, Esc goes back and closes', async (t) => {
  const { loadConfig, PACKAGE_ROOT } = await import('../../src/core/config.js');
  const f = fixture(t), term = fakeTerminal();
  const saves = [];
  const providers = [{ id: 'openai', label: 'OpenAI', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: true }, { id: 'gpt-mini', name: 'GPT Mini', reasoning: false }] }];
  const loadRunConfig = () => {
    const config = loadConfig({ cwd: PACKAGE_ROOT, env: {}, flags: { data: f.data }, validateWorkflow: false });
    config.agents.hank.modelSetting = { value: { provider: 'openai', model: 'gpt-mini' }, source: 'env', pinned: true };
    return config;
  };
  const calls = [];
  const done = runSession({ values: { data: f.data, workspace: f.ws }, stdin: term.stdin, stdout: term.stdout, stderr: term.stderr, env: {}, cwd: f.dir, frameMs: 1,
    pipelineCheck: () => null, runCommand: async (argv) => { calls.push(argv); return 0; }, loadRunConfig,
    listModels: async () => ({ providers, automatic: { provider: 'openai', model: 'gpt-6.2-sol' } }),
    saveAgentSetting: (config, id, patch) => { saves.push([id, patch]); } });
  t.after(() => term.stdin.end());
  await term.until(/Ask for a change/);
  term.type('/model\r');
  await term.until(/^Models: choose a role$/m);
  assert.doesNotMatch(term.screen(), /╭/);
  term.type('\x1b[B\x1b[B');
  await term.until(/^> Developer/m);
  term.type('\r');
  await term.until(/^Model for Developer$/m);
  term.type('mini');
  await term.until(/^Filter: mini\n> openai\/gpt-mini/m);
  term.type('\x1b');
  await term.until(/^Models: choose a role$/m);
  assert.match(term.screen(), /^> Developer/m, 'back to the role it came from');
  term.type('\r');
  await term.until(/^Model for Developer$/m);
  term.type('sol\r');
  await term.until(/^Thinking for Developer with openai\/gpt-6\.2-sol$/m);
  assert.match(term.screen(), /^> Default/m);
  term.type('\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B');
  await term.until(/^> high$/m);
  term.type('\r');
  await term.until(/Developer now uses openai\/gpt-6\.2-sol, thinking high\. Saved; applies from the next run in both\s+engines\./);
  assert.deepEqual(saves, [['dwight', { model: { provider: 'openai', model: 'gpt-6.2-sol' }, thinking: 'high' }]]);

  term.type('/model\r');
  await term.until(/^Models: choose a role$/m);
  term.type('\x1b[B\x1b[B\x1b[B\x1b[B');
  await term.until(/^> Security Auditor/m);
  term.type('\r');
  await term.until(/Security Auditor: the model is pinned by the environment; change it there\./);
  term.type('\x1b[A\x1b[A\x1b[A\r');
  await term.until(/^Model for Planner$/m);
  term.type('mini\r');
  await term.until(/Planner now uses openai\/gpt-mini\. Saved/);
  assert.deepEqual(saves[1], ['michael', { model: { provider: 'openai', model: 'gpt-mini' } }], 'a model without reasoning skips the thinking level');

  term.type('/model\r');
  await term.until(/^Models: choose a role$/m);
  term.type('\x03');
  await term.until(/Ask for a change/);
  term.type('/model\r');
  await term.until(/^Models: choose a role$/m);
  term.type('\x1b');
  await term.until(/Ask for a change/);
  term.type('hello\r');
  await term.until(() => calls.length === 1, 'a run after the panel closed');
  assert.equal(calls[0].at(-1), 'hello');
  assert.equal(saves.length, 2);
  await term.until(/^> hello$/m);
  await term.until(/Ask for a change/);
  term.type('\x04');
  assert.equal(await done, 0);
});
