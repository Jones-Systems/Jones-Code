import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A row records an icon choice, including an explicit clear, and the revision that made it.
  yield* sql`CREATE TABLE jones_sidebar_profile_icons (
    profile_id TEXT PRIMARY KEY NOT NULL, icon_state_json TEXT NOT NULL
  ) STRICT`;
});
