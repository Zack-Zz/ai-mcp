import type { DeskTask } from './desktop-actions.js';
import type { Observation } from './desktop-hooks.js';

// All mutating helpers receive a private task copy, never the journal's current object.
export function startExecution(task: DeskTask) {
  const start = new Date().toISOString();
  task.startedAt ??= start;
  const ranges = (task.executionIntervals ??= []);
  if (ranges.length && !ranges.at(-1)?.end) return;
  if (ranges.length >= 256) {
    ranges.shift();
    task.executionIncomplete = true;
  }
  ranges.push({ start });
}

export function pauseExecution(task: DeskTask, at = new Date().toISOString()) {
  const open = task.executionIntervals?.at(-1);
  if (!open || open.end) return;
  if (Date.parse(at) < Date.parse(open.start)) {
    task.executionIncomplete = true;
    open.end = open.start;
  } else open.end = at;
}

export function observeRound(original: DeskTask, hook: Observation) {
  const t = structuredClone(original);
  t.hook = hook;
  t.decisionEpoch = (t.decisionEpoch ?? 0) + 1;
  if (t.workerRef && !['submitted', 'busy'].includes(hook.kind)) {
    pauseExecution(t, hook.at);
    if (hook.permissionDigest)
      t.permissionReceipts = [...(t.permissionReceipts ?? []), hook.permissionDigest].slice(-256);
  }
  return t;
}

export function pendingCorrection(t: DeskTask) {
  return !!(t.workerRef && !t.cancelling && t.phase === 'stopped' && t.issues.some((i) => !i.sent));
}

export function armCorrection(task: DeskTask) {
  if (!pendingCorrection(task)) return;
  // A ZCode turn may already have ended. Signal once if no receiver returns.
  if (task.feedbackDeadline === undefined) {
    task.feedbackDeadline = Date.now() + Math.min(task.spec.limits?.timeoutMs ?? 60000, 60000);
    task.decisionEpoch = (task.decisionEpoch ?? 0) + 1;
  }
}
export function overdueCorrection(t: DeskTask) {
  return (
    pendingCorrection(t) && t.feedbackDeadline !== undefined && Date.now() >= t.feedbackDeadline
  );
}

export function closeCancellation(t: DeskTask) {
  pauseExecution(t);
  delete t.cancelling;
  delete t.workerDeadline;
  delete t.feedbackDeadline;
  t.finishedAt ??= new Date().toISOString();
}
