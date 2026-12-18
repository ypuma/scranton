import { isolationTestEnv } from './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tempDir } from './helpers.js';
import { runCli } from '../../src/core/cli.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { GoalProgress, goalShellTrace } from '../../src/core/goal-progress.js';
import { createSession } from '../../src/core/session.js';

function setup(t) {
  const dir = tempDir(t, 'goal-', '.scratch/goal-mode');
  const workspace = path.join(dir, 'work'), data = path.join(dir, 'data');
  fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir: data });
  const env = isolationTestEnv({ SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_FAKE_DELAY_MS: '0',
    SCRANTON_FAKE_DETERMINISTIC: '1', SCRANTON_DATA: '' });
  async function cli(args, extra = {}) {
    let output = '';
    const stream = { isTTY: false, write(text) { output += text; } };
    const code = await runCli(['goal', '--workspace', workspace, '--data', data, ...args],
      { cwd: dir, env: { ...env, ...extra }, stdout: stream, stderr: stream, stdin: { isTTY: false } });
    return { code, output };
  }
  return { workspace, data, registry, cli, env };
}

test('goal verifies the integrated objective, persists status, and never reruns a completed goal', async t => {
  const { cli, registry } = setup(t);
  const status = () => cli(['status', '--json']).then(r => JSON.parse(r.output));
  assert.equal(await status(), null);
  assert.deepEqual(registry.listProjects(), []);
  const run = await cli(['start', '--trusted-host', '--gates', 'oscar', '--parallel', '1', '--', 'Build a todo CLI'],
    { SCRANTON_LEAD: '1', SCRANTON_CONVERSATION: '1' });
  assert.equal(run.code, 0, run.output);
  const goal = await status();
  assert.equal(goal.status, 'complete');
  assert.equal(goal.objective, 'Build a todo CLI');
  assert.equal(goal.attempts, 1);
  const chat = registry.getChat(goal.projectId, goal.chatId);
  const journal = fs.readFileSync(path.join(chat.hiveDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const started = journal.find(e => e.type === 'run_started');
  assert.deepEqual(started.execution.workflow.gates, [['oscar'], ['angela']]);
  assert.ok(!started.execution.lead && !started.execution.conversation);
  const verified = journal.find(e => e.type === 'hive_write' && e.summary === 'Verify the original goal on the integrated project');
  assert.ok(verified);
  assert.ok(journal.some(e => e.seq > verified.seq && e.type === 'agent_finished' && e.agent === 'angela' && e.keyword === 'TEST_PASSED'));
  const shell = goal.finalQA.shell;
  assert.equal(shell.scripted, true);
  assert.equal(shell.recent.length, 1, 'exclude milestone commands and file reads');
  const observed = journal.find(e => e.seq === shell.recent[0].seq);
  assert.equal(observed.type, 'agent_tool');
  assert.equal(observed.instanceId, 'angela');
  assert.ok(observed.seq > verified.seq);
  assert.equal(shell.recent[0].tool, observed.tool);
  assert.doesNotMatch(JSON.stringify(shell), /node --test|# pass/);
  assert.match(run.output, /Shell requests \(scripted run\): 1/);
  assert.equal((await cli(['resume'])).code, 0);
  assert.equal((await status()).runId, goal.runId);
});

test('final QA links a cited command to its run and test counts and rejects an invented reference', async t => {
  const { cli } = setup(t);
  const verify = (action, testRun) => cli([action, '--trusted-host', '--attempts', '1'], {
    SCRANTON_FAKE_GOAL_VERIFICATION: JSON.stringify({
      checks: [{ id: 'list', status: 'passed', evidence: 'Two assertions on rendered items', testRun }]
    }) + '\n[TEST_PASSED]'
  });
  const invalid = await verify('Verify the todo list', 2);
  assert.equal(invalid.code, 1, invalid.output);
  assert.match(invalid.output, /shell #2.*missing/i);
  const done = await verify('resume', 1);
  assert.equal(done.code, 0, done.output);
  assert.match(done.output, /2\/2 tests passed/);
  assert.match(done.output, /\[passed\] list .*shell #1/);
  const { finalQA } = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(finalQA.checks[0].testRun, 1);
  assert.deepEqual(finalQA.checks[0].testResult, { ...finalQA.shell.recent[0], runId: finalQA.runId });
  assert.equal(finalQA.checks[0].testResult.tests.passed, 2);
  assert.doesNotMatch(JSON.stringify(finalQA.checks), /# tests|node --test/);
});

test('named goal tests reject unrelated passes and persist through retries until the exact test passes', async t => {
  const { cli, data, registry } = setup(t);
  const fixture = path.join(path.dirname(data), 'acceptance.test.mjs');
  const original = Orchestrator.prototype.run;
  const prompts = [];
  let reporter = 'spec';
  t.mock.method(Orchestrator.prototype, 'run', function (...args) {
    const start = this.startRunner;
    this.startRunner = options => {
      if (options.agentId !== 'angela' || options.milestone) return start(options);
      prompts.push(options.message);
      return start({ ...options, spawn(_file, _argv, params) {
        const env = { ...params.env };
        delete env.NODE_TEST_CONTEXT;
        return spawn(process.execPath, ['--test', '--test-reporter=' + reporter, fixture], { ...params, env });
      } });
    };
    return original.apply(this, args);
  });
  const id = 'quoted-field', name = 'quotes survive CSV export';
  const mapping = ['--expect-test', id + '=' + name];
  const status = async () => JSON.parse((await cli(['status', '--json'])).output);
  const verify = (args, checks) => cli([...args, '--attempts', '1', '--trusted-host'], {
    SCRANTON_FAKE_GOAL_VERIFICATION: JSON.stringify({ checks }) + '\n[TEST_PASSED]'
  });
  const named = { id, status: 'passed', evidence: 'CSV export passed', testRun: 1 };
  const docs = { id: 'help', status: 'passed', evidence: 'Read README.md', inspection: true };
  const write = source => fs.writeFileSync(fixture, "import test from 'node:test';\n" + source);
  write("test('basic addition', () => {});");
  const first = await verify(['start', 'Check CSV', ...mapping], [named, docs]);
  assert.equal(first.code, 1, first.output);
  assert.match(first.output, /did not report a passing test.*quotes survive CSV export/);
  assert.match(first.output, /help .*inspection only/i);
  const blocked = await status();
  assert.equal(blocked.status, 'paused');
  assert.deepEqual(blocked.expectedTests, [{ id, name }]);
  assert.equal(blocked.finalQA.checks[0].status, 'blocked');
  assert.equal(blocked.finalQA.checks[0].testMatched, false);
  assert.doesNotMatch(JSON.stringify(blocked.finalQA), /basic addition|testHashes/);
  assert.equal((await verify(['resume', '--expect-test', id + '=basic addition'], [named])).code, 2);
  assert.equal((await status()).attempts, 1);
  assert.equal((await verify(['resume'], [docs])).code, 1);
  write("test('basic addition', () => {}); test.skip('quotes survive CSV export', () => {});");
  assert.equal((await verify(['resume'], [named])).code, 1);
  // The passing title and counts survive at the tail, but the report is incomplete.
  write("console.log('x'.repeat(80000)); test('quotes survive CSV export', () => {});");
  const clipped = await verify(['resume'], [named]);
  assert.equal(clipped.code, 1);
  assert.match(clipped.output, /truncated.*narrower/i);
  assert.match(clipped.output, /1\/1 test passed.*output truncated/i);
  const truncated = (await status()).finalQA.checks[0];
  assert.equal(truncated.testResult.tests.passed, 1);
  assert.equal(truncated.testResult.truncated, true);
  assert.equal(truncated.testMatched, false);
  write("import { suite } from 'node:test'; suite('csv', () => test('quotes survive CSV export', () => {}));");
  const mixed = await verify(['resume'], [named]);
  assert.equal(mixed.code, 1);
  assert.match(mixed.output, /--test-reporter=tap/);
  assert.match(mixed.output, /ambiguous titles/i);
  assert.equal((await status()).finalQA.checks[0].testResult.testReport, 'untyped');
  reporter = 'tap';
  const done = await verify(['resume'], [named, docs]);
  assert.equal(done.code, 0, done.output);
  const goal = await status();
  assert.equal(goal.finalQA.checks[0].testMatched, true);
  assert.equal(goal.finalQA.checks[0].testName, name);
  assert.equal(goal.finalQA.checks[1].inspection, true);
  assert.equal(goal.attempts, 6);
  assert.ok(prompts.every(prompt => prompt.includes(id) && prompt.includes(name)));
  assert.match(done.output, /matched.*quotes survive CSV export/i);
  assert.equal(registry.listProjects().length, 1);
});

test('invalid expected tests never create a project', async t => {
  const { cli, registry } = setup(t);
  for (const list of [['A'], ['A=   '], ['fine=one', 'fine=two'], ['two words=test'], ['a=b\nc'],
    Array.from({ length: 31 }, (_, i) => 'q' + i + '=test')]) {
    const result = await cli(['Check', ...list.flatMap(item => ['--expect-test', item])]);
    assert.equal(result.code, 2);
    assert.match(result.output, /--expect-test/);
    assert.deepEqual(registry.listProjects(), []);
  }
});

test('goal status distinguishes empty and skipped suites even when both shell requests exited zero', async t => {
  const { cli, registry, workspace } = setup(t);
  const project = registry.addProject({ name: 'Reports', workspace });
  const chat = registry.createChat(project.id, { title: 'Reports' }, 'Check the parser');
  registry.claimGoal(project.id, chat.id, null, 'verify-list');
  const progress = new GoalProgress(chat.hiveDir, registry.projectGoal(project.id));
  progress.begin('verify-list');
  const trace = goalShellTrace(false, 'verify-list');
  for (const skipped of [0, 2]) {
    trace.start({ seq: 10 + skipped, tool: 'bash' });
    trace.finish({ tool: 'bash', exitCode: 0, tests: { total: skipped, passed: 0, failed: 0, cancelled: 0, skipped, todo: 0 } });
  }
  const checks = [1, 2].map(testRun => ({ id: 'check' + testRun, status: 'passed', evidence: 'Exited zero', testRun }));
  const qa = { id: 'angela', passKeyword: 'TEST_PASSED', failKeyword: 'TEST_FAILED' };
  const result = progress.reviewGate(null, qa, { ok: true, keyword: qa.passKeyword, shellTrace: trace,
    text: JSON.stringify({ checks }) + '\n[TEST_PASSED]' });
  progress.finishQA(result, 'snapshot');
  progress.seal();
  registry.finishGoalAttempt(project.id, chat.id, { runId: 'verify-list', status: 'partial' });
  const { output } = await cli(['status']);
  assert.match(output, /Final QA \[BLOCKED\].*verify-list/);
  assert.match(output, /Milestones: no saved plan/);
  assert.match(output, /shell #1 .*event 10 .*exit 0 .*no tests discovered/);
  assert.match(output, /shell #2 .*event 12 .*exit 0 .*2 skipped/);
  assert.doesNotMatch(output, /0\/0 tests passed|\[TEST_PASSED\]/);
});

test('a failed attempt stays resumable and another objective cannot overwrite it', async t => {
  const { cli } = setup(t);
  const run = await cli(['Fix it', '--trusted-host', '--on-breaker', 'abort'], { SCRANTON_FAKE_FAIL_ROLE: 'dwight', SCRANTON_FAKE_FAIL: 'crash' });
  assert.notEqual(run.code, 0);
  const paused = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.attempts, 1);
  assert.notEqual((await cli(['Another objective'])).code, 0);
  const resume = await cli(['resume', '--trusted-host']);
  assert.equal(resume.code, 0, resume.output);
  const completed = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(completed.chatId, paused.chatId);
  assert.equal(completed.attempts, 2);
});

test('goal history and undo preview include only the goal attempts, newest restore first', async t => {
  const { cli, workspace, registry } = setup(t);
  const failed = checkReport('quote', 'failed', 'TEST_FAILED');
  const options = ['--attempts', '1', '--trusted-host'];
  assert.equal((await cli(['Implement CSV', ...options], { SCRANTON_FAKE_GOAL_VERIFICATION: failed })).code, 1);
  const status = async () => JSON.parse((await cli(['status', '--json'])).output);
  const first = await status();
  const resumed = await cli(['resume'], { SCRANTON_FAKE_GOAL_VERIFICATION: checkReport('quote', 'passed', 'TEST_PASSED') });
  assert.equal(resumed.code, 0, resumed.output);
  const done = await status();
  assert.deepEqual(done.history.map(h => h.runId), [first.runId, done.runId]);
  assert.deepEqual(done.history.map(h => h.status), ['partial', 'success']);
  assert.equal(done.history[0].tokens, first.budget.used);
  assert.equal(done.history[1].tokens, done.budget.used - first.budget.used);
  assert.equal(done.historyMissing, 0);
  const edited = path.join(workspace, 'todo.js');
  fs.appendFileSync(edited, '\n// Later user edit\n');
  const before = fs.readFileSync(edited, 'utf8');
  const result = await cli(['undo-preview', '--json']);
  assert.equal(result.code, 0, result.output);
  const preview = JSON.parse(result.output);
  assert.deepEqual(preview.attempts.map(row => row.runId), [done.runId, first.runId]);
  assert.ok(preview.attempts[1].files.some(f => f.path === 'todo.js' && f.action === 'changed'));
  assert.equal(preview.totals.changed, 1);
  assert.doesNotMatch(result.output, /Later user edit/);
  const text = (await cli(['undo-preview'])).output;
  assert.match(text, /Preview only/);
  assert.match(text, /changed.*todo\.js/i);
  assert.equal(fs.readFileSync(edited, 'utf8'), before);
  assert.equal(registry.projectGoal(done.projectId).attempts, 2);
  assert.deepEqual(await status(), done);
});

test('goal abandon preserves the chat and permits a new objective; invalid limits create nothing', async t => {
  const { cli, registry, workspace } = setup(t);
  assert.equal((await cli(['something', '--attempts', '0'])).code, 2);
  assert.equal(registry.listProjects().length, 0);
  const project = registry.addProject({ name: 'Goal', workspace });
  const chat = registry.createChat(project.id, { title: 'original' }, 'original');
  assert.equal((await cli(['abandon'])).code, 0);
  assert.equal(registry.getChat(project.id, chat.id).goal.abandoned, true);
  assert.notEqual((await cli(['resume'])).code, 0);
  const next = registry.createChat(project.id, { title: 'next' }, 'next');
  assert.equal(registry.projectGoal(project.id).chatId, next.id);
});

test('older histories report unknown attempts without inventing run IDs or losing the latest outcome', async t => {
  const { cli, registry, workspace } = setup(t);
  const project = registry.addProject({ name: 'Existing', workspace });
  const goalOptions = { attempts: 4, runId: 'known', outcome: { status: 'success', summary: 'Verified.' } };
  registry.createChat(project.id, { goalOptions }, 'Check export');
  const old = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(old.historyMissing, 3);
  assert.equal(old.history.length, 1);
  assert.equal(old.history[0].number, 4);
  assert.equal(old.history[0].status, 'success');
  assert.equal(old.history[0].missing, 1);
  const preview = JSON.parse((await cli(['undo-preview', '--json'])).output);
  assert.equal(preview.historyMissing, 3);
  assert.deepEqual(preview.attempts.map(a => a.runId), ['known']);
});

test('a saved goal without a progress checkpoint remains resumable', async t => {
  const { cli, registry, workspace } = setup(t);
  const project = registry.addProject({ name: 'Existing goal', workspace });
  const objective = 'Fix the todo CLI';
  const chat = registry.createChat(project.id, { title: objective }, objective);
  registry.claimGoal(project.id, chat.id, null, 'legacy-attempt');
  registry.finishGoalAttempt(project.id, chat.id, { runId: 'legacy-attempt', status: 'partial', summary: 'Final QA failed' }, 'Check empty-list rendering.');
  const old = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(old.status, 'paused');
  assert.equal(old.budget.missing, 1);
  assert.match(old.feedback, /empty-list rendering/);
  const resume = await cli(['resume', '--trusted-host', '--parallel', '1']);
  assert.equal(resume.code, 0, resume.output);
  const goal = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(goal.chatId, chat.id);
  assert.equal(goal.objective, objective);
  assert.equal(goal.attempts, 2);
  assert.equal(goal.budget.missing, 1);
  assert.match(fs.readFileSync(path.join(chat.hiveDir, 'michael', 'inbox.md'), 'utf8'), /empty-list rendering/);
});

test('session /goal forwards literal objectives and scopes status to the current project', async t => {
  const { workspace, data, registry, env } = setup(t);
  const project = registry.addProject({ name: 'Demo', workspace });
  const session = createSession({ cwd: workspace, values: { data }, env, pipelineCheck: () => null });
  const calls = [], ui = { run: async argv => {
    calls.push(argv);
    assert.match(session.recoverHint(), new RegExp(`^scranton goal status --data .* --project ${project.id}$`));
  }, notice() {} };
  await session.submit("/goal Fix the user's --help command", ui);
  await session.submit('/goal', ui);
  assert.deepEqual(calls, [
    ['goal', 'start', '--data', data, '--project', project.id, '--', "Fix the user's --help command"],
    ['goal', 'status', '--data', data, '--project', project.id],
  ]);
});

test('a human-blocked final QA pauses with its findings and accepts feedback on resume', async t => {
  const { cli } = setup(t);
  let verdict = 'BLOCKED', detail = 'The project owner must provide the missing fixture.';
  const original = Orchestrator.prototype.run;
  t.mock.method(Orchestrator.prototype, 'run', function (...args) {
    const start = this.startRunner;
    this.startRunner = options => {
      if (options.agentId === 'angela' && !options.milestone) {
        assert.match(options.message, /Final goal verification/);
        return { kill: async () => {}, done: Promise.resolve({ ok: true, keyword: verdict,
          text: `Acceptance checks\n${detail}\n[${verdict}]`, exitCode: 0, durationMs: 1 }) };
      }
      return start(options);
    };
    return original.apply(this, args);
  });
  const status = async () => JSON.parse((await cli(['status', '--json'])).output);
  const run = (...args) => cli([...args, '--trusted-host', '--parallel', '1'], { SCRANTON_RUN_ID: 'inherited-run' });
  const blocked = await run('Fix the todo CLI');
  assert.equal(blocked.code, 1, blocked.output);
  const paused = await status();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.attempts, 1);
  assert.notEqual(paused.runId, 'inherited-run');
  assert.match(paused.feedback, /missing fixture/);
  verdict = 'TEST_PASSED';
  detail = 'All acceptance checks passed.';
  const resumed = await run('resume', '--feedback', 'The project owner provided the fixture.');
  assert.equal(resumed.code, 0, resumed.output);
  const complete = await status();
  assert.equal(complete.status, 'complete');
  assert.equal(complete.attempts, 2);
  assert.equal(complete.chatId, paused.chatId);
});

test('a narrower QA failure allows a repair and every final check sees the entire original goal', async t => {
  const { cli } = setup(t);
  const objective = 'Fix the todo CLI.\nListing an empty store and exporting a quoted field must both work.';
  const reports = [
    { list: 'failed', export: 'failed' },
    { list: 'passed', export: 'failed' },
    { list: 'passed', export: 'passed' }
  ];
  let finalChecks = 0;
  const original = Orchestrator.prototype.run;
  t.mock.method(Orchestrator.prototype, 'run', function (...args) {
    const start = this.startRunner;
    this.startRunner = options => {
      if (options.agentId !== 'angela' || options.milestone) return start(options);
      assert.ok(options.message.includes(objective));
      const outcomes = reports[finalChecks++];
      const checks = Object.entries(outcomes).map(([id, status]) => ({ id, status, evidence: `test ${id}: ${status}` }));
      // The first pass keyword conflicts with the report. The goal must remain open.
      const keyword = finalChecks === 2 ? 'TEST_FAILED' : 'TEST_PASSED';
      const text = `QA report\n\n\`\`\`json\n${JSON.stringify({ checks })}\n\`\`\`\n\n[${keyword}]`;
      return { kill: async () => {}, done: Promise.resolve({ ok: true, keyword, text, exitCode: 0, durationMs: 1 }) };
    };
    return original.apply(this, args);
  });
  const run = await cli(['start', '--trusted-host', '--parallel', '1', '--', objective]);
  assert.equal(run.code, 0, run.output);
  const goal = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(goal.objective, objective);
  assert.equal(goal.attempts, 3);
  assert.equal(finalChecks, 3);
  assert.ok(goal.finalQA.checks.every(check => check.status === 'passed'));
  assert.match(run.output, /No shell requests recorded for final QA/);
  assert.match(run.output, /Goal complete\.\nAttempts: 3 \| Milestones: 4\/4 passed/);
  assert.ok(run.output.includes('Goal tokens: ' + goal.budget.used + ' recorded'), run.output);
});

test('a final QA verdict is discarded if the project changes while QA is running', async t => {
  const { cli, workspace } = setup(t);
  const todo = path.join(workspace, 'todo.js');
  const original = Orchestrator.prototype.run;
  t.mock.method(Orchestrator.prototype, 'run', function (...args) {
    const start = this.startRunner;
    this.startRunner = options => {
      if (options.agentId !== 'angela' || options.milestone) return start(options);
      fs.appendFileSync(todo, '\n// Edited by the owner during final QA.\n');
      return { kill: async () => {}, done: Promise.resolve({ ok: true, keyword: 'TEST_PASSED',
        text: 'All checks passed.\n[TEST_PASSED]', exitCode: 0, durationMs: 1 }) };
    };
    return original.apply(this, args);
  });
  const run = await cli(['Fix the todo CLI', '--trusted-host', '--parallel', '1']);
  assert.equal(run.code, 1, run.output);
  const goal = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(goal.status, 'paused');
  assert.equal(goal.pause.kind, 'workspace_changed');
  assert.equal(goal.finalQA, null);
  assert.match(fs.readFileSync(todo, 'utf8'), /Edited by the owner/);
});

test('concurrent callers cannot resume, replace or abandon an active goal', async t => {
  const { cli } = setup(t);
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  const original = Orchestrator.prototype.run;
  t.mock.method(Orchestrator.prototype, 'run', async function (...args) {
    started.resolve();
    await proceed.promise;
    return original.apply(this, args);
  });
  const first = cli(['Fix the task list', '--trusted-host']);
  try {
    await Promise.race([started.promise, first.then(r => { throw Error(r.output); })]);
    const goal = JSON.parse((await cli(['status', '--json'])).output);
    assert.equal(goal.status, 'running');
    assert.equal(goal.attempts, 1);
    for (const action of ['resume', 'abandon', 'A different goal']) assert.notEqual((await cli([action])).code, 0);
  } finally { proceed.resolve(); }
  assert.equal((await first).code, 0);
  assert.equal(JSON.parse((await cli(['status', '--json'])).output).attempts, 1);
});

function checkReport(id, status, keyword, evidence = 'node --test export.test.js') {
  return ['```json', JSON.stringify({ checks: [{ id, status, evidence }] }), '```', `[${keyword}]`].join('\n');
}

for (const [agent, pass, fail] of [['angela', 'TEST_PASSED', 'TEST_FAILED'], ['oscar', 'REVIEW_APPROVED', 'CHANGES_REQUESTED']]) {
  test(`goal rejects a contradictory ${agent} milestone pass before integration`, async t => {
    const { cli, registry, workspace } = setup(t);
    const original = Orchestrator.prototype.run;
    t.mock.method(Orchestrator.prototype, 'run', function (...args) {
      const start = this.startRunner;
      this.startRunner = options => {
        if (options.agentId !== agent || options.milestone !== 'm1') return start(options);
        return { kill: async () => {}, done: Promise.resolve({ ok: true, keyword: pass,
          text: checkReport('export', 'failed', pass), exitCode: 0, durationMs: 1 }) };
      };
      return original.apply(this, args);
    });
    const run = await cli(['Fix export', '--trusted-host', '--gates', agent, '--parallel', '1', '--max-cycles', '1', '--on-breaker', 'abort']);
    assert.equal(run.code, 1, run.output);
    assert.equal(fs.existsSync(path.join(workspace, 'todo.js')), false);
    const goal = JSON.parse((await cli(['status', '--json'])).output);
    assert.equal(goal.milestones[0].evidence, null);
    assert.match(goal.milestones[0].finding, /export/);
    assert.ok(!goal.milestones[0].finding.includes('[' + pass + ']'));
    assert.ok(goal.milestones[0].finding.includes('[' + fail + ']'));
    assert.equal(goal.milestones[0].openChecks[agent][0].id, 'export');
    const status = (await cli(['status'])).output;
    assert.match(status, /(?:QA Tester|Code Reviewer) \[failed\] export - node --test export.test.js/);
    assert.doesNotMatch(status, /"checks"/);
    const chat = registry.getChat(goal.projectId, goal.chatId);
    const events = fs.readFileSync(path.join(chat.hiveDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.type === 'agent_finished' && e.agent === agent && e.keyword === pass));
    assert.ok(events.some(e => e.type === 'cycle_result' && e.result === 'failed' && e.reason.includes(fail)));
    if (agent === 'oscar') assert.ok(events.some(e => e.type === 'gate_result' && e.result === 'failed' && e.keyword === fail));
  });
}

test('final QA cannot drop a failed check across a blocked response and a new attempt', async t => {
  const { cli } = setup(t);
  const run = (objective, report) => cli([objective, '--trusted-host', '--parallel', '1', '--attempts', '1'],
    { SCRANTON_FAKE_GOAL_VERIFICATION: report });
  const first = await run('Fix export', checkReport('quoted-field', 'failed', 'TEST_FAILED'));
  assert.equal(first.code, 1, first.output);
  const blocked = await run('resume', 'Waiting for a fixture.\n[BLOCKED]');
  assert.equal(blocked.code, 1, blocked.output);
  const incomplete = await run('resume', checkReport('empty-file', 'passed', 'TEST_PASSED'));
  assert.equal(incomplete.code, 1, incomplete.output);
  const paused = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pause.kind, 'qa_blocked');
  assert.match(paused.pause.reason, /quoted-field/);
  const done = await run('resume', checkReport('quoted-field', 'passed', 'TEST_PASSED'));
  assert.equal(done.code, 0, done.output);
});

test('bad Team settings do not register a project or leave a goal that must be abandoned', async t => {
  const { cli, registry } = setup(t);
  for (const flags of [['--gates', 'unknown'], ['--parallel', '0'], ['--sandbox-image', 'wrong-mode']]) {
    const run = await cli(['Build a CLI', ...flags]);
    assert.notEqual(run.code, 0, run.output);
    assert.deepEqual(registry.listProjects(), []);
  }
});

test('a missing registered workspace is reported without recreating it or starting a run', async t => {
  const { workspace, data, registry, env } = setup(t);
  const project = registry.addProject({ name: 'Moved', workspace });
  fs.renameSync(workspace, workspace + '-moved');
  const scope = ['--data', data, '--project', project.id];
  const command = async args => {
    let output = '';
    const stream = { isTTY: false, write(text) { output += text; } };
    const code = await runCli([...args, ...scope], { cwd: path.dirname(data), env, stdout: stream, stderr: stream, stdin: { isTTY: false } });
    return { code, output };
  };
  const doctor = await command(['doctor']);
  assert.equal(doctor.code, 1, doctor.output);
  assert.match(doctor.output, /\[FAIL\] workspace.*missing/i);
  for (const action of [['run', 'Build a CLI'], ['goal', 'Build a CLI']]) {
    const result = await command([...action, '--trusted-host']);
    assert.equal(result.code, 2, result.output);
    assert.match(result.output, /workspace.*does not exist/i);
    assert.deepEqual(registry.listChats(project.id), []);
  }
  registry.createChat(project.id, { title: 'Saved' }, 'Save my work');
  assert.equal((await command(['goal', 'resume', '--trusted-host'])).code, 2);
  const goal = JSON.parse((await command(['goal', 'status', '--json'])).output);
  assert.equal(goal.attempts, 0);
  assert.equal(fs.existsSync(workspace), false);
});

test('session goal controls stay in the current project and preserve literal objectives', async t => {
  const { workspace, data, registry, env } = setup(t);
  const project = registry.addProject({ name: 'Demo', workspace });
  const session = createSession({ cwd: workspace, values: { data }, env, pipelineCheck: () => null });
  const calls = [], notices = [];
  const ui = { run: async argv => calls.push(argv), notice: message => notices.push(message) };
  const scope = ['--data', data, '--project', project.id];
  await session.submit("/goal start --goal-tokens 50000 -- Fix the user's --help command", ui);
  await session.submit('/goal status --json', ui);
  await session.submit('/goal resume --extend-tokens 5000 --feedback "Run the CSV tests" --acknowledge-uncertain', ui);
  await session.submit('/goal resume parsing CSV', ui);
  await session.submit('/goal resume --data /other', ui);
  await session.submit('/goal resume --feedback "unfinished', ui);
  await session.submit('/goal start', ui);
  await session.submit('/goal start --goal-tokens 50000 stray words -- do it', ui);
  await session.submit('/goal start -- resume --help', ui);
  await session.submit('/goal start --expect-test "csv=quoted fields" --expect-test "rows=new lines" -- Fix CSV', ui);
  assert.deepEqual(calls, [
    ['goal', 'start', ...scope, '--goal-tokens', '50000', '--', "Fix the user's --help command"],
    ['goal', 'status', ...scope, '--json'],
    ['goal', 'resume', ...scope, '--extend-tokens', '5000', '--feedback', 'Run the CSV tests', '--acknowledge-uncertain'],
    ['goal', 'start', ...scope, '--', 'resume parsing CSV'],
    ['goal', 'start', ...scope, '--', 'resume --help'],
    ['goal', 'start', ...scope, '--expect-test', 'csv=quoted fields', '--expect-test', 'rows=new lines', '--', 'Fix CSV'],
  ]);
  assert.equal(notices.length, 4);
  assert.match(notices[2], /\/goal start .*-- objective/);
  assert.deepEqual(session.completions('/goal re'), ['/goal resume']);
});

test('goal status shows evidence once, a usable session command and no stale pause after abandonment', async t => {
  const { cli } = setup(t);
  const report = checkReport('export', 'failed', 'TEST_FAILED', 'Quoted fields differ from sample');
  const first = await cli(['Fix export', '--trusted-host', '--attempts', '1', '--goal-tokens', '90000'],
    { SCRANTON_FAKE_GOAL_VERIFICATION: report });
  assert.equal(first.code, 1, first.output);
  const { output } = await cli(['status'], { SCRANTON_SESSION: '1' });
  assert.match(output, /Milestones: 3\/4 passed/);
  assert.match(output, /m1, m2, m3.*Verified by QA Tester/);
  assert.equal(output.match(/Verified by QA Tester/g).length, 1);
  assert.match(output, /\d+ remaining/);
  assert.match(output, /\[failed\] export .*Quoted fields differ from sample/);
  assert.equal(output.split('Quoted fields differ from sample').length, 2);
  assert.doesNotMatch(output, /"checks"/);
  assert.match(output, /Continue: \/goal resume\n/);
  const json = JSON.parse((await cli(['status', '--json'], { SCRANTON_SESSION: '1' })).output);
  assert.match(json.continueCommand, /^scranton goal resume --data /);
  assert.equal(json.feedback, report);
  const abandoned = await cli(['abandon']);
  assert.doesNotMatch(abandoned.output, /Paused:|Continue:|Needed:/);
  assert.equal(JSON.parse((await cli(['status', '--json'])).output).pause, null);
});

test('a budget pause keeps the inspection steps for a conflicting checkout', async t => {
  const { cli, registry, workspace } = setup(t);
  const project = registry.addProject({ name: 'Test', workspace });
  const chat = registry.createChat(project.id, { title: 'Retry', goalOptions: { tokenLimit: 100 } }, 'Fix export');
  registry.claimGoal(project.id, chat.id, null, 'partial');
  const progress = new GoalProgress(chat.hiveDir, registry.projectGoal(project.id));
  progress.begin('partial');
  progress.observe({ type: 'agent_finished', agent: 'dwight', usage: { input: 200, output: 100 } });
  progress.pause('recovery', 'Cannot reconcile m1', 'Inspect retained edits before acknowledging.', 'm1');
  progress.seal();
  registry.finishGoalAttempt(project.id, chat.id, { runId: 'partial', status: 'partial' });
  const goal = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(goal.pause.kind, 'recovery');
  assert.match(goal.pause.reason, /Cannot reconcile m1/);
  assert.match(goal.pause.needed, /Inspect retained edits/);
  assert.match(goal.pause.needed, /--extend-tokens/);
  assert.match(goal.pause.needed, /at least 201 tokens/);
  assert.match(goal.continueCommand, /--extend-tokens 201 --acknowledge-uncertain$/);
});

test('resume can replace a saved sandbox choice without accepting conflicting flags', async t => {
  const { cli, registry, workspace } = setup(t);
  const project = registry.addProject({ name: 'Test', workspace });
  const chat = registry.createChat(project.id, { title: 'Retry', goalOptions: {
    options: { sandbox: 'docker', 'sandbox-image': 'previous-image' } } }, 'Fix export');
  const invalid = await cli(['resume', '--sandbox', 'docker', '--trusted-host']);
  assert.notEqual(invalid.code, 0);
  assert.equal(registry.projectGoal(project.id).attempts, 0);
  const result = await cli(['resume', '--trusted-host']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(registry.getChat(project.id, chat.id).goal.options, { 'trusted-host': true });
});

test('unknown effects remain separate across subsequent successful or rejected calls', async t => {
  const { cli } = setup(t);
  const original = Orchestrator.prototype.run;
  let observed;
  t.mock.method(Orchestrator.prototype, 'run', function (...args) {
    const start = this.startRunner;
    this.startRunner = options => {
      if (options.agentId !== 'dwight' || observed) return start(options);
      for (const [i, [tool, detail, uncertain, rejected]] of [
        ['agent_chat', 'unconfirmed message', true],
        ['bash', 'uncertain command', true],
        ['read', 'verified.txt', false],
        ['bash', 'confirmed command', false],
        ['bash', 'never ran', false, true],
      ].entries()) {
        const step = 'tool:0:' + i;
        options.onTool({ tool, activity: 'Checking', detail, rejected }, step);
        if (!rejected) options.onToolEnd({ tool, uncertain, isError: uncertain }, step);
      }
      observed = this.goalProgress.pendingInspection;
      return start(options);
    };
    return original.apply(this, args);
  });
  const result = await cli(['start', '--trusted-host', '--attempts', '1', '--parallel', '1', '--', 'Build a todo CLI']);
  assert.ok(observed);
  assert.match(observed.reason, /unconfirmed message/);
  assert.match(observed.reason, /uncertain command/);
  assert.doesNotMatch(observed.reason, /never ran|confirmed command|verified.txt/);
  assert.equal(result.code, 1, result.output);
  const goal = JSON.parse((await cli(['status', '--json'])).output);
  assert.equal(goal.status, 'paused');
  assert.equal(goal.pause.kind, 'uncertain_tool');
  assert.match(goal.continueCommand, /acknowledge-uncertain/);
});
