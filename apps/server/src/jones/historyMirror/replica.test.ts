// oxlint-disable effecttsgo/node-builtin-import -- Synthetic replica files in a temporary state directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  HISTORY_MIRROR_LIMITS,
  type HistoryMirrorItem,
  type HistoryMirrorSyncResponse,
  type HistoryMirrorThread,
  THREAD_HISTORY_MIRROR_VERSION,
} from "@t3tools/contracts/jones/historyMirror";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { stallActivity } from "../../observability/EventLoopMonitor.ts";
import { QUALIFIED_STARTUP_STATE_FILES } from "../cloud/qualifiedBackup.ts";
import { enterMainThread, takeMainThreadActivity } from "../liveness/mainThreadActivity.ts";
import { syncLines } from "./cli.ts";
import { boundThreadItems, Replica, REPLICA_DIRECTORY, replicaPath } from "./replica.ts";
import { SyncMeter } from "./syncMeter.ts";
import { encodeKey, signTicket, verifyTicket } from "./tickets.ts";
import { positionRanges, windowDigest } from "./windowDigest.ts";

const source = EnvironmentId.make("synthetic-laptop");
const date = "2026-01-01T00:00:00.000Z";
const directories: string[] = [];
const stateDir = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-mirror-replica-"));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

const item = (position: number, text: string, role: "user" | "assistant" = "assistant") =>
  ({
    position,
    itemId: TurnItemId.make(`item-${position}`),
    messageId: MessageId.make(`message-${position}`),
    runId: RunId.make("run-1"),
    role,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: "web",
    text,
    textTruncated: false,
    attachments: [],
    createdAt: date,
    updatedAt: date,
  }) satisfies HistoryMirrorItem;

const thread = (
  id: string,
  overrides: Partial<HistoryMirrorThread> = {},
  items: ReadonlyArray<HistoryMirrorItem> = [item(0, `prompt for ${id}`, "user"), item(1, "reply")],
): HistoryMirrorThread => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project-a"),
  title: `Thread ${id}`,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: "codex",
  model: "synthetic-model",
  runtimeMode: "full-access",
  interactionMode: "default",
  parentThreadId: null,
  relationshipToParent: null,
  archivedAt: null,
  settledAt: null,
  snoozedUntil: null,
  createdAt: date,
  updatedAt: date,
  runCount: 1,
  itemCount: items.length,
  runs: [
    {
      runId: RunId.make("run-1"),
      ordinal: 1,
      status: "completed",
      providerInstanceId: "codex",
      model: "synthetic-model",
      requestedAt: date,
      startedAt: date,
      completedAt: date,
    },
  ],
  items,
  truncatedOlder: false,
  ...overrides,
});

const page = (
  threads: ReadonlyArray<HistoryMirrorThread>,
  overrides: Partial<HistoryMirrorSyncResponse> = {},
): HistoryMirrorSyncResponse => ({
  version: THREAD_HISTORY_MIRROR_VERSION,
  sourceEnvironmentId: source,
  sourceEpoch: "epoch-1",
  grantRevision: 1,
  excludedProjectIds: [],
  offlineRetentionDays: 7,
  generatedAt: date,
  projects: [{ projectId: ProjectId.make("project-a"), title: "Project A" }],
  threads,
  deletedThreadIds: [],
  nextCursor: null,
  hasMore: false,
  readerPolicies: [],
  mirrorKey: encodeKey(new Uint8Array(32).fill(7)),
  ...overrides,
});

describe("history mirror replica", () => {
  it("lives in its own 0700 directory that a qualified backup never copies", () => {
    const dir = stateDir();
    const { replica, rebuilt } = Replica.open(dir, source);
    expect(rebuilt).toBe(false);
    expect(replica.path).toBe(replicaPath(dir, source));
    expect(NodeFS.statSync(NodePath.join(dir, REPLICA_DIRECTORY)).mode & 0o777).toBe(0o700);
    expect(NodeFS.statSync(replica.path).mode & 0o777).toBe(0o600);
    replica.close();
    for (const file of QUALIFIED_STARTUP_STATE_FILES) {
      expect(file.includes(REPLICA_DIRECTORY)).toBe(false);
      expect(file.endsWith(".sqlite")).toBe(false);
    }
  });

  it("keeps the first prompt and the newest items within the per-thread and per-item bounds", () => {
    const huge = "x".repeat(HISTORY_MIRROR_LIMITS.itemTextBytes + 100);
    const middle = Array.from({ length: 8 }, (_, index) => item(index + 1, "m".repeat(40 * 1024)));
    const bounded = boundThreadItems([item(0, "first prompt", "user"), ...middle, item(9, huge)]);
    const positions = bounded.items.map((entry) => entry.position);
    expect(positions[0]).toBe(0);
    expect(positions.at(-1)).toBe(9);
    expect(bounded.truncatedOlder).toBe(true);
    const newest = bounded.items.at(-1)!;
    expect(newest.textTruncated).toBe(true);
    expect(Buffer.byteLength(newest.text, "utf8")).toBeLessThanOrEqual(
      HISTORY_MIRROR_LIMITS.itemTextBytes,
    );
    const total = bounded.items.reduce(
      (sum, entry) => sum + Buffer.byteLength(entry.text, "utf8"),
      0,
    );
    expect(total).toBeLessThanOrEqual(HISTORY_MIRROR_LIMITS.threadTextBytes);
  });

  it("applies tombstones and exclusions, and searches only what remains", () => {
    const dir = stateDir();
    const { replica } = Replica.open(dir, source);
    replica.applyPage(
      page([
        thread("t1", {}, [item(0, "alpha needle", "user"), item(1, "beta")]),
        thread("t2", { projectId: ProjectId.make("project-b") }, [item(0, "needle too", "user")]),
        thread("t3"),
      ]),
      date,
    );
    expect(replica.countThreads()).toBe(3);
    expect(replica.search({ query: "needle", excluded: [], limit: 10 })).toHaveLength(2);
    replica.applyPage(page([], { deletedThreadIds: [ThreadId.make("t3")] }), date);
    expect(replica.countThreads()).toBe(2);
    replica.applyPage(
      page([], { grantRevision: 2, excludedProjectIds: [ProjectId.make("project-b")] }),
      date,
    );
    expect([...replica.inventory().keys()]).toEqual(["t1"]);
    expect(replica.search({ query: "needle", excluded: [], limit: 10 })).toHaveLength(1);
    expect(replica.meta()).toMatchObject({ grantRevision: 2, excludedProjectIds: ["project-b"] });
    replica.close();
  });

  it("finds every matching thread when one thread matches many times", () => {
    const dir = stateDir();
    const { replica } = Replica.open(dir, source);
    replica.applyPage(
      page([
        thread(
          "busy",
          {},
          Array.from({ length: 60 }, (_, index) => item(index, "needle needle needle")),
        ),
        ...["quiet-1", "quiet-2"].map((id) =>
          thread(id, {}, [item(0, "a longer question that mentions the needle only once", "user")]),
        ),
      ]),
      date,
    );
    const found = replica.search({ query: "needle", excluded: [], limit: 10 });
    expect(found.map((row) => row.thread_id).toSorted()).toEqual(["busy", "quiet-1", "quiet-2"]);
    expect(replica.search({ query: "needle", excluded: [], limit: 2 })).toHaveLength(2);
    replica.close();
  });

  it("reads a snippet for the winning hits only, however many messages match", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(
      page([
        thread(
          "busy",
          {},
          Array.from({ length: 40 }, (_, index) =>
            item(index, `needle ${"filler ".repeat(2000)}`, "user"),
          ),
        ),
        thread("quiet", {}, [item(0, "one needle here", "user")]),
      ]),
      date,
    );
    const steps: string[] = [];
    const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
    NodeSqlite.DatabaseSync.prototype.prepare = function (sql: string) {
      steps.push(sql);
      return prepare.call(this, sql);
    };
    try {
      const found = replica.search({ query: "needle", excluded: [], limit: 5 });
      expect(found.map((row) => row.thread_id)).toEqual(["quiet", "busy"]);
      expect(found[0]?.snippet).toBe("one needle here");
    } finally {
      NodeSqlite.DatabaseSync.prototype.prepare = prepare;
    }
    // A snippet under a sort is computed for every match, so only the by-row read may ask for one.
    const snippets = steps.filter((sql) => sql.includes("snippet("));
    expect(snippets).toHaveLength(1);
    expect(snippets[0]).toContain("f.rowid = CAST(? AS INTEGER)");
    expect(snippets[0]).not.toContain("ORDER BY");
    replica.close();
  });

  it("counts evictions in a copy an older version made, unless some were counted already", () => {
    const older = () => {
      const { replica } = Replica.open(stateDir(), source);
      replica.applyPage(page([thread("a", { archivedAt: date }), thread("b")]), date);
      return replica;
    };
    const fresh = older();
    expect(fresh.evict(1, { counted: 0 }).evictedThreadCount).toBe(1);
    fresh.close();
    const counted = older();
    expect(counted.evict(1, { counted: 2 }).evictedThreadCount).toBeUndefined();
    expect(counted.evict(1, { counted: 2, leftOut: [] }).evictedThreadCount).toBe(0);
    counted.close();
  });

  it("evicts settled bodies first, then archived threads, until under 80% of the budget", () => {
    const dir = stateDir();
    const { replica } = Replica.open(dir, source);
    const big = (id: string, overrides: Partial<HistoryMirrorThread>) =>
      thread(id, overrides, [
        item(0, `prompt ${id}`, "user"),
        ...Array.from({ length: 3 }, (_, index) =>
          item(index + 1, `${id} `.repeat(16 * 1024).slice(0, 60 * 1024)),
        ),
      ]);
    replica.applyPage(
      page([
        big("archived", { archivedAt: date }),
        big("settled", { settledAt: date }),
        big("active", {}),
      ]),
      date,
    );
    const before = replica.liveBytes();
    const result = replica.evict(Math.floor(before / 2));
    expect(result.bodiesEvicted).toBeGreaterThan(0);
    expect(replica.liveBytes()).toBeLessThan(before);
    const active = replica.items("active", { kind: "newest", before: 1e9, limit: 10 });
    expect(active.every((row) => row.text !== null)).toBe(true);
    const survivors = [...replica.inventory().keys()];
    expect(survivors).toContain("active");
    if (replica.thread("settled", []) !== null) {
      const settled = replica.items("settled", { kind: "newest", before: 1e9, limit: 10 });
      expect(settled.find((row) => row.position === 0)?.text).toBe("prompt settled");
      expect(settled.filter((row) => row.position > 0).every((row) => row.text === null)).toBe(
        true,
      );
    }
    replica.close();
  });

  it("replaces a corrupt file on open instead of repairing it", () => {
    const dir = stateDir();
    const first = Replica.open(dir, source);
    first.replica.applyPage(page([thread("t1")]), date);
    first.replica.close();
    NodeFS.writeFileSync(replicaPath(dir, source), Buffer.alloc(8192, 0x5a));
    for (const suffix of ["-wal", "-shm"])
      NodeFS.rmSync(replicaPath(dir, source) + suffix, { force: true });
    const reopened = Replica.open(dir, source);
    expect(reopened.rebuilt).toBe(true);
    expect(reopened.replica.countThreads()).toBe(0);
    reopened.replica.destroy();
    expect(Replica.exists(dir, source)).toBe(false);
  });
});

describe("history mirror replica slices", () => {
  /** Everything a reader can see, and that the search map names exactly the search rows. */
  const contents = (replica: Replica) =>
    withFile(replica.path, (db) => {
      const all = (sql: string) => db.prepare(sql).all();
      const search = all(
        "SELECT rowid AS id, thread_id, position, kind, text FROM mirror_messages_fts ORDER BY thread_id, position",
      );
      expect(
        all(
          "SELECT search_rowid AS id, thread_id, position FROM mirror_search_rows ORDER BY thread_id, position",
        ),
      ).toEqual(search.map(({ id, thread_id, position }) => ({ id, thread_id, position })));
      return {
        threads: all("SELECT * FROM mirror_threads ORDER BY thread_id"),
        runs: all("SELECT * FROM mirror_runs ORDER BY run_id"),
        items: all("SELECT * FROM mirror_timeline_items ORDER BY thread_id, position"),
        search: search.map(({ id: _, ...row }) => row),
      };
    });
  const withFile = <A>(path: string, use: (db: NodeSqlite.DatabaseSync) => A) => {
    const db = new NodeSqlite.DatabaseSync(path);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const ids = (threads: ReadonlyArray<HistoryMirrorThread>) =>
    threads.map((entry) => entry.threadId as string);
  const matches = (replica: Replica, query: string) =>
    ids(
      replica
        .search({ query, excluded: replica.meta().excludedProjectIds, limit: 50 })
        .map((row) => ({ threadId: row.thread_id }) as unknown as HistoryMirrorThread),
    ).toSorted();
  /** Runs of threads need their own run ids: a run belongs to one thread. */
  const own = (id: string, items: ReadonlyArray<HistoryMirrorItem>, overrides = {}) =>
    thread(id, { runs: [], runCount: 0, ...overrides }, items);
  const chat = (id: string, words: string, overrides = {}) =>
    own(id, [item(0, `${words} prompt`, "user"), item(1, `${words} reply`)], overrides);

  it("writes nothing for a whole thread it already holds, and one message for one that differs", () => {
    const { replica } = Replica.open(stateDir(), source);
    const threads = ["t1", "t2", "t3"].map((id) => chat(id, "needle"));
    replica.applyPage(page(threads), date);
    const before = contents(replica);
    const meter = new SyncMeter();
    const apply = (next: ReadonlyArray<HistoryMirrorThread>) => {
      for (const _ of replica.applyPageSlices(page(next), date, { meter }));
    };
    apply(threads);
    expect(meter).toMatchObject({ full: 3, unchanged: 3, messagesWritten: 0, messagesDeleted: 0 });
    expect(contents(replica)).toEqual(before);
    apply([own("t1", [item(0, "needle prompt", "user"), item(1, "needle rewritten")])]);
    expect(meter).toMatchObject({ unchanged: 3, messagesWritten: 1, messagesDeleted: 0 });
    replica.close();
  });

  it("maps the search rows of a copy an older build made, then deletes only the right ones", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(page(["t1", "t2", "t3"].map((id) => chat(id, "needle"))), date);
    const before = contents(replica);
    // As the build before the map left it.
    withFile(replica.path, (db) =>
      db.exec(`DROP TABLE mirror_search_rows; DROP TABLE mirror_evictions;
        DELETE FROM mirror_meta WHERE key = 'search_map'`),
    );
    const directory = NodePath.dirname(NodePath.dirname(replica.path));
    replica.close();
    const upgraded = Replica.open(directory, source).replica;
    upgraded.deleteThreads(["missing"]);
    expect(contents(upgraded)).toEqual(before);
    upgraded.deleteThreads(["t2"]);
    expect(matches(upgraded, "needle")).toEqual(["t1", "t3"]);
    contents(upgraded);
    upgraded.close();
  });

  it("notices that an older build wrote the copy in between and maps it again", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(page(["t1", "t2"].map((id) => chat(id, "needle"))), date);
    // The older build rewrites t1 and t2 whole. Each now has the row numbers the other had, so the
    // map left behind points at the wrong thread's messages.
    withFile(replica.path, (db) => {
      db.exec("UPDATE mirror_meta SET value = '2026-01-02T00:00:00.000Z' WHERE key = 'synced_at'");
      const rows = db
        .prepare("SELECT thread_id, position, kind, text FROM mirror_messages_fts ORDER BY rowid")
        .all() as Array<Record<string, string | number>>;
      db.exec("DELETE FROM mirror_messages_fts");
      const insert = db.prepare(
        "INSERT INTO mirror_messages_fts (thread_id, position, kind, text) VALUES (?, ?, ?, ?)",
      );
      for (const row of [...rows.slice(3), ...rows.slice(0, 3)])
        insert.run(row.thread_id!, row.position!, row.kind!, row.text!);
    });
    replica.applyPage(page([own("t1", [item(0, "changed prompt", "user")])]), date);
    contents(replica);
    expect(matches(replica, "needle")).toEqual(["t2"]);
    expect(matches(replica, "changed")).toEqual(["t1"]);
    replica.close();
  });

  it("refuses a wrong map instead of deleting another thread's message, then repairs it", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(page(["t1", "t2"].map((id) => chat(id, "needle"))), date);
    const before = contents(replica);
    withFile(replica.path, (db) =>
      db.exec(`UPDATE mirror_search_rows SET search_rowid =
        (SELECT f.rowid FROM mirror_messages_fts f WHERE f.thread_id = 't2' AND f.position = 1)
        WHERE thread_id = 't1' AND position = 1`),
    );
    expect(() => replica.deleteThreads(["t1"])).toThrow("search map is stale");
    expect(replica.countThreads()).toBe(2);
    expect(matches(replica, "needle")).toEqual(["t1", "t2"]);
    // The next sync starts by mapping again.
    replica.deleteThreads(["missing"]);
    expect(contents(replica)).toEqual(before);
    replica.deleteThreads(["t1"]);
    expect(matches(replica, "needle")).toEqual(["t2"]);
    replica.close();
  });

  it.each([
    {
      change: "rewriting a message",
      position: 1,
      apply: (replica: Replica) =>
        void replica.applyPage(
          page([own("t1", [item(0, "needle prompt", "user"), item(1, "alpha")])]),
          date,
        ),
    },
    {
      change: "removing a message",
      position: 1,
      apply: (replica: Replica) =>
        void replica.applyPage(page([own("t1", [item(0, "needle prompt", "user")])]), date),
    },
    {
      change: "renaming the thread",
      position: -1,
      apply: (replica: Replica) =>
        void replica.applyPage(page([chat("t1", "needle", { title: "alpha" })]), date),
    },
    {
      change: "deleting the thread",
      position: 1,
      apply: (replica: Replica) => replica.deleteThreads(["t1"]),
    },
    {
      change: "evicting its text",
      position: 1,
      apply: (replica: Replica) => void replica.evict(1),
    },
  ])("never orphans a search row the map lost: $change", ({ position, apply }) => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(
      page([chat("t1", "needle", { archivedAt: date }), chat("t2", "needle")]),
      date,
    );
    const before = contents(replica);
    withFile(replica.path, (db) =>
      db
        .prepare("DELETE FROM mirror_search_rows WHERE thread_id = 't1' AND position = ?")
        .run(position),
    );
    expect(() => apply(replica)).toThrow("search map is stale");
    // The next writer maps again, nothing was lost, and the change then goes through.
    replica.deleteThreads(["missing"]);
    expect(contents(replica)).toEqual(before);
    apply(replica);
    contents(replica);
    replica.close();
  });

  it("keeps only the newest search row of a message when it maps again", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(page([chat("t1", "needle"), chat("t2", "needle")]), date);
    const before = contents(replica);
    // A message whose old search row was left behind when its text was replaced.
    withFile(replica.path, (db) => {
      db.exec(`DELETE FROM mirror_messages_fts WHERE thread_id = 't1' AND position = 1;
        INSERT INTO mirror_messages_fts (thread_id, position, kind, text)
          VALUES ('t1', 1, 'assistant', 'outdated words'), ('t1', 1, 'assistant', 'needle reply');
        DELETE FROM mirror_meta WHERE key = 'search_map'`);
    });
    expect(matches(replica, "outdated")).toEqual(["t1"]);
    replica.deleteThreads(["missing"]);
    expect(matches(replica, "outdated")).toEqual([]);
    expect(contents(replica)).toEqual(before);
    replica.close();
  });

  it("ends the same when it stops after any slice and the page is applied again", () => {
    const first = page([
      ...["keep", "change", "remove"].map((id) => chat(id, "needle")),
      chat("excluded", "needle", { projectId: ProjectId.make("project-b") }),
    ]);
    const second = page(
      [chat("new", "alpha"), own("change", [item(0, "needle prompt", "user"), item(1, "alpha")])],
      {
        excludedProjectIds: [ProjectId.make("project-b")],
        deletedThreadIds: [ThreadId.make("remove")],
      },
    );
    const start = (dir: string) => {
      const { replica } = Replica.open(dir, source);
      replica.applyPage(first, date);
      return replica;
    };
    const uninterrupted = start(stateDir());
    uninterrupted.applyPage(second, date);
    const expected = contents(uninterrupted);
    uninterrupted.close();
    let stopAfter = 0;
    for (let finished = false; !finished; stopAfter++) {
      const dir = stateDir();
      const stopped = start(dir);
      const slices = stopped.applyPageSlices(second, date, { sliceMs: 0 });
      for (let slice = 0; slice < stopAfter && !finished; slice++)
        finished = slices.next().done === true;
      stopped.close();
      const reopened = Replica.open(dir, source).replica;
      reopened.applyPage(second, date);
      expect(contents(reopened), `stopped after ${stopAfter}`).toEqual(expected);
      reopened.close();
    }
    // The policy, two deletions and two threads are separate slices.
    expect(stopAfter).toBeGreaterThan(5);
  });

  it("applies the policy and exclusions before anything else, and one thread per spent slice", () => {
    const { replica } = Replica.open(stateDir(), source);
    replica.applyPage(
      page([
        chat("t1", "needle"),
        chat("t2", "needle", { projectId: ProjectId.make("project-b") }),
        chat("t3", "needle"),
      ]),
      date,
    );
    const slices = replica.applyPageSlices(
      page(
        ["n1", "n2", "n3"].map((id) => chat(id, "needle")),
        {
          grantRevision: 2,
          excludedProjectIds: [ProjectId.make("project-b")],
          deletedThreadIds: [ThreadId.make("t3")],
          readerPolicies: [
            {
              readerSessionId: "reader" as never,
              grantRevision: 2,
              excludedProjectIds: [ProjectId.make("project-a")],
              expiresAt: date,
            },
          ],
        },
      ),
      date,
      { sliceMs: 0 },
    );
    expect(slices.next().done).toBe(false);
    // The rows are still there, but no read that honours the copy's own policy shows them.
    expect(replica.countThreads()).toBe(3);
    expect(replica.meta()).toMatchObject({ grantRevision: 2, excludedProjectIds: ["project-b"] });
    expect(replica.readerPolicy("reader")?.excludedProjectIds).toEqual(["project-a"]);
    expect(matches(replica, "needle")).toEqual(["t1", "t3"]);
    const seen: Array<number> = [];
    while (slices.next().done !== true) seen.push(replica.countThreads());
    // Two deletions, then the three new threads, each visible as soon as its slice is done.
    expect(seen).toEqual([2, 1, 2, 3, 4]);
    replica.close();
  });

  it("asks for the whole thread when a delta would exceed what this mirror may keep", () => {
    const { replica } = Replica.open(stateDir(), source);
    const long = Array.from({ length: 5 }, (_, index) => item(index, `${index}`.repeat(60 * 1024)));
    replica.applyPage(page([own("t1", long.slice(0, 1))]), date);
    const { items: _, ...metadata } = own("t1", long);
    const delta = {
      ...metadata,
      items: long.slice(1),
      window: { positions: positionRanges(long), digest: windowDigest(long) },
    };
    const result = replica.applyPage(page([], { threadDeltas: [delta] }), date);
    expect(result.refetch).toEqual([{ threadId: "t1", reason: "over_limits" }]);
    expect(replica.items("t1", { kind: "newest", before: 1e9, limit: 9 })).toHaveLength(1);
    replica.close();
  });

  it("leaves out what eviction took while there is no room, until it changes or fits", () => {
    const { replica } = Replica.open(stateDir(), source);
    const big = (id: string, day: number) =>
      own(id, [item(0, id, "user"), item(1, `${id} `.repeat(12_000).slice(0, 60 * 1024))], {
        archivedAt: date,
        updatedAt: `2026-01-0${day}T00:00:00.000Z`,
      });
    const threads = [big("old", 1), big("middle", 2), big("new", 3)];
    replica.applyPage(page(threads), date);
    const full = replica.liveBytes();
    replica.evict(1);
    expect(replica.countThreads()).toBe(0);
    const remote = new Map(threads.map((entry) => [entry.threadId as string, entry.updatedAt]));
    expect(replica.planEvicted(remote, 1).leftOut).toEqual(new Set(["old", "middle", "new"]));
    expect(replica.planEvicted(remote, full * 10).leftOut).toEqual(new Set());
    // Room for one: the newest comes back.
    const room = (replica.liveBytes() + 200 * 1024) / 0.9;
    expect(replica.planEvicted(remote, room).leftOut).toEqual(new Set(["old", "middle"]));
    // A thread that changed since is wanted again, whatever the room.
    remote.set("old", "2026-01-09T00:00:00.000Z");
    expect(replica.planEvicted(remote, 1).leftOut).toEqual(new Set(["middle", "new"]));
    replica.close();
  });

  it("shares the room there is between missing threads and stored ones without their text", () => {
    const { replica } = Replica.open(stateDir(), source);
    const big = (id: string, day: number, overrides: Partial<HistoryMirrorThread>) =>
      own(id, [item(0, id, "user"), item(1, `${id} `.repeat(12_000).slice(0, 60 * 1024))], {
        ...overrides,
        updatedAt: `2026-01-0${day}T00:00:00.000Z`,
      });
    const threads = [
      big("settled-old", 1, { settledAt: date }),
      big("archived", 2, { archivedAt: date }),
      big("settled-new", 3, { settledAt: date }),
    ];
    replica.applyPage(page(threads), date);
    replica.evict(1);
    expect([...replica.inventory().keys()].toSorted()).toEqual(["settled-new", "settled-old"]);
    const remote = new Map(threads.map((entry) => [entry.threadId as string, entry.updatedAt]));
    const plan = (rooms: number) =>
      replica.planEvicted(remote, (replica.liveBytes() + rooms * 200 * 1024) / 0.9);
    expect(plan(0)).toEqual({ leftOut: new Set(["archived"]), restore: new Set() });
    expect(plan(1)).toEqual({ leftOut: new Set(["archived"]), restore: new Set(["settled-new"]) });
    expect(plan(2)).toEqual({ leftOut: new Set(), restore: new Set(["settled-new"]) });
    expect(plan(3)).toEqual({
      leftOut: new Set(),
      restore: new Set(["settled-new", "settled-old"]),
    });
    replica.close();
  });

  it("brings an evicted thread back to a copy between 80% and 90% full, and keeps it", () => {
    const { replica } = Replica.open(stateDir(), source);
    const text = "synthetic words ".repeat(3_000);
    const active = Array.from({ length: 20 }, (_, index) =>
      own(`active-${index}`, [item(0, `${index} ${text}`, "user")]),
    );
    const archived = own("archived", [item(0, "short", "user")], { archivedAt: date });
    replica.applyPage(page([...active, archived]), date);
    replica.evict(1);
    expect(replica.thread("archived", [])).toBeNull();
    const maxBytes = Math.floor(replica.liveBytes() / 0.85);
    const remote = new Map([["archived", archived.updatedAt]]);
    expect(replica.planEvicted(remote, maxBytes).leftOut).toEqual(new Set());
    replica.applyPage(page([archived]), date);
    expect(replica.evict(maxBytes, { leftOut: [] })).toMatchObject({
      bodiesEvicted: 0,
      evictedThreadCount: 0,
    });
    expect(replica.thread("archived", [])).not.toBeNull();
    replica.close();
  });

  it("removes exactly the threads of excluded projects, whatever their project id is", () => {
    const { replica } = Replica.open(stateDir(), source);
    const projects = ["project-a", "project-b", "project-c", "none"];
    replica.applyPage(
      page(projects.map((id) => chat(id, "needle", { projectId: ProjectId.make(id) }))),
      date,
    );
    // The schema forbids a thread without a project; one must still be judged as before.
    withFile(replica.path, (db) => {
      const { sql } = db
        .prepare("SELECT sql FROM sqlite_schema WHERE name = 'mirror_threads'")
        .get() as { sql: string };
      db.exec(`ALTER TABLE mirror_threads RENAME TO before;
        ${sql.replace("project_id TEXT NOT NULL", "project_id TEXT")};
        INSERT INTO mirror_threads SELECT * FROM before;
        DROP TABLE before;
        UPDATE mirror_threads SET project_id = NULL WHERE thread_id = 'none'`);
    });
    const exclude = (excluded: ReadonlyArray<string | null>) => {
      replica.applyPage(
        page([], { excludedProjectIds: excluded as unknown as ReadonlyArray<ProjectId> }),
        date,
      );
      return [...replica.inventory().keys()].toSorted();
    };
    const others = Array.from({ length: 500 }, (_, index) => `other-${index}`);
    expect(exclude([])).toEqual(["none", "project-a", "project-b", "project-c"]);
    expect(exclude([...others, null])).toEqual(["none", "project-a", "project-b", "project-c"]);
    expect(exclude([...others, "project-b", null])).toEqual(["none", "project-a", "project-c"]);
    expect(exclude(["project-c"])).toEqual(["none", "project-a"]);
    expect(exclude([...others, "*"])).toEqual([]);
    contents(replica);
    replica.close();
  });

  it("gives evicted space back and keeps the write-ahead log short", () => {
    const { replica } = Replica.open(stateDir(), source);
    const wal = () => NodeFS.statSync(`${replica.path}-wal`).size;
    for (let batch = 0; batch < 30; batch++) {
      replica.applyPage(
        page(
          Array.from({ length: 4 }, (_, index) =>
            own(`t${batch}-${index}`, [item(0, `${batch} ${index} `.repeat(8_000), "user")], {
              archivedAt: date,
            }),
          ),
        ),
        date,
      );
      // One slice past the 2 MiB mark at most.
      expect(wal()).toBeLessThan(6 * 1024 * 1024);
    }
    const before = replica.fileBytes();
    expect(replica.evict(Math.floor(replica.liveBytes() / 4)).withinBudget).toBe(true);
    // Only the list of evicted threads is written after the last checkpoint.
    expect(wal()).toBeLessThan(64 * 1024);
    expect(replica.fileBytes()).toBeLessThan(before / 3);
    withFile(replica.path, (db) =>
      expect(db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 }),
    );
    replica.close();
  });
});

describe("history mirror reader tickets", () => {
  const key = new Uint8Array(32).fill(3);
  const claims = {
    v: 1 as const,
    sourceEnvironmentId: source,
    mirrorEnvironmentId: EnvironmentId.make("synthetic-mirror"),
    readerSessionId: "reader" as never,
    grantRevision: 1,
    excludedProjectIds: [],
    issuedAt: date,
    expiresAt: "2026-01-08T00:00:00.000Z",
  };

  it("verifies only an untampered ticket under the same key", () => {
    const ticket = signTicket(key, claims);
    expect(verifyTicket(key, ticket)).toMatchObject({ readerSessionId: "reader" });
    expect(verifyTicket(new Uint8Array(32).fill(4), ticket)).toBeNull();
    const [body, mac] = ticket.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...claims, readerSessionId: "intruder" }),
      "utf8",
    ).toString("base64url");
    expect(verifyTicket(key, `${forged}.${mac}`)).toBeNull();
    expect(verifyTicket(key, `${body}.`)).toBeNull();
    expect(verifyTicket(key, "garbage")).toBeNull();
  });
});

describe("history mirror sync meter", () => {
  let clock = 0;
  const busy = (ms: number) => void (clock += ms);
  beforeEach(() => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    takeMainThreadActivity();
  });
  afterEach(() => vi.restoreAllMocks());

  it("charges time to the innermost step and names the longest block after its largest step", () => {
    const meter = new SyncMeter();
    meter.block(() => meter.step("compare", () => busy(3)));
    meter.block(() =>
      meter.step("itemWrites", () => {
        busy(4);
        meter.step("searchInserts", () => busy(40));
      }),
    );
    // An eviction keeps the deletes it makes, so the report shows what eviction cost.
    meter.block(() => meter.step("evict", () => meter.step("searchDeletes", () => busy(5))));
    meter.refetch("digest_mismatch");
    meter.answered(100);
    meter.waited(7);
    const report = meter.report("2026-01-01T00:00:00.000Z", "fresh");
    expect(report).toMatchObject({
      durationMs: 52,
      steps: { compare: 3, itemWrites: 4, searchInserts: 40, evict: 5, searchDeletes: 0, other: 0 },
      longestBlockMs: 44,
      longestBlockStep: "searchInserts",
      responses: 1,
      responseBytes: 100,
      waitMs: 7,
      threads: { refetched: 1 },
      refetchReasons: { digest_mismatch: 1 },
    });
    // The same block is what an event-loop stall would be put down to.
    expect(takeMainThreadActivity()).toEqual({ label: "history-mirror: searchInserts", ms: 44 });
    expect(takeMainThreadActivity()).toBeUndefined();
  });

  it("names a stall only after a section that fills most of it", () => {
    enterMainThread("short")();
    const leave = enterMainThread("long");
    busy(5);
    leave();
    enterMainThread("short again")();
    expect(takeMainThreadActivity()).toEqual({ label: "long", ms: 5 });
    expect(stallActivity(2_000, { label: "long", ms: 1_800.4 })).toEqual({
      activity: "long",
      activityMs: 1800,
    });
    expect(stallActivity(2_000, { label: "long", ms: 900 })).toEqual({});
    expect(stallActivity(2_000, undefined)).toEqual({});
  });

  it("shows a sync's figures in three lines", () => {
    const report = {
      ...new SyncMeter().report("2026-01-01T00:00:00.000Z", "fresh"),
      durationMs: 1840,
      waitMs: 1500,
      steps: { compare: 12.5, commit: 60, decode: 0.4, searchInserts: 20, policy: 3 },
      longestBlockMs: 31.2,
      longestBlockStep: "commit",
      responseBytes: 2048,
      messagesWritten: 14,
      threads: { seen: 12, delta: 11, full: 1, unchanged: 4, refetched: 1 },
    };
    const lines = syncLines("last sync", report);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("last sync: 2026-01-01T00:00:00.000Z · delta · fresh");
    expect(lines[0]).toContain("took 1.8 s, 1.5 s of it waiting");
    expect(lines[1]).toContain("12 threads (4 unchanged, 1 refetched) · 14 messages written");
    expect(lines[2]).toContain("longest pause 31.2 ms (commit)");
    expect(lines[2]).toContain("commit 60 ms, searchInserts 20 ms, compare 12.5 ms");
    expect(syncLines("last sync", undefined)).toEqual([]);
  });
});
