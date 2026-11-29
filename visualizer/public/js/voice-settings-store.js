// The Voice group of Settings (.enma/voice-contract.md §1) without the DOM: one change of the language, the model or
// a download at a time, what came of it, and a microphone test that only shows the level. voice: the object
// createDictation returns; the views render voice.status() and this store's snapshot.
import { sizeText, captureError, ERRORS } from './voice.js';
import { startLevelTest } from './voice-audio.js';

// the test lets go of the microphone on its own after this long
const TEST_MS = 60_000;
const QUIET = Object.freeze({ text: '', tone: '' });

export function createVoiceSettingsStore({ voice, audio = { startLevelTest }, timers = globalThis } = {}) {
  const listeners = new Set();
  // downloads cancelled here, so their end reads as cancelled and not as failed
  const cancelling = new Set();
  let pending = false;
  let action = QUIET;
  let test = null;
  let testTimer = null;
  let testNote = QUIET;
  let level = 0;
  let snap = null;

  function changed() {
    snap = { status: voice.status(), loaded: voice.loaded(), pending, action, testing: test !== null, testNote, level };
    for (const fn of listeners) fn();
  }

  // one change at a time; the answer re-renders through the shared status
  async function act(fn, done) {
    if (pending) return;
    pending = true;
    action = QUIET;
    changed();
    const r = await fn();
    pending = false;
    if (!r.ok) action = { text: r.error, tone: 'error' };
    else if (done) action = { text: done(), tone: '' };
    changed();
  }

  function stopTest() {
    timers.clearTimeout(testTimer);
    testTimer = null;
    const t = test;
    test = null;
    if (t && t !== 'starting') t.stop();
    level = 0;
    changed();
  }

  async function startTest() {
    test = 'starting';
    testNote = QUIET;
    changed();
    let t;
    try {
      t = await audio.startLevelTest({ onLevel: (v) => { level = v; changed(); } });
    } catch (err) {
      if (test !== 'starting') return;
      stopTest();
      testNote = { text: ERRORS[captureError(err)], tone: 'error' };
      changed();
      return;
    }
    if (test !== 'starting') return t.stop();
    test = t;
    testNote = { text: 'Speak: the bar follows your voice. Nothing is recorded.', tone: '' };
    testTimer = timers.setTimeout(stopTest, TEST_MS);
    changed();
  }

  voice.subscribe((s, prev) => {
    // what came of a download, said once
    for (const was of prev?.models ?? []) {
      if (!was.download) continue;
      const now = s?.models.find((m) => m.id === was.id);
      if (now?.download) continue;
      if (cancelling.delete(was.id)) action = { text: 'Download cancelled.', tone: '' };
      else if (now?.installed) action = { text: `${was.label} is ready. Dictation works offline now.`, tone: '' };
      else action = { text: `The download of ${was.label} did not finish.`, tone: 'error' };
    }
    if (!s?.available && test) stopTest();
    else changed();
  });
  changed();

  const model = (id) => voice.status()?.models.find((m) => m.id === id);
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh: () => voice.refresh().then(changed),
    stop: stopTest,
    toggleTest: () => (test ? stopTest() : startTest()),
    setLanguage: (language) => { if (language !== (voice.status()?.language ?? 'auto')) act(() => voice.settings({ language })); },
    setModel: (id) => act(() => voice.settings({ model: id })),
    download: (id) => act(() => voice.download(id)),
    cancel: (id) => act(async () => {
      cancelling.add(id);
      const out = await voice.remove(id);
      if (!out.ok) cancelling.delete(id);
      return out;
    }),
    // confirm: the shared confirm dialog, or null to delete at once
    remove(id, confirm = null) {
      const m = model(id);
      const label = m?.label ?? id;
      const size = sizeText(m?.bytes);
      if (!confirm) return act(() => voice.remove(id), () => `Deleted ${label}.`);
      confirm({
        title: `Delete ${label}?`,
        detail: `This frees ${size || 'its space'} on this computer. Dictation needs a model; downloading it again takes a while.`,
        ok: 'Delete model',
        action: async () => {
          const out = await voice.remove(id);
          if (out.ok) { action = { text: `Deleted ${label}.`, tone: '' }; changed(); }
          return out.ok ? {} : { error: out.error };
        },
      });
    },
  };
}
