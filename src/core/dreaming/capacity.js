export const MAX_NOTES = 16;
export const MEMORY_BYTES = 16384;

// Each nonempty JSON array costs one extra byte plus its items and one
// separator per item. An empty array always fits. Include earlier proposals
// first so a later tie cannot change the review order.
const size = (note) => 1 + Buffer.byteLength(JSON.stringify(note));
const total = (notes) => notes.reduce((sum, n) => sum + size(n), 0);

export function reviewableOperations(memory, candidates, canStage) {
  const present = new Set(memory.map((n) => n.id)), added = new Set(), targeted = new Set();
  const deltas = candidates.map(({ before, after }) => (after ? size(after) : 0) - total(before));
  const costs = canStage ? candidates.map(size) : null;
  const pending = [];
  let best = [];
  // At most 12 operations. Do not prune an overfull prefix, since a later
  // explicit removal or merge may make the final set fit.
  function visit(index, bytes, staged) {
    if (pending.length + candidates.length - index <= best.length) return;
    if (index === candidates.length) {
      if (present.size - targeted.size + added.size > MAX_NOTES || bytes > MEMORY_BYTES) return;
      for (const id of added) if (present.has(id) && !targeted.has(id)) return;
      if (canStage && !canStage(staged, pending.length)) return;
      best = pending.slice();
      return;
    }
    const op = candidates[index], id = op.after?.id;
    if (!added.has(id) && !op.targetIds.some((target) => targeted.has(target))) {
      for (const target of op.targetIds) targeted.add(target);
      if (id) added.add(id);
      pending.push(op);
      visit(index + 1, bytes + deltas[index], staged + (costs?.[index] ?? 0));
      pending.pop();
      if (id) added.delete(id);
      for (const target of op.targetIds) targeted.delete(target);
    }
    visit(index + 1, bytes, staged);
  }
  visit(0, 1 + total(memory), 0);
  return best;
}
