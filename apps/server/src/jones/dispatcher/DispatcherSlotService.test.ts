/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type { ApplicationProjectEvent } from "@t3tools/contracts/applicationEvent";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { DispatcherDegradation } from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettings as ServerSettingsSchema } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { EventSinkStreamError, EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { LiveStreamBufferError } from "../../orchestration-v2/LiveStreamBudget.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import { OrchestrationEventStore } from "../../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as Providers from "../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Dispatcher from "./DispatcherSlotService.ts";
import { dispatcherDigest, RotationCommit, ROTATION_COMMAND_PREFIX } from "./slotStore.ts";
import { isDegradationPending, markDegradationPublished } from "./degradationAlerts.ts";
import { dispatcherRpcHandlers } from "./ws.ts";
import { rotationIsDue } from "./rotationPolicy.ts";
import { subagentBlocksRotation } from "./rotationSafety.ts";
import { readFailoverOrder, writeFailoverOrder } from "./failoverOrderStore.ts";

const projectId = ProjectId.make("dispatcher-fixture-project");
const threadId = ThreadId.make("original-dispatcher");
const instanceId = ProviderInstanceId.make("codex");
const selection: ModelSelection = {
  instanceId,
  model: "gpt-test",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "ultrafast" },
    { id: "fastMode", value: true },
  ],
};

const config = ServerConfig.layerTest(process.cwd(), { prefix: "jones-dispatcher-test-" }).pipe(
  Layer.provide(NodeServices.layer),
  Layer.orDie,
);
const adapter: ProviderAdapterShape = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Dispatcher slot changes must not start a provider session"),
};
const runtime = Replay.layerWithRegistryAndServices(
  { name: "dispatcher-slot", runtimePolicyOverride: { cwd: "/fixture" } },
  Adapters.layerFromAdapters([adapter]),
  {
    databaseLayer: Sqlite.layerMemory,
    serverConfigLayer: config,
    runEffectWorker: false,
    runContinuationWorker: false,
  },
);
const dependencies = Layer.mergeAll(
  ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  Layer.mock(ManagedProjectFolders)({
    namedProjectsRoot: "/fixture",
    ensureScratchProject: Effect.succeed({ projectId }),
  }),
  Providers.layer([
    {
      instanceId,
      enabled: true,
      installed: true,
      status: "ready",
      models: [],
    } as unknown as ServerProvider,
  ]),
  runtime,
  NodeServices.layer,
);

/** Failures injected into what the Dispatcher service alone reads. */
class Faults extends Context.Service<
  Faults,
  {
    /** The next N project reads fail. */
    readonly failingReads: Ref.Ref<number>;
    /** The next N project reads die with a defect. */
    readonly defectReads: Ref.Ref<number>;
    /** Optional one-shot hook run when the next directory stat executes after SQLite read completes. */
    readonly onNextStat: Ref.Ref<Effect.Effect<void> | null>;
    /** Counts project reads that passed the fault injector. */
    readonly allowedReads: Ref.Ref<number>;
    /** Completing this overflows the first thread event feed. */
    readonly overflow: Deferred.Deferred<void>;
    readonly firstFeedClosed: Deferred.Deferred<void>;
    readonly threadFeeds: Ref.Ref<number>;
    /** Receives each thread event feed's number as it opens. */
    readonly openedFeeds: Queue.Queue<number>;
    /** Silences thread event feeds, so only direct notifications reach subscribers. */
    readonly muted: Ref.Ref<boolean>;
    readonly projectEvents: PubSub.PubSub<ApplicationProjectEvent>;
  }
>()("t3/jones/dispatcher/DispatcherSlotService.test/Faults") {}

const faults = Layer.effect(
  Faults,
  Effect.all({
    failingReads: Ref.make(0),
    defectReads: Ref.make(0),
    onNextStat: Ref.make<Effect.Effect<void> | null>(null),
    allowedReads: Ref.make(0),
    overflow: Deferred.make<void>(),
    firstFeedClosed: Deferred.make<void>(),
    threadFeeds: Ref.make(0),
    openedFeeds: Queue.unbounded<number>(),
    muted: Ref.make(false),
    projectEvents: PubSub.unbounded<ApplicationProjectEvent>(),
  }),
);
const faultyReads = Layer.effect(
  ProjectStore.ProjectStoreV2,
  Effect.gen(function* () {
    const real = yield* ProjectStore.ProjectStoreV2;
    const { failingReads, defectReads, allowedReads } = yield* Faults;
    return {
      ...real,
      get: (id, options) =>
        Effect.gen(function* () {
          const die = yield* Ref.modify(
            defectReads,
            (left) => [left > 0, Math.max(0, left - 1)] as const,
          );
          if (die) return yield* Effect.die("injected project store defect");
          const fail = yield* Ref.modify(
            failingReads,
            (left) => [left > 0, Math.max(0, left - 1)] as const,
          );
          if (fail) {
            return yield* new ProjectStore.ProjectStoreV2Error({
              operation: "get",
              cause: "injected",
            });
          }
          yield* Ref.update(allowedReads, (count) => count + 1);
          return yield* real.get(id, options);
        }),
    };
  }),
);
const hookedFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem;
    const { onNextStat } = yield* Faults;
    return {
      ...real,
      stat: (path) =>
        Effect.gen(function* () {
          const hook = yield* Ref.getAndSet(onNextStat, null);
          if (hook !== null) yield* hook;
          return yield* real.stat(path);
        }),
    };
  }),
);
const faultyFeeds = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const real = yield* EventSinkV2;
    const injected = yield* Faults;
    return {
      ...real,
      stream: (input) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const feed = yield* Ref.getAndUpdate(injected.threadFeeds, (count) => count + 1);
            yield* Queue.offer(injected.openedFeeds, feed + 1);
            if (yield* Ref.get(injected.muted)) return Stream.never;
            if (feed > 0) return real.stream(input);
            const overflow = Stream.fromEffect(Deferred.await(injected.overflow)).pipe(
              Stream.flatMap(() =>
                Stream.fail(
                  new EventSinkStreamError({
                    cause: new LiveStreamBufferError({ message: "subscriber fell behind" }),
                  }),
                ),
              ),
            );
            return Stream.merge(real.stream(input), overflow).pipe(
              Stream.ensuring(Deferred.succeed(injected.firstFeedClosed, undefined)),
            );
          }),
        ),
    };
  }),
);
// Project events reach the service only through the application event store.
const projectEventFeed = Layer.effect(
  OrchestrationEventStore,
  Effect.map(Faults, ({ projectEvents }) =>
    OrchestrationEventStore.of({
      latestApplicationSequence: Effect.succeed(0),
      streamProjectedApplicationEvents: (
        input: Parameters<
          OrchestrationEventStore["Service"]["streamProjectedApplicationEvents"]
        >[0],
      ) =>
        Stream.fromPubSub(projectEvents).pipe(
          Stream.filter((event) => input.filter?.(event) ?? true),
          Stream.map(input.project),
        ),
    } as unknown as OrchestrationEventStore["Service"]),
  ),
);
const layer = Dispatcher.layer.pipe(
  Layer.provide(Layer.mergeAll(faultyReads, faultyFeeds, hookedFileSystem, projectEventFeed)),
  Layer.provideMerge(Layer.mergeAll(dependencies, faults)),
);

const seedProject = Effect.gen(function* () {
  const project = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-01-01T00:00:00.000Z";
  yield* project.apply({
    sequence: 1,
    eventId: EventId.make("fixture-project-created"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Dispatcher fixture",
      workspaceRoot: process.cwd(),
      defaultModelSelection: selection,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});

it.effect.each([false, true])(
  "converges the failover order via RPC when the winner arrives first: %s",
  (winnerFirst) =>
    Effect.gen(function* () {
      const rpc = yield* dispatcherRpcHandlers;
      assert.isNull(yield* rpc["jones.dispatcher.getFailoverOrder"]());
      const newest = {
        environmentIds: ["vps", "mini", "laptop"],
        revision: 4,
        updatedAt: "2026-12-02T15:00:00.000Z",
      };
      const earlier = {
        ...newest,
        environmentIds: ["zzzz"],
        updatedAt: "2026-12-02T14:59:59.999Z",
      };
      const sameInstant = {
        ...newest,
        environmentIds: ["mini"],
        updatedAt: "2026-12-02T16:00:00.000+01:00",
      };
      yield* Effect.all(
        [
          rpc["jones.dispatcher.setFailoverOrder"]({ ...newest, revision: 2 }),
          rpc["jones.dispatcher.setFailoverOrder"](winnerFirst ? newest : earlier),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        yield* rpc["jones.dispatcher.setFailoverOrder"](sameInstant),
        winnerFirst ? newest : sameInstant,
      );
      assert.deepEqual(
        yield* rpc["jones.dispatcher.setFailoverOrder"](winnerFirst ? earlier : newest),
        newest,
      );
      assert.deepEqual(
        yield* rpc["jones.dispatcher.setFailoverOrder"]({
          ...newest,
          updatedAt: sameInstant.updatedAt,
        }),
        newest,
      );
      assert.deepEqual(yield* rpc["jones.dispatcher.getFailoverOrder"](), newest);
    }).pipe(Effect.provide(layer)),
);

it.effect("binds, observes live run and model changes, then rotates with a durable replay", () =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher.DispatcherSlotService;
    const orchestrator = yield* OrchestratorV2;
    const sink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    yield* seedProject;
    assert.deepEqual(yield* dispatcher.get, {
      slot: "primary",
      revision: 0,
      status: "unbound",
      binding: null,
      previousThreadId: null,
      modelSummary: null,
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("fixture-thread-created"),
      threadId,
      projectId,
      title: "Original thread",
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "mobile",
    });
    const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
    yield* dispatcher.subscribe.pipe(
      Stream.runForEach((state) => Queue.offer(updates, state)),
      Effect.forkScoped,
    );
    assert.strictEqual((yield* Queue.take(updates)).status, "unbound");
    assert.strictEqual(yield* Queue.take((yield* Faults).openedFeeds), 1);

    const bind = { threadId, clientRequestId: "bind-original", expectedRevision: 0 };
    const bound = yield* dispatcher.bind(bind);
    assert.strictEqual(bound.revision, 1);
    assert.strictEqual(bound.binding?.threadId, threadId);
    assert.deepInclude(bound.modelSummary, {
      model: selection.model,
      effort: "high",
      serviceTier: "ultrafast",
      fastMode: true,
    });
    assert.deepEqual(yield* Queue.take(updates), bound);
    assert.deepEqual(yield* dispatcher.bind(bind), bound);

    const edited = { ...selection, model: "gpt-edited" };
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("edit-dispatcher-model"),
      threadId,
      modelSelection: edited,
    });
    assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, edited.model);

    const now = yield* DateTime.now;
    const runId = RunId.make("fixture-dispatcher-run");
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: selection,
      providerThreadId: null,
      userMessageId: MessageId.make("dispatcher-fixture-message"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* sink.write({
      events: [
        {
          type: "run.created",
          id: EventId.make("dispatcher-run-start"),
          threadId,
          runId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    assert.strictEqual((yield* Queue.take(updates)).status, "routing");
    yield* sink.write({
      events: [
        {
          type: "run.updated",
          id: EventId.make("dispatcher-run-failed"),
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "failed", completedAt: now },
        },
      ],
    });
    assert.deepInclude(yield* Queue.take(updates), {
      status: "needs_reset",
      issueReason: "run_failed",
    });
    const prior = yield* projections.getThread(threadId);
    const rotate = { expectedRevision: 1, clientRequestId: "replace-original" };
    const rotated = yield* dispatcher.rotate(rotate);
    assert.strictEqual(rotated.revision, 2);
    assert.strictEqual(rotated.previousThreadId, threadId);
    assert.strictEqual(rotated.status, "ready");
    assert.strictEqual(rotated.binding?.projectId, projectId);
    assert.notStrictEqual(rotated.binding?.threadId, threadId);
    assert.deepEqual(yield* Queue.take(updates), rotated);
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...prior,
      threadMessagesBlocked: true,
    });
    const replacement = yield* projections.getThread(rotated.binding!.threadId);
    const expectedTitle = Dispatcher.nextDispatcherThreadTitle(yield* DateTime.now, prior.title);
    assert.strictEqual(replacement.title, expectedTitle);
    assert.strictEqual(rotated.binding?.threadTitle, expectedTitle);
    assert.match(replacement.title, /^Dispatcher-\d{2}\/\d{2}$/);
    assert.strictEqual(
      Dispatcher.nextDispatcherThreadTitle(yield* DateTime.now, expectedTitle),
      `${expectedTitle} (2)`,
    );
    assert.strictEqual(
      Dispatcher.nextDispatcherThreadTitle(yield* DateTime.now, `${expectedTitle} (2)`),
      `${expectedTitle} (3)`,
    );
    assert.deepEqual(replacement.modelSelection, edited);
    assert.deepEqual(yield* dispatcher.rotate(rotate), rotated);
    assert.deepEqual(yield* dispatcher.bind(bind), bound);
    assert.strictEqual(
      (yield* dispatcher.rotate({ ...rotate, clientRequestId: "stale" }).pipe(Effect.flip)).code,
      "revision_conflict",
    );
    assert.strictEqual(
      (yield* dispatcher.rotate({ ...rotate, expectedRevision: 2 }).pipe(Effect.flip)).code,
      "request_conflict",
    );
    yield* orchestrator.dispatch({
      type: "thread.archive",
      threadId: replacement.id,
      commandId: CommandId.make("archive-replacement"),
    });
    assert.deepInclude(yield* Queue.take(updates), {
      status: "needs_reset",
      issueReason: "thread_unavailable",
    });
    assert.strictEqual(
      (yield* dispatcher
        .bind({ threadId: replacement.id, clientRequestId: "archived" })
        .pipe(Effect.flip)).code,
      "thread_ineligible",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("rolls back a racing thread birth when its slot revision is stale at commit", () =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher.DispatcherSlotService;
    const projections = yield* ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* seedProject;
    const requests = ["race-a", "race-b"].map((clientRequestId) => ({
      clientRequestId,
      projectId,
      expectedRevision: 0,
      modelSelection: selection,
    }));
    const results = yield* Effect.forEach(
      requests,
      (input) => dispatcher.rotate(input).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    assert.lengthOf(results.filter(Result.isSuccess), 1);
    const rejected = results.findIndex(Result.isFailure);
    assert.strictEqual(results.find(Result.isFailure)?.failure.code, "revision_conflict");
    const losingId = dispatcherDigest(requests[rejected]!.clientRequestId);
    assert.isNull(yield* projections.findThread(ThreadId.make("dispatcher:" + losingId)));
    assert.lengthOf(yield* sql`SELECT 1 FROM jones_dispatcher_requests`, 1);
    assert.lengthOf(
      yield* sql`SELECT 1 FROM orchestration_command_receipts
      WHERE command_id = ${ROTATION_COMMAND_PREFIX + losingId} AND status = 'accepted'`,
      0,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "reports a missing checkout and rotates the same model into the available project root",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* Dispatcher.DispatcherSlotService;
      const orchestrator = yield* OrchestratorV2;
      const projections = yield* ProjectionStoreV2;
      yield* seedProject;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("missing-checkout-thread"),
        threadId,
        projectId,
        title: "Original Dispatcher",
        modelSelection: selection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd() + "/__missing_dispatcher_fixture_checkout__",
        createdBy: "user",
        creationSource: "server",
      });
      yield* dispatcher.bind({ threadId, clientRequestId: "bind-missing-checkout" });
      assert.deepInclude(yield* dispatcher.get, {
        status: "needs_reset",
        issueReason: "checkout_unavailable",
      });
      const environmentId = EnvironmentId.make("test-host");
      const alerts = yield* Queue.unbounded<DispatcherDegradation>();
      const observer = yield* dispatcher
        .observeDegradation(environmentId, (event) =>
          Queue.offer(alerts, event).pipe(Effect.as(false)),
        )
        .pipe(Effect.forkScoped);
      const alert = yield* Queue.take(alerts);
      assert.deepInclude(alert, {
        threadId,
        slotRevision: 1,
        issue: { status: "needs_checkout", reason: "checkout_unavailable" },
      });
      yield* Fiber.interrupt(observer);
      assert.isTrue(yield* isDegradationPending(environmentId, alert));
      yield* markDegradationPublished(environmentId, alert);
      assert.isFalse(yield* isDegradationPending(environmentId, alert));
      assert.isTrue(yield* isDegradationPending(EnvironmentId.make("other-host"), alert));
      const rotated = yield* dispatcher.rotate({
        clientRequestId: "recover-missing-checkout",
        expectedRevision: 1,
      });
      assert.strictEqual(rotated.previousThreadId, threadId);
      const replacement = yield* projections.getThread(rotated.binding!.threadId);
      assert.isNull(replacement.worktreePath);
      assert.deepEqual(replacement.modelSelection, selection);
      assert.strictEqual((yield* dispatcher.get).status, "ready");
      assert.isFalse(yield* isDegradationPending(environmentId, alert));
    }).pipe(Effect.provide(layer)),
);

/**
 * Advances virtual time until a synchronous Effect/SQLite transition occurs.
 * Callers then await `Queue.take(updates)` directly so async OS I/O (such as
 * `FileSystem.stat` inside `DispatcherSlotService.get`) cannot race `TestClock`.
 */
const advanceUntil = <A>(
  check: Effect.Effect<Option.Option<A>>,
  step: Duration.Input = "500 millis",
  maxSteps = 40,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < maxSteps; attempt++) {
      const value = yield* check;
      if (Option.isSome(value)) return value.value;
      yield* TestClock.adjust(step);
    }
    return yield* Effect.die("expected TestClock-driven Dispatcher transition did not occur");
  });

const subscribeBound = (worktreePath: string | null = null, initialAge?: Duration.Input) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher.DispatcherSlotService;
    const orchestrator = yield* OrchestratorV2;
    yield* seedProject;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("resilience-thread"),
      threadId,
      projectId,
      title: "Dispatcher",
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdBy: "user",
      creationSource: "server",
    });
    const bound = yield* dispatcher.bind({ threadId, clientRequestId: "bind-resilience" });
    if (initialAge !== undefined) yield* TestClock.adjust(initialAge);
    const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
    const subscription = yield* dispatcher.subscribe.pipe(
      Stream.runForEach((state) => Queue.offer(updates, state)),
      Effect.forkScoped,
    );
    assert.deepEqual(yield* Queue.take(updates), bound);
    assert.strictEqual(yield* Queue.take((yield* Faults).openedFeeds), 1);
    const editModel = (model: string) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("edit-" + model),
        threadId,
        modelSelection: { ...selection, model },
      });
    return { dispatcher, updates, subscription, bound, editModel };
  });

it.effect("keeps a subscription open through transient slot read failures", () =>
  Effect.gen(function* () {
    const { updates, subscription, editModel } = yield* subscribeBound();
    const { failingReads, allowedReads } = yield* Faults;
    const beforeReads = yield* Ref.get(allowedReads);
    yield* Ref.set(failingReads, 3);
    yield* editModel("gpt-after-failures");
    yield* advanceUntil(
      Effect.map(Ref.get(allowedReads), (count) =>
        count > beforeReads ? Option.some(count) : Option.none(),
      ),
    );
    assert.isBelow(yield* Clock.currentTimeMillis, 30_000);
    assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-after-failures");
    assert.strictEqual(yield* Ref.get(failingReads), 0);
    assert.isUndefined(subscription.pollUnsafe());
  }).pipe(Effect.provide(layer)),
);

it.effect("fails the subscription when slot reads keep failing", () =>
  Effect.gen(function* () {
    const { subscription, editModel } = yield* subscribeBound();
    yield* Ref.set((yield* Faults).failingReads, 100);
    yield* editModel("gpt-unreadable");
    for (let attempt = 0; attempt < 60 && !subscription.pollUnsafe(); attempt++)
      yield* TestClock.adjust("1 second");
    const exit = subscription.pollUnsafe();
    assert.isTrue(exit !== undefined && exit._tag === "Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("resubscribes after the event feed overflows and resyncs what it missed", () =>
  Effect.gen(function* () {
    const { updates, subscription, editModel } = yield* subscribeBound();
    const injected = yield* Faults;
    yield* Deferred.succeed(injected.overflow, undefined);
    yield* Deferred.await(injected.firstFeedClosed);
    // Committed while no feed is open; only the resync can report it.
    yield* editModel("gpt-missed");
    assert.strictEqual(yield* advanceUntil(Queue.poll(injected.openedFeeds)), 2);
    // Proves the resync wake (not the 30s periodic check) triggered the slot read.
    assert.isBelow(yield* Clock.currentTimeMillis, 30_000);
    assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-missed");
    assert.strictEqual(yield* Ref.get(injected.threadFeeds), 2);
    // The new feed delivers live events again.
    yield* editModel("gpt-live");
    assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-live");
    assert.isUndefined(subscription.pollUnsafe());
  }).pipe(Effect.provide(layer)),
);

it.effect("notifies subscribers of a confirmed rotation without a thread event", () =>
  Effect.gen(function* () {
    yield* Ref.set((yield* Faults).muted, true);
    const { dispatcher, updates, bound } = yield* subscribeBound();
    const rotated = yield* dispatcher.rotate({
      expectedRevision: bound.revision,
      clientRequestId: "rotate-quietly",
    });
    assert.deepEqual(yield* Queue.take(updates), rotated);
  }).pipe(Effect.provide(layer)),
);

it.effect("pushes checkout loss and restoration, and the bound project's deletion", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "jones-dispatcher-" });
    const { updates } = yield* subscribeBound(checkout);
    yield* fileSystem.remove(checkout);
    yield* TestClock.adjust("30 seconds");
    assert.deepInclude(yield* Queue.take(updates), {
      status: "needs_reset",
      issueReason: "checkout_unavailable",
    });
    yield* fileSystem.makeDirectory(checkout);
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual((yield* Queue.take(updates)).status, "ready");

    const projects = yield* ProjectStore.ProjectStoreV2;
    const deleted: ApplicationProjectEvent = {
      sequence: 2,
      eventId: EventId.make("fixture-project-deleted"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-01-02T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.deleted",
      payload: { projectId, deletedAt: "2026-01-02T00:00:00.000Z" },
    };
    yield* projects.apply(deleted);
    yield* PubSub.publish((yield* Faults).projectEvents, deleted);
    // No clock advance: the project event alone wakes the subscription.
    assert.deepInclude(yield* Queue.take(updates), {
      status: "needs_reset",
      issueReason: "checkout_unavailable",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "shares one ref-counted watcher across subscribers and observeDegradation without extra healthy ticks",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* bindDispatcher(null);
      const injected = yield* Faults;
      const updates1 = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
      const updates2 = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
      const sub1 = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates1, state)),
        Effect.forkScoped,
      );
      const first1 = yield* Queue.take(updates1);
      assert.strictEqual(first1.status, "ready");
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 1);

      const readsAfterFirst = yield* Ref.get(injected.allowedReads);
      const sub2 = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates2, state)),
        Effect.forkScoped,
      );
      assert.deepEqual(yield* Queue.take(updates2), first1);
      const degraded = yield* dispatcher
        .observeDegradation(EnvironmentId.make("shared-host"), () => Effect.succeed(false))
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      // Joining an already-running watcher opens no extra feeds and triggers no extra reads.
      assert.strictEqual(yield* Ref.get(injected.threadFeeds), 1);
      assert.strictEqual(yield* Ref.get(injected.allowedReads), readsAfterFirst);

      // One 30s tick performs exactly one shared checkout read when healthy (no duplicate observeDegradation get).
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(yield* Ref.get(injected.allowedReads), readsAfterFirst + 1);

      // A live update fans out to all active subscribers.
      const orchestrator = yield* OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("shared-watcher-edit"),
        threadId,
        modelSelection: { ...selection, model: "gpt-shared" },
      });
      assert.strictEqual((yield* Queue.take(updates1)).modelSummary?.model, "gpt-shared");
      assert.strictEqual((yield* Queue.take(updates2)).modelSummary?.model, "gpt-shared");

      // Releasing all consumers shuts down the shared watcher; the next subscriber opens a fresh feed.
      yield* Fiber.interrupt(sub1);
      yield* Fiber.interrupt(sub2);
      yield* Fiber.interrupt(degraded);
      const sub3 = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates1, state)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(updates1)).modelSummary?.model, "gpt-shared");
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 2);
      yield* Fiber.interrupt(sub3);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries degradation publication on the 30s timer using latest observed state without extra reads",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* bindDispatcher(process.cwd() + "/__missing_degraded_checkout__");
      const injected = yield* Faults;
      const attempts = yield* Queue.unbounded<number>();
      let count = 0;
      const observer = yield* dispatcher
        .observeDegradation(EnvironmentId.make("degraded-host"), () =>
          Queue.offer(attempts, ++count).pipe(Effect.as(false)),
        )
        .pipe(Effect.forkScoped);
      assert.strictEqual(yield* Queue.take(attempts), 1);
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 1);
      const readsAfterInitial = yield* Ref.get(injected.allowedReads);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(yield* Queue.take(attempts), 2);
      // Only the shared watcher's single 30s checkout check runs; observeDegradation does not add a second get.
      assert.strictEqual(yield* Ref.get(injected.allowedReads), readsAfterInitial + 1);
      yield* Fiber.interrupt(observer);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "does not publish a stale degradation retry when the checkout is restored before the 30s check",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const checkout = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "jones-dispatcher-degrade-",
      });
      yield* fileSystem.remove(checkout);
      const dispatcher = yield* bindDispatcher(checkout);
      const injected = yield* Faults;
      const attempts = yield* Queue.unbounded<number>();
      const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
      let count = 0;
      const observer = yield* dispatcher
        .observeDegradation(EnvironmentId.make("restored-host"), () =>
          Queue.offer(attempts, ++count).pipe(Effect.as(false)),
        )
        .pipe(Effect.forkScoped);
      assert.strictEqual(yield* Queue.take(attempts), 1);
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 1);
      const sub = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      assert.deepInclude(yield* Queue.take(updates), {
        status: "needs_reset",
        issueReason: "checkout_unavailable",
      });
      const readsAfterInitial = yield* Ref.get(injected.allowedReads);

      // Restore the checkout directory before the 30s check fires.
      yield* fileSystem.makeDirectory(checkout);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Queue.take(updates)).status, "ready");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(count, 1);
      assert.isTrue(Option.isNone(yield* Queue.poll(attempts)));
      assert.strictEqual(yield* Ref.get(injected.allowedReads), readsAfterInitial + 1);
      yield* Fiber.interrupt(sub);
      yield* Fiber.interrupt(observer);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "clears the shared watcher on a defect so subscribers fail cleanly and later subscribers recover",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* bindDispatcher(null);
      const orchestrator = yield* OrchestratorV2;
      const injected = yield* Faults;

      // Defect during the watcher's initial read must fail waiting subscribers and clear activeWatcher.
      yield* Ref.set(injected.defectReads, 1);
      const initialFailure = yield* dispatcher.subscribe.pipe(Stream.runCollect, Effect.flip);
      assert.strictEqual(initialFailure.code, "storage_unavailable");

      // A new subscriber opens a fresh watcher cleanly.
      const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
      const sub2 = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(updates)).status, "ready");
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 1);

      // Defect during a live update must fail active subscribers and clear activeWatcher.
      yield* Ref.set(injected.defectReads, 1);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("defect-live-edit"),
        threadId,
        modelSelection: { ...selection, model: "gpt-after-defect" },
      });
      const liveFailure = yield* Fiber.join(sub2).pipe(Effect.flip);
      assert.strictEqual(liveFailure.code, "storage_unavailable");

      // Another subscriber recovers on a fresh watcher and observes both latest state and new edits.
      const sub3 = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-after-defect");
      assert.strictEqual(yield* Queue.take(injected.openedFeeds), 2);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("post-defect-edit"),
        threadId,
        modelSelection: { ...selection, model: "gpt-recovered" },
      });
      assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-recovered");
      yield* Fiber.interrupt(sub3);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "captures thread events committed during the watcher's initial read without waiting for a tick",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* bindDispatcher(null);
      const orchestrator = yield* OrchestratorV2;
      const injected = yield* Faults;
      yield* Ref.set(
        injected.onNextStat,
        orchestrator
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("startup-window-edit"),
            threadId,
            modelSelection: { ...selection, model: "gpt-during-startup" },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
      const sub = yield* dispatcher.subscribe.pipe(
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, selection.model);
      assert.strictEqual((yield* Queue.take(updates)).modelSummary?.model, "gpt-during-startup");
      assert.strictEqual(yield* Clock.currentTimeMillis, 0);
      yield* Fiber.interrupt(sub);
    }).pipe(Effect.provide(layer)),
);

const completedRun = (ordinal: number, at: DateTime.Utc): OrchestrationV2Run => ({
  id: RunId.make("dispatcher-run-" + ordinal),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: selection,
  providerThreadId: null,
  userMessageId: MessageId.make("dispatcher-message-" + ordinal),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at,
  startedAt: at,
  completedAt: at,
  checkpointId: null,
  contextHandoffId: null,
});

/** Records `count` runs on the bound thread that finish now. */
const completeRuns = Effect.fn("test.completeRuns")(function* (count: number) {
  const now = yield* DateTime.now;
  yield* (yield* EventSinkV2).write({
    events: Array.from({ length: count }, (_, index) => completedRun(index + 1, now)).map(
      (run) => ({
        type: "run.created" as const,
        id: EventId.make("created:" + run.id),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: run,
      }),
    ),
  });
  return now;
});

it.effect("rotates an old Dispatcher only after completion and queued work clears", () =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher.DispatcherSlotService;
    const orchestrator = yield* OrchestratorV2;
    const sink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* seedProject;
    const create = {
      type: "thread.create",
      commandId: CommandId.make("auto-rotation-original"),
      threadId,
      projectId,
      title: "Original Dispatcher",
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "mobile",
    } as const;
    yield* orchestrator.dispatch(create);
    const original = yield* dispatcher.bind({ clientRequestId: "auto-rotation-bind", threadId });
    yield* TestClock.adjust("24 hours");
    yield* dispatcher.autoRotateIfDue;
    assert.equal((yield* dispatcher.get).revision, original.revision);
    const now = yield* completeRuns(3);
    yield* dispatcher.autoRotateIfDue;
    assert.equal((yield* dispatcher.get).revision, original.revision);
    yield* TestClock.adjust("30 minutes");
    const queued: OrchestrationV2Run = {
      ...completedRun(4, now),
      status: "queued",
      startedAt: null,
      completedAt: null,
    };
    const record = (type: "run.created" | "run.updated", payload: OrchestrationV2Run) =>
      ({
        type,
        id: EventId.make(`${type}:${payload.id}`),
        threadId,
        runId: payload.id,
        occurredAt: now,
        payload,
      }) as const;
    yield* sink.write({ events: [record("run.created", queued)] });
    yield* dispatcher.autoRotateIfDue;
    assert.equal((yield* dispatcher.get).revision, original.revision);

    yield* sink.write({
      events: [record("run.updated", { ...queued, status: "cancelled", completedAt: now })],
    });
    // Disabled and unbound schedules may still owe completion to this Dispatcher.
    yield* sql`
      INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, last_run_status, run_count, pending_outcome_thread_id)
      VALUES ('fixture-schedule', 'Fixture', 'Fixture', 0, '{}', ${projectId}, '{}', '{}',
        'approval-required', 'default', 'user', 'server', ${DateTime.formatIso(now)},
        ${DateTime.formatIso(now)}, 'completed', 1, ${threadId})
    `;
    yield* dispatcher.autoRotateIfDue;
    assert.equal((yield* dispatcher.get).revision, original.revision);
    yield* sql`UPDATE scheduled_tasks SET pending_outcome_thread_id = NULL WHERE task_id = 'fixture-schedule'`;

    yield* Effect.all([dispatcher.autoRotateIfDue, dispatcher.autoRotateIfDue], {
      concurrency: "unbounded",
    });
    const rotated = yield* dispatcher.get;
    assert.equal(rotated.revision, original.revision + 1);
    assert.equal(rotated.previousThreadId, threadId);
    assert.equal(rotated.binding?.projectId, projectId);
    assert.deepEqual(
      (yield* projections.getThread(rotated.binding!.threadId)).modelSelection,
      selection,
    );
    yield* dispatcher.autoRotateIfDue;
    assert.equal((yield* dispatcher.get).revision, rotated.revision);
  }).pipe(Effect.provide(layer)),
);

it.effect("rotates by itself once a well used Dispatcher has been quiet for 30 minutes", () =>
  Effect.gen(function* () {
    const { dispatcher, updates, bound } = yield* subscribeBound(null, "24 hours");
    yield* completeRuns(3);
    yield* dispatcher.observeRuns.pipe(Effect.forkScoped);
    assert.equal(yield* Queue.take((yield* Faults).openedFeeds), 2);
    yield* TestClock.adjust("29 minutes");
    assert.equal((yield* dispatcher.get).revision, bound.revision);
    yield* TestClock.adjust("1 minute");
    let state = yield* Queue.take(updates);
    while (state.revision === bound.revision) state = yield* Queue.take(updates);
    assert.equal(state.previousThreadId, threadId);
  }).pipe(Effect.provide(layer)),
);

it.effect("aborts thread creation and slot acceptance when the writer precondition fails", () =>
  Effect.gen(function* () {
    yield* seedProject;
    const orchestrator = yield* OrchestratorV2;
    const dispatcher = yield* Dispatcher.DispatcherSlotService;
    const projections = yield* ProjectionStoreV2;
    const commandId = CommandId.make("rotation-writer-rejected");
    const before = yield* dispatcher.get;
    const create = {
      type: "thread.create",
      commandId,
      threadId,
      projectId,
      title: "Retried replacement",
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
    } as const;
    const policy = {
      commandId,
      expectedRevision: before.revision,
      request: { clientRequestId: "retried-writer-rotation", digest: "fixture" },
    };
    const result = yield* orchestrator.dispatch(create).pipe(
      Effect.provideService(RotationCommit, {
        ...policy,
        automaticPrecondition: () => Effect.succeed(false),
      }),
      Effect.result,
    );
    assert.equal(result._tag, "Failure");
    assert.isNull(yield* projections.getThreadShell(threadId));
    assert.deepEqual(yield* dispatcher.get, before);

    yield* orchestrator.dispatch(create).pipe(
      Effect.provideService(RotationCommit, {
        ...policy,
        automaticPrecondition: () => Effect.succeed(true),
      }),
    );
    assert.equal((yield* dispatcher.get).binding?.threadId, threadId);
  }).pipe(Effect.provide(layer)),
);

describe("Dispatcher default model", () => {
  const otherId = ProviderInstanceId.make("codex_work");
  const preferred: ModelSelection = {
    instanceId: otherId,
    model: "gpt-preferred",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ],
  };
  const provider = (id: ProviderInstanceId, extra: Partial<ServerProvider> = {}) =>
    ({
      instanceId: id,
      enabled: true,
      installed: true,
      status: "ready",
      models: [],
      ...extra,
    }) as unknown as ServerProvider;
  /** The bound Dispatcher runs `selection`; the default lives on the `codex_work` instance. */
  const withDefault = (
    dispatcherDefaultModelSelection: ModelSelection | null,
    catalog: ReadonlyArray<ServerProvider>,
    orchestrator: Layer.Layer<OrchestratorV2, never, OrchestratorV2> = Layer.effect(
      OrchestratorV2,
      OrchestratorV2,
    ),
  ) =>
    Dispatcher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          faultyReads,
          faultyFeeds,
          projectEventFeed,
          orchestrator,
          Providers.layer(catalog),
          ServerSettings.layerTest({
            providerInstances: {
              [otherId]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
            },
            dispatcherDefaultModelSelection,
          }),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(dependencies, faults)),
    );
  const rotatedModel = Effect.fn("test.rotatedModel")(function* (modelSelection?: ModelSelection) {
    const dispatcher = yield* bindDispatcher(null);
    // Binding keeps the bound thread's own model.
    const projections = yield* ProjectionStoreV2;
    assert.deepEqual((yield* projections.getThread(threadId)).modelSelection, selection);
    const rotated = yield* dispatcher.rotate({
      clientRequestId: "rotate-default-model",
      ...(modelSelection ? { modelSelection } : {}),
    });
    return (yield* projections.getThread(rotated.binding!.threadId)).modelSelection;
  });
  const both = [provider(instanceId), provider(otherId)];

  it.effect("copies the previous Dispatcher while no default is set", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* rotatedModel(), selection);
    }).pipe(Effect.provide(withDefault(null, both))),
  );

  it.effect("replaces a previous Dispatcher that ran another model", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* rotatedModel(), preferred);
    }).pipe(Effect.provide(withDefault(preferred, both))),
  );

  it.effect("gives way to a model the caller names", () =>
    Effect.gen(function* () {
      const named = { ...selection, model: "gpt-named" };
      assert.deepEqual(yield* rotatedModel(named), named);
    }).pipe(Effect.provide(withDefault(preferred, both))),
  );

  it.effect.each<[string, Partial<ServerProvider> | null]>([
    ["disabled", { enabled: false }],
    ["signed out", { auth: { status: "unauthenticated" } }],
    ["missing", null],
  ])("falls back to the previous Dispatcher's model when its provider is %s", ([, extra]) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* rotatedModel(), selection);
    }).pipe(
      Effect.provide(
        withDefault(preferred, [
          provider(instanceId),
          ...(extra ? [provider(otherId, extra)] : []),
        ]),
      ),
    ),
  );

  it.effect("skips a previous Dispatcher on the same unavailable provider", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* rotatedModel(), { instanceId: otherId, model: "gpt-other" });
    }).pipe(
      Effect.provide(
        withDefault({ ...preferred, instanceId }, [
          provider(instanceId, { enabled: false }),
          provider(otherId, { models: [{ slug: "gpt-other" }] as never }),
        ]),
      ),
    ),
  );

  const autoRotatedModel = Effect.gen(function* () {
    const dispatcher = yield* bindDispatcher(null);
    yield* completeRuns(3);
    yield* TestClock.adjust("24 hours");
    yield* dispatcher.autoRotateIfDue;
    const { binding } = yield* dispatcher.get;
    const thread = yield* (yield* ProjectionStoreV2).getThread(binding!.threadId);
    return { rotated: thread.id !== threadId, model: thread.modelSelection };
  });

  const signedOut = { auth: { status: "unauthenticated" } } as const;
  it.effect.each([
    { name: "uses the default", catalog: both, rotated: true, model: preferred },
    {
      name: "needs only the default's provider, not the previous one's",
      catalog: [provider(instanceId, { enabled: false }), provider(otherId)],
      rotated: true,
      model: preferred,
    },
    {
      name: "keeps the previous model when the default's provider is signed out",
      catalog: [provider(instanceId), provider(otherId, signedOut)],
      rotated: true,
      model: selection,
    },
    {
      name: "waits while neither provider is ready",
      catalog: [provider(instanceId, { enabled: false }), provider(otherId, signedOut)],
      rotated: false,
      model: selection,
    },
  ])("automatic rotation $name", ({ catalog, rotated, model }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* autoRotatedModel, { rotated, model });
    }).pipe(Effect.provide(withDefault(preferred, catalog))),
  );

  /** Edits the bound thread's model after the rotation was planned, just before it commits. */
  const editSourceFirst = Layer.effect(
    OrchestratorV2,
    Effect.map(OrchestratorV2, (real) => ({
      ...real,
      dispatch: (command: Parameters<typeof real.dispatch>[0]) =>
        real
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("edit-source-before-commit"),
            threadId,
            modelSelection: { ...selection, model: "gpt-edited" },
          })
          .pipe(Effect.andThen(real.dispatch(command))),
    })),
  );
  it.effect("automatic rotation stops when the source thread changes before the commit", () =>
    Effect.gen(function* () {
      const dispatcher = yield* bindDispatcher(null);
      const projections = yield* ProjectionStoreV2;
      yield* completeRuns(3);
      yield* TestClock.adjust("24 hours");
      yield* dispatcher.autoRotateIfDue;
      const { binding, revision } = yield* dispatcher.get;
      assert.equal(revision, 1);
      assert.equal(binding?.threadId, threadId);
      assert.equal((yield* projections.getThread(threadId)).modelSelection.model, "gpt-edited");
    }).pipe(Effect.provide(withDefault(preferred, both, editSourceFirst))),
  );
});

describe("Dispatcher rotation eligibility", () => {
  const minute = 60_000;
  const day = 1_440 * minute;
  const quiet = 30 * minute;
  /** A one-day-old Dispatcher whose third run ended 30 minutes ago. */
  const due = {
    now: day,
    threadCreatedAt: 0,
    completedRuns: 3,
    lastCompletedAt: day - quiet,
    usedTokens: null,
  };

  it.each([
    ["rotates when it is used, old and quiet", {}, true],
    ["stays for a follow-up five minutes later", { lastCompletedAt: day - 5 * minute }, false],
    ["stays until the 30 quiet minutes are over", { lastCompletedAt: day - quiet + 1 }, false],
    ["stays for days after a single run", { now: 3 * day, completedRuns: 1 }, false],
    ["stays after two runs", { completedRuns: 2 }, false],
    ["stays in its first day", { threadCreatedAt: 1 }, false],
    ["rotates a large context after one run", { completedRuns: 1, usedTokens: 100_000 }, true],
    ["rotates a large context in its first day", { threadCreatedAt: 1, usedTokens: 100_000 }, true],
    ["stays just under the context limit", { threadCreatedAt: 1, usedTokens: 99_999 }, false],
    [
      "stays with a large context until it is quiet",
      { lastCompletedAt: day - quiet + 1, usedTokens: 150_000 },
      false,
    ],
    ["stays before any run completes", { lastCompletedAt: null, usedTokens: 150_000 }, false],
  ] as const)("%s", (_, change, expected) => {
    expect(rotationIsDue({ ...due, ...change })).toBe(expected);
  });
});

describe("Dispatcher child completion guards", () => {
  it("requires both terminal execution and finished completion delivery", () => {
    expect(subagentBlocksRotation({ status: "completed" })).toBe(false);
    expect(subagentBlocksRotation({ status: "running" })).toBe(true);
    expect(
      subagentBlocksRotation({
        status: "completed",
        completionDelivery: { state: "pending", observedByRunId: null },
      }),
    ).toBe(true);
  });
});

const bindDispatcher = Effect.fn("test.bindDispatcher")(function* (worktreePath: string | null) {
  const dispatcher = yield* Dispatcher.DispatcherSlotService;
  const orchestrator = yield* OrchestratorV2;
  yield* seedProject;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("observed-dispatcher-thread"),
    threadId,
    projectId,
    title: "Original Dispatcher",
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath,
    createdBy: "user",
    creationSource: "server",
  });
  yield* dispatcher.bind({ threadId, clientRequestId: "bind-observed-dispatcher" });
  return dispatcher;
});

it.effect("keeps reporting degradation after a report inherits an interrupt, until shutdown", () =>
  Effect.gen(function* () {
    const dispatcher = yield* bindDispatcher(process.cwd() + "/__missing_dispatcher_checkout__");
    const reports = yield* Queue.unbounded<number>();
    let count = 0;
    const observer = yield* dispatcher
      .observeDegradation(EnvironmentId.make("test-host"), () =>
        Effect.suspend(() =>
          Queue.offer(reports, ++count).pipe(
            Effect.andThen(count === 1 ? Effect.interrupt : Effect.succeed(false)),
          ),
        ),
      )
      .pipe(Effect.forkScoped);
    assert.strictEqual(yield* Queue.take(reports), 1);
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual(yield* Queue.take(reports), 2);
    yield* Fiber.interrupt(observer);
    const reported = count;
    yield* TestClock.adjust("5 minutes");
    assert.strictEqual(count, reported);
  }).pipe(Effect.provide(layer)),
);

it.effect("observes runs again after its event feed inherits an interrupt, until shutdown", () =>
  Effect.gen(function* () {
    const dispatcher = yield* bindDispatcher(null);
    const injected = yield* Faults;
    const observer = yield* dispatcher.observeRuns.pipe(Effect.forkScoped);
    assert.strictEqual(yield* Queue.take(injected.openedFeeds), 1);
    yield* Deferred.interrupt(injected.overflow);
    yield* Deferred.await(injected.firstFeedClosed);
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual(yield* Queue.take(injected.openedFeeds), 2);
    yield* Fiber.interrupt(observer);
    yield* TestClock.adjust("5 minutes");
    assert.strictEqual(yield* Ref.get(injected.threadFeeds), 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("saves a watched run as it ends, and a failed save does not stop the observer", () =>
  Effect.gen(function* () {
    const dispatcher = yield* bindDispatcher(null);
    const injected = yield* Faults;
    yield* Ref.set(injected.muted, true);
    yield* dispatcher.observeRuns.pipe(Effect.forkScoped);
    yield* Queue.take(injected.openedFeeds);
    const now = yield* DateTime.now;
    const finishRun = Effect.fn("test.finishRun")(function* (id: string, ordinal: number) {
      const run: OrchestrationV2Run = {
        id: RunId.make(id),
        threadId,
        ordinal,
        providerInstanceId: instanceId,
        providerThreadId: null,
        modelSelection: selection,
        userMessageId: MessageId.make("message:" + id),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const event = { threadId, runId: run.id, occurredAt: now };
      yield* dispatcher.observeEvent({
        sequence: ordinal * 2,
        commandId: null,
        event: { ...event, type: "run.created", id: EventId.make("start:" + id), payload: run },
      });
      yield* dispatcher.observeEvent({
        sequence: ordinal * 2 + 1,
        commandId: null,
        event: {
          ...event,
          type: "run.updated",
          id: EventId.make("end:" + id),
          payload: { ...run, status: "completed", completedAt: now },
        },
      });
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE jones_dispatcher_runs RENAME TO unavailable_runs`;
    yield* finishRun("unsaved", 1);
    yield* sql`ALTER TABLE unavailable_runs RENAME TO jones_dispatcher_runs`;
    yield* finishRun("saved", 2);
    const rows = yield* dispatcher.readRuns(10);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { runId: RunId.make("saved"), observedModel: null });
    assert.deepInclude(rows[0]?.usage, { startingContextTokens: null, sendCalls: 0 });
  }).pipe(Effect.provide(layer)),
);

describe("Dispatcher default model setting", () => {
  const instanceId = ProviderInstanceId.make("codex_work");
  const selection: ModelSelection = {
    instanceId,
    model: "gpt-test",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ],
  };
  const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettingsSchema));

  const layer = ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(Sqlite.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "jones-dispatcher-settings-" })),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  it.effect("saves the Dispatcher default whole and clears it with its provider account", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettings.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const saved = (yield* FileSystem.FileSystem)
        .readFileString(settingsPath)
        .pipe(Effect.flatMap(decodeFile));
      assert.isNull((yield* service.getSettings).dispatcherDefaultModelSelection);
      yield* service.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: true },
      });
      yield* service.updateSettings({ dispatcherDefaultModelSelection: selection });
      assert.deepEqual((yield* service.getSettings).dispatcherDefaultModelSelection, selection);
      assert.deepEqual((yield* saved).dispatcherDefaultModelSelection, selection);

      // A later account given the same ID must not become the Dispatcher's.
      yield* service.updateProviderInstance({ operation: "remove", instanceId });
      assert.isNull((yield* service.getSettings).dispatcherDefaultModelSelection);
      assert.isNull((yield* saved).dispatcherDefaultModelSelection);
    }).pipe(Effect.provide(layer)),
  );
});

it.effect("converges two partitioned host stores after concurrent equal-revision writes", () =>
  Effect.gen(function* () {
    const laptop = {
      environmentIds: ["laptop", "mini"],
      revision: Number.MAX_SAFE_INTEGER,
      updatedAt: "2026-12-07T00:00:00.000Z",
    };
    const mini = { ...laptop, environmentIds: ["mini", "laptop"] };
    const reconnect = (local: typeof laptop, peer: typeof laptop) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* writeFailoverOrder(local), local);
        yield* Effect.all([writeFailoverOrder(peer), writeFailoverOrder(local)], {
          concurrency: "unbounded",
        });
        assert.deepEqual(yield* readFailoverOrder(), mini);
        assert.deepEqual(yield* writeFailoverOrder(laptop), mini);
      }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory)));

    yield* Effect.all([reconnect(laptop, mini), reconnect(mini, laptop)], {
      concurrency: "unbounded",
    });
  }),
);

describe("Dispatcher slot history", () => {
  it.effect(
    "tracks retired backing threads newest-first, streams live updates, and excludes archived or deleted threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T10:00:00.000Z"));
        const dispatcher = yield* Dispatcher.DispatcherSlotService;
        const orchestrator = yield* OrchestratorV2;
        const projections = yield* ProjectionStoreV2;
        yield* seedProject;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("history-first-thread"),
          threadId,
          projectId,
          title: "First Dispatcher",
          modelSelection: selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "server",
        });

        const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
        const subscription = yield* dispatcher.subscribe.pipe(
          Stream.runForEach((state) => Queue.offer(updates, state)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(updates);
        assert.notProperty(initial, "history");
        assert.strictEqual(yield* Queue.take((yield* Faults).openedFeeds), 1);

        const firstBound = yield* dispatcher.bind({
          threadId,
          clientRequestId: "history-bind-first",
          expectedRevision: 0,
        });
        assert.notProperty(firstBound, "history");
        assert.deepEqual(yield* Queue.take(updates), firstBound);

        yield* TestClock.adjust("1 hour");
        const secondBound = yield* dispatcher.rotate({
          expectedRevision: firstBound.revision,
          clientRequestId: "history-rotate-second",
        });
        const secondThreadId = secondBound.binding!.threadId;
        const firstThread = yield* projections.getThread(threadId);
        const expectedFirstEntry = {
          threadId,
          threadCreatedAt: DateTime.formatIso(firstThread.createdAt),
          title: "First Dispatcher",
          retiredAt: secondBound.binding!.updatedAt,
        };
        assert.deepEqual(secondBound.history, [expectedFirstEntry]);
        assert.deepEqual(yield* Queue.take(updates), secondBound);

        yield* TestClock.adjust("1 hour");
        const thirdBound = yield* dispatcher.rotate({
          expectedRevision: secondBound.revision,
          clientRequestId: "history-rotate-third",
        });
        const thirdThreadId = thirdBound.binding!.threadId;
        const secondThread = yield* projections.getThread(secondThreadId);
        const expectedSecondEntry = {
          threadId: secondThreadId,
          threadCreatedAt: DateTime.formatIso(secondThread.createdAt),
          title: secondThread.title.trim(),
          retiredAt: thirdBound.binding!.updatedAt,
        };
        assert.deepEqual(thirdBound.history, [expectedSecondEntry, expectedFirstEntry]);
        assert.isFalse(thirdBound.history?.some((entry) => entry.threadId === thirdThreadId));
        assert.deepEqual(yield* Queue.take(updates), thirdBound);

        // Renaming a retired thread updates its live title in history and notifies subscribers.
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("history-rename-first"),
          threadId,
          title: "  Renamed First Dispatcher  ",
        });
        const afterRename = yield* Queue.take(updates);
        assert.deepEqual(afterRename.history, [
          expectedSecondEntry,
          { ...expectedFirstEntry, title: "Renamed First Dispatcher" },
        ]);

        // Archiving a retired thread removes it from history and notifies subscribers.
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("history-archive-second"),
          threadId: secondThreadId,
        });
        const afterArchive = yield* Queue.take(updates);
        assert.deepEqual(afterArchive.history, [
          { ...expectedFirstEntry, title: "Renamed First Dispatcher" },
        ]);

        // Deleting the last retired thread omits `history` completely.
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("history-delete-first"),
          threadId,
        });
        const afterDelete = yield* Queue.take(updates);
        assert.notProperty(afterDelete, "history");
        assert.notProperty(yield* dispatcher.get, "history");

        yield* Fiber.interrupt(subscription);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "re-binding a retired thread removes it from history and moves the old bound thread into history",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));
        const dispatcher = yield* Dispatcher.DispatcherSlotService;
        const orchestrator = yield* OrchestratorV2;
        const projections = yield* ProjectionStoreV2;
        yield* seedProject;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("rebind-first-thread"),
          threadId,
          projectId,
          title: "First Thread",
          modelSelection: selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "server",
        });

        const updates = yield* Queue.unbounded<Awaited<Effect.Success<typeof dispatcher.get>>>();
        const subscription = yield* dispatcher.subscribe.pipe(
          Stream.runForEach((state) => Queue.offer(updates, state)),
          Effect.forkScoped,
        );
        yield* Queue.take(updates);
        assert.strictEqual(yield* Queue.take((yield* Faults).openedFeeds), 1);

        const rev1 = yield* dispatcher.bind({
          threadId,
          clientRequestId: "rebind-1",
          expectedRevision: 0,
        });
        assert.deepEqual(yield* Queue.take(updates), rev1);

        yield* TestClock.adjust("1 hour");
        const rev2 = yield* dispatcher.rotate({
          expectedRevision: rev1.revision,
          clientRequestId: "rebind-2",
        });
        const secondThreadId = rev2.binding!.threadId;
        assert.deepEqual(yield* Queue.take(updates), rev2);

        yield* TestClock.adjust("1 hour");
        const rev3 = yield* dispatcher.rotate({
          expectedRevision: rev2.revision,
          clientRequestId: "rebind-3",
        });
        const thirdThreadId = rev3.binding!.threadId;
        assert.deepEqual(
          rev3.history?.map((entry) => entry.threadId),
          [secondThreadId, threadId],
        );
        assert.deepEqual(yield* Queue.take(updates), rev3);

        // Re-bind the first thread: it leaves history, and the previously bound third thread enters at the front.
        yield* TestClock.adjust("1 hour");
        const rev4 = yield* dispatcher.bind({
          threadId,
          expectedRevision: rev3.revision,
          clientRequestId: "rebind-4",
        });
        const secondThread = yield* projections.getThread(secondThreadId);
        const thirdThread = yield* projections.getThread(thirdThreadId);
        assert.deepEqual(rev4.history, [
          {
            threadId: thirdThreadId,
            threadCreatedAt: DateTime.formatIso(thirdThread.createdAt),
            title: thirdThread.title.trim(),
            retiredAt: rev4.binding!.updatedAt,
          },
          {
            threadId: secondThreadId,
            threadCreatedAt: DateTime.formatIso(secondThread.createdAt),
            title: secondThread.title.trim(),
            retiredAt: rev3.binding!.updatedAt,
          },
        ]);
        assert.deepEqual(yield* Queue.take(updates), rev4);
        assert.deepEqual(yield* dispatcher.get, rev4);

        yield* Fiber.interrupt(subscription);
      }).pipe(Effect.provide(layer)),
  );
});

it.effect(
  "keeps running automatic rotation after an evaluation inherits an interrupt, until shutdown",
  () =>
    Effect.gen(function* () {
      const { dispatcher, updates, subscription, bound } = yield* subscribeBound(null, "24 hours");
      yield* completeRuns(3);
      const realClock = yield* Clock.Clock;
      const started = yield* Deferred.make<void>();
      let armed = false;
      let interrupted = 0;
      let clockCalls = 0;
      const flakyClock: Clock.Clock = {
        ...realClock,
        currentTimeMillis: Effect.gen(function* () {
          clockCalls++;
          if (clockCalls === 1) yield* Deferred.succeed(started, undefined);
          if (armed) {
            interrupted++;
            return yield* Effect.interrupt;
          }
          return yield* realClock.currentTimeMillis;
        }),
      };
      const observer = yield* dispatcher.observeRuns.pipe(
        Effect.provideService(Clock.Clock, flakyClock),
        Effect.forkScoped,
      );
      assert.strictEqual(yield* Queue.take((yield* Faults).openedFeeds), 2);
      yield* Deferred.await(started);

      // Arm interrupts during a periodic evaluation tick: evaluateRotation catches its own
      // interrupt, while keepRunRecords reads Clock.currentTimeMillis outside step(...) and
      // escapes autoRotateIfDue into the evaluations consumer fiber.
      armed = true;
      yield* TestClock.adjust("30 seconds");
      armed = false;
      assert.isAtLeast(interrupted, 2);

      yield* TestClock.adjust("30 minutes");
      // Automatic rotation checks workspace availability with async FileSystem.stat, which can
      // complete after TestClock.adjust returns; await the subscriber update before reading get.
      let rotated = yield* Queue.take(updates);
      while (rotated.revision === bound.revision) rotated = yield* Queue.take(updates);
      assert.strictEqual(rotated.revision, bound.revision + 1);
      assert.strictEqual(rotated.previousThreadId, threadId);
      assert.deepEqual(yield* dispatcher.get, rotated);

      yield* Fiber.interrupt(observer);
      yield* Fiber.interrupt(subscription);
      const callsAfterClose = clockCalls;
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(clockCalls, callsAfterClose);
    }).pipe(Effect.provide(layer)),
);
