import { setTimeout as pause } from 'node:timers/promises';
import { baseDigest, reduceOutputReport, systemPrompt, validateUsage } from './reflection.js';
import { permitRetry } from './revisions.js';
import { fail, MAX_BYTES } from './storage.js';

export function requestAbort(owned) {
  owned.cancelled = true;
  owned.controller.abort();
}

export function cancellationRequested(storage, jobId) {
  return storage.read('cancel.json')?.jobId === jobId;
}

// A second process can be writing a cancellation as the reply arrives. Retry
// only admission to the short commit section, never the model call or a write.
async function settle(storage, write) {
  const until = performance.now() + 5000;
  for (let attempt = 0; ; attempt++) {
    try { return storage.locked(write); }
    catch (error) {
      if (error.code !== 'DREAMS_BUSY' || performance.now() >= until || attempt >= 55) throw error;
      await pause(Math.min(100, 5 * 2 ** attempt));
    }
  }
}

export async function runReflection({ owned, model, user, input, config, base }, {
  storage, timestamp, load, persist, cleanup, reflectionInput, projectBusy, completeReflection
}) {
  const { jobId, controller } = owned;
  const timeoutMs = config.reflectionTimeoutSeconds * 1000;
  let timer, poll, abortListener, completion, stage = 'call', timedOut = false, usage = null;
  const deadline = performance.now() + timeoutMs;
  function check(checkProject = true) {
    if (controller.signal.aborted) return;
    if (stage === 'call' && performance.now() >= deadline) { timedOut = true; controller.abort(); return; }
    try {
      if (cancellationRequested(storage, jobId) || (checkProject && projectBusy())) requestAbort(owned);
    } catch { requestAbort(owned); }
  }
  try {
    const cancelled = new Promise((_, reject) => {
      abortListener = () => reject(Error('cancelled'));
      controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    // Launchers signal cancellation directly. Only the fallback needs a full history scan.
    let ticks = 0;
    poll = setInterval(() => check(++ticks % 10 === 0), 100);
    poll.unref();
    completion = Promise.resolve().then(() => {
      check();
      controller.signal.throwIfAborted();
      return completeReflection({ model, system: systemPrompt, user, maxOutputTokens: config.reflectionMaxOutputTokens, timeoutMs, signal: controller.signal });
    });
    const result = await Promise.race([completion, cancelled]);
    // A reply received before the call deadline should survive slow local storage.
    check(false);
    clearTimeout(timer);
    controller.signal.throwIfAborted();
    stage = 'reply';
    if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).some((k) => !['text', 'usage'].includes(k)) || !Object.hasOwn(result, 'usage')) fail(409, 'Invalid reflection completion');
    usage = validateUsage(result.usage);
    await settle(storage, () => {
      const record = load();
      check();
      controller.signal.throwIfAborted();
      if (record.reflection?.jobId !== jobId || record.reflection.state !== 'running' || baseDigest(record) !== base) fail(409, 'Reflection prerequisites changed');
      if (reflectionInput().fingerprint !== input.fingerprint) fail(409, 'Reflection sources changed');
      const finishedAt = timestamp();
      const completed = (proposal, dropped) => ({ ...record.reflection, state: proposal ? 'ready' : 'idle', finishedAt, proposal, usage, limitations: [
        ...input.limitations, ...(dropped ? ['Some proposed changes were invalid and dropped.'] : []), ...(!proposal ? ['No changes proposed.'] : [])
      ] });
      // Include the pending evidence and before images without changing either
      // stored snapshot. The final state replaces {} and adds one newline.
      const fixed = completed({}, false);
      const full = MAX_BYTES - Buffer.byteLength(JSON.stringify({ ...record, reflection: fixed })) + 1;
      const warning = Buffer.byteLength(JSON.stringify(completed({}, true).limitations)) - Buffer.byteLength(JSON.stringify(fixed.limitations));
      stage = 'parse';
      const { proposal, dropped } = reduceOutputReport(result.text, record.reflection.memory, input, {
        model, at: finishedAt, usage, base, room: { full, partial: full - warning }
      });
      stage = 'commit';
      check();
      controller.signal.throwIfAborted();
      record.reflection = completed(proposal, dropped);
      if (proposal) storage.atomic('proposal.json', JSON.stringify(proposal) + '\n');
      persist(record);
    });
  } catch {
    try {
      await settle(storage, () => {
        const record = load(), reflection = record.reflection;
        if (reflection?.jobId !== jobId || reflection.state !== 'running') return;
        check(false);
        reflection.state = owned.cancelled ? 'cancelled' : 'failed';
        reflection.error = owned.cancelled ? 'Reflection cancelled.' : timedOut ? 'Reflection failed: the model call timed out.'
          : stage === 'parse' ? 'Reflection failed: the model reply was not usable memory JSON.' : stage === 'call' ? 'Reflection failed: the model call failed.' : 'Reflection failed.';
        reflection.finishedAt = timestamp();
        reflection.usage = usage;
        permitRetry(reflection, input.fingerprint);
        persist(record);
        if (owned.cancelled) cleanup('cancel.json');
      });
    } catch { /* Leave corrupt or unavailable authority untouched. */ }
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    controller.signal.removeEventListener('abort', abortListener);
    // Keep ownership through transport cleanup, bounded by the original deadline.
    let cleanupTimer;
    if (completion) await Promise.race([completion.catch(() => {}), new Promise((resolve) => { cleanupTimer = setTimeout(resolve, Math.max(0, deadline - performance.now())); })]);
    clearTimeout(cleanupTimer);
  }
}
