// Read the engine's private allocations/<slot>.json. Construct all candidates
// from the configured root and the enumerated run, never from a saved path.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readPipelineRecord } from './pipeline-metadata.js';
import { sameFileIdentity } from './context/file-identity.js';

const changed = () => Object.assign(Error('Pipeline workspace ownership changed'), { status: 409 });

function inspect(file, observe, directory = false, workspace = false) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  observe?.(file, { kind: workspace ? 'workspace' : 'file', before: info });
  if (!info) return null;
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) ||
      fs.realpathSync.native(file) !== file) throw changed();
  return info;
}

function matches(info, saved) {
  return info && saved && saved.dev === String(info.dev) && saved.ino === String(info.ino);
}

function sameFile(file, saved, observe) {
  const stat = inspect(file, observe);
  if (!matches(stat, saved) || stat.size > 4096n) return false;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const data = Buffer.alloc(Number(stat.size));
    return sameFileIdentity(stat, fs.fstatSync(fd, { bigint: true })) &&
      fs.readSync(fd, data, 0, data.length, 0) === data.length &&
      sameFileIdentity(stat, fs.lstatSync(file, { bigint: true })) &&
      createHash('sha256').update(data).digest('hex') === saved.sha256;
  } finally { fs.closeSync(fd); }
}

// Retain only the verified identifiers. Do not copy arbitrary fields or
// content from a private allocation record into a removal receipt.
function fingerprint(saved) {
  if (saved) return { dev: saved.dev, ino: saved.ino, sha256: saved.sha256 };
}

// A verified folder can wait in a queue. Its marker and sibling proof must
// still match before the rename, even if its inode has not changed.
export function checkAllocation(file, directory, ownership, claiming = false) {
  if (!ownership) return true;
  if (!directory) return sameFile(file, ownership.proof);
  if (claiming && ownership.proof && !sameFile(ownership.sibling, ownership.proof)) return false;
  const marker = path.join(file, '.scranton-sandbox-owned');
  return ownership.marker ? sameFile(marker, ownership.marker) : !inspect(marker);
}

export function allocationSlots(directory, observe) {
  const slots = ['main'];
  const before = inspect(directory, null, true);
  if (before) for (const name of fs.readdirSync(directory)) {
    if (/^(probe|l[0-9]+-[0-9]+)\.json$/.test(name)) slots.push(name.slice(0, -5));
  }
  slots.sort();
  observe?.(directory, { kind: 'slots', before: before ?? undefined, slots: slots.join('/') });
  return slots;
}

export function allocationTargets(dir, base, configured, id, observe) {
  const directory = path.join(dir, 'allocations');
  const slots = allocationSlots(directory, observe);
  const targets = [];
  for (const slot of slots) {
    const name = slot === 'main' ? id : id + '-' + slot;
    const source = path.join(base, name);
    const proof = path.join(base, '.scranton-sandbox-allocation-' + name + '.json');
    const file = path.join(directory, slot + '.json');
    const root = inspect(source, observe, true, true);
    const sibling = inspect(proof, observe);
    const record = inspect(file, observe);
    if (record && record.size > 16384n) throw changed();
    const saved = record && readPipelineRecord(file, record);
    const bound = saved?.schema === 1 && saved.run === id && saved.slot === slot &&
      typeof saved.nonce === 'string' && /^[a-f0-9]{32}$/.test(saved.nonce) &&
      [source, path.join(configured, name)].includes(saved.path);
    const ownsProof = bound && (!saved.proof || sameFile(proof, saved.proof, observe));
    const owned = ownsProof && matches(root, saved.root) && sameFile(path.join(source, '.scranton-sandbox-owned'), saved.marker, observe);
    // Previous installations cannot prove the identity of a changed external
    // folder. Keep it and report partial cleanup instead of assuming ownership.
    const add = (file, info, directory, accepted, requires, hasMarker = true) => targets.push({
      source: file, directory, external: true, retain: !accepted, requires,
      ownership: accepted ? {
        marker: directory && hasMarker ? fingerprint(saved.marker) : undefined,
        proof: ownsProof ? fingerprint(saved.proof) : undefined,
        sibling: directory && ownsProof && saved.proof ? proof : undefined,
      } : undefined,
      expected: [info.dev, info.ino, info.birthtimeNs].join('/'),
    });
    if (root) add(source, root, true, owned);
    let prerequisite = source;
    let canRemoveProof = !root || owned;
    if (bound && !owned) {
      // The Python owner renames the tree before recursive cleanup. Its
      // receipt survives removal of the inner marker until the very end.
      const claimed = path.join(base, '.scranton-removed-' + saved.nonce);
      const pending = inspect(claimed, observe, true, true);
      if (pending) {
        const marker = path.join(claimed, '.scranton-sandbox-owned');
        const present = inspect(marker, observe);
        const verified = matches(pending, saved.root) &&
          (!present || sameFile(marker, saved.marker, observe));
        add(claimed, pending, true, verified, undefined, Boolean(present));
        prerequisite = claimed;
        canRemoveProof &&= verified;
      }
    }
    if (sibling) add(proof, sibling, false, ownsProof && saved.proof && canRemoveProof, prerequisite);
  }
  return targets;
}
