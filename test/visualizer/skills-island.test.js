// The Skills drawer as the island draws it (visualizer/src/skills/) from skills-store.js: the state line, a trial
// skill with its evidence, the empty-arm wording, the gaps, and model text that only ever shows as text.
// skills.test.js drives the store's logic; sidebar-island.test.js the button that opens it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSkillsStore } from '../../visualizer/public/js/skills-store.js';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

const PROJECTS = { mode: 'registry', projects: [{ id: 'core', name: 'Core', chats: [] }] };
const HOSTILE = '<img src=x onerror="window.__pwned=1"> [click](https://evil.test) **bold**';
const DOC = {
  library: '/x', enabled: true, recording: false, learning: false, lastLearn: null,
  status: {
    schema: 1, revision: 5, mode: 'auto', experience: 30, counts: { proposed: 0, trial: 2, active: 0, retired: 1 },
    skills: [
      { id: 'cite-seen', title: HOSTILE, body: `Name files you read.\n${HOSTILE}`, status: 'trial', situation: 'plan.start', signal: 'violation:unseen_target', locked: true,
        evidence: { treatment: { n: 14, clean: 8, ok: 9 }, control: { n: 16, clean: 4, ok: 9 }, p_better: 0.959, calls_t: 6.5, calls_c: 7.25 } },
      { id: 'fresh', title: 'Ask early', body: 'Ask first.', status: 'trial', situation: 'implement.start', measured_in: 'implement.context', signal: 'context:missing',
        evidence: { treatment: { n: 2, clean: 2, ok: 2 }, control: { n: 0, clean: 0, ok: 0 }, p_better: 0.5 } },
      { id: 'gone', title: 'Old', body: 'x', status: 'retired', reason: HOSTILE, situation: 'plan.start', signal: 'violation:unseen_target', evidence: {} },
    ],
    gaps: [{ kind: 'improve', situation: 'repair.check', signal: `fail:${HOSTILE}`, hits: 4, runs: 7 }],
  },
};

test('the state line, a trial skill with its evidence, the empty arm, gaps; model text stays text', { skip: islandsSkip }, async (t) => {
  const { act, mountSkills } = await loadIsland('skills/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => Response.json(DOC);
  const store = createSkillsStore({ confirm() {}, getProjects: () => PROJECTS, timers: { setTimeout: () => 0, clearTimeout() {} } });
  await act(async () => { mountSkills(host('skills'), { store }); });
  assert.equal(Boolean(document.querySelector('#skills dialog')?.open), false, 'nothing is drawn before it opens');
  assert.equal($('skills-state-line').missing, true, 'no content before it opens');
  await act(async () => { store.open('core'); await sleep(40); });
  assert.equal(document.querySelector('#skills dialog').open, true);
  assert.equal($('skills-project').textContent, 'Core');
  assert.equal($('skills-state-line').textContent, 'Learning on — mode auto');
  assert.equal($('skills-state-meta').textContent, 'revision 5 · 30 recorded runs');
  const trial = document.querySelector('#skills-items [data-skill="cite-seen"]');
  assert.ok(trial, 'the trial skill is listed');
  assert.equal(trial.querySelector('[data-part="evidence"]').textContent, 'clean 8/14 vs 4/16, P=0.959; model calls per run 6.5 vs 7.25');
  assert.equal(trial.querySelector('[data-part="where"]').textContent, 'shown in plan.start; measured in plan.start on violation:unseen_target');
  assert.match(trial.textContent, /locked/);
  assert.deepEqual([...trial.querySelectorAll('button')].map((b) => b.textContent.trim()), ['Disable', 'Unlock']);
  const fresh = document.querySelector('#skills-items [data-skill="fresh"]');
  assert.equal(fresh.querySelector('[data-part="evidence"]').textContent, 'clean 2/2 vs 0/0, no comparison yet');
  assert.match(fresh.querySelector('[data-part="where"]').textContent, /measured in implement\.context on context:missing/);
  assert.equal(document.querySelector('#skills-items [data-skill="gone"]'), null, 'retired skills wait behind their count');
  assert.equal($('skills-retired-label').textContent, '1 retired skill');
  assert.match($('skills-gap-list').textContent, /^improve repair\.check \/ fail:<img .*: 4 of 7 runs$/);

  // hostile model text: the characters it is, never an element or a link
  const body = $('skills-body').el;
  assert.equal(body.querySelector('img'), null, 'never parsed into an element');
  assert.equal(body.querySelector('a'), null, 'never a link');
  assert.ok([...body.querySelectorAll('strong, b')].every(node => node.parentElement.matches('.sheet-fold > summary') && !node.textContent.includes('bold')),
    'only static disclosure titles are bold, never markdown');
  assert.equal(trial.querySelector('[data-part="body"]').textContent, `Name files you read.\n${HOSTILE}`);
  assert.ok(trial.textContent.includes(HOSTILE));
  assert.equal(globalThis.window.__pwned, undefined);
});

test('a recording project offers learning with the cost sentence and says there are no gaps', { skip: islandsSkip }, async (t) => {
  const { act, mountSkills } = await loadIsland('skills/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => Response.json({ library: '/x', enabled: false, recording: true, learning: false, lastLearn: null, status: { revision: 0, mode: 'auto', experience: 3, counts: {}, skills: [], gaps: [] } });
  const store = createSkillsStore({ confirm() {}, getProjects: () => PROJECTS, timers: { setTimeout: () => 0, clearTimeout() {} } });
  await act(async () => { mountSkills(host('skills'), { store }); });
  await act(async () => { store.open('core'); await sleep(40); });
  assert.equal($('skills-state-line').textContent, 'Recording run outcomes; learning is off');
  assert.equal($('skills-on').textContent.trim(), 'Turn learning on');
  assert.equal($('skills-off').textContent.trim(), 'Stop recording');
  assert.match($('skills-cost').textContent, /one model call on the planner's account/);
  assert.match($('skills-mode-meaning').textContent, /starts them as trials/);
  assert.equal($('skills-gap-list').textContent, 'none');
  assert.equal($('skills-empty').textContent, 'No skills yet.');
  assert.match($('skills-history-note').textContent, /no history while the project only records/);
});

test('proposals come first, unapplied mode and stale state stay visible and history loads on demand', { skip: islandsSkip }, async t => {
  const { act, mountSkills } = await loadIsland('skills/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let failRead = false, journalCalls = 0;
  const candidate = { ...DOC.status.skills[1], id: 'preview', status: 'proposed' };
  const doc = structuredClone(DOC);
  doc.status.skills.push(candidate);
  doc.status.counts.proposed++;
  globalThis.fetch = async url => {
    if (url.includes('/journal?')) {
      journalCalls++;
      return journalCalls === 1 ? Response.json({}, { status: 503 }) : Response.json({ journal: [{ revision: 3, action: "retire", reason: HOSTILE }] });
    }
    return failRead ? Response.json({}, { status: 503 }) : Response.json(doc);
  };
  const store = createSkillsStore({ confirm() {}, getProjects: () => PROJECTS });
  await act(async () => { mountSkills(host('skills'), { store }); store.open('core'); await sleep(40); });
  const drawer = $('skills-dialog').el;
  const index = [...drawer.querySelectorAll('.sheet-index button')];
  assert.deepEqual(index.map(b => b.textContent), ['Overview', 'Review 1', 'Learning', 'In use', 'Gaps', 'History']);
  for (const button of index) assert.equal(drawer.querySelectorAll('#' + button.getAttribute('aria-controls')).length, 1);
  assert.equal(drawer.querySelector('[data-skill]').dataset.skill, candidate.id);
  assert.equal(drawer.querySelector('[data-act="approve"]').getAttribute('aria-label'), 'Approve Ask early');
  await act(async () => { store.setMode('observe'); await store.load(); });
  assert.match($('skills-draft').textContent, /auto.*observe.*unapplied/i);
  assert.equal(journalCalls, 0);
  await act(async () => { index.at(-1).click(); await sleep(40); });
  assert.ok($('skills-history').el.open);
  assert.equal(journalCalls, 1);
  assert.ok($('skills-rollback').disabled);
  await act(async () => { $('skills-history-retry').el.click(); await sleep(40); });
  assert.equal(journalCalls, 2);
  assert.ok(!$('skills-rollback').disabled);
  assert.ok($('skills-journal').textContent.includes(HOSTILE));
  assert.ok(!drawer.querySelector('img, a'));
  failRead = true;
  await act(async () => { await store.load(); });
  assert.match($('skills-error').textContent, /Out of date/);
  assert.ok(drawer.querySelector('[data-act="approve"]').matches(':disabled, [aria-disabled="true"]'));
  assert.ok($('skills-rollback').disabled);
  failRead = false;
  await act(async () => { $('skills-retry').el.click(); await sleep(40); });
  assert.ok(!drawer.querySelector('[data-act="approve"]').matches(':disabled, [aria-disabled="true"]'));
  assert.ok($('skills-error').missing);
  await act(async () => { store.close(); });
});
