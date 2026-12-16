import { quotePathArgument } from './run-summary.js';
import { GoalProgress } from './goal-progress.js';
import { previewUndo } from './restore-points.js';
import { readRunLease } from './run-lease.js';

export function goalStatus(goal, hiveDir, data, session = false) {
  const progress = new GoalProgress(hiveDir, goal);
  const { options, tokenLimit, attemptLog, ...status } = goal;
  const { budget, milestones, state, history } = progress;
  const target = `--data ${quotePathArgument(data)} --project ${goal.projectId}`;
  const finished = ['complete', 'abandoned'].includes(goal.status);
  const budgetPause = budget.remaining === 0 && !finished;
  const fallback = goal.status === 'paused' ? { kind: 'interrupted', reason: goal.summary ?? 'The previous attempt did not finish.', needed: 'Resume to inspect the saved workspace and continue.' } : null;
  const inspection = ['paused', 'owned'].includes(goal.status) ? progress.pendingInspection : null;
  let pause = finished ? null : inspection ?? state.pause ?? fallback;
  const acknowledge = ['recovery', 'uncertain_tool'].includes(pause?.kind);
  if (budgetPause) {
    const minimum = budget.used - budget.limit + 1;
    const needed = minimum > Number.MAX_SAFE_INTEGER - budget.limit ? 'The goal has reached the maximum token limit.'
      : `Use --extend-tokens to add at least ${minimum} token${minimum === 1 ? '' : 's'} to the goal budget.`;
    pause = acknowledge ? { ...pause, needed: `${pause.needed} ${needed}` }
      : { kind: 'budget', reason: `Goal token budget exhausted (${budget.used} recorded of ${budget.limit}).`, needed };
  }
  const command = session ? '/goal resume' : `scranton goal resume ${target}`;
  const resume = ['ready', 'paused', 'owned'].includes(goal.status) ? command : null;
  const extendBy = budgetPause ? Math.min(Number.MAX_SAFE_INTEGER - budget.limit, Math.max(budget.limit, budget.used - budget.limit + 1)) : 0;
  return { ...status, budget, milestones, history, historyMissing: Math.max(0, goal.attempts - history.length),
    lastProgress: state.lastProgress ?? null, pause,
    finalQA: state.finalQA ?? null, feedback: state.finalQA?.text ?? state.legacyFeedback ?? goal.feedback,
    continueCommand: resume && (!budgetPause || extendBy > 0) ? resume + (extendBy ? ` --extend-tokens ${extendBy}` : '')
      + (acknowledge ? ' --acknowledge-uncertain' : '') : null,
    recoverCommand: goal.status === 'owned' ? `scranton recover ${target} --chat ${goal.chatId}` : null
  };
}

export async function goalUndoPreview(registry, project, goal, hiveDir, busy = () => false) {
  const checkIdle = () => {
    if (registry.listChats(project.id).some(c => c.error || readRunLease(c.hiveDir) || busy(c)))
      throw Object.assign(Error('Stop or recover active runs in this project before previewing undo.'), { status: 409 });
    const current = registry.projectGoal(project.id);
    if (current?.chatId !== goal.chatId || current.runId !== goal.runId)
      throw Object.assign(Error('Goal changed. Refresh its status and preview again.'), { status: 409 });
  };
  checkIdle();
  const history = new GoalProgress(hiveDir, goal).history;
  const preview = await previewUndo({ hiveDir, workspace: project.workspace, history });
  checkIdle();
  return { projectId: project.id, chatId: goal.chatId, runId: goal.runId, historyMissing: goal.attempts - history.length, ...preview };
}
