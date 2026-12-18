import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A permanent empty file holds only OS-managed SQLite locks. Never unlink it,
// or open an existing file via fs while another connection might hold it.
export function tryFileGate(target, checkPath, { create = true } = {}) {
  const directory = path.dirname(target);
  checkPath(directory, create);
  if (create) {
    fs.mkdirSync(directory, { recursive: true });
    checkPath(directory, false);
  }
  checkPath(target, create);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat && create) {
    try { fs.closeSync(fs.openSync(target, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const file = stat ?? fs.lstatSync(target);
  if (!file.isFile() || file.nlink !== 1 || file.size !== 0 ||
    ['-journal', '-wal', '-shm'].some((suffix) => fs.lstatSync(target + suffix, { throwIfNoEntry: false }))) {
    throw Object.assign(Error('Unsafe writer lock artifact'), { status: 409 });
  }
  const db = new DatabaseSync(target, { timeout: 0 });
  try {
    db.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (error.errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
}
