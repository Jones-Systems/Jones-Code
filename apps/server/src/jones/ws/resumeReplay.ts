import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { coalesceLiveUpdatedEvents } from "../../orchestration-v2/ThreadLiveEventCoalescer.ts";
import { THREAD_RESUME_MAX_REPLAY_EVENTS } from "../../orchestration-v2/ThreadStream.ts";

/**
 * Stored events a resume may read. Streaming saves an answer or a command's output many times over,
 * so a long gap can still merge to a short replay. The raw payload limit bounds memory; this bounds
 * the rows below it.
 */
export const THREAD_RESUME_MAX_STORED_EVENTS = 1_024;

type ThreadEventItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

/**
 * Whether the missed events fit the replay limit once superseded updates merge. Past the limit it
 * reads only the fields that decide a merge, so a gap that ends in a snapshot never pays to decode
 * the event bodies first.
 */
export const missedEventsFitReplay = Effect.fn("jones.resumeReplay.missedEventsFitReplay")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly storedEventCount: number;
  }) {
    if (input.storedEventCount <= THREAD_RESUME_MAX_REPLAY_EVENTS) return true;
    if (input.storedEventCount > THREAD_RESUME_MAX_STORED_EVENTS) return false;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly sequence: number;
      readonly type: string;
      readonly runId: string | null;
      readonly id: string | null;
      readonly itemType: string | null;
      readonly status: string | null;
      readonly role: string | null;
      readonly streaming: number | null;
    }>`
      SELECT
        sequence,
        event_type AS "type",
        json_extract(metadata_json, '$.runId') AS "runId",
        json_extract(payload_json, '$.id') AS "id",
        json_extract(payload_json, '$.type') AS "itemType",
        json_extract(payload_json, '$.status') AS "status",
        json_extract(payload_json, '$.role') AS "role",
        json_extract(payload_json, '$.streaming') AS "streaming"
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${input.threadId}
        AND application_event_version = 2
        AND event_type NOT IN ('legacy-bootstrap.preflight-intent', 'legacy-bootstrap.preflight-outcome')
        AND sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence}
      ORDER BY sequence ASC
      LIMIT ${THREAD_RESUME_MAX_STORED_EVENTS + 1}
    `.pipe(NodeSqliteClient.readOnly);
    // The merge reads only these fields, so the real rule decides without a second copy of it here.
    const events = rows.map(
      ({ sequence, type, runId, id, itemType, status, role, streaming }) =>
        ({
          kind: "event",
          sequence,
          event: {
            type,
            threadId: input.threadId,
            ...(runId === null ? {} : { runId }),
            payload: { id, type: itemType, status, role, streaming: streaming === 1 },
          },
        }) as unknown as ThreadEventItem,
    );
    return coalesceLiveUpdatedEvents(events).length <= THREAD_RESUME_MAX_REPLAY_EVENTS;
  },
);
