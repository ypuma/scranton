import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { encode, decode, pause, terminal, workflowPrefixes, errorData, revive, retryOptions, timeoutMS, offsetValue, guardedStep, removeStepMarker, markerSweep, retentionOptions } from './shared.js';

export class SQLiteClient {
  constructor(config) {
    if (!config.databasePath) throw new Error('databasePath is required');
    mkdirSync(dirname(config.databasePath), { recursive: true });
    this.db = new DatabaseSync(config.databasePath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, args BLOB NOT NULL, executor TEXT NOT NULL,
        version TEXT NOT NULL, status TEXT NOT NULL, output BLOB, error BLOB);
      CREATE INDEX IF NOT EXISTS workflow_status ON workflows(id,status);
      CREATE INDEX IF NOT EXISTS workflow_executor ON workflows(executor);
      CREATE INDEX IF NOT EXISTS workflow_pending ON workflows(status) WHERE status='PENDING';
      CREATE TABLE IF NOT EXISTS operations (
        workflow TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
        output BLOB, error BLOB, PRIMARY KEY(workflow, position));
      CREATE TABLE IF NOT EXISTS events (workflow TEXT, key TEXT, value BLOB, PRIMARY KEY(workflow,key));
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workflow TEXT, topic TEXT, value BLOB,
        dedupe TEXT, consumed INTEGER DEFAULT 0, UNIQUE(workflow,dedupe));
      CREATE INDEX IF NOT EXISTS pending_messages ON messages(workflow,topic,id) WHERE consumed=0;
      CREATE TABLE IF NOT EXISTS streams (
        workflow TEXT, key TEXT, offset INTEGER, value BLOB, closed INTEGER DEFAULT 0,
        PRIMARY KEY(workflow,key,offset));`);
    if (!this.db.prepare('PRAGMA table_info(workflows)').all().some(row => row.name === 'completed_at')) {
      this.db.exec('ALTER TABLE workflows ADD COLUMN completed_at INTEGER');
      this.db.prepare("UPDATE workflows SET completed_at=? WHERE status IN ('SUCCESS','ERROR','CANCELLED')").run(Date.now());
    }
    // A check must not materialize the (potentially large) original prompt.
    this.findStatus = this.db.prepare('SELECT status FROM workflows INDEXED BY workflow_status WHERE id=?');
    this.markerDir = config.markerDir;
    this.closed = false;
  }
  row(id) { return this.findStatus.get(id); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async launch() { if (this.closed) throw new Error('Durable client is shut down'); }
  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
  async wait() { await pause(10); if (this.closed) throw new Error('Durable client is shut down'); }
  waitForResult() { return this.wait(); }
  retrieveWorkflow(workflowId) {
    return {
      workflowId,
      getStatus: async () => {
        const row = this.db.prepare('SELECT name,status,executor AS executorId,version AS appVersion FROM workflows WHERE id=?').get(workflowId);
        return row ? { workflowId, ...row } : null;
      },
      getResult: async () => {
        for (;;) {
          if (this.row(workflowId)?.status === 'PENDING') {
            await this.waitForResult(workflowId);
            continue;
          }
          const row = this.db.prepare('SELECT status,output,error FROM workflows WHERE id=?').get(workflowId);
          if (!row) throw new Error(`Unknown workflow: ${workflowId}`);
          if (row.status === 'SUCCESS') return decode(row.output);
          if (row.status === 'ERROR') throw revive(decode(row.error));
          if (row.status === 'CANCELLED') throw new Error(`Workflow cancelled: ${workflowId}`);
          await this.waitForResult(workflowId);
        }
      },
    };
  }
  async listWorkflows({ status, executorId, appVersion, workflowId, prefixes } = {}) {
    const where = [], values = [];
    const select = (clause, ...args) => { where.push(clause); values.push(...args); };
    if (workflowId !== undefined) select('id=?', workflowId);
    if (executorId) select('executor=?', executorId);
    if (appVersion !== undefined) select('version=?', appVersion);
    if (status === 'PENDING') select("status='PENDING'");
    else if (status) select('status=?', status);
    const ranges = workflowPrefixes(prefixes);
    if (ranges) select('(' + ranges.map(() => '(id>=? AND id<?)').join(' OR ') + ')',
      ...ranges.flatMap(p => [p, p.slice(0, -1) + '0']));
    const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const sql = 'SELECT id AS workflowId,name,status,executor AS executorId,version AS appVersion FROM workflows';
    return this.db.prepare(sql + filter + ' ORDER BY rowid').all(...values).map(row => ({ ...row }));
  }
  cleanupMarkers(id, sweep = markerSweep(this.markerDir)) {
    sweep?.(id, () => this.db.prepare('SELECT position FROM operations WHERE workflow=?').all(id).map(row => row.position));
  }
  async prune(options) {
    const { cutoff, keepLastWorkflows } = retentionOptions(options);
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT id,completed_at FROM workflows WHERE status IN ('SUCCESS','ERROR','CANCELLED') ORDER BY completed_at DESC, rowid DESC").all();
      const candidates = rows.slice(keepLastWorkflows).filter(row => row.completed_at !== null && row.completed_at <= cutoff);
      const sweep = markerSweep(this.markerDir);
      for (const row of candidates) {
        this.cleanupMarkers(row.id, sweep);
        for (const table of ['operations', 'events', 'messages', 'streams']) this.db.prepare(`DELETE FROM ${table} WHERE workflow=?`).run(row.id);
        this.db.prepare('DELETE FROM workflows WHERE id=?').run(row.id);
      }
      return { deletedWorkflows: candidates.length };
    });
  }
  async send(id, message, topic = '', idempotencyKey) {
    if (!this.row(id)) throw new Error(`Unknown workflow: ${id}`);
    this.db.prepare('INSERT OR IGNORE INTO messages(workflow,topic,value,dedupe) VALUES(?,?,?,?)')
      .run(id, topic, encode(message), idempotencyKey ?? null);
  }
  sentMessage(id, topic, key) {
    // The row survives consumption until workflow retention deletes it.
    const row = this.db.prepare('SELECT value FROM messages WHERE workflow=? AND topic=? AND dedupe=?').get(id, topic, key);
    return row && decode(row.value);
  }
  async getEvent(id, key, options) {
    const deadline = Date.now() + timeoutMS(options);
    for (;;) {
      const row = this.db.prepare('SELECT value FROM events WHERE workflow=? AND key=?').get(id, key);
      if (row) return decode(row.value);
      if (Date.now() >= deadline) return null;
      await this.wait();
    }
  }
  seekStream(id, key, fromOffset) {
    const offset = offsetValue({ fromOffset });
    if (!offset) return 0;
    const last = this.db.prepare('SELECT offset,closed FROM streams WHERE workflow=? AND key=? ORDER BY offset DESC LIMIT 1').get(id, key);
    return last ? Math.min(offset, last.offset + (last.closed ? 0 : 1)) : 0;
  }
  async *readStream(id, key, options) {
    let offset = offsetValue(options);
    const pageSize = options?.pageSize ?? 256;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Invalid pageSize');
    const page = this.db.prepare('SELECT offset,value,closed FROM streams WHERE workflow=? AND key=? AND offset>=? ORDER BY offset LIMIT ?');
    let finalRead = false;
    for (;;) {
      if (this.closed) throw new Error('Durable client is shut down');
      const rows = page.all(id, key, offset, pageSize);
      for (const row of rows) {
        if (row.closed) return;
        yield { offset: row.offset, value: decode(row.value) };
        offset = row.offset + 1;
      }
      if (rows.length === pageSize) {
        // Replaying many pages should not starve timers or cancellation.
        await yieldTurn();
        continue;
      }
      if (finalRead && rows.length === 0) return;
      const row = this.row(id);
      if (!row) throw new Error(`Unknown workflow: ${id}`);
      if (finalRead || terminal(row.status) || options?.onIdle && !await options.onIdle()) {
        // Writes may have committed after the SELECT or while a yield was paused.
        finalRead = true;
        continue;
      }
      await this.wait();
    }
  }
  async cancelWorkflow(id) {
    this.db.prepare("UPDATE workflows SET status='CANCELLED',completed_at=? WHERE id=? AND status='PENDING'").run(Date.now(), id);
    if (terminal(this.row(id)?.status)) this.cleanupMarkers(id);
  }
}

export class SQLiteRuntime extends SQLiteClient {
  constructor(config) {
    super(config);
    this.config = { executorId: 'local', appVersion: '', ...config };
    this.workflows = new Map();
    this.guards = new Map();
    this.running = new Map();
    this.waiters = new Map();
    this.stepScope = new AsyncLocalStorage();
    this.launched = false;
  }
  // Local completion wakes all readers immediately. Keep the cross-process poll
  // for external cancellation, even when a step body has not returned yet.
  async waitForResult(id) {
    if (!this.running.has(id)) return this.wait();
    await new Promise(resolve => {
      const waiting = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, waiting);
      const wake = () => {
        clearTimeout(timer);
        waiting.delete(wake);
        if (!waiting.size) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, 10);
      waiting.add(wake);
    });
    if (this.closed) throw new Error('Runtime is shut down');
  }
  registerWorkflow(name, fn) {
    if (this.launched || this.workflows.has(name)) throw new Error(`Cannot register workflow: ${name}`);
    this.workflows.set(name, fn);
  }
  // A process may only have the local adapters for some pending workflows.
  // Leave the others intact, including their markers and the next step number.
  registerRecoveryGuard(name, accepts) {
    if (this.launched || !this.workflows.has(name) || this.guards.has(name) || typeof accepts !== 'function') throw new Error(`Cannot register recovery guard: ${name}`);
    this.guards.set(name, accepts);
  }
  recover(row) {
    if (this.running.has(row.id)) return true;
    const args = decode(row.args);
    const guard = this.guards.get(row.name);
    if (guard && guard(row.id, ...args) !== true) return false;
    this.execute(row, args);
    return true;
  }
  resumeWorkflow(name, workflowId) {
    if (!this.launched || this.closed) throw new Error('Runtime is not launched');
    const row = this.db.prepare('SELECT id,name,status,executor,version,args FROM workflows WHERE id=?').get(workflowId);
    if (!row || row.name !== name || !this.workflows.has(name)) throw new Error(`Unknown workflow: ${workflowId}`);
    if (row.status !== 'PENDING') return true;
    if (row.executor !== this.config.executorId || row.version !== this.config.appVersion) throw new Error('Pending workflow belongs to a different executor or application version');
    return this.recover(row);
  }
  async launch() {
    await super.launch();
    this.launched = true;
    const sweep = markerSweep(this.markerDir);
    if (sweep) for (const row of this.db.prepare("SELECT id FROM workflows WHERE status IN ('SUCCESS','ERROR','CANCELLED')").iterate()) {
      this.cleanupMarkers(row.id, sweep);
    }
    for (const row of this.db.prepare("SELECT id,name,args FROM workflows WHERE status='PENDING' AND executor=? AND version=?").all(this.config.executorId, this.config.appVersion)) {
      if (!this.workflows.has(row.name)) throw new Error(`Unregistered workflow: ${row.name}`);
      this.recover(row);
    }
  }
  async startWorkflow(name, { workflowId = randomUUID() } = {}, ...args) {
    if (!this.launched || this.closed) throw new Error('Runtime is not launched');
    const existing = this.row(workflowId);
    if (existing) return this.retrieveWorkflow(workflowId);
    if (!this.workflows.has(name)) throw new Error(`Unregistered workflow: ${name}`);
    this.db.prepare("INSERT INTO workflows(id,name,args,executor,version,status) VALUES(?,?,?,?,?,'PENDING')")
      .run(workflowId, name, encode(args), this.config.executorId, this.config.appVersion);
    this.execute(this.db.prepare('SELECT id,name,args FROM workflows WHERE id=?').get(workflowId));
    return this.retrieveWorkflow(workflowId);
  }
  check(id) {
    if (this.closed) throw new Error('Runtime is shut down');
    const row = this.row(id);
    if (!row) throw new Error(`Unknown workflow: ${id}`);
    if (row.status === 'CANCELLED') throw new Error(`Workflow cancelled: ${id}`);
  }
  execute(row, args) {
    if (this.running.has(row.id)) return;
    const task = Promise.resolve().then(async () => {
      try {
        const value = await this.workflows.get(row.name)(this.context(row.id), ...(args ?? decode(row.args)));
        this.check(row.id);
        this.db.prepare("UPDATE workflows SET status='SUCCESS',output=?,completed_at=? WHERE id=? AND status='PENDING'").run(encode(value), Date.now(), row.id);
      } catch (error) {
        if (!this.closed) this.db.prepare("UPDATE workflows SET status='ERROR',error=?,completed_at=? WHERE id=? AND status='PENDING'").run(encode(errorData(error)), Date.now(), row.id);
      }
      finally {
        if (!this.closed && this.row(row.id)?.status !== 'PENDING') this.cleanupMarkers(row.id);
      }
    }).finally(() => {
      this.running.delete(row.id);
      for (const wake of this.waiters.get(row.id) ?? []) wake();
    });
    this.running.set(row.id, task);
  }
  context(id) {
    let position = 0;
    const load = (index, name) => {
      this.check(id);
      const row = this.db.prepare('SELECT * FROM operations WHERE workflow=? AND position=?').get(id, index);
      if (row && row.name !== name) throw new Error(`Non-determinism at ${index}: recorded ${row.name}, received ${name}`);
      return row;
    };
    const unpack = row => { if (row.error) throw revive(decode(row.error)); return decode(row.output); };
    const save = (index, name, value, error) => {
      this.check(id);
      this.db.prepare('INSERT INTO operations(workflow,position,name,output,error) VALUES(?,?,?,?,?)')
        .run(id, index, name, error ? null : encode(value), error ? encode(errorData(error)) : null);
      return value;
    };
    const operation = async (name, body) => {
      if (this.stepScope.getStore()) throw new Error('Workflow operations cannot run inside a step');
      const index = position++;
      const row = load(index, name);
      if (row) return unpack(row);
      return this.transaction(() => save(index, name, body()));
    };
    const append = (key, value, closed = 0) => {
      this.check(id);
      // Appends and closure share the same transaction. The indexed last row establishes both facts.
      const last = this.db.prepare('SELECT offset,closed FROM streams WHERE workflow=? AND key=? ORDER BY offset DESC LIMIT 1').get(id, key);
      if (last?.closed) throw new Error('Stream is closed');
      this.db.prepare('INSERT INTO streams(workflow,key,offset,value,closed) VALUES(?,?,?,?,?)')
        .run(id, key, (last?.offset ?? -1) + 1, encode(value), closed);
    };
    const putEvent = (key, value) => {
      this.db.prepare('INSERT INTO events(workflow,key,value) VALUES(?,?,?) ON CONFLICT(workflow,key) DO UPDATE SET value=excluded.value').run(id, key, encode(value));
    };
    return {
      workflowId: id,
      runStep: async (fn, options = {}) => {
        if (this.stepScope.getStore()) throw new Error('Nested steps are not supported');
        const name = options.name || fn.name;
        if (!name) throw new Error('Step name is required');
        const retries = retryOptions(options.retries);
        const index = position++;
        const row = load(index, name);
        if (row) {
          if (options.atMostOnce) removeStepMarker(this.markerDir, id, index);
          return unpack(row);
        }
        const body = async () => {
          for (let attempt = 1; ; attempt++) {
            this.check(id);
            try { return await this.stepScope.run(true, () => fn(attempt)); }
            catch (error) {
              if (attempt >= retries.maxAttempts || (retries.shouldRetry && !await retries.shouldRetry(error))) throw error;
              const deadline = Date.now() + retries.intervalSeconds * 1000 * retries.backoffRate ** (attempt - 1);
              while (Date.now() < deadline) { this.check(id); await this.wait(); }
            }
          }
        };
        let value;
        try {
          value = options.atMostOnce
            ? await guardedStep(this.config.markerDir, id, index, name, () => this.stepScope.run(true, () => fn(1)))
            : await body();
        } catch (error) {
          save(index, name, undefined, error);
          if (options.atMostOnce) removeStepMarker(this.markerDir, id, index);
          throw error;
        }
        save(index, name, value);
        if (options.atMostOnce) removeStepMarker(this.markerDir, id, index);
        return value;
      },
      now: () => operation('now', Date.now),
      randomUUID: () => operation('randomUUID', randomUUID),
      sleepUntil: async time => {
        if (!Number.isSafeInteger(time)) throw new Error('Invalid wake time');
        const deadline = await operation('sleepUntil', () => time);
        for (;;) {
          this.check(id);
          const remaining = deadline - Date.now();
          if (remaining <= 0) return;
          await pause(Math.min(remaining, 100));
        }
      },
      sleep: async seconds => {
        if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Invalid sleep seconds');
        const deadline = await operation('sleep', () => Date.now() + seconds * 1000);
        while (Date.now() < deadline) { this.check(id); await this.wait(); }
        this.check(id);
      },
      setEvent: (key, value) => operation('setEvent', () => putEvent(key, value)),
      // One durable position for the timestamp and state. A replay skips both.
      setTimedEvent: (key, value) => operation('setTimedEvent', () => putEvent(key, { ...value, ts: new Date().toISOString() })),
      recv: async (topic = '', options) => {
        if (this.stepScope.getStore()) throw new Error('recv cannot run inside a step');
        const duration = timeoutMS(options);
        const index = position++;
        const row = load(index, 'recv');
        // Reserve the deadline position on replay as well as first execution.
        const deadline = await operation(`recv-deadline:${index}`, () => Date.now() + duration);
        if (row) return unpack(row);
        const ready = this.db.prepare('SELECT 1 FROM messages WHERE workflow=? AND topic=? AND consumed=0 LIMIT 1');
        for (;;) {
          this.check(id);
          if (Date.now() < deadline && !ready.get(id, topic)) {
            await this.wait();
            continue;
          }
          const result = this.transaction(() => {
            const message = this.db.prepare('SELECT id,value FROM messages WHERE workflow=? AND topic=? AND consumed=0 ORDER BY id LIMIT 1').get(id, topic);
            if (message) {
              this.db.prepare('UPDATE messages SET consumed=1 WHERE id=?').run(message.id);
              return { value: save(index, 'recv', decode(message.value)) };
            }
            if (Date.now() >= deadline) return { value: save(index, 'recv', null) };
          });
          if (result) return result.value;
          await this.wait();
        }
      },
      writeStream: (key, value) => this.stepScope.getStore()
        ? Promise.resolve(this.transaction(() => append(key, value)))
        : operation('writeStream', () => append(key, value)),
      closeStream: key => operation('closeStream', () => append(key, undefined, 1)),
    };
  }
  shutdown() {
    this.closed = true;
    return this.closing ??= Promise.all(this.running.values()).then(() => this.db.close());
  }
}
