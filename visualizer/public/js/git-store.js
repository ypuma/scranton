import { postJson } from './control-panel.js';

const initial = {
  project: null, name: '', status: null, commits: [], next: null, busy: '', error: '', notice: '',
  message: '', question: '', detail: null, answer: '', visibleFiles: 50
};

export function createGitStore(post = postJson) {
  let state = initial, generation = 0;
  const listeners = new Set();
  function set(patch) {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  }

  async function run(label, work) {
    if (!state.project || state.busy) return;
    const token = generation, url = '/api/projects/' + encodeURIComponent(state.project) + '/git';
    const update = (patch) => { if (token === generation) set(patch); };
    const call = async (action, ...args) => {
      if (token !== generation) throw Error('Project changed.');
      const r = await post(url, { action, args });
      if (!r.ok) throw Error(r.data?.error || r.error || 'Git request failed.');
      return r.data;
    };
    set({ busy: label, error: '', notice: '' });
    try { await work(call, update); }
    catch (err) { update({ error: err.message }); }
    finally { update({ busy: '' }); }
  }

  async function reload(call, update) {
    const status = await call('status');
    update({ status, commits: [], next: null });
    if (status.repository) update(await call('log'));
  }

  const refresh = () => run('Reading repository…', reload);
  const close = () => { generation++; set(initial); };
  return {
    snapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    open(project, name = project) { generation++; set({ ...initial, project, name }); return refresh(); },
    close,
    projects(doc) { if (state.project && !doc?.projects.some((p) => p.id === state.project)) close(); },
    refresh() { if (!state.busy) set({ detail: null, answer: '' }); return refresh(); },
    setMessage(message) { set({ message }); },
    setQuestion(question) { set({ question }); },
    moreFiles() { set({ visibleFiles: state.visibleFiles + 50 }); },
    moreCommits() {
      if (state.next === null) return;
      return run('Reading history…', async (call, update) => {
        const page = await call('log', String(state.next));
        update({ commits: [...new Map([...state.commits, ...page.commits].map((c) => [c.id, c])).values()], next: page.next });
      });
    },
    change(action, ...args) {
      return run('Updating repository…', async (call, update) => {
        const result = await call(action, ...args);
        update({ notice: result.text, detail: null, answer: '', ...(action === 'commit' ? { message: '' } : {}) });
        await reload(call, update);
      });
    },
    inspect(id) {
      return run('Reading diff…', async (call, update) => {
        update({ detail: null, answer: '', question: '' });
        const result = id ? await call('show', id) : await call('diff', 'staged');
        update({ detail: result });
      });
    },
    ask() {
      if (!state.detail?.id || !state.question.trim()) return;
      return run('Asking about this commit…', async (call, update) => {
        update({ answer: '' });
        const result = await call('ask', state.detail.id, state.question);
        update({ answer: result.text });
      });
    },
  };
}
