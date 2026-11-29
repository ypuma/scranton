// The end of the Chat transcript while a run is going: one entry per agent that is working now, like a message
// being written - who, what it is doing, and what its model is reasoning or writing at this moment. The entries
// are no part of the conversation (chat-entries.js): they go when the agent's turn is over and its message or
// tool line takes their place. A store; the Chat view island draws it (model text only as text, no live region).

// The agents the transcript shows as working: every one that is busy, in the order of the run view.
export function workingAgents(view) {
  return view?.live ? view.agents.filter((a) => a.busy) : [];
}

// openThinking(): show the Thinking view (the whole stream of every agent).
export function createChatLive({ openThinking = null } = {}) {
  const listeners = new Set();
  let snap = { agents: [], canThink: Boolean(openThinking) };
  const notify = () => { for (const fn of listeners) fn(); };
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render(view) {
      snap = { ...snap, agents: workingAgents(view) };
      notify();
    },
    openThinking: () => openThinking?.(),
    reset() {
      snap = { ...snap, agents: [] };
      notify();
    },
  };
}
