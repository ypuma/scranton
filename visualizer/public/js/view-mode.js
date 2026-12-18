// The Chat | Dashboard switch of a chat (.enma/chat-view-contract.md section 7): two views of the same run, the
// conversation or the monitor. A pipeline chat calls its monitor Details (the pipeline view). The choice lasts
// across chats and reloads.
import { layoutStore as store } from './layout-store.js';
import { createChatHeadStore } from './chat-head-store.js';

export const VIEW_KEY = 'scranton.view_mode';
export const VIEW_MODES = ['chat', 'dashboard'];

// Anything but a stored 'dashboard' is the default.
export function parseViewMode(v) {
  return v === 'dashboard' ? 'dashboard' : 'chat';
}

const $ = (id) => document.getElementById(id);

// onChange(mode): the human picked the other view. head: the chat header (chat-head-store.js), whose switch this
// fills and answers; the view bar shows it.
export function createViewMode({ onChange, head = createChatHeadStore() } = {}) {
  const e = { view: $('chat-view'), board: $('dash') };
  let mode = parseViewMode(store.get(VIEW_KEY));
  // a chat whose engine has no Chat view keeps its own layout, without the switch
  let offered = true;
  const get = () => (offered ? mode : 'dashboard');

  function apply() {
    const chat = get() === 'chat';
    head.set('viewMode', { offered, mode });
    e.view.hidden = !chat;
    e.board.hidden = chat;
    document.body.dataset.view = get();
  }

  // remember false: the page moved the human to the other view (a question that is answered there), which is
  // no choice to keep for the next chat or reload
  function set(next, { remember = true } = {}) {
    if (!VIEW_MODES.includes(next) || next === mode) return;
    mode = next;
    if (remember) store.set(VIEW_KEY, mode);
    apply();
    onChange?.(get());
  }

  head.on('viewMode', (next) => set(next));
  apply();

  return {
    head,
    get,
    set,
    offer(on) {
      if (offered === Boolean(on)) return;
      offered = Boolean(on);
      apply();
    },
    // what the second view is called for the chat on screen
    name(label) {
      head.set('viewMode', { dash: label });
    },
  };
}

// Two composers share the place under the transcript: the one that starts runs and the one that messages a
// running agent. composers: [{ form, field }] as element ids (both are islands, drawn when shown). fallback: what
// takes the focus when no composer is left, or a function that finds it (an island draws it after this is made).
export function createDock(composers, fallback = null) {
  const el = (id) => document.getElementById(id);
  const shown = (c) => Boolean(el(c.form)) && !el(c.form).hidden && !el(c.form).closest?.('[hidden]');
  return {
    // Before a render that may swap the composers. The returned function hands the focus on afterwards, so it
    // never falls back to the page because the form that held it was hidden.
    hold() {
      const from = composers.find((c) => shown(c) && el(c.form).contains(document.activeElement));
      return () => {
        if (!from || shown(from)) return;
        const next = composers.find((c) => c !== from && shown(c) && !el(c.field)?.disabled);
        // the island draws on its next frame: the field is looked up then
        const later = globalThis.requestAnimationFrame ?? ((fn) => fn());
        later(() => ((next && el(next.field)) ?? (typeof fallback === 'function' ? fallback() : fallback))?.focus());
      };
    },
  };
}
