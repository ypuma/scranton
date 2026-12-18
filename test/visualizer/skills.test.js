// The Skills drawer's logic (visualizer/public/js/skills-store.js) through skills-probe.js, with a fake fetch: the
// three states, the documented requests, confirmations, server errors, reply ordering and what opens it at all.
// skills-island.test.js renders the island.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createSkillsStore, evidenceText, gapText, lastLearnText, skillsUrl } from '../../visualizer/public/js/skills-store.js';
import { skillsProbe } from './fixtures/skills-probe.js';

const PROJECTS = { mode: 'registry', projects: [{ id: 'core', name: 'Core', chats: [{ id: 'p1', engine: 'pipeline', status: 'running' }] }] };
const URL_ = '/api/projects/core/skills';
const status = (over = {}) => ({ schema: 1, revision: 3, mode: 'auto', counts: { proposed: 1, trial: 1, active: 0, retired: 1 }, experience: 12, skills: [], gaps: [], ...over });
const doc = (over = {}, st = {}) => ({ library: '/x', enabled: true, recording: false, learning: false, lastLearn: null, status: status(st), ...over });
const RECORDING = doc({ enabled: false, recording: true }, { revision: 0, experience: 4, counts: {} });
const SKILLS = [
  { id: 'cite-seen', title: 'Cite only seen files', body: 'Name files you read.', status: 'trial', situation: 'plan.start', signal: 'violation:unseen_target', locked: false,
    evidence: { treatment: { n: 14, clean: 8, ok: 9 }, control: { n: 16, clean: 4, ok: 9 }, p_better: 0.959273, calls_t: 6.5, calls_c: 7.254 } },
  { id: 'new-one', title: 'Ask early', body: 'Ask for files first.', status: 'proposed', situation: 'implement.start', measured_in: 'implement.context', signal: 'context:missing', evidence: {} },
  { id: 'old-one', title: 'Old', body: 'x', status: 'retired', reason: 'harm', situation: 'plan.start', signal: 'violation:unseen_target', evidence: {} },
];

function fakeFetch(t, answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const call = { method: init.method ?? 'GET', url, revision: new Headers(init.headers).get('if-match'), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = await answer(call, calls.length);
    return r instanceof Response ? r : Response.json(r);
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const NO_TIMERS = { setTimeout: () => 0, clearTimeout() {} };

function setup(t, answer, { projects = PROJECTS, timers = NO_TIMERS } = {}) {
  const calls = fakeFetch(t, answer);
  const asked = [];
  const store = createSkillsStore({ confirm: (q) => asked.push(q), getProjects: () => projects, timers });
  return { calls, asked, store, p: skillsProbe(store) };
}

test('the three states, in the words of the guide', async (t) => {
  let answer = RECORDING;
  const f = setup(t, () => answer);
  assert.equal(f.store.open('core'), true);
  await settle();
  assert.equal(f.p.$('skills-state-line').textContent, 'Recording run outcomes; learning is off');
  assert.equal(f.p.$('skills-state-meta').textContent, '4 recorded runs', 'no revision while only recording');
  assert.equal(f.p.$('skills-on').textContent, 'Turn learning on');
  assert.equal(f.p.$('skills-off').textContent, 'Stop recording');
  assert.equal(f.p.$('skills-gap-list').textContent, 'none');
  answer = doc({}, { mode: 'off' });
  f.store.load(); await settle();
  assert.equal(f.p.$('skills-state-line').textContent, 'Off — nothing is recorded or shown');
  assert.equal(f.p.$('skills-off').hidden, true, 'nothing to turn off');
  answer = doc({ learning: true, lastLearn: { at: '2026-11-29T10:00:00.000Z', ok: true, result: { admitted: [{ action: 'admit', skill: 'cite-seen' }], promoted: [], retired: [] } } }, { mode: 'propose', gaps: [{ kind: 'improve', situation: 'plan.start', signal: 'violation:unseen_target', hits: 5, runs: 9 }] });
  f.store.load(); await settle();
  assert.equal(f.p.$('skills-state-line').textContent, 'Learning on — mode propose');
  assert.equal(f.p.$('skills-state-meta').textContent, 'revision 3 · 12 recorded runs · learning cycle running');
  assert.match(f.p.$('skills-last-learn').textContent, /^Last learning cycle \(.+\): admitted cite-seen$/);
  assert.equal(f.p.$('skills-gap-list').textContent, 'improve plan.start / violation:unseen_target: 5 of 9 runs');
  assert.equal(f.p.$('skills-on').textContent, 'Change mode');
  answer = doc({ lastLearn: { at: '2026-11-29T10:00:00.000Z', ok: false, error: 'Skill learner exited 1' } });
  f.store.load(); await settle();
  assert.match(f.p.$('skills-last-learn').textContent, /failed: Skill learner exited 1$/);
  assert.ok(f.calls.every((c) => c.method === 'GET' && c.url === URL_));
});

test('the CLI wording of evidence, gaps and a learning cycle', () => {
  assert.equal(evidenceText(SKILLS[0].evidence), 'clean 8/14 vs 4/16, P=0.959; model calls per run 6.5 vs 7.25');
  assert.equal(evidenceText({ treatment: { n: 3, clean: 2 }, control: { n: 0, clean: 0 }, p_better: 0.5, calls_t: 4, calls_c: null }), 'clean 2/3 vs 0/0, no comparison yet');
  assert.equal(evidenceText({}), 'no evidence yet');
  assert.equal(gapText({ kind: 'consolidate', situation: 'plan.start', hits: 2, runs: 4, skills: ['a', 'b'] }), 'consolidate plan.start: 2 of 4 runs (skills a, b)');
  assert.equal(lastLearnText({ ok: true, result: { skipped: 'no gap' } }), 'Last learning cycle: no new proposal: no gap');
  assert.equal(skillsUrl('a b', true), '/api/projects/a%20b/skills/journal?limit=20');
});

test('without a Registry project nothing is opened or asked', async (t) => {
  for (const projects of [null, { mode: 'single', projects: [{ id: 'core', name: 'Core', chats: [] }] }, { mode: 'registry', projects: [] }]) {
    const f = setup(t, () => RECORDING, { projects });
    assert.equal(f.store.open('core'), false);
    f.store.projects(PROJECTS);
    f.store.turnOn(); f.store.approve('x'); f.store.load();
    await settle();
    assert.equal(f.store.snapshot().open, false);
    assert.equal(f.store.snapshot().content, null);
    assert.deepEqual(f.calls, []);
  }
});

test('every action posts the documented body and reads the state again; off, disable and rollback ask first', async (t) => {
  let journal = [{ ts: '2026-11-29T10:00:00+00:00', revision: 1, action: 'configure', by: 'human', mode: 'auto' }, { ts: '2026-11-29T11:00:00+00:00', revision: 2, action: 'admit', by: 'learner', skill: 'cite-seen' }];
  const f = setup(t, (c) => (c.url.includes('/journal') ? { schema: 1, journal } : c.method === 'POST' ? { schema: 1, revision: 4, mode: 'auto' } : doc({}, { skills: SKILLS })));
  f.store.open('core'); await settle();
  const posts = () => f.calls.filter((c) => c.method === 'POST').map((c) => c.body);
  const after = async (fn) => { const n = f.calls.length; await fn(); await settle(); return f.calls.slice(n).map((c) => `${c.method} ${c.url}`); };

  assert.deepEqual(await after(() => f.p.skill('new-one').press('approve')), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(await after(() => f.p.skill('new-one').press('reject')), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(await after(() => f.p.skill('cite-seen').press('lock')), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(posts(), [{ action: 'approve', id: 'new-one' }, { action: 'reject', id: 'new-one' }, { action: 'lock', id: 'cite-seen' }]);
  assert.equal(f.p.skill('old-one').actions.length, 0, 'a retired skill has no actions');
  assert.equal(f.p.$('skills-retired-label').textContent, '1 retired skill');

  f.store.setMode('observe');
  assert.equal(f.p.$('skills-on').disabled, false, 'another mode than the saved one can be set');
  assert.deepEqual(await after(() => f.p.$('skills-on').fire()), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(posts().at(-1), { action: 'on', mode: 'observe' });

  // confirmations: nothing is sent until the dialog's action runs
  for (const press of [() => f.p.$('skills-off').fire(), () => f.p.skill('cite-seen').press('disable')]) {
    const n = f.calls.length;
    press(); await settle();
    assert.equal(f.calls.length, n, 'asked, not sent');
  }
  assert.match(f.asked[1].detail, /retires it for good; the same text is not admitted again/);
  assert.deepEqual(await after(() => f.asked[0].action()), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(posts().at(-1), { action: 'off' });
  assert.deepEqual(await after(() => f.asked[1].action()), [`POST ${URL_}`, `GET ${URL_}`]);
  assert.deepEqual(posts().at(-1), { action: 'disable', id: 'cite-seen' });

  // history is read only once it is opened, and Roll back names the chosen revision
  assert.ok(!f.calls.some((c) => c.url.includes('/journal')));
  assert.equal(f.p.$('skills-rollback').disabled, true);
  assert.deepEqual(await after(() => f.store.toggleHistory(true)), [`GET ${URL_}/journal?limit=20`]);
  assert.match(f.p.$('skills-journal').textContent, /^r2 .* admit by learner skill=cite-seen\nr1 .* configure by human mode=auto$/);
  assert.equal(f.store.snapshot().content.history.to, '2', 'the latest earlier revision is chosen');
  f.store.setRollbackTo('1');
  const n = f.calls.length;
  f.p.$('skills-rollback').fire(); await settle();
  assert.equal(f.calls.length, n);
  assert.match(f.asked[2].detail, /itself a new revision, so it can be rolled back too/);
  journal = [...journal, { ts: '2026-11-29T12:00:00+00:00', revision: 4, action: 'rollback', by: 'human', to: 1 }];
  assert.deepEqual(await after(() => f.asked[2].action()), [`POST ${URL_}`, `GET ${URL_}`, `GET ${URL_}/journal?limit=20`]);
  assert.deepEqual(posts().at(-1), { action: 'rollback', to: 1 });
});

test('a refused action and an unavailable engine read as plain words, and the state is read again', async (t) => {
  let mode = 'engine-down';
  const f = setup(t, (c) => {
    if (mode === 'engine-down') return new Response(JSON.stringify({ error: 'Pipeline engine is not available: not installed' }), { status: 503 });
    if (c.method === 'POST') return new Response(JSON.stringify({ error: 'Unknown skill' }), { status: 400 });
    return doc({}, { skills: SKILLS.slice(1) });
  });
  f.store.open('core'); await settle();
  assert.equal(f.p.$('skills-error').textContent, 'Skills could not be read: Pipeline engine is not available: not installed');
  assert.equal(f.store.snapshot().retry, true);
  assert.equal(f.store.snapshot().content, null);
  mode = 'ok';
  f.store.retry(); await settle();
  assert.equal(f.p.$('skills-error').textContent, '');
  const n = f.calls.length;
  await f.p.skill('new-one').press('approve'); await settle();
  assert.deepEqual(f.calls.slice(n).map((c) => c.method), ['POST', 'GET'], 'read again after a refusal');
  assert.equal(f.p.$('skills-error').textContent, 'Approve failed: Unknown skill (HTTP 400)');
  assert.equal(f.p.skill('new-one').status, 'proposed', 'shows what the server reports');
  const gone = setup(t, () => { throw new TypeError('fetch failed'); });
  gone.store.open('core'); await settle();
  assert.equal(gone.p.$('skills-error').textContent, 'Skills could not be read: The server did not answer. Is it still running?');
});

test('a slow earlier reply never overwrites a newer one', async (t) => {
  const gates = [];
  const f = setup(t, () => new Promise((resolve) => gates.push(resolve)));
  f.store.open('core');
  f.store.load();
  await settle();
  assert.equal(gates.length, 2);
  gates[1](doc({}, { mode: 'propose' })); await settle();
  gates[0](RECORDING); await settle();
  assert.equal(f.p.$('skills-state-line').textContent, 'Learning on — mode propose');
  // a reply for a closed drawer is dropped too
  f.store.load(); await settle();
  f.store.close();
  gates[2](RECORDING); await settle();
  assert.equal(f.store.snapshot().open, false);
  assert.equal(f.store.snapshot().content, null);
});

test('a Pipeline run of the project that ended is read again; a learning cycle is polled only while open', async (t) => {
  const timers = { pending: [], setTimeout(fn) { this.pending.push(fn); return this.pending.length; }, clearTimeout(id) { this.pending[id - 1] = null; } };
  let learning = true;
  const f = setup(t, () => doc({ learning }), { timers });
  f.store.open('core'); await settle();
  assert.equal(f.calls.length, 1);
  f.store.projects(PROJECTS); await settle();
  assert.equal(f.calls.length, 1, 'still running: no read');
  f.store.projects({ ...PROJECTS, projects: [{ ...PROJECTS.projects[0], chats: [{ id: 'p1', engine: 'pipeline', status: 'done' }] }] }); await settle();
  assert.equal(f.calls.length, 2, 'the ended run is read');
  const live = timers.pending.filter(Boolean);
  assert.ok(live.length >= 1, 'a poll waits while learning runs');
  learning = false;
  const fire = live.at(-1);
  timers.pending[timers.pending.indexOf(fire)] = null;
  fire(); await settle();
  assert.equal(f.calls.length, 3);
  assert.equal(timers.pending.filter(Boolean).length, 0, 'no poll once learning ended');
  learning = true;
  f.store.load(); await settle();
  f.store.close();
  assert.equal(timers.pending.filter(Boolean).length, 0, 'closing stops the poll');
});

test('the project row of the sidebar opens the Skills drawer and leaves the chat on screen alone', async (t) => {
  const { createNav } = await import('../../visualizer/public/js/nav.js');
  const { installDom } = await import('./fixtures/fake-dom.js');
  const { fakeStorage } = await import('./fixtures/run-drawer.js');
  installDom();
  Object.assign(globalThis.document, { querySelector: () => null, addEventListener() {} });
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.localStorage = fakeStorage();
  fakeFetch(t, () => PROJECTS);
  const opened = [], moved = [];
  const nav = createNav({ getScope: () => ({ project: 'core', chat: 'p1' }), navigate: (s) => moved.push(s), openRun() {}, announce() {}, openSkills: (id) => opened.push(id) });
  await nav.refresh();
  assert.equal(nav.view.snapshot().skills, true);
  await nav.view.act.row('skills', 'project', { project: 'core', chat: null });
  assert.deepEqual(opened, ['core']);
  assert.deepEqual(moved, [], 'no navigation');
});

test('a project update follows the saved mode unless the operator has an unapplied draft', async t => {
  let answer = doc();
  const { store } = setup(t, () => answer);
  store.open('core'); await settle();
  answer = doc({}, { mode: 'observe', revision: 4 });
  await store.load();
  assert.equal(store.snapshot().content.switch.mode, 'observe');
  store.setMode('propose');
  answer = doc({}, { mode: 'auto', revision: 5 });
  await store.load();
  const sw = store.snapshot().content.switch;
  assert.equal(sw.mode, 'propose');
  assert.equal(sw.current, 'auto');
  assert.ok(sw.dirty);
  store.setMode('auto');
  assert.ok(!store.snapshot().content.switch.dirty);
});

for (const edit of ['body', 'locked', 'status', 'revision']) test('confirming disable requires the same reviewed ' + edit, async t => {
  let answer = doc({}, { skills: SKILLS });
  const { store, asked, calls } = setup(t, () => answer);
  store.open('core'); await settle();
  store.disable('cite-seen');
  const patch = { locked: true, body: 'New text', status: 'active' };
  const skill = edit === 'revision' ? SKILLS[0] : { ...SKILLS[0], [edit]: patch[edit] };
  answer = doc({}, { skills: [skill], revision: edit === 'revision' ? 4 : 3 });
  await store.load();
  assert.match((await asked[0].action()).error, /changed/i);
  assert.ok(!calls.some(c => c.method === 'POST'));
});

test('each write names its revision, and a 412 refresh never retries a mutation automatically', async t => {
  let revision = 0;
  const { store, calls } = setup(t, c => {
    if (c.method === 'POST') {
      revision = 1;
      return Response.json({ error: 'Library changed' }, { status: 412 });
    }
    return revision ? doc({}, { revision, mode: 'observe' }) : RECORDING;
  });
  store.open('core'); await settle();
  const result = await store.turnOn();
  assert.match(result.error, /changed/i);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET']);
  assert.equal(calls[1].revision, '"skills-0"');
  assert.equal(store.snapshot().content.switch.current, 'observe');
});

test('the first refresh after a mutation holds controls locked and failure requires a fresh read', async t => {
  let release, posted = false, fixed = false;
  const { store, asked, calls } = setup(t, c => {
    if (c.method === 'POST') { posted = true; return { revision: 4 }; }
    if (posted && !fixed) return new Promise(resolve => { release = resolve; });
    return doc({}, { skills: SKILLS });
  });
  store.open('core'); await settle();
  store.disable('cite-seen');
  const pending = store.approve('new-one');
  await settle();
  assert.ok(store.snapshot().content.switch.disabled);
  assert.match((await asked[0].action()).error, /wait|progress|refresh/i);
  release(Response.json({ error: 'Refresh failed' }, { status: 500 }));
  await pending;
  assert.ok(store.snapshot().stale);
  assert.match(store.snapshot().error, /Refresh failed/);
  assert.ok(store.snapshot().content.skills.every(k => k.actions.every(a => a.disabled)));
  assert.match((await store.approve('new-one')).error, /refresh/i);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  fixed = true;
  store.retry(); await settle();
  assert.ok(!store.snapshot().stale && !store.snapshot().content.switch.disabled);
});

test('a removed project cannot retain a busy indicator, a previous error, or a working confirmation', async t => {
  let pending = false, finish;
  const { store, asked } = setup(t, c => pending ? new Promise(resolve => { finish = resolve; })
    : c.method === 'POST' ? Response.json({ error: 'Old rejection' }, { status: 400 }) : doc({}, { skills: SKILLS }));
  store.open('core'); await settle();
  await store.lock('cite-seen');
  store.disable('cite-seen');
  pending = true;
  const read = store.load();
  store.projects({ mode: 'registry', projects: [] });
  finish(doc());
  await read;
  assert.equal(store.snapshot().loading, false);
  assert.match(store.snapshot().error, /project/i);
  assert.doesNotMatch(store.snapshot().error, /Old rejection/);
  assert.match((await asked[0].action()).error, /project|closed/i);
});

test('an invalid revision never offers unguarded approval controls', async t => {
  const { store } = setup(t, () => doc({}, { revision: 'three', skills: SKILLS }));
  store.open('core'); await settle();
  assert.ok(store.snapshot().retry && !store.snapshot().content);
});

test('rollback cannot use a stale journal while a revision is loading or after the read failed', async t => {
  let release, stuck = false;
  const { store, asked } = setup(t, c => !c.url.includes('/journal') ? doc() : stuck
    ? new Promise(resolve => { release = resolve; }) : { journal: [{ revision: 1 }] });
  store.open('core'); await settle();
  store.toggleHistory(true); await settle();
  store.rollback();
  stuck = true;
  await store.load();
  assert.ok(store.snapshot().content.history.rollbackDisabled);
  release(Response.json({ error: 'Missing history' }, { status: 500 }));
  await settle();
  assert.ok(store.snapshot().content.history.rollbackDisabled);
  assert.match((await asked[0].action()).error, /refresh|changed/i);
});

test('invalid journal rows never turn into a rollback of the entire library to revision zero', async t => {
  let journal = [{ revision: null }, {}, { revision: '2' }, { revision: -1 }];
  const { store, asked } = setup(t, c => c.url.includes('/journal') ? { journal } : doc());
  store.open('core'); await settle();
  store.toggleHistory(true); await settle();
  const h = store.snapshot().content.history;
  assert.ok(h.error && h.rollbackDisabled);
  assert.deepEqual(h.choices, []);
  store.rollback();
  assert.equal(asked.length, 0);
  journal = [{ revision: 0 }];
  await store.retryHistory();
  assert.deepEqual(store.snapshot().content.history.choices, [{ value: '0', label: 'revision 0' }]);
});

test('observe needs no learning model, and a later external change clears a superseded success message', async t => {
  let revision = 2;
  const { store } = setup(t, c => c.method === 'POST' ? { revision: ++revision } :
    doc({}, { revision, mode: revision === 4 ? 'off' : revision === 3 ? 'observe' : 'auto' }));
  store.open('core'); await settle();
  store.setMode('observe');
  assert.match(store.snapshot().content.switch.cost, /no model call/i);
  await store.turnOn();
  assert.match(store.snapshot().status, /on/);
  revision++;
  await store.load();
  assert.equal(store.snapshot().status, '');
  assert.equal(store.snapshot().content.switch.current, 'off');
});
