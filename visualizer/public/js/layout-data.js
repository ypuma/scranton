// Shared by the page and its local host. Only presentation choices may cross ports.
import { DENSITIES, MOTIONS, PREFS_KEY } from './prefs.js';

export const PANELS = {
  projects: { target: 'sidebar', min: 232, initial: 252, max: 360, fraction: .28 },
  run: { target: 'run-rail', min: 300, initial: 352, max: 580, fraction: .4 },
  plan: { target: 'side-panel', min: 320, initial: 420, max: 680, fraction: .4 },
  browser: { target: 'side-panel', min: 320, initial: 540, max: 880, fraction: .48 },
  changes: { target: 'side-panel', min: 320, initial: 464, max: 820, fraction: .46 },
};

const CHOICES = new Map([
  ['scranton.nav', ['open', 'closed']],
  ['scranton.run_rail', ['open', 'closed']],
  ['scranton.view_mode', ['chat', 'dashboard']],
  ['scranton.side', ['', 'plan', 'browser', 'changes']],
]);

const identifier = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id)
  && id !== 'constructor' && id !== 'prototype';
const names = values => Array.isArray(values) && values.length <= 160 && values.every(identifier);
export const runChoice = key => /^scranton\.(details|thinking|plan|changes)\.open\.[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(key);

// Values use the same encoding as localStorage. Never accept arbitrary nested
// objects, page addresses, run defaults, saved permissions or control settings.
export function validLayout(key, raw) {
  if (typeof raw !== 'string' || raw.length > 8192) return false;
  if (CHOICES.has(key)) return CHOICES.get(key).includes(raw);
  if (key.startsWith('scranton.width.')) {
    const name = key.slice('scranton.width.'.length);
    return Object.hasOwn(PANELS, name) && /^\d{3}$/.test(raw)
      && Number(raw) >= PANELS[name].min && Number(raw) <= PANELS[name].max;
  }
  let value;
  try { value = JSON.parse(raw); } catch { return false; }
  if (key === 'scranton.navCollapsed') return names(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (key === PREFS_KEY) {
    return keys.length === 3 && DENSITIES.includes(value.density)
      && MOTIONS.includes(value.motion) && typeof value.color === 'boolean';
  }
  if (/^scranton\.(details|plan|thinking|dashboard|changes)\.layout$/.test(key)) {
    return keys.every(k => (k === 'list' && typeof value.list === 'boolean') || (k === 'order' && names(value.order)));
  }
  return (key === 'scranton.folds' || runChoice(key)) && names(keys)
    && keys.every(k => typeof value[k] === 'boolean');
}
