import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type DispatcherDegradation,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProviderAdapterV2Shape } from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ServerConfig from "../../config.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import * as Providers from "../../provider/testUtils/providerRegistryMock.ts";
import * as Dispatcher from "./DispatcherSlotService.ts";
import { dispatcherDigest, ROTATION_COMMAND_PREFIX } from "./slotStore.ts";
import { isDegradationPending, markDegradationPublished } from "./degradationAlerts.ts";
import { dispatcherRpcHandlers } from "./ws.ts";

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
const adapter: ProviderAdapterV2Shape = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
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
    { instanceId, enabled: true, installed: true, models: [] } as unknown as ServerProvider,
  ]),
  runtime,
  NodeServices.layer,
);
const layer = Dispatcher.layer.pipe(Layer.provideMerge(dependencies));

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
    assert.deepEqual(yield* projections.getThread(threadId), prior);
    const replacement = yield* projections.getThread(rotated.binding!.threadId);
    assert.strictEqual(replacement.title, "Dispatcher");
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
