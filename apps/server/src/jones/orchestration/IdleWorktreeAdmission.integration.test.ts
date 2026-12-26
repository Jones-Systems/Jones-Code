import { describe, assert, it } from "@effect/vitest";
import { CommandId, EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import { dispatchFailure } from "../../mcp/threadAccess.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { Intent } from "./IdleWorktreeAdmission.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import migration from "../persistence/Migrations/135_JonesIdleWorktreeAdmission.ts";
import { IdleWorktreeAdmissionError, makeIdleWorktreeAdmission } from "./IdleWorktreeAdmission.ts";

const database = SqlitePersistence.layerMemory;
const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(Layer.provide(database));
const layer = Layer.mergeAll(
  database,
  stores,
  Receipts.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(Layer.merge(stores, database))),
);
const now = DateTime.makeUnsafe("2026-10-29T00:00:00.000Z");
const threadId = ThreadId.make("idle-atomic-thread");
const commandId = CommandId.make("idle-atomic-create");
const intent: Intent = {
  threadId,
  commandId,
  claimType: "thread.create",
  requestKey: "new-worktree-without-message",
  generation: "preparation-1",
};
const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: threadId,
  projectId: "project",
  title: "Idle worktree",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "requested" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});
const claim = {
  commandId,
  threadId,
  commandType: "thread.create",
  acceptedAt: now,
  idleWorktreeAdmission: intent,
  events: [
    {
      id: EventId.make("idle-atomic-event"),
      type: "thread.created" as const,
      threadId,
      occurredAt: now,
      payload: thread,
    },
  ],
  effects: [],
};

it.effect(
  "publishes thread creation only after its hold and accepted receipt commit together",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      const observer = yield* sink.stream({ threadId }).pipe(
        Stream.filter(({ event }) => event.type === "thread.created"),
        Stream.mapEffect(() => sink.idleWorktreeAdmission!.readRecorded(threadId)),
        Stream.runHead,
        Effect.forkChild,
      );
      const accepted = yield* sink.commitCommand(claim);
      const observed = yield* Fiber.join(observer);
      assert.isTrue(accepted.committed);
      assert.isTrue(Option.isSome(observed));
      if (Option.isSome(observed)) assert.equal(observed.value?.phase, "pending");
      assert.equal(
        (yield* receipts.getByCommandId(commandId)).pipe(Option.getOrThrow).status,
        "accepted",
      );
      const replay = yield* sink.commitCommand({
        ...claim,
        idleWorktreeAdmission: { ...intent, generation: "retry-generation" },
      });
      assert.isFalse(replay.committed);
      assert.equal(
        (yield* sink.idleWorktreeAdmission!.read(threadId))?.generation,
        intent.generation,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("rolls back the thread, event and receipt when idle intent cannot commit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const receipts = yield* Receipts.CommandReceiptStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* sink
      .commitCommand({
        ...claim,
        idleWorktreeAdmission: { ...intent, commandId: CommandId.make("wrong-claim") },
      })
      .pipe(Effect.flip);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
    assert.isEmpty(
      yield* sql`SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`,
    );
    assert.isEmpty(
      yield* sink.readByCommandId({ commandId }).pipe(
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      ),
    );
    assert.isNull(yield* sink.idleWorktreeAdmission!.read(threadId));
  }).pipe(Effect.provide(layer)),
);

it.effect("records an expected-empty claim hold in the same metadata transaction", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.commitCommand({ ...claim, idleWorktreeAdmission: undefined });
    const updateId = CommandId.make("idle-claim-existing-draft");
    yield* sink.commitCommand({
      ...claim,
      commandId: updateId,
      commandType: "thread.metadata.update",
      idleWorktreeAdmission: {
        ...intent,
        commandId: updateId,
        claimType: "thread.metadata.update",
      },
      events: [
        {
          ...claim.events[0]!,
          id: EventId.make("idle-claim-existing-event"),
          type: "thread.metadata-updated",
        },
      ],
    });
    assert.equal((yield* sink.idleWorktreeAdmission!.read(threadId))?.commandId, updateId);
  }).pipe(Effect.provide(layer)),
);

it.effect("an idle hold does not block an upstream thread delete", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* sink.commitCommand(claim);
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    assert.isNull(yield* sink.idleWorktreeAdmission!.read(threadId));
    assert.lengthOf(
      yield* sql`SELECT * FROM jones_idle_worktree_admission WHERE thread_id = ${threadId}`,
      1,
    );
  }).pipe(Effect.provide(layer)),
);

describe("idle worktree admission store", () => {
  const memory = NodeSqliteClient.layer({ filename: ":memory:" });
  const intent: Intent = {
    threadId: ThreadId.make("idle"),
    commandId: CommandId.make("launch-idle"),
    requestKey: "requested-worktree",
    generation: "generation-1",
    claimType: "thread.create",
  };
  const fixture = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migration;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads
    (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, deleted_at TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('idle', '{"worktreePath":null}', NULL)`;
    const store = makeIdleWorktreeAdmission(sql);
    yield* store.accept({
      intent,
      commandId: intent.commandId,
      threadId: intent.threadId,
      commandType: intent.claimType,
      events: [{ type: "thread.created", threadId: intent.threadId }],
    });
    const workspace = sql`UPDATE orchestration_v2_projection_threads
    SET payload_json = '{"worktreePath":"/worktrees/idle"}' WHERE thread_id = 'idle'`;
    return { sql, store, workspace };
  });

  it.effect("requires committed workspace metadata and the exact generation before readiness", () =>
    Effect.gen(function* () {
      const { store, workspace } = yield* fixture;
      yield* store.issueWorktree(intent);
      assert.equal(
        (yield* store.recordWorkspace(intent, "/worktrees/idle").pipe(Effect.flip)).reason,
        "identity_conflict",
      );
      assert.equal((yield* store.readRecorded(intent.threadId))?.phase, "worktree_issued");
      yield* workspace;
      yield* store.recordWorkspace(intent, "/worktrees/idle");
      yield* store.issueSetup(intent);
      assert.equal((yield* store.release(intent).pipe(Effect.flip)).reason, "unresolved");
      yield* store.prepareRelease(intent, "/worktrees/idle");
      assert.isFalse(yield* store.cleanupAllowed(intent));
      yield* store.release(intent);
      yield* store.release(intent);
      yield* store.markUnresolved(intent);
      assert.equal((yield* store.read(intent.threadId))?.phase, "ready");
      assert.isFalse(yield* store.cleanupAllowed(intent));
    }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "keeps issued outcomes held across reconstruction and replays only completed preparation",
    () =>
      Effect.gen(function* () {
        const { sql, store, workspace } = yield* fixture;
        yield* store.issueWorktree(intent);
        const restarted = makeIdleWorktreeAdmission(sql);
        assert.equal((yield* restarted.read(intent.threadId))?.phase, "unresolved");
        assert.equal((yield* restarted.readRecorded(intent.threadId))?.phase, "worktree_issued");
        assert.equal(
          (yield* restarted.issueWorktree(intent).pipe(Effect.flip)).reason,
          "unresolved",
        );
        yield* workspace;
        yield* store.recordWorkspace(intent, "/worktrees/idle");
        yield* store.prepareRelease(intent, "/worktrees/idle");
        yield* restarted.release(intent);
        assert.equal((yield* restarted.read(intent.threadId))?.phase, "ready");
      }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "stale generations cannot release, recover cleanup ownership, or mark a ready checkout unresolved",
    () =>
      Effect.gen(function* () {
        const { store, workspace } = yield* fixture;
        yield* store.issueWorktree(intent);
        yield* workspace;
        yield* store.recordWorkspace(intent, "/worktrees/idle");
        yield* store.prepareRelease(intent, "/worktrees/idle");
        const stale = { ...intent, generation: "old-generation" };
        assert.equal((yield* store.release(stale).pipe(Effect.flip)).reason, "identity_conflict");
        assert.equal(
          (yield* store.markUnresolved(stale).pipe(Effect.flip)).reason,
          "identity_conflict",
        );
        assert.isFalse(yield* store.cleanupAllowed(stale));
        assert.isFalse(yield* store.cleanupAllowed(intent));
        assert.equal((yield* store.readRecorded(intent.threadId))?.phase, "prepared");
        yield* store.release(intent);
        yield* store.markUnresolved(intent);
        assert.equal((yield* store.read(intent.threadId))?.phase, "ready");
      }).pipe(Effect.provide(memory)),
  );

  it.effect("offers a retry only while the exact worktree preparation is active", () =>
    Effect.gen(function* () {
      const { sql, store, workspace } = yield* fixture;
      const admission = makeIdleWorktreeAdmission(sql);
      const message = admission.read(intent.threadId).pipe(
        Effect.map((hold) => {
          assert.isNotNull(hold);
          const cause = new IdleWorktreeAdmissionError({
            threadId: intent.threadId,
            reason: hold?.phase === "unresolved" ? "unresolved" : "preparing",
          });
          return dispatchFailure(
            new OrchestratorDispatchError({
              commandId: intent.commandId,
              commandType: "message.dispatch",
              cause,
            }),
          ).message;
        }),
      );
      assert.match(yield* message, /setup did not finish\. Start a new thread/);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* store.trackPreparation(intent);
          assert.match(yield* message, /still being prepared/);
          yield* store.issueWorktree(intent);
          yield* workspace;
          yield* store.recordWorkspace(intent, "/worktrees/idle");
          yield* store.issueSetup(intent);
          yield* store.markUnresolved(intent);
          assert.match(yield* message, /setup did not finish\. Start a new thread/);
        }),
      );
      assert.equal((yield* admission.read(intent.threadId))?.worktreePath, "/worktrees/idle");
      assert.isFalse(yield* store.cleanupAllowed(intent));
    }).pipe(Effect.provide(memory)),
  );

  it.effect("treats deleted upstream threads and unmarked null worktrees as absent", () =>
    Effect.gen(function* () {
      const { sql, store } = yield* fixture;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('unmarked', '{"worktreePath":null}', NULL)`;
      assert.isNull(yield* store.read(ThreadId.make("unmarked")));
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'idle'`;
      assert.isNull(yield* store.read(intent.threadId));
      assert.isFalse(yield* store.cleanupAllowed(intent));
      assert.lengthOf(yield* sql`SELECT * FROM jones_idle_worktree_admission`, 1);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("rolls preparation state back with its owning transaction", () =>
    Effect.gen(function* () {
      const { sql, store } = yield* fixture;
      const result = yield* store
        .issueWorktree(intent)
        .pipe(Effect.andThen(Effect.fail("rollback")), sql.withTransaction, Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.equal((yield* store.readRecorded(intent.threadId))?.phase, "pending");
    }).pipe(Effect.provide(memory)),
  );
});
