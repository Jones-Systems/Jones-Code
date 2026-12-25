import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as SupersededTerminalTrace from "./SupersededTerminalTrace.ts";
import * as RestartPreparation from "./RestartPreparation.ts";
import { SteerOutcomeUnknown } from "./LateSteer.ts";
import {
  ProviderAdapterCloseSessionError,
  type RuntimeRetirementReceipt,
} from "@t3tools/provider-core/server/ProviderAdapter";

const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(Sqlite.layerMemory),
);
const eventLayer = EventSink.layer.pipe(Layer.provideMerge(stores));
const testLayer = RestartPreparation.layer.pipe(Layer.provideMerge(eventLayer));

const fixture = (includeOldRoot = false) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const preparation = yield* RestartPreparation.RestartPreparation;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:restart-preparation");
    const runId = RunId.make("run:restart-preparation");
    const oldAttemptId = RunAttemptId.make("attempt:old");
    const attemptId = RunAttemptId.make("attempt:new");
    const nodeId = NodeId.make("node:new");
    const providerTurnId = ProviderTurnId.make("turn:old");
    const providerThreadId = ProviderThreadId.make("provider-thread:restart");
    const providerSessionId = ProviderSessionId.make("session:old");
    const providerInstanceId = ProviderInstanceId.make("instance-old");
    const driver = ProviderDriverKind.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
    const common = { threadId, occurredAt: now };
    const run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("message:initial"),
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "starting" as const,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const attempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 2,
      rootNodeId: nodeId,
      providerInstanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "steering_restart" as const,
      status: "pending" as const,
      providerSettlement: null,
      startedAt: null,
      completedAt: null,
    };
    const node = {
      id: nodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "root_turn" as const,
      status: "pending" as const,
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: null,
      completedAt: null,
    };
    const oldTurn = {
      id: providerTurnId,
      providerThreadId,
      nodeId: NodeId.make("node:old"),
      runAttemptId: oldAttemptId,
      nativeTurnRef: { driver, nativeId: "native-turn:old", strength: "strong" as const },
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
    };
    const binding = {
      threadId,
      providerThreadId,
      providerSessionId,
      providerInstanceId,
      driver,
      nativeThreadId: "native-thread:old",
      runtimeGeneration: "generation:old",
    };
    const initial: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        ...common,
        id: EventId.make("fixture:thread"),
        type: "thread.created",
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:fixture"),
          title: "Fixture",
          providerInstanceId,
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        ...common,
        id: EventId.make("fixture:provider-thread"),
        type: "provider-thread.updated",
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: ProviderSessionId.make("session:new"),
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: binding.nativeThreadId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          runtimeIdentity: {
            runtimeGeneration: binding.runtimeGeneration,
            requested: {
              providerInstanceId,
              providerDriver: driver,
              model: "fixture",
              serviceTier: null,
            },
            observed: {
              backend: { status: "unknown" },
              model: { status: "unknown" },
              account: { status: "unknown" },
              serviceTier: { status: "unknown" },
            },
          },
        },
      },
      {
        ...common,
        id: EventId.make("fixture:old-attempt"),
        type: "run-attempt.created",
        payload: {
          ...attempt,
          id: oldAttemptId,
          rootNodeId: oldTurn.nodeId,
          attemptOrdinal: 1,
          providerTurnId,
          status: "superseded",
          startedAt: now,
          completedAt: now,
        },
      },
      {
        ...common,
        id: EventId.make("fixture:old-turn"),
        type: "provider-turn.updated",
        payload: oldTurn,
      },
    ];
    yield* sink.write({ events: initial });
    const commandId = CommandId.make("command:restart-preparation");
    yield* sink.write({
      commandId,
      events: [
        { ...common, id: EventId.make("fixture:run"), type: "run.updated", payload: run },
        {
          ...common,
          id: EventId.make("fixture:attempt"),
          type: "run-attempt.created",
          payload: attempt,
        },
        ...(includeOldRoot
          ? [
              {
                ...common,
                id: EventId.make("fixture:old-node"),
                type: "node.updated" as const,
                payload: {
                  ...node,
                  id: oldTurn.nodeId,
                  rootNodeId: oldTurn.nodeId,
                  status: "interrupted" as const,
                  completedAt: now,
                },
              },
            ]
          : []),
        { ...common, id: EventId.make("fixture:node"), type: "node.updated", payload: node },
      ],
    });
    const effect = {
      id: "effect:restart-preparation",
      commandId,
      threadId,
      request: {
        type: "provider-turn.restart" as const,
        providerSessionId,
        providerThreadId,
        providerTurnId,
        interruptedAttemptId: oldAttemptId,
        runId,
        sessionTransition: {
          type: "replace" as const,
          replacementProviderSessionId: ProviderSessionId.make("session:new"),
        },
      },
      status: "running" as const,
      attemptCount: 1,
      leaseOwner: "worker",

      availableAt: DateTime.formatIso(now),
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
      completedAt: null,
      lastError: null,
    } satisfies EffectOutbox.OrchestrationEffectV2;
    const completeOld = sink
      .write({
        events: [
          {
            ...common,
            id: EventId.make("fixture:terminal"),
            type: "provider-turn.updated",
            payload: { ...oldTurn, status: "interrupted", completedAt: now },
          },
        ],
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new RestartPreparation.RestartPreparationError({ threadId, stage: "terminal", cause }),
        ),
      );
    const target = { threadId, ...effect.request };
    return {
      sink,
      projections,
      preparation,
      effect,
      target,
      completeOld,
      run,
      attempt,
      node,
      now,
      binding,
    };
  });

it.effect(
  "waits the elapsed terminal budget, observes a racing persisted terminal, and accepts preexisting evidence",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const wait = RestartPreparation.awaitRestartTerminal({
        target: f.target,
        projections: f.projections,
        sink: f.sink,
      });
      const fiber = yield* wait.pipe(Effect.forkScoped);
      yield* TestClock.adjust(29_999);
      assert.isUndefined(fiber.pollUnsafe());
      yield* f.completeOld;
      yield* Fiber.join(fiber);
      yield* wait;
    }).pipe(Effect.provide(testLayer)),
);

it.effect("fails at 30 seconds without terminal evidence", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const fiber = yield* RestartPreparation.awaitRestartTerminal({
      target: f.target,
      projections: f.projections,
      sink: f.sink,
    }).pipe(Effect.exit, Effect.forkScoped);
    yield* TestClock.adjust(RestartPreparation.RESTART_TERMINAL_TIMEOUT_MS);
    const result = yield* Fiber.join(fiber);
    assert.isTrue(Exit.isFailure(result));
    if (Exit.isFailure(result))
      assert.equal(
        RestartPreparation.findRestartPreparationFailure(result.cause)?._tag,
        "RestartPreparationError",
      );
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["interrupt", "detach", "cancel"] as const)(
  "fails only the pending successor after %s and retains old uncertainty",
  (stage) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const calls: string[] = [];
      const run = f.preparation.run({
        effect: f.effect,
        interrupt:
          stage === "interrupt"
            ? Effect.fail(
                new RestartPreparation.RestartPreparationError({
                  threadId: f.target.threadId,
                  stage: "interrupt",
                  cause: "ambiguous interrupt",
                }),
              )
            : stage === "cancel"
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : f.completeOld,
        detach: Effect.sync(() => calls.push("detach")).pipe(
          Effect.andThen(
            Effect.fail(
              new RestartPreparation.RestartPreparationError({
                threadId: f.target.threadId,
                stage: "detach",
                cause: "unknown detach",
              }),
            ),
          ),
        ),
        start: Effect.sync(() => {
          calls.push("start");
        }),
      });
      if (stage === "cancel") {
        const fiber = yield* run.pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      } else assert.isTrue(Exit.isFailure(yield* Effect.exit(run)));
      const rows = yield* f.projections.getThreadRecords(f.target.threadId, [
        "runs",
        "attempts",
        "nodes",
        "providerTurns",
      ]);
      assert.equal(rows.runs[0]?.status, "failed");
      assert.equal(rows.attempts.find((a) => a.id === f.attempt.id)?.providerSettlement, null);
      assert.equal(
        rows.attempts.find((a) => a.id === f.target.interruptedAttemptId)?.status,
        "superseded",
      );
      assert.notInclude(calls, "start");
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      yield* f.preparation.resolveAfterTeardown({ ...f.binding, runtimeGeneration: "wrong" });
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      if (stage === "detach") {
        yield* f.preparation.resolveAfterTeardown(f.binding);
      } else yield* f.completeOld;
      yield* f.preparation.assertThreadOpen(f.target.threadId);
      assert.equal(
        (yield* f.projections.getThreadRecords(f.target.threadId, ["runs"])).runs[0]?.status,
        "failed",
      );
      yield* f.preparation.run({
        effect: f.effect,
        interrupt: Effect.die("no replay"),
        detach: Effect.die("no replay"),
        start: Effect.die("no revival"),
      });
    }).pipe(Effect.provide(testLayer)),
);

it.effect("orders preparation and starts once; a newer successor survives stale cleanup", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const calls: string[] = [];
    yield* f.preparation.run({
      effect: f.effect,
      interrupt: Effect.sync(() => {
        calls.push("interrupt");
      }).pipe(Effect.andThen(f.completeOld)),
      detach: Effect.sync(() => {
        calls.push("detach");
      }),
      start: Effect.sync(() => {
        calls.push("start");
      }),
    });
    assert.deepEqual(calls, ["interrupt", "detach", "start"]);
    const newer = { ...f.run, activeAttemptId: RunAttemptId.make("attempt:newer") };
    const result = yield* Effect.exit(
      f.preparation.run({
        effect: f.effect,
        interrupt: f.sink
          .write({
            events: [
              {
                id: EventId.make("fixture:newer"),
                type: "run.updated",
                threadId: f.target.threadId,
                occurredAt: f.now,
                payload: newer,
              },
            ],
          })
          .pipe(
            Effect.orDie,
            Effect.andThen(
              Effect.fail(
                new RestartPreparation.RestartPreparationError({
                  threadId: f.target.threadId,
                  stage: "interrupt",
                  cause: "ambiguous interrupt",
                }),
              ),
            ),
          ),
        detach: Effect.die("no detach"),
        start: Effect.die("no start"),
      }),
    );
    assert.isTrue(Exit.isFailure(result));
    assert.deepEqual(
      (yield* f.projections.getThreadRecords(f.target.threadId, ["runs"])).runs[0],
      newer,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "records one bounded steer explanation without changing native settlement or batch identity",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const effect = {
        ...f.effect,
        request: {
          type: "provider-turn.steer-batch" as const,
          providerSessionId: f.target.providerSessionId,
          providerThreadId: f.target.providerThreadId,
          providerTurnId: f.target.providerTurnId,
          messageId: f.run.userMessageId,
          messageIds: [f.run.userMessageId, MessageId.make("message:second")],
        },
      };
      const error = new SteerOutcomeUnknown({
        instanceId: f.binding.providerInstanceId,
        nativeThreadId: f.binding.nativeThreadId,
        nativeTurnId: "native-turn:old",
      });
      yield* f.preparation.recordSteerFailure(effect, error);
      assert.lengthOf(
        (yield* f.projections.getThreadRecords(f.target.threadId, ["turnItems"])).turnItems,
        0,
      );
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("fixture:steer-current"),
            type: "run.updated",
            threadId: f.target.threadId,
            occurredAt: f.now,
            payload: {
              ...f.run,
              activeAttemptId: f.target.interruptedAttemptId,
              status: "running",
            },
          },
        ],
      });
      yield* f.preparation.recordSteerFailure(effect, error);
      yield* f.preparation.recordSteerFailure(effect, error);
      const rows = yield* f.projections.getThreadRecords(f.target.threadId, [
        "turnItems",
        "runs",
        "attempts",
        "providerTurns",
      ]);
      assert.lengthOf(rows.turnItems, 1);
      assert.equal(rows.runs[0]?.status, "running");
      assert.equal(rows.providerTurns[0]?.status, "running");
      assert.equal(rows.attempts.find((a) => a.id === f.attempt.id)?.providerSettlement, null);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("selects the committed successor root when the command records the old root first", () =>
  Effect.gen(function* () {
    const f = yield* fixture(true);
    const calls: string[] = [];
    yield* f.preparation.run({
      effect: f.effect,
      interrupt: f.completeOld.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            calls.push("interrupt");
          }),
        ),
      ),
      detach: Effect.sync(() => {
        calls.push("detach");
      }),
      start: Effect.sync(() => {
        calls.push("start");
      }),
    });
    assert.deepEqual(calls, ["interrupt", "detach", "start"]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([false, true])(
  "a shared-producer detach timeout retains the original observer without a process Stop capture (wrong receipt=%s)",
  (wrongReceipt) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const acknowledged = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
      const state = {
        detachStarted: false,
        captures: 0,
        detachCalls: 0,
        cleanupCalls: 0,
        missingRuntime: false,
        observations: 0,
      };
      const retirement = {
        binding: f.binding,
        awaitRetired: Effect.gen(function* () {
          state.observations++;
          if (state.observations === 1)
            return yield* new ProviderAdapterCloseSessionError({
              driver: f.binding.driver,
              providerSessionId: f.binding.providerSessionId,
              cause: "synthetic_recoverable_observation_failure",
            });
          const receipt = yield* Deferred.await(closed);
          state.cleanupCalls++;
          return receipt;
        }),
      };
      const worker = yield* f.preparation
        .run({
          effect: f.effect,
          interrupt: f.completeOld,
          detach: Effect.gen(function* () {
            state.detachStarted = true;
            state.detachCalls++;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(acknowledged);
            return yield* Effect.never;
          }).pipe(
            Effect.timeoutOrElse({
              duration: "3 seconds",
              orElse: () =>
                Effect.fail(
                  new RestartPreparation.RestartPreparationError({
                    threadId: f.target.threadId,
                    stage: "detach",
                    cause: "synthetic_detach_deadline",
                  }),
                ),
            }),
          ),
          captureRetirement: () =>
            Effect.sync(() => {
              state.captures++;
              return state.detachStarted && !state.missingRuntime ? retirement : null;
            }),
          start: Effect.die("the failed successor must not start"),
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Deferred.succeed(acknowledged, undefined);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* Fiber.join(worker))._tag, "Failure");
      assert.equal(state.captures, 2);
      assert.equal(yield* f.preparation.captureHeldRuntimeStop(f.target.threadId), null);
      state.missingRuntime = true;
      const held = yield* f.preparation.assertThreadOpen(f.target.threadId).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(held));
      if (Exit.isFailure(held)) {
        const failure = RestartPreparation.findRestartPreparationFailure(held.cause);
        assert.equal(failure?._tag, "RestartThreadHeld");
        if (failure?._tag === "RestartThreadHeld") assert.equal(failure.stage, "detach");
      }
      assert.equal(state.cleanupCalls, 0);
      const receipt: RuntimeRetirementReceipt = {
        binding: wrongReceipt ? { ...f.binding, runtimeGeneration: "successor" } : f.binding,
        evidence: "thread_closed",
      };
      yield* Deferred.succeed(closed, receipt);
      yield* TestClock.adjust("1 second");
      assert.equal(state.observations, 2);
      assert.equal(state.cleanupCalls, 1);
      assert.equal(state.detachCalls, 1);
      assert.equal(state.captures, 2);
      const open = yield* f.preparation.assertThreadOpen(f.target.threadId).pipe(Effect.result);
      assert.equal(open._tag, wrongReceipt ? "Failure" : "Success");
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([undefined, ...SupersededTerminalTrace.reasons])(
  "reports the inner terminal stage and finite reason while retaining the interrupt hold: %s",
  (reason) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.sink.supersededTerminalTrace!.record(
        {
          ...f.target,
          providerTurnId: ProviderTurnId.make("unrelated-turn"),
        },
        "origin",
      );
      if (reason !== undefined) f.sink.supersededTerminalTrace!.record(f.target, reason);
      const calls: string[] = [];
      const observing = yield* Deferred.make<void>();
      const fiber = yield* f.preparation
        .run({
          effect: f.effect,
          interrupt: Deferred.succeed(observing, undefined).pipe(Effect.andThen(awaitOld())),
          detach: Effect.sync(() => {
            calls.push("detach");
          }),
          start: Effect.sync(() => {
            calls.push("start");
          }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      function awaitOld() {
        return RestartPreparation.awaitRestartTerminal({
          target: f.target,
          projections: f.projections,
          sink: f.sink,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new RestartPreparation.RestartPreparationError({
                threadId: f.target.threadId,
                stage: "terminal",
                cause,
              }),
          ),
        );
      }
      yield* Deferred.await(observing);
      yield* TestClock.adjust(RestartPreparation.RESTART_TERMINAL_TIMEOUT_MS);
      const result = yield* Fiber.join(fiber);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result))
        assert.equal(
          RestartPreparation.findRestartPreparationFailure(result.cause)?.stage,
          "terminal",
        );
      const rows = yield* f.projections.getThreadRecords(f.target.threadId, [
        "turnItems",
        "runs",
        "attempts",
      ]);
      const failure = rows.turnItems.find((item) => item.type === "error");
      assert.equal(failure?.type, "error");
      if (failure?.type === "error") {
        assert.equal(
          failure.failure.code,
          `restart_terminal_unpersisted_${reason ?? "none_observed"}`,
        );
        assert.include(failure.failure.message, "during terminal");
        assert.include(failure.failure.message, "Durable terminal confirmation");
      }
      const held = yield* f.preparation.assertThreadOpen(f.target.threadId).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(held));
      if (Exit.isFailure(held))
        assert.equal(
          RestartPreparation.findRestartPreparationFailure(held.cause)?.stage,
          "interrupt",
        );
      assert.deepEqual(calls, []);
      yield* f.completeOld;
      yield* f.preparation.assertThreadOpen(f.target.threadId);
      assert.deepEqual(
        (yield* f.projections.getThreadRecords(f.target.threadId, ["runs", "attempts"])).runs,
        rows.runs,
      );
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([false, true])(
  "delayed retirement starts the recorded successor only for its exact binding (wrong receipt=%s)",
  (wrongReceipt) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const observing = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
      const calls: string[] = [];
      let detaching = false;
      const worker = yield* f.preparation
        .run({
          effect: f.effect,
          interrupt: f.completeOld,
          detach: Effect.gen(function* () {
            detaching = true;
            calls.push("detach");
            yield* Deferred.succeed(entered, undefined);
            return yield* new RestartPreparation.RestartPreparationError({
              threadId: f.target.threadId,
              stage: "detach",
              cause: "synthetic caller deadline",
            });
          }),
          captureRetirement: () =>
            Effect.sync(() =>
              detaching
                ? {
                    binding: f.binding,
                    awaitRetired: Effect.gen(function* () {
                      yield* Deferred.succeed(observing, undefined);
                      return yield* Deferred.await(closed);
                    }),
                  }
                : null,
            ),
          start: Effect.sync(() => {
            calls.push("start");
          }),
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Deferred.await(observing);
      assert.deepEqual(calls, ["detach"]);
      yield* TestClock.adjust("64 seconds");
      const receipt: RuntimeRetirementReceipt = {
        binding: wrongReceipt ? { ...f.binding, runtimeGeneration: "successor" } : f.binding,
        evidence: "thread_closed",
      };
      yield* Deferred.succeed(closed, receipt);
      const result = yield* Fiber.join(worker);
      assert.equal(result._tag, wrongReceipt ? "Failure" : "Success");
      assert.deepEqual(calls, wrongReceipt ? ["detach"] : ["detach", "start"]);
      if (!wrongReceipt) yield* f.preparation.assertThreadOpen(f.target.threadId);
    }).pipe(Effect.provide(testLayer)),
);

/** Fails the detach before any retirement is captured, so the hold is set with no observer. */
const holdWithoutRetirement = (
  f: Effect.Success<ReturnType<typeof fixture>>,
  proofs: Partial<
    Pick<
      Parameters<RestartPreparation.RestartPreparation["Service"]["run"]>[0],
      "captureRetirement" | "proveWriterEnded"
    >
  > = {},
  beforeHold: Effect.Effect<unknown> = Effect.void,
) =>
  Effect.gen(function* () {
    const result = yield* f.preparation
      .run({
        effect: f.effect,
        interrupt: f.completeOld,
        detach: beforeHold.pipe(
          Effect.andThen(
            Effect.fail(
              new RestartPreparation.RestartPreparationError({
                threadId: f.target.threadId,
                stage: "detach",
                cause: "synthetic detach deadline",
              }),
            ),
          ),
        ),
        ...proofs,
        start: Effect.die("the failed successor must not start"),
      })
      .pipe(Effect.result);
    assert.equal(result._tag, "Failure");
  });

const assertHeld = (f: Effect.Success<ReturnType<typeof fixture>>) =>
  f.preparation.assertThreadOpen(f.target.threadId).pipe(
    Effect.flip,
    Effect.tap((error) => Effect.sync(() => assert.equal(error._tag, "RestartThreadHeld"))),
  );

const recordStop = (
  f: Effect.Success<ReturnType<typeof fixture>>,
  command: string,
  result: "stopped" | "unknown",
  binding = f.binding,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const identity = JSON.stringify({
      request: { threadId: binding.threadId, target: { binding } },
    });
    yield* sql`INSERT INTO jones_runtime_stop_intents(command_id,thread_id,identity_json) VALUES (${command},${binding.threadId},${identity})`;
    yield* sql`INSERT INTO jones_runtime_stop_observations(command_id,phase,result) VALUES (${command},'completed',${result})`;
  }).pipe(Effect.orDie);

it.effect("an owner Stop that finished before the hold was set reopens the thread", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    // Stop reports its teardown once, while there is no hold to clear.
    const stop = recordStop(f, "stop:exact", "stopped").pipe(
      Effect.andThen(f.preparation.resolveAfterTeardown(f.binding)),
      Effect.provideService(SqlClient.SqlClient, yield* SqlClient.SqlClient),
    );
    yield* holdWithoutRetirement(f, {}, stop);
    yield* f.preparation.assertThreadOpen(f.target.threadId);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a Stop of another runtime, or one with an unknown result, keeps the hold", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* holdWithoutRetirement(f);
    yield* recordStop(f, "stop:unknown", "unknown");
    yield* recordStop(f, "stop:successor", "stopped", {
      ...f.binding,
      runtimeGeneration: "generation:successor",
    });
    yield* assertHeld(f);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the hold clears once the old runtime is proved ended, never by waiting", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const generations: Array<string | undefined> = [];
    let ended = false;
    yield* holdWithoutRetirement(f, {
      captureRetirement: () => Effect.succeed(null),
      proveWriterEnded: (generation) =>
        Effect.sync(() => {
          generations.push(generation);
          return ended;
        }),
    });
    yield* assertHeld(f);
    yield* TestClock.adjust("6 hours");
    yield* assertHeld(f);
    ended = true;
    yield* f.preparation.assertThreadOpen(f.target.threadId);
    assert.deepEqual(new Set(generations), new Set([f.binding.runtimeGeneration]));
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["ready", "pending", "wrong capture", "wrong receipt"] as const)(
  "a retirement captured only after the hold clears it on its exact receipt (%s)",
  (mode) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const other = { ...f.binding, runtimeGeneration: "generation:successor" };
      const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
      let observations = 0;
      let captured = false;
      yield* holdWithoutRetirement(f, {
        captureRetirement: () =>
          Effect.sync(() =>
            captured
              ? {
                  binding: mode === "wrong capture" ? other : f.binding,
                  awaitRetired: Effect.suspend(() => {
                    observations += 1;
                    return Deferred.await(closed);
                  }),
                }
              : null,
          ),
      });
      yield* assertHeld(f);
      captured = true;
      const receipt: RuntimeRetirementReceipt = {
        binding: mode === "wrong receipt" ? other : f.binding,
        evidence: "producer_exited",
      };
      if (mode === "pending") {
        const first = yield* assertHeld(f).pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(first);
        yield* TestClock.adjust("6 hours");
        yield* assertHeld(f);
        yield* Deferred.succeed(closed, receipt);
        yield* TestClock.adjust("1 second");
      } else yield* Deferred.succeed(closed, receipt);
      if (mode === "ready" || mode === "pending")
        yield* f.preparation.assertThreadOpen(f.target.threadId);
      else {
        yield* assertHeld(f);
        yield* assertHeld(f);
      }
      assert.equal(observations, mode === "wrong capture" ? 0 : 1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { clearedBy: "Stop", captured: "late", observation: "pending" },
  { clearedBy: "Stop", captured: "late", observation: "failing" },
  { clearedBy: "Stop", captured: "before the hold", observation: "failing" },
  { clearedBy: "proof of closure", captured: "late", observation: "failing" },
] as const)(
  "clearing a hold by $clearedBy ends its $observation observer (captured $captured)",
  ({ clearedBy, captured, observation }) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let available = captured === "before the hold";
      let ended = false;
      let observations = 0;
      let running = 0;
      const awaitRetired = Effect.suspend(() => {
        observations += 1;
        running += 1;
        return observation === "pending"
          ? Effect.never
          : Effect.fail(
              new ProviderAdapterCloseSessionError({
                driver: f.binding.driver,
                providerSessionId: f.binding.providerSessionId,
                cause: "synthetic unconfirmed exit",
              }),
            );
      }).pipe(Effect.ensuring(Effect.sync(() => (running -= 1))));
      yield* holdWithoutRetirement(f, {
        captureRetirement: () =>
          Effect.sync(() => (available ? { binding: f.binding, awaitRetired } : null)),
        proveWriterEnded: () => Effect.sync(() => ended),
      });
      available = true;
      const first = yield* assertHeld(f).pipe(Effect.forkScoped);
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(first);
      assert.isAbove(observations, 0);
      if (clearedBy === "Stop") yield* f.preparation.resolveAfterTeardown(f.binding);
      else ended = true;
      yield* f.preparation.assertThreadOpen(f.target.threadId);
      const before = observations;
      yield* TestClock.adjust("1 hour");
      assert.equal(observations, before);
      assert.equal(running, 0);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a Stop during the receipt lookup clears the hold and starts no observer", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const lookup = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
    let available = false;
    let observations = 0;
    yield* holdWithoutRetirement(f, {
      captureRetirement: () =>
        Effect.gen(function* () {
          if (!available) return null;
          yield* Deferred.succeed(lookup.entered, undefined);
          yield* Deferred.await(lookup.release);
          return {
            binding: f.binding,
            awaitRetired: Effect.suspend(() => {
              observations += 1;
              return Effect.never;
            }),
          };
        }),
    });
    available = true;
    const open = yield* f.preparation.assertThreadOpen(f.target.threadId).pipe(Effect.forkScoped);
    yield* Deferred.await(lookup.entered);
    yield* f.preparation.resolveAfterTeardown(f.binding);
    yield* Deferred.succeed(lookup.release, undefined);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(open);
    assert.equal(observations, 0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an observer outlives the interrupted start that began it", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const observed = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
    let available = false;
    yield* holdWithoutRetirement(f, {
      captureRetirement: () =>
        Effect.sync(() =>
          available
            ? {
                binding: f.binding,
                awaitRetired: Deferred.succeed(observed, undefined).pipe(
                  Effect.andThen(Deferred.await(closed)),
                ),
              }
            : null,
        ),
    });
    available = true;
    const start = yield* f.preparation.assertThreadOpen(f.target.threadId).pipe(Effect.forkScoped);
    yield* Deferred.await(observed);
    yield* Fiber.interrupt(start);
    const receipt: RuntimeRetirementReceipt = { binding: f.binding, evidence: "producer_exited" };
    yield* Deferred.succeed(closed, receipt);
    yield* TestClock.adjust("1 second");
    yield* f.preparation.assertThreadOpen(f.target.threadId);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["an earlier Stop", "later proof of closure", "neither"] as const)(
  "a captured retirement that never completes does not hide %s",
  (proof) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* Deferred.make<void>();
      let ended = false;
      let observations = 0;
      const stop = recordStop(f, "stop:exact", "stopped").pipe(
        Effect.andThen(f.preparation.resolveAfterTeardown(f.binding)),
        Effect.provideService(SqlClient.SqlClient, yield* SqlClient.SqlClient),
      );
      const failed = yield* holdWithoutRetirement(
        f,
        {
          captureRetirement: () =>
            Effect.succeed({
              binding: f.binding,
              awaitRetired: Effect.suspend(() => {
                observations += 1;
                return Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never));
              }),
            }),
          proveWriterEnded: () => Effect.sync(() => ended),
        },
        proof === "an earlier Stop" ? stop : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(failed);
      if (proof === "an earlier Stop")
        return yield* f.preparation.assertThreadOpen(f.target.threadId);
      yield* assertHeld(f);
      yield* TestClock.adjust("1 hour");
      yield* assertHeld(f);
      // The restart's own wait and the hold's one observer.
      assert.equal(observations, 2);
      if (proof === "neither") return;
      ended = true;
      yield* f.preparation.assertThreadOpen(f.target.threadId);
    }).pipe(Effect.provide(testLayer)),
);

/** A new server process over the same database: nothing held in memory carries over. */
const afterServerRestart = Layer.build(Layer.fresh(RestartPreparation.layer)).pipe(
  Effect.map(Context.get(RestartPreparation.RestartPreparation)),
);

const holdAtInterrupt = (f: Effect.Success<ReturnType<typeof fixture>>) =>
  f.preparation
    .run({
      effect: f.effect,
      interrupt: Effect.fail(
        new RestartPreparation.RestartPreparationError({
          threadId: f.target.threadId,
          stage: "interrupt",
          cause: "synthetic interrupt failure",
        }),
      ),
      detach: Effect.die("a failed interrupt must not detach"),
      start: Effect.die("the failed successor must not start"),
    })
    .pipe(Effect.flip);

it.effect("a server restart keeps an interrupt hold, whatever startup recovery then writes", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* holdAtInterrupt(f);
    const second = { ...f, preparation: yield* afterServerRestart };
    yield* assertHeld(second);
    // Recovery closes the leftover turn without hearing from the old provider.
    yield* f.completeOld;
    yield* assertHeld(second);
    yield* assertHeld({ ...f, preparation: yield* afterServerRestart });
    yield* recordStop(f, "stop:exact", "stopped");
    yield* second.preparation.assertThreadOpen(f.target.threadId);
    yield* (yield* afterServerRestart).assertThreadOpen(f.target.threadId);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* sql`SELECT * FROM jones_restart_holds`, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a release frees only the hold it names, for good, and records no Stop", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const { threadId } = f.target;
    const { runs } = yield* f.projections.getThreadRecords(threadId, ["runs"]);
    const release = (preparation: typeof f.preparation, holdId: string) =>
      preparation.releaseWithoutProof({
        threadId,
        holdId,
        refusedRun: runs.at(-1)!,
        releasedBy: { sessionId: "session-owner", subject: "owner", method: "bearer" },
        cutOff: () => Effect.void,
      });
    yield* holdAtInterrupt(f);
    const shown = (yield* f.preparation.readHold(threadId))!;
    const sql = yield* SqlClient.SqlClient;
    // The same restart was held again later, so the question the person saw is out of date.
    yield* sql`UPDATE jones_restart_holds SET created_at = '2030-01-01T00:00:00.000Z'`;
    const next = yield* afterServerRestart;
    assert.isNull(yield* release(next, shown.holdId));
    const current = (yield* next.readHold(threadId))!;
    assert.notEqual(current.holdId, shown.holdId);
    assert.isNotNull(yield* release(next, current.holdId));
    yield* next.assertThreadOpen(threadId);
    assert.isNull(yield* release(next, current.holdId));
    const later = yield* afterServerRestart;
    yield* later.assertThreadOpen(threadId);
    assert.deepEqual(
      yield* later.releasedProviderThreads(threadId),
      new Set([f.target.providerThreadId]),
    );
    assert.lengthOf(yield* sql`SELECT * FROM jones_restart_hold_releases`, 1);
    assert.deepEqual(yield* sql`SELECT * FROM jones_runtime_stop_observations`, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a turn that ended before the server restart leaves no hold behind", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* holdAtInterrupt(f);
    yield* f.completeOld;
    yield* (yield* afterServerRestart).assertThreadOpen(f.target.threadId);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([true, false])(
  "a server that shuts down after its old runtime ended (%s) saves only an unproved hold",
  (ended) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const server = yield* Scope.make();
      const first = yield* afterServerRestart.pipe(Effect.provideService(Scope.Scope, server));
      let proved = false;
      yield* holdWithoutRetirement(
        { ...f, preparation: first },
        { proveWriterEnded: () => Effect.sync(() => proved) },
      );
      proved = ended;
      yield* Scope.close(server, Exit.void);
      const next = yield* afterServerRestart;
      if (ended) yield* next.assertThreadOpen(f.target.threadId);
      else yield* assertHeld({ ...f, preparation: next });
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { cut: "an interrupt cut short by shutdown", stage: "interrupt", signalled: true, held: false },
  { cut: "a detach cut short by shutdown", stage: "detach", signalled: true, held: false },
  { cut: "an interrupt cancelled on its own", stage: "interrupt", signalled: false, held: true },
  { cut: "an interrupt that fails in a shutdown", stage: "fails", signalled: true, held: true },
] as const)("$cut leaves the thread held after a server restart: $held", (scenario) =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const scope = yield* Scope.make();
    const before = new Set(process.listeners("SIGTERM"));
    const server = {
      ...f,
      preparation: yield* afterServerRestart.pipe(Effect.provideService(Scope.Scope, scope)),
    };
    // Only this server hears it. A real signal would also reach the test runner.
    const heard = process.listeners("SIGTERM").filter((listener) => !before.has(listener));
    const entered = yield* Deferred.make<void>();
    const failing = yield* Deferred.make<void, RestartPreparation.RestartPreparationError>();
    const working = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(failing)),
    );
    const restart = yield* server.preparation
      .run({
        effect: f.effect,
        interrupt: scenario.stage === "detach" ? f.completeOld : working,
        detach: scenario.stage === "detach" ? working : Effect.die("not detached yet"),
        start: Effect.die("the replacement must not start"),
      })
      .pipe(Effect.exit, Effect.forkScoped);
    yield* Deferred.await(entered);
    if (scenario.signalled) for (const listener of heard) listener("SIGTERM");
    if (scenario.stage === "fails") {
      yield* Deferred.fail(
        failing,
        new RestartPreparation.RestartPreparationError({
          threadId: f.target.threadId,
          stage: "interrupt",
          cause: "synthetic interrupt failure",
        }),
      );
      yield* Fiber.join(restart);
    } else yield* Fiber.interrupt(restart);
    // Nothing starts beside the old turn while this server is still closing it.
    yield* assertHeld(server);
    yield* Scope.close(scope, Exit.void);
    const next = { ...f, preparation: yield* afterServerRestart };
    if (scenario.held) yield* assertHeld(next);
    else yield* next.preparation.assertThreadOpen(f.target.threadId);
  }).pipe(Effect.provide(testLayer)),
);
