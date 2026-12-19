import fs from 'node:fs';
import path from 'node:path';
import threads from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { checkAllocation } from './pipeline-allocations.js';
import { key, within, workspacePaths } from './registry-paths.js';
import { sameFileIdentity } from './context/file-identity.js';

const conflict = message => Object.assign(Error(message), { status: 409 });
const unsafe = () => { throw conflict('Cannot verify private storage for removal'); };

function identity(file, directory, parents, before) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) unsafe();
  if (before && (stat.mode !== before.mode || !directory && !sameFileIdentity(before, stat))) unsafe();
  const parent = parents && path.dirname(file);
  if (!parents || !parents.has(parent)) {
    const check = parent || file;
    if (key(fs.realpathSync.native(check)) !== key(check)) unsafe();
    parents?.add(parent);
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function destination(source) {
  return path.join(path.dirname(source), '.removed-' + randomUUID());
}

// Already inspected during preflight. Compare this exact observation
// in the locked identity check instead of statting the same leaf twice.
export function stageAllocation(candidate, record) {
  if (!candidate.expected || !record?.before || !candidate.external) return false;
  const { before } = record;
  if (candidate.expected !== [before.dev, before.ino, before.birthtimeNs].join('/')) unsafe();
  candidate.draft = { before, detached: destination(candidate.source) };
  return true;
}

function targetsFor(data, projects, candidates) {
  const entries = new Map(), parents = new Set(), workspaces = workspacePaths(projects);
  const receipts = path.join(data, '.removals'), registry = path.join(data, 'projects');
  const privateRoot = path.join(data, 'pipeline-workspaces');
  const separate = !workspaces.some(w => within(w, privateRoot) || within(privateRoot, w));
  for (const { source, directory, external, local, requires, expected, retain, ownership, history, draft } of candidates) {
    const id = identity(source, directory, external && expected ? parents : null, draft?.before);
    if (expected && id !== expected) unsafe();
    if (!id) continue;
    const parent = path.dirname(source);
    if (within(data, source) || within(source, receipts) || external && within(source, registry)) unsafe();
    if ((!separate || parent !== privateRoot) &&
        workspaces.some(w => within(w, source) || within(source, w) && local !== w)) unsafe();
    if (retain) continue;
    // A folder and its sibling share a proof. Verify that exact pair once
    // before publication, and independently on each subsequent claim.
    if (ownership) {
      const prior = requires && entries.get(key(requires))?.ownership;
      const verified = prior?.sibling === source && prior.proof === ownership.proof;
      if (!verified && !checkAllocation(source, directory, ownership, true)) unsafe();
    }
    const detached = draft?.detached ?? destination(source);
    // A custom location can become a project. Always claim it under
    // the registry lock, either now or later with a fresh overlap check.
    const deferred = external && parent === privateRoot;
    const custom = external && !deferred;
    entries.set(key(source), { source, detached, directory, id, requires, deferred, custom, ownership, history });
  }
  // An entire project also covers its private chat and run directories.
  const covered = new Map();
  function includesParent(parent) {
    if (covered.has(parent)) return covered.get(parent);
    const above = path.dirname(parent);
    const result = entries.has(key(parent)) || (parent !== above && includesParent(above));
    covered.set(parent, result);
    return result;
  }
  return [...entries.values()].filter(({ source }) => !includesParent(path.dirname(source)));
}

// Diagnostic only. No path read from a receipt ever authorizes a deletion.
function record(data, targets) {
  const root = path.join(data, '.removals');
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  identity(root, true);
  const name = randomUUID() + '.json', file = path.join(root, name);
  fs.writeFileSync(file, JSON.stringify({ v: 1, intended: new Date().toISOString(), targets }),
    { mode: 0o600, flag: 'wx', flush: true });
  return { file, name, id: identity(file, false) };
}

function forget(receipt) {
  if (!receipt) return;
  if (identity(receipt.file, false) !== receipt.id) unsafe();
  fs.unlinkSync(receipt.file);
}

// Under the registry lock. All validation precedes publication. Afterwards
// only claim the verified entries, never recursively delete at a live name.
export function commitRemoval(data, projects, candidates, publish, removed, recheck) {
  let targets, receipt;
  try {
    targets = targetsFor(data, projects, candidates);
    if (targets.length) receipt = record(data, targets);
  } catch { unsafe(); }
  try { publish(); }
  catch (error) {
    let absent;
    try { absent = removed(); }
    catch { throw conflict('Removal could not be verified. Check the registry and local cleanup records.'); }
    if (!absent) {
      try { forget(receipt); } catch { /* retain evidence */ }
      throw error;
    }
  }
  const retained = candidates.some(target => target.retain) ? {
    cleanupWarning: 'Removed from the list. A Pipeline workspace or its ownership file could not be verified and was kept.',
  } : undefined;
  if (!receipt) return retained && { targets: [], warning: retained };
  const warning = { cleanupWarning: 'Removed from the list. Some private files may remain. Check .removals/' + receipt.name + ' in the Scranton data folder.' };
  const immediate = targets.filter(target => !target.deferred && !(recheck && target.custom));
  const claimed = claim(immediate);
  const incomplete = immediate.length !== claimed.length;
  // Only a failure to detach the owning history invalidates every private
  // workspace. A busy Team worktree is independent.
  const historyFailed = incomplete && immediate.some(target => target.history && !claimed.includes(target));
  const deferred = historyFailed ? [] : targets.filter(target => target.deferred);
  const custom = !recheck || historyFailed ? [] : targets.filter(target => target.custom);
  return { targets: claimed, deferred, custom, recheck, receipt, warning, incomplete, retained };
}

function claim(targets, failed = new Set(), workspaces) {
  const claimed = [];
  for (const target of targets) {
    const { source, detached, directory, id, requires } = target;
    try {
      if (workspaces?.some(w => within(w, source) || within(source, w) || within(w, detached) || within(detached, w))) unsafe();
      if (failed.has(requires) || identity(source, directory) !== id || fs.lstatSync(detached, { throwIfNoEntry: false })) unsafe();
      if (!checkAllocation(source, directory, target.ownership, true)) unsafe();
      fs.renameSync(source, detached);
      if (identity(detached, directory) !== id) unsafe();
      claimed.push(target);
    } catch { failed.add(source); }
  }
  return claimed;
}

// The desktop reopens the registry between short batches. The lock must
// cover both the new project list and the rename, including across CLIs.
async function claimCustom(plan) {
  const failed = new Set();
  let next = 0;
  while (next < plan.custom.length) {
    await setImmediate();
    await plan.recheck(workspaces => {
      const deadline = performance.now() + 8;
      do {
        const accepted = claim([plan.custom[next++]], failed, workspaces);
        if (accepted.length) plan.targets.push(accepted[0]);
        else plan.incomplete = true;
      } while (next < plan.custom.length && performance.now() < deadline);
    });
  }
}

export function purge({ targets, deferred }) {
  // The run metadata has already been detached. Check each original
  // private workspace again before claiming it in this process.
  const workspaces = claim(deferred), failed = new Set();
  for (const { source, detached, directory, id, requires, ownership } of [...workspaces, ...targets]) {
    try {
      if (failed.has(requires) || identity(detached, directory) !== id) unsafe();
      if (!checkAllocation(detached, directory, ownership)) unsafe();
      fs.rmSync(detached, { recursive: directory, maxRetries: 3 });
    } catch { failed.add(source); }
  }
  return failed.size === 0 && workspaces.length === deferred.length;
}

function finish(plan) {
  if (plan.incomplete) return plan.warning;
  try { forget(plan.receipt); }
  catch { return plan.warning; }
  return plan.retained;
}

// Serialize desktop purges. Async recursive rm can enqueue a filesystem
// request for every file at once, delaying unrelated tool I/O.
let queue = Promise.resolve();
async function background(plan) {
  try {
    try { await claimCustom(plan); }
    catch { plan.incomplete = true; }
    const code = await new Promise((resolve, reject) => {
      const worker = new threads.Worker(new URL('./removal-worker.js', import.meta.url), {
        workerData: { targets: plan.targets, deferred: plan.deferred }, env: {}, execArgv: []
      });
      worker.once('error', reject);
      worker.once('exit', resolve);
    });
    return code === 0 ? finish(plan) : plan.warning;
  } catch { return plan.warning; }
}

export function finishRemoval(plan, nonBlocking) {
  if (!plan?.receipt) return plan?.warning;
  if (nonBlocking) return queue = queue.then(() => background(plan));
  return purge(plan) ? finish(plan) : plan.warning;
}
