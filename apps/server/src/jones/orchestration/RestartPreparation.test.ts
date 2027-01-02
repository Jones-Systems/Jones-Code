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
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as SupersededTerminalTrace from "./SupersededTerminalTrace.ts";
import * as RestartPreparation from "./RestartPreparation.ts";
import { CurrentTransferSource } from "../providerRetirement/transferSource.ts";
import {
  findTransferRefusal,
  ProviderTransferRefused,
} from "../providerRetirement/transferPreflight.ts";
import { SteerOutcomeUnknown } from "./LateSteer.ts";
import {
  ProviderAdapterCloseSessionError,
  type RuntimeRetirementReceipt,
} from "@t3tools/provider-core/server/ProviderAdapter";

const encodeStopIdentity = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      request: Schema.Struct({ target: Schema.Struct({ binding: ProviderRuntimeBinding }) }),
    }),
  ),
);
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

const failedDetach = (threadId: ThreadId, cause: unknown = "synthetic detach failure") =>
  Effect.fail(new RestartPreparation.RestartPreparationError({ threadId, stage: "detach", cause }));

/** A switch that stops at this stage; an ambiguous interrupt leaves the old turn running. */
const failedAt = <E>(
  stage: "interrupt" | "detach",
  f: {
    readonly target: { readonly threadId: ThreadId };
    readonly completeOld: Effect.Effect<void, E>;
  },
) =>
  stage === "detach"
    ? { interrupt: f.completeOld, detach: failedDetach(f.target.threadId) }
    : {
        interrupt: Effect.fail(
          new RestartPreparation.RestartPreparationError({
            threadId: f.target.threadId,
            stage,
            cause: "ambiguous interrupt",
          }),
        ),
        detach: Effect.die("nothing detaches after a failed interrupt"),
      };

const recordStopped = Effect.fn(function* (commandId: string, binding: ProviderRuntimeBinding) {
  const sql = yield* SqlClient.SqlClient;
  const identity = yield* encodeStopIdentity({ request: { target: { binding } } });
  yield* sql`INSERT INTO jones_runtime_stop_intents (command_id, thread_id, identity_json)
    VALUES (${commandId}, ${binding.threadId}, ${identity})`;
  yield* sql`INSERT INTO jones_runtime_stop_observations (command_id, phase, result)
    VALUES (${commandId}, 'completed', 'stopped')`;
});

it.effect.each([
  ["detach", "after"],
  ["interrupt", "after"],
  ["interrupt", "before"],
] as const)(
  "a held %s opens once the stop of its exact runtime is recorded (%s the hold)",
  ([stage, recorded]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* recordStopped("command:other", { ...f.binding, runtimeGeneration: "other" });
      if (recorded === "before") yield* recordStopped("command:held", f.binding);
      yield* f.preparation
        .run({
          effect: f.effect,
          ...failedAt(stage, f),
          start: Effect.die("the failed successor must not start"),
        })
        .pipe(Effect.exit);
      if (recorded === "after") {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
          "another runtime's stop is no proof",
        );
        yield* recordStopped("command:held", f.binding);
      }
      yield* f.preparation.assertThreadOpen(f.target.threadId);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["detach", false],
  ["detach", true],
  ["interrupt", false],
  ["interrupt", true],
] as const)(
  "a held %s observes a retirement published after it failed (wrong receipt=%s)",
  ([stage, wrongReceipt]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
      let published = false;
      let observations = 0;
      yield* f.preparation
        .run({
          effect: f.effect,
          ...failedAt(stage, f),
          captureRetirement: () =>
            Effect.sync(() =>
              published
                ? {
                    binding: f.binding,
                    awaitRetired: Effect.sync(() => observations++).pipe(
                      Effect.andThen(Deferred.await(closed)),
                    ),
                  }
                : null,
            ),
          start: Effect.die("the failed successor must not start"),
        })
        .pipe(Effect.exit);
      const check = Effect.exit(f.preparation.assertThreadOpen(f.target.threadId));
      assert.isTrue(Exit.isFailure(yield* check));
      published = true;
      assert.isTrue(Exit.isFailure(yield* check), "a pending retirement is no proof");
      assert.isTrue(Exit.isFailure(yield* check));
      const receipt: RuntimeRetirementReceipt = {
        binding: wrongReceipt ? { ...f.binding, runtimeGeneration: "successor" } : f.binding,
        evidence: "producer_exited",
      };
      yield* Deferred.succeed(closed, receipt);
      yield* TestClock.adjust("1 second");
      assert.equal(Exit.isSuccess(yield* check), !wrongReceipt);
      assert.equal(observations, 1, "one shared observer per hold");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("hold listeners hear each release once, until their scope closes", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const heard: Array<ThreadId> = [];
    const muted: Array<ThreadId> = [];
    yield* f.preparation.subscribeHoldReleased((threadId) => {
      heard.push(threadId);
      throw new Error("a broken listener must not keep the hold");
    });
    yield* f.preparation
      .subscribeHoldReleased((threadId) => muted.push(threadId))
      .pipe(Effect.scoped);
    yield* f.preparation
      .run({
        effect: f.effect,
        interrupt: f.completeOld,
        detach: failedDetach(f.target.threadId),
        start: Effect.die("the failed successor must not start"),
      })
      .pipe(Effect.exit);
    yield* f.preparation.resolveAfterTeardown({ ...f.binding, runtimeGeneration: "other" });
    assert.deepEqual(heard, []);
    yield* f.preparation.resolveAfterTeardown(f.binding);
    yield* f.preparation.resolveAfterTeardown(f.binding);
    yield* f.preparation.assertThreadOpen(f.target.threadId);
    assert.deepEqual(heard, [f.target.threadId]);
    assert.deepEqual(muted, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a transfer refused before anything was detached leaves no hold", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const result = yield* f.preparation
      .run({
        effect: f.effect,
        interrupt: f.completeOld,
        detach: failedDetach(
          f.target.threadId,
          new ProviderTransferRefused({
            providerSessionId: f.binding.providerSessionId,
            reason: "exit_unprovable",
          }),
        ),
        start: Effect.die("the failed successor must not start"),
      })
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(result));
    yield* f.preparation.assertThreadOpen(f.target.threadId);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["wrapped", "direct"] as const)(
  "a late transfer refusal from the retirement observer after detach timeout leaves no hold (%s)",
  (delivery) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const observing = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<
        RuntimeRetirementReceipt,
        ProviderAdapterCloseSessionError
      >();
      const refused = new ProviderTransferRefused({
        providerSessionId: f.binding.providerSessionId,
        reason: "exit_unprovable",
      });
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
            return yield* Effect.never;
          }).pipe(
            Effect.timeoutOrElse({
              duration: "10 seconds",
              orElse: () => failedDetach(f.target.threadId, "synthetic_detach_pending_timeout"),
            }),
          ),
          captureRetirement: () =>
            Effect.sync(() =>
              detaching
                ? {
                    binding: f.binding,
                    awaitRetired: Deferred.succeed(observing, undefined).pipe(
                      Effect.andThen(Deferred.await(settled)),
                    ),
                  }
                : null,
            ),
          start: Effect.sync(() => {
            calls.push("start");
          }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(observing);
      yield* TestClock.adjust("1 second");
      assert.isUndefined(worker.pollUnsafe());
      if (delivery === "wrapped") {
        yield* Deferred.fail(
          settled,
          new ProviderAdapterCloseSessionError({
            driver: f.binding.driver,
            providerSessionId: f.binding.providerSessionId,
            cause: refused,
          }),
        );
      } else {
        yield* Deferred.die(settled, refused);
      }
      const result = yield* Fiber.join(worker);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) assert.strictEqual(findTransferRefusal(result.cause), refused);
      assert.deepEqual(calls, ["detach"]);
      yield* f.preparation.assertThreadOpen(f.target.threadId);
      const rows = yield* f.projections.getThreadRecords(f.target.threadId, ["turnItems"]);
      const errorItem = rows.turnItems.find((item) => item.type === "error");
      assert.equal(errorItem?.type, "error");
      if (errorItem?.type === "error") {
        assert.include(errorItem.failure.message, refused.message);
        assert.include(errorItem.failure.message, "The replacement was not started.");
        assert.notInclude(
          errorItem.failure.message,
          "Stop the previous runtime before trying again.",
        );
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a held retirement observer stops polling after a permanent transfer refusal and still allows source exit or a replacement retirement to release the hold",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const settled = yield* Deferred.make<
        RuntimeRetirementReceipt,
        ProviderAdapterCloseSessionError
      >();
      let observations = 0;
      let published = false;
      let sourceExited = false;
      const refused = new ProviderTransferRefused({
        providerSessionId: f.binding.providerSessionId,
        reason: "exit_unprovable",
      });
      const retirement = {
        binding: f.binding,
        awaitRetired: Effect.sync(() => {
          observations += 1;
        }).pipe(Effect.andThen(Deferred.await(settled))),
      };
      yield* f.preparation
        .run({
          effect: f.effect,
          interrupt: f.completeOld,
          detach: failedDetach(f.target.threadId),
          captureRetirement: () => Effect.sync(() => (published ? retirement : null)),
          captureSource: Effect.succeed({
            isLive: Effect.succeed(true),
            exited: () => Effect.sync(() => sourceExited),
          }),
          start: Effect.die("the failed successor must not start"),
        })
        .pipe(Effect.exit);
      published = true;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      yield* Deferred.fail(
        settled,
        new ProviderAdapterCloseSessionError({
          driver: f.binding.driver,
          providerSessionId: f.binding.providerSessionId,
          cause: refused,
        }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.equal(observations, 1);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      assert.equal(observations, 1, "recheck must not re-observe the same refused handle");
      sourceExited = true;
      yield* f.preparation.assertThreadOpen(f.target.threadId);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a replacement retirement published after a permanent refusal still releases the hold",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const firstSettled = yield* Deferred.make<
        RuntimeRetirementReceipt,
        ProviderAdapterCloseSessionError
      >();
      const secondSettled = yield* Deferred.make<RuntimeRetirementReceipt>();
      let firstObservations = 0;
      let secondObservations = 0;
      const firstRetirement = {
        binding: f.binding,
        awaitRetired: Effect.sync(() => {
          firstObservations += 1;
        }).pipe(Effect.andThen(Deferred.await(firstSettled))),
      };
      const secondRetirement = {
        binding: f.binding,
        awaitRetired: Effect.sync(() => {
          secondObservations += 1;
        }).pipe(Effect.andThen(Deferred.await(secondSettled))),
      };
      let current: typeof firstRetirement | typeof secondRetirement | null = null;
      yield* f.preparation
        .run({
          effect: f.effect,
          interrupt: f.completeOld,
          detach: failedDetach(f.target.threadId),
          captureRetirement: () => Effect.sync(() => current),
          start: Effect.die("the failed successor must not start"),
        })
        .pipe(Effect.exit);
      current = firstRetirement;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      yield* Deferred.fail(
        firstSettled,
        new ProviderAdapterCloseSessionError({
          driver: f.binding.driver,
          providerSessionId: f.binding.providerSessionId,
          cause: new ProviderTransferRefused({
            providerSessionId: f.binding.providerSessionId,
            reason: "exit_unprovable",
          }),
        }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.equal(firstObservations, 1);
      current = secondRetirement;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(f.preparation.assertThreadOpen(f.target.threadId))),
      );
      yield* Deferred.succeed(secondSettled, {
        binding: f.binding,
        evidence: "producer_exited" as const,
      });
      yield* TestClock.adjust("1 second");
      yield* f.preparation.assertThreadOpen(f.target.threadId);
      assert.equal(firstObservations, 1);
      assert.equal(secondObservations, 1);
    }).pipe(Effect.provide(testLayer)),
);

/** Holds a switch whose detach failed before it began; later detaches publish a retirement. */
const holdSwitch = Effect.fn(function* (
  source: { readonly isLive: boolean; readonly exited?: () => boolean } | null,
  repeated: "retires" | "fails" = "retires",
) {
  const f = yield* fixture();
  const receipt = yield* Deferred.make<RuntimeRetirementReceipt>();
  const sources: Array<ReadonlyArray<ProviderRuntimeBinding> | undefined> = [];
  const retirement = { binding: f.binding, awaitRetired: Deferred.await(receipt) };
  yield* f.preparation
    .run({
      effect: f.effect,
      interrupt: f.completeOld,
      detach: Effect.gen(function* () {
        sources.push(yield* CurrentTransferSource);
        if (sources.length === 1 || repeated === "fails")
          return yield* failedDetach(f.target.threadId);
      }),
      captureRetirement: () =>
        Effect.sync(() => (sources.length > 1 && repeated === "retires" ? retirement : null)),
      captureSource: Effect.succeed(
        source === null
          ? null
          : {
              isLive: Effect.succeed(source.isLive),
              exited: () => Effect.sync(() => source.exited?.() ?? false),
            },
      ),
      start: Effect.die("the failed successor must not start"),
    })
    .pipe(Effect.exit);
  const isOpen = Effect.exit(f.preparation.assertThreadOpen(f.target.threadId)).pipe(
    Effect.map(Exit.isSuccess),
  );
  const exit = (binding: ProviderRuntimeBinding) =>
    Deferred.succeed(receipt, { binding, evidence: "producer_exited" as const });
  return { ...f, exit, sources, isOpen };
});

it.effect.each([false, true])(
  "after two minutes a held switch stops its exact exclusive agent once (wrong receipt=%s)",
  (wrongReceipt) =>
    Effect.gen(function* () {
      const held = yield* holdSwitch({ isLive: true });
      const history = held.sink.latestSequence({ threadId: held.target.threadId });
      const before = yield* history;
      yield* TestClock.adjust(119_999);
      assert.equal(held.sources.length, 1);
      yield* TestClock.adjust(1);
      assert.deepEqual(held.sources, [[held.binding], [held.binding]]);
      assert.isFalse(yield* held.isOpen, "sending the stop is no proof");
      yield* held.exit(
        wrongReceipt ? { ...held.binding, runtimeGeneration: "successor" } : held.binding,
      );
      yield* TestClock.adjust("1 second");
      assert.equal(yield* held.isOpen, !wrongReceipt);
      yield* TestClock.adjust("10 minutes");
      assert.equal(held.sources.length, 2, "stopped once");
      assert.equal(yield* history, before, "no waiting message or run was changed");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a held switch stays held when the two-minute stop fails", () =>
  Effect.gen(function* () {
    const held = yield* holdSwitch({ isLive: true }, "fails");
    yield* TestClock.adjust("10 minutes");
    assert.equal(held.sources.length, 2);
    assert.isFalse(yield* held.isOpen);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["serves other threads", null],
  ["was replaced on its session", { isLive: false }],
] as const)("an agent whose process %s is never stopped for a held switch", ([, source]) =>
  Effect.gen(function* () {
    const held = yield* holdSwitch(source);
    yield* TestClock.adjust("10 minutes");
    assert.equal(held.sources.length, 1);
    assert.isFalse(yield* held.isOpen);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an archived thread's held switch leaves the stop to the archive", () =>
  Effect.gen(function* () {
    const held = yield* holdSwitch({ isLive: true });
    const { thread } = yield* held.projections.getThreadRecords(held.target.threadId, []);
    yield* held.sink.write({
      events: [
        {
          id: EventId.make("fixture:archived"),
          type: "thread.archived",
          threadId: held.target.threadId,
          occurredAt: held.now,
          payload: { ...thread, archivedAt: held.now },
        },
      ],
    });
    yield* TestClock.adjust("10 minutes");
    assert.equal(held.sources.length, 1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a held switch opens once its agent's own session ended, without another stop", () =>
  Effect.gen(function* () {
    let ended = false;
    const held = yield* holdSwitch({ isLive: true, exited: () => ended });
    assert.isFalse(yield* held.isOpen);
    ended = true;
    yield* TestClock.adjust("2 minutes");
    assert.equal(held.sources.length, 1);
    assert.isTrue(yield* held.isOpen);
  }).pipe(Effect.provide(testLayer)),
);
