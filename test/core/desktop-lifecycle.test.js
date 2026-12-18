import './isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { tempDir } from './helpers.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';
import { checkUpgrade, probeProject, sidecarPid } from '../../scripts/desktop-package-smoke.mjs';

test('desktop smoke recognizes a bundled Node process named MainThread and ignores unrelated listeners', () => {
  const processes = '  7   1 scranton-desktop\n  8  19 scranton-node\n  9   7 scranton-node\n 10   7 WebKitNetworkPr\n 11   7 MainThread\n';
  const bin = path.resolve('app image', 'usr', 'bin');
  const actual = { 7: path.join(bin, 'scranton-desktop'), 8: path.join(bin, 'scranton-node'),
    9: path.resolve('different', 'scranton-node'), 11: path.join(bin, 'scranton-node') };
  assert.equal(sidecarPid(7, processes, pid => actual[pid]), 11);
  delete actual[11];
  assert.equal(sidecarPid(7, processes, pid => actual[pid]), undefined);
  delete actual[7];
  assert.equal(sidecarPid(7, processes, pid => actual[pid]), undefined);
});

test('macOS uses the direct child and handles an application path containing spaces', () => {
  assert.equal(sidecarPid(7, '  8  1 scranton-node\n  9  7 /Applications/Test Apps/Scranton.app/Contents/MacOS/scranton-node', null), 9);
  assert.equal(sidecarPid(7, '  9  7 scranton-node-helper', null), undefined);
});

test('a same-version restart or downgrade cannot count as a package upgrade', () => {
  checkUpgrade('0.9.9', '0.10.0');
  checkUpgrade('1.0.1', '1.0.2');
  for (const version of ['1.0.1', '1.0.0', '0.11.0', '1.2', '1.1.1-dev']) {
    assert.throws(() => checkUpgrade('1.0.1', version));
  }
});

test('the packaged project check requires a fresh home, a real successful run, delivered tests and unchanged files after restart', async t => {
  const root = tempDir(t, 'smoke-', '.scratch/desktop-upgrade');
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  process.env.SCRANTON_FAKE_MODE = '1';
  process.env.SCRANTON_FAKE_SCENARIO = 'happy';
  const env = { ...process.env, HOME: home, XDG_DATA_HOME: path.join(root, 'data') };
  delete env.NODE_TEST_CONTEXT;
  const start = () => startVisualizerServer({ port: 0, dataDir: env.XDG_DATA_HOME, publicDir: root,
    projectsRoot: path.join(home, 'Documents', 'Scranton', 'projects'),
    control: { auth: { listAccounts: () => [], close() {} }, modelWindows: { warm() {} } } });
  let server = await start();
  try {
    await assert.rejects(probeProject(server.url, process.execPath, { ...env, HOME: root }), /isolated home/);
    const receipt = await probeProject(server.url, process.execPath, env);
    await server.close();
    server = await start();
    await assert.rejects(probeProject(server.url, process.execPath, env), /fresh profile/);
    assert.deepEqual(await probeProject(server.url, process.execPath, env, receipt), receipt);
    await assert.rejects(probeProject(server.url, process.execPath, env, { ...receipt, run: 'other' }), /Run history/);
    const project = path.join(home, 'desktop-project');
    assert.equal(receipt.delivery, 'sample');
    assert.deepEqual(await fs.readdir(project), []);
    const sample = path.join(env.XDG_DATA_HOME, 'projects', receipt.project, 'chats', receipt.chat, 'demo-' + receipt.run);
    const readme = path.join(sample, 'README.md');
    const before = await fs.readFile(readme);
    await fs.appendFile(readme, 'Later edit');
    await assert.rejects(probeProject(server.url, process.execPath, env, receipt), /project files changed/);
    await fs.writeFile(readme, before);
    await fs.writeFile(path.join(project, 'todo.js'), 'Unexpected project edit');
    await assert.rejects(probeProject(server.url, process.execPath, env, receipt), /registered project/);
    // Pre-isolation desktops wrote directly into the project. Verify that layout on upgrade only.
    await fs.cp(sample, project, { recursive: true, force: true });
    const legacy = { ...receipt, delivery: 'project' };
    await assert.rejects(probeProject(server.url, process.execPath, env, legacy), /Unexpected sample/);
    await fs.rename(sample, path.join(root, 'sample-copy'));
    await assert.rejects(probeProject(server.url, process.execPath, env, receipt), /registered project/);
    assert.deepEqual(await probeProject(server.url, process.execPath, env, legacy), legacy);
    await fs.appendFile(path.join(project, 'todo.js'), 'Later edit');
    await assert.rejects(probeProject(server.url, process.execPath, env, legacy), /project files changed/);
  } finally { await server.close(); }
});
