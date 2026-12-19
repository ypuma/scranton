import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { voiceError } from './wav.js';
import { artifactIsActive, plainDirectory, sweepArtifacts } from './artifacts.js';

const activeParts = new Set();

export function localVoiceData(platform = process.platform, env = process.env, home = homedir()) {
  const base = platform === 'win32' ? env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, 'dev.scranton.desktop');
}

export function createModelManager({ models, directory, fetchModel }) {
  directory = path.resolve(directory);
  const byId = new Map(models.map(pin => [pin.id, pin]));
  const downloads = new Map();
  const statusChecks = new Map();
  const file = id => path.join(directory, `ggml-${id}.bin`);
  function sweep(prefix = '') {
    sweepArtifacts(directory, name => name.startsWith(prefix) && name.endsWith('.part') &&
      models.some(pin => name.startsWith(path.basename(file(pin.id)) + '.')) &&
      !artifactIsActive(/\.bin\.(\d{1,10})-[a-f0-9-]{36}\.part$/.exec(name)?.[1], name, activeParts));
  }
  sweep();
  const identity = async (pin) => {
    if (!plainDirectory(directory)) return null;
    const s = await fs.lstat(file(pin.id), { bigint: true }).catch(() => null);
    if (!s?.isFile() || s.size !== BigInt(pin.bytes)) return null;
    return `${s.dev}:${s.ino}:${s.size}:${s.birthtimeNs}:${s.mtimeNs}:${s.ctimeNs}`;
  };

  async function installed(pin, { allowCachedStatus = false, signal } = {}) {
    if (signal?.aborted) return false;
    const key = await identity(pin);
    if (signal?.aborted) return false;
    if (!key) { statusChecks.delete(pin.id); return false; }
    // Equal-size rewrites can preserve every identity field. Only UI polls may reuse a check.
    const cached = statusChecks.get(pin.id);
    if (allowCachedStatus && cached?.key === key) return cached.result;
    const result = (async () => {
      const hash = createHash('sha256');
      const stream = createReadStream(file(pin.id), { highWaterMark: 1024 * 1024, signal });
      for await (const chunk of stream) hash.update(chunk);
      return hash.digest('hex') === pin.sha256 && key === await identity(pin);
    })().catch(() => false);
    // A cancelled read must not mark a valid model as missing for later polls.
    if (signal) {
      await result;
      if (signal.aborted || statusChecks.get(pin.id) !== cached) return result;
    }
    statusChecks.set(pin.id, { key, result });
    return result;
  }

  function lookup(id) {
    const pin = byId.get(id);
    if (!pin) throw voiceError(404, 'unknown_model');
    return pin;
  }

  async function transfer(pin, item) {
    const target = file(pin.id);
    sweep(`${path.basename(target)}.`);
    const signal = AbortSignal.any([item.controller.signal, AbortSignal.timeout(30 * 60_000)]);
    if (await installed(pin, { signal })) return;
    signal.throwIfAborted();
    if (!plainDirectory(directory, true)) throw new Error('Invalid voice model cache');
    const staged = `${target}.${process.pid}-${randomUUID()}.part`;
    const name = path.basename(staged);
    activeParts.add(name);
    try {
      const response = await fetchModel(pin.url, { signal });
      if (!response.ok || !response.body) throw new Error('Model download failed');
      if (!plainDirectory(directory)) throw new Error('Invalid voice model cache');
      const hash = createHash('sha256');
      await pipeline(Readable.fromWeb(response.body, { signal }), async function* (source) {
        for await (const chunk of source) {
          item.received += chunk.length;
          if (item.received > pin.bytes) throw new Error('Model exceeds pinned size');
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(staged, { flags: 'wx', mode: 0o600 }), { signal });
      if (item.received !== pin.bytes || hash.digest('hex') !== pin.sha256) throw new Error('Model does not match pin');
      signal.throwIfAborted();
      if (!plainDirectory(directory)) throw new Error('Invalid voice model cache');
      await fs.rename(staged, target);
      statusChecks.delete(pin.id);
    } finally {
      try { if (plainDirectory(directory)) await fs.rm(staged, { force: true }); }
      finally { activeParts.delete(name); }
    }
  }

  return {
    lookup,
    async status() {
      return Promise.all(models.map(async pin => {
        const valid = await installed(pin, { allowCachedStatus: true });
        const item = downloads.get(pin.id);
        return { id: pin.id, label: pin.label, bytes: pin.bytes, installed: valid,
          ...(item && { download: { revision: item.revision, received: Math.min(item.received, pin.bytes), total: pin.bytes } }) };
      }));
    },
    async verifiedFile(id, signal) {
      return await installed(lookup(id), { signal }) ? file(id) : null;
    },
    download(id) {
      const pin = lookup(id);
      if (downloads.has(id)) return;
      const item = { controller: new AbortController(), revision: randomUUID(), received: 0 };
      downloads.set(id, item);
      // The status reconciles to not installed on a failed/cancelled background download.
      item.done = transfer(pin, item).catch(() => {}).finally(() => downloads.delete(id));
    },
    async remove(id, revision) {
      lookup(id);
      const item = downloads.get(id);
      if (revision !== undefined && (!item || revision !== item.revision)) throw voiceError(412, 'download_changed');
      // Cancelling never falls through to deleting a verified installation.
      if (item) {
        item.controller.abort();
        await item.done;
        if (revision !== undefined && await installed(lookup(id))) throw voiceError(412, 'download_changed');
        return;
      }
      if (!plainDirectory(directory)) return;
      await fs.rm(file(id), { force: true });
      statusChecks.delete(id);
    },
    async close() {
      const items = [...downloads.values()];
      for (const item of items) item.controller.abort();
      await Promise.all(items.map(item => item.done));
    },
  };
}
