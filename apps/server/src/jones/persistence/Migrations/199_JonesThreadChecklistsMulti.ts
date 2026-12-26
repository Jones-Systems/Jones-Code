import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface LegacyItemRow {
  readonly thread_id: string;
  readonly item_id: string;
  readonly text: string;
  readonly status: string;
  readonly section: string | null;
  readonly note: string | null;
  readonly position: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface MigratedItem extends LegacyItemRow {
  readonly restore_after_item_id: string | null;
  readonly restore_index: number | null;
}

// Frozen copy of the ordering rule at the time of this migration: within each section, done
// items move below unfinished ones (keeping the section's slots), and each done item remembers
// the item that preceded it so unchecking it puts it back.
const settleLegacyThread = (rows: ReadonlyArray<LegacyItemRow>): ReadonlyArray<MigratedItem> => {
  const slots = new Map<string | null, Array<number>>();
  const members = new Map<string | null, Array<MigratedItem>>();
  rows.forEach((row, index) => {
    const sectionMembers = members.get(row.section) ?? [];
    const placement =
      row.status === "done"
        ? {
            restore_after_item_id: sectionMembers.at(-1)?.item_id ?? null,
            restore_index: sectionMembers.length,
          }
        : { restore_after_item_id: null, restore_index: null };
    sectionMembers.push({ ...row, ...placement });
    members.set(row.section, sectionMembers);
    const sectionSlots = slots.get(row.section) ?? [];
    sectionSlots.push(index);
    slots.set(row.section, sectionSlots);
  });
  const settled: Array<MigratedItem> = [];
  for (const [section, sectionSlots] of slots) {
    const sectionMembers = members.get(section)!;
    const ordered = [
      ...sectionMembers.filter((item) => item.status !== "done"),
      ...sectionMembers.filter((item) => item.status === "done"),
    ];
    sectionSlots.forEach((slot, index) => {
      settled[slot] = ordered[index]!;
    });
  }
  return settled;
};

// One checklist per thread becomes the thread's `default` checklist. Rebuilds both Jones-owned
// tables with a (thread_id, checklist_id) key and adds remembered placement for done items.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Dropping the old parent counts children as violations until the rename completes.
  yield* sql`PRAGMA defer_foreign_keys = ON`;

  yield* sql`CREATE TABLE jones_thread_checklists_next (
    thread_id TEXT NOT NULL,
    checklist_id TEXT NOT NULL CHECK (length(checklist_id) > 0 AND length(checklist_id) <= 128),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 160),
    position INTEGER NOT NULL CHECK (position >= 0),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, checklist_id)
  )`;
  yield* sql`
    INSERT INTO jones_thread_checklists_next (
      thread_id, checklist_id, title, position, revision, created_at, updated_at
    )
    SELECT thread_id, 'default', title, 0, revision, created_at, updated_at
    FROM jones_thread_checklists
  `;

  yield* sql`CREATE TABLE jones_thread_checklist_items_next (
    thread_id TEXT NOT NULL,
    checklist_id TEXT NOT NULL,
    item_id TEXT NOT NULL CHECK (length(item_id) > 0 AND length(item_id) <= 128),
    text TEXT NOT NULL CHECK (length(text) > 0 AND length(text) <= 500),
    status TEXT NOT NULL CHECK (status IN ('open', 'done', 'waiting', 'blocked')),
    section TEXT CHECK (section IS NULL OR (length(section) > 0 AND length(section) <= 120)),
    note TEXT CHECK (note IS NULL OR (length(note) > 0 AND length(note) <= 1000)),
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
      REFERENCES jones_thread_checklists_next(thread_id, checklist_id) ON DELETE CASCADE
  )`;

  const legacy = yield* sql<LegacyItemRow>`
    SELECT thread_id, item_id, text, status, section, note, position, created_at, updated_at, completed_at
    FROM jones_thread_checklist_items
    ORDER BY thread_id ASC, position ASC, item_id ASC
  `;
  const byThread = new Map<string, Array<LegacyItemRow>>();
  for (const row of legacy) {
    const rows = byThread.get(row.thread_id) ?? [];
    rows.push(row);
    byThread.set(row.thread_id, rows);
  }
  for (const rows of byThread.values()) {
    const settled = settleLegacyThread(rows);
    for (let position = 0; position < settled.length; position += 1) {
      const item = settled[position]!;
      yield* sql`
        INSERT INTO jones_thread_checklist_items_next (
          thread_id, checklist_id, item_id, text, status, section, note, position,
          restore_after_item_id, restore_index, created_at, updated_at, completed_at
        ) VALUES (
          ${item.thread_id}, 'default', ${item.item_id}, ${item.text}, ${item.status},
          ${item.section}, ${item.note}, ${position}, ${item.restore_after_item_id},
          ${item.restore_index}, ${item.created_at}, ${item.updated_at}, ${item.completed_at}
        )
      `;
    }
  }

  yield* sql`DROP TABLE jones_thread_checklist_items`;
  yield* sql`DROP TABLE jones_thread_checklists`;
  yield* sql`ALTER TABLE jones_thread_checklists_next RENAME TO jones_thread_checklists`;
  yield* sql`ALTER TABLE jones_thread_checklist_items_next RENAME TO jones_thread_checklist_items`;
  yield* sql`CREATE INDEX jones_thread_checklists_order
    ON jones_thread_checklists (thread_id, position, checklist_id)`;
  yield* sql`CREATE INDEX jones_thread_checklist_items_order
    ON jones_thread_checklist_items (thread_id, checklist_id, position, item_id)`;
});
