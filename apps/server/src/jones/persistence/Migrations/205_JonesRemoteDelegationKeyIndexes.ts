import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * SQLite uses these only while the expressions match `remoteDelegation/IntentStore.ts` exactly.
 * Do not lead with the parent thread: that index would draw the task and pending-target lookups
 * away from their more selective ones.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX jones_remote_delegation_by_launch_key
    ON jones_remote_delegation_intents(json_extract(envelope_json, '$.launch.clientRequestId'))
    WHERE json_extract(envelope_json, '$.launch.clientRequestId') IS NOT NULL`;
  yield* sql`CREATE INDEX jones_remote_delegation_by_send_key
    ON jones_remote_delegation_intents(json_extract(envelope_json, '$.send.arguments.clientRequestId'))
    WHERE json_extract(envelope_json, '$.send.arguments.clientRequestId') IS NOT NULL`;
});
