import { request } from './request.js';
import { stripBidi } from './format.js';
import { ALIVE_STATUSES } from './scope.js';

const initial = { project: null, projectBusy: false, name: '', goal: null, preview: null, error: '', stale: '', busy: '', visibleFiles: {} };
const activity = project => JSON.stringify(project.chats?.map(c => [c.id, c.status, c.runs, c.updatedAt]));
const projectBusy = project => Boolean(project.chats?.some(c => ALIVE_STATUSES.has(c.status)));

async function read(url, { signal }) {
  const { ok, data } = await request(url, { signal, timeoutMs: url.endsWith('/undo-preview') ? 120000 : 30000 });
  if (!ok || !data) throw Error(data?.error || 'Could not read the project goal.');
  return data;
}

export function goalChecks(goal) {
  const open = [], passed = [];
  for (const m of goal.milestones) {
    for (const [agent, checks] of Object.entries(m.openChecks)) {
      for (const check of checks) open.push({ ...check, source: m.id + ' · ' + agent });
    }
  }
  const checks = goal.finalQA?.checks ?? [];
  for (const check of checks) {
    const current = check.status === 'passed' && !goal.finalQA.revalidate;
    (current ? passed : open).push({ ...check, source: 'Final QA',
      status: !current && check.status === 'passed' ? 'revalidate' : check.status });
  }
  for (const { id, name } of goal.expectedTests ?? []) {
    if (!checks.some(c => c.id === id)) open.push({ id, testName: name, source: 'Final QA', status: 'pending', evidence: 'Required test awaiting a result.' });
  }
  return { open, passed };
}

const sameAttempt = (a, b) => a && b && a.projectId === b.projectId && a.chatId === b.chatId && a.runId === b.runId;

export function createGoalStore(get = read) {
  let state = initial, active, chats, chatId, signature;
  const listeners = new Set();
  function set(patch) {
    if (!Object.keys(patch).some(key => state[key] !== patch[key])) return;
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  }

  const cleared = { preview: null, visibleFiles: initial.visibleFiles };
  function cancel() {
    active?.abort();
    active = null;
  }
  function close() {
    cancel();
    signature = null;
    set(initial);
  }
  async function load({ preview = false, poll = false } = {}) {
    if (!state.project || (poll && active)) return;
    if (preview && (!state.goal?.history.length || state.projectBusy || state.stale || ['running', 'owned'].includes(state.goal.status))) return;
    cancel();
    const controller = active = new AbortController();
    if (!poll) set({ busy: preview ? 'Checking backups…' : 'Reading goal…', error: '', ...cleared });
    try {
      const url = '/api/projects/' + encodeURIComponent(state.project) + '/goal';
      const result = await get(url + (preview ? '/undo-preview' : ''), { signal: controller.signal });
      if (active !== controller) return;
      if (preview) {
        if (!sameAttempt(state.goal, result.preview)) throw Error('Goal changed. Refresh and preview again.');
        set({ preview: result.preview, error: '' });
      } else {
        const { goal } = result;
        if (goal && (goal.projectId !== state.project || chatId && goal.chatId !== chatId))
          throw Error('The saved goal changed. Refresh its status.');
        const keep = sameAttempt(goal, state.goal) && goal.status === state.goal.status;
        const error = !goal ? 'No saved goal in this project.' : keep && poll ? state.error : '';
        const next = JSON.stringify(goal);
        set({ goal: next === signature ? state.goal : goal, ...(keep ? {} : cleared), error, stale: '' });
        signature = next;
      }
    } catch (error) {
      if (active !== controller) return;
      const message = stripBidi(error?.message || 'Could not read the project goal.');
      set({ ...cleared, ...(preview || !state.goal ? { error: message } : { stale: message, error: '' }) });
    } finally {
      if (active === controller) {
        active = null;
        if (state.busy) set({ busy: '' });
      }
    }
  }

  return {
    snapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    open(project) {
      if (!project) return;
      chats = activity(project);
      chatId = project.goalChatId;
      signature = null;
      set({ ...initial, project: project.id, name: project.name, projectBusy: projectBusy(project) });
      return load();
    },
    close,
    refresh: () => load(),
    preview: () => load({ preview: true }),
    moreFiles(runId) {
      const row = state.preview?.attempts.find(a => a.runId === runId);
      const n = state.visibleFiles[runId] ?? 50;
      if (row && row.files.length > n) set({ visibleFiles: { ...state.visibleFiles, [runId]: n + 50 } });
    },
    // Reuse the sidebar poll. File comparisons only run on an explicit request.
    projects(doc) {
      if (!state.project || !Array.isArray(doc?.projects)) return;
      const project = doc.projects.find(p => p.id === state.project);
      if (!project?.goalChatId) return close();
      const next = activity(project);
      const changed = chats !== next;
      const replaced = chatId !== project.goalChatId;
      if (changed || replaced) {
        chats = next;
        chatId = project.goalChatId;
        cancel();
        if (replaced) signature = null;
        set({ ...(replaced ? initial : cleared), project: project.id, name: project.name,
          projectBusy: projectBusy(project), error: '', busy: '' });
      } else if (state.name !== project.name) set({ name: project.name });
      if (changed || replaced || !state.goal || state.stale || !['complete', 'abandoned'].includes(state.goal.status))
        return load({ poll: true });
    },
  };
}
