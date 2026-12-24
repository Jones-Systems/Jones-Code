// Jones coverage from the Jones version of orchestration-v2/ThreadFork.execution.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const runForkWithFailingNativeSource = (
  forkFailures: number,
  sourceUnavailable = true,
  mismatch?: "driver" | "source-turn" | "generation" | "record-native" | "reject-portable",
) => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const modelSelection = { instanceId, model: "test-model" };
  const started = Deferred.makeUnsafe<ProviderAdapter.ProviderAdapterTurnInput>();
  let forkCalls = 0;
  let ensureCalls = 0;
  let runningWrites = 0;
  let checkedRetainedFork = false;
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/tmp/fork-missing-native-source",
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          ensureThread: ({ threadId, existingProviderThread }) =>
            Effect.sync(() => {
              ensureCalls++;
              return {
                ...existingProviderThread!,
                appThreadId: threadId,
                nativeThreadRef: {
                  driver,
                  nativeId: "native-fresh-fork",
                  strength: "strong" as const,
                },
                status: "idle" as const,
                updatedAt: now,
              };
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) => Deferred.succeed(started, turn).pipe(Effect.asVoid),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: (fork) =>
            Effect.gen(function* () {
              const { sourceProviderThread, targetThreadId, targetProviderThread } = fork;
              if (++forkCalls <= forkFailures) {
                return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver,
                  providerThreadId: sourceProviderThread.id,
                  ...(sourceUnavailable
                    ? { unappliedSourceNativeId: "native-deleted-source" }
                    : {}),
                  cause:
                    "Session not found: native-deleted-source; authorization=BearerSyntheticSecret",
                });
              }
              return {
                ...targetProviderThread!,
                appThreadId: targetThreadId,
                ...(mismatch === "generation"
                  ? {
                      runtimeIdentity: {
                        ...ProviderAdapter.identityForRequest(
                          ProviderAdapter.requestedRuntimeIdentity(modelSelection, driver),
                        ),
                        runtimeGeneration: "never-published",
                      },
                    }
                  : {}),
                forkedFrom: {
                  providerThreadId: sourceProviderThread.id,
                  ...(mismatch === "source-turn"
                    ? { providerTurnId: ProviderTurnId.make("unrequested-turn") }
                    : {}),
                },
                nativeThreadRef: {
                  driver: mismatch === "driver" ? ProviderDriverKind.make("codex") : driver,
                  nativeId: "native-forked",
                  strength: "strong" as const,
                },
                updatedAt: now,
              };
            }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    if (mismatch === "record-native") {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const open = manager.open;
      const spy = vi.spyOn(manager, "open").mockImplementation((request) =>
        open(request).pipe(
          Effect.map((runtime) => ({
            ...runtime,
            forkThread: (fork) =>
              Effect.gen(function* () {
                const reused = yield* runtime.forkThread(fork);
                if (runningWrites === 1) {
                  // Probe the retained fork under the retry's admission, before its recording write.
                  assert.equal(reused.nativeThreadRef?.nativeId, "native-forked");
                  const now = yield* DateTime.now;
                  const turn = {
                    id: ProviderTurnId.make("changed-cut"),
                    providerThreadId: fork.sourceProviderThread.id,
                    nodeId: NodeId.make("changed-cut-node"),
                    runAttemptId: null,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "completed" as const,
                    startedAt: now,
                    completedAt: now,
                  };
                  for (const changed of [
                    { providerTurnId: turn.id },
                    { sourceProviderTurns: [turn] },
                  ]) {
                    const failure = yield* runtime
                      .forkThread({ ...fork, ...changed })
                      .pipe(Effect.flip, Effect.orDie);
                    assert.equal(failure._tag, "ProviderRuntimeBindingError");
                    if (failure._tag === "ProviderRuntimeBindingError")
                      assert.include(failure.detail, "different destination or source point");
                  }
                  checkedRetainedFork = true;
                }
                return reused;
              }),
          })),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    }
    if (mismatch === "record-native" || mismatch === "reject-portable") {
      const write = eventSink.writeIfRunCurrent;
      const spy = vi.spyOn(eventSink, "writeIfRunCurrent").mockImplementation((request) => {
        if (
          request.events.some(
            (event) => event.type === "run.updated" && event.payload.status === "running",
          )
        ) {
          runningWrites++;
          if (mismatch === "reject-portable")
            return Effect.succeed({ committed: false, storedEvents: [] });
          if (runningWrites === 1)
            return Effect.fail(
              new EventSink.EventSinkWriteError({
                eventCount: request.events.length,
                cause: "synthetic transient write failure",
              }),
            );
        }
        return write(request);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    }
    const now = yield* DateTime.now;
    const sourceThreadId = ThreadId.make("fork-missing-source");
    const targetThreadId = ThreadId.make("fork-missing-target");
    const providerThreadId = ProviderThreadId.make("fork-missing-native-thread");
    const sourceRunId = RunId.make("fork-missing-source-run");
    const userMessageId = MessageId.make("fork-missing-source-message");

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("fork-missing-create-source"),
      threadId: sourceThreadId,
      projectId: ProjectId.make("fork-missing-project"),
      title: "Fork missing source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("fork-missing-provider-thread"),
          type: "provider-thread.updated",
          threadId: sourceThreadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: sourceThreadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "native-deleted-source", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("fork-missing-source-run"),
          type: "run.created",
          threadId: sourceThreadId,
          runId: sourceRunId,
          occurredAt: now,
          payload: {
            id: sourceRunId,
            threadId: sourceThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            queuePosition: null,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("fork-missing-user-item"),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId: sourceRunId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("fork-missing-user-item"),
            threadId: sourceThreadId,
            runId: sourceRunId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            messageId: userMessageId,
            text: "FORKED_SOURCE_MARKER",
            attachments: [],
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-missing-fork"),
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "run", runId: sourceRunId },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("fork-missing-continue"),
      threadId: targetThreadId,
      messageId: MessageId.make("fork-missing-continue"),
      text: "Continue the fork",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    // Run every start attempt so the last one runs with willRetry false.
    for (let attempt = 0; attempt < 5; attempt++) {
      yield* worker.drain();
      yield* TestClock.adjust("1 second");
    }

    const projection = yield* orchestrator.getThreadProjection(targetThreadId);
    if (sourceUnavailable && mismatch === undefined) {
      assert.deepEqual(
        projection.turnItems.flatMap((item) => (item.type === "error" ? [item.title] : [])),
        [],
      );
      assert.equal(projection.runs[0]?.status, "running");
    }
    if (mismatch === "record-native") assert.isTrue(checkedRetainedFork);
    return { projection, started, forkCalls, ensureCalls, runningWrites };
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "fork-missing-native-source" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false },
      ),
    ),
  );
};

it.effect("a native fork whose source session is gone starts fresh with the source history", () =>
  Effect.gen(function* () {
    const { projection, started } = yield* runForkWithFailingNativeSource(Number.POSITIVE_INFINITY);
    const turn = yield* Deferred.await(started);
    // Resolving the fork transfer stops later sends from retrying the native fork.
    assert.equal(projection.contextTransfers[0]?.status, "resolved_portable");
    assert.isNull(projection.providerThreads[0]?.forkedFrom);
    assert.include(JSON.stringify(turn), "FORKED_SOURCE_MARKER");
    const notices = projection.turnItems.flatMap((item) =>
      item.type === "system_notice" ? [item.message] : [],
    );
    assert.lengthOf(notices, 1);
    assert.include(notices[0], "Session not found: native-deleted-source");
    assert.notInclude(notices[0], "BearerSyntheticSecret");
  }),
);

it.effect("the original fork survives a failed recording and refuses a different source cut", () =>
  Effect.gen(function* () {
    const { projection, forkCalls, runningWrites, started } = yield* runForkWithFailingNativeSource(
      0,
      true,
      "record-native",
    );
    assert.equal(forkCalls, 1);
    assert.equal(runningWrites, 2);
    assert.equal(projection.contextTransfers[0]?.status, "consumed");
    assert.isTrue(yield* Deferred.isDone(started));
  }),
);

it.effect("a rejected running write leaves portable fork history and transfer unresolved", () =>
  Effect.gen(function* () {
    const { projection, runningWrites, ensureCalls, started } =
      yield* runForkWithFailingNativeSource(Infinity, true, "reject-portable");
    assert.equal(runningWrites, 1);
    assert.equal(ensureCalls, 1);
    assert.lengthOf(projection.contextHandoffs, 0);
    assert.equal(projection.contextTransfers[0]?.status, "pending");
    assert.isNull(projection.providerThreads[0]?.nativeThreadRef);
    assert.isFalse(yield* Deferred.isDone(started));
  }),
);

it.effect.each(["driver", "source-turn", "generation"] as const)(
  "a native fork with a mismatched %s is held before it can save or consume the transfer",
  (mismatch) =>
    Effect.gen(function* () {
      const { projection, started, forkCalls, ensureCalls } = yield* runForkWithFailingNativeSource(
        0,
        true,
        mismatch,
      );
      assert.equal(forkCalls, 1);
      assert.equal(ensureCalls, 0);
      assert.isFalse(yield* Deferred.isDone(started));
      assert.isNull(projection.providerThreads[0]?.nativeThreadRef);
      assert.isNull(projection.contextTransfers[0]?.resolution);
      assert.equal(projection.contextTransfers[0]?.status, "pending");
      assert.equal(projection.runs[0]?.status, "failed");
    }),
);

it.effect("an unconfirmed native fork cannot be retried or replaced from its error text", () =>
  Effect.gen(function* () {
    const { projection, started, forkCalls, ensureCalls } = yield* runForkWithFailingNativeSource(
      1,
      false,
    );
    assert.equal(forkCalls, 1);
    assert.equal(ensureCalls, 0);
    assert.isFalse(yield* Deferred.isDone(started));
    assert.equal(projection.contextTransfers[0]?.status, "pending");
    assert.equal(projection.runs[0]?.status, "failed");
  }),
);

it.effect("the original fork survives a failed recording and refuses a different source cut", () =>
  Effect.gen(function* () {
    const { projection, forkCalls, runningWrites, started } = yield* runForkWithFailingNativeSource(
      0,
      true,
      "record-native",
    );
    assert.equal(forkCalls, 1);
    assert.equal(runningWrites, 2);
    assert.equal(projection.contextTransfers[0]?.status, "consumed");
    assert.isTrue(yield* Deferred.isDone(started));
  }),
);

it.effect("a rejected running write leaves portable fork history and transfer unresolved", () =>
  Effect.gen(function* () {
    const { projection, runningWrites, ensureCalls, started } =
      yield* runForkWithFailingNativeSource(Infinity, true, "reject-portable");
    assert.equal(runningWrites, 1);
    assert.equal(ensureCalls, 1);
    assert.lengthOf(projection.contextHandoffs, 0);
    assert.equal(projection.contextTransfers[0]?.status, "pending");
    assert.isNull(projection.providerThreads[0]?.nativeThreadRef);
    assert.isFalse(yield* Deferred.isDone(started));
  }),
);

it.effect.each(["driver", "source-turn", "generation"] as const)(
  "a native fork with a mismatched %s is held before it can save or consume the transfer",
  (mismatch) =>
    Effect.gen(function* () {
      const { projection, started, forkCalls, ensureCalls } = yield* runForkWithFailingNativeSource(
        0,
        true,
        mismatch,
      );
      assert.equal(forkCalls, 1);
      assert.equal(ensureCalls, 0);
      assert.isFalse(yield* Deferred.isDone(started));
      assert.isNull(projection.providerThreads[0]?.nativeThreadRef);
      assert.isNull(projection.contextTransfers[0]?.resolution);
      assert.equal(projection.contextTransfers[0]?.status, "pending");
      assert.equal(projection.runs[0]?.status, "failed");
    }),
);

it.effect("an unconfirmed native fork cannot be retried or replaced from its error text", () =>
  Effect.gen(function* () {
    const { projection, started, forkCalls, ensureCalls } = yield* runForkWithFailingNativeSource(
      1,
      false,
    );
    assert.equal(forkCalls, 1);
    assert.equal(ensureCalls, 0);
    assert.isFalse(yield* Deferred.isDone(started));
    assert.equal(projection.contextTransfers[0]?.status, "pending");
    assert.equal(projection.runs[0]?.status, "failed");
  }),
);
