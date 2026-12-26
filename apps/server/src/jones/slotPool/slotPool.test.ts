/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  type IsoDateTime,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type SlotPoolId, slotPoolClientRequestId } from "@t3tools/contracts/jones/slotPool";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as HostStartAdmissionBroker from "../hostAdmission/HostStartAdmissionBroker.ts";
import { delegateLaunchKey, make as makeIntentStore } from "../remoteDelegation/IntentStore.ts";
import { makeOriginLookup } from "../remoteDelegation/OriginLookup.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import { allowsServerSlotPoolRefill, slotPoolLaunchCommandId } from "./refillAuthorization.ts";
import {
  type SlotInspectionOutcome,
  type SlotLaunchOutcome,
  type SlotLaunchRequest,
  type SlotLeafEnding,
  SlotPoolLauncher,
  SlotPoolNotifier,
  type SlotPoolWakeEvent,
} from "./SlotPoolPorts.ts";
import * as SlotPoolLivePorts from "./SlotPoolLivePorts.ts";
import * as SlotPoolReconciler from "./SlotPoolReconciler.ts";
import * as SlotPoolService from "./SlotPoolService.ts";
import * as SlotPoolStore from "./SlotPoolStore.ts";

const PARENT_THREAD_ID = ThreadId.make("thread-coordinator");
const OTHER_THREAD_ID = ThreadId.make("thread-other");
const PARENT_RUN_ID = RunId.make("run-coordinator-1");
const PARENT_NODE_ID = NodeId.make("node-coordinator-root");
const PROVIDER_DRIVER = ProviderDriverKind.make("codex");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex-default");
const ENVIRONMENT_ID = EnvironmentId.make("env-local");
const FIXED_ISO = "2026-12-02T07:00:00.000Z" as IsoDateTime;
const FIXED_EPOCH_MS = 1_796_194_800_000;

const makeCallerScope = (threadId: ThreadId = PARENT_THREAD_ID): McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
  capabilities: new Set(["orchestration"]),
  issuedAt: FIXED_EPOCH_MS,
  requestNamespace: `test:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: PROVIDER_INSTANCE_ID,
  },
  client: undefined,
});

interface HarnessOptions {
  readonly onLaunch?: (request: SlotLaunchRequest) => SlotLaunchOutcome;
  readonly onInspect?: (
    pool: SlotPoolStore.SlotPoolRecord,
    slot: SlotPoolStore.SlotPoolSlotRecord,
  ) => SlotInspectionOutcome | Effect.Effect<SlotInspectionOutcome>;
  /** Runs once the leaf is launched, before the launch returns. */
  readonly whileLaunching?: Effect.Effect<void>;
  /** What the leaf's saved task says about it. */
  readonly onReadEnding?: (taskId: NodeId) => SlotLeafEnding | "unreadable";
  /** Whether the parent thread was archived or deleted. */
  readonly isParentStopped?: Effect.Effect<boolean, OrchestratorMcpFailure>;
  readonly onWake?: (event: SlotPoolWakeEvent) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly brokerLayer?: Layer.Layer<never, never, never>;
}

const unconfirmed = (slot: SlotPoolStore.SlotPoolSlotRecord): SlotInspectionOutcome => ({
  kind: "unknown",
  taskId: slot.taskId,
  childThreadId: slot.childThreadId,
  childRunId: slot.childRunId,
  error: "Missing evidence during recovery.",
  lastEvidenceAt: null,
});

const confirmedLive = (slot: SlotPoolStore.SlotPoolSlotRecord): SlotInspectionOutcome => ({
  kind: "live",
  taskId: slot.taskId!,
  childThreadId: slot.childThreadId,
  childRunId: slot.childRunId,
  liveness: "active",
  lastEvidenceAt: FIXED_ISO,
});

const completed = (slot: SlotPoolStore.SlotPoolSlotRecord): SlotInspectionOutcome => ({
  kind: "terminal",
  taskId: slot.taskId,
  childThreadId: slot.childThreadId,
  childRunId: slot.childRunId,
  status: "completed",
  error: null,
  lastEvidenceAt: FIXED_ISO,
});

const ended = (status: "completed" | "failed"): SlotLeafEnding => ({
  kind: "ended",
  status,
  error: status === "failed" ? "Leaf failed." : null,
  lastEvidenceAt: FIXED_ISO,
});

const makeTestHarness = (options: HarnessOptions = {}) => {
  const launches: Array<SlotLaunchRequest> = [];
  const wakes: Array<SlotPoolWakeEvent> = [];
  let launchSeq = 0;

  const defaultLaunch = (request: SlotLaunchRequest): SlotLaunchOutcome => {
    launchSeq += 1;
    const taskId = NodeId.make(
      `task-${request.pool.poolId}-s${request.slotIndex}-g${request.generation}`,
    );
    const childThreadId = ThreadId.make(
      `child-${request.pool.poolId}-s${request.slotIndex}-g${request.generation}`,
    );
    const childRunId = RunId.make(`run-${launchSeq}`);
    return {
      kind: "accepted",
      taskId,
      childThreadId,
      childRunId,
      liveness: "active",
      lastEvidenceAt: FIXED_ISO,
    };
  };

  const launcherLayer = Layer.succeed(
    SlotPoolLauncher,
    SlotPoolLauncher.of({
      preparePoolCreation: (scope, template) =>
        Effect.succeed({
          caller: {
            parentThreadId: scope.thread.threadId,
            parentRunId: PARENT_RUN_ID,
            parentNodeId: PARENT_NODE_ID,
            parentProviderInstanceId: scope.thread.providerInstanceId,
            parentProviderSessionId: scope.thread.providerSessionId,
            parentEnvironmentId: scope.environmentId,
          },
          storedTemplate: { template },
        }),
      resolveAdmissionTarget: ({ pool, slotIndex, generation, clientRequestId }) => ({
        skipLocalBroker: false,
        key: clientRequestId,
        threadId: ThreadId.make(`child-${pool.poolId}-s${slotIndex}-g${generation}`),
      }),
      launchSlot: (request) =>
        Effect.sync(() => {
          launches.push(request);
          return (options.onLaunch ?? defaultLaunch)(request);
        }).pipe(Effect.tap(() => options.whileLaunching ?? Effect.void)),
      readEnding: (_pool, taskId) =>
        Effect.suspend(() => {
          const ending = options.onReadEnding?.(taskId) ?? { kind: "open" };
          return ending === "unreadable"
            ? Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "disk full" }),
              )
            : Effect.succeed(ending);
        }),
      isThreadStopped: () => options.isParentStopped ?? Effect.succeed(false),
      inspectSlot: (pool, slot) =>
        Effect.suspend(() => {
          const outcome = options.onInspect?.(pool, slot) ?? unconfirmed(slot);
          return Effect.isEffect(outcome) ? outcome : Effect.succeed(outcome);
        }),
    }),
  );

  const notifierLayer = Layer.succeed(
    SlotPoolNotifier,
    SlotPoolNotifier.of({
      wakeParent: (event) =>
        Effect.suspend(() => options.onWake?.(event) ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              wakes.push(event);
            }),
          ),
        ),
    }),
  );

  const baseLayer = SlotPoolService.layer.pipe(
    Layer.provideMerge(SlotPoolStore.layer),
    Layer.provide(launcherLayer),
    Layer.provide(notifierLayer),
  );
  const serviceLayer =
    options.brokerLayer === undefined
      ? baseLayer.pipe(Layer.provideMerge(Sqlite.layerMemory))
      : baseLayer.pipe(
          Layer.provideMerge(options.brokerLayer),
          Layer.provideMerge(Sqlite.layerMemory),
        );

  /** Runs the work on a service that has just started and finds the same database. */
  const afterRestart = Effect.provide(
    Layer.fresh(SlotPoolService.layer).pipe(
      Layer.provide(launcherLayer),
      Layer.provide(notifierLayer),
    ),
  );

  return { launches, wakes, serviceLayer, afterRestart };
};

type DomainEvents = Orchestrator.OrchestratorV2["Service"]["acquireDomainEvents"];

const startReconciler = (acquireDomainEvents: DomainEvents) =>
  SlotPoolReconciler.SlotPoolReconciler.pipe(
    Effect.flatMap((reconciler) => reconciler.start()),
    Effect.provide(
      SlotPoolReconciler.layer.pipe(
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            acquireDomainEvents,
            streamDomainEvents: Stream.unwrap(acquireDomainEvents),
          }),
        ),
      ),
    ),
  );

const eventsUnreadable = new Orchestrator.OrchestratorDomainEventStreamError({
  cause: "disk full",
});

const makeBrokerLayer = (opts: HostStartAdmissionBroker.HostStartAdmissionBrokerOptions) =>
  HostStartAdmissionBroker.layerWithOptions(opts).pipe(
    Layer.provide(Layer.mock(ProcessRunner.ProcessRunner)({})),
  );

// Starts the real reconciler over one durable LIVE slot whose leaf completes while startup recovery
// inspects it. The fake event source behaves like EventSink: an acquired stream receives every
// event published after acquisition, and `streamDomainEvents` acquires only once it is consumed.
const runReconcilerStartup = (options: {
  readonly poolState: "active" | "draining";
  // What recovery's inspection reports for the slot. The leaf's completion event is published
  // during that inspection in both cases.
  readonly inspection: "live" | "terminal";
}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const acquired = yield* Deferred.make<void>();
    const leafCompleted = yield* Deferred.make<void>();
    const consumed = yield* Deferred.make<void>();
    const launches: Array<SlotLaunchRequest> = [];
    const wakes: Array<SlotPoolWakeEvent> = [];
    const poolId = "racing" as SlotPoolId;
    const taskId = NodeId.make("task-racing-0");
    const childThreadId = ThreadId.make("child-racing-0");
    const childRunId = RunId.make("run-racing-0");
    const barrierId = EventId.make("evt-barrier");
    const occurredAt = DateTime.makeUnsafe(FIXED_EPOCH_MS);

    const acquireDomainEvents = PubSub.subscribe(domainEvents).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.tap(() => Deferred.succeed(acquired, undefined)),
      Effect.map((subscription) =>
        Stream.fromSubscription(subscription).pipe(
          // Ending at the barrier tells the test that every earlier event has been handled.
          Stream.takeUntil((event) => event.id === barrierId),
          Stream.ensuring(Deferred.succeed(consumed, undefined)),
        ),
      ),
    );
    const leafCompletion: OrchestrationV2DomainEvent = {
      id: EventId.make("evt-leaf-completed"),
      type: "subagent.updated",
      threadId: PARENT_THREAD_ID,
      driver: PROVIDER_DRIVER,
      providerInstanceId: PROVIDER_INSTANCE_ID,
      occurredAt,
      payload: {
        id: taskId,
        threadId: PARENT_THREAD_ID,
        runId: PARENT_RUN_ID,
        parentNodeId: PARENT_NODE_ID,
        origin: "app_owned",
        childThreadId,
        status: "completed",
        result: "Leaf finished.",
        startedAt: occurredAt,
        completedAt: occurredAt,
        updatedAt: occurredAt,
      } as never,
    };
    // The pool ignores this event; it only marks the end of the test's input.
    const barrier: OrchestrationV2DomainEvent = {
      id: barrierId,
      type: "thread.unarchived",
      threadId: OTHER_THREAD_ID,
      occurredAt,
      payload: { id: OTHER_THREAD_ID } as never,
    };

    const layer = SlotPoolReconciler.layer.pipe(
      Layer.provideMerge(SlotPoolService.layer),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          acquireDomainEvents,
          streamDomainEvents: Stream.unwrap(acquireDomainEvents),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          SlotPoolLauncher,
          SlotPoolLauncher.of({
            preparePoolCreation: () => Effect.die("unused"),
            resolveAdmissionTarget: ({ clientRequestId }) => ({
              skipLocalBroker: false,
              key: clientRequestId,
              threadId: PARENT_THREAD_ID,
            }),
            launchSlot: (request) =>
              Effect.sync(() => {
                launches.push(request);
                return {
                  kind: "accepted",
                  taskId: NodeId.make(`task-racing-g${request.generation}`),
                  childThreadId: ThreadId.make(`child-racing-g${request.generation}`),
                  childRunId: RunId.make(`run-racing-g${request.generation}`),
                  liveness: "active",
                  lastEvidenceAt: FIXED_ISO,
                };
              }),
            readEnding: () => Effect.succeed({ kind: "open" }),
            isThreadStopped: () => Effect.succeed(false),
            inspectSlot: () =>
              PubSub.publish(domainEvents, leafCompletion).pipe(
                Effect.andThen(Deferred.succeed(leafCompleted, undefined)),
                Effect.as<SlotInspectionOutcome>(
                  options.inspection === "live"
                    ? {
                        kind: "live",
                        taskId,
                        childThreadId,
                        childRunId,
                        liveness: "active",
                        lastEvidenceAt: FIXED_ISO,
                      }
                    : {
                        kind: "terminal",
                        taskId,
                        childThreadId,
                        childRunId,
                        status: "completed",
                        error: null,
                        lastEvidenceAt: FIXED_ISO,
                      },
                ),
              ),
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          SlotPoolNotifier,
          SlotPoolNotifier.of({
            wakeParent: (event) =>
              Effect.sync(() => {
                wakes.push(event);
              }),
          }),
        ),
      ),
      Layer.provideMerge(SlotPoolStore.layer),
      Layer.provide(Sqlite.layerMemory),
    );

    return yield* Effect.gen(function* () {
      const store = yield* SlotPoolStore.SlotPoolStore;
      yield* store.createPool({
        poolId,
        parentThreadId: PARENT_THREAD_ID,
        parentRunId: PARENT_RUN_ID,
        parentNodeId: PARENT_NODE_ID,
        parentProviderInstanceId: PROVIDER_INSTANCE_ID,
        parentProviderSessionId: "session-1",
        parentEnvironmentId: ENVIRONMENT_ID,
        createClientRequestId: "racing-1",
        targetN: 1,
        ceilingC: 1,
        maxUnknown: 1,
        circuitBreakerThreshold: 3,
        storedTemplate: { template: { task: "Race recovery" } },
        now: FIXED_ISO,
      });
      const claimed = yield* store.claimEmptySlot({ poolId, slotIndex: 0, now: FIXED_ISO });
      yield* store.applySlotTransition({
        poolId,
        slotIndex: 0,
        expectedGeneration: claimed!.generation,
        nextSlotState: "LIVE",
        taskId,
        childThreadId,
        childRunId,
        lastEvidenceAt: FIXED_ISO,
        now: FIXED_ISO,
      });
      if (options.poolState === "draining") {
        yield* store.updatePool({ poolId, state: "draining", now: FIXED_ISO });
      }

      const reconciler = yield* SlotPoolReconciler.SlotPoolReconciler;
      yield* reconciler.start();
      // Publish the barrier only after the completion and after some stream holds a cursor, so the
      // stream reaches it whichever order startup used.
      yield* Deferred.await(leafCompleted);
      yield* Deferred.await(acquired);
      yield* PubSub.publish(domainEvents, barrier);
      yield* Deferred.await(consumed);

      const pools = yield* SlotPoolService.SlotPoolService;
      const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
      return { status, launches, wakes };
    }).pipe(Effect.provide(layer));
  });

// Recovers one durable LIVE slot through the production launcher, whose inspection reads the given
// task row and child runs. The slot was launched with the child's first run, `run-leaf-1`.
const recoverLeaf = (input: {
  readonly taskStatus: OrchestrationV2Subagent["status"] | "never launched";
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status">>;
  readonly poolState?: "active" | "draining";
  /** False when the server stopped after it started the leaf and before it told the slot. */
  readonly recorded?: boolean;
}) => {
  const poolId = "recovering" as SlotPoolId;
  const recorded = input.recorded ?? input.taskStatus !== "never launched";
  const taskId = recorded
    ? NodeId.make("task-leaf")
    : IdAllocator.derive.delegatedTaskNode({
        commandId: slotPoolLaunchCommandId({
          parentThreadId: PARENT_THREAD_ID,
          poolId,
          slotIndex: 0,
          generation: 1,
        }),
      });
  const childThreadId = ThreadId.make("child-leaf");
  const neverLaunched = input.taskStatus === "never launched";
  const at = DateTime.makeUnsafe(FIXED_EPOCH_MS);
  const records = {
    [PARENT_THREAD_ID]: {
      thread: { id: PARENT_THREAD_ID },
      subagents: neverLaunched
        ? []
        : [
            {
              id: taskId,
              origin: "app_owned",
              childThreadId,
              status: input.taskStatus,
              result: null,
              startedAt: at,
              completedAt: null,
              updatedAt: at,
            },
          ],
    },
    [childThreadId]: {
      thread: { id: childThreadId, updatedAt: at },
      runs: input.runs.map(({ status }, index) => ({
        id: RunId.make(`run-leaf-${index + 1}`),
        threadId: childThreadId,
        ordinal: index + 1,
        status,
        activeAttemptId: null,
        providerThreadId: null,
        requestedAt: at,
        startedAt: at,
        completedAt: null,
      })),
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
    },
  };
  const layer = SlotPoolService.layer.pipe(
    Layer.provide(
      SlotPoolLivePorts.layerLauncher.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: (threadId) => Effect.succeed(records[threadId] as never),
              getThread: () => Effect.succeed({ archivedAt: null, deletedAt: null } as never),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            ServerSettings.layerTest(),
          ),
        ),
      ),
    ),
    Layer.provide(
      Layer.succeed(SlotPoolNotifier, SlotPoolNotifier.of({ wakeParent: () => Effect.void })),
    ),
    Layer.provideMerge(SlotPoolStore.layer),
    Layer.provide(Sqlite.layerMemory),
  );
  return Effect.gen(function* () {
    const store = yield* SlotPoolStore.SlotPoolStore;
    yield* store.createPool({
      poolId,
      parentThreadId: PARENT_THREAD_ID,
      parentRunId: PARENT_RUN_ID,
      parentNodeId: PARENT_NODE_ID,
      parentProviderInstanceId: PROVIDER_INSTANCE_ID,
      parentProviderSessionId: "session-1",
      parentEnvironmentId: ENVIRONMENT_ID,
      createClientRequestId: "recovering-1",
      targetN: 1,
      ceilingC: 1,
      maxUnknown: 1,
      circuitBreakerThreshold: 3,
      storedTemplate: {
        template: { task: "Continue after restart" },
        resolved: {
          kind: "local",
          modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "test-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId: ProjectId.make("project-1"),
        },
      },
      now: FIXED_ISO,
    });
    const claimed = yield* store.claimEmptySlot({ poolId, slotIndex: 0, now: FIXED_ISO });
    if (recorded) {
      yield* store.applySlotTransition({
        poolId,
        slotIndex: 0,
        expectedGeneration: claimed!.generation,
        nextSlotState: "LIVE",
        taskId,
        childThreadId,
        childRunId: RunId.make("run-leaf-1"),
        lastEvidenceAt: FIXED_ISO,
        now: FIXED_ISO,
      });
    }
    if (input.poolState === "draining") {
      yield* store.updatePool({ poolId, state: "draining", now: FIXED_ISO });
    }
    const pools = yield* SlotPoolService.SlotPoolService;
    yield* pools.recoverPools();
    return yield* pools.getPoolStatus(makeCallerScope(), { poolId });
  }).pipe(Effect.provide(layer));
};

const REMOTE_ENVIRONMENT_ID = EnvironmentId.make("env-remote");
const REMOTE_POOL_ID = "remote" as SlotPoolId;

type RemoteLookup = Effect.Success<
  ReturnType<RemoteDelegation.RemoteDelegation["Service"]["lookup"]>
>;

// One slot whose leaf runs on a linked computer, on the production launcher. `leaf` is what this
// server has saved about the leaf's task; the rest is how the linked computer answers.
const makeRemotePool = () => {
  const requests: Array<string> = [];
  const lookups: Array<string> = [];
  const wakes: Array<SlotPoolWakeEvent> = [];
  const taskId = NodeId.make("task-remote-1");
  let latestTaskId = taskId;
  const state: {
    launchesAs: Partial<OrchestrationV2Subagent> | undefined;
    leaf: Partial<OrchestrationV2Subagent> | undefined;
    refusal: OrchestratorMcpFailure | undefined;
    parentReadable: boolean;
    parent: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
    lookup: RemoteLookup;
    runStatus: Effect.Effect<"running" | null>;
    waitsFor: "admission" | "reconciliation";
  } = {
    launchesAs: undefined,
    leaf: undefined,
    refusal: undefined,
    parentReadable: true,
    parent: { archivedAt: null, deletedAt: null },
    lookup: {
      outcome: "unknown",
      localTask: null,
      receiverThreadId: null,
      receiverRunId: null,
      stopDuty: "unknown",
    },
    runStatus: Effect.succeed("running"),
    waitsFor: "reconciliation",
  };
  const at = DateTime.makeUnsafe(FIXED_EPOCH_MS);
  const running = {
    status: "running",
    result: null,
    remoteChild: {
      environmentId: REMOTE_ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-remote"),
      runId: RunId.make("run-remote"),
      label: "Laptop",
    },
  } satisfies Partial<OrchestrationV2Subagent>;
  const savedTask = () =>
    ({
      id: latestTaskId,
      threadId: PARENT_THREAD_ID,
      origin: "app_owned",
      driver: "remote",
      childThreadId: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      ...state.leaf,
    }) as unknown as OrchestrationV2Subagent;

  const layer = SlotPoolService.layer.pipe(
    Layer.provide(
      SlotPoolLivePorts.layerLauncher.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.suspend(() =>
                  state.parentReadable
                    ? Effect.succeed({
                        thread: { id: PARENT_THREAD_ID },
                        subagents: state.leaf === undefined ? [] : [savedTask()],
                      } as never)
                    : Effect.fail(
                        new ProjectionStore.ProjectionStoreThreadNotFoundError({
                          threadId: PARENT_THREAD_ID,
                        }),
                      ),
                ),
              getThread: () => Effect.sync(() => state.parent as never),
            }),
            Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_scope, input) =>
                Effect.suspend(() => {
                  requests.push(input.clientRequestId!);
                  if (state.refusal !== undefined) return Effect.fail(state.refusal);
                  state.leaf = state.launchesAs ?? running;
                  state.launchesAs = undefined;
                  latestTaskId = NodeId.make(`task-remote-${requests.length}`);
                  return Effect.succeed({
                    clientRequestId: input.clientRequestId!,
                    environmentId: REMOTE_ENVIRONMENT_ID,
                    taskId: latestTaskId,
                  });
                }),
              lookup: (scope, input) =>
                Effect.sync(() => {
                  lookups.push(`${scope.requestNamespace} ${input.clientRequestId}`);
                  return state.lookup;
                }),
              runStatus: () => Effect.suspend(() => state.runStatus),
              unboundWaitReason: () =>
                Effect.sync(() => ({
                  kind: state.waitsFor,
                  environmentId: REMOTE_ENVIRONMENT_ID,
                })),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            ServerSettings.layerTest(),
          ),
        ),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        SlotPoolNotifier,
        SlotPoolNotifier.of({ wakeParent: (event) => Effect.sync(() => void wakes.push(event)) }),
      ),
    ),
    Layer.provideMerge(SlotPoolStore.layer),
    Layer.provide(Sqlite.layerMemory),
  );
  const status = SlotPoolService.SlotPoolService.pipe(
    Effect.flatMap((pools) => pools.getPoolStatus(makeCallerScope(), { poolId: REMOTE_POOL_ID })),
  );
  const openWith = Effect.fnUntraced(function* (
    limits: Partial<Record<"targetN" | "ceilingC" | "maxUnknown", number>>,
  ) {
    const store = yield* SlotPoolStore.SlotPoolStore;
    yield* store.createPool({
      poolId: REMOTE_POOL_ID,
      parentThreadId: PARENT_THREAD_ID,
      parentRunId: PARENT_RUN_ID,
      parentNodeId: PARENT_NODE_ID,
      parentProviderInstanceId: PROVIDER_INSTANCE_ID,
      parentProviderSessionId: "session-1",
      parentEnvironmentId: ENVIRONMENT_ID,
      createClientRequestId: "remote-1",
      targetN: 1,
      ceilingC: 1,
      maxUnknown: 2,
      circuitBreakerThreshold: 3,
      storedTemplate: {
        template: { task: "Work" },
        resolved: { kind: "remote", environmentId: REMOTE_ENVIRONMENT_ID },
      },
      now: FIXED_ISO,
      ...limits,
    });
    yield* (yield* SlotPoolService.SlotPoolService).reconcilePool(REMOTE_POOL_ID);
  });
  return {
    state,
    running,
    requests,
    lookups,
    wakes,
    taskId,
    layer,
    status,
    slot: status.pipe(Effect.map(({ slots }) => slots[0]!)),
    /** Saves the pool and launches its first leaf. */
    open: openWith({}),
    openWith,
    /** Saves a change to the leaf's task and tells the pool, as the event stream does. */
    leafChanges: (leaf: Partial<OrchestrationV2Subagent>) =>
      Effect.gen(function* () {
        state.leaf = leaf;
        yield* (yield* SlotPoolService.SlotPoolService).handleDomainEvent(taskUpdated(savedTask()));
      }),
  };
};

const taskUpdated = (task: OrchestrationV2Subagent): OrchestrationV2DomainEvent => ({
  id: EventId.make(`evt-${task.id}-${task.status}`),
  type: "subagent.updated",
  threadId: PARENT_THREAD_ID,
  driver: PROVIDER_DRIVER,
  providerInstanceId: PROVIDER_INSTANCE_ID,
  occurredAt: DateTime.makeUnsafe(FIXED_EPOCH_MS),
  payload: task,
});

describe("Server-Side Slot Pool", () => {
  it.effect(
    "creates a pool idempotently, enforces ownership, scales target, and drains cleanly",
    () => {
      const { launches, wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        const created = yield* pools.createPool(caller, {
          poolId: "alpha" as SlotPoolId,
          targetN: 3,
          template: {
            task: "Process item for {{poolId}} slot={{slotIndex}} gen={{generation}}",
            title: "Leaf {{slotIndex}}/{{generation}}",
          },
          clientRequestId: "create-alpha-1",
        });

        expect(created.poolId).toBe("alpha");
        expect(created.state).toBe("active");
        expect(created.targetN).toBe(3);
        expect(created.ceilingC).toBe(4);
        expect(created.counts).toEqual({
          live: 3,
          launching: 0,
          needsInput: 0,
          unknown: 0,
          quarantined: 0,
          failed: 0,
          completed: 0,
          vacant: 1,
        });
        expect(launches).toHaveLength(3);
        expect(launches[0]?.clientRequestId).toBe("pool:alpha:slot:0:gen:1");
        expect(launches[0]?.prompt).toBe("Process item for alpha slot=0 gen=1");
        expect(launches[0]?.title).toBe("Leaf 0/1");

        // Idempotent retry with same clientRequestId returns existing pool without new launches.
        const replay = yield* pools.createPool(caller, {
          poolId: "alpha-ignored" as SlotPoolId,
          targetN: 3,
          template: { task: "Duplicate" },
          clientRequestId: "create-alpha-1",
        });
        expect(replay.poolId).toBe("alpha");
        expect(launches).toHaveLength(3);

        // Another parent thread cannot inspect or mutate this pool.
        const foreignRead = yield* pools
          .getPoolStatus(makeCallerScope(OTHER_THREAD_ID), { poolId: "alpha" as SlotPoolId })
          .pipe(Effect.result);
        expect(foreignRead._tag).toBe("Failure");

        // Scale up targetN from 3 -> 5 (auto-grows ceilingC to 7 and launches 2 more slots).
        const scaled = yield* pools.setTarget(caller, {
          poolId: "alpha" as SlotPoolId,
          targetN: 5,
        });
        expect(scaled.targetN).toBe(5);
        expect(scaled.ceilingC).toBe(7);
        expect(scaled.counts.live).toBe(5);
        expect(scaled.counts.vacant).toBe(2);
        expect(launches).toHaveLength(5);

        // Drain stops new refills and lets live leaves finish cleanly.
        const draining = yield* pools.drainPool(caller, { poolId: "alpha" as SlotPoolId });
        expect(draining.state).toBe("draining");

        for (let slotIndex = 0; slotIndex < 5; slotIndex += 1) {
          yield* pools.onSlotTaskTerminal({
            poolId: "alpha" as SlotPoolId,
            slotIndex,
            generation: 1,
            status: "completed",
          });
        }
        expect(launches).toHaveLength(5);

        const drained = yield* pools.getPoolStatus(caller, { poolId: "alpha" as SlotPoolId });
        expect(drained.state).toBe("drained");
        expect(drained.counts.live).toBe(0);
        expect(drained.counts.completed).toBe(5);
        expect(drained.counts.vacant).toBe(7);
        expect(wakes.some((w) => w.kind === "pool_drained" && w.completed === 5)).toBe(true);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "refills slots in completion order with monotonic generation clientRequestId and ignores stale generation completions",
    () => {
      const { launches, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        yield* pools.createPool(caller, {
          poolId: "refill" as SlotPoolId,
          targetN: 3,
          ceilingC: 3,
          template: { task: "Work {{slotIndex}}#{{generation}}" },
        });
        expect(launches.map((l) => l.clientRequestId)).toEqual([
          "pool:refill:slot:0:gen:1",
          "pool:refill:slot:1:gen:1",
          "pool:refill:slot:2:gen:1",
        ]);

        // Slot 2 finishes first -> immediately refills slot 2 with gen 2.
        const appliedFirst = yield* pools.onSlotTaskTerminal({
          poolId: "refill" as SlotPoolId,
          slotIndex: 2,
          generation: 1,
          status: "completed",
        });
        expect(appliedFirst).toBe(true);
        expect(launches).toHaveLength(4);
        expect(launches[3]?.clientRequestId).toBe("pool:refill:slot:2:gen:2");
        expect(launches[3]?.slotIndex).toBe(2);
        expect(launches[3]?.generation).toBe(2);

        // Delayed completion for stale generation 1 on slot 2 MUST be ignored.
        const appliedStale = yield* pools.onSlotTaskTerminal({
          poolId: "refill" as SlotPoolId,
          slotIndex: 2,
          generation: 1,
          status: "failed",
          error: "stale generation failure",
        });
        expect(appliedStale).toBe(false);
        expect(launches).toHaveLength(4);

        const status = yield* pools.getPoolStatus(caller, { poolId: "refill" as SlotPoolId });
        const slot2 = status.slots.find((s) => s.slotIndex === 2);
        expect(slot2?.state).toBe("LIVE");
        expect(slot2?.generation).toBe(2);
        expect(slot2?.clientRequestId).toBe(slotPoolClientRequestId("refill", 2, 2));
        expect(status.counts.completed).toBe(1);
        expect(status.counts.failed).toBe(0);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "fences only 1 slot on unknown start without starving remaining slots and uses headroom up to ceilingC",
    () => {
      const { launches, wakes, serviceLayer } = makeTestHarness({
        onLaunch: (request) => {
          if (request.slotIndex === 1 && request.generation === 1) {
            return {
              kind: "unknown",
              error: "Remote transport timed out after send; child existence unverified.",
            };
          }
          return {
            kind: "accepted",
            taskId: NodeId.make(`task-s${request.slotIndex}-g${request.generation}`),
            childThreadId: ThreadId.make(`thread-s${request.slotIndex}-g${request.generation}`),
            childRunId: RunId.make(`run-s${request.slotIndex}-g${request.generation}`),
            liveness: "active",
            lastEvidenceAt: FIXED_ISO,
          };
        },
      });

      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        const status = yield* pools.createPool(caller, {
          poolId: "fence" as SlotPoolId,
          targetN: 3,
          ceilingC: 4,
          maxUnknown: 2,
          template: { task: "Work" },
        });

        expect(status.state).toBe("active");
        expect(status.counts.live).toBe(3);
        expect(status.counts.unknown).toBe(1);
        expect(status.counts.vacant).toBe(0);
        expect(status.slots[1]?.state).toBe("UNKNOWN");
        expect(status.slots[1]?.lastError).toContain("unverified");
        expect(status.slots[0]?.state).toBe("LIVE");
        expect(status.slots[2]?.state).toBe("LIVE");
        expect(status.slots[3]?.state).toBe("LIVE");
        expect(launches).toHaveLength(4);
        expect(wakes.some((w) => w.kind === "slot_unknown" && w.slotIndex === 1)).toBe(true);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "trips circuit breaker loudly on repeated failures and repeated unknowns, wakes parent once, and supports explicit resume",
    () => {
      const { launches, wakes, serviceLayer } = makeTestHarness({
        onLaunch: (request) => ({
          kind: "accepted",
          taskId: NodeId.make(`task-s${request.slotIndex}-g${request.generation}`),
          childThreadId: ThreadId.make(`thread-s${request.slotIndex}-g${request.generation}`),
          childRunId: RunId.make(`run-s${request.slotIndex}-g${request.generation}`),
          liveness: "active",
          lastEvidenceAt: FIXED_ISO,
        }),
      });

      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        yield* pools.createPool(caller, {
          poolId: "breaker" as SlotPoolId,
          targetN: 2,
          ceilingC: 3,
          maxUnknown: 2,
          circuitBreakerThreshold: 2,
          template: { task: "Task" },
        });

        // First leaf failure: below threshold -> wakes slot_failed and refills.
        yield* pools.onSlotTaskTerminal({
          poolId: "breaker" as SlotPoolId,
          slotIndex: 0,
          generation: 1,
          status: "failed",
          error: "Test assertion failed",
        });
        let status = yield* pools.getPoolStatus(caller, { poolId: "breaker" as SlotPoolId });
        expect(status.state).toBe("active");
        expect(status.consecutiveFailures).toBe(1);
        expect(status.counts.failed).toBe(1);
        expect(status.recentEvents[0]?.kind).toBe("failed");
        expect(status.recentEvents[0]?.error).toBe("Test assertion failed");
        expect(wakes.filter((w) => w.kind === "slot_failed")).toHaveLength(1);

        // Second consecutive failure -> trips circuit breaker, stops refilling, wakes parent ONCE.
        const launchesBeforeTrip = launches.length;
        yield* pools.onSlotTaskTerminal({
          poolId: "breaker" as SlotPoolId,
          slotIndex: 1,
          generation: 1,
          status: "failed",
          error: "Second consecutive failure",
        });
        status = yield* pools.getPoolStatus(caller, { poolId: "breaker" as SlotPoolId });
        expect(status.state).toBe("paused_breaker");
        expect(status.breakerReason).toContain("Consecutive leaf failures (2)");
        expect(launches).toHaveLength(launchesBeforeTrip);
        expect(wakes.filter((w) => w.kind === "breaker_tripped")).toHaveLength(1);

        // Explicit resume resets consecutiveFailures and refills vacant slots.
        const resumed = yield* pools.setTarget(caller, {
          poolId: "breaker" as SlotPoolId,
          resumeBreaker: true,
        });
        expect(resumed.state).toBe("active");
        expect(resumed.consecutiveFailures).toBe(0);
        expect(resumed.breakerReason).toBeNull();
        expect(resumed.counts.live).toBe(2);

        // Trip breaker via maxUnknown = 2.
        yield* pools.onSlotUnknown({
          poolId: "breaker" as SlotPoolId,
          slotIndex: 0,
          generation: resumed.slots[0]!.generation,
          error: "Lost heartbeat 1",
        });
        yield* pools.onSlotUnknown({
          poolId: "breaker" as SlotPoolId,
          slotIndex: 1,
          generation: resumed.slots[1]!.generation,
          error: "Lost heartbeat 2",
        });
        status = yield* pools.getPoolStatus(caller, { poolId: "breaker" as SlotPoolId });
        expect(status.state).toBe("paused_breaker");
        expect(status.breakerReason).toContain("Unknown slot count (2) reached maxUnknown (2)");
        expect(wakes.filter((w) => w.kind === "breaker_tripped")).toHaveLength(2);

        // Resuming without raising maxUnknown while unknown >= maxUnknown is refused.
        const refusedResume = yield* pools
          .setTarget(caller, {
            poolId: "breaker" as SlotPoolId,
            resumeBreaker: true,
          })
          .pipe(Effect.result);
        expect(refusedResume._tag).toBe("Failure");
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "surfaces NEEDS_INPUT state and domain events cleanly and drains when parent thread is archived",
    () => {
      const { wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        const created = yield* pools.createPool(caller, {
          poolId: "inputs" as SlotPoolId,
          targetN: 2,
          template: { task: "Interactive task" },
        });
        const slot0 = created.slots[0]!;
        const now = yield* DateTime.now;
        const requestId = RuntimeRequestId.make("req-q1");

        // Pending user_input runtime request transitions slot 0 -> NEEDS_INPUT and wakes parent.
        yield* pools.handleDomainEvent({
          id: EventId.make("evt-req-pending"),
          type: "runtime-request.updated",
          threadId: slot0.childThreadId!,
          runId: slot0.childRunId!,
          nodeId: slot0.taskId!,
          driver: PROVIDER_DRIVER,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: {
            id: requestId,
            threadId: slot0.childThreadId!,
            runId: slot0.childRunId!,
            nodeId: slot0.taskId!,
            kind: "user_input",
            status: "pending",
            title: "Need clarification",
            detail: "Which branch?",
            responseCapability: { type: "live" },
            createdAt: now,
            resolvedAt: null,
          } as never,
        });

        let status = yield* pools.getPoolStatus(caller, { poolId: "inputs" as SlotPoolId });
        expect(status.slots[0]?.state).toBe("NEEDS_INPUT");
        expect(status.counts.needsInput).toBe(1);
        expect(status.recentEvents[0]?.kind).toBe("needs_input");
        expect(wakes.some((w) => w.kind === "slot_needs_input" && w.slotIndex === 0)).toBe(true);

        // Resolving the request returns slot 0 -> LIVE.
        yield* pools.handleDomainEvent({
          id: EventId.make("evt-req-resolved"),
          type: "runtime-request.updated",
          threadId: slot0.childThreadId!,
          runId: slot0.childRunId!,
          nodeId: slot0.taskId!,
          driver: PROVIDER_DRIVER,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: {
            id: requestId,
            threadId: slot0.childThreadId!,
            runId: slot0.childRunId!,
            nodeId: slot0.taskId!,
            kind: "user_input",
            status: "resolved",
            title: "Need clarification",
            detail: "Which branch?",
            responseCapability: { type: "live" },
            createdAt: now,
            resolvedAt: now,
          } as never,
        });

        status = yield* pools.getPoolStatus(caller, { poolId: "inputs" as SlotPoolId });
        expect(status.slots[0]?.state).toBe("LIVE");
        expect(status.counts.needsInput).toBe(0);

        // Archiving parent thread automatically transitions active pool to draining.
        yield* pools.handleDomainEvent({
          id: EventId.make("evt-parent-archived"),
          type: "thread.archived",
          threadId: PARENT_THREAD_ID,
          driver: PROVIDER_DRIVER,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: {
            id: PARENT_THREAD_ID,
            archivedAt: now,
            deletedAt: null,
          } as never,
        });
        status = yield* pools.getPoolStatus(caller, { poolId: "inputs" as SlotPoolId });
        expect(status.state).toBe("draining");
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "respects HostStartAdmissionBroker batch cap & cooldown and refills automatically after cooldown",
    () => {
      const brokerLayer = makeBrokerLayer({
        policy: {
          profile: "macos_laptop",
          batchCap: 2,
          cooldownMs: 60,
          swapHoldEnabled: false,
          swapWindowMs: 20_000,
          swapThresholdMiBPerSec: 150,
          swapRecheckMs: 30_000,
          loadHoldMode: "off",
          loadSlowPercent: 150,
          loadHoldPercent: 200,
        },
      });
      const { launches, serviceLayer } = makeTestHarness({ brokerLayer });

      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();

        const created = yield* pools.createPool(caller, {
          poolId: "paced" as SlotPoolId,
          targetN: 4,
          ceilingC: 5,
          template: { task: "Paced work" },
        });
        expect(created.counts.live).toBe(2);
        expect(created.hostAdmission?.state).toBe("held");
        expect(created.hostAdmission?.reason).toBe("batch_cooldown");
        expect(launches).toHaveLength(2);

        // Advance TestClock past cooldown -> scheduled retry automatically fills the remaining 2 slots.
        yield* TestClock.adjust(Duration.millis(120));
        const afterCooldown = yield* pools.getPoolStatus(caller, {
          poolId: "paced" as SlotPoolId,
        });
        expect(afterCooldown.counts.live).toBe(4);
        expect(afterCooldown.hostAdmission).toBeUndefined();
        expect(launches).toHaveLength(4);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "survives restart/compaction via SQLite persistence and reconciles recovered slots cleanly",
    () => {
      const combined = SlotPoolStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
      return Effect.gen(function* () {
        const store = yield* SlotPoolStore.SlotPoolStore;
        const caller = makeCallerScope();
        let inspectCalls = 0;
        const recoveredLaunches: Array<SlotLaunchRequest> = [];

        yield* store.createPool({
          poolId: "durable" as SlotPoolId,
          parentThreadId: PARENT_THREAD_ID,
          parentRunId: PARENT_RUN_ID,
          parentNodeId: PARENT_NODE_ID,
          parentProviderInstanceId: PROVIDER_INSTANCE_ID,
          parentProviderSessionId: "session-1",
          parentEnvironmentId: ENVIRONMENT_ID,
          createClientRequestId: "durable-1",
          targetN: 2,
          ceilingC: 3,
          maxUnknown: 2,
          circuitBreakerThreshold: 3,
          storedTemplate: { template: { task: "Survive restart" } },
          now: FIXED_ISO,
        });
        for (let i = 0; i < 2; i += 1) {
          const claimed = yield* store.claimEmptySlot({
            poolId: "durable" as SlotPoolId,
            slotIndex: i,
            now: FIXED_ISO,
          });
          yield* store.applySlotTransition({
            poolId: "durable" as SlotPoolId,
            slotIndex: i,
            expectedGeneration: claimed!.generation,
            nextSlotState: "LIVE",
            taskId: NodeId.make(`task-pre-restart-${i}`),
            childThreadId: ThreadId.make(`child-pre-restart-${i}`),
            childRunId: RunId.make(`run-pre-restart-${i}`),
            lastEvidenceAt: FIXED_ISO,
            now: FIXED_ISO,
          });
        }

        // Boot a fresh SlotPoolService over the same SQLite store & run startup recovery.
        const recovered = yield* Effect.gen(function* () {
          const pools = yield* SlotPoolService.SlotPoolService;
          yield* pools.recoverPools();
          return yield* pools.getPoolStatus(caller, { poolId: "durable" as SlotPoolId });
        }).pipe(
          Effect.provide(
            SlotPoolService.layer.pipe(
              Layer.provide(Layer.succeed(SlotPoolStore.SlotPoolStore, store)),
              Layer.provide(
                Layer.succeed(
                  SlotPoolLauncher,
                  SlotPoolLauncher.of({
                    preparePoolCreation: () => Effect.die("unused"),
                    resolveAdmissionTarget: ({ clientRequestId }) => ({
                      skipLocalBroker: false,
                      key: clientRequestId,
                      threadId: PARENT_THREAD_ID,
                    }),
                    launchSlot: (request) =>
                      Effect.sync(() => {
                        recoveredLaunches.push(request);
                        return {
                          kind: "accepted",
                          taskId: NodeId.make(`task-recovered-g${request.generation}`),
                          childThreadId: ThreadId.make(`child-recovered-g${request.generation}`),
                          childRunId: RunId.make(`run-recovered-g${request.generation}`),
                          liveness: "active",
                          lastEvidenceAt: FIXED_ISO,
                        };
                      }),
                    readEnding: () => Effect.succeed({ kind: "open" }),
                    isThreadStopped: () => Effect.succeed(false),
                    inspectSlot: (_pool, slot) =>
                      Effect.sync(() => {
                        inspectCalls += 1;
                        if (slot.slotIndex === 0) {
                          return {
                            kind: "terminal",
                            taskId: slot.taskId!,
                            childThreadId: slot.childThreadId,
                            childRunId: slot.childRunId,
                            status: "completed",
                            error: null,
                            lastEvidenceAt: FIXED_ISO,
                          };
                        }
                        return {
                          kind: "live",
                          taskId: slot.taskId!,
                          childThreadId: slot.childThreadId,
                          childRunId: slot.childRunId,
                          liveness: "active",
                          lastEvidenceAt: FIXED_ISO,
                        };
                      }),
                  }),
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  SlotPoolNotifier,
                  SlotPoolNotifier.of({ wakeParent: () => Effect.void }),
                ),
              ),
            ),
          ),
        );

        expect(inspectCalls).toBe(2);
        expect(recovered.counts.completed).toBe(1);
        expect(recovered.counts.live).toBe(2);
        expect(recovered.slots[0]?.generation).toBe(2);
        expect(recovered.slots[1]?.generation).toBe(1);
        expect(recoveredLaunches).toHaveLength(1);
        expect(recoveredLaunches[0]?.clientRequestId).toBe("pool:durable:slot:0:gen:2");
      }).pipe(Effect.provide(combined));
    },
  );

  it.effect.each([
    {
      leaf: "carried on in a new run after the restart",
      runs: [{ status: "interrupted" }, { status: "running" }],
    },
    {
      leaf: "moved to another account at a usage limit",
      runs: [{ status: "failed" }, { status: "running" }],
    },
    {
      leaf: "ended its run but still waits on its own work",
      runs: [{ status: "completed" }],
    },
  ] as const)("keeps the slot of a leaf that $leaf", ({ runs }) =>
    Effect.gen(function* () {
      const status = yield* recoverLeaf({ taskStatus: "running", runs });
      expect(status.slots[0]).toMatchObject({
        state: "LIVE",
        generation: 1,
        childThreadId: "child-leaf",
      });
      expect(status.counts).toMatchObject({ completed: 0, failed: 0 });
    }),
  );

  it.effect("finds a leaf again that was started just before the server stopped", () =>
    Effect.gen(function* () {
      const status = yield* recoverLeaf({
        taskStatus: "running",
        runs: [{ status: "running" }],
        recorded: false,
      });
      expect(status.slots[0]).toMatchObject({
        state: "LIVE",
        generation: 1,
        taskId: expect.any(String),
        childThreadId: "child-leaf",
      });
      expect(status.counts).toMatchObject({ failed: 0, vacant: 0 });
    }),
  );

  it.effect("empties the slot of a leaf whose task ended while the server was down", () =>
    Effect.gen(function* () {
      const status = yield* recoverLeaf({
        taskStatus: "completed",
        runs: [{ status: "completed" }],
      });
      expect(status.counts.completed).toBe(1);
      expect(status.slots[0]?.generation).toBe(2);
    }),
  );

  // Recovery saw the leaf live; it completed before the reconciler's event stream was consumed.
  it.effect("refills once when a leaf completes after startup inspection", () =>
    Effect.gen(function* () {
      const { status, launches, wakes } = yield* runReconcilerStartup({
        poolState: "active",
        inspection: "live",
      });
      expect(status.counts.completed).toBe(1);
      expect(status.recentEvents.filter((event) => event.kind === "completed")).toHaveLength(1);
      expect(status.slots[0]?.state).toBe("LIVE");
      expect(status.slots[0]?.generation).toBe(2);
      expect(launches.map((launch) => launch.clientRequestId)).toEqual([
        "pool:racing:slot:0:gen:2",
      ]);
      expect(wakes).toEqual([]);
    }),
  );

  it.effect("drains once when a draining pool's last leaf completes after startup inspection", () =>
    Effect.gen(function* () {
      const { status, launches, wakes } = yield* runReconcilerStartup({
        poolState: "draining",
        inspection: "live",
      });
      expect(status.state).toBe("drained");
      expect(status.counts.completed).toBe(1);
      expect(status.recentEvents.filter((event) => event.kind === "completed")).toHaveLength(1);
      expect(status.slots[0]?.state).toBe("EMPTY");
      expect(launches).toEqual([]);
      expect(wakes.map((wake) => wake.kind)).toEqual(["pool_drained"]);
    }),
  );

  // The stream replays a completion that recovery already applied; the replay must change nothing.
  it.effect("applies a completion seen by both startup inspection and the stream once", () =>
    Effect.gen(function* () {
      const { status, launches, wakes } = yield* runReconcilerStartup({
        poolState: "active",
        inspection: "terminal",
      });
      expect(status.counts.completed).toBe(1);
      expect(status.recentEvents.filter((event) => event.kind === "completed")).toHaveLength(1);
      expect(status.slots[0]?.state).toBe("LIVE");
      expect(status.slots[0]?.generation).toBe(2);
      expect(launches.map((launch) => launch.clientRequestId)).toEqual([
        "pool:racing:slot:0:gen:2",
      ]);
      expect(wakes).toEqual([]);
    }),
  );

  it.effect("finishes draining when the server stopped before a leaf was launched", () =>
    Effect.gen(function* () {
      const status = yield* recoverLeaf({
        taskStatus: "never launched",
        poolState: "draining",
        runs: [],
      });
      expect(status.state).toBe("drained");
      expect(status.counts).toMatchObject({ completed: 0, failed: 0 });
    }),
  );

  describe("a leaf nobody can confirm", () => {
    it.effect("gets its first look after 30 seconds, whatever other slots are waiting for", () => {
      const looks: Array<number> = [];
      const { serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => {
          looks.push(slot.slotIndex);
          return unconfirmed(slot);
        },
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "looks" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 2,
          ceilingC: 2,
          maxUnknown: 3,
          template: { task: "Work" },
        });
        const lose = (slotIndex: number) =>
          pools.onSlotUnknown({ poolId, slotIndex, generation: 1, error: "Lost." });
        yield* lose(0);
        yield* TestClock.adjust("451 seconds");
        looks.length = 0;
        yield* lose(1);
        yield* TestClock.adjust("30 seconds");
        expect(looks).toEqual([1]);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("starts no leaf when its pool drains during the look", () => {
      const { launches, wakes, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) =>
          Effect.sleep("1 minute").pipe(
            Effect.as({
              kind: "terminal",
              taskId: slot.taskId,
              childThreadId: slot.childThreadId,
              childRunId: slot.childRunId,
              status: "completed",
              error: null,
              lastEvidenceAt: FIXED_ISO,
            }),
          ),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "draining" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 4,
          ceilingC: 5,
          maxUnknown: 5,
          template: { task: "Work" },
        });
        for (const slotIndex of [0, 1, 2, 3]) {
          yield* pools.onSlotUnknown({ poolId, slotIndex, generation: 1, error: "Lost." });
        }
        const before = launches.length;
        yield* TestClock.adjust("45 seconds");
        // The looks are under way and must not hold up the drain.
        expect((yield* pools.drainPool(makeCallerScope(), { poolId })).state).toBe("draining");
        yield* TestClock.adjust("1 minute");
        const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
        expect(status.counts).toMatchObject({ unknown: 0, completed: 4, live: 1 });
        expect(launches).toHaveLength(before);
        expect(wakes.map(({ kind }) => kind)).not.toContain("pool_drained");
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("doesn't pause the pool when computers are only briefly away after a restart", () => {
      let away = true;
      const { launches, wakes, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => (away ? unconfirmed(slot) : confirmedLive(slot)),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "restarted" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 2,
          ceilingC: 3,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        const status = pools.getPoolStatus(makeCallerScope(), { poolId });
        yield* pools.recoverPools();
        expect(yield* status).toMatchObject({ state: "active", counts: { unknown: 2, live: 0 } });
        away = false;
        yield* TestClock.adjust("30 seconds");
        expect(yield* status).toMatchObject({ state: "active", counts: { unknown: 0, live: 2 } });
        yield* TestClock.adjust("1 hour");
        expect(launches).toHaveLength(2);
        expect(wakes).toEqual([]);

        // Computers that stay away do pause it, once.
        away = true;
        yield* pools.recoverPools();
        yield* TestClock.adjust("30 seconds");
        expect((yield* status).state).toBe("paused_breaker");
        expect(wakes.map(({ kind }) => kind)).toEqual(["breaker_tripped"]);
        expect(launches).toHaveLength(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("doesn't pause the pool for others that the same round settles", () => {
      let back = false;
      const { wakes, serviceLayer } = makeTestHarness({
        // Finding out takes a while, and longer for each slot.
        onInspect: (_pool, slot) =>
          Effect.sleep(`${slot.slotIndex} seconds`).pipe(
            Effect.map(() =>
              back && slot.slotIndex > 0 ? confirmedLive(slot) : unconfirmed(slot),
            ),
          ),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "one-away" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 3,
          ceilingC: 3,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        const recovering = yield* pools.recoverPools().pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(recovering);
        back = true;
        yield* TestClock.adjust("35 seconds");
        expect(yield* pools.getPoolStatus(makeCallerScope(), { poolId })).toMatchObject({
          state: "active",
          counts: { unknown: 1, live: 2 },
        });
        expect(wakes).toEqual([]);
      }).pipe(Effect.provide(serviceLayer));
    });

    // The one slot message is about one leaf; the others may still be running.
    it.effect("is released on its own", () => {
      const { launches, wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "release-one" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 2,
          ceilingC: 2,
          maxUnknown: 3,
          template: { task: "Work" },
        });
        for (const slotIndex of [0, 1]) {
          yield* pools.onSlotUnknown({ poolId, slotIndex, generation: 1, error: "Lost." });
        }
        yield* TestClock.adjust("1 hour");
        const release = (slotIndex: number, releaseQuarantined = true) =>
          pools
            .setTarget(makeCallerScope(), { poolId, slotIndex, generation: 1, releaseQuarantined })
            .pipe(Effect.result);
        expect((yield* release(1, false))._tag).toBe("Failure");
        expect(launches).toHaveLength(2);
        expect((yield* release(1))._tag).toBe("Success");
        const { slots } = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
        expect(slots.map(({ state, generation }) => `${state} ${generation}`)).toEqual([
          "QUARANTINED 1",
          "LIVE 2",
        ]);
        expect(launches).toHaveLength(3);
        // Asking again must not say that it freed something.
        for (const slotIndex of [1, 9]) {
          expect(yield* release(slotIndex)).toMatchObject({
            _tag: "Failure",
            failure: { message: expect.stringContaining("nothing was freed") },
          });
        }
        expect(wakes.filter(({ kind }) => kind === "slot_quarantined")).toHaveLength(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    const openLost = Effect.fnUntraced(function* (poolId: SlotPoolId, ceilingC = 1) {
      const pools = yield* SlotPoolService.SlotPoolService;
      yield* pools.createPool(makeCallerScope(), {
        poolId,
        targetN: Math.max(1, ceilingC - 1),
        ceilingC,
        maxUnknown: 3,
        template: { task: "Work" },
      });
      return {
        pools,
        status: pools.getPoolStatus(makeCallerScope(), { poolId }),
        lose: pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." }),
      };
    });

    it.effect.each(["its task says so", "the event stream starts again"] as const)(
      "waits for a person after 28.5 minutes although the event stream keeps breaking (lost when %s)",
      (lostWhen) => {
        let lost = false;
        const { wakes, serviceLayer } = makeTestHarness({
          onInspect: (_pool, slot) => (lost ? unconfirmed(slot) : confirmedLive(slot)),
        });
        return Effect.gen(function* () {
          const { status, lose } = yield* openLost("flapping" as SlotPoolId);
          yield* startReconciler(Effect.succeed(Stream.fail(eventsUnreadable)));
          yield* TestClock.adjust("10 minutes");
          expect((yield* status).counts).toMatchObject({ live: 1 });
          lost = true;
          if (lostWhen === "its task says so") yield* lose;
          else yield* TestClock.adjust("1 minute");
          expect((yield* status).counts).toMatchObject({ unknown: 1 });
          yield* TestClock.adjust("27 minutes");
          expect((yield* status).counts).toMatchObject({ unknown: 1, quarantined: 0 });
          yield* TestClock.adjust("2 minutes");
          expect((yield* status).counts).toMatchObject({ unknown: 0, quarantined: 1 });
          expect(wakes.at(-1)?.kind).toBe("slot_quarantined");
        }).pipe(Effect.provide(serviceLayer));
      },
    );

    it.effect("gets all its looks again when it's lost again after it was found", () => {
      let lost = true;
      let looks = 0;
      const { serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => {
          looks += 1;
          return lost ? unconfirmed(slot) : confirmedLive(slot);
        },
      });
      return Effect.gen(function* () {
        const { pools, status, lose } = yield* openLost("found" as SlotPoolId);
        yield* lose;
        yield* TestClock.adjust("14 minutes");
        lost = false;
        yield* pools.recoverPools();
        expect((yield* status).counts).toMatchObject({ live: 1 });
        lost = true;
        yield* lose;
        looks = 0;
        yield* TestClock.adjust("30 seconds");
        expect(looks).toBe(1);
        yield* TestClock.adjust("27 minutes");
        expect((yield* status).counts).toMatchObject({ unknown: 1, quarantined: 0 });
        yield* TestClock.adjust("1 minute");
        expect((yield* status).counts).toMatchObject({ unknown: 0, quarantined: 1 });
        expect(looks).toBe(8);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("holds up others only until its first look", () => {
      const over = new Set<number>();
      const { launches, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) =>
          slot.slotIndex === 0
            ? unconfirmed(slot)
            : over.delete(slot.slotIndex)
              ? completed(slot)
              : confirmedLive(slot),
      });
      return Effect.gen(function* () {
        const { pools, status } = yield* openLost("held-up" as SlotPoolId, 3);
        // However often the events start again, nobody has looked for slot 0's leaf yet.
        over.add(1);
        yield* pools.recoverPools();
        yield* pools.recoverPools();
        expect((yield* status).counts).toMatchObject({ unknown: 1, live: 0, completed: 1 });
        expect(launches).toHaveLength(2);
        yield* TestClock.adjust("35 seconds");
        expect((yield* status).counts).toMatchObject({ unknown: 1, live: 2 });
        // A leaf that ended while no events came gets its successor at once.
        over.add(1);
        yield* pools.recoverPools();
        expect((yield* status).counts).toMatchObject({ unknown: 1, live: 2, completed: 2 });
        expect(launches).toHaveLength(5);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("isn't freed by an old release that arrives again after a restart", () => {
      const { launches, serviceLayer, afterRestart } = makeTestHarness();
      return Effect.gen(function* () {
        const poolId = "release-replayed" as SlotPoolId;
        const { pools, status, lose } = yield* openLost(poolId);
        yield* lose;
        yield* TestClock.adjust("1 hour");
        const release = {
          poolId,
          releaseQuarantined: true,
          slotIndex: 0,
          generation: 1,
          clientRequestId: "release-1",
        };
        yield* pools.setTarget(makeCallerScope(), release);
        yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 2, error: "Lost." });
        yield* TestClock.adjust("1 hour");
        yield* Effect.gen(function* () {
          const restarted = yield* SlotPoolService.SlotPoolService;
          expect(
            yield* restarted.setTarget(makeCallerScope(), release).pipe(Effect.result),
          ).toMatchObject({
            _tag: "Failure",
            failure: { message: expect.stringContaining("now holds generation 2, not 1") },
          });
        }).pipe(afterRestart);
        expect((yield* status).slots[0]).toMatchObject({ state: "QUARANTINED", generation: 2 });
        expect(launches).toHaveLength(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("isn't freed by a release that doesn't say which leaf was checked", () => {
      const { launches, wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const poolId = "release-any" as SlotPoolId;
        const { pools, status, lose } = yield* openLost(poolId);
        yield* lose;
        yield* TestClock.adjust("1 hour");
        for (const checked of [{}, { slotIndex: 0 }, { generation: 1 }]) {
          const release = { poolId, releaseQuarantined: true, ...checked };
          expect(
            yield* pools.setTarget(makeCallerScope(), release).pipe(Effect.result),
          ).toMatchObject({
            _tag: "Failure",
            failure: { message: expect.stringContaining("QUARANTINED now: slot 0 generation 1.") },
          });
        }
        expect((yield* status).counts).toMatchObject({ quarantined: 1 });
        expect(launches).toHaveLength(1);
        // The parent's message says how to do it.
        expect(SlotPoolLivePorts.wakeMessageForEvent(wakes.at(-1)!).text).toContain(
          `pool_set_target({ poolId: "${poolId}", releaseQuarantined: true, slotIndex: 0, generation: 1 })`,
        );
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("isn't freed by a repeated release for an earlier leaf", () => {
      const { launches, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "release-twice" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        const lose = (generation: number) =>
          pools
            .onSlotUnknown({ poolId, slotIndex: 0, generation, error: "Lost." })
            .pipe(Effect.andThen(TestClock.adjust("1 hour")));
        const release = (clientRequestId: string, generation: number) =>
          pools.setTarget(makeCallerScope(), {
            poolId,
            releaseQuarantined: true,
            slotIndex: 0,
            generation,
            clientRequestId,
          });
        yield* lose(1);
        expect((yield* release("first", 1)).slots[0]).toMatchObject({
          state: "LIVE",
          generation: 2,
        });
        yield* lose(2);
        // The first answer never arrived, so the parent sends the same request again.
        expect((yield* release("first", 1)).slots[0]).toMatchObject({
          state: "QUARANTINED",
          generation: 2,
        });
        expect(launches).toHaveLength(2);
        expect((yield* release("second", 2)).slots[0]).toMatchObject({
          state: "LIVE",
          generation: 3,
        });
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect.each(["UNKNOWN", "QUARANTINED"] as const)(
      "counts toward a lowered ceiling while it is %s",
      (state) => {
        const { launches, serviceLayer } = makeTestHarness();
        return Effect.gen(function* () {
          const pools = yield* SlotPoolService.SlotPoolService;
          const poolId = "lowered" as SlotPoolId;
          yield* pools.createPool(makeCallerScope(), {
            poolId,
            targetN: 2,
            ceilingC: 3,
            maxUnknown: 3,
            template: { task: "Work" },
          });
          yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
          if (state === "QUARANTINED") yield* TestClock.adjust("1 hour");
          yield* pools.setTarget(makeCallerScope(), { poolId, targetN: 1, ceilingC: 1 });
          for (const slotIndex of [1, 2]) {
            yield* pools.onSlotTaskTerminal({
              poolId,
              slotIndex,
              generation: 1,
              status: "completed",
            });
          }
          yield* TestClock.adjust("10 seconds");
          const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
          expect(status.slots.map((slot) => slot.state)).toEqual([state, "EMPTY", "EMPTY"]);
          expect(launches).toHaveLength(3);
        }).pipe(Effect.provide(serviceLayer));
      },
    );

    it.effect("lets a draining pool finish only once every slot is released", () => {
      const { serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "drain-released" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 2,
          ceilingC: 2,
          maxUnknown: 3,
          template: { task: "Work" },
        });
        for (const slotIndex of [0, 1]) {
          yield* pools.onSlotUnknown({ poolId, slotIndex, generation: 1, error: "Lost." });
        }
        yield* pools.drainPool(makeCallerScope(), { poolId });
        yield* TestClock.adjust("1 hour");
        const release = (slotIndex: number) =>
          pools.setTarget(makeCallerScope(), {
            poolId,
            slotIndex,
            generation: 1,
            releaseQuarantined: true,
          });
        expect((yield* release(0)).state).toBe("draining");
        expect((yield* release(1)).state).toBe("drained");
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("is unknown when its task ended before the launch returned, unconfirmed", () => {
      const { serviceLayer } = makeTestHarness({
        onReadEnding: () => ({ kind: "unconfirmed", error: "Cut short.", lastEvidenceAt: null }),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const created = yield* pools.createPool(makeCallerScope(), {
          poolId: "cut-short" as SlotPoolId,
          targetN: 1,
          ceilingC: 1,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        expect(created.slots[0]).toMatchObject({
          state: "UNKNOWN",
          taskId: "task-cut-short-s0-g1",
          lastError: "Cut short.",
        });
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect.each(["recovers", "stays unreadable"] as const)(
      "handles a leaf that ends during the eighth look when the saved task %s",
      (reading) => {
        const taskId = NodeId.make("task-found-last");
        const finished = Deferred.makeUnsafe<void>();
        let looks = 0;
        let reads = 0;
        const { launches, wakes, serviceLayer } = makeTestHarness({
          onLaunch: () => ({ kind: "unknown", error: "Lost the launch reply." }),
          onInspect: (_pool, slot) => {
            if (++looks < 8) return unconfirmed(slot);
            const running = confirmedLive({ ...slot, taskId });
            return Deferred.await(finished).pipe(Effect.as(running));
          },
          onReadEnding: () =>
            ++reads === 1 || reading === "stays unreadable" ? "unreadable" : ended("completed"),
        });
        return Effect.gen(function* () {
          const poolId = "found-last" as SlotPoolId;
          const { pools, status } = yield* openLost(poolId);
          yield* pools.drainPool(makeCallerScope(), { poolId });
          yield* TestClock.adjust("29 minutes");
          expect(looks).toBe(8);
          expect((yield* status).slots[0]).toMatchObject({ state: "UNKNOWN", taskId: null });
          // The completion event arrives before the look attaches the task to the slot.
          yield* pools.handleDomainEvent(
            taskUpdated({
              id: taskId,
              origin: "app_owned",
              status: "completed",
              result: "Done.",
            } as never),
          );
          yield* Deferred.succeed(finished, undefined);
          yield* TestClock.adjust("1 hour");
          if (reading === "recovers") {
            expect(yield* status).toMatchObject({
              state: "drained",
              counts: { live: 0, completed: 1, quarantined: 0 },
            });
            expect(wakes.at(-1)?.kind).toBe("pool_drained");
          } else {
            expect((yield* status).slots[0]).toMatchObject({ state: "QUARANTINED", taskId });
            expect(wakes.at(-1)?.kind).toBe("slot_quarantined");
          }
          expect(reads).toBeGreaterThan(1);
          expect(looks).toBe(8);
          expect(launches).toHaveLength(1);
        }).pipe(Effect.provide(serviceLayer));
      },
    );

    it.effect.each(["a look", "a restart"] as const)(
      "is looked at again when %s finds it running but can't read whether it ended since",
      (finder) => {
        let lost = true;
        let readable = true;
        const { launches, wakes, serviceLayer } = makeTestHarness({
          onReadEnding: () => (readable ? { kind: "open" } : "unreadable"),
          onInspect: (_pool, slot) => (lost ? unconfirmed(slot) : confirmedLive(slot)),
        });
        return Effect.gen(function* () {
          const { pools, status, lose } = yield* openLost("half-read" as SlotPoolId);
          yield* lose;
          lost = false;
          readable = false;
          if (finder === "a restart") yield* pools.recoverPools();
          yield* TestClock.adjust("30 seconds");
          expect(yield* status).toMatchObject({ state: "active", counts: { live: 1, unknown: 0 } });
          // It ended during that look, and the event that said so found no slot to free.
          lost = true;
          readable = true;
          yield* TestClock.adjust("1 minute");
          expect(yield* status).toMatchObject({ counts: { live: 0, unknown: 1 } });
          expect(launches).toHaveLength(1);
          expect(wakes.map(({ kind }) => kind)).toEqual(["slot_unknown", "slot_unknown"]);
        }).pipe(Effect.provide(serviceLayer));
      },
    );
  });

  // The pool isn't told which endings to expect while a launch is open, so it reads the saved task.
  it.effect("refills after its only leaf ends before the launch returns", () => {
    const launched = Deferred.makeUnsafe<void>();
    const { launches, serviceLayer } = makeTestHarness({
      whileLaunching: Deferred.await(launched),
      onReadEnding: (taskId) =>
        taskId === "task-early-s0-g1" ? ended("completed") : { kind: "open" },
    });
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      const poolId = "early" as SlotPoolId;
      const creating = yield* pools
        .createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          template: { task: "Work" },
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const finished = (id: string) =>
        pools.handleDomainEvent(
          taskUpdated({ id, origin: "app_owned", status: "completed", result: "Done." } as never),
        );
      yield* Effect.forEach(Array.from({ length: 500 }), (_, i) => finished(`unrelated-${i}`));
      yield* finished("task-early-s0-g1");
      yield* Deferred.succeed(launched, undefined);
      expect((yield* Fiber.join(creating)).counts).toMatchObject({ completed: 1, live: 0 });
      yield* TestClock.adjust("5 seconds");
      const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
      expect(status.counts).toMatchObject({ completed: 1, live: 1 });
      expect(launches).toHaveLength(2);
    }).pipe(Effect.provide(serviceLayer));
  });

  it.effect("keeps a leaf, and fills the other slots, when the caller hangs up halfway", () => {
    const launching = Deferred.makeUnsafe<void>();
    const launched = Deferred.makeUnsafe<void>();
    const { launches, serviceLayer } = makeTestHarness({
      whileLaunching: Deferred.succeed(launching, undefined).pipe(
        Effect.andThen(Deferred.await(launched)),
      ),
    });
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      const poolId = "hung-up" as SlotPoolId;
      const creating = yield* pools
        .createPool(makeCallerScope(), {
          poolId,
          targetN: 2,
          ceilingC: 2,
          template: { task: "Work" },
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(launching);
      const hangingUp = yield* Fiber.interrupt(creating).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(launched, undefined);
      yield* Fiber.join(hangingUp);
      const status = pools.getPoolStatus(makeCallerScope(), { poolId });
      expect((yield* status).slots[0]).toMatchObject({
        state: "LIVE",
        taskId: "task-hung-up-s0-g1",
      });
      yield* TestClock.adjust("5 seconds");
      expect((yield* status).counts).toMatchObject({ live: 2, launching: 0 });
      expect(launches).toHaveLength(2);

      yield* pools.handleDomainEvent(
        taskUpdated({
          id: "task-hung-up-s0-g1",
          origin: "app_owned",
          status: "completed",
          result: "Done.",
        } as never),
      );
      expect((yield* status).counts).toMatchObject({ completed: 1, live: 2 });
    }).pipe(Effect.provide(serviceLayer));
  });

  it.effect("fills a saved pool when its first call was cut off and is sent again", () => {
    const { launches, serviceLayer } = makeTestHarness();
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      const store = yield* SlotPoolStore.SlotPoolStore;
      const poolId = "sent-again" as SlotPoolId;
      yield* store.createPool({
        poolId,
        parentThreadId: PARENT_THREAD_ID,
        parentRunId: PARENT_RUN_ID,
        parentNodeId: PARENT_NODE_ID,
        parentProviderInstanceId: PROVIDER_INSTANCE_ID,
        parentProviderSessionId: "session-1",
        parentEnvironmentId: ENVIRONMENT_ID,
        createClientRequestId: "again",
        targetN: 2,
        ceilingC: 2,
        maxUnknown: 2,
        circuitBreakerThreshold: 3,
        storedTemplate: { template: { task: "Work" } },
        now: FIXED_ISO,
      });
      const again = pools.createPool(makeCallerScope(), {
        clientRequestId: "again",
        targetN: 2,
        template: { task: "Work" },
      });
      for (let i = 0; i < 2; i += 1) {
        expect(yield* again).toMatchObject({ poolId, counts: { live: 2 } });
      }
      expect(launches).toHaveLength(2);
    }).pipe(Effect.provide(serviceLayer));
  });

  describe("when a save fails", () => {
    const failSaves = (of: string) =>
      SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`CREATE TRIGGER fail_saves BEFORE UPDATE ON jones_slot_pool_slots
            WHEN NEW.state = ${sql.literal(`'${of}'`)}
            BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
        ),
      );
    const savesWork = SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`DROP TRIGGER fail_saves`),
    );
    const open = (poolId: SlotPoolId) =>
      Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        return {
          pools,
          status: pools.getPoolStatus(makeCallerScope(), { poolId }),
        };
      });

    it.effect("looks again for a leaf whose ending could not be saved", () => {
      const { launches, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => ({
          kind: "terminal",
          taskId: slot.taskId,
          childThreadId: slot.childThreadId,
          childRunId: slot.childRunId,
          status: "completed",
          error: null,
          lastEvidenceAt: FIXED_ISO,
        }),
      });
      return Effect.gen(function* () {
        const poolId = "unsaved-ending" as SlotPoolId;
        const { pools, status } = yield* open(poolId);
        yield* failSaves("EMPTY");
        yield* pools.onSlotTaskTerminal({
          poolId,
          slotIndex: 0,
          generation: 1,
          status: "completed",
        });
        yield* TestClock.adjust("30 seconds");
        expect((yield* status).counts).toMatchObject({ completed: 0, live: 1 });
        yield* savesWork;
        yield* TestClock.adjust("2 minutes");
        expect((yield* status).counts).toMatchObject({ completed: 1, live: 1 });
        expect(launches).toHaveLength(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("still drains when the ending of a quarantined leaf couldn't be saved", () => {
      const { launches, wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const poolId = "unsaved-late-ending" as SlotPoolId;
        const { pools, status } = yield* open(poolId);
        yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
        yield* pools.drainPool(makeCallerScope(), { poolId });
        yield* TestClock.adjust("1 hour");
        expect((yield* status).counts).toMatchObject({ quarantined: 1 });
        yield* failSaves("EMPTY");
        yield* pools.handleDomainEvent(
          taskUpdated({
            id: `task-${poolId}-s0-g1`,
            origin: "app_owned",
            status: "completed",
            result: "Done.",
          } as never),
        );
        yield* TestClock.adjust("30 seconds");
        expect(yield* status).toMatchObject({ state: "draining", counts: { quarantined: 1 } });
        yield* savesWork;
        yield* TestClock.adjust("1 minute");
        expect(yield* status).toMatchObject({
          state: "drained",
          counts: { quarantined: 0, completed: 1 },
        });
        expect(wakes.at(-1)?.kind).toBe("pool_drained");
        expect(launches).toHaveLength(1);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("still fences, and tells, a leaf that could not be marked unknown", () => {
      const { wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const poolId = "unsaved-unknown" as SlotPoolId;
        const { pools, status } = yield* open(poolId);
        yield* failSaves("UNKNOWN");
        yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
        yield* savesWork;
        yield* TestClock.adjust("30 seconds");
        expect((yield* status).counts).toMatchObject({ unknown: 1, live: 0 });
        expect(wakes.map(({ kind }) => kind)).toEqual(["slot_unknown"]);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("hands a leaf to a person once it can be saved", () => {
      const { wakes, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const poolId = "unsaved-quarantine" as SlotPoolId;
        const { pools, status } = yield* open(poolId);
        yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
        yield* failSaves("QUARANTINED");
        yield* TestClock.adjust("1 hour");
        expect((yield* status).counts).toMatchObject({ unknown: 1, quarantined: 0 });
        yield* savesWork;
        yield* TestClock.adjust("5 minutes");
        expect((yield* status).counts).toMatchObject({ unknown: 0, quarantined: 1 });
        expect(wakes.at(-1)?.kind).toBe("slot_quarantined");
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("doesn't hand over a leaf at once that was found in between and lost again", () => {
      let lost = true;
      const { serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => (lost ? unconfirmed(slot) : confirmedLive(slot)),
      });
      return Effect.gen(function* () {
        const poolId = "unsaved-then-found" as SlotPoolId;
        const { pools, status } = yield* open(poolId);
        const lose = pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
        yield* lose;
        yield* failSaves("QUARANTINED");
        yield* TestClock.adjust("30 minutes");
        lost = false;
        yield* pools.recoverPools();
        expect((yield* status).counts).toMatchObject({ live: 1 });
        lost = true;
        yield* lose;
        yield* savesWork;
        yield* TestClock.adjust("28 minutes");
        expect((yield* status).counts).toMatchObject({ unknown: 1, quarantined: 0 });
        yield* TestClock.adjust("1 minute");
        expect((yield* status).counts).toMatchObject({ unknown: 0, quarantined: 1 });
      }).pipe(Effect.provide(serviceLayer));
    });
  });

  describe("when the store fails for a moment", () => {
    const run = (statement: string) =>
      SqlClient.SqlClient.pipe(Effect.flatMap((sql) => sql`${sql.literal(statement)}`));
    // One failure stops every call. The other lets the pool be read, but not its slots be saved.
    const failures = {
      "reads fail": {
        start: run("ALTER TABLE jones_slot_pools RENAME TO away"),
        end: run("ALTER TABLE away RENAME TO jones_slot_pools"),
      },
      "saves fail": {
        start: run(`CREATE TRIGGER fail_saves BEFORE UPDATE ON jones_slot_pool_slots
          BEGIN SELECT RAISE(ABORT, 'disk full'); END`),
        end: run("DROP TRIGGER fail_saves"),
      },
    } as const;
    const open = Effect.fnUntraced(function* (poolId: SlotPoolId) {
      const pools = yield* SlotPoolService.SlotPoolService;
      yield* pools.createPool(makeCallerScope(), {
        poolId,
        targetN: 1,
        ceilingC: 1,
        maxUnknown: 2,
        template: { task: "Work" },
      });
      return { pools, status: pools.getPoolStatus(makeCallerScope(), { poolId }) };
    });
    const during = <R>(failure: keyof typeof failures, work: Effect.Effect<void, never, R>) =>
      failures[failure].start.pipe(Effect.andThen(work), Effect.andThen(failures[failure].end));

    it.effect.each(["reads fail", "saves fail"] as const)(
      "still frees the slot of a leaf that ended while the server was down (%s)",
      (failure) => {
        const { launches, serviceLayer } = makeTestHarness({
          onInspect: (_pool, slot) =>
            slot.generation === 1
              ? {
                  kind: "terminal",
                  taskId: slot.taskId,
                  childThreadId: slot.childThreadId,
                  childRunId: slot.childRunId,
                  status: "completed",
                  error: null,
                  lastEvidenceAt: FIXED_ISO,
                }
              : confirmedLive(slot),
        });
        return Effect.gen(function* () {
          const { pools, status } = yield* open("late-recovery" as SlotPoolId);
          yield* during(failure, pools.recoverPools());
          expect((yield* status).counts).toMatchObject({ completed: 0, live: 1 });
          yield* TestClock.adjust("5 seconds");
          expect((yield* status).counts).toMatchObject({ completed: 1, live: 1 });
          expect(launches).toHaveLength(2);
        }).pipe(Effect.provide(serviceLayer));
      },
    );

    it.effect.each([
      ["its first read of the events fails", Effect.fail(eventsUnreadable)],
      ["the event stream breaks", Effect.succeed(Stream.fail(eventsUnreadable))],
    ] as const)("hears that leaves ended after %s", ([, broken]) => {
      const { launches, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) =>
          slot.generation === 1
            ? {
                kind: "terminal",
                taskId: slot.taskId,
                childThreadId: slot.childThreadId,
                childRunId: slot.childRunId,
                status: "completed",
                error: null,
                lastEvidenceAt: FIXED_ISO,
              }
            : confirmedLive(slot),
      });
      return Effect.gen(function* () {
        const { status } = yield* open("deaf" as SlotPoolId);
        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const scope = yield* Effect.scope;
        let reads = 0;
        yield* startReconciler(
          Effect.suspend((): DomainEvents =>
            // The read at startup is broken, and so is the next one.
            ++reads < 3
              ? broken
              : PubSub.subscribe(events).pipe(
                  Effect.provideService(Scope.Scope, scope),
                  Effect.map(Stream.fromSubscription),
                ),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        expect((yield* status).counts).toMatchObject({ completed: 1, live: 1 });
        const second = taskUpdated({
          id: "task-deaf-s0-g2",
          origin: "app_owned",
          status: "completed",
          result: "Done.",
        } as never);
        yield* PubSub.publish(events, second);
        yield* TestClock.adjust("1 second");
        expect((yield* status).counts).toMatchObject({ completed: 2, live: 1 });
        expect(launches).toHaveLength(3);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect.each([
      { leaf: "is still running", state: "draining" },
      { leaf: "ended as well", state: "drained" },
    ])("stops a pool whose parent was archived meanwhile and whose leaf $leaf", (expected) => {
      let archived = false;
      const { launches, serviceLayer } = makeTestHarness({
        isParentStopped: Effect.sync(() => archived),
        onInspect: (_pool, slot) =>
          archived && expected.state === "drained" ? completed(slot) : confirmedLive(slot),
      });
      return Effect.gen(function* () {
        const { status } = yield* open("orphaned" as SlotPoolId);
        let reads = 0;
        yield* startReconciler(
          Effect.sync(() => (++reads === 1 ? Stream.fail(eventsUnreadable) : Stream.never)),
        );
        yield* TestClock.adjust("500 millis");
        expect((yield* status).state).toBe("active");
        // No stream is running now, so nothing ever tells the pool about this.
        archived = true;
        yield* TestClock.adjust("1 second");
        expect(reads).toBe(2);
        expect((yield* status).state).toBe(expected.state);
        yield* TestClock.adjust("1 hour");
        expect(launches).toHaveLength(1);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect.each([
      { archived: true, state: "drained", leaves: 1 },
      { archived: false, state: "active", leaves: 2 },
    ])("starts no leaf until it can read whether the parent is archived ($archived)", (parent) => {
      let readable = false;
      const { launches, serviceLayer } = makeTestHarness({
        isParentStopped: Effect.suspend(() =>
          readable
            ? Effect.succeed(parent.archived)
            : Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "disk full" }),
              ),
        ),
        onInspect: (_pool, slot) => (slot.generation === 1 ? completed(slot) : confirmedLive(slot)),
      });
      return Effect.gen(function* () {
        const { pools, status } = yield* open("unread-parent" as SlotPoolId);
        yield* pools.recoverPools();
        expect(yield* status).toMatchObject({ state: "active", counts: { completed: 1 } });
        expect(launches).toHaveLength(1);
        readable = true;
        yield* TestClock.adjust("5 seconds");
        expect((yield* status).state).toBe(parent.state);
        expect(launches).toHaveLength(parent.leaves);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("still hears that a leaf ended", () => {
      const { launches, serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const { pools, status } = yield* open("late-ending" as SlotPoolId);
        const completed = taskUpdated({
          id: "task-late-ending-s0-g1",
          origin: "app_owned",
          status: "completed",
          result: "Done.",
        } as never);
        yield* during("reads fail", pools.handleDomainEvent(completed));
        expect((yield* status).counts).toMatchObject({ completed: 0, live: 1 });
        yield* TestClock.adjust("5 seconds");
        expect((yield* status).counts).toMatchObject({ completed: 1, live: 1 });
        expect(launches).toHaveLength(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("still stops the pools of a parent that was archived", () => {
      const { serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const { pools, status } = yield* open("late-stop" as SlotPoolId);
        yield* during("reads fail", pools.onParentThreadStopped(PARENT_THREAD_ID, FIXED_ISO));
        expect((yield* status).state).toBe("active");
        yield* TestClock.adjust("5 seconds");
        expect((yield* status).state).toBe("draining");
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("doesn't stop a pool that the parent started after it was unarchived", () => {
      const { serviceLayer } = makeTestHarness();
      return Effect.gen(function* () {
        const { pools, status } = yield* open("before-archive" as SlotPoolId);
        yield* TestClock.adjust("1 minute");
        const archived: OrchestrationV2DomainEvent = {
          id: EventId.make("evt-archived"),
          type: "thread.archived",
          threadId: PARENT_THREAD_ID,
          occurredAt: yield* DateTime.now,
          payload: { id: PARENT_THREAD_ID } as never,
        };
        // The first two tries fail. By the third, the parent is back at work.
        yield* during(
          "reads fail",
          pools.handleDomainEvent(archived).pipe(Effect.andThen(TestClock.adjust("10 seconds"))),
        );
        const later = yield* open("after-unarchive" as SlotPoolId);
        yield* TestClock.adjust("2 minutes");
        expect((yield* status).state).toBe("draining");
        expect((yield* later.status).state).toBe("active");
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect.each(["reads fail", "saves fail"] as const)(
      "still refills an empty slot (%s)",
      (failure) => {
        let refusals = 1;
        const { launches, serviceLayer } = makeTestHarness({
          onLaunch: ({ generation }) =>
            refusals-- > 0
              ? { kind: "failed", error: "Busy." }
              : {
                  kind: "accepted",
                  taskId: NodeId.make(`task-late-refill-g${generation}`),
                  childThreadId: null,
                  childRunId: null,
                  liveness: "active",
                  lastEvidenceAt: FIXED_ISO,
                },
        });
        return Effect.gen(function* () {
          const { status } = yield* open("late-refill" as SlotPoolId);
          yield* during(failure, TestClock.adjust("5 seconds"));
          expect((yield* status).counts).toMatchObject({ failed: 1, vacant: 1 });
          yield* TestClock.adjust("5 seconds");
          expect((yield* status).counts).toMatchObject({ live: 1, vacant: 0 });
          expect(launches).toHaveLength(2);
        }).pipe(Effect.provide(serviceLayer));
      },
    );

    it.effect("looks for a leaf that was started but couldn't be saved in its slot", () => {
      const { launches, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => ({
          ...confirmedLive(slot),
          taskId: NodeId.make("task-found"),
        }),
      });
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER fail_live BEFORE UPDATE ON jones_slot_pool_slots
          WHEN NEW.state = 'LIVE' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "unsaved-launch" as SlotPoolId;
        const created = yield* pools
          .createPool(makeCallerScope(), {
            poolId,
            targetN: 1,
            ceilingC: 1,
            template: { task: "Work" },
          })
          .pipe(Effect.result);
        expect(created._tag).toBe("Failure");
        yield* sql`DROP TRIGGER fail_live`;
        yield* TestClock.adjust("30 seconds");
        const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
        expect(status.slots[0]).toMatchObject({
          state: "LIVE",
          generation: 1,
          taskId: "task-found",
        });
        expect(launches).toHaveLength(1);
      }).pipe(Effect.provide(serviceLayer));
    });
  });

  it.effect("pauses, and says why, when every launch is refused", () => {
    const { launches, wakes, serviceLayer } = makeTestHarness({
      onLaunch: () => ({ kind: "failed", error: "No agent is available." }),
    });
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      const poolId = "refused" as SlotPoolId;
      yield* pools.createPool(makeCallerScope(), {
        poolId,
        targetN: 1,
        ceilingC: 1,
        circuitBreakerThreshold: 3,
        template: { task: "Work" },
      });
      yield* TestClock.adjust("1 hour");
      const status = yield* pools.getPoolStatus(makeCallerScope(), { poolId });
      expect(status.state).toBe("paused_breaker");
      expect(status.breakerReason).toContain("No agent is available.");
      expect(launches).toHaveLength(3);
      expect(wakes.at(-1)?.kind).toBe("breaker_tripped");
    }).pipe(Effect.provide(serviceLayer));
  });

  describe("leaves on a linked computer", () => {
    // The task reads failed here while the computer still has to stop its agent.
    it.effect.each(["an event", "a restart", "the end of its launch"] as const)(
      "keep their slot until that computer confirms the stop, seen through %s",
      (seenThrough) => {
        const pool = makeRemotePool();
        const failed = (stoppedThere: boolean) => ({
          status: "failed" as const,
          result: "This computer can't be followed.",
          remoteChild: { ...pool.running.remoteChild, stoppedThere },
        });
        return Effect.gen(function* () {
          const pools = yield* SlotPoolService.SlotPoolService;
          if (seenThrough === "the end of its launch") pool.state.launchesAs = failed(false);
          yield* pool.open;
          if (seenThrough === "an event") yield* pool.leafChanges(failed(false));
          if (seenThrough === "a restart") {
            pool.state.leaf = failed(false);
            yield* pools.recoverPools();
          }
          pool.state.lookup = {
            ...pool.state.lookup,
            localTask: { taskId: pool.taskId, terminalStatus: "failed" },
            stopDuty: "owed",
          };
          yield* TestClock.adjust("10 minutes");
          expect(yield* pool.slot).toMatchObject({ state: "UNKNOWN", generation: 1 });
          expect(pool.requests).toHaveLength(1);

          yield* pool.leafChanges(failed(true));
          expect(pool.requests).toHaveLength(2);
          expect((yield* pool.slot).generation).toBe(2);
        }).pipe(Effect.provide(pool.layer));
      },
    );

    // The follower gave up: "failed repeatedly, so it may still run there".
    it.effect("keep their slot when they failed here but may still run there", () => {
      const pool = makeRemotePool();
      const failed = {
        status: "failed" as const,
        result: "Following the thread failed repeatedly, so it may still run there.",
        remoteChild: pool.running.remoteChild,
      };
      return Effect.gen(function* () {
        yield* pool.open;
        yield* pool.leafChanges(failed);
        pool.state.lookup = {
          ...pool.state.lookup,
          localTask: { taskId: pool.taskId, terminalStatus: "failed" },
        };
        yield* TestClock.adjust("10 minutes");
        expect(yield* pool.slot).toMatchObject({ state: "UNKNOWN", generation: 1 });
        expect(pool.requests).toHaveLength(1);
        // Cancelling the task stops it there.
        yield* pool.leafChanges({
          ...failed,
          remoteChild: { ...failed.remoteChild, stoppedThere: true },
        });
        expect((yield* pool.slot).generation).toBe(2);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("free their slot at once when that computer refused to start them", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        yield* pool.open;
        yield* pool.leafChanges({ status: "failed", result: "Remote admission denied." });
        expect((yield* pool.slot).generation).toBe(2);
        expect(pool.wakes.map(({ kind }) => kind)).toEqual(["slot_failed"]);
      }).pipe(Effect.provide(pool.layer));
    });

    // Three. The request is saved before anything is sent, so without one nothing was.
    it.effect("free their slot at once when that computer was asleep at the launch", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        pool.state.refusal = new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Laptop can't be reached.",
        });
        pool.state.lookup = { ...pool.state.lookup, launchSaved: false };
        yield* pool.open;
        expect(yield* pool.status).toMatchObject({
          counts: { failed: 1, vacant: 1 },
          slots: [{ lastError: "Laptop can't be reached." }],
        });
        pool.state.refusal = undefined;
        yield* TestClock.adjust("5 seconds");
        expect(yield* pool.slot).toMatchObject({ state: "LAUNCHING", generation: 2 });
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect.each([
      { parentReadable: true, state: "EMPTY" },
      { parentReadable: false, state: "UNKNOWN" },
    ] as const)(
      "are $state when a look finds no saved launch and the parent's tasks readable: $parentReadable",
      ({ parentReadable, state }) => {
        const pool = makeRemotePool();
        return Effect.gen(function* () {
          const pools = yield* SlotPoolService.SlotPoolService;
          pool.state.refusal = new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Timed out.",
          });
          yield* pool.open;
          expect((yield* pool.slot).state).toBe("UNKNOWN");
          yield* pools.drainPool(makeCallerScope(), { poolId: REMOTE_POOL_ID });
          pool.state.lookup = { ...pool.state.lookup, launchSaved: false };
          pool.state.parentReadable = parentReadable;
          yield* TestClock.adjust("30 seconds");
          expect((yield* pool.slot).state).toBe(state);
        }).pipe(Effect.provide(pool.layer));
      },
    );

    it.effect(
      "stay fenced when cancelled here, until the lookup says nothing is left to stop",
      () => {
        const pool = makeRemotePool();
        return Effect.gen(function* () {
          yield* pool.open;
          // Cancelled before that computer said which thread it started, so no stop is ever reported.
          yield* pool.leafChanges({ status: "cancelled", result: "Cancelled." });
          expect((yield* pool.slot).state).toBe("UNKNOWN");
          pool.state.lookup = {
            ...pool.state.lookup,
            localTask: { taskId: pool.taskId, terminalStatus: "cancelled" },
            stopDuty: "none",
          };
          yield* TestClock.adjust("30 seconds");
          expect((yield* pool.slot).state).toBe("EMPTY");
          yield* TestClock.adjust("5 seconds");
          expect(yield* pool.slot).toMatchObject({ state: "LAUNCHING", generation: 2 });
        }).pipe(Effect.provide(pool.layer));
      },
    );

    it.effect("keep the task ID a look finds, so their ending frees the slot", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        pool.state.refusal = new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Timed out.",
        });
        yield* pool.open;
        expect(yield* pool.slot).toMatchObject({ state: "UNKNOWN", taskId: null });

        pool.state.leaf = pool.running;
        pool.state.runStatus = Effect.succeed(null);
        pool.state.lookup = {
          ...pool.state.lookup,
          localTask: { taskId: pool.taskId, terminalStatus: null },
        };
        yield* TestClock.adjust("30 seconds");
        expect(yield* pool.slot).toMatchObject({ state: "UNKNOWN", taskId: pool.taskId });
        expect(pool.lookups[0]).toBe("slot-pool:remote pool:remote:slot:0:gen:1");
        expect(pool.requests).toHaveLength(1);

        yield* pool.leafChanges({ ...pool.running, status: "completed", result: "Done." });
        expect((yield* pool.status).counts.completed).toBe(1);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("free their slot when they end just before a look attaches their task", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        pool.state.refusal = new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Timed out.",
        });
        yield* pool.open;
        pool.state.refusal = undefined;
        pool.state.leaf = pool.running;
        pool.state.lookup = {
          ...pool.state.lookup,
          localTask: { taskId: pool.taskId, terminalStatus: null },
        };
        const services = yield* Effect.context<SlotPoolService.SlotPoolService>();
        pool.state.runStatus = pool
          .leafChanges({ ...pool.running, status: "completed", result: "Done." })
          .pipe(Effect.as("running" as const), Effect.provideContext(services));
        yield* TestClock.adjust("30 seconds");
        expect(yield* pool.status).toMatchObject({ counts: { completed: 1, vacant: 1 } });
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect.each([
      { endedHow: "were cancelled here", leaf: { status: "cancelled", result: "Cancelled." } },
      {
        endedHow: "could no longer be followed",
        leaf: { status: "failed", result: "It may still run there." },
      },
    ] as const)("keep their slot fenced when they $endedHow during a look", ({ leaf }) => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        yield* pool.open;
        yield* pools.onSlotUnknown({
          poolId: REMOTE_POOL_ID,
          slotIndex: 0,
          generation: 1,
          error: "Lost.",
        });
        const services = yield* Effect.context<SlotPoolService.SlotPoolService>();
        // That computer still answers "running", because nobody has confirmed a stop there.
        pool.state.runStatus = pool
          .leafChanges({ ...pool.running, ...leaf })
          .pipe(Effect.as("running" as const), Effect.provideContext(services));
        yield* TestClock.adjust("30 seconds");
        expect((yield* pool.slot).state).toBe("UNKNOWN");
        yield* TestClock.adjust("1 hour");
        expect(yield* pool.slot).toMatchObject({ state: "QUARANTINED", generation: 1 });
        expect(pool.wakes.map(({ kind }) => kind)).toEqual(["slot_unknown", "slot_quarantined"]);
        expect(pool.requests).toHaveLength(1);
      }).pipe(Effect.provide(pool.layer));
    });

    // A single slot, whose loss pauses the pool, and one that leaves room for a stand-in.
    it.effect.each([
      { targetN: 1, ceilingC: 1, maxUnknown: 1 },
      { targetN: 1, ceilingC: 2, maxUnknown: 1 },
    ])("keep their slot and pool going when one read after the launch fails (%o)", (limits) => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        pool.state.parentReadable = false;
        yield* pool.openWith(limits);
        expect(yield* pool.status).toMatchObject({
          state: "active",
          counts: { unknown: 0 },
          slots: Array.from({ length: limits.ceilingC }, (_, index) =>
            index === 0 ? { taskId: pool.taskId, generation: 1 } : {},
          ),
        });
        pool.state.parentReadable = true;
        yield* TestClock.adjust("30 seconds");
        expect(yield* pool.status).toMatchObject({ state: "active", counts: { live: 1 } });
        expect(pool.requests).toHaveLength(1);
        yield* pool.leafChanges({ ...pool.running, status: "completed", result: "Done." });
        yield* TestClock.adjust("5 seconds");
        expect(yield* pool.status).toMatchObject({ state: "active", counts: { completed: 1 } });
        expect(pool.requests).toHaveLength(2);
        expect(pool.wakes).toEqual([]);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("pause the pool at the first look when they still can't be read then", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        pool.state.parentReadable = false;
        yield* pool.openWith({ maxUnknown: 1 });
        yield* TestClock.adjust("29 seconds");
        expect((yield* pool.status).state).toBe("active");
        yield* TestClock.adjust("1 second");
        expect(yield* pool.status).toMatchObject({
          state: "paused_breaker",
          counts: { unknown: 1 },
        });
        expect(pool.wakes.map(({ kind }) => kind)).toEqual(["slot_unknown", "breaker_tripped"]);
        expect(pool.requests).toHaveLength(1);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("free their slot when that computer never started them", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        pool.state.refusal = new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Timed out.",
        });
        yield* pool.open;
        yield* pools.drainPool(makeCallerScope(), { poolId: REMOTE_POOL_ID });
        pool.state.lookup = {
          ...pool.state.lookup,
          outcome: "known_no_effect",
          stopDuty: "none",
        };
        yield* TestClock.adjust("30 seconds");
        expect(yield* pool.status).toMatchObject({ state: "drained", counts: { failed: 1 } });
        expect(pool.requests).toHaveLength(1);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("wait for a person when nothing can settle them, and can still be released", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        pool.state.refusal = new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Timed out.",
        });
        yield* pool.open;
        yield* pools.drainPool(makeCallerScope(), { poolId: REMOTE_POOL_ID });
        yield* TestClock.adjust("1 hour");
        expect(yield* pool.status).toMatchObject({
          state: "draining",
          counts: { unknown: 0, quarantined: 1 },
        });
        expect(pool.wakes.map(({ kind }) => kind)).toEqual(["slot_unknown", "slot_quarantined"]);
        const looks = pool.lookups.length;
        // One at the launch, then eight looks.
        expect(looks).toBe(9);
        yield* TestClock.adjust("1 day");
        expect(pool.lookups).toHaveLength(looks);

        const resized = yield* pools
          .setTarget(makeCallerScope(), {
            poolId: REMOTE_POOL_ID,
            targetN: 1,
            releaseQuarantined: true,
            slotIndex: 0,
            generation: 1,
          })
          .pipe(Effect.result);
        expect(resized._tag).toBe("Failure");
        const released = yield* pools.setTarget(makeCallerScope(), {
          poolId: REMOTE_POOL_ID,
          releaseQuarantined: true,
          slotIndex: 0,
          generation: 1,
        });
        expect(released).toMatchObject({ state: "drained", counts: { quarantined: 0 } });
        expect(pool.requests).toHaveLength(1);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect("settle a quarantined slot by themselves if they end after all", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        yield* pool.open;
        pool.state.runStatus = Effect.succeed(null);
        yield* pools.recoverPools();
        yield* TestClock.adjust("1 hour");
        expect((yield* pool.slot).state).toBe("QUARANTINED");
        // It may still be running, so nothing takes its place.
        expect(pool.requests).toHaveLength(1);
        yield* pool.leafChanges({ ...pool.running, status: "completed", result: "Done." });
        expect((yield* pool.slot).generation).toBe(2);
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect.each(["archivedAt", "deletedAt"] as const)(
      "get no successor after a restart when the parent has its %s",
      (when) => {
        const pool = makeRemotePool();
        return Effect.gen(function* () {
          const pools = yield* SlotPoolService.SlotPoolService;
          yield* pool.open;
          yield* pools.recoverPools();
          expect((yield* pool.status).state).toBe("active");
          pool.state.parent = {
            ...pool.state.parent,
            [when]: DateTime.makeUnsafe(FIXED_EPOCH_MS),
          };
          yield* pools.recoverPools();
          expect((yield* pool.status).state).toBe("draining");
          yield* pool.leafChanges({ ...pool.running, status: "completed", result: "Done." });
          expect((yield* pool.status).state).toBe("drained");
          expect(pool.requests).toHaveLength(1);
        }).pipe(Effect.provide(pool.layer));
      },
    );

    it.effect("aren't unknown while they wait for approval there", () => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        pool.state.launchesAs = { status: "waiting", result: null };
        pool.state.waitsFor = "admission";
        yield* pool.open;
        yield* pools.recoverPools();
        expect((yield* pool.slot).state).toBe("LAUNCHING");
      }).pipe(Effect.provide(pool.layer));
    });

    it.effect.each([
      { code: "parent_not_active", saved: false, taskId: undefined, state: "EMPTY" },
      { code: "provider_unavailable", saved: false, taskId: undefined, state: "EMPTY" },
      { code: "orchestration_error", saved: undefined, taskId: undefined, state: "UNKNOWN" },
      { code: "invalid_request", saved: undefined, taskId: "task-remote-1", state: "UNKNOWN" },
    ] as const)("read a launch refused with $code (task $taskId) as $state", (refused) => {
      const pool = makeRemotePool();
      return Effect.gen(function* () {
        if (refused.saved === false) {
          pool.state.lookup = { ...pool.state.lookup, launchSaved: false };
        }
        pool.state.refusal = new OrchestratorMcpFailure({
          code: refused.code,
          message: "Refused.",
          ...(refused.taskId === undefined
            ? {}
            : {
                delegationLookup: {
                  clientRequestId: "pool:remote:slot:0:gen:1",
                  environmentId: REMOTE_ENVIRONMENT_ID,
                  taskId: NodeId.make(refused.taskId),
                },
              }),
        });
        yield* pool.open;
        expect(yield* pool.slot).toMatchObject({
          state: refused.state,
          taskId: refused.taskId ?? null,
          lastError: refused.taskId === undefined ? "Refused." : expect.any(String),
        });
      }).pipe(Effect.provide(pool.layer));
    });
  });

  describe("what the lookup knows about a linked launch", () => {
    const scope = makeCallerScope() as McpThreadInvocationScope;
    const input = { environmentId: REMOTE_ENVIRONMENT_ID, clientRequestId: "launch-1" };
    const commandId = CommandId.make("command:launch-1");
    const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
    const lookupWith = (
      store: Pick<Effect.Success<typeof makeIntentStore>, "lookupSnapshot">,
      task?: unknown,
    ) =>
      makeOriginLookup(
        store,
        () => Effect.succeedNone,
        () => Effect.succeed({ subagents: task === undefined ? [] : [task] } as never),
        { call: () => Effect.die("This must not ask the other computer.") },
      ).lookup(scope, input);

    it.effect("says that none was saved only when the table was read", () =>
      Effect.gen(function* () {
        const store = yield* makeIntentStore;
        expect(yield* lookupWith(store)).toMatchObject({ outcome: "unknown", launchSaved: false });
        const sql = yield* SqlClient.SqlClient;
        const launchKey = delegateLaunchKey(PARENT_THREAD_ID, input.clientRequestId);
        // A row it can't use still means that something may have been sent.
        yield* sql`INSERT INTO jones_remote_delegation_intents
          (command_id, request_json, envelope_json, status, created_at)
          VALUES (${commandId}, '{}', json_object(
            'request', json_object('parentThreadId', ${PARENT_THREAD_ID}),
            'launch', json_object('clientRequestId', ${launchKey})
          ), 'pending', ${FIXED_ISO})`;
        expect(yield* lookupWith(store)).not.toHaveProperty("launchSaved");
        yield* sql`DROP TABLE jones_remote_delegation_intents`;
        expect(yield* lookupWith(store)).not.toHaveProperty("launchSaved");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    );

    it.effect.each([
      { stoppedThere: undefined, stopDuty: "unknown" },
      { stoppedThere: false, stopDuty: "owed" },
      { stoppedThere: true, stopDuty: "none" },
    ] as const)(
      "is $stopDuty about the stop of a failed task that reads stoppedThere: $stoppedThere",
      ({ stoppedThere, stopDuty }) => {
        const child = { threadId: ThreadId.make("remote"), runId: RunId.make("remote-run") };
        const from = { environmentId: ENVIRONMENT_ID, threadId: PARENT_THREAD_ID };
        const intent = {
          commandId,
          taskId,
          status: "recorded",
          launchStarted: true,
          launched: null,
          envelope: {
            environmentId: REMOTE_ENVIRONMENT_ID,
            scope: { environmentId: ENVIRONMENT_ID, thread: scope.thread },
            launch: { delegatedFrom: from },
            request: {
              type: "delegated_task.remote.request",
              commandId,
              driver: "remote",
              parentRunId: PARENT_RUN_ID,
              parentNodeId: PARENT_NODE_ID,
            },
          },
        };
        const task = {
          id: taskId,
          threadId: PARENT_THREAD_ID,
          runId: PARENT_RUN_ID,
          parentNodeId: PARENT_NODE_ID,
          driver: "remote",
          origin: "app_owned",
          childThreadId: null,
          status: "failed",
          result: "It may still run there.",
          remoteChild: { ...child, environmentId: REMOTE_ENVIRONMENT_ID, stoppedThere },
        };
        return Effect.gen(function* () {
          const found = yield* lookupWith(
            { lookupSnapshot: (_parent, _key, inspect) => inspect([intent as never]) as never },
            task,
          );
          expect(found).toMatchObject({ localTask: { terminalStatus: "failed" }, stopDuty });
        });
      },
    );
  });

  describe("messages to the parent", () => {
    const notSent = new OrchestratorMcpFailure({ code: "orchestration_error", message: "Busy." });
    const recoverAgain = Effect.flatMap(SlotPoolService.SlotPoolService, (restarted) =>
      restarted.recoverPools(),
    );

    it.effect("are repeated until one arrives, and again after a restart", () => {
      let failures = 2;
      const { wakes, serviceLayer, afterRestart } = makeTestHarness({
        onWake: () => Effect.suspend(() => (failures-- > 0 ? Effect.fail(notSent) : Effect.void)),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "telling" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          circuitBreakerThreshold: 1,
          template: { task: "Work" },
        });
        yield* pools.onSlotTaskTerminal({ poolId, slotIndex: 0, generation: 1, status: "failed" });
        expect(wakes).toEqual([]);
        yield* TestClock.adjust("10 minutes");
        expect(wakes.map(({ kind }) => kind)).toEqual(["breaker_tripped"]);
        // It arrived, so only a server that doesn't know that says it again.
        yield* pools.recoverPools();
        expect(wakes).toHaveLength(1);
        // The notifier's fixed ID keeps this from arriving twice.
        yield* afterRestart(recoverAgain);
        expect(wakes).toHaveLength(2);
        expect(wakes[1]).toEqual(wakes[0]);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("are repeated on one schedule, however often the event stream starts again", () => {
      let tries = 0;
      const { serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => confirmedLive(slot),
        onWake: () => Effect.sync(() => ++tries).pipe(Effect.andThen(Effect.fail(notSent))),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "nobody-hears" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          circuitBreakerThreshold: 1,
          template: { task: "Work" },
        });
        yield* pools.onSlotTaskTerminal({ poolId, slotIndex: 0, generation: 1, status: "failed" });
        yield* startReconciler(Effect.succeed(Stream.fail(eventsUnreadable)));
        yield* TestClock.adjust("80 minutes");
        // Once at first, five times within eight minutes, and once an hour after that.
        expect(tries).toBe(7);
        yield* TestClock.adjust("1 hour");
        expect(tries).toBe(8);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("are told when they are true again after nobody heard them the first time", () => {
      let busy = true;
      const { wakes, serviceLayer } = makeTestHarness({
        onWake: () => Effect.suspend(() => (busy ? Effect.fail(notSent) : Effect.void)),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "asks-again" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          template: { task: "Work" },
        });
        const ref = { poolId, slotIndex: 0, generation: 1 };
        const ask = pools.onSlotNeedsInput({ ...ref, dedupeKey: "request:1", detail: "Asks." });
        yield* ask;
        yield* pools.onSlotInputResolved(ref);
        yield* TestClock.adjust("1 minute");
        busy = false;
        yield* ask;
        expect(wakes.map(({ kind }) => kind)).toEqual(["slot_needs_input"]);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("are repeated although the call that caused them was cut off", () => {
      let tries = 0;
      const sending = Deferred.makeUnsafe<void>();
      const { wakes, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => confirmedLive(slot),
        onWake: () =>
          ++tries === 1
            ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "cut-off" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          circuitBreakerThreshold: 1,
          template: { task: "Work" },
        });
        const ending = yield* pools
          .onSlotTaskTerminal({ poolId, slotIndex: 0, generation: 1, status: "failed" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(sending);
        yield* Fiber.interrupt(ending);
        yield* pools.recoverPools();
        expect(wakes.map(({ kind }) => kind)).toEqual(["breaker_tripped"]);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("are repeated every hour while the pool still waits for someone", () => {
      let busy = true;
      const { wakes, serviceLayer } = makeTestHarness({
        onWake: () => Effect.suspend(() => (busy ? Effect.fail(notSent) : Effect.void)),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "still-paused" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          circuitBreakerThreshold: 1,
          template: { task: "Work" },
        });
        yield* pools.onSlotTaskTerminal({ poolId, slotIndex: 0, generation: 1, status: "failed" });
        yield* TestClock.adjust("8 hours");
        busy = false;
        yield* TestClock.adjust("1 hour");
        expect(wakes.map(({ kind }) => kind)).toEqual(["breaker_tripped"]);
        yield* TestClock.adjust("1 day");
        expect(wakes).toHaveLength(1);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("tell apart two times that the same leaf went missing", () => {
      let away = true;
      const { wakes, serviceLayer, afterRestart } = makeTestHarness({
        onInspect: (_pool, slot) => (away ? unconfirmed(slot) : confirmedLive(slot)),
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "missing-twice" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        const goMissing = Effect.gen(function* () {
          away = true;
          yield* pools.onSlotUnknown({ poolId, slotIndex: 0, generation: 1, error: "Lost." });
          yield* TestClock.adjust("1 hour");
          // A restart says it again, under the same ID.
          yield* afterRestart(recoverAgain);
          yield* TestClock.adjust("1 hour");
          yield* afterRestart(recoverAgain);
        });
        yield* goMissing;
        away = false;
        yield* pools.recoverPools();
        yield* goMissing;
        const quarantined = wakes.flatMap((event) =>
          event.kind === "slot_quarantined" ? [event.since] : [],
        );
        const [first, , , second] = quarantined;
        expect(quarantined).toEqual([first, first, first, second, second, second]);
        expect(second).not.toBe(first);
        const unknown = wakes.flatMap((event) =>
          event.kind === "slot_unknown" ? [event.since] : [],
        );
        expect(new Set(unknown).size).toBe(2);
      }).pipe(Effect.provide(serviceLayer));
    });

    it.effect("aren't repeated once they are no longer true", () => {
      const tried: Array<string> = [];
      const { serviceLayer } = makeTestHarness({
        onWake: (event) => {
          tried.push(event.kind);
          return Effect.fail(notSent);
        },
      });
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const poolId = "resumed" as SlotPoolId;
        yield* pools.createPool(makeCallerScope(), {
          poolId,
          targetN: 1,
          ceilingC: 1,
          circuitBreakerThreshold: 1,
          template: { task: "Work" },
        });
        yield* pools.onSlotTaskTerminal({ poolId, slotIndex: 0, generation: 1, status: "failed" });
        yield* pools.setTarget(makeCallerScope(), { poolId, resumeBreaker: true });
        yield* TestClock.adjust("1 hour");
        expect(tried).toEqual(["breaker_tripped"]);
      }).pipe(Effect.provide(serviceLayer));
    });

    // A fake command log: an ID that was rejected or accepted once gives the same answer for good.
    it.effect("get a new ID only after a rejection, and arrive once", () => {
      const receipts = new Map<string, "accepted" | "rejected">();
      const delivered: Array<string> = [];
      let next: "accepts" | "accepts, but the answer is lost" | "rejects" | "fails" = "rejects";
      let asked = 0;
      const layer = SlotPoolLivePorts.layerNotifier.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: () => Effect.succeed({ archivedAt: null, deletedAt: null } as never),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts(),
              dispatch: ({ commandId, type }) =>
                Effect.suspend((): Effect.Effect<never, Orchestrator.OrchestratorV2Error> => {
                  asked += 1;
                  const lost = new Orchestrator.OrchestratorDispatchError({
                    commandId,
                    commandType: type,
                  });
                  const receipt = receipts.get(commandId);
                  if (receipt === "accepted") return Effect.succeed({} as never);
                  if (receipt === "rejected") {
                    return Effect.fail(
                      new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                        commandId,
                        commandType: type,
                        detail: "Busy.",
                      }),
                    );
                  }
                  if (next === "fails") return Effect.fail(lost);
                  receipts.set(commandId, next === "rejects" ? "rejected" : "accepted");
                  if (next === "rejects") return Effect.fail(lost);
                  delivered.push(commandId);
                  return next === "accepts" ? Effect.succeed({} as never) : Effect.fail(lost);
                }),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const notifier = yield* SlotPoolNotifier;
        const send = notifier
          .wakeParent({
            kind: "breaker_tripped",
            poolId: "told" as SlotPoolId,
            parentThreadId: PARENT_THREAD_ID,
            tripCount: 1,
            reason: "Failures.",
            countsSummary: "",
          })
          .pipe(
            Effect.as("sent"),
            Effect.orElseSucceed(() => "not sent"),
          );
        // However often it's refused, the next try still has an ID of its own.
        for (let refusals = 0; refusals < 7; refusals += 1) {
          asked = 0;
          expect(yield* send).toBe("not sent");
          // It learns that the last ID was refused and tries the next. It knows about the others.
          expect(asked).toBeLessThanOrEqual(2);
        }
        next = "fails";
        expect(yield* send).toBe("not sent");
        next = "accepts, but the answer is lost";
        expect(yield* send).toBe("not sent");
        next = "accepts";
        expect(yield* send).toBe("sent");
        expect(yield* send).toBe("sent");
        expect(delivered).toEqual(["server:slot-pool-wake:breaker:told:trip:1:retry:7"]);
      }).pipe(Effect.provide(layer));
    });
  });

  it("authorizes server slot-pool refills after parent run settlement but rejects archived/non-server commands", () => {
    const commandId = slotPoolLaunchCommandId({
      parentThreadId: PARENT_THREAD_ID,
      poolId: "alpha",
      slotIndex: 0,
      generation: 2,
    });
    expect(
      allowsServerSlotPoolRefill(
        { commandId, creationSource: "server" },
        { archivedAt: null, deletedAt: null },
        { rootNodeId: PARENT_NODE_ID },
      ),
    ).toBe(true);
    expect(
      allowsServerSlotPoolRefill(
        { commandId, creationSource: "mcp" },
        { archivedAt: null, deletedAt: null },
        { rootNodeId: PARENT_NODE_ID },
      ),
    ).toBe(false);
    expect(
      allowsServerSlotPoolRefill(
        { commandId: CommandId.make("other:cmd"), creationSource: "server" },
        { archivedAt: null, deletedAt: null },
        { rootNodeId: PARENT_NODE_ID },
      ),
    ).toBe(false);
    expect(
      allowsServerSlotPoolRefill(
        { commandId, creationSource: "server" },
        { archivedAt: DateTime.makeUnsafe(FIXED_EPOCH_MS), deletedAt: null },
        { rootNodeId: PARENT_NODE_ID },
      ),
    ).toBe(false);
  });
});
