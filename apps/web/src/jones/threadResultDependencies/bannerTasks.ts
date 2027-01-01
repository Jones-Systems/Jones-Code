import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

type BannerShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "pendingBackgroundTasks" | "activityRunStatus" | "status"
>;

export function deriveDependencyBannerTasks(
  input: Omit<Parameters<typeof derivePendingBackgroundWork>[0], "dependencies"> & {
    readonly threadId: ThreadId;
    readonly shell?: BannerShell | null | undefined;
    /** Both watermarks use the global orchestration event sequence, including thread-filtered reads. */
    readonly detailAppliedSequence?: number | null | undefined;
    readonly shellSnapshotSequence?: number | null | undefined;
  },
) {
  const shell = input.shell?.id === input.threadId ? input.shell : null;
  const activity = shell?.activityRunStatus === undefined ? shell?.status : shell.activityRunStatus;
  const shellWorking =
    activity === "preparing" || activity === "starting" || activity === "running";
  const detailIsCurrent =
    input.detailAppliedSequence != null &&
    input.shellSnapshotSequence != null &&
    input.detailAppliedSequence >= input.shellSnapshotSequence;
  const terminalTaskIds = new Set(
    detailIsCurrent
      ? input.turnItems.filter(turnItemUpdateCanEndBackgroundWork).map((item) => {
          const nativeId = item.nativeItemRef?.nativeId;
          return typeof nativeId === "string" && nativeId.length > 0 ? nativeId : String(item.id);
        })
      : [],
  );
  const dependencies = (shell?.pendingBackgroundTasks ?? []).filter(
    (task) => !terminalTaskIds.has(task.taskId),
  );
  // A PR watch belongs to the thread and stays visible during later foreground runs.
  if (shellWorking || input.hasActiveRun) {
    return dependencies.filter((task) => task.kind === "monitor" && isPullRequestWatchTask(task));
  }
  return derivePendingBackgroundWork({ ...input, dependencies });
}
