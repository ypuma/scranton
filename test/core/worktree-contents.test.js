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

test('only net integrated paths survive, including shell renames, deletions and mode changes', () => {
  const entry = (text, mode = '100644') => ({ mode, data: Buffer.from(text) });
  const manager = Object.create(WorktreeManager.prototype);
  assert.equal(manager.integrationSummary(), null, 'initialization had not completed');
  manager.initial = new Map([['old', entry('x')], ['keep', entry('original')], ['script', entry('#')], ['obsolete',entry('test')]]);
  manager.snapshots = new Map([['failed', { entries: new Map([['private',entry('z')]]) }]]);
  manager.integrated = new Map([['new',entry('x')], ['keep',entry('original')], ['script',entry('#','100755')]]);
  assert.deepEqual(manager.integrationSummary(), { total: 4, paths: ['new','obsolete','old','script'] });
  manager.integrated = new Map(manager.initial);
  assert.deepEqual(manager.integrationSummary(), { total: 0, paths: [] });
  const many = Array.from({ length: 41 }, (_, i) => 'path-' + i);
  for (const name of many) manager.integrated.set(name, entry('x'));
  manager.integrated.set('x'.repeat(241), entry('long'));
  assert.deepEqual(manager.integrationSummary(), { total: 42, paths: many.sort().slice(0,30) });
});

test('integrated change evidence and conversation pointers preserve dotted routes but reject traversal segments', async () => {
  const { relativeFile } = await import('../../src/core/context/turns.js');
  const { projectChanges } = await import('../../visualizer/public/js/project-changes.js');
  const paths = ['a..b.txt', 'app/[...slug]/page.tsx', 'src/[[...options]]/index.ts'];
  const unsafe = ['../x', 'a/../x', 'a\\..\\x', 'a/..', 'a/.. /x', 'a/.../x', '..\\x', 'C:x', '/x', '\\x', 'a/\u0001b', 'a/\u2028b'];
  const manager = Object.create(WorktreeManager.prototype);
  manager.initial = new Map();
  manager.integrated = new Map(paths.map(name => [name, { mode: '100644', data: Buffer.from('new') }]));
  assert.deepEqual(manager.integrationSummary(), { total: paths.length, paths });
  const total = paths.length + unsafe.length;
  assert.deepEqual(projectChanges({ total, paths: [...unsafe, ...paths] }), { total, paths });
  for (const name of paths) assert.equal(relativeFile(name.replaceAll('/', '\\')), name);
  for (const name of unsafe) assert.equal(relativeFile(name), null, JSON.stringify(name));
});
