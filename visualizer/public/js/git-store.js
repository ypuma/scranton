import { filePage, gitGroups } from './git-files.js';
import { request } from './request.js';

const initial = {
  project: null, name: '', status: null, commits: [], next: null, busy: '', error: '', notice: '', stale: false,
  message: '', question: '', detail: null, answer: '', visible: {}, filter: '', groups: gitGroups([], '', {}),
  canCommit: false, reviewNeeded: false, writing: false, inspecting: false,
};
const clearDetail = { detail: null, answer: '', question: '' };
const send = (url, body, signal) =>
  request(url, { body, signal, timeoutMs: body.action === 'commit' ? 230000 : 100000 });

export function createGitStore(post = send) {
  let state = initial, generation = 0, controller;
  const listeners = new Set(), drafts = new Map(), writes = new Map(), failed = new Map();
  function set(patch) {
    const next = { ...state, ...patch };
    if (state.status !== next.status || state.filter !== next.filter || state.visible !== next.visible) {
      next.groups = gitGroups(next.status?.files ?? [], next.filter, next.visible);
    }
    const ready = next.status?.repository && !next.busy && !next.stale && !next.groups.conflicts.count;
    const staged = next.groups.staged.count || next.status?.mergeParents?.length;
    // A hook or another client can change what a second press would commit.
    next.reviewNeeded = Boolean(staged && failed.has(next.project) && next.status?.snapshot !== failed.get(next.project));
    next.canCommit = Boolean(ready && staged && !next.reviewNeeded && next.message.trim());
    state = next;
    for (const fn of listeners) fn();
  }

  function cancelRead() {
    generation++;
    controller?.abort();
    controller = null;
  }

  async function run(label, work, { writing = false, inspecting = false } = {}) {
    if (!state.project || state.busy && !state.inspecting) return;
    cancelRead();
    const token = generation, project = state.project, url = '/api/projects/' + encodeURIComponent(project) + '/git';
    const current = () => token === generation;
    const update = patch => { if (current()) set(patch); };
    const read = new AbortController();
    controller = read;
    const call = async (action, ...args) => {
      if (!current()) throw Error('Project changed.');
      const mutate = ['init', 'stage', 'unstage', 'commit'].includes(action);
      const r = await post(url, { action, args }, mutate ? undefined : read.signal);
      if (!r.ok || !r.data) throw Error(r.data?.error || r.error || 'Git did not respond. Refresh the repository.');
      return r.data;
    };
    set({ busy: label, error: '', notice: '', writing, inspecting });
    try { await work(call, update, current); }
    catch (err) { update({ error: err.message }); }
    finally { update({ busy: '', writing: false, inspecting: false }); }
  }

  async function reload(call, update) {
    update({ ...clearDetail, stale: true });
    const status = await call('status');
    if (typeof status.repository !== 'boolean' || status.repository && !Array.isArray(status.files)) {
      throw Error('Git returned an incomplete file list. Refresh the repository.');
    }
    update({ status, stale: false, commits: [], next: null });
    if (status.repository && status.head !== null) {
      const page = status.head ? await call('log', '0', status.head) : await call('log');
      update({ commits: page.commits, next: page.next });
    }
  }

  const refresh = () => run('Reading repository…', reload);
  const close = () => { cancelRead(); set(initial); };

  function show(side, file, id) {
    return run('Reading changes…', async (call, update, current) => {
      update(clearDetail);
      const args = file === undefined ? [side] : [side, file];
      const result = id ? await call('show', id) : await call('diff', ...args);
      if (!current()) return;
      if (side === 'staged') {
        const changed = () => result.snapshot ? result.snapshot !== state.status?.snapshot : result.conflicts && !state.groups.conflicts.count;
        if (changed()) {
          await reload(call, update);
          if (!current()) return;
          if (changed()) {
            throw Error('The staged files changed. Review them again.');
          }
          update({ notice: 'Staged files changed. Showing the current version.' });
        }
        if (file === undefined && result.snapshot && result.snapshot === state.status?.snapshot) failed.delete(state.project);
      }
      update({ detail: { ...result, side, file } });
    }, { inspecting: true });
  }

  return {
    snapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    open(project, name = project) {
      cancelRead();
      set({ ...initial, project, name, message: drafts.get(project) ?? '' });
      const pending = writes.get(project);
      if (!pending) return refresh();
      return run('Finishing change…', async (call, update) => {
        const outcome = await pending;
        update({ ...outcome, message: drafts.get(project) ?? '' });
        await reload(call, update);
      }, { writing: true });
    },
    close,
    projects(doc) {
      if (!Array.isArray(doc?.projects)) return;
      const valid = new Set(doc.projects.map(p => p.id));
      for (const map of [drafts, failed]) for (const id of map.keys()) if (!valid.has(id)) map.delete(id);
      if (state.project && !valid.has(state.project)) close();
    },
    refresh,
    setMessage(message) {
      if (state.project) {
        if (message) drafts.set(state.project, message);
        else drafts.delete(state.project);
        set({ message });
      }
    },
    setQuestion(question) { set({ question }); },
    filter(filter) { set({ filter, visible: {} }); },
    moreFiles(group) {
      set({ visible: { ...state.visible, [group]: (state.visible[group] ?? filePage) + filePage } });
    },
    moreCommits() {
      if (state.next === null) return;
      return run('Reading history…', async (call, update) => {
        const args = state.status.head ? [String(state.next), state.status.head] : [String(state.next)];
        const page = await call('log', ...args);
        update({ commits: [...new Map([...state.commits, ...page.commits].map(c => [c.id, c])).values()], next: page.next });
      });
    },
    change(action, ...args) {
      const { project, status, message, canCommit, stale } = state;
      if (!project || !status || stale || writes.has(project)) return;
      if (action === 'commit') {
        if (!canCommit || args[0] !== message) return;
        args = status.snapshot ? [message, status.snapshot] : [message];
      }
      return run('Updating repository…', async (call, update, current) => {
        update(clearDetail);
        // Closing the drawer does not cancel Git. The same project waits
        // for its in-flight write before reading status on reopen.
        const pending = call(action, ...args).then(result => {
          if (action === 'commit') {
            failed.delete(project);
            if (drafts.get(project) === message) drafts.delete(project);
          }
          return { notice: result.text };
        }, error => {
          if (action === 'commit' && status.snapshot) failed.set(project, status.snapshot);
          return { error: error.message };
        });
        writes.set(project, pending);
        const outcome = await pending;
        writes.delete(project);
        if (!current()) return;
        update({ ...outcome, message: drafts.get(project) ?? '' });
        // Even a failed hook can change the index. Keep the original error.
        try { await reload(call, update); }
        catch (error) { update({ error: [outcome.error, error.message].filter(Boolean).join('\n') }); }
      }, { writing: true });
    },
    inspect(id) { return id ? show('commit', undefined, id) : show('staged'); },
    diff: (side, file) => show(side, file),
    back() {
      if (state.inspecting) cancelRead();
      if (state.inspecting || !state.busy) set({ ...clearDetail, busy: '', inspecting: false });
    },
    ask() {
      if (!state.detail?.id || !state.question.trim()) return;
      return run('Asking about this commit…', async (call, update) => {
        update({ answer: '' });
        const result = await call('ask', state.detail.id, state.question);
        update({ answer: result.text });
      }, { inspecting: true });
    }
  };
}
