// Lead mode (execution.lead): the Planner leads the whole run and may revise its plan. The stores keep what a
// persisting milestone has run through a revision, say "Plan revised", read the five orchestration tools as words,
// label the run, and the New run form offers the mode as one choice that excludes Skip planning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduceAll, describe, normalizeExecution, orchestrationLine } from '../../visualizer/public/js/state.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { toolLine } from '../../visualizer/public/js/activity-model.js';
import { executionBadges } from '../../visualizer/public/js/lanes.js';
import { buildRunRequest, errorField, WORKFLOW_KEY } from '../../visualizer/public/js/control.js';
import { buildFollowUp } from '../../visualizer/public/js/scope.js';
import { createControlPanel } from '../../visualizer/public/js/control-panel.js';
import { createModelPickerStore } from '../../visualizer/public/js/model-picker-store.js';
import { createState } from '../../visualizer/public/js/state.js';
import { runProbe } from './fixtures/run-probe.js';
import { panelsProbe } from './fixtures/panels-probe.js';
import { topbarProbe } from './fixtures/topbar-probe.js';
import { installDom } from './fixtures/fake-dom.js';

const RUN = 'run-lead';
function events(list) {
  return list.map(([type, fields], i) => ({ v: 1, seq: i + 1, ts: new Date(Date.UTC(2026, 10, 30, 9, 0, i)).toISOString(), runId: RUN, type, ...fields }));
}
const M = (id, title, dependsOn = []) => ({ id, title, description: `${title} work`, acceptanceCriteria: [`${title} works`], dependsOn });
// the lead says a line before each tool, as the scripted lead does, so each tool is its own chat row
const say = (text) => ['agent_message', { agent: 'michael', instanceId: 'michael', milestoneId: null, cycle: null, text, final: false }];
const LEAD_RUN = [
  ['run_started', { request: 'Build a todo CLI', workspace: '/ws', maxFailedCycles: 12, execution: { maxParallel: 1, isolation: 'worktree', lead: true, conversation: true } }],
  ['plan_ready', { milestones: [M('m1', 'Storage'), M('m2', 'CLI', ['m1']), M('m3', 'Docs', ['m2'])] }],
  say('Next.'),
  ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'delegate', detail: 'dwight-m1' }],
  ['milestone_started', { milestoneId: 'm1', index: 0, total: 3, title: 'Storage' }],
  ['hive_write', { from: 'michael', to: 'dwight', file: 'dwight-m1/inbox.md', kind: 'task', summary: 'm1: build storage', instanceId: 'dwight-m1', milestoneId: 'm1', cycle: 1 }],
  ['cycle_result', { milestoneId: 'm1', cycle: 1, result: 'failed', failedCycles: 1, reason: 'QA failed' }],
  ['cycle_result', { milestoneId: 'm1', cycle: 2, result: 'passed', failedCycles: 0, reason: 'All gates passed' }],
  say('Next.'),
  ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'milestone_finish', detail: 'm1 passed' }],
  ['milestone_finished', { milestoneId: 'm1', status: 'passed' }],
  say('Next.'),
  ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'plan_set', detail: '' }],
  ['plan_ready', { revision: 1, milestones: [M('m1', 'Storage'), M('m2', 'CLI (revised)', ['m1']), M('m3', 'Packaging', ['m2'])] }],
];

test('a revision keeps what persisting milestones have run, changes their text, drops removed and adds new ones', () => {
  const before = reduceAll(events(LEAD_RUN.slice(0, -1)));
  const m1 = before.milestones.find((m) => m.id === 'm1');
  assert.equal(m1.status, 'passed');
  assert.equal(m1.cycles, 2);
  const revised = events([
    ...LEAD_RUN.slice(0, -1),
    ['plan_ready', { revision: 1, milestones: [M('m1', 'Storage'), M('m2', 'CLI (revised)', ['m1']), M('m3', 'Packaging', ['m2']), M('m4', 'Docs', ['m3'])] }],
  ]);
  const s = reduceAll(revised);
  assert.deepEqual(s.milestones.map((m) => [m.id, m.title, m.status]), [['m1', 'Storage', 'passed'], ['m2', 'CLI (revised)', 'pending'], ['m3', 'Packaging', 'pending'], ['m4', 'Docs', 'pending']]);
  const kept = s.milestones[0];
  assert.equal(kept.cycles, 2, 'the cycle count survives');
  assert.equal(kept.lastResult, m1.lastResult);
  assert.equal(kept.lastReason, m1.lastReason);
  assert.equal(s.milestones[1].description, 'CLI (revised) work');
  assert.deepEqual(s.milestones[3].acceptanceCriteria, ['Docs works']);
  assert.equal(s.milestoneTotal, 4);

  const shrunk = reduceAll(events([...LEAD_RUN.slice(0, -1), ['plan_ready', { revision: 2, milestones: [M('m1', 'Storage'), M('m2', 'CLI', ['m1'])] }]]));
  assert.deepEqual(shrunk.milestones.map((m) => m.id), ['m1', 'm2']);
  assert.equal(shrunk.milestones[0].status, 'passed');
  assert.equal(shrunk.milestoneTotal, 2);

  // a plan_ready without revision is a first plan, as before: everything starts fresh
  const fresh = reduceAll(events([...LEAD_RUN.slice(0, -1), ['plan_ready', { milestones: [M('m1', 'Storage')] }]]));
  assert.equal(fresh.milestones[0].status, 'pending');
  assert.equal(fresh.milestones[0].cycles, 0);
});

test('execution.lead is kept only when on; the lanes label the run orchestrator-led', () => {
  assert.equal(normalizeExecution({ lead: true }).lead, true);
  assert.equal(Object.hasOwn(normalizeExecution({ lead: false }), 'lead'), false);
  assert.equal(Object.hasOwn(normalizeExecution({ maxParallel: 2 }), 'lead'), false);
  assert.equal(reduceAll(events(LEAD_RUN)).execution.lead, true);
  const badges = executionBadges(normalizeExecution({ lead: true, maxParallel: 2 }));
  assert.deepEqual(badges[0], ['orchestrator-led', 'The Planner leads the whole run as one session and steers the other agents', '']);
  assert.equal(executionBadges(normalizeExecution({ maxParallel: 2 })).some(([t]) => t === 'orchestrator-led'), false);
});

test('the log and the chat say "Plan revised" for a revision and read the orchestration tools as words', () => {
  const ev = events(LEAD_RUN);
  const plans = ev.filter((e) => e.type === 'plan_ready');
  assert.equal(describe(plans[0]).text, 'Plan ready with 3 milestones');
  assert.equal(describe(plans[1]).text, 'Plan revised: 3 milestones');
  const tools = ev.filter((e) => e.type === 'agent_tool');
  assert.deepEqual(tools.map((e) => describe(e).text), ['Delegating dwight-m1', 'Finishing m1 passed', 'Publishing the plan']);
  assert.deepEqual(tools.map((e) => toolLine(e)), ['Delegating dwight-m1', 'Finishing m1 passed', 'Publishing the plan']);
  assert.equal(orchestrationLine('ask_human', 'Add a remove command?'), 'Asking a human: Add a remove command?');
  assert.equal(orchestrationLine('team_status', ''), 'Checking the team status');
  assert.equal(orchestrationLine('bash', 'ls'), null);
  assert.equal(toolLine({ tool: 'bash', detail: 'node --test' }), 'Running node --test');

  const out = teamChatAdapter({ events: ev, state: reduceAll(ev), runs: [] });
  const texts = out.filter((e) => e.kind === 'activity').map((e) => e.text);
  assert.ok(texts.includes('Plan ready: 3 milestones'));
  assert.ok(texts.includes('Plan revised: 3 milestones'));
  assert.ok(texts.includes('Delegating dwight-m1'));
  assert.ok(texts.includes('Finishing m1 passed'));
  assert.ok(texts.includes('Publishing the plan'));
});

test('buildRunRequest sends lead only when ticked and refuses it together with Skip planning', () => {
  const c = { scenarios: ['happy'] };
  assert.equal(buildRunRequest({ request: 'x' }, c).body.lead, undefined);
  assert.equal(buildRunRequest({ request: 'x', lead: false }, c).body.lead, undefined);
  assert.equal(buildRunRequest({ request: 'x', lead: true }, c).body.lead, true);
  assert.deepEqual(buildRunRequest({ request: 'x', lead: true, noPlan: true }, c),
    { error: 'Orchestrator leads the run needs the Planner: turn off Skip planning or this option.', field: 'lead' });
  assert.equal(buildFollowUp({ goal: 'more', execution: { lead: true } }, c).body.lead, true);
  assert.equal(errorField('Invalid lead'), 'lead');
  assert.equal(errorField('Lead mode needs the Planner: lead cannot be combined with noPlan'), 'lead');
});

function harness() {
  const page$ = installDom();
  const kept = new Map([[WORKFLOW_KEY, JSON.stringify({ stages: { angela: 1 } })]]);
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)) };
  const posts = [];
  const control = { v: 1, enabled: true, workspace: '/work/core', scenarios: ['happy'], run: null, lastExit: null, pendingHuman: null, instances: {}, recoveryRequired: false };
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') { posts.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 202, json: async () => ({ pid: 9, runId: 'run-new' }) }; }
    if (url === '/api/models') return { ok: true, status: 200, json: async () => ({ providers: [] }) };
    return { ok: true, status: 200, json: async () => control };
  };
  const models = createModelPickerStore({ openAccounts() {}, canOpenAccounts: () => false });
  const stub = { setHumanWhere() {}, setRunMode() {} };
  const panel = createControlPanel({ dashboard: stub, pipeline: stub, lanes: stub, models, getState: () => createState(), url: (s) => `/api/projects/core/chats/a/${s}` });
  const $ = runProbe({ form: panel.runForm, picker: models, submit: panel.submitRun }, panelsProbe(panel.panels, topbarProbe(panel.topbar, page$)));
  const tick = () => new Promise((r) => setTimeout(r, 10));
  return { $, panel, posts, tick };
}

test('drawer: Orchestrator leads the run and Skip planning exclude each other; the run and a follow-up send lead', async (t) => {
  const h = harness();
  t.after(() => h.panel.setMode('demo'));
  h.panel.setMode('live');
  await h.tick();
  h.panel.openRun();
  await h.tick();
  h.$('f-request').value = 'Build it';
  assert.equal(h.$('f-lead').checked, false);
  h.$('f-noplan').checked = true;
  h.$('f-lead').checked = true;
  assert.equal(h.$('f-noplan').checked, false, 'ticking the lead clears Skip planning');
  assert.match(h.$('run-options-summary').textContent, /orchestrator leads/);
  h.$('f-noplan').checked = true;
  assert.equal(h.$('f-lead').checked, false, 'ticking Skip planning clears the lead');
  h.$('f-lead').checked = true;
  await h.$('run-form').fire('submit');
  await h.tick();
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].body.lead, true);
  assert.equal(h.posts[0].body.noPlan, undefined);
  // a follow-up starts with the drawer's choices, as it does with Skip planning
  assert.equal(h.panel.runForm.executionForm().lead, true);
});
