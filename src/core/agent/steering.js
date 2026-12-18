import { addAbortListener } from 'node:events';

// All handles of a local invocation share this entrance to the durable
// mailbox. The workflow branches only on recorded receives, never the number
// of submissions in this process.
export function createSteering(signal) {
  let accepting = true;
  const pending = new Set();
  return {
    async send(post) {
      if (!accepting || signal.aborted) {
        return { ok: false, delivery: 'rejected', error: 'Agent is finishing or has no turns left' };
      }
      let timer, abort;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(reject, 10000);
        abort = addAbortListener(signal, reject);
      });
      const attempt = Promise.race([Promise.resolve().then(post), deadline]);
      pending.add(attempt);
      try {
        await attempt;
        return { ok: true, delivery: 'delivered' };
      } finally {
        clearTimeout(timer);
        abort[Symbol.dispose]();
        pending.delete(attempt);
      }
    },
    seal() {
      accepting = false;
      if (pending.size) return Promise.allSettled(pending);
    },
    reopen() { accepting = true; },
  };
}

export async function receiveSteering(wf, append) {
  let received = false;
  for (;;) {
    const message = await wf.recv('steer', { timeoutSeconds: 0 });
    if (!message) return received;
    if (typeof message.text === 'string' && message.text.trim()) {
      await append({ role: 'user', content: message.text });
      received = true;
    }
  }
}
