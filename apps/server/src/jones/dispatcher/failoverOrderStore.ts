import { DispatcherFailoverOrder, DispatcherSlotError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const IdsJson = Schema.fromJsonString(DispatcherFailoverOrder.fields.environmentIds);
const decodeIds = Schema.decodeEffect(IdsJson);
const encodeIds = Schema.encodeEffect(IdsJson);

export const readFailoverOrder = Effect.fn("DispatcherFailoverOrderStore.read")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ environmentIdsJson: string; revision: number; updatedAt: string }>`
    SELECT environment_ids_json AS environmentIdsJson, revision, updated_at AS updatedAt
    FROM jones_dispatcher_failover_order WHERE slot_id = 'primary'
  `;
  if (!row) return null;
  return {
    environmentIds: yield* decodeIds(row.environmentIdsJson),
    revision: row.revision,
    updatedAt: row.updatedAt,
  };
});

export const writeFailoverOrder = Effect.fn("DispatcherFailoverOrderStore.write")(function* (
  order: DispatcherFailoverOrder,
) {
  const sql = yield* SqlClient.SqlClient;
  const environmentIdsJson = yield* encodeIds(order.environmentIds);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO jones_dispatcher_failover_order
          (slot_id, environment_ids_json, revision, updated_at)
        VALUES ('primary', ${environmentIdsJson}, ${order.revision}, ${order.updatedAt})
        ON CONFLICT (slot_id) DO UPDATE SET
          environment_ids_json = excluded.environment_ids_json,
          revision = excluded.revision,
          updated_at = excluded.updated_at
        WHERE excluded.revision > jones_dispatcher_failover_order.revision
      `;
      const current = yield* readFailoverOrder();
      if (!current) return yield* new DispatcherSlotError({ code: "storage_unavailable" });
      return current;
    }),
  );
});
