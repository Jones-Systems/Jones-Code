import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Sparse rows keyed by upstream project id, with no reference to projection_projects.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_project_root_facts (
    project_id TEXT PRIMARY KEY NOT NULL,
    workspace_root TEXT NOT NULL,
    checkout_kind TEXT NOT NULL CHECK (checkout_kind IN ('linked_worktree', 'main_checkout')),
    git_common_dir TEXT NOT NULL,
    branch TEXT,
    head TEXT,
    origin_url TEXT,
    observed_at TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE jones_project_root_recoveries (
    project_id TEXT PRIMARY KEY NOT NULL,
    workspace_root TEXT NOT NULL,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('attempting', 'recreated', 'failed')),
    plan_json TEXT NOT NULL,
    outcome TEXT,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID`;
});
