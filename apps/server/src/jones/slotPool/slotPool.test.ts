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
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadRun,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as HostStartAdmissionBroker from "../hostAdmission/HostStartAdmissionBroker.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import { allowsServerSlotPoolRefill, slotPoolLaunchCommandId } from "./refillAuthorization.ts";
import {
  type SlotInspectionOutcome,
  type SlotLaunchOutcome,
  type SlotLaunchRequest,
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
  /** Runs while the launch is still in progress. */
  readonly beforeLaunchReturns?: () => Effect.Effect<void>;
  readonly storedTemplate?: SlotPoolStore.StoredSlotPoolTemplate;
  /** Runs for each delivery attempt; a failure means the parent did not get the wake. */
  readonly onWake?: (event: SlotPoolWakeEvent) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly onInspect?: (
    pool: SlotPoolStore.SlotPoolRecord,
    slot: SlotPoolStore.SlotPoolSlotRecord,
  ) => SlotInspectionOutcome;
  readonly brokerLayer?: Layer.Layer<never, never, never>;
}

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
          storedTemplate: options.storedTemplate ?? { template },
        }),
      resolveAdmissionTarget: ({ pool, slotIndex, generation, clientRequestId }) => ({
        skipLocalBroker: false,
        key: clientRequestId,
        threadId: ThreadId.make(`child-${pool.poolId}-s${slotIndex}-g${generation}`),
      }),
      launchSlot: (request) =>
        Effect.suspend(() => options.beforeLaunchReturns?.() ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              launches.push(request);
              return (options.onLaunch ?? defaultLaunch)(request);
            }),
          ),
        ),
      inspectSlot: (pool, slot) =>
        Effect.sync(() =>
          options.onInspect !== undefined
            ? options.onInspect(pool, slot)
            : {
                kind: "unknown",
                taskId: slot.taskId,
                childThreadId: slot.childThreadId,
                childRunId: slot.childRunId,
                error: "Missing evidence during recovery.",
                lastEvidenceAt: null,
              },
        ),
    }),
  );

  const notifierLayer = Layer.succeed(
    SlotPoolNotifier,
    SlotPoolNotifier.of({
      wakeParent: (event) =>
        (options.onWake?.(event) ?? Effect.void).pipe(
          Effect.andThen(Effect.sync(() => void wakes.push(event))),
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

  return { launches, wakes, serviceLayer };
};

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
  // "never launched": the server stopped after claiming the slot, so it has no task row.
  readonly taskStatus: OrchestrationV2Subagent["status"] | "never launched";
  readonly poolState?: "draining";
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status">>;
}) => {
  const poolId = "recovering" as SlotPoolId;
  const taskId = NodeId.make("task-leaf");
  const childThreadId = ThreadId.make("child-leaf");
  const at = DateTime.makeUnsafe(FIXED_EPOCH_MS);
  const records = {
    [PARENT_THREAD_ID]: {
      thread: { id: PARENT_THREAD_ID },
      subagents:
        input.taskStatus === "never launched"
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
          modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId: ProjectId.make("project-1"),
        },
      },
      now: FIXED_ISO,
    });
    const claimed = yield* store.claimEmptySlot({ poolId, slotIndex: 0, now: FIXED_ISO });
    if (input.taskStatus !== "never launched")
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
    if (input.poolState !== undefined)
      yield* store.updatePool({ poolId, state: input.poolState, now: FIXED_ISO });
    const pools = yield* SlotPoolService.SlotPoolService;
    yield* pools.recoverPools();
    return yield* pools.getPoolStatus(makeCallerScope(), { poolId });
  }).pipe(Effect.provide(layer));
};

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

  const unverified = (slot: SlotPoolStore.SlotPoolSlotRecord): SlotInspectionOutcome => ({
    kind: "unknown",
    taskId: slot.taskId,
    childThreadId: slot.childThreadId,
    childRunId: slot.childRunId,
    error: "Remote delegated leaf liveness could not be verified.",
    lastEvidenceAt: slot.lastEvidenceAt,
  });
  const running = (slot: SlotPoolStore.SlotPoolSlotRecord): SlotInspectionOutcome => ({
    kind: "live",
    taskId: slot.taskId!,
    childThreadId: slot.childThreadId,
    childRunId: slot.childRunId,
    liveness: "active",
    lastEvidenceAt: FIXED_ISO,
  });

  it.effect(
    "keeps a pool going when its leaves' computer is briefly unreachable at startup",
    () => {
      let reachable = false;
      const { launches, wakes, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => (reachable ? running(slot) : unverified(slot)),
      });
      const poolId = "brief" as SlotPoolId;
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();
        yield* pools.createPool(caller, { poolId, targetN: 2, template: { task: "Work" } });
        yield* pools.recoverPools();
        const during = yield* pools.getPoolStatus(caller, { poolId });
        expect(during.counts.unknown).toBe(2);

        reachable = true;
        yield* TestClock.adjust("1 minute");
        const after = yield* pools.getPoolStatus(caller, { poolId });
        expect(after.state).toBe("active");
        expect(after.counts).toMatchObject({ live: 2, unknown: 0 });
        expect(after.slots.map((slot) => slot.lastError)).toEqual([null, null, null]);
        expect(launches).toHaveLength(2);
        expect(wakes).toEqual([]);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "pauses a pool whose leaves stay unreachable, and lets it resume once they answer",
    () => {
      let reachable = false;
      const { wakes, serviceLayer } = makeTestHarness({
        onInspect: (_pool, slot) => (reachable ? running(slot) : unverified(slot)),
      });
      const poolId = "long-outage" as SlotPoolId;
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();
        yield* pools.createPool(caller, { poolId, targetN: 2, template: { task: "Work" } });
        yield* pools.recoverPools();
        yield* TestClock.adjust("20 minutes");
        const paused = yield* pools.getPoolStatus(caller, { poolId });
        expect(paused.state).toBe("paused_breaker");
        expect(wakes.map((wake) => wake.kind)).toEqual(["breaker_tripped"]);

        reachable = true;
        yield* TestClock.adjust("5 minutes");
        const resumed = yield* pools.setTarget(caller, { poolId, resumeBreaker: true });
        expect(resumed.state).toBe("active");
        expect(resumed.counts).toMatchObject({ live: 2, unknown: 0 });
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect(
    "asks again with the same request when a linked computer never confirmed a launch",
    () => {
      let reachable = false;
      const { launches, serviceLayer } = makeTestHarness({
        storedTemplate: {
          template: { task: "Work" },
          resolved: { kind: "remote", environmentId: EnvironmentId.make("env-remote") },
        },
        onLaunch: () =>
          reachable
            ? {
                kind: "accepted",
                taskId: NodeId.make("task-confirmed"),
                childThreadId: null,
                childRunId: null,
                liveness: "starting",
                lastEvidenceAt: FIXED_ISO,
              }
            : { kind: "unknown", error: "Unable to reach the linked environment." },
        onInspect: (_pool, slot) => unverified(slot),
      });
      const poolId = "unconfirmed" as SlotPoolId;
      return Effect.gen(function* () {
        const pools = yield* SlotPoolService.SlotPoolService;
        const caller = makeCallerScope();
        const created = yield* pools.createPool(caller, {
          poolId,
          targetN: 1,
          ceilingC: 1,
          maxUnknown: 2,
          template: { task: "Work" },
        });
        expect(created.slots[0]).toMatchObject({ state: "UNKNOWN", taskId: null });

        reachable = true;
        yield* TestClock.adjust("1 minute");
        const after = yield* pools.getPoolStatus(caller, { poolId });
        expect(after.slots[0]).toMatchObject({
          state: "LAUNCHING",
          generation: 1,
          taskId: "task-confirmed",
        });
        expect(new Set(launches.map((launch) => launch.clientRequestId)).size).toBe(1);
      }).pipe(Effect.provide(serviceLayer));
    },
  );

  it.effect("frees the slot of a leaf that fails before its launch returns", () => {
    const taskId = NodeId.make("task-refused");
    let pools: SlotPoolService.SlotPoolService["Service"];
    const at = DateTime.makeUnsafe(FIXED_EPOCH_MS);
    const { wakes, serviceLayer } = makeTestHarness({
      beforeLaunchReturns: () =>
        pools.handleDomainEvent({
          id: EventId.make("evt-refused"),
          type: "subagent.updated",
          threadId: PARENT_THREAD_ID,
          driver: PROVIDER_DRIVER,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          occurredAt: at,
          payload: {
            id: taskId,
            threadId: PARENT_THREAD_ID,
            origin: "app_owned",
            childThreadId: null,
            status: "failed",
            result: "The requested model is unavailable there.",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          } as never,
        }),
      onLaunch: () => ({
        kind: "accepted",
        taskId,
        childThreadId: null,
        childRunId: null,
        liveness: "starting",
        lastEvidenceAt: FIXED_ISO,
      }),
    });
    return Effect.gen(function* () {
      pools = yield* SlotPoolService.SlotPoolService;
      const status = yield* pools.createPool(makeCallerScope(), {
        poolId: "refused" as SlotPoolId,
        targetN: 1,
        ceilingC: 1,
        template: { task: "Work" },
      });
      expect(status.slots[0]).toMatchObject({
        state: "EMPTY",
        lastError: "The requested model is unavailable there.",
      });
      expect(status.counts.failed).toBe(1);
      expect(wakes.map((wake) => wake.kind)).toEqual(["slot_failed"]);
    }).pipe(Effect.provide(serviceLayer));
  });

  it.effect("tells the parent about a failed leaf even if the first tries fail", () => {
    let attempts = 0;
    const { wakes, serviceLayer } = makeTestHarness({
      onWake: () =>
        Effect.suspend(() => {
          attempts += 1;
          return attempts <= 2
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "database is locked",
                }),
              )
            : Effect.void;
        }),
    });
    const poolId = "quiet" as SlotPoolId;
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      yield* pools.createPool(makeCallerScope(), {
        poolId,
        targetN: 1,
        template: { task: "Work" },
      });
      yield* pools.onSlotTaskTerminal({
        poolId,
        slotIndex: 0,
        generation: 1,
        status: "failed",
        error: "Leaf failed.",
      });
      yield* TestClock.adjust("1 minute");
      expect(attempts).toBe(3);
      expect(wakes.map((wake) => wake.kind)).toEqual(["slot_failed"]);
    }).pipe(Effect.provide(serviceLayer));
  });

  it.effect("tells the parent again after a restart that its pool is paused", () => {
    const { wakes, serviceLayer } = makeTestHarness({ onInspect: (_pool, slot) => running(slot) });
    const poolId = "paused-before" as SlotPoolId;
    return Effect.gen(function* () {
      const pools = yield* SlotPoolService.SlotPoolService;
      const store = yield* SlotPoolStore.SlotPoolStore;
      yield* pools.createPool(makeCallerScope(), {
        poolId,
        targetN: 1,
        template: { task: "Work" },
      });
      // The server stopped after pausing the pool and before the parent was told.
      yield* store.updatePool({
        poolId,
        state: "paused_breaker",
        breakerReason: "Consecutive leaf failures (3) reached circuitBreakerThreshold (3).",
        breakerTripCount: 1,
        now: FIXED_ISO,
      });
      yield* pools.recoverPools();
      expect(wakes).toMatchObject([{ kind: "breaker_tripped", poolId, tripCount: 1 }]);
    }).pipe(Effect.provide(serviceLayer));
  });

  describe("leaves on a linked computer", () => {
    // Runs the production launcher against a fake linked environment.
    const withRemoteLauncher = <A, E>(
      remote: Partial<RemoteDelegation.RemoteDelegation["Service"]>,
      task: Partial<OrchestrationV2Subagent>,
      use: (
        launcher: SlotPoolLauncher["Service"],
        pool: SlotPoolStore.SlotPoolRecord,
        slot: SlotPoolStore.SlotPoolSlotRecord,
      ) => Effect.Effect<A, E>,
    ) => {
      const at = DateTime.makeUnsafe(FIXED_EPOCH_MS);
      const taskId = NodeId.make("task-remote");
      const pool: SlotPoolStore.SlotPoolRecord = {
        poolId: "remote" as SlotPoolId,
        parentThreadId: PARENT_THREAD_ID,
        parentRunId: PARENT_RUN_ID,
        parentNodeId: PARENT_NODE_ID,
        parentProviderInstanceId: PROVIDER_INSTANCE_ID,
        parentProviderSessionId: "session-1",
        parentEnvironmentId: ENVIRONMENT_ID,
        createClientRequestId: null,
        state: "active",
        targetN: 1,
        ceilingC: 1,
        maxUnknown: 1,
        circuitBreakerThreshold: 3,
        consecutiveFailures: 0,
        completedCount: 0,
        failedCount: 0,
        breakerReason: null,
        breakerTripCount: 0,
        storedTemplate: {
          template: { task: "Work" },
          resolved: { kind: "remote", environmentId: EnvironmentId.make("env-remote") },
        },
        createdAt: FIXED_ISO,
        updatedAt: FIXED_ISO,
      };
      const slot: SlotPoolStore.SlotPoolSlotRecord = {
        poolId: pool.poolId,
        slotIndex: 0,
        state: "LAUNCHING",
        generation: 1,
        clientRequestId: "pool:remote:slot:0:gen:1",
        taskId,
        childThreadId: null,
        childRunId: null,
        lastError: null,
        lastEvidenceAt: null,
        updatedAt: FIXED_ISO,
      };
      const parent = {
        thread: { id: PARENT_THREAD_ID },
        subagents: [
          {
            id: taskId,
            threadId: PARENT_THREAD_ID,
            origin: "app_owned",
            childThreadId: null,
            status: "running",
            result: null,
            startedAt: at,
            completedAt: null,
            updatedAt: at,
            ...task,
          },
        ],
      };
      return Effect.gen(function* () {
        return yield* use(yield* SlotPoolLauncher, pool, slot);
      }).pipe(
        Effect.provide(
          SlotPoolLivePorts.layerLauncher.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () => Effect.succeed(parent as never),
                }),
                Layer.mock(RemoteDelegation.RemoteDelegation)(remote),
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
      );
    };

    it.effect.each([
      { code: "parent_not_active", kind: "failed" },
      { code: "target_required", kind: "failed" },
      { code: "orchestration_error", kind: "unknown" },
    ] as const)("reports a launch refused with $code as $kind", ({ code, kind }) =>
      withRemoteLauncher(
        {
          delegate: () => Effect.fail(new OrchestratorMcpFailure({ code, message: "Refused." })),
        },
        {},
        (launcher, pool, slot) =>
          Effect.gen(function* () {
            const outcome = yield* launcher.launchSlot({
              pool,
              slotIndex: slot.slotIndex,
              generation: slot.generation,
              clientRequestId: slot.clientRequestId!,
              prompt: "Work",
              title: undefined,
            });
            expect(outcome).toMatchObject({ kind, error: "Refused." });
          }),
      ),
    );

    it.effect("keeps a leaf that is waiting for approval on the other computer", () =>
      withRemoteLauncher(
        {
          unboundWaitReason: () =>
            Effect.succeed({
              kind: "admission",
              environmentId: EnvironmentId.make("env-remote"),
            }),
        },
        { status: "waiting" },
        (launcher, pool, slot) =>
          Effect.gen(function* () {
            expect(yield* launcher.inspectSlot(pool, slot)).toMatchObject({
              kind: "live",
              liveness: "starting",
            });
          }),
      ),
    );

    it.effect("reads a running leaf as live and an unreachable one as unverified", () =>
      Effect.gen(function* () {
        const inspect = (status: OrchestratorMcpThreadRun["status"] | null) =>
          withRemoteLauncher(
            { runStatus: () => Effect.succeed(status) },
            {
              remoteChild: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: ThreadId.make("thread-remote"),
                runId: RunId.make("run-remote"),
                label: "Remote",
                title: "Work",
              },
            },
            (launcher, pool, slot) => launcher.inspectSlot(pool, slot),
          );
        expect(yield* inspect("running")).toMatchObject({ kind: "live", liveness: "active" });
        expect(yield* inspect(null)).toMatchObject({ kind: "unknown" });
      }),
    );
  });

  it.effect("finishes draining when the server stopped before a leaf was launched", () =>
    Effect.gen(function* () {
      const status = yield* recoverLeaf({
        taskStatus: "never launched",
        poolState: "draining",
        runs: [],
      });
      expect(status.state).toBe("drained");
      expect(status.slots[0]?.state).toBe("EMPTY");
      expect(status.counts).toMatchObject({ completed: 0, failed: 0 });
    }),
  );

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
