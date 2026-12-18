import { digest, fail } from './storage.js';

export const revision = (record) => digest(JSON.stringify(record));

export function requireRevision(record, expected) {
  if (expected !== undefined && expected !== revision(record)) fail(412, 'Dreams changed. Refresh and review the current project before trying again.');
  return record;
}

export const defaults = () => ({ enabled: false, intervalMinutes: 360, applyPolicy: false, reflectionEnabled: false, reflectionModel: null, reflectionMaxOutputTokens: 2048, reflectionTimeoutSeconds: 60 });

export function changedSettings(stored, patch) {
  const values = { ...defaults(), ...stored };
  return Object.fromEntries(Object.entries(patch).filter(([key, value]) => values[key] !== value));
}

export function rollbackSummary(record) {
  const { previous, reflection, current, settings } = record;
  if (!previous) return null;
  const before = previous.reflectionMemory ?? [], now = reflection?.memory ?? [];
  const difference = (a, b) => a.filter((v) => !b.some((other) => other.id === v.id)).map(({ title }) => title);
  return {
    settings: changedSettings(settings, { ...defaults(), ...previous.settings }),
    episodes: previous.current.episodes.length, lastSweepAt: previous.current.at,
    historyChanged: JSON.stringify(previous.current.episodes) !== JSON.stringify(current.episodes),
    restored: difference(before, now), removed: difference(now, before),
    discardsProposal: Boolean(reflection?.proposal)
  };
}

export const retryMarker = (fingerprint) => digest('retry:' + fingerprint);

export function permitRetry(reflection, fingerprint) {
  if (!fingerprint) return;
  const marker = retryMarker(fingerprint);
  if (!reflection.fingerprints.includes(marker)) reflection.fingerprints = reflection.fingerprints.map((f) => f === fingerprint ? marker : f);
}
