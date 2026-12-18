/** Slots cover the entire developer -> QA -> integration pipeline. */
export async function runDag(milestones, { maxParallel, run, blocked, signal, passed = [], paused = () => false, subscribe = () => () => {} }) {
  const outcomes = new Map(passed.map(id => [id, 'passed']));
  const pending = new Map(milestones.map((m, index) => [m.id, { m, index }]).filter(([id]) => !outcomes.has(id)));
  const active = new Map();
  let failure, wake;
  const notify = () => wake?.();
  const unsubscribe = subscribe(notify);
  signal?.addEventListener('abort', notify, { once: true });
  try {
    while (pending.size || active.size) {
      const changed = new Promise(resolve => { wake = resolve; });
      const pendingBefore = pending.size;
      for (const [id, { m, index }] of pending) {
        if (failure || signal?.aborted) break;
        const deps = m.dependsOn ?? (index ? [milestones[index - 1].id] : []);
        const unmet = deps.filter(d => outcomes.has(d) && outcomes.get(d) !== 'passed');
        if (unmet.length) {
          pending.delete(id);
          outcomes.set(id, 'blocked');
          await blocked(m, unmet);
        } else if (!paused() && active.size < maxParallel && deps.every(d => outcomes.get(d) === 'passed')) {
          pending.delete(id);
          const task = Promise.resolve().then(async () => {
            if (failure || signal?.aborted) return;
            const completed = [...outcomes].filter(([, status]) => status === 'passed').map(([id]) => id);
            outcomes.set(id, await run(m, index, completed));
          }).catch(error => { failure ??= error ?? new Error('Milestone failed'); })
            .finally(() => { active.delete(id); notify(); });
          active.set(id, task);
        }
      }
      if (failure || signal?.aborted) break;
      if (active.size || pending.size && paused()) await changed;
      else if (pending.size && pending.size === pendingBefore) throw new Error('No ready milestones: invalid dependency graph');
    }
    if (signal?.aborted) await Promise.allSettled(active.values());
    if (failure) throw failure;
    if (signal?.aborted) throw new Error('Run aborted');
    return [...outcomes.values()];
  } finally {
    signal?.removeEventListener('abort', notify);
    unsubscribe();
    // A failed notification or blocked callback also has to drain already running slots.
    if (active.size) await Promise.allSettled(active.values());
  }
}
