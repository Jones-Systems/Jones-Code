import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherDegradation } from "@t3tools/contracts/jones/dispatcher";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const isDegradationPending = Effect.fn("DispatcherDegradationAlerts.isPending")(function* (
  environmentId: EnvironmentId,
  event: Omit<DispatcherDegradation, "observedAt">,
) {
  const sql = yield* SqlClient.SqlClient;
  const { slotRevision, issue } = event;
  const [record] = yield* sql`
    SELECT 1 FROM jones_dispatcher_slots
    WHERE slot_id = 'primary' AND revision = ${slotRevision}
      AND NOT EXISTS (
        SELECT 1 FROM jones_dispatcher_degradation_alerts
        WHERE environment_id = ${environmentId} AND slot_revision = ${slotRevision}
          AND status = ${issue.status} AND reason = ${issue.reason}
      )
  `;
  return record !== undefined;
});

export const markDegradationPublished = Effect.fn("DispatcherDegradationAlerts.markPublished")(
  function* (environmentId: EnvironmentId, { slotRevision, issue }: DispatcherDegradation) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        INSERT INTO jones_dispatcher_degradation_alerts (environment_id, slot_revision, status, reason)
        SELECT ${environmentId}, ${slotRevision}, ${issue.status}, ${issue.reason}
        FROM jones_dispatcher_slots WHERE slot_id = 'primary' AND revision = ${slotRevision}
        ON CONFLICT DO NOTHING
      `;
        yield* sql`
        DELETE FROM jones_dispatcher_degradation_alerts
        WHERE environment_id = ${environmentId} AND slot_revision < ${slotRevision}
      `;
      }),
    );
  },
);
