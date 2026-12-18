import path from 'node:path';
import { listRestorePoints } from './restore-points.js';

export function visiblePath(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function quotePathArgument(value, platform = process.platform) {
  value = visiblePath(value);
  if (platform === 'win32') return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function formatCost(cost) {
  const n = Number(cost);
  if (!Number.isFinite(n)) return 'unknown';
  return '$' + n.toFixed(n !== 0 && Math.abs(n) < 1 ? 4 : 2);
}

/** The Notes section of a gate report, one bounded line; null when it has none. */
export function reportNotes(text) {
  const match = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\*\*)Notes\b:?(?:\*\*)?:?[ \t]*([\s\S]*)$/i.exec(String(text ?? ''));
  if (!match) return null;
  const body = match[1].replace(/\n[ \t]*\[[A-Z][A-Z0-9_]*\][\s\S]*$/, '').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!body) return null;
  return body.length > 400 ? `${body.slice(0, 397)}...` : body;
}

export function formatCommandScope(hiveDir, scope) {
  if (scope?.projectId === 'tasks') return `--data ${quotePathArgument(scope.dataDir)} --chat ${scope.chatId}`;
  return scope ? `--data ${quotePathArgument(scope.dataDir)} --project ${scope.projectId} --chat ${scope.chatId}` : `--hive ${quotePathArgument(hiveDir)}`;
}

/** `session`: shown inside the interactive session, whose /undo restores the chat's latest open restore point (this run). */
export function formatRunSummary(orchestrator, result, durationMs, scope, { session = false } = {}) {
  const state = orchestrator.rec.state, trees = orchestrator.worktrees;
  const milestones = state.milestones ?? [];
  const count = (status) => milestones.filter((m) => m.status === status).length;
  const lines = ['', `Outcome: ${result.status}${result.summary ? ` - ${result.summary}` : ''}`,
    `Milestones: ${['passed', 'failed', 'skipped', 'aborted', 'blocked'].filter((s, i) => i === 0 || count(s)).map((s) => `${count(s)} ${s}`).join(', ')}`];
  // QA findings that did not fail a milestone would otherwise stay buried in the Hive.
  const notes = [...(orchestrator.reports ?? new Map())].filter(([id]) => (orchestrator.gates ?? []).some((gate) => id.startsWith(`${gate}-`))).flatMap(([id, text]) => { const note = reportNotes(text); return note ? [`  ${id}: ${note}`] : []; });
  if (notes.length) lines.push('Notes from the gates (did not fail a milestone):', ...notes);
  if (trees?.initial instanceof Map && trees.integrated instanceof Map) {
    const files = [...new Set([...trees.initial.keys(), ...trees.integrated.keys()])].filter((name) => {
      const before = trees.initial.get(name), after = trees.integrated.get(name);
      return !before || !after || before.mode !== after.mode || !before.data.equals(after.data);
    }).sort();
    lines.push(`Workspace changes: ${files.length} file${files.length === 1 ? '' : 's'}`, ...files.slice(0, 20).map((file) => `  ${file}`));
    if (files.length > 20) lines.push(`  ... and ${files.length - 20} more`);
    if (files.length && !orchestrator.standaloneAgent) {
      try {
        const point = listRestorePoints(orchestrator.config.hiveDir).find((p) => p.runId === orchestrator.runId && !p.unreadable);
        if (point?.remaining > 0) {
          const target = formatCommandScope(orchestrator.config.hiveDir, scope);
          lines.push(session && scope ? 'Undo: /undo' : `Undo: scranton undo ${target} --run ${orchestrator.runId}`);
        }
        if (point?.unrestorable > 0) lines.push(`Not restorable: ${point.unrestorable} ${point.unrestorable === 1 ? 'file has' : 'files have'} no backup.`);
      } catch { lines.push('Undo: restore point could not be inspected'); }
    }
  } else lines.push('Workspace changes: not recorded');
  if (orchestrator.standaloneAgent) {
    const instance = orchestrator.instances.get(orchestrator.standaloneAgent);
    if (trees && instance?.worktree) lines.push(`Private worktree: ${instance.worktree}`, 'Workspace was not changed; inspect or copy the private files to use this result.');
    else if (instance) lines.push(`Agent directory: ${instance.worktree}`, 'Shared isolation: the agent worked directly in the workspace.');
  }
  if (state.outsideWrites?.length) {
    lines.push('Outside writes (not covered by undo):', ...state.outsideWrites.map(item => `  ${item.path} (${item.instanceId})`));
  }
  lines.push(`Duration: ${(durationMs / 1000).toFixed(1)} s`);
  if (state.usage?.calls > 0) lines.push(`Usage: ${state.usage.input} input + ${state.usage.output} output tokens; recorded cost: ${formatCost(state.usage.cost)}`);
  else lines.push('Usage / cost: not recorded');
  lines.push(`Log: ${path.join(orchestrator.config.hiveDir, 'events.jsonl')}`);
  return lines.join('\n') + '\n';
}
