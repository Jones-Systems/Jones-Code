import { describe, assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DependencyChanges from "../threadResultDependencies/DependencyChanges.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import {
  archivedShellStreamItemFromThreadShell,
  shellStreamItemFromThreadShell,
  skipUnchangedThreadShells,
} from "../../orchestration-v2/ShellStream.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as ShellMaterialization from "./shellMaterialization.ts";
import * as Stream from "effect/Stream";
import { createShellDeliveryGuard } from "./shellDelivery.ts";
import { applyShellStreamEvent } from "../../../../../packages/client-runtime/src/state/shellReducer.ts";
import { v2ShellSnapshot } from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { advanceThreadRefreshWatermarks } from "../../../../../packages/client-runtime/src/jones/threadResultDependencies/shellRefresh.ts";
import {
  hasUnseenCompletion,
  resolveThreadAttentionStatus,
  shellAttentionInput,
} from "@t3tools/shared/jones/threadAttention";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { RecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const threadId = ThreadId.make("materialization:thread");
const shell = (title: string, archivedAt: string | null = null) =>
  ({ id: threadId, title, archivedAt }) as OrchestrationV2ThreadShell;

function boundedService<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    get(target, key) {
      if (!(key in target)) throw new Error(`Unexpected service access: ${String(key)}`);
      return Reflect.get(target, key);
    },
  }) as T;
}

const testLayer = (input: {
  readonly latest: OrchestrationEventStore.OrchestrationEventStore["Service"]["latestApplicationSequence"];
  readonly read: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"];
  readonly batch?: ThreadManagementService.ThreadManagementService["Service"]["readShellSnapshot"];
}) =>
  ShellMaterialization.layer.pipe(
    Layer.provide(
      Layer.succeed(
        OrchestrationEventStore.OrchestrationEventStore,
        boundedService<OrchestrationEventStore.OrchestrationEventStore["Service"]>({
          latestApplicationSequence: input.latest,
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        ThreadManagementService.ThreadManagementService,
        boundedService<ThreadManagementService.ThreadManagementService["Service"]>({
          getThreadShell: input.read,
          ...(input.batch === undefined ? {} : { readShellSnapshot: input.batch }),
        }),
      ),
    ),
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

it.effect.each([1, 2, 32])(
  "%i materialization subscribers share one read and preserve output",
  (subscribers) =>
    Effect.gen(function* () {
      let reads = 0;
      const value = shell("shared");
      yield* Effect.gen(function* () {
        const service = yield* ShellMaterialization.ShellMaterialization;
        const readers = yield* Effect.forEach(
          Array.from({ length: subscribers }),
          () => service.forSubscription,
        );
        const results = yield* Effect.forEach(readers, (reader) => reader.get(threadId, 12), {
          concurrency: "unbounded",
        });
        assert.deepEqual(
          results,
          Array.from({ length: subscribers }, () => value),
        );
        assert.strictEqual(reads, 1);
      }).pipe(
        Effect.provide(
          testLayer({
            latest: Effect.succeed(20),
            read: () =>
              Effect.sync(() => {
                reads++;
                return value;
              }),
          }),
        ),
      );
    }),
);

it.effect("late subscribers reuse the committed version across different event sequences", () =>
  Effect.gen(function* () {
    let reads = 0;
    let version = 20;
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const first = yield* service.forSubscription;
      const materialized = yield* first.getVersioned(threadId, 3);
      assert.strictEqual(materialized.version, 20);
      assert.strictEqual(materialized.shell?.title, "version:20");
      assert.strictEqual((yield* first.get(threadId, 3))?.title, "version:20");
      const late = yield* service.forSubscription;
      assert.strictEqual((yield* late.get(threadId, 17))?.title, "version:20");
      assert.strictEqual(reads, 1);
      version = 21;
      assert.strictEqual((yield* late.get(threadId, 21))?.title, "version:21");
      assert.strictEqual(reads, 2);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.sync(() => version),
          read: () =>
            Effect.sync(() => {
              reads++;
              return shell(`version:${version}`);
            }),
        }),
      ),
    );
  }),
);

it.effect("waits for an older in-flight read then reads a fresh version for the newer event", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const joined = yield* Deferred.make<void>();
    let version = 10;
    let reads = 0;
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const first = yield* service.forSubscription;
      const second = yield* service.forSubscription;
      const older = yield* Effect.forkChild(first.get(threadId, 10));
      yield* Deferred.await(entered);
      version = 11;
      const newer = yield* Effect.forkChild(
        Deferred.succeed(joined, undefined).pipe(Effect.andThen(second.get(threadId, 11))),
      );
      yield* Deferred.await(joined);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(older))?.title, "read:1");
      assert.strictEqual((yield* Fiber.join(newer))?.title, "read:2");
      assert.strictEqual(reads, 2);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.sync(() => version),
          read: () =>
            Effect.gen(function* () {
              const index = ++reads;
              if (index === 1) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return shell(`read:${index}`);
            }),
        }),
      ),
    );
  }),
);

it.effect("bounds the LRU at 512 and retains a subscription floor after eviction", () =>
  Effect.gen(function* () {
    let reads = 0;
    let version = 100;
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const reader = yield* service.forSubscription;
      yield* reader.get(threadId, 1);
      version = 50;
      for (let index = 0; index < 511; index++) {
        yield* reader.get(ThreadId.make(`materialization:lru:${index}`), 1);
      }
      // A hit makes threadId newest, so adding entry 513 evicts lru:0.
      yield* reader.get(threadId, 2);
      yield* reader.get(ThreadId.make("materialization:lru:511"), 1);
      assert.strictEqual(reads, 513);
      yield* reader.get(ThreadId.make("materialization:lru:0"), 1);
      assert.strictEqual(reads, 514);
      for (let index = 1; index < 512; index++) {
        yield* reader.get(ThreadId.make(`materialization:lru:${index}`), 1);
      }
      const error = yield* reader.get(threadId, 3).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ShellMaterializationVersionError");
      if (error._tag === "ShellMaterializationVersionError") {
        assert.strictEqual(error.requiredSequence, 100);
        assert.strictEqual(error.actualSequence, 50);
      }
      version = 101;
      assert.strictEqual((yield* reader.get(threadId, 4))?.title, "version:101");
      const late = yield* service.forSubscription;
      version = 40;
      assert.strictEqual((yield* late.get(threadId, 5))?.title, "version:101");
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.sync(() => version),
          read: () =>
            Effect.sync(() => {
              reads++;
              return shell(`version:${version}`);
            }),
        }),
      ),
    );
  }),
);

it.effect(
  "shares archive, removal and restore reads without changing emitted event sequences",
  () =>
    Effect.gen(function* () {
      let version = 10;
      let value: OrchestrationV2ThreadShell | null = shell("active");
      let reads = 0;
      yield* Effect.gen(function* () {
        const service = yield* ShellMaterialization.ShellMaterialization;
        const active = yield* service.forSubscription;
        const archive = yield* service.forSubscription;
        const archivedAt = "2026-10-01T00:00:00.000Z";
        const occurredAt = DateTime.makeUnsafe(archivedAt);
        const instanceId = ProviderInstanceId.make("codex");
        const states = [
          { shell: value, type: "thread.metadata-updated" },
          { shell: shell("archived", archivedAt), type: "thread.archived" },
          { shell: null, type: "thread.deleted" },
          { shell: shell("restored"), type: "thread.unarchived" },
        ] satisfies ReadonlyArray<{
          readonly shell: OrchestrationV2ThreadShell | null;
          readonly type: OrchestrationV2StoredEvent["event"]["type"];
        }>;
        for (const [index, state] of states.entries()) {
          value = state.shell;
          version = index * 10 + 10;
          const sequence = index * 10 + 1;
          const stored: OrchestrationV2StoredEvent = {
            sequence,
            commandId: null,
            event: {
              id: EventId.make(`materialization:lifecycle:${sequence}`),
              threadId,
              type: state.type,
              occurredAt,
              payload: {
                id: threadId,
                projectId: ProjectId.make("materialization:project"),
                title: value?.title ?? "deleted",
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "synthetic" },
                createdBy: "user",
                creationSource: "web",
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
                createdAt: occurredAt,
                updatedAt: occurredAt,
                archivedAt: index === 1 || index === 2 ? occurredAt : null,
                deletedAt: index === 2 ? occurredAt : null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
              },
            },
          };
          const activeItem = shellStreamItemFromThreadShell({
            stored,
            shell: yield* active.get(threadId, sequence),
          });
          const archiveItem = archivedShellStreamItemFromThreadShell({
            stored,
            shell: yield* archive.get(threadId, sequence),
          });
          assert.isTrue("sequence" in activeItem);
          if ("sequence" in activeItem) assert.strictEqual(activeItem.sequence, sequence);
          assert.strictEqual(
            activeItem.kind,
            index === 0 || index === 3 ? "thread.updated" : "thread.removed",
          );
          if (index === 0) {
            assert.isNull(archiveItem);
          } else {
            assert.strictEqual(archiveItem?.sequence, sequence);
            assert.strictEqual(
              archiveItem?.kind,
              index === 1 ? "thread.updated" : "thread.removed",
            );
          }
        }
        assert.strictEqual(reads, 4);
      }).pipe(
        Effect.provide(
          testLayer({
            latest: Effect.sync(() => version),
            read: () =>
              Effect.sync(() => {
                reads++;
                return value;
              }),
          }),
        ),
      );
    }),
);

it.effect("does not cache failures and retries the next request", () =>
  Effect.gen(function* () {
    let reads = 0;
    const failure = new OrchestratorProjectionError({ threadId });
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const reader = yield* service.forSubscription;
      assert.strictEqual(yield* reader.get(threadId, 1).pipe(Effect.flip), failure);
      assert.strictEqual((yield* reader.get(threadId, 1))?.title, "recovered");
      assert.strictEqual(reads, 2);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.succeed(1),
          read: () =>
            Effect.suspend(() =>
              ++reads === 1 ? Effect.fail(failure) : Effect.succeed(shell("recovered")),
            ),
        }),
      ),
    );
  }),
);

it.effect("falls back to unshared reads on version failure and refreshes before reusing", () =>
  Effect.gen(function* () {
    let reads = 0;
    let versionAvailable = false;
    let version = 10;
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const first = yield* service.forSubscription;
      const second = yield* service.forSubscription;
      yield* Effect.all([first.get(threadId, 1), second.get(threadId, 1)], {
        concurrency: "unbounded",
      });
      assert.strictEqual(reads, 2);
      versionAvailable = true;
      const third = yield* service.forSubscription;
      yield* third.get(threadId, 1);
      assert.strictEqual(reads, 3);
      version = 20;
      // A fallback did not establish a floor; even a qualifying cached version
      // must be bypassed once, lest it predate that unversioned read.
      assert.strictEqual((yield* first.get(threadId, 2))?.title, "version:20");
      assert.strictEqual(reads, 4);
      yield* first.get(threadId, 3);
      assert.strictEqual(reads, 4);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.suspend(() =>
            versionAvailable
              ? Effect.succeed(version)
              : Effect.fail(new PersistenceSqlError({ operation: "synthetic-version-read" })),
          ),
          read: () =>
            Effect.sync(() => {
              reads++;
              return shell(`version:${version}`);
            }),
        }),
      ),
    );
  }),
);

it.effect("canceling the first waiter does not cancel the shared read or another waiter", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const secondEntered = yield* Deferred.make<void>();
    let reads = 0;
    let finished = 0;
    yield* Effect.gen(function* () {
      const service = yield* ShellMaterialization.ShellMaterialization;
      const first = yield* service.forSubscription;
      const second = yield* service.forSubscription;
      const canceled = yield* Effect.forkChild(first.get(threadId, 1));
      yield* Deferred.await(entered);
      const survivor = yield* Effect.forkChild(
        Deferred.succeed(secondEntered, undefined).pipe(Effect.andThen(second.get(threadId, 1))),
      );
      yield* Deferred.await(secondEntered);
      yield* Fiber.interrupt(canceled);
      assert.strictEqual(finished, 0);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(survivor))?.title, "survivor");
      assert.strictEqual(reads, 1);
      assert.strictEqual(finished, 1);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.succeed(1),
          read: () =>
            Effect.gen(function* () {
              reads++;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return shell("survivor");
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  finished++;
                }),
              ),
            ),
        }),
      ),
    );
  }),
);

it.effect(
  "service close interrupts pending reads and prevents reuse of retained cached values",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        let finished = false;
        const lifetime = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const context = yield* Layer.build(
          testLayer({
            latest: Effect.succeed(1),
            read: (id) =>
              id === threadId
                ? Effect.succeed(shell("cached"))
                : Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.ensuring(
                      Effect.sync(() => {
                        finished = true;
                      }),
                    ),
                  ),
          }),
        ).pipe(Scope.provide(lifetime));
        const service = Context.get(context, ShellMaterialization.ShellMaterialization);
        const reader = yield* service.forSubscription;
        yield* reader.get(threadId, 1);
        const pending = yield* Effect.forkChild(
          reader.get(ThreadId.make("materialization:blocked"), 1),
        );
        yield* Deferred.await(entered);
        yield* Scope.close(lifetime, Exit.void);
        assert.isTrue(Exit.isFailure(yield* Fiber.await(pending)));
        assert.isTrue(finished);
        assert.isTrue(Exit.isFailure(yield* reader.get(threadId, 1).pipe(Effect.exit)));
      }),
    ),
);

it.effect("separate environment layers never reuse another environment's shell", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const contexts = yield* Effect.forEach(["first environment", "second environment"], (title) =>
        Layer.build(
          testLayer({ latest: Effect.succeed(10), read: () => Effect.succeed(shell(title)) }),
        ),
      );
      const readers = yield* Effect.forEach(
        contexts,
        (context) =>
          Context.get(context, ShellMaterialization.ShellMaterialization).forSubscription,
      );
      assert.strictEqual((yield* readers[0]!.get(threadId, 1))?.title, "first environment");
      assert.strictEqual((yield* readers[1]!.get(threadId, 1))?.title, "second environment");
    }),
  ),
);

it.effect("service close releases a waiter even when its read fiber has not started", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lifetime = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const context = yield* Layer.build(
        testLayer({ latest: Effect.succeed(1), read: () => Effect.never }),
      ).pipe(Scope.provide(lifetime));
      const reader = yield* Context.get(context, ShellMaterialization.ShellMaterialization)
        .forSubscription;
      const waiter = yield* Effect.forkChild(reader.get(threadId, 1), { startImmediately: true });
      yield* Scope.close(lifetime, Exit.void);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(waiter)));
    }),
  ),
);

const batchOther = ThreadId.make("materialization:batch-other");
const batchThird = ThreadId.make("materialization:batch-third");
const request = (id: ThreadId, sequence = 10) => ({ threadId: id, sequence });
const batchSnapshot = (ids: ReadonlyArray<ThreadId>) => ({
  schemaVersion: 1 as const,
  snapshotSequence: 9999,
  threads: ids.map((id) => ({ ...shell(`batch:${id}`), id })),
  archivedThreads: [],
});

it.effect(
  "overlapping batches and scalar callers share per-thread reservations without redundant reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const thirdEntered = yield* Deferred.make<void>();
        const batches: Array<ReadonlyArray<ThreadId>> = [];
        const scalars: ThreadId[] = [];
        yield* Effect.gen(function* () {
          const service = yield* ShellMaterialization.ShellMaterialization;
          const first = yield* service.forSubscription;
          const second = yield* service.forSubscription;
          const initial = yield* Effect.forkChild(
            first.getMany([request(threadId, 3), request(batchOther), request(threadId, 10)]),
          );
          yield* Deferred.await(entered);
          const scalar = yield* Effect.forkChild(second.get(batchOther, 7));
          const overlap = yield* Effect.forkChild(
            second.getMany([request(batchOther), request(batchThird)]),
          );
          yield* Deferred.await(thirdEntered);
          yield* Deferred.succeed(release, undefined);
          assert.sameMembers([...(yield* Fiber.join(initial)).keys()], [threadId, batchOther]);
          assert.equal((yield* Fiber.join(scalar))?.title, `batch:${batchOther}`);
          assert.equal((yield* Fiber.join(overlap)).get(batchThird)?.title, "scalar third");
          assert.deepEqual(batches, [[threadId, batchOther]]);
          assert.deepEqual(scalars, [batchThird]);
        }).pipe(
          Effect.provide(
            testLayer({
              latest: Effect.succeed(10),
              read: (id) =>
                Effect.sync(() => {
                  scalars.push(id);
                  return { ...shell("scalar third"), id };
                }).pipe(Effect.tap(() => Deferred.succeed(thirdEntered, undefined))),
              batch: (options) =>
                Effect.sync(() => {
                  const ids = options?.threadIds ?? [];
                  batches.push([...ids]);
                  return Deferred.await(release).pipe(Effect.as(batchSnapshot(ids)));
                }).pipe(Effect.tap(() => Deferred.succeed(entered, undefined))),
            }),
          ),
        );
      }),
    ),
);

it.effect("batch generation drift retries only the invalidated member", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const scalars: ThreadId[] = [];
      let batches = 0;
      const dependencyLayer = DependencyChanges.layer;
      const base = testLayer({
        latest: Effect.succeed(10),
        read: (id) =>
          Effect.sync(() => {
            scalars.push(id);
            return { ...shell("fresh generation"), id };
          }),
        batch: (options) =>
          Effect.sync(() => {
            batches++;
            return Effect.succeed(batchSnapshot(options?.threadIds ?? []));
          }).pipe(
            Effect.tap(() => Deferred.succeed(entered, undefined)),
            Effect.tap(() => Deferred.await(release)),
          ),
      }).pipe(Layer.provideMerge(dependencyLayer));
      yield* Effect.gen(function* () {
        const service = yield* ShellMaterialization.ShellMaterialization;
        const changes = yield* DependencyChanges.DependencyChanges;
        const reader = yield* service.forSubscription;
        const pending = yield* Effect.forkChild(
          reader.getMany([request(threadId), request(batchOther)]),
        );
        yield* Deferred.await(entered);
        yield* changes.publish({ threadIds: [threadId], sequence: 10 });
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(pending);
        assert.equal(result.get(threadId)?.title, "fresh generation");
        assert.equal(result.get(batchOther)?.title, `batch:${batchOther}`);
        assert.equal(batches, 1);
        assert.deepEqual(scalars, [threadId]);
      }).pipe(Effect.provide(base));
    }),
  ),
);

it.effect(
  "batch floors survive scalar cache eviction and reject an unproved newer snapshot DTO",
  () =>
    Effect.gen(function* () {
      let version = 30;
      yield* Effect.gen(function* () {
        const reader = yield* (yield* ShellMaterialization.ShellMaterialization).forSubscription;
        yield* reader.getMany([request(threadId), request(batchOther)]);
        for (let i = 0; i < 513; i++) yield* reader.get(ThreadId.make(`batch-eviction:${i}`), 1);
        version = 10;
        const exit = yield* reader
          .getMany([request(threadId, 1), request(batchOther, 1)])
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit))
          assert.include(Cause.pretty(exit.cause), "required committed sequence");
      }).pipe(
        Effect.provide(
          testLayer({
            latest: Effect.sync(() => version),
            read: (id) => Effect.succeed({ ...shell("eviction"), id }),
            batch: (options) =>
              Effect.succeed(Effect.succeed(batchSnapshot(options?.threadIds ?? []))),
          }),
        ),
      );
    }),
);

it.effect(
  "typed aggregate failure attributes versioned scalar errors and releases healthy joined waiters",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const error = new OrchestratorProjectionError({ threadId, cause: "corrupt scalar" });
        const reads: ThreadId[] = [];
        let fail = true;
        yield* Effect.gen(function* () {
          const service = yield* ShellMaterialization.ShellMaterialization;
          const reader = yield* service.forSubscription;
          const otherReader = yield* service.forSubscription;
          const pending = yield* Effect.forkChild(
            reader.getMany([request(threadId), request(batchOther)]).pipe(Effect.exit),
          );
          yield* Deferred.await(entered);
          const healthy = yield* Effect.forkChild(otherReader.get(batchOther, 10));
          yield* Deferred.succeed(release, undefined);
          const exit = yield* Fiber.join(pending);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) assert.deepEqual(Cause.squash(exit.cause), error);
          assert.equal((yield* Fiber.join(healthy))?.title, "healthy scalar");
          assert.sameMembers(reads, [threadId, batchOther]);
          fail = false;
          assert.equal((yield* reader.get(threadId, 10))?.title, "healthy scalar");
          assert.equal(reads.filter((id) => id === threadId).length, 2);
        }).pipe(
          Effect.provide(
            testLayer({
              latest: Effect.succeed(10),
              read: (id) =>
                Effect.suspend(() => {
                  reads.push(id);
                  return id === threadId && fail
                    ? Effect.fail(error)
                    : Effect.succeed({ ...shell("healthy scalar"), id });
                }),
              batch: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Effect.fail(error)),
                ),
            }),
          ),
        );
      }),
    ),
);

it.effect("batch defects propagate without scalar recovery and never strand later requests", () =>
  Effect.gen(function* () {
    const defect = new Error("synthetic batch defect");
    let scalarReads = 0;
    let broken = true;
    yield* Effect.gen(function* () {
      const reader = yield* (yield* ShellMaterialization.ShellMaterialization).forSubscription;
      const exit = yield* reader
        .getMany([request(threadId), request(batchOther)])
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) assert.equal(Cause.squash(exit.cause), defect);
      assert.equal(scalarReads, 0);
      broken = false;
      const result = yield* reader.getMany([request(threadId), request(batchOther)]);
      assert.equal(result.size, 2);
      assert.equal(scalarReads, 0);
    }).pipe(
      Effect.provide(
        testLayer({
          latest: Effect.succeed(10),
          read: () =>
            Effect.sync(() => {
              scalarReads++;
              return null;
            }),
          batch: (options) =>
            Effect.suspend(() =>
              broken
                ? Effect.die(defect)
                : Effect.succeed(Effect.succeed(batchSnapshot(options?.threadIds ?? []))),
            ),
        }),
      ),
    );
  }),
);

it.effect(
  "canceling a batch waiter leaves its environment flight alive for another subscriber",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let finished = false;
        let batches = 0;
        yield* Effect.gen(function* () {
          const service = yield* ShellMaterialization.ShellMaterialization;
          const first = yield* service.forSubscription;
          const second = yield* service.forSubscription;
          const canceled = yield* Effect.forkChild(
            first.getMany([request(threadId), request(batchOther)]),
          );
          yield* Deferred.await(entered);
          const retained = yield* Effect.forkChild(
            second.getMany([request(batchOther), request(threadId)]),
            { startImmediately: true },
          );
          yield* Fiber.interrupt(canceled);
          assert.isFalse(finished);
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(retained)).size, 2);
          assert.equal(batches, 1);
          assert.isTrue(finished);
        }).pipe(
          Effect.provide(
            testLayer({
              latest: Effect.succeed(10),
              read: () => Effect.die("unexpected scalar"),
              batch: (options) =>
                Effect.sync(() => {
                  batches++;
                  return Effect.succeed(batchSnapshot(options?.threadIds ?? []));
                }).pipe(
                  Effect.tap(() => Deferred.succeed(entered, undefined)),
                  Effect.tap(() => Deferred.await(release)),
                  Effect.ensuring(
                    Effect.sync(() => {
                      finished = true;
                    }),
                  ),
                ),
            }),
          ),
        );
      }),
    ),
);

it.effect("batch service shutdown before worker start settles every owned reservation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lifetime = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const context = yield* Layer.build(
        testLayer({
          latest: Effect.succeed(10),
          read: () => Effect.never,
          batch: () => Effect.never,
        }),
      ).pipe(Scope.provide(lifetime));
      const reader = yield* Context.get(context, ShellMaterialization.ShellMaterialization)
        .forSubscription;
      const waiter = yield* Effect.forkChild(
        reader.getMany([request(threadId), request(batchOther)]),
        { startImmediately: true },
      );
      yield* Scope.close(lifetime, Exit.void);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(waiter)));
      assert.isTrue(
        Exit.isFailure(
          yield* reader.getMany([request(threadId), request(batchOther)]).pipe(Effect.exit),
        ),
      );
    }),
  ),
);

const batchArchivedAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
it.effect("batch results preserve archived shells and successful absence independently", () =>
  Effect.gen(function* () {
    const reader = yield* (yield* ShellMaterialization.ShellMaterialization).forSubscription;
    const result = yield* reader.getMany([request(threadId), request(batchOther)]);
    assert.equal(result.get(threadId)?.archivedAt, batchArchivedAt);
    assert.equal(result.get(batchOther), null);
    assert.deepEqual([...result.keys()], [threadId, batchOther]);
  }).pipe(
    Effect.provide(
      testLayer({
        latest: Effect.succeed(10),
        read: () => Effect.die("unexpected scalar"),
        batch: () =>
          Effect.succeed(
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 9999,
              threads: [],
              archivedThreads: [{ ...shell("archived batch"), archivedAt: batchArchivedAt }],
            }),
          ),
      }),
    ),
  ),
);

it.effect(
  "versioned batches retain committed row watermarks and share the legacy point/batch cache",
  () =>
    Effect.gen(function* () {
      let batchReads = 0;
      let scalarReads = 0;
      yield* Effect.gen(function* () {
        const reader = yield* (yield* ShellMaterialization.ShellMaterialization).forSubscription;
        const rows = yield* reader.getManyVersioned([request(threadId, 3), request(batchOther, 7)]);
        assert.equal(rows.size, 2);
        assert.equal(rows.get(threadId)?.version, 20);
        assert.equal(rows.get(batchOther)?.version, 20);
        assert.equal(rows.get(threadId)?.shell?.title, `batch:${threadId}`);
        assert.equal(rows.get(batchOther)?.shell?.title, `batch:${batchOther}`);
        const point = yield* reader.getVersioned(threadId, 8);
        assert.equal(point.version, 20);
        assert.strictEqual(point.shell, rows.get(threadId)?.shell);
        assert.strictEqual(
          (yield* reader.getMany([request(batchOther, 9)])).get(batchOther),
          rows.get(batchOther)?.shell,
        );
        assert.strictEqual(yield* reader.get(threadId, 10), rows.get(threadId)?.shell);
        assert.equal(batchReads, 1);
        assert.equal(scalarReads, 0);
      }).pipe(
        Effect.provide(
          testLayer({
            latest: Effect.succeed(20),
            read: () =>
              Effect.sync(() => {
                scalarReads++;
                return shell("unexpected scalar");
              }),
            batch: (options) =>
              Effect.sync(() => {
                batchReads++;
                return Effect.succeed(batchSnapshot(options?.threadIds ?? []));
              }),
          }),
        ),
      );
    }),
);

describe("shell delivery", () => {
  const id = ThreadId.make("delivery:thread");
  const now = DateTime.makeUnsafe("2026-11-06T22:58:00Z");
  const thread: OrchestrationV2ThreadShell = {
    id,
    projectId: ProjectId.make("project"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make("current-run"),
    activeRunId: RunId.make("current-run"),
    latestRunCompletedAt: null,
    lastVisitedAt: DateTime.makeUnsafe("2026-11-06T22:57:00Z"),
    status: "starting",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
  const updated = (
    sequence: number,
  ): Extract<OrchestrationV2ShellStreamItem, { kind: "thread.updated" }> => ({
    kind: "thread.updated",
    sequence,
    location: "active",
    thread,
  });
  const refreshed = (sequence: number): OrchestrationV2ShellStreamItem => ({
    kind: "thread.refreshed",
    sequence,
    location: "active",
    thread: { ...thread, status: "completed", latestRunCompletedAt: now, activeRunId: null },
  });

  it.effect.each(["live-first", "refresh-first", "refresh-last"] as const)(
    "keeps the client Working when an older refresh races a newer start (%s)",
    (order) =>
      Effect.gen(function* () {
        const delivery = createShellDeliveryGuard();
        const first = delivery.record(updated(100), 101);
        const duplicate = delivery.record(updated(101), 101);
        const stale = refreshed(100);
        const steps =
          order === "live-first"
            ? [first, stale, duplicate]
            : order === "refresh-first"
              ? [stale, first, duplicate]
              : [first, duplicate, stale];
        const output = yield* Stream.fromIterable(steps).pipe(
          Stream.rechunk(1),
          Stream.filter(delivery.accepts),
          (merged) => skipUnchangedThreadShells(merged, { canSuppress: delivery.canSuppress }),
          Stream.runCollect,
        );
        let snapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 99,
          threads: [{ ...thread, status: "completed" as const, latestRunCompletedAt: now }],
        };
        let watermarks: ReadonlyMap<ThreadId, number> = new Map();
        for (const item of output) {
          // The reducer applies row events only; resume markers carry no row state.
          if (
            item.kind === "snapshot" ||
            item.kind === "synchronized" ||
            item.kind === "snapshot-required"
          )
            continue;
          const next = applyShellStreamEvent(snapshot, item, new Map(), watermarks);
          watermarks = advanceThreadRefreshWatermarks(watermarks, snapshot, item, new Map());
          snapshot = next;
        }
        assert.strictEqual(snapshot.threads[0]?.status, "starting");
        const attention = shellAttentionInput(snapshot.threads[0]!);
        assert.strictEqual(resolveThreadAttentionStatus(attention), "working");
        assert.isFalse(hasUnseenCompletion(attention));
        assert.strictEqual(first.sequence, 100);
        // Materialization 101 is a per-thread floor, not a global replay cursor.
        const other = { ...updated(101), thread: { ...thread, id: ThreadId.make("other") } };
        assert.isTrue(delivery.accepts(other));
      }),
  );

  it("allows derived updates at equal versions and rejects stale removals and omissions", () => {
    const delivery = createShellDeliveryGuard();
    assert.isTrue(delivery.accepts(delivery.record(updated(100), 101)));
    assert.isTrue(delivery.accepts(refreshed(101)));
    for (const kind of ["thread.removed", "thread.omitted"] as const) {
      assert.isFalse(delivery.accepts({ kind, sequence: 100, location: "active", threadId: id }));
      assert.isTrue(delivery.accepts({ kind, sequence: 101, location: "active", threadId: id }));
    }
  });

  it("rejects an older live read delivered after a newer refresh", () => {
    const delivery = createShellDeliveryGuard();
    const pending = delivery.record(updated(100), 100);
    assert.isTrue(delivery.accepts(refreshed(101)));
    assert.isFalse(delivery.accepts(pending));
    assert.isTrue(delivery.accepts(delivery.record(updated(101), 102)));
  });
});

describe("shell materialization snapshot", () => {
  function boundedService<T extends object>(methods: Partial<T>): T {
    return new Proxy(methods, {
      get(target, key) {
        if (!(key in target)) throw new Error(`Unexpected service access: ${String(key)}`);
        return Reflect.get(target, key);
      },
    }) as T;
  }

  it.effect(
    "file-backed WAL fixes the version before the nested shell read on the same connection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // The enclosing scope closes the SQLite layer and workers before removing
        // this unique synthetic fixture, including on failure or interruption.
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-shell-snapshot-" });
        const database = SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"));
        const stores = Layer.mergeAll(ProjectionStore.layer, OrchestrationEventStore.layer).pipe(
          Layer.provideMerge(database),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const events = yield* OrchestrationEventStore.OrchestrationEventStore;
          const threadId = ThreadId.make("materialization:wal");
          const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
          const instanceId = ProviderInstanceId.make("codex");
          const created: RecordedLifecycleEvent = {
            id: EventId.make("materialization:wal:created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("materialization:project"),
              title: "before writer commit",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "synthetic" },
              createdBy: "user",
              creationSource: "web",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
            },
          };
          const updated: RecordedLifecycleEvent = {
            ...created,
            id: EventId.make("materialization:wal:updated"),
            type: "thread.metadata-updated",
            payload: { ...created.payload, title: "after writer commit" },
          };
          const commit = (event: RecordedLifecycleEvent) =>
            sql.withTransaction(
              Effect.gen(function* () {
                const stored = yield* events.appendAgentEvents({ events: [event] });
                yield* projections.apply(event);
                return stored[0]!.sequence;
              }),
            );
          const firstSequence = yield* commit(created);
          const versionRead = yield* Deferred.make<void>();
          const writerCommitted = yield* Deferred.make<
            void,
            Effect.Error<ReturnType<typeof commit>>
          >();
          // Spawn outside the reader context: this writer must commit while the
          // materialization holds its read snapshot open across both reads.
          const writer = yield* Effect.forkChild(
            Effect.gen(function* () {
              yield* Deferred.await(versionRead);
              const sequence = yield* commit(updated);
              yield* Deferred.succeed(writerCommitted, undefined);
              return sequence;
            }).pipe(
              // oxlint-disable-next-line effecttsgo/on-exit-failure-to-on-error -- legacy Jones finalizer inspects the whole exit
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? Deferred.failCause(writerCommitted, exit.cause)
                  : Effect.void,
              ),
            ),
          );
          const order: string[] = [];
          let reads = 0;
          let nestedStatements = 0;
          let readerTransactions = 0;
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (time, exit) => {
                if (
                  span.name === "sql.transaction" &&
                  span.attributes.get("db.connection") === "reader"
                ) {
                  readerTransactions++;
                }
                end(time, exit);
              };
              return span;
            },
          });
          const threadManagement = boundedService<
            ThreadManagementService.ThreadManagementService["Service"]
          >({
            getThreadShell: (id) =>
              Effect.gen(function* () {
                reads++;
                order.push("shell");
                const outer = yield* Effect.serviceOption(sql.transactionService);
                assert.isTrue(Option.isSome(outer));
                const capture: Statement.Transformer = (statement, _sql, fiber) => {
                  const nested = Context.getOption(fiber.context, sql.transactionService);
                  assert.isTrue(Option.isSome(nested));
                  if (Option.isSome(outer) && Option.isSome(nested)) {
                    assert.strictEqual(nested.value[0], outer.value[0]);
                    assert.isAbove(nested.value[1], outer.value[1]);
                    nestedStatements++;
                  }
                  return Effect.succeed(statement);
                };
                return yield* projections.getThreadShell(id).pipe(
                  Effect.provideService(Statement.CurrentTransformer, capture),
                  Effect.mapError(
                    (cause) => new OrchestratorProjectionError({ threadId: id, cause }),
                  ),
                );
              }),
          });
          const versionedEvents = boundedService<
            OrchestrationEventStore.OrchestrationEventStore["Service"]
          >({
            latestApplicationSequence: Effect.gen(function* () {
              order.push("version");
              const sequence = yield* events.latestApplicationSequence;
              if (order.length === 1) {
                yield* Deferred.succeed(versionRead, undefined);
                yield* Deferred.await(writerCommitted).pipe(Effect.orDie);
              }
              return sequence;
            }),
          });
          yield* Effect.gen(function* () {
            const service = yield* ShellMaterialization.ShellMaterialization;
            const reader = yield* service.forSubscription;
            const before = yield* reader.get(threadId, firstSequence);
            assert.strictEqual(before?.title, "before writer commit");
            assert.deepEqual(order, ["version", "shell"]);
            assert.isAbove(readerTransactions, 0);
            assert.isAbove(nestedStatements, 0);
            const nextSequence = yield* Fiber.join(writer);
            assert.isAbove(nextSequence, firstSequence);
            const after = yield* reader.get(threadId, nextSequence);
            assert.strictEqual(after?.title, "after writer commit");
            assert.strictEqual(reads, 2);
            assert.deepEqual(order, ["version", "shell", "version", "shell"]);
          }).pipe(
            Effect.provide(ShellMaterialization.layer),
            Effect.provideService(
              ThreadManagementService.ThreadManagementService,
              threadManagement,
            ),
            Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, versionedEvents),
            Effect.withTracer(tracer),
          );
        }).pipe(Effect.provide(stores));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
