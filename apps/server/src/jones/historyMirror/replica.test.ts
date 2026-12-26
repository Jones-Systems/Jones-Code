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
import { afterEach, describe, expect, it } from "vite-plus/test";

import { QUALIFIED_STARTUP_STATE_FILES } from "../cloud/qualifiedBackup.ts";
import { boundThreadItems, Replica, REPLICA_DIRECTORY, replicaPath } from "./replica.ts";
import { encodeKey, signTicket, verifyTicket } from "./tickets.ts";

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
    expect(counted.evict(1, { counted: 2, inventoried: true }).evictedThreadCount).toBe(0);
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
