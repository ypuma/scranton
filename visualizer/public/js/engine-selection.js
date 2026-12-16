// Keep the reason beside the existing local rule so previews and dispatch agree.
const teamRequests = [
  [/\b(?:split|break|divide|organize|plan)\b[^.!?\n]{0,80}\bmilestones?\b/i, 'The request mentions planning milestones.'],
  [/\b(?:parallel|independent|multiple|separate)\s+(?:milestones|worktrees|agents|teams)\b/i, 'The request mentions separate units of work or agents.'],
  [/\b(?:milestones?|agents?)\b[^.!?\n]{0,48}\bin parallel\b/i, 'The request mentions parallel work.'],
  [/\bsecurity audit(?:or)?\b/i, 'The request mentions a security audit.'],
  [/\b(?:custom (?:reviewers?|gates?)|review gates?)\b/i, 'The request mentions reviewers or review gates.'],
  [/\blive (?:agent|instance) chat\b/i, 'The request mentions live agent chat.'],
  [/\blead mode\b/i, 'The request mentions lead mode.'],
  [/\b(?:long[- ]running|multi[- ]milestone) autonomous (?:run|project)\b/i, 'The request mentions long-running autonomous work.'],
  [/\b(?:use|coordinate|delegate to) (?:a |an )?multi[- ]agent team\b/i, 'The request mentions a multi-agent team.'],
  [/\b(?:coordinate|delegate to)\s+(?:(?:the|multiple|several)\s+)?(?:agents|teams)\b/i, 'The request mentions coordinating agents or teams.'],
  [/\b(?:use|run with)\s+(?:the\s+)?(?:team (?:engine|orchestrator)|orchestrator)\b/i, 'The request names the Team orchestrator.'],
];

export function engineDecision(prompt, pipelineAvailable) {
  const match = teamRequests.find(([pattern]) => pattern.test(prompt));
  if (match) return { engine: 'team', reason: match[1] };
  return pipelineAvailable
    ? { engine: 'pipeline', reason: 'This is the default for edits and questions.' }
    : { engine: 'team', reason: 'Pipeline is unavailable.' };
}

export function selectEngine(prompt, pipelineAvailable) {
  return engineDecision(prompt, pipelineAvailable).engine;
}

// Typing never launches a probe. Dispatch still checks availability before work starts.
export function engineHint(prompt, pipelineAvailable) {
  const { engine, reason } = engineDecision(prompt, pipelineAvailable ?? true);
  const title = engine === 'team' ? 'Team' : pipelineAvailable == null ? 'Pipeline if available' : 'Pipeline';
  return title + ' · ' + reason;
}

export async function routeDecision(prompt, available) {
  const decision = engineDecision(prompt, true);
  if (decision.engine === 'team' || await available()) return decision;
  return engineDecision(prompt, false);
}

export async function routePrompt(prompt, available) {
  return (await routeDecision(prompt, available)).engine;
}
