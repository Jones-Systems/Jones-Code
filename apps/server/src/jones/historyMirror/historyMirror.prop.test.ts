// oxlint-disable effecttsgo/node-builtin-import -- Synthetic replica files and SHA-256 reference digests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterAll, describe, expect, it } from "@effect/vitest";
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
  type HistoryMirrorCursor,
  type HistoryMirrorInventoryEntry,
  type HistoryMirrorItem,
  type HistoryMirrorSyncResponse,
  HistoryMirrorThread,
  type HistoryMirrorTicketClaims,
  THREAD_HISTORY_MIRROR_VERSION,
} from "@t3tools/contracts/jones/historyMirror";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arbitrary from "effect/Arbitrary";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { runMigrations } from "../../persistence/Migrations.ts";
import { listFromReplica, type MirrorContext } from "./reads.ts";
import { boundThreadItems, Replica, replicaPath, truncateUtf8 } from "./replica.ts";
import { inventoryDigest, makeSourceExport } from "./sourceExport.ts";
import { SyncMeter } from "./syncMeter.ts";
import {
  encodeKey,
  mirrorKeyName,
  readerTicketName,
  signTicket,
  sourceKeyName,
  verifyTicket,
} from "./tickets.ts";

// Fixed seed and small run counts keep these properties deterministic and fast in PR CI. `size`
// lets generated collections reach their `maxLength` (the default size stops near ten).
const checks = (runs: number, size = 32) =>
  ({ arbitrary: { runs, seed: 20261211, size } }) as const;

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
// Shrinks toward the first table entry.
const pick = <A>(table: ReadonlyArray<A>) =>
  Arbitrary.map(integer(0, table.length - 1), (index) => table[index]!);
const boolean = pick([false, true]);
const stringOf = (
  pool: ReadonlyArray<string>,
  options: { readonly minLength?: number; readonly maxLength: number },
) => Arbitrary.map(Arbitrary.array(pick(pool), options), (parts) => parts.join(""));

const START = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
/** The same instant at whole-second precision, as a writer without milliseconds would store it. */
const isoSeconds = (millis: number) => iso(millis).replace(/\.\d{3}Z$/, "Z");
/** SQLite's BINARY collation: UTF-8 bytes, not JavaScript's UTF-16 code units. */
const byteOrder = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
const sign = (value: number) => (value > 0 ? 1 : value < 0 ? -1 : 0);
const uniqueBy = <A>(values: ReadonlyArray<A>, key: (value: A) => string) => [
  ...new Map(values.map((value) => [key(value), value])).values(),
];

const PROJECTS = ["p1", "p2", "p3"] as const;
const encodeThread = Schema.encodeSync(Schema.fromJsonString(HistoryMirrorThread));
const json = (value: unknown) => JSON.stringify(value);

const directories: Array<string> = [];
const stateDir = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-mirror-prop-"));
  directories.push(directory);
  return directory;
};
afterAll(() => {
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

interface SourceThread {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
  readonly sideChat: boolean;
}

const resetSource = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM orchestration_v2_projection_messages`;
  yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
  yield* sql`DELETE FROM orchestration_v2_projection_runs`;
  yield* sql`DELETE FROM orchestration_v2_projection_threads`;
  yield* sql`DELETE FROM projection_projects`;
  for (const projectId of PROJECTS)
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${`Project ${projectId}`}, ${`/synthetic/${projectId}`}, '[]',
        ${iso(START)}, ${iso(START)})`;
});

const insertThread = (thread: SourceThread) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${thread.id}, ${thread.projectId}, ${thread.title}, 'codex', 'full-access', 'default',
        ${iso(START)}, ${thread.updatedAt}, NULL, ${thread.deletedAt},
        ${json({
          createdBy: "user",
          creationSource: "web",
          modelSelection: { model: "synthetic" },
          ...(thread.sideChat ? { lineage: { sideChat: true } } : {}),
        })})`,
  );

const isExportable = (thread: SourceThread, excluded: ReadonlyArray<string>) =>
  thread.deletedAt === null &&
  !thread.sideChat &&
  !excluded.includes("*") &&
  !excluded.includes(thread.projectId);

type SourceExport = ReturnType<typeof makeSourceExport>;
type ExportPage = Effect.Success<ReturnType<SourceExport["page"]>>;
type InventoryPage = Effect.Success<ReturnType<SourceExport["inventory"]>>;

/** Follows `nextCursor` until `hasMore` is false; fails rather than spinning on a stalled cursor. */
const drainPages = (input: {
  readonly excludedProjectIds: ReadonlyArray<string>;
  readonly since: string | null;
  readonly limit: number;
  readonly maxPages: number;
}) =>
  Effect.gen(function* () {
    const exporter = makeSourceExport(yield* SqlClient.SqlClient);
    const pages: Array<ReadonlyArray<HistoryMirrorThread>> = [];
    let cursor: HistoryMirrorCursor | null = null;
    while (true) {
      const page: ExportPage = yield* exporter.page({
        excludedProjectIds: input.excludedProjectIds,
        cursor,
        since: input.since,
        limit: input.limit,
      });
      pages.push(page.threads);
      if (!page.hasMore) return pages;
      // Progress: a page that says there is more must have advanced the cursor.
      expect(page.threads.length).toBeGreaterThan(0);
      expect(page.nextCursor).not.toEqual(cursor);
      cursor = page.nextCursor;
      if (pages.length > input.maxPages) throw new Error("keyset paging did not terminate");
    }
  });

const threadIdChars = ["a", "b", "Z", "0", "-", "_", "é", "😀", "￿"];
const sourceThreads = Arbitrary.map(
  Arbitrary.array(
    Arbitrary.all({
      id: stringOf(threadIdChars, { minLength: 1, maxLength: 3 }),
      projectId: pick(PROJECTS),
      // Few distinct instants, so many threads tie on `updated_at`.
      at: pick([0, 0, 1, 999, 1_000, 2_000, 2_001]),
      seconds: pick([false, false, true]),
      deleted: pick([false, false, false, true]),
      sideChat: pick([false, false, false, true]),
    }),
    { maxLength: 14 },
  ),
  (rows): ReadonlyArray<SourceThread> =>
    uniqueBy(rows, (row) => row.id).map((row) => ({
      id: row.id,
      projectId: row.projectId,
      title: `Thread ${row.id}`,
      updatedAt: (row.seconds ? isoSeconds : iso)(START + row.at),
      deletedAt: row.deleted ? iso(START + row.at) : null,
      sideChat: row.sideChat,
    })),
);
const exclusions = Arbitrary.map(
  Arbitrary.array(pick(["p1", "p2", "p3", "*"]), { maxLength: 2 }),
  (values) => [...new Set(values)],
);

/** The source: an in-memory, fully migrated statev2 database shared by a describe block. */
const SourceDb = Layer.effectDiscard(runMigrations()).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const sourceEnvironmentId = EnvironmentId.make("synthetic-source");
const mirrorKey = encodeKey(new Uint8Array(32).fill(7));

const mirrorThread = (input: {
  readonly id: string;
  readonly projectId: string;
  readonly updatedAt: string;
  readonly settled?: boolean;
  readonly subagent?: boolean;
}): HistoryMirrorThread => ({
  threadId: ThreadId.make(input.id),
  projectId: ProjectId.make(input.projectId),
  title: `Thread ${input.id}`,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: "codex",
  model: "synthetic",
  runtimeMode: "full-access",
  interactionMode: "default",
  parentThreadId: input.subagent === true ? ThreadId.make("parent") : null,
  relationshipToParent: input.subagent === true ? "subagent" : null,
  archivedAt: null,
  settledAt: input.settled === true ? input.updatedAt : null,
  snoozedUntil: null,
  createdAt: iso(START),
  updatedAt: input.updatedAt,
  runCount: 0,
  itemCount: 0,
  runs: [],
  items: [],
  truncatedOlder: false,
});

const syncResponse = (
  overrides: Partial<HistoryMirrorSyncResponse> = {},
): HistoryMirrorSyncResponse => ({
  version: THREAD_HISTORY_MIRROR_VERSION,
  sourceEnvironmentId,
  sourceEpoch: "epoch-1",
  grantRevision: 1,
  excludedProjectIds: [],
  offlineRetentionDays: 7,
  generatedAt: iso(START),
  projects: PROJECTS.map((projectId) => ({
    projectId: ProjectId.make(projectId),
    title: projectId,
  })),
  threads: [],
  deletedThreadIds: [],
  nextCursor: null,
  hasMore: false,
  readerPolicies: [],
  mirrorKey,
  ...overrides,
});

const mirrorContext = (excluded: ReadonlyArray<string>): MirrorContext => ({
  sourceEnvironmentId,
  mirrorEnvironmentId: EnvironmentId.make("synthetic-mirror"),
  syncedAt: iso(START),
  leaseExpiresAt: null,
  pollIntervalSeconds: 240,
  subscriptionState: "active",
  partial: false,
  excluded,
  extraExclusions: false,
  nowMs: START,
});

/** A fresh replica; the caller destroys it. */
const freshReplica = (directory: string) => Replica.open(directory, sourceEnvironmentId).replica;

const replicas: Array<Replica> = [];
afterAll(() => {
  for (const replica of replicas.splice(0)) replica.destroy();
});
/** One replica per test, emptied before each property run: opening a file per run is slow. */
const emptiedReplica = () => {
  let replica: Replica | undefined;
  return () => {
    if (replica === undefined) replicas.push((replica = freshReplica(stateDir())));
    replica.deleteThreads([...replica.inventory().keys()]);
    return replica;
  };
};

it.layer(SourceDb)("history mirror source export properties", (it) => {
  it.effect.prop(
    "keyset paging yields every exportable thread exactly once in (updated_at, thread_id) order",
    { threads: sourceThreads, excluded: exclusions, limit: integer(1, 6) },
    ({ threads, excluded, limit }) =>
      Effect.gen(function* () {
        yield* resetSource;
        for (const thread of threads) yield* insertThread(thread);
        const pages = yield* drainPages({
          excludedProjectIds: excluded,
          since: null,
          limit,
          maxPages: threads.length + 1,
        });
        const seen = pages.flat().map((thread) => thread.threadId as string);
        const expected = threads
          .filter((thread) => isExportable(thread, excluded))
          .toSorted(
            (left, right) =>
              byteOrder(left.updatedAt, right.updatedAt) || byteOrder(left.id, right.id),
          )
          .map((thread) => thread.id);
        expect(seen).toEqual(expected);
        for (const page of pages.slice(0, -1)) expect(page.length).toBe(limit);
      }),
    checks(120),
  );

  it.effect.prop(
    "a page always admits its first thread, so threads over the page byte budget never stall paging",
    {
      sizes: Arbitrary.array(pick([16, 3 * 1024 * 1024, 5 * 1024 * 1024, 9 * 1024 * 1024]), {
        minLength: 1,
        maxLength: 3,
      }),
    },
    ({ sizes }) =>
      Effect.gen(function* () {
        yield* resetSource;
        for (const [index, size] of sizes.entries())
          yield* insertThread({
            id: `big-${index}`,
            projectId: "p1",
            title: "t".repeat(size),
            updatedAt: iso(START + index),
            deletedAt: null,
            sideChat: false,
          });
        const pages = yield* drainPages({
          excludedProjectIds: [],
          since: null,
          limit: HISTORY_MIRROR_LIMITS.threadsPerPage,
          maxPages: sizes.length + 1,
        });
        expect(pages.flat().map((thread) => thread.threadId)).toEqual(
          sizes.map((_, index) => `big-${index}`),
        );
        for (const page of pages) {
          const bytes = page.map((thread) => Buffer.byteLength(encodeThread(thread), "utf8"));
          // Past the 8 MiB budget only when the first thread alone is.
          if (page.length > 1)
            expect(bytes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
        }
      }),
    checks(4),
  );

  it.effect.prop(
    "a delta from `since` never drops an update at or after `since`, at either timestamp precision",
    {
      threads: sourceThreads,
      since: pick([0, 1, 999, 1_000, 1_500, 2_000, 3_001, 4_000]),
      limit: integer(1, 6),
    },
    ({ threads, since, limit }) =>
      Effect.gen(function* () {
        yield* resetSource;
        for (const thread of threads) yield* insertThread(thread);
        const pages = yield* drainPages({
          excludedProjectIds: [],
          since: iso(START + since),
          limit,
          maxPages: threads.length + 1,
        });
        const seen = new Set(pages.flat().map((thread) => thread.threadId as string));
        // Over-inclusion is harmless; the delta must hold everything since the 2 s overlap.
        for (const thread of threads)
          if (isExportable(thread, []) && Date.parse(thread.updatedAt) >= START + since - 2_000)
            expect(seen.has(thread.id)).toBe(true);
      }),
    checks(120),
  );

  it.effect(
    "regression: an export resolves turn item ids in one indexed read per thread and keeps its budget",
    () =>
      Effect.gen(function* () {
        yield* resetSource;
        const sql = yield* SqlClient.SqlClient;
        const exporter = makeSourceExport(sql);
        const pad = (index: number) => String(index).padStart(4, "0");
        const insertMessage = (threadId: string, index: number, text: string) =>
          sql`INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${`${threadId}-m${pad(index)}`}, ${threadId}, 'run-1',
              ${index % 2 === 0 ? "user" : "assistant"}, 0, ${iso(START + index * 1000)},
              ${iso(START + index * 1000)}, ${json({ text, attachments: [] })})`;
        const insertItem = (input: {
          readonly threadId: string;
          readonly id: string;
          readonly ordinal: number;
          readonly type: string;
          readonly payload: Record<string, unknown>;
        }) =>
          sql`INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
            VALUES (${input.id}, ${input.threadId}, 'run-1', ${input.ordinal}, ${input.type},
              'completed', ${iso(START)}, ${json(input.payload)})`;
        const recorded = (threadId: string) =>
          Effect.gen(function* () {
            const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
            const record: Statement.Transformer = (statement) =>
              Effect.sync(() => {
                statements.push(statement.compile());
                return statement;
              });
            const page = yield* exporter
              .page({
                excludedProjectIds: [],
                cursor: null,
                since: null,
                threadIds: [threadId],
                limit: 1,
              })
              .pipe(Effect.provideService(Statement.CurrentTransformer, record));
            const turnItemReads = statements.filter(([text]) =>
              text.includes("orchestration_v2_projection_turn_items"),
            );
            return { thread: page.threads[0]!, turnItemReads };
          });

        // Many messages (over two 200-row scan pages) among many tool items. Before the fix every
        // message row ran a correlated subquery that parsed every item of the thread.
        const many = "th-many";
        yield* insertThread({
          id: many,
          projectId: "p1",
          title: "Busy thread",
          updatedAt: iso(START),
          deletedAt: null,
          sideChat: false,
        });
        const MESSAGES = 450;
        const expectedItemIds = new Map<string, string>();
        for (let index = 0; index < MESSAGES; index++) {
          const messageId = `${many}-m${pad(index)}`;
          yield* insertMessage(many, index, `message ${index}`);
          yield* insertItem({
            threadId: many,
            id: `${many}-tool-${pad(index)}`,
            ordinal: index * 4 + 2,
            type: "command_execution",
            payload: { command: `echo ${"x".repeat(200)}`, exitCode: 0 },
          });
          // Every seventh message has no turn item and falls back to its message id.
          if (index % 7 === 3) {
            expectedItemIds.set(messageId, messageId);
            continue;
          }
          yield* insertItem({
            threadId: many,
            id: `${many}-ti-${pad(index)}`,
            ordinal: index * 4 + 1,
            type: index % 2 === 0 ? "user_message" : "assistant_message",
            payload: { messageId, text: `message ${index}` },
          });
          expectedItemIds.set(messageId, `${many}-ti-${pad(index)}`);
        }
        // Two items name one message: the lowest ordinal wins, wherever it was inserted.
        yield* insertItem({
          threadId: many,
          id: `${many}-ti-later-0011`,
          ordinal: 10_000,
          type: "assistant_message",
          payload: { messageId: `${many}-m${pad(11)}` },
        });
        yield* insertItem({
          threadId: many,
          id: `${many}-ti-earlier-0020`,
          ordinal: 0,
          type: "user_message",
          payload: { messageId: `${many}-m${pad(20)}` },
        });
        expectedItemIds.set(`${many}-m${pad(20)}`, `${many}-ti-earlier-0020`);
        // Another thread's item for the same message id never leaks in.
        yield* insertItem({
          threadId: "th-elsewhere",
          id: "th-elsewhere-ti",
          ordinal: -1,
          type: "user_message",
          payload: { messageId: `${many}-m${pad(4)}` },
        });

        const busy = yield* recorded(many);
        expect(busy.turnItemReads).toHaveLength(1);
        const [lookup, params] = busy.turnItemReads[0]!;
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${lookup}`,
          params,
        )).map((row) => row.detail);
        expect(
          plan.some((detail) =>
            detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
          ),
          plan.join(" | "),
        ).toBe(true);
        expect(busy.thread.itemCount).toBe(MESSAGES);
        expect(busy.thread.truncatedOlder).toBe(false);
        expect(busy.thread.items.map((item) => item.position)).toEqual(
          Array.from({ length: MESSAGES }, (_, index) => index),
        );
        for (const item of busy.thread.items)
          expect(item.itemId, item.messageId).toBe(expectedItemIds.get(item.messageId));

        // Over the 256 KiB thread budget: the first user message plus the newest that fit.
        const long = "th-long";
        yield* insertThread({
          id: long,
          projectId: "p1",
          title: "Long thread",
          updatedAt: iso(START),
          deletedAt: null,
          sideChat: false,
        });
        for (let index = 0; index < 10; index++) {
          yield* insertMessage(long, index, `${index}`.repeat(60 * 1024));
          yield* insertItem({
            threadId: long,
            id: `${long}-ti-${pad(index)}`,
            ordinal: index,
            type: index % 2 === 0 ? "user_message" : "assistant_message",
            payload: { messageId: `${long}-m${pad(index)}` },
          });
        }
        const bounded = yield* recorded(long);
        expect(bounded.turnItemReads).toHaveLength(1);
        expect(bounded.thread.truncatedOlder).toBe(true);
        expect(bounded.thread.items.map((item) => item.position)).toEqual([0, 7, 8, 9]);
        expect(bounded.thread.items.map((item) => item.itemId)).toEqual(
          [0, 7, 8, 9].map((index) => `${long}-ti-${pad(index)}`),
        );
        // Only the exported messages are looked up.
        expect(
          (JSON.parse(String(bounded.turnItemReads[0]![1].at(-1))) as Array<string>).toSorted(),
        ).toEqual([0, 7, 8, 9].map((index) => `${long}-m${pad(index)}`));
      }),
  );

  // Model-based convergence: interleave writes and single-page mirror bursts, then settle.

  type Op =
    | { readonly kind: "create"; readonly projectId: string; readonly sideChat: boolean }
    | { readonly kind: "update" | "delete"; readonly target: number }
    | { readonly kind: "exclude" | "include"; readonly projectId: string }
    | { readonly kind: "fetch" };
  const op = Arbitrary.flatMap(integer(0, 9), (choice): Arbitrary.Arbitrary<Op> => {
    if (choice <= 1)
      return Arbitrary.map(
        Arbitrary.all({ projectId: pick(PROJECTS), sideChat: pick([false, false, false, true]) }),
        (value) => ({ kind: "create", ...value }),
      );
    if (choice <= 3) return Arbitrary.map(integer(0, 40), (target) => ({ kind: "update", target }));
    if (choice === 4)
      return Arbitrary.map(integer(0, 40), (target) => ({ kind: "delete", target }));
    if (choice === 5)
      return Arbitrary.map(pick(["p1", "p2", "*"]), (projectId) => ({
        kind: "exclude",
        projectId,
      }));
    if (choice === 6)
      return Arbitrary.map(pick(["p1", "p2", "*"]), (projectId) => ({
        kind: "include",
        projectId,
      }));
    return Arbitrary.Constant({ kind: "fetch" });
  });

  const convergenceReplica = emptiedReplica();
  it.effect.prop(
    "after writes stop, finishing the round plus one delta pass leaves the replica equal to the exportable source",
    {
      ops: Arbitrary.array(
        Arbitrary.all({ op, advance: pick([0, 0, 1, 999, 1_999, 2_000, 2_001, 5_000]) }),
        { maxLength: 30 },
      ),
      pageLimit: integer(1, 4),
    },
    ({ ops, pageLimit }) =>
      Effect.gen(function* () {
        yield* resetSource;
        const sql = yield* SqlClient.SqlClient;
        const exporter = makeSourceExport(sql);
        const replica = convergenceReplica();
        // Source model.
        let clock = START;
        let revision = 1;
        let created = 0;
        const excluded = new Set<string>();
        const source = new Map<string, SourceThread>();

        // The source's sync and inventory routes (http.ts), minus authentication.
        const serveSync = (request: {
          readonly mode: "snapshot" | "delta";
          readonly cursor: HistoryMirrorCursor | null;
          readonly since: string | null;
          readonly threadIds?: ReadonlyArray<string>;
        }) =>
          Effect.gen(function* () {
            const generatedAt = iso(clock);
            const since = request.mode === "delta" ? request.since : null;
            const page = yield* exporter.page({
              excludedProjectIds: [...excluded],
              cursor: request.cursor,
              since,
              threadIds: request.threadIds,
              limit: pageLimit,
            });
            const deletedThreadIds =
              request.threadIds === undefined && request.cursor === null
                ? yield* exporter.tombstones(since)
                : [];
            return syncResponse({
              grantRevision: revision,
              excludedProjectIds: [...excluded].map((value) => ProjectId.make(value)),
              generatedAt,
              projects: page.projects,
              threads: page.threads,
              deletedThreadIds,
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
            });
          });

        // Mirror model: HistoryMirror's pull loop with one page per burst.
        type CursorState = {
          readonly mode: "snapshot" | "delta";
          readonly cursor: HistoryMirrorCursor | null;
          readonly since: string | null;
          readonly roundStartedAt: string | null;
        };
        const initial: CursorState = {
          mode: "snapshot",
          cursor: null,
          since: null,
          roundStartedAt: null,
        };
        let state = initial;
        let synced = false;
        let grantRevision = 0;

        const reconcile = Effect.gen(function* () {
          const remote = new Map<string, string>();
          let after: string | null = null;
          while (true) {
            const inventory: InventoryPage = yield* exporter.inventory({
              excludedProjectIds: [...excluded],
              after,
              limit: HISTORY_MIRROR_LIMITS.inventoryPerPage,
            });
            expect(inventoryDigest(inventory.entries)).toBe(inventory.digest);
            for (const entry of inventory.entries) remote.set(entry.threadId, entry.updatedAt);
            if (!inventory.hasMore) break;
            after = inventory.nextAfter;
          }
          const local = replica.inventory();
          replica.deleteThreads([...local.keys()].filter((threadId) => !remote.has(threadId)));
          const differ = [...remote].flatMap(([threadId, updatedAt]) =>
            local.get(threadId) === updatedAt ? [] : [threadId],
          );
          for (let index = 0; index < differ.length; index += 50)
            replica.applyPage(
              yield* serveSync({
                mode: "delta",
                cursor: null,
                since: null,
                threadIds: differ.slice(index, index + 50),
              }),
              iso(clock),
            );
        });

        /** One burst of one page; true when that page ended a round. */
        const burst = Effect.gen(function* () {
          const hadCursor = synced;
          let needInventory = false;
          let page: HistoryMirrorSyncResponse;
          while (true) {
            page = yield* serveSync({
              mode: state.mode,
              cursor: state.cursor,
              since: state.mode === "delta" ? state.since : null,
            });
            if (hadCursor && page.grantRevision !== grantRevision) {
              // A changed grant: rescan everything, then reconcile deletions.
              needInventory = true;
              grantRevision = page.grantRevision;
              if (state.mode !== "snapshot" || state.cursor !== null) {
                state = initial;
                replica.applyPage({ ...page, threads: [], deletedThreadIds: [] }, iso(clock));
                continue;
              }
            }
            break;
          }
          grantRevision = page.grantRevision;
          replica.applyPage(page, iso(clock));
          synced = true;
          const roundStartedAt = state.roundStartedAt ?? page.generatedAt;
          state = page.hasMore
            ? { ...state, cursor: page.nextCursor, roundStartedAt }
            : { mode: "delta", cursor: null, since: roundStartedAt, roundStartedAt: null };
          if (needInventory) yield* reconcile;
          return !page.hasMore;
        });

        const live = () => [...source.values()].filter((thread) => thread.deletedAt === null);
        for (const { op: step, advance } of ops) {
          clock += advance;
          const now = iso(clock);
          switch (step.kind) {
            case "create": {
              const thread: SourceThread = {
                id: `th-${String(created++).padStart(3, "0")}`,
                projectId: step.projectId,
                title: `created at ${now}`,
                updatedAt: now,
                deletedAt: null,
                sideChat: step.sideChat,
              };
              source.set(thread.id, thread);
              yield* insertThread(thread);
              break;
            }
            case "update":
            case "delete": {
              const candidates = live();
              const target = candidates[step.target % Math.max(1, candidates.length)];
              if (target === undefined) break;
              const next: SourceThread =
                step.kind === "update"
                  ? { ...target, title: `updated at ${now}`, updatedAt: now }
                  : { ...target, updatedAt: now, deletedAt: now };
              source.set(target.id, next);
              yield* sql`UPDATE orchestration_v2_projection_threads
                  SET title = ${next.title}, updated_at = ${next.updatedAt},
                    deleted_at = ${next.deletedAt}
                  WHERE thread_id = ${target.id}`;
              break;
            }
            case "exclude":
            case "include": {
              const before = excluded.size;
              if (step.kind === "exclude") excluded.add(step.projectId);
              else excluded.delete(step.projectId);
              if (excluded.size !== before) revision++;
              break;
            }
            case "fetch":
              yield* burst;
              break;
          }
        }

        // Writes have stopped: finish any round in progress, then run one delta round.
        let bursts = 0;
        const finishRound = Effect.gen(function* () {
          while (!(yield* burst))
            if (++bursts > source.size + 50) throw new Error("the mirror round did not finish");
        });
        if (state.cursor !== null) yield* finishRound;
        yield* finishRound;

        const expected = new Map(
          [...source.values()]
            .filter((thread) => isExportable(thread, [...excluded]))
            .map((thread) => [thread.id, thread.updatedAt]),
        );
        expect(replica.inventory()).toEqual(expected);
        for (const threadId of expected.keys())
          expect(replica.thread(threadId, [])?.title).toBe(source.get(threadId)!.title);
      }),
    checks(150),
  );
});

// The real exporter over a migrated source database, feeding real copies. Each case makes a change
// at the source, syncs one copy by delta, and compares it with a copy made from whole threads.

const KIB = 1024;

const WORDS = ["needle", "alpha", "edited", "moved"];
const trackedReplica = () => {
  const replica = freshReplica(stateDir());
  replicas.push(replica);
  return replica;
};

/** Everything a reader can see of a copy, and whether its search map is exact. */
const copyContents = (replica: Replica) => {
  const db = new NodeSqlite.DatabaseSync(replica.path, { readOnly: true });
  try {
    const all = (sql: string) => db.prepare(sql).all();
    expect(
      all(`SELECT f.rowid FROM mirror_messages_fts f LEFT JOIN mirror_search_rows m
        ON m.thread_id = f.thread_id AND m.position = f.position WHERE m.search_rowid IS NOT f.rowid`),
    ).toEqual([]);
    expect(all("SELECT COUNT(*) AS n FROM mirror_search_rows")).toEqual(
      all("SELECT COUNT(*) AS n FROM mirror_messages_fts"),
    );
    return {
      threads: all("SELECT * FROM mirror_threads ORDER BY thread_id").map(
        ({ synced_at: _, ...row }) => row,
      ),
      runs: all("SELECT * FROM mirror_runs ORDER BY run_id"),
      items: all("SELECT * FROM mirror_timeline_items ORDER BY thread_id, position"),
      search: all(
        "SELECT thread_id, position, kind, text FROM mirror_messages_fts ORDER BY thread_id, position",
      ),
      found: WORDS.map((query) =>
        replica
          .search({ query, excluded: [], limit: 50 })
          .toSorted((left, right) => (left.thread_id < right.thread_id ? -1 : 1)),
      ),
    };
  } finally {
    db.close();
  }
};

/** A source with its clock, and one copy kept up to date by deltas. */
const makeWorld = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM orchestration_v2_projection_messages`;
  yield* sql`DELETE FROM orchestration_v2_projection_runs`;
  yield* sql`DELETE FROM orchestration_v2_projection_threads`;
  yield* sql`DELETE FROM projection_projects`;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('p1', 'Project', '/synthetic/p1', '[]', ${iso(START)}, ${iso(START)})`;
  const exporter = makeSourceExport(sql);
  const replica = trackedReplica();
  let clock = START;
  let since: string | null = null;
  let created = 0;

  const bump = (threadId: string) =>
    sql`UPDATE orchestration_v2_projection_threads SET updated_at = ${iso(clock)}
      WHERE thread_id = ${threadId}`;
  const response = (
    page: Effect.Success<ReturnType<typeof exporter.page>>,
    deletedThreadIds: HistoryMirrorSyncResponse["deletedThreadIds"] = [],
  ): HistoryMirrorSyncResponse =>
    syncResponse({
      generatedAt: iso(clock),
      projects: page.projects,
      threads: page.threads,
      threadDeltas: page.threadDeltas,
      deletedThreadIds,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    });
  const whole = (threadIds?: ReadonlyArray<string>) =>
    exporter.page({
      excludedProjectIds: [],
      cursor: null,
      since: null,
      threadIds,
      limit: 50,
      acceptsThreadDeltas: true,
    });

  return {
    sql,
    replica,
    advance: (ms: number) => void (clock += ms),
    addThread: (threadId: string) =>
      sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, payload_json)
        VALUES (${threadId}, 'p1', ${`Thread ${threadId}`}, 'codex', 'full-access', 'default',
          ${iso(START)}, ${iso(clock)},
          '{"createdBy":"user","creationSource":"web","modelSelection":{"model":"synthetic"}}')`,
    /** `at` places the message in the thread's order; it is written now. */
    addMessage: (threadId: string, text: string, at = clock) =>
      Effect.gen(function* () {
        const index = created++;
        const id = `m-${String(index).padStart(6, "0")}`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${id}, ${threadId}, 'run-1', ${index % 2 === 0 ? "user" : "assistant"}, 0,
            ${iso(at)}, ${iso(clock)}, ${JSON.stringify({ text, attachments: [] })})`;
        yield* bump(threadId);
        return id;
      }),
    /** The thread shows it changed; `stamped` says whether the message does too. */
    editMessage: (threadId: string, messageId: string, text: string, stamped: boolean) =>
      Effect.andThen(
        stamped
          ? sql`UPDATE orchestration_v2_projection_messages
              SET payload_json = ${JSON.stringify({ text, attachments: [] })}, updated_at = ${iso(clock)}
              WHERE message_id = ${messageId}`
          : sql`UPDATE orchestration_v2_projection_messages
              SET payload_json = ${JSON.stringify({ text, attachments: [] })}
              WHERE message_id = ${messageId}`,
        bump(threadId),
      ),
    moveMessage: (threadId: string, messageId: string, at: number) =>
      Effect.andThen(
        sql`UPDATE orchestration_v2_projection_messages SET created_at = ${iso(at)}
          WHERE message_id = ${messageId}`,
        bump(threadId),
      ),
    removeMessages: (threadId: string, messageIds: ReadonlyArray<string>) =>
      Effect.andThen(
        Effect.forEach(
          messageIds,
          (id) => sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = ${id}`,
        ),
        bump(threadId),
      ),
    messageIds: (threadId: string) =>
      sql<{ message_id: string }>`SELECT message_id FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId} ORDER BY created_at, message_id`.pipe(
        Effect.map((rows) => rows.map((row) => row.message_id)),
      ),
    /** One round as the mirror runs it: the changes, then whole threads for what they left. */
    sync: Effect.gen(function* () {
      const meter = new SyncMeter();
      const startedAt = iso(clock);
      const page = yield* exporter.page({
        excludedProjectIds: [],
        cursor: null,
        since,
        limit: 50,
        acceptsThreadDeltas: true,
      });
      expect(page.hasMore).toBe(false);
      expect(page.threads.length === 0 || since === null).toBe(true);
      const { refetch } = drain(
        replica.applyPageSlices(response(page), startedAt, { meter, sliceMs: 0 }),
      );
      if (refetch.length > 0) {
        const fetched = yield* whole(refetch.map((entry) => entry.threadId));
        expect(fetched.threadDeltas).toEqual([]);
        expect(replica.applyPage(response(fetched), startedAt).refetch).toEqual([]);
      }
      since = startedAt;
      return { meter, page, refetch: refetch.map((entry) => entry.reason) };
    }),
    /** The delta-fed copy holds exactly what whole threads would have given. */
    expectWhole: Effect.gen(function* () {
      const reference = trackedReplica();
      reference.applyPage(response(yield* whole()), iso(clock));
      expect(copyContents(replica)).toEqual(copyContents(reference));
      reference.destroy();
    }),
  };
});

const drain = <A>(slices: Generator<void, A, void>): A => {
  while (true) {
    const step = slices.next();
    if (step.done === true) return step.value;
  }
};

/** Two threads of ten messages, synced once, with the clock well past the overlap. */
const seeded = Effect.gen(function* () {
  const world = yield* makeWorld;
  for (const threadId of ["t-1", "t-2"]) {
    yield* world.addThread(threadId);
    for (let index = 0; index < 10; index++) {
      world.advance(1000);
      yield* world.addMessage(threadId, `needle ${index} in ${threadId}`);
    }
  }
  world.advance(60_000);
  yield* world.sync;
  yield* world.expectWhole;
  world.advance(60_000);
  return world;
});

it.layer(SourceDb)("history mirror thread deltas", (it) => {
  it.effect("sends and writes only the message a thread gained", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      yield* world.addMessage("t-1", "alpha arrives");
      world.advance(1000);
      const { meter, page, refetch } = yield* world.sync;
      expect(refetch).toEqual([]);
      expect(page.threadDeltas).toHaveLength(1);
      expect(page.threadDeltas[0]!.items.map((item) => item.text)).toEqual(["alpha arrives"]);
      expect(page.threadDeltas[0]!.window.positions).toEqual([[0, 10]]);
      expect(page.stats).toMatchObject({ messagesSent: 1, messagesInWindow: 11 });
      expect(meter).toMatchObject({ messagesWritten: 1, messagesDeleted: 0, unchanged: 0 });
      yield* world.expectWhole;

      // The overlap sends the thread again; nothing in it differs, so nothing is written.
      const again = yield* world.sync;
      expect(again.page.threadDeltas).toHaveLength(1);
      expect(again.refetch).toEqual([]);
      expect(again.meter).toMatchObject({ messagesWritten: 0, messagesDeleted: 0, unchanged: 1 });
    }),
  );

  it.effect("applies an edit and an edited title that carry a timestamp without a refetch", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      const ids = yield* world.messageIds("t-1");
      yield* world.editMessage("t-1", ids[4]!, "edited text", true);
      yield* world.sql`UPDATE orchestration_v2_projection_threads SET title = 'alpha title'
        WHERE thread_id = 't-1'`;
      const { meter, refetch } = yield* world.sync;
      expect(refetch).toEqual([]);
      expect(meter.messagesWritten).toBe(1);
      yield* world.expectWhole;
    }),
  );

  it.effect("fetches a thread whole after an edit that no timestamp shows", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      const ids = yield* world.messageIds("t-1");
      yield* world.editMessage("t-1", ids[4]!, "edited silently", false);
      expect((yield* world.sync).refetch).toEqual(["digest_mismatch"]);
      yield* world.expectWhole;
    }),
  );

  it.effect("drops what a rewind removed from the end", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      yield* world.removeMessages("t-1", (yield* world.messageIds("t-1")).slice(-4));
      const { meter, refetch } = yield* world.sync;
      // The kept positions are still right, so the list of them is enough.
      expect(refetch).toEqual([]);
      expect(meter).toMatchObject({ messagesDeleted: 4, messagesWritten: 0 });
      yield* world.expectWhole;

      // Rewound and written again before the next sync: the same positions, other messages.
      world.advance(60_000);
      yield* world.removeMessages("t-1", (yield* world.messageIds("t-1")).slice(-2));
      for (const text of ["alpha one", "alpha two", "alpha three"])
        yield* world.addMessage("t-1", text);
      expect((yield* world.sync).refetch).toEqual([]);
      yield* world.expectWhole;
    }),
  );

  it.effect("never keeps a message removed or reordered in the middle", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      yield* world.removeMessages("t-1", [(yield* world.messageIds("t-1"))[3]!]);
      yield* world.moveMessage("t-2", (yield* world.messageIds("t-2"))[7]!, START - 1000);
      expect((yield* world.sync).refetch).toEqual(["digest_mismatch", "digest_mismatch"]);
      yield* world.expectWhole;
    }),
  );

  it.effect("follows the window when a long thread pushes older messages out", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      const reasons: Array<string> = [];
      // 256 KiB fits four of these beside the first prompt; each new one pushes another out.
      for (let index = 0; index < 8; index++) {
        yield* world.addMessage("t-1", `alpha ${index} ${"x".repeat(60 * KIB)}`);
        world.advance(60_000);
        reasons.push(...(yield* world.sync).refetch);
        yield* world.expectWhole;
      }
      expect(reasons).toEqual([]);
      const kept = world.replica.items("t-1", { kind: "newest", before: 1e9, limit: 50 });
      expect(kept.map((row) => row.position)).toEqual([0, 14, 15, 16, 17]);
      expect(world.replica.thread("t-1", [])?.truncated_older).toBe(1);

      // Rewinding makes room again: messages that had left the window return to it.
      yield* world.removeMessages("t-1", (yield* world.messageIds("t-1")).slice(-3));
      expect((yield* world.sync).refetch).toEqual(["digest_mismatch"]);
      yield* world.expectWhole;
    }),
  );

  it.effect("asks for a thread the copy lost", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      world.replica.deleteThreads(["t-1"]);
      yield* world.addMessage("t-1", "alpha arrives");
      expect((yield* world.sync).refetch).toEqual(["missing_thread"]);
      yield* world.expectWhole;
    }),
  );

  it.effect("keeps evicted bodies out until the thread really changes", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      yield* world.sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${iso(START)}
        WHERE thread_id = 't-1'`;
      for (let index = 0; index < 3; index++)
        yield* world.addMessage("t-1", `alpha ${index} ${"x".repeat(60 * KIB)}`);
      yield* world.sync;
      const { bodiesEvicted } = world.replica.evict(Math.floor(world.replica.liveBytes() / 1.1));
      expect(bodiesEvicted).toBe(1);
      expect(world.replica.thread("t-1", [])?.body_evicted).toBe(1);

      // The overlap sends it again and again. Nothing changed, so it is never fetched for that.
      for (let round = 0; round < 3; round++) {
        const { page, refetch, meter } = yield* world.sync;
        expect(page.threadDeltas).toHaveLength(1);
        expect(refetch).toEqual([]);
        expect(meter.messagesWritten).toBe(0);
        expect(world.replica.thread("t-1", [])?.body_evicted).toBe(1);
      }

      world.advance(60_000);
      yield* world.addMessage("t-1", "needle after eviction");
      expect((yield* world.sync).refetch).toEqual(["body_evicted"]);
      yield* world.expectWhole;
      expect((yield* world.sync).refetch).toEqual([]);
    }),
  );

  it.effect.each([{ column: "archived_at" }, { column: "settledAt" }])(
    "brings evicted text back when a thread is active again without a new message ($column)",
    ({ column }) =>
      Effect.gen(function* () {
        const world = yield* seeded;
        const put = (at: string | null) =>
          column === "archived_at"
            ? world.sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
                WHERE thread_id = 't-1'`
            : world.sql`UPDATE orchestration_v2_projection_threads
                SET payload_json = json_set(payload_json, '$.settledAt', ${at})
                WHERE thread_id = 't-1'`;
        yield* put(iso(START));
        for (let index = 0; index < 3; index++)
          yield* world.addMessage("t-1", `alpha ${index} ${"x".repeat(60 * KIB)}`);
        yield* world.sync;
        expect(world.replica.evict(Math.floor(world.replica.liveBytes() / 1.1)).bodiesEvicted).toBe(
          1,
        );
        expect(world.replica.search({ query: "alpha", excluded: [], limit: 9 })).toEqual([]);

        yield* put(null);
        expect((yield* world.sync).refetch).toEqual(["body_evicted"]);
        yield* world.expectWhole;
        expect(world.replica.search({ query: "alpha", excluded: [], limit: 9 })).toHaveLength(1);
        // Active threads keep their text, so this happens once.
        expect((yield* world.sync).refetch).toEqual([]);
      }),
  );

  it.effect("text SQLite or the wire would change still matches", () =>
    Effect.gen(function* () {
      const world = yield* seeded;
      yield* world.addMessage("t-1", "alpha \u0000 nul, \ud83d\ude00 emoji,\u2028separator  ");
      yield* world.sync;
      world.advance(60_000);
      yield* world.addMessage("t-1", "alpha again");
      expect((yield* world.sync).refetch).toEqual([]);
      yield* world.expectWhole;
    }),
  );

  // Any mix of changes, most of which no message timestamp shows.
  const change = Arbitrary.all({
    kind: integer(0, 7),
    thread: integer(0, 2),
    target: integer(0, 30),
    size: integer(0, 4),
    advance: integer(0, 3),
  });
  it.effect.prop(
    "a copy fed by deltas always equals one made from whole threads",
    { changes: Arbitrary.array(change, { minLength: 1, maxLength: 24 }) },
    ({ changes }) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        for (const threadId of ["t-0", "t-1", "t-2"]) yield* world.addThread(threadId);
        for (const [index, { kind, thread, target, size, advance }] of changes.entries()) {
          // Inside the 2 s overlap, at its edge, or well past it.
          world.advance([0, 500, 2000, 30_000][advance]!);
          const threadId = `t-${thread}`;
          const text = `${WORDS[target % WORDS.length]} ${index} ${"x".repeat(size === 4 ? 70 * KIB : size === 3 ? 50 * KIB : 0)}`;
          const ids = yield* world.messageIds(threadId);
          const chosen = ids[target % Math.max(1, ids.length)];
          if (kind <= 1 || chosen === undefined) yield* world.addMessage(threadId, text);
          else if (kind === 2) yield* world.addMessage(threadId, text, START - target * 1000);
          else if (kind === 3) yield* world.editMessage(threadId, chosen, text, true);
          else if (kind === 4) yield* world.editMessage(threadId, chosen, text, false);
          else if (kind === 5) yield* world.removeMessages(threadId, ids.slice(-1 - (target % 5)));
          else if (kind === 6) yield* world.removeMessages(threadId, [chosen]);
          else yield* world.moveMessage(threadId, chosen, START - target * 1000);
          if (index % 3 !== 2) continue;
          yield* world.sync;
          yield* world.expectWhole;
        }
        yield* world.sync;
        yield* world.expectWhole;
      }),
    checks(40),
  );
});

describe("history mirror timestamp order", () => {
  const LAST_FOUR_DIGIT_YEAR = Date.parse("9999-12-31T23:59:59.999Z");

  it.prop(
    "formatted timestamps sort as text exactly as they sort in time",
    { left: integer(0, LAST_FOUR_DIGIT_YEAR), right: integer(0, LAST_FOUR_DIGIT_YEAR) },
    ({ left, right }) => {
      expect(iso(left)).toHaveLength(24);
      expect(sign(byteOrder(iso(left), iso(right)))).toBe(sign(left - right));
    },
    checks(500),
  );

  it.prop(
    "a whole-second timestamp never sorts before a millisecond `since` it is not earlier than",
    { row: integer(START, START + 10_000), since: integer(START, START + 10_000) },
    ({ row, since }) => {
      // Mixed precision does break text order (see below), but only toward over-inclusion: the
      // source always renders `since` with milliseconds, and `Z` sorts after `.`.
      if (row >= since) expect(byteOrder(isoSeconds(row), iso(since))).toBeGreaterThan(0);
    },
    checks(500),
  );

  it("mixed precision disagrees with time order only by sorting a whole second later", () => {
    expect(byteOrder("2026-03-01T00:00:00Z", "2026-03-01T00:00:00.500Z")).toBeGreaterThan(0);
    expect(Date.parse("2026-03-01T00:00:00Z")).toBeLessThan(Date.parse("2026-03-01T00:00:00.500Z"));
  });
});

describe("history mirror inventory digest", () => {
  const legacyDigest = (entries: ReadonlyArray<HistoryMirrorInventoryEntry>) =>
    NodeCrypto.createHash("sha256")
      .update(entries.map((entry) => `${entry.threadId}\t${entry.updatedAt}\n`).join(""))
      .digest("hex");
  const entry = (threadId: string, updatedAt: string): HistoryMirrorInventoryEntry => ({
    threadId: threadId as ThreadId,
    updatedAt,
  });
  const isThreadId = Schema.is(ThreadId);

  // Trimmed, non-blank ids (as ThreadId requires) with tabs and newlines inside.
  const awkwardEntries = Arbitrary.array(
    Arbitrary.map(
      Arbitrary.all({
        head: pick(["a", "b", "é"]),
        middle: stringOf(["a", "b", "\t", "\n", "\uD800"], { maxLength: 3 }),
        updatedAt: stringOf(["a", "b", "\t", "\n", "1"], { maxLength: 4 }),
      }),
      ({ head, middle, updatedAt }) => entry(`${head}${middle}${head}`, updatedAt),
    ),
    { minLength: 1, maxLength: 3 },
  );

  /** Other entry lists that the old `id\ttime\n` text could not tell apart from `entries`. */
  const resplits = (entries: ReadonlyArray<HistoryMirrorInventoryEntry>) => {
    const lines = entries
      .map((value) => `${value.threadId}\t${value.updatedAt}\n`)
      .join("")
      .split("\n")
      .slice(0, -1);
    if (lines.some((line) => !line.includes("\t"))) return [];
    return [(line: string) => line.indexOf("\t"), (line: string) => line.lastIndexOf("\t")]
      .map((at) => lines.map((line) => entry(line.slice(0, at(line)), line.slice(at(line) + 1))))
      .filter((other) => other.every((value) => isThreadId(value.threadId)));
  };

  it.prop(
    "distinct entry lists never share a digest, even when ids or times hold tabs and newlines",
    { entries: awkwardEntries },
    ({ entries }) => {
      for (const other of resplits(entries))
        if (json(other) !== json(entries))
          expect(inventoryDigest(other)).not.toBe(inventoryDigest(entries));
    },
    checks(300),
  );

  it.prop(
    "ordinary ids and timestamps keep the original digest, so older peers still match",
    {
      entries: Arbitrary.array(
        Arbitrary.all({
          threadId: stringOf(["a", "Z", "0", "-", "_", ":", "é", "😀"], {
            minLength: 1,
            maxLength: 8,
          }),
          at: integer(0, 10_000_000),
        }),
        { maxLength: 6 },
      ),
    },
    ({ entries }) => {
      const values = entries.map((value) => entry(value.threadId, iso(START + value.at)));
      expect(inventoryDigest(values)).toBe(legacyDigest(values));
    },
    checks(200),
  );

  it("regression: a tab moved between id and time changes the digest", () => {
    expect(legacyDigest([entry("a\tb", "c")])).toBe(legacyDigest([entry("a", "b\tc")]));
    expect(inventoryDigest([entry("a\tb", "c")])).not.toBe(inventoryDigest([entry("a", "b\tc")]));
    expect(inventoryDigest([entry("a", "x\nb\ty")])).not.toBe(
      inventoryDigest([entry("a", "x"), entry("b", "y")]),
    );
    expect(inventoryDigest([entry("a\uD800", "t")])).not.toBe(inventoryDigest([entry("a�", "t")]));
  });
});

describe("history mirror replica list paging", () => {
  const listReplica = emptiedReplica();

  it.prop(
    "following list cursors visits every visible thread exactly once, newest first",
    {
      rows: Arbitrary.array(
        Arbitrary.all({
          id: stringOf(["a", "b", "Z", "0", "é", "😀"], { minLength: 1, maxLength: 3 }),
          projectId: pick(PROJECTS),
          at: pick([0, 0, 1, 1_000, 2_000]),
          settled: boolean,
          subagent: pick([false, false, true]),
        }),
        { maxLength: 14 },
      ),
      excluded: exclusions,
      limit: integer(1, 7),
      settled: pick([undefined, false, true]),
      includeSubagents: pick([undefined, false, true]),
    },
    ({ rows, excluded, limit, settled, includeSubagents }) => {
      const threads = uniqueBy(rows, (row) => row.id).map((row) =>
        mirrorThread({ ...row, updatedAt: iso(START + row.at) }),
      );
      const replica = listReplica();
      replica.applyPage(syncResponse({ threads }), iso(START));
      const query = {
        limit,
        ...(settled === undefined ? {} : { settled }),
        ...(includeSubagents === undefined ? {} : { includeSubagents }),
      };
      const seen: Array<string> = [];
      let cursor: number | undefined;
      let total = -1;
      for (let calls = 0; ; calls++) {
        if (calls > threads.length + 1) throw new Error("list paging did not terminate");
        const result = listFromReplica(replica, mirrorContext(excluded), {
          ...query,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...result.threads.map((thread) => thread.threadId as string));
        total = result.total;
        if (result.nextCursor === null) break;
        expect(result.nextCursor).toBeGreaterThan(cursor ?? 0);
        cursor = result.nextCursor;
      }
      const expected = threads
        .filter(
          (thread) =>
            !excluded.includes("*") &&
            !excluded.includes(thread.projectId) &&
            (settled === undefined || (thread.settledAt !== null) === settled) &&
            (includeSubagents === true || thread.relationshipToParent !== "subagent"),
        )
        .toSorted(
          (left, right) =>
            byteOrder(right.updatedAt, left.updatedAt) || byteOrder(right.threadId, left.threadId),
        )
        .map((thread) => thread.threadId as string);
      expect(seen).toEqual(expected);
      expect(total).toBe(expected.length);
    },
    checks(120),
  );

  it("regression: a zero limit still advances the cursor instead of repeating it", () => {
    const replica = freshReplica(stateDir());
    try {
      replica.applyPage(
        syncResponse({
          threads: ["t1", "t2", "t3"].map((id, index) =>
            mirrorThread({ id, projectId: "p1", updatedAt: iso(START + index) }),
          ),
        }),
        iso(START),
      );
      const seen: Array<string> = [];
      let cursor: number | undefined;
      for (let calls = 0; calls < 5; calls++) {
        const result = listFromReplica(replica, mirrorContext([]), {
          limit: 0,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...result.threads.map((thread) => thread.threadId as string));
        if (result.nextCursor === null) break;
        expect(result.nextCursor).not.toBe(cursor ?? 0);
        cursor = result.nextCursor;
      }
      expect(seen).toEqual(["t3", "t2", "t1"]);
    } finally {
      replica.destroy();
    }
  });
});

describe("history mirror text bounds", () => {
  const textChars = ["a", "é", "€", "😀", "�", "\u0000"];
  /** The longest prefix, by whole code points, within `maxBytes` of UTF-8. */
  const longestPrefix = (text: string, maxBytes: number) => {
    let prefix = "";
    let used = 0;
    for (const char of text) {
      const bytes = Buffer.byteLength(char, "utf8");
      if (used + bytes > maxBytes) break;
      prefix += char;
      used += bytes;
    }
    return prefix;
  };

  it.prop(
    "truncateUtf8 returns the longest whole-character prefix within the byte limit",
    { text: stringOf(textChars, { maxLength: 40 }), maxBytes: integer(0, 60) },
    ({ text, maxBytes }) => {
      const result = truncateUtf8(text, maxBytes);
      if (Buffer.byteLength(text, "utf8") <= maxBytes)
        expect(result).toEqual({ text, truncated: false });
      else {
        expect(result).toEqual({ text: longestPrefix(text, maxBytes), truncated: true });
        expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(maxBytes);
      }
    },
    checks(500),
  );

  it("regression: a real U+FFFD at the cut survives truncation", () => {
    expect(truncateUtf8("ab�c", 5)).toEqual({ text: "ab�", truncated: true });
    expect(truncateUtf8("ab😀", 4)).toEqual({ text: "ab", truncated: true });
  });

  const date = iso(START);
  const items = Arbitrary.map(
    Arbitrary.array(
      Arbitrary.all({
        role: pick(["assistant", "user"] as const),
        chunk: pick(["a", "é", "😀"]),
        repeat: pick([0, 10, 20_000, 40_000, 70_000]),
        gap: integer(1, 3),
      }),
      { maxLength: 12 },
    ),
    (rows): ReadonlyArray<HistoryMirrorItem> => {
      let position = -1;
      return rows.map((row) => {
        position += row.gap;
        return {
          position,
          itemId: TurnItemId.make(`item-${position}`),
          messageId: MessageId.make(`message-${position}`),
          runId: RunId.make("run-1"),
          role: row.role,
          createdBy: null,
          creationSource: null,
          text: row.chunk.repeat(row.repeat),
          textTruncated: false,
          attachments: [],
          createdAt: date,
          updatedAt: date,
        };
      });
    },
  );

  it.prop(
    "boundThreadItems keeps the first prompt and the newest items, in position order, within bounds",
    { items },
    ({ items }) => {
      const bounded = boundThreadItems(items);
      const positions = bounded.items.map((item) => item.position);
      expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      expect(new Set(positions).size).toBe(positions.length);
      const byPosition = new Map(items.map((item) => [item.position, item]));
      for (const item of bounded.items) {
        const original = byPosition.get(item.position)!;
        expect(original.text.startsWith(item.text)).toBe(true);
        expect(Buffer.byteLength(item.text, "utf8")).toBeLessThanOrEqual(
          HISTORY_MIRROR_LIMITS.itemTextBytes,
        );
        expect(item.textTruncated).toBe(item.text !== original.text);
      }
      expect(
        bounded.items.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0),
      ).toBeLessThanOrEqual(HISTORY_MIRROR_LIMITS.threadTextBytes);
      const firstPrompt = items.find((item) => item.role === "user");
      if (firstPrompt !== undefined) expect(positions).toContain(firstPrompt.position);
      // Apart from the first prompt, what is kept is the newest run of items.
      const rest = items.filter((item) => item !== firstPrompt).map((item) => item.position);
      const keptRest = positions.filter((position) => position !== firstPrompt?.position);
      expect(rest.slice(rest.length - keptRest.length)).toEqual(keptRest);
      expect(bounded.truncatedOlder).toBe(bounded.items.length < items.length);
      // Idempotent: bounding a bounded thread changes nothing.
      expect(boundThreadItems(bounded.items).items).toEqual(bounded.items);
    },
    checks(60),
  );
});

describe("history mirror reader tickets", () => {
  const key = new Uint8Array(32).fill(3);
  const name = stringOf(["a", "Z", "0", "-", "_", ".", "é"], { minLength: 1, maxLength: 12 });
  const claims = Arbitrary.map(
    Arbitrary.all({
      source: name,
      mirror: name,
      reader: name,
      grantRevision: integer(0, 1_000_000),
      excluded: Arbitrary.array(name, { maxLength: 4 }),
      issuedAt: integer(0, 10_000_000),
      lifetime: integer(0, HISTORY_MIRROR_LIMITS.ticketMaxSeconds),
    }),
    (value): HistoryMirrorTicketClaims => ({
      v: 1,
      sourceEnvironmentId: EnvironmentId.make(`env-${value.source}`),
      mirrorEnvironmentId: EnvironmentId.make(`env-${value.mirror}`),
      readerSessionId: `reader-${value.reader}` as HistoryMirrorTicketClaims["readerSessionId"],
      grantRevision: value.grantRevision,
      excludedProjectIds: value.excluded.map((projectId) => ProjectId.make(`p-${projectId}`)),
      issuedAt: iso(START + value.issuedAt),
      expiresAt: iso(START + value.issuedAt + value.lifetime * 1000),
    }),
  );
  const ticketChars = ["A", "z", "0", "-", "_", ".", "=", "+", "/", "é", "\u0000"];

  it.prop(
    "a signed ticket verifies to its claims; one changed character or another key rejects it",
    {
      claims,
      at: integer(0, 10_000),
      replacement: pick(["A", "B", "a", "0", "-", "_", ".", "=", "é"]),
      otherKey: Arbitrary.array(integer(0, 255), { minLength: 32, maxLength: 32 }),
    },
    ({ claims, at, replacement, otherKey }) => {
      const ticket = signTicket(key, claims);
      expect(verifyTicket(key, ticket)).toEqual(claims);
      const index = at % ticket.length;
      const swapped =
        ticket[index] === replacement ? (replacement === "A" ? "B" : "A") : replacement;
      const tampered = ticket.slice(0, index) + swapped + ticket.slice(index + 1);
      expect(verifyTicket(key, tampered)).toBeNull();
      const wrongKey = new Uint8Array(otherKey);
      if (!wrongKey.every((byte, position) => byte === key[position]))
        expect(verifyTicket(wrongKey, ticket)).toBeNull();
    },
    checks(300),
  );

  it.prop(
    "arbitrary input never throws, and nothing over 8,192 characters verifies",
    {
      head: stringOf(ticketChars, { maxLength: 40 }),
      tail: stringOf(ticketChars, { maxLength: 60 }),
      dotted: boolean,
      padding: integer(0, 600),
      claims,
    },
    ({ head, tail, dotted, padding, claims }) => {
      const input = dotted ? `${head}.${tail}` : head + tail;
      expect(() => verifyTicket(key, input)).not.toThrow();
      expect(verifyTicket(key, input)).toBeNull();
      // A genuinely signed ticket that is too long.
      const long = signTicket(key, {
        ...claims,
        excludedProjectIds: [ProjectId.make(`p-${"x".repeat(6_200 + padding)}`)],
      });
      expect(long.length).toBeGreaterThan(8_192);
      expect(verifyTicket(key, long)).toBeNull();
    },
    checks(150),
  );

  /** Inverts `secretSafe`: every `.` opens or closes a hex escape. */
  const unsafe = (safe: string) =>
    safe.replace(/\.([0-9a-f]+)\./g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  const environmentIds = stringOf(
    ["a", "Z", "9", "-", "_", ".", "/", "\\", "%", " ", "é", "😀", "\uD800", "\u0000"],
    { maxLength: 16 },
  );

  it.prop(
    "secret and replica names are injective and use only [A-Za-z0-9_.-]",
    { id: environmentIds },
    ({ id }) => {
      for (const [prefix, named] of [
        ["jones-history-mirror-key-", mirrorKeyName(id)],
        ["jones-history-mirror-source-key-", sourceKeyName(id)],
        ["jones-history-mirror-ticket-", readerTicketName(id)],
        ["", NodePath.basename(replicaPath("/state", id)).slice(0, -".sqlite".length)],
      ] as const) {
        expect(named.startsWith(prefix)).toBe(true);
        const safe = named.slice(prefix.length);
        expect(safe).toMatch(/^[A-Za-z0-9_.-]*$/);
        expect(unsafe(safe)).toBe(id);
      }
    },
    checks(300),
  );
});
