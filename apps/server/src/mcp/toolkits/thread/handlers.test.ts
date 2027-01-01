/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases written with service mocks before this rule;
   migrate them to Story or real in-memory layers before adding cases. */
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadMetadataReads from "../../../jones/orchestration/threadMetadataReads.ts";
import * as SettlementOrigins from "../../../jones/settlementOrigins/SettlementOrigins.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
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
  RunAttemptId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import { layer as layerHandlers } from "./handlers.ts";
import type { ThreadConfigurationEvidence } from "@t3tools/contracts/jones/threadSelfConfiguration";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { emptyProjection } from "../../../orchestration-v2/ProjectionStore.ts";
import { v2PullRequestThread } from "../../../../testkit/PullRequestFixtures.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadHandlers from "./handlers.ts";
import * as ThreadSelfConfiguration from "../../../jones/threadConfiguration/ThreadSelfConfiguration.ts";
import {
  LinkedQuestionAnswerCommand,
  questionAnswerCommandId,
} from "../../../jones/remoteAdmissionIntegration/QuestionAnswerCommand.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { ThreadToolkit } from "./tools.ts";

it.effect("reads the queue of a linked server from before queue entries had a version", () =>
  Effect.gen(function* () {
    const entry = { queuedRunId: RunId.make("run:queued"), text: "Queued", truncated: false };
    const decode = Schema.decodeUnknownEffect(ThreadToolkit.tools.t3_queue.successSchema);
    expect(yield* decode(entry)).toEqual(entry);
    const list = { items: [entry], nextCursor: null };
    expect(yield* decode(list)).toEqual(list);
  }),
);

it.effect("blocks foreign text edits and answers while preserving self controls and readback", () =>
  Effect.gen(function* () {
    const callerId = ThreadId.make("thread:block-caller");
    const peerId = ThreadId.make("thread:block-peer");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const requestId = RuntimeRequestId.make("request:block-test");
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:block-test"),
      requestNamespace: "session:block-test",
      thread: { threadId: callerId, providerSessionId: "session:block-test", providerInstanceId },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const makeShell = (id: ThreadId) => ({
      ...v2PullRequestThread({
        id,
        projectId: ProjectId.make("project:block-test"),
        title: "Blocked thread",
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        pullRequests: [],
        latestUserMessageAt: null,
        createdAt: "2026-10-04T00:00:00Z",
        updatedAt: "2026-10-04T00:00:00Z",
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
      }),
      activeRunId: RunId.make(`run:${id}`),
      threadMessagesBlocked: true,
    });
    const shells = new Map([
      [callerId, makeShell(callerId)],
      [peerId, makeShell(peerId)],
    ]);
    const records = (id: ThreadId) => {
      const thread: OrchestrationV2AppThread = { ...shells.get(id)!, lastVisitedAt: null };
      const projection = emptyProjection({
        type: "thread.created",
        id: EventId.make(`fixture:${id}`),
        threadId: id,
        occurredAt: thread.createdAt,
        payload: thread,
      });
      const now = DateTime.makeUnsafe("2026-10-04T00:00:00Z");
      return {
        ...projection,
        runs: [
          { id: RunId.make("run:queued"), status: "queued", userMessageId: queuedMessageId },
        ] as unknown as typeof projection.runs,
        runtimeRequests: [
          {
            id: requestId,
            nodeId: NodeId.make("node:question"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: now,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            id: TurnItemId.make("item:question"),
            type: "user_input_request" as const,
            threadId: id,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "pending" as const,
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [],
          },
        ],
      };
    };
    const queuedMessageId = MessageId.make("message:queued");
    const queuedAt = DateTime.makeUnsafe("2026-10-04T00:00:05Z");
    const observed = DateTime.subtract(queuedAt, { seconds: 1 });
    const commands: OrchestrationV2ServerCommand[] = [];
    const dependencies = Layer.mergeAll(
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      NodeCrypto.layer,
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shells.get(callerId)!),
        getProjectThreadRecords: ({ threadId }) => Effect.succeed(records(threadId)),
        getMessagesById: () =>
          Effect.succeed(
            new Map([[queuedMessageId, { id: queuedMessageId, updatedAt: queuedAt }]]) as never,
          ),
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            return { sequence: commands.length, storedEvents: [] };
          }),
      }),
    );
    const toolkit = yield* ThreadToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const invoke = <Name extends keyof typeof ThreadToolkit.tools>(
      name: Name,
      args: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, args).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(dependencies),
      );
    for (const [name, args] of [
      ["t3_queue", { action: "edit", queuedRunId: RunId.make("run:queued"), text: "Foreign edit" }],
      ["t3_pending_request", { action: "respond", requestId, answers: { q: ["Foreign answer"] } }],
    ] as const) {
      const denied = yield* invoke(name, { threadId: peerId, ...args });
      expect(denied.isFailure).toBe(true);
      expect(denied.result).toMatchObject({ code: "capability_denied" });
    }
    expect(commands).toEqual([]);
    const ownerOnly = yield* invoke("t3_pending_request", {
      action: "respond",
      threadId: callerId,
      requestId: RuntimeRequestId.make("retirement:" + "a".repeat(64)),
      answers: { q: ["Approve"] },
    });
    expect(ownerOnly.result).toMatchObject({ code: "capability_denied" });
    expect(commands).toEqual([]);
    const configuration = yield* invoke("t3_thread_configure", { threadId: peerId });
    expect(configuration.isFailure).toBe(false);
    expect(configuration.result).toMatchObject({ threadMessagesBlocked: true });
    expect(configuration.encodedResult).toEqual(configuration.result);
    const pending = yield* invoke("t3_pending_request", { action: "list", threadId: peerId });
    expect(pending.isFailure).toBe(false);
    expect(pending.result).toEqual({ requestIds: [requestId] });
    const question = yield* invoke("t3_pending_request", {
      action: "read",
      threadId: peerId,
      requestId,
    });
    expect(question.isFailure).toBe(false);
    expect(question.result).toEqual({ requestId, questions: [] });
    expect(question.encodedResult).toEqual(question.result);
    expect(commands).toEqual([]);
    for (const threadId of [callerId, peerId]) {
      if (threadId === peerId)
        shells.set(peerId, { ...shells.get(peerId)!, threadMessagesBlocked: false });
      const edit = yield* invoke("t3_queue", {
        action: "edit",
        threadId,
        queuedRunId: RunId.make("run:queued"),
        text: "Allowed edit",
        ...(threadId === callerId ? { basedOnUpdatedAt: DateTime.formatIso(observed) } : {}),
      });
      expect(edit.isFailure).toBe(false);
      expect(commands.at(-1)).toMatchObject({
        type: "queued-run.edit",
        senderThreadId: callerId,
        threadId,
        text: "Allowed edit",
      });
      if (threadId === callerId)
        expect(commands.at(-1)).toMatchObject({ basedOnUpdatedAt: observed });
      else expect(commands.at(-1)).not.toHaveProperty("basedOnUpdatedAt");
      expect(edit.encodedResult).toEqual(edit.result);
      const answer = yield* invoke("t3_pending_request", {
        action: "respond",
        threadId,
        requestId,
        answers: { q: ["Allowed answer"] },
      });
      expect(answer.isFailure).toBe(false);
      expect(commands.at(-1)).toMatchObject({
        type: "runtime-request.respond",
        senderThreadId: callerId,
        threadId,
        answers: { q: ["Allowed answer"] },
      });
      expect(answer.encodedResult).toEqual(answer.result);
    }
    const binding = {
      admissionId: "admission:test",
      bindingDigest: "a".repeat(64),
      threadId: callerId,
      requestId,
    };
    const answer = yield* invoke("t3_pending_request", {
      action: "respond",
      threadId: callerId,
      requestId,
      answers: { q: ["Allowed answer"] },
    }).pipe(Effect.provideService(LinkedQuestionAnswerCommand, binding));
    expect(answer.isFailure).toBe(false);
    expect(commands.at(-1)).toMatchObject({
      type: "runtime-request.respond",
      threadId: callerId,
      commandId: questionAnswerCommandId(binding),
    });
  }),
);

it.effect(
  "t3_queue promote_to_steer sends a bounded batch with its counts, and one message without queuedRunIds",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:batch-steer");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:batch-steer"),
        requestNamespace: "session:batch-steer",
        thread: { threadId, providerSessionId: "session:batch-steer", providerInstanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const shell = {
        ...v2PullRequestThread({
          id: threadId,
          projectId: ProjectId.make("project:batch-steer"),
          title: "Batch steer",
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          pullRequests: [],
          latestUserMessageAt: null,
          createdAt: "2026-10-04T00:00:00Z",
          updatedAt: "2026-10-04T00:00:00Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
        }),
        activeRunId: RunId.make("run:active"),
      };
      const projection = emptyProjection({
        type: "thread.created",
        id: EventId.make("fixture:batch-steer"),
        threadId,
        occurredAt: shell.createdAt,
        payload: { ...shell, lastVisitedAt: null } satisfies OrchestrationV2AppThread,
      });
      const commands: OrchestrationV2ServerCommand[] = [];
      const batches: unknown[] = [];
      const layer = Layer.mergeAll(
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        NodeCrypto.layer,
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: commands.length, storedEvents: [] };
            }),
          promoteQueuedBatch: (input) =>
            Effect.sync(() => {
              batches.push(input);
              return { sequence: 9, promotedCount: input.queuedRunIds.length, remainingCount: 1 };
            }),
        }),
      );
      const toolkit = yield* ThreadToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(layer)),
        ),
      );
      const call = (args: Parameters<typeof toolkit.handle<"t3_queue">>[1]) =>
        toolkit.handle("t3_queue", args).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)!),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(layer),
        );
      const first = RunId.make("run:queued-1");
      const second = RunId.make("run:queued-2");
      const target = RunId.make("run:active");
      const base = { action: "promote_to_steer", queuedRunId: first, targetRunId: target } as const;

      const batch = yield* call({ ...base, queuedRunIds: [first, second] });
      expect(batch.isFailure).toBe(false);
      expect(batch.result).toEqual({ sequence: 9, promotedCount: 2, remainingCount: 1 });
      expect(batch.encodedResult).toEqual(batch.result);
      expect(batches).toMatchObject([
        { threadId, targetRunId: target, queuedRunIds: [first, second] },
      ]);
      expect(commands).toEqual([]);

      const single = yield* call(base);
      expect(single.isFailure).toBe(false);
      expect(single.result).toEqual({ sequence: 1 });
      expect(single.encodedResult).toEqual({ sequence: 1 });
      expect(commands).toMatchObject([
        { type: "queued-message.promote-to-steer", queuedRunId: first, targetRunId: target },
      ]);

      const misordered = yield* call({ ...base, queuedRunIds: [second, first] });
      expect(misordered.isFailure).toBe(true);
      expect(misordered.result).toMatchObject({ code: "invalid_request" });
      expect(batches).toHaveLength(1);
      expect(commands).toHaveLength(1);
    }),
);

const makeControlToolkit = (
  configuration?: ThreadSelfConfiguration.ThreadSelfConfiguration["Service"],
  providers: ReadonlyArray<ServerProvider> = [],
) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:controls");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:controls"),
      requestNamespace: "session:controls",
      thread: { threadId, providerSessionId: "credential:controls", providerInstanceId },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const projection = (id: ThreadId) => {
      const thread = {
        ...v2PullRequestThread({
          id,
          projectId: ProjectId.make("project:controls"),
          title: "Controls",
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          pullRequests: [],
          latestUserMessageAt: null,
          createdAt: "2026-10-04T00:00:00Z",
          updatedAt: "2026-10-04T00:00:00Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
        }),
        activeRunId: RunId.make("run:controls"),
      };
      return emptyProjection({
        type: "thread.created",
        id: EventId.make(`fixture:${id}`),
        threadId: id,
        occurredAt: thread.createdAt,
        payload: { ...thread, lastVisitedAt: null } satisfies OrchestrationV2AppThread,
      });
    };
    const commands: OrchestrationV2ServerCommand[] = [];
    const settlements: Array<
      Parameters<ThreadManagement.ThreadManagementService["Service"]["closeThread"]>[0]
    > = [];
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(SettlementOrigins.SettlementOrigins)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
      configuration === undefined
        ? Layer.empty
        : Layer.succeed(ThreadSelfConfiguration.ThreadSelfConfiguration, configuration),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        // The shell carries the projection's identity, modes and active run.
        getThreadShell: (id) =>
          Effect.succeed({
            ...liveThreadShell(id, { activeRunId: RunId.make("run:controls") }),
            projectId: ProjectId.make("project:controls"),
            title: "Controls",
          }),
        getProjectThreadRecords: ({ threadId: id }) => Effect.succeed(projection(id)),
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            return { sequence: commands.length, storedEvents: [] };
          }),
        closeThread: (input) =>
          Effect.sync(() => {
            settlements.push(input);
            return input.byOwnAgent ? { settlesWhenTurnEnds: true as const } : { sequence: 10 };
          }),
      }),
    );
    const toolkit = yield* ThreadToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const invoke = <Name extends keyof typeof ThreadToolkit.tools>(
      name: Name,
      args: Parameters<typeof toolkit.handle<Name>>[1],
      caller = scope,
    ) =>
      toolkit.handle(name, args).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!),
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provide(dependencies),
      );
    return { scope, threadId, providerInstanceId, invoke, commands, settlements };
  });

it.effect(
  "configuration readback retains execution evidence and self changes require the safe tool",
  () =>
    Effect.gen(function* () {
      const evidence: ThreadConfigurationEvidence = {
        configurationRevision: 17,
        savedSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        executionPrecondition: {
          runId: RunId.make("run:controls"),
          attemptId: RunAttemptId.make("attempt:controls"),
          providerThreadId: ProviderThreadId.make("provider-thread:controls"),
          providerSessionId: ProviderSessionId.make("native-session:controls"),
          runtimeGeneration: "generation:controls",
        },
        currentExecution: {
          runId: RunId.make("run:controls"),
          attemptId: RunAttemptId.make("attempt:controls"),
          requestedSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "captured-model",
          },
          providerObservation: null,
          reasoningEffortObservation: "unavailable",
        },
      };
      const reads: Array<unknown> = [];
      let unavailable = false;
      const env = yield* makeControlToolkit({
        read: (threadId, scope) => {
          reads.push({ threadId, scope });
          return unavailable
            ? Effect.fail(
                new ThreadSelfConfiguration.ThreadSelfConfigurationError({
                  reason: "state_unavailable",
                }),
              )
            : Effect.succeed(evidence);
        },
        save: () => Effect.die("The configuration read must never save."),
        applyLiveServiceTier: () => Effect.die("The configuration read must never apply a tier."),
      });
      const read = yield* env.invoke("t3_thread_configure", {});
      expect(read.isFailure).toBe(false);
      expect(read.result).toEqual({
        threadId: env.threadId,
        modelSelection: evidence.savedSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMessagesBlocked: false,
        ...evidence,
      });
      expect(read.encodedResult).toEqual(read.result);
      expect(reads).toEqual([{ threadId: env.threadId, scope: env.scope }]);

      const selection = { instanceId: env.providerInstanceId, model: "next-model" };
      for (const args of [
        { modelSelection: selection },
        { threadId: env.threadId, modelSelection: selection },
      ]) {
        const denied = yield* env.invoke("t3_thread_configure", args);
        expect(denied.isFailure).toBe(true);
        expect(denied.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("t3_thread_self_configure"),
        });
      }
      expect(env.commands).toEqual([]);
      const peerId = ThreadId.make("thread:controls-peer");
      for (const modelSelection of [
        selection,
        { instanceId: ProviderInstanceId.make("claude"), model: "peer-model" },
      ]) {
        const result = yield* env.invoke("t3_thread_configure", {
          threadId: peerId,
          modelSelection,
        });
        expect(result.isFailure).toBe(false);
        expect(result.encodedResult).toEqual(result.result);
      }
      expect(env.commands).toEqual([
        {
          type: "thread.model-selection.set",
          commandId: expect.any(String),
          threadId: peerId,
          modelSelection: selection,
        },
        {
          type: "provider.switch",
          commandId: expect.any(String),
          threadId: peerId,
          modelSelection: { instanceId: "claude", model: "peer-model" },
        },
      ]);

      unavailable = true;
      const failed = yield* env.invoke("t3_thread_configure", {});
      expect(failed.isFailure).toBe(true);
      expect(failed.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("state_unavailable"),
      });
      expect(env.commands).toHaveLength(2);
    }),
);

it.effect("configuring another thread saves true and false text as booleans", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const env = yield* makeControlToolkit(undefined, [
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-15T00:00:00.000Z",
        models: [
          {
            slug: "gpt-5",
            name: "GPT-5",
            isCustom: false,
            capabilities: {
              optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
            },
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ]);
    const peerId = ThreadId.make("thread:controls-peer");
    const result = yield* env.invoke("t3_thread_configure", {
      threadId: peerId,
      modelSelection: { instanceId, model: "gpt-5", options: [{ id: "fastMode", value: "true" }] },
    });
    expect(result.isFailure).toBe(false);
    expect(env.commands).toEqual([
      {
        type: "thread.model-selection.set",
        commandId: expect.any(String),
        threadId: peerId,
        modelSelection: { instanceId, model: "gpt-5", options: [{ id: "fastMode", value: true }] },
      },
    ]);
  }),
);

it.effect(
  "configuration without the evidence service reads legacy fields without inventing execution evidence",
  () =>
    Effect.gen(function* () {
      const env = yield* makeControlToolkit();
      const result = yield* env.invoke("t3_thread_configure", {});
      expect(result.isFailure).toBe(false);
      expect(result.result).toEqual({
        threadId: env.threadId,
        modelSelection: { instanceId: env.providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMessagesBlocked: false,
      });
      expect(result.encodedResult).toEqual(result.result);
      expect(env.commands).toEqual([]);
    }),
);

it.effect("settlement forwards the authenticated self caller only for its own agent thread", () =>
  Effect.gen(function* () {
    const env = yield* makeControlToolkit();
    const own = yield* env.invoke("t3_thread_organize", { action: "settle" });
    expect(own.isFailure).toBe(false);
    expect(own.result).toEqual({ settlesWhenTurnEnds: true });
    expect(own.encodedResult).toEqual(own.result);
    expect(env.settlements).toEqual([
      {
        action: "settle",
        threadId: env.threadId,
        commandId: expect.any(String),
        byOwnAgent: true,
        selfSettlementCaller: {
          mcpCredentialId: "credential:controls",
          providerInstanceId: env.providerInstanceId,
        },
      },
    ]);
    const peerId = ThreadId.make("thread:controls-peer");
    const peer = yield* env.invoke("t3_thread_organize", { action: "settle", threadId: peerId });
    expect(peer.result).toEqual({ sequence: 10 });
    expect(env.settlements[1]).toEqual({
      action: "settle",
      threadId: peerId,
      commandId: expect.any(String),
      byOwnAgent: false,
    });
    const client = yield* env.invoke(
      "t3_thread_organize",
      { action: "settle", threadId: env.threadId },
      {
        ...env.scope,
        thread: undefined,
        client: { sessionId: "client:controls", label: "Controls", access: "full-access" },
      },
    );
    expect(client.result).toEqual({ sequence: 10 });
    expect(env.settlements[2]).toEqual({
      action: "settle",
      threadId: env.threadId,
      commandId: expect.any(String),
      byOwnAgent: false,
    });
    expect(env.commands).toEqual([]);
  }),
);

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    ThreadHandlers.queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text, updatedAt: DateTime.makeUnsafe(1) }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(ThreadHandlers.normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({
    "0": "Allow",
  });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    ThreadHandlers.normalizeAnswerKeys(
      { [JSON.stringify(withQuotes)]: "Yes" },
      new Set([withQuotes]),
    ),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(
    ThreadHandlers.normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes])),
  ).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(ThreadHandlers.normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});
