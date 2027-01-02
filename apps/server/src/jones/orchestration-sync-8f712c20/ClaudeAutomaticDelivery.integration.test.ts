// Jones Claude automatic-delivery suite, retained from the retired upstream
// `orchestration-v2/ClaudeAutomaticDelivery.integration.test.ts` (deleted upstream in aa63ac3d70,
// which kept three of its cases as stories). Jones extends it with unread-steer restoration, effort
// and rename delivery to a running query, and cancel-command continuation coverage.
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  CLAUDE_PROVIDER,
  ClaudeAgentSdkQueryRunnerError,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const sessionId = "automatic-delivery-session";
const settings = Schema.decodeSync(ClaudeSettings)({});
const refusal =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const statusIds = ["status-1", "status-2", "status-3", "status-4"];
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};

function frame(value: unknown): SDKMessage {
  return value as SDKMessage;
}

const batch = frame({
  type: "assistant",
  uuid: "batch",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    id: "tool-batch",
    role: "assistant",
    type: "message",
    model: modelSelection.model,
    content: [
      { type: "tool_use", id: "build", name: "Bash", input: { command: "make" } },
      ...statusIds.map((id) => ({
        type: "tool_use",
        id,
        name: "mcp__t3-code__task_status",
        input: { taskId: id },
      })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

const toolResult = (id: string, cancelled: boolean) =>
  frame({
    type: "user",
    uuid: `result-${id}`,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: cancelled,
          content: cancelled ? refusal : id === "build" ? "build OK" : "Task completed normally",
        },
      ],
    },
    ...(cancelled ? { tool_result_meta: [{ id, non_execution_kind: "cancelled" }] } : {}),
  });

const result = (uuid: string, aborted: boolean) =>
  frame({
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: aborted ? "aborted_tools" : "completed",
    permission_denials: [],
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  });

// Finish the synthetic active turn while its event consumer can still commit terminal evidence.
const completeActiveTurn = Effect.fnUntraced(function* (
  threadId: ThreadId,
  messages: Queue.Queue<SDKMessage, Cause.Done>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* orchestrator.acquireDomainEvents;
  const completed = yield* events.pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === threadId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );
  yield* Queue.offer(messages, result("completed", false));
  yield* Fiber.join(completed);
});

const deliveries = [
  "child completion",
  "discarded child completion",
  "unconfirmed child completion",
  "scheduled message",
  "user steering",
  "promoted queued message",
] as const;

it.effect.each(deliveries)(
  "delivers %s without Claude cancelling the pending tool calls in its batch",
  (delivery) =>
    Effect.gen(function* () {
      const discardedWake = delivery === "discarded child completion";
      const unconfirmedWake = delivery === "unconfirmed child completion";
      const childWake = delivery === "child completion" || discardedWake || unconfirmedWake;
      const cwd = yield* checkpointWorkspace("claude-automatic-delivery");
      const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
      const offers: SDKUserMessage[] = [];
      const nativeQueue: SDKUserMessage[] = [];
      // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- The fake SDK interrupts its batch independently of the test fiber.
      const batchAbort = new AbortController();
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: modelSelection.instanceId,
        settings,
        environment: {},
        attachmentsDir: cwd,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed(sessionId),
          open: () =>
            Effect.succeed({
              hasListeningServer: Effect.succeed(false),
              messages: Stream.fromQueue(sdkMessages),
              offer: (message) =>
                Effect.sync(() => {
                  offers.push(message);
                  nativeQueue.push(message);
                  // Claude Code 2.1.289 aborts on now-priority commands even while Bash blocks reads.
                  if (nativeQueue.some((command) => command.priority === "now")) {
                    batchAbort.abort({ kind: "interrupt" });
                  }
                }),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die("unexpected MCP resource read"),
              callMcpTool: () => Effect.die("unexpected MCP tool call"),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: Effect.die("unexpected permission rules read"),
              stopTask: () => Effect.void,
              interrupt: Effect.die("automatic delivery must never interrupt"),
              close: Queue.end(sdkMessages).pipe(Effect.asVoid),
              // No owned process exists; the fixture session ends with its close.
              termination: Effect.void,
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:automatic-delivery");
        const projectId = ProjectId.make("project:automatic-delivery");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: "Automatic delivery",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("first"),
          text: "Build and check all four tasks.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const pending = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.nativeItemRef?.nativeId === "status-4",
        );
        yield* Queue.offer(sdkMessages, batch);
        yield* Fiber.join(pending);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(before.turnItems.filter((item) => item.status === "running").length, 5);
        const parent = before.runs[0]!;
        if (parent.rootNodeId === null) return yield* Effect.die("parent has no root node");
        const messageId = MessageId.make("automatic-notice");
        if (childWake) {
          const taskId = NodeId.make("completed-child");
          const now = yield* DateTime.now;
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              {
                id: EventId.make("cohort"),
                type: "run.updated",
                threadId,
                runId: parent.id,
                occurredAt: now,
                payload: {
                  ...parent,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: { generation: 1, messageId, taskIds: [taskId] },
                  },
                },
              },
              {
                id: EventId.make("child"),
                type: "subagent.updated",
                threadId,
                runId: parent.id,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId,
                  runId: parent.id,
                  parentNodeId: parent.rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: ClaudeAdapter.CLAUDE_PROVIDER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Background work",
                  title: "Child",
                  model: null,
                  completionWake: "always",
                  completionDelivery: { state: "claimed", observedByRunId: null },
                  status: "completed",
                  result: "done",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          const command = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("completion"),
            threadId,
            messageId,
            text: "Child completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" as const },
            createdBy: "agent" as const,
            creationSource: "server" as const,
            delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
          };
          yield* orchestrator.dispatch(command);
          yield* orchestrator.dispatch(command);
          yield* orchestrator.recoverDelegatedTasks;
        } else if (delivery === "scheduled message") {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make("scheduled-run"),
            threadId,
            messageId,
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:status-check"),
            text: "Check the four tasks.",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
        } else if (delivery === "user steering") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId,
            text: "Change direction now.",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: parent.id },
            createdBy: "user",
            creationSource: "web",
          });
        } else {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue"),
            threadId,
            messageId,
            text: "Change direction now.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote"),
            threadId,
            queuedRunId: queuedRun.id,
            targetRunId: parent.id,
          });
          const promoted = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(promoted.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
          assert.equal(
            promoted.messages.find((message) => message.id === messageId)?.runId,
            parent.id,
          );
          const steer = promoted.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          );
          assert.ok(steer?.type === "user_message");
          assert.equal(steer.inputIntent, "promoted_queued_to_steer");
        }
        yield* worker.drain();
        const queuesBehindActiveTurn = delivery === "scheduled message";
        assert.equal(batchAbort.signal.aborted, false);
        assert.lengthOf(offers, queuesBehindActiveTurn ? 1 : 2);
        if (!queuesBehindActiveTurn) assert.equal(offers[1]?.priority, "next");
        if (childWake) {
          const offered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(offered.subagents[0]?.completionDelivery?.state, "claimed");
          assert.equal(offered.runs[0]?.delegatedCompletion?.delivery?.messageId, messageId);
        }
        if (unconfirmedWake) {
          const uncertain = yield* watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.title === "Delegated result delivery not confirmed",
          );
          const ended = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parent.id &&
              event.payload.status === "failed",
          );
          yield* Queue.end(sdkMessages);
          yield* Fiber.join(ended);
          yield* worker.drain();
          yield* Fiber.join(uncertain);
          yield* orchestrator.recoverDelegatedTasks;
          yield* worker.drain();
          const stopped = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(stopped.subagents[0]?.completionDelivery?.state, "claimed");
          assert.equal(stopped.subagents[0]?.result, "done");
          assert.isNull(stopped.runs[0]?.delegatedCompletion?.delivery);
          assert.lengthOf(stopped.runs, 1);
          assert.lengthOf(offers, 2);
          return;
        }
        const finished = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parent.id &&
            event.payload.status === "completed",
        );
        if (childWake) {
          yield* Queue.offer(
            sdkMessages,
            frame({
              type: "command_lifecycle",
              command_uuid: "foreign-offer",
              state: "started",
              uuid: "foreign-started",
              session_id: sessionId,
            }),
          );
        }
        yield* Queue.offer(sdkMessages, toolResult("build", false));
        for (const id of statusIds)
          yield* Queue.offer(sdkMessages, toolResult(id, batchAbort.signal.aborted));
        if (discardedWake) {
          yield* Queue.offer(
            sdkMessages,
            frame({
              type: "command_lifecycle",
              command_uuid: offers[1]!.uuid,
              state: "discarded",
              uuid: "discarded-wake",
              session_id: sessionId,
            }),
          );
        }
        const redelivered = discardedWake
          ? yield* watch(
              (event) => event.type === "run.created" && event.payload.userMessageId === messageId,
            )
          : undefined;
        yield* Queue.offer(
          sdkMessages,
          delivery === "child completion"
            ? frame({ ...result("completed", false), user_message_uuid: offers[1]!.uuid })
            : result("completed", false),
        );
        yield* Fiber.join(finished);
        yield* worker.drain();
        if (redelivered !== undefined) {
          yield* Fiber.join(redelivered);
          yield* worker.drain();
        }
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        if (queuesBehindActiveTurn) {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          const noticeFinished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === queued.id &&
              event.payload.status === "completed",
          );
          yield* Queue.offer(sdkMessages, result("notice-completed", false));
          yield* Fiber.join(noticeFinished);
          yield* worker.drain();
        }
        if (discardedWake) {
          const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === messageId,
          );
          assert.exists(wake);
          const wakeFinished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === wake!.id &&
              event.payload.status === "completed",
          );
          yield* Queue.offer(sdkMessages, result("recovered-wake", false));
          yield* Fiber.join(wakeFinished);
          yield* worker.drain();
        }
        const after = yield* orchestrator.getThreadProjection(threadId);
        const reads = after.turnItems.filter((item) =>
          statusIds.includes(item.nativeItemRef?.nativeId ?? ""),
        );
        assert.equal(reads.length, 4);
        for (const read of reads) {
          assert.equal(read.status, "completed");
          assert.equal(read.toolNonExecutionKind, undefined);
          assert.equal(read.type === "dynamic_tool" && read.output === refusal, false);
        }
        assert.lengthOf(offers, discardedWake ? 3 : 2);
        assert.equal(offers.filter((offer) => offer.priority === "now").length, 0);
        if (delivery === "child completion") {
          assert.lengthOf(after.runs, 1);
          assert.deepEqual(
            after.messages
              .filter((message) => message.id === messageId)
              .map((message) => message.runId),
            [parent.id],
          );
          assert.equal(after.subagents[0]?.completionDelivery?.state, "delivered");
        } else if (discardedWake) {
          assert.lengthOf(after.runs, 2);
          const wake = after.runs.find((run) => run.userMessageId === messageId);
          assert.equal(wake?.status, "completed");
          assert.equal(after.subagents[0]?.completionDelivery?.state, "delivered");
        } else if (queuesBehindActiveTurn) {
          assert.lengthOf(after.runs, 2);
          assert.equal(
            after.messages.filter((message) => message.scheduledTaskId !== undefined).length,
            1,
          );
        }
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(offers.length, discardedWake ? 3 : 2);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistryAndServices(
            { name: "claude-automatic-delivery" },
            ProviderAdapterRegistry.layerSingle(adapter),
            {
              runEffectWorker: false,
              runContinuationWorker: discardedWake || unconfirmedWake,
              // A scheduled run sends through the real thread service.
              useProductionThreadManagement: delivery === "scheduled message",
            },
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerIdAllocatorWithRandom, McpProviderSessions.layer).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("applies an effort change to the running Claude query without waiting for a turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-live-effort");
    const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
    const flagSettings: unknown[] = [];
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            hasListeningServer: Effect.succeed(false),
            messages: Stream.fromQueue(sdkMessages),
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: (flags) =>
              Effect.sync(() => {
                flagSettings.push(flags);
              }),
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.die("an effort change must not interrupt the turn"),
            close: Queue.end(sdkMessages).pipe(Effect.asVoid),
            // No owned process exists; the fixture session ends with its close.
            termination: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:live-effort");
      const high = { ...modelSelection, options: [{ id: "effort", value: "high" }] };
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:live-effort"),
        title: "Live effort",
        modelSelection: high,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("first"),
        text: "Keep working.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.deepEqual(flagSettings, []);

      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("medium"),
        threadId,
        modelSelection: { ...modelSelection, options: [{ id: "effort", value: "medium" }] },
      });
      yield* worker.drain();

      assert.deepEqual(flagSettings, [{ effortLevel: "medium", fastMode: null, ultracode: null }]);
      yield* completeActiveTurn(threadId, sdkMessages);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-live-effort" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerIdAllocatorWithRandom,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

const renamedClaudeSessionTitles = (options: { readonly renameDuringStartup: boolean }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-live-rename");
    const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
    const renames: string[] = [];
    const startupEntered = yield* Deferred.make<void>();
    const startupReleased = yield* Deferred.make<void>();
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            hasListeningServer: Effect.succeed(false),
            messages: Stream.fromQueue(sdkMessages),
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            renameSession: (title) =>
              Effect.sync(() => {
                renames.push(title);
              }),
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.die("a rename must not interrupt the turn"),
            close: Queue.end(sdkMessages).pipe(Effect.asVoid),
            // No owned process exists; the fixture session ends with its close.
            termination: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:live-rename");
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:live-rename"),
        title: "Seed title",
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
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("first"),
        text: "Keep working.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const rename = orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "Renamed title",
      });
      if (options.renameDuringStartup) {
        const starting = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(startupEntered);
        yield* rename;
        yield* Deferred.succeed(startupReleased, undefined);
        yield* Fiber.join(starting);
        yield* Fiber.join(running);
      } else {
        yield* worker.drain();
        yield* Fiber.join(running);
        assert.deepEqual(renames, []);
        yield* rename;
      }
      yield* worker.drain();
      yield* completeActiveTurn(threadId, sdkMessages);
      return renames;
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-live-rename" },
          ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              options.renameDuringStartup
                ? Deferred.succeed(startupEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(startupReleased)),
                    Effect.andThen(adapter.openSession(input)),
                  )
                : adapter.openSession(input),
          }),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerIdAllocatorWithRandom,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

it.effect("renames the running Claude session when the thread is renamed mid-turn", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* renamedClaudeSessionTitles({ renameDuringStartup: false }), [
      "Renamed title",
    ]);
  }),
);

it.effect("renames the Claude session when the thread is renamed while it starts", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* renamedClaudeSessionTitles({ renameDuringStartup: true }), [
      "Renamed title",
    ]);
  }),
);

const backgroundTaskStarted = (taskId: string) =>
  frame({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: `tool-${taskId}`,
    description: "Background build",
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: `started-${taskId}`,
    session_id: sessionId,
  });

const backgroundTaskNotification = (taskId: string) =>
  frame({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: `tool-${taskId}`,
    status: "completed",
    output_file: `/tmp/claude-replay/tasks/${taskId}.output`,
    summary: `Background build ${taskId} completed`,
    uuid: `notification-${taskId}`,
    session_id: sessionId,
  });

const wakeAssistant = (uuid: string) =>
  frame({
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      id: `msg-${uuid}`,
      role: "assistant",
      type: "message",
      model: modelSelection.model,
      content: [{ type: "text", text: `Background build finished (${uuid}).` }],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const cancelCommands = ["queued-run.cancel", "thread.stop", "run.interrupt"] as const;
const laterWakeAfterCancellation = (cancel: (typeof cancelCommands)[number]) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-cancelled-continuation");
    let sdkMessages: Queue.Queue<SDKMessage, Cause.Done>;
    const firstRetired = yield* Deferred.make<void>();
    const processed = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
    const offerAndWait = Effect.fnUntraced(function* (message: SDKMessage) {
      const done = yield* Deferred.make<void>();
      processed.set(message, done);
      yield* Queue.offer(sdkMessages, message);
      yield* Deferred.await(done);
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const continuations: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
    const services =
      yield* Effect.context<Effect.Services<ReturnType<typeof ClaudeAdapter.makeClaudeAdapter>>>();
    const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem,
          path,
          random,
          idAllocator,
          continuationRequests: {
            offer: (request) =>
              Effect.gen(function* () {
                continuations.push(request);
                const retire = request.onRunEndedWithoutStarting;
                yield* requests.offer(
                  continuations.length === 1 && retire !== undefined
                    ? {
                        ...request,
                        onRunEndedWithoutStarting: () =>
                          retire().pipe(
                            Effect.andThen(Deferred.succeed(firstRetired, undefined)),
                            Effect.asVoid,
                          ),
                      }
                    : request,
                );
              }),
          },
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: () =>
              Effect.gen(function* () {
                const messages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                sdkMessages = messages;
                return {
                  // Resolve each frame's Deferred once the adapter pulls the next one.
                  hasListeningServer: Effect.succeed(false),
                  messages: Stream.fromQueue(messages).pipe(
                    Stream.flatMap((message) =>
                      Stream.make(message).pipe(
                        Stream.concat(
                          Stream.fromEffect(
                            Effect.suspend(() => {
                              const done = processed.get(message);
                              return done === undefined
                                ? Effect.void
                                : Deferred.succeed(done, undefined);
                            }),
                          ).pipe(Stream.drain),
                        ),
                      ),
                    ),
                  ),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP sign-in"),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.end(messages).pipe(Effect.asVoid),
                  // No owned process exists; the fixture session ends with its close.
                  termination: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        }).pipe(Effect.provideContext(services));
        return [adapter];
      }),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:cancelled-continuation");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const runUpdated = (messageId: string, status: string) =>
        watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === messageId &&
            event.payload.status === status,
        );
      // A user turn that leaves a background task running when it ends.
      const userTurnWithBackgroundTask = Effect.fnUntraced(function* (id: string, taskId: string) {
        const running = yield* runUpdated(id, "running");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: "Run the build in the background.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const waiting = yield* runUpdated(id, "completed");
        yield* Queue.offer(sdkMessages, backgroundTaskStarted(taskId));
        yield* Queue.offer(sdkMessages, result(`result-${id}`, false));
        yield* Fiber.join(waiting);
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:cancelled-continuation"),
        title: "Cancelled continuation",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });

      // The first run is still finalizing when its background task wakes Claude.
      yield* userTurnWithBackgroundTask("first", "build-1");
      const queued = yield* watch(
        (event) => event.type === "run.created" && event.payload.status === "queued",
      );
      yield* offerAndWait(backgroundTaskNotification("build-1"));
      yield* offerAndWait(wakeAssistant("wake-1"));
      yield* Fiber.join(queued);
      assert.lengthOf(continuations, 1);
      const queuedProjection = yield* orchestrator.getThreadProjection(threadId);
      const continuationRun = queuedProjection.runs.find((run) => run.status === "queued");
      assert.ok(continuationRun !== undefined);
      yield* orchestrator.dispatch(
        cancel === "queued-run.cancel"
          ? {
              type: cancel,
              commandId: CommandId.make("cancel"),
              threadId,
              runId: continuationRun.id,
            }
          : cancel === "run.interrupt"
            ? {
                type: cancel,
                commandId: CommandId.make("interrupt"),
                threadId,
                runId: queuedProjection.runs.find((run) => run.userMessageId === "first")!.id,
                holdQueue: true,
              }
            : { type: cancel, commandId: CommandId.make("stop"), threadId },
      );
      yield* offerAndWait(result("wake-1-result", false));
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      const idle = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(idle.runs.find((run) => run.id === continuationRun.id)?.status, "cancelled");
      assert.isFalse(idle.runs.some((run) => run.status === "queued"));

      yield* Deferred.await(firstRetired);
      yield* userTurnWithBackgroundTask("second", "build-2");
      yield* worker.drain();
      // The second user run has completed, so this continuation starts without queueing.
      const isContinuationRun = (event: OrchestrationV2DomainEvent, type: string, status: string) =>
        (event.type === "run.created" || event.type === "run.updated") &&
        event.type === type &&
        event.payload.status === status &&
        event.payload.userMessageId !== MessageId.make("first") &&
        event.payload.userMessageId !== MessageId.make("second");
      const secondCreated = yield* watch((event) =>
        isContinuationRun(event, "run.created", "starting"),
      );
      const secondRunning = yield* watch((event) =>
        isContinuationRun(event, "run.updated", "running"),
      );
      yield* offerAndWait(backgroundTaskNotification("build-2"));
      yield* offerAndWait(wakeAssistant("wake-2"));
      assert.lengthOf(
        continuations,
        2,
        "the wake after a cancelled queued continuation must offer a new continuation",
      );
      yield* Fiber.join(secondCreated);
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      const secondContinuation = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      );
      assert.ok(secondContinuation !== undefined);
      const secondWaiting = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === secondContinuation.id &&
          event.payload.status === "completed",
      );
      yield* offerAndWait(result("wake-2-result", false));
      yield* Fiber.join(secondWaiting);
      yield* worker.drain();
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        settled.runs.find((run) => run.id === secondContinuation.id)?.status,
        "completed",
      );
      assert.deepEqual(
        settled.turnItems.flatMap((item) =>
          item.runId === secondContinuation.id && item.type === "assistant_message"
            ? [item.text]
            : [],
        ),
        ["Background build finished (wake-2)."],
        "the continuation must carry only its own wake's output",
      );
      assert.lengthOf(continuations, 2, "two wakes must offer exactly two continuations");
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-cancelled-continuation" },
          registry,
          { runEffectWorker: false, runContinuationWorker: true },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(layerIdAllocatorWithRandom, McpProviderSessions.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

it.effect.each(cancelCommands)(
  "offers a continuation for a later wake after %s cancels a queued continuation",
  laterWakeAfterCancellation,
);

// Decline the combined offer before dispatch. Claude handles both later
// singles, but the second notice is lost between emission and persistence.
function declineBatchAndLoseSecondNotice(
  adapter: ProviderAdapter.ProviderAdapterShape,
): ProviderAdapter.ProviderAdapterShape {
  return {
    ...adapter,
    openSession: (input) =>
      adapter.openSession(input).pipe(
        Effect.map((session): ProviderAdapter.ProviderAdapterSessionRuntime => ({
          ...session,
          events: session.events.pipe(
            Stream.filter(
              (event) =>
                event.type !== "turn_item.updated" ||
                event.turnItem.type !== "system_notice" ||
                !event.turnItem.message.includes("Message steer-tail"),
            ),
          ),
          steerTurn: (turn) =>
            turn.message.text.includes("Message steer\n") &&
            turn.message.text.includes("Message steer-tail")
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver: CLAUDE_PROVIDER,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  }),
                )
              : session.steerTurn(turn),
        })),
      ),
  };
}

// A steer Claude never read runs as the next turn, between the messages sent before and after
// it, even when they share a millisecond and the later one picks another model.
it.effect.each([
  "Claude cancels it twice",
  "Claude cancels it before the process exits",
  "the Claude process exits",
  "the server restarts",
  "the server restarts before a steer claim",
  "the server restarts before a lone steer claim",
  "the server restarts after mixed batch and single promotions",
  "the server restarts and batch restoration cannot write the second member",
  "the server restarts before a batch claim",
  "the server restarts before a reordered single promotion is claimed",
  "the server restarts after an inherited single promotion and a new saved model",
  "Claude discards a batch offer",
  "Claude discards a batch and a later promoted single",
  "Claude discards mixed promotions and the older batch write fails",
  "a late draft cancellation arrives while the older batch restore is blocked",
  "Claude exits with an unconfirmed batch offer",
  "Claude warns about the batch before the server restarts",
  "Claude warns separately after a declined batch is promoted as singles",
  "the server restarts after a promoted single loses its queue predecessor",
  "the server restarts twice before either promotion is claimed",
  "Claude cancels it and the user stops",
] as const)("handles an unread steer when %s", (outcome) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-unread-steer");
    const threadId = ThreadId.make("thread:unread-steer");
    const steerId = MessageId.make("steer");
    const rePromote = outcome === "the server restarts twice before either promotion is claimed";
    const lostPredecessor =
      outcome === "the server restarts after a promoted single loses its queue predecessor";
    const inheritedSingle =
      outcome === "the server restarts after an inherited single promotion and a new saved model";
    const newer = { ...modelSelection, model: "claude-opus-4-1" };
    const lateDraftCancellation =
      outcome === "a late draft cancellation arrives while the older batch restore is blocked";
    const blockedLiveBatch =
      outcome === "Claude discards mixed promotions and the older batch write fails" ||
      lateDraftCancellation;
    const discardedMixed =
      outcome === "Claude discards a batch and a later promoted single" || blockedLiveBatch;
    const discardedBatch = outcome === "Claude discards a batch offer" || discardedMixed;
    const unknownBatch = outcome === "Claude exits with an unconfirmed batch offer";
    const warnedBatch = outcome === "Claude warns about the batch before the server restarts";
    const splitBatch =
      outcome === "Claude warns separately after a declined batch is promoted as singles";
    const reorderSingle =
      outcome === "the server restarts before a reordered single promotion is claimed" ||
      lostPredecessor;
    const reorderedSingle = reorderSingle || inheritedSingle;
    const loneSteer = outcome === "the server restarts before a lone steer claim" || rePromote;
    const unclaimedSingle =
      outcome === "the server restarts before a steer claim" || loneSteer || reorderedSingle;
    const mixedPromotions =
      outcome === "the server restarts after mixed batch and single promotions";
    const blockedBatchTail =
      outcome === "the server restarts and batch restoration cannot write the second member";
    const unclaimedBatch =
      outcome === "the server restarts before a batch claim" || mixedPromotions || blockedBatchTail;
    const restartSnapshot =
      outcome === "the server restarts" ||
      unclaimedSingle ||
      unclaimedBatch ||
      warnedBatch ||
      splitBatch
        ? (yield* Path.Path).join(
            yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
              prefix: "claude-unread-steer-restart-",
            }),
            "restart.sqlite",
          )
        : undefined;
    const queued = (projection: OrchestrationV2ThreadProjection) =>
      projection.runs
        .filter((run) => run.status === "queued")
        .toSorted(
          (left, right) =>
            (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
        );
    const queueOrder = (projection: OrchestrationV2ThreadProjection) =>
      queued(projection).map((run) => [run.userMessageId, run.queueHeld === true]);
    let sdkMessages: Queue.Queue<SDKMessage, Cause.Done>;
    const offers: SDKUserMessage[] = [];
    // Jones: upstream hands a resume whose Claude home lacks the conversation to a fresh session,
    // so this home saves the fixture session's conversation, as upstream's savedClaudeHome does.
    const homeFiles = yield* FileSystem.FileSystem;
    const claudeHome = yield* homeFiles.makeTempDirectoryScoped({
      prefix: "claude-unread-steer-home-",
    });
    const claudeProject = (yield* Path.Path).join(claudeHome, "projects", "-workspace");
    yield* homeFiles.makeDirectory(claudeProject, { recursive: true });
    yield* homeFiles.writeFileString(
      (yield* Path.Path).join(claudeProject, `${sessionId}.jsonl`),
      `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${sessionId}"}\n`,
    );
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: modelSelection.instanceId,
      settings,
      environment: { CLAUDE_CONFIG_DIR: claudeHome },
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.gen(function* () {
            const messages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
            sdkMessages = messages;
            return {
              hasListeningServer: Effect.succeed(false),
              messages: Stream.fromQueue(messages),
              offer: (message) => Effect.sync(() => void offers.push(message)),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die("unexpected MCP resource read"),
              callMcpTool: () => Effect.die("unexpected MCP tool call"),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: Effect.die("unexpected permission rules read"),
              stopTask: () => Effect.void,
              interrupt: Queue.shutdown(messages),
              close: Queue.end(messages).pipe(Effect.asVoid),
              // The fixture has no child process to join, only a reader to drain.
              termination: Effect.void,
            };
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.acquireDomainEvents.pipe(
          Effect.flatMap((events) =>
            events.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            ),
          ),
        );
      const settled = (runId: RunId, status: "completed") =>
        watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === status,
        );
      const pending = (messageId = steerId) =>
        watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === messageId &&
            event.payload.status === "pending",
        );
      const answer = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            ...(result(`result-${offer.uuid}`, false) as object),
            user_message_uuid: offer.uuid,
          }),
        );
      const cancel = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            type: "command_lifecycle",
            command_uuid: offer.uuid,
            state: "cancelled",
            uuid: `cancelled-${offer.uuid}`,
            session_id: sessionId,
          }),
        );
      const offeredText = (offer: SDKUserMessage | undefined) =>
        JSON.stringify(offer?.message.content ?? null);
      const queuedOrder = Effect.map(orchestrator.getThreadProjection(threadId), queueOrder);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:unread-steer"),
        title: "Unread steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const send = (
        id: string,
        dispatchMode:
          | { readonly type: "start_immediately" | "queue_after_active" }
          | { readonly type: "steer_active"; readonly targetRunId: RunId },
        model?: string,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: `Message ${id}`,
          attachments: [],
          ...(model === undefined ? {} : { modelSelection: { ...modelSelection, model } }),
          dispatchMode,
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("first", { type: "start_immediately" });
      yield* worker.drain();
      yield* Fiber.join(running);
      const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const batch = unclaimedBatch || discardedBatch || unknownBatch || warnedBatch || splitBatch;
      if (!batch && !loneSteer && !reorderedSingle)
        yield* send("before", { type: "queue_after_active" });
      if (batch) {
        yield* send("steer", { type: "queue_after_active" });
        yield* send("steer-tail", { type: "queue_after_active" });
        const beforeReorder = queued(yield* orchestrator.getThreadProjection(threadId));
        if (unclaimedBatch)
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make("reorder-batch"),
            threadId,
            runId: beforeReorder[1]!.id,
            beforeRunId: beforeReorder[0]!.id,
          });
        const batchProjection = yield* orchestrator.getThreadProjection(threadId);
        const queuedMembers = queued(batchProjection).filter(
          (run) => run.userMessageId === steerId || run.userMessageId === "steer-tail",
        );
        assert.lengthOf(queuedMembers, 2);
        // Promotion itself marks the head pending. The adapter's identical update is a no-op.
        const unread = yield* pending(queuedMembers[0]!.userMessageId);
        yield* orchestrator.dispatch({
          type: "queued-message.promote-batch-to-steer",
          commandId: CommandId.make("promote-batch"),
          threadId,
          targetRunId: parent.id,
          items: queuedMembers.map((run) => ({
            queuedRunId: run.id,
            messageId: run.userMessageId,
            messageUpdatedAt: DateTime.formatIso(
              batchProjection.messages.find((message) => message.id === run.userMessageId)!
                .updatedAt,
            ),
          })),
        });
        yield* Fiber.join(unread);
        if (warnedBatch || splitBatch) {
          yield* worker.drain();
          if (splitBatch) {
            const restored = queued(yield* orchestrator.getThreadProjection(threadId));
            assert.deepEqual(
              restored.map((run) => String(run.userMessageId)),
              ["steer", "steer-tail"],
            );
            for (const run of restored) {
              yield* orchestrator.dispatch({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(`promote-${run.userMessageId}`),
                threadId,
                targetRunId: parent.id,
                queuedRunId: run.id,
              });
              yield* worker.drain();
            }
          }
          assert.lengthOf(offers, splitBatch ? 3 : 2);
          const sql = yield* SqlClient.SqlClient;
          // Fail the uncertainty save so Claude emits its own warning. Keep
          // live recovery from repairing the missing update before the snapshot.
          yield* sql`CREATE TEMP TRIGGER reject_uncertainty BEFORE INSERT ON jones_discarded_steer_batches
            BEGIN SELECT RAISE(ABORT, 'failed uncertainty save'); END`;
          if (splitBatch) {
            yield* sql`CREATE TEMP TRIGGER reject_tail BEFORE INSERT ON orchestration_v2_projection_turn_items
              WHEN NEW.type = 'system_notice' AND instr(json_extract(NEW.payload_json, '$.message'), 'Message steer-tail') > 0
              BEGIN SELECT RAISE(ABORT, 'interrupted notice'); END`;
          } else
            yield* sql`CREATE TEMP TRIGGER reject_tail BEFORE INSERT ON orchestration_v2_projection_turn_items
            WHEN NEW.status = 'cancelled' AND json_extract(NEW.payload_json, '$.messageId') = 'steer-tail'
            BEGIN SELECT RAISE(ABORT, 'interrupted recovery'); END`;
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-batch"),
            threadId,
            runId: parent.id,
            holdQueue: true,
          });
          const stopping = yield* worker.drain().pipe(Effect.forkScoped);
          // The dropped adapter notice also leaves Stop waiting for its receipt.
          yield* TestClock.adjust(splitBatch ? "30 seconds" : "3 seconds");
          yield* Fiber.join(stopping);
          const stopped = yield* orchestrator.getThreadProjection(threadId);
          const warning = stopped.turnItems.find(
            (item) =>
              item.type === "system_notice" &&
              item.nativeItemRef?.driver === CLAUDE_PROVIDER &&
              item.title === "Steer delivery not confirmed",
          );
          assert.isTrue(
            warning?.type === "system_notice" &&
              warning.message.includes(splitBatch ? "Message steer" : "Message steer\n") &&
              warning.message.includes("Message steer-tail") === !splitBatch,
          );
          assert.equal(
            stopped.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === "steer-tail",
            )?.status,
            splitBatch ? "cancelled" : "completed",
          );
          yield* sql`VACUUM INTO ${restartSnapshot!}`;
          return;
        }
        if (discardedBatch || unknownBatch) {
          const thirdId = MessageId.make("third");
          const thirdUnread = discardedMixed ? yield* pending(thirdId) : undefined;
          if (discardedMixed) {
            yield* send("third", { type: "queue_after_active" });
            const [third] = queued(yield* orchestrator.getThreadProjection(threadId));
            yield* orchestrator.dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("promote-discarded-third"),
              threadId,
              queuedRunId: third!.id,
              targetRunId: parent.id,
            });
            yield* send("after", { type: "queue_after_active" });
          }
          yield* worker.drain();
          if (thirdUnread !== undefined) yield* Fiber.join(thirdUnread);
          assert.lengthOf(offers, discardedMixed ? 3 : 2);
          assert.include(offeredText(offers[1]), "Message steer");
          assert.include(offeredText(offers[1]), "Message steer-tail");
          if (discardedBatch) {
            const ended = yield* settled(parent.id, "completed");
            const restored = blockedLiveBatch
              ? undefined
              : yield* watch(
                  (event) =>
                    event.type === "run.created" && event.payload.userMessageId === steerId,
                );
            const restoredThird = discardedMixed
              ? yield* watch(
                  (event) =>
                    event.type === "run.created" && event.payload.userMessageId === thirdId,
                )
              : undefined;
            const sql = yield* SqlClient.SqlClient;
            if (blockedLiveBatch) {
              yield* sql`CREATE TRIGGER reject_older_steer_restore
                BEFORE INSERT ON orchestration_v2_projection_runs
                WHEN NEW.status = 'queued'
                  AND json_extract(NEW.payload_json, '$.userMessageId') = 'steer-tail'
                BEGIN SELECT RAISE(ABORT, 'fixture blocked older steer restore'); END`;
            }
            yield* answer(offers[0]!);
            yield* Queue.offer(
              sdkMessages,
              frame({
                type: "command_lifecycle",
                command_uuid: offers[1]!.uuid,
                state: "discarded",
                uuid: "discarded-batch",
                session_id: sessionId,
              }),
            );
            if (discardedMixed) {
              assert.include(offeredText(offers[2]), "Message third");
              yield* Queue.offer(
                sdkMessages,
                frame({
                  type: "command_lifecycle",
                  command_uuid: offers[2]!.uuid,
                  state: "discarded",
                  uuid: "discarded-third",
                  session_id: sessionId,
                }),
              );
            }
            yield* Fiber.join(ended);
            yield* worker.drain();
            if (restoredThird !== undefined) yield* Fiber.join(restoredThird);
            if (blockedLiveBatch) {
              const resume = () =>
                orchestrator.dispatch({
                  type: "queue.resume",
                  commandId: CommandId.make("resume-after-live-restore-error"),
                  threadId,
                });
              if (lateDraftCancellation) {
                const sink = yield* EventSink.EventSinkV2;
                const oldDraft = beforeReorder[0]!;
                const cancelled = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                  (run) => run.id === oldDraft.id,
                )!;
                assert.equal(cancelled.status, "cancelled");
                yield* sink.write({
                  events: [
                    {
                      id: EventId.make("late-draft-cancellation"),
                      type: "run.updated",
                      threadId,
                      runId: cancelled.id,
                      occurredAt: cancelled.completedAt!,
                      payload: cancelled,
                    },
                  ],
                });
                yield* TestClock.adjust("1 millis");
                assert.isFalse(
                  (yield* orchestrator.getThreadProjection(threadId)).runs.some(
                    (run) => run.status === "starting" || run.status === "running",
                  ),
                );
              } else {
                const staleSteer = yield* send("stale-steer", {
                  type: "steer_active",
                  targetRunId: parent.id,
                }).pipe(Effect.exit);
                assert.equal(staleSteer._tag, "Failure");
              }
              const blocked = yield* resume().pipe(Effect.exit);
              assert.equal(blocked._tag, "Failure");
              const held = yield* orchestrator.getThreadProjection(threadId);
              assert.isFalse(
                held.runs.some((run) => run.status === "starting" || run.status === "running"),
              );
              assert.deepEqual(
                queued(held).map((run) => run.userMessageId),
                [thirdId, "after"],
              );
              yield* worker.drain();
              assert.lengthOf(offers, 3);

              yield* sql`DROP TRIGGER reject_older_steer_restore`;
              yield* resume();
            }
            if (restored !== undefined) {
              yield* worker.drain();
              yield* Fiber.join(restored);
            }
            const projection = yield* orchestrator.getThreadProjection(threadId);
            if (discardedMixed) {
              const active = projection.runs.filter(
                (run) => run.status === "running" || run.status === "starting",
              );
              assert.deepEqual(
                [...active, ...queued(projection)].map((run) => run.userMessageId),
                [steerId, "steer-tail", thirdId, "after"],
              );
            }
            assert.isTrue(
              projection.runs.some(
                (run) =>
                  run.userMessageId === steerId &&
                  run.id !== parent.id &&
                  (run.status === "queued" ||
                    run.status === "starting" ||
                    run.status === "running"),
              ),
            );
            assert.lengthOf(
              projection.runs.filter(
                (run) => run.userMessageId === "steer-tail" && run.status === "queued",
              ),
              1,
            );
          } else {
            const disposition = yield* watch(
              (event) =>
                (event.type === "turn-item.updated" &&
                  event.payload.type === "system_notice" &&
                  event.payload.title === "Steer delivery not confirmed") ||
                (event.type === "run.created" && event.payload.userMessageId === steerId),
            );
            yield* Queue.end(sdkMessages);
            yield* Fiber.join(disposition);
            yield* worker.drain();
            assert.isEmpty(yield* queuedOrder);
            assert.lengthOf(offers, 2);
          }
          return;
        }
        if (mixedPromotions) {
          yield* send("third", { type: "queue_after_active" });
          const [third] = queued(yield* orchestrator.getThreadProjection(threadId));
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote-third"),
            threadId,
            queuedRunId: third!.id,
            targetRunId: parent.id,
          });
        }
      } else if (reorderedSingle) {
        yield* send("steer", { type: "queue_after_active" });
        yield* send("after", { type: "queue_after_active" });
        const [original, neighbor] = queued(yield* orchestrator.getThreadProjection(threadId));
        if (reorderSingle)
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make("reorder-single"),
            threadId,
            runId: neighbor!.id,
            beforeRunId: original!.id,
          });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote-reordered-single"),
          threadId,
          queuedRunId: original!.id,
          targetRunId: parent.id,
        });
        if (inheritedSingle) {
          yield* TestClock.adjust("1 millis");
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("save-model-after-promotion"),
            threadId,
            modelSelection: newer,
          });
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            newer,
          );
        }
        if (lostPredecessor) {
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("cancel-single-steer-predecessor"),
            threadId,
            runId: neighbor!.id,
          });
          yield* send("steer-tail", { type: "queue_after_active" });
          const [tail] = queued(yield* orchestrator.getThreadProjection(threadId));
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote-single-without-predecessor"),
            threadId,
            queuedRunId: tail!.id,
            targetRunId: parent.id,
          });
          yield* send("later", { type: "queue_after_active" });
        }
      } else if (unclaimedSingle) {
        yield* send("steer", { type: "steer_active", targetRunId: parent.id });
      } else {
        const unread = yield* pending();
        yield* send("steer", { type: "steer_active", targetRunId: parent.id });
        yield* worker.drain();
        yield* Fiber.join(unread);
      }
      if (!loneSteer && !reorderedSingle) {
        yield* send("after", { type: "queue_after_active" }, "claude-opus-4-1");
      }
      assert.deepEqual(
        offers.map((offer) => offer.priority),
        unclaimedSingle || unclaimedBatch ? [undefined] : [undefined, "next"],
      );

      if (outcome === "Claude cancels it twice") {
        const ended = yield* settled(parent.id, "completed");
        const nextRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.runAttemptId !== parent.activeAttemptId,
        );
        // The next run starts from an async reaction to the parent's capture, which drain does not await.
        const nextStarting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id !== parent.id &&
            event.payload.status === "starting",
        );
        yield* answer(offers[0]!);
        yield* cancel(offers[1]!);
        yield* Fiber.join(ended);
        yield* worker.drain();
        yield* Fiber.join(nextStarting);
        yield* worker.drain();
        yield* Fiber.join(nextRunning);
        // The older message runs first; the steer waits right behind it on its own model.
        const behind = queued(yield* orchestrator.getThreadProjection(threadId));
        assert.deepEqual(
          behind.map((run) => run.userMessageId),
          [steerId, MessageId.make("after")],
        );
        assert.deepEqual(behind[0]?.modelSelection, modelSelection);
        assert.include(offeredText(offers[2]), "Message before");
        // Promoted into that run, Claude drops it again; it is queued again, then reaches Claude.
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("before"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: behind[0]!.id,
          targetRunId: before.id,
        });
        yield* worker.drain();
        assert.equal(offers[3]?.priority, "next");
        const beforeEnded = yield* settled(before.id, "completed");
        const steerStarting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === steerId &&
            event.payload.status === "starting",
        );
        yield* answer(offers[2]!);
        yield* cancel(offers[3]!);
        yield* Fiber.join(beforeEnded);
        yield* worker.drain();
        yield* Fiber.join(steerStarting);
        yield* worker.drain();
        assert.deepEqual(yield* queuedOrder, [[MessageId.make("after"), false]]);
        assert.equal(offers.length, 5);
        assert.equal(offers[4]?.priority, undefined);
        assert.include(offeredText(offers[4]), "Message steer");
        const followUp = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === steerId && run.status === "running",
        );
        assert.isDefined(followUp);
        const followUpEnded = yield* settled(followUp!.id, "completed");
        yield* answer(offers[4]!);
        yield* Fiber.join(followUpEnded);
        return;
      }

      if (
        outcome === "the Claude process exits" ||
        outcome === "Claude cancels it before the process exits"
      ) {
        const refused = outcome === "Claude cancels it before the process exits";
        if (refused) yield* cancel(offers[1]!);
        const queueHeld = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === (refused ? steerId : "after") &&
            event.payload.status === "queued" &&
            event.payload.queueHeld === true,
        );
        const disposition = yield* watch(
          (event) =>
            (event.type === "turn-item.updated" &&
              event.payload.type === "system_notice" &&
              event.payload.title === "Steer delivery not confirmed") ||
            ((event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === steerId &&
              event.payload.status === "queued"),
        );
        yield* Queue.end(sdkMessages);
        yield* Fiber.join(disposition);
        yield* worker.drain();
        yield* Fiber.join(queueHeld);
        // A lifecycle cancellation proves refusal. Exit alone leaves delivery unknown.
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          ...(refused ? [[steerId, true]] : []),
          [MessageId.make("after"), true],
        ]);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          projection.turnItems.filter(
            (item) =>
              item.type === "system_notice" &&
              item.title === "Steer delivery not confirmed" &&
              item.message.includes("Message steer"),
          ),
          refused ? 0 : 1,
        );
        assert.equal(offers.length, 2);
        return;
      }

      if (outcome === "Claude cancels it and the user stops") {
        yield* cancel(offers[1]!);
        const dropped = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "cancelled",
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: parent.id,
          holdQueue: true,
        });
        yield* worker.drain();
        yield* Fiber.join(dropped);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.turnItems.find((item) => item.type === "user_message" && item.messageId === steerId)
            ?.status,
          "cancelled",
        );
        assert.isTrue(
          after.turnItems.some(
            (item) => item.type === "system_notice" && item.message?.includes("Message steer"),
          ),
        );
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          [MessageId.make("after"), true],
        ]);
        return;
      }

      if (restartSnapshot !== undefined) {
        // Preserve the crash state before gracefully stopping the fixture's original process.
        const sql = yield* SqlClient.SqlClient;
        if (blockedBatchTail) {
          yield* sql`CREATE TRIGGER reject_restored_batch_tail
            BEFORE INSERT ON orchestration_v2_projection_runs
            WHEN NEW.status = 'queued' AND json_extract(NEW.payload_json, '$.userMessageId') = 'steer'
            BEGIN SELECT RAISE(ABORT, 'fixture could not restore batch tail'); END`;
        }
        yield* sql`VACUUM INTO ${restartSnapshot}`;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-old-fixture"),
          threadId,
          runId: parent.id,
          holdQueue: true,
        });
        yield* worker.drain();
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistryAndServices(
          { name: "claude-unread-steer" },
          ProviderAdapterRegistry.layerSingle(
            splitBatch ? declineBatchAndLoseSecondNotice(adapter) : adapter,
          ),
          { runEffectWorker: false },
        ),
      ),
    );
    if (restartSnapshot !== undefined) {
      const offersBeforeRecovery = offers.length;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        if (blockedBatchTail) {
          assert.deepEqual(queueOrder(yield* orchestrator.getThreadProjection(threadId)), [
            [MessageId.make("after"), true],
          ]);
          const sql = yield* SqlClient.SqlClient;
          const resume = () =>
            orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("resume-after-startup-restore-error"),
              threadId,
            });
          assert.equal((yield* resume().pipe(Effect.exit))._tag, "Failure");
          assert.deepEqual(queueOrder(yield* orchestrator.getThreadProjection(threadId)), [
            [MessageId.make("after"), true],
          ]);
          yield* sql`DROP TRIGGER reject_restored_batch_tail`;
          yield* resume();
          const resumed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            resumed.runs.find((run) => run.status === "starting")?.userMessageId,
            "steer-tail",
          );
          assert.deepEqual(queueOrder(resumed), [
            [steerId, false],
            [MessageId.make("after"), false],
          ]);
          assert.equal(offers.length, offersBeforeRecovery);
          return;
        }
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        if (warnedBatch || splitBatch) {
          assert.deepEqual(
            recovered.turnItems.flatMap((item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed"
                ? [item.nativeItemRef?.driver]
                : [],
            ),
            [CLAUDE_PROVIDER],
          );
          for (const id of [steerId, "steer-tail"])
            assert.equal(
              recovered.turnItems.find(
                (item) => item.type === "user_message" && item.messageId === id,
              )?.status,
              "cancelled",
            );
          assert.isEmpty(queued(recovered));
          // A later sweep (for example a PR watch update) can revisit the same
          // cancelled items after the settled offer has been pruned.
          yield* TestClock.adjust("8 days");
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* outbox.pruneSettled;
          const sql = yield* SqlClient.SqlClient;
          assert.isEmpty(
            yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE effect_type IN ('provider-turn.steer-batch', 'provider-turn.steer')`,
          );
          const queries: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
          yield* orchestrator.reconcileUnconfirmedSteer(threadId, steerId).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const compiled = statement.compile();
              if (compiled[0].includes("first_value(")) queries.push(compiled);
              return Effect.succeed(statement);
            }),
          );
          const reconciled = yield* orchestrator.getThreadProjection(threadId);
          if (splitBatch) {
            assert.deepEqual(
              reconciled.turnItems.flatMap((item) =>
                item.type === "system_notice" && item.title === "Steer delivery not confirmed"
                  ? [[item.nativeItemRef?.driver, item.message.includes("Message steer-tail")]]
                  : [],
              ),
              [
                [CLAUDE_PROVIDER, false],
                [undefined, true],
              ],
            );
          } else assert.deepEqual(reconciled.turnItems, recovered.turnItems);
          assert.isEmpty(queued(reconciled));
          assert.lengthOf(offers, splitBatch ? 3 : 2);
          assert.lengthOf(queries, 1);
          const [query, params] = queries[0]!;
          const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
          assert.isTrue(
            plan.some(({ detail }) =>
              detail.includes("SEARCH e USING INDEX idx_orch_events_command_id"),
            ),
          );
          return;
        }
        assert.equal(
          recovered.runs.find((run) => run.userMessageId === "first")?.status,
          "cancelled",
        );
        assert.deepEqual(
          queueOrder(recovered),
          reorderedSingle
            ? [
                ...(reorderSingle && !lostPredecessor ? [[MessageId.make("after"), true]] : []),
                [steerId, true],
                ...(inheritedSingle ? [[MessageId.make("after"), true]] : []),
                ...(lostPredecessor
                  ? [
                      [MessageId.make("steer-tail"), true],
                      [MessageId.make("later"), true],
                    ]
                  : []),
              ]
            : [
                ...(unclaimedBatch || loneSteer ? [] : [[MessageId.make("before"), true]]),
                ...(unclaimedBatch ? [[MessageId.make("steer-tail"), true]] : []),
                ...(unclaimedSingle || unclaimedBatch ? [[steerId, true]] : []),
                ...(mixedPromotions ? [[MessageId.make("third"), true]] : []),
                ...(loneSteer ? [] : [[MessageId.make("after"), true]]),
              ],
        );
        if (!unclaimedSingle && !unclaimedBatch) {
          assert.isTrue(
            recovered.turnItems.some(
              (item) =>
                item.type === "system_notice" &&
                item.title === "Steer delivery not confirmed" &&
                item.message?.includes("Message steer"),
            ),
          );
        }
        assert.equal(offers.length, offersBeforeRecovery);
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(
          queueOrder(yield* orchestrator.getThreadProjection(threadId)),
          queueOrder(recovered),
        );
        if (inheritedSingle) {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.equal(
            recovered.messages.find(({ id }) => id === steerId)?.followsThreadSelection,
            true,
          );
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-promoted-single"),
            threadId,
          });
          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const next = resumed.runs.find(
            (run) => run.userMessageId === steerId && run.status === "starting",
          );
          assert.deepEqual(next?.modelSelection, newer);
          assert.deepEqual(resumed.thread.modelSelection, newer);
          yield* worker.drain();
          assert.lengthOf(offers, offersBeforeRecovery + 1);
          assert.include(JSON.stringify(offers.at(-1)?.message.content), "Message steer");
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-restored-model-fixture"),
            threadId,
            runId: next!.id,
            holdQueue: true,
          });
          yield* worker.drain();
        }
        if (rePromote) {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sql = yield* SqlClient.SqlClient;
          const nextId = MessageId.make("second-turn");
          const events = yield* orchestrator.acquireDomainEvents;
          const running = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-second-turn"),
            threadId,
            messageId: nextId,
            text: "A new turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const queuedSecond = queued(yield* orchestrator.getThreadProjection(threadId)).find(
            (run) => run.userMessageId === nextId,
          );
          if (queuedSecond !== undefined) {
            yield* orchestrator.dispatch({
              type: "queued-run.start",
              commandId: CommandId.make("start-second-turn"),
              threadId,
              runId: queuedSecond.id,
            });
          }
          const admitted = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            admitted.runs.some((run) => run.userMessageId === nextId && run.status === "starting"),
          );
          yield* worker.drain();
          yield* Fiber.join(running);
          const current = yield* orchestrator.getThreadProjection(threadId);
          const next = current.runs.find(
            (run) => run.userMessageId === nextId && run.status === "running",
          );
          const restored = queued(current).find((run) => run.userMessageId === steerId);
          assert.isDefined(next);
          assert.isDefined(restored);
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote-recovered-steer"),
            threadId,
            queuedRunId: restored!.id,
            targetRunId: next!.id,
          });
          assert.lengthOf(offers, offersBeforeRecovery + 1);
          assert.deepEqual(
            yield* sql`SELECT command_id, status, attempt_count
              FROM orchestration_v2_effect_outbox
              WHERE effect_type = 'provider-turn.steer' ORDER BY rowid`,
            [
              { command_id: "steer", status: "cancelled", attempt_count: 0 },
              { command_id: "promote-recovered-steer", status: "pending", attempt_count: 0 },
            ],
          );
          yield* sql`VACUUM INTO ${restartSnapshot + ".again"}`;
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-second-fixture"),
            threadId,
            runId: next!.id,
            holdQueue: true,
          });
          yield* worker.drain();
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistryAndServices(
            { name: "claude-unread-steer-restart" },
            ProviderAdapterRegistry.layerSingle(adapter),
            {
              databaseLayer: NodeSqliteClient.layer({ filename: restartSnapshot }),
              recoverOnStartup: true,
              continueThreadsAfterServerUpdate: false,
              runEffectWorker: false,
            },
          ),
        ),
      );
      if (rePromote) {
        yield* TestClock.adjust("1 millis");
        const offersBeforeSecondRecovery = offers.length;
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            projection.runs.find((run) => run.userMessageId === "second-turn")?.status,
            "cancelled",
          );
          assert.deepEqual(queueOrder(projection), [[steerId, true]]);
          assert.lengthOf(offers, offersBeforeSecondRecovery);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-unread-steer-second-restart" },
              ProviderAdapterRegistry.layerSingle(adapter),
              {
                databaseLayer: NodeSqliteClient.layer({ filename: restartSnapshot + ".again" }),
                recoverOnStartup: true,
                continueThreadsAfterServerUpdate: false,
                runEffectWorker: false,
              },
            ),
          ),
        );
      }
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerIdAllocatorWithRandom,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

// SIGKILL ends the stream without a frame. SIGTERM makes the CLI stop its tasks first; the
// empty roster level can come before or after the stop notification.
const exitWhileIdle = (options: {
  readonly awaited: boolean;
  readonly signal: "SIGKILL" | "SIGTERM" | "SIGTERM-roster-first";
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { awaited, signal } = options;
      const cwd = yield* checkpointWorkspace("claude-idle-exit-awaited-task");
      const processes: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
      const offers: SDKUserMessage[] = [];
      const taskId = "b8sleep180";
      const registry = Layer.unwrap(
        Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
            instanceId: modelSelection.instanceId,
            settings,
            environment: {},
            attachmentsDir: cwd,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            random: yield* SecureRandom.SecureRandom,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
            queryRunner: {
              allocateSessionId: Effect.succeed(sessionId),
              open: () =>
                Effect.gen(function* () {
                  const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                  processes.push(sdkMessages);
                  return {
                    hasListeningServer: Effect.succeed(false),
                    messages: Stream.fromQueue(sdkMessages),
                    offer: (message: SDKUserMessage) =>
                      Effect.sync(() => void offers.push(message)),
                    setModel: () => Effect.void,
                    applyFlagSettings: () => Effect.void,
                    setPermissionMode: () => Effect.void,
                    renameSession: () => Effect.void,
                    backgroundTasks: () => Effect.succeed(false),
                    mcpServerStatus: Effect.succeed([]),
                    readMcpResource: () => Effect.die("unexpected MCP resource read"),
                    callMcpTool: () => Effect.die("unexpected MCP tool call"),
                    mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                    mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                    reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                    listPermissionRules: Effect.die("unexpected permission rules read"),
                    stopTask: () => Effect.void,
                    interrupt: Effect.void,
                    close: Queue.end(sdkMessages).pipe(Effect.asVoid),
                    // Ending this process fixture leaves only its queued frames to drain.
                    termination: Effect.void,
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
          return ProviderAdapterRegistry.layerSingle(adapter);
        }),
      ).pipe(
        Layer.provide(
          layerIdAllocatorWithRandom.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread:idle-exit-awaited-task");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:idle-exit-awaited-task"),
          title: "Idle exit",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("first"),
          text: "Sleep 180 seconds in the background and wait for it.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const firstProcess = processes[0]!;
        const rostered = yield* watch(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.pendingBackgroundTasks?.some((task) => task.taskId === taskId) === true,
        );
        yield* Queue.offer(
          firstProcess,
          frame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: taskId, task_type: "local_bash", description: "sleep 180" }],
            uuid: "roster",
            session_id: sessionId,
          }),
        );
        yield* Fiber.join(rostered);
        if (awaited) {
          const records = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
          const providerThread = records.providerThreads[0]!;
          const runtime = yield* sessions.get(providerThread.providerSessionId!);
          if (Option.isNone(runtime) || runtime.value.awaitBackgroundTasks === undefined) {
            return yield* Effect.die("Claude runtime must accept background waits");
          }
          const awaitedRoster = yield* watch(
            (event) =>
              event.type === "provider-thread.updated" &&
              event.payload.pendingBackgroundTasks?.some((task) => task.awaited === true) === true,
          );
          yield* runtime.value.awaitBackgroundTasks({
            providerThread,
            taskIds: [taskId],
            awaited: true,
          });
          yield* Fiber.join(awaitedRoster);
        }
        const settled = yield* watch(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* Queue.offer(firstProcess, result("waiting-on-sleep", false));
        yield* Fiber.join(settled);
        yield* worker.drain();
        const beforeExit = yield* orchestrator.getThreadProjection(threadId);
        const firstRun = beforeExit.runs[0]!;
        assert.deepEqual(
          beforeExit.providerThreads[0]?.pendingBackgroundTasks?.map((task) => [
            task.taskId,
            task.awaited,
          ]),
          [[taskId, awaited ? true : undefined]],
        );

        const recorded = yield* watch((event) => event.type === "run.background-work-cancelled");
        const woken = yield* watch(
          (event) => event.type === "run.updated" && event.payload.id !== firstRun.id,
        );
        if (signal !== "SIGKILL") {
          const notification = frame({
            type: "system",
            subtype: "task_notification",
            task_id: taskId,
            status: "stopped",
            output_file: "",
            summary: "sleep 180",
            uuid: "stopped",
            session_id: sessionId,
          });
          const emptyRoster = frame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [],
            uuid: "roster-empty",
            session_id: sessionId,
          });
          const killed = frame({
            type: "system",
            subtype: "task_updated",
            task_id: taskId,
            patch: { status: "killed", end_time: 1 },
            uuid: "killed",
            session_id: sessionId,
          });
          yield* Queue.offerAll(
            firstProcess,
            signal === "SIGTERM"
              ? [notification, killed, emptyRoster]
              : [emptyRoster, notification, killed],
          );
        }
        // The CLI exits while the thread is idle, after its last frames; the T3 server keeps running.
        yield* Queue.end(firstProcess);
        yield* Fiber.join(recorded);
        yield* worker.drain();

        const afterExit = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterExit.runs
            .find((run) => run.id === firstRun.id)
            ?.restartCancelledBackgroundWork?.map((work) => work.id),
          [taskId],
          "the run must record the awaited task the exited process took with it",
        );
        // Drained effects already dispatched any wake, so a missing one fails here instead of hanging.
        assert.equal(
          afterExit.runs.some((run) => run.id !== firstRun.id),
          awaited,
          "only awaited work wakes the agent without a user message",
        );
        if (!awaited) return;
        yield* Fiber.join(woken);
        yield* worker.drain();
        const afterWake = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          afterWake.runs.filter((run) => run.id !== firstRun.id),
          1,
          "the agent must be woken exactly once",
        );
        assert.lengthOf(offers.slice(1), 1);
        assert.include(
          JSON.stringify(offers[1]?.message),
          taskId,
          "the wake must carry a note naming the lost task",
        );
        assert.equal(
          afterWake.messages.filter((message) => message.createdBy === "user").length,
          1,
        );
        yield* completeActiveTurn(threadId, processes.at(-1)!);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-idle-exit-awaited-task" },
            registry,
            { runEffectWorker: false, runContinuationWorker: true },
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerIdAllocatorWithRandom, McpProviderSessions.layer).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

it.effect("wakes the agent when Claude's process exits while it awaits background work", () =>
  exitWhileIdle({ awaited: true, signal: "SIGKILL" }),
);

it.effect("records but does not wake for an unawaited shell lost when Claude's process exits", () =>
  exitWhileIdle({ awaited: false, signal: "SIGKILL" }),
);

const steerRefusals = [
  "the exiting process refuses it",
  "the exiting process refuses it before a restart",
  "Claude discards it before a restart",
  "Claude discards it and then reads it",
  "Claude reads it and then discards it",
  "Claude's turn fails before it discards it",
] as const;

it.live.each(steerRefusals)("delivers a refused steer once: %s", (refusalCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const offerFails = refusalCase.startsWith("the exiting process");
      const restarts = refusalCase.endsWith("before a restart");
      const read = refusalCase.includes("reads it");
      const cwd = yield* checkpointWorkspace("claude-refused-steer");
      const files = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const snapshot = path.join(yield* files.makeTempDirectoryScoped(), "restart.sqlite");
      const threadId = ThreadId.make("thread:refused-steer");
      const steerId = MessageId.make("refused-steer");
      const processes: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
      const offers: SDKUserMessage[] = [];
      // Claude can resume the session only while its transcript exists.
      const claudeHome = yield* files.makeTempDirectoryScoped();
      const claudeProject = path.join(claudeHome, "projects", "-workspace");
      yield* files.makeDirectory(claudeProject, { recursive: true });
      yield* files.writeFileString(
        path.join(claudeProject, `${sessionId}.jsonl`),
        `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${sessionId}"}\n`,
      );
      const makeAdapter = ClaudeAdapter.makeClaudeAdapter({
        instanceId: modelSelection.instanceId,
        settings,
        environment: { CLAUDE_CONFIG_DIR: claudeHome },
        attachmentsDir: cwd,
        fileSystem: files,
        path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed(sessionId),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
              processes.push(sdkMessages);
              return {
                hasListeningServer: Effect.succeed(false),
                messages: Stream.fromQueue(sdkMessages),
                offer: (message: SDKUserMessage) => {
                  if (!offerFails || processes.length > 1 || offers.length === 0) {
                    return Effect.sync(() => void offers.push(message));
                  }
                  return Effect.fail(
                    new ClaudeAgentSdkQueryRunnerError({
                      method: "offer",
                      cause: "the process is exiting",
                    }),
                  );
                },
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Queue.end(sdkMessages).pipe(Effect.asVoid),
                termination: Effect.void,
              };
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const resumeAndFinish = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const restarted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* worker.drain();
        yield* Fiber.join(restarted);
        if (!restarts) {
          yield* completeActiveTurn(threadId, processes.at(-1)!);
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
        }
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          [
            ["first", restarts ? "cancelled" : "failed"],
            [steerId, restarts ? "running" : "completed"],
          ],
        );
        assert.lengthOf(
          offers.filter((offer) => JSON.stringify(offer.message).includes("PELICAN")),
          offerFails ? 1 : 2,
        );
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:refused-steer"),
          title: "Refused steer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("first"),
          text: "Build it.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: steerId,
          text: "Codeword: PELICAN.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: first.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const native = processes[0]!;
        const report = (state: "started" | "discarded") =>
          Queue.offer(
            native,
            frame({
              type: "command_lifecycle",
              command_uuid: offers[1]!.uuid,
              state,
              uuid: `steer-${state}`,
              session_id: sessionId,
            }),
          );
        const steerRead = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "completed",
        );
        if (refusalCase === "Claude reads it and then discards it") {
          yield* report("started");
          yield* Fiber.join(steerRead);
        }
        if (refusalCase === "Claude's turn fails before it discards it") {
          const ended = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.id &&
              event.payload.status === "failed",
          );
          yield* Queue.offer(native, {
            ...result("failed", false),
            subtype: "error_during_execution",
            is_error: true,
            errors: ["synthetic failure"],
          } as unknown as SDKMessage);
          yield* Fiber.join(ended);
          yield* report("discarded");
          yield* Queue.end(native);
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            projection.turnItems.some(
              (item) =>
                item.type === "system_notice" &&
                item.title === "Steer delivery not confirmed" &&
                item.message.includes("PELICAN"),
            ),
            "a steer Claude may still have must not vanish",
          );
          assert.lengthOf(projection.runs, 1);
          assert.lengthOf(offers, 2);
          return;
        }
        if (!offerFails) {
          // Claude's frames are handled in order, so its next words prove the refusal was handled.
          const spoke = yield* watch(
            (event) =>
              event.type === "turn-item.updated" && event.payload.type === "assistant_message",
          );
          yield* report("discarded");
          yield* Queue.offer(native, wakeAssistant("after-discard"));
          yield* Fiber.join(spoke);
        }
        if (refusalCase === "Claude discards it and then reads it") {
          yield* report("started");
          yield* Fiber.join(steerRead);
        }
        const sql = yield* SqlClient.SqlClient;
        if (read) {
          yield* completeActiveTurn(threadId, native);
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
        }
        if (read || restarts) yield* sql`VACUUM INTO ${snapshot}`;
        if (read) return;
        if (restarts) {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-old-fixture"),
            threadId,
            runId: first.id,
          });
          yield* worker.drain();
          return;
        }
        const failed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.id &&
            event.payload.status === "failed",
        );
        yield* Queue.end(processes[0]!);
        yield* Fiber.join(failed);
        yield* worker.drain();

        const failure = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          failure.runs.map((run) => [run.userMessageId, run.status]),
          [
            ["first", "failed"],
            [steerId, "queued"],
          ],
          "the refused steer must wait in the queue, not look sent",
        );
        yield* resumeAndFinish;
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-refused-steer" },
            ProviderAdapterRegistry.layerSingle(yield* makeAdapter),
            { runEffectWorker: false },
          ),
        ),
      );
      if (!read && !restarts) return;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        if (read) {
          assert.deepEqual(
            recovered.runs.map((run) => run.userMessageId),
            [MessageId.make("first")],
          );
          assert.lengthOf(offers, 2);
          return;
        }
        assert.deepEqual(
          recovered.runs
            .filter((run) => run.status === "queued")
            .map((run) => [run.userMessageId, run.queueHeld]),
          [[steerId, true]],
        );
        yield* resumeAndFinish;
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-refused-steer-restart" },
            ProviderAdapterRegistry.layerSingle(yield* makeAdapter),
            {
              databaseLayer: NodeSqliteClient.layer({ filename: snapshot }),
              recoverOnStartup: true,
              continueThreadsAfterServerUpdate: false,
              runEffectWorker: false,
            },
          ),
        ),
      );
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(layerIdAllocatorWithRandom, McpProviderSessions.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
