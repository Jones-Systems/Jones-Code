import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_external_request_links (
      link_id TEXT PRIMARY KEY NOT NULL,
      label TEXT NOT NULL,
      project_key TEXT,
      token_hash TEXT NOT NULL,
      signing_secret TEXT NOT NULL,
      route_json TEXT NOT NULL,
      allowed_origins_json TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      revoked_at TEXT
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_external_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      link_id TEXT NOT NULL REFERENCES jones_external_request_links(link_id),
      submission_id TEXT NOT NULL,
      relay_delivery_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      canonical_content_digest TEXT NOT NULL,
      risk TEXT NOT NULL CHECK (risk IN ('standard', 'destructive')),
      risk_signals_json TEXT NOT NULL,
      classifier_version TEXT NOT NULL,
      proposed_route_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
      revision INTEGER NOT NULL CHECK (revision > 0),
      decision_json TEXT,
      dispatch_state TEXT NOT NULL CHECK (dispatch_state IN ('none', 'pending', 'dispatched', 'failed')),
      dispatch_thread_id TEXT,
      dispatch_command_id TEXT,
      dispatch_message_id TEXT,
      received_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`CREATE UNIQUE INDEX jones_external_request_submission
    ON jones_external_requests(link_id, submission_id)`;
  yield* sql`CREATE INDEX jones_external_request_status_received
    ON jones_external_requests(status, received_at)`;
  yield* sql`CREATE INDEX jones_external_request_link_status
    ON jones_external_requests(link_id, status, received_at)`;
  yield* sql`CREATE INDEX jones_external_request_dispatch_pending
    ON jones_external_requests(updated_at, request_id) WHERE dispatch_state = 'pending'`;
  yield* sql`CREATE INDEX jones_external_request_expiry
    ON jones_external_requests(expires_at) WHERE status = 'pending'`;
});
