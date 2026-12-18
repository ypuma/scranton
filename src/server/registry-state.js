import { readRunLease } from '../core/run-lease.js';

// A lease and its child occupy one slot. Keep nothing across requests.
export function *registryState(registry, pipeline, contexts, recover, briefs) {
  const history = chat => pipeline.listSteps(chat, briefs);
  const scopes = [], known = new Set();
  const occupied = pipeline.liveHives();
  function observe(hive, project, chat) {
    if (known.has(hive)) return;
    known.add(hive);
    if (contexts.get(hive)?.controller?.activeRun) {
      occupied.add(hive);
      return;
    }
    let lease = readRunLease(hive);
    if (lease && recover && chat && !chat.error) {
      recover(project, chat);
      // Local recovery can complete synchronously. A pending cleanup keeps its slot.
      lease = readRunLease(hive);
    }
    if (lease) occupied.add(hive);
  }
  for (const row of registry.walkScopes()) {
    if (row.chats) scopes.push(row);
    if (row.chat) observe(row.chat.hiveDir, row.project, row.chat);
    yield;
  }
  // A damaged chat record may have forgotten a custom or imported Hive.
  for (const hive of contexts.keys()) {
    observe(hive);
    yield;
  }
  const chats = scopes.flatMap(scope => scope.chats);

  function *busy() {
    const running = new Set(occupied);
    let waitingForHuman = 0;
    for (const ctx of contexts.values()) {
      if (ctx.controller?.pendingHuman) waitingForHuman++;
      yield;
    }
    for (const chat of chats) if (chat.engine === 'pipeline') {
      const current = pipeline.snapshot(chat, yield* history(chat));
      if (current.last?.status === 'running') running.add(chat.hiveDir);
      if (current.pendingHuman) waitingForHuman++;
      yield;
    }
    return { running: running.size, waitingForHuman };
  }
  function *aggregate(authController, snapshot) {
    const active = [];
    for (const chat of chats) {
      if (chat.engine !== 'pipeline' && !occupied.has(chat.hiveDir)) continue;
      const state = chat.engine === 'pipeline' ? pipeline.snapshot(chat, yield* history(chat)) : snapshot(chat);
      if (state.run || state.pendingHuman || state.recoveryRequired) {
        active.push({ projectId: chat.projectId, chatId: chat.id, ...state });
      }
      yield;
    }
    const { scenarios, defaults } = authController.snapshot();
    return { v: 1, enabled: true, scenarios, defaults, running: occupied.size,
      pendingHuman: active.filter(s => s.pendingHuman).length, chats: active };
  }
  return { scopes, chats, occupied, busy, aggregate, history };
}
