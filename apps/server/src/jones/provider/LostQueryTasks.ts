import type { OrchestrationV2PendingBackgroundTask as Task } from "@t3tools/contracts/orchestrationV2";

// A query can report its loss after its last roster update, or without sending that update.
// Keep the loss in both cases, but never remove a replacement using the same native task ID.
export function lostQueryTasks(roster: readonly Task[], reported: readonly Task[]) {
  const stored = new Map(roster.map((task) => [task.taskId, task]));
  const capturedTasks = new Map<string, Task>();
  const lostTasks: Task[] = [];
  for (const task of reported) {
    const current = stored.get(task.taskId);
    if (current !== undefined) {
      if (
        task.kind !== current.kind ||
        (task.runId !== undefined && current.runId !== undefined && task.runId !== current.runId) ||
        (task.attemptId !== undefined &&
          current.attemptId !== undefined &&
          task.attemptId !== current.attemptId) ||
        (task.nativeItemId !== undefined &&
          current.nativeItemId !== undefined &&
          task.nativeItemId !== current.nativeItemId)
      )
        continue;
      capturedTasks.set(task.taskId, current);
    }
    lostTasks.push(current === undefined ? task : { ...current, ...task });
  }
  return { capturedTasks, lostTasks };
}
