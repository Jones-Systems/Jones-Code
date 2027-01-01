import { ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Nothing was detached: the source keeps the thread, so there is no retirement to await. */
export class ProviderTransferRefused extends Schema.TaggedError<ProviderTransferRefused>()(
  "ProviderTransferRefused",
  {
    providerSessionId: ProviderSessionId,
    reason: Schema.Literals(["exit_unprovable", "work_may_continue", "source_replaced"]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "exit_unprovable":
        return "The previous provider cannot prove its agent exited, so the thread stays attached to it.";
      case "work_may_continue":
        return "The previous provider's subagents could keep working after the switch, so the thread stays with that provider. Switch again once they finish.";
      case "source_replaced":
        return "A newer agent took over the previous provider session, so it was left running.";
    }
  }
}
const isProviderTransferRefused = Schema.is(ProviderTransferRefused);

export function findTransferRefusal(value: unknown): ProviderTransferRefused | undefined {
  const pending = [value];
  const seen = new Set<unknown>();
  for (let remaining = 64; pending.length > 0 && remaining > 0; remaining -= 1) {
    const current = pending.pop();
    if (isProviderTransferRefused(current)) return current;
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    if (Cause.isCause(current)) {
      for (const reason of current.reasons) {
        if (reason._tag === "Fail") pending.push(reason.error);
        if (reason._tag === "Die") pending.push(reason.defect);
      }
    }
    if ("cause" in current) pending.push(current.cause);
  }
  return undefined;
}

interface TransferSource {
  readonly runtime: Pick<
    ProviderAdapterSessionRuntime,
    | "retireThreadForTransfer"
    | "closedProcessesExited"
    | "backgroundTasksEndWithProcess"
    | "closeMayLeaveWork"
  >;
  readonly supportsMultipleProviderThreads: boolean;
}

/** Without a per-thread retirement, closing the thread's own session is the exit proof. */
export function closeProvesTransfer(source: TransferSource, sessionWide: boolean): boolean {
  return (
    source.runtime.retireThreadForTransfer === undefined &&
    sessionWide &&
    !source.supportsMultipleProviderThreads &&
    source.runtime.closedProcessesExited !== undefined &&
    source.runtime.backgroundTasksEndWithProcess === true
  );
}

/** Why detaching this thread now could not yield the proof that admits its replacement. */
export const transferObstacle = Effect.fn("jones.transferObstacle")(function* (
  source: TransferSource & { readonly attachedThreadIds: ReadonlySet<ThreadId> },
  threadId: ThreadId,
) {
  if (source.runtime.retireThreadForTransfer !== undefined) return undefined;
  const othersAttached = [...source.attachedThreadIds].some((attached) => attached !== threadId);
  if (!closeProvesTransfer(source, !othersAttached)) return "exit_unprovable" as const;
  return (yield* source.runtime.closeMayLeaveWork ?? Effect.succeed(false))
    ? ("work_may_continue" as const)
    : undefined;
});

/**
 * Sources that kept a thread after refusing to hand it over. While one stays attached, no other
 * session may open for that thread.
 */
export function makeTransferRefusals() {
  const refused = new WeakMap<object, Set<ThreadId>>();
  return {
    retain: (runtime: object, threadId: ThreadId) => {
      const threads = refused.get(runtime) ?? new Set<ThreadId>();
      threads.add(threadId);
      refused.set(runtime, threads);
    },
    blocks: (
      entries: Iterable<{
        readonly runtime: object;
        readonly attachedThreadIds: ReadonlySet<ThreadId>;
      }>,
      input: { readonly threadId: ThreadId; readonly source?: object | undefined },
    ): boolean => {
      for (const entry of entries)
        if (
          entry.runtime !== input.source &&
          entry.attachedThreadIds.has(input.threadId) &&
          refused.get(entry.runtime)?.has(input.threadId) === true
        )
          return true;
      return false;
    },
  };
}

interface TransferSessions {
  readonly canProveThreadTransfer?: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
  }) => Effect.Effect<boolean>;
}

/** Whether a live session among these holds the thread and could never prove it let go. */
export const anySourceKeepsThread = (
  sessions: TransferSessions,
  threadId: ThreadId,
  providerSessionIds: ReadonlyArray<ProviderSessionId>,
): Effect.Effect<boolean> =>
  Effect.forEach(
    providerSessionIds,
    (providerSessionId) =>
      sessions.canProveThreadTransfer?.({ threadId, providerSessionId }) ?? Effect.succeed(true),
  ).pipe(Effect.map((proved) => proved.includes(false)));

/** Whether the session running this run could ever hand its thread to another provider. */
export const canProveProviderSwitch = (
  sessions: TransferSessions,
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: Pick<OrchestrationV2Run, "threadId" | "providerThreadId">,
): Effect.Effect<boolean> => {
  const source = projection.providerThreads.find((thread) => thread.id === run.providerThreadId);
  return source?.providerSessionId == null
    ? Effect.succeed(true)
    : anySourceKeepsThread(sessions, run.threadId, [source.providerSessionId]).pipe(
        Effect.map((kept) => !kept),
      );
};
