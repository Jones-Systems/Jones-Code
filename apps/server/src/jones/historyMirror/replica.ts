// oxlint-disable effecttsgo/node-builtin-import -- The replica is a separate, synchronous SQLite file owned by this module.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type {
  HistoryMirrorItem,
  HistoryMirrorReaderPolicy,
  HistoryMirrorSyncResponse,
  HistoryMirrorThread,
  HistoryMirrorThreadDelta,
} from "@t3tools/contracts/jones/historyMirror";
import { HISTORY_MIRROR_LIMITS } from "@t3tools/contracts/jones/historyMirror";

import { type RefetchReason, SyncMeter } from "./syncMeter.ts";
import { storedText, windowDigest } from "./windowDigest.ts";

/** Replica schema version, independent of `statev2.sqlite` migrations. */
const REPLICA_SCHEMA_VERSION = 1;
export const REPLICA_DIRECTORY = "jones-history-mirror";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mirror_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS mirror_projects (
  project_id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS mirror_threads (
  thread_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  creation_source TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL,
  model TEXT NOT NULL,
  runtime_mode TEXT NOT NULL,
  interaction_mode TEXT NOT NULL,
  parent_thread_id TEXT,
  relationship_to_parent TEXT,
  archived_at TEXT,
  settled_at TEXT,
  snoozed_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  run_count INTEGER NOT NULL,
  item_count INTEGER NOT NULL,
  truncated_older INTEGER NOT NULL DEFAULT 0,
  body_evicted INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS mirror_threads_updated_idx ON mirror_threads(updated_at, thread_id);
CREATE TABLE IF NOT EXISTS mirror_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL,
  model TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS mirror_runs_thread_idx ON mirror_runs(thread_id, ordinal);
CREATE TABLE IF NOT EXISTS mirror_timeline_items (
  thread_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  run_id TEXT,
  role TEXT NOT NULL,
  created_by TEXT,
  creation_source TEXT,
  text TEXT,
  text_truncated INTEGER NOT NULL,
  attachments_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, position)
) STRICT;
CREATE INDEX IF NOT EXISTS mirror_items_item_idx ON mirror_timeline_items(thread_id, item_id);
CREATE VIRTUAL TABLE IF NOT EXISTS mirror_messages_fts USING fts5(
  thread_id UNINDEXED, position UNINDEXED, kind UNINDEXED, text, tokenize = 'unicode61');
CREATE TABLE IF NOT EXISTS mirror_reader_policies (
  reader_session_id TEXT PRIMARY KEY NOT NULL,
  grant_revision INTEGER NOT NULL,
  excluded_project_ids TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
-- Finds a message's row in mirror_messages_fts, which cannot look up a thread without reading every
-- message. Position -1 is the title.
CREATE TABLE IF NOT EXISTS mirror_search_rows (
  thread_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  search_rowid INTEGER NOT NULL,
  PRIMARY KEY (thread_id, position)
) STRICT, WITHOUT ROWID;
-- What eviction took: a thread's window digest when its bodies went, its size when it went whole.
CREATE TABLE IF NOT EXISTS mirror_evictions (
  thread_id TEXT PRIMARY KEY NOT NULL,
  updated_at TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  window_digest TEXT
) STRICT, WITHOUT ROWID;
`;

/**
 * An older build can write this file without maintaining `mirror_search_rows` and
 * `mirror_evictions`. It stamps `synced_at` first, so this records the stamp they belong to.
 */
const SEARCH_MAP_KEY = "search_map";
interface SearchMapState {
  readonly syncedAt: string;
  readonly phase: "clear" | "fill" | "ready";
  /** The last search row already mapped. */
  readonly after: number;
}

/** Work that pauses at each `yield`, always between transactions. */
export type Slices<A> = Generator<void, A, void>;

/** Well under the 50 ms target: the last thread of a slice and its commit still run past this. */
const SLICE_MS = 20;
/** Copy the write-ahead log back once it holds this much; the copy ends in a disk flush. */
const CHECKPOINT_BYTES = 2 * 1024 * 1024;
const SEARCH_MAP_BATCH = 100;
const VACUUM_PAGES = 32;
/** Share of `maxBytes` past which a copy evicts. */
const EVICT_ABOVE = 0.9;
/** A thread's file size over its text: the text, its search copy and the search index. */
const STORED_PER_TEXT_BYTE = 3;

export interface SliceOptions {
  readonly meter?: SyncMeter;
  readonly sliceMs?: number;
}

/** Runs sliced work without pausing. */
const drain = <A>(slices: Slices<A>): A => {
  while (true) {
    const step = slices.next();
    if (step.done === true) return step.value;
  }
};

/** The search map did not describe the search table; it is rebuilt before the next write. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- crosses the synchronous replica boundary like ReplicaCorruptError
class SearchMapError extends Error {
  constructor() {
    super("The history mirror search map is stale.");
  }
}

export interface ApplyResult {
  /** Threads this page did not bring up to date; each must be fetched whole. */
  readonly refetch: ReadonlyArray<{ readonly threadId: string; readonly reason: RefetchReason }>;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class ReplicaCorruptError extends Error {
  constructor(cause: unknown) {
    super("The history mirror replica is corrupt.", { cause });
  }
}

const isCorruption = (error: unknown) => {
  const code = (error as { errcode?: number } | null)?.errcode;
  // SQLITE_CORRUPT and SQLITE_NOTADB, including their extended codes.
  return code !== undefined && ((code & 0xff) === 11 || (code & 0xff) === 26);
};

/** File-name-safe form of an environment id; distinct ids never collide. */
const sanitizeSourceId = (sourceEnvironmentId: string) =>
  sourceEnvironmentId.replace(/[^A-Za-z0-9_-]/g, (char) => `.${char.charCodeAt(0).toString(16)}.`);

export const replicaPath = (stateDir: string, sourceEnvironmentId: string) =>
  NodePath.join(stateDir, REPLICA_DIRECTORY, `${sanitizeSourceId(sourceEnvironmentId)}.sqlite`);

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
export const truncateUtf8 = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  // Back the cut off continuation bytes (0b10xxxxxx) so it lands on a character boundary. Decoding
  // a split character and dropping a trailing U+FFFD also dropped a real U+FFFD at the boundary.
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
};

/**
 * Keeps an item's text, runs and attachments within the mirror limits. The source applies the
 * same bounds before sending; the mirror re-applies them so a newer source cannot exceed them.
 */
export function boundThreadItems(items: ReadonlyArray<HistoryMirrorItem>): {
  readonly items: ReadonlyArray<HistoryMirrorItem>;
  readonly truncatedOlder: boolean;
} {
  const positioned = items.map((item) => {
    const bounded = truncateUtf8(item.text, HISTORY_MIRROR_LIMITS.itemTextBytes);
    return {
      ...item,
      text: bounded.text,
      textTruncated: item.textTruncated || bounded.truncated,
      attachments: item.attachments.slice(0, HISTORY_MIRROR_LIMITS.attachmentsPerItem),
    };
  });
  let budget = HISTORY_MIRROR_LIMITS.threadTextBytes;
  const firstPrompt = positioned.find((item) => item.role === "user");
  if (firstPrompt !== undefined) budget -= Buffer.byteLength(firstPrompt.text, "utf8");
  const kept: Array<(typeof positioned)[number]> = [];
  let truncatedOlder = false;
  for (let index = positioned.length - 1; index >= 0; index--) {
    const item = positioned[index]!;
    if (item === firstPrompt) continue;
    const bytes = Buffer.byteLength(item.text, "utf8");
    if (bytes > budget) {
      truncatedOlder = true;
      break;
    }
    budget -= bytes;
    kept.push(item);
  }
  if (firstPrompt !== undefined) kept.push(firstPrompt);
  if (kept.length < positioned.length) truncatedOlder = true;
  return { items: kept.toSorted((left, right) => left.position - right.position), truncatedOlder };
}

export interface ReplicaMeta {
  readonly sourceEnvironmentId: string | null;
  readonly sourceEpoch: string | null;
  readonly grantRevision: number;
  readonly excludedProjectIds: ReadonlyArray<string>;
  readonly offlineRetentionDays: number;
  readonly syncedAt: string | null;
}

export interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly provider_instance_id: string;
  readonly model: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly archived_at: string | null;
  readonly settled_at: string | null;
  readonly snoozed_until: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly run_count: number;
  readonly item_count: number;
  readonly truncated_older: number;
  readonly body_evicted: number;
  readonly synced_at: string;
}

export interface RunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly provider_instance_id: string;
  readonly model: string;
  readonly requested_at: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

export interface ItemRow {
  readonly thread_id: string;
  readonly position: number;
  readonly item_id: string;
  readonly message_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly created_by: string | null;
  readonly creation_source: string | null;
  readonly text: string | null;
  readonly text_truncated: number;
  readonly attachments_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const ITEM_COLUMNS = [
  "item_id",
  "message_id",
  "run_id",
  "role",
  "created_by",
  "creation_source",
  "text",
  "text_truncated",
  "attachments_json",
  "created_at",
  "updated_at",
] as const satisfies ReadonlyArray<keyof ItemRow>;
const RUN_COLUMNS = [
  "ordinal",
  "status",
  "provider_instance_id",
  "model",
  "requested_at",
  "started_at",
  "completed_at",
] as const satisfies ReadonlyArray<keyof RunRow>;

const isExcluded = (excluded: ReadonlySet<string>, projectId: string) =>
  excluded.has("*") || excluded.has(projectId);

const nullableText = (text: string | null) => (text === null ? null : storedText(text));

const itemRow = (threadId: string, item: HistoryMirrorItem): ItemRow => ({
  thread_id: threadId,
  // Items carry their position in the source's message list, so a trimmed thread keeps gaps.
  position: item.position,
  item_id: storedText(item.itemId),
  message_id: storedText(item.messageId),
  run_id: nullableText(item.runId),
  role: item.role,
  created_by: nullableText(item.createdBy),
  creation_source: nullableText(item.creationSource),
  text: storedText(item.text),
  text_truncated: item.textTruncated ? 1 : 0,
  attachments_json: storedText(JSON.stringify(item.attachments)),
  created_at: item.createdAt,
  updated_at: item.updatedAt,
});

/** Null when a body is gone: a digest over it would mean nothing. */
const rowsDigest = (rows: ReadonlyArray<ItemRow>) =>
  rows.some((row) => row.text === null)
    ? null
    : windowDigest(
        rows.map((row) => ({
          position: row.position,
          itemId: row.item_id,
          messageId: row.message_id,
          runId: row.run_id,
          role: row.role,
          createdBy: row.created_by,
          creationSource: row.creation_source,
          text: row.text!,
          textTruncated: row.text_truncated === 1,
          attachments: JSON.parse(row.attachments_json) as HistoryMirrorItem["attachments"],
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      );

const textBytes = (rows: ReadonlyArray<ItemRow>) =>
  rows.reduce((sum, row) => sum + Buffer.byteLength(row.text ?? "", "utf8"), 0);

const sameRow = <Row>(left: Row, right: Row, columns: ReadonlyArray<keyof Row>) =>
  columns.every((column) => left[column] === right[column]);

export interface EvictionResult {
  readonly bodiesEvicted: number;
  readonly withinBudget: boolean;
  /** Threads the source has that are missing here; absent until an inventory makes it known. */
  readonly evictedThreadCount?: number | undefined;
}

interface KnownEvictions {
  readonly leftOut?: ReadonlyArray<string> | undefined;
  readonly counted?: number;
}

/** Excluded projects as a SQL-safe JSON array; `*` excludes everything. */
const exclusionJson = (excluded: ReadonlyArray<string>) => JSON.stringify([...excluded]);
const NOT_EXCLUDED = `NOT EXISTS (SELECT 1 FROM json_each(:excluded) e
  WHERE e.value = t.project_id OR e.value = '*')`;

/**
 * One source's replica: `<stateDir>/jones-history-mirror/<source>.sqlite`. Synchronous on purpose;
 * callers serialize access. A corrupt file is replaced, never repaired in place.
 */
export class Replica {
  readonly path: string;
  #db: NodeSqlite.DatabaseSync;
  readonly #statements = new Map<string, NodeSqlite.StatementSync>();

  private constructor(path: string, db: NodeSqlite.DatabaseSync) {
    this.path = path;
    this.#db = db;
  }

  /** Opens or creates the replica. `rebuilt` is true when a corrupt file was replaced. */
  static open(stateDir: string, sourceEnvironmentId: string) {
    const directory = NodePath.join(stateDir, REPLICA_DIRECTORY);
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    NodeFS.chmodSync(directory, 0o700);
    const path = replicaPath(stateDir, sourceEnvironmentId);
    try {
      return { replica: new Replica(path, Replica.#connect(path)), rebuilt: false };
    } catch (error) {
      if (!isCorruption(error)) throw error;
      Replica.removeFiles(path);
      return { replica: new Replica(path, Replica.#connect(path)), rebuilt: true };
    }
  }

  static #connect(path: string): NodeSqlite.DatabaseSync {
    // Owner-only before SQLite opens it; SQLite gives its -wal and -shm files the same mode.
    NodeFS.closeSync(NodeFS.openSync(path, "a", 0o600));
    NodeFS.chmodSync(path, 0o600);
    const db = new NodeSqlite.DatabaseSync(path);
    try {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA secure_delete = ON");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA foreign_keys = OFF");
      // SQLite would checkpoint inside whichever commit crosses its limit. The sliced writers do it
      // as a step of their own; closing the file copies back whatever is left.
      db.exec("PRAGMA wal_autocheckpoint = 0");
      const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      if (version > REPLICA_SCHEMA_VERSION) {
        // A newer build wrote this file; start over rather than misread it.
        db.close();
        Replica.removeFiles(path);
        return Replica.#connect(path);
      }
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${REPLICA_SCHEMA_VERSION}`);
      NodeFS.chmodSync(path, 0o600);
      return db;
    } catch (error) {
      try {
        db.close();
      } catch {}
      throw error;
    }
  }

  /** The main file goes last: while it is there, a deletion that failed partway is retried. */
  static removeFiles(path: string) {
    for (const suffix of ["-wal", "-shm", "-journal", ""])
      NodeFS.rmSync(path + suffix, { force: true });
  }

  static exists(stateDir: string, sourceEnvironmentId: string) {
    return NodeFS.existsSync(replicaPath(stateDir, sourceEnvironmentId));
  }

  close() {
    try {
      this.#db.close();
    } catch {}
  }

  /** Closes and deletes the replica file and its sidecars. */
  destroy() {
    this.close();
    Replica.removeFiles(this.path);
  }

  #run<A>(effect: () => A): A {
    try {
      return effect();
    } catch (error) {
      if (isCorruption(error)) throw new ReplicaCorruptError(error);
      throw error;
    }
  }

  #transaction<A>(effect: () => A, meter: SyncMeter): A {
    return this.#run(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const result = effect();
        meter.step("commit", () => this.#db.exec("COMMIT"));
        return result;
      } catch (error) {
        try {
          this.#db.exec("ROLLBACK");
          if (error instanceof SearchMapError)
            this.#db.exec(`DELETE FROM mirror_meta WHERE key = '${SEARCH_MAP_KEY}'`);
        } catch {}
        throw error;
      }
    });
  }

  /** A statement kept for the life of the connection; for the ones run per thread or message. */
  #statement(sql: string) {
    let statement = this.#statements.get(sql);
    if (statement === undefined) this.#statements.set(sql, (statement = this.#db.prepare(sql)));
    return statement;
  }

  /**
   * Handles `units` one at a time, as many per transaction as fit in a slice, and pauses between
   * transactions. A unit is never split, so a reader sees a thread before or after its change.
   */
  *#eachInSlices<Unit>(
    units: Iterable<Unit>,
    { meter = new SyncMeter(), sliceMs = SLICE_MS }: SliceOptions,
    handle: (unit: Unit) => void,
  ): Slices<void> {
    const remaining = units[Symbol.iterator]();
    let next = remaining.next();
    while (next.done !== true) {
      const endsAt = performance.now() + sliceMs;
      this.#transaction(() => {
        do {
          handle((next as IteratorYieldResult<Unit>).value);
          next = remaining.next();
        } while (next.done !== true && performance.now() < endsAt);
      }, meter);
      yield;
      yield* this.#checkpointSlices(meter, CHECKPOINT_BYTES);
    }
  }

  /** Copies the write-ahead log into the file and empties it once it passes `minBytes`. */
  *#checkpointSlices(meter: SyncMeter, minBytes: number): Slices<void> {
    let bytes = 0;
    try {
      bytes = NodeFS.statSync(`${this.path}-wal`).size;
    } catch {}
    if (bytes === 0 || bytes < minBytes) return;
    this.#run(() =>
      meter.step("checkpoint", () => this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)")),
    );
    yield;
  }

  meta(): ReplicaMeta {
    return this.#run(() => {
      const rows = this.#db.prepare("SELECT key, value FROM mirror_meta").all() as Array<{
        key: string;
        value: string;
      }>;
      const map = new Map(rows.map((row) => [row.key, row.value]));
      return {
        sourceEnvironmentId: map.get("source_environment_id") ?? null,
        sourceEpoch: map.get("source_epoch") ?? null,
        grantRevision: Number(map.get("grant_revision") ?? 0),
        excludedProjectIds: JSON.parse(map.get("excluded_project_ids") ?? "[]") as string[],
        offlineRetentionDays: Number(
          map.get("offline_retention_days") ?? HISTORY_MIRROR_LIMITS.defaultRetentionDays,
        ),
        syncedAt: map.get("synced_at") ?? null,
      };
    });
  }

  #searchMap(): SearchMapState | null {
    const row = this.#statement("SELECT value FROM mirror_meta WHERE key = ?").get(
      SEARCH_MAP_KEY,
    ) as { value: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.value) as SearchMapState);
  }

  #setSearchMap(state: SearchMapState) {
    this.#setMeta({ [SEARCH_MAP_KEY]: JSON.stringify(state) });
  }

  /**
   * Makes the search map describe the search table: fills it for a copy that never had one, and
   * replaces it after an older build wrote the file. Every writer runs it first; it resumes where
   * a stopped server left off, and costs one lookup when the map is ready.
   */
  *searchMapSlices(options: SliceOptions = {}): Slices<void> {
    const { meter = new SyncMeter() } = options;
    const syncedAt = this.meta().syncedAt ?? "";
    let state = this.#run(() => this.#searchMap());
    if (state?.syncedAt === syncedAt && state.phase === "ready") return;
    if (state?.syncedAt !== syncedAt) {
      const cleared: SearchMapState = { syncedAt, phase: "clear", after: 0 };
      this.#transaction(
        () =>
          meter.step("searchMap", () => {
            this.#setSearchMap(cleared);
            this.#db.exec("DELETE FROM mirror_evictions");
          }),
        meter,
      );
      state = cleared;
      yield;
    }
    let current: SearchMapState = state!;
    // One unit is one batch; the next is offered only while the map is unfinished.
    const batches = function* (): Generator<void> {
      while (current.phase !== "ready") yield;
    };
    yield* this.#eachInSlices(batches(), options, () =>
      meter.step("searchMap", () => {
        current = this.#searchMapBatch(current);
        this.#setSearchMap(current);
      }),
    );
  }

  #searchMapBatch(state: SearchMapState): SearchMapState {
    if (state.phase === "clear") {
      const { changes } = this.#statement(
        `DELETE FROM mirror_search_rows WHERE (thread_id, position) IN
          (SELECT thread_id, position FROM mirror_search_rows LIMIT ${SEARCH_MAP_BATCH})`,
      ).run();
      return Number(changes) > 0 ? state : { ...state, phase: "fill" };
    }
    // The table FTS5 keeps its rows in: a `rowid > ?` on the search table itself walks every row
    // before it, on every batch.
    const rows = this.#statement(
      `SELECT id, c0 AS thread_id, c1 AS position FROM mirror_messages_fts_content WHERE id > ?
        ORDER BY id LIMIT ${SEARCH_MAP_BATCH}`,
    ).all(state.after) as Array<{ id: number; thread_id: string; position: number }>;
    const insert = this.#statement(
      "INSERT INTO mirror_search_rows (thread_id, position, search_rowid) VALUES (?, ?, ?)",
    );
    for (const row of rows) {
      // Rows come oldest first, so one already mapped was left behind when its text was replaced.
      const older = this.#searchRowId(row.thread_id, row.position);
      if (older !== undefined) this.#deleteSearchRow(row.thread_id, row.position, older);
      insert.run(row.thread_id, row.position, row.id);
    }
    return rows.length < SEARCH_MAP_BATCH
      ? { ...state, phase: "ready" }
      : { ...state, after: rows.at(-1)!.id };
  }

  #setMeta(entries: Record<string, string>) {
    const statement = this.#db.prepare(
      "INSERT INTO mirror_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const [key, value] of Object.entries(entries)) statement.run(key, value);
  }

  #searchRowId(threadId: string, position: number) {
    const row = this.#statement(
      "SELECT search_rowid FROM mirror_search_rows WHERE thread_id = ? AND position = ?",
    ).get(threadId, position) as { search_rowid: number } | undefined;
    return row?.search_rowid;
  }

  /** A thread's search rows by position. The title and every stored text must have one. */
  #searchRows(threadId: string) {
    const rows = this.#statement(
      "SELECT position, search_rowid FROM mirror_search_rows WHERE thread_id = ?",
    ).all(threadId) as Array<{ position: number; search_rowid: number }>;
    const mapped = new Map(rows.map((row) => [row.position, row.search_rowid]));
    const indexed = this.#statement(
      `SELECT -1 AS position FROM mirror_threads WHERE thread_id = ? UNION ALL
        SELECT position FROM mirror_timeline_items WHERE thread_id = ? AND text IS NOT NULL`,
    ).all(threadId, threadId) as Array<{ position: number }>;
    if (indexed.some((row) => !mapped.has(row.position))) throw new SearchMapError();
    return mapped;
  }

  /** The thread and position must match too, so a wrong map can never delete another message. */
  #deleteSearchRow(threadId: string, position: number, rowid: number) {
    const { changes } = this.#statement(
      "DELETE FROM mirror_messages_fts WHERE rowid = ? AND thread_id = ? AND position = ?",
    ).run(rowid, threadId, position);
    if (Number(changes) !== 1) throw new SearchMapError();
    this.#statement("DELETE FROM mirror_search_rows WHERE thread_id = ? AND position = ?").run(
      threadId,
      position,
    );
  }

  #insertSearchRow(threadId: string, position: number, kind: string, text: string) {
    const { lastInsertRowid } = this.#statement(
      "INSERT INTO mirror_messages_fts (thread_id, position, kind, text) VALUES (?, ?, ?, ?)",
    ).run(threadId, position, kind, text);
    this.#statement(
      "INSERT INTO mirror_search_rows (thread_id, position, search_rowid) VALUES (?, ?, ?)",
    ).run(threadId, position, lastInsertRowid);
  }

  #threadItems(threadId: string) {
    return this.#statement(
      "SELECT * FROM mirror_timeline_items WHERE thread_id = ? ORDER BY position",
    ).all(threadId) as unknown as ItemRow[];
  }

  #threadRow(threadId: string) {
    return this.#statement("SELECT * FROM mirror_threads WHERE thread_id = ?").get(
      threadId,
    ) as unknown as ThreadRow | undefined;
  }

  #deleteThread(threadId: string, meter: SyncMeter) {
    meter.step("searchDeletes", () => {
      for (const [position, rowid] of this.#searchRows(threadId))
        this.#deleteSearchRow(threadId, position, rowid);
    });
    meter.step("itemWrites", () => {
      this.#statement("DELETE FROM mirror_threads WHERE thread_id = ?").run(threadId);
      this.#statement("DELETE FROM mirror_runs WHERE thread_id = ?").run(threadId);
      this.#statement("DELETE FROM mirror_evictions WHERE thread_id = ?").run(threadId);
      const { changes } = this.#statement(
        "DELETE FROM mirror_timeline_items WHERE thread_id = ?",
      ).run(threadId);
      meter.messagesDeleted += Number(changes);
    });
  }

  /** Stores a whole thread, writing only what differs from the copy. */
  #applyThread(thread: HistoryMirrorThread, syncedAt: string, meter: SyncMeter) {
    meter.full++;
    meter.messagesReceived += thread.items.length;
    const { rows, truncatedOlder } = meter.step("compare", () => {
      const bounded = boundThreadItems(thread.items);
      return {
        rows: bounded.items.map((item) => itemRow(thread.threadId, item)),
        truncatedOlder: thread.truncatedOlder || bounded.truncatedOlder,
      };
    });
    this.#writeThread({ ...thread, truncatedOlder }, rows, syncedAt, meter);
  }

  /**
   * Applies a delta only if the copy then holds exactly the source's window. The digest is checked
   * over the rows as they would be stored, before anything is written, so a mismatch leaves the
   * thread as it was.
   */
  #applyDelta(
    delta: HistoryMirrorThreadDelta,
    syncedAt: string,
    meter: SyncMeter,
  ): RefetchReason | null {
    meter.delta++;
    meter.messagesReceived += delta.items.length;
    const stored = this.#threadRow(delta.threadId);
    if (stored?.body_evicted === 1) {
      // Only archived and settled threads may go without their bodies.
      if (delta.archivedAt === null && delta.settledAt === null) return "body_evicted";
      // Only what the digest said when the bodies went can vouch for them now.
      const kept = this.#statement(
        "SELECT window_digest FROM mirror_evictions WHERE thread_id = ?",
      ).get(delta.threadId) as { window_digest: string | null } | undefined;
      if (kept?.window_digest !== delta.window.digest) return "body_evicted";
      this.#writeThread(delta, null, syncedAt, meter);
      return null;
    }
    const rows = meter.step("compare", (): ReadonlyArray<ItemRow> | RefetchReason => {
      const merged = new Map<number, ItemRow>();
      const ranges = delta.window.positions;
      let range = 0;
      for (const row of this.#threadItems(delta.threadId)) {
        while (range < ranges.length && ranges[range]![1] < row.position) range++;
        if (range < ranges.length && ranges[range]![0] <= row.position)
          merged.set(row.position, row);
      }
      for (const item of delta.items) merged.set(item.position, itemRow(delta.threadId, item));
      const result = [...merged.values()].toSorted((left, right) => left.position - right.position);
      if (rowsDigest(result) !== delta.window.digest)
        return stored === undefined ? "missing_thread" : "digest_mismatch";
      // The bounds `boundThreadItems` applies to a whole thread, for a source that allows more.
      const overLimits =
        textBytes(result) > HISTORY_MIRROR_LIMITS.threadTextBytes ||
        delta.items.some(
          (item) =>
            item.attachments.length > HISTORY_MIRROR_LIMITS.attachmentsPerItem ||
            Buffer.byteLength(item.text, "utf8") > HISTORY_MIRROR_LIMITS.itemTextBytes,
        );
      return overLimits ? "over_limits" : result;
    });
    if (typeof rows === "string") return rows;
    this.#writeThread(delta, rows, syncedAt, meter);
    return null;
  }

  /** Writes what differs. Null `rows` keeps the stored items, for a thread without its bodies. */
  #writeThread(
    thread: Omit<HistoryMirrorThread, "items">,
    rows: ReadonlyArray<ItemRow> | null,
    syncedAt: string,
    meter: SyncMeter,
  ) {
    const threadId: string = thread.threadId;
    const title = storedText(thread.title);
    const { storedTitle, runs, goneRuns } = meter.step("compare", () => {
      const storedRuns = new Map(
        (
          this.#statement("SELECT * FROM mirror_runs WHERE thread_id = ?").all(
            threadId,
          ) as unknown as RunRow[]
        ).map((row) => [row.run_id, row]),
      );
      const desired = thread.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, HISTORY_MIRROR_LIMITS.runsPerThread)
        .map((run): RunRow => ({
          run_id: run.runId,
          thread_id: threadId,
          ordinal: run.ordinal,
          status: run.status,
          provider_instance_id: run.providerInstanceId,
          model: run.model,
          requested_at: run.requestedAt,
          started_at: run.startedAt,
          completed_at: run.completedAt,
        }));
      const kept = new Set(desired.map((run) => run.run_id));
      return {
        storedTitle: this.#threadRow(threadId)?.title,
        runs: desired.filter((run) => {
          const before = storedRuns.get(run.run_id);
          return before === undefined || !sameRow(before, run, RUN_COLUMNS);
        }),
        goneRuns: [...storedRuns.keys()].filter((runId) => !kept.has(runId)),
      };
    });
    meter.step("itemWrites", () => {
      this.#statement(
        `INSERT INTO mirror_threads (thread_id, project_id, title, created_by, creation_source,
          provider_instance_id, model, runtime_mode, interaction_mode, parent_thread_id,
          relationship_to_parent, archived_at, settled_at, snoozed_until, created_at, updated_at,
          run_count, item_count, truncated_older, body_evicted, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET project_id = excluded.project_id,
          title = excluded.title, created_by = excluded.created_by,
          creation_source = excluded.creation_source,
          provider_instance_id = excluded.provider_instance_id, model = excluded.model,
          runtime_mode = excluded.runtime_mode, interaction_mode = excluded.interaction_mode,
          parent_thread_id = excluded.parent_thread_id,
          relationship_to_parent = excluded.relationship_to_parent,
          archived_at = excluded.archived_at, settled_at = excluded.settled_at,
          snoozed_until = excluded.snoozed_until, created_at = excluded.created_at,
          updated_at = excluded.updated_at, run_count = excluded.run_count,
          item_count = excluded.item_count, truncated_older = excluded.truncated_older,
          body_evicted = excluded.body_evicted, synced_at = excluded.synced_at`,
      ).run(
        threadId,
        thread.projectId,
        title,
        thread.createdBy,
        thread.creationSource,
        thread.providerInstanceId,
        thread.model,
        thread.runtimeMode,
        thread.interactionMode,
        thread.parentThreadId,
        thread.relationshipToParent,
        thread.archivedAt,
        thread.settledAt,
        thread.snoozedUntil,
        thread.createdAt,
        thread.updatedAt,
        thread.runCount,
        thread.itemCount,
        thread.truncatedOlder ? 1 : 0,
        rows === null ? 1 : 0,
        syncedAt,
      );
      for (const runId of goneRuns)
        this.#statement("DELETE FROM mirror_runs WHERE run_id = ? AND thread_id = ?").run(
          runId,
          threadId,
        );
      const run = this.#statement(
        `INSERT OR REPLACE INTO mirror_runs (run_id, thread_id, ordinal, status,
          provider_instance_id, model, requested_at, started_at, completed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of runs)
        run.run(entry.run_id, threadId, ...RUN_COLUMNS.map((column) => entry[column]));
    });
    const titleDiffers = storedTitle !== title;
    if (titleDiffers)
      this.#replaceSearchRow(
        threadId,
        -1,
        storedTitle !== undefined,
        { kind: "title", text: title },
        meter,
      );
    const itemsChanged = rows !== null && this.#writeItems(threadId, rows, meter);
    if (!titleDiffers && !itemsChanged && runs.length === 0 && goneRuns.length === 0)
      meter.unchanged++;
  }

  /** `indexed` says the copy held a text there, so its search row must be found and removed. */
  #replaceSearchRow(
    threadId: string,
    position: number,
    indexed: boolean,
    next: { readonly kind: string; readonly text: string } | null,
    meter: SyncMeter,
  ) {
    meter.step("searchDeletes", () => {
      const rowid = this.#searchRowId(threadId, position);
      if (rowid !== undefined) this.#deleteSearchRow(threadId, position, rowid);
      else if (indexed) throw new SearchMapError();
    });
    if (next !== null)
      meter.step("searchInserts", () =>
        this.#insertSearchRow(threadId, position, next.kind, next.text),
      );
  }

  /** Whether anything differed. An unchanged message costs no item write and no search write. */
  #writeItems(threadId: string, rows: ReadonlyArray<ItemRow>, meter: SyncMeter) {
    const { gone, writes } = meter.step("compare", () => {
      const stored = new Map(this.#threadItems(threadId).map((row) => [row.position, row]));
      const writes = rows.flatMap((row) => {
        const before = stored.get(row.position);
        stored.delete(row.position);
        if (before === undefined) return [{ row, indexed: false, searchDiffers: true }];
        if (sameRow(before, row, ITEM_COLUMNS)) return [];
        const searchDiffers = before.text !== row.text || before.role !== row.role;
        return [{ row, indexed: before.text !== null, searchDiffers }];
      });
      return { gone: [...stored.values()], writes };
    });
    for (const { position, text } of gone) {
      this.#replaceSearchRow(threadId, position, text !== null, null, meter);
      meter.step("itemWrites", () =>
        this.#statement(
          "DELETE FROM mirror_timeline_items WHERE thread_id = ? AND position = ?",
        ).run(threadId, position),
      );
    }
    for (const { row, indexed, searchDiffers } of writes) {
      meter.step("itemWrites", () =>
        this.#statement(
          `INSERT OR REPLACE INTO mirror_timeline_items (thread_id, position, ${ITEM_COLUMNS.join(", ")})
            VALUES (?, ?, ${ITEM_COLUMNS.map(() => "?").join(", ")})`,
        ).run(threadId, row.position, ...ITEM_COLUMNS.map((column) => row[column])),
      );
      if (searchDiffers)
        this.#replaceSearchRow(
          threadId,
          row.position,
          indexed,
          { kind: row.role, text: row.text! },
          meter,
        );
    }
    // Whole again: whatever eviction took from this thread is back.
    this.#statement("DELETE FROM mirror_evictions WHERE thread_id = ?").run(threadId);
    meter.messagesDeleted += gone.length;
    meter.messagesWritten += writes.length;
    return gone.length > 0 || writes.length > 0;
  }

  /** Applies one sync page without pausing. */
  applyPage(page: HistoryMirrorSyncResponse, syncedAt: string): ApplyResult {
    return drain(this.applyPageSlices(page, syncedAt));
  }

  /**
   * Applies one sync page in slices: the policy and exclusions first, so every read from then on
   * obeys them, then deletions, then threads. Stopping between slices is safe: the caller's cursor
   * still points at this page, and applying it again changes nothing already applied.
   */
  *applyPageSlices(
    page: HistoryMirrorSyncResponse,
    syncedAt: string,
    options: SliceOptions = {},
  ): Slices<ApplyResult> {
    const { meter = new SyncMeter() } = options;
    yield* this.searchMapSlices(options);
    const excluded = new Set<string>(page.excludedProjectIds);
    const doomed = this.#transaction(
      () => meter.step("policy", () => this.#applyPolicy(page, excluded, syncedAt)),
      meter,
    );
    yield;
    // Excluded projects are dropped, never stored; a tombstone outranks a page that still has it.
    const tombstoned = new Set<string>(page.deletedThreadIds);
    const deltas = page.threadDeltas ?? [];
    const barred = [...page.threads, ...deltas].flatMap((thread) =>
      isExcluded(excluded, thread.projectId) ? [thread.threadId as string] : [],
    );
    const wanted = (thread: { readonly threadId: string; readonly projectId: string }) =>
      !isExcluded(excluded, thread.projectId) && !tombstoned.has(thread.threadId);
    yield* this.#eachInSlices(new Set([...doomed, ...barred, ...tombstoned]), options, (threadId) =>
      this.#deleteThread(threadId, meter),
    );
    yield* this.#eachInSlices(page.threads.filter(wanted), options, (thread) =>
      this.#applyThread(thread, syncedAt, meter),
    );
    const refetch: Array<ApplyResult["refetch"][number]> = [];
    yield* this.#eachInSlices(deltas.filter(wanted), options, (delta) => {
      const reason = this.#applyDelta(delta, syncedAt, meter);
      if (reason !== null) refetch.push({ threadId: delta.threadId, reason });
    });
    return { refetch };
  }

  /** Returns the stored threads of excluded projects, which `meta` already hides from reads. */
  #applyPolicy(
    page: HistoryMirrorSyncResponse,
    excluded: ReadonlySet<string>,
    syncedAt: string,
  ): ReadonlyArray<string> {
    const projects = this.#statement(
      `INSERT INTO mirror_projects (project_id, title) VALUES (?, ?)
        ON CONFLICT(project_id) DO UPDATE SET title = excluded.title`,
    );
    for (const project of page.projects)
      if (!isExcluded(excluded, project.projectId)) projects.run(project.projectId, project.title);
    const doomed = this.#applyExclusions(page.excludedProjectIds);
    this.#replacePolicies(page.readerPolicies);
    this.#setMeta({
      source_environment_id: page.sourceEnvironmentId,
      source_epoch: page.sourceEpoch,
      grant_revision: String(page.grantRevision),
      excluded_project_ids: JSON.stringify(page.excludedProjectIds),
      offline_retention_days: String(page.offlineRetentionDays),
      synced_at: syncedAt,
    });
    this.#setSearchMap({ syncedAt, phase: "ready", after: 0 });
    return doomed;
  }

  #applyExclusions(excludedProjectIds: ReadonlyArray<string>): ReadonlyArray<string> {
    if (excludedProjectIds.length === 0) return [];
    const doomed = this.#db
      .prepare(
        // Not `NOT_EXCLUDED`, which reads the whole list again for every thread.
        "SELECT thread_id FROM mirror_threads WHERE project_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) WHERE value = '*')",
      )
      .all(exclusionJson(excludedProjectIds), exclusionJson(excludedProjectIds)) as Array<{
      thread_id: string;
    }>;
    this.#db
      .prepare(
        "DELETE FROM mirror_projects WHERE project_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) WHERE value = '*')",
      )
      .run(exclusionJson(excludedProjectIds), exclusionJson(excludedProjectIds));
    return doomed.map((row) => row.thread_id);
  }

  #replacePolicies(policies: ReadonlyArray<HistoryMirrorReaderPolicy>) {
    this.#db.exec("DELETE FROM mirror_reader_policies");
    const insert = this.#db.prepare(
      "INSERT INTO mirror_reader_policies (reader_session_id, grant_revision, excluded_project_ids, expires_at) VALUES (?, ?, ?, ?)",
    );
    for (const policy of policies)
      insert.run(
        policy.readerSessionId,
        policy.grantRevision,
        JSON.stringify(policy.excludedProjectIds),
        policy.expiresAt,
      );
  }

  /** Drops threads the source no longer lists. */
  deleteThreads(threadIds: ReadonlyArray<string>) {
    drain(this.deleteThreadsSlices(threadIds));
  }

  *deleteThreadsSlices(threadIds: ReadonlyArray<string>, options: SliceOptions = {}): Slices<void> {
    if (threadIds.length === 0) return;
    const { meter = new SyncMeter() } = options;
    yield* this.searchMapSlices(options);
    yield* this.#eachInSlices(threadIds, options, (threadId) =>
      this.#deleteThread(threadId, meter),
    );
  }

  inventory(): Map<string, string> {
    return this.#run(
      () =>
        new Map(
          (
            this.#db.prepare("SELECT thread_id, updated_at FROM mirror_threads").all() as Array<{
              thread_id: string;
              updated_at: string;
            }>
          ).map((row) => [row.thread_id, row.updated_at]),
        ),
    );
  }

  readerPolicy(readerSessionId: string) {
    return this.#run(() => {
      const row = this.#db
        .prepare("SELECT * FROM mirror_reader_policies WHERE reader_session_id = ?")
        .get(readerSessionId) as
        | {
            reader_session_id: string;
            grant_revision: number;
            excluded_project_ids: string;
            expires_at: string;
          }
        | undefined;
      return row === undefined
        ? null
        : {
            grantRevision: row.grant_revision,
            excludedProjectIds: JSON.parse(row.excluded_project_ids) as string[],
            expiresAt: row.expires_at,
          };
    });
  }

  countThreads(): number {
    return this.#run(
      () => (this.#db.prepare("SELECT COUNT(*) AS n FROM mirror_threads").get() as { n: number }).n,
    );
  }

  /** Bytes held by live pages; freed pages wait for an incremental vacuum. */
  liveBytes(): number {
    return this.#run(() => {
      const pages = (this.#db.prepare("PRAGMA page_count").get() as { page_count: number })
        .page_count;
      const free = (this.#db.prepare("PRAGMA freelist_count").get() as { freelist_count: number })
        .freelist_count;
      const size = (this.#db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
      return (pages - free) * size;
    });
  }

  fileBytes(): number {
    let total = 0;
    for (const suffix of ["", "-wal"])
      try {
        total += NodeFS.statSync(this.path + suffix).size;
      } catch {}
    return total;
  }

  /**
   * Past 90% of `maxBytes`, evicts down to 80%: bodies of the oldest archived, then settled,
   * threads, then whole archived threads. `leftOut` is what an inventory just found missing and
   * did not bring back: with it, only those and this call's evictions are missing. `counted` is how
   * many the subscription reports; if a copy that never recorded which has any, only that can say.
   */
  evict(maxBytes: number, known?: KnownEvictions): EvictionResult {
    return drain(this.evictSlices(maxBytes, known));
  }

  *evictSlices(
    maxBytes: number,
    { leftOut, counted = 0 }: KnownEvictions = {},
    options: SliceOptions = {},
  ): Slices<EvictionResult> {
    const { meter = new SyncMeter() } = options;
    const { evicted, ...result } = yield* this.#evictSlices(maxBytes, options);
    return meter.step("evict", () => {
      const before = leftOut ?? this.#evictedThreadIds() ?? (counted === 0 ? [] : null);
      if (before === null) return result;
      const known = new Set([...before, ...evicted]);
      if (known.size > 0) for (const threadId of this.inventory().keys()) known.delete(threadId);
      this.#run(() => this.#setMeta({ evicted_thread_ids: JSON.stringify([...known]) }));
      return { ...result, evictedThreadCount: known.size };
    });
  }

  /** Null in a replica whose evictions were never recorded. */
  #evictedThreadIds() {
    return this.#run(() => {
      const row = this.#db
        .prepare("SELECT value FROM mirror_meta WHERE key = 'evicted_thread_ids'")
        .get() as { value: string } | undefined;
      return row === undefined ? null : (JSON.parse(row.value) as string[]);
    });
  }

  /**
   * What to do about threads eviction took, whole or only their text, that have not changed since.
   * The newest are given the room `maxBytes` has. `leftOut` are missing threads that do not fit:
   * fetching them again would only evict them again. `restore` are stored ones whose text fits.
   */
  planEvicted(source: ReadonlyMap<string, string>, maxBytes: number) {
    return this.#run(() => {
      // A copy an older version evicted from never recorded sizes: assume the most a thread keeps.
      const rows = this.#db
        .prepare(
          `SELECT thread_id, updated_at, bytes, 0 AS stored FROM mirror_evictions e
            WHERE NOT EXISTS (SELECT 1 FROM mirror_threads t WHERE t.thread_id = e.thread_id)
          UNION ALL
          SELECT t.thread_id, t.updated_at, COALESCE(e.bytes, ?), 1 FROM mirror_threads t
            LEFT JOIN mirror_evictions e ON e.thread_id = t.thread_id WHERE t.body_evicted = 1
          ORDER BY updated_at DESC, thread_id`,
        )
        .all(HISTORY_MIRROR_LIMITS.threadTextBytes * STORED_PER_TEXT_BYTE) as Array<{
        thread_id: string;
        updated_at: string;
        bytes: number;
        stored: number;
      }>;
      // Up to where eviction starts, not down to where it stops.
      let room = maxBytes * EVICT_ABOVE - this.liveBytes();
      const leftOut = new Set<string>();
      const restore = new Set<string>();
      for (const row of rows) {
        if (source.get(row.thread_id) !== row.updated_at) continue;
        if (row.bytes <= room) {
          room -= row.bytes;
          if (row.stored === 1) restore.add(row.thread_id);
        } else if (row.stored === 0) leftOut.add(row.thread_id);
      }
      return { leftOut, restore };
    });
  }

  #recordEviction(threadId: string, updatedAt: string, bytes: number, digest: string | null) {
    this.#statement(
      `INSERT OR REPLACE INTO mirror_evictions (thread_id, updated_at, bytes, window_digest)
        VALUES (?, ?, ?, ?)`,
    ).run(threadId, updatedAt, bytes, digest);
  }

  #evictBodies(threadId: string) {
    const rows = this.#threadItems(threadId);
    const searchRows = this.#searchRows(threadId);
    const first = rows.find((row) => row.role === "user")?.position ?? null;
    this.#recordEviction(
      threadId,
      this.#threadRow(threadId)!.updated_at,
      textBytes(rows) * STORED_PER_TEXT_BYTE,
      rowsDigest(rows),
    );
    this.#statement(
      "UPDATE mirror_timeline_items SET text = NULL WHERE thread_id = ? AND position IS NOT ?",
    ).run(threadId, first);
    for (const [position, rowid] of searchRows)
      if (position >= 0 && position !== first) this.#deleteSearchRow(threadId, position, rowid);
    this.#statement("UPDATE mirror_threads SET body_evicted = 1 WHERE thread_id = ?").run(threadId);
  }

  #evictThread(threadId: string, meter: SyncMeter) {
    const kept = this.#statement("SELECT bytes FROM mirror_evictions WHERE thread_id = ?").get(
      threadId,
    ) as { bytes: number } | undefined;
    const updatedAt = this.#threadRow(threadId)!.updated_at;
    const bytes = kept?.bytes ?? textBytes(this.#threadItems(threadId)) * STORED_PER_TEXT_BYTE;
    this.#deleteThread(threadId, meter);
    this.#recordEviction(threadId, updatedAt, bytes, null);
  }

  *#evictSlices(
    maxBytes: number,
    options: SliceOptions,
  ): Slices<{ bodiesEvicted: number; evicted: string[]; withinBudget: boolean }> {
    const { meter = new SyncMeter(), sliceMs = SLICE_MS } = options;
    const high = maxBytes * EVICT_ABOVE;
    const low = maxBytes * 0.8;
    const evicted: string[] = [];
    if (this.liveBytes() <= high) return { bodiesEvicted: 0, evicted, withinBudget: true };
    yield* this.searchMapSlices(options);
    const bodiesEvicted = yield* this.#evictWhileOver(
      low,
      `SELECT thread_id FROM mirror_threads WHERE body_evicted = 0
        AND (archived_at IS NOT NULL OR settled_at IS NOT NULL)
      ORDER BY CASE WHEN archived_at IS NOT NULL THEN 0 ELSE 1 END, updated_at, thread_id`,
      { meter, sliceMs },
      (threadId) => this.#evictBodies(threadId),
    );
    yield* this.#evictWhileOver(
      low,
      "SELECT thread_id FROM mirror_threads WHERE archived_at IS NOT NULL ORDER BY updated_at, thread_id",
      { meter, sliceMs },
      (threadId) => {
        this.#evictThread(threadId, meter);
        evicted.push(threadId);
      },
    );
    yield* this.#vacuumSlices(meter, sliceMs);
    return { bodiesEvicted, evicted, withinBudget: this.liveBytes() <= high };
  }

  /** Evicts the threads `sql` lists until the copy is down to `low`; returns how many it took. */
  *#evictWhileOver(
    low: number,
    sql: string,
    { meter, sliceMs }: Required<SliceOptions>,
    evict: (threadId: string) => void,
  ): Slices<number> {
    const rows = meter.step("evict", () =>
      this.#run(() => this.#db.prepare(sql).all() as Array<{ thread_id: string }>),
    );
    yield;
    let count = 0;
    let endsAt = performance.now() + sliceMs;
    for (const { thread_id: threadId } of rows) {
      if (this.liveBytes() <= low) break;
      // One transaction per thread: only a commit shows how much an eviction freed.
      meter.step("evict", () => this.#transaction(() => evict(threadId), meter));
      count++;
      if (performance.now() < endsAt) continue;
      yield;
      yield* this.#checkpointSlices(meter, CHECKPOINT_BYTES);
      endsAt = performance.now() + sliceMs;
    }
    return count;
  }

  /** Returns every freed page to the disk, a few at a time. */
  *#vacuumSlices(meter: SyncMeter, sliceMs: number): Slices<void> {
    const freePages = () =>
      (this.#db.prepare("PRAGMA freelist_count").get() as { freelist_count: number })
        .freelist_count;
    let free = this.#run(freePages);
    while (free > 0) {
      const endsAt = performance.now() + sliceMs;
      const before = free;
      this.#run(() =>
        meter.step("vacuum", () => {
          do {
            this.#db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
            free = freePages();
          } while (free > 0 && performance.now() < endsAt);
        }),
      );
      yield;
      yield* this.#checkpointSlices(meter, CHECKPOINT_BYTES);
      if (free >= before) break;
    }
    yield* this.#checkpointSlices(meter, 0);
  }

  listThreads(input: {
    readonly excluded: ReadonlyArray<string>;
    readonly projectId?: string | undefined;
    readonly titleContains?: string | undefined;
    readonly settled?: boolean | undefined;
    readonly snoozed?: boolean | undefined;
    readonly includeSubagents?: boolean | undefined;
    readonly now: string;
    readonly cursor: number;
    readonly limit: number;
  }) {
    return this.#run(() => {
      const where = [
        NOT_EXCLUDED,
        "(:project IS NULL OR t.project_id = :project)",
        "(:title IS NULL OR instr(lower(t.title), lower(:title)) > 0)",
        "(:settled IS NULL OR (t.settled_at IS NOT NULL) = :settled)",
        "(:snoozed IS NULL OR (t.snoozed_until IS NOT NULL AND t.snoozed_until > :now) = :snoozed)",
        "(:subagents = 1 OR t.relationship_to_parent IS NOT 'subagent')",
      ].join(" AND ");
      const parameters = {
        excluded: exclusionJson(input.excluded),
        project: input.projectId ?? null,
        title: input.titleContains ?? null,
        settled: input.settled === undefined ? null : input.settled ? 1 : 0,
        snoozed: input.snoozed === undefined ? null : input.snoozed ? 1 : 0,
        subagents: input.includeSubagents === true ? 1 : 0,
        now: input.now,
      };
      const total = (
        this.#db
          .prepare(`SELECT COUNT(*) AS n FROM mirror_threads t WHERE ${where}`)
          .get(parameters) as { n: number }
      ).n;
      const rows = this.#db
        .prepare(
          `SELECT t.* FROM mirror_threads t WHERE ${where}
          ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT :limit OFFSET :offset`,
        )
        .all({ ...parameters, limit: input.limit, offset: input.cursor }) as unknown as ThreadRow[];
      return { rows, total };
    });
  }

  latestRuns(threadId: string, limit: number) {
    return this.#run(
      () =>
        this.#db
          .prepare("SELECT * FROM mirror_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?")
          .all(threadId, limit) as unknown as RunRow[],
    );
  }

  thread(threadId: string, excluded: ReadonlyArray<string>) {
    return this.#run(
      () =>
        (this.#db
          .prepare(
            `SELECT t.* FROM mirror_threads t WHERE t.thread_id = :thread AND ${NOT_EXCLUDED}`,
          )
          .get({ thread: threadId, excluded: exclusionJson(excluded) }) as unknown as
          | ThreadRow
          | undefined) ?? null,
    );
  }

  items(
    threadId: string,
    page:
      | { readonly kind: "newest"; readonly before: number; readonly limit: number }
      | { readonly kind: "after"; readonly after: number; readonly limit: number }
      | { readonly kind: "item"; readonly itemId: string },
  ) {
    return this.#run(() => {
      if (page.kind === "item")
        return this.#db
          .prepare(
            "SELECT * FROM mirror_timeline_items WHERE thread_id = ? AND (item_id = ? OR message_id = ?) ORDER BY position LIMIT 1",
          )
          .all(threadId, page.itemId, page.itemId) as unknown as ItemRow[];
      if (page.kind === "after")
        return this.#db
          .prepare(
            "SELECT * FROM mirror_timeline_items WHERE thread_id = ? AND position > ? ORDER BY position LIMIT ?",
          )
          .all(threadId, page.after, page.limit + 1) as unknown as ItemRow[];
      return (
        this.#db
          .prepare(
            "SELECT * FROM mirror_timeline_items WHERE thread_id = ? AND position < ? ORDER BY position DESC LIMIT ?",
          )
          .all(threadId, page.before, page.limit + 1) as unknown as ItemRow[]
      ).toReversed();
    });
  }

  /** Each matching thread's best hit, best first: title matches, then message matches. */
  search(input: {
    readonly query: string;
    readonly excluded: ReadonlyArray<string>;
    readonly projectId?: string | undefined;
    readonly limit: number;
  }) {
    // Quote each term so user input is never FTS syntax.
    const terms = input.query
      .split(/\s+/)
      .filter((term) => term.length > 0)
      .map((term) => `"${term.replaceAll('"', '""')}"*`);
    if (terms.length === 0) return [];
    const match = terms.join(" ");
    return this.#run(() => {
      // Read hits until enough threads are found: a limit on hits would let one thread that
      // matches many times hide every other. Every match is sorted, so a hit carries only its
      // keys here; the snippet, which tokenizes the whole message, waits for the winners. Equal
      // hits go to the earliest message, whatever order the search rows were written in.
      const hits = this.#db
        .prepare(
          `SELECT f.rowid AS search_rowid, f.thread_id
          FROM mirror_messages_fts f
          JOIN mirror_threads t ON t.thread_id = f.thread_id
          WHERE mirror_messages_fts MATCH :match AND ${NOT_EXCLUDED}
            AND (:project IS NULL OR t.project_id = :project)
            AND t.relationship_to_parent IS NOT 'subagent'
          ORDER BY CASE f.kind WHEN 'title' THEN 0 ELSE 1 END, bm25(mirror_messages_fts),
            t.updated_at DESC, t.thread_id, f.position`,
        )
        .iterate({
          match,
          excluded: exclusionJson(input.excluded),
          project: input.projectId ?? null,
        }) as Iterable<{ search_rowid: number; thread_id: string }>;
      const best = new Map<string, number>();
      for (const hit of hits) {
        if (!best.has(hit.thread_id)) best.set(hit.thread_id, hit.search_rowid);
        if (best.size >= input.limit) break;
      }
      // Numbers bind as REAL, and FTS5 ignores a rowid that is not an INTEGER.
      const winner = this.#db.prepare(
        `SELECT f.thread_id, f.kind, f.position, t.project_id, t.title,
          snippet(mirror_messages_fts, 3, '', '', '…', 24) AS snippet,
          i.created_at AS message_created_at
        FROM mirror_messages_fts f
        JOIN mirror_threads t ON t.thread_id = f.thread_id
        LEFT JOIN mirror_timeline_items i ON i.thread_id = f.thread_id AND i.position = f.position
        WHERE mirror_messages_fts MATCH ? AND f.rowid = CAST(? AS INTEGER)`,
      );
      return [...best.values()].map(
        (rowid) =>
          winner.get(match, rowid) as {
            thread_id: string;
            kind: string;
            position: number;
            project_id: string;
            title: string;
            snippet: string;
            message_created_at: string | null;
          },
      );
    });
  }
}
