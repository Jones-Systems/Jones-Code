import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { modelSelectionsEqual } from "@t3tools/shared/model";
type Projection = Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads"> &
  Partial<Pick<OrchestrationV2ThreadProjection, "runs">>;
/** Captured root execution owns the conversation; saved defaults describe future admission. */
export function executionProjection<P extends Projection>(projection: P): P {
  const live = projection.runs
    ?.filter(
      (run) =>
        run.activeAttemptId !== null && ["starting", "running", "waiting"].includes(run.status),
    )
    .toSorted((a, b) => b.ordinal - a.ordinal)[0];
  const captured =
    live ??
    projection.runs
      ?.filter(
        (run) => run.startedAt !== null && run.status !== "queued" && run.status !== "rolled_back",
      )
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
  const activeProvider = projection.providerThreads.find(
    (row) => row.id === projection.thread.activeProviderThreadId,
  );
  const capturedProvider =
    captured === undefined
      ? undefined
      : projection.providerThreads.find((row) => row.id === captured.providerThreadId);
  // A cross-account steering restart that failed before releasing the source account restores
  // activeProviderThreadId to the unreleased owner while the failed run retains its unstarted
  // destination providerThreadId. Classify subsequent switches against that restored owner.
  const unreleasedActiveOwner =
    live === undefined &&
    captured?.status === "failed" &&
    activeProvider !== undefined &&
    capturedProvider !== undefined &&
    activeProvider.id !== capturedProvider.id &&
    capturedProvider.status === "not_loaded" &&
    capturedProvider.runtimeIdentity === undefined;
  const provider = unreleasedActiveOwner ? activeProvider : (capturedProvider ?? activeProvider);
  const modelSelection: ModelSelection =
    unreleasedActiveOwner || captured === undefined
      ? {
          ...projection.thread.modelSelection,
          instanceId: provider?.providerInstanceId ?? projection.thread.modelSelection.instanceId,
        }
      : captured.modelSelection;
  return {
    ...projection,
    thread: {
      ...projection.thread,
      modelSelection,
      providerInstanceId: modelSelection.instanceId,
      activeProviderThreadId: provider?.id ?? projection.thread.activeProviderThreadId,
    },
  };
}

/**
 * The provider instance a checkpoint rollback rewinds. Jones saves a queued pick as the thread's
 * default before its provider starts, so the active provider thread names it, not that default.
 */
export function rollbackProviderInstance(
  thread: OrchestrationV2ThreadProjection["thread"],
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
): ModelSelection["instanceId"] {
  return executionProjection({ thread, providerThreads: [providerThread] }).thread.modelSelection
    .instanceId;
}

/**
 * The selection a checkpoint rollback reopens. The rewound runs captured it; a queued pick saved
 * for a later run is not the conversation being rewound.
 */
export function rollbackSelection(context: {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly runsToRollback: ReadonlyArray<OrchestrationV2Run>;
}): ModelSelection {
  return executionProjection({
    thread: context.thread,
    providerThreads: context.providerThread === undefined ? [] : [context.providerThread],
    runs: context.runsToRollback,
  }).thread.modelSelection;
}

/**
 * Jones saves a queued message's explicit pick as the default when it is sent; upstream applies it
 * when that run starts. Work that goes ahead of those picks, or drains the running provider's own
 * output, takes the selection in effect before them. A later save stays newer and wins.
 */
export function selectionAheadOfQueuedPicks(
  saved: Pick<OrchestrationV2ThreadProjection["thread"], "modelSelection" | "updatedAt">,
  inEffect: ModelSelection,
  queuedPicks: ReadonlyArray<Pick<OrchestrationV2Run, "modelSelection" | "requestedAt">>,
): ModelSelection {
  const savedByQueuedPick = queuedPicks.some(
    (run) =>
      modelSelectionsEqual(run.modelSelection, saved.modelSelection) &&
      !DateTime.isGreaterThan(saved.updatedAt, run.requestedAt),
  );
  return savedByQueuedPick ? inEffect : saved.modelSelection;
}

export function executionWorkspace(
  worktreePath: string | null,
  session: Pick<OrchestrationV2ProviderSession, "cwd" | "capabilities"> | undefined,
): string {
  // A pooled process keeps its opener's cwd; each conversation supplies its own workspace.
  return (
    (session?.capabilities.sessions.supportsMultipleProviderThreadsPerSession
      ? (worktreePath ?? session.cwd)
      : (session?.cwd ?? worktreePath)) ?? "<unresolved-workspace>"
  );
}
