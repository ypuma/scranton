// Local desktop preferences share the registry directory, not the projects file.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from '../core/util.js';
import { runChoice, validLayout } from '../../visualizer/public/js/layout-data.js';

const MAX_FOLDS = 96;
const MAX_BYTES = 192 * 1024;
const invalid = () => Object.assign(new Error('Invalid layout preference'), { status: 400 });

function load(file) {
  try {
    const meta = fs.lstatSync(file);
    if (!meta.isFile() || meta.size > MAX_BYTES) return {};
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved?.version !== 1 || !saved.entries || typeof saved.entries !== 'object') return {};
    return Object.fromEntries(Object.entries(saved.entries).filter(([k, v]) => validLayout(k, v)));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
    throw error;
  }
}

export function desktopLayout(registry, patch) {
  const file = path.join(registry.dataDir, 'desktop-layout.json');
  if (patch === undefined) return { entries: load(file) };
  const updates = Object.entries(patch);
  if (!updates.length || updates.length > 32 || updates.some(([k, v]) => !validLayout(k, v))) throw invalid();
  return registry.locked(() => {
    const entries = load(file);
    for (const [k, v] of updates) {
      delete entries[k];
      entries[k] = v;
    }
    // Evict old per-run disclosure choices only. Never let a long history
    // displace appearance, column widths or the global module order.
    const recent = Object.keys(entries).filter(runChoice);
    while (recent.length > MAX_FOLDS) delete entries[recent.shift()];
    let data = JSON.stringify({ version: 1, entries });
    if (Buffer.byteLength(data) > MAX_BYTES) {
      let size = Buffer.byteLength(data);
      for (const key of recent) {
        size -= Buffer.byteLength(JSON.stringify({ [key]: entries[key] })) - 1;
        delete entries[key];
        if (size <= MAX_BYTES) break;
      }
      data = JSON.stringify({ version: 1, entries });
      if (Buffer.byteLength(data) > MAX_BYTES) throw invalid();
    }
    writeFileAtomicSync(file, data);
    return { ok: true };
  });
}
