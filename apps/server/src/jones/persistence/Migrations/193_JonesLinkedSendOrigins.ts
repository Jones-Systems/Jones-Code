import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Keep only the immutable route and fingerprints. A row proves reservation, never delivery.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_linked_send_origins (
    forwarded_key TEXT PRIMARY KEY NOT NULL,
    owner_digest TEXT NOT NULL CHECK(length(owner_digest) = 64),
    destination_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    link_generation TEXT NOT NULL CHECK(length(link_generation) > 0),
    receipt_version TEXT NOT NULL CHECK(receipt_version = 'jones.remote-followup-receipt/v1'),
    request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
    runtime_mode TEXT NOT NULL,
    interaction_mode TEXT NOT NULL
  ) STRICT`;
  yield* sql`CREATE TRIGGER jones_linked_send_origins_no_update
    BEFORE UPDATE ON jones_linked_send_origins
    BEGIN SELECT RAISE(ABORT, 'Linked SEND origins are immutable'); END`;
  yield* sql`CREATE TRIGGER jones_linked_send_origins_no_replace
    BEFORE INSERT ON jones_linked_send_origins
    WHEN EXISTS (SELECT 1 FROM jones_linked_send_origins WHERE forwarded_key = NEW.forwarded_key)
    BEGIN SELECT RAISE(ABORT, 'Linked SEND origin already bound'); END`;
});
