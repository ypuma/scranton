import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promptName } from './workflow.js';

export class ChatRouter {
  constructor({ hiveDir, runId, emit, maxMessages = 500, maxText = 16000 }) {
    Object.assign(this, { hiveDir, runId, emit, maxMessages, maxText });
    this.instances = new Map();
    this.counts = new Map();
    this.count = 0;
    this.attempts = 0;
    this.pending = new Set();
    this.ids = new Set();
    this.spool = path.join(hiveDir, 'control', 'chat');
    this.journal = path.join(hiveDir, 'chat', `${runId}.jsonl`);
    fs.mkdirSync(path.dirname(this.journal), { recursive: true });
    fs.mkdirSync(this.spool, { recursive: true });
  }

  // name and milestone say who the id is ("QA Tester, m1"): since the rename an id no longer reads as its agent.
  register(id, name = null, milestone = null, { reopen = false } = {}) {
    const current = this.instances.get(id);
    if (!current || reopen && current.terminal) this.instances.set(id, { queue: [], runner: null, terminal: false, name: name ? [promptName(name, id), milestone].filter(Boolean).join(', ') : null });
  }

  label(id) { const name = this.instances.get(id)?.name; return name ? `${id} (${name})` : id; }

  recipients() { return [...this.instances].map(([id, { name }]) => `\`${id}\`${name ? ` (${name})` : ''}`).join(', '); }

  record(type, fields) {
    fs.appendFileSync(this.journal, `${JSON.stringify({ type, runId: this.runId, ...fields })}\n`);
    this.emit(type, fields);
  }

  send(from, { to, text }) {
    return this.#send(from, { to, text }, randomUUID());
  }

  async #send(from, { to, text }, id) {
    this.ids.add(id);
    const target = this.instances.get(to);
    let reason;
    if (++this.attempts > this.maxMessages * 2) reason = 'Chat attempt limit reached';
    else if (from !== 'human' && !this.instances.has(from)) reason = 'Unknown sender';
    else if (typeof to !== 'string' || !target) reason = 'Unknown recipient: use an exact instance ID';
    else if (target.terminal) reason = 'Recipient has completed';
    else if (typeof text !== 'string' || !text.trim() || text.length > this.maxText) reason = `Text must contain 1-${this.maxText} characters`;
    else if (this.count >= this.maxMessages || (this.counts.get(from) ?? 0) >= 100) reason = 'Message limit reached';
    const message = { id, from, to: typeof to === 'string' ? to : '', text: typeof text === 'string' ? text.slice(0, this.maxText) : '', delivery: reason ? 'rejected' : 'queued', ...(reason ? { reason } : {}) };
    this.record('chat_message', message);
    if (reason) return { ok: false, id, delivery: 'rejected', reason, error: reason.startsWith('Unknown recipient') ? `${reason}. Exact recipient IDs: ${this.recipients()}` : reason };
    this.count++; this.counts.set(from, (this.counts.get(from) ?? 0) + 1);
    target.queue.push(message);
    if (target.runner) await this.flush(to);
    return { ok: ['queued', 'delivered'].includes(message.delivery), id, delivery: message.delivery, ...(message.reason ? { reason: message.reason, error: message.reason } : {}) };
  }

  async attach(id, runner) {
    this.instances.get(id).runner = runner;
    await this.flush(id);
  }

  detach(id) { const target = this.instances.get(id); if (target) target.runner = null; }

  flush(id) {
    const target = this.instances.get(id);
    if (target.flushing) return target.flushing;
    if (!target.runner || !target.queue.length) return Promise.resolve();
    // Claim the queue before invoking the runner, which may itself submit another message.
    const { promise, resolve, reject } = Promise.withResolvers();
    target.flushing = promise;
    this.pending.add(promise);
    this.#deliver(target).then(resolve, reject);
    return promise;
  }

  async #deliver(target) {
    try {
      while (target.runner && target.queue.length) {
        const message = target.queue.shift();
        target.inFlight = message;
        const closed = Promise.withResolvers();
        target.release = closed.resolve;
        let ack;
        try {
          const pending = target.runner.sendMessage(`[Message from ${this.label(message.from)}; id ${message.id}]\n${message.text}`);
          ack = await Promise.race([pending, closed.promise]);
        } catch (error) {
          ack = { ok: false, delivery: 'unknown', error: error?.message ?? 'Steer acknowledgement failed' };
        }
        target.release = null;
        if (target.inFlight !== message) break;
        target.inFlight = null;
        message.delivery = ack?.delivery === 'unknown' || typeof ack?.ok !== 'boolean' ? 'unknown' : ack.ok ? 'delivered' : 'rejected';
        if (message.delivery !== 'delivered') message.reason = ack?.error ?? (message.delivery === 'unknown' ? 'Steer not acknowledged; delivery unknown. Do not resend automatically.' : 'Steer rejected');
        this.record('chat_delivery', { id: message.id, delivery: message.delivery, ...(message.reason ? { reason: message.reason } : {}) });
      }
    } finally {
      this.pending.delete(target.flushing);
      target.flushing = null;
    }
  }

  finish(id) {
    const target = this.instances.get(id);
    if (!target) return;
    target.terminal = true; target.runner = null;
    if (target.inFlight) {
      const message = target.inFlight;
      target.inFlight = null;
      target.release?.();
      message.delivery = 'unknown';
      message.reason = 'Recipient completed before acknowledgement; delivery unknown. Do not resend automatically.';
      this.record('chat_delivery', { id: message.id, delivery: message.delivery, reason: message.reason });
    }
    for (const message of target.queue.splice(0)) {
      message.delivery = 'rejected';
      message.reason = 'Recipient completed before sending';
      this.record('chat_delivery', { id: message.id, delivery: message.delivery, reason: message.reason });
    }
  }

  async consume() {
    if (this.consuming) return;
    this.consuming = true;
    try {
      for (const name of fs.readdirSync(this.spool).filter((n) => /^[\w-]+\.json$/.test(n))) {
        const file = path.join(this.spool, name);
        try {
          if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 131072) throw new Error('Invalid chat command');
          const command = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error('Invalid chat command');
          if (command.runId !== this.runId) throw new Error('Stale chat command');
          if (typeof command.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(command.id)) throw new Error('Invalid chat command');
          if (this.ids.has(command.id)) throw new Error('Duplicate chat command');
          await this.#send('human', command, command.id);
        } catch (err) {
          const reason = ['Stale chat command', 'Duplicate chat command'].includes(err.message) ? err.message : 'Invalid chat command';
          // Untrusted run IDs, IDs and payloads never enter the current chat transcript.
          this.record('chat_command_rejected', { delivery: 'rejected', reason });
        }
        fs.rmSync(file, { force: true });
      }
    } finally { this.consuming = false; }
  }

  async close() {
    await Promise.allSettled(this.pending);
    for (const id of this.instances.keys()) this.finish(id);
  }
}
