/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Mcp from "../../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const registry = Registry.layerSingle({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Cancellation tests stop at durable admission"),
});
const runtime = Replay.layerWithRegistryAndServices({ name: "nested-cancel" }, registry, {
  useProductionThreadManagement: true,
  runEffectWorker: false,
  runContinuationWorker: false,
  continuationRequestsLayer: Continuations.layer,
});
const layer = Mcp.layer.pipe(
  Layer.provideMerge(runtime),
  Layer.provideMerge(Continuations.layer),
  Layer.provide(
    Layer.mergeAll(
      registry,
      layerMcpServerConfig,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(Git.GitVcsDriver)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
    ),
  ),
);

const scope = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:nested-cancel"),
  requestNamespace: `session:${threadId}`,
  thread: { threadId, providerSessionId: `session:${threadId}`, providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const fixture = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const service = yield* Mcp.OrchestratorMcpService;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const read = orchestrator.getThreadProjection;
  const parent = ThreadId.make("thread:parent");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-parent"),
    threadId: parent,
    projectId: ProjectId.make("project:nested-cancel"),
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const start = (threadId: ThreadId, text: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${text}`),
      messageId: MessageId.make(`message:${text}`),
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  const delegate = (parentThreadId: ThreadId, task: string) =>
    Effect.gen(function* () {
      const run = (yield* read(parentThreadId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`delegate:${task}`),
        parentThreadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const row = (yield* read(parentThreadId)).subagents.find((s) => s.prompt === task)!;
      return { taskId: row.id, threadId: row.childThreadId! };
    });
  const finish = (threadId: ThreadId, status: "completed" | "cancelled") =>
    Effect.gen(function* () {
      const run = (yield* read(threadId)).runs.at(-1)!;
      const now = yield* DateTime.now;
      const payload = { ...run, status, startedAt: now, completedAt: now };
      yield* store.apply({
        type: "run.updated",
        id: EventId.make(`finish:${run.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload,
      });
      if (status === "completed") {
        yield* orchestrator.recoverDelegatedTask(threadId, { sourceRunId: run.id });
      }
      return payload;
    });
  yield* start(parent, "Delegate");
  const { taskId, threadId: child } = yield* delegate(parent, "Child");
  const cancel = (caller = parent) =>
    service.cancelTask(scope(caller), { taskId, clientRequestId: "cancel-original" });
  return { orchestrator, service, read, parent, child, taskId, start, delegate, finish, cancel };
});

it.effect(
  "task_cancel preserves the published result while stopping later work and its descendants",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.finish(f.child, "completed");
      const status = f.service.taskStatus(scope(f.parent), f.taskId);
      const published = yield* status;
      assert.equal(published.status, "completed");
      assert.isNotNull(published.resultContextTransferId);
      yield* f.start(f.child, "Later work");
      const nested = yield* f.delegate(f.child, "Nested");
      const sibling = yield* f.delegate(f.parent, "Sibling");
      assert.isTrue((yield* status).hasPendingChildRuns);
      const denied = yield* f.cancel(sibling.threadId).pipe(Effect.flip);
      assert.equal(denied.code, "task_not_found");
      const states = (threadId: ThreadId) =>
        Effect.map(f.read(threadId), ({ runs }) => runs.map((run) => run.status));
      assert.deepEqual(yield* states(f.child), ["completed", "starting"]);
      assert.deepEqual(yield* states(nested.threadId), ["starting"]);

      assert.equal((yield* f.cancel()).status, "completed");
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.deepEqual(yield* states(f.child), ["completed", "interrupted"]);
      assert.deepEqual(yield* states(nested.threadId), ["interrupted"]);
      assert.deepEqual(yield* states(sibling.threadId), ["starting"]);
      assert.deepInclude(yield* status, {
        status: "completed",
        hasPendingChildRuns: false,
        summary: published.summary,
        resultContextTransferId: published.resultContextTransferId,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a nested completion offered before task_cancel cannot wake the child during recovery",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const requests = yield* Continuations.ProviderContinuationRequests;
      const nested = yield* f.delegate(f.child, "Nested");
      yield* f.finish(nested.threadId, "completed");
      const offer = (yield* requests.take).request;
      assert.equal(offer.threadId, f.child);
      const { parentRunId, generation, messageId } = offer.delegatedCompletion!;
      const before = yield* f.read(f.child);
      assert.deepEqual(before.runs[0]!.delegatedCompletion?.delivery?.taskIds, [nested.taskId]);
      assert.equal(before.subagents[0]!.completionDelivery?.state, "claimed");

      yield* f.cancel();
      yield* f.orchestrator.recoverDelegatedTasks;
      const stale = yield* f.orchestrator
        .dispatch({
          type: "message.dispatch",
          threadId: f.child,
          commandId: CommandId.make("delayed-wake"),
          messageId,
          text: "Nested task finished",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: { parentRunId, generation, taskIds: [nested.taskId] },
        })
        .pipe(Effect.flip);
      assert.deepInclude(stale, {
        _tag: "OrchestratorDispatchError",
        cause: "Delegated completion delivery is no longer dispatchable.",
      });
      yield* f.orchestrator.recoverDelegatedTasks;
      const after = yield* f.read(f.child);
      assert.equal(after.subagents[0]!.completionDelivery?.state, "disposed");
      assert.equal(after.runs[0]!.delegatedCompletion?.disposition, "stopped");
      assert.isNull(after.runs[0]!.delegatedCompletion?.delivery);
      assert.deepEqual(
        after.runs.map((run) => run.status),
        ["interrupted"],
      );
      assert.isFalse(after.messages.some((message) => message.id === messageId));
    }).pipe(Effect.provide(layer)),
);

it.effect.each([false, true])(
  "a persisted restart on a grandchild respects cancellation of the original task (cancel = %s)",
  (cancel) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* f.finish(f.child, "completed");
      yield* f.start(f.child, "Later work");
      const { threadId } = yield* f.delegate(f.child, "Nested");
      const source = yield* f.finish(threadId, "cancelled");
      yield* outbox.enqueue([
        {
          id: `effect:restart-continuation:${source.id}`,
          commandId: CommandId.make("restart"),
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: source.id },
        },
      ]);
      assert.isTrue(yield* f.orchestrator.restartContinuationPending(source));
      if (cancel) yield* f.cancel();
      yield* f.orchestrator.recoverDelegatedTasks;

      const commandId = CommandId.make("delayed-restart");
      const messageId = MessageId.make("message:delayed-restart");
      const decision = yield* f.orchestrator.dispatch({
        type: "message.dispatch",
        commandId,
        messageId,
        threadId,
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: source.id,
      });
      const after = yield* f.read(threadId);
      assert.equal(
        after.messages.some((message) => message.id === messageId),
        !cancel,
      );
      if (cancel) {
        assert.isEmpty(decision.storedEvents);
        assert.isEmpty(yield* outbox.listByCommandId(commandId));
        assert.deepEqual(
          after.runs.map((run) => run.id),
          [source.id],
        );
      } else {
        assert.equal(after.runs[1]?.restartContinuationOfRunId, source.id);
      }
    }).pipe(Effect.provide(layer)),
);
