import { CLIENT_HEADERS } from './control.js';
import { stripBidi } from './format.js';
import { ALIVE_STATUSES } from './scope.js';

const initial = { project: null, projectBusy: false, name: '', goal: null, preview: null, error: '', busy: '', visibleFiles: 50 };
const activity = project => JSON.stringify(project.chats?.map(c => [c.id, c.status, c.runs, c.updatedAt]));
const projectBusy = project => Boolean(project.chats?.some(c => ALIVE_STATUSES.has(c.status)));

async function read(url) {
  const response = await fetch(url, { cache: 'no-store', headers: CLIENT_HEADERS });
  const doc = await response.json().catch(() => null);
  if (!response.ok || !doc) throw Error(doc?.error || 'Could not read the project goal.');
  return doc;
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
  for (const { id, name } of goal.expectedTests) {
    if (!checks.some(c => c.id === id)) open.push({ id, testName: name, source: 'Final QA', status: 'pending', evidence: 'Required test awaiting a result.' });
  }
  return { open, passed };
}

const sameAttempt = (a, b) => a && b && a.projectId === b.projectId && a.chatId === b.chatId && a.runId === b.runId;

export function createGoalStore(get = read) {
  let state = initial, generation = 0, pending = false, chats, revision = 0;
  const listeners = new Set();
  function set(patch) {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  }

  const close = () => { generation++; pending = false; set(initial); };
  async function load({ preview = false, poll = false } = {}) {
    if (!state.project || (poll && pending) || (preview && state.projectBusy)) return;
    const token = ++generation, started = revision;
    pending = true;
    if (!poll) set({ busy: preview ? 'Checking backups…' : 'Reading goal…', error: '', preview: null, visibleFiles: 50 });
    try {
      const result = await get('/api/projects/' + encodeURIComponent(state.project) + '/goal' + (preview ? '/undo-preview' : ''));
      if (token !== generation) return;
      if (preview) {
        if (started !== revision) throw Error('Project activity changed. Check the files again when the project is idle.');
        if (!sameAttempt(state.goal, result.preview)) throw Error('Goal changed. Refresh and preview again.');
        set({ preview: result.preview, error: '' });
      } else {
        const { goal } = result;
        if (goal && goal.projectId !== state.project) throw Error('The server returned another project.');
        const keep = sameAttempt(goal, state.goal) && goal.status === state.goal.status;
        const error = !goal ? 'No saved goal in this project.' : keep && poll ? state.error : '';
        set({ goal, preview: keep ? state.preview : null, error });
      }
    } catch (error) {
      if (token === generation) set({ error: stripBidi(error.message), preview: null, ...(!preview && { goal: null }) });
    } finally {
      if (token === generation) {
        pending = false;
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
      set({ ...initial, project: project.id, name: project.name, projectBusy: projectBusy(project) });
      return load();
    },
    close,
    refresh: () => load(),
    preview: () => load({ preview: true }),
    moreFiles: () => set({ visibleFiles: state.visibleFiles + 50 }),
    // Reuse the sidebar poll. File comparisons only run on an explicit request.
    projects(doc) {
      if (!state.project) return;
      const project = doc?.projects?.find(p => p.id === state.project);
      if (!project?.goalChatId) return close();
      const next = activity(project);
      if (chats !== next) {
        chats = next;
        revision++;
        set({ projectBusy: projectBusy(project), preview: null, visibleFiles: 50, error: '' });
      }
      if (state.name !== project.name) set({ name: project.name });
      if (!state.goal) return load({ poll: true });
      if (state.goal.chatId !== project.goalChatId) {
        set({ goal: null, preview: null });
        return load();
      }
      if (!['complete', 'abandoned'].includes(state.goal.status)) return load({ poll: true });
    },
  };
}
