import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Sparse evidence for new winners only. A pre-existing rejection cannot identify its SEND.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_linked_send_rejections (
    command_id TEXT PRIMARY KEY NOT NULL,
    origin_namespace TEXT NOT NULL,
    forwarded_key TEXT NOT NULL,
    link_session_id TEXT NOT NULL,
    source_environment_id TEXT NOT NULL,
    source_thread_id TEXT,
    destination_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    thread_created_at TEXT NOT NULL,
    digest_version TEXT NOT NULL CHECK(digest_version = 'jones.remote-followup-receipt/v1'),
    request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND length(CAST(request_digest AS BLOB)) = 64
      AND request_digest NOT GLOB '*[^0-9a-f]*'),
    rejected_at TEXT NOT NULL,
    result_sequence INTEGER NOT NULL CHECK(result_sequence >= 0)
  ) STRICT`;
  yield* sql`CREATE TRIGGER jones_linked_send_rejections_no_update
    BEFORE UPDATE ON jones_linked_send_rejections
    BEGIN SELECT RAISE(ABORT, 'Linked SEND rejections are immutable'); END`;
  yield* sql`CREATE TRIGGER jones_linked_send_rejections_no_replace
    BEFORE INSERT ON jones_linked_send_rejections
    WHEN EXISTS (SELECT 1 FROM jones_linked_send_rejections WHERE command_id = NEW.command_id)
    BEGIN SELECT RAISE(ABORT, 'Linked SEND rejection already recorded'); END`;
});
