import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_worktree_publish_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      requester_label TEXT NOT NULL,
      requester_environment_id TEXT,
      requester_thread_id TEXT,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      checkout_id TEXT NOT NULL,
      intent TEXT NOT NULL CHECK(intent IN ('snapshot', 'takeover')),
      content TEXT NOT NULL CHECK(content IN ('commits', 'commits_and_wip')),
      suggested_untracked_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK(
        status IN ('pending', 'executing', 'published', 'denied', 'cancelled', 'expired', 'failed')
      ),
      revision INTEGER NOT NULL DEFAULT 1,
      decision TEXT CHECK(
        decision IS NULL OR decision IN ('push_branch', 'push_wip_snapshot', 'hand_over', 'deny')
      ),
      decided_by TEXT CHECK(decided_by IS NULL OR decided_by IN ('owner', 'policy')),
      policy_revision INTEGER,
      preflight_json TEXT,
      binding_digest TEXT,
      approved_untracked_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT,
      failure_code TEXT,
      deny_reason TEXT,
      stale_count INTEGER NOT NULL DEFAULT 0,
      scratch_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      terminal_at TEXT,
      UNIQUE(session_id, idempotency_key)
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX jones_worktree_publish_requests_status_idx
      ON jones_worktree_publish_requests (status, created_at DESC)
  `;
  yield* sql`
    CREATE UNIQUE INDEX jones_worktree_publish_requests_executing_checkout_idx
      ON jones_worktree_publish_requests (checkout_id)
      WHERE status = 'executing'
  `;
  yield* sql`
    CREATE TABLE jones_worktree_publish_policy (
      session_id TEXT PRIMARY KEY NOT NULL,
      mode TEXT NOT NULL DEFAULT 'ask_owner' CHECK(
        mode IN ('deny', 'ask_owner', 'auto_clean', 'auto_clean_and_wip')
      ),
      excluded_project_ids TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_worktree_publish_settings (
      id INTEGER PRIMARY KEY NOT NULL CHECK(id = 1),
      auto_publish_enabled INTEGER NOT NULL DEFAULT 0 CHECK(auto_publish_enabled IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_worktree_takeover_fences (
      fence_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      common_dir_digest TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_title TEXT NOT NULL,
      branch_ref TEXT NOT NULL,
      branch TEXT NOT NULL,
      checkout_id TEXT NOT NULL,
      holder_session_id TEXT NOT NULL,
      holder_label TEXT NOT NULL,
      state TEXT NOT NULL CHECK(
        state IN ('preparing', 'held', 'release_requested', 'reclaimed', 'aborted')
      ),
      generation INTEGER NOT NULL DEFAULT 1,
      handoff_sha TEXT,
      release_sha TEXT,
      residual_local_changes INTEGER NOT NULL DEFAULT 0 CHECK(residual_local_changes IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE UNIQUE INDEX jones_worktree_takeover_fences_active_branch_idx
      ON jones_worktree_takeover_fences (common_dir_digest, branch_ref)
      WHERE state IN ('preparing', 'held', 'release_requested')
  `;
});
