import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  type DispatcherDegradation,
  mobileDispatcherRequestPrefix,
} from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { dispatcherDegradationsFromSlot } from "@t3tools/shared/agentAwareness";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { OrchestratorDispatchError, OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import * as Providers from "../../provider/testUtils/providerRegistryMock.ts";
import { readIngressByMessage, recordIngress } from "../ingressProvenance/store.ts";
import { DependencyWakeCommit } from "../threadResultDependencies/DependencyCommit.ts";
import * as DependencyChanges from "../threadResultDependencies/DependencyChanges.ts";
import * as Requests from "../threadResultDependencies/testkit.ts";
import { notification } from "../threadResultDependencies/Wake.ts";
import { isDegradationPending, markDegradationPublished } from "./degradationAlerts.ts";
import * as Dispatcher from "./DispatcherSlotService.ts";
import {
  isAccountFailure,
  layer as recoveryAccountsLayer,
  type RecoveryAccountInput,
  RecoveryAccounts,
} from "./RecoveryAccounts.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { registerFamilyAdapter } from "../accountRouting/accountObservation.ts";

/** What Codex reported on December 20, with no failure code. */
const SIGN_IN_FAILURE =
  "Your access token could not be refreshed because your refresh token was already used.";

const projectId = ProjectId.make("recovery-project");
const threadId = ThreadId.make("failed-dispatcher");
const peerId = ThreadId.make("peer-thread");
const failedAccount = ProviderInstanceId.make("codex");
const otherAccount = ProviderInstanceId.make("codex_other");
const selection: ModelSelection = {
  instanceId: failedAccount,
  model: "gpt-test",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const recovered: ModelSelection = { ...selection, instanceId: otherAccount };

const adapter = (instanceId: ProviderInstanceId): ProviderAdapterShape => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Dispatcher recovery must not start a provider session"),
});
const provider = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  version: "1.0.0",
  models: [],
  slashCommands: [],
  skills: [],
});
const runtime = Replay.layerWithRegistryAndServices(
  { name: "dispatcher-recovery", runtimePolicyOverride: { cwd: "/fixture" } },
  Adapters.layerFromAdapters([adapter(failedAccount), adapter(otherAccount)]),
  {
    databaseLayer: Sqlite.layerMemory,
    serverConfigLayer: ServerConfig.layerTest(process.cwd(), {
      prefix: "jones-dispatcher-recovery-",
    }).pipe(Layer.provide(NodeServices.layer), Layer.orDie),
    runEffectWorker: false,
    runContinuationWorker: false,
    settings: {
      providerInstances: {
        [failedAccount]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [otherAccount]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
  },
);
const dependencies = Layer.mergeAll(
  ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  OrchestrationEventStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  Layer.succeed(
    ManagedProjectFolders,
    ManagedProjectFolders.of({
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      relocateScratchProject: Effect.void,
      ensureScratchProject: Effect.succeed({ projectId }),
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/fixture",
      createNamedProject: () => Effect.succeed({ projectId, workspaceRoot: "/fixture" }),
    }),
  ),
  Providers.layer([provider(failedAccount), provider(otherAccount)]),
  runtime,
  DependencyChanges.layer,
  NodeServices.layer,
);

type ChooseAccount = (input: RecoveryAccountInput) => ModelSelection | null;
const service = (choose: ChooseAccount) =>
  Dispatcher.layerWithRecoveryAccounts.pipe(
    Layer.provide(
      Layer.succeed(
        RecoveryAccounts,
        RecoveryAccounts.of({ select: (input) => Effect.sync(() => choose(input)) }),
      ),
    ),
  );
const layer = (choose: ChooseAccount = () => recovered) =>
  service(choose).pipe(Layer.provideMerge(dependencies));

/** A second service over the same database, as after a server restart. */
const restarted = Effect.map(Layer.build(Layer.fresh(service(() => recovered))), (context) =>
  Context.get(context, Dispatcher.DispatcherSlotService),
);

const createThread = Effect.fn("test.createThread")(function* (id: ThreadId) {
  yield* (yield* OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:" + id),
    threadId: id,
    projectId,
    title: "Dispatcher",
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "server",
  });
});

const setup = Effect.gen(function* () {
  const at = "2026-01-01T00:00:00.000Z";
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    sequence: 1,
    eventId: EventId.make("recovery-project-created"),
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
      title: "Recovery fixture",
      workspaceRoot: process.cwd(),
      defaultModelSelection: selection,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* createThread(threadId);
  const dispatcher = yield* Dispatcher.DispatcherSlotService;
  yield* dispatcher.bind({ threadId, clientRequestId: "bind-recovery" });
  return dispatcher;
});

const ask = Effect.fn("test.ask")(function* (id: string, text: string, to = threadId) {
  yield* (yield* OrchestratorV2).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send:" + id),
    threadId: to,
    messageId: MessageId.make(id),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "mobile",
    dispatchMode: { type: "queue_after_active" },
  });
});

const latestRun = Effect.fn("test.latestRun")(function* (id: ThreadId) {
  const projections = yield* ProjectionStoreV2;
  const shell = yield* projections.getThreadShell(id);
  const run = shell?.latestRunId ? yield* projections.getRun(id, shell.latestRunId) : null;
  return run ?? (yield* Effect.die("expected the thread to have a run"));
});

/** Ends the newest run the way the server records a provider that refused to start. */
const failRun = Effect.fn("test.failRun")(function* (id: ThreadId, message = SIGN_IN_FAILURE) {
  const run = yield* latestRun(id);
  const now = yield* DateTime.now;
  const event = { threadId: id, runId: run.id, occurredAt: now };
  yield* (yield* EventSinkV2).write({
    events: [
      {
        ...event,
        type: "turn-item.updated",
        id: EventId.make("error:" + run.id),
        payload: {
          id: TurnItemId.make("error:" + run.id),
          threadId: id,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: run.ordinal * 100 + 50,
          status: "failed",
          title: "Provider error",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: { class: "provider_error", message, code: null, retryable: false },
        },
      },
      {
        ...event,
        type: "run.updated",
        id: EventId.make("failed:" + run.id),
        payload: { ...run, status: "failed", startedAt: now, completedAt: now },
      },
    ],
  });
  return run.id;
});

const messagesOn = Effect.fn("test.messagesOn")(function* (id: ThreadId) {
  return (yield* (yield* ProjectionStoreV2).getThreadProjection(id)).messages;
});
const boundThread = Effect.flatMap(Dispatcher.DispatcherSlotService, (dispatcher) =>
  Effect.map(dispatcher.get, ({ binding }) => binding!.threadId),
);
const isBlocked = Effect.fn("test.isBlocked")(function* (id: ThreadId) {
  return (yield* (yield* ProjectionStoreV2).getThread(id)).threadMessagesBlocked === true;
});

it.effect("replaces the December 20 Dispatcher and delivers its request once", () => {
  const asked: RecoveryAccountInput[] = [];
  return Effect.gen(function* () {
    const dispatcher = yield* setup;
    const text = `${mobileDispatcherRequestPrefix}phone-request\nSent from the phone\n\nShip it`;
    const attachments = [
      {
        type: "image" as const,
        id: ChatAttachmentId.make("recovery-screenshot"),
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 4,
      },
    ];
    const messageId = MessageId.make("phone-message");
    const commandId = CommandId.make("send-from-phone");
    const provenance = {
      channel: "mobile_ui",
      trustTier: "interactive_authenticated",
      originLabel: "Mobile",
    } as const;
    yield* recordIngress({
      commandId,
      messageId,
      threadId,
      principalKind: "interactive_ui",
      provenance,
      recordedAt: "2026-12-20T23:22:00.000Z",
    });
    yield* (yield* OrchestratorV2).dispatch({
      type: "message.dispatch",
      commandId,
      threadId,
      messageId,
      text,
      attachments,
      createdBy: "user",
      creationSource: "mobile",
      dispatchMode: { type: "start_immediately" },
    });
    const runId = yield* failRun(threadId);
    const failed = yield* dispatcher.get;
    assert.deepInclude(failed, {
      status: "needs_reset",
      issueReason: "run_failed",
      recovery: { runId, state: "recovering" },
    });
    assert.isEmpty(dispatcherDegradationsFromSlot(failed));

    yield* TestClock.adjust("9 seconds");
    yield* dispatcher.autoRotateIfDue;
    assert.equal(yield* boundThread, threadId);
    yield* TestClock.adjust("1 second");
    yield* Effect.all([dispatcher.autoRotateIfDue, dispatcher.autoRotateIfDue], {
      concurrency: "unbounded",
    });
    const slot = yield* dispatcher.get;
    const replacement = slot.binding!.threadId;
    assert.equal(slot.revision, 2);
    assert.equal(slot.previousThreadId, threadId);
    assert.equal(slot.status, "routing");
    assert.isUndefined(slot.heldRequests);
    assert.deepEqual(asked, [
      {
        projectId,
        runtimeMode: "approval-required",
        previous: selection,
        refused: [failedAccount],
      },
    ]);
    assert.deepEqual(
      (yield* (yield* ProjectionStoreV2).getThread(replacement)).modelSelection,
      recovered,
    );

    yield* TestClock.adjust("1 hour");
    yield* dispatcher.autoRotateIfDue;
    const delivered = yield* messagesOn(replacement);
    assert.lengthOf(delivered, 1);
    assert.deepInclude(delivered[0], {
      text,
      attachments,
      createdBy: "user",
      creationSource: "mobile",
    });
    assert.deepEqual(slot.recoveredRequests, [
      {
        fromThreadId: threadId,
        fromMessageId: messageId,
        threadId: replacement,
        messageId: delivered[0]!.id,
      },
    ]);
    assert.deepEqual((yield* readIngressByMessage(delivered[0]!.id))?.provenance, provenance);
    assert.lengthOf(yield* messagesOn(threadId), 1);
  }).pipe(
    Effect.provide(
      layer((input) => {
        asked.push(input);
        return recovered;
      }),
    ),
  );
});

const recordOnRun = Effect.fn("test.recordOnRun")(function* (
  build: (base: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly now: DateTime.Utc;
  }) => Pick<OrchestrationV2DomainEvent, "type" | "payload">,
) {
  const { id: runId } = yield* latestRun(threadId);
  const now = yield* DateTime.now;
  const event = {
    ...build({ threadId, runId, now }),
    id: EventId.make("evidence:" + runId),
    threadId,
    runId,
    occurredAt: now,
  } as OrchestrationV2DomainEvent;
  yield* (yield* EventSinkV2).write({ events: [event] });
});

/** Each leaves one kind of record that a run which did nothing would not have. */
const evidence = {
  "messaged another thread": Effect.gen(function* () {
    yield* createThread(peerId);
    yield* (yield* OrchestratorV2).dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:to-peer"),
      threadId: peerId,
      senderThreadId: threadId,
      messageId: MessageId.make("to-peer"),
      text: "Routed work",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      dispatchMode: { type: "start_immediately" },
    });
  }),
  "launched a thread": Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* (yield* SqlClient.SqlClient)`
      INSERT INTO jones_thread_links (link_id, kind, from_environment_id, from_thread_id,
        to_environment_id, to_thread_id, basis, asserted_by, reverse_state, created_at, updated_at)
      VALUES (${"tl1:" + "a".repeat(64)}, 'launch', 'local', ${threadId}, 'local', ${peerId},
        'launch', 'fixture', 'local', ${now}, ${now})
    `;
  }),
  "wrote an answer": recordOnRun(({ now, ...ids }) => ({
    type: "message.updated",
    payload: {
      ...ids,
      id: MessageId.make("partial-answer"),
      nodeId: null,
      role: "assistant",
      text: "On it",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: now,
      updatedAt: now,
    },
  })),
  "called a tool": recordOnRun(({ now, ...ids }) => ({
    type: "turn-item.updated",
    payload: {
      ...ids,
      id: TurnItemId.make("tool-call"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 120,
      status: "failed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "t3_thread_send",
      input: {},
    },
  })),
};

it.effect.each(Object.entries(evidence))(
  "shows the owner a failed request instead of repeating it when its run %s",
  ([, act]) =>
    Effect.gen(function* () {
      const dispatcher = yield* setup;
      yield* ask("owner-request", "Ship it");
      yield* act;
      const runId = yield* failRun(threadId);
      yield* TestClock.adjust("10 seconds");
      yield* dispatcher.autoRotateIfDue;

      const slot = yield* dispatcher.get;
      const replacement = slot.binding!.threadId;
      assert.equal(slot.revision, 2);
      assert.equal(slot.status, "ready");
      assert.isEmpty(yield* messagesOn(replacement));
      assert.isUndefined(slot.recoveredRequests);
      assert.lengthOf(slot.heldRequests ?? [], 1);
      assert.deepInclude(slot.heldRequests![0], { threadId, runId, reason: "may_have_acted" });
      const [alert] = dispatcherDegradationsFromSlot(slot);
      assert.deepInclude(alert, { threadId, failedRun: { runId, state: "held" } });

      // The replaced thread refuses other threads but still takes the owner's own retry.
      assert.isTrue(yield* isBlocked(threadId));
      yield* TestClock.adjust("1 minute");
      yield* ask("owner-retry", "Ship it again");
      assert.isUndefined((yield* dispatcher.get).heldRequests);
    }).pipe(Effect.provide(layer())),
);

it.effect("finishes a delivery that a restart interrupted without repeating it", () => {
  let offline = true;
  const flaky = Layer.effect(
    OrchestratorV2,
    Effect.map(OrchestratorV2, (real) => ({
      ...real,
      dispatch: (command: Parameters<typeof real.dispatch>[0]) =>
        offline && command.type === "message.dispatch"
          ? Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              }),
            )
          : real.dispatch(command),
    })),
  );
  return Effect.gen(function* () {
    const dispatcher = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    offline = false;
    yield* ask("owner-request", "Ship it");
    yield* failRun(threadId);
    offline = true;
    yield* TestClock.adjust("10 seconds");
    yield* dispatcher.autoRotateIfDue;
    const replacement = yield* boundThread;
    assert.notEqual(replacement, threadId);
    assert.isEmpty(yield* messagesOn(replacement));

    // The server stops after the replacement is committed and before anything is sent.
    yield* (yield* restarted).autoRotateIfDue;
    const [delivered] = yield* messagesOn(replacement);
    assert.equal(delivered?.text, "Ship it");

    // It stops again after the message is accepted and before that is written down.
    yield* sql`UPDATE jones_dispatcher_recoveries SET request_state = 'pending'`;
    const again = yield* restarted;
    yield* again.autoRotateIfDue;
    assert.deepEqual(
      (yield* messagesOn(replacement)).map(({ id }) => id),
      [delivered!.id],
    );
    assert.lengthOf((yield* again.get).recoveredRequests ?? [], 1);
    assert.equal((yield* again.get).revision, 2);
  }).pipe(
    Effect.provide(
      service(() => recovered).pipe(Layer.provide(flaky), Layer.provideMerge(dependencies)),
    ),
  );
});

it.effect("moves messages that waited behind the failure, in order", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    const projections = yield* ProjectionStoreV2;
    yield* ask("first", "Ship it");
    const runId = (yield* latestRun(threadId)).id;
    yield* ask("second", "Then tell me");
    const { runs } = yield* projections.getThreadProjection(threadId);
    const queued = runs.find(({ id }) => id !== runId)!;
    assert.equal(queued.status, "queued");
    const run = runs.find(({ id }) => id === runId)!;
    const now = yield* DateTime.now;
    yield* (yield* EventSinkV2).write({
      events: [
        { ...run, status: "failed" as const, startedAt: now, completedAt: now },
        { ...queued, queueHeld: true },
      ].map((payload) => ({
        type: "run.updated" as const,
        id: EventId.make("held:" + payload.id),
        threadId,
        runId: payload.id,
        occurredAt: now,
        payload,
      })),
    });
    yield* TestClock.adjust("10 seconds");
    yield* dispatcher.autoRotateIfDue;
    const replacement = yield* boundThread;
    assert.notEqual(replacement, threadId);
    assert.deepEqual(
      (yield* messagesOn(replacement)).map(({ text }) => text),
      ["Ship it", "Then tell me"],
    );
    assert.equal((yield* projections.getRun(threadId, queued.id))?.status, "cancelled");
  }).pipe(Effect.provide(layer())),
);

it.effect("stops after five recoveries, stays alerted, and starts over after a reset", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    yield* ask("owner-request", "Ship it");
    const root = (yield* latestRun(threadId)).id;
    const minute = 60_000;
    for (const [index, wait] of [
      10_000,
      2 * minute,
      10 * minute,
      30 * minute,
      120 * minute,
    ].entries()) {
      const { revision, binding } = yield* dispatcher.get;
      const runId = yield* failRun(binding!.threadId, "The provider stopped");
      const failed = yield* dispatcher.get;
      assert.deepEqual(failed.recovery, {
        runId: root,
        state: index === 0 ? "recovering" : "waiting",
      });
      yield* TestClock.adjust(wait - 1);
      yield* dispatcher.autoRotateIfDue;
      assert.equal((yield* dispatcher.get).revision, revision, `too early after ${runId}`);
      yield* TestClock.adjust("1 millis");
      yield* dispatcher.autoRotateIfDue;
      assert.equal((yield* dispatcher.get).revision, revision + 1);
      assert.lengthOf(yield* messagesOn(yield* boundThread), 1);
    }

    const last = yield* boundThread;
    const runId = yield* failRun(last);
    yield* TestClock.adjust("5 hours");
    yield* dispatcher.autoRotateIfDue;
    const stopped = yield* dispatcher.get;
    assert.equal(stopped.binding?.threadId, last);
    assert.deepEqual(stopped.recovery, { runId, state: "stopped" });
    assert.deepInclude(dispatcherDegradationsFromSlot(stopped)[0], {
      threadId: last,
      failedRun: { runId, state: "stopped" },
    });

    const reset = yield* dispatcher.rotate({ clientRequestId: "owner-reset" });
    const fresh = reset.binding!.threadId;
    assert.deepEqual(
      (yield* messagesOn(fresh)).map(({ text }) => text),
      ["Ship it"],
    );
    const next = yield* failRun(fresh);
    assert.deepEqual((yield* dispatcher.get).recovery, { runId: next, state: "recovering" });
  }).pipe(Effect.provide(layer())),
);

it.effect("waits for a usable account, and names every account that refused", () => {
  const asked: RecoveryAccountInput[] = [];
  let available: ModelSelection | null = null;
  return Effect.gen(function* () {
    const dispatcher = yield* setup;
    yield* ask("owner-request", "Ship it");
    const runId = yield* failRun(threadId);
    yield* TestClock.adjust("2 minutes");
    yield* dispatcher.autoRotateIfDue;
    const waiting = yield* dispatcher.get;
    assert.equal(waiting.revision, 1);
    assert.deepEqual(waiting.recovery, { runId, state: "waiting" });
    assert.lengthOf(dispatcherDegradationsFromSlot(waiting), 1);

    available = recovered;
    yield* dispatcher.autoRotateIfDue;
    assert.lengthOf(asked, 1);
    yield* TestClock.adjust("5 minutes");
    yield* dispatcher.autoRotateIfDue;
    const replacement = yield* boundThread;
    assert.notEqual(replacement, threadId);

    yield* failRun(replacement);
    yield* TestClock.adjust("2 minutes");
    yield* dispatcher.autoRotateIfDue;
    assert.sameMembers([...asked.at(-1)!.refused], [failedAccount, otherAccount]);
  }).pipe(
    Effect.provide(
      layer((input) => {
        asked.push(input);
        return available;
      }),
    ),
  );
});

it.effect("alerts once for each failed run, whatever the slot does in between", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    const environmentId = EnvironmentId.make("host");
    yield* ask("owner-request", "Ship it");
    const { id: runId } = yield* latestRun(threadId);
    const alert = (id: RunId, state: string, slotRevision = 1): DispatcherDegradation => ({
      slot: "primary",
      slotRevision,
      threadId,
      observedAt: "2026-12-20T23:22:00.000Z",
      issue: { status: "needs_reset", reason: "thread_unavailable" },
      failedRun: { runId: id, state },
    });
    const pending = (event: DispatcherDegradation) => isDegradationPending(environmentId, event);
    const second = RunId.make("second-run");
    const { failedRun: _failedRun, ...missingThread } = alert(runId, "waiting");
    yield* markDegradationPublished(environmentId, alert(runId, "waiting"));
    assert.isFalse(yield* pending(alert(runId, "waiting")));
    assert.isTrue(yield* pending(alert(runId, "stopped")));
    assert.isTrue(yield* pending(alert(second, "waiting")));
    assert.isTrue(yield* pending(missingThread));

    yield* dispatcher.rotate({ clientRequestId: "owner-reset" });
    yield* markDegradationPublished(environmentId, alert(second, "waiting", 2));
    assert.isFalse(yield* pending(alert(runId, "waiting", 2)));
  }).pipe(Effect.provide(layer())),
);

it.effect("closes replaced Dispatchers to other threads, never to their owner", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    const orchestrator = yield* OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    yield* createThread(peerId);
    const second = (yield* dispatcher.rotate({ clientRequestId: "second" })).binding!.threadId;
    const third = (yield* dispatcher.rotate({ clientRequestId: "third" })).binding!.threadId;
    assert.isTrue(yield* isBlocked(threadId));
    assert.isTrue(yield* isBlocked(second));
    assert.isFalse(yield* isBlocked(third));
    const refused = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:peer-to-retired"),
        threadId,
        senderThreadId: peerId,
        messageId: MessageId.make("peer-to-retired"),
        text: "Late report",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorThreadMessagesBlockedError");
    yield* ask("owner-to-retired", "Still there?");
    assert.lengthOf(yield* messagesOn(threadId), 1);

    const setBlocked = (id: ThreadId, blocked: boolean, key: string) =>
      orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(key + id),
        threadId: id,
        threadMessagesBlocked: blocked,
      });
    // The owner's own choice about a retired thread stands.
    yield* setBlocked(second, false, "owner-opens:");
    yield* dispatcher.autoRotateIfDue;
    assert.isFalse(yield* isBlocked(second));

    // A thread replaced before this server kept retirements appears only in the request history.
    const earlier = ThreadId.make("earlier-dispatcher");
    yield* createThread(earlier);
    const history = `{"revision":0,"binding":{"threadId":"${earlier}"}}`;
    yield* sql`INSERT INTO jones_dispatcher_requests (client_request_id, request_digest, result_json)
      VALUES ('earlier', 'fixture', ${history})`;
    yield* dispatcher.autoRotateIfDue;
    assert.isTrue(yield* isBlocked(earlier));

    yield* dispatcher.bind({ threadId: second, clientRequestId: "bind-again" });
    assert.isFalse(yield* isBlocked(second));
    assert.isTrue(yield* isBlocked(third));
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "keeps a replaced Dispatcher open while it owes an answer, and still reachable by one",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(Requests.time));
      const dispatcher = yield* setup;
      const orchestrator = yield* OrchestratorV2;
      const f = yield* Requests.seed;
      const request = yield* f.send("owed");
      yield* f.sink.write({
        events: [
          f.event({
            type: "run.updated",
            threadId: f.receiver.id,
            runId: f.receiverRun.id,
            payload: { ...f.receiverRun, status: "completed", completedAt: Requests.time },
          }),
        ],
      });
      for (const id of [f.waiter.id, f.receiver.id])
        yield* dispatcher.bind({ threadId: id, clientRequestId: "bind:" + id });
      yield* dispatcher.rotate({ clientRequestId: "after-request" });
      assert.isTrue(yield* isBlocked(f.waiter.id));
      assert.isFalse(yield* isBlocked(f.receiver.id));

      yield* f.sql.withTransaction(
        f.store.answer(f.receiver.id, request.requestId, "fulfilled", "The answer", null),
      );
      yield* dispatcher.autoRotateIfDue;
      assert.isTrue(yield* isBlocked(f.receiver.id));

      const dependency = (yield* f.store.get("dependency:owed"))!;
      const value = notification(dependency);
      const messageId = MessageId.make("owed-answer");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:owed-answer"),
          messageId,
          threadId: f.waiter.id,
          text: `${value.summary}\n\n${value.detail}`,
          notification: value,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(DependencyWakeCommit, {
            dependencyId: dependency.dependencyId,
            generation: dependency.generation,
            waiterThreadId: dependency.waiterThreadId,
            messageId,
          }),
        );
      const [answer] = yield* messagesOn(f.waiter.id);
      assert.include(answer?.text ?? "", "The answer");
    }).pipe(Effect.provide(layer())),
);

it.effect("records runs that nobody watched, including one on a replaced Dispatcher", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    yield* ask("owner-request", "Ship it");
    const failed = yield* failRun(threadId);
    yield* TestClock.adjust("10 seconds");
    yield* dispatcher.autoRotateIfDue;
    yield* ask("owner-retry", "Ship it again");
    const retried = yield* failRun(threadId);
    assert.isEmpty(yield* dispatcher.readRuns(10));

    yield* TestClock.adjust("11 minutes");
    const later = yield* restarted;
    yield* later.autoRotateIfDue;
    const rows = yield* later.readRuns(10);
    assert.deepEqual(
      rows.map(({ runId, onRetiredThread }) => ({ runId, onRetiredThread })),
      [
        { runId: retried, onRetiredThread: true },
        { runId: failed, onRetiredThread: false },
      ],
    );
    for (const row of rows)
      assert.deepInclude(row, {
        threadId,
        runClass: "owner_route",
        outcome: "failed",
        providerInstanceId: failedAccount,
        requestedModel: selection.model,
        observedModel: null,
        completeObservation: false,
        usage: null,
      });
    assert.notInclude(JSON.stringify(rows), "Ship it");
  }).pipe(Effect.provide(layer())),
);

it.effect("recovers and delivers when run records cannot be written", () =>
  Effect.gen(function* () {
    const dispatcher = yield* setup;
    yield* (yield* SqlClient.SqlClient)`DROP TABLE jones_dispatcher_runs`;
    yield* ask("owner-request", "Ship it");
    yield* failRun(threadId);
    yield* TestClock.adjust("10 seconds");
    yield* dispatcher.autoRotateIfDue;
    const replacement = yield* boundThread;
    assert.notEqual(replacement, threadId);
    assert.lengthOf(yield* messagesOn(replacement), 1);
    assert.equal((yield* Effect.flip(dispatcher.readRuns(10))).code, "storage_unavailable");
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "preserves per-run cross-thread allowlist precision while hoisting the cross-thread check",
  () =>
    Effect.gen(function* () {
      const dispatcher = yield* setup;
      yield* createThread(peerId);
      // First failed run sends a message to peerId -> must be held as may_have_acted.
      yield* ask("first-acted", "Route to peer");
      yield* (yield* OrchestratorV2).dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:peer-during-first"),
        threadId: peerId,
        senderThreadId: threadId,
        messageId: MessageId.make("peer-during-first"),
        text: "Forwarded work",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "start_immediately" },
      });
      const firstRunId = yield* failRun(threadId);
      // Advance clock so the second failed run starts strictly after the cross-thread send and does nothing.
      yield* TestClock.adjust("5 seconds");
      yield* ask("second-clean", "Follow up cleanly");
      yield* failRun(threadId);
      yield* TestClock.adjust("10 seconds");
      yield* dispatcher.autoRotateIfDue;

      const slot = yield* dispatcher.get;
      const replacement = slot.binding!.threadId;
      assert.notEqual(replacement, threadId);
      assert.deepEqual(
        (yield* messagesOn(replacement)).map(({ text }) => text),
        ["Follow up cleanly"],
      );
      assert.lengthOf(slot.heldRequests ?? [], 1);
      assert.deepInclude(slot.heldRequests![0], {
        threadId,
        runId: firstRunId,
        reason: "may_have_acted",
      });
    }).pipe(Effect.provide(layer())),
);

const DAY_MS = 86_400_000;
const driver = ProviderDriverKind.make("codex");
const failed = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex_other");
const previous: ModelSelection = {
  instanceId: failed,
  model: "gpt-test",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const models: ServerProvider["models"] = [
  {
    slug: previous.model,
    name: "Fixture",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Effort",
          type: "select",
          options: [{ id: "high", label: "High" }],
        },
      ],
    }),
  },
];

interface Account {
  readonly id: ProviderInstanceId;
  readonly enabled?: boolean;
  /** Whether a fresh native check of the account succeeds. */
  readonly verified?: boolean;
  readonly signedOut?: boolean;
}

const snapshotOf = ({ id, enabled = true, signedOut = false }: Account): ServerProvider => ({
  instanceId: id,
  driver,
  status: "ready",
  enabled,
  installed: true,
  auth: { status: signedOut ? "unauthenticated" : "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  version: "1.0.0",
  models,
  slashCommands: [],
  skills: [],
});

const instanceOf = (account: Account): ProviderInstance => {
  const instance = {
    instanceId: account.id,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: `codex:${account.id}` },
    displayName: undefined,
    enabled: account.enabled ?? true,
    snapshot: { getSnapshot: Effect.succeed(snapshotOf(account)) },
    orchestrationAdapter: {},
    textGeneration: {},
  } as unknown as ProviderInstance;
  registerFamilyAdapter(instance.orchestrationAdapter, {
    driverKind: driver,
    observe: () =>
      Effect.succeed(
        account.verified === false
          ? undefined
          : {
              accountIdentity: `${account.id}-identity`,
              models,
              allowance: () => ({
                status: "eligible" as const,
                weekly: [{ usedPercent: 10, resetsAt: 3 * DAY_MS, durationMs: 7 * DAY_MS }],
              }),
            },
      ),
  });
  return instance;
};

/** `routed` accounts can be checked by account routing. Without it only the catalog can answer. */
const layerFor = (accounts: ReadonlyArray<Account>, routed: boolean) => {
  const instances = accounts.map(instanceOf);
  const find = (id: ProviderInstanceId) => instances.find(({ instanceId }) => instanceId === id);
  return recoveryAccountsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Providers.layer(accounts.map(snapshotOf)),
        routed
          ? Layer.succeed(ProviderInstanceRegistry, {
              getInstance: (id) => Effect.succeed(find(id)),
              getCatalogSource: find,
              listInstances: Effect.succeed(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            })
          : Layer.empty,
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            accounts.map(({ id, enabled = true }) => [id, { driver, enabled }]),
          ),
        }),
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) => ({
            ...store,
            get: () =>
              Effect.succeedSome({
                projectId,
                workspaceRoot: process.cwd(),
              } as ProjectStore.ProjectRow),
          })),
        ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
        Layer.succeed(
          ManagedProjectFolders,
          ManagedProjectFolders.of({
            scratchRoot: Effect.succeedNone,
            settledScratchRoot: Effect.succeedNone,
            relocateScratchProject: Effect.void,
            ensureScratchProject: Effect.succeed({ projectId }),
            isScratchProject: () => Effect.succeed(false),
            folderForThread: () => Effect.succeedNone,
            namedProjectsRoot: "/fixture",
            createNamedProject: () => Effect.succeed({ projectId, workspaceRoot: "/fixture" }),
          }),
        ),
        NodeServices.layer,
      ),
    ),
  );
};

const select = (refused: ReadonlyArray<ProviderInstanceId>) =>
  Effect.flatMap(RecoveryAccounts, (accounts) =>
    accounts.select({ projectId, runtimeMode: "full-access", previous, refused }),
  );
const onOther = { ...previous, instanceId: other };

describe("accounts for a failed Dispatcher", () => {
  it.effect.each([
    {
      name: "keeps the account when the failure was not about it",
      accounts: [{ id: failed }, { id: other }],
      refused: [],
      expected: previous,
    },
    {
      name: "moves to another account with the same model and options",
      accounts: [{ id: failed }, { id: other }],
      refused: [failed],
      expected: onOther,
    },
    {
      name: "never uses a disabled account",
      accounts: [
        { id: failed, verified: false },
        { id: other, enabled: false },
      ],
      refused: [failed],
      expected: null,
    },
    {
      name: "returns to the refused account only once a fresh check passes",
      accounts: [{ id: failed }, { id: other, verified: false }],
      refused: [failed],
      expected: previous,
    },
    {
      name: "waits while no account passes a fresh check",
      accounts: [
        { id: failed, verified: false },
        { id: other, verified: false },
      ],
      refused: [failed, other],
      expected: null,
    },
  ])("$name", ({ accounts, refused, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* select(refused), expected);
    }).pipe(Effect.provide(layerFor(accounts, true))),
  );

  it.effect.each([
    { name: "uses a refreshed account", account: { id: failed }, expected: previous },
    {
      name: "waits for a signed-out account",
      account: { id: failed, signedOut: true },
      expected: null,
    },
  ])("$name when account routing cannot check it", ({ account, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* select([failed]), expected);
    }).pipe(Effect.provide(layerFor([account], false))),
  );
});

describe("account failures", () => {
  const failure = (
    message: string,
    change: Partial<OrchestrationV2ProviderFailure> = {},
  ): OrchestrationV2ProviderFailure => ({
    class: "provider_error",
    message,
    code: null,
    retryable: false,
    ...change,
  });

  it.each([
    [
      failure(
        "Your access token could not be refreshed because your refresh token was already used.",
      ),
      true,
    ],
    [failure("Please log in again."), true],
    [failure("The provider stopped", { code: "unauthorized" }), true],
    [failure("The provider stopped", { class: "usage_limit" }), true],
    [failure("The provider stopped"), false],
    [failure("The context window is 200000 tokens"), false],
    [failure("Remove the access token setting", { class: "validation_error" }), false],
    [null, false],
  ])("reads %j as an account failure: %s", (value, expected) => {
    expect(isAccountFailure(value)).toBe(expected);
  });
});
