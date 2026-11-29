// Renders a page store (public/js/*-store.js: subscribe + snapshot) and follows it.
import { useSyncExternalStore } from 'react';

const NONE = { subscribe: () => () => {}, snapshot: () => null };

export function useStore(store) {
  const s = store ?? NONE;
  return useSyncExternalStore(s.subscribe, s.snapshot);
}
