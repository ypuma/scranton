// Ordinary readers share an in-flight GET. After a mutation we need a new
// snapshot, even with a poll still pending. Ignore superseded results even
// when transport cancellation arrives too late to stop the response.
export function latestRead(read, publish) {
  let pending = null;

  function cancel() {
    const old = pending;
    pending = null;
    old?.controller.abort();
  }

  function run(fresh = false) {
    if (pending && !fresh) return pending.promise;
    cancel();
    const op = { controller: new AbortController() };
    pending = op;
    op.promise = read(op.controller.signal).then((value) => {
      if (op !== pending) return false;
      pending = null;
      publish(value);
      return true;
    }).finally(() => {
      if (op === pending) pending = null;
    });
    return op.promise;
  }

  return { run, cancel, loading: () => Boolean(pending) };
}
