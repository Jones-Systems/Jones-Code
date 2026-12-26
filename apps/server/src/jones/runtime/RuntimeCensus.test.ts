import * as NodeServices from "@effect/platform-node/NodeServices";
import { makeLocalFileTracer, type TraceRecord } from "@t3tools/shared/observability";
import { keepRoutineSample } from "@t3tools/shared/routineSpan";
import * as Tracer from "effect/Tracer";
import { findReplayFixture, runReplayFixture } from "../../../testkit/ProviderReplayFixtures.ts";
import { ClaudeOrchestratorReplayHarness } from "../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import * as RecordedMetadata from "../legacyBootstrap/RecordedMetadata.ts";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, it } from "@effect/vitest";
import { EventId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { makeSessionResidencyObserver } from "./ProviderSessionResidency.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  runtimeBinding,
  requestedRuntimeIdentity,
  unobservedRuntimeIdentity,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type * as RuntimeObservation from "../provider/observations/ProviderThreadRuntimeObservation.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import * as RuntimeCensus from "./RuntimeCensus.ts";
import type { CurrentThreadRuntimeAttachment } from "./CurrentThreadRuntimeAttachment.ts";

const fixture = workModeFixture();
const provider = {
  ...fixture.providerThreads[0]!,
  runtimeIdentity: {
    runtimeGeneration: "actual-incarnation",
    evidenceRevision: 7,
    requested: requestedRuntimeIdentity(
      fixture.thread.modelSelection,
      fixture.providerThreads[0]!.driver,
    ),
    observed: unobservedRuntimeIdentity(),
  },
};
const binding = runtimeBinding(provider, "actual-incarnation")!;
const commit = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.gen(function* () {
    const sink = yield* Effect.serviceOption(EventSink.EventSinkV2);
    if (Option.isSome(sink)) yield* sink.value.write({ events });
    else {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* Effect.forEach(events, (event) => projections.apply(event), { discard: true });
    }
  });
const seed = (running = false) =>
  commit([
    {
      id: EventId.make("census:thread"),
      type: "thread.created",
      threadId: fixture.thread.id,
      occurredAt: fixture.thread.createdAt,
      payload: fixture.thread,
    },
    {
      id: EventId.make("census:provider"),
      type: "provider-thread.updated",
      threadId: fixture.thread.id,
      occurredAt: provider.updatedAt,
      payload: provider,
    },
    {
      id: EventId.make("census:run"),
      type: "run.created",
      threadId: fixture.thread.id,
      occurredAt: fixture.thread.createdAt,
      payload: {
        ...fixture.runs[0]!,
        ...(running ? { status: "running" as const, completedAt: null } : {}),
      },
    },
  ]);
const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);
const sqlite = Layer.mergeAll(
  stores,
  SqlitePersistence.layerMemory,
  EventSink.layer.pipe(Layer.provide(Layer.merge(stores, SqlitePersistence.layerMemory))),
);
const cases = [
  { storage: "sqlite", layer: sqlite },
  { storage: "memory", layer: ProjectionStore.layerMemory },
];
const ports = (input: {
  readonly attachment?: Effect.Effect<CurrentThreadRuntimeAttachment>;
  readonly observation?: Effect.Effect<RuntimeObservation.ProviderRuntimeObservation>;
}) =>
  Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
    checkCompatible: () => Effect.void,
    holdForTurnStart: (_input, effect) => effect,
    isMcpCallerAttached: () => Effect.succeed(false),
    releaseUnlessBusy: () => Effect.die("Unexpected releaseUnlessBusy"),
    forgetLoadedProviderThread: () => Effect.die("Unexpected provider retirement"),
    otherWorkingThreads: () => Effect.die("Unexpected otherWorkingThreads"),
    subscribePromptSuggestion: () => Stream.empty,
    isLive: () => Effect.die("A census must use captured runtime attachment evidence"),
    shutdown: Effect.void,
    open: () => Effect.die("A census must never open a provider"),
    get: () => Effect.succeedNone,
    close: () => Effect.die("A census must never close a provider"),
    closeInstance: () => Effect.die("A census must never close a provider instance"),
    release: () => Effect.die("A census must never release a provider"),
    detach: () => Effect.die("A census must never detach a provider"),
    readCurrentThreadRuntimeAttachment: () =>
      input.attachment ??
      Effect.succeed({
        status: "attached",
        binding,
        evidenceRevision: 7,
        observedAt: "1970-01-01T00:00:00.000Z",
        isCurrent: Effect.succeed(true),
        physicalIncarnation: {
          status: "unknown",
          reason: "physical_incarnation_capture_unavailable",
        },
      }),
    observeThreadActivity: () =>
      input.observation ??
      DateTime.now.pipe(
        Effect.map((now) => ({
          status: "monitoring",
          binding,
          observedAt: DateTime.formatIso(now),
          backgroundCoverage: "complete",
        })),
      ),
  });

it.effect.each(cases)(
  "$storage: application census excludes archived/deleted threads and scopes projects",
  ({ layer }) =>
    Effect.gen(function* () {
      yield* seed(true);
      const extra = ["archive", "delete", "other"] as const;
      yield* commit(
        extra.map((kind) => {
          const id = ThreadId.make(`census-${kind}`);
          return {
            id: EventId.make(`census:${kind}`),
            type: "thread.created" as const,
            threadId: id,
            occurredAt: fixture.thread.createdAt,
            payload: {
              ...fixture.thread,
              id,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
              projectId:
                kind === "other" ? ProjectId.make("other-project") : fixture.thread.projectId,
              archivedAt: kind === "archive" ? fixture.thread.createdAt : null,
              deletedAt: kind === "delete" ? fixture.thread.createdAt : null,
            },
          };
        }),
      );
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const getCandidates = projections.getOperatingCountsCandidates;
      if (getCandidates === undefined)
        return yield* Effect.die("The candidate fixture requires its real projection census");
      assert.equal((yield* getCandidates()).threads.length, 2);
      const scoped = yield* getCandidates({
        projectId: fixture.thread.projectId,
      });
      assert.deepEqual(
        scoped.threads.map((thread) => thread.id),
        [fixture.thread.id],
      );
      assert.equal(scoped.threads[0]!.activityRunStatus, "running");
      assert.equal(scoped.snapshotSequence, 6);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(cases)(
  "$storage: native application observations retain unknown external background coverage",
  ({ layer }) =>
    Effect.gen(function* () {
      yield* seed();
      const census = yield* RuntimeCensus.RuntimeCensus;
      const counts = yield* census.readOperatingCounts(fixture.thread.projectId);
      assert.equal(counts.total, 1);
      assert.equal(counts.operating, 1);
      assert.equal(counts.backgroundOperating, 1);
      assert.equal(counts.backgroundUnknown, 0);
      assert.equal(counts.applicationCensusCoverage, "complete");
      assert.equal(counts.countScope, "application");
      assert.equal(counts.nativeBackgroundCoverage, "unknown");
    }).pipe(
      Effect.provide(RuntimeCensus.layer.pipe(Layer.provideMerge(Layer.merge(layer, ports({}))))),
    ),
);

it.effect.each(cases)(
  "$storage: an empty application census never attests external provider coverage",
  ({ layer }) =>
    Effect.gen(function* () {
      const census = yield* RuntimeCensus.RuntimeCensus;
      const counts = yield* census.readOperatingCounts();
      assert.equal(counts.total, 0);
      assert.equal(counts.applicationCensusCoverage, "complete");
      assert.equal(counts.nativeBackgroundCoverage, "unknown");
    }).pipe(
      Effect.provide(RuntimeCensus.layer.pipe(Layer.provideMerge(Layer.merge(layer, ports({}))))),
    ),
);

it.effect.each(cases)(
  "$storage: unavailable native activity does not promote projected running work",
  ({ layer }) =>
    Effect.gen(function* () {
      yield* seed(true);
      const census = yield* RuntimeCensus.RuntimeCensus;
      const counts = yield* census.readOperatingCounts();
      assert.equal(counts.operating, 0);
      assert.equal(counts.foregroundUnknown, 1);
      assert.equal(counts.backgroundUnknown, 1);
    }).pipe(
      Effect.provide(
        RuntimeCensus.layer.pipe(
          Layer.provideMerge(
            Layer.merge(
              layer,
              ports({
                observation: Effect.succeed({
                  status: "unknown",
                  reason: "native_activity_unsupported",
                }),
              }),
            ),
          ),
        ),
      ),
    ),
);

it.effect.each(cases)(
  "$storage: replacement after native sampling invalidates the whole count read",
  ({ layer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const current = yield* Ref.make(true);
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const dependencies = ports({
          attachment: Effect.succeed({
            status: "attached",
            binding,
            evidenceRevision: 7,
            observedAt: "1970-01-01T00:00:00.000Z",
            isCurrent: Ref.get(current),
            physicalIncarnation: {
              status: "unknown",
              reason: "physical_incarnation_capture_unavailable",
            },
          }),
          observation: Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return {
              status: "monitoring",
              binding,
              observedAt: DateTime.formatIso(yield* DateTime.now),
              backgroundCoverage: "complete",
            } as const;
          }),
        });
        yield* Effect.gen(function* () {
          yield* seed();
          const census = yield* RuntimeCensus.RuntimeCensus;
          const sampling = yield* census.readOperatingCounts().pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          yield* Ref.set(current, false);
          yield* Deferred.succeed(resume, undefined);
          const failure = yield* Fiber.join(sampling).pipe(Effect.flip);
          assert.equal(failure.reason, "census_changed");
        }).pipe(
          Effect.provide(
            RuntimeCensus.layer.pipe(Layer.provideMerge(Layer.merge(layer, dependencies))),
          ),
        );
      }),
    ),
);

it.effect("sqlite: a projection read failure remains unavailable instead of returning zero", () =>
  Effect.gen(function* () {
    yield* seed();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{"invalid":true}'`;
    const census = yield* RuntimeCensus.RuntimeCensus;
    const failure = yield* census.readOperatingCounts().pipe(Effect.flip);
    assert.equal(failure.reason, "census_unavailable");
  }).pipe(
    Effect.provide(RuntimeCensus.layer.pipe(Layer.provideMerge(Layer.merge(sqlite, ports({}))))),
  ),
);

it.effect.each(cases)(
  "$storage: application changes during native sampling fail rather than mix snapshots",
  ({ layer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const dependencies = ports({
          observation: Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return {
              status: "monitoring",
              binding,
              observedAt: DateTime.formatIso(yield* DateTime.now),
              backgroundCoverage: "complete",
            } as const;
          }),
        });
        yield* Effect.gen(function* () {
          yield* seed();
          const census = yield* RuntimeCensus.RuntimeCensus;
          const sampling = yield* census.readOperatingCounts().pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          const id = ThreadId.make("census-new-thread");
          yield* commit([
            {
              id: EventId.make("census:new-thread"),
              type: "thread.created",
              threadId: id,
              occurredAt: fixture.thread.createdAt,
              payload: {
                ...fixture.thread,
                id,
                activeProviderThreadId: null,
                lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
              },
            },
          ]);
          yield* Deferred.succeed(resume, undefined);
          const failure = yield* Fiber.join(sampling).pipe(Effect.flip);
          assert.equal(failure.reason, "census_changed");
        }).pipe(
          Effect.provide(
            RuntimeCensus.layer.pipe(Layer.provideMerge(Layer.merge(layer, dependencies))),
          ),
        );
      }),
    ),
);

it.effect.each(cases)(
  "$storage: projection waiting facts survive unsupported native activity without promoting it",
  ({ layer }) =>
    Effect.gen(function* () {
      yield* seed(true);
      const census = yield* RuntimeCensus.RuntimeCensus;
      const rootNodeId = fixture.runs[0]!.rootNodeId;
      if (rootNodeId === null)
        return yield* Effect.die("The waiting fixture requires its real root node");
      for (const kind of ["command", "user_input"] as const) {
        yield* commit([
          {
            id: EventId.make(`census:request-${kind}`),
            type: "runtime-request.updated",
            threadId: fixture.thread.id,
            occurredAt: fixture.thread.createdAt,
            payload: {
              id: RuntimeRequestId.make("census-request"),
              nodeId: rootNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind,
              status: "pending",
              responseCapability: { type: "not_resumable", reason: "synthetic read fixture" },
              createdAt: fixture.thread.createdAt,
              resolvedAt: null,
            },
          },
        ]);
        const counts = yield* census.readOperatingCounts();
        assert.equal(counts.foregroundWaitingApproval, kind === "command" ? 1 : 0);
        assert.equal(counts.foregroundWaitingInput, kind === "user_input" ? 1 : 0);
        assert.equal(counts.operating, 0);
        assert.equal(counts.backgroundUnknown, 1);
      }
    }).pipe(
      Effect.provide(
        RuntimeCensus.layer.pipe(
          Layer.provideMerge(
            Layer.merge(
              layer,
              ports({
                observation: Effect.succeed({
                  status: "unknown",
                  reason: "native_activity_unsupported",
                }),
              }),
            ),
          ),
        ),
      ),
    ),
);

it.effect("a standalone count binding without a session owner reports typed unavailability", () =>
  Effect.gen(function* () {
    const census = yield* RuntimeCensus.RuntimeCensus;
    const failure = yield* census.readOperatingCounts().pipe(Effect.flip);
    assert.equal(failure.reason, "census_unavailable");
  }).pipe(Effect.provide(RuntimeCensus.layer.pipe(Layer.provide(ProjectionStore.layerMemory)))),
);

it.effect("an unadopted projection census capability reports typed unavailability", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const legacyProjection = { ...projections };
    delete legacyProjection.getOperatingCountsCandidates;
    yield* Effect.gen(function* () {
      const census = yield* RuntimeCensus.RuntimeCensus;
      const failure = yield* census.readOperatingCounts().pipe(Effect.flip);
      assert.equal(failure.reason, "census_unavailable");
    }).pipe(
      Effect.provide(
        RuntimeCensus.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(ProjectionStore.ProjectionStoreV2, legacyProjection),
              ports({}),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(ProjectionStore.layerMemory)),
);

describe("Provider session residency", () => {
  const capture = (run: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const records: TraceRecord[] = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 10_000,
        sampleRoutineSpans: true,
        sink: {
          filePath: "unused",
          push: (record) => records.push(record),
          flush: Effect.void,
          flushSync: () => {},
          close: () => Effect.void,
        },
      });
      yield* run.pipe(
        Effect.annotateSpans({ session: "private-ambient" }),
        Effect.withTracer(tracer),
      );
      return records.filter((record) => record.name === "ProviderSessionManager.residency");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect(
    "samples resident sessions once per trigger window and keeps idle pins within idle",
    () =>
      Effect.gen(function* () {
        const sessions = new Map([
          [
            "private-session",
            { busyTurns: new Set(["private-turn", "second"]), pinnedSinceMs: null },
          ],
          ["idle", { busyTurns: new Set<string>(), pinnedSinceMs: null }],
          ["pinned", { busyTurns: new Set<string>(), pinnedSinceMs: 0 }],
        ]);
        const observe = makeSessionResidencyObserver(Effect.succeed(sessions));
        const records = yield* capture(
          Effect.gen(function* () {
            yield* observe("mark_busy");
            yield* observe("mark_busy");
            yield* observe("idle_deferred");
            sessions.clear();
            yield* observe("removed");
            yield* TestClock.adjust("5 seconds");
            yield* observe("mark_busy");
          }),
        );
        const counts = { resident: 3, breakdown: "complete", busy: 1, idle: 2, pinnedIdle: 1 };
        assert.deepEqual(
          records.map((record) => record.attributes),
          [
            { trigger: "mark_busy", ...counts },
            { trigger: "idle_deferred", ...counts },
            {
              trigger: "removed",
              resident: 0,
              breakdown: "complete",
              busy: 0,
              idle: 0,
              pinnedIdle: 0,
            },
            {
              trigger: "mark_busy",
              resident: 0,
              breakdown: "complete",
              busy: 0,
              idle: 0,
              pinnedIdle: 0,
            },
          ],
        );
        assert.notInclude(JSON.stringify(records), "private-");
      }),
  );

  it.effect(
    "reports only the exact total above the breakdown limit without inspecting entries",
    () =>
      Effect.gen(function* () {
        const oversized = {
          get busyTurns(): never {
            throw new Error("must not read turn state");
          },
          pinnedSinceMs: null,
        };
        const entries = new Map<string, typeof oversized>();
        for (let i = 0; i < 257; i++) entries.set(String(i), oversized);
        const observe = makeSessionResidencyObserver(Effect.succeed(entries));
        const records = yield* capture(observe("opened"));
        assert.deepEqual(
          records.map((record) => record.attributes),
          [{ trigger: "opened", resident: 257, breakdown: "omitted" }],
        );
      }),
  );

  it.effect("an observation defect cannot fail a lifecycle operation", () =>
    Effect.gen(function* () {
      const observe = makeSessionResidencyObserver(Effect.die("unavailable"));
      const result = yield* observe("mark_idle").pipe(Effect.as("continued"));
      assert.equal(result, "continued");
    }),
  );
});

describe("Routine trace spans", () => {
  /** Runs an effect under the local trace file's tracer, on the test clock, so every span is fast. */
  const traced = Effect.fn("traced")(function* <A, E, R>(run: Effect.Effect<A, E, R>) {
    const started: Array<string> = [];
    const recorded: Array<TraceRecord> = [];
    const tracer = yield* makeLocalFileTracer({
      filePath: "unused",
      maxBytes: 1024,
      maxFiles: 1,
      batchWindowMs: 10_000,
      sampleRoutineSpans: true,
      sink: {
        filePath: "unused",
        push: (record) => recorded.push(record),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      },
      delegate: Tracer.make({
        span: (options) => {
          started.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      }),
    });
    yield* run.pipe(Effect.withTracer(tracer));
    return { started, recorded };
  });

  it.effect("a healthy Claude turn leaves its per-frame spans out of the trace file", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("simple")!;
      const driver = fixture.providers.find((provider) => provider.driver === "claudeAgent")!;
      const { started, recorded } = yield* traced(
        runReplayFixture({
          fixtureName: fixture.name,
          buildInput: fixture.buildInput,
          driver,
          harness: ClaudeOrchestratorReplayHarness,
        }),
      );
      const names = new Set(recorded.map((record) => record.name));
      // One routine span in 256 is kept on purpose, chosen by its random ID.
      const unsampled = new Set(
        recorded.filter((record) => !keepRoutineSample(record.spanId)).map((record) => record.name),
      );
      for (const routine of [
        "ClaudeAdapter.handleSdkMessageFrame",
        "ClaudeAdapter.emitProviderEvent",
        "ProjectionStore.getThread",
        "EffectOutbox.decodeOrchestrationEffectPayloadV2",
      ]) {
        assert.include(started, routine);
        assert.isFalse(unsampled.has(routine), routine);
      }
      // Marking a span does not hide the work inside it.
      assert.isTrue(names.has("orchestrationV2.EventSink.write"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a routine span that fails is still recorded", () =>
    Effect.gen(function* () {
      const mismatch = RecordedMetadata.mergeThread(
        { id: "other" } as Parameters<typeof RecordedMetadata.mergeThread>[0],
        { identity: { threadId: "thread" }, metadata: {} } as Parameters<
          typeof RecordedMetadata.mergeThread
        >[1],
      );
      const { recorded } = yield* traced(Effect.exit(mismatch));
      assert.deepEqual(
        recorded.map((record) => [record.name, record.type === "effect-span" && record.exit._tag]),
        [["LegacyMetadata.mergeThread", "Failure"]],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
