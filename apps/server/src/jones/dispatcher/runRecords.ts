import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DispatcherRunRecord, DispatcherRunUsage } from "@t3tools/contracts/jones/dispatcher";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { readIngressByMessage, readRunLineage } from "../ingressProvenance/store.ts";
import {
  classifyOrigin,
  millisecondsSince,
  type ObservedDispatcherRun,
  outcomeOf,
} from "./DispatcherRunTelemetry.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const KEEP_MS = 90 * DAY_MS;
const KEEP_ROWS = 5_000;
/** An observed run is saved as it ends. After this long, nobody was watching it. */
const UNOBSERVED_AFTER_MS = 10 * MINUTE_MS;
/** Well inside the retention time, so a pass never brings back a row that it removed. */
const LOOK_BACK_MS = 7 * DAY_MS;
const PASS_LIMIT = 50;

const encodeUsage = Schema.encodeEffect(Schema.fromJsonString(DispatcherRunUsage));
const decodeRecords = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...DispatcherRunRecord.fields,
      onRetiredThread: Schema.BooleanFromBit,
      completeObservation: Schema.BooleanFromBit,
      usage: Schema.NullOr(Schema.fromJsonString(DispatcherRunUsage)),
    }),
  ),
);

const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

/** Saves a finished run. A watched run replaces a row that a later pass wrote without watching. */
export const saveRun = Effect.fn("DispatcherRunRecords.save")(function* (
  observed: ObservedDispatcherRun,
) {
  const { run, usage } = observed;
  if (run.completedAt === null) return;
  const sql = yield* SqlClient.SqlClient;
  const origin =
    (yield* readRunLineage(run.id)) ?? (yield* readIngressByMessage(run.userMessageId))?.provenance;
  // The slot's history says which thread was the Dispatcher when this run was requested.
  const [bound] = yield* sql<{ threadId: ThreadId | null }>`
    SELECT json_extract(result_json, '$.binding.threadId') AS threadId
    FROM jones_dispatcher_requests
    WHERE json_extract(result_json, '$.binding.updatedAt')
      <= ${DateTime.formatIso(run.requestedAt)}
    ORDER BY json_extract(result_json, '$.revision') DESC LIMIT 1
  `;
  const retired = bound?.threadId != null && bound.threadId !== run.threadId;
  yield* sql`
    INSERT INTO jones_dispatcher_runs
      (run_id, thread_id, completed_at, run_class, outcome, ingress_channel, provider_instance_id,
       requested_model, observed_model, on_retired_thread, complete_observation, usage_json,
       duration_ms)
    VALUES (${run.id}, ${run.threadId}, ${DateTime.formatIso(run.completedAt)},
      ${observed.runClass}, ${observed.outcome}, ${origin?.channel ?? null},
      ${run.providerInstanceId}, ${run.modelSelection.model}, ${observed.observedModel},
      ${retired ? 1 : 0}, ${observed.completeObservation ? 1 : 0},
      ${usage === null ? null : yield* encodeUsage(usage)},
      ${millisecondsSince(DateTime.toEpochMillis(run.completedAt), run.startedAt)})
    ON CONFLICT (run_id) DO UPDATE SET
      run_class = excluded.run_class, observed_model = excluded.observed_model,
      complete_observation = excluded.complete_observation, usage_json = excluded.usage_json
    WHERE excluded.usage_json IS NOT NULL
  `;
});

/**
 * Adds runs that nobody watched, such as those on a replaced Dispatcher or during a restart, with
 * unknown usage. Then it drops rows past the retention limits.
 */
export const maintainRuns = Effect.fn("DispatcherRunRecords.maintain")(function* (
  projections: Pick<ProjectionStoreV2["Service"], "getRun" | "getMessagesById">,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const missed = yield* sql<{ runId: RunId; threadId: ThreadId }>`
    WITH dispatcher AS (
      SELECT json_extract(result_json, '$.binding.threadId') AS thread_id,
             MIN(json_extract(result_json, '$.binding.updatedAt')) AS since
      FROM jones_dispatcher_requests GROUP BY 1
    )
    SELECT run.run_id AS runId, run.thread_id AS threadId
    FROM dispatcher
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = dispatcher.thread_id
    WHERE run.requested_at >= dispatcher.since
      AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND run.completed_at BETWEEN ${iso(now - LOOK_BACK_MS)} AND ${iso(now - UNOBSERVED_AFTER_MS)}
      AND run.run_id NOT IN (SELECT run_id FROM jones_dispatcher_runs)
    ORDER BY run.completed_at DESC LIMIT ${PASS_LIMIT}
  `;
  for (const { runId, threadId } of missed) {
    const run = yield* projections.getRun(threadId, runId);
    const outcome = run && outcomeOf(run.status);
    if (!run || !outcome) continue;
    const messages = yield* projections.getMessagesById(threadId, [run.userMessageId]);
    const message = messages.get(run.userMessageId);
    yield* saveRun({
      run,
      runClass: message ? classifyOrigin(message) : "other",
      outcome,
      observedModel: null,
      completeObservation: false,
      usage: null,
    });
  }
  yield* sql`
    DELETE FROM jones_dispatcher_runs
    WHERE completed_at < ${iso(now - KEEP_MS)}
      OR run_id NOT IN (SELECT run_id FROM jones_dispatcher_runs
        ORDER BY completed_at DESC LIMIT ${KEEP_ROWS})
  `;
});

/** The newest finished runs first. */
export const readRuns = Effect.fn("DispatcherRunRecords.read")(function* (limit: number) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT run_id AS runId, thread_id AS threadId, completed_at AS completedAt,
           run_class AS runClass, outcome, ingress_channel AS ingressChannel,
           provider_instance_id AS providerInstanceId, requested_model AS requestedModel,
           observed_model AS observedModel, on_retired_thread AS onRetiredThread,
           complete_observation AS completeObservation, usage_json AS usage,
           duration_ms AS durationMs
    FROM jones_dispatcher_runs ORDER BY completed_at DESC, rowid DESC LIMIT ${limit}
  `;
  return yield* decodeRecords(rows);
});
