import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeDependencyStore } from "../threadResultDependencies/DependencyStore.ts";
import { dispatcherDigest } from "./slotStore.ts";

/**
 * Closes replaced Dispatchers to messages from other threads, which would otherwise keep reaching
 * a thread that no longer routes work. The owner's messages and requested results still arrive.
 */
export function makeRetiredThreads(input: {
  readonly sql: SqlClient.SqlClient;
  readonly projections: Pick<ProjectionStoreV2["Service"], "getThreadShell">;
  readonly orchestrator: Pick<OrchestratorV2["Service"], "dispatch">;
}) {
  const { sql, projections, orchestrator } = input;
  const tables = makeJonesTablePresence(sql);

  const setBlocked = (threadId: ThreadId, slotRevision: number, blocked: boolean) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(
        "jones:dispatcher:retire:" + dispatcherDigest({ threadId, slotRevision, blocked }),
      ),
      threadId,
      threadMessagesBlocked: blocked,
    });

  /** Every thread the slot was ever bound to, except the bound one and those already handled. */
  const readRetired = sql<{ threadId: ThreadId; slotRevision: number }>`
    WITH bindings AS (
      SELECT json_extract(result_json, '$.binding.threadId') AS thread_id,
             json_extract(result_json, '$.revision') AS revision
      FROM jones_dispatcher_requests
      UNION ALL
      SELECT previous_thread_id, revision - 1 FROM jones_dispatcher_slots
    )
    SELECT thread.thread_id AS threadId, MAX(bindings.revision) AS slotRevision
    FROM bindings
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = bindings.thread_id
    WHERE thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND thread.thread_id NOT IN (SELECT thread_id FROM jones_dispatcher_slots)
      AND thread.thread_id NOT IN (SELECT thread_id FROM jones_dispatcher_retirements)
    GROUP BY thread.thread_id ORDER BY slotRevision DESC
  `;

  const close = Effect.fn("DispatcherRetirement.close")(function* (
    threadId: ThreadId,
    slotRevision: number,
  ) {
    // Another thread that waits for this one's answer may still need to reach it.
    if (yield* tables("jones_thread_result_dependencies")) {
      const { owed } = yield* makeDependencyStore(sql, tables).duties(threadId);
      if (owed !== 0) return;
    }
    const shell = yield* projections.getThreadShell(threadId);
    if (!shell || shell.activeRunId !== null || (shell.runningSubagentCount ?? 0) > 0) return;
    if (shell.threadMessagesBlocked !== true) yield* setBlocked(threadId, slotRevision, true);
    yield* sql`
      INSERT INTO jones_dispatcher_retirements (thread_id, slot_revision, blocked_at)
      VALUES (${threadId}, ${slotRevision}, ${DateTime.formatIso(yield* DateTime.now)})
      ON CONFLICT (thread_id) DO NOTHING
    `;
  });

  /** Reopens a retired thread that the owner bound again. */
  const reopenBound = Effect.fn("DispatcherRetirement.reopenBound")(function* () {
    const [bound] = yield* sql<{ threadId: ThreadId; revision: number }>`
      SELECT slot.thread_id AS threadId, slot.revision FROM jones_dispatcher_slots AS slot
      JOIN jones_dispatcher_retirements AS retired ON retired.thread_id = slot.thread_id
    `;
    if (!bound) return;
    yield* setBlocked(bound.threadId, bound.revision, false);
    yield* sql`DELETE FROM jones_dispatcher_retirements WHERE thread_id = ${bound.threadId}`;
  });

  return Effect.fn("DispatcherRetirement.closeRetired")(
    function* () {
      yield* reopenBound();
      for (const { threadId, slotRevision } of yield* readRetired.pipe(readOnly))
        yield* close(threadId, slotRevision).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not close a replaced Dispatcher to other threads", {
              threadId,
              error,
            }),
          ),
        );
    },
    Effect.provideService(SqlClient.SqlClient, sql),
  );
}
