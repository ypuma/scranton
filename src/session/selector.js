// The model selector's view: what the panel shows for its state, built from the core's rows.
import { roleRows, modelRows, thinkingRows } from '../core/session.js';

export const SELECTOR_KEYS = 'Up/Down move · Enter selects · Esc or Left goes back · Ctrl+C closes';

/** Rows of the current level. panel: { level: 'roles'|'models'|'thinking', choices, filter } */
export function selectorRows(panel) {
  if (!panel?.choices) return [];
  if (panel.level === 'roles') return roleRows(panel.choices);
  if (panel.level === 'models') return modelRows(panel.choices, panel.filter);
  return thinkingRows();
}

/** The panel for renderFrame: title, optional filter line, rows of cells, notes and the key hint. */
export function selectorView(panel) {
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
