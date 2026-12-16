import fs from 'node:fs';
import path from 'node:path';
import { readLive, readThoughts, cleanActivity, THOUGHTS_FILE } from './live-activity.js';
import { boundedRead } from './thread.js';
import { pipelineUsage } from './pipeline-activity.js';
import { listPipelineHistoryRuns, readPipelineHistoryJson } from './pipeline-history.js';
import { formatCost } from './run-summary.js';
import { ROLE_NAMES } from './workflow.js';

export const SESSION_TABS = ['chat', 'thinking', 'activity', 'usage'];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString('en-US') : 'unknown';
const label = value => cleanActivity(value).replace(/\s+/g, ' ').trim().slice(0, 500);
const noRun = ['Waiting for a run in this chat.'];

function teamUsage(state) {
  if (state.usage) return state.usage;
  const agents = Object.entries(state.agents ?? {}).filter(([, a]) => a?.totals);
  if (!agents.length) return null;
  const byAgent = Object.fromEntries(agents.map(([id, a]) => [id, a.totals]));
  const sum = key => agents.every(([, a]) => Number.isFinite(a.totals[key]))
    ? agents.reduce((n, [, a]) => n + a.totals[key], 0) : null;
  return { input: sum('input'), output: sum('output'), cost: sum('cost'), byAgent };
}

function usageLines(u, role) {
  if (!u) return ['Usage is unavailable for this run.'];
  const total = Number.isFinite(u.input) && Number.isFinite(u.output) ? u.input + u.output : null;
  const lines = [`Total tokens    ${count(total)}`, `Input tokens    ${count(u.input)}`, `Output tokens   ${count(u.output)}`,
    `Model calls     ${count(u.calls)}`, `${u.estimated ? 'Estimated' : 'Recorded'} cost   ${Number.isFinite(u.cost) ? formatCost(u.cost) : 'unavailable'}`];
  const agents = Object.entries(u.byAgent ?? {});
  if (agents.length) lines.push('', 'By role');
  for (const [id, a] of agents) lines.push(`  ${role(id)}    ${count(a.input)} in  /  ${count(a.output)} out`);
  return lines;
}

function pipelineLines(tab, chat, dataDir) {
  const [id] = listPipelineHistoryRuns(dataDir, chat.projectId, chat.id, { maxRuns: 1 }).ids;
  if (!id) return noRun;
  const dir = `projects/${chat.projectId}/chats/${chat.id}/pipeline/runs/${id}`;
  const s = readPipelineHistoryJson(dataDir, dir + '/status.json');
  if (!s || s.run_id !== id) return ['Waiting for the Pipeline status snapshot.'];
  const lines = [`Run ${label(id)}  ·  ${label(s.status)}`, ''];
  if (tab === 'thinking') {
    const plan = readPipelineHistoryJson(dataDir, dir + '/artifacts/plan.json');
    lines.push('Pipeline does not record model reasoning.');
    if (!plan) return lines.concat('The published plan will appear here when available.');
    lines.push('', 'Published plan', label(plan.summary));
    for (const step of plan.steps ?? []) lines.push(`  ${label(step.id)}  ${label(step.title)}`);
    return lines;
  }
  if (tab === 'activity') {
    lines.push(`Phase    ${label(s.phase)}`);
    if (s.node) lines.push(`Node     ${label(s.node)}`);
    if (s.progress) lines.push(`Completed steps    ${count(s.progress.steps_done)}`);
    if (s.pending?.gate) lines.push(`Awaiting approval    ${label(s.pending.gate)}`);
    return lines;
  }
  let u;
  try {
    const ledger = boundedRead(path.join(dataDir, dir, 'usage.jsonl'), 1024 * 1024, dataDir)
      .split('\n').filter(Boolean).map(row => JSON.parse(row));
    if (ledger.some(row => typeof row?.role !== 'string' || Object.hasOwn(Object.prototype, row.role))) return lines.concat('Usage data is unreadable.');
    u = pipelineUsage(s, [], ledger);
  } catch (err) {
    // Older runs can have just a status snapshot, whose totals may include reservations.
    if (err.code === 'ENOENT' && s.usage) {
      u = { calls: s.usage.calls, input: s.usage.input_tokens, output: s.usage.output_tokens, cost: s.usage.estimated_cost, estimated: true };
      if (u.calls > 0) lines.push('Status snapshot totals may include reserved calls.', '');
    }
  }
  return lines.concat(usageLines(u, label));
}

// Keep saved blocks between live updates. A new run or a replaced journal invalidates the cache.
export function createSessionInspector(dataDir) {
  let savedKey, savedLines = [];
  function reasoning(chat, state, role) {
    const stat = fs.statSync(path.join(chat.hiveDir, THOUGHTS_FILE), { throwIfNoEntry: false });
    const key = [chat.hiveDir, state.runId, stat?.ino, stat?.mtimeMs, stat?.size].join('\0');
    if (key !== savedKey) {
      const blocks = readThoughts(chat.hiveDir, state.runId)?.thoughts ?? [];
      const recent = [];
      let chars = 0;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind !== 'reasoning') continue;
        if (chars >= 32000) { recent.push(['Earlier reasoning omitted from this view.', '']); break; }
        recent.push([role(b.agent), ...cleanActivity(b.text).split('\n'), ...(b.cut ? ['[truncated]'] : []), '']);
        chars += b.text.length;
      }
      savedLines = recent.reverse().flat();
      savedKey = key;
    }
    const lines = savedLines.slice();
    const live = readLive(chat.hiveDir);
    if (live.runId === state.runId) for (const entry of Object.values(live.instances)) {
      const open = entry.open === undefined ? entry.phase : entry.open;
      if (open === 'thinking' && entry.thinking) {
        lines.push(`${role(entry.agent)}  ·  live`, ...cleanActivity(entry.thinking).split('\n'));
      }
    }
    return lines.length ? lines : ['No reasoning recorded yet. Some providers only return an answer.'];
  }

  return function inspect(tab, chat, engine) {
    if (!chat) return ['Start a chat or use /resume to inspect a previous run.'];
    try {
      if (engine === 'pipeline') return pipelineLines(tab, chat, dataDir);
      const s = JSON.parse(boundedRead(path.join(chat.hiveDir, 'state.json'), 8 * 1024 * 1024, chat.hiveDir));
      if (!s.runId) return noRun;
      const role = id => label(s.roles?.find(r => r.id === id)?.name ?? (Object.hasOwn(ROLE_NAMES, id) ? ROLE_NAMES[id] : id));
      const lines = [`Run ${label(s.runId)}  ·  ${label(s.status)}`, ''];
      if (tab === 'thinking') return lines.concat(reasoning(chat, s, role));
      if (tab === 'usage') return lines.concat(usageLines(teamUsage(s), role));
      if (s.currentMilestoneId) lines.push(`Milestone    ${label(s.currentMilestoneId)}`, '');
      const instances = Object.values(s.instances ?? {});
      if (!instances.length) lines.push('Waiting for agent activity.');
      for (const i of instances) {
        lines.push(`${role(i.agent)} (${label(i.id)})    ${label(i.activity || i.status)}`);
        const tool = i.tool ?? i.lastTool;
        if (tool) lines.push(`  ${i.tool ? 'Tool' : 'Last tool'}    ${label(tool.tool)}  ${label(tool.detail || tool.command || tool.targetFile)}`);
      }
      return lines;
    } catch (err) {
      return err.code === 'ENOENT' ? noRun : ['Run data is currently unavailable.'];
    }
  };
}
