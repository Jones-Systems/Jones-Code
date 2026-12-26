/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AttentionInboxError,
  AttentionInboxEvent,
  type AttentionInboxItem,
} from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHold,
  type DestructiveGuardHold as GuardHold,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import { ReadPriority, type SqliteReadPriority } from "@t3tools/shared/jones/sqliteReadPriority";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  AttentionInbox,
  boundedAttentionInboxItemId,
  compareAttentionInboxItems,
  diffAttentionInbox,
  layer,
  partitionEncodableAttentionInboxItems,
} from "./AttentionInboxService.ts";
import { makeGuardedRead, refreshDelayMillis } from "./guardedRead.ts";
import {
  PENDING_ATTENTION_AMONG_THREADS_SQL,
  PENDING_ATTENTION_THREAD_IDS_SQL,
  REQUEST_DETAILS_SQL,
  SECRET_CARDS_SQL,
} from "./threadReads.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeDestructiveGuardHold = Schema.decodeSync(DestructiveGuardHold);

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const shell = (
  id: string,
  requestId: string | null,
  createdAt = "2026-12-06T12:00:00.000Z",
  extra = {},
) =>
  ({
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest:
      requestId === null
        ? null
        : { id: requestId, kind: "user_input", createdAt: at(createdAt), blocking: true },
    ...extra,
  }) as never;

const hold = (id: string, thread: string, createdAt: string): GuardHold =>
  decodeDestructiveGuardHold({
    holdId: id,
    revision: 1,
    environmentId: "env-1",
    threadId: thread,
    status: "pending",
    createdAt,
    expiresAt: "2026-12-06T13:00:00.000Z",
    origin: { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true },
    items: [
      {
        itemId: "i1",
        effectDigest: "c".repeat(64),
        title: "Remove",
        shortExplanation: "Merged.",
        reversibility: "recoverable",
      },
    ],
  });

const threads = {
  question: shell("t-question", "req-question", "2026-12-06T12:05:00.000Z"),
  approval: shell("t-approval", "req-approval", "2026-12-06T12:01:00.000Z"),
  secret: shell("t-secret", "card-secret", "2026-12-06T12:02:00.000Z"),
  quiet: shell("t-quiet", null),
  resolved: shell("t-resolved", null),
  completedSecret: shell("t-completed-secret", null),
  archived: shell("t-archived", "req-archived", "2026-12-06T11:00:00.000Z", {
    archivedAt: at("2026-12-06T11:30:00.000Z"),
  }),
  deleted: shell("t-deleted", "req-deleted", "2026-12-06T11:05:00.000Z", {
    deletedAt: at("2026-12-06T11:35:00.000Z"),
  }),
  holder: shell("t-holder", null),
};

const insertThread = (
  sql: SqlClient.SqlClient,
  id: string,
  extra: { readonly archivedAt?: string | null; readonly deletedAt?: string | null } = {},
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${id}, ${projectId}, ${`Thread ${id}`}, 'codex', 'full-access', 'default',
      NULL, '2026-12-06T11:00:00.000Z', '2026-12-06T12:00:00.000Z',
      ${extra.archivedAt ?? null}, ${extra.deletedAt ?? null}, '{}'
    )
  `;

const insertRuntimeRequest = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: string;
    readonly kind: string;
    readonly status: string;
    readonly createdAt: string;
    /** The turn item that carries the wording, when the request has one. */
    readonly item?:
      | {
          readonly type: "user_input_request";
          readonly questions: ReadonlyArray<{ readonly question: string }>;
        }
      | { readonly type: "approval_request"; readonly prompt: string };
  },
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
        created_at, resolved_at, payload_json
      ) VALUES (
        ${input.id}, ${input.threadId}, ${`node-${input.id}`}, NULL, ${input.kind},
        ${input.status}, ${input.createdAt}, NULL, '{}'
      )
    `;
    if (input.item === undefined) return;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${`item-${input.id}`}, ${input.threadId}, NULL, ${`node-${input.id}`}, NULL, NULL,
        NULL, 1, ${input.item.type}, 'waiting', ${input.createdAt},
        ${encodeJson({ ...input.item, requestId: input.id })}
      )
    `;
  });

const insertRun = (
  sql: SqlClient.SqlClient,
  input: {
    readonly runId: string;
    readonly threadId: string;
    readonly status: string;
    readonly ordinal?: number;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status,
      requested_at, completed_at, payload_json
    ) VALUES (
      ${input.runId}, ${input.threadId}, ${input.ordinal ?? 1}, 'codex', NULL,
      ${input.status}, '2026-12-06T12:00:00.000Z', NULL, '{}'
    )
  `;

const insertSecretTurnItem = (
  sql: SqlClient.SqlClient,
  input: {
    readonly itemId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly status: string;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
      parent_item_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (
      ${input.itemId}, ${input.threadId}, ${input.runId}, ${`node-${input.itemId}`}, NULL, NULL,
      NULL, 1, 'secret_request', ${input.status}, '2026-12-06T12:02:00.000Z',
      ${encodeJson({ label: "GitHub token", secretStatus: "pending" })}
    )
  `;

const seedDefaultProjectionRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertThread(sql, "t-question");
  yield* insertThread(sql, "t-approval");
  yield* insertThread(sql, "t-secret");
  yield* insertThread(sql, "t-quiet");
  yield* insertThread(sql, "t-resolved");
  yield* insertThread(sql, "t-completed-secret");
  yield* insertThread(sql, "t-archived", { archivedAt: "2026-12-06T11:30:00.000Z" });
  yield* insertThread(sql, "t-deleted", { deletedAt: "2026-12-06T11:35:00.000Z" });
  yield* insertThread(sql, "t-holder");

  yield* insertRuntimeRequest(sql, {
    id: "req-question",
    threadId: "t-question",
    kind: "user_input",
    status: "pending",
    createdAt: "2026-12-06T12:05:00.000Z",
    item: {
      type: "user_input_request",
      questions: [{ question: "Which branch should I clean up?" }, { question: "Also tags?" }],
    },
  });
  yield* insertRuntimeRequest(sql, {
    id: "req-approval",
    threadId: "t-approval",
    kind: "command",
    status: "pending",
    createdAt: "2026-12-06T12:01:00.000Z",
    item: { type: "approval_request", prompt: "Run rm -rf build" },
  });
  yield* insertRuntimeRequest(sql, {
    id: "req-resolved",
    threadId: "t-resolved",
    kind: "command",
    status: "resolved",
    createdAt: "2026-12-06T12:00:00.000Z",
  });
  yield* insertRuntimeRequest(sql, {
    id: "req-archived",
    threadId: "t-archived",
    kind: "user_input",
    status: "pending",
    createdAt: "2026-12-06T11:00:00.000Z",
  });
  yield* insertRuntimeRequest(sql, {
    id: "req-deleted",
    threadId: "t-deleted",
    kind: "user_input",
    status: "pending",
    createdAt: "2026-12-06T11:05:00.000Z",
  });

  yield* insertRun(sql, { runId: "run-secret", threadId: "t-secret", status: "waiting" });
  yield* insertSecretTurnItem(sql, {
    itemId: "card-secret",
    threadId: "t-secret",
    runId: "run-secret",
    status: "waiting",
  });

  yield* insertRun(sql, {
    runId: "run-completed-secret",
    threadId: "t-completed-secret",
    status: "completed",
  });
  yield* insertSecretTurnItem(sql, {
    itemId: "card-completed-secret",
    threadId: "t-completed-secret",
    runId: "run-completed-secret",
    status: "waiting",
  });
});

interface MockProjectionHooks {
  /** Runs once for each batched shell read, with the threads it names. */
  readonly onReadShells?: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>;
  readonly shellOverride?: (threadId: ThreadId) => unknown;
}

const makeProjectionsLayer = (hooks: MockProjectionHooks = {}) =>
  Layer.mock(ProjectionStoreV2)({
    readShellSnapshot: (options) =>
      Effect.gen(function* () {
        const threadIds =
          options?.threadIds ??
          (yield* Effect.die(new Error("AttentionInbox must not scan full shell snapshots")));
        if (hooks.onReadShells !== undefined) yield* hooks.onReadShells(threadIds);
        const shells = threadIds.flatMap((id) => {
          const found =
            hooks.shellOverride === undefined
              ? Object.values(threads).find((candidate) => (candidate as { id: string }).id === id)
              : hooks.shellOverride(id);
          return found === undefined || found === null ? [] : [found];
        });
        return Effect.succeed({ threads: shells, archivedThreads: [] } as never);
      }),
  });

/** No orchestration event arrives; `ws.test.ts` covers those over the real sink. */
const quietSink = Layer.mock(EventSinkV2)({
  supersededTerminalTrace: SupersededTerminalTrace.make(),
  latestSequence: () => Effect.succeed(0),
  stream: () => Stream.never,
});

const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getEnvironmentId: Effect.succeed(environmentId),
});

const memorySqlite = NodeSqliteClient.layer({ filename: ":memory:" });

const withInbox = <A, E>(
  holdsRef: Ref.Ref<ReadonlyArray<GuardHold>>,
  changes: PubSub.PubSub<void>,
  body: (inbox: AttentionInbox["Service"]) => Effect.Effect<A, E, SqlClient.SqlClient>,
  options: {
    readonly projections?: MockProjectionHooks;
    readonly seed?: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
    readonly onListHolds?: () => Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-06T12:10:00.000Z"));
    yield* runMigrations();
    yield* options.seed ?? seedDefaultProjectionRows;
    const holds = Layer.mock(GuardHoldService)({
      list: () =>
        Effect.gen(function* () {
          if (options.onListHolds !== undefined) yield* options.onListHolds();
          return yield* Ref.get(holdsRef);
        }),
      subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
    });
    return yield* Effect.flatMap(AttentionInbox, body).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(holds),
          Layer.provide(makeProjectionsLayer(options.projections)),
          Layer.provide(quietSink),
          Layer.provide(environment),
        ),
      ),
    );
  }).pipe(Effect.provide(memorySqlite));

describe("AttentionInbox snapshot", () => {
  it.effect("lists questions, approvals, secret requests and guard holds, holds first", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([
        hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z"),
      ]);
      const changes = yield* PubSub.sliding<void>(1);
      const shellsRead = yield* Ref.make<ReadonlyArray<ReadonlyArray<ThreadId>>>([]);
      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const snapshot = yield* inbox.snapshot;
            assert.strictEqual(snapshot.environmentId, environmentId);
            assert.deepStrictEqual(
              snapshot.items.map((item) => [item.kind, item.itemId]),
              [
                ["guard_hold", "hold-1"],
                ["tool_approval", "req-approval"],
                ["secret_request", "card-secret"],
                ["user_input", "req-question"],
              ],
            );
            const question = snapshot.items.find((item) => item.kind === "user_input");
            assert.strictEqual(question?.kind === "user_input" ? question.questionCount : -1, 2);
            const secret = snapshot.items.find((item) => item.kind === "secret_request");
            assert.notProperty(secret ?? {}, "requestId");
            assert.notProperty(secret ?? {}, "questionCount");
            const holdItem = snapshot.items[0];
            assert.strictEqual(
              holdItem?.kind === "guard_hold" ? holdItem.threadTitle : "",
              "Thread t-holder",
            );
            const approval = snapshot.items.find((item) => item.kind === "tool_approval");
            assert.strictEqual(
              approval?.kind === "tool_approval" ? approval.summary : "",
              "Run rm -rf build",
            );
            // Quiet, resolved, archived, deleted and completed-run threads are never hydrated, and
            // the rest are hydrated together.
            const hydrated = yield* Ref.get(shellsRead);
            assert.deepStrictEqual(
              hydrated.map((ids) => [...ids].toSorted()),
              [["t-approval", "t-question", "t-secret"]],
            );
          }),
        {
          projections: {
            onReadShells: (threadIds) => Ref.update(shellsRead, (all) => [...all, threadIds]),
          },
        },
      );
    }),
  );

  it.effect(
    "leaves out archived, deleted, and completed-run threads and holds on gone threads",
    () =>
      Effect.gen(function* () {
        const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([
          hold("hold-gone", "t-missing", "2026-12-06T12:09:00.000Z"),
        ]);
        const changes = yield* PubSub.sliding<void>(1);
        yield* withInbox(holdsRef, changes, (inbox) =>
          Effect.gen(function* () {
            const ids = (yield* inbox.snapshot).items.map((item) => item.itemId);
            assert.notInclude(ids, "req-archived");
            assert.notInclude(ids, "req-deleted");
            assert.notInclude(ids, "req-resolved");
            assert.notInclude(ids, "card-completed-secret");
            assert.notInclude(ids, "hold-gone");
          }),
        );
      }),
  );

  it.effect("raises its revision only when the list changes", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const first = yield* inbox.snapshot;
          const again = yield* inbox.snapshot;
          assert.strictEqual(again.revision, first.revision);
          yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
          const changed = yield* inbox.snapshot;
          assert.strictEqual(changed.revision, first.revision + 1);
        }),
      );
    }),
  );

  it.effect("uses indexed SQLite searches without scanning projection tables", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const explain = (query: string, params: ReadonlyArray<string> = []) =>
        sql
          .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params)
          .pipe(Effect.map((plan) => plan.map((row) => row.detail)));
      const full = yield* explain(PENDING_ATTENTION_THREAD_IDS_SQL);
      for (const table of [
        "orchestration_v2_projection_threads",
        "orchestration_v2_projection_runtime_requests",
        "orchestration_v2_projection_runs",
        "orchestration_v2_projection_turn_items",
      ]) {
        assert.isFalse(
          full.some((detail) => detail.includes(`SCAN ${table}`)),
          `Expected indexed search for ${table}, got plan:\n${full.join("\n")}`,
        );
      }
      // The reads an event causes start from the named rows and find everything else by key.
      for (const [query, params] of [
        [PENDING_ATTENTION_AMONG_THREADS_SQL, ["[]", "[]"]],
        [REQUEST_DETAILS_SQL, ["[]"]],
        [SECRET_CARDS_SQL, ["[]"]],
      ] as const) {
        const scans = (yield* explain(query, params)).filter((detail) => detail.startsWith("SCAN"));
        assert.deepStrictEqual(
          scans.filter((detail) => !/^SCAN (json_each|asked|c)\b/.test(detail)),
          [],
        );
      }
    }).pipe(Effect.provide(memorySqlite)),
  );

  it.effect("singleflights concurrent reads and stamps readAt after the read completes", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      const readCount = yield* Ref.make(0);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const first = yield* Effect.forkChild(inbox.snapshot);
            yield* Deferred.await(entered);
            // Two concurrent callers wait for the read already in flight and share it.
            const second = yield* Effect.forkChild(inbox.snapshot);
            const third = yield* Effect.forkChild(inbox.snapshot);
            yield* Effect.yieldNow;
            assert.strictEqual(yield* Ref.get(readCount), 1);

            // Advance past THREAD_READ_MIN_AGE_MILLIS (1500ms) while the read is still in flight.
            yield* TestClock.adjust("2 seconds");
            yield* Deferred.succeed(release, undefined);

            const results = yield* Effect.all([
              Fiber.join(first),
              Fiber.join(second),
              Fiber.join(third),
            ]);
            assert.strictEqual(yield* Ref.get(readCount), 1);
            for (const snap of results) {
              assert.deepStrictEqual(
                snap.items.map((item) => item.itemId),
                ["req-question"],
              );
            }

            // 500ms after completion is still fresh because readAt is stamped post-read.
            yield* TestClock.adjust("500 millis");
            yield* inbox.snapshot;
            assert.strictEqual(yield* Ref.get(readCount), 1);

            // Once 1500ms pass after completion, the next call refreshes once.
            yield* TestClock.adjust("1100 millis");
            yield* inbox.snapshot;
            assert.strictEqual(yield* Ref.get(readCount), 2);
          }),
        {
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* insertThread(sql, "t-question");
            yield* insertRuntimeRequest(sql, {
              id: "req-question",
              threadId: "t-question",
              kind: "user_input",
              status: "pending",
              createdAt: "2026-12-06T12:05:00.000Z",
            });
          }),
          projections: {
            onReadShells: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(readCount, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
              }),
          },
        },
      );
    }),
  );

  it.effect("recovers cleanly when an in-flight singleflight leader is interrupted", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      const readCount = yield* Ref.make(0);
      const entered = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();

      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const leader = yield* Effect.forkChild(inbox.snapshot);
            yield* Deferred.await(entered);
            const joiner = yield* Effect.forkChild(inbox.snapshot);
            yield* Effect.yieldNow;

            yield* Fiber.interrupt(leader);
            const recovered = yield* Fiber.join(joiner);
            assert.strictEqual(yield* Ref.get(readCount), 2);
            assert.deepStrictEqual(
              recovered.items.map((item) => item.itemId),
              ["req-question"],
            );
          }),
        {
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* insertThread(sql, "t-question");
            yield* insertRuntimeRequest(sql, {
              id: "req-question",
              threadId: "t-question",
              kind: "user_input",
              status: "pending",
              createdAt: "2026-12-06T12:05:00.000Z",
            });
          }),
          projections: {
            onReadShells: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(readCount, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(never);
                }
              }),
          },
        },
      );
    }),
  );

  it.effect("reads no request details for a thread that stopped asking", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      const { queries, trace } = traceSqlRouting();

      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const snap = yield* trace(inbox.snapshot);
            assert.deepStrictEqual(snap.items, []);
            assert.isAbove(queries.length, 0);
            assert.isFalse(queries.some(({ query }) => query === REQUEST_DETAILS_SQL));
          }),
        {
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (let i = 0; i < 20; i += 1) {
              yield* insertThread(sql, `t-quiet-${i}`);
            }
            // A candidate whose request resolved before its shell was read.
            yield* insertThread(sql, "t-stale");
            yield* insertRuntimeRequest(sql, {
              id: "req-stale",
              threadId: "t-stale",
              kind: "user_input",
              status: "pending",
              createdAt: "2026-12-06T12:05:00.000Z",
            });
          }),
          projections: {
            shellOverride: (threadId) => shell(threadId, null),
          },
        },
      );
    }),
  );
});

describe("AttentionInbox events", () => {
  it.effect("sends a snapshot, then an upsert when a hold arrives and a remove when it ends", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const collected = yield* inbox.events.pipe(
            Stream.take(3),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
          yield* PubSub.publish(changes, undefined);
          yield* TestClock.adjust("3 seconds");
          yield* Ref.set(holdsRef, []);
          yield* PubSub.publish(changes, undefined);
          yield* TestClock.adjust("3 seconds");
          const events: ReadonlyArray<AttentionInboxEvent> = yield* Fiber.join(collected);
          assert.deepStrictEqual(
            events.map((event) => event.type),
            ["snapshot", "upsert", "remove"],
          );
          const upsert = events[1];
          assert.strictEqual(upsert?.type === "upsert" ? upsert.item.kind : "", "guard_hold");
          const remove = events[2];
          assert.deepStrictEqual(remove?.type === "remove" ? remove.key : undefined, {
            environmentId,
            kind: "guard_hold",
            itemId: "hold-1",
          });
        }),
      );
    }),
  );

  it.effect("runs live refreshes at background read priority", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      const priorities = yield* Ref.make<ReadonlyArray<SqliteReadPriority>>([]);

      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const sub = yield* inbox.events.pipe(
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* TestClock.adjust("1 second");
            // Opening snapshot ran at interactive priority.
            assert.deepStrictEqual(yield* Ref.get(priorities), ["interactive"]);
            // A change makes the live refresh read again.
            yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
            yield* PubSub.publish(changes, undefined);
            yield* TestClock.adjust("2 seconds");
            yield* Fiber.join(sub);
            const observed = yield* Ref.get(priorities);
            assert.strictEqual(observed[0], "interactive");
            assert.include(observed.slice(1), "background");
            assert.isTrue(observed.slice(1).every((priority) => priority === "background"));
          }),
        {
          onListHolds: () =>
            Effect.gen(function* () {
              const priority = yield* ReadPriority;
              yield* Ref.update(priorities, (all) => [...all, priority]);
            }),
        },
      );
    }),
  );
});

describe("guarded inbox read", () => {
  const unavailable = new AttentionInboxError({ code: "storage_unavailable" });

  it("pauses longer after each troubled read, up to 15 seconds", () => {
    assert.deepStrictEqual(
      [1, 2, 3, 4, 50].map(refreshDelayMillis),
      [4_000, 8_000, 15_000, 15_000, 15_000],
    );
  });

  it.effect("stops waiting for a slow read without starting a second one, and uses it late", () =>
    Effect.gen(function* () {
      let starts = 0;
      const release = yield* Deferred.make<string>();
      const get = yield* makeGuardedRead({
        name: "test",
        minAgeMillis: 0,
        // A started SQLite statement ignores interruption, so this one does too.
        read: Effect.suspend(() => {
          starts += 1;
          if (starts === 1) return Effect.succeed("first");
          return starts === 2
            ? Effect.uninterruptible(Deferred.await(release))
            : Effect.succeed("new");
        }),
      });
      assert.strictEqual(yield* get("explicit"), "first");

      const periodic = yield* Effect.forkChild(get("periodic"));
      const explicit = yield* Effect.forkChild(Effect.flip(get("explicit")));
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Fiber.join(periodic), "first");
      assert.strictEqual((yield* Fiber.join(explicit)).code, "storage_unavailable");

      // Overdue: routine and change refreshes return at once, and an explicit read joins it.
      assert.strictEqual(yield* get("periodic"), "first");
      assert.strictEqual(yield* get("changed"), "first");
      const joined = yield* Effect.forkChild(get("explicit"));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(starts, 2);

      yield* Deferred.succeed(release, "late");
      assert.strictEqual(yield* Fiber.join(joined), "late");
      assert.strictEqual(yield* get("periodic"), "late");
      assert.strictEqual(starts, 2);
      yield* TestClock.adjust("4 seconds");
      assert.strictEqual(yield* get("periodic"), "new");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its place when the caller leaves a read that cannot be stopped", () =>
    Effect.gen(function* () {
      let starts = 0;
      const release = yield* Deferred.make<void>();
      const get = yield* makeGuardedRead({
        name: "test",
        minAgeMillis: 0,
        read: Effect.suspend(() => {
          starts += 1;
          return starts === 1
            ? Effect.uninterruptible(Deferred.await(release)).pipe(
                Effect.andThen(Effect.yieldNow),
                Effect.as("abandoned"),
              )
            : Effect.succeed("fresh");
        }),
      });
      const leader = yield* Effect.forkChild(get("explicit"));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(leader);
      const next = yield* Effect.forkChild(get("explicit"));
      yield* Effect.yieldNow;
      assert.strictEqual(starts, 1);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(yield* Fiber.join(next), "fresh");
      assert.strictEqual(starts, 2);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "pauses after a slow read is interrupted", seconds: 3, paused: true },
    { name: "does not pause after a quick read is interrupted", seconds: 0, paused: false },
  ])("$name", ({ seconds, paused }) =>
    Effect.gen(function* () {
      let starts = 0;
      const get = yield* makeGuardedRead({
        name: "test",
        minAgeMillis: 0,
        read: Effect.suspend(() => {
          starts += 1;
          return starts === 2 ? Effect.never : Effect.succeed(`read ${starts}`);
        }),
      });
      yield* get("explicit");
      const leader = yield* Effect.forkChild(get("explicit"));
      yield* TestClock.adjust(`${seconds} seconds`);
      yield* Fiber.interrupt(leader);
      yield* Effect.yieldNow;
      assert.strictEqual(yield* get("periodic"), paused ? "read 1" : "read 3");
    }).pipe(Effect.scoped),
  );

  it.effect("spaces out refreshes while reads fail, lets a request through, and recovers", () =>
    Effect.gen(function* () {
      let failing = false;
      const startedAt: Array<number> = [];
      const get = yield* makeGuardedRead({
        name: "test",
        minAgeMillis: 0,
        read: Effect.gen(function* () {
          startedAt.push(yield* Clock.currentTimeMillis);
          if (failing) return yield* unavailable;
          return "value";
        }),
      });
      const refreshFor = Effect.fnUntraced(function* (seconds: number) {
        startedAt.length = 0;
        const from = yield* Clock.currentTimeMillis;
        for (let second = 0; second < seconds; second += 1) {
          assert.strictEqual(yield* get("periodic"), "value");
          yield* TestClock.adjust("1 second");
        }
        return startedAt.map((time) => (time - from) / 1_000);
      });
      yield* get("explicit");
      failing = true;
      assert.deepStrictEqual(yield* refreshFor(45), [0, 4, 12, 27, 42]);

      // Fifteen seconds of pause are running, and a request or a known change still reads.
      startedAt.length = 0;
      yield* Effect.flip(get("explicit"));
      assert.strictEqual(yield* get("changed"), "value");
      assert.strictEqual(startedAt.length, 2);

      failing = false;
      yield* get("explicit");
      assert.deepStrictEqual(yield* refreshFor(3), [0, 1, 2]);
    }).pipe(Effect.scoped),
  );
});

describe("AttentionInbox subscription in trouble", () => {
  const seedQuestion = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertThread(sql, "t-question");
    yield* insertThread(sql, "t-holder");
    yield* insertRuntimeRequest(sql, {
      id: "req-question",
      threadId: "t-question",
      kind: "user_input",
      status: "pending",
      createdAt: "2026-12-06T12:05:00.000Z",
    });
  });

  it.effect("stays open while reads fail and shows a new approval after they recover", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      let failing = false;
      let second = false;
      const failedAt: Array<number> = [];
      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const events: Array<AttentionInboxEvent> = [];
            const subscription = yield* inbox.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event))),
              Effect.forkChild,
            );
            yield* TestClock.adjust("1 second");
            assert.strictEqual(events.length, 1);
            failing = true;
            yield* TestClock.adjust("1 minute");
            assert.strictEqual(events.length, 1);
            assert.isUndefined(subscription.pollUnsafe());

            // Requests cannot be read, and a guard hold still arrives at once.
            yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
            yield* PubSub.publish(changes, undefined);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(events.length, 2);

            // The minute's read keeps being tried, and pauses 4, 8, then 15 seconds.
            yield* TestClock.adjust("45 seconds");
            const pauses = failedAt.slice(1).map((time, index) => time - failedAt[index]!);
            assert.deepStrictEqual(
              pauses.map((pause) => Math.floor(pause / 1_000)),
              [4, 8, 15, 15],
            );
            assert.strictEqual(events.length, 2);
            assert.isUndefined(subscription.pollUnsafe());

            failing = false;
            const sql = yield* SqlClient.SqlClient;
            yield* insertRuntimeRequest(sql, {
              id: "req-question-2",
              threadId: "t-question",
              kind: "user_input",
              status: "pending",
              createdAt: "2026-12-06T12:05:00.000Z",
            });
            second = true;
            yield* TestClock.adjust("17 seconds");
            const last = events.at(-1);
            assert.strictEqual(last?.type === "upsert" ? last.item.itemId : "", "req-question-2");
            yield* Fiber.interrupt(subscription);
          }),
        {
          seed: seedQuestion,
          projections: {
            onReadShells: () =>
              Effect.gen(function* () {
                if (!failing) return;
                failedAt.push(yield* Clock.currentTimeMillis);
                return yield* Effect.die("database is busy");
              }),
            shellOverride: (threadId) =>
              threadId === "t-question"
                ? shell("t-question", second ? "req-question-2" : "req-question")
                : threads.holder,
          },
        },
      );
    }),
  );

  it.effect("opens once reads recover instead of ending the subscription", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      let reads = 0;
      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const opening = yield* inbox.events.pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* TestClock.adjust("20 seconds");
            const [event] = yield* Fiber.join(opening);
            assert.deepStrictEqual(
              event?.type === "snapshot" ? event.snapshot.items.map((item) => item.itemId) : [],
              ["req-question"],
            );
            assert.strictEqual(reads, 3);
          }),
        {
          seed: seedQuestion,
          projections: {
            onReadShells: () =>
              Effect.suspend(() => {
                reads += 1;
                return reads < 3 ? Effect.die("database is busy") : Effect.void;
              }),
          },
        },
      );
    }),
  );
});

describe("AttentionInbox long request identifiers", () => {
  // Delegated-task runtime request IDs of about 700 characters occur in practice; the published
  // contract bounds `itemId` at 256, and older clients decode with that bound.
  const longRequestId = `delegated-task:v1:${"a1b2c3d4".repeat(90)}`;
  const longApprovalId = `delegated-task:v1:approval:${"e5f6a7b8".repeat(40)}`;
  const longCardId = `card-long-${"c9d0".repeat(80)}`;
  const longShells: Record<string, unknown> = {
    "t-long": shell("t-long", longRequestId, "2026-12-06T12:03:00.000Z"),
    "t-long-approval": shell("t-long-approval", longApprovalId, "2026-12-06T12:04:00.000Z"),
    "t-long-secret": shell("t-long-secret", longCardId, "2026-12-06T12:06:00.000Z"),
    "t-question": threads.question,
  };
  const encodeEvent = Schema.encodeUnknownExit(AttentionInboxEvent);

  const seedLong = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of Object.keys(longShells)) yield* insertThread(sql, id);
    yield* insertRuntimeRequest(sql, {
      id: "req-question",
      threadId: "t-question",
      kind: "user_input",
      status: "pending",
      createdAt: "2026-12-06T12:05:00.000Z",
    });
    yield* insertRuntimeRequest(sql, {
      id: longRequestId,
      threadId: "t-long",
      kind: "user_input",
      status: "pending",
      createdAt: "2026-12-06T12:03:00.000Z",
    });
    yield* insertRuntimeRequest(sql, {
      id: longApprovalId,
      threadId: "t-long-approval",
      kind: "command",
      status: "pending",
      createdAt: "2026-12-06T12:04:00.000Z",
    });
    yield* insertRun(sql, {
      runId: "run-long-secret",
      threadId: "t-long-secret",
      status: "waiting",
    });
    yield* insertSecretTurnItem(sql, {
      itemId: longCardId,
      threadId: "t-long-secret",
      runId: "run-long-secret",
      status: "waiting",
    });
  });

  it.effect("keeps the subscription encodable and the normal request intact", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const opening = yield* inbox.events.pipe(Stream.take(1), Stream.runCollect);
            const event = opening[0];
            assert.strictEqual(event?.type, "snapshot");
            const exit = encodeEvent(event);
            assert.isTrue(exit._tag === "Success", String(exit));

            const items = event?.type === "snapshot" ? event.snapshot.items : [];
            for (const item of items) assert.isAtMost(item.itemId.length, 256);

            const normal = items.find((item) => item.threadId === "t-question");
            assert.deepStrictEqual(
              normal?.kind === "user_input" ? [normal.itemId, normal.requestId] : undefined,
              ["req-question", "req-question"],
            );
            // The full identifiers the client answers with still round-trip.
            const long = items.find((item) => item.threadId === "t-long");
            assert.strictEqual(long?.kind === "user_input" ? long.requestId : "", longRequestId);
            const approval = items.find((item) => item.threadId === "t-long-approval");
            assert.strictEqual(
              approval?.kind === "tool_approval" ? approval.requestId : "",
              longApprovalId,
            );
            const secret = items.find((item) => item.threadId === "t-long-secret");
            assert.strictEqual(
              secret?.kind === "secret_request" ? secret.turnItemId : "",
              longCardId,
            );
            // A bounded item ID is stable across reads, so the diff does not churn.
            const again = yield* inbox.snapshot;
            assert.deepStrictEqual(
              again.items.map((item) => item.itemId),
              items.map((item) => item.itemId),
            );
            assert.strictEqual(
              again.revision,
              event?.type === "snapshot" ? event.snapshot.revision : -1,
            );
          }),
        {
          seed: seedLong,
          projections: { shellOverride: (threadId) => longShells[threadId] ?? null },
        },
      );
    }),
  );

  it("bounds an item ID deterministically and leaves a short one as it is", () => {
    assert.strictEqual(boundedAttentionInboxItemId("req-question"), "req-question");
    const atLimit = "r".repeat(256);
    assert.strictEqual(boundedAttentionInboxItemId(atLimit), atLimit);
    const bounded = boundedAttentionInboxItemId(longRequestId);
    assert.strictEqual(bounded.length, 256);
    assert.strictEqual(bounded, boundedAttentionInboxItemId(longRequestId));
    assert.isTrue(bounded.startsWith("delegated-task:v1:"));
    assert.match(bounded, /~sha256:[0-9a-f]{64}$/);
    // Two IDs that share the kept prefix still get different item IDs.
    const sibling = `${longRequestId.slice(0, -1)}z`;
    assert.notStrictEqual(boundedAttentionInboxItemId(sibling), bounded);
  });

  it.effect("keeps serving the list when one item breaks the contract", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      const broken = { ...(threads.approval as object), projectId: " " };
      yield* withInbox(
        holdsRef,
        changes,
        (inbox) =>
          Effect.gen(function* () {
            const opening = yield* inbox.events.pipe(Stream.take(1), Stream.runCollect);
            const event = opening[0];
            assert.isTrue(encodeEvent(event)._tag === "Success");
            assert.deepStrictEqual(
              event?.type === "snapshot" ? event.snapshot.items.map((item) => item.itemId) : [],
              ["card-secret", "req-question"],
            );
          }),
        {
          projections: {
            shellOverride: (threadId) =>
              threadId === "t-approval"
                ? broken
                : (Object.values(threads).find(
                    (candidate) => (candidate as { id: string }).id === threadId,
                  ) ?? null),
          },
        },
      );
    }),
  );

  it("drops only the item that cannot be encoded", () => {
    const good = {
      environmentId,
      itemId: "req-ok",
      threadId: ThreadId.make("t-ok"),
      threadTitle: "OK",
      projectId,
      createdAt: "2026-12-06T12:00:00.000Z",
      kind: "user_input",
      requestId: "req-ok",
      questionCount: 1,
    } as unknown as AttentionInboxItem;
    const bad = { ...good, itemId: longRequestId } as AttentionInboxItem;
    const { encodable, rejected } = partitionEncodableAttentionInboxItems([bad, good]);
    assert.deepStrictEqual(encodable, [good]);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0]?.item, bad);
    assert.include(rejected[0]?.reason ?? "", "256");
  });
});

describe("attention inbox ordering and diff", () => {
  const base = { environmentId, threadId: ThreadId.make("t"), threadTitle: "T", projectId };
  const item = (kind: AttentionInboxItem["kind"], itemId: string, createdAt: string) =>
    ({
      ...base,
      kind,
      itemId,
      createdAt,
      requestId: itemId,
      questionCount: 0,
    }) as unknown as AttentionInboxItem;

  it("puts guard holds first, then oldest first, then by ID", () => {
    const items = [
      item("user_input", "b", "2026-12-06T12:00:00.000Z"),
      item("user_input", "a", "2026-12-06T12:00:00.000Z"),
      item("guard_hold", "z", "2026-12-06T12:09:00.000Z"),
      item("user_input", "c", "2026-12-06T11:00:00.000Z"),
    ];
    assert.deepStrictEqual(
      items.toSorted(compareAttentionInboxItems).map((entry) => entry.itemId),
      ["z", "c", "a", "b"],
    );
  });

  it("emits removes for gone items and upserts for new or changed ones only", () => {
    const kept = item("user_input", "kept", "2026-12-06T12:00:00.000Z");
    const gone = item("user_input", "gone", "2026-12-06T12:00:00.000Z");
    const added = item("user_input", "added", "2026-12-06T12:01:00.000Z");
    const changed = { ...kept, threadTitle: "Renamed" } as AttentionInboxItem;
    assert.deepStrictEqual(
      diffAttentionInbox([kept, gone], [kept, added], 5).map((event) => event.type),
      ["remove", "upsert"],
    );
    assert.deepStrictEqual(
      diffAttentionInbox([kept], [changed], 6).map((event) => event.type),
      ["upsert"],
    );
    assert.deepStrictEqual(diffAttentionInbox([kept], [kept], 7), []);
  });
});
