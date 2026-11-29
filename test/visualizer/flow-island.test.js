// The Agents row's own behaviour beyond what its cards say (the card tests read it through fixtures/flow.js): a
// message to a card, the Human node when a run waits and when its process died, and another run clearing the flow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { islandsSkip } from './fixtures/islands.js';
import { flowMount } from './fixtures/flow.js';

function run(extra = []) {
  let seq = 0;
  const e = (type, fields) => ({ v: 1, seq: ++seq, ts: `2026-11-09T12:00:${String(seq).padStart(2, '0')}.000Z`, runId: 'r1', type, ...fields });
  return reduceAll([
    e('run_started', { request: 'Build', workspace: 'C:\\w', maxFailedCycles: 3, execution: { maxParallel: 1 } }),
    e('plan_ready', { milestones: [{ id: 'm1', title: 'One', description: '', acceptanceCriteria: [] }] }),
    e('milestone_started', { milestoneId: 'm1', index: 0, total: 1, title: 'One' }),
    ...extra.map(([type, fields]) => e(type, fields)),
  ]);
}

test('a message flashes the card it reaches without motion; the Human node says who can answer', { skip: islandsSkip }, async () => {
  const { root, pipeline, card } = await flowMount();
  pipeline.render(run());
  document.documentElement.dataset.motion = 'off';
  pipeline.animateMessage('michael', 'dwight', 'task_assignment');
  assert.equal(card('dwight').classList.contains('received'), true, 'reduced motion: the card that got it lights up');
  assert.equal(card('michael').classList.contains('received'), false);
  pipeline.animateMessage('michael', 'nobody', 'note');
  assert.equal(root.querySelector('svg.flow').childNodes.length, 0, 'a card that is not on screen gets nothing');
  delete document.documentElement.dataset.motion;

  const human = root.querySelector('[data-node="human"]');
  assert.deepEqual([human.dataset.state, human.querySelector('.node-note').textContent], ['standby', 'standby']);
  pipeline.render(run([['hitl_request', { milestoneId: 'm1', reason: 'Why?', options: ['retry'] }]]));
  assert.deepEqual([human.dataset.state, human.querySelector('.glyph').textContent, human.querySelector('.node-note').textContent], ['needed', '■', 'input needed']);
  pipeline.setHumanWhere('exited');
  assert.deepEqual([human.dataset.state, human.querySelector('.glyph').textContent, human.querySelector('.node-note').textContent], ['standby', '✕', 'process exited']);

  // another run: whatever still travels is gone
  root.querySelector('svg.flow').el.append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
  pipeline.clear();
  assert.equal(root.querySelector('svg.flow').childNodes.length, 0);
});
