import type { ErrorDeskDeliveryCertainty } from "@t3tools/contracts/jones/errorDesk";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_RECONCILIATION_CODE,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { classifyStartFailure, safeDriver } from "./classifier.ts";
import { isDeskThread } from "./provenance.ts";
import type { ErrorDeskStore } from "./store.ts";

/** A start that works within this long of failing was not a fault, so judging waits for it. */
const RETRY_WAIT = Duration.minutes(10);
/** Events read in one query, and the most queries in one pass. */
const WINDOW_EVENTS = 2_000;
const MAX_WINDOWS = 25;
/** Causes are read long before this; older ones belong to runs that were never judged. */
const PREPARATION_RETENTION = Duration.days(2);

interface FailedRunEvent {
  readonly sequence: number;
  readonly run_id: string | null;
  readonly attempt_id: string | null;
  readonly failed_at: string | null;
}

interface Installed {
  readonly environmentId: string;
  readonly installedVersion: string;
  readonly installedSha: string | null;
}

// Codex records a turn before it has accepted the prompt and fills in the native ID once it has.
// A refused start can also leave a turn behind, and the refusal proves nothing was sent.
const ACCEPTED_TURN = `(
  turn.status = 'completed'
  OR json_extract(turn.payload_json, '$.nativeTurnRef') IS NOT NULL
  OR (
    SELECT json_extract(provider.payload_json, '$.driver')
    FROM orchestration_v2_projection_provider_threads provider
    WHERE provider.provider_thread_id = turn.provider_thread_id
  ) IS NOT 'codex'
) AND NOT EXISTS (
  SELECT 1 FROM jones_refused_starts refused
  WHERE refused.thread_id = turn.thread_id AND refused.attempt_id = turn.run_attempt_id
)`;

/** Exported so a test can check that reading one failure uses indexes only. */
export const FAILED_START_SQL = `
  SELECT
    run.thread_id,
    json_extract(provider.payload_json, '$.driver') AS driver,
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_turns turn
      WHERE turn.run_attempt_id = ?2 AND ${ACCEPTED_TURN}
    ) AS accepted,
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items stop
      WHERE stop.thread_id = run.thread_id AND stop.run_id = run.run_id
        AND stop.type = 'run_interrupt_request'
    ) AS stopped,
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs later
      WHERE later.thread_id = run.thread_id
        AND (later.ordinal > run.ordinal OR later.run_id = run.run_id)
        AND json_extract(later.payload_json, '$.startedAt') >= ?3
        AND json_extract(later.payload_json, '$.startedAt') <= ?4
        AND (
          +later.status IN ('running', 'waiting', 'completed')
          OR EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_run_attempts attempt
            JOIN orchestration_v2_projection_provider_turns turn
              ON turn.run_attempt_id = attempt.attempt_id
            WHERE attempt.run_id = later.run_id AND ${ACCEPTED_TURN}
          )
        )
    ) AS recovered,
    EXISTS (
      SELECT 1 FROM jones_refused_starts refused
      WHERE refused.thread_id = run.thread_id AND refused.run_id = run.run_id
        AND refused.attempt_id = ?2
    ) OR EXISTS (
      SELECT 1 FROM jones_start_refusal_attempts refused
      WHERE refused.thread_id = run.thread_id AND refused.run_id = run.run_id
        AND refused.attempt_id = ?2 AND refused.state = 'refused'
    ) AS refused,
    item.turn_item_id AS item_id,
    json_extract(item.payload_json, '$.failure.class') AS failure_class,
    json_extract(item.payload_json, '$.failure.code') AS failure_code,
    json_extract(item.payload_json, '$.failure.message') AS failure_message,
    json_extract(item.payload_json, '$.failure.verificationUrl') IS NOT NULL AS verification,
    preparation.stage AS preparation_stage,
    preparation.cause_code AS preparation_cause
  FROM orchestration_v2_projection_runs run
  LEFT JOIN orchestration_v2_projection_provider_threads provider
    ON provider.provider_thread_id = run.provider_thread_id
  LEFT JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
    SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
    WHERE error.thread_id = run.thread_id AND error.run_id = run.run_id
      AND error.type = 'error' AND error.status = 'failed'
    ORDER BY error.updated_at DESC, error.ordinal DESC LIMIT 1
  )
  LEFT JOIN jones_error_desk_preparations preparation
    ON preparation.run_id = run.run_id AND preparation.recorded_at = (
      SELECT max(saved.recorded_at) FROM jones_error_desk_preparations saved
      WHERE saved.run_id = run.run_id AND saved.recorded_at <= ?3
    )
  WHERE run.run_id = ?1
`;

interface FailedStartRow {
  readonly thread_id: string;
  readonly driver: string | null;
  readonly accepted: number;
  readonly stopped: number;
  readonly recovered: number;
  readonly refused: number;
  readonly item_id: string | null;
  readonly failure_class: string | null;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
  readonly verification: number;
  readonly preparation_stage: string | null;
  readonly preparation_cause: string | null;
}

const isPreparationFailure = (code: string | null) =>
  code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE ||
  code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_RECONCILIATION_CODE;

/**
 * Reads failed starts out of the saved event log, from a saved position. Nothing runs when a
 * thread starts, and a restart continues where the last pass stopped.
 */
export const makeStartCollector = (
  sql: SqlClient.SqlClient,
  store: Pick<ErrorDeskStore, "record">,
  installed: Installed,
) => {
  const head = sql<{ readonly head: number | null }>`
    SELECT max(sequence) AS head FROM orchestration_events`.pipe(
    Effect.map((rows) => rows[0]?.head ?? 0),
  );
  const position = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM jones_error_desk_cursor WHERE id = 1`.pipe(
    Effect.map((rows) => rows[0]?.last_sequence),
  );

  const judge = Effect.fn("ErrorDesk.judgeFailedRun")(function* (
    event: FailedRunEvent & { readonly run_id: string; readonly failed_at: string },
  ) {
    const retryUntil = DateTime.formatIso(
      DateTime.addDuration(DateTime.makeUnsafe(event.failed_at), RETRY_WAIT),
    );
    const [row] = yield* sql
      .unsafe<FailedStartRow>(FAILED_START_SQL, [
        event.run_id,
        event.attempt_id,
        event.failed_at,
        retryUntil,
      ])
      .pipe(NodeSqliteClient.readOnly);
    if (row === undefined || row.accepted || row.stopped || row.recovered) return;
    const preparing = isPreparationFailure(row.failure_code);
    const found = classifyStartFailure({
      itemId: row.item_id,
      failureClass: row.failure_class,
      failureCode: row.failure_code,
      message: row.failure_message,
      asksForVerification: row.verification === 1,
      preparation: preparing
        ? {
            stage: row.preparation_stage ?? "unknown",
            causeCode: row.preparation_cause ?? "unclassified",
          }
        : null,
    });
    if (found.verdict === "expected" || found.verdict === "limit") return;
    if (yield* isDeskThread(sql, row.thread_id)) return;
    const deliveryCertainty: ErrorDeskDeliveryCertainty =
      preparing || row.refused === 1 ? "confirmed_unsent" : "uncertain";
    yield* store.record({
      ...installed,
      source: "thread_start",
      subsystem: preparing ? "workspace" : "provider",
      stage: found.stage,
      code: found.code,
      driverOrPlatform: safeDriver(row.driver),
      verdict: found.verdict,
      faultAfterRuns: found.faultAfterRuns,
      // A retried preparation keeps its run ID, so the time tells its failures apart.
      operationId: `${event.run_id}@${event.failed_at}`,
      deliveryCertainty,
      threadId: row.thread_id,
      runId: event.run_id,
      summary: null,
      occurredAt: event.failed_at,
    });
  });

  /** Reads one window. Returns false when there is nothing more to read yet. */
  const collectWindow = Effect.fn("ErrorDesk.collectWindow")(function* (after: number) {
    const through = Math.min(after + WINDOW_EVENTS, yield* head);
    if (through <= after) return false;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const judgeable = DateTime.formatIso(DateTime.subtractDuration(now, RETRY_WAIT));
    const events = yield* sql<FailedRunEvent>`
      SELECT sequence,
        json_extract(payload_json, '$.id') AS run_id,
        json_extract(payload_json, '$.activeAttemptId') AS attempt_id,
        json_extract(payload_json, '$.completedAt') AS failed_at
      FROM orchestration_events
      WHERE sequence > ${after} AND sequence <= ${through}
        AND application_event_version = 2 AND aggregate_kind = 'thread'
        AND event_type = 'run.updated'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END
          = 'failed'
      ORDER BY sequence`.pipe(NodeSqliteClient.readOnly);
    let reached = through;
    for (const event of events) {
      const { run_id, failed_at } = event;
      if (run_id === null || failed_at === null || Option.isNone(DateTime.make(failed_at)))
        continue;
      // A time ahead of the clock cannot be waited for.
      if (failed_at > judgeable && failed_at <= nowIso) {
        reached = event.sequence - 1;
        break;
      }
      yield* judge({ ...event, run_id, failed_at });
    }
    // Only from where this pass began, so turning the desk off and on again is not undone.
    if (reached > after)
      yield* sql`UPDATE jones_error_desk_cursor SET last_sequence = ${reached}
        WHERE id = 1 AND last_sequence = ${after}`;
    return reached === through;
  });

  const collect = Effect.fn("ErrorDesk.collectFailedStarts")(function* () {
    if ((yield* position) === undefined) {
      // The first pass only marks the present: earlier history is never read.
      yield* sql`INSERT OR IGNORE INTO jones_error_desk_cursor (id, last_sequence)
        SELECT 1, coalesce(max(sequence), 0) FROM orchestration_events`;
      return;
    }
    let window = 0;
    for (; window < MAX_WINDOWS; window++) {
      const after = yield* position;
      if (after === undefined || !(yield* collectWindow(after))) break;
      yield* Effect.yieldNow;
    }
    // Still behind, so an old cause may not have been read yet.
    if (window === MAX_WINDOWS) return;
    const expired = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, PREPARATION_RETENTION),
    );
    yield* sql`DELETE FROM jones_error_desk_preparations WHERE recorded_at < ${expired}`;
  });

  return {
    collect,
    /** Forgets the position and unread causes, so nothing from the time off is read later. */
    stop: Effect.fn("ErrorDesk.stopCollecting")(function* () {
      if ((yield* position) === undefined) return;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM jones_error_desk_cursor`;
          yield* sql`DELETE FROM jones_error_desk_preparations`;
        }),
      );
    }),
    progress: Effect.fn("ErrorDesk.collectorProgress")(function* () {
      const at = yield* position;
      return at === undefined
        ? { collecting: false, eventsBehind: 0 }
        : { collecting: true, eventsBehind: Math.max(0, (yield* head) - at) };
    }),
  };
};
