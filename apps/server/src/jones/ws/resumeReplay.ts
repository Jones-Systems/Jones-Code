import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isKnownOrchestrationV2EventType,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { coalesceLiveUpdatedEvents } from "../../orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  isThreadReplayRawPayloadSafe,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "../../orchestration-v2/ThreadStream.ts";

/**
 * Stored events a resume may read. Streaming saves an answer or a command's output many times over,
 * so a long gap can still merge to a short replay. The raw payload limit bounds memory; this bounds
 * the rows below it.
 */
export const THREAD_RESUME_MAX_STORED_EVENTS = 1_024;
const MEASURE_BATCH_EVENTS = 256;

type ThreadEventItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

/**
 * Turns a failed count into `undefined`, which asks for a snapshot. A malformed stored event fails
 * every count of its gap, so an error would leave the client retrying the same cursor forever.
 */
export const sendPageWhenUnmeasured =
  (threadId: ThreadId) =>
  <A, E, R>(count: Effect.Effect<A, E, R>) =>
    count.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not measure a thread resume; sending a snapshot", {
          threadId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );

/** The first measurement of a gap, which stops one event past the replay limit. */
interface MissedEventStats {
  readonly eventCount: number;
  readonly hasCreateEvent: boolean;
}

const storedEventsPast = (sql: SqlClient.SqlClient, threadId: ThreadId, from: number, to: number) =>
  sql`aggregate_kind = 'thread'
    AND stream_id = ${threadId}
    AND application_event_version = 2
    AND event_type NOT IN ('legacy-bootstrap.preflight-intent', 'legacy-bootstrap.preflight-outcome')
    AND sequence > ${from}
    AND sequence <= ${to}`;

const measureLongGap = Effect.fn("jones.resumeReplay.measureLongGap")(function* (input: {
  readonly threadId: ThreadId;
  readonly afterSequence: number;
  readonly throughSequence: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const events: Array<ThreadEventItem> = [];
  let cursor = input.afterSequence;
  let storedEvents = 0;
  let payloadBytes = 0;
  let hasCreateEvent = false;
  for (;;) {
    // SQLite reads these sizes from the record headers, so a refused batch never loads its bodies.
    const sizes = yield* sql<{
      readonly sequence: number;
      readonly type: string;
      readonly bytes: number;
    }>`
      SELECT sequence, event_type AS "type", octet_length(payload_json) AS "bytes"
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE ${storedEventsPast(sql, input.threadId, cursor, input.throughSequence)}
      ORDER BY sequence ASC
      LIMIT ${MEASURE_BATCH_EVENTS}
    `.pipe(NodeSqliteClient.readOnly);
    const last = sizes.at(-1);
    if (last === undefined) break;
    storedEvents += sizes.length;
    if (storedEvents > THREAD_RESUME_MAX_STORED_EVENTS) return undefined;
    for (const row of sizes) {
      payloadBytes += row.bytes;
      hasCreateEvent ||= row.type === "thread.created";
    }
    if (!isThreadReplayRawPayloadSafe(payloadBytes)) return undefined;
    // A newer server's event may not hold JSON; the replay skips it, so its body stays unread here.
    const fields = yield* sql<{
      readonly sequence: number;
      readonly type: string;
      readonly runId: string | null;
      readonly id: string | null;
      readonly itemType: string | null;
      readonly status: string | null;
      readonly role: string | null;
      readonly streaming: number | null;
      readonly promptBytes: number | null;
    }>`
      SELECT
        stored.sequence,
        stored.event_type AS "type",
        json_extract(stored.metadata_json, '$.runId') AS "runId",
        json_extract(stored.payload_json, '$.id') AS "id",
        json_extract(stored.payload_json, '$.type') AS "itemType",
        json_extract(stored.payload_json, '$.status') AS "status",
        json_extract(stored.payload_json, '$.role') AS "role",
        json_extract(stored.payload_json, '$.streaming') AS "streaming",
        (SELECT octet_length(anchor.payload_json)
         FROM orchestration_events AS anchor
         WHERE anchor.sequence = json_extract(stored.payload_json, '$.promptSequence')
        ) AS "promptBytes"
      FROM orchestration_events AS stored INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE ${storedEventsPast(sql, input.threadId, cursor, last.sequence)}
        AND event_type IN ('message.updated', 'turn-item.updated', 'subagent.updated')
      ORDER BY sequence ASC
    `.pipe(NodeSqliteClient.readOnly);
    // Reading an event restores its shared prompt. The whole anchor row bounds that prompt's size.
    for (const row of fields) payloadBytes += row.promptBytes ?? 0;
    if (!isThreadReplayRawPayloadSafe(payloadBytes)) return undefined;
    const bySequence = new Map(fields.map((row) => [row.sequence, row]));
    for (const { sequence, type } of sizes) {
      if (!isKnownOrchestrationV2EventType(type)) continue;
      const row = bySequence.get(sequence);
      // The merge reads only these fields, so the real rule decides without a second copy here.
      events.push({
        kind: "event",
        sequence,
        event: {
          type,
          threadId: input.threadId,
          ...(row === undefined || row.runId === null ? {} : { runId: row.runId }),
          payload: {
            id: row?.id,
            type: row?.itemType,
            status: row?.status,
            role: row?.role,
            streaming: row?.streaming === 1,
          },
        },
      } as unknown as ThreadEventItem);
    }
    if (sizes.length < MEASURE_BATCH_EVENTS) break;
    cursor = last.sequence;
  }
  return coalesceLiveUpdatedEvents(events).length <= THREAD_RESUME_MAX_REPLAY_EVENTS
    ? { hasCreateEvent }
    : undefined;
});

/**
 * Whether the missed events fit the replay limit once superseded updates merge; `undefined` asks
 * for a snapshot. Past the limit it reads only the fields that decide a merge, in batches that stop
 * at the raw payload limit. A gap it cannot measure gets a snapshot too.
 */
export const measureMissedEvents = Effect.fn("jones.resumeReplay.measureMissedEvents")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly stats: MissedEventStats;
  }) {
    if (input.stats.eventCount <= THREAD_RESUME_MAX_REPLAY_EVENTS) {
      return { hasCreateEvent: input.stats.hasCreateEvent };
    }
    return yield* measureLongGap(input).pipe(sendPageWhenUnmeasured(input.threadId));
  },
);
