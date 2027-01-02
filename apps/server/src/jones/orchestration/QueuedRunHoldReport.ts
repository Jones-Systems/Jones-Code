import type { RunId } from "@t3tools/contracts/baseSchemas";
import { parseStartHold, type QueuedRunHold } from "@t3tools/contracts/jones/queuedRunHold";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeQueueHoldStore } from "./QueueHoldStore.ts";

/** The hold that keeps this run queued, for a caller waiting on it. Undefined when it is not held. */
export const readQueuedRunHold = Effect.fn("QueuedRunHoldReport.read")(function* (
  sql: SqlClient.SqlClient | undefined,
  run: Pick<OrchestrationV2Run, "id" | "status" | "queueHeld"> | null,
) {
  if (run === null || run.status !== "queued" || run.queueHeld !== true) return undefined;
  const hold =
    sql === undefined
      ? undefined
      : (yield* makeQueueHoldStore(sql, makeJonesTablePresence(sql)).get([run.id])).get(run.id);
  const report: QueuedRunHold = {
    reason: hold?.reason ?? "unrecorded",
    heldAt: hold === undefined ? null : DateTime.formatIso(hold.heldAt),
  };
  return report;
});

/** Why a refused start waits. Undefined for any other run, or when the hold cannot be read. */
export const readStartHold = Effect.fn("QueuedRunHoldReport.readStartHold")(
  function* (sql: SqlClient.SqlClient, runId: RunId) {
    const holds = yield* makeQueueHoldStore(sql, makeJonesTablePresence(sql)).get([runId]);
    return parseStartHold(holds.get(runId)?.reason);
  },
  Effect.catch((cause) =>
    Effect.logWarning("Could not read why a start waits", { cause }).pipe(Effect.as(undefined)),
  ),
);
