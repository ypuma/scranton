import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { allocationSlots } from '../core/pipeline-allocations.js';
import { sameRemovalRecord } from '../core/pipeline-metadata.js';
import { stageAllocation } from '../core/removal.js';
import { TASKS } from '../core/projects.js';

const conflict = message => Object.assign(Error(message), { status: 409 });
const changed = () => conflict('Project changed during removal. Review it and try again.');

const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

function unchanged(file, { before, kind, slots, digest }) {
  const after = stat(file);
  if (!before || !after) return before === after;
  if (before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs ||
      before.mode !== after.mode) return false;
  if (kind === 'workspace') return true;
  if (kind === 'slots') return allocationSlots(file).join('/') === slots;
  return before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs &&
    before.size === after.size && before.nlink === after.nlink && (!digest || sameRemovalRecord(file, after, digest));
}

// No check before an await can authorize deletion. Keep a request-local
// plan, then check it against the current chats and owners in the lock.
function *prepare(chats, pipeline, teamLive, deleteHistory, plans) {
  for (const chat of chats) {
    if (chat) {
      if (chat.error || teamLive(chat)) throw conflict('Project has running chats or requires recovery');
      const records = new Map();
      const observe = (file, mark) => {
        if (!records.has(file)) records.set(file, mark ?? { before: stat(file) });
      };
      const includeFiles = deleteHistory && (chat.engine === 'pipeline' || chat.mixed);
      const prepared = chat.projectId === TASKS ? { targets: [] } : yield* pipeline.removalSteps(chat, includeFiles, observe);
      for (const target of prepared.targets) {
        if (stageAllocation(target, records.get(target.source))) records.delete(target.source);
        yield;
      }
      plans.set(chat.id, { hive: chat.hiveDir, engine: chat.engine, mixed: chat.mixed, records, ...prepared });
    }
    yield;
  }
}

export async function prepareRemoval(chats, pipeline, teamLive, deleteHistory, closing, reading) {
  const plans = new Map();
  const slice = () => performance.now() + (reading() ? 0.4 : 4);
  let deadline = slice();
  for (const _ of prepare(chats, pipeline, teamLive, deleteHistory, plans)) {
    if (performance.now() < deadline) continue;
    await setImmediate();
    if (closing()) throw conflict('Server is closing');
    deadline = slice();
  }
  function expected(chat) {
    const plan = plans.get(chat.id);
    if (!plan || plan.hive !== chat.hiveDir || plan.engine !== chat.engine || plan.mixed !== chat.mixed) throw changed();
    return plan;
  }
  return {
    checkChats(chats) {
      if (chats.length !== plans.size) throw changed();
    },
    cleanupChat: chat => expected(chat).targets,
    isRunning(chat, realData) {
      const plan = expected(chat);
      if (teamLive(chat, true) || (chat.projectId !== TASKS && pipeline.busy(chat, plan, realData))) return true;
      for (const [file, mark] of plan.records) if (!unchanged(file, mark)) throw changed();
      return false;
    }
  };
}
