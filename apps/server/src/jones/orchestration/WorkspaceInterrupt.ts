import type { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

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
