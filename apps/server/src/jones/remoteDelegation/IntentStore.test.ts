import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import createIntents from "../persistence/Migrations/117_JonesRemoteDelegationIntents.ts";
import indexTasks from "../persistence/Migrations/198_JonesRemoteDelegationTaskIndex.ts";
import indexKeys from "../persistence/Migrations/205_JonesRemoteDelegationKeyIndexes.ts";
import * as Store from "./IntentStore.ts";
import type { LinkedMessageOrigin } from "../peerTransport/LinkedMessageOrigin.ts";
import { commandId, envelope, layer } from "./RemoteDelegation.testkit.ts";
import { canonicalJson } from "./shared.ts";

it.effect("persists the exact intent before dispatch and recovers it through a new store", () =>
  Effect.gen(function* () {
    const createdAt = "2026-10-26T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(createdAt));
    const first = yield* Store.make;
    const request = { task: "Inspect fixture", target: { environmentId: "destination" } };
    const prepared = yield* first.prepare(commandId, request, envelope);
    const sql = yield* SqlClient.SqlClient;
    const [stored] = yield* sql<{ readonly created_at: string }>`
      SELECT created_at FROM jones_remote_delegation_intents WHERE command_id = ${commandId}
    `;
    assert.equal(stored?.created_at, createdAt);
    assert.equal(prepared.createdAt, stored?.created_at);
    yield* TestClock.adjust("1 hour");
    const restarted = yield* Store.make;
    const pending = yield* restarted.pending;
    assert.equal(pending.length, 1);
    assert.deepEqual(pending[0]?.envelope, envelope);
    assert.equal(pending[0]?.launchStarted, false);
    assert.equal(pending[0]?.taskId, null);
    assert.equal(pending[0]?.createdAt, createdAt);
    assert.equal((yield* restarted.get(commandId))?.createdAt, createdAt);
    assert.equal((yield* restarted.find(commandId, request))?.createdAt, createdAt);
    assert.equal((yield* restarted.prepare(commandId, request, envelope)).createdAt, createdAt);
    yield* restarted.reserved(commandId, NodeId.make("reserved:task"));
    assert.equal((yield* restarted.byTask(NodeId.make("reserved:task")))?.createdAt, createdAt);
    yield* sql`UPDATE jones_remote_delegation_intents SET launch_started = 1 WHERE command_id = ${commandId}`;
    assert.equal((yield* first.get(commandId))?.launchStarted, true);
    assert.equal((yield* first.get(commandId))?.taskId, "reserved:task");
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects same-key changed content while canonical object ordering replays", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(
      commandId,
      { task: "Inspect fixture", target: { environmentId: "destination" } },
      envelope,
    );
    const replay = yield* store.find(commandId, {
      target: { environmentId: "destination" },
      task: "Inspect fixture",
    });
    assert.deepEqual(replay?.envelope, envelope);
    const conflict = yield* store
      .find(commandId, { task: "Delete fixture", target: { environmentId: "destination" } })
      .pipe(Effect.result);
    assert.equal(conflict._tag, "Failure");
    if (conflict._tag === "Failure") assert.equal(conflict.failure.code, "invalid_request");
    assert.equal((yield* store.pending).length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("cannot change the persisted namespace, link or payload after reservation", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(commandId, { task: "Inspect fixture" }, envelope);
    const sql = yield* SqlClient.SqlClient;
    const changed =
      yield* sql`UPDATE jones_remote_delegation_intents SET envelope_json = '{}' WHERE command_id = ${commandId}`.pipe(
        Effect.result,
      );
    assert.equal(changed._tag, "Failure");
    assert.deepEqual((yield* store.get(commandId))?.envelope, envelope);
  }).pipe(Effect.provide(layer)),
);

it.effect("preserves legacy supervision fingerprints and distinguishes explicit opt-ins", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const request = { task: "Inspect fixture", runtimeMode: "approval-required" };
    yield* store.prepare(commandId, request, envelope);
    assert.isDefined(yield* store.find(commandId, request));
    assert.isDefined(
      yield* store.find(commandId, {
        ...request,
        supervisionRequestedByUser: undefined,
      }),
    );
    for (const supervisionRequestedByUser of [false, true]) {
      const changed = yield* store
        .find(commandId, {
          ...request,
          supervisionRequestedByUser,
        })
        .pipe(Effect.result);
      assert.equal(changed._tag, "Failure");
      if (changed._tag === "Failure") {
        assert.equal(changed.failure.code, "invalid_request");
        assert.include(changed.failure.message, "already used with a different request");
      }
    }
    assert.equal((yield* store.pending).length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("replays an explicitly supervised intent with the same flag", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const request = { task: "Inspect fixture", supervisionRequestedByUser: true };
    yield* store.prepare(commandId, request, envelope);
    assert.deepEqual((yield* store.find(commandId, request))?.envelope, envelope);
  }).pipe(Effect.provide(layer)),
);

const launched = {
  threadId: ThreadId.make("remote:child"),
  runId: RunId.make("remote:run"),
  status: "running",
  modelSelection: envelope.launch.modelSelection,
  projectId: ProjectId.make("project:destination"),
} as Store.LaunchResult;
const admission = { id: "held-1", bindingDigest: "a".repeat(64), status: "held" } as const;

const insertRaw = (
  id: string,
  status: "pending" | "recorded" | "stopped" | "denied",
  createdAt: string,
  envelopeJson = "{}",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO jones_remote_delegation_intents
      (command_id, request_json, envelope_json, status, created_at)
      VALUES (${id}, '{}', ${envelopeJson}, ${status}, ${createdAt})`;
  });
const remaining = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly command_id: string }>`
    SELECT command_id FROM jones_remote_delegation_intents ORDER BY command_id`;
  return rows.map((row) => row.command_id);
});

it.effect("round-trips the launch result and admission through schema-validated reads", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(commandId, { task: "Inspect fixture" }, envelope);
    yield* store.launched(commandId, launched);
    yield* store.admission(commandId, admission);
    const read = yield* store.get(commandId);
    assert.deepEqual(read?.launched, launched);
    assert.deepEqual(read?.admission, admission);
    assert.deepEqual((yield* store.pending)[0]?.launched, launched);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports a stored row that does not match its schema as a storage failure", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const sql = yield* SqlClient.SqlClient;
    const request = { task: "Inspect fixture" };
    const taskId = NodeId.make("reserved:task");
    yield* store.prepare(commandId, request, envelope);
    yield* store.reserved(commandId, taskId);
    const failures = Effect.forEach(
      [store.get(commandId), store.find(commandId, request), store.byTask(taskId)],
      (read) =>
        read.pipe(
          Effect.flip,
          Effect.map((failure) => failure.code),
        ),
    );
    // Valid JSON that is not a launch result.
    yield* sql`UPDATE jones_remote_delegation_intents SET launched_json = '{"threadId":1}' WHERE command_id = ${commandId}`;
    assert.deepEqual(yield* failures, [
      "orchestration_error",
      "orchestration_error",
      "orchestration_error",
    ]);
    // Valid JSON that is not an admission.
    yield* sql`UPDATE jones_remote_delegation_intents SET launched_json = NULL, admission_json = '{"id":"","bindingDigest":"x","status":"nope"}' WHERE command_id = ${commandId}`;
    assert.deepEqual(yield* failures, [
      "orchestration_error",
      "orchestration_error",
      "orchestration_error",
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("recovers the readable pending intents when one stored row cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* insertRaw("remote:intent:corrupt", "pending", "2026-10-01T00:00:00.000Z");
    yield* store.prepare(commandId, { task: "Inspect fixture" }, envelope);
    const pending = yield* store.pending;
    assert.deepEqual(
      pending.map((intent) => intent.commandId),
      [commandId],
    );
    // The unreadable row is left in place for an operator, not deleted or closed.
    assert.deepEqual(yield* remaining, ["remote:intent:corrupt", commandId]);
    const failed = yield* store.get(CommandId.make("remote:intent:corrupt")).pipe(Effect.result);
    assert.equal(failed._tag, "Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("prunes only finished intents created before the cutoff", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const cutoff = "2026-10-11T12:00:00.000Z";
    const old = "2026-09-01T00:00:00.000Z";
    yield* insertRaw("old:pending", "pending", old);
    yield* insertRaw("old:recorded", "recorded", old);
    yield* insertRaw("old:stopped", "stopped", old);
    yield* insertRaw("old:denied", "denied", old);
    yield* insertRaw("edge:recorded", "recorded", cutoff);
    yield* insertRaw("new:recorded", "recorded", "2026-11-01T00:00:00.000Z");
    yield* insertRaw("new:pending", "pending", "2026-11-01T00:00:00.000Z");
    assert.equal(yield* store.pruneFinished(cutoff), 3);
    assert.deepEqual(yield* remaining, [
      "edge:recorded",
      "new:pending",
      "new:recorded",
      "old:pending",
    ]);
    assert.equal(yield* store.pruneFinished(cutoff), 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("prunes a backlog larger than one batch without touching pending intents", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const old = "2026-01-01T00:00:00.000Z";
    yield* Effect.forEach(
      Array.from({ length: 450 }, (_, index) => index),
      (index) => insertRaw(`old:${String(index).padStart(3, "0")}`, "stopped", old),
    );
    yield* insertRaw("old:pending", "pending", old);
    assert.equal(yield* store.pruneFinished("2026-10-11T12:00:00.000Z"), 450);
    assert.deepEqual(yield* remaining, ["old:pending"]);
  }).pipe(Effect.provide(layer)),
);

const followUpEnvelope = (id: CommandId, title?: string): Store.FollowUpEnvelope => ({
  kind: "remote-followup/v1",
  scope: envelope.scope,
  environmentId: envelope.environmentId,
  linkedAt: envelope.linkedAt,
  label: envelope.label,
  request: {
    type: "delegated_task.remote.request",
    commandId: id,
    parentThreadId: envelope.scope.thread.threadId,
    parentRunId: RunId.make("parent:run"),
    parentNodeId: NodeId.make("parent:node"),
    task: "Follow up",
    driver: envelope.request.driver,
    modelSelection: envelope.request.modelSelection,
  },
  previousTaskId: NodeId.make("previous:task"),
  previousRemoteRunId: RunId.make("previous:remote-run"),
  linkGeneration: "link-generation-1",
  requestDigest: "a".repeat(64),
  targetCreatedAt: "2026-10-21T00:00:00.000Z",
  send: {
    arguments: {
      threadId: "remote-child",
      message: "Follow up",
      clientRequestId: `key:${id}`,
      expectedThreadCreatedAt: "2026-10-21T00:00:00.000Z",
    },
    limits: { runtimeMode: "full-access", interactionMode: "default" },
    origin: {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: envelope.scope.environmentId,
      thread:
        title === undefined
          ? { threadId: envelope.scope.thread.threadId }
          : { threadId: envelope.scope.thread.threadId, title },
    },
  },
});

const readerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-intent-reader-" });
    const filename = path.join(directory, "intents.sqlite");
    return NodeSqliteClient.layer({
      filename,
      readerWorker: true,
      readerFailureMode: "fail",
      writerWorker: true,
    });
  }),
).pipe(Layer.provide(NodeServices.layer));

/** Runs store reads and returns the query plan and span of every statement they issued. */
const explainReads = Effect.fn("explainReads")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const sql = yield* SqlClient.SqlClient;
  const reads: Array<{ query: string; params: ReadonlyArray<unknown>; span: Tracer.Span }> = [];
  const capture: Statement.Transformer = (statement, _sql, _fiber, span) => {
    const [query, params] = statement.compile();
    reads.push({ query, params, span });
    return Effect.succeed(statement);
  };
  yield* effect.pipe(
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.provideService(Statement.CurrentTransformer, capture),
  );
  return yield* Effect.forEach(reads, ({ query, params, span }) =>
    sql
      .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params)
      .pipe(Effect.map((plan) => ({ span, plan: plan.map(({ detail }) => detail).join("\n") }))),
  );
});

it.effect(
  "task lookups search the upgraded ledger on a reader and see uncommitted reservations",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* createIntents;
      const launches = yield* Store.make;
      const followUps = yield* Store.makeFollowUps;
      const followUpId = CommandId.make("follow-up");
      const taskId = NodeId.make("shared-task");
      yield* launches.prepare(commandId, {}, envelope);
      yield* launches.recorded(commandId, taskId);
      yield* followUps.prepare(followUpId, {}, followUpEnvelope(followUpId));
      yield* followUps.reserved(followUpId, taskId);
      const unbound = CommandId.make("unbound");
      yield* launches.prepare(
        unbound,
        {},
        { ...envelope, request: { ...envelope.request, commandId: unbound } },
      );
      const rows = sql`SELECT * FROM jones_remote_delegation_intents ORDER BY command_id`;
      const before = yield* rows;
      yield* indexTasks;
      assert.deepEqual(yield* rows, before);

      const reads = yield* explainReads(
        Effect.gen(function* () {
          assert.equal((yield* launches.byTask(taskId))?.commandId, commandId);
          assert.equal((yield* followUps.byTask(taskId))?.commandId, followUpId);
          assert.isFalse(yield* followUps.isRecordedTask(taskId));
        }),
      );
      assert.lengthOf(reads, 3);
      for (const { plan, span } of reads) {
        assert.match(
          plan,
          /SEARCH jones_remote_delegation_intents USING INDEX jones_remote_delegation_by_task \(task_id=\?\)/,
        );
        assert.equal(span.attributes.get("db.connection"), "reader");
      }

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* followUps.finish(followUpId, "recorded");
          assert.isTrue(yield* followUps.isRecordedTask(taskId));
          assert.equal((yield* followUps.byTask(taskId))?.status, "recorded");
          const newTask = NodeId.make("new-task");
          assert.isUndefined(yield* launches.byTask(newTask));
          yield* launches.reserved(unbound, newTask);
          assert.equal((yield* launches.byTask(newTask))?.commandId, unbound);
        }),
      );
    }).pipe(Effect.provide(readerLayer)),
);

it.effect("request key lookups search the upgraded ledger instead of reading every envelope", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* createIntents;
    yield* indexTasks;
    const launches = yield* Store.make;
    const followUps = yield* Store.makeFollowUps;
    const parent = envelope.request.parentThreadId;
    const launchKey = envelope.launch.clientRequestId!;
    const followUpId = CommandId.make("follow-up");
    yield* launches.prepare(commandId, {}, envelope);
    yield* followUps.prepare(
      followUpId,
      { arguments: { clientRequestId: "local-key" } },
      followUpEnvelope(followUpId),
    );
    const lookups = Effect.gen(function* () {
      const launch = yield* launches.findByCallerKey(parent, launchKey, {});
      const snapshot = yield* launches.lookupSnapshot(parent, launchKey, Effect.succeed);
      const owner = yield* Store.findFollowUpOwner(
        sql,
        envelope.scope.environmentId,
        parent,
        "renewed-key",
        `key:${followUpId}`,
      );
      assert.equal(launch?.commandId, commandId);
      assert.deepEqual(
        snapshot.map((intent) => intent.commandId),
        [commandId],
      );
      assert.deepEqual(owner, { command_id: followUpId, local_key: "local-key" });
      assert.isUndefined(yield* launches.findByCallerKey(parent, "unused-key", {}));
    });
    const scans = (reads: Effect.Success<ReturnType<typeof explainReads>>) =>
      reads.filter(({ plan }) => /SCAN jones_remote_delegation_intents/.test(plan)).length;
    assert.equal(scans(yield* explainReads(lookups)), 4);

    const rows = sql`SELECT * FROM jones_remote_delegation_intents ORDER BY command_id`;
    const before = yield* rows;
    yield* indexKeys;
    assert.deepEqual(yield* rows, before);

    const reads = yield* explainReads(lookups);
    assert.equal(scans(reads), 0);
    const indexed = (name: string) =>
      reads.filter(({ plan }) => plan.includes(`USING INDEX ${name} (<expr>=?)`)).length;
    assert.equal(indexed("jones_remote_delegation_by_launch_key"), 3);
    assert.equal(indexed("jones_remote_delegation_by_send_key"), 1);

    // The new indexes must not draw a lookup away from the few pending rows.
    const [pending] = yield* explainReads(
      followUps.pendingForTarget(parent, envelope.environmentId, "remote-child"),
    );
    assert.include(pending?.plan, "USING INDEX jones_remote_delegation_pending (status=?)");
  }).pipe(Effect.provide(readerLayer)),
);

it.effect.each([
  { kind: "launch", status: "recorded" },
  { kind: "follow-up", status: "recorded" },
  { kind: "launch", status: "stopped" },
  { kind: "follow-up", status: "denied" },
] as const)(
  "retains $kind Stop evidence in state $status for the lifetime of its task",
  ({ kind, status }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-09-01T00:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Store.make;
      const followUps = yield* Store.makeFollowUps;
      const key = CommandId.make(`old-${kind}`);
      const taskId = NodeId.make(`old-${kind}-task`);
      if (kind === "launch") {
        yield* store.prepare(key, {}, envelope);
        yield* store.reserved(key, taskId);
        if (status === "recorded") yield* store.recorded(key, taskId);
        else yield* store.finish(key, status);
      } else {
        yield* followUps.prepare(key, {}, followUpEnvelope(key));
        yield* followUps.reserved(key, taskId);
        yield* followUps.finish(key, status);
      }
      yield* sql`CREATE TABLE orchestration_v2_projection_subagents (
        subagent_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      )`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id)
        VALUES (${taskId}, ${envelope.request.parentThreadId})`;
      const cutoff = "2026-10-11T12:00:00.000Z";
      assert.equal(yield* store.pruneFinished(cutoff), 0);
      assert.deepEqual(yield* remaining, [key]);
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${taskId}`;
      assert.equal(yield* store.pruneFinished(cutoff), 1);
      assert.deepEqual(yield* remaining, []);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "follow-up origins read back from persisted JSON as wire origins, title omitted or present",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.makeFollowUps;
      const sql = yield* SqlClient.SqlClient;
      const untitled = CommandId.make("remote:followup:untitled");
      const titled = CommandId.make("remote:followup:titled");
      yield* store.prepare(untitled, { key: "untitled" }, followUpEnvelope(untitled));
      yield* store.prepare(titled, { key: "titled" }, followUpEnvelope(titled, "Parent thread"));
      const [stored] = yield* sql<{ readonly thread: string; readonly title: string | null }>`
      SELECT json_extract(envelope_json, '$.send.origin.thread') AS thread,
        json_extract(envelope_json, '$.send.origin.thread.title') AS title
      FROM jones_remote_delegation_intents WHERE command_id = ${untitled}
    `;
      // An absent title is omitted from the stored JSON, never written as a key.
      assert.deepEqual(JSON.parse(stored!.thread), { threadId: envelope.scope.thread.threadId });
      assert.isNull(stored!.title);
      const restarted = yield* Store.makeFollowUps;
      // The stored origin is the exact type sent as the peer call's origin.
      const omitted: LinkedMessageOrigin = (yield* restarted.get(untitled))!.envelope.send.origin;
      const present: LinkedMessageOrigin = (yield* restarted.get(titled))!.envelope.send.origin;
      assert.deepEqual(omitted, followUpEnvelope(untitled).send.origin);
      assert.isFalse("title" in omitted.thread!);
      assert.equal(present.thread?.title, "Parent thread");
      // Pending rows share a creation time here and are ordered by command id.
      assert.deepEqual(
        (yield* restarted.pending).map((intent) => intent.envelope.send.origin),
        [present, omitted],
      );
    }).pipe(Effect.provide(layer)),
);

// The same parent thread and key after its credential was re-issued: a new command id and namespace.
const reissuedId = CommandId.make("remote:intent:reissued");
const reissued = (
  id: CommandId = reissuedId,
  parentThreadId = envelope.request.parentThreadId,
): Store.IntentEnvelope => ({
  ...envelope,
  scope: {
    ...envelope.scope,
    requestNamespace: "provider:source:session-2",
    thread: { ...envelope.scope.thread, threadId: parentThreadId, providerSessionId: "session-2" },
  },
  launch: { ...envelope.launch, clientRequestId: `delegate:${parentThreadId}:exact-key` },
  request: { ...envelope.request, commandId: id, parentThreadId },
});
const delegateRequest = { task: "Inspect fixture", clientRequestId: "exact-key" };

it.effect("finds an intent by caller thread and delegate key across request namespaces", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(commandId, delegateRequest, envelope);
    const found = yield* store.findByCallerKey(
      envelope.request.parentThreadId,
      envelope.launch.clientRequestId!,
      delegateRequest,
    );
    assert.equal(found?.commandId, commandId);
    assert.equal(found?.envelope.scope.requestNamespace, envelope.scope.requestNamespace);
    assert.isUndefined(
      yield* store.findByCallerKey(
        envelope.request.parentThreadId,
        "delegate:parent:other-key",
        delegateRequest,
      ),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "prepare returns the existing intent when the same thread and key arrive under a new command id",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.make;
      const original = yield* store.prepare(commandId, delegateRequest, envelope);
      const replayed = yield* store.prepare(
        reissuedId,
        delegateRequest,
        reissued(),
        envelope.launch.clientRequestId,
      );
      assert.equal(replayed.commandId, commandId);
      assert.equal(replayed.createdAt, original.createdAt);
      assert.deepEqual(replayed.envelope, envelope);
      assert.isUndefined(yield* store.get(reissuedId));
      assert.equal((yield* store.pending).length, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("does not match generated launch keys without a caller key", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(commandId, delegateRequest, envelope);
    const separate = yield* store.prepare(reissuedId, delegateRequest, reissued());
    assert.equal(separate.commandId, reissuedId);
    assert.equal((yield* store.pending).length, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("ignores follow-up rows and other threads' keys", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    const followUps = yield* Store.makeFollowUps;
    const followUpId = CommandId.make("remote:followup:same-key");
    const followUp = followUpEnvelope(followUpId);
    // A follow-up row carrying the same wire key is not a launch intent.
    yield* followUps.prepare(followUpId, delegateRequest, {
      ...followUp,
      send: {
        ...followUp.send,
        arguments: { ...followUp.send.arguments, clientRequestId: envelope.launch.clientRequestId },
      },
    });
    assert.isUndefined(
      yield* store.findByCallerKey(
        envelope.request.parentThreadId,
        envelope.launch.clientRequestId!,
        delegateRequest,
      ),
    );
    const other = ThreadId.make("other-parent");
    yield* store.prepare(commandId, delegateRequest, envelope);
    assert.isUndefined(
      yield* store.findByCallerKey(other, `delegate:${other}:exact-key`, delegateRequest),
    );
    const otherEnvelope = reissued(reissuedId, other);
    const separate = yield* store.prepare(
      reissuedId,
      delegateRequest,
      otherEnvelope,
      otherEnvelope.launch.clientRequestId,
    );
    assert.equal(separate.commandId, reissuedId);
    assert.equal((yield* store.pending).length, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses the same key with a different request across namespaces", () =>
  Effect.gen(function* () {
    const store = yield* Store.make;
    yield* store.prepare(commandId, delegateRequest, envelope);
    const changed = { ...delegateRequest, task: "Delete fixture" };
    const found = yield* store
      .findByCallerKey(envelope.request.parentThreadId, envelope.launch.clientRequestId!, changed)
      .pipe(Effect.flip);
    assert.equal(found.code, "invalid_request");
    const prepared = yield* store
      .prepare(reissuedId, changed, reissued(), envelope.launch.clientRequestId)
      .pipe(Effect.flip);
    assert.equal(prepared.code, "invalid_request");
    assert.isUndefined(yield* store.get(reissuedId));
  }).pipe(Effect.provide(layer)),
);

// B4: before the thread's key found an existing intent, each credential recorded its own row;
// the earliest of them is the original and must keep winning.
it.effect("B4: the earliest of two legacy intents for one thread and key wins", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* Store.make;
    const later = CommandId.make("remote:intent:a-later");
    const earlier = CommandId.make("remote:intent:z-earlier");
    for (const [id, createdAt] of [
      [later, "2026-01-02T00:00:00.000Z"],
      [earlier, "2026-01-01T00:00:00.000Z"],
    ] as const)
      yield* sql`INSERT INTO jones_remote_delegation_intents
        (command_id, request_json, envelope_json, status, created_at)
        VALUES (${id}, ${canonicalJson(delegateRequest)}, ${JSON.stringify(reissued(id))}, 'pending', ${createdAt})`;
    const launchKey = reissued().launch.clientRequestId!;
    const found = yield* store.findByCallerKey(
      envelope.request.parentThreadId,
      launchKey,
      delegateRequest,
    );
    assert.equal(found?.commandId, earlier);
    const prepared = yield* store.prepare(reissuedId, delegateRequest, reissued(), launchKey);
    assert.equal(prepared.commandId, earlier);
  }).pipe(Effect.provide(layer)),
);
