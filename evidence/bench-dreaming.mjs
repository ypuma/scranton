// Time the disabled scheduler check and signal-before-launch in isolation.
// Optionally pass an earlier source root to alternate it with this build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const base = resolve('.scratch/dreaming-benchmark');
fs.mkdirSync(base, { recursive: true });
const folder = fs.mkdtempSync(join(base, 'fixture-'));
const roots = process.argv.slice(2);
if (!roots.length) roots.push('.');
const samples = Number(process.env.SAMPLES || 7);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 101);
const median = (data) => data.toSorted((a, b) => a - b)[Math.floor(data.length / 2)];

try {
  const sources = await Promise.all(roots.map((root) => import(pathToFileURL(resolve(root, 'src/core/projects.js')))));
  for (const chats of [16, 128, 1000]) {
    const dataDir = join(folder, String(chats)), workspace = join(folder, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const registry = sources[0].createProjectRegistry({ dataDir });
    const project = registry.addProject({ name: 'Measurements', workspace });
    const chat = registry.createChat(project.id);
    for (let i = 1; i < chats; i++) {
      const id = randomUUID(), root = join(dataDir, 'projects', project.id, 'chats', id);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(join(root, 'chat.json'), JSON.stringify({ ...chat, id, hiveDir: join(root, 'hive') }));
    }
    const builds = sources.map(({ createProjectRegistry }, index) => {
      const projectStore = createProjectRegistry({ dataDir });
      assert.equal(projectStore.listChats(project.id).length, chats);
      const dream = projectStore.dreaming(project.id, { isBusy: () => projectStore.listChats(project.id).some((c) => c.error) });
      return { index, dream, timer: [], launch: [], reads: {} };
    });
    let count = 0;
    const original = {};
    for (const k of ['lstatSync', 'statSync', 'readFileSync', 'openSync', 'realpathSync', 'existsSync']) {
      const fn = original[k] = fs[k];
      fs[k] = Object.assign(function (...args) { count++; return fn.apply(this, args); }, fn);
    }
    try {
      for (let i = 0; i <= samples; i++) {
        for (const item of i % 2 ? builds.toReversed() : builds) {
          const { dream } = item;
          for (const kind of ['timer', 'launch']) {
            count = 0;
            const start = performance.now();
            const value = kind === 'timer' ? dream.schedule?.() ?? dream.status()
              : dream.interruptForRun ? dream.interruptForRun() : dream.cancelReflection();
            const duration = performance.now() - start;
            if (kind === 'timer') assert.equal(value.enabled, false);
            if (value?.state) assert.equal(value.state, 'idle');
            if (i) item[kind].push(duration);
            item.reads[kind] = count;
          }
        }
      }
    } finally { Object.assign(fs, original); }
    for (const { index, timer, launch, reads, dream } of builds) {
      await dream.close();
      console.log(JSON.stringify({ index, chats, samples, reads, timerMs: median(timer), launchMs: median(launch) }));
    }
  }
} finally { fs.rmSync(folder, { recursive: true, force: true }); }
