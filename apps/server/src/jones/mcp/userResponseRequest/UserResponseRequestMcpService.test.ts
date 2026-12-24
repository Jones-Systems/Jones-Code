/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Tool from "effect/ai/Tool";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as Recovery from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as Sessions from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Registry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as Harness from "../../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as OrchestratorMcp from "../../../mcp/OrchestratorMcpService.ts";
import * as Service from "./UserResponseRequestMcpService.ts";
import { makeCancellationStore } from "./CancellationStore.ts";
import { makeJonesTablePresence } from "../../persistence/JonesTablePresence.ts";
import { handlers } from "./handlers.ts";
import { UserResponseRequestToolkit } from "./tools.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const instanceId = ProviderInstanceId.make("codex");
const sessionId = ProviderSessionId.make("owner-session");
const credentialId = "018f8f30-67e3-7377-a3ce-4b3cae358a17";
const threadId = ThreadId.make("owner-thread");
const modelSelection = { instanceId, model: "gpt-6" };
const scope: Invocation.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("synthetic"),
  requestNamespace: credentialId,
  thread: { threadId, providerSessionId: credentialId, providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test never starts a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const database = Sqlite.layerMemory;
const config = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.acquireRelease(Harness.makeReplayServerConfig("owner-response"), (value) =>
      fs.remove(value.baseDir, { recursive: true }).pipe(Effect.orDie),
    );
  }).pipe(Effect.orDie),
).pipe(Layer.provide(NodeServices.layer));
const runtime = Harness.layerWithRegistry(
  { name: "owner-response" },
  Registry.layerFromAdapters([adapter]),
  { databaseLayer: database, serverConfigLayer: config, runEffectWorker: false },
);
const stores = Layer.mergeAll(ProjectionStore.layer, ReceiptStore.layer, EffectOutbox.layer).pipe(
  Layer.provide(database),
);
const threadManagement = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* ReceiptStore.CommandReceiptStoreV2;
    return Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: orchestrator.dispatch,
      getThreadRecords: orchestrator.getThreadRecords,
      getThreadShell: orchestrator.getThreadShell,
      getProjectThreadRecords: ({ threadId }, fields, filter) =>
        orchestrator.getThreadRecords(threadId, fields, filter).pipe(Effect.orDie),
      getTimelinePage: orchestrator.getTimelinePage,
      getRunCount: orchestrator.getRunCount,
      hasReceipt: (id) => receipts.getByCommandId(id).pipe(Effect.map(Option.isSome), Effect.orDie),
    });
  }),
).pipe(Layer.provide(Layer.merge(runtime, stores)));
const sessions = (attached: boolean) =>
  Layer.mock(Sessions.ProviderSessionManagerV2)({
    isMcpCallerAttached: (input) =>
      Effect.succeed(
        attached &&
          input.threadId === threadId &&
          input.providerSessionId === sessionId &&
          input.providerInstanceId === instanceId &&
          input.mcpCredentialId === credentialId,
      ),
  });
const services = (attached: boolean) =>
  Layer.mergeAll(
    runtime,
    stores,
    threadManagement,
    Service.layer.pipe(Layer.provide(Layer.merge(threadManagement, sessions(attached)))),
  );
const recovery = Recovery.layer.pipe(
  Layer.provide(Layer.mergeAll(runtime, stores, layerIdAllocator, ServerSettings.layerTest())),
);
const testLayer = Layer.merge(services(true), recovery);
const testLayerWithTimeline = Layer.mergeAll(
  testLayer,
  database,
  OrchestratorMcp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        config,
        database,
        threadManagement,
        NodeServices.layer,
        NodeCrypto.layer,
        ServerSettings.layerTest(),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(Registry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      ),
    ),
  ),
);
const readActivity = OrchestratorMcp.OrchestratorMcpService.use((mcp) =>
  mcp.readThread(scope, { threadId, view: "activity" }),
);

const seed = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project"),
    title: "Review plan",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const run: OrchestrationV2Run = {
    id: RunId.make("run"),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread"),
    userMessageId: MessageId.make("initial"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: null,
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const root: OrchestrationV2ExecutionNode = {
    id: run.rootNodeId!,
    threadId,
    runId: run.id,
    parentNodeId: null,
    rootNodeId: run.rootNodeId!,
    kind: "root_turn",
    status: "running",
    countsForRun: true,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
  const providerThread: OrchestrationV2ProviderThread = {
    id: run.providerThreadId!,
    driver: adapter.driver,
    providerInstanceId: instanceId,
    providerSessionId: sessionId,
    appThreadId: threadId,
    ownerNodeId: root.id,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  yield* sink.write({
    commandId: CommandId.make("seed"),
    events: [
      {
        id: EventId.make("seed-run"),
        type: "run.created",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: run,
      },
      {
        id: EventId.make("seed-root"),
        type: "node.updated",
        threadId,
        runId: run.id,
        nodeId: root.id,
        occurredAt: now,
        payload: root,
      },
      {
        id: EventId.make("seed-provider"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return { orchestrator, sink, now, run };
});

it.effect(
  "accepts an attached credential distinct from its provider session, creates immediately, deduplicates live retries and concurrent content conflicts, then delivers free text after completion and recovery",
  () =>
    Effect.gen(function* () {
      const { orchestrator, sink, now, run } = yield* seed;
      const service = yield* Service.UserResponseRequestMcpService;
      const input = {
        instruction: "Review the plan and reply with changes.",
        clientRequestId: "review",
      };
      const first = yield* service.request(scope, input);
      expect(first).toMatchObject({ status: "pending", created: true });
      expect(yield* service.request(scope, input)).toEqual({ ...first, created: false });
      expect(
        (yield* service
          .request(scope, { ...input, instruction: "Different action." })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const concurrent = yield* Effect.forEach(
        [
          service.request(scope, { ...input, clientRequestId: "concurrent" }),
          service.request(scope, {
            ...input,
            clientRequestId: "concurrent",
            instruction: "Different action.",
          }),
        ],
        Effect.result,
        { concurrency: 2 },
      );
      expect(concurrent.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
      let projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.runtimeRequests).toHaveLength(2);
      expect(projection.turnItems.find((item) => item.type === "user_input_request")).toMatchObject(
        {
          questions: [
            { question: input.instruction, options: [], required: true, allowCustomAnswer: true },
          ],
          responseMode: "message",
        },
      );
      yield* sink.write({
        commandId: CommandId.make("complete"),
        events: [
          {
            id: EventId.make("complete"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* Recovery.ProviderRuntimeRecoveryService.use((value) => value.recover);
      projection = yield* orchestrator.getThreadProjection(threadId);
      expect(
        projection.runtimeRequests.find((request) => request.id === first.requestId)?.status,
      ).toBe("pending");
      expect((yield* service.request(scope, input).pipe(Effect.result))._tag).toBe("Failure");
      expect(
        (yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("blank"),
            threadId,
            requestId: first.requestId,
            answers: { response: " " },
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
          (request) => request.id === first.requestId,
        )?.status,
      ).toBe("pending");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId: first.requestId,
        answers: { response: "  Proceed with the first stage.  " },
      });
      projection = yield* orchestrator.getThreadProjection(threadId);
      expect(
        projection.runtimeRequests.find((request) => request.id === first.requestId)?.status,
      ).toBe("resolved");
      expect(projection.messages.map((message) => message.text)).toEqual([
        `${input.instruction}\nProceed with the first stage.`,
      ]);
      const other = projection.runtimeRequests.find((request) => request.id !== first.requestId)!;
      const dismiss = {
        type: "thread.user-input.dismiss",
        commandId: CommandId.make(`command:system:delegated-task-question:${other.id}`),
        threadId,
        requestId: other.id,
      } as const;
      const sql = yield* SqlClient.SqlClient;
      const store = makeCancellationStore(sql, makeJonesTablePresence(sql));
      yield* sql`CREATE TEMP TRIGGER reject_provenance
        BEFORE INSERT ON jones_user_response_request_cancellations
        BEGIN SELECT RAISE(ABORT, 'test cancellation rollback'); END`;
      expect((yield* orchestrator.dispatch(dismiss).pipe(Effect.result))._tag).toBe("Failure");
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
          (request) => request.id === other.id,
        )?.status,
      ).toBe("pending");
      yield* sql`DROP TRIGGER reject_provenance`;
      const firstDismiss = yield* orchestrator.dispatch(dismiss);
      expect((yield* orchestrator.dispatch(dismiss)).sequence).toBe(firstDismiss.sequence);
      projection = yield* orchestrator.getThreadProjection(threadId);
      const dismissed = projection.runtimeRequests.find((request) => request.id === other.id)!;
      expect(dismissed).toMatchObject({
        status: "resolved",
        decision: "cancel",
      });
      const provenance = {
        actorCategory: "user",
        reason: "user_dismissed",
        recordedAt: DateTime.formatIso(dismissed.resolvedAt!),
      };
      expect(yield* store.read([first.requestId, other.id])).toEqual(
        new Map([[other.id, { threadId, cancellation: provenance }]]),
      );
      expect(
        (yield* readActivity).items.find((item) => item.itemId === TurnItemId.make(other.id))
          ?.cancellation,
      ).toEqual(provenance);
      expect(projection.nodes.find((node) => node.id === other.nodeId)?.status).toBe("cancelled");
      expect(projection.messages).toHaveLength(1);
    }).pipe(Effect.provide(testLayerWithTimeline)),
);

it.effect(
  "keeps retry identity for a pre-change stored legacy question and preserves multiline instructions",
  () =>
    Effect.gen(function* () {
      const { orchestrator, run } = yield* seed;
      const key = `${encodeURIComponent(JSON.stringify(scope.requestNamespace))}:${encodeURIComponent(JSON.stringify("stored"))}`;
      yield* orchestrator.dispatch({
        type: "user_input_request.record",
        commandId: CommandId.make(`user-response:${key}`),
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        providerInstanceId: instanceId,
        requestId: RuntimeRequestId.make(`user-response:${key}`),
        requestNodeId: NodeId.make(`user-response:${key}`),
        turnItemId: TurnItemId.make(`user-response:${key}`),
        question: {
          id: "response",
          header: "Action needed",
          question: "Review the plan.",
          options: [{ label: "Local", description: "Local" }],
          allowCustomAnswer: true,
          required: true,
        },
      });
      const service = yield* Service.UserResponseRequestMcpService;
      expect(
        yield* service.request(scope, {
          instruction: "Review the plan.",
          choices: ["Local"],
          clientRequestId: "stored",
        }),
      ).toMatchObject({ created: false });
      const instruction = "Setup\n\n- detail\n**Question?**";
      const result = yield* service.request(scope, { instruction, clientRequestId: "multiline" });
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === result.requestId,
        ),
      ).toMatchObject({ questions: [{ question: instruction }] });
    }).pipe(Effect.provide(testLayer)),
);

it.effect("omits provenance for a cancellation recorded before the Jones extension", () =>
  Effect.gen(function* () {
    const { orchestrator, sink, run } = yield* seed;
    const service = yield* Service.UserResponseRequestMcpService;
    const { requestId } = yield* service.request(scope, {
      clientRequestId: "legacy-cancellation",
      instruction: "Review the plan.",
    });
    const { runtimeRequests, turnItems } = yield* orchestrator.getThreadProjection(threadId);
    const request = runtimeRequests.find((entry) => entry.id === requestId)!;
    const item = turnItems.find(
      (entry) => entry.type === "user_input_request" && entry.requestId === requestId,
    )!;
    const now = yield* DateTime.now;
    yield* sink.write({
      commandId: CommandId.make("recorded-legacy-cancellation"),
      events: [
        {
          id: EventId.make("recorded-legacy-cancellation"),
          type: "runtime-request.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...request, status: "resolved", decision: "cancel", resolvedAt: now },
        },
        {
          id: EventId.make("recorded-legacy-cancellation-card"),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
        },
      ],
    });
    const sql = yield* SqlClient.SqlClient;
    const store = makeCancellationStore(sql, makeJonesTablePresence(sql));
    expect(yield* store.read([requestId])).toEqual(new Map());
    const timelineItem = (yield* readActivity).items.find(({ itemId }) => itemId === item.id);
    expect(timelineItem).toMatchObject({
      status: "cancelled",
      type: "user_input_request",
    });
    expect(timelineItem?.cancellation).toBeUndefined();
  }).pipe(Effect.provide(testLayerWithTimeline)),
);

it.effect(
  "delivers a complete ordered batch once after recovery, rejects an earlier missing answer without resolving or queuing",
  () =>
    Effect.gen(function* () {
      const { orchestrator, sink, now, run } = yield* seed;
      const service = yield* Service.UserResponseRequestMcpService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = {
        clientRequestId: "batch",
        questions: [
          {
            prompt: "Setup\n\n**Which scope?**",
            choices: [{ label: "Local", description: "This host only" }],
          },
          { prompt: "When?", choices: [{ label: "Later" }] },
          { prompt: "What else?" },
        ],
      };
      const first = yield* service.request(scope, input);
      expect(first.created).toBe(true);
      expect(yield* service.request(scope, input)).toEqual({ ...first, created: false });
      expect(
        (yield* service
          .request(scope, { ...input, questions: [input.questions[0]!, { prompt: "Changed?" }] })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "user_input_request",
        ),
      ).toMatchObject({
        questions: [{ id: "q1" }, { id: "q2" }, { id: "q3" }],
        responseMode: "message",
      });
      yield* sink.write({
        commandId: CommandId.make("batch-complete"),
        events: [
          {
            id: EventId.make("batch-complete"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* Recovery.ProviderRuntimeRecoveryService.use((value) => value.recover);
      const beforeEffects = yield* outbox.listByThreadId(threadId);
      expect(
        (yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("incomplete-batch"),
            threadId,
            requestId: first.requestId,
            answers: { q2: "Later", q3: "Details" },
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      let projection = yield* orchestrator.getThreadProjection(threadId);
      expect(
        projection.runtimeRequests.find((request) => request.id === first.requestId)?.status,
      ).toBe("pending");
      expect(projection.messages).toHaveLength(0);
      expect(projection.runs).toHaveLength(1);
      expect(yield* outbox.listByThreadId(threadId)).toEqual(beforeEffects);
      const longReply = `First paragraph.\n\n${"More detail. ".repeat(180)}\nFinal line.`;
      const answers = {
        q1: "Local\nNote: Keep this bounded.\nPreserve this line.",
        q2: "Later",
        q3: longReply,
      };
      const command = {
        type: "runtime-request.respond" as const,
        commandId: CommandId.make("batch-answer"),
        threadId,
        requestId: first.requestId,
        answers,
      };
      yield* orchestrator.dispatch(command);
      projection = yield* orchestrator.getThreadProjection(threadId);
      expect(
        projection.runtimeRequests.find((request) => request.id === first.requestId),
      ).toMatchObject({ status: "resolved", answers });
      const text = input.questions
        .map(
          (question, index) =>
            `${question.prompt}\n${answers[`q${index + 1}` as keyof typeof answers]}`,
        )
        .join("\n\n");
      expect(projection.messages.map((message) => message.text)).toEqual([text]);
      expect(projection.runs).toHaveLength(2);
      const receipt = yield* ReceiptStore.CommandReceiptStoreV2.use((store) =>
        store.getByCommandId(command.commandId),
      );
      expect(Option.getOrNull(receipt)).toMatchObject({
        status: "accepted",
        commandType: "runtime-request.respond",
      });
      const recordedEffects = yield* outbox.listByThreadId(threadId);
      expect(recordedEffects.filter((effect) => effect.commandId === command.commandId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "pending",
            request: expect.objectContaining({ type: "provider-turn.start" }),
          }),
        ]),
      );
      yield* orchestrator.dispatch(command);
      expect(
        (yield* orchestrator
          .dispatch({ ...command, commandId: CommandId.make("batch-answer-again") })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.messages.map((message) => message.text)).toEqual([text]);
      expect(projection.runs).toHaveLength(2);
      expect(yield* outbox.listByThreadId(threadId)).toEqual(recordedEffects);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a newly created request pending when recovery terminalizes its active run", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* seed;
    const service = yield* Service.UserResponseRequestMcpService;
    const request = yield* service.request(scope, {
      instruction: "Review the plan.",
      clientRequestId: "restart",
    });
    yield* Recovery.ProviderRuntimeRecoveryService.use((value) => value.recover);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runs[0]?.status).not.toBe("running");
    expect(projection.runtimeRequests.find((item) => item.id === request.requestId)?.status).toBe(
      "pending",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("enforces self-only live caller, capability, client and session ownership", () =>
  Effect.gen(function* () {
    const { orchestrator, sink, now, run } = yield* seed;
    const toolkit = yield* UserResponseRequestToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(handlers)),
    );
    const invoke = (caller: Invocation.McpInvocationScope) =>
      toolkit
        .handle("t3_request_user_response", {
          instruction: "Review the plan.",
          clientRequestId: "access",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((values) => values.at(-1)!),
          Effect.provideService(Invocation.McpInvocationContext, caller),
        );
    for (const caller of [
      { ...scope, capabilities: new Set<Invocation.McpCapability>() },
      {
        ...scope,
        thread: undefined,
        client: { sessionId: "external", label: "External", access: "full-access" as const },
      },
      {
        ...scope,
        client: { sessionId: "external", label: "External", access: "read-only" as const },
      },
      { ...scope, thread: { ...scope.thread, providerSessionId: "stale-credential" } },
      { ...scope, thread: { ...scope.thread, providerSessionId: sessionId } },
      {
        ...scope,
        thread: { ...scope.thread, providerInstanceId: ProviderInstanceId.make("foreign") },
      },
    ])
      expect((yield* invoke(caller)).isFailure).toBe(true);
    expect((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests).toHaveLength(0);
    expect((yield* invoke(scope)).isFailure).toBe(false);
    yield* sink.write({
      commandId: CommandId.make("end-access"),
      events: [
        {
          id: EventId.make("end-access"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    expect((yield* invoke(scope)).isFailure).toBe(true);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses a detached credential even when its provider run remains active", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* seed;
    const service = yield* Service.UserResponseRequestMcpService;
    const result = yield* service
      .request(scope, { instruction: "Review the plan.", clientRequestId: "detached" })
      .pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests).toHaveLength(0);
  }).pipe(Effect.provide(Layer.merge(services(false), recovery))),
);

it.effect("serial dispatch refuses a fresh record whose bound run ended before acceptance", () =>
  Effect.gen(function* () {
    const { orchestrator, sink, now, run } = yield* seed;
    yield* sink.write({
      commandId: CommandId.make("race-complete"),
      events: [
        {
          id: EventId.make("race-complete"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    const result = yield* orchestrator
      .dispatch({
        type: "user_input_request.record",
        commandId: CommandId.make("late-record"),
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        providerInstanceId: instanceId,
        requestId: RuntimeRequestId.make("late"),
        requestNodeId: NodeId.make("late"),
        turnItemId: TurnItemId.make("late"),
        question: {
          id: "response",
          header: "Action needed",
          question: "Review the plan.",
          options: [],
          required: true,
          allowCustomAnswer: true,
        },
      })
      .pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runtimeRequests).toHaveLength(0);
    expect(projection.turnItems).toHaveLength(0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "persists standard action options, deduplicates retries and delivers Done after recovery",
  () =>
    Effect.gen(function* () {
      const { orchestrator, sink, now, run } = yield* seed;
      const service = yield* Service.UserResponseRequestMcpService;
      const input = {
        instruction: "Open Browser.",
        defaultDone: true,
        clientRequestId: "action-done",
      };
      const first = yield* service.request(scope, input);
      expect(yield* service.request(scope, input)).toEqual({ ...first, created: false });
      expect(
        (yield* service.request(scope, { ...input, defaultDone: false }).pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "user_input_request",
        ),
      ).toMatchObject({
        questions: [
          {
            id: "response",
            options: [{ label: "Done", description: "Done" }],
            allowCustomAnswer: true,
          },
        ],
      });
      yield* sink.write({
        commandId: CommandId.make("action-complete"),
        events: [
          {
            id: EventId.make("action-complete"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* Recovery.ProviderRuntimeRecoveryService.use((value) => value.recover);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("action-answer"),
        threadId,
        requestId: first.requestId,
        answers: { response: "Done" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      expect(
        projection.runtimeRequests.find((request) => request.id === first.requestId),
      ).toMatchObject({ status: "resolved", answers: { response: "Done" } });
      expect(projection.messages.map((message) => message.text)).toEqual(["Open Browser.\nDone"]);
    }).pipe(Effect.provide(testLayer)),
);

it("publishes a self-only object input schema", () => {
  const schema = Tool.getJsonSchema(UserResponseRequestToolkit.tools.t3_request_user_response);
  expect(schema).toMatchObject({
    type: "object",
    properties: {
      instruction: { anyOf: [{ type: "string", maxLength: 1500 }, { type: "null" }] },
      clientRequestId: { type: "string" },
      questions: {
        anyOf: [
          { type: "array", items: { properties: { prompt: { maxLength: 1500 } } } },
          { type: "null" },
        ],
      },
    },
    required: ["clientRequestId"],
  });
  expect(schema.properties).not.toHaveProperty("threadId");
  expect(schema.properties).not.toHaveProperty("runId");
});
