// Filesystem fixture for the private Python allocation record. Test runs only.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export function fakeAllocation(runDir, root, slot = 'main', { proof = true } = {}) {
  const identity = file => {
    const stat = fs.lstatSync(file, { bigint: true });
    const data = { dev: String(stat.dev), ino: String(stat.ino) };
    if (stat.isFile()) data.sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return data;
  };
  const id = path.basename(runDir);
  const marker = path.join(root, '.scranton-sandbox-owned');
  const sibling = path.join(path.dirname(root), '.scranton-sandbox-allocation-' + path.basename(root) + '.json');
  fs.writeFileSync(marker, randomBytes(16), { flag: 'wx' });
  if (proof && !fs.existsSync(sibling)) fs.writeFileSync(sibling, '{}', { flag: 'wx' });
  const dir = path.join(runDir, 'allocations');
  fs.mkdirSync(dir, { recursive: true });
  const receipt = path.join(dir, slot + '.json');
  fs.writeFileSync(receipt, JSON.stringify({
    schema: 1, run: id, slot, path: root, nonce: randomBytes(16).toString('hex'),
    root: identity(root), marker: identity(marker), proof: proof ? identity(sibling) : null,
  }), { flag: 'wx' });
  return { receipt, root, marker, sibling };
}
