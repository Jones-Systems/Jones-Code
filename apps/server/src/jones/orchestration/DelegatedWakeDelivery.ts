import {
  CommandId,
  type MessageId,
  type RunId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { OrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import type { CommandReceiptV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

type NativeSteerOutcome = "accepted" | "refused" | "legacy";

/** A later turn on the same account cannot inherit a replay's right to observe delivery. */
export const isCurrentReplayOwner = (shell: OrchestrationV2ThreadShell | null, runId: RunId) =>
  shell !== null &&
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  shell.activeRunId === runId &&
  !(shell.latestRunId === runId && shell.latestRunStopRequested);

export const wakeSteerSettlementId = (effectId: string) =>
  CommandId.make(`command:mailbox-accepted:${effectId}`);

export const wakeSteerRedeliveryId = (effectId: string) =>
  CommandId.make(`command:mailbox-redeliver:${effectId}`);

export function restoredWakeQueuePosition(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  requestedAt: DateTime.Utc,
): number | undefined {
  const completionIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  const restoredAt = DateTime.toEpochMillis(requestedAt);
  let position: number | undefined;
  for (const run of projection.runs) {
    if (
      run.status === "queued" &&
      completionIds.has(run.userMessageId) &&
      DateTime.toEpochMillis(run.requestedAt) > restoredAt
    ) {
      const queuedPosition = run.queuePosition ?? run.ordinal;
      position = Math.min(position ?? queuedPosition, queuedPosition);
    }
  }
  return position;
}

// An earlier eventless receipt leaves a stopped wake eligible for retirement.
export const wakeSteerUnconfirmedId = (parentRunId: RunId, generation: number, stopped: boolean) =>
  CommandId.make(
    `command:mailbox-unconfirmed:${parentRunId}:${generation}${stopped ? ":stopped" : ""}`,
  );

export function unconfirmedWakeNotice(
  id: TurnItemId,
  run: OrchestrationV2Run,
  ordinal: number,
  now: DateTime.Utc,
): Omit<Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>, "id"> {
  return {
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: {
      id,
      type: "system_notice",
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: "Delegated result delivery not confirmed",
      message: "The delegated task result is saved. The agent can retrieve it with task_status.",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

export function provesWakeSteerAdmission(
  effect: OrchestrationEffectV2,
  receipt: CommandReceiptV2 | undefined,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  message: OrchestrationV2ConversationMessage,
  turn: OrchestrationV2ProviderTurn,
): boolean {
  return (
    effect.request.type === "provider-turn.steer" &&
    effect.request.messageId === message.id &&
    effect.request.providerTurnId === turn.id &&
    effect.request.providerThreadId === turn.providerThreadId &&
    effect.threadId === message.threadId &&
    effect.id === `effect:${effect.commandId}:provider-turn.steer:${turn.id}` &&
    effect.nativeCreationExecutionReference === undefined &&
    effect.payloadIdentity !== undefined &&
    receipt?.commandId === effect.commandId &&
    receipt.threadId === effect.threadId &&
    receipt.status === "accepted" &&
    receipt.commandType === "message.dispatch" &&
    receipt.resultSequence === events.at(-1)?.sequence &&
    events.some(
      ({ event }) =>
        event.type === "message.updated" &&
        event.threadId === message.threadId &&
        event.payload.id === message.id &&
        event.payload.runId === message.runId &&
        event.payload.delegatedCompletion?.parentRunId ===
          message.delegatedCompletion?.parentRunId &&
        event.payload.delegatedCompletion?.generation === message.delegatedCompletion?.generation,
    ) &&
    events.some(
      ({ event }) =>
        event.type === "turn-item.updated" &&
        event.threadId === message.threadId &&
        event.payload.type === "notification" &&
        event.payload.runId === message.runId &&
        event.payload.providerTurnId === turn.id &&
        event.payload.providerThreadId === turn.providerThreadId,
    )
  );
}

/** A native callback owns exactly the offer associated with this captured outbox claim. */
export function makeWakeSteerOutcomes(sql: SqlClient.SqlClient) {
  const present = makeJonesTablePresence(sql)("jones_wake_steer_outcomes");

  const record = Effect.fnUntraced(function* (
    effect: OrchestrationEffectV2,
    outcome: NativeSteerOutcome,
    nativeOfferId: string,
  ) {
    if (
      effect.request.type !== "provider-turn.steer" ||
      effect.attemptCount === 0 ||
      effect.payloadIdentity === undefined ||
      !(yield* present)
    )
      return;
    yield* sql`
      INSERT INTO jones_wake_steer_outcomes (effect_id, claim_attempt, outcome, native_offer_id)
      SELECT effect_id, attempt_count, ${outcome}, ${nativeOfferId}
      FROM orchestration_v2_effect_outbox
      WHERE effect_id = ${effect.id} AND command_id = ${effect.commandId}
        AND thread_id = ${effect.threadId} AND effect_type = 'provider-turn.steer'
        AND payload_json = ${effect.payloadIdentity} AND attempt_count = ${effect.attemptCount}
        AND (status IN ('succeeded', 'failed') OR (status = 'running' AND lease_owner = ${effect.leaseOwner}))
      ON CONFLICT(effect_id) DO NOTHING
    `;
  });

  const read = Effect.fnUntraced(function* (effect: OrchestrationEffectV2, messageId: MessageId) {
    if (
      effect.request.type !== "provider-turn.steer" ||
      effect.request.messageId !== messageId ||
      effect.attemptCount === 0 ||
      !(yield* present)
    )
      return undefined;
    const [row] = yield* sql<{ readonly outcome: NativeSteerOutcome }>`
      SELECT outcome FROM jones_wake_steer_outcomes
      WHERE effect_id = ${effect.id} AND claim_attempt = ${effect.attemptCount}
    `.pipe(NodeSqliteClient.readOnly);
    return row?.outcome;
  });

  const prune = Effect.gen(function* () {
    if (!(yield* present)) return;
    yield* sql`
      DELETE FROM jones_wake_steer_outcomes
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS effect
        WHERE effect.effect_id = jones_wake_steer_outcomes.effect_id
      )
    `;
  });
  return { record, read, prune };
}

/** Local turn setup can publish a running row before the adapter submits the prompt. */
export function provesDelegatedWakeStart(
  run: OrchestrationV2Run,
  attempt: OrchestrationV2RunAttempt | undefined,
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): boolean {
  if (attempt === undefined || attempt.id !== run.activeAttemptId || attempt.runId !== run.id)
    return false;
  return turns.some(
    (turn) =>
      turn.runAttemptId === attempt.id &&
      turn.providerThreadId === attempt.providerThreadId &&
      turn.promptDropped !== true &&
      ((attempt.providerSettlement?.runAttemptId === attempt.id &&
        attempt.providerSettlement.providerTurnId === turn.id) ||
        (turn.nodeId === attempt.rootNodeId &&
          (attempt.providerTurnId === null || turn.id === attempt.providerTurnId) &&
          turn.startedAt !== null &&
          turn.nativeTurnRef?.strength === "strong")),
  );
}
