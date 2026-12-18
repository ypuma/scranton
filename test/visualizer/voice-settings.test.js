// Settings -> Voice (.enma/voice-contract.md §1) with a mocked voice API: availability, the language, the models with
// their sizes, download with progress and cancel, delete after asking, and a microphone test that shows the level
// only. The store is voice-settings-store.js; the island renders it (visualizer/src/settings/voice.jsx).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS, reasonText } from '../../visualizer/public/js/voice.js';
import { createDictation } from '../../visualizer/public/js/dictation.js';
import { createVoiceSettingsStore } from '../../visualizer/public/js/voice-settings-store.js';
import { settle, FAST, PRECISE, FAST_HINT, PRECISE_HINT, status, missing, UNSUPPORTED, fakeTimers, fakeServer } from './fixtures/voice.js';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

const island = { skip: islandsSkip };

async function settings({ doc = status(), audio, confirm } = {}) {
  const { act, h, mountIsland, VoiceSection } = await loadIsland('settings/voice.jsx');
  const server = fakeServer(doc);
  const clock = fakeTimers();
  const voice = createDictation({ fetcher: server.fetcher, timers: clock, now: () => clock.now });
  await settle();
  const asked = [];
  const store = createVoiceSettingsStore({ voice, audio, timers: clock });
  const ask = confirm ?? ((opts) => { asked.push(opts); });
  await act(async () => { mountIsland(host('voice'), h(VoiceSection, { store, confirm: ask })); await settle(); });
  const root = document.getElementById('voice');
  const segs = () => [...root.querySelectorAll('[role="radiogroup"][aria-label="Language"] [role="radio"]')];
  const rows = () => [...root.querySelectorAll('input[name="prefs-voice-model"]')].map((radio) => {
    const item = radio.closest('[data-pressable-container]');
    const actions = item.querySelector('[data-model]');
    const button = (name) => [...actions.querySelectorAll('button')].find((b) => b.textContent.startsWith(name)) ?? null;
    const label = document.getElementById(radio.getAttribute('aria-labelledby'));
    const about = document.getElementById(radio.getAttribute('aria-describedby'));
    return {
      radio, name: label?.textContent, about: about?.textContent ?? '', hint: actions.querySelector('span').textContent,
      get: button('Download'), stop: button('Cancel'), del: button('Delete'), progress: actions.querySelector('[role="progressbar"]'),
    };
  });
  const run = (fn) => act(async () => { await fn(); await settle(); });
  return { server, clock, voice, store, asked, segs, rows, run, act };
}

test('settings: availability, the language, the models with their sizes; changes POST /api/voice/settings', island, async () => {
  const s = await settings();
  assert.equal($('prefs-voice-state').textContent, 'Ready: dictation runs offline with Precise (large-v3-turbo).');
  assert.equal($('prefs-voice-app').hidden, false);
  assert.deepEqual(s.segs().map((b) => b.getAttribute('aria-checked')), ['true', 'false', 'false']);
  const [fast, precise] = s.rows();
  assert.deepEqual([fast.name, fast.hint, fast.radio.checked, fast.get?.textContent, fast.del], ['Fast (small)', '190 MB · not downloaded', false, 'Download (190 MB)', null]);
  assert.deepEqual([precise.hint, precise.radio.checked, precise.get, Boolean(precise.del), precise.progress], ['574 MB · installed', true, null, true, null]);
  assert.deepEqual([fast.about, precise.about], [FAST_HINT, PRECISE_HINT]);
  assert.equal(fast.radio.name, precise.radio.name);

  await s.run(() => s.segs()[1].click());
  const lang = s.server.voiceCalls('/api/voice/settings')[0];
  assert.deepEqual([lang.method, lang.headers, JSON.parse(lang.body)], ['POST', { 'Content-Type': 'application/json', 'X-Scranton-Client': '1' }, { language: 'de' }]);
  assert.deepEqual(s.segs().map((b) => b.getAttribute('aria-checked')), ['false', 'true', 'false']);
  assert.equal(s.voice.status().language, 'de', 'the mic buttons use it next');
  await s.run(() => s.segs()[1].click());
  assert.equal(s.server.voiceCalls('/api/voice/settings').length, 1, 'the language it has already is not sent again');

  await s.run(() => s.rows()[0].radio.click());
  assert.deepEqual(JSON.parse(s.server.voiceCalls('/api/voice/settings')[1].body), { model: 'small-q5_1' });
  assert.equal(s.rows()[0].radio.checked, true);
  assert.equal($('prefs-voice-state').textContent, 'Download a speech model to dictate. Fast (small) is selected.');
});

test('settings: download with progress, polled every second, and cancel', island, async () => {
  const s = await settings();
  const revision = '00112233-0000-1111-2222-123456789abc';
  const total = FAST.bytes;
  s.server.state.doc = status({ models: [{ ...FAST, download: { revision, received: Math.ceil(total / 4), total } }, PRECISE] });
  await s.run(() => s.rows()[0].get.click());
  assert.deepEqual(s.server.voiceCalls('/api/voice/models/').map((c) => [c.url, c.method]), [['/api/voice/models/small-q5_1/download', 'POST']]);
  let fast = s.rows()[0];
  assert.deepEqual([fast.get, Boolean(fast.stop), fast.progress.getAttribute('aria-valuenow'), fast.progress.getAttribute('aria-valuetext')], [null, true, '25', '25%']);
  assert.equal($('prefs-voice-state').textContent, 'Downloading speech model: 25% (Fast (small))');
  assert.equal($('prefs-voice-state').tone, 'busy');

  s.server.state.doc = status({ models: [{ ...FAST, download: { revision, received: Math.ceil(total * 0.6), total } }, PRECISE] });
  await s.run(() => s.clock.run(1000));
  assert.equal(s.rows()[0].progress.getAttribute('aria-valuenow'), '60');

  s.server.state.doc = status();
  await s.run(() => s.rows()[0].stop.click());
  const stop = s.server.voiceCalls('/api/voice/models/').at(-1);
  assert.equal(stop.method, 'DELETE');
  assert.equal(stop.headers['If-Match'], '"' + revision + '"');
  assert.equal($('prefs-voice-action').textContent, 'Download cancelled.');
  fast = s.rows()[0];
  assert.deepEqual([Boolean(fast.get), fast.progress], [true, null]);

  // a download that ends installed says so
  s.server.state.doc = status({ models: [{ ...FAST, download: { received: 1, total } }, PRECISE] });
  await s.run(() => s.rows()[0].get.click());
  s.server.state.doc = status({ models: [{ ...FAST, installed: true }, PRECISE] });
  await s.run(() => s.clock.run(1000));
  assert.equal($('prefs-voice-action').textContent, 'Fast (small) is ready. Dictation works offline now.');
  assert.equal(s.clock.pending(1000), 0);
});

test('settings: delete asks first, then DELETE; a refusal is said', island, async () => {
  const s = await settings();
  await s.run(() => s.rows()[1].del.click());
  assert.equal(s.server.voiceCalls('/api/voice/models/').length, 0, 'nothing before the confirmation');
  assert.deepEqual([s.asked[0].title, s.asked[0].ok], ['Delete Precise (large-v3-turbo)?', 'Delete model']);
  assert.match(s.asked[0].detail, /574 MB/);
  s.server.state.doc = missing();
  let r;
  await s.run(async () => { r = await s.asked[0].action(); });
  assert.deepEqual(s.server.voiceCalls('/api/voice/models/').map((c) => [c.url, c.method]), [['/api/voice/models/large-v3-turbo-q5_0/download', 'DELETE']]);
  assert.equal(r.error, undefined);
  assert.equal($('prefs-voice-action').textContent, 'Deleted Precise (large-v3-turbo).');
  assert.ok(s.rows()[1].get, 'it can be downloaded again');

  const fail = fakeServer(status(), (call) => (call.method === 'DELETE' ? Response.json({ error: 'model in use' }, { status: 409 }) : null));
  const voice = createDictation({ fetcher: fail.fetcher, timers: fakeTimers() });
  await settle();
  assert.deepEqual(await voice.remove(PRECISE.id), { ok: false, error: 'The model was not deleted: model in use' });
});

test('settings: the microphone test shows the level only and sends nothing', island, async () => {
  let level = null;
  let stops = 0;
  const audio = { startLevelTest: async ({ onLevel }) => { level = onLevel; return { stop: () => { stops += 1; } }; } };
  const s = await settings({ audio });
  const before = s.server.calls.length;
  const meter = () => document.querySelector('#prefs-voice-app [role="progressbar"][aria-valuetext]:not([aria-label^="Download"])');
  await s.run(() => $('prefs-voice-test').el.click());
  assert.deepEqual([$('prefs-voice-test').textContent, $('prefs-voice-test').el.getAttribute('aria-pressed')], ['Stop test', 'true']);
  await s.run(() => level(1));
  assert.equal(meter().getAttribute('aria-valuenow'), '100');
  await s.run(() => level(0.25));
  assert.equal(meter().getAttribute('aria-valuenow'), '25');
  await s.run(() => $('prefs-voice-test').el.click());
  assert.equal(stops, 1);
  assert.equal(meter().getAttribute('aria-valuenow'), '0');
  assert.equal($('prefs-voice-test').textContent, 'Test microphone');
  assert.equal(s.server.calls.length, before, 'no request at all');

  // it lets go by itself, and when Settings closes
  await s.run(() => $('prefs-voice-test').el.click());
  await s.run(() => s.clock.run(60_000));
  assert.equal(stops, 2);
  await s.run(() => $('prefs-voice-test').el.click());
  await s.run(() => s.store.stop());
  assert.equal(stops, 3);

  const denied = await settings({ audio: { startLevelTest: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } } });
  await denied.run(() => $('prefs-voice-test').el.click());
  assert.deepEqual([$('prefs-voice-test-note').textContent, $('prefs-voice-test-note').tone], [ERRORS.denied, 'error']);
});

test('settings: an unsupported platform says why and offers nothing', island, async () => {
  await settings({ doc: UNSUPPORTED });
  assert.equal($('prefs-voice-state').textContent, reasonText('unsupported_platform'));
  assert.equal($('prefs-voice-app').hidden, true);
  assert.equal($('prefs-voice-test').hidden, true);
});

test('microphone test: a late permission answer cannot take over a newer test', async () => {
  const waits = [Promise.withResolvers(), Promise.withResolvers()];
  const levels = [];
  const stops = [];
  const voice = createDictation({ fetcher: fakeServer(status()).fetcher, timers: fakeTimers(), root: null });
  await settle();
  const audio = { startLevelTest: ({ onLevel }) => waits[levels.push(onLevel) - 1].promise };
  const store = createVoiceSettingsStore({ voice, timers: fakeTimers(), audio });
  const a = store.toggleTest();
  store.stop();
  const b = store.toggleTest();
  waits[0].resolve({ stop() { stops.push('a'); } });
  await a;
  waits[1].resolve({ stop() { stops.push('b'); } });
  await b;
  levels[0](1);
  const late = store.snapshot().level;
  levels[1](0.7);
  const active = store.snapshot().level;
  store.stop();
  assert.deepEqual([late, active, stops], [0, 0.7, ['a', 'b']]);
});
