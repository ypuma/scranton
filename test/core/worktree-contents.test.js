import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorktreeManager } from '../../src/core/worktree.js';

test('changed contents are bounded per file and in total, and mark deletions and binaries', () => {
  const entry = (text) => ({ mode: '100644', data: Buffer.from(text) });
  const manager = Object.create(WorktreeManager.prototype);
  manager.snapshots = new Map([['m1', {
    baseline: new Map([['kept.txt', entry('same')], ['changed.txt', entry('old')], ['gone.txt', entry('bye')]]),
    entries: new Map([['kept.txt', entry('same')], ['changed.txt', entry('x'.repeat(5000))], ['new.txt', entry('y'.repeat(5000))], ['bin.dat', { mode: '100644', data: Buffer.from([0, 1, 2]) }]])
  }]]);
  const contents = manager.changedContents({ milestoneId: 'm1', perFile: 4000, total: 6000 });
  assert.deepEqual(contents.map((c) => [c.path, c.status, c.text?.length ?? null, c.truncated, Boolean(c.binary)]), [
    ['bin.dat', 'added', null, false, true],
    ['changed.txt', 'modified', 4000, true, false],
    ['gone.txt', 'deleted', null, false, false],
    ['new.txt', 'added', 2000, true, false]]);
  assert.equal(manager.changedContents({ milestoneId: 'unknown' }), null);
});
