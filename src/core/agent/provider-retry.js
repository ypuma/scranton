import { checkDeadline } from './approval.js';
import { errorTail } from '../redact.js';

const ATTEMPTS = 5;
// Bound automatic waiting for one logical request to the same ten minutes
// as one transport call. The agent's own absolute deadline can be sooner.
const WAIT_BUDGET = 600000;

export function retryPlan({ attempt, base, hint, spent, remaining }, random = Math.random) {
  const minimum = Math.max(Math.ceil(base * 1000 * 2 ** (attempt - 1)), Number.isSafeInteger(hint) && hint > 0 ? hint : 0);
  const ceiling = Math.min(WAIT_BUDGET - spent, remaining - 1);
  if (!Number.isSafeInteger(minimum) || minimum < 0 || minimum > ceiling) return { refused: true, minimum };
  // Compute inside the attempt's checkpoint. Never choose fresh jitter on replay.
  const spread = Math.max(0, Math.min(1000, Math.floor(minimum / 10), ceiling - minimum));
  return { delay: minimum + Math.floor(random() * (spread + 1)) };
}

// The stream keeps its original logical step. Each new transport attempt has
// its own checkpoint and the wait in between is a real workflow operation.
// Only successful assistant messages enter history.
export async function requestWithRetries({ wf, input, deps, account, started, state, name, run, errorEnv }) {
  const signal = deps.controller.signal;
  if (input.retryPolicyVersion !== 2) {
    // Older workflow inputs used one position for the whole retry loop.
    return wf.runStep(run, { name, retries: { maxAttempts: ATTEMPTS, intervalSeconds: input.retrySeconds,
      backoffRate: 2, shouldRetry: e => e.transient === true && !signal.aborted } });
  }
  const deadline = input.timeoutMs ? started + input.timeoutMs : Infinity;
  let spent = 0;
  for (let attempt = 1; ; attempt++) {
    const position = attempt === 1 ? name : name + ':attempt' + attempt;
    const value = await wf.runStep(async () => {
      if (input.loopPolicyVersion === 1) checkDeadline(deadline, Date.now());
      else if (Date.now() >= deadline) throw Error('Agent timeout exceeded');
      try { return await run(attempt); }
      catch (error) {
        const usage = error?.reportedUsage;
        let failure = error;
        if (attempt < ATTEMPTS && error?.transient === true && !signal.aborted) {
          const now = Date.now();
          const plan = retryPlan({ attempt, base: input.retrySeconds, hint: error.retryAfterMs, spent, remaining: deadline - now });
          if (!plan.refused) return { providerRetry: true, until: now + plan.delay, delay: plan.delay,
            reason: error.status === 429 ? 'rate_limit' : 'temporary', ...(usage && { usage }) };
          failure = Error(errorTail(error.message, errorEnv) + '. A retry requires at least ' +
            Math.ceil(plan.minimum / 1000) + ' seconds, beyond the remaining wait budget.');
        }
        if (!usage) throw failure;
        // The workflow also needs this delta on replay of a failed request.
        return { providerFailure: true, usage, message: errorTail(failure.message, errorEnv),
          overflow: failure.name === 'AgentContextWindowExceeded' };
      }
    }, { name: position });
    if (!value.providerRetry && !value.providerFailure) return value;
    if (value.usage) {
      account(value.usage);
      await wf.runStep(async () => {
        await deps.onUsage?.({ model: input.model.id, usage: value.usage });
      }, { name: position + ':usage' });
    }
    if (value.providerFailure) {
      const error = Error(value.message);
      if (value.overflow) error.name = 'AgentContextWindowExceeded';
      throw error;
    }
    spent += value.delay;
    const retry = { attempt: attempt + 1, until: new Date(value.until).toISOString(), reason: value.reason };
    const marker = { type: 'retry_wait', step: name, attempt, retry };
    await wf.writeStream('output', marker);
    await state('thinking', { step: name, retry });
    try { deps.onLive?.(marker); } catch { /* The display cannot cancel the request. */ }
    if (value.delay) await wf.sleepUntil(value.until);
    await state('thinking', { step: name });
  }
}
