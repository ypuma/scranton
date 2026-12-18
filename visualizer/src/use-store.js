// Renders a page store (public/js/*-store.js: subscribe + snapshot) and follows it.
import { useMemo, useSyncExternalStore } from 'react';

const NONE = { subscribe: () => () => {}, snapshot: () => null };

// Freeze an inactive view at the last snapshot so selection and scroll survive a switch.
export function useStore(store, active = true) {
  const s = store ?? NONE;
  const read = useMemo(() => {
    if (active) return s.snapshot;
    const current = s.snapshot();
    return () => current;
  }, [s, active]);
  return useSyncExternalStore(active ? s.subscribe : NONE.subscribe, read);
}
