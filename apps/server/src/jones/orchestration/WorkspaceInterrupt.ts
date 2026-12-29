import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { WorktreeMcpContinuationStatus } from "@t3tools/contracts/worktreeMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";

/** The interrupt a workspace change records on the run that asked for it. Nobody pressed Stop. */
export const WORKSPACE_CHANGED_REASON = "Workspace changed.";

/**
 * Whether an interrupt request is a Stop, from the owner or another agent. A Stop that interrupts
 * a run already ending for a workspace change replaces that run's request with its own.
 */
export const isStopRequest = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "run_interrupt_request" &&
  item.status !== "cancelled" &&
  (item.message !== WORKSPACE_CHANGED_REASON || item.stoppedBy !== undefined);

/** Identifies the message a worktree handoff sends once the thread is in its new checkout. */
export interface HandoffFollowUp {
  readonly commandId: CommandId;
  readonly callerRunId: RunId | null;
  /** Every command that can have attached the checkout; a retry can use a second one. */
  readonly bindCommandIds: ReadonlyArray<CommandId>;
}

export const CurrentHandoffFollowUp = Context.Reference<HandoffFollowUp | undefined>(
  "jones/orchestration/CurrentHandoffFollowUp",
  { defaultValue: () => undefined },
);

export class HandoffFollowUpStopped extends Schema.TaggedError<
  HandoffFollowUpStopped,
  { readonly brand: unique symbol }
>()("HandoffFollowUpStopped", {}) {
  override get message(): string {
    return "The thread was stopped before the worktree handoff's follow-up was sent.";
  }
}

export const isHandoffFollowUpStopped = Schema.is(HandoffFollowUpStopped);

/**
 * Whether a Stop was accepted since the checkout was attached. Receipts also cover a Stop that
 * found nothing left to interrupt. One that changed nothing shares the attach's sequence.
 */
export const stoppedSinceAttach = Effect.fn("WorkspaceInterrupt.stoppedSinceAttach")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  bindCommandIds: HandoffFollowUp["bindCommandIds"],
) {
  const rows = yield* sql`
    SELECT 1 FROM orchestration_command_receipts AS stopped
    WHERE stopped.aggregate_kind = 'thread' AND stopped.aggregate_id = ${threadId}
      AND stopped.status = 'accepted'
      AND stopped.command_type IN ('thread.stop', 'run.interrupt')
      AND stopped.result_sequence >= (
        SELECT MAX(attached.result_sequence) FROM orchestration_command_receipts AS attached
        WHERE ${sql.in("attached.command_id", bindCommandIds)} AND attached.status = 'accepted'
      )
    LIMIT 1`;
  return rows.length > 0;
});

/** Let an exclusive adapter report an unread steer before detach closes its stream. */
export const hasPendingDelegatedNotice = (store: ProjectionStoreV2Shape, threadId: ThreadId) =>
  store
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["notification"],
      turnItemStatuses: ["pending"],
    })
    .pipe(
      Effect.map(({ turnItems }) =>
        turnItems.some(
          (item) =>
            item.type === "notification" &&
            item.source.kind === "delegated_task" &&
            item.status === "pending",
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

export const bindCommandIds = (commandKey: string, member: string) => {
  const original = CommandId.make(`${commandKey}:bind:${encodeURIComponent(member)}`);
  return [original, CommandId.make(`${original}:resume`)] as const;
};

const resumePrefix = "conversation-resume:";
export const resumeMessageId = (commandKey: string) => MessageId.make(resumePrefix + commandKey);

export const isHandoffResume = (message: OrchestrationV2ConversationMessage) =>
  message.id.startsWith(resumePrefix) &&
  message.creationSource === "server" &&
  message.notification?.source.kind === "system";

/**
 * Read the original notification even if the bind events have been pruned or another run
 * retried the call. Wake the normal queue after setup without ever sending a second message.
 */
export const afterSetup = Effect.fn("WorkspaceInterrupt.afterSetup")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords" | "advanceHandoffQueue">,
  threadId: ThreadId,
  messageId: MessageId,
  agentCall: boolean,
) {
  const skipped: WorktreeMcpContinuationStatus = { status: "skipped" };
  if (!agentCall) return skipped;
  const { messages, runs } = yield* threads.getThreadRecords(threadId, ["messages", "runs"], {
    messageIds: [messageId],
    runForMessageId: messageId,
  });
  if (!messages.some((message) => message.id === messageId && isHandoffResume(message)))
    return skipped;
  if (
    runs.some((run) => run.userMessageId === messageId && run.status === "queued" && !run.queueHeld)
  )
    yield* threads.advanceHandoffQueue(threadId);
  return { status: "scheduled", delivery: "queued" } as const;
});

/**
 * Detach can finish the caller before setup has even started. Check the shared journal
 * on every attempt to start its resume, including queue recovery after a server restart.
 */
export const resumeDecision = Effect.fn("WorkspaceInterrupt.resumeDecision")(function* (
  sql: SqlClient.SqlClient,
  tables: JonesTablePresence,
  threadId: ThreadId,
  messageId: MessageId,
) {
  // A targeted run.interrupt need not hold the rest of the queue.
  const commandKey = messageId.slice(resumePrefix.length);
  if (yield* stoppedSinceAttach(sql, threadId, bindCommandIds(commandKey, threadId)))
    return "cancel" as const;
  if (!(yield* tables("jones_conversation_handoffs"))) return "hold" as const;
  const ready = yield* sql`
    SELECT 1 FROM jones_conversation_handoffs
    WHERE thread_id = COALESCE((
      SELECT json_extract(binding, '$.ownerThreadId') FROM jones_conversation_bindings
      WHERE thread_id = ${threadId}
    ), ${threadId})
    AND json_extract(record, '$.phase') IN ('setup_done','continuation_issued','done')`;
  return ready.length > 0 ? ("start" as const) : ("hold" as const);
});
