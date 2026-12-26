// oxlint-disable effecttsgo/node-builtin-import -- The replica is a separate, synchronous SQLite file owned by this module.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type {
  HistoryMirrorItem,
  HistoryMirrorReaderPolicy,
  HistoryMirrorSyncResponse,
  HistoryMirrorThread,
} from "@t3tools/contracts/jones/historyMirror";
import { HISTORY_MIRROR_LIMITS } from "@t3tools/contracts/jones/historyMirror";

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
`;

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

export interface EvictionResult {
  readonly bodiesEvicted: number;
  readonly withinBudget: boolean;
  /** Threads the source has that are missing here; absent until an inventory makes it known. */
  readonly evictedThreadCount?: number | undefined;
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

  static removeFiles(path: string) {
    for (const suffix of ["", "-wal", "-shm", "-journal"])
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

  #transaction<A>(effect: () => A): A {
    return this.#run(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const result = effect();
        this.#db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    });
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

  #setMeta(entries: Record<string, string>) {
    const statement = this.#db.prepare(
      "INSERT INTO mirror_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const [key, value] of Object.entries(entries)) statement.run(key, value);
  }

  #deleteThread(threadId: string) {
    this.#db.prepare("DELETE FROM mirror_threads WHERE thread_id = ?").run(threadId);
    this.#db.prepare("DELETE FROM mirror_runs WHERE thread_id = ?").run(threadId);
    this.#db.prepare("DELETE FROM mirror_timeline_items WHERE thread_id = ?").run(threadId);
    this.#db.prepare("DELETE FROM mirror_messages_fts WHERE thread_id = ?").run(threadId);
  }

  #upsertThread(thread: HistoryMirrorThread, syncedAt: string) {
    this.#deleteThread(thread.threadId);
    const bounded = boundThreadItems(thread.items);
    this.#db
      .prepare(
        `INSERT INTO mirror_threads (thread_id, project_id, title, created_by, creation_source,
          provider_instance_id, model, runtime_mode, interaction_mode, parent_thread_id,
          relationship_to_parent, archived_at, settled_at, snoozed_until, created_at, updated_at,
          run_count, item_count, truncated_older, body_evicted, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        thread.threadId,
        thread.projectId,
        thread.title,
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
        thread.truncatedOlder || bounded.truncatedOlder ? 1 : 0,
        syncedAt,
      );
    const run = this.#db.prepare(
      `INSERT OR REPLACE INTO mirror_runs (run_id, thread_id, ordinal, status, provider_instance_id,
        model, requested_at, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of thread.runs
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, HISTORY_MIRROR_LIMITS.runsPerThread))
      run.run(
        entry.runId,
        thread.threadId,
        entry.ordinal,
        entry.status,
        entry.providerInstanceId,
        entry.model,
        entry.requestedAt,
        entry.startedAt,
        entry.completedAt,
      );
    const item = this.#db.prepare(
      `INSERT INTO mirror_timeline_items (thread_id, position, item_id, message_id, run_id, role,
        created_by, creation_source, text, text_truncated, attachments_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fts = this.#db.prepare(
      "INSERT INTO mirror_messages_fts (thread_id, position, kind, text) VALUES (?, ?, ?, ?)",
    );
    fts.run(thread.threadId, -1, "title", thread.title);
    // Items carry their position in the source's message list, so a trimmed thread keeps gaps.
    for (const entry of bounded.items) {
      const stored = entry.position;
      item.run(
        thread.threadId,
        stored,
        entry.itemId,
        entry.messageId,
        entry.runId,
        entry.role,
        entry.createdBy,
        entry.creationSource,
        entry.text,
        entry.textTruncated ? 1 : 0,
        JSON.stringify(entry.attachments),
        entry.createdAt,
        entry.updatedAt,
      );
      fts.run(thread.threadId, stored, entry.role, entry.text);
    }
  }

  /** Applies one sync page atomically. Excluded projects are dropped, never stored. */
  applyPage(page: HistoryMirrorSyncResponse, syncedAt: string) {
    this.#transaction(() => {
      const excluded = new Set<string>(page.excludedProjectIds);
      const projects = this.#db.prepare(
        "INSERT INTO mirror_projects (project_id, title) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET title = excluded.title",
      );
      for (const project of page.projects)
        if (!excluded.has(project.projectId)) projects.run(project.projectId, project.title);
      for (const thread of page.threads) {
        if (excluded.has(thread.projectId)) this.#deleteThread(thread.threadId);
        else this.#upsertThread(thread, syncedAt);
      }
      for (const threadId of page.deletedThreadIds) this.#deleteThread(threadId);
      this.#applyExclusions(page.excludedProjectIds);
      this.#replacePolicies(page.readerPolicies);
      this.#setMeta({
        source_environment_id: page.sourceEnvironmentId,
        source_epoch: page.sourceEpoch,
        grant_revision: String(page.grantRevision),
        excluded_project_ids: JSON.stringify(page.excludedProjectIds),
        offline_retention_days: String(page.offlineRetentionDays),
        synced_at: syncedAt,
      });
    });
  }

  #applyExclusions(excludedProjectIds: ReadonlyArray<string>) {
    if (excludedProjectIds.length === 0) return;
    const doomed = this.#db
      .prepare(
        `SELECT thread_id FROM mirror_threads t WHERE NOT (${NOT_EXCLUDED.replaceAll(":excluded", "?")})`,
      )
      .all(exclusionJson(excludedProjectIds)) as Array<{ thread_id: string }>;
    for (const row of doomed) this.#deleteThread(row.thread_id);
    this.#db
      .prepare(
        "DELETE FROM mirror_projects WHERE project_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) WHERE value = '*')",
      )
      .run(exclusionJson(excludedProjectIds), exclusionJson(excludedProjectIds));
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
    if (threadIds.length === 0) return;
    this.#transaction(() => {
      for (const threadId of threadIds) this.#deleteThread(threadId);
    });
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
   * threads, then whole archived threads. `inventoried`: an inventory just brought back every
   * missing thread, so only this call's evictions are missing. `counted`: how many the subscription
   * reports; if a copy that never recorded which has any, only an inventory can say.
   */
  evict(
    maxBytes: number,
    { inventoried = false, counted = 0 }: { inventoried?: boolean; counted?: number } = {},
  ): EvictionResult {
    const { evicted, ...result } = this.#evict(maxBytes);
    const before = inventoried ? [] : (this.#evictedThreadIds() ?? (counted === 0 ? [] : null));
    if (before === null) return result;
    const known = new Set([...before, ...evicted]);
    if (known.size > 0) for (const threadId of this.inventory().keys()) known.delete(threadId);
    this.#run(() => this.#setMeta({ evicted_thread_ids: JSON.stringify([...known]) }));
    return { ...result, evictedThreadCount: known.size };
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

  #evict(maxBytes: number) {
    const high = maxBytes * 0.9;
    const low = maxBytes * 0.8;
    const evicted: string[] = [];
    if (this.liveBytes() <= high) return { bodiesEvicted: 0, evicted, withinBudget: true };
    let bodiesEvicted = 0;
    const candidates = this.#run(
      () =>
        this.#db
          .prepare(
            `SELECT thread_id FROM mirror_threads WHERE body_evicted = 0
              AND (archived_at IS NOT NULL OR settled_at IS NOT NULL)
            ORDER BY CASE WHEN archived_at IS NOT NULL THEN 0 ELSE 1 END, updated_at, thread_id`,
          )
          .all() as Array<{ thread_id: string }>,
    );
    for (const { thread_id: threadId } of candidates) {
      if (this.liveBytes() <= low) break;
      this.#transaction(() => {
        const first = this.#db
          .prepare(
            "SELECT MIN(position) AS position FROM mirror_timeline_items WHERE thread_id = ? AND role = 'user'",
          )
          .get(threadId) as { position: number | null };
        this.#db
          .prepare(
            "UPDATE mirror_timeline_items SET text = NULL WHERE thread_id = ? AND position IS NOT ?",
          )
          .run(threadId, first.position);
        this.#db
          .prepare(
            "DELETE FROM mirror_messages_fts WHERE thread_id = ? AND kind != 'title' AND position IS NOT ?",
          )
          .run(threadId, first.position);
        this.#db
          .prepare("UPDATE mirror_threads SET body_evicted = 1 WHERE thread_id = ?")
          .run(threadId);
      });
      bodiesEvicted++;
    }
    if (this.liveBytes() > low) {
      const archived = this.#run(
        () =>
          this.#db
            .prepare(
              "SELECT thread_id FROM mirror_threads WHERE archived_at IS NOT NULL ORDER BY updated_at, thread_id",
            )
            .all() as Array<{ thread_id: string }>,
      );
      for (const { thread_id: threadId } of archived) {
        if (this.liveBytes() <= low) break;
        this.#transaction(() => this.#deleteThread(threadId));
        evicted.push(threadId);
      }
    }
    this.#run(() => {
      this.#db.exec("PRAGMA incremental_vacuum");
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    });
    return { bodiesEvicted, evicted, withinBudget: this.liveBytes() <= high };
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
      // keys here; the snippet, which tokenizes the whole message, waits for the winners.
      const hits = this.#db
        .prepare(
          `SELECT f.rowid AS search_rowid, f.thread_id
          FROM mirror_messages_fts f
          JOIN mirror_threads t ON t.thread_id = f.thread_id
          WHERE mirror_messages_fts MATCH :match AND ${NOT_EXCLUDED}
            AND (:project IS NULL OR t.project_id = :project)
            AND t.relationship_to_parent IS NOT 'subagent'
          ORDER BY CASE f.kind WHEN 'title' THEN 0 ELSE 1 END, bm25(mirror_messages_fts),
            t.updated_at DESC`,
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
