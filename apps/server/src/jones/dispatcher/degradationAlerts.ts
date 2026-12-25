import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherDegradation } from "@t3tools/contracts/jones/dispatcher";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const RUN_FAILED = "run_failed:";
/** Far more than one slot lists at once, so a pruned alert cannot be sent again. */
const REMEMBERED_RUN_ALERTS = 256;

type Degradation = Omit<DispatcherDegradation, "observedAt">;

/** A failed run alerts once per state, whichever revision the slot has reached by then. */
const reasonOf = ({ issue, failedRun }: Degradation) =>
  failedRun ? `${RUN_FAILED}${failedRun.runId}:${failedRun.state}` : issue.reason;

export const isDegradationPending = Effect.fn("DispatcherDegradationAlerts.isPending")(function* (
  environmentId: EnvironmentId,
  event: Degradation,
) {
  const sql = yield* SqlClient.SqlClient;
  const { slotRevision, issue, failedRun } = event;
  const [record] = yield* sql`
    SELECT 1 FROM jones_dispatcher_slots
    WHERE slot_id = 'primary' AND revision = ${slotRevision}
      AND NOT EXISTS (
        SELECT 1 FROM jones_dispatcher_degradation_alerts
        WHERE environment_id = ${environmentId}
          AND (slot_revision = ${slotRevision} OR ${failedRun ? 1 : 0} = 1)
          AND status = ${issue.status} AND reason = ${reasonOf(event)}
      )
  `;
  return record !== undefined;
});

export const markDegradationPublished = Effect.fn("DispatcherDegradationAlerts.markPublished")(
  function* (environmentId: EnvironmentId, event: DispatcherDegradation) {
    const sql = yield* SqlClient.SqlClient;
    const { slotRevision, issue } = event;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        INSERT INTO jones_dispatcher_degradation_alerts (environment_id, slot_revision, status, reason)
        SELECT ${environmentId}, ${slotRevision}, ${issue.status}, ${reasonOf(event)}
        FROM jones_dispatcher_slots WHERE slot_id = 'primary' AND revision = ${slotRevision}
        ON CONFLICT DO NOTHING
      `;
        yield* sql`
        DELETE FROM jones_dispatcher_degradation_alerts
        WHERE environment_id = ${environmentId} AND slot_revision < ${slotRevision}
          AND (substr(reason, 1, ${RUN_FAILED.length}) <> ${RUN_FAILED}
            OR rowid NOT IN (SELECT rowid FROM jones_dispatcher_degradation_alerts
              ORDER BY rowid DESC LIMIT ${REMEMBERED_RUN_ALERTS}))
      `;
      }),
    );
  },
);
