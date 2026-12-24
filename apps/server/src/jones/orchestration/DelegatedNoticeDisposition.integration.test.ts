/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as CodexFailoverStore from "../codexFailover/CodexFailoverStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeDependencyStore } from "../threadResultDependencies/DependencyStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Notice disposition tests never launch a provider"),
} as ProviderAdapter.ProviderAdapterShape;
const database = SqlitePersistence.layerMemory;
const config = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-notice-disposition-" });
    return ServerConfig.layerTest(process.cwd(), directory);
  }).pipe(Effect.orDie),
).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
const testLayer = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "delegated-notice-disposition" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, serverConfigLayer: config, runEffectWorker: false },
  ).pipe(
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
  ),
);

const fixture = (
  input: {
    readonly cohorts?: number;
    readonly later?: "failed_before_start" | "cancelled_before_start" | "cancelled_after_start";
    readonly initialStatus?: "completed" | "failed";
  } = {},
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const old = DateTime.add(now, { days: -8 });
    const parentId = ThreadId.make("thread:notice-parent");
    const childId = ThreadId.make("thread:notice-child");
    const projectId = ProjectId.make("project:notice-disposition");
    let eventOrdinal = 0;
    const put = (event: OrchestrationV2DomainEvent) => store.apply(event);
    const event = <T extends OrchestrationV2DomainEvent["type"]>(
      type: T,
      threadId: ThreadId,
      payload: Extract<OrchestrationV2DomainEvent, { readonly type: T }>["payload"],
    ) =>
      ({
        id: EventId.make(`fixture:notice:${++eventOrdinal}`),
        type,
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    for (const threadId of [parentId, childId]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title: "Synthetic delegated notice disposition",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    const run = (
      threadId: ThreadId,
      name: string,
      ordinal: number,
      status: OrchestrationV2Run["status"],
      started = true,
    ): OrchestrationV2Run => ({
      id: RunId.make(`run:${name}`),
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${name}`),
      rootNodeId: NodeId.make(`root:${name}`),
      activeAttemptId: null,
      status,
      queueHeld: status === "queued",
      queuePosition: status === "queued" ? ordinal : null,
      requestedAt: DateTime.add(old, { minutes: ordinal }),
      startedAt: started ? DateTime.add(old, { minutes: ordinal }) : null,
      completedAt:
        status === "queued" || status === "running"
          ? null
          : DateTime.add(old, { minutes: ordinal + 1 }),
      checkpointId: null,
      contextHandoffId: null,
    });
    const node = (
      owner: OrchestrationV2Run,
      id: NodeId,
      kind: OrchestrationV2ExecutionNode["kind"],
      status: OrchestrationV2ExecutionNode["status"],
    ): OrchestrationV2ExecutionNode => ({
      id,
      threadId: owner.threadId,
      runId: owner.id,
      parentNodeId: kind === "root_turn" ? null : owner.rootNodeId,
      rootNodeId: owner.rootNodeId!,
      kind,
      status,
      countsForRun: kind === "root_turn",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: owner.startedAt,
      completedAt: status === "running" || status === "pending" ? null : owner.completedAt,
    });
    const message = (
      owner: OrchestrationV2Run,
      text: string,
      ownership?: OrchestrationV2ConversationMessage["delegatedCompletion"],
    ): OrchestrationV2ConversationMessage => ({
      id: owner.userMessageId,
      threadId: owner.threadId,
      runId: owner.id,
      nodeId: owner.rootNodeId,
      createdBy: ownership === undefined ? "user" : "system",
      creationSource: ownership === undefined ? "web" : "server",
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: owner.requestedAt,
      updatedAt: owner.requestedAt,
      ...(ownership === undefined ? {} : { delegatedCompletion: ownership }),
    });
    const putRun = (row: OrchestrationV2Run) => put(event("run.updated", row.threadId, row));
    const putMessage = (row: OrchestrationV2ConversationMessage) =>
      put(event("message.updated", row.threadId, row));
    const putTask = (row: OrchestrationV2Subagent) =>
      put(event("subagent.updated", row.threadId, row));
    const seedRun = (row: OrchestrationV2Run) =>
      Effect.gen(function* () {
        yield* putRun(row);
        const status =
          row.status === "queued" || row.status === "preparing"
            ? "pending"
            : row.status === "starting"
              ? "running"
              : row.status;
        yield* put(
          event("node.updated", row.threadId, node(row, row.rootNodeId!, "root_turn", status)),
        );
      });
    const releaseNotice = Effect.fnUntraced(function* (notice: OrchestrationV2Run) {
      const providerThreadId = ProviderThreadId.make(`provider:${notice.id}`);
      const activeAttemptId = RunAttemptId.make(`attempt:${notice.id}`);
      yield* put(
        event("provider-thread.updated", notice.threadId, {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: notice.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: notice.requestedAt,
          updatedAt: notice.requestedAt,
        }),
      );
      yield* put(
        event("run-attempt.created", notice.threadId, {
          id: activeAttemptId,
          runId: notice.id,
          attemptOrdinal: 1,
          rootNodeId: notice.rootNodeId!,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: "pending",
          startedAt: null,
          completedAt: null,
        }),
      );
      yield* putRun({ ...notice, providerThreadId, activeAttemptId, queueHeld: false });
    });
    const task = (
      owner: OrchestrationV2Run,
      id: NodeId,
      childThreadId: ThreadId | null,
      status: OrchestrationV2Subagent["status"],
    ): OrchestrationV2Subagent => ({
      id,
      threadId: owner.threadId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId!,
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId,
      nativeTaskRef: null,
      prompt: "Synthetic delegated task",
      title: null,
      model: null,
      completionWake: "settled_only",
      completionDelivery: { state: "claimed", observedByRunId: null },
      status,
      result: status === "failed" ? "Grandchild failed" : null,
      startedAt: old,
      completedAt: status === "failed" ? old : null,
      updatedAt: old,
    });
    const parentRun = {
      ...run(parentId, "parent", 1, "completed"),
      delegatedCompletion: { disposition: "disposed", nextGeneration: 1, delivery: null } as const,
    };
    yield* seedRun(parentRun);
    const ancestor = task(parentRun, NodeId.make("task:notice-child"), childId, "running");
    yield* putTask(ancestor);
    yield* put(
      event("node.updated", parentId, node(parentRun, ancestor.id, "subagent", "running")),
    );
    const ancestorItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:notice-child"),
      type: "subagent",
      threadId: parentId,
      runId: parentRun.id,
      nodeId: ancestor.id,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: old,
      completedAt: null,
      updatedAt: old,
      subagentId: ancestor.id,
      origin: "app_owned",
      driver,
      providerInstanceId: instanceId,
      childThreadId: childId,
      prompt: ancestor.prompt,
      result: null,
    };
    yield* put(event("turn-item.updated", parentId, ancestorItem));
    const childThread = yield* store.getThread(childId);
    yield* put({
      id: EventId.make(`fixture:notice:${++eventOrdinal}`),
      type: "thread.metadata-updated",
      threadId: childId,
      occurredAt: now,
      payload: {
        ...childThread,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        forkedFrom: { type: "node", nodeId: ancestor.id },
      },
    });
    const cohorts: Array<{
      origin: OrchestrationV2Run;
      delivery: OrchestrationV2Run;
      tasks: ReadonlyArray<OrchestrationV2Subagent>;
    }> = [];
    for (let index = 0; index < (input.cohorts ?? 1); index++) {
      const origin = run(
        childId,
        `child-origin:${index}`,
        index * 2 + 1,
        input.initialStatus ?? "completed",
      );
      const delivery = run(childId, `notice:${index}`, index * 2 + 2, "queued", false);
      const tasks = Array.from({ length: 3 }, (_, ordinal) =>
        task(origin, NodeId.make(`task:grandchild:${index}:${ordinal}`), null, "failed"),
      );
      const taskIds = tasks.map((row) => row.id);
      const withCohort = {
        ...origin,
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: { generation: 1, messageId: delivery.userMessageId, taskIds },
        } as const,
      };
      yield* seedRun(withCohort);
      yield* seedRun(delivery);
      yield* putMessage(
        message(delivery, "Three delegated tasks failed", {
          parentRunId: origin.id,
          generation: 1,
          taskIds,
        }),
      );
      for (const row of tasks) yield* putTask(row);
      cohorts.push({ origin: withCohort, delivery, tasks });
    }
    const laterKind = input.later ?? "failed_before_start";
    const later = run(
      childId,
      "child-later",
      cohorts.length * 2 + 1,
      laterKind === "failed_before_start" ? "failed" : "cancelled",
      laterKind === "cancelled_after_start",
    );
    yield* seedRun(later);
    const original = cohorts[0]!.origin;
    const resultMessage: OrchestrationV2ConversationMessage = {
      ...message(original, "Original executed result"),
      id: MessageId.make("message:executed-result"),
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
    };
    yield* putMessage(resultMessage);
    const projection = () => store.getThreadProjection(childId);
    const cancel = (selected: OrchestrationV2Run) =>
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`cancel:${selected.id}`),
        threadId: childId,
        runId: selected.id,
      });
    const assertWaiting = Effect.gen(function* () {
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childId));
      yield* orchestrator.finalizeDelegatedTask(childId);
      const parent = yield* store.getThreadProjection(parentId);
      assert.equal(parent.subagents.find((row) => row.id === ancestor.id)?.status, "running");
      assert.equal(parent.subagents.find((row) => row.id === ancestor.id)?.result, null);
      assert.equal(parent.nodes.find((row) => row.id === ancestor.id)?.status, "running");
      assert.equal(parent.turnItems.find((row) => row.id === ancestorItem.id)?.status, "running");
      const shell = yield* orchestrator.getThreadShell(parentId);
      assert.isTrue(
        shell?.pendingBackgroundTasks?.some(
          (row) => row.kind === "subagent" && row.childThreadId === childId,
        ) ?? false,
      );
    });
    const waitForAncestor = Effect.gen(function* () {
      const afterSequence = yield* sink.latestSequence();
      return yield* sink.stream({ threadId: parentId, afterSequence }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === ancestor.id &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
    });
    const assertFinalized = (status: "completed" | "cancelled", text: string, resultRun: RunId) =>
      Effect.gen(function* () {
        assert.isFalse(yield* orchestrator.delegatedTaskResultPending(childId));
        const parent = yield* store.getThreadProjection(parentId);
        const finished = parent.subagents.find((row) => row.id === ancestor.id)!;
        assert.equal(finished.status, status);
        assert.equal(finished.result, text);
        assert.isNotNull(finished.completedAt);
        assert.equal(parent.nodes.find((row) => row.id === ancestor.id)?.status, status);
        const item = parent.turnItems.find((row) => row.id === ancestorItem.id)!;
        assert.equal(item.status, status);
        assert.equal(item.type === "subagent" ? item.result : null, text);
        assert.lengthOf(
          parent.contextTransfers.filter(
            (row) => row.type === "subagent_result" && row.sourcePoint.runId === resultRun,
          ),
          1,
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(parentId))!.pendingBackgroundTasks,
          [],
        );
      });
    return {
      orchestrator,
      outbox,
      now,
      parentId,
      childId,
      cohorts,
      later,
      putRun,
      seedRun,
      putMessage,
      putTask,
      releaseNotice,
      run,
      message,
      projection,
      cancel,
      assertWaiting,
      waitForAncestor,
      assertFinalized,
    };
  });

it.effect(
  "Form: cancelling the held failure notice finalizes the ancestor from the last executed run",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.assertWaiting;
      const completion = yield* f.waitForAncestor;
      const cohort = f.cohorts[0]!;
      const accepted = yield* f.cancel(cohort.delivery);
      assert.isTrue(Option.isSome(yield* Fiber.join(completion)));
      const child = yield* f.projection();
      assert.equal(child.runs.find((row) => row.id === cohort.delivery.id)?.status, "cancelled");
      assert.equal(child.runs.find((row) => row.id === f.later.id)?.status, "failed");
      assert.equal(
        child.runs.find((row) => row.id === cohort.origin.id)?.delegatedCompletion?.disposition,
        "disposed",
      );
      assert.isTrue(child.subagents.every((row) => row.completionDelivery?.state === "disposed"));
      assert.lengthOf(
        accepted.storedEvents.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === cohort.delivery.id &&
            event.payload.status === "cancelled",
        ),
        1,
      );
      yield* f.assertFinalized("completed", "Original executed result", cohort.origin.id);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["cancelled_before_start", "cancelled_after_start"] as const)(
  "Revitalize: two held cohorts with a later %s run finalize only after both cancels",
  (later) =>
    Effect.gen(function* () {
      const f = yield* fixture({ cohorts: 2, later });
      yield* f.assertWaiting;
      const [first, second] = f.cohorts;
      yield* f.cancel(first!.delivery);
      const partial = yield* f.projection();
      assert.equal(partial.runs.find((row) => row.id === first!.delivery.id)?.status, "cancelled");
      assert.equal(partial.runs.find((row) => row.id === second!.delivery.id)?.status, "queued");
      assert.equal(
        partial.runs.find((row) => row.id === second!.origin.id)?.delegatedCompletion?.disposition,
        "open",
      );
      assert.isTrue(
        partial.subagents
          .filter((row) => row.runId === second!.origin.id)
          .every((row) => row.completionDelivery?.state === "claimed"),
      );
      yield* f.assertWaiting;
      const completion = yield* f.waitForAncestor;
      yield* f.cancel(second!.delivery);
      assert.isTrue(Option.isSome(yield* Fiber.join(completion)));
      const child = yield* f.projection();
      assert.isTrue(
        f.cohorts.every(
          (cohort) =>
            child.runs.find((row) => row.id === cohort.delivery.id)?.status === "cancelled",
        ),
      );
      assert.isTrue(child.subagents.every((row) => row.completionDelivery?.state === "disposed"));
      yield* f.assertFinalized(
        later === "cancelled_after_start" ? "cancelled" : "completed",
        later === "cancelled_after_start"
          ? "Child task ended with status cancelled."
          : "Original executed result",
        later === "cancelled_after_start" ? f.later.id : second!.origin.id,
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("cancelling a superseded held delivery also cancels the named run and its root", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const cohort = f.cohorts[0]!;
    const replacement = f.run(f.childId, "replacement-notice", 4, "queued", false);
    yield* f.seedRun(replacement);
    yield* f.putMessage(
      f.message(replacement, "Replacement delivery", {
        parentRunId: cohort.origin.id,
        generation: 2,
        taskIds: cohort.tasks.map((row) => row.id),
      }),
    );
    yield* f.putRun({
      ...cohort.origin,
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 3,
        delivery: {
          generation: 2,
          messageId: replacement.userMessageId,
          taskIds: cohort.tasks.map((row) => row.id),
        },
      },
    });
    yield* f.assertWaiting;
    const completion = yield* f.waitForAncestor;
    const accepted = yield* f.cancel(cohort.delivery);
    assert.equal(
      (yield* f.projection()).runs.find((row) => row.id === cohort.delivery.id)?.status,
      "cancelled",
    );
    assert.isTrue(Option.isSome(yield* Fiber.join(completion)));
    const child = yield* f.projection();
    for (const selected of [cohort.delivery, replacement]) {
      assert.equal(child.runs.find((row) => row.id === selected.id)?.status, "cancelled");
      assert.equal(child.runs.find((row) => row.id === selected.id)?.queuePosition, null);
      assert.equal(child.nodes.find((row) => row.id === selected.rootNodeId)?.status, "cancelled");
      assert.lengthOf(
        accepted.storedEvents.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === selected.id &&
            event.payload.status === "cancelled",
        ),
        1,
      );
    }
    const replayed = yield* f.cancel(cohort.delivery);
    assert.isTrue(replayed.replayed);
    assert.equal(replayed.sequence, accepted.sequence);
    yield* f.assertFinalized("completed", "Original executed result", cohort.origin.id);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([-8, 0])(
  "automatic delivery cancellation preserves a human held message aged %s days with identical notice text",
  (days) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const human = {
        ...f.run(f.childId, "human-held", 4, "queued", false),
        requestedAt: DateTime.add(f.now, { days }),
      };
      yield* f.seedRun(human);
      const message = f.message(human, "Three delegated tasks failed");
      yield* f.putMessage(message);
      yield* f.cancel(f.cohorts[0]!.delivery);
      yield* f.assertWaiting;
      const child = yield* f.projection();
      assert.equal(child.runs.find((row) => row.id === human.id)?.status, "queued");
      assert.isTrue(child.runs.find((row) => row.id === human.id)?.queueHeld);
      assert.deepEqual(
        child.messages.find((row) => row.id === message.id),
        message,
      );
      const completion = yield* f.waitForAncestor;
      yield* f.cancel(human);
      yield* f.orchestrator.finalizeDelegatedTask(f.childId);
      assert.isTrue(Option.isSome(yield* Fiber.join(completion)));
      yield* f.assertFinalized("completed", "Original executed result", f.cohorts[0]!.origin.id);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "cancelling an old human notice lookalike does not dispose automatic completion duties",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const human = f.run(f.childId, "human-lookalike", 4, "queued", false);
      yield* f.seedRun(human);
      yield* f.putMessage(f.message(human, "Three delegated tasks failed"));
      yield* f.cancel(human);
      const child = yield* f.projection();
      const cohort = f.cohorts[0]!;
      assert.equal(child.runs.find((row) => row.id === human.id)?.status, "cancelled");
      assert.equal(child.runs.find((row) => row.id === cohort.delivery.id)?.status, "queued");
      assert.equal(
        child.runs.find((row) => row.id === cohort.origin.id)?.delegatedCompletion?.disposition,
        "open",
      );
      assert.isTrue(child.subagents.every((row) => row.completionDelivery?.state === "claimed"));
      yield* f.assertWaiting;
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  "runnable_notice",
  "live_grandchild",
  "restart_continuation",
  "failover",
  "outgoing_dependency",
] as const)("cancelling only automatic delivery preserves Waiting for %s", (duty) =>
  Effect.gen(function* () {
    const f = yield* fixture({
      cohorts: duty === "runnable_notice" ? 2 : 1,
      initialStatus: duty === "failover" ? "failed" : "completed",
      later: duty === "failover" ? "cancelled_before_start" : "failed_before_start",
    });
    const cohort = f.cohorts[0]!;
    const runnable = f.cohorts[1]?.delivery;
    if (runnable !== undefined) {
      // Queue advancement can inspect this wake as soon as the first one is cancelled.
      yield* f.releaseNotice(runnable);
    }
    if (duty === "live_grandchild") {
      yield* f.putTask({ ...cohort.tasks[0]!, status: "running", result: null, completedAt: null });
    }
    if (duty === "restart_continuation") {
      yield* f.outbox.enqueue([
        {
          id: `effect:restart-continuation:${f.later.id}`,
          commandId: CommandId.make("command:notice-restart"),
          threadId: f.childId,
          request: { type: "provider-runtime.continue", sourceRunId: f.later.id },
        },
      ]);
    }
    if (duty === "failover") {
      const store = yield* CodexFailoverStore.make;
      const sql = yield* SqlClient.SqlClient;
      const time = DateTime.formatIso(f.now);
      const providerTurnId = ProviderTurnId.make("turn:notice-failover");
      yield* sql`INSERT INTO jones_codex_failover_evidence
          (provider_turn_id, thread_id, run_id, attempt_id, provider_thread_id,
           provider_instance_id, disposition, occurred_at)
          VALUES (${providerTurnId}, ${f.childId}, ${cohort.origin.id},
            'attempt:notice-failover', 'provider-thread:notice-failover',
            ${instanceId}, 'usage_limit', ${time})`;
      assert.isTrue(
        yield* store.insertStep({
          switchCommandId: CommandId.make("jones:codex-failover:notice-switch"),
          threadId: f.childId,
          chainRootRunId: cohort.origin.id,
          originRunId: cohort.origin.id,
          originProviderTurnId: providerTurnId,
          sourceInstanceId: instanceId,
          sourceFailure: "usage_limit",
          sourceResetAt: null,
          targetInstanceId: ProviderInstanceId.make("codex_next"),
          savedSelection: modelSelection,
          continuationSelection: {
            ...modelSelection,
            instanceId: ProviderInstanceId.make("codex_next"),
          },
          continueCommandId: CommandId.make("jones:codex-failover:notice-continue"),
          continueMessageId: MessageId.make("message:notice-continue"),
          status: "switched",
          createdAt: time,
          updatedAt: time,
        }),
      );
      assert.isTrue(
        yield* store.markEvidence(providerTurnId, {
          state: "decided",
          decision: "switched",
          updatedAt: time,
        }),
      );
    }
    if (duty === "outgoing_dependency") {
      const sql = yield* SqlClient.SqlClient;
      const time = DateTime.formatIso(f.now);
      yield* sql`INSERT INTO jones_thread_result_dependencies
          (dependency_id, waiter_thread_id, waiter_run_id, target_thread_id, target_label, operation_id, state, observation_json, changed_sequence, created_at, updated_at)
          VALUES ('dependency:notice-duty', ${f.childId}, ${cohort.origin.id}, ${f.parentId}, 'Synthetic target', 'operation:notice-duty', 'awaiting', ${JSON.stringify("receiver_working")}, 0, ${time}, ${time})`;
      const dependencies = makeDependencyStore(sql, makeJonesTablePresence(sql));
      assert.equal((yield* dependencies.duties(f.childId)).outgoing, 1);
    }
    yield* f.assertWaiting;
    yield* f.cancel(cohort.delivery);
    yield* f.assertWaiting;
    const child = yield* f.projection();
    assert.equal(child.runs.find((row) => row.id === cohort.delivery.id)?.status, "cancelled");
    for (const task of cohort.tasks) {
      assert.equal(
        child.subagents.find((row) => row.id === task.id)?.completionDelivery?.state,
        "disposed",
      );
    }
    if (duty === "live_grandchild") assert.equal(child.subagents[0]?.status, "running");
    if (runnable !== undefined) {
      const remaining = child.runs.find((row) => row.id === runnable.id);
      assert.oneOf(remaining?.status, ["queued", "starting"]);
      assert.isFalse(remaining?.queueHeld);
    }
    if (duty === "restart_continuation") {
      assert.equal(
        (yield* f.outbox.get(`effect:restart-continuation:${f.later.id}`)).pipe(
          Option.map((row) => row.status),
          Option.getOrNull,
        ),
        "pending",
      );
    }
  }).pipe(Effect.provide(testLayer)),
);

const abandonedDriver = ProviderDriverKind.make("claudeAgent");
const abandonedInstanceId = ProviderInstanceId.make("claudeAgent");
const abandonedModel = { instanceId: abandonedInstanceId, model: "claude-test" };
const abandonedChildError = "Failed to initialize session: No space left on device";

// The child fails while it still lists a delegate of its own whose runtime is gone, so its
// result waits for that delegate. Settling the child abandons that wait; the parent's task
// must then end instead of holding the parent "waiting" for good.
const runAbandonedChild = (input: { readonly name: string; readonly settleParent: boolean }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(input.name);
    const parentThreadId = ThreadId.make(`thread:${input.name}-parent`);
    let staleGrandchild: OrchestrationV2Subagent | undefined;
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
    }> = [];
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: abandonedInstanceId,
      driver: abandonedDriver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          return {
            instanceId: abandonedInstanceId,
            driver: abandonedDriver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver: abandonedDriver,
              providerInstanceId: abandonedInstanceId,
              status: "ready",
              cwd,
              model: abandonedModel.model,
              capabilities: ClaudeProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId, existingProviderThread }) =>
              IdAllocator.isDelegatedTaskThread(threadId)
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: abandonedDriver,
                      threadId,
                      cause: new Error(abandonedChildError),
                    }),
                  )
                : Effect.succeed({
                    id:
                      existingProviderThread?.id ??
                      ProviderThreadId.make(`provider-thread:${threadId}`),
                    driver: abandonedDriver,
                    providerInstanceId: abandonedInstanceId,
                    providerSessionId: session.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: existingProviderThread?.ownerNodeId ?? null,
                    nativeThreadRef: {
                      driver: abandonedDriver,
                      nativeId: `native:${threadId}`,
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                turns.push({ turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: abandonedDriver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: input.name },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        runContinuationWorker: true,
        // The child's roster still shows a delegate whose runtime is gone.
        wrapProjectionStore: (store) => ({
          ...store,
          getDelegatedChildControls: (threadId, options) =>
            store
              .getDelegatedChildControls(threadId, options)
              .pipe(
                Effect.map((controls) =>
                  staleGrandchild === undefined || threadId !== staleGrandchild.threadId
                    ? controls
                    : { ...controls, subagents: [...controls.subagents, staleGrandchild] },
                ),
              ),
          getThreadRecords: (threadId, fields, filter) =>
            store.getThreadRecords(threadId, fields, filter).pipe(
              Effect.map((records) => {
                const stale = staleGrandchild;
                if (
                  stale === undefined ||
                  threadId !== stale.threadId ||
                  !(fields as ReadonlyArray<string>).includes("subagents") ||
                  filter?.subagentIds !== undefined
                )
                  return records;
                const withSubagents = records as typeof records & {
                  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
                };
                return { ...withSubagents, subagents: [...withSubagents.subagents, stale] };
              }),
            ),
        }),
      },
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make(`project:${input.name}`),
        title: "Parent",
        modelSelection: abandonedModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a review",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Fiber.join(parentRunning);
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review the change",
        modelSelection: abandonedModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      staleGrandchild = {
        ...task,
        id: NodeId.make(`node:${input.name}-stale-grandchild`),
        threadId: childThreadId,
        runId: null,
        childThreadId: ThreadId.make(`thread:${input.name}-gone`),
        status: "running",
        completedAt: null,
      };

      // The parent's turn ends first, so its task is background work.
      const parentEnded = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === parentRun.id &&
          event.payload.status !== "running",
      );
      const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerTurns[0]!;
      const parentEvents = turns.find((entry) => entry.turn.threadId === parentThreadId)!.events;
      const now = yield* DateTime.now;
      yield* Queue.offer(parentEvents, {
        type: "provider_turn.updated",
        driver: abandonedDriver,
        providerTurn: { ...parentTurn, status: "completed", completedAt: now },
      });
      yield* Queue.offer(parentEvents, {
        type: "turn.terminal",
        driver: abandonedDriver,
        providerThreadId: parentTurn.providerThreadId,
        providerTurnId: parentTurn.id,
        runOrdinal: parentRun.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(parentEnded);

      const childFailed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.threadId === childThreadId &&
          event.payload.status === "failed",
      );
      yield* Fiber.join(childFailed).pipe(Effect.timeout("15 seconds"));
      // The task stays open on the delegate the child still lists.
      const held = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(held.subagents.find((row) => row.id === task.id)?.status, "running");

      if (input.settleParent) {
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-parent"),
          threadId: parentThreadId,
        });
      }
      const parentWoken = yield* watch(
        (event) =>
          event.type === "message.updated" &&
          event.threadId === parentThreadId &&
          event.payload.delegatedCompletion?.taskIds.includes(task.id) === true,
      );
      const taskEnded = yield* watch(
        (event) =>
          event.type === "subagent.updated" &&
          event.threadId === parentThreadId &&
          event.payload.id === task.id &&
          event.payload.status === "failed",
      );
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-child"),
        threadId: childThreadId,
      });
      yield* Fiber.join(taskEnded).pipe(Effect.timeout("15 seconds"));
      if (!input.settleParent) yield* Fiber.join(parentWoken).pipe(Effect.timeout("15 seconds"));

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const ended = parent.subagents.find((row) => row.id === task.id);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.result, abandonedChildError);
      const item = parent.turnItems.find(
        (row) => row.type === "subagent" && row.subagentId === task.id,
      );
      assert.equal(item?.status, "failed");
      const shell = yield* orchestrator.getThreadShell(parentThreadId);
      const pending = shell?.pendingBackgroundTasks ?? [];
      assert.isFalse(
        pending.some((row) => row.kind === "subagent"),
        "the ended task no longer holds the parent",
      );
      const woken = parent.messages.some(
        (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
      );
      if (input.settleParent) {
        assert.equal(ended?.completionDelivery?.state, "disposed");
        assert.isFalse(woken, "a settled parent is not woken by an abandoned child");
        assert.isFalse(backgroundWorkHoldsCompletion(pending));
      } else {
        assert.isTrue(woken, "an open parent hears its abandoned child's failure");
      }
    }).pipe(Effect.provide(layerTest), TestClock.withLive);
  });

it.effect("settling a failed delegated child ends its settled parent's task without a wake", () =>
  runAbandonedChild({ name: "abandoned-child-settled-parent", settleParent: true }),
);

it.effect("settling a failed delegated child delivers its failure to an open parent", () =>
  runAbandonedChild({ name: "abandoned-child-open-parent", settleParent: false }),
);
