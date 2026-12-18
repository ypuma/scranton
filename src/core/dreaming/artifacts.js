import fs from 'node:fs';

const invalid = () => { throw Object.assign(Error('Invalid dreaming artifact'), { status: 409 }); };
const regular = (stat, links) => stat.isFile() && stat.nlink === links;

// Callers check all ancestors. Bound the allocation and the actual reads, even
// if a live journal grows after the size check. Charge failed decodes too.
export function readRegular(target, max, { budget, links = 1, stable = false } = {}) {
  const before = fs.lstatSync(target);
  if (!regular(before, links) || before.size > max || (budget && before.size > budget.bytes)) invalid();
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!regular(stat, links) || stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) invalid();
    if (budget) budget.bytes -= stat.size;
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) invalid();
      offset += n;
    }
    // A concurrent atomic state commit may legitimately unlink this descriptor.
    // Source proofs, in contrast, must still describe the file at this path.
    const end = stable ? fs.lstatSync(target) : fs.fstatSync(fd);
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs ||
        (stable && (!regular(end, links) || end.dev !== stat.dev || end.ino !== stat.ino || end.ctimeMs !== stat.ctimeMs))) invalid();
    return bytes;
  } finally { fs.closeSync(fd); }
}
