import type { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const isStartError = Schema.is(ProviderAdapterTurnStartError);

// No reply, no provider turn and a retryable error all leave delivery unknown.
export function refusedStart(error: unknown, run: OrchestrationV2Run) {
  return (
    isStartError(error) &&
    error.threadId === run.threadId &&
    error.runId === run.id &&
    error.providerThreadId === run.providerThreadId &&
    findProviderControlOutcomeUnknown(error) === undefined &&
    error.refusedBeforePrompt === true
  );
}

export const makeRefusedStarts = (sql: SqlClient.SqlClient) => {
  const present = makeJonesTablePresence(sql)("jones_refused_starts");
  return {
    record: Effect.fn("RefusedStarts.record")(function* (
      threadId: ThreadId,
      runId: RunId,
      attemptId: RunAttemptId,
    ) {
      if (yield* present)
        yield* sql`INSERT OR IGNORE INTO jones_refused_starts VALUES (${threadId}, ${runId}, ${attemptId})`;
    }),
    read: Effect.fn("RefusedStarts.read")(
      function* (threadId: ThreadId) {
        if (!(yield* present)) return new Set<RunAttemptId>();
        const rows = yield* sql<{ attempt_id: RunAttemptId }>`
        SELECT attempt_id FROM jones_refused_starts WHERE thread_id = ${threadId}`;
        return new Set(rows.map((row) => row.attempt_id));
      },
      Effect.orElseSucceed(() => new Set<RunAttemptId>()),
    ),
  };
};
