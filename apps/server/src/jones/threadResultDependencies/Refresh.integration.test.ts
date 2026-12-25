/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Events from "../../persistence/OrchestrationEventStore.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as Enrichment from "../../project/ProjectEnrichmentService.ts";
import { subscribeOrchestrationV2Shell } from "../../ws.ts";
import * as Materialization from "../orchestration/shellMaterialization.ts";
import { refreshItems } from "../orchestration/shellThreadRefresh.ts";
import { makeCommit } from "./Transactions.ts";
import * as Changes from "./DependencyChanges.ts";
import * as Fixture from "./testkit.ts";
import { runtime } from "./runtimeTestkit.ts";

const threadReads = Layer.unwrap(
  Effect.gen(function* () {
    const projections = yield* Projection.ProjectionStoreV2;
    return Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (threadId) =>
        projections
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError(
              (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
            ),
          ),
    });
  }),
);
const layer = Materialization.layer.pipe(
  Layer.provide(threadReads),
  Layer.provide(Events.layer),
  Layer.provideMerge(Fixture.layer),
);

it.effect(
  "a Jones-only release invalidates both shared cache subscriptions at equal application sequence",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      const cache = yield* Materialization.ShellMaterialization;
      yield* f.send("cached");
      const sequence = yield* f.store.sequence;
      const first = yield* cache.forSubscription;
      const second = yield* cache.forSubscription;
      assert.equal((yield* first.get(f.waiter.id, sequence))?.pendingBackgroundTasks?.length, 1);
      assert.equal((yield* second.get(f.waiter.id, sequence))?.pendingBackgroundTasks?.length, 1);
      yield* makeCommit(f.sql, f.store, changes)(f.store.release(f.waiter.id, "dependency:cached"));
      assert.equal(yield* f.store.sequence, sequence);
      assert.deepEqual((yield* first.get(f.waiter.id, sequence))?.pendingBackgroundTasks, []);
      assert.deepEqual((yield* second.get(f.waiter.id, sequence))?.pendingBackgroundTasks, []);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "quiet reconnect selects equal-sequence Jones changes and emits only subscriber-visible active rows",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      yield* f.send("resume");
      const threadSequence = yield* f.store.sequence;
      const projectId = ProjectId.make("later-project");
      const commandId = CommandId.make("later-project-command");
      const stamp = DateTime.formatIso(Fixture.time);
      yield* f.sink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: Fixture.time,
        event: {
          eventId: EventId.make("later-project-event"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: stamp,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Later project event",
            workspaceRoot: "/synthetic/project",
            defaultModelSelection: null,
            scripts: [],
            createdAt: stamp,
            updatedAt: stamp,
          },
        },
      });
      const sequence = yield* f.store.sequence;
      assert.isAbove(sequence, threadSequence);
      const dependenciesBefore = (yield* f.projection.getShellSnapshot()).threads;
      yield* f.sql.withTransaction(f.store.release(f.waiter.id, "dependency:resume"));
      const ids = yield* f.store.changedThreads(sequence);
      assert.include(ids, f.waiter.id);
      const threads = (yield* f.projection.getShellSnapshot()).threads;
      const items = refreshItems(
        {
          schemaVersion: 1,
          snapshotSequence: sequence,
          projects: [],
          threads,
          archivedThreads: [],
        },
        ids,
      );
      const waiter = items.find(
        (item) => item.kind === "thread.refreshed" && item.thread.id === f.waiter.id,
      )!;
      assert(waiter.kind === "thread.refreshed");
      assert.equal(waiter.sequence, sequence);
      assert.deepEqual(waiter.thread.pendingBackgroundTasks, []);
      assert.equal(
        dependenciesBefore.find((thread) => thread.id === f.waiter.id)?.pendingBackgroundTasks
          ?.length,
        1,
      );
      assert.deepEqual(
        refreshItems(
          {
            schemaVersion: 1,
            snapshotSequence: sequence,
            projects: [],
            threads: [],
            archivedThreads: threads,
          },
          ids,
        ),
        ids.map((threadId) => ({ kind: "thread.omitted", sequence, location: "active", threadId })),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "CR-R3: the actual filtered shell subscription clears an eventlessly stopped child live and on quiet reconnect",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = {
        ...f.waiter,
        lineage: {
          rootThreadId: f.receiver.id,
          parentThreadId: f.receiver.id,
          relationshipToParent: "subagent" as const,
        },
      };
      yield* f.sink.write({
        events: [f.event({ type: "thread.metadata-updated", threadId: child.id, payload: child })],
      });
      yield* f.send("filtered-child");
      const childMayBeLive = orchestrator
        .listActiveShellIndex()
        .pipe(Effect.map((rows) => rows.find((row) => row.id === child.id)?.mayBeLive));
      assert.isTrue(yield* childMayBeLive);
      const enrichment = yield* PubSub.unbounded<Enrichment.ProjectEnrichmentChange>();
      const threadReads = Layer.mock(Threads.ThreadManagementService)({
        readShellSnapshot: orchestrator.readShellSnapshot,
        listActiveShellIndex: orchestrator.listActiveShellIndex,
        getThreadShell: orchestrator.getThreadShell,
        listActiveSubagentThreadIds: () =>
          f.projection.listActiveSubagentThreadIds().pipe(Effect.orDie),
      });
      const shellServices = Layer.mergeAll(
        Materialization.layer.pipe(Layer.provide(threadReads), Layer.provide(Events.layer)),
        threadReads,
        Events.layer,
        Layer.mock(Projects.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
        Layer.mock(Enrichment.ProjectEnrichmentService)({
          subscribeChanges: PubSub.subscribe(enrichment),
        }),
      );
      yield* Effect.gen(function* () {
        const output = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const legacyOutput = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const open = (acceptThreadRefresh: boolean, destination: typeof output) =>
          Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* subscribeOrchestrationV2Shell({
                omitIdleSubagents: true,
                acceptThreadRefresh,
                requestCompletionMarker: true,
              });
              yield* stream.pipe(Stream.runForEach((item) => Queue.offer(destination, item)));
            }),
          ).pipe(Effect.forkScoped);
        const live = yield* open(true, output);
        const legacy = yield* open(false, legacyOutput);
        const initial = yield* Queue.take(output);
        assert(initial.kind === "snapshot");
        assert.equal(
          initial.snapshot.threads.find((thread) => thread.id === child.id)?.pendingBackgroundTasks
            ?.length,
          1,
        );
        const sequence = initial.snapshot.snapshotSequence;
        assert.equal((yield* Queue.take(output)).kind, "synchronized");
        assert.equal((yield* Queue.take(legacyOutput)).kind, "snapshot");
        assert.equal((yield* Queue.take(legacyOutput)).kind, "synchronized");
        const stop = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-filtered-child"),
          threadId: child.id,
        });
        assert.deepEqual(stop.storedEvents, []);
        assert.equal(yield* f.store.sequence, sequence);
        assert.isFalse(yield* childMayBeLive);
        assert.deepEqual(
          (yield* f.projection.getThreadShell(child.id))?.pendingBackgroundTasks,
          [],
        );
        yield* TestClock.adjust("25 millis");
        const refreshed = Option.getOrThrow(
          yield* Stream.fromQueue(output).pipe(
            Stream.filter(
              (item) => item.kind === "thread.refreshed" && item.thread.id === child.id,
            ),
            Stream.runHead,
          ),
        );
        assert(refreshed.kind === "thread.refreshed");
        assert.equal(refreshed.sequence, sequence);
        assert.deepEqual(refreshed.thread.pendingBackgroundTasks, []);
        assert.isTrue(Option.isNone(yield* Queue.poll(legacyOutput)));
        yield* Fiber.interrupt(live);
        yield* Fiber.interrupt(legacy);
        // No application event occurred after the client's cursor. Reconnect still repairs its stale child row.
        const resume = (acceptThreadRefresh: boolean) =>
          Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* subscribeOrchestrationV2Shell({
                afterSequence: sequence,
                omitIdleSubagents: true,
                acceptThreadRefresh,
                requestCompletionMarker: true,
              });
              return yield* stream.pipe(
                Stream.takeUntil((item) => item.kind === "synchronized"),
                Stream.runCollect,
              );
            }),
          );
        const resumed = yield* resume(true);
        assert.isFalse(resumed.some((item) => item.kind === "snapshot"));
        assert.isTrue(
          resumed.some(
            (item) =>
              item.kind === "thread.refreshed" &&
              item.thread.id === child.id &&
              item.sequence === sequence &&
              item.thread.pendingBackgroundTasks?.length === 0,
          ),
        );
        assert.deepEqual(
          (yield* resume(false)).map((item) => item.kind),
          ["synchronized"],
        );
      }).pipe(Effect.provide(shellServices));
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "live dependency refreshes deduplicate via ShellMaterialization and quiet reconnects skip workspace reloads while omitting archived or missing threads",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const archivedId = ThreadId.make("archived-waiter");
      const missingId = ThreadId.make("missing-waiter");
      const archivedThread = {
        ...f.waiter,
        id: archivedId,
        title: "Archived waiter",
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: archivedId },
      };
      const child = {
        ...f.waiter,
        lineage: {
          rootThreadId: f.receiver.id,
          parentThreadId: f.receiver.id,
          relationshipToParent: "subagent" as const,
        },
      };
      yield* f.sink.write({
        events: [
          f.event({ type: "thread.metadata-updated", threadId: child.id, payload: child }),
          f.event({ type: "thread.created", threadId: archivedId, payload: archivedThread }),
        ],
      });
      yield* f.send("dedupe-child");
      let activeIndexCalls = 0;
      let projectListCalls = 0;
      let scalarShellCalls = 0;
      let batchShellCalls: Array<ReadonlyArray<ThreadId> | undefined> = [];
      const enrichment = yield* PubSub.unbounded<Enrichment.ProjectEnrichmentChange>();
      const threadReads = Layer.mock(Threads.ThreadManagementService)({
        readShellSnapshot: (options) =>
          Effect.sync(() => {
            batchShellCalls.push(options?.threadIds);
          }).pipe(Effect.andThen(orchestrator.readShellSnapshot(options))),
        listActiveShellIndex: () =>
          Effect.sync(() => {
            activeIndexCalls++;
          }).pipe(Effect.andThen(orchestrator.listActiveShellIndex())),
        getThreadShell: (threadId) =>
          Effect.sync(() => {
            scalarShellCalls++;
          }).pipe(Effect.andThen(orchestrator.getThreadShell(threadId))),
        listActiveSubagentThreadIds: () =>
          f.projection.listActiveSubagentThreadIds().pipe(Effect.orDie),
      });
      const shellServices = Layer.mergeAll(
        Materialization.layer.pipe(Layer.provide(threadReads), Layer.provide(Events.layer)),
        threadReads,
        Events.layer,
        Layer.mock(Projects.ProjectStoreV2)({
          listShells: () =>
            Effect.sync(() => {
              projectListCalls++;
              return [];
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
        Layer.mock(Enrichment.ProjectEnrichmentService)({
          subscribeChanges: PubSub.subscribe(enrichment),
        }),
      );
      yield* Effect.gen(function* () {
        const outputs = yield* Effect.forEach([0, 1, 2, 3], () =>
          Queue.unbounded<OrchestrationV2ShellStreamItem>(),
        );
        const fibers = yield* Effect.forEach(outputs, (destination) =>
          Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* subscribeOrchestrationV2Shell({
                omitIdleSubagents: true,
                acceptThreadRefresh: true,
                requestCompletionMarker: true,
              });
              yield* stream.pipe(Stream.runForEach((item) => Queue.offer(destination, item)));
            }),
          ).pipe(Effect.forkScoped),
        );
        let sequence = 0;
        for (const destination of outputs) {
          const initial = yield* Queue.take(destination);
          assert(initial.kind === "snapshot");
          sequence = initial.snapshot.snapshotSequence;
          assert.equal((yield* Queue.take(destination)).kind, "synchronized");
        }
        // Reset counters after the 4 initial snapshots settle.
        activeIndexCalls = 0;
        projectListCalls = 0;
        scalarShellCalls = 0;
        batchShellCalls = [];

        // Equal-sequence Jones-only release must invalidate cache and fan out from 1 shared read.
        const stop = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-dedupe-child"),
          threadId: child.id,
        });
        assert.deepEqual(stop.storedEvents, []);
        yield* TestClock.adjust("25 millis");
        for (const destination of outputs) {
          const refreshed = Option.getOrThrow(
            yield* Stream.fromQueue(destination).pipe(
              Stream.filter(
                (item) => item.kind === "thread.refreshed" && item.thread.id === child.id,
              ),
              Stream.runHead,
            ),
          );
          assert(refreshed.kind === "thread.refreshed");
          assert.equal(refreshed.sequence, sequence);
          assert.deepEqual(refreshed.thread.pendingBackgroundTasks, []);
        }
        assert.equal(activeIndexCalls, 0);
        assert.equal(projectListCalls, 0);
        assert.equal(scalarShellCalls, 0);
        assert.lengthOf(batchShellCalls, 1);
        assert.sameMembers([...(batchShellCalls[0] ?? [])], [child.id, f.receiver.id]);

        // Multi-thread live refresh including archived and missing threads uses 1 batched read across all 4 clients.
        yield* f.sink.write({
          events: [
            f.event({
              type: "thread.archived",
              threadId: archivedId,
              payload: { ...archivedThread, archivedAt: Fixture.time },
            }),
          ],
        });
        const afterArchive = yield* f.store.sequence;
        activeIndexCalls = 0;
        projectListCalls = 0;
        scalarShellCalls = 0;
        batchShellCalls = [];
        yield* changes.publish({
          threadIds: [child.id, archivedId, missingId],
          sequence: afterArchive,
        });
        yield* TestClock.adjust("25 millis");
        for (const destination of outputs) {
          const collected = yield* Stream.fromQueue(destination).pipe(
            Stream.filter(
              (
                item,
              ): item is Extract<
                OrchestrationV2ShellStreamItem,
                { kind: "thread.refreshed" | "thread.omitted" }
              > =>
                (item.kind === "thread.refreshed" || item.kind === "thread.omitted") &&
                item.sequence === afterArchive,
            ),
            Stream.take(3),
            Stream.runCollect,
          );
          const byId = new Map(
            collected.map((item) => [
              item.kind === "thread.refreshed" ? item.thread.id : item.threadId,
              item.kind,
            ]),
          );
          assert.equal(byId.get(child.id), "thread.refreshed");
          assert.equal(byId.get(archivedId), "thread.omitted");
          assert.equal(byId.get(missingId), "thread.omitted");
        }
        assert.equal(activeIndexCalls, 0);
        assert.equal(projectListCalls, 0);
        assert.equal(scalarShellCalls, 0);
        assert.lengthOf(batchShellCalls, 1);
        assert.sameMembers([...(batchShellCalls[0] ?? [])], [child.id, archivedId, missingId]);
        yield* Effect.forEach(fibers, Fiber.interrupt);

        // Record a dependency change on the archived thread too, then verify quiet reconnect.
        yield* f.sql`INSERT INTO jones_thread_result_dependencies
          (dependency_id, waiter_thread_id, target_thread_id, target_label, operation_id, state, observation_json, changed_sequence, created_at, updated_at)
          VALUES ('dependency:archived-reconnect', ${archivedId}, ${f.receiver.id}, 'Receiver', 'op:archived-reconnect', 'released', '"receiver_working"', ${afterArchive}, '2026-10-26T16:00:00.000Z', '2026-10-26T16:00:00.000Z')`;
        yield* f.sql`UPDATE jones_thread_result_dependencies SET changed_sequence = ${afterArchive} WHERE waiter_thread_id = ${child.id}`;
        activeIndexCalls = 0;
        projectListCalls = 0;
        scalarShellCalls = 0;
        batchShellCalls = [];
        const resumed = yield* Effect.scoped(
          Effect.gen(function* () {
            const stream = yield* subscribeOrchestrationV2Shell({
              afterSequence: afterArchive,
              omitIdleSubagents: true,
              acceptThreadRefresh: true,
              requestCompletionMarker: true,
            });
            return yield* stream.pipe(
              Stream.takeUntil((item) => item.kind === "synchronized"),
              Stream.runCollect,
            );
          }),
        );
        assert.equal(activeIndexCalls, 0);
        // Only loadProjectMetadataSnapshot reads projects; reconnectDependencies adds zero project reads.
        assert.equal(projectListCalls, 1);
        assert.equal(scalarShellCalls, 0);
        assert.lengthOf(batchShellCalls, 1);
        assert.sameMembers([...(batchShellCalls[0] ?? [])], [child.id, archivedId]);
        assert.isTrue(
          resumed.some(
            (item) =>
              item.kind === "thread.refreshed" &&
              item.thread.id === child.id &&
              item.sequence === afterArchive,
          ),
        );
        assert.isTrue(
          resumed.some(
            (item) =>
              item.kind === "thread.omitted" &&
              item.location === "active" &&
              item.threadId === archivedId &&
              item.sequence === afterArchive,
          ),
        );
      }).pipe(Effect.provide(shellServices));
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "pre-snapshot buffered dependency changes materialize at or above snapshotSequence instead of reusing stale cached versions",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const changes = yield* Changes.DependencyChanges;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = {
        ...f.waiter,
        lineage: {
          rootThreadId: f.receiver.id,
          parentThreadId: f.receiver.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const laterId = ThreadId.make("later-thread-for-seq");
      yield* f.sink.write({
        events: [f.event({ type: "thread.metadata-updated", threadId: child.id, payload: child })],
      });
      const enrichment = yield* PubSub.unbounded<Enrichment.ProjectEnrichmentChange>();
      let armRace = false;
      let seqBefore = 0;
      let seqAfter = 0;
      let materializationRef: Materialization.ShellMaterialization["Service"] | undefined;
      const threadReads = Layer.mock(Threads.ThreadManagementService)({
        readShellSnapshot: (options) => orchestrator.readShellSnapshot(options),
        listActiveShellIndex: () => orchestrator.listActiveShellIndex(),
        getThreadShell: (threadId) => orchestrator.getThreadShell(threadId),
        listActiveSubagentThreadIds: () =>
          f.projection.listActiveSubagentThreadIds().pipe(Effect.orDie),
      });
      const racingChanges = Layer.succeed(Changes.DependencyChanges, {
        ...changes,
        subscribe: Effect.gen(function* () {
          const subscription = yield* changes.subscribe;
          if (armRace) {
            armRace = false;
            seqBefore = yield* f.store.sequence;
            // Publish a dependency change after subscribeOrchestrationV2Shell subscribed,
            // let ShellMaterialization process invalidation, then warm ShellMaterialization.newest
            // at seqBefore before advancing the event log.
            yield* changes.publish({ threadIds: [child.id], sequence: seqBefore });
            yield* Effect.yieldNow;
            const reader = yield* materializationRef!.forSubscription;
            const warmed = yield* reader.getManyVersioned([
              { threadId: child.id, sequence: seqBefore },
            ]);
            assert.equal(warmed.get(child.id)?.version, seqBefore);
            yield* f.sink.write({
              events: [
                f.event({
                  type: "thread.created",
                  threadId: laterId,
                  payload: {
                    ...f.waiter,
                    id: laterId,
                    title: "Later event",
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: laterId,
                    },
                  },
                }),
              ],
            });
            seqAfter = yield* f.store.sequence;
          }
          return subscription;
        }).pipe(Effect.orDie),
      });
      const shellServices = Layer.mergeAll(
        Materialization.layer.pipe(Layer.provide(threadReads), Layer.provide(Events.layer)),
        racingChanges,
        threadReads,
        Events.layer,
        Layer.mock(Projects.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
        Layer.mock(Enrichment.ProjectEnrichmentService)({
          subscribeChanges: PubSub.subscribe(enrichment),
        }),
      );
      yield* Effect.gen(function* () {
        materializationRef = yield* Materialization.ShellMaterialization;
        armRace = true;
        const output = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const fiber = yield* Effect.scoped(
          Effect.gen(function* () {
            const stream = yield* subscribeOrchestrationV2Shell({
              omitIdleSubagents: true,
              acceptThreadRefresh: true,
              requestCompletionMarker: true,
            });
            yield* stream.pipe(Stream.runForEach((item) => Queue.offer(output, item)));
          }),
        ).pipe(Effect.forkScoped);
        const initial = yield* Queue.take(output);
        assert(initial.kind === "snapshot");
        const snapshotSequence = initial.snapshot.snapshotSequence;
        assert.isFalse(initial.snapshot.threads.some((thread) => thread.id === child.id));
        assert.isAbove(snapshotSequence, seqBefore);
        assert.equal(snapshotSequence, seqAfter);
        assert.equal((yield* Queue.take(output)).kind, "synchronized");
        yield* TestClock.adjust("25 millis");
        const refreshed = Option.getOrThrow(
          yield* Stream.fromQueue(output).pipe(
            Stream.filter(
              (item) => item.kind === "thread.refreshed" && item.thread.id === child.id,
            ),
            Stream.runHead,
          ),
        );
        assert(refreshed.kind === "thread.refreshed");
        assert.isAtLeast(refreshed.sequence, snapshotSequence);
        assert.equal(refreshed.sequence, seqAfter);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(shellServices));
    }).pipe(Effect.provide(runtime)),
);
