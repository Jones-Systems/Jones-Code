import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { WorktreeMcpContinuationStatus } from "@t3tools/contracts/worktreeMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import * as Conversation from "../conversationWorkspace/ConversationPolicy.ts";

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

export const pendingResume = (
  queued: readonly OrchestrationV2Run[],
  messages: readonly OrchestrationV2ConversationMessage[],
) => {
  const resume = messages.find(isHandoffResume);
  return resume && queued.find((run) => run.userMessageId === resume.id && !run.queueHeld);
};

/** A live setup blocks every automatic queue start. Nothing survives a process restart.
 * Release on errors too: the caller may have detached before its tool got a reply. */
export const makeSetupGate = <Error>(
  advance: (threadId: ThreadId) => Effect.Effect<void, Error>,
) => {
  const active = new Set<ThreadId>();
  const withHandoffSetup = <A, E, R>(threadId: ThreadId, work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => active.add(threadId)),
      () => work,
      () =>
        Effect.sync(() => active.delete(threadId)).pipe(
          Effect.andThen(advance(threadId)),
          Effect.ignore({ log: "Warn" }),
        ),
    );
  return { withHandoffSetup, active: (threadId: ThreadId) => active.has(threadId) };
};

/** A retry reports the original notification even if the bind events have been pruned. */
export const afterSetup = Effect.fn("WorkspaceInterrupt.afterSetup")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  threadId: ThreadId,
  messageId: MessageId,
  agentCall: boolean,
) {
  const skipped: WorktreeMcpContinuationStatus = { status: "skipped" };
  if (!agentCall) return skipped;
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageIds: [messageId],
  });
  return messages.some((message) => message.id === messageId && isHandoffResume(message))
    ? ({ status: "scheduled", delivery: "queued" } as const)
    : skipped;
});

/** Outside the live gate, an unfinished journal belongs to an abandoned handoff. */
export const resumeDecision = Effect.fn("WorkspaceInterrupt.resumeDecision")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
) {
  const commandKey = message.id.slice(resumePrefix.length);
  if (yield* stoppedSinceAttach(sql, threadId, bindCommandIds(commandKey, threadId)))
    return "cancel" as const;
  const setup = yield* Conversation.recoverCommittedHandoff(sql, threadId, commandKey);
  const warning = Conversation.setupNote(setup);
  if (!warning || message.text.includes(warning)) return message;
  return { ...message, text: `${message.text} ${warning}` };
});
