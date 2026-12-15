import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_thread_checklists (
    thread_id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 160),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE jones_thread_checklist_items (
    thread_id TEXT NOT NULL REFERENCES jones_thread_checklists(thread_id) ON DELETE CASCADE,
    item_id TEXT NOT NULL CHECK (length(item_id) > 0 AND length(item_id) <= 128),
    text TEXT NOT NULL CHECK (length(text) > 0 AND length(text) <= 500),
    status TEXT NOT NULL CHECK (status IN ('open', 'done', 'waiting', 'blocked')),
    section TEXT CHECK (section IS NULL OR (length(section) > 0 AND length(section) <= 120)),
    note TEXT CHECK (note IS NULL OR (length(note) > 0 AND length(note) <= 1000)),
    position INTEGER NOT NULL CHECK (position >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    PRIMARY KEY (thread_id, item_id)
  )`;
  yield* sql`CREATE INDEX jones_thread_checklist_items_order
    ON jones_thread_checklist_items (thread_id, position, item_id)`;
});
