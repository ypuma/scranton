// Run from the repository root with Node 24. No network, workspaces or credentials.
// Optional first argument is another checkout or the installed desktop resource root.
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] ?? '.', 'visualizer/public/js');
const load = name => import(pathToFileURL(path.join(root, name + '.js')));
const { teamChatAdapter, createTeamTranscript } = await load('chat-adapter-team');
const { createChatView } = await load('chat-view');
const { toolActivity } = await load('tool-activity');
const cycles = Number(process.argv[3] ?? 25);
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const ms = n => Number(n.toFixed(3));
function metrics(samples) {
  const values = samples.slice().sort((a, b) => a - b);
  return [ms(values[Math.floor(values.length / 2)]), ms(values[Math.ceil(values.length * .95) - 1])];
}

const now = Date.UTC(2026, 8, 24);
function journal(runId, count, repeats) {
  const events = [];
  const add = (type, fields) => {
    const seq = events.length + 1;
    events.push({ v: 1, runId, type, seq, ts: new Date(now + seq * 200).toISOString(), ...fields });
  };
  add('run_started', { request: 'Fix the failing CLI check' });
  const a = { agent: 'dwight', instanceId: 'dwight-m1', milestoneId: 'm1', cycle: 1 };
  add('instance_started', { ...a });
  for (let i = 0; events.length < count; i++) {
    if (i % 6 === 0) {
      add('agent_message', { ...a, text: 'Step ' + i + '. ' + 'Check the CLI, then verify the change. '.repeat(repeats) });
      continue;
    }
    const tool = i % 4 === 1 ? 'bash' : 'read';
    const toolCallId = (i + 1).toString(16).padStart(24, 'a');
    add('agent_tool', { ...a, toolCallId, tool, detail: tool === 'read' ? 'src/file-' + i + '.js' : 'node --test' });
    add('agent_status', { ...a, status: 'thinking', toolResult: { toolCallId, tool, outcome: i % 31 === 0 ? 'failed' : 'ok', durationMs: (i * 3) % 500 } });
  }
  return events;
}

for (const [history, count, repeats] of [[0, 1000, 6], [0, 9000, 6], [0, 5000, 390], [9, 5000, 6]]) {
  const archives = new Map(Array.from({ length: history }, (_, i) => ['past-' + i, journal('past-' + i, count, repeats)]));
  const prior = [...archives.values()].flat();
  const live = journal('current', count, repeats);
  const runs = [...Array.from({ length: history }, (_, i) => ({ runId: 'past-' + i, endedAt: new Date(now + 3e6).toISOString() })), { runId: 'current' }];
  const state = { runId: 'current', status: 'running', instances: {}, roles: [] };
  let entries = [];
  const chat = createChatView({ getEntries: () => entries, currentRunId: () => state.runId });
  const adapt = createTeamTranscript ? createTeamTranscript() : teamChatAdapter;
  const times = { adapt: [], publish: [], tools: [] };
  let first;
  for (let i = -4; i < cycles; i++) {
    const end = live.length - cycles + i + 1;
    const batch = live.slice(0, end);
    const input = createTeamTranscript && process.argv[4] !== 'flat' ? { events: batch, archives, state, runs } : { events: prior.concat(batch), state, runs };
    const a = performance.now();
    entries = adapt(input);
    const b = performance.now();
    chat.render();
    const c = performance.now();
    const data = toolActivity(batch, state);
    const d = performance.now();
    if (i === -4) first = [ms(b - a), ms(c - b), ms(d - c)];
    if (i >= 0) {
      times.adapt.push(b - a);
      times.publish.push(c - b);
      times.tools.push(d - c);
    }
    if (i === cycles - 1) console.log(JSON.stringify({ history, count: batch.length, repeats, entries: entries.length, calls: data.rows.length, first,
      adapt: metrics(times.adapt), publish: metrics(times.publish), tools: metrics(times.tools), hash: hash([entries, data]) }));
  }
}
