// Jones coverage from the Jones version of orchestration-v2/SteeringCompletion.integration.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
import { assert, it, vi } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import {
  makeWakeSteerOutcomes,
  wakeSteerRedeliveryId,
} from "../orchestration/DelegatedWakeDelivery.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { withOwnerSelectionIngress } from "../threadConfiguration/ownerIngress.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerConfig from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as ProviderRuntimeRecoveryService from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ContinuityAdmissionTestkit from "../goals/continuity/admission.testkit.ts";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import * as UnattendedStartAdmission from "../provider/UnattendedStartAdmission.ts";
import * as StartRefusals from "../startRefusal/Store.ts";
import * as PreparedStartCheckout from "../workspaceLifecycle/PreparedStartCheckout.ts";
import type { ProviderEventBuilder } from "../../../testkit/story/ProviderEvents.ts";
import { Provider, Story, type StoryProviderConfig, Thread } from "../../../testkit/story/Story.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "during an unclear delivery"],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("delivers $label when completion wins $timing", ({ mailbox, question, timing }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const capabilities = {
      ...CodexProviderCapabilities,
      turns: {
        ...CodexProviderCapabilities.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                started.push(turn);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                if (timing === "during delivery" && !question)
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  });
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          });
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("mailbox:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("mailbox:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" || timing === "during an unclear delivery"
          ? yield* worker.runOnce().pipe(Effect.forkScoped)
          : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (timing === "during an unclear delivery") {
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        // The run's checkpoint can commit before its completion reaction has written the notice.
        yield* TestClock.adjust(0);
        yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
        const final = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        assert.isFalse(final.runs.some((run) => run.status === "queued"));
        const sql = yield* SqlClient.SqlClient;
        const outcomes = yield* sql`SELECT status, attempt_count, native_offer_id
          FROM orchestration_v2_effect_outbox JOIN jones_discarded_steer_batches USING (effect_id)
          WHERE effect_type = 'provider-turn.steer'`;
        assert.deepEqual(outcomes, [
          { status: "failed", attempt_count: 1, native_offer_id: "unreported" },
        ]);
        assert.lengthOf(
          final.turnItems.filter(
            (item) =>
              item.type === "system_notice" &&
              item.title === "Steer delivery not confirmed" &&
              item.message.includes("fix the popover"),
          ),
          1,
        );
        return;
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", `(…${taskId.slice(-4)})`);
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

type NextTurnReplayOptions = Pick<
  NonNullable<Parameters<typeof ProviderReplayHarness.layerWithRegistryAndServices>[2]>,
  "continuationRequestsLayer" | "runContinuationWorker" | "wrapProjectionStore"
>;

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]> = [],
  nextTurnOnlySelection = false,
  replayOptions: NextTurnReplayOptions = {},
  needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilities,
    turns: {
      ...CodexProviderCapabilities.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () =>
      Effect.succeed({
        type: "apply_on_next_turn",
        ...(nextTurnOnlySelection ? { keepActiveSteeringSelection: true } : {}),
      }),
    ...(needsOwnTurn === undefined ? {} : { needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        });
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistryAndServices(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    {
      runEffectWorker: false,
      ...replayOptions,
    },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return { cwd, events, started, steered, steeredSelections, interrupted, layer, startFirstTurn };
});

it.effect.each(
  (["preparing", "starting", "running"] as const).flatMap((status) =>
    [false, true].map((direct) => ({ status, direct })),
  ),
)("delivers a deferred steer for a $status run (direct: $direct)", ({ status, direct }) =>
  Effect.gen(function* () {
    const restarting = status === "starting" && !direct;
    const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
      `deferred-steer-${status}-${direct}`,
      restarting,
      !restarting,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const turn = before.providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("setup-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("setup-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      if (status === "preparing" && !direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("edited-steer"),
          threadId,
          messageId: MessageId.make("message:edited-steer"),
          text: "edit this steer",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const edited = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:edited-steer"),
        )!;
        assert.equal(edited.steerWhenReadyRunId, run.id);
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-steer-to-compact"),
          modelSelection: composerSelection,
          threadId,
          runId: edited.id,
          text: "/compact",
        });
        const compact = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === edited.id,
        )!;
        assert.isUndefined(compact.steerWhenReadyRunId);
        assert.deepEqual(compact.modelSelection, composerSelection);
        assert.equal(compact.queuePosition, edited.queuePosition);
      }
      if (direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("earlier-queue"),
          threadId,
          messageId: MessageId.make("message:earlier-queue"),
          text: "earlier queued selection",
          modelSelection: composerSelection,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:steer-after-setup"),
        text: "steer after setup",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(direct ? { deliveryIntent: "steer" as const } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make("message:steer-after-setup"),
      )!;
      assert.deepEqual(
        queued.modelSelection,
        status === "preparing" && !direct ? composerSelection : runSelection,
      );
      for (const text of ["/compact", "/logout"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queue-${text}`),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote-${text}`),
          threadId,
          queuedRunId: maintenance.id,
          targetRunId: run.id,
        });
        const promoted = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === maintenance.id,
        )!;
        assert.equal(promoted.status, "queued");
        assert.equal(promoted.queuePosition, 1);
      }
      const command = {
        type: "queued-message.promote-to-steer" as const,
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: run.id,
      };
      if (!direct) {
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
      }
      let secondQueuedId: typeof queued.id | undefined;
      if (restarting) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        secondQueuedId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:second"),
        )!.id;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("promote-second"),
          queuedRunId: secondQueuedId,
        });
      }
      const secondReDeferred = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const secondPromoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* worker.drain();
      assert.deepEqual(steered, []);
      const promoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("ready-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
      if (status === "running" && !direct) {
        // The journal can announce a running turn after a newer update has already
        // closed it. The wake records another deferral on the same run and attempt.
        const deferredAgain = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === queued.id &&
              event.payload.status === "queued" &&
              event.payload.steerWhenReadyRunId === run.id,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("missed-steer-turn-started"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: now,
              payload: turn,
            },
            {
              id: EventId.make("missed-steer-turn-completed"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: now,
              payload: { ...turn, status: "completed", completedAt: now },
            },
          ],
        });
        yield* Fiber.join(deferredAgain);
        assert.deepEqual(steered, []);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("steer-successor-turn-started"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...turn,
                id: ProviderTurnId.make("steer-successor-native-turn"),
                ordinal: turn.ordinal + 1,
              },
            },
          ],
        });
      } else {
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
      }
      yield* Fiber.join(promoted);
      if (restarting) yield* Fiber.join(secondReDeferred);
      yield* worker.drain();
      if (restarting) {
        yield* Fiber.join(secondPromoted);
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "steer after setup", "second steer"],
        );
      } else {
        assert.deepEqual(steered, ["steer after setup"]);
        assert.lengthOf(started, 1);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === queued.userMessageId)?.runId,
        run.id,
      );
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["composer", "queue"] as const)(
  "steers from the %s when a Codex selection can only apply to the next turn",
  (entry) =>
    Effect.gen(function* () {
      const { started, steered, steeredSelections, interrupted, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness(
          `codex-next-turn-only-selection-${entry}`,
          true,
          true,
          Effect.void,
          true,
          undefined,
          (turn) =>
            turn.modelSelection === undefined
              ? Effect.void
              : Effect.fail(
                  new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  }),
                ),
          [],
          true,
        );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const activeRunId = started[0]!.runId;
        const modelSelection = {
          ...runSelection,
          options: [{ id: "reasoningEffort", value: "max" }],
        };
        const messageId = MessageId.make("message:steer-with-saved-options");
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-with-new-options"),
            threadId,
            messageId,
            text: "keep working with this correction",
            attachments: [],
            modelSelection,
            modelSelectionExplicit: true,
            dispatchMode:
              entry === "composer"
                ? { type: "steer_active", targetRunId: activeRunId }
                : { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(withOwnerSelectionIngress);
        if (entry === "queue") {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === messageId,
          )!;
          yield* orchestrator
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("promote-with-saved-options"),
              threadId,
              queuedRunId: queued.id,
              targetRunId: activeRunId,
            })
            .pipe(withOwnerSelectionIngress);
        }
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["keep working with this correction"]);
        assert.deepEqual(steeredSelections, [undefined]);
        assert.lengthOf(started, 1);
        assert.isEmpty(interrupted);
        assert.deepEqual(
          projection.runs.find((run) => run.id === activeRunId)?.modelSelection,
          runSelection,
        );
        assert.deepEqual(projection.thread.modelSelection, modelSelection);
        assert.isFalse(projection.runs.some((run) => run.status === "queued"));
        assert.equal(
          projection.messages.find((message) => message.id === messageId)?.runId,
          activeRunId,
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["complete", "stop-before-end"] as const)(
  "recovers a steer that missed the turn with its saved next-turn selection and honors Stop: %s",
  (timing) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-selection-follow-up-${timing}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "late steer",
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued-later"),
          threadId,
          messageId: MessageId.make("message:queued-later"),
          text: "queued later",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        if (timing === "stop-before-end") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        if (timing === "stop-before-end") {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs
            .filter((run) => run.status === "queued")
            .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
          assert.deepEqual(
            queued.map((run) => [run.userMessageId, run.queueHeld === true]),
            [[MessageId.make("message:queued-later"), true]],
          );
          assert.deepEqual(steered, []);
          assert.equal(started.length, 1);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
        const message = projection.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
        );
        assert.equal(message?.runId, started[1]!.runId);
        assert.isAbove(
          message!.ordinal,
          Math.max(
            ...projection.turnItems
              .filter((item) => item.runId === first.runId)
              .map((item) => item.ordinal),
          ),
        );
      }).pipe(Effect.provide(layer));
    }),
);

const seedDelegatedWake = Effect.fnUntraced(function* (
  threadId: ThreadId,
  first: ProviderAdapter.ProviderAdapterTurnInput,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const messageId = MessageId.make("message:declined-wake");
  const taskId = NodeId.make("task:declined-wake");
  const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === first.runId,
  )!;
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: [
      {
        id: EventId.make("event:declined-wake:cohort"),
        type: "run.updated",
        threadId,
        runId: first.runId,
        occurredAt: now,
        payload: {
          ...parentRun,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId, taskIds: [taskId] },
          },
        },
      },
      {
        id: EventId.make("event:declined-wake:task"),
        type: "subagent.updated",
        threadId,
        runId: first.runId,
        nodeId: taskId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId,
          runId: first.runId,
          parentNodeId: first.rootNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Do background work",
          title: "Background test",
          model: null,
          completionWake: "always",
          completionDelivery: { state: "claimed", observedByRunId: null },
          status: "completed",
          result: "done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("wake"),
    threadId,
    messageId,
    text: "Delegated task completed",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
    createdBy: "agent",
    creationSource: "server",
  });
  return { messageId, taskId };
});

const trackTerminalQueueCheck = Effect.fnUntraced(function* () {
  const checked = yield* Deferred.make<void>();
  let target: Pick<OrchestrationV2Run, "id" | "status"> | undefined;
  const wrapProjectionStore: NonNullable<NextTurnReplayOptions["wrapProjectionStore"]> = (
    store,
  ) => ({
    ...store,
    canStartQueuedRun: (threadId) =>
      store.canStartQueuedRun(threadId).pipe(
        Effect.tap(() => {
          const expected = target;
          if (expected === undefined) return Effect.void;
          return store
            .getRun(threadId, expected.id)
            .pipe(
              Effect.flatMap((run) =>
                run?.status === expected.status
                  ? Deferred.succeed(checked, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            );
        }),
      ),
  });
  return {
    expect: (id: OrchestrationV2Run["id"], status: OrchestrationV2Run["status"]) => {
      target = { id, status };
    },
    wrapProjectionStore,
    checked: Deferred.await(checked),
  };
});

// regression: #41509 a declined steer of a delegated completion wake must still queue the wake
it.effect.each([false, true])(
  "queues a delegated completion wake whose steer the provider declined after idle=%s",
  (idle) =>
    Effect.gen(function* () {
      const declineEntered = yield* Deferred.make<void>();
      const allowDecline = yield* Deferred.make<void>();
      const terminalQueueCheck = yield* trackTerminalQueueCheck();
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steering-declined-delegated-completion",
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.gen(function* () {
            if (idle) {
              yield* Deferred.succeed(declineEntered, undefined);
              yield* Deferred.await(allowDecline);
            }
            return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
            });
          }),
        [],
        false,
        { wrapProjectionStore: terminalQueueCheck.wrapProjectionStore },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const { messageId } = yield* seedDelegatedWake(threadId, first);
        const draining = idle
          ? yield* worker.drain().pipe(Effect.forkScoped({ startImmediately: true }))
          : undefined;
        if (draining !== undefined) yield* Deferred.await(declineEntered);
        else yield* worker.drain();

        const beforeEnd = yield* orchestrator.getThreadProjection(threadId);
        const queued = beforeEnd.runs.find((run) => run.userMessageId === messageId);
        assert.equal(queued?.status, idle ? undefined : "queued");
        assert.lengthOf(steered, 1);

        const turn = beforeEnd.providerTurns[0]!;
        // A provider interruption leaves the lane idle without waiting for a checkpoint
        // behind the running steer. The other case exercises ordinary completion.
        const terminalStatus = idle ? "interrupted" : "completed";
        if (idle) terminalQueueCheck.expect(first.runId, terminalStatus);
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === terminalStatus,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: terminalStatus, completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: terminalStatus,
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        if (draining !== undefined) {
          yield* terminalQueueCheck.checked;
          const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          yield* executor.withLock(threadId, Effect.void);
          assert.lengthOf(started, 1);
          yield* Deferred.succeed(allowDecline, undefined);
          yield* Fiber.join(draining);
        }
        yield* worker.drain();
        if (!idle) {
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
        }
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("wake"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.lengthOf(started, 2, "the parent was never woken");
        assert.equal(started[1]?.message.messageId, messageId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["refused", "unconfirmed"] as const)(
  "advances queued input after a delegated wake is %s",
  (outcome) =>
    Effect.gen(function* () {
      const terminalQueueCheck = yield* trackTerminalQueueCheck();
      const { layer, events, started, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steering-refused-mailbox-order",
        false,
        true,
        Effect.void,
        true,
        undefined,
        undefined,
        [],
        false,
        { wrapProjectionStore: terminalQueueCheck.wrapProjectionStore },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const { messageId } = yield* seedDelegatedWake(threadId, first);
        const claim = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "wake-order-test", lane: "turns" }),
        );
        assert.equal(claim.commandId, CommandId.make("wake"));

        yield* TestClock.adjust("1 millis");
        const laterMessageId = MessageId.make("message:after-refused-wake");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-after-wake"),
          threadId,
          messageId: laterMessageId,
          text: "Later queued user input",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* TestClock.adjust("1 millis");
        const newerWakeId = MessageId.make("message:newer-queued-completion");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queue-newer-completion"),
          threadId,
          messageId: newerWakeId,
          text: "Newer delegated task completed",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const queued = yield* orchestrator.getThreadProjection(threadId);
        const newerWake = queued.messages.find((message) => message.id === newerWakeId)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:newer-queued-completion"),
              type: "message.updated",
              threadId,
              runId: newerWake.runId!,
              occurredAt: yield* DateTime.now,
              payload: {
                ...newerWake,
                delegatedCompletion: {
                  parentRunId: RunId.make("run:other-wake-parent"),
                  generation: 1,
                  taskIds: [NodeId.make("task:newer-queued-completion")],
                },
              },
            },
          ],
        });
        if (outcome === "refused")
          yield* makeWakeSteerOutcomes(sql).record(claim, outcome, "exact-inbox-item");
        assert.isTrue(
          yield* outbox.succeed({ effectId: claim.id, workerId: "wake-order-test", claim }),
        );
        const before = yield* orchestrator.getThreadProjection(threadId);
        const turn = before.providerTurns[0]!;
        const wake = before.messages.find((message) => message.id === messageId)!;
        terminalQueueCheck.expect(first.runId, "interrupted");
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "interrupted",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* terminalQueueCheck.checked;
        yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const restored = after.runs.filter((run) => run.userMessageId === messageId);
        const later = after.runs.find((run) => run.userMessageId === laterMessageId);
        assert.equal(after.runs.find((run) => run.userMessageId === newerWakeId)?.status, "queued");
        if (outcome === "unconfirmed") {
          assert.deepEqual(restored, []);
          assert.equal(later?.status, "starting");
          return;
        }
        assert.lengthOf(restored, 1, "the wake was lost while advancing the queue");
        assert.equal(restored[0]?.status, "starting");
        assert.deepEqual(restored[0]?.requestedAt, wake.createdAt);
        assert.equal(later?.status, "queued");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { outcome: "accepted", beforePlanning: false, legacyReceipt: false },
  { outcome: "refused", beforePlanning: false, legacyReceipt: false },
  { outcome: "refused", beforePlanning: true, legacyReceipt: false },
  { outcome: "stopped", beforePlanning: false, legacyReceipt: false },
  { outcome: "stopped", beforePlanning: false, legacyReceipt: true },
] as const)(
  "revalidates unconfirmed delegated wake settlement: $outcome, before planning=$beforePlanning, legacy receipt=$legacyReceipt",
  ({ outcome, beforePlanning, legacyReceipt }) =>
    Effect.gen(function* () {
      const terminalQueueCheck = yield* trackTerminalQueueCheck();
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const recoveryRequests =
        yield* Queue.unbounded<ProviderContinuationRequests.TrackedProviderContinuationRequest>();
      const recoveryDrained = yield* Deferred.make<void>();
      let recoveryTaken = false;
      const continuationRequestsLayer = Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.suspend(() =>
            recoveryTaken
              ? Deferred.succeed(recoveryDrained, undefined).pipe(Effect.andThen(Effect.never))
              : Queue.take(recoveryRequests).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      recoveryTaken = true;
                    }),
                  ),
                ),
          ),
        },
      );
      const { layer, started, startFirstTurn } = yield* nextTurnSelectionHarness(
        `wake-settlement-${outcome}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        undefined,
        [],
        false,
        {
          continuationRequestsLayer,
          runContinuationWorker: legacyReceipt,
          wrapProjectionStore: terminalQueueCheck.wrapProjectionStore,
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const { messageId, taskId } = yield* seedDelegatedWake(threadId, first);
        const settleId = CommandId.make(
          legacyReceipt ? `command:mailbox-unconfirmed:${first.runId}:1` : "wake-unconfirmed",
        );
        const claim = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "wake-test", lane: "turns" }),
        );
        assert.equal(claim.commandId, CommandId.make("wake"));
        assert.equal(claim.request.type, "provider-turn.steer");
        const now = yield* DateTime.now;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.find((run) => run.id === first.runId)!;
        const siblingId = NodeId.make("task:stopped-wake-sibling");
        const task = projection.subagents.find((task) => task.id === taskId)!;
        if (outcome === "stopped") {
          const commandId = CommandId.make("wake-captured-stop");
          const providerThread = projection.providerThreads.find(
            (providerThread) => providerThread.id === run.providerThreadId,
          )!;
          const providerSessionId = providerThread.providerSessionId;
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (providerSessionId === null || nativeThreadId == null)
            throw new Error("Expected the fixture's live provider binding.");
          yield* sink.commitCommand({
            commandId,
            threadId,
            commandType: "provider-session.detach",
            acceptedAt: now,
            runtimeStop: {
              identity: {
                request: {
                  commandId,
                  threadId,
                  target: {
                    evidenceRevision: 1,
                    binding: {
                      threadId,
                      providerThreadId: providerThread.id,
                      providerSessionId,
                      providerInstanceId: instanceId,
                      driver,
                      nativeThreadId,
                      runtimeGeneration: "synthetic-generation",
                    },
                  },
                },
                actor: {
                  sessionId: AuthSessionId.make("synthetic-stop"),
                  subject: "owner",
                  method: "browser-session-cookie",
                },
                actorDigest: "synthetic-stop",
                affectedRunIds: [],
                attributedRunId: run.id,
              },
              revalidate: Effect.void,
            },
            events: [],
            effects: [
              {
                id: `effect:${commandId}:captured-runtime-stop`,
                commandId,
                threadId,
                request: {
                  type: "provider-session.detach",
                  providerSessionId,
                  runtimeStopCommandId: commandId,
                },
              },
            ],
          });
        }
        if (outcome === "stopped") {
          yield* outbox.reconcileAfterProcessLoss;
        } else {
          assert.isTrue(
            yield* outbox.succeed({ effectId: claim.id, workerId: "wake-test", claim }),
          );
        }
        const terminalStatus = outcome === "stopped" ? "interrupted" : "completed";
        terminalQueueCheck.expect(run.id, terminalStatus);
        yield* sink.write({
          events: [
            {
              id: EventId.make("wake-source-ended"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                ...run,
                status: terminalStatus,
                completedAt: now,
              },
            },
            ...(outcome !== "stopped"
              ? []
              : [
                  {
                    id: EventId.make("wake-pending-sibling"),
                    type: "subagent.updated" as const,
                    threadId,
                    runId: run.id,
                    nodeId: siblingId,
                    occurredAt: now,
                    payload: {
                      ...task,
                      id: siblingId,
                      result: "sibling result",
                      completionDelivery: { state: "pending" as const, observedByRunId: null },
                    },
                  },
                ]),
          ],
        });
        yield* terminalQueueCheck.checked;
        yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
        offers.length = 0;

        const commit = sink.commitCommand;
        if (outcome === "refused" && beforePlanning)
          yield* makeWakeSteerOutcomes(sql).record(claim, outcome, "exact-offer");
        const spy =
          outcome === "stopped" || beforePlanning
            ? undefined
            : vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
                input.commandId === settleId
                  ? makeWakeSteerOutcomes(sql)
                      .record(claim, outcome, "exact-offer")
                      .pipe(Effect.orDie, Effect.andThen(commit(input)))
                  : commit(input),
              );
        const settle = {
          type: "notification.delivery.record",
          commandId: settleId,
          threadId,
          messageId,
          unconfirmed: true,
        } as const;
        if (legacyReceipt) {
          yield* sink.commitCommand({
            commandId: settleId,
            commandType: settle.type,
            threadId,
            acceptedAt: now,
            events: [],
            effects: [],
          });
          const matchesWake = (offer: ProviderContinuationRequests.ProviderContinuationRequest) =>
            offer.delegatedCompletion?.messageId === messageId &&
            offer.delegatedCompletion.steerRecovery?.type === "unconfirmed";
          yield* orchestrator.recoverDelegatedTasks;
          const startupOffer = offers.find(matchesWake);
          if (!startupOffer) throw new Error("Startup did not discover the stopped wake.");
          offers.length = 0;
          const prior = yield* orchestrator.dispatch(settle);
          assert.deepEqual(prior.storedEvents, []);
          assert.isTrue(
            offers.some(matchesWake),
            "Replaying the eventless receipt stranded the stopped wake.",
          );
          yield* Queue.offer(recoveryRequests, {
            request: startupOffer,
            release: () => {},
            settle: () => {},
          });
          yield* Deferred.await(recoveryDrained);
          offers.length = 0;
          const replay = yield* orchestrator.dispatch(settle);
          assert.equal(replay.sequence, prior.sequence);
          assert.isFalse(offers.some(matchesWake));
        }
        const decision = yield* orchestrator
          .dispatch(settle)
          .pipe(Effect.ensuring(Effect.sync(() => spy?.mockRestore())));
        const decided = yield* orchestrator.getThreadProjection(threadId);
        const current = decided.runs.find((row) => row.id === run.id)!.delegatedCompletion!;
        const original = decided.subagents.find((row) => row.id === taskId)!;
        assert.equal(original.result, "done");
        assert.equal(original.completionDelivery?.state, "claimed");
        if (outcome === "stopped") {
          assert.deepEqual(current.delivery?.taskIds, [siblingId]);
          assert.equal(current.delivery?.generation, 2);
          assert.isFalse(decided.runs.some((row) => row.userMessageId === messageId));
          assert.lengthOf(started, 1);
          assert.lengthOf(
            decided.turnItems.filter(
              (item) =>
                item.type === "system_notice" &&
                item.title === "Delegated result delivery not confirmed",
            ),
            1,
          );
          return;
        }

        assert.deepEqual(decision.storedEvents, [], "stale uncertainty consumed the wake");
        assert.equal(current.delivery?.messageId, messageId);
        const expectedOffer = {
          type: outcome === "accepted" ? "accepted" : "redeliver",
          effectId: claim.id,
        };
        assert.isTrue(
          offers.some(
            (offer) =>
              offer.delegatedCompletion?.messageId === messageId &&
              offer.delegatedCompletion.steerRecovery?.type === expectedOffer.type &&
              "effectId" in offer.delegatedCompletion.steerRecovery &&
              offer.delegatedCompletion.steerRecovery.effectId === expectedOffer.effectId,
          ),
        );
        if (outcome === "accepted") {
          yield* orchestrator.dispatch({
            type: "notification.delivery.record",
            commandId: CommandId.make("late-wake-accept"),
            threadId,
            messageId,
            steerEffectId: claim.id,
          });
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            delivered.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
            "delivered",
          );
        } else {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: wakeSteerRedeliveryId(claim.id),
            threadId,
            messageId,
            steerFollowUpOfRunId: run.id,
            text: "Delegated task completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [taskId] },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.lengthOf(
            (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
              (row) => row.userMessageId === messageId,
            ),
            1,
          );
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("steers a promoted scheduled delivery with the thread's current selection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-scheduled-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled"),
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          text: "scheduled",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.deepEqual(queuedRun.modelSelection, runSelection);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, [
          '[T3 Code: scheduled task "task:scheduled" sent this prompt, not the user typing in this chat.]\n\nscheduled',
        ]);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("delivers a deferred agent steer while preserving a newer pick for future turns", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn, events } =
        yield* nextTurnSelectionHarness("deferred-agent-steer-selection");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("turn-not-ready"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...turn, status: "pending" },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent-steer"),
          threadId,
          messageId: MessageId.make("message:agent-steer"),
          text: "agent steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const deferred = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.equal(deferred.steerWhenReadyRunId, started[0]!.runId);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        const promoted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === deferred.id &&
              event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
        yield* Fiber.join(promoted);
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.deepEqual(steeredSelections, [undefined]);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
        assert.deepEqual(
          projection.runs.find((run) => run.id === started[0]!.runId)?.modelSelection,
          runSelection,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: claudeSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("the Claude instance never starts a turn here"),
};

// Queues a scheduled delivery behind the Codex turn, stops that turn (Stop holds the queue), then
// switches the thread to Claude: a thread changes instance only while no run is active.
const scheduledDeliveryAfterClaudeSwitch = (name: string, text: string) =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness(
      name,
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [claudeAdapter],
    );
    const queueAndSwitch = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled"),
        threadId,
        messageId: MessageId.make("message:scheduled"),
        scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.equal(queuedRun.providerInstanceId, instanceId);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const first = harness.started[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });
      yield* worker.drain();
      const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(stopped.find((run) => run.id === first.runId)?.status, "interrupted");
      const held = stopped.find((run) => run.id === queuedRun.id);
      assert.equal(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select-claude"),
        threadId,
        modelSelection: claudeSelection,
      });
      return { threadId, queuedRun };
    });
    return { ...harness, queueAndSwitch };
  });

it.effect("checks an edited scheduled /goal against the thread's current provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "edit-scheduled-goal",
        "scheduled",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        const editError = yield* orchestrator
          .dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId,
            runId: queuedRun.id,
            text: "/goal pause",
          })
          .pipe(Effect.flip);

        assert.match(String(editError.cause), /Claude goals cannot be paused or resumed/);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (message) => message.id === queuedRun.userMessageId,
          )?.text,
          "scheduled",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("checks a queued scheduled /goal against the thread's current provider at start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "start-scheduled-goal",
        "/goal pause",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failure = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === queuedRun.id,
        );
        assert.equal(started.length, 1);
        assert.equal(projection.runs.find((run) => run.id === queuedRun.id)?.status, "failed");
        assert.equal(
          failure?.type === "error" ? failure.failure.code : null,
          "queued_start_failed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("marks the model switch on a promoted message that restarts the turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-restart-switch",
      true,
      false,
    );
    const otherSelection = { ...runSelection, model: "other-model" };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "queued",
          attachments: [],
          modelSelection: otherSelection,
          modelSelectionExplicit: true,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(withOwnerSelectionIngress);
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        })
        .pipe(withOwnerSelectionIngress);
      yield* worker.drain();

      const promoted = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "message:queued",
      );
      assert.deepEqual(promoted?.type === "user_message" ? promoted.modelSwitch : undefined, {
        from: runSelection,
        to: otherSelection,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-after-stop");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      // The worker has not delivered the interrupt yet, so the run still reads as running.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: first.runId,
        })
        .pipe(Effect.flip);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");
      assert.deepEqual(steered, []);
      const queued = projection.runs.find((run) => run.id === queuedRun.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.queueHeld);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("holds a plain send behind the stopped queue until explicit resume", () =>
  Effect.gen(function* () {
    const interruptReached = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "plain-send-after-stop",
      false,
      true,
      Deferred.succeed(interruptReached, undefined).pipe(
        Effect.andThen(Deferred.await(releaseInterrupt)),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (id: string, delivery: "queue" | "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          ...(delivery === "queue"
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", "queue");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
        holdQueue: true,
      });
      // Send while the provider is still stopping.
      yield* send("sent", "auto");
      // Once the stop settles, the run-update reactor promotes the queue on
      // its own fiber, so read the queue while the provider is still stopping.
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(interruptReached);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(started.length, 1);
      const queued = projection.runs
        .filter((run) => run.status === "queued")
        .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
      assert.deepEqual(
        queued.map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["queued", "sent"],
      );
      assert.deepEqual(
        queued.map((run) => run.queueHeld),
        [true, true],
      );
      const heldRunIds = queued.map((run) => run.id);
      yield* Deferred.succeed(releaseInterrupt, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(steered, []);
      assert.equal(started.length, 1);
      const heldRuns = Effect.fn("readHeldRuns")(function* () {
        const current = yield* orchestrator.getThreadProjection(threadId);
        return heldRunIds.map((id) => current.runs.find((run) => run.id === id));
      });
      assert.deepEqual(
        (yield* heldRuns()).map((run) => [run?.status, run?.queueHeld]),
        [
          ["queued", true],
          ["queued", true],
        ],
      );
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-after-plain-send"),
        threadId,
      });
      const resumed = yield* heldRuns();
      assert.deepEqual(
        resumed.map((run) => run?.id),
        heldRunIds,
      );
      assert.isFalse(resumed.some((run) => run?.queueHeld === true));
    }).pipe(Effect.provide(layer));
  }),
);

// Valid successful terminal-first snapshot without any prior running provider_turn.updated event.
const terminalFirstCompleted = (threadId: ThreadId): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: "terminal-first completed",
  threadId,
  build: (turn) =>
    DateTime.now.pipe(
      Effect.map((now) => ({
        events: [
          {
            type: "turn.terminal",
            driver: turn.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            evidenceKind: "provider_result",
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: turn.driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.ordinal,
              status: "completed",
              startedAt: turn.startedAt,
              completedAt: now,
            },
            failure: null,
            threadDisposition: "reusable",
          },
        ],
        ingested: (event) =>
          event.type === "run.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      })),
    ),
});

const deferredSteerStory = Story.make({
  name: "deferred-steer-delivery",
  continueThreadsAfterServerUpdate: true,
  providers: {
    codex: {
      driver: "codex",
      scriptEnsureThread: true,
    },
  },
});

it.effect(
  "delivers a deferred steer exactly once on terminal-first turn completion without first-prompt joining",
  () => {
    const thread = Thread.ref("terminal-first");
    return deferredSteerStory(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "A")),
      Story.call(Provider.ensureThread),
      Story.when(Thread.steer(thread, "B")),
      Story.runs(thread, ["starting", "queued"]),

      Story.succeed(Provider.ensureThread),
      Story.call(Provider.startTurn, { threadId: thread, text: "A" }),
      Story.succeed(Provider.startTurn),
      // Terminal-first completion without an intermediate running provider-turn snapshot:
      // A settles alone, and B is promoted and delivered once as its own turn.
      Story.emit(terminalFirstCompleted(thread)),
      Story.turnStarts(thread, "B"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
      Story.projection(thread, (projection) => {
        assert.deepEqual(
          projection.messages
            .filter((message) => message.role === "user")
            .map((message) => message.text),
          ["A", "B"],
        );
      }),
    );
  },
);

it.effect(
  "never sends a deferred steer that was cancelled during turn startup without first-prompt joining",
  () => {
    const thread = Thread.ref("cancelled-during-startup");
    return deferredSteerStory(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "A")),
      Story.call(Provider.ensureThread),
      Story.when(Thread.steer(thread, "B")),
      Story.runs(thread, ["starting", "queued"]),
      Story.when(Thread.cancelQueued(thread, 0)),
      Story.runs(thread, ["starting", "cancelled"]),

      Story.succeed(Provider.ensureThread),
      Story.call(Provider.startTurn, { threadId: thread, text: "A" }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "cancelled"]),
    );
  },
);

it.effect(
  "keeps a restart-held steer queued until explicitly released without first-prompt joining",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "deferred-steer-restart-hold-" }),
      );
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
      let steerCalls = 0;

      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  const turnNow = yield* DateTime.now;
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: turnNow,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () =>
                Effect.sync(() => {
                  steerCalls += 1;
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            });
          }),
      };

      const database = SqlitePersistence.layerMemory;
      const environment = Layer.succeed(
        Environment.ServerEnvironmentIdentity,
        Environment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("deferred-steer-restart-hold")),
        }),
      );
      const checkout = PreparedStartCheckout.layer.pipe(
        Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(
          ServerConfig.ServerConfig.layerTest(cwd, { prefix: "deferred-steer-restart-hold-" }),
        ),
        Layer.provide(environment),
        Layer.provide(database),
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      );
      const harnessLayer = ProviderReplayHarness.layerWithRegistryAndServices(
        { name: "deferred-steer-restart-hold", runtimePolicyOverride: { cwd } },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: database,
          preparedStartCheckoutLayer: checkout,
          runEffectWorker: false,
          continueThreadsAfterServerUpdate: true,
        },
      );
      const testLayer = Layer.fresh(ProviderRuntimeRecoveryService.layer).pipe(
        Layer.provide(UnattendedStartAdmission.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            harnessLayer,
            checkout,
            Layer.mergeAll(StartRefusals.layer, ControlAdmission.layer).pipe(
              Layer.provide(database),
            ),
            environment,
            ContinuityAdmissionTestkit.layerAbsent,
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            NodeServices.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const recoveryWithUnattended =
          yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;

        const threadId = ThreadId.make("thread:held-steer-after-restart");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const completeLatestTurn = Effect.gen(function* () {
          const turn = started.at(-1)!;
          const completed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turn.runId &&
              event.payload.status === "completed",
          );
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(completed);
          yield* worker.drain();
        });

        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project:held-steer-after-restart");
        const createdAtIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
          VALUES(${projectId},'Restart held steer',${cwd},'[]',${createdAtIso},${createdAtIso})`;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: "Restart held steer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Warm up the provider thread so a subsequent unsent MCP start is certified resendable.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("warmup"),
          threadId,
          messageId: MessageId.make("message:warmup"),
          text: "warmup",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const warmupRunning = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* worker.drain();
        yield* Fiber.join(warmupRunning);
        yield* completeLatestTurn;

        // Dispatch A (unclaimed starting MCP run) and steer B onto A before startup recovery runs.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-a"),
          threadId,
          messageId: MessageId.make("message:a"),
          text: "A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const beforeSteer = yield* orchestrator.getThreadProjection(threadId);
        const runA = beforeSteer.runs.find(
          (run) => run.userMessageId === MessageId.make("message:a"),
        )!;
        assert.equal(runA.status, "starting");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-b"),
          threadId,
          messageId: MessageId.make("message:b"),
          text: "B",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runA.id },
          createdBy: "user",
          creationSource: "web",
        });
        const beforeRestart = yield* orchestrator.getThreadProjection(threadId);
        const runBBefore = beforeRestart.runs.find(
          (run) => run.userMessageId === MessageId.make("message:b"),
        )!;
        assert.equal(runBBefore.status, "queued");
        assert.equal(runBBefore.steerWhenReadyRunId, runA.id);

        // Restart recovery resends certified-unsent A and holds B while clearing its steer binding.
        yield* recoveryWithUnattended.reconcile("startup");
        const afterRestart = yield* orchestrator.getThreadProjection(threadId);
        const runAAfterRestart = afterRestart.runs.find((run) => run.id === runA.id)!;
        assert.equal(runAAfterRestart.status, "starting");
        const runBAfterRestart = afterRestart.runs.find((run) => run.id === runBBefore.id)!;
        assert.equal(runBAfterRestart.status, "queued");
        assert.equal(runBAfterRestart.queueHeld, true);
        assert.isUndefined(runBAfterRestart.steerWhenReadyRunId);

        // Resent A must start with only "A" (never joining held B) and must not promote B.
        const aRunning = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* worker.drain();
        assert.equal(started.length, 2);
        yield* Fiber.join(aRunning);
        assert.equal(
          started[1]!.message.text,
          "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nA",
        );
        assert.isFalse(started[1]!.message.text.includes("B"));
        assert.equal(steerCalls, 0);

        yield* completeLatestTurn;
        assert.equal(started.length, 2);
        assert.equal(steerCalls, 0);
        const afterA = yield* orchestrator.getThreadProjection(threadId);
        const runBAfterA = afterA.runs.find((run) => run.id === runBBefore.id)!;
        assert.equal(runBAfterA.status, "queued");
        assert.equal(runBAfterA.queueHeld, true);

        // Releasing the queue delivers B once as its own turn.
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-queue"),
          threadId,
        });
        const bRunning = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* worker.drain();
        assert.equal(started.length, 3);
        yield* Fiber.join(bRunning);
        assert.equal(started[2]!.message.text, "B");
        assert.equal(steerCalls, 0);

        yield* completeLatestTurn;
        const finalProjection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          finalProjection.runs.map((run) => run.status),
          ["completed", "completed", "completed"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Stop holds a promoted skill through an account switch without interrupting its new generation",
  () => {
    const thread = Thread.ref("stop-skill-switch");
    const calls: Array<{
      readonly generation: string | undefined;
      readonly target: string | undefined;
      readonly operation: string;
    }> = [];
    const account: StoryProviderConfig = {
      driver: "codex",
      continuationKey: "codex:home:/shared",
      needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$review")),
      observeTurnCall: (generation, call) => {
        calls.push({
          generation,
          target: call.providerThread.runtimeIdentity?.runtimeGeneration,
          operation: "message" in call ? call.message.text : "interrupt",
        });
      },
    };
    const story = Story.make({
      name: "stop-skill-switch",
      defaultModel: modelSelection,
      providers: { codex: account, codex_alt: account },
    });
    const { codex, codex_alt: replacement } = story.providers;
    const alternate = { ...modelSelection, instanceId: ProviderInstanceId.make("codex_alt") };
    let first: string | undefined;
    return story(
      Story.runningTurn(thread, "original"),
      Story.projection(thread, (p) => {
        first = p.providerThreads[0]?.runtimeIdentity?.runtimeGeneration;
        assert.isString(first);
      }),
      Story.when(Thread.queue(thread, "$review changes", { modelSelection: alternate })),
      Story.when(Thread.promoteQueued(thread, 0, { restartForSkill: "current" })),
      Story.call(codex.interruptTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.runs(thread, ["interrupted", "queued:held"]),
      // Resume before the skill interrupt returns. Both it and Stop must target the old writer.
      Story.when(Thread.resumeQueue(thread)),
      Story.succeed(codex.interruptTurn),
      Story.call(codex.interruptTurn, { threadId: thread }),
      Story.succeed(codex.interruptTurn),
      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, "$review changes", { provider: replacement }),
      Story.projection(thread, (p) => {
        const next = p.providerThreads.find((pt) => pt.id === p.thread.activeProviderThreadId)
          ?.runtimeIdentity?.runtimeGeneration;
        assert.isString(next);
        assert.notEqual(next, first);
        assert.deepEqual(calls, [
          { generation: first, target: first, operation: "original" },
          { generation: first, target: first, operation: "interrupt" },
          { generation: first, target: first, operation: "interrupt" },
          { generation: next, target: next, operation: "$review changes" },
        ]);
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["interrupted", "completed"]),
    );
  },
);
