import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tempDir } from './helpers.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the skill learner stops when its supervisor process is SIGKILLed (parent guard)', { skip: process.platform === 'win32' && 'POSIX signals' }, async (t) => {
  const dir = tempDir(t, 'learner-guard-'), pidFile = path.join(dir, 'learner.pid');
  for (const name of ['creds', 'pi', 'tmp']) fs.mkdirSync(path.join(dir, name));
  const env = { ...process.env, GUARD_TEST_DIR: dir, SCRANTON_CREDENTIALS_DIR: path.join(dir, 'creds'), PI_CODING_AGENT_DIR: path.join(dir, 'pi'),
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]), SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(dir, 'workspaces'),
    FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SLOW_MS: '0', FAKE_PIPELINE_SKILLS_SLOW_MS: '30000', FAKE_PIPELINE_SKILLS_PID_FILE: pidFile,
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp') };
  const child = spawn(process.execPath, [path.resolve('test/core/fixtures/learner-orphan-driver.js')], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let pid = null;
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    // The learner runs in its own process group; never leave it behind, even when the assertion fails.
    if (pid && alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } }
  });
  let out = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`driver did not start learning: ${out}${err}`)), 30000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('LEARNING')) { clearTimeout(timer); resolve(); } });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`driver exited: ${out}${err}`)); });
  });
  for (let i = 0; i < 200 && !pid; i++) { try { pid = Number(fs.readFileSync(pidFile, 'utf8')) || null; } catch {} if (!pid) await sleep(25); }
  assert.ok(pid && alive(pid), 'the fake learner runs');
  child.kill('SIGKILL');
  await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await sleep(25);
  assert.equal(alive(pid), false, 'the learner must not outlive its supervisor');
});
