import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createScriptedProvider, getModel } from '../llm/index.js';
import { ROLE_NAMES, roleInSentence } from '../workflow.js';

// Test/demo-only; an ambient delay or failure setting never enables this provider.
export function scriptedSettings(value, env = process.env) {
  if (value === undefined && (env.SCRANTON_FAKE_MODE !== '1' || !env.SCRANTON_FAKE_SCENARIO)) return null;
  const settings = {};
  for (const [key, suffix] of Object.entries({ scenario: 'SCENARIO', delayMs: 'DELAY_MS', log: 'LOG', fail: 'FAIL', failRole: 'FAIL_ROLE', plan: 'PLAN', keyword: 'KEYWORD', keywordRole: 'KEYWORD_ROLE', missingKeywordRole: 'MISSING_KEYWORD_ROLE', longText: 'LONG_TEXT', reportFail: 'REPORT_FAIL', expectPrompt: 'EXPECT_PROMPT', deterministic: 'DETERMINISTIC', leadPlan: 'LEAD_PLAN', leadEndAfter: 'LEAD_END_AFTER', leadAsk: 'LEAD_ASK', leadFinishEarly: 'LEAD_FINISH_EARLY', leadRevise: 'LEAD_REVISE', leadSession: 'LEAD_SESSION' })) {
    if (env[`SCRANTON_FAKE_${suffix}`] !== undefined) settings[key] = env[`SCRANTON_FAKE_${suffix}`];
  }
  return { scenario: 'happy', ...settings, ...(typeof value === 'string' ? { scenario: value } : value) };
}

function parseInbox(text) {
  const match = /---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const header = {};
  for (const line of match?.[1].split(/\r?\n/) ?? []) {
    const at = line.indexOf(':');
    if (at > 0) header[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { header, body: match ? text.slice(match.index + match[0].length) : text };
}

const TODO_JS = (rev) => `// ${rev}
import fs from 'node:fs';

export function load(file = 'todos.json') {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

export function save(items, file = 'todos.json') {
  fs.writeFileSync(file, JSON.stringify(items, null, 2));
}

export function add(items, text) {
  const id = items.reduce((max, t) => Math.max(max, t.id), 0) + 1;
  return [...items, { id, text, done: false }];
}

export function done(items, id) {
  return items.map((t) => (t.id === id ? { ...t, done: true } : t));
}

export function format(items) {
  return items.map((t) => \`\${t.done ? '[x]' : '[ ]'} \${t.id}. \${t.text}\`).join('\\n');
}
`;

const CLI_JS = (rev) => `// ${rev}
import { add, done, format, load, save } from './todo.js';

const [command, ...rest] = process.argv.slice(2);
let items = load();
if (command === 'add') items = add(items, rest.join(' '));
else if (command === 'done') items = done(items, Number(rest[0]));
else if (command !== 'list') {
  console.error('usage: node cli.js add <text> | list | done <id>');
  process.exit(1);
}
save(items);
console.log(format(items));
`;

const TEST_JS = (rev) => `// ${rev}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { add, done, format } from '../todo.js';

test('add numbers items and done marks them', () => {
  let items = add([], 'milk');
  items = add(items, 'eggs');
  assert.deepEqual(items.map((t) => t.id), [1, 2]);
  assert.equal(done(items, 2)[1].done, true);
});

test('format renders a checkbox per item', () => {
  assert.equal(format(done(add([], 'milk'), 1)), '[x] 1. milk');
});
`;

const README_MD = (rev) => `# Todo CLI\n\n${rev}\n\n    node cli.js add "buy milk"\n    node cli.js list\n    node cli.js done 1\n\nRun the tests with \`node --test\`.\n`;

const PLAN = (request, layout) => ({
  milestones: [
    {
      id: 'm1',
      title: 'Todo storage module',
      description: `Create todo.js with load/save/add/done/format helpers backed by todos.json. Context: ${request}`,
      acceptanceCriteria: ['add() numbers items consecutively', 'done() marks exactly one item', 'items survive a save/load round trip']
    },
    {
      id: 'm2',
      title: 'Command line interface',
      description: 'Create cli.js: `add <text>`, `list` and `done <id>` on top of todo.js.',
      acceptanceCriteria: ['`node cli.js add "x"` prints the list including x', '`node cli.js done 1` marks item 1 done', 'unknown commands print usage and exit 1']
    },
    {
      id: 'm3',
      title: 'Tests and README',
      description: 'Add node:test tests for todo.js and a README with usage.',
      acceptanceCriteria: ['`node --test` passes', 'README documents add, list and done']
    }
  ].map((m, i) => layout === 'parallel' ? { ...m, dependsOn: i < 2 ? [] : ['m1', 'm2'] } : m)
});

const textOf = (content) => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
const CLOSED = new Set(['passed', 'skipped', 'failed']);

// Rebuilds what the lead knows from its own tool results, so a continued session picks up where it stopped.
function leadView(messages) {
  const view = { plan: null, ms: new Map(), revision: 0, rejectedRevisions: 0, asked: 0, listed: false, calls: 0 };
  const entry = (id) => {
    if (!view.ms.has(id)) view.ms.set(id, { status: 'pending', deliveries: 0, delivered: false, gates: new Set(), fix: null, blocked: null, feedback: null, skip: false, attempts: 0, refusals: 0 });
    return view.ms.get(id);
  };
  const calls = new Map();
  for (const message of messages) {
    if (message.role === 'assistant') for (const block of message.content ?? []) if (block.type === 'toolCall') { calls.set(block.id, block); view.calls++; }
    if (message.role !== 'toolResult') continue;
    const call = calls.get(message.toolCallId);
    if (!call) continue;
    let data = null;
    try { data = JSON.parse(textOf(message.content)); } catch { /* plain-text results carry no state */ }
    if (call.name === 'ls') view.listed = true;
    if (call.name === 'plan_set') {
      if (message.isError) { view.rejectedRevisions++; continue; }
      view.plan = data.milestones; view.revision = data.revision;
      for (const m of view.plan) entry(m.id);
      for (const id of [...view.ms.keys()]) if (!view.plan.some((m) => m.id === id)) view.ms.delete(id);
    } else if (call.name === 'delegate' && !message.isError) {
      for (const r of data.results) {
        if (!r.milestone) continue;
        const e = entry(r.milestone);
        if (r.agent === 'dwight') {
          e.attempts++; e.feedback = null;
          if (r.skipped) e.status = 'skipped';
          else if (r.keyword === 'TASK_COMPLETE') Object.assign(e, { status: 'active', delivered: true, deliveries: e.deliveries + 1, gates: new Set(), fix: null, blocked: null });
          else if (r.keyword === 'BLOCKED' || r.error) Object.assign(e, { status: 'active', blocked: r.error ?? r.report });
          else Object.assign(e, { status: 'active', fix: r.report });
        } else if (r.ok) e.gates.add(r.agent);
        else if (r.keyword === 'BLOCKED' || r.error) e.blocked = r.error ?? r.report;
        else { e.gates.delete(r.agent); e.fix = r.report; }
      }
    } else if (call.name === 'milestone_finish') {
      const e = entry(call.arguments.milestone);
      if (message.isError) e.refusals++;
      else e.status = data.status;
    } else if (call.name === 'ask_human' && !message.isError) {
      view.asked++;
      const e = call.arguments.milestone ? entry(call.arguments.milestone) : null;
      if (e?.blocked) Object.assign(e, { blocked: null, feedback: data.decision === 'feedback' ? data.feedback : 'Try again.', skip: data.decision === 'skip' });
    }
  }
  return view;
}

/** The next step of the scripted lead-mode orchestrator, chosen from its latest tool results. */
function leadTurn(messages, settings, request) {
  const view = leadView(messages);
  const id = `lead-${messages.length}`;
  const call = (name, args) => ({ text: `Using ${name}.`, toolCalls: [{ id, name, arguments: args }] });
  const first = textOf(messages.find((m) => m.role === 'user')?.content);
  const block = (name) => {
    const at = first.indexOf(`\n## ${name}\n`);
    if (at < 0) return '';
    const rest = first.slice(at + name.length + 5);
    const end = rest.indexOf('\n## ');
    return (end < 0 ? rest : rest.slice(0, end)).trim();
  };
  const team = block('Team');
  request = block('Request') || request;
  const gates = [...team.matchAll(/^- `([^`]+)` .*\(gate/gm)].map((m) => m[1]);
  if (!view.plan) {
    if (settings.scenario === 'question') return { text: `The Team orchestrator asks ${roleInSentence('michael')} to plan the request, ${roleInSentence('dwight')} to implement each milestone, and ${roleInSentence('angela')} to verify it. Failed checks return to ${roleInSentence('dwight')}; repeated failures pause for a human.\n[ANSWER_READY]` };
    if (!view.listed) return call('ls', { path: '.' });
    return call('plan_set', { milestones: PLAN(request, settings.leadPlan).milestones });
  }
  const status = (mid) => view.ms.get(mid)?.status;
  const plan = view.plan;
  const done = plan.filter((m) => status(m.id) === 'passed').length;
  const report = { text: `Completed the run: ${done} of ${plan.length} milestones passed. Every passed milestone was verified by its gates.\n[REPORT_READY]` };
  if (settings.leadRevise && status('m1') === 'passed' && view.revision === 0) {
    const kept = plan.map((m) => ({ title: m.title, description: m.description, acceptanceCriteria: m.acceptanceCriteria, dependsOn: m.dependsOn }));
    if (!view.rejectedRevisions) return call('plan_set', { milestones: [{ ...kept[0], title: `${kept[0].title} (renamed)` }, ...kept.slice(1)] });
    return call('plan_set', { milestones: [kept[0], { ...kept[1], title: `${kept[1].title} (revised)` }] });
  }
  if ((settings.leadAsk === true || settings.leadAsk === '1') && !view.asked) return call('ask_human', { question: 'Should the CLI also support a "remove" command?' });
  const open = plan.filter((m) => !CLOSED.has(status(m.id)));
  if (!open.length) return report;
  if (settings.leadEndAfter !== undefined && done >= Number(settings.leadEndAfter)) return report;
  for (const m of open) {
    const e = view.ms.get(m.id);
    if (e.skip) return call('milestone_finish', { milestone: m.id, status: 'skipped', reason: 'The human skipped it' });
    const failed = (m.dependsOn ?? []).find((d) => CLOSED.has(status(d)) && status(d) !== 'passed');
    if (failed) return call('milestone_finish', { milestone: m.id, status: 'skipped', reason: `Prerequisite ${failed} did not pass` });
  }
  const passedAll = (e) => gates.every((g) => e.gates.has(g));
  const early = (settings.leadFinishEarly === true || settings.leadFinishEarly === '1') ? view.ms.get(plan[0].id) : null;
  if (early && !CLOSED.has(early.status) && early.delivered && !early.fix) {
    if (early.deliveries === 1 && !passedAll(early) && early.refusals === 0) return call('milestone_finish', { milestone: plan[0].id, status: 'passed' });
    if (early.deliveries === 1 && passedAll(early)) return call('delegate', { tasks: [{ agent: 'dwight', milestone: plan[0].id, message: 'Add a one-line comment at the top of the file, then deliver again.' }] });
    if (early.deliveries === 2 && !passedAll(early) && early.refusals === 1) return call('milestone_finish', { milestone: plan[0].id, status: 'passed' });
  }
  const finish = open.find((m) => { const e = view.ms.get(m.id); return e.delivered && !e.fix && passedAll(e); });
  if (finish) return call('milestone_finish', { milestone: finish.id, status: 'passed' });
  const blocked = open.find((m) => view.ms.get(m.id).blocked);
  if (blocked) return call('ask_human', { question: `${blocked.id} is blocked: ${String(view.ms.get(blocked.id).blocked).split('\n')[0]}`, milestone: blocked.id });
  const check = open.filter((m) => { const e = view.ms.get(m.id); return e.delivered && !e.fix && !passedAll(e); });
  if (check.length) return call('delegate', { tasks: check.flatMap((m) => gates.map((agent) => ({ agent, milestone: m.id, message: `Check ${m.id} against its acceptance criteria.` }))) });
  const ready = open.filter((m) => { const e = view.ms.get(m.id); return (!e.delivered || e.fix || e.feedback) && (m.dependsOn ?? []).every((d) => status(d) === 'passed'); });
  if (ready.length) return call('delegate', { tasks: ready.map((m) => {
    const e = view.ms.get(m.id);
    const message = e.feedback ? `## Human feedback\n\n${e.feedback}` : e.fix ? `The gates failed on your last delivery. Fix this, then deliver again:\n\n${String(e.fix).slice(0, 1500)}` : `Implement ${m.title}. Keep the change small and run the tests.`;
    return { agent: 'dwight', milestone: m.id, message, ...(e.attempts ? { session: settings.leadSession === 'fresh' ? 'fresh' : 'continue' } : {}) };
  }) });
  return report;
}


export async function createAgentScript(value, options) {
  const settings = scriptedSettings(value, options.env);
  if (!settings) return null;
  const { scenario } = settings;
  const role = options.agentId, inbox = parseInbox(options.message);
  const milestone = inbox.header.milestone || options.milestone || options.env.SCRANTON_MILESTONE || '';
  const cycle = Number(inbox.header.cycle || options.cycle || options.env.SCRANTON_CYCLE || 1);
  const kind = inbox.header.kind || '';
  const section = name => new RegExp(`^## ${name}[^\\n]*\\n+([\\s\\S]*?)(?=\\n## |$)`, 'm').exec(inbox.body)?.[1].trim() ?? '';
  const delayMs = Number(settings[`${role}DelayMs`] ?? options.env[`SCRANTON_FAKE_${role.toUpperCase()}_DELAY_MS`] ?? settings.delayMs ?? 0);
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error('Invalid scripted delay');
  if (settings.log) await fs.appendFile(settings.log, JSON.stringify({ role, cwd: options.cwd, milestone, cycle, kind, scenario,
    instanceId: options.instanceId, runId: options.runId, agentConfig: options.agentConfig, sessionId: options.sessionId, invocationKey: options.invocationKey,
    message: options.message, messages: options.messages, systemPrompt: options.systemPrompt, systemPromptFile: options.systemPromptFile,
    scranton: Object.fromEntries(Object.entries(options.env).filter(([key]) => /^SCRANTON_(?:AGENT|RUN_ID|MILESTONE|CYCLE|CONVERSATION|ROLE_KIND|PASS_KEYWORD|FAIL_KEYWORD|INSTANCE_ID)$/.test(key))) }) + '\n');
  const conversation = options.env.SCRANTON_CONVERSATION === '1';
  const goalVerification = options.env.SCRANTON_FAKE_GOAL_VERIFICATION;
  let failure = conversation && kind === 'report_request' ? settings.reportFail : null;
  failure ||= !settings.failRole || settings.failRole === role ? settings.fail : null;
  const turns = [];
  let call = 0;
  const tool = (name, args) => turns.push({ text: `Using ${name}.`, toolCalls: [{ id: `scenario-${++call}`, name, arguments: args }] });
  let answer;
  const lead = role === 'michael' && options.agentConfig?.tools?.includes('delegate');
  if (lead) answer = null;
  else if (role === 'michael') {
    if (kind === 'progress') answer = settings.progressAnswer ?? (scenario === 'breaker' || scenario === 'security_issues' ? '[STALLED]\nThe underlying problem keeps returning.' : '[PROGRESS]\nThe failure has narrowed.');
    else if (conversation && kind === 'report_request') answer = settings.reportFail === 'missing' ? 'Report without a keyword.' : 'Completed the requested work. The milestone checks passed.\n[REPORT_READY]';
    else if (conversation && scenario === 'question') answer = `The Team orchestrator asks ${roleInSentence('michael')} to plan the request, ${roleInSentence('dwight')} to implement each milestone, and ${roleInSentence('angela')} to verify it. Failed checks return to ${roleInSentence('dwight')}; repeated failures pause for a human.\n[ANSWER_READY]`;
    else answer = settings.plan === 'invalid' ? 'I could not decide how to split this up.\n[PLAN_READY]' : `Here is the plan: three small milestones.\n\n\`\`\`json\n${JSON.stringify(PLAN(section('Request') || 'the request'), null, 2)}\n\`\`\`\n\n[PLAN_READY]`;
    if (kind !== 'progress' && (!conversation || kind !== 'report_request')) tool('ls', { path: '.' });
  } else if (role === 'angela' || role === 'oscar' || role === 'hank' || options.agentConfig?.kind === 'gate' || options.env.SCRANTON_ROLE_KIND === 'gate') {
    const failed = scenario === 'progress' && cycle < 5 || scenario === 'flaky' && milestone === 'm2' && cycle === 1 || scenario === 'breaker' && role === 'angela' && milestone === 'm2' && !/human feedback/i.test(inbox.body) || role !== 'hank' && role !== 'angela' && scenario === 'changes_once' && cycle === 1 || role === 'hank' && scenario === 'security_issues';
    const pass = options.env.SCRANTON_PASS_KEYWORD || ({ angela: 'TEST_PASSED', oscar: 'REVIEW_APPROVED', hank: 'SECURITY_PASSED' }[role]) || options.agentConfig?.keywords?.[0];
    const fail = options.env.SCRANTON_FAIL_KEYWORD || ({ angela: 'TEST_FAILED', oscar: 'CHANGES_REQUESTED', hank: 'SECURITY_ISSUES' }[role]) || options.agentConfig?.keywords?.[1];
    if (role === 'angela') { tool('ls', { path: '.' }); tool('read', { path: 'todo.js' }); tool('bash', { command: 'node --test' }); }
    const criteria = section('Acceptance criteria').split('\n').map(line => line.replace(/^-\s*/, '').trim()).filter(Boolean);
    if (role === 'angela') {
      if (failed) tool('bash', { command: 'node cli.js done 1' });
      answer = [`QA report for ${milestone} (cycle ${cycle}): ${failed ? 'one criterion fails.' : 'all criteria verified.'}`, '',
        ...criteria.map((criterion, i) => `${i + 1}. ${failed && i === 0 ? 'FAIL' : 'PASS'} - ${criterion}${failed ? '' : ' (evidence: node --test, 0 failures)'}`), '',
        ...(failed ? ['### Failure', 'Command: `node cli.js done 1`', 'Output: TypeError: Cannot read properties of undefined (reading "done")', 'Expected: item 1 is marked done and the list is printed', 'Actual: the CLI crashes on an empty todos.json', 'Suspected file: cli.js', ''] : []),
        `[${failed ? fail : pass}]`].join('\n');
      if (!milestone && goalVerification && /Final goal verification/.test(inbox.body)) answer = goalVerification;
    } else answer = `${Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role] : role} report: ${failed ? 'Unhandled input crosses a trust boundary; validate cli.js arguments before use.' : 'All checks passed.'}\n[${scenario === 'blocked' ? 'BLOCKED' : failed ? fail : pass}]`;
  } else if (scenario === 'access') {
    const request = section('Overall request') || section('Request') || inbox.body;
    const named = /(?:~[\\/]|[a-z]:[\\/]|\/)[^\s\"'`]+/i.exec(request)?.[0];
    const target = settings.path ?? options.env.SCRANTON_FAKE_ACCESS_PATH ?? named ?? (/\bDocuments\b/i.test(request) ? path.join(options.access?.home ?? options.home ?? options.cwd, 'Documents') : options.cwd);
    tool('request_access', { path: target, mode: settings.mode ?? 'read', reason: 'Inspect the path named in the request' });
    tool('ls', { path: target });
    tool('read', { path: path.join(target, settings.file ?? 'example.txt') });
    answer = 'Inspected the requested outside path.\n[TASK_COMPLETE]';
  } else {
    tool('ls', { path: '.' });
    if (scenario === 'blocked' && milestone === 'm2' && kind !== 'feedback' && !/^## Human feedback/m.test(inbox.body)) answer = 'I need a human decision before I write the CLI.\n[BLOCKED]';
    else {
      const rev = `revision for cycle ${cycle} (${kind || 'task'})`;
      const files = milestone === 'm1' ? [['todo.js', TODO_JS(rev)]] : milestone === 'm2' ? [['cli.js', CLI_JS(rev)]] : milestone === 'm3' ? [['test/todo.test.js', TEST_JS(rev)], ['README.md', README_MD(rev)]] : [[`${milestone || 'work'}.md`, `# ${milestone || 'work'}\n\n${rev}\n`]];
      // A fresh repair session has no previous observations. Exercise the
      // same read-before-replace path as the real Developer.
      for (const [path, content] of files) {
        if (cycle > 1) tool('read', { path });
        tool('write', { path, content });
      }
      tool('bash', { command: 'node --test' });
      answer = `Implemented ${milestone || 'the task'} (cycle ${cycle}).\nFiles: ${files.map(([file]) => file).join(', ')}\n${kind === 'feedback' ? 'Applied the human feedback: ' + section('Human feedback').split('\n')[0] : kind === 'bug_report' ? `Fixed the failures from ${roleInSentence('angela')}'s report.` : ''}\nTest command: node --test\n[TASK_COMPLETE]`;
    }
  }
  const decorate = (turn) => Object.assign(turn, { delayMs, thinking: 'Checking the request and choosing the next safe step.', usage: { input: 800, output: 120 }, chunkSize: 60 });
  let provider;
  if (lead) {
    // Reactive: each request picks the next step from the latest tool results, not from a fixed list.
    const request = section('Request') || 'the request';
    const calls = [];
    provider = { calls, stream: (model, context, requestOptions) => {
      const one = createScriptedProvider([decorate(leadTurn(context.messages, settings, request))]);
      const stream = one.stream(model, context, requestOptions);
      calls.push(...one.calls);
      return stream;
    } };
  } else {
    if (settings.keyword && settings.keywordRole === role) answer = answer.replace(/\[[A-Z_]+\](?=\s*$)/, `[${settings.keyword}]`);
    if (settings.missingKeywordRole === role) answer = answer.replace(/\[[A-Z_]+\](?=\s*$)/, '');
    if (conversation && (settings.longText === true || settings.longText === '1')) answer = 'x'.repeat(17000) + '\n' + answer;
    turns.push({ text: answer });
    for (const turn of turns) decorate(turn);
    // On replay, earlier calls are checkpoint hits. Index by durable turn
    // instead of restarting the script from its first side effect.
    const calls = [];
    provider = { calls, stream(model, context, requestOptions) {
      const index = requestOptions?.scriptedTurn ?? calls.length;
      const one = createScriptedProvider(turns.slice(index, index + 1));
      const stream = one.stream(model, context, requestOptions);
      calls.push(...one.calls);
      return stream;
    } };
  }
  const llm = { calls: provider.calls, stream(model, context, requestOptions) {
    const stream = provider.stream(model, context, requestOptions);
    if (!failure && options.env.SCRANTON_FAKE_NO_USAGE_ROLE === role) {
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        async result() { return { ...await stream.result(), usage: undefined }; }
      };
    }
    if (!failure || failure === 'missing') return stream;
    const injected = { exit1: ['exit', 'Scripted agent exited with code 1'], stoperror: ['stop_reason', 'Scripted provider stopped with an error'], nomessage: ['no_message', 'Scripted agent finished without producing an assistant message'] }[failure];
    return { async *[Symbol.asyncIterator]() {
      if (failure === 'hang') await delay(2147483647, undefined, { signal: requestOptions.signal });
      throw Object.assign(new Error(injected?.[1] ?? 'Unknown scripted failure'), { name: `ScriptedAgentFailure:${injected?.[0] ?? 'agent'}`, agentFailure: injected?.[0] ?? 'agent' });
    }, result: () => stream.result() };
  } };
  if (settings.expectPrompt && !(options.systemPrompt ?? '').includes(settings.expectPrompt)) throw new Error('Scripted resolved system prompt missing');
  return { llm, model: getModel('openai', 'gpt-4o'), spawn() {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stdout.end('# tests 2\n# pass 2\n# fail 0\n'); child.stderr.end(); child.emit('close', 0); });
    return child;
  } };
}
