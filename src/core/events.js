import fs from 'node:fs';
import { cleanActivity, createLiveActivity } from './live-activity.js';
import path from 'node:path';
import { initialState, reduce, applyEvent } from './state.js';
import { scanTeamLines } from './journal-file.js';
import { clip, nowIso, withFsRetry, writeFileAtomicSync } from './util.js';

export function newRunId(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  return `run-${stamp}-${Math.random().toString(16).slice(2, 6)}`;
}

/**
 * Appends contract events to hive/events.jsonl and keeps hive/state.json (the fold of those events) in sync.
 * Synchronous on purpose: strict ordering, and the file is always complete after emit() returns.
 */
export class EventRecorder {
  #seq = 0;
  #state = initialState();
  #listeners = new Set();
  #warned = false;
  #damaged = null;

  constructor({ hiveDir, runId = newRunId() }) {
    this.hiveDir = hiveDir;
    this.runId = runId;
    this.eventsFile = path.join(hiveDir, 'events.jsonl');
    this.stateFile = path.join(hiveDir, 'state.json');
  }

  get state() {
    return this.#state;
  }

  get seq() {
    return this.#seq;
  }

  /** Move the previous run's files to hive/runs/<id>/ and start an empty events file. */
  start() {
    fs.mkdirSync(this.hiveDir, { recursive: true });
    archivePreviousRun(this.hiveDir);
    withFsRetry(() => fs.writeFileSync(this.eventsFile, ''));
    // the previous run's thoughts went to its archive; a copy a reader held on to is not this run's
    try { fs.rmSync(path.join(this.hiveDir, 'thoughts.jsonl'), { force: true }); } catch { /* its lines carry their own runId */ }
    this.live = createLiveActivity(this.hiveDir, this.runId);
  }

  /** Reopen an interrupted journal without starting or archiving another run. */
  resume() {
    fs.mkdirSync(this.hiveDir, { recursive: true });
    const restored = withFsRetry(() => {
      let fd;
      try { fd = fs.openSync(this.eventsFile, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0)); }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
      try {
        const { size } = fs.fstatSync(fd);
        const state = initialState();
        let seq = 0, other = false;
        const end = scanTeamLines(fd, size, 0, event => {
          if (event.runId !== this.runId) { other = true; return; }
          if (!Number.isSafeInteger(event.seq) || event.seq <= seq) throw Error('Interrupted journal identity or sequence does not match');
          seq = event.seq;
          applyEvent(state, event);
        });
        if (!seq) return null;
        if (other || fs.fstatSync(fd).size !== size) throw Error('Interrupted journal identity or sequence does not match');
        // Keep every byte of the valid prefix on disk, even during repair.
        if (end < size) fs.ftruncateSync(fd, end);
        return { seq, state };
      } finally { fs.closeSync(fd); }
    });
    if (!restored) this.start();
    else {
      this.#seq = restored.seq;
      this.#state = restored.state;
      this.live = createLiveActivity(this.hiveDir, this.runId);
    }
    return this;
  }

  persist() {
    writeFileAtomicSync(this.stateFile, `${JSON.stringify(this.#state, null, 2)}\n`);
  }

  subscribe(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  emit(type, fields = {}) {
    if (this.#damaged) throw this.#damaged;
    if (type === 'hive_write') fields = { ...fields, summary: clip(fields.summary, 140) };
    if (type === 'agent_tool') fields = { ...fields, detail: clip(cleanActivity(fields.detail), 140), targetFile: fields.targetFile ? clip(cleanActivity(fields.targetFile), 240) : null, command: fields.command ? clip(cleanActivity(fields.command), 240) : null };
    if (type === 'agent_finished') this.live?.remove(fields.instanceId ?? fields.agent);
    if (type === 'run_finished') (this.live ?? createLiveActivity(this.hiveDir, this.runId)).close();
    const event = { v: 1, seq: this.#seq + 1, ts: nowIso(), runId: this.runId, type, ...fields };
    const line = JSON.stringify(event).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    // The run lease permits one writer. Roll back a short append before
    // retrying so a torn line cannot consume the next event.
    const fd = withFsRetry(() => fs.openSync(this.eventsFile, fs.constants.O_APPEND | fs.constants.O_CREAT |
      fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0)));
    try {
      const start = fs.fstatSync(fd).size;
      withFsRetry(() => {
        try { fs.appendFileSync(fd, line + '\n'); }
        catch (error) {
          try {
            if (fs.fstatSync(fd).size !== start) withFsRetry(() => fs.ftruncateSync(fd, start));
          } catch (repair) {
            // A retry over an unknown prefix can swallow a later event.
            // Stop this writer until a fresh recorder reopens the journal.
            this.#damaged = new AggregateError([error, repair], 'Event journal rollback failed. Reopen for recovery.', { cause: error });
            throw this.#damaged;
          }
          throw error;
        }
      });
      this.#seq++;
    } finally { fs.closeSync(fd); }
    this.#state = reduce(this.#state, event);
    this.#writeState();
    for (const fn of this.#listeners) {
      try {
        fn(event, this.#state);
      } catch {
        // a broken listener must never break the run
      }
    }
    return event;
  }

  #writeState() {
    try {
      writeFileAtomicSync(this.stateFile, `${JSON.stringify(this.#state, null, 2)}\n`);
    } catch (err) {
      if (!this.#warned) {
        this.#warned = true;
        process.stderr.write(`scranton: could not write state.json (${err.code ?? err.message}); continuing\n`);
      }
    }
  }
}

function previousRunId(hiveDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(hiveDir, 'state.json'), 'utf8'));
    if (state?.runId) return String(state.runId);
  } catch {
    // fall through to the events file
  }
  try {
    const fd = fs.openSync(path.join(hiveDir, 'events.jsonl'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let id;
    try {
      scanTeamLines(fd, fs.fstatSync(fd).size, 0, event => { id = event.runId; return false; });
    } finally { fs.closeSync(fd); }
    if (id) return String(id);
  } catch {
    // unknown
  }
  return null;
}

function archivePreviousRun(hiveDir) {
  const files = ['events.jsonl', 'state.json'].map((f) => path.join(hiveDir, f)).filter((f) => fs.existsSync(f));
  if (files.length === 0) return;
  const hasContent = files.some((f) => fs.statSync(f).size > 0);
  if (!hasContent) return;
  // what the run's models thought goes with its journal
  const thoughts = path.join(hiveDir, 'thoughts.jsonl');
  if (fs.existsSync(thoughts)) files.push(thoughts);
  const id = previousRunId(hiveDir) ?? `unknown-${Date.now()}`;
  let dest = path.join(hiveDir, 'runs', id);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(hiveDir, 'runs', `${id}-${n}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const file of files) {
    const target = path.join(dest, path.basename(file));
    try {
      withFsRetry(() => fs.renameSync(file, target));
    } catch {
      // a reader holds the file: copy it and truncate in place instead
      fs.copyFileSync(file, target);
      fs.writeFileSync(file, '');
    }
  }
}
