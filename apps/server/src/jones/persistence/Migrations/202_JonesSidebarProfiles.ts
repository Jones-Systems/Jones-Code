import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_sidebar_profiles (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, color TEXT, order_key TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    rev INTEGER NOT NULL, origin TEXT NOT NULL
  ) STRICT`;
  yield* sql`CREATE TABLE jones_sidebar_profile_members (
    member_kind TEXT NOT NULL CHECK (member_kind IN ('workstream', 'thread')),
    member_id TEXT NOT NULL, profile_id TEXT,
    updated_at TEXT NOT NULL, rev INTEGER NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY (member_kind, member_id)
  ) STRICT`;
  yield* sql`CREATE TABLE jones_sidebar_profile_meta (
    key TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL
  ) STRICT`;
  yield* sql`INSERT INTO jones_sidebar_profile_meta(key, value) VALUES ('sequence', 0)`;
  // A thread that leaves a Workstream, or whose Workstream is deleted, stays in the profile it was
  // shown in. A trigger covers every path that clears an assignment, in the same transaction.
  yield* sql`CREATE TRIGGER jones_sidebar_profile_keep_thread
    AFTER UPDATE OF workstream_id ON jones_personal_workstream_assignments
    WHEN OLD.workstream_id IS NOT NULL AND NEW.workstream_id IS NULL
    BEGIN
      INSERT INTO jones_sidebar_profile_members
        (member_kind, member_id, profile_id, updated_at, rev, origin)
      SELECT 'thread', NEW.thread_id, m.profile_id, NEW.updated_at, 1, 'workstream-left'
      FROM jones_sidebar_profile_members m
      JOIN jones_sidebar_profiles p ON p.id = m.profile_id AND p.deleted_at IS NULL
      WHERE m.member_kind = 'workstream' AND m.member_id = OLD.workstream_id
      ON CONFLICT(member_kind, member_id) DO UPDATE SET
        profile_id = excluded.profile_id, updated_at = excluded.updated_at,
        rev = jones_sidebar_profile_members.rev + 1, origin = excluded.origin;
      UPDATE jones_sidebar_profile_meta SET value = value + 1 WHERE key = 'sequence';
    END`;
});
