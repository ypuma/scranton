// Microphone capture for dictation (.enma/voice-contract.md §5): getUserMedia, a level for the meters, and the
// recording as a 16 kHz mono PCM16 WAV. The AudioWorklet (voice-worklet.js) resamples while it records; a window
// without one records with MediaRecorder and resamples the decoded audio in an OfflineAudioContext. The tracks are
// stopped on every way out. env: the browser globals, so Node can test it with fakes.
import { AUDIO_CONSTRAINTS } from './voice.js';
import { VOICE_RATE, createResampler, encodeWav, levelOf, toPcm16 } from './voice-pcm.js';

export const WORKLET_URL = new URL('./voice-worklet.js', import.meta.url).href;
const LEVEL_MS = 50;
const FLUSH_MS = 1500;

const failure = (code) => Object.assign(new Error(code), { code });

// -> the decoded audio as 16 kHz mono samples
export async function resampleOffline(buffer, env = globalThis) {
  const length = Math.max(1, Math.ceil(buffer.duration * VOICE_RATE));
  const Offline = env.OfflineAudioContext ?? env.webkitOfflineAudioContext;
  if (typeof Offline === 'function') {
    const off = new Offline(1, length, VOICE_RATE);
    const src = off.createBufferSource();
    src.buffer = buffer;
    src.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    return rendered.getChannelData(0);
  }
  const r = createResampler(buffer.sampleRate, VOICE_RATE);
  const head = r.push(buffer.getChannelData(0));
  const rest = r.flush();
  const out = new Float32Array(head.length + rest.length);
  out.set(head);
  out.set(rest, head.length);
  return out;
}

// The meter's source on a stream: an AnalyserNode read every 50 ms. -> { ctx, source, sink, stop() }
function meter(env, stream, onLevel) {
  const Ctx = env.AudioContext ?? env.webkitAudioContext;
  if (typeof Ctx !== 'function') throw failure('unsupported');
  const ctx = new Ctx();
  try {
    return connectMeter(env, stream, ctx, onLevel);
  } catch (error) {
    closeContext(ctx);
    throw error;
  }
}

function closeContext(ctx) {
  try { ctx.close?.()?.catch(() => {}); } catch { /* already closed */ }
}

function connectMeter(env, stream, ctx, onLevel) {
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  // a silent sink keeps the graph pulled without playing the microphone back
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(analyser);
  analyser.connect(sink);
  sink.connect(ctx.destination);
  const block = new Float32Array(analyser.fftSize);
  const timer = env.setInterval(() => {
    analyser.getFloatTimeDomainData(block);
    onLevel(levelOf(block));
  }, LEVEL_MS);
  return {
    ctx, source, sink,
    stop() {
      env.clearInterval(timer);
      try { source.disconnect(); } catch { /* already gone */ }
      closeContext(ctx);
    },
  };
}

async function open(env) {
  const media = env.navigator?.mediaDevices;
  if (typeof media?.getUserMedia !== 'function') throw failure('unsupported');
  return media.getUserMedia(AUDIO_CONSTRAINTS);
}

function ownTracks(stream) {
  const tracks = stream.getTracks();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    for (const track of tracks) {
      try { track.stop(); } catch { /* still release the others */ }
    }
  };
}

function checkStream(stream, signal) {
  signal?.throwIfAborted();
  if (stream.getTracks().every(t => t.readyState === 'ended')) throw failure('no_mic');
}

// Level only, for the microphone test: nothing is recorded or sent. -> { stop() }
export async function startLevelTest({ env = globalThis, onLevel = () => {}, signal } = {}) {
  const stream = await open(env);
  const release = ownTracks(stream);
  let m;
  try {
    checkStream(stream, signal);
    m = meter(env, stream, onLevel);
  } catch (err) {
    release();
    throw err;
  }
  function stop() {
    if (!m) return;
    signal?.removeEventListener('abort', stop);
    release();
    m.stop();
    m = null;
    onLevel(0);
  }
  signal?.addEventListener('abort', stop, { once: true });
  return { stop };
}

// -> { stop() -> Promise<Uint8Array WAV>, cancel() }. onEnd(code): the microphone went away on its own.
export async function startCapture({ env = globalThis, workletUrl = WORKLET_URL, onLevel = () => {}, onEnd = () => {}, signal } = {}) {
  const stream = await open(env);
  const release = ownTracks(stream);
  let m, recorder, closed = false, stopping = false;
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', cancel);
    release();
    m?.stop();
    onLevel(0);
  }
  function cancel() {
    if (closed) return;
    try { recorder?.drop(); } finally { close(); }
  }
  try {
    checkStream(stream, signal);
    signal?.addEventListener('abort', cancel, { once: true });
    m = meter(env, stream, onLevel);
    for (const t of stream.getTracks()) {
      t.addEventListener?.('ended', () => { if (!closed && !stopping) onEnd('no_mic'); });
    }
    recorder = await (useWorklet(env, stream, m, workletUrl, signal) ?? useRecorder(env, stream, m));
    checkStream(stream, signal);
    return {
      async stop() {
        if (closed || stopping) throw failure('bad_audio');
        stopping = true;
        try {
          const output = recorder.finish();
          release();
          return await output;
        } finally {
          close();
        }
      },
      cancel,
    };
  } catch (err) {
    cancel();
    throw err;
  }
}

// null when this window has no AudioWorklet, else the promise of a recorder (falling back if the module fails)
function useWorklet(env, stream, m, url, signal) {
  if (!m.ctx.audioWorklet || typeof env.AudioWorkletNode !== 'function') return null;
  return m.ctx.audioWorklet.addModule(url).then(() => {
    checkStream(stream, signal);
    const node = new env.AudioWorkletNode(m.ctx, 'scranton-voice', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    });
    const chunks = [];
    let done = null;
    node.port.onmessage = (event) => {
      if (event.data?.pcm) chunks.push(event.data.pcm);
      if (event.data?.done) done?.();
    };
    m.source.connect(node);
    node.connect(m.sink);
    const detach = () => { try { node.disconnect(); } catch { /* already gone */ } node.port.onmessage = null; };
    return {
      finish: () => new Promise((resolve, reject) => {
        const timer = env.setTimeout(() => done?.(false), FLUSH_MS);
        done = (complete = true) => {
          done = null;
          env.clearTimeout(timer);
          detach();
          if (!complete) return reject(failure('bad_audio'));
          try { resolve(encodeWav(chunks)); } catch (error) { reject(error); }
        };
        try { node.port.postMessage('flush'); } catch { done(false); }
      }),
      drop: () => done ? done(false) : detach(),
    };
  }, () => {
    checkStream(stream, signal);
    return useRecorder(env, stream, m);
  });
}

function useRecorder(env, stream, m) {
  const Recorder = env.MediaRecorder;
  if (typeof Recorder !== 'function') throw failure('unsupported');
  const rec = new Recorder(stream);
  const parts = [];
  rec.addEventListener('dataavailable', (event) => { if (event.data?.size) parts.push(event.data); });
  rec.start(1000);
  let failed = false, stopped = false, finish;
  rec.addEventListener('error', () => { failed = true; finish?.(); });
  rec.addEventListener('stop', () => { stopped = true; finish?.(); });
  return {
    finish: () => new Promise((resolve, reject) => {
      const timer = env.setTimeout(() => { failed = true; finish?.(); }, FLUSH_MS);
      finish = async () => {
        finish = null;
        env.clearTimeout(timer);
        if (failed) return reject(failure('bad_audio'));
        try {
          const bytes = await new env.Blob(parts).arrayBuffer();
          const decoded = await m.ctx.decodeAudioData(bytes);
          resolve(encodeWav(toPcm16(await resampleOffline(decoded, env))));
        } catch {
          reject(failure('bad_audio'));
        }
      };
      if (failed || stopped) return finish();
      if (rec.state !== 'inactive') rec.stop();
    }),
    drop: () => {
      failed = true;
      finish?.();
      if (rec.state !== 'inactive') rec.stop();
    },
  };
}
