import path from 'node:path';
import { listRestorePoints } from './restore-points.js';

export function quotePathArgument(value, platform = process.platform) {
  value = String(value).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  if (platform === 'win32') return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function formatCost(cost) {
  const n = Number(cost);
  if (!Number.isFinite(n)) return 'unknown';
  return '$' + n.toFixed(n !== 0 && Math.abs(n) < 1 ? 4 : 2);
}

export function formatCommandScope(hiveDir, scope) {
  return scope ? `--data ${quotePathArgument(scope.dataDir)} --project ${scope.projectId} --chat ${scope.chatId}` : `--hive ${quotePathArgument(hiveDir)}`;
}

export function formatRunSummary(orchestrator, result, durationMs, scope) {
  const state = orchestrator.rec.state, trees = orchestrator.worktrees;
  const milestones = state.milestones ?? [];
  const count = (status) => milestones.filter((m) => m.status === status).length;
  const lines = ['', `Outcome: ${result.status}${result.summary ? ` - ${result.summary}` : ''}`,
    `Milestones: ${['passed', 'failed', 'skipped', 'aborted', 'blocked'].filter((s, i) => i === 0 || count(s)).map((s) => `${count(s)} ${s}`).join(', ')}`];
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
          lines.push(`Undo: scranton undo ${target} --run ${orchestrator.runId}`);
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
