// Jones coverage from the Jones version of orchestration-v2/ThreadManagementService.test.ts. Upstream pruned that suite
// in 597f909ce78f; the cases here assert Jones behavior.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream
   pruned; migrate them to Story before adding cases. */
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../../serverSettings.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  delegatedTaskResultRun,
  linkedDelegatedRuns,
} from "../../orchestration-v2/RestartBackgroundNote.ts";

const unexpectedCorePort = () =>
  Effect.die(new Error("Unexpected remote command port in thread management fixture."));
const unusedCorePorts: Pick<
  Orchestrator.OrchestratorV2Shape,
  "remoteSendReceipts" | "followUpCommandOwner" | "recoverUsageLimitObligations"
> = {
  recoverUsageLimitObligations: Effect.void,
  remoteSendReceipts: {
    available: Effect.succeed(false),
    lookup: unexpectedCorePort,
    withSendCommit: unexpectedCorePort,
    pruneBefore: unexpectedCorePort,
    guardPreparation: unexpectedCorePort,
  },
  followUpCommandOwner: {
    inParentTransaction: unexpectedCorePort,
    assertParentCaller: unexpectedCorePort,
    dispatch: unexpectedCorePort,
  },
};

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const _layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts,
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect(
  "waitForThread without runId skips a queued run cancelled while an earlier run is active",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-cancelled-queued");
      const threadId = ThreadId.make("thread:thread-management:wait-cancelled-queued");
      const activeRunId = RunId.make("run:thread-management:wait-cancelled-queued:1");
      const cancelledRunId = RunId.make("run:thread-management:wait-cancelled-queued:2");
      let subscribed = yield* Deferred.make<void>();
      const cancellationRead = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
      let runs = [
        {
          id: activeRunId,
          ordinal: 1,
          status: "running" as OrchestrationV2Run["status"],
          startedAt: at(0),
          completedAt: null as DateTime.Utc | null,
        },
        {
          id: cancelledRunId,
          ordinal: 2,
          status: "queued" as OrchestrationV2Run["status"],
          startedAt: null,
          completedAt: null as DateTime.Utc | null,
        },
      ];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            awaitRestartContinuation: () => Effect.never,
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.gen(function* () {
                const snapshot = runs;
                if (snapshot[1]?.status === "cancelled" && snapshot[0]?.status === "running") {
                  yield* Deferred.succeed(cancellationRead, undefined);
                }
                return {
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: snapshot,
                } as unknown as OrchestrationV2ThreadProjection;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );

      const whileQueued = yield* service
        .waitForThread({ projectId, threadId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      runs = [runs[0]!, { ...runs[1]!, status: "cancelled", completedAt: at(1) }];
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: runs[1] },
      } as unknown as OrchestrationV2StoredEvent);
      yield* Deferred.await(cancellationRead);
      runs = [{ ...runs[0]!, status: "completed", completedAt: at(2) }, runs[1]!];
      yield* Queue.offer(events, {
        sequence: 2,
        event: { type: "run.updated", threadId, payload: runs[0] },
      } as unknown as OrchestrationV2StoredEvent);
      expect(yield* Fiber.join(whileQueued)).toMatchObject({
        timedOut: false,
        run: { id: activeRunId, status: "completed" },
      });

      subscribed = yield* Deferred.make<void>();
      runs = [{ ...runs[0]!, status: "running", completedAt: null }, runs[1]!];
      const afterCancel = yield* service
        .waitForThread({ projectId, threadId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Effect.race(Deferred.await(subscribed), Fiber.await(afterCancel));
      expect(yield* Deferred.isDone(subscribed)).toBe(true);
      runs = [{ ...runs[0]!, status: "completed", completedAt: at(2) }, runs[1]!];
      yield* Queue.offer(events, {
        sequence: 3,
        event: { type: "run.updated", threadId, payload: runs[0] },
      } as unknown as OrchestrationV2StoredEvent);
      expect(yield* Fiber.join(afterCancel)).toMatchObject({
        timedOut: false,
        run: { id: activeRunId, status: "completed" },
      });

      const afterCompleted = yield* service.waitForThread({
        projectId,
        threadId,
        timeoutMs: 60 * 60 * 1_000,
      });
      expect(afterCompleted).toMatchObject({
        timedOut: false,
        run: { id: activeRunId, status: "completed" },
      });
    }),
);

it.effect.each([
  "unrelated-active",
  "unrelated-terminal",
  "steered-wake",
  "owned-nested-wake",
  "nested-wake-finishes-during-settlement",
] as const)("wait attributes a linked result to the requested run with %s", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:linked-result");
    const threadId = ThreadId.make("thread:thread-management:linked-result");
    const original = RunId.make("run:linked-result:original");
    const unrelated = RunId.make("run:linked-result:unrelated");
    const wake = RunId.make("run:linked-result:wake");
    const wakeMessage = MessageId.make("message:linked-result:wake");
    const at = DateTime.makeUnsafe(1000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"]) => ({
      id,
      ordinal,
      status,
      userMessageId: id === wake ? wakeMessage : MessageId.make(`message:${id}`),
      rootNodeId: `node:${id.replace("run:", "")}`,
      startedAt: at,
      completedAt: status === "completed" ? at : null,
    });
    const alreadyHasWake = scenario === "owned-nested-wake";
    const laterWake = scenario === "nested-wake-finishes-during-settlement";
    const runs = [
      run(original, 1, "completed"),
      ...(alreadyHasWake ? [run(wake, 2, "completed")] : []),
      run(unrelated, 3, scenario === "unrelated-active" ? "running" : "completed"),
    ];
    const ownedMessage = {
      id: wakeMessage,
      runId: wake,
      role: "user",
      delegatedCompletion: { parentRunId: original },
    };
    const records = {
      thread: { id: threadId, projectId, deletedAt: null },
      runs,
      messages: alreadyHasWake
        ? [ownedMessage]
        : scenario === "steered-wake"
          ? [{ ...ownedMessage, runId: unrelated }]
          : [],
      subagents: [],
      providerThreads: [],
      nodes: [],
      runtimeRequests: laterWake
        ? [
            {
              id: RuntimeRequestId.make("request:linked-result"),
              nodeId: "node:linked-result:original",
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live" },
            },
          ]
        : [],
    } as unknown as OrchestrationV2ThreadProjection;
    const whenSettled = () =>
      laterWake
        ? {
            ...records,
            runtimeRequests: [],
            runs: [...records.runs, run(wake, 2, "completed") as OrchestrationV2Run],
            messages: [
              ...records.messages,
              ownedMessage as OrchestrationV2ThreadProjection["messages"][number],
            ],
          }
        : records;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts,
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          linkedDelegatedTaskState: (_thread, root, options) =>
            Effect.sync(() => {
              const snapshot = whenSettled();
              const owned = linkedDelegatedRuns(snapshot, root);
              return {
                resultRun: options.selectResult ? delegatedTaskResultRun(owned) : undefined,
                questions: options.observeBlockingQuestions
                  ? { requests: [], resumeToken: "[]" }
                  : undefined,
              };
            }),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () => Effect.succeed(records),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = {
      projectId,
      threadId,
      runId: original,
      timeoutMs: 1000,
      untilDelegatedWorkSettled: true,
    };
    const result = yield* service.waitForThread({
      ...wait,
      delegatedResultForRunId: original,
      observeBlockingQuestions: laterWake,
    });
    expect(result).toMatchObject({
      timedOut: false,
      resultForRunId: original,
      resultRun: { id: alreadyHasWake || laterWake ? wake : original, status: "completed" },
    });
    if (laterWake) {
      expect(result.blockingQuestions).toEqual({ requests: [], resumeToken: "[]" });
      expect(result.observationChanged).toBe(false);
    }
    if (scenario === "unrelated-terminal") {
      expect(yield* service.waitForThread(wait)).toMatchObject({ resultRun: { id: unrelated } });
    }
  }),
);

it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
    const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
    const runId = RunId.make("run:thread-management:wait-rolled-back");
    const rolledBack = {
      id: runId,
      ordinal: 1,
      status: "rolled_back",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1_000),
    } as unknown as OrchestrationV2Run;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts,
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [rolledBack],
              messages: [],
              subagents: [],
              providerThreads: [],
              runtimeRequests: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // Nothing will ever run there again, so a wait still open runs out here.
    yield* TestClock.adjust(Duration.millis(60_000));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "rolled_back" },
      resultRun: { id: runId, status: "rolled_back" },
    });
  }),
);

it.effect("waitForThread waits for output only from a run that was asked for one", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-output");
    const threadId = ThreadId.make("thread:thread-management:wait-output");
    const askedRunId = RunId.make("run:thread-management:wait-output:asked");
    const plainRunId = RunId.make("run:thread-management:wait-output:plain");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts,
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [
                { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                { id: plainRunId, status: "completed" },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = (runId: RunId) =>
      service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
        .pipe(Effect.forkChild);
    const asked = yield* wait(askedRunId);
    const plain = yield* wait(plainRunId);
    yield* TestClock.adjust(Duration.millis(60_000));

    // A later turn may still submit the result the first run owes.
    expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
    // Nothing can submit one for a run that never asked, so its end is the answer.
    expect(yield* Fiber.join(plain)).toMatchObject({
      timedOut: false,
      run: { id: plainRunId, status: "completed" },
    });
  }),
);

it.effect("waitForThread returns the cut run once its continuation is declined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-declined");
    const threadId = ThreadId.make("thread:thread-management:wait-declined");
    const runId = RunId.make("run:thread-management:wait-declined");
    const subscribed = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts,
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(pending),
          awaitRestartContinuation: () => Deferred.await(declined),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
              // A cancelled run's message is read to follow a send it moved; this one stayed.
              messages: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.

it.effect(
  "admits two transcript exports at a time and frees a slot on failure or interruption",
  () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const gates = new Map(
        ["a", "b", "c", "d", "e", "f"].map((id) => [
          id,
          Deferred.makeUnsafe<void, Orchestrator.OrchestratorV2Error>(),
        ]),
      );
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts,
            getTranscriptByteFloor: () => Effect.succeed(0),
            getThreadSnapshot: (threadId) =>
              Queue.offer(started, threadId).pipe(
                Effect.andThen(Deferred.await(gates.get(threadId)!)),
                Effect.as({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  projection: {
                    thread: { id: threadId, title: threadId },
                    updatedAt: DateTime.makeUnsafe(0),
                    visibleTurnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection,
                }),
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const exportThread = (id: string) =>
          threads.getThreadTranscript(ThreadId.make(id)).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
            }),
            Effect.forkChild({ startImmediately: true }),
          );
        const a = yield* exportThread("a");
        const b = yield* exportThread("b");
        const c = yield* exportThread("c");
        const d = yield* exportThread("d");
        const e = yield* exportThread("e");
        const f = yield* exportThread("f");
        expect(yield* Queue.takeAll(started)).toEqual(["a", "b"]);

        yield* Fiber.interrupt(c);
        yield* Deferred.fail(
          gates.get("a")!,
          new Orchestrator.OrchestratorProjectionError({ threadId: ThreadId.make("a"), cause: "" }),
        );
        expect(yield* Queue.take(started)).toBe("d");
        yield* Fiber.interrupt(b);
        expect(yield* Queue.take(started)).toBe("e");
        yield* Deferred.succeed(gates.get("d")!, undefined);
        expect(yield* Queue.take(started)).toBe("f");
        yield* Deferred.succeed(gates.get("e")!, undefined);
        yield* Deferred.succeed(gates.get("f")!, undefined);

        expect((yield* Fiber.await(a))._tag).toBe("Failure");
        expect((yield* Fiber.join(d)).threadId).toBe("d");
        expect((yield* Fiber.join(e)).threadId).toBe("e");
        expect((yield* Fiber.join(f)).threadId).toBe("f");
        expect(yield* Queue.size(started)).toBe(0);
      }).pipe(Effect.provide(layerTest));
    }),
);
