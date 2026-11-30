// The Skills drawer as its logic tests read it: the element ids the island draws (visualizer/src/skills/), answered
// from skills-store.js's snapshot. skills-island.test.js tests the island itself.
export function skillsProbe(store) {
  const s = () => store.snapshot();
  const c = () => s().content;
  const text = (get) => ({ get textContent() { return get() ?? ''; }, get hidden() { return !get(); } });
  const skill = (id) => [...(c()?.skills ?? []), ...(c()?.retired ?? [])].find((k) => k.id === id);
  const els = {
    'skills-dialog': () => ({ get open() { return s().open; } }),
    'skills-project': () => text(() => s().project),
    'skills-error': () => text(() => s().error),
    'skills-status': () => text(() => s().status),
    'skills-state-line': () => text(() => c()?.state.text),
    'skills-state-meta': () => text(() => c()?.state.meta),
    'skills-last-learn': () => text(() => c()?.state.last),
    'skills-on': () => ({ get textContent() { return c()?.switch.onLabel ?? ''; }, get disabled() { return c()?.switch.onDisabled ?? true; }, fire: () => store.turnOn() }),
    'skills-off': () => ({ get textContent() { return c()?.switch.offLabel ?? ''; }, get hidden() { return !c()?.switch.offShown; }, fire: () => store.turnOff() }),
    'skills-gap-list': () => text(() => (c() ? (c().gaps.length ? c().gaps.join('\n') : 'none') : '')),
    'skills-retired-label': () => text(() => c()?.retiredLabel),
    'skills-rollback': () => ({ get disabled() { return c()?.history.rollbackDisabled ?? true; }, fire: () => store.rollback() }),
    'skills-journal': () => text(() => c()?.history.rows.map((r) => r.text).join('\n')),
  };
  return {
    $: (id) => els[id]?.() ?? null,
    // the actions row of one skill, as its buttons
    skill: (id) => {
      const k = skill(id);
      return k && { ...k, press: (name) => (k.actions.some((a) => a.name === name && !a.disabled) ? store[name](id) : undefined) };
    },
  };
}
