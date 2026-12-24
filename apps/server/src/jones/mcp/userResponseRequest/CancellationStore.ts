import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { UserResponseRequestCancellation } from "@t3tools/contracts/jones/threadTimelineMetadata";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { RecordedStoredLifecycleEvent } from "../../../orchestration-v2/RecordedTypes.ts";
import type { JonesTablePresence } from "../../persistence/JonesTablePresence.ts";

// Only the server's delegated completion path supplies this marker.
export const DelegatedQuestionCleanup = Context.Reference<RuntimeRequestId | undefined>(
  "t3/jones/userResponseRequest/DelegatedQuestionCleanup",
  { defaultValue: () => undefined },
);

const tableName = "jones_user_response_request_cancellations";
export type RequestCancellations = ReadonlyMap<
  RuntimeRequestId,
  { readonly threadId: ThreadId; readonly cancellation: UserResponseRequestCancellation }
>;

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    UserResponseRequestCancellation.mapFields((fields) => ({
      ...fields,
      requestId: RuntimeRequestId,
      threadId: ThreadId,
    })),
  ),
);

export function makeCancellationStore(sql: SqlClient.SqlClient, hasTable: JonesTablePresence) {
  return {
    record(commandType: string, storedEvents: ReadonlyArray<RecordedStoredLifecycleEvent>) {
      if (
        commandType !== "thread.user-input.dismiss" &&
        commandType !== "thread.settle" &&
        commandType !== "runtime-request.respond"
      ) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        const cleanupRequestId = yield* DelegatedQuestionCleanup;
        for (const { event } of storedEvents) {
          if (event.type !== "runtime-request.updated") continue;
          const request = event.payload;
          if (
            request.kind !== "user_input" ||
            request.responseCapability.type !== "message" ||
            request.status !== "resolved" ||
            request.decision !== "cancel" ||
            request.resolvedAt === null
          ) {
            continue;
          }
          if (!(yield* hasTable(tableName))) return;
          const { actorCategory, reason }: Omit<UserResponseRequestCancellation, "recordedAt"> =
            commandType === "thread.user-input.dismiss"
              ? cleanupRequestId === request.id
                ? { actorCategory: "system", reason: "delegated_completion_cleanup" }
                : { actorCategory: "user", reason: "user_dismissed" }
              : commandType === "thread.settle"
                ? { actorCategory: "system", reason: "thread_settled" }
                : { actorCategory: "unknown", reason: "cancelled" };
          const recordedAt = DateTime.formatIso(request.resolvedAt);
          yield* sql`
            INSERT INTO jones_user_response_request_cancellations
              (request_id, actor_category, reason, recorded_at)
            SELECT runtime_request_id, ${actorCategory}, ${reason}, ${recordedAt}
            FROM orchestration_v2_projection_runtime_requests
            WHERE runtime_request_id = ${request.id} AND thread_id = ${event.threadId}
              AND status = 'resolved' AND resolved_at = ${recordedAt}
              AND json_extract(payload_json, '$.decision') = 'cancel'
            ON CONFLICT(request_id) DO NOTHING
          `;
        }
      });
    },
    read: Effect.fn("UserResponseRequestCancellation.read")(function* (
      requestIds: ReadonlyArray<RuntimeRequestId>,
    ) {
      const cancellations: Map<
        RuntimeRequestId,
        { readonly threadId: ThreadId; readonly cancellation: UserResponseRequestCancellation }
      > = new Map();
      if (requestIds.length === 0 || !(yield* hasTable(tableName))) return cancellations;
      const rows = yield* sql`
        SELECT c.request_id AS requestId, r.thread_id AS threadId,
          c.actor_category AS actorCategory, c.reason, c.recorded_at AS recordedAt
        FROM jones_user_response_request_cancellations AS c
        JOIN orchestration_v2_projection_runtime_requests AS r
          ON r.runtime_request_id = c.request_id
        WHERE c.request_id IN ${sql.in(requestIds)}
          AND r.status = 'resolved' AND r.resolved_at = c.recorded_at
          AND json_extract(r.payload_json, '$.decision') = 'cancel'
      `.pipe(Effect.flatMap(decodeRows));
      for (const { requestId, threadId, ...cancellation } of rows) {
        cancellations.set(requestId, { threadId, cancellation });
      }
      return cancellations;
    }),
  };
}
