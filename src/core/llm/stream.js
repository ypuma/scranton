import { calculateCost } from './catalogue.js';
import { classifyError, protocolError } from './errors.js';

export const textContent = (content) => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
export const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
export function newMessage(model) {
  return { role: 'assistant', content: [], provider: model.provider, model: model.id ?? model.model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop' };
}

// Copy JSON containers while sharing immutable strings. Serializing the growing
// prefix on every delta would copy the whole answer quadratically.
function copyJSON(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyJSON);
  const copy = { ...value };
  for (const key of Object.keys(copy)) if (typeof copy[key] === 'object') copy[key] = copyJSON(copy[key]);
  return copy;
}

function snapshot(event, output) {
  const content = output.content.map(copyJSON);
  const usage = { ...output.usage, cost: { ...output.usage.cost } };
  const entry = { ...event, partial: { ...output, content, usage } };
  if (event.toolCall) entry.toolCall = content[event.contentIndex];
  return entry;
}

export function createResultStream(model, options, produce) {
  const output = newMessage(model), controller = new AbortController();
  let started = false, draining = false, settled = false, resolve;
  const result = new Promise(r => { resolve = r; });
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? 600000)]);
  const finish = () => { if (!settled) { settled = true; calculateCost(model, output.usage); resolve(structuredClone(output)); } };
  const discardTools = () => { output.content = output.content.filter(b => b.type !== 'toolCall'); };
  const iterator = (async function* () {
    try {
      signal.throwIfAborted();
      if (!draining) yield { type: 'start', partial: structuredClone(output) };
      const blocks = new Blocks(output);
      for await (const event of produce(output, signal, blocks)) {
        signal.throwIfAborted();
        if (!draining) yield snapshot(event, output);
      }
      signal.throwIfAborted();
      if (!['stop', 'length', 'toolUse'].includes(output.stopReason)) throw protocolError('Invalid terminal stop reason');
      if (output.stopReason === 'length') discardTools();
      else blocks.validate();
      calculateCost(model, output.usage);
      yield { type: 'done', reason: output.stopReason, message: structuredClone(output) };
    } catch (error) {
      discardTools();
      output.stopReason = options.signal?.aborted || controller.signal.aborted ? 'aborted' : 'error';
      output.error = classifyError(output.stopReason === 'aborted' ? { code: 'ABORTED' } : signal.aborted ? signal.reason : error);
      output.errorMessage = output.error.message;
      calculateCost(model, output.usage);
      yield { type: 'error', reason: output.stopReason, error: structuredClone(output) };
    } finally {
      if (!settled && !['error', 'aborted'].includes(output.stopReason) && !completed) {
        discardTools();
        output.stopReason = 'aborted'; output.error = classifyError({ code: 'ABORTED' }); output.errorMessage = output.error.message;
      }
      controller.abort(); finish();
    }
  })();
  let completed = false;
  const wrapped = {
    async next() { started = true; const item = await iterator.next(); if (!item.done && ['done', 'error'].includes(item.value.type)) { completed = true; finish(); } return item; },
    async return() {
      controller.abort();
      if (!started) { output.stopReason = 'aborted'; output.error = classifyError({ code: 'ABORTED' }); output.errorMessage = output.error.message; }
      const value = await iterator.return(); finish(); return value;
    },
    [Symbol.asyncIterator]() { return this; },
    result() {
      // Give a simultaneous iterator first claim. A completion-only caller has
      // no use for partial snapshots and must not steal events from a listener.
      if (!started) queueMicrotask(() => {
        if (started || settled) return;
        draining = true;
        void (async () => { for await (const _ of wrapped) { /* drain */ } })();
      });
      return result;
    }
  };
  return wrapped;
}

class Blocks {
  constructor(output) { this.output = output; this.open = new Map(); this.ids = new Set(); }
  validate() {
    if (this.invalid) throw protocolError(this.invalid);
    if (this.open.size) throw protocolError('Unfinished stream block');
  }
  start(key, block) {
    if (this.open.has(key)) throw protocolError('Duplicate block start');
    if (block.type === 'toolCall') {
      if (typeof block.id !== 'string' || !block.id.trim() || typeof block.name !== 'string' || !block.name.trim()) throw protocolError('Invalid tool call');
      if (this.ids.has(block.id)) throw protocolError('Duplicate tool call id');
      this.ids.add(block.id);
    }
    const index = this.output.content.push(block) - 1;
    this.open.set(key, { index, raw: '' });
    const type = block.type === 'toolCall' ? 'toolcall' : block.type;
    return { type: `${type}_start`, contentIndex: index, ...(type === 'toolcall' ? { id: block.id, toolName: block.name } : {}) };
  }
  get(key) { const state = this.open.get(key); if (!state) throw protocolError('Unknown stream block'); return this.output.content[state.index]; }
  delta(key, delta, expected) {
    const state = this.open.get(key), block = this.get(key);
    if (expected && block.type !== expected) throw protocolError('Mismatched block delta');
    if (typeof delta !== 'string') throw protocolError('Invalid block delta');
    const type = block.type === 'toolCall' ? 'toolcall' : block.type;
    if (type === 'toolcall') state.raw += delta;
    else block[type] += delta;
    return { type: `${type}_delta`, contentIndex: state.index, delta };
  }
  reject(reason) { this.invalid ??= reason; }
  *end(key) {
    const state = this.open.get(key), block = this.get(key);
    const type = block.type === 'toolCall' ? 'toolcall' : block.type;
    this.open.delete(key);
    if (type === 'toolcall') {
      // The stop reason and billed usage may arrive AFTER the last block.
      // Keep reading, but withhold malformed calls until the batch is discarded.
      if (this.invalid) return;
      let args = block.arguments;
      if (state.raw) {
        try { args = JSON.parse(state.raw); }
        catch { return this.reject('Invalid tool JSON'); }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) return this.reject('Invalid tool call');
      block.arguments = args;
    }
    yield { type: `${type}_end`, contentIndex: state.index, ...(type === 'toolcall' ? { toolCall: block } : { content: block[type] }) };
  }
  *endAll() { for (const key of this.open.keys()) yield* this.end(key); }
}
