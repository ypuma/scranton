// Searchable views and model settings for the session picker.
import { roleRows, modelRows, thinkingRows } from '../core/session.js';
import { SESSION_TABS } from '../core/session-inspect.js';

const VIEW_DETAILS = { chat: 'Messages and replies', thinking: 'Reasoning and plans', activity: 'Tools and progress', usage: 'Tokens and cost' };
export const viewLabel = (view) => view[0].toUpperCase() + view.slice(1);

export const SELECTOR_KEYS = 'Up/Down move · Enter selects · Esc or Left goes back · Ctrl+C closes';

/** Rows shown for the current picker and filter. */
export function selectorRows(panel) {
  if (panel?.level === 'views') {
    const query = panel.filter.toLowerCase().trim();
    return SESSION_TABS.filter((view) => (view + ' ' + VIEW_DETAILS[view]).toLowerCase().includes(query))
      .map((view) => ({ value: view, cells: [viewLabel(view), VIEW_DETAILS[view]] }));
  }
  if (!panel?.choices) return [];
  if (panel.level === 'roles') return roleRows(panel.choices);
  if (panel.level === 'models') return modelRows(panel.choices, panel.filter);
  return thinkingRows();
}

/** The panel for renderFrame: title, optional filter line, rows of cells, notes and the key hint. */
export function selectorView(panel) {
  if (panel.level === 'views') {
    const rows = selectorRows(panel);
    return { title: 'Switch view', filter: panel.filter, rows, selected: panel.selected,
      notes: rows.length ? [] : ['No matching views.'], keys: 'Up/Down move · Enter opens · Esc closes' };
  }
  if (!panel.choices) return { title: 'Models', rows: [], selected: 0, loading: true, keys: SELECTOR_KEYS };
  const rows = selectorRows(panel);
  if (panel.level === 'roles') {
    return { title: 'Models: choose a role', keys: SELECTOR_KEYS, selected: panel.selected,
      rows: rows.map((r) => ({ cells: [r.label, r.uses, r.current], note: r.note, muted: !r.pinned })),
      notes: ['Saved per role, as in the Agents panel; applies from the next run in both engines.'] };
  }
  if (panel.level === 'models') {
    const notes = !panel.choices.signedIn ? ['No account is signed in: only Automatic is offered. Use /login to add models.'] : rows.length ? [] : ['No model matches the filter.'];
    return { title: `Model for ${panel.targetName}`, filter: panel.filter ?? '', keys: `Type to filter · ${SELECTOR_KEYS}`, selected: panel.selected,
      rows: rows.map((r) => ({ cells: [r.label], note: r.note, muted: true })), notes };
  }
  return { title: `Thinking for ${panel.targetName} with ${panel.modelLabel}`, keys: SELECTOR_KEYS, selected: panel.selected,
    rows: rows.map((r) => ({ cells: [r.label], note: r.note, muted: true })) };
}
