// Only unsaved edits live here. A scope change never publishes them to the
// server or persists them in the browser. The base is what the author saw.
import { budgetState, modelText, ruleText } from './context.js';

function origin(doc, project) {
  const { id } = budgetState(doc, project);
  const { budget, models } = project.settings;
  return { id, budget, override: id && Object.hasOwn(models, id) ? models[id] : null };
}

const sameRule = (a, b) => a?.mode === b?.mode && a?.value === b?.value;
const sameBudget = (a, b) => sameRule(a, b) && a.only === b.only;
const expectedRules = ({ id, budget, override }) => id ? { budget, models: { [id]: override } } : { budget };

// Older servers do not accept conditional writes. New servers always send
// the notes revision, including on settings responses.
export function conditional(kind, body, doc, project) {
  if (!project?.revision) return body;
  if (kind === 'notes') return { ...body, expected: project.revision };
  if (kind === 'budget') return { ...body, expected: expectedRules(origin(doc, project)) };
  if (kind === 'settings') return { ...body, expected: { crossChat: project.settings.crossChat } };
  return body;
}

export function createContextDrafts() {
  const notes = new Map(), budgets = new Map();
  function setNotes(key, value, project, rebase = false) {
    if (value === project.notes.text) return notes.delete(key);
    const base = !rebase && notes.has(key) ? notes.get(key).base : project.notes.text;
    notes.set(key, { value, base });
  }

  function setBudget(key, value, doc, project, rebase = false) {
    const base = !rebase && budgets.has(key) ? budgets.get(key).base : origin(doc, project);
    const saved = budgetState(doc, project);
    if (saved.id === base.id && sameBudget(value, saved)) return budgets.delete(key);
    budgets.set(key, { value, base });
  }

  function reconcile(key, doc, project) {
    if (!project) return;
    if (notes.get(key)?.value === project.notes.text) notes.delete(key);
    const budget = budgets.get(key);
    if (doc && budget) setBudget(key, budget.value, doc, project);
  }

  function notesConflict(key, project) {
    const draft = notes.get(key);
    if (!draft || !project || draft.base === project.notes.text) return null;
    return { message: 'Project notes changed elsewhere.', saved: project.notes.text || 'Empty notes' };
  }

  function budgetConflict(key, doc, project) {
    const base = budgets.get(key)?.base;
    if (!base || !project || !doc) return null;
    const now = origin(doc, project);
    const moved = now.id !== base.id;
    if (!moved && sameRule(base.budget, now.budget) && sameRule(base.override, now.override)) return null;
    const saved = ['Project · ' + ruleText(now.budget)];
    if (now.id) saved.push(modelText(now.id) + ' · ' + (now.override ? ruleText(now.override) : 'Uses project rule'));
    return {
      message: moved ? 'Draft for ' + modelText(base.id) + '. You are viewing ' + modelText(now.id) + '.' : 'Budget rules changed elsewhere.',
      saved: saved.join('\n'), moved,
      action: !budgets.get(key).value.only || !now.id ? 'Edit project default' : moved ? 'Edit for this model' : 'Keep my draft',
    };
  }

  return {
    notes: (key) => notes.get(key)?.value,
    budget: (key) => budgets.get(key)?.value,
    setNotes, setBudget, reconcile, notesConflict, budgetConflict,
    clear(key, kind) {
      if (!kind || kind === 'notes') notes.delete(key);
      if (!kind || kind === 'budget') budgets.delete(key);
    },
  };
}
