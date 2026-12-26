import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

const MAX_NAMED_TASKS = 3;

/** Reads only what can hold a session busy, so a refusal stays cheap. */
export const BACKGROUND_BLOCKER_RECORD_FILTER = {
  subagentStatuses: ["pending", "running", "waiting"],
  turnItemTypes: ["command_execution"],
  turnItemStatuses: ["running"],
} as const;

// Descriptions, prompts and command lines can hold private text, so only IDs are shown.
const taskName = (kind: string, id: string) =>
  /^[\w:.%-]{1,200}$/u.test(id) ? `${kind} ${id}` : `an unnamed ${kind}`;

/** Names the session, and any task it lists, that keeps a worktree change from ending it. */
export function describeBackgroundBlocker(input: {
  readonly session: Pick<
    OrchestrationV2ThreadProjection["providerSessions"][number],
    "id" | "providerInstanceId"
  >;
  readonly providerThreads: OrchestrationV2ThreadProjection["providerThreads"];
  readonly subagents: OrchestrationV2ThreadProjection["subagents"];
  readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
}): string {
  const owned = input.providerThreads.filter(
    (thread) => thread.providerSessionId === input.session.id,
  );
  const ownedIds = new Set<string | null>(owned.map((thread) => thread.id));
  const names = new Set<string>();
  for (const thread of owned) {
    for (const task of thread.pendingBackgroundTasks ?? [])
      names.add(taskName(task.kind.replaceAll("_", " "), task.taskId));
  }
  for (const subagent of input.subagents) {
    // An app-owned child runs in a session of its own.
    if (subagent.origin === "provider_native" && ownedIds.has(subagent.providerThreadId))
      names.add(taskName("subagent", subagent.nativeTaskRef?.nativeId ?? subagent.id));
  }
  if (names.size === 0) {
    for (const item of input.turnItems) {
      if (ownedIds.has(item.providerThreadId ?? null)) names.add(taskName("command", item.id));
    }
  }
  const session = `${taskName("session", input.session.id)} (${input.session.providerInstanceId})`;
  if (names.size === 0)
    return `Blocked by ${session}. It lists no task, so it may hold a scheduled wakeup or a result it has not delivered.`;
  const shown = [...names].slice(0, MAX_NAMED_TASKS).join(", ");
  const more = names.size - MAX_NAMED_TASKS;
  return `Blocked by ${session}: ${shown}${more > 0 ? ` and ${more} more` : ""}.`;
}
