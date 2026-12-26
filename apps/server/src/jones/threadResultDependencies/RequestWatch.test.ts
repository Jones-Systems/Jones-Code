/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { makeDependencyStore } from "./DependencyStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as Changes from "./DependencyChanges.ts";
import { makeCommit } from "./Transactions.ts";
import * as Watch from "./RequestWatch.ts";
import * as Fixture from "./testkit.ts";
import * as Context from "effect/Context";
import * as PubSub from "effect/PubSub";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as McpDependencies from "./McpDependencies.ts";

// Observation ports delegate to real EventSink streams and real SQL projections.
// Only provider-continuation completion is synthetic: no provider process is launched.
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

const observationPorts = (continuation?: {
  pending: () => Effect.Effect<boolean>;
  await: Effect.Effect<void>;
  /** Whether a failover or a later run may still continue the receiver's work. */
  resultPending?: () => Effect.Effect<boolean>;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const projection = yield* Projection.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      return Layer.mock(Orchestrator.OrchestratorV2)({
        ...unusedCorePorts(),
        getThreadRecords: (threadId, fields, filter) =>
          projection
            .getThreadRecords(threadId, fields, filter)
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
        getThreadEventSequence: (threadId) =>
          sink
            .latestSequence({ threadId })
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
        streamStoredEventsFrom: (input) =>
          sink
            .stream(input)
            .pipe(
              Stream.mapError(
                (cause) => new Orchestrator.OrchestratorDomainEventStreamError({ cause }),
              ),
            ),
        restartContinuationPending: continuation?.pending ?? (() => Effect.succeed(false)),
        awaitRestartContinuation: () => continuation?.await ?? Effect.void,
        delegatedTaskResultPending: () => continuation?.resultPending?.() ?? Effect.succeed(false),
        recoveredQuestionPending: () => Effect.succeed(false),
      });
    }),
  );
const layer = (continuation?: Parameters<typeof observationPorts>[0]) =>
  Watch.layer.pipe(
    Layer.provideMerge(observationPorts(continuation)),
    Layer.provideMerge(Fixture.layer),
  );

it.effect(
  "subscribe then read catches an explicit early answer and wakes on a Jones-only answer change",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const watch = yield* Watch.RequestWatch;
      const changes = yield* Changes.DependencyChanges;
      const input = yield* f.send("observe");
      const initial = yield* watch.observe({
        originEnvironmentId: "local",
        operationId: input.operationId,
        timeoutMs: 0,
      });
      const waiting = yield* watch
        .observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          afterToken: initial.token,
          timeoutMs: Infinity,
        })
        .pipe(Effect.forkScoped);
      yield* makeCommit(
        f.sql,
        f.store,
        changes,
      )(
        f.store.answer(
          f.receiver.id,
          input.requestId,
          "fulfilled",
          "Explicit answer",
          f.receiverRun.id,
        ),
      );
      const observed = yield* Fiber.join(waiting);
      assert.equal(observed.outcome, "fulfilled");
      assert.equal(observed.result, "Explicit answer");
      assert.equal(
        (yield* watch.observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          timeoutMs: 0,
        })).outcome,
        "fulfilled",
      );
    }).pipe(Effect.provide(layer())),
);

/** A watch whose ports are partly replaced; the shared layer's own watch keeps the real ones. */
const watchWith = Effect.fnUntraced(function* (
  ports: Partial<Context.Service.Shape<typeof Orchestrator.OrchestratorV2>>,
) {
  const core = yield* Orchestrator.OrchestratorV2;
  return yield* Watch.RequestWatch.pipe(
    Effect.provide(
      Layer.fresh(Watch.layer).pipe(
        Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, { ...core, ...ports })),
      ),
    ),
  );
});

it.effect("streamed text and tool progress do not make a wait read the receiver again", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const core = yield* Orchestrator.OrchestratorV2;
    const settled = yield* Deferred.make<void>();
    let reads = 0;
    const watch = yield* watchWith({
      getThreadRecords: (threadId, fields, filter) =>
        Effect.suspend(() => {
          reads += 1;
          return core.getThreadRecords(threadId, fields, filter);
        }).pipe(
          // One read for the token, then the wait's own read and its repeat after subscribing.
          Effect.tap(() => (reads === 3 ? Deferred.succeed(settled, undefined) : Effect.void)),
        ),
    });
    const input = yield* f.send("streaming");
    const request = { originEnvironmentId: "local", operationId: input.operationId };
    const initial = yield* watch.observe({ ...request, timeoutMs: 0 });
    const waiting = yield* watch
      .observe({ ...request, afterToken: initial.token, timeoutMs: Infinity })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(settled);
    const scope = { threadId: f.receiver.id, runId: f.receiverRun.id };
    const reply = f.message("streaming-reply", f.receiverRun, "assistant");
    for (let index = 0; index < 20; index++) {
      yield* f.sink.write({
        events: [
          f.event({
            type: "message.updated",
            ...scope,
            payload: { ...reply, text: "x".repeat(index + 1), streaming: true },
          }),
          f.event({
            type: "turn-item.updated",
            ...scope,
            payload: {
              id: TurnItemId.make("item:command"),
              ...scope,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Command",
              startedAt: Fixture.time,
              completedAt: null,
              updatedAt: Fixture.time,
              type: "command_execution",
              input: "ls",
              output: "x".repeat(index + 1),
            },
          }),
        ],
      });
      yield* Effect.yieldNow;
    }
    yield* f.sink.write({
      events: [
        f.event({
          type: "run.updated",
          ...scope,
          payload: { ...f.receiverRun, status: "completed", completedAt: Fixture.time },
        }),
      ],
    });
    assert.equal((yield* Fiber.join(waiting)).observation, "receiver_idle_unanswered");
    assert.equal(reads, 4);
  }).pipe(Effect.provide(layer())),
);

it.effect("a wait ends with an error when the receiver's event stream is lost", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const watch = yield* watchWith({
      streamStoredEventsFrom: () =>
        Stream.fail(new Orchestrator.OrchestratorDomainEventStreamError({ cause: "overflow" })),
    });
    const input = yield* f.send("stream-loss");
    const request = { originEnvironmentId: "local", operationId: input.operationId };
    const initial = yield* watch.observe({ ...request, timeoutMs: 0 });
    const waiting = yield* watch
      .observe({ ...request, afterToken: initial.token, timeoutMs: Infinity })
      .pipe(Effect.exit, Effect.timeoutOption(60_000), Effect.forkScoped);
    yield* TestClock.adjust(60_000);
    const exit = yield* Fiber.join(waiting);
    assert.isTrue(exit._tag === "Some" && Exit.isFailure(exit.value), "the wait still hangs");
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "active to pending continuation to eventless decline is observed without treating either as an answer",
  () =>
    Effect.gen(function* () {
      const complete = yield* Deferred.make<void>();
      const subscribed = yield* Deferred.make<void>();
      let pending = false;
      const ports = {
        pending: () => Effect.sync(() => pending),
        await: Deferred.succeed(subscribed, undefined).pipe(
          Effect.andThen(Deferred.await(complete)),
        ),
      };
      yield* Effect.gen(function* () {
        const f = yield* Fixture.seed;
        const watch = yield* Watch.RequestWatch;
        const input = yield* f.send("continuation");
        const initial = yield* watch.observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          timeoutMs: 0,
        });
        pending = true;
        yield* f.sink.write({
          events: [
            f.event({
              type: "run.updated",
              threadId: f.receiver.id,
              runId: f.receiverRun.id,
              payload: { ...f.receiverRun, status: "completed", completedAt: Fixture.time },
            }),
          ],
        });
        const held = yield* watch.observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          timeoutMs: 0,
        });
        assert.equal(held.observation, "receiver_working");
        const waiting = yield* watch
          .observe({
            originEnvironmentId: "local",
            operationId: input.operationId,
            afterToken: held.token,
            timeoutMs: Infinity,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        pending = false;
        yield* Deferred.succeed(complete, undefined);
        const observed = yield* Fiber.join(waiting);
        assert.equal(observed.observation, "receiver_idle_unanswered");
        assert.equal(observed.outcome, null);
        assert.equal(observed.state, "pending");
        assert.notEqual(observed.token, initial.token);
      }).pipe(Effect.provide(layer(ports)));
    }),
);

it.effect(
  "a lost direct response reconciles without an admission row, and fences reject late direct delivery",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const watch = yield* Watch.RequestWatch;
      const local = f.requestInput("remote-direct");
      const { localDependency: _local, ...remote } = {
        ...local,
        originKind: "linked" as const,
        originEnvironmentId: "linked-origin",
      };
      yield* f.send("remote-direct", f.receiverRun, remote);
      const observed = yield* watch.observe({
        originEnvironmentId: "linked-origin",
        operationId: remote.operationId,
        fence: true,
        timeoutMs: 0,
      });
      assert.equal(observed.request?.messageId, remote.messageId);
      assert.equal(observed.admissionId, null);
      const missing = yield* watch.observe({
        originEnvironmentId: "linked-origin",
        operationId: "lost-before-arrival",
        fence: true,
        timeoutMs: 0,
      });
      assert.equal(missing.outcome, "not_sent");
      const refused = yield* f
        .send("late-direct", f.receiverRun, {
          ...remote,
          requestId: "late-request",
          operationId: "lost-before-arrival",
          messageId: MessageId.make("late-message"),
          commandId: "late-command",
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused));
    }).pipe(Effect.provide(layer())),
);

it.effect(
  "admission dispatching remains observed until its exact request binding exists; unrelated origins cannot read it",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const watch = yield* Watch.RequestWatch;
      const operation = "dispatch-gap";
      yield* f.sql`INSERT INTO jones_remote_admissions (id, client_id, idempotency_key, request_digest, binding_digest, envelope_json, status, command_id, created_at, updated_at, origin_environment_id, operation_id)
    VALUES ('admission-gap', 'session', 'key', 'digest', 'binding', '{}', 'dispatching', 'dispatch-command', '2026-10-26', '2026-10-26', 'linked-origin', ${operation})`;
      const dispatching = yield* watch.observe({
        originEnvironmentId: "linked-origin",
        operationId: operation,
        fence: true,
        timeoutMs: 0,
      });
      assert.equal(dispatching.observation, "admission_dispatching");
      assert.equal(dispatching.outcome, null);
      assert.equal(dispatching.admissionId, "admission-gap");
      const stranger = yield* watch.observe({
        originEnvironmentId: "other-origin",
        operationId: operation,
        timeoutMs: 0,
      });
      assert.equal(stranger.admissionId, null);
      const local = f.requestInput("gap-request");
      const { localDependency: _local, ...remote } = {
        ...local,
        originKind: "linked" as const,
        originEnvironmentId: "linked-origin",
        operationId: operation,
      };
      yield* f.send("gap-request", f.receiverRun, remote);
      yield* f.sql.withTransaction(
        f.store.answer(
          f.receiver.id,
          remote.requestId,
          "fulfilled",
          "Recovered explicit result",
          f.receiverRun.id,
        ),
      );
      const answered = yield* watch.observe({
        originEnvironmentId: "linked-origin",
        operationId: operation,
        fence: true,
        timeoutMs: 0,
      });
      assert.equal(answered.outcome, "fulfilled");
      assert.equal(answered.request?.requestId, remote.requestId);
    }).pipe(Effect.provide(layer())),
);

it.effect(
  "restart intent retains the exact original forwarding key, namespace and thread; unresolved states remain duties",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const input = {
        dependencyId: "restart-dependency",
        operationId: "restart-operation",
        waiterThreadId: f.waiter.id,
        waiterRunId: f.waiterRun.id,
        waiterGeneration: 0,
        targetEnvironmentId: "peer",
        targetThreadId: f.receiver.id,
        targetLabel: "Peer receiver",
        forwardedRequestKey: "fwd:original-key",
        requestDigest: "original-digest",
        scope: {
          environmentId: EnvironmentId.make("local"),
          requestNamespace: "original-namespace",
          thread: {
            threadId: f.waiter.id,
            providerSessionId: "original-session",
            providerInstanceId: f.waiter.providerInstanceId,
          },
        },
      };
      yield* f.sql.withTransaction(f.store.prepare(input));
      const sql = yield* SqlClient.SqlClient;
      const recovered = makeDependencyStore(sql, makeJonesTablePresence(sql));
      assert.deepEqual((yield* recovered.get(input.dependencyId))?.scope, input.scope);
      assert.equal(
        (yield* recovered.get(input.dependencyId))?.forwardedRequestKey,
        input.forwardedRequestKey,
      );
      assert.equal((yield* recovered.duties(f.waiter.id)).outgoing, 1);
      yield* sql.withTransaction(recovered.observe(input.dependencyId, 0, "unreachable"));
      assert.equal((yield* recovered.get(input.dependencyId))?.outcome, null);
      yield* sql.withTransaction(
        recovered.resolve(
          input.dependencyId,
          0,
          "unknown",
          "Observation ended; remote work may continue.",
        ),
      );
      assert.equal((yield* recovered.get(input.dependencyId))?.state, "resolved");
      assert.equal((yield* recovered.duties(f.waiter.id)).outgoing, 1);
    }).pipe(Effect.provide(layer())),
);

const failReceiverRun = (
  f: Effect.Success<typeof Fixture.seed>,
  startedAt: typeof Fixture.time | null,
) =>
  f.sink.write({
    events: [
      f.event({
        type: "turn-item.updated",
        threadId: f.receiver.id,
        runId: f.receiverRun.id,
        payload: {
          id: TurnItemId.make("item:receiver-failure"),
          threadId: f.receiver.id,
          runId: f.receiverRun.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Workspace preparation failed",
          startedAt: Fixture.time,
          completedAt: Fixture.time,
          updatedAt: Fixture.time,
          type: "error",
          failure: {
            class: "transport_error",
            message: "The original writer has no exact captured retirement binding.",
            code: null,
            retryable: null,
          },
        },
      }),
      f.event({
        type: "run.updated",
        threadId: f.receiver.id,
        runId: f.receiverRun.id,
        payload: { ...f.receiverRun, status: "failed", startedAt, completedAt: Fixture.time },
      }),
    ],
  });

it.effect(
  "ends a request whose receiving run failed before starting, with the reason, and resolves the waiter",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const watch = yield* Watch.RequestWatch;
      const input = yield* f.send("failed-before-start");
      const waiting = yield* watch
        .observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          afterToken: (yield* watch.observe({
            originEnvironmentId: "local",
            operationId: input.operationId,
            timeoutMs: 0,
          })).token,
          timeoutMs: Infinity,
        })
        .pipe(Effect.forkScoped);
      yield* failReceiverRun(f, null);
      const observed = yield* Fiber.join(waiting);
      assert.equal(observed.state, "answered");
      assert.equal(observed.outcome, "dropped");
      assert.equal(observed.request?.state, "dropped");
      assert.include(observed.result ?? "", "failed before it started");
      assert.include(
        observed.result ?? "",
        "Workspace preparation failed: The original writer has no exact captured retirement binding.",
      );
      assert.include(observed.result ?? "", "was not retried");
      // The waiter's dependency is resolved in the same commit, which is what wakes it.
      const dependency = yield* f.store.get("dependency:failed-before-start");
      assert.equal(dependency?.state, "resolved");
      assert.equal(dependency?.outcome, "dropped");
      assert.equal(dependency?.result, observed.result);
      // A repeated observation reads the same durable answer.
      const again = yield* watch.observe({
        originEnvironmentId: "local",
        operationId: input.operationId,
        timeoutMs: 0,
      });
      assert.equal(again.result, observed.result);
      assert.equal(again.token, observed.token);
    }).pipe(Effect.provide(layer())),
);

it.effect("says a run that failed after starting may have acted on the request", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const watch = yield* Watch.RequestWatch;
    const input = yield* f.send("failed-after-start");
    yield* failReceiverRun(f, Fixture.time);
    const observed = yield* watch.observe({
      originEnvironmentId: "local",
      operationId: input.operationId,
      timeoutMs: 0,
    });
    assert.equal(observed.outcome, "dropped");
    assert.include(observed.result ?? "", "may have acted on it before failing");
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps a request pending while a failed run still has a restart continuation", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const watch = yield* Watch.RequestWatch;
    const input = yield* f.send("failed-continuing");
    yield* failReceiverRun(f, Fixture.time);
    const observed = yield* watch.observe({
      originEnvironmentId: "local",
      operationId: input.operationId,
      timeoutMs: 0,
    });
    assert.equal(observed.state, "pending");
    assert.equal(observed.observation, "receiver_working");
    assert.equal((yield* f.store.get("dependency:failed-continuing"))?.state, "awaiting");
  }).pipe(Effect.provide(layer({ pending: () => Effect.succeed(true), await: Effect.never }))),
);

it.effect(
  "waits for a failover that may still answer, then ends the request when it does not",
  () => {
    let continuing = true;
    return Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const watch = yield* Watch.RequestWatch;
      const input = yield* f.send("failed-failover");
      yield* failReceiverRun(f, Fixture.time);
      const first = yield* watch.observe({
        originEnvironmentId: "local",
        operationId: input.operationId,
        timeoutMs: 0,
      });
      assert.equal(first.state, "pending");
      assert.equal((yield* f.store.get("dependency:failed-failover"))?.state, "awaiting");
      const waiting = yield* watch
        .observe({
          originEnvironmentId: "local",
          operationId: input.operationId,
          afterToken: first.token,
          timeoutMs: Infinity,
        })
        .pipe(Effect.forkScoped);
      // The failover declines without recording an event; the watch looks again by itself.
      continuing = false;
      yield* TestClock.adjust("30 seconds");
      const observed = yield* Fiber.join(waiting);
      assert.equal(observed.outcome, "dropped");
      assert.include(observed.result ?? "", "Workspace preparation failed");
    }).pipe(
      Effect.provide(
        layer({
          pending: () => Effect.succeed(false),
          await: Effect.void,
          resultPending: () => Effect.sync(() => continuing),
        }),
      ),
    );
  },
);

it.effect("ends the request once a failover has had its time, and waits for a later run", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const watch = yield* Watch.RequestWatch;
    const input = yield* f.send("failed-grace");
    yield* failReceiverRun(f, Fixture.time);
    const observe = watch.observe({
      originEnvironmentId: "local",
      operationId: input.operationId,
      timeoutMs: 0,
    });
    // Another run on the thread may still answer, however long it takes.
    const later = f.run("receiver-later", f.receiver.id, "running", 2);
    yield* f.sink.write({
      events: [
        f.event({ type: "run.created", threadId: f.receiver.id, runId: later.id, payload: later }),
      ],
    });
    yield* TestClock.setTime(DateTime.toEpochMillis(Fixture.time) + 60 * 60_000);
    assert.equal((yield* observe).state, "pending");
    yield* f.sink.write({
      events: [
        f.event({
          type: "run.updated",
          threadId: f.receiver.id,
          runId: later.id,
          payload: { ...later, status: "completed", completedAt: Fixture.time },
        }),
      ],
    });
    // Nothing is running and the failover never decided: its time is up.
    assert.equal((yield* observe).outcome, "dropped");
  }).pipe(
    Effect.provide(
      layer({
        pending: () => Effect.succeed(false),
        await: Effect.void,
        resultPending: () => Effect.succeed(true),
      }),
    ),
  ),
);

describe("MCP dependency construction", () => {
  // These cases observe missing or already-answered requests, without provider runs.
  const observationPorts = Layer.mock(Orchestrator.OrchestratorV2)({
    ...unusedCorePorts(),
    getThreadEventSequence: () => Effect.succeed(0),
    streamStoredEventsFrom: () => Stream.never,
  });

  it.effect("standalone MCP dependencies construct a real request watcher and durable fence", () =>
    Effect.gen(function* () {
      const watcher = yield* Watch.RequestWatch;
      const input = {
        originEnvironmentId: "standalone-origin",
        operationId: "unaccepted-operation",
        timeoutMs: 0,
      };
      const fenced = yield* watcher.observe({ ...input, fence: true });
      assert.equal(fenced.state, "not_sent");
      assert.equal(fenced.outcome, "not_sent");
      const readback = yield* watcher.observe(input);
      assert.equal(readback.outcome, "not_sent");
      assert.equal(readback.token, fenced.token);
    }).pipe(
      Effect.provide(
        McpDependencies.layer.pipe(
          Layer.provide(observationPorts),
          Layer.provide(Sqlite.layerMemory),
        ),
      ),
    ),
  );

  it.effect("MCP and runtime construction share the event sink's dependency notification bus", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        const runtime = yield* Layer.buildWithMemoMap(Fixture.layer, memoMap, scope);
        const fixture = yield* Fixture.seed.pipe(Effect.provide(runtime));
        const mcp = yield* Layer.buildWithMemoMap(
          McpDependencies.layer.pipe(
            Layer.provide(observationPorts),
            Layer.provide(Layer.succeedContext(runtime)),
          ),
          memoMap,
          scope,
        );
        const runtimeChanges = Context.get(runtime, Changes.DependencyChanges);
        const mcpChanges = Context.get(mcp, Changes.DependencyChanges);
        assert.strictEqual(mcpChanges, runtimeChanges);
        const subscription = yield* runtimeChanges.subscribe;
        const request = yield* fixture.send("composition");
        const opened = yield* PubSub.take(subscription);
        assert.include(opened.threadIds, fixture.waiter.id);
        assert.include(opened.threadIds, fixture.receiver.id);
        yield* makeCommit(
          fixture.sql,
          fixture.store,
          mcpChanges,
        )(
          fixture.store.answer(
            fixture.receiver.id,
            request.requestId,
            "fulfilled",
            "Shared composition answer",
            fixture.receiverRun.id,
          ),
        );
        const answered = yield* PubSub.take(subscription);
        assert.include(answered.threadIds, fixture.waiter.id);
        assert.include(answered.threadIds, fixture.receiver.id);
        const observed = yield* Context.get(mcp, Watch.RequestWatch).observe({
          originEnvironmentId: "local",
          operationId: request.operationId,
          timeoutMs: 0,
        });
        assert.equal(observed.outcome, "fulfilled");
        assert.equal(observed.result, "Shared composition answer");
      }),
    ),
  );
});
