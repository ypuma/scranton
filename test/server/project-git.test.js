import '../core/isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../core/helpers.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

test('Git HTTP actions require local control and resolve only the registered project', async (t) => {
  const root = tempDir(t, 'http-', '.scratch/project-git'), workspace = path.join(root, 'work'), dataDir = path.join(root, 'data');
  await fs.mkdir(workspace);
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Repo', workspace });
  const control = { auth: { listAccounts: () => [], close() {} }, modelWindows: { warm() {} } };
  const server = await startVisualizerServer({ dataDir, publicDir: root, port: 0, control });
  t.after(() => server.close());
  const route = (id = project.id) => server.url + '/api/projects/' + id + '/git';
  const headers = { 'x-scranton-client': '1', 'content-type': 'application/json' };
  const post = (body, extra = {}, id) => fetch(route(id), { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await post({ action: 'init' }, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post({ action: 'init' }, { 'x-scranton-client': '0' })).status, 403);
  assert.equal((await post({ action: 'init', workspace: root })).status, 400);
  assert.equal((await post({ action: 'init' }, {}, 'tasks')).status, 400);
  assert.deepEqual(await (await post({ action: 'status' })).json(), { repository: false });
  assert.equal((await post({ action: 'init' })).status, 200);
  await fs.writeFile(path.join(workspace, 'note'), 'staged through the API');
  assert.equal((await post({ action: 'stage', args: ['note'] })).status, 200);
  const status = await (await post({ action: 'status' })).json();
  assert.deepEqual(status.files, [{ index: 'A', worktree: ' ', path: 'note' }]);
  assert.match(status.snapshot, /^[0-9a-f]{64}$/);
  const review = await (await post({ action: 'diff', args: ['staged', 'note'] })).json();
  assert.equal(review.snapshot, status.snapshot);
  assert.match(review.text, /staged through the API/);
  await fs.writeFile(path.join(workspace, 'note'), 'changed after review');
  const working = await (await post({ action: 'diff', args: ['unstaged', 'note'] })).json();
  assert.match(working.text, /\+changed after review/);
  assert.equal((await post({ action: 'stage', args: ['note'] })).status, 200);
  const stale = await post({ action: 'commit', args: ['must not commit', status.snapshot] });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /changed/i);
  assert.equal((await (await post({ action: 'log' })).json()).commits.length, 0);
  assert.equal((await post({ action: 'commit', args: ['ignored', 'bad'] })).status, 400);
  assert.equal((await post({ action: 'diff', args: ['untracked', '.git/config'] })).status, 400);
  assert.equal((await post({ action: 'reset', args: ['--hard'] })).status, 400);
  assert.equal((await post({ action: 'stage', args: ['../elsewhere'] })).status, 400);
  assert.deepEqual(registry.listChats(project.id), []);
});

test('closing a Git read cancels the command that belongs to the disconnected client', { skip: process.platform === 'win32' }, async t => {
  const root = tempDir(t, 'cancel-', '.scratch/project-git'), workspace = path.join(root, 'work'), dataDir = path.join(root, 'data');
  const bin = path.join(root, 'bin'), marker = path.join(workspace, 'started');
  await fs.mkdir(workspace); await fs.mkdir(bin);
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Repo', workspace });
  const control = { auth: { listAccounts: () => [], close() {} }, modelWindows: { warm() {} } };
  const server = await startVisualizerServer({ dataDir, publicDir: root, port: 0, control });
  t.after(() => server.close());
  const route = server.url + '/api/projects/' + project.id + '/git';
  const headers = { 'x-scranton-client': '1', 'content-type': 'application/json' };
  const post = (action, signal) => fetch(route, { method: 'POST', headers, body: JSON.stringify({ action }), signal });
  assert.equal((await post('init')).status, 200);
  await fs.writeFile(path.join(bin, 'git'), '#!/bin/sh\necho "$$" > started\nexec sleep 5\n', { mode: 0o700 });
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  process.env.PATH = bin + ':' + previous;
  const abort = new AbortController();
  const response = post('status', abort.signal).catch(e => e);
  for (let i = 0; i < 100 && !await fs.stat(marker).catch(() => null); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const pid = Number(await fs.readFile(marker, 'utf8'));
  assert.ok(pid > 1);
  abort.abort();
  assert.equal((await response).name, 'AbortError');
  for (let i = 0; i < 90; i++) {
    try { process.kill(pid, 0); }
    catch (err) { assert.equal(err.code, 'ESRCH'); return; }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail('Git command remained alive after closing review');
});
