/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthSessionId,
  EnvironmentId,
  ProviderThreadId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  ScheduledTaskId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ExecutionNode } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PullRequestDetail, PullRequestOperationError } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SettlementOrigins from "../settlementOrigins/SettlementOrigins.ts";
import * as GuardStore from "../destructiveGuardHold/store.ts";
import * as Fiber from "effect/Fiber";
import * as AuthSessions from "../../persistence/AuthSessions.ts";
import * as ConversationReselection from "../runtime/ProviderConversationReselection.ts";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Ref from "effect/Ref";
import * as Replay from "effect-codex-app-server/replay";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import { CurrentStartedTurnContinuation } from "../provider/StartAdmission.ts";
import * as ReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import {
  evaluatePullRequestWatch,
  pullRequestWatchMessage,
} from "../../orchestration-v2/pullRequestWatch.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Tracer from "effect/Tracer";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "../../orchestration-v2/ProviderContinuationService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { queuedToolBoundaryTarget } from "../../orchestration-v2/QueuedToolBoundary.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type {
  ProviderAdapterSessionRuntime,
  ProviderAdapterShape,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import { buildCodexTurnStartParams } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_PROVIDER,
  ClaudeProviderCapabilities,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { withOwnerSelectionIngress } from "../threadConfiguration/ownerIngress.ts";
import * as AgentPullRequestEnds from "../../orchestration-v2/AgentPullRequestEnds.ts";
import * as PullRequestWatchReactor from "../../orchestration-v2/PullRequestWatchReactor.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { layerNoTaskFolders } from "./ProviderTurnStart.testkit.ts";

const PlatformTestLayer = Layer.merge(
  // Runtime text generators now take HttpClient from the entry point.
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const VcsDriverRegistryTestLayer = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(PlatformTestLayer),
);

const CheckpointStoreTestLayer = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistryTestLayer),
);
const GitWorkflowTestLayer = Layer.mock(GitWorkflow.GitWorkflowService)({
  pruneWorktrees: () => Effect.void,
  createWorktree: () => Effect.succeed({} as never),
});
const ProjectServiceTestLayer = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapterShape;
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  // No supportedRuntimeModes: every runtime mode runs as stored.
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;

const testProviderRegistry = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
  getCatalogSource: (instanceId) =>
    [providerInstance, alternateProviderInstance].find(
      (instance) => instanceId === instance.instanceId,
    ),
  getInstance: (instanceId) =>
    Effect.succeed(
      [providerInstance, alternateProviderInstance].find(
        (instance) => instanceId === instance.instanceId,
      ),
    ),
  listInstances: Effect.succeed([providerInstance, alternateProviderInstance]),
  listUnavailable: Effect.succeed([]),
  streamChanges: Stream.empty,
  subscribeChanges: Effect.never,
});
const TestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  testProviderRegistry,
);

/** Seed a project row the way a committed `project.created` event folds into it. */
const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

// Install the observer before the orchestrator captures the projection methods.
const queuePreflightObserver = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const preflight = store.hasQueuedToolBoundaryWork;
    const spy = vi.spyOn(store, "hasQueuedToolBoundaryWork").mockImplementation(preflight);
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }),
).pipe(Layer.provide(ProjectionStore.layer));

const TestLayer = Layer.mergeAll(
  AgentPullRequestEnds.layer,
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
  AuthSessions.layer,
).pipe(
  Layer.provide(queuePreflightObserver),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(CheckpointStoreTestLayer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(TestProviderInstanceRegistry),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(layerNoTaskFolders),
  Layer.provide(
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
  ),
  Layer.provide(GitWorkflowTestLayer),
  Layer.provide(ProjectServiceTestLayer),
  Layer.provide(PlatformTestLayer),
);

const selfSettlementFixture = Effect.fnUntraced(function* (prefix: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const threadId = ThreadId.make(prefix);
  const projectId = ProjectId.make(`${prefix}-project`);
  yield* seedProject({
    projectId,
    title: "Self settlement project",
    workspaceRoot: process.cwd(),
    defaultModelSelection: modelSelection,
    createdAt: DateTime.formatIso(yield* DateTime.now),
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${prefix}-create`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    projectId,
    title: "Self settlement",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${prefix}-start`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`${prefix}-message`),
    text: "Finish this task",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  const initial = yield* orchestrator.getThreadProjection(threadId);
  const run = initial.runs[0]!;
  const provider = initial.providerThreads[0]!;
  const callerSpy = vi
    .spyOn(sessions, "isMcpCallerAttached")
    .mockImplementation((input) =>
      Effect.succeed(
        input.threadId === threadId &&
          input.mcpCredentialId === "self-credential" &&
          input.providerSessionId === provider.providerSessionId,
      ),
    );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      callerSpy.mockRestore();
    }),
  );
  const request = {
    threadId,
    commandId: CommandId.make(`${prefix}-request`),
    mcpCredentialId: "self-credential",
    providerInstanceId: modelSelection.instanceId,
  };
  const now = yield* DateTime.now;
  const providerSession = {
    id: provider.providerSessionId!,
    driver,
    providerInstanceId: modelSelection.instanceId,
    status: "running" as const,
    cwd: process.cwd(),
    model: modelSelection.model,
    capabilities: CodexProviderCapabilities,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${prefix}-attached`),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: providerSession,
      },
    ],
  });
  return { orchestrator, sink, sessions, threadId, run, provider, providerSession, request };
});

const insertPendingGuard = (threadId: ThreadId, holdId: string) =>
  GuardStore.insertHold({
    threadId,
    holdId,
    clientRequestId: undefined,
    requestDigest: undefined,
    createdAt: "1970-01-01T00:00:00.000Z",
    expiresAt: "2999-01-01T00:00:00.000Z",
    payload: {
      environmentId: EnvironmentId.make("guard-env"),
      origin: { channel: "interactive_ui", originLabel: "Test", isVoice: false },
      items: [
        {
          itemId: "workspace",
          effectDigest: "a".repeat(64),
          title: "Remove workspace",
          shortExplanation: "No backup",
          reversibility: "irreversible",
        },
      ],
    },
  });

const queuedToolFixture = Effect.fnUntraced(function* (prefix: string) {
  yield* seedProject({
    projectId: ProjectId.make(`${prefix}-project`),
    title: "Tool boundary",
    workspaceRoot: `/synthetic/${prefix}`,
    defaultModelSelection: modelSelection,
    createdAt: "2026-10-04T00:00:00.000Z",
  });
  const fixture = yield* selfSettlementFixture(prefix);
  const { orchestrator, sink, sessions, threadId, run, provider, providerSession } = fixture;
  const now = yield* DateTime.now;
  const turnId = ProviderTurnId.make(`${prefix}-turn`);
  const sessionSpy = vi.spyOn(sessions, "get").mockReturnValue(
    Effect.succeedSome({
      providerSession,
      providerSessionId: providerSession.id,
      instanceId: modelSelection.instanceId,
      driver,
      events: Stream.empty,
      ensureThread: () => Effect.die("Unexpected ensure"),
      resumeThread: () => Effect.die("Unexpected resume"),
      startTurn: () => Effect.die("Unexpected start"),
      steerTurn: () => Effect.die("Effects are not executed by this test"),
      interruptTurn: () => Effect.die("Unexpected interrupt"),
      respondToRuntimeRequest: () => Effect.die("Unexpected response"),
      readThreadSnapshot: () => Effect.die("Unexpected snapshot"),
      rollbackThread: () => Effect.die("Unexpected rollback"),
      forkThread: () => Effect.die("Unexpected fork"),
    } satisfies ProviderAdapterSessionRuntime),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
  const root = (yield* orchestrator.getThreadProjection(threadId)).nodes.find(
    (node) => node.id === run.rootNodeId,
  )!;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${prefix}-running`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      },
      {
        id: EventId.make(`${prefix}-root-running`),
        type: "node.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...root, status: "running", providerTurnId: turnId },
      },
      {
        id: EventId.make(`${prefix}-turn`),
        type: "provider-turn.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: turnId,
          providerThreadId: provider.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
  const queue = (
    text: string,
    selection: ModelSelection = modelSelection,
    eligibility: boolean | null = true,
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      threadId,
      commandId: CommandId.make(`${prefix}-queue-${text}`),
      ...(eligibility === null ? {} : { queuedToolBoundaryEligible: eligibility }),
      messageId: MessageId.make(`${prefix}-${text}`),
      createdBy: "user",
      creationSource: "web",
      text,
      modelSelection: selection,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
  const tool = (
    id: string,
    status: OrchestrationV2ExecutionNode["status"] = "completed",
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make(`${prefix}-${id}`),
    threadId,
    runId: run.id,
    parentNodeId: run.rootNodeId,
    rootNodeId: run.rootNodeId!,
    kind: "tool_call",
    status,
    countsForRun: false,
    providerThreadId: provider.id,
    providerTurnId: turnId,
    nativeItemRef: { driver, nativeId: id, strength: "strong" },
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
  });
  let eventOrdinal = 0;
  const writeTool = (node: OrchestrationV2ExecutionNode) =>
    sink.write({
      events: [
        {
          id: EventId.make(`${prefix}-node-event-${++eventOrdinal}`),
          type: "node.updated",
          threadId,
          runId: node.runId ?? run.id,
          occurredAt: now,
          payload: node,
        },
      ],
    });
  const react = (
    node: OrchestrationV2ExecutionNode,
    beforeLock: Effect.Effect<void> = Effect.void,
  ) =>
    Effect.gen(function* () {
      const reacted = yield* Deferred.make<void>();
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const preflightSpy = vi.mocked(store.hasQueuedToolBoundaryWork);
      const preflight = preflightSpy.getMockImplementation()!;
      const withLock = executor.withLock;
      preflightSpy.mockImplementation((id, runId) =>
        preflight(id, runId).pipe(
          Effect.tap((ready) =>
            id === threadId && !ready ? Deferred.succeed(reacted, undefined) : Effect.void,
          ),
        ),
      );
      let intercepted = false;
      const observedLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        id,
        effect,
      ) =>
        Effect.suspend(() => {
          const intercept = id === threadId && !intercepted;
          if (intercept) intercepted = true;
          return (intercept ? beforeLock : Effect.void).pipe(
            Effect.andThen(withLock(id, effect)),
            Effect.ensuring(intercept ? Deferred.succeed(reacted, undefined) : Effect.void),
          );
        });
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observedLock);
      return yield* Effect.gen(function* () {
        const stored = yield* writeTool(node);
        yield* Deferred.await(reacted);
        return stored[0]!;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            preflightSpy.mockImplementation(preflight);
            lockSpy.mockRestore();
          }),
        ),
      );
    });
  return { ...fixture, turnId, now, queue, tool, writeTool, react, sessionSpy };
});

it.effect("delivers sibling results once while an owner correction waits for the last tool", () =>
  Effect.gen(function* () {
    const f = yield* queuedToolFixture("busy-parent");
    const { threadId, orchestrator } = f;
    const requests = yield* Continuations.ProviderContinuationRequests;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const projection = orchestrator.getThreadProjection(threadId);
    const delegate = Effect.fn(function* (name: string) {
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make(`delegate:${name}`),
        parentThreadId: threadId,
        parentRunId: f.run.id,
        parentNodeId: f.run.rootNodeId!,
        task: name,
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: {
          environmentId: EnvironmentId.make("synthetic"),
          threadId: ThreadId.make(`child:${name}`),
          label: name,
        },
        completionWake: "always",
      });
      const task = recorded.storedEvents.find(
        ({ event }) => event.type === "subagent.updated",
      )?.event;
      if (task?.type !== "subagent.updated") throw new Error(`Missing child ${name}`);
      return task.payload.id;
    });
    const complete = (taskId: NodeId, result: string) =>
      orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`finish:${taskId}`),
        parentThreadId: threadId,
        taskId,
        status: "completed",
        result,
        stoppedThere: "ran-out",
      });
    // A later request for this thread runs after all preceding continuation dispatches.
    const drain = Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* requests.offer({
        threadId,
        providerThreadId: f.provider.id,
        driver,
        detail: null,
        dispatchIfCurrent: () => Deferred.succeed(done, undefined).pipe(Effect.as(Option.none())),
      });
      yield* Deferred.await(done);
    });
    const first = yield* delegate("first");
    const second = yield* delegate("second");
    const late = yield* delegate("late");
    const unrelated = yield* delegate("unrelated");
    yield* f.writeTool(f.tool("last", "running"));
    const correction = "Use the corrected target";
    yield* Effect.all([complete(first, "Alpha"), complete(second, "Beta"), f.queue(correction)], {
      concurrency: "unbounded",
    });

    // Both completions committed at the same test-clock instant. Redeliver the first offer
    // before starting the worker so the duplicate must resolve the same live cohort.
    const offer = (yield* requests.take).request;
    yield* requests.offer(offer);
    yield* requests.offer(offer);
    yield* Layer.build(ProviderContinuationService.layer);
    yield* drain;
    yield* f.react(f.tool("other"));
    const busy = yield* projection;
    const owner = busy.messages.find((message) => message.text === correction)!;
    assert.equal(busy.runs.find((run) => run.id === owner.runId)?.status, "queued");
    const wake = busy.messages.find((message) => message.delegatedCompletion)!;
    assert.sameMembers([...wake.delegatedCompletion!.taskIds], [first, second]);
    assert.include(wake.text, "Alpha");
    assert.include(wake.text, "Beta");
    yield* complete(late, "Gamma");
    assert.equal(
      (yield* projection).subagents.find((task) => task.id === late)?.completionDelivery?.state,
      "pending",
    );
    const accept = (key: string) =>
      orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make(key),
        threadId,
        messageId: wake.id,
      });
    yield* accept("first-accept");
    yield* drain;
    const after = yield* projection;
    const successor = after.messages.find(
      (message) => message.delegatedCompletion?.generation === 2,
    )!;
    assert.deepEqual(successor.delegatedCompletion?.taskIds, [late]);
    assert.include(successor.text, "Gamma");
    assert.equal(after.runs.find((run) => run.id === owner.runId)?.status, "queued");
    assert.equal(after.subagents.find((task) => task.id === unrelated)?.status, "running");
    yield* accept("duplicate-accept");
    yield* drain;
    yield* f.react(f.tool("last"));
    const final = yield* projection;
    assert.equal(final.messages.find((message) => message.id === owner.id)?.runId, f.run.id);
    const parent = final.runs.find((run) => run.id === f.run.id)!;
    assert.equal(parent.status, "running");
    assert.equal(parent.delegatedCompletion?.delivery?.messageId, successor.id);
    const steers = (yield* outbox.listByThreadId(threadId)).flatMap(({ request }) =>
      request.type === "provider-turn.steer-batch"
        ? request.messageIds
        : request.type === "provider-turn.steer"
          ? [request.messageId]
          : [],
    );
    assert.sameMembers(steers, [wake.id, successor.id, owner.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestLayer,
        Continuations.layer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
      ),
    ),
  ),
);

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const makeGoalWatchReplay = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly cwd: string;
  readonly objective: string;
  readonly messageId: MessageId;
  readonly text: string;
  readonly end: "yield" | "Stop" | "refusal";
}) {
  const { name, cwd, objective, messageId, text, end } = input;
  const nativeThreadId = "native-goal";
  const goal = {
    threadId: nativeThreadId,
    objective,
    status: "active",
    tokenBudget: null,
    tokensUsed: 10,
    timeUsedSeconds: 3,
    createdAt: 1782622440,
    updatedAt: 1782622450,
  };
  const paused = { ...goal, status: "paused", tokensUsed: 12 };
  const inbound = (
    method: string,
    params: object,
    label = method,
  ): Replay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label,
    frame: { method, params: { threadId: nativeThreadId, ...params } },
  });
  const request = (id: number, method: string, params: object, result: object) =>
    [
      {
        type: "expect_outbound",
        label: method,
        frame: { id, method, params: { threadId: nativeThreadId, ...params } },
      },
      { type: "emit_inbound", frame: { id, result } },
    ] satisfies Array<Replay.CodexAppServerReplayEntry>;
  const start = yield* buildCodexTurnStartParams({
    nativeThreadId,
    codexInput: [{ type: "text", text: objective }],
    runtimePolicy: { cwd, runtimeMode: "full-access", interactionMode: "default" },
    modelSelection,
    hasT3Mcp: true,
  });
  const preamble = Codex.codexReplayPreamble({
    nativeThreadId,
    nativeTurnId: "first",
    prompt: objective,
    cwd,
  });
  const delivery = [
    ...request(
      4,
      "turn/steer",
      {
        expectedTurnId: "next",
        clientUserMessageId: messageId,
        input: [{ type: "text", text }],
      },
      { turnId: "next" },
    ),
    inbound("item/completed", {
      turnId: "next",
      item: {
        type: "userMessage",
        id: "ci-result",
        clientId: messageId,
        content: [{ type: "text", text, text_elements: [] }],
      },
    }),
  ];
  const completed = inbound(
    "turn/completed",
    { turn: Codex.makeCodexReplayTurn({ id: "next", status: "completed" }) },
    "finish",
  );
  const pauseId = end === "refusal" ? 4 : 5;
  const transcript = Codex.withCodexSetup(
    Codex.makeCodexReplayTranscript({
      scenario: name,
      entries: [
        ...preamble.map((entry) =>
          entry.type === "expect_outbound" && entry.label === "turn/start"
            ? { ...entry, frame: { id: 3, method: "turn/start", params: start } }
            : entry,
        ),
        inbound("thread/goal/updated", { turnId: "first", goal }),
        inbound("turn/completed", {
          turn: Codex.makeCodexReplayTurn({ id: "first", status: "completed" }),
        }),
        inbound("thread/goal/updated", { turnId: null, goal: { ...goal, tokensUsed: 11 } }),
        inbound(
          "turn/started",
          { turn: Codex.makeCodexReplayTurn({ id: "next", status: "inProgress" }) },
          "continue",
        ),
        ...(end === "refusal" ? [] : delivery),
        ...(end === "yield" ? [completed] : []),
        ...request(pauseId, "thread/goal/set", { status: "paused" }, { goal: paused }),
        ...(end === "yield"
          ? []
          : [
              ...request(pauseId + 1, "turn/interrupt", { turnId: "next" }, {}),
              inbound("thread/goal/updated", { turnId: "next", goal: paused }),
              inbound(
                "turn/completed",
                { turn: Codex.makeCodexReplayTurn({ id: "next", status: "interrupted" }) },
                "finish",
              ),
            ]),
      ],
    }),
  );
  const resume = yield* Deferred.make<void>();
  const finish = yield* Deferred.make<void>();
  const replay = yield* Replay.makeReplayDriver(transcript, {
    beforeEmitInbound: (entry) =>
      entry.label === "continue"
        ? Deferred.await(resume)
        : entry.label === "finish"
          ? Deferred.await(finish)
          : Effect.void,
  });
  const admitting = yield* Deferred.make<void>();
  const steering = yield* Deferred.make<void>();
  // Hold the real continuation read until the worker starts steering. A steer can
  // arrive after the first turn ends but before the next one is registered.
  const runtime = ReplayHarness.layerWithRegistryAndServices(
    { name, runtimePolicyOverride: { cwd } },
    Codex.layer({
      transcript,
      driver: replay,
      onSessionOpened(session) {
        const steer = session.steerTurn;
        vi.spyOn(session, "steerTurn").mockImplementation((input) =>
          Deferred.succeed(steering, undefined).pipe(Effect.andThen(steer(input))),
        );
      },
    }),
    {
      configureMcp: true,
      // The recorded turn context predates agent feedback, which now defaults on.
      settings: { agentFeedback: { mode: "off" } },
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (...args) =>
          Effect.gen(function* () {
            if (
              (yield* CurrentStartedTurnContinuation) !== undefined &&
              args[1].some((field) => field === "runs")
            ) {
              yield* Deferred.succeed(admitting, undefined);
              yield* Deferred.await(steering);
              if (end === "refusal")
                return yield* new ProjectionStore.ProjectionStoreReadError({ threadId: args[0] });
            }
            return yield* store.getThreadRecords(...args);
          }),
        getTurnStartContext: (...args) =>
          Effect.gen(function* () {
            if ((yield* CurrentStartedTurnContinuation) !== undefined) {
              yield* Deferred.succeed(admitting, undefined);
              yield* Deferred.await(steering);
              if (end === "refusal")
                return yield* new ProjectionStore.ProjectionStoreReadError({ threadId: args[0] });
            }
            return yield* store.getTurnStartContext(...args);
          }),
      }),
    },
  );
  const cursor = Ref.get(replay.state).pipe(
    Effect.map((state) => {
      assert.isNull(state.failure, state.failure?.message);
      return state.cursor;
    }),
  );
  return {
    runtime,
    cursor,
    totalEntries: transcript.entries.length,
    continueGoal: Deferred.succeed(resume, undefined).pipe(
      Effect.andThen(Deferred.await(admitting)),
    ),
    finishWork: Deferred.succeed(finish, undefined),
    release: Effect.forEach(
      [resume, steering, finish],
      (gate) => Deferred.succeed(gate, undefined),
      { discard: true },
    ),
  };
});

it.effect.each(["yield", "Stop", "refusal"] as const)(
  "handles a watched CI failure during Codex goal continuation (%s)",
  (end) =>
    Effect.gen(function* () {
      const name = `goal-ci-failure-${end}`;
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(name);
      const projectId = ProjectId.make(name);
      const objective = "Repair failed checks and finish only after CI passes";
      const at = DateTime.formatIso(yield* DateTime.now);
      const detail = {
        ...watchedPullRequestDetail({ projectId, number: 14, at }),
        checks: [
          { name: "Check", status: "failure", required: true, description: null, url: null },
          { name: "Advisory", status: "pending", required: false, description: null, url: null },
        ],
        jonesCheckObservation: {
          headSha: "abc1234def",
          enumerationComplete: true,
          workflowState: "pending",
          requiredSetKnown: true,
          requiredState: "failure",
          requiredChecks: ["Check"],
        },
      } satisfies PullRequestDetail;
      const report = evaluatePullRequestWatch(
        {
          headSha: null,
          startedAt: at,
          awaitingBaseline: "all",
          checksPending: true,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          conflicting: false,
          remarksThrough: at,
          remarkIds: [],
          wakes: 0,
        },
        detail,
        [],
        Date.parse(at),
      );
      const { text } = pullRequestWatchMessage({ ...detail, headSha: report.next.headSha, report });
      const messageId = MessageId.make("message:pr-watch:00000000-0000-4000-8000-000000000000");
      const replay = yield* makeGoalWatchReplay({ name, cwd, objective, messageId, text, end });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const projection = orchestrator.getThreadProjection(threadId);
        const delivery = outbox
          .listSteersByMessageIds(threadId, [messageId])
          .pipe(Effect.map((rows) => rows.map((row) => row.status)));
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: Codex.CODEX_TEST_THREAD_TITLE,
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
          commandId: CommandId.make("start"),
          threadId,
          messageId: MessageId.make("objective"),
          text: objective,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* replay.cursor;
        // Arm after Codex has finished its first turn but before it starts the next one.
        yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-thread.updated" && event.payload.goal?.tokensUsed === 11,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const [run] = (yield* projection).runs;
        assert.isDefined(run);
        assert.equal(run.status, "running");
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("arm"),
          threadId,
          host: "github.com",
          repository: detail.repository,
          number: detail.number,
          watching: true,
          checksPending: true,
          link: { url: detail.url, source: "agent" },
        });
        const armed = yield* projection;
        assert.isTrue(armed.thread.pullRequests?.[0]?.watch?.checksPending);
        assert.isFalse(armed.messages.some((message) => message.notification !== undefined));
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const [provider] = armed.providerThreads;
        assert.isDefined(provider);
        assert.isNotNull(provider.providerSessionId);
        const session = Option.getOrThrow(yield* sessions.get(provider.providerSessionId));
        assert.isDefined(session.subscribeEvents);
        const subscription = yield* Effect.acquireRelease(
          session.subscribeEvents(),
          (events) => events.close,
        );
        // Match the exact watch message ID in the transcript, with distinct IDs on a duplicate wake.
        let sequence = 0;
        let observed: PullRequestDetail = detail;
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provideService(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(sequence++)),
          ),
          Effect.provide(
            Layer.mock(PullRequestService.PullRequestService)({
              pollsChecks: () => false,
              withSharedProjectReads: (effect) => effect,
              watchFingerprint: () => Effect.succeed(null),
              detail: () => Effect.succeed(observed),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        );
        yield* reactor.sweep;
        const recorded = yield* projection;
        const notice = recorded.messages.find((message) => message.id === messageId);
        assert.isDefined(notice);
        assert.equal(notice.runId, run.id);
        assert.equal(notice.notification?.outcome, "failed");
        assert.nestedPropertyVal(notice.notification, "source.pullRequest.headSha", detail.headSha);
        assert.include(notice.text, "Checks failed on abc1234");
        assert.include(notice.text, "  - Check");
        assert.equal(notice.text, text);
        assert.deepEqual(yield* delivery, ["pending"]);
        yield* replay.continueGoal;
        yield* worker.drain();
        const terminal = sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === run.id &&
              ["completed", "failed", "interrupted"].includes(event.payload.status),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* replay.cursor;
        if (end === "refusal") {
          // A native successor can already exist when its admission read fails.
          // Stop still targets that turn, while the original notice waits safely.
          const fallback = yield* projection;
          const queued = fallback.messages.find((message) => message.id === messageId);
          assert.isDefined(queued);
          assert.equal(fallback.runs.find((row) => row.id === queued.runId)?.status, "queued");
          yield* replay.finishWork;
          yield* terminal;
          assert.equal(yield* replay.cursor, replay.totalEntries);
          assert.equal(
            (yield* projection).runs.find((row) => row.id === run.id)?.status,
            "interrupted",
          );
          return;
        }
        assert.lengthOf((yield* projection).runs, 1, "CI must stay on the original goal run");
        assert.deepEqual(yield* delivery, ["succeeded"]);
        // A successful outbox row can also mean fallback. Require the provider to
        // record this exact notice at the start of the successor prompt.
        const consumed = yield* subscription.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "steer.updated" &&
              event.status === "completed" &&
              event.atPromptStart === true,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(consumed, { messageId, runId: run.id });
        yield* replay.finishWork;
        if (end === "Stop") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: run.id,
            holdQueue: true,
          });
          yield* worker.drain();
        }
        yield* terminal;
        yield* worker.drain();
        yield* reactor.sweep;
        const final = yield* projection;
        assert.equal(yield* replay.cursor, replay.totalEntries);
        const status = end === "Stop" ? "interrupted" : "completed";
        assert.deepEqual(
          final.runs.map((row) => [row.id, row.status]),
          [[run.id, status]],
        );
        assert.deepEqual(
          final.messages
            .filter((message) => message.notification !== undefined)
            .map((message) => message.id),
          [messageId],
        );
        assert.deepEqual(
          final.providerTurns.map((turn) => turn.status),
          ["completed", status],
        );
        assert.equal(final.providerThreads[0]?.goal?.status, "paused");
        assert.equal(final.providerThreads[0]?.goal?.objective, objective);
        assert.equal(final.providerThreads[0]?.goal?.resumeOnWake === true, end === "yield");
        if (end === "yield") {
          // New evidence after the yield must be able to start work immediately.
          observed = {
            ...detail,
            checks: detail.checks.map((check) => ({ ...check, status: "success" })),
            jonesCheckObservation: {
              ...detail.jonesCheckObservation,
              workflowState: "complete",
              requiredState: "success",
            },
          };
          yield* reactor.sweep;
          const resumed = yield* projection;
          const passed = resumed.messages.filter(
            (message) => message.notification?.outcome === "completed",
          );
          assert.lengthOf(passed, 1);
          assert.lengthOf(resumed.runs, 2);
          assert.equal(resumed.runs.find((row) => row.id === passed[0]?.runId)?.status, "starting");
          assert.equal(resumed.providerThreads[0]?.goal?.objective, objective);
        }
      }).pipe(Effect.scoped, Effect.ensuring(replay.release), Effect.provide(replay.runtime));
    }).pipe(Effect.scoped, Effect.provide(PlatformTestLayer)),
);

it.layer(TestLayer)("OrchestrationV2 runtime layer", (it) => {
  it.effect.each([
    { name: "model", saved: { ...modelSelection, model: "prospective-model" } },
    { name: "provider", saved: { ...modelSelection, instanceId: alternateInstanceId } },
    {
      name: "options",
      saved: { ...modelSelection, options: [{ id: "reasoningEffort", value: "high" }] },
    },
  ] satisfies Array<{ name: string; saved: ModelSelection }>)(
    "queues an inherited owner steer under the saved $name after a provider gap",
    ({ name, saved }) =>
      Effect.gen(function* () {
        const prefix = `steer-gap-inherited-${name}`;
        const f = yield* queuedToolFixture(prefix);
        if (name === "provider") {
          const instances = testProviderRegistry;
          const getInstance = instances.getInstance;
          const identitySpy = vi.spyOn(instances, "getInstance").mockImplementation((id) =>
            id === alternateInstanceId
              ? Effect.succeed({
                  ...alternateProviderInstance,
                  continuationIdentity: providerInstance.continuationIdentity,
                })
              : getInstance(id),
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => identitySpy.mockRestore()));
          yield* f.sink.write({
            events: [
              {
                id: EventId.make(`${prefix}-native-conversation`),
                type: "provider-thread.updated",
                threadId: f.threadId,
                occurredAt: f.now,
                payload: {
                  ...f.provider,
                  nativeThreadRef: { driver, nativeId: `${prefix}-native`, strength: "strong" },
                },
              },
            ],
          });
        }
        const initial = yield* f.orchestrator.getThreadProjection(f.threadId);
        const nativeTurn = initial.providerTurns.find((turn) => turn.id === f.turnId)!;
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-save`),
              type: "thread.model-selection-updated",
              threadId: f.threadId,
              occurredAt: f.now,
              payload: {
                ...initial.thread,
                providerInstanceId: saved.instanceId,
                modelSelection: saved,
                updatedAt: f.now,
              },
            },
            {
              id: EventId.make(`${prefix}-pending-turn`),
              type: "provider-turn.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...nativeTurn, status: "pending" },
            },
          ],
        });
        const commandId = CommandId.make(`${prefix}-send`);
        const messageId = MessageId.make(`${prefix}-follow-up`);
        const command = {
          type: "message.dispatch" as const,
          commandId,
          threadId: f.threadId,
          messageId,
          createdBy: "user" as const,
          creationSource: "web" as const,
          text: "Keep the inherited follow-up",
          attachments: [],
          modelSelection: saved,
          modelSelectionExplicit: false,
          deliveryIntent: "steer" as const,
          dispatchMode: { type: "start_immediately" as const },
        };
        yield* f.orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
        const receipts = yield* CommandReceiptStoreV2;
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status,
          "accepted",
        );
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        const queued = after.runs.find((run) => run.userMessageId === messageId)!;
        assert.equal(queued.status, "queued");
        assert.deepEqual(queued.modelSelection, saved);
        assert.equal(queued.providerInstanceId, saved.instanceId);
        assert.isTrue(queued.queuedToolBoundaryEligible);
        yield* f.orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.filter(
            (run) => run.userMessageId === messageId,
          ).length,
          1,
        );
        assert.deepEqual(
          after.runs.find((run) => run.id === f.run.id)?.modelSelection,
          modelSelection,
        );
        assert.deepEqual(after.thread.modelSelection, saved);
        const sql = yield* SqlClient.SqlClient;
        const ownerRows =
          yield* sql`SELECT thread_id FROM jones_owner_selections WHERE thread_id = ${f.threadId}`;
        assert.equal(ownerRows.length, 0);
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-resume-turn`),
              type: "provider-turn.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: nativeTurn,
            },
          ],
        });
        yield* f.react(f.tool("safe-boundary"));
        const boundary = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(boundary.runs.find((run) => run.id === queued.id)?.status, "queued");
        assert.equal(
          boundary.messages.find((message) => message.id === messageId)?.runId,
          queued.id,
        );
        assert.isFalse(
          boundary.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              item.messageId === messageId &&
              item.inputIntent === "promoted_queued_to_steer",
          ),
        );
        const started = yield* Queue.unbounded<RunId>();
        yield* f.sink
          .stream({ threadId: f.threadId, afterSequence: yield* f.sink.latestSequence() })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queued.id &&
              stored.event.payload.status === "starting"
                ? Queue.offer(started, queued.id)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-terminal`),
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...f.run, status: "completed", startedAt: f.now, completedAt: f.now },
            },
          ],
        });
        assert.equal(yield* Queue.take(started), queued.id);
        const terminal = yield* f.orchestrator.getThreadProjection(f.threadId);
        const next = terminal.runs.find((run) => run.id === queued.id)!;
        assert.equal(next.status, "starting");
        assert.deepEqual(next.modelSelection, saved);
        assert.equal(next.providerInstanceId, saved.instanceId);
        assert.equal(next.userMessageId, messageId);
        assert.equal(terminal.messages.filter((message) => message.id === messageId).length, 1);
      }),
  );
  it.effect.each([false, true])(
    "keeps Stop rejection with prospective selection %s during a gap",
    (prospective) =>
      Effect.gen(function* () {
        const prefix = `steer-gap-stop-${prospective}`;
        const f = yield* queuedToolFixture(prefix);
        const initial = yield* f.orchestrator.getThreadProjection(f.threadId);
        const saved = prospective
          ? { ...modelSelection, model: "prospective-model" }
          : modelSelection;
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-saved`),
              type: "thread.model-selection-updated",
              threadId: f.threadId,
              occurredAt: f.now,
              payload: { ...initial.thread, modelSelection: saved, updatedAt: f.now },
            },
          ],
        });
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-waiting`),
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...f.run, status: "waiting" },
            },
            {
              id: EventId.make(`${prefix}-stop`),
              type: "turn-item.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: {
                id: TurnItemId.make(`${prefix}-stop`),
                threadId: f.threadId,
                runId: f.run.id,
                nodeId: f.run.rootNodeId!,
                providerThreadId: f.provider.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1000,
                status: "completed",
                title: "Interrupt requested",
                startedAt: f.now,
                completedAt: f.now,
                updatedAt: f.now,
                type: "run_interrupt_request",
                message: "Stop",
              },
            },
          ],
        });
        const commandId = CommandId.make(`${prefix}-send`);
        const result = yield* Effect.exit(
          f.orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: f.threadId,
              messageId: MessageId.make(`${prefix}-follow-up`),
              createdBy: "user",
              creationSource: "web",
              text: "Do not release Stop",
              modelSelection: saved,
              modelSelectionExplicit: false,
              attachments: [],
              deliveryIntent: "steer",
              dispatchMode: { type: "steer_active", targetRunId: f.run.id },
            })
            .pipe(withOwnerSelectionIngress),
        );
        assert.isTrue(Exit.isFailure(result));
        const receipts = yield* CommandReceiptStoreV2;
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status,
          "rejected",
        );
        assert.isFalse(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.some(
            (run) => run.status === "queued",
          ),
        );
        // A user composer steer in the same Stop window queues behind the stopping run
        // without marking itself tool-boundary eligible or steering the stopping run.
        const composerCommandId = CommandId.make(`${prefix}-composer-send`);
        const composerMessageId = MessageId.make(`${prefix}-composer-follow-up`);
        yield* f.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: composerCommandId,
            threadId: f.threadId,
            messageId: composerMessageId,
            createdBy: "user",
            creationSource: "web",
            text: "Queue behind Stop",
            modelSelection: saved,
            modelSelectionExplicit: false,
            attachments: [],
            deliveryIntent: "steer",
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(withOwnerSelectionIngress);
        const queued = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
          (run) => run.userMessageId === composerMessageId,
        );
        assert.isDefined(queued);
        assert.equal(queued.status, "queued");
        assert.isUndefined(queued.queuedToolBoundaryEligible);
      }),
  );
  it.effect.each(["healthy", "explicit", "pending"] as const)(
    "preserves the %s owner steer path after a prospective save",
    (mode) =>
      Effect.gen(function* () {
        const prefix = `steer-gap-owner-${mode}`;
        const f = yield* queuedToolFixture(prefix);
        const initial = yield* f.orchestrator.getThreadProjection(f.threadId);
        const saved = { ...modelSelection, model: "prospective-model" };
        const nativeTurn = initial.providerTurns.find((turn) => turn.id === f.turnId)!;
        if (mode === "pending") {
          yield* f.orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make(`${prefix}-save`),
              threadId: f.threadId,
              modelSelection: saved,
            })
            .pipe(withOwnerSelectionIngress);
        } else {
          yield* f.sink.write({
            events: [
              {
                id: EventId.make(`${prefix}-save`),
                type: "thread.model-selection-updated",
                threadId: f.threadId,
                occurredAt: f.now,
                payload: { ...initial.thread, modelSelection: saved, updatedAt: f.now },
              },
            ],
          });
        }
        if (mode !== "healthy")
          yield* f.sink.write({
            events: [
              {
                id: EventId.make(`${prefix}-pending-turn`),
                type: "provider-turn.updated",
                threadId: f.threadId,
                runId: f.run.id,
                occurredAt: f.now,
                payload: { ...nativeTurn, status: "pending" },
              },
            ],
          });
        const commandId = CommandId.make(`${prefix}-send`);
        const messageId = MessageId.make(`${prefix}-follow-up`);
        const result = yield* Effect.exit(
          f.orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: f.threadId,
              messageId,
              createdBy: "user",
              creationSource: "web",
              text: "Owner follow-up",
              attachments: [],
              modelSelection: saved,
              modelSelectionExplicit: mode === "explicit",
              deliveryIntent: "steer",
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(withOwnerSelectionIngress),
        );
        const receipts = yield* CommandReceiptStoreV2;
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status,
          mode === "healthy" ? "accepted" : "rejected",
        );
        assert.equal(Exit.isSuccess(result), mode === "healthy");
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.isFalse(after.runs.some((run) => run.status === "queued"));
        assert.deepEqual(
          after.runs.find((run) => run.id === f.run.id)?.modelSelection,
          modelSelection,
        );
        assert.deepEqual(after.thread.modelSelection, saved);
        if (mode === "healthy")
          assert.equal(after.messages.find((message) => message.id === messageId)?.runId, f.run.id);
      }),
  );
  it.effect.each(["preparing", "starting", "waiting", "running"] as const)(
    "accepts a steer during the %s provider gap and promotes its original message at a tool boundary",
    (status) =>
      Effect.gen(function* () {
        const prefix = `steer-gap-${status}`;
        const f = yield* queuedToolFixture(prefix);
        const initial = yield* f.orchestrator.getThreadProjection(f.threadId);
        const nativeTurn = initial.providerTurns.find((turn) => turn.id === f.turnId)!;
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-gap-run`),
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...f.run, status },
            },
            {
              id: EventId.make(`${prefix}-pending-turn`),
              type: "provider-turn.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...nativeTurn, status: "pending" },
            },
          ],
        });
        const commandId = CommandId.make(`${prefix}-send`);
        const messageId = MessageId.make(`${prefix}-send`);
        const command = {
          type: "message.dispatch" as const,
          threadId: f.threadId,
          commandId,
          messageId,
          createdBy: "user" as const,
          creationSource: "web" as const,
          text: "Keep this follow-up",
          attachments: [],
          deliveryIntent: "steer" as const,
          dispatchMode: { type: "start_immediately" as const },
        };
        yield* f.orchestrator.dispatch(command);
        const receipts = yield* CommandReceiptStoreV2;
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status,
          "accepted",
        );
        const queued = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(queued.status, "queued");
        assert.isTrue(queued.queuedToolBoundaryEligible);
        yield* f.orchestrator.dispatch(command);
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.filter(
            (run) => run.userMessageId === messageId,
          ).length,
          1,
        );
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-resumed-run`),
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: { ...f.run, status: "running", startedAt: f.now },
            },
            {
              id: EventId.make(`${prefix}-resumed-turn`),
              type: "provider-turn.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: nativeTurn,
            },
          ],
        });
        yield* f.react(f.tool("safe-boundary"));
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(after.messages.find((message) => message.id === messageId)?.runId, f.run.id);
        assert.isTrue(
          after.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              item.messageId === messageId &&
              item.inputIntent === "promoted_queued_to_steer",
          ),
        );
        assert.equal(after.runs.find((run) => run.id === queued.id)?.status, "cancelled");
      }),
  );
  it.effect(
    "reselection shares the dispatch lock and the next same-account run uses its target",
    () =>
      Effect.gen(function* () {
        const prefix = "reselection-runtime-layer";
        const f = yield* selfSettlementFixture(prefix);
        const now = yield* DateTime.now;
        const target = {
          ...f.provider,
          status: "idle" as const,
          nativeThreadRef: {
            driver,
            nativeId: "native:healthy-reselection",
            strength: "strong" as const,
          },
          lastRunOrdinal: f.run.ordinal,
          updatedAt: now,
        };
        const old = {
          ...target,
          id: ProviderThreadId.make(`${prefix}-obsolete`),
          nativeThreadRef: {
            driver,
            nativeId: "native:obsolete-reselection",
            strength: "strong" as const,
          },
        };
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-completed`),
              type: "run.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: now,
              payload: { ...f.run, status: "completed", startedAt: now, completedAt: now },
            },
            {
              id: EventId.make(`${prefix}-healthy`),
              type: "provider-thread.updated",
              threadId: f.threadId,
              occurredAt: now,
              payload: target,
            },
            {
              id: EventId.make(`${prefix}-obsolete-selected`),
              type: "provider-thread.updated",
              threadId: f.threadId,
              occurredAt: now,
              payload: old,
            },
          ],
        });
        const principal = EnvironmentAuthenticatedPrincipal.of({
          sessionId: AuthSessionId.make(`${prefix}-actor`),
          subject: "Synthetic recovery operator",
          method: "browser-session-cookie",
          scopes: new Set(["orchestration:operate", "environment:maintain"]),
        });
        const auth = yield* AuthSessions.AuthSessionRepository;
        yield* auth.create({
          sessionId: principal.sessionId,
          subject: principal.subject,
          method: principal.method,
          scopes: ["orchestration:operate", "environment:maintain"],
          issuedAt: now,
          expiresAt: DateTime.add(now, { hours: 1 }),
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "bot",
            os: null,
            browser: null,
          },
        });
        const owner = yield* ConversationReselection.ProviderConversationReselection;
        const input = {
          threadId: f.threadId,
          expectedActiveProviderThreadId: old.id,
          targetProviderThreadId: target.id,
          expectedTargetNativeThreadId: "native:healthy-reselection",
        };
        const preview = yield* owner.preview(input, principal);
        assert.deepEqual(preview.refusalCodes, []);
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const withLock = executor.withLock;
        const attempted = yield* Deferred.make<void>();
        let finished = false;
        const observedLock: typeof withLock = (id, action) =>
          Deferred.succeed(attempted, undefined).pipe(Effect.andThen(withLock(id, action)));
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observedLock);
        const repair = yield* withLock(
          f.threadId,
          Effect.gen(function* () {
            const fiber = yield* owner
              .reselect(
                {
                  ...input,
                  commandId: CommandId.make(`${prefix}-repair`),
                  expectedPreimageDigest: preview.preimageDigest,
                },
                principal,
              )
              .pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    finished = true;
                  }),
                ),
                Effect.forkChild,
              );
            yield* Deferred.await(attempted);
            assert.isFalse(finished);
            assert.equal(
              (yield* f.orchestrator.getThreadProjection(f.threadId)).thread.activeProviderThreadId,
              old.id,
            );
            return fiber;
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
        assert.equal((yield* Fiber.join(repair)).activeProviderThreadId, target.id);
        yield* f.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${prefix}-next`),
          threadId: f.threadId,
          messageId: MessageId.make(`${prefix}-next-message`),
          text: "Synthetic verification turn",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(after.runs.at(-1)?.providerThreadId, target.id);
        assert.equal(
          after.providerThreads.find((row) => row.id === target.id)?.nativeThreadRef?.nativeId,
          "native:healthy-reselection",
        );
        assert.deepEqual(
          after.providerThreads.find((row) => row.id === old.id),
          old,
        );
      }),
  );

  it.effect.each([null, false] as const)(
    "retains legacy eligibility %s for a separate terminal turn",
    (eligibility) =>
      Effect.gen(function* () {
        const f = yield* queuedToolFixture(`queue-legacy-${eligibility}`);
        try {
          yield* f.queue("Legacy", modelSelection, eligibility);
          const before = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
            (run) => run.status === "queued",
          )!;
          assert.equal(before.queuedToolBoundaryEligible, eligibility === null ? undefined : false);
          const boundary = yield* f.react(f.tool("legacy-tool"));
          const after = yield* f.orchestrator.getThreadProjection(f.threadId);
          assert.equal(after.runs.find((run) => run.id === before.id)?.status, "queued");
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.isEmpty(
            yield* outbox.listByCommandId(
              CommandId.make(
                `command:queue-tool-boundary:${before.id}:${f.turnId}:${boundary.sequence}`,
              ),
            ),
          );
        } finally {
          f.sessionSpy.mockRestore();
        }
      }),
  );
  it.effect("revalidates eligibility against run birth after a projection update", () =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture("queue-birth-policy");
      try {
        yield* f.queue("Legacy", modelSelection, false);
        const run = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        yield* f.sink.write({
          events: [
            {
              id: EventId.make("queue-birth-policy-skew"),
              type: "run.updated",
              threadId: f.threadId,
              runId: run.id,
              occurredAt: f.now,
              payload: { ...run, queuedToolBoundaryEligible: true },
            },
          ],
        });
        yield* f.react(f.tool("birth-tool"));
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
            (candidate) => candidate.id === run.id,
          )?.status,
          "queued",
        );
      } finally {
        f.sessionSpy.mockRestore();
      }
    }),
  );
  it.effect("does not leapfrog a legacy queue head or continue past one", () =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture("queue-mixed-eligibility");
      try {
        yield* f.queue("Legacy", modelSelection, null);
        yield* f.queue("Eligible");
        yield* f.react(f.tool("mixed-first"));
        let projection = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.lengthOf(
          projection.runs.filter((run) => run.status === "queued"),
          2,
        );
        const eligible = projection.runs.find(
          (run) => run.userMessageId === MessageId.make("queue-mixed-eligibility-Eligible"),
        )!;
        yield* f.orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("mixed-reorder"),
          threadId: f.threadId,
          runId: eligible.id,
          beforeRunId: projection.runs.find(
            (run) => run.status === "queued" && run.id !== eligible.id,
          )!.id,
        });
        const boundary = yield* f.react(f.tool("mixed-second"));
        projection = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(projection.runs.find((run) => run.id === eligible.id)?.status, "cancelled");
        assert.lengthOf(
          projection.runs.filter((run) => run.status === "queued"),
          1,
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effects = yield* outbox.listByCommandId(
          CommandId.make(
            `command:queue-tool-boundary:batch:${eligible.id}:${f.turnId}:${boundary.sequence}`,
          ),
        );
        assert.isTrue(
          effects.some(
            (effect) =>
              effect.request.type === "provider-turn.steer-batch" &&
              effect.request.messageId === eligible.userMessageId,
          ),
        );
      } finally {
        f.sessionSpy.mockRestore();
      }
    }),
  );
  it.effect(
    "delivers queued owner messages FIFO at a native tool boundary while the root turn runs",
    () =>
      Effect.gen(function* () {
        const prefix = "queue-tool-boundary";
        yield* seedProject({
          projectId: ProjectId.make(`${prefix}-project`),
          title: "Tool boundary",
          workspaceRoot: `/synthetic/${prefix}`,
          defaultModelSelection: modelSelection,
          createdAt: "2026-10-04T00:00:00.000Z",
        });
        const { orchestrator, sink, sessions, threadId, run, provider, providerSession } =
          yield* selfSettlementFixture(prefix);
        const now = yield* DateTime.now;
        const turnId = ProviderTurnId.make(`${prefix}-turn`);
        const sessionSpy = vi.spyOn(sessions, "get").mockReturnValue(
          Effect.succeedSome({
            providerSession,
            providerSessionId: providerSession.id,
            instanceId: modelSelection.instanceId,
            driver,
            events: Stream.empty,
            ensureThread: () => Effect.die("Unexpected ensure"),
            resumeThread: () => Effect.die("Unexpected resume"),
            startTurn: () => Effect.die("Unexpected start"),
            steerTurn: () => Effect.die("Effects are not executed by this test"),
            interruptTurn: () => Effect.die("Unexpected interrupt"),
            respondToRuntimeRequest: () => Effect.die("Unexpected response"),
            readThreadSnapshot: () => Effect.die("Unexpected snapshot"),
            rollbackThread: () => Effect.die("Unexpected rollback"),
            forkThread: () => Effect.die("Unexpected fork"),
          } satisfies ProviderAdapterSessionRuntime),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-running`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`${prefix}-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: turnId,
                providerThreadId: provider.id,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const texts = Array.from({ length: 12 }, (_, index) => `Queued-${index + 1}`);
        for (const text of texts) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make(`${prefix}-${text}`),
            queuedToolBoundaryEligible: true,
            messageId: MessageId.make(`${prefix}-${text}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
          (candidate) => candidate.status === "queued",
        );
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make(`${prefix}-reorder`),
          threadId,
          runId: queued.at(-1)!.id,
          beforeRunId: queued[0]!.id,
        });
        const expectedMessageIds = [texts.at(-1)!, ...texts.slice(0, -1)].map((text) =>
          MessageId.make(`${prefix}-${text}`),
        );
        const delivered = yield* Queue.unbounded<MessageId>();
        yield* sink
          .stream({ threadId, afterSequence: yield* sink.latestSequence({ threadId }) })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "user_message" &&
              stored.event.payload.inputIntent === "promoted_queued_to_steer"
                ? Queue.offer(delivered, stored.event.payload.messageId)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
        const completed = yield* sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-tool-completed`),
              type: "node.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: NodeId.make(`${prefix}-tool`),
                threadId,
                runId: run.id,
                parentNodeId: run.rootNodeId,
                rootNodeId: run.rootNodeId!,
                kind: "tool_call",
                status: "completed",
                countsForRun: false,
                providerThreadId: provider.id,
                providerTurnId: turnId,
                nativeItemRef: { driver, nativeId: "tool-1", strength: "strong" },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        assert.deepEqual(
          yield* Effect.forEach(expectedMessageIds, () => Queue.take(delivered)),
          expectedMessageIds,
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
        assert.isFalse(after.runs.some((candidate) => candidate.status === "queued"));
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "Fixture start is already represented by the running provider turn",
        });
        const effects = yield* outbox.listByCommandId(
          CommandId.make(
            `command:queue-tool-boundary:batch:${queued.at(-1)!.id}:${turnId}:${completed[0]!.sequence}`,
          ),
        );
        assert.deepEqual(
          effects.map((effect) => effect.request.type),
          ["provider-turn.steer-batch"],
        );
        const workerId = `${prefix}-claim-worker`;
        const effect = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        assert.equal(effect.threadId, threadId);
        assert.equal(effect.request.type, "provider-turn.steer-batch");
        if (effect.request.type !== "provider-turn.steer-batch") return;
        assert.deepEqual(effect.request.messageIds, expectedMessageIds);
        assert.isTrue(yield* outbox.succeed({ effectId: effect.id, workerId }));
      }),
  );

  it.effect.each(["owner", "peer", "scheduled"] as const)(
    "skips held work at a tool boundary but preserves the first unheld %s eligibility",
    (source) =>
      Effect.gen(function* () {
        const f = yield* queuedToolFixture(`queue-mixed-hold-${source}`);
        yield* f.queue("Held");
        yield* f.orchestrator.dispatch({
          type: "message.dispatch",
          threadId: f.threadId,
          commandId: CommandId.make(`${f.threadId}-candidate`),
          messageId: MessageId.make(`${f.threadId}-candidate`),
          text: "Candidate",
          attachments: [],
          queuedToolBoundaryEligible: true,
          dispatchMode: { type: "queue_after_active" },
          createdBy: source === "owner" ? "user" : "agent",
          creationSource: source === "owner" ? "web" : "mcp",
          ...(source === "peer" ? { senderThreadId: ThreadId.make("peer") } : {}),
          ...(source === "scheduled"
            ? { scheduledTaskId: ScheduledTaskId.make("scheduled-task") }
            : {}),
        });
        yield* f.queue("Tail");
        const before = yield* f.orchestrator.getThreadProjection(f.threadId);
        const [held, candidate, tail] = before.runs.filter((run) => run.status === "queued");
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`${f.threadId}-hold`),
              type: "run.updated",
              threadId: f.threadId,
              runId: held!.id,
              occurredAt: f.now,
              payload: { ...held!, queueHeld: true },
            },
          ],
        });
        yield* f.react(f.tool("mixed-held-boundary"));
        const after = yield* f.orchestrator.getThreadProjection(f.threadId);
        assert.equal(after.runs.find((run) => run.id === held!.id)?.status, "queued");
        assert.isTrue(after.runs.find((run) => run.id === held!.id)?.queueHeld);
        for (const run of [candidate!, tail!]) {
          assert.equal(
            after.runs.find((entry) => entry.id === run.id)?.status,
            source !== "scheduled" ? "cancelled" : "queued",
          );
        }
        assert.equal(after.runs.find((run) => run.id === f.run.id)?.status, "running");
        if (source !== "scheduled") {
          assert.equal(
            after.messages.find((message) => message.text === "Candidate")?.runId,
            f.run.id,
          );
          assert.equal(after.messages.find((message) => message.text === "Tail")?.runId, f.run.id);
        } else {
          assert.isFalse(
            after.turnItems.some(
              (item) =>
                item.type === "user_message" && item.inputIntent === "promoted_queued_to_steer",
            ),
          );
        }
      }),
  );

  it.effect("waits for the last foreground tool then leaves post-boundary additions queued", () =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture("queue-boundary-parallel");
      yield* f.queue("First");
      yield* f.writeTool(f.tool("second-tool", "waiting"));
      yield* f.react(f.tool("first-tool"));
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.at(-1)?.status,
        "queued",
      );
      const completed = yield* f.react(
        f.tool("second-tool"),
        f.queue("Later").pipe(Effect.orDie, Effect.asVoid),
      );
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(after.messages.find((message) => message.text === "First")?.runId, f.run.id);
      assert.equal(after.runs.at(-1)?.status, "queued");
      const later = after.runs.at(-1)!;
      yield* f.react(f.tool("second-tool"));
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.at(-1)?.status,
        "queued",
      );
      const freshBoundary = yield* f.react(f.tool("fresh-tool"));
      const freshCommandId = CommandId.make(
        `command:queue-tool-boundary:batch:${later.id}:${f.turnId}:${freshBoundary.sequence}`,
      );
      // Terminal-event reactions also take this thread's lock. Wait for this
      // boundary's committed promotion before reading its result.
      const promoted = yield* f.sink
        .stream({
          threadId: f.threadId,
          afterSequence: freshBoundary.sequence,
          eventType: "turn-item.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.commandId === freshCommandId &&
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "user_message" &&
              stored.event.payload.inputIntent === "promoted_queued_to_steer" &&
              stored.event.payload.messageId === later.userMessageId &&
              stored.event.payload.runId === f.run.id,
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(promoted));
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).messages.find(
          (message) => message.text === "Later",
        )?.runId,
        f.run.id,
      );
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      assert.deepEqual(
        yield* outbox.listByCommandId(
          CommandId.make(
            `command:queue-tool-boundary:${later.id}:${f.turnId}:${completed.sequence}`,
          ),
        ),
        [],
      );
    }),
  );

  it.effect("keeps content edited after a boundary queued until a fresh completion", () =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture("queue-boundary-edit");
      yield* f.queue("First");
      yield* f.queue("Second");
      const first = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* f.react(
        f.tool("before-edit"),
        f.orchestrator
          .dispatch({
            type: "queued-run.edit",
            threadId: f.threadId,
            commandId: CommandId.make("queue-boundary-edit-update"),
            runId: first.id,
            text: "Edited",
            attachments: [],
          })
          .pipe(Effect.orDie, Effect.asVoid),
      );
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.filter(
          (run) => run.status === "queued",
        ).length,
        2,
      );
      yield* f.react(f.tool("after-edit"));
      assert.isFalse(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.some(
          (run) => run.status === "queued",
        ),
      );
    }),
  );

  it.effect.each([
    "subagent",
    "old-turn",
    "old-run",
    "held",
    "approval",
    "runtime-mode",
    "interaction-mode",
    "incompatible-model",
    "maintenance",
    "restart-only",
    "live-restart-only",
  ] as const)("keeps the FIFO queue intact at a %s boundary", (condition) =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture(`queue-boundary-${condition}`);
      yield* f.queue(
        condition === "maintenance" ? "/compact" : "First",
        condition === "incompatible-model"
          ? { ...modelSelection, model: "different-model" }
          : modelSelection,
      );
      yield* f.queue("Second");
      let node = f.tool("boundary");
      const projection = yield* f.orchestrator.getThreadProjection(f.threadId);
      const first = projection.runs.find((run) => run.status === "queued")!;
      if (condition === "subagent") {
        const child = { ...f.tool("subagent-root", "running"), kind: "subagent" as const };
        yield* f.writeTool(child);
        node = { ...node, parentNodeId: child.id };
      } else if (condition === "old-turn") {
        node = { ...node, providerTurnId: ProviderTurnId.make("previous-turn") };
      } else if (condition === "old-run") {
        node = { ...node, runId: RunId.make("previous-run") };
      } else if (condition === "held") {
        yield* f.sink.write({
          events: projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => ({
              id: EventId.make(`queue-boundary-held-event:${run.id}`),
              type: "run.updated" as const,
              threadId: f.threadId,
              runId: run.id,
              occurredAt: f.now,
              payload: { ...run, queueHeld: true },
            })),
        });
      } else if (condition === "approval") {
        yield* f.sink.write({
          events: [
            {
              id: EventId.make("queue-boundary-approval-event"),
              type: "runtime-request.updated",
              threadId: f.threadId,
              runId: f.run.id,
              occurredAt: f.now,
              payload: {
                id: RuntimeRequestId.make("queue-boundary-approval-request"),
                nodeId: f.run.rootNodeId!,
                providerTurnId: f.turnId,
                nativeRequestRef: null,
                kind: "permission",
                status: "pending",
                responseCapability: { type: "live", providerSessionId: f.providerSession.id },
                createdAt: f.now,
                resolvedAt: null,
              },
            },
          ],
        });
      } else if (condition === "runtime-mode" || condition === "interaction-mode") {
        yield* f.orchestrator.dispatch(
          condition === "runtime-mode"
            ? {
                type: "thread.runtime-mode.set",
                threadId: f.threadId,
                commandId: CommandId.make(`${f.threadId}-mode`),
                runtimeMode: "approval-required",
              }
            : {
                type: "thread.interaction-mode.set",
                threadId: f.threadId,
                commandId: CommandId.make(`${f.threadId}-mode`),
                interactionMode: "plan",
              },
        );
      } else if (condition === "restart-only" || condition === "live-restart-only") {
        const providerSession = {
          ...f.providerSession,
          capabilities: {
            ...f.providerSession.capabilities,
            turns: {
              ...f.providerSession.capabilities.turns,
              supportsActiveSteering: false,
              supportsSteeringByInterruptRestart: true,
            },
          },
        };
        if (condition === "restart-only")
          yield* f.sink.write({
            events: [
              {
                id: EventId.make(`${f.threadId}-capabilities`),
                type: "provider-session.updated",
                threadId: f.threadId,
                occurredAt: f.now,
                payload: providerSession,
              },
            ],
          });
        f.sessionSpy.mockReturnValue(
          Effect.succeedSome({
            ...Option.getOrThrow(yield* f.sessions.get(f.providerSession.id)),
            providerSession,
          }),
        );
      }
      const stored = yield* f.react(node);
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(after.runs.filter((run) => run.status === "queued").length, 2);
      assert.equal(after.runs.find((run) => run.id === f.run.id)?.status, "running");
      assert.isFalse(
        after.turnItems.some(
          (item) => item.type === "user_message" && item.inputIntent === "promoted_queued_to_steer",
        ),
      );
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      assert.deepEqual(
        yield* outbox.listByCommandId(
          CommandId.make(`command:queue-tool-boundary:${first.id}:${f.turnId}:${stored.sequence}`),
        ),
        [],
      );
    }),
  );

  it.effect("preserves terminal fallback for an incompatible FIFO head", () =>
    Effect.gen(function* () {
      const f = yield* queuedToolFixture("queue-boundary-terminal-fallback");
      yield* f.queue("Different", { ...modelSelection, model: "different-model" });
      yield* f.queue("Second");
      yield* f.react(f.tool("tool"));
      const queued = (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.filter(
        (run) => run.status === "queued",
      );
      const started = yield* Queue.unbounded<RunId>();
      yield* f.sink
        .stream({ threadId: f.threadId, afterSequence: yield* f.sink.latestSequence() })
        .pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(started, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
      yield* f.sink.write({
        events: [
          {
            id: EventId.make(`${f.threadId}-terminal`),
            type: "run.updated",
            threadId: f.threadId,
            runId: f.run.id,
            occurredAt: f.now,
            payload: { ...f.run, status: "completed", startedAt: f.now, completedAt: f.now },
          },
        ],
      });
      assert.equal(yield* Queue.take(started), queued[0]!.id);
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(after.runs.find((run) => run.id === queued[1]!.id)?.status, "queued");
    }),
  );

  it.effect(
    "excludes live child tools and synthetic terminal tool states from root boundaries",
    () =>
      Effect.gen(function* () {
        const f = yield* queuedToolFixture("queue-boundary-child-tools");
        yield* f.queue("First");
        const child = { ...f.tool("child-root", "running"), kind: "subagent" as const };
        yield* f.writeTool(child);
        yield* f.writeTool({ ...f.tool("child-tool", "running"), parentNodeId: child.id });
        yield* f.react(f.tool("root-tool"));
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).messages.find(
            (message) => message.text === "First",
          )?.runId,
          f.run.id,
        );
        yield* f.queue("Second");
        for (const status of ["failed", "cancelled", "interrupted"] as const) {
          const node = f.tool(`synthetic-${status}`, status);
          yield* f.writeTool(node);
          assert.isNull(
            queuedToolBoundaryTarget(yield* f.orchestrator.getThreadProjection(f.threadId), node),
          );
        }
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).runs.at(-1)?.status,
          "queued",
        );
        yield* f.react(f.tool("fresh-root-tool"));
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.threadId)).messages.find(
            (message) => message.text === "Second",
          )?.runId,
          f.run.id,
        );
      }),
  );

  it.effect("rolls back failed project-item acceptance and preserves empty original retries", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, request } = yield* selfSettlementFixture("items-rollback");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER fail_project_items BEFORE INSERT ON jones_self_settlement_project_items BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`;
      yield* Effect.addFinalizer(() =>
        sql`DROP TRIGGER IF EXISTS fail_project_items`.pipe(Effect.orDie),
      );
      const result = yield* Effect.exit(
        orchestrator.requestSelfSettlement({ ...request, projectRemaining: ["Pending work"] }),
      );
      assert.isTrue(Exit.isFailure(result));
      assert.isUndefined((yield* orchestrator.getThreadProjection(threadId)).thread.selfSettlement);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${request.commandId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_events WHERE command_id = ${request.commandId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM jones_self_settlement_project_items WHERE command_id = ${request.commandId}`,
        0,
      );
      yield* sql`DROP TRIGGER fail_project_items`;
      const accepted = yield* orchestrator.requestSelfSettlement(request);
      assert.deepEqual(
        yield* orchestrator.requestSelfSettlement({
          ...request,
          projectRemaining: ["Later replacement"],
        }),
        accepted,
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM jones_self_settlement_project_items WHERE command_id = ${request.commandId}`,
        0,
      );
    }),
  );

  it.effect(
    "checks destructive holds at self-settlement acceptance and automatic commit, leaving owner settlement available",
    () =>
      Effect.gen(function* () {
        const { orchestrator, sink, threadId, run, request } =
          yield* selfSettlementFixture("guard-intent");
        const now = yield* DateTime.now;
        yield* insertPendingGuard(threadId, "before-intent");
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(orchestrator.requestSelfSettlement(request))),
        );
        assert.isUndefined(
          (yield* orchestrator.getThreadProjection(threadId)).thread.selfSettlement,
        );
        assert.isTrue(
          yield* GuardStore.cancelHold(threadId, "before-intent", DateTime.formatIso(now)),
        );
        assert.equal(
          (yield* orchestrator.requestSelfSettlement(request)).commandId,
          request.commandId,
        );

        // A guard write between planning and acceptance leaves the thread sequence unchanged.
        const sql = yield* SqlClient.SqlClient;
        const commit = sink.commitCommand;
        const race = vi
          .spyOn(sink, "commitCommand")
          .mockImplementation((input) =>
            input.automaticSettlement && input.threadId === threadId
              ? insertPendingGuard(threadId, input.commandId).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.orDie,
                  Effect.andThen(commit(input)),
                )
              : commit(input),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => race.mockRestore()));
        yield* sink.write({
          events: [
            {
              id: EventId.make("guard-intent-completed"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        // Recovery and the completion reaction serialize on the same thread lock.
        yield* orchestrator.recoverSelfSettlements;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const thread = yield* store.getThread(threadId);
        assert.isNull(thread.selfSettlement);
        assert.isNull(thread.settledOverride);
        assert.deepEqual(yield* GuardStore.pendingIds(threadId, DateTime.formatIso(now)), [
          `${request.commandId}:settle`,
        ]);
        yield* GuardStore.cancelHold(
          threadId,
          `${request.commandId}:settle`,
          DateTime.formatIso(now),
        );
        const commandId = CommandId.make("guard-race-auto");
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              orchestrator.dispatch({
                type: "thread.auto-settle",
                commandId,
                threadId,
                snapshotAt: thread.updatedAt,
              }),
            ),
          ),
        );
        assert.deepEqual(yield* GuardStore.pendingIds(threadId, DateTime.formatIso(now)), [
          String(commandId),
        ]);
        assert.isNull((yield* store.getThread(threadId)).settledOverride);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("guard-owner"),
          threadId,
        });
        assert.equal((yield* store.getThread(threadId)).settledOverride, "settled");
      }),
  );

  it.effect.each(["absent", "pending", "header-error", "records-error"] as const)(
    "reads self-settlement history only for retained intent: %s",
    (mode) =>
      Effect.gen(function* () {
        const prefix = `self-settlement-reads-${mode}`;
        const { orchestrator, sink, threadId, run, request } = yield* selfSettlementFixture(prefix);
        if (mode === "pending" || mode === "records-error")
          yield* orchestrator.requestSelfSettlement(request);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const consumed = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
        const promoted = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
        const readError = new ProjectionStore.ProjectionStoreReadError({ threadId });
        let consuming = false;
        let historyReads = 0;
        let dutyReads = 0;
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (span.name === "DependencyStore.duties" && consuming) dutyReads++;
            if (span.name === "Orchestrator.startNextQueuedRun") {
              const end = span.end.bind(span);
              span.end = (time, exit) => {
                end(time, exit);
                Deferred.doneUnsafe(promoted, Effect.succeed(exit));
              };
            }
            if (span.name === "Orchestrator.consumeSelfSettlement") {
              consuming = true;
              const end = span.end.bind(span);
              span.end = (time, exit) => {
                end(time, exit);
                consuming = false;
                Deferred.doneUnsafe(consumed, Effect.succeed(exit));
              };
            }
            return span;
          },
        });
        const getThread = store.getThread;
        const getThreadRecords = store.getThreadRecords;
        const withLock = executor.withLock;
        const headerSpy = vi
          .spyOn(store, "getThread")
          .mockImplementation((id) =>
            id === threadId && mode === "header-error" ? Effect.fail(readError) : getThread(id),
          );
        const recordsSpy = vi
          .spyOn(store, "getThreadRecords")
          .mockImplementation((id, fields, filter) => {
            if (id === threadId && fields.join(",") === "runs,messages,runtimeRequests,attempts") {
              historyReads++;
              if (mode === "records-error") return Effect.fail(readError);
            }
            return getThreadRecords(id, fields, filter);
          });
        const observedLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          id,
          effect,
        ) => withLock(id, id === threadId ? effect.pipe(Effect.withTracer(tracer)) : effect);
        const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observedLock);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            headerSpy.mockRestore();
            recordsSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        );
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${prefix}-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        const result = yield* Deferred.await(consumed);
        if (mode === "header-error" || mode === "records-error") {
          assert.isTrue(Exit.isFailure(result));
          if (Exit.isFailure(result)) {
            const failure = Cause.squash(result.cause);
            assert.instanceOf(failure, Orchestrator.OrchestratorProjectionError);
            assert.strictEqual(
              (failure as Orchestrator.OrchestratorProjectionError).cause,
              readError,
            );
          }
          assert.equal(historyReads, mode === "records-error" ? 1 : 0);
          assert.equal(dutyReads, 0);
          return;
        }
        assert.isTrue(Exit.isSuccess(result));
        assert.isTrue(Exit.isSuccess(yield* Deferred.await(promoted)));
        const thread = yield* store.getThread(threadId);
        if (mode === "absent") {
          assert.equal(historyReads, 0);
          assert.equal(dutyReads, 0);
          assert.isUndefined(thread.selfSettlement);
          assert.isNull(thread.settledOverride);
        } else {
          assert.equal(historyReads, 1);
          assert.isAbove(dutyReads, 0);
          assert.isNull(thread.selfSettlement);
          assert.equal(thread.settledOverride, "settled");
        }
      }),
  );

  it.effect(
    "defers self settlement through checkpoint completion and replays the original run after successor work",
    () =>
      Effect.gen(function* () {
        const { orchestrator, sink, threadId, run, provider, providerSession, request } =
          yield* selfSettlementFixture("runtime-self-settle");
        const projectRemaining = [
          "Finish the separate project follow-up",
          "Publish the other workstream",
        ];
        const accepted = yield* orchestrator.requestSelfSettlement({
          ...request,
          projectRemaining,
          answer: "Yes, both hosts are covered.",
        });
        assert.deepEqual(
          yield* orchestrator.requestSelfSettlement({
            ...request,
            projectRemaining: ["replacement"],
            answer: "replacement",
          }),
          accepted,
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              orchestrator.requestSelfSettlement({
                ...request,
                mcpCredentialId: "another-credential",
              }),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              orchestrator.requestSelfSettlement({
                ...request,
                providerInstanceId: alternateInstanceId,
              }),
            ),
          ),
        );
        assert.equal(accepted.runId, run.id);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
          "starting",
        );
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
          null,
        );
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("self-waiting"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "waiting" },
            },
          ],
        });
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.selfSettlement?.runId,
          run.id,
        );
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
          null,
        );
        const settledEvents = yield* Queue.unbounded<void>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* sink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "thread.settled"
              ? Queue.offer(settledEvents, undefined)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* sink.write({
          events: [
            {
              id: EventId.make("self-completed"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* Queue.take(settledEvents);
        const settled = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(settled.thread.settledOverride, "settled");
        assert.isNull(settled.thread.selfSettlement);
        const origins = yield* SettlementOrigins.SettlementOrigins.pipe(
          Effect.provide(SettlementOrigins.layer),
        );
        const [origin] = (yield* origins.resolve({
          items: [{ threadId, settledAtMs: DateTime.toEpochMillis(settled.thread.settledAt!) }],
        })).items;
        assert.deepEqual(origin?.projectRemaining, projectRemaining);
        assert.equal(origin?.answer, "Yes, both hosts are covered.");
        assert.isFalse(
          settled.providerSessions.some((session) => session.id === provider.providerSessionId),
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.deepEqual(
          (yield* outbox.listByCommandId(CommandId.make(`${request.commandId}:settle`))).map(
            (effect) => effect.request,
          ),
          [
            {
              type: "provider-session.detach",
              providerSessionId: providerSession.id,
              detail: "Thread settled.",
            },
          ],
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("self-successor"),
          threadId,
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("self-successor-message"),
          text: "New work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        assert.deepEqual(yield* orchestrator.requestSelfSettlement(request), accepted);
        const successor = yield* orchestrator.getThreadProjection(threadId);
        assert.notEqual(successor.runs.at(-1)!.id, run.id);
        assert.isNull(successor.thread.selfSettlement);
        assert.equal(successor.thread.settledOverride, null);
      }),
  );

  it.effect.each(["cancelled", "failed", "queue", "steer"] as const)(
    "does not self settle after %s even if the original run later completes",
    (invalidation) =>
      Effect.gen(function* () {
        const prefix = `self-invalidate-${invalidation}`;
        const { orchestrator, sink, sessions, threadId, run, provider, providerSession, request } =
          yield* selfSettlementFixture(prefix);
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        yield* orchestrator.requestSelfSettlement({
          ...request,
          projectRemaining: ["Cancelled project item"],
        });

        const completeReaction = Effect.fnUntraced(function* (
          status: "cancelled" | "failed" | "completed",
        ) {
          const reacted = yield* Deferred.make<void>();
          const withLock = executor.withLock;
          // For this parentless thread, the terminal reactor first finalizes delivery,
          // retitles a voice thread (upstream), then consumes settlement and promotes the
          // queue under a third lock.
          let completedLocks = 0;
          const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
            key,
            effect,
          ) =>
            withLock(key, effect).pipe(
              Effect.tap(() =>
                key === threadId && ++completedLocks === 3
                  ? Deferred.succeed(reacted, undefined)
                  : Effect.void,
              ),
            );
          const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
          yield* Effect.gen(function* () {
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`${prefix}-${status}`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status, completedAt: now },
                },
              ],
            });
            yield* Deferred.await(reacted);
          }).pipe(Effect.ensuring(Effect.sync(() => lockSpy.mockRestore())));
        });

        if (invalidation === "cancelled" || invalidation === "failed") {
          yield* completeReaction(invalidation);
        } else {
          if (invalidation === "steer") {
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`${prefix}-running`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "running", startedAt: now },
                },
                {
                  id: EventId.make(`${prefix}-turn`),
                  type: "provider-turn.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: ProviderTurnId.make(`${prefix}-turn`),
                    providerThreadId: provider.id,
                    nodeId: run.rootNodeId!,
                    runAttemptId: run.activeAttemptId,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                },
              ],
            });
            const sessionSpy = vi
              .spyOn(sessions, "get")
              .mockReturnValue(
                Effect.succeedSome({ providerSession } as ProviderAdapterSessionRuntime),
              );
            yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
          }
          const commandId = CommandId.make(`${prefix}-new-work`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId,
            threadId,
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`${prefix}-new-work`),
            text: "Keep working",
            attachments: [],
            dispatchMode: {
              type: invalidation === "queue" ? "queue_after_active" : "start_immediately",
            },
            ...(invalidation === "steer" ? { deliveryIntent: "auto" as const } : {}),
          });
          const updated = yield* orchestrator.getThreadProjection(threadId);
          if (invalidation === "queue") {
            assert.equal(updated.runs.at(-1)?.status, "queued");
          } else {
            assert.lengthOf(updated.runs, 1);
            assert.equal(
              (yield* outbox.listByCommandId(commandId))[0]?.request.type,
              "provider-turn.steer",
            );
          }
        }
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.selfSettlement);
        yield* completeReaction("completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(projection.thread.settledOverride);
        assert.isNull(projection.thread.selfSettlement);
        assert.deepEqual(
          yield* outbox.listByCommandId(CommandId.make(`${request.commandId}:settle`)),
          [],
        );
        assert.lengthOf(
          Array.from(
            yield* sink
              .readByCommandId({
                commandId: CommandId.make(`${request.commandId}:settle`),
              })
              .pipe(Stream.runCollect),
          ),
          0,
        );
        if (invalidation === "cancelled" || invalidation === "failed") {
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`${prefix}-manual`),
            threadId,
          });
          const later = yield* orchestrator.getThreadProjection(threadId);
          const origins = yield* SettlementOrigins.SettlementOrigins.pipe(
            Effect.provide(SettlementOrigins.layer),
          );
          assert.isUndefined(
            (yield* origins.resolve({
              items: [{ threadId, settledAtMs: DateTime.toEpochMillis(later.thread.settledAt!) }],
            })).items[0]?.projectRemaining,
          );
        }
      }),
  );

  it.effect("a restarted watch reactor reports news from the outage once and keeps stops", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("pr-watch-restart-project");
      yield* seedProject({
        projectId,
        title: "Watch restart",
        workspaceRoot: "/workspace/watch-restart",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      const [watched, stopped] = ["watched", "stopped"].map((name) =>
        ThreadId.make(`runtime-pull-request-watch-restart-${name}`),
      );
      for (const threadId of [watched!, stopped!]) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: "Watch restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`watch:${threadId}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 11,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/11", source: "agent" },
        });
      }
      let lint: "pending" | "success" = "pending";
      // Each reactor starts with nothing in memory, as after a restart.
      const restart = PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              pollsChecks: () => false,
              withSharedProjectReads: (effect) => effect,
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 11,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  checks: [{ name: "lint", status: lint, description: null, url: null }],
                })),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      const summaries = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
          messages.flatMap((message) => message.notification?.summary ?? []),
        );

      yield* (yield* restart).sweep;
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`unwatch:${stopped}`),
        threadId: stopped!,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 11,
        watching: false,
      });
      // The checks finish while the server is down.
      lint = "success";
      yield* (yield* restart).sweep;
      yield* (yield* restart).sweep;

      assert.deepEqual(yield* summaries(watched!), ["#11: checks passed"]);
      assert.isTrue(
        (yield* orchestrator.getThreadShell(watched!))?.pullRequests?.[0]?.watch?.passed,
      );
      assert.deepEqual(yield* summaries(stopped!), []);
      assert.isUndefined((yield* orchestrator.getThreadShell(stopped!))?.pullRequests?.[0]?.watch);
      // Later cases share this layer and count reads of every watch.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`unwatch:${watched}`),
        threadId: watched!,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 11,
        watching: false,
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  const watchFixture = Effect.fn(function* (name: string, number: number) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projectId = ProjectId.make(`pr-watch-${name}-project`);
    const threadId = ThreadId.make(`runtime-pull-request-watch-${name}`);
    yield* seedProject({
      projectId,
      title: `Watch ${name}`,
      workspaceRoot: `/workspace/watch-${name}`,
      defaultModelSelection: null,
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: `Watch ${name}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    const watching = (watching: boolean) =>
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${watching ? "watch" : "unwatch"}:${threadId}`),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        watching,
        ...(watching
          ? { link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" } }
          : {}),
      });
    yield* watching(true);
    const reactor = (detail: PullRequestService.PullRequestService["Service"]["detail"]) =>
      PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              pollsChecks: () => false,
              withSharedProjectReads: (effect) => effect,
              detail,
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
    return {
      projectId,
      reactor,
      summaries: Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
        messages.flatMap((message) => message.notification?.summary ?? []),
      ),
      // Later cases share this layer and count reads of every watch.
      unwatch: watching(false),
    };
  });

  it.effect("wakes a thread without a native goal when its check wait ends without news", () =>
    Effect.gen(function* () {
      const f = yield* watchFixture("goalless", 12);
      let lint: "pending" | "skipped" = "pending";
      const reactor = yield* f.reactor(() =>
        Effect.sync(() => ({
          ...watchedPullRequestDetail({
            projectId: f.projectId,
            number: 12,
            at: "2026-10-02T12:00:00.000Z",
          }),
          checks: [{ name: "lint", status: lint, description: null, url: null }],
        })),
      );
      yield* reactor.sweep;
      assert.deepEqual(yield* f.summaries, []);
      // Skipped checks prove neither a pass nor a failure, so no check wake reports the end.
      lint = "skipped";
      yield* reactor.sweep;
      assert.deepEqual(yield* f.summaries, ["#12: check wait ended"]);
      yield* reactor.sweep;
      assert.deepEqual(yield* f.summaries, ["#12: check wait ended"]);
      yield* f.unwatch;
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("tells a waiting thread once that a rate limit delays its watch, then reports", () =>
    Effect.gen(function* () {
      const f = yield* watchFixture("rate-limited", 13);
      let limited = true;
      const provider = SourceControlProviderKind.make("github");
      const reactor = yield* f.reactor(() =>
        limited
          ? Effect.fail(
              new PullRequestOperationError({
                operation: "detail",
                detail: "GitHub API rate limit exceeded.",
                reason: "rate-limited",
                cause: new PullRequestProviderError({
                  provider,
                  operation: "getChangeRequest",
                  reason: "rate-limited",
                  detail: "GitHub API rate limit exceeded.",
                }),
              }),
            )
          : Effect.succeed({
              ...watchedPullRequestDetail({
                projectId: f.projectId,
                number: 13,
                at: "2026-10-02T12:00:00.000Z",
              }),
              jonesCheckObservation: {
                headSha: "abc1234def",
                enumerationComplete: true,
                workflowState: "complete" as const,
                requiredSetKnown: false,
                requiredState: "unknown" as const,
                requiredChecks: [],
              },
            }),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      // A short pause ends before a thread could act on hearing of it.
      assert.deepEqual(yield* f.summaries, []);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* reactor.sweep;
      assert.deepEqual(yield* f.summaries, ["#13: watch delayed by host rate limit"]);
      // The checks failed during the pause. The first read after it is late, so it is news.
      limited = false;
      yield* reactor.sweep;
      assert.sameMembers(yield* f.summaries, [
        "#13: watch delayed by host rate limit",
        "#13: checks failed",
      ]);
      yield* f.unwatch;
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});

describe("Claude wake read", () => {
  const threadId = ThreadId.make("idle");
  const messageId = MessageId.make("wake");
  const detail = "Background build finished with 17 tests passed.";
  const admission = new Orchestrator.OrchestratorProjectionError({
    threadId,
    cause: new SqliteReaderAdmissionError({ reason: "queue-full" }),
  });
  const locked = new Orchestrator.OrchestratorProjectionError({
    threadId,
    cause: { errcode: 5 },
  });

  const create = (id: ThreadId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId: ProjectId.make("project"),
        title: id,
        modelSelection: { instanceId: CLAUDE_DEFAULT_INSTANCE_ID, model: "claude-sonnet-4-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      return orchestrator;
    });

  function fixture() {
    const idle = Quiescence.makeController();
    const state = {
      reads: 0,
      failures: 1,
      current: true,
      clears: 0,
      supersedeOnRead: false,
      error: admission,
      loseReply: false,
    };
    const sent: Array<{ threadId: ThreadId; text: string; messageId: MessageId }> = [];
    const request: Continuations.ProviderContinuationRequest = {
      threadId,
      providerThreadId: ProviderThreadId.make("provider"),
      driver: CLAUDE_PROVIDER,
      messageId,
      detail,
      dispatchIfCurrent: (effect) =>
        Effect.suspend(() => (state.current ? Effect.asSome(effect) : Effect.succeedNone)),
      clearIfCurrent: () =>
        Effect.sync(() => {
          state.clears++;
          state.current = false;
        }),
    };
    const runtime = ReplayHarness.layerWithRegistryAndServices(
      { name: "claude-wake-read" },
      Registry.layerSingle({
        driver: CLAUDE_PROVIDER,
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("This test stops at dispatch"),
      }),
      { runEffectWorker: false, continuationRequestsLayer: Continuations.layer },
    );
    const worker = ProviderContinuationService.layer.pipe(
      Layer.updateService(ThreadManagementService.ThreadManagementService, (threads) => ({
        ...threads,
        getThreadRecords: (id, fields, filter) =>
          Effect.suspend(() => {
            if (id === threadId && ++state.reads <= state.failures) return Effect.fail(state.error);
            if (state.supersedeOnRead) state.current = false;
            return threads.getThreadRecords(id, fields, filter);
          }),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "message.dispatch") return yield* Effect.die("Unexpected command");
            sent.push({
              threadId: command.threadId,
              text: command.text,
              messageId: command.messageId,
            });
            const committed = yield* threads.dispatch(command);
            // Even a matching error is ambiguous once the command may have committed.
            if (state.loseReply) return yield* admission;
            return committed;
          }),
      })),
      Layer.provideMerge(runtime),
      Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
      Layer.provide(Layer.succeed(Quiescence.Quiescence, idle.tracker)),
    );
    return { worker, state, request, sent, drain: idle.awaitIdle };
  }

  it.effect.each([
    ["refused reader", admission],
    ["locked database", locked],
  ] as const)("delivers the exact result once after a %s", ([, error]) => {
    const { worker, state, request, sent, drain } = fixture();
    state.error = error;
    return Effect.gen(function* () {
      const requests = yield* Continuations.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* drain;
      const pending = requests.settled!(threadId);
      yield* TestClock.adjust("1 minute");
      yield* drain;
      assert.deepEqual(sent, [{ threadId, text: detail, messageId }]);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.messages.map(({ id, text }) => ({ id, text })),
        [{ id: messageId, text: detail }],
      );
      assert.isDefined(pending);
      assert.equal(state.reads, 2);
      assert.equal(state.clears, 0);
      assert.isUndefined(requests.settled!(threadId));
    }).pipe(Effect.provide(worker));
  });

  it.effect.each(["superseded", "replaced during reread", "archived", "deleted"] as const)(
    "skips dispatch if the wake or thread is %s",
    (change) => {
      const { worker, state, request, sent, drain } = fixture();
      return Effect.gen(function* () {
        const requests = yield* Continuations.ProviderContinuationRequests;
        const orchestrator = yield* create(threadId);
        yield* requests.offer(request);
        yield* drain;
        assert.equal(state.clears, 0);
        if (change === "superseded") state.current = false;
        else if (change === "replaced during reread") state.supersedeOnRead = true;
        else
          yield* orchestrator.dispatch({
            type: change === "archived" ? "thread.archive" : "thread.delete",
            threadId,
            commandId: CommandId.make(change),
          });
        yield* TestClock.adjust("1 minute");
        yield* drain;
        assert.deepEqual(sent, []);
        assert.equal(state.reads, change === "superseded" ? 1 : 2);
        assert.equal(state.clears, change === "archived" || change === "deleted" ? 1 : 0);
        assert.isUndefined(requests.settled!(threadId));
      }).pipe(Effect.provide(worker));
    },
  );

  it.effect.each(["lost reply", "permanent read error"] as const)("does not retry a %s", (mode) => {
    const { worker, state, request, sent, drain } = fixture();
    state.loseReply = mode === "lost reply";
    if (state.loseReply) state.failures = 0;
    else
      state.error = new Orchestrator.OrchestratorProjectionError({
        threadId,
        cause: new Error("queue-full"),
      });
    return Effect.gen(function* () {
      const requests = yield* Continuations.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* TestClock.adjust("1 minute");
      yield* drain;
      assert.equal(state.reads, 1);
      assert.lengthOf(sent, state.loseReply ? 1 : 0);
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).messages,
        state.loseReply ? 1 : 0,
      );
      assert.equal(state.clears, 1);
      assert.isUndefined(requests.settled!(threadId));
    }).pipe(Effect.provide(worker));
  });

  it.effect("releases the lane while repeated admission failures back off", () => {
    const { worker, state, request, sent, drain } = fixture();
    state.failures = 9;
    return Effect.gen(function* () {
      const requests = yield* Continuations.ProviderContinuationRequests;
      const orchestrator = yield* create(threadId);
      yield* requests.offer(request);
      yield* TestClock.adjust("300 millis");
      yield* drain;
      assert.equal(state.reads, 3);
      const other = ThreadId.make("other");
      yield* create(other);
      yield* requests.offer({
        ...request,
        threadId: other,
        messageId: MessageId.make("other-wake"),
      });
      yield* drain;
      assert.deepEqual(
        sent.map((command) => command.threadId),
        [other],
      );
      yield* TestClock.adjust("25 seconds");
      yield* drain;
      assert.equal(state.reads, 10);
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).messages, 1);
      assert.deepEqual(
        sent.map((command) => command.threadId),
        [other, threadId],
      );
    }).pipe(Effect.provide(worker));
  });
});
