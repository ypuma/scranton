// The displayed form, its last saved values and a fresh server response can
// disagree. A budget and the model it pays for form a single consent decision.
import { modelRef, refKey, refText, disclosure, intervalText } from './dreaming.js';
import { parseModelKey } from './accounts.js';

export function savedForm(saved) {
  return {
    enabled: saved.enabled, applyPolicy: saved.applyPolicy, interval: String(saved.intervalMinutes),
    reflectionEnabled: saved.reflectionEnabled, model: refKey(modelRef(saved.reflectionModel)) || '',
    tokens: String(saved.reflectionMaxOutputTokens), timeout: String(saved.reflectionTimeoutSeconds),
  };
}

const labels = {
  enabled: 'Automatic sweeps', applyPolicy: 'Pipeline retry limits', interval: 'Minutes between sweeps',
  reflectionEnabled: 'Automatic proposals', model: 'Model', tokens: 'Output tokens', timeout: 'Time limit in seconds',
};
const value = (v) => typeof v === 'string' ? v.trim() : v;
const display = (key, v) => {
  if (key === 'model') return v ? refText(parseModelKey(v)) : 'No model';
  return typeof v === 'boolean' ? v ? 'On' : 'Off' : String(v);
};
const changes = (before, after) => Object.keys(labels).filter((key) => value(before[key]) !== value(after[key]));
export const dirtyForm = (form, before) => Boolean(form && before && changes(before, form).length);

export function mergeDraft(form, before, saved, previousConflict) {
  const next = savedForm(saved);
  if (!dirtyForm(form, before)) return { form: next, before: next, conflict: '' };
  const local = changes(before, form), external = changes(before, next);
  const merged = { ...next, ...Object.fromEntries(local.map((k) => [k, form[k]])) };
  const mine = changes(next, merged);
  const conflicts = external.filter((k) => value(form[k]) !== value(next[k]) &&
    (local.includes(k) || (k !== 'applyPolicy' && mine.some((field) => field !== 'applyPolicy'))));
  const detail = conflicts.map((k) => labels[k] + ' is now ' + display(k, next[k]) + '.').join(' ');
  return { form: merged, before: next, conflict: !mine.length ? '' : detail ? 'Saved settings changed. ' + detail : previousConflict };
}

export function automaticConfirm(saved, body, project) {
  const next = { ...saved, ...body };
  if (!next.enabled || !next.reflectionEnabled || !next.reflectionModel || !Object.keys(body).some((key) => key !== 'applyPolicy')) return null;
  const model = next.reflectionModel;
  return {
    title: 'Allow scheduled model calls?',
    detail: 'When ' + project + ' is idle, Scranton checks for new runs every ' + intervalText(next.intervalMinutes) +
      ' and can send them to ' + model + '. ' + disclosure({ tokens: next.reflectionMaxOutputTokens, timeout: next.reflectionTimeoutSeconds }),
    ok: 'Save and allow',
  };
}

export function automaticState(saved) {
  if (!saved.reflectionEnabled) return 'Automatic proposals are off.';
  if (!saved.enabled) return 'Automatic proposals are on hold while scheduled sweeps are off.';
  if (!saved.reflectionModel) return 'Automatic proposals need a saved model.';
  if (saved.reflectionFull) return 'Automatic proposals have reached the project limit.';
  if (saved.reflection?.proposal) return 'Automatic proposals wait for your review.';
  if (saved.state === 'busy') return 'Automatic proposals wait for the project to become idle.';
  return 'New runs may be sent to ' + saved.reflectionModel + ' every ' + intervalText(saved.intervalMinutes) + '.';
}
