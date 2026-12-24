import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import {
  decodeOrchestrationEffectPayloadV2,
  EffectOutboxError,
  type OrchestrationEffectV2,
} from "../../orchestration-v2/EffectOutbox.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { makeRuntimeStopMethods } from "../runtime/RuntimeStopSqlite.ts";
import { sameOperationRequest } from "../workspaceLifecycle/NativeOperation.ts";
import { maySettleRecoveryStartFailure } from "./RecoveryStartParentStop.ts";
import { recoveryResendEffect } from "./UnsentStartProof.ts";

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class RecoveryStartDenial extends Context.Service<
  RecoveryStartDenial,
  {
    readonly withClaimTransaction: EventSinkV2["Service"]["withProviderBatch"];
    readonly settle: (
      effect: OrchestrationEffectV2,
      now: DateTime.Utc,
      phase?: "claimed-failure",
    ) => Effect.Effect<void, unknown>;
  }
>()("t3/jones/provider/RecoveryStartDenial") {}

const make = Effect.gen(function* () {
  const sink = yield* EventSinkV2;
  const receipts = yield* CommandReceiptStoreV2;
  const projections = yield* ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const stops = makeRuntimeStopMethods(sql);
  const ids = yield* IdAllocator.IdAllocatorV2;

  // A start or restart with no reliable run attribution still counts as possible custody.
  const predecessorRunId = sql`CASE WHEN json_valid(payload_json) THEN CASE
    WHEN json_type(payload_json, '$.request') IS NULL
      AND json_type(payload_json, '$.nativeCreationExecutionReference') IS NULL
      AND json_extract(payload_json, '$.type') IS effect_type
      AND json_type(payload_json, '$.runId') IS 'text'
      THEN NULLIF(trim(json_extract(payload_json, '$.runId')), '')
    WHEN json_type(payload_json, '$.type') IS NULL
      AND json_type(payload_json, '$.runId') IS NULL
      AND json_type(payload_json, '$.nativeCreationExecutionReference') IS 'object'
      AND json_extract(payload_json, '$.request.type') IS effect_type
      AND json_type(payload_json, '$.request.runId') IS 'text'
      THEN NULLIF(trim(json_extract(payload_json, '$.request.runId')), '')
  END END`;

  const settle = Effect.fn("RecoveryStartDenial.settle")(function* (
    effect: OrchestrationEffectV2,
    now: DateTime.Utc,
    phase?: "claimed-failure",
  ) {
    const { request, threadId } = effect;
    const claimed = phase === "claimed-failure";
    if (
      request.type !== "provider-turn.start" ||
      effect.nativeCreationExecutionReference !== undefined ||
      effect.attemptCount !== (claimed ? 1 : 0)
    )
      return;
    const { runId } = request;
    const prefix = `effect:restart-resend:${runId}:`;
    const payload = decodePayload(effect.payloadIdentity);
    if (
      !effect.id.startsWith(prefix) ||
      Option.isNone(payload) ||
      !sameOperationRequest(payload.value, request)
    )
      return;
    const commandId = CommandId.make(effect.id.slice(prefix.length));
    const receipt = Option.getOrUndefined(yield* receipts.getByCommandId(commandId));
    if (
      receipt?.threadId !== threadId ||
      receipt.status !== "accepted" ||
      receipt.error !== null ||
      receipt.commandType !== "provider-runtime.reconcile"
    )
      return;
    const events = yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect);
    if (events.at(-1)?.sequence !== receipt.resultSequence) return;
    const [origin, duplicate] = events.filter(
      ({ event }) =>
        event.type === "run.updated" && event.threadId === threadId && event.runId === runId,
    );
    const recorded = origin?.event;
    if (
      duplicate !== undefined ||
      recorded?.type !== "run.updated" ||
      recorded.payload.rootNodeId === null
    )
      return;
    const expected = recoveryResendEffect(recorded.payload, commandId);
    if (expected.commandId !== effect.commandId || expected.id !== effect.id) return;

    const { runs, attempts, nodes, providerTurns } = yield* projections.getRunProviderRecords(
      threadId,
      runId,
      recorded.payload.rootNodeId,
    );
    const run = runs[0];
    const attempt = attempts[0];
    const root = nodes[0];
    if (
      run?.status !== "starting" ||
      run.startedAt !== null ||
      run.completedAt !== null ||
      run.restartContinuationOfRunId !== undefined ||
      !sameOperationRequest(run, recorded.payload) ||
      attempt?.id !== run.activeAttemptId ||
      attempt.runId !== run.id ||
      attempt.reason !== "initial" ||
      attempt.attemptOrdinal !== 1 ||
      attempt.status !== "pending" ||
      attempt.startedAt !== null ||
      attempt.completedAt !== null ||
      attempt.providerTurnId !== null ||
      attempt.providerSettlement != null ||
      attempt.nativeThreadId !== undefined ||
      attempt.providerThreadId !== run.providerThreadId ||
      attempt.providerInstanceId !== run.providerInstanceId ||
      attempt.rootNodeId !== run.rootNodeId ||
      root?.id !== run.rootNodeId ||
      root.threadId !== threadId ||
      root.runId !== run.id ||
      root.rootNodeId !== root.id ||
      root.kind !== "root_turn" ||
      root.status !== "pending" ||
      root.startedAt !== null ||
      root.completedAt !== null ||
      root.providerTurnId !== null ||
      providerTurns.length !== 0
    )
      return;

    // The reconciliation receipt certifies the original input. Recheck custody in
    // case another start or restart took over the same run after reconciliation.
    const predecessors = yield* sql<{
      readonly effect_type: string;
      readonly payload_json: string;
      readonly status: string;
      readonly attempt_count: number;
      readonly lease_owner: string | null;
      readonly completed_at: string | null;
    }>`SELECT effect_type, payload_json, status, attempt_count, lease_owner, completed_at
      FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId} AND effect_id != ${effect.id}
        AND effect_type IN ('provider-turn.start', 'provider-turn.restart')
        AND COALESCE(${predecessorRunId}, ${runId}) = ${runId}`;
    if (predecessors.length === 0) return;
    for (const row of predecessors) {
      if (
        row.status !== "cancelled" ||
        row.attempt_count !== 0 ||
        row.lease_owner !== null ||
        row.completed_at === null
      )
        return;
      const decoded = yield* Effect.option(decodeOrchestrationEffectPayloadV2(row.payload_json));
      if (Option.isNone(decoded)) return;
      const { request } = decoded.value;
      if (
        "nativeCreationExecutionReference" in decoded.value ||
        (request.type !== "provider-turn.start" && request.type !== "provider-turn.restart") ||
        request.type !== row.effect_type ||
        request.runId !== runId
      )
        return;
    }

    if (
      claimed &&
      ((yield* stops.hasRunFence(threadId, runId)) ||
        (yield* stops.hasAttributedRunStop(threadId, runId)))
    )
      return;
    const stopped = yield* projections.hasRunInterruptRequest(threadId, runId);
    if (
      claimed &&
      !(yield* maySettleRecoveryStartFailure(sql, threadId, runId, { expectedRun: run }))
    ) {
      // Keep a settlement owner while fan-out can still commit the child's Stop.
      // Once fan-out settles its marker can still authorize local interruption.
      return yield* new EffectOutboxError({
        operation: "claim",
        effectId: effect.id,
        cause: "Recovered start settlement is waiting for an accepted ancestor Stop.",
      });
    }

    const status = stopped ? "interrupted" : "failed";
    const notice: OrchestrationV2TurnItem = {
      id: ids.derive.runSignalTurnItem({
        runId,
        signal: stopped
          ? "interrupt-result"
          : claimed
            ? "recovery-start-failed"
            : "recovery-start-denied",
      }),
      ...(stopped
        ? {
            type: "run_interrupt_result" as const,
            title: "Interrupted",
            message: "Recovered run interrupted before provider start",
          }
        : {
            type: "error" as const,
            title: claimed ? "Recovered turn could not start" : "Recovered turn did not start",
            failure: makeProviderFailure({
              class: "provider_error",
              message: claimed
                ? "The recovered start could not be confirmed. It will not be retried automatically."
                : "The recovered start was blocked before contacting the provider.",
              retryable: false,
            }),
          }),
      threadId,
      runId,
      nodeId: root.id,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: stopped
        ? ids.derive.runSignalTurnItem({ runId, signal: "interrupt-request" })
        : null,
      ordinal: yield* projections.getNextTurnItemOrdinal(threadId),
      status,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const updates = [
      { type: "turn-item.updated", payload: notice },
      { type: "run.updated", payload: { ...run, status, completedAt: now } },
      { type: "run-attempt.updated", payload: { ...attempt, status, completedAt: now } },
      { type: "node.updated", payload: { ...root, status, completedAt: now } },
    ] as const;
    const written = yield* sink.writeIfRunCurrent({
      threadId,
      runId,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      events: yield* Effect.forEach(updates, (update) =>
        ids.allocate.event({ threadId }).pipe(
          Effect.map((id): OrchestrationV2DomainEvent => ({
            ...update,
            id,
            threadId,
            runId,
            nodeId: root.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          })),
        ),
      ),
    });
    if (!written.committed)
      return yield* new EffectOutboxError({
        operation: "claim",
        effectId: effect.id,
        cause: "Recovered start failure could not settle the exact active attempt.",
      });
  });
  return RecoveryStartDenial.of({ withClaimTransaction: sink.withProviderBatch, settle });
});

export const layer = Layer.effect(RecoveryStartDenial, make);
