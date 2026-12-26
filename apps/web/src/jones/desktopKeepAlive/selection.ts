import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

type ShellRow = Pick<OrchestrationV2ThreadShell, "id" | "status">;

/** One selector per environment. Only a change in membership needs to revisit detail mounts. */
export function createRunningThreadSelector(isRunning: (status: ShellRow["status"]) => boolean) {
  // Reuse the ID buffer across shell edits. Never mutate a set an atom already returned.
  const ordered: ThreadId[] = [];
  let members: ReadonlySet<ThreadId> = new Set();

  return (threads: ReadonlyArray<ShellRow>) => {
    let count = 0;
    let changed = false;
    for (const thread of threads) {
      if (!isRunning(thread.status)) continue;
      if (ordered[count] !== thread.id) {
        ordered[count] = thread.id;
        changed = true;
      }
      count++;
    }
    if (!changed && count === ordered.length) return members;
    ordered.length = count;

    const next = new Set(ordered);
    if (next.size !== members.size || ordered.some((id) => !members.has(id))) {
      members = next;
    }
    return members;
  };
}
