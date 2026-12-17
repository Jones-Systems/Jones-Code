import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_account_routing_policies (
    family TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    policy_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    active_rule_id TEXT
  )`;
  yield* sql`CREATE TABLE jones_account_routing_latches (
    family TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    phase_index INTEGER NOT NULL,
    account_key TEXT NOT NULL,
    hit_at TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    PRIMARY KEY (family, rule_id, phase_index, account_key)
  ) WITHOUT ROWID`;
});
