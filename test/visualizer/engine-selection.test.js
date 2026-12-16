import test from 'node:test';
import assert from 'node:assert/strict';
import { engineHint, routeDecision, routePrompt, selectEngine } from '../../visualizer/public/js/engine-selection.js';

test('Team-specific prompts explain the matched feature and skip the runtime probe', async () => {
  for (const [request, reason] of [
    ['Break the work into milestones', /milestones/],
    ['Use independent worktrees', /separate/],
    ['Run the agents in parallel', /parallel/],
    ['Add custom gates', /review gates/],
    ['Ask the security auditor', /security audit/],
    ['Use live instance chat', /live agent chat/],
    ['Start in lead mode', /lead mode/],
    ['A long running autonomous project', /autonomous/],
    ['Coordinate a multi-agent team', /multi-agent/],
    ['Delegate to several teams', /coordinating/],
    ['Run with the Team engine', /orchestrator/],
  ]) {
    const { engine, reason: explanation } = await routeDecision(request, () => assert.fail('Unexpected probe'));
    assert.equal(engine, 'team', request);
    assert.match(explanation, reason);
    assert.match(engineHint(request), reason);
    assert.equal(selectEngine(request, true), engine);
    assert.equal(selectEngine(request, false), engine);
  }
});

test('ordinary drafts are provisional until availability is known and routing rechecks on submit', async () => {
  let available = true, probes = 0;
  const probe = async () => { probes++; return available; };
  const draft = 'Explain the team roster and review the schedule';
  assert.match(engineHint(draft), /Pipeline if available.*default/);
  assert.match(engineHint(draft, true), /^Pipeline.*default/);
  assert.equal(await routePrompt(draft, probe), 'pipeline');
  available = false;
  const unavailable = await routeDecision(draft, probe);
  assert.equal(unavailable.engine, 'team');
  assert.match(unavailable.reason, /Pipeline is unavailable/);
  assert.match(engineHint(draft, false), /Team.*unavailable/);
  assert.equal(probes, 2);
});
