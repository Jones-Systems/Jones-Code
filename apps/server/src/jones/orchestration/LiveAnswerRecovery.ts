import { CommandId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { processLossCancellation } from "./SteerRecovery.ts";

export const answerDeliveryFailureCommandId = (original: CommandId) =>
  CommandId.make(`${original}:delivery-failed`);

/** Recover missing notices from retained terminal callbacks, including earlier startup retirement. */
export const recoverLiveAnswerDelivery = Effect.fn("LiveAnswerRecovery.recover")(function* (
  sql: SqlClient.SqlClient,
  dispatch: OrchestratorV2["Service"]["dispatch"],
) {
  const retired = yield* sql<{
    readonly command_id: string;
    readonly thread_id: string;
    readonly request_id: string;
    readonly attempt_count: number;
    readonly status: "cancelled" | "failed";
  }>`
    SELECT effect.command_id, effect.thread_id, request.runtime_request_id AS request_id,
      effect.attempt_count, effect.status
    FROM orchestration_v2_effect_outbox AS effect
    JOIN orchestration_command_receipts AS answer
      ON answer.command_id = effect.command_id AND answer.aggregate_kind = 'thread'
      AND answer.aggregate_id = effect.thread_id AND answer.command_type = 'runtime-request.respond'
      AND answer.status = 'accepted'
    JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = effect.thread_id AND thread.deleted_at IS NULL
    JOIN orchestration_v2_projection_runtime_requests AS request
      ON request.thread_id = effect.thread_id AND request.status = 'resolved'
      AND request.runtime_request_id = CASE WHEN json_valid(effect.payload_json)
        THEN json_extract(effect.payload_json, '$.requestId') END
      AND CASE WHEN json_valid(request.payload_json) AND json_valid(effect.payload_json) THEN
        json_extract(request.payload_json, '$.responseCapability.type') = 'live'
        AND json_extract(request.payload_json, '$.responseCapability.providerSessionId')
          = json_extract(effect.payload_json, '$.providerSessionId') END
    WHERE effect.effect_type = 'runtime-request.respond'
      AND (effect.status = 'failed'
        OR (effect.status = 'cancelled' AND effect.last_error = ${processLossCancellation}))
      AND effect.effect_id = 'effect:' || effect.command_id || ':runtime-request.respond:' || request.runtime_request_id
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts AS notice
        WHERE notice.command_id = effect.command_id || ':delivery-failed'
          AND notice.aggregate_kind = 'thread' AND notice.aggregate_id = effect.thread_id
          AND notice.command_type = 'runtime-request.delivery.fail' AND notice.status = 'accepted'
      )
    ORDER BY effect.created_at, effect.effect_id
  `.pipe(NodeSqliteClient.readOnly);

  for (const row of retired) {
    const commandId = answerDeliveryFailureCommandId(CommandId.make(row.command_id));
    const processLoss = row.attempt_count === 0 ? "unclaimed" : "claimed";
    yield* dispatch({
      type: "runtime-request.delivery.fail",
      commandId,
      threadId: ThreadId.make(row.thread_id),
      requestId: RuntimeRequestId.make(row.request_id),
      ...(row.status === "cancelled" ? { processLoss } : {}),
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Failed to record retired answer delivery", { commandId, cause }),
      ),
    );
  }
});
