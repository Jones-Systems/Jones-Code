import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// SQLite cannot widen the status CHECK in place. Keep the parent and all restore metadata intact.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_thread_checklist_items_next (
    thread_id TEXT NOT NULL,
    checklist_id TEXT NOT NULL,
    item_id TEXT NOT NULL CHECK (length(item_id) > 0 AND length(item_id) <= 128),
    text TEXT NOT NULL CHECK (length(text) > 0 AND length(text) <= 500),
    status TEXT NOT NULL CHECK (status IN ('open', 'needs_you', 'done', 'waiting', 'blocked')),
    section TEXT CHECK (section IS NULL OR (length(section) > 0 AND length(section) <= 120)),
    note TEXT CHECK (note IS NULL OR (length(note) > 0 AND length(note) <= 1000)),
    details TEXT CHECK (details IS NULL OR length(details) BETWEEN 1 AND 4000),
    position INTEGER NOT NULL CHECK (position >= 0),
    restore_after_item_id TEXT CHECK (
      restore_after_item_id IS NULL OR
      (length(restore_after_item_id) > 0 AND length(restore_after_item_id) <= 128)
    ),
    restore_index INTEGER CHECK (restore_index IS NULL OR restore_index >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    PRIMARY KEY (thread_id, checklist_id, item_id),
    FOREIGN KEY (thread_id, checklist_id)
      REFERENCES jones_thread_checklists(thread_id, checklist_id) ON DELETE CASCADE
  )`;

  yield* sql`
    INSERT INTO jones_thread_checklist_items_next (
      thread_id, checklist_id, item_id, text, status, section, note, position,
      restore_after_item_id, restore_index, created_at, updated_at, completed_at
    )
    SELECT thread_id, checklist_id, item_id, text, status, section, note, position,
      restore_after_item_id, restore_index, created_at, updated_at, completed_at
    FROM jones_thread_checklist_items
  `;
  const [counts] = yield* sql<{ original: number; copied: number }>`
    SELECT (SELECT count(*) FROM jones_thread_checklist_items) AS original,
           (SELECT count(*) FROM jones_thread_checklist_items_next) AS copied
  `;
  if (!counts || counts.original !== counts.copied) {
    return yield* Effect.die(new Error("Checklist item count changed during migration"));
  }

  yield* sql`DROP TABLE jones_thread_checklist_items`;
  yield* sql`ALTER TABLE jones_thread_checklist_items_next RENAME TO jones_thread_checklist_items`;
  yield* sql`CREATE INDEX jones_thread_checklist_items_order
    ON jones_thread_checklist_items (thread_id, checklist_id, position, item_id)`;
});
