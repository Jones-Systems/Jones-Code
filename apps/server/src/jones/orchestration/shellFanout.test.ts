import { expect } from "vite-plus/test";
import { describe, assert, it } from "@effect/vitest";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { seedForkShell, withNativeWatchdog } from "./shellCost.testFixtures.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import { subscribeOrchestrationV2Shell } from "../../ws.ts";
import * as ShellMaterialization from "./shellMaterialization.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The diagnostic retains raw nested exit reasons after interruption without acquiring another runtime.
import * as NodeConsole from "node:console";
import * as Cause from "effect/Cause";
import {
  bufferLatestLiveStream,
  makeLiveStreamBudget,
  replayAndBufferProjectedLiveEvents,
} from "../../orchestration-v2/LiveStreamBudget.ts";

// Service-boundary accounting, not SQLite-query counts or WebSocket throughput.
// Only the exported V2 handler is exercised; unsupported fake calls fail closed.
function boundedService<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    get(target, key) {
      if (!(key in target)) throw new Error(`Unexpected service access: ${String(key)}`);
      return Reflect.get(target, key);
    },
  }) as T;
}

const composedPair = Effect.fn("shellFanout.composedPair")(function* (input: {
  readonly threadId: ThreadId;
  readonly version: () => number;
  readonly read: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"];
  readonly terminalSequence: number;
}) {
  const events = yield* PubSub.unbounded<ApplicationStoredEvent>();
  const enrichment = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
  const ready = yield* Deferred.make<void>();
  const observed = yield* Queue.unbounded<{
    readonly client: number;
    readonly item: OrchestrationV2ShellStreamItem;
  }>();
  let liveStarts = 0;
  const threads = boundedService<ThreadManagementService.ThreadManagementService["Service"]>({
    listActiveShellIndex: () =>
      Effect.die("untrimmed shell subscription must not read the shell index"),
    readShellSnapshot: () =>
      Effect.succeed(
        Effect.succeed({ schemaVersion: 1, snapshotSequence: 0, threads: [], archivedThreads: [] }),
      ),
    getThreadShell: input.read,
  });
  const applicationEvents = boundedService<
    OrchestrationEventStore.OrchestrationEventStore["Service"]
  >({
    eventLogId: "test-event-log",
    latestApplicationSequence: Effect.sync(input.version),
    streamProjectedApplicationEvents: ({ project }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(events);
          if (++liveStarts === 2) yield* Deferred.succeed(ready, undefined);
          return Stream.fromSubscription(subscription).pipe(Stream.map(project));
        }),
      ),
  });
  const materializationContext = yield* Layer.build(ShellMaterialization.layer).pipe(
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
  );
  const materialization = Context.get(
    materializationContext,
    ShellMaterialization.ShellMaterialization,
  );
  const fibers = yield* Effect.forEach([0, 1], (client) =>
    Effect.gen(function* () {
      const stream = yield* subscribeOrchestrationV2Shell({});
      return yield* stream.pipe(
        Stream.tap((item) =>
          "sequence" in item ? Queue.offer(observed, { client, item }) : Effect.void,
        ),
        Stream.takeUntil((item) => "sequence" in item && item.sequence === input.terminalSequence),
        Stream.runCollect,
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(ShellMaterialization.ShellMaterialization, materialization),
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
      Effect.provideService(
        ProjectStore.ProjectStoreV2,
        boundedService<ProjectStore.ProjectStoreV2["Service"]>({
          listShells: () => Effect.succeed([]),
        }),
      ),
      Effect.provideService(
        ProjectService.ProjectService,
        boundedService<ProjectService.ProjectService["Service"]>({}),
      ),
      Effect.provideService(
        ProjectEnrichmentService.ProjectEnrichmentService,
        boundedService<ProjectEnrichmentService.ProjectEnrichmentService["Service"]>({
          subscribeChanges: PubSub.subscribe(enrichment),
        }),
      ),
      Effect.forkScoped,
    ),
  );
  yield* Deferred.await(ready);
  const publish = (throughSequence: number, barrier = false) =>
    PubSub.publishAll(
      events,
      Array.from({ length: 512 }, (_, index) => {
        const sequence = throughSequence - 511 + index;
        return barrier && index === 511
          ? {
              sequence,
              aggregateKind: "project",
              aggregateId: ProjectId.make(`shell-composed:barrier:${sequence}`),
              type: "project.deleted",
            }
          : { sequence, event: { threadId: input.threadId } };
      }) as ApplicationStoredEvent[],
    );
  const nextPair = Effect.forEach([0, 1], () => Queue.take(observed));
  return { publish, nextPair, collect: Effect.forEach(fibers, Fiber.join) };
});

const composedLayer = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect("composed subscribers refresh a fork when only its inherited shell count changes", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, appendInheritedItem } = yield* seedForkShell();
    let version = 0;
    let reads = 0;
    const pair = yield* composedPair({
      threadId,
      version: () => version,
      terminalSequence: 1024,
      read: (id) =>
        Effect.sync(() => reads++).pipe(
          Effect.andThen(projections.getThreadShell(id)),
          Effect.orDie,
        ),
    });
    version = 512;
    yield* pair.publish(512);
    const before = yield* pair.nextPair;
    assert.sameMembers(
      before.map(({ client }) => client),
      [0, 1],
    );
    assert.strictEqual(reads, 1);
    yield* appendInheritedItem(2);
    version = 1024;
    yield* pair.publish(1024);
    const results = yield* pair.collect;
    for (const items of results) {
      const updates = items.filter((item) => item.kind === "thread.updated");
      assert.deepEqual(
        updates.map(({ sequence }) => sequence),
        [512, 1024],
      );
      const [first, second] = updates;
      assert.strictEqual(first!.thread.itemCount, 0);
      assert.strictEqual(second!.thread.itemCount, 0);
      assert.strictEqual(first!.thread.visibleItemCount, 2);
      assert.strictEqual(second!.thread.visibleItemCount, 3);
      assert.deepEqual(first!.thread.updatedAt, second!.thread.updatedAt);
    }
    assert.strictEqual(reads, 2);
  }).pipe(
    Effect.scoped,
    (effect) => withNativeWatchdog(effect, "5 seconds", () => new Error("Inherited shell stalled")),
    Effect.provide(composedLayer),
  ),
);

it.effect("composed subscribers resend an unchanged cached shell at five seconds", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = yield* seedForkShell();
    let reads = 0;
    let version = 0;
    // One committed watermark covers all three post-startup batches, so resends reuse it.
    const pair = yield* composedPair({
      threadId,
      version: () => version,
      terminalSequence: 1536,
      read: (id) =>
        Effect.sync(() => reads++).pipe(
          Effect.andThen(projections.getThreadShell(id)),
          Effect.orDie,
        ),
    });
    version = 1536;
    yield* pair.publish(512);
    const first = yield* pair.nextPair;
    assert.sameMembers(
      first.map(({ client }) => client),
      [0, 1],
    );
    assert.isTrue(
      first.every(({ item }) => item.kind === "thread.updated" && item.sequence === 512),
    );
    yield* TestClock.adjust(4999);
    yield* pair.publish(1024, true);
    const suppressed = yield* pair.nextPair;
    // The project barrier is downstream of the skipped thread in each composed stream.
    assert.sameMembers(
      suppressed.map(({ client }) => client),
      [0, 1],
    );
    assert.isTrue(
      suppressed.every(({ item }) => item.kind === "project.removed" && item.sequence === 1024),
    );
    yield* TestClock.adjust(1);
    yield* pair.publish(1536, true);
    const results = yield* pair.collect;
    for (const items of results) {
      assert.deepEqual(
        items.flatMap((item) => (item.kind === "thread.updated" ? [item.sequence] : [])),
        [512, 1535],
      );
    }
    assert.strictEqual(reads, 1);
  }).pipe(
    Effect.scoped,
    (effect) => withNativeWatchdog(effect, "5 seconds", () => new Error("Shell resend stalled")),
    Effect.provide(composedLayer),
  ),
);

for (const clients of [1, 2, 8, 32]) {
  for (const ending of ["complete", "cancel", "failure"] as const) {
    // A controlled clock keeps the 512-event completion batch deterministic.
    const runTest = ending === "failure" ? it.live : it.effect;
    runTest(`${clients} V2 shell clients: ${ending} releases every subscription`, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const changes = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
        const eventBus = yield* PubSub.unbounded<ApplicationStoredEvent>();
        const ready = yield* Deferred.make<void, OrchestrationV2GetShellSnapshotError>();
        let snapshots = 0;
        let shellReads = 0;
        let committedSequence = 0;
        let projectReads = 0;
        let activeEnrichment = 0;
        let activeLive = 0;
        let liveStarts = 0;
        const boundedPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
          withNativeWatchdog(
            effect,
            "5 seconds",
            () =>
              new Error(
                `Shell fanout ${phase} timed out: ${JSON.stringify({
                  clients,
                  ending,
                  snapshots,
                  shellReads,
                  projectReads,
                  liveStarts,
                  activeLive,
                  activeEnrichment,
                })}`,
              ),
          );
        const threadId = ThreadId.make("fanout-deleted-thread");
        // A full 512-event batch flushes coalescing without sleeps. Every client
        // subscribes to the same publisher before a single shared publication.
        const events = Array.from({ length: 512 }, (_, index) => ({
          sequence: index + 1,
          event: { threadId },
        })) as ApplicationStoredEvent[];
        const live = Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(eventBus);
            activeLive++;
            liveStarts++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                activeLive--;
              }),
            );
            if (liveStarts === clients) yield* Deferred.succeed(ready, undefined);
            return Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect((event) =>
                ending === "failure"
                  ? Effect.die("synthetic upstream failure")
                  : Effect.succeed(event),
              ),
            );
          }),
        );
        const threadManagement = boundedService<
          ThreadManagementService.ThreadManagementService["Service"]
        >({
          listActiveShellIndex: () =>
            Effect.die("untrimmed shell subscription must not read the shell index"),
          readShellSnapshot: () =>
            Effect.sync(() => {
              snapshots++;
              return Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: [],
                archivedThreads: [],
              });
            }),
          getThreadShell: () =>
            Effect.sync(() => {
              shellReads++;
              return null;
            }),
        });
        const applicationEvents = boundedService<
          OrchestrationEventStore.OrchestrationEventStore["Service"]
        >({
          eventLogId: "test-event-log",
          latestApplicationSequence: Effect.sync(() => committedSequence),
          streamProjectedApplicationEvents: ({ project }) => live.pipe(Stream.map(project)),
        });
        const materializationContext = yield* Layer.build(ShellMaterialization.layer).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
        );
        const materialization = Context.get(
          materializationContext,
          ShellMaterialization.ShellMaterialization,
        );
        const enrichment = boundedService<
          ProjectEnrichmentService.ProjectEnrichmentService["Service"]
        >({
          subscribeChanges: Effect.gen(function* () {
            activeEnrichment++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                activeEnrichment--;
              }),
            );
            return yield* PubSub.subscribe(changes);
          }),
        });
        const client = Effect.scoped(
          Effect.gen(function* () {
            const stream = yield* subscribeOrchestrationV2Shell({});
            return yield* Stream.runCollect(
              ending === "complete" ? stream.pipe(Stream.take(2)) : stream,
            );
          }),
        ).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(ShellMaterialization.ShellMaterialization, materialization),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
          Effect.provideService(
            ProjectStore.ProjectStoreV2,
            boundedService<ProjectStore.ProjectStoreV2["Service"]>({
              listShells: () =>
                Effect.sync(() => {
                  projectReads++;
                  return [];
                }),
            }),
          ),
          Effect.provideService(
            ProjectService.ProjectService,
            boundedService<ProjectService.ProjectService["Service"]>({}),
          ),
          Effect.provideService(ProjectEnrichmentService.ProjectEnrichmentService, enrichment),
        );
        // Preserve early failure causes before Effect.exit makes them fiber values.
        const observedClient = client.pipe(
          Effect.onExit((exit) => {
            if (liveStarts === clients) return Effect.void;
            return Exit.isFailure(exit)
              ? Deferred.failCause(ready, exit.cause)
              : Deferred.die(
                  ready,
                  new Error(`Shell client completed before readiness: ${liveStarts}/${clients}`),
                );
          }),
        );
        const fibers = yield* Effect.forEach(Array.from({ length: clients }), () =>
          Effect.forkChild(Effect.exit(observedClient)),
        );
        yield* boundedPhase("readiness", Deferred.await(ready));
        if (ending === "cancel") {
          yield* boundedPhase("cancellation", Effect.forEach(fibers, Fiber.interrupt));
        } else {
          committedSequence = 512;
          yield* PubSub.publishAll(eventBus, events);
          const results = yield* boundedPhase("completion", Effect.forEach(fibers, Fiber.join));
          for (const result of results) {
            if (ending === "failure") assert.isTrue(Exit.isFailure(result));
            else {
              assert.isTrue(Exit.isSuccess(result));
              if (Exit.isSuccess(result)) {
                const items = Array.from(result.value);
                assert.strictEqual(items[0]?.kind, "snapshot");
                assert.deepEqual(items[1], {
                  kind: "thread.removed",
                  sequence: 512,
                  location: "active",
                  threadId,
                  deleted: true,
                });
              }
            }
          }
        }
        assert.strictEqual(snapshots, clients);
        assert.strictEqual(projectReads, clients);
        assert.strictEqual(shellReads, ending === "complete" ? 1 : 0);
        assert.strictEqual(liveStarts, clients);
        assert.strictEqual(activeLive, 0);
        assert.strictEqual(activeEnrichment, 0);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
    );
  }
}

it.effect("non-deletion thread.removed (archive) does not carry deleted: true", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const threadId = ThreadId.make("fanout-archived-thread");
    const archivedShell: OrchestrationV2ThreadShell = {
      id: threadId,
      projectId: ProjectId.make("project:fanout-archived"),
      title: "Archived thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: now,
      updatedAt: now,
      archivedAt: now,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    };
    const changes = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
    const eventBus = yield* PubSub.unbounded<ApplicationStoredEvent>();
    const ready = yield* Deferred.make<void, OrchestrationV2GetShellSnapshotError>();
    let committedSequence = 0;
    const events = Array.from({ length: 512 }, (_, index) => ({
      sequence: index + 1,
      event: { threadId },
    })) as ApplicationStoredEvent[];
    const live = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(eventBus);
        yield* Deferred.succeed(ready, undefined);
        return Stream.fromSubscription(subscription);
      }),
    );
    const threadManagement = boundedService<
      ThreadManagementService.ThreadManagementService["Service"]
    >({
      listActiveShellIndex: () =>
        Effect.die("untrimmed shell subscription must not read the shell index"),
      readShellSnapshot: () =>
        Effect.succeed(
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [],
            archivedThreads: [],
          }),
        ),
      getThreadShell: () => Effect.succeed(archivedShell),
    });
    const applicationEvents = boundedService<
      OrchestrationEventStore.OrchestrationEventStore["Service"]
    >({
      eventLogId: "test-event-log",
      latestApplicationSequence: Effect.sync(() => committedSequence),
      streamProjectedApplicationEvents: ({ project }) => live.pipe(Stream.map(project)),
    });
    const materializationContext = yield* Layer.build(ShellMaterialization.layer).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
    );
    const materialization = Context.get(
      materializationContext,
      ShellMaterialization.ShellMaterialization,
    );
    const enrichment = boundedService<ProjectEnrichmentService.ProjectEnrichmentService["Service"]>(
      {
        subscribeChanges: PubSub.subscribe(changes),
      },
    );
    const fiber = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* subscribeOrchestrationV2Shell({});
          return yield* Stream.runCollect(stream.pipe(Stream.take(2)));
        }),
      ).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(ShellMaterialization.ShellMaterialization, materialization),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
        Effect.provideService(
          ProjectStore.ProjectStoreV2,
          boundedService<ProjectStore.ProjectStoreV2["Service"]>({
            listShells: () => Effect.succeed([]),
          }),
        ),
        Effect.provideService(
          ProjectService.ProjectService,
          boundedService<ProjectService.ProjectService["Service"]>({}),
        ),
        Effect.provideService(ProjectEnrichmentService.ProjectEnrichmentService, enrichment),
      ),
    );
    yield* Deferred.await(ready);
    committedSequence = 512;
    yield* PubSub.publishAll(eventBus, events);
    const items = Array.from(yield* Fiber.join(fiber));
    assert.strictEqual(items[0]?.kind, "snapshot");
    assert.deepEqual(items[1], {
      kind: "thread.removed",
      sequence: 512,
      location: "active",
      threadId,
    });
    assert.isFalse("deleted" in (items[1] ?? {}));
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

describe("shell fanout diagnostics", () => {
  const stages = ["live", "grouped", "buffered", "merged"] as const;

  it.live.each(stages)("shell failure propagates through %s", (stage) =>
    Effect.scoped(
      Effect.gen(function* () {
        const observations: Array<{ stage: string; cause: Cause.Cause<unknown> }> = [];
        const upstreamClosed = yield* Deferred.make<void>();
        const capture =
          (boundary: string) =>
          <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
            stream.pipe(
              Stream.onError((cause) =>
                Effect.sync(() => {
                  observations.push({ stage: boundary, cause });
                }),
              ),
            );
        const live = Stream.succeed({ sequence: 1 }).pipe(
          Stream.mapEffect(() => Effect.die(new Error("synthetic upstream failure"))),
          capture("live"),
          Stream.ensuring(Deferred.succeed(upstreamClosed, undefined)),
        );
        const grouped = live.pipe(Stream.groupedWithin(512, "50 millis"), capture("grouped"));
        const buffered = bufferLatestLiveStream(
          grouped.pipe(Stream.map((items) => ({ sequence: 0, items }))),
          () => "synthetic-shell",
        ).pipe(capture("buffered"));
        const merged = Stream.merge(buffered, Stream.never).pipe(capture("merged"));
        const stream =
          stage === "live"
            ? live.pipe(Stream.map(() => undefined))
            : stage === "grouped"
              ? grouped.pipe(Stream.map(() => undefined))
              : stage === "buffered"
                ? buffered.pipe(Stream.map(() => undefined))
                : merged.pipe(Stream.map(() => undefined));
        const fiber = yield* Effect.forkChild(Effect.exit(Stream.runDrain(stream)));
        yield* Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.asVoid));
        const upstreamExit = yield* Effect.exit(
          Deferred.await(upstreamClosed).pipe(Effect.timeout("5 seconds")),
        );
        const downstreamExit = yield* Effect.exit(
          Fiber.join(fiber).pipe(Effect.timeout("5 seconds")),
        );
        // Keep raw reasons and nested exits: a timeout or parent interrupt is not upstream failure propagation.
        NodeConsole.dir({ stage, observations, upstreamExit, downstreamExit }, { depth: null });
        assert.isTrue(Exit.isSuccess(upstreamExit), "upstream finalizer must complete");
        assert.isTrue(
          Exit.isSuccess(downstreamExit),
          "downstream must terminate without parent cancellation",
        );
        if (Exit.isSuccess(downstreamExit)) {
          assert.isTrue(Exit.isFailure(downstreamExit.value));
          if (Exit.isFailure(downstreamExit.value)) {
            assert.isTrue(
              Cause.hasDies(downstreamExit.value.cause),
              "original synthetic defect must survive",
            );
          }
        }
      }),
    ),
  );

  // A terminal queue defect must not become a second failing scope finalizer that
  // prevents the merged stream from notifying its waiting consumer.
  it.live("failed live queue finalization preserves the defect and releases enrichment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failure = new Error("synthetic terminal queue defect");
        const failNow = yield* Deferred.make<void>();
        const upstreamClosed = yield* Deferred.make<void>();
        const enrichmentStarted = yield* Deferred.make<void>();
        let activeEnrichment = 0;
        let enrichmentFinalizations = 0;
        const source = Stream.fromEffect(
          Deferred.await(failNow).pipe(Effect.andThen(Effect.die(failure))),
        ).pipe(Stream.ensuring(Deferred.succeed(upstreamClosed, undefined)));
        const enrichment = Stream.unwrap(
          Effect.gen(function* () {
            activeEnrichment++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                activeEnrichment--;
                enrichmentFinalizations++;
              }),
            );
            yield* Deferred.succeed(enrichmentStarted, undefined);
            return Stream.never;
          }),
        );
        const fiber = yield* Effect.forkChild(
          Effect.exit(
            Stream.runCollect(
              Stream.merge(
                bufferLatestLiveStream(source, () => "synthetic-shell"),
                enrichment,
              ),
            ),
          ),
        );
        yield* Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.asVoid));
        yield* Deferred.await(enrichmentStarted).pipe(Effect.timeout("5 seconds"));
        yield* Deferred.succeed(failNow, undefined);
        yield* Deferred.await(upstreamClosed).pipe(Effect.timeout("5 seconds"));
        const result = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"));
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          assert.lengthOf(result.cause.reasons, 1, "cleanup must not add another failure cause");
          const reason = result.cause.reasons[0]!;
          assert.strictEqual(reason._tag, "Die");
          if (reason._tag === "Die") assert.strictEqual(reason.defect, failure);
        }
        assert.strictEqual(activeEnrichment, 0);
        assert.strictEqual(enrichmentFinalizations, 1);
      }),
    ),
  );
});

describe("Live event admission", () => {
  const MiB = 1024 * 1024;
  const large = { sequence: 2, text: "é".repeat(4_200_000) };

  it.effect("delivers an indivisible event on replay and live, then advances in order", () =>
    Effect.gen(function* () {
      const pubsub = yield* PubSub.unbounded<typeof large>();
      const next = { sequence: 3, text: "next" };
      const pull = yield* Stream.toPull(
        replayAndBufferProjectedLiveEvents({
          subscribe: PubSub.subscribe(pubsub),
          afterSequence: 1,
          latestSequence: Effect.succeed(3),
          replay: () => Stream.make(large, next),
          project: (event) => event,
        }),
      );
      expect((yield* pull).map((event) => event.sequence)).toEqual([2]);
      expect(yield* pull).toEqual([next]);
      const live = { ...large, sequence: 4 };
      const reading = yield* pull.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* PubSub.publish(pubsub, live);
      expect((yield* Fiber.join(reading))[0]).toBe(live);
      const tail = { sequence: 5, text: "tail" };
      const ack = yield* pull.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* PubSub.publish(pubsub, tail);
      expect(yield* Fiber.join(ack)).toEqual([tail]);
    }),
  );

  it.effect("charges a replacement at its full size until ACK and rejects a second item", () =>
    Effect.gen(function* () {
      const budget = yield* makeLiveStreamBudget();
      const first = yield* budget.retain({ sequence: 1, text: "first" });
      const [replacement] = yield* budget.replace([first], [large]);
      const pull = yield* Stream.toPull(budget.deliver(Stream.succeed(replacement!)));
      expect((yield* pull)[0]).toBe(large);
      expect(yield* budget.usage).toEqual({
        retainedItems: 1,
        retainedSerializedBytes: Buffer.byteLength(JSON.stringify(large)),
      });
      const result = yield* budget.retain({ sequence: 3 }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure._tag).toBe("LiveStreamBufferError");
    }),
  );

  it.effect(
    "keeps explicit limits, multi-item totals and the absolute singleton ceiling hard",
    () =>
      Effect.gen(function* () {
        const explicit = yield* makeLiveStreamBudget({ maxSerializedBytes: 8 * MiB });
        expect((yield* explicit.retain(large).pipe(Effect.result))._tag).toBe("Failure");
        const disabled = yield* makeLiveStreamBudget({ maxItems: 0 });
        expect((yield* disabled.retain(large).pipe(Effect.result))._tag).toBe("Failure");
        const multiple = yield* makeLiveStreamBudget();
        const half = { text: "a".repeat(4 * MiB) };
        yield* multiple.retain(half);
        expect((yield* multiple.retain(half).pipe(Effect.result))._tag).toBe("Failure");
        const oversized = yield* makeLiveStreamBudget();
        const beyond = { text: "a".repeat(9 * MiB) };
        expect((yield* oversized.replace([], [beyond]).pipe(Effect.result))._tag).toBe("Failure");
      }),
  );
});
