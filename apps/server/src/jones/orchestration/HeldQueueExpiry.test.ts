import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  NodeId,
  RunAttemptId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadWaitResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  DEFAULT_HELD_QUEUE_EXPIRY_HOURS,
  heldQueueExpiryMs,
  sweepHeldQueue,
} from "./HeldQueueExpiry.ts";
import {
  HeldQueueExpiryCancel,
  heldQueueExpiryCommandId,
  HeldQueueExpiryStale,
  isHumanTypedHeldMessage,
  staleHeldQueueExpiry,
  type HeldQueuedRunRow,
  type HeldQueueExpiryPrecondition,
} from "./HeldQueueExpiryPrecondition.ts";
import { type ThreadTools, waitForRun } from "../../cli/thread.ts";
import { ThreadMessageHeldError } from "../cli/heldMessage.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { DependencyWakeCommit } from "../threadResultDependencies/DependencyCommit.ts";
import { makeDependencyStore } from "../threadResultDependencies/DependencyStore.ts";
import { notification } from "../threadResultDependencies/Wake.ts";
import { makeQueueHoldStore, classifyQueueHoldEvents } from "./QueueHoldStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "./SupersededTerminalTrace.ts";
import * as ProviderRuntimeRecovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import QueueHoldsMigration from "../persistence/Migrations/147_JonesQueueHolds.ts";
import {
  isCompletedRestartContinuation,
  type QueueHold,
  type QueueHoldReason,
  restartHoldsEndedBy,
} from "./QueueHold.ts";

const HOUR_MS = 60 * 60 * 1000;
const expiryMs = 24 * HOUR_MS;
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Queue tests inspect durable start intent without a provider"),
} as ProviderAdapterShape;
const database = SqlitePersistence.layerMemory;
const testLayer = Layer.mergeAll(
  database,
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProjectionStore.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "held-queue-expiry" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

type Source = "user" | "peer" | "mcp" | "server" | "notification";

const fixture = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const holds = makeQueueHoldStore(sql, makeJonesTablePresence(sql));
  const threadId = ThreadId.make("thread:held-queue-expiry");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:held-queue-expiry"),
    title: "Held queue expiry",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (
    text: string,
    type: "start_immediately" | "queue_after_active",
    source: Source = "user",
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${text}`),
      threadId,
      messageId: MessageId.make(`message:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: source === "user" || source === "server" ? "user" : "agent",
      creationSource: source === "user" ? "web" : source === "server" ? "server" : "mcp",
      ...(source === "peer" ? { senderThreadId: ThreadId.make("thread:peer") } : {}),
    });
  const projection = () => store.getThreadProjection(threadId);
  const run = (text: string) =>
    projection().pipe(
      Effect.map((current) =>
        current.runs.find((candidate) => candidate.userMessageId === `message:${text}`)!,
      ),
    );
  const message = (text: string) =>
    projection().pipe(
      Effect.map((current) =>
        current.messages.find((candidate) => candidate.id === `message:${text}`)!,
      ),
    );
  let writes = 0;
  const put = (next: OrchestrationV2Run) =>
    Effect.gen(function* () {
      writes += 1;
      yield* store.apply({
        id: EventId.make(`fixture:${next.id}:${String(next.queueHeld)}:${writes}`),
        type: "run.updated",
        threadId,
        runId: next.id,
        occurredAt: yield* DateTime.now,
        payload: next,
      });
    });
  /** Holds a run and records a restart hold at the current time, as startup recovery would. */
  const putRestartHold = (held: OrchestrationV2Run) =>
    Effect.gen(function* () {
      yield* put({ ...held, queueHeld: true });
      yield* holds.record([
        { runId: held.id, threadId, reason: "restart", heldAt: yield* DateTime.now },
      ]);
    });
  /** Queues a message behind the active run, then records the hold a restart would. */
  const holdNew = (text: string, source: Source) =>
    Effect.gen(function* () {
      yield* send(text, "queue_after_active", source);
      if (source === "notification") {
        const current = yield* message(text);
        yield* store.apply({
          id: EventId.make(`notification:${current.id}`),
          type: "message.updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: {
            ...current,
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Monitor event",
            },
          },
        });
      }
      yield* putRestartHold(yield* run(text));
    });
  yield* send("active", "start_immediately");
  return {
    orchestrator,
    store,
    holds,
    threadId,
    send,
    projection,
    run,
    message,
    put,
    putRestartHold,
    holdNew,
  };
});

const status = (runs: ReadonlyArray<OrchestrationV2Run>, text: string) =>
  runs.find((run) => run.userMessageId === `message:${text}`)?.status;

describe("held queue expiry", () => {
  it.effect(
    "cancels automatic held work older than the expiry, keeps younger and human-typed work",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.holdNew("human-old", "user");
        yield* f.holdNew("peer-old", "peer");
        yield* f.holdNew("mcp-old", "mcp");
        yield* f.holdNew("server-old", "server");
        yield* f.holdNew("monitor-old", "notification");
        // A hold recorded before reasons existed: its age runs from the request.
        yield* f.send("legacy", "queue_after_active", "peer");
        const legacyRun = yield* f.run("legacy");
        yield* f.put({ ...legacyRun, queueHeld: true });
        yield* f.holds.forget([legacyRun.id]);
        // Requested long ago but held recently: its age runs from the recorded hold.
        yield* f.send("peer-late-hold", "queue_after_active", "peer");
        yield* TestClock.adjust("20 hours");
        yield* f.holdNew("peer-young", "peer");
        yield* f.putRestartHold(yield* f.run("peer-late-hold"));
        yield* TestClock.adjust("5 hours");

        const result = yield* sweepHeldQueue({ expiryMs });
        assert.sameMembers(
          result.cancelled.map((entry) => entry.runId),
          yield* Effect.forEach(
            ["peer-old", "mcp-old", "server-old", "monitor-old", "legacy"],
            (text) => f.run(text).pipe(Effect.map((run) => run.id)),
          ),
        );
        assert.equal(result.failed, 0);
        assert.equal(result.kept, 0);
        const legacyId = (yield* f.run("legacy")).id;
        const legacy = result.cancelled.find((entry) => entry.runId === legacyId);
        assert.isNull(legacy?.reason);
        assert.equal(legacy?.heldHours, 25);

        const runs = (yield* f.projection()).runs;
        for (const text of ["peer-old", "mcp-old", "server-old", "monitor-old", "legacy"]) {
          assert.equal(status(runs, text), "cancelled", text);
        }
        for (const text of ["human-old", "peer-young", "peer-late-hold"]) {
          assert.equal(status(runs, text), "queued", text);
          assert.isTrue(runs.find((run) => run.userMessageId === `message:${text}`)?.queueHeld);
        }
        // Cancelling a held run forgets its recorded hold; waiting holds keep theirs.
        const recorded = yield* f.holds.get(runs.map((run) => RunId.make(run.id)));
        assert.sameMembers(
          [...recorded.keys()],
          yield* Effect.forEach(["human-old", "peer-young", "peer-late-hold"], (text) =>
            f.run(text).pipe(Effect.map((run) => run.id)),
          ),
        );
        assert.equal(status(runs, "active"), "starting");

        const effects = yield* EffectOutbox.EffectOutboxV2.pipe(
          Effect.flatMap((outbox) => outbox.listByThreadId(f.threadId)),
        );
        const startedRunIds = effects.flatMap((effect) =>
          effect.request.type === "provider-turn.start" ? [effect.request.runId] : [],
        );
        assert.isFalse(
          result.cancelled.some((entry) => startedRunIds.some((id) => id === entry.runId)),
        );

        const again = yield* sweepHeldQueue({ expiryMs });
        assert.deepEqual(again, { cancelled: [], kept: 0, failed: 0 });

        // Human words wait however long they are held.
        yield* TestClock.adjust("1000 hours");
        const later = yield* sweepHeldQueue({ expiryMs });
        assert.sameMembers(
          later.cancelled.map((entry) => entry.runId),
          [(yield* f.run("peer-young")).id, (yield* f.run("peer-late-hold")).id],
        );
        assert.equal(status((yield* f.projection()).runs, "human-old"), "queued");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps the owner's held answers past the expiry, marked or recorded before markers",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const active = yield* f.run("active");
        const rewrite = (message: OrchestrationV2ConversationMessage) =>
          f.store.apply({
            id: EventId.make(`rewrite:${message.id}`),
            type: "message.updated",
            threadId: f.threadId,
            occurredAt: message.updatedAt,
            payload: message,
          });
        /** Answers a deferred question as the owner, then holds the run that delivers the answer. */
        const holdAnswer = (key: string) =>
          Effect.gen(function* () {
            const requestId = RuntimeRequestId.make(`user-response-${key}`);
            yield* f.orchestrator.dispatch({
              type: "user_input_request.record",
              commandId: CommandId.make(`record:${key}`),
              threadId: f.threadId,
              runId: active.id,
              rootNodeId: active.rootNodeId!,
              providerInstanceId: instanceId,
              requestId,
              requestNodeId: NodeId.make(`node:${key}`),
              turnItemId: TurnItemId.make(`item:${key}`),
              question: {
                id: "response",
                header: "Release",
                question: "Approve the release?",
                options: [],
                required: true,
                allowCustomAnswer: true,
              },
            });
            yield* f.orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`respond:${key}`),
              threadId: f.threadId,
              requestId,
              answers: { response: ["Only after the backup finishes"] },
              createdBy: "user",
              creationSource: "web",
            });
            const { messages, runs } = yield* f.projection();
            const message = messages.find(({ id }) => id === `async-answer:${requestId}`)!;
            const run = runs.find(({ userMessageId }) => userMessageId === message.id)!;
            assert.equal(message.creationSource, "web");
            assert.deepEqual(message.context?.ownerAnswer, { requestId });
            yield* f.putRestartHold(run);
            return { message, run };
          });
        const marked = yield* holdAnswer("marked");
        const unmarked = yield* holdAnswer("unmarked");
        // Before markers, the server also saved the owner's answer under its own name.
        const { context: _marker, ...answer } = unmarked.message;
        const beforeMarkers = { ...answer, creationSource: "server" as const };
        yield* rewrite(beforeMarkers);
        assert.isUndefined(
          (yield* f.projection()).messages.find(({ id }) => id === beforeMarkers.id)?.context,
        );
        // Choosing how to recover a missing checkout delivers the typed message again as the server.
        yield* f.holdNew("recovered", "user");
        yield* rewrite({
          ...(yield* f.message("recovered")),
          creationSource: "server",
          context: {
            version: 1,
            records: [],
            checkoutRecovery: {
              requestId: RuntimeRequestId.make("checkout-recovery:run"),
              choice: "conversation",
            },
          },
        });
        yield* f.holdNew("server-old", "server");
        yield* TestClock.adjust("25 hours");

        const result = yield* sweepHeldQueue({ expiryMs });
        assert.deepEqual(
          result.cancelled.map((entry) => entry.runId),
          [(yield* f.run("server-old")).id],
        );
        const kept = [marked.run, unmarked.run, yield* f.run("recovered")];
        for (const { id } of kept) {
          // The check at commit protects the answer even when a sweep names its exact expired hold.
          const commandId = heldQueueExpiryCommandId(id);
          const stale = yield* f.orchestrator
            .dispatch({ type: "queued-run.cancel", commandId, threadId: f.threadId, runId: id })
            .pipe(
              Effect.provideService(HeldQueueExpiryCancel, {
                commandId,
                threadId: f.threadId,
                runId: id,
                hold: (yield* f.holds.get([id])).get(id),
                expiryMs,
              }),
              Effect.flip,
            );
          assert.instanceOf(staleHeldQueueExpiry(stale), HeldQueueExpiryStale);
          const run = (yield* f.projection()).runs.find((candidate) => candidate.id === id);
          assert.equal(run?.status, "queued");
          assert.isTrue(run?.queueHeld);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an expired delegated-completion delivery disposes its cohort", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const parent = yield* f.run("active");
      yield* f.send("completion", "queue_after_active", "mcp");
      const completion = yield* f.message("completion");
      yield* f.store.apply({
        id: EventId.make("completion:message"),
        type: "message.updated",
        threadId: f.threadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...completion,
          delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [] },
        },
      });
      yield* f.put({
        ...parent,
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: { generation: 1, messageId: completion.id, taskIds: [] },
        },
      });
      yield* f.putRestartHold(yield* f.run("completion"));
      yield* TestClock.adjust("25 hours");

      const result = yield* sweepHeldQueue({ expiryMs });
      const delivery = yield* f.run("completion");
      assert.deepEqual(
        result.cancelled.map((entry) => entry.runId),
        [delivery.id],
      );
      assert.equal(delivery.status, "cancelled");
      const cohort = (yield* f.run("active")).delegatedCompletion;
      assert.equal(cohort?.disposition, "disposed");
      assert.isNull(cohort?.delivery);
    }).pipe(Effect.provide(testLayer)),
  );
});

type Fixture = Effect.Success<typeof fixture>;

/**
 * Sweeps with `race` committed after the sweep has read the held queue and before its first
 * cancel is dispatched, as a person's resume or a new hold can land in production.
 */
const sweepRacing = <E>(f: Fixture, race: Effect.Effect<unknown, E>) => {
  let raced = false;
  return sweepHeldQueue({ expiryMs }).pipe(
    Effect.provideService(Orchestrator.OrchestratorV2, {
      ...f.orchestrator,
      dispatch: (command, checkout) =>
        command.type !== "queued-run.cancel" || raced
          ? f.orchestrator.dispatch(command, checkout)
          : Effect.suspend(() => {
              raced = true;
              return race;
            }).pipe(Effect.orDie, Effect.andThen(f.orchestrator.dispatch(command, checkout))),
    }),
  );
};

const resume = (f: Fixture) =>
  f.orchestrator.dispatch({
    type: "queue.resume",
    commandId: CommandId.make("resume"),
    threadId: f.threadId,
  });

const recordedHold = (f: Fixture, run: OrchestrationV2Run) =>
  f.holds.get([run.id]).pipe(Effect.map((holds) => holds.get(run.id)));

describe("held queue expiry races", () => {
  it.effect("a resume after the sweep reads the queue keeps the run queued and released", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.holdNew("peer-old", "peer");
      yield* TestClock.adjust("25 hours");

      const result = yield* sweepRacing(f, resume(f));

      assert.deepEqual(result, { cancelled: [], kept: 1, failed: 0 });
      const resumed = yield* f.run("peer-old");
      assert.equal(resumed.status, "queued");
      assert.isFalse(resumed.queueHeld);
      assert.isUndefined(yield* recordedHold(f, resumed));
      assert.equal((yield* f.run("active")).status, "starting");

      // The kept run left no rejected receipt: held and expired again, the same command cancels it.
      yield* f.putRestartHold(resumed);
      yield* TestClock.adjust("25 hours");
      const later = yield* sweepHeldQueue({ expiryMs });
      assert.deepEqual(
        later.cancelled.map((entry) => entry.runId),
        [resumed.id],
      );
      assert.equal((yield* f.run("peer-old")).status, "cancelled");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a hold replaced after the sweep reads the queue does not expire on the old one", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.holdNew("peer-old", "peer");
      yield* TestClock.adjust("25 hours");
      const held = yield* f.run("peer-old");
      const renewedAt = yield* DateTime.now;

      // Stop replaces the restart hold; the run row itself does not change.
      const result = yield* sweepRacing(
        f,
        f.holds.record([
          { runId: held.id, threadId: f.threadId, reason: "stop", heldAt: renewedAt },
        ]),
      );

      assert.deepEqual(result, { cancelled: [], kept: 1, failed: 0 });
      const kept = yield* f.run("peer-old");
      assert.deepEqual(kept, held);
      assert.deepEqual(yield* recordedHold(f, kept), { reason: "stop", heldAt: renewedAt });

      // The new hold expires on its own time.
      yield* TestClock.adjust("23 hours");
      assert.deepEqual(yield* sweepHeldQueue({ expiryMs }), { cancelled: [], kept: 0, failed: 0 });
      yield* TestClock.adjust("1 hour");
      const later = yield* sweepHeldQueue({ expiryMs });
      assert.deepEqual(
        later.cancelled.map((entry) => [entry.runId, entry.reason, entry.heldHours]),
        [[held.id, "stop", 24]],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a run resumed and held again after the sweep reads the queue is not cancelled", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.holdNew("peer-old", "peer");
      yield* TestClock.adjust("25 hours");
      const held = yield* f.run("peer-old");

      const result = yield* sweepRacing(
        f,
        Effect.gen(function* () {
          yield* resume(f);
          yield* f.putRestartHold(yield* f.run("peer-old"));
        }),
      );

      assert.deepEqual(result, { cancelled: [], kept: 1, failed: 0 });
      const kept = yield* f.run("peer-old");
      assert.equal(kept.status, "queued");
      assert.isTrue(kept.queueHeld);
      assert.deepEqual(yield* recordedHold(f, kept), {
        reason: "restart",
        heldAt: yield* DateTime.now,
      });
      assert.equal(held.id, kept.id);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a hold still expired when its cancel commits is cancelled as before", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.holdNew("peer-old", "peer");
      yield* f.holdNew("peer-other", "peer");
      yield* TestClock.adjust("25 hours");
      const other = yield* f.run("peer-other");

      // An unrelated write to another held run does not save this one.
      const result = yield* sweepRacing(f, f.putRestartHold(other));

      const expired = yield* f.run("peer-old");
      assert.deepEqual(
        result.cancelled.map((entry) => entry.runId),
        [expired.id],
      );
      assert.equal(result.kept, 1);
      assert.equal(result.failed, 0);
      assert.equal(expired.status, "cancelled");
      assert.isUndefined(yield* recordedHold(f, expired));
      assert.equal((yield* f.run("peer-other")).status, "queued");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an expiry cancel commits only with the exact expired automatic hold it names", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.holdNew("peer-old", "peer");
      yield* f.holdNew("human-old", "user");
      yield* TestClock.adjust("25 hours");
      const peer = yield* f.run("peer-old");
      const human = yield* f.run("human-old");
      const precondition = (run: OrchestrationV2Run) =>
        Effect.gen(function* () {
          const value: HeldQueueExpiryPrecondition = {
            commandId: heldQueueExpiryCommandId(run.id),
            threadId: f.threadId,
            runId: run.id,
            hold: yield* recordedHold(f, run),
            expiryMs,
          };
          return value;
        });
      const rejection = (run: OrchestrationV2Run, named?: HeldQueueExpiryPrecondition) => {
        const dispatch = f.orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: heldQueueExpiryCommandId(run.id),
          threadId: f.threadId,
          runId: run.id,
        });
        return (
          named === undefined
            ? dispatch
            : dispatch.pipe(Effect.provideService(HeldQueueExpiryCancel, named))
        ).pipe(Effect.flip, Effect.map(staleHeldQueueExpiry));
      };

      // No precondition, or one for another run, cannot prove the hold.
      assert.instanceOf(yield* rejection(peer), HeldQueueExpiryStale);
      assert.instanceOf(yield* rejection(peer, yield* precondition(human)), HeldQueueExpiryStale);
      // Typed words never expire, and a hold younger than the named expiry stays.
      assert.instanceOf(yield* rejection(human, yield* precondition(human)), HeldQueueExpiryStale);
      assert.instanceOf(
        yield* rejection(peer, { ...(yield* precondition(peer)), expiryMs: 48 * HOUR_MS }),
        HeldQueueExpiryStale,
      );
      for (const run of [yield* f.run("peer-old"), yield* f.run("human-old")]) {
        assert.equal(run.status, "queued");
        assert.isTrue(run.queueHeld);
      }

      // The exact hold, still expired, cancels.
      yield* f.orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: heldQueueExpiryCommandId(peer.id),
          threadId: f.threadId,
          runId: peer.id,
        })
        .pipe(Effect.provideService(HeldQueueExpiryCancel, yield* precondition(peer)));
      assert.equal((yield* f.run("peer-old")).status, "cancelled");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("held results a thread is still owed", () => {
  /** Queues the wake a resolved `awaitResult` request sends, bound to it as the reactor binds it. */
  const holdPeerResult = (f: Fixture, key: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
      const dependency = yield* store.prepare({
        dependencyId: `dependency:${key}`,
        operationId: `operation:${key}`,
        waiterThreadId: f.threadId,
        waiterRunId: null,
        targetEnvironmentId: "environment:peer",
        targetThreadId: ThreadId.make("thread:receiver"),
        targetLabel: "Receiver",
        scope: {
          environmentId: EnvironmentId.make("environment:local"),
          requestNamespace: "test",
          thread: {
            threadId: f.threadId,
            providerSessionId: "session:test",
            providerInstanceId: instanceId,
          },
        },
        forwardedRequestKey: `forwarded:${key}`,
        requestDigest: `digest:${key}`,
        waiterGeneration: 0,
      });
      yield* store.resolve(dependency.dependencyId, 0, "fulfilled", "The answer");
      const messageId = MessageId.make(`message:${key}`);
      const resolved = (yield* store.get(dependency.dependencyId))!;
      yield* f.orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${key}`),
          threadId: f.threadId,
          messageId,
          text: "The answer",
          notification: notification(resolved),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(DependencyWakeCommit, {
            dependencyId: dependency.dependencyId,
            generation: resolved.generation,
            waiterThreadId: f.threadId,
            messageId,
          }),
        );
      assert.equal((yield* store.get(dependency.dependencyId))?.state, "delivered");
      const run = yield* f.run(key);
      yield* f.putRestartHold(run);
      return run;
    });

  /** Queues a delegated-task wake carrying one task's result, which nobody has read. */
  const holdDelegatedResult = (f: Fixture, key: string) =>
    Effect.gen(function* () {
      const parent = yield* f.run("active");
      const taskId = NodeId.make(`task:${key}`);
      const now = yield* DateTime.now;
      let writes = 0;
      const putTask = (
        state: NonNullable<OrchestrationV2Subagent["completionDelivery"]>["state"],
      ) =>
        f.store.apply({
          id: EventId.make(`task:${key}:${++writes}`),
          type: "subagent.updated",
          threadId: f.threadId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId: f.threadId,
            runId: parent.id,
            parentNodeId: parent.rootNodeId!,
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Synthetic task",
            title: null,
            model: null,
            completionDelivery: { state, observedByRunId: null },
            status: "completed",
            result: "The task result",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      yield* putTask("claimed");
      yield* f.send(key, "queue_after_active", "server");
      const message = yield* f.message(key);
      yield* f.store.apply({
        id: EventId.make(`wake:${key}`),
        type: "message.updated",
        threadId: f.threadId,
        occurredAt: now,
        payload: {
          ...message,
          delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
        },
      });
      const openCohort = (messageId: MessageId, generation: number) =>
        f.put({
          ...parent,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: generation + 1,
            delivery: { generation, messageId, taskIds: [taskId] },
          },
        });
      yield* openCohort(message.id, 1);
      const run = yield* f.run(key);
      yield* f.putRestartHold(run);
      return { run, putTask, openCohort };
    });

  it.effect("keep their wakes past the expiry until resumed, while other automation expires", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const peer = yield* holdPeerResult(f, "peer-result");
      const delegated = yield* holdDelegatedResult(f, "delegated-result");
      // The same kind of message, with no result behind it.
      yield* f.holdNew("monitor-old", "notification");
      yield* f.holdNew("mcp-old", "mcp");
      yield* TestClock.adjust("25 hours");

      const result = yield* sweepHeldQueue({ expiryMs });
      assert.sameMembers(
        result.cancelled.map((entry) => entry.runId),
        [(yield* f.run("monitor-old")).id, (yield* f.run("mcp-old")).id],
      );
      assert.equal(result.failed, 0);
      for (const key of ["peer-result", "delegated-result"]) {
        const run = yield* f.run(key);
        assert.equal(run.status, "queued", key);
        assert.isTrue(run.queueHeld, key);
      }
      // The check at commit keeps them even when a cancel names their exact expired hold.
      for (const run of [peer, delegated.run]) {
        const commandId = heldQueueExpiryCommandId(run.id);
        const stale = yield* f.orchestrator
          .dispatch({
            type: "queued-run.cancel",
            commandId,
            threadId: f.threadId,
            runId: run.id,
          })
          .pipe(
            Effect.provideService(HeldQueueExpiryCancel, {
              commandId,
              threadId: f.threadId,
              runId: run.id,
              hold: yield* recordedHold(f, run),
              expiryMs,
            }),
            Effect.flip,
          );
        assert.instanceOf(staleHeldQueueExpiry(stale), HeldQueueExpiryStale);
      }

      yield* resume(f);
      for (const key of ["peer-result", "delegated-result"]) {
        const run = yield* f.run(key);
        assert.equal(run.status, "queued", key);
        assert.isFalse(run.queueHeld, key);
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a delegated wake expires once its result was read, not merely replaced", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { run, putTask, openCohort } = yield* holdDelegatedResult(f, "delegated-result");
      // Cancelling a replaced wake would still dispose the result its replacement carries.
      yield* openCohort(MessageId.make("message:replacement"), 2);
      yield* TestClock.adjust("25 hours");
      assert.deepEqual(yield* sweepHeldQueue({ expiryMs }), { cancelled: [], kept: 0, failed: 0 });

      yield* putTask("acknowledged");
      const later = yield* sweepHeldQueue({ expiryMs });
      assert.deepEqual(
        later.cancelled.map((entry) => entry.runId),
        [run.id],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a result that becomes owed after the sweep reads the queue keeps its wake", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { run, putTask } = yield* holdDelegatedResult(f, "delegated-result");
      yield* putTask("acknowledged");
      yield* TestClock.adjust("25 hours");

      const result = yield* sweepRacing(f, putTask("pending"));

      assert.deepEqual(result, { cancelled: [], kept: 1, failed: 0 });
      assert.equal((yield* f.run("delegated-result")).id, run.id);
      assert.equal((yield* f.run("delegated-result")).status, "queued");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed read of the evidence cancels nothing until it can be read again", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const sql = yield* SqlClient.SqlClient;
      yield* f.holdNew("monitor-old", "notification");
      yield* TestClock.adjust("25 hours");
      const breakReads = sql`ALTER TABLE jones_thread_result_dependencies
        RENAME COLUMN wake_message_id TO unreadable`;
      const repairReads = sql`ALTER TABLE jones_thread_result_dependencies
        RENAME COLUMN unreadable TO wake_message_id`;

      yield* breakReads;
      yield* sweepHeldQueue({ expiryMs }).pipe(Effect.flip);
      assert.equal((yield* f.run("monitor-old")).status, "queued");
      yield* repairReads;

      // Broken only at commit: that cancel fails, and a later sweep retries it.
      assert.deepEqual(yield* sweepRacing(f, breakReads), { cancelled: [], kept: 0, failed: 1 });
      assert.equal((yield* f.run("monitor-old")).status, "queued");
      yield* repairReads;
      assert.lengthOf((yield* sweepHeldQueue({ expiryMs })).cancelled, 1);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("held message classification", () => {
  const row = (overrides: Partial<HeldQueuedRunRow> = {}): HeldQueuedRunRow => ({
    run_id: "run",
    thread_id: "thread",
    requested_at: "2026-11-10T00:00:00.000Z",
    message_id: "message:typed",
    message_role: "user",
    created_by: "user",
    creation_source: "web",
    has_notification: 0,
    has_delegated_completion: 0,
    has_sender_thread: 0,
    has_scheduled_task: 0,
    has_idle_compaction: 0,
    has_checkout_recovery: 0,
    ...overrides,
  });

  it("treats only a person's own words, or unknown messages, as human", () => {
    const answer = { message_id: "async-answer:request", creation_source: "server" };
    assert.isTrue(isHumanTypedHeldMessage(row()));
    assert.isTrue(isHumanTypedHeldMessage(row({ creation_source: "mobile" })));
    assert.isTrue(isHumanTypedHeldMessage(row({ message_id: null })));
    assert.isTrue(isHumanTypedHeldMessage(row(answer)));
    assert.isTrue(
      isHumanTypedHeldMessage(row({ creation_source: "server", has_checkout_recovery: 1 })),
    );
    for (const automatic of [
      row({ ...answer, created_by: "agent" }),
      row({ ...answer, has_sender_thread: 1 }),
      row({ message_id: "message:restart-continuation:run" }),
      row({ has_notification: 1 }),
      row({ has_delegated_completion: 1 }),
      row({ has_sender_thread: 1 }),
      row({ has_scheduled_task: 1 }),
      row({ has_idle_compaction: 1 }),
      row({ created_by: "agent" }),
      row({ creation_source: "server" }),
      row({ creation_source: "mcp" }),
      row({ message_role: "system" }),
    ]) {
      assert.isFalse(isHumanTypedHeldMessage(automatic));
    }
  });

  it("reads the expiry from configuration with a 24-hour default", () => {
    assert.equal(DEFAULT_HELD_QUEUE_EXPIRY_HOURS, 24);
    assert.equal(heldQueueExpiryMs(undefined), 24 * HOUR_MS);
    assert.equal(heldQueueExpiryMs(""), 24 * HOUR_MS);
    assert.equal(heldQueueExpiryMs("0"), 24 * HOUR_MS);
    assert.equal(heldQueueExpiryMs("soon"), 24 * HOUR_MS);
    assert.equal(heldQueueExpiryMs("6"), 6 * HOUR_MS);
  });
});

/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones cases written with service mocks before this rule */
describe("queue hold reasons", () => {
  // Upstream's allocator draws ids from SecureRandom.
  const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.1-codex" };
  const adapter = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Queue tests inspect durable start intent without a provider"),
  } as ProviderAdapterShape;
  const database = SqlitePersistence.layerMemory;
  const testLayer = Layer.mergeAll(
    database,
    EffectOutbox.layer.pipe(Layer.provide(database)),
    ProjectionStore.layer.pipe(Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "queue-hold-reasons" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: false },
    ),
  );

  const fixture = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const holds = makeQueueHoldStore(sql, makeJonesTablePresence(sql));
    const threadId = ThreadId.make("thread:queue-hold-reasons");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-hold-reasons"),
      title: "Queue hold reasons",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (
      text: string,
      type: "start_immediately" | "queue_after_active",
      source: "peer" | "user" = "user",
    ) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${text}`),
        text,
        attachments: [],
        dispatchMode: { type },
        createdBy: source === "user" ? "user" : "agent",
        creationSource: source === "user" ? "web" : "mcp",
        ...(source === "peer" ? { senderThreadId: ThreadId.make("thread:peer") } : {}),
      });
    const projection = () => store.getThreadProjection(threadId);
    const run = (text: string) =>
      projection().pipe(
        Effect.map((current) =>
          current.runs.find((candidate) => candidate.userMessageId === `message:${text}`)!,
        ),
      );
    /** The recorded hold of a message's run, if any. */
    const hold = (text: string) =>
      Effect.gen(function* () {
        const current = yield* run(text);
        return (yield* holds.get([current.id])).get(current.id);
      });
    /** Holds a run in the projection and records its reason, bypassing the sink as a fixture. */
    const putHold = (held: OrchestrationV2Run, reason: QueueHoldReason, heldAt: DateTime.Utc) =>
      Effect.gen(function* () {
        yield* store.apply({
          id: EventId.make(`fixture:${held.id}:${reason}`),
          type: "run.updated",
          threadId,
          runId: held.id,
          occurredAt: heldAt,
          payload: { ...held, queueHeld: true },
        });
        yield* holds.record([{ runId: held.id, threadId, reason, heldAt }]);
      });
    const holdCount = sql<{
      readonly count: number;
    }>`SELECT COUNT(*) AS count FROM jones_queue_holds`.pipe(Effect.map((rows) => rows[0]!.count));
    /** Writes a terminal run through the sink so the queue reactor drains the thread. */
    const end = (ended: OrchestrationV2Run, status: "completed" | "failed" | "interrupted") =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`terminal:${ended.id}:${status}`),
              type: "run.updated",
              threadId,
              runId: ended.id,
              occurredAt: now,
              payload: { ...ended, status, completedAt: now },
            },
          ],
        });
      });
    const updates = yield* Queue.unbounded<OrchestrationV2Run>();
    yield* sink.stream({ threadId, afterSequence: yield* sink.latestSequence() }).pipe(
      Stream.runForEach((stored) => {
        if (stored.event.type !== "run.updated") return Effect.void;
        const payload = stored.event.payload;
        return Queue.offer(updates, payload);
      }),
      Effect.forkScoped,
    );
    /** Waits for the sink to publish a run update that matches. */
    const updated = (matches: (run: OrchestrationV2Run) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(updates);
          if (matches(next)) return next;
        }
      });
    /** Waits for the reactor to start this run. */
    const starts = (id: RunId) => updated((run) => run.id === id && run.status === "starting");
    return {
      orchestrator,
      store,
      sink,
      sql,
      holds,
      threadId,
      send,
      projection,
      run,
      hold,
      putHold,
      holdCount,
      end,
      updated,
      starts,
    };
  });

  describe("hold reasons", () => {
    it.effect("Stop records a stop hold with its time", () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.send("initial", "start_immediately");
        yield* f.send("queued", "queue_after_active");
        const before = yield* DateTime.now;
        yield* f.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId: f.threadId,
        });
        assert.isTrue((yield* f.run("queued")).queueHeld);
        const recorded = yield* f.hold("queued");
        assert.equal(recorded?.reason, "stop");
        assert.isTrue(
          recorded !== undefined && DateTime.isGreaterThanOrEqualTo(recorded.heldAt, before),
        );
        // The reason lives only in the Jones table; upstream run rows and events keep their shape.
        const leaked = yield* f.sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_projection_runs
            WHERE payload_json LIKE '%queueHeldReason%' OR payload_json LIKE '%queueHeldAt%')
          + (SELECT COUNT(*) FROM orchestration_events
            WHERE payload_json LIKE '%queueHeldReason%' OR payload_json LIKE '%queueHeldAt%')
          AS count`;
        assert.equal(leaked[0]?.count, 0);
      }).pipe(Effect.provide(testLayer)),
    );

    it.effect("a message queued behind held work inherits the hold, and resume clears it", () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.send("active", "start_immediately");
        yield* f.send("cohort", "queue_after_active");
        yield* f.putHold(yield* f.run("cohort"), "stop", yield* DateTime.now);
        yield* f.send("arrival", "queue_after_active", "peer");
        assert.isTrue((yield* f.run("arrival")).queueHeld);
        assert.equal((yield* f.hold("arrival"))?.reason, "inherited");
        // A new message never releases the hold it joined.
        assert.equal((yield* f.hold("cohort"))?.reason, "stop");

        yield* f.end(yield* f.run("active"), "completed");
        yield* f.orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: f.threadId,
        });
        // Release deletes the recorded holds in the same write.
        assert.equal(yield* f.holdCount, 0);
      }).pipe(Effect.provide(testLayer)),
    );

    it.effect("a provider failure holds the queue and keeps an earlier Stop reason", () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.send("active", "start_immediately");
        yield* f.send("stopped", "queue_after_active");
        yield* f.send("waiting", "queue_after_active");
        yield* f.putHold(yield* f.run("stopped"), "stop", yield* DateTime.now);
        const active = yield* f.run("active");
        const now = yield* DateTime.now;
        yield* f.sink.write({
          events: [
            {
              id: EventId.make("provider:error"),
              type: "turn-item.updated",
              threadId: f.threadId,
              runId: active.id,
              nodeId: active.rootNodeId!,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("provider:error"),
                type: "error",
                threadId: f.threadId,
                runId: active.id,
                nodeId: active.rootNodeId!,
                providerThreadId: active.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "provider_error",
                  message: "Provider failed",
                  code: "provider",
                  retryable: false,
                },
              },
            },
          ],
        });
        const waiting = yield* f.run("waiting");
        yield* f.end(active, "failed");
        yield* f.updated((run) => run.id === waiting.id && run.queueHeld === true);
        assert.equal((yield* f.hold("waiting"))?.reason, "provider_failure");
        assert.equal((yield* f.hold("stopped"))?.reason, "stop");
      }).pipe(Effect.provide(testLayer)),
    );

    it.effect("startup recovery's hold classifies as a restart hold", () => {
      const threadId = ThreadId.make("thread_restart_hold");
      const runId = RunId.make("run_restart_hold");
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null = null;
      const projection = {
        thread: {
          id: threadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        },
        runtimeRequests: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runs: [
          {
            id: runId,
            status: "queued",
            queuePosition: 1,
            providerInstanceId: instanceId,
            activeAttemptId: RunAttemptId.make("attempt_restart_hold"),
            rootNodeId: NodeId.make("node_restart_hold"),
            userMessageId: MessageId.make("message_restart_hold"),
          },
        ],
        attempts: [],
        nodes: [],
        subagents: [],
        messages: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layer = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              endDeletedThreadProviderWork: Effect.void,
              getRuntimeRecoveryProjection: () => Effect.succeed(projection),
              getThreadRecords: () => Effect.succeed(projection),
              // Upstream recovery reads queued messages by ID; the fixture has none.
              getMessagesById: () => Effect.succeed(new Map()),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              supersededTerminalTrace: SupersededTerminalTrace.make(),
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
              },
            }),
            layerIdAllocatorWithRandom,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
        const event = committed?.events.find((candidate) => candidate.type === "run.updated");
        assert.isTrue(event?.type === "run.updated");
        if (event?.type !== "run.updated") return;
        assert.isTrue(event.payload.queueHeld);
        assert.isFalse("queueHeldReason" in event.payload || "queueHeldAt" in event.payload);
        const classified = classifyQueueHoldEvents(committed!.events, {
          commandType: committed!.commandType,
        });
        assert.deepEqual(
          classified.holds.map((hold) => [hold.runId, hold.reason]),
          [[runId, "restart"]],
        );
      }).pipe(Effect.provide(layer));
    });
  });

  describe("restart continuation release", () => {
    const setup = Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.send("stop-target", "start_immediately");
      yield* f.send("stopped", "queue_after_active");
      yield* f.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: f.threadId,
      });
      // The continuation's message ID is `message:restart-continuation:<source run>`.
      yield* f.send("restart-continuation:run_source", "start_immediately");
      const continuation = yield* f.run("restart-continuation:run_source");
      assert.equal(continuation.status, "starting");
      for (const text of ["first", "second", "free"]) yield* f.send(text, "queue_after_active");
      const now = yield* DateTime.now;
      for (const text of ["first", "second"]) yield* f.putHold(yield* f.run(text), "restart", now);
      return { ...f, continuation };
    });

    it.effect("a completed continuation releases restart holds in order and keeps Stop holds", () =>
      Effect.gen(function* () {
        const f = yield* setup;
        yield* f.end(f.continuation, "completed");
        // The next start after the continuation is the first restart-held message, not `free`.
        const next = yield* f.updated(
          (run) =>
            run.status === "starting" &&
            ["message:first", "message:second", "message:free"].includes(run.userMessageId),
        );
        assert.equal(next.userMessageId, "message:first");
        const second = yield* f.run("second");
        assert.equal(second.status, "queued");
        assert.isFalse(second.queueHeld);
        assert.isUndefined(yield* f.hold("second"));
        assert.isTrue((yield* f.run("stopped")).queueHeld);
        assert.equal((yield* f.hold("stopped"))?.reason, "stop");

        assert.equal((yield* f.run("free")).status, "queued");
        yield* f.end(yield* f.run("first"), "completed");
        yield* f.starts(second.id);
        assert.equal((yield* f.run("free")).status, "queued");
        yield* f.end(yield* f.run("second"), "completed");
        yield* f.starts((yield* f.run("free")).id);
        assert.equal((yield* f.run("stopped")).status, "queued");
      }).pipe(Effect.provide(testLayer)),
    );

    it.effect.each(["failed", "interrupted"] as const)(
      "a %s continuation releases nothing",
      (status) =>
        Effect.gen(function* () {
          const f = yield* setup;
          yield* f.end(f.continuation, status);
          // The reactor reached the queue: the only unheld message started.
          yield* f.starts((yield* f.run("free")).id);
          for (const text of ["first", "second"]) {
            const run = yield* f.run(text);
            assert.equal(run.status, "queued");
            assert.isTrue(run.queueHeld);
            assert.equal((yield* f.hold(text))?.reason, "restart");
          }
          assert.equal((yield* f.hold("stopped"))?.reason, "stop");
        }).pipe(Effect.provide(testLayer)),
    );

    it.effect("Stop during the continuation turns restart holds into Stop holds", () =>
      Effect.gen(function* () {
        const f = yield* setup;
        const stoppedAt = yield* DateTime.now;
        yield* f.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-continuation"),
          threadId: f.threadId,
        });
        for (const text of ["first", "second", "free"]) {
          const run = yield* f.run(text);
          assert.equal(run.status, "queued");
          assert.isTrue(run.queueHeld);
          const recorded = yield* f.hold(text);
          assert.equal(recorded?.reason, "stop");
          assert.isTrue(recorded !== undefined && DateTime.Equivalence(recorded.heldAt, stoppedAt));
        }
        // Even a completed continuation record would now end nothing.
        const projection = yield* f.projection();
        assert.deepEqual(
          restartHoldsEndedBy(
            { ...f.continuation, status: "completed", completedAt: stoppedAt },
            projection.runs,
            yield* f.holds.get(projection.runs.map((run) => run.id)),
          ),
          [],
        );
      }).pipe(Effect.provide(testLayer)),
    );
  });

  describe("hold helpers", () => {
    const at = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-11-10T01:00:00.000Z");
    const base = {
      id: RunId.make("run:queued"),
      threadId: ThreadId.make("thread:helpers"),
      status: "queued",
      queueHeld: true,
      userMessageId: MessageId.make("message:queued"),
      completedAt: null,
    } as unknown as OrchestrationV2Run;
    const runWith = (id: string, fields: Partial<OrchestrationV2Run> = {}) =>
      ({ ...base, id: RunId.make(id), ...fields }) as OrchestrationV2Run;

    it("ends only recorded restart holds from before a completed continuation finished", () => {
      const continuation = runWith("run:continuation", {
        userMessageId: MessageId.make("message:restart-continuation:run:source"),
        status: "completed",
        completedAt: at,
        queueHeld: false,
      });
      const restart = runWith("run:restart");
      const laterRestart = runWith("run:later");
      const stop = runWith("run:stop");
      const legacy = runWith("run:legacy");
      // A stale row for a run that is no longer held ends nothing.
      const released = runWith("run:released", { queueHeld: false });
      const holds = new Map<RunId, QueueHold>([
        [restart.id, { reason: "restart", heldAt: at }],
        [laterRestart.id, { reason: "restart", heldAt: later }],
        [stop.id, { reason: "stop", heldAt: at }],
        [released.id, { reason: "restart", heldAt: at }],
      ]);
      const runs = [restart, laterRestart, stop, legacy, released];
      assert.isTrue(isCompletedRestartContinuation(continuation));
      assert.deepEqual(
        restartHoldsEndedBy(continuation, runs, holds).map((run) => run.id),
        [restart.id],
      );
      for (const status of ["failed", "interrupted", "cancelled"] as const) {
        assert.deepEqual(restartHoldsEndedBy({ ...continuation, status }, runs, holds), []);
      }
      assert.deepEqual(
        restartHoldsEndedBy(
          { ...continuation, userMessageId: MessageId.make("message:typed") },
          runs,
          holds,
        ),
        [],
      );
    });

    const event = (
      type: "run.created" | "run.updated",
      run: OrchestrationV2Run,
    ): OrchestrationV2DomainEvent =>
      ({
        id: EventId.make(`event:${run.id}`),
        type,
        threadId: run.threadId,
        runId: run.id,
        occurredAt: later,
        payload: run,
      }) as OrchestrationV2DomainEvent;

    it("classifies holds only from the sites that place them", () => {
      const held = runWith("run:held");
      const reasons = (
        events: ReadonlyArray<OrchestrationV2DomainEvent>,
        origin?: Parameters<typeof classifyQueueHoldEvents>[1],
      ) => classifyQueueHoldEvents(events, origin).holds.map((hold) => hold.reason);
      assert.deepEqual(reasons([event("run.created", held)]), ["inherited"]);
      assert.deepEqual(reasons([event("run.updated", held)], { commandType: "thread.stop" }), [
        "stop",
      ]);
      assert.deepEqual(reasons([event("run.updated", held)], { commandType: "run.interrupt" }), [
        "stop",
      ]);
      assert.deepEqual(
        reasons([event("run.updated", held)], { commandType: "provider-runtime.reconcile" }),
        ["restart"],
      );
      // Other writers re-emit a held run unchanged; they record nothing.
      assert.deepEqual(reasons([event("run.updated", held)]), []);
      assert.deepEqual(reasons([event("run.updated", held)], { commandType: "queue.reorder" }), []);
      assert.deepEqual(
        reasons([event("run.updated", held)], {
          commandType: "provider-runtime.reconcile-orphaned-records",
        }),
        [],
      );
      assert.deepEqual(
        reasons([event("run.updated", held), event("run.updated", runWith("run:other"))], {
          queueHold: { reason: "provider_failure", runIds: [held.id] },
        }),
        ["provider_failure"],
      );
      const [recorded] = classifyQueueHoldEvents([event("run.created", held)], undefined).holds;
      assert.isTrue(recorded !== undefined && DateTime.Equivalence(recorded.heldAt, later));
    });

    it("forgets holds when a run leaves the queue, is released, or its thread is deleted", () => {
      const result = classifyQueueHoldEvents(
        [
          event("run.updated", runWith("run:resumed", { queueHeld: false })),
          event("run.updated", runWith("run:cancelled", { status: "cancelled" })),
          event("run.updated", runWith("run:running", { status: "running", queueHeld: false })),
          event("run.updated", runWith("run:unheld", { queueHeld: undefined })),
          {
            id: EventId.make("event:deleted"),
            type: "thread.deleted",
            threadId: base.threadId,
            occurredAt: later,
            payload: {},
          } as unknown as OrchestrationV2DomainEvent,
        ],
        { commandType: "thread.stop" },
      );
      assert.deepEqual(result.released, [RunId.make("run:resumed"), RunId.make("run:cancelled")]);
      assert.deepEqual(result.deletedThreads, [base.threadId]);
      assert.deepEqual(result.holds, []);
    });
  });

  describe("hold store", () => {
    const threadId = ThreadId.make("thread:store");
    const runId = RunId.make("run:store");
    const heldAt = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");

    it.effect("a database without the Jones table reads every hold as unrecorded", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const holds = makeQueueHoldStore(sql, makeJonesTablePresence(sql));
        yield* holds.record([{ runId, threadId, reason: "stop", heldAt }]);
        yield* holds.forget([runId]);
        yield* holds.forgetThreads([threadId]);
        assert.equal((yield* holds.get([runId])).size, 0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );

    it.effect(
      "records replace, unreadable rows are ignored, and a failed write leaves no row",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* QueueHoldsMigration;
          const holds = makeQueueHoldStore(sql, makeJonesTablePresence(sql));
          yield* holds.record([{ runId, threadId, reason: "restart", heldAt }]);
          const later = DateTime.makeUnsafe("2026-11-10T02:00:00.000Z");
          yield* holds.record([{ runId, threadId, reason: "stop", heldAt: later }]);
          const recorded = (yield* holds.get([runId])).get(runId);
          assert.equal(recorded?.reason, "stop");
          assert.isTrue(recorded !== undefined && DateTime.Equivalence(recorded.heldAt, later));

          yield* sql`INSERT INTO jones_queue_holds VALUES ('run:future', ${threadId}, 'future', '2026-11-10T00:00:00.000Z')`;
          yield* sql`INSERT INTO jones_queue_holds VALUES ('run:garbled', ${threadId}, 'stop', 'not a time')`;
          const read = yield* holds.get([
            RunId.make("run:future"),
            RunId.make("run:garbled"),
            runId,
          ]);
          assert.deepEqual([...read.keys()], [runId]);

          const failed = RunId.make("run:failed");
          yield* sql
            .withTransaction(
              holds
                .record([{ runId: failed, threadId, reason: "stop", heldAt }])
                .pipe(Effect.andThen(Effect.fail("rejected" as const))),
            )
            .pipe(Effect.ignore);
          assert.equal((yield* holds.get([failed])).size, 0);

          yield* holds.forgetThreads([threadId]);
          assert.equal((yield* holds.get([runId])).size, 0);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });
});
/* oxlint-enable t3code/no-mock-soup-in-tests */

describe("waiting on a held message", () => {
  const threadId = ThreadId.make("thread-1");
  const runId = RunId.make("run-1");
  const heldAt = "2026-11-10T00:00:00.000Z";
  const slice = (reason?: string) => ({
    threadId,
    runId,
    status: "queued",
    timedOut: true,
    ...(reason === undefined ? {} : { queueHold: { reason, heldAt } }),
  });
  const completed = { threadId, runId, status: "completed", timedOut: false };
  const thread = (activeRunId: string | null, pendingRequestCount = 0) => ({
    thread: { pendingRequestCount, activeRunId },
  });

  /** Answers each tool call with the next scripted response for that tool, and dies when it runs out. */
  const scriptedTools = (waits: Array<unknown>, reads: Array<unknown>): ThreadTools => ({
    call: ((tool: string) => {
      const next = (tool === "t3_thread_wait" ? waits : reads).shift();
      return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
    }) as ThreadTools["call"],
  });

  it.effect.each(["stop", "inherited", "provider_failure", "unrecorded", "a-later-reason"])(
    "stops and reports a %s hold, even behind a run in progress",
    (reason) =>
      Effect.gen(function* () {
        const tools = scriptedTools([slice(reason), slice(reason)], [thread("run-0")]);
        assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), {
          type: "held",
          hold: { reason, heldAt },
        });
      }),
  );

  it.effect.each(["restart", "checkout"])(
    "waits out a %s hold while a run in progress can end it, and reports it otherwise",
    (reason) =>
      Effect.gen(function* () {
        const released = scriptedTools([slice(reason), completed], [thread("run-0")]);
        assert.deepStrictEqual(yield* waitForRun(released, threadId, runId), {
          type: "ended",
          runId,
          status: "completed",
        });
        const stuck = scriptedTools([slice(reason), slice(reason)], [thread(null)]);
        assert.deepStrictEqual(yield* waitForRun(stuck, threadId, runId), {
          type: "held",
          hold: { reason, heldAt },
        });
      }),
  );

  it.effect("keeps waiting when the hold ends while it is being checked", () =>
    Effect.gen(function* () {
      const tools = scriptedTools([slice("stop"), slice(), completed], [thread(null)]);
      assert.equal((yield* waitForRun(tools, threadId, runId)).type, "ended");
      const ended = scriptedTools([slice("stop"), completed], [thread(null)]);
      assert.equal((yield* waitForRun(ended, threadId, runId)).type, "ended");
      // The server starts a refused message by itself, until it gives up and asks for Resume.
      const refused = ["start_wait:writer", "start_wait:writer", "start_held:writer"].map(slice);
      const waiting = scriptedTools(
        [...refused, slice("start_held:writer")],
        refused.map(() => thread(null)),
      );
      assert.equal((yield* waitForRun(waiting, threadId, runId)).type, "held");
    }),
  );

  it.effect("reports an open question first, and waits as before on a server without holds", () =>
    Effect.gen(function* () {
      const asking = scriptedTools([slice("stop"), slice("stop")], [thread(null, 1)]);
      assert.deepStrictEqual(yield* waitForRun(asking, threadId, runId), { type: "needs_input" });
      const older = scriptedTools([slice(), slice(), completed], [thread(null), thread(null)]);
      assert.equal((yield* waitForRun(older, threadId, runId)).type, "ended");
    }),
  );

  it("reads a wait result with or without a hold", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);
    assert.deepStrictEqual(decode(slice("a-later-reason")).queueHold, {
      reason: "a-later-reason",
      heldAt,
    });
    assert.isUndefined(decode(slice()).queueHold);
  });

  it("asks for the checkout instead of Resume when the checkout is missing", () => {
    const message = (reason: string) =>
      new ThreadMessageHeldError({ threadId, hold: { reason, heldAt: null } }).message;
    assert.include(message("stop"), "choose Resume");
    assert.include(message("checkout"), "recover the checkout");
    assert.notInclude(message("checkout"), "cancels");
    assert.include(message("start_held:writer"), "the previous agent has not confirmed");
  });
});
