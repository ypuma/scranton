// An accepted update can still be writing after the request disconnects.
// Drain those jobs before removing a project. No other project waits for it.
export function createProjectJobs(registry) {
  const updating = new Map(), removing = new Set();

  function current(id) {
    if (removing.has(id)) throw Object.assign(Error('Project removal in progress'), { status: 409 });
    return registry.getProject(id);
  }

  async function run(id, work) {
    // Revalidate after receiving the body. A slow upload must not keep an old
    // project alive or recreate its state after removal.
    const project = current(id);
    const jobs = updating.get(id) ?? new Set();
    updating.set(id, jobs);
    const job = Promise.resolve().then(() => work(project));
    jobs.add(job);
    try { return await job; }
    finally {
      jobs.delete(job);
      if (!jobs.size) updating.delete(id);
    }
  }

  async function remove(id, work) {
    current(id);
    removing.add(id);
    try {
      if (updating.has(id)) await Promise.allSettled(updating.get(id));
      return await work();
    } finally { removing.delete(id); }
  }

  return { current, run, remove, removing: id => removing.has(id) };
}
