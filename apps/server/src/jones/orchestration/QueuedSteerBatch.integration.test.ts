import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { assert, it, vi } from "@effect/vitest";
import {
  AuthSessionId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  RuntimeRequestId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { useReplayWorkspaceCopies } from "./replayWorkspace.testkit.ts";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { copyReplayDatabase } from "./replayDatabase.testkit.ts";
import * as AuthSessions from "../../persistence/AuthSessions.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { queuedSteerBatchCandidates, validateQueuedSteerBatch } from "./QueuedSteerBatch.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import * as ProviderTurnStartService from "../../orchestration-v2/ProviderTurnStartService.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Recovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { SteerNotDispatched } from "./LateSteer.ts";
import { restoreSteerBatchRetry, steerBatchRestoreReceiptId } from "./SteerRecovery.ts";
import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { queuedToolBoundaryTarget } from "../../orchestration-v2/QueuedToolBoundary.ts";
import * as RuntimeStop from "../runtime/RuntimeStop.ts";
import { makeRuntimeStopMethods } from "../runtime/RuntimeStopSqlite.ts";
import { ScopedTaskStop } from "../remoteDelegation/StopScope.ts";
import { withOwnerSelectionIngress } from "../threadConfiguration/ownerIngress.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import { makeSqlFault } from "../testing/SqlFaults.testkit.ts";

useReplayWorkspaceCopies();

const database = copyReplayDatabase(SqlitePersistence.layerMemory, SqlitePersistence.layerFromPath);

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const explicitRead = "single explicit read after uncertain submission";
const failedOffers = [
  "turn ends before claim",
  "turn ends before claim, recovery first",
  "restart after failure cancels a Pi steer",
  "turn ends before offer",
  "accepted after the turn ended",
  "validation before offer",
  "lost response without offer callback",
  "single lost response without offer callback",
  explicitRead,
  `${explicitRead}, pending event pruned`,
  "restart after refusal",
  "restart after refusal with a missing receipt",
  "restart after a queue report",
  "restart after a queue report with a missing receipt",
  "ordinary Stop",
  "scoped Stop",
  "process loss during single write",
  "process loss during batch write",
  "never reports",
  "not offered",
  "single not offered",
  "refused",
  "refused, first promotion event pruned",
  "unconfirmed",
  "write fails",
  "oom",
  "single",
] as const;

const makeQueuedProviderFixture = ({
  driver,
  modelSelection,
  declineSteer = false,
  failSteer,
}: {
  /** Every offer fails; only a provider that reports reads can also say what became of it. */
  readonly failSteer?: (typeof failedOffers)[number];
  readonly declineSteer?: boolean;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string };
}) =>
  Effect.sync(() => {
    const instanceId = modelSelection.instanceId;
    const eventsByThread = new Map<ThreadId, Queue.Queue<ProviderAdapter.ProviderAdapterEvent>>();
    const emitForThread = (threadId: ThreadId, event: ProviderAdapter.ProviderAdapterEvent) =>
      Effect.suspend(() => {
        const events = eventsByThread.get(threadId);
        return events === undefined
          ? Effect.die(new Error(`No synthetic provider session for ${threadId}`))
          : Queue.offer(events, event);
      });
    const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const steered: ProviderAdapter.ProviderAdapterTurnMessage[] = [];
    const interrupted: ProviderAdapter.ProviderAdapterInterruptInput[] = [];
    // Holds a steer in the adapter's preparation, before it is offered.
    const preparing = Deferred.makeUnsafe<void>();
    const prepared = Deferred.makeUnsafe<void>();
    const lost = failSteer?.startsWith("process loss") === true;
    const queuedReport = failSteer?.startsWith("restart after a queue report") === true;
    const reportsReads =
      failSteer !== undefined &&
      failSteer !== "never reports" &&
      failSteer !== "single" &&
      !failSteer.startsWith(explicitRead) &&
      !queuedReport &&
      driver !== "pi" &&
      !lost;
    const refused =
      failSteer?.startsWith("refused") === true ||
      failSteer === "oom" ||
      failSteer?.startsWith("restart after refusal") === true;
    const capabilities = CodexProviderCapabilities;
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          // For threads without an explicit worktree the replay harness supplies a fresh Git workspace.
          const { cwd } = input.runtimePolicy;
          if (cwd === null || cwd === process.cwd())
            return yield* Effect.die("Expected an isolated replay workspace");
          const now = yield* DateTime.now;
          const lifecycle = input.runtimeLifecycle;
          if (lifecycle === undefined)
            return yield* Effect.die("Synthetic adapter requires the manager's actual lifecycle");
          const runtimeGeneration = yield* lifecycle.reserve(input.threadId);
          yield* lifecycle.admit({ runtimeGeneration, threadId: input.threadId });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          let activeTurn: OrchestrationV2ProviderTurn;
          const bindThread = (providerThread: OrchestrationV2ProviderThread) =>
            lifecycle.bind({
              providerThread,
              runtimeGeneration,
              requested: ProviderAdapter.requestedRuntimeIdentity(input.modelSelection, driver),
              observed: ProviderAdapter.unobservedRuntimeIdentity(),
            });
          return {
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
            ensureThread: ({ threadId, existingProviderThread }) =>
              bindThread({
                id:
                  existingProviderThread?.id ??
                  ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => bindThread(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                assert.isDefined(turn.revalidateStartAdmission);
                yield* turn.revalidateStartAdmission!;
                eventsByThread.set(turn.threadId, events);
                started.push(turn);
                const now = yield* DateTime.now;
                activeTurn = {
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
                };
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: activeTurn,
                });
              }),
            reportsSteerAcceptance: reportsReads,
            supportsRestartSteerReceipts: () =>
              queuedReport || failSteer?.startsWith("restart after refusal") === true,
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steered.push(turn.message);
                if (queuedReport || failSteer?.startsWith(explicitRead))
                  yield* Queue.offer(events, {
                    type: "steer.updated",
                    driver,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    messageId: turn.message.messageId,
                    status: "pending",
                  });
                if (queuedReport) return;
                if (
                  failSteer === "turn ends before offer" ||
                  failSteer === "accepted after the turn ended"
                ) {
                  yield* Deferred.succeed(preparing, undefined);
                  yield* Deferred.await(prepared);
                }
                if (failSteer === "turn ends before offer")
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  });
                if (failSteer === "accepted after the turn ended") return;
                if (failSteer === "validation before offer") turn.onPreparationFailure?.();
                if (
                  reportsReads &&
                  failSteer !== "validation before offer" &&
                  !failSteer?.endsWith("lost response without offer callback") &&
                  !failSteer?.endsWith("not offered")
                ) {
                  yield* Queue.offer(events, {
                    type: "steer.updated",
                    driver,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    messageId: turn.message.messageId,
                    status: "pending",
                  });
                  if (refused) yield* turn.onRefused!("native-offer");
                  else if (!(yield* turn.onUnconfirmed!)) {
                    // Match Codex's cancellation when the worker cannot retain the pending steer.
                    yield* Queue.offer(events, {
                      type: "steer.updated",
                      driver,
                      threadId: turn.threadId,
                      runId: turn.runId,
                      messageId: turn.message.messageId,
                      status: "cancelled",
                    });
                  }
                }
                if (failSteer !== undefined)
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    cause: failSteer.endsWith("not offered")
                      ? new SteerNotDispatched({ instanceId })
                      : "synthetic failure",
                  });
                if (declineSteer)
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  });
              }),
            interruptTurn: (turn) =>
              Effect.gen(function* () {
                interrupted.push(turn);
                if (
                  failSteer !== "ordinary Stop" &&
                  failSteer !== "scoped Stop" &&
                  !queuedReport &&
                  !failSteer?.startsWith("restart after refusal")
                )
                  return;
                assert.equal(turn.providerTurnId, activeTurn.id);
                const providerTurn = {
                  ...activeTurn,
                  status: "interrupted" as const,
                  completedAt: yield* DateTime.now,
                };
                yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn });
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: providerTurn.providerThreadId,
                  providerTurnId: turn.providerTurnId,
                  providerTurn,
                  runOrdinal: started[0]!.runOrdinal,
                  status: "interrupted",
                  failure: null,
                  evidenceKind: "attributed_abort",
                  threadDisposition: "reusable",
                });
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
            captureRuntimeStop: (provider) => {
              const { runtimeGeneration, evidenceRevision } = provider.runtimeIdentity ?? {};
              if (runtimeGeneration === undefined || evidenceRevision === undefined)
                return Effect.succeed(null);
              const binding = ProviderAdapter.runtimeBinding(provider, runtimeGeneration);
              return binding === undefined
                ? Effect.succeed(null)
                : Effect.succeed({
                    binding,
                    evidenceRevision,
                    isCurrent: Effect.succeed(true),
                    stop: Effect.die("This test stops at durable acceptance"),
                  });
            },
          };
        }),
    };
    return { adapter, emitForThread, started, steered, interrupted, preparing, prepared };
  });

it.effect("replay start requires the original worker claim and accepted command receipt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-start-admission");
      const driver = ProviderDriverKind.make("codex");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
      const { adapter, started } = yield* makeQueuedProviderFixture({
        driver,
        modelSelection,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const starts = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const threadId = ThreadId.make("thread:original-start-admission");
        const commandId = CommandId.make("original-start-admission:start");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("original-start-admission:create"),
          threadId,
          projectId: ProjectId.make("project:batch"),
          title: "Original admission",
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
          commandId,
          threadId,
          messageId: MessageId.make("original-start-admission:message"),
          text: "guarded start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const receipt = yield* receipts.getByCommandId(commandId);
        assert.isTrue(Option.isSome(receipt));
        if (Option.isNone(receipt)) return;
        assert.equal(receipt.value.status, "accepted");
        const pending = (yield* outbox.listByThreadId(threadId)).filter(
          (effect) => effect.request.type === "provider-turn.start",
        );
        assert.lengthOf(pending, 1);
        assert.equal(pending[0]!.status, "pending");
        assert.equal(pending[0]!.attemptCount, 0);
        const unclaimed = yield* starts.start({ threadId, runId: run.id }).pipe(Effect.result);
        assert.equal(unclaimed._tag, "Failure");
        assert.lengthOf(started, 0);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
          "starting",
        );
        yield* worker.drain();
        assert.lengthOf(started, 1);
        assert.equal(started[0]!.runtimePolicy.cwd, cwd);
        assert.equal(started[0]!.runId, run.id);
        assert.equal(started[0]!.attemptId, run.activeAttemptId);
        const completed = yield* outbox.get(pending[0]!.id);
        assert.isTrue(Option.isSome(completed));
        if (Option.isNone(completed)) return;
        assert.equal(completed.value.status, "succeeded");
        assert.equal(completed.value.attemptCount, 1);
        assert.equal(completed.value.commandId, commandId);
        assert.deepEqual(yield* receipts.getByCommandId(commandId), receipt);
        const expiredAdmission = yield* started[0]!.revalidateStartAdmission!.pipe(Effect.result);
        assert.equal(
          expiredAdmission._tag,
          "Failure",
          "A settled claim cannot authorize another start",
        );
      }).pipe(
        Effect.provide(
          // The receipt reader shares the harness database, so it reads the orchestrator's receipts.
          CommandReceiptStore.layer.pipe(
            Layer.provideMerge(
              ProviderReplayHarness.layerWithRegistryAndServices(
                { name: "queued-start-admission" },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
                { runEffectWorker: false, databaseLayer: database },
              ),
            ),
          ),
        ),
      );
    }),
  ),
);

it.effect.each([
  { action: "resume", intervening: "stop" },
  { action: "resume", intervening: "stop held queue" },
  { action: "reorder", intervening: "stop" },
  { action: "single steer", intervening: "stop" },
  { action: "batch steer", intervening: "stop" },
  { action: "single steer", intervening: "stop before planning" },
  { action: "batch steer", intervening: "stop before planning" },
  { action: "cancel", intervening: "stop before planning" },
  { action: "single steer", intervening: "successor generation" },
  { action: "batch steer", intervening: "successor generation" },
  { action: "batch steer", intervening: "pending request" },
  { action: "batch steer", intervening: "new queue leader" },
  { action: "batch steer", intervening: "edit" },
  { action: "batch steer", intervening: "receipt" },
  { action: "single steer", intervening: "unrelated edit" },
  { action: "batch steer", intervening: "unrelated edit" },
  { action: "resume", intervening: "none" },
  { action: "single steer", intervening: "none" },
  { action: "batch steer", intervening: "none" },
] as const)(
  "queue action $action accepts only its planned inputs ($intervening)",
  ({ action, intervening }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:queue-action-stop");
      const driver = ProviderDriverKind.make("codex");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
      const { adapter, steered } = yield* makeQueuedProviderFixture({
        driver,
        modelSelection,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const read = orchestrator.getThreadProjection(threadId);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("queue-action:create"),
          threadId,
          projectId: ProjectId.make("project:queue-action"),
          title: "Queue action",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const send = (name: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`queue-action:send:${name}`),
            threadId,
            messageId: MessageId.make(`queue-action:message:${name}`),
            text: name,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
        const running = yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.threadId === threadId &&
              // The provider turn lands after its run, and a steer needs both.
              event.type === "provider-turn.updated" &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* send("active");
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* send("first queued");
        yield* send("second queued");
        const thirdQueued =
          intervening === "new queue leader" ||
          (action === "batch steer" && intervening === "unrelated edit");
        if (thirdQueued) yield* send("third queued");
        const before = yield* read;
        const target = before.runs[0]!;
        const queued = before.runs.slice(1);
        assert.deepEqual(
          queued.map(({ status }) => status),
          Array.from({ length: thirdQueued ? 3 : 2 }, () => "queued"),
        );
        const stopFirst = intervening === "stop before planning";
        const successor = intervening === "successor generation";
        const preHeld =
          stopFirst ||
          successor ||
          (action === "resume" && ["stop held queue", "none"].includes(intervening));
        const now = yield* DateTime.now;
        const queuedRunIds = queued.map((run) => run.id);
        if (preHeld)
          yield* sink.writeWithEffects({
            effects: [],
            queueHold: { reason: "restart", runIds: queuedRunIds },
            events: queued.map((run) => ({
              id: EventId.make(`queue-action:restart-hold:${run.id}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
          });
        const captureStop = Effect.gen(function* () {
          const stop = yield* RuntimeStop.CurrentRuntimeStop;
          const sessions = yield* AuthSessions.AuthSessionRepository;
          const principal = {
            sessionId: AuthSessionId.make("queue-action:actor"),
            subject: "Synthetic queue actor",
            method: "browser-session-cookie" as const,
            scopes: new Set(["orchestration:read", "orchestration:operate"] as const),
          };
          yield* sessions.create({
            ...principal,
            scopes: [...principal.scopes],
            client: {
              label: null,
              userAgent: null,
              ipAddress: null,
              deviceType: "bot",
              browser: null,
              os: null,
            },
            issuedAt: now,
            expiresAt: DateTime.add(now, { hours: 1 }),
          });
          yield* Effect.gen(function* () {
            const target = yield* stop.readTarget(threadId);
            assert.equal(target.status, "available");
            if (target.status !== "available") return yield* Effect.die("Missing Stop target");
            const request = {
              commandId: CommandId.make("queue-action:stop"),
              threadId,
              target: target.target,
            };
            if (successor) {
              // Seed the predecessor's durable intent. The same provider and
              // native conversation IDs now belong to the recording runtime.
              yield* sql.withTransaction(
                makeRuntimeStopMethods(sql).record({
                  identity: {
                    request: {
                      ...request,
                      target: {
                        ...request.target,
                        binding: {
                          ...request.target.binding,
                          runtimeGeneration: "queue-action:predecessor",
                        },
                      },
                    },
                    affectedRunIds: queuedRunIds,
                    actor: principal,
                    actorDigest: "synthetic-prior-stop",
                  },
                  revalidate: Effect.void,
                }),
              );
            } else {
              const stopped = yield* stop.stop(request);
              assert.sameMembers([...stopped.affectedRunIds], queuedRunIds);
            }
          }).pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal));
          const fenced = yield* read;
          assert.deepEqual(
            fenced.runs.slice(1).map(({ status }) => status),
            preHeld ? ["queued", "queued"] : ["cancelled", "cancelled"],
          );
          const activeTurn = fenced.providerTurns.find((turn) => turn.status === "running");
          assert.equal(activeTurn?.runAttemptId, target.activeAttemptId);
        });
        if (stopFirst || successor) yield* captureStop;

        const openRequest = sink.write({
          events: [
            {
              id: EventId.make("queue-action:question-opened"),
              type: "runtime-request.updated",
              threadId,
              runId: target.id,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("queue-action:question"),
                nodeId: target.rootNodeId!,
                providerTurnId: before.providerTurns[0]!.id,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
        const commandId = CommandId.make("queue-action:mutation");
        const common = { threadId, commandId };
        const batchItems = queued.slice(0, 2).map((run) => ({
          queuedRunId: run.id,
          messageId: run.userMessageId,
          messageUpdatedAt: DateTime.formatIso(
            before.messages.find((message) => message.id === run.userMessageId)!.updatedAt,
          ),
        }));
        const command: OrchestrationV2Command =
          action === "resume"
            ? { ...common, type: "queue.resume" }
            : action === "reorder"
              ? {
                  ...common,
                  type: "queued-run.reorder",
                  runId: queued[1]!.id,
                  beforeRunId: queued[0]!.id,
                }
              : action === "single steer"
                ? {
                    ...common,
                    type: "queued-message.promote-to-steer",
                    queuedRunId: queued[0]!.id,
                    targetRunId: target.id,
                  }
                : action === "cancel"
                  ? { ...common, type: "queued-run.cancel", runId: queued[0]!.id }
                  : {
                      ...common,
                      type: "queued-message.promote-batch-to-steer",
                      targetRunId: target.id,
                      items: batchItems,
                    };
        if (action === "cancel") {
          yield* orchestrator.dispatch(command);
          const after = yield* read;
          assert.include(
            after.runs.find(({ id }) => id === queued[0]!.id),
            {
              status: "cancelled",
            },
          );
          assert.include(
            after.runs.find(({ id }) => id === queued[1]!.id),
            {
              status: "queued",
              queueHeld: true,
            },
          );
          assert.equal(
            after.messages.find(({ id }) => id === queued[0]!.userMessageId)?.runId,
            queued[0]!.id,
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          return;
        }
        if (intervening === "none" || successor) {
          const accepted = yield* orchestrator.dispatch(command);
          const replay = yield* orchestrator.dispatch(command);
          assert.isTrue(replay.replayed);
          assert.equal(replay.sequence, accepted.sequence);
          const after = yield* read;
          const effects = yield* outbox.listByCommandId(commandId);
          if (action === "resume") {
            assert.deepEqual(
              after.runs.slice(1).map((run) => run.queueHeld),
              [false, false],
            );
            assert.deepEqual(effects, []);
          } else {
            const moved = queued.slice(0, action === "single steer" ? 1 : queued.length);
            for (const run of moved) {
              assert.equal(after.runs.find(({ id }) => id === run.id)?.status, "cancelled");
              assert.equal(
                after.messages.find(({ id }) => id === run.userMessageId)?.runId,
                target.id,
              );
            }
            assert.deepEqual(
              effects.map(({ request }) => request.type),
              [action === "single steer" ? "provider-turn.steer" : "provider-turn.steer-batch"],
            );
            yield* worker.drain();
            assert.lengthOf(steered, 1);
          }
          return;
        }

        const planned = yield* Deferred.make<Parameters<typeof sink.commitCommand>[0]>();
        const release = yield* Deferred.make<void>();
        const commit = sink.commitCommand;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(sink, "commitCommand")
              .mockImplementation((input) =>
                input.commandId === commandId
                  ? Deferred.succeed(planned, input).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(commit(input)),
                    )
                  : commit(input),
              ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const pending = yield* orchestrator
          .dispatch(command)
          .pipe(Effect.result, Effect.forkScoped);
        // A Stop recorded before planning can reject without building a commit.
        // Wait for either outcome while keeping the later Stop cases at the commit barrier.
        const earlyResult = stopFirst
          ? yield* Effect.raceFirst(
              Deferred.await(planned).pipe(Effect.as(null)),
              Fiber.join(pending),
            )
          : null;
        const queuedCommit = earlyResult === null ? yield* Deferred.await(planned) : null;
        if (intervening === "receipt") {
          // The same receipt is accepted by another writer after dispatch checked for replay.
          assert.isNotNull(queuedCommit);
          const accepted = yield* commit(queuedCommit!);
          assert.isTrue(accepted.committed);
          yield* openRequest;
          const acceptedState = yield* read;
          yield* Deferred.succeed(release, undefined);
          const replay = yield* Fiber.join(pending);
          assert.equal(replay._tag, "Success");
          if (replay._tag === "Success") {
            assert.isTrue(replay.success.replayed);
            assert.equal(replay.success.sequence, accepted.receipt.resultSequence);
          }
          assert.deepEqual((yield* read).runs, acceptedState.runs);
          assert.deepEqual((yield* read).messages, acceptedState.messages);
          assert.equal((yield* outbox.listByCommandId(commandId)).length, 1);
          return;
        }
        if (intervening === "edit" || intervening === "unrelated edit") {
          const run = intervening === "edit" ? queued[0]! : queued.at(-1)!;
          const message = before.messages.find(({ id }) => id === run.userMessageId)!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("queue-action:intervening-edit"),
                type: "message.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...message, text: "Edited during planning", updatedAt: now },
              },
            ],
          });
        } else if (intervening === "pending request") {
          yield* openRequest;
        } else if (intervening === "new queue leader") {
          const run = queued[2]!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("queue-action:move-to-front"),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, queuePosition: 1 },
              },
            ],
          });
        } else if (!stopFirst) {
          yield* captureStop;
        }
        const acceptedState = yield* read;
        const readHolds = sql`SELECT run_id, reason, held_at FROM jones_queue_holds
          WHERE thread_id = ${threadId} ORDER BY run_id`;
        const heldBefore = yield* readHolds;
        yield* Deferred.succeed(release, undefined);
        const result = earlyResult ?? (yield* Fiber.join(pending));
        const after = yield* read;
        if (intervening === "unrelated edit") {
          assert.equal(result._tag, "Success");
          const promoted = queued.slice(0, action === "single steer" ? 1 : 2);
          for (const run of promoted)
            assert.include(
              after.messages.find(({ id }) => id === run.userMessageId),
              {
                runId: target.id,
              },
            );
          const { userMessageId } = queued.at(-1)!;
          assert.deepEqual(
            after.messages.find(({ id }) => id === userMessageId),
            acceptedState.messages.find(({ id }) => id === userMessageId),
          );
          assert.equal((yield* outbox.listByCommandId(commandId)).length, 1);
          return;
        }
        const effects = yield* outbox.listByCommandId(commandId);
        const receipts =
          yield* sql`SELECT command_id FROM orchestration_command_receipts WHERE command_id = ${commandId}`;
        const events =
          yield* sql`SELECT event_type FROM orchestration_events WHERE command_id = ${commandId}`;
        if (intervening === "pending request" || intervening === "new queue leader")
          yield* worker.drain();
        assert.deepEqual(
          {
            result: result._tag,
            events: events.length,
            receipts: receipts.length,
            outbox: effects.map(({ request }) => request.type),
            providerInvocations: steered.length,
            queued: after.runs.filter((run) => run.status === "queued").length,
          },
          {
            result: "Failure",
            events: 0,
            receipts: 0,
            outbox: [],
            providerInvocations: 0,
            queued: acceptedState.runs.filter((run) => run.status === "queued").length,
          },
        );
        assert.deepEqual(after.runs, acceptedState.runs, "stale queue command changed run state");
        assert.deepEqual(after.attempts, acceptedState.attempts);
        assert.deepEqual(after.nodes, acceptedState.nodes);
        assert.deepEqual(after.messages, acceptedState.messages, "stale queue command moved input");
        assert.deepEqual(after.turnItems, acceptedState.turnItems);
        assert.deepEqual(yield* readHolds, heldBefore);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistryAndServices(
            { name: "queue-action-stop" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            { runEffectWorker: false, databaseLayer: database },
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

const batchScenarios = [
  "manual",
  "automatic",
  "completed",
  "completed after Stop",
  "completed with a transient fallback write failure",
  "declined with a transient fallback write failure",
  "declined before restart with a transient fallback write failure",
  "declined before completion with a later queued message",
  "declined while a checkpoint blocks Resume",
  "decline recorded immediately before the Resume receipt",
  "decline recorded immediately before the queued start",
  "restart after skipping notices and then saving a new model",
  "restart after re-promoting a restored decline",
  "restart after re-promoting a committed restore with an unsettled claim",
  "restart after re-promoting a committed restore with an exhausted claim",
  "restart after re-promoting a restored single decline",
  "a declined single retains its explicit model",
  "restart with a later-position completion at the same request time",
  "restart after re-promoting with missing prior restoration evidence",
  "declined with captured Stop after restore planning",
  "switched",
  "bounded",
  "saved-speed",
  "automatic-goal-with-saved-speed",
] as const;

it.effect.each(batchScenarios)(
  "originals use one batch effect and preserve delivery on %s",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const recoverSkippedNotices =
          mode === "restart after skipping notices and then saving a new model";
        const sameTimeCompletion =
          mode === "restart with a later-position completion at the same request time";
        const unsettledRestore =
          mode === "restart after re-promoting a committed restore with an unsettled claim";
        const exhaustedRestore =
          mode === "restart after re-promoting a committed restore with an exhausted claim";
        const priorSingle = mode === "restart after re-promoting a restored single decline";
        const singleModel = mode === "a declined single retains its explicit model";
        const automaticGoal = mode === "automatic-goal-with-saved-speed";
        const automatic = mode === "automatic" || automaticGoal;
        const restartAfterDecline =
          mode === "declined before restart with a transient fallback write failure";
        const checkpointBlocksResume = mode === "declined while a checkpoint blocks Resume";
        const lateRefusal =
          mode === "decline recorded immediately before the Resume receipt"
            ? "resume"
            : mode === "decline recorded immediately before the queued start"
              ? "start"
              : undefined;
        const declinedBeforeCompletion =
          mode === "declined before completion with a later queued message" ||
          checkpointBlocksResume ||
          lateRefusal !== undefined;
        const declineWithWriteFailure =
          mode === "declined with a transient fallback write failure" ||
          restartAfterDecline ||
          declinedBeforeCompletion;
        const fallbackFailure =
          mode === "completed with a transient fallback write failure" || declineWithWriteFailure;
        const stopAtCommit = mode === "declined with captured Stop after restore planning";
        const missingRestoration =
          mode === "restart after re-promoting with missing prior restoration evidence";
        const repromote =
          mode === "restart after re-promoting a restored decline" ||
          missingRestoration ||
          unsettledRestore ||
          exhaustedRestore ||
          priorSingle;
        const declineSteer = declineWithWriteFailure || stopAtCommit || repromote || singleModel;
        const count =
          fallbackFailure || stopAtCommit || repromote || singleModel
            ? 3
            : automaticGoal
              ? 19
              : mode === "switched" ||
                  mode === "saved-speed" ||
                  recoverSkippedNotices ||
                  sameTimeCompletion
                ? 4
                : 22;
        const promotedCount = mode === "bounded" ? 2 : count;
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "test-model" };
        const { adapter, started, steered } = yield* makeQueuedProviderFixture({
          driver,
          modelSelection,
          declineSteer,
        });
        let commitTimeStop: Effect.Effect<void> | undefined;
        let recordLateRefusal: Effect.Effect<void> | undefined;
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread:queued-batch");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:batch"),
            title: "Batch",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamStoredEvents.pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event: OrchestrationV2DomainEvent) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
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
            text: automaticGoal ? "/goal Verify queue delivery" : "first",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          // Fail with the actual retained effect error before awaiting a running
          // signal that a failed first start can never publish.
          const failedStarts = yield* sql`
            SELECT effect_type, status, last_error FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND last_error IS NOT NULL`;
          assert.deepEqual(failedStarts, []);
          const initialEffects = yield* sql`
            SELECT effect_type, status, last_error FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}`;
          assert.lengthOf(started, 1, JSON.stringify(initialEffects));
          yield* Fiber.join(running);
          const savedSelection = {
            ...modelSelection,
            options: [{ id: "serviceTier", value: "ultrafast" }],
          };
          const saveSpeed = () =>
            orchestrator
              .dispatch({
                type: "thread.model-selection.set",
                commandId: CommandId.make("save-speed"),
                threadId,
                modelSelection: savedSelection,
              })
              .pipe(withOwnerSelectionIngress);
          if (mode === "saved-speed") yield* saveSpeed();
          const threads = yield* ThreadManagementService.ThreadManagementService.pipe(
            Effect.provide(
              ThreadManagementService.layer.pipe(
                Layer.provide(ServerSettings.layerTest()),
                Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
              ),
            ),
          );
          const originalBatchModel = { ...modelSelection, model: "original-batch-model" };
          const fromLinkedComputer = (i: number) => i === 1 && !automatic;
          for (let i = 0; i < count; i++) {
            if (recoverSkippedNotices) yield* TestClock.adjust("1 millis");
            if (automaticGoal && i === 1) {
              const beforeSave = yield* orchestrator.getThreadProjection(threadId);
              assert.deepEqual(
                beforeSave.runs.find((run) => run.status === "queued")?.modelSelection,
                modelSelection,
              );
              yield* TestClock.adjust("1 millis");
              yield* saveSpeed();
            }
            const input = {
              commandId: CommandId.make(`queue:${i}`),
              projectId: ProjectId.make("project:batch"),
              threadId,
              messageId: MessageId.make(`message:${i}`),
              text: mode === "bounded" && i === 2 ? "x".repeat(120_000) : `queued input ${i}`,
              attachments:
                i === 0
                  ? [
                      {
                        id: ChatAttachmentId.make("batch-file"),
                        type: "file",
                        name: "context.txt",
                        mimeType: "text/plain",
                        sizeBytes: 1,
                      } satisfies ChatAttachment,
                    ]
                  : [],
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              ...(fromLinkedComputer(i)
                ? {
                    linkedSender: {
                      environmentId: EnvironmentId.make("environment:linked"),
                      threadId: ThreadId.make("linked-sender"),
                      title: "Linked sender",
                    },
                  }
                : { senderThreadId: ThreadId.make(`sender:${i}`) }),
            };
            if (automatic) yield* threads.sendToThread({ ...input, mode: "queue" });
            else
              yield* orchestrator.dispatch({
                ...input,
                type: "message.dispatch",
                dispatchMode: { type: "queue_after_active" },
                ...(recoverSkippedNotices
                  ? i % 2 === 1
                    ? {
                        creationSource: "server",
                        notification: {
                          source: { kind: "system" },
                          outcome: "updated",
                          summary: `Queued notice ${i}`,
                        },
                      }
                    : { modelSelection: originalBatchModel }
                  : singleModel && i === 0
                    ? { modelSelection: originalBatchModel }
                    : {}),
              });
          }
          if (priorSingle || singleModel) {
            const initial = yield* orchestrator.getThreadProjection(threadId);
            const members = queuedSteerBatchCandidates(initial, started[0]!.runId);
            yield* orchestrator.dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("batch:prior-single"),
              threadId,
              targetRunId: started[0]!.runId,
              queuedRunId: members[0]!.run.id,
            });
            if (singleModel) {
              yield* TestClock.adjust("1 millis");
              yield* saveSpeed();
            }
            yield* worker.drain();
            const restored = yield* orchestrator.getThreadProjection(threadId);
            if (singleModel) {
              assert.deepEqual(
                restored.runs.find(
                  (run) =>
                    run.userMessageId === members[0]!.run.userMessageId && run.status === "queued",
                )?.modelSelection,
                originalBatchModel,
              );
              assert.deepEqual(restored.thread.modelSelection, savedSelection);
              assert.lengthOf(steered, 1);
              return;
            }
            const nextMembers = queuedSteerBatchCandidates(restored, started[0]!.runId);
            assert.lengthOf(nextMembers, count);
            yield* threads.promoteQueuedBatch!({
              commandId: CommandId.make("batch:after-single"),
              threadId,
              targetRunId: started[0]!.runId,
              queuedRunIds: nextMembers.map(({ run }) => run.id),
            });
            const recovery = yield* Recovery.make.pipe(Effect.provide(layerIdAllocatorWithRandom));
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const again = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              queuedRunsInDeliveryOrder(again).map((row) => [row.userMessageId, row.queueHeld]),
              nextMembers.map(({ run }) => [run.userMessageId, true]),
            );
            assert.lengthOf(steered, 1);
            return;
          }
          if (recoverSkippedNotices || sameTimeCompletion) {
            const before = yield* orchestrator.getThreadProjection(threadId);
            const queuedByPosition = (runs: typeof before.runs) =>
              runs
                .filter((row) => row.status === "queued")
                .toSorted(
                  (a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal),
                );
            const original = queuedByPosition(before.runs);
            assert.deepEqual(
              original.map((row) => row.userMessageId),
              ["message:0", "message:1", "message:2", "message:3"],
            );
            const completion = before.messages.find(
              ({ id }) => id === (sameTimeCompletion ? "message:3" : "message:1"),
            )!;
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("batch:completion-message"),
                  type: "message.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...completion,
                    delegatedCompletion: {
                      parentRunId: started[0]!.runId,
                      generation: 1,
                      taskIds: [NodeId.make("batch:completed-delegation")],
                    },
                  },
                },
              ],
            });
            const withCompletion = yield* orchestrator.getThreadProjection(threadId);
            const members = queuedSteerBatchCandidates(withCompletion, started[0]!.runId);
            assert.deepEqual(
              members.map(({ run }) => run.userMessageId),
              sameTimeCompletion
                ? ["message:0", "message:1", "message:2"]
                : ["message:0", "message:2"],
            );
            const expected = sameTimeCompletion
              ? ["message:3", "message:0", "message:1", "message:2"]
              : original.map((run) => run.userMessageId);
            assert.deepEqual(
              queuedRunsInDeliveryOrder(withCompletion).map((run) => run.userMessageId),
              expected,
            );
            yield* threads.promoteQueuedBatch!({
              commandId: CommandId.make("batch:skip-notices"),
              threadId,
              targetRunId: started[0]!.runId,
              queuedRunIds: members.slice(0, 2).map(({ run }) => run.id),
            });
            yield* TestClock.adjust("1 millis");
            const newer = { ...modelSelection, model: "saved-for-later" };
            yield* orchestrator
              .dispatch({
                type: "thread.model-selection.set",
                commandId: CommandId.make("batch:save-model"),
                threadId,
                modelSelection: newer,
              })
              .pipe(withOwnerSelectionIngress);
            yield* TestClock.adjust("1 millis");
            const recovery = yield* Recovery.make.pipe(Effect.provide(layerIdAllocatorWithRandom));
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const restored = yield* orchestrator.getThreadProjection(threadId);
            const queue = queuedByPosition(restored.runs);
            assert.deepEqual(
              {
                queue: queuedRunsInDeliveryOrder(restored).map((row) => row.userMessageId),
                savedModel: restored.thread.modelSelection,
              },
              {
                queue: expected,
                savedModel: newer,
              },
            );
            if (sameTimeCompletion) return;
            for (const { run } of members) {
              const recovered = queue.find((row) => row.userMessageId === run.userMessageId);
              assert.deepInclude(recovered, {
                queueHeld: true,
                modelSelection: originalBatchModel,
              });
            }
            assert.lengthOf(started, 1);
            assert.isEmpty(steered);
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("batch:resume-restored"),
              threadId,
            });
            yield* worker.drain();
            assert.lengthOf(started, 2);
            assert.equal(started[1]!.message.messageId, "message:0");
            assert.deepEqual(started[1]!.modelSelection, originalBatchModel);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
              newer,
            );
            return;
          }
          if (mode === "switched") {
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const sink = yield* EventSink.EventSinkV2;
            const now = yield* DateTime.now;
            yield* sink.write({
              events: projection.runs
                .filter((run) => run.status === "queued")
                .map((run, i) => ({
                  id: EventId.make(`historical-config:${i}`),
                  type: "run.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    ...run,
                    providerInstanceId: ProviderInstanceId.make("previous-account"),
                    providerThreadId: ProviderThreadId.make("previous-thread"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("previous-account"),
                      model: "previous-model",
                      options: [{ id: "reasoningEffort", value: "low" }],
                    },
                  },
                })),
            });
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const command: Extract<
            OrchestrationV2Command,
            { type: "queued-message.promote-batch-to-steer" }
          > = {
            type: "queued-message.promote-batch-to-steer",
            commandId: CommandId.make("batch"),
            threadId,
            targetRunId: started[0]!.runId,
            items: before.runs
              .filter((run) => run.status === "queued")
              .slice(0, promotedCount)
              .map((run) => ({
                queuedRunId: run.id,
                messageId: run.userMessageId,
                messageUpdatedAt: DateTime.formatIso(
                  before.messages.find((message) => message.id === run.userMessageId)!.updatedAt,
                ),
              })),
          };
          if (mode === "saved-speed") {
            assert.deepEqual(before.thread.modelSelection, savedSelection);
            assert.deepEqual(
              before.runs.find((run) => run.id === command.targetRunId)?.modelSelection,
              modelSelection,
            );
            assert.isTrue("error" in validateQueuedSteerBatch(before, command, true));
          }
          if (automaticGoal) {
            assert.deepEqual(before.thread.modelSelection, savedSelection);
            const queued = before.runs.filter((run) => run.status === "queued");
            for (const run of queued) {
              assert.deepEqual(run.modelSelection, savedSelection);
              assert.equal(run.queuedToolBoundaryFollowUpOfRunId, command.targetRunId);
            }
            assert.isFalse("error" in validateQueuedSteerBatch(before, command, true));
          }
          for (const index of [0, 1]) {
            for (const field of ["instance", "thread", "model", "options"] as const) {
              const changed = {
                ...before,
                runs: before.runs.map((run) =>
                  run.id !== command.items[index]!.queuedRunId
                    ? run
                    : {
                        ...run,
                        queuedToolBoundaryFollowUpOfRunId: undefined,
                        ...(field === "instance"
                          ? { providerInstanceId: ProviderInstanceId.make("old-account") }
                          : {}),
                        ...(field === "thread"
                          ? { providerThreadId: ProviderThreadId.make("old-thread") }
                          : {}),
                        ...(field === "model"
                          ? { modelSelection: { ...run.modelSelection, model: "old-model" } }
                          : {}),
                        ...(field === "options"
                          ? {
                              modelSelection: {
                                ...run.modelSelection,
                                options: [{ id: "reasoningEffort", value: "low" }],
                              },
                            }
                          : {}),
                      },
                ),
              };
              assert.isFalse("error" in validateQueuedSteerBatch(changed, command));
              assert.isTrue("error" in validateQueuedSteerBatch(changed, command, true));
              assert.isFalse(
                queuedSteerBatchCandidates(changed, command.targetRunId, true)[index]!.eligible,
              );
            }
          }
          for (const index of [0, 1]) {
            const freshSession = {
              ...before,
              runs: before.runs.map((run) =>
                run.id === command.items[index]!.queuedRunId ? { ...run, freshContext: true } : run,
              ),
            };
            assert.isTrue("error" in validateQueuedSteerBatch(freshSession, command));
            const structured = {
              ...before,
              runs: before.runs.map((run) =>
                run.id === command.items[index]!.queuedRunId
                  ? { ...run, outputSchema: { type: "object" } }
                  : run,
              ),
            };
            assert.isTrue("error" in validateQueuedSteerBatch(structured, command));
            assert.isFalse(
              queuedSteerBatchCandidates(structured, command.targetRunId, true)[index]!.eligible,
            );
          }
          assert.isTrue("error" in validateQueuedSteerBatch(before, { ...command, items: [] }));
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(
                {
                  ...before,
                  providerSessions: before.providerSessions.map((session) => ({
                    ...session,
                    capabilities: {
                      ...session.capabilities,
                      turns: {
                        ...session.capabilities.turns,
                        activeSteeringAcceptsAttachments: false,
                      },
                    },
                  })),
                },
                command,
              ),
          );
          const firstMessage = before.messages.find(
            (message) => message.id === command.items[0]!.messageId,
          )!;
          for (const text of ["/compact", "/logout", "/goal continue", "x".repeat(120_000)]) {
            const invalid = {
              ...before,
              messages: before.messages.map((message) =>
                message.id === firstMessage.id ? { ...message, text } : message,
              ),
            };
            assert.isTrue("error" in validateQueuedSteerBatch(invalid, command));
          }
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(
                {
                  ...before,
                  runtimeRequests: [
                    {
                      id: RuntimeRequestId.make("pending"),
                      nodeId: before.runs[0]!.rootNodeId!,
                      providerTurnId: before.providerTurns[0]!.id,
                      nativeRequestRef: null,
                      kind: "user_input",
                      status: "pending",
                      responseCapability: { type: "message" },
                      createdAt: firstMessage.createdAt,
                      resolvedAt: null,
                    },
                  ],
                },
                command,
              ),
          );
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(
                {
                  ...before,
                  thread: {
                    ...before.thread,
                    modelSelection: {
                      ...modelSelection,
                      instanceId: ProviderInstanceId.make("changed-account"),
                    },
                  },
                },
                command,
              ),
          );
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(
                {
                  ...before,
                  providerSessions: before.providerSessions.map((session) => ({
                    ...session,
                    capabilities: {
                      ...session.capabilities,
                      turns: { ...session.capabilities.turns, supportsActiveSteering: false },
                    },
                  })),
                },
                command,
              ),
          );
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(before, { ...command, items: [...command.items].reverse() }),
          );
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(before, {
                ...command,
                items: [command.items[0]!, command.items[0]!],
              }),
          );
          assert.isTrue(
            "error" in
              validateQueuedSteerBatch(before, {
                ...command,
                items: [{ ...command.items[0]!, messageUpdatedAt: "edited" }],
              }),
          );
          const stale = yield* orchestrator
            .dispatch({
              ...command,
              commandId: CommandId.make("stale"),
              items: [{ ...command.items[0]!, messageUpdatedAt: "edited" }],
            })
            .pipe(Effect.result);
          assert.equal(stale._tag, "Failure");
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
              (run) => run.status === "queued",
            ).length,
            count,
          );
          const sink = yield* EventSink.EventSinkV2;
          if (automatic) {
            if (automaticGoal) {
              yield* threads.sendToThread({
                commandId: CommandId.make("explicit-pick"),
                projectId: ProjectId.make("project:batch"),
                threadId,
                messageId: MessageId.make("explicit-pick"),
                text: "Keep the explicit speed for a separate turn",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("peer"),
                modelSelection: savedSelection,
                mode: "queue",
              });
            }
            yield* threads.sendToThread({
              commandId: CommandId.make("separate"),
              projectId: ProjectId.make("project:batch"),
              threadId,
              messageId: MessageId.make("separate"),
              text: "Strictly separate",
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("peer"),
              mode: "separate_turn",
            });
            const promoted = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "message.updated" &&
                  event.payload.id === command.items.at(-1)!.messageId,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            const run = before.runs.find((row) => row.id === command.targetRunId)!;
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("boundary"),
                  type: "node.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: NodeId.make("tool:boundary"),
                    threadId,
                    runId: run.id,
                    parentNodeId: run.rootNodeId,
                    rootNodeId: run.rootNodeId!,
                    kind: "tool_call",
                    status: "completed",
                    countsForRun: false,
                    providerThreadId: run.providerThreadId,
                    providerTurnId: before.providerTurns[0]!.id,
                    nativeItemRef: { driver, nativeId: "tool:boundary", strength: "strong" },
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: now,
                    completedAt: now,
                  },
                },
              ],
            });
            yield* Fiber.join(promoted);
          } else {
            const input = {
              commandId: command.commandId,
              threadId,
              targetRunId: command.targetRunId,
              queuedRunIds: before.runs
                .filter((run) => run.status === "queued")
                .map((run) => run.id),
            };
            const refused = yield* threads.promoteQueuedBatch!({
              ...input,
              commandId: CommandId.make("batch:wrong-prefix"),
              queuedRunIds: [...input.queuedRunIds].reverse(),
            }).pipe(Effect.result);
            assert.equal(refused._tag, "Failure");
            const accepted = yield* threads.promoteQueuedBatch!(input);
            assert.equal(accepted.promotedCount, promotedCount);
            assert.equal(accepted.remainingCount, count - promotedCount);
            const replay = yield* orchestrator.dispatch(command);
            assert.equal(replay.sequence, accepted.sequence);
            assert.isTrue(replay.replayed);
          }
          const effects =
            yield* sql`SELECT effect_type FROM orchestration_v2_effect_outbox WHERE effect_type = 'provider-turn.steer-batch'`;
          assert.deepEqual(
            effects.map((effect) => effect.effect_type),
            ["provider-turn.steer-batch"],
          );
          if (
            mode === "completed" ||
            mode === "completed after Stop" ||
            fallbackFailure ||
            repromote ||
            stopAtCommit
          ) {
            const turn = before.providerTurns[0]!;
            const run = before.runs.find((row) => row.id === command.targetRunId)!;
            if (mode === "completed after Stop") {
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("stop-before-batch-fallback"),
                threadId,
                runId: run.id,
                holdQueue: true,
              });
            }
            const now = yield* DateTime.now;
            if (stopAtCommit) {
              const stop = yield* RuntimeStop.CurrentRuntimeStop;
              const sessions = yield* AuthSessions.AuthSessionRepository;
              const principal = {
                sessionId: AuthSessionId.make("batch-restore:actor"),
                subject: "Synthetic queue actor",
                method: "browser-session-cookie" as const,
                scopes: new Set(["orchestration:read", "orchestration:operate"] as const),
              };
              yield* sessions.create({
                ...principal,
                scopes: [...principal.scopes],
                client: {
                  label: null,
                  userAgent: null,
                  ipAddress: null,
                  deviceType: "bot",
                  browser: null,
                  os: null,
                },
                issuedAt: now,
                expiresAt: DateTime.add(now, { hours: 1 }),
              });
              const target = yield* stop
                .readTarget(threadId)
                .pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal));
              if (target.status !== "available") return yield* Effect.die("Missing Stop target");
              const stopCommandId = CommandId.make("batch-restore:stop");
              commitTimeStop = stop
                .stop({ commandId: stopCommandId, threadId, target: target.target })
                .pipe(
                  Effect.provideService(EnvironmentAuthenticatedPrincipal, principal),
                  Effect.asVoid,
                  Effect.orDie,
                );
              assert.isTrue(yield* worker.runOnce());
              assert.isUndefined(commitTimeStop);
              const intent = yield* sink.readRuntimeStop!(stopCommandId);
              assert.equal(intent?.identity.attributedRunId, run.id);
              assert.isEmpty(
                (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
                  (row) => row.status === "queued",
                ),
              );
              assert.equal(steered.length, 1);
              return;
            }
            if (!declineSteer)
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("turn:completed"),
                    type: "provider-turn.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...turn, status: "completed", completedAt: now },
                  },
                  {
                    id: EventId.make("run:completed"),
                    type: "run.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "completed", completedAt: now },
                  },
                ],
              });
            if (fallbackFailure) {
              const middle = command.items[1]!.messageId;
              yield* sql`CREATE TEMP TABLE batch_failure_message (id TEXT)`;
              yield* sql`INSERT INTO batch_failure_message (id) VALUES (${middle})`;
              yield* sql`CREATE TEMP TRIGGER refuse_middle_batch_message
                BEFORE INSERT ON orchestration_v2_projection_runs
                WHEN NEW.status = 'queued' AND json_extract(NEW.payload_json, '$.userMessageId')
                  IN (SELECT id FROM batch_failure_message)
                BEGIN SELECT RAISE(ABORT, 'could not restore the middle batch member'); END`;
              yield* worker.runOnce();
              if (declinedBeforeCompletion) {
                const later = MessageId.make("message:after-decline");
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make("batch:queue-after-decline"),
                  threadId,
                  messageId: later,
                  text: "Send after the batch",
                  attachments: [],
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "user",
                  creationSource: "web",
                });
                const projection = yield* orchestrator.getThreadProjection(threadId);
                const laterRun = projection.runs.find((row) => row.userMessageId === later)!;
                const checkpointEffectId = `effect:checkpoint.capture:${run.id}`;
                if (checkpointBlocksResume) {
                  const outbox = yield* EffectOutbox.EffectOutboxV2;
                  yield* outbox.enqueue([
                    {
                      id: checkpointEffectId,
                      commandId: CommandId.make("batch:checkpoint"),
                      threadId,
                      request: {
                        type: "checkpoint.capture",
                        runId: run.id,
                        scopeId: CheckpointScopeId.make("batch:scope"),
                      },
                    },
                  ]);
                  yield* sql`DROP TRIGGER refuse_middle_batch_message`;
                }
                if (lateRefusal !== undefined) {
                  const [refused] = yield* sql<{ effect_id: string; last_error: string }>`
                    SELECT effect_id, last_error FROM orchestration_v2_effect_outbox
                    WHERE effect_type = 'provider-turn.steer-batch'`;
                  assert.isTrue(refused!.last_error.startsWith(restoreSteerBatchRetry));
                  yield* sql`UPDATE orchestration_v2_effect_outbox SET last_error = NULL
                    WHERE effect_id = ${refused!.effect_id}`;
                  recordLateRefusal = sql`UPDATE orchestration_v2_effect_outbox
                    SET last_error = ${refused!.last_error} WHERE effect_id = ${refused!.effect_id}`.pipe(
                    Effect.asVoid,
                    Effect.orDie,
                  );
                }
                yield* sink.write({
                  events: [
                    {
                      id: EventId.make("later:held-before-resume"),
                      type: "run.updated",
                      threadId,
                      runId: laterRun.id,
                      occurredAt: now,
                      payload: { ...laterRun, queueHeld: true },
                    },
                    {
                      id: EventId.make("turn:completed-after-decline"),
                      type: "provider-turn.updated",
                      threadId,
                      runId: run.id,
                      occurredAt: now,
                      payload: { ...turn, status: "completed", completedAt: now },
                    },
                    {
                      id: EventId.make("run:completed-after-decline"),
                      type: "run.updated",
                      threadId,
                      runId: run.id,
                      occurredAt: now,
                      payload: {
                        ...run,
                        status: "completed",
                        completedAt: now,
                        checkpointId: null,
                      },
                    },
                  ],
                });
                const resumeCommandId = CommandId.make("batch:resume-after-decline");
                const resume = (commandId = resumeCommandId) =>
                  orchestrator.dispatch({
                    type: "queue.resume",
                    commandId,
                    threadId,
                  });
                assert.equal((yield* resume().pipe(Effect.exit))._tag, "Failure");
                assert.isUndefined(recordLateRefusal);
                const receipts = yield* sql`SELECT status FROM orchestration_command_receipts
                  WHERE command_id = ${resumeCommandId}`;
                assert.deepEqual(receipts, lateRefusal === "start" ? [{ status: "accepted" }] : []);
                const blocked = yield* orchestrator.getThreadProjection(threadId);
                assert.isFalse(blocked.runs.some((row) => row.status === "starting"));
                assert.deepEqual(
                  queuedRunsInDeliveryOrder(blocked).map((row) => [
                    row.userMessageId,
                    row.queueHeld,
                  ]),
                  [[later, lateRefusal !== "start"]],
                );
                if (checkpointBlocksResume) {
                  yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
                    WHERE effect_id = ${checkpointEffectId}`;
                } else {
                  yield* sql`DROP TRIGGER refuse_middle_batch_message`;
                }
                if (lateRefusal === "start") {
                  const recovery = yield* Recovery.make.pipe(
                    Effect.provide(layerIdAllocatorWithRandom),
                  );
                  yield* recovery.reconcile("startup");
                  yield* orchestrator.recoverDelegatedTasks;
                  const replay = yield* resume();
                  assert.isTrue(replay.replayed);
                  const restored = yield* orchestrator.getThreadProjection(threadId);
                  assert.isFalse(restored.runs.some((row) => row.status === "starting"));
                  assert.deepEqual(
                    queuedRunsInDeliveryOrder(restored).map((row) => [
                      row.userMessageId,
                      row.queueHeld,
                    ]),
                    [...command.items.map((item) => [item.messageId, true]), [later, true]],
                  );
                  yield* resume(CommandId.make("batch:resume-restored"));
                } else {
                  yield* resume();
                }
                const resumed = yield* orchestrator.getThreadProjection(threadId);
                assert.equal(
                  resumed.runs.find((row) => row.status === "starting")?.userMessageId,
                  command.items[0]!.messageId,
                );
                assert.deepEqual(
                  queuedRunsInDeliveryOrder(resumed).map((row) => row.userMessageId),
                  [...command.items.slice(1).map((item) => item.messageId), later],
                );
                assert.lengthOf(steered, 1);
                return;
              }
              yield* sql`DROP TRIGGER refuse_middle_batch_message`;
              const afterFailure = yield* orchestrator.getThreadProjection(threadId);
              assert.isEmpty(afterFailure.runs.filter((row) => row.status === "queued"));
              assert.equal(started.length, 1);
              if (restartAfterDecline) {
                const recovery = yield* Recovery.make.pipe(
                  Effect.provide(layerIdAllocatorWithRandom),
                );
                const readRestore = sql<{
                  status: string;
                  attempt_count: number;
                  last_error: string;
                }>`
                  SELECT status, attempt_count, last_error FROM orchestration_v2_effect_outbox
                  WHERE effect_type = 'provider-turn.steer-batch'`;
                const [beforeLoss] = yield* readRestore;
                assert.include(beforeLoss, { status: "pending", attempt_count: 1 });
                assert.isTrue(beforeLoss!.last_error.startsWith(restoreSteerBatchRetry));
                yield* recovery.reconcile("startup");
                const [afterLoss] = yield* readRestore;
                assert.include(afterLoss, { status: "pending", attempt_count: 1 });
                assert.isTrue(afterLoss!.last_error.startsWith(restoreSteerBatchRetry));
              }
              yield* TestClock.adjust("1 second");
            }
            yield* worker.drain();
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            if (mode === "completed after Stop") {
              assert.equal(started.length, 1);
              assert.equal(steered.length, 0);
              assert.isEmpty(recovered.runs.filter((row) => row.status === "queued"));
              const members = recovered.messages.filter((message) =>
                command.items.some((item) => item.messageId === message.id),
              );
              assert.lengthOf(members, command.items.length);
              assert.isTrue(members.every((message) => message.runId === run.id));
              return;
            }
            assert.equal(started.length, declineSteer ? 1 : 2);
            assert.equal(steered.length, declineSteer ? 1 : 0);
            if (restartAfterDecline)
              assert.isTrue(
                recovered.runs
                  .filter((row) => row.status === "queued")
                  .every((row) => row.queueHeld === true),
              );
            if (!declineSteer)
              assert.equal(started[1]!.message.messageId, command.items[0]!.messageId);
            assert.deepEqual(
              recovered.runs
                .filter((row) => row.status === "queued")
                .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
                .map((row) => row.userMessageId),
              command.items.slice(declineSteer ? 0 : 1).map((item) => item.messageId),
            );
            if (repromote) {
              const members = queuedSteerBatchCandidates(recovered, run.id);
              yield* threads.promoteQueuedBatch!({
                commandId: CommandId.make("batch:promote-again"),
                threadId,
                targetRunId: run.id,
                queuedRunIds: members.map(({ run }) => run.id),
              });
              const outbox = yield* EffectOutbox.EffectOutboxV2;
              const rows = yield* outbox.listByThreadId(threadId);
              const prior = rows.find((effect) => effect.commandId === command.commandId)!;
              const next = rows.find((effect) => effect.commandId === "batch:promote-again")!;
              assert.include(prior, { status: "succeeded", attemptCount: 1 });
              assert.include(next, { status: "pending", attemptCount: 0 });
              if (unsettledRestore) {
                yield* sql`UPDATE orchestration_v2_effect_outbox
                  SET status = 'pending', completed_at = NULL,
                      last_error = ${restoreSteerBatchRetry + "interrupted before worker settlement"}
                  WHERE effect_id = ${prior.id}`;
              }
              if (exhaustedRestore) {
                yield* sql`UPDATE orchestration_v2_effect_outbox
                  SET status = 'failed', attempt_count = 5,
                      last_error = ${restoreSteerBatchRetry + "exhausted local retries"}
                  WHERE effect_id = ${prior.id}`;
              }
              if (missingRestoration)
                yield* sql`DELETE FROM orchestration_events WHERE command_id = ${steerBatchRestoreReceiptId(prior)}`;
              const recovery = yield* Recovery.make.pipe(
                Effect.provide(layerIdAllocatorWithRandom),
              );
              yield* recovery.reconcile("startup");
              yield* orchestrator.recoverDelegatedTasks;
              const again = yield* orchestrator.getThreadProjection(threadId);
              assert.deepEqual(
                queuedRunsInDeliveryOrder(again).map((row) => [row.userMessageId, row.queueHeld]),
                missingRestoration ? [] : command.items.map((item) => [item.messageId, true]),
              );
              if (unsettledRestore) {
                yield* TestClock.adjust("1 second");
                yield* worker.drain();
                const afterReplay = yield* orchestrator.getThreadProjection(threadId);
                assert.deepEqual(
                  queuedRunsInDeliveryOrder(afterReplay).map((row) => [
                    row.userMessageId,
                    row.queueHeld,
                  ]),
                  command.items.map((item) => [item.messageId, true]),
                );
              }
              assert.lengthOf(started, 1);
              assert.lengthOf(steered, 1);
            }
            return;
          }
          yield* worker.drain();
          assert.equal(steered.length, 1);
          assert.equal(started.length, 1);
          assert.deepEqual(steered[0]!.attachments, firstMessage.attachments);
          for (let i = 0; i < promotedCount; i++)
            assert.include(
              steered[0]!.text,
              fromLinkedComputer(i) ? "sender: agent" : `sender: thread sender:${i}`,
            );
          const after = yield* orchestrator.getThreadProjection(threadId);
          if (mode === "saved-speed" || automaticGoal)
            assert.deepEqual(after.thread.modelSelection, savedSelection);
          assert.equal(
            after.runs.filter((run) => run.status === "queued").length,
            count - promotedCount + (automatic ? 1 : 0) + (automaticGoal ? 1 : 0),
          );
          if (automatic)
            assert.isUndefined(
              after.runs.find((run) => run.userMessageId === "separate")
                ?.queuedToolBoundaryEligible,
            );
          if (automaticGoal) {
            const explicit = after.runs.find((run) => run.userMessageId === "explicit-pick");
            assert.equal(explicit?.status, "queued");
            assert.deepEqual(explicit?.modelSelection, savedSelection);
            assert.isUndefined(explicit?.queuedToolBoundaryFollowUpOfRunId);
          }
          const promoted = after.turnItems.filter(
            (item) =>
              item.type === "user_message" && item.inputIntent === "promoted_queued_to_steer",
          );
          assert.equal(promoted.length, promotedCount);
          assert.equal(new Set(promoted.map((item) => item.ordinal)).size, promotedCount);
          for (const item of promoted) {
            assert.equal(item.type, "user_message");
            if (item.type !== "user_message") continue;
            const original = before.messages.find((message) => message.id === item.messageId)!;
            assert.equal(item.createdBy, original.createdBy);
            assert.equal(item.creationSource, original.creationSource);
            assert.equal(item.senderThreadId, original.senderThreadId);
            assert.deepEqual(item.linkedSender, original.linkedSender);
            assert.deepEqual(item.attachments, original.attachments);
          }
          for (const item of command.items)
            assert.equal(
              after.messages.find((message) => message.id === item.messageId)?.runId,
              command.targetRunId,
            );
        }).pipe(
          Effect.provide(
            Layer.merge(
              database,
              ProviderReplayHarness.layerWithRegistryAndServices(
                { name: "queued-steer-batch" },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
                {
                  databaseLayer: database,
                  runEffectWorker: false,
                  ...(restartAfterDecline ||
                  lateRefusal === "start" ||
                  recoverSkippedNotices ||
                  sameTimeCompletion ||
                  repromote
                    ? { continueThreadsAfterServerUpdate: false }
                    : {}),
                  wrapEventSink: (sink) => ({
                    ...sink,
                    writeWithEffects: (input) =>
                      Effect.suspend(() => {
                        if (lateRefusal !== "start" || input.queuePromotion === undefined)
                          return sink.writeWithEffects(input);
                        const record = recordLateRefusal;
                        recordLateRefusal = undefined;
                        return record === undefined
                          ? sink.writeWithEffects(input)
                          : record.pipe(Effect.andThen(sink.writeWithEffects(input)));
                      }),
                    commitCommand: (input) =>
                      Effect.suspend(() => {
                        if (
                          lateRefusal === "resume" &&
                          recordLateRefusal !== undefined &&
                          input.commandType === "queue.resume"
                        ) {
                          const record = recordLateRefusal;
                          recordLateRefusal = undefined;
                          return record.pipe(Effect.andThen(sink.commitCommand(input)));
                        }
                        const stop = commitTimeStop;
                        if (
                          stop === undefined ||
                          input.commandType !== "message.dispatch" ||
                          !input.events.some(
                            (event) =>
                              event.type === "run.created" && event.payload.status === "queued",
                          )
                        )
                          return sink.commitCommand(input);
                        commitTimeStop = undefined;
                        return stop.pipe(Effect.andThen(sink.commitCommand(input)));
                      }),
                  }),
                },
              ),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "tells the sender when a provider failure leaves a steer unconfirmed without Stop",
  () => {
    const target = Thread.ref("failed-target");
    const sender = Thread.ref("failed-sender");
    const story = Story.make({
      name: "failed-steer-sender",
      providers: { codex: { reportsSteerAcceptance: true } },
    });
    return story(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "first"),
      Story.when(
        Thread.steer(target, "read this", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnFailed(target, { message: "provider disconnected" })),
      Story.turnStarts(sender, /the turn ended before the agent confirmed reading it.*read this/),
    );
  },
);

it.effect("warns the user when Pi clears a queued steer at Stop", () => {
  const thread = Thread.ref("pi-dropped-steer");
  const pi = Story.make({ name: "pi-dropped-steer", providers: { pi: {} } });
  return pi(
    Story.runningTurn(thread, "first"),
    Story.when(Thread.steer(thread, "review the receipt")),
    Story.call(Provider.steerTurn, { threadId: thread }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
    Story.when(Thread.stop(thread)),
    Story.call(Provider.interruptTurn, { threadId: thread }),
    Story.succeed(Provider.interruptTurn),
    Story.emit(Provider.steerUpdated(thread, { status: "cancelled" })),
    Story.emit(Provider.turnCompleted(thread)),
    Story.projection(thread, (projection) => {
      const notices = projection.turnItems.flatMap((item) =>
        item.type === "system_notice" && item.title === "Steer delivery not confirmed"
          ? [item.message]
          : [],
      );
      assert.lengthOf(notices, 1);
      assert.include(notices[0]!, "review the receipt");
      assert.isEmpty(queuedRunsInDeliveryOrder(projection));
    }),
  );
});

/** Pi takes the steer, and its turn can still end before the agent reads it. */
const piKeepsSteer = (thread: ReturnType<typeof Thread.ref>, text: string) => [
  Story.when(Thread.steer(thread, text)),
  Story.call(Provider.steerTurn, { threadId: thread, text }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
];

it.effect.each([
  { case: "one failed read", failures: 1 },
  { case: "a run ending that has to be repeated", failures: 3 },
])("requeues every steer Pi left unread once, in order, despite $case", ({ failures }) =>
  Effect.gen(function* () {
    // Only the second steer's requeue fails, so the first is settled when the ending repeats.
    let first: string | undefined;
    const fault = yield* makeSqlFault((_query, parameters) => {
      const requeue = parameters.find(
        (value) => typeof value === "string" && value.startsWith("command:unread-steer:"),
      );
      if (typeof requeue !== "string") return false;
      first ??= requeue;
      return requeue !== first;
    });
    fault.state.remaining = failures;
    const thread = Thread.ref("pi-requeue-read");
    const pi = Story.make({ name: `pi-requeue-read-${failures}`, providers: { pi: {} } });
    yield* pi(
      Story.runningTurn(thread, "first"),
      piKeepsSteer(thread, "check the invoice"),
      piKeepsSteer(thread, "then the receipt"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.advance("1 second"),
      Story.turnStarts(thread, "check the invoice"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "then the receipt"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.projection(thread, (projection) => {
        assert.equal(fault.state.remaining, 0);
        assert.deepEqual(
          projection.runs.map((run) => run.status),
          ["completed", "completed", "completed"],
        );
        assert.isFalse(projection.turnItems.some((item) => item.type === "system_notice"));
      }),
    ).pipe(Effect.provide(fault.layer));
  }),
);

it.effect("starts an unread steer before a later message when an older run's retry is first", () =>
  Effect.gen(function* () {
    const fault = yield* makeSqlFault(
      (_query, parameters) =>
        parameters.includes('["user_message","notification"]') &&
        parameters.includes('["pending","completed","cancelled"]'),
    );
    const thread = Thread.ref("pi-retry-order");
    // A run ending reads its steers three times before it leaves the rest to its retry.
    const failNextEnding = Story.projection(thread, () => {
      assert.equal(fault.state.remaining, 0);
      fault.state.remaining = 3;
    });
    const pi = Story.make({ name: "pi-retry-order", providers: { pi: {} } });
    yield* pi(
      Story.runningTurn(thread, "older"),
      failNextEnding,
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "newer")),
      Story.turnStarts(thread, "newer"),
      piKeepsSteer(thread, "check the invoice"),
      Story.when(Thread.queue(thread, "later")),
      // Each retry waits up to a second, so the older run's comes first.
      Story.advance("500 millis"),
      failNextEnding,
      Story.emit(Provider.turnCompleted(thread)),
      Story.advance("600 millis"),
      Story.turnStarts(thread, "check the invoice"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "later"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.advance("2 seconds"),
      Story.runs(thread, ["completed", "completed", "completed", "completed"]),
    ).pipe(Effect.provide(fault.layer));
  }),
);

it.effect(
  "holds the queue but never replays an accepted steer when the Codex stream ends without a terminal",
  () => {
    const thread = Thread.ref("codex-steer-stream-exit");
    const story = Story.make({
      name: "codex-steer-stream-exit",
      providers: { codex: { reportsSteerAcceptance: true } },
    });
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(Thread.queue(thread, "before")),
      Story.when(Thread.steer(thread, "check the invoice")),
      Story.call(Provider.steerTurn, { threadId: thread, text: "check the invoice" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
      Story.when(Thread.queue(thread, "after")),
      Story.emit(Provider.streamEnded(thread)),
      Story.projection(thread, (projection) => {
        const steer = projection.messages.find((message) => message.text === "check the invoice");
        assert.isDefined(steer);
        assert.deepEqual(
          queuedRunsInDeliveryOrder(projection).map((run) => [
            projection.messages.find((message) => message.id === run.userMessageId)?.text,
            run.queueHeld,
          ]),
          [
            ["before", true],
            ["after", true],
          ],
        );
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "user_message" && item.messageId === steer.id ? [item.status] : [],
          ),
          ["cancelled"],
        );
        const notices = projection.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.title === "Steer delivery not confirmed"
            ? [item.message]
            : [],
        );
        assert.lengthOf(notices, 1);
        assert.include(notices[0]!, steer.text);
      }),
    );
  },
);

it.effect.each([
  ["codex", "failed"],
  ["codex", "watch sync"],
  ["pi", "completed"],
  ["pi", "restart during recovery"],
  ["pi", "failed"],
  ["pi", "Stop"],
] as const)("settles two automatic steers after the first fails (%s, %s)", ([driverName, end]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make(driverName);
      const modelSelection = {
        instanceId: ProviderInstanceId.make(driverName),
        model: "test-model",
      };
      const { adapter, emitForThread, started, steered } = yield* makeQueuedProviderFixture({
        driver,
        modelSelection,
        failSteer: driverName === "pi" ? "single" : "unconfirmed",
      });
      const sync = end === "watch sync";
      const release = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("two-boundaries");
        const until = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(matches),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:two-boundaries"),
          title: "Boundary steering",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const key = { host: "github.com", repository: "synthetic/repo", number: 7 };
        if (sync)
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("watch"),
            threadId,
            ...key,
            watching: true,
            link: { url: "https://github.com/synthetic/repo/pull/7", source: "agent" },
          });
        const send = (text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:" + text),
            threadId,
            messageId: MessageId.make(text),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            ...(text === "host"
              ? { dispatchMode: { type: "start_immediately" as const } }
              : {
                  dispatchMode: { type: "queue_after_active" as const },
                  queuedToolBoundaryEligible: true,
                }),
          });
        const running = yield* until(
          (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
        );
        yield* send("host");
        yield* worker.drain();
        yield* Fiber.join(running);
        const initial = yield* orchestrator.getThreadProjection(threadId);
        const run = initial.runs[0]!;
        const turn = initial.providerTurns[0]!;
        const effects = outbox.listByThreadId(threadId).pipe(
          Effect.map((rows) =>
            rows
              .filter((row) => row.commandId.startsWith("command:queue-tool-boundary:"))
              .map((row) => [row.status, row.attemptCount])
              .sort(),
          ),
        );
        const first = driverName === "pi" ? ["first"] : ["first", "first tail"];
        const second = driverName === "pi" ? ["second"] : ["second", "second tail"];
        for (const group of [first, second]) {
          for (const text of group) yield* send(text);
          const promoted = yield* until(
            (e) => e.type === "message.updated" && e.payload.id === group.at(-1),
          );
          const now = yield* DateTime.now;
          const id = "tool:" + group[0];
          yield* sink.write({
            events: [
              {
                id: EventId.make(id),
                type: "node.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: NodeId.make(id),
                  threadId,
                  runId: run.id,
                  parentNodeId: run.rootNodeId,
                  rootNodeId: run.rootNodeId!,
                  kind: "tool_call",
                  status: "completed",
                  countsForRun: false,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: turn.id,
                  nativeItemRef: { driver, nativeId: id, strength: "strong" },
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          yield* Fiber.join(promoted);
          yield* worker.drain();
          assert.deepEqual(
            yield* effects,
            group === first
              ? [["failed", 1]]
              : [
                  ["failed", 1],
                  ["pending", 0],
                ],
          );
        }
        const failed = end === "failed";
        const stopped = end === "Stop";
        const status = failed ? "failed" : stopped ? "interrupted" : "completed";
        const decision = yield* until((e) =>
          stopped
            ? e.type === "turn-item.updated" && e.payload.type === "system_notice"
            : (e.type === "run.updated" || e.type === "run.created") &&
              e.payload.userMessageId === second[0] &&
              (e.payload.status === "starting" || e.payload.queueHeld === true),
        );
        const ended = yield* until((e) => e.type === "run.updated" && e.payload.status === status);
        if (stopped) {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: run.id,
            holdQueue: true,
          });
        }
        yield* emitForThread(threadId, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
          runOrdinal: run.ordinal,
          threadDisposition: "reusable",
          ...(failed
            ? {
                status: "failed" as const,
                failure: {
                  class: "provider_error" as const,
                  message: "synthetic failure",
                  code: null,
                  retryable: false,
                },
                evidenceKind: "provider_result" as const,
                failureItemOrdinal: 99,
              }
            : stopped
              ? {
                  status: "interrupted" as const,
                  failure: null,
                  evidenceKind: "attributed_abort" as const,
                }
              : { status: "completed" as const, failure: null }),
        });
        if (stopped) yield* worker.drain();
        yield* Fiber.join(ended);
        // Finish the checkpoint while the live watch still precedes the run-end reaction.
        yield* worker.drain();
        if (sync) {
          const watch = (yield* orchestrator.getThreadShell(threadId))!.pullRequests![0]!.watch!;
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("sync"),
            threadId,
            ...key,
            startedAt: watch.startedAt,
            watch: { ...watch, headSha: "abc123" },
          });
          yield* Deferred.succeed(release, undefined);
        }
        yield* Fiber.join(decision);
        // The recovered message owns the next run before its provider starts.
        // A composer send in this window must also survive and keep its place.
        const restart = end === "restart during recovery";
        if (restart) {
          const recovering = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            recovering.runs.find((r) => r.status === "starting")?.userMessageId,
            "second",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:restart"),
            threadId,
            messageId: MessageId.make("restart"),
            text: "restart",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "restart",
          });
        }
        const recoveredRunning = restart
          ? yield* until(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            )
          : undefined;
        yield* worker.drain();
        if (recoveredRunning) yield* Fiber.join(recoveredRunning);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const queued = queuedRunsInDeliveryOrder(after);
        assert.deepEqual(yield* effects, [
          ["cancelled", 0],
          ["failed", 1],
        ]);
        assert.lengthOf(steered, 1);
        assert.deepEqual(
          started.map((row) => row.message.text),
          failed || stopped ? ["host"] : ["host", "second"],
          JSON.stringify(after.runs),
        );
        assert.deepEqual(
          queued.map((row) => [row.userMessageId, row.queueHeld === true]),
          (failed ? second : restart ? ["restart"] : second.slice(1)).map((id) => [id, failed]),
          JSON.stringify(after.runs),
        );
        const notices = after.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.title === "Steer delivery not confirmed"
            ? [item.message]
            : [],
        );
        const uncertain = stopped ? [...first, ...second] : first;
        assert.lengthOf(notices, uncertain.length);
        for (const id of uncertain)
          assert.isTrue(notices.some((message) => message.includes('"' + id + '"')));
        if (restart) {
          const recovered = after.runs.find(
            (r) => r.userMessageId === "second" && r.status === "running",
          )!;
          const active = after.providerTurns.find(
            (t) => t.runAttemptId === recovered.activeAttemptId,
          )!;
          const finished = yield* until(
            (e) =>
              e.type === "run.updated" &&
              e.payload.id === recovered.id &&
              e.payload.status === "completed",
          );
          const next = yield* until(
            (e) =>
              e.type === "run.updated" &&
              e.payload.userMessageId === "restart" &&
              e.payload.status === "starting",
          );
          yield* emitForThread(threadId, {
            type: "turn.terminal",
            driver,
            providerThreadId: active.providerThreadId,
            providerTurnId: active.id,
            providerTurn: { ...active, status: "completed", completedAt: yield* DateTime.now },
            runOrdinal: recovered.ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(finished);
          yield* worker.drain();
          yield* Fiber.join(next);
          yield* worker.drain();
          assert.deepEqual(
            started.map((row) => row.message.text),
            ["host", "second", "restart"],
          );
          assert.lengthOf(steered, 1);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistryAndServices(
            { name: "two-boundaries" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              runEffectWorker: false,
              wrapEventSink: (sink) => ({
                ...sink,
                stream: (input) =>
                  sync && input?.eventType === "run.updated"
                    ? sink
                        .stream(input)
                        .pipe(
                          Stream.tap(({ event }) =>
                            event.type === "run.updated" && event.payload.status === "cancelled"
                              ? Deferred.await(release)
                              : Effect.void,
                          ),
                        )
                    : sink.stream(input),
              }),
            },
          ),
        ),
      );
    }),
  ),
);

it.effect.each(failedOffers)(
  "accounts for a failed steer without repeating the offer (%s)",
  (failSteer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const restartSingle = failSteer === "restart after failure cancels a Pi steer";
        const lateRead = failSteer.startsWith(explicitRead);
        const driverName = lateRead
          ? "opencode"
          : restartSingle
            ? "pi"
            : failSteer === "single lost response without offer callback"
              ? "copilot"
              : "codex";
        const driver = ProviderDriverKind.make(driverName);
        const modelSelection = {
          instanceId: ProviderInstanceId.make(driverName),
          model: "test-model",
        };
        const recoveryFirst = failSteer === "turn ends before claim, recovery first";
        const unclaimed = restartSingle || recoveryFirst || failSteer === "turn ends before claim";
        const releaseCancellations = yield* Deferred.make<void>();
        const { adapter, emitForThread, started, steered, interrupted, preparing, prepared } =
          yield* makeQueuedProviderFixture({
            driver,
            modelSelection,
            failSteer,
          });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:failed-batch");
          const until = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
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
            projectId: ProjectId.make("project:failed-batch"),
            title: "Failed batch",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* until(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          const lost = failSteer.startsWith("process loss");
          const stopping = failSteer === "ordinary Stop" || failSteer === "scoped Stop";
          const restart =
            failSteer.startsWith("restart after refusal") ||
            failSteer.startsWith("restart after a queue report");
          const single =
            lateRead ||
            restartSingle ||
            failSteer === "single" ||
            failSteer === "single not offered" ||
            failSteer === "single lost response without offer callback" ||
            failSteer === "process loss during single write";
          const members = (single ? ["one"] : ["one", "two"]).map((id) => MessageId.make(id));
          for (const messageId of [MessageId.make("first"), ...members]) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${messageId}`),
              threadId,
              messageId,
              text: `Do ${messageId}`,
              attachments:
                restart && members.includes(messageId)
                  ? [
                      {
                        id: ChatAttachmentId.make(`file-${messageId}`),
                        type: "file",
                        name: `${messageId}.txt`,
                        mimeType: "text/plain",
                        sizeBytes: 1,
                      },
                    ]
                  : [],
              dispatchMode: {
                type: started.length === 0 ? "start_immediately" : "queue_after_active",
              },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
          }
          yield* Fiber.join(running);
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sql = yield* SqlClient.SqlClient;
          if (failSteer === "write fails" || stopping || lost)
            yield* sql`CREATE TEMP TRIGGER block_uncertainty BEFORE INSERT ON jones_discarded_steer_batches
              BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
          yield* orchestrator.dispatch(
            single
              ? {
                  type: "queued-message.promote-to-steer",
                  commandId: CommandId.make("single"),
                  threadId,
                  targetRunId: started[0]!.runId,
                  queuedRunId: before.runs.find((run) => run.userMessageId === members[0])!.id,
                }
              : {
                  type: "queued-message.promote-batch-to-steer",
                  commandId: CommandId.make("batch"),
                  threadId,
                  targetRunId: started[0]!.runId,
                  items: members.map((messageId) => ({
                    queuedRunId: before.runs.find((run) => run.userMessageId === messageId)!.id,
                    messageId,
                    messageUpdatedAt: DateTime.formatIso(
                      before.messages.find((message) => message.id === messageId)!.updatedAt,
                    ),
                  })),
                },
          );
          if (failSteer === "validation before offer") {
            const promoted = yield* orchestrator.getThreadProjection(threadId);
            assert.isTrue(
              promoted.turnItems.some(
                (item) =>
                  item.type === "user_message" &&
                  item.messageId === members[0] &&
                  item.status === "pending",
              ),
            );
          }
          if (restart) {
            yield* worker.drain();
            assert.lengthOf(steered, 1);
            const missingReceipt = failSteer.endsWith("missing receipt");
            if (missingReceipt)
              yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = 'batch'`;
            yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("restart"),
                threadId,
                messageId: MessageId.make("replacement"),
                text: "Restart now",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(withOwnerSelectionIngress);
            yield* worker.drain();
            assert.lengthOf(started, 2);
            const replacement = started[1]!.message;
            if (missingReceipt || failSteer === "restart after refusal") {
              assert.isUndefined(replacement.carriedSteerMessageIds);
              assert.equal(replacement.text, "Restart now");
              assert.isEmpty(replacement.attachments);
              assert.lengthOf(steered, 1);
              return;
            }
            assert.deepEqual(replacement.carriedSteerMessageIds, members);
            assert.include(replacement.text, "Do one\n\nDo two\n\nRestart now");
            assert.deepEqual(
              replacement.attachments.map((file) => file.id),
              ["file-one", "file-two"],
            );
            assert.lengthOf(steered, 1);
            return;
          }
          if (failSteer === "write fails" || stopping || lost) {
            const draining = yield* worker.drain().pipe(Effect.forkScoped);
            yield* TestClock.adjust("2 seconds");
            assert.lengthOf(steered, 1);
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const [claim] = yield* outbox.listByCommandId(
              CommandId.make(single ? "single" : "batch"),
            );
            assert.equal(claim?.status, "running");
            assert.equal(claim?.attemptCount, 1);
            assert.isEmpty(yield* sql`SELECT 1 FROM jones_discarded_steer_batches`);
            if (lost) {
              yield* Fiber.interrupt(draining);
              const recovery = yield* Recovery.make.pipe(
                Effect.provide(layerIdAllocatorWithRandom),
              );
              yield* recovery.reconcile("startup");
              yield* orchestrator.recoverDelegatedTasks;
              yield* worker.drain();
              yield* orchestrator.recoverDelegatedTasks;
              const after = yield* orchestrator.getThreadProjection(threadId);
              const notices = after.turnItems.flatMap((item) =>
                item.type === "system_notice" && item.title === "Steer delivery not confirmed"
                  ? [item.message]
                  : [],
              );
              assert.lengthOf(notices, members.length);
              for (const id of members)
                assert.isTrue(notices.some((message) => message.includes(`Do ${id}`)));
              assert.isEmpty(queuedRunsInDeliveryOrder(after));
              assert.lengthOf(steered, 1);
              return;
            }
            if (stopping) {
              const commandId = CommandId.make("stop");
              const runId = started[0]!.runId;
              const scoped = failSteer === "scoped Stop";
              if (scoped) {
                yield* orchestrator.dispatch({ type: "thread.stop", threadId, commandId }).pipe(
                  Effect.provideService(ScopedTaskStop, {
                    kind: "linked",
                    originalRunId: runId,
                    verify: () => Effect.succeed(true),
                  }),
                );
              } else {
                yield* orchestrator.dispatch({
                  type: "run.interrupt",
                  threadId,
                  commandId,
                  runId,
                  holdQueue: true,
                });
              }
              assert.isTrue(yield* worker.runUrgentOnce());
              assert.lengthOf(interrupted, 1);
              const control = (yield* outbox.listByCommandId(commandId)).find(
                (effect) =>
                  effect.request.type ===
                  (scoped ? "provider-turn.interrupt-owned" : "provider-turn.interrupt"),
              );
              assert.equal(control?.status, "succeeded");
              assert.isEmpty(yield* sql`SELECT 1 FROM jones_discarded_steer_batches`);
              assert.lengthOf(steered, 1);
              return;
            }
            yield* sql`DROP TRIGGER block_uncertainty`;
            yield* TestClock.adjust("2 seconds");
            yield* Fiber.join(draining);
            assert.lengthOf(
              yield* sql`SELECT 1 FROM jones_discarded_steer_batches WHERE native_offer_id = 'unconfirmed'`,
              1,
            );
          }
          const settleSteers = Effect.gen(function* () {
            for (let attempt = 0; attempt < 5; attempt++) {
              yield* worker.drain();
              yield* TestClock.adjust("30 seconds");
            }
          });
          const inPreparation =
            failSteer === "turn ends before offer" || failSteer === "accepted after the turn ended";
          const endsFirst = unclaimed || inPreparation;
          const offering = inPreparation
            ? yield* worker.drain().pipe(Effect.forkScoped)
            : undefined;
          if (inPreparation) yield* Deferred.await(preparing);
          if (!endsFirst) yield* settleSteers;
          if (lateRead) {
            assert.lengthOf(
              yield* sql`SELECT 1 FROM jones_discarded_steer_batches WHERE native_offer_id = 'unreported'`,
              1,
            );
            const confirmation = yield* until(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "user_message" &&
                event.payload.messageId === members[0] &&
                event.payload.status === "completed",
            );
            yield* emitForThread(threadId, {
              type: "steer.updated",
              driver,
              threadId,
              runId: started[0]!.runId,
              messageId: members[0]!,
              status: "completed",
            });
            yield* Fiber.join(confirmation);
          }
          if (failSteer.endsWith("event pruned")) {
            // The provider acknowledges the entire batch through its head. The tail starts completed.
            const [pending] = yield* sql<{ sequence: number }>`
              SELECT sequence FROM orchestration_events
              WHERE stream_id = ${threadId} AND event_type = 'turn-item.updated'
                AND json_extract(payload_json, '$.messageId') = ${members[0]!}
                AND json_extract(payload_json, '$.status') = 'pending'
              ORDER BY sequence LIMIT 1`;
            assert.include(yield* pruneEventLogLikeUpstream(pending!.sequence), pending!.sequence);
            assert.isNotEmpty(
              yield* sql`SELECT 1 FROM orchestration_events
                WHERE stream_id = ${threadId} AND event_type = 'turn-item.updated'
                  AND json_extract(payload_json, '$.messageId') = ${members.at(-1)!}
                  AND json_extract(payload_json, '$.status') = 'completed'`,
            );
            assert.lengthOf(
              yield* sql`SELECT 1 FROM orchestration_command_receipts
                WHERE command_id = ${single ? "single" : "batch"}`,
              1,
            );
          }
          if (failSteer !== "not offered") assert.lengthOf(steered, unclaimed ? 0 : 1);
          if (
            failSteer === "refused" ||
            failSteer === "unconfirmed" ||
            failSteer === "never reports"
          ) {
            // A worker that lost its claim after saving the answer leaves the effect to another one.
            yield* sql`UPDATE orchestration_v2_effect_outbox
              SET status = 'pending', completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL
              WHERE effect_type = 'provider-turn.steer-batch'`;
            yield* worker.drain();
            assert.lengthOf(steered, 1, "an answered offer must not be repeated");
          }
          // Hide the marker from live reconciliation to reproduce a restart immediately
          // after terminal persistence, with a completed single item and only its marker.
          if (failSteer === "single")
            yield* sql`UPDATE jones_discarded_steer_batches SET claim_attempt = claim_attempt + 1`;
          const turn = before.providerTurns[0]!;
          const failed = yield* until(
            (event) => event.type === "run.updated" && event.payload.status === "failed",
          );
          const failure = {
            class: "provider_error" as const,
            message: "synthetic failure",
            code: failSteer === "oom" ? "oom_kill" : null,
            retryable: false,
          };
          yield* emitForThread(threadId, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
            runOrdinal: 1,
            status: "failed",
            failure,
            evidenceKind: failSteer === "oom" ? "local_failure" : "provider_result",
            failureItemOrdinal: 99,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(failed);
          const isNotice = (item: { readonly type: string }) => item.type === "system_notice";
          if (restartSingle) {
            // The host failure is durable, but no subscriber has reconciled the cancelled offer.
            yield* orchestrator.recoverDelegatedTasks;
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              queuedRunsInDeliveryOrder(recovered).map((run) => [run.userMessageId, run.queueHeld]),
              [[members[0], true]],
              JSON.stringify(recovered.runs),
            );
            yield* Deferred.succeed(releaseCancellations, undefined);
          } else if (endsFirst) {
            // The run-end reaction, while the worker can still deliver or restore the batch.
            yield* orchestrator.reconcileUnconfirmedSteer(threadId, members[0]!);
            const ended = yield* orchestrator.getThreadProjection(threadId);
            assert.isEmpty(ended.turnItems.filter(isNotice));
            // An unclaimed batch must not depend on the worker: a failed steer can block it for good.
            assert.deepEqual(
              queuedRunsInDeliveryOrder(ended).map((run) => run.userMessageId),
              unclaimed ? members : [],
              JSON.stringify(ended.runs, null, 2),
            );
          }
          if (unclaimed && !restartSingle) {
            const [batch] = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
              CommandId.make("batch"),
            );
            assert.include(batch, { status: "cancelled", attemptCount: 0 });
            const decision = yield* until(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === members[0] &&
                (event.payload.status === "starting" || event.payload.queueHeld === true),
            );
            if (recoveryFirst) yield* orchestrator.resumeQueuedRuns;
            yield* Deferred.succeed(releaseCancellations, undefined);
            yield* Fiber.join(decision);
            const settled = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              queuedRunsInDeliveryOrder(settled).map((run) => [run.userMessageId, run.queueHeld]),
              members.map((id) => [id, true]),
              JSON.stringify(settled.runs, null, 2),
            );
          }
          const noticed = yield* until(
            (event) => event.type === "turn-item.updated" && isNotice(event.payload),
          );
          yield* Deferred.succeed(prepared, undefined);
          if (offering !== undefined) yield* Fiber.join(offering);
          yield* unclaimed ? settleSteers : worker.drain();
          if (endsFirst) assert.lengthOf(steered, unclaimed ? 0 : 1);
          if (failSteer === "accepted after the turn ended") yield* Fiber.join(noticed);
          if (failSteer === "single") {
            const persisted = yield* orchestrator.getThreadProjection(threadId);
            assert.isTrue(
              persisted.turnItems.some(
                (item) =>
                  item.type === "user_message" &&
                  item.messageId === members[0] &&
                  item.status === "completed",
              ),
            );
            yield* sql`UPDATE jones_discarded_steer_batches SET claim_attempt = claim_attempt - 1`;
            yield* orchestrator.recoverDelegatedTasks;
          }
          yield* orchestrator.resumeQueuedRuns;
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            {
              queued: queuedRunsInDeliveryOrder(after).map((run) => run.userMessageId),
              warned: members.filter((messageId) =>
                after.turnItems.some(
                  (item) =>
                    item.type === "system_notice" &&
                    item.title === "Steer delivery not confirmed" &&
                    item.message.includes(`Do ${messageId}`),
                ),
              ),
            },
            failSteer.endsWith("not offered") ||
              failSteer === "refused" ||
              unclaimed ||
              failSteer === "turn ends before offer" ||
              failSteer === "validation before offer"
              ? { queued: members, warned: [] }
              : { queued: [], warned: failSteer === explicitRead ? [] : members },
            JSON.stringify(after.runs, null, 2),
          );
          assert.lengthOf(started, 1);
          if (failSteer.endsWith("event pruned")) assert.lengthOf(steered, 1);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistryAndServices(
              { name: "failed-batch" },
              ProviderAdapterRegistry.layerFromAdapters([adapter]),
              {
                runEffectWorker: false,
                wrapEventSink: (sink) => ({
                  ...sink,
                  stream: (input) => {
                    const events = sink.stream(input);
                    if (!unclaimed || input?.eventType !== "run.updated") return events;
                    // Deliver the old queue cancellations to the reactor only after the turn fails.
                    return events.pipe(
                      Stream.tap(({ event }) =>
                        event.type === "run.updated" && event.payload.status === "cancelled"
                          ? Deferred.await(releaseCancellations)
                          : Effect.void,
                      ),
                    );
                  },
                }),
              },
            ),
          ),
        );
      }),
    ),
);

it.effect.each(["codex", "cursor"] as const)(
  "keeps an opted-out monitor reply queued through a real tool completion on %s",
  (driverName) =>
    Effect.scoped(
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make(driverName);
        const instanceId = ProviderInstanceId.make(driverName);
        const modelSelection = { instanceId, model: "test-model" };
        const { adapter, emitForThread, started, steered, interrupted } =
          yield* makeQueuedProviderFixture({ driver, modelSelection });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread:monitor-optout");
          const controlThreadId = ThreadId.make("thread:composer-control");
          for (const id of [threadId, controlThreadId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              projectId: ProjectId.make("project:monitor-optout"),
              title: id,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const running = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.threadId === id &&
                  event.type === "provider-turn.updated" &&
                  event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`first:${id}`),
              threadId: id,
              messageId: MessageId.make(`first-message:${id}`),
              text: "Keep the original turn running",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(running);
          }

          // Bind the client opt-out wire shape to actual server delivery without a client dependency.
          // Both modern and legacy context omit eligibility while preserving web provenance.
          const monitorCommand = {
            type: "message.dispatch",
            commandId: CommandId.make("monitor:original-command"),
            threadId,
            messageId: MessageId.make("monitor:original-message"),
            text: "Monitor reply must wait for its own turn",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          } as const satisfies OrchestrationV2Command;
          const accepted = yield* orchestrator.dispatch(monitorCommand);
          const acceptedReceipt = Option.getOrThrow(
            yield* receipts.getByCommandId(monitorCommand.commandId),
          );
          assert.equal(acceptedReceipt.status, "accepted");
          assert.equal(acceptedReceipt.commandId, monitorCommand.commandId);
          assert.equal(acceptedReceipt.commandType, "message.dispatch");
          assert.equal(acceptedReceipt.threadId, threadId);
          assert.equal(acceptedReceipt.resultSequence, accepted.sequence);
          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status === "running")!;
          const originalTurn = before.providerTurns.find(
            (turn) => turn.runAttemptId === activeRun.activeAttemptId,
          )!;
          const queuedRun = before.runs.find(
            (run) => run.userMessageId === monitorCommand.messageId,
          )!;
          assert.equal(originalTurn.status, "running");
          assert.equal(queuedRun.status, "queued");
          assert.isUndefined(queuedRun.queuedToolBoundaryEligible);
          assert.isTrue(before.providerSessions[0]!.capabilities.turns.supportsActiveSteering);
          assert.isTrue(before.providerSessions[0]!.capabilities.turns.supportsQueuedMessages);

          const controlMessageId = MessageId.make("composer:eligible-message");
          yield* orchestrator.dispatch({
            ...monitorCommand,
            commandId: CommandId.make("composer:eligible-command"),
            threadId: controlThreadId,
            messageId: controlMessageId,
            text: "Eligible composer positive control",
            queuedToolBoundaryEligible: true,
          });

          const completeRootTool = (id: ThreadId) =>
            Effect.gen(function* () {
              const projection = yield* orchestrator.getThreadProjection(id);
              const run = projection.runs.find((row) => row.status === "running")!;
              const turn = projection.providerTurns.find(
                (row) => row.runAttemptId === run.activeAttemptId,
              )!;
              const now = yield* DateTime.now;
              const tool = {
                id: NodeId.make(`tool:${id}`),
                threadId: id,
                runId: run.id,
                parentNodeId: run.rootNodeId,
                rootNodeId: run.rootNodeId!,
                kind: "tool_call",
                countsForRun: false,
                providerThreadId: run.providerThreadId,
                providerTurnId: turn.id,
                nativeItemRef: { driver, nativeId: `tool:${id}`, strength: "strong" },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
              } as const;
              for (const status of ["running", "completed"] as const) {
                const persisted = yield* orchestrator.streamDomainEvents.pipe(
                  Stream.filter(
                    (event) =>
                      event.threadId === id &&
                      event.type === "node.updated" &&
                      event.payload.id === tool.id &&
                      event.payload.status === status,
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped,
                );
                yield* emitForThread(id, {
                  type: "node.updated",
                  driver,
                  node: { ...tool, status, completedAt: status === "completed" ? now : null },
                });
                yield* Fiber.join(persisted);
              }
              return { ...tool, status: "completed" as const, completedAt: now };
            });

          const completedTool = yield* completeRootTool(threadId);
          const atBoundary = yield* orchestrator.getThreadProjection(threadId);
          // With only the opt-out reversed, this exact running root/turn/tool qualifies.
          assert.isNotNull(
            queuedToolBoundaryTarget(
              {
                ...atBoundary,
                runs: atBoundary.runs.map((run) =>
                  run.id === queuedRun.id ? { ...run, queuedToolBoundaryEligible: true } : run,
                ),
              },
              completedTool,
            ),
          );

          // The real boundary consumer uses serial runForEach. This later control promotion
          // proves it finished the monitor boundary, including a no-op, before assertions.
          // Merely awaiting node persistence or draining the effect worker cannot prove that.
          const controlPromoted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === controlThreadId &&
                event.type === "message.updated" &&
                event.payload.id === controlMessageId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* completeRootTool(controlThreadId);
          yield* Fiber.join(controlPromoted);
          yield* worker.drain();
          const controlPromotions = yield* sql<{ command_type: string }>`
            SELECT command_type FROM orchestration_command_receipts
            WHERE aggregate_id = ${controlThreadId} AND status = 'accepted'
              AND command_type IN ('queued-message.promote-batch-to-steer', 'queued-message.promote-to-steer')`;
          assert.deepEqual(
            controlPromotions.map((receipt) => receipt.command_type),
            [
              driverName === "codex"
                ? "queued-message.promote-batch-to-steer"
                : "queued-message.promote-to-steer",
            ],
          );
          assert.equal(steered.length, 1);
          assert.include(steered[0]!.text, "Eligible composer positive control");
          assert.notInclude(steered[0]!.text, monitorCommand.text);
          assert.deepEqual(interrupted, []);

          const assertNoMonitorPromotion = Effect.gen(function* () {
            const promotions = yield* sql`
              SELECT command_id FROM orchestration_command_receipts
              WHERE aggregate_id = ${threadId}
                AND command_type IN ('queued-message.promote-batch-to-steer', 'queued-message.promote-to-steer')`;
            assert.deepEqual(promotions, []);
            const controls = yield* sql`
              SELECT effect_id FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId}
                AND effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch', 'provider-turn.interrupt', 'provider-turn.restart')`;
            assert.deepEqual(controls, []);
            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.isFalse(
              projection.turnItems.some(
                (item) =>
                  item.type === "user_message" && item.inputIntent === "promoted_queued_to_steer",
              ),
            );
          });
          yield* assertNoMonitorPromotion;
          const afterBoundary = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterBoundary.runs.find((run) => run.id === activeRun.id)?.status,
            "running",
          );
          assert.equal(afterBoundary.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          assert.equal(
            afterBoundary.messages.find((message) => message.id === monitorCommand.messageId)
              ?.runId,
            queuedRun.id,
          );
          assert.equal(started.filter((turn) => turn.threadId === threadId).length, 1);
          assert.equal((yield* orchestrator.dispatch(monitorCommand)).sequence, accepted.sequence);

          const completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "run.updated" &&
                event.payload.id === activeRun.id &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const queuedStarting = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "run.updated" &&
                event.payload.id === queuedRun.id &&
                event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const delivered = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "provider-turn.updated" &&
                event.payload.runAttemptId === queuedRun.activeAttemptId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const now = yield* DateTime.now;
          yield* emitForThread(threadId, {
            type: "turn.terminal",
            driver,
            providerThreadId: originalTurn.providerThreadId,
            providerTurnId: originalTurn.id,
            providerTurn: { ...originalTurn, status: "completed", completedAt: now },
            runOrdinal: activeRun.ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(completed);
          yield* worker.drain();
          yield* Fiber.join(queuedStarting);
          yield* worker.drain();
          yield* Fiber.join(delivered);
          yield* worker.drain();
          assert.equal((yield* orchestrator.dispatch(monitorCommand)).sequence, accepted.sequence);
          yield* worker.drain();

          const after = yield* orchestrator.getThreadProjection(threadId);
          const monitorDeliveries = started.filter(
            (turn) =>
              turn.threadId === threadId && turn.message.messageId === monitorCommand.messageId,
          );
          assert.equal(started.filter((turn) => turn.threadId === threadId).length, 2);
          assert.equal(monitorDeliveries.length, 1);
          assert.equal(monitorDeliveries[0]!.runId, queuedRun.id);
          assert.equal(monitorDeliveries[0]!.message.messageId, monitorCommand.messageId);
          assert.equal(monitorDeliveries[0]!.message.text, monitorCommand.text);
          assert.equal(monitorDeliveries[0]!.message.createdBy, "user");
          assert.equal(monitorDeliveries[0]!.message.creationSource, "web");
          assert.deepEqual(monitorDeliveries[0]!.modelSelection, modelSelection);
          assert.equal(monitorDeliveries[0]!.runtimePolicy.runtimeMode, before.thread.runtimeMode);
          assert.equal(
            monitorDeliveries[0]!.runtimePolicy.interactionMode,
            before.thread.interactionMode,
          );
          assert.equal(after.runs.find((run) => run.id === activeRun.id)?.status, "completed");
          assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "running");
          assert.equal(
            after.runs.filter((run) => run.userMessageId === monitorCommand.messageId).length,
            1,
          );
          assert.equal(
            after.messages.filter((message) => message.id === monitorCommand.messageId).length,
            1,
          );
          assert.equal(
            after.messages.find((message) => message.id === monitorCommand.messageId)?.runId,
            queuedRun.id,
          );
          assert.equal(
            after.turnItems.filter(
              (item) =>
                item.type === "user_message" &&
                item.messageId === monitorCommand.messageId &&
                item.runId === queuedRun.id &&
                item.inputIntent === "queued_turn",
            ).length,
            1,
          );
          const receipt = yield* receipts.getByCommandId(monitorCommand.commandId);
          assert.isTrue(Option.isSome(receipt));
          assert.deepEqual(Option.getOrThrow(receipt), acceptedReceipt);
          const births = yield* sink
            .readByCommandId({ commandId: monitorCommand.commandId })
            .pipe(Stream.runCollect);
          assert.equal(
            births.filter(
              (stored) =>
                stored.commandId === monitorCommand.commandId &&
                stored.event.type === "message.updated" &&
                stored.event.payload.id === monitorCommand.messageId,
            ).length,
            1,
          );
          assert.equal(
            births.filter(
              (stored) =>
                stored.commandId === monitorCommand.commandId &&
                stored.event.type === "run.created" &&
                stored.event.payload.id === queuedRun.id &&
                stored.event.payload.userMessageId === monitorCommand.messageId,
            ).length,
            1,
          );
          const starts = yield* sql<{ status: string }>`
            SELECT status FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'
              AND json_extract(payload_json, '$.runId') = ${queuedRun.id}`;
          assert.deepEqual(
            starts.map((effect) => effect.status),
            ["succeeded"],
          );
          yield* assertNoMonitorPromotion;
          assert.equal(steered.length, 1);
          assert.deepEqual(interrupted, []);

          // A duplicate completion cannot spend a later queued message. A fresh tool
          // completion is the serial positive control that proves the duplicate was consumed.
          const control = yield* orchestrator.getThreadProjection(controlThreadId);
          const originalBoundary = control.nodes.find(
            (node) => node.id === NodeId.make(`tool:${controlThreadId}`),
          )!;
          const laterMessageId = MessageId.make("composer:after-original-boundary");
          yield* orchestrator.dispatch({
            ...monitorCommand,
            commandId: CommandId.make("composer:after-original-boundary"),
            threadId: controlThreadId,
            messageId: laterMessageId,
            text: "Wait for a fresh safe boundary",
            queuedToolBoundaryEligible: true,
          });
          const laterRun = (yield* orchestrator.getThreadProjection(controlThreadId)).runs.find(
            (run) => run.userMessageId === laterMessageId,
          )!;
          const duplicate = (yield* sink.write({
            events: [
              {
                id: EventId.make("boundary:duplicate"),
                type: "node.updated",
                threadId: controlThreadId,
                runId: originalBoundary.runId!,
                occurredAt: yield* DateTime.now,
                payload: originalBoundary,
              },
            ],
          }))[0]!;
          assert.isFalse(
            yield* sink.canPromoteQueuedAtToolBoundary({
              threadId: controlThreadId,
              activeRunId: originalBoundary.runId!,
              queuedRunId: laterRun.id,
              messageId: laterMessageId,
              boundary: duplicate,
              runtimeMode: control.thread.runtimeMode,
              interactionMode: control.thread.interactionMode,
            }),
          );
          const laterPromoted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "message.updated" && event.payload.id === laterMessageId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const freshNodeId = NodeId.make("tool:fresh-after-duplicate");
          yield* sink.write({
            events: [
              {
                id: EventId.make("boundary:fresh-after-duplicate"),
                type: "node.updated",
                threadId: controlThreadId,
                runId: originalBoundary.runId!,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...originalBoundary,
                  id: freshNodeId,
                  nativeItemRef: { driver, nativeId: "fresh-after-duplicate", strength: "strong" },
                },
              },
            ],
          });
          yield* Fiber.join(laterPromoted);
          yield* worker.drain();
          const promotions = yield* sql<{
            command_id: string;
          }>`SELECT command_id FROM orchestration_command_receipts
            WHERE aggregate_id = ${controlThreadId} AND status = 'accepted'
              AND command_type IN ('queued-message.promote-batch-to-steer', 'queued-message.promote-to-steer')`;
          assert.lengthOf(promotions, 2);
          assert.isFalse(
            promotions.some((receipt) => receipt.command_id.endsWith(`:${duplicate.sequence}`)),
          );
          assert.equal(steered.length, 2);
          assert.deepEqual(interrupted, []);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              database,
              CommandReceiptStore.layer.pipe(Layer.provide(database)),
              ProviderReplayHarness.layerWithRegistry(
                { name: `monitor-queue-optout-${driverName}` },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
                { databaseLayer: database, runEffectWorker: false },
              ),
            ),
          ),
        );
      }),
    ),
);
