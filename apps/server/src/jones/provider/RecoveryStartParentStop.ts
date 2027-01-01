import {
  localTaskForRun,
  taskAdmittedBefore,
  TASK_OWNED_STOP_RECEIPT,
  stopFailoverEdges,
} from "../remoteDelegation/StopScope.ts";
import type { CommandId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { OrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import { EVENT_LOG_PRUNED_THROUGH_PROJECTION } from "../persistence/EventLogPruneBoundary.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { immediateDelegatedStartBirth, preparedStartBirth } from "./PreparedStartBirth.ts";

const recoveryStartCommandPrefix = "command:restart-resend:";

interface AcceptedDelegatedStopScope {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
}

export const AcceptedDelegatedStop = Context.Reference<AcceptedDelegatedStopScope | undefined>(
  "jones/provider/AcceptedDelegatedStop",
  { defaultValue: () => undefined },
);

const acceptedStopReceipt = (sql: SqlClient.SqlClient, scope: AcceptedDelegatedStopScope) => sql`
  SELECT rowid, result_sequence FROM orchestration_command_receipts
  WHERE command_id = ${scope.commandId} AND aggregate_kind = 'thread'
    AND aggregate_id = ${scope.threadId} AND command_type IN ('thread.stop', 'run.interrupt')
    AND status = 'accepted' AND error IS NULL
`;

// A retry of an automatic continuation inherits the original run's place in
// the Stop order. UNION bounds the walk even if a retained chain is malformed.
function continuationOrigins(sql: SqlClient.SqlClient, threadId: Statement.Fragment) {
  return sql`origins(run_id, source_id, payload_json) AS (
    SELECT run_id, run_id, payload_json FROM candidate_runs
    UNION
    SELECT origins.run_id, source.run_id, source.payload_json
    FROM origins
    JOIN orchestration_v2_projection_runs AS source ON source.thread_id = ${threadId}
      AND source.run_id = json_extract(origins.payload_json, '$.restartContinuationOfRunId')
  ), original_runs AS (
    SELECT run_id, source_id, payload_json FROM origins
    WHERE json_extract(payload_json, '$.restartContinuationOfRunId') IS NULL
  )`;
}

// A user can explicitly restart any run in a continuation chain. Use the
// active attempt's accepted birth for both start admission and delayed Stop.
function hasLaterSteeringAttempt(
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
) {
  return sql`EXISTS (
    SELECT 1 FROM origins AS execution
    JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.run_id = execution.source_id AND attempt.thread_id = ${threadId}
      AND attempt.attempt_id = json_extract(execution.payload_json, '$.activeAttemptId')
    JOIN orchestration_events AS birth
      ON birth.stream_id = ${threadId} AND birth.aggregate_kind = 'thread'
      AND birth.application_event_version = 2 AND birth.event_type = 'run-attempt.created'
      AND birth.sequence > stopped.result_sequence
      AND json_extract(birth.payload_json, '$.id') = attempt.attempt_id
      AND json_extract(birth.payload_json, '$.reason') = 'steering_restart'
    JOIN orchestration_command_receipts AS admitted ON admitted.command_id = birth.command_id
      AND admitted.aggregate_kind = 'thread' AND admitted.aggregate_id = ${threadId}
      AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND admitted.rowid > stopped.rowid AND admitted.result_sequence >= birth.sequence
    WHERE execution.run_id = ${runId}
  )`;
}

function delegatedAncestors(sql: SqlClient.SqlClient) {
  return sql`ancestors(thread_id) AS (
    SELECT parent_id FROM target WHERE relationship = 'subagent' AND parent_id IS NOT NULL
    UNION
    SELECT json_extract(parent.payload_json, '$.lineage.parentThreadId')
    FROM ancestors
    JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = ancestors.thread_id
    WHERE json_extract(parent.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_type(parent.payload_json, '$.lineage.parentThreadId') = 'text'
  )`;
}

function delegatedAncestorTarget(sql: SqlClient.SqlClient, threadId: Statement.Fragment) {
  return sql`target AS (
    SELECT json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id,
      json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  )`;
}

function excludesManualAttempt(
  sql: SqlClient.SqlClient,
  run: Statement.Fragment,
  ownerNode: Statement.Fragment,
) {
  return sql`NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
    WHERE attempt.thread_id = ${run}.thread_id AND attempt.run_id = ${run}.run_id
      AND json_extract(attempt.payload_json, '$.reason') = 'steering_restart'
      AND CASE WHEN ${ownerNode} IS NULL
        THEN attempt.attempt_id = json_extract(${run}.payload_json, '$.activeAttemptId')
        ELSE json_extract(attempt.payload_json, '$.rootNodeId') = COALESCE((
          SELECT json_extract(node.payload_json, '$.rootNodeId')
          FROM orchestration_v2_projection_nodes AS node
          WHERE node.thread_id = ${run}.thread_id AND node.run_id = ${run}.run_id
            AND node.node_id = ${ownerNode}
        ), ${ownerNode}) END
  )`;
}

// A scoped Stop follows the recorded run that started each local task. A completion
// steered into an unrelated run is excluded by the original user-message binding.
function scopedRunAncestry(
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
  ownerNode: Statement.Fragment,
  failover: boolean,
) {
  return sql`owned_ancestry(thread_id, run_id, owner_node_id) AS (
    SELECT ${threadId}, ${runId}, ${ownerNode}
    UNION
    SELECT ancestry.thread_id, json_extract(run.payload_json, '$.restartContinuationOfRunId'), NULL
    FROM owned_ancestry AS ancestry
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
      AND run.run_id = ancestry.run_id
    WHERE json_type(run.payload_json, '$.restartContinuationOfRunId') = 'text'
      AND ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)}
    UNION
    SELECT ancestry.thread_id, json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'), NULL
    FROM owned_ancestry AS ancestry
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
      AND run.run_id = ancestry.run_id
    WHERE json_type(run.payload_json, '$.usageLimitContinuationOfRunId') = 'text'
      AND ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)}
    ${
      failover
        ? sql`UNION
      SELECT ancestry.thread_id, edge.originRunId, NULL
      FROM owned_ancestry AS ancestry
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
        AND run.run_id = ancestry.run_id
      JOIN (${stopFailoverEdges(sql)}) AS edge ON edge.threadId = run.thread_id
        AND edge.runId = run.run_id
      WHERE ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)}
    `
        : sql``
    }
    UNION
    SELECT task.thread_id, task.run_id, json_extract(task.payload_json, '$.parentNodeId')
    FROM owned_ancestry AS ancestry
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
      AND run.run_id = ancestry.run_id
    JOIN orchestration_v2_projection_messages AS msg ON msg.thread_id = run.thread_id
      AND msg.run_id = run.run_id AND msg.message_id = json_extract(run.payload_json, '$.userMessageId')
      AND msg.role = 'user'
    JOIN json_each(msg.payload_json, '$.delegatedCompletion.taskIds') AS member
    JOIN orchestration_v2_projection_subagents AS task ON task.thread_id = msg.thread_id
      AND task.subagent_id = member.value AND task.origin = 'app_owned'
      AND task.run_id = json_extract(msg.payload_json, '$.delegatedCompletion.parentRunId')
    WHERE json_extract(run.payload_json, '$.delegatedTaskId') IS NULL
      AND ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)}
      AND EXISTS (
        SELECT 1 FROM stop_root
        WHERE ${taskAdmittedBefore(sql, sql`task`, sql`stop_root.result_sequence`)}
      )
    UNION
    SELECT owner.thread_id, owner.run_id, json_extract(owner.payload_json, '$.parentNodeId')
    FROM owned_ancestry AS ancestry
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
      AND run.run_id = ancestry.run_id
    JOIN orchestration_v2_projection_subagents AS owner
      ON owner.subagent_id = ${localTaskForRun(sql, sql`run`)}
      AND owner.child_thread_id = run.thread_id AND owner.origin = 'app_owned'
    WHERE owner.run_id IS NOT NULL AND ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)} AND EXISTS (
      SELECT 1 FROM stop_root
      WHERE ${taskAdmittedBefore(sql, sql`owner`, sql`stop_root.result_sequence`)}
    )
  )`;
}

function includesOwnedChild(
  sql: SqlClient.SqlClient,
  effect: Statement.Fragment,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
  reservation?: { readonly receipt: Statement.Fragment; readonly ownerNode: Statement.Fragment },
  failover = false,
) {
  // Casting the bound receipt type keeps SQLite from recompiling the recursive
  // reservation query each time the same text is bound.
  return sql`EXISTS (
    WITH RECURSIVE stop_root AS (
      SELECT receipt.result_sequence FROM orchestration_command_receipts AS receipt
      WHERE receipt.command_id = json_extract(${effect}.payload_json, '$.rootStop.commandId')
        AND receipt.aggregate_kind = 'thread' AND receipt.status = 'accepted' AND receipt.error IS NULL
        AND receipt.aggregate_id = json_extract(${effect}.payload_json, '$.rootStop.threadId')
        AND receipt.command_type = CAST(${TASK_OWNED_STOP_RECEIPT} AS TEXT)
        ${
          reservation === undefined
            ? sql``
            : sql`AND receipt.rowid > ${reservation.receipt}.rowid
            AND receipt.result_sequence >= ${reservation.receipt}.result_sequence`
        }
    ), ${scopedRunAncestry(sql, threadId, runId, reservation?.ownerNode ?? sql`NULL`, failover)}
    SELECT 1 FROM owned_ancestry AS ancestry, stop_root
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ancestry.thread_id
      AND run.run_id = ancestry.run_id
    JOIN orchestration_v2_projection_subagents AS owner
      ON owner.subagent_id = ${localTaskForRun(sql, sql`run`)}
      AND owner.child_thread_id = run.thread_id AND owner.origin = 'app_owned'
      AND owner.thread_id = ${effect}.thread_id
    JOIN json_each(${effect}.payload_json, '$.taskIds') AS scoped ON scoped.value = owner.subagent_id
    WHERE ${excludesManualAttempt(sql, sql`run`, sql`ancestry.owner_node_id`)}
  )`;
}

/** Native start admission uses the same owned scope while its descendant worker is pending. */
export function scopedTaskStartAllowed(
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
  attemptId: Statement.Fragment,
  failover: boolean,
) {
  // As in stop_root, cast the receipt parameter so SQLite can reuse the recursive
  // statement across start checks. Each execution still reads the current Stop.
  return sql`NOT EXISTS (
    WITH RECURSIVE ${delegatedAncestorTarget(sql, threadId)}, ${delegatedAncestors(sql)}
    SELECT 1 FROM orchestration_v2_effect_outbox AS stop
    JOIN orchestration_command_receipts AS receipt ON receipt.command_id = stop.command_id
      AND receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = stop.thread_id
      AND receipt.status = 'accepted'
      AND receipt.command_type = CAST(${TASK_OWNED_STOP_RECEIPT} AS TEXT) AND receipt.error IS NULL
    WHERE stop.thread_id IN (SELECT thread_id FROM ancestors)
      AND stop.effect_type = 'delegated-tasks.stop-owned'
      AND stop.effect_id = 'effect:' || stop.command_id || ':delegated-tasks.stop-owned'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
        WHERE attempt.thread_id = ${threadId} AND attempt.run_id = ${runId} AND attempt.attempt_id = ${attemptId}
          AND json_extract(attempt.payload_json, '$.reason') = 'steering_restart'
      )
      AND ${includesOwnedChild(sql, sql`stop`, threadId, runId, undefined, failover)}
  )`;
}

/** The launch reservation and an accepted parent or ancestor Stop share this receipt order. */
export const readStopAfterRemoteReservation = Effect.fn(
  "RecoveryStartParentStop.readStopAfterRemoteReservation",
)(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  commandId: CommandId,
  taskId: NodeId,
  runId: RunId,
) {
  const read = (fanout: Statement.Fragment) => sql<{ readonly stopped: number }>`
    WITH RECURSIVE ${delegatedAncestorTarget(sql, sql`${threadId}`)}, ${delegatedAncestors(sql)}
    SELECT EXISTS (
      SELECT 1 FROM orchestration_command_receipts AS stopped
      ${fanout}
      WHERE stopped.aggregate_kind = 'thread'
        AND stopped.aggregate_id IN (SELECT ${threadId} UNION ALL SELECT thread_id FROM ancestors)
        AND stopped.command_type IN ('thread.stop', 'run.interrupt', ${TASK_OWNED_STOP_RECEIPT})
        AND stopped.status = 'accepted' AND stopped.error IS NULL
        AND stopped.rowid > reserved.rowid
    ) AS stopped FROM orchestration_command_receipts AS reserved
    WHERE reserved.command_id = ${commandId} AND reserved.aggregate_kind = 'thread'
      AND reserved.aggregate_id = ${threadId}
      AND reserved.command_type = 'delegated_task.remote.request'
      AND reserved.status = 'accepted' AND reserved.error IS NULL
  `;

  // Most reservations have no later Stop. Only prepare the ownership walk for a
  // possible match, then recheck the reservation and Stop in the same statement.
  const candidates = yield* read(sql``);
  if (candidates[0]?.stopped !== 1) return candidates;

  const failover = yield* makeJonesTablePresence(sql)("jones_codex_failover_steps");
  return yield* read(sql`
      JOIN orchestration_v2_effect_outbox AS fanout
        ON fanout.thread_id = stopped.aggregate_id AND fanout.command_id = stopped.command_id
        AND (
          (fanout.effect_type = 'delegated-tasks.stop'
            AND fanout.effect_id = 'effect:' || stopped.command_id || ':delegated-tasks.stop')
          OR (fanout.effect_type = 'delegated-tasks.stop-owned'
            AND fanout.effect_id = 'effect:' || stopped.command_id || ':delegated-tasks.stop-owned'
            AND ((fanout.thread_id = ${threadId} AND EXISTS (
              SELECT 1 FROM json_each(fanout.payload_json, '$.taskIds') WHERE value = ${taskId}
            )) OR ${includesOwnedChild(
              sql,
              sql`fanout`,
              sql`${threadId}`,
              sql`${runId}`,
              {
                receipt: sql`reserved`,
                ownerNode: sql`(
                SELECT json_extract(task.payload_json, '$.parentNodeId')
                FROM orchestration_v2_projection_subagents AS task
                WHERE task.thread_id = ${threadId} AND task.run_id = ${runId}
                  AND task.subagent_id = ${taskId} AND task.origin = 'app_owned'
              )`,
              },
              failover,
            )}))
        )
  `);
});

/** Called inside the continuation command's receipt transaction. */
export function admitsRestartContinuation(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  sourceRunId: RunId,
) {
  return sql`SELECT 1 WHERE ${restartContinuationAllowed(sql, sql`${threadId}`, sql`${sourceRunId}`)}`;
}

// Acceptance, claim and native admission use the same original execution order.
// While fan-out is live, leave an older pending start for that Stop to settle.
// After it ends, native admission still refuses older work if settlement failed.
export function restartContinuationAllowed(
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
  pendingStopOnly = false,
) {
  return sql`EXISTS (
    WITH RECURSIVE ${delegatedAncestorTarget(sql, threadId)}, ${delegatedAncestors(sql)}, candidate_runs AS (
      SELECT run_id, payload_json FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND run_id = ${runId}
    ), ${continuationOrigins(sql, threadId)}
    SELECT 1 FROM original_runs AS origin, target
    WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox AS stop
      JOIN orchestration_command_receipts AS stopped ON stopped.command_id = stop.command_id
        AND stopped.aggregate_kind = 'thread' AND stopped.aggregate_id = stop.thread_id
        AND stopped.command_type IN ('thread.stop', 'run.interrupt', ${TASK_OWNED_STOP_RECEIPT})
        AND stopped.status = 'accepted' AND stopped.error IS NULL
      WHERE stop.thread_id IN (SELECT thread_id FROM ancestors)
        AND (
          (stop.effect_type = 'delegated-tasks.stop'
            AND stop.effect_id = 'effect:' || stop.command_id || ':delegated-tasks.stop')
          OR (stop.effect_type = 'delegated-tasks.stop-owned'
            AND stop.effect_id = 'effect:' || stop.command_id || ':delegated-tasks.stop-owned'
            AND ${includesOwnedChild(sql, sql`stop`, threadId, sql`origin.run_id`)})
        )
        AND ${pendingStopOnly ? sql`stop.status IN ('pending', 'running')` : sql`1 = 1`}
        AND NOT ${hasLaterSteeringAttempt(sql, threadId, sql`origin.run_id`)}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_events AS birth
          JOIN orchestration_command_receipts AS admitted ON admitted.command_id = birth.command_id
            AND admitted.aggregate_kind = 'thread' AND admitted.status = 'accepted'
            AND admitted.error IS NULL AND admitted.rowid > stopped.rowid
            AND admitted.result_sequence >= birth.sequence
          WHERE birth.aggregate_kind = 'thread' AND birth.stream_id = ${threadId}
            AND birth.application_event_version = 2 AND birth.sequence > stopped.result_sequence
            AND (
              (birth.event_type = 'run.created'
                AND json_extract(birth.payload_json, '$.id') = origin.source_id)
              OR (birth.event_type = 'thread.created' AND ${matchesDelegatedChildBirth(sql, sql`target.parent_id`)})
            )
        )
    )
  )`;
}

export function admitsPendingContinuationStart(sql: SqlClient.SqlClient) {
  const runId = sql`json_extract(candidate.payload_json, '$.runId')`;
  return sql`CASE WHEN candidate.effect_type = 'provider-turn.start' AND json_valid(candidate.payload_json)
    THEN NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = candidate.thread_id AND run.run_id = ${runId}
        AND json_type(run.payload_json, '$.restartContinuationOfRunId') IS 'text'
        AND NOT ${restartContinuationAllowed(sql, sql`candidate.thread_id`, runId, true)}
    )
    ELSE 1 END`;
}

export function delegatedStopIncludesSelfSettlement(
  sql: SqlClient.SqlClient,
  scope: AcceptedDelegatedStopScope,
  threadId: ThreadId,
  commandId: CommandId,
) {
  return sql`
    SELECT 1 FROM (${acceptedStopReceipt(sql, scope)}) AS stopped
    JOIN orchestration_command_receipts AS requested ON requested.command_id = ${commandId}
      AND requested.aggregate_id = ${threadId} AND requested.aggregate_kind = 'thread'
      AND requested.command_type = 'thread.metadata.update'
      AND requested.status = 'accepted' AND requested.error IS NULL
      AND requested.rowid < stopped.rowid
  `;
}

// A delayed Stop owns work admitted by its receipt, even if the child thread
// already existed. Receipt order resolves eventless Stops and equal timestamps.
// If pruning removed the birth after a possible Stop boundary, preserve the run.
export function readRunsOutsideDelegatedStop(
  sql: SqlClient.SqlClient,
  scope: AcceptedDelegatedStopScope,
  threadId: ThreadId,
  runIds: ReadonlyArray<RunId>,
) {
  return sql<{ readonly run_id: RunId }>`
    WITH RECURSIVE stopped AS (${acceptedStopReceipt(sql, scope)}), admission AS (
      SELECT birth.event_type, json_extract(birth.payload_json, '$.id') AS entity_id,
        birth.sequence, accepted.rowid AS receipt_order
      FROM orchestration_events AS birth
      LEFT JOIN orchestration_command_receipts AS accepted ON accepted.command_id = birth.command_id
        AND accepted.status = 'accepted' AND accepted.error IS NULL
      WHERE birth.aggregate_kind = 'thread' AND birth.stream_id = ${threadId}
        AND birth.application_event_version = 2 AND birth.event_type IN ('run.created', 'run-attempt.created')
    ), candidate_runs AS (
      SELECT run.run_id, run.payload_json FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = ${threadId}
        AND (
          run.run_id IN ${sql.in(runIds)}
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox AS continuation
            WHERE continuation.effect_id = 'effect:restart-continuation:' || run.run_id
              AND continuation.status IN ('pending', 'running')
          )
        )
    ), ${continuationOrigins(sql, sql`${threadId}`)}
    SELECT run.run_id FROM candidate_runs AS run
    LEFT JOIN original_runs AS origin ON origin.run_id = run.run_id
    LEFT JOIN stopped ON 1 = 1
    LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.run_id = origin.source_id AND attempt.thread_id = ${threadId}
        AND attempt.attempt_id = json_extract(origin.payload_json, '$.activeAttemptId')
    WHERE (
        stopped.rowid IS NULL
        OR origin.source_id IS NULL
        OR ${hasLaterSteeringAttempt(sql, sql`${threadId}`, sql`run.run_id`)}
        OR EXISTS (
          SELECT 1 FROM admission
          WHERE (
            (admission.event_type = 'run.created' AND admission.entity_id = origin.source_id)
            OR (admission.event_type = 'run-attempt.created'
              AND admission.entity_id = attempt.attempt_id)
          ) AND admission.sequence > stopped.result_sequence
            AND (admission.receipt_order IS NULL OR admission.receipt_order > stopped.rowid)
        )
        OR (
          stopped.result_sequence < COALESCE((
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH_PROJECTION}
          ), 0)
          AND (
            NOT EXISTS (
              SELECT 1 FROM admission
              WHERE (admission.event_type = 'run.created' AND admission.entity_id = origin.source_id)
                OR (admission.event_type = 'run-attempt.created'
                  AND admission.entity_id = attempt.attempt_id)
            )
            OR (attempt.attempt_ordinal > 1 AND NOT EXISTS (
              SELECT 1 FROM admission
              WHERE admission.event_type = 'run-attempt.created' AND admission.entity_id = attempt.attempt_id
            ))
          )
        )
      )
  `;
}

export const pendingRecoveryStartSettlement = "Recovered start is waiting for local settlement.";
export const recoveryStartSettlementDelayMs = 5_000;

// This marker is written only after a consumed start claim fails locally.
export function pendingRecoveryStartSettlementRow(sql: SqlClient.SqlClient) {
  const runId = sql`json_extract(payload_json, '$.runId')`;
  return sql`CASE WHEN effect_type = 'provider-turn.start'
    AND status = 'pending' AND attempt_count = 1 AND lease_owner IS NULL AND completed_at IS NULL
    AND last_error IS ${pendingRecoveryStartSettlement} AND json_valid(payload_json)
    THEN json_extract(payload_json, '$.type') IS 'provider-turn.start'
      AND json_type(payload_json, '$.runId') IS 'text'
      AND command_id IS ${recoveryStartCommandPrefix} || ${runId}
      AND instr(effect_id, 'effect:restart-resend:' || ${runId} || ':command:runtime-reconcile:') = 1
    ELSE 0 END`;
}

export function readPendingRecoveryStartSettlements(sql: SqlClient.SqlClient, threadId: ThreadId) {
  return sql<{ readonly effect_id: string; readonly run_id: RunId }>`
    SELECT effect_id, json_extract(payload_json, '$.runId') AS run_id
    FROM orchestration_v2_effect_outbox AS pending WHERE thread_id = ${threadId}
      AND ${pendingRecoveryStartSettlementRow(sql)}
      AND EXISTS (
        SELECT 1 FROM orchestration_command_receipts AS receipt
        JOIN orchestration_events AS recorded ON recorded.command_id = receipt.command_id
          AND recorded.stream_id = pending.thread_id AND recorded.aggregate_kind = 'thread'
          AND recorded.application_event_version = 2 AND recorded.event_type = 'run.updated'
          AND recorded.sequence <= receipt.result_sequence
        JOIN orchestration_v2_projection_runs AS current ON current.thread_id = pending.thread_id
          AND current.run_id = json_extract(recorded.payload_json, '$.id')
          AND current.status = 'starting'
          AND json_extract(current.payload_json, '$.activeAttemptId') =
            json_extract(recorded.payload_json, '$.activeAttemptId')
          AND json_extract(current.payload_json, '$.rootNodeId') =
            json_extract(recorded.payload_json, '$.rootNodeId')
        WHERE receipt.command_id = substr(pending.effect_id,
          length('effect:restart-resend:' || current.run_id || ':') + 1)
          AND current.run_id = CASE WHEN json_valid(pending.payload_json)
            THEN json_extract(pending.payload_json, '$.runId') END
          AND receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = pending.thread_id
          AND receipt.command_type = 'provider-runtime.reconcile'
          AND receipt.status = 'accepted' AND receipt.error IS NULL
      )
  `;
}

export function isRecoveryStartReplacement(effect: OrchestrationEffectV2): boolean {
  return (
    effect.request.type === "provider-turn.start" &&
    effect.commandId.startsWith(recoveryStartCommandPrefix)
  );
}

export function admitsRecoveryStartClaim(sql: SqlClient.SqlClient) {
  const runId = sql`json_extract(candidate.payload_json, '$.runId')`;
  return sql`CASE
    WHEN candidate.effect_type = 'provider-turn.start'
      AND candidate.command_id GLOB ${`${recoveryStartCommandPrefix}*`}
    THEN CASE WHEN candidate.attempt_count = 0 AND candidate.lease_owner IS NULL
      AND candidate.completed_at IS NULL AND json_valid(candidate.payload_json)
      THEN candidate.command_id = ${recoveryStartCommandPrefix} || ${runId}
        AND ${recoveryStartParentAllowed(sql, sql`candidate.thread_id`, runId)}
      ELSE 0 END
    ELSE 1
  END`;
}

// The start effect for queued or prepared work is written after birth.
// A Stop with no event records a prior cursor, so order the birth's accepted
// receipt as well as its event when using that cursor.
function originalStartAfterStop(sql: SqlClient.SqlClient) {
  const retainedStopAnchor = sql`
    stop_event.sequence = stop_receipt.result_sequence
    AND stop_event.stream_id = stop.thread_id
    AND stop_event.aggregate_kind = 'thread' AND stop_event.application_event_version = 2
  `;
  return sql`EXISTS (
    SELECT 1 FROM orchestration_v2_effect_outbox AS original
    JOIN orchestration_command_receipts AS accepted ON accepted.command_id = original.command_id
    WHERE original.thread_id = target.child_id
      AND original.effect_type = 'provider-turn.start'
      AND original.effect_id = 'effect:' || original.command_id || ':provider-turn.start:' || target.run_id
      AND json_extract(original.payload_json, '$.runId') = target.run_id
      AND original.status = 'cancelled' AND original.attempt_count = 0
      AND original.lease_owner IS NULL AND original.completed_at IS NOT NULL
      AND accepted.aggregate_kind = 'thread'
      AND accepted.status = 'accepted' AND accepted.error IS NULL
      AND original.rowid > stop.rowid
      AND (
        (accepted.aggregate_id = target.child_id AND accepted.command_type IN ('message.dispatch', 'thread.create'))
        OR (accepted.command_type = 'delegated_task.request'
          AND original.payload_json = json_object('type', 'provider-turn.start', 'runId', target.run_id)
          AND 1 = (
            SELECT count(*) FROM (${immediateDelegatedStartBirth(sql, {
              threadId: sql`target.child_id`,
              runId: sql`target.run_id`,
              commandId: sql`original.command_id`,
            })}) AS birth
            HAVING min(birth.parent_id = target.parent_id)
          )
        )
        OR (accepted.aggregate_id = target.child_id AND accepted.command_type = 'queue.start' AND EXISTS (
          SELECT 1 FROM orchestration_events AS stop_event
          JOIN orchestration_events AS birth
            ON birth.stream_id = target.child_id
              AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
              AND birth.event_type = 'run.created' AND birth.sequence > stop_event.sequence
              AND birth.sequence < accepted.result_sequence
              AND json_extract(birth.payload_json, '$.id') = target.run_id
              AND json_extract(birth.payload_json, '$.userMessageId') = target.message_id
              AND json_extract(birth.payload_json, '$.status') = 'queued'
          JOIN orchestration_command_receipts AS sent ON sent.command_id = birth.command_id
          WHERE ${retainedStopAnchor}
            AND sent.aggregate_kind = 'thread' AND sent.aggregate_id = target.child_id
            AND sent.status = 'accepted' AND sent.error IS NULL
            AND sent.command_type IN ('message.dispatch', 'thread.create')
            AND sent.result_sequence >= birth.sequence
            AND sent.rowid > stop_receipt.rowid AND sent.rowid < accepted.rowid
        ))
        OR (accepted.command_type = 'prepared-run.release'
          AND original.payload_json = json_object('type', 'provider-turn.start', 'runId', target.run_id)
          AND EXISTS (
            SELECT 1 FROM orchestration_events AS stop_event
            WHERE ${retainedStopAnchor}
              AND stop_event.sequence > COALESCE((
                SELECT last_sequence FROM orchestration_v2_projection_metadata
                WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH_PROJECTION}
              ), 0)
              AND 1 = (
                SELECT count(*) FROM (${preparedStartBirth(sql, {
                  threadId: sql`target.child_id`,
                  runId: sql`target.run_id`,
                  releaseCommandId: sql`original.command_id`,
                })}) AS birth
                HAVING min(birth.sequence) > stop_event.sequence
                  AND min(
                    (stop_event.command_id = stop.command_id
                      AND (birth.parent_id IS NULL OR birth.parent_id = target.parent_id))
                    OR (birth.parent_id = target.parent_id AND EXISTS (
                      SELECT 1 FROM orchestration_command_receipts AS born
                      WHERE born.command_id = birth.command_id AND born.rowid > stop_receipt.rowid
                    ))
                  )
              )
          )
        )
      )
  )`;
}

// An ancestor's durable fan-out fences older delegated starts before the
// local Stop arrives. A missing task ID leaves old starts ambiguous unless the stored
// message identifies an independent sender.
export function recoveryStartParentAllowed(
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
  expectedRun?: Pick<OrchestrationV2Run, "activeAttemptId" | "delegatedTaskId">,
  stopScope: "all" | "in-flight" = "all",
) {
  const inFlightOnly = stopScope === "in-flight" ? 1 : 0;
  const binding =
    expectedRun === undefined
      ? sql`1 = 1`
      : sql`json_extract(run.payload_json, '$.activeAttemptId') IS ${expectedRun.activeAttemptId}
      AND json_extract(run.payload_json, '$.delegatedTaskId') IS ${expectedRun.delegatedTaskId ?? null}`;
  return sql`EXISTS (
    WITH RECURSIVE target AS (
      SELECT child.thread_id AS child_id, run.run_id,
        json_extract(child.payload_json, '$.lineage.parentThreadId') AS parent_id,
        json_extract(child.payload_json, '$.lineage.relationshipToParent') AS relationship,
        json_extract(run.payload_json, '$.delegatedTaskId') AS task_id,
        json_extract(run.payload_json, '$.userMessageId') AS message_id,
        json_extract(message.payload_json, '$.senderThreadId') AS sender_id,
        json_extract(message.payload_json, '$.createdBy') AS sender_kind,
        json_extract(message.payload_json, '$.scheduledTaskId') AS scheduled_task_id
      FROM orchestration_v2_projection_runs AS run
      JOIN orchestration_v2_projection_threads AS child ON child.thread_id = run.thread_id
      LEFT JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          AND message.thread_id = child.thread_id AND message.run_id = run.run_id AND message.role = 'user'
      WHERE run.run_id = ${runId} AND run.thread_id = ${threadId} AND ${binding}
    ), ${delegatedAncestors(sql)}
    SELECT 1 FROM target
    WHERE (${inFlightOnly} = 1 OR target.task_id IS NULL OR (
      target.relationship IS 'subagent' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents AS task
        JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
          AND owner.thread_id = target.parent_id
        WHERE task.subagent_id = target.task_id AND task.origin = 'app_owned'
          AND task.thread_id = target.parent_id AND task.child_thread_id = target.child_id
      )
    ))
      AND CASE
        WHEN target.relationship IS NOT 'subagent' OR target.parent_id IS NULL THEN 1
        WHEN target.task_id IS NULL AND (
          (target.sender_id IS NULL AND (target.sender_kind IS 'user' OR target.scheduled_task_id IS NOT NULL))
          OR (typeof(target.sender_id) = 'text' AND target.sender_id <> target.child_id
            AND target.sender_id NOT IN (SELECT thread_id FROM ancestors))
        ) THEN 1
        ELSE NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS stop
          LEFT JOIN orchestration_command_receipts AS stop_receipt ON stop_receipt.command_id = stop.command_id
            AND stop_receipt.aggregate_kind = 'thread' AND stop_receipt.aggregate_id = stop.thread_id
            AND stop_receipt.command_type IN ('thread.stop', 'run.interrupt', ${TASK_OWNED_STOP_RECEIPT})
            AND stop_receipt.status = 'accepted' AND stop_receipt.error IS NULL
          WHERE stop.thread_id IN (SELECT thread_id FROM ancestors)
        AND (
              (stop.effect_type = 'delegated-tasks.stop'
                AND stop.effect_id = 'effect:' || stop.command_id || ':delegated-tasks.stop')
              OR (stop.effect_type = 'delegated-tasks.stop-owned'
                AND stop.effect_id = 'effect:' || stop.command_id || ':delegated-tasks.stop-owned'
                AND ${includesOwnedChild(sql, sql`stop`, threadId, sql`target.run_id`)})
            )
            AND (${inFlightOnly} = 0 OR (
              stop.status IN ('pending', 'running') AND stop_receipt.command_id IS NOT NULL
            ))
            AND NOT (${originalStartAfterStop(sql)})
        )
      END
  )`;
}

export function maySettleRecoveryStartFailure(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  scope:
    | { readonly activeClaimOnly: true }
    | { readonly expectedRun: Pick<OrchestrationV2Run, "activeAttemptId" | "delegatedTaskId"> },
) {
  // The start service defers to Stop only for the active replacement.
  // Outbox settlement has already moved that claim to failed in this transaction.
  const claim =
    "activeClaimOnly" in scope
      ? sql`EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox
        WHERE command_id = ${recoveryStartCommandPrefix + runId}
          AND thread_id = ${threadId} AND effect_type = 'provider-turn.start'
          AND status = 'running' AND attempt_count = 1 AND lease_owner IS NOT NULL
          AND completed_at IS NULL AND json_extract(payload_json, '$.runId') = ${runId}
      )`
      : sql`1`;
  const expectedRun = "expectedRun" in scope ? scope.expectedRun : undefined;
  const markerOnlyStop =
    "activeClaimOnly" in scope
      ? sql`NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request'
      )`
      : sql`1`;
  return sql`SELECT 1 WHERE NOT (${claim}) OR (
    ${markerOnlyStop}
    AND ${recoveryStartParentAllowed(sql, sql`${threadId}`, sql`${runId}`, expectedRun, "in-flight")}
  )`.pipe(Effect.map((rows) => rows.length !== 0));
}

// Maintenance retains this event and the original parent-owned delegation
// receipt even when pruning removes the start run's admission events.
function matchesDelegatedChildBirth(sql: SqlClient.SqlClient, parentId: Statement.Fragment) {
  return sql`admitted.aggregate_id = ${parentId}
    AND admitted.command_type = 'delegated_task.request'
    AND json_extract(birth.payload_json, '$.id') = birth.stream_id
    AND json_extract(birth.payload_json, '$.lineage.parentThreadId') = admitted.aggregate_id
    AND json_extract(birth.payload_json, '$.lineage.relationshipToParent') = 'subagent'`;
}

// An immediate or delayed fan-out uses the same parent Stop receipt. Receipt
// order also distinguishes eventless Stops after pruning. Maintenance retains
// thread.created, which still binds the child to the accepted delegation.
export function readChildrenBornAfterStop(
  sql: SqlClient.SqlClient,
  parentId: ThreadId,
  stopThreadId: ThreadId,
  commandId: CommandId,
) {
  return sql<{ readonly child_id: ThreadId }>`
    SELECT birth.stream_id AS child_id
    FROM orchestration_command_receipts AS stopped
    JOIN orchestration_command_receipts AS admitted
      ON admitted.aggregate_id = ${parentId}
        AND admitted.rowid > stopped.rowid AND admitted.result_sequence > stopped.result_sequence
    JOIN orchestration_events AS birth INDEXED BY idx_orch_events_command_id
      ON birth.command_id = admitted.command_id AND birth.sequence > stopped.result_sequence
        AND birth.sequence <= admitted.result_sequence
    WHERE stopped.command_id = ${commandId}
      AND stopped.aggregate_kind = 'thread' AND stopped.aggregate_id = ${stopThreadId}
      AND stopped.status = 'accepted' AND stopped.error IS NULL
      AND stopped.command_type IN ('thread.stop', 'run.interrupt')
      AND admitted.aggregate_kind = 'thread'
      AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
      AND birth.event_type = 'thread.created'
      AND ${matchesDelegatedChildBirth(sql, sql`${parentId}`)}
  `;
}

/** Remote reservations share the same accepted Stop ordering as local child births. */
export function readRemoteTasksBornAfterStop(
  sql: SqlClient.SqlClient,
  parentId: ThreadId,
  stopThreadId: ThreadId,
  commandId: CommandId,
) {
  return sql<{ readonly command_id: CommandId }>`
    SELECT admitted.command_id
    FROM (${acceptedStopReceipt(sql, { threadId: stopThreadId, commandId })}) AS stopped
    JOIN orchestration_command_receipts AS admitted
      ON admitted.aggregate_kind = 'thread' AND admitted.aggregate_id = ${parentId}
      AND admitted.command_type = 'delegated_task.remote.request'
      AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND admitted.rowid > stopped.rowid AND admitted.result_sequence > stopped.result_sequence
  `;
}
