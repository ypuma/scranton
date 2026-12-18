// The gate digest commits to the evidence as well as the change. Verify the
// raw artifact on one descriptor before redacting or clipping its preview.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { maskValues } from './diagnostic-secrets.js';
import { savedMasks, savedProjection } from './pipeline-privacy.js';
import { pipelineView, publicRecord } from './pipeline-records.js';

const limit = 1024 * 1024;
const maxPatch = 8_000_000; // tools/git.py rejects a longer diff
const files = { plan: 'artifacts/plan.json', diff: 'delivery/candidate.diff', report: 'delivery/report.md', 'report-json': 'delivery/report.json' };
const failure = (status, message) => Object.assign(new Error(message), { status });
const changed = () => failure(409, 'Pipeline artifact changed. Reload the current review.');
const forbidden = () => failure(403, 'Forbidden Pipeline artifact path');
const missing = () => failure(404, 'Pipeline artifact not found');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const utf8Prefix = bytes => new StringDecoder('utf8').write(bytes.subarray(0, limit));

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

async function readFile(file, runDir, relative, { keep, hash, maximum = Infinity }) {
  // Do not open a link, a second name for a file or a stream as an artifact.
  const pathInRun = path.join(fs.realpathSync.native(runDir), relative);
  const identity = async () => {
    const stat = await fs.promises.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync.native(file) !== pathInRun) throw forbidden();
    return stat;
  };
  let handle;
  try {
    const before = await identity();
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    handle = await fs.promises.open(file, flags);
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(before, opened)) throw changed();
    if (opened.size > maximum) throw failure(413, 'Pipeline artifact is too large');
    const size = Number(opened.size);
    const bytes = Buffer.allocUnsafe(Math.min(keep, size));
    const sum = hash && createHash('sha256');
    const length = sum ? size : bytes.length;
    const tail = length > bytes.length && Buffer.allocUnsafe(Math.min(256 * 1024, length - bytes.length));
    for (let pos = 0; pos < length;) {
      const buf = pos < bytes.length ? bytes.subarray(pos) : tail;
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, length - pos), pos);
      if (!bytesRead) throw changed();
      if (sum) sum.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    if (sum && sum.digest('hex') !== hash) throw changed();
    if (!sameFile(opened, await identity())) throw changed();
    return { bytes, size };
  } catch (error) {
    if (error.status) throw error;
    if (error.code === 'ELOOP') throw forbidden();
    throw missing();
  } finally { await handle?.close(); }
}

function patchPath(runDir, status) {
  const hint = status?.artifacts?.diff;
  if (typeof hint !== 'string' || !hint) throw missing();
  const relative = ['cancelled', 'failed', 'rejected'].includes(status.status) ? 'delivery/partial.diff' : files.diff;
  // Paths in public status are for display. A masked path never participates
  // in resolution. Unmasked legacy references must match the canonical file.
  if (!hint.includes('[REDACTED]') && path.resolve(runDir, hint) !== path.resolve(runDir, relative)
      && path.resolve(runDir, hint) !== path.resolve(fs.realpathSync.native(runDir), relative)) throw forbidden();
  return relative;
}

function extraBytes(secrets) {
  let extra = 0;
  for (const key of secrets) extra = Math.max(extra, Buffer.byteLength(key) - 1);
  return extra;
}

export function pipelineArtifacts({ dir, safe, readStatus, secrets }) {
  async function inspectPlan(runDir, gate) {
    if (!digest(gate.digest)) return { plan: null, planError: 'changed' };
    try {
      const file = safe(runDir, files.plan);
      const { bytes } = await readFile(file, runDir, files.plan,
        { keep: limit, maximum: limit, hash: gate.digest });
      const plan = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return { plan: null, planError: 'unavailable' };
      const display = savedProjection(file, bytes, plan);
      return { plan: display, planMasked: display !== plan && JSON.stringify(display) !== JSON.stringify(plan) };
    } catch (error) {
      return { plan: null, planError: error.status === 413 ? 'too_large' : error.status === 409 ? 'changed' : 'unavailable' };
    }
  }

  async function artifact(chat, id, name) {
    if (!Object.hasOwn(files, name)) throw failure(404, 'Unknown Pipeline artifact');
    const runDir = dir(chat, id);
    const status = name === 'diff' ? readStatus(runDir) : null;
    const relative = name === 'diff' ? patchPath(runDir, status) : files[name];
    const gate = status?.pending?.gate === 'delivery' ? status.pending : null;
    const hash = status?.delivery?.diff_sha256;
    if (status && status.run_id !== id) throw forbidden();
    if (gate && (!digest(hash) || !digest(gate.digest)) || hash && !digest(hash)) throw changed();
    const file = safe(runDir, relative);
    const raw = name === 'plan' || name === 'diff';
    const masked = raw && fs.lstatSync(file + '.masks', { throwIfNoEntry: false });
    // Match a marker against the whole artifact, even for a clipped preview.
    const keep = masked ? maxPatch : limit + extraBytes(secrets);
    const { bytes, size } = await readFile(file, runDir, relative,
      { keep, hash, maximum: status || masked ? maxPatch : Infinity });
    if (status) {
      const now = readStatus(runDir);
      if (now?.run_id !== id || now.status !== status.status || now.delivery?.diff_sha256 !== hash
          || now.pending?.gate !== status.pending?.gate || now.pending?.digest !== status.pending?.digest
          || now.artifacts?.diff !== status.artifacts.diff) throw changed();
    }
    // A concurrent launch can add a longer credential while the file is in flight.
    if (bytes.length < Math.min(size, limit + extraBytes(secrets))) throw changed();
    const text = bytes.toString('utf8');
    const end = size > limit ? utf8Prefix(bytes).length : text.length;
    const saved = raw ? savedMasks(file, bytes) : new Set();
    const values = saved.size ? new Set([...secrets, ...saved]) : secrets;
    let shown;
    if (name === 'plan' && saved.size) {
      const plan = JSON.parse(text);
      const display = publicRecord(plan, value => maskValues(value, values, '[REDACTED]'), values, pipelineView.plan);
      shown = JSON.stringify(display);
    } else {
      shown = maskValues(text, values, '[REDACTED]', 0, end);
    }
    const clipped = Buffer.byteLength(shown) > limit;
    return {
      name, content: clipped ? utf8Prefix(Buffer.from(shown)) : shown, masked: shown !== text.slice(0, end),
      truncated: size > limit || clipped, ...(gate && { gateDigest: gate.digest }),
    };
  }
  return { artifact, inspectPlan };
}
